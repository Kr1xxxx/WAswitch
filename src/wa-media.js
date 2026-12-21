// WhatsApp 媒体文件（客户发来的语音、图片）的下载地址、读取和解密。网页号（web-voice.js）、轻量号（lite/session.mjs）共用。
// 只连 WhatsApp 的媒体服务器 mmg.whatsapp.net（https、443 端口）：地址由我们自己拼，消息里带的主机一律不用；
// 不跟随跳转（调用的人给 fetch 传 redirect: 'error'）。消息是别人发来的，里面的 url、directPath 都当不可信的数据。
const crypto = require('crypto');

const MEDIA_HOST = 'mmg.whatsapp.net';
const DIRECT_PATH_MAX = 500;
// directPath：以一个 / 开头的路径加查询串，只许这些字符，哪里都不能有 //（WhatsApp 的是 /v/t62.7118-24/…enc?ccb=11-4&oh=…&oe=…&_nc_sid=…&mms3=true）。
// 没有 :、@、反斜杠、空白，拼在 https://mmg.whatsapp.net 后面改不了主机、端口
const DIRECT_PATH = /^(?!.*\/\/)\/[A-Za-z0-9\-._~%/?=&+]*$/;

function directPathOk(dp) {
  return typeof dp === 'string' && dp.length >= 2 && dp.length <= DIRECT_PATH_MAX && DIRECT_PATH.test(dp);
}

// 下载要用的路径：有 directPath 用它；没有时 url 要正好是 https://mmg.whatsapp.net/…（不带端口、用户名），取它的路径。都不行返回 ''
function mediaPath(directPath, url) {
  if (directPath) return directPathOk(directPath) ? directPath : '';
  if (typeof url !== 'string' || !url || url.length > 1000) return '';
  let u;
  try { u = new URL(url); } catch { return ''; }
  if (u.protocol !== 'https:' || u.hostname !== MEDIA_HOST || u.port || u.username || u.password) return '';
  const dp = u.pathname + u.search;
  return directPathOk(dp) ? dp : '';
}

// 完整的下载地址；不放行的返回 ''。key: { directPath?, url? }
function mediaUrl(key) {
  const dp = mediaPath(key && key.directPath, key && key.url);
  if (!dp) return '';
  const u = new URL(`https://${MEDIA_HOST}${dp}`);
  return u.protocol === 'https:' && u.host === MEDIA_HOST ? u.href : '';
}

// WhatsApp 媒体解密（和 Baileys 同一套）：HKDF-SHA256 → iv(16) + 加密钥匙(32) + 校验钥匙(32)，
// 文件 = AES-256-CBC 密文 + HMAC-SHA256(iv + 密文) 的前 10 字节
function mediaKeys(mediaKey, info = 'WhatsApp Audio Keys') {
  const k = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(info), 112));
  return { iv: k.subarray(0, 16), cipherKey: k.subarray(16, 48), macKey: k.subarray(48, 80), all: k };
}
// info：语音、音频是 'WhatsApp Audio Keys'，图片是 'WhatsApp Image Keys'。先比校验码再解密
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

// 读回应，超过上限就停（先看 Content-Length，再边读边数）；超过返回 null
async function readCapped(res, max) {
  const len = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
  if (len > max) {
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch {}
    return null;
  }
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

module.exports = { MEDIA_HOST, directPathOk, mediaPath, mediaUrl, mediaKeys, decryptMedia, readCapped };
