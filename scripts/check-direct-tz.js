// 直连网页号的时区跟着系统代理出口走；代理号、轻量号不动。出口要连续两次一样才改。
// 走代理的网页号：出口巡检测到的出口时区变了，隔一会儿再测一次一样才跟着改（createProxyTz）。
const assert = require('node:assert/strict');
const { createDirectTz, createProxyTz } = require('../src/direct-tz');

(async () => {
  const fp = (region) => ({ region });
  const accs = [
    { id: 'a', name: 'Emma', proxy: '', mode: 'web', fingerprint: fp('US_W') },
    { id: 'b', name: 'Lukas', proxy: '', mode: 'web', fingerprint: fp('DE') },
    { id: 'c', name: 'Chloe', proxy: 'socks5://127.0.0.1:7891', mode: 'web', fingerprint: fp('US') },
    { id: 'd', name: 'Mateo', proxy: '', mode: 'lite', fingerprint: fp('auto') },
    { id: 'e', name: 'Sofia', proxy: '', mode: 'web', fingerprint: fp('auto') },
  ];
  let exit = { ok: true, timezone: 'Asia/Hong_Kong' };
  let tests = 0;
  let saves = 0;
  let gate = null;
  const sent = [];
  const wc = { isDestroyed: () => false, debugger: { isAttached: () => true, sendCommand: async (m, p) => { sent.push([m, p.timezoneId]); } } };
  const tz = createDirectTz({
    accounts: () => accs,
    isDirectWeb: (a) => a.mode !== 'lite' && !a.proxy,
    testSystem: async () => { tests++; if (gate) await gate; return exit; },
    save: () => { saves++; },
    viewOf: (id) => (id === 'a' ? wc : null),
    onChange: () => {},
    confirmMs: 1e9,
  });
  const regions = () => accs.map((a) => a.fingerprint.region);
  assert.deepEqual(await tz.sync(), [], '第一次看到新出口先不改');
  assert.deepEqual(regions(), ['US_W', 'DE', 'US', 'auto', 'auto']);
  const changed = await tz.sync();
  assert.deepEqual(changed.map((a) => a.id), ['a', 'b', 'e'], '第二次还是这个出口才改');
  assert.deepEqual(regions(), ['HK', 'HK', 'US', 'auto', 'HK']);
  assert.deepEqual(sent, [['Emulation.setTimezoneOverride', 'Asia/Hong_Kong']], '打开着的页面直接换时区');
  assert.equal(saves, 1);
  assert.deepEqual(await tz.sync(), [], '出口没变不重复改');
  assert.equal(saves, 1);

  exit = { ok: false, error: 'x' };
  await tz.sync(); await tz.sync();
  assert.equal(accs[0].fingerprint.region, 'HK', '查不到出口时不动');

  // 节点来回切：两次读数不一样就不改
  exit = { ok: true, timezone: 'America/New_York' };
  await tz.sync();
  exit = { ok: true, timezone: 'Asia/Hong_Kong' };
  await tz.sync();
  assert.equal(accs[0].fingerprint.region, 'HK');

  // 正在查时又被叫：查完补一次，用的是新出口
  exit = { ok: true, timezone: 'America/Toronto' };
  await tz.sync(); // 看到 Toronto，等确认
  let open;
  gate = new Promise((r) => { open = r; });
  const before = tests;
  const p1 = tz.sync();
  const p2 = tz.sync();
  const p3 = tz.sync();
  gate = null; open();
  await Promise.all([p1, p2, p3]);
  assert.equal(tests - before, 2, '中途的多次触发合成一次补查');
  assert.equal(accs[0].fingerprint.region, 'tz:America/Toronto');

  // 自检里的「改成和出口一致」走同一条路
  sent.length = 0;
  await tz.apply(accs[0], 'GB');
  assert.equal(accs[0].fingerprint.region, 'GB');
  assert.deepEqual(sent, [['Emulation.setTimezoneOverride', 'Europe/London']]);
  console.log('PASS: 直连网页号时区跟随系统代理出口');

  await checkProxyTz();
  console.log('PASS: 走代理的网页号时区跟随出口巡检');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

async function checkProxyTz() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const acc = { id: 'p', name: 'Chloe', proxy: 'socks5://127.0.0.1:7891', mode: 'web', fingerprint: { region: 'US' } };
  const lite = { id: 'q', name: 'Mateo', proxy: 'socks5://127.0.0.1:7892', mode: 'lite', fingerprint: { region: 'auto' } };
  let exitTz = 'Europe/London';
  let queue = null; // 有的话按顺序给再测的结果
  let alive = true;
  let tests = 0;
  const applied = [];
  const changed = [];
  const pt = createProxyTz({
    follows: (a) => alive && a.mode === 'web' && !!a.proxy,
    test: async () => { tests++; return queue ? queue.shift() : exitTz; },
    apply: async (a, region) => { a.fingerprint.region = region; applied.push([a.id, region]); },
    onChange: (a, region) => changed.push([a.id, region]),
    localTz: () => 'Asia/Shanghai',
    confirmMs: 20,
  });

  // 出口和账号时区一样：不动，也不多测
  assert.equal(await pt.seen(acc, 'America/New_York'), false);
  await wait(60);
  assert.equal(tests, 0, '时区一样不多测');
  assert.equal(acc.fingerprint.region, 'US');

  // 出口换到伦敦：第一次先不改，过一会儿自己再测一次，一样才改
  assert.equal(await pt.seen(acc, 'Europe/London'), false, '第一次看到新时区先不改');
  assert.equal(acc.fingerprint.region, 'US');
  await wait(60);
  assert.equal(tests, 1, '只多测这一个号一次');
  assert.equal(acc.fingerprint.region, 'GB', '再测一次还是伦敦就改');
  assert.deepEqual(changed, [['p', 'GB']]);

  // 预设里没有的时区直接存时区
  exitTz = 'America/Toronto';
  await pt.seen(acc, 'America/Toronto');
  await wait(60);
  assert.equal(acc.fingerprint.region, 'tz:America/Toronto');

  // 节点来回切：每次再测都和上次不一样，一直不改；最后测不通就不再等
  queue = ['Europe/London', 'Asia/Tokyo', null];
  await pt.seen(acc, 'Asia/Tokyo');
  await wait(150);
  assert.equal(queue.length, 0);
  assert.equal(acc.fingerprint.region, 'tz:America/Toronto', '两次读数不一样不改');
  queue = null;

  // 巡检连着两次看到同一个新时区（不等定时器）也算确认
  tests = 0;
  exitTz = null; // 定时器再测时测不通
  await pt.seen(acc, 'Europe/Berlin');
  assert.equal(await pt.seen(acc, 'Europe/Berlin'), true, '巡检第二次看到就改');
  assert.equal(acc.fingerprint.region, 'DE');
  await wait(60);
  assert.equal(tests, 0, '已经改了，作废等着的那次再测');

  // 等确认期间代理被改了：作废，从头来
  exitTz = 'Europe/Paris';
  tests = 0;
  await pt.seen(acc, 'Europe/Paris');
  acc.proxy = 'socks5://127.0.0.1:7899';
  await wait(150);
  assert.equal(acc.fingerprint.region, 'tz:Europe/Paris');
  assert.equal(tests, 2, '代理改过，旧代理看到的时区不算，新代理自己测两次才改');

  // 测不通：不改
  exitTz = null;
  await pt.seen(acc, 'Europe/Madrid');
  await wait(60);
  assert.equal(acc.fingerprint.region, 'tz:Europe/Paris', '再测不通不改');

  // 轻量号、被删或停掉的号不跟
  await pt.seen(lite, 'Europe/London');
  await pt.seen(lite, 'Europe/London');
  assert.equal(lite.fingerprint.region, 'auto', '轻量号不跟');
  alive = false;
  await pt.seen(acc, 'Europe/London');
  await pt.seen(acc, 'Europe/London');
  assert.equal(acc.fingerprint.region, 'tz:Europe/Paris', '删掉或停着的号不跟');
  alive = true;

  // “跟随本机”：本机时区和出口一样就不改，不一样就改
  const auto = { id: 'r', name: 'Lukas', proxy: 'socks5://127.0.0.1:7893', mode: 'web', fingerprint: { region: 'auto' } };
  assert.equal(await pt.seen(auto, 'Asia/Shanghai'), false);
  assert.equal(await pt.seen(auto, 'Asia/Shanghai'), false, '跟随本机且本机时区就是出口时区：不改');
  assert.equal(auto.fingerprint.region, 'auto');
  await pt.seen(auto, 'Europe/Berlin');
  assert.equal(await pt.seen(auto, 'Europe/Berlin'), true);
  assert.equal(auto.fingerprint.region, 'DE');
}
