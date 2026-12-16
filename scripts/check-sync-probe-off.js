// 自检：只读探测（sync-probe.js）这一版先关着（ENABLED = false，2026-12-16 产品负责人定）。
//   1. ENABLED 是 false
//   2. main.js 里唯一的 createSyncProbe( 和 syncProbe.start() 都在 ENABLED 条件里；别处只用 syncProbe?. 或先判断过 syncProbe
//   3. 把 main.js 里创建、启动的那几行原样拿出来跑：关着时不建、不启动，syncProbe 是 null；开着时照常建、启动
//   4. 关着时（没有 sync-probe.json、probeLines 为空）：日志上传和「复制诊断信息」里都没有探测摘要
// 运行：node scripts/check-sync-probe-off.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const syncProbeMod = require('../src/sync-probe');
const logUpload = require('../src/log-upload');
const diagCopy = require('../src/diag-copy');

const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
let failures = 0;
const test = (name, fn) => {
  try { fn(); console.log(`通过：${name}`); } catch (e) { failures += 1; console.log(`失败：${name}\n  ${e.stack || e}`); }
};
const count = (s, sub) => s.split(sub).length - 1;
const lineOf = (s, at) => s.slice(s.lastIndexOf('\n', at) + 1, s.indexOf('\n', at));

test('1. 这一版探测是关着的（ENABLED === false）', () => {
  assert.strictEqual(syncProbeMod.ENABLED, false);
});

const CREATE = '  syncProbe = syncProbeMod.ENABLED ? syncProbeMod.createSyncProbe({';
const START = '  if (syncProbeMod.ENABLED && syncProbe) syncProbe.start();';
test('2. main.js：创建、启动都在 ENABLED 条件里，别处没有不带判断的 syncProbe.', () => {
  assert.strictEqual(count(main, 'createSyncProbe('), 1, 'createSyncProbe( 只能有一处');
  assert.strictEqual(count(main, CREATE), 1, `创建要写成「${CREATE.trim()}」`);
  assert.strictEqual(count(main, 'syncProbe.start()'), 1, 'syncProbe.start() 只能有一处');
  assert.strictEqual(count(main, START), 1, `启动要写成「${START.trim()}」`);
  const s = main.indexOf(CREATE);
  const e = main.indexOf(START);
  assert.ok(s > 0 && e > s, '启动在创建后面');
  assert.ok(main.slice(s, e).trimEnd().endsWith('}) : null;'), '关着时 syncProbe 留 null');
  // 每一处 syncProbe.xxx（不算 syncProbeMod、syncProbe?.）：要么是上面那行启动，要么同一行里先判断过 syncProbe
  const bare = [...main.matchAll(/\bsyncProbe\.(?!\.)/g)].map((m) => m.index);
  for (const at of bare) {
    const line = lineOf(main, at);
    const before = line.slice(0, at - (main.lastIndexOf('\n', at) + 1));
    assert.ok(line === START || /syncProbe (?:\?|&&) $/.test(before), `main.js 有不带判断的 syncProbe.：${line.trim()}`);
  }
});

test('3. 创建、启动那几行原样跑：关着不建不启动，开着照常', () => {
  const s = main.indexOf(CREATE);
  const e = main.indexOf(START) + START.length;
  const code = `let syncProbe = null;\n${main.slice(s, e)}\n({ syncProbe })`;
  const run = (enabled) => {
    const calls = { create: 0, start: 0 };
    const probe = { start: () => { calls.start += 1; } };
    const ctx = {
      syncProbeMod: { ENABLED: enabled, STATE_FILE: syncProbeMod.STATE_FILE, createSyncProbe: () => { calls.create += 1; return probe; } },
      path,
      app: { getPath: () => path.join(os.tmpdir(), 'not-used'), getVersion: () => '0.0.0' },
    };
    const out = vm.runInContext(code, vm.createContext(ctx));
    return { calls, probe: out.syncProbe, same: out.syncProbe === probe };
  };
  const off = run(false);
  assert.deepStrictEqual(off.calls, { create: 0, start: 0 }, '关着时不建、不启动');
  assert.strictEqual(off.probe, null, '关着时 syncProbe 是 null');
  const on = run(true);
  assert.deepStrictEqual(on.calls, { create: 1, start: 1 }, '开着时建一次、启动一次');
  assert.ok(on.same, '开着时 syncProbe 就是建出来的那个');
});

test('4. 关着时日志上传和诊断信息里没有探测摘要', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-off-'));
  try {
    const now = Date.UTC(2026, 11, 16, 4, 0, 0);
    fs.writeFileSync(path.join(dir, logUpload.logName(now)), '[12:00:00] 启动完成\n');
    const meta = { app_version: '1.0.47', platform: 'win32', arch: 'x64' };
    const absent = path.join(dir, syncProbeMod.STATE_FILE); // 关着时这个文件从来不会有
    const a = logUpload.collect({ dir, now, reason: 'requested', meta, probeFile: absent });
    const b = logUpload.collect({ dir, now, reason: 'requested', meta });
    assert.strictEqual(a, b, '没有探测文件时和不给 probeFile 一模一样');
    assert.ok(!a.includes('[sync-probe'), '日志上传里没有探测摘要');
    const input = { version: '1.0.47', platform: 'win32', arch: 'x64', now, accounts: [{ id: 'acc-1', mode: 'web', status: 'ready' }], netLog: [] };
    const d1 = diagCopy.buildDiagReport({ ...input, probeLines: [] });
    const d2 = diagCopy.buildDiagReport(input);
    assert.strictEqual(d1.text, d2.text, 'probeLines 为空时和不给一模一样');
    assert.ok(!d1.text.includes('存储探测摘要') && !d1.text.includes('[sync-probe'), '诊断信息里没有探测摘要');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failures) { console.log(`check-sync-probe-off: ${failures} 项失败`); process.exit(1); }
console.log('check-sync-probe-off: ok');
