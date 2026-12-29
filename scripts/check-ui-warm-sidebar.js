// 暖纸主区 + 固定深炭左侧栏、全壳 user-select: none 铁律、极细透明轨滚动条行为自检。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-ui-warm-sidebar.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');
const RADIX = require('../src/colors/radix');

app.setPath('userData', fs.mkdtempSync(path.join(require('os').tmpdir(), 'wasw-warm-'))); // 每次用空的数据目录：不然上一次存下的翻译记录会带进来
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const hexToRgb = (h) => {
  const n = parseInt(h.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

const accounts = [
  { id: 'a1', name: 'Lukas DE', phone: '+49 151 2345 6789', color: RADIX.ACCOUNT_COLORS[0], emoji: 'avocado', proxyLabel: 'Clash 7891', exitIp: '203.0.113.7', mode: 'web', groupId: '', unread: 3, memMB: 320 },
  { id: 'a2', name: 'Emma UK', phone: '+44 7700 900123', color: RADIX.ACCOUNT_COLORS[1], emoji: '', proxyLabel: 'Clash 7892', exitIp: '203.0.113.8', mode: 'web', groupId: 'g1', unread: 0, memMB: 280 },
  { id: 'a3', name: 'Sophie FR', phone: '+33 6 12 34 56 78', color: RADIX.ACCOUNT_COLORS[2], emoji: '', proxyLabel: 'Clash 7893', exitIp: '', mode: 'web', groupId: 'g1', problem: 'P1', problemShort: '代理连不上', memMB: 180 },
  { id: 'a4', name: 'Marco US', phone: '+1 212 555 0147', color: RADIX.ACCOUNT_COLORS[3], emoji: 'bee', proxyLabel: 'Clash 7894', exitIp: '203.0.113.9', mode: 'lite', liteStatus: 'open', groupId: '', exitChange: true, muted: true, unread: 2, memMB: 45 },
];
// 多放几条账号，触发侧栏真实滚动
for (let i = 5; i <= 18; i++) {
  accounts.push({ id: `a${i}`, name: `Europe Account ${i}`, phone: `+49 151 0000 00${String(i).padStart(2, '0')}`, color: RADIX.ACCOUNT_COLORS[i % RADIX.ACCOUNT_COLORS.length], emoji: '', proxyLabel: '直连', mode: 'web', groupId: '', memMB: 100 });
}

const baseState = {
  accounts,
  groups: [{ id: 'g1', name: '欧洲客户', collapsed: false, muted: false, count: 2, unread: 0 }],
  activeId: 'a1',
  page: 'account',
  platform: 'linux',
  collapsed: false,
  settings: { autoRecycle: true, capMB: 1000 },
  totalMB: 850,
  panelOpen: true,
  panelTab: 'translate',
  update: { status: 'none', version: '', current: '1.0.23', lastResult: '已是最新版本' },
  about: { version: '1.0.23', chrome: '144.0.0.0', updated: '2026-12-01' },
  team: { policy: 'optional', login: 'ok', joined: true, user: 'Emma', email: 'emma@example.com', seats: 4 },
  mcp: { status: 'dev', version: '1.0.23' },
};

const done = (code, msg) => { fs.writeSync(2, `${msg}\n`); app.exit(code); };

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    show: true, width: 1280, height: 760, useContentSize: true,
    backgroundColor: RADIX.SIDEBAR_BG,
    webPreferences: { preload: path.join(__dirname, 'fixtures', 'update-card-fake-preload.js'), contextIsolation: false, sandbox: false },
  });
  w.webContents.on('console-message', (_e, lvl, msg) => { if (lvl >= 2) fs.writeSync(2, `[console] ${msg}\n`); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const js = (f, ...a) => w.webContents.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const push = async (patch) => { await js((s) => window.__cbs.state(s), { ...baseState, ...patch }); await wait(250); };
  await js(() => {
    const orig = window.wa;
    window.wa = new Proxy(orig, {
      get(t, k) {
        if (k === 'trConfig') return async () => ({ auto: {}, dailyCaps: [500], modes: [], display: 'panel' });
        if (k === 'trFloatState') return async () => ({ items: [], seq: 1 });
        if (k === 'crmGet') return async () => ({
          seq: 1, accountId: 'a1', on: true, chat: 'peer', peer: '447700900123', jid: '447700900123@c.us',
          peerShown: '+44 7700 900123', region: 'GB', title: 'Emma Wilson', phase: 'ready',
          customers: [], can: { save: true, create: true, editable: ['additional_phones', 'note'] }, payment_methods: [],
          cached: false, error: null, taken: null, notice: '',
        });
        if (k === 'onCrm') return (cb) => { window.__cbs.crm = cb; };
        return t[k];
      },
    });
  });

  // 1) 固定深炭左侧栏 + 暖纸主区：切不同账号颜色，窗口底色恒定深炭，选中行带账号色指示条
  const wantSideBg = hexToRgb(RADIX.SIDEBAR_BG);
  const wantPaperBg = hexToRgb(RADIX.hex('gold', 2));
  const wantActiveRowBg = hexToRgb(RADIX.hexDark('sand', 4));

  for (const [id, wantAccColor] of [['a1', RADIX.ACCOUNT_COLORS[0]], ['a2', RADIX.ACCOUNT_COLORS[1]], ['a4', RADIX.ACCOUNT_COLORS[3]]]) {
    await push({ activeId: id, page: 'account' });
    const theme = await js(() => {
      const body = getComputedStyle(document.body);
      const side = getComputedStyle(document.querySelector('#side'));
      const card = getComputedStyle(document.querySelector('#card'));
      const topbar = getComputedStyle(document.querySelector('#topbar'));
      const activeRow = document.querySelector('#side .row.acc-row.on');
      const activeRowStyle = getComputedStyle(activeRow);
      const barStyle = getComputedStyle(activeRow, '::before');
      const badDot = document.querySelector('#side .dot.bad');
      const okLed = document.querySelector('#side .acc-led:not(.warn):not(.bad)');
      const warnLed = document.querySelector('#side .acc-led.warn');
      const badLed = document.querySelector('#side .acc-led.bad');
      const kindTag = document.querySelector('#side .acc-kind');
      const exitChip = document.querySelector('#topbar .chip.exit');
      const exitLed = document.querySelector('#topbar .chip.exit .chip-led');
      const activeTopBtn = document.querySelector('#topbar .top-acts .icon-btn.on');
      return {
        bodyBg: body.backgroundColor,
        sideBg: side.backgroundColor,
        cardBg: card.backgroundColor,
        topbarBg: topbar.backgroundColor,
        rowBg: activeRowStyle.backgroundColor,
        rowBorder: activeRowStyle.borderTopColor,
        barBg: barStyle.backgroundColor,
        barWidth: barStyle.width,
        badDotBorder: badDot ? getComputedStyle(badDot).borderTopColor : '',
        okLedBg: okLed ? getComputedStyle(okLed).backgroundColor : '',
        warnLedBg: warnLed ? getComputedStyle(warnLed).backgroundColor : '',
        badLedBg: badLed ? getComputedStyle(badLed).backgroundColor : '',
        kindText: kindTag ? kindTag.textContent : '',
        kindWrap: kindTag ? getComputedStyle(kindTag).whiteSpace : '',
        exitChipBg: exitChip ? getComputedStyle(exitChip).backgroundColor : '',
        exitChipBorder: exitChip ? getComputedStyle(exitChip).borderTopColor : '',
        exitChipShadow: exitChip ? getComputedStyle(exitChip).boxShadow : '',
        exitChipCursor: exitChip ? getComputedStyle(exitChip).cursor : '',
        exitHasLed: !!exitLed,
        activeTopBtnBg: activeTopBtn ? getComputedStyle(activeTopBtn).backgroundColor : '',
        activeTopBtnBorder: activeTopBtn ? getComputedStyle(activeTopBtn).borderTopColor : '',
        wantSandA3: (() => { const x = document.createElement('i'); x.style.background = 'var(--sand-a3)'; document.body.append(x); const c = getComputedStyle(x).backgroundColor; x.remove(); return c; })(),
      };
    });
    assert.strictEqual(theme.bodyBg, wantSideBg, `切到 ${id} 后窗口底色应恒为深炭 ${wantSideBg}，实际 ${theme.bodyBg}`);
    assert.strictEqual(theme.sideBg, wantSideBg, `侧栏底色应为深炭 ${wantSideBg}`);
    assert.strictEqual(theme.cardBg, wantPaperBg, `主卡片应为暖纸底 ${wantPaperBg}，实际 ${theme.cardBg}`);
    assert.strictEqual(theme.topbarBg, wantPaperBg, `顶栏应为暖纸底 ${wantPaperBg}，实际 ${theme.topbarBg}`);
    assert.strictEqual(theme.rowBg, wantActiveRowBg, `选中账号行应为深暖灰高亮 ${wantActiveRowBg}，实际 ${theme.rowBg}`);
    assert.strictEqual(theme.rowBorder, hexToRgb(RADIX.hexDark('sand', 6)), `选中账号行边框应为 charcoal-6，实际 ${theme.rowBorder}`);
    assert.strictEqual(theme.barBg, hexToRgb(wantAccColor), `选中账号左侧指示条应为账号色 ${wantAccColor}，实际 ${theme.barBg}`);
    assert.strictEqual(theme.barWidth, '3px', `选中账号指示条宽 3px，实际 ${theme.barWidth}`);
    assert.strictEqual(theme.badDotBorder, wantSideBg, `侧栏红点描边应匹配深炭底色 ${wantSideBg}，实际 ${theme.badDotBorder}`);
    assert.strictEqual(theme.okLedBg, hexToRgb(RADIX.hexDark('green', 9)), `侧栏在线 Micro-LED 应为绿色，实际 ${theme.okLedBg}`);
    assert.strictEqual(theme.warnLedBg, hexToRgb(RADIX.hexDark('amber', 9)), `侧栏提醒 Micro-LED 应为琥珀色，实际 ${theme.warnLedBg}`);
    assert.strictEqual(theme.badLedBg, hexToRgb(RADIX.hexDark('red', 9)), `侧栏离线 Micro-LED 应为红色，实际 ${theme.badLedBg}`);
    assert.strictEqual(theme.kindText, '轻量', `轻量号应显示「轻量」角标，实际 ${theme.kindText}`);
    assert.strictEqual(theme.kindWrap, 'nowrap', '轻量角标不换行');
    assert.strictEqual(theme.exitHasLed, true, '顶栏线路键帽应带 Micro-LED');
    // 正常线路（2026-12-13）：不加框、底色和阴影，只有圆点和字；不能点，没有手型
    if (id === 'a1' || id === 'a2') {
      assert.strictEqual(theme.exitChipBg, 'rgba(0, 0, 0, 0)', `正常线路不该有底色，实际 ${theme.exitChipBg}`);
      assert.strictEqual(theme.exitChipBorder, 'rgba(0, 0, 0, 0)', `正常线路不该有边框，实际 ${theme.exitChipBorder}`);
      assert.strictEqual(theme.exitChipShadow, 'none', `正常线路不该有阴影，实际 ${theme.exitChipShadow}`);
      assert.notStrictEqual(theme.exitChipCursor, 'pointer', '正常线路不能点，不该有手型');
    }
    assert.strictEqual(theme.activeTopBtnBg, theme.wantSandA3, `顶栏展开态工作台按钮应为淡底 sand-a3（不描边），实际 ${theme.activeTopBtnBg}`);
    assert.strictEqual(theme.activeTopBtnBorder, 'rgba(0, 0, 0, 0)', `顶栏展开态工作台按钮不描边，实际 ${theme.activeTopBtnBorder}`);
  }

  // 1a) WhatsApp 页面四周留 4px、自己带圆角：有页面的账号页去掉顶栏底线和工作台左线；出错页、轻量号、翻译页照旧有线
  const lines = async () => js(() => {
    const top = document.querySelector('#topbar');
    const panel = document.querySelector('#panel');
    return {
      waView: document.body.classList.contains('wa-view'),
      top: top && !top.hidden ? getComputedStyle(top).borderBottomColor : '',
      panel: panel && !panel.hidden ? getComputedStyle(panel).borderLeftColor : '',
    };
  });
  const NONE = 'rgba(0, 0, 0, 0)';
  await push({ activeId: 'a1', page: 'account', panelOpen: true });
  let ln = await lines();
  assert(ln.waView && ln.top === NONE && ln.panel === NONE, `网页号账号页：顶栏底线、工作台左线都去掉，实际 ${JSON.stringify(ln)}`);
  for (const [patch, what] of [[{ activeId: 'a3' }, '出错页'], [{ activeId: 'a4' }, '轻量号'], [{ activeId: 'a1', locked: true }, '锁着']]) {
    await push({ page: 'account', panelOpen: true, ...patch });
    ln = await lines();
    assert(!ln.waView && (ln.top === '' || ln.top !== NONE) && (ln.panel === '' || ln.panel !== NONE), `${what}没有 WhatsApp 页面，线照旧：${JSON.stringify(ln)}`);
  }
  await push({ activeId: 'a1', page: 'translate', panelOpen: false });
  assert.strictEqual((await lines()).waView, false, '翻译页不算有 WhatsApp 页面');

  // 1a') 侧栏号码只写尾号（完整号码在悬停提示里）；问题行照旧写问题
  await push({ activeId: 'a1', page: 'account' });
  const subs = await js(() => Object.fromEntries([...document.querySelectorAll('#side .row.acc-row')].map((r) => [r.querySelector('.name-text').textContent, [r.querySelector('.sub') ? r.querySelector('.sub').textContent : '', r.title]])));
  assert.strictEqual(subs['Lukas DE'][0], '尾号 6789', `侧栏号码只写尾号：${JSON.stringify(subs)}`);
  assert(subs['Lukas DE'][1].includes('+49 151 2345 6789'), `完整号码还在悬停提示里：${JSON.stringify(subs)}`);
  assert.strictEqual(subs['Sophie FR'][0], '代理连不上', '有问题的号照旧写问题');

  // 1a'') 工具行、底部按钮、「账号」旁的 +：不带框；工具行 36 高、行距和账号行一样
  const tools = await js(() => {
    const cs = (el) => getComputedStyle(el);
    const rows = [...document.querySelectorAll('#side .tool-row')];
    const acc = [...document.querySelectorAll('#side .list .acc-row')].slice(0, 2);
    const boxes = [...document.querySelectorAll('#side .avatar.tool, #side .foot .icon-btn, #side .add-btn')];
    return {
      heights: rows.map((r) => r.getBoundingClientRect().height),
      gaps: rows.slice(1).map((r, i) => r.getBoundingClientRect().top - rows[i].getBoundingClientRect().bottom),
      accGap: acc[1].getBoundingClientRect().top - acc[0].getBoundingClientRect().bottom,
      boxed: boxes.filter((b) => cs(b).borderTopWidth !== '0px' && cs(b).borderTopColor !== 'rgba(0, 0, 0, 0)' || cs(b).backgroundColor !== 'rgba(0, 0, 0, 0)' || cs(b).boxShadow !== 'none').map((b) => b.className),
      iconSizes: boxes.map((b) => b.querySelector('svg').getAttribute('width')),
      toolColor: cs(document.querySelector('#side .avatar.tool')).color,
    };
  });
  assert.deepStrictEqual(tools.heights, [36, 36, 36, 36], `工具行（翻译、待回复、开聊、搜索）36 高：${JSON.stringify(tools)}`);
  assert(tools.gaps.every((g) => g === tools.accGap), `工具行行距和账号行一样：${JSON.stringify(tools)}`);
  assert.deepStrictEqual(tools.boxed, [], `工具图标、底部按钮、+ 不带边框和底色：${JSON.stringify(tools)}`);
  assert(tools.iconSizes.every((x) => x === '18'), `这些图标 18px：${JSON.stringify(tools)}`);
  assert.strictEqual(tools.toolColor, hexToRgb(RADIX.hexDark('sand', 11)), `工具图标常态是 --side-muted：${JSON.stringify(tools)}`);

  // 1a''') 侧栏收起：静音的号不露静音图标、头像和别的号一样居中；收起的分组头是一条短线，点它照样折叠展开
  await js(() => {
    const o = window.wa;
    window.wa = new Proxy(o, { get: (t, k) => (k === 'groupToggle' ? (id) => window.__calls.push(['groupToggle', id]) : t[k]) });
  });
  await push({ activeId: 'a1', page: 'account', collapsed: true, groups: [{ id: 'g1', name: '欧洲客户', collapsed: false, muted: true, count: 2, unread: 0 }],
    accounts: accounts.map((a) => (a.id === 'a2' ? { ...a, groupMuted: true } : a)) });
  const col = await js(() => {
    const vis = (el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
    const center = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
    const rows = [...document.querySelectorAll('#side .row.acc-row')].slice(0, 4);
    const head = document.querySelector('#side .group-head');
    const line = getComputedStyle(head, '::before');
    return {
      muteShown: [...document.querySelectorAll('#side .mute')].filter(vis).length,
      off: rows.map((r) => Math.abs(center(r.querySelector('.avatar')) - center(r))),
      head: { title: head.title, chev: !!head.querySelector('.gchev'), name: vis(head.querySelector('.gname')), lineW: line.width, lineTop: line.borderTopWidth, lineStyle: line.borderTopStyle, lineColor: line.borderTopColor },
    };
  });
  assert.strictEqual(col.muteShown, 0, `收起时不显示静音图标：${JSON.stringify(col)}`);
  assert(col.off.every((d) => d < 0.6), `收起时每个头像都居中（静音的号不歪）：${JSON.stringify(col)}`);
  assert(!col.head.chev && !col.head.name && col.head.lineW === '20px' && col.head.lineStyle === 'solid' && parseFloat(col.head.lineTop) > 0
    && col.head.lineColor === hexToRgb(RADIX.hexDark('sand', 7)), `收起的分组头是一条短线：${JSON.stringify(col.head)}`);
  assert(col.head.title.startsWith('欧洲客户'), `收起的分组头仍有悬停提示：${col.head.title}`);
  await js(() => { window.__calls.length = 0; document.querySelector('#side .group-head').click(); });
  assert.deepStrictEqual(await js(() => window.__calls), [['groupToggle', 'g1']], '点收起的分组头照样折叠展开');
  await push({ collapsed: false });

  // 1b) 轻量号 Micro-LED 纳入 liteStatus：仅 open 亮绿，reconnecting / connecting / 空状态亮琥珀警示灯
  const liteCases = [
    ['open', false, hexToRgb(RADIX.hexDark('green', 9)), '在线绿灯'],
    ['reconnecting', true, hexToRgb(RADIX.hexDark('amber', 9)), '重连琥珀灯'],
    ['connecting', true, hexToRgb(RADIX.hexDark('amber', 9)), '连接中琥珀灯'],
    ['', true, hexToRgb(RADIX.hexDark('amber', 9)), '未就绪琥珀灯'],
  ];
  for (const [liteStatus, expectWarn, wantBg, label] of liteCases) {
    const liteAccs = accounts.map((a) => (a.id === 'a4' ? { ...a, exitChange: false, liteStatus } : a));
    await push({ accounts: liteAccs, activeId: 'a4', page: 'account' });
    const led = await js(() => {
      const row = [...document.querySelectorAll('#side .row.acc-row')].find((r) => r.querySelector('.name-text')?.textContent === 'Marco US');
      const el = row && row.querySelector('.acc-led');
      return el ? { warn: el.classList.contains('warn'), bad: el.classList.contains('bad'), bg: getComputedStyle(el).backgroundColor } : null;
    });
    assert(led && led.warn === expectWarn && !led.bad && led.bg === wantBg, `轻量号 liteStatus=${JSON.stringify(liteStatus)} 应为${label}（${wantBg}），实际 ${JSON.stringify(led)}`);
  }

  // 1c) 轻量号搜索框不压制全局 :focus-visible 焦点环（AGENTS.md §1）
  await push({
    activeId: 'a4',
    page: 'account',
    lite: {
      id: 'a4',
      status: 'open',
      openJid: '4915123456789@s.whatsapp.net',
      view: {
        rev: 1,
        jid: '4915123456789@s.whatsapp.net',
        title: 'Élodie Moreau',
        chats: [{ jid: '4915123456789@s.whatsapp.net', name: 'Élodie Moreau', ts: 1793370000, unread: 0, preview: 'Bonjour' }],
        messages: [{ id: 'L1', me: false, text: 'Bonjour!', ts: 1793370000 }],
      },
    },
  });
  w.focus();
  w.webContents.focus();
  await wait(80);
  const liteFocus = await js(() => {
    const inp = document.querySelector('.lite-search input');
    if (!inp) return null;
    inp.focus();
    const cs = getComputedStyle(inp);
    return { active: document.activeElement === inp, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor };
  });
  assert(
    liteFocus && liteFocus.active && liteFocus.outlineStyle === 'solid' && liteFocus.outlineWidth === '2px'
    && liteFocus.outlineColor === hexToRgb(RADIX.hex('blue', 8)),
    `轻量号搜索框聚焦应保留全局 2px --focus 焦点环，实际 ${JSON.stringify(liteFocus)}`,
  );

  // 1d) 未读角标不盖图标和头像字、不被裁；静音图标不挤名字；键盘焦点环画在行里面
  const badgeAccs = accounts.map((a) => (a.id === 'a1' ? { ...a, unread: 120 } : a.id === 'a2' ? { ...a, name: 'Marco 西班牙', muted: true, unread: 12 }
    : a.id === 'a3' ? { ...a, muted: true, problemShort: '代理断开，端口没有打开，正在自动重试', unread: 5 } : a.id === 'a5' ? { ...a, phone: '', muted: true } : a));
  for (const collapsed of [false, true]) {
    await push({ activeId: 'a1', page: 'account', collapsed, accounts: badgeAccs });
    const bell = await js(() => {
      const b = document.querySelector('#side .bell'); const n = b.querySelector('.dot, .pill'); const d = n.getBoundingClientRect(); const i = b.querySelector('svg').getBoundingClientRect();
      // 展开时数字在铃铛右边（.pill），收起时压在右上角（.dot）：都不盖住铃铛
      return { text: n.textContent, over: n.matches('.pill') ? i.right - d.left : d.bottom - i.top, right: document.querySelector('#side').getBoundingClientRect().right - d.right };
    });
    assert(bell.text === '99+' && bell.over <= 2 && bell.right >= 0, `${collapsed ? '收起' : '展开'}时铃铛角标不盖住铃铛、不出侧栏：${JSON.stringify(bell)}`);
  }
  await js(() => { document.querySelector('#side .list').scrollTop = 0; });
  const dots = await js(() => [...document.querySelectorAll('#side .acc-row .dot')].map((d) => {
    const r = d.getBoundingClientRect(); const a = d.parentElement.getBoundingClientRect(); const l = d.closest('.list').getBoundingClientRect();
    return { text: d.textContent, down: r.bottom - a.top, top: r.top - l.top, right: l.right - r.right };
  }));
  assert(dots.some((d) => d.text === '9+') && dots.every((d) => d.down <= 10 && d.top >= 0 && d.right >= 0), `收起时头像角标少盖字、不被列表裁掉：${JSON.stringify(dots)}`);
  // 号多、行被压矮时：每行都有角标，也不盖住上一行的状态灯（容 1px）
  await push({ activeId: 'a1', page: 'account', collapsed: true, accounts: badgeAccs.map((a) => ({ ...a, unread: 12 })) });
  const hidden = await js(() => {
    const rows = [...document.querySelectorAll('#side .list > .acc-row')];
    return { rows: rows.length, over: rows.slice(1).map((r, i) => {
      const led = rows[i].querySelector('.acc-led').getBoundingClientRect(); const d = r.querySelector('.dot').getBoundingClientRect();
      return led.bottom - d.top;
    }) };
  });
  assert(hidden.rows > 10 && hidden.over.every((v) => v <= 2.5), `收起时下一行的角标不盖住这一行的状态灯：${JSON.stringify(hidden)}`);
  await push({ activeId: 'a1', page: 'account', accounts: badgeAccs.slice(0, 6) }); // 号少，没有滚动条占宽度
  const mutes = await js(() => Object.fromEntries([...document.querySelectorAll('#side .acc-row')].filter((r) => r.querySelector('.mute')).map((r) => {
    const n = r.querySelector('.name-text'); const m = r.querySelector('.mute'); const i = m.querySelector('svg').getBoundingClientRect(); const box = (m.closest('.sub') || r).getBoundingClientRect();
    return [n.textContent, { cut: n.scrollWidth > n.clientWidth, inSub: !!m.closest('.sub'), title: m.title, shown: i.width === 13 && i.right <= box.right + 0.5 }];
  })));
  const muteOk = { cut: false, inSub: true, title: '不弹通知', shown: true };
  assert.deepStrictEqual([mutes['Marco 西班牙'], mutes['Sophie FR']], [muteOk, muteOk], `静音图标在第二行（问题写得很长时也露全），名字不被挤短：${JSON.stringify(mutes)}`);
  assert.deepStrictEqual(mutes['Europe Account 5'] && [mutes['Europe Account 5'].inSub, mutes['Europe Account 5'].shown], [false, true], `没有第二行的号，静音图标放在名字右边：${JSON.stringify(mutes)}`);
  const ring = (sel) => js((s) => { const el = document.querySelector(s); el.focus(); const cs = getComputedStyle(el); return [cs.outlineStyle, cs.outlineWidth, cs.outlineOffset]; }, sel);
  w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
  w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
  await wait(80);
  const inRing = ['solid', '2px', '-2px'];
  assert.deepStrictEqual([await ring('#side .acc-row'), await ring('#side .group-head')], [inRing, inRing], '侧栏账号行、分组头的焦点环画在里面，不被列表裁掉');
  await push({ page: 'settings', panelOpen: false });
  assert.deepStrictEqual(await ring('#side .tab'), inRing, '设置导航的焦点环画在里面');

  // 1e) 开聊历史：名字很长时省略名字，号码始终完整
  await push({ page: 'opennum', panelOpen: false, openHistory: [{ accountId: 'a1', phone: '+49 151 2345 6789', name: 'Friseurbedarf Schneider Großhandel Süddeutschland', at: Date.now() }] });
  const oh = await js(() => {
    const who = document.querySelector('.oh-who').getBoundingClientRect(); const n = document.querySelector('.oh-name'); const num = document.querySelector('.oh-num');
    return { cut: n.scrollWidth > n.clientWidth, num: num.textContent, full: num.getBoundingClientRect().right <= who.right + 0.5 && num.scrollWidth <= num.clientWidth + 1 };
  });
  assert.deepStrictEqual(oh, { cut: true, num: '+49 151 2345 6789', full: true }, `开聊历史号码显示全：${JSON.stringify(oh)}`);

  // 1f) 问题页：只在一句话结束的地方换行
  await push({ activeId: 'a3', page: 'account', accounts: accounts.map((a) => (a.id === 'a3' ? { ...a, problem: '填好代理并测试通过后才会联网扫码。代理只保存在这台电脑上，不会上传到后台。' } : a)) });
  const sents = await js(() => {
    // 每台机器的中文字体宽窄不同：把面板收到刚好放下最长的一句，一定要换行
    const sent = [...document.querySelectorAll('.panel p .sent')].map((x) => x.getBoundingClientRect().width);
    document.querySelector('.panel').style.width = `${Math.ceil(Math.max(...sent)) + 4}px`;
    const t = document.createTreeWalker(document.querySelector('.panel p'), NodeFilter.SHOW_TEXT); const out = []; let top = null;
    for (let n = t.nextNode(); n; n = t.nextNode()) for (let i = 0; i < n.length; i += 1) {
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1); const y = Math.round(r.getBoundingClientRect().top);
      if (y !== top) { out.push(''); top = y; }
      out[out.length - 1] += n.data[i];
    }
    return out;
  });
  assert.deepStrictEqual(sents, ['填好代理并测试通过后才会联网扫码。', '代理只保存在这台电脑上，不会上传到后台。'], `问题页在句子之间换行：${JSON.stringify(sents)}`);

  // 2) Electron user-select: none 铁律（主壳、顶栏、工作台、翻译页、设置页、关于页）
  await push({ activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate' });
  const mainSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    return {
      body: u('body'),
      side: u('#side'),
      brand: u('#side .brand'),
      rowName: u('#side .row .name'),
      topbar: u('#topbar'),
      who: u('#topbar .who'),
      chip: u('#topbar .chip'),
      content: u('#content'),
      wbTabs: u('.wb-tabs'),
      tbTab: u('.tb-tab'),
      dkIn: u('.dk-in'),
      dkOut: u('.dk-out'),
    };
  });
  for (const k of ['body', 'side', 'brand', 'rowName', 'topbar', 'who', 'chip', 'content', 'wbTabs', 'tbTab']) {
    assert.strictEqual(mainSel[k], 'none', `主壳 UI 元素 ${k} 必须为 user-select: none，实际 ${mainSel[k]}`);
  }
  // 切到客户资料与独立翻译页，验证新版暖纸客户资料卡的选区纪律（号码与昵称可选，按钮/壳层不可选，且无旧本地列表与导入导出）
  await push({ activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'customers' });
  const pnSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    return {
      phone: u('.lc-unlinked-phone > span'),
      nick: u('.lc-unlinked-nick'),
      btn: u('.lc-create'),
      status: u('.lc-unlinked-status'),
      hasLegacy: !!(document.querySelector('#panel .pn-tools') || document.querySelector('#panel .pn-list') || document.querySelector('#panel .pn-foot')),
    };
  });
  assert.strictEqual(pnSel.hasLegacy, false, '客户资料页不应再出现旧 .pn-tools / .pn-list / .pn-foot');
  assert.strictEqual(pnSel.phone, 'text', `未建档号码应可复制（user-select: text），实际 ${pnSel.phone}`);
  assert.strictEqual(pnSel.nick, 'text', `WhatsApp 昵称应可复制（user-select: text），实际 ${pnSel.nick}`);
  assert.strictEqual(pnSel.btn, 'none', `操作按钮必须为 user-select: none，实际 ${pnSel.btn}`);
  assert.strictEqual(pnSel.status, 'none', `状态文案必须为 user-select: none，实际 ${pnSel.status}`);

  await push({ page: 'translate', panelOpen: false });
  const tpSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    return { head: u('.tp-head h1'), text: u('.tp-text'), histHead: u('.tp-hist-head') };
  });
  assert.strictEqual(tpSel.head, 'none', `翻译页标题应为 none，实际 ${tpSel.head}`);
  assert.strictEqual(tpSel.histHead, 'none', `最近记录标题应为 none，实际 ${tpSel.histHead}`);
  assert.strictEqual(tpSel.text, 'text', `翻译页文本框应为 text，实际 ${tpSel.text}`);

  const histVis = () => js(() => getComputedStyle(document.querySelector('.tp-hist-head')).visibility);
  assert.strictEqual(await histVis(), 'hidden', '还没有记录时不显示「最近记录」标题');
  await js(() => { tp.hist.push({ src: '有货', out: 'Auf Lager', at: Date.now() }); tpHist(true); });
  assert.strictEqual(await histVis(), 'visible', '有了记录就显示「最近记录」');

  // 设置页 › 快捷设置：标题、标签、磁贴、按钮全为 none，且分组采用 14px 圆角纯白卡 + 拨动开关
  await push({ page: 'settings', panelOpen: false });
  const setSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    const card = document.querySelector('.set-card');
    const swOn = document.querySelector('.set-card .switch[aria-checked="true"]');
    const probe = document.createElement('i');
    probe.style.color = 'var(--control-on)';
    document.body.append(probe);
    const ink = getComputedStyle(probe).color;
    probe.remove();
    return {
      ink,
      content: u('#content'),
      h1: u('#content h1'),
      qkTile: u('.qk-tile'),
      setTitle: u('.setrow .title'),
      setDesc: u('.setrow .desc'),
      tab: u('#side .tab'),
      back: u('#side .back'),
      cardBg: card ? getComputedStyle(card).backgroundColor : '',
      cardRadius: card ? getComputedStyle(card).borderRadius : '',
      swBg: swOn ? getComputedStyle(swOn).backgroundColor : '',
      swBorder: swOn ? getComputedStyle(swOn).borderTopColor : '',
      swDot: swOn ? getComputedStyle(swOn, '::before').content : '',
    };
  });
  for (const k of ['content', 'h1', 'qkTile', 'setTitle', 'setDesc', 'tab', 'back']) {
    assert.strictEqual(setSel[k], 'none', `设置页 UI 元素 ${k} 必须为 user-select: none，实际 ${setSel[k]}`);
  }
  assert.strictEqual(setSel.cardBg, 'rgb(255, 255, 255)', `设置页分组白卡应为纯白底，实际 ${setSel.cardBg}`);
  assert.strictEqual(setSel.cardRadius, '14px', `设置页分组白卡应为 14px 圆角，实际 ${setSel.cardRadius}`);
  // 开着时整条墨色（底色和边框都是 --control-on），不画槽里的 4px 小点
  assert.strictEqual(setSel.swBg, setSel.ink, `开关开着时整条应为墨色，实际 ${setSel.swBg}`);
  assert.strictEqual(setSel.swBorder, setSel.ink, `开关开着时边框应和底色同为墨色，实际 ${setSel.swBorder}`);
  assert.strictEqual(setSel.swDot, 'none', `开关槽里不再画小点，实际 ::before content ${setSel.swDot}`);

  // 设置页 › 关于：标签 none，版本号与 KV 右列值 text
  await js(() => { const b = [...document.querySelectorAll('#side .tab')].find((x) => x.textContent.trim() === '关于'); if (b) b.click(); });
  await wait(250);
  const aboutSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    return {
      h1: u('#content h1'),
      ver: u('.about-ver'),
      kvKey: u('.kv span:nth-child(1)'),
      kvVal: u('.kv span:nth-child(2)'),
    };
  });
  assert.strictEqual(aboutSel.h1, 'none', `关于页标题应为 none，实际 ${aboutSel.h1}`);
  assert.strictEqual(aboutSel.kvKey, 'none', `KV 键名应为 none，实际 ${aboutSel.kvKey}`);
  assert.strictEqual(aboutSel.ver, 'text', `关于页版本号应可复制（text），实际 ${aboutSel.ver}`);
  assert.strictEqual(aboutSel.kvVal, 'text', `KV 值列应可复制（text），实际 ${aboutSel.kvVal}`);

  // 3) 极细透明轨滚动条：Chromium 121+ 不被 scrollbar-width: thin 覆盖，且可真实滚动
  await push({ activeId: 'a1', page: 'account', panelOpen: true });
  const sb = await js(() => {
    const list = document.querySelector('#side .list');
    const content = document.querySelector('#content');
    const supportsWebkit = CSS.supports('selector(::-webkit-scrollbar)');
    const listStyle = getComputedStyle(list);
    const contentStyle = getComputedStyle(content);
    const before = list.scrollTop;
    list.scrollTop = 120;
    const after = list.scrollTop;
    list.scrollTop = 0;
    return {
      supportsWebkit,
      listWidth: listStyle.scrollbarWidth,
      listScheme: listStyle.colorScheme,
      contentWidth: contentStyle.scrollbarWidth,
      scrollable: list.scrollHeight > list.clientHeight,
      scrolled: after > before,
    };
  });
  assert.strictEqual(sb.supportsWebkit, true, 'Electron Chromium 应支持 selector(::-webkit-scrollbar)');
  assert.strictEqual(sb.listWidth, 'auto', `侧栏列表 scrollbar-width 应重置为 auto 让 ::-webkit-scrollbar 生效，实际 ${sb.listWidth}`);
  assert.strictEqual(sb.contentWidth, 'auto', `主区 #content scrollbar-width 应重置为 auto，实际 ${sb.contentWidth}`);
  assert.strictEqual(sb.listScheme, 'dark', `深炭侧栏列表 color-scheme 应为 dark，实际 ${sb.listScheme}`);
  assert(sb.scrollable && sb.scrolled, `侧栏列表应可正常滚动：${JSON.stringify(sb)}`);

  // 3b) 状态推送整块重画侧栏：列表停在原来的位置；换到露不出来的号照旧回到最上面；设置页的分页列表不接着用
  const listTop = () => js(() => document.querySelector('#side .list').scrollTop);
  const scrollList = (y) => js((v) => { document.querySelector('#side .list').scrollTop = v; }, y);
  await scrollList(150);
  assert.strictEqual(await listTop(), 150, '列表滚到 150');
  await push({ activeId: 'a1', page: 'account', panelOpen: true, totalMB: 851 });
  assert.strictEqual(await listTop(), 150, '状态推送后侧栏列表不跳回最上面');
  const seen = await js(() => {
    const box = document.querySelector('#side .list').getBoundingClientRect();
    return [...document.querySelectorAll('#side .acc-row')].filter((r) => r.getBoundingClientRect().top > box.top && r.getBoundingClientRect().bottom < box.bottom).map((r) => r.dataset.k);
  });
  await push({ activeId: seen[1], page: 'account', panelOpen: true });
  assert.strictEqual(await listTop(), 150, '换到看得见的号：列表不动');
  await push({ activeId: 'a1', page: 'account', panelOpen: true });
  assert.strictEqual(await listTop(), 0, '换到露不出来的号：照旧回到最上面');
  await scrollList(150);
  await push({ page: 'settings', panelOpen: false });
  assert.strictEqual(await listTop(), 0, '设置页的分页列表从头开始');

  // 3c) 键盘焦点：重画后还在同一个按钮上；焦点在别处、锁着时不抢；鼠标点过的不冒出焦点环
  w.focus(); w.webContents.focus(); await wait(80);
  const focusAfter = async (sel, patch) => {
    await push({ activeId: 'a1', page: 'account', panelOpen: true, unread: 0 });
    await js(() => { document.activeElement.blur(); });
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' }); w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' }); await wait(80);
    await js((q) => { document.querySelector(q).focus(); window.__was = document.activeElement; }, sel);
    await push({ activeId: 'a1', page: 'account', panelOpen: true, ...patch });
    return js(() => ({ tag: document.activeElement.tagName, k: document.activeElement.dataset.k || document.activeElement.getAttribute('aria-label') || '', fresh: document.activeElement !== window.__was, ring: document.activeElement.matches(':focus-visible') }));
  };
  const more = { accounts: accounts.map((a) => (a.id === 'a7' ? { ...a, unread: 5, name: 'Lyon' } : a)) };
  assert.deepStrictEqual(await focusAfter('#side .acc-row[data-k="a7"]', more), { tag: 'BUTTON', k: 'a7', fresh: true, ring: true }, '账号行的焦点留在同一个号上');
  assert.deepStrictEqual(await focusAfter('#side .group-head', more), { tag: 'BUTTON', k: 'g1', fresh: true, ring: true }, '分组头的焦点留着');
  assert.deepStrictEqual(await focusAfter('#topbar .icon-btn[aria-label="刷新"]', more), { tag: 'BUTTON', k: '刷新', fresh: true, ring: true }, '顶栏按钮的焦点留着');
  await js(() => { const x = document.createElement('textarea'); x.id = 'elsewhere'; document.body.append(x); });
  assert.strictEqual((await focusAfter('#elsewhere', more)).tag, 'TEXTAREA', '焦点在别的输入框里：侧栏不抢');
  await js(() => { document.getElementById('elsewhere').remove(); });
  assert.notStrictEqual((await focusAfter('#side .acc-row[data-k="a7"]', { locked: true })).k, 'a7', '锁上以后不把焦点放回侧栏');
  await push({ activeId: 'a1', page: 'account', panelOpen: true });
  const spot = await js(() => { const r = document.querySelector('#side .acc-row[data-k="a4"]').getBoundingClientRect(); return { x: Math.round(r.left + 60), y: Math.round(r.top + r.height / 2) }; });
  for (const type of ['mouseDown', 'mouseUp']) w.webContents.sendInputEvent({ type, ...spot, button: 'left', clickCount: 1 });
  await wait(150);
  assert.strictEqual(await js(() => document.activeElement.dataset.k), 'a4', '鼠标点在账号行上');
  await push({ activeId: 'a4', page: 'account', panelOpen: true });
  assert.strictEqual(await js(() => !!document.querySelector('#side :focus-visible')), false, '鼠标点过的行重画后不冒出焦点环');

  // 4) 登录锁 + 426 自救页（900x600 不裁、白卡片落暖纸底、深炭侧栏遥测位琥珀微灯无全宽更新卡）
  w.setContentSize(900, 600);
  await push({
    loginLocked: true,
    page: 'login',
    panelOpen: false,
    team: { policy: 'required', login: 'none', upgradeRequired: true, error: '这个版本太旧，请更新 WAswitch' },
    update: { status: 'none', needLogin: true },
  });
  const auth = await js(() => {
    const card = document.querySelector('.login-page .login-card');
    const h1 = card && card.querySelector('h1');
    const input = card && card.querySelector('input');
    const sideUpdCard = document.querySelector('#side .updcard');
    const sideTele = document.querySelector('#side .ob-status-card');
    const sideWarnLed = sideTele && sideTele.querySelector('.ob-led.dark-warn');
    return {
      hasCard: !!card,
      cardBg: card ? getComputedStyle(card).backgroundColor : '',
      h1Sel: h1 ? getComputedStyle(h1).userSelect : '',
      inputSel: input ? getComputedStyle(input).userSelect : '',
      errSel: card && card.querySelector('.login-err') ? getComputedStyle(card.querySelector('.login-err')).userSelect : '',
      hasSideUpdCard: !!sideUpdCard,
      sideTeleBg: sideTele ? getComputedStyle(sideTele).backgroundColor : '',
      sideTeleOk: !!sideTele && !!sideWarnLed && sideTele.innerText.includes('需更新'),
    };
  });
  assert(auth.hasCard && auth.cardBg === 'rgb(255, 255, 255)', `登录锁页应为纯白卡片：${JSON.stringify(auth)}`);
  assert.strictEqual(auth.h1Sel, 'none', '登录页标题不可选中');
  assert.strictEqual(auth.inputSel, 'text', '登录页输入框可选中');
  assert.strictEqual(auth.errSel, 'text', '登录页报错文案应可选中复制');
  assert.strictEqual(auth.hasSideUpdCard, false, '426 锁屏左栏不叠加全宽更新卡');
  assert(auth.sideTeleOk && auth.sideTeleBg === hexToRgb(RADIX.hexDark('sand', 2)), `深炭侧栏 426 遥测卡底色应为 charcoal-2 且含琥珀微灯需更新：${JSON.stringify(auth)}`);

  // 5) MCP 独立设置窗：body user-select: none，状态和出错的字 user-select: text，暖纸底
  const mcpWin = new BrowserWindow({
    show: true, width: 620, height: 680,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  await mcpWin.loadFile(path.join(__dirname, '..', 'src', 'mcp', 'settings.html'));
  await wait(200);
  const mcp = await mcpWin.webContents.executeJavaScript(`(() => ({
    bodyBg: getComputedStyle(document.body).backgroundColor,
    bodySel: getComputedStyle(document.body).userSelect,
    h1Sel: getComputedStyle(document.querySelector('h1')).userSelect,
    swSel: getComputedStyle(document.querySelector('.switch')).userSelect,
    descSel: getComputedStyle(document.querySelector('.row .desc')).userSelect,
    bodySb: getComputedStyle(document.body).scrollbarWidth,
  }))()`);
  assert.strictEqual(mcp.bodyBg, wantPaperBg, `MCP 设置窗应为暖纸底 ${wantPaperBg}，实际 ${mcp.bodyBg}`);
  assert.strictEqual(mcp.bodySel, 'none', `MCP 设置窗 body 应为 user-select: none，实际 ${mcp.bodySel}`);
  assert.strictEqual(mcp.h1Sel, 'none', `MCP 设置窗标题应为 none，实际 ${mcp.h1Sel}`);
  assert.strictEqual(mcp.swSel, 'none', `MCP 设置窗开关标签应为 none，实际 ${mcp.swSel}`);
  assert.strictEqual(mcp.descSel, 'text', `MCP 设置窗状态和出错的字应为 text，实际 ${mcp.descSel}`);
  assert.strictEqual(mcp.bodySb, 'auto', `MCP 设置窗 scrollbar-width 应为 auto，实际 ${mcp.bodySb}`);

  done(0, 'check-ui-warm-sidebar: ok');
}).catch((e) => done(1, `check-ui-warm-sidebar FAIL: ${e && e.stack || e}`));
