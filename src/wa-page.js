// 读取 WhatsApp 页面状态用到的全部选择器都放在这里。WhatsApp 改版时只改这一个文件。
// MCP 第二层读取对话列表时也复用这里。
//
// 规则（经 shen 同意）：只在隔离环境（isolated world）里只读检查，不在页面自己的环境里运行脚本，
// 不修改页面。掉线检测不读聊天内容；MCP 第二层只在用户确认后读对话列表（预览默认不读）和当前打开对话的消息（read_messages）。
// 唯一的例外（shen 2026-10-30 选的）：设置里「译文显示在消息下面」时，paintTranslations 在客户消息的气泡里、原文下面
// 加一块译文（带 data-wasw-tr，只用 textContent），换成「右侧工作台」就全部拿掉。别的地方仍然只读。

const ISOLATED_WORLD = 1001; // 固定的隔离环境编号，和页面自己的脚本互不可见

const SELECTORS = {
  // 登录后才有的左侧对话列表
  loggedIn: ['#pane-side', '#side'],
  // 登录页：二维码容器或二维码画布
  needsQr: ['div[data-ref]', 'canvas[aria-label*="QR" i]', 'canvas[aria-label*="scan" i]'],
  // MCP 第二层：左侧对话列表
  chatPane: ['#pane-side'],
  chatRow: ['[role="row"]', '[role="listitem"]'],
  // 对话名称和最后一条消息预览都是带 title 的 span：第一个是名称，后面的是预览
  titled: 'span[title]',
  pinned: '[data-icon*="pinned" i]',
  muted: '[data-icon*="muted" i]',
  // 头像位置的默认群组图标。头像是照片时认不出群/个人
  groupIcon: '[data-icon*="default-group" i], [data-icon="group" i]',
  personIcon: '[data-icon*="default-user" i], [data-icon*="default-contact" i]',
  // 列表上方的搜索框和“全部 / 未读 / 群组”筛选
  searchBox: ['#side div[contenteditable="true"]', '#side input[type="text"]'],
  filterTab: '#side [role="tab"], #side [role="tablist"] button',
  // 悬浮翻译：当前打开的对话（右侧 #main）
  chatMain: '#main',
  // 对话下方写消息的输入框。新版（2026-10 起）的输入框带 data-testid，以防哪天不在 footer 里
  composeBox: ['#main footer [contenteditable="true"]', '#main [data-testid="conversation-compose-box-input"]'],
  // 顶栏的对话名字：名字那个 span 在前，下面一行（「在线」「正在输入…」「最后上线时间」「点击这里查看联系人信息」）在后。
  // 新版的名字 span 可能没有 title、下面那行却有，只找 span[title] 会读到下面那行，一会儿一变（shen 2026-11-02「一会会自动重新翻译一遍」），
  // 所以第一条按页面顺序取第一个带 title 或 dir="auto" 的 span（querySelector 一组选择器时按页面顺序返回）
  chatTitle: ['#main header span[title], #main header span[dir="auto"]', '#main header [title]'],
  // 每条消息的外层带 data-id（true_ 开头是自己发的，false_ 开头是收到的；新版（2026-10 起）只有 32 位十六进制的消息编号，没有前缀和号码）
  message: '[data-id]',
  // 消息正文：带 data-pre-plain-text 的 copyable-text 里的 selectable-text。
  // data-pre-plain-text 本身含时间和群发送人，不读它
  messageBody: ['.copyable-text[data-pre-plain-text]', '[data-pre-plain-text]'],
  messageText: ['span.selectable-text', '[data-testid*="selectable-text"]', 'span[dir]'],
  // 没有 true_/false_ 前缀时，用气泡的 class 认方向
  messageIn: '.message-in',
  messageOut: '.message-out',
  // 新版（2026-10 起）没有 .message-in/.message-out，气泡是 msg-container：没有正文的消息（语音）按它量位置、放译文
  bubble: '[data-testid="msg-container"]',
  // 认不出方向时再看：只有自己发的消息才带发送状态的勾（单勾、双勾、发送中的钟）
  messageTick: '[data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-icon="msg-time"], [data-icon="msg-check-light"], [data-icon="msg-dblcheck-light"], [data-icon="tail-out"]',
  // 引用的消息、链接预览是可点的块，跳过里面的文字
  // 软件自己加在气泡里的译文（data-wasw-tr，见 paintTranslations）也跳过，不当成消息文字
  messageSkip: '[role="button"], .quoted-mention, [data-wasw-tr]',
  // 语音气泡：播放按钮、语音图标或语音滑条（引用块里的不算）
  voiceMark: '[data-icon="audio-play"], [data-icon="audio-pause"], [data-icon*="ptt" i], [data-icon*="audio-download" i], [aria-label*="voice message" i], [aria-label*="语音"]',
};

// 返回 'logged_in' | 'needs_qr' | 'unknown'（页面还在加载或认不出来）
const CHECK_CODE = `(() => {
  const has = (list) => list.some((s) => document.querySelector(s));
  if (has(${JSON.stringify(SELECTORS.loggedIn)})) return 'logged_in';
  if (has(${JSON.stringify(SELECTORS.needsQr)})) return 'needs_qr';
  return 'unknown';
})()`;

async function loginState(wc) {
  if (wc.isDestroyed() || wc.isLoading()) return 'unknown';
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: CHECK_CODE }]);
    return ['logged_in', 'needs_qr'].includes(r) ? r : 'unknown';
  } catch {
    return 'unknown';
  }
}

// 页面上有没有画出东西：'shown' | 'empty' | 'unknown'（还在加载、页面没回话）。
// 开机时网络切换会掐断 WhatsApp 脚本的下载：页面外壳到了（did-finish-load 照样触发），但一个字、一个图都没有，
// 深色外观下是一整块 #121212。还在转圈、扫码页、对话列表都算画出来了。
const SHOWN_CODE = `(() => {
  const has = (list) => list.some((s) => document.querySelector(s));
  if (has(${JSON.stringify([...SELECTORS.loggedIn, ...SELECTORS.needsQr])})) return 'shown';
  const b = document.body;
  if (!b) return 'empty';
  if ((b.innerText || '').trim()) return 'shown';
  const seen = [...b.querySelectorAll('svg, canvas, img, video, progress')].some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  return seen ? 'shown' : 'empty';
})()`;

async function pageShown(wc, { timeout = 3000 } = {}) {
  if (wc.isDestroyed() || wc.isLoading()) return 'unknown';
  // 主框架的请求被掐断时页面停在空地址上，这时在页面里跑脚本会一直等不到回音
  if (!/^https:\/\/web\.whatsapp\.com\//.test(wc.getURL())) return 'empty';
  let timer;
  try {
    const r = await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: SHOWN_CODE }]),
      new Promise((resolve) => { timer = setTimeout(() => resolve('unknown'), timeout); }),
    ]);
    return ['shown', 'empty'].includes(r) ? r : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

// 读左侧对话列表里当前已经显示出来的对话。只用 querySelector 读文字和属性：
// 不点击、不滚动、不改 DOM、不触发任何事件。
// 返回 { ok: true, chats, filtered } 或 { ok: false, reason }。
const LIST_CODE = (opts) => `((S, opts) => {
  const pick = (list) => { for (const s of list) { const el = document.querySelector(s); if (el) return el; } return null; };
  const pane = pick(S.chatPane);
  if (!pane) return { ok: false, reason: 'no_list' };
  let rows = [];
  for (const s of S.chatRow) { rows = [...pane.querySelectorAll(s)]; if (rows.length) break; }
  if (!rows.length) {
    return { ok: false, reason: (pane.innerText || '').trim() ? 'unrecognized' : 'empty' };
  }
  const leafTexts = (row) => [...row.querySelectorAll('span, div')]
    .filter((el) => el.children.length === 0)
    .map((el) => (el.textContent || '').trim())
    .filter(Boolean);
  const TIME = /^(\\d{1,2}[:.]\\d{2}(\\s?[ap]\\.?m\\.?)?|[ap]m\\s?\\d{1,2}[:.]\\d{2}|(上午|下午|晚上|凌晨)\\s?\\d{1,2}[:.]\\d{2}|\\d{1,4}[\\/.-]\\d{1,2}[\\/.-]\\d{1,4}|\\d{1,2}月\\d{1,2}日|昨天|前天|今天|yesterday|today|(星期|周)[一二三四五六日天]|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
  // 对话列表里自己发的最后一条前面的勾：单勾、双勾、发送中的钟（老版 status-*，新版 msg-*）
  const TICK = /^(status|msg)-(dbl)?check(-light)?$|^(status|msg)-time$/i;
  // 列表上的时间 → 这条消息至少过了多少分钟（按页面自己的时区算）。只认今天的钟点、昨天、前天、星期几；更早的日期返回 null
  const WEEK = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6 };
  const ageOf = (t) => {
    const now = new Date();
    const sinceMidnight = now.getHours() * 60 + now.getMinutes();
    const v = String(t || '').trim().toLowerCase();
    let m = /^(上午|下午|晚上|凌晨)?\\s*(\\d{1,2})[:.](\\d{2})\\s*([ap])?\\.?m?\\.?$/.exec(v) || /^([ap])m\\s?(\\d{1,2})[:.](\\d{2})$/.exec(v);
    if (m) {
      let h; let mi; let pm; let am;
      if (m.length === 4) { h = Number(m[2]); mi = Number(m[3]); pm = m[1] === 'p'; am = m[1] === 'a'; } else { h = Number(m[2]); mi = Number(m[3]); pm = m[4] === 'p' || /下午|晚上/.test(m[1] || ''); am = m[4] === 'a' || /上午|凌晨/.test(m[1] || ''); }
      if (pm && h < 12) h += 12;
      if (am && h === 12) h = 0;
      if (h > 23 || mi > 59) return null;
      return Math.max(0, sinceMidnight - (h * 60 + mi));
    }
    if (v === 'yesterday' || v === '昨天') return sinceMidnight;
    if (v === '前天') return sinceMidnight + 1440;
    m = /^(?:星期|周)([一二三四五六日天])$/.exec(v);
    const dow = m ? WEEK[m[1]] : WEEK[v];
    if (dow === undefined) return null;
    const back = (now.getDay() - dow + 7) % 7 || 7;
    return sinceMidnight + (back - 1) * 1440;
  };
  const chats = [];
  let unrecognized = 0;
  const iconNames = new Set();
  for (const row of rows) {
    const titled = [...row.querySelectorAll(S.titled)].map((el) => el.getAttribute('title') || '').filter(Boolean);
    const name = titled[0];
    if (!name) { unrecognized += 1; continue; }
    const texts = leafTexts(row);
    const badge = [...row.querySelectorAll('[aria-label]')].find((el) => /^\\d{1,4}$/.test((el.textContent || '').trim()));
    const time = texts.find((t) => t !== name && t.length <= 16 && TIME.test(t)) || '';
    let isGroup = null;
    if (row.querySelector(S.groupIcon)) isGroup = true;
    else if (row.querySelector(S.personIcon)) isGroup = false;
    const chat = {
      name,
      unread: badge ? Number(badge.textContent.trim()) : 0,
      time,
      pinned: !!row.querySelector(S.pinned),
      muted: !!row.querySelector(S.muted),
      is_group: isGroup,
    };
    if (opts.reply) {
      // 待回复用：最后一条是不是自己发的（预览前面有发送状态的勾），和这条消息过了多少分钟（只算下限）
      const icons = [...row.querySelectorAll('[data-icon]')].map((el) => el.getAttribute('data-icon') || '');
      for (const n of icons) if (n && iconNames.size < 30) iconNames.add(n.slice(0, 40));
      chat.out = icons.some((n) => TICK.test(n));
      chat.age = ageOf(time);
      // 群里别人发的最后一条，预览前面有「发送人: 」（发送人和冒号是单独的一段；中文界面可能是全角「：」）。头像是照片的群只能这样认出来
      const prev = titled.slice(1).find((t) => t !== name) || '';
      chat.sender = texts.some((t) => t === ':' || t === '：' || (t.length > 1 && t.length <= 60 && /[:：]$/.test(t) && t !== name && prev.startsWith(t) && prev.length > t.length));
      // 预览文字（客户最后一句），待回复页的第二行用，只在本机
      chat.last = prev.slice(0, 120);
    }
    if (opts.includePreview) {
      const preview = titled.slice(1).find((t) => t !== name) || '';
      chat.preview = preview.length > 100 ? preview.slice(0, 100) + '…' : preview;
    }
    chats.push(chat);
  }
  if (!chats.length) return { ok: false, reason: 'unrecognized' };
  const search = pick(S.searchBox);
  const searching = !!(search && ((search.value || search.textContent || '').trim()));
  const tabs = [...document.querySelectorAll(S.filterTab)];
  const selected = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.getAttribute('aria-pressed') === 'true');
  const out = { ok: true, chats, filtered: searching || selected > 0, unrecognized, total: rows.length };
  // 待回复用：列表是不是在最上面（往下翻过时画出来的只是更早的对话）
  // 再看画出来的行里有没有第一行（list-item-0）：万一滚动的不是 #pane-side 本身，也认得出往下翻过
  if (opts.reply) {
    const nums = rows.map((r) => /^list-item-(\\d+)$/.exec(r.getAttribute('data-testid') || '')).filter(Boolean);
    out.atTop = (pane.scrollTop || 0) <= 4 && (!nums.length || nums.some((m) => m[1] === '0'));
    // 行里出现过的图标名（只有 WhatsApp 自己的图标名，没有聊天内容），写进日志，勾认不出时看得出 WhatsApp 改成了什么
    out.icons = [...iconNames];
  }
  return out;
})(${JSON.stringify(SELECTORS)}, ${JSON.stringify(opts)})`;

// reply：每个对话多带 out（最后一条是自己发的）、age（最后一条至少过了几分钟，认不出是 null）、sender（预览前面有群里的发送人）和 last（预览文字），
// 结果多带 atTop 和 icons，给「待回复」用
async function readChatList(wc, { includePreview = false, reply = false } = {}) {
  if (wc.isDestroyed() || wc.isLoading()) return { ok: false, reason: 'loading' };
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: LIST_CODE({ includePreview: !!includePreview, reply: !!reply }) }]);
    return r && typeof r === 'object' ? r : { ok: false, reason: 'unrecognized' };
  } catch {
    return { ok: false, reason: 'unrecognized' };
  }
}

// 从 data-pre-plain-text（形如 "[10:31, 2026/10/24] 名字: "）里只取出时间，名字不出隔离环境。
// 在账号页面自己的时区里转成绝对时间；主进程的系统时区不能用来解释页面时间。
// ambig = 日 / 月顺序拿不准，altAt 是另一种解释；认不出返回 null。
// 这个函数会被原样放进页面的隔离环境里运行（见 READ_CHAT_CODE），所以不能用外面的变量。
function parsePre(raw) {
  const m = /^\[([^\]]{3,60})\]/.exec(String(raw || ''));
  if (!m) return null;
  const inner = m[1];
  const tm = /(上午|下午|凌晨|早上|中午|晚上)?\s*(\d{1,2})[:.](\d{2})(?:[:.]\d{2})?\s*(AM|PM|am|pm|a\.\s?m\.|p\.\s?m\.)?/.exec(inner);
  const cn = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(inner);
  const dm = cn ? [cn[0], cn[1], cn[2], cn[3]] : /(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})/.exec(inner);
  if (!tm || !dm) return null;
  let h = Number(tm[2]);
  const mi = Number(tm[3]);
  const pm = (tm[4] && /p/i.test(tm[4])) || (tm[1] && /下午|晚上/.test(tm[1]));
  const am = (tm[4] && /a/i.test(tm[4])) || (tm[1] && /上午|凌晨|早上/.test(tm[1]));
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  const a = Number(dm[1]);
  const b = Number(dm[2]);
  const c = Number(dm[3]);
  let y;
  let mo;
  let d;
  let ambig = false;
  if (dm[1].length === 4) { y = a; mo = b; d = c; } else if (dm[3].length === 2 || dm[3].length === 4) {
    y = c < 100 ? 2000 + c : c;
    if (a > 12) { d = a; mo = b; } else if (b > 12) { mo = a; d = b; } else { d = a; mo = b; ambig = a !== b; }
  } else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const make = (month, day) => {
    const v = new Date(y, month - 1, day, h, mi);
    // 拒绝不存在的日期和夏令时跳过的本地时间，不让 Date 自动进位。
    return v.getFullYear() === y && v.getMonth() === month - 1 && v.getDate() === day
      && v.getHours() === h && v.getMinutes() === mi ? v.getTime() : null;
  };
  const at = make(mo, d);
  const altAt = ambig ? make(d, mo) : null;
  if (at === null && altAt === null) return null;
  return { y, mo, d, h, mi, ambig, at, altAt };
}

// 悬浮翻译和 CRM 同步：只读当前打开的对话的最后 20 条消息。
// 只用 querySelector / getAttribute / textContent（不用 innerText，不触发排版），不滚动、不聚焦、不改页面。
// 不读群里的发送人、引用的消息和链接预览；时间只在隔离环境里解析成数字（t），发送人名字不带出来。每条最多 4000 字，总共最多 20000 字。
// MCP 的 read_messages 和 CRM 采集可以多读一些（最多 50 条，总共最多 40000 字），见 readOpenChat 的 max
const MAX_MSGS = 20;
const MAX_MSGS_LIMIT = 50;
// 译文显示在消息下面时另外带回「屏幕上看得到的消息」（vis，上下各多算一屏）：往上翻到更早的记录时，
// 存过的译文、「翻译」按钮也放得上（最后 20 条那份照旧给翻译栏用）。最多 50 条，总共最多 40000 字
const MAX_VIS = 50;
// Shared read-only identity snapshot. Mixed/transitional DOMs fail closed.
function chatIdentity(main) {
  if (!main) return '';
  const ids = new Set();
  for (const el of main.querySelectorAll('[data-id]')) {
    if (el.parentElement?.closest('[data-id]')) continue;
    const id = /^(?:true|false)_([^_]+@(?:c\.us|s\.whatsapp\.net|g\.us|lid))_/.exec(el.getAttribute('data-id') || '');
    if (id) ids.add(id[1]);
  }
  return ids.size === 1 ? [...ids][0] : '';
}
const readChatCode = (max = MAX_MSGS, vis = false) => `(() => {
  const parsePre = ${parsePre.toString()};
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, title: SELECTORS.chatTitle, msg: SELECTORS.message, body: SELECTORS.messageBody, text: SELECTORS.messageText, skip: SELECTORS.messageSkip, mIn: SELECTORS.messageIn, mOut: SELECTORS.messageOut, bubble: SELECTORS.bubble, tick: SELECTORS.messageTick, voice: SELECTORS.voiceMark, loggedIn: SELECTORS.loggedIn, qr: SELECTORS.needsQr })};
  const first = (root, list) => { for (const s of list) { const el = root.querySelector(s); if (el) return el; } return null; };
  const main = document.querySelector(S.main);
  const chat = (${chatIdentity.toString()})(main);
  // 没打开对话：还停在二维码页（没登录）时单独说，翻译页提示“扫码登录后可用”
  if (!main) return { ok: false, why: !first(document, S.loggedIn) && first(document, S.qr) ? 'qr' : 'nochat' };
  const t = first(main, S.title);
  const title = t ? String(t.getAttribute('title') || t.textContent || '').trim().slice(0, 100) : '';
  // 能读就读：方向先看编号前缀 true_/false_，再看气泡 class，都认不出就当成收到的
  const dirOf = (n, id) => {
    if (/^(true|false)_/.test(id)) return id.startsWith('true_');
    if (n.matches(S.mOut) || n.querySelector(S.mOut) || n.closest(S.mOut)) return true;
    if (n.matches(S.mIn) || n.querySelector(S.mIn) || n.closest(S.mIn)) return false;
    // 都没有：这一行里有发送状态的勾（不算引用块里的）就是自己发的
    const row = n.closest('[role="row"]') || n;
    for (const x of row.querySelectorAll(S.tick)) if (!x.closest(S.skip)) return true;
    return null;
  };
  // 正文：先找文字 span；找不到就拿正文块的文字（复制一份再去掉引用/链接预览，不碰页面）
  const textOf = (n) => {
    const body = first(n, S.body) || (n.matches('[data-pre-plain-text]') ? n : null);
    const t = body ? parsePre(body.getAttribute('data-pre-plain-text')) : null;
    const root = body || n;
    for (const sel of S.text) {
      for (const sp of root.querySelectorAll(sel)) {
        if (sp.closest(S.skip)) continue;
        const v = String(sp.textContent || '');
        if (v.trim()) return { text: v, t, pre: body ? body.getAttribute('data-pre-plain-text') || '' : '' };
      }
    }
    let text = '';
    if (body) {
      const c = body.cloneNode(true);
      for (const x of c.querySelectorAll(S.skip)) x.remove();
      text = String(c.textContent || '').trim();
    }
    return { text, t, pre: body ? body.getAttribute('data-pre-plain-text') || '' : '' };
  };
  const hash = (str) => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return h.toString(36); };
  const chatPart = 'chat:' + title.replace(/_/g, ' ');
  // 发送人名字（data-pre-plain-text 里冒号前那段）只在这里用来认方向，不带出隔离环境
  const norm = (v) => String(v || '').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const nameOf = (n) => {
    const b = first(n, S.body) || (n.matches('[data-pre-plain-text]') ? n : null);
    const m = b ? /^\\[[^\\]]*\\]\\s*(.*?):\\s*$/.exec(b.getAttribute('data-pre-plain-text') || '') : null;
    return m ? norm(m[1]) : '';
  };
  // 气泡靠右就是自己发的（从右到左的界面反过来）。只读位置，不改页面；读不出位置（不可见、没有样式）就返回 null
  const rtl = (document.documentElement.getAttribute('dir') || document.body.getAttribute('dir') || '') === 'rtl';
  const mr = main.getBoundingClientRect();
  const sideOf = (n) => {
    if (mr.width < 200) return null;
    const r = (first(n, S.body) || n.querySelector(S.bubble) || n).getBoundingClientRect();
    if (!r.width || r.width > mr.width - 48) return null;
    const left = r.left - mr.left;
    const right = mr.right - r.right;
    if (Math.abs(left - right) < 24) return null;
    return (left > right) !== rtl;
  };
  // 认不出方向的消息再看两样：气泡在哪一边；发送人名字和认得出的消息、对话标题对不对得上
  const resolve = (list) => {
    for (const e of list) if (e.out === null) e.out = sideOf(e.n);
    const dir = new Map();
    for (const e of list) {
      e.name = nameOf(e.n);
      if (!e.name || e.out === null) continue;
      dir.set(e.name, dir.has(e.name) && dir.get(e.name) !== e.out ? 'mixed' : e.out);
    }
    const tn = norm(title);
    // 有人的名字就是对话标题、而且是收到的：这是私聊，别的名字只能是自己
    const oneToOne = !!tn && (dir.get(tn) === false || (!dir.has(tn) && list.some((e) => e.name === tn)));
    for (const e of list) {
      if (e.out !== null || !e.name) continue;
      const d = dir.get(e.name);
      if (d === true || d === false) e.out = d;
      else if (e.name === tn) e.out = false;
      else if (oneToOne) e.out = true;
    }
  };
  const top = [];
  // 第一遍：带 data-id 的消息
  const all = main.querySelectorAll(S.msg);
  for (const n of all) {
    const id = n.getAttribute('data-id') || '';
    if (!id) continue;
    if (n.parentElement && n.parentElement.closest(S.msg)) continue; // 嵌在别的消息里（引用）
    const out = dirOf(n, id);
    // 既认不出方向也没有正文、也没有气泡，多半不是消息。新版没有 .message-in/.message-out，语音这类没有正文的只能靠气泡（msg-container）认，方向后面按位置定
    if (out === null && !n.querySelector('[data-pre-plain-text]') && !n.querySelector(S.bubble)) continue;
    top.push({ n, rawId: id, out });
  }
  resolve(top);
  for (const e of top) {
    if (e.out === null) { e.out = false; e.guess = true; } // 实在认不出：当成收到的，客户的消息不能漏
    // 新格式编号没有 true_/false_ 前缀：补成同样的形状，悬浮窗靠中间那段认出换了对话
    e.id = /^(true|false)_/.test(e.rawId) ? e.rawId : (e.out ? 'true_' : 'false_') + chatPart + '_' + e.rawId;
  }
  // 第二遍：没有 data-id 时，按正文块或气泡读，编号用内容算出来（同样的话出现几次就加序号）
  if (!top.length) {
    for (const n of main.querySelectorAll('[data-pre-plain-text], ' + S.mIn + ', ' + S.mOut)) {
      if (n.parentElement && n.parentElement.closest('[data-pre-plain-text], ' + S.mIn + ', ' + S.mOut)) continue;
      top.push({ n, out: dirOf(n, '') });
    }
    resolve(top);
    const seen = new Map();
    for (const e of top) {
      const out = e.out === true;
      if (e.out === null) e.guess = true;
      const { text, pre } = textOf(e.n);
      const key = (out ? 'o' : 'i') + pre + '|' + text;
      const k = (seen.get(key) || 0) + 1;
      seen.set(key, k);
      e.out = out;
      e.id = (out ? 'true_' : 'false_') + chatPart + '_h' + hash(key) + '.' + k;
    }
  }
  // 像不像群：编号是群的，或者认得出是收到的消息里有两个以上不同的发送人名字（新版编号里没有对话编号时用）
  const senders = new Set(top.filter((e) => e.out === false && !e.guess && e.name).map((e) => e.name));
  const group = /@g\.us$/.test(chat) || senders.size > 1;
  // 能不能断定是和标题那个人的单聊：收到的消息只有标题这个人发的（或者还没有收到的）。
  // 有一个发送人不是标题，就可能是群（群里只有一个人说过话），不能按标题去找联系人的号码；
  // 有认不准收发的消息（guess）也不算，那些消息里可能就有群里别人发的
  const oneToOne = !group && !top.some((e) => e.out === false && e.guess) && (senders.size === 0 || (senders.size === 1 && senders.has(norm(title))));
  // 一条都没有：没有标题也没有消息行，多半是没点开对话（右边是空白页）；有标题就是空对话
  if (!top.length) {
    const rows = main.querySelectorAll('[role="row"]').length;
    if (!t && !rows) return { ok: false, why: 'nochat' };
    if (!rows) return { ok: true, title, chat, msgs: [] };
    return { ok: false, why: 'nomatch', title }; // 标题照样带回去：换到读不出的对话时，翻译页至少跟着换（见 floatcore.js 的 readFailed）
  }
  // 一条消息带出去的样子；超出字数限制返回 null
  const pack = (e, room) => {
    const { n, id: rawId, rawId: domId, out } = e;
    const id = rawId.slice(0, 300);
    // 页面上真正的 data-id（新格式没有 true_/false_ 前缀时和 id 不一样）：在消息下面显示译文时按它找气泡
    const raw = domId && domId !== rawId ? { raw: domId.slice(0, 300) } : {};
    const r = textOf(n);
    const text = r.text.slice(0, 4000);
    if (text.length > room) return null;
    // 客户发来的语音：有语音标记、没有正文（群里气泡顶上的发送人名字不算正文），带 voice（时长认不准，给 0，以 WhatsApp 存的为准）。
    // 下载要用页面上的编号：带 true_/false_ 的整条，或者新版只有消息自己的编号（一串十六进制，web-voice.js 按它在存储里找）；按内容算的编号不算
    const outside = (sel) => [...n.querySelectorAll(sel)].some((x) => !x.closest(S.skip));
    const voice = !out && /^((true|false)_|[0-9A-Fa-f]{16,}$)/.test(domId || '') && outside(S.voice) && !outside('span.selectable-text, .copyable-text');
    return voice ? { id, out, text: '', t: r.t, voice: 0, ...raw } : { id, out, text, t: r.t, ...raw };
  };
  const msgs = [];
  let size = 0;
  // 从最新的往前取，字数超了就丢掉更早的（要翻的是新消息）
  for (const e of top.slice(-${max}).reverse()) {
    const m = pack(e, ${max > MAX_MSGS ? 40000 : 20000} - size);
    if (!m) break;
    size += m.text.length;
    msgs.push(m);
  }
  msgs.reverse();
  // 是不是停在最下面：往上翻聊天记录时 WhatsApp 会把最下面的新消息从页面上拿掉，这时读到的最后几条不是最新的。
  // 找最后一条消息外面能滚动的那层，离底部还远就是 false；找不到（没排版、页面改版）是 null。只读位置，不滚动
  let bottom = null;
  let scroller = null;
  const last = top[top.length - 1].n;
  for (let sc = last.parentElement; sc && sc !== main; sc = sc.parentElement) {
    if (sc.scrollHeight <= sc.clientHeight + 4) continue;
    const cs = getComputedStyle(sc);
    if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') continue;
    const dist = cs.flexDirection === 'column-reverse' ? Math.abs(sc.scrollTop) : sc.scrollHeight - sc.clientHeight - sc.scrollTop;
    const gap = last.getBoundingClientRect().bottom - sc.getBoundingClientRect().bottom;
    bottom = dist <= 120 && gap <= 120;
    scroller = sc;
    break;
  }${vis ? `
  // 屏幕上看得到的消息（上下各多算一屏，滚一下也已经放好；自己发的也带上，翻旧消息时当上下文）：只读位置，不滚动
  const vis = [];
  const box = (scroller || main).getBoundingClientRect();
  const lo = box.top - box.height;
  const hi = box.bottom + box.height;
  const mid = (box.top + box.bottom) / 2;
  const near = [];
  for (const e of top) {
    if (!/^(true|false)_/.test(e.id)) continue;
    const r = e.n.getBoundingClientRect();
    if (!r.height || r.bottom < lo || r.top > hi) continue;
    near.push({ e, d: Math.abs((r.top + r.bottom) / 2 - mid) });
  }
  // 太多时留离屏幕中间近的，再按页面上的顺序排回去
  const keep = new Set(near.sort((a, b) => a.d - b.d).slice(0, ${MAX_VIS}).map((x) => x.e));
  let vsize = 0;
  for (const e of top) {
    if (!keep.has(e)) continue;
    const m = pack(e, 40000 - vsize);
    if (!m) continue;
    vsize += m.text.length;
    vis.push(m);
  }
  return { ok: true, title, chat, group, oneToOne, msgs, bottom, vis };` : `
  return { ok: true, title, chat, group, oneToOne, msgs, bottom };`}
})()`;
const READ_CHAT_CODE = readChatCode(MAX_MSGS);
const READ_CHAT_VIS_CODE = readChatCode(MAX_MSGS, true);
const READ_CHAT_MAX_CODE = readChatCode(MAX_MSGS_LIMIT);

const cleanTime = (t) => {
  if (!t || typeof t !== 'object') return null;
  const n = (k, lo, hi) => (Number.isInteger(t[k]) && t[k] >= lo && t[k] <= hi ? t[k] : NaN);
  const v = { y: n('y', 2000, 2100), mo: n('mo', 1, 12), d: n('d', 1, 31), h: n('h', 0, 23), mi: n('mi', 0, 59) };
  if (Object.values(v).some(Number.isNaN)) return null;
  const stamp = (n) => Number.isSafeInteger(n) && n >= Date.UTC(1999, 0, 1) && n < Date.UTC(2102, 0, 1) ? n : null;
  const at = stamp(t.at);
  const altAt = t.ambig === true ? stamp(t.altAt) : null;
  if (at === null && altAt === null) return null;
  return { ...v, ambig: t.ambig === true, at, altAt };
};

const cleanMsgs = (list, n) => (Array.isArray(list) ? list : []).filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string').slice(-n)
  .map((m) => ({ id: m.id.slice(0, 300), out: m.out === true, text: m.text.slice(0, 4000), t: cleanTime(m.t), ...(m.voice === 0 && m.out !== true ? { voice: 0 } : {}),
    ...(typeof m.raw === 'string' && m.raw ? { raw: m.raw.slice(0, 300) } : {}) }));

// max：最多读几条（默认 20，最多 50；CRM 采集读 50 条）。只读页面上已经显示出来的消息，不滚动。
// vis：另外带回屏幕上看得到的消息（只在默认的 20 条时有，译文显示在消息下面用）
async function readOpenChat(wc, { max = MAX_MSGS, vis = false } = {}) {
  if (wc.isDestroyed() || wc.isLoading()) return { ok: false, why: 'loading' };
  const n = Number.isInteger(max) ? Math.min(Math.max(max, 1), MAX_MSGS_LIMIT) : MAX_MSGS;
  const withVis = vis === true && n === MAX_MSGS;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: withVis ? READ_CHAT_VIS_CODE : n === MAX_MSGS ? READ_CHAT_CODE : n === MAX_MSGS_LIMIT ? READ_CHAT_MAX_CODE : readChatCode(n) }]);
    if (!r || typeof r !== 'object' || !r.ok || !Array.isArray(r.msgs)) {
      const title = r && typeof r.title === 'string' ? r.title.slice(0, 100) : '';
      return { ok: false, why: (r && r.why) || 'bad', ...(title ? { title } : {}) };
    }
    const msgs = cleanMsgs(r.msgs, n);
    return { ok: true, title: typeof r.title === 'string' ? r.title.slice(0, 100) : '', chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '', group: r.group === true, oneToOne: r.oneToOne === true, msgs, bottom: typeof r.bottom === 'boolean' ? r.bottom : null,
      ...(withVis ? { vis: cleanMsgs(r.vis, MAX_VIS) } : {}) };
  } catch {
    return { ok: false, why: 'error' };
  }
}

// 等当前对话有变化（新消息、改了的消息、换了对话）：隔离环境里用 MutationObserver 只看着 #main，不改页面。
// 有变化后再等 40 毫秒（一条消息常分几次加进页面），没变化最多等 ms 毫秒。返回 true = 有变化。
// 看着的东西存在隔离环境里，每次等都接着用；两次等之间的变化也算（seq 记着）
const WAIT_CHAT_CODE = (ms) => `(() => {
  const SEL = ${JSON.stringify(SELECTORS.chatMain)};
  let w = window.__wsChatWatch;
  if (!w) {
    w = window.__wsChatWatch = { seq: 0, seen: 0, main: null, waiters: [], t: 0 };
    const fire = () => {
      w.t = 0;
      const list = w.waiters.splice(0);
      for (const f of list) f(true);
    };
    w.hit = () => { w.seq += 1; if (!w.t && w.waiters.length) w.t = setTimeout(fire, 40); };
    // 输入框（footer）和顶部（header，“正在输入…”“在线”）的变化不算：打字时不跟着一直读
    const outside = (n) => { const el = n && (n.nodeType === 1 ? n : n.parentElement); return !el || !el.closest('header, footer'); };
    // 软件自己加的译文（data-wasw-tr）增删、改字也不算，不然每放一次译文就又读一次
    const isTr = (n) => n.nodeType === 1 && n.hasAttribute('data-wasw-tr');
    const ours = (r) => {
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (el && el.closest('[data-wasw-tr]')) return true;
      const nodes = [...r.addedNodes, ...r.removedNodes];
      return nodes.length > 0 && nodes.every(isTr);
    };
    w.inner = new MutationObserver((recs) => { if (recs.some((r) => outside(r.target) && !ours(r))) w.hit(); });
    // #main 换了（切对话、关掉对话）：看它的父元素有没有增删子元素
    w.outer = new MutationObserver(() => { if (document.querySelector(SEL) !== w.main) { w.bind(); w.hit(); } });
    // 滚动聊天记录（往上翻时译文要跟着放到看得到的消息上）：停下 200 毫秒后算一次变化
    w.onScroll = () => { clearTimeout(w.st); w.st = setTimeout(w.hit, 200); };
    w.bind = () => {
      w.inner.disconnect();
      w.outer.disconnect();
      if (w.main) w.main.removeEventListener('scroll', w.onScroll, true);
      w.main = document.querySelector(SEL);
      if (!w.main) return;
      w.main.addEventListener('scroll', w.onScroll, { capture: true, passive: true });
      w.inner.observe(w.main, { childList: true, subtree: true, characterData: true });
      if (w.main.parentElement) w.outer.observe(w.main.parentElement, { childList: true });
    };
  }
  if (document.querySelector(SEL) !== w.main) { w.bind(); w.seq += 1; }
  if (w.seq !== w.seen) { w.seen = w.seq; return true; }
  return new Promise((done) => {
    const f = (v) => { clearTimeout(timer); w.seen = w.seq; done(v); };
    const timer = setTimeout(() => { const i = w.waiters.indexOf(f); if (i >= 0) w.waiters.splice(i, 1); w.seen = w.seq; done(false); }, ${Math.max(0, Math.floor(ms))});
    w.waiters.push(f);
  });
})()`;

// 不用再等了（面板关了）：停止看着，下次等时再接上
const STOP_WATCH_CODE = `(() => { const w = window.__wsChatWatch; if (w) { w.inner.disconnect(); w.outer.disconnect(); if (w.main) w.main.removeEventListener('scroll', w.onScroll, true); clearTimeout(w.st); w.main = null; } return 1; })()`;
async function stopChatWatch(wc) {
  if (!wc || wc.isDestroyed()) return;
  try { await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: STOP_WATCH_CODE }]); } catch {}
}

async function waitChatChange(wc, ms = 2000) {
  if (wc.isDestroyed() || wc.isLoading()) return false;
  let timer;
  try {
    // 页面在后台时计时器会被放慢：主进程这边也计时，最多多等 500 毫秒
    return await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: WAIT_CHAT_CODE(ms) }]).then((v) => v === true),
      new Promise((res) => { timer = setTimeout(() => res(false), ms + 500); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 设置里选了「译文显示在消息下面」：在当前打开的对话里，客户消息的气泡里、原文下面放一块译文（shen 2026-10-30）。
// 这是唯一改页面的地方：只加带 data-wasw-tr 的块，文字一律 textContent；同一块内容没变就不动，不在的、不要的拿掉。
// list：[{ id: 页面上的 data-id, h: 消息 hash, k: done | busy | error | manual, t: 文字, b: 按钮上的字, o: 1 = 这条的编辑小窗开着 }]，空数组 = 全部拿掉。
// look：{ light, dark } 两套颜色（主进程按 Radix 色阶给）：WhatsApp 是浅色主题用 light，深色主题用 dark，跟着原文的字色选（见 PAINT_CODE 里的 tone）。块里的按钮（翻译、重试）点了先记在隔离环境里，叫醒读页面那边，下一次放译文时带回去（返回点过的 hash）。
// 译文（done）末尾有一个小铅笔：点了同样先记下 { h, rect: 译文块的位置, top: 气泡上沿 }，下一次放译文时带回去，主进程弹编辑小窗。
// 返回 { clicks: [hash], edit: { h, rect, top } | null }
// 原来停在最下面的，放完还停在最下面（气泡变高了不让最新的消息被挤到下面看不见）
// 选区里的文字（读选区的 SELECTION_CODE 和放译文时挂的复制监听共用）：只取消息正文（selectable-text）和软件加的译文块（data-wasw-tr）里被选中的部分，
// 译文块里的按钮（铅笔、翻译、重试）和末尾的空白（data-wasw-pad）不算；正文和译文、两条消息之间换行。
// emoji 是带 alt 的 img，有的换行是 br：都要算进去。pre = true：选到不止一条消息时，每条前面加上 WhatsApp 自己复制时加的「[时间] 发送人: 」（data-pre-plain-text）。
// 返回 { text, src: 只有正文的那部分（点「翻译」时只翻原文）, body: 选到了正文, tr: 选到了译文 }
const SEL_TEXT_FN = `function wsSelText(r, pre) {
  const BODY = 'span.selectable-text, [data-testid*="selectable-text"]';
  const BODY_FALLBACK = '[data-pre-plain-text] span[dir]';
  let rootNode = r.commonAncestorContainer;
  if (rootNode.nodeType !== 1) rootNode = rootNode.parentElement;
  const out = { text: '', src: '', body: false, tr: false };
  if (!rootNode) return out;
  const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const chunks = [];
  let last = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 1 && n.tagName !== 'IMG' && n.tagName !== 'BR') continue;
    if (!r.intersectsNode(n)) continue;
    const el = n.nodeType === 1 ? n : n.parentElement;
    if (!el) continue;
    const tr = el.closest('[data-wasw-tr]');
    if (tr && el.closest('button, [data-wasw-pad]')) continue;
    if (!tr && el.closest('[role="button"], .quoted-mention')) continue;
    const unit = tr || el.closest(BODY) || el.closest(BODY_FALLBACK);
    if (!unit) continue;
    let t;
    if (n.tagName === 'IMG') t = n.getAttribute('alt') || '';
    else if (n.tagName === 'BR') t = '\\n';
    else {
      t = n.data;
      const from = n === r.startContainer ? r.startOffset : 0;
      const to = n === r.endContainer ? r.endOffset : t.length;
      t = t.slice(from, to);
    }
    if (!t) continue;
    if (tr) out.tr = true; else out.body = true;
    if (!last || last.unit !== unit) { last = { unit, tr: !!tr, msg: unit.closest('[data-id]'), parts: [] }; chunks.push(last); }
    last.parts.push(t);
  }
  const msgs = new Set(chunks.map((c) => c.msg));
  const lines = [];
  let prev;
  for (const c of chunks) {
    let head = '';
    if (pre && msgs.size > 1 && c.msg && c.msg !== prev) {
      const p = c.msg.querySelector('[data-pre-plain-text]');
      head = (p && p.getAttribute('data-pre-plain-text')) || '';
    }
    prev = c.msg;
    lines.push({ t: head + c.parts.join('').trim(), tr: c.tr });
  }
  out.text = lines.map((x) => x.t).filter(Boolean).join('\\n').trim();
  out.src = lines.filter((x) => !x.tr).map((x) => x.t).filter(Boolean).join('\\n').trim();
  return out;
}`;

const TR_SPACER = 64; // 译文末尾留出 WhatsApp 右下角时间的位置（px）
// 样式放在页面 head 里的一个 <style data-wasw-style>（全部拿掉时一起拿掉）。字号、圆角用软件的变量名，值由主进程从 fonts.css、tokens.css 读出来给。
// 颜色有浅、深两套（PAINT_CODE 里按 WhatsApp 原文的字色选一套，只换这一段样式文字）：深色那套是 Radix 的深色色阶，只给这一块用，软件自己的界面不做深色
const TR_CSS = (K) => [
  `[data-wasw-tr] { --hair: 1px; --fs-s: ${K.fsS}; --fs-m: ${K.fsM}; --r-s: ${K.rS}; display: block; margin-top: 6px; padding-top: 6px; border-top: var(--hair) solid ${K.line}; color: ${K.text}; font-size: var(--fs-m); font-weight: 400; line-height: 1.55; text-align: start; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }`,
  '@media (min-resolution: 2dppx) { [data-wasw-tr] { --hair: .5px; } }',
  `[data-wasw-tr] [data-wasw-bad] { color: ${K.bad}; }`,
  `[data-wasw-tr] button { font-family: inherit; font-size: var(--fs-s); line-height: 16px; padding: 2px 8px; margin: 0; border: 0; border-radius: var(--r-s); cursor: pointer; vertical-align: baseline; white-space: nowrap; background: ${K.btn}; color: ${K.strong}; }`,
  `[data-wasw-tr] button:hover { background: ${K.btnHover}; }`,
  `[data-wasw-tr] button:focus-visible { outline: 2px solid ${K.focus}; }`,
  '[data-wasw-tr] button:disabled { cursor: default; }',
  // 译文末尾的小铅笔（点了弹编辑小窗）：平时藏着但占着位置（译文不跳），鼠标移到这条消息上、键盘移到它上面、它的小窗开着时显示。颜色只用 look 里的
  `[data-wasw-tr] button[data-wasw-edit] { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin: 0 0 0 4px; padding: 0; vertical-align: -5px; background: transparent; color: ${K.text}; visibility: hidden; }`,
  `[data-wasw-tr] button[data-wasw-edit]:hover { background: ${K.btnHover}; color: ${K.strong}; }`,
  '[data-id]:hover [data-wasw-tr] button[data-wasw-edit], [data-wasw-tr] button[data-wasw-edit]:focus-visible, [data-wasw-tr] button[data-wasw-edit][aria-expanded="true"] { visibility: visible; }',
  '[data-wasw-tr] button[data-wasw-edit] svg { display: block; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }',
  `[data-wasw-tr] [data-wasw-pad] { display: inline-block; width: ${TR_SPACER}px; height: 1px; }`,
].join('\n');
const PAINT_CODE = (list, look) => `(() => {
  const L = ${JSON.stringify(list)};
  const CSS_BY_TONE = ${JSON.stringify({ light: TR_CSS((look && look.light) || {}), dark: TR_CSS((look && look.dark) || {}) })};
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, body: SELECTORS.messageBody, skip: SELECTORS.messageSkip, mIn: SELECTORS.messageIn, bubble: SELECTORS.bubble, voice: SELECTORS.voiceMark })};
  // 收到的消息的气泡：旧版是 .message-in，新版是 msg-container；都没有就是整条消息
  const bubOf = (msg) => (msg.matches(S.mIn) ? msg : msg.querySelector(S.mIn) || msg.querySelector(S.bubble) || msg);
  const w = window.__wsTr || (window.__wsTr = { clicks: [] });
  // Ctrl+C / Cmd+C：选区里有译文时文字由这里给（WhatsApp 自己的复制只认原文，只选译文时剪贴板是空的）。
  // 在 window 的捕获阶段最先拿到，写好剪贴板就不再往下传；选区里没有译文的照旧交给 WhatsApp
  if (!w.copyOn) {
    w.copyOn = true;
    const selText = ${SEL_TEXT_FN};
    window.addEventListener('copy', (ev) => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !ev.clipboardData) return;
      const r = sel.getRangeAt(0);
      const main = document.querySelector(S.main);
      const box = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
      if (!main || !box || !main.contains(box) || box.closest('footer') || box.isContentEditable) return;
      const v = selText(r, true);
      if (!v.tr || !v.text) return;
      // 先清掉别的格式：比我们早挂的处理（比如 WhatsApp 自己的）可能已经写了 text/html，粘到富文本里会用它
      ev.clipboardData.clearData();
      ev.clipboardData.setData('text/plain', v.text);
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }, true);
  }
  const clicks = w.clicks.splice(0, 50);
  const edit = w.edit || null;
  w.edit = null;
  const main = document.querySelector(S.main);
  const mine = [...document.querySelectorAll('[data-wasw-tr]')];
  const want = new Map();
  if (main) for (const e of L) if (e && typeof e.id === 'string' && e.id) want.set(e.id, e);
  // WhatsApp 现在是不是深色主题：看前几条（最多 5 条）要放译文的消息，正文的字色亮就是深色（WhatsApp 让字和气泡底色反差够大：深色主题浅字，浅色主题深字），按多数定；
  // 只认有正文块的（撤回、系统提示这类的灰字不算）。一条正文都没有时看第一条的气泡；一样多或都读不到时沿用上一次的。换主题后下一次放译文（约 2 秒）就换过来
  const luma = (c) => {
    if (!/^rgb/.test(c)) return null;
    const n = (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    if (n.length < 3 || n.some((v) => !(v >= 0))) return null;
    const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(n[0]) + 0.7152 * f(n[1]) + 0.0722 * f(n[2]);
  };
  let tone = w.tone || 'light';
  let darkN = 0;
  let lightN = 0;
  let firstBubble = null;
  if (main) for (const e of want.values()) {
    if (darkN + lightN >= 5) break;
    const msg = main.querySelector('[data-id="' + CSS.escape(e.id) + '"]');
    if (!msg) continue;
    let el = null;
    for (const sel of S.body) { for (const b of msg.querySelectorAll(sel)) if (!b.closest(S.skip) && !b.closest('[data-wasw-tr]')) { el = b; break; } if (el) break; }
    if (!el) { if (!firstBubble) firstBubble = bubOf(msg); continue; }
    const l = luma(getComputedStyle(el).color);
    if (l === null) continue;
    if (l > 0.4) darkN += 1; else lightN += 1;
  }
  if (!darkN && !lightN && firstBubble) { const l = luma(getComputedStyle(firstBubble).color); if (l !== null) (l > 0.4 ? darkN += 1 : lightN += 1); }
  if (darkN !== lightN) tone = darkN > lightN ? 'dark' : 'light';
  w.tone = tone;
  const CSS_TEXT = CSS_BY_TONE[tone];
  let style = document.querySelector('style[data-wasw-style]');
  if (!want.size && !L.length) { if (style) style.remove(); }
  else if (!style || style.textContent !== CSS_TEXT) {
    if (!style) { style = document.createElement('style'); style.setAttribute('data-wasw-style', ''); }
    style.textContent = CSS_TEXT;
    if (!style.parentElement) (document.head || document.documentElement).appendChild(style);
  }
  // 找最后一条消息外面能滚动的那层，记下离底部多远（和读消息时的算法一样）
  let sc = null;
  let bottom = false;
  const msgs = main ? main.querySelectorAll('[data-id]') : [];
  const last = msgs.length ? msgs[msgs.length - 1] : null;
  for (let el = last && last.parentElement; el && el !== main; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 4) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') continue;
    sc = el;
    bottom = cs.flexDirection === 'column-reverse' ? Math.abs(el.scrollTop) <= 120 : el.scrollHeight - el.clientHeight - el.scrollTop <= 120;
    break;
  }
  // 往上翻着看（不在最下面）：记下屏幕上第一条消息的位置，放完译文后把它挪回原处，正在看的内容不跟着跳
  let pin = null;
  if (sc && !bottom) {
    const top = sc.getBoundingClientRect().top;
    for (const m of msgs) { const r = m.getBoundingClientRect(); if (r.height && r.bottom > top) { pin = { m, y: r.top }; break; } }
  }
  // 点过的消息这次不在列表里（已经滚出最近读到的范围）：主进程不会处理，按钮恢复能点
  const listed = new Set(L.map((e) => e && e.h));
  for (const h of clicks) if (!listed.has(h)) for (const b of document.querySelectorAll('[data-wasw-tr] button[data-h="' + CSS.escape(h) + '"]')) b.disabled = false;
  let changed = false;
  for (const n of mine) {
    const m = n.parentElement && n.parentElement.closest('[data-id]');
    if (!main || !m || !main.contains(n) || !want.has(m.getAttribute('data-id'))) { n.remove(); changed = true; }
  }
  // 译文放哪：{ parent, after }。有正文的放在正文块里（末尾）。没有正文（语音）：放在气泡里播放条那一层的下面（时间在播放条那一层里面的话，就在时间下面）。
  // 真 WhatsApp 的气泡里第一个子元素常常不是内容：气泡尾巴的小图标（宽 8px）、读屏用的隐藏发件人标签，放进去会一字一行，所以先跳过它们
  const decor = (c, sized) => {
    if (c.hasAttribute('data-icon') || c.getAttribute('aria-hidden') === 'true' || c.hasAttribute('data-wasw-tr')) return true;
    if (getComputedStyle(c).position === 'absolute') return true;
    if (sized) {
      const r = c.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return true;
    }
    return !c.textContent.trim() && !c.querySelector('button, [role], [data-icon], canvas, svg, img, audio');
  };
  const flexRow = (el) => { const cs = getComputedStyle(el); return cs.display.includes('flex') && cs.flexDirection.startsWith('row'); };
  const anchorOf = (msg) => {
    for (const sel of S.body) for (const b of msg.querySelectorAll(sel)) if (!b.closest(S.skip)) return { parent: b, after: null };
    const bub = bubOf(msg);
    const mark = [...bub.querySelectorAll(S.voice)].find((x) => !x.closest('[data-wasw-tr]'));
    // 页面没排版（宽 0，比如页面被隐藏）时不看尺寸，只看标记
    const sized = bub.getBoundingClientRect().width > 0;
    const kids = [...bub.children].filter((c) => !decor(c, sized));
    let parent = (mark && kids.find((c) => c.contains(mark))) || kids[0] || bub;
    let after = null;
    if (mark && parent !== mark && parent.contains(mark)) {
      let row = mark;
      while (row.parentElement && row.parentElement !== parent) row = row.parentElement;
      if (row.parentElement === parent) after = row;
    }
    // 放的位置是横向排的（播放条和别的元素并排）：译文放在这一行的下面，不插进中间
    while (parent !== bub && parent.parentElement && flexRow(parent)) { after = parent; parent = parent.parentElement; }
    return { parent, after };
  };
  const stop = (ev) => { ev.stopPropagation(); };
  const button = (label, h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('data-h', h);
    b.addEventListener('mousedown', stop);
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (b.disabled) return;
      b.disabled = true;
      if (w.clicks.length < 50) w.clicks.push(h);
      if (window.__wsChatWatch) window.__wsChatWatch.hit();
    });
    return b;
  };
  // 小铅笔：点了记下这条译文块和气泡的位置（页面 CSS 像素），叫醒读页面那边
  const NS = 'http://www.w3.org/2000/svg';
  const pencil = (h, open) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-wasw-edit', '');
    b.setAttribute('data-h', h);
    b.setAttribute('aria-label', '编辑译文');
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M5 19h3.6L18.8 8.8a2.3 2.3 0 0 0-3.6-3.6L5 15.4z', 'M13.6 6.8l3.6 3.6']) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    b.append(svg);
    // 按下时不让 WhatsApp 和浏览器处理（不把选区点没）
    b.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const blk = b.closest('[data-wasw-tr]');
      const msg = b.closest('[data-id]');
      if (!blk || !msg) return;
      const bub = bubOf(msg);
      const r = blk.getBoundingClientRect();
      w.edit = { h, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, top: bub.getBoundingClientRect().top };
      if (window.__wsChatWatch) window.__wsChatWatch.hit();
    });
    return b;
  };
  for (const e of want.values()) {
    const msg = main.querySelector('[data-id="' + CSS.escape(e.id) + '"]');
    if (!msg) continue;
    const anchor = anchorOf(msg);
    let node = null;
    for (const c of anchor.parent.children) if (c.hasAttribute('data-wasw-tr')) { node = c; break; }
    // WhatsApp 换了正文块（比如展开「阅读更多」后重建）时，旧块可能还挂在这条消息的别处：只留一块
    for (const x of msg.querySelectorAll('[data-wasw-tr]')) if (x !== node) { x.remove(); changed = true; }
    const sig = [e.k, e.t, e.b, e.h, e.c || 0, e.o ? 1 : 0].join('|');
    if (node && node.getAttribute('data-sig') === sig) continue;
    if (!node) {
      node = document.createElement('div');
      node.setAttribute('data-wasw-tr', '');
      node.setAttribute('dir', 'auto');
    }
    node.setAttribute('data-sig', sig);
    const kids = [];
    if (e.k === 'done') kids.push(String(e.t || ''), pencil(e.h, !!e.o));
    else if (e.k === 'busy') kids.push(String(e.t || ''));
    else if (e.k === 'error') {
      const s = document.createElement('span');
      s.setAttribute('data-wasw-bad', '');
      s.textContent = String(e.t || '');
      kids.push(s, ' ', button(String(e.b || ''), e.h));
    } else kids.push(button(String(e.b || ''), e.h));
    const pad = document.createElement('span');
    pad.setAttribute('aria-hidden', 'true');
    pad.setAttribute('data-wasw-pad', '');
    kids.push(pad);
    node.replaceChildren(...kids);
    if (!node.parentElement) { if (anchor.after) anchor.after.after(node); else anchor.parent.appendChild(node); }
    changed = true;
  }
  if (changed && sc && bottom) {
    if (getComputedStyle(sc).flexDirection === 'column-reverse') sc.scrollTop = 0;
    else sc.scrollTop = sc.scrollHeight;
  } else if (changed && pin && pin.m.isConnected) {
    // 浏览器自己的滚动锚定已经补过的话，这里量出来差 0，不会补两次
    const d = pin.m.getBoundingClientRect().top - pin.y;
    if (Math.abs(d) >= 1) sc.scrollTop += d;
  }
  return { clicks, edit };
})()`;

const HASH = /^[0-9a-f]{16}$/;
async function paintTranslations(wc, list, look) {
  const none = { clicks: [], edit: null };
  if (!wc || wc.isDestroyed() || wc.isLoading()) return none;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: PAINT_CODE(Array.isArray(list) ? list.slice(0, 100) : [], look || {}) }]);
    if (!r || typeof r !== 'object') return none;
    const clicks = Array.isArray(r.clicks) ? r.clicks.filter((h) => typeof h === 'string' && HASH.test(h)) : [];
    const e = r.edit;
    const num = (v) => (Number.isFinite(v) ? v : 0);
    const edit = e && typeof e === 'object' && typeof e.h === 'string' && HASH.test(e.h) && e.rect && typeof e.rect === 'object'
      ? { h: e.h, rect: { x: num(e.rect.x), y: num(e.rect.y), w: num(e.rect.w), h: num(e.rect.h) }, top: num(e.top) }
      : null;
    return { clicks, edit };
  } catch {
    return none;
  }
}

// 顶栏“客户当地时间”用：当前打开的对话是谁。只读标题和消息 data-id 中间一致的对话编号，
// 私聊是“号码@c.us”，群是“…@g.us”），不读消息内容。号码只留在主进程，见 customer-time.js
const READ_PEER_CODE = `(() => {
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, title: SELECTORS.chatTitle })};
  const main = document.querySelector(S.main);
  if (!main) return null;
  let title = '';
  for (const sel of S.title) { const el = main.querySelector(sel); if (el) { title = String(el.getAttribute('title') || el.textContent || '').trim().slice(0, 100); break; } }
  return { title, chat: (${chatIdentity.toString()})(main) };
})()`;

async function readChatPeer(wc) {
  if (wc.isDestroyed() || wc.isLoading()) return null;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: READ_PEER_CODE }]);
    if (!r || typeof r !== 'object') return null;
    return { title: typeof r.title === 'string' ? r.title.slice(0, 100) : '', chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '' };
  } catch {
    return null;
  }
}

// 新版 WhatsApp 的私聊编号很多是隐私编号（123…@lid），存了名字的联系人标题又是名字，顶栏就认不出号码。
// 这时到 WhatsApp 自己的本地数据库（IndexedDB 的 model-storage）里只读查一下：
//   1. 名字里带 lid / pn / contact 的表，按隐私编号取那一条，找里面的手机号（phoneNumber 等字段）
//   2. 还没有：在联系人表里找名字和标题一样的联系人，只有一个号码对得上才用
// 只读：不带版本号打开（不会建库、不会升级），只开 readonly 事务，读完马上关；WhatsApp 要升级数据库时让开。
// 库不存在就不打开（不先查一下的话 open 会建一个空库）。号码只回到主进程，不写日志。
const LOOKUP_DB = 'model-storage';
const LOOKUP_CODE = (lid, title) => `(async () => {
  const LID = ${JSON.stringify(lid)};
  const TITLE = ${JSON.stringify(title)};
  const out = { pn: '', why: '', stores: [] };
  const PN = /^(\\d{7,15})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/;
  const wid = (v) => {
    if (!v) return '';
    if (typeof v === 'string') { const m = PN.exec(v.trim()); return m ? m[1] : ''; }
    if (typeof v === 'object') {
      if (typeof v._serialized === 'string') return wid(v._serialized);
      if (typeof v.user === 'string' && typeof v.server === 'string') return wid(v.user + '@' + v.server);
    }
    return '';
  };
  // 一条记录里的手机号：先看常见字段名，再看其它字段（只认“号码@c.us / @s.whatsapp.net”这种写法）
  const pnOf = (rec, withId) => {
    if (!rec || typeof rec !== 'object') return '';
    for (const k of ['phoneNumber', 'pn', 'phone', 'pnJid', 'phoneNumberJid', 'phoneJid']) { const d = wid(rec[k]); if (d) return d; }
    for (const [k, v] of Object.entries(rec)) { if (k === 'id' && !withId) continue; const d = wid(v); if (d) return d; }
    return '';
  };
  const norm = (s) => String(s || '').normalize('NFKC').replace(/\\s+/g, ' ').trim().toLowerCase();
  const req = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
  try {
    if (typeof indexedDB === 'undefined' || !indexedDB.databases) { out.why = 'noidb'; return out; }
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d && d.name === ${JSON.stringify(LOOKUP_DB)})) { out.why = 'nodb'; return out; }
    const db = await new Promise((ok, bad) => {
      const r = indexedDB.open(${JSON.stringify(LOOKUP_DB)});
      r.onupgradeneeded = () => { try { r.transaction.abort(); } catch {} };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => bad(r.error);
      r.onblocked = () => bad(new Error('blocked'));
    });
    db.onversionchange = () => db.close();
    try {
      const names = Array.from(db.objectStoreNames);
      out.stores = names.slice(0, 60);
      const byLid = names.filter((n) => /lid|pn|contact/i.test(n) && !/message|msg/i.test(n));
      if (LID) {
        for (const n of byLid) {
          const st = db.transaction(n, 'readonly').objectStore(n);
          let rec = null;
          try { rec = await req(st.get(LID)); } catch {}
          let d = pnOf(rec, false);
          if (!d) {
            for (const ix of Array.from(st.indexNames).filter((x) => /lid/i.test(x))) {
              try { d = pnOf(await req(st.index(ix).get(LID)), true); } catch {}
              if (d) break;
            }
          }
          if (d) { out.pn = d; out.why = 'lid:' + n; return out; }
        }
      }
      const t = norm(TITLE);
      const contact = names.find((n) => n === 'contact') || names.find((n) => /^contacts?$/i.test(n));
      if (t && contact) {
        const found = new Set();
        let seen = 0;
        await new Promise((ok) => {
          const c = db.transaction(contact, 'readonly').objectStore(contact).openCursor();
          c.onerror = () => ok();
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur || seen++ > 20000 || found.size > 1) return ok();
            const v = cur.value;
            if (v && typeof v === 'object' && [v.name, v.shortName, v.verifiedName, v.pushname].some((x) => x && norm(x) === t)) {
              const d = pnOf(v, true);
              if (d) found.add(d);
            }
            cur.continue();
          };
        });
        if (found.size === 1) { out.pn = [...found][0]; out.why = 'name'; return out; }
        out.why = found.size > 1 ? 'samename' : 'notfound';
        return out;
      }
      out.why = 'notfound';
      return out;
    } finally { db.close(); }
  } catch (e) {
    out.why = 'error:' + String((e && e.name) || e).slice(0, 40);
    return out;
  }
})()`;

// 返回 { digits, why, stores }；digits 是查到的号码（只有数字，含国家码），查不到是 ''
async function lookupPeerPhone(wc, { chat = '', title = '' } = {}) {
  if (wc.isDestroyed() || wc.isLoading()) return { digits: '', why: 'loading', stores: [] };
  const lid = /^\d{5,25}@lid$/.test(String(chat)) ? String(chat) : '';
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: LOOKUP_CODE(lid, String(title || '').slice(0, 100)) }]);
    const digits = r && typeof r.pn === 'string' && /^\d{7,15}$/.test(r.pn) ? r.pn : '';
    const stores = r && Array.isArray(r.stores) ? r.stores.filter((s) => typeof s === 'string').map((s) => s.slice(0, 40)) : [];
    return { digits, why: r && typeof r.why === 'string' ? r.why.slice(0, 60) : 'bad', stores };
  } catch {
    return { digits: '', why: 'error', stores: [] };
  }
}

// 自己的手机号：WhatsApp Web 登录后把本机账号的 id（如 "8613800000000:12@c.us"）存在 localStorage 里。
// 只读这两个键，不读别的、不写任何东西。读不到就返回空，用户可以在编辑账号里自己填。
const OWN_NUMBER_KEYS = ['last-wid-md', 'last-wid'];
const OWN_NUMBER_CODE = `(() => {
  try {
    for (const k of ${JSON.stringify(OWN_NUMBER_KEYS)}) {
      const v = window.localStorage.getItem(k);
      if (v) return String(v).slice(0, 100);
    }
  } catch {}
  return '';
})()`;

// "8613800000000:12@c.us"、"\\"8613800000000@c.us\\"" → "+8613800000000"；认不出返回 ''
function parseWid(raw) {
  const m = /^"?(\d{6,15})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)"?$/.exec(String(raw || '').trim());
  return m ? `+${m[1]}` : '';
}

async function readOwnNumber(wc) {
  if (wc.isDestroyed() || wc.isLoading()) return '';
  try {
    return parseWid(await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: OWN_NUMBER_CODE }]));
  } catch {
    return '';
  }
}

// 「放进输入框」前把光标放进对话下方的输入框（用户点过消息、在搜索框里时焦点不在那里）。
// 光标已经在输入框里就不动（用户可能把光标放在了中间）；不在就 focus()，并把光标放到已有文字的最后。
// 只移动焦点和光标，不打字、不按键、不改页面内容。调用前先 wc.focus()：页面没有焦点时 focus() 的焦点事件要等页面拿到焦点才发，
// 弹窗把焦点拉回去这种情况就查不出来，所以先等页面真的有了焦点（最多约 300 毫秒）。
// 返回 'compose'（光标在输入框里了）| 'none'（没有打开对话，或输入框看不见）| 'other'（放不进去，比如被弹窗挡住）| 'unknown'（页面在加载或读不到）
const FOCUS_COMPOSE_CODE = `(async () => {
  for (let i = 0; i < 20 && !document.hasFocus(); i += 1) await new Promise((r) => setTimeout(r, 15));
  let box = null;
  for (const s of ${JSON.stringify(SELECTORS.composeBox)}) {
    for (const el of document.querySelectorAll(s)) {
      const edit = el.isContentEditable ? el : el.querySelector('[contenteditable="true"]');
      if (edit && edit.getClientRects().length) { box = edit; break; }
    }
    if (box) break;
  }
  if (!box) return 'none';
  const inBox = () => { const a = document.activeElement; return !!a && (a === box || box.contains(a)); };
  if (inBox()) return 'compose';
  box.focus();
  if (!inBox()) return 'other';
  // 光标放到最后一段文字的末尾。没有文字时不动：空的输入框里 focus() 放的位置就对，自己放反而可能多出一个空行
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.data) last = n;
  const sel = document.getSelection();
  if (last && sel) {
    const r = document.createRange();
    r.setStart(last, last.data.length);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  return 'compose';
})()`;

async function focusCompose(wc) {
  if (wc.isDestroyed() || wc.isLoading()) return 'unknown';
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: FOCUS_COMPOSE_CODE }]);
    return ['compose', 'none', 'other'].includes(r) ? r : 'unknown';
  } catch {
    return 'unknown';
  }
}

// MCP 起草回复用：输入框的状态。只读，不移动焦点、不改页面。
// probe 是草稿开头的一小段（空白已合并），用来确认粘贴已经生效，再把剪贴板换回去。
// 返回 { focus: 'compose' | 'other', box, empty, has } | null（页面在加载或读不到）
const COMPOSE_CODE = (probe) => `(() => {
  const chat = (${chatIdentity.toString()})(document.querySelector(${JSON.stringify(SELECTORS.chatMain)}));
  const S = ${JSON.stringify(SELECTORS.composeBox)};
  const el = document.activeElement;
  const focus = el && el.isContentEditable && S.some((s) => el.closest(s)) ? 'compose' : 'other';
  let box = null;
  for (const s of S) { box = document.querySelector(s); if (box) break; }
  if (!box) return { chat, focus, box: false, empty: true, has: false, len: 0 };
  const norm = (x) => String(x || '').replace(/\\s+/g, ' ').trim();
  const t = norm(box.innerText || box.textContent);
  const emojis = box.querySelectorAll('img[alt]').length;
  const probe = ${JSON.stringify(String(probe || ''))};
  return { chat, focus, box: true, empty: !t && !emojis, has: !!probe && t.includes(probe), len: t.length + emojis };
})()`;

async function composeState(wc, probe = '') {
  if (wc.isDestroyed() || wc.isLoading()) return null;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: COMPOSE_CODE(probe) }]);
    if (!r || typeof r !== 'object') return null;
    return { chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '', focus: r.focus === 'compose' ? 'compose' : 'other', box: r.box === true, empty: r.empty === true, has: r.has === true, len: Number.isFinite(r.len) ? r.len : 0 };
  } catch {
    return null;
  }
}

// 选中文字一键翻译：读当前选中的文字和它在页面上的位置。只读 getSelection()，不改选区、不改页面、不留监听。
// 只认右侧聊天区（#main）里消息上的选区，输入框和左边对话列表里的不算。
// 文字只取消息正文和软件加的译文（见 SEL_TEXT_FN）：拖选整条消息时不带上时间、已读勾这些；两样都没选到就用整个选区的文字。
// 只选中了译文（没有原文）：copyOnly = true，只出「复制」，不出「翻译」
// 返回 { text, src: 只有原文（点「翻译」时用，没有就用 text）, copyOnly, x, y, w, h, top, vw, vh }（位置是页面 CSS 像素：最后一行的矩形 + 第一行的顶边）| null
const SELECTION_CODE = `(() => {
  const S = ${JSON.stringify({ main: SELECTORS.chatMain })};
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const main = document.querySelector(S.main);
  const r = sel.getRangeAt(0);
  const inMain = (n) => { const el = n && (n.nodeType === 1 ? n : n.parentElement); return !!el && !!main && main.contains(el) && !el.closest('footer') && !el.isContentEditable; };
  if (!inMain(r.startContainer) || !inMain(r.endContainer)) return null;
  const v = (${SEL_TEXT_FN})(r, false);
  const text = v.text || (v.tr ? '' : String(sel.toString() || '').trim());
  if (!text) return null;
  const rects = [...r.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
  if (!rects.length) return null;
  const last = rects[rects.length - 1];
  return { text: text.slice(0, 4000), src: v.tr ? v.src.slice(0, 4000) : '', copyOnly: v.tr && !v.body, x: last.left, y: last.top, w: last.width, h: last.height, top: rects[0].top, vw: innerWidth, vh: innerHeight };
})()`;

async function readSelection(wc) {
  if (wc.isDestroyed() || wc.isLoading()) return null;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: SELECTION_CODE }]);
    if (!r || typeof r !== 'object' || typeof r.text !== 'string' || !r.text.trim()) return null;
    const n = (v) => (Number.isFinite(v) ? v : 0);
    return { text: r.text.slice(0, 4000), src: typeof r.src === 'string' ? r.src.slice(0, 4000) : '', copyOnly: r.copyOnly === true, x: n(r.x), y: n(r.y), w: n(r.w), h: n(r.h), top: n(r.top), vw: n(r.vw), vh: n(r.vh) };
  } catch {
    return null;
  }
}

// 空输入框「Tab 联想」幽灵字独立浮层：挂在 document.body 上，严禁向 WhatsApp Lexical contenteditable DOM 内部插入任何子节点。
// 颜色随 WhatsApp 自身浅色/深色主题取合规 Radix 色阶（由主进程 translate-ipc.js 的 inlineLook 提供）；
// 有幽灵字时隐藏 WA 原生空态 placeholder 避免重影；打字、输入法组合、粘贴、Esc、Tab 在隔离环境里同步 0ms 响应。
const SUGGEST_CSS = (K) => [
  `[data-wasw-suggest] { --hair: 1px; --fs-s: ${K.fsS}; --fs-m: ${K.fsM}; --r-s: ${K.rS}; position: fixed; z-index: 2147483640; pointer-events: none; user-select: none; box-sizing: border-box; display: flex; align-items: center; gap: 6px; overflow: hidden; color: ${K.ghost}; font-size: var(--fs-m); background: transparent; }`,
  '@media (min-resolution: 2dppx) { [data-wasw-suggest] { --hair: .5px; } }',
  '[data-wasw-suggest][hidden] { display: none; }',
  '[data-wasw-suggest-text] { min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  `[data-wasw-suggest-kbd] { flex: none; display: inline-flex; align-items: center; padding: 0 5px; border: var(--hair) solid ${K.badgeLine}; border-radius: var(--r-s); background: ${K.badgeBg}; color: ${K.badgeText}; font-size: var(--fs-s); line-height: 1.35; white-space: nowrap; }`,
  '[data-wasw-ph-hide="1"] { opacity: 0 !important; }',
  'html[data-wasw-suggest-active="1"] #main footer [contenteditable="true"]::before, html[data-wasw-suggest-active="1"] #main [data-testid="conversation-compose-box-input"]::before { opacity: 0 !important; }',
].join('\n');

const SYNC_SUGGEST_CODE = (state, look) => `(() => {
  const ST = ${JSON.stringify(state)};
  const CSS_BY_TONE = ${JSON.stringify({ light: SUGGEST_CSS((look && look.light) || {}), dark: SUGGEST_CSS((look && look.dark) || {}) })};
  const S = ${JSON.stringify({ composeBox: SELECTORS.composeBox })};
  const w = window.__wsSuggest || (window.__wsSuggest = { key: '', text: '', visible: false, dismissedKey: '', pending: null, composing: false, ph: [], listeners: false, box: null, ro: null });
  const hit = () => { if (window.__wsChatWatch) window.__wsChatWatch.hit(); };
  const findBox = () => {
    for (const s of S.composeBox) {
      for (const el of document.querySelectorAll(s)) {
        const edit = el.isContentEditable ? el : el.querySelector('[contenteditable="true"]');
        if (edit && edit.getClientRects().length) return edit;
      }
    }
    return null;
  };
  const detachRo = () => {
    if (w.ro) { try { w.ro.disconnect(); } catch {} w.ro = null; }
  };
  const isFocused = (box) => { const a = document.activeElement; return !!box && !!a && (a === box || box.contains(a)); };
  const isEmpty = (box) => {
    if (!box) return false;
    const norm = (x) => String(x || '').replace(/[\\u200b\\ufeff\\s]+/g, '').trim();
    return !norm(box.innerText || box.textContent) && !box.querySelectorAll('img[alt]').length;
  };
  const inCompose = (t) => {
    const b = findBox();
    if (!b || !t) return false;
    const el = t.nodeType === 1 ? t : t.parentElement;
    return !!el && (el === b || b.contains(el));
  };
  const restorePh = () => {
    document.documentElement.removeAttribute('data-wasw-suggest-active');
    for (const el of w.ph) { try { el.removeAttribute('data-wasw-ph-hide'); } catch {} }
    w.ph = [];
  };
  const hidePh = (box) => {
    document.documentElement.setAttribute('data-wasw-suggest-active', '1');
    const br = box.getBoundingClientRect();
    const ariaPh = String(box.getAttribute('aria-placeholder') || box.getAttribute('data-placeholder') || '').trim();
    const seen = new Set();
    const scanParent = (parent) => {
      if (!parent || parent === document.body || parent === document.documentElement) return;
      for (const el of parent.children) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (el === box || el.contains(box) || box.contains(el) || el.hasAttribute('data-wasw-suggest')) continue;
        if (el.matches('button, svg, img, input, textarea, [contenteditable="true"]')) continue;
        if (el.querySelector('button, svg, img, input, textarea, [contenteditable="true"]')) continue;
        const txt = String(el.textContent || '').trim();
        if (!txt) continue;
        const er = el.getBoundingClientRect();
        const overlap = er.width > 0 && er.height > 0 && er.left < br.right && er.right > br.left && er.top < br.bottom && er.bottom > br.top;
        const cls = typeof el.className === 'string' ? el.className : '';
        const isPh = el.getAttribute('aria-hidden') === 'true' || /placeholder/i.test(cls) || (ariaPh && txt === ariaPh) || (overlap && getComputedStyle(el).position === 'absolute');
        if (isPh) {
          el.setAttribute('data-wasw-ph-hide', '1');
          w.ph.push(el);
        }
      }
    };
    scanParent(box.parentElement);
    const gp = box.parentElement && box.parentElement.parentElement;
    if (gp && gp.closest('footer') && gp.tagName !== 'FOOTER') scanParent(gp);
  };
  const hideOverlay = () => {
    w.visible = false;
    detachRo();
    restorePh();
    const ov = document.querySelector('[data-wasw-suggest]');
    if (ov) ov.hidden = true;
  };
  const luma = (c) => {
    if (!/^rgb/.test(c)) return null;
    const n = (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    if (n.length < 3 || n.some((v) => !(v >= 0))) return null;
    const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(n[0]) + 0.7152 * f(n[1]) + 0.0722 * f(n[2]);
  };
  const detectTone = (box) => {
    const l = box ? luma(getComputedStyle(box).color) : null;
    if (l !== null) return l > 0.4 ? 'dark' : 'light';
    const bl = document.body ? luma(getComputedStyle(document.body).color) : null;
    if (bl !== null) return bl > 0.4 ? 'dark' : 'light';
    return (window.__wsTr && window.__wsTr.tone) || 'light';
  };
  const placeOverlay = (box) => {
    const r = box.getBoundingClientRect();
    if (!r || r.width < 20 || r.height < 10) { hideOverlay(); return false; }
    const tone = detectTone(box);
    const cssText = CSS_BY_TONE[tone] || CSS_BY_TONE.light;
    let style = document.querySelector('style[data-wasw-suggest-style]');
    if (!style) {
      style = document.createElement('style');
      style.setAttribute('data-wasw-suggest-style', '');
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.textContent !== cssText) style.textContent = cssText;
    let ov = document.querySelector('[data-wasw-suggest]');
    if (!ov) {
      ov = document.createElement('div');
      ov.setAttribute('data-wasw-suggest', '1');
      ov.setAttribute('aria-hidden', 'true');
      const sp = document.createElement('span');
      sp.setAttribute('data-wasw-suggest-text', '1');
      const kb = document.createElement('span');
      kb.setAttribute('data-wasw-suggest-kbd', '1');
      kb.textContent = 'Tab';
      ov.append(sp, kb);
      (document.body || document.documentElement).appendChild(ov);
    }
    const cs = getComputedStyle(box);
    ov.style.left = Math.round(r.left) + 'px';
    ov.style.top = Math.round(r.top) + 'px';
    ov.style.width = Math.round(r.width) + 'px';
    ov.style.height = Math.round(r.height) + 'px';
    ov.style.paddingLeft = cs.paddingLeft;
    ov.style.paddingRight = cs.paddingRight;
    ov.style.paddingTop = cs.paddingTop;
    ov.style.paddingBottom = cs.paddingBottom;
    ov.style.fontFamily = cs.fontFamily;
    ov.style.lineHeight = cs.lineHeight;
    ov.style.direction = cs.direction;
    ov.style.textAlign = cs.textAlign;
    ov.setAttribute('data-tone', tone);
    const textEl = ov.querySelector('[data-wasw-suggest-text]');
    if (textEl) textEl.textContent = String(w.text || '').replace(/\\s+/g, ' ');
    ov.hidden = false;
    w.visible = true;
    w.box = box;
    restorePh();
    hidePh(box);
    if (!w.ro && typeof ResizeObserver === 'function') {
      w.ro = new ResizeObserver(() => {
        if (!w.visible) return;
        const b = findBox();
        if (!b || b !== w.box || !isEmpty(b) || w.composing) { hideOverlay(); return; }
        const rr = b.getBoundingClientRect();
        if (!rr || rr.width < 20 || rr.height < 10) { hideOverlay(); return; }
        const curOv = document.querySelector('[data-wasw-suggest]');
        if (!curOv) return;
        curOv.style.left = Math.round(rr.left) + 'px';
        curOv.style.top = Math.round(rr.top) + 'px';
        curOv.style.width = Math.round(rr.width) + 'px';
        curOv.style.height = Math.round(rr.height) + 'px';
      });
      try {
        w.ro.observe(box);
        const ft = box.closest('footer');
        if (ft && ft !== box) w.ro.observe(ft);
      } catch {}
    }
    return true;
  };
  if (!w.listeners) {
    w.listeners = true;
    document.addEventListener('compositionstart', (e) => {
      if (!inCompose(e.target)) return;
      w.composing = true;
      hideOverlay();
      hit();
    }, true);
    document.addEventListener('compositionend', (e) => {
      if (!w.composing && !inCompose(e.target)) return;
      w.composing = false;
      const b = findBox();
      if (!b || !isEmpty(b)) hideOverlay();
      hit();
    }, true);
    document.addEventListener('blur', () => {
      if (!w.composing) return;
      w.composing = false;
      hit();
    }, true);
    document.addEventListener('beforeinput', (e) => {
      if (!inCompose(e.target)) return;
      if (w.visible) hideOverlay();
    }, true);
    document.addEventListener('paste', (e) => {
      if (!inCompose(e.target)) return;
      if (w.visible) hideOverlay();
    }, true);
    document.addEventListener('input', (e) => {
      if (!inCompose(e.target)) return;
      const b = findBox();
      if (!b || !isEmpty(b)) hideOverlay();
      hit();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (!inCompose(e.target)) return;
      if (e.isComposing || e.keyCode === 229 || e.key === 'Process') {
        if (w.visible) hideOverlay();
        return;
      }
      if (e.key === 'Escape') {
        if (w.visible && w.key) {
          e.preventDefault();
          e.stopImmediatePropagation();
          w.dismissedKey = w.key;
          w.pending = { type: 'dismiss', key: w.key };
          hideOverlay();
          hit();
        }
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const b = findBox();
        if (w.visible && w.text && w.key && b && isFocused(b) && isEmpty(b) && !w.composing) {
          e.preventDefault();
          e.stopImmediatePropagation();
          w.pending = { type: 'accept', key: w.key, text: w.text };
          hideOverlay();
          hit();
        }
        return;
      }
      if (w.visible && !e.ctrlKey && !e.metaKey && !e.altKey && e.key && e.key.length === 1) {
        hideOverlay();
      }
    }, true);
    window.addEventListener('resize', () => {
      if (!w.visible) return;
      const b = findBox();
      if (b && b === w.box && isEmpty(b) && !w.composing) placeOverlay(b);
      else hideOverlay();
    }, { passive: true });
  }
  const pending = w.pending;
  w.pending = null;
  const box = findBox();
  if (box !== w.box) {
    // 切聊或重建输入框节点：立即清掉旧幽灵字与旧 composing 状态，防止 A 聊天建议画到 B 聊天空框或 IME 状态锁死
    if (w.box !== null) {
      w.key = '';
      w.text = '';
      hideOverlay();
    }
    if (w.composing) w.composing = false;
    w.box = box;
  }
  const empty = box ? isEmpty(box) : false;
  const focused = box ? isFocused(box) : false;
  if (ST && typeof ST === 'object') {
    w.key = typeof ST.key === 'string' ? ST.key : '';
    w.text = typeof ST.text === 'string' ? ST.text : '';
    if (w.key && w.key !== w.dismissedKey && w.text && box && empty && !w.composing && !(pending && pending.type === 'accept' && pending.key === w.key)) {
      placeOverlay(box);
    } else {
      hideOverlay();
      if (ST.clear === true) {
        const ov = document.querySelector('[data-wasw-suggest]');
        if (ov) ov.remove();
        const st = document.querySelector('style[data-wasw-suggest-style]');
        if (st) st.remove();
      }
    }
  } else if (w.visible) {
    if (!box || box !== w.box || !empty || w.composing) hideOverlay();
    else placeOverlay(box);
  }
  return { pending, composer: { box: !!box, empty, focused, composing: !!w.composing }, visible: !!w.visible };
})()`;

async function syncSuggest(wc, state, look) {
  const none = { pending: null, composer: null, visible: false };
  if (!wc || wc.isDestroyed() || wc.isLoading()) return none;
  try {
    const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: SYNC_SUGGEST_CODE(state || null, look || {}) }]);
    if (!r || typeof r !== 'object') return none;
    const p = r.pending && typeof r.pending === 'object' && (r.pending.type === 'accept' || r.pending.type === 'dismiss') && typeof r.pending.key === 'string'
      ? { type: r.pending.type, key: r.pending.key.slice(0, 200), text: typeof r.pending.text === 'string' ? r.pending.text.slice(0, 1000) : '' }
      : null;
    const c = r.composer && typeof r.composer === 'object'
      ? { box: r.composer.box === true, empty: r.composer.empty === true, focused: r.composer.focused === true, composing: r.composer.composing === true }
      : null;
    return { pending: p, composer: c, visible: r.visible === true };
  } catch {
    return none;
  }
}

module.exports = { MAX_MSGS_LIMIT, SELECTORS, loginState, pageShown, readChatList, readOpenChat, waitChatChange, stopChatWatch, paintTranslations, PAINT_CODE, syncSuggest, SUGGEST_CSS, readChatPeer, lookupPeerPhone, readOwnNumber, focusCompose, composeState, readSelection, parseWid, READ_CHAT_CODE, READ_PEER_CODE, SELECTION_CODE, parsePre };

