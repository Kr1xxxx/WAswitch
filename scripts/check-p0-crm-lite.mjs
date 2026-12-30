// P0-2 行为级自检：
// 1. 轻量号 loggedOut 后标记需要重新回补并立即持久化落盘（跨重启仍生效）；
// 2. 重扫码恢复 open / messaging-history.set 后（进程内与重启后）均能可靠调度 crmBackfill，旧在途回补不能污染新会话，mid 去重幂等；
// 3. @lid 实时采集（Session.captureCrm）在 lidMapping 未命中/抛错时回退查 store.altPn（含 :device 键规范化），与 backfillItems / peerNumber 一致；
// 4. ChatStore 持久化 altPn，具备 MAX_ALT_PN=5000 有界裁剪，新映射写脏落盘（含非文字/重复消息），兼容无 altPn 旧 chats.enc。
// 运行：node scripts/check-p0-crm-lite.mjs（不联网，不需要 Electron）
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import * as storeMod from '../src/lite/store.mjs';
import { Session } from '../src/lite/session.mjs';
import { backfillItems } from '../src/lite/crm.mjs';
import { writeSealed } from '../src/lite/vault.mjs';

const { ChatStore } = storeMod;
const MAX_ALT_PN = storeMod.MAX_ALT_PN;

const require = createRequire(import.meta.url);
const { CrmQueue, keepQueue } = require('../src/crm/queue.js');

const safe = () => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
  decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
});
const noTimers = { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-crm-'));
const T0 = Date.parse('2026-11-01T10:00:00Z');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.log(`失败：${name} -> ${e && e.message ? e.message : e}`);
  }
}

// 1) rebackfill 立即持久化（不依赖 debounced saveSoon）
await check('CrmQueue.rebackfill 立即写盘，重启后 needsBackfill 仍为 true', async () => {
  const dir = tmp();
  const q1 = new CrmQueue({ dir, safeStorage: safe(), now: () => T0, timers: noTimers });
  q1.enable('1');
  q1.markBackfilled('1');
  q1.saveNow();
  assert.equal(q1.needsBackfill('1'), false);
  // 模拟 loggedOut 调用 rebackfill 后立即重启（debounced 定时器从未触发）
  q1.rebackfill('1');
  assert.equal(q1.needsBackfill('1'), true);
  const q2 = new CrmQueue({ dir, safeStorage: safe(), now: () => T0 + 1000, timers: noTimers });
  assert.equal(q2.needsBackfill('1'), true, '重启从磁盘重新加载后仍应标记 needsBackfill');
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2) main.js bindLiteEvents + crmBackfill：loggedOut 触发持久化 rebackfill；进程内/重启后重扫码均触发回补；旧在途回补不污染新会话；mid 去重幂等
await check('main.js：轻量号 loggedOut 落盘 rebackfill，重扫码（进程内与重启后）正常触发回补且防并发错标与重复上传', async () => {
  const mainSrc = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const bindBlock = mainSrc.slice(mainSrc.indexOf('function bindLiteEvents()'), mainSrc.indexOf('// 告诉后台进程现在在看哪个轻量账号'));
  const backfillStart = mainSrc.indexOf('const liteOpenAt = new Map();');
  const backfillEnd = mainSrc.indexOf('// 重新加入的号（换了设备', backfillStart);
  const backfillFnStart = mainSrc.indexOf('function crmBackfill()');
  const backfillFnEnd = mainSrc.indexOf('// 后台是“提示登录”', backfillFnStart);
  const stateDecls = mainSrc.slice(backfillStart, backfillEnd);
  const backfillFnBlock = mainSrc.slice(backfillFnStart, backfillFnEnd);

  const dir = tmp();
  let now = T0;
  const makeEnv = (queue) => {
    const liteHost = new EventEmitter();
    const scheduled = [];
    const cleared = new Set();
    let tid = 0;
    const backfillCalls = [];
    let nextBackfill = null;
    liteHost.crmBackfill = (id, since) => {
      backfillCalls.push({ id, since });
      if (nextBackfill) { const fn = nextBackfill; nextBackfill = null; return fn(id, since); }
      return Promise.resolve({ items: [], skipped: 0 });
    };
    const accs = [
      { id: '1', name: 'Lite A', mode: 'lite', teamId: '00000000-0000-4000-8000-000000000001', teamCrm: true },
      { id: '2', name: 'Lite B', mode: 'lite', teamId: '', teamCrm: false },
      { id: '3', name: 'Lite Optional', mode: 'lite', teamId: '00000000-0000-4000-8000-000000000003', teamCrm: true, teamHidden: false },
      { id: '4', name: 'Lite Revoked', mode: 'lite', teamId: '00000000-0000-4000-8000-000000000004', teamCrm: true, teamHidden: true },
    ];
    let teamLoggedIn = true;
    const FakeDate = { now: () => now };
    const ctx = {
      liteHost,
      accounts: accs,
      findAcc: (id) => accs.find((a) => a.id === id),
      isLite: (a) => !!a && a.mode === 'lite',
      crmOn: (a) => !!(teamLoggedIn && a && a.teamId && a.teamCrm && !a.teamHidden),
      keepQueue,
      crmQueue: queue,
      liteStates: new Map(),
      liteMe: new Map(),
      liteViews: new Map(),
      liteUnreadChats: new Map(),
      loginStates: new Map(),
      problems: new Map(),
      LITE_PROBLEMS: { loggedOut: () => ({ title: 'x', short: 'x', text: 'x' }) },
      CRM_BACKFILL_DAYS_MS: 30 * 24 * 3600 * 1000,
      CRM_BACKFILL_WAIT_MS: 120000,
      notifier: { hold() {}, notify() {}, update() {}, recheck() {}, unread: new Map(), lastNewAt: 0 },
      fillOriginalsSoon() {},
      noteLoggedIn() {},
      setDetectedPhone() {},
      clearDetectedPhone() {},
      waPage: { parseWid: () => '' },
      mcp: null,
      aiReader: { forget() {} },
      team: null,
      refresh() {},
      pushState() {},
      trIpc: { liteChanged() {} },
      savedUnread: () => 0,
      rememberUnread() {},
      userIsReading: () => false,
      activeId: '1',
      page: 'account',
      liteGuardHits: 0,
      Date: FakeDate,
      Map,
      Set,
      Array,
      Number,
      Math,
      console: { log() {}, warn() {} },
      setTimeout: (fn, ms) => { const id = ++tid; const t = { id, fn, ms, at: now + ms, unref() {} }; scheduled.push(t); return t; },
      clearTimeout: (t) => { if (t) cleared.add(t.id); },
    };
    const exports = vm.runInNewContext(
      `${stateDecls}\n${backfillFnBlock}\n${bindBlock}\nbindLiteEvents();\n({ crmBackfill, liteOpenAt, crmBackfilling });`,
      ctx,
    );
    const runDueTimers = () => {
      for (const t of [...scheduled]) {
        if (!cleared.has(t.id) && t.at <= now) {
          cleared.add(t.id);
          t.fn();
        }
      }
    };
    return { liteHost, ctx, exports, backfillCalls, setNextBackfill: (fn) => { nextBackfill = fn; }, setTeamLoggedIn: (v) => { teamLoggedIn = v; }, runDueTimers, scheduled, cleared };
  };

  // 初始已启用且完成过一次回补，有一条已入队的历史消息 3EB0EXIST1
  const q1 = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers });
  q1.enable('1');
  q1.add('1', { mid: '3EB0EXIST1', peer: '4915111112222', out: false, at: T0 + 1000, text: 'already seen' });
  q1.markBackfilled('1');
  q1.saveNow();

  const env1 = makeEnv(q1);
  // 先处于 open
  env1.liteHost.emit('state', { id: '1', status: 'open' });
  assert.equal(q1.needsBackfill('1'), false);

  // 触发 loggedOut
  env1.liteHost.emit('state', { id: '1', status: 'loggedOut' });
  assert.equal(q1.needsBackfill('1'), true, 'loggedOut 后必须标记 needsBackfill');
  assert.equal(q1.needsBackfill('2'), false, '未开 CRM 的号不受影响');

  // 校验已立即落盘（跨重启仍为 needsBackfill === true）
  const qDisk = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers });
  assert.equal(qDisk.needsBackfill('1'), true, 'loggedOut 的 rebackfill 必须落盘持久化');

  // 进程内重扫码恢复 open + history 下发
  env1.setNextBackfill(async () => ({
    items: [
      { mid: '3EB0EXIST1', peer: '4915111112222', out: false, at: T0 + 1000, text: 'already seen' },
      { mid: '3EB0OFFLINE1', peer: '4915111112222', out: false, at: T0 + 5000, text: 'offline msg 1' },
    ],
    skipped: 0,
  }));
  now += 10000;
  env1.liteHost.emit('state', { id: '1', status: 'qr' });
  env1.liteHost.emit('state', { id: '1', status: 'open' });
  env1.liteHost.emit('history', { id: '1' });
  // 推进满等待时间，定时调度应自动触发 crmBackfill
  now += 120000;
  env1.runDueTimers();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env1.backfillCalls.length, 1, '进程内重扫码恢复 open 后应自动调度执行 crmBackfill');
  assert.equal(q1.needsBackfill('1'), false, '回补完成后重新标记 backfilled=true');
  assert.deepEqual(q1.peek('1').map((x) => x.k), ['3EB0EXIST1', '3EB0OFFLINE1'], '离线消息补齐且旧 mid 去重不重复');

  // 竞态验证：在途回补未返回时发生 loggedOut + 重扫码，旧回补返回不得将新会话误标为 backfilled
  env1.liteHost.emit('state', { id: '1', status: 'loggedOut' });
  q1.saveNow();
  now += 5000;
  env1.liteHost.emit('state', { id: '1', status: 'open' });
  now += 120000;
  let resolveStale;
  env1.setNextBackfill(() => new Promise((r) => { resolveStale = r; }));
  env1.exports.crmBackfill();
  assert.equal(env1.backfillCalls.length, 2);
  // 旧回补还在途，账号再次 loggedOut 并重扫码
  env1.liteHost.emit('state', { id: '1', status: 'loggedOut' });
  now += 5000;
  env1.liteHost.emit('state', { id: '1', status: 'open' });
  // 旧回补此刻返回空列表：绝不能把新会话标成已完成，也不能卡住 crmBackfilling
  resolveStale({ items: [], skipped: 0 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q1.needsBackfill('1'), true, '旧会话在途回补返回不能误标新会话为已完成');
  env1.setNextBackfill(async () => ({
    items: [{ mid: '3EB0OFFLINE2', peer: '4915111112222', out: false, at: now, text: 'offline msg 2' }],
    skipped: 0,
  }));
  now += 120000;
  env1.runDueTimers();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env1.backfillCalls.length, 3, '新会话的回补正常触发且未被旧 crmBackfilling 阻塞');
  assert.ok(q1.peek('1').some((x) => x.k === '3EB0OFFLINE2'), '第二次重扫码后的离线消息成功进队');

  // 跨重启：先 loggedOut 落盘，再全新实例化队列与 bindLiteEvents 后重扫码
  env1.liteHost.emit('state', { id: '1', status: 'loggedOut' });
  const qRestart = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers });
  assert.equal(qRestart.needsBackfill('1'), true);
  const env2 = makeEnv(qRestart);
  env2.setNextBackfill(async () => ({
    items: [{ mid: '3EB0RESTART1', peer: '4915111112222', out: false, at: now, text: 'after restart' }],
    skipped: 0,
  }));
  now += 1000;
  env2.liteHost.emit('state', { id: '1', status: 'open' });
  now += 120000;
  env2.runDueTimers();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env2.backfillCalls.length, 1, '重启后重扫码也自动触发回补');
  assert.ok(qRestart.peek('1').some((x) => x.k === '3EB0RESTART1'), '重启后回补消息进队');

  // R1 Nit 1：policy === 'optional' 且团队临时退登 / 401（crmOn 为 false、keepQueue 为 true）期间轻量号 loggedOut 也必须标记并落盘 rebackfill
  qRestart.enable('3');
  qRestart.markBackfilled('3');
  qRestart.enable('4');
  qRestart.markBackfilled('4');
  qRestart.saveNow();
  env2.setTeamLoggedIn(false); // 模拟团队临时退登 / 401，此时 crmOn 为 false
  env2.liteHost.emit('state', { id: '3', status: 'loggedOut' });
  env2.liteHost.emit('state', { id: '4', status: 'loggedOut' }); // 已被收回（teamHidden=true），keepQueue 为 false
  assert.equal(qRestart.needsBackfill('3'), true, '团队临时退登/401 期间（keepQueue=true）轻量号 loggedOut 仍应标记 needsBackfill');
  assert.equal(qRestart.needsBackfill('4'), false, '已被收回（teamHidden=true）的号不标记 rebackfill');
  const qAfterOpt = new CrmQueue({ dir, safeStorage: safe(), now: () => now, timers: noTimers });
  assert.equal(qAfterOpt.needsBackfill('3'), true, '团队临时退登期间的 rebackfill 也必须立即落盘持久化');

  fs.rmSync(dir, { recursive: true, force: true });
});

// 3) ChatStore altPn 持久化、容量上限（5000）、LRU 淘汰、旧 chats.enc 兼容、非文字/重复消息也触发落盘
await check('ChatStore：altPn 持久化、MAX_ALT_PN=5000 有界裁剪、兼容无 altPn 旧文件、新映射触发脏标记落盘', async () => {
  assert.equal(MAX_ALT_PN, 5000, '导出容量上限 MAX_ALT_PN = 5000');
  const dir = tmp();
  const key = crypto.randomBytes(32);

  // 兼容旧版 chats.enc（无 altPn 字段）
  writeSealed(path.join(dir, 'chats.enc'), key, { chats: [], msgs: [], names: [], sent: [], voices: [] });
  const legacy = new ChatStore(dir, key, (e) => { throw e; });
  assert.equal(legacy.altPn.size, 0, '旧版无 altPn 文件正常加载');

  // 非文字消息（protocolMessage）带 remoteJidAlt 也必须记入 altPn 并触发 save.schedule()
  const s1 = new ChatStore(dir, key, (e) => { throw e; });
  let scheduled = 0;
  const origSched = s1.save.schedule.bind(s1.save);
  s1.save.schedule = () => { scheduled += 1; origSched(); };
  s1.addMessage({
    key: { remoteJid: '111222333444555:12@lid', remoteJidAlt: '4915199998888@s.whatsapp.net', id: 'PROTO1', fromMe: false },
    messageTimestamp: Math.floor(T0 / 1000),
    message: { protocolMessage: { type: 0 } },
  }, { countUnread: false });
  assert.ok(scheduled >= 1, '非文字消息学到新 altPn 映射时必须触发脏标记落盘');
  assert.equal(s1.getAltPn('111222333444555@lid'), '4915199998888@s.whatsapp.net', '规范化去掉 :12 后缀');
  assert.equal(s1.getAltPn('111222333444555:99@lid'), '4915199998888@s.whatsapp.net', '带任意设备后缀查询都能命中');

  // 重复消息带新 remoteJidAlt 同样落盘
  s1.addMessage({
    key: { remoteJid: '222333444555666@lid', id: 'TXT1', fromMe: false },
    messageTimestamp: Math.floor(T0 / 1000),
    message: { conversation: 'hello' },
  }, { countUnread: false });
  const schedBefore = scheduled;
  s1.addMessage({
    key: { remoteJid: '222333444555666@lid', remoteJidAlt: '447700900555@s.whatsapp.net', id: 'TXT1', fromMe: false },
    messageTimestamp: Math.floor(T0 / 1000),
    message: { conversation: 'hello' },
  }, { countUnread: false });
  assert.ok(scheduled > schedBefore, '重复消息带来新 altPn 映射也触发落盘');

  // 持久化后重启（新 ChatStore）恢复 altPn
  s1.save.flush();
  const s2 = new ChatStore(dir, key, (e) => { throw e; });
  assert.equal(s2.getAltPn('111222333444555@lid'), '4915199998888@s.whatsapp.net', '重启后保留 altPn');
  assert.equal(s2.getAltPn('222333444555666@lid'), '447700900555@s.whatsapp.net', '重启后保留第二条 altPn');

  // 容量上限 5000 + 最近使用/插入裁剪
  const dirCap = tmp();
  const sc = new ChatStore(dirCap, key, (e) => { throw e; });
  for (let i = 0; i < MAX_ALT_PN + 5; i += 1) {
    sc.setAltPn(`${100000000000 + i}@lid`, `${491510000000 + i}@s.whatsapp.net`);
  }
  assert.equal(sc.altPn.size, MAX_ALT_PN, 'altPn 数量严格不超过 MAX_ALT_PN');
  assert.equal(sc.getAltPn('100000000000@lid'), '', '最早的映射被裁剪掉');
  assert.equal(sc.getAltPn(`${100000000000 + MAX_ALT_PN + 4}@lid`), `${491510000000 + MAX_ALT_PN + 4}@s.whatsapp.net`, '最新的映射保留');
  sc.save.flush();
  const sc2 = new ChatStore(dirCap, key, (e) => { throw e; });
  assert.equal(sc2.altPn.size, MAX_ALT_PN, '落盘重启后容量依然有界');

  s1.save.cancel();
  s2.save.cancel();
  sc.save.cancel();
  sc2.save.cancel();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dirCap, { recursive: true, force: true });
});

// 4) Session.captureCrm / peerNumber / backfillItems：lidMapping 未命中或抛错时回退 store.altPn（含重启后与 :device 规范化）
await check('Session.captureCrm 在 lidMapping 未命中/抛错时回退 store.altPn（含重启后与设备后缀）', async () => {
  const dir = tmp();
  const key = crypto.randomBytes(32);
  // 第一阶段：写入一条带 remoteJidAlt 的消息并 flush 落盘，模拟重启
  const store1 = new ChatStore(dir, key, (e) => { throw e; });
  store1.addMessage({
    key: { remoteJid: '987654321012345@lid', remoteJidAlt: '4915123456789@s.whatsapp.net', id: 'INIT1', fromMe: false },
    messageTimestamp: Math.floor((T0 - 60000) / 1000),
    message: { conversation: 'hi' },
  }, { countUnread: false });
  store1.save.flush();

  // 第二阶段（重启后）：重新加载 store，Baileys lidMapping 返回 null 或抛错
  const posted = [];
  const sess = new Session({ id: '1', proxy: null, dir, key: key.toString('hex'), os: 'darwin', crm: T0 }, (m) => posted.push(m));
  sess.store = new ChatStore(dir, key, (e) => { throw e; });
  const sockNull = { signalRepository: { lidMapping: { getPNForLID: async () => null } } };
  sess.sock = sockNull;
  await sess.captureCrm(sockNull, [
    { key: { remoteJid: '987654321012345@lid', id: 'LIVE1', fromMe: false }, messageTimestamp: Math.floor((T0 + 1000) / 1000), message: { conversation: 'need price' } },
    { key: { remoteJid: '987654321012345:7@lid', id: 'LIVE2', fromMe: false }, messageTimestamp: Math.floor((T0 + 2000) / 1000), message: { conversation: 'from device' } },
  ]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].skipped, 0, `不能跳过（实际：${JSON.stringify(posted[0])}）`);
  assert.deepEqual(posted[0].items.map((x) => [x.mid, x.peer]), [
    ['LIVE1', '4915123456789'],
    ['LIVE2', '4915123456789'],
  ], 'lidMapping 返回 null 时回退 store.altPn 并兼容设备后缀');

  // lidMapping 抛错时同样回退 store.altPn
  posted.length = 0;
  const sockThrow = { signalRepository: { lidMapping: { getPNForLID: async () => { throw new Error('db locked'); } } } };
  sess.sock = sockThrow;
  await sess.captureCrm(sockThrow, [
    { key: { remoteJid: '987654321012345@lid', id: 'LIVE3', fromMe: false }, messageTimestamp: Math.floor((T0 + 3000) / 1000), message: { conversation: 'still works' } },
  ]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].skipped, 0);
  assert.equal(posted[0].items[0].peer, '4915123456789', 'lidMapping 抛错时回退 store.altPn');

  // peerNumber 与 backfillItems 键规范化一致
  assert.equal(await sess.peerNumber('987654321012345:7@lid'), '4915123456789', 'peerNumber 兼容设备后缀');
  sess.store.msgs.set('987654321012345:7@lid', [{ id: 'BF1', me: false, ts: Math.floor((T0 + 4000) / 1000), text: 'hello' }]);
  const bf = await backfillItems(sess.store, T0, async () => null);
  assert.equal(bf.skipped, 0);
  assert.ok(bf.items.some((x) => x.mid === 'BF1' && x.peer === '4915123456789'), 'backfillItems 兼容设备后缀与持久化 altPn');

  sess.store.save.cancel();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 5) R1 Nit 2：contacts.upsert / contacts.update 顺手吸收 c.lid / c.phoneNumber 写入 store.altPn（与 messaging-history.set 一致）
await check('Session：contacts.upsert 与 contacts.update 吸收 lid/phoneNumber 写入 store.altPn 并供实时采集使用', async () => {
  const dir = tmp();
  const key = crypto.randomBytes(32);
  const posted = [];
  const ev = new EventEmitter();
  const fakeSock = {
    ev,
    signalRepository: { lidMapping: { getPNForLID: async () => null } },
    groupFetchAllParticipating: async () => ({}),
    end() {},
  };
  const sess = new Session(
    { id: '1', proxy: null, dir, key: key.toString('hex'), os: 'darwin', crm: T0 },
    (m) => posted.push(m),
    { makeSocket: () => fakeSock },
  );
  sess.auth = { state: { creds: {}, keys: {} }, saveCreds() {}, flush() {}, wipe() {} };
  sess.store = new ChatStore(dir, key, (e) => { throw e; });
  sess.transport = { agent: null, dispatcher: null };
  sess.connect();

  // contacts.upsert：两种常见形状（id=@lid+phoneNumber、lid=@lid+phoneNumber、id=@s.whatsapp.net+lid）
  ev.emit('contacts.upsert', [
    { id: '555666777888@lid', phoneNumber: '33612345678@s.whatsapp.net', name: 'Marie' },
    { id: '447700900111@s.whatsapp.net', lid: '666777888999@lid', name: 'Emma' },
  ]);
  // contacts.update：增量补全 lid + phoneNumber
  ev.emit('contacts.update', [
    { id: '777888999000@lid', lid: '777888999000@lid', phoneNumber: '4915198765432@s.whatsapp.net', notify: 'Lukas' },
  ]);

  assert.equal(sess.store.getAltPn('555666777888@lid'), '33612345678@s.whatsapp.net', 'contacts.upsert(id=@lid + phoneNumber) 应写入 altPn');
  assert.equal(sess.store.getAltPn('666777888999@lid'), '447700900111@s.whatsapp.net', 'contacts.upsert(id=PN + lid) 应写入 altPn');
  assert.equal(sess.store.getAltPn('777888999000@lid'), '4915198765432@s.whatsapp.net', 'contacts.update(lid + phoneNumber) 应写入 altPn');

  // 实时收到 @lid 消息且 lidMapping 未命中时，直接命中刚吸收的 altPn
  posted.length = 0;
  await sess.captureCrm(fakeSock, [
    { key: { remoteJid: '555666777888@lid', id: 'CUP1', fromMe: false }, messageTimestamp: Math.floor((T0 + 1000) / 1000), message: { conversation: 'bonjour' } },
    { key: { remoteJid: '777888999000@lid', id: 'CUP2', fromMe: false }, messageTimestamp: Math.floor((T0 + 2000) / 1000), message: { conversation: 'hallo' } },
  ]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].skipped, 0);
  assert.deepEqual(posted[0].items.map((x) => [x.mid, x.peer]), [
    ['CUP1', '33612345678'],
    ['CUP2', '4915198765432'],
  ], 'contacts 事件学到的 altPn 立即生效于 captureCrm');

  // 落盘重启后依然保留
  sess.store.save.flush();
  const reloaded = new ChatStore(dir, key, (e) => { throw e; });
  assert.equal(reloaded.getAltPn('555666777888@lid'), '33612345678@s.whatsapp.net', 'contacts.upsert 的 altPn 落盘重启后保留');
  assert.equal(reloaded.getAltPn('777888999000@lid'), '4915198765432@s.whatsapp.net', 'contacts.update 的 altPn 落盘重启后保留');

  sess.stop();
  reloaded.save.cancel();
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
