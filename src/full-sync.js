// 公司工作号 WhatsApp 网页版一对一聊天后台按月完整同步主进程编排器。
// 职责：
// - 云端周期与紧急总闸控制（fullSyncDays 初始 null，收到 /sync 返回 7..90 激活，0 立即中止）
// - 多网页号 Round-Robin 轮转（每步对当前指针账号抽并上传 1 小批 <= 150 条后立即推进指针）
// - 办法 1（隔离世界 IDB + AES-GCM）优先，仅白名单结构/密钥失败回退办法 2（主世界只读快照）
// - 办法 1 遇到加密的文字（真实的 WhatsApp 都是）换办法 3：借页面自己的代码读（full-sync-text.js，shen 2027-01-01）。
//   办法 3 用不了时，这一轮照办法 1 传其余的，隔一天再试，不算补齐
// - 补齐：从头到尾带文字读完一轮，且这一轮开始时离第一次跑已满 30 天；补齐后这个号不再碰历史（换号、换人登录除外）
// - 8 字节本地 AES-256-GCM 加密已传指纹索引（userData/full-sync-idx-<slot>.bin，单号上限 250,000 条 FIFO）
// - 实时上传绝对优先让路、空闲门控、429 退避、idb_err 三连错 24h 熔断
// - safeStorage 加密断点状态（full-sync.bin，0o600 原子写、.unreadable 拒覆写、损坏改名 .bad-<ts>）
// - 四路清理钩子与脱敏日志（fmtCount 百万逗号，零中点，穿透 scrubLine / stripPii 零损）
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { canEncrypt } = require('./secure-storage');
const { writeFileAtomic } = require('./atomic');
const { keyIdOf, hashOf } = require('./crm/queue');
const waPage = require('./wa-page');
const fullSyncPage = require('./full-sync-page');
const fullSyncMem = require('./full-sync-mem');
const fullSyncText = require('./full-sync-text');

const STATE_FILE = 'full-sync.bin';
const IDX_PREFIX = 'full-sync-idx-';
const IDX_SUFFIX = '.bin';
const IDX_MAX_ENTRIES = 250000;
const BATCH_MAX_ITEMS = fullSyncPage.BATCH_MAX_ITEMS;
const MAX_BODY_BYTES = 180 * 1024;
const MAX_EMPTY_SLICES_PER_STEP = 8;

const TICK_MS = 30 * 1000;
const SLICE_YIELD_MS = 120;
const STEP_TIMEOUT_MS = 5000;
const UPTIME_MIN_S = 180;
const TYPED_IDLE_MS = 60 * 1000;
const IDLE_FOCUSED_S = 60;
const SLICE_IDLE_FOCUSED_S = 15;
const IDLE_BG_S = 20;
const BATCH_COOLDOWN_MS = 12 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_BATCHES_PER_10M = 6;
const IDB_ERR_CAP = 3;
const IDB_ERR_COOLDOWN_MS = 24 * 3600 * 1000;
const MEM_FAIL_COOLDOWN_MS = 24 * 3600 * 1000;
const TRANSIENT_BACKOFF_MS = 60 * 1000;
const NET_BACKOFF_MS = 5 * 60 * 1000;
const RESUME_COOLDOWN_MS = 60 * 1000;
const WC_TIMEOUT_BACKOFF_MS = 60 * 1000;
const TEXT_RETRY_MS = 24 * 3600 * 1000; // 办法 3 读不了文字：隔一天再试
const SETTLE_MS = 30 * 24 * 3600 * 1000; // 满 30 天后再读完一轮，才算补齐
const TEXT_VERSION = 1; // 存的进度是不是带文字读出来的；没有这一项的是老版本，只传过占位，从头再来
const RETRY_AFTER_MAX_S = 2 * 24 * 3600;

const M2_FALLBACK_WHYS = new Set(fullSyncPage.M2_FALLBACK_WHYS);
const VALID_METHODS = new Set(['m1', 'm2', 'm3', 'none']);
const VALID_STATES = new Set(['ok', 'partial', 'skip', 'fail']);
const VALID_WHYS = new Set([
  'ok', 'no_db', 'bad_schema', 'no_key', 'key_locked', 'dec_fail', 'all_opaque',
  'idb_err', 'idb_err_cap', 'no_login', 'timeout', 'aborted', 'mem_no_store', 'mem_err',
  'history_paused', 'history_budget', 'history_peer_cap', 'rate', 'offline', 'paused',
  'auth', 'upgrade', 'bad_resp', 'mode_err',
  'text_locked', 'page_no_api', 'page_no_text', 'page_err',
]);
const SLOT_RE = /^[0-9a-f]{6}$/;
const YMD_RE = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const FULL_SYNC_FILE_RE = /^full-sync(?:\.bin|-idx-[0-9a-f]{6}\.bin)(?:\.tmp|\.bad-\d+)?$/;

function fmtCount(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  if (v < 1000000) return String(v);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function slotOf(key) {
  return crypto.createHash('sha256').update(`full-sync-slot|${String(key || '')}`).digest('hex').slice(0, 6);
}

function memberHashOf(member) {
  const m = String(member || '').trim();
  if (!m) return '';
  return crypto.createHash('sha256').update(`full-sync-member|${m}`).digest('hex').slice(0, 8);
}

function selfWidHashOf(phone) {
  const d = fullSyncPage.normalizeOwnPhoneDigits(phone);
  if (!d) return '';
  return crypto.createHash('sha256').update(`full-sync-wid|${d}`).digest('hex').slice(0, 16);
}

function fingerprint8B(peer, k) {
  const digest = crypto.createHash('sha256').update(`${peer}|${k}`).digest();
  return digest.readBigUInt64BE(0);
}

function ymdOf(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'none';
  return new Date(ms).toISOString().slice(0, 10);
}

function formatLogLine(raw = {}) {
  const slot = SLOT_RE.test(String(raw.slot || '')) ? String(raw.slot) : '000000';
  const method = VALID_METHODS.has(raw.method) ? raw.method : 'none';
  const state = VALID_STATES.has(raw.state) ? raw.state : 'fail';
  const why = VALID_WHYS.has(raw.why) ? raw.why : 'idb_err';
  const cycle = YMD_RE.test(String(raw.cycle || '')) ? String(raw.cycle) : 'none';
  return `[full-sync] v=1 slot=${slot} method=${method} state=${state} why=${why} extracted=${fmtCount(raw.extracted)} stored=${fmtCount(raw.stored)} dup=${fmtCount(raw.dup)} skip_lid=${fmtCount(raw.skip_lid)} skip_media=${fmtCount(raw.skip_media)} cycle=${cycle}`;
}

function clampRetryAfterS(val, fallbackS) {
  const n = Number(val);
  if (Number.isInteger(n) && n > 0) return Math.min(n, RETRY_AFTER_MAX_S);
  return fallbackS;
}

function splitByBodyBytes(entries, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let cur = [];
  let size = 200;
  for (const e of entries) {
    const len = Buffer.byteLength(JSON.stringify(e.item)) + 1;
    if (cur.length && size + len > maxBytes) {
      chunks.push(cur);
      cur = [];
      size = 200;
    }
    cur.push(e);
    size += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function createFullSync(opts = {}) {
  const {
    dir = '',
    safeStorage = null,
    team = null,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    uptimeSec = () => process.uptime(),
    getAccounts = () => [],
    crmOn = () => false,
    isLite = (acc) => Boolean(acc && acc.mode === 'lite'),
    getLoginState = () => 'unknown',
    getWebContents = () => null,
    isGlobalBusy = () => false,
    isAccountBusy = () => false,
    isRealtimeBusy = () => false,
    isWindowFocused = () => false,
    isLocked = () => false,
    getPage = () => 'account',
    getSystemIdleTime = () => 0,
    getLastTypedAt = () => 0,
    getMember = () => '',
    getOwnPhone = () => '',
    runIsolated = waPage.runIsolated,
    runMainReadonly = waPage.runMainReadonly,
    runM1Slice = null,
    runM2Slice = null,
    runM3Slice = null,
    log = (line) => console.log(line),
    tickMs = TICK_MS,
    sliceYieldMs = SLICE_YIELD_MS,
    stepTimeoutMs = STEP_TIMEOUT_MS,
    uptimeMinS = UPTIME_MIN_S,
    batchCooldownMs = BATCH_COOLDOWN_MS,
    maxBatchesPer10m = MAX_BATCHES_PER_10M,
    resumeCooldownMs = RESUME_COOLDOWN_MS,
  } = opts;

  const stateFile = dir ? path.join(dir, STATE_FILE) : '';
  const idxPathOf = (slot) => (dir ? path.join(dir, `${IDX_PREFIX}${slot}${IDX_SUFFIX}`) : '');

  let timer = null;
  let running = false;
  let stopped = false;
  let fullSyncDays = null; // 初始 null，仅在收到 /sync 明确返回 7..90 时激活；0 立即暂停
  let abortGen = 0;
  let scanningAccId = null;
  let lastResumeAt = 0;
  let globalCooldownUntil = 0;

  let state = null;
  let unreadable = false;
  const idxCache = new Map(); // teamId -> Set<bigint>
  const accEpochs = new Map(); // accId -> number
  const wcBusy = new WeakSet();
  const wcTimeoutUntil = new WeakMap();

  const epochOf = (id) => accEpochs.get(String(id)) || 1;
  const bumpEpoch = (id) => {
    const k = String(id);
    const next = (accEpochs.get(k) || 1) + 1;
    accEpochs.set(k, next);
    return next;
  };

  function emptyState(mh = '') {
    return { v: 1, memberHash: mh, rrIndex: 0, accounts: {} };
  }

  function sanitizeRec(teamId, raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const slot = SLOT_RE.test(String(r.slot || '')) ? String(r.slot) : slotOf(teamId);
    const idxKey = typeof r.idxKey === 'string' && r.idxKey.length >= 32
      ? r.idxKey
      : crypto.randomBytes(32).toString('base64');
    const old = raw && r.textVersion !== TEXT_VERSION;
    const mode = !old && (r.mode === 'm2' || r.mode === 'm3') ? r.mode : 'm1';
    const cursor = !old && r.cursor && typeof r.cursor === 'object' ? r.cursor : null;
    const stats = r.stats && typeof r.stats === 'object' ? r.stats : {};
    const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    // 老版本跑过的号：已传的索引留着（占位不重传），进度清掉马上重跑；30 天从它上次跑完算起（没跑完过的从那一轮开始算起）
    const since = old ? (num(r.lastCycleCompletedAt) || num(r.cycleStartedAt)) : num(r.since);
    return {
      textVersion: TEXT_VERSION,
      since,
      historyDoneAt: old ? 0 : num(r.historyDoneAt),
      textRetryAt: old ? 0 : num(r.textRetryAt),
      skipLocked: !old && r.skipLocked === true,
      textGaps: old ? 0 : num(r.textGaps),
      textSeen: old ? 0 : num(r.textSeen),
      textRead: old ? 0 : num(r.textRead),
      slot,
      selfWidHash: typeof r.selfWidHash === 'string' && /^[0-9a-f]{16}$/.test(r.selfWidHash) ? r.selfWidHash : '',
      idxKey,
      mode,
      cursor,
      inProgress: !old && r.inProgress === true,
      cycleStartedAt: num(r.cycleStartedAt),
      lastCycleCompletedAt: old ? 0 : num(r.lastCycleCompletedAt),
      cooldownUntil: num(r.cooldownUntil),
      idbErrStreak: num(r.idbErrStreak),
      batchTimes: Array.isArray(r.batchTimes) ? r.batchTimes.filter((x) => Number.isFinite(x) && x > 0).slice(-20) : [],
      lastBatchAt: num(r.lastBatchAt),
      stats: {
        extracted: num(stats.extracted),
        stored: num(stats.stored),
        dup: num(stats.dup),
        skip_lid: num(stats.skip_lid),
        skip_media: num(stats.skip_media),
      },
    };
  }

  function removeIdxFiles(slot) {
    if (!dir || !SLOT_RE.test(String(slot || ''))) return;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    const pref = `${IDX_PREFIX}${slot}${IDX_SUFFIX}`;
    for (const f of names) {
      if (f === pref || f.startsWith(`${pref}.`)) {
        try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
      }
    }
  }

  function wipeAllFiles() {
    state = null;
    unreadable = false;
    idxCache.clear();
    globalCooldownUntil = 0;
    if (!dir) return;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const f of names) {
      if (FULL_SYNC_FILE_RE.test(f)) {
        try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
      }
    }
  }

  function loadState() {
    if (state && !(unreadable && canEncrypt(safeStorage))) return state;
    if (!stateFile) {
      unreadable = false;
      state = emptyState(memberHashOf(getMember()));
      return state;
    }
    let buf = null;
    try {
      buf = fs.readFileSync(stateFile);
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        unreadable = false;
        state = emptyState(memberHashOf(getMember()));
        return state;
      }
      unreadable = true;
      return null;
    }
    // 文件存在但当前系统不能加密：严禁覆写或删除
    if (!canEncrypt(safeStorage)) {
      unreadable = true;
      return null;
    }
    try {
      const parsed = JSON.parse(safeStorage.decryptString(buf));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad_json');
      const mh = typeof parsed.memberHash === 'string' ? parsed.memberHash : '';
      const curMh = memberHashOf(getMember());
      if (mh && curMh && mh !== curMh) {
        wipeAllFiles();
        state = emptyState(curMh);
        return state;
      }
      const out = emptyState(mh || curMh);
      out.rrIndex = Number.isInteger(parsed.rrIndex) && parsed.rrIndex >= 0 ? parsed.rrIndex : 0;
      if (parsed.accounts && typeof parsed.accounts === 'object') {
        for (const [tid, rec] of Object.entries(parsed.accounts)) {
          if (typeof tid === 'string' && tid) out.accounts[tid] = sanitizeRec(tid, rec);
        }
      }
      unreadable = false;
      state = out;
      return state;
    } catch {
      try { fs.renameSync(stateFile, `${stateFile}.bad-${now()}`); } catch {}
      unreadable = false;
      state = emptyState(memberHashOf(getMember()));
      return state;
    }
  }

  function saveState() {
    if (unreadable || !state || !stateFile) return false;
    if (!canEncrypt(safeStorage)) return false;
    try {
      const enc = safeStorage.encryptString(JSON.stringify(state));
      writeFileAtomic(stateFile, enc, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }

  function ensureAccountRec(teamId) {
    const st = loadState();
    if (!st) return null;
    if (!st.accounts[teamId]) {
      st.accounts[teamId] = sanitizeRec(teamId, null);
    }
    return st.accounts[teamId];
  }

  function loadIdx(teamId, rec) {
    if (idxCache.has(teamId)) return idxCache.get(teamId);
    const set = new Set();
    const file = idxPathOf(rec.slot);
    if (file && rec.idxKey) {
      let buf = null;
      try { buf = fs.readFileSync(file); } catch { buf = null; }
      if (buf && buf.length > 0) {
        let plain = null;
        let keyBuf = null;
        try {
          if (buf.length < 28) throw new Error('idx_short');
          keyBuf = Buffer.from(rec.idxKey, 'base64');
          if (keyBuf.length !== 32) throw new Error('idx_key');
          const iv = buf.subarray(0, 12);
          const tag = buf.subarray(12, 28);
          const ct = buf.subarray(28);
          const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
          decipher.setAuthTag(tag);
          plain = Buffer.concat([decipher.update(ct), decipher.final()]);
          if (plain.length % 8 !== 0) throw new Error('idx_align');
          const count = Math.min(IDX_MAX_ENTRIES, plain.length / 8);
          for (let i = 0; i < count; i += 1) {
            set.add(plain.readBigUInt64BE(i * 8));
          }
        } catch {
          try { fs.renameSync(file, `${file}.bad-${now()}`); } catch {}
        } finally {
          if (plain) plain.fill(0);
          if (keyBuf) keyBuf.fill(0);
        }
      }
    }
    idxCache.set(teamId, set);
    return set;
  }

  function saveIdx(teamId, rec, set) {
    if (unreadable || !state || state.accounts[teamId] !== rec || !dir || !rec || !rec.idxKey) return false;
    const file = idxPathOf(rec.slot);
    if (!file) return false;
    let plain = null;
    let keyBuf = null;
    try {
      keyBuf = Buffer.from(rec.idxKey, 'base64');
      if (keyBuf.length !== 32) return false;
      plain = Buffer.allocUnsafe(set.size * 8);
      let i = 0;
      for (const fp of set) {
        plain.writeBigUInt64BE(fp, i * 8);
        i += 1;
      }
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      writeFileAtomic(file, Buffer.concat([iv, tag, ct]), { mode: 0o600 });
      return true;
    } catch {
      return false;
    } finally {
      if (plain) plain.fill(0);
      if (keyBuf) keyBuf.fill(0);
    }
  }

  function addFingerprints(set, fps) {
    let added = false;
    for (const fp of fps) {
      if (!set.has(fp)) {
        set.add(fp);
        added = true;
      }
    }
    while (set.size > IDX_MAX_ENTRIES) {
      set.delete(set.values().next().value);
    }
    return added;
  }

  function resetTextCounts(rec) {
    rec.skipLocked = false;
    rec.textGaps = 0;
    rec.textSeen = 0;
    rec.textRead = 0;
  }

  // 一轮读到头了。文字都读得到的才算数；满 30 天后开始的那一轮读完，这个号就补齐了
  function finishCycle(rec, method) {
    const nowMs = now();
    rec.cursor = null;
    rec.inProgress = false;
    rec.lastCycleCompletedAt = nowMs;
    const noText = (method === 'm1' && rec.skipLocked) || (method === 'm3' && rec.textSeen > 0 && rec.textRead === 0);
    rec.textRetryAt = noText ? nowMs + TEXT_RETRY_MS : 0;
    // 办法 2 只读得到页面里已经载入的那一点，有对话没读到头的也不算
    const whole = !noText && method !== 'm2' && rec.textGaps === 0;
    if (whole && rec.cycleStartedAt - rec.since >= SETTLE_MS) rec.historyDoneAt = nowMs;
  }

  // 办法 3 用不了（WhatsApp 改版了）：占位这些照旧按办法 1 传；这个周期里已经传过一轮的，只等明天再试
  function textUnavailable(rec) {
    const nowMs = now();
    rec.cursor = null;
    rec.mode = 'm1';
    rec.idbErrStreak = 0;
    if (rec.lastCycleCompletedAt && nowMs - rec.lastCycleCompletedAt < fullSyncDays * 24 * 3600 * 1000) {
      rec.inProgress = false;
      rec.textRetryAt = nowMs + TEXT_RETRY_MS;
    } else {
      rec.skipLocked = true;
    }
  }

  function resetAccountForWidChange(teamId, rec, newWidHash, nowMs) {
    idxCache.delete(teamId);
    removeIdxFiles(rec.slot);
    rec.selfWidHash = newWidHash;
    rec.idxKey = crypto.randomBytes(32).toString('base64');
    rec.mode = 'm1';
    rec.cursor = null;
    rec.inProgress = true;
    rec.cycleStartedAt = nowMs;
    rec.lastCycleCompletedAt = 0;
    rec.since = nowMs;
    rec.historyDoneAt = 0;
    rec.textRetryAt = 0;
    resetTextCounts(rec);
    rec.idbErrStreak = 0;
    rec.cooldownUntil = 0;
    rec.stats = { extracted: 0, stored: 0, dup: 0, skip_lid: 0, skip_media: 0 };
    saveState();
  }

  function isIdleForStart(nowMs) {
    const idleS = Number(getSystemIdleTime()) || 0;
    const typedAgo = nowMs - (Number(getLastTypedAt()) || 0);
    if (typedAgo < TYPED_IDLE_MS) return false;
    const focused = Boolean(isWindowFocused()) && !Boolean(isLocked());
    if (focused) {
      if (getPage() === 'editor') return false;
      return idleS >= IDLE_FOCUSED_S;
    }
    return idleS >= IDLE_BG_S;
  }

  function isIdleForSlice(nowMs) {
    const idleS = Number(getSystemIdleTime()) || 0;
    const typedAgo = nowMs - (Number(getLastTypedAt()) || 0);
    if (typedAgo < TYPED_IDLE_MS) return false;
    const focused = Boolean(isWindowFocused()) && !Boolean(isLocked());
    if (focused) {
      if (getPage() === 'editor') return false;
      return idleS >= SLICE_IDLE_FOCUSED_S;
    }
    return idleS >= IDLE_BG_S;
  }

  function isAccountDue(rec, nowMs) {
    if (fullSyncDays === null || fullSyncDays === 0) return false;
    if (rec.historyDoneAt) return false;
    if (rec.cooldownUntil > nowMs) return false;
    if (rec.lastBatchAt > 0 && nowMs >= rec.lastBatchAt && (nowMs - rec.lastBatchAt) < batchCooldownMs) return false;
    const recentBatches = rec.batchTimes.filter((t) => nowMs >= t && (nowMs - t) < RATE_WINDOW_MS);
    rec.batchTimes = recentBatches;
    if (recentBatches.length >= maxBatchesPer10m) return false;
    if (rec.inProgress || rec.cursor !== null) return true;
    if (!rec.lastCycleCompletedAt) return true;
    if (rec.textRetryAt) return nowMs >= rec.textRetryAt;
    if (rec.cycleStartedAt - rec.since < SETTLE_MS && nowMs - rec.since >= SETTLE_MS) return true; // 满 30 天，收尾一轮
    return (nowMs - rec.lastCycleCompletedAt) >= fullSyncDays * 24 * 3600 * 1000;
  }

  function canRunGlobal(nowMs) {
    if (stopped || running) return false;
    if (fullSyncDays === null || fullSyncDays === 0) return false;
    if (globalCooldownUntil > nowMs) return false;
    if (!team || !team.enrolled() || !team.tokenPlain()) return false;
    if (!canEncrypt(safeStorage)) return false;
    if (isGlobalBusy()) return false;
    if (isRealtimeBusy()) return false;
    if ((Number(uptimeSec()) || 0) < uptimeMinS) return false;
    if (lastResumeAt > 0 && nowMs >= lastResumeAt && (nowMs - lastResumeAt) < resumeCooldownMs) return false;
    if (!isIdleForStart(nowMs)) return false;
    const mh = memberHashOf(getMember());
    if (!mh) return false;
    const st = loadState();
    if (!st || unreadable) return false;
    if (st.memberHash && st.memberHash !== mh) {
      wipeAllFiles();
      state = emptyState(mh);
    } else if (!st.memberHash) {
      st.memberHash = mh;
    }
    return true;
  }

  async function execM1(acc, wc, { cursor, pageEpoch, nowMs, ownPhone, resetCache, allowLocked = false, lookup = null }) {
    if (typeof runM1Slice === 'function') {
      return runM1Slice({ acc, wc, cursor, pageEpoch, nowMs, ownPhone, resetCache, allowLocked, lookup });
    }
    const code = fullSyncPage.buildFullSyncPageScript({
      cursor,
      pageEpoch,
      nowMs,
      ownPhone,
      maxItems: BATCH_MAX_ITEMS,
      resetCache,
      allowLocked,
      lookup,
    });
    const res = await runIsolated(wc, code, { timeout: stepTimeoutMs, caller: 'fullSyncM1', observe: false });
    if (res && res.timeout) {
      wcTimeoutUntil.set(wc, now() + WC_TIMEOUT_BACKOFF_MS);
      return { ok: false, why: 'timeout', done: false, items: [] };
    }
    if (!res || !res.ok || !res.value || typeof res.value !== 'object') {
      return { ok: false, why: 'idb_err', done: false, items: [] };
    }
    return res.value;
  }

  function hydrateSelfWidHash(parsed) {
    if (parsed && typeof parsed === 'object' && typeof parsed.selfPhone === 'string') {
      const h = selfWidHashOf(parsed.selfPhone);
      if (h) parsed.selfWidHash = h;
      delete parsed.selfPhone;
    }
    return parsed;
  }

  // 办法 3：页面自己的代码读出文字，再用办法 1 的对照表把对话编号换成手机号和名字
  async function execM3(acc, wc, { cursor, pageEpoch, nowMs, ownPhone }) {
    let slice;
    if (typeof runM3Slice === 'function') {
      slice = await runM3Slice({ acc, wc, cursor, pageEpoch, nowMs, ownPhone });
    } else {
      const code = fullSyncText.buildFullSyncTextScript({ cursor, nowMs, ownPhone, maxItems: BATCH_MAX_ITEMS });
      const res = await runMainReadonly(wc, code, { timeout: stepTimeoutMs });
      if (res && res.timeout) {
        wcTimeoutUntil.set(wc, now() + WC_TIMEOUT_BACKOFF_MS);
        return { ok: false, why: 'timeout', done: false, items: [] };
      }
      try { slice = JSON.parse(res.value); } catch { slice = null; }
    }
    if (!slice || typeof slice !== 'object') return { ok: false, why: 'page_err', done: false, items: [] };
    hydrateSelfWidHash(slice);
    if (slice.ok !== true || !Array.isArray(slice.items) || !slice.items.length) return slice;

    const jids = [...new Set(slice.items.map((x) => String(x.chat || '')))];
    const found = await execM1(acc, wc, { cursor: null, pageEpoch, nowMs, ownPhone, resetCache: false, lookup: jids });
    if (!found || found.ok !== true || !Array.isArray(found.peers) || found.peers.length !== jids.length) {
      return { ok: false, why: (found && found.ok !== true && found.why) || 'idb_err', done: false, items: [], selfWidHash: slice.selfWidHash };
    }
    const byJid = new Map(jids.map((jid, i) => [jid, found.peers[i] || {}]));
    const self = fullSyncPage.normalizeOwnPhoneDigits(ownPhone);
    const items = [];
    let skipLid = 0;
    for (const x of slice.items) {
      const p = byJid.get(String(x.chat || ''));
      // 对照表里没有的，再用页面自己查到的号码；两处对不上号的（ambiguous）照旧跳过
      const peer = p.peer || (p.ambiguous ? '' : fullSyncPage.normalizeOwnPhoneDigits(String((slice.phones || {})[x.chat] || '').split('@')[0]));
      if (!peer) { skipLid += 1; continue; }
      if (p.self || peer === self || (slice.selfWidHash && selfWidHashOf(peer) === slice.selfWidHash)) continue;
      items.push({ mid: x.mid, peer, out: x.out === true, at: x.at, text: x.text, ...(p.name ? { name: p.name } : {}) });
    }
    return { ...slice, items, skip_lid: skipLid };
  }

  async function execM2(acc, wc, { cursor, nowMs, ownPhone }) {
    if (typeof runM2Slice === 'function') {
      return hydrateSelfWidHash(await runM2Slice({ acc, wc, cursor, nowMs, ownPhone }));
    }
    const code = fullSyncMem.buildFullSyncMemScript({
      cursor,
      nowMs,
      ownPhone,
      maxItems: BATCH_MAX_ITEMS,
    });
    const res = await runMainReadonly(wc, code, { timeout: stepTimeoutMs });
    if (res && res.timeout) {
      wcTimeoutUntil.set(wc, now() + WC_TIMEOUT_BACKOFF_MS);
      return { ok: false, why: 'timeout', done: false, items: [] };
    }
    if (!res || !res.ok || typeof res.value !== 'string') {
      return { ok: false, why: 'mem_err', done: true, items: [] };
    }
    try {
      const parsed = JSON.parse(res.value);
      if (!parsed || typeof parsed !== 'object') return { ok: false, why: 'mem_err', done: true, items: [] };
      return hydrateSelfWidHash(parsed);
    } catch {
      return { ok: false, why: 'mem_err', done: true, items: [] };
    }
  }

  function emitLog(rec, { method, state: stName, why, extracted = 0, stored = 0, dup = 0, skip_lid = 0, skip_media = 0, cycleMs = 0 }) {
    log(formatLogLine({
      slot: rec.slot,
      method,
      state: stName,
      why,
      extracted,
      stored,
      dup,
      skip_lid,
      skip_media,
      cycle: ymdOf(cycleMs || rec.cycleStartedAt || now()),
    }));
  }

  async function stepAccount(acc, roundGen) {
    const accId = String(acc.id);
    const teamId = String(acc.teamId);
    const rec = ensureAccountRec(teamId);
    if (!rec) return false;

    const wc = getWebContents(accId);
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || (typeof wc.isLoading === 'function' && wc.isLoading())) {
      return false;
    }
    if (wcBusy.has(wc) || (wcTimeoutUntil.get(wc) || 0) > now()) return false;

    const startNow = now();
    let freshCycle = false;
    if (!rec.inProgress && rec.cursor === null) {
      freshCycle = true;
      rec.inProgress = true;
      rec.mode = 'm1';
      rec.cycleStartedAt = startNow;
      if (!rec.since) rec.since = startNow;
      resetTextCounts(rec);
      rec.stats = { extracted: 0, stored: 0, dup: 0, skip_lid: 0, skip_media: 0 };
      bumpEpoch(accId);
    }

    const startEpoch = epochOf(accId);
    const startMemberHash = memberHashOf(getMember());
    const shouldAbort = () => (
      stopped
      || abortGen !== roundGen
      || epochOf(accId) !== startEpoch
      || fullSyncDays === null
      || fullSyncDays === 0
      || !team
      || !team.enrolled()
      || !crmOn(acc)
      || isGlobalBusy()
      || isRealtimeBusy()
      || isAccountBusy(accId)
      || getLoginState(accId) !== 'logged_in'
      || memberHashOf(getMember()) !== startMemberHash
      || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())
      || (typeof wc.isLoading === 'function' && wc.isLoading())
    );

    const ownsRec = () => Boolean(!unreadable && state && state.accounts[teamId] === rec);
    const abortedOrDisowned = () => shouldAbort() || !ownsRec();

    wcBusy.add(wc);
    scanningAccId = accId;

    try {
      const ownPhone = String(getOwnPhone(acc) || '');
      let idxSet = loadIdx(teamId, rec);
      let sliceLoops = 0;
      let resetCache = freshCycle;

      while (sliceLoops < MAX_EMPTY_SLICES_PER_STEP) {
        if (abortedOrDisowned()) return false;
        if (sliceLoops > 0 && !isIdleForSlice(now())) {
          saveState();
          return false;
        }
        if (sliceLoops > 0 && sliceYieldMs > 0) {
          await sleep(sliceYieldMs);
          if (abortedOrDisowned()) return false;
          if (!isIdleForSlice(now())) {
            saveState();
            return false;
          }
        }
        sliceLoops += 1;

        const method = rec.mode;
        const curNow = now();
        let slice;
        if (method === 'm1') slice = await execM1(acc, wc, { cursor: rec.cursor, pageEpoch: startEpoch, nowMs: curNow, ownPhone, resetCache, allowLocked: rec.skipLocked });
        else if (method === 'm3') slice = await execM3(acc, wc, { cursor: rec.cursor, pageEpoch: startEpoch, nowMs: curNow, ownPhone });
        else slice = await execM2(acc, wc, { cursor: rec.cursor, nowMs: curNow, ownPhone });
        resetCache = false;

        if (abortedOrDisowned()) return false;

        // 校验 selfWidHash：若同一槽位换绑不同 WhatsApp 号码，立即清空旧游标与 8B 索引并从头重扫
        const observedWidHash = (slice && typeof slice.selfWidHash === 'string' && /^[0-9a-f]{16}$/.test(slice.selfWidHash))
          ? slice.selfWidHash
          : selfWidHashOf(ownPhone);
        if (observedWidHash) {
          if (rec.selfWidHash && rec.selfWidHash !== observedWidHash) {
            resetAccountForWidChange(teamId, rec, observedWidHash, now());
            idxSet = loadIdx(teamId, rec);
            resetCache = true;
            continue;
          }
          if (!rec.selfWidHash) rec.selfWidHash = observedWidHash;
        }

        // 错误分类与方法 1 -> 2 严格白名单回退
        if (!slice || slice.ok !== true) {
          const why = (slice && typeof slice.why === 'string' && VALID_WHYS.has(slice.why)) ? slice.why : ({ m1: 'idb_err', m3: 'page_err' }[method] || 'mem_err');
          if (method === 'm1' && why === 'text_locked') {
            rec.mode = 'm3';
            rec.cursor = null;
            rec.idbErrStreak = 0;
            saveState();
            emitLog(rec, { method: 'm1', state: 'skip', why });
            return true;
          }
          if (method === 'm3') {
            const transient = why === 'timeout' || why === 'no_login' || why === 'aborted';
            if (!transient) rec.idbErrStreak += 1;
            if (why === 'page_no_api' || why === 'page_no_text' || rec.idbErrStreak >= IDB_ERR_CAP) textUnavailable(rec);
            else rec.cooldownUntil = now() + TRANSIENT_BACKOFF_MS;
            saveState();
            emitLog(rec, { method: 'm3', state: transient ? 'skip' : 'fail', why });
            return true;
          }
          if (method === 'm1') {
            if (M2_FALLBACK_WHYS.has(why)) {
              rec.mode = 'm2';
              rec.cursor = null;
              rec.idbErrStreak = 0;
              saveState();
              emitLog(rec, { method: 'm1', state: 'fail', why });
              return true;
            }
            if (why === 'idb_err') {
              rec.idbErrStreak += 1;
              if (rec.idbErrStreak >= IDB_ERR_CAP) {
                rec.idbErrStreak = 0;
                rec.cooldownUntil = now() + IDB_ERR_COOLDOWN_MS;
                saveState();
                emitLog(rec, { method: 'm1', state: 'fail', why: 'idb_err_cap' });
                return true;
              }
              rec.cooldownUntil = now() + TRANSIENT_BACKOFF_MS;
              saveState();
              emitLog(rec, { method: 'm1', state: 'fail', why: 'idb_err' });
              return true;
            }
            // 瞬态错误（no_login / timeout / aborted）：绝不切 m2
            rec.cooldownUntil = now() + TRANSIENT_BACKOFF_MS;
            saveState();
            emitLog(rec, { method: 'm1', state: 'skip', why });
            return true;
          }
          // 办法 2 错误处理
          if (why === 'mem_no_store' || why === 'mem_err') {
            rec.cooldownUntil = now() + MEM_FAIL_COOLDOWN_MS;
            saveState();
            emitLog(rec, { method: 'm2', state: 'fail', why });
            return true;
          }
          rec.cooldownUntil = now() + TRANSIENT_BACKOFF_MS;
          saveState();
          emitLog(rec, { method: 'm2', state: 'skip', why });
          return true;
        }

        // 成功读到切片：清零 idbErrStreak
        rec.idbErrStreak = 0;
        const rawItems = Array.isArray(slice.items) ? slice.items : [];
        const sliceSkipLid = Math.max(0, Math.floor(Number(slice.skip_lid) || 0));
        const sliceSkipMedia = Math.max(0, Math.floor(Number(slice.skip_media) || 0));
        // 这一片处理完、推进断点时一起记；没传成的片会重读，不能重复记
        const countText = () => {
          rec.textGaps += Math.max(0, Math.floor(Number(slice.gaps) || 0));
          rec.textSeen += Math.max(0, Math.floor(Number(slice.text_seen) || 0));
          rec.textRead += Math.max(0, Math.floor(Number(slice.text_read) || 0));
        };

        // 归一化并经本地 8B 索引 O(1) 过滤跳过已传消息
        const pending = [];
        const batchSeen = new Set();
        let localDup = 0;
        for (const x of rawItems) {
          if (!x || typeof x.mid !== 'string' || !x.mid || !/^[1-9]\d{7,14}$/.test(String(x.peer || ''))) continue;
          const k = keyIdOf(x.mid) || hashOf(accId, x.mid);
          const fp = fingerprint8B(x.peer, k);
          if (idxSet.has(fp) || batchSeen.has(fp)) {
            localDup += 1;
            continue;
          }
          batchSeen.add(fp);
          const item = {
            k,
            peer: String(x.peer),
            out: x.out === true,
            at: Math.round(Number(x.at) || 0),
            approx: false,
            text: String(x.text || ''),
            ...(typeof x.name === 'string' && x.name ? { name: x.name } : {}),
          };
          pending.push({ fp, item });
        }

        // 本片全部被本地 8B 索引拦截（或无可传项）：推进游标，零发包
        if (pending.length === 0) {
          rec.stats.extracted += rawItems.length;
          rec.stats.dup += localDup;
          rec.stats.skip_lid += sliceSkipLid;
          rec.stats.skip_media += sliceSkipMedia;
          countText();
          if (slice.done === true) {
            finishCycle(rec, method);
            saveState();
            emitLog(rec, {
              method,
              state: 'ok',
              why: 'ok',
              extracted: rawItems.length,
              stored: 0,
              dup: localDup,
              skip_lid: sliceSkipLid,
              skip_media: sliceSkipMedia,
            });
            return true;
          }
          rec.cursor = slice.cursor || null;
          saveState();
          if (sliceLoops >= MAX_EMPTY_SLICES_PER_STEP) {
            emitLog(rec, {
              method,
              state: 'partial',
              why: 'ok',
              extracted: rawItems.length,
              stored: 0,
              dup: localDup,
              skip_lid: sliceSkipLid,
              skip_media: sliceSkipMedia,
            });
            return true;
          }
          continue;
        }

        // 有待上传消息：发 POST /api/device/chats { history: true }
        const token = team.tokenPlain();
        if (!token) return false;
        const chunks = splitByBodyBytes(pending, MAX_BODY_BYTES);
        let storedTotal = 0;
        let dupTotal = localDup;
        const newlyIndexed = [];

        for (const chunk of chunks) {
          if (abortedOrDisowned()) return false;
          const sendAt = now();
          rec.lastBatchAt = sendAt;
          rec.batchTimes.push(sendAt);
          if (rec.batchTimes.length > 20) rec.batchTimes = rec.batchTimes.slice(-20);

          let r;
          try {
            r = await team.post('/api/device/chats', {
              v: 1,
              team_id: teamId,
              history: true,
              items: chunk.map((c) => c.item),
            }, token);
          } catch {
            if (abortedOrDisowned()) return false;
            if (newlyIndexed.length) {
              addFingerprints(idxSet, newlyIndexed);
              saveIdx(teamId, rec, idxSet);
            }
            globalCooldownUntil = now() + NET_BACKOFF_MS;
            saveState();
            emitLog(rec, { method, state: 'fail', why: 'offline', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
            return true;
          }

          if (abortedOrDisowned()) return false;

          const d = (r && r.data && typeof r.data === 'object') ? r.data : {};
          const errCode = typeof d.error === 'string' ? d.error : '';

          if (r && r.status === 200 && d.ok === true) {
            if (Array.isArray(d.results)) {
              if (d.results.length !== chunk.length) {
                if (newlyIndexed.length) {
                  addFingerprints(idxSet, newlyIndexed);
                  saveIdx(teamId, rec, idxSet);
                }
                rec.cooldownUntil = now() + TRANSIENT_BACKOFF_MS;
                saveState();
                emitLog(rec, { method, state: 'fail', why: 'bad_resp', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
                return true;
              }
              for (let i = 0; i < chunk.length; i += 1) {
                const stRes = d.results[i];
                if (stRes === 'stored') {
                  storedTotal += 1;
                  newlyIndexed.push(chunk[i].fp);
                } else if (stRes === 'duplicate') {
                  dupTotal += 1;
                  newlyIndexed.push(chunk[i].fp);
                }
              }
            } else {
              storedTotal += chunk.length;
              for (const c of chunk) newlyIndexed.push(c.fp);
            }
            continue;
          }

          if (r && (r.status === 401 || r.status === 403)) {
            if (typeof team.handleAuthFailure === 'function') {
              team.handleAuthFailure(r.status, d, token);
            }
            if (abortedOrDisowned()) return false;
            emitLog(rec, { method, state: 'fail', why: 'auth', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
            return true;
          }

          // 任何非 200：在未中止且所有权有效前提下先保存前序已成功小块的 8B 索引，绝不推进 cursor
          if (newlyIndexed.length) {
            addFingerprints(idxSet, newlyIndexed);
            saveIdx(teamId, rec, idxSet);
          }

          if (r && r.status === 429) {
            if (errCode === 'history_paused') {
              globalCooldownUntil = now() + clampRetryAfterS(d.retry_after_s, 1800) * 1000;
              saveState();
              emitLog(rec, { method, state: 'skip', why: 'history_paused', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
              return true;
            }
            if (errCode === 'history_budget') {
              globalCooldownUntil = now() + clampRetryAfterS(d.retry_after_s, 3600) * 1000;
              saveState();
              emitLog(rec, { method, state: 'skip', why: 'history_budget', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
              return true;
            }
            if (errCode === 'history_peer_cap') {
              rec.cooldownUntil = now() + clampRetryAfterS(d.retry_after_s, 3600) * 1000;
              saveState();
              emitLog(rec, { method, state: 'skip', why: 'history_peer_cap', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
              return true;
            }
            rec.cooldownUntil = now() + clampRetryAfterS(d.retry_after_s, 600) * 1000;
            saveState();
            emitLog(rec, { method, state: 'skip', why: 'rate', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
            return true;
          }

          if (r && r.status === 426) {
            emitLog(rec, { method, state: 'skip', why: 'upgrade', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
            return true;
          }

          if (r && r.status === 503) {
            globalCooldownUntil = now() + NET_BACKOFF_MS;
            saveState();
            emitLog(rec, { method, state: 'skip', why: 'paused', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
            return true;
          }

          // 400 mode_not_supported / 409 / 其它
          rec.cooldownUntil = now() + 3600 * 1000;
          saveState();
          emitLog(rec, { method, state: 'fail', why: errCode === 'mode_not_supported' ? 'mode_err' : 'bad_resp', extracted: rawItems.length, stored: storedTotal, dup: dupTotal, skip_lid: sliceSkipLid, skip_media: sliceSkipMedia });
          return true;
        }

        if (abortedOrDisowned()) return false;

        // 全部成功：写入 8B 加密索引并推进游标
        if (newlyIndexed.length) {
          addFingerprints(idxSet, newlyIndexed);
          saveIdx(teamId, rec, idxSet);
        }
        rec.stats.extracted += rawItems.length;
        rec.stats.stored += storedTotal;
        rec.stats.dup += dupTotal;
        rec.stats.skip_lid += sliceSkipLid;
        rec.stats.skip_media += sliceSkipMedia;
        countText();

        if (slice.done === true) {
          finishCycle(rec, method);
        } else {
          rec.cursor = slice.cursor || null;
        }
        saveState();
        emitLog(rec, {
          method,
          state: slice.done === true ? 'ok' : 'partial',
          why: 'ok',
          extracted: rawItems.length,
          stored: storedTotal,
          dup: dupTotal,
          skip_lid: sliceSkipLid,
          skip_media: sliceSkipMedia,
        });
        return true;
      }

      return false;
    } finally {
      wcBusy.delete(wc);
      if (scanningAccId === accId) scanningAccId = null;
    }
  }

  async function tick() {
    const startMs = now();
    if (!canRunGlobal(startMs)) return false;

    const webAccs = (getAccounts() || []).filter((acc) => (
      acc
      && !isLite(acc)
      && acc.teamId
      && crmOn(acc)
    ));
    if (webAccs.length === 0) return false;

    const st = loadState();
    if (!st || unreadable) return false;

    const n = webAccs.length;
    const startIdx = ((st.rrIndex % n) + n) % n;
    let picked = null;
    let pickedIdx = -1;

    for (let offset = 0; offset < n; offset += 1) {
      const idx = (startIdx + offset) % n;
      const acc = webAccs[idx];
      const accId = String(acc.id);
      if (getLoginState(accId) !== 'logged_in') continue;
      if (isAccountBusy(accId)) continue;
      const wc = getWebContents(accId);
      if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || (typeof wc.isLoading === 'function' && wc.isLoading())) continue;
      if (wcBusy.has(wc) || (wcTimeoutUntil.get(wc) || 0) > startMs) continue;
      const rec = ensureAccountRec(String(acc.teamId));
      if (!rec || !isAccountDue(rec, startMs)) continue;
      picked = acc;
      pickedIdx = idx;
      break;
    }

    if (!picked) return false;

    // 立即推进 Round-Robin 指针到下一个账号，防止大号饿死同机其他团队号
    st.rrIndex = (pickedIdx + 1) % n;
    saveState();

    const roundGen = abortGen;
    running = true;
    try {
      return await stepAccount(picked, roundGen);
    } finally {
      running = false;
    }
  }

  function setFullSyncDays(days) {
    if (!Number.isInteger(days)) return;
    if (days !== 0 && (days < 7 || days > 90)) return;
    fullSyncDays = days;
    if (days === 0) {
      abortAll();
      idxCache.clear();
    }
  }

  function abortAll() {
    abortGen += 1;
  }

  function abortAccount(accId) {
    if (accId == null || accId === '') return;
    bumpEpoch(String(accId));
  }

  function noteAccountNeedsQr(accId) {
    abortAccount(accId);
  }

  function noteResume() {
    lastResumeAt = now();
  }

  function onPersonChanged() {
    abortAll();
    wipeAllFiles();
  }

  function onLogout() {
    abortAll();
    wipeAllFiles();
  }

  function onRevoked() {
    abortAll();
    wipeAllFiles();
  }

  // 401 或 403 disabled：中止扫描并清含原始游标键的 cursor，保留同人 lastCycleCompletedAt 与 8B 索引
  function onTokenGone() {
    abortAll();
    const st = loadState();
    if (!st || unreadable) return;
    let changed = false;
    for (const rec of Object.values(st.accounts)) {
      if (rec.cursor !== null || rec.inProgress) {
        rec.cursor = null;
        rec.inProgress = false;
        changed = true;
      }
    }
    if (changed) saveState();
  }

  function purgeAccount(teamId) {
    if (!teamId) return;
    const tid = String(teamId);
    const st = loadState();
    if (!st || unreadable) return;
    const rec = st.accounts[tid];
    if (!rec) return;
    const slot = rec.slot;
    delete st.accounts[tid];
    idxCache.delete(tid);
    removeIdxFiles(slot);
    saveState();
  }

  function onRemoveAccount(acc) {
    if (!acc) return;
    abortAccount(acc.id);
    if (acc.teamId) purgeAccount(acc.teamId);
  }

  // 仅在团队已登录态下清理收回（teamHidden）、关同步（!teamCrm）或已不存在的 teamId
  function reconcileAccounts() {
    if (!team || !team.enrolled()) return;
    const st = loadState();
    if (!st || unreadable) return;
    const byTeamId = new Map();
    for (const acc of getAccounts() || []) {
      if (acc && acc.teamId) byTeamId.set(String(acc.teamId), acc);
    }
    for (const tid of Object.keys(st.accounts)) {
      const acc = byTeamId.get(tid);
      if (!acc || acc.teamHidden === true || !acc.teamCrm) {
        if (acc) abortAccount(acc.id);
        purgeAccount(tid);
      }
    }
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
    if (timer && timer.unref) timer.unref();
  }

  function stop() {
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    abortAll();
  }

  return {
    start,
    stop,
    tick,
    setFullSyncDays,
    getFullSyncDays: () => fullSyncDays,
    isScanning: (id) => scanningAccId !== null && scanningAccId === String(id),
    isUnreadable: () => unreadable,
    abortAll,
    abortAccount,
    noteAccountNeedsQr,
    noteResume,
    onPersonChanged,
    onLogout,
    onRevoked,
    onTokenGone,
    onRemoveAccount,
    reconcileAccounts,
  };
}

module.exports = {
  STATE_FILE,
  IDX_PREFIX,
  IDX_SUFFIX,
  IDX_MAX_ENTRIES,
  BATCH_MAX_ITEMS,
  TICK_MS,
  UPTIME_MIN_S,
  SETTLE_MS,
  TEXT_RETRY_MS,
  M2_FALLBACK_WHYS,
  fmtCount,
  slotOf,
  memberHashOf,
  selfWidHashOf,
  fingerprint8B,
  formatLogLine,
  createFullSync,
};
