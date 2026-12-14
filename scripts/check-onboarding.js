// 新用户首次绑定与欢迎引导界面（方案 A 双阶领航控制台）全量 Electron 自检。
// 覆盖：
//   1) 6 格验证码逐位输入、Backspace 回退、左右键、整段 6 位粘贴、只收数字、填满自动提交、IME 合成守卫；
//   2) 发码 60s 倒计时内修改公司邮箱立即解除冷却并允许向新邮箱重发；
//   3) 点「已有验证码」手动展开但未发码时，不亮绿灯「已发至」条；
//   4) badCode 触发后再次输入或粘贴数字同步清除红色错误条与 6 格红框样式；
//   5) 426 锁屏单入口（已下载更新：右侧唯一「立即更新」主钮调 updateInstall，左栏无全宽更新卡仅遥测琥珀微灯「需更新」+ 真实版本号；未下载提示联系管理员）；
//   6) optional 策略显示「稍后」与欢迎页未绑「去绑定团队」（调 showLogin）；required 策略隐藏「稍后」且无运维黑话；
//   7) 已有账号的用户打开登录/换绑，保留原有账号列表侧栏；
//   8) welcomePage 暖纸底色，只留标题、主按钮、Clash 链接并居中成一列，顶栏空着不画线，左栏不放状态卡；Clash 折叠默认收起与点击展开（展开左对齐不裁）+ 已绑定左栏铭牌 + s.dataNote 兼容；
//   9) 900×600 窄屏容器查询自然折行、零横向滚动条与裁切；
//  10) editorPage 新建无代理账号默认收折代理区，点开后展示完整预设/输入框/测试/Clash 说明，已有代理与编辑已有号默认展开。
//
// 可选截图输出：设置 ONBOARDING_SHOT_DIR=<dir>（配合 ONBOARDING_DSF=2）产出真实 1060x720 @ 2x 实景 PNG。
// 运行：xvfb-run -a -s "-screen 0 1920x2000x24" npx electron --no-sandbox scripts/check-onboarding.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');
const RADIX = require('../src/colors/radix');

const DSF = Number(process.env.ONBOARDING_DSF || 1);
const SHOT_DIR = process.env.ONBOARDING_SHOT_DIR ? path.resolve(process.env.ONBOARDING_SHOT_DIR) : '';

if (DSF > 1) {
  app.commandLine.appendSwitch('force-device-scale-factor', String(DSF));
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
  app.commandLine.appendSwitch('disable-lcd-text');
  app.commandLine.appendSwitch('hide-scrollbars');
}
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const hexToRgb = (h) => {
  const n = parseInt(h.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

const done = (code, msg) => { fs.writeSync(2, `${msg}\n`); app.exit(code); };

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    show: true,
    x: 0,
    y: 0,
    width: 1060,
    height: 720,
    useContentSize: true,
    frame: false,
    backgroundColor: RADIX.SIDEBAR_BG,
    webPreferences: {
      preload: path.join(__dirname, 'fixtures', 'update-card-fake-preload.js'),
      contextIsolation: false,
      sandbox: false,
    },
  });
  w.webContents.on('console-message', (_e, lvl, msg) => { if (lvl >= 2) fs.writeSync(2, `[console] ${msg}\n`); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  w.setContentSize(1060, 720);

  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 在截图模式下注入与 check:visual 同源的 MiSans 字体切片，确保 Ubuntu 无系统雅黑时中文字形清晰锐利
  if (SHOT_DIR) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const cssPath = path.join(__dirname, 'visual', 'yahei-standin.css');
    const misansUrl = `file://${path.join(__dirname, 'visual', 'misans')}/`;
    const standin = fs.readFileSync(cssPath, 'utf8').replace(/url\('misans\//g, `url('${misansUrl}`);
    await w.webContents.insertCSS(standin);
  }

  const dbg = SHOT_DIR ? w.webContents.debugger : null;
  if (dbg) dbg.attach('1.3');

  const shot = async (filename) => {
    if (!SHOT_DIR) return;
    await js(async () => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const res = await dbg.sendCommand('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(res.data, 'base64'));
  };

  // 注入可控的假 IPC
  await js(() => {
    window.__mock = {
      codeRes: { ok: true, resendAfterS: 60 },
      loginRes: { ok: true },
      editorData: null,
      codeCalls: [],
      loginCalls: [],
      calls: [],
    };
    const orig = window.wa;
    window.wa = new Proxy(orig, {
      get(t, k) {
        if (k === 'teamCode') return async (d) => { window.__mock.codeCalls.push(d); return typeof window.__mock.codeRes === 'function' ? window.__mock.codeRes(d) : window.__mock.codeRes; };
        if (k === 'teamLogin') return async (d) => { window.__mock.loginCalls.push(d); return typeof window.__mock.loginRes === 'function' ? window.__mock.loginRes(d) : window.__mock.loginRes; };
        if (k === 'teamLater' || k === 'showLogin' || k === 'updateInstall' || k === 'updateCheck' || k === 'add' || k === 'teamRetry' || k === 'showPage') {
          return async (...args) => { window.__mock.calls.push([k, ...args]); return { ok: true }; };
        }
        if (k === 'openSettings') {
          return window.__mock.hasOpenSettings ? async (...args) => { window.__mock.calls.push(['openSettings', ...args]); return { ok: true }; } : undefined;
        }
        if (k === 'editorLoad') return async () => window.__mock.editorData;
        if (k === 'editorPorts') return async () => { window.__mock.calls.push(['editorPorts']); return []; };
        if (k === 'editorDirty') return () => {};
        return t[k];
      },
    });
  });

  const baseState = {
    accounts: [],
    groups: [],
    activeId: null,
    page: 'login',
    loginLocked: true,
    platform: 'linux',
    collapsed: false,
    settings: {},
    panelOpen: false,
    update: { status: 'none', version: '', current: '1.0.35' },
    about: { version: '1.0.35', chrome: '144.0.0.0' },
    team: { policy: 'required', login: 'none', joined: false, email: '', userName: '', upgradeRequired: false },
  };
  const push = async (patch) => { await js((st) => window.__cbs.state(st), { ...baseState, ...patch }); await wait(120); };

  // ---------- 1) 首次绑定默认未发码态（required 策略：无「稍后」、无运维黑话、双阶左栏） ----------
  await push({});
  const initInfo = await js(() => {
    const side = document.getElementById('side');
    const card = document.querySelector('.login-card');
    const bench = document.querySelector('.ob-bench');
    const content = document.getElementById('content');
    const laterBtn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === '稍后');
    return {
      topbar: document.getElementById('topbar').innerText.trim(),
      steps: [...side.querySelectorAll('.ob-step')].map((el) => ({ active: el.classList.contains('active'), done: el.classList.contains('done'), text: el.innerText.replace(/\s+/g, ' ').trim() })),
      tele: side.querySelector('.ob-status-card')?.innerText.replace(/\s+/g, ' ').trim() || '',
      title: card.querySelector('h1')?.textContent.trim() || '',
      laterVisible: !!(laterBtn && !laterBtn.closest('[hidden]')),
      otpHidden: !!card.querySelector('.otp-block')?.hidden,
      hasOpsJargon: /企业必绑策略|必绑策略/.test(document.body.innerText),
      capsCount: bench.querySelectorAll('.ob-value-item').length,
      paperBg: getComputedStyle(document.querySelector('.login-page')).backgroundColor,
      noHorizOverflow: content.scrollWidth <= content.clientWidth + 1,
    };
  });
  assert.strictEqual(initInfo.topbar, '步骤 1 绑定来财团队');
  assert.strictEqual(initInfo.steps.length, 2);
  assert.strictEqual(initInfo.steps[0].active, true, '步骤 01 应处于激活态');
  assert.strictEqual(initInfo.steps[1].active, false, '步骤 02 应处于待开启态');
  assert(initInfo.tele.includes('在线') && initInfo.tele.includes('v1.0.35'), `遥测卡应显示在线与真实版本号：${initInfo.tele}`);
  assert.strictEqual(initInfo.title, '绑定来财团队');
  assert.strictEqual(initInfo.laterVisible, false, '必绑态不显示「稍后」');
  assert.strictEqual(initInfo.otpHidden, true, '未发码前 6 格验证码区默认收起');
  assert.strictEqual(initInfo.hasOpsJargon, false, '严禁出现运维黑话标签');
  assert.strictEqual(initInfo.capsCount, 3, '右侧能力板展示 3 项能力');
  assert.strictEqual(initInfo.paperBg, hexToRgb(RADIX.hex('gold', 2)), '绑定页底色应为暖纸 --paper');
  assert.strictEqual(initInfo.noHorizOverflow, true, '1060x720 下无横向滚动条');
  await shot('waswitch-pr-login-default-2x.png');

  // ---------- 2) 点「已有验证码」手动展开但未发码：绝不亮绿灯「已发至」条 ----------
  await js(() => {
    const btn = [...document.querySelectorAll('.login-card button')].find((b) => b.textContent.trim() === '已有验证码');
    btn.click();
  });
  await wait(80);
  const manualOtp = await js(() => ({
    otpVisible: !document.querySelector('.otp-block').hidden,
    sentStripHidden: !!document.querySelector('.otp-sent-strip').hidden,
    slotCount: document.querySelectorAll('.otp-cell').length,
    submitDisabled: !!document.querySelector('.ob-actions .btn.primary').disabled,
    focusedSlot: document.activeElement?.dataset?.otp || '',
  }));
  assert.strictEqual(manualOtp.otpVisible, true, '点「已有验证码」应展开 6 格验证码');
  assert.strictEqual(manualOtp.sentStripHidden, true, '手动展开未发码时绝不亮绿灯「已发至」条');
  assert.strictEqual(manualOtp.slotCount, 6);
  assert.strictEqual(manualOtp.submitDisabled, true, '未填满 6 位时提交钮禁用');
  assert.strictEqual(manualOtp.focusedSlot, '0', '展开后焦点落到第 1 格');

  // ---------- 3) 发码 + 60s 倒计时内修改公司邮箱立即解除冷却允许重发 ----------
  await js(() => {
    const email = document.querySelector('.login-card input[type=email]');
    email.value = 'claire@northstar-trade.example';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.login-card .login-code').click();
  });
  await wait(120);
  const afterSend = await js(() => ({
    sentVisible: !document.querySelector('.otp-sent-strip').hidden,
    sentText: document.querySelector('.otp-sent-strip').innerText.replace(/\s+/g, ' ').trim(),
    btnText: document.querySelector('.login-card .login-code').textContent.trim(),
    btnDisabled: document.querySelector('.login-card .login-code').disabled,
    codeCalls: window.__mock.codeCalls.length,
  }));
  assert.strictEqual(afterSend.sentVisible, true, '发码后显示绿灯「已发至」条');
  assert(afterSend.sentText.includes('claire@northstar-trade.example'), `已发至条应含目标邮箱：${afterSend.sentText}`);
  assert(/^\d+ 秒后重发$/.test(afterSend.btnText) && afterSend.btnDisabled, `发码后进入 60s 倒计时：${JSON.stringify(afterSend)}`);
  assert.strictEqual(afterSend.codeCalls, 1);

  // 倒计时内输入 3 位数字并截「已发码 6 格态」实景图
  await js(() => {
    const slots = [...document.querySelectorAll('.otp-cell')];
    for (const [i, ch] of ['4', '8', '2'].entries()) {
      slots[i].focus();
      slots[i].value = ch;
      slots[i].dispatchEvent(new Event('input', { bubbles: true }));
    }
    slots[3].focus();
  });
  await wait(80);
  await shot('waswitch-pr-login-code-2x.png');

  // 倒计时内修改邮箱 -> 按钮立即解锁为「获取验证码」并可向新邮箱发码
  await js(() => {
    const email = document.querySelector('.login-card input[type=email]');
    email.value = 'emma@northstar-trade.example';
    email.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait(60);
  const afterEmailEdit = await js(() => ({
    btnText: document.querySelector('.login-card .login-code').textContent.trim(),
    btnDisabled: document.querySelector('.login-card .login-code').disabled,
  }));
  assert.strictEqual(afterEmailEdit.btnText, '获取验证码', '修改邮箱后应立即解除倒计时文案');
  assert.strictEqual(afterEmailEdit.btnDisabled, false, '修改邮箱后应立即允许重新获取验证码');

  // 点重发给新邮箱
  await js(() => { document.querySelector('.login-card .login-code').click(); });
  await wait(120);
  const afterResendNew = await js(() => ({
    codeCalls: window.__mock.codeCalls.map((c) => c.email),
    sentEmail: document.querySelector('.otp-sent-email').textContent.trim(),
    btnDisabled: document.querySelector('.login-card .login-code').disabled,
  }));
  assert.deepStrictEqual(afterResendNew.codeCalls, ['claire@northstar-trade.example', 'emma@northstar-trade.example']);
  assert.strictEqual(afterResendNew.sentEmail, 'emma@northstar-trade.example');
  assert.strictEqual(afterResendNew.btnDisabled, true);

  // ---------- 4) 6 格验证码精细交互：只收数字、逐位推进、Backspace、左右键、IME 守卫、粘贴、自动提交 ----------
  const otpNav = await js(() => {
    const slots = [...document.querySelectorAll('.otp-cell')];
    // 非数字过滤
    slots[0].focus();
    slots[0].value = 'a';
    slots[0].dispatchEvent(new Event('input', { bubbles: true }));
    const afterAlpha = slots[0].value;
    // 逐位输入 1, 2
    slots[0].value = '1';
    slots[0].dispatchEvent(new Event('input', { bubbles: true }));
    const focusAfter0 = document.activeElement.dataset.otp;
    slots[1].value = '2';
    slots[1].dispatchEvent(new Event('input', { bubbles: true }));
    const focusAfter1 = document.activeElement.dataset.otp;
    // 左键回到 1，右键回 2
    slots[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    const focusAfterLeft = document.activeElement.dataset.otp;
    slots[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const focusAfterRight = document.activeElement.dataset.otp;
    // 空第 2 格按 Backspace -> 清空第 1 格并聚焦第 1 格
    slots[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    const afterBsEmpty = { focus: document.activeElement.dataset.otp, vals: slots.map((x) => x.value).join('') };
    // IME 合成中按 Enter 不提交
    const beforeIme = window.__mock.loginCalls.length;
    slots[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    slots[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
    const afterIme = window.__mock.loginCalls.length;
    return { afterAlpha, focusAfter0, focusAfter1, focusAfterLeft, focusAfterRight, afterBsEmpty, beforeIme, afterIme };
  });
  assert.strictEqual(otpNav.afterAlpha, '', '非数字输入应被过滤');
  assert.strictEqual(otpNav.focusAfter0, '1', '输入第 1 位自动推进到第 2 格');
  assert.strictEqual(otpNav.focusAfter1, '2', '输入第 2 位自动推进到第 3 格');
  assert.strictEqual(otpNav.focusAfterLeft, '1', 'ArrowLeft 移到前一格');
  assert.strictEqual(otpNav.focusAfterRight, '2', 'ArrowRight 移到后一格');
  assert.strictEqual(otpNav.afterBsEmpty.focus, '1', '空格 Backspace 回退到前一格');
  assert.strictEqual(otpNav.afterBsEmpty.vals, '1', '空格 Backspace 同时清空前一格数字');
  assert.strictEqual(otpNav.afterIme, otpNav.beforeIme, 'IME 合成态 Enter 不触发提交');

  // ---------- 5) badCode 触发后：再次输入数字 & 粘贴数字均同步清除红色错误条与 6 格红框样式 ----------
  await js(() => { window.__mock.loginRes = { error: '验证码不对或已过期', badCode: true }; });
  // 整段 6 位粘贴（带连字符和空格）自动提交并触发 badCode
  await js(() => {
    const slot0 = document.querySelector('.otp-cell[data-otp="0"]');
    const dt = new DataTransfer();
    dt.setData('text/plain', '000-000');
    slot0.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await wait(120);
  const badState = await js(() => {
    const err = document.querySelector('.login-err');
    const slots = [...document.querySelectorAll('.otp-cell')];
    return {
      loginCode: window.__mock.loginCalls.at(-1)?.code,
      errVisible: !err.hidden,
      errText: err.innerText.replace(/\s+/g, ' ').trim(),
      allRed: slots.every((s) => s.classList.contains('err-shake')),
      cleared: slots.every((s) => s.value === ''),
      focused: document.activeElement?.dataset?.otp || '',
    };
  });
  assert.strictEqual(badState.loginCode, '000000', '整段 6 位粘贴（含非数字分隔）应清洗并自动提交');
  assert.strictEqual(badState.errVisible, true);
  assert(badState.errText.includes('验证码不对或已过期'));
  assert.strictEqual(badState.allRed, true, 'badCode 后 6 格均应带 .err-shake 红框样式');
  assert.strictEqual(badState.cleared, true, 'badCode 后清空 6 格');
  assert.strictEqual(badState.focused, '0', 'badCode 后焦点回第 1 格');

  // 5a) 再次输入单个数字 -> 同步清除红框与错误条
  await js(() => {
    const slot0 = document.querySelector('.otp-cell[data-otp="0"]');
    slot0.focus();
    slot0.value = '5';
    slot0.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait(60);
  const clearedByType = await js(() => ({
    errHidden: !!document.querySelector('.login-err').hidden,
    anyRed: [...document.querySelectorAll('.otp-cell')].some((s) => s.classList.contains('err-shake')),
  }));
  assert.strictEqual(clearedByType.errHidden, true, '再次输入数字应同步清除红色错误条');
  assert.strictEqual(clearedByType.anyRed, false, '再次输入数字应同步清除 6 格红框样式');

  // 5b) 再次触发 badCode，然后用粘贴部分数字清除
  await js(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '111111');
    document.querySelector('.otp-cell[data-otp="0"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await wait(120);
  assert.strictEqual(await js(() => !document.querySelector('.login-err').hidden), true);
  await js(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '98');
    document.querySelector('.otp-cell[data-otp="0"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await wait(60);
  const clearedByPaste = await js(() => ({
    errHidden: !!document.querySelector('.login-err').hidden,
    anyRed: [...document.querySelectorAll('.otp-cell')].some((s) => s.classList.contains('err-shake')),
    vals: [...document.querySelectorAll('.otp-cell')].map((s) => s.value).join(''),
  }));
  assert.strictEqual(clearedByPaste.errHidden, true, '粘贴数字应同步清除红色错误条');
  assert.strictEqual(clearedByPaste.anyRed, false, '粘贴数字应同步清除 6 格红框样式');
  assert.strictEqual(clearedByPaste.vals, '98');

  // ---------- 6) 窄屏 900x600 容器查询折行、零横向滚动条 ----------
  w.setContentSize(900, 600);
  await wait(200);
  const narrowInfo = await js(() => {
    const card = document.querySelector('.login-card').getBoundingClientRect();
    const val = document.querySelector('.ob-value-col').getBoundingClientRect();
    const content = document.getElementById('content');
    return {
      foldedBelow: val.top >= card.bottom - 1,
      noHorizOverflow: content.scrollWidth <= content.clientWidth + 1,
      cardFitsX: card.left >= 0 && card.right <= innerWidth,
    };
  });
  assert.strictEqual(narrowInfo.foldedBelow, true, '900x600 下右侧能力板应自然折到主卡下方');
  assert.strictEqual(narrowInfo.noHorizOverflow, true, '900x600 下零横向滚动条');
  assert.strictEqual(narrowInfo.cardFitsX, true, '900x600 下主卡无横向裁切');
  await shot('waswitch-pr-login-narrow-2x.png');
  w.setContentSize(1060, 720);
  await wait(150);

  // ---------- 7) 426 版本过旧锁屏态：单入口收口（已下载 vs 未下载） ----------
  await js(() => {
    Object.assign(loginForm, {
      busy: false, sending: false, error: '', offline: false, upgradeRequired: false,
      disabled: false, badCode: false, retry: '', sentTo: '', cooldownEmail: '', until: 0, manualOtpOpen: false,
      digits: ['', '', '', '', '', ''],
    });
    const email = document.querySelector('.login-card input[type=email]');
    if (email) email.value = '';
  });
  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'none', upgradeRequired: true, email: 'claire@northstar-trade.example' },
    update: { status: 'downloaded', version: '1.0.36', current: '1.0.35' },
  });
  const u426Downloaded = await js(() => {
    const err = document.querySelector('.login-err');
    const btn = err && err.querySelector('button');
    const sub = err && err.querySelector('.diag-sub');
    const sideUpd = document.querySelector('#side .updcard');
    const tele = document.querySelector('#side .ob-status-card');
    const warnLed = tele && tele.querySelector('.ob-led.dark-warn');
    if (btn) btn.click();
    return {
      warnStyle: err.classList.contains('warn'),
      errText: err.innerText.replace(/\s+/g, ' ').trim(),
      subText: sub ? sub.textContent.trim() : '',
      subHeight: sub ? Math.round(sub.getBoundingClientRect().height) : 0,
      hasDiagCode: !!document.querySelector('.diag-code'),
      btnText: btn ? btn.textContent.trim() : '',
      hasSideUpd: !!sideUpd,
      hasSideSettings: !!document.querySelector('#side .ob-side-settings'),
      teleText: tele ? tele.innerText.replace(/\s+/g, ' ').trim() : '',
      hasWarnLed: !!warnLed,
      installCalled: window.__mock.calls.some((c) => c[0] === 'updateInstall'),
      emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
    };
  });
  assert.strictEqual(u426Downloaded.warnStyle, true);
  assert.strictEqual(u426Downloaded.subText, '新版本 v1.0.36 已就绪，更新后继续绑定。', '426 已下载副文案收紧为单行无孤字');
  assert(u426Downloaded.subHeight > 0 && u426Downloaded.subHeight <= 26, `426 已下载副文案应保持单行：height=${u426Downloaded.subHeight}`);
  assert.strictEqual(u426Downloaded.hasDiagCode, false, '426 诊断条严禁暴露 .diag-code 工程错误码');
  assert(!/HTTP 426|UPGRADE_REQUIRED|DEVICE_DISABLED/.test(u426Downloaded.errText), `426 诊断条严禁含工程错误码：${u426Downloaded.errText}`);
  assert.strictEqual(u426Downloaded.btnText, '立即更新', '已下载 426 态右侧诊断条应有唯一「立即更新」主钮');
  assert.strictEqual(u426Downloaded.installCalled, true, '点击「立即更新」应调用 window.wa.updateInstall()');
  assert.strictEqual(u426Downloaded.hasSideUpd, false, '426 态左栏底部严禁叠加全宽更新卡');
  assert.strictEqual(u426Downloaded.hasSideSettings, false, '426 锁屏态左栏不显示设置按钮');
  assert(u426Downloaded.hasWarnLed && u426Downloaded.teleText.includes('需更新') && u426Downloaded.teleText.includes('v1.0.35'),
    `426 态左栏遥测位应亮琥珀微灯显示「需更新」和真实版本号：${u426Downloaded.teleText}`);
  assert.strictEqual(u426Downloaded.emailDisabled, true);
  await shot('waswitch-pr-login-426-2x.png');

  // 7b) 426 支持自动更新自救（canAuto / login==='ok'）：显示「检查并更新」调用 updateCheck，checking 时禁用「检查中…」
  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'ok', locked: true, upgradeRequired: true },
    update: { status: 'error', current: '1.0.35' },
  });
  const u426CanAuto = await js(() => {
    const btn = document.querySelector('.login-err button');
    if (btn) btn.click();
    return {
      btnText: btn ? btn.textContent.trim() : '',
      btnDisabled: !!(btn && btn.disabled),
      checkCalled: window.__mock.calls.some((c) => c[0] === 'updateCheck'),
    };
  });
  assert.strictEqual(u426CanAuto.btnText, '检查并更新', '426 自动更新可用时右侧诊断条提供「检查并更新」自救按钮');
  assert.strictEqual(u426CanAuto.btnDisabled, false);
  assert.strictEqual(u426CanAuto.checkCalled, true, '点击「检查并更新」应调用 window.wa.updateCheck()');

  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'none', upgradeRequired: true },
    update: { status: 'checking', canAuto: true, current: '1.0.35' },
  });
  const u426Checking = await js(() => {
    const btn = document.querySelector('.login-err button');
    return { btnText: btn ? btn.textContent.trim() : '', btnDisabled: !!(btn && btn.disabled) };
  });
  assert.strictEqual(u426Checking.btnText, '检查中…', '426 检查更新中显示「检查中…」');
  assert.strictEqual(u426Checking.btnDisabled, true, '426 检查更新中禁用按钮防重入');

  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'none', upgradeRequired: true },
    update: { status: 'none', current: '1.0.35' },
  });
  const u426NoFile = await js(() => {
    const err = document.querySelector('.login-err');
    return { text: err.innerText.replace(/\s+/g, ' ').trim(), btn: err.querySelector('button')?.textContent || '', hasSideUpd: !!document.querySelector('#side .updcard') };
  });
  assert(u426NoFile.text.includes('联系管理员获取最新安装包') && u426NoFile.btn === '', `未下载且不可自动更新 426 态提示联系管理员且无按钮：${JSON.stringify(u426NoFile)}`);
  assert.strictEqual(u426NoFile.hasSideUpd, false);

  // 7c) 426 粘滞恢复：teamCode 触发 loginForm.upgradeRequired=true 后，后台放宽版本要求推送 upgradeRequired=false 时自动解冻表单
  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'none', upgradeRequired: false },
    update: { status: 'none', current: '1.0.35' },
  });
  await js(() => {
    window.__mock.codeRes = { error: '这个版本太旧', upgradeRequired: true, status: 426 };
    const email = document.querySelector('.login-card input[type=email]');
    email.value = 'claire@northstar-trade.example';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.login-card .login-code').click();
  });
  await wait(120);
  const lockedByCode426 = await js(() => ({
    emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
    codeDisabled: document.querySelector('.login-card .login-code').disabled,
    errVisible: !document.querySelector('.login-err').hidden,
  }));
  assert.strictEqual(lockedByCode426.emailDisabled, true, '发码返回 426 应锁定邮箱输入');
  assert.strictEqual(lockedByCode426.codeDisabled, true, '发码返回 426 应锁定获取验证码按钮');
  assert.strictEqual(lockedByCode426.errVisible, true);
  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'none', upgradeRequired: false },
    update: { status: 'none', current: '1.0.35' },
  });
  const recovered426 = await js(() => ({
    emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
    codeDisabled: document.querySelector('.login-card .login-code').disabled,
    errHidden: !!document.querySelector('.login-err').hidden,
  }));
  assert.strictEqual(recovered426.emailDisabled, false, 's.team.upgradeRequired===false 后应自动解冻邮箱输入');
  assert.strictEqual(recovered426.codeDisabled, false, 's.team.upgradeRequired===false 后应自动解冻发码按钮');
  assert.strictEqual(recovered426.errHidden, true, '426 恢复后应自动清除旧升级提示');
  await js(() => { window.__mock.codeRes = { ok: true, resendAfterS: 60 }; });

  // 7d) 设备停用态（st.login === 'disabled' 与 teamLogin 返回 disabled: true）：仅红条提示，绝不锁死表单，允许新员工换邮箱登录接管
  await push({
    loginLocked: true,
    page: 'login',
    team: { policy: 'required', login: 'disabled', email: 'former@northstar-trade.example', upgradeRequired: false },
    update: { status: 'none', current: '1.0.35' },
  });
  const disabledSt = await js(() => {
    const err = document.querySelector('.login-err');
    const reveal = [...document.querySelectorAll('.login-card button')].find((b) => b.textContent.trim() === '已有验证码');
    if (reveal && !reveal.hidden) reveal.click();
    return {
      errVisible: !!(err && !err.hidden),
      errText: err ? err.innerText.replace(/\s+/g, ' ').trim() : '',
      hasDiagCode: !!document.querySelector('.diag-code'),
      teleText: document.querySelector('#side .ob-status-card')?.innerText.replace(/\s+/g, ' ').trim() || '',
      emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
      codeDisabled: document.querySelector('.login-card .login-code').disabled,
      otpVisible: !document.querySelector('.otp-block').hidden,
      anyOtpDisabled: [...document.querySelectorAll('.otp-cell')].some((el) => el.disabled),
    };
  });
  assert.strictEqual(disabledSt.errVisible, true, '停用态应展示红色诊断条');
  assert(disabledSt.errText.includes('这台电脑已被管理员停用') && !disabledSt.hasDiagCode && !/DEVICE_DISABLED/.test(disabledSt.errText),
    `停用态应显示业务中文提示且无工程错误码：${disabledSt.errText}`);
  assert(disabledSt.teleText.includes('已停用'), `停用态左栏遥测卡应显示「已停用」：${disabledSt.teleText}`);
  assert.strictEqual(disabledSt.emailDisabled, false, '停用态绝不能禁用邮箱框（新员工需可换人登录接管设备）');
  assert.strictEqual(disabledSt.codeDisabled, false, '停用态绝不能禁用获取验证码按钮');
  assert.strictEqual(disabledSt.otpVisible, true, '停用态仍允许点「已有验证码」展开 6 格输入');
  assert.strictEqual(disabledSt.anyOtpDisabled, false, '停用态 6 格验证码框必须可输入');

  // teamLogin 返回 { disabled: true } 后修改邮箱自动清除停用错误，并能重新发码与登录
  await push({
    loginLocked: false,
    page: 'login',
    team: { policy: 'optional', login: 'none', upgradeRequired: false },
    update: { status: 'none', current: '1.0.35' },
  });
  await js(() => {
    window.__mock.loginRes = { error: '这台电脑已被管理员停用', disabled: true };
    const dt = new DataTransfer();
    dt.setData('text/plain', '123456');
    document.querySelector('.otp-cell[data-otp="0"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await wait(120);
  const disabledAfterSubmit = await js(() => ({
    errText: document.querySelector('.login-err').innerText.replace(/\s+/g, ' ').trim(),
    emailDisabled: document.querySelector('.login-card input[type=email]').disabled,
    codeDisabled: document.querySelector('.login-card .login-code').disabled,
  }));
  assert(disabledAfterSubmit.errText.includes('这台电脑已被管理员停用'));
  assert.strictEqual(disabledAfterSubmit.emailDisabled, false);
  assert.strictEqual(disabledAfterSubmit.codeDisabled, false);
  await js(() => {
    window.__mock.loginRes = { ok: true };
    const email = document.querySelector('.login-card input[type=email]');
    email.value = 'new.hire@northstar-trade.example';
    email.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait(80);
  const clearedDisabledOnEdit = await js(() => ({
    errHidden: !!document.querySelector('.login-err').hidden,
    codeDisabled: document.querySelector('.login-card .login-code').disabled,
  }));
  assert.strictEqual(clearedDisabledOnEdit.errHidden, true, '停用报错后编辑邮箱应自动清除旧报错');
  assert.strictEqual(clearedDisabledOnEdit.codeDisabled, false);

  // ---------- 8) optional 策略「稍后」+ 已有账号用户打开登录保留原有账号侧栏 ----------
  await push({
    loginLocked: false,
    page: 'login',
    accounts: [],
    team: { policy: 'optional', login: 'none', upgradeRequired: false },
    update: { status: 'none', current: '1.0.35' },
  });
  const optInfo = await js(() => {
    const later = [...document.querySelectorAll('.login-card button')].find((b) => b.textContent.trim() === '稍后');
    const visible = !!(later && !later.closest('[hidden]'));
    if (visible) later.click();
    return { visible, laterCalled: window.__mock.calls.some((c) => c[0] === 'teamLater') };
  });
  assert.strictEqual(optInfo.visible, true, 'optional 策略应显示「稍后」入口');
  assert.strictEqual(optInfo.laterCalled, true, '点击「稍后」应调用 window.wa.teamLater()');

  await push({
    loginLocked: false,
    page: 'login',
    accounts: [{ id: 'a1', name: 'Lukas DE', phone: '+49 151 2345 6789', color: RADIX.ACCOUNT_COLORS[0], mode: 'web', proxyLabel: '直连' }],
    activeId: 'a1',
    team: { policy: 'optional', login: 'none', upgradeRequired: false },
  });
  const existingAccSide = await js(() => ({
    hasAccRow: !!document.querySelector('#side .row.acc-row'),
    hasObSteps: !!document.querySelector('#side .ob-steps'),
    sideText: document.getElementById('side').innerText,
  }));
  assert.strictEqual(existingAccSide.hasAccRow, true, '已有账号用户进入登录页必须保留原有账号列表侧栏');
  assert.strictEqual(existingAccSide.hasObSteps, false, '已有账号用户不应被替换为首次启用进度轨');
  assert(existingAccSide.sideText.includes('Lukas DE'));

  // ---------- 9) 绑定后 0 账号欢迎页（标题、主按钮、Clash 折叠居中一列 + 左栏铭牌） ----------
  await push({
    loginLocked: false,
    page: 'welcome',
    accounts: [],
    activeId: null,
    dataNote: '',
    team: { policy: 'required', login: 'ok', joined: true, teamName: 'Northstar Trade', userName: 'Claire', email: 'claire@northstar-trade.example' },
    update: { status: 'none', current: '1.0.35' },
  });
  const welBound = await js(() => {
    const side = document.getElementById('side');
    const steps = [...side.querySelectorAll('.ob-step')];
    const top = document.getElementById('topbar');
    const page = document.querySelector('.welcome-page').getBoundingClientRect();
    const mid = (el) => { const r = el.getBoundingClientRect(); return (r.left + r.right) / 2; };
    const shown = [...document.querySelectorAll('.ob-welcome > *')].filter((el) => !el.hidden);
    const col = { top: Math.min(...shown.map((el) => el.getBoundingClientRect().top)), bottom: Math.max(...shown.map((el) => el.getBoundingClientRect().bottom)) };
    const visibleText = [...document.querySelectorAll('.ob-welcome *')]
      .filter((el) => !el.closest('[hidden]') && el.childElementCount === 0)
      .map((el) => el.textContent).join(' ');
    return {
      topbarShown: !top.hidden && top.getBoundingClientRect().height > 0,
      topbarText: top.innerText.trim(),
      topbarLine: getComputedStyle(top).borderBottomColor,
      sideStatusCard: !!side.querySelector('.ob-status-card'),
      step1Done: steps[0]?.classList.contains('done'),
      step2Active: steps[1]?.classList.contains('active'),
      badgeText: side.querySelector('.ob-team-badge')?.innerText.replace(/\s+/g, ' ').trim() || '',
      rebindBtn: !!document.querySelector('.ob-rebind-btn'),
      paperBg: getComputedStyle(document.querySelector('.welcome-page')).backgroundColor,
      visibleText: visibleText.replace(/\s+/g, ' ').trim(),
      leftovers: ['.ob-welcome-head p', '.ob-step-card', '.ob-net-direct', '.ob-net-bar', '.ob-cta-note', '.set-card'].filter((sel) => document.querySelector(`.welcome-page ${sel}`)),
      centers: ['.ob-welcome-head h1', '.ob-add-btn', '.ob-clash-toggle'].map((sel) => Math.round(mid(document.querySelector(sel)) - (page.left + page.right) / 2)),
      order: ['.ob-welcome-head h1', '.ob-add-btn', '.ob-clash-toggle'].map((sel) => document.querySelector(sel).getBoundingClientRect().top),
      vGap: Math.round((col.top - page.top) - (page.bottom - col.bottom)),
      clashHidden: !!document.querySelector('.ob-net-wrap .clash-guide')?.hidden,
      hasForbiddenWords: /轻量模式|上传聊天记录/.test(document.querySelector('.ob-welcome').innerText),
      sideSettingsText: side.querySelector('.ob-side-settings')?.innerText.replace(/\s+/g, ' ').trim() || '',
    };
  });
  // 第二轮第 15 条：首次使用页只留标题、主按钮和 Clash 链接，居中成一列；顶栏空着不画线；侧栏不放「团队服务 / 客户端」
  assert.strictEqual(welBound.topbarShown, true, '欢迎页顶栏仍占位（窗口拖动区）');
  assert.strictEqual(welBound.topbarText, '', `欢迎页顶栏不写步序和账号数：${welBound.topbarText}`);
  assert.strictEqual(welBound.topbarLine, 'rgba(0, 0, 0, 0)', `欢迎页顶栏不画线：${welBound.topbarLine}`);
  assert.strictEqual(welBound.sideStatusCard, false, '欢迎页左栏不显示「团队服务 / 客户端」');
  assert.strictEqual(welBound.step1Done, true, '已绑定欢迎页左栏步骤 01 亮绿勾');
  assert.strictEqual(welBound.step2Active, true, '欢迎页左栏步骤 02 激活');
  assert(welBound.badgeText.includes('Northstar Trade') && welBound.badgeText.includes('claire@northstar-trade.example'), `左栏铭牌应读真实 s.team 字段：${welBound.badgeText}`);
  assert.strictEqual(welBound.rebindBtn, false, '已绑定时不显示去绑定按钮');
  assert.strictEqual(welBound.paperBg, hexToRgb(RADIX.hex('gold', 2)), '欢迎页必须用暖纸底 --paper 而非纯白');
  assert.strictEqual(welBound.visibleText, '添加你的第一个 WhatsApp 账号 添加第一个账号 需要多号分 IP？查看 Clash 说明', `欢迎页只留标题、按钮、Clash 链接：${welBound.visibleText}`);
  assert.deepStrictEqual(welBound.leftovers, [], `副标题、两步说明、直连说明、按钮旁说明都去掉：${welBound.leftovers}`);
  assert(welBound.centers.every((d) => Math.abs(d) <= 1), `标题、按钮、链接左右居中：${welBound.centers}`);
  assert(welBound.order[0] < welBound.order[1] && welBound.order[1] < welBound.order[2], `从上到下是标题、按钮、链接：${welBound.order}`);
  assert(Math.abs(welBound.vGap) <= 2, `这一列在页面里上下居中：上下空白差 ${welBound.vGap}`);
  assert.strictEqual(welBound.clashHidden, true, 'Clash 说明默认收起');
  assert.strictEqual(welBound.hasForbiddenWords, false, '欢迎页绝不提及轻量模式或上传聊天记录');
  assert.strictEqual(welBound.sideSettingsText, '设置', '0 账号欢迎页左栏底部应保留克制的「设置」入口');
  await shot('waswitch-pr-welcome-2x.png');

  // 点击欢迎页左栏「设置」入口：支持真实 showPage('settings') 及 openSettings 回调
  const welSettingsCheck = await js(() => {
    const btn = document.querySelector('#side .ob-side-settings');
    btn.click();
    const showPageCalled = window.__mock.calls.some((c) => c[0] === 'showPage' && c[1] === 'settings');
    window.__mock.hasOpenSettings = true;
    btn.click();
    const openSettingsCalled = window.__mock.calls.some((c) => c[0] === 'openSettings');
    window.__mock.hasOpenSettings = false;
    return { showPageCalled, openSettingsCalled };
  });
  assert.strictEqual(welSettingsCheck.showPageCalled, true, '点击欢迎页左栏「设置」应触发 showPage("settings")');
  assert.strictEqual(welSettingsCheck.openSettingsCalled, true, '存在 window.wa.openSettings 时应优先调用 openSettings()');

  // 点击展开 Clash 说明（等 250ms 旋转过渡落位后再断言与截图）+ 点击「添加第一个账号」
  await js(() => { document.querySelector('.ob-clash-toggle').click(); });
  await wait(350);
  const clashOpen = await js(() => ({
    expanded: document.querySelector('.ob-clash-toggle').getAttribute('aria-expanded'),
    visible: !document.querySelector('.ob-net-wrap .clash-guide').hidden,
    hasYaml: document.querySelector('.ob-net-wrap .clash-guide').innerText.includes('listeners:'),
    chevTransform: getComputedStyle(document.querySelector('.ob-clash-toggle .ob-chev')).transform,
  }));
  assert.strictEqual(clashOpen.expanded, 'true');
  assert.strictEqual(clashOpen.visible, true, '点击折叠按钮后应展开 Clash 说明');
  assert.strictEqual(clashOpen.hasYaml, true);
  assert.strictEqual(clashOpen.chevTransform, 'matrix(-1, 0, 0, -1, 0, 0)', `展开态箭头应完全翻转 180 度：${clashOpen.chevTransform}`);
  await shot('waswitch-pr-welcome-clash-2x.png');
  // 展开的说明左对齐、和这一列一样宽、不被裁；900×600 下页面不横向溢出
  for (const [cw, ch] of [[1060, 720], [900, 600]]) {
    w.setContentSize(cw, ch);
    await wait(200);
    const g = await js(() => {
      const guide = document.querySelector('.ob-net-wrap .clash-guide');
      const col = document.querySelector('.ob-welcome').getBoundingClientRect();
      const r = guide.getBoundingClientRect();
      const content = document.getElementById('content');
      const page = document.querySelector('.welcome-page');
      return {
        align: getComputedStyle(guide).textAlign,
        fullWidth: Math.abs(r.left - col.left) <= 1 && Math.abs(r.right - col.right) <= 1,
        noClip: guide.scrollWidth <= guide.clientWidth + 1,
        noHoriz: content.scrollWidth <= content.clientWidth + 1 && page.scrollWidth <= page.clientWidth + 1,
      };
    });
    assert.strictEqual(g.align, 'left', `${cw}×${ch}：展开的 Clash 说明左对齐`);
    assert(g.fullWidth && g.noClip && g.noHoriz, `${cw}×${ch}：Clash 说明和这一列一样宽、不被裁、页面不横向溢出：${JSON.stringify(g)}`);
  }
  w.setContentSize(1060, 720);
  await wait(150);

  await js(() => { document.querySelector('.ob-add-btn').click(); });
  assert.strictEqual(await js(() => window.__mock.calls.some((c) => c[0] === 'add')), true, '主按钮应调 window.wa.add()');

  // 欢迎页未绑定（选了稍后）+ s.dataNote 兼容
  await push({
    loginLocked: false,
    page: 'welcome',
    accounts: [],
    dataNote: 'D 盘现在打不开，这次先用 C 盘的数据目录。',
    team: { policy: 'optional', login: 'none', joined: false },
  });
  const welUnbound = await js(() => {
    const rebind = document.querySelector('.ob-rebind-btn');
    if (rebind) rebind.click();
    return {
      hasDataNote: document.querySelector('.welcome-page .note.bad')?.textContent.includes('D 盘现在打不开'),
      hasRebind: !!rebind,
      showLoginCalled: window.__mock.calls.some((c) => c[0] === 'showLogin'),
      hasBadge: !!document.querySelector('#side .ob-team-badge'),
    };
  });
  assert.strictEqual(welUnbound.hasDataNote, true, '欢迎页应保留 s.dataNote 异常横幅兼容');
  assert.strictEqual(welUnbound.hasRebind, true, '未绑定进入欢迎页应显示明确的回绑入口');
  assert.strictEqual(welUnbound.showLoginCalled, true, '点击「去绑定团队」应调用 window.wa.showLogin()');
  assert.strictEqual(welUnbound.hasBadge, false, '未绑定时左栏不显示已绑定团队铭牌');

  // ---------- 10) editorPage 核查：新建无代理默认收折，点击展开；已有代理 & 编辑已有号默认展开 ----------
  const edBase = {
    id: null, isNew: true, name: '账号 1', note: '', phone: '', color: RADIX.ACCOUNT_COLORS[0], emoji: '',
    proxy: '', hasPassword: false, uiLanguage: '中文', mode: 'web', allowCalls: false, primary: true,
    primaryName: '', otherDirect: [], otherLiteDirect: [], liteAvailable: true, platform: 'linux', groups: [],
  };
  await js((d) => { window.__mock.editorData = d; }, edBase);
  await push({ loginLocked: false, page: 'editor', editorId: null, editorNonce: 1, accounts: [] });
  await wait(120);
  const edNewDirect = await js(() => ({
    summaryVisible: !document.querySelector('.ed-proxy-summary').hidden,
    summaryText: document.querySelector('.ed-proxy-summary').innerText.replace(/\s+/g, ' ').trim(),
    bodyHidden: !!document.querySelector('.ed-proxy-body').hidden,
  }));
  assert.strictEqual(edNewDirect.summaryVisible, true, '新建无代理账号应默认显示直连摘要行');
  assert(edNewDirect.summaryText.includes('默认直连（无需配置）') && edNewDirect.summaryText.includes('展开配置代理'));
  assert.strictEqual(edNewDirect.bodyHidden, true, '新建无代理账号代理详情区默认收折');

  // 点击「展开配置代理」-> 展开预设/输入框/测试/Clash 帮助
  await js(() => { document.querySelector('.ed-proxy-summary button').click(); });
  await wait(80);
  const edExpanded = await js(() => ({
    summaryHidden: !!document.querySelector('.ed-proxy-summary').hidden,
    bodyVisible: !document.querySelector('.ed-proxy-body').hidden,
    hasProxyInput: !!document.querySelector('.ed-proxy-body input[aria-label="代理地址"]'),
    hasPresets: document.querySelectorAll('.ed-proxy-body .preset').length > 0,
  }));
  assert.strictEqual(edExpanded.summaryHidden, true);
  assert.strictEqual(edExpanded.bodyVisible, true, '点击「展开配置代理」应展开完整代理配置区');
  assert.strictEqual(edExpanded.hasProxyInput, true);
  assert.strictEqual(edExpanded.hasPresets, true);

  // 新建带代理 & 编辑已有无代理号均默认展开
  await js((d) => { window.__mock.editorData = d; }, { ...edBase, proxy: 'socks5://127.0.0.1:7891' });
  await push({ loginLocked: false, page: 'editor', editorId: null, editorNonce: 2, accounts: [] });
  await wait(120);
  assert.strictEqual(await js(() => !document.querySelector('.ed-proxy-body').hidden), true, '新建带代理应默认展开');

  await js((d) => { window.__mock.editorData = d; }, { ...edBase, id: 'a1', isNew: false, proxy: '' });
  await push({ loginLocked: false, page: 'editor', editorId: 'a1', editorNonce: 3, accounts: [] });
  await wait(120);
  assert.strictEqual(await js(() => !document.querySelector('.ed-proxy-body').hidden), true, '编辑已有账号应默认展开代理区');

  // 新建第 2 个以上直连号（otherDirect 非空）默认展开代理区，避免与「出口 IP 相同」提醒自相矛盾
  await js((d) => { window.__mock.editorData = d; }, { ...edBase, proxy: '', otherDirect: ['Sales DE'] });
  await push({ loginLocked: false, page: 'editor', editorId: null, editorNonce: 4, accounts: [] });
  await wait(120);
  const edMultiDirect = await js(() => ({
    summaryHidden: !!document.querySelector('.ed-proxy-summary').hidden,
    bodyVisible: !document.querySelector('.ed-proxy-body').hidden,
  }));
  assert.strictEqual(edMultiDirect.summaryHidden, true, '已有其它直连号时新建无代理账号不应显示「默认直连（无需配置）」收折条');
  assert.strictEqual(edMultiDirect.bodyVisible, true, '已有其它直连号时新建账号应默认展开代理配置区');

  done(0, 'check-onboarding: ok');
}).catch((e) => done(1, `check-onboarding FAIL: ${e && e.stack || e}`));
