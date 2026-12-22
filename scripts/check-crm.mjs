// 同步到 CRM 自检：本机加密队列、轻量号采集和补传、网页版采集、上传到来财（每条的结果、先留着的每小时再传）。
// 不需要 Electron，不联网。
// node scripts/check-crm.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { crmItem, textOf, backfillItems } from '../src/lite/crm.mjs';

const require = createRequire(import.meta.url);
const { CrmQueue, MAX_SEEN, MAX_AGE_MS, MAX_BYTES, HELD_RETRY_MS, BAD_RETRY_MS, keyIdOf, cleanName, keepQueue } = require('../src/crm/queue.js');
const { CrmUploader, pickBatch, BUDGET_TEXT } = require('../src/crm/upload.js');
const { webItem, timeOf, phoneOfChat, WebReader, collectRead, dueReads, READ_LOOKING_MS, READ_BG_MS } = require('../src/crm/web.js');
const { parsePre, MAX_MSGS_LIMIT } = require('../src/wa-page.js');
const { webPeerNumber } = require('../src/peer-clock.js');

let passed = 0;
async function test(name, fn) { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
console.log('同步到 CRM 自检（采集 + 上传）');

// 假的 safeStorage：加密 = 每个字节异或 + 前缀，磁盘上看不到原文
const xor = (b) => Buffer.from(b.map((x) => x ^ 0x5a));
const safe = (backend = 'gnome_libsecret') => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => backend,
  encryptString: (t) => Buffer.concat([Buffer.from('ENC1'), xor(Buffer.from(t, 'utf8'))]),
  decryptString: (b) => { if (b.subarray(0, 4).toString() !== 'ENC1') throw new Error('bad'); return xor(b.subarray(4)).toString('utf8'); },
});
const noTimers = { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crm-'));
const T0 = Date.parse('2026-10-24T10:00:00Z');

await test('队列：只收开关打开之后的、有号码的消息；重复的不收；只给条数', async () => {
  let now = T0;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => now, timers: noTimers });
  assert.equal(q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 1, text: 'hi' }), false, '没开同步不收');
  assert.equal(q.enable('1'), T0);
  now += 1000;
  assert.equal(q.enable('1'), T0, '再开一次不改开始时间');
  assert.equal(q.add('1', { mid: 'old', peer: '8613800000000', at: T0 - 1, text: '旧消息' }), false);
  assert.equal(q.add('1', { mid: 'x', peer: 'abc', at: T0 + 5, text: '没号码' }), false, '号码不对只计数');
  assert.equal(q.add('1', { mid: 'x', peer: 'abc', at: T0 + 5, text: '没号码' }), false, '同一条只计一次');
  assert.equal(q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 5, text: '你好' }), true);
  assert.equal(q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 6, text: '你好' }), false, '重复');
  q.skip('1', 2);
  assert.deepEqual(q.stats('1'), { on: true, since: T0, queued: 1, held: 0, skipped: 3, notime: 0 });
  assert.ok(!JSON.stringify(q.stats('1')).includes('你好'));
});

await test('队列：写盘是加密的，重启后还在；去重表只存 hash', async () => {
  const dir = tmp();
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('7');
  q.add('7', { mid: '3EB0SECRETID', peer: '8613811112222', out: true, at: T0 + 10, text: '报价单明天发你' });
  q.saveNow();
  const raw = fs.readFileSync(path.join(dir, 'crm-queue.bin'));
  for (const bad of ['报价单', '8613811112222', '3EB0SECRETID']) assert.ok(!raw.includes(Buffer.from(bad)), `磁盘上不该有 ${bad}`);
  const plain = safe().decryptString(raw);
  // 去重表只存 hash；还没上传的条目带着 WhatsApp 消息编号（来财去重要用），上传成功就删
  const data = JSON.parse(plain);
  assert.ok(!JSON.stringify(data.accs['7'].seen).includes('3EB0SECRETID'), '去重表只存 hash');
  assert.equal(data.accs['7'].items[0].k, '3EB0SECRETID');
  const q2 = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  assert.equal(q2.stats('7').queued, 1);
  assert.equal(q2.peek('7')[0].text, '报价单明天发你');
  assert.equal(q2.add('7', { mid: '3EB0SECRETID', peer: '8613811112222', at: T0 + 20, text: 'x' }), false, '重启后仍去重');
});

await test('Linux 上只有 basic_text 时不能开同步，也不写盘', async () => {
  const dir = tmp();
  const q = new CrmQueue({ dir, safeStorage: safe('basic_text'), now: () => T0, timers: noTimers, onError: () => {} });
  if (process.platform === 'linux') {
    assert.equal(q.canEncrypt(), false);
    q.enable('1');
    q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 1, text: 'hi' });
    q.saveNow();
    assert.ok(!fs.existsSync(path.join(dir, 'crm-queue.bin')));
  }
  const off = new CrmQueue({ dir, safeStorage: { isEncryptionAvailable: () => false }, now: () => T0, timers: noTimers });
  assert.equal(off.canEncrypt(), false);
});

await test('关开关 / 收回 / 删号：purge 删掉队列和去重表，文件也删', async () => {
  const dir = tmp();
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 1, text: 'hi' });
  q.saveNow();
  q.purge('1');
  assert.deepEqual(q.stats('1'), { on: false, queued: 0, held: 0, skipped: 0, notime: 0 });
  assert.ok(!fs.existsSync(path.join(dir, 'crm-queue.bin')));
  q.enable('1');
  assert.equal(q.add('1', { mid: 'a', peer: '8613800000000', at: T0 + 1, text: 'hi' }), true, '去重表也删了');
});

await test('文件坏了：备份后从空队列开始', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'crm-queue.bin'), 'garbage');
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  assert.deepEqual(q.enabledIds(), []);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('crm-queue.bin.bad-')));
});

await test('系统还不能加密（safeStorage 没准备好）：队列文件不动、不覆盖，能加密了再读', async () => {
  const dir = tmp();
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  q.add('1', { mid: '3EB0KEEP1', peer: '447700900123', at: T0 + 1, text: 'keep me' });
  q.saveNow();
  const before = fs.readFileSync(path.join(dir, 'crm-queue.bin'));
  let ready = false;
  const late = { ...safe(), isEncryptionAvailable: () => ready };
  const q2 = new CrmQueue({ dir, safeStorage: late, now: () => T0, timers: noTimers });
  assert.deepEqual(q2.enabledIds(), []);
  q2.sweep();
  q2.saveNow();
  assert.deepEqual(fs.readdirSync(dir), ['crm-queue.bin'], '没改名成 .bad');
  assert.ok(fs.readFileSync(path.join(dir, 'crm-queue.bin')).equals(before), '没被空队列覆盖');
  ready = true;
  assert.equal(q2.stats('1').queued, 1, '能加密了就读出来');
  assert.equal(q2.peek('1')[0].text, 'keep me');
});

await test('解不开（钥匙环拒绝一次）：改名 .bad，之后再试最新的一个并回来；30 天后删；换了人登录时删', async () => {
  const dir = tmp();
  let now = T0;
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers });
  q.enable('1');
  q.add('1', { mid: '3EB0OLD1', peer: '447700900123', at: T0 + 1, text: 'held chat' });
  q.saveNow();
  let deny = true;
  const flaky = { ...safe(), decryptString: (b) => { if (deny) throw new Error('denied'); return safe().decryptString(b); } };
  const q2 = new CrmQueue({ dir, safeStorage: flaky, now: () => now, timers: noTimers });
  assert.deepEqual(q2.enabledIds(), []);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('crm-queue.bin.bad-')));
  // 这期间来了新消息
  q2.enable('1');
  q2.add('1', { mid: '3EB0NEW1', peer: '447700900123', at: now + 5, text: 'new chat' });
  deny = false;
  q2.sweep();
  assert.equal(q2.stats('1').queued, 1, '30 分钟内不再试');
  now += BAD_RETRY_MS;
  q2.sweep();
  assert.deepEqual(q2.peek('1').map((x) => x.text), ['held chat', 'new chat'], '解开了：并回来');
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.bad-')), '并回来以后删掉 .bad');
  assert.equal(q2.add('1', { mid: '3EB0OLD1', peer: '447700900123', at: T0 + 1, text: 'x' }), false, '去重表也并回来');
  // 一直解不开：30 天后删
  fs.writeFileSync(path.join(dir, `crm-queue.bin.bad-${now}`), 'garbage');
  now += BAD_RETRY_MS;
  q2.sweep();
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.bad-')), '30 天内留着');
  now += MAX_AGE_MS + 1;
  q2.sweep();
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.bad-')), '30 天后删');
  // 换了人登录：删
  fs.writeFileSync(path.join(dir, `crm-queue.bin.bad-${now}`), 'garbage');
  q2.dropBad();
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.bad-')));
});

await test('上限：去重表每个号 20000 条；超过 30 天的丢掉；总共约 400 MB', async () => {
  let now = T0;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => now, timers: noTimers });
  q.enable('1');
  assert.equal(MAX_SEEN, 20000);
  assert.equal(MAX_AGE_MS, 30 * 24 * 3600 * 1000);
  assert.equal(MAX_BYTES, 400 * 1024 * 1024, '整个文件要一次写成一个字符串：远低于 V8 的字符串上限');
  for (let i = 0; i < MAX_SEEN + 50; i += 1) q.add('1', { mid: `m${i}`, peer: '8613800000000', at: T0 + i, text: 'x' });
  assert.equal(q.load().get('1').seen.size, MAX_SEEN);
  assert.equal(q.add('1', { mid: 'm0', peer: '8613800000000', at: T0 + 1, text: 'x' }), true, '最早的去重记录被挤掉');
  now = T0 + 29 * 24 * 3600 * 1000;
  q.sweep();
  assert.equal(q.stats('1').queued, MAX_SEEN + 51, '29 天还留着');
  now = T0 + 31 * 24 * 3600 * 1000;
  q.add('1', { mid: 'new', peer: '8613800000000', at: now, text: 'new' });
  q.sweep();
  assert.equal(q.stats('1').queued, 1);
});

await test('超过大小上限：先丢最早的 held（等建档的），没有了再丢最早的待发；记下丢了几条；写盘照常', async () => {
  const dir = tmp();
  const errors = [];
  let now = T0;
  // 每条估算 3 * 100 + 100 = 400 字节；上限 4000 = 10 条
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers, maxBytes: 4000, onError: (e) => errors.push(e.message) });
  q.enable('1');
  q.enable('2');
  const add = (acc, i) => q.add(acc, { mid: `3EB0CAP${acc}${i}`, peer: '447700900123', at: T0 + i, text: 'x'.repeat(100) });
  for (let i = 0; i < 4; i += 1) add('1', i);
  q.settle('1', q.peek('1').map((x) => ({ h: x.h, status: 'held' })));
  for (let i = 10; i < 16; i += 1) add('2', i);
  assert.deepEqual([q.stats('1').held, q.stats('2').queued], [4, 6]);
  add('1', 20);
  add('2', 21);
  assert.deepEqual([q.stats('1').held, q.stats('1').queued, q.stats('2').queued], [2, 1, 7], '先丢最早的两条 held，新的待发都在');
  assert.equal(q.dropped.n, 2);
  assert.ok(errors.length >= 1 && errors.every((m) => /^本机队列太大，丢掉最早的 \d+ 条$/.test(m)), '记日志（只有条数）');
  for (let i = 30; i < 33; i += 1) add('2', i);
  assert.deepEqual([q.stats('1').held, q.stats('1').queued + q.stats('2').queued], [0, 10], 'held 丢完了再丢最早的待发');
  assert.equal(q.peek('2')[0].k, '3EB0CAP211', '丢的是所有号里最早的一条（3EB0CAP210）');
  q.saveNow();
  const q2 = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers, maxBytes: 4000 });
  assert.equal(q2.stats('2').queued, 9);
  // 传掉一些、回到上限以下：丢了多少那句话不再显示
  assert.ok(q.dropped.n > 0);
  q.ack('2', q.peek('2', 3).map((x) => x.h));
  q.sweep();
  assert.deepEqual(q.dropped, { n: 0, at: 0 });
});

// ---- 轻量号 ----
const msg = (over = {}) => ({ key: { remoteJid: '8613800000000@s.whatsapp.net', id: 'ID1', fromMe: false, ...(over.key || {}) }, messageTimestamp: (T0 + 60000) / 1000, message: { conversation: '你好' }, ...over, ...(over.key ? { key: { remoteJid: '8613800000000@s.whatsapp.net', id: 'ID1', fromMe: false, ...over.key } } : {}) });

await test('轻量号：单聊文字收；群、广播、开关之前的不收', async () => {
  assert.deepEqual(await crmItem(msg(), T0), { item: { mid: 'ID1', peer: '8613800000000', out: false, at: T0 + 60000, text: '你好' } });
  assert.equal(await crmItem(msg({ key: { remoteJid: '1203630@g.us' } }), T0), null);
  assert.equal(await crmItem(msg({ key: { remoteJid: 'status@broadcast' } }), T0), null);
  assert.equal(await crmItem(msg({ messageTimestamp: (T0 - 1000) / 1000 }), T0), null);
  assert.equal(await crmItem(msg(), 0), null, '没开同步');
  assert.equal((await crmItem(msg({ key: { fromMe: true } }), T0)).item.out, true);
});

await test('轻量号 @lid：用 remoteJidAlt 或 lid 映射找号码，找不到就跳过计数', async () => {
  const lid = { remoteJid: '123456789012345@lid' };
  assert.equal((await crmItem(msg({ key: { ...lid, remoteJidAlt: '8613911112222@s.whatsapp.net' } }), T0)).item.peer, '8613911112222');
  assert.equal((await crmItem(msg({ key: lid }), T0, async () => '8613933334444:0@s.whatsapp.net')).item.peer, '8613933334444');
  assert.deepEqual(await crmItem(msg({ key: lid }), T0, async () => null), { skip: 'nonumber' });
  assert.deepEqual(await crmItem(msg({ key: lid }), T0, async () => { throw new Error('x'); }), { skip: 'nonumber' });
});

await test('轻量号：拆开限时 / 一次性消息；表情回应、撤回、投票不收；图片记占位', async () => {
  assert.equal(textOf({ ephemeralMessage: { message: { extendedTextMessage: { text: '限时' } } } }), '限时');
  assert.equal(textOf({ viewOnceMessageV2: { message: { imageMessage: { caption: '看一次' } } } }), '[图片] 看一次');
  assert.equal(textOf({ reactionMessage: { text: '👍' } }), null);
  assert.equal(textOf({ protocolMessage: { type: 0 } }), null);
  assert.equal(textOf({ pollCreationMessageV3: { name: 'x' } }), null);
  assert.equal(textOf({ audioMessage: {}, messageContextInfo: {} }), '[语音]');
  assert.equal(await crmItem(msg({ message: { reactionMessage: { text: '👍' } } }), T0), null);
});

// ---- 网页版 ----
await test('网页版：时间只取数字，名字不带出来；日月拿不准时取不晚于现在的', async () => {
  const p = parsePre('[10:31, 2026/10/24] 张三: ');
  assert.deepEqual(p, { y: 2026, mo: 10, d: 24, h: 10, mi: 31, ambig: false, at: new Date(2026, 9, 24, 10, 31).getTime(), altAt: null });
  assert.ok(!JSON.stringify(p).includes('张三'));
  assert.equal(parsePre('[下午3:05, 2026/10/24] x: ').h, 15);
  assert.equal(parsePre('[3:05 PM, 10/24/2026] x: ').d, 24);
  assert.equal(parsePre('没有时间'), null);
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const amb = timeOf(parsePre('[09:00, 10/11/2026] x: '), now); // 11 月 10 日在将来，取 10 月 11 日
  assert.equal(amb.at, new Date(2026, 9, 11, 9, 0).getTime());
  assert.equal(amb.approx, true);
  assert.equal(timeOf(null, now), null, '没有时间不能用读取时刻补造');
  assert.equal(parsePre('[09:00, 2026/2/30] x: '), null, '不存在的日期不能进位');
});

await test('网页版：@c.us 收，@lid 跳过计数，群不收，开关之前的不收', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const r = webItem({ id: 'false_8613800000000@c.us_3EB0AAA', out: false, text: '在吗', t }, since, now);
  assert.deepEqual(r.item, { mid: 'false_8613800000000@c.us_3EB0AAA', peer: '8613800000000', out: false, at: new Date(2026, 9, 24, 11, 0).getTime(), approx: false, text: '在吗' });
  assert.equal(webItem({ id: 'true_8613800000000@c.us_3EB0BBB', text: '', t }, since, now).item.text, '[非文字消息]');
  assert.deepEqual(webItem({ id: 'true_8613800000000@c.us_3EB0BBB', text: '', t: null }, since, now), { skip: 'notime' });
  assert.deepEqual(webItem({ id: 'false_99887766@lid_3EB0CCC', text: 'x', t }, since, now), { skip: 'nonumber' });
  assert.equal(webItem({ id: 'false_120363@g.us_3EB0DDD_861@c.us', text: 'x', t }, since, now), null);
  assert.equal(webItem({ id: 'false_8613800000000@c.us_3EB0EEE', text: 'x', t: parsePre('[09:00, 2026/10/24] x: ') }, since, now), null);
});

await test('网页版：无时间的消息始终跳过，滚动加载的历史不能当作新消息', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const reader = new WebReader();
  const old = [1, 2, 3].map((i) => ({ id: `false_8613800000000@c.us_OLD${i}`, text: i === 2 ? '' : `旧消息${i}`, t: null }));
  const a = reader.collect('5', old, since, now);
  assert.deepEqual(a, { items: [], nonumber: 0, notime: 3 }, '第一次读到的对话：读不出时间的都算旧的');
  const b = reader.collect('5', old, since, now + 15000);
  assert.deepEqual(b, { items: [], nonumber: 0, notime: 0 }, '再读一次不重复计数');
  const c = reader.collect('5', [...old, { id: 'false_8613800000000@c.us_NEW1', text: '', t: null }], since, now + 30000);
  assert.equal(c.items.length, 0);
  assert.equal(c.notime, 1, '后续出现的无时间消息也不采集');
  const scroll = reader.collect('5', [{ id: 'false_8613800000000@c.us_OLDER_SCROLL', text: '旧内容', t: null }], since, now + 45000);
  assert.equal(scroll.items.length, 0, '滚动回历史记录不能绕过采集开始时间');
  // 有时间的消息第一次读到也照常按时间判断
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const d = reader.collect('5', [{ id: 'false_8613811112222@c.us_T1', text: '新', t }, { id: 'false_77@lid_L1', text: 'x', t }], since, now);
  assert.equal(d.items.length, 1);
  assert.equal(d.nonumber, 1);
  assert.equal(reader.collect('5', [{ id: 'false_77@lid_L1', text: 'x', t }], since, now).nonumber, 0, '@lid 只算一次');
  reader.forget('5');
  assert.equal(reader.chats.size, 0);
});

await test('网页版：读过的对话最多记 200 个，最久没读到的先丢，常读的一直在', async () => {
  const now = Date.now();
  const reader = new WebReader();
  const read = (i) => reader.collect('5', [{ id: `false_${i}@lid_M${i}`, text: 'x', t: null }], 0, now);
  read('often');
  for (let i = 0; i < 1000; i += 1) { read(i); if (i % 50 === 0) read('often'); }
  assert.equal(reader.chats.size, 200);
  assert.equal(read('often').notime, 0, '常读的对话还记着，不重复计数');
  assert.equal(read(999).notime, 0, '最近的还记着');
  assert.equal(read(0).notime, 1, '最久的已经丢了');
});

await test('第 2 步：号码只收 8～15 位；记下 WhatsApp 消息编号；文字按字符截断', async () => {
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  assert.equal(q.add('1', { mid: 'a1', peer: '1234567', at: T0, text: 'x' }), false);
  assert.equal(q.add('1', { mid: 'a2', peer: '1234567890123456', at: T0, text: 'x' }), false);
  assert.equal(q.add('1', { mid: 'a3', peer: '0447700900123', at: T0, text: 'x' }), false, '以 0 开头的来财不收，只计数');
  assert.equal(q.add('1', { mid: 'false_447700900123@c.us_3EB0ABCDEF', peer: '447700900123', at: T0, text: '😀'.repeat(5000) }), true);
  assert.equal(q.add('1', { mid: '3EB0LITE01', peer: '447700900123', at: T0, text: 'x' }), true);
  const [w, l] = q.peek('1');
  assert.equal(w.k, '3EB0ABCDEF', '网页版取最后一段');
  assert.equal(l.k, '3EB0LITE01', '轻量版就是 key.id');
  assert.equal(Array.from(w.text).length, 4000);
  assert.equal(keyIdOf('true_8613800000000@c.us_3EB0X1Y2Z3'), '3EB0X1Y2Z3');
  assert.equal(keyIdOf('../bad'), '');
  assert.equal(q.stats('1').skipped, 3);
});

await test('对方的 WhatsApp 名字：去掉空白、最多 100 字；像号码的不要；写盘加密', async () => {
  assert.equal(cleanName('  Emma   Schulz '), 'Emma Schulz');
  assert.equal(cleanName('+49 151 1234 5678'), '');
  assert.equal(cleanName(''), '');
  assert.equal(cleanName(42), '');
  assert.equal(Array.from(cleanName('名'.repeat(300))).length, 100);
  const dir = tmp();
  const q = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  q.add('1', { mid: 'NAME01', peer: '447700900123', at: T0, text: 'hi', name: 'Oliver Brown' });
  q.add('1', { mid: 'NAME02', peer: '447700900123', at: T0, text: 'hi', name: '+44 7700 900123' });
  const [a, b] = q.peek('1');
  assert.equal(a.name, 'Oliver Brown');
  assert.equal(b.name, undefined);
  q.saveNow();
  assert.ok(!fs.readFileSync(path.join(dir, 'crm-queue.bin')).includes(Buffer.from('Oliver')));
  assert.deepEqual(pickBatch([a])[0].item, { k: 'NAME01', peer: '447700900123', out: false, at: T0, approx: false, text: 'hi', name: 'Oliver Brown' });
  assert.equal('name' in pickBatch([b])[0].item, false, '没有名字就不带这个字段');
});

await test('网页版：对话标题作为对方名字带进每一条', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const r = new WebReader().collect('5', [{ id: 'false_447700900123@c.us_3EB0N1', text: 'hello', t }], since, now, 'Oliver Brown');
  assert.equal(r.items[0].name, 'Oliver Brown');
  assert.equal(webItem({ id: 'false_447700900123@c.us_3EB0N2', text: 'x', t }, since, now).item.name, undefined);
});

await test('网页版新编号（没有 true_/false_ 前缀）：方向照旧，号码用查到的，查不到计数，群不收', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const t = parsePre('[11:00, 2026/10/24] x: ');
  // readOpenChat 把新版编号补成 "<方向>_chat:<标题>_<原编号>"；没有 data-id 时是 "_h<内容哈希>.<序号>"
  const msgs = [
    { id: 'false_chat:Anna Müller_3EB0AA', out: false, text: 'Guten Morgen, ist das Paket schon unterwegs?', t },
    { id: 'true_chat:Anna Müller_3EB0BB', out: true, text: 'Ja, heute verschickt.', t },
    { id: 'false_chat:Anna Müller_h1x2y3z.1', out: false, text: 'Danke!', t },
  ];
  const peer = { chat: '', title: 'Anna Müller', group: false, digits: '4915112345678' };
  const r = new WebReader().collect('5', msgs, since, now, 'Anna Müller', peer);
  assert.deepEqual(r.items.map((x) => [x.peer, x.out, x.text, x.name]), [
    ['4915112345678', false, 'Guten Morgen, ist das Paket schon unterwegs?', 'Anna Müller'],
    ['4915112345678', true, 'Ja, heute verschickt.', 'Anna Müller'],
    ['4915112345678', false, 'Danke!', 'Anna Müller'],
  ], '新版编号的单聊要收，方向看前缀');
  assert.equal(r.nonumber, 0);
  // 页面上的原编号（没有前缀）直接给进来：方向看 readOpenChat 认出的 out
  assert.equal(webItem({ id: '3EB0CC', out: true, text: 'x', t }, since, now, 'Anna Müller', peer).item.out, true);
  assert.equal(webItem({ id: '3EB0CC', text: 'x', t }, since, now, 'Anna Müller', peer), null, '没有前缀又认不出方向：不收');
  // 查不到号码：跳过计数，不能没有号码也不能用错号码
  const miss = new WebReader().collect('5', msgs, since, now, 'Anna Müller', { ...peer, digits: '' });
  assert.deepEqual(miss, { items: [], nonumber: 3, notime: 0 });
  assert.deepEqual(new WebReader().collect('5', msgs, since, now, 'Anna Müller'), { items: [], nonumber: 3, notime: 0 }, '没给号码：计数');
  // 号码是别的对话的（标题对不上、或者页面认得出对话编号）：不用
  assert.deepEqual(webItem(msgs[0], since, now, 'Anna Müller', { ...peer, title: 'Hans Becker' }), { skip: 'nonumber' });
  assert.deepEqual(webItem(msgs[0], since, now, 'Hans Becker', { ...peer, title: 'Hans Becker' }), { skip: 'nonumber' });
  assert.deepEqual(webItem(msgs[0], since, now, 'Anna Müller', { ...peer, chat: '447700900123@c.us' }), { skip: 'nonumber' });
  assert.deepEqual(webItem(msgs[0], since, now, 'Anna Müller', { ...peer, digits: '12ab' }), { skip: 'nonumber' });
  // 群（几个人在说话）：不收、不计数
  assert.deepEqual(new WebReader().collect('5', msgs, since, now, 'Anna Müller', { ...peer, group: true }), { items: [], nonumber: 0, notime: 0 });
  // 旧格式照旧；@s.whatsapp.net 也认
  assert.equal(webItem({ id: 'true_447700900123@s.whatsapp.net_3EB0DD', text: 'x', t }, since, now).item.peer, '447700900123');
  assert.equal(webItem({ id: 'false_447700900123@c.us_3EB0EE', text: 'x', t }, since, now, 'Oliver', { chat: '447700900123@c.us', digits: '4915112345678' }).item.peer, '447700900123', '编号里有号码就用编号的');
  assert.equal(phoneOfChat('447700900123@c.us'), '447700900123');
  assert.equal(phoneOfChat('123456789012345@lid'), '');
});

await test('网页版 @lid 对话：查到号码就收，查不到计数；号码只用在同一个对话上', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const lid = '123456789012345@lid';
  const msgs = [{ id: `false_${lid}_3EB0L1`, text: 'Can you send the PI?', t }, { id: `true_${lid}_3EB0L2`, text: 'Sure, today.', t }];
  const ok = new WebReader().collect('5', msgs, since, now, 'Lena Weber', { chat: lid, title: 'Lena Weber', group: false, digits: '447700900123' });
  assert.deepEqual(ok.items.map((x) => [x.mid, x.peer, x.out]), [[`false_${lid}_3EB0L1`, '447700900123', false], [`true_${lid}_3EB0L2`, '447700900123', true]]);
  assert.equal(ok.nonumber, 0);
  const reader = new WebReader();
  assert.deepEqual(reader.collect('5', msgs, since, now, 'Lena Weber', { chat: lid, title: 'Lena Weber', group: false, digits: '' }), { items: [], nonumber: 2, notime: 0 }, '查不到：计数');
  // 后来查到了：同样的消息照常收（跳过只是计数，不记成已处理）
  assert.equal(reader.collect('5', msgs, since, now, 'Lena Weber', { chat: lid, title: 'Lena Weber', group: false, digits: '447700900123' }).items.length, 2);
  assert.deepEqual(webItem(msgs[0], since, now, 'Lena Weber', { chat: '999999999999999@lid', digits: '447700900123' }), { skip: 'nonumber' }, '别的对话的号码不能用');

  // webPeerNumber：编号里有号码不查；群不查；@lid 查 WhatsApp 本地数据，查到的记住
  let asks = 0;
  const wc = (pn) => ({ isDestroyed: () => false, isLoading: () => false, executeJavaScriptInIsolatedWorld: async () => { asks += 1; return { pn, why: pn ? 'lid:contact' : 'notfound', stores: [] }; } });
  assert.equal(await webPeerNumber(wc('447700900123'), 'w1', { chat: '4915112345678@c.us', title: 'Lena' }), '4915112345678');
  assert.equal(await webPeerNumber(wc('447700900123'), 'w1', { chat: '120363012345678901@g.us', title: 'Team DACH' }), '');
  assert.equal(await webPeerNumber(wc('447700900123'), 'w1', { chat: '', title: '+44 7700 900123' }), '447700900123', '标题就是号码');
  assert.equal(asks, 0);
  assert.equal(await webPeerNumber(wc('447700900123'), 'w1', { chat: lid, title: 'Lena Weber' }), '447700900123');
  assert.equal(await webPeerNumber(wc('447700900123'), 'w1', { chat: lid, title: 'Lena Weber' }), '447700900123');
  assert.equal(asks, 1, '查到的号码记一会儿');
  assert.equal(await webPeerNumber(wc(''), 'w1', { chat: '555555555555555@lid', title: 'Nina Weber' }), '');
  // 新版页面认不出对话编号：只有断定是单聊才按标题找联系人
  assert.equal(await webPeerNumber(wc('4915112345678'), 'w1', { chat: '', title: 'Anna Müller', oneToOne: true }), '4915112345678');
  const n = asks;
  assert.equal(await webPeerNumber(wc('4915112345678'), 'w1', { chat: '', title: 'ACME GmbH', oneToOne: false }), '', '可能是群：不按名字找');
  assert.equal(await webPeerNumber(wc('4915112345678'), 'w1', { chat: '', title: 'ACME GmbH' }), '', '没说是单聊：不按名字找');
  assert.equal(asks, n, '没去查');
  assert.equal(await webPeerNumber(wc(''), 'w1', { chat: '', title: '+49 151 12345678', oneToOne: false }), '4915112345678', '标题就是号码照样用');
  assert.equal(await webPeerNumber(wc('12'), 'w1', { chat: '666666666666666@lid', title: 'Paul' }), '', '不像号码的不用');
  assert.equal(await webPeerNumber({ isDestroyed: () => false, isLoading: () => false, executeJavaScriptInIsolatedWorld: async () => { throw new Error('x'); } }, 'w1', { chat: '777777777777777@lid', title: 'Eva' }), '');
});

await test('网页版新编号：同名的群（只有一个不是标题的人说过话）不能记到同名联系人的号码上', async () => {
  const now = new Date(2026, 9, 24, 12, 0).getTime();
  const since = new Date(2026, 9, 24, 10, 0).getTime();
  const t = parsePre('[11:00, 2026/10/24] x: ');
  // readOpenChat：群 "ACME GmbH"，最近 50 条里只有 Lena Weber 说过话 → group false，但 oneToOne false
  const r = { ok: true, title: 'ACME GmbH', chat: '', group: false, oneToOne: false, msgs: [
    { id: 'false_chat:ACME GmbH_3EB0G1', out: false, text: 'Invoice attached', t },
    { id: 'true_chat:ACME GmbH_3EB0G2', out: true, text: 'Thanks', t },
  ] };
  let asks = 0;
  // WhatsApp 的联系人表里正好有一个同名联系人 "ACME GmbH"
  const wc = { isDestroyed: () => false, isLoading: () => false, executeJavaScriptInIsolatedWorld: async () => { asks += 1; return { pn: '4915112345678', why: 'name', stores: [] }; } };
  const peer = { chat: r.chat, title: r.title, group: r.group, digits: '' };
  peer.digits = await webPeerNumber(wc, 'g1', { ...peer, oneToOne: r.oneToOne });
  const got = new WebReader().collect('g1', r.msgs, since, now, r.title, peer);
  assert.deepEqual(got, { items: [], nonumber: 2, notime: 0 }, '跳过计数，不出条目');
  assert.equal(asks, 0, '不按名字去查');
});

await test('网页版每个对话读最后 50 条，@lid 和新版编号按对话查号码', async () => {
  assert.equal(MAX_MSGS_LIMIT, 50);
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const fn = main.slice(main.indexOf('async function crmReadWeb'), main.indexOf('const crmWebReader'));
  assert.ok(fn.includes('readOpenChat(wc, { max: waPage.MAX_MSGS_LIMIT, pic: looking })'), '读 50 条，正在看的号另外带回头像地址');
  assert.ok(fn.includes('webPeerNumber(wc, acc.id, peer)') && fn.includes('crmWeb.collectRead('), '查号码、收进队列都经 collectRead');
  // collectRead：编号里没有号码时查这个对话的号码，带上是不是单聊；查到的号码交给 WebReader
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => t.at - 3600000, timers: noTimers });
  q.enable('l1');
  const r = { ok: true, title: 'Lena Weber', chat: '123456789012345@lid', group: false, oneToOne: true,
    msgs: [{ id: 'false_123456789012345@lid_3EB0L1', out: false, text: 'Hi there', t }] };
  const asked = [];
  const got = await collectRead({ accId: 'l1', r, reader: new WebReader(), queue: q, now: () => t.at + 60000, peerNumber: async (p) => { asked.push(p); return '4915123456789'; } });
  assert.deepEqual(asked, [{ chat: r.chat, title: r.title, group: false, digits: '', oneToOne: true }], '查这个对话的号码，带上是不是单聊');
  assert.equal(got.n, 1);
  assert.deepEqual(q.load().get('l1').items.map((x) => [x.peer, x.text]), [['4915123456789', 'Hi there']], '号码交给 WebReader');
  // 编号里有号码不查；查完号码时采集关了不收
  const asked2 = [];
  const r2 = { ...r, chat: '447700900123@c.us', msgs: [{ id: 'false_447700900123@c.us_3EB0L2', out: false, text: 'Yo', t }] };
  const off = await collectRead({ accId: 'l1', r: r2, reader: new WebReader(), queue: q, now: () => t.at + 60000, peerNumber: async (p) => { asked2.push(p); return ''; }, still: () => false });
  assert.equal(asked2.length, 0, '编号里有号码不查');
  assert.equal(off.n, 0, '采集关了不收');
});

await test('网页版同一个私聊里手机号编号和隐私编号混在一起：核对过（pair）两边都记到号码下，pair 对不上的隐私编号照旧跳过', async () => {
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => t.at - 3600000, timers: noTimers });
  q.enable('m1');
  const pair = { pn: '4915123456789', lid: '123456789012345@lid' };
  const msgs = [
    { id: 'false_4915123456789@c.us_3EB0M1', out: false, text: 'Old question', t },
    { id: 'true_123456789012345@lid_3EB0M2', out: true, text: 'New answer', t },
  ];
  const r = { ok: true, title: 'Lena Weber', chat: '4915123456789@c.us', group: false, oneToOne: true, pair, msgs };
  const asked = [];
  const got = await collectRead({ accId: 'm1', r, reader: new WebReader(), queue: q, now: () => t.at + 60000, peerNumber: async (p) => { asked.push(p); return ''; } });
  assert.equal(asked.length, 0, '对话编号是手机号的：不再查');
  assert.equal(got.n, 2);
  assert.deepEqual(q.load().get('m1').items.map((x) => [x.peer, x.out]), [['4915123456789', false], ['4915123456789', true]], '进了队列');
  assert.deepEqual(got.got.items.map((x) => [x.mid, x.peer, x.out]), [
    ['false_4915123456789@c.us_3EB0M1', '4915123456789', false],
    ['true_123456789012345@lid_3EB0M2', '4915123456789', true],
  ], '两边都记到号码下，消息编号不改');
  // pair 是另一个隐私编号的：这条 @lid 消息没有号码
  const q2 = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => t.at - 3600000, timers: noTimers });
  q2.enable('m2');
  const other = await collectRead({ accId: 'm2', r: { ...r, pair: { pn: pair.pn, lid: '999999999999999@lid' } }, reader: new WebReader(), queue: q2, now: () => t.at + 60000 });
  assert.equal(other.n, 1);
  assert.equal(other.got.nonumber, 1, '隐私编号对不上：跳过计数');
  assert.deepEqual(other.got.items.map((x) => [x.mid, x.peer]), [['false_4915123456789@c.us_3EB0M1', '4915123456789']]);
  // 没有 pair：照旧跳过
  assert.deepEqual(webItem(msgs[1], t.at - 1, t.at + 60000, 'Lena Weber', { chat: r.chat, title: r.title, digits: '' }), { skip: 'nonumber' });
  // pair 和对话编号对不上（不是 readOpenChat 放行的样子）：不用
  assert.deepEqual(webItem(msgs[1], t.at - 1, t.at + 60000, 'Lena Weber', { chat: '', title: r.title, digits: '', pair }), { skip: 'nonumber' });
});

await test('网页版后台号也读打开着的对话：正在看的 15 秒，别的号和窗口藏起来时 60 秒，切换时两边各读一次', async () => {
  assert.equal(READ_LOOKING_MS, 15000);
  assert.equal(READ_BG_MS, 60000);
  const now = T0;
  const last = new Map([['a', now - 15000], ['b', now - 30000], ['c', now - 60000]]);
  assert.deepEqual(dueReads(['a', 'b', 'c', 'd'], 'a', last, now), ['a', 'c', 'd'], '正在看的满 15 秒、后台满 60 秒、没读过的马上读');
  assert.deepEqual(dueReads(['a', 'b', 'c'], null, last, now), ['c'], '没有在看的号：都按 60 秒');
  assert.deepEqual(dueReads(['a'], 'a', new Map([['a', now - 14200]]), now), ['a'], '定时器差几百毫秒也算到了');
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const tick = main.slice(main.indexOf('crmTimer = setInterval('), main.indexOf('}, CRM_READ_MS);'));
  assert.ok(/accounts\.filter\(\(acc\) => !isLite\(acc\) && views\.has\(acc\.id\)\)/.test(tick) && /crmWeb\.dueReads\(ids, crmLookingId\(\), crmReadAt, Date\.now\(\)\)/.test(tick), '每 15 秒一轮看所有网页号');
  // 跑 main.js 里真的 crmReadWeb：后台号、窗口最小化时照样读，读到的进队列；同一个号不并发；页面卡住超时放开
  const waPage = require('../src/wa-page.js');
  const crmWebMod = require('../src/crm/web.js');
  const { withTimeout } = require('../src/unreplied.js');
  const t = parsePre('[11:00, 2026/10/24] x: ');
  const at = t.at;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => at - 3600000, timers: noTimers });
  q.enable('w1'); q.enable('w2');
  const chats = {
    w1: { ok: true, title: 'Oliver Brown', chat: '447700900123@c.us', group: false, oneToOne: true, msgs: [{ id: 'false_447700900123@c.us_3EB0W1', out: false, text: 'Any update?', t }] },
    w2: { ok: true, title: 'Anna Müller', chat: '4915112345678@c.us', group: false, oneToOne: true, msgs: [{ id: 'false_4915112345678@c.us_3EB0W2', out: false, text: 'Hallo', t }] },
  };
  let hang = null;
  let snapHang = null;
  const heads = []; // 交给客户头像的
  const reads = [];
  const dones = [];
  // 切走前存下的几份（wa-page.js 的 takeChatSnaps）：w1 上回过 Oliver、马上切走了
  const snaps = { w1: [{ ok: true, title: 'Oliver Brown', chat: '447700900123@c.us', group: false, oneToOne: true, msgs: [{ id: 'true_447700900123@c.us_3EB0W9', out: true, text: 'Shipped today', t }] }] };
  const fakeWc = (id) => ({ id, isDestroyed: () => false, isLoading: () => false, getURL: () => 'https://web.whatsapp.com/' });
  const views = new Map([['w1', { webContents: fakeWc('w1') }], ['w2', { webContents: fakeWc('w2') }]]);
  const accs = [{ id: 'w1' }, { id: 'w2' }];
  const logs = [];
  const ctx = {
    findAcc: (id) => accs.find((a) => a.id === id), crmOn: (a) => !!a, isLite: () => false, problems: new Map(), views, pendingLoad: new Set(),
    isWhatsAppUrl: (u) => u.startsWith('https://web.whatsapp.com'), withTimeout, crmWeb: crmWebMod, crmQueue: q, crmWebReader: new WebReader(),
    webPeerNumber: async () => '', webImagesWant: () => {}, CRM_READ_STEP_MS: 50, Date, Set, Map, console: { log: (l) => logs.push(l) },
    waPage: { MAX_MSGS_LIMIT: waPage.MAX_MSGS_LIMIT, readOpenChat: (wc, o) => { reads.push(wc.id); if (chats[wc.id].pic !== undefined && !o.pic) throw new Error('后台号不该读头像'); return hang && hang.id === wc.id ? hang.p : Promise.resolve(chats[wc.id]); },
      takeChatSnaps: (wc) => (snapHang && snapHang.id === wc.id ? snapHang.p : Promise.resolve({ reads: (snaps[wc.id] || []).slice(), done: () => { dones.push(wc.id); snaps[wc.id] = []; } })) },
    avatars: { see: (...a) => heads.push(['see', ...a]), miss: (id) => heads.push(['miss', id]) },
    page: 'account', locked: false, activeId: 'w1', win: { isVisible: () => true, isMinimized: () => true },
  };
  const code = main.slice(main.indexOf('// 网页版号：每个号读各自打开着的那个对话'), main.indexOf('// 每个对话读到过哪些消息（只在内存里）'));
  const run = vm.runInNewContext(`${code}\n({ crmReadWeb, crmReadAt, crmLookingId });`, ctx);
  assert.equal(run.crmLookingId(), null, '窗口最小化：没有在看的号');
  ctx.win.isMinimized = () => false;
  assert.equal(run.crmLookingId(), 'w1');
  ctx.locked = true;
  assert.equal(run.crmLookingId(), null, '锁着：没有在看的号');
  await run.crmReadWeb('w2');
  assert.deepEqual(q.load().get('w2').items.map((x) => x.text), ['Hallo'], '锁着、不是当前号也读，进队列');
  assert.ok(logs.some((l) => /^CRM 后台读到 w2: 1 条进队列$/.test(l)), '日志只记号和条数');
  assert.ok(!logs.join('').includes('Hallo') && !logs.join('').includes('4915112345678'), '日志里没有内容和号码');
  // 页面卡住：第二次不并发，超时后放开
  let release;
  hang = { id: 'w1', p: new Promise((r) => { release = r; }) };
  const p1 = run.crmReadWeb('w1');
  await run.crmReadWeb('w1');
  await new Promise((r) => setImmediate(r)); // 第一次先取存下的几份再读页面：等它走到读页面那一步
  assert.deepEqual(reads.filter((x) => x === 'w1'), ['w1'], '上一次没读完不再读');
  await p1;
  hang = null;
  release(chats.w1);
  await run.crmReadWeb('w1');
  assert.deepEqual(q.load().get('w1').items.map((x) => x.text).sort(), ['Any update?', 'Shipped today'], '超时放开以后照常读；切走前存下的那份也收进队列');
  assert.ok(dones.includes('w1') && !snaps.w1.length, '收进队列以后确认那几份');
  // 取存下的几份超时：不确认，下次再给
  snaps.w1 = [{ ...chats.w1, msgs: [{ id: 'true_447700900123@c.us_3EB0WA', out: true, text: 'Tracking attached', t }] }];
  let snapRelease;
  snapHang = { id: 'w1', p: new Promise((r) => { snapRelease = r; }) };
  const doneN = dones.length;
  await run.crmReadWeb('w1');
  assert.equal(dones.length, doneN, '超时没确认');
  snapHang = null;
  snapRelease({ reads: [], done: () => dones.push('late') });
  await run.crmReadWeb('w1');
  assert.ok(q.load().get('w1').items.some((x) => x.text === 'Tracking attached') && dones.at(-1) === 'w1', '下次再取到并确认');
  // 客户头像：只给正在看的号、打开着的那个对话（w1 存下的 Oliver 那份不给）；锁着、后台号、读到一半切走了都不给
  assert.ok(heads.every((h) => h[0] === 'miss'), '锁着时一次都不给');
  ctx.locked = false;
  heads.length = 0;
  chats.w1 = { ...chats.w1, title: 'Emma Schneider', chat: '4915111111111@c.us', msgs: [{ id: 'false_4915111111111@c.us_3EB0WB', out: false, text: 'Hallo', t }], pic: 'https://media.cdn.whatsapp.net/v/a.jpg' };
  snaps.w1 = [{ ok: true, title: 'Oliver Brown', chat: '447700900123@c.us', group: false, oneToOne: true, msgs: [{ id: 'true_447700900123@c.us_3EB0WC', out: true, text: 'Bye', t }] }];
  await run.crmReadWeb('w1');
  await run.crmReadWeb('w2');
  assert.deepEqual(heads, [['see', 'w1', '4915111111111', chats.w1.pic], ['miss', 'w2']], '只给打开着的对话，后台号不给');
  heads.length = 0;
  const left = run.crmReadWeb('w1');
  ctx.activeId = 'w2';
  await left;
  assert.deepEqual(heads, [['miss', 'w1']], '读的时候切走了不给');
  ctx.activeId = 'w1';
  chats.w1 = { ...chats.w1, oneToOne: false };
  heads.length = 0;
  await run.crmReadWeb('w1');
  assert.deepEqual(heads, [['see', 'w1', '', chats.w1.pic]], '断定不了是单聊：不给号码');
  // 页面不在 WhatsApp 上（主进程卡过后停在空地址）、还在加载：不读
  const n = reads.length;
  views.get('w2').webContents.getURL = () => 'about:blank';
  await run.crmReadWeb('w2');
  ctx.pendingLoad.add('w1');
  await run.crmReadWeb('w1');
  assert.equal(reads.length, n, '不在 WhatsApp 页面、没加载好不读');
  const act = main.slice(main.indexOf('function activate('), main.indexOf('function focusActive'));
  assert.ok(/crmReadWeb\(activeId\); \/\/ 切走前/.test(act) && /setTimeout\(\(\) => crmReadWeb\(id\), CRM_SWITCH_READ_MS\)/.test(act), '切走的马上读，切回的 1 秒后读');
});

await test('轻量号补传：本机缓存里 30 天内的单聊，@lid 换成号码，群不要，名字带上；只补一次', async () => {
  const now = T0;
  const since = now - MAX_AGE_MS;
  const sec = (ms) => Math.floor(ms / 1000);
  const store = {
    msgs: new Map([
      ['447700900123@s.whatsapp.net', [
        { id: 'OLDMSG1', me: false, ts: sec(now - 40 * 24 * 3600 * 1000), text: '太早' },
        { id: 'BACKF1', me: false, ts: sec(now - 10 * 24 * 3600 * 1000), text: 'Need a quote' },
        { id: 'BACKF2', me: true, ts: sec(now - 9 * 24 * 3600 * 1000), text: '[暂不支持的消息，请在手机上查看]' },
        { id: 'BACKF3', me: false, ts: sec(now - 8 * 24 * 3600 * 1000), text: '[语音]', voice: 12 },
      ]],
      ['1203630@g.us', [{ id: 'GRPMSG1', me: false, ts: sec(now - 1000), text: '群消息' }]],
      ['123456789012345@lid', [{ id: 'LIDMSG1', me: false, ts: sec(now - 5000), text: 'lid 消息' }]],
      ['999999999999@lid', [{ id: 'LIDMSG2', me: false, ts: sec(now - 5000), text: '认不出' }]],
    ]),
    altPn: new Map([['123456789012345@lid', '4915123456789@s.whatsapp.net']]),
    nameOf: (jid) => ({ '447700900123@s.whatsapp.net': 'Oliver Brown', '123456789012345@lid': 'Lena Weber' }[jid] || ''),
  };
  const r = await backfillItems(store, since, async () => null);
  assert.equal(r.skipped, 1, '@lid 找不到号码的计数');
  assert.deepEqual(r.items.map((x) => [x.mid, x.peer, x.out, x.text, x.name]), [
    ['BACKF1', '447700900123', false, 'Need a quote', 'Oliver Brown'],
    ['BACKF2', '447700900123', true, '[其它消息]', 'Oliver Brown'],
    ['BACKF3', '447700900123', false, '[语音]', 'Oliver Brown'],
    ['LIDMSG1', '4915123456789', false, 'lid 消息', 'Lena Weber'],
  ]);
  // 进队列：比开始采集的时间早也收（只要在 30 天内）；同一条和实时采集的去重；只补一次
  let t = now;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => t, timers: noTimers });
  q.enable('1');
  assert.equal(q.needsBackfill('1'), true);
  assert.equal(q.add('1', { mid: 'LIVEMSG1', peer: '447700900123', at: now + 1, text: '新的' }), true);
  for (const item of r.items) assert.equal(q.add('1', item), false, '不是补传就按开始时间拦住');
  for (const item of r.items) assert.equal(q.add('1', item, { backfill: true }), true);
  assert.equal(q.add('1', r.items[0], { backfill: true }), false, '补传两次也去重');
  assert.equal(q.add('1', { mid: 'OLDMSG1', peer: '447700900123', at: now - 40 * 24 * 3600 * 1000, text: 'x' }, { backfill: true }), false, '30 天以前的不收');
  q.markBackfilled('1');
  assert.equal(q.needsBackfill('1'), false);
  assert.deepEqual(q.peek('1').map((x) => x.k), ['BACKF1', 'BACKF2', 'BACKF3', 'LIDMSG1', 'LIVEMSG1'], '补传的旧消息排在前面，先传');
  q.saveNow();
  const q2 = new CrmQueue({ dir: q.file.replace(/crm-queue\.bin$/, ''), safeStorage: safe(), now: () => t, timers: noTimers });
  assert.equal(q2.needsBackfill('1'), false, '标记写盘了');
  // 以前版本就在采集的号（文件里没有标记）：要补一次
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'crm-queue.bin'), safe().encryptString(JSON.stringify({ v: 1, accs: { 3: { since: T0 - 1000, items: [], seen: [], skipped: 0 } } })));
  const q3 = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  assert.equal(q3.needsBackfill('3'), true);
  assert.equal(q3.stats('3').held, 0, '旧文件没有 held 表也能读');
});

function fakeTeam(replies) {
  const calls = [];
  return { calls, enrolled: () => true, tokenPlain: () => 'tok',
    async post(p, body, token) {
      calls.push({ p, body, token });
      const r = replies.shift() || { status: 200, data: { ok: true } };
      if (r === 'throw') throw new Error('net');
      return r;
    } };
}
await test('第 2 步上传：后台回 200 才从本机删；503 暂停、断网、429 都留着', async () => {
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  for (let i = 0; i < 3; i += 1) q.add('1', { mid: `3EB0UP0${i}`, peer: '447700900123', at: T0 + i, text: `m${i}` });
  const accs = [{ id: '1', teamId: '00000000-0000-0000-0000-000000000001' }, { id: '2', teamId: 'x' }];
  const crmOn = (a) => a.id === '1';
  for (const reply of [{ status: 503, data: { crm_paused: true } }, 'throw', { status: 429, data: {} }, { status: 409, data: { crm_off: true } }]) {
    const team = fakeTeam([reply]);
    await new CrmUploader({ queue: q, team, accounts: () => accs, crmOn }).run();
    assert.equal(q.stats('1').queued, 3, JSON.stringify(reply));
    assert.equal(team.calls.length, 1);
  }
  const team = fakeTeam([]);
  const up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn });
  assert.equal(up.due(), true);
  const r = await up.run();
  assert.equal(r.sent, 3);
  assert.equal(q.stats('1').queued, 0);
  assert.equal(up.due(), false, '传完了就没有要传的');
  assert.equal(team.calls.length, 1, '没开同步的号不传');
  const sent = team.calls[0].body;
  assert.equal(sent.team_id, accs[0].teamId);
  assert.deepEqual(Object.keys(sent.items[0]).sort(), ['approx', 'at', 'k', 'out', 'peer', 'text']);
  assert.equal(up.last.error, '');
});
await test('上传到来财：按每条的结果处理；held 留着，每小时再传，30 天后删掉', async () => {
  let now = T0;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => now, timers: noTimers });
  q.enable('1');
  for (const [i, peer] of ['447700900123', '447700900124', '447700900125', '447700900126'].entries()) q.add('1', { mid: `3EB0R${i}`, peer, at: T0 + i, text: `m${i}`, name: 'Oliver Brown' });
  const accs = [{ id: '1', teamId: '00000000-0000-0000-0000-000000000001' }];
  const ok = (results) => ({ status: 200, data: { ok: true, accepted: results.filter((x) => x === 'stored').length, rejected: 0, held: results.filter((x) => x === 'held').length, results } });
  let team = fakeTeam([ok(['stored', 'duplicate', 'held', 'rejected'])]);
  const up = () => new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true, now: () => now });
  const r = await up().run();
  assert.deepEqual([r.sent, r.held], [3, 1]);
  assert.equal(team.calls[0].body.items[0].name, 'Oliver Brown', '带上对方名字');
  assert.deepEqual(q.stats('1'), { on: true, since: T0, queued: 0, held: 1, skipped: 0, notime: 0 });
  assert.equal(q.peekHeld('1').length, 0, '一小时内不再传');
  team = fakeTeam([]);
  await up().run();
  assert.equal(team.calls.length, 0, '没到时间不传');
  assert.equal(up().due(), false);
  now += HELD_RETRY_MS;
  assert.equal(up().due(), true);
  team = fakeTeam([ok(['held'])]);
  await up().run();
  assert.equal(team.calls.length, 1);
  assert.equal(team.calls[0].body.items[0].k, '3EB0R2', '只传先留着的那条，原样');
  assert.equal(q.stats('1').held, 1, '还是 held：继续留着');
  now += HELD_RETRY_MS;
  team = fakeTeam([ok(['stored'])]);
  await up().run();
  assert.equal(q.stats('1').held, 0, '客户建档后传上去了，删掉');
  // 一直没建档：30 天后删掉
  q.add('1', { mid: '3EB0R9', peer: '447700900129', at: now, text: 'x' });
  team = fakeTeam([ok(['held'])]);
  await up().run();
  assert.equal(q.stats('1').held, 1);
  now += MAX_AGE_MS + 1;
  assert.equal(q.stats('1').held, 0, '30 天后自动删');
});
await test('上传到来财：结果条数对不上就整批留着；不认识的结果当 held；旧后台（没有 results）整批删；409 / 429 / 503 留着', async () => {
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  for (let i = 0; i < 2; i += 1) q.add('1', { mid: `3EB0X${i}`, peer: '447700900123', at: T0 + i, text: `m${i}` });
  const accs = [{ id: '1', teamId: 't' }];
  for (const reply of [{ status: 409, data: { ok: false, error: 'crm_off' } }, { status: 429, data: { ok: false, error: 'rate', retry_after_s: 30 } }, { status: 503, data: { ok: false, error: 'not_set_up' } }]) {
    const team = fakeTeam([reply]);
    const r = await new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true }).run();
    assert.equal(q.stats('1').queued, 2, JSON.stringify(reply));
    assert.equal(team.calls.length, 1);
    if (reply.status === 503) assert.equal(r.paused, true);
  }
  let team = fakeTeam([{ status: 200, data: { ok: true, results: ['stored'] } }]);
  await new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true }).run();
  assert.equal(team.calls.length, 1, '对不上就这一轮停');
  assert.deepEqual([q.stats('1').queued, q.stats('1').held], [2, 0], '条数对不上：一条也不删');
  team = fakeTeam([{ status: 200, data: { ok: true, results: ['stored', 'parked_later'] } }]);
  await new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true }).run();
  assert.deepEqual([q.stats('1').queued, q.stats('1').held], [0, 1], '不认识的结果留着当 held');
  q.add('1', { mid: '3EB0X9', peer: '447700900123', at: T0 + 9, text: 'm9' });
  team = fakeTeam([{ status: 200, data: { ok: true } }]);
  await new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true }).run();
  assert.equal(q.stats('1').queued, 0, '旧后台没有 results：整批删');
});
await test('停用、登录失效、退出登录时队列留着（重新登录接着传）；收回、不再同步、删号、换人登录才删', async () => {
  const team = { teamId: '00000000-0000-0000-0000-000000000001', teamHidden: false, teamCrm: true };
  assert.equal(keepQueue(team), true, '停用 / 401 / 退出登录 / 没登录：号还是团队号，队列留着');
  assert.equal(keepQueue({ ...team, teamHidden: true }), false, '收回');
  assert.equal(keepQueue({ ...team, teamCrm: false }), false, '来财不再同步这个号');
  assert.equal(keepQueue({ ...team, teamId: '' }), false, '不是团队号（换人登录时 login() 清掉 teamId）');
  assert.equal(keepQueue({ ...team, teamId: '', teamCrm: false, teamRejoin: true, teamKeepQueue: true }), true, '同一个人换设备、升级换后台：重新加入期间留着');
  assert.equal(keepQueue({ ...team, teamHidden: true, teamKeepQueue: true }), false, '重新加入时被收回：删');
  assert.equal(keepQueue(undefined), false, '号删了');
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const rec = main.slice(main.indexOf('function crmReconcile'), main.indexOf('async function crmReadWeb'));
  assert.ok(/if \(keepQueue\(acc\)\) continue;\s*crmQueue\.purge\(id\)/.test(rec), 'crmReconcile 先看 keepQueue 再删');
  const out = main.slice(main.indexOf("handleShell('team:logout'"), main.indexOf("onShell('team:later'"));
  assert.ok(out.includes('team.logout()') && !out.includes('purge'), '主动退出登录不删队列（界面说退出登录能撤回）');
  assert.ok(/personChanged:\s*\(\)\s*=>\s*(?:\{[^}]*?)?crmQueue\?\.dropBad\(\)/.test(main), '换了人登录：删上一个人解不开的旧队列');
  assert.ok(/const crmOn = [^\n]*!acc\.teamRejoin/.test(main), '重新加入的号：来财知道号码以后才采集和上传');
  assert.ok(/if \(acc\.teamRebackfill\) \{ crmQueue\.rebackfill\(acc\.id\); delete acc\.teamRebackfill; rebackfilled = true; \}/.test(rec), '队列留着的重新加入：再补传一次');
  assert.ok(/if \(rebackfilled\) saveAccounts\(\);/.test(rec), '补传标记清掉后马上存，重启后不再补');
  // 补传标记：清掉后 needsBackfill
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  q.markBackfilled('1');
  assert.equal(q.needsBackfill('1'), false);
  q.rebackfill('1');
  assert.equal(q.needsBackfill('1'), true);
  // 停用、401 不改团队号的字段：TeamSync 的 doSync / tokenGone 不碰 teamCrm、teamHidden
  const idx = fs.readFileSync(new URL('../src/team/index.js', import.meta.url), 'utf8');
  for (const fn of ['tokenGone(why) {', 'offline(why']) {
    const body = idx.slice(idx.indexOf(fn), idx.indexOf('\n  }\n', idx.indexOf(fn)));
    assert.ok(!/teamCrm|teamHidden/.test(body), `${fn} 不该收回号`);
  }
  const rvStart = idx.indexOf('if (status === 403 && data && data.revoked === true');
  const rvEnd = idx.indexOf('if (status === 403 && data && (data.disabled === true', rvStart);
  const rv = rvStart >= 0 && rvEnd > rvStart ? idx.slice(rvStart, rvEnd) : '';
  assert.ok(rv.length > 0 && !/teamCrm|teamHidden/.test(rv), '403 revoked 不收回号');
});
await test('来财今天的上传额度用完（429 budget）：说明天继续，所有号都停，聊天留着，过 retry_after_s 再传；别的 429 照旧', async () => {
  let now = T0;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => now, timers: noTimers });
  const accs = [{ id: '1', teamId: 'a' }, { id: '2', teamId: 'b' }];
  for (const a of accs) { q.enable(a.id); q.add(a.id, { mid: `3EB0BUD${a.id}`, peer: '447700900123', at: T0 + 1, text: 'x' }); }
  let team = fakeTeam([{ status: 429, data: { ok: false, error: 'budget', retry_after_s: 3600 } }]);
  const up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true, now: () => now });
  const r = await up.run();
  assert.equal(r.budget, true);
  assert.equal(team.calls.length, 1, '第二个号也不传了');
  assert.equal(up.last.error, BUDGET_TEXT);
  assert.equal(BUDGET_TEXT, '今天的上传额度用完了，明天继续');
  assert.deepEqual([q.stats('1').queued, q.stats('2').queued], [1, 1]);
  now += 3599 * 1000;
  assert.equal(up.due(), false, '没到时间不传');
  up.team = team = fakeTeam([]);
  assert.equal((await up.run()).skipped, true);
  assert.equal(team.calls.length, 0);
  now += 1000;
  assert.equal(up.due(), true);
  await up.run();
  assert.deepEqual([q.stats('1').queued, q.stats('2').queued], [0, 0]);
  assert.equal(up.last.error, '');
  // 别的 429：还是“太频繁”，只停这个号
  q.add('1', { mid: '3EB0BUD9', peer: '447700900123', at: now, text: 'y' });
  up.team = team = fakeTeam([{ status: 429, data: { ok: false, error: 'rate', retry_after_s: 30 } }]);
  await up.run();
  assert.equal(up.last.error, '太频繁，稍后再传');
  assert.equal(up.due(), true);
});
await test('上传：一个号一轮最多 3 次（新的和先留着的合计），来财限每个号每 10 分钟 20 次', async () => {
  let now = T0;
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => now, timers: noTimers });
  q.enable('1');
  for (let i = 0; i < 1200; i += 1) q.add('1', { mid: `3EB0H${i}`, peer: '447700900123', at: T0 + i, text: 'x' });
  const held = (n) => ({ status: 200, data: { ok: true, results: Array(n).fill('held') } });
  let team = { calls: [], enrolled: () => true, tokenPlain: () => 't', async post(p, body) { this.calls.push(body); return held(body.items.length); } };
  await new CrmUploader({ queue: q, team, accounts: () => [{ id: '1', teamId: 't' }], crmOn: () => true, now: () => now }).run();
  assert.equal(team.calls.length, 3);
  assert.equal(q.stats('1').held, 1200 - q.stats('1').queued);
  now += HELD_RETRY_MS;
  team = { ...team, calls: [] };
  await new CrmUploader({ queue: q, team, accounts: () => [{ id: '1', teamId: 't' }], crmOn: () => true, now: () => now }).run();
  assert.equal(team.calls.length, 3, '先传新的，合计还是 3 次');
});
await test('第 2 步上传：每次最多约 200 KB，一个号一轮最多传 3 次', async () => {
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  q.enable('1');
  for (let i = 0; i < 400; i += 1) q.add('1', { mid: `3EB0BIG${i}`, peer: '447700900123', at: T0 + i, text: '中'.repeat(1000) });
  const parts = pickBatch(q.peek('1', 500));
  assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, team_id: 'x', items: parts.map((p) => p.item) })) <= 200 * 1024);
  const team = fakeTeam([]);
  await new CrmUploader({ queue: q, team, accounts: () => [{ id: '1', teamId: 't' }], crmOn: () => true }).run();
  assert.equal(team.calls.length, 3);
  assert.ok(q.stats('1').queued > 0, '剩下的下一轮再传');
});

await test('聊天上传收到 401/403 对齐团队同步触发登录失效或停用，不展示生硬状态码', async () => {
  const q = new CrmQueue({ dir: tmp(), safeStorage: safe(), now: () => T0, timers: noTimers });
  const accs = [{ id: '1', teamId: 't1' }, { id: '2', teamId: 't2' }];
  for (const a of accs) { q.enable(a.id); q.add(a.id, { mid: `3EB0AUTH${a.id}`, peer: '447700900123', at: T0 + 1, text: 'hello' }); }

  // 401：立即调用 handleAuthFailure(401) 退出登录并停掉后续账号，队列完整保留
  const authCalls = [];
  let team = {
    ...fakeTeam([{ status: 401, data: { ok: false, error: 'login_required' } }]),
    handleAuthFailure(status, data) { authCalls.push({ status, data }); return { loggedOut: true }; },
  };
  let up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true, now: () => T0 });
  let r = await up.run();
  assert.equal(r.loggedOut, true);
  assert.equal(r.status, 401);
  assert.equal(authCalls.length, 1);
  assert.equal(authCalls[0].status, 401);
  assert.equal(team.calls.length, 1, '401 后立即停传，不继续传第二个号');
  assert.equal(up.last.error, '登录已失效，请重新登录');
  assert.deepEqual([q.stats('1').queued, q.stats('2').queued], [1, 1], '队列完整保留');

  // 403 revoked：立即调用 handleAuthFailure(403, revoked) 停用设备并说人话
  authCalls.length = 0;
  team = {
    ...fakeTeam([{ status: 403, data: { ok: false, error: 'revoked', revoked: true, device_id: 'dev-1' } }]),
    handleAuthFailure(status, data) { authCalls.push({ status, data }); return { revoked: true }; },
  };
  up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true, now: () => T0 });
  r = await up.run();
  assert.equal(r.revoked, true);
  assert.equal(r.status, 403);
  assert.equal(authCalls.length, 1);
  assert.equal(up.last.error, '这台电脑已被管理员停用');

  // 403 普通无权限：说人话，不显示「上传失败（403）」
  team = {
    ...fakeTeam([{ status: 403, data: { ok: false, error: 'forbidden' } }, { status: 403, data: { ok: false, error: 'forbidden' } }]),
    handleAuthFailure() { return null; },
  };
  up = new CrmUploader({ queue: q, team, accounts: () => accs, crmOn: () => true, now: () => T0 });
  await up.run();
  assert.equal(up.last.error, '没有上传权限，请联系管理员');

  // R1 Important 1 + Nit 3：真实 TeamSync 验证旧 token 迟到 401 不误踢新会话、幂等不重复 refresh、device_id 校验不绕过、426 min_version 严格校验
  const { TeamSync } = await import('../src/team/index.js');
  let refreshes = 0;
  const realTeam = new TeamSync({
    dir: tmp(),
    safeStorage: safe(),
    appVersion: '1.0.39',
    platform: 'darwin',
    server: 'https://team.example.com',
    timers: noTimers,
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    hooks: {
      accounts: () => accs,
      save: () => {},
      statusOf: () => ({ state: 'ready', unread: 0 }),
      deviceInfo: () => ({ mem_mb: 100, low_mem: false }),
      park: () => {},
      unpark: () => {},
      createSeat: () => null,
      refresh: () => { refreshes += 1; },
    },
  });
  realTeam.state.deviceId = '11111111-2222-4333-8444-555555555555';
  realTeam.state.token = safe().encryptString('tok-new').toString('base64');
  // 1) 旧 token 迟到 401：绝不误踢 tok-new 新会话
  assert.equal(realTeam.handleAuthFailure(401, { error: 'login_required' }, 'tok-old'), null);
  assert.equal(realTeam.enrolled(), true, '旧 token 迟到 401 不得踢掉新登录会话');
  assert.equal(refreshes, 0);
  // 2) 403 revoked 但 device_id 不匹配本机：不误停本机，CrmUploader 不得绕过 handleAuthFailure
  realTeam.post = async () => ({ status: 403, data: { ok: false, error: 'revoked', revoked: true, device_id: 'other-device' } });
  const upMismatch = new CrmUploader({ queue: q, team: realTeam, accounts: () => [accs[0]], crmOn: () => true, now: () => T0 });
  const rMis = await upMismatch.run();
  assert.notEqual(rMis.revoked, true, 'device_id 不匹配时上传层不得绕过校验误报停用');
  assert.equal(realTeam.state.revoked, false);
  // 3) 403 revoked 匹配本机：首次停用 + 再次调用幂等不重复 refresh
  assert.equal(realTeam.handleAuthFailure(403, { revoked: true, device_id: realTeam.state.deviceId }, 'tok-new').revoked, true);
  const refAfterRevoke = refreshes;
  assert.equal(realTeam.handleAuthFailure(403, { revoked: true, device_id: realTeam.state.deviceId }, 'tok-new').revoked, true);
  assert.equal(refreshes, refAfterRevoke, '已 revoked 后重复调用 handleAuthFailure 幂等不重复 refresh');
  // 4) 401 匹配当前 token 退出登录 + 再次调用幂等
  realTeam.state.revoked = false;
  assert.equal(realTeam.handleAuthFailure(401, { error: 'login_required' }, 'tok-new').loggedOut, true);
  const refAfter401 = refreshes;
  assert.equal(realTeam.handleAuthFailure(401, { error: 'login_required' }, '').loggedOut, true);
  assert.equal(refreshes, refAfter401, '已登出后重复 401 幂等不重复 refresh');
  // 5) Nit 3：426 非法 min_version 过滤不拼入文案
  const bad426Team = fakeTeam([{ status: 426, data: { ok: false, error: 'old_version', min_version: '../evil<script>' } }]);
  const upBad426 = new CrmUploader({ queue: q, team: bad426Team, accounts: () => [accs[0]], crmOn: () => true, now: () => T0 });
  const rBad426 = await upBad426.run();
  assert.equal(rBad426.upgradeRequired, true);
  assert.equal(rBad426.minVersion, undefined);
  assert.equal(upBad426.last.error, '这个版本太旧，请更新 WAswitch');
});

await test('代码里不把队列内容写进日志', async () => {
  for (const f of ['src/crm/queue.js', 'src/crm/web.js', 'src/lite/crm.mjs', 'src/crm/upload.js', 'server/src/crm.js']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!/console\.(log|warn|error)\([^)]*(text|item|peer)/.test(src), `${f} 不该打印消息内容`);
  }
});

console.log(`全部通过（${passed} 项）`);

