// CRM 本机队列的 purged 水位（src/crm/queue.js）：水位只清 purge 以前的数据。
// 号被清除后又重新开启、补传最近 30 天的单聊：没传完的（没网、对方还不是客户先留着的）重启后不能被水位删掉；
// purge 以前改名的 .bad-* 仍然不能把旧私聊带回来。用假时钟，不等真时间。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CrmQueue } = require('../src/crm/queue');

const HOUR = 3600 * 1000;
const PEER = '4915112345678';
const noTimers = { setTimeout: () => null, clearTimeout: () => {} };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-queue-purge-'));
  const clock = { t: 1_700_000_000_000 };
  let readable = true; // 系统能不能加密（模拟启动早期 safeStorage 还没准备好）
  const safe = {
    isEncryptionAvailable: () => readable,
    encryptString: (s) => Buffer.from(`enc:${s}`),
    decryptString: (b) => {
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('cannot decrypt');
      return s.slice(4);
    },
  };
  const open = () => new CrmQueue({ dir, safeStorage: safe, now: () => clock.t, timers: noTimers });
  const file = path.join(dir, 'crm-queue.bin');
  const readFile = () => JSON.parse(fs.readFileSync(file).toString().slice(4));
  const writeFile = (data) => fs.writeFileSync(file, Buffer.from(`enc:${JSON.stringify(data)}`));
  return { dir, clock, open, file, readFile, writeFile, setReadable: (v) => { readable = v; }, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const texts = (list) => list.map((x) => x.text);
const msg = (mid, at, text) => ({ mid, peer: PEER, at, text });

test('清除后重新开启：补传的历史消息（早于水位）重启后还在，不再补传', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    q.add('1', msg('AAAAAAAAAAA1', env.clock.t + 1000, 'before purge'));
    q.saveNow();

    env.clock.t += 10_000;
    const purgedAt = env.clock.t;
    q.purge('1');

    env.clock.t += 60_000;
    const since = q.enable('1');
    assert.ok(since > purgedAt, '重新开启的开始时间晚于水位');
    assert.ok(q.add('1', msg('BBBBBBBBBBB1', purgedAt - 5 * HOUR, 'history 5h'), { backfill: true }));
    assert.ok(q.add('1', msg('BBBBBBBBBBB2', purgedAt - 20 * 24 * HOUR, 'history 20d'), { backfill: true }));
    assert.ok(q.add('1', msg('CCCCCCCCCCC1', env.clock.t, 'new msg')));
    // 来财说“对方还不是客户”：留到 held
    const [first] = q.peek('1', 1);
    q.settle('1', [{ h: first.h, status: 'held' }]);
    q.markBackfilled('1');
    q.saveNow();
    assert.equal(env.readFile().purged['1'], purgedAt, '重新开启不清 purged 水位');

    for (let i = 0; i < 2; i++) {
      q = env.open();
      const a = q.load().get('1');
      assert.ok(a, `第 ${i + 1} 次重启：号还开着`);
      assert.deepEqual(texts(a.held), ['history 20d'], `第 ${i + 1} 次重启：先留着的历史消息还在`);
      assert.deepEqual(texts(a.items), ['history 5h', 'new msg'], `第 ${i + 1} 次重启：待发的历史消息还在`);
      assert.equal(a.since, since);
      assert.equal(q.needsBackfill('1'), false, '补传过的标记还在');
      assert.equal(q.add('1', msg('BBBBBBBBBBB1', purgedAt - 5 * HOUR, 'history 5h'), { backfill: true }), false, '去重表还在');
      q.saveNow();
    }
    // 清除前的那条始终不回来
    assert.ok(!texts(env.open().peek('1')).includes('before purge'));
  } finally { env.done(); }
});

test('enable 的开始时间至少是水位 + 1（时钟没走或往回拨）', () => {
  const env = setup();
  try {
    const q = env.open();
    q.enable('1');
    const purgedAt = env.clock.t;
    q.purge('1');
    assert.equal(q.enable('1'), purgedAt + 1, '同一毫秒重新开启');
    q.purge('1');
    env.clock.t -= HOUR; // 系统时间被往回调
    assert.equal(q.enable('1'), purgedAt + 1, '时钟往回拨');
    // 没清除过的号照常用现在的时间
    assert.equal(q.enable('2'), env.clock.t);
  } finally { env.done(); }
});

test('主文件里清除前的旧记录（老版本合并出来的 since = 水位）：号没开着就丢掉', () => {
  const env = setup();
  try {
    const purgedAt = env.clock.t - HOUR;
    const old = (mid, at, text) => ({ h: mid, k: mid, peer: PEER, out: false, at, approx: false, text });
    env.writeFile({
      v: 1,
      accs: { 1: { since: purgedAt, items: [old('h1', purgedAt - 1000, 'pre'), old('h2', purgedAt + 1000, 'post')], held: [], seen: ['h1', 'h2'], skipped: 0, notime: 0, backfilled: true } },
      purged: { 1: purgedAt },
    });
    const q = env.open();
    assert.equal(q.load().has('1'), false);
  } finally { env.done(); }
});

test('能加密之前在内存里清除又重新开启：文件里的旧记录不并回，补传标记和去重表不复活', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    q.add('1', msg('AAAAAAAAAAA1', env.clock.t + 10, 'old private'));
    q.add('1', msg('HHHHHHHHHHH1', env.clock.t - 5 * HOUR, 'history'), { backfill: true });
    q.markBackfilled('1');
    const hist = q.peek('1').find((x) => x.text === 'history');
    q.ack('1', [hist.h]); // 传掉了，去重表里还有它
    q.saveNow();

    env.clock.t += HOUR;
    env.setReadable(false); // 启动早期系统还不能加密：文件原样留着
    q = env.open();
    q.load();
    q.purge('1');
    const purgedAt = env.clock.t;
    env.clock.t += 60_000;
    q.enable('1');
    assert.equal(q.needsBackfill('1'), true);

    env.setReadable(true);
    q.sweep(); // 能加密了：读文件，和内存里的并在一起
    assert.equal(q.needsBackfill('1'), true, '清除前的补传标记不并回');
    assert.deepEqual(texts(q.peek('1')), [], '清除前的消息不并回');
    assert.ok(q.since('1') > purgedAt);
    assert.equal(q.add('1', msg('HHHHHHHHHHH1', purgedAt - 6 * HOUR, 'history'), { backfill: true }), true, '历史消息能重新补传');
    q.markBackfilled('1');
    q.saveNow();

    q = env.open();
    assert.deepEqual(texts(q.peek('1')), ['history'], '重启后补传的还在');
    assert.equal(q.needsBackfill('1'), false);
    assert.equal(env.readFile().purged['1'], purgedAt, '水位还在');
  } finally { env.done(); }
});

test('重新开启后才改名的 .bad-*：里面补传的历史消息并回来，重启后还在', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    q.enable('2');
    q.saveNow();
    env.clock.t += 10_000;
    const purgedAt = env.clock.t;
    q.purge('1');
    env.clock.t += 60_000;
    q.enable('1');
    q.add('1', msg('BBBBBBBBBBB1', purgedAt - 5 * HOUR, 'history'), { backfill: true });
    q.markBackfilled('1');
    q.saveNow();
    env.clock.t += 60_000;
    fs.renameSync(env.file, `${env.file}.bad-${env.clock.t}`); // 解不开，改名留着

    env.clock.t += 60_000;
    q = env.open();
    q.load();
    q.enable('1');
    q.enable('2');
    q.saveNow();
    env.clock.t += 31 * 60 * 1000;
    q.checkBad(true);
    assert.deepEqual(texts(q.peek('1')), ['history'], '重新开启后的记录整个并回');
    assert.equal(q.needsBackfill('1'), false);
    q.saveNow();

    q = env.open();
    assert.deepEqual(texts(q.peek('1')), ['history'], '重启后还在');
  } finally { env.done(); }
});

test('重新开启后又被清除（改成私人号）：之前改名的 .bad-* 不复活，重启后也不复活', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    q.enable('2');
    q.saveNow();
    env.clock.t += 10_000;
    const firstPurge = env.clock.t;
    q.purge('1');
    env.clock.t += 60_000;
    q.enable('1');
    q.add('1', msg('BBBBBBBBBBB1', firstPurge - 5 * HOUR, 'history private'), { backfill: true });
    q.add('1', msg('CCCCCCCCCCC1', env.clock.t, 'new private'));
    q.saveNow();
    env.clock.t += 60_000;
    fs.renameSync(env.file, `${env.file}.bad-${env.clock.t}`);

    env.clock.t += 60_000;
    q = env.open();
    q.load();
    q.enable('1');
    q.enable('2');
    q.saveNow();
    env.clock.t += 60_000;
    q.purge('1'); // 第二次清除
    env.clock.t += 31 * 60 * 1000;
    q.checkBad(true);
    assert.equal(q.stats('1').on, false, '第二次清除后不复活');
    assert.deepEqual(q.peek('1'), []);

    q = env.open();
    q.load();
    q.checkBad(true);
    assert.equal(q.stats('1').on, false, '重启后也不复活');
  } finally { env.done(); }
});

test('.bad-* 文件：清除前改名的不复活旧私聊；清除后改名的旧记录只并水位之后的，重启后还在', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    q.add('1', msg('OLDOLDOLD001', env.clock.t + 1000, 'private old'));
    q.saveNow();
    const preBad = path.join(env.dir, `crm-queue.bin.bad-${env.clock.t + 2000}`);
    fs.renameSync(env.file, preBad);

    env.clock.t += 10_000;
    const purgedAt = env.clock.t;
    q = env.open();
    q.enable('1');
    q.purge('1');

    // 重新开启、补传
    env.clock.t += 60_000;
    q.enable('1');
    q.add('1', msg('HISTHIST0001', purgedAt - HOUR, 'history'), { backfill: true });
    q.saveNow();
    q.checkBad(true);
    const items = texts(q.peek('1'));
    assert.ok(!items.includes('private old'), '清除前改名的 .bad-* 不带回旧私聊');
    assert.deepEqual(items, ['history']);

    // 清除后才改名的 .bad-*，里面是清除前开的旧记录（since 早于水位）
    env.clock.t += 31 * 60 * 1000;
    const old = (mid, at, text) => ({ h: mid, k: mid, peer: PEER, out: false, at, approx: false, text });
    const postBad = path.join(env.dir, `crm-queue.bin.bad-${env.clock.t}`);
    fs.writeFileSync(postBad, Buffer.from(`enc:${JSON.stringify({ v: 1, accs: { 1: { since: purgedAt - HOUR, items: [old('x1', purgedAt - 10, 'stale pre'), old('x2', purgedAt + 10, 'stale post')], held: [], seen: ['x1', 'x2'], skipped: 0, notime: 0, backfilled: true } } })}`));
    q.checkBad(true);
    assert.deepEqual(texts(q.peek('1')), ['history', 'stale post'], '只并水位之后的');
    assert.ok(q.since('1') > purgedAt);
    q.saveNow();

    q = env.open();
    q.load();
    q.checkBad(true);
    assert.deepEqual(texts(q.peek('1')), ['history', 'stale post'], '重启后还在，旧私聊仍不回来');
  } finally { env.done(); }
});

test('没重新开启的号：清除后改名的 .bad-* 里清除前的旧记录不复活', () => {
  const env = setup();
  try {
    let q = env.open();
    q.enable('1');
    env.clock.t += 1000;
    const purgedAt = env.clock.t;
    q.purge('1');
    q.enable('2'); // 留一个别的号，文件不会被删
    q.saveNow();
    env.clock.t += 60_000;
    const old = (mid, at, text) => ({ h: mid, k: mid, peer: PEER, out: false, at, approx: false, text });
    fs.writeFileSync(path.join(env.dir, `crm-queue.bin.bad-${env.clock.t}`), Buffer.from(`enc:${JSON.stringify({ v: 1, accs: { 1: { since: purgedAt - HOUR, items: [old('x2', purgedAt + 10, 'stale post')], held: [], seen: ['x2'], skipped: 0, notime: 0, backfilled: true } } })}`));
    q = env.open();
    q.load();
    q.checkBad(true);
    assert.equal(q.stats('1').on, false);
  } finally { env.done(); }
});
