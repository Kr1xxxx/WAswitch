// 按号码打开对话（src/chat-open.js）自检：不需要 Electron、不需要 WhatsApp 账号，用假的数据跑一遍。
// 检查：
//   AI 接口用的（quiet）：已经开着不刷新；跳到 /send?phone=号码（网址里没有文字）并确认对话出现；不切号；
//            看不出号码时算“没确认”；等不到对话时报失败；同一个号一次一个；页面有问题时不开；代码里没有注入、按键、发送。
//            AI 在左侧列表里点开对话、核对是谁，在 check-ai-page.js 里查。
//   「开聊」（openForUser + normalizePhone）：输入框有字先停下、force 才跳、轻量号不开、号码整理认 wa.me 链接和 (0)。
// 运行：node scripts/check-open-chat.js（npm run check:mcp 会一起跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChatOpener, sendUrl, WEB_WAIT_MS, normalizePhone: userPhone } = require('../src/chat-open');
const { parsePhone, ccOf } = require('../src/phone-parse');
const { createOpenHistory, shownOpens, KEEP: OPEN_KEEP } = require('../src/open-history');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

// ---------- 主进程这边：chat-open.js ----------

// 假的 main.js：记录切号、跳转；页面读到的“当前对话”和“输入框”由测试设置
function fakeDeps(opts = {}) {
  const st = {
    accounts: { w1: { id: 'w1', mode: 'web' }, l1: { id: 'l1', mode: 'lite' } },
    problems: new Set(),
    peer: null, // 网页版当前打开的对话 { title, chat }
    peerAfterNav: null, // 跳转后出现的对话
    compose: { box: true, empty: true },
    activated: [], navigated: [], reads: 0,
    clock: 1_000_000,
    loaded: true,
    ...opts,
  };
  const wc = { id: 'wc' };
  const deps = {
    findAcc: (id) => st.accounts[id] || null,
    isLite: (acc) => acc.mode === 'lite',
    problem: (id) => st.problems.has(id),
    activate: (id) => st.activated.push(id),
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
    wait: async (ms) => { st.clock += ms; await new Promise((r) => setImmediate(r)); },
    now: () => st.clock,
  };
  return { st, opener: createChatOpener(deps) };
}

const NUM = '4915123456789';

async function checkOpener() {
  const open = (opener, accountId, phone) => opener.openForUser({ accountId, phone, quiet: true });
  // 账号不存在、轻量号、页面有问题、页面没加载、号码不对
  {
    const { st, opener } = fakeDeps();
    st.problems.add('w1');
    check((await open(opener, 'nope', NUM)).result === 'gone', '账号不存在：gone');
    const r = await open(opener, 'w1', NUM);
    check(r.result === 'failed' && r.reason === 'problem' && !st.navigated.length, '页面有问题（代理连不上等）：不开');
    st.problems.clear();
    st.loaded = false;
    const r2 = await open(opener, 'w1', NUM);
    check(r2.result === 'failed' && r2.reason === 'not_loaded' && !st.navigated.length, '页面还没加载：不开');
    st.loaded = true;
    const r3 = await open(opener, 'w1', '49&text=hi');
    check(r3.result === 'failed' && r3.reason === 'bad_phone' && !st.navigated.length, '号码里有别的字符：主进程这边也拒绝');
  }
  // 已经开着这个对话：不刷新
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Anna Müller', chat: `${NUM}@c.us` } });
    const r = await open(opener, 'w1', NUM);
    check(r.result === 'already' && !st.navigated.length && !st.activated.length, '对话已经开着：不刷新页面；AI 打开时不切到这个号');
    const { st: st2, opener: o2 } = fakeDeps({ peer: { title: '+49 151 23456789', chat: '' } });
    check((await open(o2, 'w1', NUM)).result === 'already' && !st2.navigated.length, '标题是号码时也能认出已经开着');
  }
  // 正常打开
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Bob', chat: '4930111111@c.us' }, peerAfterNav: { title: 'Anna', chat: `${NUM}@c.us` } });
    const r = await open(opener, 'w1', NUM);
    check(r.result === 'opened' && !r.unconfirmed && st.navigated.length === 1 && !st.activated.length, '正常：跳转一次，确认是这个号码，AI 打开时不切号');
    const url = st.navigated[0].url;
    check(url === `https://web.whatsapp.com/send?phone=${NUM}` && url === sendUrl(NUM), `跳转的是 WhatsApp 自己的打开对话网址（${url}）`);
    const u = new URL(url);
    check(u.hostname === 'web.whatsapp.com' && [...u.searchParams.keys()].join() === 'phone', '网址里只有号码，没有 text（不会预填或发送文字）');
  }
  // 同一个号正在打开时，不再开第二个；别的号照常
  {
    const { st, opener } = fakeDeps({ peerAfterNav: { title: 'Anna', chat: `${NUM}@c.us` } });
    st.accounts.w2 = { id: 'w2', mode: 'web' };
    const rs = await Promise.all([open(opener, 'w1', NUM), open(opener, 'w1', '4930111111'), open(opener, 'w2', NUM)]);
    check(rs.map((r) => r.result).join() === 'opened,busy,opened', `同一个号一次只开一个（${rs.map((r) => r.result).join('、')}）`);
  }
  // 看不出号码（已存成联系人、隐藏号码 id）：算打开了，但没确认
  {
    const { opener } = fakeDeps({ peerAfterNav: { title: 'Anna Müller', chat: '123456789012345@lid' } });
    const r = await open(opener, 'w1', NUM);
    check(r.result === 'opened' && r.unconfirmed === true && r.title === 'Anna Müller', '对话开了但看不出号码：opened + unconfirmed');
  }
  // 等不到对话（号码没注册 WhatsApp 等）
  {
    const { st, opener } = fakeDeps({ peerAfterNav: null });
    const t0 = st.clock;
    const r = await open(opener, 'w1', NUM);
    check(r.result === 'failed' && r.reason === 'no_chat' && st.clock - t0 >= WEB_WAIT_MS, `等 ${WEB_WAIT_MS / 1000} 秒没看到对话：报失败`);
  }

  // 代码里没有注入、按键、粘贴、发送
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'chat-open.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const bad = ['executeJavaScript', 'sendInputEvent', 'insertText', 'paste', 'liteSend', 'send(', 'text='].filter((w) => src.includes(w));
  check(!bad.length, `chat-open.js 没有注入、按键、粘贴、发送（${bad.join(', ') || '无'}）`);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const nav = main.slice(main.indexOf('const chatOpener = createChatOpener'), main.indexOf('const regionName'));
  check(/isWhatsAppUrl\(url\)/.test(nav) && /loadURL\(url\)/.test(nav), 'main.js 只让页面跳到 WhatsApp 的网址');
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
  {
    const { st, opener } = fakeDeps({ peerAfterNav: { title: '+49 151 23456789', chat: '' } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'opened' && st.navigated.length === 1 && st.navigated[0].url === sendUrl(NUM), '开聊：直接跳到 /send?phone=号码');
    check(st.activated[0] === 'w1', '开聊：先切到这个号');
  }
  // 输入框里有没发的字：停下，不跳；force 后才跳
  {
    const { st, opener } = fakeDeps({ compose: { box: true, empty: false }, peerAfterNav: { title: 'x', chat: `${NUM}@c.us` } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'failed' && r.reason === 'not_empty' && !st.navigated.length, '开聊：输入框有字时返回 not_empty，不跳转');
    const r2 = await opener.openForUser({ accountId: 'w1', phone: NUM, force: true });
    check(r2.result === 'opened' && st.navigated.length === 1, '开聊：用户点「仍然打开」（force）才跳转');
  }
  // 已经开着这个号码：不刷新
  {
    const { st, opener } = fakeDeps({ peer: { title: 'Lena', chat: `${NUM}@c.us` } });
    const r = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(r.result === 'already' && !st.navigated.length, '开聊：已经开着这个号码的对话时不刷新');
  }
  // 轻量号、页面有问题、号码不对
  {
    const { st, opener } = fakeDeps({ problems: new Set(['w1']) });
    const lite = await opener.openForUser({ accountId: 'l1', phone: NUM });
    check(lite.result === 'failed' && lite.reason === 'lite' && !st.activated.length, '开聊：轻量号不开（不能给没聊过的号码发消息）');
    const pr = await opener.openForUser({ accountId: 'w1', phone: NUM });
    check(pr.result === 'failed' && pr.reason === 'problem', '开聊：页面有问题时不开');
    const bad = await opener.openForUser({ accountId: 'w1', phone: '+49 151' });
    check(bad.result === 'failed' && bad.reason === 'bad_phone', '开聊：没整理过的号码不开');
    const gone = await opener.openForUser({ accountId: 'zz', phone: NUM });
    check(gone.result === 'gone', '开聊：账号不在了');
  }
  // main.js：开聊只记号码和名字，不碰 WhatsApp 的通讯录
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const block = main.slice(main.indexOf('function rememberNumber'), main.indexOf("handleShell('chat:openNumber'") + 1600);
  check(/openForUser/.test(block) && /parsePhone\(phone, ccOf\(ownNumber\(acc\)\)\)/.test(block) && !/executeJavaScript|sendInputEvent|insertText/.test(block), 'main.js 的开聊先整理号码再交给 openForUser，没有注入和按键');
}

(async () => {
  await checkOpener();
  await checkUserOpen();
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
