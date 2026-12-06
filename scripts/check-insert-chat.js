// 面板的「放进输入框」（AI 回复、翻译页）要放进面板上那个对话，不能放进刚切过去的另一个对话。
// 用户刚点了另一个对话，面板要等主进程读到新对话才跟上（读不出来的对话要等好几秒）：这时点「放进输入框」不放，
// 返回 'chat_changed'，面板提示「聊天已切换」。直接跑 compose-insert.js 的 makeInsert（main.js 的 panel:insert 用的就是它），
// 页面、剪贴板、主进程记的对话都是替身。示例数据是编的。
'use strict';
const path = require('path');
const { makeInsert } = require(path.join(__dirname, '..', 'src', 'compose-insert.js'));

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? '通过' : '失败'}：${msg}`); if (!ok) failures += 1; };

const ANNA = { chatKey: 'a1b2c3d4e5f60718', title: 'Anna Schmidt' };
const JEAN = { chatKey: '9f8e7d6c5b4a3921', title: 'Jean Dupont' };

// 一个号的 WhatsApp 页面：openChat 是页面上现在打开的对话；mainKey 是主进程记的当前对话（读不出来时停在上一个）
function setup({ open, mainKey, blocked = '', titles = null, composeState = null, copyDelay = 0, dropPaste = false, onCopy = null }) {
  const st = { open, mainKey, blocked, clip: 'ORIGINAL', boxes: {}, reads: 0, pastes: 0, focuses: 0, focusComposes: 0, destroyed: false, missing: false };
  const page = {
    isDestroyed() { return st.destroyed; },
    focus() { st.focuses += 1; },
    paste() {
      st.pastes += 1;
      if (dropPaste) return;
      const k = st.open ? st.open.title : '?';
      st.boxes[k] = (st.boxes[k] || '') + st.clip;
    },
  };
  const insert = makeInsert({
    blocked: () => st.blocked,
    chatKeyOf: () => st.mainKey,
    // titles：按读的次数给标题（模拟读的中途换了对话）；open 为 null = 没打开对话（''）；busy = 读不出来（null）
    readTitle: async () => { const i = st.reads++; if (titles) return titles[Math.min(i, titles.length - 1)]; if (st.busy) return null; return st.open ? st.open.title : ''; },
    wc: () => (st.missing ? null : page),
    copyText: async (t) => { if (copyDelay) await new Promise((r) => setTimeout(r, copyDelay)); st.clip = t; if (onCopy) onCopy(st); return true; },
    focusCompose: async () => { st.focusComposes += 1; return 'compose'; },
    composeState: composeState || undefined,
    wait: () => Promise.resolve(),
  });
  return { st, insert };
}

(async () => {
  const replyForAnna = 'Dear Anna, the price for 500 pcs is 4.20 EUR per piece.';

  // 1. 页面已经换到 Jean，主进程还没读出 Jean（停在 Anna），面板还是 Anna：不放
  let t = setup({ open: JEAN, mainKey: ANNA.chatKey });
  let r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed' && !t.st.boxes['Jean Dupont'] && t.st.clip === 'ORIGINAL', `页面换到另一个对话、主进程还没跟上：不放、不碰剪贴板（${r}）`);

  // 2. 主进程已经读到 Jean，面板还没刷新：不放
  t = setup({ open: JEAN, mainKey: JEAN.chatKey });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed' && !t.st.boxes['Jean Dupont'], `主进程已换到另一个对话、面板还没跟上：不放（${r}）`);

  // 3. 还是同一个对话：放进去
  t = setup({ open: ANNA, mainKey: ANNA.chatKey });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'ok' && t.st.boxes['Anna Schmidt'] === replyForAnna, `同一个对话：放进输入框（${r}）`);

  // 4. 写剪贴板的时候用户点了另一个对话：贴之前第 2 次查就拦截，不放（全流程合并为 2 次读标题，减少超时误报）
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, titles: ['Anna Schmidt', 'Jean Dupont'] });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed' && t.st.reads === 2 && Object.keys(t.st.boxes).length === 0, `写剪贴板期间换了对话：贴前第 2 次查拦截，不贴（${r}，查了 ${t.st.reads} 次）`);

  // 4b. 正常流程只读 2 次标题（进门 1 次 + 贴前 1 次），不重复 4 次 IPC
  t = setup({ open: ANNA, mainKey: ANNA.chatKey });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'ok' && t.st.reads === 2 && t.st.boxes['Anna Schmidt'] === replyForAnna, `正常插入只查 2 次标题（${r}，查了 ${t.st.reads} 次）`);

  // 4c. 防连点并发锁：上一次还没完成时第二次直接返回 busy，不贴两遍
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, copyDelay: 40 });
  const [rFirst, rSecond] = await Promise.all([t.insert('1', replyForAnna, ANNA), t.insert('1', replyForAnna, ANNA)]);
  check(rFirst === 'ok' && rSecond === 'busy' && t.st.pastes === 1 && t.st.boxes['Anna Schmidt'] === replyForAnna, `快速连点两次：第二次返回 busy，只贴一次（${rFirst} / ${rSecond}，paste ${t.st.pastes} 次）`);

  // 4d. 轻量落地确认：粘贴被页面吞掉时不假报 ok，返回 focus
  t = setup({
    open: ANNA,
    mainKey: ANNA.chatKey,
    dropPaste: true,
    composeState: async (_p, probe) => {
      const box = t.st.boxes['Anna Schmidt'] || '';
      return { chat: '', focus: 'compose', box: true, empty: !box, has: box.includes(probe), len: box.length };
    },
  });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'focus' && t.st.pastes === 1 && !t.st.boxes['Anna Schmidt'], `粘贴没进输入框时不假报成功，返回 focus（${r}）`);

  // 4e. 写剪贴板期间账号视图被销毁/移除（wc 返回 null 或 isDestroyed）：不抛 TypeError，返回 changed 且不再 focus/paste
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, onCopy: (st) => { st.missing = true; } });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'changed' && t.st.focuses === 1 && t.st.focusComposes === 1 && t.st.pastes === 0, `写剪贴板期间账号被删/视图消失：安全返回 changed 且不二次 focus（${r}，focus=${t.st.focuses}）`);
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, onCopy: (st) => { st.destroyed = true; } });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'changed' && t.st.focuses === 1 && t.st.focusComposes === 1 && t.st.pastes === 0, `写剪贴板期间页面崩溃销毁：安全返回 changed 且不二次 focus（${r}，focus=${t.st.focuses}）`);

  // 4f. 写剪贴板期间切号或锁屏（blocked 变为 changed）：拦截在二次 page.focus / focusCompose 之前，不惊动隐藏视图
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, onCopy: (st) => { st.blocked = 'changed'; } });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'changed' && t.st.focuses === 1 && t.st.focusComposes === 1 && t.st.pastes === 0, `写剪贴板期间切号/锁屏：不给隐藏视图 focus 或 focusCompose，直接返回 changed（${r}，focus=${t.st.focuses}，fc=${t.st.focusComposes}）`);

  // 5. 页面没响应（在加载、读超时）：不放，返回 busy
  t = setup({ open: ANNA, mainKey: ANNA.chatKey });
  t.st.busy = true;
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'busy' && Object.keys(t.st.boxes).length === 0 && t.st.clip === 'ORIGINAL', `页面没响应：不放（${r}）`);

  // 5b. 页面上已经没有打开的对话：不放
  t = setup({ open: null, mainKey: ANNA.chatKey });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed' && Object.keys(t.st.boxes).length === 0, `页面上没有打开的对话：不放（${r}）`);

  // 5c. 换到了一个读不出消息的对话 Jean：主进程把当前对话清空（chatKey ''、标题 Jean，见 floatcore.js 的 readFailed），
  // 面板跟着换到 Jean 以后写的可以放；之前给 Anna 写的仍然不放
  t = setup({ open: JEAN, mainKey: '' });
  r = await t.insert('1', 'Bonjour Jean', { chatKey: '', title: 'Jean Dupont' });
  check(r === 'ok' && t.st.boxes['Jean Dupont'] === 'Bonjour Jean', `读不出消息的对话、面板已跟上：放进去（${r}）`);
  t = setup({ open: JEAN, mainKey: '' });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed' && Object.keys(t.st.boxes).length === 0, `读不出消息的对话、给上一个客户写的：不放（${r}）`);

  // 6. 没说是给哪个对话写的：不放
  t = setup({ open: ANNA, mainKey: ANNA.chatKey });
  r = await t.insert('1', replyForAnna);
  check(r === 'chat_changed' && Object.keys(t.st.boxes).length === 0, `没带对话：不放（${r}）`);

  // 7. 新开的空对话面板还没认出（chatKey 空），主进程刚认出来：标题一样就放
  t = setup({ open: { chatKey: 'c0ffee0000000001', title: 'Lucía García' }, mainKey: 'c0ffee0000000001' });
  r = await t.insert('1', 'Hola Lucía', { chatKey: '', title: 'Lucía García' });
  check(r === 'ok' && t.st.boxes['Lucía García'] === 'Hola Lucía', `面板还没认出的新对话、标题一样：放进去（${r}）`);
  t = setup({ open: JEAN, mainKey: JEAN.chatKey });
  r = await t.insert('1', 'Hola Lucía', { chatKey: '', title: 'Lucía García' });
  check(r === 'chat_changed', `面板还没认出的新对话、页面换了人：不放（${r}）`);

  // 8. 换号、锁定这类原因照旧原样返回，不去读对话
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, blocked: 'changed' });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'changed' && t.st.reads === 0, `换了号：照旧返回 changed（${r}）`);

  // 9. 轻量号：对话没变返回 lite（界面自己填），换了对话返回 chat_changed
  t = setup({ open: ANNA, mainKey: ANNA.chatKey, blocked: 'lite' });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'lite', `轻量号、同一个对话：交给界面填（${r}）`);
  t = setup({ open: JEAN, mainKey: ANNA.chatKey, blocked: 'lite' });
  r = await t.insert('1', replyForAnna, ANNA);
  check(r === 'chat_changed', `轻量号、换了对话：不填（${r}）`);

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
