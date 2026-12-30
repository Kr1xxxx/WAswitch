// 把 MCP 接到 WAswitch：控制器、「连接 AI 软件」窗口和它的 IPC。
// 这部分代码不在安装包里：发版时打成单独下载的文件（见 src/mcp-module.js 和 scripts/build-mcp.js），
// 主程序下载、校验后调用 setupMcp(...)。窗口的页面（settings.html / settings.js / preload.js）和
// AI 脚本页面的预加载（script-preload.js）留在安装包里，路径由 uiDir 传进来。
// 卸载时调用 dispose()：关服务、关窗口、注销 IPC，之后可以再次 setupMcp。
const { app, BrowserWindow, ipcMain, clipboard, Menu } = require('electron');
const path = require('path');
const { McpController, CONFIRM_TIMEOUT_MS } = require('./server');
const { createSandbox } = require('./sandbox');
const connector = require('./connect');
const { editMenuTemplate, editActions } = require('../page-menu');
const copyText = require('../copy-text').makeCopyText(clipboard);

// bridgeArgs：AI 软件用 WAswitch 自带的 Electron 运行 stdio 桥接（bin/waswitch-mcp.js）时的参数
// onStatus：状态变了（开关、运行、出错）时通知主程序刷新设置页
// dataDir：mcp.json、mcp-token.json 放哪（主程序传 %APPDATA%\WAswitch，账号数据搬到 D 盘也不动）
function setupMcp({ hooks, lockLocalPage, uiDir = __dirname, bridgeArgs, onStatus = () => {}, dataDir = app.getPath('userData') }) {
  let win = null;
  const sandbox = createSandbox({ uiDir });
  const controller = new McpController({
    dataDir,
    version: app.getVersion(),
    hooks,
    runScript: sandbox.run,
    onChange: () => {
      if (win && !win.isDestroyed()) win.webContents.send('mcp:update', view());
      onStatus();
    },
  });

  // 写进 AI 软件配置里的那一项
  const bridge = (client = '') => ({
    command: process.execPath,
    args: bridgeArgs || [path.join(app.getAppPath(), 'bin', 'waswitch-mcp.js')],
    env: { ELECTRON_RUN_AS_NODE: '1', WASWITCH_TOKEN_FILE: controller.status().tokenFile, ...(client ? { WASWITCH_CLIENT: client } : {}) },
  });

  // 给没有「连接」按钮的 AI 软件
  function snippet(key) {
    const s = controller.status();
    if (key === 'command') return s.token ? `claude mcp add --transport http waswitch ${s.url} --header "Authorization: Bearer ${s.token}"` : '';
    return JSON.stringify({ mcpServers: { waswitch: bridge() } }, null, 2);
  }

  // 给窗口的数据。token 不给页面
  function view() {
    const { token, tokenFile, clients, ...rest } = controller.status();
    const targets = connector.TARGETS.map((t) => {
      const c = clients.find((x) => x.id === t.id);
      // 写进配置了、也允许了，才算连接好
      return { id: t.id, name: t.name, on: !!(c && c.allowed) && connector.stateOf(t, process.execPath) === 'on', used: !!(c && c.connected) };
    });
    return { ...rest, targets, others: clients.filter((c) => !connector.target(c.id)) };
  }

  async function connect(id) {
    const t = connector.target(id);
    if (!t) return { ok: false, message: '' };
    const none = connector.missing(t); // 没装的先说，不白问一次
    if (none) return { ok: false, message: none };
    if (!controller.allowed(id)) {
      const answer = await hooks.confirmClient({ name: t.name, known: true, timeoutMs: CONFIRM_TIMEOUT_MS, parent: win });
      if (answer !== 'allow') return { ok: false, message: '' };
    }
    const r = connector.connect(id, bridge(id));
    if (!r.ok) return r;
    controller.allow({ id, name: t.name });
    if (!controller.status().running) await controller.setEnabled(true);
    return { ok: true, message: '' };
  }

  function disconnect(id) {
    const r = connector.disconnect(id);
    if (r.ok) controller.revoke(id);
    return { ok: r.ok, message: r.ok ? '' : r.message };
  }

  // 只接受这个窗口自己发来的消息
  const channels = [];
  const fromSettings = (e) => win && !win.isDestroyed() && e.sender === win.webContents;
  const handle = (ch, fn) => {
    ipcMain.removeHandler(ch);
    ipcMain.handle(ch, (e, ...args) => {
      if (!fromSettings(e)) throw new Error('not allowed');
      return fn(...args);
    });
    channels.push(ch);
  };
  handle('mcp:status', () => view());
  handle('mcp:set-enabled', async (on) => { await controller.setEnabled(on); return view(); });
  handle('mcp:connect', async (id) => ({ ...await connect(String(id)), view: view() }));
  handle('mcp:disconnect', (id) => ({ ...disconnect(String(id)), view: view() }));
  // 自己配的 AI 软件：拒绝过的在这里改成允许，允许过的在这里收回
  handle('mcp:allow', (id) => {
    const c = controller.status().clients.find((x) => x.id === id);
    if (c) controller.allow(c);
    return view();
  });
  handle('mcp:revoke', (id) => { controller.revoke(String(id)); return view(); });
  // 撤销一条 AI 操作，返回 { view, ok, message }
  handle('mcp:undo', async (id) => {
    const r = typeof id === 'string' ? await controller.aiLog.undo(id) : { ok: false, message: '找不到这条记录' };
    return { view: view(), ...r };
  });
  // 返回有没有真的写进剪贴板：窗口只在成功时打对勾。还没开就先开，不然复制出去的连不上
  handle('mcp:copy', async (key) => {
    if (!controller.status().running) await controller.setEnabled(true);
    return copyText(snippet(key));
  });

  // 卸载时：把写进 AI 软件配置里的那一项拿掉，不然它们每次启动都报连不上
  function disconnectAll() {
    for (const t of connector.TARGETS) if (connector.stateOf(t, process.execPath) !== 'off') disconnect(t.id);
  }

  function openSettings() {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
    win = new BrowserWindow({
      width: 620, height: 680, minimizable: false, maximizable: false, title: '连接 AI 软件',
      webPreferences: { preload: path.join(uiDir, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.setMenu(null);
    lockLocalPage(win.webContents);
    const edit = editActions(win.webContents);
    win.webContents.on('context-menu', (_e, p) => {
      const items = editMenuTemplate(p, edit);
      if (items.length && win && !win.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: win });
    });
    win.loadFile(path.join(uiDir, 'settings.html'));
    win.on('closed', () => { win = null; });
  }

  function closeSettings() {
    if (win && !win.isDestroyed()) win.close();
  }

  async function dispose() {
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    for (const ch of channels) ipcMain.removeHandler(ch);
    await controller.close();
    sandbox.dispose();
  }

  return { controller, openSettings, closeSettings, disconnectAll, init: () => controller.init(), close: () => controller.close(), dispose };
}

module.exports = { setupMcp };
