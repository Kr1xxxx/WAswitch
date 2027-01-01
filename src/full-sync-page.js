// 后台按月完整同步办法 1：隔离世界（ISOLATED_WORLD=1001）只读 IndexedDB 增量抽取脚本生成器。
// 本文件无 Electron 依赖，复用 src/sync-probe-page.js 导出的公共纯函数与常量。
// 硬边界：
// - 四重只读 IDB 守卫（仅允许 model-storage 与 wawc、先查 databases() 绝不新建空库、onupgradeneeded 立即 abort、onversionchange 立即关库中止）；
// - HARD_DEADLINE_MS = 4500，每次切片结束在 finally 中清零明文 Uint8Array 并关闭 DB；
// - 仅扫白名单 META_STORE_RE / wawc 的 AES-GCM 密钥，零 localStorage 扫键（仅读 last-wid-md / last-wid）、零 unwrapKey、零 AES-CBC；
// - Stage A 全源扫描 @lid 映射并缓存到隔离世界私有闭包 globalThis.__wsFullSyncLid（绑定 pageEpoch + 30 分钟 TTL），冲突标 __ambiguous__ 永久跳过；
// - 强制剔除自聊（selfPhone）、群聊/广播/频道/含 author 或 participant 的消息；
// - 近 31 天内文字取正文、非文字媒体发轻量占位 '[非文字消息]'，超过 31 天仅采 type === 'chat' 非空纯文字。
const probePage = require('./sync-probe-page');

const HARD_DEADLINE_MS = 4500;
const SLICE_RECORDS = 200;
const SLICE_MS = 20;
const BATCH_MAX_ITEMS = 150;
const LID_CACHE_TTL_MS = 30 * 60 * 1000;
const RECENT_MEDIA_WINDOW_MS = 31 * 24 * 3600 * 1000;
const MEDIA_PLACEHOLDER = '[非文字消息]';
const MAX_TEXT_LEN = 4000;
const MAX_NAME_LEN = 100;

const M2_FALLBACK_WHYS = Object.freeze([
  'no_db', 'bad_schema', 'no_key', 'key_locked', 'dec_fail', 'all_opaque',
]);

const EXCLUDED_MSG_TYPES = Object.freeze([
  'ciphertext', 'protocol', 'e2e_notification', 'gp2', 'revoked',
  'call_log', 'notification', 'notification_template', 'broadcast_notification',
  'groups_v4_invite', 'pinned_message', 'keep_in_chat', 'system', 'unknown',
]);

function normalizeOwnPhoneDigits(raw) {
  const s = String(raw || '').replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(s) ? s : '';
}

function isJsonSafeIdbKey(k, depth = 0) {
  const d = depth || 0;
  if (typeof k === 'string') return true;
  if (typeof k === 'number') return Number.isFinite(k);
  if (d < 8 && Array.isArray(k)) {
    for (let i = 0; i < k.length; i += 1) {
      if (!isJsonSafeIdbKey(k[i], d + 1)) return false;
    }
    return true;
  }
  return false;
}

function normalizeJsonSafeIdbKey(k) {
  if (typeof k === 'number') return Object.is(k, -0) ? 0 : k;
  if (Array.isArray(k)) return k.map(normalizeJsonSafeIdbKey);
  return k;
}

function buildFullSyncPageScript({
  cursor = null,
  pageEpoch = 1,
  nowMs = Date.now(),
  ownPhone = '',
  maxItems = BATCH_MAX_ITEMS,
  resetCache = false,
  allowLocked = false, // true：遇到加密的文字不停下，跳过并计数（办法 3 用不了时，其余的照传）
  lookup = null, // 一组对话编号：只查它们的手机号和名字，不读消息（办法 3 用）
} = {}) {
  const serializedCursor = (cursor === null || cursor === undefined)
    ? null
    : (typeof cursor === 'object' ? { afterKey: cursor.afterKey, keyType: cursor.keyType } : { invalid: true });
  const cfg = JSON.stringify({
    cursor: serializedCursor,
    pageEpoch: Number(pageEpoch) || 1,
    nowMs: Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now(),
    ownPhoneDigits: normalizeOwnPhoneDigits(ownPhone),
    maxItems: Math.max(1, Math.min(BATCH_MAX_ITEMS, Math.floor(Number(maxItems) || BATCH_MAX_ITEMS))),
    resetCache: resetCache === true,
    allowLocked: allowLocked === true,
    lookup: Array.isArray(lookup) ? lookup.map(String) : null,
    deadlineMs: HARD_DEADLINE_MS,
    sliceRecords: SLICE_RECORDS,
    sliceMs: SLICE_MS,
    lidCacheTtlMs: LID_CACHE_TTL_MS,
    recentMediaWindowMs: RECENT_MEDIA_WINDOW_MS,
    mediaPlaceholder: MEDIA_PLACEHOLDER,
    maxTextLen: MAX_TEXT_LEN,
    maxNameLen: MAX_NAME_LEN,
    metaStoreCap: probePage.META_STORE_CAP,
    minValidTs: probePage.MIN_VALID_TS_SEC,
    maxValidTs: probePage.MAX_VALID_TS_SEC,
    excludedTypes: EXCLUDED_MSG_TYPES,
  });

  return `(async () => {
  const CFG = ${cfg};
  const deadline = performance.now() + CFG.deadlineMs;
  const expired = () => performance.now() >= deadline;

  const DM_PN_RE = ${probePage.DM_PN_RE.toString()};
  const DM_LID_RE = ${probePage.DM_LID_RE.toString()};
  const EXCLUDE_JID_RE = ${probePage.EXCLUDE_JID_RE.toString()};
  const COMPOSITE_KEY_RE = /^(?:true|false)_([^_]+)_/;
  const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
  const META_STORE_RE = ${probePage.META_STORE_RE.toString()};
  const MIN_VALID_TS_SEC = CFG.minValidTs;
  const MAX_VALID_TS_SEC = CFG.maxValidTs;
  const EXCLUDED_TYPES = new Set(CFG.excludedTypes);

  const isStrictBase64 = ${probePage.isStrictBase64.toString()};
  const extractCompositeJid = ${probePage.extractCompositeJid.toString()};
  const extractJid = ${probePage.extractJid.toString()};
  const classifyJid = ${probePage.classifyJid.toString()};
  const chatJidOfMsg = ${probePage.chatJidOfMsg.toString()};
  const isBinaryBuf = ${probePage.isBinaryBuf.toString()};
  const isEncObject = ${probePage.isEncObject.toString()};
  const isEncEnvelope = ${probePage.isEncEnvelope.toString()};
  const toBytes = ${probePage.toBytes.toString()};
  const extractDecryptCandidates = ${probePage.extractDecryptCandidates.toString()};
  const validateDecryptedBytes = ${probePage.validateDecryptedBytes.toString()};
  const extractTs = ${probePage.extractTs.toString()};

  function cleanName(raw) {
    const v = typeof raw === 'string' ? raw.replace(/\\s+/g, ' ').trim() : '';
    if (!v || /^[+\\d\\s().-]+$/.test(v)) return '';
    return Array.from(v).slice(0, CFG.maxNameLen).join('');
  }

  function parsePhoneDigits(raw) {
    if (raw == null) return '';
    const s = String(raw).trim();
    const m = DM_PN_RE.exec(s);
    const d = m ? m[1] : (/^\\+?([1-9]\\d{7,14})$/.exec(s) ? s.replace(/^\\+/, '') : '');
    return /^[1-9]\\d{7,14}$/.test(d) ? d : '';
  }

  function parseLidKey(raw, allowBareDigits) {
    if (raw == null) return '';
    const s = String(raw).trim();
    const m = DM_LID_RE.exec(s);
    if (m) return m[1] + '@lid';
    if (allowBareDigits && /^\\d{5,25}$/.test(s)) return s + '@lid';
    return '';
  }

  function keyTypeOf(k) {
    if (typeof k === 'string') return 'string';
    if (typeof k === 'number') return 'number';
    if (Array.isArray(k)) return 'array';
    return '';
  }

  const isJsonSafeIdbKey = ${isJsonSafeIdbKey.toString()};
  const normalizeJsonSafeIdbKey = ${normalizeJsonSafeIdbKey.toString()};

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

  async function sha256Hex16(text) {
    const bytes = new TextEncoder().encode(String(text || ''));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const u8 = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < 8; i += 1) hex += u8[i].toString(16).padStart(2, '0');
    return hex;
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

  function addLidMapping(lidMap, lidRaw, pnRaw, allowBareLid) {
    const lidKey = parseLidKey(lidRaw, allowBareLid);
    const pnDigits = parsePhoneDigits(pnRaw);
    if (!lidKey || !pnDigits) return;
    const prev = lidMap.get(lidKey);
    if (prev === undefined) lidMap.set(lidKey, pnDigits);
    else if (prev !== pnDigits) lidMap.set(lidKey, '__ambiguous__');
  }

  function harvestLidAndName(lidMap, names, storeName, pk, rec) {
    const isLidStore = /lid|pn/i.test(storeName);
    const lids = [];
    const pns = [];
    const pushVal = (v, hint) => {
      if (v == null) return;
      const j = typeof v === 'object' ? extractJid(v) : String(v).trim();
      if (!j) return;
      const lk = parseLidKey(j, hint === 'lid');
      if (lk) { lids.push(lk); return; }
      const pkD = parsePhoneDigits(j);
      if (pkD) pns.push(pkD);
    };

    if (typeof pk === 'string') {
      if (isLidStore && pk.endsWith('_reverse') && typeof rec === 'string') {
        const left = pk.slice(0, -8);
        addLidMapping(lidMap, rec, left, true);
      } else {
        pushVal(pk, isLidStore ? 'lid' : '');
      }
    }

    if (typeof rec === 'string') {
      if (isLidStore && typeof pk === 'string' && !pk.endsWith('_reverse')) {
        addLidMapping(lidMap, pk, rec, true);
      }
      return;
    }
    if (!rec || typeof rec !== 'object') return;

    const idVal = rec.id !== undefined ? extractJid(rec.id) || (typeof rec.id === 'string' ? rec.id : '') : '';
    if (idVal) {
      if (isLidStore && idVal.endsWith('_reverse') && rec.value) {
        addLidMapping(lidMap, rec.value, idVal.slice(0, -8), true);
      } else if (isLidStore && rec.value && /^\\d{5,25}$/.test(idVal) && /^\\d{7,15}$/.test(String(rec.value))) {
        addLidMapping(lidMap, idVal, rec.value, true);
      } else {
        pushVal(idVal, '');
      }
    }
    for (const k of ['lid', 'lidJid', 'lidUser', 'altId']) pushVal(rec[k], 'lid');
    for (const k of ['pn', 'pnJid', 'pnUser', 'phoneNumber', 'phone', 'contactId', 'jid', 'remote']) pushVal(rec[k], '');
    if (rec.contact && typeof rec.contact === 'object') {
      pushVal(rec.contact.id, '');
      pushVal(rec.contact.lid, 'lid');
      pushVal(rec.contact.pn, '');
      pushVal(rec.contact.phoneNumber, '');
    }

    for (const l of lids) {
      for (const p of pns) addLidMapping(lidMap, l, p, false);
    }

    const disp = cleanName(rec.name || rec.formattedTitle || rec.verifiedName || rec.pushname || (rec.contact && (rec.contact.name || rec.contact.pushname)) || '');
    if (disp) {
      for (const p of pns) if (!names.has(p)) names.set(p, disp);
      for (const l of lids) if (!names.has(l)) names.set(l, disp);
    }
  }

  function needsDecrypt(rec) {
    if (rec == null) return false;
    if (isBinaryBuf(rec)) return true;
    if (typeof rec === 'string') return isStrictBase64(rec);
    if (typeof rec !== 'object') return false;
    if (rec.type === 'ciphertext') return false;
    if (isEncObject(rec)) return true;
    for (const k of ['body', 'ciphertext', 'enc', 'encryptedData', 'payload']) {
      const f = rec[k];
      if (!f) continue;
      if (isEncEnvelope(f) || (typeof f === 'string' && isStrictBase64(f))) return true;
    }
    return false;
  }

  async function tryDecryptRecord(rec, cache) {
    const candidates = extractDecryptCandidates(rec);
    if (!candidates.length) return { ok: false };
    const orderedKeys = cache.winningKey
      ? [cache.winningKey, ...cache.gcmKeys.filter((k) => k !== cache.winningKey)]
      : cache.gcmKeys;

    for (const cand of candidates) {
      for (const keyItem of orderedKeys) {
        if (expired()) return { ok: false, timeout: true };
        let pt = null;
        try {
          const alg = cand.aad
            ? { name: 'AES-GCM', iv: cand.iv, additionalData: cand.aad }
            : { name: 'AES-GCM', iv: cand.iv };
          pt = await crypto.subtle.decrypt(alg, keyItem.key, cand.ct);
        } catch {
          pt = null;
        }
        if (pt && pt.byteLength > 0) {
          const u8 = new Uint8Array(pt);
          let valid = false;
          let text = '';
          try {
            valid = validateDecryptedBytes(u8);
            if (valid) text = new TextDecoder('utf-8', { fatal: true }).decode(u8);
          } catch {
            valid = false;
            text = '';
          } finally {
            u8.fill(0);
          }
          if (valid && text) {
            cache.winningKey = keyItem;
            let parsed = null;
            try { parsed = JSON.parse(text); } catch { parsed = null; }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const merged = (rec && typeof rec === 'object' && !Array.isArray(rec) && !isBinaryBuf(rec) && !isEncObject(rec))
                ? { ...rec, ...parsed }
                : parsed;
              return { ok: true, rec: merged };
            }
            if (rec && typeof rec === 'object' && !Array.isArray(rec) && !isBinaryBuf(rec)) {
              const plainText = typeof parsed === 'string' ? parsed : text;
              return { ok: true, rec: { ...rec, body: plainText } };
            }
            return { ok: false };
          }
        }
      }
    }
    return { ok: false };
  }

  function extractMsgId(rec, pk) {
    if (rec && typeof rec === 'object') {
      if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim();
      if (rec.id && typeof rec.id === 'object') {
        if (typeof rec.id._serialized === 'string' && rec.id._serialized.trim()) return rec.id._serialized.trim();
        if (typeof rec.id.id === 'string' && rec.id.id.trim()) return rec.id.id.trim();
      }
    }
    if (typeof pk === 'string' && pk.trim()) return pk.trim();
    return '';
  }

  function extractOut(rec, mid, selfPhones) {
    if (rec && typeof rec === 'object') {
      if (typeof rec.fromMe === 'boolean') return rec.fromMe;
      if (rec.id && typeof rec.id === 'object' && typeof rec.id.fromMe === 'boolean') return rec.id.fromMe;
    }
    if (/^true_/.test(mid)) return true;
    if (/^false_/.test(mid)) return false;
    if (rec && typeof rec === 'object') {
      const fromDigits = parsePhoneDigits(extractJid(rec.from));
      if (fromDigits && selfPhones.has(fromDigits)) return true;
    }
    return false;
  }

  // 登录态与自身手机号检查（仅读 last-wid-md / last-wid）
  const qrSel = ['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'];
  if (qrSel.some((s) => document.querySelector(s))) {
    return { ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 };
  }
  let rawWid = '';
  try {
    rawWid = String(window.localStorage.getItem('last-wid-md') || window.localStorage.getItem('last-wid') || '').trim();
  } catch {}
  if (!rawWid) {
    return { ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 };
  }
  const widMatch = /^"?(\\d{6,15})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)"?$/.exec(rawWid);
  const pageSelfDigits = widMatch && /^[1-9]\\d{7,14}$/.test(widMatch[1]) ? widMatch[1] : '';
  const selfPhones = new Set();
  if (pageSelfDigits) selfPhones.add(pageSelfDigits);
  if (CFG.ownPhoneDigits) selfPhones.add(CFG.ownPhoneDigits);
  if (selfPhones.size === 0) {
    return { ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 };
  }
  const selfWidHash = await sha256Hex16('full-sync-wid|' + (pageSelfDigits || CFG.ownPhoneDigits));

  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    return { ok: false, why: 'idb_err', done: true, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
  }
  let dbList;
  try {
    dbList = await indexedDB.databases();
  } catch {
    return { ok: false, why: 'idb_err', done: true, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
  }
  if (expired()) return { ok: false, why: 'timeout', done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };

  const dbNames = new Set((dbList || []).map((d) => d && d.name).filter(Boolean));
  if (!dbNames.has('model-storage')) {
    return { ok: false, why: 'no_db', done: true, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
  }

  let db = null;
  let abortedWhy = '';
  try {
    try {
      db = await openReadonlyDb('model-storage', () => { abortedWhy = 'idb_err'; });
    } catch (e) {
      const why = e && e.message === 'timeout' ? 'timeout' : 'idb_err';
      return { ok: false, why, done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
    }

    const storeNames = Array.from(db.objectStoreNames);
    if (!storeNames.includes('message')) {
      return { ok: false, why: 'bad_schema', done: true, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
    }

    // Stage A: 隔离世界私有闭包缓存（绑定 pageEpoch + 页面实例 token + 30 分钟 TTL）
    if (!globalThis.__wsFullSyncPageToken) {
      globalThis.__wsFullSyncPageToken = String(Date.now()) + '-' + Math.random().toString(16).slice(2);
    }
    const pageToken = globalThis.__wsFullSyncPageToken;
    let cache = globalThis.__wsFullSyncLid;
    const cacheValid = !CFG.resetCache
      && cache
      && cache.pageEpoch === CFG.pageEpoch
      && cache.pageToken === pageToken
      && (Date.now() - cache.builtAt) < CFG.lidCacheTtlMs;

    if (!cacheValid) {
      const lidMap = new Map();
      const names = new Map();
      const gcmKeys = [];
      const seenKeys = new Set();
      const otherRef = { count: 0 };

      // 全源扫描 /lid|pn|contact/i（排除 message|msg）与 chat 表，冲突标 __ambiguous__
      for (const sn of storeNames) {
        if (abortedWhy || expired()) break;
        const wantLid = (/lid|pn|contact/i.test(sn) && !/message|msg/i.test(sn)) || sn === 'chat';
        if (!wantLid) continue;
        await new Promise((ok) => {
          const req = db.transaction(sn, 'readonly').objectStore(sn).openCursor();
          req.onerror = () => ok();
          req.onsuccess = () => {
            if (abortedWhy || expired()) return ok();
            const cur = req.result;
            if (!cur) return ok();
            harvestLidAndName(lidMap, names, sn, cur.primaryKey, cur.value);
            cur.continue();
          };
        });
      }

      // 仅扫白名单 META_STORE_RE 与 wawc 的 AES-GCM 密钥
      for (const sn of storeNames) {
        if (abortedWhy || expired()) break;
        if (META_STORE_RE.test(sn)) {
          await collectKeysFromStore(db, sn, gcmKeys, seenKeys, otherRef, true);
        }
      }
      if (!abortedWhy && !expired() && dbNames.has('wawc')) {
        let wawcDb = null;
        try {
          wawcDb = await openReadonlyDb('wawc', () => {});
          for (const sn of Array.from(wawcDb.objectStoreNames)) {
            if (abortedWhy || expired()) break;
            await collectKeysFromStore(wawcDb, sn, gcmKeys, seenKeys, otherRef, false);
          }
        } catch {} finally {
          if (wawcDb) try { wawcDb.onversionchange = null; wawcDb.close(); } catch {}
        }
      }

      if (abortedWhy || expired()) {
        return { ok: false, why: abortedWhy || 'timeout', done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
      }

      cache = {
        pageEpoch: CFG.pageEpoch,
        pageToken,
        builtAt: Date.now(),
        lidMap,
        names,
        gcmKeys,
        otherKeyCount: otherRef.count,
        winningKey: null,
      };
      globalThis.__wsFullSyncLid = cache;
    }

    // 办法 3 只要对照表：编号换成手机号和名字。自己和自己聊、对不上号的写明，由主进程跳过
    if (CFG.lookup) {
      const peers = CFG.lookup.map((jid) => {
        const pn = DM_PN_RE.exec(jid);
        const lid = pn ? null : DM_LID_RE.exec(jid);
        const mapped = pn ? pn[1] : (lid ? cache.lidMap.get(lid[1] + '@lid') || '' : '');
        const peer = mapped === '__ambiguous__' ? '' : mapped;
        return {
          peer,
          ambiguous: mapped === '__ambiguous__',
          self: Boolean(peer) && selfPhones.has(peer),
          name: cleanName(cache.names.get(peer) || cache.names.get(jid) || ''),
        };
      });
      return { ok: true, why: 'ok', done: true, cursor: null, selfWidHash, items: [], peers, skip_lid: 0, skip_media: 0 };
    }

    // Stage B: 键类型安全游标分片读取（事务内同步读 <= 200 条 / <= 20ms，事务外异步解密与过滤）
    let startAfterKey = null;
    if (CFG.cursor !== null) {
      if (!CFG.cursor || typeof CFG.cursor !== 'object'
        || !CFG.cursor.keyType
        || !isJsonSafeIdbKey(CFG.cursor.afterKey, 0)
        || keyTypeOf(CFG.cursor.afterKey) !== CFG.cursor.keyType) {
        return { ok: false, why: 'idb_err', done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
      }
      startAfterKey = normalizeJsonSafeIdbKey(CFG.cursor.afterKey);
    }
    const range = startAfterKey !== null ? IDBKeyRange.lowerBound(startAfterKey, true) : null;
    const rawBatch = [];
    let reachedEof = false;

    const sliceT0 = performance.now();
    await new Promise((ok, bad) => {
      let count = 0;
      const req = db.transaction('message', 'readonly').objectStore('message').openCursor(range);
      req.onerror = () => bad(req.error || new Error('msg_cur_err'));
      req.onsuccess = () => {
        if (abortedWhy || expired()) return ok();
        const cur = req.result;
        if (!cur) { reachedEof = true; return ok(); }
        rawBatch.push({ pk: cur.primaryKey, val: cur.value });
        count += 1;
        if (count >= CFG.sliceRecords || (performance.now() - sliceT0) >= CFG.sliceMs) return ok();
        cur.continue();
      };
    });

    if (abortedWhy || expired()) {
      return { ok: false, why: abortedWhy || 'timeout', done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
    }

    const items = [];
    let skipLid = 0;
    let skipMedia = 0;
    let decTried = 0;
    let decOk = 0;
    let plainSeen = 0;
    let opaqueCount = 0;
    let lockedCount = 0;
    let lastProcessedKey = null;
    let stoppedEarly = false;

    for (let i = 0; i < rawBatch.length; i += 1) {
      if (abortedWhy || expired()) { stoppedEarly = true; break; }
      if (items.length >= CFG.maxItems) { stoppedEarly = true; break; }

      const { pk, val } = rawBatch[i];
      let rec = val;

      if (needsDecrypt(val)) {
        if (!cache.gcmKeys || cache.gcmKeys.length === 0) {
          const why = cache.otherKeyCount > 0 ? 'key_locked' : 'no_key';
          return { ok: false, why, done: true, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
        }
        decTried += 1;
        const dec = await tryDecryptRecord(val, cache);
        if (dec.timeout || abortedWhy || expired()) {
          stoppedEarly = true;
          break;
        }
        if (!dec.ok) {
          lastProcessedKey = pk;
          if (decTried >= 5 && decOk === 0 && plainSeen === 0 && items.length === 0) {
            return { ok: false, why: 'dec_fail', done: true, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
          }
          continue;
        }
        decOk += 1;
        rec = dec.rec;
      }

      lastProcessedKey = pk;

      if (!rec || typeof rec !== 'object' || isBinaryBuf(rec)) {
        opaqueCount += 1;
        continue;
      }
      if (rec.isGroup === true || rec.author || rec.participant) continue;

      const chatJid = chatJidOfMsg(rec, pk);
      if (chatJid === '__group__' || classifyJid(chatJid) === 'exclude') continue;
      if (!chatJid) { opaqueCount += 1; continue; }
      if (classifyJid(chatJid) !== 'dm') continue;

      let peer = '';
      const pnMatch = DM_PN_RE.exec(chatJid);
      if (pnMatch) {
        peer = pnMatch[1];
      } else {
        const lidMatch = DM_LID_RE.exec(chatJid);
        if (lidMatch) {
          const mapped = cache.lidMap.get(lidMatch[1] + '@lid');
          if (!mapped || mapped === '__ambiguous__') {
            skipLid += 1;
            continue;
          }
          peer = mapped;
        }
      }
      if (!/^[1-9]\\d{7,14}$/.test(peer)) continue;
      if (selfPhones.has(peer)) continue;

      const tsSec = extractTs(rec);
      if (tsSec <= 0) continue;
      const at = tsSec * 1000;

      const msgType = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
      if (EXCLUDED_TYPES.has(msgType)) continue;

      plainSeen += 1;
      const recent = at >= (CFG.nowMs - CFG.recentMediaWindowMs);
      let text = '';
      if (msgType === 'chat') {
        if (typeof rec.body === 'string' && rec.body.trim().length > 0) {
          text = Array.from(rec.body).slice(0, CFG.maxTextLen).join('');
        } else {
          // 真实的 WhatsApp 库里文字都在这里面，是加密的，这个办法解不开：换办法 3 从头读
          if (rec.msgRowOpaqueData && typeof rec.msgRowOpaqueData === 'object') {
            if (!CFG.allowLocked) {
              return { ok: false, why: 'text_locked', done: true, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
            }
            lockedCount += 1;
          }
          continue;
        }
      } else if (msgType) {
        if (recent) {
          text = CFG.mediaPlaceholder;
        } else {
          skipMedia += 1;
          continue;
        }
      } else {
        opaqueCount += 1;
        continue;
      }

      const mid = extractMsgId(rec, pk);
      if (!mid) continue;
      const out = extractOut(rec, mid, selfPhones);
      const name = cleanName(cache.names.get(peer) || cache.names.get(chatJid) || '');
      const item = { mid: mid.slice(0, 300), peer, out, at, text };
      if (name) item.name = name;
      items.push(item);
    }

    if (abortedWhy || expired()) {
      return { ok: false, why: abortedWhy || 'timeout', done: false, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
    }
    if (decTried > 0 && decOk === 0 && plainSeen === 0 && items.length === 0) {
      return { ok: false, why: 'dec_fail', done: true, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
    }

    const done = reachedEof && !stoppedEarly;
    if (done && items.length === 0 && plainSeen === 0 && opaqueCount > 0 && startAfterKey === null) {
      return { ok: false, why: 'all_opaque', done: true, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
    }

    let nextCursor = null;
    if (!done) {
      if (lastProcessedKey !== null) {
        if (!isJsonSafeIdbKey(lastProcessedKey, 0)) {
          return { ok: false, why: 'idb_err', done: false, items: [], selfWidHash, skip_lid: skipLid, skip_media: skipMedia };
        }
        const safeKey = normalizeJsonSafeIdbKey(lastProcessedKey);
        nextCursor = { afterKey: safeKey, keyType: keyTypeOf(safeKey) };
      } else {
        nextCursor = CFG.cursor || null;
      }
    }

    return {
      ok: true,
      why: 'ok',
      done,
      cursor: nextCursor,
      selfWidHash,
      items,
      locked: lockedCount,
      skip_lid: skipLid,
      skip_media: skipMedia,
    };
  } catch {
    return { ok: false, why: abortedWhy || 'idb_err', done: false, items: [], selfWidHash, skip_lid: 0, skip_media: 0 };
  } finally {
    if (db) {
      try { db.onversionchange = null; db.close(); } catch {}
      db = null;
    }
  }
})()`;
}

module.exports = {
  HARD_DEADLINE_MS,
  SLICE_RECORDS,
  SLICE_MS,
  BATCH_MAX_ITEMS,
  LID_CACHE_TTL_MS,
  RECENT_MEDIA_WINDOW_MS,
  MEDIA_PLACEHOLDER,
  MAX_TEXT_LEN,
  M2_FALLBACK_WHYS,
  EXCLUDED_MSG_TYPES,
  normalizeOwnPhoneDigits,
  isJsonSafeIdbKey,
  normalizeJsonSafeIdbKey,
  buildFullSyncPageScript,
};
