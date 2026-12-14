// 自检：WAswitch #46 开机与解锁非阻塞错峰启动队列、CacheTrimmer 后置清点与冷启动 3 段耗时打点。
// 纯 Node 运行（不启 Electron 窗口），覆盖：
//   1. 非阻塞启动与 activeId 最先加载；
//   2. 单号完成信号（did-finish-load 且 loginState !== 'unknown'）提前放行；
//   3. 单号 15 秒超时兜底与 did-fail-load 提前放行；
//   4. --hidden 缩托盘启动拉长号间错峰间隔；
//   5. 中途锁屏、停号、删号、代数重入（bootQueueGen）中断安全、不误清 bootQueued 且零监听器与定时器泄漏；
//   6. CacheTrimmer.runAfter 队列完成触发、3 分钟兜底单次触发、stop() 清理定时器及原常量与 schedule() 契约不变；
//   7. 冷启动 3 段耗时纯数字日志打点（零 PII、零中点）。
// 运行：node scripts/check-boot-queue.js
const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const {
  CacheTrimmer,
  CACHE_TRIM_DELAY_MS,
  CACHE_TRIM_FALLBACK_MS,
} = require('../src/cache-trim');

const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');

let failures = 0;
let finished = false;
process.on('beforeExit', () => {
  if (!finished) {
    console.error('\n失败：测试存在未结束的异步挂起，未完整跑完全部用例');
    process.exit(1);
  }
});
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

const flush = async (n = 25) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function makeFakeClock(startMs = 100_000) {
  let now = startMs;
  let seq = 1;
  const tasks = new Map();
  const created = [];
  const setTimeoutFn = (fn, ms = 0) => {
    const id = seq++;
    const delay = Math.max(0, Number(ms) || 0);
    const entry = {
      id,
      fn,
      delay,
      dueAt: now + delay,
      unrefCalled: false,
      cleared: false,
      unref() { this.unrefCalled = true; return this; },
    };
    tasks.set(id, entry);
    created.push(entry);
    return entry;
  };
  const clearTimeoutFn = (handle) => {
    if (!handle || !handle.id) return;
    const entry = tasks.get(handle.id);
    if (entry) {
      entry.cleared = true;
      tasks.delete(handle.id);
    }
  };
  const advance = async (deltaMs) => {
    const target = now + deltaMs;
    while (true) {
      let next = null;
      for (const entry of tasks.values()) {
        if (entry.dueAt <= target && (!next || entry.dueAt < next.dueAt || (entry.dueAt === next.dueAt && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      now = next.dueAt;
      tasks.delete(next.id);
      next.fn();
      await flush();
    }
    now = target;
    await flush();
  };
  return {
    now: () => now,
    tasks,
    created,
    setTimeoutFn,
    clearTimeoutFn,
    advance,
  };
}

function makeFakeWebContents(opts = {}) {
  const ee = new EventEmitter();
  let loading = opts.initialLoading !== undefined ? opts.initialLoading : true;
  let destroyed = false;
  let url = opts.url || 'about:blank';
  ee.isLoading = () => loading;
  ee.isDestroyed = () => destroyed;
  ee.getURL = () => url;
  ee.finishLoad = (nextUrl = 'https://web.whatsapp.com/') => {
    loading = false;
    url = nextUrl;
    ee.emit('did-finish-load');
  };
  ee.failLoad = (code = -130, desc = 'ERR_PROXY_CONNECTION_FAILED', isMainFrame = true) => {
    loading = false;
    ee.emit('did-fail-load', {}, code, desc, url, isMainFrame);
  };
  ee.destroy = () => {
    destroyed = true;
    ee.emit('destroyed');
  };
  ee.totalListeners = () => ee.eventNames().reduce((sum, ev) => sum + ee.listenerCount(ev), 0);
  return ee;
}

function loadBootQueueBlock(bindings = {}) {
  const bootStart = mainSrc.indexOf('const bootQueued = new Set();');
  const bootEnd = mainSrc.indexOf('\nfunction accountStatus(id)', bootStart);
  assert.ok(bootStart >= 0 && bootEnd > bootStart, '未找到 bootQueued / runBootQueue 区段');
  const block = mainSrc.slice(bootStart, bootEnd).replace('const bootQueued = new Set();', '');
  const ctx = vm.createContext({
    Set,
    Map,
    Array,
    Date,
    Math,
    String,
    Number,
    Boolean,
    Promise,
    console,
    ...bindings,
  });
  vm.runInContext(
    `${block}\nthis.__exports = {
      runBootQueue,
      dropBootQueued,
      cancelBootByGen: typeof cancelBootByGen === 'function' ? cancelBootByGen : null,
      BOOT_ACCOUNT_TIMEOUT_MS: typeof BOOT_ACCOUNT_TIMEOUT_MS === 'number' ? BOOT_ACCOUNT_TIMEOUT_MS : null,
      BOOT_GAP_MS: typeof BOOT_GAP_MS === 'number' ? BOOT_GAP_MS : null,
      BOOT_HIDDEN_GAP_MS: typeof BOOT_HIDDEN_GAP_MS === 'number' ? BOOT_HIDDEN_GAP_MS : null,
    };`,
    ctx,
  );
  return ctx.__exports;
}

function extractFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `src/main.js 找不到函数：${signature}`);
  const parenStart = src.indexOf('(', start);
  let pDepth = 0;
  let pos = parenStart;
  for (; pos < src.length; pos += 1) {
    if (src[pos] === '(') pDepth += 1;
    else if (src[pos] === ')') {
      pDepth -= 1;
      if (pDepth === 0) break;
    }
  }
  const braceStart = src.indexOf('{', pos + 1);
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数花括号未闭合：${signature}`);
}

function makeTempDir(prefix = 'waswitch-boot-queue-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedFile(filePath, sizeBytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 'a'));
}

(async () => {
  await test('① 非阻塞启动队列与 activeId 最先加载：memoryManager.start 与 setInterval(checkLogins) 不被阻塞', async () => {
    const readyIdx = mainSrc.indexOf('app.whenReady()');
    const readyBody = mainSrc.slice(readyIdx, mainSrc.indexOf('// ---------- 本地界面发来的操作 ----------', readyIdx));
    assert.ok(!readyBody.includes('await runBootQueue('), 'whenReady 中不得 await runBootQueue 阻塞后续后台守卫');
    assert.ok(readyBody.includes('const bootPromise = runBootQueue('), 'whenReady 必须异步启动 runBootQueue 并拿到 bootPromise');
    assert.ok(readyBody.includes("const hiddenStart = process.argv.includes('--hidden') || !win.isVisible()"), 'whenReady 应判断缩托盘启动态且不重复消费 shouldStartHidden()');

    const bootIdx = readyBody.indexOf('const bootPromise = runBootQueue(');
    const memIdx = readyBody.indexOf('memoryManager.start()');
    const loginTimerIdx = readyBody.indexOf('setInterval(checkLogins, LOGIN_CHECK_MS)');
    assert.ok(bootIdx > 0 && memIdx > bootIdx && loginTimerIdx > bootIdx, 'memoryManager.start 与 setInterval(checkLogins) 应在非阻塞启动队列之后立即注册');

    const lockSrc = extractFn(mainSrc, 'async function checkLoginLock()');
    assert.ok(!lockSrc.includes('await runBootQueue('), 'checkLoginLock 解锁启动也不得阻塞 await runBootQueue');
    assert.ok(lockSrc.includes('runBootQueue('), 'checkLoginLock 解锁时必须调起 runBootQueue');

    // 行为验证：首号仍在加载中时，同步后续任务（模拟 memoryManager.start / setInterval(checkLogins)）已立刻执行，且 activeId 最先启动
    const clock = makeFakeClock();
    const acc1 = { id: '1', name: 'EU-1', mode: 'web' };
    const acc2 = { id: '2', name: 'EU-2', mode: 'web' };
    const acc3 = { id: '3', name: 'EU-3', mode: 'web' };
    const activeId = '2';
    const order = [acc1, acc2, acc3].sort((a, b) => (b.id === activeId) - (a.id === activeId));
    const views = new Map();
    const bootQueued = new Set();
    const loginStates = new Map();
    const problems = new Map();
    const events = [];

    const wcs = new Map([
      ['1', makeFakeWebContents()],
      ['2', makeFakeWebContents()],
      ['3', makeFakeWebContents()],
    ]);

    const mod = loadBootQueueBlock({
      bootQueued,
      views,
      loginStates,
      liteStates: new Map(),
      problems,
      isLite: () => false,
      isParked: () => false,
      findAcc: (id) => order.find((a) => a.id === id) || null,
      refresh: () => {},
      startAccount: async (acc, delay) => {
        events.push(`start:${acc.id}:${delay}`);
        views.set(acc.id, { webContents: wcs.get(acc.id) });
      },
    });

    const p = mod.runBootQueue(order, {
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      now: clock.now,
    });
    // 模拟 whenReady 紧接着调起的后台守卫
    events.push('memoryManager.start');
    events.push('setInterval(checkLogins)');
    await flush();

    assert.strictEqual(events[0], 'start:2:0', 'activeId (2) 必须最先以 0 延迟开始加载');
    assert.strictEqual(events[1], 'memoryManager.start', 'memoryManager.start 必须在首号完成前立即执行');
    assert.strictEqual(events[2], 'setInterval(checkLogins)', 'setInterval(checkLogins) 必须在首号完成前立即执行');
    assert.strictEqual(views.has('2'), true);
    assert.strictEqual(views.has('1'), false, '首号尚未就绪时不应抢先启动次号');

    // 收尾让队列自然结束
    for (const id of ['2', '1', '3']) {
      loginStates.set(id, 'logged_in');
      wcs.get(id).finishLoad();
      await flush();
      await clock.advance(mod.BOOT_GAP_MS);
    }
    await p;
    assert.strictEqual(clock.tasks.size, 0, '结束后不应有残留定时器');
  });

  await test('② 单号完成信号：仅当 did-finish-load 且 loginState !== unknown 时提前放行（远早于 15s）', async () => {
    const clock = makeFakeClock();
    const accA = { id: 'a', name: 'DE', mode: 'web' };
    const accB = { id: 'b', name: 'FR', mode: 'web' };
    const views = new Map();
    const bootQueued = new Set();
    const loginStates = new Map();
    const problems = new Map();
    const started = [];
    const wcA = makeFakeWebContents();
    const wcB = makeFakeWebContents();
    let probeCalls = 0;

    const mod = loadBootQueueBlock({
      bootQueued,
      views,
      loginStates,
      liteStates: new Map(),
      problems,
      isLite: () => false,
      isParked: () => false,
      findAcc: (id) => [accA, accB].find((a) => a.id === id) || null,
      refresh: () => {},
      startAccount: async (acc) => {
        started.push({ id: acc.id, at: clock.now() });
        views.set(acc.id, { webContents: acc.id === 'a' ? wcA : wcB });
      },
    });

    assert.strictEqual(mod.BOOT_ACCOUNT_TIMEOUT_MS, 15 * 1000, '单号超时上限必须为 15000ms');

    const p = mod.runBootQueue([accA, accB], {
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      now: clock.now,
      probeLogin: async (acc) => {
        probeCalls += 1;
        // 第一次探查仍在渲染返回 unknown；第二次探查认出 logged_in
        if (acc.id === 'a' && probeCalls >= 2) {
          loginStates.set('a', 'logged_in');
          return true;
        }
        return false;
      },
    });
    await flush();
    assert.deepStrictEqual(started.map((x) => x.id), ['a']);

    // 情形 1：只有 loginState 已知但尚未 did-finish-load（对 B 稍后验证；对 A 先验证只有 did-finish-load 但 unknown 不放行）
    await clock.advance(1000);
    wcA.finishLoad();
    await flush();
    // 第一次 probe 返回 unknown，必须继续等而不是立即放行
    assert.strictEqual(probeCalls, 1);
    assert.strictEqual(started.length, 1, 'did-finish-load 后 loginState 仍为 unknown 时不得提前放行');

    // 推进一个 poll 周期（500ms），第二次 probe 把 A 标为 logged_in，应立即结束等待并在 gap 后启动 B
    await clock.advance(500);
    assert.strictEqual(probeCalls, 2);
    assert.strictEqual(wcA.totalListeners(), 0, 'A 就绪放行后必须立即清理全部监听器');
    assert.strictEqual(started.length, 1, '号间错峰间隔未到时不启动 B');

    await clock.advance(mod.BOOT_GAP_MS);
    assert.deepStrictEqual(started.map((x) => x.id), ['a', 'b']);
    assert.ok(started[1].at - started[0].at < 5000, `A 应在远早于 15s 时提前放行 B（实际耗时 ${started[1].at - started[0].at}ms）`);

    // 情形 2：对 B 先设 loginStates='needs_qr' 但未触发 did-finish-load，不得放行
    loginStates.set('b', 'needs_qr');
    await clock.advance(2000);
    assert.strictEqual(wcB.totalListeners() > 0, true, '尚未 did-finish-load 时即使 loginState 非 unknown 也必须等待');
    wcB.finishLoad();
    await flush();
    await p;
    assert.strictEqual(wcB.totalListeners(), 0, 'B 完成后监听器必须归零');
    assert.strictEqual(clock.tasks.size, 0, '队列完成后定时器必须归零');
  });

  await test('③ 单号 15 秒超时兜底（托盘不首绘/卡死）与 did-fail-load（坏代理）不阻塞后续账号', async () => {
    const clock = makeFakeClock();
    const accStuck = { id: 'stuck', name: 'Stuck', mode: 'web' };
    const accBadProxy = { id: 'bad', name: 'BadProxy', mode: 'web' };
    const accGood = { id: 'good', name: 'Good', mode: 'web' };
    const order = [accStuck, accBadProxy, accGood];
    const views = new Map();
    const bootQueued = new Set();
    const loginStates = new Map();
    const problems = new Map();
    const started = [];
    const wcs = {
      stuck: makeFakeWebContents(),
      bad: makeFakeWebContents(),
      good: makeFakeWebContents(),
    };

    const mod = loadBootQueueBlock({
      bootQueued,
      views,
      loginStates,
      liteStates: new Map(),
      problems,
      isLite: () => false,
      isParked: () => false,
      findAcc: (id) => order.find((a) => a.id === id) || null,
      refresh: () => {},
      startAccount: async (acc) => {
        started.push({ id: acc.id, at: clock.now() });
        views.set(acc.id, { webContents: wcs[acc.id] });
      },
    });

    const p = mod.runBootQueue(order, {
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      now: clock.now,
    });
    await flush();
    assert.deepStrictEqual(started.map((x) => x.id), ['stuck']);

    // 14999ms 时卡死视图仍在等
    await clock.advance(14_999);
    assert.deepStrictEqual(started.map((x) => x.id), ['stuck'], '未满 15 秒前不应超时放行');

    // 再过 1ms（满 15000ms）自动超时放行，并清理全部监听器
    await clock.advance(1);
    assert.strictEqual(wcs.stuck.totalListeners(), 0, '超时放行后必须 100% 清理卡死视图监听器');
    await clock.advance(mod.BOOT_GAP_MS);
    assert.deepStrictEqual(started.map((x) => x.id), ['stuck', 'bad'], '满 15s 超时后必须继续启动下一个号');

    // bad 遇到坏代理触发主帧 did-fail-load，应立刻提前放行，不干等 15s
    await clock.advance(200);
    // 先发一个 code=-3（被新加载打断）或子帧错误，不得误放行
    wcs.bad.failLoad(-3, 'ERR_ABORTED', true);
    wcs.bad.failLoad(-130, 'ERR_PROXY_CONNECTION_FAILED', false);
    await flush();
    assert.ok(wcs.bad.totalListeners() > 0, 'code=-3 或子帧错误不应提前放行');

    // 主帧真实加载失败，立刻放行
    wcs.bad.failLoad(-130, 'ERR_PROXY_CONNECTION_FAILED', true);
    await flush();
    assert.strictEqual(wcs.bad.totalListeners(), 0, 'did-fail-load 放行后监听器必须归零');
    await clock.advance(mod.BOOT_GAP_MS);
    assert.deepStrictEqual(started.map((x) => x.id), ['stuck', 'bad', 'good']);
    assert.ok(started[2].at - started[1].at < 3000, '坏代理号不应拖满 15s');

    // good 正常就绪
    loginStates.set('good', 'logged_in');
    wcs.good.finishLoad();
    await p;
    assert.strictEqual(wcs.good.totalListeners(), 0);
    assert.strictEqual(clock.tasks.size, 0);
    assert.ok(clock.created.every((t) => t.unrefCalled), '启动队列内所有定时器都必须调用 unref()');
  });

  await test('④ --hidden 缩托盘启动拉长号间错峰间隔，且尾号结束后不额外空等', async () => {
    const runScenario = async (hiddenStart) => {
      const clock = makeFakeClock();
      const acc1 = { id: '1', name: 'US-1', mode: 'web' };
      const acc2 = { id: '2', name: 'US-2', mode: 'web' };
      const views = new Map();
      const bootQueued = new Set();
      const loginStates = new Map([['1', 'logged_in'], ['2', 'logged_in']]);
      const started = [];
      const wcs = { '1': makeFakeWebContents(), '2': makeFakeWebContents() };
      const mod = loadBootQueueBlock({
        bootQueued,
        views,
        loginStates,
        liteStates: new Map(),
        problems: new Map(),
        isLite: () => false,
        isParked: () => false,
        findAcc: (id) => [acc1, acc2].find((a) => a.id === id) || null,
        refresh: () => {},
        startAccount: async (acc) => {
          started.push({ id: acc.id, at: clock.now() });
          views.set(acc.id, { webContents: wcs[acc.id] });
        },
      });
      const p = mod.runBootQueue([acc1, acc2], {
        hiddenStart,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        now: clock.now,
      });
      await flush();
      wcs['1'].finishLoad();
      await flush();
      // 推进普通间隔
      await clock.advance(mod.BOOT_GAP_MS);
      const afterNormalGap = started.length;
      if (hiddenStart) {
        await clock.advance(mod.BOOT_HIDDEN_GAP_MS - mod.BOOT_GAP_MS);
      }
      const afterFullGap = started.length;
      const doneBeforeFinish = clock.now();
      wcs['2'].finishLoad();
      await p;
      return { mod, started, afterNormalGap, afterFullGap, settledAt: clock.now(), doneBeforeFinish, tasksLeft: clock.tasks.size };
    };

    const normal = await runScenario(false);
    const hidden = await runScenario(true);
    assert.ok(hidden.mod.BOOT_HIDDEN_GAP_MS > normal.mod.BOOT_GAP_MS, '缩托盘号间间隔必须大于普通前台间隔');
    assert.strictEqual(normal.afterNormalGap, 2, '普通模式在 BOOT_GAP_MS 后即启动次号');
    assert.strictEqual(hidden.afterNormalGap, 1, '缩托盘模式在普通间隔时不得过早启动次号');
    assert.strictEqual(hidden.afterFullGap, 2, '缩托盘模式在 BOOT_HIDDEN_GAP_MS 后启动次号');
    assert.strictEqual(hidden.started[1].at - hidden.started[0].at, hidden.mod.BOOT_HIDDEN_GAP_MS);
    assert.strictEqual(hidden.settledAt, hidden.doneBeforeFinish, '尾号就绪后应立即结束队列，不再多等一次号间间隔');
    assert.strictEqual(normal.tasksLeft, 0);
    assert.strictEqual(hidden.tasksLeft, 0);
  });

  await test('⑤ 中途停号/删号/锁屏/代数重入（bootQueueGen）中断安全、不误清 bootQueued 且零监听器与定时器泄漏', async () => {
    // 5a: 停号/删号触发 dropBootQueued(id) -> 0ms 取消并清零监听器与定时器
    {
      const clock = makeFakeClock();
      const accA = { id: 'a', name: 'A', mode: 'web' };
      const accB = { id: 'b', name: 'B', mode: 'web' };
      const parked = new Set();
      const views = new Map();
      const bootQueued = new Set();
      const loginStates = new Map();
      const wcA = makeFakeWebContents();
      const wcB = makeFakeWebContents();
      const mod = loadBootQueueBlock({
        bootQueued,
        views,
        loginStates,
        liteStates: new Map(),
        problems: new Map(),
        isLite: () => false,
        isParked: (acc) => parked.has(acc.id),
        findAcc: (id) => [accA, accB].find((a) => a.id === id && !parked.has(a.id)) || null,
        refresh: () => {},
        startAccount: async (acc) => {
          views.set(acc.id, { webContents: acc.id === 'a' ? wcA : wcB });
        },
      });
      const p = mod.runBootQueue([accA, accB], {
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        now: clock.now,
      });
      await flush();
      assert.ok(wcA.totalListeners() > 0, 'A 正在等待加载时应挂载监听器');
      // 模拟停号（parkAccount 调用 dropBootQueued('a')）
      parked.add('a');
      mod.dropBootQueued('a');
      await flush();
      assert.strictEqual(wcA.totalListeners(), 0, '停号中断后 A 的全部监听器必须归零');

      // 推进 gap 后 B 启动并完成
      await clock.advance(mod.BOOT_GAP_MS);
      loginStates.set('b', 'logged_in');
      wcB.finishLoad();
      await p;
      assert.strictEqual(wcB.totalListeners(), 0);
      assert.strictEqual(clock.tasks.size, 0);
      assert.strictEqual(bootQueued.size, 0);
    }

    // 5b: 锁屏中断（checkAbort=true + cancelBootByGen）
    {
      const clock = makeFakeClock();
      const accA = { id: 'a', name: 'A', mode: 'web' };
      const accB = { id: 'b', name: 'B', mode: 'web' };
      const views = new Map();
      const bootQueued = new Set();
      const wcA = makeFakeWebContents();
      let locked = false;
      const started = [];
      const mod = loadBootQueueBlock({
        bootQueued,
        views,
        loginStates: new Map(),
        liteStates: new Map(),
        problems: new Map(),
        isLite: () => false,
        isParked: () => false,
        findAcc: (id) => [accA, accB].find((a) => a.id === id) || null,
        refresh: () => {},
        startAccount: async (acc) => {
          started.push(acc.id);
          views.set(acc.id, { webContents: wcA });
        },
      });
      const p = mod.runBootQueue([accA, accB], {
        checkAbort: () => locked,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        now: clock.now,
      });
      await flush();
      locked = true;
      if (mod.cancelBootByGen) mod.cancelBootByGen();
      await p;
      assert.deepStrictEqual(started, ['a'], '锁屏中断后不得启动后续账号 B');
      assert.strictEqual(wcA.totalListeners(), 0, '锁屏中断后监听器必须归零');
      assert.strictEqual(clock.tasks.size, 0, '锁屏中断后定时器必须归零');
      assert.strictEqual(bootQueued.size, 0, '锁屏中断后 bootQueued 必须清空');
    }

    // 5c: 锁屏闪断代数重入（bootQueueGen）：旧队列取消且绝不误清新一代 bootQueued，且零监听器泄漏
    {
      const clock = makeFakeClock();
      const accA = { id: 'a', name: 'A', mode: 'web' };
      const accB = { id: 'b', name: 'B', mode: 'web' };
      const views = new Map();
      const bootQueued = new Set();
      const loginStates = new Map();
      const wcA1 = makeFakeWebContents();
      const wcA2 = makeFakeWebContents();
      const wcB2 = makeFakeWebContents();
      let call = 0;
      let releaseSlowA1;
      const mod = loadBootQueueBlock({
        bootQueued,
        views,
        loginStates,
        liteStates: new Map(),
        problems: new Map(),
        isLite: () => false,
        isParked: () => false,
        findAcc: (id) => [accA, accB].find((a) => a.id === id) || null,
        refresh: () => {},
        startAccount: (acc) => {
          call += 1;
          if (call === 1) {
            views.set('a', { webContents: wcA1 });
            return Promise.resolve();
          }
          if (call === 2) {
            return new Promise((resolve) => {
              releaseSlowA1 = () => {
                views.set('a', { webContents: wcA2 });
                resolve();
              };
            });
          }
          views.set(acc.id, { webContents: wcB2 });
          return Promise.resolve();
        },
      });

      // 队列 #1 停在等 wcA1 加载
      const q1 = mod.runBootQueue([accA, accB], {
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        now: clock.now,
      });
      await flush();
      assert.ok(wcA1.totalListeners() > 0, '队列 #1 正在监听 wcA1');
      assert.strictEqual(bootQueued.has('b'), true);

      // 模拟锁屏后立刻解锁：清视图并启动队列 #2
      views.clear();
      const q2 = mod.runBootQueue([accA, accB], {
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        now: clock.now,
      });
      await flush();
      await q1;

      assert.strictEqual(wcA1.totalListeners(), 0, '新队列重入后旧队列监听 wcA1 的监听器必须立刻归零');
      assert.strictEqual(bootQueued.has('a'), true, '旧队列 #1 finally 绝不能误清重入新队列 #2 的 a');
      assert.strictEqual(bootQueued.has('b'), true, '旧队列 #1 finally 绝不能误清重入新队列 #2 的 b');

      releaseSlowA1();
      await flush();
      loginStates.set('a', 'logged_in');
      wcA2.finishLoad();
      await flush();
      await clock.advance(mod.BOOT_GAP_MS);
      loginStates.set('b', 'logged_in');
      wcB2.finishLoad();
      await flush();
      await q2;

      assert.strictEqual(wcA2.totalListeners(), 0);
      assert.strictEqual(wcB2.totalListeners(), 0);
      assert.strictEqual(clock.tasks.size, 0);
      assert.strictEqual(bootQueued.size, 0);
    }
  });

  await test('⑥ CacheTrimmer.runAfter 队列完成触发、3 分钟兜底单次触发、stop() 清理且原契约不变', async () => {
    assert.strictEqual(CACHE_TRIM_DELAY_MS, 15 * 1000, '绝不可改动 CACHE_TRIM_DELAY_MS 默认常量');
    assert.strictEqual(CACHE_TRIM_FALLBACK_MS, 180 * 1000, '兜底超时默认必须为 180000ms (3 分钟)');

    const dir = makeTempDir();
    try {
      writeSizedFile(path.join(dir, 'Cache', 'a.bin'), 1200);
      const makeSes = () => {
        let count = 0;
        return {
          get count() { return count; },
          defaultSession: {
            async clearCache() { count += 1; },
            async clearCodeCaches() {},
          },
          fromPartition() { return null; },
        };
      };

      // 6a: promise 完成即触发，并清掉 3 分钟兜底定时器，后续 3 分钟不再重复触发
      {
        const clock = makeFakeClock();
        const ses = makeSes();
        let resolveBoot;
        const bootP = new Promise((r) => { resolveBoot = r; });
        const trimmer = new CacheTrimmer({
          userDataDir: dir,
          session: ses,
          thresholdBytes: 1000,
          timers: { setTimeout: clock.setTimeoutFn, clearTimeout: clock.clearTimeoutFn },
        });
        assert.strictEqual(trimmer.runAfter(bootP), true);
        assert.strictEqual(trimmer.runAfter(bootP), false, '重复 runAfter 返回 false');
        assert.strictEqual(trimmer.schedule(), false, 'runAfter 等待期间 schedule 返回 false');
        assert.strictEqual(clock.tasks.size, 1);
        const [fallbackTask] = [...clock.tasks.values()];
        assert.strictEqual(fallbackTask.delay, 180_000);
        assert.strictEqual(fallbackTask.unrefCalled, true, '兜底定时器必须调用 unref()');

        resolveBoot();
        await flush();
        assert.strictEqual(clock.tasks.size, 0, 'promise 完成后必须清理 3 分钟兜底定时器');
        assert.ok(trimmer.inflight, 'promise 完成后必须立即启动一次缓存清点');
        await trimmer.inflight;
        assert.strictEqual(ses.count, 1, 'promise 完成后立即执行一次缓存清点');

        await clock.advance(300_000);
        if (trimmer.inflight) await trimmer.inflight;
        assert.strictEqual(ses.count, 1, '3 分钟后绝不重复触发');
      }

      // 6b: promise 迟迟不结束，满 3 分钟兜底触发一次；之后 promise 再完成绝不重触发
      {
        const clock = makeFakeClock();
        const ses = makeSes();
        let resolveBoot;
        const bootP = new Promise((r) => { resolveBoot = r; });
        const trimmer = new CacheTrimmer({
          userDataDir: dir,
          session: ses,
          thresholdBytes: 1000,
          timers: { setTimeout: clock.setTimeoutFn, clearTimeout: clock.clearTimeoutFn },
        });
        assert.strictEqual(trimmer.runAfter(bootP), true);
        await clock.advance(179_999);
        assert.strictEqual(ses.count, 0, '未满 3 分钟前不应提前清点');
        await clock.advance(1);
        assert.ok(trimmer.inflight, '满 3 分钟兜底必须触发首次清点');
        await trimmer.inflight;
        assert.strictEqual(ses.count, 1, '满 3 分钟兜底应执行首次清点');
        resolveBoot();
        await flush();
        if (trimmer.inflight) await trimmer.inflight;
        assert.strictEqual(ses.count, 1, '兜底触发后再 resolve 绝不能第二次清点');
      }

      // 6c: stop() 清理兜底定时器，之后 promise 完成也不再执行清点
      {
        const clock = makeFakeClock();
        const ses = makeSes();
        let resolveBoot;
        const bootP = new Promise((r) => { resolveBoot = r; });
        const trimmer = new CacheTrimmer({
          userDataDir: dir,
          session: ses,
          thresholdBytes: 1000,
          timers: { setTimeout: clock.setTimeoutFn, clearTimeout: clock.clearTimeoutFn },
        });
        assert.strictEqual(trimmer.runAfter(bootP), true);
        assert.strictEqual(clock.tasks.size, 1);
        trimmer.stop();
        assert.strictEqual(clock.tasks.size, 0, 'stop() 必须清理兜底定时器');
        resolveBoot();
        await flush();
        assert.strictEqual(trimmer.inflight, null, 'stop() 后 promise resolve 不得启动清点');
        assert.strictEqual(ses.count, 0, 'stop() 后 promise resolve 不得执行清点');
      }

      // 6d: 原 schedule() 15s 契约保持不变，且 promise reject 也能正常触发清点不抛未处理异常
      {
        const clock = makeFakeClock();
        const ses = makeSes();
        const trimmer = new CacheTrimmer({
          userDataDir: dir,
          session: ses,
          thresholdBytes: 1000,
          timers: { setTimeout: clock.setTimeoutFn, clearTimeout: clock.clearTimeoutFn },
        });
        assert.strictEqual(trimmer.schedule(), true);
        await clock.advance(15_000);
        assert.ok(trimmer.inflight, 'schedule() 到 15s 必须触发清点');
        await trimmer.inflight;
        assert.strictEqual(ses.count, 1, '原 schedule() 15s 契约保持不变');

        const clock2 = makeFakeClock();
        const ses2 = makeSes();
        const trimmer2 = new CacheTrimmer({
          userDataDir: dir,
          session: ses2,
          thresholdBytes: 1000,
          timers: { setTimeout: clock2.setTimeoutFn, clearTimeout: clock2.clearTimeoutFn },
        });
        assert.strictEqual(trimmer2.runAfter(Promise.reject(new Error('boot fail'))), true);
        await flush();
        assert.ok(trimmer2.inflight, 'promise reject 时仍应触发清点且无未捕获异常');
        await trimmer2.inflight;
        assert.strictEqual(ses2.count, 1);
        assert.strictEqual(clock2.tasks.size, 0);
      }

      // 6e: src/main.js 接线检查
      const readyBody = mainSrc.slice(mainSrc.indexOf('app.whenReady()'));
      assert.ok(readyBody.includes('cacheTrimmer.runAfter(bootPromise)'), 'whenReady 必须将 bootPromise 接入 cacheTrimmer.runAfter');
      assert.ok(readyBody.includes('cacheTrimmer.schedule()'), '无开机账号时保留 cacheTrimmer.schedule() 回退');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('⑦ 冷启动 3 段耗时纯数字日志打点验证（零 PII、零中点）', async () => {
    const readyBody = mainSrc.slice(mainSrc.indexOf('app.whenReady()'));
    assert.ok(readyBody.includes('boot->ready='), 'whenReady 必须记录 boot->ready 耗时');
    assert.ok(readyBody.includes('logTiming: true'), 'whenReady 必须开启冷启动队列耗时日志打点');

    const clock = makeFakeClock(500_000);
    const accActive = { id: '101', name: 'Alice +491701234567', mode: 'web' };
    const accSecond = { id: '102', name: 'Bob bob@example.com', mode: 'web' };
    const views = new Map();
    const bootQueued = new Set();
    const loginStates = new Map([['101', 'logged_in'], ['102', 'logged_in']]);
    const wcs = { '101': makeFakeWebContents(), '102': makeFakeWebContents() };
    const logs = [];

    const mod = loadBootQueueBlock({
      bootQueued,
      views,
      loginStates,
      liteStates: new Map(),
      problems: new Map(),
      isLite: () => false,
      isParked: () => false,
      findAcc: (id) => [accActive, accSecond].find((a) => a.id === id) || null,
      refresh: () => {},
      startAccount: async (acc) => {
        views.set(acc.id, { webContents: wcs[acc.id] });
      },
    });

    const p = mod.runBootQueue([accActive, accSecond], {
      readyAt: 500_000,
      activeAccountId: '101',
      logTiming: true,
      now: clock.now,
      log: (m) => logs.push(m),
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    await flush();
    await clock.advance(320);
    wcs['101'].finishLoad();
    await flush();
    await clock.advance(mod.BOOT_GAP_MS);
    await clock.advance(450);
    wcs['102'].finishLoad();
    await flush();
    await p;

    assert.strictEqual(logs.length, 2, `期望记录 2 段队列耗时，实际：${JSON.stringify(logs)}`);
    assert.match(logs[0], /^\[boot\] ready->activeAccountReady=\d+ms$/);
    assert.match(logs[1], /^\[boot\] ready->bootQueueSettled=\d+ms$/);
    assert.strictEqual(logs[0], '[boot] ready->activeAccountReady=320ms');
    assert.strictEqual(logs[1], `[boot] ready->bootQueueSettled=${320 + mod.BOOT_GAP_MS + 450}ms`);
    for (const line of logs) {
      assert.ok(!/Alice|Bob|example\.com|491701234567|101|102/.test(line), `冷启动耗时日志不得含任何 PII 或账号标识：${line}`);
      assert.ok(!/[\u00B7\u30FB\uFF65\u2027\u22C5\u2219]/.test(line), `冷启动耗时日志不得含中点：${line}`);
    }
  });

  finished = true;
  if (failures) {
    console.error(`\n共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
})();
