// 识图：客户在 WhatsApp 上发来的图片，交给来财看一次（POST /api/device/ai/image），得到一句中文说明；
// 付款截图另外有金额、币种、方式、时间、交易号。结果记在本机（ImageStore），之后：
//   1. 网页号显示在 WhatsApp 页面里图片下面（wa-page.js 的 paintImages），轻量号显示在聊天页图片下面（shell/lite.js）；
//   2. 「AI 回复」看的聊天里，这张图写成「[图片：说明]」或「[付款截图：…]」（imageLine）。
// 同一张图只看一次：本机按「号 + 消息编号」记结果；来财也按消息、按图片的 sha256 记，转发、重发的同一张图不再花钱。
// 只看客户发来的（不看自己发的），只看最近 31 天的；一次读对话最多排 10 张，从新到旧，一张一张来。
// 图片只在内存里：先缩到长边不超过 1024、JPEG 质量 80 再算 sha256；第一次只发 sha，来财说没见过（need_image）才把图片发过去。
// 不写盘、不进日志；说明文字也不进日志。
// 来财关了识图（off）：这次运行不再看；本月额度用完（budget）：到下个月再看；都不弹错误。
// 这张图本身没看成（ai_failed、回答不像样、下载链接过期）：同一张最多再试 2 次，隔 1 分钟、10 分钟；图片太大（too_large）不再试。
// 来财连不上、超时、太频繁、5xx：不怪图片，不记次数，整个队列停一会再接着看（来财说了等多久就等多久，最少 1 分钟、最多 10 分钟）。
// 从 WhatsApp 下载时断网也不记次数，只有这张晚点再试，不拦别的号。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic } = require('./atomic');
const { keyIdOf } = require('./crm/queue');

const MAX_AGE_MS = 31 * 24 * 3600 * 1000; // 只看最近 31 天的图片
const PER_READ = 10; // 一次读对话最多排几张
const QUEUE_MAX = 40; // 排队最多几张（多了丢最旧的）
const RETRY_MS = [60 * 1000, 10 * 60 * 1000]; // 出错后隔多久再试（最多再试 2 次）
const PAUSE_MIN_MS = 60 * 1000; // 来财连不上、太频繁：整个队列停多久
const PAUSE_MAX_MS = 10 * 60 * 1000;
const SIDE = 1024; // 缩图：长边最多多少像素
const QUALITY = 80;
const SMALL_SIDE = 768; // 缩完还太大：再缩一次
const SMALL_QUALITY = 60;
const JPEG_MAX = 500 * 1024; // 发给来财的 JPEG 最多这么大（base64 后约 667 KB，来财这个接口收约 700 KB）
// 解码前先看图片头里的宽高（imageSize）：解码要宽×高×4 字节内存，主进程里同步解，太大的图会卡住、撑爆内存。
// WhatsApp 发图最大约 4096 像素长边（高清图），一般 1600 左右；单边 8192、总共 2400 万像素足够（解出来最多约 96 MB），
// 再大的（一兆的 PNG 能写成 16000×16000、解出来 1 GB）不解
const DIM_MAX = 8192;
const PIXELS_MAX = 24 * 1000 * 1000;
const DESC_MAX = 80;
const FIELD_MAX = 60;
const CAPTION_MAX = 500;
const STORE_MAX = 3000; // 每个号最多记这么多张图的结果（最早的先删）
const KINDS = new Set(['payment', 'photo', 'unreadable']);
const PAY_FIELDS = ['amount', 'currency', 'method', 'time', 'txn'];

// 页面或轻量号上的消息编号 -> WhatsApp 自己的消息编号：直接用 crm/queue.js 的 keyIdOf（来财靠它对上同一条消息，两边不能不一样）
const imgKeyOf = keyIdOf;

const oneLine = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const monthOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}`; };

// 来财回的结果 -> { kind, desc, payment }；不像样的返回 null
function cleanResult(j) {
  if (!j || typeof j !== 'object') return null;
  const kind = KINDS.has(j.kind) ? j.kind : 'photo';
  const desc = oneLine(j.desc, DESC_MAX);
  let payment = null;
  if (kind === 'payment' && j.payment && typeof j.payment === 'object') {
    payment = {};
    for (const f of PAY_FIELDS) {
      const v = j.payment[f];
      payment[f] = typeof v === 'string' || typeof v === 'number' ? oneLine(v, FIELD_MAX) || null : null;
    }
    if (!PAY_FIELDS.some((f) => payment[f])) payment = null;
  }
  if (!desc && !payment && kind !== 'unreadable') return null;
  return { kind, desc: desc || (kind === 'unreadable' ? '看不清' : ''), payment };
}

// 金额加千位分隔：1250.00 -> 1,250.00；不是数字的原样
function amountText(v) {
  const s = String(v || '').trim();
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(s);
  if (!m) return s;
  return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (m[3] || '');
}

// 付款截图的几项连成一句：「PayPal 1,250.00 USD，2026-12-20 14:32，交易号 9XK4…」；一项都没有返回 ''
function paymentText(p) {
  if (!p) return '';
  const head = [p.method, p.amount ? amountText(p.amount) : '', p.currency].filter(Boolean).join(' ');
  return [head, p.time, p.txn ? `交易号 ${p.txn}` : ''].filter(Boolean).join('，');
}

// 「AI 回复」里这张图写成一行（不带「客户：」）：
// 还没看过 → 「[图片]」；看过 → 「[图片：说明]」；付款截图 →「[付款截图：PayPal 1,250.00 USD，…]」；后面接图片的说明文字（caption）
function imageLine(res, caption = '') {
  const cap = oneLine(caption, CAPTION_MAX);
  let head = '[图片]';
  if (res && res.kind === 'payment') head = `[付款截图：${paymentText(res.payment) || res.desc || '付款截图'}]`;
  else if (res && res.desc) head = `[图片：${res.desc}]`;
  return cap ? `${head} ${cap}` : head;
}

// 图片下面显示的那一块（网页号、轻量号共用）：{ kind, tag, desc, rows: [[名字, 值]] }。
// 看不清的不显示（不打扰）；付款截图显示有的几项
function imageBlock(res) {
  if (!res || res.kind === 'unreadable') return null;
  if (res.kind === 'payment') {
    const p = res.payment || {};
    const rows = [['金额', p.amount ? amountText(p.amount) : ''], ['币种', p.currency || ''], ['方式', p.method || ''], ['时间', p.time || ''], ['交易号', p.txn || '']]
      .filter(([, v]) => v);
    return { kind: 'payment', tag: '付款截图', desc: res.desc || '', rows };
  }
  return { kind: 'photo', tag: '图', desc: res.desc || '', rows: [] };
}

// 号、消息编号当键的表都不带原型：消息编号是别人能定的（「__proto__」也是合法编号），普通对象写这个键会改原型、存不下
const bare = (o) => Object.assign(Object.create(null), o && typeof o === 'object' ? o : {});
const emptyData = () => ({ v: 1, accs: Object.create(null) });
function bareData(v) {
  const accs = Object.create(null);
  for (const [a, m] of Object.entries(v.accs)) if (m && typeof m === 'object') accs[a] = bare(m);
  return { ...v, accs };
}

// 识图结果存在本机：一个文件，{ v: 1, accs: { 号: { 消息编号: { kind, desc, pay?, at } } } }。不存图片。
// 读不了（不是「没有文件」）：先不写，免得盖掉；内容坏了先留一份 .broken-时间 的备份再从空的开始
class ImageStore {
  constructor(file, { now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.data = null;
    this.unreadable = false;
    this.dropped = new Set(); // 文件读不了期间删掉的号：读回来时也去掉
    this.timer = null;
  }

  load() {
    if (this.data && !this.unreadable) return this.data;
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e && e.code === 'ENOENT') { this.data = emptyData(); this.unreadable = false; return this.data; }
      if (!this.data) console.warn(`识图记录读不了（${(e && e.code) || 'error'}），先不覆盖`);
      this.data = this.data || emptyData();
      this.unreadable = true;
      return this.data;
    }
    let v = null;
    try { v = raw.trim() ? JSON.parse(raw) : emptyData(); } catch { v = null; }
    if (!v || typeof v !== 'object' || !v.accs || typeof v.accs !== 'object') {
      try { fs.copyFileSync(this.file, `${this.file}.broken-${this.now()}`); } catch {
        this.data = this.data || emptyData();
        this.unreadable = true;
        return this.data;
      }
      console.warn('识图记录坏了，已留备份，从空的开始');
      v = emptyData();
    }
    v = bareData(v);
    // 读不了期间新记的并进来
    if (this.data && this.unreadable) for (const [a, m] of Object.entries(this.data.accs)) v.accs[a] = Object.assign(v.accs[a] || Object.create(null), m);
    for (const a of this.dropped) delete v.accs[a];
    this.dropped.clear();
    this.data = v;
    this.unreadable = false;
    return v;
  }

  get(accId, k) {
    const m = this.load().accs[String(accId)];
    const r = m && typeof k === 'string' && Object.hasOwn(m, k) ? m[k] : null;
    if (!r || typeof r !== 'object') return null;
    return cleanResult({ kind: r.kind, desc: r.desc, payment: r.pay });
  }

  put(accId, k, res) {
    const r = cleanResult(res);
    if (!r || typeof k !== 'string' || !k) return;
    const accs = this.load().accs;
    const m = accs[String(accId)] || (accs[String(accId)] = Object.create(null));
    delete m[k];
    m[k] = { kind: r.kind, desc: r.desc, ...(r.payment ? { pay: r.payment } : {}), at: this.now() };
    const keys = Object.keys(m);
    for (const old of keys.slice(0, Math.max(0, keys.length - STORE_MAX))) delete m[old];
    this.saveSoon();
  }

  // 删掉的号：结果一起删
  forgetAccount(accId) {
    const { accs } = this.load();
    if (this.unreadable) this.dropped.add(String(accId));
    else if (!accs[String(accId)]) return;
    delete accs[String(accId)];
    this.saveSoon();
  }

  saveSoon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 1000);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.data) return true;
    if (this.unreadable) { this.load(); if (this.unreadable) return false; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, this.data);
      return true;
    } catch (e) {
      console.warn(`识图记录保存失败：${e.message}`);
      return false;
    }
  }
}

// 从文件头读宽高（不解码）：JPEG 的 SOFn、PNG 的 IHDR、WEBP 的 VP8 / VP8L / VP8X。认不出、读不全返回 null
function imageSize(b) {
  if (!Buffer.isBuffer(b) || b.length < 16) return null;
  const ok = (type, width, height) => (width > 0 && height > 0 ? { type, width, height } : null);
  // PNG：签名 8 字节，紧跟 IHDR（长度 13），宽、高各 4 字节大端
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (b.length < 24 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
    return ok('png', b.readUInt32BE(16), b.readUInt32BE(20));
  }
  // JPEG：一段段往后跳，找到第一个 SOFn（C0–CF，除了 C4 DHT、C8、CC DAC）；先碰到 SOS（DA）或文件尾就不认
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 4 <= b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; } // 填充
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // 没有长度的标记
      if (m === 0xd9 || m === 0xda) return null;
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        if (len < 7 || i + 9 > b.length) return null;
        return ok('jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
      }
      i += 2 + len;
    }
    return null;
  }
  // WEBP：RIFF….WEBP，后面第一块
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' && b.length >= 30) {
    const chunk = b.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') {
      // 有损：3 字节帧头，起始码 9D 01 2A，宽、高各 14 位
      if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return ok('webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === 'VP8L') {
      // 无损：签名 2F，宽减 1、高减 1 各 14 位
      if (b[20] !== 0x2f) return null;
      const bits = b.readUInt32LE(21);
      return ok('webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8X') {
      // 扩展（动图、透明）：画布宽减 1、高减 1 各 24 位
      return ok('webp', b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    }
    return null;
  }
  return null;
}

// 能不能解：认得出格式，单边不超过 8192，总像素不超过 2400 万
function sizeOk(b) {
  const d = imageSize(b);
  return !!d && d.width <= DIM_MAX && d.height <= DIM_MAX && d.width * d.height <= PIXELS_MAX;
}

// 缩图（主进程用 Electron 的 nativeImage）：长边不超过 1024、JPEG 质量 80；还超过 500 KB 就缩到 768、质量 60；
// 还大、解不开、文件头里的宽高太大（不解码，见 sizeOk）返回 null。传进来的图片由调用的人清零。
// 尺寸、质量、大小上限可以另给（客户头像要小得多，见 crm/avatar.js）
function makeShrink(nativeImage, { side: first = SIDE, quality = QUALITY, smallSide = SMALL_SIDE, smallQuality = SMALL_QUALITY, max = JPEG_MAX } = {}) {
  const fit = (img, side) => {
    const { width, height } = img.getSize();
    if (Math.max(width, height) <= side) return img;
    return img.resize(width >= height ? { width: side, quality: 'good' } : { height: side, quality: 'good' });
  };
  return (bytes) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (!sizeOk(buf)) return null; // 认不出、太大的不解
    let img;
    try { img = nativeImage.createFromBuffer(buf); } catch { return null; }
    if (!img || img.isEmpty()) return null;
    let jpg = fit(img, first).toJPEG(quality);
    if (jpg.length > max) jpg = fit(img, smallSide).toJPEG(smallQuality);
    if (!jpg.length || jpg.length > max) return null;
    return jpg;
  };
}

// 一张张去问来财。deps: { store: ImageStore, call(body) → { ok, status, json }（失败抛 { kind }）, shrink(bytes) → JPEG Buffer | null,
//   now?, onResult?(accId, k), log? }
// job: { accId, k: 消息编号, teamId, peer, at: 收到的时间（毫秒；页面上读不出时间的网页号图片是读到的时间，get() 再按存储里的时间查是不是太早）,
//   caption?, get() → { ok, data } | { kind } }
class ImageReader {
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now || Date.now;
    this.log = deps.log || ((s) => console.log(s));
    this.off = false; // 来财关了识图：这次运行不再看
    this.pauseUntil = 0; // 来财连不上、太频繁：到这个时间以前不排、不问
    this.budget = ''; // 本月额度用完：记下哪个月，到下个月再看
    this.q = [];
    this.pending = new Map(); // `${accId}|${k}` -> job
    this.fails = new Map(); // `${accId}|${k}` -> { n, until }
    this.skip = new Map(); // `${accId}|${k}` -> 'notimage' | 'too_large' | 'bad'：这次运行不再试
    this.running = false;
    this.waiters = new Set();
    this.said = new Set();
  }

  stopped() {
    if (this.off || this.pauseUntil > this.now()) return true;
    if (this.budget && this.budget === monthOf(this.now())) return true;
    this.budget = '';
    return false;
  }

  result(accId, k) { return this.deps.store.get(accId, k); }
  // 这张是不是确认不是图片（贴纸、链接预览等）
  notImage(accId, k) { return this.skip.get(`${accId}|${k}`) === 'notimage'; }
  // 这张现在还该不该排：没有结果、没在排、没放弃、没在等着隔一会再试，而且识图没停
  open(accId, k) {
    const key = `${accId}|${k}`;
    if (this.stopped() || this.pending.has(key) || this.skip.has(key)) return false;
    const f = this.fails.get(key);
    if (f && (f.n > RETRY_MS.length || f.until > this.now())) return false;
    return !this.result(accId, k);
  }

  // 读到一个对话里的图片：没看过的排进去（从新到旧最多 10 张）。返回排进去几张
  want(jobs) {
    if (this.stopped() || !Array.isArray(jobs)) return 0;
    const now = this.now();
    const fresh = jobs.filter((j) => {
      if (!j || typeof j.k !== 'string' || !j.k || typeof j.get !== 'function' || !j.teamId || !/^\+?\d{6,20}$/.test(String(j.peer || ''))) return false;
      if (!(j.at > now - MAX_AGE_MS)) return false;
      const key = `${j.accId}|${j.k}`;
      if (this.pending.has(key) || this.skip.has(key)) return false;
      const f = this.fails.get(key);
      if (f && (f.n > RETRY_MS.length || f.until > now)) return false;
      return !this.result(j.accId, j.k);
    }).sort((a, b) => b.at - a.at).slice(0, PER_READ);
    for (const j of fresh) {
      this.pending.set(`${j.accId}|${j.k}`, j);
      this.q.push(j);
    }
    // 新排进来的在前面（从新到旧）
    this.q.sort((a, b) => b.at - a.at);
    while (this.q.length > QUEUE_MAX) { const x = this.q.pop(); this.pending.delete(`${x.accId}|${x.k}`); }
    if (fresh.length) this.kick();
    return fresh.length;
  }

  // 等这几张看完（或等到 ms 毫秒）：「AI 回复」写之前等一下刚排进去的
  idle(accId, keys, ms) {
    const busy = () => keys.some((k) => this.pending.has(`${accId}|${k}`));
    if (!busy()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const w = () => { if (!busy()) { clearTimeout(t); this.waiters.delete(w); resolve(true); } };
      const t = setTimeout(() => { this.waiters.delete(w); resolve(false); }, ms);
      this.waiters.add(w);
    });
  }

  wake() { for (const w of [...this.waiters]) w(); }

  clear() {
    for (const j of this.q) this.pending.delete(`${j.accId}|${j.k}`);
    this.q = [];
    this.wake();
  }

  // 删掉的号：排着的、记着的、存下的都去掉；正在看的那张结果晚到也不记
  forget(accId) {
    const mine = (key) => key.startsWith(`${accId}|`);
    for (const [key, j] of this.pending) if (mine(key)) { j.gone = true; this.pending.delete(key); }
    this.q = this.q.filter((j) => !j.gone);
    for (const m of [this.fails, this.skip]) for (const key of m.keys()) if (mine(key)) m.delete(key);
    this.deps.store.forgetAccount(accId);
    this.wake();
  }

  say(key, text) {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.log(text);
  }

  kick() {
    if (this.running) return;
    this.running = true;
    (async () => {
      try {
        while (this.q.length) {
          if (this.stopped()) { this.clear(); break; }
          const job = this.q.shift();
          try { await this.one(job); } catch (e) { if (!job.gone) this.fail(job, 'error'); this.say(`x:${e && e.name}`, `识图出错：${(e && e.name) || 'error'}`); }
          this.pending.delete(`${job.accId}|${job.k}`);
          this.wake();
        }
      } finally {
        this.running = false;
        this.wake();
      }
    })();
  }

  fail(job, why) {
    const key = `${job.accId}|${job.k}`;
    const f = this.fails.get(key) || { n: 0, until: 0 };
    f.n += 1;
    f.until = this.now() + (RETRY_MS[f.n - 1] || 0);
    this.fails.set(key, f);
    if (f.n > RETRY_MS.length) this.say(`gave:${why}`, `识图：有图片试了 ${f.n} 次没成（${why}），这次运行不再试`);
  }

  // 不是这张图的问题：不记次数，1 分钟后再试，再不行就每 10 分钟试一次（一直不成的那张不会老排在前面拦着别的）
  later(job) {
    const key = `${job.accId}|${job.k}`;
    const f = this.fails.get(key) || { n: 0, until: 0 };
    f.until = this.now() + RETRY_MS[f.waited ? 1 : 0];
    f.waited = true;
    this.fails.set(key, f);
  }

  // 整个队列停一会：排着的都去掉（下次读对话再排），到点自己恢复，没有定时器
  pause(why, ms) {
    this.pauseUntil = this.now() + Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, ms || 0));
    this.say(`pause:${why}`, `识图：来财暂时用不了（${why}），过一会再接着看`);
    this.clear();
  }

  // 退出登录、换了人：排着的不要了，上一个人碰到的停顿也不带过去
  reset() {
    this.pauseUntil = 0;
    this.clear();
  }

  async one(job) {
    const key = `${job.accId}|${job.k}`;
    let got;
    try { got = await job.get(); } catch { got = { kind: 'network' }; }
    if (job.gone) { if (got && got.data && got.data.fill) got.data.fill(0); return; }
    if (!got || !got.ok) {
      const kind = (got && got.kind) || 'network';
      if (kind === 'notimage') this.skip.set(key, 'notimage');
      else if (kind === 'old') this.skip.set(key, 'old');
      else if (kind === 'loading') { /* 页面在加载：下次读到再排 */ } else if (kind === 'nomedia' || kind === 'badfile') this.skip.set(key, 'bad');
      else if (kind === 'network') this.later(job);
      else this.fail(job, kind);
      return;
    }
    const data = got.data;
    let jpg = null;
    try { jpg = this.deps.shrink(data); } finally { if (data && data.fill) data.fill(0); }
    if (!jpg) { this.skip.set(key, 'bad'); return; }
    try {
      const sha = crypto.createHash('sha256').update(jpg).digest('hex');
      const body = { v: 1, team_id: job.teamId, peer: String(job.peer), k: job.k, sha };
      const cap = oneLine(job.caption, CAPTION_MAX);
      if (cap) body.caption = cap;
      let res = await this.ask(body);
      if (res && res.need && !job.gone) res = await this.ask({ ...body, image: `data:image/jpeg;base64,${jpg.toString('base64')}` });
      if (res && res.pause) this.pause(res.code, res.ms);
      if (!res || job.gone) return;
      if (res.pause) { this.later(job); return; }
      if (res.need) { this.fail(job, 'need_image'); return; }
      if (res.done) {
        this.fails.delete(key);
        this.deps.store.put(job.accId, job.k, res.done);
        if (this.deps.onResult) { try { this.deps.onResult(job.accId, job.k); } catch {} }
        return;
      }
      if (res.code === 'too_large') { this.skip.set(key, 'too_large'); return; }
      if (res.code === 'stop') return;
      this.fail(job, res.code || 'other');
    } finally { jpg.fill(0); }
  }

  // 问一次来财：{ done: 结果 } | { need: true } | { code } | { code, pause: true, ms }（来财这会用不了）| null（这次整批不做了）
  async ask(body) {
    let r;
    try { r = await this.deps.call(body); } catch (e) {
      // 没登录团队、来财要求更新：这一批不做了，不记失败，下次读对话再排
      if (e && (e.kind === 'auth' || e.kind === 'login' || e.kind === 'config')) { this.clear(); return { code: 'stop' }; }
      // 'big'：来财答了，只是答得太长；别的（连不上、超时、断开）都是没问成
      if (e && e.kind === 'big') return { code: 'big' };
      return { code: (e && e.kind) || 'network', pause: true };
    }
    const j = (r && r.json) || {};
    if (r && r.ok && j.ok === true && j.status === 'need_image') return { need: true };
    if (r && r.ok && j.ok === true && j.status === 'done') {
      const done = cleanResult(j);
      return done ? { done } : { code: 'bad_reply' };
    }
    const status = r ? r.status : 0;
    const code = typeof j.code === 'string' ? j.code : '';
    // 来财关了识图，或者来财还没有这个接口：这次运行不再看
    if ((status === 403 && code === 'off') || status === 404) {
      this.off = true;
      this.say('off', status === 404 ? '识图：来财还没有识图接口，这次运行不再识图' : '识图：来财关了识图，这次运行不再识图');
      this.clear();
      return { code: 'stop' };
    }
    if (code === 'budget') {
      this.budget = monthOf(this.now());
      this.say(`budget:${this.budget}`, '识图：本月识图额度用完，下个月再识图');
      this.clear();
      return { code: 'stop' };
    }
    if (status === 401 || status === 403 || status === 426) { this.clear(); return { code: 'stop' }; }
    if (status === 413 || code === 'too_large') return { code: 'too_large' };
    if (code !== 'ai_failed' && (status === 429 || code === 'rate' || status >= 500)) {
      // 回答里的 retry_after_s 是秒；请求头 Retry-After 在 translate.js 里已经换成毫秒
      const ms = Number(j.retry_after_s) > 0 ? Number(j.retry_after_s) * 1000 : Number(r.retryAfter);
      return { code: code || `http_${status}`, pause: true, ms };
    }
    return { code: code || `http_${status}` };
  }
}

// 「AI 回复」看的聊天（[{ out, text, at?, img?, cap? }]）里的图片换成一行字。
// img：图片的消息编号；cap：图片的说明文字（没有是 ''）。lookup(k) → 结果或 null；notImage(k)：确认不是图片的（贴纸、链接预览）
function withImageLines(msgs, lookup, notImage = () => false) {
  const out = [];
  for (const m of Array.isArray(msgs) ? msgs : []) {
    if (!m || typeof m.img !== 'string' || !m.img) { out.push(m); continue; }
    const cap = typeof m.cap === 'string' ? m.cap : '';
    const { img, cap: _c, ...rest } = m;
    if (notImage(img)) { if (cap.trim()) out.push({ ...rest, text: cap }); continue; }
    const res = lookup(img);
    // 带说明文字、又没看过的：可能是链接预览之类，只留文字
    if (!res && cap.trim()) { out.push({ ...rest, text: cap }); continue; }
    out.push({ ...rest, text: imageLine(res, cap) });
  }
  return out;
}

module.exports = {
  ImageStore, ImageReader, makeShrink, imgKeyOf, cleanResult, imageLine, imageBlock, paymentText, amountText, withImageLines,
  imageSize, sizeOk, MAX_AGE_MS, PER_READ, RETRY_MS, SIDE, QUALITY, JPEG_MAX, DESC_MAX, DIM_MAX, PIXELS_MAX,
};
