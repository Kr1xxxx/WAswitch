// 本地工作聊天同步前置只读容量与存储兼容性检查主进程编排器（只报数量与结构摘要，绝不导出聊天内容）。
// 仅在团队已登录且电脑空闲时后台静默运行，零 UI 提示、零主动 POST /api/device/logs。
// 结果写入 console.log 并原子持久化到 userData/sync-probe.json（0o600），由 log-upload.js 与 diag-copy.js 尾部搭车带回。
const crypto = require('crypto');
const fs = require('fs');
const { writeJsonAtomic, readJsonRetry } = require('./atomic');
const waPage = require('./wa-page');
const probePage = require('./sync-probe-page');

// 开关：1.0.47 起先关着，代码原样保留；要发的时候把这里改成 true（2026-12-16 产品负责人定）。
// 关着时 main.js 不创建、不启动探测，不写 sync-probe.json，日志和诊断信息里也没有探测摘要
const ENABLED = false;
const STATE_FILE = 'sync-probe.json';
const TICK_MS = 60 * 1000;
const PROBE_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const RETRY_COOLDOWN_MS = 6 * 3600 * 1000;
const RESUME_COOLDOWN_MS = 60 * 1000;
const WC_TIMEOUT_BACKOFF_MS = 60 * 1000;
const UPTIME_MIN_S = 120;
const IDLE_FOCUSED_S = 60;
const TYPED_FOCUSED_MS = 60 * 1000;
const IDLE_HIDDEN_S = 30;
const TYPED_HIDDEN_MS = 30 * 1000;
const SLICE_IDLE_S = 10;
const SLICE_TYPED_MS = 15 * 1000;
const SLICE_YIELD_MS = 120;
const STEP_TIMEOUT_MS = 5000;
const MAX_STEPS_PER_ACCOUNT = 2000;

const WHY_SET = new Set(probePage.WHY_CODES);
const WAY_SET = new Set(probePage.WAY_CODES);
const SHAPE_SET = new Set(probePage.SHAPE_CODES);
const YMD_RE = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const SLOT_RE = /^[0-9a-f]{6}$/;
const DBS_TOKEN_SET = new Set(['ms', 'wc', 'ss', 'opfs']);
const MS_ST_TOKEN_SET = new Set(['c', 'm', 'l']);
const KEYS_RE = /^(?:none|gcm\d{1,4}|other\d{1,4}|gcm\d{1,4},other\d{1,4})$/;

// 大于等于 100 万时用英文逗号千位分隔（通过客户端/服务端/诊断复制三重脱敏零损校验，严禁用下划线）
function fmtCount(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  if (v < 1000000) return String(v);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function slotOf(accId) {
  return crypto.createHash('sha256').update(`wa-probe-slot|${String(accId || '')}`).digest('hex').slice(0, 6);
}

function memberHashOf(member) {
  const m = String(member || '').trim();
  if (!m) return '';
  return crypto.createHash('sha256').update(`probe-member|${m}`).digest('hex').slice(0, 8);
}

function sanitizeYmd(val) {
  const s = String(val || '').trim();
  return YMD_RE.test(s) ? s : 'none';
}

function sanitizeBitmap(val, allowedSet) {
  const s = String(val || '').trim();
  if (!s || s === 'none') return 'none';
  const parts = s.split(',').filter((x) => allowedSet.has(x));
  return parts.length ? [...new Set(parts)].join(',') : 'none';
}

function sanitizeKeys(val) {
  const s = String(val || '').trim();
  return KEYS_RE.test(s) ? s : 'none';
}

function sanitizeAccountRecord(raw, slotFallback = '000000') {
  const r = raw && typeof raw === 'object' ? raw : {};
  const slot = SLOT_RE.test(String(r.slot || '')) ? String(r.slot) : slotFallback;
  const state = r.state === 'ok' ? 'ok' : 'skip';
  const m1 = r.m1 === 'ok' ? 'ok' : 'fail';
  const why = WHY_SET.has(r.why) ? r.why : 'idb_err';
  const way = WAY_SET.has(r.way) ? r.way : 'none';
  const shape = SHAPE_SET.has(r.shape) ? r.shape : 'none';
  const dbs = sanitizeBitmap(r.dbs, DBS_TOKEN_SET);
  const ms_st = sanitizeBitmap(r.ms_st, MS_ST_TOKEN_SET);
  const keys = sanitizeKeys(r.keys);
  const min = sanitizeYmd(r.min);
  const num = (x) => Math.max(0, Math.floor(Number(x) || 0));
  return {
    slot,
    state,
    chats: num(r.chats),
    msgs: num(r.msgs),
    plain: num(r.plain),
    enc: num(r.enc),
    e2e: num(r.e2e),
    opaque: num(r.opaque),
    nonempty: num(r.nonempty),
    empty: num(r.empty),
    min,
    m1,
    why,
    way,
    dbs,
    ms_st,
    shape,
    keys,
    cap: r.cap === true,
  };
}

function formatAccountLine(raw, atYmd) {
  const r = sanitizeAccountRecord(raw);
  const at = YMD_RE.test(String(atYmd || '')) ? String(atYmd) : new Date().toISOString().slice(0, 10);
  const capPart = r.cap ? ' cap=1' : '';
  return `[sync-probe] v=1 slot=${r.slot} state=${r.state} chats=${fmtCount(r.chats)} msgs=${fmtCount(r.msgs)} plain=${fmtCount(r.plain)} enc=${fmtCount(r.enc)} e2e=${fmtCount(r.e2e)} opaque=${fmtCount(r.opaque)} nonempty=${fmtCount(r.nonempty)} empty=${fmtCount(r.empty)} min=${r.min} m1=${r.m1} why=${r.why} way=${r.way} dbs=${r.dbs} ms_st=${r.ms_st} shape=${r.shape} keys=${r.keys} at=${at}${capPart}`;
}

function formatSummaryLine(list, atYmd) {
  const items = Array.isArray(list) ? list.map((x) => sanitizeAccountRecord(x)) : [];
  const at = YMD_RE.test(String(atYmd || '')) ? String(atYmd) : new Date().toISOString().slice(0, 10);
  let ok = 0;
  let skip = 0;
  let chats = 0;
  let msgs = 0;
  let plain = 0;
  let enc = 0;
  let e2e = 0;
  let opaque = 0;
  let nonempty = 0;
  let empty = 0;
  let m1Ok = 0;
  let m1Fail = 0;
  let min = 'none';
  let anyCap = false;

  for (const r of items) {
    if (r.state === 'ok') {
      ok += 1;
      if (r.m1 === 'ok') m1Ok += 1;
      else m1Fail += 1;
    } else {
      skip += 1;
    }
    chats += r.chats;
    msgs += r.msgs;
    plain += r.plain;
    enc += r.enc;
    e2e += r.e2e;
    opaque += r.opaque;
    nonempty += r.nonempty;
    empty += r.empty;
    if (r.min !== 'none' && (min === 'none' || r.min < min)) min = r.min;
    if (r.cap) anyCap = true;
  }

  const capPart = anyCap ? ' cap=1' : '';
  return `[sync-probe-sum] v=1 web=${fmtCount(items.length)} ok=${fmtCount(ok)} skip=${fmtCount(skip)} chats=${fmtCount(chats)} msgs=${fmtCount(msgs)} plain=${fmtCount(plain)} enc=${fmtCount(enc)} e2e=${fmtCount(e2e)} opaque=${fmtCount(opaque)} nonempty=${fmtCount(nonempty)} empty=${fmtCount(empty)} min=${min} m1_ok=${fmtCount(m1Ok)} m1_fail=${fmtCount(m1Fail)} at=${at}${capPart}`;
}

function createSyncProbe(opts = {}) {
  const {
    file,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    uptimeSec = () => process.uptime(),
    appVersion = () => '',
    isTeamReady = () => false,
    getMember = () => '',
    isGlobalBusy = () => false,
    isWindowFocused = () => false,
    isLocked = () => false,
    getPage = () => 'account',
    getSystemIdleTime = () => 0,
    getLastTypedAt = () => 0,
    getWebAccounts = () => [],
    isParked = () => false,
    getLoginState = () => 'unknown',
    getWebContents = () => null,
    isAccountBusy = () => false,
    runIsolated = waPage.runIsolated,
    runPageAction = null,
    log = (line) => console.log(line),
    tickMs = TICK_MS,
    sliceYieldMs = SLICE_YIELD_MS,
    stepTimeoutMs = STEP_TIMEOUT_MS,
  } = opts;

  let timer = null;
  let running = false;
  let stopped = false;
  let abortGen = 0;
  let scanningAccId = null;
  let activeWc = null;
  let activeRunId = '';
  let lastResumeAt = 0;
  let lastRetryAt = 0;
  let cachedState = null; // { memberHash, doneVersion, doneAt, summaryLines }
  const accEpochs = new Map();
  const wcBusy = new WeakSet();
  const wcTimeoutUntil = new WeakMap();

  const epochOf = (id) => accEpochs.get(String(id)) || 0;
  const bumpEpoch = (id) => {
    const k = String(id);
    accEpochs.set(k, (accEpochs.get(k) || 0) + 1);
  };

  function loadPersisted() {
    if (!file) return null;
    const got = readJsonRetry(file);
    if (got.unread) return { unread: true };
    if (!got.value || typeof got.value !== 'object') return null;
    const v = got.value;
    const lines = Array.isArray(v.summaryLines)
      ? v.summaryLines.filter((l) => typeof l === 'string' && l.trim())
      : [];
    return {
      memberHash: typeof v.memberHash === 'string' ? v.memberHash : '',
      doneVersion: typeof v.doneVersion === 'string' ? v.doneVersion : '',
      doneAt: Number.isFinite(v.doneAt) ? v.doneAt : 0,
      summaryLines: lines,
    };
  }

  function savePersisted(next) {
    cachedState = next;
    if (!file) return;
    try {
      writeJsonAtomic(file, { v: 1, ...next }, 2, { mode: 0o600 });
    } catch {
      // 写盘失败不影响软件正常运行
    }
  }

  function clearPersisted() {
    cachedState = null;
    lastRetryAt = 0;
    if (!file) return;
    try { fs.rmSync(file, { force: true }); } catch {}
  }

  function invokeAction(wc, runId, action) {
    if (typeof runPageAction === 'function') {
      return runPageAction(wc, { runId, action }, { timeout: stepTimeoutMs, caller: 'syncProbe', observe: false });
    }
    const code = probePage.buildProbeScript({ runId, action });
    return runIsolated(wc, code, { timeout: stepTimeoutMs, caller: 'syncProbe', observe: false });
  }

  function sendAbortBestEffort(wc, runId) {
    if (!wc || !runId) return;
    try {
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
      Promise.resolve(invokeAction(wc, runId, 'abort')).catch(() => {});
    } catch {}
  }

  function isUserIdleForStart(nowMs) {
    const idleS = Number(getSystemIdleTime()) || 0;
    const typedAgo = nowMs - (Number(getLastTypedAt()) || 0);
    const focused = Boolean(isWindowFocused()) && !Boolean(isLocked());
    if (focused) {
      if (getPage() === 'editor') return false;
      return idleS >= IDLE_FOCUSED_S && typedAgo >= TYPED_FOCUSED_MS;
    }
    return idleS >= IDLE_HIDDEN_S && typedAgo >= TYPED_HIDDEN_MS;
  }

  function isUserIdleForSlice(nowMs) {
    const idleS = Number(getSystemIdleTime()) || 0;
    const typedAgo = nowMs - (Number(getLastTypedAt()) || 0);
    return idleS >= SLICE_IDLE_S && typedAgo >= SLICE_TYPED_MS;
  }

  function isDue(nowMs, mh, ver) {
    if (lastRetryAt > 0 && nowMs >= lastRetryAt && (nowMs - lastRetryAt) < RETRY_COOLDOWN_MS) {
      return false;
    }
    const disk = cachedState || loadPersisted();
    if (disk && disk.unread) return false;
    if (disk && disk.memberHash === mh && disk.doneAt > 0) {
      if (disk.doneVersion === ver) return false;
      if (nowMs >= disk.doneAt && (nowMs - disk.doneAt) < PROBE_INTERVAL_MS) return false;
    }
    return true;
  }

  function canStart(nowMs) {
    if (stopped || running) return false;
    if (!isTeamReady()) return false;
    if (isGlobalBusy()) return false;
    if ((Number(uptimeSec()) || 0) < UPTIME_MIN_S) return false;
    if (lastResumeAt > 0 && nowMs >= lastResumeAt && (nowMs - lastResumeAt) < RESUME_COOLDOWN_MS) return false;
    if (!isUserIdleForStart(nowMs)) return false;
    const mh = memberHashOf(getMember());
    if (!mh) return false;
    return isDue(nowMs, mh, String(appVersion() || ''));
  }

  async function probeOneAccount(acc, roundGen) {
    const accId = String(acc.id);
    const slot = slotOf(accId);
    const emptySkip = (why) => sanitizeAccountRecord({ slot, state: 'skip', m1: 'fail', why, way: 'none' }, slot);

    if (isParked(acc)) return { kind: 'result', record: emptySkip('parked') };
    if (getLoginState(accId) !== 'logged_in') return { kind: 'result', record: emptySkip('no_login') };
    if (isAccountBusy(accId)) return { kind: 'transient' };

    const wc = getWebContents(accId);
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || (typeof wc.isLoading === 'function' && wc.isLoading())) {
      return { kind: 'transient' };
    }
    const nowMs = now();
    if (wcBusy.has(wc)) return { kind: 'transient' };
    if ((wcTimeoutUntil.get(wc) || 0) > nowMs) return { kind: 'transient' };

    const startEpoch = epochOf(accId);
    const runId = `${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
    wcBusy.add(wc);
    scanningAccId = accId;
    activeWc = wc;
    activeRunId = runId;

    const shouldAbort = () => (
      stopped
      || abortGen !== roundGen
      || epochOf(accId) !== startEpoch
      || !isTeamReady()
      || isGlobalBusy()
      || isParked(acc)
      || getLoginState(accId) !== 'logged_in'
      || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())
      || (typeof wc.isLoading === 'function' && wc.isLoading())
    );

    try {
      let res = await invokeAction(wc, runId, 'init');
      if (res && res.timeout) {
        wcTimeoutUntil.set(wc, now() + WC_TIMEOUT_BACKOFF_MS);
        sendAbortBestEffort(wc, runId);
        return { kind: 'result', record: sanitizeAccountRecord({ slot, state: 'ok', m1: 'fail', why: 'timeout', way: 'none' }, slot) };
      }
      if (!res || !res.ok || !res.value || typeof res.value !== 'object') {
        sendAbortBestEffort(wc, runId);
        return { kind: 'result', record: sanitizeAccountRecord({ slot, state: 'ok', m1: 'fail', why: 'idb_err', way: 'none' }, slot) };
      }
      let cur = res.value;
      let steps = 0;

      while (!cur.done && steps < MAX_STEPS_PER_ACCOUNT) {
        steps += 1;
        if (shouldAbort() || !isUserIdleForSlice(now())) {
          sendAbortBestEffort(wc, runId);
          return { kind: 'aborted' };
        }
        if (sliceYieldMs > 0) await sleep(sliceYieldMs);
        if (shouldAbort() || !isUserIdleForSlice(now())) {
          sendAbortBestEffort(wc, runId);
          return { kind: 'aborted' };
        }
        const nextAction = cur.needSample ? 'sample' : 'step';
        res = await invokeAction(wc, runId, nextAction);
        if (res && res.timeout) {
          wcTimeoutUntil.set(wc, now() + WC_TIMEOUT_BACKOFF_MS);
          sendAbortBestEffort(wc, runId);
          return { kind: 'result', record: sanitizeAccountRecord({ slot, state: 'ok', m1: 'fail', why: 'timeout', way: 'none' }, slot) };
        }
        if (!res || !res.ok || !res.value || typeof res.value !== 'object') {
          sendAbortBestEffort(wc, runId);
          return { kind: 'result', record: sanitizeAccountRecord({ slot, state: 'ok', m1: 'fail', why: 'idb_err', way: 'none' }, slot) };
        }
        cur = res.value;
      }

      if (!cur.done) {
        sendAbortBestEffort(wc, runId);
        return { kind: 'result', record: sanitizeAccountRecord({ slot, state: 'ok', m1: 'fail', why: 'timeout', way: 'none' }, slot) };
      }
      if (shouldAbort()) {
        return { kind: 'aborted' };
      }
      const state = cur.why === 'no_login' || cur.why === 'parked' ? 'skip' : 'ok';
      return { kind: 'result', record: sanitizeAccountRecord({ ...cur, slot, state }, slot) };
    } finally {
      wcBusy.delete(wc);
      if (scanningAccId === accId) scanningAccId = null;
      if (activeWc === wc) activeWc = null;
      if (activeRunId === runId) activeRunId = '';
    }
  }

  async function tick() {
    const startMs = now();
    if (!canStart(startMs)) return false;

    const webAccs = (getWebAccounts() || []).filter((a) => a && a.mode !== 'lite');
    if (webAccs.length === 0) {
      lastRetryAt = startMs;
      return false;
    }

    const startMemberHash = memberHashOf(getMember());
    const ver = String(appVersion() || '');
    const roundGen = abortGen;
    running = true;

    try {
      const records = [];
      let hadAborted = false;
      let hadTransient = false;
      let okCount = 0;

      for (const acc of webAccs) {
        if (stopped || abortGen !== roundGen || !isTeamReady() || isGlobalBusy()) {
          hadAborted = true;
          break;
        }
        const r = await probeOneAccount(acc, roundGen);
        if (r.kind === 'aborted') {
          hadAborted = true;
          break;
        }
        if (r.kind === 'transient') {
          hadTransient = true;
          continue;
        }
        if (r.kind === 'result' && r.record) {
          records.push(r.record);
          if (r.record.state === 'ok') okCount += 1;
        }
      }

      // 切人、退登或中途被外部中止：绝不落盘脏结果
      if (stopped || abortGen !== roundGen || memberHashOf(getMember()) !== startMemberHash) {
        lastRetryAt = now();
        return false;
      }

      const endMs = now();
      if (okCount === 0 && (hadAborted || hadTransient || records.length === 0)) {
        lastRetryAt = endMs;
        return false;
      }

      const atYmd = new Date(endMs).toISOString().slice(0, 10);
      const lines = records.map((rec) => formatAccountLine(rec, atYmd));
      lines.push(formatSummaryLine(records, atYmd));
      for (const line of lines) log(line);

      const completed = okCount > 0 || (!hadAborted && !hadTransient && records.length === webAccs.length);
      if (completed) {
        savePersisted({
          memberHash: startMemberHash,
          doneVersion: ver,
          doneAt: endMs,
          summaryLines: lines,
        });
      } else {
        lastRetryAt = endMs;
      }
      return true;
    } finally {
      running = false;
    }
  }

  function abortAll() {
    abortGen += 1;
    if (activeWc && activeRunId) {
      sendAbortBestEffort(activeWc, activeRunId);
    }
  }

  function abortAccount(accId) {
    if (accId == null) return;
    const k = String(accId);
    bumpEpoch(k);
    if (scanningAccId === k && activeWc && activeRunId) {
      sendAbortBestEffort(activeWc, activeRunId);
    }
  }

  function noteAccountNeedsQr(accId) {
    abortAccount(accId);
  }

  function noteResume() {
    lastResumeAt = now();
  }

  function onPersonChanged() {
    abortAll();
    clearPersisted();
  }

  function onLogout() {
    abortAll();
    clearPersisted();
  }

  function getSummaryLines() {
    const mh = memberHashOf(getMember());
    if (!mh) return [];
    const st = cachedState || loadPersisted();
    if (!st || st.unread || st.memberHash !== mh) return [];
    return Array.isArray(st.summaryLines) ? [...st.summaryLines] : [];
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
    isScanning: (id) => scanningAccId !== null && scanningAccId === String(id),
    abortAll,
    abortAccount,
    noteAccountNeedsQr,
    noteResume,
    onPersonChanged,
    onLogout,
    getSummaryLines,
  };
}

module.exports = {
  ENABLED,
  STATE_FILE,
  TICK_MS,
  PROBE_INTERVAL_MS,
  RETRY_COOLDOWN_MS,
  RESUME_COOLDOWN_MS,
  WC_TIMEOUT_BACKOFF_MS,
  UPTIME_MIN_S,
  fmtCount,
  slotOf,
  memberHashOf,
  formatAccountLine,
  formatSummaryLine,
  createSyncProbe,
};
