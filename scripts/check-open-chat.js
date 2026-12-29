// 按号码打开对话（src/chat-open.js）自检：不需要 Electron、不需要 WhatsApp 账号，用假的数据跑一遍。
// AI 那边（act 里的 wa.open）的参数和说明在 check-mcp-api.js 里查。
// 检查：
//   AI 打开（open）：用户在打字时只在顶部问、不切号不跳转；网页版已经开着不刷新；
//            输入框里有没发的字先问；正常时切号 + 跳到 /send?phone=号码（网址里没有文字）并确认对话出现；
//            看不出号码时算“没确认”；等不到对话时报失败；轻量模式选中已有对话、没有时开空对话、不选群；
//            连着打开几个时排队，同一个号隔几秒；横幅里点“打开”/“忽略”；起草草稿在等时不覆盖；页面有问题时不开；代码里没有注入、按键、发送。
//   客户资料页的「开聊」（openForUser + normalizePhone）：用户在打字也直接开、输入框有字先停下、force 才跳、
//            轻量号不开、号码整理认 wa.me 链接和 (0)。
// 运行：node scripts/check-open-chat.js（npm run check:mcp 会一起跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChatOpener, sendUrl, WEB_WAIT_MS, AI_GAP_MS, normalizePhone: userPhone } = require('../src/chat-open');
const { parsePhone, ccOf } = require('../src/phone-parse');
const { createOpenHistory, shownOpens, KEEP: OPEN_KEEP } = require('../src/open-history');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

// ---------- 主进程这边：chat-open.js ----------

// 假的 main.js：记录切号、跳转、选中、横幅；页面读到的“当前对话”和“输入框”由测试设置
function fakeDeps(opts = {}) {
  const st = {
    accounts: { w1: { id: 'w1', mode: 'web' }, l1: { id: 'l1', mode: 'lite' } },
    busy: false,
    problems: new Set(),
    peer: null, // 网页版当前打开的对话 { title, chat }
    peerAfterNav: null, // 跳转后出现的对话
    compose: { box: true, empty: true },
    liteChats: [],
    activated: [], userActivated: [], navigated: [], liteOpened: [], reads: 0,
    request: null, requestMs: 0,
    clock: 1_000_000,
    loaded: true,
    ...opts,
  };
  const wc = { id: 'wc' };
  const deps = {
    findAcc: (id) => st.accounts[id] || null,
    isLite: (acc) => acc.mode === 'lite',
    userBusy: () => st.busy,
    problem: (id) => st.problems.has(id),
    activate: (id) => st.activated.push(id),
    activateForUser: async (id) => { st.userActivated.push(id); },
    webContents: () => (st.loaded ? wc : null),
    waPage: {
      readChatPeer: async () => { st.reads += 1; return st.peer; },
      composeState: async () => st.compose,
    },
    navigate: (id, url) => {
      st.navigated.push({ id, url });
      st.peer = null; // 页面刷新
      setImmediate(() => { st.peer = st.peerAfterNav; });
      return true;
    },
    liteChats: () => st.liteChats,
    liteOpen: (id, jid) => st.liteOpened.push({ id, jid }),
    request: () => st.request,
    setRequest: (req, ms) => { st.request = req; st.requestMs = ms; },
    clearRequest: () => { st.request = null; },
    wait: async (ms) => { st.clock += ms; await new Promise((r) => setImmediate(r)); },
    now: () => st.clock,
  };
  return { st, opener: createChatOpener(deps) };
}

const NUM = '4915123456789';

async function checkOpener() {
  // 用户在打字：只在顶部问
  {
    const { st, opener } = fakeDeps({ busy: true });
    const r = await opener.open({ accountId: 'w1', phone: NUM, client: 'Claude' });
    check(r.result === 'pending' && /打字/.test(r.why), '用户在打字：返回 pending，说明原因');
    check(st.request && st.request.kind === 'open' && st.request.phone === NUM && !st.request.warn, '用户在打字：窗口顶部出现“AI 想打开对话”');
    check(!st.activated.length && !st.navigated.length && st.reads === 0, '用户在打字：不切号、不跳转、不读页面');
    const r2 = await opener.open({ accountId: 'w1', phone: NUM, client: 'Claude' });
    check(r2.result === 'busy', '顶部已有打开请求在等：新的直接拒绝，不覆盖');
    // 用户点“打开”：输入框是空的 → 切号（给焦点）+ 跳转
    st.peerAfterNav = { title: '+49 151 23456789', chat: `${NUM}@c.us` };
    await opener.answer(true);
    check(st.userActivated[0] === 'w1' && st.navigated.length === 1 && st.request === null, '用户点“打开”：切到这个号并跳转，横幅消失');
  }
  // 用户点“忽略”
  {
    const { st, opener } = fakeDeps({ busy: true });
    await opener.open({ accountId: 'w1', phone: NUM });
    await opener.answer(false);
    check(st.request === null && !st.userActivated.length && !st.navigated.length, '用户点“忽略”：什么都不做');
  }
  // 因为打字才问的，点“打开”时输入框有字：再问一次，提醒会丢字
  {
    const { st, opener } = fakeDeps({ busy: true });
    await opener.open({ accountId: 'w1', phone: NUM });
    st.compose = { box: true, empty: false };
    await opener.answer(true);
    check(!st.navigated.length && st.request && st.request.warn === true, '点“打开”时输入框有字：不跳转，横幅改成提醒会丢字');
    st.peerAfterNav = { title: 'Anna', chat: `${NUM}@c.us` };
    await opener.answer(true);
    check(st.navigated.length === 1 && st.request === null, '提醒后用户再点“打开”：跳转');
  }
  // 起草回复的横幅在等：不覆盖
  {
    const { st, opener } = fakeDeps({ request: { kind: 'draft', id: 'w1' } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'busy' && st.request.kind === 'draft' && !st.navigated.length, '起草草稿在顶部等着：不覆盖，返回 busy');
  }
  // 切换账号的横幅可以被换掉
  {
    const { st, opener } = fakeDeps({ request: { kind: 'switch', id: 'w1' }, peerAfterNav: { title: 'x', chat: `${NUM}@c.us` } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'opened' && st.navigated.length === 1, '顶部只有切换账号的询问时照常打开');
  }
  // 账号不存在、页面有问题、页面没加载、号码不对
  {
    const { st, opener } = fakeDeps();
    st.problems.add('w1');
    check((await opener.open({ accountId: 'nope', phone: NUM })).result === 'gone', '账号不存在：gone');
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'failed' && r.reason === 'problem' && !st.navigated.length && !st.activated.length, '页面有问题（代理连不上等）：不开');
    st.problems.clear();
    st.loaded = false;
    const r2 = await opener.open({ accountId: 'w1', phone: NUM });
    check(r2.result === 'failed' && r2.reason === 'not_loaded' && !st.navigated.length, '页面还没加载：不开');
    st.loaded = true;
    const r3 = await opener.open({ accountId: 'w1', phone: '49&text=hi' });
    check(r3.result === 'failed' && r3.reason === 'bad_phone' && !st.navigated.length, '号码里有别的字符：主进程这边也拒绝');
  }
  // 网页版已经开着这个对话：不刷新
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Anna Müller', chat: `${NUM}@c.us` } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'already' && !st.navigated.length && st.activated[0] === 'w1', '对话已经开着：不刷新页面，只切到这个号');
    // AI 少写了开头的国家码也认
    const { st: st2, opener: o2 } = fakeDeps({ peer: { title: '+49 151 23456789', chat: '' } });
    const r2 = await o2.open({ accountId: 'w1', phone: NUM });
    check(r2.result === 'already' && !st2.navigated.length, '标题是号码时也能认出已经开着');
  }
  // 输入框里有没发的字：先问，不刷新
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Bob', chat: '4930111111@c.us' }, compose: { box: true, empty: false } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'pending' && /没发的字/.test(r.why) && st.request.warn === true, '输入框有字：在顶部问，提醒会丢字');
    check(!st.navigated.length && !st.activated.length, '输入框有字：不切号、不跳转');
  }
  // 正常打开
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Bob', chat: '4930111111@c.us' }, peerAfterNav: { title: 'Anna', chat: `${NUM}@c.us` } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'opened' && !r.unconfirmed, '正常：打开并确认是这个号码');
    check(st.activated[0] === 'w1' && st.navigated.length === 1, '正常：切到这个号（不抢焦点）并跳转一次');
    const url = st.navigated[0].url;
    check(url === `https://web.whatsapp.com/send?phone=${NUM}` && url === sendUrl(NUM), `跳转的是 WhatsApp 自己的打开对话网址（${url}）`);
    const u = new URL(url);
    check(u.hostname === 'web.whatsapp.com' && [...u.searchParams.keys()].join() === 'phone', '网址里只有号码，没有 text（不会预填或发送文字）');
  }
  // 看不出号码（已存成联系人、隐藏号码 id）：算打开了，但没确认
  {
    const { opener } = fakeDeps({ peerAfterNav: { title: 'Anna Müller', chat: '123456789012345@lid' } });
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'opened' && r.unconfirmed === true && r.title === 'Anna Müller', '对话开了但看不出号码：opened + unconfirmed');
  }
  // 等不到对话（号码没注册 WhatsApp 等）
  {
    const { st, opener } = fakeDeps({ peerAfterNav: null });
    const t0 = st.clock;
    const r = await opener.open({ accountId: 'w1', phone: NUM });
    check(r.result === 'failed' && r.reason === 'no_chat' && st.clock - t0 >= WEB_WAIT_MS, `等 ${WEB_WAIT_MS / 1000} 秒没看到对话：报失败`);
  }
  // 轻量模式
  {
    const chats = [
      { jid: '4930999999@s.whatsapp.net', name: 'Bob' },
      { jid: `${NUM}@g.us`, name: '同号的群' },
      { jid: `${NUM}@s.whatsapp.net`, name: 'Anna Müller' },
    ];
    const { st, opener } = fakeDeps({ liteChats: chats });
    const r = await opener.open({ accountId: 'l1', phone: NUM });
    check(r.result === 'opened' && r.found === true && r.title === 'Anna Müller', '轻量模式：找到本机已有的对话');
    check(st.liteOpened.length === 1 && st.liteOpened[0].jid === `${NUM}@s.whatsapp.net` && st.activated[0] === 'l1', '轻量模式：切到这个号并选中这个对话（不选同号的群）');
    check(!st.navigated.length && st.reads === 0, '轻量模式：不碰网页');
    const { st: st2, opener: o2 } = fakeDeps({ liteChats: [] });
    const r2 = await o2.open({ accountId: 'l1', phone: '4930123456' });
    check(r2.result === 'opened' && r2.found === false && st2.liteOpened[0].jid === '4930123456@s.whatsapp.net', '轻量模式：本机没有这个号码的对话时开一个空对话');
  }

  // 代码里没有注入、按键、粘贴、发送
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'chat-open.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const bad = ['executeJavaScript', 'sendInputEvent', 'insertText', 'paste', 'liteSend', 'send(', 'text='].filter((w) => src.includes(w));
  check(!bad.length, `chat-open.js 没有注入、按键、粘贴、发送（${bad.join(', ') || '无'}）`);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const nav = main.slice(main.indexOf('const chatOpener = createChatOpener'), main.indexOf('const regionName'));
  check(/isWhatsAppUrl\(url\)/.test(nav) && /loadURL\(url\)/.test(nav), 'main.js 只让页面跳到 WhatsApp 的网址');
}

// ---------- AI 连着打开几个：排队，同一个网页号隔几秒 ----------
async function checkLine() {
  const { st, opener } = fakeDeps({ peerAfterNav: null });
  st.accounts.w2 = { id: 'w2', mode: 'web' };
  const at = [];
  const nav = st.navigated;
  const push = nav.push.bind(nav);
  nav.push = (x) => { at.push([x.id, st.clock]); st.peerAfterNav = { title: '', chat: `${x.url.split('=')[1]}@c.us` }; return push(x); };
  const nums = ['4915100000001', '4915100000002', '4915100000003'];
  const res = await Promise.all(nums.map((phone) => opener.open({ accountId: 'w1', phone })));
  const gaps = at.slice(1).map((x, i) => x[1] - at[i][1]);
  check(res.every((r) => r.result === 'opened') && at.length === 3 && gaps.every((g) => g >= AI_GAP_MS), `同时叫开 3 个：一个一个开，都打得开，中间隔 ${gaps.join('、')} 毫秒`);
  const t = st.clock;
  check((await opener.open({ accountId: 'w1', phone: nums[2] })).result === 'already' && (await opener.open({ accountId: 'w2', phone: nums[0] })).result === 'opened', '已经开着的、别的号');
  check(at[3][0] === 'w2' && at[3][1] - t < 2 * AI_GAP_MS, '换一个号不用再等一轮');
  const ac = new AbortController();
  const n = at.length;
  const two = [opener.open({ accountId: 'w1', phone: nums[0], signal: ac.signal }), opener.open({ accountId: 'w1', phone: nums[1], signal: ac.signal })];
  ac.abort();
  check((await Promise.all(two)).every((r) => r.reason === 'stopped') && at.length === n, 'AI 那边停了，还在排队的不再打开');
}

// ---------- 客户资料页的「开聊」：chat-open.js 的 openForUser 和 normalizePhone ----------
async function checkUserOpen() {
  const cases = [
    ['+49 151 2345678', '491512345678'], ['+49 (0)151 2345 6789', '4915123456789'], ['0049 151 2345678', '491512345678'],
    ['https://wa.me/4915123456789', '4915123456789'], ['wa.me/+4915123456789', '4915123456789'],
    ['https://api.whatsapp.com/send?phone=4915123456789&text=Hallo', '4915123456789'], ['+44\u00a07700 900123', '447700900123'],
    ['0049 (0)151 2345678', '491512345678'], ['(+49) (0)151 2345678', '491512345678'], ['(0)151 2345678', ''],
    ['+34 612/345/678', '34612345678'], ['  +1 (555) 123-4567 ', '15551234567'],
    ['0151 2345678', ''], ['Emma', ''], ['+49 151', ''], ['wa.me/abc', ''],
  ];
  const wrong = cases.filter(([raw, want]) => userPhone(raw) !== want).map(([raw]) => raw);
  check(!wrong.length, `开聊的号码整理（${cases.length} 种写法，错的：${wrong.join(' | ') || '无'}）`);

  // 没写国家码：按所选账号自己号码的国家码补（phone-parse.js 的规则）；认出国家、整理写法、位数提醒
  {
    const P = (raw, cc) => parsePhone(raw, cc);
    const fill = [
      ['0151 2345 6789', '49', '4915123456789', true], ['07911 123456', '44', '447911123456', true], ['7911 123456', '44', '447911123456', true],
      ['06 12 34 56 78', '33', '33612345678', true], ['(212) 555-0147', '1', '12125550147', true], ['(212) 555-0147', '49', '492125550147', true],
      ['06 1234 5678', '39', '390612345678', true], ['4915123456789', '33', '4915123456789', false], ['+1 (212) 555-0147', '49', '12125550147', false],
      ['0049 (0)151-2345 6789', '44', '4915123456789', false], ['0151 2345 6789', '', '', false], ['Emma', '49', '', false],
      ['151 23456789', '49', '4915123456789', true], ['17612345678', '49', '4917612345678', true], ['33612345678', '49', '33612345678', false],
      ['447911123456', '49', '447911123456', false], ['612345678', '34', '34612345678', true], ['3471234567', '39', '393471234567', true],
    ];
    const bad = fill.filter(([raw, cc, want, added]) => { const p = P(raw, cc); return p.digits !== want || p.added !== added; }).map(([raw, cc]) => `${raw}（${cc || '无'}）`);
    check(!bad.length, `开聊补国家码（${fill.length} 种，错的：${bad.join(' | ') || '无'}）`);
    check(P('0151 2345 6789', '').err === 'need_cc' && P('Emma', '49').err === 'bad', '开聊：账号没有自己的号码时不补，要用户带上国家码');
    check(userPhone('0151 2345 6789', '49') === '4915123456789' && userPhone('0151 2345 6789') === '', 'chat-open.js 的 normalizePhone 只在给了国家码时补');
    const names = [['+49 30 1234567', '德国'], ['+1 416 555 0147', '加拿大'], ['+1 212 555 0147', '美国'], ['+7 701 123 4567', '哈萨克斯坦'], ['+7 916 123 45 67', '俄罗斯'], ['+44 7911 123456', '英国']];
    const wrongName = names.filter(([raw, c]) => P(raw, '').country !== c).map(([raw]) => raw);
    check(!wrongName.length, `开聊认出国家（错的：${wrongName.join(' | ') || '无'}）`);
    check(P('+49 30 1234567', '').formatted === '+49 30 1234567' && P('06 12 34 56 78', '33').formatted === '+33 6 12 34 56 78' && P('+1 212 555 0147', '').formatted === '+1 212-555-0147', '开聊：号码按当地习惯分组');
    const short = P('+33 6 12 34 56', '');
    check(short.digits === '336123456' && !short.lenOk && short.expect.join() === '9', '开聊：法国号码少了两位，提醒一般 9 位，号码照样认');
    check(P('+33 6 12 34 56 78', '').lenOk && P('+49 1512 3456789', '').lenOk, '开聊：位数对的不提醒');
    check(ccOf('+49 151 2345678') === '49' && ccOf('+1 (212) 555-0147') === '1' && ccOf('0151 2345678') === '' && ccOf('') === '' && ccOf('4915123456789') === '49', '账号自己号码的国家码');
  }
  // 开聊历史（open-history.js）：重复的挪到最上、最多 50 条、文件坏了从空的开始、删掉的号不显示
  {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'waswitch-oh-'));
    const file = path.join(dir, 'open-history.json');
    const h1 = createOpenHistory(file);
    h1.add('a', '4915123456789', 1); h1.add('b', '4915123456789', 2); h1.add('a', '33612345678', 3); h1.add('a', '4915123456789', 4);
    const order = h1.list().map((e) => `${e.accountId}:${e.digits}`).join(',');
    check(order === 'a:4915123456789,a:33612345678,b:4915123456789', `开聊历史：同一个号下的同一个号码挪到最上，别的号下的另算（${order}）`);
    check(createOpenHistory(file).list().length === 3, '开聊历史：存进文件，重开还在');
    for (let i = 0; i < 60; i++) h1.add('a', String(4915100000000 + i), 10 + i);
    check(createOpenHistory(file).list().length === OPEN_KEEP, `开聊历史：最多留 ${OPEN_KEEP} 条`);
    fs.writeFileSync(file, '{oops');
    check(createOpenHistory(file).list().length === 0, '开聊历史：文件坏了从空的开始');
    const shown = shownOpens([{ accountId: 'gone' }, ...Array.from({ length: 10 }, (_, i) => ({ accountId: i % 2 ? 'a' : 'lite' }))], (id) => id === 'a');
    check(shown.length === 5 && shown.every((e) => e.accountId === 'a'), '开聊历史：删掉的号、轻量号下的不显示，最多显示 8 条');
    check(shownOpens(Array.from({ length: 20 }, () => ({ accountId: 'a' })), () => true).length === 8, '开聊历史：页面上最多 8 条');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 用户在打字（就在我们的面板里输入号码）也直接开，不问
  {
    const { st, opener } = fakeDeps({ busy: true, peerAfterNav: { title: '+49 151 23456789', chat: '' } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'opened' && st.navigated.length === 1 && st.navigated[0].url === sendUrl(NUM) && !st.request, '开聊：用户刚在打字也直接跳到 /send?phone=号码，不在顶部问');
    check(st.activated[0] === 'w1', '开聊：先切到这个号');
  }
  // 输入框里有没发的字：停下，不跳；force 后才跳
  {
    const { st, opener } = fakeDeps({ compose: { box: true, empty: false }, peerAfterNav: { title: 'x', chat: `${NUM}@c.us` } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'failed' && r.reason === 'not_empty' && !st.navigated.length && !st.request, '开聊：输入框有字时返回 not_empty，不跳转、不弹横幅');
    const r2 = await opener.openForUser({ accountId: 'w1', phone: NUM, force: true });
    check(r2.result === 'opened' && st.navigated.length === 1, '开聊：用户点「仍然打开」（force）才跳转');
  }
  // 已经开着这个号码：不刷新
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Lena', chat: `${NUM}@c.us` } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'already' && !st.navigated.length, '开聊：已经开着这个号码的对话时不刷新');
  }
  // 轻量号、页面有问题、号码不对、横幅在等
  {
    const { st, opener } = fakeDeps({ problems: new Set(['w1']), request: null });
    const lite = await opener.openForUser({ accountId: 'l1', phone: NUM });
    check(lite.result === 'failed' && lite.reason === 'lite' && !st.liteOpened.length && !st.activated.length, '开聊：轻量号不开（不能给没聊过的号码发消息）');
    const pr = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(pr.result === 'failed' && pr.reason === 'problem', '开聊：页面有问题时不开');
    const bad = await opener.openForUser({ accountId: 'w1', phone: '+49 151' });
    check(bad.result === 'failed' && bad.reason === 'bad_phone', '开聊：没整理过的号码不开');
    const gone = await opener.openForUser({ accountId: 'zz', phone: NUM });
    check(gone.result === 'gone', '开聊：账号不在了');
    const { st: st2, opener: o2 } = fakeDeps({ request: { kind: 'draft', id: 'w1' } });
    const busy = await o2.openForUser({ accountId: 'w1', phone: NUM });
    check(busy.result === 'busy' && !st2.navigated.length, '开聊：AI 起草的横幅在等时不开，返回 busy');
  }
  // main.js：开聊只记号码和名字，不碰 WhatsApp 的通讯录
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const block = main.slice(main.indexOf('function rememberNumber'), main.indexOf("handleShell('chat:openNumber'") + 1600);
  check(/openForUser/.test(block) && /parsePhone\(phone, ccOf\(ownNumber\(acc\)\)\)/.test(block) && !/executeJavaScript|sendInputEvent|insertText/.test(block), 'main.js 的开聊先整理号码再交给 openForUser，没有注入和按键');
}

(async () => {
  await checkOpener();
  await checkLine();
  await checkUserOpen();
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
