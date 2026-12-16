// 自检：常用资料的拖动（src/shelf.js 的 drag）真能把文件拖进旁边的页面。
// 窗口里两个并排的 WebContentsView，分属不同的 partition（像主壳和 WhatsApp 号）：
//   左边是资料行（draggable，dragstart 里 preventDefault 后让主进程调 shelf.drag），右边是假的放下页面。
// 用 XTest（python ctypes 调 libXtst）在 xvfb 里按住资料行拖到右边松开：
//   1. 右边收到 drop，dataTransfer.files[0] 的名字和大小对
//   2. 锁着、不在账号页、资料条关着、名字不合格、不是主壳发来的：都不拖，右边什么也收不到
// 只在临时文件夹里建文件。没有 xvfb/DISPLAY、python3 或 libXtst 的机器上直接跳过。
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-shelf-drag.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { app, BrowserWindow, WebContentsView, ipcMain, nativeImage } = require('electron');
const { createShelf } = require('../src/shelf');

const skip = (why) => { console.error(`check-shelf-drag: 跳过（${why}）`); app.exit(0); };
const XTEST = `
import ctypes, sys, time
x = ctypes.cdll.LoadLibrary('libX11.so.6'); t = ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
d = ctypes.c_void_p(x.XOpenDisplay(None))
if not d.value: sys.exit(3)
if len(sys.argv) < 5: sys.exit(0)
x1, y1, x2, y2 = [int(v) for v in sys.argv[1:5]]
# 一步步挪，给系统和 Chromium 认出「开始拖」的时间；这是输入的节奏，不是等结果
t.XTestFakeMotionEvent(d, -1, x1, y1, 0); x.XFlush(d); time.sleep(0.2)
t.XTestFakeButtonEvent(d, 1, 1, 0); x.XFlush(d); time.sleep(0.2)
n = 30
for i in range(1, n + 1):
    t.XTestFakeMotionEvent(d, -1, x1 + (x2 - x1) * i // n, y1 + (y2 - y1) * i // n, 0); x.XFlush(d); time.sleep(0.05)
time.sleep(0.3)
t.XTestFakeMotionEvent(d, -1, x2 + 3, y2 + 3, 0); x.XFlush(d); time.sleep(0.2)
t.XTestFakeButtonEvent(d, 1, 0, 0); x.XFlush(d); time.sleep(0.2)
`;

if (process.platform !== 'linux') { skip('只在 Linux 的 xvfb 下跑'); return; }
if (!process.env.DISPLAY) { skip('没有 DISPLAY，用 xvfb-run 跑'); return; }
{
  const probe = spawnSync('python3', ['-c', XTEST], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) { skip('没有 python3 或 libXtst，发不了真实鼠标'); return; }
}
// 资料文件夹名里有中文。Linux 上进程的 locale 不是 UTF-8（LANG 没设或者设成没装的语言）时，
// Chromium 把非 ASCII 路径的拖动传成根目录「<root>」。软件只在 Windows、Mac 上发，这里固定用 C.UTF-8 重开一次自己。
if (process.env.SHELF_DRAG_CHILD !== '1') {
  // 临时文件夹由这一层建、等子进程退出后再删：Electron 退出时还会往 userData 里写东西
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-drag-'));
  const env = { ...process.env, SHELF_DRAG_CHILD: '1', SHELF_DRAG_TMP: dir, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
  const child = spawnSync(process.execPath, process.argv.slice(1), { env, stdio: 'inherit' });
  fs.rmSync(dir, { recursive: true, force: true });
  app.exit(child.status == null ? 1 : child.status);
  return;
}

const tmp = process.env.SHELF_DRAG_TMP;
app.setPath('userData', path.join(tmp, 'userData'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const ROW_HTML = `<!doctype html><meta charset="utf-8"><body style="margin:0">
<div id="row" draggable="true" style="height:200px">file</div>
<script>
const row = document.getElementById('row');
row.addEventListener('dragstart', (e) => { e.preventDefault(); probe.drag(row.dataset.name); });
</script></body>`;
const DROP_HTML = `<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh">
<script>
window.seen = { enter: 0, drop: 0 };
document.addEventListener('dragenter', (e) => { e.preventDefault(); window.seen.enter += 1; });
document.addEventListener('dragover', (e) => { e.preventDefault(); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  window.seen.drop += 1;
  probe.dropped([...e.dataTransfer.files].map((f) => ({ name: f.name, size: f.size })));
});
</script></body>`;
const PRELOAD = `const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('probe', {
  drag: (name) => ipcRenderer.send('shelf:drag', name),
  dropped: (files) => ipcRenderer.send('test:dropped', files),
});`;

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
// 等一个事件，带上限：上限只是防卡死，正常情况事件一来就往下走
const once = (channel, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => { ipcMain.removeListener(channel, on); resolve(null); }, ms);
  const on = (_e, v) => { clearTimeout(timer); resolve({ v }); };
  ipcMain.once(channel, on);
});

app.whenReady().then(async () => {
  try {
    const dir = path.join(tmp, 'Documents', 'WAswitch 资料');
    fs.mkdirSync(dir, { recursive: true });
    const body = Buffer.from(`%PDF-1.4\n${'Price list 2026 '.repeat(64)}\n%%EOF\n`);
    fs.writeFileSync(path.join(dir, 'Price list 2026.pdf'), body);
    fs.writeFileSync(path.join(dir, 'Lash catalogue EN.pdf'), '%PDF-1.4 catalogue');
    fs.writeFileSync(path.join(tmp, 'Documents', 'Outside.pdf'), '%PDF-1.4 outside');
    fs.writeFileSync(path.join(dir, 'setup.exe'), 'MZ');
    fs.writeFileSync(path.join(tmp, 'preload.js'), PRELOAD);
    fs.writeFileSync(path.join(tmp, 'row.html'), ROW_HTML);
    fs.writeFileSync(path.join(tmp, 'drop.html'), DROP_HTML);

    const win = new BrowserWindow({ x: 0, y: 0, width: 600, height: 400, show: true });
    const webPreferences = { preload: path.join(tmp, 'preload.js'), sandbox: false, contextIsolation: true };
    const shellView = new WebContentsView({ webPreferences });
    const dropView = new WebContentsView({ webPreferences: { ...webPreferences, partition: 'shelf-drop-check' } });
    win.contentView.addChildView(shellView);
    win.contentView.addChildView(dropView);
    shellView.setBounds({ x: 0, y: 0, width: 250, height: 400 });
    dropView.setBounds({ x: 250, y: 0, width: 350, height: 400 });
    await shellView.webContents.loadFile(path.join(tmp, 'row.html'));
    await dropView.webContents.loadFile(path.join(tmp, 'drop.html'));

    const state = { locked: false, page: 'account', open: true };
    const started = [];
    const fallbackIcon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 32, height: 32 });
    const shelf = createShelf({
      dir,
      getFileIcon: (file) => app.getFileIcon(file, { size: 'normal' }),
      fallbackIcon,
      startDrag: (item) => { started.push(item); shellView.webContents.startDrag(item); },
      showItemInFolder() {},
      openPath: async () => '',
      guards: { locked: () => state.locked, page: () => state.page, shelfOpen: () => state.open, isShellSender: (s) => s === shellView.webContents },
    });
    // 和 main.js 将来注册的一样：sender 用 IPC 事件的 e.sender
    ipcMain.on('shelf:drag', (e, name) => { ipcMain.emit('test:drag-result', e, shelf.drag(e.sender, name)); });
    const listed = await shelf.list(shellView.webContents, { create: true });
    check(listed.ok && listed.files.map((f) => f.name).join('|') === 'Lash catalogue EN.pdf|Price list 2026.pdf', `列出资料文件夹（${JSON.stringify(listed)}）`);
    check(!fallbackIcon.isEmpty(), '兜底图标不是空的');

    const b = win.getContentBounds();
    const seen = () => dropView.webContents.executeJavaScript('({ ...window.seen })');
    const pointerDrag = () => new Promise((resolve) => {
      const py = spawn('python3', ['-c', XTEST, String(b.x + 120), String(b.y + 100), String(b.x + 450), String(b.y + 250)], { stdio: 'inherit' });
      py.on('exit', resolve);
    });
    // 拖一次：返回 drag 的结果、右边收到的文件（没收到为 null）、右边的计数
    const run = async (name) => {
      await shellView.webContents.executeJavaScript(`document.getElementById('row').dataset.name = ${JSON.stringify(name)}`);
      const n = started.length;
      const result = once('test:drag-result', 15000);
      const drop = once('test:dropped', 15000);
      const done = pointerDrag();
      const r = await result;
      await done;
      // 放下发生在 startDrag 里面；没调 startDrag 就不会有 drop，不必干等
      const d = started.length > n ? await drop : null;
      return { r: r && r.v, files: d && d.v, calls: started.length - n, seen: await seen() };
    };

    const ok = await run('Price list 2026.pdf');
    const f = ok.files && ok.files[0];
    check(ok.r && ok.r.ok && ok.calls === 1, `条件都满足时调了 startDrag（${JSON.stringify(ok.r)}）`);
    check(Boolean(f) && ok.files.length === 1 && f.name === 'Price list 2026.pdf' && f.size === body.length,
      `右边页面收到 drop，文件名和大小对（${JSON.stringify(ok.files)}，应为 ${body.length} 字节）`);
    check(ok.calls === 1 && started[0].icon && !started[0].icon.isEmpty(), '拖动带的图标不是空的');

    const refused = async (why, name, set, reset) => {
      set();
      const before = await seen();
      const res = await run(name);
      reset();
      check(res.r && !res.r.ok && res.calls === 0 && res.files === null && res.seen.enter === before.enter && res.seen.drop === before.drop,
        `不拖：${why}（${JSON.stringify(res.r)}，右边 ${JSON.stringify(res.seen)}）`);
    };
    await refused('锁着', 'Price list 2026.pdf', () => { state.locked = true; }, () => { state.locked = false; });
    await refused('不在账号页', 'Price list 2026.pdf', () => { state.page = 'unreplied'; }, () => { state.page = 'account'; });
    await refused('资料条关着', 'Price list 2026.pdf', () => { state.open = false; }, () => { state.open = true; });
    await refused('名字带 ../', '../Outside.pdf', () => {}, () => {});
    await refused('名字是 ..', '..', () => {}, () => {});
    await refused('可执行文件', 'setup.exe', () => {}, () => {});
    await refused('不存在的文件', 'Gone.pdf', () => {}, () => {});

    // 不是主壳发来的：放下页面自己请求拖动
    const n = started.length;
    const other = once('test:drag-result', 5000);
    await dropView.webContents.executeJavaScript('probe.drag("Price list 2026.pdf")');
    const o = await other;
    check(o && !o.v.ok && started.length === n, `不拖：不是主壳发来的（${JSON.stringify(o && o.v)}）`);

    // 拒绝过以后照样能拖
    const again = await run('Lash catalogue EN.pdf');
    check(again.r && again.r.ok && again.files && again.files[0].name === 'Lash catalogue EN.pdf' && again.files[0].size === 18,
      `拒绝过以后照样能拖（${JSON.stringify(again.files)}）`);
  } catch (e) {
    console.log(`失败：${e && e.stack}`);
    failures += 1;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!failures) console.error('check-shelf-drag: ok');
  else console.error(`check-shelf-drag: ${failures} 项失败`);
  app.exit(failures ? 1 : 0);
});
