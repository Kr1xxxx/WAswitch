// 后台按月完整同步办法 2：主世界极简只读内存快照脚本生成器（仅在办法 1 确认不可读/不可解时启用）。
// 本文件无 Electron 依赖，严格遵守六大零改写铁律：
// 1. 只读查询已存在的 Store 或同步 require 模块，绝不修改任何全局数组、原型或拦截网络；
// 2. 全部集合与模型属性均通过 ownData（Object.getOwnPropertyDescriptor 且 'value' in d）直读，绝不触发 Backbone getter 或懒加载；
// 3. 绝不调用任何分页拉取、标已读或切换对话方法；
// 4. IIFE 内部用 JSON.stringify 直接回传纯字符串，零全局残留、零 Proxy 克隆异常；
// 5. Keyset 键集游标 (afterChatJid, afterMsgId) 字典序续扫，杜绝截断与死循环；
// 6. 与办法 1 一致的自聊剔除、全源 @lid 冲突标 __ambiguous__ 与近 31 天正文/占位分级。
const probePage = require('./sync-probe-page');
const fullSyncPage = require('./full-sync-page');

const BATCH_MAX_ITEMS = fullSyncPage.BATCH_MAX_ITEMS;

function buildFullSyncMemScript({
  cursor = null,
  nowMs = Date.now(),
  ownPhone = '',
  maxItems = BATCH_MAX_ITEMS,
} = {}) {
  const cfg = JSON.stringify({
    afterChatJid: cursor && typeof cursor.afterChatJid === 'string' ? cursor.afterChatJid : '',
    afterMsgId: cursor && typeof cursor.afterMsgId === 'string' ? cursor.afterMsgId : '',
    nowMs: Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now(),
    ownPhoneDigits: fullSyncPage.normalizeOwnPhoneDigits(ownPhone),
    maxItems: Math.max(1, Math.min(BATCH_MAX_ITEMS, Math.floor(Number(maxItems) || BATCH_MAX_ITEMS))),
    recentMediaWindowMs: fullSyncPage.RECENT_MEDIA_WINDOW_MS,
    mediaPlaceholder: fullSyncPage.MEDIA_PLACEHOLDER,
    maxTextLen: 4000,
    maxNameLen: 100,
    minValidTs: probePage.MIN_VALID_TS_SEC,
    maxValidTs: probePage.MAX_VALID_TS_SEC,
    excludedTypes: fullSyncPage.EXCLUDED_MSG_TYPES,
  });

  return `(() => {
  const CFG = ${cfg};
  const DM_PN_RE = ${probePage.DM_PN_RE.toString()};
  const DM_LID_RE = ${probePage.DM_LID_RE.toString()};
  const EXCLUDE_JID_RE = ${probePage.EXCLUDE_JID_RE.toString()};
  const COMPOSITE_KEY_RE = /^(?:true|false)_([^_]+)_/;
  const EXCLUDED_TYPES = new Set(CFG.excludedTypes);

  function ownData(obj, key) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d && 'value' in d ? d.value : undefined;
  }

  function readField(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const v = ownData(obj, keys[i]);
      if (v !== undefined) return v;
    }
    const attrs = ownData(obj, 'attributes');
    if (attrs && typeof attrs === 'object') {
      for (let i = 0; i < keys.length; i += 1) {
        const v = ownData(attrs, keys[i]);
        if (v !== undefined) return v;
      }
    }
    return undefined;
  }

  function modelsOf(col) {
    if (!col || typeof col !== 'object') return null;
    if (Array.isArray(col)) return col;
    const a = ownData(col, '_models');
    if (Array.isArray(a)) return a;
    const b = ownData(col, 'models');
    if (Array.isArray(b)) return b;
    return null;
  }

  function cleanName(raw) {
    const v = typeof raw === 'string' ? raw.replace(/\\s+/g, ' ').trim() : '';
    if (!v || /^[+\\d\\s().-]+$/.test(v)) return '';
    return Array.from(v).slice(0, CFG.maxNameLen).join('');
  }

  function extractJidOwn(val) {
    if (!val) return '';
    if (typeof val === 'string') {
      const s = val.trim();
      if (!s) return '';
      const comp = COMPOSITE_KEY_RE.exec(s);
      if (comp) return comp[1];
      if (s.includes('@')) return s;
      return '';
    }
    if (typeof val === 'object') {
      const ser = ownData(val, '_serialized');
      if (typeof ser === 'string' && ser.includes('@')) return extractJidOwn(ser);
      const rem = ownData(val, 'remote');
      if (rem) {
        const r = extractJidOwn(rem);
        if (r) return r;
      }
      const user = ownData(val, 'user');
      const server = ownData(val, 'server');
      if (typeof user === 'string' && typeof server === 'string' && user && server) {
        return user + '@' + server;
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

  function parsePhoneDigits(raw) {
    if (raw == null) return '';
    const s = typeof raw === 'object' ? extractJidOwn(raw) : String(raw).trim();
    const m = DM_PN_RE.exec(s);
    const d = m ? m[1] : (/^\\+?([1-9]\\d{7,14})$/.exec(s) ? s.replace(/^\\+/, '') : '');
    return /^[1-9]\\d{7,14}$/.test(d) ? d : '';
  }

  function parseLidKey(raw, allowBare) {
    if (raw == null) return '';
    const s = typeof raw === 'object' ? extractJidOwn(raw) : String(raw).trim();
    const m = DM_LID_RE.exec(s);
    if (m) return m[1] + '@lid';
    if (allowBare && /^\\d{5,25}$/.test(s)) return s + '@lid';
    return '';
  }

  function addLidMapping(lidMap, lidRaw, pnRaw, allowBare) {
    const lk = parseLidKey(lidRaw, allowBare);
    const pn = parsePhoneDigits(pnRaw);
    if (!lk || !pn) return;
    const prev = lidMap.get(lk);
    if (prev === undefined) lidMap.set(lk, pn);
    else if (prev !== pn) lidMap.set(lk, '__ambiguous__');
  }

  function harvestModelLidAndName(lidMap, names, m) {
    if (!m || typeof m !== 'object') return;
    const lids = [];
    const pns = [];
    const pushV = (v, allowBare) => {
      if (v == null) return;
      const lk = parseLidKey(v, allowBare);
      if (lk) { lids.push(lk); return; }
      const pn = parsePhoneDigits(v);
      if (pn) pns.push(pn);
    };
    pushV(readField(m, ['__x_id', 'id']), false);
    pushV(readField(m, ['__x_lid', 'lid', '__x_lidJid', 'lidJid', '__x_altId', 'altId']), true);
    pushV(readField(m, ['__x_phoneNumber', 'phoneNumber', '__x_pn', 'pn', '__x_pnJid', 'pnJid', '__x_phone', 'phone']), false);
    for (let i = 0; i < lids.length; i += 1) {
      for (let j = 0; j < pns.length; j += 1) addLidMapping(lidMap, lids[i], pns[j], false);
    }
    const nm = cleanName(readField(m, ['__x_name', 'name', '__x_formattedTitle', 'formattedTitle', '__x_verifiedName', 'verifiedName', '__x_pushname', 'pushname']));
    if (nm) {
      for (let i = 0; i < pns.length; i += 1) if (!names.has(pns[i])) names.set(pns[i], nm);
      for (let i = 0; i < lids.length; i += 1) if (!names.has(lids[i])) names.set(lids[i], nm);
    }
  }

  function extractMsgMid(m) {
    const idObj = readField(m, ['__x_id', 'id']);
    if (typeof idObj === 'string' && idObj.trim()) return idObj.trim();
    if (idObj && typeof idObj === 'object') {
      const ser = ownData(idObj, '_serialized');
      if (typeof ser === 'string' && ser.trim()) return ser.trim();
      const raw = ownData(idObj, 'id');
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
    }
    return '';
  }

  function extractMsgChatJid(m, fallbackChatJid) {
    if (readField(m, ['__x_isGroup', 'isGroup']) === true) return '__group__';
    if (readField(m, ['__x_author', 'author']) || readField(m, ['__x_participant', 'participant'])) return '__group__';
    for (const keys of [['__x_chatId', 'chatId'], ['__x_remote', 'remote'], ['__x_id', 'id']]) {
      const j = extractJidOwn(readField(m, keys));
      if (j) return j;
    }
    const f = extractJidOwn(readField(m, ['__x_from', 'from']));
    const t = extractJidOwn(readField(m, ['__x_to', 'to']));
    if (classifyJid(f) === 'exclude') return f;
    if (classifyJid(t) === 'exclude') return t;
    const fm = readField(m, ['__x_fromMe', 'fromMe']);
    if (fm === true && t) return t;
    if (fm === false && f) return f;
    if (fallbackChatJid) return fallbackChatJid;
    return f || t || '';
  }

  function extractMsgTsSec(m) {
    const raw = readField(m, ['__x_t', 't', '__x_timestamp', 'timestamp', 'ts']);
    let n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n > 1e12) n = Math.floor(n / 1000);
    else n = Math.floor(n);
    return (n >= CFG.minValidTs && n <= CFG.maxValidTs) ? n : 0;
  }

  function extractMsgOut(m, mid, selfPhones) {
    const fm = readField(m, ['__x_fromMe', 'fromMe']);
    if (typeof fm === 'boolean') return fm;
    const idObj = readField(m, ['__x_id', 'id']);
    if (idObj && typeof idObj === 'object') {
      const ifm = ownData(idObj, 'fromMe');
      if (typeof ifm === 'boolean') return ifm;
    }
    if (/^true_/.test(mid)) return true;
    if (/^false_/.test(mid)) return false;
    const fromD = parsePhoneDigits(readField(m, ['__x_from', 'from']));
    if (fromD && selfPhones.has(fromD)) return true;
    return false;
  }

  try {
    // 1. 登录态与自身号码
    const qrSel = ['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'];
    if (qrSel.some((s) => document.querySelector(s))) {
      return JSON.stringify({ ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 });
    }
    let rawWid = '';
    try {
      rawWid = String(window.localStorage.getItem('last-wid-md') || window.localStorage.getItem('last-wid') || '').trim();
    } catch {}
    if (!rawWid) {
      return JSON.stringify({ ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 });
    }
    const widMatch = /^"?(\\d{6,15})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)"?$/.exec(rawWid);
    const pageSelfDigits = widMatch && /^[1-9]\\d{7,14}$/.test(widMatch[1]) ? widMatch[1] : '';
    const selfPhones = new Set();
    if (pageSelfDigits) selfPhones.add(pageSelfDigits);
    if (CFG.ownPhoneDigits) selfPhones.add(CFG.ownPhoneDigits);
    if (selfPhones.size === 0) {
      return JSON.stringify({ ok: false, why: 'no_login', done: true, items: [], skip_lid: 0, skip_media: 0 });
    }

    // 2. 只读获取已存在的 Store 或同步 require 集合
    let chatCol = null;
    let msgCol = null;
    let contactCol = null;
    let lidCache = null;

    const store = ownData(window, 'Store');
    if (store && typeof store === 'object') {
      chatCol = ownData(store, 'Chat');
      msgCol = ownData(store, 'Msg');
      contactCol = ownData(store, 'Contact');
      lidCache = ownData(store, 'LidPnCache') || ownData(store, 'LidUtils');
    }
    if (!modelsOf(chatCol) && !modelsOf(msgCol)) {
      const req = ownData(window, 'require');
      if (typeof req === 'function') {
        const tryReq = (name, keys) => {
          try {
            const mod = req(name);
            if (!mod || typeof mod !== 'object') return null;
            for (let i = 0; i < keys.length; i += 1) {
              const v = ownData(mod, keys[i]);
              if (v) return v;
            }
            return mod;
          } catch {
            return null;
          }
        };
        if (!chatCol) chatCol = tryReq('WAWebChatCollection', ['ChatCollection', 'default']);
        if (!msgCol) msgCol = tryReq('WAWebMsgCollection', ['MsgCollection', 'default']);
        if (!contactCol) contactCol = tryReq('WAWebContactCollection', ['ContactCollection', 'default']);
        if (!lidCache) lidCache = tryReq('WAWebLidPnCache', ['lidPnCache', 'LidPnCache', 'default']);
      }
    }

    const chatModels = modelsOf(chatCol);
    const msgModels = modelsOf(msgCol);
    if (!chatModels && !msgModels) {
      return JSON.stringify({ ok: false, why: 'mem_no_store', done: true, items: [], skip_lid: 0, skip_media: 0 });
    }

    // 3. 全源 @lid -> phone 映射与冲突标记
    const lidMap = new Map();
    const names = new Map();

    if (lidCache && typeof lidCache === 'object') {
      for (const k of ['_lidToPn', 'lidToPn', '_cache', 'cache', 'map']) {
        const sub = ownData(lidCache, k);
        if (sub instanceof Map) {
          for (const [lk, pv] of sub.entries()) addLidMapping(lidMap, lk, pv, true);
        } else if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          const ks = Object.keys(sub);
          for (let i = 0; i < ks.length; i += 1) addLidMapping(lidMap, ks[i], ownData(sub, ks[i]), true);
        }
      }
    }
    const contactModels = modelsOf(contactCol);
    if (contactModels) {
      for (let i = 0; i < contactModels.length; i += 1) harvestModelLidAndName(lidMap, names, contactModels[i]);
    }
    if (chatModels) {
      for (let i = 0; i < chatModels.length; i += 1) harvestModelLidAndName(lidMap, names, chatModels[i]);
    }

    // 4. 聚合全部 1v1 对话内已水合消息（按 chatJid -> Map(mid -> model)）
    const byChat = new Map();
    const addMsg = (m, fallbackChatJid) => {
      if (!m || typeof m !== 'object') return;
      const chatJid = extractMsgChatJid(m, fallbackChatJid);
      if (chatJid === '__group__' || classifyJid(chatJid) !== 'dm') return;
      const mid = extractMsgMid(m);
      if (!mid) return;
      let map = byChat.get(chatJid);
      if (!map) { map = new Map(); byChat.set(chatJid, map); }
      if (!map.has(mid)) map.set(mid, m);
    };

    if (chatModels) {
      for (let i = 0; i < chatModels.length; i += 1) {
        const ch = chatModels[i];
        if (!ch || typeof ch !== 'object') continue;
        if (readField(ch, ['__x_isGroup', 'isGroup']) === true) continue;
        const cJid = extractJidOwn(readField(ch, ['__x_id', 'id']));
        if (cJid && classifyJid(cJid) !== 'dm') continue;
        const cMsgs = modelsOf(ownData(ch, 'msgs'));
        if (cMsgs) {
          for (let j = 0; j < cMsgs.length; j += 1) addMsg(cMsgs[j], cJid);
        }
      }
    }
    if (msgModels) {
      for (let i = 0; i < msgModels.length; i += 1) addMsg(msgModels[i], '');
    }

    // 5. Keyset 键集游标 (afterChatJid, afterMsgId) 确定性顺序抽取
    const chatJids = Array.from(byChat.keys()).sort();
    const items = [];
    let skipLid = 0;
    let skipMedia = 0;
    let lastChatJid = CFG.afterChatJid;
    let lastMsgId = CFG.afterMsgId;
    let reachedCap = false;

    for (let ci = 0; ci < chatJids.length; ci += 1) {
      const chatJid = chatJids[ci];
      if (CFG.afterChatJid && chatJid < CFG.afterChatJid) continue;
      const mMap = byChat.get(chatJid);
      const mids = Array.from(mMap.keys()).sort();
      for (let mi = 0; mi < mids.length; mi += 1) {
        const mid = mids[mi];
        if (chatJid === CFG.afterChatJid && CFG.afterMsgId && mid <= CFG.afterMsgId) continue;
        if (items.length >= CFG.maxItems) {
          reachedCap = true;
          break;
        }
        const m = mMap.get(mid);
        lastChatJid = chatJid;
        lastMsgId = mid;

        let peer = '';
        const pnMatch = DM_PN_RE.exec(chatJid);
        if (pnMatch) {
          peer = pnMatch[1];
        } else {
          const lidMatch = DM_LID_RE.exec(chatJid);
          if (lidMatch) {
            const mapped = lidMap.get(lidMatch[1] + '@lid');
            if (!mapped || mapped === '__ambiguous__') {
              skipLid += 1;
              continue;
            }
            peer = mapped;
          }
        }
        if (!/^[1-9]\\d{7,14}$/.test(peer)) continue;
        if (selfPhones.has(peer)) continue;

        const tsSec = extractMsgTsSec(m);
        if (tsSec <= 0) continue;
        const at = tsSec * 1000;

        const rawType = readField(m, ['__x_type', 'type']);
        const msgType = typeof rawType === 'string' ? rawType.toLowerCase() : '';
        if (EXCLUDED_TYPES.has(msgType)) continue;

        const recent = at >= (CFG.nowMs - CFG.recentMediaWindowMs);
        let text = '';
        if (msgType === 'chat') {
          const rawBody = readField(m, ['__x_body', 'body']);
          if (typeof rawBody === 'string' && rawBody.trim().length > 0) {
            text = Array.from(rawBody).slice(0, CFG.maxTextLen).join('');
          } else {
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
          continue;
        }

        const out = extractMsgOut(m, mid, selfPhones);
        const name = cleanName(names.get(peer) || names.get(chatJid) || '');
        const item = { mid: mid.slice(0, 300), peer, out, at, text };
        if (name) item.name = name;
        items.push(item);
      }
      if (reachedCap) break;
    }

    return JSON.stringify({
      ok: true,
      why: 'ok',
      done: !reachedCap,
      cursor: reachedCap ? { afterChatJid: lastChatJid, afterMsgId: lastMsgId } : null,
      selfPhone: pageSelfDigits,
      items,
      skip_lid: skipLid,
      skip_media: skipMedia,
    });
  } catch {
    return JSON.stringify({ ok: false, why: 'mem_err', done: true, items: [], skip_lid: 0, skip_media: 0 });
  }
})()`;
}

module.exports = {
  BATCH_MAX_ITEMS,
  buildFullSyncMemScript,
};
