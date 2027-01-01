// 完整同步办法 3：借 WhatsApp 页面自己的代码读历史文字（主世界）。
// WhatsApp 网页版存在本机的文字是加密的（msgRowOpaqueData），解密要用的一个值只在页面内存里，
// 办法 1 在隔离世界里拿不到，所以它遇到加密的文字就换到这里（shen 2027-01-01 定的：借页面自己的代码读）。
//
// 用的是页面自己「往上翻旧消息」时查本机库的函数 WAWebDBMessageFindLocal.msgFindBefore({ anchor, count })：
// 给一条消息，返回它前面的 count 条，正文已经解好。从每个对话最新一条开始，一页一页往前，直到前面没有了。
// 只查本机库：不向手机或服务器要消息，不打开对话，不标已读，不把旧消息放进页面的列表里，也不改页面的任何东西。
// 号码和名字不在这里查，由 full-sync.js 用办法 1 的对照表（src/full-sync-page.js 的 lookup）换成手机号。
const probePage = require('./sync-probe-page');
const fullSyncPage = require('./full-sync-page');

const BATCH_MAX_ITEMS = fullSyncPage.BATCH_MAX_ITEMS;
const PAGE_COUNT = 50; // 一次往前翻几条，和 WhatsApp 自己翻页差不多
const START_KEYS = 5; // 起点最多试这几条最新的（最新那条可能刚被删）
const DEADLINE_MS = 3500; // 到点就带着断点回来；full-sync.js 最多等 5 秒
const MIN_TEXT_SAMPLE = 5; // 看到这么多条文字消息、却一条正文都没有，才算这条路读不出文字

function buildFullSyncTextScript({
  cursor = null,
  nowMs = Date.now(),
  ownPhone = '',
  maxItems = BATCH_MAX_ITEMS,
} = {}) {
  const c = cursor && typeof cursor === 'object' ? cursor : {};
  const cfg = JSON.stringify({
    chat: typeof c.chat === 'string' ? c.chat : '',
    anchor: typeof c.anchor === 'string' ? c.anchor : '',
    restarted: c.restarted === true,
    nowMs: Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now(),
    ownPhoneDigits: fullSyncPage.normalizeOwnPhoneDigits(ownPhone),
    maxItems: Math.max(PAGE_COUNT + START_KEYS, Math.min(BATCH_MAX_ITEMS, Math.floor(Number(maxItems) || BATCH_MAX_ITEMS))),
    pageCount: PAGE_COUNT,
    startKeys: START_KEYS,
    deadlineMs: DEADLINE_MS,
    minTextSample: MIN_TEXT_SAMPLE,
    recentMediaWindowMs: fullSyncPage.RECENT_MEDIA_WINDOW_MS,
    mediaPlaceholder: fullSyncPage.MEDIA_PLACEHOLDER,
    maxTextLen: fullSyncPage.MAX_TEXT_LEN,
    minValidTs: probePage.MIN_VALID_TS_SEC,
    maxValidTs: probePage.MAX_VALID_TS_SEC,
    excludedTypes: fullSyncPage.EXCLUDED_MSG_TYPES,
  });

  return `(async () => {
  const CFG = ${cfg};
  const deadline = performance.now() + CFG.deadlineMs;
  const DM_PN_RE = ${probePage.DM_PN_RE.toString()};
  const DM_LID_RE = ${probePage.DM_LID_RE.toString()};
  const KEY_RE = /^(?:true|false)_[^_]+_.+/;
  const EXCLUDED_TYPES = new Set(CFG.excludedTypes);
  const fail = (why, done) => JSON.stringify({ ok: false, why, done: done === true, items: [], skip_media: 0 });

  // WhatsApp 的模块：有的直接就是要的东西，有的放在 default 里
  const load = (name) => {
    try { return window.require(name) || null; } catch { return null; }
  };
  const pick = (mod, key) => {
    if (!mod) return null;
    if (mod[key]) return mod[key];
    return mod.default && mod.default[key] ? mod.default[key] : null;
  };
  const modelsOf = (col) => {
    if (!col) return null;
    if (typeof col.getModelsArray === 'function') return col.getModelsArray();
    if (Array.isArray(col._models)) return col._models;
    return Array.isArray(col.models) ? col.models : null;
  };
  const jidOf = (wid) => {
    if (!wid) return '';
    if (typeof wid === 'string') return wid;
    if (typeof wid._serialized === 'string') return wid._serialized;
    const s = String(wid);
    return s.includes('@') ? s : '';
  };
  // 消息编号写成一串字。新版把缓存的那一串改了名，_serialized 可能没有，toString() 一直有
  const keyText = (key) => {
    if (!key) return '';
    if (typeof key === 'string') return KEY_RE.test(key) ? key : '';
    if (typeof key._serialized === 'string') return key._serialized;
    const s = String(key);
    return KEY_RE.test(s) ? s : '';
  };
  const tsOf = (m) => {
    let n = Number(m && m.t);
    if (!Number.isFinite(n) || n <= 0) return 0;
    n = Math.floor(n > 1e12 ? n / 1000 : n);
    return n >= CFG.minValidTs && n <= CFG.maxValidTs ? n : 0;
  };

  try {
    const qrSel = ['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'];
    if (qrSel.some((s) => document.querySelector(s))) return fail('no_login');
    let rawWid = '';
    try {
      rawWid = String(window.localStorage.getItem('last-wid-md') || window.localStorage.getItem('last-wid') || '').trim();
    } catch {}
    const widMatch = /^"?([1-9]\\d{7,14})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)"?$/.exec(rawWid);
    const selfPhone = widMatch ? widMatch[1] : '';
    if (!rawWid || (!selfPhone && !CFG.ownPhoneDigits)) return fail('no_login');

    if (typeof window.require !== 'function') return fail('page_no_api', true);
    const findBefore = pick(load('WAWebDBMessageFindLocal'), 'msgFindBefore');
    const collections = load('WAWebCollections');
    const chatCol = pick(collections, 'Chat') || pick(load('WAWebChatCollection'), 'ChatCollection');
    const keyMod = load('WAWebMsgKey');
    const KeyClass = keyMod && typeof keyMod.fromString === 'function' ? keyMod : (keyMod && keyMod.default);
    const chatModels = modelsOf(chatCol);
    if (typeof findBefore !== 'function' || !chatModels || !KeyClass || typeof KeyClass.fromString !== 'function') {
      return fail('page_no_api', true);
    }
    const phoneOf = pick(load('WAWebApiContact'), 'getPhoneNumber');

    // 一对一对话，按编号排好序：断点记的是对话编号，中途多了新对话也不会重来
    const chats = new Map();
    for (const ch of chatModels) {
      const jid = jidOf(ch && ch.id);
      if (DM_PN_RE.test(jid) || DM_LID_RE.test(jid)) chats.set(jid, ch);
    }
    const jids = Array.from(chats.keys()).sort();

    const items = [];
    const phones = {};
    let skipMedia = 0;
    let gaps = 0;
    let textSeen = 0;
    let textRead = 0;

    const take = (m, chatJid) => {
      const mid = keyText(m && m.id);
      const sec = tsOf(m);
      const type = m && typeof m.type === 'string' ? m.type.toLowerCase() : '';
      if (!mid || !sec || !type || EXCLUDED_TYPES.has(type)) return;
      const at = sec * 1000;
      let text = '';
      if (type === 'chat') {
        textSeen += 1;
        if (typeof m.body !== 'string' || !m.body.trim()) return;
        textRead += 1;
        text = Array.from(m.body).slice(0, CFG.maxTextLen).join('');
      } else if (at >= CFG.nowMs - CFG.recentMediaWindowMs) {
        text = CFG.mediaPlaceholder;
      } else {
        skipMedia += 1;
        return;
      }
      const out = m.id && typeof m.id.fromMe === 'boolean' ? m.id.fromMe : /^true_/.test(mid);
      items.push({ mid: mid.slice(0, 300), chat: chatJid, out, at, text });
    };

    const before = async (anchor) => {
      const r = await findBefore({ anchor, count: CFG.pageCount });
      const list = Array.isArray(r) ? r : (r && Array.isArray(r.messages) ? r.messages : null);
      if (!list) throw new Error('bad_result');
      return { list, lost: !Array.isArray(r) && r.status === 404 };
    };
    const oldestOf = (list) => list.reduce((a, b) => (tsOf(b) && (!tsOf(a) || tsOf(b) < tsOf(a)) ? b : a));

    let idx = CFG.chat ? jids.findIndex((j) => j >= CFG.chat) : 0;
    if (idx < 0) idx = jids.length;
    let anchorText = idx < jids.length && jids[idx] === CFG.chat ? CFG.anchor : '';
    let restarted = Boolean(anchorText) && CFG.restarted;
    const room = () => items.length + CFG.pageCount + CFG.startKeys <= CFG.maxItems && performance.now() < deadline;

    while (idx < jids.length && room()) {
      const jid = jids[idx];
      const chat = chats.get(jid);
      let page = null;
      let anchor = '';

      if (anchorText) {
        anchor = anchorText;
        page = await before(KeyClass.fromString(anchor));
        if (page.lost) {
          // 断点那条被删了：这个对话从最新一条重来一次，再丢就记成没补全，接着下一个对话
          anchorText = '';
          if (restarted) { gaps += 1; restarted = false; idx += 1; } else restarted = true;
          continue;
        }
      } else {
        // 从最新一条开始。最新一条页面里本来就有（对话列表要显示它），它前面的去本机库里查
        const loaded = (modelsOf(chat.msgs) || []).filter((m) => keyText(m && m.id) && tsOf(m)).sort((a, b) => tsOf(b) - tsOf(a)).slice(0, CFG.startKeys);
        const starts = loaded.map((m) => m.id);
        if (chat.lastReceivedKey && !starts.some((k) => keyText(k) === keyText(chat.lastReceivedKey))) starts.push(chat.lastReceivedKey);
        for (const key of starts) {
          const got = await before(typeof key === 'string' ? KeyClass.fromString(key) : key);
          if (!got.lost) { page = got; anchor = keyText(key); break; }
        }
        if (DM_LID_RE.test(jid) && typeof phoneOf === 'function') {
          try { const pn = jidOf(phoneOf(chat.id)); if (DM_PN_RE.test(pn)) phones[jid] = pn; } catch {}
        }
        for (const m of loaded) take(m, jid);
        if (!page) {
          if (starts.length) gaps += 1; // 有消息却找不到起点
          restarted = false;
          idx += 1;
          continue;
        }
      }

      for (const m of page.list) take(m, jid);
      const next = page.list.length ? keyText(oldestOf(page.list).id) : '';
      if (next && next !== anchor) {
        anchorText = next;
      } else {
        if (next) gaps += 1; // 有消息却没往前走，别原地打转
        anchorText = '';
        restarted = false;
        idx += 1;
      }
    }

    if (textSeen >= CFG.minTextSample && textRead === 0) return fail('page_no_text', true);
    const done = idx >= jids.length;
    return JSON.stringify({
      ok: true,
      why: 'ok',
      done,
      cursor: done ? null : { chat: jids[idx], anchor: anchorText, restarted },
      selfPhone,
      items,
      phones,
      gaps,
      text_seen: textSeen,
      text_read: textRead,
      skip_media: skipMedia,
    });
  } catch {
    return fail('page_err');
  }
})()`;
}

module.exports = {
  PAGE_COUNT,
  DEADLINE_MS,
  buildFullSyncTextScript,
};
