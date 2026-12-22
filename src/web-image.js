// 网页号客户发来的图片：在后台拿到图片，给识图用（见 image-read.js）。
// 和语音一样（web-voice.js）：隔离环境里只读 WhatsApp 本机存储里这一条的下载信息，主进程用这个号自己的会话从
// mmg.whatsapp.net 下载、在内存里解密（图片的钥匙），解出来要是 JPEG、PNG 或 WEBP。
// 存储里这一条要是图片（type 为 image）：贴纸、视频、文件、链接预览一律不下载。
// 图片、钥匙、密文只在内存里，用完清零；不写盘、不进日志。号码、编号、钥匙不进日志。
const { readMedia, download, PAGE_ID } = require('./web-voice');

// 同一个号同一种原因只往日志写一行（表名、字段名，没有号码、编号、钥匙）
const logged = new Set();
function note(accId, why, info) {
  const k = `${accId}|${why}`;
  if (logged.has(k)) return;
  logged.add(k);
  console.warn(`网页号图片读不到（账号 ${accId}）：W3 ${why} ${JSON.stringify(info || {})}`);
}

// 拿一张图片。opts: { accId, since?: 存储里记的消息时间早于它就不下载（页面上没有时间的图片靠这个只看最近的）, onTime?(at): 确认是图片、不太早时给出存储里的时间（下载成不成都给）,
//   read?（自检替换 readMedia） }
// 返回 { ok, data } 或 { kind: 'nomedia' | 'notimage' | 'old' | 'badfile' | 'expired' | 'network' | 'loading', code }。
// notimage：存储里这一条不是图片（贴纸、视频、链接预览），以后也不用再试；old：太早的图片
async function fetchImage(wc, fetch, dataId, opts = {}) {
  if (!PAGE_ID.test(String(dataId))) return { kind: 'nomedia', code: 'W3 bad_id' };
  const r = await (opts.read || readMedia)(wc, dataId);
  if (r.why === 'loading') return { kind: 'loading', code: 'W3 loading' };
  // 存储里有这一条、但不是图片（链接预览、贴纸等）：不算读不到
  if ((r.why === 'no_media_fields' || !r.why) && r.info && r.info.type && r.info.type !== 'image') {
    if (r.key) r.key.mediaKey = '';
    return { kind: 'notimage', code: 'W3 not_image_type' };
  }
  if (r.why) { note(opts.accId || '', r.why, r.info); return { kind: 'nomedia', code: `W3 ${r.why}` }; }
  if (!r.key || !r.key.image) {
    if (r.key) r.key.mediaKey = '';
    return { kind: 'notimage', code: 'W3 not_image_type' };
  }
  if (opts.since && r.at && r.at < opts.since) { r.key.mediaKey = ''; return { kind: 'old', code: 'W3 old' }; }
  if (opts.onTime && r.at) opts.onTime(r.at);
  const d = await download(fetch, r.key, { image: true });
  r.key.mediaKey = '';
  if (d.ok) return { ok: true, data: d.data };
  if (d.kind === 'badfile') note(opts.accId || '', d.why, r.info);
  return { kind: d.kind, code: `W3 ${d.why}`, error: d.error };
}

module.exports = { fetchImage };
