// 「待回复」每行中文意思（src/unreplied-tr.js）与客户当地时间（zoneForEntry / setDigits）及静态红线自检。
// 用法：node scripts/check-unreplied-tr.js（亦挂载在 scripts/check-unreplied.js 末尾）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Unreplied, createUnrepliedOpener } = require('../src/unreplied');
const { UnrepliedTr, textForTr, needsTr, zoneForEntry, THRESHOLD_MS, WINDOW_MS } = require('../src/unreplied-tr');

const MIN = 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const runPromise = (async () => {
  // ---- 1) needsTr & textForTr 矩阵 ----
  const skipCases = [
    '',
    '   ',
    '好的，明天发',
    '12:30',
    '👍👍',
    '[图片]',
    '[视频]',
    '[语音]',
    'Photo',
    'Video',
    'Voice message',
    'typing…',
    'typing...',
    '正在输入…',
    '正在输入...',
    'https://x.co/a',
    'www.example.com/price',
    'buyer@example.com',
    'https://x.co/a buyer@example.com',
  ];
  for (const s of skipCases) {
    assert.strictEqual(needsTr(s), false, `不应翻译：${JSON.stringify(s)}`);
    assert.strictEqual(textForTr(s), '', `textForTr 应为空：${JSON.stringify(s)}`);
  }
  assert.strictEqual(needsTr('How much for 100 pcs?'), true, '英文询价应翻译');
  assert.strictEqual(textForTr('How much for 100 pcs?'), 'How much for 100 pcs?');
  assert.strictEqual(needsTr('[图片] how much?'), true, '轻量号媒体带外文说明应翻译');
  assert.strictEqual(textForTr('[图片] how much?'), 'how much?', '应剥离 [图片] 前缀只翻说明文字');
  assert.strictEqual(needsTr('[文件] price list for 0.07 C curl'), true);
  assert.strictEqual(textForTr('[文件] price list for 0.07 C curl'), 'price list for 0.07 C curl');

  // ---- 2) 去重（同号同句不重翻、切走再回不重翻、异号同句单独 key、轻量号前缀剥离复用） ----
  {
    let now = Date.UTC(2026, 10, 18, 10, 0);
    let vis = true;
    const calls = [];
    let changes = 0;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => vis,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (text) => { calls.push(text); return { text: `译:${text}` }; },
      onChange: () => { changes += 1; },
    });
    const r1 = { accountId: 'a1', key: 'Emma', kind: 'reply', since: now - 40 * MIN, last: 'How much for 100 pcs?' };
    tr.want([r1]);
    assert.strictEqual(await tr.tick(), true);
    assert.deepStrictEqual(calls, ['How much for 100 pcs?']);
    assert.strictEqual(tr.zhOf('a1', 'How much for 100 pcs?'), '译:How much for 100 pcs?');
    assert.strictEqual(changes, 1);

    // 同号同句再来一轮 + 切走再回来：不再调 translate
    tr.want([r1]);
    assert.strictEqual(await tr.tick(), false);
    vis = false;
    tr.want([r1]);
    assert.strictEqual(await tr.tick(), false);
    vis = true;
    tr.want([r1]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls.length, 1, '同号同句切走再回不重翻');

    // 不同账号同句：单独 key，应翻一次
    const r2 = { accountId: 'a2', key: 'Emma', kind: 'reply', since: now - 40 * MIN, last: 'How much for 100 pcs?' };
    tr.want([r1, r2]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(calls.length, 2, '另一个号的同句应单独翻译');
    assert.strictEqual(tr.zhOf('a2', 'How much for 100 pcs?'), '译:How much for 100 pcs?');

    // 轻量号媒体说明只翻说明部分，zhOf 传原始带前缀文本可直接命中
    const r3 = { accountId: 'a1', key: '49151@s.whatsapp.net', kind: 'reply', since: now - 45 * MIN, last: '[图片] how much?' };
    tr.want([r3]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(calls[2], 'how much?');
    assert.strictEqual(tr.zhOf('a1', '[图片] how much?'), '译:how much?');

    // 正在输入占位：不调 translate 且不进失败表
    tr.want([{ accountId: 'a1', key: 'Typing', kind: 'reply', since: now - 45 * MIN, last: 'typing…' }]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(tr.fails.size, 0, '正在输入占位不缓存成失败');
  }

  // ---- 3) 并发上限 1 + 10 分钟 20 条 + 当天 150 条 ----
  {
    let now = Date.UTC(2026, 10, 18, 8, 0);
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = [];
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (text) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const d = deferred();
        gates.push({ d, text });
        const out = await d.promise;
        inFlight -= 1;
        return out;
      },
    });
    const rows15 = Array.from({ length: 15 }, (_, i) => ({
      accountId: 'a1', key: `c${i}`, kind: 'reply', since: now - 45 * MIN, last: `Price for item ${i}?`,
    }));
    tr.want(rows15);
    const p1 = tr.tick();
    const p2 = tr.tick();
    const p3 = tr.tick();
    assert.strictEqual(await p2, false, '并发时第二次 tick 必须被挡住');
    assert.strictEqual(await p3, false, '并发时第三次 tick 必须被挡住');
    assert.strictEqual(maxInFlight, 1, '在途请求任何时候不得超过 1');
    assert.strictEqual(gates.length, 1);
    gates.shift().d.resolve({ text: '第 0 条译文' });
    assert.strictEqual(await p1, true);
    tr.clear();

    // 10 分钟最多 20 条，当天最多 150 条
    let totalCalls = 0;
    const tr2 = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (text) => { totalCalls += 1; return { text: `中:${text}` }; },
    });
    const mkRows = (offset, n) => Array.from({ length: n }, (_, i) => ({
      accountId: 'a1', key: `k${offset + i}`, kind: 'reply', since: now - 45 * MIN, last: `Hello order ${offset + i}`,
    }));
    tr2.want(mkRows(0, 25));
    for (let i = 0; i < 25; i++) await tr2.tick();
    assert.strictEqual(totalCalls, 20, `10 分钟内最多 20 条，实际 ${totalCalls}`);

    // 推进 10 分钟窗口，跑满当天 150 条
    let batch = 1;
    while (totalCalls < 150 && batch < 20) {
      now += WINDOW_MS + 1000;
      tr2.want(mkRows(batch * 25, 25));
      for (let i = 0; i < 25; i++) await tr2.tick();
      batch += 1;
    }
    assert.strictEqual(totalCalls, 150, `当天最多 150 条，实际 ${totalCalls}`);
    // 再推进 10 分钟（仍是同一天）：应仍为 150
    now += WINDOW_MS + 1000;
    tr2.want(mkRows(900, 5));
    assert.strictEqual(await tr2.tick(), false, '超过当天 150 条后同一天不得再发');
    assert.strictEqual(totalCalls, 150);

    // 跨到第二天：配额重置
    now += DAY;
    tr2.want([{ accountId: 'a1', key: 'nextday', kind: 'reply', since: now - 45 * MIN, last: 'Good morning new day' }]);
    assert.strictEqual(await tr2.tick(), true, '次日应重置当天限额');
    assert.strictEqual(totalCalls, 151);
  }

  // ---- 4) 失败退避：network [2, 10, 30] 最多 3 次；quota 冷却 10 分钟清空 want；busy 不算失败 ----
  {
    let now = Date.UTC(2026, 10, 18, 12, 0);
    let mode = 'busy';
    let calls = 0;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async () => {
        calls += 1;
        if (mode === 'busy') return { error: '忙', kind: 'busy' };
        if (mode === 'network') return { error: '断网', kind: 'network' };
        if (mode === 'quota') return { error: '额度用完', kind: 'quota' };
        return { text: '好的' };
      },
    });
    const row = { accountId: 'a1', key: 'Hans', kind: 'reply', since: now - 45 * MIN, last: 'Can you ship today?' };
    tr.want([row]);
    // busy 不算失败，下一次 tick 立即重试
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 1);
    assert.strictEqual(tr.fails.size, 0, 'busy 不记入失败次数');

    // 切到 network：第 1 次失败 -> 2 分钟内不再发
    mode = 'network';
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 2);
    now += 1 * MIN;
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 2, '2 分钟内应处于退避');

    // 2 分钟后第 2 次失败 -> 10 分钟内不再发
    now += 1 * MIN;
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 3);
    now += 9 * MIN;
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 3, '第 2 次失败后 10 分钟内应处于退避');

    // 10 分钟后第 3 次失败 -> 满 3 次永久放弃本句
    now += 1 * MIN;
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 4);
    now += 60 * MIN;
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 4, '失败 3 次后本轮运行不再翻这句');

    // quota -> 冷却 10 分钟并清空 want
    mode = 'quota';
    const row2 = { accountId: 'a1', key: 'Clara', kind: 'reply', since: now - 45 * MIN, last: 'Send invoice please' };
    tr.want([row2]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 5);
    // 冷却期间即使重新 want 也不发
    now += 5 * MIN;
    tr.want([row2]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 5, 'quota 冷却 10 分钟内零调用');
    // 过 10 分钟恢复
    now += 5 * MIN;
    mode = 'ok';
    tr.want([row2]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(calls, 6);
    assert.strictEqual(tr.zhOf('a1', 'Send invoice please'), '好的');
  }

  // ---- 5) 锁屏：locked 为真零调用；await 期间切锁丢弃结果不进缓存 ----
  {
    let now = Date.UTC(2026, 10, 18, 13, 0);
    let isLocked = true;
    let calls = 0;
    let changes = 0;
    let gate = null;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => isLocked,
      translate: async () => { calls += 1; gate = deferred(); return gate.promise; },
      onChange: () => { changes += 1; },
    });
    const row = { accountId: 'a1', key: 'LockTest', kind: 'reply', since: now - 45 * MIN, last: 'Need tracking number' };
    tr.want([row]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 0, 'locked 为真时零调用');

    // 解锁发起请求，在途切回锁屏 -> 回来丢弃且不入缓存
    isLocked = false;
    const p = tr.tick();
    assert.strictEqual(calls, 1);
    isLocked = true;
    gate.resolve({ text: '需要物流单号' });
    assert.strictEqual(await p, false);
    assert.strictEqual(tr.zhOf('a1', 'Need tracking number'), '', 'await 期间锁屏必须丢弃结果');
    assert.strictEqual(changes, 0);
  }

  // ---- 6) 换人 clear()：清空缓存、调用 cancel()、在途结果因 gen 丢弃 ----
  {
    let now = Date.UTC(2026, 10, 18, 14, 0);
    let cancelCalls = 0;
    let changes = 0;
    let gate = null;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (t) => {
        if (t === 'Seed message') return { text: '种子译文' };
        gate = deferred();
        return gate.promise;
      },
      cancel: () => { cancelCalls += 1; return true; },
      onChange: () => { changes += 1; },
    });
    const rSeed = { accountId: 'a1', key: 'Seed', kind: 'reply', since: now - 45 * MIN, last: 'Seed message' };
    const rFly = { accountId: 'a1', key: 'Fly', kind: 'reply', since: now - 45 * MIN, last: 'In flight message' };
    tr.want([rSeed, rFly]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(tr.zhOf('a1', 'Seed message'), '种子译文');

    const pFly = tr.tick();
    assert(gate, '第二条已在途');
    tr.clear();
    assert.strictEqual(cancelCalls, 1, 'clear() 必须调 cancel()');
    assert.strictEqual(tr.zhOf('a1', 'Seed message'), '', 'clear() 必须清空已有缓存');
    gate.resolve({ text: '旧员工译文' });
    assert.strictEqual(await pFly, false);
    assert.strictEqual(tr.zhOf('a1', 'In flight message'), '', 'clear() 前发出的在途结果必须因 gen 丢弃');
    assert.strictEqual(changes, 1);
  }

  // ---- 7) dropAccount('a1') 只清 a1，不影响 a2 ----
  {
    let now = Date.UTC(2026, 10, 18, 15, 0);
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (t) => ({ text: `中:${t}` }),
    });
    tr.want([
      { accountId: 'a1', key: 'c1', kind: 'reply', since: now - 45 * MIN, last: 'Hello from a1' },
      { accountId: 'a2', key: 'c2', kind: 'reply', since: now - 45 * MIN, last: 'Hello from a2' },
    ]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(tr.zhOf('a1', 'Hello from a1'), '中:Hello from a1');
    assert.strictEqual(tr.zhOf('a2', 'Hello from a2'), '中:Hello from a2');
    tr.dropAccount('a1');
    assert.strictEqual(tr.zhOf('a1', 'Hello from a1'), '', 'dropAccount 应清空 a1');
    assert.strictEqual(tr.zhOf('a2', 'Hello from a2'), '中:Hello from a2', 'dropAccount 不得影响 a2');
  }

  // ---- 8) 不满 30 分钟不翻、纯手动项不翻、待回复+手动合并行翻 ----
  {
    let now = Date.UTC(2026, 10, 18, 16, 0);
    const seen = [];
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async (t) => { seen.push(t); return { text: `中:${t}` }; },
    });
    tr.want([
      { accountId: 'a1', key: 'Fresh', kind: 'reply', since: now - (THRESHOLD_MS - 60000), last: 'Too fresh message' },
      { accountId: 'a1', key: 'ManualOnly', kind: 'todo', manual: true, since: now - 60 * MIN, what: '稍后跟进' },
      { accountId: 'a1', key: 'Merged', kind: 'reply', manual: true, since: now - 45 * MIN, last: 'Please confirm delivery date', what: '稍后跟进' },
    ]);
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(await tr.tick(), false);
    assert.deepStrictEqual(seen, ['Please confirm delivery date'], '只翻满 30 分钟且带 last 的回复/合并行');
  }

  // ---- 9) visible() 为假零调用 ----
  {
    let now = Date.UTC(2026, 10, 18, 17, 0);
    let calls = 0;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => false,
      idle: () => true,
      cloud: () => true,
      locked: () => false,
      translate: async () => { calls += 1; return { text: '不应该' }; },
    });
    tr.want([{ accountId: 'a1', key: 'Hidden', kind: 'reply', since: now - 45 * MIN, last: 'Are you there?' }]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 0, '不在待回复页/不可见时零调用');
  }

  // ---- 10) cloud() 为假零调用（不记失败） ----
  {
    let now = Date.UTC(2026, 10, 18, 18, 0);
    let loggedIn = false;
    let calls = 0;
    const tr = new UnrepliedTr({
      now: () => now,
      visible: () => true,
      idle: () => true,
      cloud: () => loggedIn,
      locked: () => false,
      translate: async () => { calls += 1; return { text: '登录后翻' }; },
    });
    tr.want([{ accountId: 'a1', key: 'Cloud', kind: 'reply', since: now - 45 * MIN, last: 'Send catalog' }]);
    assert.strictEqual(await tr.tick(), false);
    assert.strictEqual(calls, 0, '未登录团队云端时零调用');
    assert.strictEqual(tr.fails.size, 0, '未登录时不记失败');
    loggedIn = true;
    assert.strictEqual(await tr.tick(), true);
    assert.strictEqual(calls, 1);
    assert.strictEqual(tr.zhOf('a1', 'Send catalog'), '登录后翻');
  }

  // ---- 11) zoneForEntry + 号码不出主进程 + setDigits 只补不改 + 可信回填 ----
  {
    const zPhoneName = zoneForEntry(null, null, { lite: false, accId: 'a1', key: '+49 151 2345678', name: '+49 151 2345678', customers: [] });
    assert(zPhoneName && zPhoneName.tz === 'Europe/Berlin', `号码当名字应出柏林时区：${JSON.stringify(zPhoneName)}`);

    const zLite = zoneForEntry(null, null, { lite: true, accId: 'l1', key: '4915112345678@s.whatsapp.net', name: 'Lena Fischer', customers: [] });
    assert(zLite && zLite.tz === 'Europe/Berlin', `轻量号 jid 应出柏林时区：${JSON.stringify(zLite)}`);

    const zLid = zoneForEntry({ jid: '123456789012345@lid' }, null, { lite: true, accId: 'l1', key: '123456789012345@lid', name: 'Secret Contact', customers: [] });
    assert.strictEqual(zLid, null, '@lid 无 digits 应返回 null');

    const zGroup = zoneForEntry({ jid: '120363012345678901@g.us', digits: '4915112345678' }, null, { lite: true, accId: 'l1', key: '120363012345678901@g.us', name: 'Team', customers: [] });
    assert.strictEqual(zGroup, null, '群聊 @g.us 应返回 null');

    const zCust = zoneForEntry(null, null, {
      lite: false, accId: 'a1', key: 'Emily Carter', name: 'Emily Carter',
      customers: [{ accountId: 'a1', name: 'Emily Carter', phone: '+1 212 555 0199' }],
    });
    assert(zCust && zCust.tz === 'America/New_York', `客户名单同名电话应出纽约时区：${JSON.stringify(zCust)}`);

    const zTodoDigits = zoneForEntry(null, { digits: '33612345678', name: 'Sophie' }, { lite: false, accId: 'a1', key: 'Sophie', name: 'Sophie', customers: [] });
    assert(zTodoDigits && zTodoDigits.tz === 'Europe/Paris', `手动项 digits 应出巴黎时区：${JSON.stringify(zTodoDigits)}`);

    for (const z of [zPhoneName, zLite, zCust, zTodoDigits]) {
      const json = JSON.stringify(z);
      assert(!/\d{7,}/.test(json), `输出 JSON 严禁包含号码：${json}`);
      assert.deepStrictEqual(Object.keys(z).sort(), ['approx', 'place', 'tz'], `只允许返回 tz/place/approx：${json}`);
    }

    // setDigits：只补不改，格式不对拒绝
    let now = Date.UTC(2026, 10, 18, 15, 0);
    let saves = 0;
    const store = new Unreplied({ now: () => now, load: () => null, save: () => { saves += 1; } });
    store.ingestWeb('w1', [
      { name: 'Sophie Martin', out: false, age: 60, time: '14:00', unread: 1, is_group: false, muted: false, pinned: false, sender: false },
      { name: 'Replied A', out: true, age: 5, time: '14:55', unread: 0, is_group: false, muted: false, pinned: false, sender: false },
    ], { atTop: true });
    saves = 0;
    assert.strictEqual(store.setDigits('w1', 'Sophie Martin', '12345'), false, '过短号码应拒绝');
    assert.strictEqual(store.setDigits('w1', 'Sophie Martin', '+33612345678'), false, '带加号非纯数字应拒绝');
    assert.strictEqual(store.setDigits('w1', 'Sophie Martin', '1234567890123456'), false, '超 15 位应拒绝');
    assert.strictEqual(saves, 0);
    assert.strictEqual(store.setDigits('w1', 'Sophie Martin', '33612345678'), true, '合法 7-15 位应补全');
    assert.strictEqual(store.get('w1', 'Sophie Martin').digits, '33612345678');
    assert.strictEqual(saves, 1);
    assert.strictEqual(store.setDigits('w1', 'Sophie Martin', '4915112345678'), false, '已有 digits 不得覆盖');
    assert.strictEqual(store.get('w1', 'Sophie Martin').digits, '33612345678');
    assert.strictEqual(saves, 1);

    // createUnrepliedOpener：可信来源回填，why:'name' 绝不回填
    store.ingestWeb('w1', [
      { name: 'ByName', out: false, age: 60, time: '14:00', unread: 1, is_group: false, muted: false, pinned: false, sender: false },
      { name: 'ByLid', out: false, age: 60, time: '14:00', unread: 1, is_group: false, muted: false, pinned: false, sender: false },
      { name: 'Replied A', out: true, age: 5, time: '14:55', unread: 0, is_group: false, muted: false, pinned: false, sender: false },
    ], { atTop: true });
    let lookupRes = { digits: '491511111111', why: 'name' };
    const opener = createUnrepliedOpener({
      store: () => store,
      findAcc: () => ({ id: 'w1', mode: 'web' }),
      isLite: () => false,
      locked: () => false,
      webContents: () => ({}),
      waPage: {
        readChatPeer: async () => ({ title: 'Other', chat: '' }),
        lookupPeerPhone: async () => lookupRes,
        composeState: async () => ({ box: true, empty: true }),
      },
      activate: async () => {},
      liteOpen: () => {},
      openNumber: async () => ({ result: 'opened' }),
    });
    await opener.open('w1', 'ByName');
    assert.strictEqual(store.get('w1', 'ByName').digits, undefined, 'why === "name" 严禁回填');
    lookupRes = { digits: '491522222222', why: 'lid:contact' };
    await opener.open('w1', 'ByLid');
    assert.strictEqual(store.get('w1', 'ByLid').digits, '491522222222', '可信来源 lid: 应被动回填');
  }

  // ---- 12) 静态红线检查 ----
  {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const mainSrc = read('src/main.js');
    const urTrSrc = read('src/unreplied-tr.js');
    const shellSrc = read('src/shell/shell.js');

    // main.js 生命周期清理点检查
    const sliceBetween = (src, startMarker, endMarker) => {
      const i = src.indexOf(startMarker);
      assert(i !== -1, `未找到 ${startMarker}`);
      const j = endMarker ? src.indexOf(endMarker, i + startMarker.length) : i + 1200;
      assert(j > i, `未找到 ${endMarker}`);
      return src.slice(i, j);
    };
    assert(sliceBetween(mainSrc, 'personChanged: () => {', 'onTokenGone:').includes('urTr.clear('), 'personChanged 必须调 urTr.clear()');
    assert(sliceBetween(mainSrc, 'onTokenGone: () => {', 'onUpgradeRequired').includes('urTr.clear('), 'onTokenGone 必须调 urTr.clear()');
    assert(sliceBetween(mainSrc, "handleShell('team:logout'", "onShell('team:later'").includes('urTr.clear('), 'team:logout 必须调 urTr.clear()');
    assert(sliceBetween(mainSrc, 'async function checkLoginLock()', 'console.log(\'已登录').includes('urTr.clear('), 'checkLoginLock 锁上分支必须调 urTr.clear()');
    assert(sliceBetween(mainSrc, 'function parkAccount(acc)', 'async function unparkAccount').includes('urTr.dropAccount('), 'parkAccount 必须调 urTr.dropAccount()');
    assert(sliceBetween(mainSrc, 'async function removeAccount(', 'app.on(\'login\'').includes('urTr.dropAccount('), 'removeAccount 必须调 urTr.dropAccount()');

    // pushState unreplied 块：zh / zone 仅在 !priv 分支，且带沙盒守卫
    const psBlock = sliceBetween(mainSrc, 'unreplied: (() => {', 'openHistory:');
    assert(psBlock.includes('priv ? [] :'), 'pushState unreplied 块必须用 priv 挡住 list');
    assert(psBlock.includes('typeof urTr') && psBlock.includes('typeof urZoneMemoGet'), 'pushState 必须保护沙盒未注入的 urTr / urZoneMemoGet');
    assert(psBlock.includes('zh') && psBlock.includes('zone'), 'pushState unreplied 块应附带 zh 与 zone');

    // unreplied-tr.js 严禁落盘、严禁依赖 electron/trstore/outcache/fs、严禁打日志泄露原文
    assert(!/trstore/i.test(urTrSrc), 'unreplied-tr.js 严禁引用 trstore');
    assert(!/outcache/i.test(urTrSrc), 'unreplied-tr.js 严禁引用 outcache');
    assert(!/require\(['"]fs['"]\)/.test(urTrSrc), 'unreplied-tr.js 严禁引用 fs');
    assert(!/require\(['"]electron['"]\)/.test(urTrSrc), 'unreplied-tr.js 严禁引用 electron');
    assert(!/console\.log\s*\(/.test(urTrSrc), 'unreplied-tr.js 严禁 console.log');

    // 新消息弹窗文件零污染
    for (const rel of ['src/notify.js', 'src/popup.js', 'src/popup-queue.js', 'src/notify-text.js']) {
      const s = read(rel);
      assert(!/unreplied-tr|urTr\b/.test(s), `${rel} 不得引用 unreplied-tr/urTr`);
    }

    // shell.js urRows / urPatch 严禁 innerHTML
    const urUiBlock = sliceBetween(shellSrc, 'function urRows(', 'function unrepliedPage()');
    assert(!/innerHTML/.test(urUiBlock), 'shell.js 待回复渲染块严禁使用 innerHTML');
    const urPatchIdx = shellSrc.indexOf('function urPatch(');
    assert(urPatchIdx !== -1, 'shell.js 必须实现 urPatch 原地补丁函数');
    const urPatchBlock = shellSrc.slice(urPatchIdx, urPatchIdx + 600);
    assert(!/innerHTML/.test(urPatchBlock), 'shell.js urPatch 严禁使用 innerHTML');
  }

  console.log('check-unreplied-tr: ok');
})();
runPromise.catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
module.exports = runPromise;
