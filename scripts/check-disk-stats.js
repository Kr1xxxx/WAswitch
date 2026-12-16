// 自检：本机文件大小（src/disk-stats.js）
// 1. collect：待传文件没有算 0；只数号文件夹里的 .json（_out、点开头的文件夹、.broken-*、别的后缀不算）；
//    600 KB 的文件算进「最大」和「超过 500 KB」；200 个文件夹、20000 个文件的上限；读不了的文件夹跳过；
//    待传文件、译文文件夹读不了（不是没有）时抛出；从不读文件内容。
// 2. formatLine：每个数最多 999999；整行过日志脱敏（scrubLine）和诊断脱敏（stripPii）后一字不变，带时间前缀也一样。
// 3. createDiskWatch：60 秒后第一次，之后每 24 小时；定时器 unref；退出中不量；失败只记一次「没量成」；
//    forDiag 等不到 2 秒就用上次的结果。
// 运行：node scripts/check-disk-stats.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ds = require('../src/disk-stats');
const { scrubLine } = require('../src/log-upload');
const { stripPii } = require('../src/diag-copy');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-stats-'));
const put = (rel, bytes) => {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.alloc(bytes, 0x20));
  return f;
};

// 记下所有调用，证明从不读内容
function spyFs(base = fs.promises, override = {}) {
  const calls = [];
  const wrap = (name) => (...args) => {
    calls.push(name);
    if (override[name]) return override[name](base, ...args);
    return base[name](...args);
  };
  return {
    calls,
    fsp: {
      stat: wrap('stat'),
      readdir: wrap('readdir'),
      readFile: wrap('readFile'),
      open: wrap('open'),
    },
  };
}

function assertClean(line) {
  assert.strictEqual(scrubLine(line), line, `日志脱敏改了这一行：${line}`);
  assert.strictEqual(stripPii(line), line, `诊断脱敏改了这一行：${line}`);
  const stamped = `${new Date(Date.UTC(2026, 11, 16, 3, 4, 5, 678)).toISOString()} [log] ${line}`;
  assert.strictEqual(scrubLine(stamped), stamped, `带时间前缀后日志脱敏改了这一行：${stamped}`);
  assert.ok(!/\d{7,}/.test(line), '不能有 7 位以上的连续数字');
  assert.ok(!line.includes('·'), '不能有中点');
}

(async () => {
  await test('1. 没有待传文件、没有译文文件夹：全是 0', async () => {
    const r = await ds.collect({ queueFile: path.join(tmp, 'nope', 'crm-queue.bin'), trDir: path.join(tmp, 'nope-tr') });
    assert.deepStrictEqual(r, { queueKb: 0, files: 0, totalMb: 0, maxKb: 0, over500: 0 });
  });

  await test('2. 只数号文件夹里的 .json；_out、点开头的文件夹、.broken-*、别的后缀、子文件夹不算；从不读内容', async () => {
    const tr = path.join(tmp, 'tr');
    const queue = put('userData/crm-queue.bin', 3 * 1024 + 1); // 3 KB 多一点：向上取整到 4
    put('tr/1001/aaaaaaaaaaaaaaaa.json', 600 * 1024);
    put('tr/1001/bbbbbbbbbbbbbbbb.json', 100 * 1024);
    put('tr/1001/_chats.json', 1024);
    put('tr/1001/cccccccccccccccc.json.broken-1765000000000', 900 * 1024);
    put('tr/1001/notes.txt', 900 * 1024);
    fs.mkdirSync(path.join(tr, '1001', 'sub.json'), { recursive: true }); // 名字像 .json 的文件夹
    put('tr/1002/dddddddddddddddd.json', 501 * 1024);
    put('tr/_out/replies.json', 2 * 1024 * 1024);
    put('tr/.trash/eeeeeeeeeeeeeeee.json', 2 * 1024 * 1024);
    put('tr/loose.json', 2 * 1024 * 1024); // 直接放在译文文件夹下的文件不算
    const spy = spyFs();
    const r = await ds.collect({ queueFile: queue, trDir: tr, fsp: spy.fsp });
    assert.deepStrictEqual(r, { queueKb: 4, files: 4, totalMb: 2, maxKb: 600, over500: 2 });
    assert.ok(!spy.calls.includes('readFile') && !spy.calls.includes('open'), '不读文件内容');
    const line = ds.formatLine(r);
    assert.strictEqual(line, '本机文件：待传文件 4 KB；译文文件 4 个，共 2 MB，最大 600 KB，超过 500 KB 的 2 个');
    assert.ok(!/aaaa|bbbb|1001|1002|_chats|json|crm-queue/.test(line), '日志里没有文件名和编号');
    assertClean(line);
  });

  await test('3. 上限：200 个文件夹、20000 个文件；stat 每批最多 16 个', async () => {
    const dirs = Array.from({ length: 250 }, (_, i) => ({ name: String(5000 + i), isDirectory: () => true }));
    const many = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(16, '0')}.json`);
    let inFlight = 0;
    let peak = 0;
    let dirReads = 0;
    const fake = {
      readdir: async (p, opts) => {
        if (opts && opts.withFileTypes) return dirs;
        dirReads += 1;
        return many;
      },
      stat: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight -= 1;
        return { size: 1024, isFile: () => true };
      },
    };
    const r = await ds.collect({ queueFile: '', trDir: '/tr', fsp: fake });
    assert.strictEqual(r.files, 20000, '最多 20000 个文件');
    assert.ok(dirReads <= 200, `最多读 200 个文件夹，读了 ${dirReads}`);
    assert.ok(peak <= ds.BATCH, `stat 同时最多 ${ds.BATCH} 个，实际 ${peak}`);
    dirReads = 0;
    const few = ['a.json'];
    fake.readdir = async (p, opts) => {
      if (opts && opts.withFileTypes) return dirs;
      dirReads += 1;
      return few;
    };
    const r2 = await ds.collect({ queueFile: '', trDir: '/tr', fsp: fake });
    assert.strictEqual(dirReads, 200, '文件少时停在 200 个文件夹');
    assert.strictEqual(r2.files, 200);
  });

  await test('4. 读不了的号文件夹、刚好被删的文件跳过；待传文件或译文文件夹读不了（不是没有）就抛出', async () => {
    const tr = path.join(tmp, 'tr4');
    put('tr4/2001/ffffffffffffffff.json', 2048);
    put('tr4/2002/gggggggggggggggg.json', 2048);
    put('tr4/2002/hhhhhhhhhhhhhhhh.json', 2048);
    const eacces = () => Object.assign(new Error('denied'), { code: 'EACCES' });
    const spy = spyFs(fs.promises, {
      readdir: (base, p, opts) => (p.endsWith('2001') ? Promise.reject(eacces()) : base.readdir(p, opts)),
      stat: (base, p) => (p.endsWith('hhhhhhhhhhhhhhhh.json') ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : base.stat(p)),
    });
    const r = await ds.collect({ queueFile: '', trDir: tr, fsp: spy.fsp });
    assert.deepStrictEqual(r, { queueKb: 0, files: 1, totalMb: 1, maxKb: 2, over500: 0 });

    const badTop = spyFs(fs.promises, { readdir: () => Promise.reject(eacces()) });
    await assert.rejects(ds.collect({ queueFile: '', trDir: tr, fsp: badTop.fsp }), /denied/);
    const badQueue = spyFs(fs.promises, { stat: () => Promise.reject(eacces()) });
    await assert.rejects(ds.collect({ queueFile: path.join(tmp, 'q'), trDir: '', fsp: badQueue.fsp }), /denied/);
  });

  await test('5. 每个数最多 999999；0、平常、封顶三种值都过两种脱敏不变', async () => {
    const huge = {
      readdir: async (p, opts) => (opts && opts.withFileTypes ? [{ name: '1', isDirectory: () => true }] : ['a.json', 'b.json']),
      stat: async () => ({ size: 5e12, isFile: () => true }),
    };
    const r = await ds.collect({ queueFile: '/q', trDir: '/tr', fsp: huge });
    assert.deepStrictEqual(r, { queueKb: 999999, files: 2, totalMb: 999999, maxKb: 999999, over500: 2 });
    const zero = ds.formatLine({ queueKb: 0, files: 0, totalMb: 0, maxKb: 0, over500: 0 });
    const typical = ds.formatLine({ queueKb: 3225, files: 1234, totalMb: 204, maxKb: 1873, over500: 3 });
    const capped = ds.formatLine({ queueKb: 5e9, files: 5e9, totalMb: 5e9, maxKb: 5e9, over500: 5e9 });
    assert.strictEqual(typical, '本机文件：待传文件 3225 KB；译文文件 1234 个，共 204 MB，最大 1873 KB，超过 500 KB 的 3 个');
    assert.ok(/^本机文件：待传文件 999999 KB；译文文件 999999 个，共 999999 MB，最大 999999 KB，超过 500 KB 的 999999 个$/.test(capped), capped);
    for (const line of [zero, typical, capped]) assertClean(line);
    assert.strictEqual(ds.formatLine(null), ds.NOT_MEASURED);
    assertClean(ds.NOT_MEASURED);
    assertClean(ds.FAILED);
  });

  // 假定时器：记下延时和 unref，手动触发
  function fakeTimers() {
    const list = [];
    const mk = (kind) => (fn, ms) => {
      const t = { kind, fn, ms, unrefd: false, cleared: false, unref() { this.unrefd = true; return this; } };
      list.push(t);
      return t;
    };
    return {
      list,
      timers: {
        setTimeout: mk('timeout'),
        setInterval: mk('interval'),
        clearTimeout: (t) => { if (t) t.cleared = true; },
        clearInterval: (t) => { if (t) t.cleared = true; },
      },
    };
  }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

  await test('6. 定时：start 后 60 秒第一次、之后每 24 小时；都 unref；只 start 一次；退出中不量', async () => {
    const ft = fakeTimers();
    const logs = [];
    let quitting = false;
    let runs = 0;
    const w = ds.createDiskWatch({
      paths: () => ({ queueFile: 'q', trDir: 't' }),
      log: (s) => logs.push(s),
      isQuitting: () => quitting,
      collectFn: async () => { runs += 1; return { queueKb: 1, files: 2, totalMb: 3, maxKb: 4, over500: 0 }; },
      timers: ft.timers,
    });
    w.start();
    w.start();
    assert.strictEqual(ft.list.length, 1, '只排一次');
    const first = ft.list[0];
    assert.strictEqual(first.ms, 60 * 1000);
    assert.ok(first.unrefd, '第一次的定时器要 unref');
    assert.strictEqual(runs, 0, '还没到 60 秒不量');
    first.fn();
    await flush();
    assert.strictEqual(runs, 1);
    assert.deepStrictEqual(logs, ['本机文件：待传文件 1 KB；译文文件 2 个，共 3 MB，最大 4 KB，超过 500 KB 的 0 个']);
    const every = ft.list.find((t) => t.kind === 'interval');
    assert.ok(every && every.ms === 24 * 3600 * 1000 && every.unrefd, '之后每 24 小时，定时器 unref');
    quitting = true;
    every.fn();
    await flush();
    assert.strictEqual(runs, 1, '退出中不量');
    assert.strictEqual(logs.length, 1);

    const ft2 = fakeTimers();
    let runs2 = 0;
    const w2 = ds.createDiskWatch({ paths: () => ({}), log: () => {}, isQuitting: () => true, collectFn: async () => { runs2 += 1; return {}; }, timers: ft2.timers });
    w2.start();
    ft2.list[0].fn();
    await flush();
    assert.strictEqual(runs2, 0, '60 秒到时已在退出：不量也不排每天的');
    assert.ok(!ft2.list.some((t) => t.kind === 'interval'));
  });

  await test('7. 量失败只记一次「没量成」，量成后再失败再记', async () => {
    const ft = fakeTimers();
    const logs = [];
    let fail = true;
    const w = ds.createDiskWatch({
      paths: () => ({}),
      log: (s) => logs.push(s),
      collectFn: async () => { if (fail) throw new Error('x'); return { queueKb: 0, files: 0, totalMb: 0, maxKb: 0, over500: 0 }; },
      timers: ft.timers,
    });
    await w.tick();
    await w.tick();
    assert.deepStrictEqual(logs, [ds.FAILED]);
    fail = false;
    await w.tick();
    fail = true;
    await w.tick();
    assert.deepStrictEqual(logs, [ds.FAILED, ds.formatLine({ queueKb: 0, files: 0, totalMb: 0, maxKb: 0, over500: 0 }), ds.FAILED]);
  });

  await test('8. forDiag：量得快就用新的；2 秒内量不完或出错就用上次的；从没量过是 null', async () => {
    const ft = fakeTimers();
    let mode = 'ok';
    let n = 0;
    let release = null;
    const w = ds.createDiskWatch({
      paths: () => ({}),
      log: () => {},
      collectFn: () => {
        n += 1;
        if (mode === 'ok') return Promise.resolve({ queueKb: n, files: 0, totalMb: 0, maxKb: 0, over500: 0 });
        if (mode === 'fail') return Promise.reject(new Error('x'));
        return new Promise((r) => { release = r; });
      },
      timers: ft.timers,
    });
    mode = 'fail';
    assert.strictEqual(await w.forDiag(), null, '从没量成过：null');
    mode = 'ok';
    const a = await w.forDiag();
    assert.strictEqual(a.queueKb, 2);
    mode = 'slow';
    const p = w.forDiag();
    await flush();
    const timer = ft.list.filter((t) => t.kind === 'timeout' && !t.cleared && t.ms === 2000).pop();
    assert.ok(timer, '最多等 2 秒');
    timer.fn();
    assert.strictEqual((await p).queueKb, 2, '等不到就用上次的');
    release({ queueKb: 99, files: 0, totalMb: 0, maxKb: 0, over500: 0 });
    await flush();
    assert.strictEqual(w.last.queueKb, 99, '慢的那次量完后记下来，下次用');
    mode = 'fail';
    assert.strictEqual((await w.forDiag()).queueKb, 99, '出错用上次的');
  });

  await test('9. 译文还没开始存（trDir 是 null）：不算 0 个，整行是「没量到」', async () => {
    const queue = put('userData9/crm-queue.bin', 2048);
    const spy = spyFs();
    assert.strictEqual(await ds.collect({ queueFile: queue, trDir: null, fsp: spy.fsp }), null);
    assert.strictEqual(spy.calls.length, 0, '不去读');
    const logs = [];
    const ft = fakeTimers();
    const w = ds.createDiskWatch({ paths: () => ({ queueFile: queue, trDir: null }), log: (s) => logs.push(s), timers: ft.timers });
    await w.tick();
    assert.deepStrictEqual(logs, [ds.NOT_MEASURED]);
    assert.strictEqual(await w.forDiag(), null);
    assert.ok(!logs.some((l) => l.includes('译文文件 0 个')));
  });

  await test('10. stat / readdir 一直不回：30 秒后算没量成，下一次重新量，不让以后每天的都停掉', async () => {
    const ft = fakeTimers();
    const logs = [];
    let hang = true;
    let readdirs = 0;
    const fakeFs = {
      readdir: (p, opts) => {
        readdirs += 1;
        if (hang) return new Promise(() => {}); // 永远不回
        return Promise.resolve(opts && opts.withFileTypes ? [] : []);
      },
      stat: () => (hang ? new Promise(() => {}) : Promise.reject(Object.assign(new Error('no'), { code: 'ENOENT' }))),
    };
    const w = ds.createDiskWatch({
      paths: () => ({ queueFile: '', trDir: '/tr' }),
      log: (s) => logs.push(s),
      collectFn: (p) => ds.collect({ ...p, fsp: fakeFs }),
      timers: ft.timers,
    });
    const runTimer = () => ft.list.filter((t) => t.kind === 'timeout' && !t.cleared && t.ms === ds.RUN_MS).pop();
    const t1 = w.tick();
    await flush();
    assert.strictEqual(readdirs, 1);
    const rt = runTimer();
    assert.ok(rt && rt.unrefd, '一次量最多 30 秒，定时器 unref');
    rt.fn();
    await t1;
    assert.deepStrictEqual(logs, [ds.FAILED], '超时算没量成');
    // 第二天还卡着：重新量（不是接着等上一次），只记一次没量成
    const t2 = w.tick();
    await flush();
    assert.strictEqual(readdirs, 2, '下一次是新的一次');
    runTimer().fn();
    await t2;
    assert.deepStrictEqual(logs, [ds.FAILED]);
    // 好了：照常记一行
    hang = false;
    await w.tick();
    assert.strictEqual(readdirs, 3);
    assert.deepStrictEqual(logs, [ds.FAILED, ds.formatLine({ queueKb: 0, files: 0, totalMb: 0, maxKb: 0, over500: 0 })]);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
