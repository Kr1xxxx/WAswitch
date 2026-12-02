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
  const win = new BaseWindow({ width: 900, height: 600, show: true });
  log('屏幕', JSON.stringify(require('electron').screen.getPrimaryDisplay().workArea));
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
  const shell = mk('shell', { x: 0, y: 0, width: 200, height: 600 });
  await shell.webContents.loadURL('data:text/html,<textarea id=t>shell text</textarea>');
  const acc = mk('accA', { x: 200, y: 0, width: 600, height: 600 });
  const wc = acc.webContents;
  await wc.loadFile(path.join(__dirname, '..', 'fixtures', 'wa-selection.html'));
  const accB = mk('accB(hidden)', { x: 200, y: 0, width: 600, height: 600 });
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


  const clickBin = path.join(__dirname, 'click');
  const realClick = async (view, x, y, n = 1) => {
    const cb = win.getContentBounds(); const vb = view.getBounds();
    execFileSync(clickBin, [String(cb.x + vb.x + x), String(cb.y + vb.y + y), String(n)], { timeout: 5000 });
    await wait(300);
  };
  const wordAt = (id) => wc.executeJavaScript(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: Math.round(r.left + 8), y: Math.round(r.top + r.height / 2) }; })()`);
  const selNow = () => wc.executeJavaScript('getSelection().toString()');
  const dbl = async (id) => { const p = await wordAt(id); await realClick(acc, p.x, p.y, 2); await wait(200); return selNow(); };
  const blank = async () => { await wc.executeJavaScript('getSelection().removeAllRanges(); 1'); if (!win.isFocused()) { app.focus({ steal: true }); win.focus(); await wait(500); } };
  const reloadB = async () => { accB.webContents.reload(); await wait(1500); };

  log('== R0 基准：真双击选词，真 Cmd+C');
  let w = await dbl('m1');
  log(`  选到 ${JSON.stringify(w)}`);
  await wait(900); await both('R0', w);

  log('== R1 后台 B 重新加载（焦点被抢）后，真双击选词，真 Cmd+C');
  selTr.hide(); await blank(); await wait(300);
  await reloadB(); state('R1 抢走后');
  w = await dbl('m2');
  log(`  选到 ${JSON.stringify(w)}`);
  await wait(900); await both('R1', w);

  log('== R2 选好字以后，后台 B 重新加载，再按 Cmd+C');
  selTr.hide(); await blank(); await wait(300);
  w = await dbl('m1'); await wait(900);
  await reloadB();
  await both('R2', w);

  log('== R3 切号再切回不给焦点后，真双击选词');
  selTr.hide(); await blank(); await wait(300);
  acc.setVisible(false); accB.setVisible(true); await wait(300);
  accB.setVisible(false); acc.setVisible(true); await wait(300);
  state('R3 切回后');
  w = await dbl('m2'); await wait(900);
  await both('R3', w);

  log('== R4 修法（src/focus-guard.js）：看不见的页面拿到焦点就还给刚才有焦点的页面');
  const { createFocusGuard } = require('../../src/focus-guard');
  const hiddenWcs = new Set([accB.webContents]);
  const guard = createFocusGuard({ hidden: (w) => hiddenWcs.has(w), windowFocused: () => win.isFocused(), fallback: () => { log('  fallback -> accA'); wc.focus(); } });
  const giveBack = (v, name) => { hiddenWcs.add(v.webContents); guard.watch(v.webContents); };
  guard.watch(wc); guard.watch(shell.webContents);
  giveBack(accB, 'accB');
  selTr.hide(); await blank(); await wait(300);
  w = await dbl('m1'); await wait(900);
  await reloadB();
  await both('R4 选好后 B 重载', w);
  const accD = mk('accD(hidden)', { x: 200, y: 0, width: 600, height: 600 });
  accD.setVisible(false); win.contentView.addChildView(acc); giveBack(accD, 'accD');
  accD.webContents.loadURL('data:text/html,<p>D page</p>'); await wait(1500);
  await both('R4 新建 D 后', w);

  await blank();
  log('== R5 打字：B 抢走焦点后真点输入框再打字，字进了哪个页面');
  await accB.webContents.executeJavaScript("document.body.innerHTML = '<textarea id=tb></textarea>'; document.getElementById('tb').focus(); 1");
  await wc.executeJavaScript("(() => { const t = document.createElement('textarea'); t.id = 'ta'; t.style.cssText = 'position:fixed;left:10px;top:300px;width:300px;height:40px'; document.body.append(t); return 1; })()");
  const accE = mk('accE(hidden)', { x: 200, y: 0, width: 600, height: 600 });
  accE.setVisible(false); win.contentView.addChildView(acc);
  accE.webContents.loadURL('data:text/html,<textarea autofocus></textarea>'); await wait(1500);
  state('R5 E 抢走后');
  try { execFileSync('osascript', ['-e', 'tell application "System Events" to keystroke "abc"'], { timeout: 5000 }); } catch {}
  await wait(400);
  log(`  不点直接打字：accA 输入框=${JSON.stringify(await wc.executeJavaScript("document.getElementById('ta').value"))}`);
  await realClick(acc, 100, 320, 1);
  state('R5 真点输入框后');
  try { execFileSync('osascript', ['-e', 'tell application "System Events" to keystroke "xyz"'], { timeout: 5000 }); } catch {}
  await wait(400);
  log(`  点了再打字：accA 输入框=${JSON.stringify(await wc.executeJavaScript("document.getElementById('ta').value"))}`);

  log('== R6 修法：在界面输入框里打字时后台 B 重新加载，接着真打字');
  await shell.webContents.executeJavaScript("(() => { const t = document.getElementById('t'); t.value = ''; t.focus(); return 1; })()");
  shell.webContents.focus(); await wait(300);
  await reloadB(); state('R6 B 重载后');
  try { execFileSync('osascript', ['-e', 'tell application "System Events" to keystroke "hi"'], { timeout: 5000 }); } catch {}
  await wait(400);
  log(`  界面输入框=${JSON.stringify(await shell.webContents.executeJavaScript("document.getElementById('t').value"))}（要 "hi"）`);

  selTr.shutdown();
  log('结束');
  app.exit(0);
});
