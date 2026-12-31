// AI 接口读网页号和轻量号的聊天（主进程这一侧，MCP 只通过 main.js 的 mcpHooks 调这里）。
//
// 网页号：WhatsApp 网页自己就把对话列表和已经载入的消息放在内存里，这里只读那一份（和后台完整同步的办法 2 同一个入口
//   waPage.runMainReadonly）。不点开对话、不滚动、不标已读，客户那边什么都看不到。
//   只读属性，列出对话和消息时用它集合自己的 getModelsArray()；不调用 WhatsApp 的发送、已读、翻页、下载方法，不改它的对象，不拦网络和加密，页面里不留东西。
//   WhatsApp 存在本机数据库里的文字是加密的，所以只有它已经载入的消息读得到文字：每个对话的最后几条，和打开软件以后收到的。
//   内存读不到时（WhatsApp 改版）退回左侧列表上看得见的那些对话，和当前打开的那个对话。
// 轻量号：读本机聊天缓存（lite/history.mjs），任意对话都有。
// 客户发来的图片、语音：WAswitch 已经看过、转过文字的，把结果写进那一条（deps.media，见 main.js），没有的还是「[图片]」「[语音]」。这里不去下载、不去识别。
const PAGE_TIMEOUT_MS = 4000;
const CACHE_MS = 1500; // 一段脚本里连着看几个对话时，对话列表不用反复读
const MAX_CHATS = 1000;
const RECENT = 6; // 没回的对话带上最后几条
const MAX_MESSAGES = 200;
const MAX_HITS = 1000; // 找字时一个号最多带回几条

// 不算聊天内容的消息：加密占位、系统提示、撤回、通话记录、表情回应
const SKIP_TYPES = [
  'ciphertext', 'protocol', 'e2e_notification', 'gp2', 'revoked', 'call_log', 'notification', 'notification_template',
  'broadcast_notification', 'groups_v4_invite', 'pinned_message', 'keep_in_chat', 'system', 'unknown', 'reaction', 'reaction_enc',
];
const LABELS = {
  image: '图片', video: '视频', gif: '动图', ptv: '视频', album: '图片', ptt: '语音', audio: '音频', document: '文件', sticker: '贴纸',
  vcard: '名片', multi_vcard: '名片', location: '位置', live_location: '位置', product: '商品', order: '订单', poll_creation: '投票',
};

const MEDIA = { image: 'image', ptt: 'voice', audio: 'voice' };

// 在 WhatsApp 页面里跑的只读函数，转成文字送进去，返回 JSON 字符串。cfg.mode：'chats' 全部对话 | 'messages' 一个对话的消息 | 'active' 现在开着哪个对话
/* eslint-disable no-undef */
function pageRead(cfg) {
  const own = (o, k) => {
    const d = o && (typeof o === 'object' || typeof o === 'function') ? Object.getOwnPropertyDescriptor(o, k) : null;
    return d && 'value' in d ? d.value : undefined;
  };
  // 先读对象自己身上的数据；没有再按名字读一次（新版把一部分放在取值器里，页面画列表时读的也是它）
  const rd = (o, k) => {
    if (!o || typeof o !== 'object') return undefined;
    for (const n of [`__x_${k}`, k]) { const v = own(o, n); if (v !== undefined) return v; }
    const at = own(o, 'attributes');
    const v = at && own(at, k);
    if (v !== undefined && v !== null) return v;
    try { return o[k]; } catch { return undefined; }
  };
  const models = (col) => {
    if (!col) return null;
    if (Array.isArray(col)) return col;
    for (const k of ['_models', 'models']) { const v = own(col, k); if (Array.isArray(v)) return v; }
    try { const v = typeof col.getModelsArray === 'function' ? col.getModelsArray() : null; return Array.isArray(v) ? v : null; } catch { return null; }
  };
  const jidOf = (v) => {
    if (!v) return '';
    if (typeof v === 'string') return v.includes('@') ? v : '';
    const s = rd(v, '_serialized');
    if (typeof s === 'string' && s.includes('@')) return s;
    const user = rd(v, 'user');
    const server = rd(v, 'server');
    return typeof user === 'string' && user && typeof server === 'string' && server ? `${user}@${server}` : '';
  };
  const phoneOf = (v) => { const m = /^([1-9]\d{6,14})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/.exec(jidOf(v)); return m ? m[1] : ''; };
  const line = (v, n) => (typeof v === 'string' ? Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, n).join('') : '');
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const skip = new Set(cfg.skip);

  if (['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'].some((s) => document.querySelector(s))) return JSON.stringify({ ok: false, reason: 'no_login' });

  // 只取页面已经在用的那几个集合
  const store = own(window, 'Store');
  const req = own(window, 'require');
  const from = (name) => { try { return typeof req === 'function' ? req(name) : null; } catch { return null; } };
  const all = store && models(rd(store, 'Chat')) ? store : from('WAWebCollections');
  const pick = (key, name) => {
    const v = all && rd(all, key);
    if (models(v)) return v;
    const m = from(name);
    return m && [rd(m, `${key}Collection`), rd(m, 'default')].find((x) => models(x));
  };
  const chatModels = models(pick('Chat', 'WAWebChatCollection'));
  if (!chatModels) return JSON.stringify({ ok: false, reason: 'no_store' });
  const msgModels = models(pick('Msg', 'WAWebMsgCollection')) || [];

  const chatOf = (m) => jidOf(rd(rd(m, 'id'), 'remote')) || jidOf(rd(m, 'chatId'));
  const textOf = (m, type, max) => {
    const cut = (v) => (typeof v === 'string' ? Array.from(v).slice(0, max).join('') : '');
    if (type === 'chat') return cut(rd(m, 'body'));
    const label = cfg.labels[type];
    // 图片、视频的 body 是缩略图，只要 caption；认不出的类型（按钮回复、列表回复等）用它的 body
    const words = cut(rd(m, 'caption')) || (label ? (type === 'document' ? cut(rd(m, 'filename')) : '') : cut(rd(m, 'body')));
    return `[${label || '其他消息'}]${words ? ` ${words}` : ''}`;
  };
  const read = (m, max) => {
    const type = String(rd(m, 'type') || '').toLowerCase();
    const t = num(rd(m, 't'));
    if (!type || skip.has(type) || !t) return null;
    const me = rd(rd(m, 'id'), 'fromMe') === true;
    const item = { me, at: t * 1000, text: textOf(m, type, max) };
    const mid = rd(rd(m, 'id'), 'id');
    if (!me && cfg.media[type] && typeof mid === 'string') Object.assign(item, { media: cfg.media[type], mid, cap: line(rd(m, 'caption'), max) });
    if (type === 'chat' && !item.text) return null;
    // 自己发的走到哪一步：-1 没发出去 | 0 还在排队 | 1 已发出 | 2 已送达 | 3、4 已读
    if (me && Number.isFinite(rd(m, 'ack'))) item.ack = rd(m, 'ack');
    if (!me && jidOf(rd(m, 'author'))) item.sender = line(rd(m, 'notifyName'), 60) || (phoneOf(rd(m, 'author')) ? `+${phoneOf(rd(m, 'author'))}` : '');
    return item;
  };
  // 一个对话的消息：全局那份加上对话自己那份，去重，按时间排（同一秒的照原来的先后）
  const gather = (list, max) => {
    const seen = new Set();
    const out = [];
    for (const m of list) {
      const id = rd(rd(m, 'id'), 'id') || rd(m, 'id');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const x = read(m, max);
      if (x) out.push(x);
    }
    return out.sort((a, b) => a.at - b.at);
  };

  if (cfg.mode === 'messages') {
    const chat = chatModels.find((c) => jidOf(rd(c, 'id')) === cfg.chat);
    if (!chat) return JSON.stringify({ ok: false, reason: 'notfound' });
    const mine = rd(chat, 'msgs');
    const list = gather([...(models(mine) || []), ...msgModels.filter((m) => chatOf(m) === cfg.chat)], 4000);
    return JSON.stringify({ ok: true, messages: list.slice(-cfg.limit), rest: Math.max(0, list.length - cfg.limit), more: list.length > cfg.limit || rd(rd(mine, 'msgLoadState'), 'noEarlierMsgs') !== true });
  }

  // 隐私编号（@lid）对应的手机号：联系人和对话上带着的就认，两处不一样的不认
  const lids = new Map();
  const noteLid = (o) => {
    const ids = [rd(o, 'id'), rd(o, 'lid')].map(jidOf).filter((j) => /@lid$/.test(j));
    const pn = phoneOf(rd(o, 'phoneNumber')) || phoneOf(rd(o, 'id'));
    if (pn) for (const l of ids) lids.set(l, lids.has(l) && lids.get(l) !== pn ? '' : pn);
  };
  for (const c of models(pick('Contact', 'WAWebContactCollection')) || []) noteLid(c);
  for (const c of chatModels) noteLid(c);

  if (cfg.mode === 'active') {
    const c = chatModels.find((x) => rd(x, 'active') === true);
    const key = c ? jidOf(rd(c, 'id')) : '';
    return JSON.stringify({ ok: true, key, number: phoneOf(key) || lids.get(key) || '' });
  }

  // 在已经载入的消息里找字。words 已经折叠过（不分大小写、去掉重音）；图片、语音的字不在 WhatsApp 里，都带回去，由外面看过、转过的文字来认
  if (cfg.mode === 'search') {
    const fold = (s) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
    const keys = new Set(chatModels.map((c) => jidOf(rd(c, 'id'))).filter((j) => j && !/@(?:broadcast|newsletter)$/.test(j)));
    const seen = new Set();
    const [hits, media] = [[], []];
    for (const m of [...chatModels.flatMap((c) => models(rd(c, 'msgs')) || []), ...msgModels]) {
      const id = rd(rd(m, 'id'), 'id');
      const key = chatOf(m);
      if (!id || !keys.has(key) || seen.has(`${key} ${id}`)) continue;
      seen.add(`${key} ${id}`);
      const x = read(m, 4000);
      if (!x) continue;
      const text = fold(x.text);
      if (cfg.words.some((w) => text.includes(w))) hits.push({ key, m: { ...x, text: Array.from(x.text).slice(0, cfg.textMax).join('') } });
      else if (x.media) media.push({ key, m: x });
    }
    const late = (a, b) => b.m.at - a.m.at;
    return JSON.stringify({ ok: true, chats: keys.size, read: seen.size, full: hits.length > cfg.max || media.length > cfg.max, hits: hits.sort(late).slice(0, cfg.max), media: media.sort(late).slice(0, cfg.max) });
  }

  const byChat = new Map();
  for (const m of msgModels) { const j = chatOf(m); if (j) { const a = byChat.get(j); if (a) a.push(m); else byChat.set(j, [m]); } }
  const now = Date.now();
  const chats = [];
  for (const c of chatModels) {
    const key = jidOf(rd(c, 'id'));
    if (!key || /@(?:broadcast|newsletter)$/.test(key)) continue;
    const group = /@g\.us$/.test(key);
    const contact = rd(c, 'contact');
    const pn = phoneOf(key) || lids.get(key) || '';
    const name = line(rd(c, 'formattedTitle'), 100) || line(rd(c, 'name'), 100) || line(rd(contact, 'name'), 100) || line(rd(contact, 'pushname'), 100) || (pn ? `+${pn}` : '');
    const msgs = gather([...(models(rd(c, 'msgs')) || []), ...(byChat.get(key) || [])], cfg.textMax);
    const last = msgs[msgs.length - 1] || null;
    const unread = num(rd(c, 'unreadCount'));
    const at = Math.max(last ? last.at : 0, num(rd(c, 't')) * 1000);
    if (!name || (!at && !last)) continue;
    // 我们最后一条以后，客户说的第一条
    let since = 0;
    for (let i = msgs.length - 1; i >= 0 && !msgs[i].me; i -= 1) since = msgs[i].at;
    const mute = num(rd(rd(c, 'mute'), 'expiration')) || num(rd(c, 'muteExpiration'));
    chats.push({
      key, name, number: pn, group, unread: unread < 0 ? 1 : unread, at,
      me: last ? last.me : unread > 0 ? false : null,
      text: last ? last.text : '',
      since: since || (!last && unread > 0 ? at : 0),
      archived: rd(c, 'archive') === true, muted: mute === -1 || mute * 1000 > now,
      ...(last && !last.me && !group ? { recent: msgs.slice(-cfg.recent) } : {}),
    });
  }
  chats.sort((a, b) => b.at - a.at);
  return JSON.stringify({ ok: true, total: chats.length, chats: chats.slice(0, cfg.max) });
}
/* eslint-enable no-undef */

const pageCode = (cfg) => `(${pageRead})(${JSON.stringify({ skip: SKIP_TYPES, labels: LABELS, media: MEDIA, recent: RECENT, textMax: 300, max: MAX_CHATS, ...cfg })})`;

const digits = (v) => String(v || '').replace(/\D/g, '');
// 找字时不分大小写、重音、空格多少（页面里的 search 也这么折）
const fold = (v) => String(v || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const phoneTitle = (v) => (/^\+[\d\s().-]+$/.test(String(v || '').trim()) && digits(v).length >= 7 ? digits(v) : '');
// "2026-10-27 14:05"（这台电脑的时间）→ 毫秒
const parseStamp = (s) => { const t = s ? Date.parse(String(s).replace(' ', 'T')) : NaN; return Number.isFinite(t) ? t : 0; };

// deps：
//   findAcc(id)、isLite(acc)、webContents(id) -> 已加载完的 webContents 或 null、waPage、lite() -> LiteHost 或 null
//   openReader：read-messages.js 的 createMessageReader（内存读不到时，读当前打开的那个对话）
//   media(accId, kind, ids, cap) -> 这张图片、这条语音已经有的文字，没有是 ''。kind：'image' | 'voice'；ids：这条消息可能的编号（false_对话_消息编号）；cap：图片的说明文字
//   log(msg)：只写原因和条数，不写名字、号码、聊天内容
function createAiReader(deps) {
  const now = deps.now || Date.now;
  const cache = new Map(); // 账号 id -> { at, wc, promise }
  const said = new Map(); // 账号 id -> 上次写进日志的来源

  function note(id, text) {
    if (said.get(id) === text) return;
    said.set(id, text);
    deps.log?.(`AI 读聊天 ${id}：${text}`);
  }

  // 图片、语音换成已经有的文字
  const told = (id, chat, m) => {
    if (!m.media) return m;
    const { media, mid, cap, ...rest } = m;
    // 译文记录里的对话可能按这几种记：内存里的编号、手机号、页面上的名字（chat:名字，见 wa-page.js）
    const ids = [chat.key.replace(/_/g, ''), chat.number && `${chat.number}@c.us`, `chat:${chat.name.replace(/_/g, ' ')}`].filter(Boolean).map((j) => `false_${j}_${mid.replace(/_/g, '')}`);
    return { ...rest, text: deps.media?.(id, media, ids, cap) || rest.text };
  };

  async function page(wc, cfg) {
    const r = await deps.waPage.runMainReadonly(wc, pageCode(cfg), { timeout: PAGE_TIMEOUT_MS });
    if (!r || !r.ok || typeof r.value !== 'string') return { ok: false, reason: r && r.timeout ? 'timeout' : 'error' };
    try { return JSON.parse(r.value); } catch { return { ok: false, reason: 'error' }; }
  }

  async function readLite(id) {
    const host = deps.lite();
    const list = host ? await Promise.resolve(host.chatList(id)).catch(() => null) : null;
    if (!Array.isArray(list)) return { ok: false, reason: 'loading' };
    return {
      ok: true,
      source: 'all',
      chats: list.filter((c) => c && c.jid && c.ts).map((c) => ({
        key: c.jid, name: String(c.name || c.number || ''), number: digits(c.number), group: !!c.group, unread: Number(c.unread) || 0,
        at: c.ts * 1000, me: c.me, text: String(c.preview || ''), since: c.wait > 0 ? c.wait * 1000 : 0, archived: false, muted: false,
      })).sort((a, b) => b.at - a.at).slice(0, MAX_CHATS),
    };
  }

  async function readWeb(id, wc) {
    const r = await page(wc, { mode: 'chats' });
    if (r.ok) { note(id, `内存 ${r.total} 个对话`); return { ok: true, source: 'all', chats: r.chats.map((c) => {
      if (!c.recent) return c;
      const recent = c.recent.map((m) => told(id, c, m));
      return { ...c, recent, text: recent[recent.length - 1].text };
    }) }; }
    if (r.reason === 'no_login' || r.reason === 'timeout') return { ok: false, reason: r.reason }; // 页面卡着时换一种读法也读不到
    // 退回左侧列表：只有画出来的十几二十个对话，有最后一条的预览
    const l = await deps.waPage.readChatList(wc, { reply: true });
    note(id, `内存读不到（${r.reason}），改读左侧列表：${l && l.ok ? `${l.chats.length} 个对话` : (l && l.reason) || '失败'}`);
    if (!l || !l.ok) return { ok: false, reason: (l && l.reason) || 'error' };
    const t = now();
    return {
      ok: true,
      source: 'visible',
      chats: l.chats.map((c) => ({
        key: '', name: c.name, number: phoneTitle(c.name), group: c.is_group === true || c.sender === true, unread: Number(c.unread) || 0,
        at: Number.isFinite(c.age) ? t - c.age * 60000 : 0, me: c.out === true ? true : c.out === false || c.unread > 0 ? false : null,
        text: String(c.last || ''), since: c.out !== true && Number.isFinite(c.age) ? t - c.age * 60000 : 0, archived: false, muted: !!c.muted,
      })),
    };
  }

  // 返回 { ok: true, source: 'all' | 'visible', chats: [{ key, name, number, group, unread, at, me, text, since, archived, muted, recent? }] } | { ok: false, reason }
  // key 认对话用（只在这次读到的结果里有意义）；me：最后一条是不是自己发的，认不出是 null；since：客户从什么时候开始等
  async function chats(id, { fresh = false } = {}) {
    const acc = deps.findAcc(id);
    if (!acc) return { ok: false, reason: 'gone' };
    const lite = deps.isLite(acc);
    const wc = lite ? null : deps.webContents(id);
    if (!lite && !wc) return { ok: false, reason: 'loading' };
    const hit = cache.get(id);
    if (!fresh && hit && hit.wc === wc && now() - hit.at < CACHE_MS) return hit.promise;
    const promise = (lite ? readLite(id) : readWeb(id, wc)).catch(() => ({ ok: false, reason: 'error' }));
    const entry = { at: now(), wc, promise };
    cache.set(id, entry);
    setTimeout(() => { if (cache.get(id) === entry) cache.delete(id); }, CACHE_MS).unref?.(); // 聊天内容不在内存里多留
    return promise;
  }

  // chat 是 chats() 里的一项。返回 { ok: true, messages: [{ me, at, text, sender? }], more } | { ok: false, reason }
  // more：这个对话更早还有消息，但没读到（网页号要点开对话 WhatsApp 才会载入）
  async function messages(id, chat, limit) {
    const acc = deps.findAcc(id);
    if (!acc) return { ok: false, reason: 'gone' };
    const n = Math.max(1, Math.min(MAX_MESSAGES, Math.floor(Number(limit) || 30)));
    const fromOld = (r) => ({
      ok: true,
      more: r.messages.length >= n,
      messages: r.messages.map((m) => ({
        me: m.from_me === true, at: parseStamp(m.time), ...(m.sender ? { sender: m.sender } : {}),
        ...told(id, chat, { text: m.text, ...(m.media ? { media: m.media, mid: m.id, cap: m.text.replace(/^\[图片\]\s*/, '') } : {}) }),
      })),
    });
    if (deps.isLite(acc)) {
      const host = deps.lite();
      const r = host ? await Promise.resolve(host.history(id, chat.key, n)).catch(() => null) : null;
      return r && r.ok ? fromOld(r) : { ok: false, reason: (r && r.reason) || 'loading' };
    }
    const wc = deps.webContents(id);
    if (!wc) return { ok: false, reason: 'loading' };
    if (chat.key) {
      const r = await page(wc, { mode: 'messages', chat: chat.key, limit: n });
      if (r.ok) return { ...r, messages: r.messages.map((m) => told(id, chat, m)) };
      if (['notfound', 'no_login', 'timeout'].includes(r.reason)) return r;
    }
    // 内存读不到：只有正开着的那个对话读得到
    const at = await deps.openReader.locateChat(id, chat.number || chat.name);
    if (!at.ok) return { ok: false, reason: 'not_open' };
    const r = await deps.openReader.readMessages(id, { ref: at.ref, title: at.title, limit: Math.min(n, 50) });
    return r.ok ? { ...fromOld(r), more: true } : { ok: false, reason: 'not_open' };
  }

  // 在说过的话里找字（有一个词对上就算）。chats 是 chats() 读到的那一串。返回 { ok: true, chats 找了几个对话, read 几条消息, hits: [{ chat, m }] } | { ok: false, reason }
  async function search(id, chats, words) {
    const acc = deps.findAcc(id);
    if (!acc) return { ok: false, reason: 'gone' };
    const keys = words.map(fold);
    const has = (text) => { const t = fold(text); return keys.some((w) => t.includes(w)); };
    if (deps.isLite(acc)) {
      const hits = [];
      let read = 0;
      for (const chat of chats) {
        const r = await messages(id, chat, MAX_MESSAGES);
        if (!r.ok) continue;
        read += r.messages.length;
        for (const m of r.messages) if (has(m.text)) hits.push({ chat, m });
      }
      return { ok: true, chats: chats.length, read, hits };
    }
    const wc = deps.webContents(id);
    if (!wc) return { ok: false, reason: 'loading' };
    const r = await page(wc, { mode: 'search', words: keys, max: MAX_HITS });
    if (!r.ok) return r;
    const by = new Map(chats.map((c) => [c.key, c]));
    const seen = r.media.map((x) => ({ chat: by.get(x.key), m: x.m })).filter((x) => x.chat).map(({ chat, m }) => ({ chat, m: told(id, chat, m) })).filter((x) => has(x.m.text));
    return { ok: true, chats: r.chats, read: r.read, full: r.full, hits: [...r.hits.flatMap((x) => (by.has(x.key) ? [{ chat: by.get(x.key), m: told(id, by.get(x.key), x.m) }] : [])), ...seen] };
  }

  // WhatsApp 自己记着的、现在开着的对话 { key, number }。读不到或没开着返回 null（网页号用，见 ai-page.js）
  async function active(id) {
    const wc = deps.webContents(id);
    const r = wc ? await page(wc, { mode: 'active' }) : null;
    return r && r.ok && r.key ? { key: r.key, number: r.number } : null;
  }

  return { chats, messages, search, active, forget: (id) => cache.delete(id) };
}

module.exports = { createAiReader, pageCode, SKIP_TYPES, MAX_MESSAGES };
