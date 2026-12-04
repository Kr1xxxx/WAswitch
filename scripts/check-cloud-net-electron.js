// 自检：src/cloud-net 在真的 Electron 网络栈上（Linux 用环境变量 http_proxy 当系统代理）。不联网，只连本机。
//   1. 系统代理开着能用：请求经过代理到假来财，mode() 还是 system；
//   2. 系统代理指向一个关掉的端口（Clash 关了、系统代理没关）：Chromium 报 ERR_PROXY_CONNECTION_FAILED，
//      马上改直连再发一次，请求到了假来财，mode() 变成 direct；
//   3. 取消的请求报 AbortError，不重发；netChanged() 之后回到 system。
// 假来财的域名 cloud.test 用 --host-resolver-rules 指到 127.0.0.1（不然本机地址不走代理）。
// 运行：node scripts/check-cloud-net-electron.js（Linux 无界面环境用 xvfb-run；它自己用 Electron 开两次）
const path = require('path');

if (!process.versions.electron) {
  const { spawn } = require('child_process');
  const electron = require('electron');
  const net = require('net');
  const http = require('http');
  const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  (async () => {
    // 假来财：记下收到的请求
    const got = [];
    const cloud = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { got.push({ url: req.url, body }); res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    });
    await new Promise((r) => cloud.listen(0, '127.0.0.1', r));
    // 能用的代理：只转发普通 http 请求，记下经过它的请求
    const viaProxy = [];
    const proxy = http.createServer((req, res) => {
      viaProxy.push(req.url);
      const u = new URL(req.url);
      const fwd = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      req.pipe(fwd);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const dead = await freePort(); // 没人听的端口
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/_proxy$/i.test(k)) delete env[k];
    delete env.DESKTOP_SESSION; delete env.XDG_CURRENT_DESKTOP; delete env.GNOME_DESKTOP_SESSION_ID; delete env.KDE_FULL_SESSION;
    const run = (proxyUrl, kase) => new Promise((resolve) => {
      const child = spawn(electron, ['--no-sandbox', '--host-resolver-rules=MAP cloud.test 127.0.0.1', __filename, kase, String(cloud.address().port)],
        { env: { ...env, http_proxy: proxyUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { out += c; });
      child.on('exit', (code) => resolve({ code, out }));
    });
    let failed = 0;
    for (const [name, proxyUrl, kase] of [['系统代理能用', `http://127.0.0.1:${proxy.address().port}`, 'live'], ['系统代理关掉了', `http://127.0.0.1:${dead}`, 'dead']]) {
      got.length = 0; viaProxy.length = 0;
      const r = await run(proxyUrl, kase);
      const lines = r.out.split('\n').filter((l) => /^(通过|失败)：/.test(l));
      for (const l of lines) console.log(`${name}｜${l}`);
      const passed = lines.length > 0 && lines.every((l) => l.startsWith('通过')) && r.out.includes('CLOUD_NET_DONE');
      if (kase === 'live' && !(viaProxy.length >= 1 && got.length >= 1)) { console.log(`失败：${name}｜请求没经过代理（代理收到 ${viaProxy.length}，来财收到 ${got.length}）`); failed += 1; }
      if (kase === 'dead' && !(got.length >= 1 && got[0].body === '{"v":1}')) { console.log(`失败：${name}｜改直连后来财没收到请求（${JSON.stringify(got)}）`); failed += 1; }
      if (!passed) { console.log(`失败：${name}｜Electron 里的检查没全部通过\n${r.out.slice(-2000)}`); failed += 1; }
    }
    cloud.close(); proxy.close();
    console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
    process.exit(failed ? 1 : 0);
  })();
} else {
  const { app } = require('electron');
  app.disableHardwareAcceleration();
  const kase = process.argv[process.argv.length - 2];
  const port = process.argv[process.argv.length - 1];
  const check = (ok, text) => console.log(`${ok ? '通过' : '失败'}：${text}`);
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const cloudNet = require(path.join(__dirname, '..', 'src', 'cloud-net'));
    const url = `http://cloud.test:${port}/api/device/sync`;
    try {
      const res = await cloudNet.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"v":1}', redirect: 'error', signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      check(res.status === 200 && text === '{"ok":true}' && res.headers.get('content-type') === 'application/json', `请求到了来财，回答读得出来（${res.status} ${text}）`);
      check(cloudNet.mode() === (kase === 'live' ? 'system' : 'direct'), `mode() 是 ${cloudNet.mode()}`);
      // 取消：报 AbortError，不重发
      const ac = new AbortController();
      ac.abort();
      let err = null;
      try { await cloudNet.fetch(url, { method: 'POST', body: '{"v":1}', redirect: 'error', signal: ac.signal }); } catch (e) { err = e; }
      check(err && err.name === 'AbortError', `取消的请求报 AbortError（${err && err.name}）`);
      await cloudNet.netChanged();
      check(cloudNet.mode() === 'system', 'netChanged() 之后回到 system');
    } catch (e) {
      check(false, `请求失败：${e && e.message}`);
    }
    console.log('CLOUD_NET_DONE');
    app.exit(0);
  });
}
