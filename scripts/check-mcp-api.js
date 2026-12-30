// AI 脚本里能用的每个函数（wa.xxx，src/mcp/api.js）的自检：不需要 Electron，用假的聊天、话术、翻译，和真的客户名单存储。
// 检查：参数两种写法、找账号和对话（重名、号码写法）、没回的客户算得对不对、客户时间、话术、翻译、打开对话、草稿、
// 客户资料的新建和修改、AI 操作记录的撤销。
// 运行：node scripts/check-mcp-api.js（npm run check:mcp 里也会跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Api, METHODS, callApi, normalizePhone } = require('../src/mcp/api');
const { overview } = require('../src/mcp/overview');
const { AiLog, LOG_MAX } = require('../src/mcp/customer-edit');
const { normLang, phoneDigits, localNow, daypart, LANG_NAMES } = require('../src/mcp/helpers');
const { LANGS } = require('../src/translate');
const { Records } = require('../src/records');
const { customerHooks } = require('../src/customer-mcp');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const NOW = new Date(2026, 9, 27, 15, 0).getTime();
const MIN = 60000;
const DAY = 1440 * MIN;
const ago = (min) => NOW - min * MIN;
const chat = (name, number, o = {}) => ({ key: number ? `${number}@c.us` : name, name, number, group: false, unread: 0, at: ago(60), me: false, text: 'Hello', since: ago(60), archived: false, muted: false, done: false, ...o });

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-api-'));
  const accounts = [
    { id: 'a1', name: 'Sales DE', mode: 'web', unread: 2, login: 'logged_in', status: 'ready', active: true },
    { id: 'a2', name: 'Sales FR', mode: 'lite', unread: 0, login: 'logged_in', status: 'ready' },
    { id: 'a3', name: 'Sales DE 2', mode: 'web', unread: 0, login: 'needs_qr', status: 'ready' },
    { id: 'a4', name: 'Parked', mode: 'web', parked: true },
  ];
  const store = new Records(dir, 'customers');
  const findAcc = (id) => accounts.find((a) => a.id === id && !a.parked);
  const st = { calls: [], tr: [], trBusy: 0, trMax: 0, open: { result: 'opened' }, draft: { result: 'placed' }, remove: 'removed', act: 'done', source: 'all', msgs: null };
  const chats = {
    a1: [
      chat('Jürgen Müller', '491701234567', { text: 'Preis?', at: ago(5), since: ago(200), unread: 3, recent: [{ me: true, at: ago(300), text: 'Hi' }, { me: false, at: ago(200), text: 'Hallo' }, { me: false, at: ago(5), text: 'Preis?' }] }),
      chat('Anna Weber', '491511111111', { me: true, since: 0 }),
      chat('Anna Weber', '491522222222', { at: ago(10), since: ago(10) }),
      chat('Messe Berlin Team', '', { group: true }),
      chat('Archived', '491533333333', { archived: true }),
      chat('Muted', '491544444444', { muted: true }),
      chat('Done', '491555555555', { done: true }),
      chat('Old', '491566666666', { at: NOW - 8 * DAY, since: NOW - 8 * DAY }),
      chat('+49 157 7777777', '491577777777', { me: true, since: 0 }),
      chat('Hidden number', '', { me: true, since: 0 }),
    ],
    a2: [chat('Claire Dubois', '33612345678', { at: ago(3 * 1440), since: ago(3 * 1440) })],
  };
  const hooks = {
    listAccounts: () => accounts.filter((a) => !a.parked).map((a) => ({ ...a, muted: false, problem: '' })),
    checkLogin: async (id) => findAcc(id).login,
    readChats: async (id) => ({ ok: true, source: st.source, chats: chats[id] || [] }),
    readMessages: async (id, c, limit) => { st.calls.push(['readMessages', id, c.key, limit]); return st.msgs || { ok: true, more: true, messages: [{ me: false, at: ago(60), text: 'Hello' }] }; },
    listCustomers: () => store.list().map((c) => ({ ...c, accountName: (findAcc(c.accountId) || {}).name || '' })),
    listQuickReplies: () => [
      { id: 'r1', title: 'Greeting', text: 'Hi, thanks for reaching out!', updatedAt: 100 },
      { id: 'r2', title: 'Angebot', text: 'Our price for 500 units is EUR 4,200.', updatedAt: 300 },
      { id: 'r3', title: 'Follow-up', text: 'Just checking in on the quote.', updatedAt: 200 },
    ],
    translateModes: () => [{ id: 'm2', name: '商务正式', prompt: '翻译成{目标语言}' }],
    translate: async (a) => {
      st.tr.push(a); st.trBusy += 1; st.trMax = Math.max(st.trMax, st.trBusy);
      await new Promise((r) => setTimeout(r, 5));
      st.trBusy -= 1;
      return st.trAnswer || { text: `[${a.target}] ${a.text}`, warn: [] };
    },
    activate: (id) => { st.calls.push(['activate', id]); return st.act; },
    openChat: async (a) => { st.calls.push(['openChat', a.accountId, a.phone]); return st.open; },
    placeDraft: async (a) => { st.calls.push(['placeDraft', a.accountId, a.chat, a.text]); return st.draft; },
    openAddAccount: (a) => { st.calls.push(['openAddAccount', a.name]); return st.act; },
    renameAccount: (id, name) => { findAcc(id).name = name; return true; },
    removeAccount: async (id, o) => { st.calls.push(['removeAccount', id, o.timeoutMs]); return st.remove; },
    ...customerHooks({ store: () => store, findAcc, parked: (c) => accounts.some((a) => a.id === c.accountId && a.parked) }),
  };
  const log = new AiLog({ dir, hooks });
  const api = new Api({ hooks, log, client: 'AGY', now: () => NOW });
  let notes = [];
  api.warn = (m) => notes.push(m);
  const wa = Object.fromEntries(METHODS.map((m) => [m.name, (...args) => { notes = []; return callApi(api, m.name, JSON.parse(JSON.stringify(args)), { canAct: true }); }]));
  const err = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  const last = () => st.calls[st.calls.length - 1];

  // ---------- 参数、账号 ----------
  check(METHODS.every((m) => typeof Api.prototype[m.name] === 'function'), '表里每个函数都做好了');
  check(eq(await wa.chats('Sales DE', 'Jürgen'), await wa.chats({ account: 'Sales DE', query: 'Jürgen' })) && eq(await wa.chats('Sales DE', { query: 'Jürgen' }), await wa.chats('a1', 'jurgen')), '参数按顺序给、给对象、混着给都一样；账号填名字或 id');
  check(/没有「acount」这个参数。写法：wa\.chats/.test(await err(wa.chats({ acount: 'x' }))) && /参数太多/.test(await err(wa.show('a', 'b'))), '参数写错时给出正确写法');
  check(/没有 wa\.send/.test(await err(callApi(api, 'send', [], { canAct: true }))), '没有的函数：列出能用的');
  check((await wa.accounts()).map((a) => a.state).join() === '在线,在线,要重新扫码', '账号状态');
  check((await wa.messages('sales de', 'Jürgen Müller')).length === 1, '「Sales DE」和「Sales DE 2」都有时，名字完全一样的算');
  check(/有 3 个账号对得上「sales」/.test(await err(wa.show('sales'))) && /没有叫「x」/.test(await err(wa.show('x'))) && /要写明哪个账号/.test(await err(wa.show())), '账号对不准时列出来');
  check(/要重新扫码登录/.test(await err(wa.chats('Sales DE 2'))), '掉线的号说明要扫码');

  // ---------- 对话 ----------
  let r = await wa.chats();
  check(r.length === 11 && notes.some((n) => /Sales DE 2/.test(n)) && r[0].chat === 'Jürgen Müller' && r[0].lastTime === '2026-10-27 14:55', '不填账号看全部，最近的在前，读不到的号在说明里');
  check(eq((await wa.chats('a1', '0170 123')).map((c) => c.chat), ['Jürgen Müller']) && eq((await wa.chats('a1', '+49 157')).map((c) => c.chat), ['+49 157 7777777']), '按号码的一部分找，本地写法也行');
  check((await wa.chats({ unread: true })).length === 1 && (await wa.chats({ limit: 2 })).length === 2 && /对得上的有 11 个/.test(notes.join()), 'unread 和 limit');
  await wa.messages('a1', '+49 170 1234567', 999);
  check(eq(last(), ['readMessages', 'a1', '491701234567@c.us', 200]), '按手机号读消息，最多 200 条');
  check(/更早的 WhatsApp 还没载入/.test(notes.join()), '没读全时说明更早的要打开对话');
  check(/有 2 个对话对得上「Anna Weber」/.test(await err(wa.messages('a1', 'Anna Weber'))) && /请写全名，重名的填手机号/.test(await err(wa.messages('a1', 'anna'))), '重名时列出号码，不猜');
  await wa.messages('a1', 'archived');
  check(last()[2] === '491533333333@c.us' && !/没有名字正好是/.test(notes.join()), '归档的对话也读得到');
  chats.a1.push(chat('Hannah Schmidt', '491588888888', { me: true, since: 0 }));
  await wa.messages('a1', 'Hannah');
  check(last()[2] === '491588888888@c.us' && /没有名字正好是「Hannah」的对话，用的是「Hannah Schmidt」/.test(notes.join()), '只写了名字的一部分：说明实际用的是谁');
  const anna0 = chats.a1.filter((c) => c.name === 'Anna Weber');
  chats.a1 = chats.a1.filter((c) => c.name !== 'Anna Weber');
  const calls0 = st.calls.length;
  check(/没找到「Anna」/.test(await err(wa.messages('a1', 'Anna'))) && /没找到「Anna」/.test(await err(wa.open('a1', 'Anna'))) && st.calls.length === calls0, '找 Anna 不会拿 Hannah 顶替，也不会打开 Hannah 的对话');
  chats.a1.pop();
  chats.a1.splice(1, 0, ...anna0);
  st.source = 'visible';
  check(/只读到列表最上面看得见的对话/.test(await err(wa.messages('a1', 'Nobody'))), '只读到一部分时说清楚');
  st.source = 'all';
  st.msgs = { ok: false, reason: 'not_open' };
  check(/只能读正开着的那个对话/.test(await err(wa.messages('a1', 'Done'))), 'WhatsApp 改版读不到时说明怎么办');
  st.msgs = null;

  // ---------- 没回的客户 ----------
  store.upsert({ accountId: 'a1', name: 'Jürgen Müller', phone: '+49 170 1234567', tags: ['VIP'], note: 'Wants samples', followUpAt: NOW });
  r = await wa.waiting();
  check(eq(r.map((x) => x.chat), ['Claire Dubois', 'Jürgen Müller', 'Anna Weber']), `没回：不算群、归档、静音、点过办完、超过 7 天的；等得最久的在前（${r.map((x) => x.chat).join('、')}）`);
  check(r[1].waitMinutes === 200 && r[1].since === '2026-10-27 11:40' && r[1].recent.length === 3 && eq(r[1].tags, ['VIP']) && r[1].note === 'Wants samples' && r[1].followUpAt === '2026-10-27 15:00', '从客户说的第一条开始算等了多久，带最后几条和客户资料');
  check((await wa.waiting('Sales FR')).length === 1 && (await wa.waiting({ limit: 1 }))[0].chat === 'Claire Dubois', '可以只看一个号、限制个数');
  const over = await overview(api, {});
  check(/没回的客户 3 个/.test(over) && /Sales DE 2（id a3）：要重新扫码。没读到聊天/.test(over) && /归档的 1 个，静音的 1 个，用户点过办完的 1 个，超过 7 天的 1 个/.test(over) && /等了 3 天/.test(over), '总览：每个号的状态、没回的客户、没算进去的写明几个');
  check(/客户 11:40：Hallo/.test(over) && /我 10:00：Hi/.test(over), '总览里带最后几条，写明谁说的');

  // ---------- 时间、话术、翻译 ----------
  check(LANG_NAMES.every((n) => LANGS.includes(n)) && LANGS.every((n) => LANG_NAMES.includes(n)), '语言表和 设置 › 翻译 的语言一一对应');
  check(normLang('de') === '德语' && normLang('German') === '德语' && normLang('EN-us') === '英语' && normLang('Klingon') === null, '语言名：代码、英文名、中文名都认得');
  check(phoneDigits('0049 30 1234567') === '49301234567' && phoneDigits('0151 12345678') === '', '号码：00 开头按国际号码，0 开头的本地写法认不出');
  const july = localNow('Europe/Berlin', new Date(Date.UTC(2026, 6, 1, 12, 0)));
  const dec = localNow('Europe/Berlin', new Date(Date.UTC(2026, 11, 1, 23, 30)));
  check(july.time === '14:00' && july.utcOffset === '+02:00' && dec.time === '00:30' && dec.date === '2026-12-02', '夏令时、冬令时跨天都对');
  check(daypart(3) === 'night' && daypart(8) === 'morning' && daypart(9) === 'working_hours' && daypart(18) === 'evening', '时段');
  check((await wa.time('+1 415 555 0100')).utcOffset === '-07:00' && (await wa.time('447700900123')).place === 'London', '按号码算客户当地时间');
  check(/要带国家码/.test(await err(wa.time('0151 12345678'))), '本地写法说明要带国家码');
  check(eq((await wa.replies()).map((x) => x.title), ['Angebot', 'Follow-up', 'Greeting']) && (await wa.replies('QUOTE')).length === 1 && (await wa.replies({ limit: 1 })).length === 1, '话术：最近改的在前，能搜、能限制个数');
  check(await wa.translate('Hello', 'de') === '[德语] Hello' && st.tr[0].mode.name === '标准' && !('context' in st.tr[0]), '翻译返回译文，不带对话上下文');
  await wa.translate({ text: 'Bonjour', to: 'English', from: 'fr', mode: '商务正式' });
  check(st.tr[1].mode.id === 'm2' && st.tr[1].source === '法语', '能指定原文语言和翻译模式');
  await Promise.all(['a', 'b', 'c', 'd'].map((x) => wa.translate(x, 'de')));
  check(st.trMax === 1 && st.tr.length === 6, '几段一起来时排队，一段一段翻');
  const n = st.tr.length;
  check(/不认识目标语言/.test(await err(wa.translate('x', 'Klingon'))) && /商务正式/.test(await err(wa.translate({ text: 'x', to: 'de', mode: 'no' }))) && /是空的/.test(await err(wa.translate(' ', 'de'))) && st.tr.length === n, '语言、模式不对或没有文字：直接说明，不去翻译');
  {
    const ac = new AbortController();
    const one = new Api({ hooks, log, client: 'AGY', signal: ac.signal });
    const all = ['a', 'b', 'c'].map((x) => one.translate({ text: x, to: 'de' }).catch((e) => e.message));
    await new Promise((x) => setImmediate(x));
    ac.abort();
    const got = await Promise.all(all);
    check(eq(got, ['[德语] a', '已停止', '已停止']) && st.tr.length === n + 1, '脚本停了以后，还在排队的不再翻译');
    st.tr.pop();
  }
  st.trAnswer = { error: '先登录团队才能翻译', kind: 'auth' };
  check(/请用户在 WAswitch 里登录团队/.test(await err(wa.translate('x', 'de'))), '没登录团队时请用户登录');
  st.trAnswer = { text: 'Rufen Sie +49 30 1234567 an', warn: ['+49 30 1234567'] };
  await wa.translate('Call me', 'de');
  check(/原文没有的联系方式/.test(notes.join()), '译文多出联系方式时提醒');

  // ---------- 动手 ----------
  const did = await wa.open('a1', 'Jürgen');
  check(eq(last(), ['openChat', 'a1', '491701234567']) && /已在「Sales DE」打开「Jürgen Müller」（\+491701234567）的对话/.test(did), `按名字打开对话，换成号码，返回里写明打开的是谁（${did}）`);
  await wa.open('a1', '+49 (0)151 999 88 77'.replace('(0)', ''));
  check(eq(last(), ['openChat', 'a1', '491519998877']), '按号码打开，还没聊过的也行');
  check(/看不到手机号/.test(await err(wa.open('a1', 'Hidden number'))) && /群暂时打不开/.test(await err(wa.open('a1', 'Messe Berlin Team'))), '没有号码的、群：说明请用户自己点开');
  st.open = { result: 'pending', why: '用户正在打字' };
  check(/已在窗口顶部问要不要打开。不用再调一次/.test(await wa.open('a1', 'Done')), '用户在忙时改为窗口顶部问，叫 AI 不要重复调');
  st.open = { result: 'failed', reason: 'no_chat' };
  check(/没有注册 WhatsApp/.test(await err(wa.open('a1', 'Done'))), '打不开时说明原因');
  st.open = { result: 'failed', reason: 'locked' };
  check(/聊天已锁定/.test(await err(wa.open('a1', 'Done'))), '锁着时说明是锁定了，不说成没注册 WhatsApp');
  check(['+49 151 2345678', '0049 (151) 234-5678', '49.151.2345678'].every((x) => normalizePhone(x) === '491512345678')
    && ['0151 2345678', '+49 151 abc', '49151&text=hi', '+1 23'].every((x) => normalizePhone(x) === ''), '号码整理：带国家码的几种写法都认，0 开头的本地写法、带字母符号的、太短的不认');
  check(/没有发送/.test(await wa.draft('a1', 'Jürgen Müller', 'Hi\r\nthere\u202E')) && eq(last(), ['placeDraft', 'a1', 'Jürgen Müller', 'Hi\nthere']), '草稿放进输入框、没有发送；去掉隐藏字符，换行统一');
  st.draft = { result: 'busy' };
  check(/等用户处理完再放下一条/.test(await err(wa.draft('a1', 'Done', 'x'))) && /草稿是空的/.test(await err(wa.draft('a1', 'Done', ' '))), '上一条还没处理、草稿是空的：说明');
  check(/已切到「Sales FR」/.test(await wa.show('Sales FR')) && eq(last(), ['activate', 'a2']), '切换账号');
  st.act = 'pending';
  check(/用户正在打字/.test(await wa.show('a1')) && /用户正在打字/.test(await wa.addAccount('New')), '用户在打字时不抢，改成问');
  st.act = 'hidden';
  check(/在托盘里/.test(await wa.addAccount('New')) && last()[1] === 'New', '添加账号：打开添加页，由用户保存');
  check(/已改名/.test(await wa.renameAccount('a2', 'France')) && findAcc('a2').name === 'France', '改账号名字');
  check(/已删除/.test(await wa.removeAccount('France')) && eq(last(), ['removeAccount', 'a2', 120000]), '删除账号走软件自己的确认框');
  st.remove = 'cancelled';
  check(/账号保留/.test(await err(wa.removeAccount('France'))), '用户没确认：账号保留');

  // ---------- 客户资料 ----------
  const anna = store.upsert({ accountId: 'a1', name: 'Anna Weber', phone: '+49 151 1111111', tags: ['Lead'], note: 'Asked for price list', followUpAt: 0, lang: 'de' });
  const hidden = store.upsert({ accountId: 'a4', name: 'Hidden GmbH', phone: '+49 30 111222', note: 'secret' });
  check((await wa.customers('weber')).length === 1 && (await wa.customers({ tag: 'vip' }))[0].followUpAt === '2026-10-27 15:00' && (await wa.customers('0151111')).length === 0 && (await wa.customers('151 1111')).length === 1, '搜客户：名字、标签、号码');
  const c1 = await wa.saveCustomer({ account: 'France', name: 'Pierre Dubois', phone: '+33 6 12 34 56 78', tags: ['VIP'], followUpAt: '2026-11-03T10:00:00+01:00' });
  const pierre = store.get(c1.id);
  check(c1.created && pierre.accountId === 'a2' && pierre.followUpAt === Date.parse('2026-11-03T09:00:00Z') && pierre.reminded === false, '新建客户，挂在指定账号下');
  const c2 = await wa.saveCustomer({ account: 'Sales DE', phone: '+49-151-111 1111', addTags: ['Quoted', 'lead'], appendNote: 'Sent offer 120 EUR' });
  let a = store.get(anna.id);
  check(c2.id === anna.id && !c2.created && eq(a.tags, ['Lead', 'Quoted']) && a.note === 'Asked for price list\nSent offer 120 EUR' && a.lang === 'de' && a.phone === '+49 151 1111111', '按账号和电话找到已有客户：只加标签、追加备注，别的不动');
  check(eq(c2.changed, ['tags', 'note']), '返回改了哪几项');
  await wa.saveCustomer({ id: anna.id, tags: 'Customer', followUpAt: '2026-12-01' });
  a = store.get(anna.id);
  check(eq(a.tags, ['Customer']) && a.followUpAt === new Date(2026, 11, 1, 9, 0).getTime(), '标签整体替换；只写日期按当天 9 点');
  check(eq((await wa.saveCustomer({ id: anna.id, tags: ['Customer'] })).changed, []) && log.view().filter((e) => e.changes).length === 3, '内容一样时不改、不记录');
  const errs = [
    [{ id: anna.id, tags: ['a'], addTags: ['b'] }, /不能和 addTags/],
    [{ id: anna.id, note: 'x', appendNote: 'y' }, /不能和 appendNote/],
    [{ id: anna.id, followUpAt: 'next tuesday' }, /ISO 8601/],
    [{ id: anna.id, followUpAt: '2099-01-01T00:00:00Z' }, /5 年/],
    [{ id: 'nope', name: 'x' }, /没有 id 为 nope/],
    [{ id: hidden.id, note: 'leak?' }, /没有 id/],
    [{ account: 'Parked', phone: '+49 30 111222', note: 'x' }, /没有叫「Parked」/],
    [{ name: 'Nobody' }, /新建客户要给 account/],
    [{ account: 'a1', tags: ['only tags'] }, /name 或 phone/],
    [{ id: anna.id, addTags: Array.from({ length: 10 }, (_, i) => `t${i}`) }, /最多 10 个/],
    [{ id: anna.id, appendNote: 'y'.repeat(490) }, /500 字/],
  ];
  const before = JSON.stringify(store.list());
  const wrong = [];
  for (const [args, re] of errs) { const m = await err(wa.saveCustomer(args)); if (!re.test(m)) wrong.push(`${JSON.stringify(args)} → ${m}`); }
  check(!wrong.length && JSON.stringify(store.list()) === before, `${errs.length} 种错误写法都说明原因，客户名单没变 ${wrong.join('；')}`);

  // ---------- 记录：读了什么、放了什么草稿、改了什么账号 ----------
  const words = log.view().filter((e) => e.text).map((e) => e.text);
  check(eq(words.slice().sort(), ['打开了「+491519998877」（Sales DE）', '打开了「Jürgen Müller」（Sales DE）', '给「Jürgen Müller」放了草稿（Sales DE）', '账号「Sales FR」改名为「France」', '删除了账号「France」'].sort()), `打开对话、放草稿、改账号名、删账号都有记录（${words.join('；')}）`);
  {
    const one = new Api({ hooks, log, client: 'AGY', now: () => NOW });
    for (const c of ['Jürgen Müller', 'Archived', 'Muted', 'Done', 'Done']) await one.messages({ account: 'a1', chat: c });
    await one.chats({});
    check(one.readText() === '读了「Jürgen Müller」（Sales DE）、「Archived」（Sales DE）、「Muted」（Sales DE）、「Done」（Sales DE），看了对话列表', `读了哪些写成一句话（${one.readText()}）`);
    let t = 1000;
    const l2 = new AiLog({ dir: fs.mkdtempSync(path.join(dir, 'log-')), hooks, now: () => t });
    l2.note({ op: 'read', client: 'AGY', text: '看了对话列表' });
    t += 60000;
    l2.note({ op: 'read', client: 'AGY', text: '看了对话列表' });
    l2.note({ op: 'read', client: 'Codex', text: '看了对话列表' });
    l2.note({ op: 'read', client: 'AGY', text: '' });
    check(l2.view().length === 2 && l2.view().every((e) => e.at === 61000), '同一个 AI 反复读同样的只记一条，什么都没读不记');
    for (let i = 0; i < 260; i += 1) l2.note({ op: 'read', client: 'AGY', text: `读了 ${i}` });
    l2.note({ op: 'draft', client: 'AGY', text: 'x' });
    check(l2.view().length === 201 && !l2.undo(l2.view()[0].id).ok, '读聊天的最多留 200 条，不会把别的挤掉');
  }

  // ---------- 撤销 ----------
  const v = log.view()[1];
  check(v.customer === 'Anna Weber' && v.account === 'Sales DE' && v.client === 'AGY' && v.changes.find((c) => c.field === 'note').before === 'Asked for price list', '记录里有客户、账号、哪个 AI、改之前和之后');
  check(log.undo(log.view()[0].id).ok && eq(store.get(anna.id).tags, ['Lead', 'Quoted']) && store.get(anna.id).followUpAt === 0 && !log.undo(log.view()[0].id).ok, '撤销：改回去，不能撤两次');
  store.upsert({ ...store.get(anna.id), note: 'User edited by hand' });
  const u2 = log.undo(log.view()[1].id);
  check(u2.ok && eq(store.get(anna.id).tags, ['Lead']) && store.get(anna.id).note === 'User edited by hand' && /备注」之后又被改过/.test(u2.message), '之后被人改过的不动，并说明');
  store.upsert({ ...store.get(anna.id), followUpAt: ago(60) });
  store.patch(anna.id, { reminded: true });
  await wa.saveCustomer({ id: anna.id, followUpAt: '2026-12-24T10:00:00Z' });
  log.undo(log.view()[0].id);
  check(store.get(anna.id).followUpAt === ago(60) && store.get(anna.id).reminded === true, '撤销跟进时间后不会补弹提醒');
  const c5 = await wa.saveCustomer({ account: 'a1', name: 'Lukas Weber' });
  check(log.undo(log.view()[0].id).ok && !store.get(c5.id), '撤销新建：客户被删除');
  const c6 = await wa.saveCustomer({ account: 'a1', name: 'Marie Leroy' });
  store.upsert({ ...store.get(c6.id), note: 'met at fair' });
  check(!log.undo(log.view()[0].id).ok && store.get(c6.id), '新建后被人改过：不删除');
  const reread = new AiLog({ dir, hooks });
  const pe = reread.view().find((e) => e.customer === 'Pierre Dubois');
  check(reread.undo(pe.id).ok && !store.get(c1.id), '重启后记录还在，还能撤销');
  for (let i = 0; i < 40; i += 1) await wa.saveCustomer({ id: anna.id, name: `Anna ${i}` });
  check(store.get(anna.id).name === 'Anna 39' && LOG_MAX >= 500, '一次改几十个客户不会被拦，都有记录');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
