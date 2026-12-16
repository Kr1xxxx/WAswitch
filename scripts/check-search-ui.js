// 侧栏「搜索」页（src/shell/search.js）：真的 shell 页面 + 假的主进程（fixtures/search-fake-preload.js），窗口 900×600 和 1440×900。
//   1. 侧栏「工具」里「开聊」后面有「搜索」，点了换到搜索页；进来光标在框里
//   2. 输入法选字时的回车不搜（isComposing、keyCode 229），正常回车才搜；1 个字不搜
//   3. 搜的时候按钮是「正在搜索」；结果按侧栏顺序分号、按对话列出，命中的字包在 <mark> 里（是元素，不是拼的 HTML）
//      没记下名字的对话、「共 N 条」、「结果较多…」；没有在 s.accounts 里的号那一组不显示
//   4. 每一行都在卡片里，不被裁、不横向溢出；名字一行
//   5. 点一个对话：只把号和对话 hash 交给主进程
//   6. 号删了：那一组跟着去掉
//   7. 锁了：结果和查的字清掉，搜索页被锁屏卡片盖住；解锁后是空的
//   8. 主进程发 search:reset：清掉；搜到一半清掉的，结果回来也不显示
//   9. 失败、没找到、没搜完又没找到、没有账号
//  10. 搜的时候和结果出来以后光标还在框里；点了一行还没开好又搜了一次，开完以后新结果能点
// 截图：设了 SHOT_DIR 就把 900×600 和 1440×900 的结果页存下来。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-search-ui.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const accounts = [
  { id: 'a1', name: '德国客户号', color: '#3b82f6', emoji: '', mode: 'web' },
  { id: 'a2', name: '西班牙号', color: '#22c55e', emoji: '', mode: 'web' },
  { id: 'l1', name: '法国轻量号', color: '#f59e0b', emoji: '', mode: 'lite' },
];
const base = { accounts, groups: [], activeId: 'a1', page: 'search', platform: 'linux', collapsed: false, settings: {}, panelOpen: false, locked: false, loginLocked: false };
const DAY = 24 * 3600 * 1000;
const now = Date.now();
const sn = (pre, hit, post) => ({ pre, hit, post });
const RESULT = {
  ok: true,
  more: true,
  groups: [
    // 主进程按 visibleAccounts 的顺序给；故意倒过来，界面要按侧栏的顺序排
    { accountId: 'a2', chats: [
      { chatKey: '00000000000000a2', name: 'Carlos García', total: 1, hits: [{ at: now - 3 * DAY, tr: sn('我想要 38 码的', '黑色', '，周五前能发到马德里吗？'), text: sn('¿Tienen la talla 38 en ', '', 'negro? ¿Pueden enviarlo a Madrid antes del viernes?') }] },
    ] },
    { accountId: 'gone', chats: [{ chatKey: '00000000000000ff', name: 'Ghost', total: 1, hits: [{ at: now, tr: sn('', '黑色', ''), text: null }] }] },
    { accountId: 'a1', chats: [
      { chatKey: '0000000000000001', name: 'Emma Schneider', total: 5, hits: [
        { at: now - 60 * 1000, tr: sn('这款假睫毛有', '黑色', '的吗？我们柏林的店下周要补货，最好周五前能寄到。'), text: sn('Haben Sie diese Wimpern in ', 'Schwarz', '? Unser Laden in Berlin braucht nächste Woche Nachschub, am besten bis Freitag.') },
        { at: now - 2 * DAY, tr: sn('…上次的', '黑色', '卖得很好'), text: sn('…die ', 'schwarzen', ' haben sich gut verkauft') },
        { at: now - 400 * DAY, tr: null, text: sn('Bitte nur ', 'schwarz', ', danke') },
      ] },
      { chatKey: '0000000000000002', name: '', total: 1, hits: [{ at: now - 5 * DAY, tr: sn('要', '黑色', '和棕色各一盒'), text: sn('One box each of black and brown, please', '', '') }] },
    ] },
    { accountId: 'l1', chats: [
      { chatKey: '0000000000000003', name: 'Sophie Martin-Lefèvre, Boutique Rive Gauche Paris', total: 2, hits: [{ at: now - 10 * DAY, tr: sn('', '黑色', '的卷翘款还有货吗？'), text: sn('Avez-vous encore le modèle recourbé en noir ?', '', '') }, { at: now - 11 * DAY, tr: sn('想要', '黑色', '的'), text: sn('Je voudrais du noir', '', '') }] },
    ] },
  ],
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'search-fake-preload.js'), contextIsolation: false, sandbox: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = async (x) => { await js((st) => window.__cbs.state(st), x); await wait(200); };
  const sizeTo = async (width, height) => { w.setContentSize(width, height); await wait(300); };
  const shot = async (name) => { if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const calls = () => js(() => window.__calls.slice());
  const clearCalls = () => js(() => { window.__calls = []; });
  const type = (text) => js((t) => {
    const i = document.querySelector('.sr-q');
    for (const c of t) { i.value += c; i.dispatchEvent(new Event('input', { bubbles: true })); }
  }, text);
  const key = (init) => js((k) => { document.querySelector('.sr-q').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...k })); }, init);
  const caret = () => js(() => { const i = document.activeElement; return { on: !!i && i.classList.contains('sr-q'), at: i ? i.selectionStart : -1, len: i && i.value ? i.value.length : -1 }; });
  const view = () => js(() => ({
    q: document.querySelector('.sr-q') ? document.querySelector('.sr-q').value : null,
    go: document.querySelector('.sr-go') ? { text: document.querySelector('.sr-go').textContent, off: document.querySelector('.sr-go').disabled } : null,
    groups: [...document.querySelectorAll('.sr-acc')].map((g) => g.querySelector('.sr-acc-name').textContent),
    chats: [...document.querySelectorAll('.sr-chat')].map((c) => c.dataset.key),
    names: [...document.querySelectorAll('.sr-name')].map((n) => n.textContent),
    counts: [...document.querySelectorAll('.sr-n')].map((n) => n.textContent),
    marks: [...document.querySelectorAll('.sr-chat mark')].map((m) => m.textContent),
    empty: [...document.querySelectorAll('#content .empty-line')].map((e) => e.textContent),
    bad: document.querySelector('#content .note.bad') ? document.querySelector('#content .note.bad').textContent : '',
    lock: !document.querySelector('#lock').hidden,
    text: document.querySelector('#content').textContent,
  }));
  // 每一行都在卡片里：不超出 #content 的左右，不横向溢出，名字一行、日期一行
  const clipped = () => js(() => {
    const c = document.querySelector('#content');
    const r = c.getBoundingClientRect();
    const right = r.left + c.clientWidth;
    const bad = [];
    if (c.scrollWidth > c.clientWidth) bad.push(`#content 横向溢出 ${c.scrollWidth}/${c.clientWidth}`);
    for (const el of document.querySelectorAll('.sr-bar, .sr-q, .sr-go, .sr-ah, .sr-chat, .sr-chat *')) {
      const b = el.getBoundingClientRect();
      if (!b.width) continue;
      if (b.left < r.left - 0.5 || b.right > right + 0.5) bad.push(`${el.className || el.tagName} 超出卡片 ${b.left}-${b.right} / ${r.left}-${right}`);
      if (el.scrollWidth > el.clientWidth + 1 && !['sr-name', 'sr-acc-name'].includes(el.className.split(' ')[0])) bad.push(`${el.className || el.tagName} 内容被裁 ${el.scrollWidth}/${el.clientWidth}`);
    }
    for (const el of document.querySelectorAll('.sr-name, .sr-date, .sr-n, .sr-acc-name')) {
      if (el.getBoundingClientRect().height > 24) bad.push(`${el.className} 折行了 ${el.getBoundingClientRect().height}`);
    }
    const go = document.querySelector('.sr-go');
    if (go && go.getBoundingClientRect().height !== 40) bad.push(`搜索按钮高 ${go.getBoundingClientRect().height}，该是 40`);
    for (const el of document.querySelectorAll('.sr-zh, .sr-orig')) {
      if (el.getBoundingClientRect().height > 61) bad.push(`${el.className} 超过三行`);
    }
    return bad;
  });

  try {
    // ---- 1. 侧栏工具 ----
    await state({ ...base, page: 'account' });
    const tools = await js(() => [...document.querySelectorAll('.tool-list .tool-row')].map((b) => b.getAttribute('aria-label')));
    assert.deepStrictEqual(tools.slice(-2), ['开聊', '搜索'], `「搜索」在「开聊」后面 ${tools}`);
    await clearCalls();
    await js(() => [...document.querySelectorAll('.tool-row')].find((b) => b.getAttribute('aria-label') === '搜索').click());
    assert.deepStrictEqual(await calls(), [['showPage', 'search']]);
    await state(base);
    await wait(100);
    let v = await view();
    assert.strictEqual(await js(() => document.activeElement && document.activeElement.classList.contains('sr-q')), true, '进来光标在框里');
    assert.strictEqual(await js(() => document.querySelector('.sr-q').getAttribute('aria-label')), '搜索客户说过的话');
    assert.strictEqual(await js(() => document.querySelector('.sr-q').placeholder), '客户说过的话，中文或原文');
    assert.strictEqual(await js(() => document.querySelector('.tool-row.on').getAttribute('aria-label')), '搜索');
    assert.deepStrictEqual(v.go, { text: '搜索', off: true }, '空的不能搜');

    // ---- 2. 回车：选字时不搜；1 个字不搜 ----
    await clearCalls();
    await type('黑');
    await key({ key: 'Enter' });
    await wait(100);
    assert.deepStrictEqual(await calls(), [], '1 个字不搜');
    await type('色');
    assert.strictEqual((await view()).go.off, false);
    await key({ key: 'Enter', isComposing: true });
    await key({ key: 'Enter', keyCode: 229 });
    await wait(100);
    assert.deepStrictEqual(await calls(), [], '选字时的回车不搜');
    // 主进程推状态（打字时）不打断输入
    await state(base);
    assert.strictEqual((await view()).q, '黑色', '推状态不清掉框里的字');
    await key({ key: 'Enter' });
    await wait(100);
    assert.deepStrictEqual(await calls(), [['searchRun', '黑色']], '回车搜');
    v = await view();
    assert.deepStrictEqual(v.go, { text: '正在搜索', off: true }, '搜的时候按钮是「正在搜索」');
    assert.deepStrictEqual(await caret(), { on: true, at: 2, len: 2 }, '搜的时候光标还在框里、在最后');

    // ---- 3. 结果 ----
    await js((r) => window.__release(r), RESULT);
    await wait(200);
    assert.deepStrictEqual(await caret(), { on: true, at: 2, len: 2 }, '结果出来以后光标还在框里、在最后');
    v = await view();
    assert.deepStrictEqual(v.groups, ['德国客户号', '西班牙号', '法国轻量号'], `按侧栏顺序分号，没有的号不显示 ${v.groups}`);
    assert.deepStrictEqual(v.chats, ['a1/0000000000000001', 'a1/0000000000000002', 'a2/00000000000000a2', 'l1/0000000000000003']);
    assert.deepStrictEqual(v.names, ['Emma Schneider', '未记下名字的对话', 'Carlos García', 'Sophie Martin-Lefèvre, Boutique Rive Gauche Paris']);
    assert.deepStrictEqual(v.counts, ['共 5 条'], '多于显示的条数才写共几条');
    assert.deepStrictEqual(v.marks, ['黑色', 'Schwarz', '黑色', 'schwarzen', 'schwarz', '黑色', '黑色', '黑色', '黑色'], `命中的字高亮 ${v.marks}`);
    assert(v.empty.includes('结果较多，只显示最近的 30 个对话。'));
    assert(!/Ghost/.test(v.text));
    const markBg = await js(() => getComputedStyle(document.querySelector('.sr-chat mark')).backgroundColor);
    const amber3 = await js(() => { const d = document.createElement('div'); d.style.background = 'var(--amber-3)'; document.body.append(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; });
    assert.strictEqual(markBg, amber3, '高亮底色是 amber-3');
    const origColor = await js(() => getComputedStyle(document.querySelector('.sr-orig')).color);
    const sand11 = await js(() => { const d = document.createElement('div'); d.style.color = 'var(--sand-11)'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
    assert.strictEqual(origColor, sand11, '原文一行是 sand-11');
    // 高亮是拼出来的元素：结果里带尖括号的字原样显示，不当成 HTML
    await clearCalls();
    await js(() => { document.querySelector('.sr-q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await wait(50);
    await js(() => window.__release({ ok: true, more: false, groups: [{ accountId: 'a1', chats: [{ chatKey: '0000000000000009', name: '<b>Lea</b>', total: 1, hits: [{ at: 1, tr: { pre: '<img src=x onerror=alert(1)>', hit: '黑色', post: '' }, text: null }] }] }] }));
    await wait(200);
    assert.deepStrictEqual(await js(() => [document.querySelectorAll('.sr-chat img, .sr-chat b').length, document.querySelector('.sr-name').textContent, document.querySelector('.sr-zh').textContent]), [0, '<b>Lea</b>', '<img src=x onerror=alert(1)>黑色'], '结果文字不当 HTML');
    await js(() => { document.querySelector('.sr-go').click(); });
    await wait(50);
    await js((r) => window.__release(r), RESULT);
    await wait(200);

    // ---- 4. 不裁 ----
    for (const [width, height, name] of [[900, 600, 'search-900x600'], [1440, 900, 'search-1440x900']]) {
      await sizeTo(width, height);
      const bad = await clipped();
      assert.deepStrictEqual(bad, [], `${width}×${height}：${bad.join('；')}`);
      await shot(name);
    }
    await state({ ...base, collapsed: true });
    assert.deepStrictEqual(await clipped(), [], '侧栏收起时也不裁');
    await state(base);
    await sizeTo(900, 600);

    // ---- 5. 点一个对话：只给号和 hash ----
    await clearCalls();
    await js(() => document.querySelector('.sr-chat[data-key="a2/00000000000000a2"]').click());
    await wait(100);
    assert.deepStrictEqual(await calls(), [['searchOpen', 'a2', '00000000000000a2']]);
    // 点了一行、还没开好又搜了一次：两边都回来以后，新结果的每一行都能点
    await js(() => { window.__holdOpen = true; });
    await js(() => document.querySelector('.sr-chat[data-key="a1/0000000000000001"]').click());
    await wait(100);
    assert(await js(() => [...document.querySelectorAll('.sr-chat')].every((b) => b.disabled)), '开的时候行不能点');
    await key({ key: 'Enter' });
    await wait(50);
    await js((r) => window.__release(r), RESULT);
    await wait(100);
    await js(() => window.__releaseOpen({ result: 'busy' }));
    await wait(200);
    assert(await js(() => document.querySelectorAll('.sr-chat').length > 0 && [...document.querySelectorAll('.sr-chat')].every((b) => !b.disabled)), '开完以后新结果的行都能点');
    await js(() => { window.__holdOpen = false; });

    // ---- 6. 号删了：那一组去掉 ----
    await state({ ...base, accounts: accounts.filter((a) => a.id !== 'a2') });
    v = await view();
    assert.deepStrictEqual(v.groups, ['德国客户号', '法国轻量号'], '删了的号那一组不显示');

    // ---- 7. 锁了：清掉，盖住；解锁后空的 ----
    await state({ ...base, locked: true });
    v = await view();
    assert.strictEqual(v.lock, true, '锁屏卡片盖住搜索页');
    await state(base);
    v = await view();
    assert.strictEqual(v.q, '', '锁过以后框是空的');
    assert.deepStrictEqual(v.chats, [], '锁过以后没有结果');
    // 登录页、登录锁也清
    await type('noir');
    await key({ key: 'Enter' });
    await wait(50);
    await js((r) => window.__release(r), RESULT);
    await wait(200);
    assert((await view()).chats.length > 0);
    await state({ ...base, loginLocked: true, page: 'login' });
    await state(base);
    v = await view();
    assert.deepStrictEqual([v.q, v.chats], ['', []], '登录锁过以后清掉');

    // ---- 8. search:reset ----
    await type('noir');
    await key({ key: 'Enter' });
    await wait(50);
    await js((r) => window.__release(r), RESULT);
    await wait(200);
    assert((await view()).chats.length > 0);
    await js(() => window.__cbs.searchReset());
    await wait(100);
    v = await view();
    assert.deepStrictEqual([v.q, v.chats], ['', []], 'search:reset 清掉');
    // 搜到一半清掉：回来的结果不显示
    await type('noir');
    await key({ key: 'Enter' });
    await wait(50);
    await js(() => window.__cbs.searchReset());
    await wait(50);
    await js((r) => window.__release(r), RESULT);
    await wait(200);
    v = await view();
    assert.deepStrictEqual([v.q, v.chats, v.go.text], ['', [], '搜索'], '清掉以后晚到的结果不显示');

    // ---- 9. 失败、没找到、没有账号 ----
    await type('noir');
    await key({ key: 'Enter' });
    await wait(50);
    await js(() => window.__release({ ok: false }));
    await wait(200);
    assert.strictEqual((await view()).bad, '搜索失败，请再试一次');
    await key({ key: 'Enter' });
    await wait(50);
    await js(() => window.__release({ ok: true, more: false, groups: [] }));
    await wait(200);
    v = await view();
    assert.deepStrictEqual([v.bad, v.empty], ['', ['没有找到。']]);
    // 没搜完（超时、文件太多）又一个都没找到：说没搜完
    await key({ key: 'Enter' });
    await wait(50);
    await js(() => window.__release({ ok: true, more: true, groups: [] }));
    await wait(200);
    assert.deepStrictEqual((await view()).empty, ['没搜完，换个更具体的词再试。']);
    await state({ ...base, accounts: [] });
    assert.deepStrictEqual((await view()).empty, ['没有账号。']);

    assert.deepStrictEqual(errs, [], `页面没有报错 ${errs}`);
    fs.writeSync(2, 'check-search-ui OK\n');
    app.exit(0);
  } catch (e) {
    fs.writeSync(2, `check-search-ui FAIL: ${e.stack || e}\n`);
    app.exit(1);
  }
});
