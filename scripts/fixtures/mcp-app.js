// 打开真的软件（从源码），连上本机仿的 web.whatsapp.com：每个号一份聊天，左边有对话列表，内存里有全部对话
// （照 fixtures/wa-memory.js），打开 /send?phone=号码 会进那个对话。给 check-mcp-app.js 用。不联网。
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const https = require('https');
const electron = require('electron');
const { startCloud, teamOn } = require('./cloud-team');
const installMemory = require('./wa-memory');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const pad = (n) => String(n).padStart(2, '0');

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  return {
    send,
    evaluate: async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result?.result?.value;
    },
    close: () => ws.close(),
  };
}

// chats：[{ name, phone, msgs: [{ min（几分钟前）, me, body }], unread }]，按最近的排在前面
function page(chats, openPhone) {
  const now = Date.now();
  const hm = (min) => { const d = new Date(now - min * 60000); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const date = (min) => { const d = new Date(now - min * 60000); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`; };
  const last = (c) => c.msgs[c.msgs.length - 1];
  const rows = chats.map((c, i) => `<div role="row" data-testid="list-item-${i}" style="height:72px"><div tabindex="-1"><div data-testid="cell-frame-container"><div>
<div role="gridcell" aria-colindex="2"><div data-testid="cell-frame-title"><span dir="auto" title="${esc(c.name)}">${esc(c.name)}</span></div><div>${hm(last(c).min)}</div></div>
<div><div><span title="${esc(last(c).body)}">${last(c).me ? '<div><span data-testid="last-msg-status" aria-label=" Read "><span data-icon="msg-dblcheck"></span></span></div>' : ''}<span dir="ltr">${esc(last(c).body)}</span></span></div><div role="gridcell" aria-colindex="1"><span>${c.unread ? `<span aria-label="${c.unread} unread messages">${c.unread}</span>` : ''}</span></div></div>
</div></div></div></div>`).join('');
  const open = chats.find((c) => c.phone === openPhone);
  const bubble = (m, i) => `<div role="row"><div tabindex="-1" data-id="${m.me ? 'true' : 'false'}_${open.phone}@c.us_3EB0${open.phone.slice(-4)}${String(i).padStart(4, '0')}"><div class="message-${m.me ? 'out' : 'in'}">${m.me ? '' : '<span aria-hidden="true" data-icon="tail-in"></span>'}<div class="copyable-text" data-pre-plain-text="[${hm(m.min)}, ${date(m.min)}] ${esc(m.me ? 'Emma' : open.name)}: "><div><span class="selectable-text copyable-text"><span>${esc(m.body)}</span></span></div></div><div>${hm(m.min)}${m.me ? '<span data-icon="msg-dblcheck"></span>' : ''}</div></div></div></div>`;
  const main = open ? `<div id="main"><header><span dir="auto" title="${esc(open.name)}">${esc(open.name)}</span></header><div class="scroll"><div role="application">${open.msgs.map(bubble).join('')}</div></div><footer><div contenteditable="true" role="textbox" data-tab="10"></div></footer></div>` : '';
  const memory = { shape: 'fields', chats: chats.map((c) => ({ jid: `${c.phone}@c.us`, name: c.name, title: c.name, t: Math.floor(now / 1000 - last(c).min * 60), unread: c.unread || 0, complete: true, msgs: c.msgs.map((m) => ({ t: Math.floor(now / 1000 - m.min * 60), me: !!m.me, body: m.body })) })) };
  return `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title>
<style>body{margin:0;font:14px sans-serif;background:#fff;color:#111b21} #app{display:flex;height:100vh} #side{width:300px;overflow:auto} #main{flex:1;display:flex;flex-direction:column} .scroll{flex:1;overflow-y:auto} .message-in,.message-out{margin:6px 20px;width:fit-content} .message-out{margin-left:auto}</style></head><body>
<div id="app"><div id="side"><div contenteditable="true" role="textbox" data-tab="3"></div><div id="pane-side"><div role="grid" aria-label="Chat list" aria-rowcount="${chats.length}">${rows}</div></div></div>${main}</div>
<script>(${installMemory})(${JSON.stringify(memory).replace(/</g, '\\u003c')});</script></body></html>`;
}

// accounts：[{ id, name, chats }]。返回正在跑的软件：targets()、shell()、asked()、stop()、start()
async function openApp({ accounts, mainFile = path.join(__dirname, 'mcp-app-main.js'), testMain = '', customers = [] }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ai-'));
  const dir = path.join(home, 'waswitch');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=web.whatsapp.com',
    '-keyout', path.join(home, 'key.pem'), '-out', path.join(home, 'cert.pem')], { stdio: 'ignore' });
  // 每个号是独立的浏览器会话：第一次来的记一个 cookie，以后都给它同一份聊天
  const hits = [];
  const server = https.createServer({ key: fs.readFileSync(path.join(home, 'key.pem')), cert: fs.readFileSync(path.join(home, 'cert.pem')) }, (req, res) => {
    const had = /who=(\d+)/.exec(req.headers.cookie || '');
    const who = had ? Number(had[1]) : new Set(hits.map((h) => h.who)).size % accounts.length;
    if (req.url.startsWith('/favicon')) { res.writeHead(404); res.end(); return; }
    hits.push({ who, url: req.url });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `who=${who}; Max-Age=86400; Secure` });
    res.end(page(accounts[who].chats, new URL(req.url, 'https://x').searchParams.get('phone')));
  });
  const waPort = await freePort();
  await new Promise((r) => { server.listen(waPort, '127.0.0.1', r); });
  const cloud = await startCloud({});
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(accounts.map((a, i) => ({
    id: a.id, name: a.name, color: '#16A34A', proxy: '', mode: 'web', primary: i === 0,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: i + 1 },
  }))));
  fs.writeFileSync(path.join(dir, 'translate.json'), JSON.stringify({ autoDefaultOn: false }));
  const env = { ...process.env, XDG_CONFIG_HOME: home, HOME: home, USERPROFILE: home, ...teamOn(dir, cloud.url), ...(testMain ? { WASWITCH_TEST_MAIN: testMain } : {}) };
  delete env.CODEX_HOME;
  for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  const app = { home, dir, hits, env, child: null, port: 0 };
  app.targets = async () => { try { return await (await fetch(`http://127.0.0.1:${app.port}/json/list`)).json(); } catch { return []; } };
  app.until = async (fn, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  app.page = async (part) => { const t = await app.until(async () => (await app.targets()).find((x) => x.type === 'page' && x.url.includes(part))); if (!t) throw new Error(`没打开 ${part}`); return cdp(t.webSocketDebuggerUrl); };
  app.pages = async (part) => Promise.all((await app.targets()).filter((x) => x.url.includes(part)).map((t) => cdp(t.webSocketDebuggerUrl)));
  app.asked = () => { try { return fs.readFileSync(path.join(dir, 'asked.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  app.answer = (...list) => fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(list));
  app.start = async () => {
    app.port = await freePort();
    app.child = spawn(electron, ['--no-sandbox', `--remote-debugging-port=${app.port}`, '--ignore-certificate-errors', `--host-resolver-rules=MAP web.whatsapp.com:443 127.0.0.1:${waPort}`, mainFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    app.log = '';
    for (const s of [app.child.stdout, app.child.stderr]) s.on('data', (d) => { app.log += d; });
    await app.until(async () => (await app.targets()).filter((t) => t.url.includes('web.whatsapp.com')).length >= accounts.length, 40000);
  };
  app.stop = async () => {
    if (!app.child || app.child.exitCode !== null) return;
    const gone = new Promise((r) => { app.child.once('exit', r); });
    app.child.kill();
    await Promise.race([gone, sleep(5000)]);
    if (app.child.exitCode === null) app.child.kill('SIGKILL');
  };
  app.close = async () => { await app.stop(); server.close(); server.closeAllConnections(); cloud.close(); fs.rmSync(home, { recursive: true, force: true }); };
  await app.start();
  return app;
}

module.exports = { openApp, sleep };
