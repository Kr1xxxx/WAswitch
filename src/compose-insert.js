// 网页号的「放进输入框」（翻译页、AI 回复页的「放进输入框」）：等于帮用户点一下对话下方的输入框，再按一次 Ctrl+V。
// 会覆盖剪贴板；不发回车、不模拟按键，发送永远由人来按。
// 用户点了按钮就是要放进输入框，所以光标不在那里（点过消息、在搜索框里）时先把光标放进去（wa-page.js 的 focusCompose），
// 接在已有文字的后面；光标本来就在输入框里就贴在光标处。
//
// deps（main.js 提供）：
//   blocked() -> '' | 'changed' | ...    换号、换对话、锁定、页面有问题时不贴，原因原样返回（可以是 Promise）
//   wc()                                   这个号的页面（blocked() 为空时一定有）
//   copyText(text) -> Promise<boolean>     写进剪贴板并读回来确认（copy-text.js）
//   focusCompose(wc) -> Promise<'compose' | 'none' | 'other' | 'unknown'>
//   composeState(wc, probe) -> 可选，粘贴后轻量确认文字真的出现在输入框里（避免静默假成功）
// 返回 'ok' | 'no_chat'（没打开对话）| 'focus'（光标放不进输入框或没贴进去）| 'clip'（剪贴板没写上）| blocked() 的原因 | 'changed'
const CONFIRM_TRIES = 10;
const CONFIRM_STEP_MS = 60;
const probeOf = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24);

async function pasteToCompose(text, { blocked, wc, copyText, focusCompose, composeState, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const focusErr = (f) => ({ compose: '', none: 'no_chat', other: 'focus' }[f] ?? 'changed');
  // 1. 进门先查一次对话和号，避免白碰剪贴板；再把光标放进输入框
  let err = await blocked();
  if (err) return err;
  let page = wc();
  if (!page || (typeof page.isDestroyed === 'function' && page.isDestroyed())) return 'changed';
  page.focus(); // 先把键盘焦点给这个号的页面（贴完本来也要给），再放光标
  err = focusErr(await focusCompose(page));
  if (err) return err;
  // 2. 剪贴板是异步的，别的程序占着时可能悄悄写不进去：写完读回来确认，没写上就不贴，免得把剪贴板里的旧内容贴进客户的输入框
  if (!(await copyText(text))) return 'clip';
  // 3. 写剪贴板期间可能换号、换对话或失去焦点：重新放光标后在贴之前最后查一次（整个流程只读两次标题，减少超时误报）
  page = wc();
  if (!page || (typeof page.isDestroyed === 'function' && page.isDestroyed())) return 'changed';
  page.focus();
  err = focusErr(await focusCompose(page));
  if (err) return err;
  err = await blocked();
  if (err) return err;
  page = wc();
  if (!page || (typeof page.isDestroyed === 'function' && page.isDestroyed())) return 'changed';
  const probe = probeOf(text);
  const before = typeof composeState === 'function' && probe ? await composeState(page, probe) : null;
  const beforeLen = before && typeof before.len === 'number' ? before.len : -1;
  page.focus();
  page.paste();
  if (typeof composeState !== 'function' || !probe) return 'ok';
  let last = null;
  for (let i = 0; i < CONFIRM_TRIES; i += 1) {
    await wait(CONFIRM_STEP_MS);
    if (typeof page.isDestroyed === 'function' && page.isDestroyed()) return 'changed';
    const after = await composeState(page, probe);
    if (!after) continue;
    last = after;
    if (!after.box) return 'no_chat';
    if (after.has || (beforeLen >= 0 && typeof after.len === 'number' && after.len > beforeLen)) return 'ok';
  }
  return last && last.box ? 'focus' : 'ok';
}

// 面板里的回复、译文是给哪个对话写的：chat = { chatKey, title }（面板画出来时的对话）。
// 用户刚点了另一个对话时，面板要等主进程读到新对话才跟上（读不出来的对话要等好几秒），这时点「放进输入框」，
// 给上一个客户写的会贴进新客户的输入框。所以放之前对两样：主进程记的当前对话（chatKey），和现在重新读一次页面上打开的对话标题。
//   chatKeyOf() -> 主进程记的当前对话 chatKey（'' = 没认出）
//   readTitle() -> Promise<string | null>  页面上现在打开的对话标题（没打开对话 ''；页面在加载、读超时 null）
// 对不上返回 'chat_changed'；读不出来返回 'busy'（也不放）。面板还没认出对话（chatKey ''）时只看标题。
async function chatMoved(chat, chatKeyOf, readTitle) {
  if (!chat || typeof chat !== 'object') return 'chat_changed';
  const key = typeof chat.chatKey === 'string' ? chat.chatKey : '';
  const title = typeof chat.title === 'string' ? chat.title : '';
  if (key && key !== chatKeyOf()) return 'chat_changed';
  const now = await readTitle();
  if (now === null) return 'busy';
  return now === title ? '' : 'chat_changed';
}

// 面板的「放进输入框」（main.js 的 panel:insert）。insert(accountId, text, chat) -> pasteToCompose 的结果，或 'lite'（轻量号：对话没变，由界面自己填）
// deps（main.js 提供）：
//   blocked(id) -> '' | 'changed' | 'lite'   换号、锁定、页面有问题（只看号，不看对话）
//   chatKeyOf(id)、readTitle(id)              见 chatMoved
//   wc(id)、copyText、focusCompose、composeState  见 pasteToCompose
// 对话的检查放在 blocked() 里：进门和写完剪贴板贴之前各查一次；同时防连点并发交错写剪贴板或重复粘贴
function makeInsert({ blocked, chatKeyOf, readTitle, wc, copyText, focusCompose, composeState, wait }) {
  let inFlight = false;
  return async (accountId, text, chat) => {
    if (typeof accountId !== 'string' || typeof text !== 'string' || !text) return 'bad';
    if (inFlight) return 'busy';
    inFlight = true;
    try {
      const check = async () => {
        const b = blocked(accountId);
        if (b && b !== 'lite') return b;
        return (await chatMoved(chat, () => chatKeyOf(accountId), () => readTitle(accountId))) || b;
      };
      return await pasteToCompose(text, {
        blocked: check,
        wc: () => (blocked(accountId) ? null : wc(accountId)),
        copyText,
        focusCompose,
        composeState,
        wait,
      });
    } finally {
      inFlight = false;
    }
  };
}

// 网页号空输入框 Tab 联想安全粘贴：
// 1. 异步写剪贴板期间监听 before-input-event / did-start-navigation / destroyed，有新用户输入或导航立即中止；
// 2. 进门与 paste 前两次校验 blocked + chatMoved + composeState.empty === true，绝不向非空框或已切聊的输入框粘贴；
// 3. finally 必清监听；仅在当前剪贴板仍是本次写入的 text 时恢复原剪贴板，绝不覆写用户期间新复制的内容。
const normClip = (s) => String(s || '').replace(/\r\n/g, '\n');

function makeWebSuggestPaste({
  blocked, chatKeyOf, readTitle, wc, clipboard, ClipboardItem,
  copyText, focusCompose, composeState, saveClipboard, restoreClipboard, wait,
}) {
  let inFlight = false;
  return async (accountId, text, chat) => {
    if (inFlight || typeof accountId !== 'string' || typeof text !== 'string' || !text) return 'busy';
    inFlight = true;
    let saved = null;
    let wroteClip = false;
    let aborted = false;
    const page = wc(accountId);
    const onInput = (_e, input) => {
      if (!input || input.type === 'keyDown' || input.type === 'char') aborted = true;
    };
    const onAbort = () => { aborted = true; };
    const events = [
      ['before-input-event', onInput],
      ['did-start-navigation', onAbort],
      ['destroyed', onAbort],
    ];
    let attached = false;
    try {
      if (!page || (typeof page.isDestroyed === 'function' && page.isDestroyed())) return 'changed';
      if (typeof page.on === 'function') {
        for (const [ev, fn] of events) page.on(ev, fn);
        attached = true;
      }
      const checkBlocked = async () => {
        if (aborted) return 'changed';
        const b = blocked(accountId);
        if (b) return b;
        const moved = await chatMoved(chat, () => chatKeyOf(accountId), () => readTitle(accountId));
        if (moved) return moved;
        const cur = wc(accountId);
        if (!cur || cur !== page || (typeof cur.isDestroyed === 'function' && cur.isDestroyed())) return 'changed';
        const st = await composeState(cur);
        if (!st || !st.box) return 'no_chat';
        if (!st.empty) return 'not_empty';
        return aborted ? 'changed' : '';
      };
      const firstErr = await checkBlocked();
      if (firstErr) return firstErr;
      saved = await saveClipboard(clipboard);
      return await pasteToCompose(text, {
        blocked: checkBlocked,
        wc: () => {
          if (aborted || blocked(accountId)) return null;
          const cur = wc(accountId);
          return cur === page ? cur : null;
        },
        copyText: async (t) => {
          if (aborted) return false;
          wroteClip = true;
          return copyText(t);
        },
        focusCompose,
        composeState,
        wait,
      });
    } finally {
      if (attached) {
        for (const [ev, fn] of events) {
          try {
            if (typeof page.removeListener === 'function') page.removeListener(ev, fn);
            else if (typeof page.off === 'function') page.off(ev, fn);
          } catch {}
        }
      }
      if (saved !== null && wroteClip) {
        try {
          const curClip = await clipboard.readText();
          if (normClip(curClip) === normClip(text)) {
            await restoreClipboard(clipboard, saved, ClipboardItem);
          }
        } catch {}
      }
      inFlight = false;
    }
  };
}

module.exports = { pasteToCompose, chatMoved, makeInsert, makeWebSuggestPaste };
