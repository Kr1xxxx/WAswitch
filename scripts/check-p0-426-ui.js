// P0-1 Electron 界面级自检：
// 1. 未登录且强制登录锁定时遇 426（policy / code / login）：保持登录锁不被绕过，登录页与侧栏提示一致，
//    提示联系管理员获取最新安装包（不再暴露会 404 的公开 GitHub 外链按钮），900×600 下不裁切、不溢出。
// 2. preload 已移除 openUpdateDownload / openSource 外链接口；发码遇 426 后仍保持中文升级引导（不退化成「重试」）。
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

let policy426 = true;
let codeHits = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/api/device/policy' && !policy426) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ v: 1, login: 'required' }));
    return;
  }
  if (req.url === '/api/device/code') codeHits += 1;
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
  const launchShell = async (teamServer) => {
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
    let shellT = null;
    for (let i = 0; i < 60 && !shellT; i += 1) {
      try { shellT = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.url.includes('shell/index.html')); } catch {}
      if (child.exitCode !== null) throw new Error(`Test app exited (${child.exitCode}): ${log}`);
      if (!shellT) await sleep(500);
    }
    if (!shellT) throw new Error('shell page not found');
    const shell = await cdp(shellT.webSocketDebuggerUrl);
    const cleanup = async () => {
      shell.close();
      child.kill();
      // 等 Electron 真的退出再删它的数据目录：退出时还在往里写，马上删会 ENOTEMPTY
      await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    };
    return { port, shell, cleanup };
  };

  let failures = 0;
  const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
  try {
    // 阶段 1：启动问策略即遇 426
    policy426 = true;
    codeHits = 0;
    const p1 = await launchShell(teamServer);
    try {
      const { port, shell } = p1;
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

      // 检查登录页与侧栏提示（426 单入口收口：右侧诊断条提示联系管理员获取最新安装包且无 404 外链按钮/无工程错误码，左栏不叠加全宽更新卡，仅遥测位琥珀微灯显示「需更新」）
      const ui = await shell.evaluate(`(() => {
        const err = document.querySelector('.login-err');
        const errBtn = err && err.querySelector('button');
        const sideUpdCard = document.querySelector('#side .updcard');
        const sideTele = document.querySelector('#side .ob-status-card');
        const sideWarnLed = sideTele && sideTele.querySelector('.ob-led.dark-warn');
        const email = document.querySelector('.login-card input[type=email]');
        const codeBtn = document.querySelector('.login-card .login-code');
        return {
          errVisible: !!(err && !err.hidden),
          errText: err ? err.innerText.replace(/\\s+/g, ' ').trim() : '',
          errBtn: errBtn ? errBtn.textContent.trim() : '',
          hasDiagCode: !!document.querySelector('.diag-code'),
          hasOpenDownload: typeof window.wa.openUpdateDownload === 'function',
          hasOpenSource: typeof window.wa.openSource === 'function',
          hasSideUpdCard: !!sideUpdCard,
          sideTeleText: sideTele ? sideTele.innerText.replace(/\\s+/g, ' ').trim() : '',
          hasSideWarnLed: !!sideWarnLed,
          emailDisabled: !!(email && email.disabled),
          codeBtnDisabled: !!(codeBtn && codeBtn.disabled),
        };
      })()`);
      check(ui.errVisible && ui.errText.includes('这个版本太旧，请联系管理员获取最新安装包') && ui.errBtn === '',
        `登录页显示 426 联系管理员提示且无 404 外链按钮（${JSON.stringify(ui)}）`);
      check(!ui.hasDiagCode && !/HTTP 426|UPGRADE_REQUIRED/.test(ui.errText),
        `登录页不暴露工程错误码（${JSON.stringify(ui)}）`);
      check(ui.emailDisabled && ui.codeBtnDisabled,
        `426 锁屏态下邮箱框与获取验证码按钮均已禁用（${JSON.stringify(ui)}）`);
      check(!ui.hasSideUpdCard && ui.hasSideWarnLed && ui.sideTeleText.includes('需更新'),
        `426 左栏不叠加更新卡，遥测位琥珀微灯显示「需更新」（${JSON.stringify(ui)}）`);
      check(!ui.hasOpenDownload && !ui.hasOpenSource, 'preload 已移除公开仓库外链接口');

      // 900×600 下不裁切、不溢出
      await shell.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      const fit = await shell.evaluate(`(() => {
        const card = document.querySelector('.login-card');
        const r = card.getBoundingClientRect();
        const bad = [...card.querySelectorAll('h1, label, button, input')].filter((el) => !el.hidden && el.offsetParent && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent);
        const err = card.querySelector('.login-err');
        const errBad = !err || err.hidden || err.scrollWidth > err.clientWidth + 1;
        const side = document.querySelector('#side .ob-status-card');
        const sideBad = !side || side.scrollWidth > side.clientWidth + 1;
        const content = document.getElementById('content');
        return { bad, errBad, sideBad, noHorizOverflow: content.scrollWidth <= content.clientWidth + 1, insideX: r.left >= 0 && r.right <= innerWidth };
      })()`);
      check(!fit.bad.length && !fit.errBad && !fit.sideBad && fit.noHorizOverflow && fit.insideX, `900×600 下 426 登录页与侧栏不裁不溢出（${JSON.stringify(fit)}）`);
      await shell.send('Emulation.clearDeviceMetricsOverride');

      // 426 锁屏下点击已禁用的发码按钮不发出网络请求
      await shell.evaluate(`(() => { document.querySelector('.login-card .login-code').click(); })()`);
      await sleep(300);
      check(codeHits === 0, `426 已禁用状态下点击发码按钮不发出请求（codeHits=${codeHits}）`);
    } finally {
      await p1.cleanup();
    }

    // 阶段 2：策略返回 200，真实点击启用态「获取验证码」触发 /api/device/code 返回 426
    policy426 = false;
    codeHits = 0;
    const p2 = await launchShell(teamServer);
    try {
      const { shell } = p2;
      const waitFor = async (fn, ms = 12000) => { for (let t = 0; t < ms; t += 250) { if (await fn()) return true; await sleep(250); } return false; };
      const state = () => shell.evaluate('JSON.stringify({ page: s && s.page, upgradeRequired: !!(s && s.team && s.team.upgradeRequired) })').then(JSON.parse, () => ({}));
      await waitFor(async () => (await state()).page === 'login');
      await sleep(400);
      const beforeCode = await shell.evaluate(`(() => ({
        emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
        codeBtnDisabled: document.querySelector('.login-card .login-code').disabled,
      }))()`);
      check(!beforeCode.emailDisabled && !beforeCode.codeBtnDisabled,
        `策略 200 时表单处于可操作态（${JSON.stringify(beforeCode)}）`);

      await shell.evaluate(`(() => {
        const el = document.querySelector('.login-card input[type=email]');
        el.value = 'emma@example.com'; el.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.login-card .login-code').click();
      })()`);
      await waitFor(async () => (await state()).upgradeRequired === true, 6000);
      const afterCode = await shell.evaluate(`(() => {
        const err = document.querySelector('.login-err');
        const btn = err && err.querySelector('button');
        return {
          text: err && !err.hidden ? err.innerText.replace(/\\s+/g, ' ').trim() : '',
          btn: btn ? btn.textContent.trim() : '',
          hasDiagCode: !!document.querySelector('.diag-code'),
          emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
          codeBtnDisabled: document.querySelector('.login-card .login-code').disabled,
        };
      })()`);
      check(codeHits >= 1 && afterCode.text.includes('这个版本太旧，请联系管理员获取最新安装包') && afterCode.btn === '' && !afterCode.hasDiagCode && afterCode.emailDisabled && afterCode.codeBtnDisabled,
        `真实发码遇 426（codeHits=${codeHits}）后切换联系管理员升级提示且锁定表单、不退化成重试（${JSON.stringify(afterCode)}）`);

      // 阶段 3：已登录状态下收到 426，展示整页「必须更新 WAswitch」锁屏界面（一句话写版本 + 实时下载进度 + 立即更新 + 退出登录）
      const fullPage = await shell.evaluate(`(() => {
        s = {
          ...s,
          page: 'account',
          loginLocked: false,
          panelOpen: true,
          team: { ...(s.team || {}), login: 'ok', upgradeRequired: true, minVersion: '1.0.45' },
          update: { status: 'downloading', current: '1.0.39', version: '1.0.45', percent: 64, manual: false },
        };
        render(true);
        const card = document.querySelector('.upgrade-card');
        const prog = card && card.querySelector('[role=progressbar]');
        const dlBtn = card && card.querySelector('.upg-primary');
        const logoutBtn = card && card.querySelector('.upg-logout');
        const dlSnap = {
          shown: !!card && !document.getElementById('lock').hidden && document.getElementById('topbar').hidden && document.getElementById('panel').hidden,
          title: card ? card.querySelector('h1')?.textContent.trim() : '',
          text: card ? card.innerText.replace(/\\s+/g, ' ').trim() : '',
          pct: prog ? prog.getAttribute('aria-valuenow') : '',
          dlBtnText: dlBtn ? dlBtn.textContent.trim() : '',
          dlBtnDisabled: !!(dlBtn && dlBtn.disabled),
          hasLogout: !!logoutBtn,
          sideHasUpdCard: !!document.querySelector('#side .updcard'),
          sideAllDisabled: [...document.querySelectorAll('#side button')].every((b) => b.disabled),
        };
        // manual=true 下载文案区分
        s = { ...s, update: { status: 'downloading', current: '1.0.39', version: '1.0.45', percent: 64, manual: true } };
        render(true);
        const manualText = document.querySelector('.upgrade-card .upg-status')?.textContent.trim() || '';
        // downloaded 就绪态：左栏无绿底更新卡、无设置绿点、侧栏点设置不切入设置列表
        s = { ...s, update: { status: 'downloaded', current: '1.0.39', version: '1.0.45', percent: 100, manual: false } };
        render(true);
        const readyBtn = document.querySelector('.upgrade-card .upg-primary');
        const gearBtn = document.querySelector('#side button[aria-label="设置"]');
        if (gearBtn) gearBtn.click();
        const readySnap = {
          readyBtnText: readyBtn ? readyBtn.textContent.trim() : '',
          readyBtnDisabled: !!(readyBtn && readyBtn.disabled),
          readySideHasUpdCard: !!document.querySelector('#side .updcard'),
          readySideHasDot: !!document.querySelector('#side .foot .dot.new'),
          stayedOutOfSettings: !document.querySelector('#side .back'),
        };
        // 第二轮第 16 条：各状态一句话、一个按钮（或没有按钮）
        const look = (update, team) => {
          s = { ...s, update, team: { ...s.team, ...(team || {}) } };
          render(true);
          const c = document.querySelector('.upgrade-card');
          const p = c.querySelector('.upg-primary');
          const out = c.querySelector('.upg-logout');
          const cs = getComputedStyle(c);
          return {
            lead: c.querySelector('.upg-lead')?.textContent.trim() || '',
            status: c.querySelector('.upg-status')?.textContent.trim() || '',
            primary: p ? p.textContent.trim() : '',
            primaryFirst: !p || !out || !!(p.compareDocumentPosition(out) & Node.DOCUMENT_POSITION_FOLLOWING),
            logoutLeft: out ? Math.abs(out.getBoundingClientRect().left - (c.getBoundingClientRect().left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth))) <= 1 : null,
            pctText: c.querySelector('.upg-bar-row .pct')?.textContent.trim() || '',
            leftovers: ['.upg-badge', '.upg-versions'].filter((sel) => c.querySelector(sel)),
            hasV: /v\\d/.test(c.innerText),
          };
        };
        const states = {
          downloading: look({ status: 'downloading', current: '1.0.39', version: '1.0.45', percent: 64, manual: false }),
          downloaded: look({ status: 'downloaded', current: '1.0.39', version: '1.0.45', percent: 100, manual: false }),
          downloadedManual: look({ status: 'downloaded', current: '1.0.39', version: '1.0.45', percent: 100, manual: true }),
          checking: look({ status: 'checking', current: '1.0.39' }),
          idle: look({ status: 'idle', current: '1.0.39' }),
          error: look({ status: 'error', current: '1.0.39', errorText: '连不上更新服务器' }),
          errorPlain: look({ status: 'error', current: '1.0.39' }),
          off: look({ status: 'off', current: '1.0.39' }),
          targetOnly: look({ status: 'idle', current: '1.0.39', version: '1.0.45' }, { minVersion: '' }),
          noVersion: look({ status: 'idle' }, { minVersion: '' }),
        };
        s = { ...s, team: { ...s.team, minVersion: '1.0.45' } };
        return { ...dlSnap, manualText, ...readySnap, states };
      })()`);
      check(fullPage.shown && fullPage.title === '必须更新 WAswitch' && fullPage.pct === '64' && fullPage.hasLogout && fullPage.readyBtnText === '立即更新' && !fullPage.readyBtnDisabled,
        `已登录 426 展示整页必更新界面（下载进度、立即更新与退出登录，${JSON.stringify(fullPage)}）`);
      check(!fullPage.sideHasUpdCard && fullPage.sideAllDisabled && !fullPage.readySideHasUpdCard && !fullPage.readySideHasDot && fullPage.stayedOutOfSettings,
        `设计 P1 #1：426 锁屏态左栏无重复更新卡与设置绿点，所有侧栏按钮禁用且无法切入设置列表（${JSON.stringify(fullPage)}）`);
      check(fullPage.manualText === '下载完会打开安装包',
        `manual=true 下载中写「下载完会打开安装包」（${fullPage.manualText}）`);
      const S = fullPage.states;
      check(Object.values(S).every((x) => !x.leftovers.length && !x.hasV), `不再有「需更新」徽标和版本格子，版本号不带 v（${JSON.stringify(S)}）`);
      check(S.downloading.lead === '现在是 1.0.39，要 1.0.45 以上才能继续用。', `有最低要求时一句话写清版本（${S.downloading.lead}）`);
      check(S.targetOnly.lead === '现在是 1.0.39，要更新到 1.0.45 才能继续用。', `只有目标版本时写「要更新到」（${S.targetOnly.lead}）`);
      check(S.noVersion.lead === '这个版本太旧，要更新才能继续用。', `读不到版本号时（${S.noVersion.lead}）`);
      check(S.downloading.primary === '' && S.downloading.status === '下载完自动安装' && S.downloading.pctText === '64%' && S.downloading.logoutLeft,
        `下载中没有主按钮，进度条带百分比，「退出登录」单独靠左（${JSON.stringify(S.downloading)}）`);
      check(S.downloaded.primary === '立即更新' && S.downloaded.status === '新版本已下载好' && S.downloaded.primaryFirst,
        `下载完主按钮是「立即更新」，排在「退出登录」前面（${JSON.stringify(S.downloaded)}）`);
      check(S.downloadedManual.primary === '打开安装包' && S.downloadedManual.status === '新版本已下载好', `手动安装包下载完是「打开安装包」（${JSON.stringify(S.downloadedManual)}）`);
      check(S.checking.primary === '' && S.checking.status === '正在检查更新…' && S.checking.logoutLeft, `检查中不放按不了的按钮（${JSON.stringify(S.checking)}）`);
      check(S.idle.primary === '立即更新' && S.idle.status === '点「立即更新」开始下载。', `空闲（${JSON.stringify(S.idle)}）`);
      check(S.error.primary === '立即更新' && S.error.status === '连不上更新服务器' && S.errorPlain.status === '检查更新失败，请再试一次。', `出错（${JSON.stringify([S.error, S.errorPlain])}）`);
      check(S.off.primary === '' && S.off.status === '这种安装方式不能自动更新，请找管理员要最新的安装包。' && S.off.logoutLeft, `不能自动更新（${JSON.stringify(S.off)}）`);
    } finally {
      await p2.cleanup();
    }
  } finally {
    server.close();
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
