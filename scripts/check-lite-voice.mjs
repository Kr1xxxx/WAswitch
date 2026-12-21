// 轻量号语音自检（不联网）：
// 1) 聊天缓存：客户发来的语音记下载信息（加密写盘、重启还在、按对话删），消息上只有时长；自己发的语音不记
// 2) Session.voice：用这个号自己的代理下载（dispatcher），链接过期（410）先请手机重新上传再下，超大的不要
// 3) 识图用的图片也一样：只记客户发来的图片的下载信息，消息上只标 img；Session.image 下载；采集到 CRM 的客户图片带上对话编号
// 4) 只连 mmg.whatsapp.net：地址自己拼（消息里的 url 主机不用），怪的 directPath 不下，不跟随跳转；先验校验码再解密；密文也有上限
// 用法：node scripts/check-lite-voice.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert';
import { Readable } from 'node:stream';

const { ChatStore, voiceOf, imageOf, MAX_VOICES, MAX_IMAGES } = await import('../src/lite/store.mjs');
const { Session, VOICE_MAX_BYTES, IMAGE_MAX_BYTES } = await import('../src/lite/session.mjs');
const { default: waMedia } = await import('../src/wa-media.js');
const http = await import('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-voice-'));
const key = crypto.randomBytes(32);
const jid = '447700900123@s.whatsapp.net';
const mediaKey = crypto.randomBytes(32);
const audio = (seconds, extra = {}) => ({ audioMessage: { mediaKey, directPath: '/v/t62.7117-24/abc.enc?ccb=11', url: 'https://mmg.whatsapp.net/v/t62.7117-24/abc.enc', seconds, ptt: true, mimetype: 'audio/ogg; codecs=opus', ...extra } });

// 1) 缓存
const store = new ChatStore(tmp, key, (e) => { throw e; });
let r = store.addMessage({ key: { remoteJid: jid, id: 'IN1', fromMe: false }, messageTimestamp: 1730000000, message: audio(23) }, { countUnread: true });
assert.deepStrictEqual([r.added, r.incoming], [true, true]);
store.addMessage({ key: { remoteJid: jid, id: 'OUT1', fromMe: true }, messageTimestamp: 1730000001, message: audio(4) }, { countUnread: true });
store.addMessage({ key: { remoteJid: jid, id: 'BAD', fromMe: false }, messageTimestamp: 1730000002, message: { audioMessage: { seconds: 3 } } }, { countUnread: true });
const list = store.messages(jid);
assert.deepStrictEqual(list.map((m) => [m.id, m.text, m.voice]), [['IN1', '[语音]', 23], ['OUT1', '[语音]', undefined], ['BAD', '[语音]', undefined]]);
assert(!JSON.stringify(list).includes(mediaKey.toString('base64')), '推给界面的消息里没有 mediaKey');
const v = store.voice(jid, 'IN1');
assert.deepStrictEqual({ ...v, mk: Buffer.from(v.mk, 'base64').equals(mediaKey) }, { mk: true, dp: '/v/t62.7117-24/abc.enc?ccb=11', url: 'https://mmg.whatsapp.net/v/t62.7117-24/abc.enc', s: 23 });
assert.strictEqual(store.voice(jid, 'OUT1'), null, '自己发的语音不记');
assert.strictEqual(store.voice(jid, 'BAD'), null, '没有下载信息的不记');
assert.strictEqual(voiceOf({ conversation: 'hi' }), null);
// 群里的语音记下是谁发的（手机重新上传时要用）
const gid = '120363000000000000@g.us';
store.addMessage({ key: { remoteJid: gid, id: 'G1', fromMe: false, participant: '33612345678@s.whatsapp.net' }, pushName: 'Claire', messageTimestamp: 1730000003, message: audio(9) }, { countUnread: false });
assert.strictEqual(store.voice(gid, 'G1').p, '33612345678@s.whatsapp.net');
// 加密写盘、重启还在
store.save.flush();
assert(!fs.readFileSync(path.join(tmp, 'chats.enc')).includes(Buffer.from(mediaKey.toString('base64'))), '写盘是加密的');
const again = new ChatStore(tmp, key, (e) => { throw e; });
assert.strictEqual(again.voice(jid, 'IN1').s, 23);
assert.strictEqual(again.messages(jid)[0].voice, 23);
// 删对话一起删
again.remove(gid);
assert.strictEqual(again.voice(gid, 'G1'), null);
// 上限
for (let i = 0; i < MAX_VOICES + 5; i += 1) again.addMessage({ key: { remoteJid: jid, id: `M${i}`, fromMe: false }, messageTimestamp: 1730001000 + i, message: audio(1) }, { countUnread: false });
assert.strictEqual(again.voices.size, MAX_VOICES);
again.save.cancel();

// 2) 下载
const posts = [];
const s = new Session({ id: 'x', proxy: 'socks5h://127.0.0.1:7891', dir: tmp, key: key.toString('hex'), os: 'win32' }, (m) => posts.push(m));
s.store = new ChatStore(tmp, key, (e) => { throw e; });
s.transport = { dispatcher: { name: 'proxy-dispatcher' } };
const calls = [];
let fail = 0;
const download = async (media, type, opts) => {
  calls.push({ media, type, opts });
  if (fail > 0) { fail -= 1; throw Object.assign(new Error('Failed to fetch stream'), { output: { statusCode: 410 } }); }
  return Readable.from([Buffer.from('OggS'), Buffer.from('-opus-bytes')]);
};
let bytes = await s.voice(jid, 'IN1', { download });
assert.strictEqual(bytes.toString(), 'OggS-opus-bytes');
assert.strictEqual(calls[0].type, 'audio');
assert(calls[0].media.mediaKey.equals(mediaKey));
assert.strictEqual(calls[0].media.directPath, '/v/t62.7117-24/abc.enc?ccb=11');
assert.strictEqual(calls[0].opts.options.dispatcher.name, 'proxy-dispatcher', '只走这个号自己的代理');
// 链接过期：请手机重新上传，换新地址再下
fail = 1;
calls.length = 0;
s.status = 'open';
const asked = [];
s.sock = { updateMediaMessage: async (m) => { asked.push(m); return { ...m, message: { audioMessage: { ...m.message.audioMessage, directPath: '/v/new.enc', url: 'https://mmg.whatsapp.net/v/new.enc' } } }; } };
bytes = await s.voice(jid, 'IN1', { download });
assert.strictEqual(bytes.toString(), 'OggS-opus-bytes');
assert.strictEqual(asked.length, 1);
assert.deepStrictEqual(asked[0].key, { remoteJid: jid, id: 'IN1', fromMe: false });
assert.deepStrictEqual(calls.map((c) => c.media.directPath), ['/v/t62.7117-24/abc.enc?ccb=11', '/v/new.enc']);
assert.strictEqual(s.store.voice(jid, 'IN1').dp, '/v/new.enc', '新地址记下来');
// 没连上时过期了：直接报错，不请手机重传
fail = 1;
s.status = 'reconnecting';
await assert.rejects(() => s.voice(jid, 'IN1', { download }));
// 找不到这条、太大
await assert.rejects(() => s.voice(jid, 'NOPE', { download }), /找不到这条语音/);
const huge = async () => Readable.from([Buffer.alloc(VOICE_MAX_BYTES), Buffer.alloc(10)]);
await assert.rejects(() => s.voice(jid, 'IN1', { download: huge }), /语音太大/);

// 3) 图片（识图用）：客户发来的图片记下载信息，消息上只标 img；自己发的不记；下载用 'image'、走账号代理；过期按 imageMessage 请手机重传
const image = (extra = {}) => ({ imageMessage: { mediaKey, directPath: '/v/t62.7118-24/img.enc', url: 'https://mmg.whatsapp.net/v/t62.7118-24/img.enc', mimetype: 'image/jpeg', caption: 'Wie dieses hier', ...extra } });
s.store.addMessage({ key: { remoteJid: jid, id: 'IMG1', fromMe: false }, messageTimestamp: 1730002000, message: image() }, { countUnread: false });
s.store.addMessage({ key: { remoteJid: jid, id: 'IMG2', fromMe: true }, messageTimestamp: 1730002001, message: image() }, { countUnread: false });
s.store.addMessage({ key: { remoteJid: jid, id: 'IMG3', fromMe: false }, messageTimestamp: 1730002002, message: { imageMessage: { caption: 'x' } } }, { countUnread: false });
const im = s.store.messages(jid).filter((m) => m.id.startsWith('IMG'));
assert.deepStrictEqual(im.map((m) => [m.id, m.text, m.img]), [['IMG1', '[图片] Wie dieses hier', 1], ['IMG2', '[图片] Wie dieses hier', undefined], ['IMG3', '[图片] x', undefined]]);
assert(!JSON.stringify(im).includes(mediaKey.toString('base64')), '推给界面的消息里没有 mediaKey');
assert.strictEqual(s.store.image(jid, 'IMG2'), null, '自己发的图片不记');
assert.strictEqual(s.store.image(jid, 'IMG3'), null, '没有下载信息的不记');
assert.strictEqual(imageOf({ conversation: 'hi' }), null);
assert.strictEqual(imageOf({ stickerMessage: { mediaKey, directPath: '/x' } }), null, '贴纸不算');
assert(Buffer.from(imageOf(image()).mk, 'base64').equals(mediaKey));
s.store.save.flush();
const back = new ChatStore(tmp, key, (e) => { throw e; });
assert.strictEqual(back.image(jid, 'IMG1').dp, '/v/t62.7118-24/img.enc', '重启还在');
assert.strictEqual(back.messages(jid).find((m) => m.id === 'IMG1').img, 1);
back.save.cancel();
calls.length = 0;
fail = 0;
const jpeg = async (media, type, opts) => { calls.push({ media, type, opts }); if (fail > 0) { fail -= 1; throw Object.assign(new Error('gone'), { output: { statusCode: 404 } }); } return Readable.from([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('jpeg')]); };
bytes = await s.image(jid, 'IMG1', { download: jpeg });
assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
assert.strictEqual(calls[0].type, 'image');
assert.strictEqual(calls[0].opts.options.dispatcher.name, 'proxy-dispatcher', '只走这个号自己的代理');
fail = 1;
s.status = 'open';
asked.length = 0;
s.sock = { updateMediaMessage: async (m) => { asked.push(m); return { ...m, message: { imageMessage: { ...m.message.imageMessage, directPath: '/v/img-new.enc' } } }; } };
await s.image(jid, 'IMG1', { download: jpeg });
assert(asked[0].message.imageMessage && !asked[0].message.audioMessage, '过期：按图片请手机重传');
assert.strictEqual(s.store.image(jid, 'IMG1').dp, '/v/img-new.enc', '新地址记下来');
await assert.rejects(() => s.image(jid, 'NOPE', { download: jpeg }), /找不到这张图片/);
await assert.rejects(() => s.image(jid, 'IMG1', { download: async () => Readable.from([Buffer.alloc(IMAGE_MAX_BYTES), Buffer.alloc(10)]) }), /图片太大/);

// 4) 下载地址：消息是别人发的，url、directPath 都不可信
const encrypt = (data, mk, info) => {
  const { iv, cipherKey, macKey } = waMedia.mediaKeys(mk, info);
  const c = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([enc, crypto.createHmac('sha256', macKey).update(iv).update(enc).digest().subarray(0, 10)]);
};
const hits = [];
const local = http.createServer((req, res) => { hits.push(req.url); if (req.url.startsWith('/v/')) { res.writeHead(302, { Location: '/elsewhere' }); res.end(); } else res.end('x'); });
await new Promise((ok) => local.listen(0, '127.0.0.1', ok));
const LOCAL = `http://127.0.0.1:${local.address().port}`;
const addImg = (id, extra) => s.store.addMessage({ key: { remoteJid: jid, id, fromMe: false }, messageTimestamp: 1730003000, message: { imageMessage: { mediaKey, mimetype: 'image/jpeg', ...extra } } }, { countUnread: false });
addImg('EVIL1', { url: `${LOCAL}/x.enc` });
addImg('EVIL2', { url: 'https://evil.example/x.enc' });
addImg('EVIL3', { directPath: '//evil.example/x.enc', url: 'https://mmg.whatsapp.net/v/x.enc' });
addImg('EVIL4', { directPath: '/v/x.enc@evil.example', url: 'https://mmg.whatsapp.net/v/x.enc' });
addImg('EVIL5', { url: 'https://mmg.whatsapp.net:8443/v/x.enc' });
addImg('EVIL6', { directPath: '/v//evil.example/x.enc' });
addImg('HOST1', { directPath: '/v/t62.7118-24/ok.enc?ccb=11-4&oh=01_Q5&oe=67', url: `${LOCAL}/v/ok.enc` });
s.store.addMessage({ key: { remoteJid: jid, id: 'EVILV', fromMe: false }, messageTimestamp: 1730003001, message: audio(5, { directPath: undefined, url: `${LOCAL}/v.enc` }) }, { countUnread: false });
calls.length = 0;
const realFetch = globalThis.fetch;
const seen = [];
globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return new Response(null, { status: 500 }); };
// 不带 opts.download：走真的下载（替换了 fetch，什么都发不出去）
for (const id of ['EVIL1', 'EVIL2', 'EVIL3', 'EVIL4', 'EVIL5', 'EVIL6']) await assert.rejects(() => s.image(jid, id), /图片地址不对/, id);
await assert.rejects(() => s.voice(jid, 'EVILV'), /语音地址不对/, '语音也一样');
for (const id of ['EVIL1', 'EVIL2', 'EVIL3']) await assert.rejects(() => s.image(jid, id, { download: jpeg }), /图片地址不对/);
assert.deepStrictEqual([calls.length, seen.length, hits.length], [0, 0, 0], '别的主机、端口、怪路径：一个请求都不发');
// url 指向别的主机、directPath 正常：只用 directPath，主机是 mmg.whatsapp.net，不传 url
await s.image(jid, 'HOST1', { download: jpeg });
assert.deepStrictEqual([calls[0].media.directPath, calls[0].media.url, calls[0].opts.host], ['/v/t62.7118-24/ok.enc?ccb=11-4&oh=01_Q5&oe=67', undefined, 'mmg.whatsapp.net']);
// 真的下载：地址是 https://mmg.whatsapp.net + directPath，带这个号的代理，不跟随跳转；按图片的钥匙验校验码、解密
const pic = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(3000)]);
let body = encrypt(pic, mediaKey, 'WhatsApp Image Keys');
globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return new Response(new Uint8Array(body)); };
bytes = await s.image(jid, 'HOST1');
assert(bytes.equals(pic), '解密出原图');
assert.strictEqual(seen[0].url, 'https://mmg.whatsapp.net/v/t62.7118-24/ok.enc?ccb=11-4&oh=01_Q5&oe=67');
assert.deepStrictEqual([seen[0].init.redirect, seen[0].init.dispatcher.name], ['error', 'proxy-dispatcher'], '不跟随跳转、只走这个号的代理');
body = encrypt(pic, mediaKey, 'WhatsApp Audio Keys');
await assert.rejects(() => s.image(jid, 'HOST1'), /图片文件不对/, '校验码不对：不解');
body = encrypt(pic, mediaKey, 'WhatsApp Image Keys');
body[body.length - 1] ^= 1; // 密文没动、只改了校验码：解得开也不要
await assert.rejects(() => s.image(jid, 'HOST1'), /图片文件不对/, '校验码被改：不解');
const ogg = Buffer.concat([Buffer.from('OggS'), crypto.randomBytes(500)]);
body = encrypt(ogg, mediaKey, 'WhatsApp Audio Keys');
s.store.setVoicePath(jid, 'IN1', '/v/t62.7117-24/abc.enc?ccb=11', '');
assert((await s.voice(jid, 'IN1')).equals(ogg), '语音走同一条路，按语音的钥匙解');
// 密文上限：Content-Length 说太大不读；没写长度的边读边数
let pulled = 0;
globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(IMAGE_MAX_BYTES + 100) }), body: { getReader: () => { pulled += 1; return new Response(new Uint8Array(encrypt(pic, mediaKey, 'WhatsApp Image Keys'))).body.getReader(); }, cancel: async () => {} } });
await assert.rejects(() => s.image(jid, 'HOST1'), /图片太大/);
assert.strictEqual(pulled, 0, 'Content-Length 太大：内容一点不读');
globalThis.fetch = async () => { let n = 0; return new Response(new ReadableStream({ pull(c) { if (n > IMAGE_MAX_BYTES + 64) { c.close(); return; } n += 1024 * 1024; c.enqueue(new Uint8Array(1024 * 1024)); } })); };
await assert.rejects(() => s.image(jid, 'HOST1'), /图片太大/);
// 过期（410）：照样请手机重新上传
let n410 = 1;
body = encrypt(pic, mediaKey, 'WhatsApp Image Keys');
globalThis.fetch = async () => (n410-- > 0 ? new Response(null, { status: 410 }) : new Response(new Uint8Array(body)));
s.status = 'open';
asked.length = 0;
s.sock = { updateMediaMessage: async (m) => { asked.push(m); return { ...m, message: { imageMessage: { ...m.message.imageMessage, directPath: '/v/img-410.enc' } } }; } };
assert((await s.image(jid, 'HOST1')).equals(pic) && asked.length === 1, '410：请手机重新上传再下');
// 服务器要跳转：真的 fetch，不跟（跳转的目标收不到请求）
const proxy = s.transport;
s.transport = { dispatcher: undefined };
globalThis.fetch = (url, init) => realFetch(String(url).replace('https://mmg.whatsapp.net', LOCAL), init);
await assert.rejects(() => s.image(jid, 'HOST1'));
assert.deepStrictEqual(hits, ['/v/img-410.enc'], `不跟随跳转（${hits.join(' ')}）`);
s.transport = proxy;
globalThis.fetch = realFetch;
local.close();
// 采集到 CRM 的客户图片带上对话编号（主进程拿去识图），自己发的不带
s.crmSince = 1;
const sock = {};
s.sock = sock;
posts.length = 0;
await s.captureCrm(sock, [
  { key: { remoteJid: jid, id: 'IMG1', fromMe: false }, messageTimestamp: 1730002000, message: image() },
  { key: { remoteJid: jid, id: 'IMG2', fromMe: true }, messageTimestamp: 1730002001, message: image() },
]);
const crm = posts.find((p) => p.type === 'crm');
assert.deepStrictEqual(crm.items.map((x) => [x.mid, x.imgJid || '']), [['IMG1', jid], ['IMG2', '']]);
assert(MAX_IMAGES > 0);

s.store.save.cancel();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('轻量号语音、图片自检通过（只记客户语音、图片的下载信息、加密写盘、走账号代理下载、过期重传、大小上限、识图要的对话编号）');
