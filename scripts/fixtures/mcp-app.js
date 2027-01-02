// 打开真的软件（从源码），连上本机仿的 web.whatsapp.com：每个号一份聊天，左边有对话列表，内存里有全部对话
// （照 fixtures/wa-live.js：能点开对话、打字、发送），打开 /send?phone=号码 会进那个对话。发出去的记在 app.sent。给 check-mcp-app.js 用。不联网。
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const https = require('https');
const electron = require('electron');
const { startCloud, teamOn } = require('./cloud-team');
const { writeFileAtomic } = require('../../src/atomic');
const { page } = require('./wa-live');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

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

// accounts：[{ id, name, chats }]。返回正在跑的软件：targets()、shell()、asked()、stop()、start()
async function openApp({ accounts, mainFile = path.join(__dirname, 'mcp-app-main.js'), testMain = '', customers = [] }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ai-'));
  const dir = path.join(home, 'waswitch');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=web.whatsapp.com',
    '-keyout', path.join(home, 'key.pem'), '-out', path.join(home, 'cert.pem')], { stdio: 'ignore' });
  // 每个号是独立的浏览器会话：第一次来的记一个 cookie，以后都给它同一份聊天
  const hits = [];
  const sent = [];
  const server = https.createServer({ key: fs.readFileSync(path.join(home, 'key.pem')), cert: fs.readFileSync(path.join(home, 'cert.pem')) }, (req, res) => {
    const had = /who=(\d+)/.exec(req.headers.cookie || '');
    const who = had ? Number(had[1]) : new Set(hits.map((h) => h.who)).size % accounts.length;
    if (req.url.startsWith('/favicon')) { res.writeHead(404); res.end(); return; }
    if (req.url === '/sent') { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { sent.push({ from: accounts[who].name, ...JSON.parse(b) }); res.writeHead(204); res.end(); }); return; }
    hits.push({ who, url: req.url, at: new Date().toISOString() });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `who=${who}; Max-Age=86400; Secure` });
    res.end(page({ chats: accounts[who].chats, openPhone: new URL(req.url, 'https://x').searchParams.get('phone') || '' }));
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
  // LC_ALL：Linux 上没设中文或 UTF-8 时，带中文的路径拖不进页面
  const env = { ...process.env, XDG_CONFIG_HOME: home, HOME: home, USERPROFILE: home, LC_ALL: 'C.UTF-8', ...teamOn(dir, cloud.url), ...(testMain ? { WASWITCH_TEST_MAIN: testMain } : {}) };
  delete env.CODEX_HOME;
  for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  const app = { home, dir, hits, sent, env, child: null, port: 0 };
  app.targets = async () => { try { return await (await fetch(`http://127.0.0.1:${app.port}/json/list`)).json(); } catch { return []; } };
  app.until = async (fn, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  app.page = async (part) => { const t = await app.until(async () => (await app.targets()).find((x) => x.type === 'page' && x.url.includes(part))); if (!t) throw new Error(`没打开 ${part}`); return cdp(t.webSocketDebuggerUrl); };
  app.pages = async (part) => Promise.all((await app.targets()).filter((x) => x.url.includes(part)).map((t) => cdp(t.webSocketDebuggerUrl)));
  app.asked = () => { try { return fs.readFileSync(path.join(dir, 'asked.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  // 整份换上去：软件那头每 50 毫秒读一次（mcp-app-main.js），直接写会让它读到写了一半的，报错后软件提示重启，后面全卡住
  app.answer = (...list) => writeFileAtomic(path.join(dir, 'answers.json'), JSON.stringify(list));
  app.start = async () => {
    app.port = await freePort();
    app.child = spawn(electron, ['--no-sandbox', `--remote-debugging-port=${app.port}`, '--ignore-certificate-errors', `--host-resolver-rules=MAP web.whatsapp.com:443 127.0.0.1:${waPort}`, mainFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    app.log = '';
    for (const s of [app.child.stdout, app.child.stderr]) s.on('data', (d) => { app.log += String(d).replace(/^(?=.)/gm, `${new Date().toISOString().slice(11, 23)} `); });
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
