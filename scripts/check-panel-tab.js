// 自检：右侧工作台默认页签与切换稳定性：
//   1) 未登录/未开通 AI 时平稳降级停在「翻译」（老配置 panelTab: 'customers'/'replies' 不生效，不写盘 panelTab）；
//   2) 切账号稳停当前页签不踢回「翻译」（填表单时表单不被冲掉）；
//   3) 已登录且服务端开通 AI 回复（reply: true, ready: true）时，冷启动异步拿到 cloudCaps 自动切入「AI 回复」，切账号仍稳停「AI 回复」；
//   4) 冷启动拿到 cloudCaps 前用户先手动选了「客户资料」，异步到达 reply: true 不覆盖用户选择（userPickedTab 防竞态）；
//   5) 额度用完（over_budget: true, reply: true）仍停在「AI 回复」；窄屏（< 1000px）自动收起工作台。
// 窗口要够宽（不到 1000 宽工作台默认收起）：Linux 无界面环境用 xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/check-panel-tab.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const electron = require('electron');
const { startCloud, teamOn, CLOUD_MAIN, EMAIL, CODE } = require('./fixtures/cloud-team');

const root = path.join(__dirname, '..');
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

const account = (id, name, proxyPort, seed) => ({
  id, name, color: '#16A34A', proxy: `socks5://127.0.0.1:${proxyPort}`, mode: 'web', primary: id === '1',
  fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed },
});

// 启动软件，返回 { child, shell }；shell.evaluate 在软件界面里跑
async function launch(profile, { mainFile = path.join(__dirname, 'fixtures', 'view-race-main.js'), envExtra = {} } = {}) {
  const port = await freePort();
  // HOME/XDG_CONFIG_HOME alone do not isolate Electron's userData on macOS.
  const child = spawn(electron, ['--no-sandbox', `--remote-debugging-port=${port}`, mainFile],
    { env: { ...process.env, WASWITCH_TEST_PROFILE: profile, ...envExtra }, stdio: ['ignore', 'ignore', 'pipe'] });
  let startupError = '';
  child.stderr.on('data', (chunk) => { startupError = (startupError + chunk).slice(-6000); });
  let shellT = null;
  for (let i = 0; i < 60 && !shellT; i++) {
    try { shellT = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.url.includes('index.html')); } catch {}
    if (child.exitCode !== null) throw new Error(`Test app exited (${child.exitCode}): ${startupError}`);
    if (!shellT) await sleep(500);
  }
  if (!shellT) throw new Error('shell page not found');
  return { child, shell: await cdp(shellT.webSocketDebuggerUrl) };
}

(async () => {
  const dead = [await freePort(), await freePort()];
  const mkProfile = (settings) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-paneltab-'));
    const profile = path.join(home, 'waswitch');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'accounts.json'), JSON.stringify([account('1', '测试号一', dead[0], 1), account('2', '测试号二', dead[1], 2)]));
    if (settings) fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(settings));
    return profile;
  };
  let failures = 0;
  const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
  const children = [];
  // 工作台现在选中的是哪一页（没展开 = 'closed'）
  const tabOf = (shell) => shell.evaluate(`(() => {
    const p = document.getElementById('panel');
    if (!p || p.hidden) return 'closed';
    const on = p.querySelector('.wb-tabs .tb-tab[aria-selected="true"]');
    return on ? on.textContent.replace(/\\d+\\+?$/, '').trim() : 'none';
  })()`);
  const waitTab = async (shell, want, ms = 4000) => {
    let got = '';
    for (let t = 0; t < ms; t += 200) { got = await tabOf(shell); if (got === want) return got; await sleep(200); }
    return got;
  };
  const clickTab = (shell, label) => shell.evaluate(`(() => { const b = [...document.querySelectorAll('#panel .wb-tabs .tb-tab')].find((x) => x.textContent.includes(${JSON.stringify(label)})); if (b) b.click(); return !!b; })()`);
  const clickBtn = (shell, label) => shell.evaluate(`(() => { const b = [...document.querySelectorAll('#panel .pn-btn')].find((x) => x.textContent === ${JSON.stringify(label)}); if (b) b.click(); return !!b; })()`);
  try {
    // 1) 未登录/无 AI 权限：老设置文件里留着 panelTab: 'customers'，仍平稳停在「翻译」
    const profile = mkProfile({ panelTab: 'customers' });
    let app = await launch(profile);
    children.push(app.child);
    let { shell } = app;
    check(await waitTab(shell, '翻译') === '翻译', '无 AI 权限启动时老配置 panelTab: customers 仍平稳停在“翻译”');
    // 2) 点客户资料，换号：稳停「客户资料」不踢回「翻译」
    await clickTab(shell, '客户资料');
    check(await waitTab(shell, '客户资料') === '客户资料', '点“客户资料”后停在客户资料');
    await shell.evaluate(`window.wa.switchTo('2')`);
    await sleep(600);
    check(await tabOf(shell) === '客户资料', '换到第二个号后仍稳停“客户资料”不踢回“翻译”');
    // 3) 填表单时换号不跳、表单不丢
    check(await clickBtn(shell, '新建'), '客户资料页有“新建”');
    await sleep(300);
    const formOn = () => shell.evaluate(`!!document.querySelector('#panel .pn-form')`);
    check(await formOn(), '点“新建”打开了表单');
    await shell.evaluate(`window.wa.switchTo('1')`);
    await sleep(800);
    check(await tabOf(shell) === '客户资料' && await formOn(), '填着表单时换号：还在客户资料，表单没被冲掉');
    await clickBtn(shell, '取消');
    await sleep(300);
    await shell.evaluate(`window.wa.switchTo('2')`);
    await sleep(600);
    check(await tabOf(shell) === '客户资料', '表单关了以后换号仍稳停“客户资料”');
    shell.close();
    app.child.kill();

    // 1b) 老设置文件里留着 panelTab: 'replies'（话术页去掉了）
    app = await launch(mkProfile({ panelTab: 'replies' }));
    children.push(app.child);
    check(await waitTab(app.shell, '翻译') === '翻译', '启动时设置文件里留着 panelTab: replies，工作台平稳停在“翻译”');
    app.shell.close();
    app.child.kill();

    // 4) 没有话术页；不记上次的页：点客户资料后退出，再启动
    const profile2 = mkProfile(null);
    app = await launch(profile2);
    children.push(app.child);
    shell = app.shell;
    check(await waitTab(shell, '翻译') === '翻译', '未登录新装启动平稳停在“翻译”');
    const labels = await shell.evaluate(`[...document.querySelectorAll('#panel .wb-tabs .tb-tab')].map((b) => b.textContent.replace(/\\d+\\+?$/, '').trim())`);
    check(!labels.includes('话术') && labels.slice(0, 2).join('|') === '客户资料|翻译', `页签里没有“话术”（${JSON.stringify(labels)}）`);
    await shell.evaluate(`window.wa.panelTab('replies')`);
    await sleep(500);
    check(await tabOf(shell) === '翻译', '界面发来 panelTab(replies)：不认得，还在“翻译”');
    await clickTab(shell, '客户资料');
    check(await waitTab(shell, '客户资料') === '客户资料', '点“客户资料”后停在客户资料');
    await sleep(500);
    shell.close();
    app.child.kill();
    await sleep(800);
    const file = path.join(profile2, 'settings.json');
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    check(!('panelTab' in saved), `设置文件里没有 panelTab（${JSON.stringify(saved.panelTab)}）`);
    app = await launch(profile2);
    children.push(app.child);
    check(await waitTab(app.shell, '翻译') === '翻译', '退出再启动（无 AI 权限）：停在“翻译”，不是上次的客户资料');
    app.shell.close();
    app.child.kill();

    // 5) 已登录且服务端开通 AI 回复：冷启动异步拿到 cloudCaps 后自动切入「AI 回复」，切号不踢回「翻译」；冷启动先手点页签不被覆盖；额度用完仍停「AI 回复」；
    //    以及 I-1 回归：askCaps 失权与 optional 模式下 team:logout 在工作台收起态下不弹开工作台、不污染 userPickedTab
    let statusDelay = 0;
    let statusOver = false;
    let statusReply = true;
    let releaseStatus = null;
    const cloud = await startCloud({
      policy: 'optional',
      status: async () => {
        if (statusDelay < 0) await new Promise((r) => { releaseStatus = r; });
        else if (statusDelay > 0) await sleep(statusDelay);
        return {
          status: 200,
          body: {
            ok: true, ready: true, over_budget: statusOver, reply: statusReply, customers: false, todo: false,
            reply_models: statusReply ? [
              { id: 'auto', label: '自动', hint: '推荐' },
              { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
              { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
            ] : [],
            reply_default_model: statusReply ? 'gemini:gemini-3.8-flash' : '',
          },
        };
      },
    });
    const stateOf = (sh) => sh.evaluate(`({ panelOpen: !!(s && s.panelOpen), panelTab: s ? s.panelTab : '', page: s ? s.page : '', loginLocked: !!(s && s.loginLocked), hidden: !!document.getElementById('panel')?.hidden })`);
    const waitState = async (sh, pred, ms = 6000) => {
      let cur = null;
      for (let t = 0; t < ms; t += 150) { cur = await stateOf(sh); if (pred(cur)) return cur; await sleep(150); }
      return cur;
    };
    try {
      const profileAi = mkProfile(null);
      const envAi = teamOn(profileAi, cloud.url);
      app = await launch(profileAi, { mainFile: CLOUD_MAIN, envExtra: envAi });
      children.push(app.child);
      check(await waitTab(app.shell, 'AI 回复', 8000) === 'AI 回复', '宽屏启动且服务端开通 AI 回复：自动切入「AI 回复」');
      await app.shell.evaluate(`window.wa.switchTo('2')`);
      await sleep(700);
      check(await tabOf(app.shell) === 'AI 回复', '切账号后稳停「AI 回复」不踢回「翻译」');
      app.shell.close();
      app.child.kill();

      // 5b) 冷启动竞态：ai/status 尚未回来前先平稳停在「翻译」，用户主动切去「客户资料」后，ai/status 回来拿到 reply: true 不覆盖用户选择
      statusDelay = -1;
      releaseStatus = null;
      const profileRace = mkProfile(null);
      const envRace = teamOn(profileRace, cloud.url);
      app = await launch(profileRace, { mainFile: CLOUD_MAIN, envExtra: envRace });
      children.push(app.child);
      check(await waitTab(app.shell, '翻译', 5000) === '翻译', '拿到 cloudCaps 前先平稳停在「翻译」不闪空白 AI 页');
      await clickTab(app.shell, '客户资料');
      check(await waitTab(app.shell, '客户资料', 3000) === '客户资料', '用户冷启动期间手动切去「客户资料」');
      for (let i = 0; i < 40 && !releaseStatus; i += 1) await sleep(100);
      if (releaseStatus) releaseStatus();
      await sleep(800);
      const raceTabs = await app.shell.evaluate(`[...document.querySelectorAll('#panel .wb-tabs .tb-tab')].map((b) => b.textContent.replace(/\\d+\\+?$/, '').trim())`);
      check(raceTabs.includes('AI 回复') && await tabOf(app.shell) === '客户资料', `cloudCaps 异步到达后出现 AI 页签但不覆盖用户已选的「客户资料」（tab=${await tabOf(app.shell)}, tabs=${JSON.stringify(raceTabs)}）`);
      app.shell.close();
      app.child.kill();

      // 5c) 额度用完仍留在 AI 回复页（方便看历史建议卡）
      statusDelay = 0;
      statusOver = true;
      const profileOver = mkProfile(null);
      const envOver = teamOn(profileOver, cloud.url);
      app = await launch(profileOver, { mainFile: CLOUD_MAIN, envExtra: envOver });
      children.push(app.child);
      check(await waitTab(app.shell, 'AI 回复', 8000) === 'AI 回复', 'AI 额度用完（over_budget: true）仍默认打开并留在「AI 回复」页');
      app.shell.close();
      app.child.kill();

      // 5d) I-1 回归：askCaps 失权（工作台收起态 + 展开态）不弹开收起的工作台、不污染 userPickedTab，恢复 reply: true 后仍可落回「AI 回复」
      statusOver = false;
      statusReply = true;
      const profileDrop = mkProfile(null);
      const envDrop = { ...teamOn(profileDrop, cloud.url, { policy: 'optional' }), WASWITCH_TEST_CAPS_MS: '250' };
      app = await launch(profileDrop, { mainFile: CLOUD_MAIN, envExtra: envDrop });
      children.push(app.child);
      check(await waitTab(app.shell, 'AI 回复', 8000) === 'AI 回复', 'I-1 准备：宽屏启动自动落入「AI 回复」');
      await app.shell.evaluate(`window.wa.panelToggle(false)`);
      let st = await waitState(app.shell, (x) => !x.panelOpen && x.hidden);
      check(!st.panelOpen && st.hidden, 'I-1：用户收起工作台');
      statusReply = false;
      await sleep(350);
      await app.shell.evaluate(`dockFetch()`);
      st = await waitState(app.shell, (x) => x.panelTab === 'translate');
      await sleep(400);
      st = await stateOf(app.shell);
      check(!st.panelOpen && st.hidden && st.panelTab === 'translate', `I-1 askCaps 收起态失权：降级到翻译且不弹开工作台（${JSON.stringify(st)}）`);
      statusReply = true;
      await sleep(350);
      await app.shell.evaluate(`dockFetch()`);
      st = await waitState(app.shell, (x) => x.panelTab === 'ai');
      check(!st.panelOpen && st.hidden && st.panelTab === 'ai', `I-1 askCaps 收起态恢复：userPickedTab 未被污染，仍自动落回 ai 且保持收起（${JSON.stringify(st)}）`);
      await app.shell.evaluate(`window.wa.panelToggle(true)`);
      check(await waitTab(app.shell, 'AI 回复', 4000) === 'AI 回复', 'I-1 askCaps 恢复后重新展开工作台直接停在「AI 回复」');
      // 展开态下失权再恢复：同样不能击穿 passiveFallback 污染 userPickedTab
      statusReply = false;
      await sleep(350);
      await app.shell.evaluate(`dockFetch()`);
      check(await waitTab(app.shell, '翻译', 5000) === '翻译', 'I-1 askCaps 展开态失权：平稳降级到「翻译」');
      statusReply = true;
      await sleep(350);
      await app.shell.evaluate(`dockFetch()`);
      check(await waitTab(app.shell, 'AI 回复', 5000) === 'AI 回复', 'I-1 askCaps 展开态恢复：userPickedTab 未被污染，自动回到「AI 回复」');

      // 5e) I-1 回归：optional 非强锁模式下工作台收起态执行 team:logout，不弹开工作台、不污染 userPickedTab，重登录后仍自动落回「AI 回复」
      await app.shell.evaluate(`window.wa.panelToggle(false)`);
      st = await waitState(app.shell, (x) => !x.panelOpen && x.hidden);
      check(!st.panelOpen && st.hidden, 'I-1 team:logout 前工作台保持收起');
      await app.shell.evaluate(`(async () => { await window.wa.teamLogout(); await dockFetch(); })()`);
      st = await waitState(app.shell, (x) => x.panelTab === 'translate');
      await sleep(300);
      if (st.page === 'login' && !st.loginLocked) {
        await app.shell.evaluate(`window.wa.teamLater()`);
        st = await waitState(app.shell, (x) => x.page === 'account');
      }
      await sleep(300);
      st = await stateOf(app.shell);
      check(!st.loginLocked && !st.panelOpen && st.hidden && st.panelTab === 'translate' && st.page === 'account', `I-1 optional team:logout 收起态：降级到翻译、非强锁且不弹开工作台（${JSON.stringify(st)}）`);
      await app.shell.evaluate(`window.wa.teamLogin({ email: ${JSON.stringify(EMAIL)}, code: ${JSON.stringify(CODE)} })`);
      st = await waitState(app.shell, (x) => x.panelTab === 'ai', 8000);
      check(!st.panelOpen && st.hidden && st.panelTab === 'ai', `I-1 optional 重登录后：userPickedTab 未被污染，自动落回 ai 且保持收起（${JSON.stringify(st)}）`);
      await app.shell.evaluate(`window.wa.panelToggle(true)`);
      check(await waitTab(app.shell, 'AI 回复', 4000) === 'AI 回复', 'I-1 optional 重登录后展开工作台直接停在「AI 回复」');
      app.shell.close();
      app.child.kill();
    } finally {
      cloud.close();
    }
  } finally {
    for (const c of children) c.kill();
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
