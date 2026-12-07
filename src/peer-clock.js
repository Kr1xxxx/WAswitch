// 顶栏“客户当地时间”：每 2 秒看一眼当前账号打开的是哪个对话，按客户号码算出时区告诉界面。
// 网页号在隔离环境里只读标题和对话编号（wa-page.js 的 readChatPeer），轻量号直接用打开的对话 jid。
// 新版 WhatsApp 的私聊编号常是隐私编号（@lid），存了名字的联系人标题又是名字：这时再查一次号码
// （网页号只读 WhatsApp 自己的本地数据，轻量号问后台进程的 lid 映射），查到的结果记一会儿，不每 2 秒都查。
// 只看当前账号、只在窗口看得见并且没锁时看。号码不出主进程，界面只拿到时区和城市名。
const waPage = require('./wa-page');
const { peerZone, customerPhone, fromChatId, fromText } = require('./customer-time');

const EVERY = 2000;
const FOUND_MS = 10 * 60 * 1000; // 查到的号码记 10 分钟
const MISS_MS = 60 * 1000; // 查不到的 1 分钟后再查（可能刚打开、本地数据还没写好）

// 查过的号码按“账号|编号|标题”记一会儿，顶栏和 CRM 采集共用。号码只在主进程里用，不写日志
const VERIFIED_WHY = /^(?:lid:|msg:|drawer:|group$)/;
const looked = new Map(); // key -> { digits, why, chat, evidence, until }（why：怎么查到的；轻量号记成 lid:lite）
function evidenceOf(r) {
  if (!r || typeof r !== 'object') return '';
  const msg = Array.isArray(r.msgIds) && r.msgIds.length ? r.msgIds[r.msgIds.length - 1] : '';
  const pair = r.pair && r.pair.pn && r.pair.lid ? `${r.pair.pn}|${r.pair.lid}` : '';
  const drawer = typeof r.drawerPhone === 'string' && r.drawerPhone ? '1' : '';
  return `${msg}|${pair}|${drawer}`;
}
function remembered(key, evidence = '') {
  const hit = looked.get(key);
  if (!hit || hit.until <= Date.now()) return null;
  if (VERIFIED_WHY.test(hit.why)) return hit;
  if (evidence && evidence !== hit.evidence) return null;
  return hit;
}
function remember(key, digits, why = '', { chat = '', evidence = '' } = {}) {
  const w = digits || why === 'group' ? String(why || '') : '';
  const existing = looked.get(key);
  if (existing && existing.until > Date.now() && VERIFIED_WHY.test(existing.why) && !VERIFIED_WHY.test(w)) return;
  if (looked.size > 300) looked.clear();
  const strong = VERIFIED_WHY.test(w);
  looked.set(key, {
    digits,
    why: w,
    chat: typeof chat === 'string' ? chat : '',
    evidence,
    until: Date.now() + (strong ? FOUND_MS : MISS_MS),
  });
}

// CRM 采集用：网页号打开的对话（readOpenChat 读到的 { chat, title }）是哪个号码。
// 编号里有号码就用编号的；标题本身是号码（没存名字的联系人）用标题；隐私编号（@lid）或新版页面认不出编号时，
// 查一次 WhatsApp 自己的本地数据（lookupPeerPhone）。群、查不到都返回 ''。
// 编号认不出时只能按标题找同名联系人：只有 readOpenChat 断定是和标题那个人的单聊（oneToOne）才找，
// 不然名字一样的群会被当成这个联系人
async function webPeerNumber(wc, accId, r) {
  if (!r || !wc) return '';
  const id = fromChatId(r.chat);
  if (id.group) return '';
  if (id.digits) return id.digits;
  const t = fromText(r.title);
  if (t) return t;
  if (!r.chat && !r.title) return '';
  if (!r.chat && r.oneToOne !== true) return '';
  const key = `${accId}|${r.chat}|${r.title}`;
  const hit = remembered(key, '');
  if (hit) return hit.why === 'group' ? '' : hit.digits;
  let digits = '';
  let why = '';
  let chat = '';
  try { ({ digits, why, chat = '' } = await waPage.lookupPeerPhone(wc, { chat: r.chat, title: r.title })); } catch { digits = ''; }
  if (!/^\d{7,15}$/.test(String(digits || ''))) digits = '';
  remember(key, digits, why, { chat, evidence: '' });
  return why === 'group' ? '' : digits;
}

function setupPeerClock(ctx) {
  const { findAcc, isLite, views, problems, liteChat, parkedCustomer } = ctx;
  let last = ''; // 上次发给界面的内容，没变就不发
  let busy = false;

  function send(accountId, zone) {
    const msg = { accountId, zone };
    const key = JSON.stringify(msg);
    if (key === last) return;
    last = key;
    const sv = ctx.shellView;
    if (sv && !sv.webContents.isDestroyed()) sv.webContents.send('peer:zone', msg);
  }

  // 编号和标题里都没有号码时查一次，结果按“账号|编号|标题”记住。号码只在这里用，不写日志
  const logged = new Set(); // 查不到的原因每个对话只记一次日志（不带号码和名字）
  // 返回 { digits, why, chat }
  async function lookup(acc, r, wc) {
    const none = { digits: '', why: '', chat: '' };
    const id = fromChatId(r.chat);
    if (id.group || id.digits || fromText(r.title)) return none;
    if (!r.chat && !r.title) return none;
    const key = `${acc.id}|${r.chat}|${r.title}`;
    const evidence = isLite(acc) ? '' : evidenceOf(r);
    const hit = remembered(key, evidence);
    if (hit) return { digits: hit.digits, why: hit.why || '', chat: hit.chat || '' };
    let digits = '';
    let why = '';
    let chat = '';
    let stores = [];
    if (isLite(acc)) {
      try { digits = String((await ctx.liteHost?.peerNumber(acc.id, r.chat)) || ''); } catch { digits = ''; }
      if (!/^\d{7,15}$/.test(digits)) { digits = ''; why = 'lite'; } else why = 'lid:lite';
    } else if (wc) {
      ({ digits, why, chat = '', stores = [] } = await waPage.lookupPeerPhone(wc, r));
    }
    remember(key, digits, why, { chat, evidence });
    const kind = /@lid$/.test(r.chat) ? 'lid' : r.chat ? 'other' : 'none';
    if (!digits && why !== 'group' && !logged.has(key)) {
      logged.add(key);
      if (logged.size > 300) logged.clear();
      console.log(`顶栏客户时间：认不出号码（编号 ${kind}，${why}${stores.length ? `，库表 ${stores.join(',')}` : ''}）`);
    }
    return { digits, why: digits || why === 'group' ? why : '', chat };
  }

  async function read(acc) {
    if (isLite(acc)) {
      const lc = liteChat(acc.id);
      if (!lc.jid) return null;
      const r = { chat: lc.jid, title: lc.view && lc.view.jid === lc.jid ? lc.view.title || '' : '' };
      const l = await lookup(acc, r, null);
      return { ...r, lookedUp: l.digits, why: l.why };
    }
    const view = views.get(acc.id);
    if (!view || view.webContents.isDestroyed()) return null;
    const r = await waPage.readChatPeer(view.webContents);
    if (!r) return null;
    const l = await lookup(acc, r, view.webContents);
    return { ...r, chat: r.chat || l.chat || '', lookedUp: l.digits, why: l.why };
  }

  async function tick() {
    if (busy || ctx.page !== 'account' || ctx.locked || !ctx.win || !ctx.win.isVisible() || ctx.win.isMinimized()) return;
    const acc = findAcc(ctx.activeId);
    if (!acc || problems.has(acc.id)) return;
    busy = true;
    try {
      const r = await read(acc);
      if (acc.id !== ctx.activeId) return;
      // 客户资料卡（crm/customer-ipc.js）：当前对话和查到的号码，由它按规则认号码
      if (typeof ctx.onPeer === 'function') {
        try { ctx.onPeer(acc.id, r ? { chat: r.chat || '', title: r.title || '', digits: r.lookedUp || '', why: r.why || '' } : null); } catch (e) { console.warn(`客户资料卡：${e && e.message}`); }
      }
      if (!r) { send(acc.id, null); return; }
      const customers = ctx.customerStore ? ctx.customerStore.list().filter((c) => !parkedCustomer(c)) : [];
      send(acc.id, peerZone({ chat: r.chat, title: r.title, lookedUp: r.lookedUp, customerPhone: customerPhone(customers, acc.id, r.title) }));
    } catch {
      // 读不到就保持上次的结果，下一轮再看
    } finally {
      busy = false;
    }
  }

  // 每半秒看一下换没换号：换了马上读，没换就 2 秒读一次
  let readAt = 0;
  let readFor = '';
  const timer = setInterval(() => {
    const now = Date.now();
    if (ctx.activeId === readFor && now - readAt < EVERY) return;
    readAt = now;
    readFor = ctx.activeId;
    tick();
  }, 500);
  return { tick, stop: () => clearInterval(timer) };
}

module.exports = { setupPeerClock, webPeerNumber };
