// 设置 › 使用提示：
//   1. 设置侧栏「其他」里有「使用提示」，点开有四块提示
//   2. Mac 才有的两条（放在「应用程序」里、钥匙串）只在 Mac 上显示
//   3. 900×600 下标题、提示文字不超出右边
// 用真的 shell 页面 + 假的主进程（fixtures/trsettings-fake-preload.js）。用法：xvfb-run -a npx electron --no-sandbox scripts/check-settings-tips.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'trsettings-fake-preload.js'), contextIsolation: false, sandbox: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => { if (!process.env.SHOT_DIR) return; await wait(400); fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const base = { accounts: [{ id: 'a1', name: 'Lukas Becker', color: '#3b82f6', mode: 'web' }], groups: [], activeId: 'a1', collapsed: false, settings: {}, page: 'settings', team: { login: 'ok', joined: true, policy: 'optional' } };
  const open = (platform) => js((st) => { settingsTab = 'quick'; window.__cbs.state(st); }, { ...base, platform })
    .then(() => js(() => { const b = [...document.querySelectorAll('.tab')].find((x) => x.textContent === '使用提示'); if (b) b.click(); return !!b; }));
  const read = () => js(() => ({
    h1: document.querySelector('.page h1')?.textContent,
    heads: [...document.querySelectorAll('.tips h2')].map((x) => x.textContent),
    items: [...document.querySelectorAll('.tips li')].map((x) => x.textContent),
  }));
  const overflow = () => js(() => {
    const page = document.querySelector('.page');
    const right = page.getBoundingClientRect().right + 1;
    return [...page.querySelectorAll('h1, h2, li')].filter((el) => el.getBoundingClientRect().right > right).map((el) => el.textContent.slice(0, 20));
  });

  try {
    assert(await open('win32'), '设置侧栏里有「使用提示」');
    let r = await read();
    assert.strictEqual(r.h1, '使用提示');
    assert.deepStrictEqual(r.heads, ['别让号掉线', '代理', '时间和翻译', '更新']);
    assert(r.items.some((t) => t.includes('14 天')), '有手机 14 天的提示');
    assert(!r.items.some((t) => /应用程序|钥匙串/.test(t)), 'Windows 上不显示 Mac 的提示');
    assert(r.items.every((t) => !t.includes('·')), '不用中点');
    assert.deepStrictEqual(await overflow(), [], '900×600 不超出右边');
    await shot('settings-tips-win-900');

    assert(await open('darwin'));
    r = await read();
    assert(r.items.some((t) => t.includes('应用程序')) && r.items.some((t) => t.includes('钥匙串')), 'Mac 上显示 Mac 的两条');
    assert.deepStrictEqual(await overflow(), [], '900×600 不超出右边（Mac）');
    await shot('settings-tips-mac-900');

    assert.deepStrictEqual(errs, [], `页面报错：${errs.join('\n')}`);
    console.log('设置 › 使用提示自检通过');
    app.exit(0);
  } catch (e) {
    console.error(e, errs);
    app.exit(1);
  }
});
