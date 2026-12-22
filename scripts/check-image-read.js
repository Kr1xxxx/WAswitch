// 自检：识图（src/image-read.js、web-image.js、wa-page.js 的图片标记和 paintImages）。
// 用模仿 WhatsApp 的本地测试页（真实结构：data-id 在外层、气泡尾巴、隐藏的发件人标签、@lid 会话；假号码、德国客户）、
// 假的媒体服务器（按 WhatsApp 的办法用图片的钥匙加密的 JPEG）和按接口约定写的假来财（POST /api/device/ai/image），不联网、不用账号。
// 查：
//   1. 读页面：客户的图片带 img（没说明文字的 text 是空的，有说明文字的照常），自己发的、表情、引用里的图、视频不算
//   2. 下载：在存储里找到这一条、按图片的钥匙解密出 JPEG；贴纸（存储里不是图片）不下载；钥匙不对、解出来不是图片都算读不到；太早的不下载
//   3. 识图：先只发 sha，来财说没见过（need_image）再发图片（长边不超过 1024 的 JPEG，sha 对得上）；结果记在本机，重开还在、不再问；
//      别的消息里同一张图来财按 sha 直接给（不再发图片）；自己发的、超过 31 天的不问；一次最多 10 张、从新到旧
//   4. 来财关了识图（off）：不再问；本月额度用完（budget）：这个月不再问，下个月再问；来财说这张没看成（ai_failed）：隔 1 分钟、10 分钟各再试一次，之后不再试；
//      来财连不上、超时、太频繁、5xx：不算图片的次数，整个队列停 1–10 分钟（听 Retry-After 的），断多久都不会把图片丢掉，也不会一直问；
//      图片太大（too_large）不再试；没登录团队不问
//      删掉一个号：它的结果从记录文件里去掉，正在看的那张晚到也不再写回去，别的号不动
//   5. 图片下面的说明块：放在气泡里、图片（或说明文字）下面；付款截图是绿色小卡片，列出金额、币种、方式、时间、交易号；读页面不把它当成消息文字；
//      WhatsApp 深色时换深色色阶；拿掉时一起拿掉
//   6. 「AI 回复」的上下文：「客户：[图片：…]」「客户：[付款截图：…]」，还没看过的是「客户：[图片]」
//   7. 没有说明文字的图片（页面上读不出时间）：按 WhatsApp 存储里的时间补进上传队列，来财才有这一条、看得到说明；贴纸、太早的不补，只补一次
//   8. 日志里没有说明文字、号码、编号；记录文件里没有图片
// 运行：xvfb-run -a -s "-screen 0 1920x1200x24" npx electron --no-sandbox scripts/check-image-read.js
// 截图（可选）：WASWITCH_SHOT_DIR=<目录> 时把说明块（浅色、深色）的截图存进去
const { app, BrowserWindow, nativeImage, session } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const wv = require('../src/web-voice');
const { fetchImage } = require('../src/web-image');
const waPage = require('../src/wa-page');
// 每次用一个新的数据目录：上次跑剩下的 model-storage（版本更高）会让下面 open(…, 1) 一直等不到结果
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'wa-image-read-')));
const crmWeb = require('../src/crm/web');
const RADIX = require('../src/colors/radix');
const { ImageStore, ImageReader, makeShrink, imgKeyOf, imageBlock, imageLine, withImageLines, cleanResult, imageSize, sizeOk, MAX_AGE_MS, JPEG_MAX, DESC_MAX, DIM_MAX, PIXELS_MAX } = require('../src/image-read');
const { keyIdOf, CrmQueue } = require('../src/crm/queue');
const { Translator } = require('../src/translate');
const { aiMsgs } = require('../src/floatcore');
const { buildReplyContext } = require('../src/reply-ai');

app.disableHardwareAcceleration();
let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'image-read-'));

const PEER = '4915112345678';
const LID = '271828182845@lid';
const K_TEXT = '0B1C2D3E4F5A6B7C8D9E0F1A2B3C4D5E';
const K_IMG = '3A5F0C2B9D8E7F6A1B2C3D4E5F6A7B8C';
const K_CAP = '4B6A1D3C0E9F8A7B2C3D4E5F6A7B8C9D';
const K_PAY = '5C7B2E4D1F0A9B8C3D4E5F6A7B8C9D0E';
const K_OWN = '6D8C3F5E2A1B0C9D4E5F6A7B8C9D0E1F';
const K_STK = '7E9D4A6F3B2C1D0E5F6A7B8C9D0E1F2A';
const K_EMO = '8F0E5B7A4C3D2E1F6A7B8C9D0E1F2A3B';
const K_QUO = '9A1F6C8B5D4E3F2A7B8C9D0E1F2A3B4C';
const K_VID = 'AB207D9C6E5F4A3B8C9D0E1F2A3B4C5D';
const K_CLK = 'CD429FBE8A7B6C5D0E1F2A3B4C5D6E7F';
const K_OLD = 'BC318EAD7F6A5B4C9D0E1F2A3B4C5D6E';

// 按 WhatsApp 的办法加密（info：图片 'WhatsApp Image Keys'）
function encrypt(data, key, info = 'WhatsApp Image Keys') {
  const { iv, cipherKey, macKey } = wv.mediaKeys(key, info);
  const c = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([c.update(data), c.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(enc).digest().subarray(0, 10);
  return Buffer.concat([enc, mac]);
}
// 一张大照片（2400×1600，有花纹，JPEG）
function photo(w, h, seed) {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const i = (y * w + x) * 4;
    buf[i] = (x * 7 + seed) & 255; buf[i + 1] = (y * 3 + seed * 5) & 255; buf[i + 2] = ((x ^ y) + seed) & 255; buf[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(buf, { width: w, height: h }).toJPEG(92);
}

const TAIL = '<span aria-hidden="true" data-icon="tail-in"><svg viewBox="0 0 8 13" width="8" height="13"><path d="M5 0H0v11z"></path></svg></span>';
const CSS = `body{margin:0;font:14px sans-serif;background:#efeae2;color:#111b21} #app{display:flex;width:1000px;height:880px} #side{width:300px} #main{width:700px;display:flex;flex-direction:column}
  .scroll{flex:1;overflow-y:auto} .r{display:flex;justify-content:flex-start;padding:2px 60px} .r.o{justify-content:flex-end}
  [data-testid="msg-container"]{background:#fff;border-radius:8px;padding:6px;max-width:330px;position:relative} .r.o [data-testid="msg-container"]{background:#d9fdd3}
  .pic{display:block;width:300px;height:200px;background:#cfd8dc;border-radius:6px} .m{display:flex;justify-content:flex-end;font-size:11px;color:#667781}
  [data-icon="tail-in"]{position:absolute;left:-8px;top:0}
  body.dark{background:#0b141a;color:#e9edef} body.dark [data-testid="msg-container"]{background:#202c33;color:#e9edef}`;
const pic = (k) => `<div role="button" aria-label="Open picture" class="x1"><img class="pic" src="blob:https://web.whatsapp.com/${k.toLowerCase()}" alt=""></div>`;
// 说明文字上的时间：昨天
const Y = new Date(Date.now() - 24 * 3600 * 1000);
const DAY = `${Y.getMonth() + 1}/${Y.getDate()}/${Y.getFullYear()}`;
const caption = (text) => `<div class="copyable-text" data-pre-plain-text="[06:29, ${DAY}] Emma Schneider: "><div><span dir="ltr" data-testid="selectable-text" class="selectable-text"><span>${text}</span></span></div></div>`;
const row = (k, inner, mine = false) => `<div role="row"><div tabindex="-1" data-id="${k}" class="x1n2onr6"><div class="_amjv"><div class="r${mine ? ' o' : ''}"><div data-testid="msg-container" class="x9f619">${mine ? '' : TAIL}${inner}<div class="m"><div data-testid="msg-meta"><span dir="auto">06:31</span>${mine ? '<span data-icon="msg-dblcheck"></span>' : ''}</div></div></div></div></div></div></div>`;
const quote = '<div data-testid="quoted-message" role="button" aria-label="引用的消息"><img src="data:image/jpeg;base64,/9j/" width="120" height="80" alt=""><span>照片</span></div>';
const EMOJI = '<img alt="👍" class="emoji" width="20" height="20" src="data:image/png;base64,iVBOR">';
const rows = [
  row(K_TEXT, caption('Guten Morgen!')),
  row(K_CLK, caption('15:03')),
  row(K_IMG, pic(K_IMG)),
  row(K_CAP, pic(K_CAP) + caption('Wie dieses hier')),
  row(K_PAY, pic(K_PAY)).replace('data-testid="msg-meta"', 'class="meta-x"').replace('06:31', '6:31 PM'), // 时间那块没有标记、12 小时制
  row(K_OWN, pic(K_OWN), true),
  row(K_STK, `<img class="pic" style="width:160px;height:160px" src="blob:https://web.whatsapp.com/${K_STK.toLowerCase()}" alt="">`),
  row(K_EMO, caption(`Super ${EMOJI}`)),
  row(K_QUO, `<div class="copyable-text" data-pre-plain-text="[06:30, ${DAY}] Emma Schneider: ">${quote}<div><span dir="ltr" class="selectable-text"><span>Und dieses?</span></span></div></div>`),
  row(K_VID, `<div role="button" aria-label="Open video">${pic(K_VID).replace('Open picture', 'Play')}<span data-icon="media-play"></span></div>`),
  row(K_OLD, pic(K_OLD)),
].join('');
const head = '<div data-testid="conversation-info-header-chat-title"><span dir="auto">Emma Schneider</span></div>';
const page = (bodyClass = '') => `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title><style>${CSS}</style></head><body class="${bodyClass}"><div id="app"><div id="side"><div id="pane-side"><div role="grid" aria-label="Chat list"><div role="row"><span dir="auto" title="Emma Schneider">Emma Schneider</span></div></div></div></div><div id="main"><header>${head}</header><div class="scroll"><div role="application">${rows}</div></div></div></div></body></html>`;

// 假来财：按接口约定。mode：normal | off | budget | fail | too_large
function fakeCloud() {
  const st = { mode: 'normal', calls: [], byId: new Map(), bySha: new Map(), auth: [] };
  const result = (k) => (k === K_PAY
    ? { kind: 'payment', desc: 'PayPal 付款完成的截图', payment: { amount: '1250.00', currency: 'USD', method: 'PayPal', time: '2026-12-20 14:32', txn: '9XK41207MB3385620' } }
    : { kind: 'photo', desc: '睫毛托盘照片，C 卷 0.07，12 mm', payment: null });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, j) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
      st.auth.push(req.headers.authorization || '');
      if (req.url !== '/api/device/ai/image' || req.method !== 'POST') return send(404, { ok: false });
      let j;
      try { j = JSON.parse(body); } catch { return send(400, { ok: false, code: 'bad' }); }
      st.calls.push({ k: j.k, peer: j.peer, team: j.team_id, sha: j.sha, v: j.v, caption: j.caption || '', image: j.image || '', bytes: body.length });
      if (st.mode === 'off') return send(403, { ok: false, code: 'off' });
      if (st.mode === 'budget') return send(429, { ok: false, code: 'budget' });
      if (st.mode === 'fail') return send(502, { ok: false, code: 'ai_failed' });
      if (st.mode === 'rate') { res.setHeader('Retry-After', String(st.retryAfter)); return send(429, { ok: false, code: 'rate', ...(st.inBody ? { retry_after_s: st.inBody } : {}) }); }
      if (st.mode === '503') return send(503, { ok: false });
      if (st.mode === 'too_large') return send(413, { ok: false, code: 'too_large' });
      if (body.length > 700 * 1024) return send(413, { ok: false, code: 'too_large' });
      const id = `${j.team_id}|${j.peer}|${j.k}`;
      if (st.byId.has(id)) return send(200, { ok: true, status: 'done', cached: true, ...st.byId.get(id) });
      if (st.bySha.has(j.sha)) { st.byId.set(id, st.bySha.get(j.sha)); return send(200, { ok: true, status: 'done', cached: true, ...st.bySha.get(j.sha) }); }
      if (!j.image) return send(200, { ok: true, status: 'need_image' });
      const m = /^data:image\/jpeg;base64,(.+)$/.exec(j.image);
      const bytes = m ? Buffer.from(m[1], 'base64') : Buffer.alloc(0);
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== j.sha) return send(400, { ok: false, code: 'bad_sha' });
      const r = result(j.k);
      st.byId.set(id, r);
      st.bySha.set(j.sha, r);
      return send(200, { ok: true, status: 'done', cached: false, ...r });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ st, server, url: `http://127.0.0.1:${server.address().port}` })));
}

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const logs = [];
  const warn = console.warn;
  const log = console.log;
  const keep = (...a) => logs.push(a.join(' '));
  console.warn = keep;

  const win = new BrowserWindow({ show: true, width: 1000, height: 900, webPreferences: { sandbox: true, contextIsolation: true } });
  const wc = win.webContents;
  const run = (code) => wc.executeJavaScript(code);
  const file = path.join(tmp, 'wa.html');
  const open = async (html) => {
    fs.writeFileSync(file, html);
    await win.loadFile(file);
    for (let i = 0; i < 100 && wc.isLoading(); i += 1) await sleep(50);
  };
  await open(page());

  // ---- 1. 读页面 ----
  const read = await waPage.readOpenChat(wc);
  const of = (k) => read.ok && read.msgs.find((m) => m.raw === k);
  check(read.ok && of(K_IMG) && of(K_IMG).img === 1 && of(K_IMG).text === '' && of(K_IMG).out === false, `客户没写说明文字的图片：img、没有文字（${JSON.stringify(of(K_IMG))}）`);
  check(of(K_PAY).img === 1 && of(K_PAY).text === '' && of(K_VID).text === '' && of(K_OWN).text === '', `气泡上的时间不当成图片、视频的文字（${JSON.stringify([of(K_PAY).text, of(K_VID).text, of(K_OWN).text])}）`);
  check(of(K_CLK) && of(K_CLK).text === '15:03', '客户自己打的「15:03」照常是文字');
  check(of(K_CAP) && of(K_CAP).img === 1 && of(K_CAP).text === 'Wie dieses hier', `带说明文字的图片：img，说明文字照常读到（${JSON.stringify(of(K_CAP))}）`);
  check(of(K_OWN) && of(K_OWN).out === true && of(K_OWN).img === undefined, '自己发的图片不算');
  check(of(K_EMO) && of(K_EMO).img === undefined && /Super/.test(of(K_EMO).text), `正文里的表情不算图片（${JSON.stringify(of(K_EMO))}）`);
  check(of(K_QUO) && of(K_QUO).img === undefined && of(K_QUO).text === 'Und dieses?', `引用了图片的回复不算图片（${JSON.stringify(of(K_QUO))}）`);
  check(of(K_VID) && of(K_VID).img === undefined, '视频不算图片');
  check(of(K_TEXT) && of(K_TEXT).img === undefined && of(K_TEXT).text === 'Guten Morgen!', '文字消息不变');
  check(of(K_STK) && of(K_STK).img === 1, '贴纸页面上看着像图片（下载前按存储认出来）');

  // ---- 2. 下载 ----
  const now = Date.now();
  const mediaKey = crypto.randomBytes(32);
  const big = photo(2400, 1600, 3);
  const payJpg = photo(900, 1600, 9);
  const files = new Map([[K_IMG, encrypt(big, mediaKey)], [K_CAP, encrypt(photo(1200, 900, 5), mediaKey)], [K_PAY, encrypt(payJpg, mediaKey)],
    [K_OLD, encrypt(photo(400, 300, 1), mediaKey)], [K_STK, encrypt(Buffer.from('RIFF0000WEBPVP8 sticker'), mediaKey)]]);
  const fetched = [];
  const okFetch = async (url) => {
    fetched.push(url);
    const k = /\/([0-9A-F]{32})\.enc/.exec(url);
    const body = k && files.get(k[1]);
    return body ? new Response(new Uint8Array(body)) : new Response(null, { status: 404 });
  };
  const mk = JSON.stringify([...mediaKey]);
  const rec = (k, x) => `s.put(Object.assign({ id: 'false_${LID}_${k}', type: 'image', mimetype: 'image/jpeg', mediaKey: new Uint8Array(${mk}), directPath: '/v/t62.7118-24/${k}.enc', t: ${Math.round(now / 1000) - 3600}, caption: 'SECRETCAPTION' }, ${JSON.stringify(x || {})}));`;
  await run(`new Promise((ok, bad) => {
    const r = indexedDB.open('model-storage', 1);
    r.onerror = () => bad(r.error);
    r.onblocked = () => bad(new Error('blocked'));
    r.onupgradeneeded = () => { r.result.createObjectStore('message', { keyPath: 'id' }); };
    r.onsuccess = () => {
      const tx = r.result.transaction('message', 'readwrite');
      const s = tx.objectStore('message');
      s.put({ id: 'false_${LID}_${K_TEXT}', type: 'chat', body: 'Guten Morgen!' });
      ${rec(K_IMG)} ${rec(K_CAP)} ${rec(K_PAY)}
      ${rec(K_OLD, { t: Math.round((now - 60 * 24 * 3600 * 1000) / 1000) })}
      ${rec(K_STK, { type: 'sticker', mimetype: 'image/webp' })}
      tx.oncomplete = () => { r.result.close(); ok(true); };
      tx.onerror = () => bad(tx.error);
    };
  })`);
  const before = await run('document.documentElement.outerHTML');
  const since = now - MAX_AGE_MS;
  let r = await fetchImage(wc, okFetch, K_IMG, { accId: 'a1', since });
  check(r.ok && r.data.equals(big), `按图片的钥匙解密出原来的 JPEG（${r.ok ? r.data.length : r.code}）`);
  check(fetched[0] === `https://mmg.whatsapp.net/v/t62.7118-24/${K_IMG}.enc`, '只去 WhatsApp 媒体服务器下载');
  let n0 = fetched.length;
  r = await fetchImage(wc, okFetch, K_STK, { accId: 'a1', since });
  check(r.kind === 'notimage' && fetched.length === n0, `贴纸（存储里不是图片）：不下载（${r.code}）`);
  r = await fetchImage(wc, okFetch, K_OLD, { accId: 'a1', since });
  check(r.kind === 'old' && fetched.length === n0, `超过 31 天的图片：不下载（${r.code}）`);
  r = await fetchImage(wc, okFetch, K_TEXT, { accId: 'a1', since });
  check(r.kind === 'notimage', `存储里是文字消息（链接预览之类）：不是图片（${r.code}）`);
  r = await fetchImage(wc, async () => new Response(new Uint8Array(encrypt(big, mediaKey, 'WhatsApp Audio Keys'))), K_IMG, { accId: 'a1', since });
  check(r.kind === 'badfile' && r.code === 'W3 bad_mac', `用语音的钥匙加密的：校验不过（${r.code}）`);
  r = await fetchImage(wc, async () => new Response(new Uint8Array(encrypt(Buffer.from('not an image, just some text here'), mediaKey))), K_IMG, { accId: 'a1', since });
  check(r.kind === 'badfile' && r.code === 'W3 not_image', `解出来不是图片：读不到（${r.code}）`);
  r = await fetchImage(wc, async () => new Response(null, { status: 410 }), K_IMG, { accId: 'a1', since });
  check(r.kind === 'expired', '链接过期：expired');
  check(await run('document.documentElement.outerHTML') === before, '下载前后页面 HTML 完全相同');
  check(wv.imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])) === 'png' && wv.imageType(Buffer.from('RIFF0000WEBPVP8 ')) === 'webp' && wv.imageType(Buffer.from('GIF89a000000')) === '', '认得出 JPEG、PNG、WEBP，别的不认');

  // 只连 mmg.whatsapp.net：地址自己拼；别的主机、端口、http、怪路径都不下
  n0 = fetched.length;
  const evilKeys = [{ url: 'https://evil.example/v/x.enc' }, { url: 'https://media-fra3-1.cdn.whatsapp.net/v/x.enc' }, { url: 'https://mmg.whatsapp.net:8443/v/x.enc' },
    { url: 'http://mmg.whatsapp.net/v/x.enc' }, { url: 'https://u@mmg.whatsapp.net/v/x.enc' }, { directPath: '//evil.example/x' }, { directPath: '/v//evil.example/x' }, { directPath: '/v/x@evil.example' },
    { directPath: 'https://evil.example/x' }, { directPath: '/v/x\\evil' }, { directPath: `/${'a'.repeat(600)}` }];
  const evilRes = [];
  for (const k of evilKeys) evilRes.push((await wv.download(okFetch, { ...k, mediaKey: mediaKey.toString('base64') }, { image: true })).why);
  check(evilRes.every((w) => w === 'bad_host') && fetched.length === n0, `别的主机、端口、http、带用户名、怪路径：不下（${evilRes.join(',')}）`);
  check(wv.mediaUrl({ directPath: '/v/x.enc?ccb=11-4&oh=01_Q5&oe=67&_nc_sid=5e03e0&mms3=true', url: 'https://evil.example/' }) === 'https://mmg.whatsapp.net/v/x.enc?ccb=11-4&oh=01_Q5&oe=67&_nc_sid=5e03e0&mms3=true'
    && wv.mediaUrl({ url: 'https://mmg.whatsapp.net/v/x.enc?ccb=1' }) === 'https://mmg.whatsapp.net/v/x.enc?ccb=1', '有 directPath 用它（主机永远是 mmg.whatsapp.net）；只有 url 时要正好是 mmg.whatsapp.net');
  // 不跟随跳转：真的会话 fetch，本机服务器回 302 跳到别处，跳转的目标收不到请求
  const hits = [];
  const jump = http.createServer((req, res) => { hits.push(req.url); if (req.url.startsWith('/v/')) { res.writeHead(302, { Location: '/elsewhere' }); res.end(); } else res.end('x'); });
  await new Promise((ok) => jump.listen(0, '127.0.0.1', ok));
  const jumpFetch = (url, o) => session.defaultSession.fetch(url.replace('https://mmg.whatsapp.net', `http://127.0.0.1:${jump.address().port}`), o);
  r = await fetchImage(wc, jumpFetch, K_IMG, { accId: 'a1', since });
  jump.close();
  check(r.kind === 'network' && hits.length === 1 && !hits.includes('/elsewhere'), `服务器要跳转：不跟（${r.code}，${hits.join(' ')}）`);
  // 下载上限 12 MB（语音是 16 MB）：Content-Length 说超过就不读；没写长度的边读边数
  const tiny = encrypt(photo(64, 48, 2), mediaKey);
  let bodyRead = 0;
  const lenFetch = async () => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(wv.IMAGE_MAX_BYTES + 1) }),
    body: { getReader: () => { bodyRead += 1; return new Response(new Uint8Array(tiny)).body.getReader(); }, cancel: async () => {} } });
  r = await fetchImage(wc, lenFetch, K_IMG, { accId: 'a1', since });
  check(r.kind === 'badfile' && r.code === 'W3 too_big', `Content-Length 超过 12 MB：不下（${r.code}）`);
  const chunk = 1024 * 1024;
  const streamFetch = async () => {
    let sentBytes = 0;
    return new Response(new ReadableStream({ pull(c) { if (sentBytes > wv.IMAGE_MAX_BYTES) { c.close(); return; } const n = Math.min(chunk, wv.IMAGE_MAX_BYTES + 1 - sentBytes) || 1; sentBytes += n; c.enqueue(new Uint8Array(n)); } }));
  };
  r = await fetchImage(wc, streamFetch, K_IMG, { accId: 'a1', since });
  check(wv.IMAGE_MAX_BYTES === 12 * 1024 * 1024 && wv.IMAGE_MAX_BYTES < wv.MAX_BYTES && r.kind === 'badfile' && r.code === 'W3 too_big', `没写长度、读到超过 12 MB：停（${r.code}）`);
  r = await fetchImage(wc, async () => new Response(new Uint8Array(tiny)), K_IMG, { accId: 'a1', since });
  check(r.ok && bodyRead === 0, '上限以内照常下；Content-Length 超过的那次没读内容');

  // ---- 3. 识图 ----
  const cloud = await fakeCloud();
  const translator = new Translator({ dir: tmp, fetch: (u, o) => fetch(u, o), cloud: () => ({ server: cloud.url, token: 'device-token-1' }) });
  const shrink = makeShrink(nativeImage);
  const small = shrink(big);
  const sz = nativeImage.createFromBuffer(small).getSize();
  check(small && wv.imageType(small) === 'jpeg' && Math.max(sz.width, sz.height) === 1024 && small.length < 500 * 1024, `缩图：长边 1024 的 JPEG（${sz.width}×${sz.height}，${Math.round(small.length / 1024)} KB）`);
  check(shrink(Buffer.from('nope')) === null, '解不开的图片：不发');
  // 解码前先看文件头里的宽高：太大的（解压炸弹）、认不出的不解
  const png = (w, h) => { const b = Buffer.alloc(64); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
  const jpgHead = (w, h, sof = 0xc0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), Buffer.from([0xff, 0xff, sof, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]), Buffer.alloc(16)]);
  const webpX = (w, h) => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write('VP8X', 12, 'latin1'); b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3); return b; };
  const webpL = (w, h) => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write('VP8L', 12, 'latin1'); b[20] = 0x2f; b.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21); return b; };
  const webpLossy = (w, h) => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write('VP8 ', 12, 'latin1'); b[23] = 0x9d; b[24] = 0x01; b[25] = 0x2a; b.writeUInt16LE(w, 26); b.writeUInt16LE(h, 28); return b; };
  const realPng = nativeImage.createFromBuffer(photo(321, 123, 4)).toPNG();
  // 两张真的 1×1 WEBP（无损 VP8L、有损 VP8；nativeImage 不解 WEBP，宽高按格式说明核对）
  const realWebp = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
  const realWebpLossy = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
  const sizes = [imageSize(big), imageSize(realPng), imageSize(realWebp), imageSize(realWebpLossy), imageSize(png(16000, 16000)), imageSize(jpgHead(20000, 300)), imageSize(jpgHead(640, 480, 0xc2)),
    imageSize(webpX(16000, 9000)), imageSize(webpL(16384, 2)), imageSize(webpLossy(800, 600))].map((d) => (d ? `${d.type} ${d.width}x${d.height}` : 'null'));
  check(JSON.stringify(sizes) === JSON.stringify(['jpeg 2400x1600', 'png 321x123', 'webp 1x1', 'webp 1x1', 'png 16000x16000', 'jpeg 20000x300', 'jpeg 640x480', 'webp 16000x9000', 'webp 16384x2', 'webp 800x600']),
    `从文件头读出宽高，不解码（${sizes.join(' / ')}）`);
  const sosFirst = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08]), Buffer.alloc(30)]);
  check(imageSize(sosFirst) === null && imageSize(Buffer.from('GIF89a' + '0'.repeat(30))) === null && imageSize(Buffer.alloc(40)) === null && imageSize(png(0, 10)) === null, '读不出宽高的（GIF、乱的、宽是 0、先碰到图像数据的 JPEG）：不认');
  const decoded = [];
  const spy = { createFromBuffer: (b) => { decoded.push(b.length); return nativeImage.createFromBuffer(b); } };
  const spyShrink = makeShrink(spy);
  const bombs = [png(16000, 16000), png(DIM_MAX + 1, 10), png(6000, 5000), jpgHead(20000, 20000), jpgHead(300, DIM_MAX + 1, 0xc2), webpX(16000, 16000), webpL(16384, 16384), sosFirst, Buffer.from('GIF89a' + '0'.repeat(30))];
  check(bombs.every((b) => spyShrink(b) === null) && decoded.length === 0, `宽或高超过 ${DIM_MAX}、超过 ${PIXELS_MAX / 1e6} MP、认不出格式的：不解码（解了 ${decoded.length} 张）`);
  check(sizeOk(png(4096, 4096)) && sizeOk(png(DIM_MAX, 2000)) && !sizeOk(png(5000, 5000)) && spyShrink(realPng) && decoded.length === 1, 'WhatsApp 高清图（长边 4096）照常解');
  // 发给来财的 JPEG 最多 500 KB：缩一次还大就缩到 768、质量 60；还大就不发
  const fakeImg = (sizes1) => { const calls = []; return { calls, ni: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 2000, height: 1000 }), resize: (o) => { calls.push(`resize ${o.width || o.height}`); return { toJPEG: (q) => { calls.push(`jpeg ${q}`); return Buffer.alloc(sizes1[q]); } }; } }) } }; };
  let fi = fakeImg({ 80: JPEG_MAX + 1, 60: JPEG_MAX });
  let out = makeShrink(fi.ni)(big);
  check(out && out.length === JPEG_MAX && fi.calls.join(',') === 'resize 1024,jpeg 80,resize 768,jpeg 60', `缩完超过 500 KB：再缩到 768、质量 60（${fi.calls.join(',')}）`);
  fi = fakeImg({ 80: JPEG_MAX + 1, 60: JPEG_MAX + 1 });
  out = makeShrink(fi.ni)(big);
  check(out === null, '再缩还超过 500 KB：不发');
  fi = fakeImg({ 80: 1000, 60: 1000 });
  check(makeShrink(fi.ni)(big).length === 1000 && fi.calls.join(',') === 'resize 1024,jpeg 80', '不超过：缩一次就发');
  let clock = now;
  const results = [];
  const makeReader = (storeFile, extra = {}) => new ImageReader({
    store: new ImageStore(storeFile, { now: () => clock }),
    call: (body) => translator.callCloud('ai/image', body, AbortSignal.timeout(10000), { max: 64 * 1024 }),
    shrink, now: () => clock, onResult: (a, k) => results.push(`${a}|${k}`), log: keep, ...extra,
  });
  const storeFile = path.join(tmp, 'image-read.json');
  const reader = makeReader(storeFile);
  const peerInfo = { chat: '', title: 'Emma Schneider', group: false, digits: PEER };
  const items = crmWeb.imageItems(read, peerInfo, now);
  check(items.length === 5 && !items.some((x) => x.mid.endsWith(K_OWN)) && items.every((x) => x.peer === PEER) && items.find((x) => x.dataId === K_CAP).timeKnown, `排给识图的：客户的 5 张（含贴纸、页面上没有时间的旧图，存储里再筛），没有自己发的（${items.map((x) => x.mid.slice(-4)).join(',')}）`);
  // 和上传队列里的同一条：消息编号、号码一样
  const queued = crmWeb.webItem({ ...of(K_CAP), t: { y: 2026, mo: 11, d: 11, h: 6, mi: 29, ambig: false, at: now - 1000, altAt: null } }, 0, now, 'Emma Schneider', peerInfo);
  check(queued && queued.item && imgKeyOf(queued.item.mid) === K_CAP && queued.item.peer === PEER && imgKeyOf(items.find((x) => x.dataId === K_CAP).mid) === K_CAP, '消息编号、号码和上传到来财的那条一样');
  const jobsOf = (list, acc = 'a1') => list.map((it) => ({ accId: acc, k: imgKeyOf(it.mid), teamId: 7, peer: it.peer, at: it.at, caption: it.caption,
    get: () => fetchImage(wc, okFetch, it.dataId, { accId: acc, since: clock - MAX_AGE_MS }) }));
  check(reader.want(jobsOf(items)) === 5, '5 张排进去');
  check(await reader.idle('a1', [K_IMG, K_CAP, K_PAY, K_STK, K_OLD], 20000), '看完了');
  const callsOf = (k) => cloud.st.calls.filter((c) => c.k === k);
  const ci = callsOf(K_IMG);
  check(ci.length === 2 && !ci[0].image && ci[1].image.startsWith('data:image/jpeg;base64,') && ci[0].sha === ci[1].sha && /^[0-9a-f]{64}$/.test(ci[0].sha), `先只发 sha，来财说没见过再发图片（${ci.map((c) => (c.image ? 'image' : 'sha')).join(' → ')}）`);
  const sent = ci[1] ? nativeImage.createFromDataURL(ci[1].image).getSize() : { width: 0, height: 0 };
  check(Math.max(sent.width, sent.height) <= 1024 && ci[1].bytes < 700 * 1024, `发过去的图片：长边不超过 1024（${sent.width}×${sent.height}，请求 ${Math.round((ci[1] || {}).bytes / 1024)} KB）`);
  check(ci[0].v === 1 && ci[0].team === 7 && ci[0].peer === PEER && cloud.st.auth.every((a) => a === 'Bearer device-token-1'), '带着 v: 1、团队号、对方号码、设备令牌');
  check(callsOf(K_CAP)[0] && callsOf(K_CAP)[0].caption === 'Wie dieses hier', '说明文字一起发过去');
  check(!callsOf(K_STK).length && !callsOf(K_OWN).length && !callsOf(K_OLD).length, '贴纸、自己发的、太早的：不问来财');
  const pay = reader.result('a1', K_PAY);
  check(pay && pay.kind === 'payment' && pay.payment.amount === '1250.00' && pay.payment.txn === '9XK41207MB3385620', '付款截图的几项记下了');
  check(reader.result('a1', K_IMG).desc === '睫毛托盘照片，C 卷 0.07，12 mm' && results.includes(`a1|${K_IMG}`), '结果记下了，通知界面重画');
  check(reader.notImage('a1', K_STK), '贴纸记成「不是图片」');
  reader.deps.store.flush();
  const saved = fs.readFileSync(storeFile, 'utf8');
  check(saved.length < 4000 && !/data:image|base64|\/9j\//.test(saved) && !saved.includes(PEER), `记录文件里没有图片、没有号码（${saved.length} 字节）`);
  // 同一张图再读到：本机记着，不再问；重开软件也一样
  let calls0 = cloud.st.calls.length;
  check(reader.want(jobsOf(items)) === 0 && cloud.st.calls.length === calls0, '看过的、贴纸、太早的：这次运行不再问');
  const reader2 = makeReader(storeFile);
  check(reader2.want(jobsOf(items.filter((x) => ![K_STK, K_OLD].includes(x.dataId)))) === 0 && reader2.result('a1', K_PAY).payment.method === 'PayPal', '重开软件：记着的结果还在，不再问');
  // 别的号收到同一张图（转发）：来财按 sha 给，不再发图片
  const reader3 = makeReader(path.join(tmp, 'other.json'));
  reader3.want(jobsOf(items.filter((x) => x.dataId === K_IMG), 'a9'));
  await reader3.idle('a9', [K_IMG], 20000);
  const dup = cloud.st.calls.slice(calls0);
  check(dup.length === 1 && !dup[0].image && reader3.result('a9', K_IMG) && reader3.result('a9', K_IMG).kind === 'photo', `同一张图：来财按 sha 直接给，不再发图片（${dup.length} 次）`);
  // 没有说明文字的图片：页面上读不出时间，读对话时进不了上传队列；用 main.js 里真的 webImagesWant 跑一遍，按存储里的时间补进去
  {
    const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    const queue = new CrmQueue({ dir: fs.mkdtempSync(path.join(tmp, 'q-')), now: () => now - 5 * 24 * 3600 * 1000, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
      safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (x) => Buffer.from(x), decryptString: (b) => b.toString() } });
    queue.enable('5');
    const got = await crmWeb.collectRead({ accId: '5', r: { ...read, title: 'Emma Schneider', group: false, oneToOne: true }, reader: new crmWeb.WebReader(), queue, now: () => now, peerNumber: async () => PEER });
    const inQueue = (k) => queue.peek('5', 50).filter((x) => x.k === k);
    check(inQueue(K_CAP).length === 1 && !inQueue(K_IMG).length, '读对话时：带说明文字的图片进上传队列，没有说明文字的读不出时间、先不进');
    const acc = { id: '5', teamId: 7, crm: true };
    const appReader = makeReader(path.join(tmp, 'app.json'));
    const want = vm.runInNewContext(`${main.slice(main.indexOf('const imageOn ='), main.indexOf('// 轻量号：后台进程下载'))}\nwebImagesWant;`, {
      imageReader: appReader, translator: { cloud: () => true }, crmOn: (a) => a.crm, crmQueue: queue, crmWeb, imgKeyOf, webImage: { fetchImage },
      session: { fromPartition: () => ({ fetch: okFetch }) }, Date, Promise,
    });
    want(acc, wc, got.images);
    check(await appReader.idle('5', [K_IMG, K_CAP, K_PAY, K_STK, K_OLD], 20000), '补传：看完了');
    const added = inQueue(K_IMG)[0];
    check(added && added.at === (Math.round(now / 1000) - 3600) * 1000 && added.peer === PEER && added.out === false && added.text === '[非文字消息]' && added.name === 'Emma Schneider' && inQueue(K_PAY).length === 1,
      `没有说明文字的图片：按存储里的时间补进上传队列（${JSON.stringify(added && { at: added.at, text: added.text })}）`);
    check(!inQueue(K_STK).length && !inQueue(K_OLD).length && inQueue(K_CAP).length === 1, '贴纸、太早的不补；带说明文字的不重复');
    // 重开软件后再读到（没记结果）：队列记着，不重复补
    const total = queue.peek('5', 50).length;
    const wantWith = (q, fetch, a, reader) => vm.runInNewContext(`${main.slice(main.indexOf('const imageOn ='), main.indexOf('// 轻量号：后台进程下载'))}\nwebImagesWant;`, {
      imageReader: reader, translator: { cloud: () => true }, crmOn: (x) => x.crm, crmQueue: q, crmWeb, imgKeyOf, webImage: { fetchImage }, session: { fromPartition: () => ({ fetch }) }, Date, Promise,
    })(a, wc, got.images.filter((x) => x.dataId === K_IMG));
    const r2 = makeReader(path.join(tmp, 'app2.json'));
    wantWith(queue, okFetch, acc, r2);
    await r2.idle('5', [K_IMG], 10000);
    check(r2.result('5', K_IMG) && queue.peek('5', 50).length === total, '再读到同一张：不重复补');
    // 图片下载不成（链接过期）：聊天记录里也该有这一条
    const newQueue = (t) => { const q = new CrmQueue({ dir: fs.mkdtempSync(path.join(tmp, 'q-')), now: () => t, safeStorage: queue.safe, timers: queue.timers }); q.enable('5'); return q; };
    const q3 = newQueue(now - 24 * 3600 * 1000), r3 = makeReader(path.join(tmp, 'app3.json'));
    wantWith(q3, async () => new Response(null, { status: 410 }), acc, r3);
    await r3.idle('5', [K_IMG], 10000);
    check(!r3.result('5', K_IMG) && q3.peek('5', 5).length === 1, '图片下载不成：消息照样补进去');
    // 排进去以后这个号不再同步到来财：不补
    const q4 = newQueue(now - 24 * 3600 * 1000), r4 = makeReader(path.join(tmp, 'app4.json')), acc4 = { ...acc };
    wantWith(q4, okFetch, acc4, r4);
    acc4.crm = false;
    await r4.idle('5', [K_IMG], 10000);
    check(!q4.peek('5', 5).length, '看的时候这个号已经不同步到来财：不补');
    const it = got.images.find((x) => x.dataId === K_IMG);
    check(!crmWeb.queueImage(newQueue(now), '5', it, now - 3600 * 1000, now), '开始同步之前的图片：不补');
    check(!crmWeb.queueImage(newQueue(now - 1000), '5', it, now + 3600 * 1000, now), '存储里的时间在将来（不可信）：不补');
  }
  // 自己发的、超过 31 天的、号码不对的、没有团队号的：不排
  const one = jobsOf(items.filter((x) => x.dataId === K_IMG), 'a2')[0];
  check(makeReader(path.join(tmp, 'x.json')).want([{ ...one, at: now - MAX_AGE_MS - 1000 }, { ...one, peer: '' }, { ...one, teamId: 0 }]) === 0, '超过 31 天、没有号码、没有团队号：不排');
  // 一次最多 10 张，从新到旧
  calls0 = cloud.st.calls.length;
  const many = makeReader(path.join(tmp, 'many.json'));
  const order = [];
  const manyJobs = Array.from({ length: 12 }, (_, i) => ({ accId: 'a3', k: `MANY${String(i).padStart(4, '0')}`, teamId: 7, peer: PEER, at: now - (12 - i) * 1000,
    get: async () => { order.push(i); return { ok: true, data: photo(64, 64, i) }; } }));
  check(many.want(manyJobs) === 10, '一次读对话最多排 10 张');
  await many.idle('a3', manyJobs.map((j) => j.k), 20000);
  check(JSON.stringify(order) === JSON.stringify([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]), `从新到旧一张张看（${order.join(',')}）`);

  // 说明最多 80 字、付款每项最多 60 字（来财给多了也截掉），存进本机、再读出来也一样
  const longRes = cleanResult({ kind: 'payment', desc: '长'.repeat(200), payment: { amount: '9'.repeat(100), currency: 'USD', method: 'x'.repeat(100), time: null, txn: null } });
  check(DESC_MAX === 80 && longRes.desc.length === 80 && longRes.payment.amount.length === 60 && longRes.payment.method.length === 60, `说明截到 ${longRes.desc.length} 字，付款每项截到 ${longRes.payment.amount.length} 字`);
  const capStore = new ImageStore(path.join(tmp, 'cap.json'));
  capStore.put('a1', 'LONGDESC01', { kind: 'photo', desc: `${'图'.repeat(150)}`, payment: null });
  capStore.flush();
  check(new ImageStore(path.join(tmp, 'cap.json')).get('a1', 'LONGDESC01').desc.length === 80, '存下来的说明也只有 80 字');
  // 消息编号是「__proto__」（imgKeyOf 认它是合法编号）：照样存得下、读得出，不改到原型上
  check(imgKeyOf === keyIdOf && imgKeyOf('__proto__') === '__proto__', '消息编号直接用上传队列的 keyIdOf');
  const protoFile = path.join(tmp, 'proto.json');
  const ps = new ImageStore(protoFile);
  ps.put('a1', '__proto__', { kind: 'photo', desc: '睫毛盒子', payment: null });
  ps.put('__proto__', 'NORMAL0001', { kind: 'photo', desc: '睫毛盒子', payment: null });
  ps.flush();
  const ps2 = new ImageStore(protoFile);
  check(ps.get('a1', '__proto__') && ps.get('a1', '__proto__').desc === '睫毛盒子' && ps2.get('a1', '__proto__') && ps2.get('__proto__', 'NORMAL0001') && ps2.get('a1', 'constructor') === null && ({}).desc === undefined,
    '编号是 __proto__：存得下，重开还在，不污染原型');
  calls0 = cloud.st.calls.length;
  const protoReader = makeReader(path.join(tmp, 'proto-reader.json'));
  const protoJob = { accId: 'a5', k: '__proto__', teamId: 7, peer: PEER, at: now - 1000, get: async () => ({ ok: true, data: photo(64, 64, 77) }) };
  protoReader.want([protoJob]);
  await protoReader.idle('a5', ['__proto__'], 10000);
  check(protoReader.result('a5', '__proto__') && protoReader.want([protoJob]) === 0, `编号是 __proto__ 的图：看完记下，不再问（问了 ${cloud.st.calls.length - calls0} 次）`);

  // ---- 4. 关了、额度、出错、太大、没登录 ----
  const fresh = (name, i, acc = 'b1') => ({ accId: acc, k: `${name}${String(i).padStart(4, '0')}`, teamId: 7, peer: PEER, at: clock - 1000 - i, get: async () => ({ ok: true, data: photo(80, 60, i + 20) }) });
  cloud.st.mode = 'off';
  calls0 = cloud.st.calls.length;
  const off = makeReader(path.join(tmp, 'off.json'));
  off.want([fresh('OFF', 1), fresh('OFF', 2), fresh('OFF', 3)]);
  await off.idle('b1', ['OFF0001', 'OFF0002', 'OFF0003'], 10000);
  check(cloud.st.calls.length - calls0 === 1 && off.want([fresh('OFF', 4)]) === 0, `来财关了识图：问了一次就停，之后不再排（${cloud.st.calls.length - calls0} 次）`);
  cloud.st.mode = 'budget';
  calls0 = cloud.st.calls.length;
  const bud = makeReader(path.join(tmp, 'budget.json'));
  bud.want([fresh('BUD', 1), fresh('BUD', 2)]);
  await bud.idle('b1', ['BUD0001', 'BUD0002'], 10000);
  check(cloud.st.calls.length - calls0 === 1 && bud.want([fresh('BUD', 3)]) === 0, '本月额度用完：停下，这个月不再排');
  const d0 = new Date(clock);
  clock = new Date(d0.getFullYear(), d0.getMonth() + 1, 2, 12).getTime();
  cloud.st.mode = 'normal';
  check(bud.want([fresh('BUD', 4)]) === 1, '到了下个月：又排了');
  await bud.idle('b1', ['BUD0004'], 10000);
  clock = now;
  cloud.st.mode = 'fail';
  calls0 = cloud.st.calls.length;
  const bad = makeReader(path.join(tmp, 'fail.json'));
  const job = fresh('FAIL', 1);
  const tries = [];
  for (const step of [0, 1000, 59 * 1000, 2000, 9 * 60 * 1000, 60 * 1000, 60 * 60 * 1000]) {
    clock += step;
    const q = bad.want([{ ...job, at: clock - 1000 }]);
    if (q) await bad.idle('b1', [job.k], 10000);
    tries.push(q);
  }
  check(JSON.stringify(tries) === JSON.stringify([1, 0, 1, 0, 0, 1, 0]) && cloud.st.calls.length - calls0 === 3, `来财说这张没看成：隔 1 分钟、10 分钟各再试一次，之后不再试（${tries.join(',')}）`);
  clock = now;
  cloud.st.mode = 'too_large';
  calls0 = cloud.st.calls.length;
  const large = makeReader(path.join(tmp, 'large.json'));
  large.want([fresh('BIG', 1)]);
  await large.idle('b1', ['BIG0001'], 10000);
  clock += 60 * 60 * 1000;
  check(large.want([{ ...fresh('BIG', 1), at: clock - 1000 }]) === 0 && cloud.st.calls.length - calls0 === 1, '图片太大：不再试');
  clock = now;
  cloud.st.mode = 'normal';
  const nologin = new Translator({ dir: tmp, fetch: (u, o) => fetch(u, o), cloud: () => null });
  calls0 = cloud.st.calls.length;
  const nl = new ImageReader({ store: new ImageStore(path.join(tmp, 'nl.json')), call: (body) => nologin.callCloud('ai/image', body), shrink, log: keep });
  nl.want([fresh('NL', 1)]);
  await nl.idle('b1', ['NL0001'], 10000);
  check(cloud.st.calls.length === calls0 && !nl.result('b1', 'NL0001') && nl.want([fresh('NL', 1)]) === 1, '没登录团队：不发，也不记失败（登录后再排）');
  await nl.idle('b1', ['NL0001'], 10000);

  // 来财用不了：图片不丢，也不一直问。打开的对话每 15 秒读一次，断 1 小时，恢复后再读 15 分钟
  {
    let asked = 0;
    let down = null;
    const ok = (body) => (body.image ? { ok: true, status: 200, json: { ok: true, status: 'done', kind: 'photo', desc: '睫毛盒子' } } : { ok: true, status: 200, json: { ok: true, status: 'need_image' } });
    for (const [name, answer] of [
      ['连不上', () => { throw { kind: 'network' }; }],
      ['超时', () => { throw { kind: 'timeout' }; }],
      ['90 秒到点被掐断', () => { throw { kind: 'cancel' }; }],
      ['503', () => ({ ok: false, status: 503, json: null, retryAfter: null })],
      ['429，要等 2 分钟', () => ({ ok: false, status: 429, json: { ok: false, code: 'rate' }, retryAfter: 120000 })],
    ]) {
      clock = now;
      asked = 0;
      down = answer;
      const r5 = new ImageReader({ store: new ImageStore(path.join(tmp, 'outage.json'), { now: () => clock }), now: () => clock, log: keep, shrink: () => Buffer.from('jpg'),
        call: async (body) => { asked += 1; return down ? down() : ok(body); } });
      r5.deps.store.saveSoon = () => {};
      const five = [1, 2, 3, 4, 5].map((i) => ({ ...fresh('OUT', i), at: now - i, get: async () => ({ ok: true, data: Buffer.from('x') }) }));
      const keys = five.map((j) => j.k);
      const hour = async (minutes) => { for (let t = 0; t < minutes * 60; t += 15) { r5.want(five); await r5.idle('b1', keys, 5000); clock += 15000; } };
      await hour(60);
      const during = asked;
      down = null;
      await hour(15);
      const got = keys.filter((k) => r5.result('b1', k)).length;
      check(during >= 5 && during <= (name.includes('2 分钟') ? 30 : 60) && got === 5, `来财${name}：断 1 小时只问了 ${during} 次，恢复后 5 张都看完（${got} 张）`);
    }
    // Retry-After：请求头是秒（translate.js 换成毫秒），回答里的 retry_after_s 也是秒；最少 1 分钟、最多 10 分钟
    cloud.st.mode = 'rate';
    const waits = [];
    for (const [retryAfter, inBody] of [[120, 0], [5, 0], [7200, 0], [0, 300]]) {
      clock = now;
      cloud.st.retryAfter = retryAfter;
      cloud.st.inBody = inBody;
      const r6 = makeReader(path.join(tmp, 'rate.json'));
      r6.want([fresh('RATE', 1)]);
      await r6.idle('b1', ['RATE0001'], 10000);
      waits.push((r6.pauseUntil - clock) / 1000);
    }
    check(JSON.stringify(waits) === '[120,60,600,300]', `太频繁：按来财说的等，最少 60 秒、最多 600 秒（${waits.join(',')}）`);
    // 停着的时候：等结果的马上放行；退出登录、换了人以后不用再等
    cloud.st.mode = '503';
    clock = now;
    calls0 = cloud.st.calls.length;
    const r7 = makeReader(path.join(tmp, 'reset.json'));
    r7.want([fresh('RST', 1), fresh('RST', 2)]);
    const freed = await r7.idle('b1', ['RST0001', 'RST0002'], 10000);
    const held = r7.want([fresh('RST', 3)]);
    if (r7.reset) r7.reset();
    cloud.st.mode = 'normal';
    const after = r7.want([fresh('RST', 3)]);
    await r7.idle('b1', ['RST0003'], 10000);
    check(freed && held === 0 && after === 1 && r7.result('b1', 'RST0003') && cloud.st.calls.length - calls0 === 3, `停着时不排、等的人马上放行，退出登录后重新开始（${cloud.st.calls.length - calls0} 次）`);
    // 有一张怎么问都让来财 500：别的照样看完
    clock = now;
    const r8 = new ImageReader({ store: new ImageStore(path.join(tmp, 'poison.json')), now: () => clock, log: keep, shrink: () => Buffer.from('jpg'),
      call: async (body) => (body.k === 'PSN0000' ? { ok: false, status: 500, json: null } : ok(body)) });
    r8.deps.store.saveSoon = () => {};
    const mix = [0, 1, 2, 3].map((i) => ({ ...fresh('PSN', i), k: `PSN000${i}`, at: now - i, get: async () => ({ ok: true, data: Buffer.from('x') }) }));
    for (let t = 0; t < 5 * 60; t += 15) { r8.want(mix); await r8.idle('b1', mix.map((j) => j.k), 5000); clock += 15000; }
    check(mix.slice(1).every((j) => r8.result('b1', j.k)), '有一张总让来财出错：不拦着别的图');
    // 从 WhatsApp 下载时断网：这张晚点再试，不丢，也不停别的号的
    clock = now;
    let offline = true;
    const r9 = makeReader(path.join(tmp, 'dl.json'));
    const dl = { ...fresh('DL', 1), at: now, get: async () => (offline ? { kind: 'network' } : { ok: true, data: photo(80, 60, 61) }) };
    for (let t = 0; t < 60; t += 1) { r9.want([dl]); await r9.idle('b1', [dl.k], 5000); clock += 60000; }
    const other = r9.want([{ ...fresh('DL', 2, 'b2'), at: clock }]);
    await r9.idle('b2', ['DL0002'], 10000);
    offline = false;
    for (let t = 0; t < 11; t += 1) { r9.want([dl]); await r9.idle('b1', [dl.k], 5000); clock += 60000; }
    check(other === 1 && r9.result('b2', 'DL0002') && r9.result('b1', 'DL0001'), '下载时断网 1 小时：别的号照常，连上后这张也看完');
    clock = now;
    cloud.st.mode = 'normal';
  }

  // 删掉一个号
  {
    const file = path.join(tmp, 'gone.json');
    let answer = null;
    const gone = makeReader(file, { call: (body) => (body.k === 'LATE0001' ? new Promise((ok) => { answer = ok; }) : translator.callCloud('ai/image', body, AbortSignal.timeout(10000), { max: 64 * 1024 })) });
    gone.deps.store.put('c1', 'KEEP0001', { kind: 'payment', desc: '付款截图', payment: { amount: '80.00', currency: 'EUR', method: 'PayPal', time: null, txn: 'TX1' } });
    gone.deps.store.put('c2', 'KEEP0002', { kind: 'photo', desc: '睫毛盒子', payment: null });
    gone.fails.set('c1|F', { n: 1, until: 0 });
    gone.skip.set('c1|S', 'bad');
    gone.skip.set('c2|S', 'bad');
    gone.want([{ ...fresh('LATE', 1, 'c1'), at: clock - 10 }, fresh('NEXT', 1, 'c1'), fresh('NEXT', 2, 'c2')]);
    while (!answer) await sleep(10);
    const waiting = gone.idle('c1', ['LATE0001', 'NEXT0001'], 5000);
    if (gone.forget) gone.forget('c1');
    const woke = await waiting;
    const before = results.length;
    answer({ ok: true, status: 200, json: { ok: true, status: 'done', kind: 'photo', desc: '晚到的说明' } });
    await gone.idle('c2', ['NEXT0002'], 10000);
    gone.deps.store.flush();
    const accs = JSON.parse(fs.readFileSync(file, 'utf8')).accs;
    check(woke && JSON.stringify(Object.keys(accs)) === '["c2"]' && accs.c2.KEEP0002 && accs.c2.NEXT0002 && !results.slice(before).some((x) => x.startsWith('c1|')), `删掉的号：记录文件里没有它了，晚到的结果也不写回去，别的号照常（剩 ${Object.keys(accs).join(',')}）`);
    check(![...gone.fails.keys(), ...gone.skip.keys(), ...gone.pending.keys()].some((k) => k.startsWith('c1|')) && gone.skip.has('c2|S'), '删掉的号：内存里记的也清掉');
    // 记录文件一时读不了的时候删号：读回来以后也不带上它
    const blocked = new ImageStore(file, { now: () => clock });
    const { readFileSync } = fs;
    fs.readFileSync = (f, ...a) => { if (f === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return readFileSync(f, ...a); };
    try { blocked.load(); if (blocked.forgetAccount) blocked.forgetAccount('c2'); } finally { fs.readFileSync = readFileSync; }
    blocked.flush();
    check(!JSON.parse(fs.readFileSync(file, 'utf8')).accs.c2, '记录文件读不了时删的号：能读了再去掉');
  }

  // ---- 5. 图片下面的说明块 ----
  const RD = (mode) => RADIX[mode === 'dark' ? 'hexDark' : 'hex'];
  const look = {};
  for (const tone of ['light', 'dark']) {
    const H = RD(tone);
    look[tone] = { fsS: '12px', rS: '6px', text: H('slate', 11), strong: H('slate', 12), line: tone === 'dark' ? H('slate-a', 6) : H('slate', 6), btn: tone === 'dark' ? H('slate-a', 4) : H('slate', 4), ok: H('green', 11), okBg: H('green', 3), okLine: H('green', 7) };
  }
  const listOf = () => [K_IMG, K_CAP, K_PAY].map((k) => ({ id: k, ...imageBlock(reader.result('a1', k)) }));
  check(imageBlock({ kind: 'unreadable', desc: '看不清', payment: null }) === null, '看不清的：不显示');
  await waPage.paintImages(wc, listOf(), look);
  const place = await run(`(() => {
    const out = {};
    for (const k of ${JSON.stringify([K_IMG, K_CAP, K_PAY, K_TEXT])}) {
      const m = document.querySelector('[data-id="' + k + '"]');
      const n = m.querySelector('[data-wasw-img]');
      if (!n) { out[k] = null; continue; }
      const bub = m.querySelector('[data-testid="msg-container"]');
      const img = m.querySelector('img.pic');
      const cap = m.querySelector('.copyable-text');
      out[k] = { inBubble: bub.contains(n), belowImg: n.getBoundingClientRect().top >= img.getBoundingClientRect().bottom - 1,
        belowCap: !cap || n.getBoundingClientRect().top >= cap.getBoundingClientRect().bottom - 1, text: n.textContent,
        tag: (n.querySelector('[data-wasw-tag]') || {}).textContent || '', dt: [...n.querySelectorAll('dt')].map((x) => x.textContent),
        payBg: n.querySelector('[data-wasw-pay]') ? getComputedStyle(n.querySelector('[data-wasw-pay]')).backgroundColor : '', w: Math.round(n.getBoundingClientRect().width) };
    }
    return out;
  })()`);
  const p1 = place[K_IMG];
  check(p1 && p1.inBubble && p1.belowImg && p1.tag === '图' && p1.text.includes('睫毛托盘照片'), `一般的图：气泡里、图片下面，「图」+ 说明（${JSON.stringify(p1)}）`);
  check(place[K_CAP] && place[K_CAP].belowCap && place[K_CAP].belowImg, '有说明文字的：放在说明文字下面');
  const pp = place[K_PAY];
  check(pp && pp.tag === '付款截图' && JSON.stringify(pp.dt) === JSON.stringify(['金额', '币种', '方式', '时间', '交易号']) && pp.text.includes('1,250.00') && pp.text.includes('9XK41207MB3385620'), `付款截图：绿色小卡片，列出金额、币种、方式、时间、交易号（${JSON.stringify(pp)}）`);
  const hexRgb = (h) => `rgb(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)})`;
  check(pp && pp.payBg === hexRgb(RADIX.hex('green', 3)), `浅色：卡片底色是 Radix green 3（${pp && pp.payBg}）`);
  check(place[K_TEXT] === null, '文字消息下面不放');
  const again = await waPage.readOpenChat(wc);
  const ag = (k) => again.msgs.find((m) => m.raw === k);
  check(ag(K_IMG).text === '' && ag(K_CAP).text === 'Wie dieses hier' && ag(K_PAY).img === 1, `放了说明块以后再读：不当成消息文字（${JSON.stringify(ag(K_CAP))}）`);
  const sig1 = await run('[...document.querySelectorAll("[data-wasw-img]")].map((n) => n.getAttribute("data-sig")).join("|")');
  await run('window.__mut = 0; new MutationObserver((l) => { window.__mut += l.length; }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });');
  await waPage.paintImages(wc, listOf(), look);
  check(await run('window.__mut') === 0 && sig1.length > 0, '没变时再放一遍：页面不动');
  // 截图：图片换成真的小照片，滚到带说明文字的那张，截到付款截图那条为止（只截说明块所在的那一列）
  const shotBox = async () => {
    await run(`document.querySelector('[data-id="${K_CAP}"]').scrollIntoView()`);
    await sleep(100);
    return run(`(() => { const a = document.querySelector('[data-id="${K_CAP}"] [data-testid="msg-container"]').getBoundingClientRect(); const b = document.querySelector('[data-id="${K_PAY}"]').getBoundingClientRect(); return { x: Math.floor(a.left) - 16, y: Math.max(0, Math.floor(a.top) - 8), width: Math.ceil(a.width) + 32, height: Math.ceil(b.bottom - a.top) + 16 }; })()`);
  };
  if (process.env.WASWITCH_SHOT_DIR) {
    fs.mkdirSync(process.env.WASWITCH_SHOT_DIR, { recursive: true });
    const url = nativeImage.createFromBuffer(photo(300, 200, 40)).toDataURL();
    await run(`document.querySelectorAll('img.pic').forEach((i) => { i.src = ${JSON.stringify(url)}; })`);
    await sleep(100);
    const box = await shotBox();
    fs.writeFileSync(path.join(process.env.WASWITCH_SHOT_DIR, 'inline-light.png'), (await wc.capturePage(box)).toPNG());
  }
  // WhatsApp 换成深色：说明块换深色色阶
  await run('document.body.classList.add("dark")');
  await waPage.paintImages(wc, listOf(), look);
  const darkBg = await run(`getComputedStyle(document.querySelector('[data-id="${K_PAY}"] [data-wasw-pay]')).backgroundColor`);
  check(darkBg === hexRgb(RADIX.hexDark('green', 3)), `深色：卡片底色换成 Radix 深色 green 3（${darkBg}）`);
  if (process.env.WASWITCH_SHOT_DIR) {
    const box = await shotBox();
    fs.writeFileSync(path.join(process.env.WASWITCH_SHOT_DIR, 'inline-dark.png'), (await wc.capturePage(box)).toPNG());
  }
  // 说明、付款各项是来财给的文字（模型写的）：按文字放进页面，不当成 HTML
  const EVIL = '<img src=x onerror="window.__xss=1"><b>bold</b>';
  await waPage.paintImages(wc, [{ id: K_IMG, kind: 'photo', tag: '图', desc: EVIL, rows: [] }, { id: K_PAY, kind: 'payment', tag: '付款截图', desc: EVIL, rows: [[EVIL, EVIL]] }], look);
  await sleep(100);
  const ev = await run(`(() => { const n = [...document.querySelectorAll('[data-wasw-img]')]; return { n: n.length, els: n.reduce((s, x) => s + x.querySelectorAll('img, b, [onerror]').length, 0), text: n.map((x) => x.textContent), xss: window.__xss === 1 }; })()`);
  check(ev.n === 2 && ev.els === 0 && !ev.xss && ev.text.every((t) => t.includes(EVIL)) && ev.text[1].split(EVIL).length === 4, `说明按文字显示，不生成元素（${JSON.stringify(ev)}）`);
  await waPage.paintImages(wc, [], look);
  check(await run('document.querySelectorAll("[data-wasw-img], style[data-wasw-img-style]").length') === 0, '拿掉时说明块和样式一起拿掉');

  // ---- 6. 「AI 回复」的上下文 ----
  const ai = aiMsgs(again.msgs.map((m) => ({ ...m })));
  const lines = withImageLines(ai, (k) => reader.result('a1', k), (k) => reader.notImage('a1', k));
  const ctx = buildReplyContext({ msgs: lines, ask: '', target: '德语' });
  const chat = ctx.chat.join('\n');
  check(chat.includes('客户：[图片：睫毛托盘照片，C 卷 0.07，12 mm]'), `没写说明文字的图片：「客户：[图片：说明]」（${chat}）`);
  check(chat.includes('客户：[图片：睫毛托盘照片，C 卷 0.07，12 mm] Wie dieses hier'), '带说明文字的图片：说明后面接说明文字');
  check(chat.includes('客户：[付款截图：PayPal 1,250.00 USD，2026-12-20 14:32，交易号 9XK41207MB3385620]'), '付款截图：「客户：[付款截图：PayPal 1,250.00 USD，时间，交易号]」');
  const picLines = ctx.chat.filter((l) => l.startsWith('客户：[图片'));
  check(picLines.length === 3 && picLines.filter((l) => l === '客户：[图片]').length === 1, `贴纸（确认不是图片）不进上下文；还没看过的那张是「客户：[图片]」（${picLines.join(' / ')}）`);
  const notYet = buildReplyContext({ msgs: withImageLines(ai, () => null), ask: '', target: '德语' }).chat;
  check(notYet.includes('客户：[图片]') && notYet.includes('客户：Wie dieses hier'), `还没看过：「客户：[图片]」；带说明文字的只留文字（${notYet.join(' / ')}）`);
  check(imageLine({ kind: 'payment', desc: 'Zelle 转账截图', payment: { amount: null, currency: null, method: 'Zelle', time: null, txn: null } }) === '[付款截图：Zelle]' && imageLine({ kind: 'unreadable', desc: '看不清', payment: null }) === '[图片：看不清]', '付款截图缺的项不写；看不清写「[图片：看不清]」');

  // ---- 7. 日志 ----
  const all = logs.join('\n');
  check(!/睫毛|PayPal|付款完成|1250|9XK4|4915112345678|271828|3A5F0C2B|SECRETCAPTION|Wie dieses/.test(all) && !all.includes(mediaKey.toString('base64')), `日志里没有说明文字、号码、编号、钥匙（${logs.length} 行）`);
  console.warn = warn;
  console.log = log;

  cloud.server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.error(failures ? `识图自检：${failures} 项失败` : 'IMAGE_READ_PASS');
  app.exit(failures ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); });
