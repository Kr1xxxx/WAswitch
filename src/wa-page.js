// 读取 WhatsApp 页面状态用到的全部选择器都放在这里。WhatsApp 改版时只改这一个文件。
// MCP 第二层读取对话列表时也复用这里。
//
// 规则（经 shen 同意）：只在隔离环境（isolated world）里只读检查，不在页面自己的环境里运行脚本，
// 不修改页面。掉线检测不读聊天内容；AI 接口只在用户允许过那个 AI 软件以后读聊天（见 ai-read.js）。
// 对话顶栏的头像只读地址（readOpenChat 的 pic，见 HEAD_PIC_CODE），员工点开的那个对话才读；不点开、不去问 WhatsApp。
// 两个例外：
//   1. （shen 2026-10-30 选的）设置里「译文显示在消息下面」时，paintTranslations 在客户消息的气泡里、原文下面
//      加一块译文（带 data-wasw-tr，只用 textContent），换成「右侧工作台」就全部拿掉。
//   2. （shen 2026-12-15 事项 757 C5 授权）「待回复」里用户亲手点网页号客户时，findQuickRow 在隔离环境只读算出首屏唯一同名私聊行的位置，
//      由主进程（src/quick-open.js）用原生鼠标点一次；页面脚本本身仍然只读。别的地方仍然只读。

const { withTimeout, quickKeyOf } = require('./unreplied');

const ISOLATED_WORLD = 1001; // 固定的隔离环境编号，和页面自己的脚本互不可见
const TIMEOUTS = Object.freeze({ short: 5000, lookup: 20000, media: 30000 });
const ISOLATED_TIMEOUT = Symbol('isolated-timeout');
const MAIN_TIMEOUT = Symbol('main-timeout');
let isolatedObserver = null;

function setIsolatedObserver(obs) {
  isolatedObserver = obs && typeof obs === 'object' ? obs : null;
}

// 统一隔离世界调用：先检 isDestroyed，复用 unreplied.js 的 withTimeout（会清理定时器），
// 并把超时/成功汇报给卡死判定器（不把脚本抛错当卡死超时）。
async function runIsolated(wc, code, { timeout = TIMEOUTS.short, caller = '', observe = true } = {}) {
  if (!wc || wc.isDestroyed()) return { ok: false, destroyed: true };
  const p = Promise.resolve()
    .then(() => wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }]))
    .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  const res = await withTimeout(p, timeout, ISOLATED_TIMEOUT);
  if (res === ISOLATED_TIMEOUT) {
    if (observe !== false && !wc.isDestroyed()) {
      try { isolatedObserver?.onTimeout?.(wc, caller); } catch {}
    }
    return { ok: false, timeout: true };
  }
  if (res && res.ok) {
    if (observe !== false && !wc.isDestroyed()) {
      try { isolatedObserver?.onSuccess?.(wc, caller); } catch {}
    }
    return res;
  }
  return { ok: false, error: res && res.error };
}

// 受限单入口主世界只读执行（只给后台完整同步办法 2 的内存快照回退、办法 3 读历史文字 full-sync-text.js 和 AI 接口读聊天 ai-read.js 用）。
// 强制 observe: false（绝不连累 hangGuard），带超时保护与销毁守卫；原有全部方法继续 100% 锁定 ISOLATED_WORLD = 1001。
async function runMainReadonly(wc, code, { timeout = TIMEOUTS.short } = {}) {
  if (!wc || wc.isDestroyed()) return { ok: false, destroyed: true };
  const p = Promise.resolve()
    .then(() => wc.executeJavaScript(code, false))
    .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  const res = await withTimeout(p, timeout, MAIN_TIMEOUT);
  if (res === MAIN_TIMEOUT) return { ok: false, timeout: true };
  if (res && res.ok) return res;
  return { ok: false, error: res && res.error };
}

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
  // 软件自己加在气泡里的译文（data-wasw-tr，见 paintTranslations）、识图说明（data-wasw-img，见 paintImages）也跳过，不当成消息文字
  messageSkip: '[role="button"], .quoted-mention, [data-wasw-tr], [data-wasw-img]',
  // 气泡右下角的时间和勾
  messageMeta: '[data-testid="msg-meta"]',
  // 语音气泡：播放按钮、语音图标或语音滑条（引用块里的不算）
  voiceMark: '[data-icon="audio-play"], [data-icon="audio-pause"], [data-icon*="ptt" i], [data-icon*="audio-download" i], [aria-label*="voice message" i], [aria-label*="语音"]',
  // 图片气泡（识图用）：图片本身是 blob: 或 data: 的 img（还没下载完是模糊的小图），或者「打开图片」那一块。
  // 表情（正文里带 alt 的小 img）、头像、引用块里的图不算；只是个提示，下载前还要在 WhatsApp 存储里确认这一条是图片（web-image.js）
  imageMark: 'img[src^="blob:"], img[src^="data:image/"], [data-testid="image-thumb"], [aria-label="Open picture" i], [aria-label="打开图片"], [aria-label="打開圖片"]',
  // 有这些的不是图片：视频、动图、文件、贴纸
  imageNot: 'video, [data-icon*="video" i], [data-icon="media-play"], [data-icon*="gif" i], [data-icon*="doc" i], [data-icon*="sticker" i], [data-testid*="sticker" i]',
  // 这些里面的图片不算这条消息的：引用的消息、软件自己加的块
  imageSkip: '[data-testid="quoted-message"], .quoted-mention, [data-wasw-tr], [data-wasw-img], [aria-label*="引用"], [aria-label*="quoted" i]',
  // 带文字的消息是哪种媒体（只给来财的标记用，见 crm/web.js 的 withMark）。这些标记别处没有，看到就算
  markVoice: 'audio, [data-icon="audio-play"], [data-icon="audio-pause"], [data-icon*="ptt" i], [data-icon*="audio-download" i], button[aria-label*="voice message" i], button[aria-label*="语音"]',
  markFile: '[data-testid="document-thumb"], [data-testid*="document-" i], [data-icon*="document" i], [data-icon*="doc-" i]',
  markImage: '[data-testid="image-thumb"], [aria-label="Open picture" i], [aria-label="打开图片"], [aria-label="打開圖片"]',
  // 视频（动图也算）：链接预览、广告卡片里也会有播放图标，那种旁边有标题文字，不算（见 mediaOf）
  markVideo: 'video, [data-testid*="video" i], [data-icon="media-play"], [data-icon*="video" i], [data-icon*="gif" i]',
};

// 返回 { state: 'logged_in' | 'needs_qr' | 'unknown', reason }：
// 区分「在此使用（Use Here）」冲突页、WhatsApp 正在加载/同步进度页（syncing）、空白页（empty）与真实 DOM 无法识别（unrecognized）
const CHECK_DETAIL_CODE = `(() => {
  const has = (list) => list.some((s) => document.querySelector(s));
  if (has(${JSON.stringify(SELECTORS.loggedIn)})) return { state: 'logged_in', reason: 'logged_in' };
  if (has(${JSON.stringify(SELECTORS.needsQr)})) return { state: 'needs_qr', reason: 'needs_qr' };
  const b = document.body;
  const text = b ? String(b.innerText !== undefined ? b.innerText : (b.textContent || '')).replace(/\\s+/g, ' ').trim() : '';
  if (!text) return { state: 'unknown', reason: 'empty' };
  const btns = [...document.querySelectorAll('button, [role="button"]')];
  const useHereBtn = btns.some((el) => /^(use(?:\\s+whatsapp)?\\s+here|在此[处處]?使用|usar aqu[ií]|utiliser ici|hier verwenden|usa qui)$/i.test(String(el.textContent || '').replace(/\\s+/g, ' ').trim()));
  const useHereText = /whatsapp\\s+is\\s+open\\s+(?:in|on)\\s+another\\s+(?:window|computer|browser)|click\\s+["“]?use(?:\\s+whatsapp)?\\s+here["”]?|(?:已在|正在)另[一一个個台](?:个|個|台)?(?:电脑|電腦|计算机|計算機|窗口|視窗|浏览器|瀏覽器)/i.test(text)
    || (/在此[处處]?使用/.test(text) && /(?:点击|點按).{0,40}(?:在此[处處]?使用)/.test(text));
  if (useHereBtn || useHereText) {
    return { state: 'unknown', reason: 'use_here' };
  }
  if (document.querySelector('#initial_startup, #startup, progress, [role="progressbar"], [data-testid*="startup" i], [data-testid*="sync" i]')) {
    return { state: 'unknown', reason: 'syncing' };
  }
  if (text.length < 400 && /loading your chats|organizing your messages|downloading recent messages|starting whatsapp|logging in|正在加载|正在載入|正在整理|正在同步|正在连接|正在連線|正在登录|正在登入|cargando tus chats|chargement de vos discussions|chats werden geladen/i.test(text)) {
    return { state: 'unknown', reason: 'syncing' };
  }
  return { state: 'unknown', reason: 'unrecognized' };
})()`;

async function loginStateDetail(wc) {
  if (!wc || wc.isDestroyed()) return { state: 'unknown', reason: 'destroyed' };
  if (wc.isLoading()) return { state: 'unknown', reason: 'loading' };
  const res = await runIsolated(wc, CHECK_DETAIL_CODE, { timeout: TIMEOUTS.short, caller: 'loginState' });
  if (!res.ok) return { state: 'unknown', reason: res.timeout ? 'timeout' : res.destroyed ? 'destroyed' : 'error' };
  const v = res.value;
  if (v === 'logged_in' || v === 'needs_qr') return { state: v, reason: v };
  if (v && typeof v === 'object' && ['logged_in', 'needs_qr', 'unknown'].includes(v.state)) {
    return { state: v.state, reason: typeof v.reason === 'string' ? v.reason : v.state };
  }
  return { state: 'unknown', reason: 'unrecognized' };
}

async function loginState(wc) {
  const d = await loginStateDetail(wc);
  return d.state;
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
  if (!wc || wc.isDestroyed() || wc.isLoading()) return 'unknown';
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

// LIST_CODE 与 QUICK_ROW_CODE 共用同一份搜索/筛选与群发送人判定，保持口径一致
const FILTER_SNIPPET = `
  const search = pick(S.searchBox);
  const searching = !!(search && ((search.value || search.textContent || '').trim()));
  const tabs = [...document.querySelectorAll(S.filterTab)];
  const selected = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.getAttribute('aria-pressed') === 'true');
  const filtered = searching || selected > 0;
`;

const SENDER_FN = `(texts, name, prev) => texts.some((t) => ((t === ':' || t === '：') && prev !== t)
  || (t.length > 1 && t.length <= 60 && /[:：]$/.test(t) && t !== name && prev.startsWith(t) && prev.length > t.length))`;

// 读左侧对话列表里当前已经显示出来的对话。只用 querySelector 读文字和属性：
// 不点击、不滚动、不改 DOM、不触发任何事件。
// 返回 { ok: true, chats, filtered } 或 { ok: false, reason }。
const LIST_CODE = (opts) => `((S, opts) => {
  const pick = (list) => { for (const s of list) { const el = document.querySelector(s); if (el) return el; } return null; };
  const pane = pick(S.chatPane);
  if (!pane) return { ok: false, reason: 'no_list' };
${FILTER_SNIPPET}
  const isEmptyOrArchivedPane = (rowEls) => {
    const listItems = pane.querySelectorAll('[data-testid^="list-item-"]').length;
    if (listItems > 2) return false;
    const textOf = (el) => {
      const raw = el.innerText !== undefined ? el.innerText : (el.textContent || '');
      return String(raw || '').replace(/\\s+/g, ' ').trim();
    };
    const ARCHIVE_EXACT = /^(?:(?:已归档|已封存|archived|archivados|archivées|archiviert)\\s*\\d*|\\d+\\s*(?:已归档|已封存|archived|archivados|archivées|archiviert))$/i;
    const EMPTY_PHRASES = /(?:暂无对话|暫無對話|没有对话|沒有對話|no chats|start a new chat|开始新对话|開始新對話)/gi;
    const ARCHIVE_PHRASES = /(?:(?:已归档|已封存|archived|archivados|archivées|archiviert)\\s*\\d*|\\d+\\s*(?:已归档|已封存|archived|archivados|archivées|archiviert))/gi;
    const E2E_PHRASES = /(?:你的个人消息受端到端加密保护|您的個人訊息受到端對端加密保護|您的个人消息均经过端到端加密|消息和通话均经过端到端加密|your personal messages are end-to-end encrypted|tus mensajes personales están cifrados de extremo a extremo|vos messages personnels sont chiffrés de bout en bout|deine persönlichen nachrichten sind ende-zu-ende-verschlüsselt|端到端加密|端對端加密|end-to-end encrypted|cifrados de extremo a extremo|chiffrés de bout en bout|ende-zu-ende-verschlüsselt)/gi;
    const stripKnown = (s) => String(s || '')
      .replace(E2E_PHRASES, ' ')
      .replace(EMPTY_PHRASES, ' ')
      .replace(ARCHIVE_PHRASES, ' ')
      .replace(/[\\s.,。，!！?？]/g, '');
    if (Array.isArray(rowEls) && rowEls.length) {
      for (const r of rowEls) {
        const rt = textOf(r);
        if (!rt) continue;
        const isArchiveRow = rt.length <= 60 && (!!r.querySelector('[data-icon*="archive" i], [data-testid*="archive" i]') || ARCHIVE_EXACT.test(rt)) && !stripKnown(rt);
        const isEmptyRow = rt.length <= 120 && !!r.querySelector('[data-testid*="empty" i]') && !stripKnown(rt);
        const isE2eRow = rt.length <= 160 && (!!r.querySelector('[data-icon="lock-small"]') || !stripKnown(rt)) && !stripKnown(rt);
        if (!isArchiveRow && !isEmptyRow && !isE2eRow) return false;
      }
    }
    const txt = textOf(pane);
    if (!txt) return true;
    if (txt.length >= 240) return false;
    const clone = pane.cloneNode(true);
    const dropTight = (el, maxLen, check) => {
      if (!el || el === clone) return;
      let target = null;
      for (let cur = el; cur && cur !== clone; cur = cur.parentElement) {
        const ct = textOf(cur);
        if (ct.length > maxLen) break;
        if (check(cur, ct)) target = cur;
        else if (target) break;
      }
      if (target && target !== clone && textOf(target).length <= maxLen) target.remove();
    };
    for (const el of [...clone.querySelectorAll('[data-icon*="archive" i], [data-testid*="archive" i]')]) {
      dropTight(el, 60, (_c, ct) => !ct || ARCHIVE_EXACT.test(ct) || !stripKnown(ct));
    }
    for (const el of [...clone.querySelectorAll('button, [role="button"], [role="row"], [role="listitem"]')]) {
      const ct = textOf(el);
      if (ct && ct.length <= 60 && ARCHIVE_EXACT.test(ct)) el.remove();
    }
    for (const el of [...clone.querySelectorAll('[data-testid*="empty" i]')]) {
      dropTight(el, 120, (_c, ct) => !ct || !stripKnown(ct));
    }
    for (const el of [...clone.querySelectorAll('[data-icon="lock-small"]')]) {
      dropTight(el, 160, (_c, ct) => !ct || !stripKnown(ct));
    }
    const rest = stripKnown(textOf(clone));
    return rest === '';
  };
  let rows = [];
  for (const s of S.chatRow) { rows = [...pane.querySelectorAll(s)]; if (rows.length) break; }
  if (!rows.length) {
    if (pane.querySelector('progress, [role="progressbar"], [data-testid*="loading" i], [data-testid*="sync" i]')) {
      return { ok: false, reason: 'loading', filtered };
    }
    if (isEmptyOrArchivedPane(rows)) return { ok: false, reason: 'empty', filtered };
    return { ok: false, reason: 'unrecognized', filtered };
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
    if (opts.reply || opts.includePreview) {
      // 群里别人发的最后一条，预览前面有「发送人: 」（发送人和冒号是单独的一段；中文界面可能是全角「：」）。头像是照片的群只能这样认出来
      // 排除整条预览本身就是单个冒号的情况，避免私聊误判
      const prev = titled.slice(1).find((t) => t !== name) || '';
      const hasSender = ${SENDER_FN};
      chat.sender = hasSender(texts, name, prev);
      if (opts.reply) {
        // 待回复用：最后一条是不是自己发的（预览前面有发送状态的勾），和这条消息过了多少分钟（只算下限）
        const icons = [...row.querySelectorAll('[data-icon]')].map((el) => el.getAttribute('data-icon') || '');
        for (const n of icons) if (n && iconNames.size < 30) iconNames.add(n.slice(0, 40));
        chat.out = icons.some((n) => TICK.test(n));
        chat.age = ageOf(time);
        // 预览文字（客户最后一句），待回复页的第二行用，只在本机
        chat.last = prev.slice(0, 120);
      }
      if (opts.includePreview) {
        chat.preview = prev.length > 100 ? prev.slice(0, 100) + '…' : prev;
      }
    }
    chats.push(chat);
  }
  if (!chats.length) {
    if (rows.length <= 2 && isEmptyOrArchivedPane(rows)) return { ok: false, reason: 'empty', filtered };
    return { ok: false, reason: 'unrecognized', filtered };
  }
  const out = { ok: true, chats, filtered, unrecognized, total: rows.length };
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
  if (!wc || wc.isDestroyed()) return { ok: false, reason: 'destroyed' };
  if (wc.isLoading()) return { ok: false, reason: 'loading' };
  const res = await runIsolated(wc, LIST_CODE({ includePreview: !!includePreview, reply: !!reply }), { timeout: TIMEOUTS.short, caller: 'readChatList' });
  const out = !res.ok
    ? { ok: false, reason: res.timeout ? 'timeout' : res.destroyed ? 'destroyed' : 'error' }
    : (res.value && typeof res.value === 'object' ? res.value : { ok: false, reason: 'unrecognized' });
  if (!wc.isDestroyed()) {
    try { isolatedObserver?.onChatList?.(wc, out); } catch {}
  }
  return out;
}

// 「待回复」网页号首屏唯一同名私聊行的纯只读定位脚本（shen 2026-12-15 事项 757 C5 授权）。
// 只读布局与命中信息，返回仅含坐标与原因码，严禁带回任何名字、号码或聊天文字。
const QUICK_ROW_CODE = ({ key = '' } = {}) => `((S, KEY) => {
  if (document.visibilityState !== 'visible') return { ok: false, reason: 'hidden' };
  const pick = (list) => { for (const s of list) { const el = document.querySelector(s); if (el) return el; } return null; };
  const side = document.querySelector('#side');
  const pane = pick(S.chatPane);
  if (!side || !pane) return { ok: false, reason: 'no_list' };
  for (const el of document.querySelectorAll('#initial_startup, #startup, progress, [role="progressbar"]')) {
    const br = el.getBoundingClientRect();
    if (br.width > 0 && br.height > 0) return { ok: false, reason: 'loading' };
  }
${FILTER_SNIPPET}
  if (filtered) return { ok: false, reason: 'filtered' };
  for (const el of document.querySelectorAll('[role="dialog"], [data-animate-modal-popup], [data-animate-modal-backdrop]')) {
    const br = el.getBoundingClientRect();
    if (br.width > 0 && br.height > 0) return { ok: false, reason: 'dialog' };
  }
  if ((pane.scrollTop || 0) > 4) return { ok: false, reason: 'not_top' };
  let rows = [];
  for (const s of S.chatRow) { rows = [...pane.querySelectorAll(s)]; if (rows.length) break; }
  if (!rows.length) return { ok: false, reason: 'no_rows' };
  const nums = rows.map((r) => /^list-item-(\\d+)$/.exec(r.getAttribute('data-testid') || '')).filter(Boolean);
  if (nums.length && !nums.some((m) => m[1] === '0')) return { ok: false, reason: 'not_top' };
  const quickKeyOf = ${quickKeyOf.toString()};
  if (!KEY) return { ok: false, reason: 'none' };
  const firstTitled = (row) => {
    for (const el of row.querySelectorAll(S.titled)) {
      const v = el.getAttribute('title') || '';
      if (v) return { el, title: v };
    }
    return null;
  };
  const matches = [];
  for (let i = 0; i < rows.length; i += 1) {
    const ft = firstTitled(rows[i]);
    if (ft && quickKeyOf(ft.title) === KEY) matches.push({ row: rows[i], titleEl: ft.el, name: ft.title, idx: i });
  }
  if (matches.length === 0) return { ok: false, reason: 'none' };
  if (matches.length >= 2) return { ok: false, reason: 'dup' };
  const hitMatch = matches[0];
  const row = hitMatch.row;
  if (row.querySelector(S.groupIcon)) return { ok: false, reason: 'group' };
  const leafTexts = [...row.querySelectorAll('span, div')]
    .filter((el) => el.children.length === 0)
    .map((el) => (el.textContent || '').trim())
    .filter(Boolean);
  const titled = [...row.querySelectorAll(S.titled)].map((el) => el.getAttribute('title') || '').filter(Boolean);
  const prev = titled.slice(1).find((t) => t !== hitMatch.name) || '';
  const hasSender = ${SENDER_FN};
  if (hasSender(leafTexts, hitMatch.name, prev)) return { ok: false, reason: 'group' };
  const pr = pane.getBoundingClientRect();
  const vis = {
    left: Math.max(pr.left, 0),
    top: Math.max(pr.top, 0),
    right: Math.min(pr.right, innerWidth),
    bottom: Math.min(pr.bottom, innerHeight),
  };
  if (vis.right <= vis.left || vis.bottom <= vis.top) return { ok: false, reason: 'offscreen' };
  const r = row.getBoundingClientRect();
  if (r.top < vis.top - 1 || r.bottom > vis.bottom + 1 || r.height < 24 || r.width < 120) {
    return { ok: false, reason: 'offscreen' };
  }
  const t = hitMatch.titleEl.getBoundingClientRect();
  if (!t || t.width < 8 || t.height <= 0) return { ok: false, reason: 'no_title' };
  const x = t.left + Math.min(t.width / 2, 48);
  const y = t.top + t.height / 2;
  if (x < r.left || x > r.right || y < r.top || y > r.bottom || x < vis.left || x > vis.right || y < vis.top || y > vis.bottom) {
    return { ok: false, reason: 'no_title' };
  }
  const hit = document.elementFromPoint(x, y);
  if (!hit || !row.contains(hit) || !pane.contains(hit)) return { ok: false, reason: 'covered' };
  const bad = hit.closest('button, a[href], input, textarea, [contenteditable="true"], [aria-haspopup], [data-icon*="down" i]');
  if (bad && row.contains(bad)) return { ok: false, reason: 'covered' };
  return { ok: true, x, y, iw: innerWidth, ih: innerHeight, top: r.top, h: r.height, idx: hitMatch.idx };
})(${JSON.stringify(SELECTORS)}, ${JSON.stringify(String(key || ''))})`;

async function findQuickRow(wc, { key = '', timeout = 800 } = {}) {
  if (!wc || wc.isDestroyed()) return { ok: false, reason: 'destroyed' };
  if (wc.isLoading()) return { ok: false, reason: 'loading' };
  const k = String(key || '').slice(0, 120);
  if (!k) return { ok: false, reason: 'none' };
  const res = await runIsolated(wc, QUICK_ROW_CODE({ key: k }), { timeout, caller: 'findQuickRow' });
  if (!res.ok) return { ok: false, reason: res.timeout ? 'timeout' : res.destroyed ? 'destroyed' : 'error' };
  const v = res.value;
  if (!v || typeof v !== 'object') return { ok: false, reason: 'error' };
  if (v.ok === true) {
    const nums = [v.x, v.y, v.iw, v.ih, v.top, v.h, v.idx];
    if (!nums.every(Number.isFinite) || v.iw <= 0 || v.ih <= 0 || v.idx < 0) return { ok: false, reason: 'error' };
    return { ok: true, x: v.x, y: v.y, iw: v.iw, ih: v.ih, top: v.top, h: v.h, idx: v.idx };
  }
  const reason = typeof v.reason === 'string' ? v.reason.slice(0, 32) : 'error';
  return { ok: false, reason };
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
// AI 接口和 CRM 采集可以多读一些（最多 50 条，总共最多 40000 字），见 readOpenChat 的 max
const MAX_MSGS = 20;
const MAX_MSGS_LIMIT = 50;
// 译文显示在消息下面时另外带回「屏幕上看得到的消息」（vis，上下各多算一屏）：往上翻到更早的记录时，
// 存过的译文、「翻译」按钮也放得上（最后 20 条那份照旧给翻译栏用）。最多 50 条，总共最多 40000 字
const MAX_VIS = 50;
const PIC_URL_MAX = 2000; // 头像地址最多这么长（平时三四百个字符）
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
// 递归提取元素文字，并将 WhatsApp 渲染成 <img alt="..."> 的 emoji（含嵌套在 <span> 内）拼回原文
function textWithEmoji(el) {
  if (!el) return '';
  if (el.nodeType === 3) return el.nodeValue || '';
  if (el.nodeType === 1 && el.tagName === 'IMG') return el.getAttribute('alt') || '';
  let s = '';
  for (const ch of el.childNodes) {
    if (ch.nodeType === 3) s += ch.nodeValue || '';
    else if (ch.nodeType === 1) s += ch.tagName === 'IMG' ? (ch.getAttribute('alt') || '') : textWithEmoji(ch);
  }
  return s;
}
// 顶栏里对方的头像（客户头像用，见 crm/avatar.js）：和标题、消息在同一次执行里读，只读 img 的地址，不下载、不点开。
// 只有收到的消息证明了这是谁的对话才给：单聊，收到的消息正好只有一个发送人名字，而且就是标题（只有自己发的消息时不给）。
// 返回 null（这次不能断定：群、认不准、图片还在加载）、''（没有照片，是默认图标）、'blob:' / 'data:'（只说是哪种）或图片地址
const HEAD_PIC_CODE = `
  const headPic = () => {
    const head = t && t.closest('header');
    if (!head || !oneToOne || senders.size !== 1) return null;
    // 名字前面的第一张图；名字里的、名字后面的、表情都不算
    const emoji = (x) => /emoji/i.test(String(x.className || '')) || /\\p{Extended_Pictographic}|\\p{Regional_Indicator}/u.test(x.getAttribute('alt') || '');
    const x = [...head.querySelectorAll('img')].find((i) => !t.contains(i) && (t.compareDocumentPosition(i) & 2) && !emoji(i));
    if (!x) return '';
    // 换对话时新图还没到，页面上可能还画着上一张：地址和画出来的不是同一张就不要
    const w = x.naturalWidth;
    const h = x.naturalHeight;
    if (!x.complete || !x.src || x.currentSrc !== x.src || w < 24 || h < 24 || Math.abs(w - h) > Math.max(w, h) * 0.05) return null;
    const local = /^(blob|data):/.exec(x.src);
    if (local) return local[0];
    return x.src.length <= ${PIC_URL_MAX} ? x.src : null;
  };`;
// pic：另外带回顶栏头像的地址，只有 CRM 读正在看的对话时才开；不开时读到的和以前完全一样
const readChatCode = (max = MAX_MSGS, vis = false, pic = false) => `(() => {
  const parsePre = ${parsePre.toString()};
  const textWithEmoji = ${textWithEmoji.toString()};
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, title: SELECTORS.chatTitle, msg: SELECTORS.message, body: SELECTORS.messageBody, text: SELECTORS.messageText, skip: SELECTORS.messageSkip, meta: SELECTORS.messageMeta, mIn: SELECTORS.messageIn, mOut: SELECTORS.messageOut, bubble: SELECTORS.bubble, tick: SELECTORS.messageTick, voice: SELECTORS.voiceMark, img: SELECTORS.imageMark, imgNot: SELECTORS.imageNot, imgSkip: SELECTORS.imageSkip, mkVoice: SELECTORS.markVoice, mkFile: SELECTORS.markFile, mkVideo: SELECTORS.markVideo, mkImage: SELECTORS.markImage, loggedIn: SELECTORS.loggedIn, qr: SELECTORS.needsQr })};
  const first = (root, list) => { for (const s of list) { const el = root.querySelector(s); if (el) return el; } return null; };
  const main = document.querySelector(S.main);
  // 没打开对话：还停在二维码页（没登录）时单独说，翻译页提示“扫码登录后可用”
  if (!main) return { ok: false, why: !first(document, S.loggedIn) && first(document, S.qr) ? 'qr' : 'nochat' };
  // 切对话过渡态 DOM 同时存在 >=2 个顶层 JID 时严格 fail-closed，避免跨客混读与别名串写
  const topIds = new Set();
  for (const el of main.querySelectorAll('[data-id]')) {
    if (el.parentElement && el.parentElement.closest('[data-id]')) continue;
    const m = /^(?:true|false)_([^_]+@(?:c\\.us|s\\.whatsapp\\.net|g\\.us|lid))_/.exec(el.getAttribute('data-id') || '');
    if (m) topIds.add(m[1]);
  }
  // 例外：正好两个编号，一个是手机号的、一个是隐私编号（老客户的私聊常这样）。先照常读，带回 pair，
  // 主进程（readOpenChat）去 WhatsApp 本地数据核对是同一个人才放行，核对不了一律按 mixed 处理
  let pair = null;
  if (topIds.size === 2) {
    const ids = [...topIds];
    const PN = /^([1-9]\\d{7,14})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/;
    const LID = /^(\\d{5,25})(?::\\d+)?@lid$/;
    const p0 = PN.exec(ids[0]); const l1 = LID.exec(ids[1]);
    const p1 = PN.exec(ids[1]); const l0 = LID.exec(ids[0]);
    if (p0 && l1) pair = { pn: p0[1], lid: l1[1] + '@lid' };
    else if (p1 && l0) pair = { pn: p1[1], lid: l0[1] + '@lid' };
  }
  if (topIds.size > 1 && !pair) return { ok: false, why: 'mixed' };
  const chat = topIds.size === 1 ? [...topIds][0] : '';
  const t = first(main, S.title);
  const title = t ? String(t.getAttribute('title') || textWithEmoji(t) || '').trim().slice(0, 100) : '';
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
  // 没有正文块的（没写说明文字的图片、视频）：气泡右下角的时间、视频时长也是 span[dir]，不能当成文字
  const CLOCK = /^(?:(?:上午|下午|晚上|凌晨)\\s*)?\\d{1,2}[:.]\\d{2}(?:\\s?[ap]\\.?\\s?m\\.?)?$/i;
  const textOf = (n) => {
    const body = first(n, S.body) || (n.matches('[data-pre-plain-text]') ? n : null);
    const t = body ? parsePre(body.getAttribute('data-pre-plain-text')) : null;
    const root = body || n;
    for (const sel of S.text) {
      for (const sp of root.querySelectorAll(sel)) {
        if (sp.closest(S.skip) || sp.closest(S.meta)) continue;
        const v = String(sp.textContent || '');
        if (!body && CLOCK.test(v.trim())) continue;
        if (v.trim()) return { text: v, t, pre: body ? body.getAttribute('data-pre-plain-text') || '' : '', el: sp };
      }
    }
    let text = '';
    if (body) {
      const c = body.cloneNode(true);
      for (const x of c.querySelectorAll(S.skip)) x.remove();
      text = String(c.textContent || '').trim();
    }
    return { text, t, pre: body ? body.getAttribute('data-pre-plain-text') || '' : '', el: body };
  };
  const hash = (str) => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return h.toString(36); };
  const chatPart = 'chat:' + title.replace(/_/g, ' ');
  // 发送人名字（data-pre-plain-text 里冒号前那段）只在这里用来认方向，不带出隔离环境
  const norm = (v) => String(v || '').normalize('NFKC').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufe0e\\ufe0f]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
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
  // 两个编号又像群：不认
  if (pair && group) return { ok: false, why: 'mixed' };
  // 能不能断定是和标题那个人的单聊：收到的消息只有标题这个人发的（或者还没有收到的）。
  // 有一个发送人不是标题，就可能是群（群里只有一个人说过话），不能按标题去找联系人的号码；
  // 有认不准收发的消息（guess）也不算，那些消息里可能就有群里别人发的
  const oneToOne = !group && !top.some((e) => e.out === false && e.guess) && (senders.size === 0 || (senders.size === 1 && senders.has(norm(title))));
  // 一条都没有：没有标题也没有消息行，多半是没点开对话（右边是空白页）；有标题就是空对话；
  // 若全部行仅为日期分隔、端到端加密提示、加载占位或纯媒体过渡态，返回 loading / transitional 而非 nomatch
  if (!top.length) {
    const rowEls = [...main.querySelectorAll('[role="row"]')].filter((r) => !r.closest('header, footer'));
    const rows = rowEls.length;
    if (!t && !rows) return { ok: false, why: 'nochat' };
    if (!rows) return { ok: true, title, chat, msgs: [] };
    const hasLoading = rowEls.some((r) => r.querySelector('progress, [role="progressbar"], [data-testid*="loading" i], [data-testid*="placeholder" i], [data-testid*="skeleton" i], [data-icon*="spinner" i]')
      || /^(loading messages|正在加载消息|正在載入訊息)/i.test(String(r.textContent || '').trim()));
    const MON = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    const DATE_ROW = new RegExp('^(today|yesterday|今天|昨天|前天|heute|gestern|hoy|ayer|aujourd[\\'’]hui|hier|(?:星期|周)[一二三四五六日天]|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\\\\d{1,4}[\\\\/.-]\\\\d{1,2}[\\\\/.-]\\\\d{1,4}|(?:\\\\d{4}年)?\\\\d{1,2}月\\\\d{1,2}日|' + MON + '\\\\s+\\\\d{1,2}(?:,\\\\s*\\\\d{4})?|\\\\d{1,2}\\\\s+' + MON + '(?:\\\\s+\\\\d{4})?)$', 'i');
    const SYSTEM_ROW = /end-to-end encrypted|waiting for this message|端到端加密|端對端加密|正在等待此消息|等待此消息|等待此訊息|cifrados de extremo a extremo|chiffrés de bout en bout|ende-zu-ende-verschlüsselt|商业账号|商業帳號|business account|cuenta de empresa|unternehmenskonto|compte professionnel|\\bmeta\\b|限时消息|限時訊息|disappearing messages|创建了|建立了|created group|security code|安全代码|安全碼|消息已删除|訊息已刪除|删除了(?:此|这条)消息|(?:已刪除|刪除了)(?:此|這則)訊息|message was deleted|deleted this message|语音通话|视频通话|voice call|video call/i;
    const isTransitionalRow = (r) => {
      const txt = String(r.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!txt || DATE_ROW.test(txt)) return true;
      if (r.querySelector('[data-icon="lock-small"], [data-testid*="e2e" i], [data-testid*="encryption" i], [data-testid*="waiting" i], progress, [role="progressbar"], [data-testid*="loading" i], [data-testid*="placeholder" i], [data-testid*="skeleton" i], [data-icon*="business" i], [data-testid*="system" i], [data-testid*="notification" i], [data-icon*="disappearing" i], [data-icon*="recall" i], [data-icon*="call" i]')) return true;
      if (SYSTEM_ROW.test(txt)) return true;
      if (r.querySelector('video, audio, canvas, [data-icon*="media" i], [data-icon*="download" i], [data-icon*="document" i], [data-icon*="sticker" i], [data-icon*="audio" i], [data-icon*="ptt" i]')) {
        return true;
      }
      if (r.querySelector('img')) {
        const stripped = txt
          .replace(/(?:(?:上午|下午|晚上|凌晨)\\s*)?\\d{1,2}:\\d{2}(?:\\s?[ap]\\.?m\\.?)?/gi, '')
          .replace(/\\b\\d+(?:\\.\\d+)?\\s?(?:kb|mb|gb|b)\\b/gi, '')
          .trim();
        if (!stripped) return true;
      }
      return false;
    };
    if (rowEls.every(isTransitionalRow)) {
      return { ok: false, why: hasLoading ? 'loading' : 'transitional', title };
    }
    return { ok: false, why: 'nomatch', title }; // 标题照样带回去：换到读不出的对话时，翻译页至少跟着换（见 floatcore.js 的 readFailed）
  }
  // 带文字的消息（收到的、自己发的）是哪种媒体：'voice' | 'file' | 'video' | 'image'，是媒体但分不清是 'other'，纯文字是 ''。
  // own(选择器)：这条消息自己的元素（引用块、软件自己加的块不算）；el：文字所在的元素；skipImg：表情、小头像
  const mediaOf = (own, el, skipImg) => {
    // 旧版的引用块没有标记，只有里面的文字带 quoted-mention：整块不算
    const mine = (sel) => own(sel).filter((x) => { const b = x.closest('[role="button"]'); return !b || !b.querySelector('.quoted-mention'); });
    if (mine(S.mkVoice).length) return 'voice';
    if (mine(S.mkFile).length) return 'file';
    // 只有播放图标、缩略图时，可能是链接预览、广告卡片：缩略图那一块（不含消息文字的最外一层）里有标题、网址这些字。
    // 媒体那一块只会有时长、大小、「HD」「GIF」「已转发」；图标里 svg 的 title 不是看得见的字
    const words = (x) => {
      if (x.nodeType === 3) return x.nodeValue || '';
      if (x.nodeType !== 1 || /^(svg|style|script)$/i.test(x.tagName) || x.matches(S.imgSkip) || x.matches(S.meta) || x.matches('[data-testid="author"]')) return '';
      return [...x.childNodes].map(words).join(' ');
    };
    const card = (x) => {
      let b = x;
      while (b.parentElement && !b.parentElement.contains(el) && !b.parentElement.matches(S.msg)) b = b.parentElement;
      return /\\p{L}/u.test(words(b).replace(/\\b(?:HD|GIF|[kKMG]?B)\\b|(?:已|多次)*(?:转发|轉寄|轉發)(?:多次)?|forwarded(?: many times)?/gi, ''));
    };
    if (mine(S.mkVideo).some((x) => !card(x))) return 'video';
    if (mine(S.mkImage).length) return 'image';
    // 只有一张图，没有「打开图片」这类标记：是媒体，说不准是哪种
    return mine(S.img).some((x) => !skipImg(x) && !card(x)) ? 'other' : '';
  };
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
    if (voice) return { id, out, text: '', t: r.t, voice: 0, ...raw };
    // 客户发来的图片（识图用）：图片不在引用块里、不是正文里的表情、不是小头像；有视频、动图、文件、贴纸标记的不算。
    // 和语音一样要有页面上的编号；说明文字照常是 text
    const small = (x) => {
      const w = Math.max(x.getBoundingClientRect().width, x.naturalWidth || 0, Number(x.getAttribute('width')) || 0);
      return w > 0 && w < 64;
    };
    const emoji = (x) => x.tagName === 'IMG' && (/emoji/i.test(String(x.className || '')) || !!x.closest('span.selectable-text, [data-testid*="selectable-text"]'));
    const own = (sel) => [...n.querySelectorAll(sel)].filter((x) => !x.closest(S.imgSkip));
    const img = !out && /^((true|false)_|[0-9A-Fa-f]{16,}$)/.test(domId || '') && !own(S.imgNot).length && own(S.img).some((x) => !emoji(x) && !small(x));
    const media = text ? mediaOf(own, r.el, (x) => emoji(x) || small(x)) : '';
    return { id, out, text, t: r.t, ...(img ? { img: 1 } : {}), ...(media ? { media } : {}), ...raw };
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
  let flatScroller = null;
  const last = top[top.length - 1].n;
  for (let sc = last.parentElement; sc && sc !== main; sc = sc.parentElement) {
    const cs = getComputedStyle(sc);
    if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') continue;
    if (sc.scrollHeight > sc.clientHeight + 4) {
      const dist = cs.flexDirection === 'column-reverse' ? Math.abs(sc.scrollTop) : sc.scrollHeight - sc.clientHeight - sc.scrollTop;
      const gap = last.getBoundingClientRect().bottom - sc.getBoundingClientRect().bottom;
      bottom = dist <= 120 && gap <= 120;
      scroller = sc;
      break;
    }
    if (!flatScroller && sc.clientHeight > 0) flatScroller = sc;
  }
  if (!scroller && flatScroller) {
    const gap = last.getBoundingClientRect().bottom - flatScroller.getBoundingClientRect().bottom;
    bottom = gap <= 120;
    scroller = flatScroller;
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
  return { ok: true, title, chat, group, oneToOne, msgs, bottom, pair, vis };` : `${pic ? HEAD_PIC_CODE : ''}
  return { ok: true, title, chat, group, oneToOne, msgs, bottom, pair${pic ? ', pic: headPic()' : ''} };`}
})()`;
const READ_CHAT_CODE = readChatCode(MAX_MSGS);
const READ_CHAT_VIS_CODE = readChatCode(MAX_MSGS, true);
const READ_CHAT_MAX_CODE = readChatCode(MAX_MSGS_LIMIT);
const READ_CHAT_PIC_CODE = readChatCode(MAX_MSGS_LIMIT, false, true);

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

const MEDIA_KINDS = ['voice', 'file', 'video', 'image', 'other']; // readChatCode 的 mediaOf
const cleanMsgs = (list, n) => (Array.isArray(list) ? list : []).filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string').slice(-n)
  .map((m) => ({ id: m.id.slice(0, 300), out: m.out === true, text: m.text.slice(0, 4000), t: cleanTime(m.t), ...(m.voice === 0 && m.out !== true ? { voice: 0 } : {}),
    ...(m.img === 1 && m.out !== true && m.voice !== 0 ? { img: 1 } : {}),
    ...(MEDIA_KINDS.includes(m.media) && m.text ? { media: m.media } : {}),
    ...(typeof m.raw === 'string' && m.raw ? { raw: m.raw.slice(0, 300) } : {}) }));

const cleanRead = (r, n) => ({ ok: true, title: typeof r.title === 'string' ? r.title.slice(0, 100) : '', chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '', group: r.group === true, oneToOne: r.oneToOne === true,
  msgs: cleanMsgs(r.msgs, n), bottom: typeof r.bottom === 'boolean' ? r.bottom : null });

// 一个私聊里同时有手机号编号（@c.us）和隐私编号（@lid）：页面带回 pair（{ pn, lid }），这里核对是不是同一个人。
// 只认 lookupPeerPhone 走 lid:pair 查到的、而且号码一样的；别的结果（不一样、查不到、没有库、超时、出错）都当成认不出，
// 照旧按 mixed 拒绝（切对话过渡时页面上可能同时有两个人的消息，不能串）。消息编号一律不改（来财按编号去重）。
// 核对结果按「页面|号码|隐私编号」记一会儿：是同一个人 10 分钟，不是 60 秒，超时出错 15 秒，最多 300 条；
// 同一对正在查时只查一次。读对话最多等 PAIR_WAIT_MS，没查完这次按 mixed，查完的结果留给下一次读
const PAIR_TTL = Object.freeze({ yes: 10 * 60 * 1000, no: 60 * 1000, err: 15 * 1000 });
const PAIR_MAX = 300;
const PAIR_WAIT_MS = 1500;
const pairCache = new Map(); // key -> { v: 'yes' | 'no' | 'err', until }
const pairFlight = new Map(); // key -> Promise<'yes' | 'no' | 'err'>
const wcKeys = new WeakMap();
let wcSeq = 0;
const wcKey = (wc) => {
  if (Number.isInteger(wc.id)) return `id${wc.id}`;
  let k = wcKeys.get(wc);
  if (!k) { wcSeq += 1; k = `w${wcSeq}`; wcKeys.set(wc, k); }
  return k;
};
const cleanPair = (p) => (p && typeof p === 'object'
  && typeof p.pn === 'string' && /^[1-9]\d{7,14}$/.test(p.pn)
  && typeof p.lid === 'string' && /^\d{5,25}@lid$/.test(p.lid) ? { pn: p.pn, lid: p.lid } : null);
// 消息编号里的对方只能是这一对里的（手机号的设备后缀、@s.whatsapp.net 也算），没有前缀的编号不算。
// 最后几条可能只有其中一种（更早的在页面上、没读进来）
const pairMsgsOk = (msgs, pair) => msgs.every((m) => {
  const x = /^(?:true|false)_([^_]+)_/.exec(m.id);
  if (!x) return false;
  const pn = /^([1-9]\d{7,14})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/.exec(x[1]);
  const lid = /^(\d{5,25})(?::\d+)?@lid$/.exec(x[1]);
  return (!!pn && pn[1] === pair.pn) || (!!lid && `${lid[1]}@lid` === pair.lid);
});
const pairVerdict = (r, pair) => {
  if (r && r.why === 'lid:pair' && r.digits === pair.pn) return 'yes';
  const why = r && typeof r.why === 'string' ? r.why : '';
  if (!why || why === 'timeout' || why === 'loading' || why === 'bad' || why.startsWith('error')) return 'err';
  return 'no';
};
// 返回 'yes'（核对过是同一个人）、'no'、'err'（超时、出错），等不到 waitMs 返回 'pending'（查还在跑，查完记进缓存）
const pairKey = (wc, pair) => `${wcKey(wc)}|${pair.pn}|${pair.lid}`;
async function pairState(wc, pair, title, waitMs = PAIR_WAIT_MS) {
  const key = pairKey(wc, pair);
  const hit = pairCache.get(key);
  if (hit) {
    if (hit.until > Date.now()) return hit.v;
    pairCache.delete(key);
  }
  let p = pairFlight.get(key);
  if (!p) {
    p = (async () => {
      let r = null;
      try { r = await lookupPeerPhone(wc, { pair, title }); } catch { r = null; }
      const v = pairVerdict(r, pair);
      pairCache.delete(key);
      pairCache.set(key, { v, until: Date.now() + PAIR_TTL[v] });
      while (pairCache.size > PAIR_MAX) pairCache.delete(pairCache.keys().next().value);
      return v;
    })().finally(() => pairFlight.delete(key));
    pairFlight.set(key, p);
  }
  let timer = null;
  const late = new Promise((ok) => { timer = setTimeout(() => ok('pending'), Math.max(0, Number(waitMs) || 0)); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}
// 页面读到的一份（readOpenChat 或 takeChatSnaps 的）带 pair 时：核对过是同一个人返回 'yes' 和放行的结果
// （chat 换成手机号的对话编号，带上 pair，消息编号不动），否则返回核对结果（'no' / 'err' / 'pending'）
async function checkPairRead(wc, raw, base, waitMs) {
  const pair = cleanPair(raw.pair);
  if (!pair || base.chat || base.group || !pairMsgsOk([...base.msgs, ...(base.vis || [])], pair)) return { v: 'no' };
  const v = await pairState(wc, pair, base.title, waitMs);
  return v === 'yes' ? { v, key: pairKey(wc, pair), read: { ...base, chat: `${pair.pn}@c.us`, pair } } : { v, key: pairKey(wc, pair) };
}

// max：最多读几条（默认 20，最多 50；CRM 采集读 50 条）。只读页面上已经显示出来的消息，不滚动。
// vis：另外带回屏幕上看得到的消息（只在默认的 20 条时有，译文显示在消息下面用）
// pic：另外带回顶栏头像的地址（pic，见 HEAD_PIC_CODE），默认不带；和 vis 不能一起用
// pairWaitMs：手机号和隐私编号混在一起时最多等核对多久（见 pairState）
async function readOpenChat(wc, { max = MAX_MSGS, vis = false, pic = false, pairWaitMs = PAIR_WAIT_MS } = {}) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return { ok: false, why: 'loading' };
  const n = Number.isInteger(max) ? Math.min(Math.max(max, 1), MAX_MSGS_LIMIT) : MAX_MSGS;
  const withVis = vis === true && n === MAX_MSGS;
  const withPic = pic === true && !withVis;
  const code = withPic ? (n === MAX_MSGS_LIMIT ? READ_CHAT_PIC_CODE : readChatCode(n, false, true)) : withVis ? READ_CHAT_VIS_CODE : n === MAX_MSGS ? READ_CHAT_CODE : n === MAX_MSGS_LIMIT ? READ_CHAT_MAX_CODE : readChatCode(n);
  const res = await runIsolated(wc, code, { timeout: TIMEOUTS.short, caller: 'readOpenChat' });
  let out;
  if (!res.ok) {
    out = { ok: false, why: res.timeout ? 'timeout' : 'error' };
  } else {
    const r = res.value;
    if (!r || typeof r !== 'object' || !r.ok || !Array.isArray(r.msgs)) {
      const title = r && typeof r.title === 'string' ? r.title.slice(0, 100) : '';
      out = { ok: false, why: (r && r.why) || 'bad', ...(title ? { title } : {}) };
    } else {
      out = { ...cleanRead(r, n), ...(withVis ? { vis: cleanMsgs(r.vis, MAX_VIS) } : {}),
        ...(withPic ? { pic: typeof r.pic === 'string' ? r.pic.slice(0, PIC_URL_MAX) : null } : {}) };
      if (r.pair != null) {
        const got = await checkPairRead(wc, r, out, pairWaitMs);
        out = got.read || { ok: false, why: 'mixed' };
      }
    }
  }
  if (!wc.isDestroyed()) {
    try { isolatedObserver?.onOpenChat?.(wc, out); } catch {}
  }
  return out;
}

// CRM 采集：网页号只读打开着的那个对话（main.js 的 crmReadWeb，15 秒或 60 秒一次）。发完一条马上切到别的对话，
// 还没轮到读，切走以后这条在页面上就没有了，再也传不到来财（2026-12-10：回完客户 A 马上去回客户 B，A 的回复没传上去，
// 来财首页一直挂着 A「等你回复」）。所以在隔离环境里看着 #main，存几份「切走前的样子」：
//   - 对话里加了消息行（来了新消息、我们发出去一条）或改了消息正文：0.3 秒后读一份（和 CRM 采集一样的最后 50 条）
//   - 有还没存的变化时，在对话外面按下鼠标（点左边别的对话）、按快捷键或 Esc：马上先读一份，再让页面切走
// 鼠标悬停、往上翻历史（只加了按钮、图片，没加消息行）、输入框、顶栏和软件自己加的译文的变化都不算，不多读。
// 没有打开的对话时（刚登录、按 Esc 关掉了）看着整个页面，等 #main 出来马上接着看，不等下一次 CRM 读。
// 只读：不改页面、不点、不滚动、不拦事件。每个对话只留最新一份，最多 SNAP_MAX 个，每份带一个递增的编号 v。
// takeChatSnaps 只取比上次确认过的编号新的；主进程收进队列后 done() 确认（超时、出错没确认的下次再取）。
// 页面重新加载后编号从头来（epoch 换了），主进程跟着从头取。
const SNAP_MAX = 8;
const SNAP_DELAY_MS = 300;
const crmSnapCode = (epoch, since) => `(() => {
  let w = window.__wsCrmSnap;
  if (!w) {
    const SEL = ${JSON.stringify(SELECTORS.chatMain)};
    const MSG = ${JSON.stringify(SELECTORS.message)};
    const TEXT = ${JSON.stringify(SELECTORS.messageText.join(', '))};
    const read = () => ${READ_CHAT_MAX_CODE};
    w = window.__wsCrmSnap = { epoch: Math.random().toString(36).slice(2, 10), v: 0, main: null, dirty: false, t: 0, snaps: new Map() };
    w.save = () => {
      clearTimeout(w.t);
      w.t = 0;
      if (!w.dirty) return;
      w.dirty = false;
      let r = null;
      try { r = read(); } catch (_) { r = null; }
      if (!r || !r.ok || !Array.isArray(r.msgs) || !r.msgs.length) return;
      const key = (r.chat || '') + '|' + (r.title || '');
      w.v += 1;
      r.v = w.v;
      w.snaps.delete(key);
      w.snaps.set(key, r);
      while (w.snaps.size > ${SNAP_MAX}) w.snaps.delete(w.snaps.keys().next().value);
    };
    const el = (n) => (n && (n.nodeType === 1 ? n : n.parentElement)) || null;
    const isTr = (n) => { const e = el(n); return !!(e && e.closest('[data-wasw-tr]')); };
    const outside = (n) => { const e = el(n); return !e || !e.closest('header, footer'); };
    // 加了或去掉了消息行（本身或里面带 data-id 的元素）
    const rowNode = (n) => n.nodeType === 1 && !isTr(n) && (n.matches(MSG) || !!n.querySelector(MSG));
    // 改了消息正文（客户改了消息、展开「阅读更多」）
    const inText = (n) => { const e = el(n); return !!(e && !isTr(e) && e.closest(TEXT) && e.closest(MSG)); };
    const counts = (r) => outside(r.target) && ([...r.addedNodes, ...r.removedNodes].some(rowNode)
      || (r.type === 'characterData' ? inText(r.target) : [...r.addedNodes].some(inText)));
    w.inner = new MutationObserver((recs) => {
      if (!recs.some(counts)) return;
      w.dirty = true;
      if (!w.t) w.t = setTimeout(w.save, ${SNAP_DELAY_MS});
    });
    // #main 换了（切了对话）：改看新的。换之前没来得及存的，靠下面按下鼠标、按键时先存
    w.outer = new MutationObserver(() => { if (document.querySelector(SEL) !== w.main) w.bind(); });
    w.bind = () => {
      w.inner.disconnect();
      w.outer.disconnect();
      clearTimeout(w.t);
      w.t = 0;
      w.dirty = false;
      w.main = document.querySelector(SEL);
      if (w.main) w.inner.observe(w.main, { childList: true, subtree: true, characterData: true });
      // 有对话时只看它的父元素有没有换子元素；没有对话时看整个页面，等 #main 出来
      if (w.main && w.main.parentElement) w.outer.observe(w.main.parentElement, { childList: true });
      else if (document.body) w.outer.observe(document.body, { childList: true, subtree: true });
    };
    const inMain = (e) => { const t = e.target && e.target.nodeType === 1 ? e.target : null; return !!(t && w.main && w.main.contains(t)); };
    document.addEventListener('pointerdown', (e) => { if (w.dirty && !inMain(e)) w.save(); }, true);
    document.addEventListener('mousedown', (e) => { if (w.dirty && !inMain(e)) w.save(); }, true);
    document.addEventListener('keydown', (e) => { if (w.dirty && (!inMain(e) || e.ctrlKey || e.metaKey || e.altKey || e.key === 'Escape')) w.save(); }, true);
    w.bind();
  }
  if (document.querySelector(${JSON.stringify(SELECTORS.chatMain)}) !== w.main) w.bind();
  const since = w.epoch === ${JSON.stringify(String(epoch))} ? ${Math.max(0, Math.floor(Number(since) || 0))} : 0;
  return { epoch: w.epoch, snaps: [...w.snaps.values()].filter((r) => r.v > since) };
})()`;

// 每个页面上次确认收进队列的编号：{ epoch, v }
const snapSeen = new WeakMap();
// 带 pair、还核对不出的那几份：每一对（页面|号码|隐私编号）连着留了几次
const PAIR_HOLD_MAX = 3;
const pairHolds = new Map();
// 取 crmSnapCode 存下的、还没确认过的几份（第一次调用时开始看着），格式和 readOpenChat 读到的一样。
// 返回 { reads, done }：收进队列以后调 done()，下次就不再给这几份；没调 done（超时、出错）下次照样给。读不了 reads 是 []
// 带 pair 的几份（手机号和隐私编号混在一起）同样要核对过才给：核对过不是同一个人（或认不出）的丢掉并确认；
// 还在查、超时出错的先留着：别的几份照给，只确认到留着的最早那份之前（再给一次的，队列按消息编号去重）。
// 同一对连着留了 PAIR_HOLD_MAX 次还核对不出，就当认不出：丢掉并确认，别让一份卡住整个号。pairWaitMs 见 readOpenChat
async function takeChatSnaps(wc, { pairWaitMs = PAIR_WAIT_MS } = {}) {
  const none = { reads: [], done: () => {} };
  if (!wc || wc.isDestroyed() || wc.isLoading()) return none;
  const seen = snapSeen.get(wc) || { epoch: '', v: 0 };
  const res = await runIsolated(wc, crmSnapCode(seen.epoch, seen.v), { timeout: TIMEOUTS.short, caller: 'takeChatSnaps' });
  if (!res.ok) return none;
  const got = res.value;
  if (!got || typeof got !== 'object' || typeof got.epoch !== 'string' || !Array.isArray(got.snaps)) return none;
  const list = got.snaps.filter((r) => r && typeof r === 'object' && r.ok && Array.isArray(r.msgs) && Number.isSafeInteger(r.v)).slice(-SNAP_MAX);
  const top = list.reduce((m, r) => Math.max(m, r.v), got.epoch === seen.epoch ? seen.v : 0);
  const checked = await Promise.all(list.map(async (r) => {
    const base = cleanRead(r, MAX_MSGS_LIMIT);
    if (r.pair == null) return { v: 'plain', read: base };
    return checkPairRead(wc, r, base, pairWaitMs);
  }));
  const waiting = (x) => x.v === 'err' || x.v === 'pending';
  // 这次每一对留了几次（一次取只算一次）；核对出结果的清零
  for (const x of checked) if (x.key && !waiting(x)) pairHolds.delete(x.key);
  for (const key of new Set(checked.filter(waiting).map((x) => x.key))) {
    const n = (pairHolds.get(key) || 0) + 1;
    pairHolds.delete(key);
    if (n > PAIR_HOLD_MAX) continue; // 留够了：这次丢掉并确认，下回重新数
    pairHolds.set(key, n);
    while (pairHolds.size > PAIR_MAX) pairHolds.delete(pairHolds.keys().next().value);
  }
  const held = list.filter((r, i) => waiting(checked[i]) && pairHolds.has(checked[i].key)).map((r) => r.v);
  const ack = held.length ? Math.min(...held) - 1 : top;
  return {
    reads: checked.filter((x) => x.read).map((x) => x.read),
    done: () => {
      const cur = snapSeen.get(wc);
      if (!cur || cur.epoch !== got.epoch || cur.v < ack) snapSeen.set(wc, { epoch: got.epoch, v: ack });
    },
  };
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
  await runIsolated(wc, STOP_WATCH_CODE, { timeout: TIMEOUTS.short, caller: 'stopChatWatch' });
}

async function waitChatChange(wc, ms = 2000) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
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
    if (tr && el.closest('button, [data-wasw-pad], [data-wasw-warn]')) { out.tr = true; continue; }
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
// 译文末尾小铅笔的图形：拷自 src/icons/icons.js 的 pencil（Lucide），改图标两处一起改（scripts/check-icons.js 查两边一样）。
// 这段代码要放进 WhatsApp 网页里跑，那边没有 icons.js，所以拷一份
const PENCIL_D = ['M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z', 'm15 5 4 4'];
// 样式放在页面 head 里的一个 <style data-wasw-style>（全部拿掉时一起拿掉）。字号、圆角用软件的变量名，值由主进程从 fonts.css、tokens.css 读出来给。
// 颜色有浅、深两套（PAINT_CODE 里按 WhatsApp 原文的字色选一套，只换这一段样式文字）：深色那套是 Radix 的深色色阶，只给这一块用，软件自己的界面不做深色
const TR_CSS = (K) => [
  `[data-wasw-tr] { --hair: 1px; --fs-s: ${K.fsS}; --fs-m: ${K.fsM}; --r-s: ${K.rS}; display: block; margin-top: 6px; padding-top: 6px; border-top: var(--hair) solid ${K.line}; color: ${K.text}; font-size: var(--fs-m); font-weight: 400; line-height: 1.55; text-align: start; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }`,
  '@media (min-resolution: 2dppx) { [data-wasw-tr] { --hair: .5px; } }',
  `[data-wasw-tr] [data-wasw-bad] { color: ${K.bad}; }`,
  // 语音：转出来的原文在上（和文字消息的正文一样深），下面一道细线，再下面是译文
  '[data-wasw-tr][data-wasw-voice] { margin-top: 4px; padding-top: 0; border-top: 0; }',
  `[data-wasw-tr] [data-wasw-src] { color: ${K.strong}; padding-bottom: 6px; margin-bottom: 6px; border-bottom: var(--hair) solid ${K.line}; }`,
  '[data-wasw-tr] [data-wasw-src][data-wasw-solo] { padding-bottom: 0; margin-bottom: 0; border-bottom: 0; }',
  `[data-wasw-tr] [data-wasw-warn] { margin-top: 4px; padding: 3px 6px; border: var(--hair) solid ${K.warnLine}; border-radius: var(--r-s); background: ${K.warnBg}; color: ${K.warn}; font-size: var(--fs-s); line-height: 1.45; user-select: none; }`,
  `[data-wasw-tr] button { font-family: inherit; font-size: var(--fs-s); line-height: 16px; padding: 2px 8px; margin: 0; border: 0; border-radius: var(--r-s); cursor: pointer; vertical-align: baseline; white-space: nowrap; background: ${K.btn}; color: ${K.strong}; }`,
  `[data-wasw-tr] button:hover { background: ${K.btnHover}; }`,
  `[data-wasw-tr] button:focus-visible { outline: 2px solid ${K.focus}; }`,
  '[data-wasw-tr] button:disabled { cursor: default; }',
  // 译文末尾的小铅笔（点了弹编辑小窗）：平时藏着但占着位置（译文不跳），鼠标移到这条消息上、键盘移到它上面、它的小窗开着时显示。颜色只用 look 里的
  `[data-wasw-tr] button[data-wasw-edit] { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin: 0 0 0 4px; padding: 0; vertical-align: -5px; background: transparent; color: ${K.text}; visibility: hidden; }`,
  `[data-wasw-tr] button[data-wasw-edit]:hover { background: ${K.btnHover}; color: ${K.strong}; }`,
  '[data-id]:hover [data-wasw-tr] button[data-wasw-edit], [data-wasw-tr] button[data-wasw-edit]:focus-visible, [data-wasw-tr] button[data-wasw-edit][aria-expanded="true"] { visibility: visible; }',
  '[data-wasw-tr] button[data-wasw-edit] svg { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }',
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
    for (const d of ${JSON.stringify(PENCIL_D)}) {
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
    const sig = [e.k, e.t, e.b, e.h, e.c || 0, e.o ? 1 : 0, e.w || '', e.s || ''].join('|');
    if (node && node.getAttribute('data-sig') === sig) continue;
    if (!node) {
      node = document.createElement('div');
      node.setAttribute('data-wasw-tr', '');
      node.setAttribute('dir', 'auto');
    }
    node.setAttribute('data-sig', sig);
    const kids = [];
    // 语音转出来的原文（s）：先原文，再译文；只有原文（中文语音不用翻）时下面不画线
    if (e.s) {
      node.setAttribute('data-wasw-voice', '');
      const src = document.createElement('div');
      src.setAttribute('data-wasw-src', '');
      if (e.k === 'done' && !e.t) src.setAttribute('data-wasw-solo', '');
      src.textContent = String(e.s);
      kids.push(src);
    } else if (node.hasAttribute('data-wasw-voice')) node.removeAttribute('data-wasw-voice');
    if (e.k === 'done') {
      if (e.t) kids.push(String(e.t), pencil(e.h, !!e.o));
      if (e.w) {
        const wn = document.createElement('div');
        wn.setAttribute('data-wasw-warn', '');
        wn.textContent = String(e.w);
        kids.push(wn);
      }
    }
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
  const res = await runIsolated(wc, PAINT_CODE(Array.isArray(list) ? list.slice(0, 100) : [], look || {}), { timeout: TIMEOUTS.short, caller: 'paintTranslations' });
  if (!res.ok) return none;
  const r = res.value;
  if (!r || typeof r !== 'object') return none;
  const clicks = Array.isArray(r.clicks) ? r.clicks.filter((h) => typeof h === 'string' && HASH.test(h)) : [];
  const e = r.edit;
  const num = (v) => (Number.isFinite(v) ? v : 0);
  const edit = e && typeof e === 'object' && typeof e.h === 'string' && HASH.test(e.h) && e.rect && typeof e.rect === 'object'
    ? { h: e.h, rect: { x: num(e.rect.x), y: num(e.rect.y), w: num(e.rect.w), h: num(e.rect.h) }, top: num(e.top) }
    : null;
  return { clicks, edit };
}

// 识图的结果放在 WhatsApp 页面里客户图片的气泡里、图片（有说明文字时是说明文字）下面（data-wasw-img，见 image-read.js 的 imageBlock）。
// 一般的图：灰色小标签「图」+ 一句说明；付款截图：绿色小卡片，标题「付款截图」，下面是有的几项（金额、币种、方式、时间、交易号）。
// 颜色和译文块一样跟着 WhatsApp 自己的主题（看原文的字色），用 inlineLook 给的 Radix 浅色或深色色阶
const IMG_CSS = (K) => [
  `[data-wasw-img] { --hair: 1px; --fs-s: ${K.fsS}; --r-s: ${K.rS}; display: block; margin-top: 6px; padding-top: 6px; border-top: var(--hair) solid ${K.line}; color: ${K.strong}; font-size: inherit; font-weight: 400; line-height: 1.55; text-align: start; white-space: normal; overflow-wrap: anywhere; }`,
  '@media (min-resolution: 2dppx) { [data-wasw-img] { --hair: .5px; } }',
  `[data-wasw-img] [data-wasw-tag] { display: inline-block; margin-right: 6px; padding: 0 6px; border-radius: var(--r-s); background: ${K.btn}; color: ${K.text}; font-size: var(--fs-s); line-height: 18px; white-space: nowrap; vertical-align: 1px; }`,
  `[data-wasw-img] [data-wasw-pay] { padding: 6px 8px; border: var(--hair) solid ${K.okLine}; border-radius: var(--r-s); background: ${K.okBg}; }`,
  `[data-wasw-img] [data-wasw-pay] [data-wasw-tag] { margin: 0; padding: 0; background: transparent; color: ${K.ok}; font-weight: 600; }`,
  `[data-wasw-img] [data-wasw-pay-desc] { margin-top: 2px; color: ${K.text}; font-size: var(--fs-s); }`,
  '[data-wasw-img] dl { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; margin: 4px 0 0; font-size: var(--fs-s); }',
  `[data-wasw-img] dt { color: ${K.text}; white-space: nowrap; }`,
  `[data-wasw-img] dd { margin: 0; color: ${K.strong}; font-weight: 600; min-width: 0; }`,
  `[data-wasw-img] [data-wasw-pad] { display: inline-block; width: ${TR_SPACER}px; height: 1px; }`,
].join('\n');
const IMG_PAINT_CODE = (list, look) => `(() => {
  const L = ${JSON.stringify(list)};
  const CSS_BY_TONE = ${JSON.stringify({ light: IMG_CSS((look && look.light) || {}), dark: IMG_CSS((look && look.dark) || {}) })};
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, body: SELECTORS.messageBody, skip: SELECTORS.messageSkip, mIn: SELECTORS.messageIn, bubble: SELECTORS.bubble, img: SELECTORS.imageMark, imgSkip: SELECTORS.imageSkip })};
  const bubOf = (msg) => (msg.matches(S.mIn) ? msg : msg.querySelector(S.mIn) || msg.querySelector(S.bubble) || msg);
  const main = document.querySelector(S.main);
  const want = new Map();
  if (main) for (const e of L) if (e && typeof e.id === 'string' && e.id) want.set(e.id, e);
  let changed = false;
  for (const n of [...document.querySelectorAll('[data-wasw-img]')]) {
    const m = n.parentElement && n.parentElement.closest('[data-id]');
    if (!main || !m || !main.contains(n) || !want.has(m.getAttribute('data-id'))) { n.remove(); changed = true; }
  }
  // 深色还是浅色：译文块认过就跟它（window.__wsTr.tone），没有就看第一张图气泡的字色
  const luma = (c) => {
    if (!/^rgb/.test(c)) return null;
    const n = (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    if (n.length < 3 || n.some((v) => !(v >= 0))) return null;
    const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(n[0]) + 0.7152 * f(n[1]) + 0.0722 * f(n[2]);
  };
  const w = window.__wsImg || (window.__wsImg = {});
  let tone = (window.__wsTr && window.__wsTr.tone) || w.tone || 'light';
  if (!(window.__wsTr && window.__wsTr.tone) && main) {
    for (const e of want.values()) {
      const msg = main.querySelector('[data-id="' + CSS.escape(e.id) + '"]');
      if (!msg) continue;
      const l = luma(getComputedStyle(bubOf(msg)).color);
      if (l !== null) { tone = l > 0.4 ? 'dark' : 'light'; break; }
    }
  }
  w.tone = tone;
  let style = document.querySelector('style[data-wasw-img-style]');
  if (!want.size) { if (style) style.remove(); }
  else if (!style || style.textContent !== CSS_BY_TONE[tone]) {
    if (!style) { style = document.createElement('style'); style.setAttribute('data-wasw-img-style', ''); }
    style.textContent = CSS_BY_TONE[tone];
    if (!style.parentElement) (document.head || document.documentElement).appendChild(style);
  }
  if (!main) return { n: 0 };
  // 放在气泡里：说明文字（正文块）那一层的后面；没有说明文字就放在图片那一层的后面。
  // 气泡尾巴、隐藏的发件人标签这类不算内容；气泡里只包着一层（旧版 .message-in 里的气泡）就往里走一层，不放在气泡外面
  const decor = (c) => c.hasAttribute('data-icon') || c.getAttribute('aria-hidden') === 'true' || c.hasAttribute('data-wasw-img') || c.hasAttribute('data-wasw-tr')
    || getComputedStyle(c).position === 'absolute' || (!c.textContent.trim() && !c.querySelector('img, canvas, svg, video, [role]'));
  const anchorOf = (msg) => {
    const bub = bubOf(msg);
    let mark = null;
    for (const sel of S.body) { for (const b of bub.querySelectorAll(sel)) if (!b.closest(S.skip)) { mark = b; break; } if (mark) break; }
    if (!mark) mark = [...bub.querySelectorAll(S.img)].find((x) => !x.closest(S.imgSkip)) || null;
    if (!mark || mark === bub) return { parent: bub, after: null };
    let box = bub;
    for (let i = 0; i < 3; i += 1) {
      const kids = [...box.children].filter((c) => !decor(c));
      if (kids.length !== 1 || !kids[0].contains(mark) || kids[0] === mark || kids[0].matches('[role="button"], ' + S.body.join(', '))) break;
      box = kids[0];
    }
    let row = mark;
    while (row.parentElement && row.parentElement !== box) row = row.parentElement;
    return row.parentElement === box ? { parent: box, after: row } : { parent: box, after: null };
  };
  const el = (tag, attr, ...kids) => { const x = document.createElement(tag); if (attr) x.setAttribute(attr, ''); x.append(...kids); return x; };
  // 往上翻着看：放完后把屏幕上第一条消息挪回原处
  const msgs = main.querySelectorAll('[data-id]');
  let sc = null;
  let bottom = false;
  const last = msgs.length ? msgs[msgs.length - 1] : null;
  for (let p = last && last.parentElement; p && p !== main; p = p.parentElement) {
    if (p.scrollHeight <= p.clientHeight + 4) continue;
    const cs = getComputedStyle(p);
    if (cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') continue;
    sc = p;
    bottom = cs.flexDirection === 'column-reverse' ? Math.abs(p.scrollTop) <= 120 : p.scrollHeight - p.clientHeight - p.scrollTop <= 120;
    break;
  }
  let pin = null;
  if (sc && !bottom) {
    const top = sc.getBoundingClientRect().top;
    for (const m of msgs) { const r = m.getBoundingClientRect(); if (r.height && r.bottom > top) { pin = { m, y: r.top }; break; } }
  }
  let n = 0;
  for (const e of want.values()) {
    const msg = main.querySelector('[data-id="' + CSS.escape(e.id) + '"]');
    if (!msg) continue;
    const sig = JSON.stringify([e.kind, e.tag, e.desc, e.rows]);
    let node = null;
    for (const x of msg.querySelectorAll('[data-wasw-img]')) { if (!node) node = x; else { x.remove(); changed = true; } }
    n += 1;
    if (node && node.getAttribute('data-sig') === sig) continue;
    if (!node) { node = document.createElement('div'); node.setAttribute('data-wasw-img', ''); node.setAttribute('dir', 'auto'); }
    node.setAttribute('data-sig', sig);
    node.setAttribute('data-kind', String(e.kind || ''));
    const pad = el('span', 'data-wasw-pad');
    pad.setAttribute('aria-hidden', 'true');
    if (e.kind === 'payment') {
      const box = el('div', 'data-wasw-pay', el('span', 'data-wasw-tag', String(e.tag || '')));
      if (e.desc) box.append(el('div', 'data-wasw-pay-desc', String(e.desc)));
      const rows = Array.isArray(e.rows) ? e.rows : [];
      if (rows.length) box.append(el('dl', null, ...rows.flatMap((r) => [el('dt', null, String(r[0] || '')), el('dd', null, String(r[1] || ''))])));
      node.replaceChildren(box, pad);
    } else {
      node.replaceChildren(el('span', 'data-wasw-tag', String(e.tag || '')), String(e.desc || ''), pad);
    }
    if (!node.parentElement || !msg.contains(node)) {
      const a = anchorOf(msg);
      if (a.after) a.after.after(node); else a.parent.appendChild(node);
    }
    changed = true;
  }
  if (changed && sc && bottom) {
    if (getComputedStyle(sc).flexDirection === 'column-reverse') sc.scrollTop = 0;
    else sc.scrollTop = sc.scrollHeight;
  } else if (changed && pin && pin.m.isConnected) {
    const d = pin.m.getBoundingClientRect().top - pin.y;
    if (Math.abs(d) >= 1) sc.scrollTop += d;
  }
  return { n };
})()`;

// 把识图的结果放进页面（只放给的这些，别的拿掉）。list: [{ id: 页面上的编号, kind, tag, desc, rows }]
async function paintImages(wc, list, look) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
  const res = await runIsolated(wc, IMG_PAINT_CODE(Array.isArray(list) ? list.slice(0, 100) : [], look || {}), { timeout: TIMEOUTS.short, caller: 'paintImages' });
  return !!res.ok;
}

// 顶栏“客户当地时间”和客户资料卡用：当前打开的对话是谁。
// 读标题、消息 data-id（旧版 true_/false_<jid>_ 或新版无前缀消息编号）与严格校验后的单聊联系人详情抽屉号码，不读消息正文。
// 号码只留在主进程，见 customer-time.js / crm/customers.js
const CONTACT_DRAWER_TITLES = [
  'contact info', 'business info',
  '聯絡人資料', '聯絡資訊', '商業資料', '商業帳號資料',
  '联系人信息', '联系人资料', '商家信息', '企业信息',
  'kontaktinfo', 'unternehmensinfo',
  'infos du contact', "infos de l'entreprise",
  'info. del contacto', 'info del contacto', 'info. de la empresa',
  'dados do contato', 'dados comerciais',
  'info contatto', 'info attività',
  '連絡先情報', 'ビジネス情報',
  '연락처 정보', '비즈니스 정보',
  'info kontak', 'info bisnis',
  'ข้อมูลผู้ติดต่อ',
];
const DRAWER_STOP_SECTIONS = [
  'about', 'bio', 'info', 'actu', 'estado', 'recado', 'status',
  '簡介', '简介', '關於', '关于', '關於和電話號碼', '关于和电话号码',
  'groups in common', 'common groups', '共同群組', '共同群组', '共同的群組', '共同的群组',
  'gemeinsame gruppen', 'groupes en commun', 'grupos en común', 'grupos em comum', 'gruppi in comune',
  '共通のグループ', '함께 참여 중인 그룹',
  'business details', 'business description', 'catalog', 'catalogue', '商品目錄', '目录', '商業簡介', '商家介绍', '企业介绍',
  'media, links and docs', 'media, links, and docs', '媒體、連結與文件', '媒体、链接和文档',
  'starred messages', '已加星號的訊息', '星标消息',
  'encryption', '加密', 'disappearing messages', '自動刪除訊息', '阅后即焚消息',
];
const DRAWER_SKIP_SEL = 'a[href], p, ul, ol, li, [role="list"], [role="listitem"], [role="row"], [data-testid*="about" i], [data-testid*="group" i], [data-testid*="common" i], [data-testid*="bio" i], [data-testid*="business-desc" i], [data-testid*="catalog" i]';
const READ_PEER_CODE = `(() => {
  const S = ${JSON.stringify({ main: SELECTORS.chatMain, title: SELECTORS.chatTitle, skip: SELECTORS.messageSkip, mIn: SELECTORS.messageIn, mOut: SELECTORS.messageOut, bubble: SELECTORS.bubble, tick: SELECTORS.messageTick, groupIcon: SELECTORS.groupIcon })};
  const DRAWER_TITLES = new Set(${JSON.stringify(CONTACT_DRAWER_TITLES)});
  const STOP_SECTIONS = new Set(${JSON.stringify(DRAWER_STOP_SECTIONS)});
  const SKIP_SEL = ${JSON.stringify(DRAWER_SKIP_SEL)};
  const main = document.querySelector(S.main);
  if (!main) return null;
  const textWithEmoji = ${textWithEmoji.toString()};
  let title = '';
  for (const sel of S.title) { const el = main.querySelector(sel); if (el) { title = String(el.getAttribute('title') || textWithEmoji(el) || '').trim().slice(0, 100); break; } }
  const norm = (s) => String(s || '').normalize('NFKC').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufe0e\\ufe0f]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const phoneOfText = (s) => {
    const v = String(s || '').normalize('NFKC').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]/g, '').trim();
    if (!/^(\\+|00)[\\d\\s\\-().]+$/.test(v)) return '';
    const d = v.replace(/\\D/g, '').replace(/^00/, '');
    return /^[1-9]\\d{7,14}$/.test(d) ? d : '';
  };
  const isMsgEl = (n) => n.matches(S.mIn) || n.matches(S.mOut) || n.matches(S.bubble) || !!n.closest(S.bubble) || !!n.querySelector(S.mIn) || !!n.querySelector(S.mOut) || !!n.querySelector('[data-pre-plain-text]') || !!n.querySelector(S.bubble) || !!n.querySelector(S.tick);
  const ids = new Set();
  const bare = [];
  const bareSeen = new Set();
  for (const el of main.querySelectorAll('[data-id]')) {
    if (el.parentElement?.closest('[data-id]') || el.closest(S.skip)) continue;
    const raw = el.getAttribute('data-id') || '';
    const m = /^(?:true|false)_([^_]+@(?:c\\.us|s\\.whatsapp\\.net|g\\.us|lid))_/.exec(raw);
    if (m) { ids.add(m[1]); continue; }
    if (!/^(?:true|false)_/.test(raw) && /^[0-9A-Za-z_-]{12,64}$/.test(raw) && isMsgEl(el) && !bareSeen.has(raw)) {
      bareSeen.add(raw);
      bare.push(raw);
    }
  }
  const chat = ids.size === 1 ? [...ids][0] : '';
  const msgIds = ids.size === 0 ? bare.slice(-8) : [];
  let pair = null;
  if (ids.size === 2) {
    const arr = [...ids];
    const PN = /^([1-9]\\d{7,14})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/;
    const LID = /^(\\d{5,25})(?::\\d+)?@lid$/;
    const p0 = PN.exec(arr[0]); const l1 = LID.exec(arr[1]);
    const p1 = PN.exec(arr[1]); const l0 = LID.exec(arr[0]);
    if (p0 && l1) pair = { pn: p0[1], lid: l1[1] + '@lid' };
    else if (p1 && l0) pair = { pn: p1[1], lid: l0[1] + '@lid' };
  }
  let drawerPhone = '';
  const nt = norm(title);
  const needDrawer = !!nt && !pair && !/@(?:g\\.us|broadcast|newsletter)$/.test(chat) && !/^(\\d{7,15})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/.test(chat);
  if (needDrawer) {
    const inSenders = new Set();
    const isOutBody = (b) => {
      if (b.closest(S.mOut)) return true;
      const row = b.closest('[role="row"]') || b.closest('[data-id]') || b.parentElement;
      if (!row) return false;
      for (const tk of row.querySelectorAll(S.tick)) if (!tk.closest(S.skip)) return true;
      return false;
    };
    for (const b of main.querySelectorAll('[data-pre-plain-text]')) {
      if (b.closest(S.skip) || isOutBody(b)) continue;
      const m = /^\\[[^\\]]*\\]\\s*(.*?):\\s*$/.exec(b.getAttribute('data-pre-plain-text') || '');
      if (m && norm(m[1])) inSenders.add(norm(m[1]));
    }
    if (inSenders.size === 0 || (inSenders.size === 1 && inSenders.has(nt))) {
      const side = document.querySelector('#side');
      const isStopText = (tx) => STOP_SECTIONS.has(tx) || /^\\d+\\s+(?:groups?\\s+in\\s+common|共同群[組组]|共同的群[組组]|gemeinsame\\s+gruppen|groupes\\s+en\\s+commun|grupos\\s+en\\s+com[uú]n|grupos\\s+em\\s+comum)/.test(tx);
      for (const hdr of document.querySelectorAll('header')) {
        if (main.contains(hdr) || (side && side.contains(hdr))) continue;
        let isContactHdr = DRAWER_TITLES.has(norm(hdr.textContent));
        if (!isContactHdr) {
          for (const el of hdr.querySelectorAll('*')) {
            if (el.children.length === 0 && DRAWER_TITLES.has(norm(el.textContent))) { isContactHdr = true; break; }
          }
        }
        if (!isContactHdr) continue;
        let drawer = hdr.parentElement;
        while (drawer && drawer.parentElement && drawer.parentElement !== document.body && drawer.parentElement !== document.documentElement) {
          const p = drawer.parentElement;
          if (p.contains(main) || (side && p.contains(side)) || p.id === 'app') break;
          drawer = p;
        }
        if (!drawer || drawer.contains(main) || (side && drawer.contains(side)) || drawer.querySelector(S.groupIcon)) continue;
        let titleMatched = false;
        const phones = new Set();
        for (const el of drawer.querySelectorAll('*')) {
          if (hdr.contains(el)) continue;
          if (el.children.length === 0 && isStopText(norm(el.textContent || ''))) break;
          if (el.closest(SKIP_SEL)) continue;
          const attrTitle = el.getAttribute('title');
          if (attrTitle && norm(attrTitle) === nt) titleMatched = true;
          if (el.children.length === 0) {
            const tx = el.textContent || '';
            if (norm(tx) === nt) titleMatched = true;
            const d = phoneOfText(tx);
            if (d) phones.add(d);
          } else {
            if (attrTitle) {
              const d = phoneOfText(attrTitle);
              if (d) phones.add(d);
            }
            if (!titleMatched && el.querySelector('img[alt]') && !el.querySelector('div, section, ul, p')) {
              if (norm(textWithEmoji(el)) === nt) titleMatched = true;
            }
          }
        }
        if (titleMatched && phones.size === 1) { drawerPhone = [...phones][0]; break; }
      }
    }
  }
  return { title, chat, msgIds, pair, drawerPhone };
})()`;

async function readChatPeer(wc) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return null;
  const res = await runIsolated(wc, READ_PEER_CODE, { timeout: TIMEOUTS.short, caller: 'readChatPeer' });
  if (!res.ok) return null;
  const r = res.value;
  if (!r || typeof r !== 'object') return null;
  const msgIds = Array.isArray(r.msgIds)
    ? r.msgIds.filter((x) => typeof x === 'string' && /^[0-9A-Za-z_-]{12,64}$/.test(x)).slice(-8)
    : [];
  const pair = r.pair && typeof r.pair === 'object'
    && typeof r.pair.pn === 'string' && /^[1-9]\d{7,14}$/.test(r.pair.pn)
    && typeof r.pair.lid === 'string' && /^\d{5,25}@lid$/.test(r.pair.lid)
    ? { pn: r.pair.pn, lid: r.pair.lid }
    : null;
  const drawerPhone = typeof r.drawerPhone === 'string' && /^[1-9]\d{7,14}$/.test(r.drawerPhone) ? r.drawerPhone : '';
  return {
    title: typeof r.title === 'string' ? r.title.slice(0, 100) : '',
    chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '',
    msgIds,
    pair,
    drawerPhone,
  };
}

// 新版 WhatsApp 的私聊编号常是隐私编号（123…@lid）或只有 32 位十六进制消息 ID，存了名字的联系人标题又是名字，顶栏和客户资料卡就认不出号码。
// 这时到 WhatsApp 自己的本地数据库（IndexedDB 的 model-storage）里只读查一下：
//   0. 老客混存 1 个 @c.us + 1 个 @lid（pair）：校验该 @lid 确实映射到该 @c.us 才放行（异人过渡态严格拒绝）
//   1. @lid：在 lid / pn / contact / chat 表按完整 @lid 与裸数字键、索引及反向 lid 字段查手机号（支持纯数字字段）
//   2. 新版无前缀消息 ID（msgIds）：在 message 表只按当前打开对话自己的消息 ID 反查权威对话 JID（@c.us / @lid / @g.us），再按需转 PN
//   3. 已打开且校验通过的单聊「聯絡人資料 / Contact info」抽屉号码（drawer:contact）
//   4. 还没有：在联系人表里找唯一同名联系人（why:'name'，仅供顶栏时区参考，客户资料卡不采纳）
// 只读：不带版本号打开（不会建库、不会升级），只开 readonly 事务，读完马上关；WhatsApp 要升级数据库时让开。
// 库不存在就不打开（不先查一下的话 open 会建一个空库）。号码只回到主进程，不写日志。
const LOOKUP_DB = 'model-storage';
const LOOKUP_CODE = (lid, title, msgIds, pair, drawerPhone) => `(async () => {
  const LID = ${JSON.stringify(lid)};
  const TITLE = ${JSON.stringify(title)};
  const MSG_IDS = ${JSON.stringify(msgIds)};
  const PAIR = ${JSON.stringify(pair)};
  const DRAWER = ${JSON.stringify(drawerPhone)};
  const out = { pn: '', chat: '', why: '', stores: [] };
  const PN = /^(\\d{7,15})(?::\\d+)?@(?:c\\.us|s\\.whatsapp\\.net)$/;
  const LID_RE = /^(\\d{5,25})(?::\\d+)?@lid$/;
  const GROUP_RE = /@(?:g\\.us|broadcast|newsletter)$/;
  const COMP_RE = /^(?:true|false)_([^_]+@(?:c\\.us|s\\.whatsapp\\.net|g\\.us|lid|broadcast|newsletter))_([^_]+)/;
  const JID_RE = /^[^_\\s]+@(?:c\\.us|s\\.whatsapp\\.net|g\\.us|lid|broadcast|newsletter)$/;
  const wid = (v) => {
    if (!v) return '';
    if (typeof v === 'string') { const m = PN.exec(v.trim()); return m ? m[1] : ''; }
    if (typeof v === 'object') {
      if (typeof v._serialized === 'string') return wid(v._serialized);
      if (typeof v.user === 'string' && typeof v.server === 'string') return wid(v.user + '@' + v.server);
    }
    return '';
  };
  const lidUserOf = (v) => {
    if (!v) return '';
    if (typeof v === 'string') { const m = LID_RE.exec(v.trim()); return m ? m[1] : ''; }
    if (typeof v === 'object') {
      if (typeof v._serialized === 'string') return lidUserOf(v._serialized);
      if (typeof v.user === 'string' && v.server === 'lid') return /^\\d{5,25}$/.test(v.user.trim()) ? v.user.trim() : '';
    }
    return '';
  };
  const barePhone = (v, rejectUser) => {
    const d = wid(v);
    if (d) return d;
    if (typeof v !== 'string') return '';
    const s = v.normalize('NFKC').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]/g, '').trim();
    let digits = '';
    if (/^\\+[\\d\\s\\-().]+$/.test(s)) digits = s.replace(/\\D/g, '');
    else if (/^[1-9]\\d{7,14}$/.test(s)) digits = s;
    if (!digits || digits === rejectUser || !/^[1-9]\\d{7,14}$/.test(digits)) return '';
    return digits;
  };
  const PN_KEYS = ['phoneNumber', 'pn', 'phone', 'pnJid', 'phoneNumberJid', 'phoneJid', 'pnUser', 'phoneUser'];
  const LID_KEYS = ['lid', 'lidJid', 'linkedId', 'lidUser', 'lidId'];
  const extractJid = (v) => {
    if (!v) return '';
    if (typeof v === 'string') {
      const s = v.trim();
      const cm = COMP_RE.exec(s);
      if (cm) return cm[1];
      return JID_RE.test(s) ? s : '';
    }
    if (typeof v === 'object') {
      if (typeof v._serialized === 'string') return extractJid(v._serialized);
      if (v.remote) return extractJid(v.remote);
      if (typeof v.user === 'string' && typeof v.server === 'string') return extractJid(v.user + '@' + v.server);
    }
    return '';
  };
  const isGroupRec = (rec) => {
    if (!rec || typeof rec !== 'object') return false;
    const j = extractJid(rec.id);
    return !!j && GROUP_RE.test(j);
  };
  const pnOf = (rec, withId, isMap, rejectUser) => {
    if (typeof rec === 'string' && isMap) return barePhone(rec, rejectUser);
    if (!rec || typeof rec !== 'object' || isGroupRec(rec)) return '';
    for (const k of PN_KEYS) { const d = barePhone(rec[k], rejectUser); if (d) return d; }
    if (withId) { const d = wid(rec.id); if (d) return d; }
    if (isMap) {
      for (const [k, v] of Object.entries(rec)) { if (k === 'id' && !withId) continue; const d = wid(v); if (d) return d; }
    }
    return '';
  };
  const hasLid = (rec, lidFull, lidUser, isMap) => {
    if (!rec || typeof rec !== 'object' || isGroupRec(rec)) return false;
    if (lidUserOf(rec.id) === lidUser) return true;
    if (isMap && typeof rec.id === 'string' && (rec.id.trim() === lidFull || rec.id.trim() === lidUser)) return true;
    for (const k of LID_KEYS) {
      const v = rec[k];
      if (!v) continue;
      if (lidUserOf(v) === lidUser) return true;
      if (typeof v === 'string' && v.trim() === lidUser) return true;
    }
    if (isMap) {
      for (const v of Object.values(rec)) if (lidUserOf(v) === lidUser) return true;
    }
    return false;
  };
  const chatJidOfMsg = (rec) => {
    if (!rec || typeof rec !== 'object') return '';
    for (const k of ['chatId', 'remote', 'chat', 'id']) {
      const j = extractJid(rec[k]);
      if (j) return j;
    }
    const f = extractJid(rec.from);
    const t = extractJid(rec.to);
    if (GROUP_RE.test(f)) return f;
    if (GROUP_RE.test(t)) return t;
    if (rec.author || rec.participant) return '';
    if (rec.fromMe === true && t) return t;
    if (rec.fromMe === false && f) return f;
    return '';
  };
  const norm = (s) => String(s || '').normalize('NFKC').replace(/[\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufe0e\\ufe0f]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const req = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
  const resolveLid = async (db, names, lidRaw) => {
    const lm = LID_RE.exec(String(lidRaw || '').trim());
    if (!lm) return null;
    const lidUser = lm[1];
    const lidFull = lidUser + '@lid';
    const byLid = names.filter((n) => /lid|pn|contact/i.test(n) && !/message|msg/i.test(n));
    if (names.includes('chat') && !byLid.includes('chat')) byLid.push('chat');
    for (const n of byLid) {
      const isMap = /lid|pn/i.test(n) && !/contact|chat/i.test(n);
      const st = db.transaction(n, 'readonly').objectStore(n);
      let d = '';
      for (const k of [lidFull, lidUser]) {
        try { d = pnOf(await req(st.get(k)), false, isMap, lidUser); } catch {}
        if (d) return { pn: d, why: 'lid:' + n };
      }
      for (const ix of Array.from(st.indexNames).filter((x) => /lid/i.test(x))) {
        for (const k of [lidFull, lidUser]) {
          try { d = pnOf(await req(st.index(ix).get(k)), true, isMap, lidUser); } catch {}
          if (d) return { pn: d, why: 'lid:' + n };
        }
      }
    }
    for (const n of byLid) {
      const isMap = /lid|pn/i.test(n) && !/contact|chat/i.test(n);
      const found = new Set();
      let seen = 0;
      await new Promise((ok) => {
        const c = db.transaction(n, 'readonly').objectStore(n).openCursor();
        c.onerror = () => ok();
        c.onsuccess = () => {
          const cur = c.result;
          if (!cur || seen++ > 20000 || found.size > 1) return ok();
          const v = cur.value;
          if (!isGroupRec(v) && hasLid(v, lidFull, lidUser, isMap)) {
            const d = pnOf(v, true, isMap, lidUser);
            if (d) found.add(d);
          }
          cur.continue();
        };
      });
      if (found.size === 1) return { pn: [...found][0], why: 'lid:' + n };
      if (found.size > 1) return { pn: '', why: 'lid_ambiguous' };
    }
    return null;
  };
  try {
    if (typeof indexedDB === 'undefined' || !indexedDB.databases) {
      if (DRAWER && !PAIR) { out.pn = DRAWER; out.why = 'drawer:contact'; return out; }
      out.why = 'noidb';
      return out;
    }
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d && d.name === ${JSON.stringify(LOOKUP_DB)})) {
      if (DRAWER && !PAIR) { out.pn = DRAWER; out.why = 'drawer:contact'; return out; }
      out.why = 'nodb';
      return out;
    }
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
      if (PAIR && PAIR.pn && PAIR.lid) {
        const res = await resolveLid(db, names, PAIR.lid);
        if (res && res.pn === PAIR.pn) { out.pn = PAIR.pn; out.chat = PAIR.pn + '@c.us'; out.why = 'lid:pair'; return out; }
        out.why = 'mismatch';
        return out;
      }
      if (LID) {
        const res = await resolveLid(db, names, LID);
        if (res && res.pn) { out.pn = res.pn; out.why = res.why; return out; }
        if (res && res.why === 'lid_ambiguous') { out.why = 'lid_ambiguous'; return out; }
      }
      const t = norm(TITLE);
      const contact = names.find((n) => n === 'contact') || names.find((n) => /^contacts?$/i.test(n));
      if (!LID && MSG_IDS.length && names.includes('message')) {
        const matched = new Set();
        let fromFullScan = false;
        const st2a = db.transaction('message', 'readonly').objectStore('message');
        for (const id of MSG_IDS) {
          try {
            const rec = await req(st2a.get(id));
            const j = chatJidOfMsg(rec);
            if (j) matched.add(j);
          } catch {}
        }
        if (matched.size === 0 && t) {
          const uniqMsgIds = Array.from(new Set(MSG_IDS));
          const hitMsgIds = new Set();
          const checkedCands = new Set();
          const collectFrom = async (storeName, limit, target) => {
            if (!storeName || !names.includes(storeName)) return false;
            let seen = 0;
            let capped = false;
            await new Promise((ok) => {
              const c = db.transaction(storeName, 'readonly').objectStore(storeName).openCursor();
              c.onerror = () => { capped = true; ok(); };
              c.onsuccess = () => {
                const cur = c.result;
                if (!cur || seen++ > limit || target.size >= 30) {
                  if (cur && (seen > limit || target.size >= 30)) capped = true;
                  return ok();
                }
                const v = cur.value;
                if (v && typeof v === 'object' && [v.name, v.shortName, v.verifiedName, v.pushname, v.formattedTitle].some((x) => x && norm(x) === t)) {
                  const j = extractJid(v.id);
                  if (j) target.add(j);
                  if (!isGroupRec(v)) {
                    for (const lk of LID_KEYS) {
                      const lu = lidUserOf(v[lk]);
                      if (lu) target.add(lu + '@lid');
                    }
                  }
                }
                cur.continue();
              };
            });
            return capped;
          };
          const checkCandidates = async (candSet) => {
            const todo = [];
            for (const cand of candSet) {
              if (!checkedCands.has(cand)) {
                checkedCands.add(cand);
                todo.push(cand);
              }
            }
            if (!todo.length) return;
            const st2b = db.transaction('message', 'readonly').objectStore('message');
            for (const cand of todo) {
              for (const id of uniqMsgIds) {
                try {
                  let hit = (await req(st2b.count('true_' + cand + '_' + id))) > 0
                    || (await req(st2b.count('false_' + cand + '_' + id))) > 0;
                  if (!hit && GROUP_RE.test(cand)) {
                    const pref = 'false_' + cand + '_' + id + '_';
                    const end = 'false_' + cand + '_' + id + '\`';
                    hit = (await req(st2b.count(IDBKeyRange.bound(pref, end, false, true)))) > 0;
                  }
                  if (hit) {
                    matched.add(cand);
                    hitMsgIds.add(id);
                  }
                } catch {}
              }
            }
          };
          const chatCands = new Set();
          const chatCapped = await collectFrom('chat', 5000, chatCands);
          await checkCandidates(chatCands);
          const chatCoversAll = !chatCapped && matched.size === 1 && hitMsgIds.size === uniqMsgIds.length;
          if (!chatCoversAll) {
            const contactCands = new Set();
            await collectFrom(contact, 20000, contactCands);
            await checkCandidates(contactCands);
          }
        }
        if (matched.size === 0) {
          fromFullScan = true;
          const idSet = new Set(MSG_IDS);
          const needMatches = Math.min(2, idSet.size);
          const seenIds = new Set();
          for (const [lo, hi] of [['false_', 'false\`'], ['true_', 'true\`']]) {
            if (seenIds.size >= needMatches || matched.size > 2) break;
            const st3 = db.transaction('message', 'readonly').objectStore('message');
            let range = IDBKeyRange.bound(lo, hi, false, true);
            for (let page = 0; page < 10 && matched.size <= 2 && seenIds.size < needMatches; page += 1) {
              const keys = await req(st3.getAllKeys(range, 5000));
              for (const k of keys) {
                if (typeof k !== 'string') continue;
                const cm = COMP_RE.exec(k);
                if (cm && idSet.has(cm[2])) { matched.add(cm[1]); seenIds.add(cm[2]); }
              }
              if (keys.length < 5000) break;
              range = IDBKeyRange.bound(keys[keys.length - 1], hi, true, true);
            }
          }
        }
        const titleContradicts = async (jid, resolvedPn) => {
          if (!t) return false;
          const checkIds = new Set([jid]);
          if (resolvedPn) checkIds.add(resolvedPn + '@c.us');
          const knownNames = new Set();
          for (const sn of [contact, 'chat']) {
            if (!sn || !names.includes(sn)) continue;
            const st = db.transaction(sn, 'readonly').objectStore(sn);
            for (const cid of checkIds) {
              try {
                const rec = await req(st.get(cid));
                if (rec && typeof rec === 'object') {
                  for (const x of [rec.name, rec.shortName, rec.verifiedName, rec.pushname, rec.formattedTitle]) {
                    const nx = norm(x);
                    if (nx) knownNames.add(nx);
                  }
                }
              } catch {}
            }
          }
          return knownNames.size > 0 && !knownNames.has(t);
        };
        const rejectMismatch = (candPn, candChat) => {
          out.why = 'title_mismatch';
          if (candPn && candChat && !GROUP_RE.test(candChat)) {
            out.candPn = candPn;
            out.candChat = candChat;
          }
          return out;
        };
        if (matched.size === 1) {
          const jid = [...matched][0];
          if (GROUP_RE.test(jid)) {
            if (await titleContradicts(jid, '')) { out.why = 'title_mismatch'; return out; }
            out.chat = jid;
            out.why = 'group';
            return out;
          }
          const pm = PN.exec(jid);
          if (pm) {
            if (await titleContradicts(jid, pm[1]) && !(DRAWER && DRAWER === pm[1])) {
              return rejectMismatch(pm[1], jid);
            }
            out.chat = jid;
            out.pn = pm[1];
            out.why = 'msg:message';
            return out;
          }
          if (LID_RE.test(jid)) {
            const res = await resolveLid(db, names, jid);
            const resolvedPn = res && res.pn ? res.pn : '';
            if (await titleContradicts(jid, resolvedPn) && !(resolvedPn && DRAWER && DRAWER === resolvedPn)) {
              return rejectMismatch(resolvedPn, jid);
            }
            out.chat = jid;
            if (resolvedPn) { out.pn = resolvedPn; out.why = res.why; return out; }
            if (res && res.why === 'lid_ambiguous') { out.why = 'lid_ambiguous'; return out; }
          }
        } else if (matched.size === 2) {
          const arr = [...matched];
          const p0 = PN.exec(arr[0]); const l1 = LID_RE.exec(arr[1]);
          const p1 = PN.exec(arr[1]); const l0 = LID_RE.exec(arr[0]);
          const pn = p0 && l1 ? p0[1] : p1 && l0 ? p1[1] : '';
          const lv = p0 && l1 ? l1[1] + '@lid' : p1 && l0 ? l0[1] + '@lid' : '';
          if (pn && lv) {
            const res = await resolveLid(db, names, lv);
            if (res && res.pn === pn) {
              if (await titleContradicts(pn + '@c.us', pn) && !(DRAWER && DRAWER === pn)) {
                return rejectMismatch(pn, pn + '@c.us');
              }
              out.pn = pn;
              out.chat = pn + '@c.us';
              out.why = 'lid:pair';
              return out;
            }
          }
          out.why = 'mixed_msg_chat';
          return out;
        } else if (matched.size > 2) {
          out.why = 'mixed_msg_chat';
          return out;
        }
      }
      if (DRAWER) {
        out.pn = DRAWER;
        out.why = 'drawer:contact';
        return out;
      }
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
              const d = pnOf(v, true, false, '');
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

// 返回 { digits, chat, why, stores }；digits 是查到的号码（只有数字，含国家码），查不到是 ''
async function lookupPeerPhone(wc, { chat = '', title = '', msgIds = [], pair = null, drawerPhone = '' } = {}) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return { digits: '', chat: '', why: 'loading', stores: [] };
  const lidMatch = /^(\d{5,25})(?::\d+)?@lid$/.exec(String(chat || '').trim());
  const lid = lidMatch ? `${lidMatch[1]}@lid` : '';
  const safeMsgIds = Array.isArray(msgIds)
    ? msgIds.filter((x) => typeof x === 'string' && /^[0-9A-Za-z_-]{12,64}$/.test(x)).slice(-8)
    : [];
  const safePair = pair && typeof pair === 'object'
    && typeof pair.pn === 'string' && /^[1-9]\d{7,14}$/.test(pair.pn)
    && typeof pair.lid === 'string' && /^\d{5,25}@lid$/.test(pair.lid)
    ? { pn: pair.pn, lid: pair.lid }
    : null;
  const safeDrawer = typeof drawerPhone === 'string' && /^[1-9]\d{7,14}$/.test(drawerPhone) ? drawerPhone : '';
  const res = await runIsolated(
    wc,
    LOOKUP_CODE(lid, String(title || '').slice(0, 100), safeMsgIds, safePair, safeDrawer),
    { timeout: TIMEOUTS.lookup, caller: 'lookupPeerPhone' },
  );
  if (!res.ok) return { digits: '', chat: '', why: res.timeout ? 'timeout' : 'error', stores: [] };
  const r = res.value;
  const digits = r && typeof r.pn === 'string' && /^\d{7,15}$/.test(r.pn) ? r.pn : '';
  const resolvedChat = r && typeof r.chat === 'string' ? r.chat.slice(0, 100) : '';
  const stores = r && Array.isArray(r.stores) ? r.stores.filter((s) => typeof s === 'string').map((s) => s.slice(0, 40)) : [];
  const why = r && typeof r.why === 'string' ? r.why.slice(0, 60) : 'bad';
  const candDigits = r && typeof r.candPn === 'string' && /^[1-9]\d{7,14}$/.test(r.candPn) ? r.candPn : '';
  const candChat = r && typeof r.candChat === 'string' && r.candChat && !/@(?:g\.us|broadcast|newsletter)$/.test(r.candChat) ? r.candChat.slice(0, 100) : '';
  const candidate = why === 'title_mismatch' && !digits && candDigits && candChat ? { digits: candDigits, chat: candChat } : null;
  return { digits, chat: resolvedChat, why, stores, ...(candidate ? { candidate } : {}) };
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
  if (!wc || wc.isDestroyed() || wc.isLoading()) return '';
  const res = await runIsolated(wc, OWN_NUMBER_CODE, { timeout: TIMEOUTS.short, caller: 'readOwnNumber' });
  return res.ok ? parseWid(res.value) : '';
}

// 「放进输入框」前把光标放进对话下方的输入框（用户点过消息、在搜索框里时焦点不在那里）。
// 光标已经在输入框里就不动（用户可能把光标放在了中间）；不在就 focus()，并把光标放到已有文字的最后。
// 只移动焦点和光标，不打字、不按键、不改页面内容。调用前先 wc.focus()：页面没有焦点时 focus() 的焦点事件要等页面拿到焦点才发，
// 弹窗把焦点拉回去这种情况就查不出来，所以先等页面真的有了焦点（最多约 300 毫秒）。
// 返回 'compose'（光标在输入框里了）| 'none'（没有打开对话，或输入框看不见）| 'other'（放不进去，比如被弹窗挡住）| 'unknown'（页面在加载或读不到）
const FOCUS_COMPOSE_CODE = (wait) => `(async () => {
  for (let i = 0; i < ${wait} && !document.hasFocus(); i += 1) await new Promise((r) => setTimeout(r, 15));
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

// wait：最多等页面拿到焦点等几轮（每轮 15 毫秒）。AI 在后台打字时页面一直没有焦点，不等
async function focusCompose(wc, wait = 20) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return 'unknown';
  const res = await runIsolated(wc, FOCUS_COMPOSE_CODE(wait), { timeout: TIMEOUTS.short, caller: 'focusCompose' });
  return res.ok && ['compose', 'none', 'other'].includes(res.value) ? res.value : 'unknown';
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
  if (!wc || wc.isDestroyed() || wc.isLoading()) return null;
  const res = await runIsolated(wc, COMPOSE_CODE(probe), { timeout: TIMEOUTS.short, caller: 'composeState' });
  if (!res.ok) return null;
  const r = res.value;
  if (!r || typeof r !== 'object') return null;
  return { chat: typeof r.chat === 'string' ? r.chat.slice(0, 100) : '', focus: r.focus === 'compose' ? 'compose' : 'other', box: r.box === true, empty: r.empty === true, has: r.has === true, len: Number.isFinite(r.len) ? r.len : 0 };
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
  const inWarn = (n) => { const el = n && (n.nodeType === 1 ? n : n.parentElement); return !!(el && el.closest('[data-wasw-warn]')); };
  if (inWarn(r.startContainer) && inWarn(r.endContainer)) return null;
  const v = (${SEL_TEXT_FN})(r, false);
  const text = v.text || (v.tr ? '' : String(sel.toString() || '').trim());
  if (!text) return null;
  const rects = [...r.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
  if (!rects.length) return null;
  const last = rects[rects.length - 1];
  return { text: text.slice(0, 4000), src: v.tr ? v.src.slice(0, 4000) : '', copyOnly: v.tr && !v.body, x: last.left, y: last.top, w: last.width, h: last.height, top: rects[0].top, vw: innerWidth, vh: innerHeight };
})()`;

async function readSelection(wc) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return null;
  const res = await runIsolated(wc, SELECTION_CODE, { timeout: TIMEOUTS.short, caller: 'readSelection' });
  if (!res.ok) return null;
  const r = res.value;
  if (!r || typeof r !== 'object' || typeof r.text !== 'string' || !r.text.trim()) return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return { text: r.text.slice(0, 4000), src: typeof r.src === 'string' ? r.src.slice(0, 4000) : '', copyOnly: r.copyOnly === true, x: n(r.x), y: n(r.y), w: n(r.w), h: n(r.h), top: n(r.top), vw: n(r.vw), vh: n(r.vh) };
}

module.exports = { PENCIL_D, TIMEOUTS, runIsolated, runMainReadonly, setIsolatedObserver, takeChatSnaps, MAX_MSGS_LIMIT, SELECTORS, loginState, loginStateDetail, pageShown, readChatList, findQuickRow, QUICK_ROW_CODE, readOpenChat, waitChatChange, stopChatWatch, paintTranslations, PAINT_CODE, paintImages, IMG_PAINT_CODE, readChatPeer, lookupPeerPhone, readOwnNumber, focusCompose, composeState, readSelection, parseWid, READ_CHAT_CODE, READ_PEER_CODE, SELECTION_CODE, parsePre };

