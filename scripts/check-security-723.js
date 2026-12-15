// 事项 723 第 1 波安全与状态边界回归自检（纯 Node，无 Electron 窗口）：
// 覆盖 8 项 P0（P0-1..P0-8）与 10 项核心网页版/MCP/安全 P1（P1-1..P1-7, P1-11..P1-13）。
// 运行：node scripts/check-security-723.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const net = require('net');
const Module = require('module');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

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

function loadFresh(relPath, fakeElectron) {
  const full = require.resolve(path.join(ROOT, relPath));
  delete require.cache[full];
  if (fakeElectron) return withFakeElectron(fakeElectron, () => require(full));
  return require(full);
}

const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (t) => Buffer.from(`enc:${t}`),
  decryptString: (b) => b.toString().replace(/^enc:/, ''),
};

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// =========================================================================
// P0-1: 邮箱正则 O(N^3) ReDoS
// =========================================================================
test('P0-1: langdetect 与 reply-lang 邮箱正则无 ReDoS 且保留正常邮箱识别', () => {
  const LangDetect = require('../src/langdetect');
  const ReplyLang = require('../src/shell/reply-lang');

  // 正常邮箱行为
  assert.equal(LangDetect.isChinese('发邮件给 sales.team+vip@acme-lash.co.uk 谢谢'), true);
  assert.equal(ReplyLang.isChinese('发邮件给 sales.team+vip@acme-lash.co.uk 谢谢'), true);
  assert.equal(LangDetect.isChinese('Please email sales@acme.example for quote'), false);

  // 恶意 ReDoS 负载：2000 字符连续 @ / 交错 @.，纯匹配耗时必须 < 1ms
  LangDetect.isChinese('warmup@example.com');
  ReplyLang.isChinese('warmup@example.com');
  const payloads = [
    '@'.repeat(2000),
    `${'a@'.repeat(999)}b`,
    `a@${'b.'.repeat(995)}!`,
  ];
  for (const s of payloads) {
    const t0 = performance.now();
    LangDetect.isChinese(s);
    const d1 = performance.now() - t0;
    assert.ok(d1 < 1, `langdetect.isChinese ReDoS: ${d1.toFixed(3)}ms`);

    const t1 = performance.now();
    ReplyLang.isChinese(s);
    const d2 = performance.now() - t1;
    assert.ok(d2 < 1, `reply-lang.isChinese ReDoS: ${d2.toFixed(3)}ms`);
  }
});

// =========================================================================
// P0-2: 切对话混合过渡 DOM fail-closed + 移除盲目 store.link + mergeMeta 消环
// =========================================================================
test('P0-2: wa-page 混合顶层 JID 返回 mixed，floatcore 不盲目 link，trstore.mergeMeta 消解指针环', async () => {
  const { readOpenChat } = require('../src/wa-page');
  const { FloatCore } = require('../src/floatcore');
  const trstore = require('../src/trstore');
  const { TrStore } = trstore;

  // 1) wa-page: 模拟含两个不同顶层 JID 的过渡 DOM，执行真实注入脚本 READ_CHAT_CODE
  const makeEl = (dataId) => ({
    parentElement: null,
    getAttribute: (k) => (k === 'data-id' ? dataId : null),
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 40, width: 190, height: 30 }),
    childNodes: [],
  });
  const nodes = [
    makeEl('false_4915111111111@c.us_AAA111'),
    makeEl('false_987654321000@lid_BBB222'),
  ];
  const fakeMain = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('data-id') ? nodes : []),
    getBoundingClientRect: () => ({ left: 0, right: 600, top: 0, bottom: 800, width: 600, height: 800 }),
  };
  const fakeWc = {
    isDestroyed: () => false,
    isLoading: () => false,
    executeJavaScriptInIsolatedWorld: async (_w, [{ code }]) => {
      const ctx = {
        document: {
          querySelector: (s) => (s === '#main' ? fakeMain : null),
          documentElement: { getAttribute: () => '' },
          body: { getAttribute: () => '' },
        },
        getComputedStyle: () => ({ overflowY: 'visible' }),
      };
      return vm.runInNewContext(code, ctx);
    },
  };
  const res = await readOpenChat(fakeWc);
  assert.equal(res.ok, false, '混合 JID 过渡 DOM 必须 fail-closed');
  assert.equal(res.why, 'mixed', `应返回 why: mixed，实际：${JSON.stringify(res)}`);

  // 2) floatcore: 即使收到含 1 个 @c.us + 1 个 @lid 的两条不同消息，绝不盲目 store.link
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-2-'));
  try {
    const store = new TrStore(dir);
    let linked = 0;
    const origLink = store.link.bind(store);
    // real：真把两个不同的对话认成一个的次数（同一个对话自己 link 自己不算）
    let real = 0;
    store.link = (...args) => { linked += 1; const ok = origLink(...args); if (ok) real += 1; return ok; };
    const fc = new FloatCore({
      store,
      translate: async () => ({ text: 'ok' }),
      log: () => {},
    });
    const st = { chat: '', items: new Map(), hist: new Map(), view: [] };
    fc.learnAlias('acc1', st, [
      { id: 'false_4915111111111@c.us_MSG1', out: false, text: 'Hello' },
      { id: 'true_987654321000@lid_MSG2', out: true, text: 'Hi' },
    ]);
    assert.equal(linked, 0, '严禁仅因 chats.length === 2 盲目触发 store.link');
    // 带核对过的 pair（readOpenChat 放行的样子）：两个编号认成一个对话，只 link 一次
    const pair = { pn: '4915111111111', lid: '987654321000@lid' };
    const pairMsgs = [
      { id: 'false_4915111111111@c.us_MSG1', out: false, text: 'Hello' },
      { id: 'true_987654321000@lid_MSG2', out: true, text: 'Hi' },
    ];
    fc.learnAlias('acc1', { ...st, items: new Map() }, pairMsgs, false, '', '', pair);
    assert.equal(real, 1, '核对过的 pair：两个编号认成一个对话');
    // pair 对不上（别的隐私编号）、多出第三个编号、经 ingest 时对话编号不是 pair 的号码：都不 link
    fc.learnAlias('acc1', { ...st, items: new Map() }, pairMsgs, false, '', '', { pn: pair.pn, lid: '111111111111@lid' });
    fc.learnAlias('acc1', { ...st, items: new Map() }, [...pairMsgs, { id: 'false_4915122222222@c.us_MSG3', out: false, text: 'Yo' }], false, '', '', pair);
    fc.ingest('acc2', { title: 'Lena', chat: '', pair, msgs: pairMsgs, bottom: true }, {});
    assert.equal(real, 1, 'pair 对不上或没放行：不 link');
    fc.ingest('acc3', { title: 'Lena', chat: '4915111111111@c.us', pair, msgs: pairMsgs, bottom: true }, {});
    assert.equal(real, 2, 'ingest 带放行的 pair：link');

    // 3) trstore mergeMeta: 消解 A<->B 二元环及三元环 A->B->C->A
    const dirA = path.join(dir, 'from');
    const dirB = path.join(dir, 'to');
    fs.mkdirSync(path.join(dirA, 'acc1'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'acc1'), { recursive: true });
    const A = 'aaaaaaaaaaaaaaaa';
    const B = 'bbbbbbbbbbbbbbbb';
    const C = 'cccccccccccccccc';
    fs.writeFileSync(path.join(dirA, 'acc1', '_chats.json'), JSON.stringify({
      alias: { [A]: B, [C]: A },
      seen: {},
    }));
    fs.writeFileSync(path.join(dirB, 'acc1', '_chats.json'), JSON.stringify({
      alias: { [B]: A },
      seen: {},
    }));
    trstore.migrate(dirA, dirB);
    const meta = JSON.parse(fs.readFileSync(path.join(dirB, 'acc1', '_chats.json'), 'utf8'));
    // 检查无自环、无二元环/多元环
    for (const [k, to] of Object.entries(meta.alias)) {
      assert.notEqual(k, to, `不应存在自环 ${k} -> ${to}`);
      assert.equal(Object.hasOwn(meta.alias, to), false, `应完全压平且无环，${k} -> ${to} -> ${meta.alias[to]}`);
    }
    assert.equal(meta.alias[B], A, 'b 优先：B -> A 保留，A -> B 必须被消除');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P0-2b: 同一个私聊里手机号编号 + 隐私编号：只有 lid:pair 核对过才放行（readOpenChat、takeChatSnaps 同一道关）
// =========================================================================
test('P0-2b: 手机号 + 隐私编号混存只在核对是同一个人后放行，编号不改，核对结果有缓存、有等待上限', async () => {
  const { readOpenChat, takeChatSnaps } = require('../src/wa-page');
  const PN_ID = 'false_4915111111111@c.us_AAA111';
  const LID_ID = 'true_987654321000@lid_BBB222';
  const makeEl = (dataId) => ({
    parentElement: null,
    getAttribute: (k) => (k === 'data-id' ? dataId : null),
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 40, width: 190, height: 30 }),
    childNodes: [],
  });
  // lookup(pair)：页面里查 WhatsApp 本地数据（LOOKUP_CODE）的结果；snaps：页面存下的几份（crmSnapCode）
  const page = (ids, lookup, snaps = null) => {
    const nodes = ids.map(makeEl);
    const fakeMain = {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes('data-id') ? nodes : []),
      getBoundingClientRect: () => ({ left: 0, right: 600, top: 0, bottom: 800, width: 600, height: 800 }),
    };
    const seen = { lookups: 0, codes: [] };
    const wc = {
      isDestroyed: () => false,
      isLoading: () => false,
      executeJavaScriptInIsolatedWorld: async (_w, [{ code }]) => {
        seen.codes.push(code);
        if (code.includes('window.__wsCrmSnap')) return snaps;
        const m = /const PAIR = (.*);/.exec(code);
        if (m) { seen.lookups += 1; return lookup(JSON.parse(m[1])); }
        return vm.runInNewContext(code, {
          document: {
            querySelector: (s) => (s === '#main' ? fakeMain : null),
            documentElement: { getAttribute: () => '' },
            body: { getAttribute: () => '' },
          },
          getComputedStyle: () => ({ overflowY: 'visible' }),
        });
      },
    };
    return { wc, seen };
  };
  const same = (p) => ({ pn: p.pn, chat: `${p.pn}@c.us`, why: 'lid:pair', stores: [] });
  const other = () => ({ pn: '', chat: '', why: 'mismatch', stores: [] });

  // 1) 核对是同一个人：放行，对话编号是手机号的，两条消息都在、编号不改；再读一次不再查
  const a = page([PN_ID, LID_ID], same);
  const ok = await readOpenChat(a.wc);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.chat, '4915111111111@c.us');
  assert.deepEqual(ok.pair, { pn: '4915111111111', lid: '987654321000@lid' });
  assert.deepEqual(Array.from(ok.msgs, (m) => m.id), [PN_ID, LID_ID], '消息编号原样');
  assert.equal(a.seen.lookups, 1);
  const again = await readOpenChat(a.wc, { max: 50 });
  assert.equal(again.ok, true);
  assert.equal(a.seen.lookups, 1, '核对结果记着，第二次读不再查');

  // 2) 隐私编号其实是另一个号码：mixed；结果记着，每 2 秒读一次也不会一直查
  const b = page([PN_ID, LID_ID], other);
  for (let i = 0; i < 3; i += 1) {
    const r = await readOpenChat(b.wc);
    assert.deepEqual(r, { ok: false, why: 'mixed' }, JSON.stringify(r));
  }
  assert.equal(b.seen.lookups, 1, '核对不过的也记着，不反复查');

  // 3) 没法核对的组合：两个手机号、手机号 + 群、三个编号、两个隐私编号 —— 一律 mixed，也不去查
  for (const ids of [
    [PN_ID, 'false_4915122222222@c.us_CCC333'],
    [PN_ID, 'false_120363012345678901@g.us_DDD444_4915111111111@c.us'],
    [PN_ID, LID_ID, 'false_4915122222222@c.us_CCC333'],
    [LID_ID, 'false_111111111111@lid_EEE555'],
  ]) {
    const c = page(ids, same);
    assert.deepEqual(await readOpenChat(c.wc), { ok: false, why: 'mixed' }, ids.join(' + '));
    assert.equal(c.seen.lookups, 0, `${ids.join(' + ')} 不去查`);
  }

  // 4) 查一直不回：这次在等待上限内按 mixed 返回；查回来以后下一次读放行，整个过程只查一次
  let answer;
  const d = page([PN_ID, LID_ID], () => new Promise((ok2) => { answer = ok2; }));
  const first = await readOpenChat(d.wc, { pairWaitMs: 0 });
  assert.deepEqual(first, { ok: false, why: 'mixed' }, '等不到核对：这次 mixed');
  const second = await readOpenChat(d.wc, { pairWaitMs: 0 });
  assert.deepEqual(second, { ok: false, why: 'mixed' });
  assert.equal(d.seen.lookups, 1, '还在查：不再起第二次');
  answer(same({ pn: '4915111111111' }));
  const later = await readOpenChat(d.wc);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(later.chat, '4915111111111@c.us');
  assert.equal(d.seen.lookups, 1);

  // 5) 切走前存下的几份（takeChatSnaps）同一道关：放行的带 chat 和 pair，核对不过的丢掉并确认，还在查的一份都不给也不确认
  const snapOf = (v, ids, pair) => ({ ok: true, v, title: 'Lena', chat: pair ? '' : /^(?:true|false)_([^_]+)_/.exec(ids[0])[1], group: false, oneToOne: true, bottom: true,
    msgs: ids.map((id) => ({ id, out: id.startsWith('true_'), text: 'hi', t: null })), ...(pair ? { pair } : {}) });
  const P1 = { pn: '4915111111111', lid: '987654321000@lid' };
  const P2 = { pn: '4915133333333', lid: '555555555555@lid' };
  const snaps = { epoch: 'e1', snaps: [
    snapOf(1, ['false_4915144444444@c.us_PLAIN1'], null),
    snapOf(2, [PN_ID, LID_ID], P1),
    snapOf(3, ['false_4915133333333@c.us_X1', 'true_555555555555@lid_X2'], P2),
    snapOf(4, ['false_4915144444444@c.us_Y1', 'true_987654321000@lid_Y2'], P1), // 消息编号和 pair 对不上
  ] };
  const e = page([], (p) => (p.pn === P1.pn ? same(p) : other()), snaps);
  const took = await takeChatSnaps(e.wc);
  assert.deepEqual(Array.from(took.reads, (r) => [r.chat, r.pair || null, Array.from(r.msgs, (m) => m.id)]), [
    ['4915144444444@c.us', null, ['false_4915144444444@c.us_PLAIN1']],
    ['4915111111111@c.us', P1, [PN_ID, LID_ID]],
  ], '放行的带手机号对话编号，核对不过的、编号对不上的丢掉');
  took.done();
  await takeChatSnaps(e.wc);
  assert.ok(e.seen.codes.at(-1).includes('"e1" ? 4'), '确认到最新一份（丢掉的也确认了）');

  // 还在查的那份先留着：别的几份照给，只确认到它之前；查回来以后再给
  let answer2;
  const f = page([], () => new Promise((ok2) => { answer2 = ok2; }), { epoch: 'e2', snaps: [snapOf(1, ['false_4915144444444@c.us_PLAIN1'], null), snapOf(2, [PN_ID, LID_ID], P1)] });
  const pend = await takeChatSnaps(f.wc, { pairWaitMs: 0 });
  assert.deepEqual(Array.from(pend.reads, (r) => r.chat), ['4915144444444@c.us'], '还在查：别的照给，这份先留着');
  pend.done();
  answer2(same(P1));
  const after = await takeChatSnaps(f.wc);
  assert.ok(f.seen.codes.at(-1).includes('"e2" ? 1'), '只确认到留着的那份之前');
  assert.equal(after.reads.length, 2);
  assert.equal(after.reads[1].chat, '4915111111111@c.us');
  after.done();
  await takeChatSnaps(f.wc);
  assert.ok(f.seen.codes.at(-1).includes('"e2" ? 2'), '放行以后确认');
  assert.equal(f.seen.lookups, 1);

  // 6) 一直核对不出（查总是出错 / 一直不回）：一份不卡住整个号。别的马上给；同一对留满 3 次，第 4 次丢掉并确认；查只跑一次
  const hang = []; // 一直不回的查：测完放掉，不留 20 秒的定时器
  for (const [name, lookup] of [['出错', () => { throw new Error('boom'); }], ['不回', () => new Promise((ok2) => { hang.push(ok2); })]]) {
    const g = page([], lookup, { epoch: 'e3', snaps: [snapOf(1, ['false_4915144444444@c.us_PLAIN1'], null), snapOf(2, [PN_ID, LID_ID], P1), snapOf(3, ['false_4915144444444@c.us_PLAIN2'], null)] });
    const since = () => /"e3" \? (\d+)/.exec(g.seen.codes.filter((c) => c.includes('window.__wsCrmSnap')).at(-1))?.[1];
    for (let i = 1; i <= 4; i += 1) {
      const t = await takeChatSnaps(g.wc, { pairWaitMs: 0 });
      if (i > 1) assert.equal(since(), '1', `${name} 第 ${i} 次取：留着的那份还没确认`);
      assert.deepEqual(Array.from(t.reads, (r) => r.chat), ['4915144444444@c.us', '4915144444444@c.us'], `${name} 第 ${i} 次：别的几份照给`);
      t.done();
    }
    await takeChatSnaps(g.wc, { pairWaitMs: 0 });
    assert.equal(since(), '3', `${name}：留满 3 次，第 4 次丢掉并确认`);
    assert.ok(g.seen.lookups <= 1, `${name}：查最多只跑一次（${g.seen.lookups}）`);
  }
  for (const f2 of hang) f2({ pn: '', chat: '', why: 'notfound', stores: [] });

  // 7) 核对结果按时过期：是同一个人 10 分钟、不是 60 秒、出错 15 秒；最多记 300 条，最早的先丢
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    for (const [name, lookup, ttl] of [['是同一个人', same, 10 * 60 * 1000], ['不是', other, 60 * 1000], ['出错', () => { throw new Error('x'); }, 15 * 1000]]) {
      const h = page([PN_ID, LID_ID], lookup);
      await readOpenChat(h.wc);
      clock += ttl - 1;
      await readOpenChat(h.wc);
      assert.equal(h.seen.lookups, 1, `${name}：没过期不再查`);
      clock += 2;
      await readOpenChat(h.wc);
      assert.equal(h.seen.lookups, 2, `${name}：过期了再查`);
    }
    const oldest = page([PN_ID, LID_ID], same);
    await readOpenChat(oldest.wc);
    let newest = null;
    for (let i = 0; i < 300; i += 1) {
      newest = page([PN_ID, LID_ID], same);
      await readOpenChat(newest.wc);
    }
    await readOpenChat(newest.wc);
    assert.equal(newest.seen.lookups, 1, '最近的还记着');
    await readOpenChat(oldest.wc);
    assert.equal(oldest.seen.lookups, 2, '超过 300 条：最早的丢了，再查一次');
  } finally {
    Date.now = realNow;
  }
});

// =========================================================================
// P0-3: outcache.js 带 args.context 隔离，绝不跨号/跨上下文串客
// =========================================================================
test('P0-3: outcache 带 context 的专属译文绝不命中无上下文或其他对话/账号的缓存', async () => {
  const { TrStore } = require('../src/trstore');
  const { makeOutTranslate, outKey } = require('../src/outcache');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-3-'));
  try {
    const store = new TrStore(dir);
    let n = 0;
    const run = makeOutTranslate({
      store: () => store,
      translate: async (a) => {
        n += 1;
        const ctxNote = Array.isArray(a.context) && a.context.length ? a.context[0].text : 'plain';
        return { text: `TR(${ctxNote})#${n}`, warn: [] };
      },
      warnOf: () => [],
      extra: () => '',
    });
    const mode = { id: 'm1', prompt: '商务', temperature: 0.3 };

    const r1 = await run({ text: '好的马上安排', target: '英语', mode, accountId: 'a1', chatKey: 'c1', context: [{ out: false, text: 'Order for Anna 500pcs' }] });
    assert.equal(r1.cached, undefined);
    // 不同客户上下文：不得命中 r1
    const r2 = await run({ text: '好的马上安排', target: '英语', mode, accountId: 'a1', chatKey: 'c2', context: [{ out: false, text: 'Order for Lukas 20pcs' }] });
    assert.ok(!r2.cached, '不同上下文不得命中前一个客户的专属译文缓存');
    assert.notEqual(r2.text, r1.text);
    // 不同账号同上下文文本：不得命中 r1
    const r3 = await run({ text: '好的马上安排', target: '英语', mode, accountId: 'a2', chatKey: 'c1', context: [{ out: false, text: 'Order for Anna 500pcs' }] });
    assert.ok(!r3.cached, '不同账号不得命中专属译文缓存');
    // 无上下文请求：不得命中带上下文的缓存
    const r4 = await run({ text: '好的马上安排', target: '英语', mode, context: [] });
    assert.ok(!r4.cached, '无上下文不得命中带上下文的缓存');
    // 同一账号+同一对话+同一上下文：允许命中
    const r5 = await run({ text: '好的马上安排', target: '英语', mode, accountId: 'a1', chatKey: 'c1', context: [{ out: false, text: 'Order for Anna 500pcs' }] });
    assert.equal(r5.cached, true);
    assert.equal(r5.text, r1.text);
    // outKey 对不同 context 返回不同 key
    assert.notEqual(
      outKey({ text: '您好', target: '英语', mode, context: [{ out: false, text: 'A' }] }),
      outKey({ text: '您好', target: '英语', mode, context: [] }),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P0-4 + P2-1: phone-parse.js 与 chatlang.js
// =========================================================================
test('P0-4 + P2-1: 展开 (+CC)/(00CC)、拒绝中间 +、+86 11位手机号不变 +1、剥离双向控制符', () => {
  const { parsePhone, clean } = require('../src/phone-parse');
  const { matchChatCustomer } = require('../src/chatlang');

  // (+CC) 和 (00CC) 展开
  const p1 = parsePhone('(+49) 151 2345 6789', '1');
  assert.equal(p1.digits, '4915123456789', '应保留 (+49) 显式国际区号');
  assert.equal(p1.cc, '49');
  assert.equal(p1.added, false);

  const p2 = parsePhone('(0049) (0)151 2345 6789', '86');
  assert.equal(p2.digits, '4915123456789');
  assert.equal(p2.cc, '49');

  // 拒绝中间非法 +
  assert.equal(clean('138+12345678'), null, '中间非法 + 应被拒绝');
  assert.equal(parsePhone('138+12345678', '86').err, 'bad');
  assert.equal(parsePhone('+49+1512345678', '49').err, 'bad');

  // 中国 +86 账号下 11 位手机号不误判为美国 +1
  const cn = parsePhone('13812345678', '86');
  assert.equal(cn.digits, '8613812345678', `+86 账号下 11 位号应为 +86，实际：${cn.digits} (${cn.region})`);
  assert.equal(cn.cc, '86');
  assert.equal(cn.region, 'CN');
  assert.equal(cn.added, true);

  // 已带 86 的 13 位中国号不重复补 86
  const cnFull = parsePhone('8613812345678', '86');
  assert.equal(cnFull.digits, '8613812345678');
  assert.equal(cnFull.added, false);

  // 双向控制符剥离（phone-parse + chatlang）
  const bidiPhone = '\u202a+49 151 2345 6789\u202c';
  assert.equal(parsePhone(bidiPhone, '').digits, '4915123456789', 'phone-parse 应剥离 LRE/PDF 双向控制符');
  const bidiIsolate = '\u2066+86 138 1234 5678\u2069';
  assert.equal(parsePhone(bidiIsolate, '').digits, '8613812345678', 'phone-parse 应剥离 LRI/PDI 双向隔离符');

  const customers = [
    { accountId: 'a1', name: 'Lukas Becker', phone: '+49 151 2345678', lang: '德语', note: 'VIP' },
  ];
  const m1 = matchChatCustomer(customers, 'a1', '\u202a+49 151 2345678\u202c');
  assert.equal(m1?.lang, '德语', 'chatlang 标题含双向控制符时应正常识别为号码并匹配');
  const m2 = matchChatCustomer(customers, 'a1', '\u200eLukas Becker\u200f');
  assert.equal(m2?.lang, '德语', 'chatlang 名字含 LRM/RLM 时应正常匹配');
});

// =========================================================================
// P0-5: 锁屏/退登/换人下 MCP 安全边界、customerHooks 纳管与 chatOpener 锁校验
// =========================================================================
test('P0-5: chatOpener 锁屏拒绝跳页、McpController 清理授权与换人清日志、main.js 接线完整', async () => {
  const { createChatOpener } = require('../src/chat-open');
  const { McpController } = require('../src/mcp/server');

  // 1) chatOpener 锁屏下拒绝 open 与 answer
  let navCount = 0;
  let isLocked = true;
  let req = null;
  const opener = createChatOpener({
    findAcc: () => ({ id: 'w1', name: 'A', mode: 'web' }),
    isLite: () => false,
    locked: () => isLocked,
    userBusy: () => false,
    problem: () => false,
    activate: () => {},
    activateForUser: async () => {},
    webContents: () => ({}),
    waPage: { readChatPeer: async () => null, composeState: async () => ({ box: true, empty: true }) },
    navigate: () => { navCount += 1; return true; },
    liteChats: () => [],
    liteOpen: () => {},
    request: () => req,
    setRequest: (r) => { req = r; },
    clearRequest: () => { req = null; },
    wait: async () => {},
  });
  const lockedRes = await opener.open({ accountId: 'w1', phone: '4915123456789', client: 'c' });
  assert.equal(lockedRes.result, 'failed', '锁屏下 open_chat 必须拒绝');
  assert.equal(lockedRes.reason, 'locked');
  assert.equal(navCount, 0);

  // answer 在锁屏时也拒绝跳页
  req = { kind: 'open', id: 'w1', phone: '4915123456789', warn: false };
  await opener.answer(true);
  assert.equal(navCount, 0, '锁屏下 answer(true) 不得跳转页面');

  // 2) McpController.clearAuth() 与 clearForPersonChange()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-5-'));
  try {
    const port = await freePort();
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ enabled: true, port }));
    const ctl = new McpController({ dataDir: dir, version: 'test', hooks: {} });
    ctl.gate.allows.set('s1|a1|list|0', { session: 's1', client: 'c', accountId: 'a1', accountName: 'A', kind: 'list', preview: false, until: Date.now() + 60000 });
    ctl.customerGate.allows.set('s1', { client: 'c', until: Date.now() + 60000 });
    assert.equal(typeof ctl.clearAuth, 'function', 'McpController 需提供 clearAuth()');
    ctl.clearAuth();
    assert.equal(ctl.gate.allows.size, 0, 'clearAuth 应清空 ChatGate 授权');
    assert.equal(ctl.customerGate.allows.size, 0, 'clearAuth 应清空 CustomerGate 授权');

    // 换人：清空内存日志 + 磁盘 mcp-ai-log.json + 断开会话
    ctl.gate.log.push({ at: Date.now(), client: 'c', account: 'A', count: 1, preview: false, kind: 'list' });
    ctl.customerGate.log.push({ at: Date.now(), client: 'c', query: 'Anna', count: 1 });
    ctl.drafts.log.push({ at: Date.now(), client: 'c', account: 'A', chat: 'Anna', chars: 5, result: 'placed' });
    ctl.aiLog.add({ op: 'update', client: 'c', accountName: 'A', customerId: 'c1', before: {}, after: { name: 'Anna' }, changed: ['name'] });
    assert.ok(fs.existsSync(path.join(dir, 'mcp-ai-log.json')));
    assert.equal(typeof ctl.clearForPersonChange, 'function', 'McpController 需提供 clearForPersonChange()');
    await ctl.clearForPersonChange();
    assert.equal(ctl.gate.log.length, 0);
    assert.equal(ctl.customerGate.log.length, 0);
    assert.equal(ctl.drafts.log.length, 0);
    assert.equal(ctl.aiLog.entries.length, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'mcp-ai-log.json')), '换人后必须删除磁盘 mcp-ai-log.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3) main.js 静态接线校验：customerHooks 过 guardMcp，guardMcp 拦截 locked，锁态清理授权与换人删盘
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.match(mainSrc, /Object\.assign\(mcpHooks,\s*guardMcp\(customerHooks\(/, 'customerHooks 必须并入 guardMcp');
  assert.match(mainSrc, /if\s*\(locked\)\s*throw\s+new\s+Error/, 'guardMcp 必须拦截 locked 态');
  assert.match(mainSrc, /mcp\?\.controller\.clearAuth\(\)/, '锁屏/退登/token 失效需清空 MCP 授权');
  assert.match(mainSrc, /mcp\?\.controller\.clearForPersonChange\(\)/, '换人需调用 clearForPersonChange');
  assert.match(mainSrc, /mcp-ai-log\.json/, '换人时即使 MCP 未加载也需删磁盘 mcp-ai-log.json');
});

// =========================================================================
// P0-6: datadir.js EACCES denied、删除 catch { who = 'mine' }、lstat 拒软链、NTFS ACL
// =========================================================================
test('P0-6: datadir 拒绝软链、EACCES 返回 denied、写失败回退 C 盘、Windows 收紧 NTFS DACL', () => {
  const dd = require('../src/datadir');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-6-'));
  try {
    // 1) ownerOf 对 EACCES 返回 denied（用 chmod 000 在非 root 下模拟）
    const d1 = path.join(tmp, 'eacces');
    const home1 = path.join(tmp, 'home1');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(home1, { recursive: true });
    const ownFile = path.join(d1, dd.OWNER);
    fs.writeFileSync(ownFile, JSON.stringify({ home: path.join(tmp, 'other') }));
    if (process.getuid && process.getuid() !== 0) {
      fs.chmodSync(ownFile, 0o000);
      try {
        assert.equal(dd.ownerOf(d1, home1), 'denied', 'owner.json EACCES 必须返回 denied');
        // resolve 有指针指到 d1 时，不得接管
        fs.writeFileSync(path.join(home1, dd.POINTER), JSON.stringify({ dir: d1, cleanC: false }));
        const r = dd.resolve({ platform: 'win32', home: home1, root: path.join(tmp, 'no-root') });
        assert.equal(r.dir, home1, 'owner.json EACCES 时 resolve 必须回退 C 盘');
      } finally {
        fs.chmodSync(ownFile, 0o600);
      }
    }

    // 2) 软链目录被 isDir/resolve 拒绝
    const realTarget = path.join(tmp, 'real-target');
    const symRoot = path.join(tmp, 'sym-root');
    const home2 = path.join(tmp, 'home2');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.mkdirSync(home2, { recursive: true });
    fs.symlinkSync(realTarget, symRoot);
    const rSym = dd.resolve({ platform: 'win32', home: home2, root: symRoot });
    assert.equal(rSym.dir, home2, '软链 root 必须被 lstat 拒绝并回退 C 盘');

    // data 子目录为软链也必须拒绝
    const rootWithSymData = path.join(tmp, 'root-sym-data');
    fs.mkdirSync(rootWithSymData, { recursive: true });
    fs.symlinkSync(realTarget, path.join(rootWithSymData, 'data'));
    const home3 = path.join(tmp, 'home3');
    fs.mkdirSync(home3, { recursive: true });
    const rSymData = dd.resolve({ platform: 'win32', home: home3, root: rootWithSymData });
    assert.equal(rSymData.dir, home3, '软链 data 目录必须被拒绝并回退 C 盘');

    // 3) 源码中不得存在 catch { who = 'mine' }
    const src = fs.readFileSync(path.join(ROOT, 'src', 'datadir.js'), 'utf8');
    assert.ok(!/catch\s*\{\s*who\s*=\s*'mine'/.test(src), '必须删除 catch { who = \'mine\' }');

    // 4) Windows 收紧 NTFS DACL 调用 icacls /inheritance:r
    assert.equal(typeof dd.tightenAcl, 'function', 'datadir 需导出 tightenAcl 以便校验与调用');
    const icaclsCalls = [];
    const root4 = path.join(tmp, 'root4');
    const home4 = path.join(tmp, 'home4');
    fs.mkdirSync(root4, { recursive: true });
    fs.mkdirSync(home4, { recursive: true });
    const rAcl = dd.resolve({
      platform: 'win32',
      home: home4,
      root: root4,
      runAcl: (cmd, args) => { icaclsCalls.push({ cmd, args }); },
    });
    assert.equal(rAcl.dir, path.join(root4, 'data'));
    assert.ok(icaclsCalls.length >= 1, '认领/创建数据目录时应调用 icacls 收紧 DACL');
    const args = icaclsCalls[0].args.join(' ');
    assert.match(args, /\/inheritance:r/, 'icacls 必须包含 /inheritance:r');
    assert.match(args, /\*S-1-5-18|SYSTEM/i, 'icacls 必须保留 SYSTEM');
    assert.match(args, /\*S-1-5-32-544|Administrators/i, 'icacls 必须保留 Administrators');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// P0-7: proxy-parse 裸 % 不抛 URIError、校验端口 1..65535、禁 socks4；proxy.js 异常必设 BLACKHOLE
// =========================================================================
test('P0-7: proxy-parse 防裸 % 崩、禁 socks4、校验端口，proxy.apply 异常必设 BLACKHOLE', async () => {
  const { parse } = require('../src/proxy-parse');

  // 裸 % 不抛异常，返回 { error }
  const badPct = parse('http://user%ZZ:pass%2@127.0.0.1:8080');
  assert.ok(badPct && badPct.error, `裸 % 应返回 error 对象而非抛 URIError，实际：${JSON.stringify(badPct)}`);

  // 禁用 socks4
  const s4 = parse('socks4://127.0.0.1:1080');
  assert.ok(s4 && s4.error, 'socks4 必须被禁用');

  // 端口范围校验 1..65535
  assert.ok(parse('http://127.0.0.1:0')?.error, '端口 0 应拒绝');
  assert.ok(parse('http://127.0.0.1:65536')?.error, '端口 65536 应拒绝');
  assert.equal(parse('http://127.0.0.1:8080').port, 8080);

  // proxy.apply 将 parse 放入 try 内，即使遇到异常也必设 BLACKHOLE
  const proxySrc = fs.readFileSync(path.join(ROOT, 'src', 'proxy.js'), 'utf8');
  const applyStart = proxySrc.indexOf('async function apply(');
  const applyBody = proxySrc.slice(applyStart, applyStart + 500);
  assert.ok(applyBody.indexOf('try {') < applyBody.indexOf('parse(raw)'), 'parse(raw) 必须位于 try 内');

  const proxyMod = loadFresh('src/proxy.js', {
    net: {},
    safeStorage: fakeSafe,
    session: {},
  });
  const setCalls = [];
  const fakeSes = {
    setProxy: async (cfg) => { setCalls.push(cfg); },
    closeAllConnections: async () => {},
  };
  const r = await proxyMod.apply(fakeSes, 'socks4://127.0.0.1:1080');
  assert.ok(r.error);
  assert.equal(setCalls[0].proxyRules, 'socks5://127.0.0.1:9', '非法代理必须设 BLACKHOLE');
});

// =========================================================================
// P0-8: 426 强更/登录锁/退登换人期间 popup 隐私脱敏、426 锁屏获焦不标已读、notifyApp 随停号回收
// =========================================================================
test('P0-8: uiPrivacyLocked 接入弹窗/未读/焦点，notifyApp 关联 accId 随 forget 回收，换人清队列与稍后定时器', () => {
  const { PopupWindow } = loadFresh('src/popup.js', {
    BrowserWindow: class {},
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }), on: () => {}, removeListener: () => {} },
    powerMonitor: { getSystemIdleTime: () => 0 },
  });
  const { Notifier } = loadFresh('src/notify.js', {
    app: { setAppUserModelId: () => {}, setBadgeCount: () => {}, focus: () => {}, isActive: () => false, on: () => {}, removeListener: () => {} },
    Tray: class {},
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true, setTemplateImage: () => {} }) },
  });

  let privacyLocked = false;
  const popup = new PopupWindow({
    getWindow: () => null,
    account: (id) => ({ name: `号${id}`, color: '#16A34A', emoji: '' }),
    locked: () => privacyLocked,
    settings: () => ({ popupSeconds: 6, popupSound: false, popupDnd: false, popupLater: true }),
    onOpen: () => {},
    onLater: () => {},
  });
  popup.ensureWindow = () => {};
  popup.render = () => {};

  const notifier = new Notifier({
    getAccounts: () => [{ id: 'a1', name: '号a1', muted: false }],
    getWindow: () => null,
    activate: () => {},
    quit: () => {},
    popup,
  });

  // notifyApp 关联 accId，forget(accId) 回收该卡片
  notifier.notifyApp('跟进提醒', 'Emma Quote 980 EUR', () => {}, { sensitive: true, accId: 'a1' });
  assert.equal(popup.queue.size, 1);
  // 隐私锁（426 强更 / 登录锁 / 聊天锁）打开时，model() 必须遮盖敏感文案
  privacyLocked = true;
  const m = popup.model();
  assert.ok(!m.cards[0].text.includes('Emma') && !m.cards[0].text.includes('980'), '隐私锁打开时不得泄露客户名与报价');
  // 停号/删除：forget('a1') 自动回收关联 accId 的 notifyApp 卡片
  notifier.forget('a1');
  assert.equal(popup.queue.size, 0, 'notifyApp 关联 accId 应随 forget/parkAccount 回收');

  // clearPopups 清空 laterTimers 与 popup.queue
  try {
    notifier.show({ key: 'm:a1:c1', kind: 'msg', accId: 'a1', chat: 'Lukas', text: 'Price?' });
    notifier.later({ key: 'm:a1:c1', kind: 'msg', accId: 'a1', chat: 'Lukas', text: 'Price?' });
    assert.equal(notifier.laterTimers.size, 1);
    assert.equal(popup.queue.size, 1);
    assert.equal(typeof notifier.clearPopups, 'function', 'Notifier 需提供 clearPopups()');
    notifier.clearPopups();
    assert.equal(notifier.laterTimers.size, 0, 'clearPopups 必须清空 laterTimers');
    assert.equal(popup.queue.size, 0, 'clearPopups 必须清空 popup.queue');
  } finally {
    for (const t of notifier.laterTimers.values()) clearTimeout(t);
    notifier.laterTimers.clear();
  }

  // main.js 统一接入 uiPrivacyLocked
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.match(mainSrc, /const\s+uiPrivacyLocked\s*=\s*\(\)\s*=>\s*locked\s*\|\|\s*loginLocked\(\)\s*\|\|\s*upgradeLocked\(\)/, 'main.js 必须定义 uiPrivacyLocked');
  assert.match(mainSrc, /locked:\s*\(\)\s*=>\s*uiPrivacyLocked\(\)/, 'PopupWindow 必须接入 uiPrivacyLocked');
  assert.match(mainSrc, /if\s*\(uiPrivacyLocked\(\)\)\s*\{\s*if\s*\(shellView/, 'win.on(focus) 必须用 uiPrivacyLocked 防 426 锁屏误标已读');
  assert.match(mainSrc, /notifier\.clearPopups\(\)/, '退登/换人/token 失效需清空弹窗队列与稍后定时器');
});

// =========================================================================
// P1-1: McpModule 与 McpController 启停/卸载单飞锁与异步串行化
// =========================================================================
test('P1-1: McpModule 并发 ensureLoaded/setEnabled/uninstall 严格串行化，无僵尸监听端口', async () => {
  const { McpModule } = require('../src/mcp-module');
  const { McpController } = require('../src/mcp/server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-1-'));
  try {
    let startCount = 0;
    let disposeCount = 0;
    const mod = new McpModule({
      dir: path.join(dir, 'modules', 'mcp'),
      dataDir: dir,
      appDir: ROOT,
      uiDir: path.join(ROOT, 'src', 'mcp'),
      expected: null,
      dev: true,
      feed: 'https://laicrm.com/api/device/update/',
      deviceToken: () => 'tok',
      fetch: async () => 0,
      loadDev: () => ({ setupMcp: () => {} }),
      start: async () => {
        startCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          controller: { status: () => ({ enabled: true, running: true, url: 'http://127.0.0.1:1/mcp', error: '' }), setEnabled: async () => {} },
          dispose: async () => { disposeCount += 1; },
          close: async () => {},
          openSettings: () => {},
        };
      },
      stopped: () => {},
      onChange: () => {},
    });
    // 并发两次 ensureLoaded 必须单飞，只启动一次
    await Promise.all([mod.ensureLoaded(), mod.ensureLoaded()]);
    assert.equal(startCount, 1, `并发 ensureLoaded 只应启动 1 次，实际 ${startCount}`);

    // McpController 并发 setEnabled(true) + setEnabled(false) 后不得遗留监听端口
    const port = await freePort();
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ enabled: false, port }));
    const ctl = new McpController({ dataDir: dir, version: 'test', hooks: {} });
    await Promise.all([ctl.setEnabled(true), ctl.setEnabled(false)]);
    assert.equal(ctl.status().running, false, '并发开启后立即关闭不得留下僵尸服务');
    assert.equal(ctl.httpServer, null);
    // 确认端口已释放可重新绑定
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(resolve));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-2: McpModule.load() 单次读盘 lstat 拒软链 + 内存 _compile + 只读桥接校验入口
// =========================================================================
test('P1-2: McpModule.load 拒软链、单次读盘内存编译、提供只读侧校验桥接入口', async () => {
  const mcpMod = require('../src/mcp-module');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-2-'));
  try {
    const code = 'module.exports = { setupMcp: () => ({ ok: true }), runBridge: () => "bridged-ok" };';
    const sha = crypto.createHash('sha512').update(Buffer.from(code)).digest('base64');
    const modDir = path.join(tmp, 'modules', 'mcp');
    fs.mkdirSync(modDir, { recursive: true });

    // 1) 软链文件必须被拒绝
    const realFile = path.join(tmp, 'real.js');
    fs.writeFileSync(realFile, code);
    const linkFile = path.join(modDir, 'waswitch-mcp.js');
    fs.symlinkSync(realFile, linkFile);
    assert.equal(typeof mcpMod.loadVerifiedBundle, 'function', 'mcp-module 应导出 loadVerifiedBundle');
    assert.throws(() => mcpMod.loadVerifiedBundle(linkFile, sha), /软链|合法/);

    // 2) 正常文件单次读盘校验后内存编译返回 exports
    fs.unlinkSync(linkFile);
    fs.writeFileSync(linkFile, code);
    const exp = mcpMod.loadVerifiedBundle(linkFile, sha);
    assert.equal(typeof exp.setupMcp, 'function');
    assert.equal(exp.runBridge(), 'bridged-ok');

    // 3) 校验入口拒绝被篡改的桥接文件，放行合法文件
    assert.equal(typeof mcpMod.runVerifiedBridge, 'function', 'mcp-module 应导出只读侧校验桥接入口 runVerifiedBridge');
    const expJson = path.join(tmp, 'mcp-module.json');
    fs.writeFileSync(expJson, JSON.stringify({ version: '1.0.0', file: 'waswitch-mcp-1.0.0.js', sha512: sha, size: code.length }));
    assert.equal(mcpMod.runVerifiedBridge({ bundleFile: linkFile, expectedFile: expJson }), 'bridged-ok');

    fs.appendFileSync(linkFile, '\n// tampered');
    assert.throws(() => mcpMod.runVerifiedBridge({ bundleFile: linkFile, expectedFile: expJson }), /校验/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-3: rename_account 用 findAcc 封停用坐席 + 确认框 AbortController 联动与二次复核
// =========================================================================
test('P1-3: rename_account 改用 findAcc，确认框接入统一 activeConfirm 中止与二次复核', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const renameIdx = mainSrc.indexOf('renameAccount: (id, name) => {');
  assert.ok(renameIdx > 0);
  const renameBlock = mainSrc.slice(renameIdx, renameIdx + 260);
  assert.ok(renameBlock.includes('findAcc(id)'), `renameAccount 必须使用 findAcc(id)，实际：\n${renameBlock}`);
  assert.ok(!renameBlock.includes('accounts.find('), 'renameAccount 不得绕过 findAcc 直接查 accounts');

  // 确认框中止联动与二次复核
  assert.match(mainSrc, /function\s+abortConfirm\(/, 'main.js 需实现 abortConfirm 统一中止活动确认框');
  const parkIdx = mainSrc.indexOf('function parkAccount(acc)');
  const parkBlock = mainSrc.slice(parkIdx, parkIdx + 900);
  assert.ok(parkBlock.includes('abortConfirm('), 'parkAccount 必须中止相关确认框');

  const removeIdx = mainSrc.indexOf('async function removeAccount(id');
  const removeBlock = mainSrc.slice(removeIdx, removeIdx + 1700);
  assert.ok(removeBlock.includes('activeConfirm'), 'removeAccount 必须登记 activeConfirm');
  // 弹窗返回后二次复核账号是否仍可见
  const afterDialog = removeBlock.slice(removeBlock.indexOf('if (response !== 1'));
  assert.ok(afterDialog.includes('findAcc(id)'), 'removeAccount 确认后必须二次复核 findAcc(id)');
});

// =========================================================================
// P1-4: ChatGate/CustomerGate 预占时间戳+读互斥 + 全局负向冷却/TranslateLimit/AiLog 不随换会话重置
// =========================================================================
test('P1-4: 放行预占防并发击穿 5s 限速，负向冷却/TranslateLimit/AiLog 全局跨会话持久', async () => {
  const { ChatGate } = require('../src/mcp/chats');
  const { CustomerGate } = require('../src/mcp/customers');
  const { TranslateLimit, TR_PER_MIN } = require('../src/mcp/helpers');
  const { AiLog, RATE_MAX } = require('../src/mcp/customer-edit');

  let clock = 1_000_000;
  // 1) ChatGate 并发读互斥 + 放行即预占时间戳
  const cg = new ChatGate({ hooks: { confirmRead: async () => 'ten' }, now: () => clock });
  const acc = { id: 'a1', name: 'DE' };
  const c1 = await cg.check({ session: 's1', client: 'c', account: acc, preview: false, timeoutMs: 5000 });
  assert.equal(c1, null);
  // 未调用 record() 且未释放前，并发第二次 check 必须被立即拦下
  const c2 = await cg.check({ session: 's1', client: 'c', account: acc, preview: false, timeoutMs: 5000 });
  assert.ok(typeof c2 === 'string' && c2.length > 0, '放行即预占+读互斥必须拦截并发第二次读');
  cg.release?.('a1', 'list');
  // 即使已 release，5s 内再次 check 仍应被预占时间戳拦下（无需等 record）
  const c3 = await cg.check({ session: 's1', client: 'c', account: acc, preview: false, timeoutMs: 5000 });
  assert.ok(typeof c3 === 'string' && /5 秒/.test(c3), `5s 预占时间戳必须拦下，实际：${c3}`);

  // 2) ChatGate 负向拒绝冷却跨会话不重置
  clock += 10000;
  let confirmCalls = 0;
  const cgDeny = new ChatGate({ hooks: { confirmRead: async () => { confirmCalls += 1; return 'deny'; } }, now: () => clock });
  await cgDeny.check({ session: 's1', client: 'c', account: acc, preview: false, timeoutMs: 5000 });
  cgDeny.clearSession('s1');
  const afterReconnect = await cgDeny.check({ session: 's2', client: 'c', account: acc, preview: false, timeoutMs: 5000 });
  assert.ok(typeof afterReconnect === 'string' && /刚拒绝过/.test(afterReconnect), '换会话不得重置 ChatGate 拒绝冷却');
  assert.equal(confirmCalls, 1);

  // 3) CustomerGate 放行预占 + 跨会话拒绝冷却不重置
  let custConfirm = 0;
  const custGate = new CustomerGate({ hooks: { confirmCustomers: async () => { custConfirm += 1; return 'deny'; } }, now: () => clock });
  await custGate.check({ session: 's1', client: 'c', query: 'Anna', timeoutMs: 5000 });
  custGate.clearSession('s1');
  const custAfter = await custGate.check({ session: 's2', client: 'c', query: 'Anna', timeoutMs: 5000 });
  assert.ok(typeof custAfter === 'string' && /刚拒绝过/.test(custAfter), '换会话不得重置 CustomerGate 拒绝冷却');
  assert.equal(custConfirm, 1);

  const custAllow = new CustomerGate({ hooks: { confirmCustomers: async () => 'ten' }, now: () => clock });
  assert.equal(await custAllow.check({ session: 's1', client: 'c', query: 'Anna', timeoutMs: 5000 }), null);
  const custConcurrent = await custAllow.check({ session: 's1', client: 'c', query: 'Bob', timeoutMs: 5000 });
  assert.ok(typeof custConcurrent === 'string', 'CustomerGate 放行即预占必须拦截并发二次搜索');

  // 4) TranslateLimit 全局不随换会话重置
  const tl = new TranslateLimit({ now: () => clock });
  for (let i = 0; i < TR_PER_MIN; i += 1) {
    assert.equal(tl.take('s1'), null);
    tl.done('s1');
  }
  tl.clearSession('s1');
  assert.ok(typeof tl.take('s2') === 'string', '换会话不得重置 TranslateLimit 每分钟限流');

  // 5) AiLog 改客限流全局不随换会话重置
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-4-'));
  try {
    const al = new AiLog({ dir, hooks: {}, now: () => clock });
    for (let i = 0; i < RATE_MAX; i += 1) assert.equal(al.limit('s1'), null);
    al.clearSession('s1');
    assert.ok(typeof al.limit('s2') === 'string', '换会话不得重置 AiLog 改客限流');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-5: CrmQueue.purge 持久化 purged 水位，checkBad 不复活旧私聊
// =========================================================================
test('P1-5: CrmQueue.purge 持久化 purged 水位，重启后 checkBad 合并 .bad-* 不复活旧私聊', () => {
  const { CrmQueue } = require('../src/crm/queue');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-5-'));
  try {
    let now = 1_700_000_000_000;
    const noTimers = { setTimeout: () => ({}), clearTimeout: () => {} };
    // 先写入一份旧队列并保存为 .bad 文件（模拟钥匙串临时不可解）
    const qOld = new CrmQueue({ dir, safeStorage: fakeSafe, now: () => now, timers: noTimers });
    qOld.enable('1');
    qOld.add('1', { mid: 'OLDMSG1', peer: '4915111111111', at: now + 1000, text: 'private old msg' });
    qOld.saveNow();
    const badFile = path.join(dir, `crm-queue.bin.bad-${now + 2000}`);
    fs.renameSync(path.join(dir, 'crm-queue.bin'), badFile);

    // 模拟钥匙串仍暂时解不开旧 .bad 文件期间，账号 1 被 purge（收回/改私号/删号）
    now += 10_000;
    let canDecryptBad = false;
    const flakySafe = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`new:${t}`),
      decryptString: (b) => {
        const s = b.toString();
        if (s.startsWith('enc:')) {
          if (!canDecryptBad) throw new Error('keychain denied');
          return s.slice(4);
        }
        return s.replace(/^new:/, '');
      },
    };
    const q1 = new CrmQueue({ dir, safeStorage: flakySafe, now: () => now, timers: noTimers });
    q1.enable('1');
    q1.purge('1');
    assert.ok(fs.existsSync(badFile), 'purge 时旧 .bad 文件仍在盘上');

    // 重启后钥匙串恢复可解，新实例执行 checkBad(true)：不得复活账号 1 的旧私聊
    now += 40 * 60 * 1000;
    canDecryptBad = true;
    const q2 = new CrmQueue({ dir, safeStorage: flakySafe, now: () => now, timers: noTimers });
    q2.load();
    q2.checkBad(true);
    assert.equal(q2.stats('1').on, false, '已 purge 的账号不得因 .bad-* 复活');
    assert.equal(q2.peek('1').length, 0, '早于 purgedAt 的旧私聊不得复活');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-6: proxy IPv6 去括号归一化、laicrm/ipinfo 拒注凭据、SW webRequest 精确归属
// =========================================================================
test('P1-6: proxy IPv6 主机名归一化、laicrm/ipinfo 拒注账号凭据、SW 追踪解同网关多号 407', () => {
  const proxyMod = loadFresh('src/proxy.js', { net: {}, safeStorage: fakeSafe, session: {} });
  const enc = (p) => proxyMod.encryptPassword(p);

  // 1) IPv6 去括号归一化匹配
  const accV6 = { id: 'a1', proxy: 'http://u1@[::1]:8080', proxyPassword: enc('p1') };
  const credsV6 = proxyMod.credentialsFor({ host: '::1', port: 8080, isProxy: true }, [accV6]);
  assert.deepEqual(credsV6, { username: 'u1', password: 'p1' }, 'IPv6 host 去掉方括号后应正确匹配');

  // 2) 对 laicrm.com / ipinfo.io 拒注账号凭据
  assert.equal(typeof proxyMod.isSensitiveAuthTarget, 'function', 'proxy.js 应导出 isSensitiveAuthTarget');
  assert.equal(proxyMod.isSensitiveAuthTarget('https://laicrm.com/api/device/update/'), true);
  assert.equal(proxyMod.isSensitiveAuthTarget('https://app.laicrm.com/api/x'), true);
  assert.equal(proxyMod.isSensitiveAuthTarget('https://ipinfo.io/json'), true);
  assert.equal(proxyMod.isSensitiveAuthTarget('https://web.whatsapp.com/'), false);

  // 3) 同网关住宅代理多号 407：两个账号同 host:port 但不同用户名，通过 SW tracker 精确归属
  assert.equal(typeof proxyMod.createSwAuthTracker, 'function', 'proxy.js 应导出 createSwAuthTracker');
  const tracker = proxyMod.createSwAuthTracker();
  const accA = { id: 'a1', proxy: 'http://res-a@gw.proxy.example:9000', proxyPassword: enc('pa') };
  const accB = { id: 'a2', proxy: 'http://res-b@gw.proxy.example:9000', proxyPassword: enc('pb') };
  // 无归属时两号凭据冲突返回 null
  assert.equal(proxyMod.credentialsFor({ host: 'gw.proxy.example', port: 9000, isProxy: true }, [accA, accB]), null);
  // 追踪到 a2 的 Service Worker 正在请求该 URL
  tracker.onStart('a2', 101, 'https://web.whatsapp.com/sw-fetch-1');
  const owners = tracker.ownersFor('https://web.whatsapp.com/sw-fetch-1');
  assert.deepEqual(owners, ['a2']);
  const matched = proxyMod.credentialsFor(
    { host: 'gw.proxy.example', port: 9000, isProxy: true },
    [accA, accB].filter((a) => owners.includes(a.id)),
  );
  assert.deepEqual(matched, { username: 'res-b', password: 'pb' });
  tracker.onDone(101);
  assert.deepEqual(tracker.ownersFor('https://web.whatsapp.com/sw-fetch-1'), []);

  // main.js 接线核验
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('isSensitiveAuthTarget'), 'main.js app.on(login) 必须检查 isSensitiveAuthTarget');
  assert.ok(mainSrc.includes('swAuthTracker'), 'main.js 必须接入 swAuthTracker 追踪无 webContents 的 SW 请求');
});

// =========================================================================
// P1-7: downloads.js 危险扩展名退回另存为 + downloadDirOf 大小写不敏感与连字符撞车闭环
// =========================================================================
test('P1-7: downloads 危险扩展名退回系统另存为，downloadDirOf 大小写不敏感与连字符后缀零撞车', () => {
  const { createDownloads } = require('../src/downloads');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-7-'));
  try {
    const accounts = [
      { id: '1', name: 'Anna' },
      { id: '2', name: 'anna' },
      { id: '3', name: 'Anna-1' },
    ];
    const dl = createDownloads({
      downloadsPath: () => tmp,
      getAccounts: () => accounts,
      findAcc: (id) => accounts.find((a) => a.id === id),
      warn: () => {},
    });

    // 1) downloadDirOf 大小写不敏感去重 + 连字符后缀撞车闭环
    const dirs = accounts.map((a) => path.basename(dl.downloadDirOf(a)).toLowerCase());
    assert.equal(new Set(dirs).size, 3, `三个账号目录名（不区分大小写）必须互不碰撞，实际：${dirs.join(', ')}`);

    // 2) 全部 16 种危险扩展名（含大写与尾点）必须退回另存为（不调用 setSavePath）
    const ses = new EventEmitter();
    dl.setup(accounts[0], ses);
    const dangerous = [
      'a.exe', 'b.MSI', 'c.bat', 'd.cmd', 'e.ps1', 'f.vbs', 'g.js', 'h.hta',
      'i.scr', 'j.lnk', 'k.scf', 'l.url', 'm.library-ms', 'n.reg', 'o.pkg', 'p.command',
      'q.exe. ',
    ];
    for (const fname of dangerous) {
      const item = new EventEmitter();
      item.savePath = null;
      item.getFilename = () => fname;
      item.setSavePath = (p) => { item.savePath = p; };
      ses.emit('will-download', {}, item);
      assert.equal(item.savePath, null, `危险文件 ${fname} 必须退回系统另存为，不得静默落盘`);
      item.emit('done');
    }

    // 正常文件照常静默保存
    const okItem = new EventEmitter();
    okItem.savePath = null;
    okItem.getFilename = () => 'quote.pdf';
    okItem.setSavePath = (p) => { okItem.savePath = p; };
    ses.emit('will-download', {}, okItem);
    assert.ok(okItem.savePath && okItem.savePath.endsWith('quote.pdf'));
    okItem.emit('done');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-11: chat-open.js openWeb 拒异客/群聊/旧 DOM + editor-ipc.js saving 互斥锁
// =========================================================================
test('P1-11: openWeb 拒绝异客/群聊/未跳转旧 DOM 误报 opened，editor-ipc saving 互斥防并发双建', async () => {
  const { createChatOpener } = require('../src/chat-open');

  // 1) openWeb: 异客 @c.us、群聊 @g.us、未跳转旧 DOM 均不得误报 opened
  const runOpenWeb = async (beforePeer, afterPeer) => {
    let t = 0;
    let navDone = false;
    const opener = createChatOpener({
      findAcc: () => ({ id: 'w1', name: 'A', mode: 'web' }),
      isLite: () => false,
      userBusy: () => false,
      problem: () => false,
      activate: () => {},
      activateForUser: async () => {},
      webContents: () => ({}),
      waPage: {
        readChatPeer: async () => (navDone ? afterPeer : beforePeer),
        composeState: async () => ({ box: true, empty: true }),
      },
      navigate: () => { navDone = true; return true; },
      liteChats: () => [],
      liteOpen: () => {},
      request: () => null,
      setRequest: () => {},
      clearRequest: () => {},
      wait: async (ms) => { t += ms; },
      now: () => t,
    });
    return opener.open({ accountId: 'w1', phone: '4915199999999', client: 'c' });
  };

  const rOther = await runOpenWeb(null, { title: 'Bob', chat: '447700900001@c.us', msgIds: [] });
  assert.equal(rOther.result, 'failed', '异客电话 JID 不得误报 opened');

  const rGroup = await runOpenWeb(null, { title: 'Sales Group', chat: '12036300000@g.us', msgIds: [] });
  assert.equal(rGroup.result, 'failed', '群聊 JID 不得误报 opened');

  const rStale = await runOpenWeb(
    { title: 'Old Contact', chat: '111222333@lid', msgIds: ['M1'] },
    { title: 'Old Contact', chat: '111222333@lid', msgIds: ['M1'] },
  );
  assert.equal(rStale.result, 'failed', '未跳转仍停留在旧 DOM 不得误报 opened');

  // 2) editor-ipc saving 互斥锁
  const { setupEditorIpc } = loadFresh('src/editor-ipc.js', { safeStorage: fakeSafe });
  const handlers = new Map();
  const accounts = [];
  let starts = 0;
  setupEditorIpc({
    handleShell: (ch, fn) => handlers.set(ch, fn),
    findAcc: (id) => accounts.find((a) => a.id === id),
    isParked: () => false,
    isLite: (a) => a.mode === 'lite',
    visibleAccounts: () => accounts,
    nextName: () => 'A',
    nextColor: () => '#16A34A',
    cleanNote: (s) => String(s || ''),
    cleanPhone: (s) => String(s || ''),
    applyPhone: () => {},
    COLORS: ['#16A34A'],
    LITE_SCHEMES: ['socks5', 'http'],
    newLiteKey: () => 'k',
    regionName: (r) => r,
    exitIps: new Map(),
    exitChanges: new Map(),
    recordExit: () => {},
    problems: new Map(),
    saveAccounts: () => {},
    startAccount: async () => { starts += 1; await new Promise((r) => setTimeout(r, 40)); },
    startLite: () => {},
    createView: async () => {},
    destroyView: () => {},
    refresh: () => {},
    notifier: { refresh: () => {} },
    accounts,
    groups: [],
    activeId: null,
    page: 'editor',
    primaryClash: new Map(),
    comparePrimary: () => {},
    moveAccount: () => {},
  });
  const save = handlers.get('editor:save');
  const [s1, s2] = await Promise.all([
    save({ name: 'Acc1', color: '#16A34A', emoji: 'wave', proxy: '', mode: 'web' }),
    save({ name: 'Acc1', color: '#16A34A', emoji: 'wave', proxy: '', mode: 'web' }),
  ]);
  assert.equal(accounts.length, 1, `并发双击保存不得创建重复账号，实际 ${accounts.length}`);
  assert.equal(starts, 1);
  assert.ok(s1.ok && s2.error, '第二次并发保存必须被互斥锁拒绝');
});

// =========================================================================
// P1-12: web-voice 时长饱和钳位+拒自动下 <=0 + shell/voice OpusHead 声道/时长校验 + records CSV 本机时间
// =========================================================================
test('P1-12: web-voice 时长饱和与拒自动下 0s、shell/voice OpusHead 防 OOM、records CSV 本机时间往返一致', async () => {
  const wv = require('../src/web-voice');
  const R = require('../src/records');

  // 1) web-voice READ_CODE 饱和钳位（99999s 不归零）+ 自动下载拒绝 seconds <= 0
  assert.ok(!wv.READ_CODE('false_1@c.us_1').includes('sec < 36000 ? Math.round(sec) : 0'), 'duration 超过 36000 不得归零绕过 maxSeconds');

  const makeFakeWc = (seconds) => ({
    isDestroyed: () => false,
    isLoading: () => false,
    executeJavaScriptInIsolatedWorld: async () => ({
      why: '',
      seconds,
      key: { mediaKey: Buffer.alloc(32, 1).toString('base64'), directPath: '/v/t', url: '', audio: false },
      info: {},
    }),
  });
  let fetched = 0;
  const fakeFetch = async () => { fetched += 1; return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) }; };
  const rZero = await wv.fetchVoice(makeFakeWc(0), fakeFetch, 'false_4915111111111@c.us_M1', { accId: 'a1', maxSeconds: 300, wait: [] });
  assert.ok(!rZero.ok && fetched === 0, `自动下载模式下 seconds <= 0 必须拒绝下载，实际：${JSON.stringify(rZero)}`);

  // 2) shell/voice.js 解码前校验 OGG OpusHead 声道(<=2)与时长防 OOM
  const voiceCode = fs.readFileSync(path.join(ROOT, 'src', 'shell', 'voice.js'), 'utf8');
  const ctx = { window: { wa: {} }, globalThis: {} };
  ctx.globalThis = ctx;
  vm.runInNewContext(voiceCode, ctx);
  const inspect = ctx.window.VoiceDecode && ctx.window.VoiceDecode.inspectOggOpus;
  assert.equal(typeof inspect, 'function', 'shell/voice.js 应暴露 VoiceDecode.inspectOggOpus 供解码前校验');

  const makeOggOpus = (channels, granulePos) => {
    // Page 0: OpusHead (19 bytes)
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'latin1');
    head[8] = 1; // version
    head[9] = channels;
    head.writeUInt16LE(312, 10); // pre_skip
    const p0 = Buffer.alloc(27 + 1 + head.length);
    p0.write('OggS', 0, 'latin1');
    p0[26] = 1;
    p0[27] = head.length;
    head.copy(p0, 28);
    // Page 1: audio page with granulePos (BigInt64LE at offset 6)
    const p1 = Buffer.alloc(27 + 1 + 4);
    p1.write('OggS', 0, 'latin1');
    p1.writeBigInt64LE(BigInt(granulePos), 6);
    p1[26] = 1;
    p1[27] = 4;
    return Buffer.concat([p0, p1]);
  };
  assert.equal(inspect(makeOggOpus(2, 48000 * 10)).ok, true);
  assert.equal(inspect(makeOggOpus(8, 48000 * 10)).ok, false, '声道 > 2 必须拒绝防 OOM');
  // 360 秒正常单声道 OGG：不拒收，返回对齐到 OGG 页边界的 cutOffset 截断前 ~5 分钟
  const makeMultiPageOgg = (channels, totalSeconds) => {
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'latin1');
    head[8] = 1;
    head[9] = channels;
    head.writeUInt16LE(312, 10);
    const p0 = Buffer.alloc(27 + 1 + head.length);
    p0.write('OggS', 0, 'latin1');
    p0[26] = 1;
    p0[27] = head.length;
    head.copy(p0, 28);
    const pages = [p0];
    for (let s = 1; s <= totalSeconds; s += 1) {
      const p = Buffer.alloc(27 + 1 + 4);
      p.write('OggS', 0, 'latin1');
      p.writeBigInt64LE(BigInt(s * 48000 + 312), 6);
      p[26] = 1;
      p[27] = 4;
      pages.push(p);
    }
    return Buffer.concat(pages);
  };
  const ogg360 = makeMultiPageOgg(1, 360);
  const res360 = inspect(ogg360);
  assert.equal(res360.ok, true, `360 秒单声道 OGG 应允许截断前 5 分钟而非报错，实际：${JSON.stringify(res360)}`);
  assert.ok(Number.isInteger(res360.cutOffset) && res360.cutOffset > 0 && res360.cutOffset < ogg360.length, `cutOffset 应小于整包长度，实际：${res360.cutOffset}/${ogg360.length}`);
  assert.equal(ogg360.subarray(res360.cutOffset, res360.cutOffset + 4).toString('latin1'), 'OggS', 'cutOffset 必须严格对齐到完整 OGG 页边界');
  // 空包炸弹（大量 0-granule 空页）必须拒绝
  const emptyBomb = (() => {
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'latin1');
    head[8] = 1;
    head[9] = 1;
    const p0 = Buffer.alloc(27 + 1 + head.length);
    p0.write('OggS', 0, 'latin1');
    p0[26] = 1;
    p0[27] = head.length;
    head.copy(p0, 28);
    const emptyPage = Buffer.alloc(28);
    emptyPage.write('OggS', 0, 'latin1');
    emptyPage[26] = 1;
    emptyPage[27] = 0;
    return Buffer.concat([p0, ...Array.from({ length: 5000 }, () => emptyPage)]);
  })();
  assert.equal(inspect(emptyBomb).ok, false, '0-granule 空包炸弹必须被拒绝');

  // 3) records.js CSV 导出使用本机时间，往返导入零时区漂移
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p1-12-'));
  try {
    const localAt = new Date(2026, 11, 20, 14, 30, 0, 0).getTime(); // 本机 2026-12-20 14:30
    const csv = R.toCsv('customers', [{ accountId: 'a1', name: 'Eva', phone: '+491511111', tags: [], note: '', followUpAt: localAt }]);
    assert.ok(csv.includes('2026-12-20 14:30'), `CSV 应导出本机时间 2026-12-20 14:30，实际：\n${csv}`);
    const file = path.join(dir, 'c.csv');
    fs.writeFileSync(file, csv);
    const imp = R.readImport('customers', file);
    assert.equal(imp.rows[0].followUpAt, localAt, 'CSV 导出再导入跟进时间必须与原本机时间完全一致');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-13: shell/trpage.js onDockClear + tp.seq 代数守卫 + 纠错报错保草稿；popup-queue 复用 uid + hover 不抢占顶槽
// =========================================================================
test('P1-13: trpage 接 onDockClear/tp.seq/纠错报错保草稿，popup-queue 同 key 复用 uid 且 hover 不抢占可见顶槽', async () => {
  const { PopupQueue } = require('../src/popup-queue');

  // 1) popup-queue: 同 key 合并复用 old.uid；hoverSince > 0 不抢占可见顶槽
  let now = 1000;
  const q = new PopupQueue({ now: () => now, durationMs: 6000 });
  const c1 = q.push({ key: 'k1', text: 'first' });
  const c2 = q.push({ key: 'k2', text: 'second' });
  const c1Merged = q.push({ key: 'k1', text: 'first-updated' });
  assert.equal(c1Merged.uid, c1.uid, '同 key 合并必须复用 old.uid');
  assert.equal(c1Merged.merged, true);

  // 开启 hover 后新消息不得抢占顶部可见卡片
  q.setHover(true);
  const topBefore = q.view().shown[0].key;
  const c3 = q.push({ key: 'k3', text: 'third-while-hover' });
  assert.equal(q.view().shown[0].key, topBefore, 'hoverSince > 0 时新卡片不得抢占可见顶槽');
  assert.equal(q.items[q.items.length - 1].key, c3.key);

  // 已有 3 张卡且 hover 中，来第 4 张新卡不应顶掉任何可见卡
  const visibleBefore = q.view().shown.map((x) => x.key);
  q.push({ key: 'k4', text: 'fourth-while-hover' });
  assert.deepEqual(q.view().shown.map((x) => x.key), visibleBefore, 'hover 中 3 张可见卡顺序不得被新卡抢占');

  // hover 中同 key 更新也不得移动其位置并复用 uid
  const k2Uid = c2.uid;
  const c2Merged = q.push({ key: 'k2', text: 'second-updated' });
  assert.equal(c2Merged.uid, k2Uid);
  assert.deepEqual(q.view().shown.map((x) => x.key), visibleBefore, 'hover 中同 key 合并原地更新不移动可见槽位');

  // 2) shell/trpage.js: 运行时行为实测 onDockClear、tp.seq 代数守卫与纠错报错保草稿
  const trpageSrc = fs.readFileSync(path.join(ROOT, 'src', 'shell', 'trpage.js'), 'utf8');
  assert.ok(trpageSrc.includes('onDockClear'), 'shell/trpage.js 必须接入 onDockClear');
  assert.ok(trpageSrc.includes('tp.seq'), 'shell/trpage.js 必须使用 tp.seq 代数守卫');
  assert.ok(trpageSrc.includes('keepBox'), 'shell/trpage.js tpFix 报错必须保留非空手改草稿不隐藏译文框');

  let dockClearCb = null;
  let pendingTr = null;
  let cancelCalled = 0;
  const lsMap = new Map([['trPage', JSON.stringify({ hist: [{ src: '旧原文', out: 'old out', at: 1 }] })]]);
  const makeEl = (tag) => ({
    tagName: tag.toUpperCase(),
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    isConnected: false,
    dataset: {},
    style: {},
    children: [],
    options: [{ textContent: '' }],
    selectedIndex: 0,
    scrollHeight: 20,
    clientHeight: 20,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    addEventListener() {},
    remove() {},
    focus() {},
    replaceChildren(...xs) { this.children = xs; },
    append(...xs) { this.children.push(...xs); },
    querySelector() { return makeEl('span'); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 20, bottom: 20 }; },
  });
  const ctx = {
    ReplyLang: require('../src/shell/reply-lang'),
    LangDetect: require('../src/langdetect'),
    TrInfo: { when: () => '现在' },
    MORPH_HOLD: 1000,
    morphState: {},
    morphPaint() {},
    morphBtn(_k, _l, fn) { const b = makeEl('button'); b._run = fn; return b; },
    h(tag, attrs, ...kids) {
      const el = makeEl(tag);
      if (attrs) Object.assign(el, attrs);
      el.append(...kids);
      return el;
    },
    icon: () => makeEl('span'),
    showUndo() {},
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', getPropertyValue: () => '0' }),
    localStorage: {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    document: { contains: () => false, activeElement: null, body: makeEl('body'), addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: {
      innerWidth: 1200,
      addEventListener() {},
      removeEventListener() {},
      wa: {
        onDockClear: (cb) => { dockClearCb = cb; },
        trPage: () => new Promise((resolve) => { pendingTr = resolve; }),
        trPageCancel: () => { cancelCalled += 1; },
        trConfig: async () => ({ config: { providers: [{ id: 'cloud', name: '来财' }], primaryId: 'cloud', langs: ['英语', '中文'] } }),
        panelCopy: async () => true,
      },
    },
  };
  vm.runInNewContext(`${trpageSrc}\nglobalThis.__tp = { tp, tpBuild, tpRun, tpFix, tpShowOut };`, ctx);
  assert.equal(typeof dockClearCb, 'function', 'trpage 必须向 window.wa.onDockClear 注册回调');
  ctx.__tp.tpBuild();
  ctx.__tp.tp.cfg = { providers: [{ id: 'cloud', name: '来财' }], primaryId: 'cloud', langs: ['英语', '中文'] };

  // 2a) 纠错报错保留非空手改草稿不隐藏译文框
  ctx.__tp.tp.ui.input.value = '你好';
  ctx.__tp.tp.ui.o1.box.value = 'My manual edited draft';
  const fixPromise = ctx.__tp.tpFix(1);
  pendingTr({ error: '网络超时', kind: 'network' });
  await fixPromise;
  assert.equal(ctx.__tp.tp.ui.o1.err.hidden, false, '纠错失败应显示错误提示');
  assert.equal(ctx.__tp.tp.ui.o1.box.hidden, false, '纠错失败时非空手改草稿不得被隐藏');
  assert.equal(ctx.__tp.tp.ui.o1.box.value, 'My manual edited draft');

  // 2b) onDockClear 清空历史与输入框，并凭 tp.seq 丢弃在途旧翻译结果
  ctx.__tp.tp.ui.input.value = '报价 500 美元';
  const runPromise = ctx.__tp.tpRun();
  const staleResolve = pendingTr;
  const seqBefore = ctx.__tp.tp.seq;
  dockClearCb();
  assert.ok(ctx.__tp.tp.seq > seqBefore, 'onDockClear 必须递增 tp.seq');
  assert.equal(cancelCalled, 1, 'onDockClear 时若在途翻译应主动取消');
  assert.equal(ctx.__tp.tp.ui.input.value, '');
  assert.equal(ctx.__tp.tp.hist.length, 0);
  assert.equal(lsMap.has('trPage'), false, 'onDockClear 必须清除本地 trPage 历史');
  staleResolve({ text: 'Quote $500 (STALE)' });
  await runPromise;
  assert.equal(ctx.__tp.tp.ui.o1.box.value, '', '晚到的旧翻译结果必须被 tp.seq 守卫丢弃');
  assert.equal(ctx.__tp.tp.hist.length, 0, '晚到的旧翻译结果不得写入历史');
});

// =========================================================================
// R1 Blocker-1: 真实 esbuild 产物在 ELECTRON_RUN_AS_NODE=1 下走 runVerifiedBridge 不触碰 electron
// =========================================================================
test('R1 Blocker-1: 真实 esbuild 打包 bundle.js 后 ELECTRON_RUN_AS_NODE=1 桥接不因 require("electron") 崩溃', async () => {
  const esbuild = require('esbuild');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-r1-b1-'));
  try {
    const asarDir = path.join(tmp, 'asar');
    const modDir = path.join(tmp, 'user-mcp');
    fs.mkdirSync(asarDir, { recursive: true });
    fs.mkdirSync(modDir, { recursive: true });
    const bundlePath = path.join(modDir, 'waswitch-mcp.js');
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'src', 'mcp', 'bundle.js')],
      outfile: bundlePath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron'],
      minify: true,
      charset: 'utf8',
      logLevel: 'silent',
    });
    const buf = fs.readFileSync(bundlePath);
    const sha512 = crypto.createHash('sha512').update(buf).digest('base64');
    // 复制只读侧入口到无 node_modules 的独立目录，真实模拟 packaged app.asar + ELECTRON_RUN_AS_NODE=1
    for (const f of ['mcp-module.js', 'atomic.js', 'errtext.js']) {
      fs.copyFileSync(path.join(ROOT, 'src', f), path.join(asarDir, f));
    }
    fs.writeFileSync(path.join(asarDir, 'mcp-module.json'), JSON.stringify({
      version: '1.0.42',
      file: 'waswitch-mcp-1.0.42.js',
      sha512,
      size: buf.length,
    }));

    const child = spawn(
      process.execPath,
      [path.join(asarDir, 'mcp-module.js'), '--waswitch-mcp-bridge', bundlePath],
      {
        cwd: tmp,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WASWITCH_TOKEN_FILE: path.join(tmp, 'no-token.json') },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const initMsg = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r1-test', version: '1.0' } },
    })}\n`;
    child.stdin.write(initMsg);

    const replied = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 4000);
      const onData = () => {
        if (stdout.includes('"result"') && stdout.includes('"waswitch"')) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      child.stdout.on('data', onData);
      child.once('exit', () => { clearTimeout(timer); resolve(stdout.includes('"result"') && stdout.includes('"waswitch"')); });
    });
    child.stdin.end();
    const exitCode = await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      const t = setTimeout(() => { try { child.kill(); } catch {} resolve(-1); }, 3000);
      child.once('exit', (c) => { clearTimeout(t); resolve(c); });
    });
    assert.ok(!/Cannot find module ['"]electron['"]|Electron failed to install/i.test(stderr), `桥接不得触碰 electron，stderr=${stderr}`);
    assert.equal(replied, true, `桥接必须正常响应 MCP initialize，stdout=${stdout} stderr=${stderr}`);
    assert.equal(exitCode, 0, `stdin 关闭后桥接应干净退出 0，实际 ${exitCode}，stderr=${stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// R1 Important-1: 闭合编号制欧洲国家（ES/PL/GR）固话归属本国，且 DE/GB/FR 零回归
// =========================================================================
test('R1 Important-1: 闭合编号制国家（ES +34 / PL +48 / GR +30）固话归属本国且 DE/GB/FR 零回归', () => {
  const { parsePhone } = require('../src/phone-parse');

  // 西班牙 +34 固话不被跨国劫持（95 -> 缅甸 / 98 -> 伊朗）
  const es1 = parsePhone('95 412 34 56', '34');
  assert.equal(es1.digits, '34954123456', `ES 固话 95 412 34 56 应归 +34，实际 ${es1.digits} (${es1.region})`);
  assert.equal(es1.cc, '34');
  assert.equal(es1.added, true);

  const es2 = parsePhone('98 123 45 67', '34');
  assert.equal(es2.digits, '34981234567', `ES 固话 98 123 45 67 应归 +34，实际 ${es2.digits} (${es2.region})`);
  assert.equal(es2.cc, '34');

  // 波兰 +48 固话
  const pl = parsePhone('42 123 45 67', '48');
  assert.equal(pl.digits, '48421234567', `PL 固话 42 123 45 67 应归 +48，实际 ${pl.digits} (${pl.region})`);
  assert.equal(pl.cc, '48');

  // 希腊 +30 固话
  const gr = parsePhone('231 012 3456', '30');
  assert.equal(gr.digits, '302310123456', `GR 固话 231 012 3456 应归 +30，实际 ${gr.digits} (${gr.region})`);
  assert.equal(gr.cc, '30');

  // DE / GB / FR 零回归（开放编号制仍按原规则：本国手机补本国码，带 0 补本国码，跨国裸完整号码保留对方国家码）
  assert.equal(parsePhone('151 23456789', '49').digits, '4915123456789');
  assert.equal(parsePhone('0151 23456789', '49').digits, '4915123456789');
  assert.equal(parsePhone('33612345678', '49').digits, '33612345678');
  assert.equal(parsePhone('7700 900123', '44').digits, '447700900123');
  assert.equal(parsePhone('07700 900123', '44').digits, '447700900123');
  assert.equal(parsePhone('4915123456789', '44').digits, '4915123456789');
  assert.equal(parsePhone('6 12 34 56 78', '33').digits, '33612345678');
  assert.equal(parsePhone('06 12 34 56 78', '33').digits, '33612345678');
  assert.equal(parsePhone('447700900123', '33').digits, '447700900123');
});

// =========================================================================
// R1 Important-2: CONNECT host:port 回退、app.on('login') details.pid 归属与 2048 FIFO 上限
// =========================================================================
test('R1 Important-2: swAuthTracker 支持 CONNECT host:port 回退与 2048 FIFO 上限，app.on(login) 优先按 pid 精确归属', () => {
  const proxyMod = loadFresh('src/proxy.js', { net: {}, safeStorage: fakeSafe, session: {} });
  const enc = (p) => proxyMod.encryptPassword(p);

  // 1) CONNECT 隧道 https://web.whatsapp.com:443/ 回退按归一化 host:port 匹配
  const tracker = proxyMod.createSwAuthTracker();
  tracker.onStart('a1', 10, 'https://web.whatsapp.com/sw-endpoint/v1');
  assert.deepEqual(tracker.ownersFor('https://web.whatsapp.com:443/'), ['a1'], 'CONNECT https://host:443/ 应回退按 host:port 命中');
  assert.deepEqual(tracker.ownersFor('web.whatsapp.com:443'), ['a1'], '裸 host:443 CONNECT 目标应命中');

  // 2) 容量硬上限 2048 FIFO 淘汰防内存泄漏
  const capped = proxyMod.createSwAuthTracker();
  for (let i = 1; i <= 2100; i += 1) {
    capped.onStart('a1', i, `https://host-${i}.example/p`);
  }
  assert.equal(capped.ownersFor('https://host-1.example/p').length, 0, '超出 2048 容量上限时最早记录必须按 FIFO 淘汰');
  assert.deepEqual(capped.ownersFor('https://host-2100.example/p'), ['a1'], '最新记录应保留');
  assert.equal(capped.size(), 2048, 'inflight Map 容量不得超过 2048');

  // 3) main.js app.on('login')：同网关多号并发同 URL，优先按 details.pid 匹配 webContents.getOSProcessId()
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const loginSource = mainSrc.slice(mainSrc.indexOf("app.on('login',"), mainSrc.indexOf('// ---------- 设置 ----------'));
  let loginFn;
  const swAuthTracker = proxyMod.createSwAuthTracker();
  swAuthTracker.onStart('1', 1, 'https://web.whatsapp.com/same');
  swAuthTracker.onStart('2', 2, 'https://web.whatsapp.com/same');
  const accounts = [
    { id: '1', mode: 'web', proxy: 'http://res-a@gw.proxy.example:9000', proxyPassword: enc('pa') },
    { id: '2', mode: 'web', proxy: 'http://res-b@gw.proxy.example:9000', proxyPassword: enc('pb') },
  ];
  const views = new Map([
    ['1', { webContents: { isDestroyed: () => false, getOSProcessId: () => 41001 } }],
    ['2', { webContents: { isDestroyed: () => false, getOSProcessId: () => 42002 } }],
  ]);
  vm.runInNewContext(loginSource, {
    app: { on: (_ev, fn) => { loginFn = fn; } },
    proxy: proxyMod,
    swAuthTracker,
    accounts,
    views,
    isLite: (a) => a.mode === 'lite',
    isParked: () => false,
    session: { fromPartition: () => ({}) },
  });
  let got = null;
  loginFn(
    { preventDefault() {} },
    null,
    { url: 'https://web.whatsapp.com/same', pid: 42002 },
    { isProxy: true, host: 'gw.proxy.example', port: 9000 },
    (...args) => { got = args; },
  );
  assert.deepEqual(got, ['res-b', 'pb'], '无 webContents 且同 URL 多号并发冲突时，必须优先按 details.pid 精确归属账号 2');

  // 已销毁的 webContents 不得抛异常
  views.set('1', { webContents: { isDestroyed: () => true, getOSProcessId: () => { throw new Error('destroyed'); } } });
  let got2 = null;
  loginFn(
    { preventDefault() {} },
    null,
    { url: 'https://web.whatsapp.com/same', pid: 42002 },
    { isProxy: true, host: 'gw.proxy.example', port: 9000 },
    (...args) => { got2 = args; },
  );
  assert.deepEqual(got2, ['res-b', 'pb']);
});

// =========================================================================
// R1 Nit-1: datadir tightenAcl 空用户名跳过 + pointer.dir 父目录软链校验
// =========================================================================
test('R1 Nit-1: datadir tightenAcl 空用户名不执行 icacls，resolve 拒绝软链父目录', () => {
  const dd = require('../src/datadir');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-r1-nit1-'));
  try {
    const aclCalls = [];
    const ok = dd.tightenAcl(tmp, { platform: 'win32', user: '', runAcl: (c, a) => aclCalls.push({ c, a }) });
    assert.equal(ok, false, '用户名为空时 tightenAcl 必须返回 false 防止锁死目录');
    assert.equal(aclCalls.length, 0, '用户名为空时绝不得调用 icacls /inheritance:r');

    // pointer.dir 的父目录为软链：必须拒绝并回退 C 盘
    const realParent = path.join(tmp, 'real-parent');
    const realData = path.join(realParent, 'data');
    fs.mkdirSync(realData, { recursive: true });
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(realData, dd.OWNER), JSON.stringify({ home }));
    const symParent = path.join(tmp, 'sym-parent');
    fs.symlinkSync(realParent, symParent);
    const pointedDir = path.join(symParent, 'data');
    fs.writeFileSync(path.join(home, dd.POINTER), JSON.stringify({ dir: pointedDir, cleanC: false }));

    const r = dd.resolve({ platform: 'win32', home, root: path.join(tmp, 'no-root') });
    assert.equal(r.dir, home, 'pointer.dir 父目录为软链时必须拒绝并回退 C 盘');
    assert.equal(r.fallback, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// R1 Nit-2: src/mcp/open-chat.js REASONS 补 locked 映射文案
// =========================================================================
test('R1 Nit-2: open-chat.js 遇到 locked 原因返回聊天已锁定文案而非 no_chat', async () => {
  const { registerOpenChatTool } = require('../src/mcp/open-chat');
  let handler = null;
  const fakeServer = { registerTool: (_name, _meta, fn) => { handler = fn; return {}; } };
  registerOpenChatTool(fakeServer, {
    listAccounts: () => [{ id: 'w1', name: 'DE', mode: 'web' }],
    checkLogin: async () => 'logged_in',
    openChat: async () => ({ result: 'failed', reason: 'locked' }),
  }, {
    log: { record: () => {} },
    sessionInfo: () => ({ session: 's1', client: 'c' }),
  });
  const res = await handler({ id: 'w1', phone: '+49 151 23456789' }, {});
  assert.equal(res.isError, true);
  assert.equal(res.content[0].text, 'WAswitch 聊天已锁定。', `locked 应返回专用提示而非 no_chat，实际：${res.content[0].text}`);
});
