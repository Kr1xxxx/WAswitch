// 自检：客户资料卡的纯逻辑（src/crm/customers.js）——认号码、来财回答怎么说、缓存、保存冲突怎么合、503 重试、429 等多久，
// 以及 translate.js 的 cloudStatus().customers 和 callCloud 的 { max }。全部用假来财（scripts/fixtures/fake-customers.js）。
// 用法：node scripts/check-crm-api.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../src/crm/customers');
const T = require('../src/translate');
const { fakeCustomers } = require('./fixtures/fake-customers');
const { fakeCloud } = require('./fixtures/fake-cloud');

test('peerOf：只认来财要的号码，不按名字猜', () => {
  assert.deepEqual(C.peerOf({ chat: '4915112345678@c.us', title: 'Lena' }), { chat: 'peer', peer: '4915112345678' });
  assert.deepEqual(C.peerOf({ chat: '4915112345678:12@s.whatsapp.net' }), { chat: 'peer', peer: '4915112345678' });
  // 7 位编号（fromChatId 认）来财不要
  assert.deepEqual(C.peerOf({ chat: '1234567@c.us', title: 'Tom' }), { chat: 'unknown', peer: '' });
  // 标题是 +49… 的号码
  assert.deepEqual(C.peerOf({ chat: '98765432101234@lid', title: '+49 151 12345678' }), { chat: 'peer', peer: '4915112345678' });
  assert.deepEqual(C.peerOf({ chat: '', title: '0049 151 12345678' }), { chat: 'peer', peer: '4915112345678' });
  // 隐私编号查到的号码：why 以 lid: 开头才用；轻量号记成 lid:lite（peer-clock 只这样报，没有 lite 字段）
  assert.deepEqual(C.peerOf({ chat: '98765432101234@lid', title: 'Oliver', digits: '447700900123', why: 'lid:contact' }), { chat: 'peer', peer: '447700900123' });
  assert.deepEqual(C.peerOf({ chat: '22233344455566@lid', title: '', digits: '33612345678', why: 'lid:lite' }), { chat: 'peer', peer: '33612345678' });
  assert.deepEqual(C.peerOf({ chat: '22233344455566@lid', digits: '33612345678', why: 'lite' }), { chat: 'unknown', peer: '' });
  // 消息 ID 反查（msg:）与已校验联系人详情面板（drawer:）查到的号码也信任
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '13125550100', why: 'msg:message' }), { chat: 'peer', peer: '13125550100' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '13125550142', why: 'drawer:contact' }), { chat: 'peer', peer: '13125550142' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '13125550100', why: 'lid:pair' }), { chat: 'peer', peer: '13125550100' });
  // 群聊即使带了 digits/why 也绝不当单聊
  assert.deepEqual(C.peerOf({ chat: '120363012345678901@g.us', title: 'US Jane Doe 备注', digits: '13125550100', why: 'msg:message' }), { chat: 'group', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '', why: 'group' }), { chat: 'unknown', peer: '' });
  // 同名联系人（why:'name'）及未校验原因（mismatch/samename/空）仍不用
  assert.deepEqual(C.peerOf({ chat: '98765432101234@lid', title: 'Oliver', digits: '447700900123', why: 'name' }), { chat: 'unknown', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '13125550100', why: 'name' }), { chat: 'unknown', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'US Jane Doe 备注', digits: '13125550100', why: 'mismatch' }), { chat: 'unknown', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '98765432101234@lid', title: 'Oliver', digits: '447700900123' }), { chat: 'unknown', peer: '' });
  // 0 开头、太短、太长
  assert.deepEqual(C.peerOf({ chat: '', title: 'Oliver', digits: '0447700900123', why: 'lid:x' }), { chat: 'unknown', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: '+0 44 7700 900123' }), { chat: 'unknown', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: 'x', digits: '1234567890123456', why: 'lid:x' }), { chat: 'unknown', peer: '' });
  // 群、广播、频道
  assert.deepEqual(C.peerOf({ chat: '120363012345678901@g.us', title: '+49 151 12345678' }), { chat: 'group', peer: '' });
  assert.deepEqual(C.peerOf({ chat: 'status@broadcast' }), { chat: 'group', peer: '' });
  // 没打开对话
  assert.deepEqual(C.peerOf(null), { chat: 'none', peer: '' });
  assert.deepEqual(C.peerOf({ chat: '', title: '' }), { chat: 'none', peer: '' });
});

test('classify：状态表里的每一种', () => {
  const now = 1_000_000;
  const k = (s, j, ra) => C.classify(s, j, ra, now);
  assert.equal(k(0, null).kind, 'offline'); assert.equal(k(0, null).text, '连不上来财');
  assert.equal(k(200, { ok: true }).kind, 'ok');
  assert.deepEqual([k(200, { ok: false }).kind, k(200, { ok: false }).text], ['failed', '保存没成功']);
  // 界面只给 offline、busy、failed 配「重试」：400、413、415 是 rejected（再发也一样，不给重试）
  for (const e of ['bad_json', 'bad_peers', 'bad_field']) assert.deepEqual([k(400, { error: e }).kind, k(400, { error: e }).text], ['rejected', '保存没成功'], e);
  assert.deepEqual([k(400, { error: 'bad_input' }).kind, k(400, { error: 'bad_input' }).text], ['bad_input', '格式不对']);
  assert.deepEqual([k(413, { error: 'too_large' }).kind, k(413, { error: 'too_large' }).text], ['rejected', '保存没成功']);
  assert.deepEqual([k(415, { error: 'json_only' }).kind, k(415, { error: 'json_only' }).text], ['rejected', '保存没成功']);
  // 401、403 revoked：和翻译一样的话（cloudError）
  assert.deepEqual([k(401, { error: 'login_required' }).kind, k(401, { error: 'login_required' }).text], ['auth', T.cloudError(401, {}).text]);
  assert.equal(k(403, { error: 'revoked', revoked: true }).text, '这台电脑已被管理员停用');
  assert.equal(k(403, { error: 'revoked' }).text, '这台电脑已被管理员停用');
  assert.equal(k(403, { error: 'forbidden' }).kind, 'forbidden');
  assert.equal(k(404, { error: 'not_found' }).text, '这位客户已不在你名下');
  assert.equal(k(409, { error: 'stale' }).kind, 'stale');
  assert.deepEqual([k(409, { error: 'exists' }).kind, k(409, { error: 'exists' }).text], ['exists', '你已有同名客户']);
  assert.equal(k(426, { error: 'old_version' }).text, '这个版本太旧，请更新 WAswitch');
  // 429：N = ceil(retry_after_s / 60)，until 按秒数算
  let r = k(429, { error: 'rate_limited', retry_after_s: 3600 });
  assert.deepEqual([r.kind, r.text, r.until], ['rate', '操作太频繁，60 分钟后再试', now + 3600_000]);
  r = k(429, { error: 'rate_limited', retry_after_s: 61 });
  assert.equal(r.text, '操作太频繁，2 分钟后再试');
  r = k(429, { error: 'rate_limited' }, 30_000); // 只有 Retry-After 头
  assert.deepEqual([r.text, r.until], ['操作太频繁，1 分钟后再试', now + 30_000]);
  assert.deepEqual([k(500, { error: 'failed' }).kind, k(500, { error: 'failed' }).text], ['failed', '保存没成功'], '500：保存没成功，界面给重试');
  // 查询出错：「没读到客户资料」，不说保存
  for (const [st, j, kind] of [[500, { error: 'failed' }, 'failed'], [403, { error: 'forbidden' }, 'forbidden'], [400, { error: 'bad_peers' }, 'rejected'], [200, { ok: false }, 'failed']]) {
    assert.deepEqual([C.classify(st, j, null, now, 'lookup').kind, C.classify(st, j, null, now, 'lookup').text], [kind, '没读到客户资料'], `${st}`);
  }
  assert.equal(k(502, null).kind, 'failed');
  r = k(503, { error: 'busy', retry_after_s: 5 });
  assert.deepEqual([r.kind, r.text, r.until], ['busy', '来财正忙', now + 5000]);
  assert.equal(k(503, { error: 'busy', retry_after_s: 600 }).until, now + 60_000, '503 最多等 60 秒');
  // taken：每种原因
  const t = (extra) => k(403, { error: 'taken', ...extra });
  assert.equal(t({ reason: 'phone', owner: 'Lukas' }).text, '这个号码是 Lukas 的客户，请找管理员');
  assert.equal(t({ reason: 'phone', pool: true }).text, '这个号码在公海里，请找管理员');
  assert.equal(t({ reason: 'phone' }).text, '这个号码已经是别人的客户，请找管理员');
  assert.equal(t({ reason: 'email', owner: 'Lukas' }).text, '这个邮箱是 Lukas 的客户，请找管理员');
  assert.equal(t({ reason: 'email', pool: true }).text, '这个邮箱在公海里，请找管理员');
  assert.equal(t({ reason: 'email' }).text, '这个邮箱已经是别人的客户，请找管理员');
  assert.equal(t({ reason: 'email', unclear: true }).text, '这个邮箱一时查不清，请找管理员');
  assert.equal(t({ reason: 'name' }).text, '这个客户已经有人在跟进，请找管理员');
  assert.deepEqual(t({ reason: 'phone', owner: 'Lukas' }).taken, { reason: 'phone', owner: 'Lukas', text: '这个号码是 Lukas 的客户，请找管理员' });
  assert.equal(C.takenText({ reason: 'name' }), '这个客户已经有人在跟进，请找管理员');
  // 界面上的字没有中点
  for (const s of [k(0).text, k(429, { retry_after_s: 1 }).text, t({ reason: 'phone', owner: 'A' }).text]) assert(!s.includes('·'));
});

test('Cache：命中、没命中、查不到也记、10 分钟过期、换成员全清、卡没发全不记', () => {
  let clock = 0;
  const cache = new C.Cache({ now: () => clock });
  assert.equal(cache.set('4915112345678', { customers: [], can: {}, payment_methods: [] }), false, '没有成员时不记');
  cache.member('srv|tokA');
  const fake = fakeCustomers();
  const found = { customers: [fake.out(fake.customers[0], '4915112345678')], can: { save: true }, payment_methods: [] };
  assert.equal(cache.set('4915112345678', found), true);
  assert.equal(cache.set('447700900999', { customers: [], can: { create: true }, payment_methods: [] }), true, '查不到也记');
  assert.equal(cache.get('4915112345678'), found);
  assert.deepEqual(cache.get('447700900999').customers, []);
  assert.equal(cache.get('33612345678'), null);
  clock = 10 * 60 * 1000 - 1;
  assert(cache.get('4915112345678'));
  clock = 10 * 60 * 1000;
  assert.equal(cache.get('4915112345678'), null, '10 分钟后过期');
  assert.equal(cache.peek('4915112345678'), found, '过期的还能拿来先显示');
  cache.set('4915112345678', found);
  assert.equal(cache.member('srv|tokA'), false);
  assert(cache.get('4915112345678'));
  assert.equal(cache.member('srv|tokB'), true, '换了成员');
  assert.equal(cache.get('4915112345678'), null);
  assert.equal(cache.map.size, 0);
  // card_cut 不记
  const cut = { customers: [{ ...found.customers[0], card: null, card_cut: true }], can: {}, payment_methods: [] };
  assert.equal(cache.set('4915112345678', cut), false);
  assert.equal(cache.get('4915112345678'), null);
  // 保存回来的客户替换同 id 的
  cache.set('4915112345678', found);
  const newer = { ...found.customers[0], version: 9 };
  assert.equal(cache.replace(newer), 1);
  assert.equal(cache.get('4915112345678').customers[0].version, 9);
  cache.drop('4915112345678');
  assert.equal(cache.get('4915112345678'), null);
});

test('diffFields、mergeStale', () => {
  assert.deepEqual(C.diffFields({ note: 'a', tags: ['EU'] }, { note: 'a', tags: ['EU', 'VIP'], country: '德国' }), { tags: ['EU', 'VIP'], country: '德国' });
  assert.deepEqual(C.diffFields({ note: 'a' }, { note: 'a' }), {});
  // 别人改的是别的字段：悄悄再发，用新版本号
  const base = { note: 'old', country: '德国' };
  let m = C.mergeStale(base, { note: 'mine' }, { version: 7, note: 'old', country: '法国' });
  assert.deepEqual(m, { resend: { note: 'mine' }, version: 7 });
  // 别人也改了他改的那一项：冲突的键
  m = C.mergeStale(base, { note: 'mine', country: '意大利' }, { version: 7, note: 'theirs', country: '德国' });
  assert.deepEqual(m.conflicts, ['note']);
  assert.equal(m.latest.version, 7);
  // 别人刚好改成一样的：不算冲突，也不用再发
  m = C.mergeStale(base, { note: 'mine', country: '法国' }, { version: 8, note: 'old', country: '法国' });
  assert.deepEqual(m, { resend: { note: 'mine' }, version: 8 });
  // 数组按内容比
  m = C.mergeStale({ tags: ['EU'] }, { tags: ['EU', 'VIP'] }, { version: 2, tags: ['EU'] });
  assert.deepEqual(m, { resend: { tags: ['EU', 'VIP'] }, version: 2 });
});

test('Client：查、存、建发对的内容；503 悄悄再试一次；429 给 until', async () => {
  const fake = fakeCustomers();
  const waits = [];
  const client = C.Client({ call: fake.call, wait: async (ms) => { waits.push(ms); } });
  let r = await client.lookup(['4915112345678']);
  assert.equal(r.status, 200);
  assert.equal(r.json.customers[0].name, 'Salon Schneider');
  assert.deepEqual(fake.calls[0], { route: 'lookup', body: { v: 1, peers: ['4915112345678'] } });
  r = await client.lookup(['33612345678']);
  assert.deepEqual(r.json.customers.map((c) => c.id), ['c-2', 'c-3'], '一个号码两位客户：最新改过的在前');
  assert.deepEqual(r.json.payment_methods, fake.PAYMENT_METHODS);
  // 503：等 retry_after_s 再试一次，成了
  fake.reset();
  fake.next({ status: 503, error: 'busy', extra: { retry_after_s: 5 } });
  r = await client.lookup(['4915112345678']);
  assert.equal(r.status, 200);
  assert.deepEqual(waits, [5000]);
  assert.equal(fake.calls.length, 2);
  // 还是 503：只再试一次，回 503；等的时间最多 60 秒
  fake.reset(); waits.length = 0;
  fake.next({ status: 503, error: 'busy', extra: { retry_after_s: 300 } }, { status: 503, error: 'busy', extra: { retry_after_s: 300 } });
  r = await client.save('c-1', 3, { note: 'x' });
  assert.equal(r.status, 503);
  assert.deepEqual(waits, [60000]);
  assert.equal(fake.calls.length, 2);
  assert.equal(C.classify(r.status, r.json, r.retryAfter).text, '来财正忙');
  // 429 不重试
  fake.reset(); waits.length = 0;
  fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 120 } });
  r = await client.create('447700900999', 'Hair Studio Brown', {});
  assert.equal(r.status, 429);
  assert.equal(fake.calls.length, 1);
  assert.equal(waits.length, 0);
  const c = C.classify(r.status, r.json, r.retryAfter, 5000);
  assert.deepEqual([c.kind, c.until], ['rate', 5000 + 120_000]);
  // 连不上：status 0，不重试
  fake.reset();
  fake.next('net');
  r = await client.lookup(['4915112345678']);
  assert.equal(r.status, 0);
  assert.equal(fake.calls.length, 1);
  // 新建：{v, name, peer, fields}；没有字段时不带 fields
  fake.reset();
  await client.create('447700900999', 'Hair Studio Brown', { country: '英国' });
  assert.deepEqual(fake.calls[0].body, { v: 1, name: 'Hair Studio Brown', peer: '447700900999', fields: { country: '英国' } });
  await client.save('c-1', 3, { note: 'x' });
  assert.deepEqual(fake.calls[1].body, { v: 1, id: 'c-1', version: 3, fields: { note: 'x' } });
});

test('readLookup：只留对的类型', () => {
  assert.equal(C.readLookup({ ok: false }), null);
  assert.equal(C.readLookup({ ok: true }), null);
  const r = C.readLookup({ ok: true, customers: [{ id: 'c-1', version: 2, card: {} }, { id: 5 }, null], can: { save: 1, create: true, editable: ['note', 3] }, payment_methods: ['PayPal', 2] });
  assert.deepEqual(r.customers.map((c) => c.id), ['c-1']);
  assert.deepEqual(r.can, { save: false, create: true, editable: ['note'] });
  assert.deepEqual(r.payment_methods, ['PayPal']);
});

test('translate.js：cloudStatus 只在 customers: true 时说能用；callCloud 的 { max } 放大能读的回答', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-api-'));
  const cloud = fakeCloud();
  const tr = new T.Translator({ dir, fetch: (u, o) => cloud.session.fetch(u, o), cloud: cloud.login, retryMs: 5 });
  cloud.next({ status: 200, body: { ok: true, ready: true, over_budget: false, customers: true } });
  assert.equal((await tr.cloudStatus()).customers, true);
  cloud.next({ status: 200, body: { ok: true, ready: true, over_budget: false, customers: 1 } });
  assert.equal((await tr.cloudStatus()).customers, false);
  cloud.next({ status: 200, body: { ok: true, ready: true, over_budget: false } });
  assert.equal((await tr.cloudStatus()).customers, false);
  // 约 600 KB 的查询回答：默认 256 KB 读不了，{ max: 1.2 MB } 能读
  const fake = fakeCustomers();
  const tr2 = new T.Translator({ dir, fetch: (u, o) => fake.session.fetch(u, o), cloud: fake.login, retryMs: 5 });
  const big = { ok: true, customers: [{ ...fake.out(fake.customers[0], '4915112345678'), note: 'x'.repeat(600 * 1024) }], can: { save: true, create: true, editable: [] }, payment_methods: [] };
  fake.next({ status: 200, body: big });
  await assert.rejects(tr2.callCloud('customers/lookup', { peers: ['4915112345678'] }, new AbortController().signal), (e) => e.kind === 'big');
  fake.next({ status: 200, body: big });
  const res = await tr2.callCloud('customers/lookup', { peers: ['4915112345678'] }, new AbortController().signal, { max: 1.2 * 1024 * 1024 });
  assert.equal(res.status, 200);
  assert.equal(res.json.customers[0].note.length, 600 * 1024);
  assert.equal(fake.calls[1].body.v, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildNewOrderUrl / isSafeOrderUrl / parseCloudOrigin：生产仅允许 https://laicrm.com 默认端口，测试模式再放行 loopback/测试基址', () => {
  assert.equal(typeof C.parseCloudOrigin, 'function', '导出 parseCloudOrigin 供 canOrder 复用');
  assert.equal(C.parseCloudOrigin('https://laicrm.com/'), 'https://laicrm.com');
  assert.equal(C.parseCloudOrigin('https://laicrm.com/sub/path?x=1'), 'https://laicrm.com');
  assert.equal(
    C.buildNewOrderUrl('https://laicrm.com/', 'c-1001'),
    'https://laicrm.com/#order/new?customer=c-1001',
  );
  assert.equal(
    C.buildNewOrderUrl('https://laicrm.com/sub/path?x=1', 'cust_A:1'),
    'https://laicrm.com/#order/new?customer=cust_A%3A1',
  );
  // 生产默认严格收紧：非 laicrm.com、带端口、非 https、凭据、本机 loopback 一律拦截
  assert.equal(C.parseCloudOrigin('https://cloud.example/'), '', '生产拦截非 laicrm.com 域名');
  assert.equal(C.parseCloudOrigin('https://laicrm.com.evil.com/'), '', '生产拦截后缀仿冒域名');
  assert.equal(C.parseCloudOrigin('https://sub.laicrm.com/'), '', '生产拦截任意子域名');
  assert.equal(C.parseCloudOrigin('https://laicrm.com:8443/'), '', '生产拦截非默认端口');
  assert.equal(C.parseCloudOrigin('http://laicrm.com/'), '', '生产拦截明文 http');
  assert.equal(C.parseCloudOrigin('http://127.0.0.1:4321/'), '', '生产默认拦截 loopback');
  assert.equal(C.buildNewOrderUrl('https://cloud.example/', 'c-1'), '', '生产 buildNewOrderUrl 拦截非白名单域名');
  assert.equal(C.buildNewOrderUrl('http://127.0.0.1:4321/', 'c-1'), '', '生产 buildNewOrderUrl 拦截 loopback');
  assert.equal(C.buildNewOrderUrl('javascript:alert(1)', 'c-1'), '', '非 http/https 协议一律拦截');
  assert.equal(C.buildNewOrderUrl('https://user:pass@laicrm.com', 'c-1'), '', '带凭据 URL 拦截');
  assert.equal(C.buildNewOrderUrl('https://laicrm.com', ''), '', '缺 customerId 拦截');
  assert.equal(C.buildNewOrderUrl('https://laicrm.com', 'bad id\n'), '', '非法字符 customerId 拦截');
  assert.equal(C.isSafeOrderUrl('https://evil.example/#order/new?customer=c-1', 'https://laicrm.com'), false, '跨 origin 拦截');
  assert.equal(C.isSafeOrderUrl('https://laicrm.com/#other', 'https://laicrm.com'), false, '非新建订单 hash 拦截');
  // 测试模式放行 loopback 与显式 testBase
  assert.equal(
    C.buildNewOrderUrl('http://127.0.0.1:4321/', 'c-1', { allowTest: true }),
    'http://127.0.0.1:4321/#order/new?customer=c-1',
    '测试模式放行 loopback http',
  );
  assert.equal(
    C.buildNewOrderUrl('https://cloud.example/', 'c-1', { allowTest: true, testBase: 'https://cloud.example' }),
    'https://cloud.example/#order/new?customer=c-1',
    '测试模式放行匹配 testBase 的测试基址',
  );
  assert.equal(
    C.buildNewOrderUrl('https://other.example/', 'c-1', { allowTest: true, testBase: 'https://cloud.example' }),
    '',
    '测试模式仍拦截不匹配 testBase 的其他域名',
  );
});

test('Cache.allCustomers：返回当前成员去重倒序客户，换成员立即隔离', () => {
  const cache = new C.Cache({ now: () => 1000 });
  const fake = fakeCustomers();
  cache.member('srv|tokA');
  cache.set('4915112345678', { customers: [fake.out(fake.customers[0], '4915112345678')], can: { save: true }, payment_methods: [] });
  cache.set('33612345678', { customers: [fake.out(fake.customers[1], '33612345678'), fake.out(fake.customers[2], '33612345678')], can: { save: true }, payment_methods: [] });
  assert.deepEqual(cache.allCustomers().map((c) => c.id), ['c-1', 'c-2', 'c-3']);
  cache.member('srv|tokB');
  assert.deepEqual(cache.allCustomers(), []);
});
