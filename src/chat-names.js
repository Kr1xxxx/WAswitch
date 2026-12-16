// 「搜索」结果里显示对话的名字、点了能打开对话用：对话 hash -> 名字（轻量号再加 jid）。
// 译文文件里不存名字和号码（trstore.js），所以另记一张小表：<userData>/chat-names.json
//   { v: 1, accounts: { 号: { 对话 hash: { n: 名字(最多 100 字), j?: jid(只有轻量号), at } } } }
// 打开对话时记（main.js 的 onChatSwitch，网页号、轻量号都会来）。每个号最多 2000 个，先删最久没打开过的。
// 能重新记出来的数据：没有文件、文件坏了就从空的开始；别的读不了（被占用）先不覆盖，下次写之前再读一次。
// 删号时这个号的名字一起删。名字、jid 都不进日志。
const fs = require('fs');
const { writeJsonAtomic } = require('./atomic');

const KEY = /^[0-9a-f]{16}$/;
const SAFE_ACC = /^[A-Za-z0-9_-]{1,80}$/;
const BAD = new Set(['__proto__', 'constructor', 'prototype']);
const NAME_MAX = 100;
const JID_MAX = 200;
const PER_ACC = 2000;
const DEBOUNCE_MS = 2000;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const okAcc = (id) => typeof id === 'string' && SAFE_ACC.test(id) && !BAD.has(id);
const cleanName = (t) => (typeof t === 'string' ? t.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : '');
const cleanJid = (j) => (typeof j === 'string' && j.length <= JID_MAX && /^[^\s@]+@[a-z.]+$/i.test(j) ? j : '');

function cleanEntry(e) {
  if (!isObj(e)) return null;
  const n = cleanName(e.n);
  if (!n) return null;
  const j = cleanJid(e.j);
  return { n, ...(j ? { j } : {}), at: Number.isFinite(e.at) ? e.at : 0 };
}

// 文件内容 -> Map(号 -> Map(hash -> 记录))；不认得的格式返回空的
function parse(data) {
  const out = new Map();
  if (!isObj(data) || data.v !== 1 || !isObj(data.accounts)) return out;
  for (const [id, chats] of Object.entries(data.accounts)) {
    if (!okAcc(id) || !isObj(chats)) continue;
    const m = new Map();
    for (const [k, e] of Object.entries(chats)) {
      if (!KEY.test(k)) continue;
      const c = cleanEntry(e);
      if (c) m.set(k, c);
    }
    trim(m);
    if (m.size) out.set(id, m);
  }
  return out;
}

function trim(m) {
  if (m.size <= PER_ACC) return;
  const keys = [...m.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, m.size - PER_ACC).map(([k]) => k);
  for (const k of keys) m.delete(k);
}

class ChatNames {
  // file：存哪；now、setTimer 给自检换
  constructor({ file, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, debounceMs = DEBOUNCE_MS } = {}) {
    this.file = file;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.debounceMs = debounceMs;
    this.timer = null;
    this.dirty = false;
    this.dropped = new Set(); // 这次删掉的号：再读盘合并时不能被读回来
    const r = this.read();
    this.byAcc = r.map || new Map();
    this.unread = !r.map; // 读不了（不是没有、也不是坏了）：写之前要再读一次
  }

  read() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') return { map: new Map() };
      return { map: null };
    }
    try { return { map: parse(JSON.parse(raw)) }; } catch { return { map: new Map() }; }
  }

  // 打开了一个对话：chatKey 是 16 位 hash，title 是名字；lite 为真时记 jid
  learn(accId, { chatKey, title, chat } = {}, { lite = false } = {}) {
    if (!okAcc(accId) || typeof chatKey !== 'string' || !KEY.test(chatKey)) return false;
    const n = cleanName(title);
    if (!n) return false;
    const j = lite ? cleanJid(chat) : '';
    let m = this.byAcc.get(accId);
    if (!m) { m = new Map(); this.byAcc.set(accId, m); }
    const old = m.get(chatKey);
    const at = this.now();
    // 名字没变、一天内记过：不写盘
    if (old && old.n === n && (old.j || '') === j && at - old.at < 24 * 3600 * 1000) return false;
    m.delete(chatKey);
    m.set(chatKey, { n, ...(j ? { j } : {}), at });
    this.dropped.delete(accId);
    trim(m);
    this.touch();
    return true;
  }

  // 这几个 hash（同一个对话的正式 hash 和别名）里最近记下的名字
  lookup(accId, keys) {
    const m = okAcc(accId) ? this.byAcc.get(accId) : null;
    if (!m || !Array.isArray(keys)) return null;
    let best = null;
    for (const k of keys) {
      const e = typeof k === 'string' && KEY.test(k) ? m.get(k) : null;
      if (e && (!best || e.at > best.at)) best = e;
    }
    return best ? { name: best.n, jid: best.j || '' } : null;
  }

  dropAccount(accId) {
    if (!okAcc(accId)) return;
    this.dropped.add(accId);
    if (this.byAcc.delete(accId)) this.touch();
    else if (this.unread) this.touch(); // 盘上可能还有这个号：读到时再删
  }

  // 只留这些号的（删号时 removeAccount 之外的情况：别处删的、文件里留下的）
  keepOnly(ids) {
    const keep = new Set(ids);
    let changed = false;
    for (const id of [...this.byAcc.keys()]) if (!keep.has(id)) { this.byAcc.delete(id); changed = true; }
    if (changed) this.touch();
  }

  size(accId) { return this.byAcc.get(accId)?.size || 0; }

  touch() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = this.setTimer(() => { this.timer = null; this.flush(); }, this.debounceMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  toJSON() {
    const accounts = {};
    for (const [id, m] of this.byAcc) if (m.size) accounts[id] = Object.fromEntries(m);
    return { v: 1, accounts };
  }

  // 马上写盘（退出前也调）。写成了或不用写返回 true
  flush() {
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
    if (!this.dirty) return true;
    if (this.unread) {
      const r = this.read();
      if (!r.map) return false; // 还是读不了：不覆盖，等下次
      for (const [id, m] of r.map) {
        if (this.dropped.has(id)) continue;
        const mine = this.byAcc.get(id) || new Map();
        for (const [k, e] of m) if (!mine.has(k) || mine.get(k).at < e.at) mine.set(k, e);
        trim(mine);
        this.byAcc.set(id, mine);
      }
      this.unread = false;
    }
    try {
      writeJsonAtomic(this.file, this.toJSON());
      this.dirty = false;
      return true;
    } catch { return false; } // 写不进去：还是 dirty，下次再写（不记日志，这张表的事不进日志）
  }
}

module.exports = { ChatNames, parse, NAME_MAX, PER_ACC, DEBOUNCE_MS };
