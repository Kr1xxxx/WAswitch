// 工作台顶部和翻译页写回复那一块（2026-12-13 界面优化第 4、5 条）：
// 1) 页签是等分的分段按钮，这一行只放页签；350px 宽下三格都是一行字；
// 2) 自动翻译开关和收到用的模式在「回复」那一行右边：点了照样开关，主进程推来状态跟着变，重画后焦点还在开关上；
//    正在写回复时来了新消息，回复框的焦点也不掉；
// 3) 两个文本框只有一层白框（细线、14 圆角），没有「回车翻译 / Shift + 回车换行」；
// 4) 任何时候只有一个主按钮：没有译文时是「翻译」（翻译中是「翻译中… 取消」），有译文以后是「放进输入框」；
//    没有译文时「放进输入框」真的不能点、提示还在；空输入、翻译中、翻好、重新翻译中、出错、纠错建议（采用、不用）、把译文删空都看一遍；
//    纠错建议等着选时主按钮是「采用」；两位数的重试倒数不折行；底部按钮高 40；
// 5) 复制按钮只在框里有字时出现（打字、删空、翻译、纠错、对调、翻历史、换对话、放进输入框都跟着变），藏着时 Tab 到不了。
// 真的 shell 页面 + 假的主进程（fixtures/dock-fake-preload.js），窗口 900×600，工作台 350px。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-compose.js
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const run = async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  // 假主进程上再记一下开关和模式的调用
  const fake = window.wa;
  window.__auto = [];
  window.__inMode = [];
  window.wa = new Proxy({}, { get: (_t, k) => {
    if (k === 'dockAuto') return async (on) => { window.__auto.push(on); };
    if (k === 'dockInMode') return async (id) => { window.__inMode.push(id); };
    return fake[k];
  } });
  let n = 0;
  const base = {
    accountId: 'a1', readable: 'ok', title: 'Emma Schneider', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: false,
    items: [{ h: 'h1', text: 'Hallo, haben Sie die 13×4 Lace Front wieder auf Lager?', t: '09:12', state: 'done', tr: '你好，13×4 前蕾丝现在有货了吗？' }],
    paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: 'Cloud', model: 'DeepSeek' }],
    modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }, { id: 'j', name: '详细' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '德语', targetSrc: 'default', autoTarget: '德语', canRemember: true, aiReply: true, aiOver: false,
  };
  const over = {};
  const push = (o = {}) => { n += 1; Object.assign(over, o); window.__dock = { ...base, ...over, seq: n }; window.__cbs.dock(JSON.parse(JSON.stringify(window.__dock))); };
  window.__cbs.state({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false });
  push();
  await wait(300);
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  const out = {};

  // ---- 正在写回复时来了新消息：列表换了，回复框的焦点不掉（以前整块拿出来再放回去，焦点会掉） ----
  q('.dk-in').focus();
  push({ items: base.items.concat([{ h: 'h2', text: 'Und der Versand nach Berlin?', t: '09:13', state: 'done', tr: '发到柏林运费多少？' }]) });
  await wait(100);
  out.typingKeep = { focused: document.activeElement === q('.dk-in'), rows: document.querySelectorAll('.dk-item').length };
  q('.dk-in').blur();

  // ---- 页签：分段按钮，这一行只放页签 ----
  const tabs = q('.wb-tabs');
  const tabEls = [...tabs.querySelectorAll('.tb-tab')];
  const tcs = getComputedStyle(tabs);
  const on = q('.wb-tabs .tb-tab.on');
  const ocs = getComputedStyle(on);
  const probe = document.createElement('div');
  probe.style.cssText = 'background: var(--well); color: var(--white)';
  document.body.append(probe);
  const well = getComputedStyle(probe).backgroundColor;
  const white = getComputedStyle(probe).color;
  probe.style.cssText = 'background: var(--primary)';
  const primary = getComputedStyle(probe).backgroundColor;
  probe.style.cssText = 'background: var(--primary-off)';
  const primaryOff = getComputedStyle(probe).backgroundColor;
  probe.style.cssText = 'background: var(--text)';
  const ink = getComputedStyle(probe).backgroundColor;
  probe.remove();
  out.tabs = {
    onlyTabs: [...tabs.children].every((el) => el.classList.contains('tb-tab')),
    labels: tabEls.map((el) => el.textContent.trim()),
    widths: tabEls.map((el) => Math.round(el.getBoundingClientRect().width)),
    oneLine: tabEls.every((el) => el.getBoundingClientRect().height <= 30 && el.scrollWidth <= el.clientWidth + 1),
    track: { bg: tcs.backgroundColor === well, radius: tcs.borderRadius, pad: tcs.paddingTop, line: tcs.borderBottomWidth },
    on: { bg: ocs.backgroundColor === white, radius: ocs.borderRadius, selected: on.getAttribute('aria-selected'), role: on.getAttribute('role') },
    tablist: tabs.getAttribute('role'),
    panelW: Math.round(q('#panel').getBoundingClientRect().width),
  };

  // ---- 开关和模式：在「回复」那一行右边 ----
  const head = q('.dk-compose .dk-head');
  out.tools = {
    inHead: !!head.querySelector('.wb-tools .dk-switch') && !!head.querySelector('.wb-tools .dk-mini'),
    inTabs: !!q('.wb-tabs .wb-tools, .wb-tabs .dk-switch'),
    label: head.querySelector('.dk-label').textContent,
    rightSide: head.querySelector('.wb-tools').getBoundingClientRect().right > head.getBoundingClientRect().right - parseFloat(getComputedStyle(head).paddingRight) - 4,
    checked: head.querySelector('.dk-switch').checked,
  };
  // 点开关：调了主进程；主进程推来关了以后开关是关的，焦点还在开关上
  const sw = q('.dk-head .dk-switch');
  sw.focus();
  sw.click();
  await wait(50);
  push({ auto: false });
  await wait(100);
  out.toggle = { calls: window.__auto.slice(), checked: q('.dk-head .dk-switch').checked, focused: document.activeElement === q('.dk-head .dk-switch') };
  // 焦点在开关上时整块重画（比如出了一条提示）：新开关拿到焦点，状态对
  dockSay('测试提示');
  await wait(50);
  out.forced = { focused: document.activeElement === q('.dk-head .dk-switch'), checked: q('.dk-head .dk-switch').checked, msg: !!q('.dk-msg') };
  // 主进程那边又开了：不在焦点上也跟着变
  document.activeElement.blur();
  push({ auto: true });
  await wait(100);
  out.reopen = q('.dk-head .dk-switch').checked;
  // 收到用的模式
  const sel = q('.dk-head .dk-mini');
  sel.value = 'j';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(50);
  out.inMode = window.__inMode.slice();
  dk.msg = '';

  // ---- 文本框：一层白框，没有按键提示 ----
  const cards = [...document.querySelectorAll('.dk-compose .dk-card')];
  out.cards = cards.map((c) => { const cs = getComputedStyle(c); return { bg: cs.backgroundColor === white, radius: cs.borderRadius, border: parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderTopWidth) <= 1, inner: c.querySelectorAll('.dk-field').length }; });
  out.keyHint = !!q('.dk-keyhint') || q('.dk-compose').textContent.includes('回车翻译');

  // ---- 主按钮 ----
  // 这一块里背景是主按钮颜色的按钮（看颜色，不只看 class）；不能点的主按钮是灰底，黄底的纠错建议里是墨底
  const prim = () => [...document.querySelectorAll('.dk-compose button')].filter((b) => (b.disabled ? [primaryOff] : [primary, ink]).includes(getComputedStyle(b).backgroundColor)).map((b) => b.textContent.trim());
  const ins = () => q('.dk-compose .dk-insert');
  const state = () => ({ prim: prim(), insDisabled: ins().disabled, insTitle: !!ins().title, insH: Math.round(ins().getBoundingClientRect().height) });
  const btn = (t) => [...document.querySelectorAll('.dk-compose button')].find((b) => b.textContent.trim() === t);
  const type = (sel, str) => { const el = q(sel); el.focus(); for (const c of str) { el.value += c; el.dispatchEvent(new Event('input', { bubbles: true })); } el.blur(); };
  out.empty = state();
  // 空的时候「翻译」是灰的，不能点；按回车还是提示先写。写了字（不等重画）就能点
  out.goOff = [btn('翻译').disabled];
  type('.dk-in', 'H');
  out.goOff.push(btn('翻译').disabled);
  q('.dk-in').value = '';
  q('.dk-in').dispatchEvent(new Event('input', { bubbles: true }));
  out.goOff.push(btn('翻译').disabled);
  q('.dk-in').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(50);
  out.emptyClick = { ...state(), msg: q('.dk-msg') ? q('.dk-msg').textContent : '' };
  // 翻译出错（还没有译文）
  window.__trRun = async () => ({ error: '翻译失败' });
  type('.dk-in', 'Hallo');
  btn('翻译').click();
  await wait(80);
  out.errorNoOut = { ...state(), msg: q('.dk-msg') ? q('.dk-msg').textContent : '' };
  // 翻译中（还没有译文）
  let done;
  window.__trRun = () => new Promise((r) => { done = r; });
  btn('翻译').click();
  await wait(50);
  out.busy = state();
  // 来财太忙、等着重试：两位数的倒数「15 秒后重试… 取消」也和两个语言下拉框在一行
  dockWait(15000);
  await wait(50);
  const oh = q('.dk-compose .dk-outhead');
  out.busyWait = { text: q('.dk-cancel').textContent, rowH: Math.round(oh.getBoundingClientRect().height), btnH: Math.round(q('.dk-cancel').getBoundingClientRect().height), sameRow: Math.abs(q('.dk-cancel').getBoundingClientRect().top - oh.querySelector('.dk-bar').getBoundingClientRect().top) <= 2 };
  dockWait(0);
  done({ text: 'Hallo Emma', warn: [] });
  await wait(80);
  out.translated = { ...state(), normal: ['纠错', '重新翻译'].every((t) => btn(t) && ![primary, ink].includes(getComputedStyle(btn(t)).backgroundColor)) };
  // 重新翻译中（已经有译文）
  btn('重新翻译').click();
  await wait(50);
  out.rebusy = state();
  done({ error: '翻译失败' });
  await wait(80);
  out.errorWithOut = state();
  // 纠错建议等着选：主按钮是「采用」，「放进输入框」是普通按钮、照样能点；不用、采用以后回到「放进输入框」
  const outEl = q('.dk-out');
  outEl.focus();
  outEl.value += '!';
  outEl.dispatchEvent(new Event('input', { bubbles: true }));
  outEl.blur();
  window.__trRun = async () => ({ text: 'Hallo Emma, gern.', warn: [] });
  btn('纠错').click();
  await wait(100);
  out.suggest = { ...state(), box: !!q('.dk-compose .dk-suggest'), btnH: [...document.querySelectorAll('.dk-compose .dk-suggest button')].map((b) => b.getBoundingClientRect().height) };
  btn('不用').click();
  await wait(80);
  out.suggestDrop = { ...state(), box: !!q('.dk-compose .dk-suggest') };
  btn('纠错').click();
  await wait(100);
  btn('采用').click();
  await wait(80);
  out.suggestTake = { ...state(), box: !!q('.dk-compose .dk-suggest'), out: q('.dk-out').value };
  // 把译文删空：「放进输入框」不能点，「重新翻译」变成主按钮
  const outBox = q('.dk-out');
  outBox.focus();
  outBox.value = '';
  outBox.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(400); // 按钮换颜色有 250ms 过渡，等它走完再看
  out.cleared = state();
  outBox.blur();
  window.__trRun = null;

  // ---- 复制按钮：框里没有字时看不见、按 Tab 到不了，有字就出来；每种改字的路都走一遍 ----
  // [上面的框, 下面的框] 的复制按钮看不看得见；同时核对和框里有没有字一致
  const copies = () => [...document.querySelectorAll('.dk-compose .dk-card')].map((c) => {
    const b = c.querySelector('.dk-tool[aria-label="复制"]');
    const shown = getComputedStyle(b).visibility === 'visible';
    b.focus();
    const focusable = document.activeElement === b;
    b.blur();
    return shown === !!c.querySelector('textarea').value && focusable === shown ? shown : `不一致：框里「${c.querySelector('textarea').value}」，看得见 ${shown}，能聚焦 ${focusable}`;
  });
  const steps = {};
  const step = async (name, fn) => { await fn(); await wait(80); steps[name] = copies(); };
  const clear = (sel) => { const el = q(sel); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const arrow = (key) => { const el = q('.dk-in'); el.focus(); el.setSelectionRange(0, 0); el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); };
  await step('换到空的对话', () => push({ title: 'Lukas Becker', chatKey: 'bbbbbbbbbbbbbbbb', draft: null }));
  const rowH = q('.dk-compose .dk-tools').getBoundingClientRect().height;
  await step('打字', () => type('.dk-in', '有货'));
  out.copyRowH = [rowH, q('.dk-compose .dk-tools').getBoundingClientRect().height];
  q('.dk-compose .dk-tool').click();
  await wait(50);
  out.copied = (window.__copies || []).slice(-1);
  await step('删空', () => clear('.dk-in'));
  await step('再打字', () => type('.dk-in', '有货'));
  await step('翻译', () => btn('翻译').click());
  await step('纠错', () => btn('纠错').click());
  await step('译文删空', () => clear('.dk-out'));
  await step('译文手动写', () => type('.dk-out', 'Ja'));
  await step('对调语言', () => q('.dk-swap').click());
  await step('原文删空', () => clear('.dk-in'));
  await step('往上翻历史', () => arrow('ArrowUp'));
  await step('往下回到空', () => arrow('ArrowDown'));
  await step('换到有草稿的对话', () => push({ title: 'Sophie Martin', chatKey: 'cccccccccccccccc', draft: { text: '有货', out: 'Auf Lager', src: '有货', edited: false, fixed: false, warn: [], ai: true } }));
  await step('放进输入框', () => q('.dk-insert').click());
  await step('正在打字时换到空的对话', () => { q('.dk-in').focus(); push({ title: 'Jonas Weber', chatKey: 'dddddddddddddddd', draft: null }); });
  out.copySteps = steps;
  return out;
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  const r = await w.webContents.executeJavaScript(`(${run})()`);
  assert.deepStrictEqual(errs, [], `控制台有报错：${JSON.stringify(errs)}`);

  assert.deepStrictEqual(r.typingKeep, { focused: true, rows: 2 }, `正在写回复时来了新消息，回复框焦点不掉：${JSON.stringify(r.typingKeep)}`);
  assert.strictEqual(r.tabs.panelW, 350, `工作台 350px 宽：${r.tabs.panelW}`);
  assert.strictEqual(r.tabs.onlyTabs, true, '页签那一行只放页签');
  assert.deepStrictEqual(r.tabs.labels, ['客户资料', '翻译', 'AI 回复']);
  assert(Math.max(...r.tabs.widths) - Math.min(...r.tabs.widths) <= 1, `三格等宽：${r.tabs.widths}`);
  assert.strictEqual(r.tabs.oneLine, true, '350px 宽下三格都是一行字、不被裁');
  assert.deepStrictEqual(r.tabs.track, { bg: true, radius: '10px', pad: '4px', line: '0px' }, `轨道 --well 底、圆角 10、内边 4、没有下横线：${JSON.stringify(r.tabs.track)}`);
  assert.deepStrictEqual(r.tabs.on, { bg: true, radius: '6px', selected: 'true', role: 'tab' }, `选中那格白底、圆角 6：${JSON.stringify(r.tabs.on)}`);
  assert.strictEqual(r.tabs.tablist, 'tablist');

  assert.deepStrictEqual(r.tools, { inHead: true, inTabs: false, label: '回复', rightSide: true, checked: true }, `开关和模式在「回复」那一行右边：${JSON.stringify(r.tools)}`);
  assert.deepStrictEqual(r.toggle, { calls: [false], checked: false, focused: true }, `点开关：${JSON.stringify(r.toggle)}`);
  assert.deepStrictEqual(r.forced, { focused: true, checked: false, msg: true }, `整块重画后焦点还在开关上：${JSON.stringify(r.forced)}`);
  assert.strictEqual(r.reopen, true, '主进程推来开了，开关跟着开');
  assert.deepStrictEqual(r.inMode, ['j'], '收到用的模式照样能换');

  assert.strictEqual(r.cards.length, 2, '两个文本框');
  for (const c of r.cards) assert.deepStrictEqual(c, { bg: true, radius: '14px', border: true, inner: 0 }, `文本框一层白框、细线、圆角 14：${JSON.stringify(c)}`);
  assert.strictEqual(r.keyHint, false, '没有「回车翻译 / Shift + 回车换行」');

  const one = (s, want, insDisabled, name) => {
    assert.deepStrictEqual(s.prim, [want], `${name}：只有一个主按钮「${want}」，实际 ${JSON.stringify(s.prim)}`);
    assert.strictEqual(s.insDisabled, insDisabled, `${name}：「放进输入框」${insDisabled ? '不能点' : '能点'}`);
    assert.strictEqual(s.insTitle, true, `${name}：「放进输入框」的提示还在`);
    assert.strictEqual(s.insH, 40, `${name}：底部按钮高 40（${s.insH}）`);
  };
  one(r.empty, '翻译', true, '还没写');
  assert.deepStrictEqual(r.goOff, [true, false, true], `「翻译」：没写字不能点，写了就能点，删空又不能点 ${JSON.stringify(r.goOff)}`);
  one(r.emptyClick, '翻译', true, '空输入按回车');
  assert.strictEqual(r.emptyClick.msg, '先写要发的话');
  one(r.errorNoOut, '翻译', true, '翻译出错（还没有译文）');
  assert(r.errorNoOut.msg.includes('翻译失败'), r.errorNoOut.msg);
  one(r.busy, '翻译中… 取消', true, '翻译中（还没有译文）');
  one(r.translated, '放进输入框', false, '翻好了');
  assert.strictEqual(r.translated.normal, true, '「纠错」「重新翻译」是普通按钮');
  one(r.rebusy, '放进输入框', true, '重新翻译中');
  one(r.errorWithOut, '放进输入框', false, '重新翻译出错（旧译文还在）');
  one(r.suggest, '采用', false, '纠错建议等着选');
  assert.strictEqual(r.suggest.box, true, '纠错建议出来了');
  assert.deepStrictEqual(r.suggest.btnH, [26, 26], `纠错建议里「采用」「不用」是 26px 高的小按钮（${r.suggest.btnH.join(' / ')}）`);
  one(r.suggestDrop, '放进输入框', false, '纠错建议点了不用');
  assert.strictEqual(r.suggestDrop.box, false);
  one(r.suggestTake, '放进输入框', false, '纠错建议点了采用');
  assert.deepStrictEqual([r.suggestTake.box, r.suggestTake.out], [false, 'Hallo Emma, gern.'], '采用以后译文换成建议');
  assert.strictEqual(r.busyWait.text, '15 秒后重试… 取消');
  assert(r.busyWait.sameRow && r.busyWait.rowH <= 30 && r.busyWait.btnH <= 28, `两位数倒数时按钮和语言下拉框在一行、不折行：${JSON.stringify(r.busyWait)}`);
  one(r.cleared, '重新翻译', true, '把译文删空');
  assert.deepStrictEqual(r.copySteps, {
    换到空的对话: [false, false], 打字: [true, false], 删空: [false, false], 再打字: [true, false], 翻译: [true, true], 纠错: [true, true],
    译文删空: [true, false], 译文手动写: [true, true], 对调语言: [true, false], 原文删空: [false, false], 往上翻历史: [true, false], 往下回到空: [false, false],
    换到有草稿的对话: [true, true], 放进输入框: [true, true], 正在打字时换到空的对话: [false, false],
  }, `复制按钮跟着框里有没有字走：${JSON.stringify(r.copySteps, null, 1)}`);
  assert.deepStrictEqual(r.copied, ['有货'], '有字时点复制，复制的是框里的字');
  assert.strictEqual(r.copyRowH[0], r.copyRowH[1], `复制按钮藏起来时位置留着，框不变高：${r.copyRowH}`);
  console.log('翻译页写回复自检通过（页签只放页签、开关在「回复」那一行、一层白框、任何时候一个主按钮、底部按钮高 40、框里没有字时没有复制按钮）');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
