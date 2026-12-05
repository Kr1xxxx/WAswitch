// 工作台「AI 回复」页自检（src/shell/ai-reply.js）：真的 shell 页面 + 假的主进程（fixtures/dock-fake-preload.js）。
// 2026-12-05 改成对话（「就跟咱们对话一样」）：我的气泡在右、AI 的在左，新的在下面；AI 每轮回一版回复或用中文回答问题。
// 1) 服务器没说支持（aiReply 不是 true）：没有这一页，正在看时回到翻译；翻译页没有「AI 回复」按钮了；
// 2) 还没说过：对话区是客户刚说的几句（aiCtx.last，最多 3 句；我最后说的就什么都不列），要点框、唯一的深色按钮「起草回复」（发送的位置）；
//    输入卡片最下面一行「读最近 N 条」「留 N 轮」；起草发 turns: []、要点；正在写时有转圈气泡，能取消；
// 3) 第一版：我的气泡 + 选中的一版（回复、中文意思，空位在回复里标黄），主按钮「填交期」选中空位，光标落进空位里也整个选中；
//    填完换进中文意思，不算手动修改，按钮变成「放进输入框」；有空位时 Ctrl+Enter 和按钮一样只选中空位（不放、不报红）；黄底那层的字和回复框一模一样；
// 4) 接着说：自己写的、快捷按钮（气泡上显示按钮的字）都发以前几轮、选中的那一版和这一句；等的时候按钮都灰；新的一版自动选中；
//    点旧的一版选它（aria-current），放进输入框放的是它；问问题：AI 用中文回答，回答的气泡没有放进输入框，选中的那一版不变；
//    在框里写字时主进程推来新状态，框不换、字不丢；↑ 找回自己说过的话；
// 5) 出错：红字写在对话最后，自己写的那句放回框里；额度用完：黄字写在输入卡片里，不能再说，已有的照样能放，主进程说有额度了就恢复；
// 6) 写的时候换了对话：取消、结果不要、那句留给那个对话，回到翻译页；7) 放进输入框后删掉存的；清空能撤销；
// 8) 两个选择一直在输入卡片最下面：起草后改成读 40 条、留 3 轮，发给主进程，留的轮数改少马上删；
// 9) 900×600、工作台 350px：三个页签加自动翻译开关、99+ 角标都放得下；中文不折行、不被截；主按钮只有一个、在选中的一版下面；
//    选中那一版下面的一行和输入卡片最下面一行都不折行、不被截；输入卡片钉在底下；新的一轮、选中的白纸看得见；一页只有一个深色按钮，发送永远不是深色；
// 10) 客户写中文：回复大半是汉字时不再列「中文意思」；还认不出的空对话里写的（包括正在写的第一版），认出来时还是这个人才归到它；
// 11) 真鼠标按住按钮时有推迟的重画：点一次起草一次；Tab 到按钮焦点不丢。
// 2026-12-05 方向 A「一条对话」：只有选中的一版下面有主按钮（选旧的一版先点它的字）；回答下面没有按钮；
// 输入卡片里的发送按钮框里空着是灰的，写的时候变成停止（取消）；还没有一版时发送的位置是「起草回复」，框里空着也能起草。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-ai.js（SHOT_DIR 设了就存截图）
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const R1 = 'Hi Emma, the 0.07 D curl trays are 5 USD each and the MOQ is 100 trays. Shipping takes 【交期】, freight is 【运费】.';
const Z1 = '你好 Emma，0.07 D 卷的盒子每盒 5 美金，起订 100 盒。发货要【交期】，运费是【运费】。';
// 客户在我最后一条之后说的（主进程的 aiCtx.last，从旧到新）：页上只列最后 3 句
const QUOTES = ['Hi! I run a lash studio in Manchester.', 'How much are the 0.07 D curl trays? And what is your MOQ?', 'Could you also tell me how long shipping takes?', 'Thanks a lot!'];

const helpers = () => {
  window.__base = (over) => ({ seq: 0, accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: true,
    items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: 'Cloud', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true, aiReply: true, aiOver: false,
    aiDraft: null, aiCtx: { last: window.__QUOTES }, aiPrefs: { msgs: 20, keep: 5 }, ...over });
  window.__n = 0;
  window.__over = {};
  window.__push = (over) => { window.__n += 1; Object.assign(window.__over, over); const d = window.__base({ seq: window.__n, ...window.__over }); window.__dock = d; window.__cbs.dock(JSON.parse(JSON.stringify(d))); };
  window.__st = { accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'ai', platform: 'linux', collapsed: false };
  window.__tab = (t) => { window.__st.panelTab = t; window.__cbs.state({ ...window.__st }); };
  // 界面要求换页记在 window.__panelTabs（假的主进程不换页，要换由自检调 __tab）
  window.__asked = () => { const a = window.__panelTabs || []; return a.length ? a[a.length - 1] : null; };
  window.__wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__type = (sel, str) => { const el = document.querySelector(sel); el.focus(); for (const c of str) { el.value += c; el.dispatchEvent(new Event('input', { bubbles: true })); } };
  window.__clear = (sel) => { const el = document.querySelector(sel); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); };
  // 按字找按钮；只有图标的（发送、停止、复制）按 aria-label 找
  window.__btn = (text) => [...document.querySelectorAll('#panel button')].find((x) => x.textContent.trim() === text || (!x.textContent.trim() && x.getAttribute('aria-label') === text));
  // 每一版下面的「放进输入框」：[{ cls: primary/quiet, sel: 这一版选中了吗 }]
  // 每一版下面的主按钮：[null = 没有 / fill（有空位，「填…」）/ primary（放进输入框）]，* = 这一版选中了
  window.__puts = () => [...document.querySelectorAll('.ar-talk .ar-draft')].map((d) => { const b = d.querySelector('.ar-put'); return b ? `${b.classList.contains('fill') ? 'fill' : b.classList.contains('primary') ? 'primary' : '?'}${d.classList.contains('on') ? '*' : ''}` : null; });
  window.__put = () => { const b = document.querySelector('.ar-b.on .ar-put'); return b ? b.textContent : null; };
  // 回复里标黄的空位（回复框下面那层的 mark）；那层的字和回复框一样
  // 黄底一个空位一块（折到两行的是两块，按 data-i 算一个）
  window.__marks = () => { const seen = new Set(); return [...document.querySelectorAll('.ar-b.on .ar-mark')].filter((x) => !seen.has(x.dataset.i) && seen.add(x.dataset.i)).map((x) => x.dataset.gap); };
  window.__mirrorSame = () => { const m = document.querySelector('.ar-b.on .ar-mirror'); const b = document.querySelector('.ar-reply'); return !!m && m.textContent === b.value; };
  window.__quotes = () => [...document.querySelectorAll('.ar-talk .ar-q')].map((x) => x.textContent);
  // 看起来是深色的按钮（底色够深、不透明）
  window.__isDark = (el) => { const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g).map(Number); const a = m.length > 3 ? m[3] : 1; return a > 0.5 && (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255 < 0.3; };
  window.__darks = () => [...document.querySelectorAll('#panel button')].filter((el) => el.offsetParent && window.__isDark(el)).map((el) => el.textContent.trim() || el.getAttribute('aria-label'));
  window.__tabs = () => [...document.querySelectorAll('.tb-tab')].map((x) => x.firstChild.textContent);
  // 出错、余额不足、放进去以后的那句话写在对话最后（.ar-note）；额度用完写在输入卡片里（.ar-over，黄字）
  window.__msg = () => { const m = document.querySelector('.ar-note, .ar-over'); return m ? { text: m.firstChild.textContent, bad: m.classList.contains('bad'), warn: m.classList.contains('warn') || m.classList.contains('ar-over') } : null; };
  // 对话里的气泡：me:字 / draft:回复开头（* = 选中）/ answer:字 / pend
  window.__bubbles = () => [...document.querySelectorAll('.ar-talk .ar-b')].map((b) => {
    if (b.classList.contains('ar-me')) return `me:${b.textContent}`;
    if (b.classList.contains('ar-pend')) return 'pend';
    if (b.classList.contains('ar-answer')) return `answer:${b.textContent}`;
    const t = b.querySelector('.ar-reply') ? b.querySelector('.ar-reply').value : b.querySelector('.ar-pick').textContent;
    return `draft:${t.slice(0, 12)}${b.classList.contains('on') ? '*' : ''}`;
  });
  window.__prefs = () => [...document.querySelectorAll('.ar-foot select')].map((x) => ({ value: x.value, text: x.selectedOptions[0].textContent, shown: !!x.offsetParent }));
  window.__last = () => { const a = window.__aiDrafts || []; return a.length ? a[a.length - 1] : null; };
  // 900×600 下的排版：标签栏放不放得下、中文有没有被挤成几行或截掉、主按钮几个、在不在工作台里、输入框钉在底下、最新的一句看不看得见；
  // 选中那一版下面的一行、输入卡片最下面一行：一行放下（每个按钮的顶边一样）、不超出它那一行；选中的白纸和输入卡片看不看得见
  window.__layout = () => {
    const tabs = document.querySelector('.wb-tabs');
    const panel = document.querySelector('#panel').getBoundingClientRect();
    const prim = [...document.querySelectorAll('#panel .btn.primary')];
    const one = (el) => { const r = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(el).lineHeight) || 21; return r.height < lh * 1.9 || el.classList.contains('tb-tab'); };
    const labels = [...document.querySelectorAll('#panel .tb-tab, #panel button, #panel .dk-label, #panel dt, #panel select')].filter((el) => el.offsetParent && !el.classList.contains('ar-pick'));
    const clipped = [...document.querySelectorAll('#panel button, #panel select, #panel .dk-label')].filter((el) => el.offsetParent && !el.classList.contains('ar-pick') && el.scrollWidth > el.clientWidth + 1);
    const tabWrap = [...document.querySelectorAll('.tb-tab')].filter((el) => el.scrollWidth > el.clientWidth + 0.5 || el.getBoundingClientRect().height > 44);
    const bar = document.querySelector('.ar-box');
    const talk = document.querySelector('.ar-talk');
    const puts = [...document.querySelectorAll('#panel .ar-put')].filter((el) => el.offsetParent);
    // 一行里的东西：都在同一行（中线差不到 2px）、不超出这一行的左右（行首行尾的按钮往外伸 6–8px 放悬停底色，字对齐）
    const row = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const xs = [...el.children].filter((c) => c.offsetParent && c.getBoundingClientRect().width > 0).map((c) => c.getBoundingClientRect()); const mid = (x) => x.top + x.height / 2;
      return xs.every((x) => Math.abs(mid(x) - mid(xs[0])) < 2 && x.left >= r.left - 0.5 && x.right <= r.right + 6.5 && x.right <= panel.right - 8) && r.right <= panel.right + 0.5; };
    const on = document.querySelector('.ar-b.on');
    const seen = (el) => { if (!el || !talk) return null; const r = el.getBoundingClientRect(); return r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1; };
    const lastB = talk && [...talk.querySelectorAll('.ar-b')].pop();
    const tr = talk && talk.getBoundingClientRect();
    const lr = lastB && lastB.getBoundingClientRect();
    return {
      pw: Math.round(panel.width), fits: tabs.scrollWidth <= tabs.clientWidth, need: Math.ceil([...tabs.children].filter((c) => !c.classList.contains('grow')).reduce((a, c) => a + c.getBoundingClientRect().width, 0) + 2 * (tabs.children.length - 1) + 10),
      wrapped: [...labels.filter((el) => !one(el)), ...tabWrap].map((el) => el.textContent.trim()),
      clipped: clipped.map((el) => el.textContent.trim()),
      // 主按钮是最新那一版的「放进输入框」
      primNewest: prim.length === 1 && !!talk && prim[0].closest('.ar-draft') === [...talk.querySelectorAll('.ar-draft')].pop(),
      prim: prim.length, primIn: prim.every((x) => { const r = x.getBoundingClientRect(); return r.right <= panel.right + 0.5 && r.bottom <= panel.bottom + 0.5 && r.left >= panel.left; }),
      pinned: bar ? Math.abs(bar.getBoundingClientRect().bottom + 12 - panel.bottom) <= 1 : null,
      lastSeen: lastB ? lr.bottom <= tr.bottom + 1 && lr.top >= tr.top - 1 : null,
      put: puts.length, putIn: puts.every((x) => { const r = x.getBoundingClientRect(); return r.right <= panel.right + 0.5 && r.bottom <= panel.bottom + 0.5 && r.left >= panel.left; }), putSel: puts.every((x) => x.closest('.ar-b') === on),
      acts: row(document.querySelector('.ar-b.on .ar-acts')), foot: row(document.querySelector('.ar-foot')),
      sheetSeen: seen(on), boxSeen: bar ? (() => { const r = bar.getBoundingClientRect(); return r.top >= panel.top && r.bottom <= panel.bottom + 0.5 && r.height > 40; })() : null,
      darks: window.__darks && window.__darks(),
    };
  };
};

const run = async () => {
  const R1 = window.__R1;
  const Z1 = window.__Z1;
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
  // 2) 还没说过：客户刚说的几句（最多 3 句）
  const go = () => document.querySelector('.ar-send.go');
  out.idle = { prefs: window.__prefs(), labels: document.querySelectorAll('.ar-box .dk-label, .ar-head').length, quotes: window.__quotes(), gist: !!document.querySelector('.ar-gist'), go: go() && go().textContent, goOn: go() && !go().disabled, send: !!window.__btn('发给 AI'), clear: !!window.__btn('清空'), placeholder: [...document.querySelectorAll('#panel textarea')].some((x) => x.placeholder), darks: window.__darks() };
  out.layIdle = window.__layout();
  // 正在写要点时主进程推来新状态（客户又说了一句）：框不换、字不丢、焦点还在；写完离开再画
  const g0 = document.querySelector('.ar-gist');
  window.__type('.ar-gist', '报价 5 美金');
  window.__push({ aiCtx: { last: [...window.__QUOTES, 'Thanks!'] } });
  await window.__wait(100);
  out.typing = { go: go() && !go().disabled, same: document.querySelector('.ar-gist') === g0, value: g0.value, focus: document.activeElement === g0, quotes: window.__quotes().length };
  // 还没有一版、框里写了字：深色的只有「起草回复」一个
  out.onePrimary = { darks: window.__darks() };
  // 中文意思里的空位：只有 1–20 个字、不跨行的【…】整块换行（两个有效空位中间夹着无效的【…】【…】也不包）；20 个字的空位在 350px 里不会横向滚动
  const zhIn = `a【${'x'.repeat(30)}】b【交\n期】c【交期】【${'y'.repeat(30)}】【交\n期】【${'一二三四五六七八九十'.repeat(2)}】`;
  const probe = h('div', { class: 'ar-b ar-ai ar-draft on' }, h('div', { class: 'ar-body' }, h('div', { class: 'ar-zh' }, arZhText(zhIn))));
  document.querySelector('.ar-talk').append(probe);
  const tokBox = probe.querySelector('.ar-zh');
  out.zhTok = { toks: [...probe.querySelectorAll('.ar-tok')].map((x) => x.textContent), text: tokBox.textContent === zhIn, noScroll: tokBox.scrollWidth <= tokBox.clientWidth };
  probe.remove();
  g0.blur(); // 不再推：离开框时自己补画
  await window.__wait(100);
  out.typedLater = { redrawn: document.querySelector('.ar-gist') !== g0, value: document.querySelector('.ar-gist').value, quotes: window.__quotes() };
  // 我最后说的（aiCtx.last 是空的）：对话区什么都不列，只有输入卡片
  window.__push({ aiCtx: { last: [] } });
  await window.__wait(100);
  out.spokeLast = { quotes: window.__quotes().length, talk: document.querySelector('.ar-talk').children.length, box: !!document.querySelector('.ar-box .ar-gist') };
  window.__push({ aiCtx: { last: window.__QUOTES } });
  await window.__wait(100);
  window.__type('.ar-gist', '，起订 100');
  window.__btn('起草回复').click();
  await window.__wait(50);
  out.call1 = window.__replyCalls[0];
  out.drafting = { stop: !!document.querySelector('.ar-box .ar-send.stop'), send: !!window.__btn('发给 AI'), bubbles: window.__bubbles(), spin: !!document.querySelector('.ar-pend .mb-spin'), ro: document.querySelector('.ar-gist').readOnly, prim: !window.__btn('起草回复'), darks: window.__darks() };
  window.__btn('取消').click();
  await window.__wait(50);
  out.cancelled = { n: window.__replyCancels || 0, gist: document.querySelector('.ar-gist').value, prim: !!window.__btn('起草回复'), msg: window.__msg(), bubbles: window.__bubbles() };
  // 3) 第一版：答客户最后两句，有两处待填
  window.__btn('起草回复').click();
  await window.__wait(50);
  window.__replyDone({ reply: R1, zh: Z1 });
  await window.__wait(450);
  out.drafted = { bubbles: window.__bubbles(), cur: document.querySelector('.ar-b.on').getAttribute('aria-current'), gaps: window.__marks(), put: window.__put(), puts: window.__puts(), zh: document.querySelector('.ar-b.on .ar-zh').textContent, zhToks: [...document.querySelectorAll('.ar-b.on .ar-zh .ar-tok')].map((x) => x.textContent), ask: document.querySelector('.ar-box .ar-ask').value, saved: window.__last(), prefs: window.__prefs(), clear: !!window.__btn('清空'), same: window.__mirrorSame(), tag: document.querySelectorAll('.ar-tag, .ar-gaps').length, darks: window.__darks() };
  out.layDrafted = window.__layout();
  // 光标落进第二个空位的中间（点一下、方向键）：整个空位选中；落在空位外面不动
  const box = document.querySelector('.ar-reply');
  const caret = (at, ev) => { box.focus(); box.setSelectionRange(at, at); box.dispatchEvent(ev); return box.value.slice(box.selectionStart, box.selectionEnd); };
  const fr = R1.indexOf('【运费】');
  out.caret = [caret(fr + 2, new MouseEvent('mouseup', { bubbles: true })), caret(fr - 3, new MouseEvent('mouseup', { bubbles: true })), caret(fr + 1, new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true })), caret(fr, new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })), caret(fr + 4, new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true })),
    caret(fr + 2, new KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true })), caret(fr + 2, new KeyboardEvent('keyup', { key: 'ArrowRight', isComposing: true, bubbles: true }))];
  // 按着 Shift 往空位里扩选：不抢成整个空位
  box.setSelectionRange(fr - 2, fr + 2);
  box.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
  out.caretShift = box.value.slice(box.selectionStart, box.selectionEnd);
  box.blur();
  await window.__wait(50);
  // 点「填交期」：选中第一个空位；填上后离开，中文意思跟着换，不算手动修改；按钮变成「填运费」
  window.__btn('填交期').click();
  const box1 = document.querySelector('.ar-reply');
  out.picked = { sel: box1.value.slice(box1.selectionStart, box1.selectionEnd), same: box1 === box };
  // 一个字一个字地填（中文、英文都有）：黄底那层的字一直和回复框一样
  box1.setRangeText('', box1.selectionStart, box1.selectionEnd, 'end');
  box1.dispatchEvent(new Event('input', { bubbles: true }));
  const mirrorSame = [];
  for (const c of '5-7 days') { box1.setRangeText(c, box1.selectionStart, box1.selectionEnd, 'end'); box1.dispatchEvent(new Event('input', { bubbles: true })); mirrorSame.push(window.__mirrorSame()); }
  out.mirror = { same: mirrorSame.every(Boolean), n: mirrorSame.length };
  box1.blur();
  await window.__wait(400);
  out.filled = { zh: document.querySelector('.ar-b.on .ar-zh').textContent, gaps: window.__marks(), put: window.__put(), saved: window.__last().d.turns[1], tag: document.querySelectorAll('.ar-tag').length };
  // 还有空位：Ctrl+Enter 和「填运费」一样，不放、不报红，选中那个空位
  window.__inserted = [];
  box1.focus();
  box1.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  await window.__wait(50);
  out.blockedKey = { inserted: window.__inserted.length, sel: box1.value.slice(box1.selectionStart, box1.selectionEnd) };
  box1.blur();
  window.__btn('填运费').click();
  await window.__wait(50);
  out.blocked = { inserted: window.__inserted.length, sel: box1.value.slice(box1.selectionStart, box1.selectionEnd), msg: window.__msg(), focus: document.activeElement === box1 };
  // 4) 接着说：框里空着「发给 AI」是灰的，写了字才亮；自己写一句
  const sendOff = () => window.__btn('发给 AI').disabled;
  out.blankSend = [sendOff()];
  window.__type('.ar-box .ar-ask', '   ');
  out.blankSend.push(sendOff());
  window.__clear('.ar-box .ar-ask');
  window.__type('.ar-box .ar-ask', '语气热情一点');
  out.blankSend.push(sendOff());
  window.__btn('发给 AI').click();
  await window.__wait(50);
  out.call2 = window.__replyCalls[window.__replyCalls.length - 1];
  out.talking = { bubbles: window.__bubbles(), spin: !!document.querySelector('.ar-pend .mb-spin'), ro: document.querySelector('.ar-reply').readOnly,
    off: ['换个说法', '短一点', '正式点', '填运费'].map((t) => window.__btn(t).disabled), stop: !!window.__btn('取消') && !window.__btn('取消').disabled && !window.__btn('发给 AI'), askRo: document.querySelector('.ar-box .ar-ask').readOnly, ask: document.querySelector('.ar-box .ar-ask').value };
  out.layTalking = window.__layout();
  window.__replyDone({ reply: 'Hi Emma, so glad you asked! 5 USD per tray, MOQ 100. Shipping takes 5-7 days, freight is 【运费】.', zh: '你好 Emma，很高兴你来问！每盒 5 美金，起订 100。发货 5-7 天，运费是【运费】。' });
  await window.__wait(100);
  window.__btn('换个说法').click();
  await window.__wait(50);
  out.call3 = window.__replyCalls[window.__replyCalls.length - 1];
  window.__replyDone({ reply: 'Hello Emma! It is 5 USD a tray (100 minimum), ships in 5-7 days, freight 【运费】.', zh: '你好 Emma！每盒 5 美金（最少 100），5-7 天发货，运费【运费】。' });
  await window.__wait(100);
  out.three = { bubbles: window.__bubbles(), puts: window.__puts(), darks: window.__darks(), pickZh: document.querySelectorAll('.ar-pick .ar-zh, .ar-draft:not(.on) .ar-zh').length };
  out.layThree = window.__layout();
  // 点旧的一版（第 2 版）：选中它
  document.querySelectorAll('button.ar-pick')[1].click();
  await window.__wait(50);
  out.second = { puts: window.__puts(), bubbles: window.__bubbles(), reply: document.querySelector('.ar-reply').value, current: document.querySelector('.ar-b.on').getAttribute('aria-current') };
  // 问问题：AI 用中文回答，回答没有放进输入框，选中的还是第 2 版
  window.__trReply = async () => ({ answer: '聊天里没提到起订量，按价格表是 100 盒。' });
  window.__type('.ar-box .ar-ask', '客户问的起订量我们是多少？');
  document.querySelector('.ar-box .ar-ask').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await window.__wait(100);
  window.__trReply = null;
  out.call4 = window.__replyCalls[window.__replyCalls.length - 1];
  const ans = document.querySelector('.ar-answer');
  out.answered = { bubbles: window.__bubbles(), insertIn: !!(ans && ans.querySelector('.ar-put')), acts: !!(ans && ans.querySelector('.ar-acts, button')), puts: window.__puts(), sel: document.querySelector('.ar-reply').value };
  out.layAnswer = window.__layout();
  // 起草好以后在底部框写着字，主进程推来新状态：框不换、字不丢
  const a0 = document.querySelector('.ar-box .ar-ask');
  window.__type('.ar-box .ar-ask', '加');
  // 推来的要是会重画的（回复用的语言变了；有了对话以后 aiCtx 不在重画的签名里）：签名先不记，离开框后才画上
  const sigHas = (t) => document.querySelector('.ar-host').dataset.sig.includes(t);
  window.__push({ autoTarget: '德语' });
  await window.__wait(100);
  out.typing2 = { same: document.querySelector('.ar-box .ar-ask') === a0, value: a0.value, focus: document.activeElement === a0, pending: !sigHas('德语') };
  a0.value = ''; a0.dispatchEvent(new Event('input', { bubbles: true }));
  a0.blur();
  await window.__wait(100);
  out.typing2.drawn = sigHas('德语');
  window.__push({ autoTarget: '英语' });
  await window.__wait(100);
  // ↑ 找回自己说过的话（快捷按钮的不算）
  const ask = document.querySelector('.ar-box .ar-ask');
  ask.focus();
  ask.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  const r1 = ask.value;
  ask.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  out.recall = [r1, ask.value];
  window.__clear('.ar-box .ar-ask');
  // 5) 出错：红字，那句放回框里
  window.__trReply = async () => ({ error: '服务器暂时连不上，请稍后再试', kind: 'network', detail: 'HTTP 502' });
  window.__type('.ar-box .ar-ask', '加一句可以开发票');
  window.__btn('发给 AI').click();
  await window.__wait(100);
  out.err = { msg: window.__msg(), ask: document.querySelector('.ar-box .ar-ask').value, n: window.__bubbles().length, pend: !!document.querySelector('.ar-pend'), last: document.querySelector('.ar-talk').lastElementChild.className, detail: !!document.querySelector('.ar-note .err-raw') };
  out.layErr = window.__layout();
  // 服务器说额度用完：黄字，不是红字
  window.__clear('.ar-box .ar-ask');
  window.__trReply = async () => ({ error: '本月额度用完了，请找管理员', kind: 'quota' });
  window.__btn('短一点').click();
  await window.__wait(100);
  out.quota = { msg: window.__msg(), ask: document.querySelector('.ar-box .ar-ask').value, last: document.querySelector('.ar-talk').lastElementChild.className };
  // 主进程记下用完了（aiOver）：黄字，不能再说，能放；主进程再问到有额度就恢复
  // 推来的时候正在改回复（焦点在回复框）：先不画；离开框以后不用再推也画上
  window.__trReply = null;
  const rb = document.querySelector('.ar-reply');
  rb.focus();
  window.__push({ aiOver: true });
  await window.__wait(100);
  out.overTyping = { msg: window.__msg(), same: document.querySelector('.ar-reply') === rb };
  rb.blur();
  await window.__wait(100);
  out.over = { msg: window.__msg(), inBox: !!document.querySelector('.ar-box .ar-over'), off: ['换个说法', '发给 AI'].map((t) => window.__btn(t).disabled), ask: !document.querySelector('.ar-box .ar-ask'), sels: window.__prefs().length && [...document.querySelectorAll('.ar-foot select')].every((x) => x.disabled), insert: document.querySelector('.ar-b.on .ar-put').disabled };
  out.layOver = window.__layout();
  const rb2 = document.querySelector('.ar-reply');
  rb2.focus();
  window.__push({ aiOver: false });
  await window.__wait(100);
  rb2.blur();
  await window.__wait(100);
  out.back2 = { msg: window.__msg(), off: ['换个说法', '正式点'].map((t) => window.__btn(t).disabled), ask: !document.querySelector('.ar-box .ar-ask'), sels: [...document.querySelectorAll('.ar-foot select')].some((x) => x.disabled) };
  // 某家服务余额不足（也是 quota，但不是这个月额度用完，主进程不记 aiOver）：黄字留着，推来新状态也不消失
  window.__trReply = async () => ({ error: 'DeepSeek余额不足，请找管理员', kind: 'quota' });
  window.__btn('短一点').click();
  await window.__wait(100);
  window.__push({ aiCtx: { last: [] } });
  await window.__wait(100);
  out.noBalance = { msg: window.__msg(), off: window.__btn('换个说法').disabled };
  window.__trReply = null;
  // 6) 说的时候换了对话
  window.__clear('.ar-box .ar-ask');
  window.__type('.ar-box .ar-ask', '正式一点');
  window.__btn('发给 AI').click();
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
  // 回到 Emma：主进程给存的那份，那句还在框里，选中的还是第 2 版
  window.__tab('ai');
  window.__push({ title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', target: '英语', autoTarget: '英语', aiDraft: out.switched.saved.d });
  await window.__wait(100);
  out.back = { bubbles: window.__bubbles(), ask: document.querySelector('.ar-box .ar-ask').value };
  out.layBack = window.__layout();
  window.__clear('.ar-box .ar-ask');
  // 7) 放进输入框：选中的第 2 版，没填的空位先填上（点「填运费」）
  document.querySelector('.ar-b.on .ar-put.fill').click();
  const box3 = document.querySelector('.ar-reply');
  box3.setRangeText('25 USD', box3.selectionStart, box3.selectionEnd, 'end');
  box3.dispatchEvent(new Event('input', { bubbles: true }));
  window.__inserted = []; window.__insertChats = [];
  window.__insertResult = 'ok';
  document.querySelector('.ar-reply').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  await window.__wait(450);
  out.inserted = { text: window.__inserted, chats: window.__insertChats.slice(), saved: window.__last(), still: !!document.querySelector('.ar-reply') };
  // 旧的一版：先点它的字选它，再点它下面的主按钮。第 1 版还有空位：按钮是「填运费」，选中空位，不放
  window.__inserted = [];
  document.querySelectorAll('.ar-talk .ar-draft')[0].querySelector('.ar-pick').click();
  await window.__wait(50);
  document.querySelector('.ar-b.on .ar-put').click();
  await window.__wait(100);
  const b1 = document.querySelector('.ar-reply');
  out.putOld = { puts: window.__puts(), put: window.__put(), inserted: window.__inserted.length, sel: b1.value.slice(b1.selectionStart, b1.selectionEnd), focus: document.activeElement === b1 };
  b1.blur();
  // 再选第 2 版（空位填好了）：放进去
  document.querySelectorAll('.ar-talk .ar-draft')[1].querySelector('.ar-pick').click();
  await window.__wait(50);
  document.querySelector('.ar-b.on .ar-put').click();
  await window.__wait(450);
  out.putOld2 = { puts: window.__puts(), inserted: window.__inserted.slice() };
  // 清空：马上空，能撤销
  window.__btn('清空').click();
  await window.__wait(400);
  out.cleared = { idle: !!document.querySelector('.ar-gist'), saved: window.__last(), undo: document.querySelector('.undo') ? document.querySelector('.undo-text').textContent : null, prefs: window.__prefs().length };
  document.querySelector('.undo-btn').click();
  await window.__wait(400);
  out.undone = { n: window.__bubbles().length, saved: window.__last() && window.__last().d && window.__last().d.turns.length };
  // 8) 两个选择：起草以后照样在输入卡片最下面，改了发给主进程
  window.__aiPrefs = [];
  const msgs = document.querySelectorAll('.ar-foot select')[0];
  msgs.value = '40'; msgs.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__wait(100);
  const keep = document.querySelectorAll('.ar-foot select')[1];
  keep.value = '3'; keep.dispatchEvent(new Event('change', { bubbles: true }));
  await window.__wait(400);
  out.keep = { prefs: window.__aiPrefs.slice(), shown: window.__prefs(), mine: window.__bubbles().filter((b) => b.startsWith('me:')).length, saved: window.__last().d.turns.length };
  out.lay40 = window.__layout();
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
  // 10) 客户写中文：回复大半是汉字（不算待填），或中文意思去掉首尾空白后和回复一样，就不再列「中文意思」
  window.__tab('ai');
  const one = (reply, zh, chat) => ({ title: 'Lukas Becker', chatKey: chat, aiReply: true, items: [], inline: true, aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '' }, { who: 'ai', kind: 'draft', reply, zh, edited: false }], sel: 1, ask: '' } });
  const zhBox = async (reply, zh, chat) => { window.__push(one(reply, zh, chat)); await window.__wait(150); return !!document.querySelector('.ar-b.on .ar-zh'); };
  out.zhDup = [
    await zhBox('您好，每盒 5 美金，起订 100 盒，运费【运费】。', '您好，每盒 5 美金，起订 100 盒，运费【运费】。 ', 'cccccccccccccccc'),
    await zhBox('好的 Lukas，每盒 5 美金，起订 100 盒，【交期】发货', '好的，Lukas，每盒 5 美金，最少 100 盒，【交期】后发货', 'dddddddddddddddd'),
    await zhBox('Hallo Lukas, 5 USD pro Schale, 【交期】.', '你好 Lukas，每盒 5 美金，【交期】。', 'eeeeeeeeeeeeeeee'),
  ];
  out.emptyMe = window.__bubbles()[0];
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
  out.sameChat = { reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null, saved: saved('9999999999999999').map((x) => x.d.turns[1].reply) };
  // 两个都是还认不出的空对话，换了人：不带过去
  await draftIn('Emma Wilson', 'Hi Emma, again.');
  window.__push({ title: 'Lukas Becker', chatKey: '', aiDraft: null });
  await window.__wait(150);
  out.otherEmpty = { reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null, gist: document.querySelector('.ar-gist') ? document.querySelector('.ar-gist').value : null };
  // AI 还在写第一版时空对话认出来了（还是这个人）：不取消，写好的归到它，要点留在我的气泡里
  window.__push({ title: 'Emma Wilson', chatKey: '', aiDraft: null, items: [] });
  await window.__wait(100);
  window.__type('.ar-gist', '报价 5 美金');
  window.__btn('起草回复').click();
  await window.__wait(50);
  const c0 = window.__replyCancels || 0;
  window.__aiDrafts = [];
  window.__push({ title: 'Emma Wilson', chatKey: '8888888888888888', aiDraft: null });
  await window.__wait(150);
  const pendKept = !!document.querySelector('.ar-pend');
  window.__replyDone({ reply: 'Hi Emma, 5 USD.', zh: '你好' });
  await window.__wait(450);
  const st = saved('8888888888888888').pop();
  out.pendCarry = { cancels: (window.__replyCancels || 0) - c0, pendKept, bubbles: window.__bubbles(), reply: document.querySelector('.ar-reply') ? document.querySelector('.ar-reply').value : null,
    saved: st ? st.d.turns.map((t) => t.text || t.reply) : null };
  // 「起草回复」（发送的位置）：框里空着也起草第一版（turns: []、空要点）；停止按钮取消
  window.__push({ title: 'Emma Wilson', chatKey: '6666666666666666', aiDraft: null, items: [] });
  await window.__wait(150);
  const chip0 = { gist: document.querySelector('.ar-gist').value, send: !window.__btn('起草回复').disabled };
  const nCalls = window.__replyCalls.length;
  window.__btn('起草回复').click();
  await window.__wait(50);
  const call = window.__replyCalls[window.__replyCalls.length - 1];
  out.chipEmpty = { ...chip0, called: window.__replyCalls.length - nCalls, ask: call.ask, turns: call.turns.length, bubbles: window.__bubbles(), stop: !!document.querySelector('.ar-box .ar-send.stop') };
  const cc = window.__replyCancels || 0;
  window.__btn('取消').click();
  await window.__wait(100);
  out.chipStop = { cancels: (window.__replyCancels || 0) - cc, bubbles: window.__bubbles(), chip: !!window.__btn('起草回复'), stop: !!document.querySelector('.ar-send.stop'), send: !!window.__btn('发给 AI') };
  // 余额不足的黄字之后放进输入框成功：那句话不是黄字（也不是红字）
  window.__push({ title: 'Emma Wilson', chatKey: '2222222222222222', items: [], aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: 'Hi Emma, 5 USD per tray.', zh: '你好', edited: false }], sel: 1, ask: '' } });
  await window.__wait(150);
  window.__trReply = async () => ({ error: 'DeepSeek余额不足，请找管理员', kind: 'quota' });
  window.__btn('短一点').click();
  await window.__wait(100);
  window.__trReply = null;
  const warned = window.__msg();
  window.__insertResult = 'ok';
  window.__btn('放进输入框').click();
  await window.__wait(150);
  out.warnThenOk = { warned, ok: window.__msg(), cls: document.querySelector('.ar-note').className };
  return out;
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  await w.webContents.executeJavaScript(`window.__QUOTES = ${JSON.stringify(QUOTES)}; (${helpers})(); window.__R1 = ${JSON.stringify(R1)}; window.__Z1 = ${JSON.stringify(Z1)}; 1`);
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
    window.__push({ aiCtx: { last: ['Thanks!'] } });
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
  // 要点框后面是两个选择，再后面是「起草回复」：Tab 三次
  await prep();
  for (let i = 0; i < 3; i++) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await sleep(100);
  }
  const tabbed = await wc.executeJavaScript(`(() => { const a = document.activeElement; return a && a.tagName === 'BUTTON' ? a.textContent.trim() || a.getAttribute('aria-label') : (a && a.tagName); })()`);
  // 键盘：焦点在发送按钮上按回车，开始写以后焦点在停止按钮上（两个按钮换着画，焦点不掉到页面上）
  await wc.executeJavaScript(`(async () => {
    window.__push({ title: 'Emma Wilson', chatKey: '6666666666666666', aiDraft: null, items: [] });
    await window.__wait(150);
    window.__trReply = null;
    window.__type('.ar-gist', '报价');
    document.querySelector('.ar-send').focus();
  })()`);
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  wc.sendInputEvent({ type: 'char', keyCode: '\r' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await sleep(200);
  const keyStop = await wc.executeJavaScript(`(async () => {
    const a = document.activeElement;
    const r = { pend: !!document.querySelector('.ar-pend'), focus: a && a.classList.contains('ar-send') ? a.getAttribute('aria-label') : (a && a.tagName) };
    window.__btn('取消').click();
    await window.__wait(100);
    return r;
  })()`);
  // 真鼠标点每一版下面的按钮，按下时有推迟的重画（写着字时主进程推来新状态）：
  // A 在框里写着字点选中的最新一版的「放进输入框」：放进去；B 改着回复点旧一版的字选它，再点放进输入框：放的是它；C 写着字点旧一版的字：选它
  const V1 = 'Hi Emma, 5 USD per tray, MOQ 100.';
  const V2 = 'Hello Emma! 5 USD a tray, 100 minimum.';
  const press = async (p) => {
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
    wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(100);
    wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await sleep(450);
  };
  const at = (sel, i) => `(() => { const all = document.querySelectorAll('${sel}'); const el = all[${i} < 0 ? all.length - 1 : ${i}]; el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`;
  const mouse = {};
  // 推来的是回复用的语言（在重画的签名里）：写字时先不画（签名里还没有新的语言），点完以后画上了
  const sig = (t) => wc.executeJavaScript(`document.querySelector('.ar-host').dataset.sig.includes('${t}')`);
  const turns = `[{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: ${JSON.stringify(V1)}, zh: '你好', edited: false },
    { who: 'me', kind: 'ask', text: '正式点', label: '正式点' }, { who: 'ai', kind: 'draft', reply: ${JSON.stringify(V2)}, zh: '你好', edited: false }]`;
  let p = await wc.executeJavaScript(`(async () => {
    window.__push({ title: 'Emma Wilson', chatKey: '5555555555555555', items: [], autoTarget: '英语', aiDraft: { turns: ${turns}, sel: 3, ask: '' } });
    await window.__wait(150);
    window.__inserted = []; window.__insertResult = 'ok';
    const a = document.querySelector('.ar-box .ar-ask');
    window.__type('.ar-box .ar-ask', '加');
    window.__push({ autoTarget: '德语' });
    await window.__wait(100);
    return { same: document.querySelector('.ar-box .ar-ask') === a, ...${at('.ar-put', -1)} };
  })()`);
  let pend = !(await sig('德语'));
  await press(p);
  mouse.A = { deferred: p.same && pend, drawn: await sig('德语'), inserted: await wc.executeJavaScript('window.__inserted') };
  p = await wc.executeJavaScript(`(async () => {
    window.__inserted = [];
    window.__type('.ar-reply', ' Thanks!');
    window.__push({ autoTarget: '英语' });
    await window.__wait(100);
    return { same: document.activeElement === document.querySelector('.ar-reply'), ...${at('.ar-pick', 0)} };
  })()`);
  pend = !(await sig('英语'));
  await press(p);
  await press(await wc.executeJavaScript(at('.ar-put', 0)));
  mouse.B = { deferred: p.same && pend, drawn: await sig('英语'), inserted: await wc.executeJavaScript('window.__inserted'), sel: await wc.executeJavaScript(`document.querySelector('.ar-reply').value`) };
  // C 自己从头摆好：另一个对话，选中最新的第 2 版，点旧的第 1 版的字
  p = await wc.executeJavaScript(`(async () => {
    window.__push({ title: 'Emma Wilson', chatKey: '4444444444444444', items: [], autoTarget: '英语', aiDraft: { turns: ${turns}, sel: 3, ask: '' } });
    await window.__wait(150);
    const a = document.querySelector('.ar-box .ar-ask');
    window.__type('.ar-box .ar-ask', '再');
    window.__push({ autoTarget: '德语' });
    await window.__wait(100);
    return { same: document.querySelector('.ar-box .ar-ask') === a, before: document.querySelector('.ar-reply').value, ...${at('.ar-pick', 0)} };
  })()`);
  pend = !(await sig('德语'));
  await press(p);
  mouse.C = { deferred: p.same && pend, before: p.before, drawn: await sig('德语'), sel: await wc.executeJavaScript(`document.querySelector('.ar-reply').value`), ask: await wc.executeJavaScript(`document.querySelector('.ar-box .ar-ask').value`) };
  // 真键盘：选中的空位按 → / ← 能出去（第一下收到空位的边上，再按就出去了）；按着 Shift 往空位里扩选不抢成整个空位
  const KR = 'Ship in 【交期】 ok';
  const g0 = KR.indexOf('【交期】');
  const key = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await sleep(80);
    return wc.executeJavaScript(`(() => { const b = document.querySelector('.ar-reply'); return [b.selectionStart, b.selectionEnd]; })()`);
  };
  const pickGap = () => wc.executeJavaScript(`(async () => {
    window.__push({ title: 'Emma Wilson', chatKey: '1111111111111111', items: [], aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: ${JSON.stringify(KR)}, zh: '', edited: false }], sel: 1, ask: '' } });
    await window.__wait(150);
    document.querySelector('.ar-b.on .ar-put').click();
    await window.__wait(50);
    const b = document.querySelector('.ar-reply');
    return [b.selectionStart, b.selectionEnd];
  })()`);
  w.focus();
  wc.focus();
  const keys = { picked: await pickGap() };
  keys.right = [await key('Right'), await key('Right')];
  await pickGap();
  keys.left = [await key('Left'), await key('Left')];
  await wc.executeJavaScript(`(() => { const b = document.querySelector('.ar-reply'); b.focus(); b.setSelectionRange(${g0 - 1}, ${g0 - 1}); return 1; })()`);
  keys.shift = [await key('Right', ['shift']), await key('Right', ['shift'])];
  // 12) 黄底那层和回复框的字一个像素都不能错开：选中的一版（350px 工作台里）先只画回复框的字，再只画下面那层的字（黄底、细边去掉），
  //     两张图逐像素比（容许抗锯齿的零星差别）。长回复、空位挨着行尾、括号和引号里的空位、空行、中文、超长的词都要对得上
  const GEO = [
    'Hi Emma, the 0.07 D curl trays are 5 USD each and our MOQ is 100 trays. They ship from our warehouse in 【交期】, freight to Manchester is 【运费】 per box. Shall I send the price list?',
    'Line one\n【交期】 at line start\n\nAfter blank, (【运费】) and "【价格】".',
    'Hi Emma, the 0.07 D curl trays are 5 USD each and our MOQ is 100 trays. They ship from our warehouse in 【交期】, freight to Manchester is 【运费】 per box. Shall I send the price list? We can also add 【赠品】 for orders above 【数量】 trays, and the samples ship in 【样品交期】.',
    'Line one\n【交期】 at line start\n\nAfter blank, (【运费】) and "【价格】". Then a longer line that wraps right before 【付款方式】 so the gap sits at the end.',
    '你好 Emma，每盒 5 美金，起订 100 盒。发货要【交期】，运费是【运费】。【付款方式】也请确认。我们的 MOQ 是 100 trays，【样品交期】内寄出样品。',
    'Supercalifragilisticexpialidociousandmorewordswithoutspacesthatwrapanywhere【交期】x and Hallo Lukas, die Lieferung dauert 【Lieferzeit in Tagen bitte】 und kostet 【运费】 — danke!',
  ];
  // 折行和宽度有关：回复框宽度从 270 到 318 一个个试（工作台里有、没有滚动条，Windows 上字体不同时宽度也会差几 px）
  const WIDTHS = Array.from({ length: 17 }, (_, i) => 270 + i * 3);
  const geo = [];
  for (const [k, reply] of GEO.entries()) {
    const ink = await wc.executeJavaScript(`(async () => {
      window.__push({ title: 'Emma Wilson', chatKey: '${'321098'[k]}'.repeat(16), items: [], autoTarget: '英语', aiDraft: { turns: [{ who: 'me', kind: 'ask', text: '报价' }, { who: 'ai', kind: 'draft', reply: ${JSON.stringify(reply)}, zh: '', edited: false }], sel: 1, ask: '' } });
      await window.__wait(150);
      if (document.activeElement) document.activeElement.blur();
      if (!document.getElementById('geo-style')) { const st = document.createElement('style'); st.id = 'geo-style'; document.head.append(st); }
      document.getElementById('geo-style').textContent = ''; // 上一条留下的样子去掉再取字色
      return getComputedStyle(document.querySelector('.ar-reply')).color;
    })()`);
    // 只画回复框的字（a），只画下面那层的字（b：回复框的字透明，黄底和细边去掉，字用回复框的颜色）
    const ONLY_BOX = '.ar-mirror, .ar-marks { visibility: hidden; }';
    const ONLY_MIRROR = `.ar-reply { color: transparent !important; } .ar-mirror, .ar-mirror mark { color: ${ink} !important; } .ar-mirror mark { background: transparent !important; box-shadow: none !important; } .ar-marks { visibility: hidden; }`;
    const worst = { text: reply.slice(0, 16), lines: 0, diff: -1, width: 0, size: true };
    for (const width of WIDTHS) {
      const look = async (css) => wc.executeJavaScript(`(async () => {
        document.getElementById('geo-style').textContent = ${JSON.stringify(css)} + ' .ar-b.on .ar-edit { width: ${width}px; }';
        const e = document.querySelector('.ar-b.on .ar-edit');
        e.scrollIntoView({ block: 'start' });
        // 等画完两帧再截（只等几十毫秒有时截到的是上一帧）
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await window.__wait(80);
        const r = e.getBoundingClientRect();
        return { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height), lines: Math.round(r.height / parseFloat(getComputedStyle(document.querySelector('.ar-reply')).lineHeight)) };
      })()`);
      const shot = async (rect) => (await wc.capturePage({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })).toBitmap();
      const ra = await look(ONLY_BOX);
      const a = await shot(ra);
      const rb = await look(ONLY_MIRROR);
      const b = await shot(ra);
      let diff = 0;
      for (let i = 0; i < Math.min(a.length, b.length); i += 4) if (Math.abs(a[i] - b[i]) > 48 || Math.abs(a[i + 1] - b[i + 1]) > 48 || Math.abs(a[i + 2] - b[i + 2]) > 48) diff += 1;
      if (diff > worst.diff) Object.assign(worst, { diff, width, lines: ra.lines, size: a.length === b.length && rb.height === ra.height });
    }
    geo.push(worst);
  }
  await wc.executeJavaScript(`document.getElementById('geo-style').remove(); 1`);
  const j = (x) => JSON.stringify(x);
  const d1 = 'draft:Hi Emma, the';
  const d2 = 'draft:Hi Emma, so ';
  const d3 = 'draft:Hello Emma! ';
  const me1 = 'me:报价 5 美金，起订 100';
  const zh1 = '你好 Emma，0.07 D 卷的盒子每盒 5 美金，起订 100 盒。发货要5-7 days，运费是【运费】。';
  assert.deepStrictEqual(r.noCap.tabs, ['客户资料', '翻译'], j(r.noCap));
  assert(!r.noCap.oldBtn && r.noCap.head === '回复', `翻译页没有 AI 回复按钮 ${j(r.noCap)}`);
  assert.deepStrictEqual(r.cap, ['客户资料', '翻译', 'AI 回复']);
  const q3 = QUOTES.slice(-3);
  assert.deepStrictEqual(r.idle, { prefs: [{ value: '20', text: '读最近 20 条', shown: true }, { value: '5', text: '留 5 轮', shown: true }], labels: 0, quotes: q3, gist: true, go: '起草回复', goOn: true, send: false, clear: false, placeholder: false, darks: ['起草回复'] }, j(r.idle));
  assert.deepStrictEqual(r.onePrimary, { darks: ['起草回复'] }, `还没有一版、框里有字：只有起草回复一个深色按钮 ${j(r.onePrimary)}`);
  assert.deepStrictEqual(r.zhTok, { toks: ['【交期】', `【${'一二三四五六七八九十'.repeat(2)}】`], text: true, noScroll: true }, `中文意思里的空位：30 个字的、跨行的不算 ${j(r.zhTok)}`);
  assert.deepStrictEqual(r.typing, { go: true, same: true, value: '报价 5 美金', focus: true, quotes: 3 }, `写字时不重画 ${j(r.typing)}`);
  assert.deepStrictEqual(r.typedLater, { redrawn: true, value: '报价 5 美金', quotes: [...QUOTES, 'Thanks!'].slice(-3) }, `写完再画 ${j(r.typedLater)}`);
  assert.deepStrictEqual(r.spokeLast, { quotes: 0, talk: 0, box: true }, `我最后说的：对话区空着，只有输入卡片 ${j(r.spokeLast)}`);
  assert.deepStrictEqual(r.call1, { accountId: 'a1', chatKey: 'aaaaaaaaaaaaaaaa', target: '英语', turns: [], draft: '', ask: '报价 5 美金，起订 100' }, j(r.call1));
  assert.deepStrictEqual(r.drafting, { stop: true, send: false, bubbles: [me1, 'pend'], spin: true, ro: true, prim: true, darks: [] }, `写的时候发送的位置变成停止（浅色） ${j(r.drafting)}`);
  assert.deepStrictEqual(r.cancelled, { n: 1, gist: '报价 5 美金，起订 100', prim: true, msg: null, bubbles: [] }, `取消：那句放回框里 ${j(r.cancelled)}`);
  assert.deepStrictEqual(r.drafted.bubbles, [me1, `${d1}*`], j(r.drafted));
  assert.strictEqual(r.drafted.cur, 'true');
  assert.deepStrictEqual(r.drafted.gaps, ['【交期】', '【运费】'], '空位在回复里标黄');
  assert.deepStrictEqual([r.drafted.put, r.drafted.puts], ['填交期', ['fill*']], `有空位：主按钮是「填交期」 ${j(r.drafted)}`);
  assert.strictEqual(r.drafted.zh, Z1);
  assert.deepStrictEqual(r.drafted.zhToks, ['【交期】', '【运费】']);
  assert.strictEqual(r.drafted.ask, '', '起草后底部框是空的');
  assert.deepStrictEqual(r.drafted.prefs.map((x) => x.shown), [true, true], '起草后两个选择还在输入卡片里');
  assert(r.drafted.clear, '有对话了才有清空');
  assert(r.drafted.same, '黄底那层的字和回复框一样');
  assert.strictEqual(r.drafted.tag, 0, '没有「已改」、没有待填那一行');
  assert.deepStrictEqual(r.drafted.darks, [], `有空位没填：没有深色按钮（发送是浅色的） ${j(r.drafted)}`);
  assert(r.drafted.saved && r.drafted.saved.d.turns.length === 2 && r.drafted.saved.d.sel === 1 && r.drafted.saved.d.turns[0].text === '报价 5 美金，起订 100', `起草后存下 ${j(r.drafted.saved)}`);
  assert.deepStrictEqual(r.caret, ['【运费】', '', '【运费】', '', '', '', ''], `光标落进空位中间：整个选中；落在外面、边上、按着 Shift、输入法选字时不动 ${j(r.caret)}`);
  assert.strictEqual(r.caretShift, R1.slice(R1.indexOf('【运费】') - 2, R1.indexOf('【运费】') + 2), `按着 Shift 扩选进空位：不抢成整个空位 ${j(r.caretShift)}`);
  assert.deepStrictEqual(r.picked, { sel: '【交期】', same: true }, '点「填交期」选中它');
  assert.deepStrictEqual(r.mirror, { same: true, n: 8 }, '一个字一个字填：黄底那层的字一直和回复框一样');
  assert.strictEqual(r.filled.zh, zh1, j(r.filled));
  assert.deepStrictEqual(r.filled.gaps, ['【运费】']);
  assert.strictEqual(r.filled.put, '填运费');
  assert.strictEqual(r.filled.tag, 0);
  assert.strictEqual(r.filled.saved.edited, false, '填空位不算手动修改');
  assert.deepStrictEqual(r.blockedKey, { inserted: 0, sel: '【运费】' }, `有空位：Ctrl+Enter 只选中空位 ${j(r.blockedKey)}`);
  assert.deepStrictEqual(r.blocked, { inserted: 0, sel: '【运费】', msg: null, focus: true }, `有空位：不放，不报红，选中空位 ${j(r.blocked)}`);
  const filled1 = R1.replace('【交期】', '5-7 days');
  assert.deepStrictEqual(r.call2, { accountId: 'a1', chatKey: 'aaaaaaaaaaaaaaaa', target: '英语', turns: [{ who: 'me', kind: 'ask', text: '报价 5 美金，起订 100' }, { who: 'ai', kind: 'draft', reply: filled1, zh: zh1, edited: false }], draft: filled1, ask: '语气热情一点' }, j(r.call2));
  assert.deepStrictEqual(r.talking, { bubbles: [me1, `${d1}*`, 'me:语气热情一点', 'pend'], spin: true, ro: true, off: [true, true, true, true], stop: true, askRo: true, ask: '' }, j(r.talking));
  assert(r.layTalking.lastSeen, `等的时候转圈的气泡看得见 ${j(r.layTalking)}`);
  assert.strictEqual(r.call3.ask, '换一种说法重写，意思和数字不变', '换个说法发的话');
  assert.strictEqual(r.call3.turns.length, 4);
  assert.deepStrictEqual(r.three.bubbles, [me1, d1, 'me:语气热情一点', d2, 'me:换个说法', `${d3}*`], `快捷按钮的气泡显示按钮上的字，新的一版选中 ${j(r.three)}`);
  assert.deepStrictEqual(r.three.puts, [null, null, 'fill*'], `只有选中的一版下面有主按钮 ${j(r.three)}`);
  assert.deepStrictEqual([r.three.darks, r.three.pickZh], [[], 0], `旧的版本只留回复；有空位时没有深色按钮 ${j(r.three)}`);
  assert(r.layThree.lastSeen, `新的一版看得见 ${j(r.layThree)}`);
  assert.deepStrictEqual(r.second.bubbles, [me1, d1, 'me:语气热情一点', `${d2}*`, 'me:换个说法', d3], j(r.second));
  assert(r.second.reply.startsWith('Hi Emma, so glad') && r.second.current === 'true');
  assert.deepStrictEqual(r.second.puts, [null, 'fill*', null], `选了旧的一版，主按钮跟着它 ${j(r.second)}`);
  assert.strictEqual(r.call4.draft, r.second.reply, '问问题时也带选中的那一版');
  assert.strictEqual(r.call4.ask, '客户问的起订量我们是多少？');
  assert.deepStrictEqual(r.answered.bubbles.slice(-2), ['me:客户问的起订量我们是多少？', 'answer:聊天里没提到起订量，按价格表是 100 盒。'], j(r.answered));
  assert.strictEqual(r.answered.insertIn, false, '回答的气泡上没有放进输入框');
  assert.strictEqual(r.answered.acts, false, '回答下面没有按钮');
  assert.deepStrictEqual(r.answered.puts, [null, 'fill*', null], j(r.answered));
  assert(r.answered.sel.startsWith('Hi Emma, so glad'), '回答问题：选中的还是第 2 版');
  assert(r.layAnswer.lastSeen, `回答看得见 ${j(r.layAnswer)}`);
  assert.deepStrictEqual(r.typing2, { same: true, value: '加', focus: true, pending: true, drawn: true }, `起草后写字时不重画，离开框后画上 ${j(r.typing2)}`);
  assert.deepStrictEqual(r.recall, ['客户问的起订量我们是多少？', '语气热情一点'], `↑ 找回自己说过的话 ${j(r.recall)}`);
  assert.deepStrictEqual(r.err, { msg: { text: '服务器暂时连不上，请稍后再试', bad: true, warn: false }, ask: '加一句可以开发票', n: 8, pend: false, last: 'ar-note bad', detail: true }, `出错：红字写在对话最后 ${j(r.err)}`);
  assert.deepStrictEqual(r.quota, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, ask: '', last: 'ar-note warn' }, `额度用完是黄字，快捷按钮的话不放回框里 ${j(r.quota)}`);
  assert.deepStrictEqual(r.over, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, inBox: true, off: [true, true], ask: true, sels: true, insert: false }, `额度用完：写在输入卡片里，选择也不能改，已有的照样能放 ${j(r.over)}`);
  assert.deepStrictEqual(r.overTyping, { msg: { text: '本月额度用完了，请找管理员', bad: false, warn: true }, same: true }, `写字时先不画（黄字是上一次的） ${j(r.overTyping)}`);
  assert.deepStrictEqual(r.blankSend, [true, true, false], `有选中的一版时框里空着发不出去 ${j(r.blankSend)}`);
  assert.deepStrictEqual(r.back2, { msg: null, off: [false, false], ask: false, sels: false }, `有额度了就恢复（写字时推来的，离开框后画上） ${j(r.back2)}`);
  assert.deepStrictEqual(r.noBalance, { msg: { text: 'DeepSeek余额不足，请找管理员', bad: false, warn: true }, off: false }, `余额不足的黄字留着 ${j(r.noBalance)}`);
  assert.strictEqual(r.switched.cancels, 1, '换对话：取消正在写的');
  assert.strictEqual(r.switched.tab, 'translate', '换对话回到翻译页');
  assert(r.switched.saved && r.switched.saved.d.ask === '正式一点' && r.switched.saved.d.turns.length === 8 && r.switched.saved.d.sel === 3, `那句留给那个对话 ${j(r.switched.saved)}`);
  assert.strictEqual(r.switched.late, false, '晚到的结果不要');
  assert.deepStrictEqual(r.back.bubbles.slice(0, 6), [me1, d1, 'me:语气热情一点', `${d2}*`, 'me:换个说法', d3], j(r.back));
  assert.strictEqual(r.back.ask, '正式一点');
  assert(r.layBack.lastSeen && r.layBack.pinned, `回来时看最新的一句，输入框钉在底下 ${j(r.layBack)}`);
  assert.deepStrictEqual(r.inserted.text, ['Hi Emma, so glad you asked! 5 USD per tray, MOQ 100. Shipping takes 5-7 days, freight is 25 USD.'], `放进去的是选中的旧一版 ${j(r.inserted)}`);
  assert.deepStrictEqual([r.inserted.saved.chat, r.inserted.saved.d], ['aaaaaaaaaaaaaaaa', null], '放进去以后删掉存的');
  assert(r.inserted.still, '这次还留在页上');
  assert.deepStrictEqual(r.inserted.chats, [{ chatKey: 'aaaaaaaaaaaaaaaa', title: 'Emma Wilson' }], `放进输入框带上是给哪个对话写的 ${j(r.inserted.chats)}`);
  assert.deepStrictEqual(r.putOld, { puts: ['fill*', null, null], put: '填运费', inserted: 0, sel: '【运费】', focus: true }, `选旧一版再点它的主按钮：有空位就选中空位，不放 ${j(r.putOld)}`);
  assert.deepStrictEqual(r.putOld2, { puts: [null, 'primary*', null], inserted: ['Hi Emma, so glad you asked! 5 USD per tray, MOQ 100. Shipping takes 5-7 days, freight is 25 USD.'] }, `选旧一版再点放进输入框：放的是它 ${j(r.putOld2)}`);
  assert.deepStrictEqual(r.chipEmpty, { gist: '', send: true, called: 1, ask: '', turns: 0, bubbles: ['me:起草回复', 'pend'], stop: true }, `框里空着点起草回复：起草第一版 ${j(r.chipEmpty)}`);
  assert.deepStrictEqual(r.warnThenOk, { warned: { text: 'DeepSeek余额不足，请找管理员', bad: false, warn: true }, ok: { text: '已贴进聊天框（剪贴板也换成了这段），检查后自己按发送', bad: false, warn: false }, cls: 'ar-note' },
    `黄字之后放进去成功：那句话不是黄字 ${j(r.warnThenOk)}`);
  assert.deepStrictEqual(r.chipStop, { cancels: 1, bubbles: [], chip: true, stop: false, send: false }, `停止按钮取消 ${j(r.chipStop)}`);
  assert.deepStrictEqual(r.cleared, { idle: true, saved: r.cleared.saved, undo: '已清空', prefs: 2 }, j(r.cleared));
  assert.strictEqual(r.cleared.saved.d, null, '清空删掉存的');
  assert.deepStrictEqual(r.undone, { n: 8, saved: 8 }, `撤销拿回来 ${j(r.undone)}`);
  assert.deepStrictEqual(r.keep.prefs, [{ msgs: 40 }, { keep: 3 }], j(r.keep));
  assert.deepStrictEqual(r.keep.shown, [{ value: '40', text: '读最近 40 条', shown: true }, { value: '3', text: '留 3 轮', shown: true }], `起草后改了选择，照样在输入卡片里 ${j(r.keep)}`);
  assert.deepStrictEqual([r.keep.mine, r.keep.saved], [3, 6], `留 3 轮：马上只剩 3 轮 ${j(r.keep)}`);
  assert.strictEqual(r.badge, '99+');
  assert.deepStrictEqual(r.capGone, { tab: 'translate', tabs: ['客户资料', '翻译'] }, j(r.capGone));
  assert.deepStrictEqual(r.zhDup, [false, false, true], `中文回复不重复列中文意思 ${j(r.zhDup)}`);
  assert.strictEqual(r.emptyMe, 'me:起草回复', '没写要点就起草：我的气泡写「起草回复」');
  assert.deepStrictEqual(r.otherChat, { reply: null, gist: true, saved: 0 }, `空对话里写的不归到别人的对话 ${j(r.otherChat)}`);
  assert.deepStrictEqual(r.sameChat, { reply: 'Hi Emma, from the new chat.', saved: ['Hi Emma, from the new chat.'] }, `同一个对话认出来了：留着、存下 ${j(r.sameChat)}`);
  assert.deepStrictEqual(r.otherEmpty, { reply: null, gist: '' }, `换到另一个人的空对话：不带过去 ${j(r.otherEmpty)}`);
  assert.deepStrictEqual(r.pendCarry, { cancels: 0, pendKept: true, bubbles: ['me:报价 5 美金', 'draft:Hi Emma, 5 U*'], reply: 'Hi Emma, 5 USD.', saved: ['报价 5 美金', 'Hi Emma, 5 USD.'] },
    `正在写第一版时认出了对话：不取消，写好的和要点都归到它 ${j(r.pendCarry)}`);
  assert.deepStrictEqual(clicks, [1, 1], `按住再松开起草回复：各起草一次 ${j(clicks)}`);
  assert.strictEqual(tabbed, '起草回复', `Tab 到起草回复：焦点留在按钮上 ${j(tabbed)}`);
  assert.deepStrictEqual(keyStop, { pend: true, focus: '取消' }, `在发送按钮上按回车：焦点跟到停止按钮 ${j(keyStop)}`);
  assert.deepStrictEqual(mouse.A, { deferred: true, drawn: true, inserted: [V2] }, `真鼠标点最新一版的放进输入框 ${j(mouse.A)}`);
  assert.deepStrictEqual(mouse.B, { deferred: true, drawn: true, inserted: [V1], sel: V1 }, `真鼠标点旧一版的字选它，再点放进输入框 ${j(mouse.B)}`);
  assert.deepStrictEqual(mouse.C, { deferred: true, before: V2, drawn: true, sel: V1, ask: '再' }, `真鼠标点旧一版的字：选它，框里的字还在 ${j(mouse.C)}`);
  // KR = 'Ship in 【交期】 ok'：空位是 8–12
  assert.deepStrictEqual(keys, { picked: [8, 12], right: [[12, 12], [13, 13]], left: [[8, 8], [7, 7]], shift: [[7, 8], [7, 9]] }, `方向键能离开选中的空位，Shift 扩选不被抢 ${j(keys)}`);
  // 黄底那层的字和回复框的字逐像素对得上（第 1 条至少 5 行）
  process.stderr.write(`GEO ${j(geo)}\n`);
  assert(geo[0].lines >= 5, `长回复至少 5 行 ${j(geo)}`);
  for (const g of geo) assert(g.size && g.diff <= 12, `黄底那层和回复框的字错开了 ${j(g)}`);
  // 900×600、工作台 350px
  const idle = ['还没说过', '99+ 角标'];
  const ai = [['还没说过', r.layIdle], ['第一版', r.layDrafted], ['等 AI', r.layTalking], ['三版', r.layThree], ['回答问题', r.layAnswer], ['出错', r.layErr], ['额度用完', r.layOver], ['读 40 条', r.lay40], ['99+ 角标', r.layBadge]];
  for (const [name, l] of [['翻译页（自动翻译开关）', r.layTr], ...ai]) {
    assert.strictEqual(l.pw, 350, `${name} ${j(l)}`);
    assert(l.fits, `${name}：标签栏放不下 ${j(l)}`);
    assert.deepStrictEqual(l.wrapped, [], `${name}：字被挤成几行 ${j(l)}`);
    assert.deepStrictEqual(l.clipped, [], `${name}：字被截掉 ${j(l)}`);
    assert(l.pinned !== false, `${name}：输入框没钉在底下 ${j(l)}`);
  }
  // 翻译页：唯一的 .btn 主按钮（回复框的发送）在工作台里
  assert(r.layTr.prim === 1 && r.layTr.primIn, `翻译页：主按钮 ${j(r.layTr)}`);
  for (const [name, l] of ai) {
    // 还没有一版时没有主按钮（发送的位置是「起草回复」）；有了以后只有选中那一版下面有一个，在工作台里
    const want = idle.includes(name) ? 0 : 1;
    assert(l.put === want && l.putIn && l.putSel, `${name}：主按钮 ${j(l)}`);
    // 选中那一版下面的一行、输入卡片最下面一行：一行放得下
    assert(l.foot === true && l.acts !== false, `${name}：按钮那一行折行或超出 ${j(l)}`);
    assert(l.boxSeen, `${name}：输入卡片看不见 ${j(l)}`);
    // 一页最多一个深色按钮，发送（圆箭头、停止）永远不是深色
    assert(l.darks.length <= 1 && !l.darks.some((x) => ['发给 AI', '取消'].includes(x)), `${name}：深色按钮 ${j(l.darks)}`);
  }
  // 新的一版出来以后，选中的白纸整个看得见
  for (const [name, l] of [['第一版', r.layDrafted], ['三版', r.layThree]]) assert(l.sheetSeen && l.acts === true, `${name}：选中的白纸看不全 ${j(l)}`);
  if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, 'dock-ai.png'), (await w.webContents.capturePage()).toPNG());
  assert.deepStrictEqual(errs, [], '页面没有报错');
  process.stderr.write(`AI 回复页自检通过（标签栏要 ${r.layTr.need}px / ${r.layBadge.need}px，工作台 350px）\n`);
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
