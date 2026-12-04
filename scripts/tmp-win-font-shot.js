// 临时：Windows 上截组件总览页，before = MiSans（yahei-standin.css 顶替），after = 系统微软雅黑。PR 合并前删掉。
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
const DSF = Number(process.env.DSF || 1);
app.commandLine.appendSwitch('force-device-scale-factor', String(DSF));
app.whenReady().then(async () => {
  const out = path.join(process.cwd(), 'shots');
  fs.mkdirSync(out, { recursive: true });
  const w = new BrowserWindow({ show: true, x: 0, y: 0, width: 752, height: 900, useContentSize: true, frame: false, backgroundColor: '#ffffff' });
  for (const variant of ['before', 'after']) {
    await w.loadFile(path.join(__dirname, 'visual', 'components.html'));
    const js = (c) => w.webContents.executeJavaScript(c);
    if (variant === 'after') await js(`document.querySelector('link[href="yahei-standin.css"]').remove(); 1`);
    await js(`(async () => { await document.fonts.ready; await new Promise(r => setTimeout(r, 800)); await document.fonts.ready; return 1; })()`);
    const fam = await js(`getComputedStyle(document.body).fontFamily`);
    process.stdout.write(`${variant} body font: ${fam}\n`);
    const dbg = w.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const shots = await js(`[...document.querySelectorAll('section[data-shot]')].map((s) => s.dataset.shot)`);
    for (const name of shots) {
      const r = await js(`(() => { const s = document.querySelector('section[data-shot="${name}"]'); s.scrollIntoView({ block: 'start' }); const b = s.getBoundingClientRect(); return { x: Math.round(b.left + scrollX), y: Math.round(b.top + scrollY), width: Math.round(b.width), height: Math.round(b.height) }; })()`);
      await new Promise((r) => setTimeout(r, 150));
      const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', clip: { ...r, scale: 1 } });
      fs.writeFileSync(path.join(out, `${name}-${DSF}x-${variant}.png`), Buffer.from(shot.data, 'base64'));
    }
  }
  // 系统里真的有雅黑吗：用 canvas 量宽度比对
  const probe = await w.webContents.executeJavaScript(`(() => { const c = document.createElement('canvas').getContext('2d'); const m = (f) => { c.font = '14px ' + f; return c.measureText('翻译设置客户').width; }; return { yahei: m('"Microsoft YaHei"'), fallback: m('monospace') }; })()`);
  process.stdout.write(`probe ${JSON.stringify(probe)}\n`);
  app.exit(0);
});
