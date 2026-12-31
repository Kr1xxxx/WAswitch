// AI 点得准不准、省不省的自检（src/ai-page.js、ai-page-lib.js），在 Electron 里跑真的点击。查：
//   编号只认一样东西：列表重画后照旧，换成别人、翻过页、弹窗里的同名行都不会指错；
//   点完核对：点中、没变化、点到别的、按下以后重画、被浏览器丢掉的，各说各的；只有确实丢了的才再点一次；
//   换了对话，发送按钮的旧编号不能用；点了发送以后页面卡住，不说成没有发；
//   少给字：弹窗挡住整页时只列弹窗，不给译文，开着对话时列表预览给短的，消息标明谁发的，没找到时列名字相近的；
//   省电：看得见的页面不开截屏流，做到一半藏起来就开，换对话前的等待里停掉。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-ai-exact.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BaseWindow, WebContentsView } = require('electron');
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
const fails = async (p) => { try { await p; return { message: '没有报错' }; } catch (e) { return e; } };
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const LONG = 'We need two hundred trays of the volume lashes before the end of next month, can you confirm the delivery date?';
const CHATS = [
  { name: 'Anna Müller', phone: '4915111110001', msgs: [{ min: 95, body: 'Do you ship to Berlin?' }, { min: 90, me: true, body: 'Yes, we do.' }] },
  { name: 'Lukas Weber', phone: '4915111110002', msgs: [{ min: 380, body: LONG }] },
  { name: 'Emma Schneider', phone: '4915111110003', msgs: [{ min: 500, body: 'Can I get a discount?' }] },
  ...Array.from({ length: 40 }, (_, i) => ({ name: `Customer ${i}`, phone: `4917000000${String(i).padStart(2, '0')}`, msgs: [{ min: 1000 + i, body: `Question ${i}` }] })),
];
// 软件窗口的位置上放一个专门为难人的页面
const SHELL = `<!doctype html><meta charset="utf-8"><body style="margin:0;font:14px sans-serif">
<button id="dead">没反应的</button><button id="swap">一按就重画</button><button id="slow">页面卡住</button><button id="lost">会丢的</button><p id="out"></p>
<div id="list" style="height:200px;overflow:auto"></div>
<div id="jump" style="height:90px"><button style="display:block;height:30px">甲</button><button style="display:block;height:30px">乙</button></div>
<div id="hole"></div>
<script>
  window.log = [];
  const $ = (s) => document.querySelector(s);
  for (const t of ['mousedown', 'click']) document.addEventListener(t, (e) => log.push(t + ' ' + (e.target.closest('button,[role=row]')?.dataset.n || e.target.closest('button,[role=row]')?.textContent || e.target.tagName)), true);
  window.rows = (names) => { $('#list').innerHTML = names.map((n) => '<div role="row" tabindex="0" style="height:30px"><span title="' + n + '">' + n + '</span></div>').join(''); };
  rows(['Anna', 'John', 'Maria', 'Maria', ...Array.from({ length: 30 }, (_, i) => 'Row ' + i)]);
  $('#swap').addEventListener('mousedown', () => { $('#swap').outerHTML = '<button id="swap">一按就重画</button>'; });
  $('#slow').addEventListener('mousemove', () => { const t = Date.now(); while (Date.now() - t < 900); }, { once: true });
  $('#slow').addEventListener('click', () => { $('#out').textContent += '动了'; });
  $('#lost').addEventListener('click', () => { $('#out').textContent += '丢了又点'; });
  $('#jump').firstElementChild.addEventListener('mousemove', () => { $('#jump').insertAdjacentHTML('afterbegin', '<button style="display:block;height:30px">新来的</button>'); }, { once: true });
</script>`;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasw-aiexact-'));
  const file = (name, html) => { const f = path.join(dir, name); fs.writeFileSync(f, html); return f; };
  const win = new BaseWindow({ width: 1100, height: 720, show: true });
  const mk = (vis) => { const v = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } }); win.contentView.addChildView(v); v.setBounds({ x: 0, y: 0, width: 1000, height: 640 }); v.setVisible(vis); return v; };
  const shell = mk(true);
  const a = mk(true);
  const b = mk(false);
  const views = { a, b };
  const js = (v, code) => v.webContents.executeJavaScript(code);
  const shown = new Set([shell.webContents, a.webContents]);
  const accounts = [{ id: 'a', name: 'Sales DE', mode: 'web' }, { id: 'b', name: 'Sales FR', mode: 'web' }];
  const base = { findAcc: (id) => accounts.find((x) => x.id === id), isLite: () => false, webContents: (id) => views[id]?.webContents || null, waPage, lite: () => null };
  const reader = createAiReader({ ...base, openReader: createMessageReader({ ...base, liteOpenChat: () => null }) });
  const logs = [];
  const deps = {
    ...base, reader, locked: () => false, problem: () => false, shell: () => shell.webContents, pages: () => [a.webContents, b.webContents], showing: (wc) => shown.has(wc),
    navigate: async () => false, show: () => 'switched', dialog: () => '', giveSize: () => {}, rest: (wc) => wc.setBackgroundThrottling(true), log: (m) => logs.push(m), pace: 0,
  };
  const ai = createAiPages(deps);
  const load = (id) => views[id].webContents.loadFile(file(`${id}.html`, page({ chats: CHATS })));
  await Promise.all([shell.webContents.loadFile(file('shell.html', SHELL)), load('a'), load('b')]);
  const chat = async (id, name) => (await reader.chats(id, { fresh: true })).chats.find((c) => c.name === name);
  // 记下截屏流的开关
  const casts = [];
  for (const v of [shell, a, b]) {
    const d = v.webContents.debugger;
    const send = d.sendCommand.bind(d);
    d.sendCommand = (m, ...r) => { if (/Screencast$/.test(m)) casts.push([v, m.replace('Page.', '').replace('Screencast', ''), Date.now()]); return send(m, ...r); };
  }
  const starts = (v) => casts.filter((x) => x[0] === v && x[1] === 'start').length;
  const ref = (s, what) => (new RegExp(`(@\\d+) ${what}`).exec(s) || [])[1];
  await wait(300);

  // ---------- 编号 ----------
  let s = await ai.page('');
  const [anna, john, maria] = ['row Anna', 'row John', 'row Maria'].map((x) => ref(s, x));
  await js(shell, "rows(['New', 'Anna', 'John', 'Maria', 'Maria'])");
  s = await ai.page('');
  check(ref(s, 'row Anna') === anna && ref(s, 'row John') === john && ref(s, 'row New') !== anna, `列表整个重画：还是那个人的，编号照旧（${anna}）`);
  check(ref(s, 'row Maria') !== maria, '同名的有两个，分不清：换新编号');
  await js(shell, "rows(['Anna', 'New', 'John'])");
  await js(shell, 'log.length = 0');
  await ai.click('', john);
  check((await js(shell, 'log')).includes('click John'), '看完以后又重画了，按编号还是点到那个人');
  s = await ai.page('');
  const was = ref(s, 'row Anna');
  await js(shell, "{ const t = document.querySelector('#list [title]'); t.title = 'Peter'; t.textContent = 'Peter'; log.length = 0; }");
  let r = await fails(ai.click('', was));
  check(/已经不在了/.test(r.message) && !(await js(shell, 'log')).length, `同一个元素换成了别人：旧编号不点（${r.message}）`);
  check(ref(await ai.page(''), 'row Peter') !== was, '换成别人就换编号');
  await js(shell, "rows(['John', ...Array.from({ length: 30 }, (_, i) => 'Row ' + i)])");
  const john1 = ref(await ai.page(''), 'row John');
  await js(shell, "document.querySelector('#list').scrollTop = 300; rows([...Array.from({ length: 12 }, (_, i) => 'Row ' + (i + 50)), 'John', 'Row 70', 'Row 71', 'Row 72', 'Row 73', 'Row 74'])");
  await wait(100);
  await js(shell, 'log.length = 0');
  r = await fails(ai.click('', john1));
  check(/已经不在了/.test(r.message) && !(await js(shell, 'log')).length && ref(await ai.page(''), 'row John') !== john1, '翻过页以后又出现一个同名的，不当成原来那个');
  await js(shell, "rows(['John', 'Anna'])");
  const john2 = ref(await ai.page(''), 'row John');
  await js(shell, `rows(['Anna']); document.querySelector('#hole').innerHTML = '<div role="dialog" aria-label="转发给" style="position:fixed;inset:0;background:white"><div role="row" tabindex="0"><span title="John">John</span></div><button>取消</button></div>'`);
  s = await ai.page('');
  check(ref(s, 'row John') && ref(s, 'row John') !== john2 && /已经不在了/.test((await fails(ai.click('', john2))).message), '弹窗里的同名行不是列表里那一行');

  // ---------- 弹窗 ----------
  check(/^页面：.*\n\[弹窗\]\n/.test(s) && !/row Anna|没反应的/.test(s) && /弹窗后面的点不到/.test(s), `弹窗挡住整页：只列弹窗里的（${s.split('\n').length} 行）`);
  await js(shell, `document.body.insertAdjacentHTML('beforeend', '<div id="pop" role="menu" style="position:fixed;left:300px;top:200px;z-index:9"><div role="menuitem" tabindex="0">叠在弹窗上的菜单</div></div>')`);
  check(/menuitem 叠在弹窗上的菜单/.test(await ai.page('')), '叠在弹窗上面的菜单也看得到');
  await js(shell, "document.querySelector('#pop').remove(); document.querySelector('#hole').innerHTML = '<div role=\"dialog\" style=\"position:fixed;right:0;bottom:0;width:80px;height:40px\">提示</div>'");
  check(/没反应的/.test(await ai.page('')), '只占一角的弹窗不算挡住：整页都给');
  await js(shell, `document.querySelector('#hole').innerHTML = '<div role="dialog" style="position:fixed;inset:0;background:white"><button>取消</button></div><div role="status" style="position:fixed;left:10px;bottom:10px">消息没发出去，请检查网络</div>'`);
  s = await ai.page('');
  check(/提示：消息没发出去，请检查网络/.test(s) && !/没反应的/.test(s), '弹窗外面冒出来的提示照给');
  await js(shell, "document.querySelector('#hole').innerHTML = ''");

  // ---------- 点完核对 ----------
  const log = async () => (await js(shell, 'log.splice(0)')).join('，');
  await log();
  let c = await ai.click('', '没反应的');
  check(/点了「没反应的」，页面没有变化/.test(c.note) && await log() === 'mousedown 没反应的，click 没反应的', `点中了但没变化：照实说（${c.note}）`);
  c = await ai.click('', '一按就重画');
  let l = await log();
  check(/按下了「一按就重画」，松开前页面正好动了/.test(c.note) && l.match(/mousedown/g).length === 1 && !/click 一按/.test(l), `按下以后重画了：说清楚，不再点第二下（${c.note}）`);
  c = await ai.click('', '甲');
  l = await log();
  check(/点到的是「新来的」，不是「甲」/.test(c.note) && !/mousedown 甲/.test(l), `按下前一刻页面动了、点到别的：说出点到了什么（${c.note}）`);
  c = await ai.click('', '页面卡住');
  l = await log();
  check(!c.note && l === 'mousedown 页面卡住，click 页面卡住', `页面卡住、点击晚到：等它，不点第二下（${l}）`);
  const real = shell.webContents.sendInputEvent.bind(shell.webContents);
  const drop = (n) => { let k = n; shell.webContents.sendInputEvent = (e) => { if (k && e.type === 'mouseDown') { k -= 1; return; } if (k + 1 && e.type === 'mouseUp' && k < n && !drop.up) { drop.up = true; return; } real(e); }; drop.up = false; };
  drop(1);
  c = await ai.click('', '会丢的');
  l = await log();
  check(!c.note && l === 'mousedown 会丢的，click 会丢的' && /丢了又点/.test(c.text), `按下被浏览器丢掉：再点一次，页面只收到一次（${l}）`);
  delete shell.webContents.sendInputEvent;
  // 同一个元素在按下前一刻换了人、换了字；按下以后、松开以前换了人
  await js(shell, `rows(['Anna', 'Lukas']); window.flip = (on) => { const [x, y] = document.querySelectorAll('#list [role=row]'); x.addEventListener(on, () => { for (const [r, n] of [[x, 'Lukas'], [y, 'Anna']]) { r.firstChild.title = n; r.firstChild.textContent = n; } }, { once: true }); }; flip('mousemove')`);
  await log();
  c = await ai.click('', 'Anna');
  l = await log();
  check(/点到的是「Lukas」，不是「Anna」/.test(c.note) && l.match(/mousedown/g).length === 1 && !/Anna/.test(l), `按下前一刻那一行换成了别人：说出点到了谁，不再点第二下（${l}；${c.note}）`);
  await js(shell, "rows(['Anna', 'Lukas']); flip('mousedown')");
  await log();
  c = await ai.click('', 'Anna');
  l = await log();
  check(/点到的是「Lukas」，不是「Anna」/.test(c.note) && l.match(/mousedown/g).length === 1, `松开以前那一行换成了别人：也说（${l}；${c.note}）`);
  await js(shell, "{ const b = document.querySelector('#dead'); b.textContent = '打开通知'; b.addEventListener('mousemove', () => { b.textContent = '关闭通知'; }, { once: true }); }");
  c = await ai.click('', '打开通知');
  l = await log();
  check(/点到的是「关闭通知」，不是「打开通知」/.test(c.note) && l.match(/mousedown/g).length === 1, `按下前一刻按钮换了字：说清楚，不再点第二下（${l}；${c.note}）`);
  await js(shell, "{ const b = document.querySelector('#dead'); b.addEventListener('mousedown', () => { b.textContent = '打开通知'; }, { once: true }); }");
  c = await ai.click('', '关闭通知');
  check(!c.note && /打开通知/.test(c.text), '按下以后按钮自己换了字：算点中了');

  await js(shell, `document.querySelector('#hole').innerHTML = '<div data-ai-chat="1"><textarea aria-label="输入消息"></textarea><button data-ai-send>发送</button></div>'; log.length = 0`);
  const lite = ref(await ai.page(''), 'button 发送');
  await js(shell, "document.querySelector('[data-ai-chat]').dataset.aiChat = '2'");
  r = await fails(ai.click('', lite, { send: true }));
  check(/已经不在了/.test(r.message) && !await log(), '轻量号换了对话：旧的发送编号不能用');
  await js(shell, "document.querySelector('#hole').innerHTML = ''");

  // ---------- 没找到 ----------
  r = await fails(ai.click('b', 'Anna Muller'));
  check(/名字相近的有：.*@\d+ row Anna Müller/.test(r.message) && !r.page && r.message.length < 400, `字差一点：列出名字相近的，不给整页（${r.message.length} 字）`);
  r = await fails(ai.click('a', 'Archive'));
  const part = await ai.click('a', 'Search input');
  check(/没有「Archive」，名字相近的有：.*Archived/.test(r.message) && /^没有正好叫「Search input」的，点的是「Search input textbox」/.test(part.note), `「Archive」不会点到「Archived」；只写了一部分的，写明点的是哪一个（${part.note}）`);
  check(/归档、置顶、转发这些收在菜单里：.*点右键/.test(r.message), '没有的按钮：说明可能收在右键菜单里');
  r = await ai.click('a', 'Emma Schneider', { right: true });
  const inMenu = await fails(ai.click('a', 'zzzz'));
  await ai.click('a', 'Archive chat');
  check(/Archive chat/.test(r.text) && !/点右键/.test(inMenu.message) && !/row Emma Schneider/.test(await ai.page('a')), '在一行上点右键，再点菜单里的归档：归档了；菜单开着时不再说点右键');
  r = await fails(ai.click('a', '搜索框'));
  check(/这一类有：@\d+ (textbox|searchbox)/.test(r.message) && !/ row /.test(r.message), `名字是另一种语言的：把文字框列出来（${r.message.split('\n')[0]}）`);
  r = await fails(ai.click('a', 'Customer 35'));
  check(r.missing === 'Customer 35', `没显示出来的对话：带着要找的名字，外面好说怎么打开（${r.message.split('\n')[0].slice(0, 90)}）`);
  const listTop = () => js(a, "(() => { let e = document.querySelector('#pane-side'); while (e && e.scrollHeight - e.clientHeight < 8) e = e.parentElement; return e ? e.scrollTop : -1; })()");
  const top0 = await listTop();
  await ai.scroll('a', 'down', '聊天列表');
  const top1 = await listTop();
  await ai.scroll('a', 'up', 'chat list');
  check(top1 > top0 && await listTop() <= top0, `翻页写的是哪一块，不是一样东西：「聊天列表」也认（${top0} → ${top1}）`);
  await ai.scroll('a', 'down', '页面');
  r = await fails(ai.click('b', 'qqqq'));
  check(/页面上没有「qqqq」/.test(r.message) && /row Anna Müller/.test(r.page || ''), '没有像的：带上整页');
  // AI 常把 wa.page 里的一整行抄过来，或者在名字前后加上是什么东西：都认得
  const line = (await ai.page('b')).split('\n').find((l) => /row Lukas Weber/.test(l)).replace(/（.*?）$/, '');
  const same = [];
  for (const t of [line, line.replace(/^@\d+ /, ''), line.replace(/^@\d+ row /, ''), 'chat Lukas Weber', 'Lukas Weber 的对话', 'row Lukas Weber', line.replace(/^@(\d+) row .*/, 'row $1')]) {
    await ai.click('b', 'Emma Schneider');
    await ai.click('b', t).catch((e) => same.push(`${t}：${e.message.slice(0, 80)}`));
    if ((await js(b, "document.querySelector('#main header [title]').title")) !== 'Lukas Weber') same.push(`${t} 点到了别处`);
  }
  check(!same.length, `抄一整行、写「chat 名字」「名字 的对话」都点得中（${same.join('；') || line}）`);
  await js(b, `document.body.insertAdjacentHTML('beforeend', '<button id="mark" role="switch" aria-checked="true" aria-expanded="true" onclick="this.dataset.n = (+this.dataset.n || 0) + 1" style="position:fixed;right:0;top:0;z-index:99">Pop sound</button>')`);
  const flag = (await ai.page('b')).split('\n').find((l) => /Pop sound/.test(l)).replace(/^@\d+ /, '');
  for (const t of [flag, flag.replace(/^switch /, ''), 'Pop sound (开)', 'Pop sound']) await ai.click('b', t).catch(() => {});
  check(/（开，展开着）$/.test(flag) && (await js(b, "document.querySelector('#mark').dataset.n")) === '4', `连「（开）」一起抄来的也点得中（${flag}）`);
  await js(b, "document.querySelector('#mark').remove()");
  await js(b, `document.body.insertAdjacentHTML('beforeend', '<button id="mark" style="position:fixed;right:0;top:0;z-index:99">删除</button>')`);
  const cutOff = await ai.click('b', '删除对话');
  check(/没有正好叫「删除对话」的，点的是「删除」/.test(cutOff.note), `少了几个字的也说明点的是什么（${cutOff.note}）`);
  await js(b, "document.querySelector('#mark').remove()");
  check(/页面上没有「button \d+」/.test((await fails(ai.click('b', line.replace(/^@(\d+) row .*/, 'button $1')))).message), '「button 82」：82 不是按钮的不点');
  r = await fails(ai.click('b', `${line.replace(/^@\d+/, '@99999')}`));
  check(/@99999 已经不在了/.test(r.message), '抄来的那行编号已经作废：照编号的说，不按字去找别的');

  // ---------- 少给字、标明谁发的 ----------
  await ai.open('b', await chat('b', 'Anna Müller'));
  await js(b, "document.querySelector('#main .message-in, #main [data-id]').insertAdjacentHTML('beforeend', '<div data-wasw-tr>你们寄到柏林吗？</div>')");
  s = await ai.page('b');
  const side = s.split('\n').find((x) => /row Lukas Weber/.test(x));
  check(!/柏林/.test(s) && /Do you ship to Berlin/.test(s), '气泡里的译文不给两遍');
  check(side && side.length < 90 && /…/.test(side), `开着对话时，左侧列表的预览给短的（${side}）`);
  check(/对方：Do you ship to Berlin/.test(s) && /我：Yes, we do/.test(s), '消息标明是谁发的');

  // ---------- 省电 ----------
  casts.length = 0;
  await ai.click('a', 'Archived');
  await ai.press('a', 'Escape');
  check(starts(a) === 0 && starts(b) === 0, '看得见的页面不开截屏流');
  await load('a');
  const pdf = file('Price list.pdf', '%PDF-1.4 test');
  s = await ai.sendFile('a', await chat('a', 'Lukas Weber'), pdf).catch((e) => e.message);
  check(s === 'sent' && starts(a) === 0, `看得见的号里也能发文件（${s}）`);
  await until(() => !ai.awake(b.webContents), 3000);
  casts.length = 0;
  deps.pace = undefined; // 从这里起按真的手速
  const p = ai.send('a', await chat('a', 'Emma Schneider'), 'Hi Emma').catch((e) => e.message);
  await until(() => js(a, "document.querySelector('#main header [title]')?.title === 'Emma Schneider'"), 8000);
  shown.delete(a.webContents);
  a.setVisible(false);
  s = await p;
  check(s === 'sent' && starts(a) >= 1 && (await js(a, 'window.__sent.at(-1).body')) === 'Hi Emma', `做到一半用户切走：接着画、照样发出去（${s}）`);
  casts.length = 0;
  await ai.open('b', await chat('b', 'Lukas Weber'));
  const go = ai.open('b', await chat('b', 'Emma Schneider'));
  const nap = await until(() => casts.findLast((x) => x[0] === b)?.[1] === 'stop', 3000); // 另一个号这时也在停，只看这个号的
  const awake = ai.awake(b.webContents);
  await go;
  const [stop, again] = [casts.findLast((x) => x[0] === b && x[1] === 'stop'), casts.filter((x) => x[0] === b && x[1] === 'start').at(-1)];
  check(nap && awake && await js(b, "document.querySelector('#main header [title]').title") === 'Emma Schneider', `换对话前等的时候先不画，等完接着画（停了 ${again[2] - stop[2] > 0 ? again[2] - stop[2] : '?'} 毫秒）`);
  await until(() => logs.some((x) => /AI 操作完/.test(x)), 4000);
  check(logs.some((x) => /页面醒着 [\d.]+ 秒，藏着时画了 \d+ 帧/.test(x)), `日志里记下醒了多久、画了几帧（${logs.findLast((x) => /AI 操作完/.test(x))}）`);

  // ---------- 换了对话、点了发送以后出错 ----------
  deps.pace = 0;
  await load('b');
  const { Api } = require('../src/mcp/api');
  const send = async (target) => {
    const api = new Api({ hooks: { listAccounts: () => accounts, accounts: () => accounts, isLocked: () => false, pageClick: (id, t, o) => ai.click(id, t, o) }, log: { note: () => {} }, client: 'AGY', sent: new Map() });
    return (await api.send({ messages: [{ account: 'Sales FR', target }] })).text;
  };
  const sent = () => js(b, 'window.__sent.map((x) => x.body)');
  for (const [name, text] of [['Lukas Weber', 'Draft for Lukas'], ['Anna Müller', 'Hi Anna']]) { await ai.open('b', await chat('b', name)); await js(b, `window.__draft(${JSON.stringify(text)})`); }
  s = await ai.page('b');
  const [sendRef, menuRef, archived] = ['button Send', 'button Menu', 'button Archived'].map((x) => ref(s, x));
  await js(b, "window.__show('Lukas Weber')");
  await wait(200);
  r = [await send(sendRef), (await fails(ai.click('b', menuRef))).message];
  check(sendRef && menuRef && r.every((x) => /已经不在了/.test(x)) && !(await sent()).length, `用户换了对话：发送、菜单的旧编号都不能用，别人的草稿没发出去（${r[0]}）`);
  s = await ai.page('b');
  check(archived && ref(s, 'button Archived') === archived && ref(s, 'button Send') !== sendRef, '左侧列表这边的编号不受影响');

  await js(b, "document.querySelector('#main [aria-label=\"Send\"]').addEventListener('click', () => setTimeout(() => { const t = Date.now(); while (Date.now() - t < 6500); }, 30));0");
  r = await send(ref(s, 'button Send'));
  await until(() => sent().catch(() => null), 8000);
  check(/不知道发出去没有。开着「Lukas Weber」的对话，点了「Send」/.test(r) && /不要重发/.test(r) && !/没有发|再试/.test(r) && (await sent()).join() === 'Draft for Lukas', `点了发送、页面就卡住：说不知道，不说没有发（${r}）`);

  say(failures ? `\n${failures} 项失败` : '\n全部通过');
  fs.rmSync(dir, { recursive: true, force: true });
  app.exit(failures ? 1 : 0);
}
app.whenReady().then(main).catch((e) => { say(`失败：${e.stack}`); app.exit(1); });
setTimeout(() => { say('失败：超时'); app.exit(1); }, 90 * 1000);
