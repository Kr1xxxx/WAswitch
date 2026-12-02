// 临时诊断（不合并）：Mac 上 Cmd+C 走「编辑」菜单 copy: → 第一响应者。看各种情况下第一响应者是不是用户在看的账号页面。
const { app, BaseWindow, WebContentsView, webContents, clipboard, Menu } = require('electron');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSelTranslate } = require('../../src/sel-translate');
const { makeCopyText } = require('../../src/copy-text');
const waPage = require('../../src/wa-page');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[${String(Date.now() - t0).padStart(6)}]`, ...a);
setTimeout(() => { log('总超时'); app.exit(2); }, 240000);
process.on('unhandledRejection', (e) => { log('出错', e && e.stack); });
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  const win = new BaseWindow({ width: 1000, height: 700, show: true });
  const names = new Map();
  const mk = (name, bounds, file) => {
    const v = new WebContentsView({ webPreferences: { sandbox: true } });
    win.contentView.addChildView(v);
    v.setBounds(bounds);
    names.set(v.webContents.id, name);
    v.webContents.on('focus', () => log(`  事件 focus: ${name}`));
    v.webContents.on('blur', () => log(`  事件 blur: ${name}`));
    return v;
  };
  const shell = mk('shell', { x: 0, y: 0, width: 200, height: 700 });
  await shell.webContents.loadURL('data:text/html,<textarea id=t>shell text</textarea>');
  const acc = mk('accA', { x: 200, y: 0, width: 600, height: 700 });
  const wc = acc.webContents;
  await wc.loadFile(path.join(__dirname, '..', 'fixtures', 'wa-selection.html'));
  const accB = mk('accB(hidden)', { x: 200, y: 0, width: 600, height: 700 });
  accB.setVisible(false);
  await accB.webContents.loadURL('data:text/html,<p id=b>hidden B page text</p>');
  // 账号页面在 shell 上面
  win.contentView.addChildView(acc);

  app.on('web-contents-created', (_e, w) => {
    setTimeout(() => {
      if (!names.has(w.id)) { names.set(w.id, /seltr/.test(w.getURL()) ? 'seltr-overlay' : `new#${w.id}`); w.on('focus', () => log(`  事件 focus: ${names.get(w.id)}`)); w.on('blur', () => log(`  事件 blur: ${names.get(w.id)}`)); }
    }, 0);
  });

  const selTr = createSelTranslate({
    win: () => win, lockLocalPage: () => {}, canShow: () => true, viewOf: () => acc,
    readSelection: (w) => waPage.readSelection(w), translate: async (t) => ({ text: `ZH:${t}` }),
    copy: (t) => makeCopyText(clipboard)(t), focus: () => { log('  selTr 还焦点 -> accA'); wc.focus(); },
  });
  selTr.watch('a1', wc);

  app.focus({ steal: true });
  win.focus();
  wc.focus();
  await wait(1000);

  const state = (label) => {
    const f = webContents.getFocusedWebContents();
    const all = webContents.getAllWebContents().map((w) => `${names.get(w.id) || w.id}=${w.isFocused() ? 'F' : '-'}`).join(' ');
    log(`${label} | app前台=${app.isActive ? app.isActive() : '-'} 窗口焦点=${win.isFocused()} getFocused=${f ? names.get(f.id) || f.id : 'null'} | ${all}`);
  };
  const select = (id) => wc.executeJavaScript(`(() => { const t = document.getElementById('${id}').firstChild; const r = document.createRange(); r.selectNodeContents(t); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return s.toString(); })()`);
  const nativeCopy = async (label, want) => {
    await clipboard.writeText('(空)');
    if (process.platform === 'darwin') Menu.sendActionToFirstResponder('copy:'); else webContents.getFocusedWebContents()?.copy();
    await wait(400);
    const got = await clipboard.readText();
    log(`${got === want ? '复制对' : '复制错'} [菜单 copy:] ${label}: 剪贴板=${JSON.stringify(got.slice(0, 40))}`);
    return got === want;
  };
  let keyOk = null;
  const keyCopy = async (label, want) => {
    if (process.platform !== 'darwin') return null;
    await clipboard.writeText('(空)');
    try {
      execFileSync('osascript', ['-e', 'tell application "System Events" to keystroke "c" using command down'], { timeout: 5000 });
    } catch (e) { if (keyOk === null) log(`  osascript 失败：${String(e.message).slice(0, 200)}`); keyOk = false; return null; }
    await wait(400);
    const got = await clipboard.readText();
    log(`${got === want ? '复制对' : '复制错'} [真按 Cmd+C] ${label}: 剪贴板=${JSON.stringify(got.slice(0, 40))}`);
    return got === want;
  };
  const both = async (label, want) => { state(label); await nativeCopy(label, want); await keyCopy(label, want); };

  const click = (type) => wc.sendInputEvent({ type, x: 300, y: 60, button: 'left', clickCount: 1 });
  const pick = async (id) => { click('mouseDown'); await wait(50); const t = await select(id); click('mouseUp'); return t; };

  log('== S0 基准：JS 选字，accA 有焦点');
  let t = await select('m1');
  await both('S0', t);

  log('== S1 第一次选字，小视图新建（立刻、0.8 秒、2 秒、4 秒后各复制一次）');
  t = await pick('m1');
  await wait(100); await both('S1 +0.1s', t);
  await wait(400); await both('S1 +0.8s', t);
  await wait(1000); await both('S1 +2s', t);
  await wait(2000); await both('S1 +4s', t);

  log('== S2 小视图已有，再选字');
  t = await pick('m2');
  await wait(800); await both('S2', t);

  log('== S3 小视图关掉后再选（空闲 30 秒关掉的情况）');
  selTr.close(); await wait(200);
  t = await pick('m1');
  await wait(100); await both('S3 +0.1s', t);
  await wait(1500); await both('S3 +1.6s', t);

  log('== S4 后台隐藏的 B 重新加载（内存回收、白屏重载、代理重连）');
  selTr.hide(); wc.focus(); await wait(200);
  t = await select('m2');
  accB.webContents.reload();
  await wait(300); await both('S4 +0.3s', t);
  await wait(2000); await both('S4 +2.3s', t);

  log('== S5 新建一个隐藏的账号页面并加载（启动、加号、回收后重建）');
  wc.focus(); await wait(200);
  t = await select('m1');
  const accC = mk('accC(hidden)', { x: 200, y: 0, width: 600, height: 700 });
  accC.setVisible(false);
  win.contentView.addChildView(acc); // 当前号放回最上面
  accC.webContents.loadURL('data:text/html,<p>C page</p>');
  await wait(300); await both('S5 +0.3s', t);
  await wait(2000); await both('S5 +2.3s', t);

  log('== S6 切号再切回（setVisible 换，切回后 focus）');
  wc.focus(); await wait(200);
  acc.setVisible(false); accB.setVisible(true); accB.webContents.focus(); await wait(300);
  accB.setVisible(false); acc.setVisible(true); wc.focus(); await wait(300);
  t = await select('m2');
  await both('S6', t);

  log('== S7 切号再切回，切回时不调 focus（MCP 切换、点侧栏以外的方式）');
  acc.setVisible(false); accB.setVisible(true); await wait(300);
  accB.setVisible(false); acc.setVisible(true); await wait(300);
  t = await select('m1');
  await both('S7', t);

  log('== S8 shell 的 textarea 有焦点时（右侧面板）');
  await shell.webContents.executeJavaScript("(() => { const t = document.getElementById('t'); t.focus(); t.select(); return 1; })()");
  shell.webContents.focus(); await wait(300);
  await both('S8 shell', 'shell text');

  log('== S9 窗口失焦再回来（切到别的软件再切回）');
  wc.focus(); await wait(200);
  t = await select('m2');
  try { execFileSync('osascript', ['-e', 'tell application "Finder" to activate'], { timeout: 5000 }); } catch (e) { log('  Finder 激活失败'); }
  await wait(1000); state('S9 在 Finder');
  app.focus({ steal: true }); win.focus(); await wait(1000);
  await both('S9 回来后', t);

  selTr.shutdown();
  log('结束');
  app.exit(0);
});
