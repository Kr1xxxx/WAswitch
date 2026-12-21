// 网页号客户发来的语音：在后台拿到音频，给语音转文字用（见 translate-ipc.js 的 transcribeVoice）。
// W2：在隔离环境里只读 WhatsApp 本机存储（IndexedDB model-storage 的 message 表）里这一条语音的下载信息，
// 主进程用这个号自己的会话（它的代理、它的 UA）从 *.whatsapp.net 下载加密文件，在内存里校验、解密成 OGG。
// 不打扰用户：不点击、不滚动、不聚焦、不改页面；数据库不存在就不打开（不会新建），只读事务，只取这一条
// （新版页面只给消息自己的编号时，先在客户发来的消息编号里找出整条编号，只比编号），读完马上关，
// WhatsApp 要升级数据库时马上让开。音频、钥匙、密文只在内存里，用完清零。号码、编号、钥匙不进日志。
const crypto = require('crypto');
const { runIsolated, TIMEOUTS } = require('./wa-page');

const ISOLATED_WORLD = 1001;
const DB = 'model-storage';
const TIMEOUT = 20000;
const MAX_BYTES = 16 * 1024 * 1024;
const IMAGE_MAX_BYTES = 12 * 1024 * 1024; // 客户发来的图片最多下载这么多（WhatsApp 发图一般不到 1 MB）
const NOT_YET_WAIT = [3000, 10000]; // 消息刚到时可能还没写进存储：3 秒、10 秒后各再查一次

// 页面上的编号：旧版是整条（true_/false_ + 对话 + 消息编号），新版（2026-10 起）只有消息自己的编号，一串十六进制
const PAGE_ID = /^((true|false)_|[0-9A-Fa-f]{16,}$)/;
const SCAN_PAGE = 5000; // 新版编号：一次取多少个存储里的编号来比
const SCAN_MAX = 100; // 最多取几次（50 万条消息）

// 在隔离环境里运行，只取这一条消息的下载信息。返回 { why, key?, seconds, info }：
// why 为空表示拿到了；info 只有表名、字段名和类型（排查用，不含内容）
const READ_CODE = (dataId) => `(async (ID, DB, PAGE, MAX) => {
  const out = { why: '', seconds: 0, info: {} };
  const req = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
  // 编号的样子（排查用）：号码、消息编号都换掉，只剩 false_#@lid_KEY 这样的形状
  const shape = (k) => String(k).slice(0, 120).replace(/[0-9A-Fa-f]{12,}/g, 'KEY').replace(/[0-9]+/g, '#');
  const b64 = (v) => {
    if (typeof v === 'string') return v;
    const u = v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : null;
    if (!u) return '';
    let s = ''; for (const b of u) s += String.fromCharCode(b);
    return btoa(s);
  };
  try {
    if (typeof indexedDB === 'undefined' || !indexedDB.databases) { out.why = 'no_idb'; return out; }
    // 先确认库在：不存在时 open 会新建一个空库
    if (!(await indexedDB.databases()).some((d) => d && d.name === DB)) { out.why = 'no_model_storage'; return out; }
    const db = await new Promise((ok, bad) => {
      const r = indexedDB.open(DB);
      r.onupgradeneeded = () => { try { r.transaction.abort(); } catch {} };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => bad(r.error);
      r.onblocked = () => bad(new Error('blocked'));
    }).catch(() => null);
    if (!db) { out.why = 'open_failed'; return out; }
    db.onversionchange = () => db.close(); // WhatsApp 要升级数据库：马上让开
    try {
      const stores = Array.from(db.objectStoreNames);
      if (!stores.includes('message')) { out.why = 'no_message_store'; out.info.stores = stores.slice(0, 60); return out; }
      const store = () => db.transaction('message', 'readonly').objectStore('message');
      let key = ID;
      // 新版页面只有消息自己的编号：存储里也只用它当编号的话直接就有；不然存储里的编号是 false_对方_消息编号（群里后面还跟着发送人），
      // 在客户发来的（false_ 开头的）里找。只比编号，不读别的消息
      if (!/^(true|false)_/.test(ID) && !(await req(store().count(ID)))) {
        key = '';
        const hit = (k) => typeof k === 'string' && (k.endsWith('_' + ID) || k.includes('_' + ID + '_'));
        const incoming = IDBKeyRange.bound('false_', 'false\`', false, true);
        let range = incoming;
        for (let n = 0; n < MAX && !key; n += 1) {
          const keys = await req(store().getAllKeys(range, PAGE));
          key = keys.find(hit) || '';
          if (keys.length < PAGE) break;
          range = IDBKeyRange.bound(keys[keys.length - 1], 'false\`', true, true);
        }
        if (!key) {
          out.why = 'not_found';
          // 记一个编号的形状：先拿客户发来的，没有再拿随便一条
          const one = (await req(store().getAllKeys(incoming, 1))).concat(await req(store().getAllKeys(null, 1)));
          out.info.keyShape = one.length ? shape(one[0]) : 'empty';
          return out;
        }
      }
      const rec = await req(store().get(key));
      if (!rec || typeof rec !== 'object') { out.why = 'not_found'; return out; }
      out.info.fields = Object.keys(rec).slice(0, 80);
      out.info.type = typeof rec.type === 'string' ? rec.type.slice(0, 20) : '';
      const ts = Number(rec.t); // 消息的时间（秒），识图看是不是最近 31 天的
      if (Number.isFinite(ts) && ts > 0) out.at = Math.round(ts * 1000);
      const sec = Number(rec.duration);
      out.seconds = Number.isFinite(sec) && sec > 0 ? Math.min(36000, Math.round(sec)) : 0;
      const mk = b64(rec.mediaKey);
      const dp = typeof rec.directPath === 'string' && rec.directPath.startsWith('/') ? rec.directPath : '';
      const url = typeof rec.deprecatedMms3Url === 'string' ? rec.deprecatedMms3Url : '';
      out.info.mediaKey = rec.mediaKey == null ? 'none' : typeof rec.mediaKey === 'string' ? 'string' : mk ? 'bytes' : typeof rec.mediaKey;
      if (!mk || (!dp && !url)) { out.why = 'no_media_fields'; return out; }
      out.key = { mediaKey: mk, directPath: dp, url, audio: out.info.type === 'audio', image: out.info.type === 'image' };
      return out;
    } finally { db.close(); }
  } catch (e) {
    out.why = 'error';
    out.info.error = String((e && e.name) || 'error').slice(0, 40);
    return out;
  }
})(${JSON.stringify(String(dataId))}, ${JSON.stringify(DB)}, ${SCAN_PAGE}, ${SCAN_MAX})`;

// WhatsApp 媒体解密（和 Baileys 同一套）：HKDF-SHA256 → iv(16) + 加密钥匙(32) + 校验钥匙(32)，
// 文件 = AES-256-CBC 密文 + HMAC-SHA256(iv + 密文) 的前 10 字节
function mediaKeys(mediaKey, info = 'WhatsApp Audio Keys') {
  const k = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(info), 112));
  return { iv: k.subarray(0, 16), cipherKey: k.subarray(16, 48), macKey: k.subarray(48, 80), all: k };
}
// info：语音、音频是 'WhatsApp Audio Keys'，图片是 'WhatsApp Image Keys'
function decryptMedia(file, mediaKey, info) {
  const keys = mediaKeys(mediaKey, info);
  try {
    if (file.length < 26) return { ok: false, why: 'too_short' };
    const enc = file.subarray(0, -10);
    const mac = crypto.createHmac('sha256', keys.macKey).update(keys.iv).update(enc).digest().subarray(0, 10);
    if (!crypto.timingSafeEqual(mac, file.subarray(-10))) return { ok: false, why: 'bad_mac' };
    try {
      const d = crypto.createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
      return { ok: true, data: Buffer.concat([d.update(enc), d.final()]) };
    } catch { return { ok: false, why: 'bad_cipher' }; }
  } finally { keys.all.fill(0); }
}

// 只放行 WhatsApp 自己的媒体服务器
function mediaUrl(key) {
  const raw = key.directPath ? `https://mmg.whatsapp.net${key.directPath}` : key.url;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && /(^|\.)whatsapp\.net$/.test(u.hostname) ? u.href : '';
  } catch { return ''; }
}

// 读回应，超过上限就停
async function readCapped(res, max = MAX_BYTES) {
  const len = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
  if (len > max) return null;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const parts = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { try { await reader.cancel(); } catch {} parts.forEach((p) => p.fill(0)); return null; }
      parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    const all = Buffer.concat(parts, n);
    for (const p of parts) p.fill(0);
    return all;
  }
  const b = Buffer.from(await res.arrayBuffer());
  return b.length > max ? null : b;
}

// 图片文件开头几个字节：JPEG、PNG、WEBP，别的返回 ''
function imageType(b) {
  if (!b || b.length < 12) return '';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return '';
}

// 下载、解密。fetch：这个号会话的 fetch（走它自己的代理）。返回 { ok, data } 或 { kind, why }。
// kind：expired 链接过期；network 网络；badfile 这一条的文件不对（钥匙、格式、太大）；nomedia 下载信息本身不对。
// opts.image：图片（识图用，见 web-image.js）：换图片的钥匙，解出来要是 JPEG、PNG 或 WEBP
async function download(fetch, key, opts = {}) {
  const image = opts.image === true;
  const url = mediaUrl(key);
  if (!url) return { kind: 'badfile', why: 'bad_host' };
  const mediaKey = Buffer.from(String(key.mediaKey || ''), 'base64');
  try {
    if (mediaKey.length !== 32) return { kind: 'badfile', why: 'bad_key' };
    let res;
    // 不带 Origin：Electron 的 ses.fetch 带了 Origin 就按跨域规则检查回应，服务器不回允许头时整个请求失败
    try { res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) }); } catch (e) { return { kind: 'network', why: 'network', error: e }; }
    // 链接过期：用户在 WhatsApp 里播放一次，WhatsApp 会重新要文件，再重试就能下
    if ([403, 404, 410].includes(res.status)) return { kind: 'expired', why: `http_${res.status}` };
    if (!res.ok) return { kind: 'network', why: `http_${res.status}`, error: new Error(`HTTP ${res.status}`) };
    let file;
    try { file = await readCapped(res, image ? IMAGE_MAX_BYTES : MAX_BYTES); } catch (e) { return { kind: 'network', why: 'network', error: e }; }
    if (!file) return { kind: 'badfile', why: 'too_big' };
    const d = decryptMedia(file, mediaKey, image ? 'WhatsApp Image Keys' : undefined);
    file.fill(0);
    if (!d.ok) return { kind: 'badfile', why: d.why };
    if (image) {
      if (!imageType(d.data)) { d.data.fill(0); return { kind: 'badfile', why: 'not_image' }; }
      return { ok: true, data: d.data };
    }
    // 语音是 OGG；客户发的音频文件（mp3、m4a）不查，交给解码
    if (!key.audio && d.data.subarray(0, 4).toString('latin1') !== 'OggS') { d.data.fill(0); return { kind: 'badfile', why: 'not_ogg' }; }
    return { ok: true, data: d.data };
  } finally { mediaKey.fill(0); }
}

// 同一个号同一种原因只往日志写一行（表名、字段名，没有号码、编号、钥匙）
const logged = new Set();
function note(accId, why, info) {
  const k = `${accId}|${why}`;
  if (logged.has(k)) return;
  logged.add(k);
  console.warn(`网页号语音读不到（账号 ${accId}）：W2 ${why} ${JSON.stringify(info || {})}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 读一次这条语音的下载信息。wc：这个号的页面
async function readMedia(wc, dataId) {
  if (!wc || wc.isDestroyed() || wc.isLoading()) return { why: 'loading', seconds: 0, info: {} };
  const res = await runIsolated(wc, READ_CODE(dataId), { timeout: TIMEOUTS.media, caller: 'readMedia' });
  if (!res.ok) return { why: res.timeout ? 'timeout' : 'script_error', seconds: 0, info: {} };
  const r = res.value;
  return r && typeof r === 'object' ? { why: String(r.why || ''), seconds: Number(r.seconds) || 0, key: r.key || null, info: r.info || {}, ...(Number.isSafeInteger(r.at) ? { at: r.at } : {}) } : { why: 'bad', seconds: 0, info: {} };
}

// 拿一条语音的音频。opts: { wait?: [ms…], sleep?, maxSeconds?: 超过就不下载（自动转时用）, accId }
// 返回 { ok, data, seconds } 或 { kind: 'nomedia' | 'badfile' | 'expired' | 'network' | 'long' | 'loading', code, seconds, error? }。
// nomedia 是存储里读不出下载信息（存储改版等，连续几条就停自动读）；badfile 只是这一条不对
async function fetchVoice(wc, fetch, dataId, opts = {}) {
  const wait = opts.wait || NOT_YET_WAIT;
  const nap = opts.sleep || sleep;
  if (!PAGE_ID.test(String(dataId))) return { kind: 'nomedia', code: 'W2 bad_id', seconds: 0 };
  let r = await readMedia(wc, dataId);
  for (const ms of wait) {
    if (r.why !== 'not_found') break;
    await nap(ms);
    r = await readMedia(wc, dataId);
  }
  if (r.why === 'loading') return { kind: 'loading', code: 'W2 loading', seconds: 0 };
  if (r.why) { note(opts.accId || '', r.why, r.info); return { kind: 'nomedia', code: `W2 ${r.why}`, seconds: r.seconds }; }
  if (opts.maxSeconds) {
    if (!(r.seconds > 0)) return { kind: 'nomedia', code: 'W2 bad_duration', seconds: 0 };
    if (r.seconds > opts.maxSeconds) return { kind: 'long', code: '', seconds: r.seconds };
  }
  const d = await download(fetch, r.key);
  r.key.mediaKey = '';
  if (d.ok) return { ok: true, data: d.data, seconds: r.seconds };
  if (d.kind === 'badfile') note(opts.accId || '', d.why, r.info);
  return { kind: d.kind, code: `W2 ${d.why}`, seconds: r.seconds, error: d.error };
}

module.exports = { fetchVoice, readMedia, download, decryptMedia, mediaKeys, mediaUrl, imageType, PAGE_ID, READ_CODE, NOT_YET_WAIT, MAX_BYTES, IMAGE_MAX_BYTES };
