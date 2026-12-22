// 自检：客户头像从页面到来财的一整条（wa-page.js 的 pic、crm/web.js 的号码、crm/avatar.js、image-read.js 的缩图）。
// 页面照真实结构（顶栏头像、标题、data-id 在外层、气泡尾巴、隐藏的发件人标签；带前缀的旧编号和 32 位的新编号），假号码、欧美客户。
// 两个号各用自己的会话、自己的代理；域名只有经过各自的代理才到得了本机的假 WhatsApp 服务器，不联网、不用账号。
//   1. 有照片：读到地址；读的时候页面一点没动、没多发请求；不带 pic 时结果和以前一样（MCP、翻译、切走前存下的几份都没有 pic）
//   2. 默认图标、标题里的表情、名字后面的图：不算照片
//   3. 图还在加载、换了地址新图还没到：不给
//   4. 群、群里只有一个人说过话、只有自己发的消息：不给
//   5. 隔 10 秒以上两次才传，走这个号自己的会话；发给来财的是不超过 192 像素、60 KB 的 JPEG
//   6. 切了对话、图还是上一个人的：不传；换成他自己的图以后才传
//   7. 图片服务器要跳到别处：不跟过去
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-avatar-page.js
const { app, BrowserWindow, nativeImage, session } = require('electron');
const { execFileSync } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-avatar-'));
app.setPath('userData', path.join(home, 'user'));
const waPage = require('../src/wa-page');
const { WebReader, collectRead } = require('../src/crm/web');
const { webPeerNumber } = require('../src/peer-clock');
const { makeShrink, imageSize } = require('../src/image-read');
const { AvatarSync, SHRINK } = require('../src/crm/avatar');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
let failed = 0;
const check = (ok, text) => { if (!ok) failed += 1; console.error(`${ok ? '通过' : '失败'}：${text}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { for (let t = 0; t < ms; t += 50) { if (await fn()) return true; await sleep(50); } return false; };
const listen = (s) => new Promise((r) => { s.listen(0, '127.0.0.1', () => r(s.address().port)); });

const pad = (n) => String(n).padStart(2, '0');
const pre = (who) => { const d = new Date(Date.now() - 60000); return `[${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}] ${who}: `; };
const TAIL = (d) => `<span aria-hidden="true" data-icon="tail-${d}"><svg viewBox="0 0 8 13" width="8" height="13"><path d="M5 0H0v11z"></path></svg></span>`;
let seq = 0;
// 旧编号：false_<对方>_<编号>，有 .message-in；新编号：只有 32 位十六进制，气泡是 msg-container
const oldRow = (jid, text, who, out = false) => `<div role="row"><div tabindex="-1" data-id="${out}_${jid}_3EB0A${pad(seq += 1)}00001"><div class="${out ? 'message-out' : 'message-in'}">${TAIL(out ? 'out' : 'in')}<span aria-label="${who}:"></span><div class="bubble"><div class="copyable-text" data-pre-plain-text="${pre(who)}"><div><span class="selectable-text copyable-text"><span>${text}</span></span></div></div></div></div></div></div>`;
const newRow = (text, who) => `<div role="row"><div tabindex="-1" data-id="0B1C2D3E4F5A6B7C8D9E0F1A2B3C4D${pad(seq += 1)}" class="x1n2onr6"><div class="_amjv"><div class="r"><div data-testid="msg-container">${TAIL('in')}<div class="copyable-text" data-pre-plain-text="${pre(who)}"><div><span dir="ltr" data-testid="selectable-text"><span>${text}</span></span></div></div></div></div></div></div></div>`;
const CDN = 'https://media-fra5-1.cdn.whatsapp.net/v/t61.24694-24';
const pic = (n) => `${CDN}/${n}.png?ccb=11-4&oh=sig${n}`;
const photo = (src) => `<div role="button" title="Profile details"><div class="x1n2onr6"><img alt="" draggable="false" class="x1n2onr6 _ao3e" style="width:40px;height:40px" src="${src}"></div></div>`;
const ICON = '<div role="button"><div class="x1n2onr6"><span aria-hidden="true" data-icon="default-user"><svg viewBox="0 0 212 212" width="40" height="40"><circle cx="106" cy="106" r="106"></circle></svg></span></div></div>';
const DOT = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const FLOWER = `<img alt="🌸" class="emoji x1" draggable="false" width="30" height="30" src="${DOT}">`;
const name = (n, extra = '') => `<div role="button"><div><div data-testid="conversation-info-header-chat-title"><span dir="auto" title="${n}">${n}${extra}</span></div></div><div><span title="online">online</span></div></div>`;
const EMMA = { n: 'Emma Schneider', d: '4915111111111' };
const OLIVER = { n: 'Oliver Brown', d: '447700900456' };
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title></head><body><div id="app"><div id="side"><div id="pane-side"></div></div>
<div id="main" style="width:700px"><header></header><div class="scroll"><div role="application"></div></div><footer><div contenteditable="true"></div></footer></div></div></body></html>`;

app.whenReady().then(async () => {
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=web.whatsapp.com', '-keyout', path.join(home, 'key.pem'), '-out', path.join(home, 'cert.pem')], { stdio: 'ignore' });
    // 640×640 的杂色照片（PNG，几百 KB）
    const px = Buffer.alloc(640 * 640 * 4);
    for (let i = 0; i < px.length; i += 1) px[i] = i % 4 === 3 ? 255 : (i * 7919 + (i >> 9) * 31) & 255;
    const PNG = nativeImage.createFromBitmap(px, { width: 640, height: 640 }).toPNG();
    // 假 WhatsApp 服务器：网页、头像。hold：先不回；moved：软件自己下载时（页面已经画出来以后）跳到别处
    let hold = false;
    let moved = false;
    const held = [];
    const hits = [];
    const server = https.createServer({ key: fs.readFileSync(path.join(home, 'key.pem')), cert: fs.readFileSync(path.join(home, 'cert.pem')) }, (req, res) => {
      hits.push({ host: req.headers.host, url: req.url, ua: req.headers['user-agent'], origin: req.headers.origin });
      if (req.headers.host === 'web.whatsapp.com') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
      if (moved && req.headers.host !== 'elsewhere.example') { res.writeHead(302, { location: 'https://elsewhere.example/x.png' }); return res.end(); }
      const send = () => { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' }); res.end(PNG); };
      return hold ? held.push(send) : send();
    });
    const port = await listen(server);
    // 每个号自己的代理：记下连过哪些主机，都转到假服务器
    const mkProxy = async () => {
      const hosts = [];
      const p = http.createServer();
      p.on('connect', (req, sock) => {
        hosts.push(req.url.replace(/:443$/, ''));
        const up = net.connect(port, '127.0.0.1', () => { sock.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(sock); sock.pipe(up); });
        up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
      });
      return { hosts, port: await listen(p) };
    };
    const accs = {};
    for (const id of ['1', '2']) {
      const ses = session.fromPartition(`persist:wa-${id}`);
      ses.setCertificateVerifyProc((_r, cb) => cb(0)); // 只在自检里：假服务器的证书是自己签的
      ses.setUserAgent(`acct-${id}`);
      const proxy = await mkProxy();
      await ses.setProxy({ proxyRules: `http://127.0.0.1:${proxy.port}` });
      accs[id] = { ses, proxy };
    }
    const win = new BrowserWindow({ width: 1000, height: 700, show: true, webPreferences: { partition: 'persist:wa-1', sandbox: true, contextIsolation: true } });
    const wc = win.webContents;
    await wc.loadURL('https://web.whatsapp.com/');
    const set = (sel, html) => wc.executeJavaScript(`document.querySelector(${JSON.stringify(sel)}).innerHTML = ${JSON.stringify(html)}; 0`);
    const drawn = () => until(() => wc.executeJavaScript("(() => { const i = document.querySelector('#main header img'); return !!i && i.complete && i.naturalWidth > 0; })()"));
    const show = async (head, rows) => { await set('#main header', head); await set('#main [role=application]', rows); };
    const OPT = { max: waPage.MAX_MSGS_LIMIT, pic: true };
    const read = () => waPage.readOpenChat(wc, OPT);
    const emmaRows = () => oldRow(`${EMMA.d}@c.us`, 'Guten Morgen!', EMMA.n) + oldRow(`${EMMA.d}@c.us`, 'Hallo Emma', 'Shop', true);

    // ---- 1 ----
    await show(photo(pic('emma')) + name(EMMA.n), emmaRows());
    assert.ok(await drawn(), '头像要画得出来');
    const before = await wc.executeJavaScript('document.documentElement.outerHTML');
    const n = hits.length;
    let r = await read();
    check(r.ok && r.oneToOne && r.pic === pic('emma'), `有照片：读到地址（${JSON.stringify(r.pic)}）`);
    check(await wc.executeJavaScript('document.documentElement.outerHTML') === before && hits.length === n, '读的时候页面没动、没多发请求');
    const { pic: _pic, ...rest } = r;
    assert.deepStrictEqual(await waPage.readOpenChat(wc, { max: waPage.MAX_MSGS_LIMIT }), rest);
    for (const o of [undefined, { max: 7 }, { vis: true }, { max: 50, pic: false }]) assert.ok(!('pic' in await waPage.readOpenChat(wc, o)), JSON.stringify(o));
    check(!waPage.READ_CHAT_CODE.includes('headPic'), '不带 pic：结果和以前一样，页面脚本里没有读头像那一段');
    await waPage.takeChatSnaps(wc);
    await wc.executeJavaScript(`document.querySelector('#main [role=application]').insertAdjacentHTML('beforeend', ${JSON.stringify(oldRow(`${EMMA.d}@c.us`, 'Noch da?', EMMA.n))}); 0`);
    await sleep(600);
    const snaps = await waPage.takeChatSnaps(wc);
    check(snaps.reads.length === 1 && !('pic' in snaps.reads[0]), '切走前存下的几份没有 pic');

    // ---- 2 ----
    const pics = async (head, rows = emmaRows()) => { await show(head, rows); await sleep(150); return (await read()).pic; };
    check(await pics(ICON + name(EMMA.n)) === '', '默认图标：没有照片');
    const flowerRows = oldRow(`${EMMA.d}@c.us`, 'Hallo', `${EMMA.n}🌸`);
    const flowerName = name(EMMA.n, FLOWER).replace(`title="${EMMA.n}"`, '');
    check(await pics(ICON + flowerName, flowerRows) === '', '标题里的表情不当成头像');
    check(await pics(ICON + name(EMMA.n) + photo(pic('badge'))) === '', '名字后面的图不当成头像');
    await show(photo(pic('emma')) + flowerName, flowerRows);
    await drawn();
    r = await read();
    check(r.title === `${EMMA.n}🌸` && r.pic === pic('emma'), '标题带表情、有照片：给照片');
    check(await pics(photo(DOT) + name(EMMA.n)) === null, '占位的小图不给');

    // ---- 3 ----
    hold = true;
    check(await pics(photo(pic('slow')) + name(EMMA.n)) === null, '图还在加载：不给');
    held.splice(0).forEach((f) => f());
    hold = false;
    await drawn();
    check((await read()).pic === pic('slow'), '加载好了：给');
    hold = true;
    await wc.executeJavaScript(`document.querySelector('#main header img').src = ${JSON.stringify(pic('slow2'))}; 0`);
    await sleep(150);
    check((await read()).pic === null, '换了地址、新图还没到：不给');
    held.splice(0).forEach((f) => f());
    hold = false;

    // ---- 4 ----
    const G = '120363012345678901@g.us';
    check(await pics(photo(pic('g')) + name('Team DACH'), oldRow(G, 'Hi', 'Lena Weber') + oldRow(G, 'Moin', 'Max Dupont')) === null, '群：不给');
    check(await pics(photo(pic('g')) + name('Team DACH'), newRow('Hi', 'Lena Weber')) === null, '群里只有一个人说过话（新编号）：不给');
    check(await pics(photo(pic('emma')) + name(EMMA.n), oldRow(`${EMMA.d}@c.us`, 'Hallo Emma', 'Shop', true)) === null, '只有自己发的消息：不给');

    // ---- 5 ----
    let clock = 1_800_000_000_000;
    const sent = [];
    const logs = [];
    const safe = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (t) => Buffer.from(t).reverse(), decryptString: (b) => Buffer.from(b).reverse().toString() };
    const avatars = new AvatarSync({
      file: path.join(home, 'avatar-sent.json'), safeStorage: safe, now: () => clock, log: (s) => logs.push(s), on: () => true,
      isCustomer: async () => 'yes', fetch: (id, url, o) => accs[id].ses.fetch(url, o), shrink: makeShrink(nativeImage, SHRINK),
      call: async (body) => { sent.push(body); return { ok: true, status: 200, json: { ok: true, status: 'stored' } }; },
    });
    const queue = { since: () => 0, add: () => true, skip: () => {}, skipNoTime: () => {} };
    const reader = new WebReader();
    const idle = () => until(() => !avatars.running && !avatars.q.length);
    // 照 main.js 的 crmReadWeb：读、查号码、交给头像；这次读在上次之后 ms 毫秒
    const look = async (acc, ms) => {
      clock += ms;
      const x = await read();
      const got = await collectRead({ accId: acc, r: x, reader, queue, peerNumber: (p) => webPeerNumber(wc, acc, p) });
      avatars.see(acc, got.peer, x.pic);
      await idle();
      return got.peer;
    };
    await show(photo(pic('emma')) + name(EMMA.n), emmaRows());
    await drawn();
    hits.length = 0;
    accs['1'].proxy.hosts.length = 0;
    accs['2'].proxy.hosts.length = 0;
    check(await look('2', 0) === EMMA.d, '号码按对话查到');
    await look('2', 9000);
    check(sent.length === 0 && hits.length === 0, '10 秒内读到第二次：不下载、不传');
    await look('2', 15000);
    check(sent.length === 1 && sent[0].peer === EMMA.d, `隔 10 秒以上：传了（${logs.join(' / ')}）`);
    check(hits.length === 1 && hits[0].ua === 'acct-2' && !hits[0].origin && accs['2'].proxy.hosts.some((h) => h.endsWith('.cdn.whatsapp.net')) && !accs['1'].proxy.hosts.length, '下载走这个号自己的会话和代理，不带 Origin');
    const jpg = Buffer.from(sent[0].image.replace('data:image/jpeg;base64,', ''), 'base64');
    const size = imageSize(jpg);
    check(size && size.type === 'jpeg' && size.width === 192 && size.height === 192 && jpg.length <= 60 * 1024, `缩成 192 的 JPEG（${JSON.stringify(size)}，${jpg.length} 字节）`);
    const big = imageSize(makeShrink(nativeImage)(PNG));
    check(big && big.width === 640, '识图用的缩图照旧（长边 1024 以内不缩）');

    // ---- 6 ----
    await set('#main header [data-testid]', `<span dir="auto" title="${OLIVER.n}">${OLIVER.n}</span>`);
    await set('#main [role=application]', oldRow(`${OLIVER.d}@c.us`, 'Hello, any news?', OLIVER.n));
    check(await look('2', 15000) === OLIVER.d, '切到了 Oliver');
    await look('2', 15000);
    await look('2', 15000);
    check(sent.length === 1, '图还是上一个人的：不传');
    await show(photo(pic('oliver')) + name(OLIVER.n), oldRow(`${OLIVER.d}@c.us`, 'Hello, any news?', OLIVER.n));
    await drawn();
    await look('2', 15000);
    check(sent.length === 1, '换成他的图：第一次先不传');
    await look('2', 15000);
    check(sent.length === 2 && sent[1].peer === OLIVER.d, '第二次才传');

    // ---- 7（新编号、没存名字的客户：标题就是号码）----
    await show(photo(pic('uk')) + name('+44 7700 900123'), newRow('Hello, are you open today?', '+44 7700 900123'));
    await drawn();
    moved = true;
    hits.length = 0;
    check(await look('2', 15000) === '447700900123', '新编号：号码从标题来');
    await look('2', 15000);
    check(sent.length === 2 && hits.length === 1 && hits[0].host !== 'elsewhere.example', `要跳到别处：不跟过去、不传（${hits.map((h) => h.host).join()}）`);
    check(logs.length > 0 && !/whatsapp\.net|elsewhere|\d{6,}|Emma|Oliver/.test(logs.join()), `日志没有地址、号码、名字（${logs.join(' / ')}）`);
    // 默认图标是图片时也不下载
    moved = false;
    await show(photo('https://static.whatsapp.net/rsrc.php/default.png') + name(EMMA.n), emmaRows());
    await drawn();
    hits.length = 0;
    clock += 8 * 24 * 3600 * 1000;
    await look('2', 0);
    await look('2', 15000);
    check(hits.length === 0 && sent.length === 2 && logs.at(-1).endsWith('host'), 'static.whatsapp.net 的默认图：不下载');
    win.destroy();
  } catch (e) {
    failed += 1;
    console.error('失败：', e && e.stack);
  }
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 会话还占着文件 */ }
  console.error(failed ? `${failed} 项没过` : '客户头像（页面）自检通过');
  app.exit(failed ? 1 : 0);
});
