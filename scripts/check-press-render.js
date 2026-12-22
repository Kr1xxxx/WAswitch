// 按着鼠标时来了主进程的推送：这一下点击不能丢（dock.js 的 pressHold）。用真的 shell 页面 + 假的主进程，发真的鼠标按下和松开。
// 1. 按下和松开之间来了状态、对话、客户卡的推送：点击照样算，推送的内容松开后补上
// 2. 换了号、换页、锁屏、登录锁、强制更新、少了号、换了 AI 请求、换了对话：按着也马上换，更早压着的旧推送不再画出来
// 3. 退登清空时丢掉压着的对话；一直不松开最多压 1.5 秒；窗口失去焦点、松开之前又来新的，都以最新的为准
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-press-render.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const helpers = () => {
  const base = window.wa;
  window.__calls = [];
  window.wa = new Proxy({}, { get: (_t, k) => (['switchTo', 'reload', 'panelTab', 'showPage', 'aiAnswer'].includes(k) ? (...a) => { window.__calls.push([k, ...a]); } : base[k]) });
  const acc = (i) => ({ id: `a${i}`, name: `Shop ${i}`, color: '#30a46c', emoji: '', proxyLabel: '直连', mode: 'web', groupId: '', memMB: 300, unread: 0, note: '' });
  window.__st = { accounts: [1, 2, 3, 4].map(acc), groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false, locked: false, loginLocked: false,
    settings: { capMB: 4096 }, totalMB: 1000, team: { login: 'ok' }, editorId: null, editorNonce: 0, aiRequest: null };
  window.__state = (over) => window.__cbs.state(JSON.parse(JSON.stringify({ ...window.__st, ...over })));
  let seq = 0;
  window.__dockSt = (over) => ({ seq: seq += 1, accountId: 'a1', readable: 'ok', title: 'Emma Schneider', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: false,
    items: [{ h: 'h1', text: 'Hallo', t: '09:12', state: 'done', tr: '你好' }],
    paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '', providers: [{ id: 'cloud', name: '来财', model: 'DeepSeek' }],
    modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i', langs: ['英语', '德语'], target: '德语', targetSrc: 'default', autoTarget: '德语', canRemember: true,
    aiReply: true, aiOver: false, aiDraft: null, aiCtx: { last: ['Hallo'], incomingSig: 's1' }, ...over });
  window.__dockPush = (over) => { const d = window.__dockSt(over); window.__dock = d; window.__cbs.dock(JSON.parse(JSON.stringify(d))); };
  let cs = 0;
  window.__crmPush = (over) => { const st = CrmFake.state({ accountId: 'a1', customers: [CrmFake.customer({})], ...over, seq: cs += 1 }); window.__crm = st; window.__cbs.crm(JSON.parse(JSON.stringify(st))); return st; };
  window.__newMsg = (h) => window.__dockPush({ items: [{ h, text: `Neu ${h}`, t: '09:13', state: 'done', tr: '新消息' }] });
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 1300, height: 800, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const wc = w.webContents;
  const errs = [];
  wc.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  const page = (code) => wc.executeJavaScript(code);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  await page(fs.readFileSync(path.join(__dirname, 'fixtures', 'crm-states.js'), 'utf8'));
  await page(`(${helpers})(); window.__downs = 0; window.__ups = 0;
    document.addEventListener('mousedown', () => { window.__downs += 1; }, true); document.addEventListener('mouseup', () => { window.__ups += 1; }, true); 1`);
  w.focus(); wc.focus();
  let at = null;
  // 等页面真的收到按下、松开再往下（testing-pitfalls：sendInputEvent 可能比后面的 executeJavaScript 晚到）
  const until = async (code, what) => { for (let i = 0; i < 100; i += 1) { if (await page(code)) return; await sleep(20); } throw new Error(`等不到：${what}`); };
  const down = async (sel) => {
    at = await page(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    const n = await page('__downs');
    wc.sendInputEvent({ type: 'mouseMove', ...at });
    wc.sendInputEvent({ type: 'mouseDown', ...at, button: 'left', clickCount: 1 });
    await until(`__downs > ${n}`, '按下');
  };
  const up = async () => {
    const n = await page('__ups');
    wc.sendInputEvent({ type: 'mouseUp', ...at, button: 'left', clickCount: 1 });
    await until(`__ups > ${n}`, '松开');
    await sleep(80);
  };
  const reset = async (over = {}) => { await page(`__state(${JSON.stringify(over)}); __dockPush({}); __crmPush({}); __calls.length = 0; 1`); await sleep(200); };

  // ---- 1. 点击不丢，推送的内容松开后补上 ----
  for (const [name, sel, want] of [['侧栏账号', '#side .acc-row:nth-of-type(3)', ['switchTo', 'a3']], ['侧栏翻译', '#side .tool-row[aria-label="翻译"]', ['showPage', 'translate']], ['顶栏刷新', '#topbar .icon-btn[aria-label="刷新"]', ['reload', 'a1']]]) {
    await reset();
    await down(sel);
    await page('__state({ totalMB: 1001 }); __state({ totalMB: 1002 }); 1');
    const during = await page('s.totalMB');
    await up();
    assert.deepStrictEqual(await page('__calls'), [want], `${name}：按下和松开之间来了状态，点击照样算`);
    assert.strictEqual(during, 1000, `${name}：按着时先不画`);
    assert.strictEqual(await page('s.totalMB'), 1002, `${name}：松开后画最新的状态`);
  }
  await reset();
  await page(`window.__inserted = []; dk.text = dk.src = '你好'; dk.out = 'Hallo'; dockRender(true); 1`);
  await down('.dk-insert');
  await page(`__newMsg('n1'); 1`);
  await up();
  assert.deepStrictEqual(await page('__inserted'), ['Hallo'], '翻译页放进输入框：中间来了新消息，点击照样算');
  assert(await page(`!!document.querySelector('.dk-item[data-h="n1"]')`), '新消息松开后出来');

  await reset({ panelTab: 'ai' });
  const talk = `aiDraft: { turns: [{ who: 'me', kind: 'ask', text: 'x' }, { who: 'ai', kind: 'draft', reply: 'Guten Tag', zh: '你好', edited: false }], ask: '' }, chatKey: 'cccccccccccccccc'`;
  await page(`__dockPush({ ${talk} }); window.__inserted = []; 1`); await sleep(500);
  await down('.ar-put');
  await page(`__dockPush({ ${talk}, aiCtx: { last: ['Hallo', 'Neu?'], incomingSig: 's2' } }); 1`);
  await up();
  assert.deepStrictEqual(await page('__inserted'), ['Guten Tag'], 'AI 回复放进输入框：中间来了新消息，点击照样算');

  await reset();
  assert(await page(`!!document.querySelector('.cc-strip')`), '翻译页有客户那一行');
  await down('.cc-strip');
  await page('__crmPush({}); 1');
  await up();
  assert.deepStrictEqual(await page('__calls'), [['panelTab', 'customers']], '客户那一行：中间来了客户卡推送，点击照样算');

  // ---- 2. 换了在看的东西：按着也马上换，更早压着的丢掉 ----
  for (const [name, over, ok] of [
    ['换号', { activeId: 'a2' }, `s.activeId === 'a2' && pn.accountId === 'a2'`],
    ['换页', { page: 'opennum' }, `s.page === 'opennum'`],
    ['锁屏', { locked: true }, `s.locked && !document.getElementById('lock').hidden`],
    ['登录锁', { loginLocked: true, page: 'login' }, `s.loginLocked === true`],
    ['强制更新', { team: { login: 'ok', upgradeRequired: true, minVersion: '9.0.0' } }, `!!document.querySelector('.upgrade-page')`],
    ['少了一个号', { accounts: [1, 2, 3].map((i) => ({ id: `a${i}`, name: `Shop ${i}`, color: '#30a46c', proxyLabel: '直连', mode: 'web', groupId: '' })) }, `document.querySelectorAll('#side .acc-row').length === 3`],
    ['换了 AI 请求', { aiRequest: { kind: 'add', name: 'Lyon' } }, `!document.getElementById('aibar').hidden`],
  ]) {
    await reset();
    await down('#side .brand');
    await page('__state({ totalMB: 1111 }); 1'); // 压着的旧状态
    await page(`__state(${JSON.stringify({ ...over, totalMB: 2222 })}); 1`);
    assert(await page(ok), `${name}：按着鼠标也马上换`);
    await up();
    assert(await page(`s.totalMB === 2222 && (${ok})`), `${name}：松开后，更早压着的状态不能盖回来`);
  }
  for (const [name, over] of [['换对话', { chatKey: 'bbbbbbbbbbbbbbbb', title: 'Oliver Bennett' }], ['换号', { accountId: 'a2', chatKey: 'bbbbbbbbbbbbbbbb' }], ['没打开对话', { readable: 'nochat' }]]) {
    await reset();
    await down('#side .brand');
    await page(`__newMsg('old'); __dockPush(${JSON.stringify(over)}); 1`);
    const match = Object.entries(over).map(([k, v]) => `dk.st.${k} === ${JSON.stringify(v)}`).join(' && ');
    assert(await page(match), `工作台${name}：按着鼠标也马上换`);
    await up();
    assert(await page(`${match} && dk.st.items[0].h === 'h1'`), `工作台${name}：松开后旧的不能盖回来`);
  }
  await reset();
  await down('#side .brand');
  await page(`__crmPush({ peer: '447700900124', jid: '447700900124@c.us', title: 'Oliver Bennett' }); 1`);
  assert.strictEqual(await page('crm.st.peer'), '447700900124', '客户卡换了对话：按着鼠标也马上换');
  await up();

  // ---- 3. 退登清空、一直不松开、失去焦点 ----
  await reset();
  await down('#side .brand');
  await page(`__newMsg('gone'); window.__dock = null; dockResetSession(); 1`);
  await up();
  assert.strictEqual(await page('dk.st'), null, '退登清空后，压着的对话不能再画出来');

  await reset();
  await down('#side .brand');
  const t0 = Date.now();
  await page('__state({ totalMB: 3333 }); 1');
  await until('s.totalMB === 3333', '一直不松开也要画');
  assert(Date.now() - t0 < 2200, `最多压 1.5 秒左右，实际 ${Date.now() - t0}`);
  await up();

  await reset();
  await down('#side .brand');
  assert.strictEqual(await page(`__state({ totalMB: 4444 }); window.dispatchEvent(new Event('blur')); __state({ totalMB: 5555 }); s.totalMB`), 1000, '还没画之前又来的照样压着');
  await sleep(80);
  assert.strictEqual(await page('s.totalMB'), 5555, '失去焦点后画最新的');
  await up();

  assert.deepStrictEqual(errs, [], '页面没有报错');
  console.log('通过：按着鼠标时来了推送，点击不丢；换号、换对话、锁屏照样马上换，旧的不盖新的');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
