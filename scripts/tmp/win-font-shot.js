// 临时：在 Windows 上按 100% 缩放截组件总览页，对比内置 MiSans 和系统微软雅黑。不合并，用完删。
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const OUT = path.resolve(process.env.SHOT_OUT || 'win-font-shots');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.on('window-all-closed', () => {});

const VARIANTS = {
  misans: '',
  yahei: ':root { --font-ui: "WAswitch Inter", "Microsoft YaHei", sans-serif !important; }',
};
const SECTIONS = ['sidebar', 'workbench', 'settings', 'translate', 'buttons', 'unreplied'];

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const info = {};
  try {
    for (const [name, css] of Object.entries(VARIANTS)) {
      const w = new BrowserWindow({ show: true, x: 0, y: 0, width: 752, height: 700, useContentSize: true, backgroundColor: '#ffffff', webPreferences: { sandbox: true, contextIsolation: true } });
      await w.loadFile(path.join(__dirname, '..', 'visual', 'components.html'));
      if (css) await w.webContents.insertCSS(css);
      const js = (code) => w.webContents.executeJavaScript(code);
      await js(`(async () => { await document.fonts.ready; await new Promise((r) => setTimeout(r, 1500)); await document.fonts.ready; return 1; })()`);
      const dbg = w.webContents.debugger;
      dbg.attach('1.3');
      await dbg.sendCommand('DOM.enable');
      await dbg.sendCommand('CSS.enable');
      const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
      const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'body' });
      const { fonts } = await dbg.sendCommand('CSS.getPlatformFontsForNode', { nodeId });
      info[name] = { fonts, dpr: await js('devicePixelRatio') };
      for (const s of SECTIONS) {
        const r = await js(`(() => { const s = document.querySelector('section[data-shot="${s}"]'); if (!s) return null; const b = s.getBoundingClientRect(); return { x: Math.round(b.left + scrollX), y: Math.round(b.top + scrollY), width: Math.round(b.width), height: Math.round(b.height) }; })()`);
        if (!r) continue;
        const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...r, scale: 1 } });
        fs.writeFileSync(path.join(OUT, `${s}-${name}.png`), Buffer.from(shot.data, 'base64'));
      }
      // 再用 capturePage 截一张窗口里实际显示的样子（走合成器，和屏幕上一致）
      await js(`document.querySelector('section[data-shot="sidebar"]').scrollIntoView({ block: 'start' })`);
      await new Promise((r) => setTimeout(r, 500));
      fs.writeFileSync(path.join(OUT, `window-${name}.png`), (await w.webContents.capturePage()).toPNG());
      w.destroy();
    }
  } catch (e) {
    info.error = String(e && e.stack || e);
  }
  fs.writeFileSync(path.join(OUT, 'info.json'), JSON.stringify(info, null, 2));
  console.log(JSON.stringify(info, null, 2));
  app.exit(info.error ? 1 : 0);
});
