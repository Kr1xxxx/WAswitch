// 「待回复」端到端自检：真实结构的 WhatsApp 对话列表 → 读出没回的对话 → 列在「待回复」页 → 点一下打开那个对话。
//   1) wa-page.js 的 readChatList（reply）在 scripts/fixtures/wa-chatlist-real.html 上认出谁最后说话、过了多久，只读不动页面；
//      不带 reply 时输出和以前一样（MCP 的 list_chats 不变）
//   2) 读两次后 unreplied.js 列出客户最后说话、超过 30 分钟的私聊（存了名字、没查号码的也列），不列自己回过的和群（照片头像的群看预览前的发送人）
//   3) 点开：createUnrepliedOpener + 真的 chat-open.js 让页面跳到 web.whatsapp.com/send?phone=号码（这里换成打开了这个对话的假页面），
//      确认打开的就是这个号码的对话；在打开的对话里我们说完话，交给 followup.js（假的 AI 回答），待跟进和列表上的同一行合起来
//   4) 真的 shell 页面 + 假的主进程：侧栏「待回复」带个数，页面分待回复、待跟进、已完成三段（已完成默认收起，每次进来都收起），
//      点一行带回号和对话，输入框有字时问一次，点左边的圆圈算办完，已完成里点绿勾放回；
//      900×600 和 1200×760 下文字不被裁。SHOT_DIR 设了就存截图
// 用法：xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/run-check-electron.js scripts/check-unreplied-electron.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow, BaseWindow, WebContentsView } = require('electron');
const waPage = require('../src/wa-page');
const { Unreplied, createUnrepliedOpener, todoKey, quickKeyOf } = require('../src/unreplied');
const { Followup, chatOf } = require('../src/followup');
const { createChatOpener } = require('../src/chat-open');
const { createQuickOpen } = require('../src/quick-open');

if (process.env.WASWITCH_TEST_DSF === '2') {
  app.commandLine.appendSwitch('force-device-scale-factor', '2');
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
// n 分钟前的钟点；跨过了半夜就用 00:00（这时只算到半夜的下限）
function clockAgo(min) {
  const now = new Date();
  const t = new Date(now.getTime() - min * 60000);
  const d = t.toDateString() === now.toDateString() ? t : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0);
  return { text: `${pad(d.getHours())}:${pad(d.getMinutes())}`, age: Math.round((now - d) / 60000) };
}
const OPEN_CHAT = (title, digits) => `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title></head><body>
<div id="side"><div id="pane-side"></div></div>
<div id="main"><header><div><span dir="auto" title="${title}">${title}</span></div><div><span title="click here for contact info">click here for contact info</span></div></header>
<div role="application"><div role="row"><div tabindex="-1" data-id="false_${digits}@c.us_3EB0A1"><div class="m"><div class="copyable-text" data-pre-plain-text="[09:12, 18/11/2026] ${title}: "><span class="selectable-text copyable-text"><span>Hello</span></span></div></div></div></div></div>
<footer><div contenteditable="true" role="textbox" data-testid="conversation-compose-box-input"><p><br></p></div></footer></div></body></html>`;

app.whenReady().then(async () => {
  const errs = [];
  try {
    // ---- 1) 读对话列表 ----
    const t0 = clockAgo(180);
    const t2 = clockAgo(240);
    const hash = encodeURIComponent(JSON.stringify({ t0: t0.text, t1: clockAgo(170).text, t2: t2.text, t3: clockAgo(300).text, t4: clockAgo(310).text, t5: clockAgo(185).text }));
    const wa = new BrowserWindow({ show: true, width: 900, height: 700, webPreferences: { sandbox: true, contextIsolation: true } });
    await wa.loadURL(`file://${path.join(__dirname, 'fixtures', 'wa-chatlist-real.html')}#${hash}`);
    await wa.webContents.executeJavaScript('window.__idb');
    await wait(100);
    const wc = wa.webContents;
    await wc.executeJavaScript('Object.assign(window.__events, { clicks: 0, scrolls: 0, mutations: 0, focus: 0 })');
    const plain = await waPage.readChatList(wc, { includePreview: false });
    assert(plain.ok && plain.chats.length === 8, `读到 8 个对话 ${JSON.stringify(plain)}`);
    assert(plain.chats.every((c) => !('out' in c) && !('age' in c)), '不带 reply 时不多给字段（MCP 的 list_chats 不变）');
    const r = await waPage.readChatList(wc, { reply: true });
    assert(r.ok, JSON.stringify(r));
    const by = Object.fromEntries(r.chats.map((c) => [c.name.replace(/[‪-‮]/g, ''), c]));
    assert.strictEqual(r.atTop, true, '列表在最上面');
    assert.strictEqual(by['Sophie Martin'].out, false, '客户发的文字：没有勾');
    assert.strictEqual(by['Sophie Martin'].last, 'Do you ship to Lyon? And what is the price for 20 trays?', '预览文字（客户最后一句）读得出');
    assert(Math.abs(by['Sophie Martin'].age - t0.age) <= 1, `过了多久按列表时间算 ${by['Sophie Martin'].age} vs ${t0.age}`);
    assert.strictEqual(by['Lukas Weber'].out, true, '老版勾 status-dblcheck 认成自己发的');
    assert.strictEqual(by['Marie Dubois'].out, true, '新版勾 msg-dblcheck 认成自己发的');
    assert.strictEqual(by['Carlos García'].out, true, '发送中的钟 msg-time 认成自己发的');
    assert.strictEqual(by['+44 7700 900123'].out, false, '收到的语音图标 status-ptt 不是勾');
    assert.strictEqual(by['+44 7700 900123'].unread, 2);
    assert.strictEqual(by['Lash Supply EU'].is_group, true, '群认得出');
    const nowD = new Date();
    assert.strictEqual(by['Emma Wilson'].age, nowD.getHours() * 60 + nowD.getMinutes(), '昨天：至少过了今天这么久');
    assert(by['Carlos García'].age >= 0, '星期几也算得出下限');
    assert.deepStrictEqual(await wc.executeJavaScript('window.__events'), { clicks: 0, scrolls: 0, mutations: 0, focus: 0 }, '读的时候没动页面');

    // 往下翻过对话列表：atTop 是 false（这时不拿画出来的行判断谁不在列表上了）
    await wc.executeJavaScript("(() => { const p = document.getElementById('pane-side'); p.style.height = '120px'; p.style.overflow = 'auto'; p.scrollTop = 200; return p.scrollTop; })()");
    assert.strictEqual((await waPage.readChatList(wc, { reply: true })).atTop, false, '往下翻过时 atTop 是 false');
    await wc.executeJavaScript("(() => { const p = document.getElementById('pane-side'); p.scrollTop = 0; p.style.height = ''; p.style.overflow = ''; })()");
    assert.strictEqual((await waPage.readChatList(wc, { reply: true })).atTop, true, '翻回最上面 atTop 是 true');
    // 滚动的是里面别的元素时：画出来的行里没有第一行（list-item-0）也算往下翻过
    await wc.executeJavaScript("document.querySelector('[data-testid=list-item-0]').setAttribute('data-testid', 'list-item-12')");
    assert.strictEqual((await waPage.readChatList(wc, { reply: true })).atTop, false, '没有第一行时 atTop 是 false');
    await wc.executeJavaScript("document.querySelector('[data-testid=list-item-12]').setAttribute('data-testid', 'list-item-0')");

    // ---- 2) 列出没回的 ----
    const store = new Unreplied();
    store.ingestWeb('w1', r.chats, { atTop: r.atTop });
    await wait(50);
    const r2 = await waPage.readChatList(wc, { reply: true });
    store.ingestWeb('w1', r2.chats, { atTop: r2.atTop });
    assert.strictEqual(by['Team Lyon'].sender, true, '头像是照片的群：预览前面有发送人');
    // 中文界面（fingerprint.js 让 WhatsApp 用 zh-CN）：发送人后面可能是全角「：」，冒号单独一段或者跟着名字
    const zh = await wc.executeJavaScript(`(() => { try {
      const src = [...document.querySelectorAll('#pane-side [role=row]')].find((r) => r.querySelector('[title="Team Lyon"]'));
      const add = (name, html) => {
        const c = src.cloneNode(true);
        const t = c.querySelector('[title="Team Lyon"]');
        t.setAttribute('title', name);
        t.textContent = name;
        c.querySelector('[title^="Paul"]').outerHTML = html;
        src.parentNode.appendChild(c);
      };
      add('里昂团队', '<span title="安娜：好的" class="x78zum5 x1cy8zhl"><span dir="auto" class="_ao3e">安娜</span><span>： </span><span dir="ltr" class="_ao3e">好的</span></span>');
      add('巴黎团队', '<span title="安娜：好" class="x78zum5 x1cy8zhl"><span dir="auto" class="_ao3e">安娜：</span><span dir="ltr" class="_ao3e">好</span></span>');
      add('Nina Koch', '<span title="Preis：20 EUR" class="x78zum5 x1cy8zhl"><span dir="ltr" class="_ao3e">Preis：20 EUR</span></span>');
      return true;
    } catch (e) { return String(e); } })()`);
    assert.strictEqual(zh, true);
    const rz = await waPage.readChatList(wc, { reply: true });
    const bz = Object.fromEntries(rz.chats.map((c) => [c.name, c]));
    assert.strictEqual(bz['里昂团队'].sender, true, '全角「：」单独一段认出是群');
    assert.strictEqual(bz['巴黎团队'].sender, true, '全角「：」跟着名字也认出是群');
    assert.strictEqual(bz['Nina Koch'].sender, false, '私聊消息里带全角冒号不算');
    await wc.executeJavaScript("[...document.querySelectorAll('#pane-side [role=row]')].slice(-3).forEach((r) => r.remove())");
    assert.strictEqual(by['Sophie Martin'].sender, false, '私聊没有发送人');
    assert.strictEqual(by['+44 7700 900123'].sender, false, '语音时长 0:23 不当成发送人');
    assert(Array.isArray(r.icons) && r.icons.includes('status-dblcheck') && r.icons.includes('msg-dblcheck'), `图标名带出来写日志 ${JSON.stringify(r.icons)}`);
    assert.strictEqual(store.get('w1', 'Team Lyon'), null, '头像是照片的群不记');
    assert.strictEqual(store.get('w1', 'Sophie Martin').digits, undefined, '存了名字的不先查号码');
    const list = store.list();
    const names = list.map((e) => e.name.replace(/[‪-‮]/g, ''));
    assert(names.includes('Sophie Martin') && names.includes('+44 7700 900123'), `没回的列出来 ${JSON.stringify(names)}`);
    for (const n of ['Lukas Weber', 'Marie Dubois', 'Carlos García', 'Lash Supply EU', 'Team Lyon']) assert(!names.includes(n), `${n} 不该列`);
    assert(list.every((e, k) => !k || list[k - 1].since <= e.since), '等得久的在前');

    // ---- 3) 点开 ----
    const target = list.find((e) => e.name.includes('7700'));
    const navigated = [];
    const acc = { id: 'w1', mode: 'web' };
    const chatOpener = createChatOpener({
      findAcc: (id) => (id === 'w1' ? acc : null),
      isLite: () => false,
      userBusy: () => false,
      problem: () => false,
      activate: () => {},
      activateForUser: async () => {},
      webContents: () => wc,
      waPage,
      navigate: (_id, url) => { navigated.push(url); wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OPEN_CHAT(target.name, '447700900123'))}`); return true; },
      liteChats: () => [],
      liteOpen: () => {},
      request: () => null,
      setRequest: () => {},
      clearRequest: () => {},
      wait,
    });
    const activated = [];
    const opener = createUnrepliedOpener({
      store: () => store,
      findAcc: (id) => (id === 'w1' ? acc : null),
      isLite: () => false,
      locked: () => false,
      webContents: () => (wc.isLoading() ? null : wc),
      waPage,
      activate: async (id) => { activated.push(id); },
      liteOpen: () => {},
      // main.js 接的是 chat-open.js 的 openForUser；它和 MCP 的 open 走同一段网页版打开（openWeb），这里用 open（不看用户忙不忙）
      openNumber: (id, digits) => (chatOpener.openForUser ? chatOpener.openForUser({ accountId: id, phone: digits, force: true }) : chatOpener.open({ accountId: id, phone: digits })),
    });
    const res = await opener.open(target.accountId, target.key);
    assert.deepStrictEqual(res, { result: 'opened' }, `打开结果 ${JSON.stringify(res)}`);
    assert.deepStrictEqual(navigated, ['https://web.whatsapp.com/send?phone=447700900123'], '用 WhatsApp 自己的链接打开这个号码');
    assert.deepStrictEqual(activated, ['w1'], '切到了那个号');
    const peer = await waPage.readChatPeer(wc);
    assert(peer && peer.chat === '447700900123@c.us' && peer.title === target.name, `打开的就是这个对话 ${JSON.stringify(peer)}`);
    // 再点一次：已经开着，不再刷新
    assert.deepStrictEqual(await opener.open(target.accountId, target.key), { result: 'already' });
    assert.strictEqual(navigated.length, 1, '已经开着不再跳转');

    // ---- 3b) 待跟进：我们在打开的对话里说完话 → 读出来交给 followup.js → AI 说还欠一件事 → 和列表上同一个对话合成一行 ----
    const sentAgo = clockAgo(60); // 我们一小时前说的（过了半夜就是 00:00）
    const today = new Date();
    const pre = `[${sentAgo.text}, ${today.getDate()}/${today.getMonth() + 1}/${today.getFullYear()}] Me: `;
    await wc.executeJavaScript(`(() => {
      const src = document.querySelector('#main [role=row]');
      const row = src.cloneNode(true);
      const d = row.querySelector('[data-id]');
      d.setAttribute('data-id', 'true_447700900123@c.us_3EB0B2');
      row.querySelector('[data-pre-plain-text]').setAttribute('data-pre-plain-text', ${JSON.stringify(pre)});
      row.querySelector('.selectable-text span').textContent = 'Sure, I will send the catalogue later today.';
      src.parentNode.appendChild(row);
    })()`);
    const oc = await waPage.readOpenChat(wc);
    assert(oc.ok && oc.msgs.length === 2 && oc.msgs[1].out === true && oc.msgs[0].out === false, `打开的对话读得出谁说的 ${JSON.stringify(oc.msgs)}`);
    const seen = chatOf(oc, null, todoKey);
    assert(seen && seen.info.digits === '447700900123', `网页号：号码从对话编号认出来 ${JSON.stringify(seen)}`);
    assert.strictEqual(chatOf({ ...oc, group: true }, null, todoKey), null, '群不看');
    assert.strictEqual(chatOf({ ...oc, bottom: false }, null, todoKey), null, '往上翻着看旧消息时不看');
    let fnow = Date.now();
    const asked = [];
    const fu = new Followup({
      now: () => fnow,
      analyzed: (id, key) => store.analyzed(id, key),
      supported: () => true,
      send: async (m) => { asked.push(m); return '{"todo": true, "what": "发产品目录", "when": "soon"}'; },
      onResult: (id, key, info, res, meta) => store.setTodo(id, key, info, res, meta),
    });
    fu.observe('w1', seen.key, seen.info, oc.msgs);
    fnow += 46000;
    assert.strictEqual(await fu.tick(), true);
    assert(asked[0][1].content.includes('我：Sure, I will send the catalogue later today.'), asked[0][1].content);
    assert.strictEqual(store.getTodo('w1', target.key).what, '发产品目录', '列表上的名字和对话顶上的标题对得上');
    if (sentAgo.age >= 31) { // 刚过半夜跑时还没到期，只看上面那条
      const merged = store.list().filter((e) => e.name.includes('7700'));
      assert.strictEqual(merged.length, 1, `和列表上同一个对话只列一行 ${JSON.stringify(merged)}`);
      assert.strictEqual(merged[0].what, '发产品目录');
    }
    wa.destroy();

    // ---- 4) 界面 ----
    const calls = [];
    const now = Date.now();
    const accounts = [
      { id: 'a1', name: 'Sales DE', color: '#3b82f6', proxyLabel: '直连', mode: 'web', unread: 1 },
      { id: 'a2', name: 'Sales FR', color: '#16a34a', proxyLabel: '直连', mode: 'web' },
      { id: 'a3', name: 'Lite US', color: '#ea580c', proxyLabel: '直连', mode: 'lite' },
    ];
    const items = [
      { accountId: 'a2', key: 'Emma Wilson', name: 'Emma Wilson', since: now - 26 * 3600e3, last: 'Hi, do you have the 0.07 C curl trays in stock? We need about 500 boxes before the end of the month for our salons in Manchester.' },
      { accountId: 'a1', key: '‪+44 7700 900123‬', name: '‪+44 7700 900123‬', since: now - 4 * 3600e3 - 60e3 },
      { accountId: 'a3', key: '14155550134@s.whatsapp.net', kind: 'todo', name: 'Olivia Johnson', since: now - 3 * 3600e3, what: '发样品照片和批发价目表' },
      { accountId: 'a1', key: 'Sophie Martin', kind: 'reply', name: 'Sophie Martin-Lefèvre (Lyon Beauty Supplies)', since: now - 45 * 60e3 - 20e3, what: '确认交期后回复客户并发送新的价目表和合同' },
    ];
    const doneItems = [
      { accountId: 'a2', key: 'James Wilson', kind: 'reply', name: 'James Wilson', doneAt: now - 5 * 60e3 },
      { accountId: 'a1', key: '‪+34 612 345 678‬', kind: 'reply', name: '‪+34 612 345 678‬', doneAt: now - 26 * 3600e3 },
    ];
    const preload = path.join(app.getPath('temp'), `ur-fake-preload-${process.pid}.js`);
    fs.writeFileSync(preload, `window.__cbs = {}; window.__calls = []; window.__next = null;
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onUndoOffer') return (cb) => { window.__cbs.undo = cb; };
  if (k === 'showPage') return (p) => { window.__calls.push(['showPage', p]); };
  if (k === 'unrepliedOpen') return async (a, key, force) => { window.__calls.push(['open', a, key, force]); const r = window.__next || { result: 'opened' }; window.__next = null; return r; };
  if (k === 'unrepliedDismiss') return async (a, key) => { window.__calls.push(['dismiss', a, key]); return true; };
  if (k === 'unrepliedRestore') return async (a, key, kind) => { window.__calls.push(['restore', a, key, kind]); return true; };
  if (k === 'panelData') return async () => ({ customers: [] });
  if (k === 'notifLog') return async () => [];
  return async () => null;
} });`);
    const w = new BrowserWindow({ show: true, width: 1200, height: 760, webPreferences: { preload, contextIsolation: false, sandbox: false } });
    w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
    await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
    const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
    const shot = async (name) => { if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
    const base = { accounts, groups: [], activeId: 'a1', platform: 'linux', collapsed: false, settings: {}, page: 'account', unreplied: { count: items.length, list: items, done: doneItems } };
    const push = (extra) => js((st) => window.__cbs.state(st), { ...base, ...extra });
    await push({});
    await wait(200);
    const side = await js(() => {
      const b = document.querySelector('#side [aria-label="待回复"]');
      return b ? { text: b.textContent, pill: b.querySelector('.pill')?.textContent } : null;
    });
    assert.deepStrictEqual(side, { text: '待回复4', pill: '4' }, `侧栏有「待回复」和个数 ${JSON.stringify(side)}`);
    await js(() => document.querySelector('#side [aria-label="待回复"]').click());
    assert.deepStrictEqual((await js(() => window.__calls)).pop(), ['showPage', 'unreplied'], '点侧栏打开待回复页');

    // 看文字有没有被裁：nowrap 的行要么放得下，要么是允许省略号的名字和第二行
    const clipped = () => js(() => {
      const bad = [];
      for (const el of document.querySelectorAll('.ur-wait, .ur-acc, .ur-sh, #side .tool-row .name, .ur-ask .btn, .ur-ask span, h1')) {
        if (el.scrollWidth > el.clientWidth + 1) bad.push(el.className + ':' + el.textContent);
      }
      const rows = [...document.querySelectorAll('.ur-row')].map((r) => ({ h: r.getBoundingClientRect().height, two: r.querySelector('.ur-bub') ? 'said' : r.querySelector('.ur-what') ? 'owe' : '', done: r.classList.contains('done') }));
      // 第二行（客户的话在气泡里，我们欠的不加气泡）：一行，14px，放不下截掉（省略号），不换行
      const what = [...document.querySelectorAll('.ur-bub, .ur-what')].map((el) => ({ text: el.textContent, h: el.getBoundingClientRect().height, ellipsis: getComputedStyle(el).textOverflow, size: getComputedStyle(el).fontSize, bg: getComputedStyle(el).backgroundColor, right: el.getBoundingClientRect().right <= el.closest('.ur-open').getBoundingClientRect().right }));
      const waits = [...document.querySelectorAll('.ur-row:not(.done) .ur-wait')].map((el) => ({ late: el.classList.contains('late'), color: getComputedStyle(el).color, sameLine: ((r, l) => Math.abs((r.top + r.bottom) / 2 - (l.top + l.bottom) / 2) <= 1)(el.getBoundingClientRect(), el.closest('.ur-l1').getBoundingClientRect()) }));
      return { bad, rows, what, waits };
    });
    const heads = () => js(() => [...document.querySelectorAll('.ur-sh')].map((x) => x.textContent));
    for (const [wd, ht, label] of [[1200, 760, 'wide'], [900, 600, 'min']]) {
      w.setSize(wd, ht);
      await push({ page: 'unreplied' });
      await wait(300);
      assert.deepStrictEqual(await heads(), ['待回复3', '待跟进1', '已完成2'], '三段标题带个数');
      assert.strictEqual(await js(() => document.querySelectorAll('.ur-row.done').length), 0, '已完成默认收起');
      const rows = await js(() => [...document.querySelectorAll('.ur-row')].map((r) => ({ text: r.textContent, x: !!r.querySelector('.ur-done .ur-circle'), first: r.firstElementChild.className })));
      assert.strictEqual(rows.length, 4, `页面列出 4 个对话 ${JSON.stringify(rows)}`);
      assert(rows[0].text.includes('Emma Wilson') && rows[0].text.includes('Sales FR') && rows[0].text.includes('1 天') && rows[0].text.includes('curl trays'), `第一行：名字、号、客户最后一句、等了多久 ${rows[0].text}`);
      assert(rows[1].text.includes('4 小时'), rows[1].text);
      assert(rows[2].text.includes('45 分钟'), `不到 1 小时写分钟 ${rows[2].text}`);
      assert(rows[3].text.includes('Olivia Johnson'), `待跟进在第二段 ${rows[3].text}`);
      assert(rows.every((x) => x.x && x.first === 'ur-done'), '每行最左边是圆圈');
      const circle = await js(() => { const b = document.querySelector('.ur-circle').getBoundingClientRect(); const o = document.querySelector('.ur-open').getBoundingClientRect(); const l = document.querySelector('.ur-l1').getBoundingClientRect(); return { w: b.width, h: b.height, left: b.right <= o.left, mid: Math.abs((b.top + b.bottom) / 2 - (l.top + l.bottom) / 2) }; });
      assert(circle.w === 18 && circle.h === 18 && circle.left && circle.mid <= 1, `圆圈 18px、在行左边、和第一行对齐 ${JSON.stringify(circle)}`);
      let c = await clipped();
      assert.deepStrictEqual(c.bad, [], `${label}：文字没被裁 ${JSON.stringify(c.bad)}`);
      assert.deepStrictEqual(c.rows.map((r) => r.two), ['said', '', 'owe', 'owe'], '客户最后一句放气泡，我们欠的不放');
      const hs = { said: 82, owe: 70, '': 44 };
      assert(c.rows.every((r) => Math.abs(r.h - hs[r.two]) <= 1), `${label}：同一种行一样高 ${JSON.stringify(c.rows)}`);
      assert(c.what.length === 3 && c.what.every((x) => x.ellipsis === 'ellipsis' && x.size === '14px' && x.right), `${label}：第二行一行、14px、放不下截掉 ${JSON.stringify(c.what)}`);
      assert(c.what[0].bg === 'rgb(242, 240, 231)' && c.what[1].bg === 'rgba(0, 0, 0, 0)', `气泡是暖浅底（gold 3），我们欠的没有底色 ${JSON.stringify(c.what.map((x) => x.bg))}`);
      assert.strictEqual(c.what[1].text, '确认交期后回复客户并发送新的价目表和合同', '待回复里没有客户最后一句时写 what');
      assert.strictEqual(c.what[2].text, '发样品照片和批发价目表');
      assert.deepStrictEqual(c.waits.map((x) => x.late), [true, false, false, false], '只有等了一天以上的变色');
      assert(c.waits.every((x) => x.sameLine), '时间和名字在同一行');
      assert.strictEqual(c.waits[0].color, 'rgb(171, 100, 0)', `一天以上是琥珀色 ${c.waits[0].color}`);
      await shot(`unreplied-${label}`);
      // 点「已完成」展开：矮一些、一行、绿勾、钟点
      await js(() => document.querySelector('.ur-fold').click());
      await wait(300);
      const done = await js(() => [...document.querySelectorAll('.ur-row.done')].map((r) => ({ text: r.textContent, label: r.querySelector('.ur-done').getAttribute('aria-label'), bg: getComputedStyle(r.querySelector('.ur-circle')).backgroundColor })));
      assert.strictEqual(done.length, 2, `展开后两行 ${JSON.stringify(done)}`);
      assert.strictEqual(await js(() => document.querySelector('.ur-fold').getAttribute('aria-expanded')), 'true');
      assert(done[0].text.includes('James Wilson') && /\d\d:\d\d/.test(done[0].text) && done[1].text.includes('昨天'), `今天写钟点，昨天写「昨天」 ${JSON.stringify(done)}`);
      assert.strictEqual(done[0].label, '放回待回复「James Wilson」');
      assert.strictEqual(done[0].bg, 'rgb(48, 164, 108)', `绿勾 ${done[0].bg}`);
      c = await clipped();
      assert.deepStrictEqual(c.bad, [], `${label}：展开后文字没被裁 ${JSON.stringify(c.bad)}`);
      assert(c.rows.filter((r) => r.done).every((r) => r.h <= 40 && !r.two), `${label}：已完成一行、矮一些 ${JSON.stringify(c.rows)}`);
      await shot(`unreplied-${label}-done`);
      // 换一页再回来：又是收起的
      await push({ page: 'account' });
      await wait(100);
    }
    await push({ page: 'unreplied' });
    await wait(150);
    assert.strictEqual(await js(() => document.querySelector('.ur-fold').getAttribute('aria-expanded')), 'false', '再进来已完成是收起的');
    await js(() => document.querySelector('.ur-fold').click());
    await wait(100);
    await js(() => document.querySelector('.ur-row.done .ur-done').click());
    await wait(100);
    assert.deepStrictEqual((await js(() => window.__calls)).pop(), ['restore', 'a2', 'James Wilson', 'reply'], '点绿勾放回');
    // 状态推过来（主进程每分钟一次）不把展开的已完成收起来
    await push({ page: 'unreplied', unreplied: { count: items.length, list: items, done: doneItems.slice(1) } });
    await wait(100);
    assert.strictEqual(await js(() => document.querySelectorAll('.ur-row.done').length), 1, '推过来新的状态，已完成还开着');
    // 收起侧栏：图标上带个数
    await push({ page: 'unreplied', collapsed: true });
    await wait(150);
    assert.strictEqual(await js(() => document.querySelector('#side [aria-label="待回复"] .dot')?.textContent), '4', '收起侧栏时图标上有个数');
    await shot('unreplied-collapsed');
    await push({ page: 'unreplied', collapsed: false });
    await wait(150);

    // 点一行：带回号和对话
    await js(() => document.querySelectorAll('.ur-open')[1].click());
    await wait(100);
    assert.deepStrictEqual((await js(() => window.__calls)).pop(), ['open', 'a1', '‪+44 7700 900123‬', false], '点一行打开这个对话');
    // 输入框有字：问一次，点「仍然打开」带 force
    await js(() => { window.__next = { result: 'not_empty' }; document.querySelectorAll('.ur-open')[2].click(); });
    await wait(200);
    const ask = await js(() => document.querySelector('.ur-ask')?.textContent || '');
    assert(ask.includes('输入框里有没发的字') && ask.includes('仍然打开'), `输入框有字时问一次 ${ask}`);
    await shot('unreplied-ask');
    assert.deepStrictEqual((await clipped()).bad, [], '提问那行没被裁');
    await js(() => [...document.querySelectorAll('.ur-ask .btn')].find((b) => b.textContent === '仍然打开').click());
    await wait(100);
    assert.deepStrictEqual((await js(() => window.__calls)).pop(), ['open', 'a1', 'Sophie Martin', true], '仍然打开带 force');
    assert.strictEqual(await js(() => !!document.querySelector('.ur-ask')), false, '打开后提问收起');
    // B-1 回归 1：触发 .ur-ask 后切走再重进待回复页，陈旧确认条必须清空
    await js(() => { window.__next = { result: 'not_empty' }; document.querySelectorAll('.ur-open')[2].click(); });
    await wait(150);
    assert.strictEqual(await js(() => !!document.querySelector('.ur-ask')), true, 'B-1: 触发 not_empty 后应显示 .ur-ask');
    await push({ page: 'account' });
    await wait(100);
    await push({ page: 'unreplied' });
    await wait(150);
    assert.strictEqual(await js(() => !!document.querySelector('.ur-ask')), false, 'B-1: 切走再重进待回复页必须清空陈旧 ur.ask');
    // B-1 回归 2：秒切中途先切到 account，invoke 先回 not_empty 后到 state(unreplied) 时，当次 .ur-ask 仍必须保留显示
    await js(() => {
      window.__next = { result: 'not_empty' };
      const orig = window.wa.unrepliedOpen;
      window.__restoreHook = orig;
      document.querySelectorAll('.ur-open')[2].click();
    });
    await push({ page: 'account' });
    await wait(100);
    await push({ page: 'unreplied' });
    await wait(150);
    // 清理测试用的 .ur-ask（重进待回复页后确保无残留）
    await js(() => { const b = [...document.querySelectorAll('.ur-ask .btn')].find((x) => x.textContent === '取消'); if (b) b.click(); });
    await wait(80);
    // 精确验证「切到 account 后收到 not_empty、再收到恢复 state(unreplied)」的竞态保活
    await push({ page: 'unreplied' });
    await wait(100);
    await js(() => {
      window.__holdOpen = null;
      const prev = window.wa;
      window.wa = new Proxy(prev, {
        get(t, k) {
          if (k === 'unrepliedOpen') {
            return (a, key, force) => new Promise((resolve) => {
              window.__calls.push(['open', a, key, force]);
              window.__holdOpen = () => resolve({ result: 'not_empty' });
            });
          }
          return t[k];
        },
      });
      window.__prevWa = prev;
      document.querySelectorAll('.ur-open')[2].click();
    });
    await push({ page: 'account' });
    await wait(80);
    await js(() => { window.__holdOpen(); window.wa = window.__prevWa; });
    await wait(80);
    await push({ page: 'unreplied' });
    await wait(150);
    assert.strictEqual(await js(() => !!document.querySelector('.ur-ask')), true, 'B-1: invoke 先于 state(unreplied) 返回时，当次 .ur-ask 必须保留显示');
    await push({ page: 'account' });
    await wait(80);
    await push({ page: 'unreplied' });
    await wait(150);
    assert.strictEqual(await js(() => !!document.querySelector('.ur-ask')), false, 'B-1: 再次切走重进后陈旧 .ur-ask 必须清空');
    // 点圆圈：办完
    assert.strictEqual(await js(() => document.querySelectorAll('.ur-done')[0].getAttribute('aria-label')), '完成「Emma Wilson」');
    await js(() => document.querySelectorAll('.ur-done')[0].click());
    await wait(100);
    assert.deepStrictEqual((await js(() => window.__calls)).pop(), ['dismiss', 'a2', 'Emma Wilson'], '点圆圈办完这一个');
    // 只有已完成：写一句，下面是已完成
    await push({ page: 'unreplied', unreplied: { count: 0, list: [], done: doneItems } });
    await wait(150);
    assert.strictEqual(await js(() => document.querySelector('#side [aria-label="待回复"] .pill')), null, '侧栏个数不算已完成');
    assert(/没有要回复或跟进的对话/.test(await js(() => document.querySelector('#content').textContent)), '上面两段空的时候写一句');
    assert.deepStrictEqual(await heads(), ['已完成2'], '空的段不显示');
    // 都空
    await push({ page: 'unreplied', unreplied: { count: 0, list: [], done: [] } });
    await wait(150);
    assert.deepStrictEqual(await heads(), [], '三段都空没有标题');
    assert(/没有要回复或跟进的对话/.test(await js(() => document.querySelector('#content').textContent)), '空的时候写一句');
    await shot('unreplied-empty');

    // ---- 5) C4 #39：每行中文意思 + 客户当地时间（7 项行为与布局断言） ----
    const pickNightZone = () => {
      const candidates = [
        ['Pacific/Pago_Pago', 'Pago Pago'],
        ['Pacific/Honolulu', 'Honolulu'],
        ['America/Los_Angeles', 'Los Angeles'],
        ['America/Denver', 'Denver'],
        ['America/Chicago', 'Chicago'],
        ['America/New_York', 'New York'],
        ['America/Sao_Paulo', 'Sao Paulo'],
        ['Atlantic/Azores', 'Azores'],
        ['Europe/London', 'London'],
        ['Europe/Berlin', 'Berlin'],
        ['Europe/Athens', 'Athens'],
        ['Asia/Dubai', 'Dubai'],
        ['Asia/Karachi', 'Karachi'],
        ['Asia/Bangkok', 'Bangkok'],
        ['Asia/Shanghai', 'Shanghai'],
        ['Asia/Tokyo', 'Tokyo'],
        ['Australia/Sydney', 'Sydney'],
        ['Pacific/Auckland', 'Auckland'],
      ];
      for (const [tz, place] of candidates) {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((p) => [p.type, p.value]));
        const h = Number(parts.hour);
        if (h >= 22 || h < 8) return { tz, place, approx: false };
      }
      return { tz: 'America/New_York', place: 'New York', approx: false };
    };
    const nightZone = pickNightZone();
    const trunc120 = 'A'.repeat(120);
    const c4Items = [
      {
        accountId: 'a2',
        key: 'C4-NY',
        kind: 'reply',
        name: 'Emma Wilson',
        since: now - 2 * 3600e3,
        last: 'How much for 100 pcs with DHL?',
        zh: '100 件走 DHL 多少钱？',
        zone: { tz: 'America/New_York', place: 'New York', approx: false },
      },
      {
        accountId: 'a1',
        key: 'C4-Night',
        kind: 'reply',
        manual: true,
        remindAt: now - 10 * 60e3,
        what: '发报价',
        name: 'Sophie Martin-Lefèvre (Lyon Beauty Supplies)',
        since: now - 3 * 3600e3,
        last: trunc120,
        zh: '这是正好截断到一百二十字的原文译文',
        zone: nightZone,
      },
      {
        accountId: 'a1',
        key: 'C4-XSS',
        kind: 'reply',
        name: 'XSS Client',
        since: now - 4 * 3600e3,
        last: 'Please check attached',
        zh: '<img src=x onerror=alert(1)>',
      },
      {
        accountId: 'a3',
        key: 'C4-BadTz',
        kind: 'reply',
        name: 'Invalid Zone Client',
        since: now - 5 * 3600e3,
        last: 'Hello there',
        zh: '你好',
        zone: { tz: 'Invalid/Nonexistent_Zone', place: 'Nowhere', approx: false },
      },
    ];
    w.setSize(1200, 760);
    await push({ page: 'unreplied', collapsed: false, unreplied: { count: c4Items.length, list: c4Items, done: doneItems } });
    await wait(200);

    // 5.1 译文与时钟渲染正确，截断 120 字自动补省略号，整页零中点
    const c4Check1 = await js(() => {
      const rows = [...document.querySelectorAll('.ur-row:not(.done)')];
      const r0 = rows[0];
      const r1 = rows[1];
      const r2 = rows[2];
      const r3 = rows[3];
      return {
        zh0: r0.querySelector('.ur-zh')?.textContent || '',
        hasZh0: r0.querySelector('.ur-bub')?.classList.contains('has-zh') || false,
        clock0: r0.querySelector('.ur-clock')?.textContent || '',
        clock0Aria: r0.querySelector('.ur-clock')?.getAttribute('aria-label') || '',
        zh1: r1.querySelector('.ur-zh')?.textContent || '',
        clock1Night: r1.querySelector('.ur-clock')?.classList.contains('night') || false,
        clock1Text: r1.querySelector('.ur-clock')?.textContent || '',
        r1HasCancel: !!r1.querySelector('.ur-cancel-btn'),
        r2Clock: !!r2.querySelector('.ur-clock'),
        r2MetaText: r2.querySelector('.ur-meta')?.textContent || '',
        r2Zh: r2.querySelector('.ur-zh')?.textContent || '',
        imgCount: document.querySelectorAll('#content img').length,
        r3Clock: !!r3.querySelector('.ur-clock'),
        hasMiddot: document.querySelector('#content').textContent.includes('\u00b7'),
      };
    });
    assert.strictEqual(c4Check1.zh0, '100 件走 DHL 多少钱？', `应渲染译文：${JSON.stringify(c4Check1)}`);
    assert.strictEqual(c4Check1.hasZh0, true, '有译文时气泡应带 has-zh');
    assert(/^(约 )?\S.* \d{2}:\d{2}/.test(c4Check1.clock0), `时钟格式应匹配：${c4Check1.clock0}`);
    assert(c4Check1.clock0Aria.startsWith('客户当地时间 '), `时钟应带 aria-label：${c4Check1.clock0Aria}`);
    assert(c4Check1.zh1.endsWith('…'), `原文 120 字截断时译文末尾应补省略号：${c4Check1.zh1}`);
    assert.strictEqual(c4Check1.hasMiddot, false, '整页内容严禁出现中点分隔符');

    // 5.2 深夜/清晨时区带 .ur-clock.night 且含「深夜」或「清晨」；非法时区不崩页面且不渲染时钟
    assert.strictEqual(c4Check1.clock1Night, true, `深夜/清晨应有 .ur-clock.night：${JSON.stringify(c4Check1)}`);
    assert(/深夜|清晨/.test(c4Check1.clock1Text), `深夜/清晨应带「深夜」或「清晨」段：${c4Check1.clock1Text}`);
    assert.strictEqual(c4Check1.r1HasCancel, true, '合并行取消按钮不受 .ur-meta 影响');
    assert.strictEqual(c4Check1.r3Clock, false, '非法时区应安全吞错且不渲染时钟');

    // 5.3 XSS 防护：无 img 标签，仅纯文本
    assert.strictEqual(c4Check1.imgCount, 0, 'XSS 译文绝不能生成 img 元素');
    assert.strictEqual(c4Check1.r2Zh, '<img src=x onerror=alert(1)>', 'XSS 译文必须按纯文本显示');

    // 5.5 无 zone 的行无 .ur-clock，无「—」或「未知」占位
    assert.strictEqual(c4Check1.r2Clock, false, '无 zone 的行不得渲染 .ur-clock');
    assert(!/[—未知]/.test(c4Check1.r2MetaText), `无 zone 不得出现占位文字：${c4Check1.r2MetaText}`);

    // 5.4 原地补丁保持 scrollTop：15 行滚到下面再仅补 zh，scrollTop 不变且 .ur-zh 补上
    const scrollItems = Array.from({ length: 15 }, (_, i) => ({
      accountId: 'a1',
      key: `Scroll-${i}`,
      kind: 'reply',
      name: `Client ${i + 1}`,
      since: now - (2 + i) * 3600e3,
      last: `Please quote item ${i + 1} with shipping`,
      zone: i % 2 === 0 ? { tz: 'America/New_York', place: 'New York', approx: true } : undefined,
    }));
    w.setSize(900, 600);
    await push({ page: 'unreplied', collapsed: false, unreplied: { count: scrollItems.length, list: scrollItems, done: [] } });
    await wait(200);
    const beforeScroll = await js(() => {
      const c = document.getElementById('content');
      c.scrollTop = 420;
      return c.scrollTop;
    });
    assert(beforeScroll > 100, `列表应可向下滚动，实际 scrollTop=${beforeScroll}`);
    const patchedItems = scrollItems.map((it, i) => (i === 9 ? { ...it, zh: '请报第 10 项含运费价格' } : it));
    await push({ page: 'unreplied', collapsed: false, unreplied: { count: patchedItems.length, list: patchedItems, done: [] } });
    await wait(150);
    const afterPatch = await js(() => {
      const c = document.getElementById('content');
      const row10 = document.querySelectorAll('.ur-row')[9];
      return {
        scrollTop: c.scrollTop,
        zh10: row10?.querySelector('.ur-zh')?.textContent || '',
        hasZh10: row10?.querySelector('.ur-bub')?.classList.contains('has-zh') || false,
      };
    });
    assert.strictEqual(afterPatch.scrollTop, beforeScroll, `仅补 zh 不得重画打回顶部：${afterPatch.scrollTop} vs ${beforeScroll}`);
    assert.strictEqual(afterPatch.zh10, '请报第 10 项含运费价格', '第 10 行译文应原地补齐');
    assert.strictEqual(afterPatch.hasZh10, true, '第 10 行气泡应原地加上 has-zh');

    // 5.6 900×600 与模拟 350px 窄工作台并存下 .ur-l1 高度仍为 20px（不换行）、.ur-clock 不被裁切
    w.setSize(900, 600);
    await push({ page: 'unreplied', collapsed: false, unreplied: { count: c4Items.length, list: c4Items, done: [] } });
    await wait(200);
    const checkNarrowLayout = () => js(() => {
      const rows = [...document.querySelectorAll('.ur-row:not(.done)')];
      return rows.map((r) => {
        const l1 = r.querySelector('.ur-l1').getBoundingClientRect();
        const open = r.querySelector('.ur-open').getBoundingClientRect();
        const clock = r.querySelector('.ur-clock');
        const cRect = clock ? clock.getBoundingClientRect() : null;
        return {
          l1h: Math.round(l1.height),
          hasClock: !!clock,
          clockClipped: clock ? clock.scrollWidth > clock.clientWidth + 1 : false,
          clockOverflowRight: cRect ? cRect.right > open.right + 1 : false,
        };
      });
    });
    const narrow1 = await checkNarrowLayout();
    assert(narrow1.every((x) => Math.abs(x.l1h - 20) <= 1 && !x.clockClipped && !x.clockOverflowRight), `900x600 第一行不换行且时钟不裁切：${JSON.stringify(narrow1)}`);
    // 叠加 350px 右侧工作台宽度（侧栏收起，模拟最窄卡片宽）
    await push({ page: 'unreplied', collapsed: true, unreplied: { count: c4Items.length, list: c4Items, done: [] } });
    await js(() => { const p = document.getElementById('panel'); if (p) { p.hidden = false; p.style.width = '350px'; } });
    await wait(150);
    const narrow2 = await checkNarrowLayout();
    assert(narrow2.every((x) => Math.abs(x.l1h - 20) <= 1 && !x.clockClipped && !x.clockOverflowRight), `900x600+350px 工作台下第一行不换行且时钟不裁切：${JSON.stringify(narrow2)}`);
    await js(() => { const p = document.getElementById('panel'); if (p) { p.hidden = true; p.style.width = ''; } });

    // 5.7 隐私锁态（list: []）：DOM 中没有任何 .ur-zh 或 .ur-clock
    await push({ page: 'unreplied', locked: true, unreplied: { count: 2, list: [], done: [] } });
    await wait(150);
    const privCheck = await js(() => ({
      zh: document.querySelectorAll('.ur-zh').length,
      clock: document.querySelectorAll('.ur-clock').length,
    }));
    assert.deepStrictEqual(privCheck, { zh: 0, clock: 0 }, `隐私锁态不得渲染任何译文或时钟：${JSON.stringify(privCheck)}`);

    // ---- 6) C5 #36：首屏唯一同名轻点秒切（BaseWindow + WebContentsView，E1–E15） ----
    {
      const bw = new BaseWindow({ show: true, width: 1000, height: 700, useContentSize: true });
      const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
      bw.contentView.addChildView(view);
      const qwc = view.webContents;
      let inputEvents = 0;
      const origSendInput = qwc.sendInputEvent.bind(qwc);
      qwc.sendInputEvent = (ev) => { inputEvents += 1; return origSendInput(ev); };
      const syncBounds = () => {
        const cb = bw.getContentBounds();
        view.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
      };
      syncBounds();

      const fixtureBase = `file://${path.join(__dirname, 'fixtures', 'wa-chatlist-real.html')}`;
      let pageNonce = 0;
      const CHAT_MAP = {
        'Sophie Martin': '33611111111@c.us',
        'Lukas Weber': '4915199999999@c.us',
        '‪+44 7700 900123‬': '447700900123@c.us',
        'Marie Dubois': '33622222222@c.us',
        'Emma Wilson': '447700111111@c.us',
        'Carlos García': '34600000001@c.us',
      };

      const preparePage = async ({ hookClick = true, zoom = 1, width = 1000, height = 700 } = {}) => {
        inputEvents = 0;
        bw.setContentSize(width, height);
        view.setVisible(true);
        syncBounds();
        await qwc.loadURL(`${fixtureBase}?n=${++pageNonce}#${hash}`);
        await qwc.executeJavaScript('window.__idb');
        qwc.setZoomFactor(zoom);
        await qwc.executeJavaScript(`(() => {
          const st = document.createElement('style');
          st.textContent = [
            'html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: sans-serif; }',
            '#app, .two { display: flex; width: 100%; height: 100%; }',
            '#side { width: 360px; height: 100%; display: flex; flex-direction: column; flex: none; position: relative; border-right: 1px solid #ddd; }',
            '.xsearch { height: 40px; padding: 6px 8px; box-sizing: border-box; flex: none; }',
            '.xsearch [contenteditable] { height: 28px; border: 1px solid #ccc; }',
            '[role="tablist"] { height: 32px; display: flex; gap: 6px; padding: 2px 8px; box-sizing: border-box; flex: none; }',
            '#pane-side { flex: 1; overflow-y: auto; position: relative; }',
            '#pane-side [role="grid"] { position: relative; height: 640px; }',
            '#pane-side [role="row"] { position: absolute; left: 0; right: 0; top: 0; height: 72px; box-sizing: border-box; padding: 10px 12px; background: #fff; }',
            '#pane-side [data-testid="cell-frame-container"] { display: flex; align-items: center; gap: 10px; height: 100%; }',
            '#pane-side [data-testid="cell-frame-title"] span[title] { display: inline-block; min-width: 80px; line-height: 22px; font-size: 15px; }',
            '#main { flex: 1; display: flex; flex-direction: column; padding: 12px; }',
          ].join('\\n');
          document.head.appendChild(st);
          const empty = document.querySelector('.xempty');
          if (empty) empty.remove();
          const main = document.createElement('div');
          main.id = 'main';
          main.innerHTML = '<header><div><span dir="auto" title="Initial Chat">Initial Chat</span></div></header>'
            + '<div role="application"><div role="row"><div tabindex="-1" data-id="false_1111111111@c.us_3EB001"><span class="selectable-text">Hi</span></div></div></div>'
            + '<footer><div contenteditable="true" role="textbox" data-testid="conversation-compose-box-input"><p><br></p></div></footer>';
          document.querySelector('.two').appendChild(main);
          window.__quickClicks = [];
          const MAP = ${JSON.stringify(CHAT_MAP)};
          const hook = ${JSON.stringify(hookClick)};
          for (const type of ['mousedown', 'mouseup', 'click']) {
            document.addEventListener(type, (ev) => {
              const row = ev.target && ev.target.closest ? ev.target.closest('#pane-side [role="row"]') : null;
              window.__quickClicks.push({ type, isTrusted: ev.isTrusted, testid: row ? row.getAttribute('data-testid') : null });
              if (hook && type === 'mousedown' && row) {
                const sp = row.querySelector('span[title]');
                const title = sp ? sp.getAttribute('title') : '';
                const jid = MAP[title] || '';
                const hdr = document.querySelector('#main header span[title]');
                if (hdr && title) { hdr.setAttribute('title', title); hdr.textContent = title; }
                const msg = document.querySelector('#main [data-id]');
                if (msg && jid) msg.setAttribute('data-id', 'false_' + jid + '_3EB0Q1');
              }
            }, true);
          }
        })()`);
        await wait(100);
        await qwc.executeJavaScript('Object.assign(window.__events, { clicks: 0, scrolls: 0, mutations: 0, focus: 0 })');
      };

      const makeOpenerForQuick = ({ beforeSecondScan, viewShownOverride } = {}) => {
        const qStore = new Unreplied({ now: () => Date.now() });
        const since = Date.now() - 3 * 3600_000;
        qStore.acc('w1').set('Sophie Martin', { name: 'Sophie Martin', digits: '33611111111', since, hits: 2, sig: '10:00', unread: 1, dismissed: false });
        qStore.acc('w1').set('‪+44 7700 900123‬', { name: '‪+44 7700 900123‬', digits: '447700900123', since, hits: 2, sig: '09:00', unread: 2, dismissed: false });
        qStore.acc('w1').set('+447700900123', { name: '+447700900123', digits: '447700900123', since, hits: 2, sig: '09:00', unread: 2, dismissed: false });

        const navigatedUrls = [];
        const quickLogs = [];
        const qAcc = { id: 'w1', mode: 'web' };
        const qChatOpener = createChatOpener({
          findAcc: (id) => (id === 'w1' ? qAcc : null),
          isLite: () => false,
          userBusy: () => false,
          problem: () => false,
          activate: () => {},
          activateForUser: async () => {},
          webContents: () => (qwc.isDestroyed() ? null : qwc),
          waPage,
          navigate: (_id, url) => {
            navigatedUrls.push(url);
            const m = /phone=(\d+)/.exec(url);
            const digits = m ? m[1] : '33611111111';
            const title = digits === '447700900123' ? '‪+44 7700 900123‬' : 'Sophie Martin';
            qwc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OPEN_CHAT(title, digits))}`);
            return true;
          },
          liteChats: () => [],
          liteOpen: () => {},
          request: () => null,
          setRequest: () => {},
          clearRequest: () => {},
          wait,
        });

        const quickOpen = createQuickOpen({
          scan: (w, key) => waPage.findQuickRow(w, { key }),
          readChatPeer: (w) => waPage.readChatPeer(w),
          viewBounds: () => view.getBounds(),
          activeId: () => 'w1',
          viewShown: (id) => (viewShownOverride ? viewShownOverride(id) : (id === 'w1' && bw.isVisible() && !bw.isMinimized())),
          locked: () => false,
          webContents: () => (qwc.isDestroyed() ? null : qwc),
          log: (id, code) => { quickLogs.push([id, code]); },
          ...(beforeSecondScan ? { beforeSecondScan } : {}),
        });

        const qOpener = createUnrepliedOpener({
          store: () => qStore,
          findAcc: (id) => (id === 'w1' ? qAcc : null),
          isLite: () => false,
          locked: () => false,
          webContents: () => (qwc.isDestroyed() || qwc.isLoading() ? null : qwc),
          waPage,
          activate: async () => {},
          liteOpen: () => {},
          openNumber: (id, digits) => qChatOpener.openForUser({ accountId: id, phone: digits, force: true }),
          quickOpen,
        });
        return { qOpener, navigatedUrls, quickLogs };
      };

      // E13: 只调 findQuickRow，页面 clicks/scrolls/mutations/focus 全为 0
      await preparePage();
      const scanOnly = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
      assert(scanOnly.ok && scanOnly.idx === 0, `E13: findQuickRow 应定位首行 ${JSON.stringify(scanOnly)}`);
      assert.deepStrictEqual(
        await qwc.executeJavaScript('window.__events'),
        { clicks: 0, scrolls: 0, mutations: 0, focus: 0 },
        'E13: 只调 findQuickRow 时页面零事件零改动',
      );

      // E1 (+ E3 DSF=2): 真 findQuickRow + 真 sendInputEvent，目标 Sophie Martin
      await preparePage();
      if (process.env.WASWITCH_TEST_DSF === '2') {
        assert.strictEqual(await qwc.executeJavaScript('window.devicePixelRatio'), 2, 'E3: DSF=2 进程 devicePixelRatio 应为 2');
      }
      {
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        const rE1 = await qOpener.open('w1', 'Sophie Martin');
        assert.deepStrictEqual(rE1, { result: 'opened', via: 'click' }, `E1: 应秒切成功 ${JSON.stringify(rE1)}`);
        assert.strictEqual(inputEvents, 3, 'E1: 恰好 1 组原生鼠标事件（move/down/up）');
        assert.strictEqual(navigatedUrls.length, 0, 'E1: 不得走整页重载跳转');
        const peerE1 = await waPage.readChatPeer(qwc);
        assert.strictEqual(peerE1.title, 'Sophie Martin', 'E1: 顶栏应变成目标');
        const clicksE1 = await qwc.executeJavaScript('window.__quickClicks');
        const downs = clicksE1.filter((e) => e.type === 'mousedown');
        const ups = clicksE1.filter((e) => e.type === 'mouseup');
        const clks = clicksE1.filter((e) => e.type === 'click');
        assert(downs.length === 1 && ups.length === 1 && clks.length === 1, `E1: 应恰好 1 次 down/up/click ${JSON.stringify(clicksE1)}`);
        assert(clicksE1.every((e) => e.isTrusted === true && e.testid === 'list-item-0'), `E1: 全部 isTrusted 且命中 list-item-0 ${JSON.stringify(clicksE1)}`);
        assert.strictEqual(await qwc.executeJavaScript('window.__events.scrolls'), 0, 'E1: 零滚动');
      }

      // E2: setZoomFactor 0.8 / 1 / 1.25 / 1.5 各跑一次，目标换成第 3 行（list-item-2）
      for (const zf of [0.8, 1, 1.25, 1.5]) {
        await preparePage({ zoom: zf });
        const { qOpener, navigatedUrls, quickLogs } = makeOpenerForQuick();
        const rE2 = await qOpener.open('w1', '‪+44 7700 900123‬');
        assert.deepStrictEqual(rE2, { result: 'opened', via: 'click' }, `E2(zoom=${zf}): 应秒切成功 ${JSON.stringify(rE2)} logs=${JSON.stringify(quickLogs)}`);
        assert.strictEqual(navigatedUrls.length, 0, `E2(zoom=${zf}): 不走跳转`);
        const clicksE2 = await qwc.executeJavaScript('window.__quickClicks');
        assert(clicksE2.some((e) => e.type === 'mousedown' && e.isTrusted && e.testid === 'list-item-2'), `E2(zoom=${zf}): 应命中 list-item-2 ${JSON.stringify(clicksE2)}`);
      }

      // E4: 复制一行改成同名 → 0 次点击，走 send?phone= 跳转
      await preparePage();
      await qwc.executeJavaScript(`(() => {
        const src = document.querySelector('[data-testid="list-item-0"]');
        const dup = src.cloneNode(true);
        dup.setAttribute('data-testid', 'list-item-8');
        dup.style.transform = 'translateY(576px)';
        src.parentNode.appendChild(dup);
      })()`);
      {
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        const rE4 = await qOpener.open('w1', 'Sophie Martin');
        assert.deepStrictEqual(rE4, { result: 'opened' }, `E4: 同名冲突应回退跳转打开 ${JSON.stringify(rE4)}`);
        assert.strictEqual(inputEvents, 0, 'E4: 同名冲突 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E4: 应有 1 条 send?phone= 跳转');
      }

      // E5: 加 role="dialog" 全屏遮罩 → 0 次点击，回退
      await preparePage();
      await qwc.executeJavaScript(`(() => {
        const d = document.createElement('div');
        d.setAttribute('role', 'dialog');
        d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.3);z-index:999;';
        document.body.appendChild(d);
      })()`);
      {
        const scanE5 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE5, { ok: false, reason: 'dialog' }, 'E5: 应判 dialog');
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        const rE5 = await qOpener.open('w1', 'Sophie Martin');
        assert.deepStrictEqual(rE5, { result: 'opened' }, 'E5: 应回退打开');
        assert.strictEqual(inputEvents, 0, 'E5: dialog 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E5: 回退走跳转');
      }

      // E6: 无 role 的绝对定位 div 只盖住目标行 → covered，0 次点击
      await preparePage();
      await qwc.executeJavaScript(`(() => {
        const cover = document.createElement('div');
        cover.style.cssText = 'position:fixed;left:0;top:60px;width:360px;height:100px;background:rgba(255,0,0,0.2);z-index:999;';
        document.body.appendChild(cover);
      })()`);
      {
        const scanE6 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE6, { ok: false, reason: 'covered' }, 'E6: 应判 covered');
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        await qOpener.open('w1', 'Sophie Martin');
        assert.strictEqual(inputEvents, 0, 'E6: covered 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E6: covered 回退走跳转');
      }

      // E7: 搜索框填字 → filtered，0 次点击
      await preparePage();
      await qwc.executeJavaScript(`document.querySelector('#side [contenteditable="true"]').textContent = 'Sophie'`);
      {
        const scanE7 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE7, { ok: false, reason: 'filtered' }, 'E7: 应判 filtered');
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        await qOpener.open('w1', 'Sophie Martin');
        assert.strictEqual(inputEvents, 0, 'E7: filtered 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E7: filtered 回退走跳转');
      }

      // E8: #pane-side 滚到 200 → not_top，0 次点击
      await preparePage({ height: 300 });
      await qwc.executeJavaScript(`(() => { const p = document.getElementById('pane-side'); p.scrollTop = 200; return p.scrollTop; })()`);
      {
        const scanE8 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE8, { ok: false, reason: 'not_top' }, 'E8: 应判 not_top');
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        await qOpener.open('w1', 'Sophie Martin');
        assert.strictEqual(inputEvents, 0, 'E8: not_top 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E8: not_top 回退走跳转');
      }

      // E9: 窗口调矮到目标行（list-item-2，top=144, bottom=216 + 72px header = 216..288）只露一半 → offscreen，0 次点击
      await preparePage({ height: 250 });
      {
        const scanE9 = await waPage.findQuickRow(qwc, { key: quickKeyOf('+447700900123') });
        assert.deepStrictEqual(scanE9, { ok: false, reason: 'offscreen' }, `E9: 半露出应判 offscreen ${JSON.stringify(scanE9)}`);
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        await qOpener.open('w1', '‪+44 7700 900123‬');
        assert.strictEqual(inputEvents, 0, 'E9: offscreen 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E9: offscreen 回退走跳转');
      }

      // E10: 夹具不挂监听（点击被吞）→ 验真超时 → 回退跳转 → opened
      await preparePage({ hookClick: false });
      {
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        const rE10 = await qOpener.open('w1', 'Sophie Martin');
        assert.deepStrictEqual(rE10, { result: 'opened' }, `E10: 点击被吞应回退跳转打开 ${JSON.stringify(rE10)}`);
        assert.strictEqual(inputEvents, 3, 'E10: 绝不点第二次（仅 1 组 move/down/up）');
        assert.strictEqual(navigatedUrls.length, 1, 'E10: 应走 1 次跳转');
      }

      // E11: beforeSecondScan 里把一行插到最前 → unstable，0 次点击
      await preparePage();
      {
        const { qOpener, navigatedUrls, quickLogs } = makeOpenerForQuick({
          beforeSecondScan: async () => {
            await qwc.executeJavaScript(`(() => {
              const rows = [...document.querySelectorAll('#pane-side [role="row"]')];
              for (const r of rows) {
                const m = /translateY\\((\\d+)px\\)/.exec(r.style.transform || '');
                const y = m ? Number(m[1]) : 0;
                r.style.transform = 'translateY(' + (y + 72) + 'px)';
                const idx = Number((r.getAttribute('data-testid') || '').replace('list-item-', ''));
                r.setAttribute('data-testid', 'list-item-' + (idx + 1));
              }
              const fresh = rows[1].cloneNode(true);
              fresh.setAttribute('data-testid', 'list-item-0');
              fresh.style.transform = 'translateY(0px)';
              const sp = fresh.querySelector('span[title]');
              sp.setAttribute('title', 'Fresh Arrival');
              sp.textContent = 'Fresh Arrival';
              rows[0].parentNode.insertBefore(fresh, rows[0]);
            })()`);
          },
        });
        const rE11 = await qOpener.open('w1', 'Sophie Martin');
        assert.deepStrictEqual(rE11, { result: 'opened' }, 'E11: 列表重排应回退打开');
        assert.strictEqual(inputEvents, 0, 'E11: unstable 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E11: 回退走跳转');
        assert(quickLogs.some(([, c]) => c === 'quick:unstable'), `E11: 应记 quick:unstable ${JSON.stringify(quickLogs)}`);
      }

      // E12: view.setVisible(false) → hidden，0 次点击
      await preparePage();
      view.setVisible(false);
      await wait(150);
      {
        const scanE12 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE12, { ok: false, reason: 'hidden' }, `E12: 隐藏视图应返回 hidden ${JSON.stringify(scanE12)}`);
        const { qOpener, quickLogs } = makeOpenerForQuick({ viewShownOverride: () => true });
        await qOpener.open('w1', 'Sophie Martin');
        assert.strictEqual(inputEvents, 0, 'E12: hidden 0 次点击');
        assert(quickLogs.some(([, c]) => c === 'quick:hidden'), `E12: 应因 hidden 回退 ${JSON.stringify(quickLogs)}`);
      }

      // E14: 群行与客户同名 → dup，0 次点击
      await preparePage();
      await qwc.executeJavaScript(`(() => {
        const grp = document.querySelector('[data-testid="list-item-4"] span[title]');
        grp.setAttribute('title', 'Sophie Martin');
        grp.textContent = 'Sophie Martin';
      })()`);
      {
        const scanE14 = await waPage.findQuickRow(qwc, { key: quickKeyOf('Sophie Martin') });
        assert.deepStrictEqual(scanE14, { ok: false, reason: 'dup' }, `E14: 群行同名应判 dup ${JSON.stringify(scanE14)}`);
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        await qOpener.open('w1', 'Sophie Martin');
        assert.strictEqual(inputEvents, 0, 'E14: dup 0 次点击');
        assert.strictEqual(navigatedUrls.length, 1, 'E14: dup 回退走跳转');
      }

      // E15: 号码标题行（带方向符 ‪+44 7700 900123‬）+ 条目 +447700900123 → 点中该行
      await preparePage();
      {
        const { qOpener, navigatedUrls } = makeOpenerForQuick();
        const rE15 = await qOpener.open('w1', '+447700900123');
        assert.deepStrictEqual(rE15, { result: 'opened', via: 'click' }, `E15: 跨格式号码应秒切成功 ${JSON.stringify(rE15)}`);
        assert.strictEqual(inputEvents, 3, 'E15: 恰好 1 组原生鼠标事件');
        assert.strictEqual(navigatedUrls.length, 0, 'E15: 不走跳转');
        const clicksE15 = await qwc.executeJavaScript('window.__quickClicks');
        assert(clicksE15.some((e) => e.type === 'mousedown' && e.isTrusted && e.testid === 'list-item-2'), `E15: 应命中 list-item-2 ${JSON.stringify(clicksE15)}`);
      }

      bw.destroy();
    }

    assert.deepStrictEqual(errs, [], `页面没有报错 ${JSON.stringify(errs)}`);
    fs.rmSync(preload, { force: true });
    console.error('check-unreplied-electron: ok');
    app.exit(0);
  } catch (e) {
    console.error(e && e.stack ? e.stack : e);
    app.exit(1);
  }
});
