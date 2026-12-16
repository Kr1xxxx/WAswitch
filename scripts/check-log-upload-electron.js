// 自检：真的软件（src/main.js）启动、退出时的运行日志上传。本机假后台，已登录团队，不联网。
//   1) 上次没正常退出（留着 run.json）：第一次同步成功后传 unclean_exit，日志里的号码、邮箱已经遮掉；
//      这次的记号写好（这次的 pid）；看门进程（utilityProcess）开起来了；
//      主进程卡住（WASWITCH_TEST_LOG_STALL）：看门进程自己传 main_stuck，只传一次；
//      同步回答带 want_logs：传 requested；正常退出后 run.json 删掉，看门进程也退出。
//   2) 出错后自动重启（--crash-history 比上次启动晚）：传 crashed。
//   2b) 上次去装更新、这次版本没变：传 update_failed。
//   3) 上次去装更新、这次已经是新版本：什么都不传。
//   4) 主进程被强行结束：run.json 留着，看门进程自己退出。
// 运行：xvfb-run -a node scripts/check-log-upload-electron.js
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const electron = require('electron');
const { teamOn, CLOUD_MAIN, TOKEN } = require('./fixtures/cloud-team');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { for (let t = 0; t < ms; t += 200) { if (await fn()) return true; await sleep(200); } return !!(await fn()); };

const srv = { logs: [], syncs: 0, wantOnce: false };
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    const route = String(req.url).replace(/^\/api\/device\//, '');
    if (route === 'policy') return json(200, { v: 1, login: 'off' });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { ok: false, error: 'login_required' });
    if (route === 'sync') {
      srv.syncs += 1;
      const want = srv.wantOnce;
      srv.wantOnce = false;
      return json(200, { ok: true, seats: [], cursor: 0, next_sync_s: 60, allow_private: true, login: 'off', user: { name: 'Emma Schneider' }, ...(want ? { want_logs: true } : {}) });
    }
    if (route === 'logs' && req.method === 'POST') {
      srv.logs.push({ bytes: Buffer.byteLength(raw), body: JSON.parse(raw) });
      return json(200, { ok: true });
    }
    return json(404, { ok: false, error: 'not_found' });
  });
});

// 这个进程的子孙里有没有看门进程（Node 服务类型的 utility 进程；没有轻量号，只会是它）
function watchdogPids(rootPid) {
  let out = '';
  try { out = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }); } catch { return []; }
  const rows = out.trim().split('\n').map((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); return m && { pid: +m[1], ppid: +m[2], args: m[3] }; }).filter(Boolean);
  const mine = new Set([rootPid]);
  for (let changed = true; changed;) { changed = false; for (const r of rows) if (!mine.has(r.pid) && mine.has(r.ppid)) { mine.add(r.pid); changed = true; } }
  return rows.filter((r) => mine.has(r.pid) && /--type=utility/.test(r.args) && /node\.mojom\.NodeService/.test(r.args)).map((r) => r.pid);
}

function launch(env, extraArgs = []) {
  const child = spawn(electron, ['--no-sandbox', CLOUD_MAIN, ...extraArgs], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const add = (c) => { log = (log + c).slice(-20000); };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
  return { child, exited, log: () => log };
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-logup-'));
  const profile = path.join(home, 'waswitch');
  const env = teamOn(profile, url);
  const runFile = path.join(profile, 'run.json');
  const logDir = path.join(profile, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, `waswitch-${new Date().toISOString().slice(0, 10)}.log`), 'earlier run: chat with +4915112345678 emma.schulz@example.de\n');
  fs.writeFileSync(runFile, JSON.stringify({ pid: 1, version: '1.0.0', started_at: Date.now() - 60000 }));

  let failures = 0;
  const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
  const reasons = () => srv.logs.map((l) => l.body.reason);
  const running = [];
  try {
    // 1) 上次没正常退出
    // 心跳 0.5 秒、5 秒没心跳算卡住；启动 8 秒后主进程卡 10 秒
    let app = launch({ ...env, WASWITCH_TEST_WATCHDOG: '500,5000,250', WASWITCH_TEST_LOG_STALL: '8000,10000' });
    running.push(app.child);
    check(await waitFor(() => reasons().includes('unclean_exit'), 30000), `第一次同步后传了 unclean_exit（${reasons()}；${app.log().slice(-600)}）`);
    const first = srv.logs.find((l) => l.body.reason === 'unclean_exit');
    if (first) {
      const b = first.body;
      check(b.v === 1 && b.meta && b.meta.platform === 'linux' && typeof b.meta.app_version === 'string' && b.meta.uptime_s >= 0, `请求体格式对（${JSON.stringify(b.meta)}）`);
      check(b.text.includes('earlier run') && !b.text.includes('4915112345678') && !b.text.includes('emma.schulz') && b.text.includes('***5678'), '日志里号码、邮箱已遮掉');
      check(!b.text.includes(TOKEN), '日志里没有令牌');
      check(first.bytes <= 256 * 1024, `请求体 ≤ 256 KB（${first.bytes}）`);
    }
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(runFile, 'utf8')); } catch {}
    check(marker && marker.pid !== 1 && marker.started_at > 0, `这次的运行记号写好了（${JSON.stringify(marker)}）`);
    check(await waitFor(() => watchdogPids(app.child.pid).length === 1, 10000), '看门进程开起来了');
    const wd = watchdogPids(app.child.pid);
    check(await waitFor(() => reasons().includes('main_stuck'), 20000), `主进程卡住时看门进程传了 main_stuck（${reasons()}）`);
    const stuck = srv.logs.find((l) => l.body.reason === 'main_stuck');
    if (stuck) check(!stuck.body.text.includes('4915112345678') && stuck.body.text.includes('原因 main_stuck'), '看门进程传的也遮过、带头');
    await waitFor(() => app.log().includes('[test] 主进程恢复'), 15000);
    await sleep(2000);
    check(reasons().filter((r) => r === 'main_stuck').length === 1, `一次卡住只传一次（${reasons()}）`);
    srv.wantOnce = true;
    check(await waitFor(() => reasons().includes('requested'), 90000), `后台要日志（want_logs）时传了 requested（${reasons()}）`);
    app.child.kill('SIGTERM');
    const ex = await Promise.race([app.exited, sleep(20000).then(() => null)]);
    check(!!ex, `收到 SIGTERM 正常退出（${JSON.stringify(ex)}）`);
    check(!fs.existsSync(runFile), '正常退出后 run.json 删掉了');
    check(await waitFor(() => wd.every((p) => { try { process.kill(p, 0); return false; } catch { return true; } }), 10000), '看门进程跟着退出了');

    // 2) 出错后自动重启
    const before = srv.logs.length;
    fs.writeFileSync(runFile, JSON.stringify({ pid: 2, version: '1.0.0', started_at: Date.now() - 5000 }));
    app = launch(env, [`--crash-history=${Date.now() - 1000}`]);
    running.push(app.child);
    check(await waitFor(() => srv.logs.slice(before).some((l) => l.body.reason === 'crashed'), 30000), `出错重启后传了 crashed（${reasons().slice(before)}）`);
    app.child.kill('SIGTERM');
    await Promise.race([app.exited, sleep(20000)]);

    check(!fs.existsSync(runFile), '第 2 次也正常退出了');

    // 2b) 上次去装更新，这次版本还是旧的：传 update_failed
    const before2b = srv.logs.length;
    fs.writeFileSync(runFile, JSON.stringify({ pid: 3, version: '1.0.0', started_at: Date.now() - 5000, installing: '99.0.0' }));
    app = launch(env);
    running.push(app.child);
    check(await waitFor(() => srv.logs.slice(before2b).some((l) => l.body.reason === 'update_failed'), 30000), `更新没装上传了 update_failed（${reasons().slice(before2b)}）`);
    app.child.kill('SIGTERM');
    await Promise.race([app.exited, sleep(20000)]);

    // 3) 上次去装更新，这次已经是那个版本（装好了）：什么都不传
    const appVersion = srv.logs[0].body.meta.app_version;
    fs.writeFileSync(runFile, JSON.stringify({ pid: 4, version: '1.0.0', started_at: Date.now() - 5000, installing: appVersion }));
    const before3 = srv.logs.length;
    const syncs = srv.syncs;
    app = launch(env);
    running.push(app.child);
    await waitFor(() => srv.syncs > syncs, 30000);
    await sleep(2000);
    check(srv.syncs > syncs && srv.logs.length === before3, `更新装好后启动不传（${reasons().slice(before3)}）`);
    app.child.kill('SIGTERM');
    await Promise.race([app.exited, sleep(20000)]);

    // 4) 主进程被强行结束：记号留着（下次算没正常退出），看门进程自己退出
    app = launch({ ...env, WASWITCH_TEST_WATCHDOG: '500,60000,250' });
    running.push(app.child);
    check(await waitFor(() => watchdogPids(app.child.pid).length === 1, 30000), '看门进程开起来了（第 4 次）');
    const wd4 = watchdogPids(app.child.pid);
    app.child.kill('SIGKILL');
    await app.exited;
    check(fs.existsSync(runFile), '强行结束后 run.json 还在');
    check(await waitFor(() => wd4.every((p) => { try { process.kill(p, 0); return false; } catch { return true; } }), 15000), '主进程被强行结束后看门进程也退出了');
  } catch (e) {
    console.error(e);
    failures += 1;
  } finally {
    for (const c of running) if (c.exitCode === null) try { c.kill('SIGKILL'); } catch {}
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log(failures ? `失败 ${failures} 项` : '全部通过');
  process.exit(failures ? 1 : 0);
})();
