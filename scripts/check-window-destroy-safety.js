// 行为回归自检：WAswitch P0 现网崩溃 3 个叠加根因
// 1) confirmDialogOpen 残留归零 + activeConfirm / 销毁态窗口运行时行为
// 2) 销毁态窗口（isDestroyed() === true 且所有方法抛 TypeError: Object has been destroyed）全链路零抛错
// 3) src/log.js uncaughtException 防重入锁（onFatal 仅触发 1 次、全部错误完整写盘）
// 4) 全仓 src/ 窗口方法静态守卫扫描 + 主窗 closed 置空核验
// 运行：node scripts/check-window-destroy-safety.js
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');

// 模拟纯 Node 环境下的 electron 模块（仅作用于本脚本进程）
let fakeUserDataDir = os.tmpdir();
let badgeCalls = [];
const fakeElectron = {
  app: {
    getPath: (name) => (name === 'userData' ? fakeUserDataDir : os.tmpdir()),
    getVersion: () => '1.0.44',
    setBadgeCount: (n) => badgeCalls.push(n),
    setAppUserModelId: () => {},
    focus: () => {},
    isActive: () => true,
    on: () => {},
    removeListener: () => {},
  },
  Tray: class {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
  BrowserWindow: class {},
  WebContentsView: class {},
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 1 }), getAllDisplays: () => [], on: () => {}, removeListener: () => {} },
  shell: { openPath: () => {}, openExternal: () => {} },
  ipcMain: { on: () => {}, handle: () => {}, removeListener: () => {}, removeHandler: () => {} },
  powerMonitor: { getSystemIdleTime: () => 0 },
};
const origLoad = Module._load;
Module._load = function patchedLoad(req, ...rest) {
  return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest);
};

// 严格模拟 Electron 已销毁的 BaseWindow / BrowserWindow：
// isDestroyed() 返回 true，调用任何窗口方法或访问 contentView 立即抛出 TypeError('Object has been destroyed')
function makeDestroyedWindow() {
  const boom = () => { throw new TypeError('Object has been destroyed'); };
  const w = {
    isDestroyed: () => true,
    isVisible: boom,
    isMinimized: boom,
    isFocused: boom,
    setTitle: boom,
    setOverlayIcon: boom,
    getBounds: boom,
    getContentBounds: boom,
    show: boom,
    showInactive: boom,
    focus: boom,
    restore: boom,
    hide: boom,
    blur: boom,
    setBounds: boom,
    setContentBounds: boom,
    setSkipTaskbar: boom,
    setFullScreen: boom,
    isFullScreen: boom,
    isMaximized: boom,
    maximize: boom,
    unmaximize: boom,
    minimize: boom,
    close: boom,
    destroy: boom,
  };
  Object.defineProperty(w, 'contentView', { get: boom, enumerable: true });
  return w;
}

function makeAliveWindow({ visible = true, minimized = false, focused = true, width = 1280, height = 800 } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    setTitle: (t) => calls.push(['setTitle', t]),
    setOverlayIcon: (img, desc) => calls.push(['setOverlayIcon', !!img, desc]),
    getBounds: () => ({ x: 0, y: 0, width, height }),
    getContentBounds: () => ({ x: 0, y: 0, width, height }),
    show: () => calls.push(['show']),
    focus: () => calls.push(['focus']),
    restore: () => calls.push(['restore']),
    hide: () => calls.push(['hide']),
    contentView: { addChildView: () => calls.push(['addChildView']), removeChildView: () => calls.push(['removeChildView']) },
  };
}

function listJsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJsFiles(full));
    else if (/\.(c|m)?js$/.test(ent.name)) out.push(full);
  }
  return out.sort();
}

function extractMainHelpers(mainSrc) {
  const lines = [];
  for (const line of mainSrc.split('\n')) {
    if (/^\s*const\s+(winAlive|winShown)\s*=/.test(line)) lines.push(line);
  }
  return lines.join('\n');
}

function extractFunctionBlock(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `源码中未找到：${signature}`);
  const open = src.indexOf('{', start);
  assert.ok(open >= 0, `未找到函数体起始：${signature}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i += 1; } continue; }
    if (inSingle) { if (ch === '\\') { i += 1; continue; } if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === '\\') { i += 1; continue; } if (ch === '"') inDouble = false; continue; }
    if (inTemplate) { if (ch === '\\') { i += 1; continue; } if (ch === '`') inTemplate = false; continue; }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`未找到函数闭合括号：${signature}`);
}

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

(async () => {
  const mainSrc = fs.readFileSync(path.join(SRC_DIR, 'main.js'), 'utf8');
  const mainHelpers = extractMainHelpers(mainSrc);

  // =========================================================================
  // 维度 1：confirmDialogOpen 归零 + activeConfirm / 销毁态运行时测试
  // =========================================================================
  await test('1a. 全仓 src/ 零 confirmDialogOpen 残留', () => {
    const hits = [];
    for (const file of listJsFiles(SRC_DIR)) {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('confirmDialogOpen')) hits.push(path.relative(ROOT, file));
    }
    assert.deepStrictEqual(hits, [], `仍存在已删除变量 confirmDialogOpen：${hits.join(', ')}`);
  });

  await test('1b. updateWorkReason / updateBusyReason / updateIdleReason / updateAwayReason 运行时行为（activeConfirm 真/假 + 销毁态窗口零抛错）', () => {
    const workFn = extractFunctionBlock(mainSrc, 'function updateWorkReason()');
    const idleFn = extractFunctionBlock(mainSrc, 'function updateIdleReason()');
    const awayFn = extractFunctionBlock(mainSrc, 'function updateAwayReason()');
    const busyFn = extractFunctionBlock(mainSrc, 'function updateBusyReason()');

    let idleTime = 600;
    const state = {
      win: makeDestroyedWindow(),
      clearingCache: false,
      activeConfirm: null,
      page: 'account',
      lastTypedAt: 0,
      TYPING_MS: 30_000,
      QUIET_MS: 10 * 60 * 1000,
      AWAY_S: 5 * 60,
      pendingLoad: new Set(),
      bootQueued: new Set(),
      views: new Map(),
      accounts: [],
      isLite: () => false,
      loginStates: new Map(),
      webLoadedAt: new Map(),
      rebuilding: new Set(),
      liteHost: { busy: () => false },
      liteStates: new Map(),
      notifier: { total: () => 0, lastNewAt: 0 },
      powerMonitor: { getSystemIdleTime: () => idleTime },
      aiDoing: '',
      aiBusy: () => false,
      Date,
      Boolean,
    };

    const code = `${mainHelpers}\n${workFn}\n${idleFn}\n${awayFn}\n${busyFn}\n({ updateWorkReason, updateIdleReason, updateAwayReason, updateBusyReason })`;
    const ctx = vm.createContext(state);
    const fns = vm.runInContext(code, ctx);

    // 1) activeConfirm = null 时不抛 ReferenceError
    assert.strictEqual(fns.updateWorkReason(), null, 'activeConfirm=null 且空闲时 updateWorkReason 应返回 null');
    assert.strictEqual(fns.updateBusyReason(), null, 'activeConfirm=null 且窗口销毁时 updateBusyReason 应返回 null');

    // 2) activeConfirm 为真时返回「正在操作」
    state.activeConfirm = { abort: new AbortController(), accountIds: null };
    assert.strictEqual(fns.updateWorkReason(), '正在操作', 'activeConfirm 为真时 updateWorkReason 应返回「正在操作」');
    assert.strictEqual(fns.updateBusyReason(), '正在操作', 'activeConfirm 为真时 updateBusyReason 应返回「正在操作」');

    // 3) activeConfirm 复位后，销毁态窗口下 updateIdleReason / updateAwayReason / updateBusyReason 全部零抛错
    state.activeConfirm = null;
    state.win = makeDestroyedWindow();
    assert.strictEqual(fns.updateIdleReason(), '窗口开着', '窗口已销毁时 updateIdleReason 应安全阻断且不抛错');
    assert.strictEqual(fns.updateAwayReason(), '窗口还没建好', '窗口已销毁时 updateAwayReason 应安全阻断且不抛错');
    assert.strictEqual(fns.updateBusyReason(), null, '窗口已销毁时 updateBusyReason 应返回 null 且不抛错');

    // 4) 存活隐藏窗口（缩在托盘）下各函数返回 null（允许更新/搬家）
    state.win = makeAliveWindow({ visible: false, minimized: false });
    assert.strictEqual(fns.updateIdleReason(), null, '托盘隐藏且空闲时 updateIdleReason 应返回 null');
    assert.strictEqual(fns.updateAwayReason(), null, '托盘隐藏且空闲时 updateAwayReason 应返回 null');
    assert.strictEqual(fns.updateBusyReason(), null, '托盘隐藏且空闲时 updateBusyReason 应返回 null');

    // 5) 存活可见窗口下语义不变
    state.win = makeAliveWindow({ visible: true, minimized: false });
    idleTime = 10;
    state.lastTypedAt = Date.now();
    assert.strictEqual(fns.updateIdleReason(), '窗口开着', '窗口可见时 updateIdleReason 返回窗口开着');
    assert.strictEqual(fns.updateAwayReason(), '有人在用电脑', '窗口可见且未闲置时 updateAwayReason 返回有人在用电脑');
    assert.strictEqual(fns.updateBusyReason(), '正在打字', '窗口可见且刚打字时 updateBusyReason 返回正在打字');
  });

  // =========================================================================
  // 维度 2：销毁态窗口对象全链路运行时测试
  // =========================================================================
  await test('2a. Notifier.refresh / looking / showWindow 在窗口已销毁时零抛错（win32 与 darwin 双平台）', () => {
    const { Notifier } = require('../src/notify');
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const destroyed = makeDestroyedWindow();
    const trayOps = [];
    const fakeTray = {
      setImage: () => trayOps.push('setImage'),
      setTitle: (t) => trayOps.push(['setTitle', t]),
      setToolTip: () => trayOps.push('setToolTip'),
      setContextMenu: () => trayOps.push('setContextMenu'),
    };
    const makeNotifier = () => {
      const n = new Notifier({
        getAccounts: () => [{ id: 'a1', name: 'Emma Schneider', emoji: '' }],
        getWindow: () => destroyed,
        activate: () => {},
        quit: () => {},
        popup: null,
      });
      n.tray = fakeTray;
      n.unread.set('a1', 3);
      return n;
    };

    try {
      // win32 路径：命中 win.setOverlayIcon 与 win.setTitle
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const nWin = makeNotifier();
      assert.doesNotThrow(() => nWin.refresh(), 'win32 下销毁窗口调用 Notifier.refresh() 绝不能抛错');
      assert.strictEqual(nWin.looking(true), false, '窗口已销毁时 Notifier.looking() 应返回 false');
      assert.doesNotThrow(() => nWin.showWindow(), '窗口已销毁时 Notifier.showWindow() 绝不能抛错');

      // darwin 路径：命中 Dock badge + win.setTitle + refocusWhenActive
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      badgeCalls = [];
      const nMac = makeNotifier();
      assert.doesNotThrow(() => nMac.refresh(), 'darwin 下销毁窗口调用 Notifier.refresh() 绝不能抛错');
      assert.deepStrictEqual(badgeCalls, [3], 'darwin 下销毁窗口时 Dock 未读数仍应正常刷新');
      assert.strictEqual(nMac.looking(true), false, 'darwin 下销毁窗口 Notifier.looking() 应返回 false');
      assert.doesNotThrow(() => nMac.showWindow(), 'darwin 下销毁窗口 Notifier.showWindow() 绝不能抛错');
      assert.doesNotThrow(() => nMac.refocusWhenActive(destroyed), 'darwin 下销毁窗口 refocusWhenActive 绝不能抛错');
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
    }
  });

  await test('2b. peer-clock tick() 在窗口已销毁时安全早退且零抛错', async () => {
    const waPage = require('../src/wa-page');
    const { setupPeerClock } = require('../src/peer-clock');
    const origReadChatPeer = waPage.readChatPeer;
    let readCalls = 0;
    waPage.readChatPeer = async () => { readCalls += 1; return { chat: '4915112345678@c.us', title: 'Emma Schneider' }; };
    let pc = null;
    try {
      pc = setupPeerClock({
        page: 'account',
        locked: false,
        activeId: 'a1',
        win: makeDestroyedWindow(),
        shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
        findAcc: () => ({ id: 'a1', mode: 'web' }),
        isLite: () => false,
        views: new Map([['a1', { webContents: { isDestroyed: () => false } }]]),
        problems: new Map(),
        liteChat: () => ({}),
        parkedCustomer: () => false,
      });
      await pc.tick();
      assert.strictEqual(readCalls, 0, '窗口已销毁时 peer-clock tick() 应直接早退不读页面');
    } finally {
      if (pc) pc.stop();
      waPage.readChatPeer = origReadChatPeer;
    }
  });

  await test('2c. translate-ipc floatCanRead() 在窗口已销毁时安全返回 null 且零抛错', async () => {
    const { setupTranslateIpc } = require('../src/translate-ipc');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-win-destroy-tr-'));
    fakeUserDataDir = tmpDir;
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    const scheduled = [];
    global.setTimeout = (fn, ms, ...args) => {
      const h = { fn, ms, args, cleared: false, unref() { return this; } };
      scheduled.push(h);
      return h;
    };
    global.clearTimeout = (h) => { if (h) h.cleared = true; };

    try {
      const ctx = {
        page: 'account',
        locked: false,
        activeId: 'a1',
        win: makeDestroyedWindow(),
        shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
        translator: {
          load: () => ({ trPlace: 'inline', accountAuto: { a1: true }, dailyCap: 100, accountLang: {} }),
          publicConfig: () => ({ primaryId: 'p1', providers: [{ id: 'p1', name: 'Cloud', model: 'auto' }] }),
          setFloat: () => {},
          chatLang: () => null,
        },
        aiReplyReady: () => false,
        aiReplyOver: () => false,
        aiReplyQuota: () => null,
        crmReady: () => false,
        modeStore: { list: () => [] },
        customerStore: { list: () => [] },
        findAcc: (id) => (id === 'a1' ? { id: 'a1', mode: 'web', name: 'Sales DE' } : null),
        isLite: () => false,
        isParked: () => false,
        parkedCustomer: () => false,
        panelShown: () => true,
        views: new Map([['a1', { webContents: { isDestroyed: () => false, isLoading: () => false } }]]),
        problems: new Map(),
        liteChat: () => ({ status: '' }),
        handleShell: () => {},
        onShell: () => {},
        insertText: async () => false,
      };
      const trIpc = setupTranslateIpc(ctx);
      trIpc.setupFloatCore();
      trIpc.layoutFloat();
      const tickTask = scheduled.find((t) => !t.cleared && typeof t.fn === 'function');
      assert.ok(tickTask, 'layoutFloat 应调度 floatTick');
      await tickTask.fn();
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('2d. main.js crmLookingId / userIsReading / idleSeconds / layout / userBusy / aiAsk / viewVisible / winWidth 在销毁态窗口下全链路零抛错', () => {
    const crmLine = mainSrc.split('\n').find((l) => l.startsWith('const crmLookingId ='));
    const viewVisLine = mainSrc.split('\n').find((l) => l.startsWith('const viewVisible ='));
    const winWidthLine = mainSrc.split('\n').find((l) => l.startsWith('function winWidth()'));
    assert.ok(crmLine && viewVisLine && winWidthLine, '应找到 crmLookingId / viewVisible / winWidth');

    const userReadingFn = extractFunctionBlock(mainSrc, 'function userIsReading(id, jid)');
    const idleSecFn = extractFunctionBlock(mainSrc, 'function idleSeconds()');
    const layoutFn = extractFunctionBlock(mainSrc, 'function layout()');
    const userBusyFn = extractFunctionBlock(mainSrc, 'function userBusy()');
    const aiAskFn = extractFunctionBlock(mainSrc, 'function aiAsk(req)');

    const destroyed = makeDestroyedWindow();
    let aiRan = 0;
    const ctx = vm.createContext({
      win: destroyed,
      page: 'account',
      locked: false,
      activeId: 'a1',
      liteOpen: new Map([['a1', '4915112345678@c.us']]),
      problems: new Map(),
      views: new Map(),
      shellView: { setBounds: () => { throw new Error('销毁态不应调用 shellView.setBounds'); } },
      powerMonitor: { getSystemIdleTime: () => 5 },
      appReadyAt: Date.now() - 60_000,
      unfocusedSince: 0,
      lastTypedAt: Date.now(),
      TYPING_MS: 30_000,
      viewShown: () => true,
      findAcc: () => ({ id: 'a1' }),
      setAiRequest: () => {},
      runAiRequest: () => { aiRan += 1; },
      Date,
      Math,
      Infinity,
      Boolean,
    });

    const fns = vm.runInContext(
      `${mainHelpers}\n${winWidthLine}\n${crmLine}\n${viewVisLine}\n${userReadingFn}\n${idleSecFn}\n${layoutFn}\n${userBusyFn}\n${aiAskFn}\n({ winWidth, crmLookingId, viewVisible, userIsReading, idleSeconds, layout, userBusy, aiAsk })`,
      ctx,
    );

    assert.strictEqual(fns.winWidth(), Infinity, '销毁态 winWidth() 应返回 Infinity');
    assert.strictEqual(fns.crmLookingId(), null, '销毁态 crmLookingId() 应返回 null');
    assert.strictEqual(fns.viewVisible('a1'), false, '销毁态 viewVisible() 应返回 false');
    assert.strictEqual(fns.userIsReading('a1', '4915112345678@c.us'), false, '销毁态 userIsReading() 应返回 false');
    assert.ok(Number.isFinite(fns.idleSeconds()), '销毁态 idleSeconds() 应安全返回数字');
    assert.doesNotThrow(() => fns.layout(), '销毁态 layout() 应直接早退不抛错');
    assert.strictEqual(fns.userBusy(), false, '销毁态 userBusy() 应返回 false');
    assert.strictEqual(fns.aiAsk({ kind: 'add', name: 'Emma' }), 'done', '销毁态 aiAsk(add) 应零抛错返回 done');
    assert.strictEqual(aiRan, 1);
  });

  await test('2e. main.js 建窗处监听 closed 事件并置空 win', () => {
    const createIdx = mainSrc.indexOf('win = new BaseWindow(');
    assert.ok(createIdx > 0, 'main.js 应包含 win = new BaseWindow(');
    const afterCreate = mainSrc.slice(createIdx, createIdx + 1500);
    assert.match(
      afterCreate,
      /\.on\(\s*['"]closed['"]\s*,\s*\(\)\s*=>\s*\{[^}]*\bwin\s*=\s*null\b/,
      'main.js 创建主窗口后必须监听 closed 事件将 win 置空',
    );
  });

  // =========================================================================
  // 维度 3：src/log.js uncaughtException 防重入实测
  // =========================================================================
  await test('3. log.init(onFatal) 连续/嵌套 3 次 uncaughtException：onFatal 严格仅调 1 次且 3 条异常全部落盘', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-log-reentry-'));
    fakeUserDataDir = tmpDir;
    const beforeListeners = process.listeners('uncaughtException').slice();
    const origError = console.error;
    const origLog = console.log;
    const origInfo = console.info;
    const origWarn = console.warn;

    // 静默测试期间控制台刷屏，同时保留 log.init 包装写入文件
    console.error = () => {};
    console.log = () => {};
    console.info = () => {};
    console.warn = () => {};

    const logModPath = require.resolve('../src/log');
    delete require.cache[logModPath];
    const logMod = require('../src/log');

    const fatalSeen = [];
    try {
      logMod.init((err) => {
        fatalSeen.push(err && err.message ? err.message : String(err));
        // 模拟 macOS dialog.showMessageBoxSync 嵌套事件循环期间同步再次触发 uncaughtException
        if (fatalSeen.length === 1) {
          process.emit('uncaughtException', new Error('nested-reentry-boom-2'));
        }
      });

      const added = process.listeners('uncaughtException').filter((fn) => !beforeListeners.includes(fn));
      assert.ok(added.length >= 1, 'log.init 应注册 uncaughtException 监听');
      const handler = added[added.length - 1];

      // 连续触发 3 次（第 2 次在 onFatal 内同步重入，第 3 次在其后触发）
      handler(new Error('first-crash-boom-1'));
      handler(new Error('third-after-boom-3'));

      assert.strictEqual(fatalSeen.length, 1, `onFatal 只能调用 1 次，实际调用了 ${fatalSeen.length} 次：${JSON.stringify(fatalSeen)}`);
      assert.strictEqual(fatalSeen[0], 'first-crash-boom-1', 'onFatal 应收到首次异常');

      const logFiles = fs.readdirSync(logMod.logDir()).filter((f) => /^waswitch-\d{4}-\d{2}-\d{2}\.log$/.test(f));
      assert.ok(logFiles.length >= 1, '应生成当日日志文件');
      const content = fs.readFileSync(path.join(logMod.logDir(), logFiles[0]), 'utf8');
      assert.ok(content.includes('first-crash-boom-1'), '日志文件必须包含第 1 条异常');
      assert.ok(content.includes('nested-reentry-boom-2'), '日志文件必须包含嵌套重入的第 2 条异常');
      assert.ok(content.includes('third-after-boom-3'), '日志文件必须包含第 3 条异常');
    } finally {
      for (const fn of process.listeners('uncaughtException')) {
        if (!beforeListeners.includes(fn)) process.removeListener('uncaughtException', fn);
      }
      console.error = origError;
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 维度 4：全仓 src/ 静态守卫扫描
  // =========================================================================
  await test('4. 全仓 src/ 窗口方法调用全部受 isDestroyed() 或等价安全封装保护', () => {
    const WIN_METHOD_RE = /\b(?:win|ctx\.win|this\.win)\.(isVisible|isMinimized|isFocused|setTitle|setOverlayIcon|getBounds|getContentBounds|show|focus|restore|hide|blur|setBounds|contentView)\b|dialog\.(?:showMessageBox|showSaveDialog|showOpenDialog)\(\s*win\b|\.popup\(\s*\{\s*window:\s*win\b/;
    const GUARD_RE = /(?:\b(?:win|w|host|main)\b|this\.win|ctx\.win)\.isDestroyed\s*\(|\b(?:winAlive|winShown|wcAlive)\s*\(|dead\s*\(\)|const\s+alive\s*=\s*winAlive|\balive\b\s*(?:\)|&&|\?)/;

    // 仅白名单：在 new BaseWindow / new BrowserWindow 同一同步启动块内、无 await 隔断时的初始化调用
    const SYNC_BOOT_WHITELIST = [
      { file: 'src/main.js', match: 'win.contentView.addChildView(shellView);' },
      { file: 'src/main.js', match: 'if (showAtBoot({ hiddenStart: shouldStartHidden(), page })) win.show();' },
    ];

    const violations = [];
    for (const full of listJsFiles(SRC_DIR)) {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
        if (!WIN_METHOD_RE.test(line)) continue;
        // 排除辅助函数定义本身（winAlive / winShown 定义处）
        if (/^\s*const\s+(winAlive|winShown)\s*=/.test(line)) continue;
        if (SYNC_BOOT_WHITELIST.some((w) => w.file === rel && trimmed.includes(w.match))) continue;

        // 向上查找同一函数内前 20 行（遇新函数边界即停）是否存在存活守卫
        let guarded = GUARD_RE.test(line);
        if (!guarded) {
          for (let j = i - 1; j >= Math.max(0, i - 20); j -= 1) {
            const prev = lines[j];
            if (GUARD_RE.test(prev)) { guarded = true; break; }
            if (/^\s*(?:async\s+)?function\s+\w+\s*\(|^\s*(?:async\s+)?\w+\s*\([^)]*\)\s*\{|^\s*const\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/.test(prev)) {
              if (GUARD_RE.test(prev)) guarded = true;
              break;
            }
          }
        }
        if (!guarded) violations.push(`${rel}:${i + 1}: ${trimmed}`);
      }
    }

    assert.deepStrictEqual(
      violations,
      [],
      `发现未受 isDestroyed()/winAlive()/winShown() 保护的窗口方法调用：\n  ${violations.join('\n  ')}`,
    );
  });

  if (failures) {
    console.error(`\ncheck-window-destroy-safety 共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\ncheck-window-destroy-safety 全部通过');
})();
