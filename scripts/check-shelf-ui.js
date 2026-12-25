// 顶栏「常用资料」（src/shell/shelf-ui.js）：真的 shell 页面 + 假的主进程（fixtures/shelf-fake-preload.js），窗口 900×600 和 1440×900。
//   1. 顶栏按钮在「刷新」和「工作台」之间，aria-pressed 跟着开没开；轻量号没有这个按钮，资料条也不显示
//   2. 资料条文件有几行就多高（最多三行），和 main.js 的 shelfHeight 一样（WhatsApp 页面往下让的就是这么多）；打开时列一次（建文件夹）
//   3. 每一行都在资料条里，不被裁，文件名一行、放不下省略、悬停看全名；「打开资料文件夹」不折行
//   4. 文件名按文字放，不当 HTML，显示时去掉方向控制字符；空文件夹、打不开的提示
//   5. dragstart 不让网页自己拖，把这一行的名字交给主进程；行上按回车在文件夹中显示（选字时的回车不算）；Esc 关
//   6. 主进程发 shelf:refresh 时重新列；锁了、离开账号页就藏起
// 截图：设了 SHOT_DIR 就把 900×600 和 1440×900 的资料条存下来。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-shelf-ui.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const [, H0, H1] = /const shelfHeight = \(rows\) => (\d+) \+ (\d+) \* rows;/.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'));
const shelfHeight = (rows) => Number(H0) + Number(H1) * rows;
const accounts = [
  { id: 'a1', name: '德国客户号', color: '#3b82f6', emoji: '', mode: 'web' },
  { id: 'l1', name: '法国轻量号', color: '#f59e0b', emoji: '', mode: 'lite' },
];
const base = { accounts, groups: [], activeId: 'a1', page: 'account', platform: 'linux', collapsed: false, settings: {}, panelOpen: false, locked: false, loginLocked: false, shelfOpen: true };
const FILES = [
  'Lash catalogue EN.pdf',
  'Price list 2026.pdf',
  'Product photos - Classic mink volume lashes, natural curl, 12 to 16 mm, spring collection.jpg',
  'Shipping rates Europe.xlsx',
  'Sample order form <b>DE</b>.docx',
  'Wholesale terms FR.pdf',
  // 名字里藏了从右往左的控制字符：显示时去掉，交给主进程的还是原名
  'Invoice \u202Efdp.jpg',
];

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'shelf-fake-preload.js'), contextIsolation: false, sandbox: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 和主进程一样：界面报了行数就带着它再推一次状态
  const state = async (x) => {
    await js((st) => window.__cbs.state({ ...st, shelfRows: window.__rows || 1 }), x); await wait(200);
    await js((st) => window.__cbs.state({ ...st, shelfRows: window.__rows || 1 }), x); await wait(100);
  };
  const lineCount = (v) => Math.min(3, new Set(v.rows.map((r) => Math.round(r.box.t))).size || 1);
  const sizeTo = async (width, height) => { w.setContentSize(width, height); await wait(400); };
  const shot = async (name) => { if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const calls = () => js(() => window.__calls.slice());
  const clearCalls = () => js(() => { window.__calls = []; });
  const setList = (l) => js((x) => { window.__list = x; }, l);
  const view = () => js(() => {
    const bar = document.getElementById('shelf');
    const box = (el) => { const q = el.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom, w: q.width, h: q.height }; };
    const acts = [...document.querySelectorAll('#topbar .top-acts button')].map((b) => b.getAttribute('aria-label'));
    const btn = document.querySelector('#topbar .shelf-btn');
    const list = bar.querySelector('.sf-list');
    return {
      shown: !bar.hidden && bar.getClientRects().length > 0,
      height: bar.getBoundingClientRect().height,
      bar: box(bar),
      body: box(document.getElementById('body')),
      top: box(document.getElementById('topbar')),
      acts,
      pressed: btn ? btn.getAttribute('aria-pressed') : null,
      list: list ? { ...box(list), sw: list.scrollWidth, cw: list.clientWidth, ch: list.clientHeight, sh: list.scrollHeight } : null,
      rows: [...bar.querySelectorAll('.sf-row')].map((r) => {
        const n = r.querySelector('.sf-name');
        const b = r.querySelector('.sf-reveal');
        return { name: r.dataset.name, text: n.textContent, title: n.title, rowTitle: r.title, drag: r.draggable, box: box(r), btn: box(b), btnLabel: b.getAttribute('aria-label'),
          nameOneLine: n.getBoundingClientRect().height <= 24, cut: n.scrollWidth > n.clientWidth, ws: getComputedStyle(n).whiteSpace, to: getComputedStyle(n).textOverflow, bidi: getComputedStyle(n).unicodeBidi };
      }),
      bold: bar.querySelectorAll('.sf-row b').length,
      msg: [...bar.querySelectorAll('.sf-msg')].map((m) => ({ text: m.textContent, bad: m.classList.contains('bad') })),
      open: (() => { const o = bar.querySelector('.sf-open'); return o ? { text: o.textContent, box: box(o), wrap: o.scrollWidth > o.clientWidth || o.getBoundingClientRect().height > 40 } : null; })(),
    };
  });
  const rowEv = (i, kind, init) => js((n, k, x) => {
    const r = document.querySelectorAll('#shelf .sf-row')[n];
    r.focus();
    const ev = k === 'drag' ? new DragEvent('dragstart', { bubbles: true, cancelable: true }) : new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...x });
    r.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, i, kind, init || {});

  try {
    // 1) 打开：按钮位置、aria-pressed、高度、打开时列一次并建文件夹
    await setList({ ok: true, files: FILES.map((name) => ({ name })) });
    await state(base);
    let v = await view();
    assert.deepStrictEqual(v.acts, ['刷新', '常用资料', '工作台', '账号菜单'], `顶栏按钮顺序 ${v.acts}`);
    assert.strictEqual(v.pressed, 'true');
    assert.ok(v.shown, '资料条该显示');
    assert.strictEqual(v.height, shelfHeight(lineCount(v)), `资料条高 ${v.height}，${lineCount(v)} 行该是 ${shelfHeight(lineCount(v))}`);
    assert.ok(Math.abs(v.bar.t - v.top.b) < 0.5 && Math.abs(v.body.t - v.bar.b) < 0.5, `资料条夹在顶栏和 #body 中间 ${JSON.stringify([v.top, v.bar, v.body])}`);
    assert.deepStrictEqual(await calls(), [['shelfList', true]], '打开时列一次，要建文件夹');

    // 2) 两种大小下都不被裁
    const seenRows = new Set();
    for (const [W, H] of [[900, 600], [1440, 900]]) {
      for (const panelOpen of [false, true]) {
        await sizeTo(W, H);
        await state({ ...base, panelOpen });
        v = await view();
        assert.strictEqual(v.height, shelfHeight(lineCount(v)), `${W}×${H} 资料条高 ${v.height}，${lineCount(v)} 行`);
        seenRows.add(lineCount(v));
        assert.strictEqual(v.rows.length, FILES.length, `${W}×${H} 行数 ${v.rows.length}`);
        assert.ok(v.list.sw <= v.list.cw, `${W}×${H} 资料条横向溢出 ${JSON.stringify(v.list)}`);
        for (const r of v.rows) {
          assert.ok(r.box.l >= v.list.l - 0.5 && r.box.r <= v.list.r + 0.5, `${W}×${H}「${r.name}」左右出了资料条 ${JSON.stringify([r.box, v.list])}`);
          assert.ok(r.box.w >= 200, `${W}×${H}「${r.name}」太窄 ${r.box.w}`);
          assert.ok(r.btn.l >= r.box.l && r.btn.r <= r.box.r && r.btn.t >= r.box.t && r.btn.b <= r.box.b, `${W}×${H}「${r.name}」的按钮出了行`);
          assert.ok(r.nameOneLine && r.ws === 'nowrap' && r.to === 'ellipsis', `${W}×${H}「${r.name}」名字要一行、放不下省略`);
          const shown = r.name.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
          assert.strictEqual(r.title, shown);
          assert.strictEqual(r.text, shown);
          assert.strictEqual(r.bidi, 'isolate', `「${r.name}」名字要和两边隔开排方向`);
          assert.strictEqual(r.rowTitle, '拖进聊天发送');
          assert.strictEqual(r.btnLabel, '在文件夹中显示');
          assert.ok(r.drag, '行要能拖');
        }
        // 第一屏的行完整露出来；多的竖着滚
        const visible = v.rows.filter((r) => r.box.t < v.list.t + v.list.ch);
        for (const r of visible) assert.ok(r.box.b <= v.list.t + v.list.ch + 0.5 || r.box.t >= v.list.t + v.list.ch, `${W}×${H}「${r.name}」露出一半`);
        assert.ok(v.open && v.open.text === '打开资料文件夹' && !v.open.wrap, `${W}×${H}「打开资料文件夹」折行或缺了 ${JSON.stringify(v.open)}`);
        assert.ok(v.open.box.r <= v.bar.r + 0.5 && v.open.box.b <= v.bar.b, `${W}×${H}「打开资料文件夹」出了资料条`);
        assert.ok(v.rows.some((r) => r.cut), `${W}×${H} 长名字该省略`);
        if (!panelOpen) await shot(`shelf-${W}x${H}`);
      }
    }
    assert.ok(seenRows.size > 1, `窄窗口行数多、宽窗口行数少，高度跟着变 ${[...seenRows]}`);
    assert.strictEqual(v.bold, 0, '文件名里的 <b> 是文字，不是元素');
    await sizeTo(900, 600);
    await state(base);

    // 3) 拖、回车、Esc
    await clearCalls();
    assert.strictEqual(await rowEv(1, 'drag'), true, 'dragstart 要 preventDefault');
    assert.deepStrictEqual(await calls(), [['shelfDrag', 'Price list 2026.pdf']]);
    await clearCalls();
    await rowEv(6, 'drag');
    assert.deepStrictEqual(await calls(), [['shelfDrag', 'Invoice \u202Efdp.jpg']], '拖动交原名（带控制字符的也一样）');
    await clearCalls();
    await rowEv(0, 'key', { key: 'Enter', isComposing: true });
    await rowEv(0, 'key', { key: 'Enter', keyCode: 229 });
    assert.deepStrictEqual(await calls(), [], '选字时的回车不算');
    await rowEv(0, 'key', { key: 'Enter' });
    await wait(50);
    assert.deepStrictEqual(await calls(), [['shelfReveal', 'Lash catalogue EN.pdf']]);
    await clearCalls();
    await js(() => document.querySelectorAll('#shelf .sf-reveal')[3].click());
    await wait(50);
    assert.deepStrictEqual(await calls(), [['shelfReveal', 'Shipping rates Europe.xlsx']]);
    await clearCalls();
    await js(() => document.querySelector('#shelf .sf-open').click());
    await wait(100);
    assert.deepStrictEqual(await calls(), [['shelfOpenDir'], ['shelfList', false]]);
    await clearCalls();
    await rowEv(2, 'key', { key: 'Escape' });
    assert.deepStrictEqual(await calls(), [['shelfToggle', false]], 'Esc 关');

    // 4) 窗口拿到焦点：重新列；空文件夹；打不开
    await clearCalls();
    await setList({ ok: true, files: [] });
    await js(() => window.__cbs.shelfRefresh());
    await wait(100);
    assert.deepStrictEqual(await calls(), [['shelfList', false]]);
    v = await view();
    assert.deepStrictEqual([v.rows.length, v.msg], [0, [{ text: '资料文件夹是空的。', bad: false }]]);
    assert.ok(v.open && !v.open.wrap, '空的时候也有「打开资料文件夹」');
    await shot('shelf-empty-900x600');
    assert.strictEqual(await js(() => window.__rows), 1, '空文件夹只占一行');
    await setList({ ok: false, reason: 'unusable' });
    await js(() => window.__cbs.shelfRefresh());
    await wait(100);
    v = await view();
    assert.deepStrictEqual(v.msg, [{ text: '资料文件夹打不开', bad: true }]);

    // 5) 关上、锁上、离开账号页、轻量号
    await setList({ ok: true, files: FILES.map((name) => ({ name })) });
    await state({ ...base, shelfOpen: false });
    v = await view();
    assert.ok(!v.shown && v.pressed === 'false', '关了');
    await clearCalls();
    await state(base);
    assert.deepStrictEqual(await calls(), [['shelfList', true]], '再打开又列一次');
    await state({ ...base, locked: true });
    assert.ok(!(await view()).shown, '锁了要藏起');
    await state({ ...base, page: 'settings' });
    assert.ok(!(await view()).shown, '离开账号页要藏起');
    await state({ ...base, activeId: 'l1' });
    v = await view();
    assert.ok(!v.shown, '轻量号不显示资料条');
    assert.deepStrictEqual(v.acts, ['重新连接', '工作台', '账号菜单'], `轻量号没有「常用资料」按钮 ${v.acts}`);

    assert.deepStrictEqual(errs, [], `页面没有报错 ${errs}`);
    fs.writeSync(2, 'check-shelf-ui OK\n');
    app.exit(0);
  } catch (e) {
    fs.writeSync(2, `check-shelf-ui FAIL: ${e.stack || e}\n`);
    app.exit(1);
  }
});
