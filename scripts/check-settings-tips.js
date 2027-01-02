// 设置 › 使用提示：
//   1. 设置侧栏「其他」里有「使用提示」，点开有四块提示
//   2. Mac 才有的两条（放在「应用程序」里、钥匙串）只在 Mac 上显示
//   3. 900×600 下标题、提示文字不超出右边
// 顺带查设置各页写法统一（界面第二轮 18、22、23、24）：
//   4. 卡片上方的小标题（快捷设置、通知、翻译、使用提示）都是同一个 .sec-h：12px、600、灰字，左边缩进 4px
//   5. 通用页快捷键拆成两行；团队页、关于页的时间写「今天 16:48」这种，不带秒和斜杠；关于页不再写「当前版本」
//   6. 快捷设置四格的操作是 26 高的小按钮，四个按钮底边对齐
//   7. 连接记录顶上是一张四列的表（读屏能认出表头），第三列右对齐；账号名 40 字时别的列不换行、名字用省略号，筛选下拉框不把「清空记录」挤出去；明细、通知记录、待回复空着时是一句 .empty-line，不套白框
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

    // ---- 4. 小标题 ----
    await js(() => { const base = window.wa; window.__netLog = []; window.__notifLog = []; window.wa = new Proxy({}, { get: (_t, k) => (k === 'netLog' ? async () => window.__netLog : k === 'notifLog' ? async () => window.__notifLog : base[k]) }); });
    const go = async (tab, extra) => { await js((t, st) => { settingsTab = t; window.__cbs.state(st); render(true); }, tab, { ...base, platform: 'win32', ...extra }); await wait(300); };
    const heads = () => js(() => [...document.querySelectorAll('.page .set-sec-head')].map((hd) => {
      const t = hd.querySelector('h2');
      const cs = getComputedStyle(t);
      return { text: t.textContent, cls: t.className, size: cs.fontSize, weight: cs.fontWeight, color: cs.color, indent: t.getBoundingClientRect().left - hd.getBoundingClientRect().left };
    }));
    await js(() => { window.__check = { services: [{ provider: '腾讯混元', model: 'hunyuan-translation', roles: ['主用'], text: '正常', time: '0.8 秒', tone: 'ok' }] }; });
    const seen = [];
    for (const tab of ['quick', 'notify', 'translate', 'tips']) {
      if (tab === 'translate') { await go(tab); await wait(500); }
      await go(tab);
      const hs = await heads();
      assert(hs.length, `${tab} 页有小标题`);
      seen.push(...hs);
    }
    const look = seen[0];
    for (const hd of seen) {
      assert.strictEqual(hd.cls, 'sec-h', `小标题用同一个类：${JSON.stringify(hd)}`);
      assert.deepStrictEqual([hd.size, hd.weight, hd.color, hd.indent], ['12px', '600', look.color, 16], `小标题一个样子：${JSON.stringify(hd)}`);
    }
    for (const t of ['消息提醒', '接收通知的账号', '翻译服务', '行业词汇', '别让号掉线']) assert(seen.some((x) => x.text === t), `有小标题「${t}」`);
    await go('translate');
    assert(await js(() => [...document.querySelectorAll('.set-sec-head')].some((hd) => hd.textContent.includes('翻译服务') && hd.querySelector('button')?.textContent === '重新检查')), '「重新检查」和「翻译服务」在同一行');

    // ---- 5. 快捷键、时间、关于页 ----
    await go('general', { canLoginItem: true });
    const keys = await js(() => [...document.querySelectorAll('.setrow')].filter((r) => r.querySelector('kbd')).map((r) => [r.querySelector('.title').textContent, r.querySelector('kbd').textContent, !!r.querySelector('.desc')]));
    assert.deepStrictEqual(keys, [['切换到第几个账号', 'Ctrl + 1 … 9', false], ['立即锁定聊天', 'Ctrl + L', false]], `快捷键两行：${JSON.stringify(keys)}`);
    const times = await js(() => {
      const now = new Date();
      const at = (d) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, 16, 48, 23).getTime();
      // 今年更早用 1 月 1 日。1 月 1 日、2 日跑的时候没有「今年更早」的日子（1 月 2 日那天，1 月 1 日就是昨天），改用昨天
      const early = now.getMonth() === 0 && now.getDate() <= 2 ? at(-1) : new Date(now.getFullYear(), 0, 1, 9, 5).getTime();
      return [setWhen(at(0)), setWhen(at(-1)), setWhen(early), setWhen(new Date(2025, 11, 13, 16, 48).getTime())];
    });
    assert.strictEqual(times[0], '今天 16:48');
    assert.strictEqual(times[1], '昨天 16:48');
    assert(/^(昨天 16:48|1月1日 09:05)$/.test(times[2]), `今年更早：${times[2]}`);
    assert.strictEqual(times[3], '2025年12月13日');
    const lastOk = Date.now() - 3 * 60000;
    await go('team', { team: { login: 'ok', joined: true, policy: 'optional', userName: 'Emma', email: 'emma@team.example', teamCount: 5, lastOkAt: lastOk, canEncrypt: true } });
    const synced = await js(() => { const kv = [...document.querySelectorAll('.box.kv > span')]; const i = kv.findIndex((x) => x.textContent === '上次同步'); return kv[i + 1].textContent; });
    assert.strictEqual(synced, await js((t) => setWhen(t), lastOk), `团队页上次同步：${synced}`);
    assert(!/\/|:\d{2}:\d{2}/.test(synced), `不带秒和斜杠：${synced}`);
    await go('about', { about: { version: '1.0.40', chrome: '142' }, update: { status: 'none', current: '1.0.40', lastCheckAt: lastOk, lastResult: '已是最新' } });
    const about = await js(() => document.querySelector('.update-box').textContent);
    assert(!about.includes('当前版本') && about.includes('上次检查：今天 ') && !/\/|:\d{2}:\d{2}/.test(about), `关于页：${about}`);
    await shot('settings-about-900');

    // ---- 6. 快捷设置四格的小按钮 ----
    await go('quick', { totalMB: 1400, settings: { capMB: 4096 }, update: { status: 'none', current: '1.0.40' }, about: { version: '1.0.40' } });
    await w.setContentSize(1280, 800); await wait(300);
    const acts = await js(() => [...document.querySelectorAll('.qk-tile')].map((t) => { const b = t.querySelector('.qk-act'); if (!b) return null; const r = b.getBoundingClientRect(); const tr = t.getBoundingClientRect(); return { h: r.height, bottomGap: Math.round(tr.bottom - r.bottom), left: Math.round(r.left - tr.left), border: getComputedStyle(b).borderTopStyle }; }));
    assert.strictEqual(acts.length, 4);
    for (const a of acts.filter(Boolean)) assert(a.h === 26 && a.border === 'solid', `小按钮 26 高、有边：${JSON.stringify(a)}`);
    const real = acts.filter(Boolean);
    assert(real.length >= 3 && real.every((a) => a.bottomGap === real[0].bottomGap && a.left === real[0].left), `四个按钮底边对齐、左对齐：${JSON.stringify(acts)}`);
    await shot('settings-quick-1280');
    await w.setContentSize(900, 600); await wait(300);

    // ---- 7. 连接记录、空状态 ----
    const accs = [{ id: 'a1', name: 'Lukas Becker', color: '#3b82f6', mode: 'web', latency: { ms: 412 } }, { id: 'a2', name: 'Sophie Martin', color: '#3b82f6', mode: 'web', problem: '代理连不上', problemShort: '代理断开' }];
    await js((t) => { window.__netLog = [{ id: 'a2', at: t, kind: 'down', detail: 'proxy' }, { id: 'a2', at: t - 1000, kind: 'qr' }]; netLogAt = 0; }, Date.now() - 60000);
    await go('net', { accounts: accs });
    await wait(300); await js(() => render(true)); await wait(200);
    const net = await js(() => {
      const t = document.querySelector('[role="table"]');
      const rows = [...t.querySelectorAll('[role="row"]')];
      const cells = rows.map((r) => [...r.children].map((c) => ({ role: c.getAttribute('role'), text: c.textContent, left: Math.round(c.getBoundingClientRect().left), right: Math.round(c.getBoundingClientRect().right), align: getComputedStyle(c).textAlign, color: getComputedStyle(c).color, weight: getComputedStyle(c).fontWeight })));
      return { cells };
    });
    assert.deepStrictEqual(net.cells[0].map((c) => [c.role, c.text]), [['columnheader', '账号'], ['columnheader', '最近用时'], ['columnheader', '24 小时掉线'], ['columnheader', '现在']]);
    assert.deepStrictEqual(net.cells.slice(1).map((r) => r.map((c) => c.text)), [['Lukas Becker', '412 ms', '0', '正常'], ['Sophie Martin', '没测过', '2 次', '代理断开']]);
    assert(net.cells.slice(1).every((r) => r.every((c) => c.role === 'cell')), '数据格是 cell');
    for (let i = 0; i < 4; i += 1) assert(net.cells.every((r) => r[i].left === net.cells[0][i].left || (i === 2 && r[i].right === net.cells[0][i].right)), `第 ${i + 1} 列对齐：${JSON.stringify(net.cells.map((r) => r[i]))}`);
    assert(net.cells.every((r) => r[2].align === 'right' && r[2].right === net.cells[0][2].right), '第三列右对齐');
    const [zero, two] = [net.cells[1][2], net.cells[2][2]];
    assert(zero.weight === '400' && two.weight === '600' && zero.color !== two.color, `掉线次数：0 常规灰、有掉线红字加粗（${JSON.stringify([zero, two])}）`);
    assert(net.cells[2][3].color === two.color && net.cells[1][3].color !== two.color, '有问题时「现在」红字，正常灰字');
    await shot('settings-net-900');
    // 筛选那一行（账号名 40 字时）：「清空记录」完整露在右边、一行；页面不横向溢出（看 .page 往上每一层能横向滚的容器）
    const filterRow = () => js(() => {
      const sel = document.querySelector('.page select[aria-label="只看某个号"]');
      const row = sel.parentElement;
      const btn = [...row.querySelectorAll('button')].find((b) => b.textContent === '清空记录');
      const rg = document.createRange(); rg.selectNodeContents(btn);
      const over = [];
      for (let e = row; e; e = e.parentElement) {
        const ox = getComputedStyle(e).overflowX;
        if ((ox === 'auto' || ox === 'scroll' || e === document.scrollingElement) && e.scrollWidth > e.clientWidth) over.push(`${e.tagName}.${e.className} ${e.scrollWidth}>${e.clientWidth}`);
      }
      return { selW: Math.round(sel.getBoundingClientRect().width), rowW: Math.round(row.getBoundingClientRect().width), btnRight: btn.getBoundingClientRect().right, rowRight: row.getBoundingClientRect().right, btnLines: new Set([...rg.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size, over };
    });
    // 账号名最长 40 字（编辑页 maxlength）：别的列不能被挤成一字一行，名字用省略号截断，完整名字放在 title 上
    const longName = '德国汉堡汽配批发客户'.repeat(4);
    assert.strictEqual(longName.length, 40);
    const longAccs = [{ ...accs[0], name: longName }, accs[1]];
    const lines = () => js(() => {
      const t = document.querySelector('[role="table"]');
      const nLines = (el) => { const r = document.createRange(); r.selectNodeContents(el); return new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size; };
      const cells = [...t.querySelectorAll('[role="row"]')].map((row) => [...row.children].map((c) => ({ text: c.textContent, title: c.getAttribute('title'), sw: c.scrollWidth, cw: c.clientWidth, w: c.getBoundingClientRect().width, lines: nLines(c) })));
      return { cells, tableSw: t.scrollWidth, tableCw: t.clientWidth, tableRight: t.getBoundingClientRect().right, pageRight: document.querySelector('.page').getBoundingClientRect().right };
    });
    for (const [wd, ht] of [[900, 600], [1280, 800]]) {
      await w.setContentSize(wd, ht); await wait(300);
      await go('net', { accounts: longAccs }); await wait(300); await js(() => render(true)); await wait(200);
      const L = await lines();
      const tag = `${wd}×${ht}`;
      assert(L.tableSw <= L.tableCw && L.tableRight <= L.pageRight + 1, `${tag} 汇总表不横向溢出：${JSON.stringify([L.tableSw, L.tableCw, L.tableRight, L.pageRight])}`);
      L.cells.forEach((row, ri) => row.forEach((c, ci) => {
        assert.strictEqual(c.lines, 1, `${tag} 第 ${ri + 1} 行第 ${ci + 1} 格只有一行：${JSON.stringify(c)}`);
        if (ri > 0 && ci === 0) return;
        assert(c.sw <= c.cw, `${tag} 第 ${ri + 1} 行第 ${ci + 1} 格放得下：${JSON.stringify(c)}`);
      }));
      assert.strictEqual(L.cells[1][0].title, longName, `${tag} 长名字那一格的 title 是完整名字`);
      assert(L.cells.every((r) => r[1].w > 0), `${tag} 「最近用时」列有宽度：${JSON.stringify(L.cells.map((r) => r[1]))}`);
      const F = await filterRow();
      assert(F.btnRight <= F.rowRight + 0.5 && F.btnLines === 1 && F.over.length === 0, `${tag} 「清空记录」完整露在右边、一行，页面不横向溢出：${JSON.stringify(F)}`);
      // 名字短时下拉框不占满一行：不超过那一行宽度的一半，并且比 40 字名字时窄（不按具体像素比，各机器字体不同）
      await go('net', { accounts: accs }); await wait(300); await js(() => render(true)); await wait(200);
      const S = await filterRow();
      assert(S.selW <= S.rowW / 2 && S.selW < F.selW && S.btnRight <= S.rowRight + 0.5 && S.over.length === 0, `${tag} 短名字时下拉框不占满一行、比长名字时窄：${JSON.stringify({ S, longSelW: F.selW })}`);
      await go('net', { accounts: longAccs }); await wait(300); await js(() => render(true)); await wait(200);
      await shot(`settings-net-long-${wd}`);
    }
    await w.setContentSize(900, 600); await wait(300);
    const emptyLine = () => js(() => [...document.querySelectorAll('.empty-line')].map((e) => ({ text: e.textContent, inBox: !!e.closest('.box'), size: getComputedStyle(e).fontSize, dx: Math.round(e.getBoundingClientRect().left - document.querySelector('.page h1').getBoundingClientRect().left) })));
    await js(() => { window.__netLog = []; netLogAt = 0; });
    await go('net', { accounts: accs }); await wait(300); await js(() => render(true)); await wait(200);
    assert.deepStrictEqual(await emptyLine(), [{ text: '还没有记录。', inBox: false, size: '14px', dx: 0 }], '连接记录明细空着');
    await js((st) => { window.__cbs.state(st); render(true); }, { ...base, accounts: accs, page: 'overview' }); await wait(400); await js(() => render(true)); await wait(200);
    assert.deepStrictEqual(await emptyLine(), [{ text: '还没有记录。', inBox: false, size: '14px', dx: 0 }], '通知记录空着');
    await js((st) => { window.__cbs.state(st); render(true); }, { ...base, accounts: accs, page: 'unreplied', unreplied: { count: 0, list: [], done: [] } }); await wait(300);
    assert.deepStrictEqual(await emptyLine(), [{ text: '没有要回复或跟进的对话。', inBox: false, size: '14px', dx: 0 }], '待回复空着');
    await shot('unreplied-empty-900');

    assert.deepStrictEqual(errs, [], `页面报错：${errs.join('\n')}`);
    console.log('设置 › 使用提示自检通过（含小标题、快捷键、时间、快捷设置按钮、连接记录表、空状态）');
    app.exit(0);
  } catch (e) {
    console.error(e, errs);
    app.exit(1);
  }
});
