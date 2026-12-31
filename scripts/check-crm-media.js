// 网页号带文字的图片、视频、文件、语音：传给来财的 text 前面加标记（wa-page.js 的 mediaOf、crm/web.js 的 withMark）。
//   1) 收到的、自己发的都加：[图片] [视频] [文件] [语音] 加一个空格，后面是原来的字；是媒体但分不清种类的是 [非文字消息] 加原来的字
//   2) 纯文字不加：普通文字、表情、网址带预览（含视频网站的）、广告卡片、引用了图片 / 语音 / 文件的回复
//   3) 真的 readOpenChat、takeChatSnaps → collectRead → CrmQueue 走一遍，两条路收进队列的一样；读的时候页面一点没动
//   4) 给翻译、AI 用的 text 不变，识图说明用的 caption 不变
// 结构两种都测：带 true_/false_ 前缀的旧编号，和 2026-10 起的新版（32 位十六进制编号、msg-container、msg-meta、image-thumb）。
// 图标里的 svg 带 title（真页面这样），title 不是看得见的字。
// 视频、文件带说明文字时的样子，是照公开的页面记录拼的，没有真号的页面可对。
// 用法：xvfb-run -a node scripts/run-check-electron.js scripts/check-crm-media.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const waPage = require('../src/wa-page');
const { WebReader, collectRead, queueImage } = require('../src/crm/web');
const { CrmQueue } = require('../src/crm/queue');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
let failed = 0;
const check = (ok, msg) => { if (!ok) failed += 1; console.error(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const NAME = 'Emma Schneider';
const NUM = '4915111111111';
const pad = (n) => String(n).padStart(2, '0');
const pre = (who) => { const d = new Date(Date.now() - 60000); return `[${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}] ${who}: `; };
const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==';
const icon = (name) => `<span aria-hidden="true" data-icon="${name}"><svg viewBox="0 0 24 24" width="24" height="24"><title>${name}</title><path d="M5 0H0v11z"></path></svg></span>`;
const blob = (k) => `<img src="blob:https://web.whatsapp.com/${k}" style="width:300px;height:200px" alt="">`;
const EMOJI = `<img alt="👍" class="emoji" width="20" height="20" src="${JPG}">`;

// 媒体那一块。zh：中文界面的标签
const M = {
  image: (zh) => `<div data-testid="image-thumb" role="button" aria-label="${zh ? '打开图片' : 'Open picture'}"><img src="${JPG}" style="width:300px;height:200px" alt="">${blob('i')}</div>`,
  imageOld: () => `<div role="button" aria-label="Open picture"><div>${blob('o')}</div></div>`,
  forwarded: () => `<div>${icon('forwarded')}<span dir="auto">已转发</span></div><div role="button" aria-label="打开图片">${blob('f')}<span>HD</span></div>`,
  video: () => `<div role="button"><img src="${JPG}" style="width:300px;height:200px" alt="">${icon('media-play')}<div>${icon('msg-video')}<span>0:15</span></div></div>`,
  videoWait: () => `<div><img src="${JPG}" style="width:300px;height:200px" alt=""><button>${icon('media-download')}<span>12.4 MB</span></button><div>${icon('video')}<span>1:02</span></div></div>`,
  gif: () => `<div role="button"><video src="blob:https://web.whatsapp.com/g" style="width:300px;height:200px"></video>${icon('gif')}</div>`,
  file: () => `<div role="button" title="View &quot;Catalog 2026.pdf&quot;"><div data-testid="document-thumb"><img src="${JPG}" style="width:300px;height:120px" alt=""></div><div data-testid="document-PDF-icon" data-icon="document-PDF-icon"></div><div><span dir="auto">Catalog 2026.pdf</span><div><span title="12 pages">12 pages</span><span title="PDF">PDF</span><span title="2 MB">2 MB</span></div></div></div>`,
  voice: () => `<div><button aria-label="播放语音消息">${icon('audio-play')}</button><div role="slider" aria-valuemax="12"></div>${icon('ptt-status')}<span>0:12</span></div>`,
  unclear: () => `<div>${blob('u')}</div>`, // 只有一张图，没有别的标记
};
const link = (title, extra = '') => `<div><div style="width:300px"><img src="${JPG}" style="width:300px;height:150px" alt="">${extra}</div><div><div>${title}</div><div>Free shipping in the EU</div><span>shop.example</span></div></div>`;
const quote = (inner, label) => `<div data-testid="quoted-message" role="button" aria-label="引用的消息"><div><span>Emma Schneider</span><span class="quoted-mention">${label}</span></div>${inner}</div>`;
// 旧版引用块：没有 data-testid、没有 aria-label，只有里面的文字带 quoted-mention
const oldQuote = (inner, label) => `<div role="button"><div><span class="quoted-mention">${label}</span></div>${inner}</div>`;

// [编号尾巴, 自己发的?, 文字, 媒体块, 媒体块放在正文块里面?, 应该传的 text]
const T = (text) => `<div><span dir="ltr" data-testid="selectable-text" class="selectable-text copyable-text"><span>${text}</span></span></div>`;
const CASES = [
  ['01', false, 'Wie dieses hier', M.image(true), false, '[图片] Wie dieses hier'],
  ['02', true, 'This is the D curl', M.image(false), false, '[图片] This is the D curl'],
  ['03', false, 'Look at https://shop.example/a', M.imageOld(), true, '[图片] Look at https://shop.example/a'],
  ['04', false, 'Same as last time', M.forwarded(), false, '[图片] Same as last time'],
  ['05', false, 'Thanks', M.video(), false, '[视频] Thanks'],
  ['06', true, 'Packing video', M.video(), true, '[视频] Packing video'],
  ['07', false, 'Noch nicht geladen', M.videoWait(), false, '[视频] Noch nicht geladen'],
  ['08', false, 'Merci !', M.gif(), false, '[视频] Merci !'],
  ['09', false, 'Our order list', M.file(), false, '[文件] Our order list'],
  ['10', true, 'Here is the catalog', M.file(), true, '[文件] Here is the catalog'],
  ['11', false, 'Bitte anhören', M.voice(), false, '[语音] Bitte anhören'],
  ['12', false, 'What is this', M.unclear(), false, '[非文字消息] What is this'],
  // 纯文字
  ['20', false, 'Guten Morgen!', '', false, 'Guten Morgen!'],
  ['21', true, 'Yes, we ship to Lyon', '', false, 'Yes, we ship to Lyon'],
  ['22', false, `Super ${EMOJI}`, '', false, 'Super '],
  ['23', false, 'https://shop.example/lashes', link('Lash trays'), true, 'https://shop.example/lashes'],
  ['24', false, 'https://shop.example/lashes', link('Lash trays'), false, 'https://shop.example/lashes'],
  ['25', false, 'https://video.example/watch', link('How to apply lashes', icon('media-play')), true, 'https://video.example/watch'],
  ['26', false, 'Hello! Can I get more info on this?', `<div role="button">${link('Wholesale lashes', icon('video'))}</div>`, false, 'Hello! Can I get more info on this?'],
  ['27', false, 'Und dieses?', quote(`<img src="${JPG}" style="width:120px;height:80px" alt="">${icon('status-image')}`, '照片'), true, 'Und dieses?'],
  ['28', false, 'I heard it', quote(icon('status-ptt'), '语音消息'), true, 'I heard it'],
  ['29', true, 'Page 3 please', quote(`<div data-icon="document-PDF-icon"></div>`, 'Catalog.pdf'), true, 'Page 3 please'],
  ['30', false, 'Is it in stock?', oldQuote(`<img src="${JPG}" style="width:120px;height:80px" alt="">${icon('status-video')}`, 'Video'), true, 'Is it in stock?'],
  // 引用了图片、自己又带一个视频：看自己的
  ['31', false, 'Like in your photo', quote(`<img src="${JPG}" style="width:120px;height:80px" alt="">`, '照片') + M.video(), true, '[视频] Like in your photo'],
];
const keyOf = (n) => `3EB0AAAABBBBCCCCDDDDEEEEFFFF00${n}`;
const body = ([, out, text, media, inside]) => {
  const attr = `class="copyable-text" data-pre-plain-text="${pre(out ? 'Shop' : NAME)}"`;
  return inside ? `<div ${attr}>${media}${T(text)}</div>` : `${media}<div ${attr}>${T(text)}</div>`;
};
const rowOld = (c) => `<div role="row"><div tabindex="-1" data-id="${c[1] ? 'true' : 'false'}_${NUM}@c.us_${keyOf(c[0])}"><div class="${c[1] ? 'message-out' : 'message-in'}">${icon(c[1] ? 'tail-out' : 'tail-in')}<span aria-label="${NAME}:"></span><div class="bubble">${body(c)}<div class="meta">10:05</div></div></div></div></div>`;
const rowNew = (c) => `<div role="row"><div tabindex="-1" data-id="${keyOf(c[0])}"><div><div class="r${c[1] ? ' o' : ''}"><div data-testid="msg-container">${icon(c[1] ? 'tail-out' : 'tail-in')}${body(c)}<div><div data-testid="msg-meta"><span dir="auto">10:05</span>${c[1] ? icon('msg-dblcheck') : ''}</div></div></div></div></div></div></div>`;
const page = (rows, title) => `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title><style>
  #app{display:flex;width:1000px;height:800px} #side{width:300px} #main{width:700px;height:800px;display:flex;flex-direction:column} .scroll{flex:1;overflow-y:auto}
  .r{display:flex;justify-content:flex-start;padding:2px 60px} .r.o{justify-content:flex-end} [data-testid="msg-container"]{max-width:330px} svg{width:16px;height:16px}</style></head>
  <body><div id="app"><div id="side"><div id="pane-side"></div></div><div id="main"><header><span dir="auto" title="${title}">${title}</span></header><div class="scroll"><div role="application">${rows}</div></div></div></div></body></html>`;

async function run(win, tmp, label, rowOf) {
  const file = path.join(tmp, `${label}.html`);
  fs.writeFileSync(file, page('', NAME));
  await win.loadFile(file);
  const wc = win.webContents;
  while (wc.isLoading()) await wait(50);
  await waPage.takeChatSnaps(wc); // 开始看着
  await wc.executeJavaScript(`document.querySelector('[role=application]').innerHTML = ${JSON.stringify(CASES.map(rowOf).join(''))}; void 0`);
  await wait(800);
  const html = await wc.executeJavaScript('document.documentElement.outerHTML');
  const newQueue = () => {
    const q = new CrmQueue({ dir: fs.mkdtempSync(path.join(tmp, 'q-')), now: Date.now, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
      safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (x) => Buffer.from(x), decryptString: (b) => b.toString() } });
    q.now = () => Date.now() - 3600 * 1000;
    q.enable('1');
    q.now = Date.now;
    return q;
  };
  const intoQueue = async (reads) => {
    const queue = newQueue();
    let images = [];
    for (const r of reads) images = (await collectRead({ accId: '1', r, reader: new WebReader(), queue, peerNumber: async () => NUM })).images;
    return { items: queue.peek('1', 100), images };
  };
  const read = await waPage.readOpenChat(wc, { max: 50, pic: true });
  check(read.ok && read.msgs.length === CASES.length, `${label}：读到 ${read.msgs && read.msgs.length} 条`);
  const a = await intoQueue([read]);
  for (const [n, out, , , , want] of CASES) {
    const x = a.items.find((i) => i.k === keyOf(n));
    check(!!x && x.text === want && x.out === out, `${label} ${n}：${JSON.stringify(want)}${x && x.text === want && x.out === out ? '' : `，实际 ${JSON.stringify(x && [x.out, x.text])}`}`);
  }
  // 切走前存的那份走同一条路
  const snaps = await waPage.takeChatSnaps(wc);
  const b = await intoQueue(snaps.reads);
  check(b.items.length === CASES.length && b.items.every((x) => a.items.some((y) => y.k === x.k && y.text === x.text)), `${label}：切走前存的那份收进队列的一样（${b.items.length} 条）`);
  // 给翻译、AI 用的字不带标记；默认那种读法也一样
  const plain = await waPage.readOpenChat(wc);
  check(plain.ok && [...read.msgs, ...plain.msgs].every((m) => !/^\[(?:图片|视频|语音|文件|非文字消息)\]/.test(m.text)), `${label}：读到的 text 不带标记`);
  const cap = a.images.find((i) => i.mid.endsWith(keyOf('01')));
  check(cap && cap.caption === 'Wie dieses hier', `${label}：识图用的说明文字不变`);
  // 页面上读不出时间的图片，按存储里的时间补进去：有说明文字的也加标记，没有的照旧
  const q = newQueue();
  const it = { ...cap, timeKnown: false };
  queueImage(q, '1', it, Date.now() - 60000);
  queueImage(q, '1', { ...it, mid: `${it.mid}2`, caption: '' }, Date.now() - 60000);
  check(q.peek('1', 5).map((x) => x.text).join('|') === '[图片] Wie dieses hier|[非文字消息]', `${label}：补进去的图片（${q.peek('1', 5).map((x) => x.text).join('|')}）`);
  // 软件自己加在气泡里的译文、识图说明不影响
  await wc.executeJavaScript(`for (const m of document.querySelectorAll('[data-id]')) { const d = document.createElement('div'); d.setAttribute('data-wasw-img', ''); d.textContent = '一盒假睫毛的包装'; const t = m.querySelector('.selectable-text'); (t.closest('[data-pre-plain-text]')).before(d); } void 0`);
  const c = await intoQueue([await waPage.readOpenChat(wc, { max: 50 })]);
  check(c.items.length === a.items.length && c.items.every((x) => a.items.some((y) => y.k === x.k && y.text === x.text)), `${label}：气泡里有识图说明时一样`);
  await wc.executeJavaScript("for (const x of document.querySelectorAll('[data-wasw-img]')) x.remove(); void 0");
  check(await wc.executeJavaScript('document.documentElement.outerHTML') === html, `${label}：读前读后页面一样`);
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crmm-'));
  try {
    const win = new BrowserWindow({ width: 1000, height: 800, show: true });
    await run(win, tmp, '旧编号', rowOld);
    await run(win, tmp, '新版', rowNew);
  } catch (e) {
    failed += 1;
    console.error('FAIL', e);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.error(failed ? `网页号带文字的媒体：${failed} 项没过` : '网页号带文字的媒体检查通过');
  app.exit(failed ? 1 : 0);
});
