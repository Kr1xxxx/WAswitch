// 浏览器缓存上限与超标静默瘦身纯 Node 自检：
// 覆盖默认常量、未超阈值跳过、超阈值仅调 clearCache + clearCodeCaches({})、
// 绝不调用 clearStorageData 且不触碰登录态存储目录、异常静默、单飞不重入、
// 延迟调度与退出清理、孤儿分区安全回收（活跃号/待撤销/24h 内/超 24h/非匹配/符号链接/损坏备份护栏），
// 以及 src/main.js 接线检查。
// 不需要 Electron，不联网。运行：node scripts/check-cache-trim.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  CacheTrimmer,
  DISK_CACHE_SIZE_BYTES,
  CACHE_TRIM_THRESHOLD_BYTES,
  CACHE_TRIM_DELAY_MS,
  ORPHAN_GRACE_MS,
} = require('../src/cache-trim');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function makeTempDir(prefix = 'waswitch-cache-trim-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedFile(filePath, sizeBytes, fill = 'a') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, fill));
}

function makeFakeSession(opts = {}) {
  const calls = [];
  const createSes = (name) => ({
    async clearCache() {
      calls.push({ name, op: 'clearCache' });
      if (opts.failClearCache && opts.failClearCache.has(name)) {
        throw new Error(`clearCache failed on ${name}`);
      }
      if (opts.onClearCache) await opts.onClearCache(name);
    },
    async clearCodeCaches(arg) {
      calls.push({ name, op: 'clearCodeCaches', arg });
      if (opts.failClearCodeCaches && opts.failClearCodeCaches.has(name)) {
        throw new Error(`clearCodeCaches failed on ${name}`);
      }
    },
    async clearStorageData() {
      calls.push({ name, op: 'clearStorageData' });
      throw new Error('绝不允许调用 clearStorageData');
    },
  });
  const map = new Map();
  return {
    calls,
    defaultSession: createSes('default'),
    fromPartition(part) {
      if (!map.has(part)) map.set(part, createSes(part));
      return map.get(part);
    },
  };
}

function makeFakeTimers() {
  let seq = 1;
  const tasks = new Map();
  return {
    tasks,
    timers: {
      setTimeout(fn, ms) {
        const id = seq++;
        const handle = { id, fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; } };
        tasks.set(id, handle);
        return handle;
      },
      clearTimeout(handle) {
        if (handle && handle.id) tasks.delete(handle.id);
      },
    },
    fireAll() {
      const list = [...tasks.values()];
      tasks.clear();
      for (const t of list) t.fn();
    },
  };
}

function seedProtectedLoginFiles(baseDir) {
  const dirs = ['IndexedDB', 'Local Storage', 'Cookies', 'Session Storage', 'Service Worker', 'Network'];
  const files = [];
  for (const d of dirs) {
    const p = path.join(baseDir, d, 'keep.dat');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `login-state-${d}`);
    files.push({ path: p, expected: `login-state-${d}` });
  }
  return files;
}

(async () => {
  console.log('浏览器缓存上限与超标静默瘦身自检（纯 Node）');

  await test('默认常量：100MB 磁盘缓存上限、150MB 瘦身阈值、15s 延迟、24h 孤儿缓冲期', async () => {
    assert.strictEqual(DISK_CACHE_SIZE_BYTES, 100 * 1024 * 1024);
    assert.strictEqual(CACHE_TRIM_THRESHOLD_BYTES, 150 * 1024 * 1024);
    assert.strictEqual(CACHE_TRIM_DELAY_MS, 15 * 1000);
    assert.strictEqual(ORPHAN_GRACE_MS, 24 * 60 * 60 * 1000);
  });

  await test('未超阈值（含刚好等于阈值）不触发清理，且不触碰未建目录的账号分区', async () => {
    const dir = makeTempDir();
    try {
      // 阈值设为 1000 字节；default 为 1000（等于阈值），wa-1 为 999（小于阈值），wa-2 无目录
      writeSizedFile(path.join(dir, 'Cache', 'a.bin'), 600);
      writeSizedFile(path.join(dir, 'Code Cache', 'js', 'b.bin'), 400);
      writeSizedFile(path.join(dir, 'Partitions', 'wa-1', 'Cache', 'c.bin'), 500);
      writeSizedFile(path.join(dir, 'Partitions', 'wa-1', 'Code Cache', 'd.bin'), 499);

      const ses = makeFakeSession();
      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: ses,
        getActiveAccountIds: () => ['1', '2'],
        getWebAccountIds: () => ['1', '2'],
        thresholdBytes: 1000,
      });

      const res = await trimmer.runOnce();
      assert.deepStrictEqual(res.trimmed, []);
      assert.strictEqual(ses.calls.length, 0);
      assert.strictEqual(res.skipped.length, 2);
      assert.ok(!fs.existsSync(path.join(dir, 'Partitions', 'wa-2')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('超过阈值时仅调用 clearCache 与 clearCodeCaches({})，绝不调用 clearStorageData 且登录态目录完好', async () => {
    const dir = makeTempDir();
    try {
      const defaultLogin = seedProtectedLoginFiles(dir);
      const wa1Dir = path.join(dir, 'Partitions', 'wa-1');
      const wa1Login = seedProtectedLoginFiles(wa1Dir);
      const wa2Dir = path.join(dir, 'Partitions', 'wa-2');
      const wa2Login = seedProtectedLoginFiles(wa2Dir);

      // default: 700 + 400 = 1100 > 1000 -> 清理
      writeSizedFile(path.join(dir, 'Cache', 'a.bin'), 700);
      writeSizedFile(path.join(dir, 'Code Cache', 'b.bin'), 400);
      // wa-1: 800 + 300 = 1100 > 1000 -> 清理
      writeSizedFile(path.join(wa1Dir, 'Cache', 'c.bin'), 800);
      writeSizedFile(path.join(wa1Dir, 'Code Cache', 'wasm', 'd.bin'), 300);
      // wa-2: 200 + 200 = 400 <= 1000 -> 跳过
      writeSizedFile(path.join(wa2Dir, 'Cache', 'e.bin'), 200);
      writeSizedFile(path.join(wa2Dir, 'Code Cache', 'f.bin'), 200);

      const ses = makeFakeSession();
      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: ses,
        getActiveAccountIds: () => ['1', '2'],
        getWebAccountIds: () => ['1', '2'],
        thresholdBytes: 1000,
      });

      const res = await trimmer.runOnce();
      assert.deepStrictEqual(res.trimmed.map((x) => x.target), ['default', 'wa-1']);
      assert.deepStrictEqual(ses.calls, [
        { name: 'default', op: 'clearCache' },
        { name: 'default', op: 'clearCodeCaches', arg: {} },
        { name: 'persist:wa-1', op: 'clearCache' },
        { name: 'persist:wa-1', op: 'clearCodeCaches', arg: {} },
      ]);
      assert.ok(ses.calls.every((c) => c.op !== 'clearStorageData'));

      for (const item of [...defaultLogin, ...wa1Login, ...wa2Login]) {
        assert.strictEqual(fs.readFileSync(item.path, 'utf8'), item.expected);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('异常静默不崩溃：单目标失败不影响其余目标完成瘦身', async () => {
    const dir = makeTempDir();
    try {
      writeSizedFile(path.join(dir, 'Cache', 'a.bin'), 1200);
      writeSizedFile(path.join(dir, 'Partitions', 'wa-1', 'Cache', 'b.bin'), 1200);
      writeSizedFile(path.join(dir, 'Partitions', 'wa-2', 'Cache', 'c.bin'), 1200);

      const ses = makeFakeSession({
        failClearCache: new Set(['default']),
        failClearCodeCaches: new Set(['persist:wa-1']),
      });
      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: ses,
        getActiveAccountIds: () => ['1', '2'],
        getWebAccountIds: () => ['1', '2'],
        thresholdBytes: 1000,
      });

      const res = await trimmer.runOnce();
      // default 和 wa-1 抛错被静默吸收，wa-2 仍然正常完成
      assert.deepStrictEqual(res.trimmed.map((x) => x.target), ['wa-2']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('单飞不重入、延迟调度与退出 stop() 清理定时器', async () => {
    const dir = makeTempDir();
    try {
      writeSizedFile(path.join(dir, 'Cache', 'a.bin'), 1200);
      writeSizedFile(path.join(dir, 'Partitions', 'wa-1', 'Cache', 'b.bin'), 1200);

      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      let clearCalls = 0;
      const ses = makeFakeSession({
        async onClearCache(name) {
          clearCalls += 1;
          if (name === 'default') await gate;
        },
      });
      const ft = makeFakeTimers();
      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: ses,
        getActiveAccountIds: () => ['1'],
        getWebAccountIds: () => ['1'],
        thresholdBytes: 1000,
        delayMs: 15000,
        timers: ft.timers,
      });

      assert.strictEqual(trimmer.schedule(), true);
      assert.strictEqual(trimmer.schedule(), false, '重复 schedule 不建第二个定时器');
      assert.strictEqual(ft.tasks.size, 1);
      const [onlyTask] = [...ft.tasks.values()];
      assert.strictEqual(onlyTask.ms, 15000);
      assert.strictEqual(onlyTask.unrefCalled, true);

      // 触发延迟任务并并发重入 runOnce()
      ft.fireAll();
      const p1 = trimmer.runOnce();
      const p2 = trimmer.runOnce();
      assert.strictEqual(p1, p2, '并发 runOnce 复用同一个 inflight Promise');
      releaseGate();
      await p1;
      assert.strictEqual(clearCalls, 2, 'default + wa-1 各执行一次，未重入');

      // stop() 清理尚未触发的定时器
      const ft2 = makeFakeTimers();
      const ses2 = makeFakeSession();
      const trimmer2 = new CacheTrimmer({
        userDataDir: dir,
        session: ses2,
        thresholdBytes: 1000,
        timers: ft2.timers,
      });
      assert.strictEqual(trimmer2.schedule(), true);
      assert.strictEqual(ft2.tasks.size, 1);
      trimmer2.stop();
      assert.strictEqual(ft2.tasks.size, 0);
      assert.strictEqual(trimmer2.schedule(), false);
      const stoppedRes = await trimmer2.runOnce();
      assert.strictEqual(stoppedRes.skipped, 'stopped');
      assert.strictEqual(ses2.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('孤儿分区安全清理：保留活跃号、待撤销号、24h 内目录、非匹配项与符号链接，仅清超 24h 孤儿', async () => {
    const dir = makeTempDir();
    const externalDir = makeTempDir('waswitch-external-');
    try {
      const parts = path.join(dir, 'Partitions');
      fs.mkdirSync(parts, { recursive: true });
      const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
      const oldTime = new Date(nowMs - ORPHAN_GRACE_MS - 60 * 1000); // 24h + 1m 前
      const freshTime = new Date(nowMs - ORPHAN_GRACE_MS + 60 * 1000); // 23h59m 前

      const mkPart = (name, mtime) => {
        const p = path.join(parts, name);
        writeSizedFile(path.join(p, 'Cache', 'x.bin'), 16);
        fs.utimesSync(p, mtime, mtime);
        return p;
      };

      const activePart = mkPart('wa-1', oldTime); // 活跃账号 -> 保留
      const undoPart = mkPart('wa-2', oldTime); // 待撤销/受保护 -> 保留
      const freshOrphan = mkPart('wa-3', freshTime); // 24h 内孤儿 -> 保留
      const oldOrphan = mkPart('wa-4', oldTime); // 超 24h 孤儿 -> 清理
      const nonMatchDir = mkPart('wa-temp', oldTime); // 非 wa-<数字> -> 保留
      const plainFile = path.join(parts, 'wa-5');
      fs.writeFileSync(plainFile, 'not-a-dir');
      fs.utimesSync(plainFile, oldTime, oldTime);

      // 符号链接指向外部目录 -> 绝不删除链接也不删除外部目录
      writeSizedFile(path.join(externalDir, 'secret.txt'), 16);
      const symlinkPart = path.join(parts, 'wa-6');
      fs.symlinkSync(externalDir, symlinkPart, 'dir');

      const ses = makeFakeSession();
      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: ses,
        getActiveAccountIds: () => ['1'],
        getWebAccountIds: () => ['1'],
        getProtectedAccountIds: () => ['2'],
        now: () => nowMs,
        thresholdBytes: 1024 * 1024,
      });

      const res = await trimmer.runOnce();
      assert.deepStrictEqual(res.orphansRemoved, ['wa-4']);
      assert.ok(fs.existsSync(activePart), '活跃号分区保留');
      assert.ok(fs.existsSync(undoPart), '待撤销账号分区保留');
      assert.ok(fs.existsSync(freshOrphan), '24h 内孤儿分区保留');
      assert.ok(!fs.existsSync(oldOrphan), '超 24h 孤儿分区已清理');
      assert.ok(fs.existsSync(nonMatchDir), '非匹配目录保留');
      assert.ok(fs.existsSync(plainFile), '同名普通文件保留');
      assert.ok(fs.lstatSync(symlinkPart).isSymbolicLink(), '符号链接未被删除');
      assert.ok(fs.existsSync(path.join(externalDir, 'secret.txt')), '符号链接目标完好');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(externalDir, { recursive: true, force: true });
    }
  });

  await test('canCleanupOrphans 返回 false 时（如 accounts.json 损坏备份存在）绝不删除孤儿分区', async () => {
    const dir = makeTempDir();
    try {
      const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
      const oldTime = new Date(nowMs - ORPHAN_GRACE_MS - 3600 * 1000);
      const oldOrphan = path.join(dir, 'Partitions', 'wa-99');
      writeSizedFile(path.join(oldOrphan, 'Cache', 'x.bin'), 16);
      fs.utimesSync(oldOrphan, oldTime, oldTime);

      const trimmer = new CacheTrimmer({
        userDataDir: dir,
        session: makeFakeSession(),
        getActiveAccountIds: () => [],
        canCleanupOrphans: () => false,
        now: () => nowMs,
        thresholdBytes: 1024 * 1024,
      });

      const res = await trimmer.runOnce();
      assert.deepStrictEqual(res.orphansRemoved, []);
      assert.ok(fs.existsSync(oldOrphan), '护栏开启时孤儿分区不被删除');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('src/cache-trim.js 与 src/main.js 接线与安全红线检查', async () => {
    const modSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cache-trim.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

    // cache-trim.js 绝不调用 clearStorageData，不含中点
    assert.ok(!/\.clearStorageData\s*\(/.test(modSrc), 'cache-trim.js 绝不调用 clearStorageData');
    assert.ok(!/[\u00B7\u30FB\uFF65\u2027\u22C5\u2219]/.test(modSrc), 'cache-trim.js 不含中点');

    // main.js 在 app.whenReady() 之前设置 disk-cache-size
    const switchIdx = mainSrc.indexOf("app.commandLine.appendSwitch('disk-cache-size'");
    const readyIdx = mainSrc.indexOf('app.whenReady()');
    assert.ok(switchIdx > 0 && readyIdx > 0 && switchIdx < readyIdx, 'disk-cache-size 必须在 app.whenReady() 之前设置');
    assert.ok(mainSrc.includes("require('./cache-trim')"), 'main.js 引入 cache-trim');

    // main.js 在 whenReady 中创建并延迟调度，且带损坏备份护栏
    const readyBody = mainSrc.slice(readyIdx);
    assert.ok(/cacheTrimmer = new CacheTrimmer\(\{/.test(readyBody), 'whenReady 创建 CacheTrimmer');
    assert.ok(readyBody.includes('cacheTrimmer.schedule()'), 'whenReady 延迟调度 cacheTrimmer');
    assert.ok(/canCleanupOrphans:\s*\(\)\s*=>\s*accountsFileOk\s*&&\s*!hasBrokenBackup\(storeFile\(\)\)/.test(readyBody), '孤儿清理带 accountsFileOk 与损坏备份护栏');

    // main.js 在 before-quit 与 session-end 清理 timer
    const beforeQuit = mainSrc.slice(mainSrc.indexOf("app.on('before-quit'"));
    assert.ok(beforeQuit.includes('cacheTrimmer?.stop()'), 'before-quit 停止 cacheTrimmer');
    const sessionEnd = mainSrc.slice(mainSrc.indexOf("win.on('session-end'"), mainSrc.indexOf("win.on('close'"));
    assert.ok(sessionEnd.includes('cacheTrimmer?.stop()'), 'session-end 停止 cacheTrimmer');
  });

  console.log(`全部通过（${passed} 项）`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
