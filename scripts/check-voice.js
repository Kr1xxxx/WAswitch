// 语音转文字的界面部分自检：
// 1) 真的 shell 预加载 + voice.js：主进程发 OGG/Opus（合成的 2 秒单音，scripts/fixtures/voice-tone.ogg），
//    界面解码成 16 kHz 单声道 16 位还回来（Int16Array 经 IPC 原样到主进程）
// 1b) 真的录音（scripts/fixtures/asr）走完整条链路：界面解码 → 本机转文字（local-asr.js，Electron 主进程里的线程，只用安装包带的 asr/）：
//    英语转对；德语没装，说「没有这种语言」并带上 de；单音不是说话，「没听出说的话」
// 1c) 借号的代理下载语言包（proxy.fetchVia）：本机假代理要密码，下得完整；网站回 404 不算下好；下到一半能断开
// 2) 翻译页语音行：「语音 0:23」「转文字」「转文字中…」、转好后译文和可展开的原文、报错和「重试」、没装的语言「下载德语」；350px 宽的工作台里不换行、不被裁
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-voice.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow, ipcMain } = require('electron');
const { LocalAsr, asrDir } = require('../src/local-asr');
const RATE = 16000;
const http = require('http');
const net = require('net');
const crypto = require('crypto');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP asr-pack.test 127.0.0.1'); // 不走 <local> 直连，才会经过代理

// 本机的「网站」和要密码的 HTTP 代理
async function proxyCheck() {
  const proxy = require('../src/proxy');
  const data = crypto.randomBytes(3 * 1048576);
  const site = http.createServer((req, res) => {
    if (req.url === '/pack') { res.writeHead(200, { 'content-length': data.length }); res.end(data); return; }
    if (req.url === '/slow') { res.writeHead(200, { 'content-length': data.length }); res.write(data.subarray(0, 65536)); return; } // 发一点就停
    res.writeHead(404); res.end('no');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const used = [];
  const auth = `Basic ${Buffer.from('lukas:s3cret').toString('base64')}`;
  const px = http.createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== auth) { res.writeHead(407, { 'proxy-authenticate': 'Basic realm="t"' }); res.end(); return; }
    used.push(req.url);
    const u = new URL(req.url);
    const up = http.request({ host: '127.0.0.1', port: site.address().port, path: u.pathname, method: req.method }, (r2) => { res.writeHead(r2.statusCode, r2.headers); r2.pipe(res); });
    up.on('error', () => res.destroy());
    up.end();
  });
  await new Promise((r) => px.listen(0, '127.0.0.1', r));
  const raw = `http://lukas@127.0.0.1:${px.address().port}`;
  const base = `http://asr-pack.test:${site.address().port}`;
  const readAll = async (res) => { const rd = res.body.getReader(); const parts = []; for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(Buffer.from(value)); } return Buffer.concat(parts); };
  try {
    let res = await proxy.fetchVia('a1', raw, 's3cret', `${base}/pack`, {});
    assert.strictEqual(res.ok, true);
    const got = await readAll(res);
    assert(got.equals(data), `经代理下得完整：${got.length}`);
    assert.deepStrictEqual(used, [`${base}/pack`], '真的经过了代理');
    res = await proxy.fetchVia('a1', raw, 's3cret', `${base}/missing`, {});
    assert.deepStrictEqual([res.ok, res.status, res.body], [false, 404, null]);
    const ctl = new AbortController();
    res = await proxy.fetchVia('a1', raw, 's3cret', `${base}/slow`, { signal: ctl.signal });
    const rd = res.body.getReader();
    await rd.read();
    setTimeout(() => ctl.abort(), 50);
    let err = null;
    try { for (;;) { const { done } = await rd.read(); if (done) break; } } catch (e) { err = e; }
    assert(err && err.name === 'AbortError', `下到一半能断开：${err}`);
    // 密码不对：代理不让过
    res = await proxy.fetchVia('a2', raw, 'wrong', `${base}/pack`, {}).catch((e) => ({ err: e }));
    assert(res.err || res.ok === false, '密码不对下不了');
  } finally { site.close(); px.close(); }
}


async function decodeCheck() {
  const w = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, '..', 'src', 'shell', 'preload.js'), contextIsolation: true, sandbox: false } });
  const html = path.join(app.getPath('temp'), `voice-check-${process.pid}.html`);
  fs.writeFileSync(html, `<!doctype html><meta charset="utf-8"><script src="${path.join(__dirname, '..', 'src', 'shell', 'voice.js')}"></script>`);
  await w.loadFile(html);
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'voice-tone.ogg')));
  const ask = (n, b) => new Promise((resolve) => {
    const on = (_e, k, r) => { if (k !== n) return; ipcMain.removeListener('voice:decoded', on); resolve(r); };
    ipcMain.on('voice:decoded', on);
    w.webContents.send('voice:decode', { n, bytes: b });
  });
  const r = await ask(1, bytes);
  assert(r && r.pcm instanceof Int16Array, `解码结果应是 Int16Array：${Object.prototype.toString.call(r && r.pcm)}`);
  const sec = r.pcm.length / RATE;
  assert(sec > 1.8 && sec < 2.2, `2 秒的语音解出 ${sec} 秒`);
  let peak = 0;
  for (const v of r.pcm) peak = Math.max(peak, Math.abs(v));
  assert(peak > 3000, `解出来是静音（峰值 ${peak}）`);
  // 真的录音：解码后在本机转文字
  const fx = (f) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'asr', f)));
  const en = await ask(3, fx('en-jfk.ogg'));
  const de = await ask(4, fx('de-fleurs.ogg'));
  const local = new LocalAsr({ dirs: [asrDir()], known: ['en', 'es', 'it', 'pt', 'fr', 'de', 'zh'] });
  const t0 = Date.now();
  const heardEn = await local.transcribe(en.pcm);
  const ms = Date.now() - t0;
  const words = (t) => String(t || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  assert.strictEqual(heardEn.lang, 'en', JSON.stringify(heardEn));
  assert(words(heardEn.text).includes('ask not what your country can do for you ask what you can do for your country'), heardEn.text);
  assert.strictEqual(heardEn.seconds, 11);
  const heardDe = await local.transcribe(de.pcm);
  assert.deepStrictEqual([heardDe.kind, heardDe.lang, heardDe.text], ['lang', 'de', undefined], JSON.stringify(heardDe));
  const tone = await local.transcribe(r.pcm);
  assert.strictEqual(tone.kind, 'empty', JSON.stringify(tone));
  local.stop();
  console.log(`本机转文字：11 秒英语 ${ms} 毫秒（含起线程、载入模型）：${heardEn.text}`);
  // 坏数据：报错，不卡住
  const bad = await ask(2, new Uint8Array([1, 2, 3, 4, 5]));
  assert(bad && bad.error === true && !bad.pcm, '坏数据要报错');
  w.destroy();
  fs.rmSync(html, { force: true });
  return sec;
}

// 在页面里跑：翻译页显示几条语音，返回各行的文字、按钮、尺寸
const scenario = async () => {
  const base = { accountId: 'a1', readable: 'ok', title: 'Sophie Martin', paused: '', auto: false, dailyCap: 500, hasProvider: true, lite: true,
    primaryId: 'cloud', fallbackId: '', providers: [{ id: 'cloud', name: '来财', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '商务' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '法语'], target: '法语', targetSrc: 'detected', autoTarget: '法语', canRemember: true };
  const it = (h, x) => ({ h, text: '', t: '09:41', state: 'manual', tr: '', err: '', warn: [], note: '', edited: false, fixed: false, suggest: '', voice: 23, ...x });
  const items = [
    it('v1', {}),
    it('v2', { state: 'running' }),
    it('v3', { state: 'done', text: 'Bonjour, est-ce que la perruque est encore disponible ?', tr: '你好，这顶假发还有货吗？' }),
    it('v4', { state: 'error', err: '智谱余额不足，语音转文字要先充值' }),
    it('v5', { voice: 412, note: 'long' }),
    it('v6', { state: 'error', err: '先登录团队才能翻译' }),
    // 网页号：时长还不知道；读不到、过期
    it('w1', { voice: 0 }),
    it('w2', { voice: 0, state: 'error', err: '读不到这条语音，请在 WhatsApp 里听', code: 'W2 no_media_fields' }),
    it('w4', { voice: 12, state: 'done', text: 'Ok', tr: '' }),
    it('w3', { voice: 41, state: 'error', err: '语音已过期，在 WhatsApp 里播放一次后重试', code: 'W2 http_410' }),
    // 听出是没装的语言：「下载德语」，点了显示「下载德语中…」
    it('l1', { voice: 9, state: 'error', err: '暂不支持德语', code: 'de', btn: '下载德语' }),
    it('l2', { voice: 9, state: 'running', busy: '下载德语中…' }),
  ];
  window.__dock = { ...base, items };
  window.__cbs.state({ accounts: [{ id: 'a1', name: 'Sophie', color: '#3b82f6', lite: true }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false });
  window.__cbs.dock(JSON.parse(JSON.stringify(window.__dock)));
  await new Promise((r) => setTimeout(r, 300));
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const row = (h) => document.querySelector(`.dk-item[data-h="${h}"]`);
  const info = (h) => {
    const el = row(h);
    if (!el) return null;
    const tag = el.querySelector('.dk-voice, .dk-voice-btn');
    const next = tag && tag.nextElementSibling;
    const tr = tag && tag.getBoundingClientRect();
    const nr = next && next.getBoundingClientRect();
    // 图标在左边、和右边的文字在同一行
    const beside = !!(tr && nr && tr.right <= nr.left + 1 && Math.abs(tr.top - nr.top) < 8);
    const btns = [...el.querySelectorAll('button')].map((b) => b.textContent.trim()).filter(Boolean);
    const lineH = (n) => (n ? Math.round(n.getBoundingClientRect().height) : 0);
    const clipped = [...el.querySelectorAll('.dk-voice, .dk-link')].some((n) => n.scrollWidth > n.clientWidth + 1);
    const bad = el.querySelector('.dk-tr.bad');
    return { code: bad ? bad.getAttribute('title') || '' : '', tag: tag ? String(tag.getAttribute('title') || '').split('，')[0] : '', beside, svg: !!(tag && tag.querySelector('svg')), text: el.textContent, btns, clipped, linkH: [...el.querySelectorAll('.dk-link')].map(lineH) };
  };
  const out = {};
  for (const x of items) out[x.h] = info(x.h);
  const panel = document.querySelector('.dk-list');
  out.panelW = panel ? Math.round(panel.getBoundingClientRect().width) : 0;
  // 点语音图标：展开识别出的原文
  row('v3').querySelector('.dk-voice-btn').click();
  out.v3open = row('v3').querySelector('.dk-fold').classList.contains('open');
  // 点「转文字」：叫主进程翻这一条
  row('v1').querySelector('.dk-link').click();
  return out;
};

async function rowsCheck() {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const r = await w.webContents.executeJavaScript(`(${scenario})()`);
  assert.deepStrictEqual(errs, [], `页面没有报错：${errs.join('\n')}`);
  assert(r.panelW > 200 && r.panelW <= 400, `工作台宽度 ${r.panelW}`);
  const lineH = 24;
  assert.strictEqual(r.v1.tag, '语音 0:23');
  assert.deepStrictEqual(r.v1.btns, ['转文字']);
  assert(r.v2.text.includes('转文字中…') && !r.v2.text.includes('翻译中'), r.v2.text);
  assert(r.v3.text.includes('你好，这顶假发还有货吗？') && r.v3.btns.includes('纠错') && r.v3.btns.includes('编辑'), JSON.stringify(r.v3));
  assert(r.v3.text.includes('Bonjour'), '转出来的原文可展开（在页面上，默认收起）');
  assert.strictEqual(r.v3.tag, '语音 0:23');
  assert.strictEqual(r.v3open, true, '点语音图标展开识别的原文');
  assert(r.v4.text.includes('余额不足') && r.v4.btns.includes('重试'), JSON.stringify(r.v4));
  assert.strictEqual(r.v5.tag, '语音 6:52');
  assert.deepStrictEqual(r.v5.btns, ['转文字（太长，只转前 5 分钟）']);
  assert(r.v6.text.includes('先登录团队才能翻译') && !r.v6.btns.includes('去填密钥') && r.v6.btns.includes('重试'), JSON.stringify(r.v6));
  assert.strictEqual(r.w1.tag, '语音');
  assert.deepStrictEqual(r.w1.btns, ['转文字']);
  assert(r.w2.text.includes('读不到这条语音') && r.w2.btns.includes('重试') && r.w2.code === 'W2 no_media_fields', JSON.stringify(r.w2));
  assert(r.w3.text.includes('语音已过期') && r.w3.btns.includes('重试') && r.w3.tag === '语音 0:41', JSON.stringify(r.w3));
  assert.strictEqual(r.w4.tag, '语音 0:12', '有原文没译文时也有语音图标');
  assert(r.l1.text.includes('暂不支持德语') && r.l1.btns.includes('下载德语') && !r.l1.btns.includes('重试'), JSON.stringify(r.l1));
  assert(r.l2.text.includes('下载德语中…') && !r.l2.text.includes('转文字中'), r.l2.text);
  if (process.env.SHOT_DIR) { await new Promise((ok) => setTimeout(ok, 300)); fs.writeFileSync(path.join(process.env.SHOT_DIR, 'voice-rows-350.png'), (await w.webContents.capturePage()).toPNG()); }
  for (const h of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'w1', 'w2', 'w3', 'w4', 'l1', 'l2']) {
    assert(!r[h].clipped, `${h} 的文字被裁了`);
    assert(r[h].svg && r[h].beside, `${h} 的语音图标不在左边同一行：${JSON.stringify(r[h])}`);
    assert(!r[h].text.includes('语音 '), `${h} 不再写「语音」字样`);
  }
  for (const h of ['v1', 'v5', 'l1']) for (const x of r[h].linkH) assert(x <= lineH + 8, `${h} 的按钮换行了（${x}px）`);
  w.destroy();
}

app.on('window-all-closed', () => {}); // 换窗口时不退出
app.whenReady().then(async () => {
  const sec = await decodeCheck();
  await proxyCheck();
  await rowsCheck();
  console.log(`语音转文字界面自检通过（OGG/Opus 解码 ${sec.toFixed(2)} 秒 → 16 kHz Int16Array；借号的代理下载语言包；语音行文字、按钮、报错，350px 工作台不换行）`);
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
