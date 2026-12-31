// 网页版号的 CRM 采集：把 readOpenChat 读到的一条消息变成队列里的一条。
// 消息编号形如 "false_8613800000000@c.us_3EB0..."：前缀是方向，中间是对方。
// 新版 WhatsApp 网页的编号没有前缀，readOpenChat 按气泡补成 "false_chat:<对话标题>_<原编号>"，中间不再有对方。
// 对方是隐私编号（@lid）或编号里没有对方时，用主进程查到的这个对话的号码（peer）；查不到就跳过并计数。
// 群（@g.us）、频道、状态等不收。

// 绝对时间已经在账号页面的时区里算好，不能在主进程再用系统时区重建。
// 日 / 月拿不准时，取不晚于现在、离现在最近的候选；没有可靠时间就不采集。
function timeOf(t, now) {
  if (!t) return null;
  const soon = now + 5 * 60 * 1000; // 电脑时钟差几分钟也算
  const options = (t.ambig ? [t.at, t.altAt] : [t.at]).filter((x) => Number.isSafeInteger(x) && x <= soon);
  if (!options.length) return null;
  return { at: Math.max(...options), approx: t.ambig === true };
}

// 消息编号拆成 { out, jid }：jid 是中间那段（"号码@c.us"、"…@lid"、"chat:标题"）。
// 没有 true_/false_ 前缀时看 readOpenChat 按气泡认出的方向（out），jid 为空。认不出返回 null
function partsOf(msg) {
  if (!msg || typeof msg.id !== 'string' || !msg.id) return null;
  const m = /^(true|false)_([^_]+)_./.exec(msg.id);
  if (m) return { out: m[1] === 'true', jid: m[2] };
  if (/^(true|false)_/.test(msg.id) || typeof msg.out !== 'boolean') return null;
  return { out: msg.out, jid: '' };
}

const PHONE_JID = /^(\d{6,20})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/;
// 对话编号里的号码（"号码@c.us"），没有是 ''
const phoneOfChat = (chat) => { const m = PHONE_JID.exec(String(chat || '')); return m ? m[1] : ''; };

// 编号里没有号码时，这条消息是谁的：只用主进程给的、和这个对话对得上的号码。
// peer：{ chat, title, digits, group, pair }（readOpenChat 读到的对话编号和标题 + 查到的号码）。
// pair：readOpenChat 核对过是同一个人的 { pn, lid }（同一个私聊里手机号编号和隐私编号混在一起）：这个隐私编号的消息算到这个号码下。
// 返回号码、'' (单聊但查不到号码) 或 null（群、或者对不上这个对话）
function peerOf(jid, name, peer) {
  if (jid.endsWith('@lid')) {
    const pair = peer && peer.pair;
    const lid = /^(\d{5,25})(?::\d+)?@lid$/.exec(jid);
    if (pair && lid && pair.lid === `${lid[1]}@lid` && /^[1-9]\d{7,14}$/.test(String(pair.pn || '')) && peer.chat === `${pair.pn}@c.us`) return pair.pn;
    if (!peer || peer.chat !== jid) return '';
    return /^\d{7,15}$/.test(String(peer.digits || '')) ? peer.digits : '';
  }
  if (jid && !jid.startsWith('chat:')) return null; // 群、频道、状态等
  // 新版编号：对话只认标题，标题要和读到的对话一致；对话编号认不出（新版页面没有）才用查到的号码
  if (peer && peer.group === true) return null;
  if (!peer || peer.chat) return '';
  const title = String(peer.title || '');
  if (!title || title !== name || (jid && jid !== `chat:${title.replace(/_/g, ' ')}`)) return '';
  return /^\d{7,15}$/.test(String(peer.digits || '')) ? peer.digits : '';
}

const NO_TEXT = '[非文字消息]'; // 图片、语音这类没有文字的消息，来财按它认（full-sync-page.js 也是这一句）
// 图片、视频、文件、语音带着文字：文字前面加标记，和轻量号传的一样（lite/crm.mjs 的 PLACEHOLDER）；是媒体但分不清种类的用 NO_TEXT（shen 2026-12-31）。
// media 是 wa-page.js 的 mediaOf 认出来的，纯文字没有，不加
const MARKS = { image: '[图片]', video: '[视频]', voice: '[语音]', file: '[文件]', other: NO_TEXT };
const withMark = (media, text) => (Object.hasOwn(MARKS, media) ? `${MARKS[media]} ${text}` : text);

// 返回 null（不收）、{ skip: 'nonumber' | 'notime' } 或 { item }。
// name：打开的对话的标题（对方在 WhatsApp 里的名字，queue.js 会去掉像号码的）
// peer：见 peerOf；不给就只收编号里带号码的
function webItem(msg, since, now, name = '', peer = null) {
  const p = partsOf(msg);
  if (!p) return null;
  const pn = PHONE_JID.exec(p.jid);
  const digits = pn ? pn[1] : peerOf(p.jid, name, peer);
  if (digits === null) return null;
  const time = timeOf(msg.t, now);
  if (!time) return { skip: 'notime' };
  const { at, approx } = time;
  if (at < since) return null;
  if (!digits) return { skip: 'nonumber' }; // @lid 或新版编号：拿不到真实号码
  const text = typeof msg.text === 'string' && msg.text ? withMark(msg.media, msg.text) : NO_TEXT;
  const item = { mid: msg.id.slice(0, 300), peer: digits, out: p.out, at, approx, text };
  if (typeof name === 'string' && name) item.name = name.slice(0, 100);
  return { item };
}

// 记住这次运行里每个对话读到过哪些消息（只在内存里）。
// 读不出时间的消息一律跳过：第一次显示也可能是滚动加载的历史，不能当作新收到。
// 已见编号只用来避免重复累计跳过计数，不参与判断消息是否新收到。
const MAX_IDS = 400;
const MAX_CHATS = 200; // 最多记这么多个对话，最久没读到的先丢（丢了最多是跳过计数多算一次）
class WebReader {
  constructor() { this.chats = new Map(); } // "账号|对话" -> Set(消息编号)

  // 返回 { items, nonumber, notime }；nonumber / notime 只算第一次见到的
  // peer：这个对话查到的号码，见 peerOf
  collect(accId, msgs, since, now, name = '', peer = null) {
    const out = { items: [], nonumber: 0, notime: 0 };
    for (const m of msgs) {
      const p = partsOf(m);
      if (!p) continue;
      const key = `${accId}|${p.jid || `chat:${String(name).replace(/_/g, ' ')}`}`;
      let seen = this.chats.get(key);
      if (!seen) seen = new Set();
      const isNew = !seen.has(m.id);
      seen.add(m.id);
      if (seen.size > MAX_IDS) seen = new Set([...seen].slice(-MAX_IDS / 2));
      this.chats.delete(key); // 放到最后：最近读到的
      this.chats.set(key, seen);
      if (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value);
      const x = webItem(m, since, now, name, peer);
      if (!x) continue;
      if (x.item) out.items.push(x.item);
      else if (isNew) out[x.skip] += 1;
    }
    return out;
  }

  forget(accId) {
    for (const k of this.chats.keys()) if (k.startsWith(`${accId}|`)) this.chats.delete(k);
  }
}

const RAW_MSG_ID = /^[0-9A-Za-z_-]{12,64}$/;

// 一次读到的对话（readOpenChat 的结果，或 wa-page.js 的 takeChatSnaps 存下的一份）收进上传队列。
// peerNumber(peer)：编号里没有号码时查这个对话的号码（主进程给 peer-clock.js 的 webPeerNumber）；
// still()：查完号码后再问一次还要不要收（采集关了就不收）。返回 { n: 进队列的条数, got, images, peer }，
// peer：这个对话是和哪个号码的单聊（只有数字；群、断定不了是单聊、查不到号码都是 ''），客户头像用（avatar.js）
async function collectRead({ accId, r, reader, queue, now = Date.now, peerNumber = async () => '', still = () => true }) {
  const peer = { chat: r.chat, title: r.title, group: r.group, digits: '', ...(r.pair ? { pair: r.pair } : {}) };
  if (r.msgs.length && !r.group && !phoneOfChat(r.chat)) {
    const msgIds = [];
    for (const m of r.msgs) {
      if (m && typeof m.raw === 'string' && RAW_MSG_ID.test(m.raw)) msgIds.push(m.raw);
    }
    const tailIds = msgIds.slice(-8);
    peer.digits = await peerNumber({ ...peer, oneToOne: r.oneToOne, ...(tailIds.length ? { msgIds: tailIds } : {}) });
  }
  if (!still()) return { n: 0, got: null, images: [], peer: '' };
  const got = reader.collect(accId, r.msgs, queue.since(accId), now(), r.title, peer); // 对话标题 = 对方的 WhatsApp 名字
  let n = 0;
  for (const item of got.items) if (queue.add(accId, item)) n += 1;
  if (got.nonumber) queue.skip(accId, got.nonumber);
  if (got.notime) queue.skipNoTime(accId, got.notime);
  const one = r.oneToOne === true && !r.group;
  return { n, got, images: imageItems(r, peer, now()), peer: one ? phoneOfChat(r.chat) || String(peer.digits || '') : '' };
}

// 这次读到的客户图片（识图用，见 image-read.js）：认得出号码的，{ mid, peer, name, at, caption, dataId, timeKnown }。
// mid、peer 和进上传队列的一样算（webItem 的 partsOf、peerOf），来财按它们对上同一条消息；dataId 是页面上的编号，下载时在 WhatsApp 存储里找。
// 没有说明文字的图片页面上常常读不出时间：先按读到的顺序给一个接近现在的时间（越靠下越新），下载前再按 WhatsApp 存储里的时间查是不是最近 31 天的
const IMAGE_DAYS_MS = 31 * 24 * 3600 * 1000;
function imageItems(r, peer, now) {
  const out = [];
  const list = Array.isArray(r.msgs) ? r.msgs : [];
  list.forEach((m, i) => {
    if (!m || m.img !== 1 || m.out) return;
    const p = partsOf(m);
    if (!p || p.out) return;
    const pn = PHONE_JID.exec(p.jid);
    const digits = pn ? pn[1] : peerOf(p.jid, r.title, peer);
    if (!digits) return;
    const time = timeOf(m.t, now);
    if (time && time.at < now - IMAGE_DAYS_MS) return;
    out.push({ mid: m.id.slice(0, 300), peer: digits, name: typeof r.title === 'string' ? r.title.slice(0, 100) : '', at: time ? time.at : now - (list.length - i), timeKnown: !!time,
      caption: typeof m.text === 'string' ? m.text : '', dataId: typeof m.raw === 'string' && m.raw ? m.raw : m.id });
  });
  return out;
}

// 页面上读不出时间的图片（没有说明文字）进不了上传队列，来财就没有这一条，看不到识图的说明。
// 识图时在 WhatsApp 存储里查到这一条的时间（at），按它补进队列（存储里确认过是图片，有说明文字就写「[图片] 说明」）。返回是否新加入；读得出时间的已经在队列里，不补
function queueImage(queue, accId, it, at, now = Date.now()) {
  if (it.timeKnown || !timeOf({ at }, now)) return false;
  return queue.add(accId, { mid: it.mid, peer: it.peer, out: false, at, text: it.caption ? withMark('image', it.caption) : NO_TEXT, name: it.name });
}

// 网页号多久读一次打开着的对话：员工正在看的号（looking）15 秒，别的号 60 秒。
// lastAt：每个号上次开始读的时间。定时器每 15 秒一轮，差 1 秒以内也算到了，不然会拖到下一轮
const READ_LOOKING_MS = 15 * 1000;
const READ_BG_MS = 60 * 1000;
function dueReads(ids, looking, lastAt, now) {
  return ids.filter((id) => now - (lastAt.get(id) || 0) >= (id === looking ? READ_LOOKING_MS : READ_BG_MS) - 1000);
}

module.exports = { imageItems, queueImage, webItem, timeOf, phoneOfChat, WebReader, collectRead, dueReads, READ_LOOKING_MS, READ_BG_MS };

