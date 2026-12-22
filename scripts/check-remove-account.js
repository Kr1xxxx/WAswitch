// 自检：删除账号。
// 1. 删的不是正在看的号：留在原来的号上；删的是正在看的号：换到第一个；删到一个不剩：回欢迎页。
// 2. 数据还没清完时再点这个号（切过去、重新连接、删除）：不会重新启动，也不会再删一遍；轻量号同样。
// 3. 删掉的号，识图记下的说明也从记录文件里去掉。
// 做法：用一个临时配置启动真的 src/main.js（代理指向没人听的端口、域名都解析不了，不联网），
// 确认框由 fixtures/remove-account-main.js 自动点「删除」，步骤也在那里走，这里只看结果。
// 运行：node scripts/check-remove-account.js（Linux 无界面环境用 xvfb-run）
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const electron = require('electron');

// 轻量号要系统钥匙串和后台进程，这里只取 startLite 一段跑
function liteStarts(removingIds) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const at = src.indexOf('function startLite(acc) {');
  const started = [];
  const ctx = vm.createContext({
    removing: new Set(removingIds), liteProxyUrl: () => '', liteKeyOf: () => 'k', liteStates: new Map(), crmOn: () => false, process,
    liteHost: { start: (id) => started.push(id) },
  });
  vm.runInContext(`${src.slice(at, src.indexOf('\n}\n', at) + 2)}\nstartLite({ id: '1' }); startLite({ id: '2' });`, ctx);
  return started.join(',');
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-remove-'));
  fs.writeFileSync(path.join(profile, 'accounts.json'), JSON.stringify([1, 2, 3].map((i) => ({
    id: String(i), name: `测试号 ${i}`, color: '#16A34A', proxy: 'socks5://127.0.0.1:1', mode: 'web', primary: i === 1,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: i },
  }))));
  const photo = { IMG0001: { kind: 'photo', desc: '睫毛盒子', at: 1 } };
  fs.writeFileSync(path.join(profile, 'image-read.json'), JSON.stringify({ v: 1, accs: { 1: photo, 2: photo } }));
  const child = spawn(electron, ['--no-sandbox', path.join(__dirname, 'fixtures', 'remove-account-main.js')],
    { env: { ...process.env, WASWITCH_TEST_PROFILE: profile }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60 * 1000);
  await new Promise((resolve) => { child.on('close', resolve); });
  clearTimeout(timer);
  fs.rmSync(profile, { recursive: true, force: true });
  const lines = err.split('\n').filter((l) => l.startsWith('CHECK '));
  let failures = 0;
  const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
  for (const l of lines) { const { ok, text } = JSON.parse(l.slice(6)); check(ok, text); }
  check(liteStarts([]) === '1,2' && liteStarts(['1']) === '2', '正在删的轻量号不再启动');
  const done = err.includes('CHECK-DONE');
  check(done, '每一步都走完了');
  if (!done) console.error(err.slice(-4000));
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
