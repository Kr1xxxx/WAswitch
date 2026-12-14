// Actual editor renderer with synthetic IPC: stale tests must not authorize saving.
const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const RADIX = require('../src/colors/radix');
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
      window.__editor = { id: null, isNew: true, name: 'Synthetic lite', color: '#30a46c',
        proxy: 'http://tester@127.0.0.1:8080', hasPassword: false,
        mode: 'lite', primary: false,
        primaryName: 'Synthetic primary', otherDirect: [], otherLiteDirect: [], liteAvailable: true,
        platform: 'darwin', groups: [] };
      const old = window.wa;
      window.wa = new Proxy({}, { get: (_target, key) => {
        if (key === 'editorTest') return () => new Promise(resolve => { window.resolveTest = resolve; });
        if (key === 'editorPorts') return async () => [];
        return old[key];
      } });
      window.__cbs.state({ accounts: [], groups: [], activeId: null, page: 'editor', editorId: null,
        editorNonce: 1, platform: 'darwin', collapsed: false, settings: {} });
      return true;
    })()`);
    await wait(150);
    await js(`(() => {
      window.testButton = () => document.querySelector('#content [data-morph^="editorTest:"]');
      window.saveButton = () => [...document.querySelectorAll('#content button')].find(b => b.textContent.startsWith('保存'));
      window.editPassword = value => { const input = document.querySelector('[aria-label="代理密码"]'); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
      document.querySelector('.lite-risk input').checked = true;
      window.goodTest = { ok: true, ip: '192.0.2.1', country: 'TEST', ms: 1 };
      return true;
    })()`);
    // 代理地址这一排：输入框和「测试」一样高（32），上下对齐
    const proxyRow = await js(`(() => {
      const input = document.querySelector('[aria-label="代理地址"]').getBoundingClientRect();
      const btn = testButton().getBoundingClientRect();
      return { input: input.height, btn: btn.height, inputTop: input.top, btnTop: btn.top };
    })()`);
    assert.equal(proxyRow.input, 32, `proxy input height ${proxyRow.input}`);
    assert.equal(proxyRow.btn, proxyRow.input, `proxy test button ${proxyRow.btn} vs input ${proxyRow.input}`);
    assert.ok(Math.abs(proxyRow.btnTop - proxyRow.inputTop) < 1, `proxy row tops ${proxyRow.btnTop} vs ${proxyRow.inputTop}`);
    // Find by stable existing morph class; includes the success label after a completed run.
    await js("testButton().click(); editPassword('changed-in-flight'); resolveTest(goodTest); true");
    await wait(800);
    assert.equal(await js("!!document.querySelector('#content .note.ok')"), false, 'late result must not be displayed');
    await js('saveButton().click(); true'); await wait(30);
    assert.equal(await js("window.__calls.filter(c => c[0] === 'editorSave').length"), 0, 'late result cannot permit save');
    await js("testButton().click(); resolveTest(goodTest); true"); await wait(800);
    assert.equal(await js("!!document.querySelector('#content .note.ok')"), true);
    await js("editPassword('changed-after-success'); saveButton().click(); true"); await wait(30);
    assert.equal(await js("!!document.querySelector('#content .note.ok')"), false);
    assert.equal(await js("window.__calls.filter(c => c[0] === 'editorSave').length"), 0);
    console.log('PASS 4: actual editor invalidates password edits and ignores late test responses');

    // 第二轮第 17 条：代理端口一行一个、右边说明卡去掉、没选图标是笑脸、备注没有占位字、保存取消靠右
    const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`; };
    const ports = [7890, 7891, 7892, 7893].map((p) => ({ port: p, open: true, socks: true, usedBy: p === 7891 ? ['Lyon'] : [] }));
    const openEditor = async (data, nonce) => {
      await js(`(() => {
        window.__editor = ${JSON.stringify(data)};
        const base = window.wa;
        window.wa = new Proxy({}, { get: (_t, key) => key === 'editorPorts' ? async () => ${JSON.stringify(ports)} : base[key] });
        window.__cbs.state({ accounts: [], groups: [], activeId: null, page: 'editor', editorId: ${JSON.stringify(data.id)}, editorNonce: ${nonce}, platform: 'linux', collapsed: false, settings: {} });
        return true;
      })()`);
      await wait(400);
    };
    const look = () => js(`(() => {
      const list = document.querySelector('.presets');
      const rows = [...list.querySelectorAll('.preset')];
      const lr = list.getBoundingClientRect();
      const refresh = document.querySelector('.preset-refresh');
      const rr = refresh.getBoundingClientRect();
      const on = rows.find((r) => r.classList.contains('on'));
      const btns = document.querySelector('.sticky-btns');
      const save = [...btns.querySelectorAll('button')];
      const emoji = document.querySelector('.emoji-btn');
      const proxyHint = [...document.querySelectorAll('.ed-proxy-body > .hint')].map((h) => h.textContent);
      return {
        oneColumn: rows.every((r) => Math.abs(r.getBoundingClientRect().width - lr.width) <= 2) && rows.every((r, i) => !i || r.getBoundingClientRect().top >= rows[i - 1].getBoundingClientRect().bottom - 1),
        rowH: [...new Set(rows.map((r) => Math.round(r.getBoundingClientRect().height)))],
        allButtons: rows.every((r) => r.tagName === 'BUTTON'),
        names: rows.map((r) => r.querySelector('.pname')?.textContent),
        statusRight: rows.filter((r) => r.querySelector('.pst')).every((r) => Math.abs(r.querySelector('.pst').getBoundingClientRect().right - (r.getBoundingClientRect().right - 12)) <= 1),
        used: [...list.querySelectorAll('.st-used .pst')].map((x) => x.textContent),
        noClip: rows.every((r) => r.scrollWidth <= r.clientWidth && [...r.children].every((c) => c.scrollWidth <= c.clientWidth + 1)),
        onLook: on ? { bg: getComputedStyle(on).backgroundColor, weight: getComputedStyle(on).fontWeight, name: on.querySelector('.pname').textContent } : null,
        refreshBelowLeft: rr.top >= lr.bottom && Math.abs(rr.left - lr.left) <= 4 && refresh.textContent === '重新检测',
        side: !!document.querySelector('.side-panel'),
        colW: Math.round(document.querySelector('#content .page .col').getBoundingClientRect().width),
        emojiIcon: !!emoji.querySelector('svg') && !/\\?/.test(emoji.textContent) && emoji.getAttribute('aria-label') === '图标：未选',
        emojiColor: getComputedStyle(emoji.querySelector('svg')).color,
        notePh: document.querySelector('[aria-label="备注"]').getAttribute('placeholder'),
        proxyPh: document.querySelector('[aria-label="代理地址"]').getAttribute('placeholder'),
        btnsRight: getComputedStyle(btns).justifyContent === 'flex-end' && save[0].textContent === '取消' && save[1].classList.contains('primary'),
        proxyHint,
      };
    })()`);
    const webNew = { id: null, isNew: true, name: '', note: '', phone: '', color: '#30a46c', emoji: '', mode: 'web', primary: false, primaryName: 'Berlin Salon',
      proxy: 'socks5://127.0.0.1:7890', hasPassword: false, uiLanguage: '中文', otherDirect: [], otherLiteDirect: [], liteAvailable: true, platform: 'linux', groups: [] };
    for (const [w, h] of [[1000, 760], [900, 600]]) {
      win.setContentSize(w, h);
      await openEditor(webNew, 10 + w);
      const l = await look();
      const tag = `${w}x${h}`;
      assert.ok(l.oneColumn && l.allButtons, `${tag}: ports are one full-width row each, still buttons ${JSON.stringify(l)}`);
      assert.deepEqual(l.rowH, [32], `${tag}: port rows use --h-m`);
      assert.deepEqual(l.names, ['直连', 'Clash 7890', 'Clash 7891', 'Clash 7892', 'Clash 7893', '带密码的 http']);
      assert.ok(l.statusRight, `${tag}: status sits at the right of each row`);
      assert.deepEqual(l.used, ['「Lyon」在用'], `${tag}: used text ${l.used}`);
      assert.ok(l.noClip, `${tag}: port rows not clipped`);
      assert.ok(l.onLook && l.onLook.name === 'Clash 7890' && l.onLook.weight === '600', `${tag}: selected row bold ${JSON.stringify(l.onLook)}`);
      assert.ok(l.refreshBelowLeft, `${tag}: 「重新检测」 below the list on the left`);
      assert.equal(l.side, false, `${tag}: no side panel`);
      assert.equal(l.colW, 468, `${tag}: form column stays 468 wide`);
      assert.ok(l.emojiIcon, `${tag}: no emoji picked shows the smile icon, aria-label kept`);
      assert.equal(l.emojiColor, rgb(RADIX.hex('sand', 9)), `${tag}: smile icon is sand-9`);
      assert.equal(l.onLook.bg, rgb(RADIX.hex('gold', 4)), `${tag}: selected row background is --well-hover`);
      assert.equal(l.notePh, null, 'note input has no placeholder');
      assert.ok(/socks5:\/\/127\.0\.0\.1:7891/.test(l.proxyPh), 'proxy placeholder keeps the format example');
      assert.ok(l.btnsRight, `${tag}: 取消 / 保存 right-aligned, cancel first`);
      assert.ok(!l.proxyHint.some((t) => /重新扫码/.test(t)), 'new account has no reload hint');
    }
    await openEditor({ ...webNew, id: 'a1', isNew: false, name: 'Paris Office' }, 99);
    const edit = await look();
    assert.equal(edit.proxyHint[edit.proxyHint.length - 1], '改了代理会重新加载，不用重新扫码。', `edit: reload hint under the proxy hint ${edit.proxyHint}`);
    await openEditor({ ...webNew, id: 'a2', isNew: false, name: 'Lyon Lite', mode: 'lite', proxy: '' }, 100);
    const editLite = await look();
    assert.equal(editLite.proxyHint[editLite.proxyHint.length - 1], '改了代理会重新连接，不用重新扫码。', `lite edit: reconnect hint ${editLite.proxyHint}`);
    console.log('PASS 5: editor ports list, no side panel, smile icon, right-aligned buttons');
    win.destroy(); app.exit(0);
  } catch (error) { console.error(error); win.destroy(); app.exit(1); }
}).catch(error => { console.error(error); app.exit(1); });
