// 轻量模式的聊天缓存：只存文字和类型说明（图片、语音等显示成“[图片]”），不下载媒体。
// 客户发来的语音另外记下载信息（mediaKey、directPath、url，几百字节），转文字时才下载（见 session.mjs 的 voice）。
// 客户发来的图片也一样记下载信息，识图时才下载（见 session.mjs 的 image、src/image-read.js）。
// 每个对话最多保留 500 条，加密后写盘（见 vault.mjs）。
import path from 'node:path';
import { getContentType, normalizeMessageContent, isJidGroup, isJidBroadcast, isJidNewsletter, jidNormalizedUser, proto } from 'baileys';
import { readSealed, writeSealed, debounced } from './vault.mjs';

export const MAX_PER_CHAT = 500;
const MAX_UNREAD_KEYS = 50;
export const MAX_NAMES = 2000; // 联系人名称最多记这么多（通讯录很大时不会整个写盘）
export const MAX_ALT_PN = 5000; // @lid -> 真实号码映射上限（超出按最近使用/插入顺序裁剪）
export const MAX_SENT = 50; // 自己发出的消息保留原文，对方没收到、请求重发时用
export const MAX_VOICES = 1000; // 客户发来的语音的下载信息最多记这么多条（最早的先删）
export const MAX_IMAGES = 1000; // 客户发来的图片的下载信息最多记这么多条（最早的先删）

const ALT_PN_RE = /^\d{6,20}(?::\d+)?@s\.whatsapp\.net$/;
// 统一 @lid 键格式（去掉可能带的设备号 :12），保证 addMessage / captureCrm / backfillItems / peerNumber 查写一致
export function lidKey(jid) {
  const s = String(jid || '');
  return s.endsWith('@lid') ? s.replace(/:\d+@lid$/, '@lid') : '';
}

// 不显示的对话：状态、广播、频道
export const ignoredJid = (jid) => !jid || isJidBroadcast(jid) || isJidNewsletter(jid);
// 群组 / 广播 / 频道 JID（供消息通知过滤等处统一判断）
export const isGroupJid = (jid) => !!(jid && (isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)));

export const toNumber = (t) => {
  if (t === null || t === undefined) return 0;
  if (typeof t === 'object') return typeof t.toNumber === 'function' ? t.toNumber() : Number(t.low || 0);
  return Number(t) || 0;
};

// WhatsApp 里设了静音：muteEndTime 是静音到什么时候。历史同步里是秒，在线改的（app state 的 muteAction）是毫秒；
// -1（或别的负数）是一直静音，null / 0 是没静音。返回毫秒，一直静音返回 -1，没静音返回 0
export function muteUntil(v) {
  const n = toNumber(v);
  if (n < 0) return -1;
  if (!n) return 0;
  return n > 1e12 ? n : n * 1000;
}
export const isMutedChat = (c, now = Date.now()) => !!c && (c.mute === -1 || (c.mute > 0 && c.mute > now));

const LABELS = {
  imageMessage: '[图片]',
  videoMessage: '[视频]',
  ptvMessage: '[视频]',
  audioMessage: '[语音]',
  documentMessage: '[文件]',
  documentWithCaptionMessage: '[文件]',
  stickerMessage: '[贴纸]',
  contactMessage: '[名片]',
  contactsArrayMessage: '[名片]',
  locationMessage: '[位置]',
  liveLocationMessage: '[实时位置]',
  pollCreationMessage: '[投票]',
  pollCreationMessageV2: '[投票]',
  pollCreationMessageV3: '[投票]',
  eventMessage: '[活动]',
};
// 不算一条消息的类型（回执、反应、撤回通知、密钥分发等）
const SKIP = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage', 'encReactionMessage']);

// 客户发来的语音：转文字时下载要用的信息和时长（秒）；不是语音、或信息不全返回 null
export function voiceOf(message) {
  const content = normalizeMessageContent(message);
  const a = content && getContentType(content) === 'audioMessage' ? content.audioMessage : null;
  if (!a || !a.mediaKey || !(a.directPath || a.url)) return null;
  const mk = Buffer.from(a.mediaKey).toString('base64');
  if (!mk) return null;
  return { mk, dp: String(a.directPath || '').slice(0, 500), url: String(a.url || '').slice(0, 1000), s: Math.max(0, Math.round(toNumber(a.seconds))) };
}

// 客户发来的图片：识图时下载要用的信息；不是图片、或信息不全返回 null
export function imageOf(message) {
  const content = normalizeMessageContent(message);
  const a = content && getContentType(content) === 'imageMessage' ? content.imageMessage : null;
  if (!a || !a.mediaKey || !(a.directPath || a.url)) return null;
  const mk = Buffer.from(a.mediaKey).toString('base64');
  if (!mk) return null;
  return { mk, dp: String(a.directPath || '').slice(0, 500), url: String(a.url || '').slice(0, 1000) };
}

// 消息 → 要显示的文字；不显示的返回 null
export function textOf(message) {
  const content = normalizeMessageContent(message);
  if (!content) return null;
  const type = getContentType(content);
  if (!type || SKIP.has(type)) return null;
  const m = content[type];
  if (type === 'conversation') return String(m || '');
  if (type === 'extendedTextMessage') return String(m?.text || '');
  const label = LABELS[type] || '[暂不支持的消息，请在手机上查看]';
  const extra = m?.caption || m?.fileName || m?.name || '';
  return extra ? `${label} ${extra}` : label;
}

export class ChatStore {
  constructor(dir, key, onError) {
    this.file = path.join(dir, 'chats.enc');
    this.key = key;
    this.chats = new Map(); // jid -> { jid, name, unread, ts, preview }
    this.msgs = new Map(); // jid -> [{ id, me, ts, text, from }]
    this.names = new Map(); // jid -> 联系人名称
    this.unreadKeys = new Map(); // jid -> 未读消息的 key（发已读回执用，不写盘）
    this.altPn = new Map(); // 隐私编号 @lid（规范化键）-> 真实号码 jid（remoteJidAlt / lidMapping，持久化且有界）
    this.sent = new Map(); // 消息 id -> 自己发出的消息原文（protobuf，base64），最近 MAX_SENT 条
    this.voices = new Map(); // `${jid}|${消息 id}` -> 客户语音的下载信息 { mk, dp, url, s, p(群成员) }，最近 MAX_VOICES 条
    this.images = new Map(); // `${jid}|${消息 id}` -> 客户图片的下载信息 { mk, dp, url, p(群成员) }，最近 MAX_IMAGES 条
    this.save = debounced(() => {
      try { writeSealed(this.file, this.key, this.toJSON()); } catch (e) { onError(e); }
    }, 10000);
    const data = readSealed(this.file, key);
    if (data) {
      for (const c of data.chats || []) this.chats.set(c.jid, c);
      for (const [jid, list] of data.msgs || []) this.msgs.set(jid, list);
      for (const [jid, name] of (data.names || []).slice(-MAX_NAMES)) this.names.set(jid, name);
      for (const [id, b64] of data.sent || []) this.sent.set(id, b64);
      for (const [k, v] of (data.voices || []).slice(-MAX_VOICES)) this.voices.set(k, v);
      for (const [k, v] of (Array.isArray(data.images) ? data.images : []).slice(-MAX_IMAGES)) this.images.set(k, v);
      for (const entry of (Array.isArray(data.altPn) ? data.altPn : []).slice(-MAX_ALT_PN)) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const k = lidKey(entry[0]);
        const pn = typeof entry[1] === 'string' && ALT_PN_RE.test(entry[1]) ? entry[1] : '';
        if (k && pn) { this.altPn.delete(k); this.altPn.set(k, pn); }
      }
    }
  }

  toJSON() {
    return {
      chats: [...this.chats.values()],
      msgs: [...this.msgs.entries()],
      names: [...this.names.entries()],
      sent: [...this.sent.entries()],
      voices: [...this.voices.entries()],
      images: [...this.images.entries()],
      altPn: [...this.altPn.entries()],
    };
  }

  setAltPn(jid, pn) {
    const k = lidKey(jid);
    if (!k || typeof pn !== 'string' || !ALT_PN_RE.test(pn)) return false;
    if (this.altPn.get(k) === pn) {
      this.altPn.delete(k);
      this.altPn.set(k, pn);
      return false;
    }
    this.altPn.delete(k);
    this.altPn.set(k, pn);
    while (this.altPn.size > MAX_ALT_PN) this.altPn.delete(this.altPn.keys().next().value);
    this.save.schedule();
    return true;
  }

  getAltPn(jid) {
    const k = lidKey(jid);
    if (!k) return '';
    const pn = this.altPn.get(k) || this.altPn.get(jid) || '';
    if (pn && this.altPn.has(k)) {
      this.altPn.delete(k);
      this.altPn.set(k, pn);
    }
    return pn;
  }

  chat(jid) {
    let c = this.chats.get(jid);
    if (!c) { c = { jid, name: '', unread: 0, ts: 0, preview: '' }; this.chats.set(jid, c); }
    return c;
  }

  nameOf(jid) {
    const c = this.chats.get(jid);
    return (c && c.name) || this.names.get(jid) || this.names.get(jidNormalizedUser(jid)) || '';
  }

  setName(jid, name) {
    if (!jid || !name) return;
    const value = String(name).slice(0, 80);
    if (this.names.get(jid) === value) return;
    this.names.delete(jid); // 重新放到最后，超出上限时先删最久没更新的
    this.names.set(jid, value);
    if (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value);
    this.save.schedule();
  }

  // 来自历史同步（unreadCount 是这个对话现在的未读条数）。在线时的 chats.update / chats.upsert 走 liveChat()
  updateChat(c) {
    if (ignoredJid(c.id)) return;
    const chat = this.chat(c.id);
    if (c.name || c.subject) chat.name = String(c.name || c.subject).slice(0, 80);
    if (typeof c.unreadCount === 'number') {
      // -1：在手机上标成了未读（不知道几条，至少算 1 条）
      if (c.unreadCount < 0) chat.unread = Math.max(chat.unread, 1);
      else chat.unread = c.unreadCount;
      if (!chat.unread) this.unreadKeys.delete(c.id);
    }
    const ts = toNumber(c.conversationTimestamp);
    if (ts > chat.ts) chat.ts = ts;
    if (c.muteEndTime !== undefined) {
      const mute = muteUntil(c.muteEndTime);
      if (mute) chat.mute = mute; else delete chat.mute;
    }
    this.save.schedule();
  }

  // 在线时的 chats.update / chats.upsert。这里的 unreadCount 是 Baileys 这一批新增的条数（每来一条 +1），
  // 不是对话现在的未读数；新消息的条数由 addMessage 一条条加，所以正数不用。
  // 0（在别的设备上读了）和 -1（在手机上标成未读）照常用
  liveChat(c) {
    if (typeof c.unreadCount === 'number' && c.unreadCount > 0) {
      c = { ...c };
      delete c.unreadCount;
    }
    this.updateChat(c);
  }

  // 加一条消息；返回 { jid, added, incoming } 或 null
  // countUnread：true 对方发来的算未读（在线收到的 notify）；
  //   'newer' 比缓存里最后一条还新才算（断线期间收到、重连后补发的 append。旧消息补发不算）；false 都不算（历史同步）
  addMessage(msg, { countUnread }) {
    const key = msg.key || {};
    const jid = key.remoteJid;
    if (ignoredJid(jid) || !key.id) return null;
    if (key.remoteJidAlt) this.setAltPn(jid, key.remoteJidAlt);
    const text = textOf(msg.message);
    if (text === null) return null;
    const list = this.msgs.get(jid) || [];
    if (list.some((m) => m.id === key.id)) return { jid, added: false };
    const latest = list.length ? list[list.length - 1].ts : 0;
    const group = isJidGroup(jid);
    const sender = key.participant || '';
    if (msg.pushName && !key.fromMe) this.setName(group ? sender : jid, msg.pushName);
    const item = {
      id: key.id,
      me: !!key.fromMe,
      ts: toNumber(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
      text: text.slice(0, 4000),
      from: group && !key.fromMe ? (msg.pushName || this.names.get(sender) || '') : '',
    };
    // 客户发来的语音：消息上只记时长（界面显示「语音 0:23」），下载信息另放，不跟着对话推给界面
    const voice = key.fromMe ? null : voiceOf(msg.message);
    if (voice) {
      item.voice = voice.s;
      this.voices.set(`${jid}|${key.id}`, { ...voice, ...(key.participant ? { p: String(key.participant) } : {}) });
      if (this.voices.size > MAX_VOICES) this.voices.delete(this.voices.keys().next().value);
    }
    // 客户发来的图片：消息上只标 img，下载信息另放（识图用）
    const image = key.fromMe ? null : imageOf(msg.message);
    if (image) {
      item.img = 1;
      this.images.set(`${jid}|${key.id}`, { ...image, ...(key.participant ? { p: String(key.participant) } : {}) });
      if (this.images.size > MAX_IMAGES) this.images.delete(this.images.keys().next().value);
    }
    list.push(item);
    list.sort((a, b) => a.ts - b.ts);
    if (list.length > MAX_PER_CHAT) list.splice(0, list.length - MAX_PER_CHAT);
    this.msgs.set(jid, list);
    const chat = this.chat(jid);
    if (item.ts >= chat.ts) { chat.ts = item.ts; chat.preview = (item.from ? `${item.from}：` : '') + item.text.slice(0, 120); }
    const incoming = !key.fromMe && (countUnread === 'newer' ? item.ts >= latest : !!countUnread);
    if (incoming) {
      chat.unread += 1;
      const keys = this.unreadKeys.get(jid) || [];
      keys.push({ remoteJid: jid, id: key.id, participant: key.participant || undefined });
      if (keys.length > MAX_UNREAD_KEYS) keys.splice(0, keys.length - MAX_UNREAD_KEYS);
      this.unreadKeys.set(jid, keys);
    }
    if (key.fromMe && (countUnread === true || (countUnread === 'newer' && item.ts >= latest))) {
      chat.unread = 0; this.unreadKeys.delete(jid);
    }
    this.save.schedule();
    return { jid, added: true, incoming };
  }

  // 记下自己发出的消息原文（对方解密失败、请求重发时，Baileys 通过 getMessage 取）
  rememberSent(id, message) {
    if (!id || !message) return;
    this.sent.set(id, Buffer.from(proto.Message.encode(message).finish()).toString('base64'));
    if (this.sent.size > MAX_SENT) this.sent.delete(this.sent.keys().next().value);
    this.save.schedule();
  }

  // 转文字用：这条语音的下载信息；没有返回 null
  voice(jid, id) { return this.voices.get(`${jid}|${id}`) || null; }

  // 识图用：这张图片的下载信息；没有返回 null
  image(jid, id) { return this.images.get(`${jid}|${id}`) || null; }

  setImagePath(jid, id, dp, url) {
    const v = this.images.get(`${jid}|${id}`);
    if (!v) return;
    v.dp = String(dp || v.dp).slice(0, 500);
    v.url = String(url || v.url).slice(0, 1000);
    this.save.schedule();
  }

  // 手机重新上传后（旧链接过期），换成新的下载地址
  setVoicePath(jid, id, dp, url) {
    const v = this.voices.get(`${jid}|${id}`);
    if (!v) return;
    v.dp = String(dp || v.dp).slice(0, 500);
    v.url = String(url || v.url).slice(0, 1000);
    this.save.schedule();
  }

  sentMessage(id) {
    const b64 = this.sent.get(id);
    return b64 ? proto.Message.decode(Buffer.from(b64, 'base64')) : undefined;
  }

  // 标记已读，返回要发已读回执的消息 key
  takeUnread(jid) {
    const chat = this.chats.get(jid);
    const keys = this.unreadKeys.get(jid) || [];
    this.unreadKeys.delete(jid);
    if (chat && chat.unread) { chat.unread = 0; this.save.schedule(); }
    return keys;
  }

  unreadChats() {
    let n = 0;
    for (const c of this.chats.values()) if (c.unread > 0) n += 1;
    return n;
  }

  summary(limit = 300) {
    return [...this.chats.values()]
      .filter((c) => c.ts || c.preview)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map((c) => ({ jid: c.jid, name: this.nameOf(c.jid) || shortJid(c.jid), unread: c.unread, ts: c.ts, preview: c.preview, group: isJidGroup(c.jid), is_group: isGroupJid(c.jid), muted: isMutedChat(c) }));
  }

  messages(jid, limit = 200) {
    return (this.msgs.get(jid) || []).slice(-limit);
  }

  remove(jid) {
    this.chats.delete(jid);
    this.msgs.delete(jid);
    this.unreadKeys.delete(jid);
    for (const k of [...this.voices.keys()]) if (k.startsWith(`${jid}|`)) this.voices.delete(k);
    for (const k of [...this.images.keys()]) if (k.startsWith(`${jid}|`)) this.images.delete(k);
    this.save.schedule();
  }
}

// 个人对话的手机号（+ 开头）；群和隐藏号码的对话（@lid）返回 null
export function phoneOf(jid) {
  if (!String(jid).endsWith('@s.whatsapp.net')) return null;
  const user = String(jid).split('@')[0].split(':')[0];
  return /^\d{5,20}$/.test(user) ? `+${user}` : null;
}

// 没有名字时显示号码部分（群显示“群聊”）
export function shortJid(jid) {
  if (isJidGroup(jid)) return '群聊';
  const user = String(jid).split('@')[0].split(':')[0];
  return jid.endsWith('@s.whatsapp.net') ? `+${user}` : user;
}
