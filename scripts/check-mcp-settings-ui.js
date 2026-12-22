// AI 接口设置窗（src/mcp/settings.html）自检：
//   1. 7 个开关逐个点：每次只调对应的那个接口、参数是点之后的状态，别的开关不跟着变
//   2. 开着时底色和边框是 --green-9、没有 ::before 小点；关着时不是绿色
//   3. 每项权限一行开关名、最多一句后果（不用 <br>、只有一个句号）
//   4. 默认大小 620×680 和窄窗口下不横向溢出，没有文字被挤成一字一行
//   5. 页面里没有「第二层」；发给 AI 的说明（server.js 的 instructions）用的是窗口里现在的开关名
// 用真的 settings.html + 假的 window.mcp（fixtures/mcp-settings-fake-preload.js）。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-mcp-settings-ui.js（SHOT_DIR=目录 时存截图）
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const SWITCHES = {
  enabled: 'setEnabled', layer2: 'setLayer2', preview: 'setPreview', drafts: 'setDrafts',
  customers: 'setCustomers', helpers: 'setHelpers', customerEdit: 'setCustomerEdit',
};

app.whenReady().then(async () => {
  // 和 src/mcp/index.js 的 openSettings 一样大
  const w = new BrowserWindow({ show: true, width: 620, height: 680, webPreferences: { preload: path.join(__dirname, 'fixtures', 'mcp-settings-fake-preload.js'), contextIsolation: false, sandbox: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { if (e.level === 'error' || /Error/.test(e.message || '')) errs.push(e.message); });
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => { if (!process.env.SHOT_DIR) return; await wait(400); fs.writeFileSync(path.join(process.env.SHOT_DIR, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const load = async (state) => {
    await w.loadFile(path.join(__dirname, '..', 'src', 'mcp', 'settings.html'));
    if (state) await js((st) => { Object.assign(window.__state, st); return window.mcp.status().then(render); }, state);
    await wait(200);
  };
  const checked = () => js((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id).checked])), Object.keys(SWITCHES));

  try {
    await load();
    assert.strictEqual(await js(() => document.title), 'AI 接口设置');

    // ---- 1. 逐个点开关：点的是开关名那一行（label），只调对应接口 ----
    for (const [id, method] of Object.entries(SWITCHES)) {
      // 预览只有读对话开着时才能点
      await load(id === 'preview' ? { layer2: true } : null);
      const before = await checked();
      await js(() => { window.__calls.length = 0; });
      await js((i) => document.getElementById(i).closest('label').querySelector('.name').click(), id);
      await wait(150);
      const calls = await js(() => window.__calls);
      assert.deepStrictEqual(calls, [[method, !before[id]]], `点「${id}」只调 ${method}(${!before[id]})：${JSON.stringify(calls)}`);
      const after = await checked();
      for (const other of Object.keys(SWITCHES)) {
        if (other === id) assert.strictEqual(after[other], !before[other], `「${id}」点了以后变了`);
        else assert.strictEqual(after[other], before[other], `点「${id}」不会动到「${other}」`);
      }
    }

    // ---- 复制按钮：复制成了才说「已复制」 ----
    await load();
    const copyBtn = (how) => js(async (h) => {
      const real = window.mcp.copy;
      if (h === 'throw') window.mcp.copy = async () => { throw new Error('clip'); };
      if (h === 'false') window.mcp.copy = async () => false;
      const b = document.querySelector('[data-copy]');
      const label = b.textContent;
      await b.onclick();
      window.mcp.copy = real;
      return { title: b.title, kept: !!label && b.textContent === label, tick: b.classList.contains('copy-ok') };
    }, how);
    assert.deepStrictEqual(await copyBtn('throw'), { title: '', kept: true, tick: false }, '复制报错：不说「已复制」');
    assert.deepStrictEqual(await copyBtn('false'), { title: '', kept: true, tick: false }, '没有可复制的：不说「已复制」');
    assert.deepStrictEqual(await copyBtn('ok'), { title: '已复制', kept: false, tick: true }, '复制成了：打对勾');

    // ---- 2. 开关的颜色 ----
    await load({ layer2: true, drafts: true, customers: true, helpers: true, customerEdit: true, preview: false });
    await wait(500); // 等开关变色的过渡（--fx 250ms）走完
    const look = await js(() => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--green-9)';
      document.body.append(probe);
      const green = getComputedStyle(probe).color;
      probe.remove();
      return { green, items: [...document.querySelectorAll('.switch input')].map((i) => { const cs = getComputedStyle(i); return { id: i.id, on: i.checked, bg: cs.backgroundColor, border: cs.borderTopColor, before: getComputedStyle(i, '::before').content }; }) };
    });
    assert.strictEqual(look.items.length, 7, `有 7 个开关：${JSON.stringify(look.items.map((x) => x.id))}`);
    assert(look.items.some((x) => x.on) && look.items.some((x) => !x.on), '开着和关着的都有');
    for (const x of look.items) {
      assert(x.before === 'none' || x.before === 'normal', `「${x.id}」没有 ::before 小点：${x.before}`);
      if (x.on) assert(x.bg === look.green && x.border === look.green, `「${x.id}」开着整条绿：${JSON.stringify(x)}，绿是 ${look.green}`);
      else assert(x.bg !== look.green && x.border !== look.green, `「${x.id}」关着不是绿色：${JSON.stringify(x)}`);
    }

    // ---- 3. 每项权限一行开关名、最多一句后果 ----
    const perms = await js(() => [...document.querySelectorAll('#details .switch')].map((l) => ({
      id: l.querySelector('input').id,
      names: [...l.querySelectorAll('.name')].map((n) => n.textContent),
      descs: [...l.querySelectorAll('.desc')].map((d) => ({ text: d.textContent, br: d.querySelectorAll('br').length })),
      weight: getComputedStyle(l.querySelector('.name')).fontWeight,
    })));
    assert.deepStrictEqual(perms.map((p) => p.id), ['layer2', 'preview', 'drafts', 'customers', 'helpers', 'customerEdit']);
    for (const p of perms) {
      assert.strictEqual(p.names.length, 1, `「${p.id}」一个开关名`);
      assert(p.descs.length <= 1, `「${p.id}」最多一句后果`);
      assert.strictEqual(p.weight, '600', `「${p.id}」开关名 600`);
      for (const d of p.descs) {
        assert.strictEqual(d.br, 0, `「${p.id}」后果不用 <br> 拆成两句：${d.text}`);
        assert(d.text.endsWith('。') && d.text.split('。').length === 2, `「${p.id}」后果只有一句：${d.text}`);
      }
    }
    const names = Object.fromEntries(perms.map((p) => [p.id, p.names[0]]));

    // ---- 4. 不横向溢出、不挤成一字一行 ----
    const layout = () => js(() => {
      const bad = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n.textContent.trim();
        if (t.length < 2 || !n.parentElement || !n.parentElement.getClientRects().length || n.parentElement.closest('pre')) continue;
        const r = document.createRange(); r.selectNodeContents(n);
        const lines = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size;
        // 平均一行不到 4 个字就算被挤坏了
        if (lines > 1 && t.length / lines < 4) bad.push(`${t.slice(0, 20)}（${lines} 行）`);
      }
      const de = document.documentElement;
      const wide = [...document.body.querySelectorAll('*')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > de.clientWidth + 1).map((e) => e.tagName + (e.id ? `#${e.id}` : ''));
      const desc = [...document.querySelectorAll('#details .switch .desc, #details .switch .name')].map((d) => { const r = document.createRange(); r.selectNodeContents(d); return { text: d.textContent.slice(0, 12), lines: new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size }; });
      return { bad, wide, scroll: de.scrollWidth - de.clientWidth, desc, width: de.clientWidth };
    });
    await load({ layer2: true, drafts: true, clients: [{ name: 'claude-code 2.1', connectedAt: Date.now() - 60000, lastSeen: Date.now(), calls: 12 }] });
    let L = await layout();
    assert.deepStrictEqual([L.bad, L.wide, L.scroll], [[], [], 0], `默认大小（内容宽 ${L.width}）：${JSON.stringify(L)}`);
    for (const d of L.desc) assert(d.lines <= 2, `默认大小下开关名和后果最多两行：${JSON.stringify(d)}`);
    const gapOf = () => js(() => { const b = document.getElementById('regenerate').getBoundingClientRect(); const e = document.getElementById('noClients'); const up = e.hidden ? document.querySelector('table') : e; return Math.round(b.top - up.getBoundingClientRect().bottom); });
    assert.strictEqual(await gapOf(), 10, '客户端表格和「断开全部并更换 token」隔 10px');
    await shot('mcp-settings-620');
    await js(() => document.getElementById('layer2').closest('label').scrollIntoView());
    await shot('mcp-settings-620-perms');
    // 窗口没设最小宽度，拿 480 当窄窗口看
    w.setSize(480, 680); await wait(300);
    L = await layout();
    assert.deepStrictEqual([L.bad, L.wide, L.scroll], [[], [], 0], `窄窗口（内容宽 ${L.width}）：${JSON.stringify(L)}`);
    await js(() => window.scrollTo(0, 0));
    await shot('mcp-settings-480');
    w.setSize(620, 680); await wait(200);

    // ---- 5. 没有「第二层」；发给 AI 的说明用现在的开关名 ----
    assert(!(await js(() => document.documentElement.outerHTML)).includes('第二层'), '页面里没有「第二层」');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'server.js'), 'utf8');
    const instructions = (server.match(/instructions: '([^']+)'/) || [])[1] || '';
    assert(instructions, '找到 server.js 的 instructions');
    for (const id of ['layer2', 'drafts', 'helpers', 'customerEdit', 'customers']) assert(instructions.includes(`“${names[id]}”`), `instructions 里写着开关「${names[id]}」`);
    assert(!/第二层|辅助工具|起草回复和打开对话|“客户资料”|“修改客户资料”/.test(instructions), `instructions 里没有旧名字：${instructions}`);

    assert.deepStrictEqual(errs, [], `页面报错：${errs.join('\n')}`);
    console.log('AI 接口设置窗自检通过（开关、颜色、一行一项、不溢出、开关名一致）');
    app.exit(0);
  } catch (e) {
    console.error(e, errs);
    app.exit(1);
  }
});
