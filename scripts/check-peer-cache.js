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
  // 1. 滑动窗口新来 1-2 条消息只读部分命中（绝不写入 byMsg），第 3 条新消息自然触发快查，且满 FOUND_MS 强制复核
  await test('1. 部分命中：新来 1-2 条消息只读命中缓存（不污染 byMsg），第 3 条新消息触发复核，且每满 FOUND_MS 强制完整复核', async () => {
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

      // 初始 3 条消息全量查表并写入 byMsg
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000001', '3EB0LENA0000000002', '3EB0LENA0000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 新来 1 条（窗口 4 条：前 3 条旧锚点全命中，最新 1 条未命中）-> 顶栏只读部分命中，反复 2s 轮询零扫库
      clock.advance(2000);
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000001', '3EB0LENA0000000002', '3EB0LENA0000000003', '3EB0LENA0000000004'], pair: null, drawerPhone: '' };
      await pc.tick();
      clock.advance(2000);
      await pc.tick();
      assert.strictEqual(lookupCalls, 1, '新来 1 条消息时顶栏必须部分命中缓存，不再扫库');
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 新来 2 条（窗口 5 条：前 3 条旧锚点全命中，最新 2 条未命中）-> 顶栏仍只读部分命中，零扫库
      clock.advance(2000);
      wc.page = { chat: '', title: 'Lena Fischer', msgIds: ['3EB0LENA0000000001', '3EB0LENA0000000002', '3EB0LENA0000000003', '3EB0LENA0000000004', '3EB0LENA0000000005'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1, '新来 2 条消息时顶栏必须部分命中缓存，不再扫库');
      assert.strictEqual(peers.at(-1).info.digits, '4915112345678');

      // 关键验证（R1 P0）：getCached 纯只读，未核验的 M4/M5 绝不得写入 byMsg！单查 [M4] 或切到 [M4, M5, M6] 必须触发真实查库
      const beforeM4 = lookupCalls;
      await webPeerNumber(wc, 'acc-1', { chat: '', title: 'Lena Fischer', oneToOne: true, msgIds: ['3EB0LENA0000000004'] });
      assert.strictEqual(lookupCalls, beforeM4 + 1, '未核验的 M4 绝不能被部分命中写入 byMsg，单查 M4 必须走真实查库');

      // 新账号验证：累计第 3 条未核验新消息自然触发一次快查并由 putCached 写入权威锚点，且满 FOUND_MS 强制复核
      const { ctx: ctx2 } = makeCtx('acc-ttl', wc, { now: () => clock.now() });
      const pc2 = setupPeerClock(ctx2);
      pc2.stop();
      const baseCalls = lookupCalls;
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000001', '3EB0HANS0000000002', '3EB0HANS0000000003'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 1);
      // 9 分钟后新来 1 条：仍只读部分命中，不延长原 FOUND_MS 期限
      clock.advance(9 * 60 * 1000);
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000001', '3EB0HANS0000000002', '3EB0HANS0000000003', '3EB0HANS0000000004'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 1, '9 分钟时应仍只读命中原记录');
      // 累计第 3 条未核验新消息（M4, M5, M6）：自然触发一次真实查库
      wc.page = { chat: '', title: 'Hans Weber', msgIds: ['3EB0HANS0000000001', '3EB0HANS0000000002', '3EB0HANS0000000003', '3EB0HANS0000000004', '3EB0HANS0000000005', '3EB0HANS0000000006'], pair: null, drawerPhone: '' };
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 2, '累计第 3 条未核验新消息必须自然触发真实查库');
      // 再满 10 分钟 FOUND_MS：即使窗口无新消息，也必须强制完整查表复核
      clock.advance(10 * 60 * 1000);
      await pc2.tick();
      assert.strictEqual(lookupCalls, baseCalls + 3, '满 FOUND_MS 后必须强制完整查表复核');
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

  // 7. R1 [P0 Blocker-1] 对抗回归：只读防假锚点传染、resolveAnchoredCandidate 防提权、空标题拒绝、同名私聊切同名群防污染、CRM 禁部分命中
  await test('7. R1 P0 对抗回归：同名异客过渡帧不污染 byMsg/不误提权、空标题拒绝、同名私聊切群防污染、CRM webPeerNumber 禁用部分命中', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      let nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => { lookupCalls += 1; return nextResp; },
      };
      const { setupPeerClock, webPeerNumber } = loadPeerClock(fakeWaPage);
      const { ctx, peers } = makeCtx('acc-r1-p0', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      // (7a) 同名异客过渡帧：先验证同名客户 A（A1, A2, A3）
      wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R1A00000000001', '3EB0R1A00000000002', '3EB0R1A00000000003'], pair: null, drawerPhone: '' };
      nextResp = { digits: '13125550111', chat: '13125550111@c.us', why: 'msg:message', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);

      // 过渡帧混入另一同名客户 B 的新消息 B1, B2（未在 byMsg）：即便顶栏瞬时部分命中，绝不得把 B1/B2 写进 byMsg
      clock.advance(2000);
      wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R1A00000000002', '3EB0R1A00000000003', '3EB0R1B00000000001', '3EB0R1B00000000002'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);

      // 切聊稳定后窗口变为 [B1, B2, B3]：因为 B1/B2 未被写进 byMsg，必须走真实查库准确识别客户 B（零假锚点传染）
      clock.advance(2000);
      nextResp = { digits: '14155550122', chat: '14155550122@c.us', why: 'msg:message', stores: [] };
      wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R1B00000000001', '3EB0R1B00000000002', '3EB0R1B00000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 2, 'B1/B2 绝不能被过渡帧部分命中写入 byMsg，切到客户 B 后必须真实查库');
      assert.strictEqual(peers.at(-1).info.digits, '14155550122', '必须准确识别为客户 B，绝不串号到客户 A');

      // (7a-2) resolveAnchoredCandidate 防假锚点提权：过渡帧 [A2, A3, B9] 后，单帧 title_mismatch 带 A candidate + [B9] 绝不得被假锚点提权
      clock.advance(2000);
      wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R1A00000000002', '3EB0R1A00000000003', '3EB0R1B00000000009'], pair: null, drawerPhone: '' };
      await pc.tick();
      clock.advance(2000);
      nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '13125550111', chat: '13125550111@c.us' } };
      const dPromote = await webPeerNumber(wc, 'acc-r1-p0', {
        chat: '', title: 'Alex Smith', oneToOne: true, msgIds: ['3EB0R1B00000000009'],
      });
      assert.strictEqual(dPromote, '', '未核验的 B9 未进入 byMsg，resolveAnchoredCandidate 绝不得误提权为 msg:stable');

      // (7b) 空标题 / 纯空白 / 不可见字符标题严禁部分命中
      for (const blankTitle of ['', '   ', '\u200e\ufe0f  ']) {
        const prefix = blankTitle === '' ? 'EMP' : blankTitle === '   ' ? 'SPC' : 'INV';
        nextResp = { digits: '4915112345678', chat: '4915112345678@c.us', why: 'msg:message', stores: [] };
        const beforeBlank = lookupCalls;
        await webPeerNumber(wc, 'acc-r1-p0', {
          chat: '', title: blankTitle, oneToOne: true,
          msgIds: [`3EB0${prefix}00000000001`, `3EB0${prefix}00000000002`],
        });
        assert.strictEqual(lookupCalls, beforeBlank + 1);
        wc.page = {
          chat: '', title: blankTitle,
          msgIds: [`3EB0${prefix}00000000001`, `3EB0${prefix}00000000002`, `3EB0${prefix}00000000003`],
          pair: null, drawerPhone: '',
        };
        await pc.tick();
        if (blankTitle === '') {
          assert.strictEqual(peers.at(-1).info.digits, '', '空标题不得通过部分命中返回号码');
          await webPeerNumber(wc, 'acc-r1-p0', {
            chat: '', title: blankTitle, oneToOne: true,
            msgIds: [`3EB0${prefix}00000000001`, `3EB0${prefix}00000000002`, `3EB0${prefix}00000000003`],
          });
          assert.strictEqual(lookupCalls, beforeBlank + 2, '空标题含新 msgId 必须走真实查库');
        } else {
          assert.strictEqual(lookupCalls, beforeBlank + 2, `纯空白或不可见字符标题（${JSON.stringify(blankTitle)}）严禁部分命中`);
        }
      }

      // (7c) 同名私聊 -> 同名群聊过渡帧防污染
      nextResp = { digits: '13125550188', chat: '13125550188@c.us', why: 'msg:message', stores: [] };
      wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0DM000000000001', '3EB0DM000000000002', '3EB0DM000000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      const afterDm = lookupCalls;
      // 过渡帧混入 1 条同名群聊消息 G1
      clock.advance(2000);
      wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0DM000000000002', '3EB0DM000000000003', '3EB0GRP00000000001'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, afterDm);
      // 稳定进入同名群聊 [G1, G2, G3]：绝不误认私聊号码，必真实查库返回 group
      clock.advance(2000);
      nextResp = { digits: '', chat: '120363012345678901@g.us', why: 'group', stores: [] };
      wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0GRP00000000001', '3EB0GRP00000000002', '3EB0GRP00000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, afterDm + 1, '切到同名群聊后必须真实查库，绝不被私聊过渡帧污染');
      assert.strictEqual(peers.at(-1).info.digits, '');
      assert.strictEqual(peers.at(-1).info.why, 'group');

      // (7d) CRM 归档路径 webPeerNumber 禁用部分命中（含 1-2 条新 msgId 必须强制走真实查库）
      const beforeCrmPartial = lookupCalls;
      nextResp = { digits: '', chat: '', why: 'mixed_msg_chat', stores: [] };
      const crmRes1 = await webPeerNumber(wc, 'acc-r1-p0', {
        chat: '', title: 'ACME Lash', oneToOne: true,
        msgIds: ['3EB0DM000000000001', '3EB0DM000000000002', '3EB0DM000000000003', '3EB0CRMNEW00000001'],
      });
      assert.strictEqual(lookupCalls, beforeCrmPartial + 1, 'webPeerNumber 含 1 条新 msgId 时必须禁用部分命中并走真实查库');
      assert.strictEqual(crmRes1, '', 'webPeerNumber 查库遇 mixed_msg_chat 必须返回空，绝不错归档');

      const crmRes2 = await webPeerNumber(wc, 'acc-r1-p0', {
        chat: '', title: 'ACME Lash', oneToOne: true,
        msgIds: ['3EB0DM000000000001', '3EB0DM000000000002', '3EB0DM000000000003', '3EB0CRMNEW00000001', '3EB0CRMNEW00000002'],
      });
      assert.strictEqual(lookupCalls, beforeCrmPartial + 2, 'webPeerNumber 含 2 条新 msgId 时同样禁用部分命中并走真实查库');
      assert.strictEqual(crmRes2, '');
    });
  });

  // 8. R1 [Important-1] 对抗回归：长退避期内 >=60s 出现新 msgId 立即放行（不洗成旧消息），且 CRM webPeerNumber 超过 60s 不受长退避阻断
  await test('8. R1 Important-1 对抗回归：5 分钟退避期内 >=60s 出现新 msgId 立即放行重查；CRM webPeerNumber 超过 60s 不受长退避阻断', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      let nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const wc = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async () => wc.page,
        lookupPeerPhone: async () => { lookupCalls += 1; return nextResp; },
      };
      const { setupPeerClock, webPeerNumber } = loadPeerClock(fakeWaPage);
      const { ctx } = makeCtx('acc-r1-imp', wc, { now: () => clock.now() });
      const pc = setupPeerClock(ctx);
      pc.stop();

      // (8a) weakTitle 路径打到 5 分钟（300s）退避（第 1..5 次 notfound）
      wc.page = { chat: '', title: 'Slow Sync Client', msgIds: ['3EB0IMP00000000001', '3EB0IMP00000000002'], pair: null, drawerPhone: '' };
      await pc.tick(); // #1 -> 60s
      clock.advance(60_000); await pc.tick(); // #2 -> 60s
      clock.advance(60_000); await pc.tick(); // #3 -> 120s
      clock.advance(120_000); await pc.tick(); // #4 -> 240s
      clock.advance(240_000); await pc.tick(); // #5 -> 300s (at = T5, until = T5 + 300s)
      const callsAt5 = lookupCalls;

      // 在第 5 次退避的前 60s 内（+30s）新来 M3：60s 内可节流，但绝不能把 M3 洗成已核查旧消息！
      clock.advance(30_000);
      wc.page = { chat: '', title: 'Slow Sync Client', msgIds: ['3EB0IMP00000000001', '3EB0IMP00000000002', '3EB0IMP00000000003'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, callsAt5, '60s 内仍照常节流，不频繁查库');

      // 满 60s（+60s，仍在 300s 退避期内）：因为 M3 从未被真实查库核验，必须立即放行重查！
      clock.advance(30_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, callsAt5 + 1, '退避期满 60s 后存在未核查的新 msgId（M3），必须立即放行重查绝不吞新消息');

      // 再验证：满 60s 后才新来 M4（仍在 300s 退避期内）也立即放行；但若无新消息，顶栏继续受 300s 退避节流
      const callsAt6 = lookupCalls;
      clock.advance(65_000); // 满 60s，窗口仍为 [M1, M2, M3]（无新消息）
      await pc.tick();
      assert.strictEqual(lookupCalls, callsAt6, '无新 msgId 时顶栏在 300s 退避期内继续受退避节流');
      // 此时新来 M4 -> 立即放行重查
      wc.page = { chat: '', title: 'Slow Sync Client', msgIds: ['3EB0IMP00000000002', '3EB0IMP00000000003', '3EB0IMP00000000004'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, callsAt6 + 1, '退避期 >=60s 新到 M4 时必须立即放行重查');

      // (8b) @lid（byChat）路径打到 300s 退避：60s 内 CRM 复用负缓存；超过 60s 且 <300s 时，顶栏仍受退避节流，CRM webPeerNumber 立即放行补查！
      wc.page = { chat: '80011122233344@lid', title: 'CRM Lid Peer', msgIds: [], pair: null, drawerPhone: '' };
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      await pc.tick(); // #1 -> 60s
      clock.advance(60_000); await pc.tick(); // #2 -> 60s
      clock.advance(60_000); await pc.tick(); // #3 -> 120s
      clock.advance(120_000); await pc.tick(); // #4 -> 240s
      clock.advance(240_000); await pc.tick(); // #5 -> 300s
      const lidAt5 = lookupCalls;

      // +30s（<60s）：顶栏与 CRM 均复用 60s 负缓存
      clock.advance(30_000);
      await pc.tick();
      await webPeerNumber(wc, 'acc-r1-imp', { chat: '80011122233344@lid', title: 'CRM Lid Peer' });
      assert.strictEqual(lookupCalls, lidAt5, '60s 内顶栏与 CRM 共用负缓存');

      // +35s（总计 65s >= 60s 且 < 300s）：顶栏仍受 300s 退避节流，但 CRM webPeerNumber 必须放行补查并拿回号码
      clock.advance(35_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, lidAt5, '65s 时顶栏仍受 300s 退避节流');

      nextResp = { digits: '33612345678', chat: '33612345678@c.us', why: 'lid:contact', stores: [] };
      const crmFound = await webPeerNumber(wc, 'acc-r1-imp', { chat: '80011122233344@lid', title: 'CRM Lid Peer' });
      assert.strictEqual(lookupCalls, lidAt5 + 1, '超过 60s 后 CRM webPeerNumber 绝不能被 300s 长退避阻断');
      assert.strictEqual(crmFound, '33612345678', 'CRM webPeerNumber 补查应成功拿回号码');

      // (8c) chat === ''（weakTitle）路径同样验证：超过 60s 且无新 msgId 时，顶栏继续节流，但 CRM webPeerNumber 立即放行补查
      wc.page = { chat: '', title: 'CRM Weak Peer', msgIds: ['3EB0CRMWK000000001', '3EB0CRMWK000000002'], pair: null, drawerPhone: '' };
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      await pc.tick(); // #1 -> 60s
      clock.advance(60_000); await pc.tick(); // #2 -> 60s
      clock.advance(60_000); await pc.tick(); // #3 -> 120s
      const weakAt3 = lookupCalls;
      clock.advance(65_000); // 65s >= 60s 且 < 120s，无新 msgId
      await pc.tick();
      assert.strictEqual(lookupCalls, weakAt3, 'weakTitle 65s 无新 msgId 时顶栏仍受 120s 退避节流');
      nextResp = { digits: '447700900123', chat: '447700900123@c.us', why: 'msg:message', stores: [] };
      const crmWeakFound = await webPeerNumber(wc, 'acc-r1-imp', {
        chat: '', title: 'CRM Weak Peer', oneToOne: true, msgIds: ['3EB0CRMWK000000001', '3EB0CRMWK000000002'],
      });
      assert.strictEqual(lookupCalls, weakAt3 + 1, 'weakTitle 超过 60s 后 CRM webPeerNumber 绝不能被 120s 长退避阻断');
      assert.strictEqual(crmWeakFound, '447700900123');
    });
  });

  // 9. R2 [P0 Blocker-1 & Important-1] 对抗回归：部分命中截断未核验尾端 msgIds；reset() 清全量缓存；退登/关聊/异常态按账号隔离清负缓存
  await test('9. R2 对抗回归：部分命中仅向 onPeer 透传已验证前缀 msgIds（零重叠防串客）；reset()/退登/关聊/problems 清负缓存且不误删他号', async () => {
    await withClock(1_700_000_000_000, async (clock) => {
      let lookupCalls = 0;
      let nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const wcA = { isDestroyed: () => false, page: null };
      const wcB = { isDestroyed: () => false, page: null };
      const fakeWaPage = {
        readChatPeer: async (wc) => wc.page,
        lookupPeerPhone: async () => { lookupCalls += 1; return nextResp; },
      };
      const { setupPeerClock } = loadPeerClock(fakeWaPage);
      const sent = [];
      const peers = [];
      const problems = new Set();
      let liteJid = '55500011122233@lid';
      let liteCalls = 0;
      const views = new Map([
        ['acc-r2-a', { webContents: wcA }],
        ['acc-r2-b', { webContents: wcB }],
      ]);
      const ctx = {
        page: 'account',
        locked: false,
        activeId: 'acc-r2-a',
        win: { isVisible: () => true, isMinimized: () => false },
        shellView: { webContents: { isDestroyed: () => false, send: (ch, msg) => sent.push({ ch, msg }) } },
        customerStore: { list: () => [] },
        findAcc: (id) => (id === 'acc-r2-lite' ? { id, mode: 'lite' } : { id, mode: 'web' }),
        isLite: (a) => a.mode === 'lite',
        views,
        problems,
        parkedCustomer: () => false,
        liteChat: () => ({ jid: liteJid, view: liteJid ? { jid: liteJid, title: 'Lite Peer' } : null }),
        liteHost: { peerNumber: async () => { liteCalls += 1; return ''; } },
        now: () => clock.now(),
        onPeer: (id, info) => peers.push({ id, info }),
      };
      const pc = setupPeerClock(ctx);
      pc.stop();

      // (9a) P0 Blocker-1：部分命中过渡帧 [A2, A3, B1, B2] 发给 onPeer 的 info.msgIds 严格仅含已验证前缀 [A2, A3]
      wcA.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R2A00000000001', '3EB0R2A00000000002', '3EB0R2A00000000003'], pair: null, drawerPhone: '' };
      nextResp = { digits: '13125550111', chat: '13125550111@c.us', why: 'msg:message', stores: [] };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1);
      assert.deepStrictEqual(peers.at(-1).info.msgIds, ['3EB0R2A00000000001', '3EB0R2A00000000002', '3EB0R2A00000000003']);

      // 混入未核验的 B1/B2 过渡帧：0 次扫库，但 onPeer 收到的 info.msgIds 严格截断为 [A2, A3]，绝不含 B1/B2
      clock.advance(2000);
      wcA.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R2A00000000002', '3EB0R2A00000000003', '3EB0R2B00000000001', '3EB0R2B00000000002'], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, 1, '部分命中仍应保持 0 次扫库');
      const partialPeerMsgIds = peers.at(-1).info.msgIds || [];
      assert.deepStrictEqual(partialPeerMsgIds, ['3EB0R2A00000000002', '3EB0R2A00000000003'], '部分命中透传给 onPeer 的 msgIds 必须严格截断未核验尾端 B1/B2');
      // 落稳到纯 [B1, B2] 帧时，与上拍 onPeer 的 msgIds 重叠严格为 0
      const settledB = ['3EB0R2B00000000001', '3EB0R2B00000000002'];
      assert.strictEqual(settledB.some((id) => partialPeerMsgIds.includes(id)), false, '纯 [B1, B2] 帧与部分命中透传的 msgIds 重叠必须为 0');

      // (9b) Important-1：pc.reset() 清空 byMsg、5 分钟负缓存与 last（保留 W3 last='' 兼容）
      // 先为 acc-r2-b 打出 5 分钟负缓存
      ctx.activeId = 'acc-r2-b';
      wcB.page = { chat: '77700011122233@lid', title: 'Reset Backoff Peer', msgIds: [], pair: null, drawerPhone: '' };
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      await pc.tick(); // #1 -> 60s
      clock.advance(60_000); await pc.tick(); // #2 -> 60s
      clock.advance(60_000); await pc.tick(); // #3 -> 120s
      clock.advance(120_000); await pc.tick(); // #4 -> 240s
      clock.advance(240_000); await pc.tick(); // #5 -> 300s
      const callsAtB5 = lookupCalls;
      clock.advance(10_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, callsAtB5, 'reset 前 acc-r2-b 应处于 300s 退避内');

      // 切回 acc-r2-a 确认 reset 前命中 byMsg 且 last 去重不重发
      ctx.activeId = 'acc-r2-a';
      wcA.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0R2A00000000001', '3EB0R2A00000000002', '3EB0R2A00000000003'], pair: null, drawerPhone: '' };
      nextResp = { digits: '13125550111', chat: '13125550111@c.us', why: 'msg:message', stores: [] };
      await pc.tick();
      const sentOnA = sent.length;
      const callsOnA = lookupCalls;
      await pc.tick();
      assert.strictEqual(sent.length, sentOnA, 'reset 前同值去重不重发');
      assert.strictEqual(lookupCalls, callsOnA, 'reset 前命中 byMsg 不重查');

      // 调用 pc.reset()：清空 byMsg、5 分钟负缓存与 last
      pc.reset();
      await pc.tick();
      assert.strictEqual(sent.length, sentOnA + 1, 'pc.reset() 后必须保留 last="" 兼容并重新下发 peer:zone');
      assert.strictEqual(lookupCalls, callsOnA + 1, 'pc.reset() 必须清空 byMsg 强制重新查库');
      // 切到 acc-r2-b：5 分钟负缓存与退避计数均已清空，立即重查且新一次仅 60s
      ctx.activeId = 'acc-r2-b';
      nextResp = { digits: '', chat: '', why: 'notfound', stores: [] };
      const callsBeforeBRe = lookupCalls;
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBeforeBRe + 1, 'pc.reset() 必须清空 5 分钟负缓存，acc-r2-b 立即重查');
      clock.advance(60_000);
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBeforeBRe + 2, 'pc.reset() 后退避计数已归零，重新从 60s 起算');

      // (9c) 退登/关聊（!r）、problems.has(acc.id)、!lc.jid 清理本账号负缓存与退避，绝不误删他号缓存
      // 先在 acc-r2-a 和 acc-r2-b 各自建立 120s 负缓存
      ctx.activeId = 'acc-r2-a';
      wcA.page = { chat: '88800011122233@lid', title: 'Logout Peer A', msgIds: [], pair: null, drawerPhone: '' };
      await pc.tick(); // #1
      clock.advance(60_000); await pc.tick(); // #2
      clock.advance(60_000); await pc.tick(); // #3 -> 120s
      ctx.activeId = 'acc-r2-b';
      wcB.page = { chat: '77700011122233@lid', title: 'Reset Backoff Peer', msgIds: [], pair: null, drawerPhone: '' };
      await pc.tick(); // 刷新 acc-r2-b 负缓存（60s+ 内有效）
      const callsBothCached = lookupCalls;

      // acc-r2-a 退登回二维码页 / Esc 关聊（readChatPeer 返回 null）
      ctx.activeId = 'acc-r2-a';
      wcA.page = null;
      clock.advance(5000);
      await pc.tick();
      // acc-r2-a 重新打开原对话：负缓存与 120s 退避必须已清空，立即重查且首次仅 60s
      wcA.page = { chat: '88800011122233@lid', title: 'Logout Peer A', msgIds: [], pair: null, drawerPhone: '' };
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBothCached + 1, '!r（退登/关聊）后 acc-r2-a 负缓存与退避必须已清空并立即重查');
      // 同时核实 acc-r2-b 负缓存未被误删
      ctx.activeId = 'acc-r2-b';
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBothCached + 1, '清理 acc-r2-a 负缓存时绝不能误删 acc-r2-b 缓存');

      // problems.has(acc.id) 清理本账号负缓存
      ctx.activeId = 'acc-r2-a';
      problems.add('acc-r2-a');
      await pc.tick();
      problems.delete('acc-r2-a');
      const callsBeforeProbRe = lookupCalls;
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBeforeProbRe + 1, 'problems.has(acc.id) 必须清理本账号负缓存');

      // 轻量号 !lc.jid 清理本账号负缓存
      ctx.activeId = 'acc-r2-lite';
      liteJid = '55500011122233@lid';
      await pc.tick(); // #1 -> 60s 负缓存
      const liteAfter1 = liteCalls;
      await pc.tick();
      assert.strictEqual(liteCalls, liteAfter1, '轻量号负缓存生效');
      liteJid = '';
      await pc.tick(); // !lc.jid 清理负缓存
      liteJid = '55500011122233@lid';
      await pc.tick();
      assert.strictEqual(liteCalls, liteAfter1 + 1, '轻量号 !lc.jid 必须清理本账号负缓存');

      // 视图销毁/不存在时清理本账号负缓存
      ctx.activeId = 'acc-r2-a';
      const callsBeforeDestroyed = lookupCalls;
      views.delete('acc-r2-a');
      await pc.tick();
      views.set('acc-r2-a', { webContents: wcA });
      await pc.tick();
      assert.strictEqual(lookupCalls, callsBeforeDestroyed + 1, '视图不存在/已销毁时必须清理本账号负缓存');
    });
  });

  console.log(failures ? `\n共 ${failures} 项失败` : '\ncheck-peer-cache 全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
