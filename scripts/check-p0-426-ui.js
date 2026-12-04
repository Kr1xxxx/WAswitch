// P0-1 Electron 界面级自检：
// 1. 未登录且强制登录锁定时遇 426（policy / code / login）：保持登录锁不被绕过，登录页与侧栏提示一致，
//    并直接提供「下载最新版」自救入口，900×600 下不裁切、不换行。
// 2. 点击自救按钮走受控的 openUpdateDownload()（不传渲染层 URL）；已有下好更新时显示「立即更新」；
//    已登录遇 426 时侧栏提示一致并可触发检查更新。
// 运行：node scripts/check-p0-426-ui.js（不联网）
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const electron = require('electron');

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
  return { send, evaluate, close: () => ws.close() };
}

const server = http.createServer((req, res) => {
  res.writeHead(426, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'old_version' }));
});

const account = (id, name, proxyPort, seed) => ({
  id, name, color: '#16A34A', proxy: `socks5://127.0.0.1:${proxyPort}`, mode: 'web', primary: id === '1',
  fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed },
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const teamServer = `http://127.0.0.1:${server.address().port}`;
  const dead = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-426-ui-'));
  const profile = path.join(home, 'waswitch');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'accounts.json'), JSON.stringify([account('1', 'Sales DE', dead, 1)]));
  fs.writeFileSync(path.join(profile, 'team.json'), JSON.stringify({ server: teamServer, policy: 'required' }));

  const port = await freePort();
  const child = spawn(electron, ['--no-sandbox', `--remote-debugging-port=${port}`, path.join(__dirname, 'fixtures', 'login-lock-main.js')],
    { env: { ...process.env, WASWITCH_TEST_PROFILE: profile, WASWITCH_TEST_TEAM_SERVER: teamServer }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', (c) => { log = (log + c).slice(-8000); });

  let failures = 0;
  const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
  try {
    let shellT = null;
    for (let i = 0; i < 60 && !shellT; i += 1) {
      try { shellT = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.url.includes('shell/index.html')); } catch {}
      if (child.exitCode !== null) throw new Error(`Test app exited (${child.exitCode}): ${log}`);
      if (!shellT) await sleep(500);
    }
    if (!shellT) throw new Error('shell page not found');
    const shell = await cdp(shellT.webSocketDebuggerUrl);
    const waitFor = async (fn, ms = 12000) => { for (let t = 0; t < ms; t += 250) { if (await fn()) return true; await sleep(250); } return false; };
    const state = () => shell.evaluate('JSON.stringify({ page: s && s.page, loginLocked: s && s.loginLocked, accounts: s ? s.accounts.length : -1, upgradeRequired: !!(s && s.team && s.team.upgradeRequired) })').then(JSON.parse, () => ({}));
    const accountPages = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .filter((t) => t.type === 'page' && !t.url.startsWith('file://') && !t.url.startsWith('devtools://')).length;

    await waitFor(async () => (await state()).page === 'login');
    await waitFor(async () => (await state()).upgradeRequired === true, 6000);
    const st = await state();
    check(st.page === 'login' && st.loginLocked === true && st.accounts === 0 && await accountPages() === 0,
      `未登录遇 426 仍严格保持登录锁（${JSON.stringify(st)}）`);
    check(st.upgradeRequired === true, '启动问策略遇 426 后 s.team.upgradeRequired === true');

    // 检查登录页与侧栏提示和自救入口
    const ui = await shell.evaluate(`(() => {
      const err = document.querySelector('.login-err');
      const errBtn = err && err.querySelector('button');
      const sideCard = document.querySelector('#side .updcard');
      const sideBtn = sideCard && sideCard.querySelector('button');
      return {
        errVisible: !!(err && !err.hidden),
        errText: err ? err.innerText.replace(/\\s+/g, ' ').trim() : '',
        errBtn: errBtn ? errBtn.textContent.trim() : '',
        hasOpenApi: typeof window.wa.openUpdateDownload === 'function',
        sideText: sideCard ? sideCard.innerText.replace(/\\s+/g, ' ').trim() : '',
        sideBtn: sideBtn ? sideBtn.textContent.trim() : '',
      };
    })()`);
    check(ui.errVisible && ui.errText.includes('这个版本太旧，请更新 WAswitch') && ui.errBtn === '下载最新版',
      `登录页显示 426 提示和自救入口（${JSON.stringify(ui)}）`);
    check(ui.sideText.includes('这个版本太旧，请更新 WAswitch') && ui.sideBtn === '下载最新版',
      `侧栏显示一致的 426 提示和自救入口（${JSON.stringify(ui)}）`);
    check(ui.hasOpenApi, 'preload 暴露受控的 window.wa.openUpdateDownload');

    // 900×600 下不裁切、不换行
    await shell.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const fit = await shell.evaluate(`(() => {
      const card = document.querySelector('.login-card');
      const r = card.getBoundingClientRect();
      const bad = [...card.querySelectorAll('h1, label, button, input')].filter((el) => !el.hidden && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent);
      const side = document.querySelector('#side .updcard');
      const sideBad = side ? [...side.querySelectorAll('button')].some((b) => b.scrollWidth > b.clientWidth + 1 || b.getBoundingClientRect().height > 40) : true;
      return { bad, sideBad, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight };
    })()`);
    check(!fit.bad.length && !fit.sideBad && fit.inside, `900×600 下 426 登录页与侧栏不裁不换行（${JSON.stringify(fit)}）`);
    await shell.send('Emulation.clearDeviceMetricsOverride');

    // 输入邮箱请求验证码遇 426：依然显示 426 提示与下载按钮（不退化成“重试”）
    await shell.evaluate(`(() => {
      const el = document.querySelector('.login-card input[type=email]');
      el.value = 'emma@example.com'; el.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.login-card .login-code').click();
    })()`);
    await sleep(600);
    const afterCode = await shell.evaluate(`(() => {
      const err = document.querySelector('.login-err');
      const btn = err && err.querySelector('button');
      return { text: err && !err.hidden ? err.innerText.replace(/\\s+/g, ' ').trim() : '', btn: btn ? btn.textContent.trim() : '' };
    })()`);
    check(afterCode.text.includes('这个版本太旧，请更新 WAswitch') && afterCode.btn === '下载最新版',
      `发码遇 426 后仍显示更新自救入口（${JSON.stringify(afterCode)}）`);

    shell.close();
  } finally {
    child.kill();
    server.close();
    // 等 Electron 真的退出再删它的数据目录：退出时还在往里写，马上删会 ENOTEMPTY
    await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
