// 工作台自检：在消息列表里选中一段译文，列表重画（新消息、翻译完成）不能把选区弄没，Ctrl+C 才复制得到；
// 复制按钮只在真的复制上时才打对勾。用真的 shell 页面 + 假的主进程。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-select.js
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

const scenario = async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ h: `h${i}`, text: `Hello ${i}, is the 613 blonde wig still available?`, t: `10:0${i}`, state: 'done', tr: `你好 ${i}，613 金色假发还有货吗？` }));
  const base = (items) => ({ accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, items,
    paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: '来财', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true });
  const push = (items) => { const d = base(items); window.__dock = d; window.__cbs.dock(JSON.parse(JSON.stringify(d))); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  window.__cbs.state({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false });
  push(mk(3));
  await wait(300);
  const texts = () => [...document.querySelectorAll('.dk-listbox .dk-item')].length;
  out.before = texts();
  // 选中第一条译文里的一段字
  const node = document.querySelector('.dk-listbox .dk-tr');
  const r = document.createRange(); r.setStart(node.firstChild, 0); r.setEnd(node.firstChild, 5);
  const sel = document.getSelection(); sel.removeAllRanges(); sel.addRange(r);
  const picked = sel.toString();
  out.picked = picked;
  // 新消息来了、翻译状态变了：连推几次，间隔 100ms
  for (let n = 4; n <= 6; n += 1) { push(mk(n)); await wait(100); }
  out.during = { items: texts(), sel: document.getSelection().toString() };
  // 选区没了：补画一次，新消息出现
  document.getSelection().removeAllRanges();
  await wait(200);
  out.after = { items: texts() };
  // 没选东西时照常重画
  push(mk(7)); await wait(100);
  out.plain = texts();
  // 选在回复框外面的别处（列表外）不压重画
  const hint = document.querySelector('.dk-in');
  hint.value = 'abc'; hint.setSelectionRange(0, 2);
  push(mk(8)); await wait(100);
  out.outside = texts();
  // 复制按钮：没复制上不打对勾，复制上了打对勾
  const copyBtn = () => document.querySelector('.dk-card .dk-tool[aria-label="复制"]');
  const box = document.querySelector('.dk-in'); box.value = '您好，有货'; box.dispatchEvent(new Event('input', { bubbles: true }));
  window.__copyOk = false; copyBtn().click(); await wait(300);
  out.failFlash = copyBtn().classList.contains('copy-ok');
  window.__copyOk = true; copyBtn().click(); await wait(300);
  out.okFlash = copyBtn().classList.contains('copy-ok');
  // 选区单端略微越出 .dk-listbox 边缘（一端在列表内、一端在回复区标题）：仍压重画保住选区
  {
    const node2 = document.querySelector('.dk-listbox .dk-tr');
    const head = document.querySelector('.dk-compose .dk-label');
    const r2 = document.createRange();
    r2.setStart(node2.firstChild, 0);
    r2.setEnd(head.firstChild, 1);
    const sel2 = document.getSelection(); sel2.removeAllRanges(); sel2.addRange(r2);
    const picked2 = sel2.toString();
    push(mk(9)); await wait(100);
    out.edgeSel = { items: texts(), kept: document.getSelection().toString() === picked2 };
    document.getSelection().removeAllRanges();
    await wait(200);
    out.edgeAfter = texts();
  }
  // AI 回复页：在对话区拖选客户刚说的（.ar-q）期间推来新状态，选区不被重画冲掉；选区没了以后补画
  {
    const aiState = (last) => ({ ...base(mk(3)), inline: true, aiReply: true, aiOver: false, aiDraft: null, aiPrefs: { msgs: 20, keep: 5 }, aiCtx: { last } });
    const firstAi = aiState(['How much for 100 trays?']);
    window.__dock = firstAi;
    window.__cbs.dock(JSON.parse(JSON.stringify(firstAi)));
    window.__cbs.state({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'ai', platform: 'linux', collapsed: false });
    await wait(200);
    const q = document.querySelector('.ar-talk .ar-q .ar-q-t');
    const rq = document.createRange(); rq.setStart(q.firstChild, 0); rq.setEnd(q.firstChild, 8);
    const sq = document.getSelection(); sq.removeAllRanges(); sq.addRange(rq);
    const pickedQ = sq.toString();
    const nextAi = aiState(['How much for 100 trays?', 'Need DHL quote to Berlin.']);
    window.__dock = nextAi;
    window.__cbs.dock(JSON.parse(JSON.stringify(nextAi)));
    await wait(150);
    out.aiDuring = { n: document.querySelectorAll('.ar-talk .ar-q').length, sel: document.getSelection().toString(), want: pickedQ };
    document.getSelection().removeAllRanges();
    await wait(150);
    out.aiAfter = document.querySelectorAll('.ar-talk .ar-q').length;
  }
  // 待回复页 <button class="ur-open"> 内拖选 .ur-bub 松手 click：仅拦当前按钮的鼠标 click；
  // 第 1 行留选区时，点击第 2 行与键盘触发（detail === 0）都正常打开；清选区后点第 1 行也正常打开
  {
    const openedKeys = [];
    const origWa = window.wa;
    window.wa = new Proxy(origWa, {
      get(t, k) {
        if (k === 'unrepliedOpen') return async (_acc, key) => { openedKeys.push(key); return { result: 'opened' }; };
        return t[k];
      },
    });
    window.__cbs.state({
      accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'unreplied', panelOpen: false, platform: 'linux', collapsed: false,
      unreplied: {
        list: [
          { accountId: 'a1', key: 'k1', name: 'Emma Wilson', last: 'Please send invoice #4471', since: Date.now() - 3600000 },
          { accountId: 'a1', key: 'k2', name: 'Jean Dupont', last: 'Need tracking number today', since: Date.now() - 1800000 },
        ],
        done: [],
      },
    });
    await wait(150);
    const selectFirst = () => {
      const bub = document.querySelectorAll('.ur-open .ur-bub')[0];
      const rb = document.createRange(); rb.setStart(bub.firstChild, 0); rb.setEnd(bub.firstChild, 10);
      const sb = document.getSelection(); sb.removeAllRanges(); sb.addRange(rb);
    };
    const mouseClick = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    const keyClick = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
    selectFirst();
    mouseClick(document.querySelectorAll('.ur-open')[0]);
    await wait(80);
    const blockedCount = openedKeys.length;
    // 第 1 行仍有选区时，鼠标点击第 2 行照常打开 k2
    mouseClick(document.querySelectorAll('.ur-open')[1]);
    await wait(80);
    const afterRow2 = [...openedKeys];
    // 第 1 行重新留选区，键盘触发（Enter/Space -> detail === 0）照常打开 k1
    selectFirst();
    keyClick(document.querySelectorAll('.ur-open')[0]);
    await wait(80);
    const afterKey = [...openedKeys];
    // 清掉选区后鼠标点第 1 行正常打开 k1
    document.getSelection().removeAllRanges();
    mouseClick(document.querySelectorAll('.ur-open')[0]);
    await wait(80);
    window.wa = origWa;
    out.urBtn = { blocked: blockedCount, afterRow2, afterKey, final: openedKeys };
  }
  return out;
};

app.whenReady().then(async () => {
  const errs = [];
  const w = new BrowserWindow({ show: true, width: 1200, height: 760, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const r = await w.webContents.executeJavaScript(`(${scenario})()`);
  assert.strictEqual(r.before, 3, `先画出 3 条 ${JSON.stringify(r)}`);
  assert(r.picked.length > 0, '选中了字');
  assert.deepStrictEqual([r.during.items, r.during.sel], [3, r.picked], `选着字时列表不重画，选区还在 ${JSON.stringify(r.during)}`);
  assert.strictEqual(r.after.items, 6, `选区没了以后补画，新消息出现 ${JSON.stringify(r.after)}`);
  assert.strictEqual(r.plain, 7, '没选字时照常重画');
  assert.strictEqual(r.outside, 8, '选的不是列表里的字，不压重画');
  assert.strictEqual(r.failFlash, false, '没复制上：复制按钮不打对勾');
  assert.strictEqual(r.okFlash, true, '复制上了：复制按钮打对勾');
  assert.deepStrictEqual(r.edgeSel, { items: 8, kept: true }, `选区单端越界 .dk-listbox 仍保住选区 ${JSON.stringify(r.edgeSel)}`);
  assert.strictEqual(r.edgeAfter, 9, `选区清掉后补画新消息 ${r.edgeAfter}`);
  assert.strictEqual(r.aiDuring.n, 1, `AI 回复页选着字时不重画 ${JSON.stringify(r.aiDuring)}`);
  assert.strictEqual(r.aiDuring.sel, r.aiDuring.want, `AI 回复页选区完好 ${JSON.stringify(r.aiDuring)}`);
  assert.strictEqual(r.aiAfter, 2, `AI 回复页选区清掉后补画最新消息 ${r.aiAfter}`);
  assert.deepStrictEqual(r.urBtn, { blocked: 0, afterRow2: ['k2'], afterKey: ['k2', 'k1'], final: ['k2', 'k1', 'k1'] }, `待回复按钮内拖选仅拦当前按钮，点击第 2 行与键盘触发正常打开 ${JSON.stringify(r.urBtn)}`);
  assert.deepStrictEqual(errs, [], '页面没有报错');
  console.log('工作台选字自检通过（选着译文时列表不重画、选区没了补画、没选字照常画、复制没成功不打对勾）');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
