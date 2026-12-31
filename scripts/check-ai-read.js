// AI 接口读聊天（src/ai-read.js）的自检，在 Electron 里用仿的 WhatsApp 页面跑真的读法：
//   网页号：从 WhatsApp 自己的内存里读全部对话和已载入的消息，不点、不滚、不联网、不调它的任何方法、不留东西；
//          内存读不到时退回左侧列表和当前打开的对话（read-messages.js）；几千条消息时也不卡
//   轻量号：真的 ChatStore（临时目录、随机密钥）+ lite/history.mjs，读任意对话，不标已读
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-ai-read.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow } = require('electron');
const install = require('./fixtures/wa-memory');

let failures = 0;
const say = (s) => fs.writeSync(2, `${s}\n`); // app.exit 时 stdout 可能丢，写 stderr
const check = (ok, text) => { say(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const nowSec = Math.floor(Date.now() / 1000);
const JURGEN = '491701234567@c.us';
const CHATS = [
  {
    jid: JURGEN, title: 'Jürgen Müller', t: nowSec - 300, unread: 2,
    msgs: [{ id: 'A1', me: true, t: nowSec - 9000, body: 'Our price is EUR 120.' }, { id: 'A2', t: nowSec - 7200, body: 'Can you ship\nto Berlin?' }],
    global: [{ id: 'A2', t: nowSec - 7200, body: 'Can you ship\nto Berlin?' }, { id: 'A3', type: 'image', t: nowSec - 600, body: '/9j/BASE64THUMB', caption: 'This one' }, { id: 'A4', type: 'ptt', t: nowSec - 300 }, { id: 'A5', type: 'e2e_notification', t: nowSec - 200, body: 'x' }, { id: 'A6', type: 'reaction', t: nowSec - 100 }],
  },
  { jid: '271828180055@lid', title: 'Claire Dubois', t: nowSec - 60, msgs: [{ me: true, t: nowSec - 60, body: 'Bonjour Claire' }], complete: true },
  { jid: '120363000000@g.us', title: 'Messe Berlin', t: nowSec - 30, unread: 5, msgs: [{ t: nowSec - 30, body: 'Meeting um 10?', author: '4917000000@c.us', notifyName: 'Lena' }] },
  { jid: '34612345678@c.us', title: '', name: 'Lucía', t: nowSec - 500, archive: true, mute: -1, msgs: [{ t: nowSec - 500, body: '¿Precio?' }] },
  { jid: '33612345678@c.us', title: '+33 6 12 34 56 78', t: nowSec - 4000, unread: 1, mute: nowSec + 3600, msgs: [] },
  { jid: 'status@broadcast', title: 'Status', t: nowSec, msgs: [{ t: nowSec, body: 'story' }] },
];
const CONTACTS = [{ id: '271828180055@lid', name: 'Claire', phone: '33698765432@c.us' }];

async function main() {
  const waPage = require('../src/wa-page');
  const { createAiReader } = require('../src/ai-read');
  const { createMessageReader } = require('../src/read-messages');
  const { ChatStore } = await import('../src/lite/store.mjs');
  const { findChat, readHistory } = await import('../src/lite/history.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-airead-'));
  const w = new BrowserWindow({ show: true, width: 1000, height: 700 });
  const wc = w.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const page = async (file, data) => { await w.loadFile(path.join(__dirname, 'fixtures', file)); if (data) await js(`(${install})(${JSON.stringify(data)})`); };

  // ---------- 轻量号的聊天缓存 ----------
  fs.mkdirSync(path.join(dir, 'lite'), { recursive: true });
  const store = new ChatStore(path.join(dir, 'lite'), crypto.randomBytes(32), (e) => say(`写盘失败 ${e.message}`));
  const ANNA = '4915123456789@s.whatsapp.net';
  store.updateChat({ id: ANNA, name: 'Anna Weber' });
  for (let i = 0; i < 250; i += 1) store.addMessage({ key: { remoteJid: ANNA, id: `L${i}`, fromMe: i % 2 === 1 }, message: { conversation: `msg ${i}` }, messageTimestamp: nowSec - 30000 + i * 60 }, { countUnread: i === 248 });
  const liteUnread = store.chats.get(ANNA).unread;
  const liteHost = {
    chatList: async () => [{ jid: ANNA, name: 'Anna Weber', number: '4915123456789', unread: 1, ts: nowSec - 100, me: false, preview: 'msg 248', wait: nowSec - 200 }, { jid: '120363@g.us', name: 'Team', group: true, ts: nowSec - 50, me: true, preview: 'ok' }],
    findChat: async (_id, chat) => findChat(store, chat),
    history: async (_id, jid, limit) => readHistory(store, jid, limit),
  };

  const accounts = [{ id: 'w1', mode: 'web' }, { id: 'l1', mode: 'lite' }];
  const findAcc = (id) => accounts.find((a) => a.id === id);
  const isLite = (a) => a && a.mode === 'lite';
  let loaded = true;
  const logs = [];
  const shared = { findAcc, isLite, webContents: (id) => (id === 'w1' && loaded ? wc : null), waPage, lite: () => liteHost };
  const reader = createAiReader({ ...shared, openReader: createMessageReader({ ...shared, liteOpenChat: () => null }), log: (m) => logs.push(m) });
  const chats = (id) => reader.chats(id, { fresh: true });

  // ---------- 网页号：三种内存写法结果一样 ----------
  const results = [];
  for (const shape of ['fields', 'getters', 'store']) {
    await page('wa-chatlist-real.html', { shape, chats: CHATS, contacts: CONTACTS });
    const r = await chats('w1');
    const m = await reader.messages('w1', r.chats.find((c) => c.name === 'Jürgen Müller'), 50);
    results.push(JSON.stringify([r, m]));
    check(r.ok && r.source === 'all' && r.chats.length === 5, `${shape}：读到全部对话（${r.chats.length} 个，不含动态），不只是屏幕上看得见的`);
    const left = await js(`({ touched: window.__touched, names: Object.getOwnPropertyNames(window).filter((n) => n !== '__names' && !window.__names.split(',').includes(n)) })`);
    check(!left.touched.length && !left.names.length, `${shape}：没有点击、滚动、联网、改页面，没调 WhatsApp 的方法，没留东西 ${JSON.stringify(left)}`);
  }
  check(results[0] === results[1] && results[1] === results[2], '三种写法读出来一样');

  const [r, m] = JSON.parse(results[0]);
  const j = r.chats.find((c) => c.name === 'Jürgen Müller');
  check(j.number === '491701234567' && j.unread === 2 && j.me === false && j.text === '[语音]' && j.since === (nowSec - 7200) * 1000, '最后一条、号码、未读、从什么时候开始等，都对');
  check(eq(j.recent.map((x) => [x.me, x.text]), [[true, 'Our price is EUR 120.'], [false, 'Can you ship\nto Berlin?'], [false, '[图片] This one'], [false, '[语音]']]), `没回的带上最后几条：两处来的不重复，图片只给说明不给缩略图，系统提示和表情回应不算 ${JSON.stringify(j.recent)}`);
  check(m.ok && m.messages.length === 4 && m.messages[1].at === (nowSec - 7200) * 1000 && m.more === true, '一个对话的消息从旧到新，更早还有没载入的标出来');
  const cl = r.chats.find((c) => c.name === 'Claire Dubois');
  check(cl.number === '33698765432' && cl.me === true && !cl.recent && cl.since === 0, '用隐私编号（@lid）的客户也认得出手机号；我们回过的不算在等');
  const g = r.chats.find((c) => c.group);
  check(g.name === 'Messe Berlin' && g.number === '' && !g.recent, '群标成群');
  const lu = r.chats.find((c) => c.name === 'Lucía');
  const fr = r.chats.find((c) => c.number === '33612345678');
  check(lu.archived && lu.muted && fr.muted && fr.me === false && fr.since > 0 && !j.muted, '归档、静音（永久和到某个时间）都认得；没有消息但有未读的算客户在等');
  const gm = await reader.messages('w1', g, 10);
  check(gm.messages[0].sender === 'Lena', '群里写明是谁说的');
  // 在说过的话里找字
  const said = await reader.search('w1', r.chats, ['berlin', 'PRICE']);
  check(said.ok && eq(said.hits.map((x) => [x.chat.name, x.m.me, x.m.text]).sort(), [['Jürgen Müller', false, 'Can you ship\nto Berlin?'], ['Jürgen Müller', true, 'Our price is EUR 120.']].sort()) && said.chats === 5 && said.read > 0, `在全部聊天里找字：不分大小写，两处来的不重复（找了 ${said.chats} 个对话、${said.read} 条，${said.hits.map((x) => x.m.text.replace(/\s+/g, ' ')).join(' / ')}）`);
  const less = await reader.messages('w1', j, 1);
  check(less.messages.length === 1 && less.rest === 3 && m.rest === 0, '只要最后几条时，写明前面还有几条没给');
  check(!logs.some((l) => /Jürgen|Berlin|\d{8}/.test(l)) && logs.length === 1, `日志只写条数，不写名字和内容，来源没变不重复写：${logs.join('；')}`);

  // ---------- 图片、语音：已经看过、转过的写出来 ----------
  const { TrStore, textKey } = require('../src/trstore');
  const { voiceText, hashOf, msgKey } = require('../src/floatcore');
  const { imgKeyOf, imageLine } = require('../src/image-read');
  const tr = new TrStore(path.join(dir, 'tr'));
  const hex = (n) => `3EB0${String(n).padStart(28, 'A')}`;
  // 和翻译那边记的一样：对话按页面上的名字（chat:名字）、按手机号、按轻量号的编号各一种
  const heardAt = (acc, chat, n, text) => tr.putHeard(acc, hashOf(acc, `chat|${chat}`), textKey(`voice:${msgKey(`false_${chat}_${hex(n)}`)}`), text);
  const images = { [hex(1)]: { kind: 'photo', desc: '一盒假睫毛的包装' }, [hex(11)]: { kind: 'payment', payment: { amount: '1,250.00', currency: 'USD', method: 'PayPal' } } };
  const media = (id, kind, ids, cap) => {
    if (kind === 'image') { const x = images[imgKeyOf(ids[0])]; return x ? imageLine(x, cap) : ''; }
    const said = ids.map((x) => voiceText(tr, id, x)).find(Boolean);
    return said ? `[语音] ${said}` : '';
  };
  const seer = createAiReader({ ...shared, openReader: createMessageReader({ ...shared, liteOpenChat: () => null }), media });
  heardAt('w1', 'chat:Anna_Müller'.replace(/_/g, ' '), 2, 'Do you ship to Hamburg?');
  heardAt('w1', '4915111110001@c.us', 3, 'I need fifty trays.');
  tr.putKey('w1', hashOf('w1', 'chat|4915111110001@c.us'), textKey(`voice:${msgKey(`false_4915111110001@c.us_${hex(6)}`)}`), { tr: '周五前能到吗？', text: 'Can it arrive before Friday?' });
  await page('wa-chatlist-real.html', { shape: 'fields', chats: [{
    jid: '4915111110001@c.us', title: 'Anna_Müller', t: nowSec - 60, unread: 6,
    msgs: [{ id: hex(1), type: 'image', t: nowSec - 600, body: '/9j/BASE64THUMB', caption: 'This one' }, { id: hex(2), type: 'ptt', t: nowSec - 500 }, { id: hex(3), type: 'ptt', t: nowSec - 400 },
      { id: hex(4), type: 'image', t: nowSec - 300 }, { id: hex(5), type: 'ptt', t: nowSec - 200 }, { id: hex(6), type: 'ptt', t: nowSec - 60 }],
  }] });
  const seenAs = ['[图片：一盒假睫毛的包装] This one', '[语音] Do you ship to Hamburg?', '[语音] I need fifty trays.', '[图片]', '[语音]', '[语音] Can it arrive before Friday?'];
  const sc = await seer.chats('w1', { fresh: true });
  const sm = await seer.messages('w1', sc.chats[0], 20);
  check(eq(sm.messages.map((x) => x.text), seenAs), `图片写出识图的说明，语音写出转好的文字，没看过、没转过的照旧：${sm.messages.map((x) => x.text).join(' / ')}`);
  check(eq(sc.chats[0].recent.map((x) => x.text), seenAs) && sc.chats[0].text === seenAs[5], '「谁没回」里带的最后几条、最后一条也一样');
  check(sm.messages.every((x) => Object.keys(x).join() === 'me,at,text'), '消息编号这些不给 AI');
  const heard = await seer.search('w1', sc.chats, ['hamburg', '假睫毛', 'fifty']);
  check(eq(heard.hits.map((x) => x.m.text).sort(), [seenAs[0], seenAs[1], seenAs[2]].sort()) && heard.hits.every((x) => Object.keys(x.m).join() === 'me,at,text'), `转好的语音、看过的图片也找得到（${heard.hits.length} 条）`);

  // ---------- 不卡：1000 个对话、2 万条消息 ----------
  await page('wa-chatlist-real.html', { shape: 'fields', chats: CHATS, contacts: CONTACTS, bulk: { chats: 1000, msgs: 20, t: nowSec } });
  const times = [];
  let big;
  for (let i = 0; i < 5; i += 1) { const t = Date.now(); big = await chats('w1'); times.push(Date.now() - t); }
  const find = [];
  let hit;
  for (let i = 0; i < 5; i += 1) { const t = Date.now(); hit = await reader.search('w1', big.chats, ['zzz', 'hello']); find.push(Date.now() - t); }
  check(hit.ok && hit.chats >= 1000 && hit.read >= 20000 && Math.min(...find) < 400, `在 2 万条里找字：一次 ${Math.min(...find)} 毫秒（${hit.chats} 个对话、${hit.read} 条，对得上 ${hit.hits?.length} 条）`);
  check(big.chats.length === 1000 && Math.min(...times) < 400, `1000 个对话、2 万条消息：读一次 ${Math.min(...times)} 毫秒`);
  const t0 = Date.now();
  const same = await Promise.all(Array.from({ length: 50 }, () => reader.chats('w1')));
  check(same.every((x) => x.chats.length === 1000) && Date.now() - t0 < 400, `1.5 秒内反复看对话列表只读一次页面：50 次 ${Date.now() - t0} 毫秒`);

  // ---------- 内存读不到（WhatsApp 改版）：退回屏幕上看得见的 ----------
  await page('wa-chatlist-real.html');
  const v = await chats('w1');
  check(v.ok && v.source === 'visible' && v.chats.some((c) => c.name === 'Sophie Martin') && v.chats.some((c) => c.me === true), `内存读不到：改读左侧列表（${v.chats && v.chats.length} 个）`);
  check(logs.some((l) => /内存读不到（no_store）/.test(l)), '日志写明改用了哪种读法');
  await page('wa-chat.html');
  await js(`document.querySelector('[data-id="false_222@g.us_EEE_333@c.us"]').setAttribute('data-id', 'false_111@c.us_EEE'); true`);
  const before = await js('document.body.innerHTML');
  const o = await reader.messages('w1', { key: '', name: 'Carlos García', number: '' }, 20);
  check(o.ok && o.messages.length === 5 && o.messages[0].text === '¿Tienen la talla M en negro?' && o.more === true && Number.isFinite(o.messages[0].at), '内存读不到时，正开着的对话照样能读');
  check(eq(await reader.messages('w1', { key: '', name: 'Anna Weber', number: '' }, 20), { ok: false, reason: 'not_open' }), '没开着的对话读不到，不会拿开着的那个顶替');
  check(await js('document.body.innerHTML') === before, '读完页面一点没变');

  // ---------- 要扫码、没加载、没有这个号、页面卡死 ----------
  await js(`document.body.insertAdjacentHTML('beforeend', '<div data-ref="x"></div>'); true`);
  check((await chats('w1')).reason === 'no_login', '停在二维码页：说明要扫码');
  loaded = false;
  check((await chats('w1')).reason === 'loading' && (await reader.messages('w1', j, 5)).reason === 'loading', '页面没加载好：说明');
  loaded = true;
  check((await chats('zz')).reason === 'gone', '没有这个号：说明');
  await page('wa-chatlist-real.html');
  js('setTimeout(() => { const t = Date.now(); while (Date.now() - t < 7000); }, 0); true');
  await new Promise((res) => setTimeout(res, 100));
  const t1 = Date.now();
  const hang = await chats('w1');
  check(!hang.ok && hang.reason === 'timeout' && Date.now() - t1 < 6000, `页面卡住时到时间就返回，不一直等（${Date.now() - t1} 毫秒，${hang.reason}）`);

  // ---------- 轻量号 ----------
  const l = await chats('l1');
  check(l.ok && l.source === 'all' && l.chats.length === 2 && l.chats[1].number === '4915123456789' && l.chats[1].since === (nowSec - 200) * 1000 && l.chats[0].group, '轻量号：读后台保存的全部对话');
  const lm = await reader.messages('l1', l.chats[1], 200);
  check(lm.ok && lm.messages.length === 200 && lm.messages[199].text === 'msg 249' && lm.messages[199].me === true && lm.more, '轻量号：一次能读 200 条');
  const ls = await reader.search('l1', l.chats, ['MSG 24']);
  check(ls.ok && ls.hits.length === 10 && ls.hits.every((x) => x.chat.key === ANNA), `轻量号也能找字（${ls.hits.length} 条）`);
  check(store.chats.get(ANNA).unread === liteUnread && liteUnread > 0, '轻量号：读完不标已读');
  heardAt('l1', ANNA, 12, 'Can I get a sample?');
  store.addMessage({ key: { remoteJid: ANNA, id: hex(11) }, message: { imageMessage: { caption: 'Paid', mimetype: 'image/jpeg', mediaKey: new Uint8Array(32), directPath: '/v/y' } }, messageTimestamp: nowSec - 90 }, {});
  store.addMessage({ key: { remoteJid: ANNA, id: hex(12) }, message: { audioMessage: { ptt: true, seconds: 4, mimetype: 'audio/ogg', mediaKey: new Uint8Array(32), directPath: '/v/x' } }, messageTimestamp: nowSec - 80 }, {});
  const li = (await seer.messages('l1', l.chats[1], 3)).messages.map((x) => x.text);
  check(eq(li, ['msg 249', '[付款截图：PayPal 1,250.00 USD] Paid', '[语音] Can I get a sample?']), `轻量号的图片、语音也写出来：${li.join(' / ')}`);

  store.save.cancel();
  fs.rmSync(dir, { recursive: true, force: true });
}

app.whenReady().then(main).then(() => {
  say(failures ? `\n${failures} 项失败` : '\nAI 读聊天自检全部通过');
  app.exit(failures ? 1 : 0);
}, (e) => { say(String(e && e.stack)); app.exit(1); });
