// P0-3 行为级自检：共享轻量 utilityProcess 崩溃恢复绝不强行重连终态账号（banned / replaced / outdated / loggedOut / stuck / authError / qrExpired）。
// 不需要 Electron，不联网。运行：node scripts/check-p0-lite-terminal.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

const spawned = [];
function makeFakeProc() {
  const proc = new EventEmitter();
  proc.pid = 10000 + spawned.length + 1;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.posted = [];
  proc.killed = false;
  proc.postMessage = (m) => { proc.posted.push(m); if (m && m.type === 'shutdown') setImmediate(() => proc.emit('exit', 0)); };
  proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
  spawned.push(proc);
  return proc;
}

const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') {
    return {
      utilityProcess: {
        fork: () => makeFakeProc(),
      },
    };
  }
  return origLoad.call(this, request, ...rest);
};

const hostMod = require('../src/lite/host');
const { LiteHost } = hostMod;

const ALL_TERMINAL = ['banned', 'replaced', 'outdated', 'loggedOut', 'stuck', 'authError', 'qrExpired'];
const NON_TERMINAL = ['connecting', 'proxyDown', 'unreachable', 'qr', 'open', 'reconnecting'];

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-lite-term-'));
const cfgOf = (id) => ({ proxy: 'socks5h://127.0.0.1:7891', key: 'a'.repeat(64), os: 'darwin', crm: 0 });

(async () => {
  // 1) 导出终态集合与 session.mjs 的所有终态一致
  await check('host.js 导出完整 TERMINAL_STATES 集合（7 个终态）', async () => {
    assert.ok(hostMod.TERMINAL_STATES instanceof Set, '应导出 TERMINAL_STATES Set');
    assert.deepStrictEqual([...hostMod.TERMINAL_STATES].sort(), [...ALL_TERMINAL].sort());
  });

  // 2) 账号 A 进入 banned 等每个终态后，同进程账号 B 崩溃：不把 A 改写成 crashed，复活不向 A 发 start，B 照常恢复
  for (const term of ALL_TERMINAL) {
    await check(`终态 ${term}：同进程崩溃不改写 A 为 crashed，复活绝不对 A 发 start，健康号 B 照常恢复`, async () => {
      spawned.length = 0;
      const host = new LiteHost({ dataDir: dir, respawnMs: 30 });
      const events = [];
      host.on('state', (e) => events.push(e));

      host.start('1', cfgOf('1'));
      host.start('2', cfgOf('2'));
      const p1 = spawned[0];
      p1.emit('message', { type: 'ready' });
      p1.emit('message', { type: 'state', id: '1', status: 'open' });
      p1.emit('message', { type: 'state', id: '2', status: 'open' });

      // A 进入终态
      p1.emit('message', { type: 'state', id: '1', status: term });
      assert.strictEqual(host.proxied.sessions.has('1'), false, `进入 ${term} 后应立即从 sessions 移除 A`);
      assert.strictEqual(host.proxied.sessions.has('2'), true, '健康账号 B 仍在 sessions');

      // 子进程崩溃退出
      events.length = 0;
      p1.emit('exit', 1);
      assert.deepStrictEqual(events, [{ id: '2', status: 'crashed' }],
        `崩溃时只应标记 B 为 crashed，绝不能把 ${term} 的 A 改写成 crashed（实际：${JSON.stringify(events)}）`);

      // 等待复活（兼容未支持 respawnMs 时也不卡死：测试里直接等够 respawnMs + 缓冲）
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(spawned.length, 2, '应拉起新子进程恢复 B');
      const p2 = spawned[1];
      p2.emit('message', { type: 'ready' });
      const startedIds = p2.posted.filter((m) => m.type === 'start').map((m) => m.id);
      assert.deepStrictEqual(startedIds, ['2'],
        `复活后只应向 B 发 start，绝不能对 ${term} 的 A 发 start（实际：${JSON.stringify(startedIds)}）`);
      await host.shutdown();
    });
  }

  // 3) 非终态（connecting / reconnecting / proxyDown / unreachable / qr / open）保留在 sessions 中，崩溃后正常恢复
  await check('非终态账号（connecting / proxyDown / unreachable / qr / open / reconnecting）崩溃后照常恢复', async () => {
    spawned.length = 0;
    const host = new LiteHost({ dataDir: dir, respawnMs: 30 });
    NON_TERMINAL.forEach((st, i) => host.start(String(i + 1), cfgOf(String(i + 1))));
    const p1 = spawned[0];
    p1.emit('message', { type: 'ready' });
    NON_TERMINAL.forEach((st, i) => p1.emit('message', { type: 'state', id: String(i + 1), status: st }));
    assert.strictEqual(host.proxied.sessions.size, NON_TERMINAL.length, '所有非终态均应保留在 sessions');
    p1.emit('exit', 1);
    await new Promise((r) => setTimeout(r, 80));
    const p2 = spawned[1];
    p2.emit('message', { type: 'ready' });
    const startedIds = p2.posted.filter((m) => m.type === 'start').map((m) => m.id).sort();
    assert.deepStrictEqual(startedIds, ['1', '2', '3', '4', '5', '6']);
    await host.shutdown();
  });

  // 4) 连续崩溃进入 crashLoop 也不覆盖终态 A；sessions 一度为空后用户手动重试仍能重新登记并拉起进程
  await check('crashLoop 不覆盖终态 A；sessions 一度为空后手动重试 A 能正常重新登记并拉起进程', async () => {
    spawned.length = 0;
    const host = new LiteHost({ dataDir: dir, respawnMs: 10 });
    const events = [];
    host.on('state', (e) => events.push(e));
    host.start('1', cfgOf('1'));
    host.start('2', cfgOf('2'));
    let p = spawned[0];
    p.emit('message', { type: 'ready' });
    p.emit('message', { type: 'state', id: '1', status: 'banned' });
    // 连续 4 次崩溃触发 crashLoop
    events.length = 0;
    for (let i = 0; i < 4; i += 1) {
      p.emit('exit', 1);
      if (i < 3) {
        await new Promise((r) => setTimeout(r, 30));
        p = spawned[spawned.length - 1];
        p.emit('message', { type: 'ready' });
      }
    }
    assert.ok(events.every((e) => e.id === '2'), `所有 crashed/crashLoop 事件均只能属于 B（实际：${JSON.stringify(events)}）`);
    assert.ok(events.some((e) => e.id === '2' && e.status === 'crashLoop'), 'B 正常进入 crashLoop');

    // B 也进入终态，sessions 变为空
    host.stop('2');
    assert.strictEqual(host.proxied.sessions.size, 0, 'sessions 已为空');

    // 用户手动点重试/启动账号 A：重新登记入 sessions 并拉起新子进程
    const countBefore = spawned.length;
    host.start('1', cfgOf('1'));
    assert.strictEqual(host.proxied.sessions.has('1'), true, '手动重试后 A 重新登记入 sessions');
    assert.strictEqual(spawned.length, countBefore + 1, 'sessions 一度为空后能正常拉起新子进程');
    const pNew = spawned[spawned.length - 1];
    pNew.emit('message', { type: 'ready' });
    assert.deepStrictEqual(pNew.posted.filter((m) => m.type === 'start').map((m) => m.id), ['1'], '新子进程收到 A 的 start 命令');
    await host.shutdown();
  });

  // 5) R1 必改 1：A 进终态而 B 存活时，向 worker 发送 { type: 'stop', id: '1' } 销毁会话并保留子进程，不改写 A 终态、不影响 B
  await check('A 进终态而 B 存活：向 worker 发送 stop 销毁 A，保留子进程，不改写 A 终态、不影响 B', async () => {
    spawned.length = 0;
    const host = new LiteHost({ dataDir: dir, respawnMs: 30 });
    const events = [];
    host.on('state', (e) => events.push(e));

    host.start('1', cfgOf('1'));
    host.start('2', cfgOf('2'));
    const p1 = spawned[0];
    p1.emit('message', { type: 'ready' });
    p1.emit('message', { type: 'state', id: '1', status: 'open' });
    p1.emit('message', { type: 'state', id: '2', status: 'open' });
    events.length = 0;
    p1.posted.length = 0;

    p1.emit('message', { type: 'state', id: '1', status: 'banned' });
    assert.ok(p1.posted.some((m) => m.type === 'stop' && m.id === '1'),
      `A 进终态而 B 存活时应向 worker 发送 { type: 'stop', id: '1' }（实际 posted：${JSON.stringify(p1.posted)}）`);
    assert.strictEqual(p1.posted.some((m) => m.type === 'shutdown'), false, 'B 仍存活时不得关停子进程');
    assert.strictEqual(host.proxied.proc, p1, '子进程继续保留运行');
    assert.strictEqual(host.proxied.sessions.has('1'), false, 'A 已从主进程 sessions 移除');
    assert.strictEqual(host.proxied.sessions.has('2'), true, 'B 仍在主进程 sessions');
    assert.deepStrictEqual(events, [{ type: 'state', id: '1', status: 'banned' }],
      `不得改写 A 终态或向 B 发异常状态（实际：${JSON.stringify(events)}）`);
    await host.shutdown();
  });

  // 6) R1 必改 1：唯一账号进终态后自动关停空闲子进程，后续手动 start 仍可重新拉起子进程并正常启动
  await check('唯一账号进终态后自动关停空闲子进程，手动 start 可重新拉起子进程', async () => {
    for (const term of ['banned', 'loggedOut']) {
      spawned.length = 0;
      const host = new LiteHost({ dataDir: dir, respawnMs: 30 });
      const events = [];
      host.on('state', (e) => events.push(e));

      host.start('1', cfgOf('1'));
      const p1 = spawned[0];
      p1.emit('message', { type: 'ready' });
      p1.emit('message', { type: 'state', id: '1', status: 'open' });
      events.length = 0;
      p1.posted.length = 0;

      p1.emit('message', { type: 'state', id: '1', status: term });
      assert.ok(p1.posted.some((m) => m.type === 'shutdown'),
        `唯一账号进入 ${term} 后应自动调用 stopIfIdle() 发送 shutdown（实际 posted：${JSON.stringify(p1.posted)}）`);
      assert.strictEqual(host.proxied.proc, null, `唯一账号进入 ${term} 后主进程不应残留子进程引用`);
      assert.strictEqual(host.running(), false, `唯一账号进入 ${term} 后 host.running() 应为 false`);
      assert.deepStrictEqual(events, [{ type: 'state', id: '1', status: term }], '终态事件照常送达且不被覆盖');

      // 等待假子进程处理 shutdown 退出，确认不会触发意外崩溃重连
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(spawned.length, 1, '空闲关停后不得自动拉起新子进程');

      // 用户后续手动点重试/启动：能正常重新拉起新子进程并下发 start
      host.start('1', cfgOf('1'));
      assert.strictEqual(spawned.length, 2, '手动 start 应拉起新子进程');
      assert.strictEqual(host.proxied.sessions.has('1'), true, '手动 start 重新登记 sessions');
      const p2 = spawned[1];
      p2.emit('message', { type: 'ready' });
      assert.deepStrictEqual(p2.posted.filter((m) => m.type === 'start').map((m) => m.id), ['1'], '新子进程收到 start');
      await host.shutdown();
    }
  });

  // 7) 边界验证：Session.stop() 绝不再发 state 覆盖终态；loggedOut 后即使 lite/<id> 已删，stop()/flush() 绝不回写磁盘
  await check('边界：Session.stop() 不发新 state；loggedOut 后 stop/flush 不回写已删 lite/<id> 目录', async () => {
    const { Session } = await import('../src/lite/session.mjs');
    const { ChatStore } = await import('../src/lite/store.mjs');
    const { makeAuthState } = await import('../src/lite/vault.mjs');
    const { DisconnectReason } = await import('baileys');
    const crypto = require('crypto');

    const keyHex = crypto.randomBytes(32).toString('hex');
    const accDir = path.join(dir, 'lite-boundary-1');
    fs.mkdirSync(accDir, { recursive: true });
    const posted = [];
    const sess = new Session({ id: '1', proxy: null, dir: accDir, key: keyHex, os: 'darwin', crm: 0 }, (m) => posted.push(m));
    sess.auth = makeAuthState(accDir, Buffer.from(keyHex, 'hex'), () => {});
    sess.store = new ChatStore(accDir, Buffer.from(keyHex, 'hex'), () => {});
    // 制造未落盘的脏数据，检验 loggedOut 后 stop() 绝不回写
    sess.auth.saveCreds();
    sess.store.setAltPn('123456789012@lid', '4915111112222@s.whatsapp.net');
    const fakeSock = { end() {} };
    sess.sock = fakeSock;

    // 触发 loggedOut
    sess.onConnection(fakeSock, { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } } });
    assert.ok(posted.some((m) => m.type === 'state' && m.status === 'loggedOut'), '发出 loggedOut 终态');
    assert.strictEqual(fs.existsSync(path.join(accDir, 'auth.enc')), false, 'loggedOut 已删除 auth.enc');
    assert.strictEqual(fs.existsSync(path.join(accDir, 'chats.enc')), false, 'loggedOut 已删除 chats.enc');

    // 模拟删号移除 lite/<id> 目录后，worker 收到 stop / shutdown 执行 s.stop()
    fs.rmSync(accDir, { recursive: true, force: true });
    posted.length = 0;
    sess.stop();
    assert.strictEqual(posted.filter((m) => m.type === 'state').length, 0, 'stop() 绝不再发任何 state 事件');
    assert.strictEqual(fs.existsSync(accDir), false, 'loggedOut 后 stop()/flush() 绝不回写已删除的 lite/<id> 目录');

    // banned 终态后调用 stop() 同样绝不再发任何 state 事件
    const accDir2 = path.join(dir, 'lite-boundary-2');
    fs.mkdirSync(accDir2, { recursive: true });
    const posted2 = [];
    const sess2 = new Session({ id: '2', proxy: null, dir: accDir2, key: keyHex, os: 'darwin', crm: 0 }, (m) => posted2.push(m));
    sess2.auth = makeAuthState(accDir2, Buffer.from(keyHex, 'hex'), () => {});
    sess2.store = new ChatStore(accDir2, Buffer.from(keyHex, 'hex'), () => {});
    const fakeSock2 = { end() {} };
    sess2.sock = fakeSock2;
    sess2.onConnection(fakeSock2, { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.forbidden } } } });
    assert.ok(posted2.some((m) => m.type === 'state' && m.status === 'banned'), '发出 banned 终态');
    posted2.length = 0;
    sess2.stop();
    assert.strictEqual(posted2.filter((m) => m.type === 'state').length, 0, 'banned 后 stop() 绝不再发任何 state 事件');
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
