// 自检：WAswitch #27 单号超时/卡死隔离、busy 死锁复位、后台卡死自愈与 10 分钟 3 次重建限频、前置事件白名单。
// 运行：node scripts/check-timeout-hang.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const root = path.join(__dirname, '..');
const waPage = require('../src/wa-page');
const webVoice = require('../src/web-voice');
const { setupPeerClock } = require('../src/peer-clock');
const { TeamSync } = require('../src/team');
const { problemCode } = require('../src/problem-codes');

function loadWithFakeElectron(relPath) {
  const origLoad = Module._load;
  Module._load = function load(req, ...rest) {
    if (req === 'electron') {
      return {
        app: { getPath: () => os.tmpdir(), isPackaged: false },
        session: { fromPartition: () => ({ fetch: async () => { throw new Error('unexpected'); } }) },
        shell: { openPath: () => {} },
      };
    }
    return origLoad.call(this, req, ...rest);
  };
  try {
    return require(path.join(root, relPath));
  } finally {
    Module._load = origLoad;
  }
}
const { setupTranslateIpc } = loadWithFakeElectron('src/translate-ipc.js');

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

const flush = async (n = 40) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

// 可控虚拟定时器：推进虚拟时间并逐个触发到期的 setTimeout，避免 20s/30s 真实等待
async function withFakeTimers(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (cb, ms = 0, ...args) => {
    const id = ++seq;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { id, at: now + delay, cb, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  const clock = {
    now: () => now,
    pending: () => timers.size,
    async tick(ms) {
      await flush();
      const target = now + ms;
      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.cb(...next.args);
        await flush();
      }
      now = target;
      await flush();
    },
  };
  try {
    return await fn(clock);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

function makeFakeWc(execImpl, opts = {}) {
  let destroyed = !!opts.destroyed;
  let loading = !!opts.loading;
  let crashCalls = 0;
  let execCalls = 0;
  return {
    isDestroyed: () => destroyed,
    isLoading: () => loading,
    setDestroyed: (v) => { destroyed = !!v; },
    setLoading: (v) => { loading = !!v; },
    getURL: () => opts.url || 'https://web.whatsapp.com/',
    executeJavaScriptInIsolatedWorld: (...args) => {
      execCalls += 1;
      return execImpl(...args);
    },
    forcefullyCrashRenderer: () => { crashCalls += 1; },
    get crashCalls() { return crashCalls; },
    get execCalls() { return execCalls; },
  };
}

function loadCheckLoginsFromMain(bindings) {
  const src = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
  const start = src.indexOf('const loginChecking = new Set();');
  const end = src.indexOf('// 扫码快检查：', start);
  assert.ok(start >= 0 && end > start, '未在 src/main.js 找到 checkLogin/checkLogins 定义');
  const snippet = `${src.slice(start, end)}\n({ checkLogin, checkLogins, loginChecking })`;
  const ctx = vm.createContext({
    Set, Map, console: { warn() {}, log() {} },
    ...bindings,
  });
  return vm.runInContext(snippet, ctx);
}

(async () => {
  // 1a. 真实时钟验证：假 wc 永不返回，loginState 5s 内返回 unknown（不永久挂起）
  await test('1a. 假 wc 永不返回：loginState 在 5s 预算内返回 unknown（真实时钟）', async () => {
    const hungWc = makeFakeWc(() => new Promise(() => {}));
    const t0 = Date.now();
    const res = await Promise.race([
      waPage.loginState(hungWc),
      new Promise((r) => setTimeout(() => r('__TEST_HUNG__'), 6500)),
    ]);
    const elapsed = Date.now() - t0;
    assert.strictEqual(res, 'unknown', `期望 5s 内返回 unknown，实际返回 ${res}（耗时 ${elapsed}ms）`);
    assert.ok(elapsed >= 4800 && elapsed <= 6200, `超时耗时应在 5000ms 左右，实际 ${elapsed}ms`);
    assert.strictEqual(hungWc.execCalls, 1);
  });

  // 1b. checkLogins 遍历 3 个号：第 1 个号超时，第 2/3 个号照常完成且 loginChecking 清空
  await test('1b. checkLogins 第 1 个号超时不拖死第 2/3 个号，finally 清空 loginChecking', async () => {
    await withFakeTimers(async (clock) => {
      const wc1 = makeFakeWc(() => new Promise(() => {}));
      const wc2 = makeFakeWc(async (_w, [{ code }]) => (code.includes('last-wid') ? '14155550101@c.us' : 'logged_in'));
      const wc3 = makeFakeWc(async () => 'needs_qr');
      const accs = [
        { id: 'a1', name: 'Hung' },
        { id: 'a2', name: 'OkLoggedIn' },
        { id: 'a3', name: 'OkNeedsQr' },
      ];
      const views = new Map([
        ['a1', { webContents: wc1 }],
        ['a2', { webContents: wc2 }],
        ['a3', { webContents: wc3 }],
      ]);
      const loginStates = new Map([['a3', 'logged_in']]);
      const detectedPhones = [];
      const events = [];
      let pushed = 0;
      const { checkLogins, loginChecking } = loadCheckLoginsFromMain({
        accounts: accs,
        views,
        problems: new Map(),
        waPage,
        phoneRead: new Set(),
        clearDetectedPhone: () => {},
        setDetectedPhone: (acc, p) => detectedPhones.push([acc.id, p]),
        loginStates,
        aiReader: { forget() {} },
        team: { recordEvent: (acc, kind) => events.push([acc.id, kind]) },
        notifier: { notify() {} },
        noteLoggedIn: () => {},
        armQrWatch: () => {},
        pushState: () => { pushed += 1; },
      });

      let done = false;
      const run = checkLogins(accs).then(() => { done = true; });
      await flush();
      assert.strictEqual(done, false, '第 1 个号正在等待超时');
      assert.strictEqual(loginChecking.has('a1'), true, 'a1 正在检查中');
      await clock.tick(5000);
      assert.strictEqual(done, true, '5s 后 checkLogins 应完成（当前卡死未返回）');
      await run;
      assert.strictEqual(loginChecking.size, 0, 'loginChecking 必须清空');
      assert.strictEqual(loginStates.get('a1'), undefined, 'a1 超时保持 unknown 不误改状态');
      assert.strictEqual(loginStates.get('a2'), 'logged_in', 'a2 照常完成并标为 logged_in');
      assert.strictEqual(loginStates.get('a3'), 'needs_qr', 'a3 照常完成并标为 needs_qr');
      assert.deepStrictEqual(detectedPhones, [['a2', '+14155550101']]);
      assert.deepStrictEqual(events, [['a3', 'dropped']]);
      assert.strictEqual(pushed, 1);
    });
  });

  // 1c. wc.isDestroyed() 守卫：已销毁的 wc 绝不调用 executeJavaScriptInIsolatedWorld
  await test('1c. 已销毁 wc 绝不调用 executeJavaScriptInIsolatedWorld', async () => {
    const deadWc = makeFakeWc(() => { throw new Error('should not be called'); }, { destroyed: true });
    assert.strictEqual(await waPage.loginState(deadWc), 'unknown');
    assert.strictEqual((await waPage.readChatList(deadWc)).ok, false);
    assert.strictEqual((await waPage.readOpenChat(deadWc)).ok, false);
    assert.strictEqual(await waPage.readChatPeer(deadWc), null);
    assert.deepStrictEqual(await waPage.paintTranslations(deadWc, [], {}), { clicks: [], edit: null });
    assert.strictEqual(await waPage.readOwnNumber(deadWc), '');
    assert.strictEqual(await waPage.composeState(deadWc, ''), null);
    assert.strictEqual((await waPage.lookupPeerPhone(deadWc, { chat: '123456@lid' })).why, 'loading');
    assert.strictEqual((await webVoice.readMedia(deadWc, 'false_111@c.us_ABC')).why, 'loading');
    assert.strictEqual(await waPage.pageShown(deadWc), 'unknown');
    assert.strictEqual(await waPage.waitChatChange(deadWc, 50), false);
    assert.strictEqual(deadWc.execCalls, 0);
  });

  // 1d. checkLogins 第 1 个号意外抛错时，finally 清空 loginChecking 且第 2/3 个号照常完成
  await test('1d. checkLogins 单号抛错不中断遍历且清空 loginChecking', async () => {
    const wc1 = makeFakeWc(() => {});
    const wc2 = makeFakeWc(async () => 'logged_in');
    const accs = [{ id: 'e1', name: 'Throw' }, { id: 'e2', name: 'Ok' }];
    const views = new Map([['e1', { webContents: wc1 }], ['e2', { webContents: wc2 }]]);
    const loginStates = new Map();
    const { checkLogins, loginChecking } = loadCheckLoginsFromMain({
      accounts: accs,
      views,
      problems: new Map(),
      waPage: {
        loginState: async (wc) => { if (wc === wc1) throw new Error('boom'); return 'logged_in'; },
        readOwnNumber: async () => '',
      },
      phoneRead: new Set(),
      clearDetectedPhone: () => {},
      setDetectedPhone: () => {},
      loginStates,
      mcp: null,
      aiReader: { forget() {} },
      team: null,
      notifier: { notify() {} },
      noteLoggedIn: () => {},
      armQrWatch: () => {},
      pushState: () => {},
    });
    await checkLogins(accs);
    assert.strictEqual(loginChecking.size, 0);
    assert.strictEqual(loginStates.get('e2'), 'logged_in');
  });

  // 2. floatTick 读取卡住：5s 后 floatBusy === false 且已重新调度（floatTimer !== null）
  await test('2. floatTick 读取卡住：5s 后 floatBusy === false 且已重新调度 floatTimer !== null', async () => {
    await withFakeTimers(async (clock) => {
      const hungWc = makeFakeWc(() => new Promise(() => {}));
      const acc = { id: 'f1', name: 'FloatAcc', mode: 'web' };
      const cfg = { trPlace: 'panel', accountAuto: {}, floatInMode: '', dailyCap: 500, accountLang: {} };
      const pub = { providers: [{ id: 'cloud', name: '云端', model: 'm' }], primaryId: 'cloud', langs: ['英语'] };
      const ctx = {
        activeId: 'f1',
        page: 'account',
        locked: false,
        win: { isVisible: () => true, isMinimized: () => false },
        shellView: { webContents: { isDestroyed: () => false, send() {} } },
        translator: {
          load: () => cfg,
          publicConfig: () => pub,
          cloud: () => false,
          busy: false,
          roleText: () => '',
          chatLang: () => null,
          setChatLang: () => false,
        },
        aiReplyReady: () => false,
        aiReplyOver: () => false,
        modeStore: { list: () => [], get: () => null },
        handleShell: () => {},
        onShell: () => {},
        findAcc: (id) => (id === 'f1' ? acc : null),
        isLite: () => false,
        views: new Map([['f1', { webContents: hungWc }]]),
        problems: new Map(),
        parkedCustomer: () => false,
        panelShown: () => true,
        liteChat: () => ({ status: '', jid: null, view: null }),
      };
      const trIpc = setupTranslateIpc(ctx);
      trIpc.setupFloatCore();
      trIpc.layoutFloat(); // 调度 200ms 后执行 floatTick
      await clock.tick(250);
      assert.strictEqual(hungWc.execCalls, 1, 'floatTick 应已发起 readOpenChat');
      assert.strictEqual(trIpc.floatBusy, true, '卡住期间 floatBusy 应为 true');
      await clock.tick(5000);
      assert.strictEqual(trIpc.floatBusy, false, '5s 超时后 floatBusy 必须复位为 false');
      assert.notStrictEqual(trIpc.floatTimer, null, '5s 超时后必须重新调度 floatTimer');
      // 下一轮恢复正常时能够再次读取
      await clock.tick(2000);
      assert.ok(hungWc.execCalls >= 2, `重新调度后应发起下一次读取（实际 ${hungWc.execCalls} 次）`);
      // 停止轮询避免干扰后续测试
      ctx.panelShown = () => false;
      trIpc.layoutFloat();
    });
  });

  // 3a. inlineBusy 卡住超时后复位且下一轮恢复
  await test('3a. inlineBusy 在 paintTranslations 卡住时超时复位且下轮恢复', async () => {
    await withFakeTimers(async (clock) => {
      let paintCalls = 0;
      let painted = false;
      const wc = makeFakeWc((_w, [{ code }]) => {
        if (code.includes('data-wasw-tr') && code.includes('clicks')) {
          paintCalls += 1;
          if (paintCalls === 1) return new Promise(() => {}); // 第一次绘制卡住
          painted = true;
          return Promise.resolve({ clicks: [], edit: null });
        }
        // readOpenChat 正常返回一条消息
        return Promise.resolve({
          ok: true,
          title: 'Carlos',
          chat: '4915112345678@c.us',
          group: false,
          oneToOne: true,
          bottom: true,
          msgs: [{ id: 'false_4915112345678@c.us_M1', out: false, text: 'hello' }],
          vis: [{ id: 'false_4915112345678@c.us_M1', out: false, text: 'hello' }],
        });
      });
      const acc = { id: 'i1', name: 'InlineAcc', mode: 'web' };
      const cfg = { trPlace: 'inline', accountAuto: { i1: false }, floatInMode: '', dailyCap: 500, accountLang: {} };
      const pub = { providers: [{ id: 'cloud', name: '云端', model: 'm' }], primaryId: 'cloud', langs: ['英语'] };
      const ctx = {
        activeId: 'i1',
        page: 'account',
        locked: false,
        win: { isVisible: () => true, isMinimized: () => false },
        shellView: { webContents: { isDestroyed: () => false, send() {} } },
        translator: {
          load: () => cfg,
          publicConfig: () => pub,
          cloud: () => false,
          busy: false,
          roleText: () => '',
          chatLang: () => null,
          setChatLang: () => false,
          raceSet: () => [],
        },
        aiReplyReady: () => false,
        aiReplyOver: () => false,
        modeStore: { list: () => [], get: () => null },
        handleShell: () => {},
        onShell: () => {},
        findAcc: (id) => (id === 'i1' ? acc : null),
        isLite: () => false,
        views: new Map([['i1', { webContents: wc }]]),
        problems: new Map(),
        parkedCustomer: () => false,
        panelShown: () => false,
        liteChat: () => ({ status: '', jid: null, view: null }),
      };
      const trIpc = setupTranslateIpc(ctx);
      trIpc.setupFloatCore();
      trIpc.layoutFloat();
      await clock.tick(260); // 200ms floatTick 读到消息并触发 30ms 后 inlinePaint
      assert.strictEqual(paintCalls, 1, '第 1 次 inlinePaint 应已触发');
      assert.strictEqual(trIpc.inlineBusy, true, '第 1 次卡住时 inlineBusy 为 true');
      // 期间再次请求重绘（置 inlineAgain = true）
      trIpc.inlineNudge();
      await clock.tick(40);
      assert.strictEqual(paintCalls, 1, '卡住期间不能并发进入第 2 次 paint');
      // 推进到 5s 超时
      await clock.tick(5000);
      assert.strictEqual(trIpc.inlineBusy, false, '超时后 inlineBusy 必须复位为 false');
      // 推进 50ms 让 inlineAgain 触发下一轮恢复
      await clock.tick(50);
      assert.ok(paintCalls >= 2 && painted, `下轮必须恢复绘制（paintCalls=${paintCalls}, painted=${painted}）`);
      cfg.trPlace = 'panel';
      trIpc.layoutFloat();
    });
  });

  // 3b. peer-clock busy 在 readChatPeer / lookupPeerPhone 卡住时超时复位且下轮恢复
  await test('3b. peer-clock busy 在 readChatPeer 和 lookupPeerPhone 卡住时超时复位且下轮恢复', async () => {
    await withFakeTimers(async (clock) => {
      let peerCalls = 0;
      let lookupCalls = 0;
      const wc = makeFakeWc((_w, [{ code }]) => {
        if (code.includes('model-storage')) {
          lookupCalls += 1;
          if (lookupCalls === 1) return new Promise(() => {}); // 第一次 lookup 卡住 20s 超时
          return Promise.resolve({ pn: '4915112345678', chat: '4915112345678@c.us', why: 'lid:contact', stores: ['contact'] });
        }
        peerCalls += 1;
        if (peerCalls === 1) return new Promise(() => {}); // 第一次 readChatPeer 卡住 5s 超时
        return Promise.resolve({ title: 'Lena Fischer', chat: '998877665544@lid', msgIds: [], pair: null, drawerPhone: '' });
      });
      const acc = { id: 'p1', name: 'PeerAcc', mode: 'web' };
      const sentZones = [];
      const seenPeers = [];
      const ctx = {
        activeId: 'p1',
        page: 'account',
        locked: false,
        win: { isVisible: () => true, isMinimized: () => false },
        shellView: { webContents: { isDestroyed: () => false, send: (_ch, msg) => sentZones.push(msg) } },
        findAcc: (id) => (id === 'p1' ? acc : null),
        isLite: () => false,
        views: new Map([['p1', { webContents: wc }]]),
        problems: new Map(),
        liteChat: () => ({ status: '', jid: null, view: null }),
        parkedCustomer: () => false,
        onPeer: (_id, info) => seenPeers.push(info),
        now: () => clock.now(),
      };
      const pc = setupPeerClock(ctx);
      try {
        // 第 1 轮：readChatPeer 卡住，5s 超时复位 busy
        let t1Done = false;
        const t1 = pc.tick().then(() => { t1Done = true; });
        await flush();
        assert.strictEqual(peerCalls, 1);
        await clock.tick(5000);
        assert.strictEqual(t1Done, true, 'readChatPeer 卡住 5s 后 tick 应超时结束并复位 busy');
        await t1;

        // 第 2 轮：readChatPeer 成功，lookupPeerPhone 卡住，20s 超时复位 busy 且不缓存超时结果
        let t2Done = false;
        const t2 = pc.tick().then(() => { t2Done = true; });
        await flush();
        assert.strictEqual(peerCalls, 2);
        assert.strictEqual(lookupCalls, 1);
        await clock.tick(20000);
        assert.strictEqual(t2Done, true, 'lookupPeerPhone 卡住 20s 后 tick 应超时结束并复位 busy');
        await t2;

        // 第 3 轮：lookupPeerPhone 恢复，成功拿回德国号码并下发时区
        let t3Done = false;
        const t3 = pc.tick().then(() => { t3Done = true; });
        await flush();
        assert.strictEqual(t3Done, true, '第 3 轮 tick 应正常完成');
        await t3;
        assert.ok(lookupCalls >= 2, `超时结果不能被错误缓存，下轮必须重试 lookup（lookupCalls=${lookupCalls}）`);
        assert.ok(seenPeers.some((p) => p && p.digits === '4915112345678'), `下轮应恢复查到号码（seen=${JSON.stringify(seenPeers)}）`);
        assert.ok(sentZones.some((z) => z && z.zone && z.zone.tz === 'Europe/Berlin'), `应下发德国时区（zones=${JSON.stringify(sentZones)}）`);
      } finally {
        pc.stop();
      }
    });
  });

  // 4. lookupPeerPhone 12s 耗时不报 error（20s 预算生效），超过 20s 才超时；readMedia 30s 预算
  await test('4. lookupPeerPhone 12s 正常返回非 error（20s 预算），超 20s 超时；readMedia 30s 预算', async () => {
    assert.deepStrictEqual(waPage.TIMEOUTS, { short: 5000, lookup: 20000, media: 30000 });
    await withFakeTimers(async (clock) => {
      // 12s 返回：成功
      const slow12Wc = makeFakeWc(() => new Promise((resolve) => {
        setTimeout(() => resolve({ pn: '4915112345678', chat: '4915112345678@c.us', why: 'lid:contact', stores: ['contact'] }), 12000);
      }));
      let res12 = null;
      const p12 = waPage.lookupPeerPhone(slow12Wc, { chat: '1122334455@lid', title: 'Slow Client' }).then((r) => { res12 = r; });
      await clock.tick(11999);
      assert.strictEqual(res12, null, '11999ms 时不应提前返回');
      await clock.tick(1);
      assert.notStrictEqual(res12, null, '12000ms 时应已返回结果');
      await p12;
      assert.strictEqual(res12.digits, '4915112345678');
      assert.notStrictEqual(res12.why, 'error');
      assert.notStrictEqual(res12.why, 'timeout');

      // 永不返回：19999ms 未超时，20000ms 超时
      const hungLookupWc = makeFakeWc(() => new Promise(() => {}));
      let resHung = null;
      const pHung = waPage.lookupPeerPhone(hungLookupWc, { chat: '1122334455@lid', title: 'Hung Client' }).then((r) => { resHung = r; });
      await clock.tick(19999);
      assert.strictEqual(resHung, null, '19999ms 时不应超时');
      await clock.tick(1);
      assert.notStrictEqual(resHung, null, '20000ms 时应超时返回');
      await pHung;
      assert.strictEqual(resHung.digits, '');
      assert.ok(resHung.why === 'timeout' || resHung.why === 'error', `20000ms 后应超时返回（实际 ${resHung.why}）`);

      // readMedia 25s 正常返回，30s 超时
      const slowMediaWc = makeFakeWc(() => new Promise((resolve) => {
        setTimeout(() => resolve({ why: '', seconds: 6, key: { directPath: '/a', mediaKey: 'k' }, info: {} }), 25000);
      }));
      let m25 = null;
      const pm25 = webVoice.readMedia(slowMediaWc, 'false_111@c.us_V1').then((r) => { m25 = r; });
      await clock.tick(25000);
      assert.notStrictEqual(m25, null, 'readMedia 25s 时应正常返回');
      await pm25;
      assert.strictEqual(m25.why, '');
      assert.strictEqual(m25.seconds, 6);

      const hungMediaWc = makeFakeWc(() => new Promise(() => {}));
      let mHung = null;
      const pmHung = webVoice.readMedia(hungMediaWc, 'false_111@c.us_V2').then((r) => { mHung = r; });
      await clock.tick(29999);
      assert.strictEqual(mHung, null, 'readMedia 29999ms 不应超时');
      await clock.tick(1);
      assert.notStrictEqual(mHung, null, 'readMedia 30000ms 应超时返回');
      await pmHung;
      assert.strictEqual(mHung.why, 'timeout');
    });
  });

  // 5. 连续超时判定卡死 + 全守卫拦截 + 与 waPage.setIsolatedObserver 端到端联动
  await test('5. 连续超时判定卡死（>=60s、>=3次、>=2调用方 -> 强杀1次+hung；各守卫生效）', async () => {
    const { createHangGuard } = require('../src/hang-guard');
    let now = 1000_000;
    const downloading = new Set();
    const hungEvents = [];
    const crashEvents = [];
    const wcMap = new Map();
    const guard = createHangGuard({
      now: () => now,
      isDownloading: (id) => downloading.has(id),
      isCurrentWc: (id, wc) => wcMap.get(id) === wc,
      onHung: (id) => hungEvents.push(id),
      onCrashed: (id) => crashEvents.push(id),
    });

    // 5a. 单一调用方（3次跨70s）+ 前台 unresponsive 辅助信号 -> 不触发
    const wcA = makeFakeWc(() => {});
    wcMap.set('a', wcA);
    guard.onUnresponsive('a', wcA);
    assert.strictEqual(wcA.crashCalls, 0, '前台 unresponsive 仅作辅助信号，不单独强杀');
    guard.onTimeout('a', 'loginState', wcA);
    now += 35_000;
    guard.onTimeout('a', 'loginState', wcA);
    now += 35_000;
    guard.onTimeout('a', 'loginState', wcA);
    assert.strictEqual(wcA.crashCalls, 0, '单一调用方不触发强杀');
    assert.strictEqual(hungEvents.length, 0);

    // 5b. 中途成功打断 -> 重置计数和起始时间
    guard.onSuccess('a', 'loginState', wcA);
    now += 10_000;
    guard.onTimeout('a', 'loginState', wcA); // 第1次，firstAt = now
    now += 65_000;
    guard.onTimeout('a', 'readOpenChat', wcA); // 第2次（才2次）
    assert.strictEqual(wcA.crashCalls, 0, '成功打断后仅2次超时不触发');

    // 5c. isLoading 为真 -> 不触发
    wcA.setLoading(true);
    now += 5_000;
    guard.onTimeout('a', 'readChatPeer', wcA);
    assert.strictEqual(wcA.crashCalls, 0, 'isLoading 为真时不触发');
    wcA.setLoading(false);

    // 5d. isDownloading 为真 -> 不触发
    downloading.add('a');
    now += 5_000;
    guard.onTimeout('a', 'readChatPeer', wcA);
    assert.strictEqual(wcA.crashCalls, 0, 'isDownloading 为真时不触发');
    downloading.delete('a');

    // 5e. resume 后 60s 内 -> 不触发
    guard.noteResume();
    now += 59_999;
    guard.onTimeout('a', 'readChatPeer', wcA);
    assert.strictEqual(wcA.crashCalls, 0, 'resume 后 60s 内不触发');

    // 5f. 跨度 < 60s（全新账号 b）-> 不触发
    const wcB = makeFakeWc(() => {});
    wcMap.set('b', wcB);
    now += 10_000; // 已超过 resume 60s
    guard.onTimeout('b', 'loginState', wcB);
    now += 20_000;
    guard.onTimeout('b', 'readOpenChat', wcB);
    now += 39_999; // 总跨度 59999ms < 60000ms
    guard.onTimeout('b', 'readChatPeer', wcB);
    assert.strictEqual(wcB.crashCalls, 0, '跨度 < 60s 不触发');

    // 5g. 满 60s 跨度、>=3次、>=2调用方 -> 触发 1 次强杀并上报 hung；再来超时不重入
    now += 1; // 总跨度 60000ms
    guard.onTimeout('b', 'loginState', wcB);
    assert.strictEqual(wcB.crashCalls, 1, '满足全部条件应调用 forcefullyCrashRenderer 1 次');
    assert.deepStrictEqual(hungEvents, ['b']);
    now += 65_000;
    guard.onTimeout('b', 'readOpenChat', wcB);
    assert.strictEqual(wcB.crashCalls, 1, '触发后未重建前不能重入重复强杀');
    assert.deepStrictEqual(hungEvents, ['b']);

    // 5h. 通过 waPage.setIsolatedObserver 端到端触发（真实 waPage 超时 -> guard）
    await withFakeTimers(async (clock) => {
      const wcC = makeFakeWc(() => new Promise(() => {}));
      wcMap.set('c', wcC);
      waPage.setIsolatedObserver({
        onTimeout: (wc, caller) => { if (wc === wcC) guard.onTimeout('c', caller, wc); },
        onSuccess: (wc, caller) => { if (wc === wcC) guard.onSuccess('c', caller, wc); },
      });
      try {
        const p1 = waPage.loginState(wcC);
        await clock.tick(5000);
        await p1;
        now += 30_000;
        const p2 = waPage.readOpenChat(wcC);
        await clock.tick(5000);
        await p2;
        now += 35_000;
        const p3 = waPage.readChatPeer(wcC);
        await clock.tick(5000);
        await p3;
        assert.strictEqual(wcC.crashCalls, 1, 'waPage 隔离世界超时回调应端到端触发强杀');
        assert.deepStrictEqual(hungEvents, ['b', 'c']);
      } finally {
        waPage.setIsolatedObserver(null);
      }
    });
  });

  // 6. render-process-gone 10 分钟内前 3 次自动重建 + crashed，第 4 次停止重建并切 kind:'crash'；卡死强杀不重复报 crashed
  await test('6. render-process-gone 10 分钟内前 3 次自动重建，第 4 次切 kind:crash；卡死强杀不重复报 crashed', async () => {
    const { createHangGuard } = require('../src/hang-guard');
    let now = 2_000_000;
    const hungEvents = [];
    const crashEvents = [];
    const wcMap = new Map();
    const guard = createHangGuard({
      now: () => now,
      isDownloading: () => false,
      isCurrentWc: (id, wc) => wcMap.get(id) === wc,
      onHung: (id) => hungEvents.push(id),
      onCrashed: (id) => crashEvents.push(id),
    });

    const wc1 = makeFakeWc(() => {});
    const wc2 = makeFakeWc(() => {});
    const wc3 = makeFakeWc(() => {});
    const wc4 = makeFakeWc(() => {});
    wcMap.set('x', wc1);
    const r1 = guard.onRenderProcessGone('x', wc1);
    assert.strictEqual(r1.action, 'rebuild');
    assert.strictEqual(r1.wasHungKill, false);
    assert.strictEqual(crashEvents.length, 1);

    now += 60_000;
    wcMap.set('x', wc2);
    const r2 = guard.onRenderProcessGone('x', wc2);
    assert.strictEqual(r2.action, 'rebuild');
    assert.strictEqual(crashEvents.length, 2);

    now += 60_000;
    wcMap.set('x', wc3);
    const r3 = guard.onRenderProcessGone('x', wc3);
    assert.strictEqual(r3.action, 'rebuild');
    assert.strictEqual(crashEvents.length, 3);

    // 第 4 次（仍在 10 分钟内）不再自动重建
    now += 60_000;
    wcMap.set('x', wc4);
    const r4 = guard.onRenderProcessGone('x', wc4);
    assert.strictEqual(r4.action, 'stop', '10 分钟内第 4 次必须停止自动重建');
    assert.strictEqual(crashEvents.length, 4);
    assert.match(problemCode('crash'), /^[A-Z]\d$/, 'problem-codes.js 必须为 crash 配短代码');

    // 超过 10 分钟窗口滑出后，重新允许自动重建
    now += 10 * 60 * 1000 + 1;
    const wcSlide = makeFakeWc(() => {});
    wcMap.set('x', wcSlide);
    assert.strictEqual(guard.onRenderProcessGone('x', wcSlide).action, 'rebuild', '10 分钟窗口滑出后应重新允许自动重建');

    // 手动刷新复位崩溃限频后，重新允许重建
    guard.resetCrashes('x');
    const wc5 = makeFakeWc(() => {});
    wcMap.set('x', wc5);
    assert.strictEqual(guard.onRenderProcessGone('x', wc5).action, 'rebuild');

    // 卡死主动强杀进入 render-process-gone：已报 hung，不重复报 crashed，但仍计入限频
    const wcH = makeFakeWc(() => {});
    wcMap.set('h', wcH);
    const beforeCrashed = crashEvents.length;
    guard.onTimeout('h', 'loginState', wcH);
    now += 30_000;
    guard.onTimeout('h', 'readOpenChat', wcH);
    now += 30_000;
    guard.onTimeout('h', 'loginState', wcH);
    assert.deepStrictEqual(hungEvents, ['h']);
    assert.strictEqual(wcH.crashCalls, 1);
    const rh = guard.onRenderProcessGone('h', wcH);
    assert.strictEqual(rh.action, 'rebuild');
    assert.strictEqual(rh.wasHungKill, true);
    assert.strictEqual(crashEvents.length, beforeCrashed, '卡死强杀进入 render-process-gone 不应重复上报 crashed');

    // 验证 src/main.js 真实 render-process-gone 唯一出口接线：第 4 次销毁视图并置 kind:'crash'
    const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
    const rpgStart = mainSrc.indexOf("wc.on('render-process-gone'");
    const rpgEnd = mainSrc.indexOf('\n  });\n', rpgStart) + 6;
    assert.ok(rpgStart > 0 && rpgEnd > rpgStart, '未在 src/main.js 找到 render-process-gone 监听');
    const rpgCode = mainSrc.slice(rpgStart, rpgEnd);
    const problemsSet = [];
    const destroyed = [];
    const rebuildScheduled = [];
    let rpgHandler = null;
    const accObj = { id: 'm1', name: 'MainAcc' };
    const wcObj = makeFakeWc(() => {});
    wcObj.on = (ev, fn) => { if (ev === 'render-process-gone') rpgHandler = fn; };
    const viewObj = { webContents: wcObj };
    const mainGuard = createHangGuard({
      now: () => now,
      isDownloading: () => false,
      isCurrentWc: () => true,
      onCrashed: (id) => crashEvents.push(id),
    });
    vm.runInContext(rpgCode, vm.createContext({
      wc: wcObj,
      acc: accObj,
      view: viewObj,
      accounts: [accObj],
      isParked: () => false,
      views: new Map([['m1', viewObj]]),
      rebuilding: new Set(),
      hangGuard: mainGuard,
      netEvent: () => {},
      console: { warn() {} },
      destroyView: (id) => destroyed.push(id),
      createView: async () => {},
      startAccount: async () => {},
      refresh: () => {},
      setProblem: (id, p) => problemsSet.push([id, p]),
      setTimeout: (fn, ms) => { rebuildScheduled.push(ms); return 1; },
    }));
    assert.strictEqual(typeof rpgHandler, 'function');
    rpgHandler({}, { reason: 'clean-exit' });
    assert.strictEqual(rebuildScheduled.length, 0, 'clean-exit 不触发重建');
    rpgHandler({}, { reason: 'crashed' });
    rpgHandler({}, { reason: 'crashed' });
    rpgHandler({}, { reason: 'crashed' });
    assert.strictEqual(rebuildScheduled.length, 3, '前 3 次崩溃应安排自动重建');
    assert.strictEqual(problemsSet.length, 0);
    rpgHandler({}, { reason: 'crashed' });
    assert.strictEqual(rebuildScheduled.length, 3, '第 4 次不再自动重建');
    assert.strictEqual(destroyed.includes('m1'), true, '第 4 次应销毁已死视图');
    assert.strictEqual(problemsSet.length, 1);
    assert.strictEqual(problemsSet[0][0], 'm1');
    assert.strictEqual(problemsSet[0][1].kind, 'crash', '第 4 次应置 kind:crash 问题页');
  });

  // 8 (B-1). retryNow 处理 kind:'crash' 必须走 viewStarting 单飞锁并提前 refresh，防双击双视图与抢跑 loadURL
  await test('8 (B-1). retryNow 单飞锁防并发双视图、提前 refresh 且不抢在 fingerprint.attach 前裸跑 loadURL', async () => {
    const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
    const rStart = mainSrc.indexOf('async function retryNow(id)');
    const rEnd = mainSrc.indexOf('\n// ---------- 页面加载完却一直空白', rStart);
    const sStart = mainSrc.indexOf('const viewStarting = new Map();');
    const sEnd = mainSrc.indexOf('\n// 主进程看到的轻量模式状态', sStart);
    assert.ok(rStart > 0 && rEnd > rStart && sStart > 0 && sEnd > sStart, '未找到 retryNow 或 startAccount 定义');

    const acc = { id: 'c1', name: 'CrashAcc', mode: 'web' };
    const views = new Map();
    const problems = new Map([['c1', { kind: 'crash', title: 't', short: 's', text: 'x' }]]);
    const events = [];
    let createCalls = 0;
    let loadUrlCalls = 0;
    let resolveProxy;
    let resolveFingerprint;

    const snippet = `${mainSrc.slice(sStart, sEnd)}\n${mainSrc.slice(rStart, rEnd)}\n({ retryNow, startAccount, viewStarting })`;
    const { retryNow, viewStarting } = vm.runInContext(snippet, vm.createContext({
      Set, Map, Promise,
      findAcc: (id) => (id === 'c1' ? acc : null),
      isParked: () => false,
      isLite: () => false,
      clearRetry: () => {},
      openEditor: () => {},
      startLite: () => {},
      problems,
      views,
      TEAM_PROXY_PROBLEM: { kind: 'teamProxy' },
      hangGuard: { resetCrashes: (id) => events.push(`resetCrashes:${id}`) },
      destroyView: (id) => { views.delete(id); events.push(`destroyView:${id}`); },
      refresh: () => events.push(`refresh:hasProblem=${problems.has('c1')}`),
      setProblem: (id, p) => { problems.set(id, p); events.push(`setProblem:${id}`); },
      reconnect: (id) => { loadUrlCalls += 1; events.push(`reconnect:${id}`); },
      createView: async (a) => {
        createCalls += 1;
        events.push(`createView:start:${createCalls}`);
        await new Promise((r) => { resolveProxy = r; });
        const wc = { isDestroyed: () => false, loadURL: () => { loadUrlCalls += 1; return Promise.resolve(); } };
        views.set(a.id, { webContents: wc });
        events.push('views:set');
        await new Promise((r) => { resolveFingerprint = r; });
        events.push('fingerprint:attached');
        return views.get(a.id);
      },
    }));

    // 场景 1：第 1 次点击进入 proxy.apply 期间立刻双击，绝不能并发创建第 2 个 view，且必须已提前 refresh 清掉 problem
    const p1 = retryNow('c1');
    await flush();
    assert.strictEqual(createCalls, 1, '第 1 次点击应启动 createView');
    assert.strictEqual(viewStarting.has('c1'), true, '重建期间必须持有 viewStarting 单飞锁');
    assert.ok(events.includes('refresh:hasProblem=false'), '清掉 problem 后、等待 createView 完成前必须立即 refresh()');

    const p2 = retryNow('c1'); // 在 proxy.apply 期间双击
    await flush();
    assert.strictEqual(createCalls, 1, 'proxy.apply 期间双击不能并发创建第 2 个 view');

    // 场景 2：proxy.apply 完成、views.set 已执行，但 fingerprint.attach 尚未完成时再次点击，绝不能穿透到 reconnect/loadURL
    resolveProxy();
    await flush();
    assert.strictEqual(views.has('c1'), true);
    const p3 = retryNow('c1');
    await flush();
    assert.strictEqual(loadUrlCalls, 0, 'fingerprint.attach 完成前再次点击绝不能穿透裸跑 loadURL');
    assert.strictEqual(createCalls, 1, '仍只能有 1 个 view，零孤儿视图');

    resolveFingerprint();
    await Promise.all([p1, p2, p3]);
    assert.strictEqual(viewStarting.has('c1'), false, '重建完成后必须释放 viewStarting 锁');
  });

  // 9 (I-1). 连接记录中文映射 hung / crash_stop、卡死自愈不双写 crash、第 4 次停刷不写失实文案且不混入 24h 网络掉线次数
  await test('9 (I-1). 连接记录映射 hung/crash_stop、卡死自愈不双写 crash、停刷不计入 24h 网络掉线', async () => {
    const shellSrc = fs.readFileSync(path.join(root, 'src/shell/shell.js'), 'utf8');
    const netStart = shellSrc.indexOf('const NET_TEXT = {');
    const netEnd = shellSrc.indexOf('function fmtDur(ms)', netStart);
    assert.ok(netStart > 0 && netEnd > netStart, '未找到 shell.js NET_TEXT');
    const { NET_TEXT } = vm.runInContext(`${shellSrc.slice(netStart, netEnd)}\n({ NET_TEXT })`, vm.createContext({
      fmtDur: (ms) => `${ms}ms`,
    }));
    assert.strictEqual(typeof NET_TEXT.hung, 'function', 'NET_TEXT 必须映射 hung');
    assert.strictEqual(typeof NET_TEXT.crash_stop, 'function', 'NET_TEXT 必须映射 crash_stop');
    assert.ok(!/hung|crash/i.test(NET_TEXT.hung({})), `hung 文案不能暴露裸英文：${NET_TEXT.hung({})}`);
    assert.ok(!/hung|crash/i.test(NET_TEXT.crash_stop({})), `crash_stop 文案不能暴露裸英文：${NET_TEXT.crash_stop({})}`);
    assert.ok(!/已自动重新打开/.test(NET_TEXT.crash_stop({})), `crash_stop 不能写失实「已自动重新打开」：${NET_TEXT.crash_stop({})}`);
    assert.ok(/hung/.test(shellSrc.slice(netStart, shellSrc.indexOf('function quickTiles', netStart)))
      && /crash_stop/.test(shellSrc.slice(netStart, shellSrc.indexOf('function quickTiles', netStart))),
      '连接记录列表标红判断必须纳入 hung 与 crash_stop');

    // 验证 main.js trackNet 不将 kind:'crash' 写成网络 down（不产生「连不上（crash）」也不计入 24h 网络掉线）
    const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
    const tnStart = mainSrc.indexOf('function trackNet()');
    const tnEnd = mainSrc.indexOf('\n// ---------- 断线提醒', tnStart);
    const netEvents = [];
    const problems = new Map([['n1', { kind: 'crash' }]]);
    const { trackNet } = vm.runInContext(`${mainSrc.slice(tnStart, tnEnd)}\n({ trackNet })`, vm.createContext({
      Map, Date, console: { warn() {} },
      netLog: {},
      netLastSeen: new Map(),
      visibleAccounts: () => [{ id: 'n1' }],
      problems,
      loginStates: new Map(),
      problemCode,
      netEvent: (id, kind, extra) => netEvents.push({ id, kind, ...(extra || {}) }),
    }));
    trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'down'), false, `kind:'crash' 绝不能写入网络 down 事件（实际 ${JSON.stringify(netEvents)}）`);

    // 验证 main.js render-process-gone：卡死自愈只记 1 条 hung 不双写 crash；第 4 次停刷记 crash_stop 不写 crash
    const { createHangGuard } = require('../src/hang-guard');
    const rpgStart = mainSrc.indexOf("wc.on('render-process-gone'");
    const rpgEnd = mainSrc.indexOf('\n  });\n', rpgStart) + 6;
    const rpgCode = mainSrc.slice(rpgStart, rpgEnd);
    let now = 5_000_000;
    const logged = [];
    const accObj = { id: 'r1', name: 'LogAcc' };
    const wcObj = makeFakeWc(() => {});
    let rpgHandler = null;
    wcObj.on = (ev, fn) => { if (ev === 'render-process-gone') rpgHandler = fn; };
    const viewObj = { webContents: wcObj };
    const guard = createHangGuard({
      now: () => now,
      isDownloading: () => false,
      isCurrentWc: (id, w) => id === 'r1' && w === wcObj,
      onHung: () => {},
      onCrashed: () => {},
    });
    vm.runInContext(rpgCode, vm.createContext({
      wc: wcObj, acc: accObj, view: viewObj,
      accounts: [accObj],
      isParked: () => false,
      views: new Map([['r1', viewObj]]),
      rebuilding: new Set(),
      hangGuard: guard,
      netEvent: (id, kind, extra) => logged.push({ id, kind, ...(extra || {}) }),
      console: { warn() {} },
      destroyView: () => {},
      createView: async () => {},
      startAccount: async () => {},
      refresh: () => {},
      setProblem: () => {},
      setTimeout: () => 1,
    }));
    // 1) 卡死触发强杀 -> render-process-gone（第 1 次重建）：只能记 hung，不能双写 crash
    guard.onTimeout('r1', 'loginState', wcObj);
    now += 30_000;
    guard.onTimeout('r1', 'readOpenChat', wcObj);
    now += 35_000;
    guard.onTimeout('r1', 'loginState', wcObj);
    rpgHandler({}, { reason: 'killed' });
    assert.deepStrictEqual(logged.map((e) => e.kind), ['hung'], `卡死自愈只能记 1 条 hung，不能双写 crash（实际 ${JSON.stringify(logged)}）`);

    // 2) 再正常崩溃 2 次（第 2、3 次重建）-> 记 crash；第 4 次停刷 -> 记 crash_stop，不写失实 crash
    logged.length = 0;
    rpgHandler({}, { reason: 'crashed' });
    rpgHandler({}, { reason: 'crashed' });
    rpgHandler({}, { reason: 'crashed' });
    assert.deepStrictEqual(logged.map((e) => e.kind), ['crash', 'crash', 'crash_stop'],
      `第 2/3 次应记 crash，第 4 次停刷应记 crash_stop（实际 ${JSON.stringify(logged)}）`);
  });

  // 10 (I-2). 旧 wc 晚到退出与停号/删号后退出均被忽略；parkAccount/removeAccount 彻底清理 hangGuard
  await test('10 (I-2). 旧 wc 晚到退出与停号/删号退出被忽略，parkAccount 彻底清理 hangGuard', async () => {
    const { createHangGuard } = require('../src/hang-guard');
    let now = 6_000_000;
    const crashed = [];
    const wcOld = makeFakeWc(() => {});
    const wcNew = makeFakeWc(() => {});
    const activeWc = new Map([['s1', wcNew]]);
    const guard = createHangGuard({
      now: () => now,
      isDownloading: () => false,
      isCurrentWc: (id, w) => activeWc.get(id) === w,
      onCrashed: (id) => crashed.push(id),
    });

    // 直接测试 hangGuard.onRenderProcessGone：旧 wc 晚到必须返回 ignore，不记 crashed 也不污染新 wc 限频
    const staleVerdict = guard.onRenderProcessGone('s1', wcOld);
    assert.strictEqual(staleVerdict.action, 'ignore', `旧 wc 晚到应返回 ignore，实际 ${JSON.stringify(staleVerdict)}`);
    assert.strictEqual(crashed.length, 0, '旧 wc 晚到不能误报 crashed');

    // 验证 main.js render-process-gone 入口守卫：旧 view / 已停号 / 已删号一律直接忽略，不盖新视图 C3 错误页
    const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
    const rpgStart = mainSrc.indexOf("wc.on('render-process-gone'");
    const rpgEnd = mainSrc.indexOf('\n  });\n', rpgStart) + 6;
    const rpgCode = mainSrc.slice(rpgStart, rpgEnd);
    const accObj = { id: 's1', name: 'StaleAcc' };
    const oldView = { webContents: wcOld };
    const newView = { webContents: wcNew };
    let rpgHandler = null;
    wcOld.on = (ev, fn) => { if (ev === 'render-process-gone') rpgHandler = fn; };
    let parked = false;
    let accList = [accObj];
    const views = new Map([['s1', newView]]); // 当前已切到 newView
    const problemsSet = [];
    const netEvents = [];
    let guardCalls = 0;
    vm.runInContext(rpgCode, vm.createContext({
      wc: wcOld, acc: accObj, view: oldView,
      get accounts() { return accList; },
      isParked: () => parked,
      views,
      rebuilding: new Set(),
      hangGuard: { onRenderProcessGone: () => { guardCalls += 1; return { action: 'stop', count: 4, wasHungKill: false }; } },
      netEvent: (id, kind) => netEvents.push([id, kind]),
      console: { warn() {} },
      destroyView: () => {},
      createView: async () => {},
      startAccount: async () => {},
      refresh: () => {},
      setProblem: (id, p) => problemsSet.push([id, p]),
      setTimeout: () => 1,
    }));
    // 1) views 已换成 newView，旧 view 晚到退出
    rpgHandler({}, { reason: 'crashed' });
    assert.strictEqual(guardCalls, 0, '旧 view 晚到退出不能进入 onRenderProcessGone');
    assert.strictEqual(problemsSet.length, 0, '旧 view 晚到退出不能覆盖新视图 C3 错误页');
    assert.strictEqual(netEvents.length, 0, '旧 view 晚到退出不能写连接记录');
    // 2) 停号后退出
    views.set('s1', oldView);
    parked = true;
    rpgHandler({}, { reason: 'crashed' });
    assert.strictEqual(guardCalls, 0, '停号后 render-process-gone 必须忽略');
    // 3) 删号后退出
    parked = false;
    accList = [];
    rpgHandler({}, { reason: 'crashed' });
    assert.strictEqual(guardCalls, 0, '删号后 render-process-gone 必须忽略');

    // 验证 parkAccount(acc) 调用 hangGuard.forget(acc.id)
    const parkStart = mainSrc.indexOf('function parkAccount(acc)');
    const parkEnd = mainSrc.indexOf('\n// 重新显示并启动', parkStart);
    assert.ok(parkStart > 0 && parkEnd > parkStart);
    const parkSrc = mainSrc.slice(parkStart, parkEnd);
    assert.ok(/hangGuard\.forget\(acc\.id\)/.test(parkSrc), 'parkAccount 必须调用 hangGuard.forget(acc.id) 清理状态');
  });

  // 11 (I-3). noteResume 清空睡前计数、宽限期/下载期不累加超时计数、st.killing 超 30s 自动解锁
  await test('11 (I-3). noteResume 清空睡前 hangState、宽限期/下载期不累加、killing 超 30s 自动解锁', async () => {
    const { createHangGuard } = require('../src/hang-guard');
    let now = 7_000_000;
    const downloading = new Set();
    const hungEvents = [];
    const wc1 = makeFakeWc(() => {});
    const guard = createHangGuard({
      now: () => now,
      isDownloading: (id) => downloading.has(id),
      isCurrentWc: () => true,
      onHung: (id) => hungEvents.push(id),
    });

    // 11a. 睡前已有 2 次跨调用方超时（跨度 >60s），休眠唤醒 noteResume 后，宽限期刚过单点超时绝不能误杀
    guard.onTimeout('r1', 'loginState', wc1);
    now += 40_000;
    guard.onTimeout('r1', 'readOpenChat', wc1);
    now += 25_000;
    guard.noteResume(); // 休眠唤醒
    now += 30_000; // 宽限期内超时：不应累加
    guard.onTimeout('r1', 'readChatPeer', wc1);
    now += 31_000; // 刚过 60s 宽限期，发生单点超时
    guard.onTimeout('r1', 'loginState', wc1);
    assert.strictEqual(wc1.crashCalls, 0, '睡前计数应在 noteResume 时清空且宽限期内不累加，宽限期刚过单点超时不能误杀');
    assert.strictEqual(hungEvents.length, 0);

    // 11b. 下载期间连续超时不累加计数，下载一结束单点超时不误杀
    const wc2 = makeFakeWc(() => {});
    downloading.add('r2');
    guard.onTimeout('r2', 'loginState', wc2);
    now += 35_000;
    guard.onTimeout('r2', 'readOpenChat', wc2);
    now += 35_000;
    guard.onTimeout('r2', 'readChatPeer', wc2);
    downloading.delete('r2');
    now += 1_000;
    guard.onTimeout('r2', 'loginState', wc2);
    assert.strictEqual(wc2.crashCalls, 0, '下载期间超时不能累加，下载刚结束单点超时不能误杀');

    // 11c. st.killing 在 render-process-gone 丢失且超过 30s 后自动解锁，恢复卡死检测能力
    const wc3 = makeFakeWc(() => {});
    guard.onTimeout('r3', 'loginState', wc3);
    now += 30_000;
    guard.onTimeout('r3', 'readOpenChat', wc3);
    now += 35_000;
    guard.onTimeout('r3', 'loginState', wc3);
    assert.strictEqual(wc3.crashCalls, 1, '首次应触发强杀');
    // 29s 内仍在 killing 锁内，不重入
    now += 29_000;
    guard.onTimeout('r3', 'loginState', wc3);
    assert.strictEqual(wc3.crashCalls, 1, '30s 内不能重入');
    // 超过 30s（共 31s）未收到 render-process-gone：自动解锁后重新满足 60s/3次/2调用方应能再次强杀
    now += 2_000;
    guard.onTimeout('r3', 'loginState', wc3); // 新第 1 次
    now += 30_000;
    guard.onTimeout('r3', 'readOpenChat', wc3); // 新第 2 次
    now += 35_000;
    guard.onTimeout('r3', 'loginState', wc3); // 新第 3 次（跨度 65s）
    assert.strictEqual(wc3.crashCalls, 2, 'st.killing 超过 30s 后应自动解锁并允许重新自愈');
  });

  // 7. team/index.js EVENT_KINDS 放行 crashed / hung / blind 且 detail 留空
  await test('7. team/index.js EVENT_KINDS 放行 crashed / hung / blind 且 detail 留空', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-team-ev-'));
    try {
      const team = new TeamSync({
        dir,
        encrypt: (s) => s,
        decrypt: (s) => s,
        now: () => 1700000000000,
        timers: { setTimeout: () => 1, clearTimeout: () => {} },
        hooks: {
          accounts: () => [],
          statusOf: () => ({ state: 'ready', unread: 0 }),
          save: () => {},
          createSeat: () => {},
          onState: () => {},
        },
      });
      team.state.token = 'tok';
      team.state.server = 'https://laicrm.com';
      const acc = { id: 't1', teamId: 'seat-1', teamHidden: false };
      team.recordEvent(acc, 'crashed', 'US');
      team.recordEvent(acc, 'hung', 'DE');
      team.recordEvent(acc, 'blind', 'secret detail');
      team.recordEvent(acc, 'exit_changed', 'DE');
      team.recordEvent(acc, 'not_allowed', 'DE');
      assert.deepStrictEqual(
        team.state.events.map((e) => ({ kind: e.kind, detail: e.detail })),
        [
          { kind: 'crashed', detail: '' },
          { kind: 'hung', detail: '' },
          { kind: 'blind', detail: '' },
          { kind: 'exit_changed', detail: 'DE' },
        ],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(failures ? `\n共 ${failures} 项失败` : '\ncheck-timeout-hang 全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
