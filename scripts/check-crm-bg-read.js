// CRM 采集：后台号、窗口藏起来时也读得到打开着的对话（main.js 的 crmReadWeb，每 60 秒，见 crm/web.js 的 dueReads）。
//   1) 两个账号页面（WebContentsView）：A 是正在看的号（不节流），B 藏着、开后台节流（不在 WARM_KEEP 里的后台号就是这样）。
//      消息从服务器推过来（EventSource，像 WhatsApp 的长连接），页面像 React 一样用 MessageChannel 排一次再加进 DOM。
//      B 藏着时来的消息照样进了 DOM，readOpenChat 读得到，WebReader + 真的 CrmQueue 收进上传队列
//   2) 窗口整个藏起来（缩到托盘）：两个号都照样读得到新消息
//   3) 读的时候页面一点没动：DOM 不变、没有点击、滚动、焦点
//   4) 被内存回收刷新过的号（没有打开的对话）：读不到，什么也不进队列
//   5) dueReads：正在看的号 15 秒一次，别的号 60 秒一次
// 结构照真 WhatsApp：A 是带 true_/false_ 前缀的旧编号（@c.us、气泡尾巴、隐藏的发件人标签），
// B 是 2026-10 起的新版（32 位十六进制编号、msg-container、msg-meta，没有 .message-in），对话标题就是号码
// 用法：xvfb-run -a node scripts/run-check-electron.js scripts/check-crm-bg-read.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { app, BaseWindow, WebContentsView } = require('electron');
const waPage = require('../src/wa-page');
const { WebReader, dueReads, READ_LOOKING_MS, READ_BG_MS } = require('../src/crm/web');
const { CrmQueue } = require('../src/crm/queue');
const { webPeerNumber } = require('../src/peer-clock');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, msg) => { if (!ok) failed += 1; console.error(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const pad = (n) => String(n).padStart(2, '0');
// 消息时间：1 分钟前（年/月/日，不会把日和月弄反）
const pre = (who) => { const d = new Date(Date.now() - 60000); return `[${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}] ${who}: `; };
const TAIL = '<span aria-hidden="true" data-icon="tail-in"><svg viewBox="0 0 8 13" width="8" height="13"><path d="M5 0H0v11z"></path></svg></span>';
const ROW = {
  old: (k, text, who) => `<div role="row"><div tabindex="-1" data-id="false_4915111111111@c.us_${k}"><div class="message-in">${TAIL}<span aria-label="${who}:"></span><div class="bubble"><div class="copyable-text" data-pre-plain-text="${pre(who)}"><div><span class="selectable-text copyable-text"><span>${text}</span></span></div></div><div class="meta">10:05</div></div></div></div></div>`,
  new: (k, text, who) => `<div role="row"><div tabindex="-1" data-id="${k}" data-testid="conv-msg-${k}" class="x1n2onr6"><div data-virtualized="false" class="_amjv"><div class="r"><div data-testid="msg-container" class="x9f619">${TAIL}<div class="copyable-text" data-pre-plain-text="${pre(who)}"><div><span dir="ltr" data-testid="selectable-text"><span>${text}</span></span></div></div><div class="m"><span></span><div data-testid="msg-meta"><span>10:05</span></div></div></div></div></div></div></div>`,
};
const HEAD = {
  old: '<span dir="auto" title="Emma Schneider">Emma Schneider</span>',
  new: '<div data-testid="conversation-info-header-chat-title"><span dir="auto">+44 7700 900123</span></div>',
};
const WHO = { old: 'Emma Schneider', new: '+44 7700 900123' };
// 一个号的页面：左边对话列表，右边打开着的对话。服务器推来的消息排一次（MessageChannel）再加进对话。
// 记下点击、滚动、焦点，看读的时候有没有动页面
const page = (shape, first) => `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title></head><body>
<div id="app"><div id="side"><div id="pane-side"><div role="grid" aria-label="Chat list"><div role="row"><span dir="auto" title="${WHO[shape]}">${WHO[shape]}</span></div></div></div></div>
<div id="main"><header>${HEAD[shape]}</header><div class="scroll"><div role="application">${first}</div></div>
<footer><div contenteditable="true" role="textbox"><p><br></p></div></footer></div></div>
<script>
window.__events = { clicks: 0, scrolls: 0, focus: 0 };
addEventListener('click', () => { __events.clicks += 1; }, true);
addEventListener('scroll', () => { __events.scrolls += 1; }, true);
addEventListener('focusin', () => { __events.focus += 1; }, true);
const q = []; const ch = new MessageChannel();
ch.port1.onmessage = () => { const box = document.querySelector('[role=application]'); while (q.length) box.insertAdjacentHTML('beforeend', q.shift()); };
new EventSource('/events/${shape}').onmessage = (e) => { q.push(JSON.parse(e.data)); ch.port2.postMessage(0); };
</script></body></html>`;
const NO_CHAT = '<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title></head><body><div id="app"><div id="side"><div id="pane-side"><div role="grid" aria-label="Chat list"></div></div></div><div data-testid="intro-md-beta-logo-dark"></div></div></body></html>';

const streams = { old: new Set(), new: new Set() };
const push = (shape, html) => { for (const res of streams[shape]) res.write(`data: ${JSON.stringify(html)}\n\n`); };
const server = http.createServer((req, res) => {
  const ev = /^\/events\/(old|new)$/.exec(req.url);
  if (ev) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(':ok\n\n');
    streams[ev[1]].add(res);
    req.on('close', () => streams[ev[1]].delete(res));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (req.url === '/old') return res.end(page('old', ROW.old('3EB0A0000001', 'Guten Morgen!', WHO.old)));
  if (req.url === '/new') return res.end(page('new', ROW.new('0B1C2D3E4F5A6B7C8D9E0F1A2B3C4D50', 'Hello, are you open today?', WHO.new)));
  return res.end(NO_CHAT);
});

const xor = (b) => Buffer.from(b.map((x) => x ^ 0x5a));
const safe = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (t) => xor(Buffer.from(t, 'utf8')), decryptString: (b) => xor(b).toString('utf8') };

app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-bg-'));
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const win = new BaseWindow({ width: 1000, height: 700, show: true });
    const mk = () => { const v = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } }); win.contentView.addChildView(v); v.setBounds({ x: 0, y: 0, width: 1000, height: 700 }); return v; };
    const views = { A: mk(), B: mk() };
    views.A.webContents.setBackgroundThrottling(false); // 正在看的号
    views.B.webContents.setBackgroundThrottling(true); // 不在 WARM_KEEP 里的后台号
    await Promise.all([views.A.webContents.loadURL(`${base}/old`), views.B.webContents.loadURL(`${base}/new`)]);
    views.B.setVisible(false);
    for (let i = 0; i < 50 && (streams.old.size < 1 || streams.new.size < 1); i += 1) await wait(50);
    check(streams.old.size === 1 && streams.new.size === 1, '两个页面都连上了推送');
    await wait(1500);
    const vis = (v) => v.webContents.executeJavaScript('document.visibilityState');
    check(await vis(views.A) === 'visible' && await vis(views.B) === 'hidden', `B 是藏着的后台页面（A ${await vis(views.A)}，B ${await vis(views.B)}）`);

    // 上传队列（真的 CrmQueue）和每个号的读取，照 main.js 的 crmReadWeb
    // 开始采集的时间记在 10 分钟前（页面上的消息是 1 分钟前的，开始时间以后的才收）
    let shift = -10 * 60 * 1000;
    const queue = new CrmQueue({ dir, safeStorage: safe, now: () => Date.now() + shift, timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} }, onError: (e) => { throw e; } });
    queue.enable('A');
    queue.enable('B');
    shift = 0;
    const reader = new WebReader();
    const readAcc = async (id) => {
      const wc = views[id].webContents;
      const before = await wc.executeJavaScript('document.body.innerHTML');
      const r = await waPage.readOpenChat(wc, { max: waPage.MAX_MSGS_LIMIT });
      const after = await wc.executeJavaScript('document.body.innerHTML');
      check(before === after, `${id}：读的时候 DOM 没变`);
      if (!r.ok) return { r, n: 0 };
      const peer = { chat: r.chat, title: r.title, group: r.group, digits: '' };
      if (r.msgs.length && !r.group) peer.digits = await webPeerNumber(wc, id, { ...peer, oneToOne: r.oneToOne });
      const got = reader.collect(id, r.msgs, queue.since(id), Date.now(), r.title, peer);
      let n = 0;
      for (const item of got.items) if (queue.add(id, item)) n += 1;
      return { r, n, got };
    };
    const texts = (id) => queue.load().get(id).items.map((x) => x.text);

    // ---- 1) 后台号 B：藏着时来了两条 ----
    let x = await readAcc('A');
    check(x.n === 1 && texts('A')[0] === 'Guten Morgen!', `A 先读到已有的一条（${JSON.stringify(texts('A'))}）`);
    x = await readAcc('B');
    check(x.n === 1, `B 先读到已有的一条（${JSON.stringify(x.got)}）`);
    push('new', ROW.new('1C2D3E4F5A6B7C8D9E0F1A2B3C4D5E61', 'Do you have 3D lashes in 12 mm?', WHO.new));
    push('new', ROW.new('2D3E4F5A6B7C8D9E0F1A2B3C4D5E6F72', 'And what is the price for 20 trays?', WHO.new));
    await wait(1500);
    x = await readAcc('B');
    check(x.r.ok && x.r.title === WHO.new, `B 藏着也读得出打开的对话（${JSON.stringify(x.r.title)}）`);
    check(x.n === 2, `B 藏着时来的两条进了上传队列（${x.n} 条，${JSON.stringify(texts('B'))}）`);
    const itemB = queue.load().get('B').items.at(-1);
    check(itemB.peer === '447700900123' && itemB.out === false, `新版编号的号码用标题里的号码、方向是收到的（${JSON.stringify({ peer: itemB.peer, out: itemB.out })}）`);
    check((await readAcc('B')).n === 0, '再读一遍不重复进队列');

    // ---- 2) 窗口整个藏起来（缩到托盘） ----
    win.hide();
    await wait(1000);
    // xvfb 没有窗口管理器，藏起来后页面多半还是 visible（Mac、Windows 上是 hidden）：只记下来，后台页面的情况由 B 测
    console.error(`     窗口藏起来后 A 的 visibilityState：${await vis(views.A)}`);
    push('old', ROW.old('3EB0A0000002', 'Ich brauche 200 Paar bis Freitag.', WHO.old));
    push('new', ROW.new('3E4F5A6B7C8D9E0F1A2B3C4D5E6F7A83', 'Can you ship to Lyon?', WHO.new));
    await wait(1500);
    const a2 = await readAcc('A');
    const b2 = await readAcc('B');
    check(a2.n === 1 && texts('A').at(-1) === 'Ich brauche 200 Paar bis Freitag.', `窗口藏起来时正在看的号也读得到新消息（${JSON.stringify(texts('A'))}）`);
    check(b2.n === 1 && texts('B').at(-1) === 'Can you ship to Lyon?', `窗口藏起来时后台号也读得到新消息（${JSON.stringify(texts('B'))}）`);
    win.show();

    // ---- 3) 读的时候没点、没滚动、没抢焦点 ----
    for (const id of ['A', 'B']) {
      const ev = await views[id].webContents.executeJavaScript('window.__events');
      check(ev.clicks === 0 && ev.scrolls === 0 && ev.focus === 0, `${id}：没有点击、滚动、焦点（${JSON.stringify(ev)}）`);
    }

    // ---- 4) 被内存回收刷新过的号：没有打开的对话，读不到，不进队列 ----
    await views.B.webContents.loadURL(`${base}/blank`);
    const before = texts('B').length;
    const b4 = await readAcc('B');
    check(!b4.r.ok && b4.r.why === 'nochat' && texts('B').length === before, `刷新过、没有打开的对话：跳过（${JSON.stringify(b4.r)}）`);

    // ---- 5) 多久读一次 ----
    check(READ_LOOKING_MS === 15000 && READ_BG_MS === 60000, '正在看的号 15 秒，别的号 60 秒');
    const now = 1_000_000_000;
    const last = new Map([['A', now - 15000], ['B', now - 15000], ['C', now - 59500]]);
    check(JSON.stringify(dueReads(['A', 'B', 'C', 'D'], 'A', last, now)) === '["A","C","D"]', '正在看的 A 满 15 秒就读；B 才过 15 秒不读；C 差半秒到 60 秒也读；D 没读过马上读');
    check(JSON.stringify(dueReads(['A', 'B'], null, new Map([['A', now - 30000], ['B', now - 61000]]), now)) === '["B"]', '没有在看的号（窗口藏起来、别的页面、锁着）：都按 60 秒');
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
