// 自检：WhatsApp 页面在卡片里四边各收 4px、圆角 10（main.js 的 layout()、VIEW_INSET、VIEW_RADIUS）。
// 用真的主进程：窗口 1440×900 和最小的 900×600，侧栏展开、收起，工作台开、关，各看一遍 layout() 给页面的位置，
// 和软件界面里卡片内容区（#body 减去 #panel）对一下；顶栏「常用资料」开着时也一样（页面在资料条下面）。账号的代理指向关着的端口，不联网。
// 最后走一遍主进程自己的「常用资料」拖动守卫（startDrag 换成记录，不真的拖）：开着才拖，锁着、别的页、关着、轻量号都不拖。
// 运行：xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/check-view-inset.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const electron = require('electron');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-inset-'));
  const profile = path.join(home, 'waswitch');
  const dead = await freePort();
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'accounts.json'), JSON.stringify([{
    id: '1', name: '测试号', color: '#16A34A', proxy: `socks5://127.0.0.1:${dead}`, mode: 'web', primary: true,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: 1 },
  }, {
    // 轻量号：常用资料只给网页号，切到这个号时拖动要被拒（fixtures/view-inset-main.js 最后一段）
    id: '2', name: '轻量号', color: '#2563EB', proxy: `socks5://127.0.0.1:${dead}`, mode: 'lite', primary: false,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: 2 },
  }, {
    // 不走代理的网页号：页面由 fixtures/view-inset-main.js 自己给，能真的显示出来，拿来查收侧栏、开关工作台时谁先谁后
    id: '3', name: '能打开的号', color: '#EA580C', proxy: '', mode: 'web', primary: false,
    fingerprint: { version: 2, os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux', region: 'SG', seed: 3 },
  }]));
  const child = spawn(electron, ['--no-sandbox', path.join(__dirname, 'fixtures', 'view-inset-main.js')],
    { env: { ...process.env, WASWITCH_TEST_PROFILE: profile }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 240000);
  const code = await new Promise((r) => child.on('exit', (c) => r(c)));
  clearTimeout(timer);
  for (const line of err.split('\n')) if (/^(通过|失败|说明)|VIEW-INSET/.test(line)) console.log(line);
  fs.rmSync(home, { recursive: true, force: true });
  // 窗口崩了 Electron 也可能退出 0：只认最后写出的 PASS
  if (code !== 0 || !/VIEW-INSET PASS/.test(err)) {
    if (!/VIEW-INSET/.test(err)) console.error(err.split('\n').slice(-20).join('\n'));
    console.error('check-view-inset 失败');
    process.exit(1);
  }
  console.log('check-view-inset OK');
})();
