// MCP「打开对话」（wa.open）在主进程这边的做法：在某个账号里打开和某个号码的对话。
//
//   网页版：让账号页面跳到 WhatsApp 自己的 https://web.whatsapp.com/send?phone=号码（和点 wa.me 链接一样），
//          不往 WhatsApp 页面注入脚本、不模拟点击；网址里只有号码，永远不带要发的文字。（待回复网页号的首屏唯一同名秒切见 quick-open.js，shen 2026-12-15 事项 757 C5 授权）
//          跳转会刷新这个号的页面，所以输入框里有没发的字时先在窗口顶部问用户。
//   轻量模式：对话列表在软件自己的界面里，直接选中这个对话。
//
// 打开后会切到这个账号（和 wa.show 一样不抢键盘焦点，窗口在托盘里就留在托盘里）。
// 用户正在打字或编辑账号时不直接开，改在窗口顶部问，用户点“打开”才开。
// 只打开，不发送、不标已读（用户自己看到对话时 WhatsApp 才会像平常一样标已读）。
// 由 main.js 的 mcpHooks.openChat 调用；MCP 的代码不直接引用这个文件。
// 侧栏工具「开聊」（用户自己选号、粘贴号码）走 openForUser：只有网页号，用户自己点的，不问是不是在打字，
// 输入框里有没发的字时照样先停下（不切号），由用户点「仍然打开」。
const { chatMatches, jidNumber } = require('./draft-place');
const { parsePhone } = require('./phone-parse');

const OPEN_ASK_MS = 60 * 1000; // 顶部横幅 1 分钟没人点就消失
const WEB_WAIT_MS = 40 * 1000; // 网页版跳转后最多等 40 秒对话出现
const WEB_STEP_MS = 500;
const AI_GAP_MS = 4000; // AI 在同一个网页号里连着打开对话：上一个打开以后隔这么久再开下一个，和人手差不多
const LITE_WAIT_MS = 1500; // 轻量模式切过去后等对话列表推过来

const sendUrl = (digits) => `https://web.whatsapp.com/send?phone=${digits}`;

// 用户粘贴来的号码整理成只有数字的国际号码（不带 +），认不出返回 ''。规则在 phone-parse.js：
// 认 wa.me 链接、国家码后面的 (0)、不换行空格和斜杠；defaultCc（所选账号自己的国家码）给了就给没写国家码的号码补上，
// 没给时单个 0 开头（本国拨号）不认。MCP 的 wa.open 用自己的 normalizePhone（src/mcp/api.js），不补国家码
function normalizePhone(raw, defaultCc = '') {
  return parsePhone(raw, defaultCc).digits;
}

// 给 AI 的说明：为什么没直接打开
const WHY = {
  busy: '用户正在打字或编辑账号',
  not_empty: '这个号的输入框里有还没发的字，打开要刷新页面，可能会丢',
};

// deps（main.js 提供）：
//   findAcc(id), isLite(acc)
//   userBusy() -> boolean                 窗口在前台且 30 秒内打过字，或者正在编辑账号
//   problem(id) -> boolean                这个号的页面有问题（代理连不上等）
//   activate(id)                          切到这个号，不抢焦点（MCP 直接开时）
//   activateForUser(id) -> Promise        切到这个号并把窗口拿到前台（用户点了“打开”）
//   webContents(id) -> wc | null          网页版账号的页面（还没加载好时 null）
//   waPage: { readChatPeer, composeState }
//   navigate(id, url) -> boolean          让网页版账号的页面跳到这个网址
//   liteChats(id) -> [{ jid, name }]
//   liteOpen(id, jid)                     轻量模式选中这个对话
//   request() / setRequest(req, ms) / clearRequest()   窗口顶部的横幅（和切换账号、起草回复共用）
//   wait(ms), now()
const GROUP_JID_RE = /@(?:g\.us|broadcast|newsletter)$/i;
const sameMsgIds = (a, b) => {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};
// 跳转前已有对话时，若读到的仍是同一 JID 或同一标题+消息列表，说明页面尚未完成跳转（旧 DOM）
function isStalePeer(before, after) {
  if (!before || !after) return false;
  if (before.chat && after.chat && before.chat === after.chat) return true;
  if (!after.chat && before.title && after.title && before.title === after.title && sameMsgIds(before.msgIds, after.msgIds)) return true;
  return false;
}
function isOtherPhoneTitle(title, digits) {
  const s = String(title || '').trim();
  if (!s || !/^[\d\s+().-]+$/.test(s)) return false;
  const d = s.replace(/\D/g, '');
  if (d.length < 7) return false;
  return !chatMatches(digits, { title: s, number: '' });
}

function createChatOpener(deps) {
  let inFlight = false;
  let nonce = 0;
  let line = Promise.resolve(); // AI 的打开一个一个来
  const lastAi = new Map(); // 网页号 id -> AI 上次在这个号里打开完的时间
  const now = deps.now || Date.now;
  const isLocked = () => (typeof deps.locked === 'function' ? !!deps.locked() : false);

  const peerOf = (p) => (p ? { title: p.title, number: jidNumber(p.chat) } : null);

  // 网页版：已经开着就不刷新；否则跳转，等对话出现
  async function openWeb(acc, digits, { checkCompose, activate }) {
    if (isLocked()) return { result: 'failed', reason: 'locked' };
    const wc = deps.webContents(acc.id);
    if (!wc) return { result: 'failed', reason: 'not_loaded' };
    const peer = await deps.waPage.readChatPeer(wc);
    if (peer && !GROUP_JID_RE.test(peer.chat || '') && chatMatches(digits, peerOf(peer))) {
      activate();
      return { result: 'already' };
    }
    if (checkCompose) {
      const st = await deps.waPage.composeState(wc, '');
      if (st && st.box && !st.empty) return { result: 'ask', why: 'not_empty' };
    }
    if (isLocked()) return { result: 'failed', reason: 'locked' };
    activate();
    if (!deps.navigate(acc.id, sendUrl(digits))) return { result: 'failed', reason: 'not_loaded' };
    // 跳转后页面从头加载，加载完 WhatsApp 会打开这个号码的对话。号码对上算确认；
    // 拒绝群聊、异客号码与未跳转的旧 DOM 误报 opened
    const until = now() + WEB_WAIT_MS;
    await deps.wait(WEB_STEP_MS);
    while (now() < until) {
      if (isLocked()) return { result: 'failed', reason: 'locked' };
      const cur = deps.webContents(acc.id);
      if (!cur || !deps.findAcc(acc.id)) return { result: 'failed', reason: 'gone' };
      const p = await deps.waPage.readChatPeer(cur);
      if (p) {
        const chatStr = String(p.chat || '');
        if (GROUP_JID_RE.test(chatStr)) {
          await deps.wait(WEB_STEP_MS);
          continue;
        }
        if (chatMatches(digits, peerOf(p))) return { result: 'opened' };
        const pNum = jidNumber(chatStr);
        if (pNum && pNum !== digits) {
          await deps.wait(WEB_STEP_MS);
          continue;
        }
        if (isOtherPhoneTitle(p.title, digits) || isStalePeer(peer, p)) {
          await deps.wait(WEB_STEP_MS);
          continue;
        }
        if (p.title || chatStr) return { result: 'opened', unconfirmed: true, title: p.title };
      }
      await deps.wait(WEB_STEP_MS);
    }
    return { result: 'failed', reason: 'no_chat' };
  }

  // 轻量模式：本机有这个号码的对话就选中它，没有就开一个空对话（发不发由用户决定）
  async function openLite(acc, digits, { activate }) {
    activate();
    let chats = deps.liteChats(acc.id);
    for (let t = 0; !chats.length && t < LITE_WAIT_MS; t += 100) {
      await deps.wait(100);
      chats = deps.liteChats(acc.id);
    }
    const found = chats.filter((c) => !/@g\.us$/.test(c.jid) && jidNumber(c.jid) === digits);
    const jid = found.length ? found[0].jid : `${digits}@s.whatsapp.net`;
    deps.liteOpen(acc.id, jid);
    return { result: 'opened', found: found.length > 0, title: found.length ? found[0].name || '' : '' };
  }

  const ask = (req, why) => {
    nonce += 1;
    deps.setRequest({ kind: 'open', nonce, id: req.id, phone: req.phone, client: req.client || '', warn: why === 'not_empty' }, OPEN_ASK_MS);
    return { result: 'pending', why: WHY[why] || '' };
  };

  // phone：只有数字的国际号码（不带 +），MCP 那边已经整理好。
  // 返回 { result: 'opened' | 'already' | 'pending' | 'busy' | 'gone' | 'failed', why?, reason?, unconfirmed?, found?, title? }
  // signal：AI 那边停了，还在排队的不再开
  function open(args) {
    const turn = line.then(async () => {
      const stopped = () => !!(args.signal && args.signal.aborted);
      const from = (lastAi.get(args.accountId) || 0) + AI_GAP_MS;
      while (!stopped() && now() < from) await deps.wait(Math.min(200, from - now()));
      if (stopped()) return { result: 'failed', reason: 'stopped' };
      const r = await openOne(args);
      const acc = deps.findAcc(args.accountId);
      if (['opened', 'failed'].includes(r.result) && acc && !deps.isLite(acc)) lastAi.set(args.accountId, now());
      return r;
    });
    line = turn.catch(() => {});
    return turn;
  }

  async function openOne({ accountId, phone, client }) {
    if (isLocked()) return { result: 'failed', reason: 'locked' };
    const cur = deps.request();
    if (inFlight || (cur && (cur.kind === 'open' || cur.kind === 'draft'))) return { result: 'busy' };
    const acc = deps.findAcc(accountId);
    if (!acc) return { result: 'gone' };
    if (!/^\d{7,15}$/.test(String(phone))) return { result: 'failed', reason: 'bad_phone' }; // MCP 那边已经整理过，这里再守一道
    if (deps.problem(accountId)) return { result: 'failed', reason: 'problem' };
    const req = { id: accountId, phone, client };
    if (deps.userBusy()) return ask(req, 'busy');
    inFlight = true;
    try {
      const activate = () => deps.activate(accountId);
      const r = deps.isLite(acc)
        ? await openLite(acc, phone, { activate })
        : await openWeb(acc, phone, { checkCompose: true, activate });
      if (r.result === 'ask') return ask(req, r.why);
      return r;
    } finally {
      inFlight = false;
    }
  }

  // 用户在侧栏「开聊」页选了号、粘贴号码点「开聊」。force：输入框里有没发的字，用户点了「仍然打开」。
  // 返回值和 open 一样，另外 reason 可能是 lite（轻量号不能给没聊过的号码发消息）、not_empty（输入框里有没发的字）
  async function openForUser({ accountId, phone, force = false }) {
    if (isLocked()) return { result: 'failed', reason: 'locked' };
    const cur = deps.request();
    if (inFlight || (cur && (cur.kind === 'open' || cur.kind === 'draft'))) return { result: 'busy' };
    const acc = deps.findAcc(accountId);
    if (!acc) return { result: 'gone' };
    if (deps.isLite(acc)) return { result: 'failed', reason: 'lite' };
    if (!/^\d{7,15}$/.test(String(phone))) return { result: 'failed', reason: 'bad_phone' };
    if (deps.problem(accountId)) return { result: 'failed', reason: 'problem' };
    inFlight = true;
    try {
      const r = await openWeb(acc, phone, { checkCompose: !force, activate: () => deps.activate(accountId) });
      return r.result === 'ask' ? { result: 'failed', reason: 'not_empty' } : r;
    } finally {
      inFlight = false;
    }
  }

  // 用户在横幅里点了“忽略”（yes=false）或“打开”（yes=true）
  async function answer(yes) {
    const req = deps.request();
    if (!req || req.kind !== 'open' || inFlight) return;
    const acc = deps.findAcc(req.id);
    deps.clearRequest();
    if (!yes || !acc || isLocked()) return;
    inFlight = true;
    try {
      await deps.activateForUser(req.id);
      await deps.wait(300); // 等切过去的页面显示出来
      if (deps.isLite(acc)) { await openLite(acc, req.phone, { activate: () => {} }); return; }
      // 用户点“打开”之前没被提醒过会丢字（当时是因为在打字才问的），现在输入框有字就再问一次
      const r = await openWeb(acc, req.phone, { checkCompose: !req.warn, activate: () => {} });
      if (r.result === 'ask') {
        nonce += 1;
        deps.setRequest({ ...req, nonce, warn: true }, OPEN_ASK_MS);
      }
    } finally {
      inFlight = false;
    }
  }

  return { open, answer, openForUser };
}

module.exports = { createChatOpener, normalizePhone, sendUrl, OPEN_ASK_MS, WEB_WAIT_MS, AI_GAP_MS };
