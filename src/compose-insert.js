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
// 返回 'ok' | 'no_chat'（没打开对话）| 'focus'（光标放不进输入框）| 'clip'（剪贴板没写上）| blocked() 的原因 | 'changed'
async function pasteToCompose(text, { blocked, wc, copyText, focusCompose }) {
  const ready = async () => {
    const before = await blocked();
    if (before) return before;
    const page = wc();
    page.focus(); // 先把键盘焦点给这个号的页面（贴完本来也要给），再放光标
    const focus = await focusCompose(page);
    const after = await blocked(); // 放光标期间可能换号、换对话、锁定
    if (after) return after;
    return { compose: '', none: 'no_chat', other: 'focus' }[focus] ?? 'changed';
  };
  let err = await ready();
  if (err) return err;
  // 剪贴板是异步的，别的程序占着时可能悄悄写不进去：写完读回来确认，没写上就不贴，免得把剪贴板里的旧内容贴进客户的输入框
  if (!(await copyText(text))) return 'clip';
  err = await ready(); // 写剪贴板可能重试半秒左右，期间用户可能点了别处
  if (err) return err;
  const page = wc();
  page.focus();
  page.paste();
  return 'ok';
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
//   wc(id)、copyText、focusCompose            见 pasteToCompose
// 对话的检查放在 blocked() 里：pasteToCompose 放光标后、写完剪贴板后都会再查一次
function makeInsert({ blocked, chatKeyOf, readTitle, wc, copyText, focusCompose }) {
  return async (accountId, text, chat) => {
    if (typeof accountId !== 'string' || typeof text !== 'string' || !text) return 'bad';
    const check = async () => {
      const b = blocked(accountId);
      if (b && b !== 'lite') return b;
      return (await chatMoved(chat, () => chatKeyOf(accountId), () => readTitle(accountId))) || b;
    };
    return pasteToCompose(text, {
      blocked: check,
      wc: () => wc(accountId),
      copyText,
      focusCompose,
    });
  };
}

module.exports = { pasteToCompose, chatMoved, makeInsert };
