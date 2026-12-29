// 在一个网页号里打开和某个号码的对话：让账号页面跳到 WhatsApp 自己的 https://web.whatsapp.com/send?phone=号码（和点 wa.me 链接一样），
// 网址里只有号码，永远不带要发的文字，不往 WhatsApp 页面注入脚本。跳转会刷新这个号的页面。
// （「待回复」首屏唯一同名秒切见 quick-open.js，shen 2026-12-15 事项 757 C5 授权）
//
// 谁在用：侧栏「开聊」和「待回复」（用户自己点的，切到这个号；输入框里有没发的字时先停下，由用户点「仍然打开」），
//   和 AI 接口（ai-page.js：左侧列表里没有这个人时才用，quiet，不切号）。
// 只打开，不发送。
const { chatMatches, jidNumber } = require('./chat-match');
const { parsePhone } = require('./phone-parse');

const WEB_WAIT_MS = 40 * 1000; // 网页版跳转后最多等 40 秒对话出现
const WEB_STEP_MS = 500;

const sendUrl = (digits) => `https://web.whatsapp.com/send?phone=${digits}`;

// 用户粘贴来的号码整理成只有数字的国际号码（不带 +），认不出返回 ''。规则在 phone-parse.js：
// 认 wa.me 链接、国家码后面的 (0)、不换行空格和斜杠；defaultCc（所选账号自己的国家码）给了就给没写国家码的号码补上，
// 没给时单个 0 开头（本国拨号）不认。AI 接口用自己的 normalizePhone（src/mcp/api.js），不补国家码
function normalizePhone(raw, defaultCc = '') {
  return parsePhone(raw, defaultCc).digits;
}

// deps（main.js 提供）：
//   findAcc(id), isLite(acc)
//   problem(id) -> boolean                这个号的页面有问题（代理连不上等）
//   activate(id)                          切到这个号，不抢焦点
//   webContents(id) -> wc | null          网页版账号的页面（还没加载好时 null）
//   waPage: { readChatPeer, composeState }
//   navigate(id, url) -> boolean          让网页版账号的页面跳到这个网址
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
  const inFlight = new Set(); // 正在打开对话的账号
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

  // phone：只有数字的国际号码（不带 +）。force：输入框里有没发的字也打开。quiet：不切到这个号（AI 接口用）。
  // 返回 { result: 'opened' | 'already' | 'busy' | 'gone' | 'failed', reason?, unconfirmed?, title? }
  // reason：lite（轻量号不能给没聊过的号码发消息）、not_empty（输入框里有没发的字）、locked、problem、bad_phone、not_loaded、no_chat
  async function openForUser({ accountId, phone, force = false, quiet = false }) {
    if (isLocked()) return { result: 'failed', reason: 'locked' };
    if (inFlight.has(accountId)) return { result: 'busy' };
    const acc = deps.findAcc(accountId);
    if (!acc) return { result: 'gone' };
    if (deps.isLite(acc)) return { result: 'failed', reason: 'lite' };
    if (!/^\d{7,15}$/.test(String(phone))) return { result: 'failed', reason: 'bad_phone' };
    if (deps.problem(accountId)) return { result: 'failed', reason: 'problem' };
    inFlight.add(accountId);
    try {
      const r = await openWeb(acc, phone, { checkCompose: !force, activate: () => { if (!quiet) deps.activate(accountId); } });
      return r.result === 'ask' ? { result: 'failed', reason: 'not_empty' } : r;
    } finally {
      inFlight.delete(accountId);
    }
  }

  return { openForUser };
}

module.exports = { createChatOpener, normalizePhone, sendUrl, WEB_WAIT_MS };
