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
    assert.ok(readyBody.includes("const hiddenStart = process.argv.includes('--hidden') || !winAlive() || !win.isVisible()"), 'whenReady 应判断缩托盘启动态且不重复消费 shouldStartHidden()');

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
      let diskStarts = 0;
      const mod = loadBootQueueBlock({
        diskWatch: { start() { diskStarts += 1; } },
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
      assert.strictEqual(diskStarts, 0, '被新队列顶掉的旧队列结束时不开始量本机文件');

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
      assert.strictEqual(diskStarts, 1, '最新的队列跑完后开始量本机文件，只一次');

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

  await test('⑧ [R1 B-1] 点击排队中账号立即出队并按需启动，锁屏时不启动；未建视图点击刷新走 retryNow 拉起', async () => {
    const activateSrc = extractFn(mainSrc, 'function activate(id, { focus = false } = {})');
    const bootStart = mainSrc.indexOf('const bootQueued = new Set();');
    const bootEnd = mainSrc.indexOf('\nfunction accountStatus(id)', bootStart);
    const bootBlock = mainSrc.slice(bootStart, bootEnd).replace('const bootQueued = new Set();', '');

    const acc1 = { id: '1', name: 'A1', mode: 'web' };
    const acc2 = { id: '2', name: 'A2', mode: 'web' };
    const acc3 = { id: '3', name: 'A3', mode: 'lite' };
    const views = new Map([['1', {}]]);
    const liteStates = new Map();
    const bootQueued = new Set(['2', '3']);
    const started = [];
    let isLocked = false;
    let refreshCount = 0;
    let focusCount = 0;

    const ctx = vm.createContext({
      Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
      setTimeout: (fn) => ({ unref() {} }),
      clearTimeout: () => {},
      bootQueued,
      views,
      liteStates,
      loginStates: new Map(),
      problems: new Map(),
      activeId: '1',
      page: 'account',
      settings: { lastAccountId: '1' },
      memory: { saveSettings: () => {} },
      crmReadWeb: () => {},
      CRM_SWITCH_READ_MS: 1000,
      crmIpc: { onAccountChange: () => {} },
      peerClock: { poke: () => {} },
      visibleAccounts: () => [acc1, acc2, acc3],
      findAcc: (id) => [acc1, acc2, acc3].find((a) => a.id === id) || null,
      isLite: (a) => a.mode === 'lite',
      isParked: () => false,
      loginLocked: () => isLocked,
      refresh: () => { refreshCount += 1; },
      focusActive: () => { focusCount += 1; },
      startAccount: async (acc, delay) => {
        started.push({ id: acc.id, delay });
        if (acc.mode === 'lite') liteStates.set(acc.id, { status: 'connecting' });
        else views.set(acc.id, { webContents: makeFakeWebContents() });
      },
    });
    vm.runInContext(`${bootBlock}\n${activateSrc}\nthis.__run = { activate, dropBootQueued };`, ctx);

    // 锁登录页期间切号绝不启动
    isLocked = true;
    ctx.__run.activate('2', { focus: true });
    await flush();
    assert.strictEqual(started.length, 0, 'loginLocked() 为 true 时切号绝不能启动账号');
    assert.strictEqual(bootQueued.has('2'), true, '锁屏时不应错误移出 bootQueued');

    // 解锁后点击排队中的网页号 acc2：立即出队并按需 startAccount(acc2, 0)
    isLocked = false;
    ctx.__run.activate('2', { focus: true });
    await flush();
    assert.strictEqual(bootQueued.has('2'), false, '点击排队中账号后必须立即 dropBootQueued');
    assert.deepStrictEqual(started, [{ id: '2', delay: 0 }], '点击排队中账号必须按需立即 startAccount(acc, 0)');
    assert.ok(refreshCount >= 2, '启动完成后必须 refresh 显示页面');
    assert.ok(focusCount >= 2, '带 focus 切号启动完成后应归还焦点');

    // 点击排队中的轻量号 acc3 同样立即出队并按需启动
    ctx.__run.activate('3', { focus: false });
    await flush();
    assert.strictEqual(bootQueued.has('3'), false);
    assert.deepStrictEqual(started[1], { id: '3', delay: 0 });

    // 验证 reload IPC 与右键刷新均覆盖 !views.has(id) -> retryNow(id)
    const reloadStart = mainSrc.indexOf("onShell('reload'");
    const reloadEnd = mainSrc.indexOf("onShell('retry'", reloadStart);
    const reloadSnippet = mainSrc.slice(reloadStart, reloadEnd);
    assert.ok(
      /problems\.has\(id\)\s*\|\|\s*isLite\(acc\)\s*\|\|\s*!views\.has\(id\)/.test(reloadSnippet),
      'onShell(reload) 必须把 !views.has(id) 收口到 retryNow(id)',
    );
    const ctxMenuStart = mainSrc.indexOf("onShell('context'");
    const ctxMenuEnd = mainSrc.indexOf("label: '不弹通知'", ctxMenuStart);
    const ctxMenuSnippet = mainSrc.slice(ctxMenuStart, ctxMenuEnd);
    assert.ok(
      /problems\.has\(id\)\s*\|\|\s*isLite\(acc\)\s*\|\|\s*!views\.has\(id\)/.test(ctxMenuSnippet),
      '右键菜单「刷新」必须把 !views.has(id) 收口到 retryNow(id)',
    );
  });

  await test('⑨ [R1 B-2] startAccount 单飞共享 Promise、viewBuildSeq 阻断旧代理晚到覆写与孤儿视图、editor:save 走 dropBootQueued + startAccount', async () => {
    // 9a + 9b + 9c：抽取 main.js 真实 viewBuildSeq / createView / destroyView / startAccount 行为验证
    const sStart = mainSrc.indexOf('const viewStarting = new Map();');
    assert.ok(sStart > 0, 'src/main.js 必须将 viewStarting 升级为 Map<id, Promise>');
    const sEnd = mainSrc.indexOf('\n// 主进程看到的轻量模式状态', sStart);
    const startBlock = mainSrc.slice(sStart, sEnd);

    const buildSeqStart = mainSrc.indexOf('const viewBuildSeq = new Map();');
    assert.ok(buildSeqStart > 0, 'src/main.js 必须定义 viewBuildSeq Map');
    const createEnd = mainSrc.indexOf('\n// ---------- 轻量模式 ----------', buildSeqStart);
    const viewBlock = mainSrc.slice(buildSeqStart, createEnd);

    const acc = { id: 'a1', name: 'DE', mode: 'web', proxy: 'socks5://127.0.0.1:7891' };
    const views = new Map();
    const problems = new Map();
    const proxyReady = new Map();
    const wcAccount = new Map();
    const pendingLoad = new Set();
    const blankCount = new Map();
    const loadStartedAt = new Map();
    const childViews = new Set();
    let createdCount = 0;
    let closedCount = 0;
    const proxyCalls = [];

    class FakeWebContentsView {
      constructor() {
        createdCount += 1;
        this.seq = createdCount;
        this.closed = false;
        const wc = new EventEmitter();
        wc.setWebRTCIPHandlingPolicy = () => {};
        wc.isDestroyed = () => this.closed;
        wc.debugger = { isAttached: () => false, detach: () => {} };
        wc.close = () => { this.closed = true; closedCount += 1; };
        wc.loadURL = () => Promise.resolve();
        this.webContents = wc;
      }
      setBorderRadius() {}
      setBackgroundColor() {}
      setVisible() {}
    }

    const proxyResolvers = [];
    const ctx = vm.createContext({
      Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
      setTimeout: (fn) => ({ unref() {} }),
      clearTimeout: () => {},
      WebContentsView: FakeWebContentsView,
      VIEW_RADIUS: 10,
      RADIX: require('../src/colors/radix'),
      WA_URL: 'https://web.whatsapp.com/',
      RELOAD_QUIET_MAX_MS: 120000,
      RELOAD_QUIET_MS: 5000,
      TEAM_PROXY_PROBLEM: { kind: 'teamProxy' },
      accounts: [acc],
      views,
      problems,
      proxyReady,
      wcAccount,
      pendingLoad,
      blankCount,
      loadStartedAt,
      rebuilding: new Set(),
      webLoadedAt: new Map(),
      winAlive: () => true,
      win: {
        contentView: {
          addChildView: (v) => childViews.add(v),
          removeChildView: (v) => childViews.delete(v),
        },
      },
      session: {
        fromPartition: () => ({
          setUserAgent: () => {},
          setSpellCheckerEnabled: () => {},
        }),
      },
      fingerprint: {
        resolve: () => ({ userAgent: 'UA', acceptLanguage: 'en-US' }),
        attach: async () => {},
      },
      proxy: {
        apply: (_ses, raw) => new Promise((resolve) => {
          proxyCalls.push(raw);
          proxyResolvers.push(resolve);
        }),
      },
      downloads: { setup: () => {} },
      setupPermissions: () => {},
      applySpellcheck: () => {},
      webrtcPolicy: () => 'disable_non_proxied_udp',
      setupNavigationGuards: () => {},
      setupPageMenu: () => {},
      selTr: { watch: () => {} },
      focusGuard: { watch: () => {} },
      aiPages: { watch: () => {} },
      viewShown: () => true,
      viewVisible: () => true,
      throttled: () => false,
      memory: { syncBackgroundThrottling: () => {} },
      watchBlank: () => {},
      syncWaSound: () => {},
      notifier: { unread: new Map(), update: () => {}, hold: () => {} },
      savedUnread: () => 0,
      rememberUnread: () => {},
      pushState: () => {},
      armQrWatch: () => {},
      waPage: { loginState: async () => 'logged_in' },
      portProbeFor: async () => null,
      loadProblem: () => ({ kind: 'network' }),
      setProblem: (id, p) => { if (p) problems.set(id, p); else problems.delete(id); },
      scheduleRetry: () => {},
      clearRetry: () => {},
      stepZoom: () => {},
      applyZoom: () => {},
      hangGuard: { resetHang: () => {}, onUnresponsive: () => {}, onRenderProcessGone: () => ({ action: 'ignore' }) },
      netWatch: { forget: () => {} },
      blindWatch: { forget: () => {} },
      phoneRead: new Set(),
      netEvent: () => {},
      isParked: () => false,
      isLite: () => false,
      findAcc: (id) => (id === acc.id ? acc : null),
      startLite: () => {},
      refresh: () => {},
      activeId: 'a1',
      page: 'account',
    });
    vm.runInContext(`${viewBlock}\n${startBlock}\nthis.__exports = { startAccount, createView, destroyView, viewStarting, viewBuildSeq };`, ctx);
    const { startAccount, destroyView, viewStarting } = ctx.__exports;

    // 9a: 并发两次 startAccount 返回同一个在途 Promise，只调用 1 次 proxy.apply
    const p1 = startAccount(acc, 0);
    const p2 = startAccount(acc, 0);
    assert.strictEqual(p1, p2, '并发 startAccount 必须共享同一个在途 Promise');
    assert.strictEqual(viewStarting.get('a1'), p1);
    await flush();
    assert.strictEqual(proxyCalls.length, 1);

    // 9b: 旧代理 p1 卡在 proxy.apply 时，模拟 editor:save：destroyView -> 换新代理 -> startAccount 发起新构建 p3（串行排队不交叉）
    destroyView('a1');
    acc.proxy = 'socks5://127.0.0.1:7899';
    const p3 = startAccount(acc, 0);
    assert.notStrictEqual(p3, p1, 'destroyView 作废旧构建后，新 startAccount 必须开启新构建 Promise');
    await flush();
    assert.strictEqual(proxyCalls.length, 1, '旧 proxy.apply 未 settle 前新构建必须串行等待，不得并发交叉');

    // 旧代理 p1 失败返回：必须被 viewBuildSeq 拦下，绝不建孤儿视图也不覆写 proxyReady / views；随后串行链放行新构建 p3
    proxyResolvers[0]({ error: 'old proxy failed' });
    await p1;
    await flush();
    assert.strictEqual(createdCount, 0, '旧代理过期返回不得构造任何 WebContentsView');
    assert.strictEqual(proxyCalls.length, 2, '旧 proxy.apply settle 后新构建立刻接棒执行 proxy.apply');
    assert.strictEqual(proxyCalls[1], 'socks5://127.0.0.1:7899');

    proxyResolvers[1]({ ok: true });
    const newView = await p3;
    assert.ok(newView, '新代理构建应成功创建视图');
    assert.strictEqual(views.get('a1'), newView);
    assert.strictEqual(proxyReady.get('a1'), true, '新代理 proxyReady 必须为 true');
    assert.strictEqual(childViews.size, 1, '窗口内应仅有 1 个活视图');
    assert.strictEqual(createdCount, 1);
    assert.strictEqual(viewStarting.has('a1'), false);

    // 9c: 视图已存在时再次调 startAccount 幂等返回现有视图，不重建
    const pIdem = await startAccount(acc, 0);
    assert.strictEqual(pIdem, newView, '视图已存在时 startAccount 必须幂等返回原视图');
    assert.strictEqual(createdCount, 1);

    // 9c2: 兜底防御——若进入 addChildView 前 views 意外已有旧视图，先销毁旧视图且保持 mySeq 有效不自废
    destroyView('a1');
    const { createView } = ctx.__exports;
    const orphanView = new FakeWebContentsView();
    views.set('a1', orphanView);
    childViews.add(orphanView);
    const pFallback = createView(acc, 0);
    await flush();
    proxyResolvers[proxyResolvers.length - 1]({ ok: true });
    const replacementView = await pFallback;
    assert.ok(replacementView && replacementView !== orphanView, '兜底清理旧视图后应继续完成新视图创建');
    assert.strictEqual(orphanView.closed, true, '旧视图必须被销毁不泄漏');
    assert.strictEqual(views.get('a1'), replacementView);
    assert.strictEqual(childViews.size, 1, '销毁旧视图后窗口内仅留新视图');

    // 9d: 验证 src/editor-ipc.js 真实 editor:save 调用 dropBootQueued + destroyView + startAccount（不裸调 createView）
    const Module = require('module');
    const origLoad = Module._load;
    const fakeElectron = {
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
      net: {},
      session: {},
    };
    Module._load = function (req, ...rest) {
      if (req === 'electron') return fakeElectron;
      return origLoad.call(this, req, ...rest);
    };
    try {
      delete require.cache[require.resolve('../src/editor-ipc')];
      const { setupEditorIpc } = require('../src/editor-ipc');
      const handlers = {};
      const seqLog = [];
      const editorAcc = {
        id: 'e1', name: 'EU', note: '', phone: '', color: '#25d366', emoji: '😀',
        proxy: 'socks5://127.0.0.1:7891', proxyPassword: '', exitLabel: '', fingerprint: {},
        mode: 'web', primary: true, allowCalls: false,
      };
      setupEditorIpc({
        accounts: [editorAcc],
        groups: [],
        handleShell: (name, fn) => { handlers[name] = fn; },
        findAcc: (id) => (id === 'e1' ? editorAcc : null),
        isParked: () => false,
        isLite: () => false,
        visibleAccounts: () => [editorAcc],
        nextName: () => '新号',
        nextColor: () => '#25d366',
        cleanNote: (s) => String(s || ''),
        cleanPhone: (s) => String(s || ''),
        applyPhone: (a, p) => { a.phone = p; },
        COLORS: ['#25d366'],
        LITE_SCHEMES: ['socks5', 'http'],
        newLiteKey: () => 'k',
        regionName: (c) => c,
        exitIps: new Map(),
        exitChanges: new Map(),
        recordExit: () => {},
        problems: new Map(),
        saveAccounts: () => {},
        dropBootQueued: (id) => seqLog.push(`dropBootQueued:${id}`),
        destroyView: (id) => seqLog.push(`destroyView:${id}`),
        startAccount: async (a) => seqLog.push(`startAccount:${a.id}`),
        createView: async () => { seqLog.push('createView:FORBIDDEN'); throw new Error('editor:save 不得绕过 startAccount 裸调 createView'); },
        startLite: () => {},
        refresh: () => {},
        notifier: { refresh: () => {} },
        primaryClash: new Map(),
        comparePrimary: () => {},
      });
      const res = await handlers['editor:save']({
        id: 'e1', name: 'EU', color: '#25d366', emoji: '😀', proxy: 'socks5://127.0.0.1:7892', mode: 'web',
      });
      assert.deepStrictEqual(res, { ok: true });
      assert.deepStrictEqual(seqLog, ['dropBootQueued:e1', 'destroyView:e1', 'startAccount:e1']);
    } finally {
      Module._load = origLoad;
    }

    // 确认 main.js 的 ctx 传入了 dropBootQueued
    const ctxStart = mainSrc.indexOf('const ctx = {');
    const ctxEnd = mainSrc.indexOf('\n// ---- 翻译和悬浮翻译窗', ctxStart);
    assert.ok(mainSrc.slice(ctxStart, ctxEnd).includes('dropBootQueued'), 'main.js 的 ctx 必须传入 dropBootQueued 供 editor-ipc 使用');
  });

  await test('⑩ [R1 I-1] offlineIds() 排除 bootQueued 中尚未启动的已登录轻量号，出队后恢复断线判定', async () => {
    const offlineSrc = extractFn(mainSrc, 'function offlineIds()');
    const liteAcc = { id: 'l1', name: 'Lite-1', mode: 'lite', loggedIn: true };
    const bootQueued = new Set(['l1']);
    const liteStates = new Map();
    const ctx = vm.createContext({
      Set, Map,
      visibleAccounts: () => [liteAcc],
      bootQueued,
      isLite: (a) => a.mode === 'lite',
      LITE_OFFLINE: new Set(['connecting', 'proxyDown', 'unreachable']),
      WEB_OFFLINE: new Set(['network', 'proxy']),
      liteStates,
      loginStates: new Map(),
      problems: new Map(),
      netDown: new Set(),
    });
    vm.runInContext(`${offlineSrc}\nthis.__offlineIds = offlineIds;`, ctx);

    assert.strictEqual(ctx.__offlineIds().has('l1'), false, '仍在 bootQueued 排队中的已登录轻量号不得计入 offlineIds');
    bootQueued.delete('l1');
    assert.strictEqual(ctx.__offlineIds().has('l1'), true, '出队启动后处于 connecting 的轻量号应恢复正常断线判定');
  });

  await test('⑪ [R1 N-1] updateWorkReason() 与 updateBusyReason() 纳入 bootQueued.size，防止号间错峰空窗误判空闲', async () => {
    const workSrc = extractFn(mainSrc, 'function updateWorkReason()');
    const busySrc = extractFn(mainSrc, 'function updateBusyReason()');
    const bootQueued = new Set(['a2']);
    const ctx = vm.createContext({
      Set, Map, Array, Date,
      pendingLoad: new Set(),
      bootQueued,
      views: new Map(),
      accounts: [],
      isLite: () => false,
      loginStates: new Map(),
      webLoadedAt: new Map(),
      QUIET_MS: 600000,
      rebuilding: new Set(),
      liteHost: null,
      liteStates: new Map(),
      clearingCache: false,
      activeConfirm: null,
      winAlive: () => true,
      winShown: () => false,
      win: { isVisible: () => false, isMinimized: () => false },
      page: 'account',
      lastTypedAt: 0,
      TYPING_MS: 30000,
      aiDoing: '',
      aiBusy: () => false,
    });
    vm.runInContext(`${workSrc}\n${busySrc}\nthis.__fns = { updateWorkReason, updateBusyReason };`, ctx);

    assert.strictEqual(ctx.__fns.updateWorkReason(), '有页面在加载', 'bootQueued 非空时 updateWorkReason 必须返回有页面在加载');
    assert.strictEqual(ctx.__fns.updateBusyReason(), '有页面在加载', 'bootQueued 非空时 updateBusyReason 必须返回有页面在加载');

    bootQueued.clear();
    assert.strictEqual(ctx.__fns.updateWorkReason(), null, 'bootQueued 清空后 updateWorkReason 应返回 null');
    assert.strictEqual(ctx.__fns.updateBusyReason(), null, 'bootQueued 清空后 updateBusyReason 应返回 null');
  });

  await test('⑫ [R2 B-1] fingerprint.attach 遭 destroyView 打断平稳早退，单号异常隔离绝不中断后续排队账号 acc3/acc4 启动', async () => {
    const bootStart = mainSrc.indexOf('const bootQueued = new Set();');
    const bootEnd = mainSrc.indexOf('\nfunction accountStatus(id)', bootStart);
    const bootBlock = mainSrc.slice(bootStart, bootEnd).replace('const bootQueued = new Set();', '');
    const buildSeqStart = mainSrc.indexOf('const viewBuildSeq = new Map();');
    const createEnd = mainSrc.indexOf('\n// ---------- 轻量模式 ----------', buildSeqStart);
    const viewBlock = mainSrc.slice(buildSeqStart, createEnd);
    const sStart = mainSrc.indexOf('const viewStarting = new Map();');
    const sEnd = mainSrc.indexOf('\n// 主进程看到的轻量模式状态', sStart);
    const startBlock = mainSrc.slice(sStart, sEnd);

    const acc1 = { id: '1', name: 'A1', mode: 'web', proxy: '' };
    const acc2 = { id: '2', name: 'A2', mode: 'web', proxy: '' };
    const acc3 = { id: '3', name: 'A3', mode: 'web', proxy: '' };
    const acc4 = { id: '4', name: 'A4', mode: 'web', proxy: '' };
    const order = [acc1, acc2, acc3, acc4];
    const views = new Map();
    const bootQueued = new Set();
    const loginStates = new Map([['1', 'logged_in'], ['2', 'logged_in'], ['3', 'logged_in'], ['4', 'logged_in']]);
    const problems = new Map();
    const loadUrlIds = [];
    const warns = [];
    const clock = makeFakeClock();
    const childViews = new Set();

    let rejectAttach2 = null;
    let attach2Reached = null;
    const attach2Wait = new Promise((r) => { attach2Reached = r; });

    class FakeView {
      constructor() {
        this.closed = false;
        const wc = new EventEmitter();
        wc.setWebRTCIPHandlingPolicy = () => {};
        wc.isDestroyed = () => this.closed;
        wc.isLoading = () => false;
        wc.getURL = () => 'https://web.whatsapp.com/';
        wc.debugger = { isAttached: () => false, detach: () => {} };
        wc.close = () => { this.closed = true; wc.emit('destroyed'); };
        wc.loadURL = () => {
          loadUrlIds.push(wc.__accId);
          return Promise.resolve();
        };
        this.webContents = wc;
      }
      setBorderRadius() {}
      setBackgroundColor() {}
      setVisible() {}
    }

    const ctx = vm.createContext({
      Set, Map, Array, Date, Math, String, Number, Boolean, Promise,
      console: { log() {}, warn: (m) => warns.push(String(m)) },
      setTimeout: clock.setTimeoutFn,
      clearTimeout: clock.clearTimeoutFn,
      WebContentsView: FakeView,
      VIEW_RADIUS: 10,
      RADIX: require('../src/colors/radix'),
      WA_URL: 'https://web.whatsapp.com/',
      RELOAD_QUIET_MAX_MS: 120000,
      RELOAD_QUIET_MS: 5000,
      TEAM_PROXY_PROBLEM: { kind: 'teamProxy' },
      accounts: order,
      bootQueued,
      views,
      liteStates: new Map(),
      loginStates,
      problems,
      proxyReady: new Map(),
      wcAccount: new Map(),
      pendingLoad: new Set(),
      blankCount: new Map(),
      loadStartedAt: new Map(),
      rebuilding: new Set(),
      webLoadedAt: new Map(),
      winAlive: () => true,
      win: {
        contentView: {
          addChildView: (v) => childViews.add(v),
          removeChildView: (v) => childViews.delete(v),
        },
      },
      session: { fromPartition: () => ({ setUserAgent: () => {}, setSpellCheckerEnabled: () => {} }) },
      fingerprint: {
        resolve: () => ({ userAgent: 'UA', acceptLanguage: 'en-US' }),
        attach: (wc) => {
          if (wc.__accId === '2') {
            attach2Reached();
            return new Promise((_res, rej) => { rejectAttach2 = rej; });
          }
          return Promise.resolve();
        },
      },
      proxy: { apply: async () => ({ ok: true }) },
      downloads: { setup: () => {} },
      setupPermissions: () => {},
      applySpellcheck: () => {},
      webrtcPolicy: () => 'disable_non_proxied_udp',
      setupNavigationGuards: () => {},
      setupPageMenu: (_wc, _ses, id) => { _wc.__accId = id; },
      selTr: { watch: () => {} },
      focusGuard: { watch: () => {} },
      aiPages: { watch: () => {} },
      viewShown: () => true,
      viewVisible: () => true,
      throttled: () => false,
      memory: { syncBackgroundThrottling: () => {} },
      watchBlank: () => {},
      syncWaSound: () => {},
      notifier: { unread: new Map(), update: () => {}, hold: () => {} },
      savedUnread: () => 0,
      rememberUnread: () => {},
      pushState: () => {},
      armQrWatch: () => {},
      waPage: { loginState: async () => 'logged_in' },
      portProbeFor: async () => null,
      loadProblem: () => ({ kind: 'network' }),
      setProblem: (id, p) => { if (p) problems.set(id, p); else problems.delete(id); },
      scheduleRetry: () => {},
      clearRetry: () => {},
      stepZoom: () => {},
      applyZoom: () => {},
      hangGuard: { resetHang: () => {}, onUnresponsive: () => {}, onRenderProcessGone: () => ({ action: 'ignore' }) },
      netWatch: { forget: () => {} },
      blindWatch: { forget: () => {} },
      phoneRead: new Set(),
      netEvent: () => {},
      isParked: () => false,
      isLite: () => false,
      findAcc: (id) => order.find((a) => a.id === id) || null,
      startLite: () => {},
      refresh: () => {},
      activeId: '1',
      page: 'account',
    });
    vm.runInContext(`${bootBlock}\n${viewBlock}\n${startBlock}\nthis.__run = { runBootQueue, destroyView, createView };`, ctx);

    // 12a: acc2 在 fingerprint.attach 期间被 destroyView 打断并抛 Object has been destroyed
    const q = ctx.__run.runBootQueue(order, {
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      now: clock.now,
    });
    await flush();
    await clock.advance(1000); // acc1 -> gap -> 进入 acc2
    await attach2Wait;

    // 模拟 editor:save / parkAccount / removeAccount 打断 acc2
    ctx.__run.destroyView('2');
    rejectAttach2(new Error('Object has been destroyed (ERR_ABORTED)'));
    await flush();
    await clock.advance(1000); // 进入 acc3
    await clock.advance(1000); // 进入 acc4
    await q;

    assert.strictEqual(views.has('1'), true, 'acc1 应已建视图');
    assert.strictEqual(views.has('2'), false, '被打断的 acc2 不得残留旧视图');
    assert.strictEqual(views.has('3'), true, 'acc2 被打断抛错后，后续 acc3 必须照常启动');
    assert.strictEqual(views.has('4'), true, 'acc2 被打断抛错后，后续 acc4 必须照常启动');
    assert.deepStrictEqual(loadUrlIds, ['1', '3', '4'], '被打断的 acc2 不得 loadURL，acc3/acc4 正常 loadURL');
    assert.strictEqual(bootQueued.size, 0);

    // 12b: 即使单号 startAccount 抛出非预期异常，runBootQueue 也必须隔离异常继续启动后续账号
    const started2 = [];
    const bootQueued2 = new Set();
    const warns2 = [];
    const mod2 = loadBootQueueBlock({
      bootQueued: bootQueued2,
      views: new Map(),
      loginStates: new Map(),
      liteStates: new Map(),
      problems: new Map(),
      isLite: () => false,
      isParked: () => false,
      findAcc: (id) => order.find((a) => a.id === id) || null,
      refresh: () => {},
      console: { log() {}, warn: (m) => warns2.push(String(m)) },
      startAccount: async (acc) => {
        started2.push(acc.id);
        if (acc.id === '2') throw new Error('unexpected start boom');
      },
    });
    await mod2.runBootQueue(order, {
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      now: clock.now,
      gapMs: 0,
    });
    assert.deepStrictEqual(started2, ['1', '2', '3', '4'], '单号异常不得阻断 acc3/acc4 启动');
    assert.strictEqual(bootQueued2.size, 0, '单号异常后 bootQueued 仍必须清空');
    assert.ok(warns2.some((w) => w.includes('unexpected start boom')), '单号异常应记录 warn 日志');
  });

  await test('⑬ [R2 I-1] 共享 persist:wa-<id> 会话上 proxy.apply 严格串行，杜绝旧重试/BLACKHOLE 跨代覆写新代理', async () => {
    const buildSeqStart = mainSrc.indexOf('const viewBuildSeq = new Map();');
    const createEnd = mainSrc.indexOf('\n// ---------- 轻量模式 ----------', buildSeqStart);
    const viewBlock = mainSrc.slice(buildSeqStart, createEnd);
    const sStart = mainSrc.indexOf('const viewStarting = new Map();');
    const sEnd = mainSrc.indexOf('\n// 主进程看到的轻量模式状态', sStart);
    const startBlock = mainSrc.slice(sStart, sEnd);
    assert.ok(viewBlock.includes('proxyApplySeq'), 'src/main.js 必须维护 proxyApplySeq 会话串行链');

    const acc = { id: 's1', name: 'Serial', mode: 'web', proxy: 'socks5://127.0.0.1:7891' };
    const views = new Map();
    const problems = new Map();
    const proxyReady = new Map();
    const childViews = new Set();

    // 共享模拟 session：追踪并发数与最终生效的 ses.setProxy 配置
    let activeApply = 0;
    let maxConcurrentApply = 0;
    const setProxyHistory = [];
    let lastProxyConfig = null;
    const sharedSes = {
      setUserAgent: () => {},
      setSpellCheckerEnabled: () => {},
      async setProxy(cfg) {
        setProxyHistory.push(cfg);
        lastProxyConfig = cfg;
      },
    };

    let releaseOldRetry = null;
    let oldApplyStarted = null;
    const oldApplyWait = new Promise((r) => { oldApplyStarted = r; });

    class FakeView {
      constructor() {
        this.closed = false;
        const wc = new EventEmitter();
        wc.setWebRTCIPHandlingPolicy = () => {};
        wc.isDestroyed = () => this.closed;
        wc.debugger = { isAttached: () => false, detach: () => {} };
        wc.close = () => { this.closed = true; };
        wc.loadURL = () => Promise.resolve();
        this.webContents = wc;
      }
      setBorderRadius() {}
      setBackgroundColor() {}
      setVisible() {}
    }

    const ctx = vm.createContext({
      Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
      setTimeout: (fn) => ({ unref() {} }),
      clearTimeout: () => {},
      WebContentsView: FakeView,
      VIEW_RADIUS: 10,
      RADIX: require('../src/colors/radix'),
      WA_URL: 'https://web.whatsapp.com/',
      RELOAD_QUIET_MAX_MS: 120000,
      RELOAD_QUIET_MS: 5000,
      TEAM_PROXY_PROBLEM: { kind: 'teamProxy' },
      accounts: [acc],
      views,
      problems,
      proxyReady,
      wcAccount: new Map(),
      pendingLoad: new Set(),
      blankCount: new Map(),
      loadStartedAt: new Map(),
      rebuilding: new Set(),
      webLoadedAt: new Map(),
      winAlive: () => true,
      win: {
        contentView: {
          addChildView: (v) => childViews.add(v),
          removeChildView: (v) => childViews.delete(v),
        },
      },
      session: { fromPartition: () => sharedSes },
      fingerprint: {
        resolve: () => ({ userAgent: 'UA', acceptLanguage: 'en-US' }),
        attach: async () => {},
      },
      proxy: {
        // 真实模拟 proxy.js 的 attempt=0/1 重试与 BLACKHOLE 兜底写 ses.setProxy
        apply: async (ses, raw) => {
          activeApply += 1;
          maxConcurrentApply = Math.max(maxConcurrentApply, activeApply);
          try {
            if (raw === 'socks5://127.0.0.1:7891') {
              await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:7891' });
              oldApplyStarted();
              await new Promise((r) => { releaseOldRetry = r; });
              // 模拟 attempt=1 重试 + 异常走 BLACKHOLE 兜底
              await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:9' });
              return { error: '断开旧连接没有回应' };
            }
            await ses.setProxy({ mode: 'fixed_servers', proxyRules: raw });
            return { ok: true };
          } finally {
            activeApply -= 1;
          }
        },
      },
      downloads: { setup: () => {} },
      setupPermissions: () => {},
      applySpellcheck: () => {},
      webrtcPolicy: () => 'disable_non_proxied_udp',
      setupNavigationGuards: () => {},
      setupPageMenu: () => {},
      selTr: { watch: () => {} },
      focusGuard: { watch: () => {} },
      aiPages: { watch: () => {} },
      viewShown: () => true,
      viewVisible: () => true,
      throttled: () => false,
      memory: { syncBackgroundThrottling: () => {} },
      watchBlank: () => {},
      syncWaSound: () => {},
      notifier: { unread: new Map(), update: () => {}, hold: () => {} },
      savedUnread: () => 0,
      rememberUnread: () => {},
      pushState: () => {},
      armQrWatch: () => {},
      waPage: { loginState: async () => 'logged_in' },
      portProbeFor: async () => null,
      loadProblem: () => ({ kind: 'network' }),
      setProblem: (id, p) => { if (p) problems.set(id, p); else problems.delete(id); },
      scheduleRetry: () => {},
      clearRetry: () => {},
      stepZoom: () => {},
      applyZoom: () => {},
      hangGuard: { resetHang: () => {}, onUnresponsive: () => {}, onRenderProcessGone: () => ({ action: 'ignore' }) },
      netWatch: { forget: () => {} },
      blindWatch: { forget: () => {} },
      phoneRead: new Set(),
      netEvent: () => {},
      isParked: () => false,
      isLite: () => false,
      findAcc: (id) => (id === acc.id ? acc : null),
      startLite: () => {},
      refresh: () => {},
      activeId: 's1',
      page: 'account',
    });
    vm.runInContext(`${viewBlock}\n${startBlock}\nthis.__exports = { startAccount, destroyView, proxyApplySeq: typeof proxyApplySeq !== 'undefined' ? proxyApplySeq : null };`, ctx);
    const { startAccount, destroyView, proxyApplySeq } = ctx.__exports;

    // 1. 启动旧代理构建，卡在 closeConnections 重试前
    const pOld = startAccount(acc, 0);
    await oldApplyWait;
    assert.strictEqual(setProxyHistory.length, 1);
    assert.strictEqual(lastProxyConfig.proxyRules, 'socks5://127.0.0.1:7891');

    // 2. 模拟 editor:save 改新代理并重建：必须排队等待旧 proxy.apply 结束，不得并发交叉写 ses.setProxy
    destroyView('s1');
    acc.proxy = 'socks5://127.0.0.1:7899';
    const pNew = startAccount(acc, 0);
    await flush();
    assert.strictEqual(maxConcurrentApply, 1, '同一会话上绝对禁止并发执行 proxy.apply');
    assert.strictEqual(setProxyHistory.length, 1, '旧 proxy.apply 未结束前，新 proxy.apply 必须排队等待');

    // 3. 释放旧 proxy.apply（模拟其写入 BLACKHOLE 兜底并返回 error）
    releaseOldRetry();
    await Promise.all([pOld, pNew]);

    assert.strictEqual(maxConcurrentApply, 1, '全过程 proxy.apply 最大并发数必须严格为 1');
    assert.deepStrictEqual(
      setProxyHistory.map((c) => c.proxyRules),
      ['socks5://127.0.0.1:7891', 'socks5://127.0.0.1:9', 'socks5://127.0.0.1:7899'],
      '旧代理 BLACKHOLE 必须先结束，新代理最后写入且不被覆写',
    );
    assert.strictEqual(lastProxyConfig.proxyRules, 'socks5://127.0.0.1:7899', '最终 ses 代理必须 100% 停在新代理');
    assert.strictEqual(proxyReady.get('s1'), true);
    assert.strictEqual(views.has('s1'), true);
    assert.strictEqual(childViews.size, 1);
    assert.strictEqual(proxyApplySeq.size, 0, '串行链完成后必须删键防内存泄漏');
  });

  finished = true;
  if (failures) {
    console.error(`\n共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
})();
