// AI 接口读写来财客户的自检：真的 src/crm/customer-ipc.js + src/mcp/api.js + src/mcp/crm-edit.js，来财用假的（scripts/fixtures/fake-customers.js）。
// 检查：没回的客户带上来财的资料、一批号码一次查完、来财慢或出错时照样给对话、按名字和标签找、改、新建、撞上别人刚改的、
// 没权限的项、几处一起改、撤销只改回自己改的。
// 运行：node scripts/check-mcp-crm.js（npm run check:mcp 里也会跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setupCustomerIpc } = require('../src/crm/customer-ipc');
const { fakeCustomers } = require('./fixtures/fake-customers');
const { Api, callApi } = require('../src/mcp/api');
const { overview } = require('../src/mcp/overview');
const { AiLog } = require('../src/mcp/customer-edit');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NOW = new Date(2026, 11, 4, 15, 0).getTime();
const MIN = 60000;
const DE = '4915112345678'; // Salon Schneider（c-1）
const FR = '33612345678'; // 两位客户：Beauté Martin（c-2）、Studio Rossi（c-3）
const UK = '447700900999'; // 来财里没有
const chat = (name, number, min) => ({ key: `${number}@c.us`, name, number, group: false, unread: 1, at: NOW - min * MIN, me: false, text: 'Hello', since: NOW - min * MIN, archived: false, muted: false, done: false, recent: [{ me: false, at: NOW - min * MIN, text: 'Hello' }] });

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-mcp-crm-'));
  const fake = fakeCustomers();
  let ready = true;
  let slow = 0;
  const undos = [];
  const ctx = {
    activeId: 'a1', locked: false,
    shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
    translator: { callCloud: async (route, body) => { if (slow) await new Promise((r) => { setTimeout(r, slow).unref(); }); return fake.call(route, body); } },
    crmReady: () => ready, crmKey: () => (ready ? 'k' : ''), crmServer: () => 'https://cloud.example',
    openExternal: () => {}, customerStore: { list: () => [] }, panelShown: () => false, offerUndo: (o, fn) => undos.push(fn), handleShell: () => {},
  };
  let clock = NOW;
  const crm = setupCustomerIpc(ctx, { now: () => clock, wait: async () => {}, debounceMs: 0 }).ai;
  const list = [chat('Lena', DE, 200), chat('Claire', FR, 90), chat('Oliver', UK, 30), ...Array.from({ length: 60 }, (_, i) => ({ ...chat(`Lead ${i}`, `49152000000${String(i).padStart(2, '0')}`, 10), me: true, since: 0 }))];
  const hooks = {
    listAccounts: () => [{ id: 'a1', name: 'Sales DE', mode: 'web', unread: 3, login: 'logged_in', status: 'ready', problem: '' }],
    checkLogin: async () => 'logged_in',
    readChats: async () => ({ ok: true, source: 'all', chats: list }),
    readMessages: async () => ({ ok: true, messages: [] }),
    listCustomers: () => { throw new Error('不该用本机名单'); },
    crmOn: () => crm.on(), crmLookup: (p) => crm.lookup(p), crmSearch: (q, n) => crm.search(q, n), crmGet: (o) => crm.get(o), crmSave: (d) => crm.save(d), crmCreate: (d) => crm.create(d),
  };
  const log = new AiLog({ dir, hooks, now: () => NOW });
  let notes = [];
  const newApi = () => { const a = new Api({ hooks, log, client: 'AGY', now: () => NOW }); a.warn = (m) => notes.push(m); return a; };
  const wa = new Proxy({}, { get: (_t, name) => (...args) => { notes = []; return callApi(newApi(), name, args, { canAct: true }); } });
  const err = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  const lookups = () => fake.calls.filter((c) => c.route === 'lookup');
  const card = (id) => fake.customers.find((c) => c.id === id);

  // ---------- 看 ----------
  let r = await wa.waiting();
  check(r.length === 3 && r[0].chat === 'Lena' && r[0].customer === 'Salon Schneider' && r[0].stage === '报价中' && r[0].level === 'A级钻石客户' && r[0].country === '德国' && !('customer' in r[2]), '没回的客户带着来财的名称、国家、阶段、等级，来财里没有的不带');
  check(lookups().length === 1 && eq(lookups()[0].body.peers, [DE, FR, UK]), '三个号码一次查完');
  const text = await overview(newApi());
  check(/客户 Salon Schneider，德国，阶段 报价中，等级 A级钻石客户/.test(text) && lookups().length === 1, '总览里也有，刚查过的不再问来财');
  r = await wa.customers();
  check(lookups().length === 3 && lookups().slice(1).every((c) => c.body.peers.length <= 50) && r.length === 3 && r[0].account === 'Sales DE' && r.some((c) => c.id === 'c-1' && c.chat === 'Lena'), '不填 query：最近聊过的客户，60 多个号码分两次查，写着在哪个对话');
  fake.next({ status: 200, body: { ok: true, customers: [{ ...card('c-1'), id: 'c-9', name: 'Schneider Lashes' }] } });
  r = await wa.customers('Schneider');
  check(eq(r.map((c) => c.id).sort(), ['c-1', 'c-9']) && !notes.length, '按名字找：来财搜到的和见过的合在一起');
  r = await wa.customers({ query: 'lena' });
  check(r.find((c) => c.id === 'c-1')?.email === 'lena@salon-schneider.example' && /来财这次没回答搜索/.test(notes.join()), '来财没回答搜索：给见过的，并说明');
  clock += 11 * MIN;
  slow = 4000;
  let t = Date.now();
  r = await wa.waiting();
  check(r.length === 3 && !r[0].customer && Date.now() - t < 3500 && /这次没带来财的客户资料：来财没及时回答/.test(notes.join()), `来财 4 秒没回答：先给对话，写明没带客户资料（${Date.now() - t} 毫秒）`);
  slow = 0;
  await new Promise((x) => { setTimeout(x, 2000); });
  clock += 11 * MIN;
  fake.next('net');
  r = await overview(newApi());
  check(/1\. Lena（/.test(r) && /这次没带来财的客户资料：/.test(r), '连不上来财：总览照样给，最后写一句');

  // ---------- 改 ----------
  r = await wa.saveCustomer({ phone: '+49 (0)151 12345678', addTags: ['Wholesale'], appendNote: 'Wants 50 trays', followUpAt: '2026-12-10', country: '德国' });
  check(r.id === 'c-1' && !r.created && eq(r.changed.sort(), ['next_follow', 'note', 'tags']) && card('c-1').tags.includes('Wholesale') && /Wants 50 trays$/.test(card('c-1').note) && card('c-1').next_follow === '2026-12-10', '按号码改标签、备注、下次跟进；没变的不算改');
  check(!undos.length && log.view()[0].customer === 'Salon Schneider' && log.view()[0].account === '来财' && log.view()[0].changes.length === 3, '操作记录里写着改了什么；底部的「撤销」条留给用户自己的操作');
  const saves = () => fake.calls.filter((c) => c.route === 'save').length;
  const n0 = saves();
  r = await wa.saveCustomer({ id: 'c-1', addTags: ['wholesale'] });
  check(eq(r.changed, []) && saves() === n0, '一样的不再存');
  const day = card('c-1').next_follow;
  card('c-1').next_follow = '2025-01-06';
  r = await wa.saveCustomer({ id: 'c-1', followUpAt: '2025-01-06' });
  check(eq(r.changed, []) && /2025-01-07 已经过去了/.test(await wa.saveCustomer({ id: 'c-1', followUpAt: '2025-01-07' }).catch((e) => e.message)), '过了的跟进时间原样交回来不报错；新填一个过去的会说今天几号');
  card('c-1').next_follow = day;
  await Promise.all([wa.saveCustomer({ id: 'c-1', addTags: ['A1'] }), wa.saveCustomer({ id: 'c-1', addTags: ['A2'] })]);
  const api1 = newApi();
  await Promise.all(['B1', 'B2', 'B3'].map((x) => callApi(api1, 'saveCustomer', [{ id: 'c-1', addTags: [x] }], { canAct: true })));
  check(['A1', 'A2', 'B1', 'B2', 'B3'].every((x) => card('c-1').tags.includes(x)), '同时给一位客户加几个标签，一段脚本里的、几段脚本的都加上了');
  check(/有 2 位客户：.*Beauté Martin（id c-2）.*请填 id/.test(await err(wa.saveCustomer({ phone: `+${FR}`, note: 'x' }))), '一个号码两位客户：不猜');
  check(/要到来财里改/.test(await err(wa.saveCustomer({ id: 'c-1', name: 'New name' }))) && /要写全，带国家码/.test(await err(wa.saveCustomer({ phone: '0151 12345678', note: 'x' }))) && /要给 id/.test(await err(wa.saveCustomer({ note: 'x' }))), '改不了名称、号码没写全、没说是谁：说清楚');
  fake.can = { save: true, create: true, editable: ['note', 'tags'] };
  check(/不能改「邮箱」/.test(await err(wa.saveCustomer({ id: 'c-1', email: 'new@salon.example', note: 'y' }))) && card('c-1').note !== 'y', '来财没给权限的项：一项都不改');
  fake.can = { save: true, create: true, editable: fake.FIELDS || ['contact', 'country', 'email', 'address', 'tags', 'note', 'next_follow'] };
  const old = card('c-1').note;
  fake.next(null, () => { card('c-1').note = 'Changed on the web'; card('c-1').version += 1; return null; });
  const clash = await err(wa.saveCustomer({ id: 'c-1', note: 'From AI' }));
  check(/「备注」在来财里刚被别人改过，没有存/.test(clash) && card('c-1').note === 'Changed on the web', `存的那一刻别人刚改过同一项：不盖掉（${clash}）`);
  card('c-1').note = old;
  check(/号码不对，要写全/.test(await err(wa.saveCustomer({ phone: '+49 12345', note: 'x' }))), '号码太短：说清楚，不报程序错误');
  const tags = [...card('c-1').tags];
  r = await wa.saveCustomer({ id: 'c-1', note: null, tags: null, country: null, addTags: [null] });
  check(eq(r.changed, []) && card('c-1').note === old && eq(card('c-1').tags, tags), '给 null 当没给：不清空，也没有叫「null」的标签');
  const ctrl = new AbortController();
  const api2 = newApi();
  api2.signal = ctrl.signal;
  const n1 = saves();
  fake.next(() => { ctrl.abort(); return null; });
  const halted = await err(callApi(api2, 'saveCustomer', [{ id: 'c-1', note: 'Too late' }], { canAct: true }));
  check(/已停止/.test(halted) && saves() === n1 && card('c-1').note === old, '查客户的时候按了停止：不再存');
  ready = false;
  check(/本机的客户名单没有 email/.test(await err(wa.saveCustomer({ account: 'a1', phone: `+${DE}`, email: 'a@b.example' }))), '没连来财时，说明这一项本机没有');
  ready = true;

  // ---------- 新建 ----------
  check(/新建要给 name/.test(await err(wa.saveCustomer({ phone: `+${UK}`, note: 'x' }))), '新建没给名称：说清楚');
  check(/已经有同名的客户「Salon Schneider」（id c-1）/.test(await err(wa.saveCustomer({ phone: `+${UK}`, name: 'Salon Schneider' }))), '同名的不重复建');
  r = await wa.saveCustomer({ phone: `+${UK}`, name: 'Brown Lashes', contact: 'Oliver Brown', tags: ['Lead'] });
  check(r.created && card(r.id).name === 'Brown Lashes' && card(r.id).contact === 'Oliver Brown' && /在来财新建了客户「Brown Lashes」/.test(log.view()[0].text), '新建，操作记录里有');

  // ---------- 撤销 ----------
  await wa.saveCustomer({ id: 'c-1', note: 'AI note', country: '奥地利' });
  const e = log.view()[0].id;
  card('c-1').country = '瑞士';
  card('c-1').version += 1;
  r = await log.undo(e);
  check(r.ok && card('c-1').note === old && card('c-1').country === '瑞士' && /「国家地区」之后又被改过，没动/.test(r.message), `撤销只改回 AI 改的、之后没人动过的（${r.message}）`);
  check(!(await log.undo(e)).ok, '撤销过的不能再撤');
  ctx.locked = true;
  check(!crm.on(), '锁着的时候不用来财');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
