// AI 脚本里能用的每个函数（wa.xxx，src/mcp/api.js）的自检：不需要 Electron，用假的聊天、话术、翻译，和真的客户名单存储。
// 检查：参数两种写法、找账号和对话（重名、号码写法）、没回的客户算得对不对、客户时间、话术、翻译、打开对话、草稿、点页面、发消息、
// 客户资料的新建和修改、AI 操作记录的撤销。
// 运行：node scripts/check-mcp-api.js（npm run check:mcp 里也会跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Api, METHODS, callApi, noField, normalizePhone } = require('../src/mcp/api');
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
  const st = { calls: [], tr: [], trBusy: 0, trMax: 0, fail: '', sent: {}, remove: 'removed', act: 'done', source: 'all', msgs: null };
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
    searchMessages: async (id, list, words) => { st.calls.push(['search', id, list.length, words]); if (st.noSearch === id) return { ok: false, reason: 'timeout' }; return { ok: true, chats: list.length, read: 10 * list.length, hits: list.filter((c) => words.some((w) => c.text.toLowerCase().includes(w.toLowerCase()))).map((c) => ({ chat: c, m: { me: false, at: c.at, text: c.text } })) }; },
    crmOn: () => false,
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
    openChat: async (id, c) => { if (st.fail) throw new Error(st.fail); st.calls.push(['openChat', id, c.key || c.number]); },
    placeDraft: async (id, c, text) => { st.calls.push(['placeDraft', id, c.name, text]); },
    sendMessage: async (id, c, text) => {
      const r = st.sent[text] || 'sent';
      st.calls.push(['send', id, c.key || c.number, text]);
      st.busy = (st.busy || new Map()).set(id, (st.busy?.get(id) || 0) + 1);
      st.most = Math.max(st.most || 0, st.busy.get(id));
      await new Promise((x) => setTimeout(x, 5));
      st.busy.set(id, st.busy.get(id) - 1);
      if (r instanceof Error) throw r;
      return r;
    },
    listFiles: async () => ['Lash tray.png', 'Price list 2026.pdf'],
    filePath: (name) => (['Lash tray.png', 'Price list 2026.pdf'].includes(name) ? `/docs/${name}` : null),
    sendFile: async (id, c, file) => { st.calls.push(['sendFile', id, c.key || c.number, file]); return 'sent'; },
    pageSee: async (id) => { st.calls.push(['page', id]); return `页面 ${id}`; },
    pageWaitFor: async (id, text, s) => { st.calls.push(['waitFor', id, text, s]); return `页面 ${id}`; },
    pageClick: async (id, target, o) => { st.calls.push(['click', id, target, !!o.send]); if (st.click) return st.click(); return { name: '归档', text: '点完', open: o.send ? 'Done' : '' }; },
    pageFill: async (id, target, text) => { st.calls.push(['fill', id, target, text]); return { name: '搜索', text: '填完' }; },
    pagePress: async (id, key) => { st.calls.push(['press', id, key]); return '按完'; },
    pageScroll: async (id, dir, target) => { st.calls.push(['scroll', id, dir, target]); return { note: '到底了。', text: '翻完' }; },
    openAddAccount: (a) => { st.calls.push(['openAddAccount', a.name]); return st.act; },
    renameAccount: (id, name) => { findAcc(id).name = name; return true; },
    removeAccount: async (id, o) => { st.calls.push(['removeAccount', id, o.timeoutMs]); return st.remove; },
    ...customerHooks({ store: () => store, findAcc, parked: (c) => accounts.some((a) => a.id === c.accountId && a.parked) }),
  };
  const log = new AiLog({ dir, hooks, now: () => NOW });
  const api = new Api({ hooks, log, client: 'AGY', now: () => NOW });
  let notes = [];
  api.warn = (m) => notes.push(m);
  const wa = Object.fromEntries(METHODS.map((m) => [m.name, (...args) => { notes = []; return callApi(api, m.name, JSON.parse(JSON.stringify(args)), { canAct: true, canOperate: true }); }]));
  const err = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
  const last = () => st.calls[st.calls.length - 1];

  // ---------- 参数、账号 ----------
  check(METHODS.every((m) => typeof Api.prototype[m.name] === 'function'), '表里每个函数都做好了');
  check(eq(await wa.chats('Sales DE', 'Jürgen'), await wa.chats({ account: 'Sales DE', query: 'Jürgen' })) && eq(await wa.chats('Sales DE', { query: 'Jürgen' }), await wa.chats('a1', 'jurgen')), '参数按顺序给、给对象、混着给都一样；账号填名字或 id');
  check(/没有「acount」这个参数。写法：wa\.chats/.test(await err(wa.chats({ acount: 'x' }))) && /参数太多/.test(await err(wa.show('a', 'b'))), '参数写错时给出正确写法');
  check(/没有 wa\.reply。能用的：accounts/.test(await err(callApi(api, 'reply', [], { canAct: true }))) && /用 send 工具/.test(await err(callApi(api, 'send', [], { canAct: true, canOperate: true }))) && /要用 operate 工具/.test(await err(callApi(api, 'click', ['', '@1'], { canAct: true }))), '没有的函数：列出能用的；发消息、点页面说明用哪个工具');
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
  check(/没找到「Hanna Schmit」。名字相近的：Hannah Schmidt（\+491588888888）。$/.test(await err(wa.messages('a1', 'Hanna Schmit'))) && /可以先用 wa\.chats/.test(await err(wa.messages('a1', 'Zoltan'))), '名字打错一点：列出最像的是谁，不替它用');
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
  check(eq(last(), ['openChat', 'a1', '491701234567@c.us']) && /已在「Sales DE」打开「Jürgen Müller」（\+491701234567）的对话/.test(did), `按名字打开对话，返回里写明打开的是谁（${did}）`);
  const shownNow = api.unshown();
  await wa.open('a2', 'Claire Dubois');
  check(shownNow === '' && /窗口上不是「Sales FR」.*再 await wa\.show\("Sales FR"\)/.test(api.unshown()) && (await wa.show('Sales FR')) && api.unshown() === '', '打开的不是窗口上那个号：说明怎么切过去给用户看');
  await wa.open('a1', '+49 (0)151 999 88 77');
  check(eq(last(), ['openChat', 'a1', '491519998877']), '按号码打开，还没聊过的也行');
  await wa.open('a1', '+49 170 1234567');
  check(eq(last(), ['openChat', 'a1', '491701234567@c.us']), '号码聊过的，就是列表里那个对话');
  await wa.open('a1', 'Messe Berlin Team');
  check(eq(last(), ['openChat', 'a1', 'Messe Berlin Team']), '群也打得开');
  st.fail = '用户正在用「Sales DE」的 WhatsApp 页面，先没动。';
  check(await err(wa.open('a1', 'Done')) === st.fail, '打不开时把原因原样告诉 AI');
  st.fail = '';
  check(['+49 151 2345678', '0049 (151) 234-5678', '49.151.2345678'].every((x) => normalizePhone(x) === '491512345678')
    && ['0151 2345678', '+49 151 abc', '49151&text=hi', '+1 23'].every((x) => normalizePhone(x) === ''), '号码整理：带国家码的几种写法都认，0 开头的本地写法、带字母符号的、太短的不认');
  check(/没有发送/.test(await wa.draft('a1', 'Jürgen Müller', 'Hi\r\nthere\u202E')) && eq(last(), ['placeDraft', 'a1', 'Jürgen Müller', 'Hi\nthere']), '草稿放进输入框、没有发送；去掉隐藏字符，换行统一');
  check(/草稿是空的/.test(await err(wa.draft('a1', 'Done', ' '))), '草稿是空的：说明');

  // ---------- 看页面、点页面 ----------
  await wa.page();
  check(eq(last(), ['page', '']) && await wa.page('WAswitch') === '页面 ' && await wa.page('Sales DE') === '页面 a1', '不填或填 WAswitch 是软件自己的窗口，填账号是它的 WhatsApp 页面');
  check(/先 wa\.show\('Sales FR'\) 切过去/.test(await err(wa.page('Sales FR'))), '轻量号的聊天在软件自己的窗口里：说明先切过去');
  findAcc('a2').active = true;
  check(await wa.page('Sales FR') === '页面 ', '正显示着的轻量号：就是软件自己的窗口');
  findAcc('a2').active = false;
  check(await wa.click('a1', '@12') === '点完' && await wa.fill('a1', '搜索', 'Anna\u202E') === '填完' && eq(last(), ['fill', 'a1', '搜索', 'Anna']) && await wa.press('a1', 'Enter') === '按完' && await wa.scroll('a1') === '到底了。\n翻完' && eq(last().slice(0, 3), ['scroll', 'a1', 'down']), '点、填、按键、翻页');
  check(/要写明点什么/.test(await err(wa.click('a1'))) && /'up' 或 'down'/.test(await err(wa.scroll('a1', 'left'))) && /等什么字/.test(await err(wa.waitFor('a1'))), '参数不对时说明');
  api.logSteps();
  check(log.view()[0].text === '在「Sales DE」里点了「归档」、填了「搜索」、按了 Enter', `点了什么记成一条（${log.view()[0].text}）`);

  // ---------- 只给变化 ----------
  const { Views } = require('../src/mcp/views');
  const P = (...l) => ['页面：「Sales DE」的 WhatsApp 页面，开着「Anna」的对话', ...l].join('\n');
  const rows = Array.from({ length: 12 }, (_, i) => `@${i + 10} row Customer ${i} 09:00 Question ${i}`);
  const p0 = P('@1 button Menu', ...rows, 'Today', '@40 row 对方：Hi');
  const had = new Map();
  // 一次调用：里面点几下，最后只把 give 选中的给 AI
  const run = async (texts, give = (outs) => outs.join('\n')) => {
    const one = new Api({ hooks, log, client: 'AGY', views: new Views(had) });
    const outs = [];
    for (const x of texts) { st.click = () => { if (x instanceof Error) throw x; return typeof x === 'string' ? { name: 'x', text: x } : x; }; outs.push(await one.click({ page: 'a1', target: '@1' }).catch((e) => `出错：${e.message}`)); }
    st.click = null;
    const out = give(outs);
    one.views.delivered(out);
    return out;
  };
  check(await run([p0]) === p0, '第一次：给整页');
  let d = await run([P('@1 button Menu（展开着）', ...rows, 'Today', '@40 row 对方：Hi', '@41 menuitem Archive')]);
  check(d === P('和这次调用前给你的比，变了：', '@1 button Menu（展开着）', '多了：', '@41 menuitem Archive'), `只说哪里变了（${d.length} 字，整页 ${p0.length} 字）`);
  d = await run([P('@1 button Menu', ...rows, 'Today', '@40 row 对方：Hi', '@42 row 对方：Are you there?')]);
  check(/没了：@41/.test(d) && /@42 row 对方：Are you there\?/.test(d), '两次调用之间客户又说了一句：下一次的结果里有它');
  const p1 = P('@1 button Menu', ...rows, 'Today', '@40 row 对方：Hi', '@42 row 对方：Are you there?', '@43 row 我：Yes');
  const p2 = `${p1}\n@44 row 我：Sorry`;
  d = await run([p1, p2], (o) => o[1]);
  check(/@43 row 我：Yes/.test(d) && /@44/.test(d), '一次点两下、只把第二下给 AI：第一下的变化也在里面');
  await run([P('@1 button Menu')], () => '没给它看');
  check(/和这次调用前给你的一样/.test(await run([p2])), '算好了但没给 AI 的不算给过');
  d = await run([p2, `${p2}\n@50 row 我：Bye`], (o) => JSON.stringify({ a: o[1] }));
  check(/和这次调用前给你的一样/.test(await run([`${p2}\n@50 row 我：Bye`])), '放在对象里返回的也算给过');
  const box = P('[弹窗]', 'Delete chat?', '@60 button Cancel', '（弹窗后面的点不到，没列）');
  check(await run([box]) === box, '开了弹窗：给弹窗整个');
  d = await run([`${p2}\n@51 row 对方：Ok`]);
  check(/弹窗关了。和弹窗打开前比，/.test(d) && /没了：@50/.test(d) && /@51 row 对方：Ok/.test(d) && !/Cancel|Customer 3/.test(d), `弹窗关了：和打开前比，不用再给整页（${d.replace(/\n/g, ' | ')}）`);
  d = await run([Object.assign(new Error('页面上没有「x」。'), { page: `${p2}\n@51 row 对方：Ok` })]);
  check(/^出错：页面上没有「x」。\n.*\n页面和这次调用前给你的一样。$/.test(d), '出错时带的页面，给过的就不再给');
  d = await run([{ name: 'x', text: P(...rows.map((x) => x.replace('Customer', 'Kunde')), 'Today'), note: '点到的是「A」，不是「B」。' }]);
  check(/^点到的是「A」/.test(d) && /Kunde 11/.test(d) && !/和这次调用前/.test(d), '变得多：给整页，要说明的写在最前面');
  d = await run([P('Today', 'Today', ...rows.map((x) => x.replace('Customer', 'Kunde')))]);
  check(/多了：\nToday$/.test(d), '两行一样的字，多一行也看得出');
  const two = [new Api({ hooks, views: new Views(had) }), new Api({ hooks, views: new Views(had) })];
  const pages = [P('@1 button A', ...rows, 'x'), P('@1 button B', ...rows, 'x')];
  await run([P('@1 button 0', ...rows, 'x')]);
  const outs = pages.map((x, i) => two[i].views.after('a1', x));
  outs.forEach((o, i) => two[i].views.delivered(o));
  check(await run([pages[1]]) === pages[1], '同一个连接两次调用交错着给过：说不准它看到哪了，下一次给整页');
  d = await run([P('@1 button B', rows[3], ...rows.filter((_x, i) => i !== 3), 'x')]);
  check(d === P('和这次调用前给你的比，有的换了先后'), `列表只是换了先后：不说成没变（${d.split('\n')[1]}）`);
  had.get('a1').at -= 4 * 60 * 1000;
  check(await run([pages[1]]) === pages[1], '隔了几分钟没用：给整页，可能是另一段对话了');

  had.clear();
  d = await run([{ name: 'x', text: p1, inChat: true }]);
  check(d === P('@1 button Menu', '（左侧列表的 12 个对话没列，要看用 wa.page）', 'Today', '@40 row 对方：Hi', '@42 row 对方：Are you there?', '@43 row 我：Yes'), `第一次就点开一个对话：左侧整个列表不给，写明有几个（${d.length} 字，整页 ${p1.length} 字）`);
  check(await run([p2]) === P('和这次调用前给你的比，多了：', '@44 row 我：Sorry'), '接着只给变化，没列的那些不当成新的');
  had.clear();
  check(await run([p1]) === p1 && had.clear() === undefined && await run([{ name: 'x', text: box, inChat: true }]) === box, '点的是别的（归档、筛选）给整页；弹窗里的一行一行照给');

  // ---------- 总览里带哪几句 ----------
  const said = (...l) => l.map(([me, text]) => ({ me, time: '2026-10-27 11:40', text }));
  const row = (recent) => ({ account: 'Sales DE', chat: 'Anna', number: '+49', waitMinutes: 5, unread: 0, recent });
  const fake = { now: () => NOW, hooks: { listAccounts: () => [findAcc('a1')] }, waitingOf: async () => ({ list: [{}], total: 1, source: 'store', skipped: {} }), waitingRows: async () => [row(said([false, 'Hello'], [true, `We ship on Monday. ${'x'.repeat(200)}`], [false, 'What about Berlin?'], [false, 'And the price?'], [false, '?']))] };
  let o = await overview(fake, {});
  check(!/Hello/.test(o) && /我 11:40：We ship on Monday\. x+…/.test(o) && !/x{70}/.test(o) && /What about Berlin/.test(o) && /And the price/.test(o) && /客户 11:40：\?/.test(o), '总览：客户还没被回的每一句都在，我们自己那句给短的，更早的不给');
  fake.waitingRows = async () => [row(said(...Array.from({ length: 6 }, (_, i) => [false, `Q${i}`])))];
  o = await overview(fake, {});
  check(!/Q0/.test(o) && /Q1/.test(o) && /Q5/.test(o) && /前面还有，用 wa\.messages 看/.test(o), '一口气说了很多：留最后 5 句，写明前面还有');

  // ---------- AI 常写错的 ----------
  check(/例如 wa\.click\("Sales DE", "归档"\)/.test(await err(wa.click('归档'))) && /例如 wa\.click\("Sales DE", "归档"\)/.test(await err(wa.click('page', '归档'))) && /例如 wa\.fill\("Sales DE", "搜索", "Anna"\)/.test(await err(wa.fill('搜索', 'Anna'))), '忘了写账号、写成了别的：照它写的补一个例子');

  // ---------- 不写哪个页面 ----------
  const shownText = { a1: '页面：「Sales DE」\n@7 button 归档\n@29 button Menu', '': '页面：WAswitch\n@7 button 设置' };
  const saved = { ...hooks };
  Object.assign(hooks, { pageSee: async (id) => shownText[id] });
  for (const k of ['pageClick', 'pageFill', 'pageScroll']) hooks[k] = async (id, ...a) => ({ ...await saved[k](id, ...a), text: shownText[id] });
  for (const k of ['pagePress', 'pageWaitFor']) hooks[k] = async (id, ...a) => { await saved[k](id, ...a); return shownText[id]; };
  api.views.shown = [];
  const acts = async (...list) => { const n = st.calls.length; for (const p of list) await p(); return st.calls.slice(n).map((x) => x.slice(0, 4)); };
  await wa.page('Sales DE');
  const onlyPage = await acts(() => wa.click('@29'), () => wa.click('@29', 'Menu'), () => wa.click({ target: '@29' }), () => wa.click('menu'), () => wa.fill('@29', 'Hi'), () => wa.press('Escape'), () => wa.scroll('down'), () => wa.waitFor('Menu'));
  check(eq(onlyPage, [['click', 'a1', '@29', false], ['click', 'a1', '@29', false], ['click', 'a1', '@29', false], ['click', 'a1', 'menu', false], ['fill', 'a1', '@29', 'Hi'], ['press', 'a1', 'Escape'], ['scroll', 'a1', 'down', undefined], ['waitFor', 'a1', 'Menu', undefined]]), `没写哪个页面：只看过一页，就是那一页（${JSON.stringify(onlyPage)}）`);
  await wa.page();
  check(eq(await acts(() => wa.click('@29'), () => wa.click({ target: '@7' })), [['click', 'a1', '@29', false], ['click', '', '@7', false]]) && /第一个参数是账号/.test(await err(wa.click('@7'))) && /第一个参数是账号/.test(await err(wa.press('Escape'))) && /第一个参数是账号/.test(await err(wa.click('nothing'))), '看过两页：编号只在一页上有的用那一页，两页都有的、看不出的不猜');
  const clicks = st.calls.length;
  check(/用 target 时要写 account/.test(await err(api.send({ messages: [{ target: '@29' }] }))) && st.calls.length === clicks, '发送按钮的编号，几个号会一样：不写账号就不点');
  check(/第一个参数是账号|不是账号/.test(await err(wa.click('Jürgen Müller', 'Menu'))) && st.calls.slice(clicks).every((c) => c[0] !== 'click'), '把人写成账号、后面还写了要点什么：不猜是哪一个');
  // 页面上没有的，却是这个号里的一个对话（列表很长，只画了看得到的几行）：告诉它直接打开，不用翻
  hooks.pageClick = async () => { throw Object.assign(new Error('页面上没有「Jürgen Müller」，可能要先翻一翻（wa.scroll）。'), { page: shownText.a1, missing: 'Jürgen Müller' }); };
  const gone = await err(wa.click('Sales DE', 'Jürgen Müller'));
  check(/没显示出来：打开它写 await wa\.open\("Sales DE", "Jürgen Müller"\)/.test(gone) && !/翻一翻/.test(gone), `点没显示出来的对话：说怎么打开（${gone.split('\n')[0]}）`);
  Object.assign(hooks, saved);
  api.views.shown = [];
  // 打开对话以后没写是哪个号：软件自己的窗口里没有，就看刚打开的那个号
  const real = hooks.pageClick;
  hooks.pageClick = async (id, target, o) => { if (!id && target !== '设置') throw Object.assign(new Error(`页面上没有「${target}」。`), { page: 'x', missing: target }); return real(id, target, o); };
  await wa.open('Sales DE', 'Jürgen Müller');
  const near = await acts(() => wa.click('', 'Menu'), () => wa.click("''", '设置'), () => wa.waitFor('', 'zz'));
  check(eq(near.map((x) => x.slice(0, 3)), [['click', 'a1', 'Menu'], ['click', '', '设置'], ['page', ''], ['waitFor', 'a1', 'zz']]) && /没有「Menu」/.test(await err(wa.click('WAswitch', 'Menu'))), `没写是哪个号：窗口里没有的，在刚打开对话的那个号里找（${JSON.stringify(near)}）`);
  hooks.pageClick = real;
  check((await wa.messages("'Sales DE'", '「Jürgen Müller」')).length > 0, '名字外面多了一层引号也认');
  const mixed = await err(wa.scroll('Jürgen Müller', 'down'));
  check(/「Jürgen Müller」是「Sales DE」里的对话，不是账号：先 await wa\.open\("Sales DE", "Jürgen Müller"\)，再 await wa\.scroll\("Sales DE", "down"\)/.test(mixed), `账号写成了对话的名字：说怎么写（${mixed}）`);
  notes = [];
  await wa.page('');
  const own = notes.join();
  notes = [];
  await wa.page({ account: 'Sales DE' });
  check(/「Sales DE」的 WhatsApp 页面要另外看：wa\.page\("Sales DE"\)/.test(own) && !notes.length && last()[1] === 'a1', `看软件自己的窗口时，说明 WhatsApp 页面在哪看（${own}）`);

  // ---------- 不写账号 ----------
  const read1 = async (p) => { await p; return st.calls.filter((x) => x[0] === 'readMessages').at(-1).slice(1); };
  const anyDone = [await read1(wa.messages({ chat: 'Done' })), await read1(wa.messages('Done')), await read1(wa.messages('Done', 5)), await read1(wa.messages('None', 'Done')), await read1(wa.messages('Claire Dubois'))];
  check(eq(anyDone, [['a1', '491555555555@c.us', 30], ['a1', '491555555555@c.us', 30], ['a1', '491555555555@c.us', 5], ['a1', '491555555555@c.us', 30], ['a2', '33612345678@c.us', 30]]) && notes.some((n) => n === '「Claire Dubois」在「Sales FR」里。'), `不写账号、把人写在账号的位置上：软件自己找在哪个号，并说明（${notes[0]}）`);
  check(notes.length === 2 && /更早的 WhatsApp 还没载入/.test(notes[1]), '别的号没读到（掉线），不妨碍只在一个号里有的');
  chats.a2.push(chat('Done', '33700000001'));
  check(/有 2 个对话对得上「Done」：Done（Sales DE，\+491555555555）、Done（Sales FR，\+33700000001）。请写明 account/.test(await err(wa.messages('Done'))) && /有 2 个对话/.test(await err(wa.open('Done'))), '两个号里都有这个人：列出来，不猜');
  chats.a2.pop();
  const drafts = [[{ chat: 'Done', text: 'Hi' }], ['Done', 'Hi'], ['Done', { text: 'Hi' }]];
  for (const d of drafts) await wa.draft(...d);
  check(st.calls.filter((x) => x[0] === 'placeDraft').slice(-3).every((x) => eq(x, ['placeDraft', 'a1', 'Done', 'Hi'])), '草稿也一样，三种写法');
  check(/都没找到「Dnoe」|都没找到「Claire Dubios」。名字相近的：Claire Dubois（Sales FR，\+33612345678）/.test(await err(wa.messages('Claire Dubios'))) && /在哪个号里都没聊过，要写明用哪个号：「Sales DE」「Sales FR」「Sales DE 2」/.test(await err(wa.open('+49 160 1112223'))), '哪个号里都没有：列名字相近的；没聊过的号码要写明用哪个号');
  check(/没有叫「Sale DE」的账号/.test(await err(wa.chats('Sale DE'))) && (await wa.chats('Claire'))[0].account === 'Sales FR' && /没有叫「Done」的账号.*不知道在哪个号就不写账号：wa\.messages\(\{ chat: "\+491555555555" \}\)/.test(await err(wa.messages('Done', '+491555555555', 5))), '账号名字打错的照样报错，不当成没有这个人');

  // ---------- 没有的，说为什么 ----------
  check((await wa.chats({ query: 'Claire', unread: true })).length === 0 && /对得上「Claire」、但没有未读的没列：Claire Dubois（Sales FR，\+33612345678）/.test(notes.join()), '加了 unread 才没有的：说明有这个人，只是没有未读');
  check((await wa.chats({ unread: true })).length === 1 && /没有未读的 \d+ 个没列/.test(notes.join()) && (await wa.chats({ query: 'Clair Duboi' })).length === 0 && /没有对得上「Clair Duboi」的对话（找了 \d+ 个）。名字相近的：Claire Dubois/.test(notes.join()) && (await wa.customers('Nobody')).length === 0 && /没有对得上「Nobody」的客户资料/.test(notes.join()), '只列未读的、名字写错的、没建资料的：都写明');
  st.msgs = { ok: true, more: true, rest: 60, messages: Array.from({ length: 30 }, () => ({ me: false, at: ago(60), text: 'x' })) };
  await wa.messages('Done');
  const told = notes.join();
  await wa.messages('Done', 5);
  check(/「Done」更早的还有 60 条没给，要看就把 limit 调大/.test(told) && !/更早的还有/.test(notes.join()), '默认只给 30 条，更早的还有几条写明；自己只要 5 条的不说');
  st.msgs = null;

  // ---------- 在说过的话里找 ----------
  let found = await wa.search(['preis', 'hello|zzz']);
  check(found.length === 11 && found[0].text === 'Preis?' && eq(Object.keys(found[0]), ['account', 'chat', 'number', 'me', 'time', 'text']) && eq(last()[3], ['preis', 'hello', 'zzz']) && /找了 \d+ 个对话里已经载入的 \d+ 条消息/.test(notes.join()) && /没读到：「Sales DE 2」/.test(notes.join()), `在全部号里找字，最近的在前，写明找了多少（${found.length} 条）`);
  notes = [];
  await wa.search(['preis', 'hello']);
  const both = notes.join();
  notes = [];
  await wa.search(['投诉', '不满意']);
  check(!/客户各用各的语言/.test(both) && /只找了「投诉」「不满意」，都是中文，客户各用各的语言/.test(notes.join()), `只用中文找：说明客户写的不是中文（${notes.join()}）`);
  check((await wa.search(['preis', 'hello'], 1)).length === 1 && /没有叫「100」/.test(await err(wa.search(['preis'], 100, 5))), '只写了要几条、没写账号：数字当成几条');
  found = await wa.search('hello', { account: 'Sales FR', limit: 1 });
  check(found.length === 1 && found[0].account === 'Sales FR' && /要写明找什么字/.test(await err(wa.search())) && /要写明找什么字/.test(await err(wa.search('  '))), '只找一个号、只要几条；没写找什么');
  st.noSearch = 'a1';
  check((await wa.search('hello')).every((x) => x.account === 'Sales FR') && /没读到：「Sales DE」WhatsApp 页面没有响应/.test(notes.join()) && /没有响应/.test(await err(wa.search('hello', 'Sales DE'))), '有一个号读不到：别的照给，写明哪个没读到');
  st.noSearch = '';
  const [c0] = await wa.chats('a1', 'Done');
  const [byRow, byName] = [await wa.messages(c0), await wa.messages('a1', 'Done')];
  check(eq(byRow, byName) && /没有「lmit」这个参数/.test(await err(wa.messages({ account: 'a1', chat: 'Done', lmit: 3 }))), 'wa.chats 的一行可以整个传给 wa.messages；参数名写错还是报错');
  const whole = [...await wa.chats(), ...await wa.waiting()];
  const bad = [];
  for (const x of whole) { const m = await err(wa.messages({ ...x, limit: 1 })); if (/这个参数/.test(m)) bad.push(m); }
  const asked = async (o) => { await wa.messages(o); return st.calls.filter((x) => x[0] === 'readMessages').at(-1)[3]; };
  const limits = [await asked({ ...c0, limit: 100 }), await asked(c0)];
  check(!bad.length && ['archived', 'group', 'recent', 'tags', 'note', 'followUpAt'].every((k) => whole.some((x) => k in x)), `每一行自带的字段都不会当成写错（${whole.length} 行；${bad[0] || '没有报错'}）`);
  check(limits.join() === '100,30' && /没有「message」这个参数/.test(await err(wa.draft({ ...c0, message: 'Hi' }))) && /没有「lmit」这个参数/.test(await err(wa.messages({ ...c0, lmit: 3 }))), `整行传进来时自己加的：limit 照用（${limits.join('、')} 条），写错的照报`);
  const docs = (m) => noField(m);
  check(/^wa\.chats 的结果里没有 name 这一项，有的是：chat、unread。$/.test(docs({ name: 'chats', key: 'name', have: ['chat', 'unread'] })) && docs({ name: 'waiting', key: 'tags', have: ['chat'] }) === '' && /就是一串，没有 \.chats/.test(docs({ name: 'chats', key: 'chats', list: true, have: ['chat'] })), '读了没有的字段：说有哪些；说明里写着、只是这次没有的不算');

  // ---------- 一串对象 ----------
  const { table } = require('../src/mcp/script');
  const list = Array.from({ length: 5 }, (_, i) => ({ account: 'Sales DE', chat: `Customer ${i}`, number: `+4915100000${i}`, unread: i, ...(i === 2 ? { note: 'a | b\nc' } : {}), at: i === 3 ? null : '2026-10-28 11:40' }));
  check(table(list).startsWith('每行都是：account=Sales DE\n每行依次是：chat | number | unread | at | note\nCustomer 0 | +49151000000 | 0 | 2026-10-28 11:40 | \n') && table(list).includes('Customer 2 | +49151000002 | 2 | 2026-10-28 11:40 | "a | b\\nc"') && table(list).includes('| 3 | null |') && table(list).length < list.map((x) => JSON.stringify(x)).join('\n').length, `一串对象：字段名、每行一样的只写一次（${table(list).length} 字，原来 ${list.map((x) => JSON.stringify(x)).join('\n').length} 字）`);
  check(table([{ a: 'null' }, { a: null }, { a: '12' }, { a: 12 }, { b: 1 }]) !== '' && table([{ a: 1 }, { b: 2 }]) === '{"a":1}\n{"b":2}' && table([{ chat: 'Anna' }]) === '{"chat":"Anna"}', '写成表格反而长的，照旧一行一个对象');
  const deep = [['Anna', 'Hi'], ['Lukas', 'Hello'], ['Emma', null]].map(([chat, text]) => ({ chat, last: text ? [{ me: true, text }, { me: false, text: 'a | b' }] : [] }));
  check(table(deep) === '每行依次是：chat。下面缩进的是它的 last：me | text\nAnna\n  true | Hi\n  false | "a | b"\nLukas\n  true | Hello\n  false | "a | b"\nEmma', '每个对话各带几条消息：缩进在下面，字段名只写一次');

  // ---------- 发消息 ----------
  const send = (messages) => api.send({ messages });
  const sends = () => st.calls.filter((c) => c[0] === 'send').map((c) => c.slice(1));
  let s = await send([{ account: 'a1', chat: 'Jürgen Müller', text: 'Hallo\u202E\r\nJürgen ' }, { account: 'a1', chat: '+49 151 999 88 77', text: 'Hi' }, { account: 'Sales FR', chat: 'Claire Dubois', text: 'Bonjour' }]);
  check(s.ok && eq(sends().sort(), [['a1', '491701234567@c.us', 'Hallo\nJürgen'], ['a1', '491519998877', 'Hi'], ['a2', '33612345678@c.us', 'Bonjour']].sort()) && st.most === 1, `几条一起发：同一个号一条一条来，不同的号同时发（${s.text.replace(/\n/g, ' | ')}）`);
  const n0 = sends().length;
  const none = async (list, want, what) => { const m = await err(send(list)); check(/一条都没发/.test(m) && want.test(m) && sends().length === n0, `${what}（${m.replace(/\n/g, ' | ')}）`); };
  await none([{ account: 'a1', chat: 'Done', text: 'x' }, { account: 'a1', chat: 'Jürgen', text: 'x' }], /第 2 条：.*没有名字正好是「Jürgen」的对话，最像的是「Jürgen Müller」/, '名字只写了一部分：不猜，一条都不发');
  await none([{ account: 'a1', chat: 'Anna Weber', text: 'x' }], /有 2 个对话/, '重名：不猜');
  await none([{ account: 'Sales DE 2', chat: 'Done', text: 'x' }], /要重新扫码/, '掉线的号');
  await none([{ account: 'a1', chat: 'Done', text: ' ' }], /text 是空的/, '没有字');
  await none([{ chat: 'Jürgen', text: 'x' }], /没有名字正好是「Jürgen」的对话，最像的是「Jürgen Müller」/, '不写账号也不猜名字');
  await none([{ chat: '+49 160 1112223', text: 'x' }], /要写明用哪个号/, '没聊过的号码要写明用哪个号发');
  await none([{ target: '@12' }], /用 target 时要写 account/, '点页面上的发送按钮要写哪个号');
  chats.a2.push(chat('Muted', '33700000002'));
  await none([{ chat: 'Muted', text: 'x' }], /有 2 个对话对得上「Muted」：.*请写明 account/, '两个号里都有同名的：不发');
  chats.a2.pop();
  accounts[1].login = 'unknown';
  await none([{ chat: 'Muted', text: 'x' }], /「Sales DE」里有「Muted」，但「Sales FR」页面还没加载好.*请写明 account/, '有一个号还没读到：不敢说只有一个，不发');
  accounts[1].login = 'logged_in';
  await none([{ account: 'a1', chat: 'Done', text: 'x' }, { account: 'a1', chat: '+49 155 5555555', text: 'x' }], /第 2 条和前面的一模一样/, '同一个人同一段写了两遍');
  // 只说了「Jürgen」：法国号里有一位就叫这个，德国号里还有 Jürgen Müller
  chats.a2.push(chat('Jürgen', '33699999999', { me: true, since: 0 }));
  await none([{ chat: 'Jürgen', text: 'x' }], /「Jürgen」可能是 2 位：Jürgen（Sales FR，\+33699999999）、Jürgen Müller（Sales DE，\+491701234567）。请写明 account 和全名/, '一个号里正好叫这个名字，别的号里还有同名的：列出来，不发');
  const readAll = hooks.readChats;
  hooks.readChats = async (id) => ({ ...await readAll(id), source: id === 'a2' ? 'visible' : 'all' });
  await none([{ chat: 'Done', text: 'x' }], /「Sales DE」里有「Done」，但「Sales FR」这次只读到列表最上面的对话。不知道那边有没有同一个人，请写明 account/, '有个号只读到列表最上面的：请 AI 写明哪个号');
  hooks.readChats = readAll;
  await none([{ chat: '+44 1701234567', text: 'x' }], /要写明用哪个号/, '号码只有末几位一样：不算在这个号里聊过');
  check(/最多发 20 条，这次有 21 条/.test(await err(send(Array.from({ length: 21 }, (_, i) => ({ account: 'a1', chat: 'Done', text: `${i}` }))))) && /messages 要填/.test(await err(send([]))) && sends().length === n0, '一次太多、没填：说明');
  s = await send([{ chat: 'Muted', text: 'No account' }, { account: 'None', chat: '+33 6 12 34 56 78', text: 'Sans compte' }]);
  check(s.ok && eq(sends().slice(-2).sort(), [['a1', '491544444444@c.us', 'No account'], ['a2', '33612345678@c.us', 'Sans compte']].sort()) && /1\. Sales DE，Muted：已发送/.test(s.text), `不写账号：用有这个人的那个号发，写明是哪个号（${s.text.replace(/\n/g, ' | ')}）`);
  s = await send([{ account: 'Sales FR', chat: 'Jürgen', text: 'Bonjour' }]);
  check(s.ok && eq(sends().at(-1), ['a2', '33699999999@c.us', 'Bonjour']), '写明了哪个号：照发');
  chats.a2.pop();
  Object.assign(st.sent, { Q: 'queued', U: 'unknown', E: new Error('找不到发送按钮，没有发。') });
  s = await send(['Q', 'U', 'E', 'ok'].map((text) => ({ account: 'a1', chat: 'Done', text })));
  check(!s.ok && /1\. .*排队.*不要重发/.test(s.text) && /2\. .*没能确认发出去。不要重发/.test(s.text) && /3\. .*没有发。找不到发送按钮/.test(s.text) && /4\. .*已发送/.test(s.text), `有的没成也接着发后面的，逐条说清（${s.text.replace(/\n/g, ' | ')}）`);
  delete st.sent.E;
  s = await send(['U', 'E'].map((text) => ({ account: 'a1', chat: 'Done', text })));
  check(!s.ok && /1\. .*没有再发：1 秒前点过发送，没能确认发出去/.test(s.text) && /2\. .*已发送/.test(s.text) && sends().filter((x) => x[2] === 'U').length === 1, '没确认的不会再发一次，肯定没发的可以再发');
  s = await send([{ account: 'a1', chat: 'Done', file: 'Price list 2026.pdf' }, { account: 'a1', chat: 'Done', text: 'Here is our price list.' }]);
  check(s.ok && eq(st.calls.slice(-2), [['sendFile', 'a1', '491555555555@c.us', '/docs/Price list 2026.pdf'], ['send', 'a1', '491555555555@c.us', 'Here is our price list.']]) && log.view()[1].text === '发给「Done」（Sales DE）：[文件] Price list 2026.pdf', '发文件，再跟一句话，按写的顺序');
  check(eq(await wa.files(), ['Lash tray.png', 'Price list 2026.pdf']), '看得到有哪些文件能发');
  s = await err(send([{ account: 'a1', chat: 'Done', file: 'price list' }, { account: 'a1', chat: 'Done', file: '../../.ssh/id_rsa' }, { account: 'a1', chat: 'Done', file: 'Lash tray.png', text: 'x' }]));
  check(/第 1 条：「WAswitch 资料」里没有「price list」。相近的：Price list 2026\.pdf/.test(s) && /第 2 条：.*没有「\.\.\/\.\.\/\.ssh\/id_rsa」。现在有：/.test(s) && /第 3 条：文件和文字分两条写/.test(s), `文件名不对、和文字写在一条里：一条都不发（${s.replace(/\n/g, ' | ')}）`);
  const one = async (m) => send([{ account: 'a1', text: 'Hi', ...m }]);
  await one({ chat: '+31 6 12345678' });
  chats.a1.push(chat('Pieter', '31612345678', { me: true, since: 0 }));
  s = await one({ chat: '+31 6 12345678' });
  const s2 = await one({ chat: 'Pieter' });
  check(/没有再发/.test(s.text) && /没有再发/.test(s2.text) && sends().filter((x) => x[1].startsWith('31612345678')).length === 1, `没聊过的号码发完就有了对话，再叫一次认得出是同一条（${s.text}）`);
  // 新对话记成了隐私编号，内存里查不到号码，只有名字是号码
  await one({ chat: '+31 6 87654321' });
  chats.a1.push({ ...chat('+31 6 87654321', '', { me: true, since: 0 }), key: '99887766@lid' });
  s = await one({ chat: '+31 6 87654321' });
  check(/没有再发/.test(s.text) && sends().filter((x) => /31687654321|99887766/.test(x[1])).length === 1, `新对话查不到号码也认得出是同一条（${s.text}）`);
  {
    const n = sends().length;
    const no = async (list, want, what) => { const m = await err(send(list)); check(/一条都没发/.test(m) && want.test(m) && sends().length === n, `${what}（${m.replace(/\n/g, ' | ')}）`); };
    chats.a1.push(chat('Pieter', '31699999999', { archived: true, me: true, since: 0 }));
    await no([{ account: 'a1', chat: 'Pieter', text: 'x' }], /有 2 个对话叫「Pieter」（有归档的）：\+31612345678、\+31699999999/, '重名的那个已归档：也不猜');
    await no([{ account: 'a1', chat: '0170 1234567', text: 'x' }], /带国家码/, '0 开头的本地写法，末尾和列表里的人一样：不猜，不发');
    await no([{ account: 'a1', chat: '(479) 912-34567', text: 'x' }], /带国家码/, '没写 + 的号码，列表里也没有：不当成国家码 47 发给陌生人');
    await no([{ account: 'a1', chat: '+0170 1234567', text: 'x' }], /带国家码/, '+ 后面是 0：不发');
    await no([{ account: 'a1', chat: 'Done', text: 'a'.repeat(4001) }], /有 4001 个字，一次最多 4000 个/, '太长：不发，不悄悄截断');
    check(/有 4001 个字/.test(await err(wa.draft('a1', 'Done', 'a'.repeat(4001)))) && /有 4001 个字/.test(await err(wa.translate('a'.repeat(4001), 'en'))), '草稿、翻译太长也说明');
    st.source = 'visible';
    await no([{ account: 'a1', chat: 'Done', text: 'x' }], /不能按名字发。请写手机号/, '只读得到看得见的对话：不按名字发');
    s = await one({ chat: '49 155 5555555', text: 'whole' });
    check(s.ok && eq(sends().at(-1), ['a1', '491555555555@c.us', 'whole']), '没写 +，但和列表里的整个一样：认得出');
    st.source = 'all';
    const byName = await send([{ account: 'a1', target: 'Send' }]).catch((e) => e.message);
    check(/一条都没发/.test(byName) && /要填发送按钮的编号/.test(byName), `点页面上的发送只收编号，不收按钮上的字（${String(byName).split('\n')[1]}）`);
    s = await send([{ account: 'a1', target: '@42' }]);
    st.click = () => ({ name: 'Send', text: '', open: 'Done', note: '页面没收到点「Send」这一下。' });
    const lost = await send([{ account: 'a1', target: '@42' }]);
    st.click = null;
    check(!lost.ok && /不知道发出去没有。开着「Done」的对话，页面没收到点「Send」这一下。不要重发/.test(lost.text), `点页面上的发送没点中：不说成发了（${lost.text}）`);
    check(s.ok && log.view()[0].text === '点了页面上的发送（Sales DE，开着「Done」的对话）', `点页面上的发送，记下是在哪个对话里（${log.view()[0].text}）`);
  }
  {
    let clock = NOW;
    const slow = new Api({ hooks: { ...hooks, sendMessage: async (...a) => { clock += 15000; return hooks.sendMessage(...a); } }, log, client: 'AGY', now: () => clock });
    s = await slow.send({ messages: ['1', '2', '3', '4', '5'].map((text) => ({ account: 'a1', chat: 'Done', text: `slow ${text}` })) });
    check(!s.ok && /第 4、5 条还没轮到。接着发就把这几条再放进 send/.test(s.text) && sends().filter((x) => /^slow/.test(x[2])).length === 3, 'AI 软件等不了太久：到点没轮到的退回去，说明接着发哪几条');
  }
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
    [{ id: anna.id, followUpAt: '2024-11-03' }, /2024-11-03 已经过去了，今天是 2026-10-27/],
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
  const all = log.view().filter((e) => e.text).map((e) => e.text);
  const words = all.filter((x) => !/^(发给|在「|点了|给「Done」)/.test(x));
  check(all.includes('发给「Claire Dubois」（Sales FR）：Bonjour') && all.filter((x) => /^发给/.test(x) && !/\[文件\]/.test(x)).length === sends().length - 1, '发了什么都有记录，没发成的不记');
  check(eq(words.slice().sort(), ['打开了「+491519998877」（Sales DE）', '打开了「Claire Dubois」（Sales FR）', '打开了「Jürgen Müller」（Sales DE）', '打开了「Jürgen Müller」（Sales DE）', '打开了「Jürgen Müller」（Sales DE）', '打开了「Messe Berlin Team」（Sales DE）', '给「Jürgen Müller」放了草稿（Sales DE）', '账号「Sales FR」改名为「France」', '删除了账号「France」'].sort()), `打开对话、放草稿、改账号名、删账号都有记录（${words.join('；')}）`);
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
  store.upsert({ ...store.get(anna.id), followUpAt: ago(3 * 1440) });
  const same3 = await wa.saveCustomer({ id: anna.id, followUpAt: (await wa.customers({ query: 'Anna Weber' }))[0].followUpAt });
  check(eq(same3.changed, []) && store.get(anna.id).followUpAt === ago(3 * 1440), '过了的跟进时间原样交回来：不算新填的，不报错');
  store.upsert({ ...store.get(anna.id), followUpAt: ago(60) });
  store.patch(anna.id, { reminded: true });
  await wa.saveCustomer({ id: anna.id, followUpAt: '2026-12-24T10:00:00Z' });
  log.undo(log.view()[0].id);
  check(store.get(anna.id).followUpAt === ago(60) && store.get(anna.id).reminded === true, '撤销跟进时间后不会补弹提醒');
  // 只说名字：用聊过的那个对话的号和号码；已经建过的就是改那一位，不改它的名字
  const jm2 = await wa.saveCustomer({ name: 'Jürgen Müller', note: 'Wants 50 trays' });
  const kept = store.get(jm2.id).note;
  store.remove(jm2.id);
  const jm = await wa.saveCustomer({ name: 'jürgen müller', tags: ['Quoted'] });
  const jc = store.get(jm.id);
  check(!jm2.created && kept === 'Wants 50 trays' && jm.created && jc.accountId === 'a1' && /^\+49 ?170 ?1234567$/.test(jc.phone) && jc.name === 'Jürgen Müller', `只给名字也能建客户、改客户，号码从对话里来（${jc.name} ${jc.phone}）`);
  store.remove(jm.id);
  chats.a2.push(chat('Jürgen Müller', '491701234567', { me: true, since: 0 }));
  store.upsert({ accountId: 'a2', name: 'Jürgen Müller', phone: '+49 170 1234567', tags: [], note: '', followUpAt: 0 });
  const there = await wa.saveCustomer({ name: 'Jürgen Müller', note: 'Second number' });
  check(!there.created && store.get(there.id).accountId === 'a2', '同一个人两个号都聊过：改已经建了资料的那一份，不多建一份');
  store.remove(there.id);
  chats.a2.pop();
  notes = [];
  await wa.customers('Emma'); const noOne = notes.join();
  store.remove(jm.id);
  await wa.customers('Jürgen Müller');
  check(/没有对得上「Emma」的客户资料，也没有这个名字的对话/.test(noOne) && /没有客户资料，但有对话：「Jürgen Müller」（Sales DE，\+491701234567）.*wa\.messages\(\{ chat: "Jürgen Müller" \}\)/.test(notes.join()), `没建资料、只聊过天的：说清楚接着用什么（${notes.join()}）`);
  const [accRow] = await wa.accounts();
  check((await wa.chats(accRow)).every((c) => c.account === accRow.name) && (await wa.search(['Preis'], accRow)).length === (await wa.search(['Preis'], accRow.name)).length, '把 wa.accounts() 的一行直接当账号传进来也行');
  notes = [];
  await wa.search(['Jürgen Müller', 'Preis']);
  check(/「Jürgen Müller」是对话的名字，不是聊天里的字：.*wa\.messages\(\{ chat: "Jürgen Müller" \}\)/.test(notes.join()), '找字时写了人名：说清楚怎么看跟这个人的聊天');
  const lately = await wa.search(['Jürgen Müller', 'zzzz']);
  check(lately.length > 0 && lately.every((x) => x.chat === 'Jürgen Müller' && x.account === 'Sales DE' && x.text), '只对得上人名的：给跟这个人的最后几条');
  check((await wa.chats({ account: '法国' })).every((x) => x.account === 'France') && (await wa.chats({ account: '法国那个号' })).length > 0 && /有 2 个账号/.test(await err(wa.chats({ account: '德国', query: 'zz', unread: true }))) && /没有叫「西班牙」/.test(await err(wa.chats({ account: '西班牙', query: 'zz' }))), '「法国那个号」：名字里写着 FR、France 的就是，几个都对得上的不猜');
  notes = [];
  await wa.draft('Sales DE', 'Jürgen Müller', 'Hi');
  const alone = notes.join();
  chats.a1.push(chat('Jürgen Klein', '491701110000', { at: ago(9), since: ago(9) }));
  notes = [];
  await wa.draft('Sales DE', 'Jürgen Müller', 'Hi');
  check(!/叫 Jürgen/.test(alone) && /叫 Jürgen 的还有：Jürgen Klein（Sales DE）。用户只说了「Jürgen」的，先问清楚/.test(notes.join()), `有别人也叫这个名字：说出来（${notes.join()}）`);
  chats.a1.pop();
  const every = (await wa.accounts()).map((x) => x.name);
  check((await wa.search(['Preis'], every)).length === (await wa.search(['Preis'])).length && (await wa.search(['Preis'], [every[0]])).length === (await wa.search(['Preis'], every[0])).length && /没有叫/.test(await err(wa.search(['Preis'], every.slice(0, 2)))), '账号写成一串：全部号都列上就是全部，只有一个就是那一个');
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

  // ---------- 只有一个号（大多数人） ----------
  const [everyOne, count0] = [hooks.listAccounts, sends().length];
  hooks.listAccounts = () => everyOne().filter((a) => a.id === 'a1');
  chats.a1.push(chat('Jürgen', '491709999999', { me: true, since: 0 }));
  const both1 = await err(send([{ chat: 'Jürgen', text: 'Your order is ready' }]));
  check(/一条都没发/.test(both1) && /「Jürgen」可能是 2 位：Jürgen（Sales DE，\+491709999999）、Jürgen Müller（Sales DE，\+491701234567）/.test(both1) && sends().length === count0, `只有一个号，只说了「Jürgen」、还有 Jürgen Müller：列出来，不发（${both1.split('\n')[1]}）`);
  s = await send([{ account: 'a1', chat: 'Jürgen', text: 'Named account' }]);
  const rest = await send([{ chat: 'Jürgen Müller', text: 'Full name' }, { chat: '+49 160 1112223', text: 'New number' }]);
  check(s.ok && rest.ok && eq(sends().slice(count0).map((x) => x[1]), ['491709999999@c.us', '491701234567@c.us', '491601112223']), '只有一个号：写明号、写全名、没聊过的新号码都照发，不用写号');
  await wa.open({ chat: '+49 160 1112224' });
  const opened = last().slice(0, 3);
  await wa.draft({ chat: '+49 160 1112225', text: 'Hi' });
  check(eq(opened, ['openChat', 'a1', '491601112224']) && eq(last(), ['placeDraft', 'a1', '', 'Hi']), '只有一个号：没聊过的新号码也能打开、放草稿，不用写号');
  chats.a1.pop();
  hooks.listAccounts = everyOne;

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
