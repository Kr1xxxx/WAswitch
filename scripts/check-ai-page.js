// AI 接口看页面、点页面、放草稿、发消息（src/ai-page.js、ai-page-lib.js）的自检，在 Electron 里用会动的仿 WhatsApp 页面（fixtures/wa-live.js）跑真的点击和打字。
//   两个号：a 正显示着，b 藏在后台；还有一个仿的软件窗口。查：
//   藏着的号也能打开对话（含翻很远才看得见的）、放草稿、发送，不抢焦点、不动剪贴板，停手后还原成后台；
//   发给对的人、一字不差、每条只发一次；重名、没聊过的号码、没注册的号码；
//   按了没反应、排队、发失败、读不到、打字时对话被切走：都不会发错或重发，说得清发没发；
//   从来没显示过的号也看得到、点得到；AI 点出来的系统菜单交给它看、给它点，用户点的照常弹；
//   用户在用时让开，用户一动就停手；点了停止、锁屏就停；发送按钮只有 send 能点，按键、填字也碰不到它；编号跟着东西走，页面重新加载后旧编号作废。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-ai-page.js（窗口要显示出来，xvfb 下看不见）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BaseWindow, WebContentsView, Menu, clipboard } = require('electron');
const { page } = require('./fixtures/wa-live');
const waPage = require('../src/wa-page');
const { createAiPages } = require('../src/ai-page');
const { createAiReader } = require('../src/ai-read');
const { createMessageReader } = require('../src/read-messages');

let failures = 0;
const say = (s) => fs.writeSync(2, `${s}\n`);
const check = (ok, text) => { say(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(20); } return null; };
const fails = async (p) => { try { const v = await p; return { ok: false, text: `没有报错，返回 ${String(v).slice(0, 80)}` }; } catch (e) { return { ok: true, text: e.message }; } };

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const FAR = Array.from({ length: 60 }, (_, i) => ({ name: `Customer ${i}`, phone: `4917000000${String(i).padStart(2, '0')}`, msgs: [{ min: 1000 + i, body: `Question ${i}` }] }));
const CHATS = [
  { name: 'Anna Müller', phone: '4915111110001', unread: 2, msgs: [{ min: 95, body: 'Do you ship to Berlin?' }] },
  { name: 'Lukas Weber', phone: '4915111110002', msgs: [{ min: 380, me: true, body: 'Hi Lukas, catalog attached.' }] },
  { name: 'Emma 🌸 Schneider', html: 'Emma <img alt="🌸" style="width:14px;height:14px"> Schneider', phone: '4915111110003', msgs: [{ min: 500, body: 'Can I get a discount?' }] },
  { name: 'Maria', phone: '4915111110004', msgs: [{ min: 600, body: 'Hola' }] },
  { name: 'Maria', phone: '34612340005', msgs: [{ min: 700, body: 'Hello again' }] },
  ...FAR,
];
const SHELL = `<!doctype html><meta charset="utf-8"><body style="margin:0;font:14px sans-serif"><h1>设置</h1>
<label><input type="checkbox" id="snd" onchange="document.querySelector('#out').textContent='声音'+(this.checked?'开':'关')"> 提示音</label><p id="out"></p>
<label>语言 <select id="lang"><option value="zh">中文</option><option value="en">English</option><option value="de">Deutsch</option></select></label>
<input id="name" placeholder="账号名字"><input id="pw" type="password" aria-label="代理密码" value="hunter2">
<span>http://user:secret@1.2.3.4:8080</span>
<button onclick="this.replaceWith(Object.assign(document.createElement('button'),{textContent:'已保存'}))">保存</button>
<button id="twin1">删除</button><button id="twin2">删除</button>
<div style="cursor:pointer" onclick="document.querySelector('#out').textContent='点了卡片'">客户卡片</div>
<button onclick="document.title='menu'+Date.now()">账号菜单</button>
<div data-ai-skip>AGY 正在操作<button>停止</button></div>
<div style="height:900px"></div><button onclick="document.querySelector('#out').textContent='到底了'">最下面的按钮</button>
<div id="dlg" style="position:fixed;right:0;top:0;width:10px;height:10px"></div>`;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasw-aipage-'));
  const file = (name, html) => { const f = path.join(dir, name); fs.writeFileSync(f, html); return f; };
  const win = new BaseWindow({ width: 1100, height: 720, show: true });
  const mk = (vis, shownOnce = true) => { const v = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } }); v.setVisible(shownOnce); win.contentView.addChildView(v); v.setBounds({ x: 0, y: 0, width: 1000, height: 640 }); v.setVisible(vis); return v; };
  const shell = mk(true);
  const a = mk(true);
  const b = mk(false);
  const c = mk(false, false); // 从来没显示过
  const views = { a, b, c };
  const js = (v, code) => v.webContents.executeJavaScript(code);
  const accounts = [{ id: 'a', name: 'Sales DE', mode: 'web' }, { id: 'b', name: 'Sales FR', mode: 'web' }, { id: 'c', name: 'Sales ES', mode: 'web' }, { id: 'l', name: 'Lite 1', mode: 'lite' }];
  let locked = false;
  let bShown = false;
  let boxText = '';
  const liteLog = [];
  let navs = 0;
  const now = {}; // 每个号现在这一页的设置，按号码打开时照旧
  const load = (id, over = {}) => { now[id] = over; return views[id].webContents.loadFile(file(`${id}.html`, page({ chats: CHATS, ...over }))); };
  const findAcc = (id) => accounts.find((x) => x.id === id);
  const isLite = (x) => x.mode === 'lite';
  const webContents = (id) => views[id]?.webContents || null;
  const base = { findAcc, isLite, webContents, waPage, lite: () => null };
  const reader = createAiReader({ ...base, openReader: createMessageReader({ ...base, liteOpenChat: () => null }) });
  const deps = {
    findAcc, isLite, webContents, waPage, reader, locked: () => locked, problem: () => false, shell: () => shell.webContents,
    pages: () => Object.values(views).map((v) => v.webContents), showing: (wc) => wc !== c.webContents && (bShown || wc !== b.webContents),
    navigate: async (id, phone) => { navs += 1; await load(id, { ...now[id], openPhone: phone }); return !!await until(() => js(views[id], "!!document.querySelector('#main')"), 1500); },
    show: () => 'switched', dialog: () => boxText,
    giveSize: (wc) => { const v = Object.values(views).find((x) => x.webContents === wc); if (v && !v.getVisible()) { v.setVisible(true); v.setVisible(false); } }, rest: (wc) => wc.setBackgroundThrottling(true), liteOpen: (id, jid) => liteLog.push(['open', jid]), liteFill: async (id, jid, text) => { liteLog.push(['fill', jid, text]); return 'ok'; }, liteSend: async (id, jid, text) => { liteLog.push(['send', jid, text]); return { ok: true }; },
    pace: 0,
  };
  const ai = createAiPages(deps);
  for (const v of [shell, a, b, c]) ai.watch(v.webContents);
  await Promise.all([shell.webContents.loadFile(file('shell.html', SHELL)), load('a'), load('b'), load('c')]);
  const chats = async (id) => (await reader.chats(id, { fresh: true })).chats;
  const chat = async (id, name, n = 0) => (await chats(id)).filter((c) => c.name === name)[n];
  const sent = (v) => js(v, 'window.__sent.map((x) => [x.to, x.body])');
  const box = (v) => js(v, "[...(document.querySelector('#main footer [contenteditable]')?.childNodes || [])].map((n) => n.textContent).join('\\n')");
  const reset = async (id, over) => { await load(id, over); };
  // 用户在开着的对话里接着打了几个字
  const userAdds = (v, t) => js(v, `{ const e = document.querySelector('#main footer [contenteditable]'); e.focus(); getSelection().selectAllChildren(e); getSelection().collapseToEnd(); document.execCommand('insertText', false, ${JSON.stringify(t)}); }`);
  await clipboard.writeText('用户剪贴板里的字');
  win.focus(); a.webContents.focus();
  await wait(200);

  // ---------- 看页面 ----------
  let t = Date.now();
  let s = await ai.page('b');
  check(/没打开对话/.test(s) && /@\d+ row Anna Müller .*Do you ship to Berlin/.test(s) && !/Customer 40/.test(s), `藏在后台的号看得到页面，只给看得见的部分（${s.length} 字，${Date.now() - t} 毫秒）`);
  check(!await js(b, "!!document.querySelector('#main')") && await js(b, 'window.__opened.length') === 0, '只是看，没有点开对话');
  s = await ai.page('');
  check(/checkbox 提示音（关）/.test(s) && /combobox 语言（可选：中文、English、Deutsch）：中文/.test(s) && /button 客户卡片/.test(s), '软件自己的窗口：勾选框、下拉框、能点的卡片都认得出');
  check(!/hunter2|secret/.test(s) && !/停止/.test(s), '密码、代理地址里的账号密码不给 AI，「停止」不列给它');

  // ---------- 点、填、按键、翻页 ----------
  s = (await ai.click('', '提示音')).text;
  check(/声音开/.test(s) && /提示音（开）/.test(s), '点勾选框，返回点完的样子');
  s = await ai.fill('', '语言', 'Deutsch');
  check(await js(shell, "document.querySelector('#lang').value") === 'de', '下拉框填要选的那一项');
  let r = await fails(ai.fill('', '语言', 'Klingon'));
  check(r.ok && /可选：中文、English、Deutsch/.test(r.text), `没有这一项时写明有哪些：${r.text}`);
  await ai.fill('', '账号名字', 'Sales „ES“ 1');
  await ai.fill('', '账号名字', 'Sales IT');
  check(await js(shell, "document.querySelector('#name').value") === 'Sales IT', '填字会换掉原来的');
  r = await fails(ai.click('', '删除'));
  check(r.ok && /有 2 个对得上/.test(r.text) && /@\d+ button 删除/.test(r.text), `有两个一样的就要编号：${r.text}`);
  r = await fails(ai.click('', '不存在的按钮'));
  check(r.ok && /页面上没有/.test(r.text), '没有的东西说没有');
  s = await ai.page('');
  const save = /(@\d+) button 保存/.exec(s)[1];
  s = (await ai.click('', save)).text;
  check(/已保存/.test(s), '按编号点');
  const gone = await ai.click('', save).then(() => null, (e) => e);
  check(gone && /已经不在了/.test(gone.message) && /已保存/.test(gone.page), `编号对应的东西不在了就说，不乱点，把页面现在的样子一起给：${gone?.message}`);
  s = (await ai.click('', '最下面的按钮')).text;
  check(/到底了/.test(s) || await js(shell, "document.querySelector('#out').textContent") === '到底了', '在下面看不见的会先滚过去再点');
  s = await ai.scroll('', 'up');
  check(await js(shell, 'scrollY') < 200, '往上翻');
  r = await fails(ai.press('', 'Ctrl+W'));
  check(r.ok, '不认识的键不按');

  // ---------- 系统菜单、系统窗口 ----------
  const picked = [];
  const popped = [];
  shell.webContents.on('page-title-updated', (_e, title) => {
    if (!title.startsWith('menu')) return;
    const item = (label, over) => ({ label, click: () => picked.push(label), ...over });
    const menu = Menu.buildFromTemplate([item('编辑'), { type: 'separator' }, item('不弹通知', { type: 'checkbox', checked: true }), item('稍后跟进', { enabled: false }), { label: '缩放', submenu: [item('放大'), item('缩小')] }, item('看不见的', { visible: false })]);
    if (!ai.takeMenu(menu)) popped.push(title);
  });
  s = (await ai.click('', '账号菜单')).text;
  check(/\[菜单\]\n@m1 menuitem 编辑\n@m2 menuitem 不弹通知（开）\n@m3 menuitem 稍后跟进（不能点）\n@m4 menuitem 缩放 › 放大\n@m5 menuitem 缩放 › 缩小$/.test(s) && !popped.length, `AI 点出来的菜单不弹，列给它看：${s.split('[菜单]')[1]?.replace(/\n/g, ' ')}`);
  s = (await ai.click('', '@m5')).text;
  check(picked.join() === '缩小' && !/\[菜单\]/.test(s), '按编号点菜单里的项，点完菜单收起');
  await ai.click('', '账号菜单');
  await ai.click('', '放大');
  check(picked.join() === '缩小,放大', '按字点也行，子菜单里的不用写全');
  await ai.click('', '账号菜单');
  r = await fails(ai.click('', '稍后跟进'));
  check(r.ok && /现在不能点/.test(r.text) && picked.length === 2, `灰的项点不了：${r.text}`);
  await ai.click('', '账号菜单');
  s = (await ai.click('', '客户卡片')).text;
  check(!/\[菜单\]/.test(s) && picked.length === 2, '点别的地方，菜单收起');
  const at0 = await js(shell, "(() => { const r = [...document.querySelectorAll('button')].find((x) => x.textContent === '账号菜单').getBoundingClientRect(); return { x: Math.round(r.x + 5), y: Math.round(r.y + 5) }; })()");
  for (const type of ['mouseDown', 'mouseUp']) shell.webContents.sendInputEvent({ type, ...at0, button: 'left', clickCount: 1 });
  await until(() => popped.length, 1000);
  check(popped.length === 1, '用户自己点的，菜单照常弹');
  boxText = '删除「Sales DE」？';
  s = await ai.page('');
  boxText = '';
  check(/弹着一个系统窗口，只有用户能点：「删除「Sales DE」？」/.test(s), '弹着系统窗口时告诉 AI 在等用户');
  await wait(3100); // 刚才是「用户」点的，隔一会儿 AI 再动

  // ---------- 从来没显示过的号 ----------
  check(await js(c, 'innerWidth') === 0, '从来没显示过的号，页面大小是 0（Electron 就是这样）');
  const seen0 = await Promise.all([ai.page('c'), ai.page('c'), ai.page('c')]);
  check(seen0.every((x) => /row Anna Müller/.test(x)), '几个一起看，都看得到对话列表');
  await until(async () => await js(c, 'document.visibilityState') === 'hidden', 3000);
  check(await js(c, 'document.visibilityState') === 'hidden' && !c.webContents.debugger.isAttached() && !c.getVisible(), '看完还原成后台，没有显示出来');
  await ai.open('c', await chat('c', 'Anna Müller'));
  check(await js(c, "document.querySelector('#main header [title]').title") === 'Anna Müller', '点得开它的对话');

  // ---------- 后台的号：打开、放草稿 ----------
  const before = await js(a, 'document.hasFocus()');
  await ai.open('b', await chat('b', 'Lukas Weber'));
  check(await js(b, "document.querySelector('#main header [title]').title") === 'Lukas Weber', '后台的号打开对话');
  t = Date.now();
  await ai.open('b', await chat('b', 'Customer 55'));
  check(await js(b, "document.querySelector('#main header [title]').title") === 'Customer 55' && navs === 0, `要翻很远才看得见的也点得到，不重新加载页面（${Date.now() - t} 毫秒）`);
  await until(() => js(b, "document.querySelector('#pane-side').scrollTop === 0"), 1000);
  check(await js(b, "document.querySelector('#pane-side').scrollTop") === 0, '翻完把列表放回原来的位置');
  // 窗口缩在托盘里：页面照常画，列表照样翻得动
  await until(async () => await js(b, 'document.visibilityState') === 'hidden', 3000);
  win.hide();
  await wait(300);
  t = Date.now();
  await ai.open('b', await chat('b', 'Customer 52'));
  check(await js(b, "document.querySelector('#main header [title]').title") === 'Customer 52' && navs === 0, `窗口缩在托盘里也翻得到、点得到，不重新加载页面（${Date.now() - t} 毫秒）`);
  await until(async () => await js(b, 'document.visibilityState') === 'hidden', 3000);
  check(await js(b, 'document.visibilityState') === 'hidden', '在托盘里停手后也还原成后台');
  win.show();
  const text = 'Hi Anna,\nyes, we ship to Berlin 🙂 (3–5 days).\n\nPrice: €120 "net" & <b>no</b> VAT\nhttps://example.com/a?b=1';
  await ai.draft('b', await chat('b', 'Anna Müller'), text);
  check(await box(b) === text, '草稿一字不差：换行、表情、符号、链接');
  await ai.draft('b', await chat('b', 'Emma 🌸 Schneider'), 'Hi Emma, 5% from 50 trays.');
  await ai.draft('b', await chat('b', 'Anna Müller'), text);
  check(await box(b) === text && !(await sent(b)).length, '几个对话各放一条，再放一样的不会放两遍，都没有发送');
  // 自己放的草稿、用户没改过：能换。改过一个字就是用户的了
  let old1 = '';
  await ai.draft('b', await chat('b', 'Anna Müller'), 'Hi Anna, 3 days.', { replaced: (x) => { old1 = x; } });
  check(await box(b) === 'Hi Anna, 3 days.' && /^Hi Anna, yes, we ship/.test(old1), 'AI 换掉自己之前放的草稿，说一声换掉了什么');
  await userAdds(b, ' OK?');
  r = await fails(ai.draft('b', await chat('b', 'Anna Müller'), 'Something else'));
  check(r.ok && /已经有没发的字/.test(r.text) && await box(b) === 'Hi Anna, 3 days. OK?', `用户改过就不动：${r.text.slice(0, 60)}`);
  r = await fails(ai.send('b', await chat('b', 'Anna Müller'), 'Something else'));
  check(r.ok && /已经有没发的字/.test(r.text) && !(await sent(b)).length, '发消息也不动用户改过的字');
  check(await clipboard.readText() === '用户剪贴板里的字', '没有动剪贴板');
  check(before && await js(a, 'document.hasFocus()') && a.webContents.isFocused(), '没有抢走用户正在用的页面的焦点');
  await wait(400);
  check(await js(b, 'document.visibilityState') === 'hidden' && !b.webContents.debugger.isAttached(), '停手后还原成后台');

  // ---------- 发送 ----------
  await reset('b');
  const jobs = [['Anna Müller', 'Hi Anna'], ['Lukas Weber', 'Hi Lukas,\nany news?'], ['Emma 🌸 Schneider', 'Hi Emma 🌸']];
  const out = [];
  for (const [n, x] of jobs) out.push(await ai.send('b', await chat('b', n), x));
  check(out.join() === 'sent,sent,sent' && JSON.stringify(await sent(b)) === JSON.stringify(jobs), `三条各发给对的人，每条只发一次：${JSON.stringify(await sent(b))}`);
  await ai.draft('b', await chat('b', 'Anna Müller'), 'From the draft');
  r = await ai.send('b', await chat('b', 'Anna Müller'), 'From the draft');
  check(r === 'sent' && (await sent(b)).filter((x) => x[1] === 'From the draft').length === 1, '先放草稿再发同一段：只发一次');
  r = await ai.send('b', await chat('b', 'Anna Müller'), 'From the draft');
  check(r === 'sent' && (await sent(b)).filter((x) => x[1] === 'From the draft').length === 2, '用户真的要再发一条一样的，也认得出新发的那条');
  await ai.send('b', await chat('b', 'Maria', 1), 'Para la segunda Maria');
  check((await js(b, 'window.__sent.at(-1).phone')) === '34612340005' && navs === 1, '重名的按号码打开，发给对的那个');
  s = await ai.page('b');
  const old = /(@\d+) row /.exec(s)[1];
  await ai.send('b', { key: '', name: '', number: '33612345678' }, 'Bonjour');
  check((await js(b, 'window.__sent.at(-1).phone')) === '33612345678', '没聊过的号码也能发');
  r = await fails(ai.click('b', old));
  check(r.ok && /已经不在了/.test(r.text), `打开新号码会重新加载页面，之前的编号都作废，不会指到别的东西：${r.text}`);
  r = await fails(ai.send('b', { key: '', name: '', number: '1234567' }, 'x'));
  check(r.ok && /没有注册/.test(r.text) && !(await sent(b)).length, `没注册的号码：${r.text}`);

  // ---------- 发送时出错 ----------
  const bad = async (fault, want, name) => {
    await reset('b', { fault });
    const c = await chat('b', 'Anna Müller');
    let got;
    try { got = await ai.send('b', c, 'Hi Anna'); } catch (e) { got = e.message; }
    const n = (await sent(b)).length;
    check(want(got, n), `${name}：${got}（发了 ${n} 条）`);
  };
  await bad('slow', (g, n) => g === 'sent' && n === 1, '对话开得慢');
  await bad('jump', (g, n) => /没有发|切走/.test(g) && n === 0, '打字时对话被切走');
  await bad('queue', (g, n) => g === 'queued' && n === 1, '断网在排队');
  await bad('fail', (g, n) => /没发出去/.test(g) && n === 1, 'WhatsApp 说发失败');
  await bad('lost', (g, n) => g === 'unknown' && n === 1, '发了但读不到');
  await bad('stuck', (g, n) => /没有发出去/.test(g) && n === 0, '按发送没反应');

  // ---------- 发文件 ----------
  await reset('b');
  a.webContents.focus();
  await until(() => js(b, '!document.hasFocus()'), 2000);
  const pdf = file('Price list 2026.pdf', '%PDF-1.4 test');
  const png = file('Lash tray.png', 'png');
  const how = [await ai.sendFile('b', await chat('b', 'Lukas Weber'), pdf), await ai.sendFile('b', await chat('b', 'Emma 🌸 Schneider'), png)];
  s = JSON.stringify(await sent(b));
  check(how.join() === 'sent,sent' && s === JSON.stringify([['Lukas Weber', '[文件] Price list 2026.pdf (13)'], ['Emma 🌸 Schneider', '[文件] Lash tray.png (3)']]), `文件放进对的对话、看到预览再发，内容没变（${s}）`);
  check(!(await js(b, 'document.hasFocus()')), '发文件也没有让藏着的页面拿到焦点');
  // 新版 WhatsApp 预览页按钮变成「发送 1 项所选内容」且无 send 图标：仍能认出并发送，不误认旁边的「发送反馈」
  await reset('b', { fault: 'countedSend' });
  const c1 = await ai.sendFile('b', await chat('b', 'Lukas Weber'), pdf);
  check(c1 === 'sent' && JSON.stringify(await sent(b)) === JSON.stringify([['Lukas Weber', '[文件] Price list 2026.pdf (13)']]), `新版计数发送按钮「发送 1 项所选内容」也能识别并发送（${c1}）`);
  // 拖放未触发预览时，自动走 CDP DOM.setFileInputFiles 兜底；侧栏 #side 里的无关文件框不会被误选，同一对话连续发图 + PDF 都成功
  await reset('b', { fault: 'inputFallback' });
  await js(b, `document.querySelector('#side').insertAdjacentHTML('beforeend', '<input id="side-avatar-in" type="file" accept="image/*" style="display:none">'); window.__sideInputChanged = 0; document.querySelector('#side-avatar-in').addEventListener('change', () => { window.__sideInputChanged += 1; });`);
  a.webContents.focus();
  await until(() => js(b, '!document.hasFocus()'), 2000);
  const fb = [await ai.sendFile('b', await chat('b', 'Lukas Weber'), png), await ai.sendFile('b', await chat('b', 'Lukas Weber'), pdf)];
  const fbSent = JSON.stringify(await sent(b));
  check(fb.join() === 'sent,sent' && fbSent === JSON.stringify([['Lukas Weber', '[文件] Lash tray.png (3)'], ['Lukas Weber', '[文件] Price list 2026.pdf (13)']]), `拖放失效时自动走文件输入兜底，同一对话连续发图片和 PDF 都成功（${fbSent}）`);
  check(!(await js(b, "!!document.querySelector('#over')")) && !(await js(b, 'document.hasFocus()')) && (await js(b, 'window.__sideInputChanged')) === 0, '兜底发完不残留拖放蒙层、不抢焦点、也不误触侧栏文件框');
  r = await deps.reader.messages('b', await chat('b', 'Lukas Weber'), 5);
  check(r.messages.at(-1).text === '[文件] Price list 2026.pdf', '发出去的文件读得到名字');
  await ai.draft('b', await chat('b', 'Anna Müller'), 'half');
  await userAdds(b, '!');
  r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
  check(r.ok && /输入框里有没发的字/.test(r.text) && (await sent(b)).length === 2 && await box(b) === 'half!', `输入框里有用户的字：先不发文件（${r.text}）`);
  await ai.fill('b', 'Type to Anna Müller', 'Here it is.');
  let old2 = '';
  r = await ai.sendFile('b', await chat('b', 'Anna Müller'), pdf, { replaced: (x) => { old2 = x; } });
  s = JSON.stringify((await sent(b)).at(-1));
  check(r === 'sent' && old2 === 'Here it is.' && s === JSON.stringify(['Anna Müller', '[文件] Price list 2026.pdf (13)']), `是 AI 自己填的字：先拿掉再发文件，不会带上（${s}）`);
  // 预览里不止一个文件（例如「发送 2 项所选内容」）：发单个文件时拒绝发送，防止误双发
  await reset('b', { fault: 'countedSend2' });
  r = await fails(ai.sendFile('b', await chat('b', 'Lukas Weber'), pdf));
  check(r.ok && /不止一个文件/.test(r.text) && !(await sent(b)).length, `预览里不止一个文件时拒发防双发（${r.text}）`);
  await reset('b', { fault: 'stuck' });
  r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
  check(r.ok && /预览还开着，没有发出去/.test(r.text) && !(await sent(b)).length, `按发送没反应：${r.text}`);
  r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
  check(r.ok && /还没发的预览/.test(r.text), `已经开着一页预览：不再叠一份（${r.text}）`);
  await reset('b', { fault: 'nofile' });
  r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
  check(r.ok && /没等到预览，没有发/.test(r.text) && !(await sent(b)).length, `文件没放进去：${r.text}`);
  await reset('b', { fault: 'cover' });
  s = await ai.sendFile('b', await chat('b', 'Lukas Weber'), pdf);
  check(s === 'sent' && (await sent(b)).join() === 'Lukas Weber,[文件] Price list 2026.pdf (13)', '预览出来后顶栏和消息都读不到：按内存里记的对话核对，照样发对人');
  for (const [fault, what] of [['dragjump', '放下之前页面换到别的对话'], ['dropjump', '放下那一刻页面换到别的对话，预览又盖住顶栏'], ['blind', '预览出来后，顶栏和内存里都看不出开着谁']]) {
    await reset('b', { fault });
    r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
    const left = await js(b, "!!document.querySelector('#preview')");
    check(r.ok && (fault === 'dragjump' ? /切走/ : /没有发/).test(r.text) && !(await sent(b)).length && left === (fault !== 'dragjump') && !await js(b, "!!document.querySelector('#over')"), `${what}：不发（${r.text}，预览${left ? '还' : '没'}开着）`);
  }
  await reset('b');
  const lockIt = until(() => js(b, "!!document.querySelector('#over')"), 5000).then(() => { locked = true; });
  r = await fails(ai.sendFile('b', await chat('b', 'Anna Müller'), pdf));
  await lockIt;
  locked = false;
  check(r.ok && /锁定/.test(r.text) && !(await sent(b)).length && await until(() => js(b, "!document.querySelector('#over, #preview')"), 1000), `拖到一半锁屏：不放下，页面上不留东西（${r.text}）`);
  b.webContents.setZoomFactor(1.5);
  r = await ai.sendFile('b', await chat('b', 'Anna Müller'), pdf).catch((e) => e.message);
  b.webContents.setZoomFactor(1);
  check(r === 'sent' && (await sent(b)).length === 1, `页面放大到 150%，文件照样放得进去（${r}）`);
  r = await fails(ai.sendFile('l', { key: 'x', name: 'Jonas' }, pdf));
  check(r.ok && /轻量号还不能发文件/.test(r.text), '轻量号：说明只能发文字');

  // 用户上次在这个号里开着 Emma，现在这个号藏着。Emma 又来了消息，AI 去这个号里做别的：Emma 那条不能变成已读
  await reset('b');
  a.webContents.focus(); // 页面一加载就抢走焦点，软件里由 focus-guard.js 还回去
  await until(() => js(b, '!document.hasFocus()'), 2000);
  await ai.open('b', await chat('b', 'Emma 🌸 Schneider'));
  await js(b, "window.__receive('4915111110003', 'Are you there?')");
  await wait(100);
  await ai.click('b', 'Archived');
  await ai.press('b', 'Escape');
  await ai.click('b', 'Archived');
  await ai.open('b', await chat('b', 'Lukas Weber'));
  await ai.draft('b', await chat('b', 'Anna Müller'), 'Hi Anna');
  s = await js(b, 'JSON.stringify(window.__read)');
  check(!s.includes('Emma') && (await chat('b', 'Emma 🌸 Schneider')).unread === 1, `藏着的号里，AI 做别的事不会把正开着的对话标成已读（标了：${s}）`);
  b.webContents.focus();
  check(await until(() => js(b, "window.__read.includes('Anna Müller')"), 2000), '对照：页面看得见又有焦点时，自检的页面会标已读');
  a.webContents.focus();

  // 点下去那一刻列表正好重画，这一下落空：再点一下，不去重新加载页面
  await reset('b', { fault: 'miss' });
  const navs0 = navs;
  await ai.open('b', await chat('b', 'Lukas Weber'));
  check(navs === navs0 && JSON.stringify(await js(b, 'window.__opened')) === '["Lukas Weber"]', `点空了会再点一下，不重新加载页面（重新加载 ${navs - navs0} 次）`);
  // 按编号点也一样；对话已经换了的不再点，别的按钮更不再点
  const kinds = [await ai.click('b', 'Anna Müller'), await ai.click('b', 'Menu'), await ai.click('b', 'Archived')].map((r) => r.inChat);
  check(JSON.stringify(kinds) === '[true,true,false]', `分得出点的是不是一个对话或者对话里的东西（${kinds.join()}）`);
  await reset('b');
  const lostClick = async (what) => { await js(b, "window.__fault = 'miss'; window.__downs = 0; window.__opened.length = 0; if (!window.__counts) { window.__counts = 1; addEventListener('mousedown', () => { window.__downs += 1; }, true); } true"); const r = await ai.click('b', what); return { note: r.note, got: JSON.stringify(await js(b, '[window.__downs, window.__opened]')) }; };
  let lost = await lostClick('Anna Müller');
  check(!lost.note && lost.got === '[2,["Anna Müller"]]', `按编号点左侧的一行，松开前列表重画了：再点一次，打开的是对的人（${JSON.stringify(lost)}）`);
  await js(b, "document.querySelector('#pane-side').addEventListener('mousedown', () => { const t = document.querySelector('#main header [title]'); t.title = 'Lukas Weber'; t.textContent = 'Lukas Weber'; }, { once: true }); true");
  lost = await lostClick('Emma 🌸 Schneider');
  check(/不一定算点中/.test(lost.note) && lost.got.startsWith('[1,'), `按下时对话已经换了：不再点，照实说（${JSON.stringify(lost)}）`);
  await reset('b');

  // 页面刚加载完、还没画出第一帧（电脑慢、显卡进程还没起来）：这时候的点击会被浏览器直接丢掉，要等画出来再点
  if (process.platform !== 'win32') {
    const gpu = app.getAppMetrics().find((p) => p.type === 'GPU').pid;
    process.kill(gpu, 'SIGSTOP');
    setTimeout(() => process.kill(gpu, 'SIGCONT'), 2500);
    await reset('b');
    await js(b, "window.__early = []; addEventListener('mousedown', () => window.__early.push(!performance.getEntriesByType('paint').length), true); true");
    t = Date.now();
    await ai.open('b', await chat('b', 'Lukas Weber'));
    s = await js(b, 'JSON.stringify([window.__opened, window.__early])');
    check(s === '[["Lukas Weber"],[false]]', `页面还没画出来时先等着，画出来再点（${Date.now() - t} 毫秒，${s}）`);
  }

  // WhatsApp 改版、看不出现在开着哪个对话时：名字不重复的照常发，有重名的不发
  await reset('b', { fault: 'blind' });
  r = await ai.send('b', await chat('b', 'Lukas Weber'), 'Hi Lukas');
  check(JSON.stringify(await sent(b)) === JSON.stringify([['Lukas Weber', 'Hi Lukas']]), '看不出开着哪个对话，但名字只有一个：照常发');
  await reset('b', { fault: 'blind', chats: [CHATS[3], ...FAR, { ...CHATS[4], msgs: [{ min: 90000, body: 'Hello again' }] }] });
  r = await fails(ai.send('b', await chat('b', 'Maria', 1), 'Para la segunda Maria'));
  check(r.ok && /认不出是不是 \+34612340005/.test(r.text) && !(await sent(b)).length, `看不出开着哪个对话，又有两个 Maria：不发（${r.text}）`);

  // ---------- 发送按钮只有 send 能点 ----------
  await reset('b');
  await ai.draft('b', await chat('b', 'Anna Müller'), 'Draft');
  r = await fails(ai.click('b', 'Send'));
  check(r.ok && /send 工具/.test(r.text) && !(await sent(b)).length, `operate 点不了发送：${r.text}`);
  await ai.click('b', 'Type to Anna Müller');
  r = await fails(ai.press('b', 'Enter'));
  check(r.ok && !(await sent(b)).length, '光标在输入框里时不能按 Enter 发出去');
  await ai.press('b', 'Shift+Enter');
  check(!(await sent(b)).length && /Draft.*<br>/.test(await js(b, "document.querySelector('#main footer [contenteditable]').innerHTML")), 'Shift+Enter 只换行');
  await ai.press('b', 'Tab');
  check(await js(b, "document.activeElement.getAttribute('aria-label')") === 'Send', '按 Tab，光标到了发送按钮上');
  for (const k of ['Enter', 'Space', 'Shift+Enter', 'Shift+Space']) {
    r = await fails(ai.press('b', k));
    check(r.ok && /send 工具/.test(r.text) && !(await sent(b)).length, `光标在发送按钮上，按 ${k} 也发不出去`);
  }
  r = await fails(ai.fill('b', 'Send', 'x'));
  check(r.ok && /不是能打字的地方/.test(r.text) && !(await sent(b)).length, '往发送按钮里填字：不会点到它');
  // 转发：operate 准备好，send 点发送
  await ai.click('b', 'Menu');
  await ai.click('b', 'Forward last message');
  await ai.click('b', 'Lukas Weber').catch(async () => { const p = await ai.page('b'); await ai.click('b', /(@\d+) checkbox Lukas Weber/.exec(p)[1]); });
  s = await ai.page('b');
  const go = /(@\d+) button[^\n]*\s*$/.exec(s.trim());
  r = await fails(ai.click('b', go[1]));
  check(r.ok && /发送按钮/.test(r.text) && !(await sent(b)).length, '弹窗里的发送按钮也认得出');
  r = await ai.click('b', go[1], { send: true });
  check(r.open === 'Anna Müller', '记得下是在哪个对话里点的发送');
  check(JSON.stringify(await sent(b)) === JSON.stringify([['Lukas Weber', 'Do you ship to Berlin?']]), 'send 工具点准备好的发送：转发出去了');
  r = await fails(ai.click('b', 'Menu', { send: true }));
  check(r.ok && /不是发送按钮/.test(r.text), 'send 工具不能拿来点别的');
  await ai.click('b', 'Menu');
  await ai.click('b', 'Archive chat');
  check((await chat('b', 'Anna Müller')).archived, '点菜单归档了对话');

  // ---------- 缩放 ----------
  await reset('b');
  b.webContents.setZoomFactor(1.25);
  await wait(100);
  await ai.open('b', await chat('b', 'Lukas Weber'));
  check(await js(b, "document.querySelector('#main header [title]').title") === 'Lukas Weber', '页面放大 125% 也点得准');
  b.webContents.setZoomFactor(1);

  // ---------- 用户在用、停止、锁屏 ----------
  const user = (v, type = 'keyDown') => (type === 'keyDown' ? v.webContents.emit('before-input-event', { preventDefault() {} }, { type, key: 'a' }) : v.webContents.emit('before-mouse-event', { preventDefault() {} }, { type }));
  user(a);
  r = await fails(ai.click('a', 'Lukas Weber'));
  check(r.ok && /用户正在用/.test(r.text) && !(await js(a, 'window.__opened.length')), `用户刚在这个号里打过字：不动它（${r.text}）`);
  r = await fails(ai.click('', '客户卡片'));
  check(r.ok && /用户正在用/.test(r.text), '用户正看着的号里在打字：软件的窗口也不动');
  await ai.open('b', await chat('b', 'Anna Müller'));
  check(true, '别的号照常能操作');
  // 从这里起按真的手速
  deps.pace = undefined;
  bShown = true;
  await reset('b');
  let p = fails(ai.send('b', await chat('b', 'Lukas Weber'), 'Too late'));
  await until(() => js(b, "!!document.querySelector('#main')"));
  user(b, 'mouseDown');
  r = await p;
  check(r.ok && /已停手/.test(r.text) && !(await sent(b)).length, `用户点了一下：马上停手，没发出去（${r.text}）`);
  bShown = false;
  await reset('b');
  const stop = new AbortController();
  p = fails(ai.send('b', await chat('b', 'Lukas Weber'), 'Too late', { signal: stop.signal }));
  await until(async () => (await box(b)) === 'Too late');
  stop.abort();
  r = await p;
  check(r.ok && /已停止/.test(r.text) && !(await sent(b)).length, '字放好了还没按发送时点停止：没发出去');
  locked = true;
  r = await fails(ai.open('b', { key: '', name: 'Anna Müller', number: '' }));
  check(r.ok && /锁定/.test(r.text), '锁屏时不动');
  locked = false;

  // ---------- 手速 ----------
  await reset('b');
  t = Date.now();
  await ai.send('b', await chat('b', 'Anna Müller'), 'One');
  const one = Date.now() - t;
  await ai.send('b', await chat('b', 'Lukas Weber'), 'Two');
  const at2 = await js(b, 'window.__sent.map((x) => x.at)');
  check(at2.length === 2 && at2[1] - at2[0] >= 2500 && at2[1] - at2[0] < 9000 && one < 5000, `像人的手速：发一条 ${one} 毫秒，换一个人再发隔 ${at2[1] - at2[0]} 毫秒`);
  await Promise.all([ai.open('b', await chat('b', 'Emma 🌸 Schneider')), ai.open('b', await chat('b', 'Lukas Weber'))]);
  check(await js(b, "document.querySelector('#main header [title]').title") === 'Lukas Weber', '同一个号的事一件一件排着做');

  // ---------- 轻量号 ----------
  const J = '4915199990001@s.whatsapp.net';
  await ai.draft('l', { key: J, name: 'Jonas' }, 'Hi Jonas');
  await ai.send('l', { key: J, name: 'Jonas' }, 'Hi Jonas');
  check(JSON.stringify(liteLog) === JSON.stringify([['open', J], ['fill', J, 'Hi Jonas'], ['send', J, 'Hi Jonas']]), '轻量号：草稿放进它的输入框，发送走它自己的发送');
  r = await fails(ai.send('l', { key: '', name: '', number: '491234567890' }, 'x'));
  check(r.ok && /没有聊天记录/.test(r.text), '轻量号没聊过的人不能先发');

  // ---------- 页面没了 ----------
  await reset('b');
  p = fails(ai.send('b', await chat('b', 'Anna Müller'), 'Crash'));
  await wait(300);
  b.webContents.close();
  r = await p;
  check(r.ok, `做到一半页面关掉：停下，不会卡住（${r.text}）`);

  say(failures ? `\n${failures} 项失败` : '\n全部通过');
  fs.rmSync(dir, { recursive: true, force: true });
  app.exit(failures ? 1 : 0);
}
app.whenReady().then(main).catch((e) => { say(`失败：${e.stack}`); app.exit(1); });
setTimeout(() => { say('失败：超时'); app.exit(1); }, 150 * 1000);
