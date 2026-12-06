// 自检：藏着的账号页面加载、重新加载时抢走的键盘焦点，马上还给刚才有焦点的页面（src/focus-guard.js，shen 2026-12-02「mac 复制不了」）。
// 1. 没装的页面确实会抢（这个自检测得出来）
// 2. 账号页面里选着字：后台的号重新加载后焦点还在账号页面，Ctrl+C 复制到选中的字
// 3. 在工作台的输入框里打字：后台的号重新加载后焦点回到输入框；两个藏着的页面同时重新加载也一样
// 4. 新建一个藏着的账号页面并加载（启动、页面重建）：同样不抢
// 5. 窗口不在前台：不动（给焦点会把窗口拉到前面）
// 6. 原来没有页面有焦点：交给 fallback
// 7. 在看的页面自己重新加载：照常拿焦点，不管
// 8. main.js 给账号页面、界面、选字小窗都装上了
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-focus-guard.js
const { app, BaseWindow, WebContentsView, webContents, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const { createFocusGuard } = require('../src/focus-guard');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.on('window-all-closed', () => {});
process.on('unhandledRejection', (e) => { console.log(`失败：中途出错 ${e && e.message}`); app.exit(1); });
setTimeout(() => { console.log('失败：60 秒没跑完'); app.exit(1); }, 60000).unref();

app.whenReady().then(async () => {
  const win = new BaseWindow({ width: 1000, height: 700, show: true });
  const hiddenSet = new Set();
  let winFocused = true;
  let fallbacks = 0;
  const mk = async (bounds, url, { hide = false } = {}) => {
    const v = new WebContentsView({ webPreferences: { sandbox: true } });
    win.contentView.addChildView(v);
    v.setBounds(bounds);
    if (hide) { v.setVisible(false); hiddenSet.add(v.webContents); }
    if (url) await v.webContents.loadURL(url);
    return v;
  };
  const shell = await mk({ x: 0, y: 0, width: 1000, height: 700 }, "data:text/html,<textarea id=dock style='position:fixed;right:10px;top:10px'></textarea>");
  const acc = await mk({ x: 200, y: 0, width: 500, height: 700 }, 'data:text/html,<p id=m>May you send tracking number please</p>');
  const bg = await mk({ x: 200, y: 0, width: 500, height: 700 }, 'data:text/html,<p>B</p>', { hide: true });
  const guard = createFocusGuard({
    hidden: (w) => hiddenSet.has(w),
    windowFocused: () => winFocused,
    focused: () => webContents.getFocusedWebContents(),
    fallback: () => { fallbacks += 1; acc.webContents.focus(); },
  });
  for (const v of [shell, acc]) guard.watch(v.webContents);
  // 账号页面盖在界面上面（跟软件里一样）
  win.contentView.addChildView(acc);
  win.focus(); acc.webContents.focus(); await wait(300);

  const focused = () => webContents.getFocusedWebContents();
  const select = () => acc.webContents.executeJavaScript("(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('m')); getSelection().removeAllRanges(); getSelection().addRange(r); return getSelection().toString(); })()");
  const copyNow = async () => { await clipboard.writeText('(空)'); const f = focused(); if (f) f.copy(); await wait(300); return clipboard.readText(); };
  const reloadBg = async () => { bg.webContents.reload(); await wait(800); };

  // 1 没装的页面会抢
  {
    const raw = await mk({ x: 200, y: 0, width: 500, height: 700 }, null, { hide: true });
    win.contentView.addChildView(acc);
    acc.webContents.focus(); await wait(200);
    await raw.webContents.loadURL('data:text/html,<p>raw</p>'); await wait(500);
    check(focused() === raw.webContents, '没装的藏着的页面一加载就把焦点抢走（自检测得出来）');
    hiddenSet.delete(raw.webContents);
    win.contentView.removeChildView(raw); raw.webContents.close();
  }
  guard.watch(bg.webContents);

  // 2 账号页面里选着字
  acc.webContents.focus(); await wait(200);
  const t = await select();
  await reloadBg();
  check(focused() === acc.webContents && !bg.webContents.isFocused(), '后台的号重新加载后，焦点还在在看的账号页面');
  check(await copyNow() === t, 'Ctrl+C 复制到账号页面里选中的字');

  // 3 工作台输入框里打字
  await shell.webContents.executeJavaScript("document.getElementById('dock').focus(); 1");
  shell.webContents.focus(); await wait(200);
  await reloadBg();
  check(focused() === shell.webContents, '后台的号重新加载后，焦点回到界面');
  check(await shell.webContents.executeJavaScript('document.activeElement && document.activeElement.id') === 'dock', '光标还在工作台的输入框里');
  shell.webContents.sendInputEvent({ type: 'char', keyCode: 'x' }); await wait(200);
  check(await shell.webContents.executeJavaScript("document.getElementById('dock').value") === 'x', '接着打的字进了输入框');

  // 3b 两个藏着的页面同一刻重新加载（回收内存一轮回收几个号、一次重连所有出问题的号）：焦点仍回到输入框，不落到账号页面
  {
    const bg2 = await mk({ x: 200, y: 0, width: 500, height: 700 }, 'data:text/html,<p>B2</p>', { hide: true });
    guard.watch(bg2.webContents);
    win.contentView.addChildView(acc);
    let ok = 0;
    for (let i = 0; i < 10; i += 1) {
      shell.webContents.focus(); await wait(150);
      bg.webContents.reload(); bg2.webContents.reload();
      await wait(600);
      if (focused() === shell.webContents && await shell.webContents.executeJavaScript('document.activeElement && document.activeElement.id') === 'dock') ok += 1;
    }
    check(ok === 10, `两个藏着的页面同时重新加载：焦点回到工作台输入框（10 次里 ${ok} 次）`);
    hiddenSet.delete(bg2.webContents);
    win.contentView.removeChildView(bg2); bg2.webContents.close();
  }

  // 3c 同一件事用假页面按实测的事件顺序走一遍（真页面上偶尔才碰到这个顺序）：
  //    输入框失去焦点 → H1 拿到 → H1 失去 → H2 拿到，焦点要还给输入框，不能因为最近失去焦点的是 H1 就交给 fallback
  {
    const { EventEmitter } = require('events');
    const fake = (name) => Object.assign(new EventEmitter(), { name, focusedNow: false, isDestroyed: () => false, isFocused() { return this.focusedNow; }, focus() { fakeFocus.push(name); } });
    const fakeFocus = [];
    let fakeFallbacks = 0;
    const S = fake('S'); const H1 = fake('H1'); const H2 = fake('H2');
    const g = createFocusGuard({ hidden: (w) => w === H1 || w === H2, windowFocused: () => true, fallback: () => { fakeFallbacks += 1; } });
    [S, H1, H2].forEach((w) => g.watch(w));
    S.emit('blur'); H1.focusedNow = true; H1.emit('focus');
    H1.emit('blur'); H1.focusedNow = false; H2.focusedNow = true; H2.emit('focus');
    await wait(50);
    check(fakeFocus.includes('S') && fakeFallbacks === 0, `两个藏着的页面接连拿焦点：还给原来的输入框（给了 ${fakeFocus.join(',') || '无'}，fallback ${fakeFallbacks} 次）`);
  }

  // 4 新建一个藏着的账号页面并加载
  acc.webContents.focus(); await wait(200);
  {
    const c = await mk({ x: 200, y: 0, width: 500, height: 700 }, null, { hide: true });
    guard.watch(c.webContents);
    win.contentView.addChildView(acc);
    await c.webContents.loadURL('data:text/html,<p>C</p>'); await wait(500);
    check(focused() === acc.webContents, '新建的藏着的账号页面加载后，焦点还在账号页面');
  }

  // 5 窗口不在前台：不动；窗口切回前台（onWindowFocus）后自动从藏着的号还给原来的可见页面，Ctrl+C 恢复可用
  acc.webContents.focus(); await wait(200);
  const tBg = await select();
  winFocused = false;
  const before = fallbacks;
  await reloadBg();
  check(bg.webContents.isFocused() && fallbacks === before, '窗口不在前台时不还焦点（不把窗口拉到前面）');
  winFocused = true;
  guard.onWindowFocus();
  await wait(250);
  check(focused() === acc.webContents && !bg.webContents.isFocused(), '窗口切回前台后：焦点从藏着的号自动还回可见账号页面');
  check(await copyNow() === tBg, '窗口切回前台后：Ctrl+C 立刻能复制到选中的字');

  // 5b 窗口失焦期间后台号抢了焦点，用户直接鼠标点进工作台激活窗口：onWindowFocus 不误抢工作台焦点
  acc.webContents.focus(); await wait(150);
  winFocused = false;
  await reloadBg();
  check(bg.webContents.isFocused(), '准备：后台号在失焦期间拿到焦点');
  winFocused = true;
  shell.webContents.focus();
  guard.onWindowFocus();
  await wait(200);
  check(focused() === shell.webContents, '用户切回时已点进工作台：onWindowFocus 不误抢焦点');

  // 6 原来没有页面有焦点（比如切号时没给焦点）：交给 fallback
  winFocused = false;
  bg.webContents.focus(); await wait(200); // 藏着的页面有焦点（失焦期间留下的），等超过 BLUR_MS 后没有页面刚失去焦点
  winFocused = true;
  await wait(600);
  const fb = fallbacks;
  await reloadBg();
  check(fallbacks === fb + 1 && focused() === acc.webContents, '刚才没有别的页面有焦点：交给 fallback（在看的账号页面）');

  // 7 在看的页面自己重新加载：不管
  shell.webContents.focus(); await wait(200);
  const fb2 = fallbacks;
  acc.webContents.reload(); await wait(800);
  check(fallbacks === fb2 && !bg.webContents.isFocused(), '在看的页面自己重新加载时不插手');

  // 8 main.js 装上了
  {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const sel = fs.readFileSync(path.join(__dirname, '..', 'src', 'sel-translate.js'), 'utf8');
    const notify = fs.readFileSync(path.join(__dirname, '..', 'src', 'notify.js'), 'utf8');
    check(/selTr\.watch\(acc\.id, wc\);\s*focusGuard\.watch\(wc\);/.test(main), 'main.js：每个账号页面都装上');
    check(/focusGuard\.watch\(shellView\.webContents\)/.test(main), 'main.js：界面装上（工作台输入框被抢时能还回去）');
    check(/watchFocus: \(wc\) => focusGuard\.watch\(wc\)/.test(main) && /deps\.watchFocus\(own\)/.test(sel), '选字小窗装上');
    check(/hidden: \(wc\) => \{[\s\S]{0,120}return !viewShown\(id\)/.test(main) && /view\.setVisible\(viewShown\(id\)\)/.test(main), '「藏着」和 layout() 显示页面用同一个判断');
    check(/win\.on\('focus'[\s\S]{0,260}focusGuard\.onWindowFocus\(\)/.test(main)
      && /win\.on\('show'[\s\S]{0,120}focusGuard\.onWindowFocus\(\)/.test(main)
      && /win\.on\('restore'[\s\S]{0,120}focusGuard\.onWindowFocus\(\)/.test(main), 'main.js：窗口 focus / show / restore 都调用 focusGuard.onWindowFocus()');
    check(/function showPage\([\s\S]{0,260}focusActive\(\)/.test(main)
      && /function openEditor\([\s\S]{0,560}if \(focus && win && !win\.isDestroyed\(\) && win\.isFocused\(\)\) focusActive\(\)/.test(main)
      && /openEditor\(null, \{ name: req\.name \}, \{ focus: byUser \}\)/.test(main)
      && /function togglePanel\([\s\S]{0,300}focusActive\(\)/.test(main), 'main.js：showPage / openEditor / togglePanel 补齐 focusActive() 且 MCP 后台不抢焦点');
    check(/else if \(this\.hooks\.focusActive\) this\.hooks\.focusActive\(\)/.test(notify), 'notify.js：非 Mac showWindow 补齐 focusActive()');
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  app.exit(failures ? 1 : 0);
});
