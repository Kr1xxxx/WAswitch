// 暖纸主区 + 固定深炭左侧栏、全壳 user-select: none 铁律、极细透明轨滚动条行为自检。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-ui-warm-sidebar.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');
const RADIX = require('../src/colors/radix');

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
        if (k === 'panelData') return async () => ({
          customers: [{ id: 'c1', name: 'Emma Wilson', phone: '+44 7700 900123', accountId: 'a1', tags: ['VIP'], note: 'Weekly wholesale order' }],
        });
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
        exitHasLed: !!exitLed,
        activeTopBtnBg: activeTopBtn ? getComputedStyle(activeTopBtn).backgroundColor : '',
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
    if (id === 'a1' || id === 'a2') assert.strictEqual(theme.exitChipBg, 'rgb(255, 255, 255)', `正常线路键帽应为白底，实际 ${theme.exitChipBg}`);
    assert.strictEqual(theme.activeTopBtnBg, 'rgb(255, 255, 255)', `顶栏展开态工作台按钮应为白底键帽，实际 ${theme.activeTopBtnBg}`);
  }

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

  // 设置页 › 快捷设置：标题、标签、磁贴、按钮全为 none，且分组采用 14px 圆角纯白卡 + 凹槽机械开关
  await push({ page: 'settings', panelOpen: false });
  const setSel = await js(() => {
    const u = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).userSelect : 'MISSING'; };
    const card = document.querySelector('.set-card');
    const swOn = document.querySelector('.set-card .switch[aria-checked="true"]');
    return {
      content: u('#content'),
      h1: u('#content h1'),
      qkTile: u('.qk-tile'),
      setTitle: u('.setrow .title'),
      setDesc: u('.setrow .desc'),
      tab: u('#side .tab'),
      back: u('#side .back'),
      cardBg: card ? getComputedStyle(card).backgroundColor : '',
      cardRadius: card ? getComputedStyle(card).borderRadius : '',
      swLed: swOn ? getComputedStyle(swOn, '::before').backgroundColor : '',
    };
  });
  for (const k of ['content', 'h1', 'qkTile', 'setTitle', 'setDesc', 'tab', 'back']) {
    assert.strictEqual(setSel[k], 'none', `设置页 UI 元素 ${k} 必须为 user-select: none，实际 ${setSel[k]}`);
  }
  assert.strictEqual(setSel.cardBg, 'rgb(255, 255, 255)', `设置页分组白卡应为纯白底，实际 ${setSel.cardBg}`);
  assert.strictEqual(setSel.cardRadius, '14px', `设置页分组白卡应为 14px 圆角，实际 ${setSel.cardRadius}`);
  assert.strictEqual(setSel.swLed, hexToRgb(RADIX.hex('green', 9)), `机械开关开启态槽内 Micro-LED 应为绿色，实际 ${setSel.swLed}`);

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

  // 5) MCP 独立设置窗：body user-select: none，pre user-select: text，暖纸底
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
    preSel: getComputedStyle(document.querySelector('pre')).userSelect,
    bodySb: getComputedStyle(document.body).scrollbarWidth,
  }))()`);
  assert.strictEqual(mcp.bodyBg, wantPaperBg, `MCP 设置窗应为暖纸底 ${wantPaperBg}，实际 ${mcp.bodyBg}`);
  assert.strictEqual(mcp.bodySel, 'none', `MCP 设置窗 body 应为 user-select: none，实际 ${mcp.bodySel}`);
  assert.strictEqual(mcp.h1Sel, 'none', `MCP 设置窗标题应为 none，实际 ${mcp.h1Sel}`);
  assert.strictEqual(mcp.swSel, 'none', `MCP 设置窗开关标签应为 none，实际 ${mcp.swSel}`);
  assert.strictEqual(mcp.preSel, 'text', `MCP 设置窗 pre 代码块应为 text，实际 ${mcp.preSel}`);
  assert.strictEqual(mcp.bodySb, 'auto', `MCP 设置窗 scrollbar-width 应为 auto，实际 ${mcp.bodySb}`);

  done(0, 'check-ui-warm-sidebar: ok');
}).catch((e) => done(1, `check-ui-warm-sidebar FAIL: ${e && e.stack || e}`));
