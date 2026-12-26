// 容器查询：卡片、翻译页按自己的大小排版，样式里不再看窗口宽高；顶栏自己宽度一变就重排。
// 1) shell.css 里不能再有按窗口宽高写的 @media（分辨率、减少动态效果这类可以）
// 2) 编辑页一栏，表单宽 468，在卡片里居中（侧栏展开、收起，窗口宽窄都一样）
// 3) 翻译页记录区在窗口 760 / 761 高时切换三行 / 五行，和以前的 @media (max-height: 760px) 一样
// 3b) 翻译页居中一栏，最宽 1080，标题左缘和其他页面同一套算法；开聊页标题下没有说明
// 4) 只改侧栏宽度、不重画也不动窗口：顶栏变宽，藏起的备注自己回来
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-container-layout.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'shell.css'), 'utf8');
// 先去掉注释，注释里写 @media (max-width…) 不算；看窗口的条件：宽、高、横竖屏、宽高比、device-*
const viewport = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/@media[^{]*\b(width|height|orientation|aspect-ratio|device-[a-z-]+)\b[^{]*\{/g) || [];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const acc = { id: 'a1', name: '德国客户号', note: 'Emma 负责，主要做德国 B2B 大客户', color: '#3b82f6', proxyLabel: 'Clash 7891', exitIp: '203.0.113.7', mode: 'web', groupId: '', memMB: 110, zoom: 0.9 };
const base = { accounts: [acc], groups: [], activeId: 'a1', page: 'account', platform: 'linux', collapsed: false, settings: {}, panelOpen: false };
const done = (code, msg) => { fs.writeSync(2, `${msg}\n`); app.exit(code); };

app.whenReady().then(async () => {
  assert.deepStrictEqual(viewport, [], `shell.css 里还有按窗口宽高写的 @media，改成 @container：${viewport.join(' | ')}`);

  const w = new BrowserWindow({ show: true, width: 1400, height: 800, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'add-menu-fake-preload.js'), contextIsolation: false, sandbox: false } });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sizeTo = async (width, height = 800) => { w.setContentSize(width, height); await wait(300); };
  const state = async (s) => { await js((x) => window.__cbs.state(x), s); await wait(300); };

  // 2) 编辑页一栏（第二轮第 17 条去掉了右边说明卡）：表单宽 468，和其他 .page.narrow 一样居中；侧栏展开、收起，窗口宽窄都一样
  const edBox = () => js(() => {
    const c = document.querySelector('#content');
    const r = c.getBoundingClientRect();
    const col = document.querySelector('#content .page .col');
    if (!col) return null;
    const b = col.getBoundingClientRect();
    return { w: Math.round(b.width), left: b.left - r.left, right: r.right - b.right, side: !!document.querySelector('.side-panel'), narrow: col.parentElement.classList.contains('narrow') };
  });
  for (const [width, collapsed] of [[1440, false], [1061, false], [1060, false], [924, true], [900, false]]) {
    await state({ ...base, page: 'editor', editorId: null, editorNonce: 1, collapsed });
    await sizeTo(width);
    const b = await edBox();
    assert(b && b.narrow && !b.side, `窗口 ${width} 宽：编辑页是一栏、没有右边说明卡（${JSON.stringify(b)}）`);
    assert.strictEqual(b.w, 468, `窗口 ${width} 宽：表单一栏宽 468`);
    assert(Math.abs(b.left - b.right) < 1, `窗口 ${width} 宽：表单在卡片里左右居中（${b.left} / ${b.right}）`);
  }

  // 3) 翻译页记录区
  const histH = () => js(() => { const l = document.querySelector('.tp-hist-list'); return l ? l.getBoundingClientRect().height : null; });
  await state({ ...base, page: 'translate' });
  await sizeTo(1200, 761);
  assert.strictEqual(await histH(), 200, '窗口 761 高：记录区五行（200）');
  await sizeTo(1200, 760);
  assert.strictEqual(await histH(), 120, '窗口 760 高：记录区三行（120）');

  // 3b) 翻译页是居中的一栏（2026-12-13）：和其他页面同一套算法（居中、左右内边 32），只是最宽 1080。
  //     标题左缘、两栏的左右边都在这一栏里；卡片窄时左右各 32。输入框不放提示字，靠 aria-label 告诉读屏是什么框
  const tpBox = () => js(() => {
    // 和 .page 一样按 #content 的内容宽算（#content 左右两边给滚动条留了一样宽的位置，内容正好在卡片正中）
    const c = document.querySelector('#content');
    const r = c.getBoundingClientRect();
    const gutter = (c.offsetWidth - c.clientWidth) / 2;
    const card = { left: r.left + gutter, right: r.right - gutter, width: c.clientWidth };
    const h1 = document.querySelector('.tp-head h1').getBoundingClientRect();
    const grid = document.querySelector('.tp-grid').getBoundingClientRect();
    const input = document.querySelector('.tp-in .tp-text');
    return { cardW: card.width, title: h1.left - card.left, gridL: grid.left - card.left, gridR: card.right - grid.right, placeholder: input.getAttribute('placeholder'), label: input.getAttribute('aria-label') };
  });
  for (const [width, collapsed] of [[1440, false], [1440, true], [1200, false], [900, false]]) {
    await state({ ...base, page: 'translate', collapsed });
    await sizeTo(width);
    const b = await tpBox();
    const want = Math.max(32, (b.cardW - 1080) / 2 + 32);
    assert(Math.abs(b.title - want) < 1, `窗口 ${width} 宽${collapsed ? '、侧栏收起' : ''}：翻译页标题左缘该在 ${want}，实际 ${b.title}`);
    assert(Math.abs(b.gridL - want) < 1 && Math.abs(b.gridR - want) < 1, `窗口 ${width} 宽：两栏左右该各留 ${want}，实际 ${b.gridL} / ${b.gridR}`);
    assert.strictEqual(b.placeholder, null, '翻译页输入框不放提示字');
    assert.strictEqual(b.label, '原文', '翻译页输入框有 aria-label');
  }
  // 开聊页：标题下面不再有说明那一行
  await state({ ...base, page: 'opennum' });
  assert(await js(() => !document.querySelector('#content .page .lead') && !/通讯录/.test(document.querySelector('#content').textContent)), '开聊页标题下不该再有说明');

  // 4) 顶栏：只收侧栏不动窗口，备注回来
  const noteSeen = () => js(() => { const n = document.querySelector('#topbar .who-note'); return !!(n && n.getClientRects().length); });
  await sizeTo(1400);
  await state(base);
  let width = 1400;
  while (width > 600 && await noteSeen()) { width -= 20; await sizeTo(width); }
  assert(!(await noteSeen()), '窗口变窄时备注该先藏起来');
  await js(() => { document.body.style.setProperty('--side', '64px'); });
  await wait(300);
  assert(await noteSeen(), `窗口 ${width} 宽、只收起侧栏：顶栏变宽了，备注该回来`);
  await js(() => { document.body.style.setProperty('--side', '200px'); });
  await wait(300);
  assert(!(await noteSeen()), '侧栏展开回去：备注又该藏起来');
  assert(await js(() => { const b = document.querySelector('#topbar'); return b.scrollWidth <= b.clientWidth; }), '顶栏不该溢出');

  done(0, 'check-container-layout OK');
}).catch((e) => done(1, `check-container-layout FAIL: ${e.stack || e}`));
