// 收到的消息的译文永久存在本机磁盘上（shen 2026-10-26：切回对话、重启软件都直接显示，不再调模型、不耗额度）。
// 每个号一个文件夹，每个对话一个文件：<dir>/<号>/<对话 hash>.json，里面是 { 原文 hash: { tr, text, edited, fixed, via, at } }。
// at 是这条记录最后一次写的时间（改译文、采用纠错也算）；via 是最后一次机器翻译的情况 { at: 翻的时间, ms: 用时, name: 服务商, model: 模型, fix: 是不是纠错 }，
// 点译文右下角的时间显示这个（shen 2026-10-30）。以前存的记录没有 via；手动改译文不动 via。
// 按原文的 hash 认（同一对话里同样的话只翻一次），消息编号变了也认得出。
// 原文也存（text，shen 2026-10-29「英文的可以也存吗」「都是自己的电脑」）：补回来的旧消息能展开原文、能纠错。
// 以前存的记录没有原文：网页号等那条消息又读到时补上，轻量号按本机聊天缓存在后台慢慢补（见 trfill.js）。号码不存。
// 另外记着翻译栏显示过哪些消息（_view，只有 hash 和时间），重新打开对话时更早的译文也补回来。
// 轻量号补原文时还记着当时缓存有几条（_fill），缓存没变就不再去要。
// 同一个对话 WhatsApp 可能给两个编号（手机号 @c.us 和隐私编号 @lid，2026 年 WhatsApp 在把私聊换成后者）：
// 每个号记一张别名表（_chats.json，只有 hash）：认出来是同一个对话后，读写都归到最早的那个（老记录都在它下面），
// 别名认出来之前存在别的编号下的也找得到。同一个文件里还记着见过的客户消息在哪个对话（最多 SEEN_MAX 条，先记的先删），
// 重启后换了编号也认得出。
// 不设条数上限、不自动清理；只在用到某个对话时读它的文件，内存里只留最近用过的几个对话。删号时不删（shen 2026-10-26）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic } = require('./atomic');

const KEEP_IN_MEMORY = 20; // 内存里最多留 20 个对话的译文
const TR_MAX = 4000; // 一条译文最多存多少字（再长截断）
const TEXT_MAX = 65536; // 原文不截断（截了 hash 就对不上，补回来时认不出）；比 WhatsApp 一条消息还长的不存
const FILL_KEY = '_fill'; // 轻量号上次补原文时这个对话缓存里有几条（见 trfill.js），条数没变就不再补
const VIEW_KEY = '_view'; // 译文文件里放“翻译栏显示过哪些消息”的那一项（别的键都是原文 hash）
const VIEW_MAX = 40; // 和 floatcore.js 的 KEEP_VIEW 一样：翻译栏最多 40 条
const HEX_KEY = /^[0-9a-f]{24}$/;
const CHAT_KEY = /^[0-9a-f]{16}$/; // floatcore.js hashOf 算出来的对话 hash（别的文件名不走别名）
const META = '_chats'; // 每个号的别名表和最近消息索引
const META_FILE = `${META}.json`;
const SEEN_MAX = 2000; // 见过的客户消息最多记 2000 条，先记的先删
const RETRY_MS = 5000; // 读不了的文件最多每 5 秒再读一次
const VIA_NAME_MAX = 40;
const VIA_MODEL_MAX = 100;
const textKey = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 24);
const safe = (s) => /^[A-Za-z0-9_-]{1,80}$/.test(String(s));

// 这条译文是什么时候、用多久、哪个模型翻的：只留 at、ms（非负整数）、name、model、fix，别的丢掉；at 不对就整个不要（null）
function cleanVia(v) {
  if (!v || typeof v !== 'object' || !Number.isSafeInteger(v.at) || v.at < 0) return null;
  return {
    at: v.at,
    ...(Number.isSafeInteger(v.ms) && v.ms >= 0 ? { ms: v.ms } : {}),
    ...(typeof v.name === 'string' && v.name ? { name: v.name.slice(0, VIA_NAME_MAX) } : {}),
    ...(typeof v.model === 'string' && v.model ? { model: v.model.slice(0, VIA_MODEL_MAX) } : {}),
    fix: v.fix === true,
  };
}

// 别名表（_chats.json）的 alias、seen 两张表各自合并，b 优先。返回要盖到合并结果上的键（两边不都是表就不返回）。
// 读不了期间或搬家时 link 可能留下多跳链或 A<->B / 多元指针环：按 b 优先消环并压平成一跳
function mergeMeta(a, b) {
  const out = {};
  const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (obj(a.alias) && obj(b.alias)) {
    const alias = {};
    const reaches = (from, target) => {
      let cur = from;
      const seen = new Set();
      while (typeof cur === 'string' && Object.hasOwn(alias, cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = alias[cur];
        if (cur === target) return true;
      }
      return false;
    };
    const add = (src) => {
      for (const [k, to] of Object.entries(src)) {
        if (Object.hasOwn(alias, k)) continue;
        if (typeof to !== 'string' || !to || to === k) continue;
        if (reaches(to, k)) continue;
        alias[k] = to;
      }
    };
    add(b.alias);
    add(a.alias);
    for (const k of Object.keys(alias)) {
      let to = alias[k];
      const seen = new Set([k]);
      while (typeof alias[to] === 'string' && !seen.has(alias[to])) {
        seen.add(to);
        to = alias[to];
      }
      if (to === k) delete alias[k];
      else alias[k] = to;
    }
    out.alias = alias;
  }
  if (obj(a.seen) && obj(b.seen)) out.seen = { ...b.seen, ...a.seen, ...b.seen }; // b 的在前，a 新记的排后面；同一条以 b 为准
  return out;
}

class TrStore {
  constructor(dir) {
    this.dir = dir;
    this.mem = new Map(); // `${acc}/${chat}` -> { data, dirty }
    this.timer = null;
  }

  file(acc, chat) { return path.join(this.dir, acc, `${chat}.json`); }

  load(acc, chat) {
    if (!safe(acc) || !safe(chat)) return null;
    const k = `${acc}/${chat}`;
    let e = this.mem.get(k);
    if (e) {
      this.mem.delete(k); this.mem.set(k, e); // 挪到最近用过
      if (e.unread && Date.now() - e.unread >= RETRY_MS) this.reread(acc, chat, e);
      return e;
    }
    const r = this.readDisk(acc, chat);
    e = { data: r.data || {}, dirty: false, ...(r.data ? {} : { unread: Date.now() }) };
    this.mem.set(k, e);
    this.trim(k);
    return e;
  }

  // 读一个对话的文件：{ data } 读到了（没有文件、空文件是 {}）；{ data: null } 一时读不了，先别覆盖它
  // 内容坏了（不是 JSON 对象）：先在旁边留一份 .broken-时间 的备份，备份成功才当空的
  readDisk(acc, chat, quiet = false) {
    const f = this.file(acc, chat);
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch (err) {
      if (err && err.code === 'ENOENT') return { data: {} };
      if (!quiet) console.warn(`译文文件读不了（${(err && err.code) || err}），先不覆盖：${acc}/${chat}.json`);
      return { data: null };
    }
    if (!raw.trim()) return { data: {} };
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === 'object' && !Array.isArray(v)) return { data: v };
    } catch { /* 下面备份 */ }
    const backup = `${f}.broken-${Date.now()}`;
    try { fs.copyFileSync(f, backup); } catch (err) {
      if (!quiet) console.warn(`译文文件坏了，备份失败（${err.code || err.message}），先不覆盖：${acc}/${chat}.json`);
      return { data: null };
    }
    console.warn(`译文文件坏了，已备份到 ${path.basename(backup)}`);
    return { data: {} };
  }

  // 上次读不了的再读一次：读到了就合上（同一个键以盘上的为准，这期间新存的只补盘上没有的）
  reread(acc, chat, e) {
    const r = this.readDisk(acc, chat, true); // 第一次已经记过日志，重试失败不再刷屏
    if (!r.data) { e.unread = Date.now(); return false; }
    const merged = { ...e.data, ...r.data };
    // 这期间用户手改的译文不能被盘上的自动译文盖掉：同一个键两边都有，内存里手改过、盘上没有的，留内存的
    for (const [k, m] of Object.entries(e.data)) {
      if (HEX_KEY.test(k) && m && m.edited && Object.hasOwn(r.data, k) && !(r.data[k] && r.data[k].edited)) merged[k] = m;
    }
    if (chat === META) Object.assign(merged, mergeMeta(e.data, r.data)); // 别名表里两张表各自合：盘上的别名不变，这期间新记的“见过”补进去
    e.data = merged;
    delete e.unread;
    return true;
  }

  // 内存里超过的对话：先写盘再放掉；写不进去的（盘满、杀毒锁文件、盘拔了；或读不了的文件还不让写）留在内存里，下次 flush 再写，不能丢。
  // keep 是 load() 刚读进来、马上要返回的那个，不能放掉：放掉了，往它里面写的东西永远不会写盘。
  // 遍历一遍就停：写不进去的跳过，遍历完还超就先超着（盘坏的时候内存里多留几个对话没关系）
  trim(keep) {
    for (const [k, e] of this.mem) {
      if (this.mem.size <= KEEP_IN_MEMORY) return;
      if (k === keep) continue;
      if (e.dirty) this.write(k, e);
      if (!e.dirty) this.mem.delete(k);
    }
  }

  get(acc, chat, text) { return this.getKey(acc, chat, textKey(text)); }

  // 按原文的 hash 取（翻译栏补回来的旧消息手里只有 hash，原文从记录里拿）
  getKey(acc, chat, key) {
    if (!HEX_KEY.test(String(key))) return null;
    for (const c of this.group(acc, chat)) {
      const e = this.load(acc, c);
      const r = e && Object.hasOwn(e.data, key) ? e.data[key] : null;
      if (r && typeof r.tr === 'string' && r.tr) return r;
    }
    return null;
  }

  // ---- 同一个对话的几个编号 ----
  meta(acc) {
    const e = this.load(acc, META);
    if (!e) return null;
    const d = e.data;
    if (!d.alias || typeof d.alias !== 'object' || Array.isArray(d.alias)) d.alias = {};
    if (!d.seen || typeof d.seen !== 'object' || Array.isArray(d.seen)) d.seen = {};
    return e;
  }

  // 这个对话归到哪个 hash 下（没有别名就是它自己）
  canon(acc, chat) {
    if (!CHAT_KEY.test(String(chat))) return chat;
    const e = this.meta(acc);
    const to = e && e.data.alias[chat];
    return typeof to === 'string' && CHAT_KEY.test(to) && to !== chat ? to : chat;
  }

  // 同一个对话的所有 hash：正式的排第一
  group(acc, chat) {
    const c = this.canon(acc, chat);
    if (!CHAT_KEY.test(String(c))) return [c];
    const e = this.meta(acc);
    const out = [c];
    for (const [k, to] of Object.entries(e ? e.data.alias : {})) if (to === c && k !== c) out.push(k);
    return out;
  }

  // 认出 other 和 keep 是同一个对话：other 那一组都归到 keep 的正式 hash 下。以前不知道是一个对话时返回 true
  // keep 那边还没有译文文件、other 那边有：用 other 的（老记录、草稿、记住的客户语言都在它下面）
  link(acc, keep, other) {
    if (!CHAT_KEY.test(String(keep)) || !CHAT_KEY.test(String(other))) return false;
    let a = this.canon(acc, keep);
    let b = this.canon(acc, other);
    if (a === b) return false;
    if (!this.hasFile(acc, a) && this.hasFile(acc, b)) [a, b] = [b, a];
    const e = this.meta(acc);
    if (!e) return false;
    for (const [k, to] of Object.entries(e.data.alias)) if (to === b && k !== a) e.data.alias[k] = a;
    if (e.data.alias[a] === b) delete e.data.alias[a];
    e.data.alias[b] = a;
    this.touch(e);
    return true;
  }

  // 诊断用：这个对话的译文文件里有几条记录、读不读得了（日志里记，不含内容）
  info(acc, chat) {
    let records = 0;
    let unread = false;
    for (const c of this.group(acc, chat)) {
      const e = this.load(acc, c);
      if (!e) continue;
      records += Object.keys(e.data).filter((k) => HEX_KEY.test(k)).length;
      if (e.unread) unread = true;
    }
    return { records, unread };
  }

  hasFile(acc, chat) {
    const e = this.mem.get(`${acc}/${chat}`);
    return (e ? Object.keys(e.data).length > 0 : false) || fs.existsSync(this.file(acc, chat));
  }

  // 一条客户消息（按 floatcore.js 的消息 hash）以前在哪个对话里见过
  seenChat(acc, h) {
    const e = this.meta(acc);
    const c = e && Object.hasOwn(e.data.seen, h) ? e.data.seen[h] : null;
    return typeof c === 'string' && CHAT_KEY.test(c) ? c : null;
  }

  markSeen(acc, h, chat) {
    if (!/^[0-9a-f]{16}$/.test(String(h)) || !CHAT_KEY.test(String(chat))) return;
    const e = this.meta(acc);
    if (!e || e.data.seen[h] === chat) return;
    delete e.data.seen[h]; // 新记的放到最后；满了先删最早记下的（记过的不再挪，免得每次读页面都写盘）
    e.data.seen[h] = chat;
    const keys = Object.keys(e.data.seen);
    for (const k of keys.slice(0, Math.max(0, keys.length - SEEN_MAX))) delete e.data.seen[k];
    this.touch(e);
  }

  // 按旧键存的记录按新键再存一份（语音以前按整条 data-id 存，见 floatcore.js）。复制了返回 true
  copyKey(acc, chat, from, to) {
    if (!HEX_KEY.test(String(from)) || !HEX_KEY.test(String(to))) return false;
    const dst = this.load(acc, this.canon(acc, chat));
    if (!dst || Object.hasOwn(dst.data, to)) return false;
    for (const c of this.group(acc, chat)) {
      const e = this.load(acc, c);
      const r = e && Object.hasOwn(e.data, from) ? e.data[from] : null;
      if (r && typeof r === 'object') { dst.data[to] = { ...r }; this.touch(dst); return true; }
    }
    return false;
  }

  put(acc, chat, text, rec) { this.putKey(acc, chat, textKey(text), rec); }

  putKey(acc, chat, key, rec) {
    const e = this.load(acc, this.canon(acc, chat));
    if (!e || !HEX_KEY.test(String(key)) || !rec || typeof rec.tr !== 'string' || !rec.tr.trim()) return;
    const old = Object.hasOwn(e.data, key) ? e.data[key] : null;
    const text = typeof rec.text === 'string' && rec.text.trim() && rec.text.length <= TEXT_MAX ? rec.text : (old && typeof old.text === 'string' ? old.text : '');
    // via 没传（手动改译文时，这条是以前存的、没有 via）：保留记录里原来的
    const via = cleanVia(rec.via) || cleanVia(old && old.via);
    e.data[key] = { tr: rec.tr.slice(0, TR_MAX), ...(text ? { text } : {}), edited: !!rec.edited, fixed: !!rec.fixed, ...(via ? { via } : {}), at: Date.now() };
    this.touch(e);
  }

  // 以前存的记录没有原文：读到那条消息时补上（原文的 hash 对得上才补，不改译文和时间）。补上了返回 true
  fillText(acc, chat, key, text) {
    const t = String(text || '');
    if (!t.trim() || t.length > TEXT_MAX || textKey(t) !== key) return false;
    let e = null;
    let r = null;
    for (const c of this.group(acc, chat)) {
      e = this.load(acc, c);
      r = e && Object.hasOwn(e.data, key) ? e.data[key] : null;
      if (r) break;
    }
    if (!r || typeof r.tr !== 'string' || !r.tr || (typeof r.text === 'string' && r.text)) return false;
    r.text = t;
    this.touch(e);
    return true;
  }

  // 语音转出来的文字：还没翻成功也先存（heard），翻译失败、重启后不再花钱重转；没听出话的存空文字。
  // 已经有译文的记录不动；之后翻好了 putKey 整条换掉
  putHeard(acc, chat, key, text) {
    const e = this.load(acc, this.canon(acc, chat));
    if (!e || !HEX_KEY.test(String(key))) return;
    if (this.getKey(acc, chat, key)) return;
    e.data[key] = { tr: '', text: String(text || '').slice(0, TEXT_MAX), heard: true, at: Date.now() };
    this.touch(e);
  }

  // 存着的语音转写（没有返回 null；没听出话是 ''）
  getHeard(acc, chat, key) {
    if (!HEX_KEY.test(String(key))) return null;
    for (const c of this.group(acc, chat)) {
      const e = this.load(acc, c);
      const r = e && Object.hasOwn(e.data, key) ? e.data[key] : null;
      if (r && r.heard === true && typeof r.text === 'string') return r.text;
    }
    return null;
  }

  // 轻量号上次补原文时这个对话缓存里有几条（没补过是 -1）
  fillMark(acc, chat) {
    const e = this.load(acc, this.canon(acc, chat));
    const v = e && e.data[FILL_KEY];
    return v && Number.isInteger(v.n) ? v.n : -1;
  }

  setFillMark(acc, chat, n) {
    const e = this.load(acc, this.canon(acc, chat));
    if (!e || !Number.isInteger(n) || this.fillMark(acc, chat) === n) return;
    e.data[FILL_KEY] = { at: Date.now(), n };
    this.touch(e);
  }

  // 这个对话里有译文、没有原文的记录（原文 hash 的集合）。没有文件的对话不读盘、不建文件
  missingText(acc, chat) {
    const out = new Set();
    if (!safe(acc) || !safe(chat)) return out;
    for (const c of this.group(acc, chat)) {
      if (!this.mem.has(`${acc}/${c}`) && !fs.existsSync(this.file(acc, c))) continue;
      const e = this.load(acc, c);
      for (const [k, r] of Object.entries(e ? e.data : {})) {
        if (HEX_KEY.test(k) && r && typeof r.tr === 'string' && r.tr && !(typeof r.text === 'string' && r.text)) out.add(k);
      }
    }
    return out;
  }

  // 翻译栏上这个对话显示过哪些消息（按顺序，最多 VIEW_MAX 条）：重新打开对话、重启软件时，
  // 读页面只读得到最后 20 条，更早的译文按这张单子补回来（shen 2026-10-28：「后续打开页面，翻译的文本都一直在这」）。
  // 每条只有 { h: 消息编号的 hash, k: 原文的 hash, t: 几点几分 }，原文在 k 对应的记录里，不存号码
  getView(acc, chat) {
    // 正式的那个没有就用别名下的（认出别名之前记在别的编号下）
    let v = null;
    for (const c of this.group(acc, chat)) {
      const e = this.load(acc, c);
      v = e && e.data[VIEW_KEY];
      if (v && Array.isArray(v.list) && v.list.length) break;
    }
    if (!v || !Array.isArray(v.list)) return [];
    return v.list.filter((x) => x && typeof x.h === 'string' && HEX_KEY.test(String(x.k)))
      .map((x) => ({ h: x.h.slice(0, 64), k: x.k, t: typeof x.t === 'string' ? x.t.slice(0, 5) : '', ...(Number.isFinite(x.v) ? { v: x.v } : {}) }));
  }

  putView(acc, chat, list) {
    const e = this.load(acc, this.canon(acc, chat));
    if (!e || !Array.isArray(list)) return;
    // v：语音的时长（秒），只有语音有
    const next = list.slice(-VIEW_MAX).map(({ h, k, t, v }) => ({ h, k, t: t || '', ...(Number.isFinite(v) ? { v } : {}) }));
    const prev = e.data[VIEW_KEY];
    if (!prev && !next.length) return; // 打开过、没有收到消息的对话：不为它建文件
    if (prev && JSON.stringify(prev.list) === JSON.stringify(next)) return;
    e.data[VIEW_KEY] = { at: Date.now(), list: next };
    this.touch(e);
  }

  touch(e) {
    e.dirty = true;
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 1000);
  }

  // 一个文件最多留 max 条：超了就删最早存的（发出的译文用，见 outcache.js）
  cap(acc, chat, max) {
    const e = this.load(acc, chat);
    if (!e) return;
    const keys = Object.keys(e.data);
    if (keys.length <= max) return;
    keys.sort((a, b) => (e.data[a].at || 0) - (e.data[b].at || 0));
    for (const k of keys.slice(0, keys.length - max)) delete e.data[k];
    e.dirty = true;
  }

  write(k, e) {
    const [acc, chat] = k.split('/');
    if (e.unread && !this.reread(acc, chat, e)) return; // 还是读不了：不覆盖，留着下次再试
    try {
      fs.mkdirSync(path.join(this.dir, acc), { recursive: true });
      writeJsonAtomic(this.file(acc, chat), e.data);
      e.dirty = false;
    } catch (err) { console.warn(`译文保存失败：${err.message}`); }
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const [k, e] of this.mem) if (e.dirty) this.write(k, e);
    return [...this.mem.values()].every((e) => !e.dirty);
  }

  // 换存放位置（启动后查完盘才知道放哪）：先把没写盘的写到旧位置，再清掉内存，之后读写都在新位置
  setDir(dir) {
    if (!this.flush()) return false;
    this.mem.clear();
    this.dir = dir;
    return true;
  }

  // 删号：磁盘上的译文保留，只把内存里的写盘后放掉；写不进去的留着等下次 flush（迟早写进去）
  forgetAccount(acc) {
    for (const [k, e] of [...this.mem]) {
      if (!k.startsWith(`${acc}/`)) continue;
      if (e.dirty) this.write(k, e);
      if (!e.dirty) this.mem.delete(k);
    }
  }
}

// 存在哪（shen 2026-10-26）：Windows 上不放 C 盘，放 D:\WAswitch\translations；不放桌面。Mac 不变。
// 同步判断，不调 PowerShell：D:\WAswitch 已经存在（安装包确认 D 盘是本机硬盘后建的）、归属当前 Windows 用户（owner.json / dataStart）且能写文件才放 D 盘，否则放 C（userData 里）。
// 软件自己不建 D:\WAswitch：只有 U 盘的笔记本，U 盘会被分成 D 盘，客户聊天的译文不能写到会被带走的盘上。opts 只给自检用。
const datadir = require('./datadir');
function pickDir(fallback, { platform = process.platform, root = 'D:\\WAswitch', home = '', dataStart = null } = {}) {
  if (platform !== 'win32') return fallback;
  const effRoot = root === 'D:\\WAswitch' && dataStart && typeof dataStart.root === 'string' && dataStart.root ? dataStart.root : root;
  if (!datadir.ownsRoot({ root: effRoot, home, dataStart })) return fallback;
  const preferred = path.join(effRoot, 'translations');
  try {
    if (!fs.statSync(effRoot).isDirectory()) return fallback;
    fs.mkdirSync(preferred, { recursive: true });
    const probeFile = path.join(preferred, `.probe-${process.pid}`);
    fs.writeFileSync(probeFile, '');
    fs.rmSync(probeFile, { force: true });
    return preferred;
  } catch { return fallback; }
}

// 关于页用：文件夹里存了多少（每个号一个文件夹，每个对话一个 .json）
async function dirInfo(dir) {
  const fsp = fs.promises;
  let bytes = 0;
  let files = 0;
  let accs = [];
  try { accs = (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()); } catch { return { bytes, files }; }
  for (const a of accs) {
    let names = [];
    try { names = await fsp.readdir(path.join(dir, a.name)); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      try { bytes += (await fsp.stat(path.join(dir, a.name, f))).size; files++; } catch { /* 刚好被删 */ }
    }
  }
  return { bytes, files };
}

// 旧位置的译文搬到新位置（一次性；之后旧文件夹没了就什么都不做）。跨盘不能 rename，所以复制再删。
// 同名文件按记录合并：保留两边独有的译文，冲突用时间较新的。成功写入才删除对应源文件。
function migrate(from, to) {
  if (!from || !to || path.resolve(from) === path.resolve(to)) return 0;
  let accs;
  try { accs = fs.readdirSync(from, { withFileTypes: true }).filter((d) => d.isDirectory() && safe(d.name)); } catch { return 0; }
  let n = 0;
  const read = (file) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('译文文件格式不对');
    return data;
  };
  for (const a of accs) {
    let names;
    try {
      fs.mkdirSync(path.join(to, a.name), { recursive: true });
      names = fs.readdirSync(path.join(from, a.name));
    } catch (err) { console.warn(`译文搬家失败（${a.name}）：${err.message}`); continue; }
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      try {
        const src = path.join(from, a.name, f);
        const dst = path.join(to, a.name, f);
        const source = read(src);
        const merged = fs.existsSync(dst) ? read(dst) : {};
        for (const [key, rec] of Object.entries(source)) {
          if (!Object.hasOwn(merged, key) || (rec?.at || 0) > (merged[key]?.at || 0)) {
            Object.defineProperty(merged, key, { value: rec, enumerable: true, writable: true, configurable: true });
          }
        }
        if (f === META_FILE) Object.assign(merged, mergeMeta(source, merged)); // 别名表和“见过”没有 at，按表合，目标那份为准
        writeJsonAtomic(dst, merged);
        fs.unlinkSync(src);
        n++;
      } catch (err) { console.warn(`译文搬家跳过 ${a.name}/${f}：${err.message}`); } // 只跳过这一个，留在旧位置，接着搬别的
    }
    try { fs.rmdirSync(path.join(from, a.name)); } catch { /* 保留未处理的文件 */ }
  }
  try { fs.rmdirSync(from); } catch { /* 保留未处理的文件 */ }
  return n;
}

module.exports = { TrStore, TR_MAX, VIEW_MAX, textKey, cleanVia, mergeMeta, pickDir, migrate, dirInfo };
