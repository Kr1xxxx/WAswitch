// 工作台「AI 回复」自然滚动对话流版 Electron 自检（src/shell/ai-reply.js）：
// 覆盖：
// 1) 页签那一行只放页签；读最近 10/20/40 条在模型菜单最下面一行（没有模型菜单时是输入框左下的下拉框），新对话在这一页最上面靠右（没有对话时不显示），彻底无「留 N 轮」下拉框；
//    「思考」关/低/中/高在「读最近消息」下面一行，只列当前模型能用的档；只有一个模型时左下是「设置」（改过的才写出来）按钮和三行菜单（加「回复长度」）；来财没给等级就没有；
// 2) 未开聊（0 轮）：客户刚发来最近 3 句（无重复起草大按钮），支持有原话/无原话两种空态，底部输入框支持直接打字回车、空框 Tab 或点「帮我回」开聊；
// 3) 纯 say（先问后答/拒答）无白卡无按钮；say + reply + zh 混合同轮合一；
// 4) 开聊后（>= 1 轮）：隐藏顶部客户原话区，所有轮次从旧到新全部自然展开滚动，彻底无折叠条；历史建议卡可直接点「放进输入框 / 换一版 / 复制」；
// 5) 含【交期】等待填项仅柔和标黄，绝不锁死或改写「放进输入框」按钮；填入后温和黄字提醒，且绝不清空右侧持久对话；
// 6) 客户新消息感知：已有对话时左侧新消息到达，底部单行纯轻提示条（无重复按钮），点底部「帮我回」起草后清掉绿条并读取最新聊天记录；
// 7) 复制粘贴友好：活跃选区重绘保护（选区期间 2 秒轮询不冲掉选区，选区清除后自动补画）与 user-select 纪律；
// 8) 900x600 最小窗口 + 350px 右侧工作台排版不折成一字一行、不裁切；新对话可撤销；额度用完/报错/切对话恢复正常；
// 9) 建议回复卡：按钮行放进输入框、换一版、简洁点、复制，350 宽一行放得下；改过的稿子带 aiText（AI 原文）发给 AI，AI 写出新稿后去掉；
// 10) 草稿用了没有（来财给了编号才报，见 reply-use.js）：放进输入框、复制成功才报，改字只报一次，填待填项不算改，老草稿用自己的编号，界面样子不变。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-ai.js
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const R1 = 'Hi Emma, the 0.07 D curl trays are 5 USD each and MOQ is 100 trays. Production takes 【交期】 and freight is 【运费】.';
const Z1 = '你好 Emma，0.07 D 卷的盒子每盒 5 美金，起订 100 盒。生产要【交期】，运费是【运费】。';
const QUOTES = [
  'Hi! I run a lash studio in Manchester.',
  'How much are the 0.07 D curl trays? And what is your MOQ?',
  'Could you also tell me how long shipping takes?',
  'Thanks a lot!',
];

const helpers = () => {
  window.__base = (over) => ({
    seq: 0, accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: true,
    items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: 'Cloud', model: 'DeepSeek' }],
    modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
    aiReply: true, aiOver: false,
    aiDraft: null,
    aiCtx: { last: window.__QUOTES, incomingSig: 'sig-init' },
    aiModels: [
      { id: 'auto', label: '自动', hint: '推荐' },
      { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
      { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
      { id: 'claude:claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: '均衡' },
    ],
    aiDefaultModel: 'gemini:gemini-3.8-flash',
    aiPrefs: { msgs: 20, model: 'auto' },
    ...over,
  });
  window.__n = 0;
  window.__over = {};
  window.__push = (over) => {
    window.__n += 1;
    Object.assign(window.__over, over);
    const d = window.__base({ seq: window.__n, ...window.__over });
    window.__dock = d;
    window.__cbs.dock(JSON.parse(JSON.stringify(d)));
  };
  window.__st = { accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'ai', platform: 'linux', collapsed: false };
  window.__tab = (t) => { window.__st.panelTab = t; window.__cbs.state({ ...window.__st }); };
  window.__asked = () => { const a = window.__panelTabs || []; return a.length ? a[a.length - 1] : null; };
  window.__wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 真按键：主进程看到 __keyReq 就逐个 sendInputEvent，发完设 __keyDone（见下面的 pump）
  window.__keys = async (keys) => { window.__keyDone = false; window.__keyReq = keys; while (!window.__keyDone) await window.__wait(20); await window.__wait(80); };
  // 截图 7 个模型时打开的菜单（设了 SNAP_DIR 才截，否则直接过）
  window.__snap7 = async () => { window.__snapDone = false; window.__snapReq = true; while (!window.__snapDone) await window.__wait(20); };
  window.__type = (sel, str) => { const el = document.querySelector(sel); el.focus(); for (const c of str) { el.value += c; el.dispatchEvent(new Event('input', { bubbles: true })); } };
  window.__clear = (sel) => { const el = document.querySelector(sel); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.__btn = (text) => [...document.querySelectorAll('#panel button')].find((x) => x.textContent.trim() === text || (!x.textContent.trim() && x.getAttribute('aria-label') === text));
  window.__last = () => { const a = window.__aiDrafts || []; return a.length ? a[a.length - 1] : null; };
  window.__tabs = () => [...document.querySelectorAll('.tb-tab')].map((x) => x.firstChild.textContent);
  window.__layout = () => {
    const tabs = document.querySelector('.wb-tabs');
    const panel = document.querySelector('#panel').getBoundingClientRect();
    const one = (el) => { const r = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(el).lineHeight) || 21; return r.height < lh * 1.9 || el.classList.contains('tb-tab'); };
    const labels = [...document.querySelectorAll('#panel .tb-tab, #panel .wb-tabs button, #panel .ar-new-chat, #panel .ar-box-left button, #panel .ar-box-left select, #panel .ar-acts button, #panel .ar-gap-note, #panel .ar-new-text, #panel .ar-model-trig, #panel .ar-quick, #panel .ar-chip')].filter((el) => el.offsetParent);
    const clipped = [...document.querySelectorAll('#panel .wb-tabs button, #panel .ar-new-chat, #panel .ar-box-left select, #panel .ar-acts button, #panel .ar-new-text, #panel .ar-quick, #panel .ar-chip')].filter((el) => el.offsetParent && el.scrollWidth > el.clientWidth + 1);
    // 输入框底栏左右两块不能叠在一起（左边条数、模型，右边帮我回和发送）
    const left = document.querySelector('.ar-box-left');
    const leftLast = left ? [...left.children].filter((el) => el.offsetParent).pop() : null;
    const bar = document.querySelector('.ar-composer');
    const trig = document.querySelector('.ar-model-trig');
    const right = document.querySelector('.ar-box-right');
    const barOverlap = !!(right && right.offsetParent && [trig, leftLast].some((el) => el && el.offsetParent && el.getBoundingClientRect().right > right.getBoundingClientRect().left + 0.5));
    // 左下各块（模型、条数下拉）按「看得到的内容」算右边：内容被挤出按钮也算（按钮自己的框不叠，字叠在别的块上也不行）
    const leftKids = left ? [...left.children].filter((el) => el.offsetParent) : [];
    const leftCollide = leftKids.some((el, i) => {
      const next = leftKids[i + 1];
      if (!next) return false;
      const r = el.getBoundingClientRect();
      return Math.max(r.right, r.left + el.scrollWidth) > next.getBoundingClientRect().left + 0.5;
    });
    // 模型名在按钮里看得到的宽度至少 6 个字（名字本来就短的按名字本身）
    const nameEl = document.querySelector('.ar-box-left .ar-model-name');
    let nameShort = false;
    if (nameEl && nameEl.offsetParent && trig) {
      const nr = nameEl.getBoundingClientRect();
      const seen = Math.min(nr.right, trig.getBoundingClientRect().right) - nr.left;
      const need = Math.min(6 * parseFloat(getComputedStyle(nameEl).fontSize), nameEl.scrollWidth);
      nameShort = Math.min(seen, nameEl.clientWidth) < need - 1;
    }
    return {
      pw: Math.round(panel.width),
      leftCollide,
      nameShort,
      fits: tabs.scrollWidth <= tabs.clientWidth,
      wrapped: labels.filter((el) => !one(el)).map((el) => el.textContent.trim()),
      clipped: clipped.map((el) => el.textContent.trim()),
      barOverlap,
      pinned: bar ? Math.abs(bar.getBoundingClientRect().bottom + 16 - panel.bottom) <= 1 : null,
      noXScroll: document.querySelector('.ar-talk') ? document.querySelector('.ar-talk').scrollWidth <= document.querySelector('.ar-talk').clientWidth + 1 : true,
    };
  };
};

const run = async () => {
  const R1 = window.__R1;
  const Z1 = window.__Z1;
  const out = {};

  // 1) 无权限隐藏页签；翻译页上没有条数和新对话；页签那一行只放页签
  window.__tab('translate');
  window.__push({ aiReply: false });
  await window.__wait(200);
  out.noCap = window.__tabs();
  out.toolsOnTranslate = !!document.querySelector('#panel .ar-msgs-sel, #panel .ar-msgs-row, #panel .ar-new-chat');
  window.__push({ aiReply: true });
  await window.__wait(100);
  out.cap = window.__tabs();
  window.__tab('ai');
  await window.__wait(200);

  // 2) 未开聊 0 轮：无独立 .ar-head 子顶栏；有模型菜单时左下没有条数下拉（条数在模型菜单里），没有对话时不显示新对话；无「留 N 轮」；底部一层白输入框 + 多模型触发器
  const sels = [...document.querySelectorAll('#panel .ar-msgs-sel')];
  const boxCs = getComputedStyle(document.querySelector('.ar-box'));
  const barCs = getComputedStyle(document.querySelector('.ar-box-bar'));
  out.idle = {
    hasOldHead: !!document.querySelector('.ar-head'),
    tabRowOnlyTabs: [...document.querySelector('.wb-tabs').children].every((el) => el.classList.contains('tb-tab')),
    sels: sels.length,
    hasKeep: document.body.textContent.includes('留 5 轮') || document.querySelectorAll('.ar-foot select').length > 0,
    newBtnHidden: window.__btn('新对话').hidden && !window.__btn('新对话').offsetParent,
    quotes: [...document.querySelectorAll('.ar-empty .ar-q')].map((x) => x.textContent),
    // 截行数的那一层不能有上下内边距，否则被截掉的第 4 行会从内边距里露出来半截
    quoteClipPad: [...document.querySelectorAll('.ar-empty .ar-q')].map((q) => { const el = [q, ...q.querySelectorAll('*')].find((x) => getComputedStyle(x).overflow === 'hidden'); if (!el) return -1; const c = getComputedStyle(el); return parseFloat(c.paddingTop) + parseFloat(c.paddingBottom); }),
    hasDraftCta: !!document.querySelector('.ar-draft-cta') || !!window.__btn('帮我起草一条回复'),
    hasNewBtn: !!document.querySelector('.ar-new-btn'),
    hasQuickBtn: !!document.querySelector('.ar-quick') && !document.querySelector('.ar-quick').disabled,
    placeholder: document.querySelector('.ar-ask').placeholder,
    sendDisabled: window.__btn('发给 AI').disabled,
    hasShell: !!document.querySelector('.ar-shell'),
    boxRadius: boxCs.borderRadius,
    barTopBorder: barCs.borderTopWidth,
    modelTrigText: document.querySelector('.ar-model-trig') ? document.querySelector('.ar-model-trig').textContent.trim() : '',
    lay: window.__layout(),
    // 下面一排：「帮我回」和发送钮一样高；左下第一个控件里的字和输入框里的字左边对齐
    barH: [document.querySelector('.ar-quick'), document.querySelector('.ar-send')].map((el) => el.getBoundingClientRect().height),
    textX: (() => {
      const lx = (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft);
      const first = [...document.querySelector('.ar-box-left').children].find((el) => el.offsetParent);
      return { ask: lx(document.querySelector('.ar-ask')), ctl: first ? lx(first) : -1 };
    })(),
  };

  // 2a) 0 轮无原话空态：无 .ar-draft-cta、无原话卡片，底部「帮我回」与输入盒自然贴底
  window.__push({ aiCtx: { last: [], incomingSig: '' } });
  await window.__wait(100);
  out.idleNoQuotes = {
    hasEmpty: !!document.querySelector('.ar-empty'),
    quoteCount: document.querySelectorAll('.ar-empty .ar-q').length,
    hasCtxHead: !!document.querySelector('.ar-empty .ar-ctx-head'),
    hasDraftCta: !!document.querySelector('.ar-draft-cta'),
    hasQuickBtn: !!document.querySelector('.ar-quick') && !document.querySelector('.ar-quick').disabled,
    lay: window.__layout(),
  };
  window.__push({ aiCtx: { last: window.__QUOTES, incomingSig: 'sig-init' } });
  await window.__wait(100);

  // 2b) 多模型选择器交互：点开向上菜单 -> 外部点击关闭 -> 再打开 Esc 关闭并还焦点 -> 选中 Gemini 触发 aiPrefs -> 单模型与老服务端整块隐藏 -> 恢复多模型 + 下线回落
  window.__aiPrefs = [];
  const trig0 = document.querySelector('.ar-model-trig');
  trig0.click();
  await window.__wait(50);
  const menuOpenItems = [...document.querySelectorAll('.ar-model-menu .ar-model-item')].map((x) => ({
    id: x.dataset.modelId,
    checked: x.getAttribute('aria-checked'),
  }));
  const menuHiddenWhenOpen = document.querySelector('.ar-model-menu').hidden;
  document.querySelector('.ar-talk').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  await window.__wait(50);
  const closedByOutside = document.querySelector('.ar-model-menu').hidden;
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(50);
  const closedByEsc = document.querySelector('.ar-model-menu').hidden && document.activeElement === document.querySelector('.ar-model-trig');
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  const pickEl = document.querySelector('.ar-model-item[data-model-id="gemini:gemini-3.8-flash"]');
  pickEl.focus();
  pickEl.click();
  await window.__wait(80);
  const pickedModelPrefs = window.__aiPrefs.slice();
  const trigAfterPick = document.querySelector('.ar-model-name').textContent;
  const refocusedAfterPick = document.activeElement === document.querySelector('.ar-model-trig');
  // 模型菜单最下面一行「读最近消息」10 / 20 / 40 条：点「40 条」发 aiPrefs、选中挪过去、菜单收起、焦点回到模型按钮
  window.__aiPrefs = [];
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  const row = document.querySelector('.ar-model-menu .ar-msgs-row');
  const optState = () => [...document.querySelectorAll('.ar-model-menu .ar-msgs-opt[data-msgs]')].map((x) => `${x.textContent}:${x.getAttribute('aria-checked')}`);
  const rowCs = row ? getComputedStyle(row) : null;
  const fontOf = (sel) => { const cs = getComputedStyle(document.querySelector(sel)); return `${cs.fontSize}/${cs.fontWeight}`; };
  const msgsRow = {
    role: row && row.getAttribute('role'),
    label: row && row.getAttribute('aria-label'),
    text: row && row.querySelector('.ar-msgs-label').textContent,
    roles: [...row.querySelectorAll('.ar-msgs-opt')].map((x) => x.getAttribute('role')),
    before: optState(),
    sepTop: rowCs && rowCs.borderTopStyle,
    fitsMenu: (() => { const m = document.querySelector('.ar-model-menu'); const o = row.querySelector('.ar-msgs-opts').getBoundingClientRect(); return o.right <= m.getBoundingClientRect().right - 1 && row.scrollWidth <= row.clientWidth + 1; })(),
    optH: Math.round(row.querySelector('.ar-msgs-opt').getBoundingClientRect().height),
    labelFs: fontOf('.ar-model-menu .ar-msgs-label'),
    optFs: [fontOf('.ar-model-menu .ar-msgs-opt[aria-checked="false"]'), fontOf('.ar-model-menu .ar-msgs-opt[aria-checked="true"]')],
  };
  row.querySelector('.ar-msgs-opt[data-msgs="40"]').click();
  await window.__wait(80);
  msgsRow.prefs = window.__aiPrefs.slice();
  msgsRow.menuClosed = document.querySelector('.ar-model-menu').hidden;
  msgsRow.refocused = document.activeElement === document.querySelector('.ar-model-trig');
  msgsRow.after = optState();
  // 主进程推来的条数也跟到菜单里（菜单收着也一样），看完放回 20 条
  window.__push({ aiPrefs: { msgs: 10, model: 'gemini:gemini-3.8-flash' } });
  await window.__wait(80);
  msgsRow.pushed = optState();
  // 菜单开着时主进程推来 40 条：选中跟过去，菜单不收起
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  window.__push({ aiPrefs: { msgs: 40, model: 'gemini:gemini-3.8-flash' } });
  await window.__wait(80);
  msgsRow.pushedOpen = { opts: optState(), menuOpen: !document.querySelector('.ar-model-menu').hidden };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(40);
  window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash' } });
  await window.__wait(80);
  // 菜单里第二行「回复长度」简洁 / 标准：默认标准；点「简洁」发 aiPrefs、菜单收起、焦点回模型按钮；主进程推来的跟上
  const lenState = () => [...document.querySelectorAll('.ar-model-menu .ar-msgs-opt[data-len]')].map((x) => `${x.textContent}:${x.getAttribute('aria-checked')}`);
  window.__aiPrefs = [];
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  {
    const rows = [...document.querySelectorAll('.ar-model-menu .ar-msgs-row')];
    const lr = rows[1];
    const m = document.querySelector('.ar-model-menu');
    msgsRow.len = {
      rows: rows.length,
      role: lr && lr.getAttribute('role'),
      label: lr && lr.getAttribute('aria-label'),
      text: lr && lr.querySelector('.ar-msgs-label').textContent,
      roles: lr ? [...lr.querySelectorAll('.ar-msgs-opt')].map((x) => x.getAttribute('role')) : [],
      before: lenState(),
      sepTop: lr ? getComputedStyle(lr).borderTopStyle : '',
      fitsMenu: !!lr && lr.querySelector('.ar-msgs-opts').getBoundingClientRect().right <= m.getBoundingClientRect().right - 1 && lr.scrollWidth <= lr.clientWidth + 1,
      inside: !!lr && lr.getBoundingClientRect().bottom <= m.getBoundingClientRect().bottom,
    };
    lr.querySelector('.ar-msgs-opt[data-len="short"]').click();
    await window.__wait(80);
    msgsRow.len.prefs = window.__aiPrefs.slice();
    msgsRow.len.menuClosed = document.querySelector('.ar-model-menu').hidden;
    msgsRow.len.refocused = document.activeElement === document.querySelector('.ar-model-trig');
    msgsRow.len.after = lenState();
    window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash', len: 'normal' } });
    await window.__wait(80);
    msgsRow.len.pushed = lenState();
    window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash' } });
    await window.__wait(80);
    msgsRow.len.missing = lenState();
    // 重启后主进程推来保存的「简洁」，菜单要跟上
    window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash', len: 'short' } });
    await window.__wait(80);
    msgsRow.len.pushedShort = lenState();
    window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash', len: 'normal' } });
    await window.__wait(80);
  }

  // 两组单选分开读：模型一组、读最近消息一组
  const listEl = document.querySelector('.ar-model-menu .ar-model-list');
  msgsRow.modelGroup = { role: listEl && listEl.getAttribute('role'), label: listEl && listEl.getAttribute('aria-label'), items: listEl ? listEl.querySelectorAll('.ar-model-item').length : 0, menuLabel: document.querySelector('.ar-model-menu').getAttribute('aria-label') };

  // 键盘（真按键，主进程 sendInputEvent）：回车打开菜单焦点到选中的模型；下键一路走到「40 条」，回车选中，菜单收起、焦点回到模型按钮
  window.__aiPrefs = [];
  const kTrig = document.querySelector('.ar-model-trig');
  kTrig.focus();
  await window.__keys(['Enter']);
  const kb = {};
  const act = () => { const a = document.activeElement; return a && a.classList.contains('ar-model-item') ? `model:${a.dataset.modelId}` : (a && a.classList.contains('ar-msgs-opt') ? (a.dataset.len ? `len:${a.dataset.len}` : `msgs:${a.dataset.msgs}`) : (a === document.querySelector('.ar-model-trig') ? 'trig' : (a && a.className) || '')); };
  kb.openEnter = { open: !document.querySelector('.ar-model-menu').hidden, focus: act() };
  const order = [...document.querySelectorAll('.ar-model-menu .ar-model-item, .ar-model-menu .ar-msgs-opt')];
  const downs = order.length - 1 - order.indexOf(document.activeElement);
  await window.__keys(Array(downs).fill('Down'));
  kb.afterDowns = act();
  await window.__keys(['Down']);
  kb.wrapDown = act();
  await window.__keys(['End']);
  kb.end = act();
  await window.__keys(['Home']);
  kb.home = act();
  await window.__keys(['Up']);
  kb.wrapUp = act();
  await window.__keys(['Enter']);
  kb.prefs = window.__aiPrefs.slice();
  kb.closed = document.querySelector('.ar-model-menu').hidden;
  kb.focusAfter = act();
  kb.opts = optState();
  // 上键在模型按钮上直接打开菜单；Esc 照旧收起并把焦点还给模型按钮
  await window.__keys(['Up']);
  kb.upOpen = { open: !document.querySelector('.ar-model-menu').hidden, focus: act() };
  await window.__keys(['Escape']);
  kb.esc = { closed: document.querySelector('.ar-model-menu').hidden, focus: act() };
  // 鼠标点开（click 不带键盘）：焦点不挪进菜单
  document.querySelector('.ar-model-trig').focus();
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  kb.mouseOpen = { open: !document.querySelector('.ar-model-menu').hidden, focus: act() };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(40);
  // 空格按下后焦点走了（没有 click）：下次鼠标点开，焦点还在模型按钮上
  document.querySelector('.ar-model-trig').focus();
  document.querySelector('.ar-model-trig').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  document.querySelector('.ar-ask').focus();
  document.querySelector('.ar-model-trig').focus();
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  kb.staleSpace = { open: !document.querySelector('.ar-model-menu').hidden, focus: act() };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(40);
  msgsRow.kb = kb;
  window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash' } });
  await window.__wait(80);

  // 7 个模型：模型那一段自己滚，「读最近消息」一行整个在菜单看得到的框里
  const prevModels7 = window.__over.aiModels || window.__base({}).aiModels;
  window.__push({ aiModels: [
    { id: 'auto', label: '自动', hint: '推荐' },
    { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
    { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
    { id: 'claude:claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: '均衡' },
    { id: 'qwen:qwen-max', label: 'Qwen Max', hint: '均衡' },
    { id: 'kimi:kimi-k2', label: 'Kimi K2', hint: '快速' },
    { id: 'glm:glm-5', label: 'GLM 5', hint: '快速' },
  ], aiThinking: { level: 'medium', levels: ['off', 'low', 'medium', 'high'], byModel: {} } });
  await window.__wait(80);
  document.querySelector('.ar-model-trig').click();
  await window.__wait(60);
  {
    const m = document.querySelector('.ar-model-menu');
    const l = m.querySelector('.ar-model-list');
    const mr = m.getBoundingClientRect();
    // 三行都整个在菜单里，从上到下：读最近消息、思考、回复长度
    const rows = ['.ar-msgs-row:not(.ar-think-row):not(.ar-len-row)', '.ar-think-row', '.ar-len-row'].map((q) => m.querySelector(q).getBoundingClientRect());
    const inside = (r) => r.top >= mr.top - 0.5 && r.bottom <= mr.bottom + 0.5 && r.height > 20;
    msgsRow.seven = {
      items: l.querySelectorAll('.ar-model-item').length,
      msgsInside: inside(rows[0]) && rows[0].bottom <= rows[1].top + 0.5,
      thinkInside: inside(rows[1]) && rows[1].bottom <= rows[2].top + 0.5,
      lenInside: inside(rows[2]),
      listScrolls: l.scrollHeight > l.clientHeight + 1 && getComputedStyle(l).overflowY === 'auto',
      menuNoScroll: m.scrollHeight <= m.clientHeight + 1,
      menuH: Math.round(mr.height),
    };
  }
  await window.__snap7();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(40);
  window.__push({ aiModels: prevModels7, aiThinking: null });
  await window.__wait(80);
  // I-2 回归：展开模型菜单后不经过 pointerdown 直接收起工作台或切走页签，Escape 不被误吞，再回到 AI 页菜单保持收起
  document.querySelector('.ar-model-trig').click();
  await window.__wait(40);
  window.__st.panelOpen = false;
  window.__cbs.state({ ...window.__st });
  await window.__wait(40);
  const escHideEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.dispatchEvent(escHideEv);
  const escSwallowedWhenHidden = escHideEv.defaultPrevented;
  window.__st.panelOpen = true;
  window.__cbs.state({ ...window.__st });
  await window.__wait(40);
  const menuClosedAfterReopen = document.querySelector('.ar-model-menu').hidden;
  document.querySelector('.ar-model-trig').click();
  await window.__wait(40);
  window.__tab('translate');
  await window.__wait(40);
  const escTabEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.dispatchEvent(escTabEv);
  const escSwallowedOnOtherTab = escTabEv.defaultPrevented;
  window.__tab('ai');
  await window.__wait(40);
  const menuClosedAfterReturnTab = document.querySelector('.ar-model-menu').hidden;
  // 单模型与老服务端：自动整块隐藏触发器与菜单
  window.__push({ aiModels: [{ id: 'auto', label: '自动', hint: '推荐' }, { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' }] });
  await window.__wait(80);
  const hiddenOnSingle = !document.querySelector('.ar-model-trig') && !document.querySelector('.ar-model-menu');
  window.__push({ aiModels: [] });
  await window.__wait(80);
  const hiddenOnLegacy = !document.querySelector('.ar-model-trig') && !document.querySelector('.ar-model-menu');
  // 恢复多模型，并模拟下线已选模型自动回落「自动」
  window.__push({
    aiModels: [
      { id: 'auto', label: '自动', hint: '推荐' },
      { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
      { id: 'claude:claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: '均衡' },
    ],
    aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash' },
  });
  await window.__wait(80);
  const fallbackToAuto = document.querySelector('.ar-model-name').textContent;
  // 恢复完整多模型并选中 Gemini 测透传，再切回自动
  window.__push({
    aiModels: [
      { id: 'auto', label: '自动', hint: '推荐' },
      { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
      { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
    ],
    aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash' },
  });
  await window.__wait(80);
  out.modelPicker = {
    menuOpenItems, menuHiddenWhenOpen, closedByOutside, closedByEsc,
    pickedModelPrefs, trigAfterPick, refocusedAfterPick,
    escSwallowedWhenHidden, menuClosedAfterReopen, escSwallowedOnOtherTab, menuClosedAfterReturnTab,
    hiddenOnSingle, hiddenOnLegacy, fallbackToAuto, msgsRow,
  };

  // 0 轮直接打字回车即可发给 AI 开聊（先测纯 say：先问后答，无白卡无放进输入框按钮；同时检查具体模型等待文案）
  window.__type('.ar-ask', '帮我报价，她想要 100 盒');
  const sendEnabledAfterType = !window.__btn('发给 AI').disabled;
  let resolveR1 = null;
  window.__trReply = () => new Promise((r) => { resolveR1 = r; });
  document.querySelector('.ar-ask').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await window.__wait(50);
  const pendConcreteText = document.querySelector('.ar-pend') ? document.querySelector('.ar-pend').textContent.trim() : '';
  resolveR1({ say: '请问这批 0.07 D 卷每盒单价和交期怎么定？' });
  await window.__wait(150);
  window.__trReply = null;
  out.round1PureSay = {
    sendEnabledAfterType,
    pendConcreteText,
    call: window.__replyCalls[0],
    roundCount: document.querySelectorAll('.ar-round-block').length,
    hasFoldGroup: !!document.querySelector('.ar-fold-group'),
    hasQuotesAfterStart: !!document.querySelector('.ar-q') || !!document.querySelector('.ar-ctx-head'),
    sayText: document.querySelector('.ar-latest .ar-ai-say').textContent,
    hasCard: !!document.querySelector('.ar-latest .ar-card'),
    hasPut: !!document.querySelector('.ar-latest .ar-put'),
    newBtnShown: !window.__btn('新对话').hidden && !!window.__btn('新对话').offsetParent && !window.__btn('新对话').disabled,
    newBtnAtTop: (() => {
      const b = window.__btn('新对话').getBoundingClientRect();
      const tabs = document.querySelector('.wb-tabs').getBoundingClientRect();
      const talk = document.querySelector('.ar-talk').getBoundingClientRect();
      const card = document.querySelector('.ar-composer').getBoundingClientRect();
      return { belowTabs: b.top >= tabs.bottom, aboveTalk: b.bottom <= talk.top + 0.5, right: Math.abs((b.right - parseFloat(getComputedStyle(window.__btn('新对话')).paddingRight)) - (card.right - 12)) <= 1, inBox: !!window.__btn('新对话').closest('.ar-composer') };
    })(),
  };

  // 3) 第 2 轮（先切回「自动」验证 auto 省略 model 且等待文案不生硬）：返回 say + reply + zh（含【交期】【运费】待填项），第 1 轮与第 2 轮全部自然顺序展开（无折叠条）
  document.querySelector('.ar-model-trig').click();
  await window.__wait(40);
  document.querySelector('.ar-model-item[data-model-id="auto"]').click();
  await window.__wait(60);
  window.__type('.ar-ask', '5 美金一盒，交期运费先留空我自己填');
  let resolveR2 = null;
  window.__trReply = () => new Promise((r) => { resolveR2 = r; });
  window.__btn('发给 AI').click();
  await window.__wait(50);
  const pendAutoText = document.querySelector('.ar-pend') ? document.querySelector('.ar-pend').textContent.trim() : '';
  resolveR2({ say: '已按 5 美金一盒起草，交期与运费按要求留空。', reply: R1, zh: Z1 });
  await window.__wait(200);
  window.__trReply = null;
  const fs = (sel) => { const e = document.querySelector(sel); if (!e) return null; const cs = getComputedStyle(e); return `${cs.fontSize}/${cs.fontWeight}`; };
  const r2Blocks = [...document.querySelectorAll('.ar-round-block')];
  out.round2Mixed = {
    pendAutoText,
    autoCallHasModel: 'model' in window.__replyCalls[1],
    roundCount: r2Blocks.length,
    hasFoldGroup: !!document.querySelector('.ar-fold-group'),
    hasRoundTag: !!document.querySelector('.ar-round-tag'),
    round1StillVisible: r2Blocks[0] ? r2Blocks[0].querySelector('.ar-ai-say').textContent : '',
    sayText: document.querySelector('.ar-latest .ar-ai-say').textContent,
    replyVal: document.querySelector('.ar-latest .ar-reply').value,
    zhText: document.querySelector('.ar-latest .ar-zh').textContent,
    marks: [...new Set([...document.querySelectorAll('.ar-latest .ar-mark')].map((x) => x.dataset.gap))],
    putText: document.querySelector('.ar-latest .ar-put').textContent,
    putDisabled: document.querySelector('.ar-latest .ar-put').disabled,
    gapNote: document.querySelector('.ar-latest .ar-gap-note').textContent,
    hasOldPick: !!document.querySelector('.ar-pick'),
    typo: {
      me: fs('.ar-latest .ar-me'),
      say: fs('.ar-latest .ar-ai-say'),
      reply: fs('.ar-latest .ar-reply'),
      zh: fs('.ar-latest .ar-zh'),
      ask: fs('.ar-ask'),
      put: fs('.ar-latest .ar-put'),
      regen: fs('.ar-latest .ar-regen'),
      copy: fs('.ar-latest .ar-copy'),
      quick: fs('.ar-quick'),
      gapNote: fs('.ar-latest .ar-gap-note'),
      msgsOpt: fs('.ar-model-menu .ar-msgs-opt[aria-checked="false"]'),
      newChat: fs('.ar-top .ar-new-chat'),
    },
    lay: window.__layout(),
  };

  // 4) 含【交期】绝不锁死「放进输入框」：点击直接放进左侧，给出温和提醒，且绝不清空持久化对话！
  window.__inserted = [];
  window.__insertResult = 'ok';
  window.__aiDrafts = [];
  document.querySelector('.ar-latest .ar-put').click();
  await window.__wait(400);
  out.insertWithGap = {
    inserted: window.__inserted.slice(),
    noteText: document.querySelector('.ar-note').textContent,
    noteWarn: document.querySelector('.ar-note').classList.contains('warn'),
    noteBad: document.querySelector('.ar-note').classList.contains('bad'),
    stillHasCard: !!document.querySelector('.ar-latest .ar-card'),
    deletedSaved: (window.__aiDrafts || []).some((x) => x.d === null),
  };

  // 5) 发第 3 轮（无待填项）-> 3 轮全部自然展开滚动（无折叠条），自动滚到底部，可直接点更早轮次白卡「放进输入框」
  window.__type('.ar-ask', '短一点，交期写 5 天运费 25 美金');
  window.__trReply = async () => ({
    say: '已精简并补齐交期与运费。',
    reply: 'Hi Emma, 5 USD/tray for 100 trays MOQ, 5 days lead time, 25 USD freight.',
    zh: 'Emma 你好，100 盒起订每盒 5 美金，交期 5 天，运费 25 美金。',
  });
  window.__btn('发给 AI').click();
  await window.__wait(200);
  window.__trReply = null;
  const talkEl3 = document.querySelector('.ar-talk');
  const allRounds3 = [...document.querySelectorAll('.ar-round-block')];
  const allCards3 = [...document.querySelectorAll('.ar-card')];
  window.__inserted = [];
  allCards3[0].querySelector('.ar-put').click();
  await window.__wait(150);
  out.multiRoundFlow = {
    roundCount: allRounds3.length,
    hasFoldGroup: !!document.querySelector('.ar-fold-group'),
    hasRoundTag: !!document.querySelector('.ar-round-tag'),
    hasQuotesAfterStart: !!document.querySelector('.ar-q') || !!document.querySelector('.ar-ctx-head'),
    cardCount: allCards3.length,
    firstCardHasZh: !!allCards3[0].querySelector('.ar-zh'),
    scrolledToBottom: talkEl3.scrollTop + talkEl3.clientHeight >= talkEl3.scrollHeight - 2,
    insertedFromEarlier: window.__inserted.slice(),
    lay: window.__layout(),
  };

  // 滚动区变矮（打开常用资料、窗口变小）：原来在最底下的还在最底下；往上翻着看旧稿时不动
  {
    const t = document.querySelector('.ar-talk');
    const ar1 = document.querySelector('.ar');
    const atEnd = () => t.scrollTop + t.clientHeight >= t.scrollHeight - 2;
    t.scrollTop = t.scrollHeight;
    await window.__wait(60);
    const h0 = t.clientHeight;
    // 变矮的同一帧里先来一次 scroll（解锁后重画就是这样），也要停在最底下
    t.scrollTop -= 1;
    ar1.style.flex = `0 0 ${ar1.clientHeight - 90}px`;
    await window.__wait(60);
    out.talkStick = { shorter: t.clientHeight < h0, end: atEnd() };
    t.scrollTop = 0;
    await window.__wait(60);
    ar1.style.flex = '';
    await window.__wait(60);
    out.talkStick.up = t.scrollTop;
    // 解锁：先画一次，客户条插进来把对话区压矮，马上又重画一次，也停在最底下
    t.scrollTop = t.scrollHeight;
    await window.__wait(60);
    const hostEl = document.querySelector('.ar-host');
    hostEl.style.paddingBottom = '32px';
    window.arRender(true);
    await window.__wait(60);
    const t2 = document.querySelector('.ar-talk');
    out.talkStick.again = t2 !== t && t2.clientHeight < h0 && t2.scrollTop + t2.clientHeight >= t2.scrollHeight - 2;
    hostEl.style.paddingBottom = '';
    await window.__wait(60);
  }

  // 6) 复制按钮与 user-select 纪律检查
  window.__copies = [];
  window.__copyOk = true;
  document.querySelector('.ar-latest .ar-copy').click();
  await window.__wait(100);
  const copyBtnText = document.querySelector('.ar-latest .ar-copy').textContent;
  const userSelect = {
    root: getComputedStyle(document.querySelector('.ar')).userSelect,
    say: getComputedStyle(document.querySelector('.ar-latest .ar-ai-say')).userSelect,
    reply: getComputedStyle(document.querySelector('.ar-latest .ar-reply')).userSelect,
    zh: getComputedStyle(document.querySelector('.ar-latest .ar-zh')).userSelect,
    me: getComputedStyle(document.querySelector('.ar-latest .ar-me')).userSelect,
  };
  out.copyAndSelectCss = { copied: window.__copies.slice(), copyBtnText, userSelect };

  // 7) 活跃选区重绘保护：在 .ar-host 内拖选文字时，2 秒轮询推来新状态暂缓重绘、选区不丢失；选区清掉后补画
  document.activeElement.blur(); // 用鼠标选字时焦点会离开写要求的框（放进输入框以后焦点还留在框里）
  const sayNode = document.querySelector('.ar-latest .ar-ai-say');
  const rng = document.createRange();
  rng.setStart(sayNode.firstChild, 0);
  rng.setEnd(sayNode.firstChild, 4);
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(rng);
  const pickedText = sel.toString();
  const host = document.querySelector('.ar-host');
  const sigBefore = host.dataset.sig;
  window.__push({ autoTarget: '德语' });
  await window.__wait(150);
  const duringSel = {
    sameNode: document.querySelector('.ar-latest .ar-ai-say') === sayNode,
    selText: document.getSelection().toString(),
    sigUnchanged: host.dataset.sig === sigBefore,
  };
  sel.removeAllRanges();
  await window.__wait(150);
  out.selGuard = { pickedText, duringSel, sigUpdatedAfter: host.dataset.sig.includes('德语') };
  window.__push({ autoTarget: '英语' });
  await window.__wait(100);

  // 8) 客户新消息感知：推来新 incomingSig -> 出现单行纯轻提示 .ar-new-bar（无 .ar-new-btn、无孤字折行、不溢出）-> 点底部「帮我回」对准最新内容发送并清除提示条，新轮次自然追加到底部
  window.__push({ aiCtx: { last: ['Can we do 60 pcs in 18" and 40 pcs in 20"?'], incomingSig: 'sig-new-1' } });
  await window.__wait(150);
  const barEl = document.querySelector('.ar-new-bar');
  const barTextEl = barEl ? barEl.querySelector('.ar-new-text') : null;
  let barLineRects = 0;
  if (barTextEl && barTextEl.firstChild) {
    const r = document.createRange();
    r.selectNodeContents(barTextEl.firstChild);
    barLineRects = r.getClientRects().length;
  }
  const barVisible = !!barEl;
  const barHasBtn = !!(barEl && barEl.querySelector('button, .ar-new-btn'));
  const barText = barTextEl ? barTextEl.textContent : '';
  const barHeight = barEl ? Math.round(barEl.getBoundingClientRect().height) : 0;
  const barOverflow = barTextEl ? barTextEl.scrollWidth > barTextEl.clientWidth + 1 : true;
  const barUserSelect = barEl ? getComputedStyle(barEl).userSelect : '';
  const barLay = window.__layout();
  const callsBeforeNewQuick = window.__replyCalls.length;
  window.__trReply = async () => ({
    say: '客户已确认尺寸配比，可直接确认。',
    reply: 'Yes, 60 pcs in 18" and 40 pcs in 20" works for us.',
    zh: '可以的，18 寸 60 顶加 20 寸 40 顶没问题。',
  });
  document.querySelector('.ar-quick').click();
  await window.__wait(200);
  window.__trReply = null;
  const newQuickCall = window.__replyCalls[callsBeforeNewQuick];
  out.newIncoming = {
    barVisible,
    barHasBtn,
    hasNewBtnGlobal: !!document.querySelector('.ar-new-btn'),
    hasDraftCtaGlobal: !!document.querySelector('.ar-draft-cta'),
    barText,
    barLineRects,
    barHeight,
    barOverflow,
    barUserSelect,
    barLay,
    newQuickCall,
    barGoneAfter: !document.querySelector('.ar-new-bar'),
    roundCountAfter: document.querySelectorAll('.ar-round-block').length,
    hasFoldGroupAfter: !!document.querySelector('.ar-fold-group'),
    latestSayAfter: document.querySelector('.ar-latest .ar-ai-say').textContent,
  };

  // 9) 最上面的「新对话」清空回到 0 轮空态（重新展示最新原话预览、无重复大按钮）并给撤销条，点撤销完整恢复全部 4 轮且隐藏顶部原话
  window.__btn('新对话').focus();
  window.__btn('新对话').click();
  await window.__wait(150);
  const afterClear = {
    newBtnHidden: window.__btn('新对话').hidden,
    topGone: document.querySelector('.ar-top').getBoundingClientRect().height === 0,
    focusOnAsk: document.activeElement === document.querySelector('.ar-ask'),
    isEmpty: !!document.querySelector('.ar-empty'),
    emptyQuotes: [...document.querySelectorAll('.ar-empty .ar-q')].map((x) => x.textContent),
    undoText: document.querySelector('.undo-text') ? document.querySelector('.undo-text').textContent : '',
    // 撤销条放在对话区里，不盖住下面的「帮我回」和输入框
    undoClear: (() => {
      const u = document.querySelector('.undo').getBoundingClientRect();
      return u.top >= document.querySelector('.ar-talk').getBoundingClientRect().top && u.bottom <= document.querySelector('.ar-composer').getBoundingClientRect().top;
    })(),
  };
  document.querySelector('.undo-btn').click();
  await window.__wait(150);
  out.clearUndo = {
    afterClear,
    restoredRounds: document.querySelectorAll('.ar-round-block').length,
    hasFoldAfterUndo: !!document.querySelector('.ar-fold-group'),
    hasQuotesAfterUndo: !!document.querySelector('.ar-q'),
  };

  // 10) 没有模型菜单（只有一个模型、老服务端）：条数下拉「读最近 N 条」和回复长度下拉在输入框左下，350 宽放得下；
  //     切换「40 条」发送 aiPrefs；重画后新的下拉框还是 40 条、焦点还在它上面
  const prevModels = window.__over.aiModels;
  window.__push({ aiModels: [] });
  await window.__wait(100);
  window.__aiPrefs = [];
  const msgSel = document.querySelector('.ar-box-left .ar-msgs-sel');
  out.noPicker = {
    hasTrig: !!document.querySelector('.ar-model-trig'),
    hasRow: !!document.querySelector('.ar-msgs-row'),
    inBox: !!msgSel.closest('.ar-box .ar-box-left'),
    text: msgSel.selectedOptions[0].textContent,
    options: [...msgSel.options].map((o) => `${o.value}:${o.textContent}`),
    aria: msgSel.getAttribute('aria-label'),
    hasTitle: msgSel.hasAttribute('title'),
    font: fs('.ar-box-left .ar-msgs-sel'),
    newChatShown: !!document.querySelector('.ar-new-chat') && !document.querySelector('.ar-new-chat').hidden,
    selW: Math.round(msgSel.getBoundingClientRect().width),
    len: (() => {
      const l = document.querySelector('.ar-box-left .ar-len-sel');
      return l ? { value: l.value, options: [...l.options].map((o) => `${o.value}:${o.textContent}`), aria: l.getAttribute('aria-label'), font: fs('.ar-box-left .ar-len-sel'), afterMsgs: l.previousElementSibling === msgSel } : null;
    })(),
    lay: { ...window.__layout(), leftOverflow: (() => { const l = document.querySelector('.ar-box-left'); return l.scrollWidth > l.clientWidth + 1; })() },
  };
  msgSel.focus();
  msgSel.value = '40';
  msgSel.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__wait(100);
  out.prefsChange = window.__aiPrefs.slice();
  const selAfter = document.querySelector('.ar-box-left .ar-msgs-sel');
  out.prefsSelAfter = { value: selAfter.value, focused: document.activeElement === selAfter };
  // 下拉框有焦点时界面不整块重画：主进程推来的条数照样跟上（arSyncBoxTools）；看完把推来的设置放回原样，后面的步骤照旧
  const prevPrefs = window.__over.aiPrefs;
  selAfter.blur();
  window.__push({ aiPrefs: { msgs: 10, model: 'auto' } });
  await window.__wait(100);
  out.prefsSyncNoFocus = document.querySelector('.ar-box-left .ar-msgs-sel').value;
  // 回复长度下拉：换成简洁发 aiPrefs，重画后还是简洁、焦点还在；主进程推来标准时跟上
  window.__aiPrefs = [];
  const lenSel = document.querySelector('.ar-box-left .ar-len-sel');
  lenSel.focus();
  lenSel.value = 'short';
  lenSel.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__wait(100);
  const lenAfter = document.querySelector('.ar-box-left .ar-len-sel');
  out.lenChange = { prefs: window.__aiPrefs.slice(), value: lenAfter.value, focused: document.activeElement === lenAfter };
  lenAfter.blur();
  window.__push({ aiPrefs: { msgs: 10, model: 'auto', len: 'normal' } });
  await window.__wait(100);
  out.lenSyncNoFocus = document.querySelector('.ar-box-left .ar-len-sel').value;
  window.__push({ aiPrefs: { msgs: 10, model: 'auto', len: 'short' } });
  await window.__wait(100);
  out.lenSyncShort = document.querySelector('.ar-box-left .ar-len-sel').value;
  window.__push({ aiPrefs: prevPrefs });
  await window.__wait(100);

  // 11) 额度用完与恢复（没有模型菜单时下拉框变灰；有模型菜单时模型按钮变灰，菜单打不开）
  window.__push({ aiOver: true });
  await window.__wait(100);
  out.over = {
    overText: document.querySelector('.ar-over') ? document.querySelector('.ar-over').textContent : '',
    selDisabled: document.querySelector('.ar-box-left .ar-msgs-sel').disabled,
    lenDisabled: document.querySelector('.ar-box-left .ar-len-sel').disabled,
    putStillEnabled: !document.querySelector('.ar-latest .ar-put').disabled,
    regenDisabled: document.querySelector('.ar-latest .ar-regen').disabled,
    quickDisabled: document.querySelector('.ar-quick').disabled,
    chipsDisabled: [...document.querySelectorAll('.ar-chip')].every((c) => c.disabled),
  };
  window.__push({ aiModels: prevModels });
  await window.__wait(100);
  out.over.trigDisabled = document.querySelector('.ar-model-trig').disabled;
  out.over.menuHidden = document.querySelector('.ar-model-menu').hidden;
  window.__push({ aiModels: [] });
  await window.__wait(100);
  window.__push({ aiOver: false });
  await window.__wait(100);
  out.overRecover = { hasAsk: !!document.querySelector('.ar-ask'), selDisabled: document.querySelector('.ar-box-left .ar-msgs-sel').disabled };
  window.__push({ aiModels: prevModels });
  await window.__wait(100);

  // 11b) 来财说 AI 回复用不了（aiNote）：页里写来财的原话（只当文字，不当 HTML），和额度用完一样不能再写；没了就恢复
  window.__push({ aiNote: 'AI 回复的型号已下线，请管理员到 设置 › AI 服务 重新选' });
  await window.__wait(100);
  const noteEl = document.querySelector('.ar-over');
  out.note = {
    text: noteEl ? noteEl.textContent : '',
    hasAsk: !!document.querySelector('.ar-ask'),
    quickDisabled: document.querySelector('.ar-quick').disabled,
    chipsDisabled: document.querySelectorAll('.ar-chip').length > 0 && [...document.querySelectorAll('.ar-chip')].every((c) => c.disabled),
    trigDisabled: document.querySelector('.ar-model-trig').disabled,
    putStillEnabled: !document.querySelector('.ar-latest .ar-put').disabled,
  };
  window.__push({ aiNote: '<img src=x onerror="window.__noteXss=1">请找管理员' });
  await window.__wait(100);
  out.note.htmlText = document.querySelector('.ar-over') ? document.querySelector('.ar-over').textContent : '';
  out.note.noImg = !document.querySelector('.ar-over img') && !window.__noteXss;
  window.__push({ aiOver: true });
  await window.__wait(100);
  out.note.overWins = document.querySelector('.ar-over') ? document.querySelector('.ar-over').textContent : '';
  window.__push({ aiOver: false, aiNote: '' });
  await window.__wait(100);
  out.note.recover = { hasAsk: !!document.querySelector('.ar-ask'), hasOver: !!document.querySelector('.ar-over') };

  // 11c) 思考等级：模型菜单里「读最近消息」下面一行「思考」，只列选着的模型能用的档；没选过显示公司的等级；
  //      记住的那档这个模型用不了就显示往上最近的；来财没给等级、模型不能思考就没有这一行；没有模型菜单时是左下的下拉框
  {
    const TH = { level: 'medium', levels: ['low', 'medium', 'high'], byModel: { 'gemini:gemini-3.8-flash': ['off', 'low', 'medium', 'high'], 'deepseek:deepseek-chat': [] } };
    const prevPrefsT = window.__over.aiPrefs;
    const prevModelsT = window.__over.aiModels;
    const th = {};
    const tOpts = () => [...document.querySelectorAll('.ar-model-menu .ar-think-opt')].map((x) => `${x.textContent}:${x.getAttribute('aria-checked')}`);
    const openMenu = async () => { if (document.querySelector('.ar-model-menu').hidden) { document.querySelector('.ar-model-trig').click(); await window.__wait(60); } };
    const closeMenu = async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await window.__wait(40); };
    // 来财没给等级（老服务端）：菜单里没有「思考」
    window.__push({ aiThinking: null, aiPrefs: { msgs: 20, model: 'auto', thinking: '' } });
    await window.__wait(80);
    await openMenu();
    th.legacy = !document.querySelector('.ar-think-row');
    await closeMenu();
    window.__aiPrefs = [];
    window.__push({ aiThinking: TH });
    await window.__wait(80);
    await openMenu();
    const tRow = document.querySelector('.ar-model-menu .ar-think-row');
    const menu = document.querySelector('.ar-model-menu');
    const mRow = menu.querySelector('.ar-msgs-row');
    const cs = (el) => { const c = getComputedStyle(el); return `${c.fontSize}/${c.fontWeight}`; };
    th.row = {
      role: tRow && tRow.getAttribute('role'),
      label: tRow && tRow.getAttribute('aria-label'),
      text: tRow && tRow.querySelector('.ar-think-label').textContent,
      roles: tRow ? [...tRow.querySelectorAll('.ar-think-opt')].map((x) => x.getAttribute('role')) : [],
      names: tRow ? [...tRow.querySelectorAll('.ar-think-opt')].map((x) => x.getAttribute('aria-label')) : [],
      below: tRow.getBoundingClientRect().top >= mRow.getBoundingClientRect().bottom - 0.5,
      inside: (() => { const a = tRow.getBoundingClientRect(); const b = menu.getBoundingClientRect(); return a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5 && a.right <= b.right + 0.5; })(),
      fits: tRow.scrollWidth <= tRow.clientWidth + 1 && tRow.querySelector('.ar-think-opts').getBoundingClientRect().right <= menu.getBoundingClientRect().right - 1,
      menuNoScroll: menu.scrollHeight <= menu.clientHeight + 1,
      optH: Math.round(tRow.querySelector('.ar-think-opt').getBoundingClientRect().height),
      fonts: [cs(tRow.querySelector('.ar-think-label')), cs(tRow.querySelector('.ar-think-opt[aria-checked="false"]')), cs(tRow.querySelector('.ar-think-opt[aria-checked="true"]'))],
      opts: tOpts(),
      msgsOpts: [...menu.querySelectorAll('.ar-msgs-opt[data-msgs]')].map((x) => x.getAttribute('aria-checked')),
      lenBelow: menu.querySelector('.ar-len-row').getBoundingClientRect().top >= tRow.getBoundingClientRect().bottom - 0.5 && getComputedStyle(menu.querySelector('.ar-len-row')).borderTopStyle === 'none',
    };
    tRow.querySelector('.ar-think-opt[data-think="high"]').click();
    await window.__wait(80);
    th.pick = { prefs: window.__aiPrefs.slice(), closed: document.querySelector('.ar-model-menu').hidden, refocused: document.activeElement === document.querySelector('.ar-model-trig') };
    await openMenu();
    th.pick.after = tOpts();
    await closeMenu();
    // 主进程推来记住的「关」：当前模型关不了，显示往上最近的「低」，没有「关」这一档
    window.__push({ aiPrefs: { msgs: 20, model: 'auto', thinking: 'off' } });
    await window.__wait(80);
    await openMenu();
    th.offFit = tOpts();
    await closeMenu();
    // 换成能关思考的模型：四档都有，选中「关」
    window.__push({ aiPrefs: { msgs: 20, model: 'gemini:gemini-3.8-flash', thinking: 'off' } });
    await window.__wait(80);
    await openMenu();
    th.gemini = tOpts();
    // 键盘：End 到最后的「标准」，往上过「简洁」到「高」，再从「关」回到「40 条」
    await closeMenu();
    window.__aiPrefs = [];
    document.querySelector('.ar-model-trig').focus();
    await window.__keys(['Enter']);
    await window.__keys(['End']);
    const actT = () => { const a = document.activeElement; return a && a.dataset && a.dataset.think ? `think:${a.dataset.think}` : (a && a.dataset && a.dataset.len ? `len:${a.dataset.len}` : (a && a.dataset && a.dataset.msgs ? `msgs:${a.dataset.msgs}` : (a && a.className) || '')); };
    th.kb = { end: actT() };
    await window.__keys(['Up', 'Up']);
    th.kb.up2 = actT();
    await window.__keys(['Up', 'Up', 'Up']);
    th.kb.up3 = actT();
    await window.__keys(['Up']);
    th.kb.up4 = actT();
    await window.__keys(['Down', 'Down']);
    th.kb.down2 = actT();
    await window.__keys(['Enter']);
    th.kb.prefs = window.__aiPrefs.slice();
    th.kb.closed = document.querySelector('.ar-model-menu').hidden;
    // 不能思考的模型：没有这一行
    window.__push({ aiPrefs: { msgs: 20, model: 'deepseek:deepseek-chat', thinking: 'low' } });
    await window.__wait(80);
    await openMenu();
    th.noThinkModel = !document.querySelector('.ar-think-row') && !!document.querySelector('.ar-msgs-row');
    await closeMenu();
    // 来财给了等级但当前模型能用的是空：没有这一行
    window.__push({ aiThinking: { level: 'medium', levels: [], byModel: {} }, aiPrefs: { msgs: 20, model: 'auto', thinking: '' } });
    await window.__wait(80);
    await openMenu();
    th.emptyLevels = !document.querySelector('.ar-think-row');
    await closeMenu();
    // 只有一个模型：左下没有条数下拉框，换成「设置」按钮（都和默认一样时），点开的菜单里只有「读最近消息」「思考」「回复长度」三行；改过的才写在按钮上，三项全改过 350 宽也放得下
    window.__push({ aiModels: [], aiThinking: TH, aiPrefs: { msgs: 20, model: 'auto', thinking: '' } });
    await window.__wait(100);
    window.__aiPrefs = [];
    const sTrig = document.querySelector('.ar-box-left .ar-model-trig');
    th.single = sTrig ? {
      text: [...sTrig.querySelectorAll('.ar-set-val')].map((x) => x.textContent),
      msgsSel: !!document.querySelector('.ar-msgs-sel'),
      font: cs(sTrig.querySelector('.ar-set-val')),
      h: Math.round(sTrig.getBoundingClientRect().height),
      newChatShown: !!document.querySelector('.ar-new-chat') && !document.querySelector('.ar-new-chat').hidden,
      lay: { ...window.__layout(), leftOverflow: (() => { const l = document.querySelector('.ar-box-left'); return l.scrollWidth > l.clientWidth + 1; })() },
    } : null;
    if (sTrig) {
      sTrig.focus();
      await window.__keys(['Enter']);
      const m = document.querySelector('.ar-model-menu');
      th.single.menu = {
        open: !m.hidden,
        label: m.getAttribute('aria-label'),
        list: !!m.querySelector('.ar-model-list'),
        rows: [...m.children].map((x) => x.className),
        focus: document.activeElement && document.activeElement.dataset.msgs,
        think: tOpts(),
        inside: (() => { const a = m.getBoundingClientRect(); const c = document.querySelector('.ar-composer').getBoundingClientRect(); return a.left >= c.left - 0.5 && a.right <= c.right + 0.5 && a.bottom <= c.top + 0.5; })(),
      };
      await window.__keys(['Down', 'Down', 'Enter']);
      th.single.prefs = window.__aiPrefs.slice();
      th.single.after = { closed: document.querySelector('.ar-model-menu').hidden, focus: document.activeElement === document.querySelector('.ar-model-trig'), text: [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent) };
      window.__push({ aiPrefs: { msgs: 40, model: 'auto', thinking: 'off' } });
      await window.__wait(100);
      th.single.pushed = [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent);
      // 三项都改过：都写上，放得下
      window.__push({ aiPrefs: { msgs: 40, model: 'auto', thinking: 'high', len: 'short' } });
      await window.__wait(100);
      th.single.all = [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent);
      th.single.allLay = { ...window.__layout(), leftOverflow: (() => { const l = document.querySelector('.ar-box-left'); return l.scrollWidth > l.clientWidth + 1; })() };
      // 正在打字时不重画：按钮上的字照样跟上，输入框还是原来那个
      window.__push({ aiPrefs: { msgs: 20, model: 'auto', thinking: '', len: 'normal' } });
      await window.__wait(100);
      const askEl = document.querySelector('.ar-ask');
      askEl.focus();
      window.__push({ aiPrefs: { msgs: 40, model: 'auto', thinking: '', len: 'normal' } });
      await window.__wait(100);
      th.single.typing = { text: [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent), same: document.querySelector('.ar-ask') === askEl && document.activeElement === askEl };
      askEl.blur();
      // 自己选的和公司的一样：不算改过；公司的等级换了，自己选的那档就写出来
      window.__push({ aiPrefs: { msgs: 20, model: 'auto', thinking: 'medium', len: 'normal' } });
      await window.__wait(100);
      th.single.same = [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent);
      window.__push({ aiThinking: { ...TH, level: 'high' } });
      await window.__wait(100);
      th.single.coChanged = [...document.querySelectorAll('.ar-set-val')].map((x) => x.textContent);
      window.__push({ aiThinking: TH });
      await window.__wait(100);
      window.__push({ aiOver: true });
      await window.__wait(100);
      th.single.overDisabled = document.querySelector('.ar-model-trig').disabled;
      window.__push({ aiOver: false });
      await window.__wait(100);
    }
    window.__push({ aiThinking: null });
    await window.__wait(100);
    th.singleLegacy = !document.querySelector('.ar-model-trig') && !!document.querySelector('.ar-box-left .ar-msgs-sel');
    window.__push({ aiThinking: null, aiPrefs: prevPrefsT, aiModels: prevModelsT });
    await window.__wait(100);
    out.think = th;
  }

  // 12) 客户写中文时不重复渲染中文意思
  window.__push({
    title: 'Lukas Becker',
    chatKey: 'cccccccccccccccc',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '回他' }, { who: 'ai', kind: 'draft', reply: '您好，每盒 5 美金，起订 100 盒。', zh: '您好，每盒 5 美金，起订 100 盒。', edited: false }], ask: '' },
  });
  await window.__wait(150);
  out.zhHidden = !document.querySelector('.ar-latest .ar-zh');

  // 13) R1 回归：请求失败（arFail）红字报错 + 详情展开 + 手写内容回填 .ar-ask
  window.__push({ title: 'Emma Wilson', chatKey: '1111111111111111', aiDraft: null, aiCtx: { last: ['Price?'], incomingSig: 'sig-fail' } });
  await window.__wait(100);
  window.__type('.ar-ask', '帮我降价到 4.8');
  window.__trReply = async () => ({ error: '连不上来财', kind: 'network', detail: 'ECONNRESET' });
  window.__btn('发给 AI').click();
  await window.__wait(150);
  window.__trReply = null;
  out.failRecover = {
    noteText: document.querySelector('.ar-note span').textContent,
    noteBad: document.querySelector('.ar-note').classList.contains('bad'),
    detailCode: document.querySelector('.ar-note .err-raw code').textContent,
    askRestored: document.querySelector('.ar-ask').value,
  };

  // 14) R1 回归：请求中点停止按钮（.ar-send.stop）取消并恢复输入状态
  window.__clear('.ar-ask');
  window.__type('.ar-ask', '取消测试输入');
  let resolveStop;
  window.__trReply = () => new Promise((res) => { resolveStop = res; });
  const cancelsBeforeStop = window.__replyCancels || 0;
  window.__btn('发给 AI').click();
  await window.__wait(100);
  const hasStopBtn = !!document.querySelector('.ar-send.stop');
  document.querySelector('.ar-send.stop').click();
  resolveStop({ error: '已取消', kind: 'cancel' });
  await window.__wait(150);
  window.__trReply = null;
  out.stopCancel = {
    hasStopBtn,
    cancelsAdded: (window.__replyCancels || 0) - cancelsBeforeStop,
    stopGone: !document.querySelector('.ar-send.stop'),
    hasNote: !!document.querySelector('.ar-note'),
    askRestored: document.querySelector('.ar-ask').value,
  };

  // 15) R1 回归：请求进行中切换对话的跨聊隔离（触发取消、晚到结果丢弃不污染新对话、手写草稿保留、切回原对话恢复）
  window.__clear('.ar-ask');
  window.__type('.ar-ask', '原对话未发草稿');
  let resolveCross;
  window.__trReply = () => new Promise((res) => { resolveCross = res; });
  window.__aiDrafts = [];
  const cancelsBeforeCross = window.__replyCancels || 0;
  window.__btn('发给 AI').click();
  await window.__wait(100);
  window.__push({ title: 'Hannah Klein', chatKey: '2222222222222222', aiDraft: null, aiCtx: { last: ['Hello from Berlin'], incomingSig: 'sig-chat-b' } });
  await window.__wait(100);
  const savedOnLeave = (window.__aiDrafts || []).find((x) => x.chat === '1111111111111111' && x.d && x.d.ask === '原对话未发草稿');
  resolveCross({ say: '晚到的旧结果', reply: 'Stale reply for chat A', zh: '旧对话回复' });
  await window.__wait(150);
  window.__trReply = null;
  const chatBAfterStale = {
    isEmpty: !!document.querySelector('.ar-empty'),
    hasStaleText: document.body.textContent.includes('Stale reply for chat A'),
  };
  window.__push({ title: 'Emma Wilson', chatKey: '1111111111111111', aiDraft: savedOnLeave ? savedOnLeave.d : null, aiCtx: { last: ['Price?'], incomingSig: 'sig-fail' } });
  await window.__wait(100);
  out.crossChat = {
    cancelsAdded: (window.__replyCancels || 0) - cancelsBeforeCross,
    savedAsk: savedOnLeave ? savedOnLeave.d.ask : '',
    chatBAfterStale,
    restoredAskOnBack: document.querySelector('.ar-ask').value,
  };

  // 16) R1 回归：停留在 AI 页时 aiReply 变 false 自动切回翻译页
  window.__panelTabs = [];
  window.__push({ aiReply: false });
  await window.__wait(100);
  const switchedTab = window.__asked();
  window.__push({ aiReply: true });
  await window.__wait(100);
  window.__tab('ai');
  await window.__wait(100);
  out.capLost = { switchedTab };

  // 17) R1 回归：空对话（chatKey: ''）同人识别归属 / 换人丢弃，以及光标落入【交期】编辑后同步更新 .ar-zh
  window.__push({ title: 'Sophie Martin', chatKey: '', aiDraft: null, aiCtx: { last: ['Bonjour'], incomingSig: 'sig-empty-1' } });
  await window.__wait(100);
  window.__type('.ar-ask', '先记一句要点');
  window.__push({ title: 'Sophie Martin', chatKey: '3333333333333333', aiDraft: null, aiCtx: { last: ['Bonjour'], incomingSig: 'sig-empty-1' } });
  await window.__wait(100);
  const samePersonKept = document.querySelector('.ar-ask').value;
  window.__push({ title: 'Sophie Martin', chatKey: '', aiDraft: null, aiCtx: { last: ['Bonjour'], incomingSig: 'sig-empty-1' } });
  await window.__wait(100);
  window.__type('.ar-ask', '换人该丢掉');
  window.__push({ title: 'Clara Weber', chatKey: '', aiDraft: null, aiCtx: { last: ['Hallo'], incomingSig: 'sig-empty-2' } });
  await window.__wait(100);
  const diffPersonAsk = document.querySelector('.ar-ask').value;

  window.__push({
    title: 'Emma Wilson',
    chatKey: '4444444444444444',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: R1, zh: Z1, edited: false }], ask: '', seenIncoming: 'sig-gap-1' },
    aiCtx: { last: ['Price?'], incomingSig: 'sig-gap-1' },
  });
  await window.__wait(120);
  const replyBox = document.querySelector('.ar-latest .ar-reply');
  const gapPos = replyBox.value.indexOf('【交期】');
  replyBox.focus();
  replyBox.setSelectionRange(gapPos + 1, gapPos + 1);
  replyBox.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  const gapSelected = replyBox.value.slice(replyBox.selectionStart, replyBox.selectionEnd);
  replyBox.value = replyBox.value.slice(0, gapPos) + '5 days' + replyBox.value.slice(gapPos + '【交期】'.length);
  replyBox.dispatchEvent(new Event('input', { bubbles: true }));
  replyBox.dispatchEvent(new Event('blur', { bubbles: true }));
  await window.__wait(400);
  out.emptyAndGapSync = {
    samePersonKept,
    diffPersonAsk,
    gapSelected,
    zhSynced: document.querySelector('.ar-latest .ar-zh').textContent,
    zhShownAfterGap: !!document.querySelector('.ar-latest .ar-zh').offsetParent,
    savedDraft: (() => { const t = window.__last() && window.__last().d.turns.find((x) => x.kind === 'draft'); return t ? { aiText: t.aiText, edited: t.edited } : null; })(),
  };

  // 17b) 请求进行中认出了对话（同一个标题，chatKey 从空变成有）：回来的结果照样处理，不会一直停在「正在写」；真的换了对话照样丢弃
  {
    const NEW = { title: 'Nora Jensen', aiDraft: null, aiCtx: { last: ['Hej'], incomingSig: 'sig-nora' } };
    const see = () => ({ busy: ar.busy, stop: !!document.querySelector('.ar-send.stop'), ask: document.querySelector('.ar-ask').value, readOnly: document.querySelector('.ar-ask').readOnly, note: (document.querySelector('.ar-note span') || {}).textContent || '', late: document.querySelector('#panel').textContent.includes('Late answer') || [...document.querySelectorAll('#panel textarea')].some((t) => t.value.includes('Late answer')) });
    // 先在还没认出的对话里发一条、押着不回；steps 是这期间来的推送，然后才回 answer
    const run = async (steps, answer) => {
      window.__push({ title: 'Clara Weber', chatKey: '', aiDraft: null, aiCtx: { last: ['Hallo'], incomingSig: 'sig-clara' } });
      await window.__wait(80);
      window.__push({ ...NEW, chatKey: '' });
      await window.__wait(80);
      window.__aiDrafts = [];
      let done;
      window.__trReply = () => new Promise((res) => { done = res; });
      window.__type('.ar-ask', '问她要多少');
      window.__btn('发给 AI').click();
      await window.__wait(80);
      for (const st of steps) { window.__push(st); await window.__wait(80); }
      done(answer);
      await window.__wait(120);
      window.__trReply = null;
      return see();
    };
    const KNOWN = { ...NEW, chatKey: '9999999999999991' };
    const OTHER = { title: 'Lukas Becker', chatKey: '9999999999999992', aiDraft: null, aiCtx: { last: ['Hallo'], incomingSig: 'sig-lukas' } };
    const MOVED = { error: '对话变了，请重新点', kind: 'input' };
    const LATE = { reply: 'Late answer', zh: '晚到的' };
    out.recognised = {
      failed: await run([KNOWN], MOVED),
      answered: await run([KNOWN], LATE),
      left: await run([OTHER], LATE),
      knownThenLeft: await run([KNOWN, OTHER], LATE),
      knownThenLeftSaved: (window.__aiDrafts || []).filter((x) => x.chat === '9999999999999991' && x.d).map((x) => x.d.ask).pop(),
    };
  }

  // 18) R1 回归 I-1 + N-2：AI 生成期间客户发来新消息不吞提示条；点新消息条起草失败后提示条自动恢复
  window.__push({
    title: 'Emma Wilson',
    chatKey: '5555555555555555',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '起草' }, { who: 'ai', kind: 'draft', reply: 'Hi Emma, 5 USD.', zh: '你好 Emma，5 美金。', edited: false }], ask: '', seenIncoming: 'sig-i1-old' },
    aiCtx: { last: ['Price?'], incomingSig: 'sig-i1-old' },
  });
  await window.__wait(120);
  let resolveI1;
  window.__trReply = () => new Promise((res) => { resolveI1 = res; });
  window.__type('.ar-ask', '语气更自然一点');
  window.__btn('发给 AI').click();
  await window.__wait(100);
  // 生成期间客户发来新消息
  window.__push({ aiCtx: { last: ['Wait, make it 200 trays instead!'], incomingSig: 'sig-i1-during' } });
  await window.__wait(80);
  resolveI1({ say: '已按原条件润色。', reply: 'Hi Emma, it is 5 USD per tray.', zh: '你好 Emma，每盒 5 美金。' });
  await window.__wait(150);
  window.__trReply = null;
  const i1BarAfterReturn = !!document.querySelector('.ar-new-bar');
  // N-2：绿条出现后点底部「帮我回」起草但请求失败 -> 提示条必须恢复且仍无 .ar-new-btn
  window.__trReply = async () => ({ error: '来财那边超时了', kind: 'timeout' });
  document.querySelector('.ar-quick').click();
  await window.__wait(150);
  window.__trReply = null;
  const n2BarRestoredAfterFail = !!document.querySelector('.ar-new-bar') && !document.querySelector('.ar-new-btn');
  out.i1AndN2 = { i1BarAfterReturn, n2BarRestoredAfterFail };

  // 19) R1 回归 I-2：焦点停留在 .ar-ask 时，客户新消息到来非强制重绘仍即时渲染 .ar-new-bar（不破坏光标与草稿），且 aiOver 翻转即时切换额度提示
  window.__push({
    title: 'Emma Wilson',
    chatKey: '6666666666666666',
    aiOver: false,
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '起草' }, { who: 'ai', kind: 'draft', reply: 'Hi Emma, 5 USD.', zh: '你好 Emma，5 美金。', edited: false }], ask: '', seenIncoming: 'sig-i2-1' },
    aiCtx: { last: ['Price?'], incomingSig: 'sig-i2-1' },
  });
  await window.__wait(120);
  const askEl = document.querySelector('.ar-ask');
  window.__type('.ar-ask', '正在打字别打断');
  askEl.focus();
  askEl.setSelectionRange(3, 3);
  window.__push({ aiCtx: { last: ['Can we customize the box?'], incomingSig: 'sig-i2-2' } });
  await window.__wait(150);
  const i2DuringTyping = {
    barVisible: !!document.querySelector('.ar-new-bar'),
    sameInput: document.activeElement === askEl,
    valKept: askEl.value,
    caretAt: askEl.selectionStart,
  };
  // 焦点仍在 .ar-ask 时 aiOver 翻转 -> 立即切换额度用完提示，不被 typing 守卫吞掉
  window.__push({ aiOver: true });
  await window.__wait(150);
  const i2OverFlipped = {
    hasOver: !!document.querySelector('.ar-over'),
    hasAsk: !!document.querySelector('.ar-ask'),
  };
  window.__push({ aiOver: false });
  await window.__wait(100);
  out.i2 = { i2DuringTyping, i2OverFlipped };

  // 20) R1 回归 N-3（arInsert 跨对话隔离）与 PR #445 兼容（AR_SEL_STALE_MS 超时兜底）
  let resolveInsert;
  window.__insertResult = new Promise((res) => { resolveInsert = res; });
  document.querySelector('.ar-latest .ar-put').click();
  await window.__wait(50);
  window.__push({
    title: 'Lukas Becker',
    chatKey: '7777777777777777',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '起草' }, { who: 'ai', kind: 'draft', reply: 'Hallo Lukas', zh: '你好 Lukas', edited: false }], ask: '', seenIncoming: 'sig-n3' },
    aiCtx: { last: ['Hallo'], incomingSig: 'sig-n3' },
  });
  await window.__wait(80);
  resolveInsert('ok');
  await window.__wait(100);
  window.__insertResult = 'ok';
  const n3NoCrossNote = !document.querySelector('.ar-note') && !document.querySelector('.ar-put.done');

  // 选区超时兜底：选区持续超过 AR_SEL_STALE_MS 后放行补画，避免永久卡死
  const meNode = document.querySelector('.ar-latest .ar-me');
  const rng2 = document.createRange();
  rng2.setStart(meNode.firstChild, 0);
  rng2.setEnd(meNode.firstChild, 2);
  const sel2 = document.getSelection();
  sel2.removeAllRanges();
  sel2.addRange(rng2);
  const host2 = document.querySelector('.ar-host');
  window.__push({ autoTarget: '法语' });
  await window.__wait(80);
  const deferredInWindow = ar.selStale === true && !host2.dataset.sig.includes('法语');
  ar.selGuardAt = Date.now() - AR_SEL_STALE_MS - 10;
  window.__push({ autoTarget: '西班牙语' });
  await window.__wait(100);
  const flushedAfterStaleMs = ar.selStale === false && host2.dataset.sig.includes('西班牙语');
  sel2.removeAllRanges();
  out.n3AndSelTimeout = { n3NoCrossNote, staleMs: AR_SEL_STALE_MS, deferredInWindow, flushedAfterStaleMs };

  // 21) 常驻「帮我回」+ 350px 窄栏长模型名 / 单模型隐藏防挤 + 透传当前条数与模型
  window.__push({
    title: 'Claire Moreau',
    chatKey: '8888888888888888',
    aiOver: false,
    aiDraft: null,
    aiCtx: { last: ['Could you share your catalog and price list for Paris delivery?'], incomingSig: 'sig-quick-1' },
    aiModels: [
      { id: 'auto', label: '自动', hint: '推荐' },
      { id: 'gemini:gemini-3-flash', label: 'Gemini 3 Flash 极速旗舰', hint: '快速' },
      { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
    ],
    aiPrefs: { msgs: 40, model: 'gemini:gemini-3-flash' },
  });
  await window.__wait(120);
  const layLongModel = { ...window.__layout(), nameW: Math.round(document.querySelector('.ar-model-name').getBoundingClientRect().width), hintShown: !!document.querySelector('.ar-model-hint').offsetParent };
  const quickBtn = document.querySelector('.ar-quick');
  const quickText = quickBtn ? quickBtn.textContent.trim() : '';
  const callsBeforeQuick = window.__replyCalls.length;
  let resolveQuick;
  window.__trReply = () => new Promise((res) => { resolveQuick = res; });
  quickBtn.click();
  await window.__wait(80);
  const quickBusyState = {
    quickDisabled: document.querySelector('.ar-quick').disabled,
    stopEnabled: !document.querySelector('.ar-send.stop').disabled,
    meLabel: document.querySelector('.ar-latest .ar-me').textContent.trim(),
  };
  resolveQuick({
    reply: 'Hi Claire, I am attaching our latest lash catalog and Paris shipping price list.',
    zh: '你好 Claire，附上我们的最新睫毛目录和巴黎运费价目表。',
  });
  await window.__wait(150);
  window.__trReply = null;
  const quickCall = window.__replyCalls[callsBeforeQuick];
  // 有了对话 + 长模型名：模型名还看得清，不和右边的按钮叠在一起
  const nameEl = document.querySelector('.ar-model-name');
  const hintEl = document.querySelector('.ar-model-hint');
  const layLongModelTurn = {
    ...window.__layout(),
    newChatShown: !!document.querySelector('.ar-new-chat') && !document.querySelector('.ar-new-chat').hidden,
    nameW: nameEl ? Math.round(nameEl.getBoundingClientRect().width) : 0,
    nameFontPx: nameEl ? parseFloat(getComputedStyle(nameEl).fontSize) : 0,
    hintShown: !!hintEl && hintEl.offsetParent !== null,
    leftOverflow: (() => { const l = document.querySelector('.ar-box-left'); return l.scrollWidth > l.clientWidth + 1; })(),
  };
  // 切到单模型/老服务端隐藏模型选择器时，「帮我回」仍在右侧且零裁切零换行
  window.__push({ aiModels: [] });
  await window.__wait(80);
  const layNoModel = window.__layout();
  window.__push({
    aiModels: [
      { id: 'auto', label: '自动', hint: '推荐' },
      { id: 'gemini:gemini-3-flash', label: 'Gemini 3 Flash', hint: '快速' },
      { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
    ],
    aiPrefs: { msgs: 40, model: 'gemini:gemini-3-flash' },
  });
  await window.__wait(80);
  out.quickDraft = {
    quickText,
    layLongModel,
    quickBusyState,
    quickCall,
    layNoModel,
    layLongModelTurn,
    hasCardPutAndRegen: !!document.querySelector('.ar-latest .ar-put') && !!document.querySelector('.ar-latest .ar-regen'),
  };

  // 21b) 输入框上面一排快捷起草：350 宽一排放下，点「跟进」发对应的话、气泡写「跟进」，生成中整排变灰
  {
    const chips = [...document.querySelectorAll('.ar-composer .ar-chip')];
    const box = document.querySelector('.ar-composer .ar-box').getBoundingClientRect();
    const group = document.querySelector('.ar-chips');
    const tops = new Set(chips.map((c) => Math.round(c.getBoundingClientRect().top)));
    const lastRight = chips.length ? chips[chips.length - 1].getBoundingClientRect().right : 0;
    const before = window.__replyCalls.length;
    let resolveChip;
    window.__trReply = () => new Promise((res) => { resolveChip = res; });
    chips[0].click();
    await window.__wait(80);
    const busy = {
      allDisabled: [...document.querySelectorAll('.ar-chip')].every((c) => c.disabled),
      meLabel: document.querySelector('.ar-latest .ar-me').textContent.trim(),
    };
    resolveChip({ reply: 'Hi Claire, just checking in on the catalog. Which curls would you like to try first?', zh: '你好 Claire，想问下目录看了吗？想先试哪种翘度？' });
    await window.__wait(150);
    window.__trReply = null;
    const call = window.__replyCalls[before];
    out.chips = {
      labels: chips.map((c) => c.textContent),
      role: group && group.getAttribute('role'),
      label: group && group.getAttribute('aria-label'),
      oneRow: tops.size === 1,
      aboveBox: chips.every((c) => c.getBoundingClientRect().bottom <= box.top),
      insideBox: lastRight <= box.right + 0.5,
      enabledBefore: chips.every((c) => !c.disabled),
      busy,
      ask: call ? call.ask : '',
      model: call ? call.model : '',
      topic: call ? call.topic : '',
      afterEnabled: [...document.querySelectorAll('.ar-chip')].every((c) => !c.disabled),
    };
  }

  // 22) AI 回复空框按 Tab 触发「帮我回」；非空 / Shift+Tab / 修饰键 / IME 组合态 / 模型菜单展开态 / 生成中均不劫持
  const fireTab = (opts = {}) => {
    const box = document.querySelector('.ar-ask');
    box.focus();
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...opts });
    if (opts.keyCode) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
    box.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  window.__clear('.ar-ask');
  const callsBeforeTab = window.__replyCalls.length;
  let resolveTab;
  window.__trReply = () => new Promise((res) => { resolveTab = res; });
  const emptyTabPrevented = fireTab();
  await window.__wait(60);
  // 生成中按 Tab 不劫持、不重复触发
  const busyTabPrevented = fireTab();
  resolveTab({
    reply: 'Hello Claire, here is our updated price sheet and delivery lead time to Paris.',
    zh: '你好 Claire，这是我们发往巴黎的最新价目表和交期。',
  });
  await window.__wait(150);
  window.__trReply = null;
  const tabCall = window.__replyCalls[callsBeforeTab];
  const callsAfterValidTab = window.__replyCalls.length;
  // 非空按 Tab 不劫持
  window.__type('.ar-ask', '已有草稿');
  const nonEmptyTabPrevented = fireTab();
  window.__clear('.ar-ask');
  // Shift+Tab / Ctrl+Tab / Meta+Tab / Alt+Tab 均不劫持
  const shiftTabPrevented = fireTab({ shiftKey: true });
  const ctrlTabPrevented = fireTab({ ctrlKey: true });
  const metaTabPrevented = fireTab({ metaKey: true });
  const altTabPrevented = fireTab({ altKey: true });
  // IME 组合态（isComposing / keyCode 229）不劫持
  const imeComposingPrevented = fireTab({ isComposing: true });
  const ime229Prevented = fireTab({ keyCode: 229 });
  // 模型菜单展开态不劫持
  document.querySelector('.ar-model-trig').click();
  await window.__wait(50);
  const menuOpenTabPrevented = fireTab();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await window.__wait(50);
  out.tabShortcut = {
    emptyTabPrevented,
    busyTabPrevented,
    tabCall,
    nonEmptyTabPrevented,
    shiftTabPrevented,
    ctrlTabPrevented,
    metaTabPrevented,
    altTabPrevented,
    imeComposingPrevented,
    ime229Prevented,
    menuOpenTabPrevented,
    extraCalls: window.__replyCalls.length - callsAfterValidTab,
  };

  // 23) 卡片常驻「换一版」：自然流中多张建议卡同时可见、按新角度重生成、生成中全卡片禁用防重入、连续换版、切聊迟到结果不串入
  const multiCardCountBeforeRegen = document.querySelectorAll('.ar-card').length;
  const layMultiCardWithRegen = window.__layout();
  const prevReplyText = document.querySelector('.ar-latest .ar-reply').value;
  const callsBeforeRegen = window.__replyCalls.length;
  let resolveRegen1;
  window.__trReply = () => new Promise((res) => { resolveRegen1 = res; });
  document.querySelector('.ar-latest .ar-regen').click();
  await window.__wait(80);
  const allRegenDisabledBusy = [...document.querySelectorAll('.ar-regen')].every((b) => b.disabled);
  const regenCountDuringBusy = window.__replyCalls.length - callsBeforeRegen;
  // 生成中尝试点击禁用中的按钮不发并发请求
  document.querySelectorAll('.ar-regen').forEach((b) => b.click());
  await window.__wait(50);
  const regenCountAfterDoubleClick = window.__replyCalls.length - callsBeforeRegen;
  resolveRegen1({
    reply: 'Hi Claire, happy to help — I can send our EU price list right away. Do you prefer express air or sea shipping?',
    zh: '你好 Claire，很高兴为您服务，我现在就把欧洲价目表发给您。您更倾向空运还是海运？',
  });
  await window.__wait(150);
  window.__trReply = null;
  const regen1Call = window.__replyCalls[callsBeforeRegen];
  const regen1MeLabel = document.querySelector('.ar-latest .ar-me').textContent.trim();
  const regen1HasActs = !!document.querySelector('.ar-latest .ar-put') && !!document.querySelector('.ar-latest .ar-regen');
  // 连续第 2 次换一版，并在返回前切换联系人验证迟到响应不串入
  const callsBeforeRegen2 = window.__replyCalls.length;
  let resolveRegen2;
  window.__trReply = () => new Promise((res) => { resolveRegen2 = res; });
  document.querySelector('.ar-latest .ar-regen').click();
  await window.__wait(80);
  const regen2Call = window.__replyCalls[callsBeforeRegen2];
  window.__push({
    title: 'Martin Schulz',
    chatKey: '9999999999999999',
    aiDraft: null,
    aiCtx: { last: ['Guten Tag, haben Sie 0.05 C curl?'], incomingSig: 'sig-martin' },
  });
  await window.__wait(80);
  resolveRegen2({
    reply: 'STALE_REGEN_SHOULD_DROP',
    zh: '迟到换版结果不应串聊',
  });
  await window.__wait(150);
  window.__trReply = null;
  out.regen = {
    multiCardCountBeforeRegen,
    layMultiCardWithRegen,
    prevReplyText,
    allRegenDisabledBusy,
    regenCountDuringBusy,
    regenCountAfterDoubleClick,
    regen1Call,
    regen1MeLabel,
    regen1HasActs,
    regen2Call,
    noCrossLeak: !!document.querySelector('.ar-empty') && !document.body.textContent.includes('STALE_REGEN_SHOULD_DROP'),
  };

  // 24) 建议回复卡：按钮行顺序和 350 宽排版；改过的稿子把 AI 原文放进 aiText 发给 AI
  const A0 = 'Hallo Frau Schmidt, eine Box kostet 4 USD, der Versand 40 USD.';
  const A1 = 'Hallo Frau Schmidt, eine Box kostet 5 USD, der Versand 50 USD.';
  window.__push({
    title: 'Emma Schmidt',
    chatKey: '8888888888888888',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: A0, zh: '施密特女士你好，每盒 4 美金，运费 40 美金。', edited: false }], ask: '', seenIncoming: 'sig-card-1' },
    aiCtx: { last: ['Was kostet eine Box?'], incomingSig: 'sig-card-1' },
  });
  await window.__wait(150);
  // 按钮行：放进输入框、换一版、简洁点、复制（含待填项在最后），350 宽里一行放得下
  const actsMeasure = () => {
    const acts = document.querySelector('.ar-latest .ar-acts');
    const kids = [...acts.children].filter((el) => el.offsetParent);
    const btns = kids.filter((el) => el.tagName === 'BUTTON');
    const cs = getComputedStyle(acts);
    const ar0 = acts.getBoundingClientRect();
    const right = ar0.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    const left = ar0.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    const note = acts.querySelector('.ar-gap-note');
    return {
      order: kids.map((el) => el.textContent.trim()),
      buttonsOneRow: new Set(btns.map((el) => { const r = el.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2); })).size === 1,
      noScroll: acts.scrollWidth <= acts.clientWidth,
      inRow: kids.every((el) => { const r = el.getBoundingClientRect(); return r.left >= left - 0.5 && r.right <= right + 0.5; }),
      noteRight: note && note.offsetParent ? Math.abs(note.getBoundingClientRect().right - right) <= 0.5 : null,
      clipped: kids.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
      lay: window.__layout(),
    };
  };
  // 平时和点了复制（「已复制」更宽）两种样子都量
  const actsRow = async () => {
    const rest = actsMeasure();
    window.__copyOk = true;
    document.querySelector('.ar-latest .ar-copy').click();
    await window.__wait(60);
    const copied = { ...actsMeasure(), copyText: document.querySelector('.ar-latest .ar-copy').textContent.trim() };
    await window.__wait(1300);
    return { rest, copied };
  };
  const cardRow1 = await actsRow();

  // 改稿：4 改 5、40 改 50（一个个字打进去）
  const rb = document.querySelector('.ar-latest .ar-reply');
  rb.focus();
  // 只改中间不同的那段：先一个个删，再一个个打
  const editTo = (box, val) => {
    const cur = box.value;
    let i = 0;
    while (i < cur.length && i < val.length && cur[i] === val[i]) i += 1;
    let j = 0;
    while (j < cur.length - i && j < val.length - i && cur[cur.length - 1 - j] === val[val.length - 1 - j]) j += 1;
    const tail = cur.slice(cur.length - j);
    let mid = cur.slice(i, cur.length - j);
    const put = () => { box.value = cur.slice(0, i) + mid + tail; box.dispatchEvent(new Event('input', { bubbles: true })); };
    while (mid) { mid = mid.slice(0, -1); put(); }
    for (const ch of val.slice(i, val.length - j)) { mid += ch; put(); }
  };
  const zhEl = () => document.querySelector('.ar-card[data-turn-idx="1"] .ar-zh');
  const zhShownBefore = !!zhEl().offsetParent;
  editTo(rb, A1);
  const zhHiddenLive = zhEl().hidden && !zhEl().offsetParent;
  const editedVal = rb.value;
  rb.blur();
  const saved = async () => { await window.__wait(400); const l = window.__last(); return l && l.d ? l.d.turns.filter((t) => t.kind === 'draft') : null; };
  const savedAfterEdit = (await saved())[0];
  const draftOf = (call) => call && call.turns.filter((t) => t.kind === 'draft');
  const callsAt = () => window.__replyCalls.length;

  // 只回话：aiText 留着
  let n0 = callsAt();
  window.__type('.ar-ask', '运费能不能再少点');
  window.__trReply = async () => ({ say: '可以，先问问她要多少盒。' });
  window.__btn('发给 AI').click();
  await window.__wait(150);
  window.__trReply = null;
  const sayCall = draftOf(window.__replyCalls[n0]);
  const zhHiddenRerender = zhEl().hidden;
  const savedAfterSay = await saved();

  // 失败：aiText 留着，下次照样发
  n0 = callsAt();
  window.__clear('.ar-ask');
  window.__type('.ar-ask', '再试一次');
  window.__trReply = async () => ({ error: '连不上来财', kind: 'network' });
  window.__btn('发给 AI').click();
  await window.__wait(150);
  window.__trReply = null;
  const failCall = draftOf(window.__replyCalls[n0]);

  // 取消：aiText 留着
  n0 = callsAt();
  window.__clear('.ar-ask');
  window.__type('.ar-ask', '再试一次');
  let resolveCardStop;
  window.__trReply = () => new Promise((res) => { resolveCardStop = res; });
  window.__btn('发给 AI').click();
  await window.__wait(80);
  document.querySelector('.ar-send.stop').click();
  resolveCardStop({ error: '已取消', kind: 'cancel' });
  await window.__wait(150);
  window.__trReply = null;
  const cancelCall = draftOf(window.__replyCalls[n0]);
  window.__clear('.ar-ask');

  // 简洁点：改过的卡点了也带当前稿子和 aiText；生成中禁用；用户气泡显示「简洁点」
  n0 = callsAt();
  let resolveShorter;
  window.__trReply = () => new Promise((res) => { resolveShorter = res; });
  const shorterBtn = document.querySelector('.ar-card[data-turn-idx="1"] .ar-shorter');
  const shorterEnabledBefore = !shorterBtn.disabled;
  shorterBtn.click();
  await window.__wait(80);
  const shorterBusyDisabled = [...document.querySelectorAll('.ar-shorter')].every((b) => b.disabled);
  document.querySelectorAll('.ar-shorter').forEach((b) => b.click());
  await window.__wait(50);
  const shorterCallCount = callsAt() - n0;
  resolveShorter({ say: '已经压短了，你看看。' });
  await window.__wait(150);
  window.__trReply = null;
  const shorterCall = window.__replyCalls[n0];
  const shorterMe = [...document.querySelectorAll('.ar-me')].map((el) => el.textContent.trim()).pop();
  const shorterCalls = { ask: shorterCall.ask, drafts: draftOf(shorterCall).map((t) => [t.reply, t.aiText]), count: shorterCallCount };
  const shorterEnabledAfter = !document.querySelector('.ar-card[data-turn-idx="1"] .ar-shorter').disabled;
  window.__clear('.ar-ask');

  // 改过的卡点「换一版」：也带 aiText；AI 写出新稿后，旧稿的 aiText 去掉
  n0 = callsAt();
  window.__trReply = async () => ({ reply: 'Hallo Frau Schmidt, 5 USD pro Box, Versand 50 USD.', zh: '施密特女士你好，每盒 5 美金，运费 50 美金。', say: '加好了，用的是你改过的 5 美金和 50 美金。' });
  document.querySelector('.ar-card[data-turn-idx="1"] .ar-regen').click();
  await window.__wait(150);
  window.__trReply = null;
  const regenCall = draftOf(window.__replyCalls[n0]);
  const savedNew = await saved();
  const savedAfterNew = savedNew.map((t) => 'aiText' in t);
  const zhAfterNew = { shown: !!(zhEl() && zhEl().offsetParent), saved: savedNew[0].zh };
  n0 = callsAt();
  window.__type('.ar-ask', '好');
  window.__trReply = async () => ({ say: '好的。' });
  window.__btn('发给 AI').click();
  await window.__wait(150);
  window.__trReply = null;
  const afterNewCall = draftOf(window.__replyCalls[n0]);

  // 改了又改回原样：没有 aiText
  window.__push({
    chatKey: '9999999999999999',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: A0, zh: '施密特女士你好，每盒 4 美金，运费 40 美金。', edited: false }], ask: '', seenIncoming: 'sig-card-2' },
    aiCtx: { last: ['Was kostet eine Box?'], incomingSig: 'sig-card-2' },
  });
  await window.__wait(150);
  const rb2 = document.querySelector('.ar-latest .ar-reply');
  rb2.focus();
  editTo(rb2, A1);
  const zhHiddenEdit2 = document.querySelector('.ar-latest .ar-zh').hidden;
  editTo(rb2, A0);
  const zhShownRevert = !document.querySelector('.ar-latest .ar-zh').hidden && !!document.querySelector('.ar-latest .ar-zh').offsetParent;
  // 只多了空白（末尾换行、两个空格）：不算改过
  editTo(rb2, `${A0.replace('Box', 'Box ')}\n`);
  const zhShownSpace = !!document.querySelector('.ar-latest .ar-zh').offsetParent;
  const spaceSaved = (await saved())[0];
  editTo(rb2, A0);
  rb2.blur();
  const revertSaved = (await saved())[0];
  n0 = callsAt();
  window.__type('.ar-ask', '好');
  window.__trReply = async () => ({ say: '好的。' });
  window.__btn('发给 AI').click();
  await window.__wait(150);
  window.__trReply = null;
  const revertCall = draftOf(window.__replyCalls[n0]);

  // 待填项：填一小段照样显示中文意思；填进换行或很长的一段算改稿
  const G0 = 'Hi Emma, it is 【单价】 per box and 【运费】 for shipping.';
  window.__push({
    chatKey: 'abababababababab',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: G0, zh: 'Emma 你好，每盒【单价】，运费【运费】。', edited: false }], ask: '', seenIncoming: 'sig-card-3' },
    aiCtx: { last: ['Price?'], incomingSig: 'sig-card-3' },
  });
  await window.__wait(150);
  const gb = document.querySelector('.ar-latest .ar-reply');
  const gzh = () => !!document.querySelector('.ar-latest .ar-zh').offsetParent;
  gb.focus();
  editTo(gb, G0.replace('【单价】', '5 USD').replace('【运费】', '50 USD'));
  const gapShort = gzh();
  editTo(gb, G0.replace('【单价】', '5 USD').replace('【运费】', '50 USD.\nWe can ship tomorrow'));
  const gapNewline = gzh();
  editTo(gb, G0.replace('【单价】', '5 USD, and if you order more than 500 boxes we give 10% off,'));
  const gapLong = gzh();
  gb.blur();
  // 六个空、1600 字对不上的稿子：每次按键都要很快
  const P0 = '【a】 【b】 【c】 【d】 【e】 【f】.';
  window.__push({
    chatKey: 'cdcdcdcdcdcdcdcd',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: P0, zh: '价格', edited: false }], ask: '', seenIncoming: 'sig-card-4' },
    aiCtx: { last: ['Price?'], incomingSig: 'sig-card-4' },
  });
  await window.__wait(150);
  const pb = document.querySelector('.ar-latest .ar-reply');
  pb.focus();
  pb.value = 'x '.repeat(800);
  let t0 = performance.now();
  pb.dispatchEvent(new Event('input', { bubbles: true }));
  const slowMs = performance.now() - t0;
  pb.value += 'y';
  t0 = performance.now();
  pb.dispatchEvent(new Event('input', { bubbles: true }));
  const slowMs2 = performance.now() - t0;
  const perfZhHidden = !document.querySelector('.ar-latest .ar-zh').offsetParent;
  pb.blur();
  // 有待填项时一行放得下：放进输入框、换一版、简洁点、复制、含待填项
  window.__push({
    title: 'Emma Schmidt',
    chatKey: '7777777777777777',
    aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: 'Hallo Frau Schmidt, eine Box kostet 【价格】, der Versand 【运费】.', zh: '每盒【价格】，运费【运费】。', edited: false }], ask: '', seenIncoming: 'sig-card-3' },
    aiCtx: { last: ['Was kostet eine Box?'], incomingSig: 'sig-card-3' },
  });
  await window.__wait(150);
  const gapRow = await actsRow();

  out.card = {
    zhAfterNew, zhShownSpace, spaceHasAiText: 'aiText' in spaceSaved, gapShort, gapNewline, gapLong, slowMs, slowMs2, perfZhHidden,
    zhShownBefore, zhHiddenLive, zhHiddenRerender, zhHiddenEdit2, zhShownRevert,
    cardRow1, editedVal, savedAfterEdit,
    shorterEnabledBefore, shorterBusyDisabled, shorterCalls, shorterMe, shorterEnabledAfter, gapRow,
    sayCall, savedAfterSay, failCall, cancelCall, regenCall, savedAfterNew, afterNewCall, revertSaved, revertCall,
  };

  // 25) 草稿用了没有：每一步之后看报了什么（[编号, 哪一种]）
  const usesOf = async (fn) => { window.__aiUses = []; await fn(); await window.__wait(80); return window.__aiUses; };
  const cardOf = (i) => document.querySelectorAll('.ar-card')[i];
  const typeIn = (box, str) => { box.focus(); for (const c of str) { box.value += c; box.dispatchEvent(new Event('input', { bubbles: true })); } box.blur(); };
  const draftWith = async (extra) => {
    window.__trReply = async () => ({ reply: 'Hi Emma, 5 USD each.', zh: '每盒 5 美金。', ...extra });
    window.__btn('帮我回').click();
    await window.__wait(120);
    window.__trReply = null;
  };
  window.__push({ title: 'Emma Use', chatKey: '9999999999999999', aiDraft: null, aiCtx: { last: ['Price?'], incomingSig: 'sig-use' } });
  await window.__wait(150);
  const use = {};
  // 没有编号的草稿（老的后台）：点什么都不报；顺便记下卡片的样子
  await draftWith({});
  const look = (c) => c.outerHTML.replace(/data-turn-idx="\d+"|data-k="[^"]*"/g, '');
  const plain = look(cardOf(0));
  use.noId = await usesOf(async () => {
    window.__insertResult = 'ok'; window.__copyOk = true;
    typeIn(cardOf(0).querySelector('.ar-reply'), ' x');
    cardOf(0).querySelector('.ar-copy').click(); await window.__wait(40);
    cardOf(0).querySelector('.ar-put').click();
  });
  // 有编号：刚写出来什么都不报，卡片和没编号的一模一样
  use.arrive = await usesOf(() => draftWith({ draftId: 'ID-1' }));
  use.sameLook = look(cardOf(1)) === plain;
  // 没放进去、没复制上：不报
  use.failed = await usesOf(async () => {
    window.__insertResult = 'chat_changed'; window.__copyOk = false;
    cardOf(1).querySelector('.ar-put').click(); await window.__wait(60);
    cardOf(1).querySelector('.ar-copy').click();
  });
  window.__insertResult = 'ok'; window.__copyOk = true;
  use.edit = await usesOf(async () => { typeIn(cardOf(1).querySelector('.ar-reply'), ' Thanks'); typeIn(cardOf(1).querySelector('.ar-reply'), ' a lot'); });
  use.copy = await usesOf(() => cardOf(1).querySelector('.ar-copy').click());
  use.insert = await usesOf(() => cardOf(1).querySelector('.ar-put').click());
  // 新的一版用新编号；往上的旧卡还是报自己的；在稿子里按 Ctrl+回车也是放进输入框
  await draftWith({ draftId: 'ID-2', reply: 'Hi Emma, 【价格】 each.' });
  use.ctrlEnter = await usesOf(() => cardOf(2).querySelector('.ar-reply').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
  use.oldCard = await usesOf(() => cardOf(1).querySelector('.ar-put').click());
  // 只填待填项：不算改过
  use.gapFill = await usesOf(async () => {
    const b = cardOf(2).querySelector('.ar-reply');
    b.focus();
    b.setSelectionRange(11, 11);
    b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    b.value = 'Hi Emma, 5 USD each.';
    b.dispatchEvent(new Event('input', { bubbles: true }));
    b.blur();
  });
  await window.__wait(400);
  use.saved = window.__last().d.turns.filter((t) => t.kind === 'draft').map((t) => t.draftId || '');
  out.use = use;

  return out;
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    show: true,
    width: 900,
    height: 600,
    useContentSize: true,
    webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false },
  });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  await w.webContents.executeJavaScript(`window.__QUOTES = ${JSON.stringify(QUOTES)}; (${helpers})(); window.__R1 = ${JSON.stringify(R1)}; window.__Z1 = ${JSON.stringify(Z1)}; 1`);
  w.focus();
  w.webContents.focus();
  let stop = false;
  const pump = (async () => {
    while (!stop) {
      const req = await w.webContents.executeJavaScript('(() => { const k = window.__keyReq; const sn = window.__snapReq; window.__keyReq = null; window.__snapReq = false; return { k, sn }; })()');
      if (req.k) {
        for (const key of req.k) {
          w.webContents.sendInputEvent({ type: 'keyDown', keyCode: key });
          if (key === 'Enter') w.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
          w.webContents.sendInputEvent({ type: 'keyUp', keyCode: key });
          await new Promise((res) => setTimeout(res, 40));
        }
        await w.webContents.executeJavaScript('window.__keyDone = true');
      }
      if (req.sn) {
        if (process.env.SNAP_DIR) {
          const rc = await w.webContents.executeJavaScript('(() => { const c = document.querySelector(".ar-composer").getBoundingClientRect(); const m = document.querySelector(".ar-model-menu").getBoundingClientRect(); return { x: Math.floor(c.left) - 4, y: Math.floor(Math.min(c.top, m.top)) - 4, width: Math.ceil(c.width) + 8, height: Math.ceil(c.bottom - Math.min(c.top, m.top)) + 8 }; })()');
          const img = await w.webContents.capturePage(rc);
          require('fs').writeFileSync(path.join(process.env.SNAP_DIR, 'final-menu7.png'), img.toPNG());
        }
        await w.webContents.executeJavaScript('window.__snapDone = true');
      }
      await new Promise((res) => setTimeout(res, 20));
    }
  })();
  const r = await w.webContents.executeJavaScript(`(${run})()`);
  stop = true;
  await pump;

  assert.deepStrictEqual(errs, [], `控制台有报错：${JSON.stringify(errs)}`);
  assert(!r.noCap.includes('AI 回复') && r.cap.includes('AI 回复'));
  assert.strictEqual(r.toolsOnTranslate, false, '翻译页上没有条数和新对话');

  // 0 轮空态 + 暖纸双层同心底盒 + 页签栏末尾槽位校验
  assert.strictEqual(r.idle.hasOldHead, false, '彻底移除独立 36px .ar-head 子顶栏');
  assert.strictEqual(r.idle.tabRowOnlyTabs, true, '页签那一行只放页签');
  assert.strictEqual(r.idle.sels, 0, '有模型菜单时输入框左下没有条数下拉（条数在模型菜单里）');
  assert.strictEqual(r.idle.hasKeep, false, '彻底移除留 N 轮下拉框');
  assert.strictEqual(r.idle.newBtnHidden, true, '没有对话时不显示「新对话」（不是置灰）');
  assert.strictEqual(r.idle.quotes.length, 3, '最多展示客户刚发来最近 3 句');
  assert.deepStrictEqual(r.idle.quoteClipPad, [0, 0, 0], '客户原话截 3 行的那一层不带上下内边距（否则第 4 行露半截）');
  assert.strictEqual(r.idle.hasDraftCta, false, '0 轮空态彻底移除重复大按钮 .ar-draft-cta');
  assert.strictEqual(r.idle.hasNewBtn, false, 'DOM 中不得存在 .ar-new-btn');
  assert.strictEqual(r.idle.hasQuickBtn, true, '底部唯一常驻「帮我回」按钮可用');
  assert(r.idle.placeholder.includes('回车'), `底部框应有清晰引导 placeholder：${r.idle.placeholder}`);
  assert.strictEqual(r.idle.sendDisabled, true);
  assert.strictEqual(r.idle.hasShell, false, '输入框只有一层，没有外面的暖纸壳');
  assert.strictEqual(r.idle.boxRadius, '14px', '输入框圆角 14px');
  assert.deepStrictEqual(r.idle.barH, [32, 32], '「帮我回」和发送钮都是 32px 高');
  assert(Math.abs(r.idle.textX.ask - r.idle.textX.ctl) <= 1, `左下控件的字和输入框的字左边对齐：${JSON.stringify(r.idle.textX)}`);
  assert.strictEqual(r.idle.barTopBorder, '0px', '底栏无内部水平分割线');
  assert(r.idle.modelTrigText.includes('自动') && r.idle.modelTrigText.includes('推荐'), `左下角显示模型触发器：${r.idle.modelTrigText}`);
  assert.deepStrictEqual([r.idle.lay.pw, r.idle.lay.fits, r.idle.lay.wrapped, r.idle.lay.clipped, r.idle.lay.barOverlap, r.idle.lay.leftCollide, r.idle.lay.nameShort, r.idle.lay.pinned, r.idle.lay.noXScroll], [350, true, [], [], false, false, false, true, true], JSON.stringify(r.idle.lay));
  assert.deepStrictEqual(
    [r.idleNoQuotes.hasEmpty, r.idleNoQuotes.quoteCount, r.idleNoQuotes.hasCtxHead, r.idleNoQuotes.hasDraftCta, r.idleNoQuotes.hasQuickBtn, r.idleNoQuotes.lay.pinned, r.idleNoQuotes.lay.noXScroll],
    [true, 0, false, false, true, true, true],
    `0 轮无原话空态展示应清爽贴底：${JSON.stringify(r.idleNoQuotes)}`,
  );

  // 多模型选择器交互、隐藏与下线回落校验
  assert.strictEqual(r.modelPicker.menuHiddenWhenOpen, false);
  assert.strictEqual(r.modelPicker.menuOpenItems.length, 4);
  {
    const M = r.modelPicker.msgsRow;
    assert.deepStrictEqual([M.role, M.label, M.text, M.roles], ['group', '读最近消息', '读最近消息', ['menuitemradio', 'menuitemradio', 'menuitemradio']], `模型菜单最下面一行「读最近消息」：${JSON.stringify(M)}`);
    assert.deepStrictEqual(M.before, ['10 条:false', '20 条:true', '40 条:false'], '菜单里当前选中 20 条');
    assert.strictEqual(M.sepTop, 'solid', '「读最近消息」上面有一条细线');
    assert.strictEqual(M.fitsMenu, true, '「读最近消息」一行在菜单里放得下');
    assert.strictEqual(M.optH, 26, '10 / 20 / 40 条按钮高 26');
    assert.deepStrictEqual([M.labelFs, M.optFs], ['12px/400', ['12px/400', '12px/600']], '小字 12px，选中的加粗');
    assert.deepStrictEqual(M.prefs, [{ msgs: 40 }], '点「40 条」发 aiPrefs');
    assert.deepStrictEqual([M.menuClosed, M.refocused], [true, true], '点了条数菜单收起、焦点回到模型按钮');
    assert.deepStrictEqual(M.after, ['10 条:false', '20 条:false', '40 条:true'], '选中挪到 40 条');
    assert.deepStrictEqual(M.pushed, ['10 条:true', '20 条:false', '40 条:false'], '主进程推来的条数跟到菜单里');
    assert.deepStrictEqual(M.pushedOpen, { opts: ['10 条:false', '20 条:false', '40 条:true'], menuOpen: true }, '菜单开着时推来 40 条：选中跟过去，菜单不收起');
    {
      const L = M.len;
      assert.deepStrictEqual([L.rows, L.role, L.label, L.text, L.roles], [2, 'group', '回复长度', '回复长度', ['menuitemradio', 'menuitemradio']], `菜单第二行「回复长度」：${JSON.stringify(L)}`);
      assert.deepStrictEqual(L.before, ['简洁:false', '标准:true'], '默认标准');
      assert.deepStrictEqual([L.sepTop, L.fitsMenu, L.inside], ['none', true, true], `「回复长度」紧跟上一行、放得下、在菜单里：${JSON.stringify(L)}`);
      assert.deepStrictEqual(L.prefs, [{ len: 'short' }], '点「简洁」发 aiPrefs');
      assert.deepStrictEqual([L.menuClosed, L.refocused], [true, true], '点了回复长度菜单收起、焦点回到模型按钮');
      assert.deepStrictEqual(L.after, ['简洁:true', '标准:false']);
      assert.deepStrictEqual(L.pushed, ['简洁:false', '标准:true'], '主进程推来的回复长度跟到菜单里');
      assert.deepStrictEqual(L.missing, ['简洁:false', '标准:true'], '老设置里没有回复长度时当标准');
      assert.deepStrictEqual(L.pushedShort, ['简洁:true', '标准:false'], '主进程推来保存的「简洁」，菜单跟上');
    }
    assert.deepStrictEqual(M.modelGroup, { role: 'group', label: '模型', items: 4, menuLabel: '选择 AI 模型' }, '模型一组、读最近消息一组分开');
    const K = M.kb;
    assert.deepStrictEqual(K.openEnter, { open: true, focus: 'model:gemini:gemini-3.8-flash' }, `回车打开菜单，焦点到选中的模型：${JSON.stringify(K)}`);
    assert.strictEqual(K.afterDowns, 'len:normal', `下键一路走过模型、条数，到最后的「标准」：${JSON.stringify(K)}`);
    assert.deepStrictEqual([K.wrapDown, K.end, K.home, K.wrapUp], ['model:auto', 'len:normal', 'model:auto', 'len:normal'], `下键到底回到第一个，End、Home、上键从头到尾：${JSON.stringify(K)}`);
    assert.deepStrictEqual([K.prefs, K.closed, K.focusAfter], [[{ len: 'normal' }], true, 'trig'], `回车选「标准」：发 aiPrefs、菜单收起、焦点回模型按钮：${JSON.stringify(K)}`);
    assert.deepStrictEqual(K.opts, ['10 条:false', '20 条:true', '40 条:false']);
    assert.deepStrictEqual(K.upOpen, { open: true, focus: 'model:gemini:gemini-3.8-flash' }, `模型按钮上按上键打开菜单：${JSON.stringify(K)}`);
    assert.deepStrictEqual(K.esc, { closed: true, focus: 'trig' }, 'Esc 收起菜单，焦点回模型按钮');
    assert.deepStrictEqual(K.mouseOpen, { open: true, focus: 'trig' }, '鼠标点开菜单时焦点不挪');
    assert.deepStrictEqual(K.staleSpace, { open: true, focus: 'trig' }, '空格按下后焦点走了，再用鼠标点开：焦点不挪进菜单');
    assert.deepStrictEqual(M.seven, { items: 7, msgsInside: true, thinkInside: true, lenInside: true, listScrolls: true, menuNoScroll: true, menuH: M.seven.menuH }, `7 个模型：模型那一段自己滚，「读最近消息」「思考」「回复长度」一直看得到：${JSON.stringify(M.seven)}`);
  }
  assert.strictEqual(r.modelPicker.menuOpenItems[0].checked, 'true');
  assert.strictEqual(r.modelPicker.closedByOutside, true, '点击外部关闭模型菜单');
  assert.strictEqual(r.modelPicker.closedByEsc, true, '按 Esc 关闭模型菜单并将焦点还回触发器');
  assert.deepStrictEqual(r.modelPicker.pickedModelPrefs, [{ model: 'gemini:gemini-3.8-flash' }]);
  assert.strictEqual(r.modelPicker.trigAfterPick, 'Gemini 3.8 Flash');
  assert.strictEqual(r.modelPicker.refocusedAfterPick, true, 'N-1：选完模型重绘后将焦点还回 .ar-model-trig');
  assert.strictEqual(r.modelPicker.escSwallowedWhenHidden, false, 'I-2：收起工作台后按 Escape 不被模型菜单误吞');
  assert.strictEqual(r.modelPicker.menuClosedAfterReopen, true, 'I-2：收起工作台再重新展开后模型菜单保持收起');
  assert.strictEqual(r.modelPicker.escSwallowedOnOtherTab, false, 'I-2：切走页签后按 Escape 不被模型菜单误吞');
  assert.strictEqual(r.modelPicker.menuClosedAfterReturnTab, true, 'I-2：切回 AI 页签后模型菜单保持收起');
  assert.strictEqual(r.modelPicker.hiddenOnSingle, true, '单具体模型自动隐藏模型触发器与菜单');
  assert.strictEqual(r.modelPicker.hiddenOnLegacy, true, '老服务端无列表自动隐藏模型触发器与菜单');
  assert.strictEqual(r.modelPicker.fallbackToAuto, '自动', '已选模型下线后自动平滑回落自动');

  // 第 1 轮纯 say（带着已选具体模型 gemini:gemini-3.8-flash），开聊后立即隐藏顶部原话区且无任何折叠条
  assert.strictEqual(r.round1PureSay.sendEnabledAfterType, true);
  assert.strictEqual(r.round1PureSay.pendConcreteText, '正在用「Gemini 3.8 Flash」起草…', 'N-2：具体模型等待文案带模型名');
  assert.strictEqual(r.round1PureSay.call.ask, '帮我报价，她想要 100 盒');
  assert.strictEqual(r.round1PureSay.call.model, 'gemini:gemini-3.8-flash', '选中具体模型时 trReply 透传 model');
  assert.strictEqual(r.round1PureSay.roundCount, 1);
  assert.strictEqual(r.round1PureSay.hasFoldGroup, false, '开聊后彻底移除折叠条');
  assert.strictEqual(r.round1PureSay.hasQuotesAfterStart, false, '开聊后隐藏顶部客户原话区');
  assert.strictEqual(r.round1PureSay.sayText, '请问这批 0.07 D 卷每盒单价和交期怎么定？');
  assert.strictEqual(r.round1PureSay.hasCard, false);
  assert.strictEqual(r.round1PureSay.hasPut, false);
  assert.strictEqual(r.round1PureSay.newBtnShown, true, '有了对话「新对话」出现且可点');
  assert.deepStrictEqual(r.round1PureSay.newBtnAtTop, { belowTabs: true, aboveTalk: true, right: true, inBox: false }, '「新对话」在页签下面、对话上面，靠右');

  // 第 2 轮混合 + 两轮全部自然展开 + 统一字号与字重校验
  assert.strictEqual(r.round2Mixed.pendAutoText, '正在起草…', 'N-2：自动模式等待文案简洁不拼「自动」');
  assert.strictEqual(r.round2Mixed.autoCallHasModel, false, '选回自动时 trReply 省略 model');
  assert.strictEqual(r.round2Mixed.roundCount, 2, '第 2 轮后全部两轮自然展开展示');
  assert.strictEqual(r.round2Mixed.hasFoldGroup, false, '多轮对话彻底无折叠组');
  assert.strictEqual(r.round2Mixed.hasRoundTag, false, '自然顺序展示无需「第 N 轮」折叠标签');
  assert.strictEqual(r.round2Mixed.round1StillVisible, '请问这批 0.07 D 卷每盒单价和交期怎么定？', '第 1 轮内容保持直接可见');
  assert.strictEqual(r.round2Mixed.sayText, '已按 5 美金一盒起草，交期与运费按要求留空。');
  assert.strictEqual(r.round2Mixed.replyVal, R1);
  assert.deepStrictEqual(r.round2Mixed.marks, ['【交期】', '【运费】']);
  assert.strictEqual(r.round2Mixed.putText, '放进输入框', '含待填项绝不改写成填交期');
  assert.strictEqual(r.round2Mixed.putDisabled, false);
  assert.strictEqual(r.round2Mixed.gapNote, '含待填项');
  assert.strictEqual(r.round2Mixed.hasOldPick, false, '彻底移除旧版 .ar-pick');
  assert.deepStrictEqual(r.round2Mixed.typo, {
    me: '14px/400',
    say: '14px/400',
    reply: '14px/400',
    zh: '14px/400',
    ask: '14px/400',
    // 字重只有两档（2026-12-13）：主按钮「放进输入框」600，其余按钮 400
    put: '12px/600',
    regen: '12px/400',
    copy: '12px/400',
    quick: '12px/400',
    gapNote: '12px/400',
    msgsOpt: '12px/400',
    newChat: '12px/400',
  }, `AI 回复对话区字号与字重必须严格统一 14px 正文 / 12px 按钮元信息：${JSON.stringify(r.round2Mixed.typo)}`);
  assert.deepStrictEqual([r.round2Mixed.lay.wrapped, r.round2Mixed.lay.clipped, r.round2Mixed.lay.pinned, r.round2Mixed.lay.noXScroll], [[], [], true, true], JSON.stringify(r.round2Mixed.lay));

  // 含待填项直接放进输入框，不锁死、温和黄字提醒、不清空对话
  assert.deepStrictEqual(r.insertWithGap.inserted, [R1]);
  assert.strictEqual(r.insertWithGap.noteText, '已放进输入框，含待填项，发送前记得补一下');
  assert.strictEqual(r.insertWithGap.noteWarn, true);
  assert.strictEqual(r.insertWithGap.noteBad, false);
  assert.strictEqual(r.insertWithGap.stillHasCard, true);
  assert.strictEqual(r.insertWithGap.deletedSaved, false, '放进输入框绝不删除已存对话');

  // 3 轮自然滚动全展开并直接点更早轮次白卡放进输入框
  assert.strictEqual(r.multiRoundFlow.roundCount, 3, '3 轮全部自然展开');
  assert.strictEqual(r.multiRoundFlow.hasFoldGroup, false, '多轮无任何折叠条');
  assert.strictEqual(r.multiRoundFlow.hasRoundTag, false, '多轮无「第 N 轮」标签');
  assert.strictEqual(r.multiRoundFlow.hasQuotesAfterStart, false, '多轮隐藏顶部客户原话');
  assert.strictEqual(r.multiRoundFlow.cardCount, 2, '第 2/3 轮两张建议白卡同时直接可见');
  assert.strictEqual(r.multiRoundFlow.firstCardHasZh, true);
  assert.strictEqual(r.multiRoundFlow.scrolledToBottom, true, '新回复生成后自动滚到底部');
  assert.deepStrictEqual(r.talkStick, { shorter: true, end: true, up: 0, again: true }, `对话区变矮后还停在最底下，往上翻着时不动：${JSON.stringify(r.talkStick)}`);
  assert.deepStrictEqual(r.multiRoundFlow.insertedFromEarlier, [R1]);
  assert.deepStrictEqual([r.multiRoundFlow.lay.wrapped, r.multiRoundFlow.lay.clipped], [[], []], JSON.stringify(r.multiRoundFlow.lay));

  // 复制与 user-select 纪律
  assert.strictEqual(r.copyAndSelectCss.copied.length, 1);
  assert.strictEqual(r.copyAndSelectCss.copyBtnText, '已复制');
  assert.deepStrictEqual(r.copyAndSelectCss.userSelect, { root: 'none', say: 'text', reply: 'text', zh: 'text', me: 'text' });

  // 活跃选区重绘保护
  assert.strictEqual(r.selGuard.pickedText, '已精简并');
  assert.deepStrictEqual(r.selGuard.duringSel, { sameNode: true, selText: '已精简并', sigUnchanged: true });
  assert.strictEqual(r.selGuard.sigUpdatedAfter, true);

  // 客户新消息感知：纯单行轻提示条 + 点击底部「帮我回」起草后清掉绿条并读取最新聊天
  assert.strictEqual(r.newIncoming.barVisible, true);
  assert.strictEqual(r.newIncoming.barHasBtn, false, '绿条内不得存在重复起草按钮');
  assert.strictEqual(r.newIncoming.hasNewBtnGlobal, false, 'DOM 中不得存在 .ar-new-btn');
  assert.strictEqual(r.newIncoming.hasDraftCtaGlobal, false, 'DOM 中不得存在 .ar-draft-cta');
  assert.strictEqual(r.newIncoming.barText, '客户发了新消息，下一轮按最新内容回复');
  assert.strictEqual(r.newIncoming.barLineRects, 1, `绿条文案在 350px 宽下必须严格单行不折字，实际行数：${r.newIncoming.barLineRects}`);
  assert(r.newIncoming.barHeight > 0 && r.newIncoming.barHeight <= 36, `单行绿条高度应紧凑（<=36px），实际 ${r.newIncoming.barHeight}px`);
  assert.strictEqual(r.newIncoming.barOverflow, false, '绿条文案在 350px 宽下不得被截断或溢出');
  assert.strictEqual(r.newIncoming.barUserSelect, 'none', '绿条非正文控件保持 user-select: none');
  assert.deepStrictEqual([r.newIncoming.barLay.pw, r.newIncoming.barLay.wrapped, r.newIncoming.barLay.clipped, r.newIncoming.barLay.noXScroll], [350, [], [], true], JSON.stringify(r.newIncoming.barLay));
  assert(r.newIncoming.newQuickCall && r.newIncoming.newQuickCall.ask.includes('起草') && r.newIncoming.newQuickCall.accountId === 'a1' && r.newIncoming.newQuickCall.chatKey === 'aaaaaaaaaaaaaaaa', `点击底部「帮我回」应读取当前最新聊天记录起草：${JSON.stringify(r.newIncoming.newQuickCall)}`);
  assert.strictEqual(r.newIncoming.barGoneAfter, true);
  assert.strictEqual(r.newIncoming.roundCountAfter, 4, '新起草轮次自然追加为第 4 轮');
  assert.strictEqual(r.newIncoming.hasFoldGroupAfter, false, '发新轮后仍无折叠条');
  assert.strictEqual(r.newIncoming.latestSayAfter, '客户已确认尺寸配比，可直接确认。');

  // 新对话与撤销
  assert.strictEqual(r.clearUndo.afterClear.isEmpty, true);
  assert.deepStrictEqual(r.clearUndo.afterClear.emptyQuotes, ['Can we do 60 pcs in 18" and 40 pcs in 20"?'], '清空回 0 轮空态后展示客户最新原话预览');
  assert.strictEqual(r.clearUndo.afterClear.undoText, '已开启新对话');
  assert.strictEqual(r.clearUndo.afterClear.undoClear, true, '撤销条在对话区里，不盖住「帮我回」和输入框');
  assert.strictEqual(r.clearUndo.afterClear.newBtnHidden, true, '清空后「新对话」藏起来');
  assert.strictEqual(r.clearUndo.afterClear.topGone, true, '没有对话时最上面那一行不占地方');
  assert.strictEqual(r.clearUndo.afterClear.focusOnAsk, true, '点了「新对话」焦点落到输入框，不掉到页面上');
  assert.strictEqual(r.clearUndo.restoredRounds, 4, '点撤销完整恢复全部 4 轮自然对话流');
  assert.strictEqual(r.clearUndo.hasFoldAfterUndo, false);
  assert.strictEqual(r.clearUndo.hasQuotesAfterUndo, false);

  // 顶栏读最近 40 条偏好
  {
    const N = r.noPicker;
    assert.deepStrictEqual([N.hasTrig, N.hasRow, N.inBox], [false, false, true], '没有模型菜单时条数下拉在输入框左下');
    assert.strictEqual(N.text, '读最近 20 条');
    assert.deepStrictEqual(N.options, ['10:读最近 10 条', '20:读最近 20 条', '40:读最近 40 条']);
    assert.deepStrictEqual(N.len, { value: 'normal', options: ['short:简洁', 'normal:标准'], aria: '回复长度', font: '12px/400', afterMsgs: true }, `没有模型菜单时回复长度下拉在条数下拉右边，默认标准：${JSON.stringify(N.len)}`);
    assert.deepStrictEqual([N.aria, N.hasTitle, N.font], ['读最近几条消息', false, '12px/400']);
    assert.strictEqual(N.newChatShown, true, '这一步有对话，「新对话」在');
    assert.deepStrictEqual([N.lay.wrapped, N.lay.clipped, N.lay.barOverlap, N.lay.leftCollide, N.lay.leftOverflow], [[], [], false, false, false], `没有模型菜单 + 新对话：350 宽放得下「读最近 20 条」和「标准」：${JSON.stringify(N)}`);
  }
  assert.deepStrictEqual(r.prefsChange, [{ msgs: 40 }]);
  assert.deepStrictEqual(r.lenChange, { prefs: [{ len: 'short' }], value: 'short', focused: true }, '换成简洁：发 aiPrefs，重画后还是简洁、焦点还在');
  assert.strictEqual(r.lenSyncNoFocus, 'normal', '主进程推来的回复长度跟到下拉框');
  assert.strictEqual(r.lenSyncShort, 'short', '主进程推来保存的「简洁」，下拉框跟上');
  assert.deepStrictEqual(r.prefsSelAfter, { value: '40', focused: true }, '换了条数重画后，新的下拉框是 40 条、焦点还在它上面');
  assert.strictEqual(r.prefsSyncNoFocus, '10', '主进程推来的条数跟到输入框左下的下拉框');

  // 额度用完与恢复
  assert.strictEqual(r.over.overText, '本月 AI 回复额度已用完，请找管理员');
  assert.deepStrictEqual(r.note, {
    text: 'AI 回复的型号已下线，请管理员到 设置 › AI 服务 重新选',
    hasAsk: false,
    quickDisabled: true,
    chipsDisabled: true,
    trigDisabled: true,
    putStillEnabled: true,
    htmlText: '<img src=x onerror="window.__noteXss=1">请找管理员',
    noImg: true,
    overWins: '本月 AI 回复额度已用完，请找管理员',
    recover: { hasAsk: true, hasOver: false },
  }, '来财说 AI 回复用不了：页里写原话（当文字），不能再写，已有的照样能放；没了就恢复');

  // 思考等级
  {
    const T = r.think;
    const J = JSON.stringify(T);
    assert.strictEqual(T.legacy, true, `来财没给等级（老服务端）：菜单里没有「思考」：${J}`);
    assert.deepStrictEqual([T.row.role, T.row.label, T.row.text, T.row.roles, T.row.names], ['group', '思考', '思考', ['menuitemradio', 'menuitemradio', 'menuitemradio'], ['思考：低', '思考：中', '思考：高']], `「思考」一行：${J}`);
    assert.deepStrictEqual(T.row.opts, ['低:false', '中:true', '高:false'], '没选过：显示公司的等级（中），当前模型关不了就没有「关」');
    assert.deepStrictEqual(T.row.msgsOpts, ['false', 'true', 'false'], '「读最近消息」那一行不受影响');
    assert.deepStrictEqual([T.row.below, T.row.lenBelow, T.row.inside, T.row.fits, T.row.menuNoScroll], [true, true, true, true, true], `「思考」在「读最近消息」下面、「回复长度」上面，菜单里放得下：${J}`);
    assert.strictEqual(T.row.optH, 26, '关 / 低 / 中 / 高按钮高 26');
    assert.deepStrictEqual(T.row.fonts, ['12px/400', '12px/400', '12px/600'], '小字 12px，选中的加粗');
    assert.deepStrictEqual(T.pick, { prefs: [{ thinking: 'high' }], closed: true, refocused: true, after: ['低:false', '中:false', '高:true'] }, `点「高」：发 aiPrefs、菜单收起、焦点回模型按钮、选中挪过去：${J}`);
    assert.deepStrictEqual(T.offFit, ['低:true', '中:false', '高:false'], '记住的「关」当前模型用不了：显示往上最近的「低」');
    assert.deepStrictEqual(T.gemini, ['关:true', '低:false', '中:false', '高:false'], '换成能关思考的模型：按它自己的档，选中「关」');
    assert.deepStrictEqual(T.kb, { end: 'len:normal', up2: 'think:high', up3: 'think:off', up4: 'msgs:40', down2: 'think:low', prefs: [{ thinking: 'low' }], closed: true }, `键盘在「思考」一行上下走、回车选中：${J}`);
    assert.strictEqual(T.noThinkModel, true, '不能思考的模型：没有「思考」一行');
    assert.strictEqual(T.emptyLevels, true, '能用的等级是空：没有「思考」一行');
    const S = T.single;
    assert(S, `只有一个模型：左下有「设置」按钮：${J}`);
    assert.deepStrictEqual([S.text, S.msgsSel, S.font, S.h], [['设置'], false, '12px/400', 26], `只有一个模型时的按钮：${J}`);
    assert.strictEqual(S.newChatShown, true, '有对话时「新对话」也在');
    const L = S.lay;
    assert.deepStrictEqual([L.pw, L.wrapped, L.clipped, L.barOverlap, L.leftCollide, L.leftOverflow, L.noXScroll], [350, [], [], false, false, false, true], `350 宽左下放得下按钮：${JSON.stringify(L)}`);
    assert.deepStrictEqual(S.menu, { open: true, label: '读最近消息、思考和回复长度', list: false, rows: ['ar-msgs-row', 'ar-think-row', 'ar-msgs-row ar-len-row'], focus: '20', think: ['低:false', '中:true', '高:false'], inside: true }, `菜单里只有三行，回车打开焦点到选中的条数：${J}`);
    assert.deepStrictEqual(S.prefs, [{ thinking: 'low' }], '下键走到「思考低」回车选中');
    assert.deepStrictEqual(S.after, { closed: true, focus: true, text: ['思考：低'] }, `选完菜单收起、焦点回按钮、按钮上的字跟着变：${J}`);
    assert.deepStrictEqual(S.pushed, ['40 条', '思考：低'], '推来 40 条和记住的「关」：当前模型关不了，按钮写「思考：低」');
    assert.deepStrictEqual(S.all, ['40 条', '思考：高', '简洁'], '三项都改过：都写在按钮上');
    assert.deepStrictEqual([S.allLay.wrapped, S.allLay.clipped, S.allLay.barOverlap, S.allLay.leftCollide, S.allLay.leftOverflow], [[], [], false, false, false], `三项都写 350 宽放得下：${JSON.stringify(S.allLay)}`);
    assert.deepStrictEqual(S.typing, { text: ['40 条'], same: true }, '正在打字时按钮上的字也跟上，输入框不重画');
    assert.deepStrictEqual(S.same, ['设置'], '自己选的和公司的一样：不写');
    assert.deepStrictEqual(S.coChanged, ['思考：中'], '公司换成高、自己选的是中：写「思考：中」');
    assert.strictEqual(S.overDisabled, true, '额度用完时按钮不能点');
    assert.strictEqual(T.singleLegacy, true, '只有一个模型又没有思考等级：照旧是条数下拉框');
  }
  assert.strictEqual(r.over.selDisabled, true);
  assert.strictEqual(r.over.lenDisabled, true, '额度用完时回复长度下拉也变灰');
  assert.strictEqual(r.over.putStillEnabled, true);
  assert.strictEqual(r.over.regenDisabled, true, '额度用完时换一版禁用');
  assert.strictEqual(r.over.quickDisabled, true, '额度用完时帮我回禁用');
  assert.strictEqual(r.over.chipsDisabled, true, '额度用完时快捷起草整排禁用');
  assert.deepStrictEqual([r.over.trigDisabled, r.over.menuHidden], [true, true], '额度用完时模型按钮变灰，条数菜单打不开');
  assert.deepStrictEqual(r.overRecover, { hasAsk: true, selDisabled: false });

  // 中文回复不重复列中文意思
  assert.strictEqual(r.zhHidden, true);

  // R1 回归 13~20 断言
  assert.deepStrictEqual(r.failRecover, { noteText: '连不上来财', noteBad: true, detailCode: 'ECONNRESET', askRestored: '帮我降价到 4.8' });
  assert.deepStrictEqual(r.stopCancel, { hasStopBtn: true, cancelsAdded: 1, stopGone: true, hasNote: false, askRestored: '取消测试输入' });
  assert.strictEqual(r.crossChat.cancelsAdded, 1, '请求进行中切换对话必须取消旧请求');
  assert.strictEqual(r.crossChat.savedAsk, '原对话未发草稿', '切走时手写草稿应持久保存');
  assert.deepStrictEqual(r.crossChat.chatBAfterStale, { isEmpty: true, hasStaleText: false }, '晚到结果必须丢弃不污染新对话');
  assert.strictEqual(r.crossChat.restoredAskOnBack, '原对话未发草稿', '切回原对话后草稿恢复');
  assert.strictEqual(r.capLost.switchedTab, 'translate', 'aiReply 变 false 时自动切回翻译页');
  assert.strictEqual(r.emptyAndGapSync.samePersonKept, '先记一句要点', '空对话同人识别出 chatKey 后归属保留');
  assert.strictEqual(r.emptyAndGapSync.diffPersonAsk, '', '空对话换人后丢弃旧草稿');
  assert.strictEqual(r.emptyAndGapSync.gapSelected, '【交期】');
  const idle = { busy: false, stop: false, ask: '', readOnly: false, note: '', late: false };
  assert.deepStrictEqual(r.recognised.failed, { ...idle, ask: '问她要多少', note: '对话变了，请重新点' }, '请求中认出对话、回来是错误：不再停在「正在写」，写的话放回输入框');
  assert.deepStrictEqual(r.recognised.answered, { ...idle, late: true }, '请求中认出对话、写好了：照样显示');
  assert.deepStrictEqual(r.recognised.left, idle, '请求中真的换了对话：晚到的结果丢弃');
  assert.deepStrictEqual(r.recognised.knownThenLeft, idle, '认出后又换了对话：晚到的结果照样丢弃');
  assert.strictEqual(r.recognised.knownThenLeftSaved, '问她要多少', '认出后又换了对话：写的话存在认出的那个对话里');
  assert(r.emptyAndGapSync.zhSynced.includes('5 days') && !r.emptyAndGapSync.zhSynced.includes('【交期】'), `编辑【交期】后应同步更新中文：${r.emptyAndGapSync.zhSynced}`);
  assert.deepStrictEqual(r.i1AndN2, { i1BarAfterReturn: true, n2BarRestoredAfterFail: true }, 'I-1 生成期间新消息不吞 + N-2 失败恢复提示条');
  assert.deepStrictEqual(r.i2.i2DuringTyping, { barVisible: true, sameInput: true, valKept: '正在打字别打断', caretAt: 3 }, 'I-2 聚焦输入时新消息条即时同步且不破坏光标草稿');
  assert.deepStrictEqual(r.i2.i2OverFlipped, { hasOver: true, hasAsk: false }, 'I-2 聚焦输入时 aiOver 翻转即时切换额度提示');
  assert.deepStrictEqual(r.n3AndSelTimeout, { n3NoCrossNote: true, staleMs: 15000, deferredInWindow: true, flushedAfterStaleMs: true }, 'N-3 跨对话隔离 + AR_SEL_STALE_MS 选区超时兜底');

  // 21) 常驻「帮我回」+ 350px 窄栏长模型名 / 单模型隐藏校验
  assert.strictEqual(r.quickDraft.quickText, '帮我回');
  assert.deepStrictEqual([r.quickDraft.layLongModel.wrapped, r.quickDraft.layLongModel.clipped, r.quickDraft.layLongModel.barOverlap, r.quickDraft.layLongModel.leftCollide, r.quickDraft.layLongModel.nameShort, r.quickDraft.layLongModel.noXScroll], [[], [], false, false, false, true], `长模型名 350px 窄栏不换行不裁切不重叠：${JSON.stringify(r.quickDraft.layLongModel)}`);
  {
    const L = r.quickDraft.layLongModelTurn;
    assert.strictEqual(L.newChatShown, true, '有了对话「新对话」在');
    assert.deepStrictEqual([L.clipped, L.barOverlap, L.leftCollide, L.nameShort, L.leftOverflow, L.hintShown], [[], false, false, false, false, true], `长模型名 + 有对话：不裁、不叠、左边不溢出、小字照常显示：${JSON.stringify(L)}`);
    assert(L.nameW >= L.nameFontPx * 6 - 1, `长模型名 + 有对话：模型名至少留 6 个字宽（${L.nameW}px）`);
    assert(r.quickDraft.layLongModel.nameW >= L.nameFontPx * 6 - 1 && r.quickDraft.layLongModel.hintShown, `长模型名、还没对话：模型名至少 6 个字宽，小字照常显示：${JSON.stringify(r.quickDraft.layLongModel)}`);
  }
  assert.deepStrictEqual(r.quickDraft.quickBusyState, { quickDisabled: true, stopEnabled: true, meLabel: '帮我回' });
  assert(!('topic' in (r.quickDraft.quickCall || {})), '「帮我回」不带话题');
  assert(r.quickDraft.quickCall && r.quickDraft.quickCall.ask.includes('起草') && r.quickDraft.quickCall.model === 'gemini:gemini-3-flash', `点击「帮我回」应带起草意图与当前模型：${JSON.stringify(r.quickDraft.quickCall)}`);
  assert.deepStrictEqual([r.quickDraft.layNoModel.wrapped, r.quickDraft.layNoModel.clipped, r.quickDraft.layNoModel.barOverlap, r.quickDraft.layNoModel.leftCollide], [[], [], false, false], `单模型/老服务端隐藏选择器时「帮我回」排版正常：${JSON.stringify(r.quickDraft.layNoModel)}`);
  assert.strictEqual(r.quickDraft.hasCardPutAndRegen, true);
  {
    const C = r.chips;
    assert.deepStrictEqual([C.labels, C.role, C.label], [['跟进', '催付款', '报价', '核对订单', '售后'], 'group', '快捷起草'], `输入框上面一排快捷起草：${JSON.stringify(C)}`);
    assert.deepStrictEqual([C.oneRow, C.aboveBox, C.insideBox, C.enabledBefore], [true, true, true, true], `350 宽一排放下、在输入框上面、不超出：${JSON.stringify(C)}`);
    assert.deepStrictEqual(C.busy, { allDisabled: true, meLabel: '跟进' }, '点「跟进」：气泡写「跟进」，生成中整排变灰');
    assert(C.ask.includes('没回') && C.ask.includes('跟进') && C.model === 'gemini:gemini-3-flash', `「跟进」发跟进的话和当前模型：${JSON.stringify(C)}`);
    assert.strictEqual(C.topic, 'follow', '「跟进」带上话题 follow，云端只带跟进那几段话术');
    assert.strictEqual(C.afterEnabled, true, '生成完整排恢复');
  }

  // 22) 空框 Tab 触发与全边界不劫持校验
  assert.strictEqual(r.tabShortcut.emptyTabPrevented, true, '空 .ar-ask 按 Tab 应阻止焦点跳走并触发起草');
  assert.strictEqual(r.tabShortcut.busyTabPrevented, false, '生成中按 Tab 不劫持');
  assert(r.tabShortcut.tabCall && r.tabShortcut.tabCall.ask.includes('起草') && r.tabShortcut.tabCall.model === 'gemini:gemini-3-flash', `空框 Tab 应复用「帮我回」起草：${JSON.stringify(r.tabShortcut.tabCall)}`);
  assert.strictEqual(r.tabShortcut.nonEmptyTabPrevented, false, '非空框按 Tab 不劫持');
  assert.strictEqual(r.tabShortcut.shiftTabPrevented, false, 'Shift+Tab 不劫持');
  assert.strictEqual(r.tabShortcut.ctrlTabPrevented, false, 'Ctrl+Tab 不劫持');
  assert.strictEqual(r.tabShortcut.metaTabPrevented, false, 'Meta+Tab 不劫持');
  assert.strictEqual(r.tabShortcut.altTabPrevented, false, 'Alt+Tab 不劫持');
  assert.strictEqual(r.tabShortcut.imeComposingPrevented, false, 'IME isComposing 时按 Tab 不劫持');
  assert.strictEqual(r.tabShortcut.ime229Prevented, false, 'IME keyCode 229 时按 Tab 不劫持');
  assert.strictEqual(r.tabShortcut.menuOpenTabPrevented, false, '模型菜单展开时按 Tab 不劫持');
  assert.strictEqual(r.tabShortcut.extraCalls, 0, '非触发边界绝不额外发起请求');

  // 23) 卡片「换一版」+ 防重入 + 连续换版 + 切聊迟到防串聊校验
  assert(r.regen.multiCardCountBeforeRegen >= 2, `自然流中多张建议卡应同时在场，实际 ${r.regen.multiCardCountBeforeRegen}`);
  assert.deepStrictEqual([r.regen.layMultiCardWithRegen.wrapped, r.regen.layMultiCardWithRegen.clipped, r.regen.layMultiCardWithRegen.noXScroll], [[], [], true], `多卡含换一版 350px 排版零换行零溢出：${JSON.stringify(r.regen.layMultiCardWithRegen)}`);
  assert.strictEqual(r.regen.allRegenDisabledBusy, true, '生成中所有卡片「换一版」必须禁用');
  assert.strictEqual(r.regen.regenCountDuringBusy, 1);
  assert.strictEqual(r.regen.regenCountAfterDoubleClick, 1, '生成中连点「换一版」不得并发重入');
  assert(r.regen.regen1Call && r.regen.regen1Call.ask.includes('换一种') && r.regen.regen1Call.ask.includes(r.regen.prevReplyText.slice(0, 30)) && r.regen.regen1Call.model === 'gemini:gemini-3-flash', `换一版应带新角度重生成指令、原草稿与当前模型：${JSON.stringify(r.regen.regen1Call)}`);
  assert.strictEqual(r.regen.regen1MeLabel, '换一版');
  assert.strictEqual(r.regen.regen1HasActs, true, '新生成卡片同样带放进输入框与换一版');
  assert(r.regen.regen2Call && r.regen.regen2Call.ask.includes('happy to help'), `连续换一版应针对最新草稿重生成：${JSON.stringify(r.regen.regen2Call)}`);
  assert.strictEqual(r.regen.noCrossLeak, true, '换一版进行中切联系人，迟到结果必须丢弃不串聊');

  // 24) 建议回复卡 + aiText
  const C = r.card;
  const A0 = 'Hallo Frau Schmidt, eine Box kostet 4 USD, der Versand 40 USD.';
  const A1 = 'Hallo Frau Schmidt, eine Box kostet 5 USD, der Versand 50 USD.';
  const ROW = ['放进输入框', '换一版', '简洁点', '复制'];
  const rowOk = (m, what) => {
    assert.deepStrictEqual([m.buttonsOneRow, m.noScroll, m.inRow, m.clipped, m.lay.pw, m.lay.wrapped, m.lay.clipped, m.lay.noXScroll], [true, true, true, [], 350, [], [], true], `350 宽里${what}：按钮同一行，不出按钮行、不裁切：${JSON.stringify(m)}`);
  };
  assert.deepStrictEqual(C.cardRow1.rest.order, ROW, `按钮行顺序：${JSON.stringify(C.cardRow1)}`);
  assert.strictEqual(C.cardRow1.copied.copyText, '已复制');
  rowOk(C.cardRow1.rest, '平时');
  rowOk(C.cardRow1.copied, '点了复制');
  assert.strictEqual(C.editedVal, A1);
  assert.deepStrictEqual([C.zhShownBefore, C.zhHiddenLive, C.zhHiddenRerender], [true, true, true], '改了稿子，中文意思边打边藏起来，重画后也不出来');
  assert.deepStrictEqual([C.zhHiddenEdit2, C.zhShownRevert], [true, true], '改回原样，中文意思又出来');
  assert.deepStrictEqual(C.zhAfterNew, { shown: false, saved: '' }, 'AI 写出新稿后，改过的旧稿不再显示过时的中文意思，存下的也清掉');
  assert.deepStrictEqual([C.zhShownSpace, C.spaceHasAiText], [true, false], '只多了空白不算改过');
  assert.deepStrictEqual([C.gapShort, C.gapNewline, C.gapLong], [true, false, false], '填一小段算填空，带换行或超过 40 字算改稿');
  assert(C.slowMs < 50 && C.slowMs2 < 50, `六个空、1600 字的稿子每次按键要快：${C.slowMs.toFixed(1)} / ${C.slowMs2.toFixed(1)} ms`);
  assert.strictEqual(C.perfZhHidden, true);
  assert.strictEqual(r.emptyAndGapSync.zhShownAfterGap, true, '只填了待填项，中文意思照样显示');
  assert.deepStrictEqual([C.savedAfterEdit.reply, C.savedAfterEdit.aiText, C.savedAfterEdit.edited], [A1, A0, true], '改稿后存下 AI 原文');
  assert.deepStrictEqual(C.sayCall.map((t) => [t.reply, t.aiText]), [[A1, A0]], `改稿后发给 AI 带原文：${JSON.stringify(C.sayCall)}`);
  assert.deepStrictEqual(C.savedAfterSay.map((t) => t.aiText), [A0], '只回话时 aiText 留着');
  assert.deepStrictEqual(C.failCall.map((t) => t.aiText), [A0], '只回话后下一次照样带 aiText');
  assert.deepStrictEqual(C.cancelCall.map((t) => t.aiText), [A0], '失败后下一次照样带 aiText');
  assert.deepStrictEqual([C.shorterEnabledBefore, C.shorterBusyDisabled, C.shorterEnabledAfter], [true, true, true], '「简洁点」生成中禁用，完成后恢复');
  assert.strictEqual(C.shorterCalls.count, 1, '生成中连点「简洁点」不并发重入');
  assert(C.shorterCalls.ask.startsWith('请把这版回复改得更简短') && C.shorterCalls.ask.includes(A1) && !C.shorterCalls.ask.includes('4 USD'), `「简洁点」带当前改过的稿子：${C.shorterCalls.ask}`);
  assert.deepStrictEqual(C.shorterCalls.drafts, [[A1, A0]], '改过的卡点简洁点，aiText 照样发');
  assert.strictEqual(C.shorterMe, '简洁点', '用户气泡显示「简洁点」');
  assert.deepStrictEqual(C.gapRow.rest.order, [...ROW, '含待填项'], `有待填项时按钮行顺序：${JSON.stringify(C.gapRow)}`);
  rowOk(C.gapRow.rest, '带待填项');
  rowOk(C.gapRow.copied, '带待填项点了复制');
  assert.deepStrictEqual([C.gapRow.rest.noteRight, C.gapRow.copied.noteRight], [true, true], '含待填项靠右');
  assert.deepStrictEqual(C.regenCall.map((t) => [t.reply, t.aiText]), [[A1, A0]], '取消后、改过的卡点换一版都带 aiText');
  assert.deepStrictEqual(C.savedAfterNew, [false, false], 'AI 写出新稿后旧稿不再有 aiText');
  assert.deepStrictEqual(C.afterNewCall.map((t) => 'aiText' in t), [false, false], '新稿之后的请求不带 aiText');
  assert.deepStrictEqual(['aiText' in C.revertSaved, C.revertSaved.reply], [false, A0], '改回原样就没有 aiText');
  assert.deepStrictEqual(C.revertCall.map((t) => 'aiText' in t), [false], '改回原样的请求不带 aiText');
  assert.deepStrictEqual(r.emptyAndGapSync.savedDraft, { aiText: R1, edited: false }, `填待填项：有 aiText，不算改过：${JSON.stringify(r.emptyAndGapSync.savedDraft)}`);

  // 25) 草稿用了没有
  const U = r.use;
  assert.deepStrictEqual(U.noId, [], '没有编号：什么都不报');
  assert.deepStrictEqual([U.arrive, U.sameLook], [[], true], '刚写出来不报，卡片样子不变');
  assert.deepStrictEqual(U.failed, [], '没放进去、没复制上：不报');
  assert.deepStrictEqual(U.edit, [['ID-1', 'edit']], '改多少个字都只报一次');
  assert.deepStrictEqual(U.copy, [['ID-1', 'copy']]);
  assert.deepStrictEqual(U.insert, [['ID-1', 'insert']]);
  assert.deepStrictEqual(U.ctrlEnter, [['ID-2', 'insert']], '新的一版用新编号，Ctrl+回车也报');
  assert.deepStrictEqual(U.oldCard, [['ID-1', 'insert']], '旧卡报自己的编号');
  assert.deepStrictEqual(U.gapFill, [], '只填待填项不算改过');
  assert.deepStrictEqual(U.saved, ['', 'ID-1', 'ID-2'], '编号跟着各自的草稿交给主进程');

  console.log('AI 回复自然滚动对话流版 Electron 自检：全部通过');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
