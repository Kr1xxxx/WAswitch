// 自检：客户资料卡的主进程部分（src/crm/customer-ipc.js）和 peer-clock 报对话（ctx.onPeer）。
// 用假来财（scripts/fixtures/fake-customers.js），不发任何真实请求。用法：node scripts/check-crm-ipc.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { setupCustomerIpc, ANSWER_MAX } = require('../src/crm/customer-ipc');
const { fakeCustomers } = require('./fixtures/fake-customers');

const DE = '4915112345678'; // Salon Schneider（c-1）
const FR = '33612345678'; // 两位客户：Beauté Martin（c-2）、Studio Rossi（c-3）
const UK = '447700900999'; // 来财里没有

function harness({ ready = true, panel = true, debounceMs = 0, allowTestOrderOrigin = false, testOrderBase = '' } = {}) {
  const fake = fakeCustomers();
  const h = { fake, ready, panel, key: 'https://cloud.example|tokA', server: 'https://cloud.example', clock: 1_000_000, sent: [], undos: [], handlers: {}, maxes: [], opened: [], localCustomers: [] };
  const ctx = {
    activeId: 'a',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: (ch, msg) => h.sent.push({ ch, msg }) } },
    translator: { callCloud: async (route, body, signal, opt) => { h.maxes.push(opt && opt.max); return fake.call(route, body); } },
    crmReady: () => h.ready,
    crmKey: () => (h.ready ? h.key : ''),
    crmServer: () => (h.ready ? h.server : ''),
    openExternal: (url) => { h.opened.push(url); },
    customerStore: { list: () => h.localCustomers },
    panelShown: () => h.panel,
    offerUndo: (o, fn) => h.undos.push({ o, fn }),
    handleShell: (ch, fn) => { h.handlers[ch] = fn; },
  };
  h.ctx = ctx;
  h.ipc = setupCustomerIpc(ctx, { now: () => h.clock, wait: async () => {}, debounceMs, allowTestOrderOrigin, testOrderBase });
  h.flush = async () => { await new Promise((r) => setTimeout(r, debounceMs + 5)); await h.ipc.settle(); await new Promise((r) => setImmediate(r)); };
  h.last = () => h.sent.filter((s) => s.ch === 'crm:state').at(-1).msg;
  h.lookups = () => fake.calls.filter((c) => c.route === 'lookup').length;
  h.open = async (chat, title = '', extra = {}) => { h.ipc.onPeer('a', chat === null ? null : { chat, title, digits: '', why: '', ...extra }); await h.flush(); };
  return h;
}

test('不发请求：没登录团队、来财没开、群聊、认不出号码、工作台没开', async () => {
  let h = harness({ ready: false });
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.fake.calls.length, 0);
  assert.equal(h.last().on, false);
  assert.equal(h.last().customers.length, 0);
  assert.equal(h.last().peer, '', '关着时不把号码给界面');
  const s = await h.handlers['crm:get']();
  assert.equal(s.on, false);
  assert.deepEqual(await h.ipc.save({ id: 'c-1', version: 3, fields: { note: 'x' }, base: { note: '' }, peer: DE }), { error: { kind: 'off', text: '', until: 0 } });
  assert.deepEqual(await h.ipc.create({ peer: UK, name: 'Hair Studio Brown' }), { error: { kind: 'off', text: '', until: 0 } });
  await h.flush();
  assert.equal(h.fake.calls.length, 0);

  h = harness();
  await h.open('120363012345678901@g.us', 'Team DACH');
  assert.equal(h.last().chat, 'group');
  await h.open('98765432101234@lid', 'Oliver Brown', { digits: '447700900123', why: 'name' });
  assert.equal(h.last().chat, 'unknown', '同名联系人查到的号码不用');
  await h.open('1234567@c.us', 'Tom');
  assert.equal(h.last().chat, 'unknown');
  await h.open(null);
  assert.equal(h.last().chat, 'none');
  await h.handlers['crm:refresh']({ force: true });
  await h.flush();
  assert.equal(h.fake.calls.length, 0);

  h = harness({ panel: false });
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.fake.calls.length, 0, '工作台没开：先不查');
  const g = await h.handlers['crm:get']();
  assert.equal(g.phase, 'loading');
  await h.flush();
  assert.equal(h.lookups(), 1, '界面要卡时查');
  assert.equal(h.last().customers[0].name, 'Salon Schneider');
});

test('查到、缓存、查不到也记、10 分钟过期、换成员全清', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  let s = h.last();
  assert.equal(h.lookups(), 1);
  assert.deepEqual(h.fake.calls[0].body, { v: 1, peers: [DE] });
  assert.equal(h.maxes[0], ANSWER_MAX, '查询的回答最多读约 1.2 MB');
  assert(ANSWER_MAX >= 1024 * 1024);
  assert.deepEqual([s.on, s.chat, s.peer, s.phase, s.cached, s.error], [true, 'peer', DE, 'ready', false, null]);
  assert.equal(s.peerShown.replace(/\s/g, ''), `+${DE}`);
  assert.equal(s.region, 'DE');
  assert.equal(s.title, 'Lena');
  assert.equal(s.customers[0].name, 'Salon Schneider');
  assert.deepEqual(s.can, { save: true, create: true, editable: h.fake.FIELDS });
  assert.deepEqual(s.payment_methods, h.fake.PAYMENT_METHODS);
  // 推送的编号一直变大
  const seqs = h.sent.map((x) => x.msg.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  // 同一个对话每 2 秒报一次：不再查
  await h.open(`${DE}@c.us`, 'Lena');
  // 一个号码两位客户
  await h.open(`${FR}@c.us`, 'Claire');
  assert.deepEqual(h.last().customers.map((c) => c.id), ['c-2', 'c-3']);
  // 切回来：缓存命中
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 2);
  assert.equal(h.last().phase, 'ready');
  // 查不到也记
  await h.open(`${UK}@c.us`, '+44 7700 900999');
  assert.deepEqual(h.last().customers, []);
  assert.equal(h.last().can.create, true);
  await h.open(`${DE}@c.us`, 'Lena');
  await h.open(`${UK}@c.us`, '+44 7700 900999');
  assert.equal(h.lookups(), 3, '查不到的也不再问');
  // 10 分钟后再问
  h.clock += 10 * 60 * 1000;
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 4);
  // 刷新：有缓存时先推缓存（cached），再问；force 的回答等查完才回（界面靠它决定开不开新建表单）
  const before = h.sent.length;
  const r = await h.handlers['crm:refresh']({ force: true });
  const mid = h.sent.slice(before).map((x) => x.msg).find((m) => m.phase === 'loading');
  assert.deepEqual([mid.cached, mid.customers.length], [true, 1], '查的时候先推缓存的卡');
  assert.deepEqual([r.phase, r.cached, r.customers.length], ['ready', false, 1], 'force 的回答是查完的样子');
  assert.equal(h.lookups(), 5);
  await h.flush();
  assert.deepEqual([h.last().phase, h.last().cached], ['ready', false]);
  // 换成员（换人登录、令牌换了）：全清
  h.key = 'https://cloud.example|tokB';
  await h.handlers['crm:get']();
  await h.flush();
  assert.equal(h.lookups(), 6);
  // 退出登录：reset 清掉
  h.ipc.reset();
  assert.equal(h.ipc.cache.map.size, 0);
});

test('换对话等 300 毫秒：快速翻过的对话不查；只推当前账号', async () => {
  const h = harness({ debounceMs: 40 });
  h.ipc.onPeer('a', { chat: `${FR}@c.us`, title: 'Claire' });
  h.ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await h.flush();
  assert.equal(h.lookups(), 1);
  assert.deepEqual(h.fake.calls[0].body.peers, [DE]);
  const n = h.sent.length;
  h.ipc.onPeer('b', { chat: `${FR}@c.us`, title: 'Claire' });
  await h.flush();
  assert.equal(h.sent.length, n, '别的账号不推');
});

test('card_cut：只查了这一个号码就不再重查；不进缓存，但 10 分钟内 crm:get 不再问', async () => {
  const h = harness();
  h.fake.next({ cut: true });
  await h.open(`${FR}@c.us`, 'Claire');
  assert.equal(h.lookups(), 1, '查的就是这一个号码：不再单独重查');
  assert.equal(h.ipc.cache.get(FR), null, '卡没发全的不进缓存');
  assert.equal(h.last().customers[0].card_cut, true);
  assert.equal(h.last().phase, 'ready');
  // 界面再要（换页、工作台再打开）：不再问
  await h.handlers['crm:get']();
  await h.handlers['crm:get']();
  await h.flush();
  assert.equal(h.lookups(), 1, 'crm:get 不再花查询次数');
  // 换走再切回：10 分钟内也不问
  await h.open(`${DE}@c.us`, 'Lena');
  await h.open(`${FR}@c.us`, 'Claire');
  assert.equal(h.lookups(), 2);
  // 10 分钟后再问
  h.clock += 10 * 60 * 1000;
  await h.handlers['crm:get']();
  await h.flush();
  assert.equal(h.lookups(), 3, '过了 10 分钟再问');
  assert(h.ipc.cache.get(FR), '这次卡发全了：进缓存');
});

test('保存：缓存换成回答里的客户（不是发出去的值），给撤销；撤销用新版本号存回旧值', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const c = h.last().customers[0];
  // 来财把标签规范了：回答里的才算
  h.fake.next(({ body }) => {
    const cust = h.fake.customers[0];
    cust.tags = ['EU', 'VIP', 'Mink']; cust.version += 1;
    return { status: 200, body: { ok: true, customer: h.fake.out(cust) }, sent: body };
  });
  const r = await h.handlers['crm:save']({ id: c.id, version: c.version, fields: { tags: ['EU', 'VIP', 'mink ', 'Mink'] }, base: { tags: c.tags }, peer: DE });
  assert.equal(r.ok, true);
  assert.deepEqual(r.customer.tags, ['EU', 'VIP', 'Mink']);
  assert.deepEqual(h.ipc.cache.get(DE).customers[0].tags, ['EU', 'VIP', 'Mink']);
  assert.deepEqual(h.ipc.cache.get(DE).customers[0].card.facts.find((f) => f.key === 'tags').items, ['EU', 'VIP', 'Mink']);
  assert.deepEqual(h.last().customers[0].tags, ['EU', 'VIP', 'Mink'], '推给界面的是新卡');
  assert.equal(h.undos.length, 1);
  assert.deepEqual(h.undos[0].o, { kind: 'crm', where: 'panel', text: '已保存客户资料' });
  // 撤销：旧值 + 最新版本号
  h.undos[0].fn();
  await h.flush(); await h.flush();
  const last = h.fake.calls.at(-1);
  assert.deepEqual(last.body, { v: 1, id: 'c-1', version: 4, fields: { tags: ['EU', 'VIP'] } });
  assert.deepEqual(h.ipc.cache.get(DE).customers[0].tags, ['EU', 'VIP']);
  assert.equal(h.undos.length, 1, '撤销不再给撤销');
  // 什么都没变（版本没加）：不给撤销
  const cur = h.ipc.cache.get(DE).customers[0];
  const same = await h.ipc.save({ id: 'c-1', version: cur.version, fields: { note: cur.note }, base: { note: cur.note }, peer: DE });
  assert.equal(same.ok, true);
  assert.equal(h.undos.length, 1);
});

test('撤销撞上 stale：没冲突悄悄合并；有冲突或失败显示「没撤销成」', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  let c = h.last().customers[0];
  await h.ipc.save({ id: 'c-1', version: c.version, fields: { note: 'Call on Monday.' }, base: { note: c.note }, peer: DE });
  // 网页上有人改了国家
  h.fake.customers[0].country = '奥地利'; h.fake.customers[0].version += 1;
  h.undos.at(-1).fn();
  await h.flush(); await h.flush();
  const saves = h.fake.calls.filter((x) => x.route === 'save');
  assert.deepEqual(saves.at(-1).body, { v: 1, id: 'c-1', version: 5, fields: { note: 'Likes mink lashes.' } });
  assert.equal(h.fake.customers[0].note, 'Likes mink lashes.');
  assert.equal(h.fake.customers[0].country, '奥地利');
  assert.equal(h.last().notice, '');
  // 撤销时备注又被别人改了：撤不成
  c = h.ipc.cache.get(DE).customers[0];
  await h.ipc.save({ id: 'c-1', version: c.version, fields: { note: 'Second.' }, base: { note: c.note }, peer: DE });
  h.fake.customers[0].note = 'Changed on the web.'; h.fake.customers[0].version += 1;
  h.undos.at(-1).fn();
  await h.flush(); await h.flush();
  assert.equal(h.last().notice, '没撤销成');
  assert.equal(h.fake.customers[0].note, 'Changed on the web.');
  // 撤销时连不上
  c = h.ipc.cache.get(DE).customers[0];
  await h.ipc.save({ id: 'c-1', version: c.version, fields: { note: 'Third.' }, base: { note: c.note }, peer: DE });
  assert.equal(h.last().notice, '', '保存成功清掉提示');
  h.fake.next('net');
  h.undos.at(-1).fn();
  await h.flush(); await h.flush();
  assert.equal(h.last().notice, '没撤销成');
});

test('409 stale：没冲突时用新版本号悄悄再发；有冲突回冲突的键和最新的客户', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const c = h.last().customers[0];
  h.fake.customers[0].country = '奥地利'; h.fake.customers[0].version += 1; // 网页上刚改了别的
  let r = await h.ipc.save({ id: 'c-1', version: c.version, fields: { note: 'Prefers mail.' }, base: { note: c.note }, peer: DE });
  assert.equal(r.ok, true);
  const saves = h.fake.calls.filter((x) => x.route === 'save');
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[1].body, { v: 1, id: 'c-1', version: 4, fields: { note: 'Prefers mail.' } });
  assert.equal(r.customer.country, '奥地利');
  assert.equal(r.customer.note, 'Prefers mail.');
  assert.equal(h.ipc.cache.get(DE).customers[0].version, 5);
  // 别人也改了备注
  const now = h.ipc.cache.get(DE).customers[0];
  h.fake.customers[0].note = 'Changed on the web.'; h.fake.customers[0].version += 1;
  r = await h.ipc.save({ id: 'c-1', version: now.version, fields: { note: 'Mine.', country: '瑞士' }, base: { note: now.note, country: now.country }, peer: DE });
  assert.deepEqual(r.conflicts, ['note']);
  assert.equal(r.customer.note, 'Changed on the web.');
  assert.equal(r.customer.version, 6);
  assert.equal(h.ipc.cache.get(DE).customers[0].version, 6, 'stale 的回答也进缓存');
  assert.equal(h.fake.customers[0].country, '奥地利', '有冲突时什么都不存');
});

test('保存 404、forbidden：删掉缓存、重新查', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const c = h.last().customers[0];
  h.fake.customers.splice(0, 1); // 客户交给了同事
  let r = await h.handlers['crm:save']({ id: c.id, version: c.version, fields: { note: 'x' }, base: { note: c.note }, peer: DE });
  assert.deepEqual(r, { gone: true, text: '这位客户已不在你名下' });
  await h.flush();
  assert.equal(h.lookups(), 2, '重新查了');
  assert.deepEqual(h.last().customers, []);
  assert.equal(h.last().notice, '这位客户已不在你名下');
  // forbidden：按新的 can 重画
  await h.open(`${FR}@c.us`, 'Claire');
  const n = h.lookups();
  h.fake.can = { save: false, create: false, editable: [] };
  const fr = h.last().customers[0];
  r = await h.ipc.save({ id: fr.id, version: fr.version, fields: { note: 'x' }, base: { note: fr.note }, peer: FR });
  assert.equal(r.error.kind, 'forbidden');
  await h.flush();
  assert.equal(h.lookups(), n + 1);
  assert.equal(h.last().can.save, false);
  // taken：原因给界面
  h.fake.can = { save: true, create: true, editable: h.fake.FIELDS };
  await h.handlers['crm:refresh']({ force: true }); await h.flush();
  h.fake.takenPhones.set('4930123456789', { owner: 'Lukas' });
  r = await h.ipc.save({ id: fr.id, version: h.last().customers[0].version, fields: { additional_phones: ['+33 7 00 00 00 01', '+49 30 123456789'] }, base: { additional_phones: ['+33 7 00 00 00 01'] }, peer: FR });
  assert.deepEqual(r.taken, { reason: 'phone', owner: 'Lukas', text: '这个号码是 Lukas 的客户，请找管理员' });
  // 格式不对
  r = await h.ipc.save({ id: fr.id, version: h.last().customers[0].version, fields: { email: 'not-an-email' }, base: { email: '' }, peer: FR });
  assert.deepEqual(r.error, { kind: 'bad_input', text: '格式不对', until: 0 });
});

test('新建：先重新查；created true / false；exists 不进缓存；把号码加到同名客户；taken 记 10 分钟；名称被占用', async () => {
  const h = harness();
  await h.open(`${UK}@c.us`, '+44 7700 900999');
  assert.deepEqual(h.last().customers, []);
  // created: true
  let r = await h.handlers['crm:create']({ peer: UK, name: 'Hair Studio Brown', fields: { country: '英国', phone: '+44 1' } });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  let calls = h.fake.calls.map((x) => x.route);
  assert.deepEqual(calls.slice(-2), ['lookup', 'create'], '先不用缓存重新查一次');
  assert.deepEqual(h.fake.calls.at(-1).body, { v: 1, name: 'Hair Studio Brown', peer: UK, fields: { country: '英国' } }, 'phone 不发');
  assert.equal(h.ipc.cache.get(UK).customers[0].name, 'Hair Studio Brown');
  assert.equal(h.last().customers[0].name, 'Hair Studio Brown');
  // 重新查时已经有了：直接给那张卡，不新建
  const before = h.fake.customers.length;
  r = await h.ipc.create({ peer: UK, name: 'Something Else' });
  assert.deepEqual([r.ok, r.created, r.found, r.customer.name], [true, false, true, 'Hair Studio Brown']);
  assert.equal(h.fake.calls.at(-1).route, 'lookup');
  assert.equal(h.fake.customers.length, before);
  // created: false（查的时候还没有，新建时来财说已经是他的）
  const NL = '31612345678';
  await h.open(`${NL}@c.us`, '+31 6 12345678');
  h.fake.next({ status: 200, body: { ok: true, customers: [], can: h.fake.can, payment_methods: h.fake.PAYMENT_METHODS } });
  h.fake.customers.push({ ...h.fake.customers[1], id: 'c-9', name: 'Kapsalon de Vries', phone: '+31 6 12345678', additional_phones: [], updated_at: '2026-12-04 09:00:00' });
  r = await h.ipc.create({ peer: NL, name: 'Kapsalon de Vries' });
  assert.deepEqual([r.ok, r.created, r.customer.id], [true, false, 'c-9']);
  assert.equal(h.ipc.cache.get(NL).customers[0].id, 'c-9');
  // exists：他已有同名客户，不进缓存
  const ES = '34612345678';
  await h.open(`${ES}@c.us`, 'Salon Schneider');
  r = await h.ipc.create({ peer: ES, name: 'salon schneider' });
  assert.equal(r.exists, true);
  assert.equal(r.customer.id, 'c-1');
  assert.deepEqual(h.ipc.cache.get(ES).customers, []);
  assert.deepEqual(h.last().customers, []);
  // 「把这个号码加到 Salon Schneider」：对那位客户存一次，成了才进这个号码的缓存
  const ex = r.customer;
  r = await h.ipc.save({ id: ex.id, version: ex.version, fields: { additional_phones: [...ex.additional_phones, `+${ES}`] }, base: { additional_phones: ex.additional_phones }, peer: ES });
  assert.equal(r.ok, true);
  assert.deepEqual(h.ipc.cache.get(ES).customers.map((x) => x.id), ['c-1']);
  assert.equal(h.last().customers[0].id, 'c-1');
  // taken（号码是同事的）：记 10 分钟，不再问来财
  const IT = '393123456789';
  await h.open(`${IT}@c.us`, '+39 312 345 6789');
  h.fake.takenPhones.set(IT, { owner: 'Lukas' });
  r = await h.ipc.create({ peer: IT, name: 'Parrucchiere Bianchi' });
  assert.deepEqual(r.taken, { reason: 'phone', owner: 'Lukas', text: '这个号码是 Lukas 的客户，请找管理员' });
  assert.deepEqual(h.last().taken, { text: '这个号码是 Lukas 的客户，请找管理员' });
  const n = h.fake.calls.length;
  r = await h.ipc.create({ peer: IT, name: 'Parrucchiere Bianchi' });
  assert.equal(r.taken.owner, 'Lukas');
  assert.equal(h.fake.calls.length, n, '10 分钟内不再问');
  h.clock += 10 * 60 * 1000;
  assert.equal((await h.handlers['crm:get']()).taken, null, '10 分钟后忘掉');
  h.fake.takenPhones.delete(IT);
  r = await h.ipc.create({ peer: IT, name: 'Parrucchiere Bianchi' });
  assert.equal(r.created, true);
  // taken name：品牌名框下面说，号码不记
  const PT = '351912345678';
  await h.open(`${PT}@c.us`, 'Cabeleireiro Silva');
  h.fake.takenNames.add('cabeleireiro silva');
  r = await h.ipc.create({ peer: PT, name: 'Cabeleireiro Silva' });
  assert.deepEqual(r.taken, { reason: 'name', text: '这个客户已经有人在跟进，请找管理员' });
  assert.equal(h.last().taken, null);
  h.fake.takenNames.clear();
  r = await h.ipc.create({ peer: PT, name: 'Cabeleireiro Silva' });
  assert.equal(r.created, true);
  // 不对的输入不发
  const m = h.fake.calls.length;
  assert.equal((await h.ipc.create({ peer: '0123456789', name: 'X' })).error.kind, 'rejected');
  assert.equal((await h.ipc.create({ peer: UK, name: '  ' })).error.kind, 'rejected');
  assert.equal(h.fake.calls.length, m);
});

test('503 悄悄再试一次；429 记下到什么时候，期间不发', async () => {
  const h = harness();
  h.fake.next({ status: 503, error: 'busy', extra: { retry_after_s: 2 } });
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 2);
  assert.equal(h.last().phase, 'ready');
  // 还是忙：来财正忙
  h.fake.next({ status: 503, error: 'busy', extra: { retry_after_s: 2 } }, { status: 503, error: 'busy', extra: { retry_after_s: 2 } });
  await h.open(`${FR}@c.us`, 'Claire');
  assert.deepEqual([h.last().phase, h.last().error.text], ['error', '来财正忙']);
  // 429：until 到之前不发
  h.fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 120 } });
  await h.open(`${UK}@c.us`, 'x');
  assert.deepEqual(h.last().error, { kind: 'rate', text: '操作太频繁，2 分钟后再试', until: h.clock + 120_000 });
  const n = h.fake.calls.length;
  await h.handlers['crm:refresh']({ force: true }); await h.flush();
  assert.equal(h.fake.calls.length, n);
  assert.equal(h.last().error.kind, 'rate');
  h.clock += 120_000;
  await h.handlers['crm:refresh']({ force: true }); await h.flush();
  assert.equal(h.fake.calls.length, n + 1);
  // 保存的 429 只管保存
  await h.open(`${DE}@c.us`, 'Lena');
  const c = h.last().customers[0];
  h.fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 3600 } });
  let r = await h.ipc.save({ id: c.id, version: c.version, fields: { note: 'x' }, base: { note: c.note }, peer: DE });
  assert.equal(r.error.text, '操作太频繁，60 分钟后再试');
  const m = h.fake.calls.length;
  r = await h.ipc.save({ id: c.id, version: c.version, fields: { note: 'x' }, base: { note: c.note }, peer: DE });
  assert.equal(r.error.kind, 'rate');
  assert.equal(h.fake.calls.length, m);
  r = await h.ipc.create({ peer: '4930123456789', name: 'Friseur Weber' });
  assert.equal(r.created, true, '新建不受保存的限流影响');
  // 连不上：缓存的卡还在
  h.fake.next('net');
  await h.handlers['crm:refresh']({ force: true }); await h.flush();
  assert.deepEqual([h.last().phase, h.last().error.text, h.last().customers.length], ['error', '连不上来财', 1]);
  // 500
  r = await h.ipc.save({ id: c.id, version: c.version, fields: { address: 'x' }, base: { address: c.address }, peer: DE });
  assert.equal(r.error.kind, 'rate', '保存的 429 还没过');
  h.clock += 3600_000;
  h.fake.next({ status: 500, error: 'failed' });
  r = await h.ipc.save({ id: c.id, version: c.version, fields: { address: 'x' }, base: { address: c.address }, peer: DE });
  assert.deepEqual(r.error, { kind: 'failed', text: '保存没成功', until: 0 });
  // 查询 500：卡上的错误是 failed（界面给「重试」）
  h.fake.next({ status: 500, error: 'failed' });
  await h.handlers['crm:refresh']({ force: true }); await h.flush();
  assert.deepEqual([h.last().phase, h.last().error.kind, h.last().error.text], ['error', 'failed', '没读到客户资料']);
});

test('peer-clock：每次读到对话都报给 ctx.onPeer（带 why；轻量号的映射是 lid:lite；没打开对话是 null）', async () => {
  const fakeWaPage = {
    readChatPeer: async (wc) => wc.page,
    lookupPeerPhone: async (wc, r) => (wc.db[r.chat] ? { digits: wc.db[r.chat].d, why: wc.db[r.chat].why, stores: [] } : { digits: '', why: 'notfound', stores: [] }),
  };
  const orig = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === './wa-page' && parent && /peer-clock\.js$/.test(parent.filename)) return fakeWaPage;
    return orig.call(this, req, parent, ...rest);
  };
  delete require.cache[require.resolve('../src/peer-clock')];
  const { setupPeerClock } = require('../src/peer-clock');
  Module._load = orig;
  const got = [];
  let liteJid = '22233344455566@lid';
  const accs = [{ id: 'a' }, { id: 'l', mode: 'lite' }];
  const wc = { isDestroyed: () => false, page: { chat: '98765432101234@lid', title: 'Oliver Brown' }, db: { '98765432101234@lid': { d: '447700900123', why: 'lid:contact' }, '11111111111111@lid': { d: '447700900555', why: 'name' } } };
  const ctx = {
    page: 'account', locked: false, activeId: 'a', win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    customerStore: { list: () => [] }, findAcc: (id) => accs.find((x) => x.id === id), isLite: (x) => x.mode === 'lite',
    views: new Map([['a', { webContents: wc }]]), problems: new Set(), parkedCustomer: () => false,
    liteChat: () => ({ jid: liteJid, view: { jid: liteJid, title: '' } }),
    liteHost: { peerNumber: async (id, jid) => (jid === '22233344455566@lid' ? '33612345678' : '') },
    onPeer: (acc, info) => got.push({ acc, info }),
  };
  const pc = setupPeerClock(ctx);
  pc.stop();
  await pc.tick();
  assert.deepEqual(got.at(-1), { acc: 'a', info: { chat: '98765432101234@lid', title: 'Oliver Brown', digits: '447700900123', why: 'lid:contact' } });
  await pc.tick();
  assert.equal(got.at(-1).info.why, 'lid:contact', '记住的结果也带 why');
  wc.page = { chat: '11111111111111@lid', title: 'Anna' };
  await pc.tick();
  assert.equal(got.at(-1).info.why, 'name');
  wc.page = null;
  await pc.tick();
  assert.deepEqual(got.at(-1), { acc: 'a', info: null });
  ctx.activeId = 'l';
  await pc.tick();
  assert.deepEqual(got.at(-1), { acc: 'l', info: { chat: '22233344455566@lid', title: '', digits: '33612345678', why: 'lid:lite' } });
  // onPeer 出错不影响顶栏时间
  ctx.onPeer = () => { throw new Error('boom'); };
  const warn = console.warn; console.warn = () => {};
  liteJid = '4915112345678@s.whatsapp.net';
  await pc.tick();
  console.warn = warn;
  // 接起来：peer-clock 报的对话 -> 客户卡用哪个号码
  const h = harness();
  h.ipc.onPeer('a', { chat: '98765432101234@lid', title: 'Oliver Brown', digits: '447700900123', why: 'lid:contact' });
  assert.equal(h.last().peer, '447700900123');
  h.ipc.onPeer('a', { chat: '11111111111111@lid', title: 'Anna', digits: '447700900555', why: 'name' });
  assert.equal(h.last().chat, 'unknown');
  await h.flush();
});

test('peer-clock：新版无前缀对话弱缓存（why:name）在新线索出现后升级为已校验号码，群聊透传 @g.us', async () => {
  let calls = 0;
  const fakeWaPage = {
    readChatPeer: async (wc) => wc.page,
    lookupPeerPhone: async (_wc, r) => {
      calls += 1;
      if (Array.isArray(r.msgIds) && r.msgIds.includes('3EB0GROUP0000001')) {
        return { digits: '', chat: '120363012345678901@g.us', why: 'group', stores: [] };
      }
      if (Array.isArray(r.msgIds) && r.msgIds.includes('3EB0USA000000001')) {
        return { digits: '13125550100', chat: '13125550100@c.us', why: 'msg:message', stores: [] };
      }
      if (r.drawerPhone === '13125550142') {
        return { digits: '13125550142', chat: '', why: 'drawer:contact', stores: [] };
      }
      return { digits: '13125550100', chat: '', why: 'name', stores: [] };
    },
  };
  const orig = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === './wa-page' && parent && /peer-clock\.js$/.test(parent.filename)) return fakeWaPage;
    return orig.call(this, req, parent, ...rest);
  };
  delete require.cache[require.resolve('../src/peer-clock')];
  const { setupPeerClock } = require('../src/peer-clock');
  Module._load = orig;

  const zones = [];
  const h = harness();
  const wc = { isDestroyed: () => false, page: { chat: '', title: 'US Jane Doe 备注', msgIds: [], pair: null, drawerPhone: '' } };
  const ctx = {
    page: 'account', locked: false, activeId: 'a', win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: (_ch, msg) => zones.push(msg) } },
    customerStore: { list: () => [] }, findAcc: () => ({ id: 'a' }), isLite: () => false,
    views: new Map([['a', { webContents: wc }]]), problems: new Set(), parkedCustomer: () => false,
    liteChat: () => ({ jid: null, view: null }), liteHost: null,
    onPeer: (acc, info) => h.ipc.onPeer(acc, info),
  };
  const pc = setupPeerClock(ctx);
  pc.stop();

  // 第 1 拍：消息尚未渲染（msgIds 为空），按名字回退 why:'name' -> 顶栏 Chicago，但客户卡保持 unknown，且不写入共享 weakTitle 缓存
  await pc.tick();
  assert.equal(zones.at(-1).zone.place, 'Chicago');
  assert.equal(h.last().chat, 'unknown');
  assert.equal(calls, 1);
  // why:'name' 不写入共享 weakTitle，避免跨客缓存污染，再次 tick 会重新查询
  await pc.tick();
  assert.equal(calls, 2);

  // 第 2 拍：消息渲染完成（带 msgIds）-> 升级为 msg:message，客户卡立即认出号码
  wc.page = { chat: '', title: 'US Jane Doe 备注', msgIds: ['3EB0USA000000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(calls, 3);
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '13125550100');
  assert.equal(h.last().jid, '13125550100@c.us');
  // 已校验结果进入长缓存，不再重复查库
  await pc.tick();
  assert.equal(calls, 3);

  // 空对话：先未开抽屉（why:'name' -> unknown），再打开「聯絡人資料」抽屉（带 drawerPhone）-> 立即升级为 drawer:contact
  wc.page = { chat: '', title: 'US Mary Roe 备注', msgIds: [], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown');
  wc.page = { chat: '', title: 'US Mary Roe 备注', msgIds: [], pair: null, drawerPhone: '13125550142' };
  await pc.tick();
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '13125550142');

  // 新版无前缀群聊：反查出 @g.us 后透传为群聊，客户卡进入 group，顶栏回退 null
  wc.page = { chat: '', title: 'US Team Group', msgIds: ['3EB0GROUP0000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'group');
  assert.equal(zones.at(-1).zone, null);
  await h.flush();
});

test('peer-clock [B1/B2/I1]：同名互切、群与同名个人互切、过渡态残留旧 msgId、抽屉升级与未映射对话防穿透', async () => {
  const lookups = [];
  const msgToResult = {
    '3EB0ALEX_A_000001': { digits: '13125550111', chat: '13125550111@c.us', why: 'msg:message', stores: [] },
    '3EB0ALEX_B_000001': { digits: '14155550122', chat: '14155550122@c.us', why: 'msg:message', stores: [] },
    '3EB0ACME_GRP_0001': { digits: '', chat: '120363012345678901@g.us', why: 'group', stores: [] },
    '3EB0ACME_USR_0001': { digits: '13125550188', chat: '13125550188@c.us', why: 'msg:message', stores: [] },
    '3EB0OLD_CHAT_0001': { digits: '13125550100', chat: '13125550100@c.us', why: 'msg:message', stores: [] },
    '3EB0NEW_CHAT_0001': { digits: '12125550199', chat: '12125550199@c.us', why: 'msg:message', stores: [] },
    '3EB0DRW_UPG_00001': { digits: '13055550166', chat: '13055550166@c.us', why: 'msg:message', stores: [] },
  };
  const fakeWaPage = {
    readChatPeer: async (wc) => wc.page,
    lookupPeerPhone: async (_wc, r) => {
      lookups.push({ chat: r.chat, title: r.title, msgIds: [...(r.msgIds || [])], drawerPhone: r.drawerPhone || '' });
      if (Array.isArray(r.msgIds) && r.msgIds.length) {
        for (const id of r.msgIds) if (msgToResult[id]) return msgToResult[id];
      }
      if (r.drawerPhone) return { digits: r.drawerPhone, chat: '', why: 'drawer:contact', stores: [] };
      return { digits: '', chat: '', why: 'notfound', stores: [] };
    },
  };
  const orig = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === './wa-page' && parent && /peer-clock\.js$/.test(parent.filename)) return fakeWaPage;
    return orig.call(this, req, parent, ...rest);
  };
  delete require.cache[require.resolve('../src/peer-clock')];
  const { setupPeerClock } = require('../src/peer-clock');
  Module._load = orig;

  const h = harness();
  const wc = { isDestroyed: () => false, page: null };
  const ctx = {
    page: 'account', locked: false, activeId: 'a', win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    customerStore: { list: () => [] }, findAcc: () => ({ id: 'a' }), isLite: () => false,
    views: new Map([['a', { webContents: wc }]]), problems: new Set(), parkedCustomer: () => false,
    liteChat: () => ({ jid: null, view: null }), liteHost: null,
    onPeer: (acc, info) => h.ipc.onPeer(acc, info),
  };
  const pc = setupPeerClock(ctx);
  pc.stop();

  // B1-1：同名联系人互切（Alex Smith A -> Alex Smith B -> Alex Smith A），绝不串客
  wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0ALEX_A_000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '13125550111');
  wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0ALEX_B_000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '14155550122', '切换到同名第二位联系人必须立刻切换号码，绝不复用前一位缓存');
  const beforeBack = lookups.length;
  wc.page = { chat: '', title: 'Alex Smith', msgIds: ['3EB0ALEX_A_000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().peer, '13125550111', '切回第一位联系人应命中第一位缓存');
  assert.equal(lookups.length, beforeBack, '切回已缓存 msgId 不应重复查库');

  // B1-2：同名群聊与个人联系人互切（ACME Lash 群 <-> ACME Lash 单聊）
  wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0ACME_GRP_0001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'group');
  wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0ACME_USR_0001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '13125550188', '从同名群切到同名个人单聊必须立刻识别出个人号码');
  wc.page = { chat: '', title: 'ACME Lash', msgIds: ['3EB0ACME_GRP_0001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'group', '再切回同名群聊必须立刻回到 group');

  // B1-3：切对话过渡态首拍残留旧 msgId，下一拍新 msgId 到达后必须立刻纠正为新客户（不被纯标题 10 分钟强缓存锁死）
  wc.page = { chat: '', title: 'New Client Transition', msgIds: ['3EB0OLD_CHAT_0001'], pair: null, drawerPhone: '' };
  await pc.tick();
  wc.page = { chat: '', title: 'New Client Transition', msgIds: ['3EB0NEW_CHAT_0001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '12125550199', '新 msgId 到达后必须立刻纠正为新客户号码');

  // B2-upgrade：drawer:contact 在无 msgIds 过渡态命中后，后续加载出 msgIds 时必须仍能升级/覆盖校验
  wc.page = { chat: '', title: 'Drawer Upgrade User', msgIds: [], pair: null, drawerPhone: '13125550142' };
  await pc.tick();
  assert.equal(h.last().peer, '13125550142');
  wc.page = { chat: '', title: 'Drawer Upgrade User', msgIds: ['3EB0DRW_UPG_00001'], pair: null, drawerPhone: '13125550142' };
  await pc.tick();
  assert.equal(h.last().peer, '13055550166', '加载出 msgIds 后必须以权威反查结果覆盖 drawer:contact');
  assert.equal(h.last().jid, '13055550166@c.us');

  // I1：活跃未映射对话在 MISS_MS 内连续 5 拍滚动新消息，lookupPeerPhone 仅首拍查 1 次，不得每条新消息反复穿透全库扫描
  const nUnmapStart = lookups.length;
  for (let i = 1; i <= 5; i += 1) {
    const winIds = Array.from({ length: i }, (_, k) => `3EB0UNMAP_MSG_000${k + 1}`);
    wc.page = { chat: '', title: 'Active Unmapped Peer', msgIds: winIds, pair: null, drawerPhone: '' };
    await pc.tick();
  }
  assert.equal(lookups.length - nUnmapStart, 1, '活跃未映射无前缀对话 5 拍滚动新消息在 MISS_MS 内只能查 1 次');
  const nLidUnmapStart = lookups.length;
  for (let i = 1; i <= 5; i += 1) {
    wc.page = { chat: '55599988877766@lid', title: 'Active Unmapped Lid', msgIds: [`3EB0UNMAPLID_000${i}`], pair: null, drawerPhone: '' };
    await pc.tick();
  }
  assert.equal(lookups.length - nLidUnmapStart, 1, '活跃未映射 @lid 对话 5 拍新消息在 MISS_MS 内只能查 1 次');
  await h.flush();
});

test('peer-clock：改备注名触发 title_mismatch 时单帧拦截、连续 2 帧同锚点晋升 msg:stable 并通过客户卡信任链，切对话/群/超时/变号清空', async () => {
  let fakeNow = 1_700_000_000_000;
  let nextResp = null;
  let lookupCount = 0;
  const peers = [];
  const fakeWaPage = {
    readChatPeer: async (wc) => wc.page,
    lookupPeerPhone: async () => {
      lookupCount += 1;
      return nextResp;
    },
  };
  const orig = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === './wa-page' && parent && /peer-clock\.js$/.test(parent.filename)) return fakeWaPage;
    return orig.call(this, req, parent, ...rest);
  };
  delete require.cache[require.resolve('../src/peer-clock')];
  const { setupPeerClock } = require('../src/peer-clock');
  Module._load = orig;

  const h = harness();
  const wcA = { isDestroyed: () => false, page: null };
  const wcB = { isDestroyed: () => false, page: null };
  const ctx = {
    page: 'account', locked: false, activeId: 'a', win: { isVisible: () => true, isMinimized: () => false },
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    customerStore: { list: () => [] }, findAcc: (id) => ({ id }), isLite: () => false,
    views: new Map([['a', { webContents: wcA }], ['b', { webContents: wcB }]]),
    problems: new Set(), parkedCustomer: () => false,
    liteChat: () => ({ jid: null, view: null }), liteHost: null,
    now: () => fakeNow,
    onPeer: (acc, info) => { peers.push({ acc, info }); h.ipc.onPeer(acc, info); },
  };
  const pc = setupPeerClock(ctx);
  pc.stop();

  // 1) 单帧 title_mismatch（带 candidate）：第 1 拍绝不采纳（彻底拦住切对话瞬时过渡帧）
  wcA.page = { chat: '', title: 'NL Clara Jansen - Order 99', msgIds: ['3EB0CLARA_0000001', '3EB0CLARA_0000002'], pair: null, drawerPhone: '' };
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31612345678', chat: '31612345678@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '第 1 帧 title_mismatch 绝不直接采纳');
  assert.equal(peers.at(-1).info.digits, '');

  // 2) 连续第 2 拍（2s 后，同 accId + 同归一化 title + 共享 msgIds，即便有新消息进入）-> 晋升 msg:stable 并通过客户卡信任链
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'nl  clara jansen - order 99', msgIds: ['3EB0CLARA_0000002', '3EB0CLARA_0000003'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(peers.at(-1).info.why, 'msg:stable');
  assert.equal(peers.at(-1).info.digits, '31612345678');
  assert.equal(peers.at(-1).info.chat, '31612345678@c.us');
  assert.equal(h.last().chat, 'peer', 'msg:stable 必须通过 crm/customers.js 的 TRUSTED_WHY 信任链');
  assert.equal(h.last().peer, '31612345678');
  const countAfterPromote = lookupCount;
  fakeNow += 2000;
  await pc.tick();
  assert.equal(lookupCount, countAfterPromote, '晋升 msg:stable 后同 msgIds 命中 byMsg 缓存，不重复扫库');

  // 2b) [R1 Blocker] 晋升 msg:stable 后对话连续新增消息 M3、M4：命中已校验 byMsg 锚点直接续期，零回退 unknown 闪断
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'nl  clara jansen - order 99', msgIds: ['3EB0CLARA_0000002', '3EB0CLARA_0000003', '3EB0CLARA_0000004'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(peers.at(-1).info.why, 'msg:stable', '新增消息 M3 时应由已校验 byMsg 锚点直接续期，绝不闪断');
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '31612345678');
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'nl  clara jansen - order 99', msgIds: ['3EB0CLARA_0000003', '3EB0CLARA_0000004', '3EB0CLARA_0000005'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(peers.at(-1).info.why, 'msg:stable', '再新增消息 M4 时继续平滑续期，零回退 unknown');
  assert.equal(h.last().chat, 'peer');
  assert.equal(h.last().peer, '31612345678');
  // 2c) 锚点续期防串客护栏：即使带着旧消息 ID，切到不同 title 或 candidate 变号/变 chat 仍严格阻断不续期
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'NL Different Title', msgIds: ['3EB0CLARA_0000004', '3EB0CLARA_0000005'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '带旧 msgId 但 title 变化时绝不走锚点续期');
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'nl  clara jansen - order 99', msgIds: ['3EB0CLARA_0000004', '3EB0CLARA_0000006'], pair: null, drawerPhone: '' };
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '4915198765432', chat: '4915198765432@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '带旧 msgId 但 candidate 变号时绝不走锚点续期');

  // 3) 切对话（title 变化）或 msgIds 完全不相交：绝不误晋升
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'NL Emma Bakker - Note', msgIds: ['3EB0EMMA_00000001'], pair: null, drawerPhone: '' };
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31687654321', chat: '31687654321@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown');
  // 3a) title 变了但 candidate 相同 -> 不晋升
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'NL Sophia Becker - Note', msgIds: ['3EB0EMMA_00000001'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', 'title 变化时绝不误晋升');
  // 3b) title 相同但 msgIds 不相交 -> 不晋升
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'NL Sophia Becker - Note', msgIds: ['3EB0OTHER_0000002'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', 'msgIds 无交集时绝不误晋升');

  // 4) 中间插群聊 / mixed_msg_chat -> 清空 pendingPhone，回到原对话仍需重新 2 帧确认
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'Team Ops Group', msgIds: ['3EB0GRP_000000001'], pair: null, drawerPhone: '' };
  nextResp = { digits: '', chat: '120363012345678901@g.us', why: 'group', stores: [] };
  await pc.tick();
  assert.equal(h.last().chat, 'group');
  fakeNow += 2000;
  wcA.page = { chat: '', title: 'NL Sophia Becker - Note', msgIds: ['3EB0OTHER_0000002'], pair: null, drawerPhone: '' };
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31687654321', chat: '31687654321@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '经过群聊后旧 pendingPhone 已清空，不得首拍晋升');
  fakeNow += 2000;
  nextResp = { digits: '', chat: '', why: 'mixed_msg_chat', stores: [] };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown');
  fakeNow += 2000;
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '31687654321', chat: '31687654321@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '经过 mixed_msg_chat 后旧 pendingPhone 已清空');

  // 5) 超 TTL（>10s）：绝不晋升，仅重记为新第 1 帧
  fakeNow += 11_000;
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '超过 10s TTL 不得晋升');

  // 6) candidate 手机号或 chat 变化：绝不晋升，重记新 candidate
  fakeNow += 2000;
  nextResp = { digits: '', chat: '', why: 'title_mismatch', stores: [], candidate: { digits: '4915198765432', chat: '4915198765432@c.us' } };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', 'candidate 手机号变化时绝不晋升');

  // 7) 切账号（accId 变化）：绝不跨账号晋升
  ctx.activeId = 'b';
  fakeNow += 2000;
  wcB.page = { chat: '', title: 'NL Sophia Becker - Note', msgIds: ['3EB0OTHER_0000002'], pair: null, drawerPhone: '' };
  await pc.tick();
  assert.equal(h.last().chat, 'unknown', '切账号后绝不跨账号晋升');

  await h.flush();
});

test('crm:refresh force：查完才回答（查不到时回 ready + 空，界面才开新建表单）', async () => {
  const h = harness();
  await h.open(`${UK}@c.us`, '+44 7700 900999');
  const n = h.lookups();
  const r = await h.handlers['crm:refresh']({ force: true });
  assert.equal(h.lookups(), n + 1);
  assert.deepEqual([r.phase, r.customers.length, r.can.create, r.error], ['ready', 0, true, null]);
  // 连不上：回答里就带着错误，不开表单
  h.fake.next('net');
  const r2 = await h.handlers['crm:refresh']({ force: true });
  assert.deepEqual([r2.phase, r2.error && r2.error.kind], ['error', 'offline']);
  // 不 force：不等，照旧马上回
  const r3 = await h.handlers['crm:refresh']({});
  assert.equal(typeof r3.seq, 'number');
});

// 审计 917970c：来财开关后来才打开（ai/status 晚回）、换成员后，没换对话也要去查，不能一直「读取中…」
test('开关后打开：主进程 push 时就去查', async () => {
  const h = harness({ ready: false });
  await h.open(`${DE}@c.us`, 'Lena');
  await h.handlers['crm:get']();
  assert.equal(h.lookups(), 0);
  h.ready = true;
  h.ipc.push(); // main.js askCaps：customers:true 回来了
  await h.flush();
  assert.equal(h.lookups(), 1, '开关打开就查');
  assert.deepEqual([h.last().on, h.last().phase, h.last().customers.length], [true, 'ready', 1]);
  // peer-clock 接着报同一个对话：不重复查
  await h.open(`${DE}@c.us`, 'Lena');
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 1);
});

test('开关后打开、主进程没 push：peer-clock 下一次报同一个对话时去查', async () => {
  const h = harness({ ready: false });
  await h.open(`${DE}@c.us`, 'Lena');
  h.ready = true;
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 1);
  assert.deepEqual([h.last().phase, h.last().customers.length], ['ready', 1]);
});

test('换成员（重新登录、令牌换了）：清掉旧的、重新查，不显示空的 can', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 1);
  h.key = 'https://cloud.example|tokB';
  h.ipc.push();
  const mid = h.sent.at(-1).msg;
  assert.equal(mid.customers.length, 0, '旧成员的卡不给新成员看');
  assert.equal(mid.phase, 'loading', '在重新查：读取中');
  await h.flush();
  assert.equal(h.lookups(), 2, '换成员后马上重新查');
  assert.deepEqual([h.last().phase, h.last().customers.length, h.last().can.save], ['ready', 1, true]);
  // reset（退出登录再登回来）：也重新查
  h.ipc.reset();
  await h.flush();
  assert.equal(h.lookups(), 3);
  assert.equal(h.last().customers.length, 1);
});

test('查不到也不重复查；查询出错不自己一直重查', async () => {
  const h = harness();
  h.fake.next({ status: 500, error: 'failed' });
  await h.open(`${DE}@c.us`, 'Lena');
  h.ipc.push();
  await h.open(`${DE}@c.us`, 'Lena');
  await h.flush();
  assert.equal(h.lookups(), 1, '出错后等用户点重试');
  assert.deepEqual([h.last().phase, h.last().error.kind, h.last().error.text], ['error', 'failed', '没读到客户资料']);
});

test('查询出错说「没读到客户资料」，保存出错还说「保存没成功」', async () => {
  const h = harness();
  h.fake.next({ status: 403, error: 'forbidden' });
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.last().error.text, '没读到客户资料');
  h.fake.next({ status: 400, error: 'bad_peers' });
  await h.handlers['crm:refresh']({ force: true });
  assert.deepEqual([h.last().error.kind, h.last().error.text], ['rejected', '没读到客户资料']);
  await h.handlers['crm:refresh']({ force: true });
  const c = h.last().customers[0];
  h.fake.next({ status: 500, error: 'failed' });
  const r = await h.ipc.save({ id: c.id, version: c.version, fields: { note: 'x' }, base: { note: c.note }, peer: DE });
  assert.equal(r.error.text, '保存没成功');
});

test('保存、新建的 429：状态里带 wait，界面在按钮上倒计时', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  assert.deepEqual(h.last().wait, { save: 0, create: 0 });
  const c = h.last().customers[0];
  h.fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 90 } });
  await h.ipc.save({ id: c.id, version: c.version, fields: { note: 'x' }, base: { note: c.note }, peer: DE });
  assert.deepEqual(h.last().wait, { save: h.clock + 90_000, create: 0 }, '回答前推的状态里就有');
  assert.equal(h.last().error, null, '查询没出错：卡上不说');
  h.clock += 90_000;
  assert.deepEqual((await h.handlers['crm:get']()).wait, { save: 0, create: 0 }, '时间到了清掉');
});

// 审计 b1e8aa8：10 分钟到了，重新查的时候先显示旧卡（cached），查不成也留着旧卡和出错提示
test('缓存过期：重新查时显示旧卡；连不上留着旧卡；查到了换成新的；不多查', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 1);
  h.clock += 10 * 60 * 1000;
  h.fake.next('net');
  const before = h.sent.length;
  await h.open(`${DE}@c.us`, 'Lena'); // peer-clock 下一次报：过期了，去查
  assert.equal(h.lookups(), 2, '过期只查一次');
  const mid = h.sent.slice(before).map((x) => x.msg).find((m) => m.phase === 'loading');
  assert(mid, '推过「在查」');
  assert.deepEqual([mid.customers.length, mid.cached], [1, true], '查的时候显示旧卡');
  assert.deepEqual([h.last().phase, h.last().error.kind, h.last().customers.length, h.last().cached], ['error', 'offline', 1, true], '连不上：旧卡还在，带出错提示');
  await h.open(`${DE}@c.us`, 'Lena');
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 2, '出错后 peer-clock 再报也不自己查');
  // 点重试：查到了换成新的
  h.fake.customers[0].note = 'Neue Notiz';
  await h.handlers['crm:refresh']({ force: true });
  assert.deepEqual([h.last().phase, h.last().cached, h.last().error, h.last().customers[0].note], ['ready', false, null, 'Neue Notiz']);
  assert.equal(h.lookups(), 3);
});

// 审计 70afbf7：查询出过错（500、忙），后来保存成功了：错误提示不再挂着
test('查询出错后保存成功：清掉查询的错误', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  h.fake.next({ status: 500, error: 'failed' });
  await h.handlers['crm:refresh']({ force: true });
  assert.deepEqual([h.last().phase, h.last().error.kind], ['error', 'failed']);
  const c = h.last().customers[0];
  const r = await h.ipc.save({ id: c.id, version: c.version, fields: { note: 'Ruft Freitag an.' }, base: { note: c.note }, peer: DE });
  assert.equal(r.ok, true);
  assert.deepEqual([h.last().phase, h.last().error, h.last().customers[0].note], ['ready', null, 'Ruft Freitag an.']);
  // 撤销（也是保存）同样清掉
  h.fake.next({ status: 503, error: 'busy', extra: { retry_after_s: 1 } }, { status: 503, error: 'busy', extra: { retry_after_s: 1 } });
  await h.handlers['crm:refresh']({ force: true });
  assert.equal(h.last().error.kind, 'busy');
  h.undos.at(-1).fn();
  await h.flush();
  await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual([h.last().phase, h.last().error, h.last().customers[0].note], ['ready', null, c.note]);
});

test('crm:open-order [I1]：严格域名白名单、canOrder 校验、捕获 openExternal 异步 rejection 与锁屏拦截', async () => {
  const h = harness();
  h.server = 'https://laicrm.com';
  assert.equal(h.ipc.stateFor('a').canOrder, true, 'https://laicrm.com 允许下单');
  const ok = await h.handlers['crm:open-order']({ customerId: 'c-1' });
  assert.deepEqual(ok, { ok: true, url: 'https://laicrm.com/#order/new?customer=c-1' });
  assert.deepEqual(h.opened, ['https://laicrm.com/#order/new?customer=c-1']);

  assert.equal((await h.handlers['crm:open-order']({ customerId: '' })).ok, false);
  assert.equal((await h.handlers['crm:open-order']({ customerId: 'bad id\n' })).ok, false);

  // 非法/非白名单域名：canOrder 为 false 且 crm:open-order 返回 invalid_url
  for (const badServer of ['https://evil.example', 'https://laicrm.com:8443', 'https://laicrm.com.evil.com', 'http://laicrm.com', 'http://127.0.0.1:4321']) {
    h.server = badServer;
    assert.equal(h.ipc.stateFor('a').canOrder, false, `非白名单基址 ${badServer} 下 canOrder 必须为 false`);
    const badRes = await h.handlers['crm:open-order']({ customerId: 'c-1' });
    assert.deepEqual(badRes, { ok: false, error: 'invalid_url' }, `非白名单基址 ${badServer} 必须拦截`);
  }

  // openExternal 异步 reject 时必须捕获并返回 { ok: false, error: 'open_failed' }，零 unhandledRejection
  h.server = 'https://laicrm.com';
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  try {
    h.ctx.openExternal = () => Promise.reject(new Error('os open failed'));
    const failRes = await h.handlers['crm:open-order']({ customerId: 'c-1' });
    await new Promise((res) => setTimeout(res, 10));
    assert.deepEqual(failRes, { ok: false, error: 'open_failed' }, 'openExternal reject 返回 open_failed');
    assert.equal(unhandled, null, 'openExternal reject 不得产生 unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  h.ctx.openExternal = (url) => { h.opened.push(url); };
  h.ctx.locked = true;
  assert.equal((await h.handlers['crm:open-order']({ customerId: 'c-1' })).ok, false);
  assert.equal(h.opened.length, 1);

  // 测试模式允许 loopback / 显式测试基址
  const ht = harness({ allowTestOrderOrigin: true, testOrderBase: 'https://cloud.example' });
  ht.server = 'http://127.0.0.1:4321';
  assert.equal(ht.ipc.stateFor('a').canOrder, true);
  assert.deepEqual(
    await ht.handlers['crm:open-order']({ customerId: 'c-1' }),
    { ok: true, url: 'http://127.0.0.1:4321/#order/new?customer=c-1' },
  );
  ht.server = 'https://cloud.example';
  assert.equal(ht.ipc.stateFor('a').canOrder, true);
  assert.deepEqual(
    await ht.handlers['crm:open-order']({ customerId: 'c-1' }),
    { ok: true, url: 'https://cloud.example/#order/new?customer=c-1' },
  );
});

test('crm:search [I2]：customers/search 缺 can 或空 payment_methods 时禁止覆盖已有权限与付款方式', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const origCallCloud = h.ctx.translator.callCloud;
  // 先确认已记录真实权限（save: true, create: true）与付款方式
  await h.open('120363012345678901@g.us', 'Group Perm Check');
  assert.equal(h.last().can.save, true);
  assert.equal(h.last().can.create, true);
  assert.ok(h.last().payment_methods.length > 0);
  const prevMethods = [...h.last().payment_methods];

  // 1. customers/search 返回带 payment_methods 但缺 can：严禁把 lastCan 覆盖成 save:false/create:false
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/search') {
      return {
        status: 200,
        json: {
          ok: true,
          customers: [h.fake.out(h.fake.customers[0], DE)],
          payment_methods: ['PayPal', 'Wire'],
        },
      };
    }
    return origCallCloud(path, body, signal, opts);
  };
  let r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(r.ok, true);
  let st = h.ipc.stateFor('a');
  assert.equal(st.can.save, true, 'search 缺 can 时不得覆盖已有 save 权限');
  assert.equal(st.can.create, true, 'search 缺 can 时不得覆盖已有 create 权限');
  assert.deepEqual(st.payment_methods, ['PayPal', 'Wire']);

  // 2. customers/search 返回合法 can 但空 payment_methods：更新 can，不清空已有 payment_methods
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/search') {
      return {
        status: 200,
        json: {
          ok: true,
          customers: [h.fake.out(h.fake.customers[0], DE)],
          can: { save: true, create: false, editable: ['note'] },
          payment_methods: [],
        },
      };
    }
    return origCallCloud(path, body, signal, opts);
  };
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(r.ok, true);
  st = h.ipc.stateFor('a');
  assert.equal(st.can.create, false);
  assert.deepEqual(st.can.editable, ['note']);
  assert.deepEqual(st.payment_methods, ['PayPal', 'Wire'], '空 payment_methods 不得清空已有付款方式');
  assert.ok(prevMethods.length > 0);
});

test('状态 C [I3]：编辑保存/404 gone/撤销切聊后绝不把 notice 误贴或误清到新对话', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const c1 = h.last().customers[0];

  // 绑定到群聊 1
  await h.open('120363011111111111@g.us', 'Group One');
  const g1Key = h.last().chatKey;
  await h.handlers['crm:bind']({ customerId: c1.id, accountId: 'a', chatKey: g1Key });
  assert.equal(h.last().manualBound, true);

  // 1. 群聊 1 发起状态 C 保存，请求在途期间切到群聊 2，结果返回 404 gone：不得把 notice 贴到群聊 2
  let releaseSave;
  const origCallCloud = h.ctx.translator.callCloud;
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/save') {
      await new Promise((res) => { releaseSave = res; });
      return { status: 404, json: { error: 'not_found' } };
    }
    return origCallCloud(path, body, signal, opts);
  };
  const pGone = h.ipc.save({ id: c1.id, version: c1.version, fields: { note: 'Group 1 edit' }, base: { note: c1.note }, peer: '' });
  await h.open('120363022222222222@g.us', 'Group Two');
  releaseSave();
  const rGone = await pGone;
  assert.equal(rGone.gone, true);
  assert.equal(h.ipc.stateFor('a').chatKey, 'jid:120363022222222222@g.us');
  assert.equal(h.ipc.stateFor('a').notice, '', '切到群聊 2 后，群聊 1 的 404 gone 不得把 notice 贴到群聊 2');

  // 2. 群聊 1 正常保存并注册撤销 -> 切到群聊 2 -> 触发撤销失败 -> 不得把「没撤销成」贴到群聊 2
  h.ctx.translator.callCloud = origCallCloud;
  await h.open(`${DE}@c.us`, 'Lena');
  const cFresh = h.last().customers[0];
  await h.open('120363011111111111@g.us', 'Group One');
  await h.handlers['crm:bind']({ customerId: cFresh.id, accountId: 'a', chatKey: g1Key });
  const rOk = await h.ipc.save({ id: cFresh.id, version: cFresh.version, fields: { note: 'Updated in G1' }, base: { note: cFresh.note }, peer: '' });
  assert.equal(rOk.ok, true);
  assert.ok(h.undos.length > 0);
  await h.open('120363022222222222@g.us', 'Group Two');
  h.fake.next({ status: 500, error: 'failed' });
  h.undos.at(-1).fn();
  await h.flush();
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(h.ipc.stateFor('a').chatKey, 'jid:120363022222222222@g.us');
  assert.equal(h.ipc.stateFor('a').notice, '', '切到群聊 2 后，群聊 1 撤销失败不得把「没撤销成」贴到群聊 2');

  // 3. 群聊 1 发起状态 C 保存，在途切到群聊 2（群聊 2 自己带有 notice），群聊 1 保存成功后不得清掉群聊 2 的 notice
  await h.open('120363011111111111@g.us', 'Group One');
  const curG1 = h.ipc.stateFor('a').customers[0];
  let releaseOk;
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/save') {
      await new Promise((res) => { releaseOk = res; });
      return origCallCloud(path, body, signal, opts);
    }
    return origCallCloud(path, body, signal, opts);
  };
  const pOk2 = h.ipc.save({ id: curG1.id, version: curG1.version, fields: { note: 'Second G1 edit' }, base: { note: curG1.note }, peer: '' });
  await h.open('120363022222222222@g.us', 'Group Two');
  // 给群聊 2 制造自己的 notice（直接在群聊 2 绑定并 404 gone 触发合法 notice）
  const c2 = h.fake.out(h.fake.customers[1], FR);
  await h.open(`${FR}@c.us`, 'Claire');
  await h.open('120363022222222222@g.us', 'Group Two');
  await h.handlers['crm:bind']({ customerId: c2.id, accountId: 'a', chatKey: 'jid:120363022222222222@g.us' });
  const savedCall = h.ctx.translator.callCloud;
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/save' && body.id === c2.id) return { status: 404, json: { error: 'not_found' } };
    return savedCall(path, body, signal, opts);
  };
  await h.ipc.save({ id: c2.id, version: c2.version, fields: { note: 'G2 gone' }, base: { note: c2.note }, peer: '' });
  assert.ok(h.ipc.stateFor('a').notice, '群聊 2 自身产生 notice');
  const g2Notice = h.ipc.stateFor('a').notice;
  releaseOk();
  await pOk2;
  assert.equal(h.ipc.stateFor('a').notice, g2Notice, '群聊 1 迟到保存成功不得清掉群聊 2 自己的 notice');
});

test('crm:search：支持云端 404 静默降级、缓存搜索、号码直查与本地线索反查真实来财客户', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  // 1. 空查询返回当前成员已缓存客户
  let r = await h.handlers['crm:search']({ query: '', accountId: 'a' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.customers.map((c) => c.id), ['c-1']);

  // 2. 搜品牌名（假来财未实现 search -> 404 静默降级，仍命中缓存）
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(r.ok, true);
  assert.equal(r.cloudSearch, false);
  assert.deepEqual(r.customers.map((c) => c.id), ['c-1']);
  const searchCalls = h.fake.calls.filter((x) => x.route === 'search').length;
  assert.equal(searchCalls, 1);

  // 3. 404 后不再重复发 search 请求；输入完整号码直查来财 customers/lookup
  r = await h.handlers['crm:search']({ query: '+33 6 12 34 56 78', accountId: 'a' });
  assert.equal(r.ok, true);
  assert.equal(h.fake.calls.filter((x) => x.route === 'search').length, 1);
  assert.deepEqual(r.customers.map((c) => c.id), ['c-2', 'c-3']);

  // 3b. 404 后 10 分钟内不再问云端，10 分钟后再试一次（服务端后来上线了 search 也能用上）
  h.clock += 10 * 60 * 1000 - 1;
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(h.fake.calls.filter((x) => x.route === 'search').length, 1, '10 分钟内不再发 search');
  assert.equal(r.cloudSearch, false);
  h.clock += 1;
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(h.fake.calls.filter((x) => x.route === 'search').length, 2, '10 分钟后再问一次云端');
  assert.equal(r.cloudSearch, false, '又是 404：仍按不支持');
  assert.equal(r.cloudFailed, undefined, '404 不算出错');

  // 3c. 又过 10 分钟，服务端这回支持了：200 解析云端客户，之后每次输入都直接问云端（不再等）
  h.clock += 10 * 60 * 1000;
  const origCallCloud = h.ctx.translator.callCloud;
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/search') {
      h.fake.calls.push({ route: 'search', body });
      return { status: 200, json: { ok: true, customers: [h.fake.out(h.fake.customers[1], FR)] } };
    }
    return origCallCloud(path, body, signal, opts);
  };
  r = await h.handlers['crm:search']({ query: 'Martin', accountId: 'a' });
  assert.equal(h.fake.calls.filter((x) => x.route === 'search').length, 3, '10 分钟后又问了云端');
  assert.equal(r.cloudSearch, true, '云端答了：按支持');
  assert.ok(r.customers.some((c) => c.id === h.fake.customers[1].id), '结果里有云端回来的客户');
  r = await h.handlers['crm:search']({ query: 'Marti', accountId: 'a' });
  assert.equal(h.fake.calls.filter((x) => x.route === 'search').length, 4, '支持以后下一次输入马上问云端');
  assert.equal(r.cloudSearch, true);
  h.ctx.translator.callCloud = origCallCloud;

  // 4. 换成员缓存与搜索池立即清空
  h.key = 'https://cloud.example|tokB';
  r = await h.handlers['crm:search']({ query: '', accountId: 'a' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.customers, []);
});

test('crm:search：云端出错（429、5xx、断网）标 cloudFailed 并照样给本地结果；200 解析云端客户', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena'); // c-1 进缓存
  const origCallCloud = h.ctx.translator.callCloud;
  let searchCalls = 0;
  const failWith = (mk) => {
    h.ctx.translator.callCloud = async (path, body, signal, opts) => {
      if (path === 'customers/search') { searchCalls += 1; return mk(); }
      return origCallCloud(path, body, signal, opts);
    };
  };
  for (const [why, mk] of [
    ['500', () => ({ status: 500, json: { error: 'server' } })],
    ['429', () => ({ status: 429, json: { error: 'rate' }, retryAfter: 1000 })],
    ['断网', () => { throw new Error('net down'); }],
    ['200 但回答坏了', () => ({ status: 200, json: { ok: false } })],
  ]) {
    failWith(mk);
    const r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
    assert.equal(r.ok, true, why);
    assert.equal(r.cloudFailed, true, `${why}：cloudFailed`);
    assert.equal(r.cloudSearch, true, `${why}：不当成不支持`);
    assert.deepEqual(r.customers.map((c) => c.id), ['c-1'], `${why}：照样给本地命中`);
    h.clock += 1000; // 过了 429 的等待
  }
  // 出错不进 10 分钟冷却：下一次立刻再问
  const before = searchCalls;
  failWith(() => ({ status: 200, json: { ok: true, customers: [h.fake.out(h.fake.customers[1], FR)] } }));
  const r = await h.handlers['crm:search']({ query: 'Martin', accountId: 'a' });
  assert.equal(searchCalls, before + 1);
  assert.equal(r.ok, true);
  assert.equal(r.cloudSearch, true);
  assert.equal(r.cloudFailed, undefined);
  assert.deepEqual(r.customers.map((c) => c.id), [h.fake.customers[1].id], '200：用云端回来的客户');
});

test('crm:search：404 冷却期里换成员，新成员立刻问云端', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena');
  const searches = () => h.fake.calls.filter((x) => x.route === 'search').length;
  let r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(r.cloudSearch, false);
  assert.equal(searches(), 1);
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(searches(), 1, '同一成员冷却期内不再问');
  h.key = 'https://cloud.example|tokB';
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(searches(), 2, '换成员后清掉冷却，马上问云端');
});

test('crm:search：429 带 retryAfter，等待期内不问云端（cloudFailed，给本地结果），过了再问', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena'); // c-1 进缓存
  const origCallCloud = h.ctx.translator.callCloud;
  let searchCalls = 0;
  let reply = () => ({ status: 429, json: { error: 'rate' }, retryAfter: 30_000 });
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/search') { searchCalls += 1; return reply(); }
    return origCallCloud(path, body, signal, opts);
  };
  let r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(searchCalls, 1);
  assert.equal(r.cloudFailed, true);
  h.clock += 29_999;
  r = await h.handlers['crm:search']({ query: 'Schneide', accountId: 'a' });
  assert.equal(searchCalls, 1, '等待期内不再发 search');
  assert.equal(r.ok, true);
  assert.equal(r.cloudFailed, true, '等待期内按出错');
  assert.deepEqual(r.customers.map((c) => c.id), ['c-1'], '等待期内照样给本地命中');
  h.clock += 1;
  reply = () => ({ status: 200, json: { ok: true, customers: [] } });
  r = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(searchCalls, 2, '等待过了再问云端');
  assert.equal(r.cloudFailed, undefined);
});

test('状态 C 无号码/群聊：手动关联绝不改来财电话、切聊/切号/锁屏防串客、无前缀对话不按纯标题跨聊复用', async () => {
  const h = harness();
  await h.open(`${DE}@c.us`, 'Lena'); // 让 c-1 进入成员已查证池
  const savesBefore = h.fake.calls.filter((x) => x.route === 'save').length;

  // 进入群聊 1
  await h.open('120363012345678901@g.us', 'Nordic Lash Wholesale');
  const g1 = h.last();
  assert.equal(g1.chat, 'group');
  assert.equal(g1.manualBound, false);
  assert(g1.chatKey.startsWith('jid:'));

  // 拒绝未查证伪造 ID
  const badBind = await h.handlers['crm:bind']({ customerId: 'c-forged', accountId: 'a', chatKey: g1.chatKey });
  assert.equal(badBind.ok, false);

  // 手动关联 c-1：不调用 save，绝不污染电话字段
  const b = await h.handlers['crm:bind']({ customerId: 'c-1', accountId: 'a', chatKey: g1.chatKey });
  assert.equal(b.ok, true);
  assert.equal(h.fake.calls.filter((x) => x.route === 'save').length, savesBefore, '状态 C 手动关联绝不调用 customers/save 改电话');
  assert.equal(h.last().manualBound, true);
  assert.equal(h.last().peer, '');
  assert.equal(h.last().customers[0].id, 'c-1');

  // 切到群聊 2：绝不串客
  await h.open('120363099999999999@g.us', 'Other Group');
  assert.equal(h.last().manualBound, false);
  assert.deepEqual(h.last().customers, []);

  // 切回群聊 1：同一会话内稳定 JID 保留关联
  await h.open('120363012345678901@g.us', 'Nordic Lash Wholesale');
  assert.equal(h.last().manualBound, true);
  assert.equal(h.last().customers[0].id, 'c-1');

  // 取消关联
  const ub = await h.handlers['crm:unbind']({ accountId: 'a', chatKey: g1.chatKey });
  assert.equal(ub.ok, true);
  assert.equal(h.last().manualBound, false);
  assert.deepEqual(h.last().customers, []);

  // 无前缀对话（chat 为空，仅 title）：切走再切回同名对话不复用旧绑定
  await h.open('', 'Alex Smith');
  const u1 = h.last();
  assert.equal(u1.chat, 'unknown');
  assert(u1.chatKey.startsWith('ephemeral:'));
  await h.handlers['crm:bind']({ customerId: 'c-1', accountId: 'a', chatKey: u1.chatKey });
  assert.equal(h.last().manualBound, true);
  await h.open('120363099999999999@g.us', 'Other Group');
  await h.open('', 'Alex Smith');
  assert.equal(h.last().manualBound, false, '无前缀同名对话切走再切回绝不复用旧绑定');

  // 状态 C 新建客户（手动输入国际号码）并自动绑定当前群聊
  await h.open('120363012345678901@g.us', 'Nordic Lash Wholesale');
  const g1Key = h.last().chatKey;
  const cr = await h.handlers['crm:create']({
    peer: '+49 170 5550194',
    name: 'Atelier Nord',
    fields: { country: '德国' },
    bindChat: true,
    accountId: 'a',
    chatKey: g1Key,
  });
  assert.equal(cr.ok, true);
  assert.equal(cr.created, true);
  assert.equal(h.last().manualBound, true);
  assert.equal(h.last().customers[0].name, 'Atelier Nord');

  // 锁屏立即清空手动关联
  h.ipc.onLock(true);
  assert.equal(h.ipc.stateFor('a').manualBound, false);
});

test('R1 [B1/I2]：searchCustomers 保留 productLine/product_types/wig；后续 lookup 缺失顶层字段时清空旧缓存', async () => {
  const h = harness();
  const origCallCloud = h.ctx.translator.callCloud;
  // 1. [B1] 先经 lookup 拿到无假发权限，再触发 customers/search 返回带 productLine/product_types/wig 的响应，不得丢弃
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/search') {
      return {
        status: 200,
        json: {
          ok: true,
          customers: [h.fake.out(h.fake.customers[0], DE)],
          can: { save: true, create: true, editable: ['note', 'product_type'], product_types: ['密排', '对毛'], productLine: { wig: false }, wig: false },
          product_types: ['密排', '对毛'],
          productLine: { wig: false },
        },
      };
    }
    return origCallCloud(path, body, signal, opts);
  };
  await h.open(`${DE}@c.us`, 'Lena');
  await h.open('120363012345678901@g.us', 'Group Wig Guard');
  const sr = await h.handlers['crm:search']({ query: 'Schneider', accountId: 'a' });
  assert.equal(sr.ok, true);
  let st = h.ipc.stateFor('a');
  assert.deepEqual(st.can.product_types, ['密排', '对毛'], 'B1: searchCustomers 不得丢弃 can.product_types');
  assert.deepEqual(st.can.productLine, { wig: false }, 'B1: searchCustomers 不得丢弃 can.productLine');
  assert.equal(st.can.wig, false, 'B1: searchCustomers 不得丢弃 can.wig');
  assert.deepEqual(st.product_types, ['密排', '对毛'], 'B1: searchCustomers 不得丢弃顶层 product_types');
  assert.deepEqual(st.productLine, { wig: false }, 'B1: searchCustomers 不得丢弃顶层 productLine');

  // 2. [I2] 后续完整 lookup 返回不再携带顶层 product_types / productLine 时，必须清空旧缓存，防止权限漂移
  h.ctx.translator.callCloud = async (path, body, signal, opts) => {
    if (path === 'customers/lookup') {
      return {
        status: 200,
        json: {
          ok: true,
          customers: [h.fake.out(h.fake.customers[1], FR)],
          can: { save: true, create: true, editable: ['note', 'product_type'] },
          payment_methods: h.fake.PAYMENT_METHODS,
        },
      };
    }
    return origCallCloud(path, body, signal, opts);
  };
  await h.open(`${FR}@c.us`, 'Claire');
  await h.open('120363012345678901@g.us', 'Group After Downgrade');
  st = h.ipc.stateFor('a');
  assert.equal('product_types' in st, false, 'I2: 完整 lookup 缺失顶层 product_types 时必须清空旧缓存');
  assert.equal('productLine' in st, false, 'I2: 完整 lookup 缺失顶层 productLine 时必须清空旧缓存');
});

test('matchedOf：单客/手动关联命中、未识别/多客歧义/群聊拦截、切聊/切号/换成员/锁屏/过期防串客且纯内存同步零请求', async () => {
  const h = harness();
  // 1. 单客命中（lookup 缓存命中），且 matchedOf 本身绝不发网络请求
  await h.open(`${DE}@c.us`, 'Lena');
  const lookupsBefore = h.lookups();
  const hit1 = h.ipc.matchedOf('a', { jid: `${DE}@c.us`, title: 'Lena', group: false });
  assert.equal(hit1 && hit1.id, 'c-1', '单聊单客缓存命中应返回唯一客户');
  assert.equal(h.ipc.matchedOf('a', `${DE}@c.us`).id, 'c-1', '按 crm chatKey 字符串校验命中');
  assert.equal(h.lookups(), lookupsBefore, 'matchedOf 纯内存同步读取，绝不触发网络请求');

  // 切换对话防串客：float 已切到新对话但 peer-clock 尚未更新时，hint.jid / hint.title 不匹配必须返回 null
  assert.equal(h.ipc.matchedOf('a', { jid: `${UK}@c.us`, title: 'Stranger', group: false }), null, 'jid 不匹配绝不串客');
  assert.equal(h.ipc.matchedOf('a', { jid: '', title: 'Other Person', group: false }), null, 'title 不匹配绝不串客');
  assert.equal(h.ipc.matchedOf('a', { jid: `${DE}@c.us`, title: 'Lena', group: true }), null, 'hint.group=true 一律拒绝');
  assert.equal(h.ipc.matchedOf('a', { jid: '120363012345678901@g.us', title: 'Lena' }), null, '群 JID 一律拒绝');

  // 切换账号防串客
  assert.equal(h.ipc.matchedOf('b', { jid: `${DE}@c.us`, title: 'Lena' }), null, '非活跃账号返回 null');
  h.ctx.activeId = 'b';
  assert.equal(h.ipc.matchedOf('a', { jid: `${DE}@c.us`, title: 'Lena' }), null, '切走活跃账号后旧账号返回 null');
  h.ctx.activeId = 'a';

  // 缓存过期（10 分钟）后返回 null，且不发请求
  h.clock += 10 * 60 * 1000;
  assert.equal(h.ipc.matchedOf('a', { jid: `${DE}@c.us`, title: 'Lena' }), null, '过期缓存不作为有效匹配注入');
  assert.equal(h.lookups(), lookupsBefore, '缓存过期时 matchedOf 仍绝不发网络请求');

  // 2. 多客歧义（FR 有 c-2 和 c-3 两位客户）返回 null
  await h.open(`${FR}@c.us`, 'Claire');
  assert.equal(h.last().customers.length, 2);
  assert.equal(h.ipc.matchedOf('a', { jid: `${FR}@c.us`, title: 'Claire', group: false }), null, '多客歧义时不注入');

  // 3. 查无客户（UK）返回 null
  await h.open(`${UK}@c.us`, '+44 7700 900999');
  assert.equal(h.last().customers.length, 0);
  assert.equal(h.ipc.matchedOf('a', { jid: `${UK}@c.us`, title: '+44 7700 900999', group: false }), null, '查无客户时不注入');

  // 4. 无号码单聊（unknown）手动关联 manualBinds 命中
  await h.open(`${DE}@c.us`, 'Lena'); // 让 c-1 进入当前成员 searchPool
  await h.open('98765432101234@lid', 'Oliver Brown');
  const lidKey = h.last().chatKey;
  assert.equal(h.ipc.matchedOf('a', { jid: '98765432101234@lid', title: 'Oliver Brown', group: false }), null, '未关联前返回 null');
  const br = await h.handlers['crm:bind']({ customerId: 'c-1', accountId: 'a', chatKey: lidKey });
  assert.equal(br.ok, true);
  const hitBind = h.ipc.matchedOf('a', { jid: '98765432101234@lid', title: 'Oliver Brown', group: false });
  assert.equal(hitBind && hitBind.id, 'c-1', '单聊手动关联 manualBinds 命中');
  assert.equal(h.ipc.matchedOf('a', { jid: '11111111111111@lid', title: 'Oliver Brown', group: false }), null, '不同 lid JID 不串客');

  // 5. 群聊即便存在手动关联，matchedOf 也一律返回 null
  await h.open('120363012345678901@g.us', 'Team DACH');
  const grpKey = h.last().chatKey;
  const gbr = await h.handlers['crm:bind']({ customerId: 'c-1', accountId: 'a', chatKey: grpKey });
  assert.equal(gbr.ok, true);
  assert.equal(h.last().manualBound, true);
  assert.equal(h.ipc.matchedOf('a', { jid: '120363012345678901@g.us', title: 'Team DACH', group: false }), null, '群聊即使已手动关联也不注入');
  assert.equal(h.ipc.matchedOf('a'), null, '群聊无 hint 也不注入');

  // 6. 锁屏、换成员、登出 / 未开通一律返回 null
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.ipc.matchedOf('a').id, 'c-1');
  h.ctx.locked = true;
  assert.equal(h.ipc.matchedOf('a'), null, '锁屏返回 null');
  h.ctx.locked = false;
  h.key = 'https://cloud.example|tokB';
  assert.equal(h.ipc.matchedOf('a'), null, '切换成员立即清空旧缓存并返回 null');
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.ipc.matchedOf('a').id, 'c-1');
  h.ready = false;
  assert.equal(h.ipc.matchedOf('a'), null, '未开通/登出返回 null');
  h.ready = true;
  h.ipc.reset();
  assert.equal(h.ipc.matchedOf('a'), null, 'reset 后返回 null');

  // 7. R1 [Blocker] 回归：对象 hint 缺 jid 且标题缺失/空对象时严格 fail-closed，绝不串客；带 jid/peer/chatKey 仍正常命中
  await h.open(`${DE}@c.us`, '');
  assert.equal(h.ipc.matchedOf('a', { jid: `${DE}@c.us`, title: '', group: false }).id, 'c-1', '带 jid 空标题（如轻量号）仍正常命中');
  assert.equal(h.ipc.matchedOf('a', { peer: DE }).id, 'c-1', '带 peer 仍正常命中');
  assert.equal(h.ipc.matchedOf('a', { chatKey: `${DE}@c.us` }).id, 'c-1', '带 chatKey 仍正常命中');
  assert.equal(
    h.ipc.matchedOf('a', { jid: '', title: 'Totally Different Stranger', group: false }),
    null,
    'peer 视图 title 为空且对象 hint 无 jid 时必须 fail-closed 返回 null'
  );
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(
    h.ipc.matchedOf('a', { jid: '', title: '', group: false }),
    null,
    '对象 hint 缺少 jid/title/chatKey/peer 全部锚点时必须 fail-closed 返回 null'
  );
  assert.equal(h.ipc.matchedOf('a', {}), null, '空对象 hint 必须 fail-closed 返回 null');
  assert.equal(h.ipc.matchedOf('a', 123), null, '非法非对象 hint 必须 fail-closed 返回 null');

  await h.open('98765432101234@lid', '');
  const emptyTitleLidKey = h.last().chatKey;
  const bindEmptyRes = await h.handlers['crm:bind']({ customerId: 'c-1', accountId: 'a', chatKey: emptyTitleLidKey });
  assert.equal(bindEmptyRes.ok, true);
  assert.equal(
    h.ipc.matchedOf('a', { jid: '', title: 'Different Person', group: false }),
    null,
    'unknown 已手动关联但视图 title 为空且 hint 无 jid 时必须 fail-closed 返回 null'
  );
  assert.equal(
    h.ipc.matchedOf('a', { jid: '98765432101234@lid', title: '', group: false }).id,
    'c-1',
    'unknown 已手动关联在提供匹配 jid 时仍正常命中'
  );
});

test('R1 Blocker 1 + Nit 2：快切 A->B->A 复用 inflight、多号同客、ensure/kick 自愈及群聊 JID 守卫', async () => {
  const h = harness({ debounceMs: 0 });
  let releaseA;
  const holdA = new Promise((r) => { releaseA = r; });
  const origCall = h.fake.call.bind(h.fake);
  h.ctx.translator.callCloud = async (route, body) => {
    if (route.includes('lookup') && Array.isArray(body.peers) && body.peers[0] === DE) {
      await holdA;
    }
    return origCall(route, body);
  };

  // 1) 快切 A -> B -> A（A 在途未返回时切走又切回，复用同一个 inflight Promise）
  h.ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.last().phase, 'loading', 'A 正在查询');
  h.ipc.onPeer('a', { chat: `${FR}@c.us`, title: 'Claire' });
  await new Promise((r) => setTimeout(r, 10));
  h.ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  releaseA();
  await h.flush();
  assert.equal(h.last().peer, DE);
  assert.equal(h.last().phase, 'ready', 'A->B->A 复用 inflight 完成后必须恢复 ready，绝不卡死 loading');
  assert.equal(h.last().customers[0].name, 'Salon Schneider');

  // 2) 多号同客：账号 a 与账号 b 同时查询同一个号码，共享 inflight
  const h2 = harness({ debounceMs: 0 });
  let releaseMulti;
  const holdMulti = new Promise((r) => { releaseMulti = r; });
  const origCall2 = h2.fake.call.bind(h2.fake);
  h2.ctx.translator.callCloud = async (route, body) => {
    if (route.includes('lookup') && Array.isArray(body.peers) && body.peers[0] === DE) await holdMulti;
    return origCall2(route, body);
  };
  h2.ipc.onPeer('a', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  h2.ctx.activeId = 'b';
  h2.ipc.onAccountChange('b');
  h2.ipc.onPeer('b', { chat: `${DE}@c.us`, title: 'Lena' });
  await new Promise((r) => setTimeout(r, 10));
  releaseMulti();
  await h2.flush();
  assert.equal(h2.last().accountId, 'b');
  assert.equal(h2.last().phase, 'ready', '多号同客共享 inflight 回包后第二个号必须恢复 ready');
  assert.equal(h2.last().customers[0].name, 'Salon Schneider');

  // 3) Nit 2：群聊 JID 即使数字部分与当前 peer 相同也不能被 onChatSwitch 误早退
  const switched = h.ipc.onChatSwitch('a', { chat: `${DE}@g.us`, title: 'Group Same Digits' });
  assert.equal(switched, true, '群聊 JID 不得因数字前缀与 peer 相同而早退');
  assert.equal(h.last().chat, 'switching');
});

test('客户头像问是不是客户（customerState）：工作台没开也查，用同一份缓存；不让后台识别跟着跑，查不成不留出错提示', async () => {
  const chat = { ok: true, chat: `${DE}@c.us`, title: 'Lena', group: false, msgs: [{ id: 'n1', out: false, text: 'My new mail: anna@weber-studio.example' }] };
  const extracts = (h) => h.fake.calls.filter((c) => c.route === 'extract').length;
  const h = harness({ panel: false });
  const observed = [];
  h.ipc.watch.observe = (o) => { observed.push(o.peer); return false; };
  await h.open(`${DE}@c.us`, 'Lena');
  assert.equal(h.lookups(), 0, '工作台没开：客户卡自己不查');
  // 来财连不上：说出错；工作台打开时照常自己再查，不是停在出错
  h.fake.next('net');
  assert.equal(await h.ipc.customerState(DE), 'error');
  assert.equal(h.ipc.stateFor('a').phase, 'loading');
  assert.equal(await h.ipc.customerState(DE), 'yes');
  const n = h.lookups();
  assert.equal(await h.ipc.customerState(DE), 'yes');
  assert.equal(h.lookups(), n, '缓存里有就不再问');
  h.ipc.onChat('a', chat.chat, chat);
  assert.deepEqual(observed, [], '工作台没开：后台识别不因为头像的查询开始');
  h.panel = true;
  h.ipc.onChat('a', chat.chat, chat);
  assert.deepEqual(observed, [DE], '工作台开了照常识别');
  assert.equal(h.lookups(), n, '客户卡用同一份缓存');
  assert.equal(extracts(h), 0);
  assert.equal(await h.ipc.customerState(UK), 'no');
  assert.equal(await h.ipc.customerState(''), 'wait');
  // 429 期间、锁着、没登录：不发请求
  h.fake.next({ status: 429, error: 'rate_limited', extra: { retry_after_s: 120 } });
  assert.equal(await h.ipc.customerState(FR), 'wait');
  const m = h.lookups();
  assert.equal(await h.ipc.customerState(FR), 'wait');
  h.clock += 121000;
  h.ctx.locked = true;
  assert.equal(await h.ipc.customerState(FR), 'wait');
  h.ctx.locked = false;
  h.ready = false;
  assert.equal(await h.ipc.customerState(FR), 'wait');
  assert.equal(h.lookups(), m);
  h.ready = true;
  assert.equal(await h.ipc.customerState(FR), 'yes');
});
