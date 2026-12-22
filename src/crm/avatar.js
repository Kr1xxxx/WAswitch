// 客户头像：员工点开一个单聊，页面顶栏正显示着对方的头像，就把这张图存到来财这位客户的联系人那里（POST customers/avatar）。
// 点开对话是唯一的起因：不去问 WhatsApp 要谁的头像，不批量取，不点、不滚动、不改页面（地址由 wa-page.js 的 HEAD_PIC_CODE 只读带回）。
// 只处理单聊、正在看的号；切走前存下的那几份不算（main.js 的 crmReadWeb 管）。
//   - 防止配错人：同一个号码、同一张图（按地址里的路径认），隔 10 秒以上读到两次，中间这个号没读到别的号码或别的图，才算数；
//     一张图认准了是一个号码的，再在别的号码那里出现就不要；还没认准就在两个号码那里出现，两边都重新认，后一个要离开再点开
//   - 先问来财这个号码是不是这个成员的客户（和客户卡同一份缓存），不是就不下载
//   - 只从 https 的 *.whatsapp.net 下载（static.whatsapp.net 是默认图标，不要），走这个号自己的会话，不跟随跳转，一次一张，最多 1 MB
//   - 多久一次：存好了 7 天内不再传；不是客户、来财说先不存（held）1 小时内不再问；出错隔 1 小时，一次运行最多试 3 次；
//     429 按来财说的时间等；404 是来财还没有这个接口，这次运行不再传
//   - 图片只在内存里，用完清零，不写盘。写盘的只有「什么时候传过」，号码用本机随机钥匙算成 HMAC（钥匙用系统钥匙环加密，
//     拿到文件也没法拿号码一个个试出来）。号码、地址、名字都不进日志
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { canEncrypt } = require('../secure-storage');
const { writeJsonAtomic, readJsonRetry } = require('../atomic');
const { imageType, readCapped } = require('../web-voice');
const { PEER } = require('./customers');

const SAME_MS = 10 * 1000;
const STORED_MS = 7 * 24 * 3600 * 1000;
const NOT_MS = 3600 * 1000; // 刚建成客户的，过一会再点开就能存
const FAIL_MS = 3600 * 1000;
const TRIES = 3;
const RATE_MS = 60 * 1000; // 429 没说等多久时
const RECORD_MAX = 5000;
const OWNER_MAX = 5000; // 内存里最多记这么多张图是谁的
const QUEUE_MAX = 20;
const DOWNLOAD_MAX = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20 * 1000;
const CALL_TIMEOUT_MS = 60 * 1000;
const SAVE_MS = 1000;
const SHRINK = Object.freeze({ side: 192, quality: 80, smallSide: 128, smallQuality: 60, max: 60 * 1024 });

// 页面给的头像地址 -> { kind, url?, path? }。kind：none 没有照片 | https 能下载 | blob、data 不支持 | host 不是 WhatsApp 放头像的地方
function picOf(src) {
  if (!src) return { kind: 'none' };
  const local = /^(blob|data):/.exec(src);
  if (local) return { kind: local[1] };
  let u;
  try { u = new URL(src); } catch { return { kind: 'host' }; }
  const ok = u.protocol === 'https:' && !u.port && !u.username && !u.password
    && u.hostname.endsWith('.whatsapp.net') && u.hostname !== 'static.whatsapp.net' && u.pathname.length > 1;
  return ok ? { kind: 'https', url: u.href, path: u.pathname } : { kind: 'host' };
}

// 防止把图配错人（切对话时标题、消息已经换了，图可能还是上一个人的）
class Guard {
  constructor(now = Date.now) {
    this.now = now;
    this.last = new Map(); // 号 -> { peer, path, at }：连着读到的同一个号码、同一张图，从什么时候开始
    this.owner = new Map(); // 图的路径 -> { peer 认给了哪个号码, sure 隔 10 秒读到过两次 }
  }

  miss(accId) { this.last.delete(accId); }

  // 这次读到的能不能用
  see(accId, peer, pic) {
    const now = this.now();
    const was = this.last.get(accId);
    const again = !!was && was.peer === peer && was.path === pic;
    if (again && was.bad) return false;
    const own = this.owner.get(pic);
    if (own && own.peer !== peer) {
      // 只读到过一次的归属可能就是换对话那一下看错的：两边都不算，重新认；认准了的不改
      if (!own.sure) {
        this.owner.delete(pic);
        for (const [id, l] of this.last) if (l.path === pic) this.last.delete(id);
      }
      // 这一次打开里这张图不再要（可能一直是上一个人的旧图）：换成别的图，或离开再点开，才重新数
      this.last.set(accId, { peer, path: pic, at: now, bad: true });
      return false;
    }
    const same = again && now >= was.at;
    if (!same) this.last.set(accId, { peer, path: pic, at: now });
    const ok = same && now - was.at >= SAME_MS;
    this.owner.delete(pic);
    this.owner.set(pic, { peer, sure: ok || !!(own && own.sure) });
    if (this.owner.size > OWNER_MAX) this.owner.delete(this.owner.keys().next().value);
    return ok;
  }
}

// 哪个号码什么时候传过：{ v: 1, key: 加密后的随机钥匙, seen: { HMAC: [时间, 1 存好了 | 0 不是客户或先不存] } }
// 文件坏了、钥匙解不开：从空的开始（最多是再传一次）。被占着读不出来、系统不能加密：这次运行只记在内存里，不动文件
class Records {
  constructor({ file, safeStorage, now = Date.now }) {
    this.file = file;
    this.safe = safeStorage;
    this.now = now;
    this.key = null;
    this.keyEnc = '';
    this.seen = new Map();
    this.memoryOnly = false;
    this.dirty = false;
    this.timer = null;
  }

  load() {
    if (this.key) return;
    const fresh = crypto.randomBytes(32);
    if (!canEncrypt(this.safe)) { this.memoryOnly = true; this.key = fresh; return; }
    const got = readJsonRetry(this.file);
    if (got.unread) { this.memoryOnly = true; this.key = fresh; return; }
    try {
      const v = got.value;
      const key = Buffer.from(this.safe.decryptString(Buffer.from(v.key, 'base64')), 'hex');
      if (v.v !== 1 || key.length !== 32) throw new Error('bad');
      for (const [h, r] of Object.entries(v.seen)) {
        if (/^[0-9a-f]{64}$/.test(h) && Array.isArray(r) && Number.isFinite(r[0])) this.seen.set(h, [r[0], r[1] === 1 ? 1 : 0]);
      }
      this.key = key;
      this.keyEnc = v.key;
    } catch {
      if (!got.missing) console.warn('客户头像的记录坏了，从空的开始');
      this.seen.clear();
      this.key = fresh;
      try { this.keyEnc = this.safe.encryptString(fresh.toString('hex')).toString('base64'); } catch { this.memoryOnly = true; }
    }
  }

  hash(peer) { this.load(); return crypto.createHmac('sha256', this.key).update(String(peer)).digest('hex'); }

  // 该不该再传。时间比现在还晚（电脑时钟调回来了）：当没记过
  due(peer) {
    const r = this.seen.get(this.hash(peer));
    if (!r) return true;
    const age = this.now() - r[0];
    return age < 0 || age >= (r[1] ? STORED_MS : NOT_MS);
  }

  put(peer, stored) {
    const h = this.hash(peer);
    this.seen.delete(h);
    this.seen.set(h, [this.now(), stored ? 1 : 0]);
    while (this.seen.size > RECORD_MAX) this.seen.delete(this.seen.keys().next().value);
    this.save();
  }

  // 换了人登录：上一个人的「不是客户」对这个人不算数
  dropNot() {
    this.load();
    for (const [h, r] of this.seen) if (!r[1]) this.seen.delete(h);
    this.save();
  }

  save() {
    this.dirty = true;
    if (this.timer || this.memoryOnly) return;
    this.timer = setTimeout(() => this.flush(), SAVE_MS);
    this.timer.unref?.();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty || this.memoryOnly) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, { v: 1, key: this.keyEnc, seen: Object.fromEntries(this.seen) }, undefined, { mode: 0o600 });
      this.dirty = false;
    } catch (e) { console.warn(`客户头像的记录保存失败：${(e && e.code) || 'error'}`); }
  }
}

// deps: { file, safeStorage, on(accId) → 这个号现在能不能传, isCustomer(peer) → 'yes' | 'no' | 'wait' | 'error'（customer-ipc.js 的 customerState）,
//   fetch(accId, url, init)：这个号自己会话的 fetch, shrink(bytes) → JPEG | null, call(body, signal) → { ok, status, json, retryAfter }, now?, log? }
class AvatarSync {
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now || Date.now;
    this.log = deps.log || ((s) => console.log(s));
    this.guard = new Guard(this.now);
    this.records = new Records({ file: deps.file, safeStorage: deps.safeStorage, now: this.now });
    this.q = [];
    this.jobs = new Map(); // 号码 -> 在排或在传的那一个
    this.fails = new Map(); // 号码 -> { n, until }
    this.off = false; // 来财还没有这个接口
    this.until = 0; // 429：到什么时候为止不传
    this.running = false;
    this.said = new Set();
  }

  // 日志：每个号每种情况一行，只写是哪种
  say(accId, what) {
    const k = `${accId}|${what}`;
    if (this.said.has(k)) return;
    this.said.add(k);
    this.log(`客户头像（账号 ${accId}）：${what}`);
  }

  // 正在看的号读到了打开着的对话。peer：单聊对方的号码，认不出是 ''；pic：wa-page.js 带回来的（null 是这次不能断定）。不抛错、不用等
  see(accId, peer, pic) {
    try {
      if (!PEER.test(String(peer || ''))) { this.guard.miss(accId); return; }
      if (typeof pic !== 'string') {
        // 同一个人、图还在加载：前面读到的还算；换了人就重来
        if (this.guard.last.get(accId)?.peer !== peer) this.guard.miss(accId);
        return;
      }
      const p = picOf(pic);
      this.say(accId, `页面给的是 ${p.kind}`);
      if (p.kind !== 'https') { this.guard.miss(accId); return; }
      if (!this.guard.see(accId, peer, p.path) || !this.due(peer)) return;
      const job = { accId, peer, url: p.url, ac: new AbortController() };
      this.jobs.set(peer, job);
      this.q.push(job);
      if (this.q.length > QUEUE_MAX) this.drop(this.q.shift());
      this.kick();
    } catch (e) { this.say(accId, `出错 ${(e && e.name) || 'error'}`); }
  }

  // 读不到、没在看这个号：两次之间断了，重新数
  miss(accId) { this.guard.miss(accId); }

  due(peer) {
    if (this.off || this.now() < this.until || this.jobs.has(peer)) return false;
    const f = this.fails.get(peer);
    if (f && (f.n >= TRIES || this.now() < f.until)) return false;
    return this.records.due(peer);
  }

  drop(job) {
    job.ac.abort();
    if (this.jobs.get(job.peer) === job) this.jobs.delete(job.peer);
  }

  // 删号（给 accId）、退出登录、锁屏：在排的不传了，正在传的停下
  clear(accId) {
    for (const job of [...this.jobs.values()]) if (accId === undefined || job.accId === accId) this.drop(job);
    this.q = this.q.filter((job) => !job.ac.signal.aborted);
    if (accId === undefined) this.guard.last.clear();
    else this.guard.miss(accId);
  }

  personChanged() {
    this.clear();
    this.fails.clear();
    try { this.records.dropNot(); } catch { /* 记录读不出来：没有要清的 */ }
  }

  flush() { this.records.flush(); }

  async kick() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.q.length) {
        const job = this.q.shift();
        try { await this.one(job); } catch (e) { this.fail(job, `出错 ${(e && e.name) || 'error'}`); }
        this.drop(job);
      }
    } finally { this.running = false; }
  }

  live(job) { return !job.ac.signal.aborted && !!this.deps.on(job.accId); }

  // 停下来的（锁屏、退出登录）不算出错
  fail(job, what) {
    if (job.ac.signal.aborted) return;
    const n = (this.fails.get(job.peer)?.n || 0) + 1;
    this.fails.set(job.peer, { n, until: this.now() + FAIL_MS });
    this.say(job.accId, what);
  }

  async one(job) {
    if (this.off || this.now() < this.until || !this.live(job)) return;
    const who = await this.deps.isCustomer(job.peer);
    if (!this.live(job) || who === 'wait') return;
    if (who === 'no') { this.records.put(job.peer, false); return; }
    if (who !== 'yes') { this.fail(job, '没问到是不是客户'); return; }
    const got = await this.download(job);
    if (!got.data) { this.fail(job, `下载不了 ${got.why}`); return; }
    let jpg = null;
    try { jpg = this.deps.shrink(got.data); } finally { got.data.fill(0); }
    if (!jpg) { this.fail(job, '图片解不开'); return; }
    let res;
    try {
      if (!this.live(job)) return;
      res = await this.deps.call({ v: 1, peer: job.peer, image: `data:image/jpeg;base64,${jpg.toString('base64')}` },
        AbortSignal.any([job.ac.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]));
    } catch { this.fail(job, '连不上来财'); return; } finally { jpg.fill(0); }
    this.answer(job, res);
  }

  answer(job, res) {
    const status = (res && res.status) || 0;
    const j = (res && res.json) || {};
    // 停下来以前来财已经收下的，照样记上
    if (res && res.ok && j.ok === true && (j.status === 'stored' || j.status === 'held')) {
      this.fails.delete(job.peer);
      this.records.put(job.peer, j.status === 'stored');
      this.say(job.accId, j.status === 'stored' ? '来财存好了' : '来财先不存');
      return;
    }
    if (status === 404) {
      this.off = true;
      this.say(job.accId, '来财还没有这个接口，这次运行不再传');
      this.clear();
      return;
    }
    if (status === 429) {
      const ms = Number(j.retry_after_s) > 0 ? Number(j.retry_after_s) * 1000 : Number(res.retryAfter) > 0 ? Number(res.retryAfter) : RATE_MS;
      this.until = this.now() + ms;
      this.say(job.accId, '来财说太频繁，等一会再传');
      return;
    }
    this.fail(job, `来财没收 ${status}`);
  }

  // 返回 { data } 或 { why }
  async download(job) {
    let res;
    // 不带 Origin、不跟随跳转：和 web-voice.js 的 download 一样。no-store：不让这次下载留在浏览器缓存里
    const signal = AbortSignal.any([job.ac.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    try { res = await this.deps.fetch(job.accId, job.url, { signal, redirect: 'error', cache: 'no-store' }); } catch { return { why: 'network' }; }
    if (!res.ok) return { why: `http_${res.status}` };
    let data;
    try { data = await readCapped(res, DOWNLOAD_MAX); } catch { return { why: 'network' }; }
    if (!data) return { why: 'too_big' };
    if (!imageType(data)) { data.fill(0); return { why: 'not_image' }; }
    return { data };
  }
}

module.exports = { AvatarSync, Guard, Records, picOf, SHRINK, SAME_MS, STORED_MS, NOT_MS, FAIL_MS, TRIES, RECORD_MAX, QUEUE_MAX, DOWNLOAD_MAX };
