// AI 操作时给用户看的蓝边和鼠标的自检（src/ai-show.js、ai-page.js），在 Electron 里跑，看截图上的颜色。查：
//   动手时四周亮蓝边，鼠标滑到点的地方；只是看时不亮；停手一会儿自己灭，用户接手、停止、锁屏马上灭；
//   藏着的号切过去就看得到；页面重新加载后下一步重新放；轻量号只在侧栏画圈；
//   不挡点击，AI 看到的页面和没有它时一样，页面只看得到一个空元素，亮、灭都不动它；减少动态效果时直接到位；软件自己的窗口不等鼠标滑到。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-ai-show.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BaseWindow, WebContentsView } = require('electron');
const { page } = require('./fixtures/wa-live');
const RADIX = require('../src/colors/radix');
const waPage = require('../src/wa-page');
const { cssVar } = require('../src/css-var');
const { GLIDE_MS } = require('../src/ai-show');
const { createAiPages } = require('../src/ai-page');
const { createAiReader } = require('../src/ai-read');
const { createMessageReader } = require('../src/read-messages');

let failures = 0;
const say = (s) => fs.writeSync(2, `${s}\n`);
const check = (ok, text) => { say(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(20); } return null; };
const fails = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const CHATS = [
  { name: 'Anna Müller', phone: '4915111110001', msgs: [{ min: 95, body: 'Do you ship to Berlin?' }] },
  { name: 'Lukas Weber', phone: '4915111110002', msgs: [{ min: 380, body: 'Hello' }] },
];
const SHELL = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:white">
<button id="a" style="position:absolute;left:300px;top:200px;width:120px;height:40px">左边的</button>
<button id="b" style="position:absolute;left:880px;top:590px;width:110px;height:40px">角上的</button>
<script>window.hits = []; for (const b of document.querySelectorAll('button')) b.addEventListener('click', () => hits.push(b.textContent));</script>`;
const LINGER = 700;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasw-aishow-'));
  const file = (name, html) => { const f = path.join(dir, name); fs.writeFileSync(f, html); return f; };
  const win = new BaseWindow({ width: 1100, height: 720, show: true });
  const mk = (vis) => { const v = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } }); win.contentView.addChildView(v); v.setBounds({ x: 0, y: 0, width: 1000, height: 640 }); v.setVisible(vis); return v; };
  const shell = mk(true);
  const a = mk(false);
  const b = mk(false);
  const views = { a, b };
  const shown = new Set([shell.webContents]);
  const see = (v) => { for (const x of [shell, a, b]) { x.setVisible(x === v); if (x === v) shown.add(x.webContents); else shown.delete(x.webContents); } };
  const accounts = [{ id: 'a', name: 'Sales DE', mode: 'web' }, { id: 'b', name: 'Sales FR', mode: 'web' }, { id: 'l', name: 'Sales IT', mode: 'lite' }];
  const base = { findAcc: (id) => accounts.find((x) => x.id === id), isLite: (acc) => acc?.mode === 'lite', webContents: (id) => views[id]?.webContents || null, waPage, lite: () => null };
  const reader = createAiReader({ ...base, openReader: createMessageReader({ ...base, liteOpenChat: () => null }) });
  let locked = false;
  let lit = [];
  let over = null; // 最近一次说的是不是「马上收」：窗口顶部的提示跟着它
  let wake;
  const deps = {
    ...base, reader, locked: () => locked, problem: () => false, shell: () => shell.webContents, pages: () => [a.webContents, b.webContents], showing: (wc) => shown.has(wc),
    navigate: async () => false, show: () => 'switched', dialog: () => '', giveSize: () => {}, rest: (wc) => wc.setBackgroundThrottling(true), log: () => {}, pace: 0,
    liteSend: () => new Promise((r) => { wake = () => r({ ok: true }); }), linger: LINGER, lit: (ids, now) => { lit = ids; over = now; },
  };
  const ai = createAiPages(deps);
  const load = (id) => views[id].webContents.loadFile(file(`${id}.html`, page({ chats: CHATS })));
  await Promise.all([shell.webContents.loadFile(file('shell.html', SHELL)), load('a'), load('b')]);
  for (const v of [shell, a, b]) ai.watch(v.webContents);
  const js = (v, code) => v.webContents.executeJavaScript(code);

  // 截图上的颜色。BGRA
  const BLUE = RADIX.hex('blue', 9).match(/\w\w/g).map((x) => parseInt(x, 16));
  const shot = async (v) => {
    const img = await v.webContents.capturePage();
    const { width, height } = img.getSize();
    const px = img.toBitmap();
    const blue = (x, y) => { const i = (Math.round(y) * width + Math.round(x)) * 4; return Math.abs(px[i + 2] - BLUE[0]) + Math.abs(px[i + 1] - BLUE[1]) + Math.abs(px[i] - BLUE[2]) < 24; };
    return { edge: blue(width / 2, 0) && blue(width / 2, height - 1) && blue(0, height / 2) && blue(width - 1, height / 2), none: !blue(width / 2, 0) && !blue(0, height / 2), mouse: (x, y) => blue(x + 4, y + 10) };
  };
  const extra = (v) => js(v, '[...document.documentElement.children].filter((e) => !["HEAD", "BODY"].includes(e.tagName)).map((e) => ({ html: e.outerHTML, root: !!e.shadowRoot, hit: document.elementFromPoint(1, 1) === e }))');
  const mid = (sel) => js(shell, `{ const r = document.querySelector('${sel}').getBoundingClientRect(); ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) }`);
  await wait(300);

  // ---------- 看的时候不亮，动手时亮 ----------
  const plain = await ai.page('');
  check(!(await extra(shell)).length && !lit.length, '只是看：不亮');
  await js(shell, `window.seen = []; new MutationObserver((l) => l.forEach((m) => seen.push(m.type + ' ' + (m.target.tagName || m.target.nodeName)))).observe(document, { childList: true, subtree: true, attributes: true, characterData: true })`);
  const c = await ai.click('', '左边的');
  await wait(GLIDE_MS + 60);
  let s = await shot(shell);
  const at = await mid('#a');
  check(s.edge && s.mouse(at.x, at.y), '点一下：四周亮蓝边，鼠标停在点的地方');
  check((await js(shell, 'hits')).join() === '左边的', '不挡点击：按钮照常收到');
  const x = await extra(shell);
  check(x.length === 1 && x[0].html === '<div aria-hidden="true"></div>' && !x[0].root && !x[0].hit, `页面只看得到多了一个空元素（${x[0]?.html}）`);
  check(await ai.page('') === plain && /没有变化/.test(c.note), 'AI 看到的页面和没有它时一样，也不把它当成变化');
  await ai.click('', '角上的');
  await wait(GLIDE_MS + 60);
  const corner = await mid('#b');
  s = await shot(shell);
  check(s.edge && s.mouse(corner.x, corner.y), '再点别处：鼠标滑过去');
  const dim = async (v = shell) => (await shot(v)).none;
  check(!await until(dim, LINGER - 500) && await until(dim, 1500) && !over, '停手一会儿才灭');
  await wait(GLIDE_MS + 50);
  s = await shot(shell);
  check(s.none && !s.mouse(corner.x, corner.y), '灭了：截图上没有蓝边，也没有鼠标');
  check((await js(shell, 'seen')).join() === 'childList HTML' && (await extra(shell)).length === 1, `亮、灭都不动那个元素，页面看不出来（${await js(shell, 'seen')}）`);

  // ---------- 马上灭 ----------
  const gone = async () => { await wait(60); return over && dim(); };
  await ai.click('', '左边的');
  shell.webContents.sendInputEvent({ type: 'mouseDown', x: 700, y: 60, button: 'left', clickCount: 1 });
  shell.webContents.sendInputEvent({ type: 'mouseUp', x: 700, y: 60, button: 'left', clickCount: 1 });
  check(await gone(), '用户点了一下：马上灭，说一声「马上收」');
  deps.pace = 1;
  await wait(3100); // 用户刚点过的页面，AI 等 3 秒才动
  deps.pace = 0;
  await ai.click('', '左边的');
  ai.dark();
  check(await gone(), '点了「停止」或锁屏：马上灭');
  const stop = new AbortController();
  deps.pace = 1;
  see(a);
  const run = fails(ai.click('a', 'Archived', { signal: stop.signal }));
  await until(() => lit.join() === 'a', 1000);
  await until(async () => (await shot(a)).edge, 1000);
  stop.abort();
  check(await run === '已停止。' && over && await until(() => dim(a), 300) && await js(a, "document.querySelector('#archived').getAttribute('aria-pressed')") === 'false', 'WhatsApp 页面上鼠标滑到一半点了「停止」：没点下去，马上灭');
  see(shell);
  over = null;
  ai.dark();
  check(over, '没亮着时点「停止」：也说一声「马上收」');

  // ---------- 不耽误 ----------
  await ai.click('', '左边的'); // 先叫醒，下面两次才好比
  let t = Date.now();
  await ai.click('', '左边的');
  const slow = Date.now() - t;
  deps.pace = 0;
  t = Date.now();
  await ai.click('', '左边的');
const more = slow - (Date.now() - t);
  check(more < 140, `软件自己的窗口：不等鼠标滑到，马上点（多 ${more} 毫秒）`);
  check(GLIDE_MS === parseInt(cssVar('tokens.css', 'fx'), 10), '滑多久和软件统一的动效时长一样');
  ai.dark();

  // ---------- AI 正在点的那一下，用户也按下鼠标（比如点「停止」）----------
  const sw = shell.webContents;
  const user = (type) => sw.sendInputEvent({ type, x: corner.x, y: corner.y, button: 'left', clickCount: 1 });
  const press = async () => { user('mouseDown'); await wait(120); user('mouseUp'); await wait(60); return (await js(shell, 'hits.splice(0)')).join(); };
  deps.pace = 1;
  await js(shell, 'hits.splice(0)');
  let pressed = null;
  const onDown = (_e, i) => { if (i.type === 'mouseDown' && !pressed) pressed = wait(10).then(press); };
  sw.on('before-mouse-event', onDown);
  await fails(ai.click('', '左边的'));
  sw.off('before-mouse-event', onDown);
  check(await pressed === '左边的,角上的', `AI 刚按下，用户也按下鼠标：用户这一下照样点得上（点中的：${await pressed}）`);
  await wait(3100); // 用户刚点过，AI 等 3 秒才动
  let aims = 0;
  pressed = null;
  deps.waPage = { ...waPage, runIsolated: async (wc, code, o) => { const v = await waPage.runIsolated(wc, code, o); if (/A\.aim\(/.test(code) && (aims += 1) === 2) pressed = press(); return v; } };
  const yielded = await fails(ai.click('', '左边的'));
  deps.waPage = waPage;
  check(await pressed === '角上的' && /已停手/.test(yielded), `AI 正要按，用户先按下了：AI 不按，用户这一下点得上（点中的：${await pressed}；${yielded}）`);
  await wait(3100);
  deps.pace = 0;
  ai.dark();

  // ---------- 减少动态效果 ----------
  const d = shell.webContents.debugger;
  await until(() => !d.isAttached()); // 停手后 ai-page 自己会断开
  d.attach('1.3');
  await d.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await ai.click('', '左边的');
  await d.sendCommand('DOM.enable');
  await d.sendCommand('CSS.enable');
  const { root } = await d.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n, cls) => ((n.attributes || []).some((v, i) => i % 2 && n.attributes[i - 1] === 'class' && v.split(' ').includes(cls)) ? n : [...(n.children || []), ...(n.shadowRoots || [])].map((k) => find(k, cls)).find(Boolean));
  const style = async (cls) => Object.fromEntries((await d.sendCommand('CSS.getComputedStyleForNode', { nodeId: find(root, cls).nodeId })).computedStyle.map((p) => [p.name, p.value]));
  check(/^0s$/.test((await style('mouse'))['transition-duration']) && /^0s(, 0s)*$/.test((await style('all'))['transition-duration']), '系统开了「减少动态效果」：直接到位，不滑');
  check((await style('text'))['font-size'] === cssVar('fonts/fonts.css', 'fs-s') && (await style('text'))['border-top-left-radius'] === cssVar('tokens.css', 'r-s'), '字号、圆角和软件一样');
  d.detach();
  ai.dark();

  // ---------- 网页号：藏着的切过去就看得到，重新加载后重新放 ----------
  const anna = (await reader.chats('a', { fresh: true })).chats.find((q) => q.name === 'Anna Müller');
  await ai.open('a', anna);
  check(lit.join() === 'a', '藏着的号在操作：侧栏给它画圈');
  see(a);
  await wait(200);
  s = await shot(a);
  const row = await js(a, `{ const r = [...document.querySelectorAll('#pane-side [title]')].find((e) => e.title === 'Anna Müller').closest('[role="row"],[role="listitem"]').getBoundingClientRect(); ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) }`);
  check(s.edge && s.mouse(row.x, row.y), '切过去就看得到蓝边，鼠标在它最后点的地方');
  await load('a');
  check(!(await extra(a)).length, '页面重新加载：蓝边跟着没了');
  await ai.draft('a', anna, 'Yes, we do.');
  await wait(GLIDE_MS + 60);
  s = await shot(a);
  check(s.edge && (await extra(a)).length === 1, '下一步重新放上');
  check(!/Yes, we do\.(打字|点击)|打开对话/.test(await ai.page('a')), 'AI 看不到鼠标旁边的字');
  check(await until(() => !lit.length, LINGER + 500), '停手一会儿：侧栏的圈也没了');
  locked = true;
  check(/已锁定/.test(await fails(ai.open('a', anna))) && !lit.length, '锁屏时不亮');
  locked = false;

  // ---------- 只有一个鼠标 ----------
  await ai.open('a', anna);
  await ai.click('', '左边的');
  await wait(GLIDE_MS + 100);
  s = await shot(shell);
  see(a);
  await wait(200);
  check(s.edge && await dim(a) && !lit.length, '换到别的页面去做：原来那边马上淡出，不会有两个鼠标');
  see(shell);
  ai.dark();
  const [one, two] = await Promise.all(['a', 'b'].map(async (id) => { const r = ai.open(id, anna); await wait(5); return r.then(() => lit.join()); }));
  check([one, two].some((q) => q === 'a,b' || q === 'b,a'), '两个号同时在做：两边都亮');
  ai.dark();

  // ---------- 轻量号 ----------
  const sent = ai.send('l', { key: 'x', name: 'Luca' }, 'Ciao');
  await until(() => wake, 1000);
  check(lit.join() === 'l' && await dim(), '轻量号在发：只在侧栏画圈');
  wake();
  await sent;
  check(await until(() => !lit.length, LINGER + 500), '发完一会儿：圈没了');

  fs.rmSync(dir, { recursive: true, force: true });
  say(failures ? `\n${failures} 项失败` : '\n全部通过');
  app.exit(failures ? 1 : 0);
}
app.whenReady().then(main).catch((e) => { say(e.stack || String(e)); app.exit(1); });
setTimeout(() => { say('超时'); app.exit(1); }, 60 * 1000);
