// P0-1 行为级自检：426 强制更新（Updater / TeamSync / CrmUploader / Translator / 链接协议校验与私有仓无外链）。
// 不联网，不需要 Electron。运行：node scripts/check-p0-426.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-426-'));
let netCalls = 0;
const fakeNet = {
  request({ url }) {
    netCalls += 1;
    const req = new EventEmitter();
    req.setHeader = () => {};
    req.abort = () => {};
    req.end = () => setImmediate(() => {
      const res = new EventEmitter();
      res.statusCode = 426;
      res.headers = {};
      res.resume = () => {};
      req.emit('response', res);
    });
    return req;
  },
};
const fakeElectron = {
  app: { isPackaged: true, getVersion: () => '1.0.23', getPath: () => home, quit: () => {} },
  net: fakeNet,
  session: {
    defaultSession: { name: 'default' },
    fromPartition: (name) => ({ name, async setProxy() {} }),
  },
  shell: { showItemInFolder: () => {}, openPath: async () => '' },
};
const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return fakeElectron;
  if (request === 'electron-updater') return { autoUpdater: new EventEmitter() };
  return origLoad.call(this, request, ...rest);
};
Object.defineProperty(process, 'platform', { value: 'darwin' });

const { Updater, updateErrorText } = require('../src/updater');
const { TeamSync } = require('../src/team');
const { CrmQueue } = require('../src/crm/queue');
const { CrmUploader } = require('../src/crm/upload');
const { Translator } = require('../src/translate');
const { isSafeLink } = require('../src/links');

const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (t) => Buffer.from(`enc:${t}`),
  decryptString: (b) => b.toString().replace(/^enc:/, ''),
};

(async () => {
  // 1) updateErrorText 对 426 给明确中文提示
  {
    const t = (e, msg) => updateErrorText(e, msg || String(e.message).split('\n')[0]).text;
    check(t(Object.assign(new Error('来财返回 426'), { statusCode: 426 })) === '这个版本太旧，请更新 WAswitch',
      `updateErrorText 426 statusCode 给出明确中文（实际：${t(Object.assign(new Error('来财返回 426'), { statusCode: 426 }))}）`);
    check(t(new Error('HttpError: 426 Upgrade Required\n{"ok":false}')) === '这个版本太旧，请更新 WAswitch',
      `updateErrorText HttpError 426 给出明确中文（实际：${t(new Error('HttpError: 426 Upgrade Required\n{"ok":false}'))}）`);
    check(t(new Error('Cannot download "https://laicrm.com/api/device/update/WAswitch.exe", status 426: Upgrade Required')) === '这个版本太旧，请更新 WAswitch',
      'updateErrorText status 426 给出明确中文');
  }

  // 2) 链接协议白名单与客户端私有化外链清理：仅放行安全协议，且客户端源码不再含公开仓库外链
  {
    check(isSafeLink('https://laicrm.com') && isSafeLink('http://127.0.0.1:8080')
      && isSafeLink('mailto:emma@example.com') && isSafeLink('tel:+4915111112222'),
      'isSafeLink 放行 http/https/mailto/tel');
    check(!isSafeLink('javascript:alert(1)') && !isSafeLink('file:///etc/passwd') && !isSafeLink('data:text/html,hi'),
      'isSafeLink 拒绝 javascript/file/data 协议');
    const clientFiles = ['src/links.js', 'src/main.js', 'src/shell/preload.js', 'src/shell/shell.js'];
    const leaked = clientFiles.filter((rel) => /github\.com\/Kr1xxxx\/WAswitch/i.test(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')));
    check(leaked.length === 0, `客户端源码不含公开 GitHub 仓库链接（命中：${leaked.join(', ') || '无'}）`);
    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'preload.js'), 'utf8');
    check(!/\bopenSource\b|\bopenUpdateDownload\b/.test(preloadSrc), 'preload 已移除 openSource 与 openUpdateDownload 外链接口');
  }

  // 3) Updater.checkForUpgrade：已登录立刻触发、防并发风暴节流、未登录不发请求
  {
    let tok = '';
    let clock = 100000;
    netCalls = 0;
    const u = new Updater({
      onChange() {}, idleReason: () => 'busy', beforeInstall: async () => {}, installFailed: async () => {},
      notify: () => {}, deviceToken: () => tok, now: () => clock, upgradeGapMs: 60000,
    });
    check(typeof u.checkForUpgrade === 'function', 'Updater 提供 checkForUpgrade()');
    if (typeof u.checkForUpgrade === 'function') {
      // 未登录：不发请求，不绕过鉴权
      check(u.checkForUpgrade() === false && netCalls === 0, '未登录态调用 checkForUpgrade 不发请求');
      // 已登录：立刻触发一次 check()，并发连续调用不重复发请求
      tok = 'tok-valid';
      const first = u.checkForUpgrade();
      const burst1 = u.checkForUpgrade();
      const burst2 = u.checkForUpgrade();
      await new Promise((r) => setTimeout(r, 30));
      check(first === true && burst1 === false && burst2 === false && netCalls === 1,
        `已登录态连续 426 立即检查且防风暴（first=${first}, burst=${burst1}/${burst2}, netCalls=${netCalls}）`);
      check(u.state.status === 'error' && u.state.errorText === '这个版本太旧，请更新 WAswitch',
        `Updater 自身遇 426 状态文案清晰（${u.state.errorText}）`);
      // 冷却窗口内不狂刷
      clock += 30000;
      check(u.checkForUpgrade() === false && netCalls === 1, '节流窗口内不重复发请求');
      // 超过冷却窗口后可再查
      clock += 31000;
      const again = u.checkForUpgrade();
      await new Promise((r) => setTimeout(r, 30));
      check(again === true && netCalls === 2, `超过节流窗口后允许再次触发检查（netCalls=${netCalls}）`);
    }
  }

  // 4) TeamSync：policy / code / login / sync / join 返回 426 均携带结构化 upgradeRequired 并回调 onUpgradeRequired
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-team-'));
    let mode = '426';
    let upgradeHits = 0;
    const accs = [{ id: '1', name: 'Sales', color: '#16A34A', mode: 'web' }];
    const team = new TeamSync({
      dir,
      safeStorage: fakeSafe,
      appVersion: '1.0.23',
      platform: 'darwin',
      server: 'https://team.example.com',
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (mode === '426') return new Response(JSON.stringify({ ok: false, error: 'old_version' }), { status: 426, headers: { 'content-type': 'application/json' } });
        if (p === '/api/device/policy') return new Response(JSON.stringify({ v: 1, login: 'required' }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (p === '/api/device/login') return new Response(JSON.stringify({ device_id: '11111111-2222-4333-8444-555555555555', token: 'T'.repeat(43), user: { name: 'Emma' }, allow_private: false, login: 'required' }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (p === '/api/device/sync') return new Response(JSON.stringify({ ok: true, seats: [], cursor: 0, next_sync_s: 120, login: 'required', user: { name: 'Emma' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
      },
      hooks: {
        accounts: () => accs,
        save: () => {},
        statusOf: () => ({ state: 'ready', unread: 0 }),
        deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
        park: () => {},
        unpark: () => {},
        createSeat: () => null,
        refresh: () => {},
        onUpgradeRequired: () => { upgradeHits += 1; },
      },
    });

    // 未登录态：fetchPolicy / requestCode / login 返回 426
    const pol = await team.fetchPolicy();
    check(pol.upgradeRequired === true && pol.status === 426 && team.snapshot().upgradeRequired === true && team.locked() === true,
      `未登录 fetchPolicy 426 返回结构化状态且保持登录锁（${JSON.stringify(pol)}, snap=${team.snapshot().upgradeRequired}）`);
    const rc = await team.requestCode({ email: 'emma@example.com' });
    check(rc.upgradeRequired === true && rc.status === 426 && rc.error === '这个版本太旧，请更新 WAswitch',
      `requestCode 426 返回结构化状态（${JSON.stringify(rc)}）`);
    const lg = await team.login({ email: 'emma@example.com', code: '123456' });
    check(lg.upgradeRequired === true && lg.status === 426 && lg.error === '这个版本太旧，请更新 WAswitch',
      `login 426 返回结构化状态（${JSON.stringify(lg)}）`);
    check(upgradeHits === 3, `未登录三次 426 均触发 onUpgradeRequired（hits=${upgradeHits}）`);

    // 正常登录后，upgradeRequired 清零
    mode = 'ok';
    const lgOk = await team.login({ email: 'emma@example.com', code: '123456' });
    check(lgOk.ok === true && team.snapshot().upgradeRequired === false, '正常登录后清除 upgradeRequired');

    // 已登录态：doSync / join / CrmUploader 遇 426
    mode = '426';
    upgradeHits = 0;
    const sr = await team.syncNow();
    check(sr.upgradeRequired === true && sr.status === 426 && team.snapshot().upgradeRequired === true && upgradeHits === 1,
      `已登录 doSync 426 返回结构化状态并触发 onUpgradeRequired（${JSON.stringify(sr)}, hits=${upgradeHits}）`);

    const jr = await team.join(['1']);
    check(jr.upgradeRequired === true && jr.status === 426 && upgradeHits === 2,
      `已登录 join 426 返回结构化状态并触发 onUpgradeRequired（${JSON.stringify(jr)}, hits=${upgradeHits}）`);

    // CrmUploader 遇 426 也触发 onUpgradeRequired 并给出中文提示
    accs[0].teamId = '11111111-2222-4333-8444-555555555551';
    accs[0].teamCrm = true;
    const q = new CrmQueue({ dir, safeStorage: fakeSafe });
    q.enable('1');
    q.add('1', { mid: 'm1', peer: '4915111112222', out: false, at: Date.now(), text: 'Hi' });
    const up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true });
    const ur = await up.run();
    check(upgradeHits === 3 && ur.upgradeRequired === true && up.last.error === '这个版本太旧，请更新 WAswitch',
      `CrmUploader 426 触发 onUpgradeRequired 并记录中文提示（ur=${JSON.stringify(ur)}, err=${up.last.error}, hits=${upgradeHits}）`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5) Translator：translate / cloudStatus / cloudCheck 遇 426 触发 onUpgradeRequired
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-tr-'));
    let trUpgradeHits = 0;
    const tr = new Translator({
      dir,
      fetch: async () => new Response(JSON.stringify({ ok: false, error: 'old_version' }), { status: 426, headers: { 'content-type': 'application/json' } }),
      cloud: () => ({ server: 'https://laicrm.com', token: 'tok-1' }),
      onUpgradeRequired: () => { trUpgradeHits += 1; },
    });
    const mode = { name: '标准', direction: 'both', prompt: 'translate', temperature: 0.3 };
    const r1 = await tr.translate({ text: 'Hello', mode });
    const r2 = await tr.cloudStatus();
    const r3 = await tr.cloudCheck();
    check(r1.kind === 'config' && r1.error === '这个版本太旧，请更新 WAswitch' && trUpgradeHits === 3,
      `Translator 426 保留文案并每次触发 onUpgradeRequired（r1=${JSON.stringify(r1)}, r2=${JSON.stringify(r2)}, r3=${JSON.stringify(r3)}, hits=${trUpgradeHits}）`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 6) R1 必改 2：main.js 接线中 Translator 收到 426 时必须同步置位 team.upgradeRequired 并刷新界面（即使 updater 处于 off/dev/失败态）
  {
    const vm = require('vm');
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const fnStart = mainSrc.indexOf('function onUpgradeRequired()');
    const fnEnd = mainSrc.indexOf('function setupTeam()', fnStart);
    const trStart = mainSrc.indexOf('translator = new Translator(');
    const trEnd = mainSrc.indexOf('trIpc.setupFloatCore()', trStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart && trStart > 0 && trEnd > trStart, '能定位 main.js 的 onUpgradeRequired 与 Translator 接线代码');
    const snippet = `${mainSrc.slice(fnStart, fnEnd)}\n${mainSrc.slice(trStart, trEnd)}\n({ translator, onUpgradeRequired });`;

    for (const updStatus of ['off', 'dev', 'error']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-tr-wire-'));
      let refreshes = 0;
      let updaterChecks = 0;
      const fakeUpdater = {
        state: { status: updStatus },
        checkForUpgrade() {
          if (this.state.status === 'off' || this.state.status === 'dev') return false;
          updaterChecks += 1;
          return true;
        },
      };
      let team;
      const ctx = {
        Translator,
        app: { getPath: () => dir },
        cloudNet: {
          fetch: async () => new Response(JSON.stringify({ ok: false, error: 'old_version' }), { status: 426, headers: { 'content-type': 'application/json' } }),
        },
        get team() { return team; },
        get updater() { return fakeUpdater; },
        translator: null,
        // 识图、客户头像接线（这里只看 426）：构造用的类给个空壳
        AvatarSync: class {},
        safeStorage: {},
        ImageReader: class { constructor(o) { this.deps = o; } },
        ImageStore: class {},
        makeShrink: () => () => null,
        nativeImage: {},
        path,
        imageReader: null,
        avatars: null,
        AVATAR_SHRINK: {},
      };
      const wired = vm.runInNewContext(snippet, ctx);
      team = new TeamSync({
        dir,
        safeStorage: fakeSafe,
        appVersion: '1.0.23',
        platform: 'darwin',
        server: 'https://team.example.com',
        timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
        fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
        hooks: {
          accounts: () => [],
          save: () => {},
          statusOf: () => ({ state: 'ready', unread: 0 }),
          deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
          park: () => {},
          unpark: () => {},
          createSeat: () => null,
          refresh: () => { refreshes += 1; },
          onUpgradeRequired: wired.onUpgradeRequired,
        },
      });
      team.state.token = fakeSafe.encryptString('tok-tr-426').toString('base64');
      team.state.deviceId = '11111111-2222-4333-8444-555555555555';

      assert.strictEqual(team.snapshot().upgradeRequired, false, '初始 upgradeRequired 为 false');
      // Translator 发给来财之前先等这次运行的第一次同步（main.js 的 ready）：这里先同步一次（假后台回 {}，按离线算），再数刷新
      await team.syncNow();
      refreshes = 0;
      const mode = { name: '标准', direction: 'both', prompt: 'translate', temperature: 0.3 };
      const r = await wired.translator.translate({ text: 'Hello', mode });
      check(r.kind === 'config' && team.snapshot().upgradeRequired === true && refreshes === 1
        && (updStatus === 'error' ? updaterChecks === 1 : updaterChecks === 0),
        `main.js 接线（updater=${updStatus}）：Translator 426 立即置位 team.upgradeRequired 并刷新界面（upgrade=${team.snapshot().upgradeRequired}, refreshes=${refreshes}, updaterChecks=${updaterChecks}）`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 7) 426 透传 min_version + 退出登录立即解锁（即使 /logout 也回 426 不再卡锁 30 分钟）+ 强更下好后不等空闲直接安装
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-426-unlock-'));
    let minVerSeen = '';
    const team = new TeamSync({
      dir,
      safeStorage: fakeSafe,
      appVersion: '1.0.38',
      platform: 'darwin',
      server: 'https://team.example.com',
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
      fetchImpl: async (url) => {
        if (url.endsWith('/api/device/sync') || url.endsWith('/api/device/logout')) {
          return new Response(JSON.stringify({ ok: false, error: 'old_version', min_version: '1.0.45' }), { status: 426, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
      hooks: {
        accounts: () => [],
        save: () => {},
        statusOf: () => ({ state: 'ready', unread: 0 }),
        deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
        park: () => {},
        unpark: () => {},
        createSeat: () => null,
        refresh: () => {},
        onUpgradeRequired: (mv) => { minVerSeen = mv || ''; },
      },
    });
    team.state.token = fakeSafe.encryptString('tok-426').toString('base64');
    team.state.deviceId = '11111111-2222-4333-8444-555555555555';
    const sr = await team.syncNow();
    check(sr.upgradeRequired === true && sr.minVersion === '1.0.45' && team.snapshot().minVersion === '1.0.45' && minVerSeen === '1.0.45',
      `426 返回的 min_version 透传到 snapshot 与回调（sr=${JSON.stringify(sr)}, snap=${team.snapshot().minVersion}, seen=${minVerSeen}）`);
    await team.logout();
    check(team.snapshot().upgradeRequired === false && team.snapshot().minVersion === '',
      `426 后退出登录立即解除升级锁且不被 /logout 的 426 重新卡锁（snap=${JSON.stringify(team.snapshot())}）`);

    // Updater 强更下载完成后绕过 idleReason / busyReason 立即安装
    let installed = 0;
    const u = new Updater({
      onChange: () => {},
      idleReason: () => '用户正在操作',
      busyReason: () => '用户正在打字',
      beforeInstall: async () => {},
      installFailed: async () => {},
      notify: () => {},
      deviceToken: () => 'tok-forced',
      now: () => 50000,
    });
    u.state.manual = false;
    u.state.status = 'downloading';
    u.install = async () => { installed += 1; };
    u.checkForUpgrade(); // 下载中收到 426：记下 forced: true
    check(u.state.forced === true && installed === 0, '下载中触发 checkForUpgrade 标记 forced=true');
    u.state.status = 'downloaded';
    u.state.version = '1.0.45';
    u.maybeAutoInstall();
    check(installed === 1, `强更下载完成后不等空闲/停手直接安装（installed=${installed}）`);
    u.clearForcedUpgrade();
    check(u.state.forced === false, 'clearForcedUpgrade 清除强更标记');

    // R1 Important 3 & 4：fail()/succeed('none') 同步复位 forced；policy=optional 下 426 后 401 tokenGone 自动 clearUpgrade；main.js 焦点与 logout 顺序守卫
    u.state.forced = true;
    u.fail(new Error('network fail'));
    check(u.state.forced === false, 'Updater.fail() 同步复位 forced=false');
    u.state.forced = true;
    u.succeed('none', '已是最新版本');
    check(u.state.forced === false, 'Updater.succeed(none) 同步复位 forced=false');

    let clearedHits = 0;
    const teamOpt = new TeamSync({
      dir,
      safeStorage: fakeSafe,
      appVersion: '1.0.38',
      platform: 'darwin',
      server: 'https://team.example.com',
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'old_version', min_version: '1.0.45' }), { status: 426, headers: { 'content-type': 'application/json' } }),
      hooks: {
        accounts: () => [],
        save: () => {},
        statusOf: () => ({ state: 'ready', unread: 0 }),
        deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
        park: () => {},
        unpark: () => {},
        createSeat: () => null,
        refresh: () => {},
        onUpgradeCleared: () => { clearedHits += 1; },
      },
    });
    teamOpt.state.policy = 'optional';
    teamOpt.state.token = fakeSafe.encryptString('tok-opt').toString('base64');
    teamOpt.state.deviceId = '11111111-2222-4333-8444-555555555556';
    teamOpt.noteUpgrade('1.0.45');
    check(teamOpt.snapshot().upgradeRequired === true, 'optional 策略登录态收到 426 置位 upgradeRequired');
    teamOpt.tokenGone('登录已失效，请重新登录');
    check(teamOpt.snapshot().upgradeRequired === false && teamOpt.snapshot().minVersion === '' && clearedHits === 1,
      `policy=optional 下 401 tokenGone 必须清掉 upgradeRequired 并触发 onUpgradeCleared（hits=${clearedHits}）`);

    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    check(/const upgradeLocked = \(\) => !!\(team && team\.upgradeRequired && team\.enrolled\(\) && !loginLocked\(\)\);/.test(mainSrc),
      'main.js upgradeLocked 严格要求 team.enrolled()，未登录态不锁死整页');
    check(/!locked && !upgradeLocked\(\) && page === 'account'/.test(mainSrc),
      'main.js focusActive 校验 !upgradeLocked()，426 锁屏时焦点切回 shellView');
    const logoutBlock = mainSrc.slice(mainSrc.indexOf("handleShell('team:logout'"), mainSrc.indexOf("onShell('team:later'"));
    check(logoutBlock.indexOf('clearForcedUpgrade()') > 0 && logoutBlock.indexOf('clearForcedUpgrade()') < logoutBlock.indexOf('await team.logout()'),
      'main.js team:logout 在 await team.logout() 之前先清 forced 强更标记');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  fs.rmSync(home, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
