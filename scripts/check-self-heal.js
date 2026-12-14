// 自检：WAswitch #29 三处出错自愈（主进程无人重启、shellView 崩溃重载与状态全量重推、team persist 防停摆）
// 运行：node scripts/check-self-heal.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const waPage = require('../src/wa-page');
const { setupPeerClock } = require('../src/peer-clock');
const { TeamSync } = require('../src/team');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

// 从 src/main.js 提取顶部致命错与 crashHistory 区段在可控沙箱里执行真实源码
function runFatalHarness({
  argv = ['electron', 'app'],
  uptime = 120,
  now = 1_700_000_000_000,
  ready = true,
  winVisible = true,
  winDestroyed = false,
  winMissing = false,
  idleSeconds = 0,
  idleThrows = false,
} = {}) {
  const start = mainSrc.indexOf('const CRASH_WINDOW_MS = 10 * 60 * 1000;');
  const end = mainSrc.indexOf('\nfor (const m of moveLog)', start);
  assert.ok(start > 0 && end > start, '未找到 main.js 致命错自愈区段');
  const code = mainSrc.slice(start, end);

  let onFatal = null;
  const calls = {
    flushed: 0,
    liteShutdown: 0,
    dialogs: [],
    relaunches: [],
    exits: [],
    warns: [],
  };
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const winObj = winMissing ? null : {
    isDestroyed: () => winDestroyed,
    isVisible: () => winVisible,
  };
  const sandbox = {
    Date: FakeDate,
    Number,
    String,
    Array,
    process: { argv, uptime: () => uptime },
    log: {
      init: (cb) => { onFatal = cb; },
      logDir: () => '/tmp/waswitch-logs',
    },
    flushAll: () => { calls.flushed += 1; },
    liteHost: { shutdown: () => { calls.liteShutdown += 1; } },
    app: {
      isReady: () => ready,
      relaunch: (opts) => calls.relaunches.push(opts),
      exit: (codeArg) => calls.exits.push(codeArg),
    },
    dialog: {
      showMessageBoxSync: (opts) => calls.dialogs.push(opts),
    },
    powerMonitor: {
      getSystemIdleTime: () => {
        if (idleThrows) throw new Error('idle unavailable');
        return idleSeconds;
      },
    },
    win: winObj,
    console: {
      warn: (...a) => calls.warns.push(a.join(' ')),
      log: () => {},
      error: () => {},
    },
  };
  vm.runInContext(code, vm.createContext(sandbox));
  assert.strictEqual(typeof onFatal, 'function', 'log.init 未注册致命错回调');
  onFatal(new Error('synthetic crash'));
  return calls;
}

// 从 src/main.js 提取启动后的桌面通知判断区段（验证 --crashed-at 校验与通知文案）
function runBootCrashNotifyHarness({ argv = ['electron', 'app'], now = 1_700_000_000_000 } = {}) {
  const helperStart = mainSrc.indexOf('const CRASH_WINDOW_MS = 10 * 60 * 1000;');
  const helperEnd = mainSrc.indexOf('\nlog.init(', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, '未找到 crash 辅助函数区段');

  const notifyStart = mainSrc.indexOf("if (showAtBoot({ hiddenStart: shouldStartHidden(), page })) win.show();");
  const notifyEnd = mainSrc.indexOf('\n  // 电脑睡眠醒来后', notifyStart);
  assert.ok(notifyStart > 0 && notifyEnd > notifyStart, '未找到启动通知区段');

  const notices = [];
  const timers = [];
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const sandbox = {
    Date: FakeDate,
    Number,
    String,
    Array,
    process: { argv },
    showAtBoot: () => false,
    shouldStartHidden: () => false,
    page: 'account',
    win: { show: () => {} },
    dataStart: { fallback: false, shared: '' },
    datadir: { fallbackText: () => '' },
    notifier: {
      notifyApp: (title, body) => notices.push({ title, body }),
    },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, unref() { return this; } };
      timers.push(t);
      return t;
    },
  };
  const code = `${mainSrc.slice(helperStart, helperEnd)}\n${mainSrc.slice(notifyStart, notifyEnd)}`;
  vm.runInContext(code, vm.createContext(sandbox));
  for (const t of timers) t.fn();
  return notices;
}

// 从 src/main.js 提取 shellView 加载、崩溃重载与 did-finish-load 区段
function createShellHarness({
  startNow = 1_700_000_000_000,
  quitting = false,
  destroyed = false,
  hasPeerClock = true,
  hasUndoSlot = true,
  trIpcThrows = false,
} = {}) {
  const start = mainSrc.indexOf("const loadShell = () => shellView.webContents.loadFile(");
  const end = mainSrc.indexOf('\n  loadShell();', start);
  assert.ok(start > 0 && end > start, '未找到 main.js shellView 加载与监听区段');
  const code = mainSrc.slice(start, end + '\n  loadShell();'.length);

  let now = startNow;
  const listeners = new Map();
  const events = [];
  const warns = [];
  const loadedFiles = [];
  let clearedIntervals = 0;

  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const wc = {
    isDestroyed: () => destroyed,
    loadFile: (p) => { loadedFiles.push(p); return Promise.resolve(); },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
  };
  const state = {
    quitting,
    activeId: 'acc-1',
  };
  const sandbox = {
    Date: FakeDate,
    Number,
    String,
    Array,
    path,
    __dirname: path.join(root, 'src'),
    SHELL_STALL_MS: 10000,
    SHELL_RETRY_MS: 2000,
    get quitting() { return state.quitting; },
    get activeId() { return state.activeId; },
    shellView: { webContents: wc },
    setInterval: () => ({ id: 1 }),
    clearInterval: () => { clearedIntervals += 1; },
    pushState: () => events.push('pushState'),
    peerClock: hasPeerClock ? {
      reset: () => events.push('peerClock.reset'),
      poke: (id) => events.push(`peerClock.poke:${id}`),
    } : null,
    trIpc: {
      pushFloat: () => {
        if (trIpcThrows) throw new Error('float not ready');
        events.push('trIpc.pushFloat');
      },
    },
    undoSlot: hasUndoSlot ? {
      clear: () => events.push('undoSlot.clear'),
    } : null,
    console: {
      warn: (...a) => warns.push(a.join(' ')),
      log: () => {},
      error: () => {},
    },
  };
  vm.runInContext(code, vm.createContext(sandbox));
  return {
    loadedFiles,
    events,
    warns,
    get clearedIntervals() { return clearedIntervals; },
    setNow: (t) => { now = t; },
    setQuitting: (q) => { state.quitting = q; },
    emit: (ev, ...args) => {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
  };
}

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), 'utf8'),
    decryptString: (b) => Buffer.from(b).toString('utf8'),
  };
}

(async () => {
  // ===== 1. 主进程致命错自愈 =====
  await test('1a. 无人隐藏窗口（原带 --hidden）：跳过同步弹窗直接静默重启，保留 --hidden 并替换旧 --crashed-at', () => {
    const now = 1_700_000_500_000;
    const prevCrash = now - 60_000;
    const r = runFatalHarness({
      argv: ['electron', 'app', '--hidden', `--crash-history=${prevCrash}`, '--crashed-at=1699999000000', '--extra-flag'],
      uptime: 180,
      now,
      winVisible: false,
      idleSeconds: 10,
    });
    assert.strictEqual(r.flushed, 1, '崩溃前必须先 flushAll');
    assert.strictEqual(r.liteShutdown, 1, '崩溃前必须先关停轻量进程');
    assert.strictEqual(r.dialogs.length, 0, '无人隐藏窗口时绝不能弹出同步阻塞对话框');
    assert.strictEqual(r.relaunches.length, 1, '应触发 app.relaunch');
    const args = r.relaunches[0].args;
    assert.strictEqual(args.filter((a) => a === '--hidden').length, 1, '应保留唯一的 --hidden');
    assert.ok(args.includes('--extra-flag'), '其他启动参数应原样保留');
    assert.strictEqual(args.filter((a) => a.startsWith('--crashed-at=')).length, 1, '旧 --crashed-at 必须清理，不能越叠越多');
    assert.ok(args.includes(`--crashed-at=${now}`), '应追加本次重启时间戳 --crashed-at');
    assert.ok(args.includes(`--crash-history=${prevCrash},${now}`), '应沿用现有 crashHistory 追加本次时间');
    assert.deepStrictEqual(r.exits, [1], '应以退出码 1 结束旧进程');
  });

  await test('1b. 无人隐藏窗口（缩在托盘、原 argv 无 --hidden）：静默重启自动带上 --hidden 不弹主窗', () => {
    const now = 1_700_000_500_000;
    const r = runFatalHarness({
      argv: ['electron', 'app'],
      uptime: 120,
      now,
      winVisible: false,
      idleSeconds: 0,
    });
    assert.strictEqual(r.dialogs.length, 0, '窗口隐藏在托盘时不应弹阻塞框');
    assert.strictEqual(r.relaunches.length, 1, '应触发 relaunch');
    assert.ok(r.relaunches[0].args.includes('--hidden'), '托盘隐藏状态静默重启应带上 --hidden');
    assert.ok(r.relaunches[0].args.includes(`--crashed-at=${now}`), '应带上 --crashed-at');
  });

  await test('1c. 窗口可见但系统闲置 >= 300s：跳过同步弹窗直接静默重启，追加 --crashed-at', () => {
    const now = 1_700_000_600_000;
    const r = runFatalHarness({
      argv: ['electron', 'app', '--crashed-at=1699999000000'],
      uptime: 300,
      now,
      winVisible: true,
      idleSeconds: 300,
    });
    assert.strictEqual(r.dialogs.length, 0, '闲置满 300 秒不应弹阻塞框');
    assert.strictEqual(r.relaunches.length, 1, '应触发 relaunch');
    const args = r.relaunches[0].args;
    assert.strictEqual(args.includes('--hidden'), false, '原本可见且无 --hidden 时不应强加 --hidden');
    assert.deepStrictEqual(args.filter((a) => a.startsWith('--crashed-at=')), [`--crashed-at=${now}`], '应清理旧 --crashed-at 并只带新时间戳');
  });

  await test('1d. 有人在用（窗口可见且闲置 < 300s）：维持现行同步弹窗，不加 --crashed-at 且过滤旧参数', () => {
    const now = 1_700_000_700_000;
    const r = runFatalHarness({
      argv: ['electron', 'app', '--hidden', '--crashed-at=1699999000000'],
      uptime: 200,
      now,
      winVisible: true,
      idleSeconds: 120,
    });
    assert.strictEqual(r.dialogs.length, 1, '有人操作时必须维持同步错误对话框');
    assert.strictEqual(r.relaunches.length, 1, '未超上限时仍应自动重启');
    const args = r.relaunches[0].args;
    assert.strictEqual(args.includes('--hidden'), false, '有人点确定重启后应正常显示窗口（去掉 --hidden）');
    assert.strictEqual(args.some((a) => a.startsWith('--crashed-at=')), false, '有人已看弹窗重启后不应带 --crashed-at');
  });

  await test('1e. 窗口销毁或 getSystemIdleTime 抛错：安全回退有人模式，不抛异常', () => {
    const r1 = runFatalHarness({ uptime: 200, winDestroyed: true, winVisible: false });
    assert.strictEqual(r1.dialogs.length, 1, '窗口已销毁时应安全回退同步对话框');
    const r2 = runFatalHarness({ uptime: 200, winVisible: true, idleThrows: true });
    assert.strictEqual(r2.dialogs.length, 1, 'getSystemIdleTime 抛错时应安全回退同步对话框');
    const r3 = runFatalHarness({ uptime: 200, winMissing: true });
    assert.strictEqual(r3.dialogs.length, 1, 'win 为空时应安全回退同步对话框');
  });

  await test('1f. 超 10 分钟 3 次上限或启动 <= 60s：即使无人操作也走同步弹窗且绝不重启', () => {
    const now = 1_700_000_800_000;
    const three = `${now - 300_000},${now - 200_000},${now - 100_000}`;
    const rOver = runFatalHarness({
      argv: ['electron', 'app', '--hidden', `--crash-history=${three}`],
      uptime: 200,
      now,
      winVisible: false,
      idleSeconds: 600,
    });
    assert.strictEqual(rOver.dialogs.length, 1, '10 分钟已满 3 次必须走同步对话框');
    assert.strictEqual(rOver.relaunches.length, 0, '10 分钟已满 3 次绝不再重启');

    const rEarly = runFatalHarness({
      argv: ['electron', 'app', '--hidden'],
      uptime: 30,
      now,
      winVisible: false,
      idleSeconds: 600,
    });
    assert.strictEqual(rEarly.dialogs.length, 1, '启动 60 秒内出错必须走同步对话框');
    assert.strictEqual(rEarly.relaunches.length, 0, '启动 60 秒内出错绝不重启');
  });

  await test('1g. 重启后识别 --crashed-at：合法时间窗发桌面通知，过期/未来/非法参数不误发', () => {
    const now = 1_700_001_000_000;
    const ok1 = runBootCrashNotifyHarness({ argv: ['electron', 'app', `--crashed-at=${now - 5000}`], now });
    assert.strictEqual(ok1.length, 1, '合法时间窗内应发出 1 条桌面通知');
    assert.strictEqual(ok1[0].body, '刚才出错，已自动重启', '通知正文应为「刚才出错，已自动重启」');

    const ok2 = runBootCrashNotifyHarness({ argv: ['electron', 'app', `--crashed-at=${now}`], now });
    assert.strictEqual(ok2.length, 1, '同一毫秒时间戳也应视为合法');

    const invalidCases = [
      ['electron', 'app'],
      ['electron', 'app', `--crashed-at=${now - 6 * 60 * 1000}`], // 过期（超过 5 分钟）
      ['electron', 'app', `--crashed-at=${now + 60_000}`],         // 未来时间戳
      ['electron', 'app', '--crashed-at=abc'],                     // 非数字
      ['electron', 'app', '--crashed-at='],                        // 空值
      ['electron', 'app', '--crashed-at=-100'],                    // 负数
      ['electron', 'app', '--crashed-at=1700001000000.5'],         // 小数
      ['electron', 'app', '--crashed-at=99999999999999999999'],    // 非安全整数
    ];
    for (const argv of invalidCases) {
      const got = runBootCrashNotifyHarness({ argv, now });
      assert.strictEqual(got.length, 0, `非法或陈旧参数不应误触发通知：${JSON.stringify(argv)}`);
    }
  });

  // ===== 2. shellView 崩溃自动重载与状态全量重推 =====
  await test('2a. shellView render-process-gone：忽略 clean-exit，5 分钟内最多自动重载 3 次，第 4 次熔断', () => {
    const t0 = 1_700_002_000_000;
    const sh = createShellHarness({ startNow: t0 });
    assert.strictEqual(sh.loadedFiles.length, 1, '初始启动应加载 1 次 shell/index.html');
    assert.ok(sh.loadedFiles[0].endsWith(path.join('shell', 'index.html')), '加载路径应为 shell/index.html');

    sh.emit('render-process-gone', {}, { reason: 'clean-exit' });
    assert.strictEqual(sh.loadedFiles.length, 1, 'clean-exit 必须忽略，不重载');

    // 第 1~3 次异常崩溃均自动重载
    sh.setNow(t0 + 10_000);
    sh.emit('render-process-gone', {}, { reason: 'crashed' });
    sh.setNow(t0 + 20_000);
    sh.emit('render-process-gone', {}, { reason: 'oom' });
    sh.setNow(t0 + 30_000);
    sh.emit('render-process-gone', {}, { reason: 'killed' });
    assert.strictEqual(sh.loadedFiles.length, 4, '5 分钟内第 1~3 次异常退出应全部自动重载');

    // 第 4 次熔断，只记日志不重刷
    sh.setNow(t0 + 40_000);
    sh.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.strictEqual(sh.loadedFiles.length, 4, '5 分钟内第 4 次必须熔断不再重载');
    assert.ok(sh.warns.some((w) => w.includes('停止自动重载')), '熔断时应记录日志');

    // 超过 5 分钟滑动窗口后，旧记录滑出，再次崩溃恢复自动重载
    sh.setNow(t0 + 5 * 60 * 1000 + 15_000);
    sh.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.strictEqual(sh.loadedFiles.length, 5, '超过 5 分钟滑出窗口后应恢复自动重载');
  });

  await test('2b. shellView 退出中或 webContents 已销毁时不重载', () => {
    const sh1 = createShellHarness({ quitting: true });
    sh1.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.strictEqual(sh1.loadedFiles.length, 1, '软件退出中不应重载 shellView');

    const sh2 = createShellHarness({ destroyed: true });
    sh2.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.strictEqual(sh2.loadedFiles.length, 1, 'webContents 已销毁时不应重载 shellView');
  });

  await test('2c. shellView did-finish-load：全量重推状态（undoSlot.clear + peerClock.reset + pushState + trIpc.pushFloat）且空值/抛错安全', () => {
    const sh = createShellHarness();
    sh.emit('did-finish-load');
    assert.strictEqual(sh.clearedIntervals, 1, '应清除 shellWatch 定时器');
    assert.ok(sh.events.includes('undoSlot.clear'), '必须清理旧撤销 token');
    assert.ok(sh.events.includes('peerClock.reset'), '必须重置 peerClock 去重缓存');
    assert.ok(sh.events.includes('pushState'), '必须重推主界面全量状态');
    assert.ok(sh.events.includes('trIpc.pushFloat'), '必须重推工作台翻译状态');
    assert.ok(sh.events.indexOf('peerClock.reset') < sh.events.indexOf('pushState') || sh.events.includes('peerClock.poke:acc-1'),
      '应在重推流程中清掉 peerClock 去重缓存');

    // 依赖缺失或 pushFloat 抛错时绝不崩溃，pushState 仍正常完成
    const shSafe = createShellHarness({ hasPeerClock: false, hasUndoSlot: false, trIpcThrows: true });
    shSafe.emit('did-finish-load');
    assert.ok(shSafe.events.includes('pushState'), '依赖未初始化或 pushFloat 抛错时 pushState 仍须完成');
    assert.ok(shSafe.warns.length >= 1, 'pushFloat 失败应记录告警而非未捕获异常');
  });

  await test('2d. shellView 重载后 pushState 完整重推锁屏态、当前账号、未读数且无敏感泄露', () => {
    const psStart = mainSrc.indexOf('function pushState() {');
    const psEnd = mainSrc.indexOf('\n// 这一版打包的日期', psStart);
    assert.ok(psStart > 0 && psEnd > psStart, '未找到 main.js pushState()');
    const psCode = mainSrc.slice(psStart, psEnd);

    const sent = [];
    const acc = { id: 'acc-1', name: 'Emma Fischer', note: '', phone: '+4915112345678', color: '#16A34A', emoji: '', muted: false, groupId: '', mode: 'web', primary: true, loggedIn: true };
    const ctxObj = {
      team: null,
      loginLocked: () => false,
      loginWasLocked: false,
      checkLoginLock: () => {},
      page: 'account',
      loginPageWanted: () => false,
      visibleAccounts: () => [acc],
      crmReconcile: () => {},
      syncWaSound: () => {},
      trackNet: () => {},
      checkOffline: () => {},
      shellView: { webContents: { isDestroyed: () => false, send: (ch, payload) => sent.push({ ch, payload }) } },
      process: { platform: 'darwin', versions: { electron: '44.0.0', chrome: '134.0.0' } },
      datadir: { fallbackText: () => '' },
      dataStart: {},
      activeId: 'acc-1',
      editorId: null,
      editorNonce: 0,
      editorColor: '',
      aiRequestForShell: () => null,
      updater: null,
      mcpModule: null,
      sideCollapsed: () => false,
      locked: true,
      panelShown: () => false,
      panelTab: 'translate',
      memory: { LOCK_CHOICES: [5, 15], POPUP_SECONDS: [5, 10], RECYCLE_CHOICES: [15], CAP_CHOICES: [2048] },
      groups: [],
      editGroupId: null,
      displayOrder: () => [acc],
      problems: new Map(),
      groupOf: () => null,
      DEFAULT_ZOOM: 0.9,
      notifier: { unread: new Map([['acc-1', 4]]) },
      memoryManager: { usageMB: new Map(), recycleInfo: new Map(), totalMB: () => 120, capAdvice: '' },
      proxyLabel: () => '直连',
      exitIps: new Map(),
      exitChanges: new Map(),
      primaryClash: new Map(),
      lastLatency: new Map(),
      problemCode: () => '',
      loginStates: new Map([['acc-1', 'logged_in']]),
      isLite: () => false,
      liteStates: new Map(),
      unrepliedList: () => [{ id: 'acc-1', title: 'HiddenWhileLocked' }],
      unrepliedDone: () => [],
      recentOpens: () => [],
      liteStateForShell: () => null,
      settings: { lowMemoryMode: false },
      startupLowMemory: false,
      canLoginItem: false,
      app: { getVersion: () => '1.0.44', getPath: () => '/tmp' },
      builtDateTaipei: () => null,
      setImmediate,
    };
    const { pushState } = vm.runInContext(`${psCode}\n({ pushState })`, vm.createContext(ctxObj));
    pushState();
    assert.strictEqual(sent.length, 1, 'pushState 应向 shellView 发送 state');
    assert.strictEqual(sent[0].ch, 'state');
    assert.strictEqual(sent[0].payload.locked, true, '锁屏态必须原样重推');
    assert.strictEqual(sent[0].payload.activeId, 'acc-1', '当前账号 ID 必须重推');
    assert.strictEqual(sent[0].payload.accounts[0].unread, 4, '账号未读数必须完整重推');
    assert.strictEqual(sent[0].payload.unreplied.list.length, 0, '锁屏态下待回复明细不得泄露');
    assert.strictEqual(sent[0].payload.unreplied.count, 1, '锁屏态下待回复总数照常重推');
  });

  // ===== 3. peerClock.reset() =====
  await test('3. peerClock.reset() 清空 last 去重缓存后，同对话同值可重新下发 peer:zone', async () => {
    const origReadChatPeer = waPage.readChatPeer;
    const sent = [];
    waPage.readChatPeer = async () => ({ chat: '4915112345678@c.us', title: 'Emma Fischer' });
    let pc = null;
    try {
      const ctx = {
        page: 'account',
        locked: false,
        activeId: '1',
        win: { isVisible: () => true, isMinimized: () => false },
        shellView: { webContents: { isDestroyed: () => false, send: (ch, msg) => sent.push({ ch, msg }) } },
        findAcc: (id) => (id === '1' ? { id: '1', mode: 'web' } : null),
        isLite: () => false,
        views: new Map([['1', { webContents: { isDestroyed: () => false } }]]),
        problems: new Map(),
        liteChat: () => ({}),
        parkedCustomer: () => false,
      };
      pc = setupPeerClock(ctx);
      assert.strictEqual(typeof pc.reset, 'function', 'setupPeerClock 必须导出 reset() 方法');

      await pc.tick();
      assert.strictEqual(sent.length, 1, '首次 tick 应发送 1 次 peer:zone');
      assert.strictEqual(sent[0].ch, 'peer:zone');
      assert.strictEqual(sent[0].msg.accountId, '1');
      assert.ok(sent[0].msg.zone && sent[0].msg.zone.tz, '应解析出德国号码对应时区');

      await pc.tick();
      assert.strictEqual(sent.length, 1, '未 reset 前同值应去重不重发');

      pc.reset();
      await pc.tick();
      assert.strictEqual(sent.length, 2, '调用 reset() 后同值必须重新下发');
      assert.deepStrictEqual(sent[1], sent[0], '重新下发的内容应完整一致');
    } finally {
      if (pc) pc.stop();
      waPage.readChatPeer = origReadChatPeer;
    }
  });

  // ===== 4. team/index.js persist() 写盘失败防停摆 =====
  await test('4. team persist() 遇 EBUSY/EPERM 写盘失败不抛错、去重记日志、定时同步不停摆，恢复可写后自动落盘并复位日志标志', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-self-heal-team-'));
    const origRenameSync = fs.renameSync;
    const origWarn = console.warn;
    const warns = [];
    const scheduled = [];
    let lockErr = null;
    let fakeNow = 1_700_003_000_000;
    let fetchMode = 'ok';

    const fakeTimers = {
      setTimeout: (fn, ms) => {
        const handle = { fn, ms, cleared: false, unref() { return this; } };
        scheduled.push(handle);
        return handle;
      },
      clearTimeout: (h) => { if (h) h.cleared = true; },
    };
    const acc = { id: '1', teamId: '11111111-1111-1111-1111-111111111111', name: 'Emma', teamHidden: false };

    fs.renameSync = function patchedRename(from, to) {
      if (lockErr && to === path.join(dir, 'team.json')) {
        const err = new Error(`mock ${lockErr}`);
        err.code = lockErr;
        throw err;
      }
      return origRenameSync.call(fs, from, to);
    };
    console.warn = (...a) => warns.push(a.join(' '));

    try {
      const team = new TeamSync({
        dir,
        safeStorage: makeFakeSafeStorage(),
        appVersion: '1.0.44',
        platform: 'win32',
        server: 'http://127.0.0.1:18080',
        now: () => fakeNow,
        timers: fakeTimers,
        fetchImpl: async () => {
          if (fetchMode === 'fail') throw new Error('network down');
          return {
            status: 200,
            headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : '') },
            text: async () => JSON.stringify({
              ok: true,
              login: 'optional',
              user: { name: 'Alice' },
              seats: [{ team_id: acc.teamId, visible: true, name: 'Emma', color: '#16A34A', mode: 'web' }],
              cursor: 7,
              next_sync_s: 120,
            }),
          };
        },
        hooks: {
          accounts: () => [acc],
          save: () => {},
          statusOf: () => ({ state: 'ready', unread: 0 }),
          deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
          park: () => {},
          unpark: () => {},
          createSeat: () => {},
          refresh: () => {},
        },
      });
      team.state.token = makeFakeSafeStorage().encryptString('tok-test-123').toString('base64');
      team.state.deviceId = '22222222-2222-2222-2222-222222222222';
      team.state.lastOkAt = fakeNow;

      // 阶段 1：模拟杀毒锁文件 EBUSY，依次触发 recordEvent / doSync / offline
      lockErr = 'EBUSY';
      assert.doesNotThrow(() => team.recordEvent(acc, 'crashed'), 'EBUSY 时 recordEvent 绝不能抛未捕获异常');
      assert.strictEqual(team.state.events.length, 1, '事件应保留在内存中');

      const syncRes = await team.doSync();
      assert.strictEqual(syncRes.ok, true, 'EBUSY 写盘失败时 doSync 仍应正常返回 ok');
      assert.strictEqual(team.state.cursor, 7, '内存中的 cursor 应正常推进');
      assert.ok(scheduled.some((t) => !t.cleared && t.ms === 120_000), 'doSync 写盘失败后必须照常排下一次同步定时器');

      fetchMode = 'fail';
      const offRes = await team.doSync();
      assert.strictEqual(offRes.offline, true, '网络故障叠加 EBUSY 写盘失败时 offline 仍应正常返回');
      assert.ok(scheduled.some((t) => !t.cleared && t.ms === 2 * 60 * 1000), 'offline 写盘失败后必须照常排退避定时器');

      const persistWarns1 = warns.filter((w) => w.includes('team.json 保存失败'));
      assert.strictEqual(persistWarns1.length, 1, `连续多次写盘失败只能记 1 次去重日志，实际 ${persistWarns1.length} 次`);

      // 阶段 2：改 EPERM 依然去重不刷屏
      lockErr = 'EPERM';
      team.recordEvent(acc, 'hung');
      const persistWarns2 = warns.filter((w) => w.includes('team.json 保存失败'));
      assert.strictEqual(persistWarns2.length, 1, '持续失败期间切 EPERM 仍应保持去重不刷屏');

      // 阶段 3：锁解除，恢复可写 -> 自动落盘成功且复位去重标志
      lockErr = null;
      fetchMode = 'ok';
      fakeNow += 120_000;
      const recoverRes = await team.doSync();
      assert.strictEqual(recoverRes.ok, true, '恢复可写后 doSync 应成功');
      const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8'));
      assert.strictEqual(onDisk.cursor, 7, '恢复可写后 team.json 应成功落盘最新状态');

      // 阶段 4：复位后再遇 EPERM，应能再次记录 1 条新故障日志
      lockErr = 'EPERM';
      team.recordEvent(acc, 'dropped');
      team.recordEvent(acc, 'recovered');
      const persistWarns3 = warns.filter((w) => w.includes('team.json 保存失败'));
      assert.strictEqual(persistWarns3.length, 2, `恢复后再次出错应重新记录 1 次日志（总计 2 次），实际 ${persistWarns3.length} 次`);
      assert.ok(persistWarns3[1].includes('EPERM'), '新故障日志应体现当前错误码 EPERM');
    } finally {
      fs.renameSync = origRenameSync;
      console.warn = origWarn;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (failures) {
    console.error(`\ncheck-self-heal 共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\ncheck-self-heal 全部通过');
})();
