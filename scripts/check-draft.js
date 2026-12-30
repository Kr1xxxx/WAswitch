// 往输入框里放字的自检：真的放进去，而且没有发送。（AI 往 WhatsApp 页面里放草稿、发消息在 check-ai-page.js 里查）
//   A. 按名字、号码认对话（chat-match.js）
//   B. 轻量模式：真的 src/shell/lite.js 聊天页。草稿填进输入框，liteSend 没被调用
//   C. 翻译页的「放进输入框」、话术的「插入」：新版 WhatsApp 结构的页面 + 旁边的工作台视图。焦点不在输入框时也放进去
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-draft.js（窗口要显示出来，xvfb 下看不见）
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, BaseWindow, WebContentsView, clipboard } = require('electron');
const waPage = require('../src/wa-page');
const { chatMatches, jidNumber } = require('../src/chat-match');
const { pasteToCompose } = require('../src/compose-insert');
const { makeCopyText } = require('../src/copy-text');

let failures = 0;
const out = (line) => fs.writeSync(1, `${line}\n`);
const check = (ok, text) => { out(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function partA() {
  // 对话名称 / 号码匹配
  check(chatMatches('anna  müller', { title: 'Anna Müller', number: '' }), '名称匹配忽略大小写和多余空格');
  check(!chatMatches('Anna', { title: 'Anna Müller', number: '' }), '名称只认完全一样，不认一部分');
  check(chatMatches('+49 151 99999999', { title: 'Anna', number: '4915123456789' }) === false, '号码不一样不算');
  check(chatMatches('+49 1512 3456789', { title: 'Anna', number: '4915123456789' }), '号码按数字比，空格和 + 不影响');
  check(chatMatches('015123456789', { title: '+49 1512 3456789', number: '' }), '没存名字的联系人：标题就是号码，少写国家码也认');
  check(!chatMatches('123456', { title: 'x', number: '99123456' }), '号码少于 8 位重合不认');
  check(jidNumber('4915123456789@s.whatsapp.net') === '4915123456789' && jidNumber('120363@g.us') === '', 'jidNumber：个人号码认出来，群不算号码');
}

// 翻译页的「放进输入框」、话术的「插入」（compose-insert.js + wa-page.js 的 focusCompose）：
// 新版 WhatsApp 结构的页面在一个视图里，工作台在旁边另一个视图里（用户刚在工作台里打完字，焦点在工作台）。
// WhatsApp 页面里的焦点在消息上、搜索框里、哪里都不在时，都要放进对话下方的输入框，不用用户先点输入框（shen 2026-11-12「这个没有用」）
async function partC() {
  const win = new BaseWindow({ width: 1000, height: 600, show: true });
  const wa = new WebContentsView({ webPreferences: { sandbox: true } });
  const dock = new WebContentsView({ webPreferences: { sandbox: true } });
  win.contentView.addChildView(wa);
  win.contentView.addChildView(dock);
  wa.setBounds({ x: 0, y: 0, width: 620, height: 600 });
  dock.setBounds({ x: 620, y: 0, width: 380, height: 600 });
  const wc = wa.webContents;
  await wc.loadFile(path.join(__dirname, 'fixtures', 'wa-compose-new.html'));
  await dock.webContents.loadURL('data:text/html;charset=utf-8,<textarea id="in">你的 logo 可以发给我</textarea>');
  win.focus();
  const page = (code) => wc.executeJavaScript(code);
  const compose = () => page("document.getElementById('compose').innerText.replace(/\\n+$/, '')");
  const active = () => page("(() => { const a = document.activeElement; return a ? (a.id || a.getAttribute('data-id') || a.tagName) : ''; })()");
  // 用户在 WhatsApp 里点了某处（或什么都没点），然后在右边工作台里打字
  const userAt = async (code) => {
    wc.focus();
    await page(`(() => { ${code} })(); true`);
    dock.webContents.focus();
    await dock.webContents.executeJavaScript("document.getElementById('in').focus(); true");
    await wait(30);
  };
  let blocked = '';
  let copyOk = true;
  const realCopy = makeCopyText(clipboard);
  const insert = (text) => pasteToCompose(text, {
    blocked: () => blocked, wc: () => wc, focusCompose: waPage.focusCompose,
    copyText: (t) => (copyOk ? realCopy(t) : Promise.resolve(false)),
  });
  const settle = () => wait(150);
  const reset = (html = '<p class="selectable-text copyable-text" dir="auto"><br></p>') => page(`document.getElementById('compose').innerHTML = ${JSON.stringify(html)}; true`);
  const en = 'You can send me your logo and I\'ll help you with the design.';

  // 1. 用户点过一条消息（焦点在消息那一行上）
  await userAt("document.querySelector('[data-id]').focus()");
  check((await active()) === '3EB0C4A1F2D3E4B5A6978869504A3B2C', '准备：WhatsApp 页面里的焦点在消息上，工作台在打字');
  let r = await insert(en);
  await settle();
  check(r === 'ok' && (await compose()) === en, `焦点在消息上：放进了输入框（${r}，${JSON.stringify(await compose())}）`);
  check((await active()) === 'compose' && wc.isFocused(), '放完光标在 WhatsApp 的输入框里，可以接着改');
  check((await clipboard.readText()) === en, '剪贴板换成了这段（和以前一样，界面上写明了）');

  // 2. 光标在左上角搜索框里
  await reset();
  await userAt("document.getElementById('search').focus()");
  r = await insert('Hello Emma');
  await settle();
  check(r === 'ok' && (await compose()) === 'Hello Emma' && (await page("document.getElementById('search').value")) === '', `焦点在搜索框：放进输入框，搜索框里没有（${r}）`);

  // 3. 页面里哪里都没有焦点
  await reset();
  await userAt('document.activeElement && document.activeElement.blur()');
  check((await active()) === 'BODY', '准备：页面里没有焦点');
  r = await insert('Guten Tag');
  await settle();
  check(r === 'ok' && (await compose()) === 'Guten Tag', `哪里都没有焦点：放进输入框（${r}）`);

  // 4. 输入框里已经有字、焦点在别处：接在后面，不插到前面
  await reset('<p class="selectable-text copyable-text" dir="auto"><span data-lexical-text="true">Hi Emma, </span></p>');
  await userAt("document.querySelector('[data-id]').focus()");
  r = await insert('the samples ship today.');
  await settle();
  check(r === 'ok' && (await compose()) === 'Hi Emma, the samples ship today.', `输入框里已有字：接在后面（${JSON.stringify(await compose())}）`);

  // 5. 光标本来就在输入框中间：贴在光标处，不挪到最后
  await reset('<p class="selectable-text copyable-text" dir="auto"><span data-lexical-text="true">AB</span></p>');
  await userAt("const t = document.querySelector('#compose span').firstChild; document.getElementById('compose').focus(); const g = document.createRange(); g.setStart(t, 1); g.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(g)");
  r = await insert('-');
  await settle();
  check(r === 'ok' && (await compose()) === 'A-B', `光标已在输入框中间：贴在光标处（${JSON.stringify(await compose())}）`);

  // 6. 整个过程没有按键、没按 Enter、没点发送
  let ev = await page('window.__ev');
  check(ev.keys === 0 && ev.enter === 0 && ev.sendClicks === 0 && ev.sent.length === 0, '整个过程没有按键、没按 Enter、没点发送');

  // 7. 弹窗挡着（焦点被拉回弹窗）：不贴，返回 focus
  await reset();
  await page("document.getElementById('dialog').hidden = false; true");
  await userAt("document.getElementById('dialog-ok').focus()");
  await clipboard.writeText('ORIGINAL');
  r = await insert('blocked by dialog');
  await settle();
  check(r === 'focus' && (await compose()) === '' && (await clipboard.readText()) === 'ORIGINAL', `弹窗挡着放不进输入框：不贴、不碰剪贴板（${r}）`);
  await page("document.getElementById('dialog').hidden = true; true");

  // 8. 剪贴板没写上：不贴
  copyOk = false;
  await userAt("document.querySelector('[data-id]').focus()");
  r = await insert('clipboard busy');
  await settle();
  check(r === 'clip' && (await compose()) === '', `剪贴板没写上：不贴（${r}）`);
  copyOk = true;

  // 9. 写剪贴板期间换了号：不贴
  let calls = 0;
  r = await pasteToCompose('switched', {
    blocked: () => (calls++ >= 1 ? 'changed' : ''), wc: () => wc, focusCompose: waPage.focusCompose, copyText: realCopy,
  });
  await settle();
  check(r === 'changed' && (await compose()) === '', `写剪贴板期间换了号：不贴（${r}）`);

  // 9b. 带 composeState 落地确认：粘贴生效返回 ok；页面吞掉粘贴导致框里没字时返回 focus 不假报成功
  await reset();
  await userAt("document.querySelector('[data-id]').focus()");
  r = await pasteToCompose('Confirmed paste', {
    blocked: () => '', wc: () => wc, focusCompose: waPage.focusCompose, copyText: realCopy, composeState: waPage.composeState,
  });
  check(r === 'ok' && (await compose()) === 'Confirmed paste', `带落地确认：真粘贴成功返回 ok（${r}）`);
  await reset();
  await userAt("document.querySelector('[data-id]').focus()");
  r = await pasteToCompose('Dropped paste', {
    blocked: () => '',
    wc: () => ({ focus: () => wc.focus(), paste: () => {}, isDestroyed: () => wc.isDestroyed() }),
    focusCompose: () => waPage.focusCompose(wc),
    copyText: realCopy,
    composeState: (_p, probe) => waPage.composeState(wc, probe),
    wait: () => wait(10),
  });
  check(r === 'focus' && (await compose()) === '', `带落地确认：粘贴被页面吞掉时不假报 ok，返回 focus（${r}）`);

  // 10. 输入框不在 footer 里（以防 WhatsApp 再改）：按 data-testid 也认
  await page("const f = document.querySelector('footer'); f.replaceWith(...f.childNodes); true");
  await userAt("document.getElementById('search').focus()");
  r = await insert('testid');
  await settle();
  check(r === 'ok' && (await compose()) === 'testid', `输入框不在 footer 里：按 data-testid 找到（${r}）`);

  // 11. 没打开对话（右边是空白页）：不贴、不碰剪贴板，告诉用户先打开对话
  await page("document.getElementById('main').remove(); true");
  await userAt("document.getElementById('search').focus()");
  await clipboard.writeText('ORIGINAL');
  r = await insert('no chat');
  await settle();
  check(r === 'no_chat' && (await page("document.getElementById('search').value")) === '' && (await clipboard.readText()) === 'ORIGINAL', `没打开对话：不贴、不碰剪贴板（${r}）`);
  ev = await page('window.__ev');
  check(ev.keys === 0 && ev.enter === 0 && ev.sendClicks === 0, '后面几种情况也没有按键、没发送');
  win.destroy();
}

async function partB(win) {
  const wc = win.webContents;
  await win.loadFile(path.join(__dirname, 'fixtures', 'lite-draft.html'));
  const page = (code) => wc.executeJavaScript(code);
  await page(`(() => {
    const acc = { id: 'l1', proxyLabel: 'DE 7891', direct: false };
    const view = { rev: 1, jid: '4915123456789@s.whatsapp.net', title: 'Anna Müller', chats: [{ jid: '4915123456789@s.whatsapp.net', name: 'Anna Müller', ts: 0, unread: 1, preview: 'Hi' }], messages: [] };
    document.body.append(litePage(acc, { id: 'l1', status: 'open', openJid: view.jid, view }));
    return true;
  })()`);
  const box = () => page("document.querySelector('.lite-compose textarea').value");
  const fill = (req) => page(`window.__fill(${JSON.stringify(req)}).then(() => window.__filled.at(-1))`);

  let r = await fill({ n: 1, id: 'l1', jid: '4915123456789@s.whatsapp.net', text: 'Hallo Anna,\nGröße M ist da.', force: false, focus: false });
  check(r.n === 1 && r.r === 'ok' && (await box()) === 'Hallo Anna,\nGröße M ist da.', '轻量模式：草稿填进软件里的输入框（含换行）');
  check((await page('window.__sent.length')) === 0, '轻量模式：没有调用发送');
  r = await fill({ n: 2, id: 'l1', jid: '4915123456789@s.whatsapp.net', text: 'more', force: false, focus: false });
  check(r.r === 'not_empty' && (await box()) === 'Hallo Anna,\nGröße M ist da.', '轻量模式：输入框里有字时不填（直接放的情况）');
  r = await fill({ n: 3, id: 'l1', jid: '999@s.whatsapp.net', text: 'x', force: true, focus: false });
  check(r.r === 'chat', '轻量模式：要填的对话不是开着的那个时不填');
  check((await page('window.__sent.length')) === 0, '轻量模式：整个过程没有发送');
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 900, height: 600, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    partA();
    await partB(win);
    await partC();
  } catch (e) {
    out(`失败：出错 ${e && e.stack}`);
    failures += 1;
  }
  out(failures ? `\n${failures} 项失败` : '\n全部通过');
  app.exit(failures ? 1 : 0);
}).catch((e) => { out(`失败：${e && e.stack}`); app.exit(1); });
