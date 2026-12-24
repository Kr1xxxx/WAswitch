// 「AI 回复」草稿用了没有的上报自检（reply-use.js + translate.js replyUse + translate-ipc.js + ai-replies.js，假来财）：
// 编号跟着各自的草稿、每种只报一次、请求体只有 draftId 和 event、没有编号不报、
// 后台出错或没有这个接口（404）时什么都不冒出来、只在「刚写好就报、后台还不认识」时补一次、编号不写盘；
// 界面真的 preload.js 和主进程用同一个通道名、退出登录后不报也不补、后台一直不回答时 30 秒断开。
// 界面上三个动作各在什么时候报，见 check-dock-ai.js。用法：node scripts/check-reply-use.js
const assert = require('assert');
const Module = require('module');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { makeReplyUse, KEEP } = require('../src/reply-use');
const { Translator } = require('../src/translate');
const { AiReplyStore } = require('../src/ai-replies');
const { fakeCloud } = require('./fixtures/fake-cloud');

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = uuid(1);
const B = uuid(2);
const flush = () => new Promise((r) => setImmediate(r));
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-use-'));
process.on('exit', () => fs.rmSync(ud, { recursive: true, force: true }));
const leaks = [];
process.on('unhandledRejection', (e) => leaks.push(e));

// 假时钟：timers 里是 [到点时间, 做什么]
function rig(answer = async () => ({ ok: true })) {
  const t = { now: 1000, sent: [], timers: [] };
  t.use = makeReplyUse({
    send: (b) => { t.sent.push(b); return answer(b, t.sent.length); },
    now: () => t.now,
    later: (fn, ms) => { t.timers.push([t.now + ms, fn]); },
  });
  t.tick = async (ms) => {
    t.now += ms;
    const due = t.timers.filter(([at]) => at <= t.now);
    t.timers = t.timers.filter(([at]) => at > t.now);
    for (const [, fn] of due) fn();
    await flush();
  };
  return t;
}

// 把全局的 setTimeout 换成假时钟，给用不了 rig 的地方（translate.js、translate-ipc.js 自己的计时）；tick 往前拨，restore 换回来
function fakeTimers() {
  const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  let now = 0;
  let list = [];
  global.setTimeout = (fn, ms = 0, ...args) => { const t = { at: now + ms, run: () => fn(...args), unref() { return t; }, ref() { return t; } }; list.push(t); return t; };
  global.clearTimeout = (t) => { list = list.filter((x) => x !== t); };
  return {
    async tick(ms) {
      now += ms;
      const due = list.filter((t) => t.at <= now);
      list = list.filter((t) => t.at > now);
      for (const t of due) t.run();
      await flush();
    },
    restore() { Object.assign(global, real); },
  };
}

// 加载 fn 里的文件时，require("electron") 拿到的是 fake
function withElectron(fake, fn) {
  const load = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? fake : load.call(this, req, ...rest); };
  try { return fn(); } finally { Module._load = load; }
}

(async () => {
  // ---- 1) 每份草稿每种只报一次；没收到过的编号、认不得的动作不报 ----
  let t = rig();
  t.use.got(A);
  for (let i = 0; i < 5; i++) t.use.report(A, 'edit');
  await t.use.report(A, 'insert');
  await t.use.report(A, 'insert');
  await t.use.report(A, 'copy');
  await t.use.report(A, 'copy');
  assert.deepStrictEqual(t.sent, [{ draftId: A, event: 'edit' }, { draftId: A, event: 'insert' }, { draftId: A, event: 'copy' }]);
  t.sent.length = 0;
  for (const [id, ev] of [[B, 'insert'], ['', 'insert'], [undefined, 'copy'], [A, 'send'], [A, undefined], [{}, 'edit']]) await t.use.report(id, ev);
  assert.deepStrictEqual(t.sent, [], '没收到过的编号、认不得的动作不报');
  for (const bad of ['', 'x', null, 7, `${A}x`, {}]) { t.use.got(bad); await t.use.report(bad, 'insert'); }
  assert.deepStrictEqual(t.sent, [], '不是编号的不收');
  // 复制、改、再放进输入框：三种都报，按先后，各一次
  t = rig();
  t.use.got(A);
  for (const ev of ['copy', 'edit', 'edit', 'copy', 'insert', 'edit', 'insert']) await t.use.report(A, ev);
  assert.deepStrictEqual(t.sent, ['copy', 'edit', 'insert'].map((event) => ({ draftId: A, event })), '复制以后再改也要报 edit');
  // 新草稿用自己的编号，重新数；放进输入框以后再改不算「改过再用」
  t.sent.length = 0;
  t.use.got(B);
  await t.use.report(B, 'insert');
  await t.use.report(B, 'edit');
  assert.deepStrictEqual(t.sent, [{ draftId: B, event: 'insert' }]);
  // 退出登录、换人：以前的编号不再报
  t.use.got(uuid(3));
  t.use.clear();
  await t.use.report(uuid(3), 'insert');
  assert.strictEqual(t.sent.length, 1);
  // 记太多时先忘最早的
  t = rig();
  for (let i = 1; i <= KEEP + 1; i++) t.use.got(uuid(i));
  await t.use.report(uuid(1), 'copy');
  await t.use.report(uuid(KEEP + 1), 'copy');
  assert.deepStrictEqual(t.sent.map((x) => x.draftId), [uuid(KEEP + 1)]);

  // ---- 2) 只补一次：后台说不认识，而且草稿到了不满 10 秒 ----
  t = rig(async () => ({ ok: true, known: false }));
  t.use.got(A);
  t.now += 9999;
  await t.use.report(A, 'insert');
  assert.strictEqual(t.sent.length, 1);
  await t.tick(2999);
  assert.strictEqual(t.sent.length, 1, '不满 3 秒不补');
  await t.tick(1);
  assert.deepStrictEqual(t.sent, [{ draftId: A, event: 'insert' }, { draftId: A, event: 'insert' }], '3 秒后补同一条');
  await t.tick(60000);
  assert.strictEqual(t.sent.length, 2, '补过还不认识也不再补');
  // 满 10 秒才报的不补
  t = rig(async () => ({ ok: true, known: false }));
  t.use.got(A);
  t.now += 10000;
  await t.use.report(A, 'insert');
  assert.deepStrictEqual([t.sent.length, t.timers.length], [1, 0]);
  // 后台认识、没成、回得莫名其妙、抛错（同步或异步）：都不补，也不抛
  for (const ans of [async () => ({ ok: true }), async () => ({ ok: true, known: true }), async () => ({ ok: false, known: false }), async () => null, async () => 'x',
    async () => { throw { kind: 'network' }; }, () => { throw new Error('sync'); }]) {
    t = rig(ans);
    t.use.got(A);
    await t.use.report(A, 'copy');
    assert.deepStrictEqual([t.sent.length, t.timers.length], [1, 0]);
  }
  // 等着补的时候换人了：不补
  t = rig(async () => ({ ok: true, known: false }));
  t.use.got(A);
  await t.use.report(A, 'insert');
  t.use.clear();
  await t.tick(3000);
  assert.strictEqual(t.sent.length, 1);

  // ---- 3) translate.js：请求怎么发；出错不弹更新、不退出登录 ----
  const cloud = fakeCloud();
  let bells = 0;
  const tr = new Translator({ dir: ud, fetch: (u, o) => cloud.session.fetch(u, o), cloud: cloud.login, onAuthFailure: () => { bells += 1; }, onUpgradeRequired: () => { bells += 1; } });
  assert.deepStrictEqual(await tr.replyUse({ draftId: A, event: 'insert' }), { ok: true });
  assert.strictEqual(cloud.calls[0].route, 'ai/reply-use');
  assert.strictEqual(cloud.calls[0].opt.headers.Authorization, `Bearer ${cloud.token}`);
  assert.deepStrictEqual(cloud.calls[0].body, { draftId: A, event: 'insert' }, '请求体只有这两样，没有 v');
  for (const status of [400, 401, 403, 404, 413, 415, 426, 429, 500]) {
    cloud.next({ status, error: 'x', extra: { min_version: '9.9.9', revoked: true, known: false } });
    assert.strictEqual(await tr.replyUse({ draftId: A, event: 'copy' }), null, `${status} 当没成`);
  }
  assert.strictEqual(bells, 0, '401、403、426 不退出登录、不弹更新');

  // ---- 4) 从起草到上报走一遍主进程接口 ----
  const { setupTranslateIpc } = withElectron({ app: { getPath: () => ud }, session: {}, shell: {} }, () => require('../src/translate-ipc'));
  const handlers = {};
  const ons = {};
  // 界面这边用真的 preload.js：它发到哪个通道，就交给主进程在那个通道上登记的处理；没人登记就报错
  let wa = null;
  withElectron({
    contextBridge: { exposeInMainWorld: (_name, api) => { wa = api; } },
    ipcRenderer: { on() {}, invoke: async () => null, send: (ch, ...args) => { assert(ons[ch], `主进程没有「${ch}」这个通道`); return ons[ch](...args); } },
  }, () => require('../src/shell/preload'));
  const ctx = {
    handleShell: (n, f) => { handlers[n] = f; }, onShell: (n, f) => { ons[n] = f; },
    findAcc: (id) => (id === 'a1' ? { id: 'a1' } : null), isLite: () => false, views: new Map(), problems: new Set(),
    parkedCustomer: () => false, panelShown: () => false, liteChat: () => ({}),
    activeId: 'a1', aiReplyReady: () => true, aiReplyOver: () => false, aiReplyQuota() {},
    customerStore: { list: () => [] }, modeStore: { list: () => [], get: () => null }, translator: tr,
  };
  const clock = fakeTimers();
  const api = setupTranslateIpc(ctx);
  api.setupFloatCore();
  api.floatCore.ingest('a1', { title: 'Emma', msgs: [{ id: 'false_4915112345678@c.us_M1', out: false, text: 'Price?' }] }, { auto: false, dailyCap: 500 });
  const chatKey = api.floatCore.viewOf('a1').chatKey;
  const draft = async (extra, text = '{"reply":"Hi Emma","zh":"你好 Emma"}') => {
    cloud.next({ status: 200, body: { ok: true, text, ...extra } });
    return handlers['tr:reply']({ accountId: 'a1', chatKey, target: '英语', ask: 'x' });
  };
  const uses = () => cloud.calls.filter((c) => c.route === 'ai/reply-use').map((c) => c.body);
  cloud.reset();
  assert.deepStrictEqual(await draft({ draftId: A }), { reply: 'Hi Emma', zh: '你好 Emma', draftId: A });
  assert.deepStrictEqual(await draft({ draftId: B }), { reply: 'Hi Emma', zh: '你好 Emma', draftId: B }, '新的一版带自己的编号');
  assert.deepStrictEqual(await draft({}), { reply: 'Hi Emma', zh: '你好 Emma' }, '老的后台没有编号');
  assert.deepStrictEqual(await draft({ draftId: 'not-an-id' }), { reply: 'Hi Emma', zh: '你好 Emma' });
  assert.deepStrictEqual(await draft({ draftId: uuid(9) }, '{"say":"先告诉我数量？"}'), { say: '先告诉我数量？' }, '只回话、没有草稿：不带编号');
  assert.strictEqual(wa.aiUse(B, 'insert'), undefined, '不让界面等');
  wa.aiUse(B, 'insert');
  wa.aiUse(uuid(9), 'copy');
  wa.aiUse();
  ons['ai:use']();
  await flush();
  assert.deepStrictEqual(uses(), [{ draftId: B, event: 'insert' }]);
  // 后台没有这个接口、连不上、没登录：什么都不冒出来
  cloud.reset();
  cloud.next({ status: 404, error: 'not_found' }, 'net');
  wa.aiUse(A, 'edit');
  wa.aiUse(A, 'copy');
  cloud.logout();
  wa.aiUse(A, 'insert');
  await flush();
  cloud.loginAgain();
  await flush();
  assert.deepStrictEqual([uses().map((x) => x.event), bells], [['edit', 'copy'], 0], '没登录时不发');

  // 后台一直不回答：满 30 秒断开，不补、不冒出来
  const C = uuid(4);
  await draft({ draftId: C });
  cloud.reset();
  cloud.next('hang');
  wa.aiUse(C, 'insert');
  await flush();
  const { signal } = cloud.calls[0].opt;
  await clock.tick(29999);
  assert.strictEqual(signal.aborted, false, '不满 30 秒还等着');
  await clock.tick(1);
  assert.strictEqual(signal.aborted, true, '满 30 秒断开');
  await clock.tick(60000);
  assert.deepStrictEqual([uses().length, leaks, bells], [1, [], 0], '断开以后不补，没有漏出来的错误');

  // 退出登录、换人（main.js 调 clearSessionDrafts）：等着补的不补了，以前的编号也不再报
  const D = uuid(5);
  const E = uuid(6);
  const early = { status: 200, body: { ok: true, known: false } };
  await draft({ draftId: D });
  cloud.reset();
  cloud.next(early);
  wa.aiUse(D, 'copy');
  await flush();
  await clock.tick(3000);
  assert.deepStrictEqual(uses(), [{ draftId: D, event: 'copy' }, { draftId: D, event: 'copy' }], '没退出时 3 秒后会补');
  await draft({ draftId: E });
  cloud.reset();
  cloud.next(early);
  wa.aiUse(E, 'copy');
  await flush();
  api.clearSessionDrafts();
  await clock.tick(3000);
  assert.deepStrictEqual(uses(), [{ draftId: E, event: 'copy' }], '退出以后不补');
  wa.aiUse(E, 'insert');
  wa.aiUse(D, 'insert');
  await flush();
  assert.strictEqual(uses().length, 1, '退出以后，以前的编号不再报');
  clock.restore();

  // ---- 5) 编号跟着各自的草稿：切走再切回来还在，写到硬盘上没有 ----
  const file = path.join(ud, 'store.json');
  const st = new AiReplyStore(file);
  const K = 'aaaaaaaaaaaaaaaa';
  const me = { who: 'me', kind: 'ask', text: '报价' };
  const d = (id) => ({ who: 'ai', kind: 'draft', reply: `Hi ${id}`, zh: '', edited: false, draftId: id });
  st.set('a1', K, { turns: [me, d(A), me, d(B), me, d('junk')], ask: '' });
  assert.deepStrictEqual(st.get('a1', K).turns.filter((x) => x.who === 'ai').map((x) => x.draftId), [A, B, undefined]);
  assert.strictEqual(st.flush(), true);
  const raw = fs.readFileSync(file, 'utf8');
  assert(raw.includes(`Hi ${A}`) && !raw.includes('draftId'), '草稿照常写盘，编号不写');
  assert.strictEqual(st.get('a1', K).turns[1].draftId, A, '写盘不动内存里的');

  await flush();
  assert.deepStrictEqual(leaks, [], '没有漏出来的错误');
  console.log('check-reply-use OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
