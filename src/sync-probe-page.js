// 本地工作聊天同步前置只读容量与存储兼容性检查（只报数量与结构摘要，绝不导出聊天内容）。
// 本文件无 Electron 依赖，提供纯解析函数与隔离世界（ISOLATED_WORLD=1001）只读探针脚本生成器。
// 硬边界：
// - 绝不修改页面 DOM、不注入 MAIN world、不点击、不滚动、不改焦点、不写 IndexedDB/localStorage；
// - 任何 cursor.primaryKey、chatJid、sampleKey、密钥字节或试解正文严禁离开隔离世界；
// - 严格四重只读 IDB 守卫 + 4500ms 硬 deadline + finally 立刻 db.close() 并销毁闭包；
// - 仅扫白名单库（model-storage 小元表与 wawc），严禁扫其他 localStorage、严禁 unwrapKey、严禁 AES-CBC 盲试。

const HARD_DEADLINE_MS = 4500;
const SLICE_KEYS = 1000;
const SLICE_RECORDS = 200;
const SLICE_MS = 20;
const SAMPLE_RECORD_MAX = 300;
const MAX_FALLBACK_RECORDS = 150000;
const META_STORE_CAP = 200;
const SAMPLE_ENC_MAX = 3;
const MIN_VALID_TS_SEC = 1262304000; // 2010-01-01T00:00:00Z
const MAX_VALID_TS_SEC = 4102444800; // 2100-01-01T00:00:00Z

const WHY_CODES = Object.freeze([
  'ok', 'parked', 'no_login', 'no_db', 'bad_schema', 'no_sample',
  'no_key', 'key_locked', 'dec_fail', 'idb_err', 'timeout', 'aborted',
]);
const WAY_CODES = Object.freeze(['plain', 'ck_nonext', 'ck_ext', 'raw_k', 'none']);
const SHAPE_CODES = Object.freeze(['str_body', 'ab_body', 'obj_enc', 'b64_like', 'opaque', 'none']);

const DM_PN_RE = /^(\d{6,20})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/;
const DM_LID_RE = /^(\d{5,25})(?::\d+)?@lid$/;
const EXCLUDE_JID_RE = /@(?:g\.us|broadcast|newsletter)$/;
const COMPOSITE_KEY_RE = /^(?:true|false)_([^_]+)_/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const META_STORE_RE = /^(?:keys?|crypto|enc|meta)$/i;

function isStrictBase64(str) {
  if (typeof str !== 'string') return false;
  if (str.length < 32 || (str.length % 4) !== 0) return false;
  if (/\s/.test(str)) return false;
  return STRICT_B64_RE.test(str);
}

function extractCompositeJid(key) {
  if (typeof key !== 'string') return '';
  const m = COMPOSITE_KEY_RE.exec(key.trim());
  return m ? m[1] : '';
}

function extractJid(val) {
  if (!val) return '';
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return '';
    const comp = extractCompositeJid(s);
    if (comp) return comp;
    if (s.includes('@')) return s;
    return '';
  }
  if (typeof val === 'object') {
    if (typeof val._serialized === 'string' && val._serialized.includes('@')) {
      return extractJid(val._serialized);
    }
    if (typeof val.remote === 'string' || (val.remote && typeof val.remote === 'object')) {
      const r = extractJid(val.remote);
      if (r) return r;
    }
    if (typeof val.user === 'string' && typeof val.server === 'string' && val.user && val.server) {
      return `${val.user}@${val.server}`;
    }
  }
  return '';
}

function classifyJid(jid) {
  if (typeof jid !== 'string' || !jid) return 'unknown';
  const s = jid.trim();
  if (s === 'status@broadcast' || EXCLUDE_JID_RE.test(s)) return 'exclude';
  if (DM_PN_RE.test(s) || DM_LID_RE.test(s)) return 'dm';
  return 'unknown';
}

function chatJidOfMsg(rec, primaryKey) {
  if (rec && typeof rec === 'object') {
    if (rec.isGroup === true) return '__group__';
    for (const k of ['chatId', 'remote', 'chat', 'id']) {
      const j = extractJid(rec[k]);
      if (j) {
        if (classifyJid(j) === 'exclude') return j;
        if (rec.author || rec.participant) return '__group__';
        return j;
      }
    }
    const f = extractJid(rec.from);
    const t = extractJid(rec.to);
    if (classifyJid(f) === 'exclude') return f;
    if (classifyJid(t) === 'exclude') return t;
    if (rec.author || rec.participant) return '__group__';
    if (rec.fromMe === true && t) return t;
    if (rec.fromMe === false && f) return f;
    if (f) return f;
    if (t) return t;
  }
  const pkJid = extractCompositeJid(primaryKey);
  if (pkJid) return pkJid;
  return '';
}

function isBinaryBuf(v) {
  if (!v) return false;
  if (v instanceof ArrayBuffer) return v.byteLength > 0;
  if (ArrayBuffer.isView(v)) return v.byteLength > 0;
  return false;
}

function isEncObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || isBinaryBuf(v)) return false;
  const hasIv = isBinaryBuf(v.iv) || (typeof v.iv === 'string' && v.iv.length >= 8) || (Array.isArray(v.iv) && v.iv.length >= 8);
  if (!hasIv) return false;
  for (const k of ['ciphertext', 'data', 'payload', 'enc']) {
    const f = v[k];
    if (isBinaryBuf(f) || (typeof f === 'string' && f.length >= 16) || (Array.isArray(f) && f.length >= 16)) {
      return true;
    }
  }
  return false;
}

function isEncEnvelope(v) {
  return isBinaryBuf(v) || isEncObject(v);
}

function toBytes(v) {
  if (!v) return null;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && x >= 0 && x <= 255)) {
    return new Uint8Array(v);
  }
  if (typeof v === 'string' && v.length >= 12 && !/\s/.test(v) && /^[A-Za-z0-9+/]+=*$/.test(v)) {
    try {
      const bin = atob(v);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

function extractDecryptCandidates(rec) {
  const out = [];
  const addObj = (obj) => {
    if (!isEncObject(obj)) return;
    const iv = toBytes(obj.iv);
    if (!iv || iv.byteLength < 8 || iv.byteLength > 16) return;
    const aad = obj.aad ? toBytes(obj.aad) : (obj.additionalData ? toBytes(obj.additionalData) : null);
    for (const k of ['ciphertext', 'data', 'payload', 'enc']) {
      const ct = toBytes(obj[k]);
      if (ct && ct.byteLength >= 17) {
        out.push({ iv, ct, aad });
        break;
      }
    }
  };
  const addPacked = (raw) => {
    const b = toBytes(raw);
    if (!b || b.byteLength < 29) return;
    // [12B IV | ct]
    out.push({ iv: b.subarray(0, 12), ct: b.subarray(12), aad: null });
    // [1B ver | 12B IV | ct]
    if (b.byteLength >= 30) {
      out.push({ iv: b.subarray(1, 13), ct: b.subarray(13), aad: null });
    }
  };
  if (isBinaryBuf(rec) || (typeof rec === 'string' && isStrictBase64(rec))) {
    addPacked(rec);
    return out;
  }
  if (rec && typeof rec === 'object') {
    addObj(rec);
    for (const k of ['body', 'ciphertext', 'enc', 'encryptedData', 'payload']) {
      const f = rec[k];
      if (!f) continue;
      if (isEncObject(f)) addObj(f);
      else if (isBinaryBuf(f) || (typeof f === 'string' && isStrictBase64(f))) addPacked(f);
    }
  }
  return out;
}

function validateDecryptedBytes(u8) {
  if (!u8 || u8.byteLength === 0) return false;
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(u8);
  } catch {
    return false;
  }
  if (!text.trim()) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && (typeof parsed === 'object' || typeof parsed === 'string')) return true;
  } catch {}
  let ctrl = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) ctrl += 1;
  }
  return (ctrl / text.length) < 0.1;
}

function extractTs(rec) {
  if (!rec || typeof rec !== 'object') return 0;
  for (const k of ['t', 'timestamp', 'ts', 'messageTimestamp', 'createdAt']) {
    let n = Number(rec[k]);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n > 1e12) n = Math.floor(n / 1000);
    else n = Math.floor(n);
    if (n >= MIN_VALID_TS_SEC && n <= MAX_VALID_TS_SEC) return n;
  }
  return 0;
}

function tsToYmd(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < MIN_VALID_TS_SEC || n > MAX_VALID_TS_SEC) return 'none';
  return new Date(n * 1000).toISOString().slice(0, 10);
}

function classifyMessage(rec, primaryKey) {
  if (rec == null) return { kind: 'unclassified', shape: 'none', sample: false, ts: 0 };
  if (isBinaryBuf(rec)) {
    const pkJid = extractCompositeJid(primaryKey);
    const pkCls = classifyJid(pkJid);
    if (pkCls === 'exclude') return { kind: 'skip', shape: 'none', sample: false, ts: 0 };
    if (pkCls === 'dm') return { kind: 'enc', shape: 'ab_body', sample: true, ts: 0 };
    return { kind: 'opaque', shape: 'opaque', sample: true, ts: 0 };
  }
  if (typeof rec !== 'object') {
    if (typeof rec === 'string' && isStrictBase64(rec)) {
      const pkJid = extractCompositeJid(primaryKey);
      const pkCls = classifyJid(pkJid);
      if (pkCls === 'exclude') return { kind: 'skip', shape: 'none', sample: false, ts: 0 };
      if (pkCls === 'dm') return { kind: 'enc', shape: 'b64_like', sample: true, ts: 0 };
      return { kind: 'opaque', shape: 'opaque', sample: true, ts: 0 };
    }
    return { kind: 'unclassified', shape: 'none', sample: false, ts: 0 };
  }

  const ts = extractTs(rec);
  const jid = chatJidOfMsg(rec, primaryKey);
  if (jid === '__group__' || classifyJid(jid) === 'exclude') {
    return { kind: 'skip', shape: 'none', sample: false, ts: 0 };
  }

  if (!jid) {
    if (isEncObject(rec)) return { kind: 'opaque', shape: 'opaque', sample: true, ts };
    for (const k of ['body', 'ciphertext', 'enc', 'encryptedData', 'payload']) {
      const f = rec[k];
      if (isEncEnvelope(f) || isStrictBase64(f)) {
        return { kind: 'opaque', shape: 'opaque', sample: true, ts };
      }
    }
    return { kind: 'unclassified', shape: 'none', sample: false, ts };
  }

  if (classifyJid(jid) !== 'dm') {
    return { kind: 'skip', shape: 'none', sample: false, ts: 0 };
  }

  if (rec.type === 'ciphertext') {
    return { kind: 'e2e', shape: 'none', sample: false, ts };
  }

  if (isEncObject(rec)) {
    return { kind: 'enc', shape: 'obj_enc', sample: true, ts };
  }
  if (isBinaryBuf(rec.body)) {
    return { kind: 'enc', shape: 'ab_body', sample: true, ts };
  }
  if (isEncObject(rec.body)) {
    return { kind: 'enc', shape: 'obj_enc', sample: true, ts };
  }
  for (const k of ['ciphertext', 'enc', 'encryptedData', 'payload']) {
    const f = rec[k];
    if (isBinaryBuf(f)) return { kind: 'enc', shape: 'ab_body', sample: true, ts };
    if (isEncObject(f)) return { kind: 'enc', shape: 'obj_enc', sample: true, ts };
    if (isStrictBase64(f)) return { kind: 'enc', shape: 'b64_like', sample: true, ts };
  }

  if (rec.type === 'chat') {
    if (typeof rec.body === 'string' && rec.body.trim().length > 0) {
      if (isStrictBase64(rec.body)) return { kind: 'enc', shape: 'b64_like', sample: true, ts };
      return { kind: 'text_plain', shape: 'str_body', sample: false, ts };
    }
    return { kind: 'plain_other', shape: typeof rec.body === 'string' ? 'str_body' : 'none', sample: false, ts };
  }

  if (typeof rec.type === 'string' && rec.type) {
    return { kind: 'plain_other', shape: typeof rec.body === 'string' && rec.body.trim().length > 0 ? 'str_body' : 'none', sample: false, ts };
  }

  return { kind: 'unclassified', shape: 'none', sample: false, ts };
}

function isMajorityPlain(textPlain, enc) {
  const tp = Math.max(0, Number(textPlain) || 0);
  const en = Math.max(0, Number(enc) || 0);
  if (tp <= 0) return false;
  return (tp / (tp + en)) >= 0.95;
}

// 复合主键快速路径：将抽样比例精确映射到总量，严格保证 plain + enc + e2e === msgs 与 nonempty + empty === msgs
function scaleSampleCounts(totalKeys, sample) {
  const sTp = sample.textPlain || 0;
  const sPo = sample.plainOther || 0;
  const sEncNonOpq = sample.encNonOpaque || 0;
  const sOpq = sample.opaque || 0;
  const sE2e = sample.e2e || 0;
  const sValid = sTp + sPo + sEncNonOpq + sOpq + sE2e;
  const sSeen = sValid + (sample.skip || 0) + (sample.unclassified || 0);
  if (sValid <= 0 || sSeen <= 0 || totalKeys <= 0) {
    return { msgs: 0, plain: 0, enc: 0, e2e: 0, opaque: 0, nonempty: 0, empty: 0 };
  }
  if (totalKeys <= sSeen) {
    const plain = sTp + sPo;
    const enc = sEncNonOpq + sOpq;
    const msgs = plain + enc + sE2e;
    return { msgs, plain, enc, e2e: sE2e, opaque: sOpq, nonempty: sTp, empty: msgs - sTp };
  }
  const estMsgs = Math.max(sValid, Math.round((totalKeys * sValid) / sSeen));
  const buckets = [
    { key: 'tp', raw: sTp },
    { key: 'po', raw: sPo },
    { key: 'enc', raw: sEncNonOpq },
    { key: 'opq', raw: sOpq },
    { key: 'e2e', raw: sE2e },
  ];
  const out = { tp: 0, po: 0, enc: 0, opq: 0, e2e: 0 };
  let sum = 0;
  const rems = [];
  for (const b of buckets) {
    if (b.raw <= 0) continue;
    const exact = (estMsgs * b.raw) / sValid;
    const floorVal = Math.max(1, Math.floor(exact));
    out[b.key] = floorVal;
    sum += floorVal;
    rems.push({ key: b.key, rem: exact - Math.floor(exact) });
  }
  rems.sort((a, b) => b.rem - a.rem);
  let idx = 0;
  while (sum < estMsgs && rems.length > 0) {
    out[rems[idx % rems.length].key] += 1;
    sum += 1;
    idx += 1;
  }
  while (sum > estMsgs && rems.length > 0) {
    let reduced = false;
    for (let i = rems.length - 1; i >= 0 && sum > estMsgs; i -= 1) {
      const k = rems[i].key;
      if (out[k] > 1) { out[k] -= 1; sum -= 1; reduced = true; }
    }
    if (!reduced) break;
  }
  const plain = out.tp + out.po;
  const enc = out.enc + out.opq;
  const msgs = plain + enc + out.e2e;
  return { msgs, plain, enc, e2e: out.e2e, opaque: out.opq, nonempty: out.tp, empty: msgs - out.tp };
}

function buildProbeScript({ runId, action }) {
  const cfg = JSON.stringify({
    runId: String(runId || ''),
    action: String(action || ''),
    deadlineMs: HARD_DEADLINE_MS,
    sliceKeys: SLICE_KEYS,
    sliceRecords: SLICE_RECORDS,
    sliceMs: SLICE_MS,
    sampleRecordMax: SAMPLE_RECORD_MAX,
    maxFallbackRecords: MAX_FALLBACK_RECORDS,
    metaStoreCap: META_STORE_CAP,
    sampleEncMax: SAMPLE_ENC_MAX,
    minValidTs: MIN_VALID_TS_SEC,
    maxValidTs: MAX_VALID_TS_SEC,
  });

  return `(async () => {
  const CFG = ${cfg};
  const deadline = performance.now() + CFG.deadlineMs;
  const expired = () => performance.now() >= deadline;

  const DM_PN_RE = /^(\\d{6,20})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/;
  const DM_LID_RE = /^(\\d{5,25})(?::\\d+)?@lid$/;
  const EXCLUDE_JID_RE = /@(?:g\\.us|broadcast|newsletter)$/;
  const COMPOSITE_KEY_RE = /^(?:true|false)_([^_]+)_/;
  const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
  const META_STORE_RE = /^(?:keys?|crypto|enc|meta)$/i;
  const TIME_INDEX_RE = /^(?:t|ts|timestamp|time|createdAt)$/i;

  const isStrictBase64 = ${isStrictBase64.toString()};
  const extractCompositeJid = ${extractCompositeJid.toString()};
  const extractJid = ${extractJid.toString()};
  const classifyJid = ${classifyJid.toString()};
  const chatJidOfMsg = ${chatJidOfMsg.toString()};
  const isBinaryBuf = ${isBinaryBuf.toString()};
  const isEncObject = ${isEncObject.toString()};
  const isEncEnvelope = ${isEncEnvelope.toString()};
  const toBytes = ${toBytes.toString()};
  const extractDecryptCandidates = ${extractDecryptCandidates.toString()};
  const validateDecryptedBytes = ${validateDecryptedBytes.toString()};
  const MIN_VALID_TS_SEC = CFG.minValidTs;
  const MAX_VALID_TS_SEC = CFG.maxValidTs;
  const extractTs = ${extractTs.toString()};
  const tsToYmd = ${tsToYmd.toString()};
  const classifyMessage = ${classifyMessage.toString()};
  const isMajorityPlain = ${isMajorityPlain.toString()};
  const scaleSampleCounts = ${scaleSampleCounts.toString()};

  function cleanup(st) {
    if (st) {
      if (st.db) {
        try { st.db.onversionchange = null; st.db.close(); } catch {}
        st.db = null;
      }
      st.gcmKeys = null;
      st.headKeys = null;
      st.midKeys = null;
      st.tailKeys = null;
      st.msgSampleKeys = null;
      st.encSampleKeys = null;
      st.chatLastKey = undefined;
      st.msgLastKey = undefined;
    }
    globalThis.__waSyncProbe = null;
  }

  function makeResult(st, overrides) {
    const base = st || {};
    const o = overrides || {};
    return {
      done: o.done !== undefined ? o.done : true,
      stage: o.stage || base.stage || 'done',
      needSample: o.needSample === true,
      m1: o.m1 || 'fail',
      why: o.why || 'idb_err',
      way: o.way || 'none',
      chats: o.chats !== undefined ? o.chats : (base.chats || 0),
      msgs: o.msgs !== undefined ? o.msgs : (base.msgs || 0),
      plain: o.plain !== undefined ? o.plain : (base.plain || 0),
      enc: o.enc !== undefined ? o.enc : (base.enc || 0),
      e2e: o.e2e !== undefined ? o.e2e : (base.e2e || 0),
      opaque: o.opaque !== undefined ? o.opaque : (base.opaque || 0),
      nonempty: o.nonempty !== undefined ? o.nonempty : (base.nonempty || 0),
      empty: o.empty !== undefined ? o.empty : (base.empty || 0),
      min: o.min !== undefined ? o.min : tsToYmd(base.minTs || 0),
      dbs: o.dbs !== undefined ? o.dbs : (base.dbs || 'none'),
      ms_st: o.ms_st !== undefined ? o.ms_st : (base.ms_st || 'none'),
      shape: o.shape !== undefined ? o.shape : (base.shape || 'none'),
      keys: o.keys !== undefined ? o.keys : (base.keysSummary || 'none'),
      cap: o.cap !== undefined ? !!o.cap : !!base.cap,
    };
  }

  function idbReq(r) {
    return new Promise((ok, bad) => {
      r.onsuccess = () => ok(r.result);
      r.onerror = () => bad(r.error || new Error('idb_req_err'));
    });
  }

  function openReadonlyDb(name, onVersionChange) {
    return new Promise((ok, bad) => {
      let abortedUpgrade = false;
      const r = indexedDB.open(name);
      r.onupgradeneeded = () => {
        abortedUpgrade = true;
        try { r.transaction.abort(); } catch {}
      };
      r.onblocked = () => bad(new Error('blocked'));
      r.onerror = () => bad(abortedUpgrade ? new Error('upgraded') : (r.error || new Error('open_err')));
      r.onsuccess = () => {
        const db = r.result;
        if (expired()) {
          try { db.close(); } catch {}
          bad(new Error('timeout'));
          return;
        }
        db.onversionchange = () => {
          try { db.close(); } catch {}
          if (onVersionChange) onVersionChange();
        };
        ok(db);
      };
    });
  }

  async function collectKeysFromStore(db, storeName, gcmKeys, seenKeys, otherRef, checkCountCap) {
    if (expired()) return;
    let count = 0;
    try {
      count = await idbReq(db.transaction(storeName, 'readonly').objectStore(storeName).count());
    } catch {
      return;
    }
    if (checkCountCap && count > CFG.metaStoreCap) return;
    if (count === 0) return;

    const rawValues = [];
    await new Promise((ok) => {
      let n = 0;
      const req = db.transaction(storeName, 'readonly').objectStore(storeName).openCursor();
      req.onerror = () => ok();
      req.onsuccess = () => {
        if (expired()) return ok();
        const cur = req.result;
        if (!cur || n >= CFG.metaStoreCap) return ok();
        n += 1;
        rawValues.push(cur.value);
        cur.continue();
      };
    });

    const isKeyStore = /^keys?$/i.test(storeName);
    const walk = async (val, depth, keyHint) => {
      if (expired() || val == null || depth > 3) return;
      if (typeof CryptoKey !== 'undefined' && val instanceof CryptoKey) {
        if (seenKeys.has(val)) return;
        seenKeys.add(val);
        const isGcmDecrypt = val.algorithm && val.algorithm.name === 'AES-GCM'
          && val.type === 'secret'
          && Array.isArray(val.usages)
          && val.usages.includes('decrypt');
        if (isGcmDecrypt) {
          gcmKeys.push({ key: val, way: val.extractable ? 'ck_ext' : 'ck_nonext' });
        } else {
          otherRef.count += 1;
        }
        return;
      }
      if (isBinaryBuf(val)) {
        if ((isKeyStore || keyHint) && gcmKeys.length < 32) {
          const b = toBytes(val);
          if (b && (b.byteLength === 16 || b.byteLength === 32)) {
            const copy = new Uint8Array(b.byteLength);
            copy.set(b);
            try {
              const imported = await crypto.subtle.importKey('raw', copy, { name: 'AES-GCM' }, false, ['decrypt']);
              gcmKeys.push({ key: imported, way: 'raw_k' });
            } catch {} finally {
              copy.fill(0);
            }
          }
        }
        return;
      }
      if (typeof val === 'object') {
        if (val.kty === 'oct' && typeof val.k === 'string' && /^A(?:128|256)GCM$/i.test(String(val.alg || ''))) {
          if (gcmKeys.length < 32) {
            try {
              const imported = await crypto.subtle.importKey('jwk', val, { name: 'AES-GCM' }, false, ['decrypt']);
              gcmKeys.push({ key: imported, way: 'raw_k' });
            } catch {}
          }
          return;
        }
        if (Array.isArray(val)) {
          const lim = Math.min(val.length, 32);
          for (let i = 0; i < lim; i += 1) await walk(val[i], depth + 1, keyHint);
          return;
        }
        const entries = Object.entries(val);
        const lim = Math.min(entries.length, 32);
        for (let i = 0; i < lim; i += 1) {
          const [k, child] = entries[i];
          await walk(child, depth + 1, keyHint || /key/i.test(k));
        }
      }
    };

    for (const v of rawValues) {
      if (expired()) break;
      await walk(v, 0, isKeyStore);
    }
  }

  if (CFG.action === 'abort') {
    const cur = globalThis.__waSyncProbe;
    cleanup(cur);
    return makeResult(null, { done: true, m1: 'fail', why: 'aborted', way: 'none' });
  }

  if (CFG.action === 'init') {
    cleanup(globalThis.__waSyncProbe);
    try {
      // Stage 0: 登录态与白名单存储存在性检查（仅读 last-wid-md / last-wid）
      const qrSel = ['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'];
      if (qrSel.some((s) => document.querySelector(s))) {
        return makeResult(null, { done: true, m1: 'fail', why: 'no_login', way: 'none', dbs: 'none', ms_st: 'none', shape: 'none', keys: 'none' });
      }
      let hasWid = false;
      try {
        hasWid = Boolean(window.localStorage.getItem('last-wid-md') || window.localStorage.getItem('last-wid'));
      } catch {}
      if (!hasWid) {
        return makeResult(null, { done: true, m1: 'fail', why: 'no_login', way: 'none', dbs: 'none', ms_st: 'none', shape: 'none', keys: 'none' });
      }
      if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
        return makeResult(null, { done: true, m1: 'fail', why: 'idb_err', way: 'none', dbs: 'none', ms_st: 'none', shape: 'none', keys: 'none' });
      }
      const dbList = await indexedDB.databases();
      if (expired()) return makeResult(null, { done: true, m1: 'fail', why: 'timeout', way: 'none' });
      const dbNames = new Set((dbList || []).map((d) => d && d.name).filter(Boolean));
      let hasOpfs = false;
      try {
        if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
          const root = await navigator.storage.getDirectory();
          if (root && typeof root.entries === 'function') {
            const first = await root.entries().next();
            if (first && !first.done) hasOpfs = true;
          }
        }
      } catch {}
      const dbsParts = [];
      if (dbNames.has('model-storage')) dbsParts.push('ms');
      if (dbNames.has('wawc')) dbsParts.push('wc');
      if (dbNames.has('signal-storage')) dbsParts.push('ss');
      if (hasOpfs) dbsParts.push('opfs');
      const dbs = dbsParts.length ? dbsParts.join(',') : 'none';

      if (!dbNames.has('model-storage')) {
        return makeResult(null, { done: true, m1: 'fail', why: 'no_db', way: 'none', dbs, ms_st: 'none', shape: 'none', keys: 'none' });
      }

      const st = {
        runId: CFG.runId,
        stage: 'chat',
        db: null,
        aborted: '',
        dbs,
        ms_st: 'none',
        keysSummary: 'none',
        gcmKeys: [],
        otherKeyCount: 0,
        hasChatStore: false,
        hasTimeIndex: false,
        chatMode: 'done',
        chatLastKey: undefined,
        chats: 0,
        msgMode: 'fallback',
        msgLastKey: undefined,
        msgKeyTotal: 0,
        headKeys: [],
        midKeys: [],
        tailKeys: [],
        msgSampleKeys: [],
        msgSamplePos: 0,
        encSampleKeys: [],
        sample: { textPlain: 0, plainOther: 0, encNonOpaque: 0, opaque: 0, e2e: 0, skip: 0, unclassified: 0 },
        msgs: 0,
        plain: 0,
        textPlain: 0,
        plainOther: 0,
        enc: 0,
        e2e: 0,
        opaque: 0,
        nonempty: 0,
        empty: 0,
        unclassified: 0,
        fallbackSeen: 0,
        cap: false,
        minTs: 0,
        shape: 'none',
      };

      try {
        st.db = await openReadonlyDb('model-storage', () => { st.aborted = 'idb_err'; });
      } catch (e) {
        const why = e && e.message === 'timeout' ? 'timeout' : 'idb_err';
        return makeResult(st, { done: true, m1: 'fail', why, way: 'none' });
      }

      const storeNames = Array.from(st.db.objectStoreNames);
      const stParts = [];
      if (storeNames.includes('chat')) { stParts.push('c'); st.hasChatStore = true; }
      if (storeNames.includes('message')) stParts.push('m');
      if (storeNames.some((n) => /lid|pn/i.test(n) && !/message|msg/i.test(n))) stParts.push('l');
      st.ms_st = stParts.length ? stParts.join(',') : 'none';

      if (!storeNames.includes('message')) {
        const out = makeResult(st, { done: true, m1: 'fail', why: 'bad_schema', way: 'none' });
        cleanup(st);
        return out;
      }

      // Stage 1: 白名单密钥库扫描（model-storage 小元表 + wawc）
      const seenKeys = new Set();
      const otherRef = { count: 0 };
      for (const sn of storeNames) {
        if (st.aborted || expired()) break;
        if (META_STORE_RE.test(sn)) {
          await collectKeysFromStore(st.db, sn, st.gcmKeys, seenKeys, otherRef, true);
        }
      }
      if (!st.aborted && !expired() && dbNames.has('wawc')) {
        let wawcDb = null;
        try {
          wawcDb = await openReadonlyDb('wawc', () => {});
          const wStores = Array.from(wawcDb.objectStoreNames);
          for (const sn of wStores) {
            if (expired()) break;
            await collectKeysFromStore(wawcDb, sn, st.gcmKeys, seenKeys, otherRef, false);
          }
        } catch {} finally {
          if (wawcDb) try { wawcDb.onversionchange = null; wawcDb.close(); } catch {}
        }
      }
      st.otherKeyCount = otherRef.count;
      const kParts = [];
      if (st.gcmKeys.length > 0) kParts.push('gcm' + st.gcmKeys.length);
      if (st.otherKeyCount > 0) kParts.push('other' + st.otherKeyCount);
      st.keysSummary = kParts.length ? kParts.join(',') : 'none';

      if (st.aborted || expired()) {
        const why = st.aborted || 'timeout';
        const out = makeResult(st, { done: true, m1: 'fail', why, way: 'none' });
        cleanup(st);
        return out;
      }

      // Stage 2 初始化：探 chat 键形态、message 时间索引 O(1) 探 minTs、message 复合主键探测
      if (st.hasChatStore) {
        await new Promise((ok) => {
          const req = st.db.transaction('chat', 'readonly').objectStore('chat').openKeyCursor();
          req.onerror = () => { st.chatMode = 'done'; ok(); };
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur) { st.chatMode = 'done'; return ok(); }
            st.chatMode = (typeof cur.primaryKey === 'string' && cur.primaryKey.includes('@')) ? 'key' : 'cursor';
            ok();
          };
        });
      }

      const msgTx = st.db.transaction('message', 'readonly');
      const msgStore = msgTx.objectStore('message');
      const timeIdxName = Array.from(msgStore.indexNames).find((n) => TIME_INDEX_RE.test(n)) || '';
      if (timeIdxName) {
        st.hasTimeIndex = true;
        await new Promise((ok) => {
          const t0 = performance.now();
          let hops = 0;
          const req = msgStore.index(timeIdxName).openCursor(null, 'next');
          req.onerror = () => ok();
          req.onsuccess = () => {
            if (st.aborted || expired() || (performance.now() - t0) > CFG.sliceMs || hops >= 500) return ok();
            const cur = req.result;
            if (!cur) return ok();
            hops += 1;
            const ts = extractTs(cur.value);
            if (ts >= MIN_VALID_TS_SEC) {
              const cls = classifyMessage(cur.value, cur.primaryKey);
              if (cls.kind !== 'skip' && cls.kind !== 'unclassified') {
                st.minTs = ts;
                return ok();
              }
            }
            cur.continue();
          };
        });
      }

      await new Promise((ok) => {
        let checked = 0;
        let compositeHits = 0;
        const req = st.db.transaction('message', 'readonly').objectStore('message').openKeyCursor();
        req.onerror = () => { st.msgMode = 'fallback'; ok(); };
        req.onsuccess = () => {
          if (st.aborted || expired()) return ok();
          const cur = req.result;
          if (!cur || checked >= 5) {
            st.msgMode = compositeHits > 0 ? 'key' : 'fallback';
            return ok();
          }
          checked += 1;
          if (extractCompositeJid(cur.primaryKey)) compositeHits += 1;
          cur.continue();
        };
      });

      st.stage = st.chatMode !== 'done' ? 'chat' : (st.msgMode === 'key' ? 'msg_keys' : 'msg_fallback');
      globalThis.__waSyncProbe = st;
      return makeResult(st, { done: false, stage: st.stage, m1: 'fail', why: 'ok', way: 'none' });
    } catch {
      cleanup(globalThis.__waSyncProbe);
      return makeResult(null, { done: true, m1: 'fail', why: 'idb_err', way: 'none' });
    }
  }

  const st = globalThis.__waSyncProbe;
  if (!st || st.runId !== CFG.runId) {
    return makeResult(null, { done: true, m1: 'fail', why: 'aborted', way: 'none' });
  }
  if (st.aborted) {
    const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted, way: 'none' });
    cleanup(st);
    return out;
  }
  if (expired()) {
    const out = makeResult(st, { done: true, m1: 'fail', why: 'timeout', way: 'none' });
    cleanup(st);
    return out;
  }

  function finishPhase2() {
    if (st.msgMode === 'key') {
      const scaled = scaleSampleCounts(st.msgKeyTotal, st.sample);
      st.msgs = scaled.msgs;
      st.plain = scaled.plain;
      st.enc = scaled.enc;
      st.e2e = scaled.e2e;
      st.opaque = scaled.opaque;
      st.nonempty = scaled.nonempty;
      st.empty = scaled.empty;
      st.textPlain = st.sample.textPlain;
      st.unclassified = st.sample.unclassified;
    }
    if (st.msgs === 0 && st.unclassified > 0) {
      const out = makeResult(st, { done: true, m1: 'fail', why: 'bad_schema', way: 'none' });
      cleanup(st);
      return out;
    }
    if (st.msgs === 0) {
      const out = makeResult(st, { done: true, m1: 'fail', why: 'no_sample', way: 'none' });
      cleanup(st);
      return out;
    }
    const sampleTp = st.msgMode === 'key' ? st.sample.textPlain : st.textPlain;
    const sampleEnc = st.msgMode === 'key' ? (st.sample.encNonOpaque + st.sample.opaque) : st.enc;
    if (isMajorityPlain(sampleTp, sampleEnc)) {
      const out = makeResult(st, { done: true, m1: 'ok', why: 'ok', way: 'plain' });
      cleanup(st);
      return out;
    }
    if (st.enc > 0) {
      st.stage = 'decrypt';
      return makeResult(st, { done: false, stage: 'decrypt', needSample: true, m1: 'fail', why: 'ok', way: 'none' });
    }
    const out = makeResult(st, { done: true, m1: 'fail', why: 'no_sample', way: 'none' });
    cleanup(st);
    return out;
  }

  if (CFG.action === 'step') {
    try {
      const t0 = performance.now();

      if (st.stage === 'chat') {
        const range = st.chatLastKey !== undefined ? IDBKeyRange.lowerBound(st.chatLastKey, true) : null;
        const limit = st.chatMode === 'key' ? CFG.sliceKeys : CFG.sliceRecords;
        let finished = false;
        await new Promise((ok, bad) => {
          let count = 0;
          const store = st.db.transaction('chat', 'readonly').objectStore('chat');
          const req = st.chatMode === 'key' ? store.openKeyCursor(range) : store.openCursor(range);
          req.onerror = () => bad(req.error || new Error('chat_err'));
          req.onsuccess = () => {
            if (st.aborted || expired()) return ok();
            const cur = req.result;
            if (!cur) { finished = true; return ok(); }
            st.chatLastKey = cur.primaryKey;
            const jid = st.chatMode === 'key'
              ? extractJid(cur.primaryKey)
              : extractJid((cur.value && (cur.value.id || cur.value.chatId)) || cur.primaryKey);
            if (classifyJid(jid) === 'dm') st.chats += 1;
            count += 1;
            if (count >= limit || (performance.now() - t0) >= CFG.sliceMs) return ok();
            cur.continue();
          };
        });
        if (st.aborted || expired()) {
          const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
          cleanup(st);
          return out;
        }
        if (finished) st.stage = st.msgMode === 'key' ? 'msg_keys' : 'msg_fallback';
        return makeResult(st, { done: false, stage: st.stage, m1: 'fail', why: 'ok', way: 'none' });
      }

      if (st.stage === 'msg_keys') {
        const range = st.msgLastKey !== undefined ? IDBKeyRange.lowerBound(st.msgLastKey, true) : null;
        const perBand = Math.floor(CFG.sampleRecordMax / 3);
        let finished = false;
        await new Promise((ok, bad) => {
          let count = 0;
          const req = st.db.transaction('message', 'readonly').objectStore('message').openKeyCursor(range);
          req.onerror = () => bad(req.error || new Error('msg_key_err'));
          req.onsuccess = () => {
            if (st.aborted || expired()) return ok();
            const cur = req.result;
            if (!cur) { finished = true; return ok(); }
            const pk = cur.primaryKey;
            st.msgLastKey = pk;
            const compJid = extractCompositeJid(pk);
            const cls = compJid ? classifyJid(compJid) : 'unknown';
            if (cls !== 'exclude') {
              st.msgKeyTotal += 1;
              const idx = st.msgKeyTotal;
              if (st.headKeys.length < perBand) {
                st.headKeys.push(pk);
              } else {
                // 中段蓄水池采样（确定性线性同余，零偏差且不泄露主键）
                if (st.midKeys.length < perBand) {
                  st.midKeys.push(pk);
                } else {
                  const slot = ((idx * 2654435761) >>> 0) % idx;
                  if (slot < perBand) st.midKeys[slot] = pk;
                }
                // 尾段滑动缓冲
                st.tailKeys.push(pk);
                if (st.tailKeys.length > perBand) st.tailKeys.shift();
              }
            }
            count += 1;
            if (count >= CFG.sliceKeys || (performance.now() - t0) >= CFG.sliceMs) return ok();
            cur.continue();
          };
        });
        if (st.aborted || expired()) {
          const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
          cleanup(st);
          return out;
        }
        if (finished) {
          const seen = new Set();
          const merged = [];
          for (const arr of [st.headKeys, st.midKeys, st.tailKeys]) {
            for (const k of arr) {
              if (!seen.has(k) && merged.length < CFG.sampleRecordMax) {
                seen.add(k);
                merged.push(k);
              }
            }
          }
          st.headKeys = null;
          st.midKeys = null;
          st.tailKeys = null;
          st.msgSampleKeys = merged;
          st.msgSamplePos = 0;
          st.stage = 'msg_sample';
          if (merged.length === 0) return finishPhase2();
        }
        return makeResult(st, { done: false, stage: st.stage, m1: 'fail', why: 'ok', way: 'none' });
      }

      if (st.stage === 'msg_sample') {
        const store = st.db.transaction('message', 'readonly').objectStore('message');
        let fetched = 0;
        while (st.msgSamplePos < st.msgSampleKeys.length && fetched < CFG.sliceRecords && (performance.now() - t0) < CFG.sliceMs) {
          if (st.aborted || expired()) break;
          const k = st.msgSampleKeys[st.msgSamplePos];
          st.msgSamplePos += 1;
          fetched += 1;
          let val;
          try { val = await idbReq(store.get(k)); } catch { continue; }
          const cls = classifyMessage(val, k);
          if (cls.ts > 0 && (st.minTs === 0 || cls.ts < st.minTs) && cls.kind !== 'skip' && cls.kind !== 'unclassified') {
            st.minTs = cls.ts;
          }
          if (st.shape === 'none' && cls.shape && cls.shape !== 'none') st.shape = cls.shape;
          if (cls.kind === 'text_plain') st.sample.textPlain += 1;
          else if (cls.kind === 'plain_other') st.sample.plainOther += 1;
          else if (cls.kind === 'enc') st.sample.encNonOpaque += 1;
          else if (cls.kind === 'opaque') st.sample.opaque += 1;
          else if (cls.kind === 'e2e') st.sample.e2e += 1;
          else if (cls.kind === 'skip') st.sample.skip += 1;
          else st.sample.unclassified += 1;
          if (cls.sample && st.encSampleKeys.length < CFG.sampleEncMax) st.encSampleKeys.push(k);
        }
        if (st.aborted || expired()) {
          const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
          cleanup(st);
          return out;
        }
        if (st.msgSamplePos >= st.msgSampleKeys.length) {
          st.msgSampleKeys = null;
          return finishPhase2();
        }
        return makeResult(st, { done: false, stage: 'msg_sample', m1: 'fail', why: 'ok', way: 'none' });
      }

      if (st.stage === 'msg_fallback') {
        const range = st.msgLastKey !== undefined ? IDBKeyRange.lowerBound(st.msgLastKey, true) : null;
        let finished = false;
        await new Promise((ok, bad) => {
          let count = 0;
          const req = st.db.transaction('message', 'readonly').objectStore('message').openCursor(range);
          req.onerror = () => bad(req.error || new Error('msg_cur_err'));
          req.onsuccess = () => {
            if (st.aborted || expired()) return ok();
            const cur = req.result;
            if (!cur) { finished = true; return ok(); }
            st.msgLastKey = cur.primaryKey;
            st.fallbackSeen += 1;
            const cls = classifyMessage(cur.value, cur.primaryKey);
            if (cls.ts > 0 && (st.minTs === 0 || cls.ts < st.minTs) && cls.kind !== 'skip' && cls.kind !== 'unclassified') {
              st.minTs = cls.ts;
            }
            if (st.shape === 'none' && cls.shape && cls.shape !== 'none') st.shape = cls.shape;
            if (cls.kind === 'text_plain') {
              st.msgs += 1; st.plain += 1; st.textPlain += 1; st.nonempty += 1;
            } else if (cls.kind === 'plain_other') {
              st.msgs += 1; st.plain += 1; st.plainOther += 1; st.empty += 1;
            } else if (cls.kind === 'enc') {
              st.msgs += 1; st.enc += 1; st.empty += 1;
            } else if (cls.kind === 'opaque') {
              st.msgs += 1; st.enc += 1; st.opaque += 1; st.empty += 1;
            } else if (cls.kind === 'e2e') {
              st.msgs += 1; st.e2e += 1; st.empty += 1;
            } else if (cls.kind === 'unclassified') {
              st.unclassified += 1;
            }
            if (cls.sample && st.encSampleKeys.length < CFG.sampleEncMax) st.encSampleKeys.push(cur.primaryKey);
            if (st.fallbackSeen >= CFG.maxFallbackRecords) {
              st.cap = true;
              finished = true;
              return ok();
            }
            count += 1;
            if (count >= CFG.sliceRecords || (performance.now() - t0) >= CFG.sliceMs) return ok();
            cur.continue();
          };
        });
        if (st.aborted || expired()) {
          const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
          cleanup(st);
          return out;
        }
        if (finished) return finishPhase2();
        return makeResult(st, { done: false, stage: 'msg_fallback', m1: 'fail', why: 'ok', way: 'none' });
      }

      return finishPhase2();
    } catch {
      const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'idb_err', way: 'none' });
      cleanup(st);
      return out;
    }
  }

  if (CFG.action === 'sample') {
    try {
      if (!st.gcmKeys || st.gcmKeys.length === 0) {
        const why = st.otherKeyCount > 0 ? 'key_locked' : 'no_key';
        const out = makeResult(st, { done: true, m1: 'fail', why, way: 'none' });
        cleanup(st);
        return out;
      }
      if (!st.encSampleKeys || st.encSampleKeys.length === 0) {
        const out = makeResult(st, { done: true, m1: 'fail', why: 'no_sample', way: 'none' });
        cleanup(st);
        return out;
      }

      const records = [];
      const store = st.db.transaction('message', 'readonly').objectStore('message');
      for (const k of st.encSampleKeys) {
        if (st.aborted || expired()) break;
        try {
          const v = await idbReq(store.get(k));
          if (v !== undefined) records.push(v);
        } catch {}
      }
      if (st.aborted || expired()) {
        const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
        cleanup(st);
        return out;
      }

      for (const rec of records) {
        const candidates = extractDecryptCandidates(rec);
        for (const cand of candidates) {
          for (const keyItem of st.gcmKeys) {
            if (st.aborted || expired()) {
              const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
              cleanup(st);
              return out;
            }
            let pt = null;
            try {
              const alg = cand.aad
                ? { name: 'AES-GCM', iv: cand.iv, additionalData: cand.aad }
                : { name: 'AES-GCM', iv: cand.iv };
              pt = await crypto.subtle.decrypt(alg, keyItem.key, cand.ct);
            } catch {
              pt = null;
            }
            if (st.aborted || expired()) {
              if (pt) { try { new Uint8Array(pt).fill(0); } catch {} }
              const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'timeout', way: 'none' });
              cleanup(st);
              return out;
            }
            if (pt && pt.byteLength > 0) {
              const u8 = new Uint8Array(pt);
              let valid = false;
              try {
                valid = validateDecryptedBytes(u8);
              } finally {
                u8.fill(0);
              }
              if (valid) {
                const out = makeResult(st, { done: true, m1: 'ok', why: 'ok', way: keyItem.way });
                cleanup(st);
                return out;
              }
            }
          }
        }
      }

      const out = makeResult(st, { done: true, m1: 'fail', why: 'dec_fail', way: 'none' });
      cleanup(st);
      return out;
    } catch {
      const out = makeResult(st, { done: true, m1: 'fail', why: st.aborted || 'idb_err', way: 'none' });
      cleanup(st);
      return out;
    }
  }

  cleanup(st);
  return makeResult(st, { done: true, m1: 'fail', why: 'aborted', way: 'none' });
})()`;
}

module.exports = {
  HARD_DEADLINE_MS,
  SLICE_KEYS,
  SLICE_RECORDS,
  SLICE_MS,
  SAMPLE_RECORD_MAX,
  MAX_FALLBACK_RECORDS,
  META_STORE_CAP,
  SAMPLE_ENC_MAX,
  MIN_VALID_TS_SEC,
  MAX_VALID_TS_SEC,
  WHY_CODES,
  WAY_CODES,
  SHAPE_CODES,
  DM_PN_RE,
  DM_LID_RE,
  EXCLUDE_JID_RE,
  META_STORE_RE,
  isStrictBase64,
  extractCompositeJid,
  extractJid,
  classifyJid,
  chatJidOfMsg,
  isBinaryBuf,
  isEncObject,
  isEncEnvelope,
  toBytes,
  extractDecryptCandidates,
  validateDecryptedBytes,
  classifyMessage,
  extractTs,
  tsToYmd,
  isMajorityPlain,
  scaleSampleCounts,
  buildProbeScript,
};
