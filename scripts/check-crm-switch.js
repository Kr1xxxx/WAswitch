// CRM 采集：网页号发完一条马上切到别的对话，这条也要传到来财（2026-12-10：回完客户 A 马上去回客户 B，
// A 的回复没传上去，来财首页一直挂着 A「等你回复」）。
// 网页号只读打开着的那个对话（main.js 的 crmReadWeb，正在看的号 15 秒一次），切走以后旧对话的消息页面上就没有了。
//   1) 对话里来了新消息、我们发出去一条，过一会儿（不点别处）切到另一个对话：下一次读时两条都进队列
//   2) 发完马上点左边另一个对话（按下鼠标就切走，不等 0.3 秒）：发出去的那条也进队列
//   3) 存下的那份取走一次就没了，再读不重复进队列；读的时候页面一点没动（DOM、点击、滚动、焦点）
//   4) 只在输入框里打字、鼠标悬停（气泡里多了个按钮）不算变化，不多读
//   5) 取了没确认（主进程超时）：下次还给；确认过的不再给
//   6) 按 Esc 关掉对话（没有 #main）后再打开一个对话，发完马上点别的：不用等下一次读也接着看着
// 用法：xvfb-run -a node scripts/run-check-electron.js scripts/check-crm-switch.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { app, BaseWindow, WebContentsView } = require('electron');
const waPage = require('../src/wa-page');
const { WebReader, collectRead } = require('../src/crm/web');
const { CrmQueue } = require('../src/crm/queue');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, msg) => { if (!ok) failed += 1; console.error(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const pad = (n) => String(n).padStart(2, '0');
const pre = (who) => { const d = new Date(Date.now() - 60000); return `[${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}] ${who}: `; };
const TAIL = (dir) => `<span aria-hidden="true" data-icon="tail-${dir}"><svg viewBox="0 0 8 13" width="8" height="13"><path d="M5 0H0v11z"></path></svg></span>`;
// 旧版编号：true_ 是我们发的，false_ 是收到的，中间是对方号码
const row = (num, out, k, text, who) => `<div role="row"><div tabindex="-1" data-id="${out ? 'true' : 'false'}_${num}@c.us_${k}"><div class="${out ? 'message-out' : 'message-in'}">${TAIL(out ? 'out' : 'in')}<div class="bubble"><div class="copyable-text" data-pre-plain-text="${pre(who)}"><div><span class="selectable-text copyable-text"><span>${text}</span></span></div></div><div class="meta">10:05</div></div></div></div></div>`;
const CHATS = {
  amy: { num: '4915111111111', name: 'Amy Becker' },
  eva: { num: '33612345678', name: 'Eva Martin' },
};
const mainHtml = (c, rows) => `<div id="main"><header><span dir="auto" title="${c.name}">${c.name}</span></header><div class="scroll"><div role="application">${rows}</div></div><footer><div contenteditable="true" role="textbox"><p><br></p></div></footer></div>`;
// 页面上的脚本像 WhatsApp：切对话时整块 #main 换掉；左边对话列表按下鼠标就切（不等 click）
const page = `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title></head><body>
<div id="app"><div id="side"><div id="pane-side"><div role="grid" aria-label="Chat list">
<div role="row" id="row-amy"><span dir="auto" title="${CHATS.amy.name}">${CHATS.amy.name}</span></div>
<div role="row" id="row-eva"><span dir="auto" title="${CHATS.eva.name}">${CHATS.eva.name}</span></div>
</div></div></div>${mainHtml(CHATS.amy, row(CHATS.amy.num, false, '3EB0A1000001', 'Was the other order shipped?', CHATS.amy.name))}</div>
<script>
window.__events = { clicks: 0, scrolls: 0, focus: 0 };
addEventListener('click', () => { __events.clicks += 1; }, true);
addEventListener('scroll', () => { __events.scrolls += 1; }, true);
window.__chats = ${JSON.stringify({ amy: '', eva: row(CHATS.eva.num, false, '3EB0E1000001', 'Hi, do you ship to Lyon?', CHATS.eva.name) })};
window.__mainOf = ${mainHtml.toString()};
window.__C = ${JSON.stringify(CHATS)};
window.__open = (k) => {
  const m = document.getElementById('main');
  const cur = m.querySelector('header span').getAttribute('title') === __C.amy.name ? 'amy' : 'eva';
  __chats[cur] = m.querySelector('[role=application]').innerHTML;
  const box = document.createElement('div'); box.innerHTML = __mainOf(__C[k], __chats[k]);
  m.replaceWith(box.firstElementChild);
};
window.__send = (html) => document.querySelector('#main [role=application]').insertAdjacentHTML('beforeend', html);
document.getElementById('row-amy').addEventListener('pointerdown', () => __open('amy'));
document.getElementById('row-eva').addEventListener('pointerdown', () => __open('eva'));
</script></body></html>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); });
const xor = (b) => Buffer.from(b.map((x) => x ^ 0x5a));
const safe = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (t) => xor(Buffer.from(t, 'utf8')), decryptString: (b) => xor(b).toString('utf8') };

app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-switch-'));
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const win = new BaseWindow({ width: 1000, height: 700, show: true });
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    const wc = view.webContents;
    await wc.loadURL(`http://127.0.0.1:${server.address().port}/`);

    let shift = -10 * 60 * 1000;
    const queue = new CrmQueue({ dir, safeStorage: safe, now: () => Date.now() + shift, timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} }, onError: (e) => { throw e; } });
    queue.enable('A');
    shift = 0;
    const reader = new WebReader();
    // 照 main.js 的 crmReadWeb：先取走存下的几份，再读打开着的对话，都收进队列
    const crmRead = async () => {
      const before = await wc.executeJavaScript('document.body.innerHTML');
      const snaps = await waPage.takeChatSnaps(wc);
      const reads = [...snaps.reads];
      const r = await waPage.readOpenChat(wc, { max: waPage.MAX_MSGS_LIMIT });
      if (r.ok) reads.push(r);
      const after = await wc.executeJavaScript('document.body.innerHTML');
      check(before === after, '读的时候 DOM 没变');
      let n = 0;
      for (const x of reads) n += (await collectRead({ accId: 'A', r: x, reader, queue })).n;
      snaps.done();
      return { n, snaps: snaps.reads.length };
    };
    const items = () => queue.load().get('A').items.map((x) => `${x.peer}|${x.out ? 'out' : 'in'}|${x.text}`);
    const has = (s) => items().includes(s);

    let x = await crmRead();
    check(x.n === 1 && has(`${CHATS.amy.num}|in|Was the other order shipped?`), `先读到 Amy 发来的一条（${JSON.stringify(items())}）`);

    // ---- 1) 我们回了 Amy，过 1 秒（不点别处）页面切到 Eva：下一次读时回复也在 ----
    await wc.executeJavaScript(`__send(${JSON.stringify(row(CHATS.amy.num, true, '3EB0A1000002', 'Yes, tracking 860095264703 FedEx', 'Shop'))})`);
    await wait(1000);
    await wc.executeJavaScript("__open('eva')");
    x = await crmRead();
    check(has(`${CHATS.amy.num}|out|Yes, tracking 860095264703 FedEx`), `发完 1 秒后切走：回 Amy 的那条进了队列（${JSON.stringify(items())}）`);
    check(has(`${CHATS.eva.num}|in|Hi, do you ship to Lyon?`), '切过去的 Eva 照常读到');

    // ---- 2) 回了 Eva，马上按下左边 Amy 那一行（按下就切走）----
    await wc.executeJavaScript(`__send(${JSON.stringify(row(CHATS.eva.num, true, '3EB0E1000002', 'Yes we ship to France, 5-7 days', 'Shop'))})`);
    const rect = await wc.executeJavaScript("(() => { const r = document.getElementById('row-amy').getBoundingClientRect(); return { x: Math.round(r.left + 5), y: Math.round(r.top + r.height / 2) }; })()");
    wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await wait(200);
    const title = await wc.executeJavaScript("document.querySelector('#main header span').getAttribute('title')");
    check(title === CHATS.amy.name, `按下鼠标就切到了 Amy（${title}）`);
    x = await crmRead();
    check(has(`${CHATS.eva.num}|out|Yes we ship to France, 5-7 days`), `发完马上点别的对话：回 Eva 的那条也进了队列（${JSON.stringify(items())}）`);

    // ---- 3) 再读不重复，存下的取走就没了 ----
    const count = items().length;
    x = await crmRead();
    check(x.n === 0 && x.snaps === 0 && items().length === count, `再读一遍不重复、没有存着的（${JSON.stringify(x)}）`);

    // ---- 4) 只在输入框打字、鼠标悬停：不算变化 ----
    await wc.executeJavaScript("document.querySelector('#main footer p').textContent = 'typing…'");
    await wc.executeJavaScript("document.querySelector('#main [data-id] .bubble').insertAdjacentHTML('beforeend', '<span data-icon=\"down-context\"></span>')");
    await wait(600);
    x = await crmRead();
    check(x.snaps === 0, `只在输入框打字、悬停不多读（存了 ${x.snaps} 份）`);

    // ---- 5) 取了没确认：下次还给 ----
    await wc.executeJavaScript(`__send(${JSON.stringify(row(CHATS.amy.num, false, '3EB0A1000003', 'Thanks! Got it', CHATS.amy.name))})`);
    await wait(600);
    const t1 = await waPage.takeChatSnaps(wc); // 不调 done：像主进程等超时了
    const t2 = await waPage.takeChatSnaps(wc);
    check(t1.reads.length === 1 && t2.reads.length === 1, `没确认的下次还给（${t1.reads.length}、${t2.reads.length}）`);
    t2.done();
    const t3 = await waPage.takeChatSnaps(wc);
    check(t3.reads.length === 0, `确认过的不再给（${t3.reads.length}）`);

    // ---- 6) 按 Esc 关掉对话后再打开 Eva，发完马上点 Amy ----
    await wc.executeJavaScript("(() => { const m = document.getElementById('main'); __chats.amy = m.querySelector('[role=application]').innerHTML; window.__parent = m.parentElement; m.remove(); })()");
    await wait(100);
    await waPage.takeChatSnaps(wc).then((t) => t.done()); // 主进程这时读了一次：没有对话
    await wc.executeJavaScript("(() => { const box = document.createElement('div'); box.innerHTML = __mainOf(__C.eva, __chats.eva); __parent.appendChild(box.firstElementChild); })()");
    await wait(100);
    await wc.executeJavaScript(`__send(${JSON.stringify(row(CHATS.eva.num, true, '3EB0E1000003', 'Tracking sent by email', 'Shop'))})`);
    wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await wait(200);
    x = await crmRead();
    check(has(`${CHATS.eva.num}|out|Tracking sent by email`), `关掉对话再打开、发完马上切走：这条也进了队列（${JSON.stringify(items())}）`);
    const ev = await wc.executeJavaScript('window.__events');
    check(ev.scrolls === 0, `没有滚动（${JSON.stringify(ev)}）`);
    win.destroy();
  } catch (e) {
    failed += 1;
    console.error('FAIL', e && e.stack);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.error(failed ? `${failed} 项没过` : '全部通过');
  app.exit(failed ? 1 : 0);
});
