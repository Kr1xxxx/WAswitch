// 工作台「AI 回复」页自检（src/shell/ai-reply.js）：真的 shell 页面 + 假的主进程（fixtures/dock-fake-preload.js）。
// 1) 服务器没说支持（aiReply 不是 true）：没有这一页，正在看时回到翻译；翻译页没有「AI 回复」按钮了；
// 2) 还没起草：列出 AI 会看什么、要点框、唯一的主按钮「起草回复」；起草带上要点、语言、对话，起草中可取消；
// 3) 起草好：回复、待填（点了选中空位，填完换进中文意思，不算手动修改）、放进输入框被空位拦住（不放、不报红）；
// 4) 接着改：发 draft + ask，不发要点；改的时候列表最上面一行在转、按钮都灰；每改一次多一版（最新的在最上面），点哪版看哪版；
//    在框里写字时主进程推来新状态，框不换、字不丢；
// 5) 出错：红字，改的那句放回框里；额度用完：黄字，不能再写，已有的照样能放，主进程说有额度了就恢复；
// 6) 写的时候换了对话：取消、结果不要、那句留给那个对话，回到翻译页；7) 放进输入框后删掉存的；清空能撤销；
// 8) 两个选择（读几条、留几版）发给主进程，留的版数改少马上删；↑ 找回改过的话；
// 11) 真鼠标按住按钮时有推迟的重画：点一次起草一次；Tab 到按钮焦点不丢；
// 10) 客户写中文：回复大半是汉字时不再列「中文意思」；
// 9) 900×600、工作台 350px：四个页签加自动翻译开关、99+ 角标都放得下，中文不折行，主按钮在工作台里。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-ai.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const helpers = () => {
  window.__base = (over) => ({ seq: 0, accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: true,
    items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: 'Cloud', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true, aiReply: true, aiOver: false,
    aiDraft: null, aiCtx: { note: true, phrases: 6 }, aiPrefs: { msgs: 20, keep: 5 }, ...over });
  window.__n = 0;
  window.__over = {};
  window.__push = (over) => { window.__n += 1; Object.assign(window.__over, over); const d = window.__base({ seq: window.__n, ...window.__over }); window.__dock = d; window.__cbs.dock(JSON.parse(JSON.stringify(d))); };
  window.__st = { accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'ai', platform: 'linux', collapsed: false };
  window.__tab = (t) => { window.__st.panelTab = t; window.__cbs.state({ ...window.__st }); };
  // 界面要求换页记在 window.__panelTabs（假的主进程不换页，要换由自检调 __tab）
  window.__asked = () => { const a = window.__panelTabs || []; return a.length ? a[a.length - 1] : null; };
  window.__wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__type = (sel, str) => { const el = document.querySelector(sel); el.focus(); for (const c of str) { el.value += c; el.dispatchEvent(new Event('input', { bubbles: true })); } };
  window.__btn = (text) => [...document.querySelectorAll('#panel button')].find((x) => x.textContent.trim() === text);
  window.__tabs = () => [...document.querySelectorAll('.tb-tab')].map((x) => x.firstChild.textContent);
  window.__msg = () => { const m = document.querySelector('.ar-msg'); return m ? { text: m.firstChild.textContent, bad: m.classList.contains('bad'), warn: m.classList.contains('warn') } : null; };
  window.__vers = () => [...document.querySelectorAll('.ar-ver:not(.ar-pend)')].map((x) => `${x.querySelector('.ar-n').textContent}:${x.querySelector('.ar-by').textContent}${x.classList.contains('on') ? '*' : ''}`);
  window.__last = () => { const a = window.__aiDrafts || []; return a.length ? a[a.length - 1] : null; };
  // 900×600 下的排版：标签栏放不放得下、中文有没有被挤成几行、主按钮几个、在不在工作台里
  window.__layout = () => {
    const tabs = document.querySelector('.wb-tabs');
    const panel = document.querySelector('#panel').getBoundingClientRect();
    const prim = [...document.querySelectorAll('#panel .btn.primary')];
    const one = (el) => { const r = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(el).lineHeight) || 21; return r.height < lh * 1.9 || el.classList.contains('tb-tab'); };
    const labels = [...document.querySelectorAll('#panel .tb-tab, #panel button, #panel .dk-label, #panel dt, #panel select')].filter((el) => el.offsetParent && !el.classList.contains('ar-ver'));
    const tabWrap = [...document.querySelectorAll('.tb-tab')].filter((el) => el.scrollWidth > el.clientWidth + 0.5 || el.getBoundingClientRect().height > 44);
    return {
      pw: Math.round(panel.width), fits: tabs.scrollWidth <= tabs.clientWidth, need: Math.ceil([...tabs.children].filter((c) => !c.classList.contains('grow')).reduce((a, c) => a + c.getBoundingClientRect().width, 0) + 2 * (tabs.children.length - 1) + 10),
      wrapped: [...labels.filter((el) => !one(el)), ...tabWrap].map((el) => el.textContent.trim()),
      prim: prim.length, primIn: prim.every((x) => { const r = x.getBoundingClientRect(); return r.right <= panel.right + 0.5 && r.bottom <= panel.bottom + 0.5 && r.left >= panel.left; }),
    };
  };
};

const run = async () => {
  const out = {};
  // 1) 服务器没说支持：没有这一页
  window.__tab('translate');
  window.__push({ aiReply: false });
  await window.__wait(300);
  out.noCap = { tabs: window.__tabs(), oldBtn: !!document.querySelector('.dk-ai'), head: document.querySelector('.dk-compose .dk-head').textContent };
  window.__push({ aiReply: true });
  await window.__wait(100);
  out.cap = window.__tabs();
  out.layTr = window.__layout();
  window.__tab('ai');
  await window.__wait(200);
  // 2) 还没起草
  out.idle = { kv: [...document.querySelectorAll('.ar-kv dt')].map((x) => x.textContent), msgsSel: document.querySelector('.ar-kv select').value, gist: !!document.querySelector('.ar-gist'), prim: window.__btn('起草回复') && window.__btn('起草回复').className, placeholder: [...document.querySelectorAll('#panel textarea')].some((x) => x.placeholder) };
  out.layIdle = window.__layout();
  // 正在写要点时主进程推来新状态（AI 会看的变了）：框不换、字不丢、焦点还在；写完离开再画
  const g0 = document.querySelector('.ar-gist');
  window.__type('.ar-gist', '报价 5 美金');
  window.__push({ aiCtx: { note: false, phrases: 7 } });
  await window.__wait(100);
  out.typing = { same: document.querySelector('.ar-gist') === g0, value: g0.value, focus: document.activeElement === g0, kv: [...document.querySelectorAll('.ar-kv dt')].map((x) => x.textContent) };
  g0.blur(); // 不再推：离开框时自己补画
  await window.__wait(100);
  out.typedLater = { redrawn: document.querySelector('.ar-gist') !== g0, value: document.querySelector('.ar-gist').value, kv: [...document.querySelectorAll('.ar-kv dt')].map((x) => x.textContent) };
  window.__push({ aiCtx: { note: true, phrases: 6 } });
  await window.__wait(100);
  window.__type('.ar-gist', '，起订 100');
  window.__btn('起草回复').click();
  await window.__wait(50);
  out.call1 = window.__replyCalls[0];
  out.drafting = { btn: window.__btn('起草中… 取消') ? !!window.__btn('起草中… 取消').querySelector('.mb-spin') : null, ro: document.querySelector('.ar-gist').readOnly, prim: document.querySelectorAll('#panel .btn.primary').length };
  window.__btn('起草中… 取消').click();
  await window.__wait(50);
  out.cancelled = { n: window.__replyCancels || 0, gist: document.querySelector('.ar-gist').value, prim: !!window.__btn('起草回复'), msg: window.__msg() };
  // 3) 起草好，有两处待填
  window.__btn('起草回复').click();
  await window.__wait(50);
  window.__replyDone({ reply: 'Hi Emma, 5 USD per tray, MOQ 100. Shipping takes 【交期】, freight is 【运费】.', zh: '你好 Emma，每盒 5 美金，起订 100。发货要【交期】，运费是【运费】。' });
  await window.__wait(450);
  out.drafted = { reply: document.querySelector('.ar-reply').value, gaps: [...document.querySelectorAll('.ar-gap')].map((x) => x.textContent), vers: window.__vers(), ask: document.querySelector('.ar-bar .ar-ask').value, saved: window.__last() };
  out.layDrafted = window.__layout();
  // 点第一个空位：选中它；填上后离开，中文意思跟着换，不算手动修改
  document.querySelector('.ar-gap').click();
  const box = document.querySelector('.ar-reply');
  out.picked = box.value.slice(box.selectionStart, box.selectionEnd);
  box.setRangeText('5-7 days', box.selectionStart, box.selectionEnd, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.blur();
  await window.__wait(400);
  out.filled = { zh: document.querySelector('.ar-zh').textContent, gaps: [...document.querySelectorAll('.ar-gap')].map((x) => x.textContent), edited: !document.querySelector('.ar-card .dk-edited').hidden, saved: window.__last().d.versions[0] };
  // 放进输入框：还有空位，不放、不报红，选中那个空位
  window.__inserted = [];
  window.__btn('放进输入框').click();
  await window.__wait(50);
  out.blocked = { inserted: window.__inserted.length, sel: box.value.slice(box.selectionStart, box.selectionEnd), msg: window.__msg(), focus: document.activeElement === box };
  // 4) 接着改
  window.__type('.ar-bar .ar-ask', '语气热情一点');
  window.__btn('改一版').click();
  await window.__wait(50);
  out.call2 = window.__replyCalls[window.__replyCalls.length - 1];
  out.refining = { pend: document.querySelector('.ar-pend .ar-by').textContent, spin: !!document.querySelector('.ar-pend .mb-spin'), ro: document.querySelector('.ar-reply').readOnly,
    off: ['换个说法', '短一点', '正式点', '改一版', '放进输入框'].map((t) => window.__btn(t).disabled), askOff: document.querySelector('.ar-bar .ar-ask').disabled, ask: document.querySelector('.ar-bar .ar-ask').value };
  window.__replyDone({ reply: 'Hi Emma, so glad you asked! 5 USD per tray, MOQ 100. Shipping takes 5-7 days, freight is 【运费】.', zh: '你好 Emma，很高兴你来问！每盒 5 美金，起订 100。发货 5-7 天，运费是【运费】。' });
  await window.__wait(100);
  window.__btn('换个说法').click();
  await window.__wait(50);
  out.call3 = window.__replyCalls[window.__replyCalls.length - 1];
  window.__replyDone({ reply: 'Hello Emma! It is 5 USD a tray (100 minimum), ships in 5-7 days, freight 【运费】.', zh: '你好 Emma！每盒 5 美金（最少 100），5-7 天发货，运费【运费】。' });
  await window.__wait(100);
  out.three = { vers: window.__vers(), reply: document.querySelector('.ar-reply').value };
  document.querySelectorAll('.ar-ver')[1].click();
  await window.__wait(50);
  out.second = { vers: window.__vers(), reply: document.querySelector('.ar-reply').value, current: document.querySelector('.ar-ver.on').getAttribute('aria-current') };
  // 起草好以后在底部框写着字，主进程推来新状态：框不换、字不丢
  const a0 = document.querySelector('.ar-bar .ar-ask');
  window.__type('.ar-bar .ar-ask', '加');
  window.__push({ aiCtx: { note: false, phrases: 1 }, seq: 99 });
  await window.__wait(100);
  out.typing2 = { same: document.querySelector('.ar-bar .ar-ask') === a0, value: a0.value, focus: document.activeElement === a0 };
  a0.value = ''; a0.dispatchEvent(new Event('input', { bubbles: true }));
  a0.blur();
  // ↑ 找回改过的话
  const ask = document.querySelector('.ar-bar .ar-ask');
  ask.focus();
  ask.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  out.recall = ask.value;
  ask.value = ''; ask.dispatchEvent(new Event('input', { bubbles: true }));
  // 5) 出错：红字，那句放回框里
  window.__trReply = async () => ({ error: '服务器暂时连不上，请稍后再试', kind: 'network', detail: 'HTTP 502' });
  window.__type('.ar-bar .ar-ask', '加一句可以开发票');
  window.__btn('改一版').click();
  await window.__wait(100);
  out.err = { msg: window.__msg(), ask: document.querySelector('.ar-bar .ar-ask').value, vers: window.__vers().length, pend: !!document.querySelector('.ar-pend') };
  // 服务器说额度用完：黄字，不是红字
  const askE = document.querySelector('.ar-bar .ar-ask'); askE.value = ''; askE.dispatchEvent(new Event('input', { bubbles: true }));
  window.__trReply = async () => ({ error: '本月额度用完了，请找管理员', kind: 'quota' });
  window.__btn('短一点').click();
  await window.__wait(100);
  out.quota = { msg: window.__msg(), ask: document.querySelector('.ar-bar .ar-ask').value };
  // 主进程记下用完了（aiOver）：黄字，不能再写，能放；主进程再问到有额度就恢复
  // 推来的时候正在改回复（焦点在回复框）：先不画；离开框以后不用再推也画上
  window.__trReply = null;
  const rb = document.querySelector('.ar-reply');
  rb.focus();
  window.__push({ aiOver: true });
  await window.__wait(100);
  out.overTyping = { msg: window.__msg(), same: document.querySelector('.ar-reply') === rb };
  rb.blur();
  await window.__wait(100);
  out.over = { msg: window.__msg(), off: ['换个说法', '改一版'].map((t) => window.__btn(t).disabled), ask: document.querySelector('.ar-bar .ar-ask').disabled, insert: window.__btn('放进输入框').disabled };
  const rb2 = document.querySelector('.ar-reply');
  rb2.focus();
  window.__push({ aiOver: false });
  await window.__wait(100);
  rb2.blur();
  await window.__wait(100);
  out.back2 = { msg: window.__msg(), off: ['换个说法', '改一版'].map((t) => window.__btn(t).disabled) };
  // 某家服务余额不足（也是 quota，但不是这个月额度用完，主进程不记 aiOver）：黄字留着，推来新状态也不消失
  window.__trReply = async () => ({ error: 'DeepSeek余额不足，请找管理员', kind: 'quota' });
  window.__btn('短一点').click();
  await window.__wait(100);
  window.__push({ aiCtx: { note: true, phrases: 5 } });
  await window.__wait(100);
  out.noBalance = { msg: window.__msg(), off: window.__btn('换个说法').disabled };
  window.__trReply = null;
  // 6) 改的时候换了对话
  document.querySelectorAll('.ar-ver')[0].click(); // 第 3 版（最新的在最上面）
  await window.__wait(50);
  const ask2 = document.querySelector('.ar-bar .ar-ask'); ask2.value = ''; ask2.dispatchEvent(new Event('input', { bubbles: true }));
  window.__type('.ar-bar .ar-ask', '正式一点');
  window.__btn('改一版').click();
  await window.__wait(50);
  const cancels = window.__replyCancels || 0;
  const late = window.__replyDone;
  window.__aiDrafts = [];
  window.__panelTabs = [];
  window.__push({ title: 'Lukas Becker', chatKey: 'bbbbbbbbbbbbbbbb', target: '德语', autoTarget: '德语', aiDraft: null });
  await window.__wait(100);
  late({ reply: 'LATE', zh: '晚到的' });
  await window.__wait(400);
  out.switched = { cancels: (window.__replyCancels || 0) - cancels, tab: window.__asked(), saved: (window.__aiDrafts || []).filter((x) => x.chat === 'aaaaaaaaaaaaaaaa').pop(), late: (window.__aiDrafts || []).some((x) => x.d && JSON.stringify(x.d).includes('LATE')) };
  // 回到 Emma：主进程给存的那份，那句还在框里
  window.__tab('ai');
  window.__push({ title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', target: '英语', autoTarget: '英语', aiDraft: out.switched.saved.d });
  await window.__wait(100);
  out.back = { vers: window.__vers(), ask: document.querySelector('.ar-bar .ar-ask').value };
  // 7) 放进输入框：第 3 版没填的空位先填上
  document.querySelector('.ar-gap').click();
  const box3 = document.querySelector('.ar-reply');
  box3.setRangeText('25 USD', box3.selectionStart, box3.selectionEnd, 'end');
  box3.dispatchEvent(new Event('input', { bubbles: true }));
  window.__inserted = [];
  window.__insertResult = 'ok';
  document.querySelector('.ar-reply').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  await window.__wait(450);
  out.inserted = { text: window.__inserted, saved: window.__last(), still: !!document.querySelector('.ar-reply') };
  // 清空：马上空，能撤销
  window.__btn('清空').click();
  await window.__wait(400);
  out.cleared = { idle: !!document.querySelector('.ar-gist'), saved: window.__last(), undo: document.querySelector('.undo') ? document.querySelector('.undo-text').textContent : null };
  document.querySelector('.undo-btn').click();
  await window.__wait(400);
  out.undone = { vers: window.__vers().length, saved: window.__last() && window.__last().d && window.__last().d.versions.length };
  // 8) 两个选择
  window.__aiPrefs = [];
  const keep = document.querySelector('.ar-head select');
  keep.value = '3'; keep.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__wait(400);
  out.keep = { prefs: window.__aiPrefs.slice(), vers: window.__vers().length, label: keep.options[keep.selectedIndex] && document.querySelector('.ar-head select').selectedOptions[0].textContent };
  // 9) 排版：AI 回复页签上看翻译有 99+ 角标；翻译页上有自动翻译开关
  window.__tab('ai');
  const it = (i) => ({ h: `h${i}`, text: `Message ${i}`, t: '10:01', state: 'done', tr: `第 ${i} 条` });
  window.__push({ inline: false, items: [it(0)], title: 'Lukas Becker', chatKey: 'bbbbbbbbbbbbbbbb', aiDraft: null });
  await window.__wait(100);
  window.__push({ items: Array.from({ length: 121 }, (_, i) => it(i)) });
  await window.__wait(200);
  out.badge = document.querySelector('.tb-badge') ? document.querySelector('.tb-badge').textContent : null;
  out.layBadge = window.__layout();
  // 服务器关了这项：回到翻译
  window.__panelTabs = [];
  window.__push({ aiReply: false });
  await window.__wait(200);
  out.capGone = { tab: window.__asked(), tabs: window.__tabs() };
  // 客户写中文：回复大半是汉字（不算待填），或中文意思去掉首尾空白后和回复一样，就不再列「中文意思」
  window.__tab('ai');
  const one = (reply, zh, chat) => ({ title: 'Lukas Becker', chatKey: chat, aiReply: true, items: [], inline: true, aiDraft: { versions: [{ n: 1, reply, zh, by: '', edited: false }], cur: 1, asks: [], ask: '' } });
  const zhBox = async (reply, zh, chat) => { window.__push(one(reply, zh, chat)); await window.__wait(150); return !!document.querySelector('.ar-zhbox'); };
  out.zhDup = [
    await zhBox('您好，每盒 5 美金，起订 100 盒，运费【运费】。', '您好，每盒 5 美金，起订 100 盒，运费【运费】。 ', 'cccccccccccccccc'),
    await zhBox('好的 Lukas，每盒 5 美金，起订 100 盒，【交期】发货', '好的，Lukas，每盒 5 美金，最少 100 盒，【交期】后发货', 'dddddddddddddddd'),
    await zhBox('Hallo Lukas, 5 USD pro Schale, 【交期】.', '你好 Lukas，每盒 5 美金，【交期】。', 'eeeeeeeeeeeeeeee'),
  ];
  // 新开的空对话（还认不出是哪个，chatKey 是空的）里起草：认出来时还是这个人才归到它，换了人不带过去
  const draftIn = async (title, reply) => {
    window.__push({ title, chatKey: '', aiDraft: null, items: [] });
    await window.__wait(100);
    window.__type('.ar-gist', '报价');
    window.__btn('起草回复').click();
    await window.__wait(50);
    window.__replyDone({ reply, zh: '你好' });
    await window.__wait(100);
  };
  const saved = (chat) => (window.__aiDrafts || []).filter((x) => x.chat === chat && x.d);
  window.__aiDrafts = [];
  await draftIn('Emma Wilson', 'Hi Emma, from the new chat.');
  window.__push({ title: 'Lukas Becker', chatKey: 'ffffffffffffffff', aiDraft: null });
  await window.__wait(450);
  out.otherChat = { reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null, gist: !!document.querySelector('.ar-gist'), saved: saved('ffffffffffffffff').length };
  await draftIn('Emma Wilson', 'Hi Emma, from the new chat.');
  window.__push({ title: 'Emma Wilson', chatKey: '9999999999999999', aiDraft: null });
  await window.__wait(450);
  out.sameChat = { reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null, saved: saved('9999999999999999').map((x) => x.d.versions[0].reply) };
  // 两个都是还认不出的空对话，换了人：不带过去
  await draftIn('Emma Wilson', 'Hi Emma, again.');
  window.__push({ title: 'Lukas Becker', chatKey: '', aiDraft: null });
  await window.__wait(150);
  out.otherEmpty = { reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null, gist: document.querySelector('.ar-gist') ? document.querySelector('.ar-gist').value : null };
  return out;
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  await w.webContents.executeJavaScript(`(${helpers})()`);
  const r = await w.webContents.executeJavaScript(`(${run})()`);
  // 11) 真鼠标：写着要点时主进程推来新状态（先不画），按住「起草回复」100ms 再松开，要真的起草一次（按下时不能重画把按钮换掉）；
  //     Tab 到按钮上焦点也留在按钮上
  const wc = w.webContents;
  const prep = () => wc.executeJavaScript(`(async () => {
    window.__push({ title: 'Emma Wilson', chatKey: '7777777777777777', aiDraft: null, aiReply: true, aiOver: false, items: [] });
    await window.__wait(150);
    window.__replyCalls = [];
    window.__trReply = async () => ({ error: '已取消', kind: 'cancel' });
    const g = document.querySelector('.ar-gist'); g.value = ''; g.dispatchEvent(new Event('input', { bubbles: true }));
    window.__type('.ar-gist', '报价');
    window.__push({ aiCtx: { note: false, phrases: 9 } });
    await window.__wait(100);
    const b = window.__btn('起草回复').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  })()`);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const clicks = [];
  for (let i = 0; i < 2; i++) {
    const p = await prep();
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
    wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(100);
    wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(200);
    clicks.push(await wc.executeJavaScript('(window.__replyCalls || []).length'));
  }
  await prep();
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
  await sleep(150);
  const tabbed = await wc.executeJavaScript(`(() => { const a = document.activeElement; return a && a.tagName === 'BUTTON' ? a.textContent.trim() : (a && a.tagName); })()`);
  const j = (x) => JSON.stringify(x);
  assert.deepStrictEqual(r.noCap.tabs, ['客户资料', '话术', '翻译'], j(r.noCap));
  assert(!r.noCap.oldBtn && r.noCap.head === '回复', `翻译页没有 AI 回复按钮 ${j(r.noCap)}`);
  assert.deepStrictEqual(r.cap, ['客户资料', '话术', '翻译', 'AI 回复']);
  assert.deepStrictEqual(r.idle, { kv: ['对话', '备注', '话术', '回复用'], msgsSel: '20', gist: true, prim: 'btn primary', placeholder: false }, j(r.idle));
  assert.deepStrictEqual(r.typing, { same: true, value: '报价 5 美金', focus: true, kv: ['对话', '备注', '话术', '回复用'] }, `写字时不重画 ${j(r.typing)}`);
  assert.deepStrictEqual(r.typedLater, { redrawn: true, value: '报价 5 美金', kv: ['对话', '话术', '回复用'] }, `写完再画 ${j(r.typedLater)}`);
  assert.deepStrictEqual(r.typing2, { same: true, value: '加', focus: true }, `起草后写字时不重画 ${j(r.typing2)}`);
  assert.deepStrictEqual(r.call1, { accountId: 'a1', chatKey: 'aaaaaaaaaaaaaaaa', gist: '报价 5 美金，起订 100', target: '英语' }, j(r.call1));
  assert.deepStrictEqual(r.drafting, { btn: true, ro: true, prim: 0 }, j(r.drafting));
  assert.deepStrictEqual(r.cancelled, { n: 1, gist: '报价 5 美金，起订 100', prim: true, msg: null }, j(r.cancelled));
  assert.deepStrictEqual(r.drafted.gaps, ['【交期】', '【运费】']);
  assert.deepStrictEqual(r.drafted.vers, ['1:报价 5 美金，起订 100*'], j(r.drafted));
  assert.strictEqual(r.drafted.ask, '', '起草后底部框是空的（要点进了第 1 版）');
  assert(r.drafted.saved && r.drafted.saved.d.versions.length === 1 && r.drafted.saved.d.versions[0].by === '报价 5 美金，起订 100', `起草后存下 ${j(r.drafted.saved)}`);
  assert.strictEqual(r.picked, '【交期】', '点空位选中它');
  assert.strictEqual(r.filled.zh, '你好 Emma，每盒 5 美金，起订 100。发货要5-7 days，运费是【运费】。', j(r.filled));
  assert.deepStrictEqual(r.filled.gaps, ['【运费】']);
  assert.strictEqual(r.filled.edited, false, '填空位不算手动修改');
  assert.strictEqual(r.filled.saved.edited, false);
  assert.deepStrictEqual(r.blocked, { inserted: 0, sel: '【运费】', msg: null, focus: true }, `有空位：不放，不报红，选中空位 ${j(r.blocked)}`);
  assert.deepStrictEqual(r.call2, { accountId: 'a1', chatKey: 'aaaaaaaaaaaaaaaa', gist: '', target: '英语', draft: 'Hi Emma, 5 USD per tray, MOQ 100. Shipping takes 5-7 days, freight is 【运费】.', ask: '语气热情一点' }, j(r.call2));
  assert.deepStrictEqual(r.refining, { pend: '语气热情一点', spin: true, ro: true, off: [true, true, true, true, true], askOff: true, ask: '' }, j(r.refining));
  assert.strictEqual(r.call3.ask, '换一种说法重写，意思和数字不变', '换个说法发的话');
  assert.deepStrictEqual(r.three.vers, ['3:换个说法*', '2:语气热情一点', '1:报价 5 美金，起订 100'], j(r.three));
  assert.deepStrictEqual(r.second.vers, ['3:换个说法', '2:语气热情一点*', '1:报价 5 美金，起订 100'], j(r.second));
  assert(r.second.reply.startsWith('Hi Emma, so glad') && r.second.current === 'true');
  assert.strictEqual(r.recall, '语气热情一点', '↑ 找回改过的话');
  assert.deepStrictEqual(r.err, { msg: { text: '服务器暂时连不上，请稍后再试', bad: true, warn: false }, ask: '加一句可以开发票', vers: 3, pend: false }, j(r.err));
  assert.deepStrictEqual(r.quota, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, ask: '' }, `额度用完是黄字，快捷按钮的话不放回框里 ${j(r.quota)}`);
  assert.deepStrictEqual(r.over, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, off: [true, true], ask: true, insert: false }, j(r.over));
  assert.deepStrictEqual(r.overTyping, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, same: true }, `写字时先不画（黄字是上一次的） ${j(r.overTyping)}`);
  assert.deepStrictEqual(r.back2, { msg: null, off: [false, false] }, `有额度了就恢复（写字时推来的，离开框后画上） ${j(r.back2)}`);
  assert.deepStrictEqual(r.noBalance, { msg: { text: 'DeepSeek余额不足，请找管理员', bad: false, warn: true }, off: false }, `余额不足的黄字留着 ${j(r.noBalance)}`);
  assert.strictEqual(r.switched.cancels, 1, '换对话：取消正在写的');
  assert.strictEqual(r.switched.tab, 'translate', '换对话回到翻译页');
  assert(r.switched.saved && r.switched.saved.d.ask === '正式一点' && r.switched.saved.d.versions.length === 3, `那句留给那个对话 ${j(r.switched.saved)}`);
  assert.strictEqual(r.switched.late, false, '晚到的结果不要');
  assert.deepStrictEqual(r.back, { vers: ['3:换个说法*', '2:语气热情一点', '1:报价 5 美金，起订 100'], ask: '正式一点' }, j(r.back));
  assert.deepStrictEqual(r.inserted.text, ['Hello Emma! It is 5 USD a tray (100 minimum), ships in 5-7 days, freight 25 USD.'], j(r.inserted));
  assert.deepStrictEqual([r.inserted.saved.chat, r.inserted.saved.d], ['aaaaaaaaaaaaaaaa', null], '放进去以后删掉存的');
  assert(r.inserted.still, '这次还留在页上');
  assert.deepStrictEqual(r.cleared, { idle: true, saved: r.cleared.saved, undo: '已清空' }, j(r.cleared));
  assert.strictEqual(r.cleared.saved.d, null, '清空删掉存的');
  assert.deepStrictEqual(r.undone, { vers: 3, saved: 3 }, `撤销拿回来 ${j(r.undone)}`);
  assert.deepStrictEqual(r.keep, { prefs: [{ keep: 3 }], vers: 3, label: '留 3 版' }, j(r.keep));
  assert.strictEqual(r.badge, '99+');
  assert.deepStrictEqual(r.capGone, { tab: 'translate', tabs: ['客户资料', '话术', '翻译'] }, j(r.capGone));
  assert.deepStrictEqual(r.zhDup, [false, false, true], `中文回复不重复列中文意思 ${j(r.zhDup)}`);
  assert.deepStrictEqual(r.otherChat, { reply: null, gist: true, saved: 0 }, `空对话里写的不归到别人的对话 ${j(r.otherChat)}`);
  assert.deepStrictEqual(r.sameChat, { reply: 'Hi Emma, from the new chat.', saved: ['Hi Emma, from the new chat.'] }, `同一个对话认出来了：留着、存下 ${j(r.sameChat)}`);
  assert.deepStrictEqual(r.otherEmpty, { reply: null, gist: '' }, `换到另一个人的空对话：不带过去 ${j(r.otherEmpty)}`);
  assert.deepStrictEqual(clicks, [1, 1], `按住再松开起草回复：各起草一次 ${j(clicks)}`);
  assert.strictEqual(tabbed, '起草回复', `Tab 到按钮：焦点留在按钮上 ${j(tabbed)}`);
  for (const [name, l] of [['翻译页（自动翻译开关）', r.layTr], ['还没起草', r.layIdle], ['起草好', r.layDrafted], ['99+ 角标', r.layBadge]]) {
    assert.strictEqual(l.pw, 350, `${name} ${j(l)}`);
    assert(l.fits, `${name}：标签栏放不下 ${j(l)}`);
    assert.deepStrictEqual(l.wrapped, [], `${name}：字被挤成几行 ${j(l)}`);
    assert(l.prim === 1 && l.primIn, `${name}：主按钮 ${j(l)}`);
  }
  if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, 'dock-ai.png'), (await w.webContents.capturePage()).toPNG());
  assert.deepStrictEqual(errs, [], '页面没有报错');
  process.stderr.write(`AI 回复页自检通过（标签栏要 ${r.layTr.need}px / ${r.layBadge.need}px，工作台 350px）\n`);
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
