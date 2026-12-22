// 把 MCP 接到 WAswitch：控制器、设置窗口和它的 IPC。
// 这部分代码不在安装包里：发版时打成单独下载的文件（见 src/mcp-module.js 和 scripts/build-mcp.js），
// 主程序下载、校验后调用 setupMcp(...)。设置窗口的页面（settings.html / settings.js / preload.js）留在安装包里，路径由 uiDir 传进来。
// 卸载时调用 dispose()：关服务、关窗口、注销 IPC，之后可以再次 setupMcp。
const { app, BrowserWindow, ipcMain, clipboard, Menu } = require('electron');
const path = require('path');
const { McpController } = require('./server');
const { editMenuTemplate, editActions } = require('../page-menu');
const copyText = require('../copy-text').makeCopyText(clipboard);

// bridgeArgs：Claude Desktop 配置里用 WAswitch 自带的 Electron 运行 stdio 桥接时的参数
// onStatus：状态变了（开关、运行、出错）时通知主程序刷新设置页
// dataDir：mcp.json、mcp-token.json 放哪（主程序传 %APPDATA%\WAswitch，账号数据搬到 D 盘也不动）
function setupMcp({ hooks, lockLocalPage, uiDir = __dirname, bridgeArgs, onStatus = () => {}, dataDir = app.getPath('userData') }) {
  let win = null;
  const controller = new McpController({
    dataDir,
    version: app.getVersion(),
    hooks,
    onChange: () => {
      if (win && !win.isDestroyed()) win.webContents.send('mcp:update', view());
      onStatus();
    },
  });

  function snippets(s) {
    if (!s.running) return { claudeCode: '', claudeDesktop: '' };
    const args = bridgeArgs || [path.join(app.getAppPath(), 'bin', 'waswitch-mcp.js')];
    return {
      claudeCode: `claude mcp add --transport http waswitch ${s.url} --header "Authorization: Bearer ${s.token}"`,
      claudeDesktop: JSON.stringify({
        mcpServers: {
          waswitch: {
            command: process.execPath,
            args,
            env: { ELECTRON_RUN_AS_NODE: '1', WASWITCH_TOKEN_FILE: s.tokenFile },
          },
        },
      }, null, 2),
    };
  }

  // 给设置窗口的数据：显示的命令里 token 打码，点“复制”时才取真实 token
  function view() {
    const s = controller.status();
    const { token, ...rest } = s;
    const shown = snippets(s);
    if (token) shown.claudeCode = shown.claudeCode.replace(token, `${token.slice(0, 4)}••••••••`);
    return { ...rest, snippets: shown };
  }

  // 用 handle() 注册，dispose() 时一起注销；严格校验仅允许独立 MCP 设置窗调用，拒绝其它 WebContents 越权
  const channels = [];
  const fromSettings = (e) => !!(win && !win.isDestroyed() && e && e.sender === win.webContents);
  const handle = (ch, fn) => {
    ipcMain.removeHandler(ch);
    ipcMain.handle(ch, (e, ...args) => {
      if (!fromSettings(e)) throw new Error('not allowed');
      return fn(e, ...args);
    });
    channels.push(ch);
  };
  handle('mcp:status', () => view());
  handle('mcp:set-enabled', async (_e, on) => { await controller.setEnabled(on); return view(); });
  handle('mcp:regenerate', async () => { await controller.regenerateToken(); return view(); });
  // 这些开关打开时不弹说明：随时能关，读对话、读消息、搜客户每次都另有确认，AI 改客户资料可以在「AI 操作记录」里撤销
  handle('mcp:set-layer2', (_e, on) => { controller.setLayer2(on); return view(); });
  handle('mcp:set-preview', (_e, on) => { controller.setPreview(on); return view(); });
  handle('mcp:set-drafts', (_e, on) => { controller.setDrafts(on); return view(); });
  handle('mcp:set-customers', (_e, on) => { controller.setCustomers(on); return view(); });
  handle('mcp:revoke-customers', (_e, key) => { controller.customerGate.revoke(key); return view(); });
  // 辅助工具：不弹窗，设置页上写清楚会发什么出去
  handle('mcp:set-helpers', (_e, on) => { controller.setHelpers(on); return view(); });
  handle('mcp:set-customer-edit', (_e, on) => { controller.setCustomerEdit(on); return view(); });
  // 撤销一条 AI 操作，返回 { view, message }
  handle('mcp:undo', (_e, id) => {
    const r = typeof id === 'string' ? controller.aiLog.undo(id) : { ok: false, message: '找不到这条记录' };
    return { view: view(), ...r };
  });
  handle('mcp:revoke', (_e, key) => { controller.gate.revoke(key); return view(); });
  // 返回有没有真的写进剪贴板：设置窗只在成功时打对勾
  handle('mcp:copy', (_e, key) => copyText(snippets(controller.status())[key]));

  function openSettings() {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
    win = new BrowserWindow({
      width: 620, height: 680, minimizable: false, maximizable: false, title: 'AI 接口设置',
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
  }

  return { controller, openSettings, closeSettings, init: () => controller.init(), close: () => controller.close(), dispose };
}

module.exports = { setupMcp };
