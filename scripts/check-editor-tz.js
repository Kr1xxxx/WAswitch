// 编辑页：网页号时区固定新加坡，没有时区下拉；直连和填了代理都一样。
const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 1000, height: 760, webPreferences: {
    preload: path.join(__dirname, 'fixtures/add-menu-fake-preload.js'), contextIsolation: false, sandbox: false,
  } });
  try {
    await win.loadFile(path.join(__dirname, '../src/shell/index.html'));
    const js = code => win.webContents.executeJavaScript(code);
    await js(`(() => {
      window.__editor = { id: 'a1', isNew: false, name: 'Emma', color: '#30a46c', proxy: '', hasPassword: false,
        mode: 'web', primary: true, primaryName: 'Emma', otherDirect: [], otherLiteDirect: [], liteAvailable: true,
        platform: 'darwin', groups: [] };
      const old = window.wa;
      window.wa = new Proxy({}, { get: (_t, key) => (key === 'editorPorts' ? async () => [] : old[key]) });
      window.__cbs.state({ accounts: [], groups: [], activeId: null, page: 'editor', editorId: 'a1',
        editorNonce: 1, platform: 'darwin', collapsed: false, settings: {} });
      return true;
    })()`);
    await wait(150);
    const look = () => js(`({ select: !!document.querySelector('[aria-label="地区"]'),
      tag: [...document.querySelectorAll('#content .tags .tag')].map((t) => t.textContent).find((t) => t.startsWith('时区')) })`);
    let r = await look();
    assert.equal(r.select, false, '直连网页号没有时区下拉');
    assert.equal(r.tag, '时区：新加坡');
    await js(`(() => { const i = document.querySelector('[aria-label="代理地址"]'); i.value = 'socks5://127.0.0.1:7891'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await wait(50);
    r = await look();
    assert.equal(r.select, false, '填了代理也没有时区下拉');
    assert.equal(r.tag, '时区：新加坡');
    console.log('PASS: 编辑页时区固定新加坡');
    win.destroy(); app.exit(0);
  } catch (error) { console.error(error); win.destroy(); app.exit(1); }
}).catch(error => { console.error(error); app.exit(1); });
