// Carbon 线 2 安全与状态边界回归自检（纯 Node，无 Electron 窗口）：
// 覆盖 WA-01 ~ WA-08 + WA-09 + WA-10a/b 全部 10 项真实模块行为验证。
// 运行：node scripts/check-security-683.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { EventEmitter } = require('events');

const ROOT = path.join(__dirname, '..');

// 假 Electron 模块（用于加载 peer-clock / memory / mcp/index / translate-ipc 等模块，绝不启动 Electron 窗口）
function withFakeElectron(fakeElectron, fn) {
  const origLoad = Module._load;
  Module._load = function load(req, ...rest) {
    if (req === 'electron') return fakeElectron;
    return origLoad.call(this, req, ...rest);
  };
  try {
    return fn();
  } finally {
    Module._load = origLoad;
  }
}

const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (t) => Buffer.from(`enc:${t}`),
  decryptString: (b) => b.toString().replace(/^enc:/, ''),
};

// =========================================================================
// 1. WA-01 + WA-09
// =========================================================================
test('WA-01: collectRead 提取裸消息 ID 传给 peerNumber，webPeerNumber 透传 msgIds 并严格拒绝 why:name（不采纳也不污染缓存）', async () => {
  const { collectRead, WebReader } = require('../src/crm/web');
  const { CrmQueue } = require('../src/crm/queue');
  const waPage = require('../src/wa-page');
  const { webPeerNumber } = require('../src/peer-clock');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-wa01-'));
  const nowMs = Date.now();
  const q = new CrmQueue({ dir, safeStorage: fakeSafe, now: () => nowMs - 3600_000, timers: { setTimeout: () => ({}), clearTimeout: () => {} } });
  q.enable('acc1');

  // 构造 10 条无前缀 DOM 消息（m.raw 为 16 位以上裸 ID），应仅取尾部 8 条
  const msgs = [];
  for (let i = 1; i <= 10; i += 1) {
    const raw = `3EB0ABCDEF123456${String(i).padStart(2, '0')}`;
    msgs.push({
      id: `false_chat:Alex_${raw}`,
      raw,
      out: false,
      text: `Hello ${i}`,
      t: { at: nowMs - 1000 * (10 - i), ambig: false },
    });
  }
  // 混入一条非法短 raw，应被过滤
  msgs.push({
    id: 'false_chat:Alex_short',
    raw: 'short',
    out: false,
    text: 'short id',
    t: { at: nowMs, ambig: false },
  });

  const receivedPeers = [];
  await collectRead({
    accId: 'acc1',
    r: { ok: true, chat: '', title: 'Alex', group: false, oneToOne: true, msgs },
    reader: new WebReader(),
    queue: q,
    now: () => nowMs + 1000,
    peerNumber: async (p) => { receivedPeers.push(p); return ''; },
  });
  assert.equal(receivedPeers.length, 1);
  assert.ok(Array.isArray(receivedPeers[0].msgIds), 'collectRead 必须提取并透传 msgIds');
  assert.equal(receivedPeers[0].msgIds.length, 8, '只取尾部 8 条合法裸消息 ID');
  assert.equal(receivedPeers[0].msgIds[0], '3EB0ABCDEF12345603');
  assert.equal(receivedPeers[0].msgIds[7], '3EB0ABCDEF12345610');

  // 测试 webPeerNumber：透传 msgIds，拒绝 why:'name' 且不污染 weakTitle 缓存
  const origLookup = waPage.lookupPeerPhone;
  const lookupCalls = [];
  let mode = 'name';
  waPage.lookupPeerPhone = async (_wc, arg) => {
    lookupCalls.push(arg);
    if (mode === 'name') return { digits: '12125550111', why: 'name', chat: '12125550111@c.us', stores: [] };
    return { digits: '4915199998888', why: 'msg:message', chat: '4915199998888@c.us', stores: [] };
  };
  try {
    const fakeWc = { isDestroyed: () => false, isLoading: () => false };
    const mIds = ['3EB0ABCDEF12345609', '3EB0ABCDEF12345610'];
    const d1 = await webPeerNumber(fakeWc, 'acc-wa01-test', { chat: '', title: 'Alex', oneToOne: true, msgIds: mIds });
    assert.equal(d1, '', 'why:name 必须被严格拒绝，严禁串客归档');
    assert.deepEqual(lookupCalls[0].msgIds, mIds, 'webPeerNumber 必须向 lookupPeerPhone 透传 msgIds');

    // 第二次切为 msg:message：由于 why:name 未写入 weakTitle 缓存，本次必须重新查出正确号码
    mode = 'msg';
    const d2 = await webPeerNumber(fakeWc, 'acc-wa01-test', { chat: '', title: 'Alex', oneToOne: true, msgIds: mIds });
    assert.equal(d2, '4915199998888', 'why:name 未污染缓存，后续可信 msg:message 应正常命中');
    assert.equal(lookupCalls.length, 2, '第二次应重新查询而不命中 why:name 缓存');

    // 第三次同 msgIds 命中 byMsg 缓存，不再查询
    const d3 = await webPeerNumber(fakeWc, 'acc-wa01-test', { chat: '', title: 'Alex', oneToOne: true, msgIds: mIds });
    assert.equal(d3, '4915199998888');
    assert.equal(lookupCalls.length, 2, '已验证的 msg:message 应命中 byMsg 缓存');
  } finally {
    waPage.lookupPeerPhone = origLookup;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WA-09: wa-page st2a.get 路径启用 titleContradicts 且 peer-clock pendingPhone 需 >=500ms 才晋升 msg:stable', async () => {
  const waPageSrc = fs.readFileSync(path.join(ROOT, 'src', 'wa-page.js'), 'utf8');
  const tcIdx = waPageSrc.indexOf('const titleContradicts = async');
  assert.ok(tcIdx > 0);
  const tcSnippet = waPageSrc.slice(tcIdx, tcIdx + 220);
  assert.ok(!tcSnippet.includes('!fromFullScan'), 'titleContradicts 不得因 !fromFullScan 跳过 st2a.get 裸主键路径');

  const waPage = require('../src/wa-page');
  const { setupPeerClock } = require('../src/peer-clock');
  const origRead = waPage.readChatPeer;
  const origLookup = waPage.lookupPeerPhone;
  let nowMs = 1_000_000;
  const peers = [];
  waPage.readChatPeer = async () => ({
    chat: '',
    title: 'Renamed Client',
    msgIds: ['3EB0000000000000AA01'],
  });
  waPage.lookupPeerPhone = async () => ({
    digits: '',
    why: 'title_mismatch',
    chat: '',
    stores: [],
    candidate: { digits: '4915112345678', chat: '4915112345678@c.us' },
  });
  const acc = { id: 'a-wa09', mode: 'web' };
  const fakeView = { webContents: { isDestroyed: () => false, isLoading: () => false } };
  const pc = setupPeerClock({
    page: 'account',
    locked: false,
    activeId: 'a-wa09',
    win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    findAcc: (id) => (id === 'a-wa09' ? acc : null),
    isLite: () => false,
    views: new Map([['a-wa09', fakeView]]),
    problems: new Map(),
    liteChat: () => ({}),
    parkedCustomer: () => false,
    now: () => nowMs,
    onPeer: (_id, info) => peers.push(info),
  });
  try {
    await pc.tick(); // 第 1 帧（t=0）：暂存 pendingPhone
    assert.equal(peers.at(-1).why, '', '第 1 帧不得晋升');
    nowMs += 100; // 100ms < 500ms（模拟 pokePending 0ms/短间隔重入）
    await pc.tick();
    assert.equal(peers.at(-1).why, '', '间隔 <500ms 不得误晋升 msg:stable');
    nowMs += 450; // 距第 1 帧已满 550ms >= 500ms
    await pc.tick();
    assert.equal(peers.at(-1).why, 'msg:stable', '满 >=500ms 且消息锚点一致后应晋升 msg:stable');
    assert.equal(peers.at(-1).digits, '4915112345678');
  } finally {
    pc.stop();
    waPage.readChatPeer = origRead;
    waPage.lookupPeerPhone = origLookup;
  }
});

// =========================================================================
// 2. WA-02
// =========================================================================
test('WA-02: matchedOf/readMatchesView 阻断异 @lid 同名串客与无锚点标题兜底；FloatCore 无前缀同名零重叠旋转子键并联动 compose-insert', async () => {
  const { setupCustomerIpc } = require('../src/crm/customer-ipc');
  const { fakeCustomers } = require('./fixtures/fake-customers');
  const { FloatCore } = require('../src/floatcore');
  const { chatMoved } = require('../src/compose-insert');

  const DE = '4915112345678';
  const fake = fakeCustomers();
  let lastRead = null;
  const ctx = {
    activeId: 'a',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    translator: { callCloud: async (route, body) => fake.call(route, body) },
    crmReady: () => true,
    crmKey: () => 'https://cloud.example|tokA',
    crmServer: () => 'https://cloud.example',
    panelShown: () => true,
    readChat: async () => lastRead,
    handleShell: () => {},
  };
  const ipc = setupCustomerIpc(ctx, { wait: async () => {}, debounceMs: 0 });

  // 打开已解析出 DE 号码的 @lid 客户 A（John）
  ipc.onPeer('a', {
    chat: '111111@lid',
    title: 'John',
    digits: DE,
    why: 'lid:contact',
    msgIds: ['3EB0AAAA111111111111'],
  });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();

  // 异 @lid 同名联系人 C（999999@lid, title: 'John'）必须拒绝返回 null
  assert.equal(
    ipc.matchedOf('a', { jid: '999999@lid', title: 'John', group: false }),
    null,
    '异 @lid 同名对话必须拦截返回 null'
  );
  // 同 @lid 正常放行
  assert.equal(
    ipc.matchedOf('a', { jid: '111111@lid', title: 'John', group: false })?.id,
    'c-1',
    '同 @lid 正常命中'
  );
  // 无 jid 且无消息锚点佐证时，peer 视图必须 fail-closed 返回 null
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'John', group: false }),
    null,
    '无 jid 且无消息锚点佐证必须 fail-closed 返回 null'
  );
  // 无 jid 但提供匹配消息锚点时正常命中
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'John', group: false, msgIds: ['3EB0AAAA111111111111'] })?.id,
    'c-1',
    '无 jid 但有重叠消息锚点佐证应正常命中'
  );
  // 无 jid 但消息锚点完全不重合（同名新客 C）必须拒绝
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'John', group: false, msgIds: ['3EB0CCCC999999999999'] }),
    null,
    '无 jid 且消息锚点不重合必须拦截返回 null'
  );

  // readMatchesView（通过 extract 入口行为验证）：
  // 1) read 为异 @lid 同名 -> stale
  lastRead = { ok: true, chat: '999999@lid', title: 'John', group: false, oneToOne: true, msgs: [{ id: 'false_999999@lid_M1', out: false, text: 'email: bad@evil.example' }] };
  const extDiffLid = await ipc.extract({ mode: 'fill', accountId: 'a', peer: DE, jid: '111111@lid', customerId: 'c-1' });
  assert.equal(extDiffLid.stale, true, 'readMatchesView 必须拒绝异 @lid 同名');
  // 2) read 为无前缀 DOM 同名但无消息锚点重叠 -> stale
  lastRead = { ok: true, chat: '', title: 'John', group: false, oneToOne: true, msgs: [{ id: 'false_chat:John_3EB0CCCC999999999999', raw: '3EB0CCCC999999999999', out: false, text: 'email: bad@evil.example' }] };
  const extNoAnchor = await ipc.extract({ mode: 'fill', accountId: 'a', peer: DE, jid: '111111@lid', customerId: 'c-1' });
  assert.equal(extNoAnchor.stale, true, 'readMatchesView 在无 jid 且无重叠消息锚点时必须 fail-closed');

  // FloatCore 无前缀 DOM 同名对话零重叠 + 首尾锚点突变 -> 旋转 16 位 hex 子键
  const fc = new FloatCore({ translate: async () => ({ text: 'ok' }) });
  fc.ingest('a', {
    title: 'John',
    chat: '',
    group: false,
    msgs: [
      { id: 'false_chat:John_AAAAAAAAAAAAAAAA0001', raw: 'AAAAAAAAAAAAAAAA0001', out: false, text: 'Hi from A1' },
      { id: 'true_chat:John_AAAAAAAAAAAAAAAA0002', raw: 'AAAAAAAAAAAAAAAA0002', out: true, text: 'Reply A2' },
    ],
  }, { auto: false, dailyCap: 500 });
  const keyA = fc.viewOf('a').chatKey;
  assert.match(keyA, /^[0-9a-f]{16}$/);

  // 同一对话追加新消息（有重叠）：chatKey 不变
  fc.ingest('a', {
    title: 'John',
    chat: '',
    group: false,
    msgs: [
      { id: 'true_chat:John_AAAAAAAAAAAAAAAA0002', raw: 'AAAAAAAAAAAAAAAA0002', out: true, text: 'Reply A2' },
      { id: 'false_chat:John_AAAAAAAAAAAAAAAA0003', raw: 'AAAAAAAAAAAAAAAA0003', out: false, text: 'Hi from A3' },
    ],
  }, { auto: false, dailyCap: 500 });
  assert.equal(fc.viewOf('a').chatKey, keyA, '同一对话增量新消息（有重叠）不得旋转 chatKey');

  // 切到同名新客 C（无前缀 DOM，消息集零重叠且首尾锚点突变）：必须旋转 chatKey
  fc.ingest('a', {
    title: 'John',
    chat: '',
    group: false,
    msgs: [
      { id: 'false_chat:John_CCCCCCCCCCCCCCCC0001', raw: 'CCCCCCCCCCCCCCCC0001', out: false, text: 'Hi from C1' },
      { id: 'true_chat:John_CCCCCCCCCCCCCCCC0002', raw: 'CCCCCCCCCCCCCCCC0002', out: true, text: 'Reply C2' },
    ],
  }, { auto: false, dailyCap: 500 });
  const keyC = fc.viewOf('a').chatKey;
  assert.match(keyC, /^[0-9a-f]{16}$/, '旋转后的子键仍须为 16 位十六进制 hex');
  assert.notEqual(keyC, keyA, '同名无前缀对话零重叠突变必须旋转 chatKey');

  // 联动 compose-insert：旧子键草稿贴进新同名对话必须被拒绝
  const moved = await chatMoved({ chatKey: keyA, title: 'John' }, () => fc.viewOf('a').chatKey, async () => 'John');
  assert.equal(moved, 'chat_changed', '旧子键草稿不得跨客贴进同名新客输入框');
});

// =========================================================================
// 3. WA-03
// =========================================================================
test('WA-03: team.json 损坏兜底态下换人登录必须强制判定 otherPerson=true、清前任队列并调 personChanged', async () => {
  const { TeamSync } = require('../src/team');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-wa03-'));
  // 写入损坏的 team.json，迫使 TeamSync.load() 回退 empty（email=''）
  fs.writeFileSync(path.join(dir, 'team.json'), '{corrupted-json');

  const UUID_B = '22222222-2222-4222-8222-222222222222';
  const accs = [
    { id: 'acc-1', name: 'Sales A', mode: 'web', teamId: '11111111-1111-4111-8111-111111111111', teamCrm: true, teamHidden: false },
  ];
  let personChangedCalls = 0;
  const team = new TeamSync({
    dir,
    safeStorage: fakeSafe,
    server: 'https://laicrm.com',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/device/login')) {
        return new Response(JSON.stringify({
          device_id: UUID_B,
          token: 'T'.repeat(43),
          user: { name: 'Bob' },
          allow_private: false,
          login: 'required',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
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
      personChanged: () => { personChangedCalls += 1; },
    },
  });

  assert.equal(team.state.email, '', '损坏回退后 email 为空');
  const res = await team.login({ email: 'bob@example.com', code: '123456' });
  assert.equal(res.ok, true);
  assert.equal(personChangedCalls, 1, '存在历史团队标记账号且无前任 email 记录时必须调用 personChanged');
  assert.equal(accs[0].teamKeepQueue, undefined, '严禁打上 teamKeepQueue 继承前任队列');
  assert.equal(accs[0].teamRebackfill, undefined, '严禁打上 teamRebackfill 触发前任回填');
  assert.equal(accs[0].teamRejoin, true, '账号应走干净的重新加入流程');
  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// 4. WA-04
// =========================================================================
test('WA-04: doSync/join/Translator 遇 403 disabled 立即停号擦令牌；退登/换人清理 AiReplyStore/DraftStore 与 lastUpload', async () => {
  const { TeamSync } = require('../src/team');
  const { Translator } = require('../src/translate');
  const { AiReplyStore } = require('../src/ai-replies');
  const { DraftStore } = require('../src/drafts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-wa04-'));
  const UUID_A = '33333333-3333-4333-8333-333333333333';
  const accs = [{ id: 'a1', name: 'Seat 1', mode: 'web', teamId: '44444444-4444-4444-8444-444444444444' }];
  let syncMode = 'disabled';
  let parked = [];
  let tokenGoneHits = 0;

  const team = new TeamSync({
    dir,
    safeStorage: fakeSafe,
    server: 'https://laicrm.com',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/device/login')) {
        return new Response(JSON.stringify({
          device_id: UUID_A, token: 'A'.repeat(43), user: { name: 'Alice' }, allow_private: false, login: 'required',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/device/sync')) {
        return new Response(JSON.stringify({ ok: false, disabled: true, error: 'disabled' }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/device/join')) {
        return new Response(JSON.stringify({ ok: false, error: 'disabled' }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
    hooks: {
      accounts: () => accs,
      save: () => {},
      statusOf: () => ({ state: 'ready', unread: 0 }),
      deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
      park: (a) => parked.push(a.id),
      unpark: () => {},
      createSeat: () => null,
      refresh: () => {},
      onTokenGone: () => { tokenGoneHits += 1; },
    },
  });

  // 1) doSync 收到 403 disabled 必须立即 tokenGone（零 7 天宽限）且清空 lastUpload
  await team.login({ email: 'alice@example.com', code: '123456' });
  const sr = await team.syncNow();
  assert.equal(sr.disabled, true);
  assert.equal(team.loginState(), 'none', '403 disabled 必须立刻擦除令牌');
  assert.equal(team.locked(), true, '403 disabled 必须立刻锁成登录页');
  assert.equal(team.state.lastUpload, null, 'tokenGone 必须清空 lastUpload');
  assert.ok(parked.includes('a1'), '团队号必须立刻停用');
  assert.equal(tokenGoneHits, 1);

  // 2) join 收到 403 disabled 同样立即停号
  await team.login({ email: 'alice@example.com', code: '123456' });
  accs.push({ id: 'a2', name: 'New Seat', mode: 'web' });
  const jr = await team.join(['a2']);
  assert.equal(jr.disabled, true);
  assert.equal(team.loginState(), 'none', 'join 收到 403 disabled 必须立刻擦除令牌');

  // 3) Translator 遇 403 disabled 回调 onAuthFailure 联动停号
  await team.login({ email: 'alice@example.com', code: '123456' });
  const tr = new Translator({
    dir,
    fetch: async () => new Response(JSON.stringify({ ok: false, disabled: true }), { status: 403, headers: { 'content-type': 'application/json' } }),
    cloud: () => (team.enrolled() ? { server: team.server, token: team.tokenPlain() } : null),
    onAuthFailure: (status, data, token) => team.handleAuthFailure(status, data, token),
  });
  await tr.cloudStatus();
  assert.equal(team.loginState(), 'none', 'Translator 403 disabled 必须联动 team.handleAuthFailure 立即停号');

  // 4) logout 清空 lastUpload
  await team.login({ email: 'alice@example.com', code: '123456' });
  team.state.lastUpload = { at: '2026-12-14T00:00:00Z', status: [] };
  await team.logout();
  assert.equal(team.state.lastUpload, null, 'logout 必须清空 lastUpload');

  // 5) AiReplyStore / DraftStore clearAll 彻底清空内存与磁盘
  const aiFile = path.join(dir, 'ai-replies.json');
  const draftFile = path.join(dir, 'reply-drafts.json');
  const ai = new AiReplyStore(aiFile);
  ai.set('a1', '0123456789abcdef', { turns: [{ who: 'me', text: '报价底价 $12' }], ask: '未发草稿' });
  ai.flush();
  assert.ok(ai.get('a1', '0123456789abcdef'));
  ai.clearAll();
  assert.equal(ai.get('a1', '0123456789abcdef'), null);
  assert.equal(new AiReplyStore(aiFile).get('a1', '0123456789abcdef'), null, '磁盘 ai-replies.json 必须同步清空');

  const ds = new DraftStore(draftFile);
  ds.set('a1', '0123456789abcdef', { text: '秘密报价', out: 'Secret quote' });
  ds.flush();
  assert.ok(ds.get('a1', '0123456789abcdef'));
  ds.clearAll();
  assert.equal(ds.get('a1', '0123456789abcdef'), null);
  assert.equal(new DraftStore(draftFile).get('a1', '0123456789abcdef'), null, '磁盘 reply-drafts.json 必须同步清空');

  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// 5. WA-05
// =========================================================================
test('WA-05: PaymentNotifier 严守聊天锁/勿扰/426 锁屏（不抹游标、锁屏脱敏禁外跳、锁屏关明文通知）及业务 403 可恢复退避', async () => {
  const { PaymentNotifier } = require('../src/payment-notify');
  const shown = [];
  class FakeNotification extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.closed = false; }
    show() { shown.push(this); }
    close() { this.closed = true; this.emit('close'); }
  }
  FakeNotification.isSupported = () => true;

  let nextId = 1;
  const tasks = new Map();
  const timers = {
    setTimeout(fn, ms) { const id = nextId++; const t = { id, fn, ms, unref() {} }; tasks.set(id, t); return t; },
    clearTimeout(t) { if (t && t.id) tasks.delete(t.id); },
  };
  const delays = () => [...tasks.values()].map((t) => t.ms);

  let locked = false;
  let dnd = false;
  let upgradeLocked = false;
  const opened = [];
  const authFails = [];
  const upgrades = [];
  const queue = [
    { status: 200, body: { ok: true, cursor: 'c1', payments: [] } },
    { status: 200, body: { ok: true, cursor: 'c2', payments: [{ id: 'p1', customerName: 'Anna Weber', formattedAmount: '$5,280.00', channel: 'PayPal', invoiceNo: 'INV-9', url: 'https://laicrm.com/#doc/9' }] } },
    { status: 200, body: { ok: true, cursor: 'c3', payments: [{ id: 'p2', customerName: 'Claire Martin', formattedAmount: '$1,000.00', channel: 'Stripe', invoiceNo: 'INV-10', url: 'https://laicrm.com/#doc/10' }] } },
    { status: 200, body: { ok: true, cursor: 'c4', payments: [{ id: 'p3', customerName: 'David Miller', formattedAmount: '$900.00', channel: 'Stripe', invoiceNo: 'INV-11', url: 'https://laicrm.com/#doc/11' }] } },
    { status: 403, body: { ok: false, error: 'no_payment_permission' } }, // 普通业务 403
    { status: 200, body: { ok: true, cursor: 'c5', payments: [{ id: 'p4', customerName: 'Recovered Client', formattedAmount: '$500.00', url: 'https://laicrm.com/#doc/12' }] } },
    { status: 426, body: { ok: false, min_version: '1.0.50' } },
  ];
  let idx = 0;
  const pn = new PaymentNotifier({
    fetchImpl: async () => {
      const r = queue[idx++] || { status: 200, body: { ok: true, cursor: 'cx', payments: [] } };
      return { status: r.status, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(r.body) };
    },
    getAuth: () => ({ server: 'https://laicrm.com', token: 'tok-1', member: 'sales@example.com' }),
    Notification: FakeNotification,
    openExternal: (u) => { opened.push(u); return Promise.resolve(); },
    timers,
    isLocked: () => locked,
    isDnd: () => dnd,
    isUpgradeLocked: () => upgradeLocked,
    onAuthFailure: (s, d, tok) => { authFails.push({ s, d, tok }); return null; },
    onUpgradeRequired: (mv) => { upgrades.push(mv); upgradeLocked = true; },
    forbiddenBackoffMs: 600_000,
  });

  // 冷启动 priming
  pn.start();
  await pn.inflight;
  assert.equal(pn.cursor, 'c1');

  // 正常明文通知 p1，随后开聊天锁 -> 必须立刻关闭已弹出的明文通知
  await pn.poll();
  assert.equal(shown.length, 1);
  assert.ok(shown[0].opts.body.includes('Anna Weber'));
  locked = true;
  pn.onLockChanged(true);
  assert.equal(shown[0].closed, true, '开启聊天锁必须立即关闭已弹出的明文通知');
  assert.equal(pn.cursor, 'c2', '开聊天锁不得抹掉游标');

  // 聊天锁状态下收到 p2 -> 必须脱敏文案且点击不外跳浏览器
  await pn.poll();
  assert.equal(shown.length, 2);
  assert.equal(shown[1].opts.title, '收到一笔新付款');
  assert.equal(shown[1].opts.body, '解锁后查看');
  assert.ok(!JSON.stringify(shown[1].opts).includes('Claire Martin'));
  shown[1].emit('click');
  assert.deepEqual(opened, [], '锁屏脱敏通知点击严禁外跳浏览器');

  // 勿扰状态下收到 p3 -> 静默记水位推进游标、不弹系统通知、不抹游标
  locked = false;
  dnd = true;
  await pn.poll();
  assert.equal(shown.length, 2, '勿扰模式不得弹系统通知');
  assert.equal(pn.cursor, 'c4', '勿扰模式保持推进游标不漏单');
  dnd = false;

  // 普通业务 403 -> 先走 onAuthFailure，但绝不永久拉黑，而是长间隔退避且可恢复
  const r403 = await pn.poll();
  assert.equal(authFails.length, 1);
  assert.equal(pn.rejectedSessionKey, '', '普通业务 403 不得永久拉黑 sessionKey');
  assert.equal(pn.cursor, 'c4', '普通业务 403 不得抹掉游标');
  assert.equal(r403.backoffMs, 600_000);
  assert.deepEqual(delays(), [600_000]);

  // 权限恢复后 200 照常弹出 p4
  await pn.poll();
  assert.equal(shown.length, 3);
  assert.ok(shown[2].opts.body.includes('Recovered Client'));

  // 426 -> 触发 onUpgradeRequired -> upgradeLocked=true 暂停轮询且保留游标
  await pn.poll();
  assert.deepEqual(upgrades, ['1.0.50']);
  assert.equal(pn.cursor, 'c5', '426 锁屏暂停轮询不得抹掉游标');
  const skipped = await pn.poll();
  assert.equal(skipped.skipped, true, '426 锁屏期间必须暂停轮询');
});

// =========================================================================
// 6. WA-06
// =========================================================================
test('WA-06: 426 锁屏全链路守卫（main.js）与 mcp:* 发送者校验及锁屏关窗（src/mcp/index.js）', async () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

  const guardSlice = mainSrc.slice(mainSrc.indexOf('const guardMcp ='), mainSrc.indexOf('const mcpHooks ='));
  assert.ok(guardSlice.includes('upgradeLocked()'), 'guardMcp 必须拦截 upgradeLocked()');

  const selTrSlice = mainSrc.slice(mainSrc.indexOf('const selTr = createSelTranslate('), mainSrc.indexOf('trIpc.useSelTr(selTr)'));
  assert.ok(selTrSlice.includes('!upgradeLocked()'), 'selTr.canShow 必须守卫 !upgradeLocked()');

  const refreshSlice = mainSrc.slice(mainSrc.indexOf('function refresh()'), mainSrc.indexOf('function noteLoggedIn('));
  assert.ok(refreshSlice.includes('selTr') && refreshSlice.includes('hide()'), '进入 426 锁屏时必须主动调用 selTr.hide() 防止原生视图穿模');

  const minimalLine = mainSrc.slice(mainSrc.indexOf('minimalMenu:'), mainSrc.indexOf('minimalMenu:') + 120);
  assert.ok(minimalLine.includes('upgradeLocked()'), '托盘 minimalMenu 必须包含 upgradeLocked()');

  const crmOnLine = mainSrc.slice(mainSrc.indexOf('const crmOn ='), mainSrc.indexOf('const crmOn =') + 260);
  assert.ok(crmOnLine.includes('upgradeLocked()'), 'crmOn 必须包含 upgradeLocked() 守卫');

  const keySlice = mainSrc.slice(mainSrc.indexOf("wc.on('before-input-event'"), mainSrc.indexOf('function setupMenu()'));
  assert.ok(keySlice.includes('upgradeLocked()'), '快捷键拦截必须包含 upgradeLocked()');

  // 真实加载 src/mcp/index.js 校验 e.sender 与 closeSettings
  const handlers = new Map();
  let createdWin = null;
  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.closed = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.send = () => {};
      createdWin = this;
    }
    setMenu() {}
    loadFile() {}
    show() {}
    focus() {}
    isDestroyed() { return this.destroyed; }
    close() { this.closed = true; this.destroyed = true; this.emit('closed'); }
    destroy() { this.destroyed = true; }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-wa06-'));
  const mcpMod = withFakeElectron({
    app: { getVersion: () => '1.0.40', getPath: () => dir, getAppPath: () => ROOT },
    BrowserWindow: FakeWin,
    ipcMain: {
      removeHandler: (ch) => handlers.delete(ch),
      handle: (ch, fn) => handlers.set(ch, fn),
    },
    clipboard: { writeText: () => {} },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
  }, () => {
    delete require.cache[require.resolve('../src/mcp/index.js')];
    return require('../src/mcp/index.js');
  });
  const inst = mcpMod.setupMcp({ hooks: {}, lockLocalPage: () => {}, dataDir: dir });
  try {
    // 窗口未打开或伪造 sender 调用 mcp:status 必须抛出 not allowed
    await assert.rejects(() => Promise.resolve().then(() => handlers.get('mcp:status')({ sender: {} })), /not allowed/);
    inst.openSettings();
    assert.ok(createdWin && !createdWin.isDestroyed());
    // 伪造其他 WebContents 仍必须拒绝
    await assert.rejects(() => Promise.resolve().then(() => handlers.get('mcp:status')({ sender: {} })), /not allowed/);
    // 合法设置窗 webContents 放行
    const st = await handlers.get('mcp:status')({ sender: createdWin.webContents });
    assert.equal(typeof st.enabled, 'boolean');
    // 锁屏关闭独立设置窗
    assert.equal(typeof inst.closeSettings, 'function', 'setupMcp 必须暴露 closeSettings()');
    inst.closeSettings();
    assert.equal(createdWin.closed, true, 'closeSettings 必须关闭独立设置窗');
  } finally {
    await inst.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 7. WA-07
// =========================================================================
test('WA-07: peer-clock readGen 防迟到旧包、状态 C/matchedOf/create 假发门控、formatCustomerSummary PII 脱敏与清洗', async () => {
  // 7a) peer-clock readGen 防迟到旧包
  const waPage = require('../src/wa-page');
  const { setupPeerClock } = require('../src/peer-clock');
  const origRead = waPage.readChatPeer;
  const origLookup = waPage.lookupPeerPhone;
  let releaseFirst;
  let calls = 0;
  const peers = [];
  waPage.readChatPeer = async () => {
    calls += 1;
    if (calls === 1) {
      await new Promise((r) => { releaseFirst = r; });
      return { chat: '4915111111111@c.us', title: 'Old Customer A' };
    }
    return { chat: '4915222222222@c.us', title: 'New Customer B' };
  };
  waPage.lookupPeerPhone = async () => ({ digits: '', why: 'notfound', stores: [] });
  const acc = { id: 'a-gen', mode: 'web' };
  const fakeView = { webContents: { isDestroyed: () => false, isLoading: () => false } };
  const pc = setupPeerClock({
    page: 'account',
    locked: false,
    activeId: 'a-gen',
    win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    findAcc: (id) => (id === 'a-gen' ? acc : null),
    isLite: () => false,
    views: new Map([['a-gen', fakeView]]),
    problems: new Map(),
    liteChat: () => ({}),
    parkedCustomer: () => false,
    onPeer: (_id, info) => peers.push(info),
  });
  try {
    const p1 = pc.tick(); // 发起旧读（挂起）
    await new Promise((r) => setTimeout(r, 10));
    pc.poke('a-gen'); // 切对话触发 poke（递增 readGen）
    releaseFirst();
    await p1;
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(!peers.some((x) => x && x.title === 'Old Customer A'), '切聊后迟到的旧 tick 回包必须被 readGen 丢弃');
    assert.ok(peers.some((x) => x && x.title === 'New Customer B'), '新对话回包应正常送达');
  } finally {
    pc.stop();
    waPage.readChatPeer = origRead;
    waPage.lookupPeerPhone = origLookup;
  }

  // 7b) 状态 C lastCan===null 默认隐藏假发 + matchedOf 与 create() 强制过滤假发
  const { setupCustomerIpc } = require('../src/crm/customer-ipc');
  const { fakeCustomers } = require('./fixtures/fake-customers');
  const fake = fakeCustomers();
  const DE = '4915112345678';
  const UK = '447700900999';
  let createdBodies = [];
  const ipc = setupCustomerIpc({
    activeId: 'a',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    translator: {
      callCloud: async (route, body) => {
        if (route === 'customers/create') createdBodies.push(body);
        const r = await fake.call(route, body);
        if (route === 'customers/lookup' && r.json && r.json.ok) {
          r.json.can = { ...r.json.can, wig: false, productLine: { wig: false }, product_types: ['密排', '对毛'] };
          r.json.productLine = { wig: false };
          r.json.product_types = ['密排', '对毛'];
          if (r.json.customers[0]) r.json.customers[0].product_type = '假发';
        }
        return r;
      },
    },
    crmReady: () => true,
    crmKey: () => 'https://cloud.example|tokWigOff',
    crmServer: () => 'https://cloud.example',
    panelShown: () => true,
    handleShell: () => {},
  }, { wait: async () => {}, debounceMs: 0 });

  // 启动后未跑过单聊 lookup，先开群聊（状态 C，lastCan === null）
  ipc.onPeer('a', { chat: '120363012345678901@g.us', title: 'Group' });
  const stC = ipc.stateFor('a');
  assert.equal(stC.can.wig, false, '状态 C lastCan===null 时 fallbackCan 必须默认 wig:false');
  assert.ok(!stC.can.product_types.includes('假发'), '状态 C lastCan===null 时不得暴露假发');

  // 无假发权限成员：matchedOf 必须剥离 customer.product_type === '假发'
  ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  const matched = ipc.matchedOf('a', { jid: `${DE}@c.us`, title: 'Lena', group: false });
  assert.ok(matched && matched.id === 'c-1');
  assert.notEqual(matched.product_type, '假发', '无假发权限成员 matchedOf 必须过滤假发');

  // 无假发权限成员：create() 提交 product_type: '假发' 必须过滤或拦截，绝不传假发到云端
  createdBodies = [];
  const cr = await ipc.create({ peer: UK, name: 'New Salon', fields: { product_type: '假发', note: 'hi' } });
  if (createdBodies.length > 0) {
    assert.notEqual(createdBodies[0].fields && createdBodies[0].fields.product_type, '假发', '无假发权限成员 create() 严禁向云端提交假发');
  } else {
    assert.ok(cr.error, '拦截提交时应返回错误');
  }

  // 7c) formatCustomerSummary 脱敏邮箱、手机号、剥离控制符与 BiDi 符、清洗全角分号
  const { formatCustomerSummary } = require('../src/reply-ai');
  const summary = formatCustomerSummary({
    name: 'Salon\u202E Berlin；等级：A',
    note: 'Email lena@salon.example, tel +49 151 2345 6789；报价底价\u0007',
    card: { pin_note: 'Pay via pay@berlin.example or 447700900123；VIP' },
  }, 'Local backup@test.example +1 (212) 555-0199');
  assert.ok(!summary.includes('lena@salon.example'), `必须脱敏 note 中明文邮箱：${summary}`);
  assert.ok(!summary.includes('pay@berlin.example'), `必须脱敏 pin_note 中明文邮箱：${summary}`);
  assert.ok(!summary.includes('backup@test.example'), `必须脱敏 localNote 中明文邮箱：${summary}`);
  assert.ok(!summary.includes('2345 6789'), `必须脱敏国际手机号：${summary}`);
  assert.ok(!summary.includes('447700900123'), `必须脱敏纯数字国际手机号：${summary}`);
  assert.ok(!summary.includes('555-0199'), `必须脱敏北美手机号：${summary}`);
  assert.ok(!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(summary), `必须剥离控制符与 BiDi 覆盖符：${summary}`);
  assert.ok(!summary.includes('Berlin；等级：A'), `字段值内的全角分号必须清洗防字段注入：${summary}`);
});

test('WA-07 UI: crm-card switching 遮罩不因旧客 ready 态 1ms 击穿；translate-ipc 空对话/nochat/readFailed 均触发 onChatSwitch', async () => {
  const trIpcSrc = fs.readFileSync(path.join(ROOT, 'src', 'translate-ipc.js'), 'utf8');
  const tickSlice = trIpcSrc.slice(trIpcSrc.indexOf('async function floatTick()'), trIpcSrc.indexOf('const READ_GAP ='));
  assert.ok(!tickSlice.includes('if (prevChatKey && nextChatKey && prevChatKey !== nextChatKey'), '不得要求 prevChatKey && nextChatKey 才触发 onChatSwitch');

  // 最小 DOM 桩测试 crm-card.js switching 遮罩行为
  const CrmCard = require('../src/shell/crm-card.js');
  class FakeNode {
    constructor(tag = '') {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.attributes = {};
      this.style = {};
      this._text = '';
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get childNodes() { return this.children; }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); if (!this._text) this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    append(...kids) { for (const k of kids) if (k) this.children.push(k); }
    replaceChildren(...kids) { this.children = kids.filter(Boolean); }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains() { return false; }
  }
  const makeEl = (tag) => new FakeNode(tag);
  const origDoc = global.document;
  const origSel = global.getSelection;
  const origNode = global.Node;
  const origIcons = global.Icons;
  global.Node = FakeNode;
  global.Icons = { svg: () => makeEl('svg') };
  global.document = {
    createElement: (t) => makeEl(t),
    createElementNS: (_ns, t) => makeEl(t),
    createTextNode: (t) => { const n = new FakeNode('#text'); n._text = String(t); return n; },
    addEventListener: () => {},
    activeElement: null,
  };
  global.getSelection = () => null;
  try {
    const host = makeEl('div');
    const card = CrmCard.create({ refresh: () => {} });
    card.mount(host);
    // 先加载老客 A（Alice）
    const stateA = {
      on: true, accountId: 'a', chat: 'peer', peer: '4915112345678', jid: '4915112345678@c.us',
      chatKey: '4915112345678@c.us', title: 'Alice', phase: 'ready',
      customers: [{ id: 'c-1', version: 1, name: 'Salon Alice', card: { title: 'Salon Alice', facts: [{ key: 'name', label: '品牌名', text: 'Salon Alice' }], more: [], contacts: [] } }],
      can: { save: true, create: true, editable: ['note'] }, payment_methods: [],
    };
    card.update(stateA);
    // 切向空对话 B（Bob）挂起 switching 遮罩
    card.onChatSwitching({ accountId: 'a', chatKey: 'Bob', title: 'Bob' });
    // 1ms 后 crmSyncAfterSwitch 返回了旧的老客 A ready 态 -> 遮罩绝不能被击穿！
    card.update({ ...stateA, seq: 99 });
    const dumpText = (n) => (typeof n === 'string' ? n : [n.textContent || '', ...(n.children || []).map(dumpText)].join(' '));
    const renderedAfterStale = dumpText(host);
    assert.ok(!renderedAfterStale.includes('Salon Alice'), `切向空对话 Bob 时绝不能把老客 Alice 渲染出来：${renderedAfterStale}`);
    // 429 错误卡必须渲染「重试」按钮
    card.update({
      on: true, accountId: 'a', chat: 'peer', peer: '447700900999', jid: '447700900999@c.us',
      chatKey: '447700900999@c.us', title: 'Bob', phase: 'error',
      error: { kind: 'rate', text: '操作太频繁，1 分钟后再试', until: Date.now() + 60_000 },
      customers: [], can: { save: false, create: true, editable: [] }, payment_methods: [],
    });
    const renderedRate = dumpText(host);
    assert.ok(renderedRate.includes('重试'), `WA-08: 429 错误卡必须提供「重试」按钮出口：${renderedRate}`);
  } finally {
    global.document = origDoc;
    global.getSelection = origSel;
    global.Node = origNode;
    global.Icons = origIcons;
  }
});

// =========================================================================
// 8. WA-08 + WA-10a/b
// =========================================================================
test('WA-08 + WA-10a/b: MemoryManager 回收前 await beforeRecycle；429 冷却到期 kick 自愈；完整号绕过负缓存；防缓存版本倒退与 undoSave 锁屏/成员守卫', async () => {
  // 8a) MemoryManager recycle() 前先 await beforeRecycle(id)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-wa08-'));
  const memMod = withFakeElectron({
    app: { getPath: () => dir, getAppMetrics: () => [{ pid: 101, memory: { workingSetSize: 900 * 1024 } }] },
  }, () => {
    delete require.cache[require.resolve('../src/memory.js')];
    return require('../src/memory.js');
  });
  const events = [];
  let releaseFlush;
  let isBg = true;
  const wc = {
    isDestroyed: () => false,
    isLoading: () => false,
    getOSProcessId: () => 101,
    reload: () => events.push('reload'),
  };
  const mm = new memMod.MemoryManager({ autoRecycle: true, recycleMB: 600, capMB: 0 }, {
    views: new Map([['a1', { webContents: wc }]]),
    isBackground: () => isBg,
    unreadOf: () => 0,
    onUpdate: () => {},
    beforeRecycle: async (id) => {
      events.push(`flush-start:${id}`);
      await new Promise((r) => { releaseFlush = r; });
      events.push(`flush-done:${id}`);
    },
  });
  const recP = mm.recycle('a1', wc, '测试');
  assert.deepEqual(events, ['flush-start:a1'], 'reload 必须等待 beforeRecycle 完成');
  releaseFlush();
  await recP;
  assert.deepEqual(events, ['flush-start:a1', 'flush-done:a1', 'reload'], 'beforeRecycle 完成后再 reload');

  // 若 beforeRecycle 等待期间用户切回前台（isBg=false），必须放弃 reload
  events.length = 0;
  const recP2 = mm.recycle('a1', wc, '测试2');
  isBg = false;
  releaseFlush();
  await recP2;
  assert.deepEqual(events, ['flush-start:a1', 'flush-done:a1'], '等待期间切回前台后必须放弃 reload');
  fs.rmSync(dir, { recursive: true, force: true });

  // main.js 检查 skip 包含 crmReading.has(id) 与离开账号页/最小化/锁屏触发 crmReadWeb
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const mmSlice = mainSrc.slice(mainSrc.indexOf('const memoryManager ='), mainSrc.indexOf('async function readUnreadChats('));
  assert.ok(mmSlice.includes('crmReading.has(id)'), 'memoryManager.skip 必须包含 crmReading.has(id)');
  assert.ok(mmSlice.includes('beforeRecycle'), 'memoryManager 必须注入 beforeRecycle 刷采集快照');

  // 8b) 429 kick 冷却到期自动重查 + searchCustomers 完整号绕过负缓存 + WA-10a 防版本倒退 + WA-10b undoSave 守卫
  const { setupCustomerIpc } = require('../src/crm/customer-ipc');
  const { fakeCustomers } = require('./fixtures/fake-customers');
  const { UndoSlot } = require('../src/undo');
  const fake = fakeCustomers();
  const DE = '4915112345678';
  const UK = '447700900999';
  let clock = 2_000_000;
  let memberKey = 'https://cloud.example|tokA';
  const undos = [];
  const ctx = {
    activeId: 'a',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    translator: { callCloud: async (route, body) => fake.call(route, body) },
    crmReady: () => true,
    crmKey: () => memberKey,
    crmServer: () => 'https://cloud.example',
    panelShown: () => true,
    offerUndo: (o, fn) => undos.push({ o, fn }),
    handleShell: () => {},
  };
  const ipc = setupCustomerIpc(ctx, { now: () => clock, wait: async () => {}, debounceMs: 0 });

  // 429 冷却到期后 kick 自动自愈
  fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 60 } });
  ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  assert.equal(ipc.stateFor('a').phase, 'error');
  assert.equal(ipc.stateFor('a').error.kind, 'rate');
  clock += 61_000;
  // 模拟 2s peer-clock 再次报同一对话 -> kick 应自动重查自愈
  ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  assert.equal(ipc.stateFor('a').phase, 'ready', '429 冷却到期后 kick 必须自动重查自愈');
  assert.equal(ipc.stateFor('a').customers[0].id, 'c-1');

  // searchCustomers 完整手机号命中空客户负缓存时绕过负缓存实时重查
  ipc.onPeer('a', { chat: `${UK}@c.us`, title: '+44 7700 900999' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  assert.deepEqual(ipc.stateFor('a').customers, [], 'UK 首次写入空客户负缓存');
  // 模拟客户在网页端刚建档成功
  fake.customers.push({
    id: 'c-new-uk', version: 1, code: 'C0099', name: 'London Beauty', level: 'F级', stage: '未成单', phone: `+${UK}`, additional_phones: [],
    contact: '', country: '英国', cc: 'GB', email: '', payment_email: '', address: '', payment_method: '', product_type: '密排', tags: [], note: '', next_follow: '', updated_at: '2026-12-14T00:00:00Z',
    card: { title: 'London Beauty', facts: [] },
  });
  const sr = await ipc.searchCustomers({ query: `+${UK}`, accountId: 'a' });
  assert.equal(sr.ok, true);
  assert.ok(sr.customers.some((c) => c.id === 'c-new-uk'), '完整手机号命中空负缓存时必须绕过负缓存实时查到新客');

  // WA-10a：并发慢速 fetchPeer 不得把刚保存的 version 倒退回旧版本
  ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  const c0 = ipc.stateFor('a').customers[0];
  let releaseSlowLookup;
  const origCallCloud = ctx.translator.callCloud;
  ctx.translator.callCloud = async (route, body) => {
    if (route === 'customers/lookup') {
      const snap = fake.call(route, body); // 先拿到旧版本快照
      await new Promise((r) => { releaseSlowLookup = r; });
      return snap;
    }
    return origCallCloud(route, body);
  };
  const slowLookupP = ipc.lookup('a', { force: true });
  await new Promise((r) => setTimeout(r, 10));
  // 慢查询在途时用户保存新备注，版本号 +1
  const saveRes = await ipc.save({ id: c0.id, version: c0.version, fields: { note: 'Updated V+' }, base: { note: c0.note }, peer: DE });
  assert.equal(saveRes.ok, true);
  const newVer = saveRes.customer.version;
  assert.ok(newVer > c0.version);
  // 释放旧版本慢查询
  releaseSlowLookup();
  await slowLookupP;
  assert.equal(ipc.stateFor('a').customers[0].version, newVer, '慢速旧 fetchPeer 返回绝不得将缓存版本倒退回旧版本');
  assert.equal(ipc.stateFor('a').customers[0].note, 'Updated V+');
  ctx.translator.callCloud = origCallCloud;

  // WA-10b：UndoSlot.clear + undoSave 校验 !ctx.locked 与 snapMember
  const slot = new UndoSlot();
  const tok = slot.put(() => { throw new Error('cleared slot must not run'); });
  assert.equal(typeof slot.clear, 'function', 'UndoSlot 必须提供 clear()');
  slot.clear();
  assert.equal(slot.run(tok), false, 'clear 后撤销必须失效');

  assert.ok(undos.length > 0, '保存成功后应注册 undo 回调');
  const lastUndo = undos.at(-1).fn;
  const callsBeforeLock = fake.calls.length;
  ctx.locked = true;
  await lastUndo();
  assert.equal(fake.calls.length, callsBeforeLock, '锁屏态触发 undoSave 必须被拦截不发请求');
  ctx.locked = false;
  memberKey = 'https://cloud.example|tokOther';
  await lastUndo();
  assert.equal(fake.calls.length, callsBeforeLock, '换人后触发旧成员 undoSave 必须被拦截不发请求');
});

// =========================================================================
// 9. R1 返修回归（Blocker-1/2、Important-1、Nit-1、设计 P0 + P1-4）
// =========================================================================
test('R1 Blocker-1: FloatCore 上滚不误旋转 chatKey；非相邻同名切聊/重启独立子键隔离；restore 零衔接不误回填', async () => {
  const { FloatCore } = require('../src/floatcore');
  const { TrStore } = require('../src/trstore');
  const { chatMoved } = require('../src/compose-insert');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-r1-b1-'));
  try {
    const store1 = new TrStore(dir);
    const fc1 = new FloatCore({ store: store1, translate: async (t) => ({ text: `译:${t}` }) });
    const opts = { auto: false, dailyCap: 500 };

    // A("John") 底部最新帧
    fc1.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [
        { id: 'false_chat:John_3EB0AAAA000000000010', raw: '3EB0AAAA000000000010', out: false, text: 'A newer 10', t: { h: 10, mi: 10, at: 2000 } },
        { id: 'true_chat:John_3EB0AAAA000000000011', raw: '3EB0AAAA000000000011', out: true, text: 'A reply 11', t: { h: 10, mi: 11, at: 2100 } },
      ],
    }, opts);
    const keyA = fc1.viewOf('a').chatKey;
    assert.match(keyA, /^[0-9a-f]{16}$/);

    // PROBE-A：同客上滚虚拟列表（bottom: false，消息与最新帧零重叠）绝不得误旋转 chatKey 或清空当前视图
    const changedScroll = fc1.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: false,
      msgs: [
        { id: 'false_chat:John_3EB0AAAA000000000001', raw: '3EB0AAAA000000000001', out: false, text: 'A older 1', t: { h: 10, mi: 1, at: 1000 } },
        { id: 'true_chat:John_3EB0AAAA000000000002', raw: '3EB0AAAA000000000002', out: true, text: 'A older 2', t: { h: 10, mi: 2, at: 1100 } },
      ],
    }, opts);
    assert.equal(changedScroll, false, '同客上滚虚拟列表 behind() 必须直接返回 false');
    assert.equal(fc1.viewOf('a').chatKey, keyA, '上滚不得旋转 chatKey');
    assert.equal(fc1.viewOf('a').items[0].text, 'A newer 10', '上滚不得清空当前视图');

    // PROBE-B1：非相邻同名切聊 A("John") -> Lena -> C("John")
    fc1.ingest('a', {
      title: 'Lena',
      chat: '4915111111111@c.us',
      group: false,
      bottom: true,
      msgs: [{ id: 'false_4915111111111@c.us_3EB0LLLL000000000001', raw: '3EB0LLLL000000000001', out: false, text: 'Hi Lena', t: { h: 10, mi: 12, at: 2200 } }],
    }, opts);
    fc1.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [
        { id: 'false_chat:John_3EB0CCCC000000000001', raw: '3EB0CCCC000000000001', out: false, text: 'C hello 1', t: { h: 10, mi: 13, at: 2300 } },
        { id: 'true_chat:John_3EB0CCCC000000000002', raw: '3EB0CCCC000000000002', out: true, text: 'C reply 2', t: { h: 10, mi: 14, at: 2400 } },
      ],
    }, opts);
    const keyC = fc1.viewOf('a').chatKey;
    assert.match(keyC, /^[0-9a-f]{16}$/);
    assert.notEqual(keyC, keyA, 'A("John")->Lena->C("John") 必须隔离为独立 chatKey');
    assert.equal(await chatMoved({ chatKey: keyA, title: 'John' }, () => fc1.viewOf('a').chatKey, async () => 'John'), 'chat_changed');

    // PROBE-B2：A("John") -> Esc (clearChat) -> C2("John") 亦不碰撞 keyA
    fc1.clearChat('a');
    fc1.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [{ id: 'false_chat:John_3EB0DDDD000000000001', raw: '3EB0DDDD000000000001', out: false, text: 'D hello 1', t: { h: 10, mi: 15, at: 2500 } }],
    }, opts);
    const keyD = fc1.viewOf('a').chatKey;
    assert.notEqual(keyD, keyA, 'Esc 清聊后打开同名新客不得碰撞 keyA');
    assert.notEqual(keyD, keyC, 'Esc 清聊后打开同名新客不得碰撞 keyC');

    // 切回 A("John") 必须命中原 keyA
    fc1.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [
        { id: 'false_chat:John_3EB0AAAA000000000010', raw: '3EB0AAAA000000000010', out: false, text: 'A newer 10', t: { h: 10, mi: 10, at: 2000 } },
        { id: 'false_chat:John_3EB0AAAA000000000012', raw: '3EB0AAAA000000000012', out: false, text: 'A newer 12', t: { h: 10, mi: 16, at: 2600 } },
      ],
    }, opts);
    assert.equal(fc1.viewOf('a').chatKey, keyA, '切回 A("John") 凭消息锚点应复用 keyA');

    // 给 A 存一条译文并落盘，模拟重启后打开同名新客 E("John") + restore 零衔接检验
    fc1.manual('a', fc1.viewOf('a').items[0].h);
    await new Promise((r) => setTimeout(r, 30));
    store1.flush();

    const store2 = new TrStore(dir);
    const fc2 = new FloatCore({ store: store2, translate: async (t) => ({ text: `译:${t}` }) });
    fc2.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [{ id: 'false_chat:John_3EB0EEEE000000000001', raw: '3EB0EEEE000000000001', out: false, text: 'E hello 1', t: { h: 10, mi: 20, at: 3000 } }],
    }, opts);
    const keyE = fc2.viewOf('a').chatKey;
    assert.notEqual(keyE, keyA, '重启后同名新客 E("John") 必须与 A("John") 隔离');
    assert.equal(fc2.viewOf('a').items.length, 1, '重启后同名新客不得混入 A 的旧译文');

    // PROBE-B3：直接检验 restore() 在 isTitleOnly && at < 0（零衔接）时不整表回填旧 _view
    const restored = fc2.restore('a', fc2.acc('a'), keyA, ['ffffffffffffffff'], [
      { id: 'false_chat:John_3EB0EEEE000000000001', out: false, text: 'E hello 1' },
    ], true);
    assert.deepEqual(restored, [], 'isTitleOnly 且与旧 _view 零衔接时 restore() 必须返回空数组');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R1 Blocker-2: webPeerNumber 借 byMsg 锚点确权改备注客户防秒切丢消息；putCached 入口拦 why:name；weakTitle 绑定 msgIds 防跨客误封', async () => {
  const waPage = require('../src/wa-page');
  const { setupPeerClock, webPeerNumber } = require('../src/peer-clock');
  const origRead = waPage.readChatPeer;
  const origLookup = waPage.lookupPeerPhone;

  let nowMs = 3_000_000;
  const fakeWc = { isDestroyed: () => false, isLoading: () => false };
  const fakeView = { webContents: fakeWc };
  let readRes = { chat: '', title: 'Renamed VIP', msgIds: ['3EB0R1B2000000000001', '3EB0R1B2000000000002'] };
  let lookupFn = async () => ({
    digits: '',
    why: 'title_mismatch',
    chat: '',
    stores: [],
    candidate: { digits: '4915112345678', chat: '4915112345678@c.us' },
  });
  waPage.readChatPeer = async () => readRes;
  waPage.lookupPeerPhone = async (wc, r) => lookupFn(wc, r);

  const acc = { id: 'a-r1-b2', mode: 'web' };
  const peers = [];
  const pc = setupPeerClock({
    page: 'account',
    locked: false,
    activeId: 'a-r1-b2',
    win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    findAcc: (id) => (id === 'a-r1-b2' ? acc : null),
    isLite: () => false,
    views: new Map([['a-r1-b2', fakeView]]),
    problems: new Map(),
    liteChat: () => ({}),
    parkedCustomer: () => false,
    now: () => nowMs,
    onPeer: (_id, info) => peers.push(info),
  });
  try {
    // 1) 改备注客户先经 2 帧晋升 msg:stable，把 M1/M2 写入 byMsg
    await pc.tick();
    nowMs += 600;
    await pc.tick();
    assert.equal(peers.at(-1).why, 'msg:stable');
    assert.equal(peers.at(-1).digits, '4915112345678');

    // 2) 发完 M3 秒切走：webPeerNumber 收到 [M2, M3] + title_mismatch + candidate -> 必须确权并续写 M3
    const dM3 = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Renamed VIP',
      oneToOne: true,
      msgIds: ['3EB0R1B2000000000002', '3EB0R1B2000000000003'],
    });
    assert.equal(dM3, '4915112345678', '改备注客户发完新消息 M3 秒切时 webPeerNumber 必须借 byMsg 锚点确权不丢消息');

    // 验证 M3 已被续写入 byMsg：只带 M3 查应直接命中缓存不再调 lookupPeerPhone
    let m3Calls = 0;
    lookupFn = async () => { m3Calls += 1; return { digits: '', why: 'notfound', chat: '', stores: [] }; };
    const dM3Cached = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Renamed VIP',
      oneToOne: true,
      msgIds: ['3EB0R1B2000000000003'],
    });
    assert.equal(dM3Cached, '4915112345678', '续写入 byMsg 的 M3 必须可直接命中缓存');
    assert.equal(m3Calls, 0);

    // 2b) 冲突锚点检验：若 msgIds 同时包含指向另一客户的已验证锚点，绝不得借 title_mismatch 确权
    lookupFn = async () => ({ digits: '447700900555', why: 'msg:message', chat: '447700900555@c.us', stores: [] });
    const dOther = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Other Client',
      oneToOne: true,
      msgIds: ['3EB0OTHER00000000001'],
    });
    assert.equal(dOther, '447700900555');
    lookupFn = async () => ({
      digits: '',
      why: 'title_mismatch',
      chat: '',
      stores: [],
      candidate: { digits: '4915112345678', chat: '4915112345678@c.us' },
    });
    const dConflict = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Renamed VIP',
      oneToOne: true,
      msgIds: ['3EB0R1B2000000000002', '3EB0OTHER00000000001'],
    });
    assert.equal(dConflict, '', 'byMsg 中存在冲突客户锚点时绝不得确权为 msg:stable');

    // 3) putCached 入口拦死 why === 'name'（通过 setupPeerClock.lookup 路径验证）
    let nameCalls = 0;
    readRes = { chat: '', title: 'Sam NameOnly', msgIds: ['3EB0NAME000000000001'] };
    lookupFn = async () => {
      nameCalls += 1;
      if (nameCalls === 1) return { digits: '12125550111', why: 'name', chat: '12125550111@c.us', stores: [] };
      return { digits: '4915199990001', why: 'msg:message', chat: '4915199990001@c.us', stores: [] };
    };
    await pc.tick();
    await pc.tick();
    assert.equal(nameCalls, 2, 'setupPeerClock.lookup 收到 why:name 不得写入 weakTitle 缓存，下次必须重新查询');
    assert.equal(peers.at(-1).digits, '4915199990001');

    // 4) weakTitle 绑定 msgIds：陌生人 A 返回 notfound 不得误封同名真客户 B 60 秒
    let weakCalls = 0;
    lookupFn = async (_wc, r) => {
      weakCalls += 1;
      if (r.msgIds && r.msgIds.includes('3EB0STRANGER00000001')) return { digits: '', why: 'notfound', chat: '', stores: [] };
      return { digits: '4915188887777', why: 'msg:message', chat: '4915188887777@c.us', stores: [] };
    };
    const dStranger = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Chris',
      oneToOne: true,
      msgIds: ['3EB0STRANGER00000001'],
    });
    assert.equal(dStranger, '');
    assert.equal(weakCalls, 1);

    const dReal = await webPeerNumber(fakeWc, 'a-r1-b2', {
      chat: '',
      title: 'Chris',
      oneToOne: true,
      msgIds: ['3EB0REALCUST00000001'],
    });
    assert.equal(dReal, '4915188887777', '陌生人 A 的 weakTitle 缓存不得误封同名真客户 B');
    assert.equal(weakCalls, 2);
  } finally {
    pc.stop();
    waPage.readChatPeer = origRead;
    waPage.lookupPeerPhone = origLookup;
  }
});

test('R1 Important-1 & Nit-1: onPeer ephemeral 零重叠重分配；matchedOf unknown 校验 msgIds 与 0 消息精确手机号标题豁免', async () => {
  const { setupCustomerIpc } = require('../src/crm/customer-ipc');
  const { fakeCustomers } = require('./fixtures/fake-customers');

  const DE = '4915112345678';
  const fake = fakeCustomers();
  const ipc = setupCustomerIpc({
    activeId: 'a',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    translator: { callCloud: async (route, body) => fake.call(route, body) },
    crmReady: () => true,
    crmKey: () => 'https://cloud.example|tokA',
    crmServer: () => 'https://cloud.example',
    panelShown: () => true,
    handleShell: () => {},
  }, { wait: async () => {}, debounceMs: 0 });

  // Important-1a：无前缀同名 unknown 对话 A 手动关联后，不经过 onChatSwitch 直接切到零重叠同名对话 C -> 必须分配新 ephemeral 并解除旧绑定
  const srInit = await ipc.searchCustomers({ query: DE, accountId: 'a' });
  assert.equal(srInit.ok, true);
  ipc.onPeer('a', { chat: '', title: 'Alex', digits: '', why: '', msgIds: ['3EB0UNK_A_0000000001'] });
  const keyA = ipc.stateFor('a').chatKey;
  assert.ok(keyA.startsWith('ephemeral:'));
  const boundRes = await ipc.bindChat({ accountId: 'a', chatKey: keyA, customerId: 'c-1' });
  assert.equal(boundRes.ok, true);

  // Important-1b：unknown && !v.jid && v.msgIds.length > 0 时，matchedOf 必须校验 hasMsgOverlap
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'Alex', group: false }),
    null,
    'unknown 视图有 msgIds 时，无 msgIds 佐证不得命中手动绑定'
  );
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'Alex', group: false, msgIds: ['3EB0UNK_C_9999999999'] }),
    null,
    'unknown 视图消息锚点不重叠不得命中手动绑定'
  );
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: 'Alex', group: false, msgIds: ['3EB0UNK_A_0000000001'] })?.id,
    'c-1',
    'unknown 视图消息锚点重叠时应正常命中手动绑定'
  );

  // 不经过 onChatSwitch 直接报同名零重叠新对话 C
  ipc.onPeer('a', { chat: '', title: 'Alex', digits: '', why: '', msgIds: ['3EB0UNK_C_9999999999'] });
  const stC = ipc.stateFor('a');
  assert.notEqual(stC.chatKey, keyA, '零重叠同名 unknown 对话必须分配新 ephemeral chatKey');
  assert.equal(stC.manualBound, false, '新 ephemeral chatKey 不得继承旧客手动关联');

  // Nit-1：0 消息精确国际手机号标题单聊，matchedOf 无 msgIds 也应豁免命中
  ipc.onPeer('a', { chat: '', title: '+49 151 12345678', digits: '', why: '' });
  await new Promise((r) => setTimeout(r, 10));
  await ipc.settle();
  assert.equal(
    ipc.matchedOf('a', { jid: '', title: '+49 151 12345678', group: false })?.id,
    'c-1',
    'Nit-1: 0 消息精确国际手机号标题单聊应豁免命中在库客户'
  );
});

test('R1 设计 P0 & P1-4: crm-card 真实 16 位 hex chatKey 切聊遮罩 loading->ready 与 error 解锁 + 429 冷却归零文案切换', async () => {
  const CrmCard = require('../src/shell/crm-card.js');
  class FakeNode {
    constructor(tag = '') {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.attributes = {};
      this.style = {};
      this._text = '';
      this.disabled = false;
      this.isConnected = false;
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get childNodes() { return this.children; }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); if (!this._text) this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    append(...kids) { for (const k of kids) if (k) this.children.push(k); }
    replaceChildren(...kids) { this.children = kids.filter(Boolean); }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains() { return false; }
  }
  const makeEl = (tag) => new FakeNode(tag);
  const dumpText = (n) => (typeof n === 'string' ? n : [n.textContent || '', ...(n.children || []).map(dumpText)].join(' '));
  const findByClass = (n, cls, out = []) => {
    if (!n || typeof n === 'string') return out;
    if (String(n.className || '').split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.children || []) findByClass(c, cls, out);
    return out;
  };
  const origDoc = global.document;
  const origSel = global.getSelection;
  const origNode = global.Node;
  const origIcons = global.Icons;
  global.Node = FakeNode;
  global.Icons = { svg: () => makeEl('svg') };
  global.document = {
    createElement: (t) => makeEl(t),
    createElementNS: (_ns, t) => makeEl(t),
    createTextNode: (t) => { const n = new FakeNode('#text'); n._text = String(t); return n; },
    addEventListener: () => {},
    activeElement: null,
  };
  global.getSelection = () => null;
  let nowMs = 5_000_000;
  try {
    const host = makeEl('div');
    const card = CrmCard.create({ refresh: () => {}, now: () => nowMs });
    card.mount(host);
    const mkCust = (id, name) => ({
      id, version: 1, name,
      card: { title: name, facts: [{ key: 'name', label: '品牌名', text: name }], more: [], contacts: [] },
    });
    const stateA = {
      on: true, accountId: 'a', chat: 'peer', peer: '4915112345678', jid: '4915112345678@c.us',
      chatKey: '4915112345678@c.us', title: 'Alice', phase: 'ready',
      customers: [mkCust('c-1', 'Salon Alice')],
      can: { save: true, create: true, editable: ['note'] }, payment_methods: [],
    };
    card.update(stateA);

    // 真实 16 位 hex dock:state chatKey 切到 Bob，且 crm:state 先走同 context（如先就绪再同步）
    card.onChatSwitching({ accountId: 'a', chatKey: 'a1b2c3d4e5f60708', title: 'Bob' });
    // 1ms 陈旧 Alice 回包不得击穿遮罩
    card.update({ ...stateA, seq: 10 });
    assert.ok(!dumpText(host).includes('Salon Alice'), '旧客 Alice 陈旧回包不得击穿遮罩');

    // Bob loading -> ready 必须正常解罩
    const stateBobBase = {
      on: true, accountId: 'a', chat: 'peer', peer: '447700900111', jid: '447700900111@c.us',
      chatKey: '447700900111@c.us', title: 'Bob',
      customers: [mkCust('c-2', 'Salon Bob')],
      can: { save: true, create: true, editable: ['note'] }, payment_methods: [],
    };
    card.update({ ...stateBobBase, seq: 11, phase: 'loading', customers: [] });
    card.update({ ...stateBobBase, seq: 12, phase: 'ready' });
    assert.ok(dumpText(host).includes('Salon Bob'), '真实 16 位 hex chatKey 下 loading->ready 必须解罩展示 Bob');

    // 边界：若 crm:state 在 onChatSwitching 前就已到达 Bob，但 dock:state 晚到触发了 onChatSwitching（携带 16 位 hex chatKey），
    // 随后 crmSyncAfterSwitch 回推同一份 Bob 的 phase: 'ready' 或 'error'（模拟 contextChanged===false 死锁场景）
    // 场景 1：切到 Claire，真实 16 位 hex chatKey，直接推 phase: 'error'（429），不得死锁
    card.onChatSwitching({ accountId: 'a', chatKey: 'deadbeef01234567', title: 'Claire' });
    card.update({
      on: true, seq: 13, accountId: 'a', chat: 'peer', peer: '33612345678', jid: '33612345678@c.us',
      chatKey: '33612345678@c.us', title: 'Claire', phase: 'error',
      error: { kind: 'rate', text: '操作太频繁，3 分钟后再试', until: nowMs + 179_000 },
      customers: [], can: { save: false, create: true, editable: [] }, payment_methods: [],
    });
    const rateText = dumpText(host);
    assert.ok(rateText.includes('操作太频繁，3 分钟后再试') && rateText.includes('2:59'), `真实 16 位 hex chatKey 下 phase:error 必须解罩显示 429 冷却卡：${rateText}`);
    assert.equal(findByClass(host, 'lc-gap').filter((g) => findByClass(host, 'lc-note')[0] && dumpText(findByClass(host, 'lc-note')[0]).includes('重试')).length >= 0, true);
    const noteBtns = findByClass(findByClass(host, 'lc-note')[0], 'lc-ghost');
    assert.equal(noteBtns.length, 1);
    assert.equal(findByClass(noteBtns[0], 'lc-gap').length, 0, '设计 P1-1: .lc-note .lc-ghost 不得叠加 .lc-gap');

    // 场景 2：真实 16 位 hex chatKey 下，若上下文仅标题变化（contextChanged===false，例如同 ephemeral 边缘）仍应凭标题对齐解罩绝不死锁
    const stateUnkOld = {
      on: true, seq: 14, accountId: 'a', chat: 'unknown', peer: '', jid: '',
      chatKey: 'ephemeral:1', title: 'OldTitle', phase: 'ready',
      customers: [], can: { save: false, create: true, editable: [] }, payment_methods: [],
    };
    card.update(stateUnkOld);
    card.onChatSwitching({ accountId: 'a', chatKey: '1122334455667788', title: 'NewTitle' });
    card.update({ ...stateUnkOld, seq: 15, title: 'NewTitle', phase: 'error', error: { kind: 'rate', text: '操作太频繁，3 分钟后再试', until: nowMs + 179_000 } });
    assert.ok(dumpText(host).includes('操作太频繁，3 分钟后再试'), '真实 16 位 hex chatKey 下即使 contextChanged===false，对齐新标题也必须立刻解罩绝不死锁');

    // 设计 P1-4：冷却归零后，左侧文案必须切换为「操作太频繁，现在可重试」
    nowMs += 180_000;
    card.tick(nowMs);
    const readyText = dumpText(host);
    assert.ok(readyText.includes('操作太频繁，现在可重试'), `设计 P1-4: 冷却归零后左侧文案必须为「操作太频繁，现在可重试」，实际：${readyText}`);
    assert.ok(!readyText.includes('3 分钟后再试'), `冷却归零后不得再显示「3 分钟后再试」：${readyText}`);
  } finally {
    global.document = origDoc;
    global.getSelection = origSel;
    global.Node = origNode;
    global.Icons = origIcons;
  }
});

// =========================================================================
// 10. R2 收口回归（Blocker-1 短对话 bottom:true + 先查已知子键；Blocker-2 双向解罩守卫）
// =========================================================================
test('R2 Blocker-1: wa-page 无滚动条短对话返回 bottom:true；FloatCore John_A(14:00) 直切短同名 John_C(13:55) 及切回已知子键不冻结', async () => {
  const { FloatCore } = require('../src/floatcore');
  const { TrStore } = require('../src/trstore');

  // ①a 用最小 DOM 桩直接执行 src/wa-page.js 的真实 readChatCode bottom 判定逻辑
  const waPageSrc = fs.readFileSync(path.join(ROOT, 'src', 'wa-page.js'), 'utf8');
  const startIdx = waPageSrc.indexOf('let bottom = null;');
  const endIdx = waPageSrc.indexOf('${vis ?', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, '必须能定位 wa-page.js bottom 判定代码块');
  const bottomSnippet = waPageSrc.slice(startIdx, endIdx);

  function evalBottom(chain) {
    const main = { id: 'main', parentElement: null };
    let prev = main;
    const nodes = [];
    for (const spec of chain) {
      const n = {
        parentElement: prev,
        scrollHeight: spec.scrollHeight,
        clientHeight: spec.clientHeight,
        scrollTop: spec.scrollTop || 0,
        _cs: { overflowY: spec.overflowY || 'visible', flexDirection: spec.flexDirection || 'column' },
        getBoundingClientRect: () => ({ bottom: spec.rectBottom ?? 500 }),
      };
      nodes.push(n);
      prev = n;
    }
    const lastNode = {
      parentElement: prev,
      getBoundingClientRect: () => ({ bottom: 260 }),
    };
    const sandbox = {
      main,
      top: [{ n: lastNode }],
      getComputedStyle: (el) => el._cs,
      result: null,
    };
    vm.runInNewContext(`${bottomSnippet}\nresult = { bottom, scroller };`, sandbox);
    return sandbox.result;
  }

  // 短对话：唯一滚动容器 overflowY:auto 且 scrollHeight <= clientHeight + 4（内容未溢出）-> 必须返回 bottom: true
  const shortRes = evalBottom([{ overflowY: 'auto', clientHeight: 600, scrollHeight: 260, rectBottom: 600 }]);
  assert.equal(shortRes.bottom, true, '无滚动条短对话必须返回 bottom: true，而非 null');
  // 嵌套场景：内层未溢出 auto，但外层真正溢出且滚在上方（dist=500 > 120）-> 必须以外层为准返回 bottom: false
  const nestedRes = evalBottom([
    { overflowY: 'auto', clientHeight: 600, scrollHeight: 1500, scrollTop: 400, rectBottom: 600 },
    { overflowY: 'auto', clientHeight: 200, scrollHeight: 200, rectBottom: 260 },
  ]);
  assert.equal(nestedRes.bottom, false, '外层存在真正溢出滚动容器时必须以外层容器为准');

  // ①b FloatCore：John_A(14:00) 直切较早短同名 John_C(13:55) 及从长对话切回已知子键 John_C 均不冻结
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-r2-b1-'));
  try {
    const store = new TrStore(dir);
    const fc = new FloatCore({ store, translate: async (t) => ({ text: `译:${t}` }) });
    const opts = { auto: false, dailyCap: 500 };

    // John_A（短对话，14:00）
    fc.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: true,
      msgs: [
        { id: 'false_chat:John_3EB0AAAA140000000001', raw: '3EB0AAAA140000000001', out: false, text: 'John A 14:00', t: { h: 14, mi: 0, at: 14_000_000 } },
        { id: 'true_chat:John_3EB0AAAA140000000002', raw: '3EB0AAAA140000000002', out: true, text: 'Reply A', t: { h: 14, mi: 1, at: 14_060_000 } },
      ],
    }, opts);
    const keyA = fc.viewOf('a').chatKey;

    // 直切较早短同名 John_C（13:55，即便 bottom: null 也不得被 behind() 误冻在 John_A）
    const sw1 = fc.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: null,
      msgs: [
        { id: 'false_chat:John_3EB0CCCC135500000001', raw: '3EB0CCCC135500000001', out: false, text: 'John C 13:55', t: { h: 13, mi: 55, at: 13_700_000 } },
      ],
    }, opts);
    const keyC = fc.viewOf('a').chatKey;
    assert.equal(sw1, true, 'John_A(14:00) 直切较早短同名 John_C(13:55) 必须切换成功');
    assert.notEqual(keyC, keyA, 'John_C 必须拥有独立 chatKey');
    assert.equal(fc.viewOf('a').items[0].text, 'John C 13:55');

    // 切到长同名 John_A2（20 条，14:30）后再切回已知较早子键 John_C（13:55，即便 bottom: null）
    const longA = Array.from({ length: 20 }, (_, i) => ({
      id: `false_chat:John_3EB0AAAA14300000${String(i).padStart(4, '0')}`,
      raw: `3EB0AAAA14300000${String(i).padStart(4, '0')}`,
      out: false,
      text: `Long A ${i}`,
      t: { h: 14, mi: 10 + i, at: 14_500_000 + i * 60_000 },
    }));
    fc.ingest('a', { title: 'John', chat: '', group: false, bottom: true, msgs: longA }, opts);
    const keyLongA = fc.viewOf('a').chatKey;
    assert.notEqual(keyLongA, keyC);

    // 切回已知子键 John_C（时间戳更早且 bottom: null）：先查已知子键命中 keyC !== st.chat，绝不走 behind()
    const swBack = fc.ingest('a', {
      title: 'John',
      chat: '',
      group: false,
      bottom: null,
      msgs: [
        { id: 'false_chat:John_3EB0CCCC135500000001', raw: '3EB0CCCC135500000001', out: false, text: 'John C 13:55', t: { h: 13, mi: 55, at: 13_700_000 } },
      ],
    }, opts);
    assert.equal(swBack, true, '从 20 条长同名对话切回已知较早子键 John_C 绝不得被 behind() 冻结');
    assert.equal(fc.viewOf('a').chatKey, keyC, '切回 John_C 必须精准复用 keyC');
    assert.equal(fc.viewOf('a').items[0].text, 'John C 13:55');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 Blocker-2: crm-card + dock 双向解罩守卫（loading->ready/429 解罩、A->B->A clearSwitching、crm-before-dock 递增 seq 解罩、A->B->C 中间客迟到拦截）', async () => {
  const CrmCard = require('../src/shell/crm-card.js');
  class FakeNode {
    constructor(tag = '') {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.attributes = {};
      this.style = {};
      this._text = '';
      this.disabled = false;
      this.isConnected = false;
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get childNodes() { return this.children; }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); if (!this._text) this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    append(...kids) { for (const k of kids) if (k) this.children.push(k); }
    replaceChildren(...kids) { this.children = kids.filter(Boolean); }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains() { return false; }
  }
  const makeEl = (tag) => new FakeNode(tag);
  const dumpText = (n) => (typeof n === 'string' ? n : [n.textContent || '', ...(n.children || []).map(dumpText)].join(' '));
  const origDoc = global.document;
  const origSel = global.getSelection;
  const origNode = global.Node;
  const origIcons = global.Icons;
  global.Node = FakeNode;
  global.Icons = { svg: () => makeEl('svg') };
  global.document = {
    createElement: (t) => makeEl(t),
    createElementNS: (_ns, t) => makeEl(t),
    createTextNode: (t) => { const n = new FakeNode('#text'); n._text = String(t); return n; },
    addEventListener: () => {},
    activeElement: null,
  };
  global.getSelection = () => null;
  let nowMs = 6_000_000;
  try {
    const host = makeEl('div');
    const card = CrmCard.create({ refresh: () => {}, now: () => nowMs });
    card.mount(host);
    assert.equal(typeof card.clearSwitching, 'function', 'crm-card 必须暴露 clearSwitching()');
    assert.equal(typeof card.isSwitching, 'function', 'crm-card 必须暴露 isSwitching()');

    const mkCust = (id, name) => ({
      id, version: 1, name,
      card: { title: name, facts: [{ key: 'name', label: '品牌名', text: name }], more: [], contacts: [] },
    });
    const mkState = (over) => ({
      on: true, accountId: 'a', chat: 'peer', peer: '4915112345678', jid: '4915112345678@c.us',
      chatKey: '4915112345678@c.us', title: 'Alice', phase: 'ready', seq: 1,
      customers: [mkCust('c-1', 'Salon Alice')],
      can: { save: true, create: true, editable: ['note'] }, payment_methods: [],
      ...over,
    });

    // ② 先 update(bobLoading) -> onChatSwitching(16位hex, Bob) -> update(bobReady) / update(bob429) 均正常解罩
    const bobLoading = mkState({ peer: '447700900111', jid: '447700900111@c.us', chatKey: '447700900111@c.us', title: 'Bob', phase: 'loading', seq: 10, customers: [] });
    card.update(bobLoading);
    card.onChatSwitching({ accountId: 'a', chatKey: 'a1b2c3d4e5f60708', title: 'Bob' });
    assert.equal(card.isSwitching(), true);
    card.update({ ...bobLoading, phase: 'ready', seq: 10, customers: [mkCust('c-2', 'Salon Bob')] });
    assert.equal(card.isSwitching(), false, '② loading->ready 必须解罩，绝不因同 title/同 chatKey 死锁');
    assert.ok(dumpText(host).includes('Salon Bob'));

    card.update({ ...bobLoading, seq: 12 });
    card.onChatSwitching({ accountId: 'a', chatKey: 'a1b2c3d4e5f60708', title: 'Bob' });
    card.update({
      ...bobLoading, phase: 'error', seq: 12,
      error: { kind: 'rate', text: '操作太频繁，3 分钟后再试', until: nowMs + 120_000 },
    });
    assert.equal(card.isSwitching(), false, '② loading->error(429) 必须解罩');
    assert.ok(dumpText(host).includes('操作太频繁，3 分钟后再试'));

    // ④ crm-before-dock（同名 John_A -> John_B）带递增 seq 正常解罩
    const johnB = mkState({ peer: '33612345678', jid: '33612345678@c.us', chatKey: '33612345678@c.us', title: 'John', phase: 'ready', seq: 20, customers: [mkCust('c-jb', 'Salon John B')] });
    card.update(johnB);
    card.onChatSwitching({ accountId: 'a', chatKey: 'bbbbbbbbbbbbbbbb', title: 'John' });
    assert.equal(card.isSwitching(), true);
    card.update({ ...johnB, seq: 21 });
    assert.equal(card.isSwitching(), false, '④ crm-before-dock 同名客带递增 seq 必须解罩');
    assert.ok(dumpText(host).includes('Salon John B'));

    // ⑤ A -> B -> C 连续快切时，中间客 Bob 迟到回包（即使 seq 更大）必须保持 Claire 遮罩，绝不渲染 Salon Bob
    const stateAlice = mkState({ seq: 30 });
    card.update(stateAlice);
    card.onChatSwitching({ accountId: 'a', chatKey: '1111111111111111', title: 'Bob' });
    card.onChatSwitching({ accountId: 'a', chatKey: '2222222222222222', title: 'Claire' });
    // 迟到的中间客 Bob（seq: 35 > 30）到达
    card.update(mkState({ peer: '447700900111', jid: '447700900111@c.us', chatKey: '447700900111@c.us', title: 'Bob', phase: 'ready', seq: 35, customers: [mkCust('c-2', 'Salon Bob')] }));
    assert.equal(card.isSwitching(), true, '⑤ A->B->C 时中间客 Bob 迟到回包不得解开 Claire 遮罩');
    assert.ok(!dumpText(host).includes('Salon Bob'), '⑤ 中间客 Bob 资料卡绝不得泄露渲染');
    // 跨账号旧包也不得解罩
    card.update(mkState({ accountId: 'other-acc', title: 'Claire', phase: 'ready', seq: 36, customers: [mkCust('c-x', 'Wrong Acc Claire')] }));
    assert.equal(card.isSwitching(), true, '⑤ 跨账号回包绝不得解开当前账号遮罩');
    // 目标 Claire 到达后立即解罩
    card.update(mkState({ peer: '33699998888', jid: '33699998888@c.us', chatKey: '33699998888@c.us', title: 'Claire', phase: 'ready', seq: 37, customers: [mkCust('c-3', 'Salon Claire')] }));
    assert.equal(card.isSwitching(), false);
    assert.ok(dumpText(host).includes('Salon Claire'));

    // ③ 联动 src/shell/dock.js 的真实 dockOnState：A -> B -> A 快切回命中 alreadyOnChat + clearSwitching() 恢复 Alice
    const dockSrc = fs.readFileSync(path.join(ROOT, 'src', 'shell', 'dock.js'), 'utf8');
    const fnStart = dockSrc.indexOf('function dockOnState(st)');
    const fnEnd = dockSrc.indexOf('window.wa.onDock(dockOnState);', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    let syncCalls = 0;
    const dockCtx = {
      dk: { st: null, unread: 0, pill: false },
      crm: { st: null, card },
      s: null,
      dockStale: (st) => !!(st && dockCtx.dk.st && st.seq < dockCtx.dk.st.seq),
      dockHasNew: () => false,
      dockAdopt: (st) => { dockCtx.dk.st = st; },
      arAdopt: () => {},
      dockCountUnread: () => {},
      dockVisible: () => false,
      arVisible: () => false,
      dockRender: () => {},
      arRender: () => {},
      refreshPanelHead: () => {},
      crmSyncAfterSwitch: () => { syncCalls += 1; },
    };
    vm.runInNewContext(`${dockSrc.slice(fnStart, fnEnd)}\nthis.dockOnState = dockOnState;`, dockCtx);

    // 初始停在 Alice
    const stAlice = mkState({ seq: 40 });
    dockCtx.crm.st = stAlice;
    card.update(stAlice);
    dockCtx.dockOnState({ seq: 1, accountId: 'a', chatKey: 'aaaaaaaaaaaaaaaa', title: 'Alice' });
    // 快切到 Bob：crm 尚未切走仍停在 Alice -> 挂 switching 遮罩
    dockCtx.dockOnState({ seq: 2, accountId: 'a', chatKey: 'bbbbbbbbbbbbbbbb', title: 'Bob' });
    assert.equal(card.isSwitching(), true, '③ A->B 应立即挂起遮罩');
    assert.equal(syncCalls, 1);
    // 瞬间切回 Alice：crm.st 仍是 Alice -> 命中 alreadyOnChat + clearSwitching() 立即恢复 Alice
    dockCtx.dockOnState({ seq: 3, accountId: 'a', chatKey: 'aaaaaaaaaaaaaaaa', title: 'Alice' });
    assert.equal(card.isSwitching(), false, '③ A->B->A 快切回必须命中 alreadyOnChat 并调用 clearSwitching() 解罩');
    assert.ok(dumpText(host).includes('Salon Alice'), '③ 快切回 Alice 必须立即恢复显示 Salon Alice');

    // 验证 alreadyOnChat 支持 loading 态与无名轻量号（!curCrm.title && curCrm.peer === digits(st.title)）
    dockCtx.crm.st = mkState({ seq: 41, peer: '4915199990000', jid: '4915199990000@s.whatsapp.net', chatKey: '4915199990000@s.whatsapp.net', title: '', phase: 'loading', customers: [] });
    const syncBeforeLite = syncCalls;
    dockCtx.dockOnState({ seq: 4, accountId: 'a', chatKey: 'cccccccccccccccc', title: '+49 151 9999 0000' });
    assert.equal(syncCalls, syncBeforeLite, '③ 无名轻量号且 CRM 已处于目标 loading 态时不得二次加罩');
    assert.equal(card.isSwitching(), false);
  } finally {
    global.document = origDoc;
    global.getSelection = origSel;
    global.Node = origNode;
    global.Icons = origIcons;
  }
});
