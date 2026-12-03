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

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
