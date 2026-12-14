// 自检：通讯录查表缓存部分命中、chat 表优先早退防串号与 notfound 指数退避（#45）
// 纯 Node 运行：node scripts/check-peer-cache.js
const assert = require('assert');
const vm = require('vm');
const Module = require('module');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && (e.stack || e.message || e)}`);
  }
}

// 构造隔离的 peer-clock 实例，可控 Date.now 与 fake wa-page
function loadPeerClock(fakeWaPage) {
  const origLoad = Module._load;
  const targetPath = require.resolve('../src/peer-clock');
  delete require.cache[targetPath];
  Module._load = function (req, parent, ...rest) {
    if (req === './wa-page' && parent && /peer-clock\.js$/.test(parent.filename)) return fakeWaPage;
    return origLoad.call(this, req, parent, ...rest);
  };
  try {
    return require('../src/peer-clock');
  } finally {
    Module._load = origLoad;
  }
}

// 可控时钟辅助（同时接管 Date.now，退出时恢复）
async function withClock(startMs, fn) {
  let now = startMs;
  const origNow = Date.now;
  Date.now = () => now;
  const clock = {
    now: () => now,
    advance: (ms) => { now += ms; },
    set: (ms) => { now = ms; },
  };
  try {
    return await fn(clock);
  } finally {
    Date.now = origNow;
  }
}

function makeCtx(accId, wc, opts = {}) {
  const sent = [];
  const peers = [];
  const ctx = {
    page: 'account',
    locked: false,
    activeId: accId,
    win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: (ch, msg) => sent.push({ ch, msg }) } },
    customerStore: { list: () => [] },
    findAcc: (id) => ({ id, mode: 'web' }),
    isLite: () => false,
    views: new Map([[accId, { webContents: wc }]]),
    problems: new Set(),
    parkedCustomer: () => false,
    liteChat: () => ({ jid: null, view: null }),
    liteHost: null,
    onPeer: (id, info) => peers.push({ id, info }),
    ...opts,
  };
  return { ctx, sent, peers };
}

// 极简内存版 IndexedDB 替身，用于在纯 Node 中执行真实 LOOKUP_CODE 并记录游标扫描顺序
function createFakeIndexedDB(storesSpec) {
  const cursorLog = [];
  const getLog = [];

  class FakeIDBKeyRange {
    constructor(lower, upper, lowerOpen, upperOpen) {
      this.lower = lower;
      this.upper = upper;
      this.lowerOpen = !!lowerOpen;
      this.upperOpen = !!upperOpen;
    }
    includes(k) {
      if (typeof k !== 'string') return false;
      if (this.lower !== undefined) {
        if (this.lowerOpen ? !(k > this.lower) : !(k >= this.lower)) return false;
      }
      if (this.upper !== undefined) {
        if (this.upperOpen ? !(k < this.upper) : !(k <= this.upper)) return false;
      }
      return true;
    }
    static bound(lower, upper, lowerOpen = false, upperOpen = false) {
      return new FakeIDBKeyRange(lower, upper, lowerOpen, upperOpen);
    }
  }

  function makeReq(compute) {
    const r = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        r.result = compute();
        if (typeof r.onsuccess === 'function') r.onsuccess({ target: r });
      } catch (e) {
        r.error = e;
        if (typeof r.onerror === 'function') r.onerror({ target: r });
      }
    });
    return r;
  }

  const storeMaps = {};
  for (const [name, spec] of Object.entries(storesSpec)) {
    const keyPath = spec.keyPath || 'id';
    const map = new Map();
    for (const row of spec.rows || []) {
      map.set(row[keyPath], row);
    }
    storeMaps[name] = map;
  }

  const fakeDB = {
    objectStoreNames: Object.keys(storeMaps),
    onversionchange: null,
    close() {},
    transaction(name) {
      const map = storeMaps[name];
      if (!map) throw new Error(`missing store ${name}`);
      return {
        objectStore() {
          return {
            indexNames: [],
            get(k) {
              getLog.push({ store: name, key: k });
              return makeReq(() => map.get(k));
            },
            count(query) {
              return makeReq(() => {
                if (query instanceof FakeIDBKeyRange) {
                  let n = 0;
                  for (const k of map.keys()) if (query.includes(k)) n += 1;
                  return n;
                }
                return map.has(query) ? 1 : 0;
              });
            },
            getAllKeys(range, limit = 5000) {
              return makeReq(() => {
                const keys = [...map.keys()].sort();
                const out = [];
                for (const k of keys) {
                  if (range instanceof FakeIDBKeyRange && !range.includes(k)) continue;
                  out.push(k);
                  if (out.length >= limit) break;
                }
                return out;
              });
            },
            openCursor() {
              cursorLog.push(name);
              const entries = [...map.entries()];
              let idx = 0;
              const req = { result: null, error: null, onsuccess: null, onerror: null };
              const step = () => {
                queueMicrotask(() => {
                  if (idx >= entries.length) {
                    req.result = null;
                  } else {
                    const [key, value] = entries[idx++];
                    req.result = { key, value, continue: () => step() };
                  }
                  if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
                });
              };
              step();
              return req;
            },
          };
        },
      };
    },
  };

  const indexedDB = {
    databases: async () => [{ name: 'model-storage', version: 1 }],
    open() {
      const r = { result: fakeDB, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        if (typeof r.onsuccess === 'function') r.onsuccess({ target: r });
      });
      return r;
    },
  };

  const wc = {
    isDestroyed: () => false,
    isLoading: () => false,
    executeJavaScriptInIsolatedWorld(_worldId, [{ code }]) {
      return vm.runInNewContext(code, {
        indexedDB,
        IDBKeyRange: FakeIDBKeyRange,
        Promise,
        Set,
        Map,
        Array,
        Object,
        String,
        Number,
        RegExp,
        Error,
        Math,
        JSON,
      });
    },
  };

  return { wc, cursorLog, getLog };
}

async function main() {
  // 1. 滑动窗口新来 1 条与 2 条消息安全部分命中、追加 msgIds 上限保护、以及满 FOUND_MS 强制复核
  await test('1. 部分命中：新来 1-2 条消息命中缓存、安全追加 msgIds（含上限保护），且每满 FOUND_MS 强制完整复核', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => {
          lookupCalls += 1;
          return { digits: '4915112345678', chat: '4915112345678@c.us', why: 'msg:message', stores: ['chat', 'message'] };
        },
      };
      const { setupPeerClock, webPeerNumber } = loadPeerClock(fakeWaPage);
      const { ctx, peers } = makeCtx('acc-1', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      // 初始 3 条消息全量查表并缓存
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000001', '3EB0LENA0000000002', '3EB0LENA0000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 新来 1 条（窗口 4 条：前 3 条旧锚点全命中，最新 1 条未命中）-> 必须部分命中，不查表
      clock.advance(2000);
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000001', '3EB0LENA0000000002', '3EB0LENA0000000003', '3EB0LENA0000000004'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1, '新来 1 条消息时必须部分命中缓存，不再扫库');
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 确认 M4 已被安全追加：共享 webPeerNumber 仅带 [M4] 也能直接命中缓存
      const d4 = await webPeerNumber(wc, 'acc-1', { chat: '', title: 'Lena Fischer', oneToOne: true, msgIds: ['3EB0LENA0000000004'] });
      assert.strictEqual(d4, '4915112345678');
      assert.strictEqual(lookupCalls, 1, '追加到 byMsg 的 M4 应能直接被 webPeerNumber 命中');

      // 新来 2 条（窗口 [M3, M4, M5, M6]：前 2 条旧锚点全命中，最新 2 条未命中）-> 必须部分命中，不查表
      clock.advance(2000);
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000003', '3EB0LENA0000000004', '3EB0LENA0000000005', '3EB0LENA0000000006'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1, '新来 2 条消息时必须部分命中缓存，不再扫库');
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 连续滚动 40 条新消息（仍在 FOUND_MS 内）：始终命中缓存，同时早期旧 msgId 应按上限淘汰防膨胀
      for (let k = 7; k <= 46; k += 1) {
        clock.advance(5000); // 共推进 200s，仍远小于 600s FOUND_MS
        const win = [];
        for (let j = Math.max(1, k - 7); j <= k; j += 1) {
          win.push(`3EB0LENA${String(j).padStart(10, '0')}`);
        }
        wc.page = { chat: '', title: 'Lena Fischer', msgIds: win, pair: null, drawerPhone: '' };
        await pc.tick();
      }
      assert.strictEqual(lookupCalls, 1, '40 条连续滚动新消息在 FOUND_MS 内均应部分命中，零重复扫库');

      // 验证单条记录 msgIds 上限保护：最早的 M1 应已被淘汰，不再留在 byMsg 中
      const callsBeforeM1 = lookupCalls;
      await webPeerNumber(wc, 'acc-1', { chat: '', title: 'Lena Fischer', oneToOne: true, msgIds: ['3EB0LENA0000000001'] });
      assert.strictEqual(lookupCalls, callsBeforeM1 + 1, '超出单条记录 msgIds 上限后，最早的 M1 应已从 byMsg 淘汰');

      // 重新用新窗口验证定期复核：记录在 t0 建立，即使中途持续追加新 msgId，满 FOUND_MS（10 分钟）必强制完整复核
      const freshAcc = 'acc-ttl';
      const { ctx: ctx2 } = makeCtx(freshAcc, wc, { now: () => clock.now() });
      const pc2 = setupPeerClock(ctx2);
      pc2.stop();
      const baseCalls = lookupCalls;
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000001', '3EB0HANS0000000002', '3EB0HANS0000000003'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 1);
      // 9 分钟后新来 1 条：仍部分命中，且绝不无限续期原时间戳
      clock.advance(9 * 60 * 1000);
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000002', '3EB0HANS0000000003', '3EB0HANS0000000004'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 1, '9 分钟时应仍命中原记录');
      // 再过 1 分钟（满 10 分钟 FOUND_MS）：即使刚追加过 M4，也必须强制做一次完整查表复核
      clock.advance(60 * 1000);
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000003', '3EB0HANS0000000004', '3EB0HANS0000000005'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 2, '满 FOUND_MS 后必须强制完整查表复核，绝不因部分命中追加而永久续期');
    });
  });

  // 2. 部分命中所有严格拒判条件（防串号铁律）
  await test('2. 部分命中拒绝条件：冲突 msgId、title 不一致、未命中在旧端/中间、超 2 条未命中、短窗单锚点、非 VERIFIED_WHY 全拒绝并走全量查表', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      let nextResp = { digits: '4915112345678', chat: '4915112345678@c.us', why: 'msg:message', stores: [] };
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => { lookupCalls += 1; return nextResp; },
      };
      const { setupPeerClock, webPeerNumber } = loadPeerClock(fakeWaPage);
      const { ctx } = makeCtx('acc-guard', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      // 预热客户 A（M1, M2, M3）和客户 B（MB1）
      wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0ALEXA000000001', '3EB0ALEXA000000002', '3EB0ALEXA000000003'], pair: null, drawerPhone: '' };
      nextResp = { digits: '13125550111', chat: '13125550111@c.us', why: 'msg:message', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);

      nextResp = { digits: '14155550122', chat: '14155550122@c.us', why: 'msg:message', stores: [] };
      await webPeerNumber(wc, 'acc-guard', { chat: '', title: 'Alex Smith', oneToOne: true, msgIds: ['3EB0ALEXB000000001'] });
      assert.strictEqual(lookupCalls, 2);

      // (2a) 冲突 msgId 指向另一客户（含 A 的 2 条旧锚点 + B 的 1 条冲突 msgId）-> 必须拒绝部分命中
      nextResp = { digits: '', chat: '', why: 'mixed_msg_chat', stores: [] };
      const dConflict = await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0ALEXA000000002', '3EB0ALEXB000000001'],
      });
      assert.strictEqual(lookupCalls, 3, '存在冲突 msgId 指向另一客户时必须拒绝部分命中并走全量查表');
      assert.strictEqual(dConflict, '');

      // (2b) title 不一致 -> 必须拒绝部分命中
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [] };
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Other Person', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0ALEXA000000002', '3EB0NEWMSG00000001'],
      });
      assert.strictEqual(lookupCalls, 4, 'title 不一致时必须拒绝部分命中');

      // (2c) 未命中项在较旧端（开头）-> 必须拒绝部分命中
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [] };
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0OLDMISS0000001', '3EB0ALEXA000000001', '3EB0ALEXA000000002'],
      });
      assert.strictEqual(lookupCalls, 5, '未命中项出现在较旧端时必须拒绝部分命中');

      // (2d) 未命中项在中间 -> 必须拒绝部分命中
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [] };
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0MIDMISS0000001', '3EB0ALEXA000000002'],
      });
      assert.strictEqual(lookupCalls, 6, '未命中项出现在中间位置时必须拒绝部分命中');

      // (2e) 未命中项超过 2 条（3 条新消息）-> 必须拒绝部分命中
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [] };
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0ALEXA000000002', '3EB0NEWMISS0000001', '3EB0NEWMISS0000002', '3EB0NEWMISS0000003'],
      });
      assert.strictEqual(lookupCalls, 7, '超过 2 条未命中时必须拒绝部分命中');

      // (2f) 1-2 条短对话仅 1 个旧锚点（[A1, NEW] 或 [A1, NEW1, NEW2]）-> 必须拒绝部分命中防误命中
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [] };
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0SHORTNEW000001'],
      });
      assert.strictEqual(lookupCalls, 8, '仅 1 个旧锚点的 2 条短对话必须拒绝部分命中');
      await webPeerNumber(wc, 'acc-guard', {
        chat: '', title: 'Alex Smith', oneToOne: true,
        msgIds: ['3EB0ALEXA000000001', '3EB0SHORTNEW000001', '3EB0SHORTNEW000002'],
      });
      assert.strictEqual(lookupCalls, 9, '仅 1 个旧锚点加 2 条未命中必须拒绝部分命中');

      // (2g) 非 VERIFIED_WHY（如 why:'name' / title_mismatch）绝不进 byMsg 也不得部分命中
      nextResp = { digits: '447700900123', chat: '447700900123@c.us', why: 'name', stores: [] };
      wc.page = { chat: '', title: 'Name Only User', msgIds: ['3EB0NAME0000000001', '3EB0NAME0000000002'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 10);
      wc.page = { chat: '', title: 'Name Only User', msgIds: ['3EB0NAME0000000001', '3EB0NAME0000000002', '3EB0NAME0000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 11, 'why:name 绝不能走 byMsg 部分命中');
    });
  });

  // 3. TRANSITIONAL_WHY 与 title_mismatch 两帧确认机制完整回归
  await test('3. TRANSITIONAL_WHY 与 title_mismatch 两帧确认机制回归无退化', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31612345678', chat: '31612345678@c.us' } };
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => nextResp,
      };
      const { setupPeerClock } = loadPeerClock(fakeWaPage);
      const { ctx, peers } = makeCtx('acc-tm', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      // 第 1 帧 title_mismatch：绝不采纳
      wc.page = { chat: '', title: 'Clara Renamed', msgIds: ['3EB0TM000000000001', '3EB0TM000000000002'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '');
      assert.strictEqual(peers.at(-1).info.why, '');

      // < 500ms 重入：绝不误晋升
      clock.advance(200);
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '');

      // 满 >= 500ms 且同锚点：晋升 msg:stable
      clock.advance(500);
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '31612345678');
      assert.strictEqual(peers.at(-1).info.why, 'msg:stable');

      // 新对话先收到第 1 帧 title_mismatch，中间插入 mixed_msg_chat -> 必须清空 pendingPhone
      wc.page = { chat: '', title: 'Emma Renamed', msgIds: ['3EB0EMMA0000000001'], pair: null, drawerPhone: '' };
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31687654321', chat: '31687654321@c.us' } };
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '');
      clock.advance(1000);
      nextResp = { digits: '', chat: '', why: 'mixed_msg_chat', stores: [] };
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '');
      clock.advance(1000);
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31687654321', chat: '31687654321@c.us' } };
      await pc.tick();
      assert.strictEqual(peers.at(-1).info.digits, '', 'mixed_msg_chat 之后必须重新走 2 帧确认，绝不单帧晋升');
    });
  });

  // 4. wa-page.js lookupPeerPhone：先扫 chat 表并严格有条件早退，保留 mixed_msg_chat 拒判
  await test('4. lookupPeerPhone：chat 阶段全覆盖全部 msgIds 且唯一候选时跳过 contact 表；未全覆盖/0/多候选必扫 contact 并保留 mixed_msg_chat', async () => {
    const waPage = require('../src/wa-page');

    // (4a) chat 唯一候选覆盖全部 2 条 msgIds -> 先扫 chat 且跳过 contact 游标扫描
    {
      const { wc, cursorLog } = createFakeIndexedDB({
        chat: { rows: [{ id: '4915112345678@c.us', name: 'Lena Fischer' }] },
        contact: { rows: [{ id: '4915112345678@c.us', name: 'Lena Fischer' }] },
        message: {
          rows: [
            { id: 'false_4915112345678@c.us_3EB0CHATFULL000001' },
            { id: 'true_4915112345678@c.us_3EB0CHATFULL000002' },
          ],
        },
      });
      const res = await waPage.lookupPeerPhone(wc, {
        chat: '', title: 'Lena Fischer', msgIds: ['3EB0CHATFULL000001', '3EB0CHATFULL000002'],
      });
      assert.strictEqual(res.digits, '4915112345678');
      assert.strictEqual(res.why, 'msg:message');
      assert.deepStrictEqual(cursorLog, ['chat'], `chat 全覆盖唯一命中时应只扫 chat 跳过 contact（实际 ${JSON.stringify(cursorLog)}）`);
    }

    // (4b) chat 仅覆盖 1/2 条 msgIds，另一条在 contact 同名另一客户 -> 不得早退，必继续扫 contact 并报 mixed_msg_chat
    {
      const { wc, cursorLog } = createFakeIndexedDB({
        chat: { rows: [{ id: '13125550111@c.us', name: 'Alex Smith' }] },
        contact: {
          rows: [
            { id: '13125550111@c.us', name: 'Alex Smith' },
            { id: '14155550122@c.us', name: 'Alex Smith' },
          ],
        },
        message: {
          rows: [
            { id: 'false_13125550111@c.us_3EB0MIXCHAT0000001' },
            { id: 'false_14155550122@c.us_3EB0MIXCONT0000002' },
          ],
        },
      });
      const res = await waPage.lookupPeerPhone(wc, {
        chat: '', title: 'Alex Smith', msgIds: ['3EB0MIXCHAT0000001', '3EB0MIXCONT0000002'],
      });
      assert.deepStrictEqual(cursorLog, ['chat', 'contact'], `chat 未覆盖全部 msgIds 时必须继续扫 contact（实际 ${JSON.stringify(cursorLog)}）`);
      assert.strictEqual(res.digits, '', '多客户混合消息绝不能返回号码');
      assert.strictEqual(res.why, 'mixed_msg_chat', `必须完整保留 mixed_msg_chat 拒判（实际 ${res.why}）`);
    }

    // (4c) chat 命中 0 条 -> 继续扫 contact 正常命中
    {
      const { wc, cursorLog } = createFakeIndexedDB({
        chat: { rows: [{ id: '33612345678@c.us', name: 'Other Chat' }] },
        contact: { rows: [{ id: '447700900123@c.us', name: 'Oliver Brown' }] },
        message: {
          rows: [{ id: 'false_447700900123@c.us_3EB0CONTONLY000001' }],
        },
      });
      const res = await waPage.lookupPeerPhone(wc, {
        chat: '', title: 'Oliver Brown', msgIds: ['3EB0CONTONLY000001'],
      });
      assert.deepStrictEqual(cursorLog, ['chat', 'contact'], `chat 未命中时必须先扫 chat 再扫 contact（实际 ${JSON.stringify(cursorLog)}）`);
      assert.strictEqual(res.digits, '447700900123');
      assert.strictEqual(res.why, 'msg:message');
    }

    // (4d) chat 阶段出现 2 个冲突候选 -> 不得早退，继续扫 contact 并报 mixed_msg_chat
    {
      const { wc, cursorLog } = createFakeIndexedDB({
        chat: {
          rows: [
            { id: '13125550111@c.us', name: 'Twin Chat' },
            { id: '14155550122@c.us', name: 'Twin Chat' },
          ],
        },
        contact: { rows: [] },
        message: {
          rows: [
            { id: 'false_13125550111@c.us_3EB0TWINCHAT000001' },
            { id: 'false_14155550122@c.us_3EB0TWINCHAT000002' },
          ],
        },
      });
      const res = await waPage.lookupPeerPhone(wc, {
        chat: '', title: 'Twin Chat', msgIds: ['3EB0TWINCHAT000001', '3EB0TWINCHAT000002'],
      });
      assert.deepStrictEqual(cursorLog, ['chat', 'contact'], `chat 阶段 matched.size >= 2 时不得早退（实际 ${JSON.stringify(cursorLog)}）`);
      assert.strictEqual(res.digits, '');
      assert.strictEqual(res.why, 'mixed_msg_chat');
    }

    // (4e) chat 仅覆盖 1 条 @c.us、contact 覆盖另 1 条同人 @lid -> 不得早退，合并后走 lid:pair 校验通过
    {
      const { wc, cursorLog } = createFakeIndexedDB({
        chat: { rows: [{ id: '13125550100@c.us', name: 'Jane Doe' }] },
        contact: { rows: [{ id: '13125550100@c.us', name: 'Jane Doe', lid: '88811122233344@lid' }] },
        'lid-mapping': { keyPath: 'lid', rows: [{ lid: '88811122233344', pn: '13125550100' }] },
        message: {
          rows: [
            { id: 'false_13125550100@c.us_3EB0PAIRCUS0000001' },
            { id: 'false_88811122233344@lid_3EB0PAIRLID0000002' },
          ],
        },
      });
      const res = await waPage.lookupPeerPhone(wc, {
        chat: '', title: 'Jane Doe', msgIds: ['3EB0PAIRCUS0000001', '3EB0PAIRLID0000002'],
      });
      assert.deepStrictEqual(cursorLog, ['chat', 'contact']);
      assert.strictEqual(res.digits, '13125550100');
      assert.strictEqual(res.why, 'lid:pair');
    }
  });

  // 5. notfound 指数退避、重置条件与 W1 瞬时/过渡态隔离
  await test('5. notfound 退避：第 1/2 次 60s 不退避、第 3 次起指数退避封顶 5 分钟；tier/切对话/查到即重置；timeout/loading/error 不计数不负缓存', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      let nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => { lookupCalls += 1; return nextResp; },
      };
      const { setupPeerClock, webPeerNumber } = loadPeerClock(fakeWaPage);
      const { ctx } = makeCtx('acc-bo', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      const pageA = () => ({ chat: '90011122233344@lid', title: 'Nina Weber', msgIds: [], pair: null, drawerPhone: '' });
      wc.page = pageA();

      // 连续瞬时失败（timeout / loading / error / error:AbortError）绝不写负缓存、绝不计入 notfound 次数
      for (const transientWhy of ['timeout', 'loading', 'error', 'error:AbortError']) {
        nextResp = { digits: '', chat: '', why: transientWhy, stores: [] };
        const before = lookupCalls;
        await pc.tick();
        assert.strictEqual(lookupCalls, before + 1);
        clock.advance(2000);
      }
      // 第 1 次真正 notfound -> 60s（不退避，说明前面 4 次瞬时失败未计入次数）
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const c1Start = lookupCalls;
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 1);
      clock.advance(59_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 1, '第 1 次 notfound 59s 内命中负缓存');
      // 共享 webPeerNumber 同样命中负缓存
      await webPeerNumber(wc, 'acc-bo', { chat: '90011122233344@lid', title: 'Nina Weber' });
      assert.strictEqual(lookupCalls, c1Start + 1, 'webPeerNumber 共享同一负缓存');

      // 满 60s -> 第 2 次 notfound -> 仍为 60s（连续 1、2 次不退避）
      clock.advance(1000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 2, '第 1 次 notfound 满 60s 后重试');
      clock.advance(59_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 2, '第 2 次 notfound 59s 内命中负缓存');

      // 在第 2 次与第 3 次之间夹入 timeout / loading -> 不得计入 notfound 也不得写负缓存
      clock.advance(1000);
      nextResp = { digits: '', chat: '', why: 'timeout', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 3);
      clock.advance(2000);
      nextResp = { digits: '', chat: '', why: 'loading', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 4, 'timeout 绝不能写入 60s 负缓存');

      // 第 3 次真正 notfound -> 开始指数退避（120s）
      clock.advance(2000);
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 5, 'loading 绝不能写入 60s 负缓存');
      clock.advance(119_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 5, '第 3 次 notfound 应进入指数退避（120s 内不重试）');

      // 满 120s -> 第 4 次 notfound -> 退避加倍至 240s
      clock.advance(1000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 6, '第 3 次 notfound 满 120s 后重试');
      clock.advance(239_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 6, '第 4 次 notfound 应指数退避至 240s');

      // 满 240s -> 第 5 次 notfound -> 严格封顶 5 分钟（300s）
      clock.advance(1000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 7, '第 4 次 notfound 满 240s 后重试');
      clock.advance(299_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 7, '第 5 次 notfound 应封顶 300s（299s 内不重试）');

      // 满 300s -> 第 6 次 notfound -> 仍严格封顶 300s，绝不超过 5 分钟
      clock.advance(1000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 8, '第 5 次 notfound 满 300s 后必须重试，上限严格 5 分钟');
      clock.advance(299_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 8);
      clock.advance(1000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 9, '第 6 次 notfound 仍严格封顶 300s');

      // (5b) 证据档位（tierOf）变化：在 300s 退避期间打开抽屉（drawerPhone 出现）-> 立即突破并重置退避计数
      clock.advance(5000);
      wc.page = { chat: '90011122233344@lid', title: 'Nina Weber', msgIds: [], pair: null, drawerPhone: '4915199990001' };
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 10, 'tierOf 变化时必须立刻重新查表，不受旧退避限制');
      // 新档位仍 notfound 时，连续计数必须已重置（第 1 次仅 60s，而非 300s）
      clock.advance(60_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, c1Start + 11, 'tierOf 变化重置计数后，新档位第 1 次 notfound 应仅冷却 60s');

      // (5c) 对话切换（chat / title 变化，包含切到 @c.us 再切回）：立即重置退避状态与连续计数
      // 先把当前对话打到第 3 次（120s 退避）
      clock.advance(60_000);
      await pc.tick(); // 第 2 次 -> 60s
      clock.advance(60_000);
      await pc.tick(); // 第 3 次 -> 120s
      const atBackoff3 = lookupCalls;
      clock.advance(10_000);
      // 切到另一个 @c.us 对话
      wc.page = { chat: '4915112345678@c.us', title: 'Lena Fischer', msgIds: [], pair: null, drawerPhone: '' };
      await pc.tick();
      // 立刻切回原对话：退避必须已重置，立即允许查询且首次仅 60s
      clock.advance(2000);
      wc.page = { chat: '90011122233344@lid', title: 'Nina Weber', msgIds: [], pair: null, drawerPhone: '4915199990001' };
      await pc.tick();
      assert.strictEqual(lookupCalls, atBackoff3 + 1, '切对话再切回后必须重置退避状态并立即重查');
      clock.advance(60_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, atBackoff3 + 2, '切对话重置后首次 notfound 应为 60s 而非延续退避');

      // (5d) 查到结果立即重置退避计数：打到第 3 次退避，过期后查到号码，满 FOUND_MS 后若再 notfound 从 60s 起算
      clock.advance(60_000);
      await pc.tick(); // 第 2 次
      clock.advance(60_000);
      await pc.tick(); // 第 3 次 -> 120s
      clock.advance(120_000);
      nextResp = { digits: '4915199990001', chat: '4915199990001@c.us', why: 'lid:contact', stores: [] };
      await pc.tick(); // 查到！重置计数
      clock.advance(10 * 60 * 1000); // 满 FOUND_MS 过期
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const afterFoundCalls = lookupCalls;
      await pc.tick(); // 新的第 1 次 notfound -> 60s
      assert.strictEqual(lookupCalls, afterFoundCalls + 1);
      clock.advance(60_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, afterFoundCalls + 2, '查到结果后必须重置退避计数，后续再 notfound 从 60s 重新起算');

      // (5e) chat === ''（weakTitle 路径）：同 tier 连续 3 次 notfound 退避、滚动新消息不重置计数、tier 升档立即重置、webPeerNumber 异常不写负缓存
      wc.page = { chat: '', title: 'Unmapped Weak Peer', msgIds: ['3EB0WEAK0000000001', '3EB0WEAK0000000002'], pair: null, drawerPhone: '' };
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const wStart = lookupCalls;
      await pc.tick(); // 第 1 次 -> 60s
      assert.strictEqual(lookupCalls, wStart + 1);
      // 60s 内滑动窗口追加新消息仍命中 weakTitle 且同步 msgIds
      clock.advance(30_000);
      wc.page = { chat: '', title: 'Unmapped Weak Peer', msgIds: ['3EB0WEAK0000000002', '3EB0WEAK0000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, wStart + 1);
      clock.advance(30_000); // 满 60s -> 第 2 次 -> 60s
      await pc.tick();
      assert.strictEqual(lookupCalls, wStart + 2);
      clock.advance(60_000); // 满 60s -> 第 3 次 -> 120s
      await pc.tick();
      assert.strictEqual(lookupCalls, wStart + 3);
      clock.advance(119_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, wStart + 3, 'weakTitle 第 3 次 notfound 应进入 120s 退避');
      // tier 变化（出现 drawerPhone）立即重置并重查
      wc.page = { chat: '', title: 'Unmapped Weak Peer', msgIds: ['3EB0WEAK0000000002', '3EB0WEAK0000000003'], pair: null, drawerPhone: '33612345678' };
      await pc.tick();
      assert.strictEqual(lookupCalls, wStart + 4, 'weakTitle 路径 tier 变化应立即突破退避');

      // webPeerNumber 底层抛错时按 error 瞬时态处理，绝不写入 60s 负缓存或计入 notfound
      const throwWaPage = {
        readChatPeer: async () => null,
        lookupPeerPhone: async () => { throw new Error('boom'); },
      };
      const { webPeerNumber: webPeerThrow } = loadPeerClock(throwWaPage);
      let calls = 0;
      throwWaPage.lookupPeerPhone = async () => { calls += 1; if (calls === 1) throw new Error('boom'); return { digits: '33612345678', chat: '33612345678@c.us', why: 'lid:contact', stores: [] }; };
      const rErr = await webPeerThrow(wc, 'acc-throw', { chat: '70011122233344@lid', title: 'Throw Test' });
      assert.strictEqual(rErr, '');
      const rOk = await webPeerThrow(wc, 'acc-throw', { chat: '70011122233344@lid', title: 'Throw Test' });
      assert.strictEqual(rOk, '33612345678', 'webPeerNumber 异常后绝不得写入 60s 负缓存，下次必须立刻重试');
    });
  });

  // 6. peerClock.reset() 完整保留并正常工作（W3 回归）
  await test('6. peerClock.reset() 完整保留：重置去重状态后同对话同值重新下发 peer:zone', async () => {
    const wc = { isDestroyed: () => false, page: { title: 'Lena Fischer', chat: '4915112345678@c.us', msgIds: [], pair: null, drawerPhone: '' } };
    const fakeWaPage = {
      readChatPeer: async () => wc.page,
      lookupPeerPhone: async () => ({ digits: '', chat: '', why: 'notfound', stores: [] }),
    };
    const { setupPeerClock } = loadPeerClock(fakeWaPage);
    const { ctx, sent } = makeCtx('acc-reset', wc);
    const pc = setupPeerClock(ctx);
    pc.stop();

    assert.strictEqual(typeof pc.reset, 'function', 'setupPeerClock 必须继续导出 reset()');
    await pc.tick();
    assert.strictEqual(sent.length, 1);
    await pc.tick();
    assert.strictEqual(sent.length, 1, '未 reset 前同值去重不重复下发');
    pc.reset();
    await pc.tick();
    assert.strictEqual(sent.length, 2, '调用 reset() 后同对话同值必须重新下发 peer:zone');
  });

  console.log(failures ? `\n共 ${failures} 项失败` : '\ncheck-peer-cache 全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
