// 「连接 AI 软件」窗（src/mcp/settings.html）自检：
//   1. 连接、断开、收回、允许、开关、撤销：每次只调对应的那个接口，状态跟着变；没连上时写明原因
//   2. 复制按钮：真的复制成了才打对勾
//   3. 开关开着时底色和边框是 --control-on（墨色）；没有解释性文字、没有橙色按钮
//   4. 默认大小 620×680 和窄窗口下不横向溢出，没有文字被挤成一字一行，按钮不换行
// 用真的 settings.html + 假的 window.mcp（fixtures/mcp-settings-fake-preload.js）。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-mcp-settings-ui.js（SHOT_DIR=目录 时存截图）
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const T = Date.UTC(2026, 9, 27, 13, 5);
const AI_LOG = [
  { id: 'e1', at: T, op: 'update', client: 'AGY', account: 'Sales DE', customer: 'Jürgen Müller', changes: [{ field: 'tags', label: '标签', before: ['Lead'], after: ['Lead', 'Quoted'] }, { field: 'note', label: '备注', before: '', after: 'Asked for a price list for 500 trays, delivery to Berlin before Christmas' }], undone: false, undoNote: '' },
  { id: 'e2', at: T - 600000, op: 'create', client: 'Codex', account: 'Sales FR', customer: 'Claire Dubois', changes: [{ field: 'phone', label: '电话', before: null, after: '+33 6 12 34 56 78' }], undone: true, undoNote: '已撤销' },
];

app.whenReady().then(async () => {
  // 和 src/mcp/index.js 的 openSettings 一样大
  const w = new BrowserWindow({ show: true, width: 620, height: 680, webPreferences: { preload: path.join(__dirname, 'fixtures', 'mcp-settings-fake-preload.js'), contextIsolation: false, sandbox: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => { if (!process.env.SHOT_DIR) return; await wait(400); fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const load = async (state) => {
    await w.loadFile(path.join(__dirname, '..', 'src', 'mcp', 'settings.html'));
    if (state) await js((st) => { Object.assign(window.__state, st); return window.mcp.status().then(render); }, state);
    await wait(150);
  };
  // 点名字那一行里的按钮，返回调了什么、点完这一行的样子
  const click = (name) => js(async (n) => {
    window.__calls.length = 0;
    const find = () => [...document.querySelectorAll('.row')].find((r) => r.querySelector('.name').textContent === n);
    find().querySelector('button').click();
    await new Promise((r) => setTimeout(r, 80));
    const r = find();
    return { calls: window.__calls, desc: r.querySelector('.desc')?.textContent || '', cls: r.querySelector('.desc')?.className || '', btn: r.querySelector('button').textContent, on: document.getElementById('enabled').checked };
  }, name);

  try {
    // ---- 1. 每个按钮 ----
    await load();
    assert.strictEqual(await js(() => document.title), '连接 AI 软件');
    await shot('mcp-connect-off');
    let r = await click('AGY');
    assert.deepStrictEqual([r.calls, r.btn, r.desc, r.on], [[['connect', 'agy']], '断开', '已连接，重新打开 AGY 后就能用', true], '连接 AGY：开关一起开，写明下一步');
    r = await click('AGY');
    assert.deepStrictEqual([r.calls, r.btn, r.desc], [[['disconnect', 'agy']], '连接', ''], '断开');
    await js(() => { window.__fail = '这台电脑上没找到 Codex。装好并打开过一次以后再点「连接」'; });
    r = await click('Codex');
    assert(r.btn === '连接' && /没找到 Codex/.test(r.desc) && /bad/.test(r.cls), `没连上：写明原因 ${JSON.stringify(r)}`);
    await shot('mcp-connect-fail');
    await js(() => { window.__fail = ''; });
    r = await click('Codex');
    assert(r.btn === '断开' && !/没找到/.test(r.desc), '再点一次连上了，原因消失');

    await load({ others: [{ id: 'name:Claude Code', name: 'Claude Code CLI', allowed: true }, { id: 'name:x', name: 'my-agent', allowed: false }] });
    r = await click('Claude Code CLI');
    assert.deepStrictEqual([r.calls, r.btn, r.desc], [[['revoke', 'name:Claude Code']], '允许', '没有允许'], '收回');
    r = await click('my-agent');
    assert.deepStrictEqual([r.calls, r.btn, r.desc], [[['allow', 'name:x']], '收回', '已允许'], '拒绝过的改成允许');
    await js(() => { window.__calls.length = 0; document.getElementById('enabled').closest('label').querySelector('.name').click(); });
    await wait(80);
    assert.deepStrictEqual(await js(() => window.__calls), [['setEnabled', true]], '点名字也能开');
    await load({ error: '端口 52100 被其他程序占用' });
    assert(/没能开启：端口 52100/.test(await js(() => document.getElementById('state').textContent)), '没开成：写明原因');

    // 名字是对方报的：当文字显示，不当网页代码
    await load({ others: [{ id: 'name:<b>', name: '<img src=x onerror=alert(1)>', allowed: false }] });
    assert.strictEqual(await js(() => document.querySelectorAll('#others img').length), 0, '名字里的网页代码不生效');

    // 撤销
    await load({ aiLog: AI_LOG });
    await js(() => { window.__calls.length = 0; document.querySelector('#aiLog button').click(); });
    await wait(80);
    assert.deepStrictEqual(await js(() => [window.__calls, document.getElementById('undoMsg').textContent, document.querySelectorAll('#aiLog button').length]), [[['undo', 'e1']], '已撤销', 0], '撤销一条 AI 操作');

    // ---- 2. 复制成了才打对勾 ----
    const copyBtn = (how, key) => js(async (h, k) => {
      const real = window.mcp.copy;
      if (h === 'throw') window.mcp.copy = async () => { throw new Error('clip'); };
      if (h === 'false') window.mcp.copy = async () => false;
      const b = document.querySelector(`[data-copy=${k}]`);
      const label = b.textContent;
      window.__calls.length = 0;
      await b.onclick();
      window.mcp.copy = real;
      return { calls: window.__calls, title: b.title, kept: !!label && b.textContent === label, tick: b.classList.contains('copy-ok') };
    }, how, key);
    assert.deepStrictEqual(await copyBtn('throw', 'command'), { calls: [], title: '', kept: true, tick: false }, '复制报错：不说「已复制」');
    assert.deepStrictEqual(await copyBtn('false', 'command'), { calls: [], title: '', kept: true, tick: false }, '没有可复制的：不说「已复制」');
    assert.deepStrictEqual(await copyBtn('ok', 'command'), { calls: [['copy', 'command']], title: '已复制', kept: false, tick: true }, '复制命令');
    assert.deepStrictEqual(await copyBtn('ok', 'config'), { calls: [['copy', 'config']], title: '已复制', kept: false, tick: true }, '复制配置');

    // ---- 3. 颜色、文字 ----
    const look = () => js(() => {
      const probe = document.createElement('i');
      document.body.append(probe);
      const color = (v) => { probe.style.color = `var(${v})`; return getComputedStyle(probe).color; };
      const ink = color('--control-on');
      const orange = color('--primary');
      probe.remove();
      const cs = getComputedStyle(document.getElementById('enabled'));
      return { ink, bg: cs.backgroundColor, border: cs.borderTopColor, orange: [...document.querySelectorAll('button')].filter((b) => getComputedStyle(b).backgroundColor === orange).length, hints: [...document.querySelectorAll('p')].map((p) => p.textContent).filter(Boolean) };
    });
    await load({ enabled: true, running: true });
    await wait(500); // 等开关变色的过渡（--fx 250ms）走完
    let L = await look();
    assert(L.bg === L.ink && L.border === L.ink, `开着整条墨色：${JSON.stringify(L)}`);
    assert(L.orange === 0 && L.hints.length === 0, `没有橙色按钮、没有解释性文字：${JSON.stringify(L)}`);
    await load();
    await wait(500);
    L = await look();
    assert(L.bg !== L.ink, '关着不是墨色');

    // ---- 4. 不横向溢出、不挤成一字一行、按钮不换行 ----
    const layout = () => js(() => {
      const bad = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n.textContent.trim();
        if (t.length < 2 || !n.parentElement || !n.parentElement.getClientRects().length) continue;
        const range = document.createRange(); range.selectNodeContents(n);
        const lines = new Set([...range.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size;
        // 平均一行不到 4 个字就算被挤坏了
        if (lines > 1 && (t.length / lines < 4 || n.parentElement.tagName === 'BUTTON')) bad.push(`${t.slice(0, 20)}（${lines} 行）`);
      }
      const de = document.documentElement;
      const wide = [...document.body.querySelectorAll('*')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > de.clientWidth + 1).map((e) => e.tagName + (e.id ? `#${e.id}` : ''));
      return { bad, wide, scroll: de.scrollWidth - de.clientWidth, width: de.clientWidth, tall: de.scrollHeight - de.clientHeight };
    });
    const full = {
      enabled: true, running: true, aiLog: AI_LOG,
      targets: [{ id: 'agy', name: 'AGY', on: true, used: true }, { id: 'codex', name: 'Codex', on: true, used: false }],
      others: [{ id: 'name:a', name: 'claude-code', allowed: true }, { id: 'name:b', name: 'some-very-long-agent-name-0123456789', allowed: false }],
    };
    await load(full);
    let y = await layout();
    assert.deepStrictEqual([y.bad, y.wide, y.scroll], [[], [], 0], `默认大小（内容宽 ${y.width}）：${JSON.stringify(y)}`);
    await shot('mcp-connect-on');
    await load({ ...full, aiLog: [{ id: 'r1', at: Date.now(), client: 'AGY', text: '读了「Anna Müller」（Sales DE）、「Lukas Weber」（Sales DE）、「Camille Laurent」（Sales FR）等 12 个对话，看了没回的客户' }, ...AI_LOG] });
    assert.deepStrictEqual(await js(() => { const li = document.querySelector('#aiLog li'); return [/^读了「Anna Müller」/.test(li.innerText), li.querySelectorAll('button').length, /AGY/.test(li.innerText)]; }), [true, 0, true], '读聊天的记录：写明读了谁、哪个 AI，没有撤销按钮');
    await js(() => document.getElementById('aiLogBox').scrollIntoView());
    await shot('mcp-connect-log');
    // 窗口没设最小宽度，拿 480 当窄窗口看
    w.setSize(480, 680); await wait(300);
    y = await layout();
    assert.deepStrictEqual([y.bad, y.wide, y.scroll], [[], [], 0], `窄窗口（内容宽 ${y.width}）：${JSON.stringify(y)}`);
    await js(() => window.scrollTo(0, 0));
    await shot('mcp-connect-480');

    assert.deepStrictEqual(errs, [], `页面报错：${errs.join('\n')}`);
    console.log('「连接 AI 软件」窗自检通过（连接、断开、允许、收回、复制、撤销、颜色、不溢出）');
    app.exit(0);
  } catch (e) {
    console.error(e, errs);
    app.exit(1);
  }
});
