// 「待回复」网页号首屏唯一同名秒切（C5 / #36）纯 Node 单测：U1–U23（U23 是「搜索」的第二个开法）。
// 用法：node scripts/check-quick-open.js（亦由 scripts/check-unreplied.js 自动串联运行）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { Unreplied, createUnrepliedOpener, quickKeyOf } = require('../src/unreplied');
const {
  createQuickOpen,
  QUICK_SCAN_MS,
  QUICK_SHOW_MS,
  QUICK_STABLE_MS,
  QUICK_DOWN_UP_MS,
  QUICK_VERIFY_MS,
  QUICK_TOTAL_MS,
} = require('../src/quick-open');
const waPage = require('../src/wa-page');

const ROOT = path.join(__dirname, '..');

function walkJs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// 假时钟：wait(ms) 返回可取消的定时器 Promise；若调用方在微任务内取消，则不推进虚拟时间
function makeClock(start = 1_000_000) {
  let t = start;
  const timers = [];
  let pumping = false;
  const pump = () => {
    if (pumping) return;
    pumping = true;
    setImmediate(() => {
      pumping = false;
      while (timers.length) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (next.canceled) continue;
        t = Math.max(t, next.at);
        next.resolve();
        // 让出给刚触发的微任务链，以便 .finally(() => cancel()) 立即取消已完成的超时器
        if (timers.length) pump();
        return;
      }
    });
  };
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
    wait: (ms) => {
      const entry = { at: t + Math.max(0, ms), canceled: false, resolve: null };
      const p = new Promise((resolve) => { entry.resolve = resolve; });
      p.cancel = () => { entry.canceled = true; };
      timers.push(entry);
      pump();
      return p;
    },
  };
}

// 可控步进时钟：按到期时间有序触发，支持 cancel()，供并发测试（如 U9）精确插队
function makeGateClock(start = 1_000_000) {
  let t = start;
  const waiters = [];
  return {
    now: () => t,
    wait: (ms) => {
      const entry = { at: t + Math.max(0, ms), canceled: false, resolve: null };
      const p = new Promise((resolve) => { entry.resolve = resolve; });
      p.cancel = () => { entry.canceled = true; };
      waiters.push(entry);
      return p;
    },
    stepOne: async () => {
      for (let k = 0; k < 5; k += 1) await Promise.resolve();
      while (waiters.length) {
        waiters.sort((a, b) => a.at - b.at);
        const w = waiters.shift();
        if (w.canceled) continue;
        t = Math.max(t, w.at);
        w.resolve();
        for (let k = 0; k < 5; k += 1) await Promise.resolve();
        return true;
      }
      return false;
    },
    flushAll: async () => {
      for (let i = 0; i < 200; i += 1) {
        const stepped = await (async () => {
          for (let k = 0; k < 5; k += 1) await Promise.resolve();
          while (waiters.length) {
            waiters.sort((a, b) => a.at - b.at);
            const w = waiters.shift();
            if (w.canceled) continue;
            t = Math.max(t, w.at);
            w.resolve();
            for (let k = 0; k < 5; k += 1) await Promise.resolve();
            return true;
          }
          return false;
        })();
        if (!stepped) break;
      }
    },
  };
}

function makeHarness(overrides = {}) {
  const clock = overrides.clock || makeClock();
  const store = new Unreplied({ now: () => 1_763_480_000_000 });
  const baseSince = 1_763_480_000_000 - 3 * 3600_000;
  store.acc('w1').set('Sophie Martin', { name: 'Sophie Martin', since: baseSince, hits: 2, sig: '10:00', unread: 1, dismissed: false });
  store.acc('w1').set('‪+44 7700 900123‬', { name: '‪+44 7700 900123‬', digits: '447700900123', since: baseSince, hits: 2, sig: '09:00', unread: 2, dismissed: false });
  store.acc('w1').set('Hans Becker', { name: 'Hans Becker', digits: '491512345678', since: baseSince, hits: 2, sig: '08:00', unread: 1, dismissed: false });
  store.ingestLite('l1', [{ jid: '4915112345678@s.whatsapp.net', name: 'Lena Fischer', group: false, me: false, wait: Math.floor(baseSince / 1000), ts: 1 }]);

  const calls = [];
  const mouse = [];
  const logs = [];
  const state = {
    locked: false,
    activeId: 'w1',
    page: 'unreplied',
    waViewVisible: false,
    viewShown: true,
    zoom: 1,
    bounds: { x: 0, y: 0, width: 1000, height: 700 },
    loading: false,
    destroyed: false,
    beforePeer: { title: 'Someone Else', chat: '1111111111@c.us' },
    peers: [],
    scans: [],
    lookup: '',
    compose: { box: true, empty: true },
    openResult: { result: 'opened' },
  };
  const wc = {
    isDestroyed: () => state.destroyed,
    isLoading: () => state.loading,
    getZoomFactor: () => state.zoom,
    sendInputEvent: (ev) => {
      if (overrides.onSendInputEvent) return overrides.onSendInputEvent(ev);
      mouse.push(ev);
    },
  };
  let scanIdx = 0;
  let peerIdx = 0;

  const quickOpen = createQuickOpen({
    scan: async (w, key) => {
      calls.push(['scan', key]);
      if (overrides.scan) return overrides.scan(w, key, scanIdx++, state);
      const item = state.scans[Math.min(scanIdx, state.scans.length - 1)];
      scanIdx += 1;
      return typeof item === 'function' ? item(w, key) : item;
    },
    readChatPeer: async (w) => {
      calls.push(['verifyPeer']);
      if (overrides.verifyPeer) return overrides.verifyPeer(w, peerIdx++, state);
      if (!state.peers.length) return state.beforePeer;
      const item = state.peers[Math.min(peerIdx, state.peers.length - 1)];
      peerIdx += 1;
      return typeof item === 'function' ? item(w) : item;
    },
    ...(overrides.useDefaultSendMouse ? {} : {
      sendMouse: overrides.sendMouse || ((w, ev) => {
        if (w && !w.isDestroyed()) mouse.push(ev);
      }),
    }),
    viewBounds: () => state.bounds,
    activeId: () => state.activeId,
    viewShown: (id) => state.viewShown && state.activeId === id && !state.locked,
    locked: () => state.locked,
    webContents: () => (state.destroyed ? null : wc),
    wait: clock.wait,
    now: clock.now,
    log: (id, code) => { logs.push([id, code]); },
    ...(overrides.beforeSecondScan ? { beforeSecondScan: overrides.beforeSecondScan } : {}),
  });

  const opener = createUnrepliedOpener({
    store: () => overrides.store || store,
    findAcc: (id) => ({ w1: { id: 'w1', mode: 'web' }, l1: { id: 'l1', mode: 'lite' } })[id] || null,
    isLite: (a) => a.mode === 'lite',
    locked: () => state.locked,
    ...(overrides.trackActiveId ? { activeId: () => state.activeId } : {}),
    webContents: () => (state.destroyed ? null : wc),
    waPage: {
      readChatPeer: async () => (overrides.readChatPeer ? overrides.readChatPeer(state) : state.beforePeer),
      // 搜索的开法和 main.js 的 searchOpener 一样：查号码的这一步不读页面，直接说查不到（记下被调过）
      lookupPeerPhone: overrides.searchStyle ? async (_wc, { title }) => { calls.push(['lookupStub', title]); return { digits: '' }; } : async (_wc, { title }) => {
        calls.push(['lookupPeerPhone', title]);
        if (overrides.lookupPeerPhone) return overrides.lookupPeerPhone(title, state);
        return { digits: state.lookup };
      },
      composeState: async () => { calls.push(['composeState']); return state.compose; },
    },
    activate: async (id) => {
      calls.push(['activate', id]);
      state.page = 'account';
      state.waViewVisible = true;
    },
    ...(overrides.searchStyle ? {} : { restoreUnreplied: () => {
      calls.push(['restoreUnreplied']);
      state.page = 'unreplied';
      state.waViewVisible = false;
    } }),
    liteOpen: (id, jid) => { calls.push(['liteOpen', id, jid]); },
    openNumber: async (id, digits) => { calls.push(['openNumber', id, digits]); return state.openResult; },
    onDigits: () => { calls.push(['onDigits']); },
    ...(overrides.noQuickOpen ? {} : { quickOpen }),
  });

  return { clock, store, state, wc, calls, mouse, logs, opener, quickOpen };
}

const okScan = (extra = {}) => ({ ok: true, x: 180.4, y: 112.6, iw: 1000, ih: 700, top: 84, h: 72, idx: 0, ...extra });

const runPromise = (async () => {
  // 常量核验
  assert.strictEqual(QUICK_SCAN_MS, 800);
  assert.strictEqual(QUICK_SHOW_MS, 300);
  assert.strictEqual(QUICK_STABLE_MS, 120);
  assert.strictEqual(QUICK_DOWN_UP_MS, 40);
  assert.strictEqual(QUICK_VERIFY_MS, 1500);
  assert.strictEqual(QUICK_TOTAL_MS, 2500);

  // U1: 唯一同名、缩放 1、点后第 2 次读到目标
  {
    const h = makeHarness();
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [{ title: 'Someone Else', chat: '111@c.us' }, { title: 'Sophie Martin', chat: '33611111111@c.us' }];
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'opened', via: 'click' }, 'U1: 秒切返回 opened + via:click');
    assert.deepStrictEqual(h.mouse, [
      { type: 'mouseMove', x: 180, y: 113 },
      { type: 'mouseDown', x: 180, y: 113, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 180, y: 113, button: 'left', clickCount: 1 },
    ], 'U1: 恰好 move/down/up 各一次且坐标取整');
    assert(!h.calls.some(([c]) => ['lookupPeerPhone', 'composeState', 'openNumber'].includes(c)), 'U1: 未调用旧路径');
  }

  // U2: 缩放 1.25，bounds 与 iw*1.25 一致
  {
    const h = makeHarness();
    h.state.zoom = 1.25;
    h.state.bounds = { x: 0, y: 0, width: 1000, height: 700 };
    h.state.scans = [okScan({ x: 120, y: 80, iw: 800, ih: 560 }), okScan({ x: 120, y: 80, iw: 800, ih: 560 })];
    h.state.peers = [{ title: 'Sophie Martin', chat: '33611111111@c.us' }];
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'opened', via: 'click' }, 'U2: 缩放 1.25 秒切成功');
    assert.strictEqual(h.mouse[0].x, Math.round(120 * 1.25), 'U2: x 按 zoom 换算');
    assert.strictEqual(h.mouse[0].y, Math.round(80 * 1.25), 'U2: y 按 zoom 换算');
  }

  // U3: 缩放与 bounds 不一致（差 > 2）→ 0 事件，走旧路径
  {
    const h = makeHarness();
    h.state.zoom = 1.25;
    h.state.bounds = { x: 0, y: 0, width: 1010, height: 700 };
    h.state.scans = [okScan({ iw: 800, ih: 560 }), okScan({ iw: 800, ih: 560 })];
    h.state.lookup = '33611111111';
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'opened' }, 'U3: 回退旧路径打开');
    assert.strictEqual(h.mouse.length, 0, 'U3: 缩放不一致时 0 事件');
    assert.deepStrictEqual(
      h.calls.filter(([c]) => ['lookupPeerPhone', 'composeState', 'openNumber'].includes(c)),
      [['lookupPeerPhone', 'Sophie Martin'], ['composeState'], ['openNumber', 'w1', '33611111111']],
      'U3: 旧路径调用序列一致',
    );
  }

  // U4: 扫描 none → 0 事件，旧路径，activate 只调 1 次（act 去重）
  {
    const h = makeHarness();
    h.state.scans = [{ ok: false, reason: 'none' }];
    h.state.lookup = '33611111111';
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'opened' }, 'U4: 回退打开');
    assert.strictEqual(h.mouse.length, 0, 'U4: 0 事件');
    assert.strictEqual(h.calls.filter(([c]) => c === 'activate').length, 1, 'U4: activate 去重只调 1 次');
  }

  // U5: 各种失败原因逐个 → 0 事件，走旧路径
  for (const reason of ['dup', 'group', 'filtered', 'not_top', 'dialog', 'covered', 'offscreen', 'no_title', 'loading', 'no_list']) {
    const h = makeHarness();
    h.state.scans = [{ ok: false, reason }];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'opened' }, `U5(${reason}): 回退旧路径打开`);
    assert.strictEqual(h.mouse.length, 0, `U5(${reason}): 0 事件`);
    assert(h.calls.some(([c]) => c === 'openNumber'), `U5(${reason}): 走了 openNumber`);
  }

  // U6: 双采样 top 差 3px → 0 事件，unstable 回退
  {
    const h = makeHarness();
    h.state.scans = [okScan({ top: 84 }), okScan({ top: 87 })];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'opened' }, 'U6: 不稳定时回退旧路径');
    assert.strictEqual(h.mouse.length, 0, 'U6: 0 事件');
    assert(h.logs.some(([, c]) => c === 'quick:unstable'), 'U6: 日志记录 quick:unstable');
  }

  // U7: 两次扫描之间 locked() 变真 → 0 事件，gone，不调 openNumber
  {
    const h = makeHarness({
      beforeSecondScan: () => { h.state.locked = true; },
    });
    h.state.scans = [okScan(), okScan()];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'gone' }, 'U7: 锁屏中断返回 gone');
    assert.strictEqual(h.mouse.length, 0, 'U7: 0 事件');
    assert(!h.calls.some(([c]) => c === 'openNumber'), 'U7: 不调 openNumber');
  }

  // U8: 两次扫描之间 activeId 变成别的号 → 0 事件，busy，不回退
  {
    const h = makeHarness({
      beforeSecondScan: () => { h.state.activeId = 'w2'; },
    });
    h.state.scans = [okScan(), okScan()];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'busy' }, 'U8: 切号中断返回 busy');
    assert.strictEqual(h.mouse.length, 0, 'U8: 0 事件');
    assert(!h.calls.some(([c]) => c === 'openNumber'), 'U8: 不回退 openNumber');
  }

  // U8b: 激活后首次扫描前 activeId 不是目标（例如编辑页点取消）→ fallback，0 事件
  {
    const h = makeHarness();
    h.state.activeId = 'other';
    h.state.scans = [okScan(), okScan()];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'opened' }, 'U8b: 激活后未切过去走 fallback');
    assert.strictEqual(h.mouse.length, 0, 'U8b: 0 事件');
    assert(!h.calls.some(([c]) => c === 'scan'), 'U8b: 未切过去不扫描');
  }

  // U9: 验真中第二次 open() 进来（gen 变化）→ 第一次立刻返回 busy 且不再读页面，第二次正常完成
  {
    const clock = makeGateClock();
    let verifyCallsForFirst = 0;
    let verifyCallsForSecond = 0;
    let activeTarget = 'first';
    const h = makeHarness({
      clock,
      scan: async (_wc, key) => (key === 'name:sophie martin' ? okScan({ idx: 0 }) : okScan({ idx: 2, top: 228, y: 256 })),
      verifyPeer: async () => {
        if (activeTarget === 'first') {
          verifyCallsForFirst += 1;
          return { title: 'Someone Else', chat: '111@c.us' };
        }
        verifyCallsForSecond += 1;
        return { title: 'Hans Becker', chat: '491512345678@c.us' };
      },
    });
    const p1 = h.opener.open('w1', 'Sophie Martin');
    // 推进到第一次进入验真循环并读过一次 peer
    for (let i = 0; i < 10 && verifyCallsForFirst < 1; i += 1) await clock.stepOne();
    assert.strictEqual(verifyCallsForFirst, 1, 'U9: 第一次已进入验真并读了 1 次');
    activeTarget = 'second';
    const p2 = h.opener.open('w1', 'Hans Becker');
    await clock.flushAll();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepStrictEqual(r1, { result: 'busy' }, 'U9: 第一次被新点击打断返回 busy');
    assert.deepStrictEqual(r2, { result: 'opened', via: 'click' }, 'U9: 第二次正常秒切成功');
    assert.strictEqual(verifyCallsForFirst, 1, 'U9: 第一次被打断后不再读页面');
    assert.strictEqual(verifyCallsForSecond, 1, 'U9: 第二次验真成功');
  }

  // U10: 点击被吞（顶栏一直是 before）→ 1500ms 后回退，调用 openNumber，事件只有 1 组
  {
    const h = makeHarness();
    const t0 = h.clock.now();
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [{ title: 'Someone Else', chat: '111@c.us' }];
    const res = await h.opener.open('w1', 'Hans Becker');
    const elapsed = h.clock.now() - t0;
    assert.deepStrictEqual(res, { result: 'opened' }, 'U10: 验真超时回退旧路径打开');
    assert.strictEqual(h.mouse.length, 3, 'U10: 绝不点第二次（仅 1 组 move/down/up）');
    assert(elapsed >= QUICK_VERIFY_MS, `U10: 应等到验真超时（elapsed=${elapsed}）`);
    assert(h.calls.some(([c]) => c === 'openNumber'), 'U10: 回退调用了 openNumber');
  }

  // U11: 点后连续 2 次读到第三方标题 → 立即 wrong_chat 回退，不再发任何事件，日志无客户隐私
  {
    const h = makeHarness();
    const t0 = h.clock.now();
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [
      { title: 'Wrong Stranger', chat: '9999999999@c.us' },
      { title: 'Wrong Stranger', chat: '9999999999@c.us' },
    ];
    const res = await h.opener.open('w1', 'Hans Becker');
    const elapsed = h.clock.now() - t0;
    assert.deepStrictEqual(res, { result: 'opened' }, 'U11: wrong_chat 回退旧路径打开');
    assert.strictEqual(h.mouse.length, 3, 'U11: 不再发第二次点击');
    assert(elapsed < QUICK_VERIFY_MS, `U11: 连续 2 次第三方应提前结束验真（elapsed=${elapsed}）`);
    assert(h.logs.some(([, c]) => c === 'quick:wrong'), 'U11: 日志记 quick:wrong');
    assert(!JSON.stringify(h.logs).includes('Wrong Stranger') && !JSON.stringify(h.logs).includes('Hans'), 'U11: 日志零客户隐私');
  }

  // U12: force === true → 不调 scan，直接走旧路径
  {
    const h = makeHarness();
    h.state.scans = [okScan(), okScan()];
    const res = await h.opener.open('w1', 'Hans Becker', true);
    assert.deepStrictEqual(res, { result: 'opened' }, 'U12: force=true 走旧路径');
    assert(!h.calls.some(([c]) => c === 'scan'), 'U12: force=true 不调 scan');
    assert.strictEqual(h.mouse.length, 0, 'U12: 0 事件');
  }

  // U13: scan 永不返回 → 800ms 超时回退，总耗时 ≤ QUICK_TOTAL_MS
  {
    const h = makeHarness({
      scan: () => new Promise(() => {}),
    });
    const t0 = h.clock.now();
    const res = await h.opener.open('w1', 'Hans Becker');
    const elapsed = h.clock.now() - t0;
    assert.deepStrictEqual(res, { result: 'opened' }, 'U13: 扫描卡死按时回退');
    assert.strictEqual(h.mouse.length, 0, 'U13: 0 事件');
    assert(elapsed >= QUICK_SCAN_MS && elapsed <= QUICK_TOTAL_MS, `U13: 超时在 [800, 2500] 内（elapsed=${elapsed}）`);
  }

  // U13b: 激活后短暂 hidden，每 100ms 重扫最多 3 次，第 3 次变可见则成功
  {
    const h = makeHarness();
    h.state.scans = [
      { ok: false, reason: 'hidden' },
      { ok: false, reason: 'hidden' },
      okScan(),
      okScan(),
    ];
    h.state.peers = [{ title: 'Sophie Martin', chat: '33611111111@c.us' }];
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'opened', via: 'click' }, 'U13b: hidden 重扫恢复后成功');
  }

  // U14: quickKeyOf 号码标题与名字标题规则
  {
    const k1 = quickKeyOf('‪+44 7700 900123‬');
    const k2 = quickKeyOf('+44 7700 900123');
    const k3 = quickKeyOf('+447700900123');
    assert.strictEqual(k1, 'tel:447700900123');
    assert.strictEqual(k1, k2);
    assert.strictEqual(k2, k3);
    assert.strictEqual(quickKeyOf('Sophie Martin'), quickKeyOf('sophie  martin'));
    assert.notStrictEqual(quickKeyOf('+44 7700 900123'), quickKeyOf('Sophie Martin'));
  }

  // U15: 轻量号 → 不调 scan
  {
    const h = makeHarness();
    const res = await h.opener.open('l1', '4915112345678@s.whatsapp.net');
    assert.deepStrictEqual(res, { result: 'opened' }, 'U15: 轻量号直接打开');
    assert(!h.calls.some(([c]) => c === 'scan'), 'U15: 轻量号不调 scan');
    assert(h.calls.some(([c]) => c === 'liteOpen'), 'U15: 走 liteOpen');
  }

  // U16 (含 R1 I-2): 点后读到目标标题但 chat 为 @g.us → 2 次采样内快速判 wrong_chat 并记 quick:wrong，绝不傻等 1500ms，不点第二次
  {
    const h = makeHarness();
    const t0 = h.clock.now();
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [
      { title: 'Hans Becker', chat: '120363000001@g.us' },
      { title: 'Hans Becker', chat: '120363000001@g.us' },
    ];
    const res = await h.opener.open('w1', 'Hans Becker');
    const elapsed = h.clock.now() - t0;
    assert.deepStrictEqual(res, { result: 'opened' }, 'U16: 验真遇到 @g.us 拒绝成功并回退');
    assert.strictEqual(h.mouse.length, 3, 'U16: 绝不点第二次');
    assert(elapsed < QUICK_VERIFY_MS, `U16/I-2: 同名群应在 2 次采样内快速判 wrong_chat（elapsed=${elapsed}）`);
    assert(h.logs.some(([, c]) => c === 'quick:wrong'), `U16/I-2: 同名群应记 quick:wrong ${JSON.stringify(h.logs)}`);
    assert(h.calls.some(([c]) => c === 'openNumber'), 'U16: 走了旧路径 openNumber');
  }

  // U17 (含 R1 I-2): 点后读到目标标题、chat/drawerPhone 号码 ≠ digits → 快速判 wrong_chat 记 quick:wrong；pair.pn 匹配则成功
  {
    const h = makeHarness();
    const t0 = h.clock.now();
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [
      { title: 'Hans Becker', chat: '491599999999@c.us' },
      { title: 'Hans Becker', chat: '491599999999@c.us' },
    ];
    const res = await h.opener.open('w1', 'Hans Becker');
    const elapsed = h.clock.now() - t0;
    assert.deepStrictEqual(res, { result: 'opened' }, 'U17: 号码不匹配拒绝成功并回退');
    assert.strictEqual(h.mouse.length, 3, 'U17: 绝不点第二次');
    assert(elapsed < QUICK_VERIFY_MS, `U17/I-2: 同名不同号应快速判 wrong_chat（elapsed=${elapsed}）`);
    assert(h.logs.some(([, c]) => c === 'quick:wrong'), `U17/I-2: 同名不同号应记 quick:wrong ${JSON.stringify(h.logs)}`);
    assert(h.calls.some(([c]) => c === 'openNumber'), 'U17: 走了旧路径 openNumber');

    // I-2 补齐 drawerPhone 号码识别：无 @c.us / pair.pn 时也能识别异号并快速 wrong_chat
    const hDrawer = makeHarness();
    const tD0 = hDrawer.clock.now();
    hDrawer.state.scans = [okScan(), okScan()];
    hDrawer.state.peers = [
      { title: 'Hans Becker', chat: '88888@lid', drawerPhone: '491588888888' },
      { title: 'Hans Becker', chat: '88888@lid', drawerPhone: '491588888888' },
    ];
    const resD = await hDrawer.opener.open('w1', 'Hans Becker');
    const elapsedD = hDrawer.clock.now() - tD0;
    assert.deepStrictEqual(resD, { result: 'opened' }, 'U17c/I-2: drawerPhone 异号回退');
    assert(elapsedD < QUICK_VERIFY_MS, `U17c/I-2: drawerPhone 异号应快速判 wrong_chat（elapsed=${elapsedD}）`);
    assert(hDrawer.logs.some(([, c]) => c === 'quick:wrong'), 'U17c/I-2: drawerPhone 异号记 quick:wrong');

    const h2 = makeHarness();
    h2.state.scans = [okScan(), okScan()];
    h2.state.peers = [{ title: 'Hans Becker', chat: '88888@lid', pair: { pn: '491512345678', lid: '88888@lid' } }];
    const res2 = await h2.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res2, { result: 'opened', via: 'click' }, 'U17b: pair.pn 匹配 digits 时验真通过');
  }

  // U18: quickKeyOf 自包含：vm.runInNewContext 后对 30 个样本与 Node 版本完全一致
  {
    const vmKeyOf = vm.runInNewContext(`(${quickKeyOf.toString()})`, {});
    const samples = [
      '',
      '   ',
      'Sophie Martin',
      'sophie  martin',
      'SOPHIE\u00a0MARTIN',
      '‪+44 7700 900123‬',
      '+44 7700 900123',
      '+447700900123',
      '+1 (415) 555-0134',
      '0049 151 2345678',
      '12345',
      '1234567',
      '123456789012345',
      '1234567890123456',
      'Lukas Müller',
      'Carlos García',
      'Sophie Martin-Lefèvre',
      '\u200eAnna\u200f',
      '\u202a+33 6 12 34 56 78\u202c',
      '\u2066+34 612 345 678\u2069',
      'Client ✨ VIP',
      '  leading and trailing  ',
      'A'.repeat(120),
      'A'.repeat(100),
      'Sophie 2',
      '+44 7700 900123 ext',
      '()-. 1234567',
      '张伟 客户',
      null,
      undefined,
    ];
    assert.strictEqual(samples.length, 30, 'U18: 恰好 30 个样本');
    for (const s of samples) {
      assert.strictEqual(vmKeyOf(s), quickKeyOf(s), `U18: 样本不一致 ${JSON.stringify(s)}`);
    }
  }

  // U19: 防扩散静态检查（遍历 src/**/*.js）
  {
    const files = walkJs(path.join(ROOT, 'src'));
    assert(files.length > 10, 'U19: 应扫描到 src/**/*.js');
    const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');

    const withSendInput = files.filter((f) => fs.readFileSync(f, 'utf8').includes('sendInputEvent')).map(rel);
    // ai-page.js 是 AI 接口点页面的地方（shen 2026-12-29 要 AI 直接操作每个页面），由 check-ai-page.js 查
    assert.deepStrictEqual(withSendInput.sort(), ['src/ai-page.js', 'src/quick-open.js'], `U19: sendInputEvent 仅允许出现在 src/quick-open.js 和 src/ai-page.js，实际：${JSON.stringify(withSendInput)}`);

    const withRequireQuickOpen = files.filter((f) => /require\(['"]\.\/quick-open(?:\.js)?['"]\)/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert.deepStrictEqual(withRequireQuickOpen, ['src/main.js'], `U19: require('./quick-open') 仅允许出现在 src/main.js，实际：${JSON.stringify(withRequireQuickOpen)}`);

    const withRequireAiPage = files.filter((f) => /require\(['"]\.{1,2}\/ai-page(?:\.js)?['"]\)/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert.deepStrictEqual(withRequireAiPage, ['src/main.js'], `U19: require('./ai-page') 仅允许出现在 src/main.js，实际：${JSON.stringify(withRequireAiPage)}`);

    const withQuickOpenProp = files.filter((f) => /\bquickOpen\s*:/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert.deepStrictEqual(withQuickOpenProp, ['src/main.js'], `U19: quickOpen: 仅允许出现在 src/main.js，实际：${JSON.stringify(withQuickOpenProp)}`);

    // 「待回复」和「搜索」两个开法都用 createUnrepliedOpener；quickOpen: 只能注入进这两个参数块，每块一次
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
    const blocks = [];
    for (const m of mainSrc.matchAll(/createUnrepliedOpener\(\{/g)) {
      const openerStart = m.index;
      let depth = 0;
      let openerEnd = -1;
      for (let i = mainSrc.indexOf('{', openerStart); i < mainSrc.length; i += 1) {
        if (mainSrc[i] === '{') depth += 1;
        else if (mainSrc[i] === '}') {
          depth -= 1;
          if (depth === 0) { openerEnd = i; break; }
        }
      }
      assert(openerEnd > openerStart, 'U19: 应定位到 createUnrepliedOpener 参数块结束');
      blocks.push([openerStart, openerEnd]);
    }
    assert.strictEqual(blocks.length, 2, `U19: main.js 应有两个 createUnrepliedOpener({（待回复、搜索），实际 ${blocks.length}`);
    const matches = [...mainSrc.matchAll(/\bquickOpen\s*:/g)];
    assert.strictEqual(matches.length, blocks.length, `U19: main.js 中 quickOpen: 只能出现 ${blocks.length} 次，实际 ${matches.length}`);
    for (const [a, b] of blocks) {
      const inside = matches.filter((m) => m.index > a && m.index < b).length;
      assert.strictEqual(inside, 1, 'U19: 每个 createUnrepliedOpener({ 参数块内恰好一个 quickOpen:');
    }
  }

  // U20: 只读静态检查（QUICK_ROW_CODE 不含任何 P0-6 禁用词）
  {
    const code = waPage.QUICK_ROW_CODE({ key: 'name:x' });
    assert(typeof code === 'string' && code.length > 100, 'U20: QUICK_ROW_CODE 应返回脚本字符串');
    const forbidden = [
      ['.click(', /\.click\s*\(/],
      ['dispatchEvent', /\bdispatchEvent\b/],
      ['scrollTo', /\bscrollTo\b/],
      ['scrollIntoView', /\bscrollIntoView\b/],
      ['scrollTop =', /\bscrollTop\s*=/],
      ['.focus(', /\.focus\s*\(/],
      ['.value =', /\.value\s*=/],
      ['textContent =', /\btextContent\s*=/],
      ['innerHTML', /\binnerHTML\b/],
      ['setAttribute', /\bsetAttribute\b/],
      ['remove(', /\bremove\s*\(/],
      ['executeJavaScript(', /\bexecuteJavaScript\s*\(/],
    ];
    for (const [label, re] of forbidden) {
      assert(!re.test(code), `U20: QUICK_ROW_CODE 严禁包含禁用词 ${JSON.stringify(label)}`);
    }
  }

  // U21 (含 R1 B-1): 从 page==='unreplied' 出发，扫描 none + 输入框有字 → 返回 not_empty 前恢复 page==='unreplied' 且隐藏 WA 视图
  {
    const h = makeHarness();
    h.state.page = 'unreplied';
    h.state.waViewVisible = false;
    h.state.scans = [{ ok: false, reason: 'none' }];
    h.state.compose = { box: true, empty: false };
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'not_empty' }, 'U21: 输入框有字回退返回 not_empty');
    assert.strictEqual(h.calls.filter(([c]) => c === 'activate').length, 1, 'U21: 秒切尝试已激活 1 次');
    assert.strictEqual(h.calls.filter(([c]) => c === 'restoreUnreplied').length, 1, 'U21/B-1: 返回 not_empty 前恢复待回复页');
    assert.strictEqual(h.state.page, 'unreplied', 'U21/B-1: 最终 page 回到 unreplied');
    assert.strictEqual(h.state.waViewVisible, false, 'U21/B-1: 最终 WhatsApp 视图已隐藏，不遮挡 .ur-ask');
    assert.strictEqual(h.mouse.length, 0, 'U21: 0 事件');
  }

  // U22: 不注入 quickOpen 时，旧路径行为与之前完全一致（回归）
  {
    const h = makeHarness({ noQuickOpen: true });
    h.state.compose = { box: true, empty: false };
    const res1 = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res1, { result: 'not_empty' }, 'U22: 不注入 quickOpen 时返回 not_empty');
    assert.strictEqual(h.calls.filter(([c]) => c === 'activate').length, 0, 'U22: 不注入 quickOpen 时 not_empty 不激活');
    assert.strictEqual(h.calls.filter(([c]) => c === 'restoreUnreplied').length, 0, 'U22: 未激活时不额外调 restoreUnreplied');
    const res2 = await h.opener.open('w1', 'Hans Becker', true);
    assert.deepStrictEqual(res2, { result: 'opened' }, 'U22: force=true 打开');
    assert.strictEqual(h.calls.filter(([c]) => c === 'activate').length, 1, 'U22: force=true 激活 1 次');
  }

  // U23: 「搜索」的第二个开法（main.js 的 searchOpener）：名字和 jid 来自对话名字表，digits 为空；
  //      不注入 restoreUnreplied，名字不是号码时不去页面查号码。输入框有字只回 not_empty（主进程只切号），绝不走 openNumber 刷新页面
  {
    const names = {
      'w1/0000000000000001': { name: 'Sophie Martin', jid: '', digits: '' },
      'w1/0000000000000002': { name: '+44 7700 900123', jid: '', digits: '' },
      'l1/0000000000000003': { name: 'Lena Fischer', jid: '4915112345678@s.whatsapp.net', digits: '' },
    };
    const store = { entry: (id, key) => names[`${id}/${key}`] || null };
    // 秒切成功
    let h = makeHarness({ searchStyle: true, store, trackActiveId: true });
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [{ title: 'Sophie Martin', chat: '33611111111@c.us' }];
    assert.deepStrictEqual(await h.opener.open('w1', '0000000000000001'), { result: 'opened', via: 'click' }, 'U23: 搜索结果秒切');
    // 名字不是号码、秒切不成：只切号，不查号码、不刷新
    h = makeHarness({ searchStyle: true, store, trackActiveId: true });
    h.state.scans = [{ ok: false, reason: 'none' }];
    assert.deepStrictEqual(await h.opener.open('w1', '0000000000000001'), { result: 'switched' }, 'U23: 不是号码的名字只切号');
    assert.deepStrictEqual(h.calls.filter(([c]) => c === 'lookupStub'), [['lookupStub', 'Sophie Martin']], `U23: 查号码只问到不读页面的替身 ${JSON.stringify(h.calls)}`);
    assert(!h.calls.some(([c]) => ['composeState', 'openNumber', 'restoreUnreplied'].includes(c)), `U23: 不刷新 ${JSON.stringify(h.calls)}`);
    // 名字是号码、输入框有字：not_empty，不刷新、不恢复待回复页
    h = makeHarness({ searchStyle: true, store, trackActiveId: true });
    h.state.scans = [{ ok: false, reason: 'none' }];
    h.state.compose = { box: true, empty: false };
    assert.deepStrictEqual(await h.opener.open('w1', '0000000000000002'), { result: 'not_empty' }, 'U23: 输入框有字只回 not_empty');
    assert(!h.calls.some(([c]) => c === 'openNumber' || c === 'restoreUnreplied'), `U23: not_empty 不刷新页面 ${JSON.stringify(h.calls)}`);
    // 名字是号码、输入框空：走号码打开
    h = makeHarness({ searchStyle: true, store, trackActiveId: true });
    h.state.scans = [{ ok: false, reason: 'none' }];
    assert.deepStrictEqual(await h.opener.open('w1', '0000000000000002'), { result: 'opened' }, 'U23: 号码名字走号码打开');
    assert(h.calls.some(([c, , d]) => c === 'openNumber' && d === '447700900123'));
    // 轻量号：用记下的 jid 打开
    h = makeHarness({ searchStyle: true, store, trackActiveId: true });
    h.state.activeId = 'l1';
    assert.deepStrictEqual(await h.opener.open('l1', '0000000000000003'), { result: 'opened' });
    assert(h.calls.some(([c, id, jid]) => c === 'liteOpen' && id === 'l1' && jid === '4915112345678@s.whatsapp.net'), 'U23: 轻量号用 jid 打开');
    // 没记下的对话：gone
    h = makeHarness({ searchStyle: true, store });
    assert.deepStrictEqual(await h.opener.open('w1', '00000000000000ff'), { result: 'gone' });
    // 锁着：gone，0 事件
    h = makeHarness({ searchStyle: true, store });
    h.state.locked = true;
    assert.deepStrictEqual(await h.opener.open('w1', '0000000000000001'), { result: 'gone' });
    assert.strictEqual(h.mouse.length, 0);
  }

  // R1-I1a: lookupPeerPhone 期间触发 locked() → 返回 gone，且零 setDigits / 零 onDigits / 零 openNumber
  {
    const h = makeHarness({
      trackActiveId: true,
      lookupPeerPhone: async (_title, st) => {
        st.locked = true;
        return { digits: '33611111111', why: 'lid:contact' };
      },
    });
    h.state.scans = [{ ok: false, reason: 'none' }];
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'gone' }, 'R1-I1a: lookupPeerPhone 期间锁屏应立即返回 gone');
    assert.strictEqual(h.store.get('w1', 'Sophie Martin').digits, undefined, 'R1-I1a: 锁屏后严禁回写 setDigits');
    assert(!h.calls.some(([c]) => c === 'onDigits' || c === 'openNumber' || c === 'restoreUnreplied'), `R1-I1a: 锁屏后不得推进后续动作 ${JSON.stringify(h.calls)}`);
  }

  // R1-I1b: 第 1 次点击在 S4 readChatPeer 慢返回期间用户改点已打开的第 2 行（already）→ 第 1 次回来后不再进 quickOpen，直接 busy
  {
    let releaseFirstPeer;
    let peerCall = 0;
    const h = makeHarness({
      trackActiveId: true,
      readChatPeer: () => {
        peerCall += 1;
        if (peerCall === 1) return new Promise((resolve) => { releaseFirstPeer = resolve; });
        return Promise.resolve({ title: 'Hans Becker', chat: '491512345678@c.us' });
      },
    });
    h.state.scans = [okScan(), okScan()];
    const p1 = h.opener.open('w1', 'Sophie Martin');
    await Promise.resolve();
    const r2 = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(r2, { result: 'already' }, 'R1-I1b: 第 2 次点击命中 already');
    releaseFirstPeer({ title: 'Someone Else', chat: '111@c.us' });
    const r1 = await p1;
    assert.deepStrictEqual(r1, { result: 'busy' }, 'R1-I1b: 第 1 次被第 2 次抢代后应立即返回 busy');
    assert(!h.calls.some(([c]) => c === 'scan'), 'R1-I1b: 第 1 次不得进入 quickOpen 扫描或点击');
    assert.strictEqual(h.mouse.length, 0, 'R1-I1b: 0 鼠标事件');
  }

  // R1-I1c: quickOpen 回退后 lookupPeerPhone 期间用户切到 w2 → 返回 busy，绝不反抢 w1、不调 openNumber
  {
    const h = makeHarness({
      trackActiveId: true,
      lookupPeerPhone: async (_title, st) => {
        st.activeId = 'w2';
        return { digits: '33611111111', why: 'lid:contact' };
      },
    });
    h.state.scans = [{ ok: false, reason: 'none' }];
    const res = await h.opener.open('w1', 'Sophie Martin');
    assert.deepStrictEqual(res, { result: 'busy' }, 'R1-I1c: 回退查号期间用户切号应返回 busy');
    assert(!h.calls.some(([c]) => c === 'openNumber' || c === 'onDigits'), `R1-I1c: 切号后不得调 openNumber 或 onDigits ${JSON.stringify(h.calls)}`);
  }

  // R1-N1: main.js 中 unrepliedQuickOpen 必须带 isWhatsAppUrl 守卫
  {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
    const qStart = mainSrc.indexOf('const unrepliedQuickOpen');
    const qEnd = mainSrc.indexOf('const unrepliedOpener', qStart);
    assert(qStart !== -1 && qEnd > qStart, 'R1-N1: 应定位到 unrepliedQuickOpen 定义块');
    const qBlock = mainSrc.slice(qStart, qEnd);
    assert(/isWhatsAppUrl\s*\(/.test(qBlock), 'R1-N1: unrepliedQuickOpen 必须检查 isWhatsAppUrl(wc.getURL())');
  }

  // R1-N2: 默认 sendMouse 在 wc.sendInputEvent 同步抛错时被 try/catch 安全兜底，且仍进 finally 尝试 mouseUp
  {
    const seenTypes = [];
    const h = makeHarness({
      useDefaultSendMouse: true,
      onSendInputEvent: (ev) => {
        seenTypes.push(ev.type);
        if (ev.type === 'mouseDown') throw new Error('renderer crashed');
      },
    });
    h.state.scans = [okScan(), okScan()];
    h.state.peers = [{ title: 'Someone Else', chat: '111@c.us' }];
    const res = await h.opener.open('w1', 'Hans Becker');
    assert.deepStrictEqual(res, { result: 'opened' }, 'R1-N2: sendInputEvent 抛错不应崩，仍可安全回退');
    assert.deepStrictEqual(seenTypes, ['mouseMove', 'mouseDown', 'mouseUp'], `R1-N2: mouseDown 抛错后 finally 仍尝试补发 mouseUp，实际=${JSON.stringify(seenTypes)}`);
  }

  console.log('check-quick-open: ok');
})();

runPromise.catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});

module.exports = runPromise;
