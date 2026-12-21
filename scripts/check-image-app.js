// 自检：用真的软件跑一遍识图的说明块（main.js 建好 imageReader → translate-ipc.js 读到对话时放说明 → wa-page.js 的 paintImages）。
// 做法和 check-tr-inline.js 一样：本地起一个假的 web.whatsapp.com（HTTPS 自签证书 + host-resolver-rules）和一个假的来财（fixtures/cloud-team.js，已登录团队），
// 本机识图记录（image-read.json）里先放好两张图的结果，查：
//   1. 打开对话后，客户的图片下面出现说明块：一般的图是「图」+ 说明，付款截图是「付款截图」小卡片（金额、方式、交易号）
//   2. 自己发的图片、没有结果的图片下面不放；文字消息照常翻译，图片说明不被当成原文去翻
//   3. 放好以后页面不再被改
// 用法：xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/check-image-app.js
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const https = require('https');
const electron = require('electron');
const { startCloud, teamOn, CLOUD_MAIN } = require('./fixtures/cloud-team');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  return { evaluate, close: () => ws.close() };
}

const JID = '4915111111111@c.us';
const TAIL = '<span aria-hidden="true" data-icon="tail-in" class="tail"><svg viewBox="0 0 8 13" width="8" height="13"><path d="M5.188 0H0v11.193z"></path></svg></span>';
const LABEL = '<span class="sender-label" aria-label="Emma Schneider:"></span>';
const PIC = '<div role="button" aria-label="Open picture"><img class="pic" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></div>';
const text = (id, time, t) => `<div role="row"><div tabindex="-1" data-id="false_${JID}_${id}"><div class="message-in">${TAIL}${LABEL}<div class="bubble"><div class="copyable-text" data-pre-plain-text="[${time}, 30/10/2026] Emma Schneider: "><div><span class="selectable-text copyable-text"><span>${t}</span></span></div></div><div class="meta">${time}</div></div></div></div></div>`;
const image = (id, time, dir = 'false') => `<div role="row"><div tabindex="-1" data-id="${dir}_${JID}_${id}"><div class="message-${dir === 'true' ? 'out' : 'in'}">${dir === 'true' ? '' : TAIL + LABEL}<div class="bubble">${PIC}<div class="meta">${time}${dir === 'true' ? '<span data-icon="msg-dblcheck"></span>' : ''}</div></div></div></div></div>`;
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title>
<style>body{margin:0;font:14px sans-serif;background:#fff;color:#111b21} #app{display:flex;height:100vh} #side{width:300px} #main{flex:1;display:flex;flex-direction:column;min-width:0}
.scroll{flex:1;overflow-y:auto} .message-in,.message-out{margin:6px 20px;max-width:60%;padding:6px 8px;position:relative;width:fit-content} .message-out{margin-left:auto}
.pic{display:block;width:300px;height:200px;background:#cfd8dc} .meta{text-align:right} .tail{position:absolute;top:0;left:-8px}
.sender-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}</style></head><body>
<div id="app"><div id="side"><div id="pane-side"><div role="grid" aria-label="Chat list"><div role="row"><span dir="auto" title="Emma Schneider">Emma Schneider</span></div></div></div></div>
<div id="main"><header><span dir="auto" title="Emma Schneider">Emma Schneider</span></header><div class="scroll"><div role="application">
${text('3EB0TEXT00001', '10:01', 'Guten Tag, hier ist das Foto.')}
${image('3EB0IMAGE0001', '10:02')}
${image('3EB0PAYMENT01', '10:03')}
${image('3EB0OWNIMG001', '10:04', 'true')}
${image('3EB0NEWIMG001', '10:05')}
</div></div><footer><div contenteditable="true"></div></footer></div></div>
<script>const s = document.querySelector('.scroll'); s.scrollTop = s.scrollHeight;</script>
</body></html>`;

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-imgapp-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=web.whatsapp.com',
    '-keyout', path.join(home, 'key.pem'), '-out', path.join(home, 'cert.pem')], { stdio: 'ignore' });
  const server = https.createServer({ key: fs.readFileSync(path.join(home, 'key.pem')), cert: fs.readFileSync(path.join(home, 'cert.pem')) }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  const waPort = await freePort();
  await new Promise((r) => server.listen(waPort, '127.0.0.1', r));
  const asked = [];
  const cloud = await startCloud({ chat: (body) => {
    const t = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    asked.push(t);
    return { status: 200, body: { ok: true, text: '您好，这是照片。', usage: { input_tokens: 1, output_tokens: 1 }, provider: '智谱', model: 'glm-4-flash', fallback: false } };
  } });
  const dir = path.join(home, 'waswitch');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify([{
    id: '1', name: '测试号', color: '#16A34A', proxy: '', mode: 'web', primary: true,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: 1 },
  }]));
  fs.writeFileSync(path.join(dir, 'translate.json'), JSON.stringify({ termsDefaultOn: true, autoDefaultOn: true }));
  // 本机识图记录：两张图已经看过
  fs.writeFileSync(path.join(dir, 'image-read.json'), JSON.stringify({ v: 1, accs: { 1: {
    '3EB0IMAGE0001': { kind: 'photo', desc: '睫毛托盘照片，C 卷 0.07', at: Date.now() },
    '3EB0PAYMENT01': { kind: 'payment', desc: 'PayPal 付款完成的截图', pay: { amount: '1250.00', currency: 'USD', method: 'PayPal', time: '2026-12-20 14:32', txn: '9XK41207MB3385620' }, at: Date.now() },
    '3EB0OWNIMG001': { kind: 'photo', desc: '不该显示', at: Date.now() },
  } } }));
  const port = await freePort();
  const env = { ...process.env, XDG_CONFIG_HOME: home, HOME: home, ...teamOn(dir, cloud.url) };
  for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  const child = spawn(electron, ['--no-sandbox', `--remote-debugging-port=${port}`, '--ignore-certificate-errors',
    `--host-resolver-rules=MAP web.whatsapp.com:443 127.0.0.1:${waPort}`, CLOUD_MAIN], { env, stdio: 'ignore' });
  const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  let failures = 0;
  const check = (ok, t) => { console.log(`${ok ? '通过' : '失败'}：${t}`); if (!ok) failures += 1; };
  try {
    let targets = [];
    for (let i = 0; i < 60; i++) {
      try { targets = await list(); } catch { targets = []; }
      if (targets.some((t) => t.url.includes('web.whatsapp.com'))) break;
      await sleep(500);
    }
    const pageT = targets.find((t) => t.url.includes('web.whatsapp.com'));
    check(!!pageT, '启动后打开了账号页面');
    if (!pageT) throw new Error('页面没打开');
    const pageC = await cdp(pageT.webSocketDebuggerUrl);
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return Date.now() - t0; await sleep(100); } return -1; };
    const blockOf = (id) => pageC.evaluate(`(() => { const m = document.querySelector('[data-id$="_${id}"]'); const n = m && m.querySelector('[data-wasw-img]');
      return n ? { text: n.textContent, tag: (n.querySelector('[data-wasw-tag]') || {}).textContent || '', inBubble: !!n.closest('.bubble'),
        below: n.getBoundingClientRect().top >= m.querySelector('img.pic').getBoundingClientRect().bottom - 1 } : null; })()`);
    const t1 = await waitFor(async () => !!(await blockOf('3EB0IMAGE0001')) && !!(await blockOf('3EB0PAYMENT01')), 30000);
    check(t1 >= 0, `打开对话后图片下面出现了说明（${t1} 毫秒）`);
    const a = await blockOf('3EB0IMAGE0001');
    check(a && a.tag === '图' && a.text.includes('睫毛托盘照片，C 卷 0.07') && a.inBubble && a.below, `一般的图：气泡里、图片下面，「图」+ 说明（${JSON.stringify(a)}）`);
    const p = await blockOf('3EB0PAYMENT01');
    check(p && p.tag === '付款截图' && /金额1,250\.00/.test(p.text) && /方式PayPal/.test(p.text) && /交易号9XK41207MB3385620/.test(p.text), `付款截图：小卡片列出金额、方式、交易号（${p && p.text}）`);
    check((await blockOf('3EB0OWNIMG001')) === null, '自己发的图片下面不放');
    check((await blockOf('3EB0NEWIMG001')) === null, '还没有结果的图片下面不放');
    await waitFor(async () => asked.length > 0, 15000);
    await sleep(1500);
    check(asked.length > 0 && !asked.some((t) => /睫毛托盘|付款截图|1,250/.test(t)), `文字消息照常翻译，图片说明不被当成原文（调了 ${asked.length} 次）`);
    await pageC.evaluate(`(() => { window.__muts = 0; new MutationObserver((r) => { window.__muts += r.length; }).observe(document.querySelector('#main'), { childList: true, subtree: true, characterData: true }); return 1; })()`);
    await sleep(5000);
    const muts = await pageC.evaluate('window.__muts');
    check(muts === 0, `放好以后 5 秒里页面没有再被改（改了 ${muts} 处）`);
    pageC.close();
  } finally {
    child.kill();
    server.close();
    cloud.close();
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
