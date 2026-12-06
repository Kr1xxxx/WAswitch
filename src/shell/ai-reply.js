// 右侧工作台的「AI 回复」页（shen 2026-12-04：和翻译分开，自己一页；2026-12-05：改成对话，「就跟咱们对话一样」）。
// 业务员和 AI 一轮轮说：第一轮写要点（可以不写）点「起草回复」，AI 回一版回复（客户的语言 + 中文意思）；之后说「短一点」「加交期」或问问题，
// AI 每轮要么回一版新的，要么用中文回答。点哪一版选哪一版，「放进输入框」、填空位、手改都对选中的那一版。只放进输入框，永远不按发送，也不会自己起草。
// 样子是「一条对话」（shen 2026-12-05 选的）：对话贴着底部往上长；我的话在右边灰气泡，AI 的话直接写在纸上；
// 选中的那一版是一条通栏白纸，下面一行是主按钮（有空位时「填交期」，填完「放进输入框」）、三个小字快捷说法和复制；别的版本只留英文、变淡，点了选它。
// 还没说过时对话区是客户刚说的几句（AI 要回的就是这几句）。底部一张输入卡片，下面一行是两个选择（读最近几条、留几轮）、清空和发送：
// 还没有一版时发送的位置是写着字的「起草回复」（这时唯一的深色按钮），有了以后是浅色的圆箭头，AI 在写时变成停止。
// 一页只有一个深色按钮、一处颜色（没填的空位）。出错的话写在对话最后；额度用完写在输入卡片里。
// 每个对话的几轮存在本机（主进程 ai-replies.js）：放进输入框、清空、7 天没动就删。
// 这个文件在 shell.js 之前加载，里面用到的 h、icon、kids、s、pn、dk、$panel、panelInsert、showUndo 等都在 shell.js、dock.js 里，运行时才调用。

const AR_REDO = '换一种说法重写，意思和数字不变'; // 「换个说法」发给 AI 的话
const AR_GAP = /【[^】\n]{1,20}】/g; // AI 留的空位（价格、交期这类）
const AR_KEEP_MAX = 10;

const ar = {
  cap: false, // 能用 AI 回复（服务器开通了）：有这一页
  acc: null,
  key: '', // `${号}|${chatKey}`，chatKey 是 '' = 还没认出对话（新开的空对话）：先只放在内存里
  emptyTitle: '', // 还没认出对话时，这是在跟谁的对话里写的（标题）：认出来时标题一样才归到它，换了人就不带过去
  turns: [], // 从旧到新：{ who: 'me', kind: 'ask', text, label? } / { who: 'ai', kind: 'draft', reply, zh, edited } / { who: 'ai', kind: 'answer', text }
  sel: -1, // 选中的那一版在 turns 里的位置（-1 = 还没有）
  ask: '', // 底部框里还没发的
  prefs: { msgs: 20, keep: 5 }, // 读最近几条聊天、留几轮（主进程存，所有对话共用）
  busy: false,
  pend: null, // 正在等 AI 的这一轮：{ text, label }
  pendTyped: false, // 这一句是自己写的（不是快捷按钮）：出错、换对话时放回框里
  run: 0, // 每次请求加一：换了对话、取消后晚到的结果不要
  msg: '',
  bad: false,
  warn: false, // 黄字（额度用完）
  detail: '',
  sent: '', // 上次存的（JSON），没变就不再发
  used: '', // 放进输入框时的样子（JSON）：没再改就算用掉了，不再存
  timer: null,
  recall: -1, // 按 ↑ 找回到第几句（从最近往前数）
  gap: null, // 正在填的空位：{ i, label, before, after }（i 是那一版在 turns 里的位置）
  bottom: false, // 下次画完滚到最下面（看新的一轮）
  showSel: false, // 下次画完把选中的那一版滚到看得见（点了旧的一版）
  selStale: 0, // 用户在对话区选着字时，状态推送先压着不重画
};

const arVisible = () => !!(s && s.panelOpen && s.panelTab === 'ai' && !s.locked && s.page === 'account');
const arSelDraft = () => (ar.turns[ar.sel] && ar.turns[ar.sel].kind === 'draft' ? ar.turns[ar.sel] : null);
const arHasDraft = () => ar.turns.some((t) => t.kind === 'draft');
const arData = () => ({ turns: ar.turns, sel: ar.sel, ask: ar.ask });
const arHas = () => ar.turns.length > 0 || !!ar.ask.trim();
// 额度用完只听主进程的（写回复时碰到额度用完，主进程记下并再问一次服务器，补了额度会自己恢复）
const arOver = () => !!(dk.st && dk.st.aiOver);
// 回复用客户的语言：手动选了目标语言（不是中文）的用手动选的，不然用自动认出来的
const arTarget = (st) => (dockManual(st) && st.target !== '中文' ? st.target : st.autoTarget || '英语');
function arGaps(text) {
  return [...String(text || '').matchAll(AR_GAP)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

// ---- 存 ----
function arFlush() {
  clearTimeout(ar.timer);
  ar.timer = null;
  const [acc, chat] = ar.key.split('|');
  if (!acc || !chat || !window.wa.aiDraft) return; // 还没认出对话：认出来再存
  const cur = JSON.stringify(arData());
  const json = cur === ar.used || !arHas() ? 'null' : cur; // 用掉了、清空了：删掉
  if (json === ar.sent) return;
  ar.sent = json;
  window.wa.aiDraft(acc, chat, json === 'null' ? null : arData());
}
function arSave() {
  clearTimeout(ar.timer);
  ar.timer = setTimeout(arFlush, 300);
}
window.addEventListener('beforeunload', arFlush);
// 留几轮（一轮 = 业务员说一句 + AI 回一句）；选中的那一版跟着挪，被挤掉了就选最新的一版
function arTrim() {
  const keep = Math.min(AR_KEEP_MAX, ar.prefs.keep || 5);
  const mine = ar.turns.map((t, i) => (t.who === 'me' ? i : -1)).filter((i) => i >= 0);
  if (mine.length > keep) {
    const cut = mine[mine.length - keep];
    ar.turns = ar.turns.slice(cut);
    ar.sel -= cut;
  }
  if (!arSelDraft()) ar.sel = ar.turns.map((t) => t.kind).lastIndexOf('draft');
}
function arLoad(d) {
  d = d || {};
  Object.assign(ar, {
    turns: Array.isArray(d.turns) ? d.turns.map((t) => ({ ...t })) : [],
    sel: Number.isInteger(d.sel) ? d.sel : -1, ask: d.ask || '',
    busy: false, pend: null, pendTyped: false, msg: '', bad: false, warn: false, detail: '', used: '', recall: -1, gap: null, bottom: true,
  });
  arTrim();
  ar.sent = JSON.stringify(arData());
}

// 主进程推来新状态：换了号或对话，就把上一个对话的写下来，换成这个对话存的。只在换的时候拿主进程给的那份
function arAdopt(st) {
  const cap = !!(st && st.accountId && st.aiReply);
  if (st && st.aiPrefs) ar.prefs = { ...st.aiPrefs };
  if (cap !== ar.cap) {
    ar.cap = cap;
    if (s && !cap && s.panelTab === 'ai') window.wa.panelTab('translate'); // 服务器关了这项：回到翻译
    if (s && typeof refreshPanelHead === 'function') refreshPanelHead();
  }
  if (!st) return;
  // 主进程记下额度用完（aiOver）：黄字改由它显示，有额度了随它一起消失
  if (st.aiOver && ar.warn) { ar.msg = ''; ar.warn = false; }
  const key = st.accountId ? `${st.accountId}|${st.chatKey || ''}` : '';
  const title = String(st.title || '');
  if (key === ar.key) {
    // 还没认出对话的时候换到了另一个人的空对话：在上一个里写的不带过来（标题先不知道的，记下第一次知道的）
    if (!key || st.chatKey || !title) return;
    if (!ar.emptyTitle) { ar.emptyTitle = title; return; }
    if (title === ar.emptyTitle) return;
    arStop();
    arLoad(null);
    ar.emptyTitle = title;
    arRender(true);
    return;
  }
  const [oldAcc, oldChat] = ar.key.split('|');
  // 新开的空对话认出来了：在这里写的（包括正在写的第一版）归到它（它原来没有存的、还是同一个人的对话才这样）
  if (ar.key && oldAcc === st.accountId && !oldChat && st.chatKey && !st.aiDraft && (arHas() || (ar.busy && ar.pend)) && ar.emptyTitle && title === ar.emptyTitle) {
    ar.key = key;
    ar.emptyTitle = '';
    ar.sent = '';
    arSave();
    return;
  }
  arStop();
  arFlush();
  ar.acc = st.accountId;
  ar.key = key;
  ar.emptyTitle = st.chatKey ? '' : title;
  arLoad(st.chatKey ? st.aiDraft : null);
}
// 正在写的时候换了对话：取消，结果不要；自己写的那句留给那个对话，回去还在框里
function arStop() {
  if (!ar.busy) return;
  window.wa.trReplyCancel();
  ar.run += 1;
  if (ar.pend && ar.pendTyped && !ar.ask.trim()) ar.ask = ar.pend.text; // 快捷按钮的那句不放回框里
  ar.used = '';
}

// ---- 说一轮 ----
function arFail(r, back) {
  ar.busy = false; ar.pend = null; ar.pendTyped = false;
  if (back && !ar.ask.trim()) ar.ask = back; // 自己写的那句放回框里
  if (r && r.kind === 'cancel') { ar.msg = ''; return arRender(true); }
  ar.msg = (r && r.error) || '没写出来，再试一次';
  ar.bad = !(r && r.kind === 'quota'); // 额度用完是黄字
  ar.warn = !ar.bad;
  ar.detail = (r && r.detail) || '';
  ar.bottom = true;
  arRender(true);
}
// text：发给 AI 的话（第一轮是要点，可以空）；label：气泡上显示的（快捷按钮显示按钮上的字），自己写的不传
async function arSend(text, label = '') {
  const st = dk.st;
  text = String(text || '').trim();
  const v = arSelDraft();
  if (ar.busy || !st || (v && !text)) return;
  if (!ar.cap || arOver()) return arRender(true); // 页上还是旧样子（写字时跳过的重画）：画上，让人看到为什么不写
  arGapEnd();
  const typed = !label;
  const target = arTarget(st);
  const p = { run: ++ar.run };
  const turns = ar.turns.map((t) => ({ ...t }));
  Object.assign(ar, { busy: true, pend: { text, label }, pendTyped: typed && !!text, msg: '', bad: false, warn: false, recall: -1, bottom: true });
  if (typed) ar.ask = '';
  arSave();
  arRender(true);
  let r;
  try { r = await window.wa.trReply({ accountId: st.accountId, chatKey: st.chatKey || '', target, turns, draft: v ? v.reply : '', ask: text }); } catch { r = null; }
  if (p.run !== ar.run) return; // 换了对话（新开的空对话认出来不算换）
  if (!r || r.error || !(r.reply || r.answer)) return arFail(r, typed ? text : '');
  const mine = { who: 'me', kind: 'ask', text };
  if (label) mine.label = label;
  ar.turns.push(mine);
  if (r.reply) {
    ar.turns.push({ who: 'ai', kind: 'draft', reply: r.reply, zh: r.zh || '', edited: false });
    ar.sel = ar.turns.length - 1;
  } else {
    ar.turns.push({ who: 'ai', kind: 'answer', text: r.answer });
  }
  arTrim();
  Object.assign(ar, { busy: false, pend: null, pendTyped: false, msg: '', bad: false, warn: false, used: '', bottom: true });
  arSave();
  arRender(true);
}

// ---- 待填的空位 ----
// 选中回复框里的第 i 个空位（点「填交期」、光标落进空位里）：接着打字就是填它。填完（离开回复框或换一个空位）把填的字换进中文意思的同一个空位
// （光标自己落进空位时 scroll 是 false：点一下不能让对话在鼠标下面滚动）
function arGapPick(i, scroll = true) {
  arGapEnd();
  const v = arSelDraft();
  const box = $panel.querySelector('.ar-reply');
  const g = v && arGaps(v.reply)[i];
  if (!g || !box) return;
  ar.gap = { i: ar.sel, label: g.text, before: v.reply.slice(0, g.start), after: v.reply.slice(g.end) };
  box.focus({ preventScroll: true });
  box.setSelectionRange(g.start, g.end);
  if (scroll) box.closest('.ar-b').scrollIntoView({ block: 'nearest' });
}
// 填完一个空位：前后的字都没动，中间填的就是这个空位的
function arGapEnd() {
  const g = ar.gap;
  ar.gap = null;
  if (!g) return;
  const v = ar.turns[g.i];
  if (!v || v.kind !== 'draft') return;
  const t = v.reply;
  if (!t.startsWith(g.before) || !t.endsWith(g.after) || t.length < g.before.length + g.after.length) return;
  const fill = t.slice(g.before.length, t.length - g.after.length).trim();
  if (!fill || fill.includes('【') || fill === g.label) return;
  const i = v.zh.indexOf(g.label);
  if (i < 0) return;
  v.zh = v.zh.slice(0, i) + fill + v.zh.slice(i + g.label.length);
  const zh = $panel.querySelector('.ar-b.on .ar-zh');
  if (zh) zh.replaceChildren(...arZhText(v.zh));
  arSave();
}
// 光标（点一下、方向键）落进一个空位的中间：整个空位选中，和点「填…」一样
const AR_NAV = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
function arCaretGap(box) {
  if (box.selectionStart !== box.selectionEnd) return;
  const at = box.selectionStart;
  const i = arGaps(box.value).findIndex((g) => at > g.start && at < g.end);
  if (i >= 0) arGapPick(i, false);
}
// 回复框下面垫着的一层（.ar-mirror）：同样的字，透明，一整段不拆开（拆成几个元素折行会和回复框不一样），字号、行高、折行的设置和回复框相同。
// 在这层字上量出每个空位占的位置（折到两行就是两块），在那里画黄底（.ar-mark），回复框的字正好压在黄底上
function arMirror(edit, text) {
  const mirror = edit.querySelector('.ar-mirror');
  const layer = edit.querySelector('.ar-marks');
  mirror.textContent = text;
  const node = mirror.firstChild;
  const marks = [];
  if (node && edit.isConnected) {
    const at = edit.getBoundingClientRect();
    arGaps(text).forEach((g, i) => {
      const r = document.createRange();
      r.setStart(node, g.start);
      r.setEnd(node, g.end);
      for (const q of r.getClientRects()) {
        if (q.width < 0.5) continue;
        marks.push(h('span', { class: 'ar-mark', 'data-gap': g.text, 'data-i': String(i), style: { left: `${q.left - at.left}px`, top: `${q.top - at.top}px`, width: `${q.width}px`, height: `${q.height}px` } }));
      }
    });
  }
  layer.replaceChildren(...marks);
}
// 主按钮说它要做什么：还有空位是「填交期」（空位名字最多 4 个字，长的写「填空位」），填完是「放进输入框」
function arPutLabel(v) {
  const g = arGaps(v.reply)[0];
  if (!g) return '放进输入框';
  const name = g.text.slice(1, -1);
  return [...name].length <= 4 ? `填${name}` : '填空位';
}

// ---- 放进输入框、清空 ----
async function arInsert() {
  const v = arSelDraft();
  if (!v || ar.busy) return;
  if (arGaps(v.reply).length) {
    // 还有空位没填：选中第一个，黄底淡入一次；不放、不报错
    arGapPick(0);
    const mark = $panel.querySelector('.ar-b.on .ar-mark');
    if (mark) fxPlay(mark, 'fx-fade');
    return;
  }
  arGapEnd();
  const key = ar.key;
  // 这几版是给 ar.key 那个对话写的；标题用面板上显示的
  await panelInsert(v.reply, { chatKey: key.split('|')[1] || '', title: dk.st ? dk.st.title || '' : '' });
  ar.msg = pn.msg; ar.bad = pn.bad; ar.warn = false; ar.detail = ''; pn.msg = ''; // 之前的黄字（余额不足）不能把这句染黄
  if (!ar.bad && ar.msg && key === ar.key) { ar.used = JSON.stringify(arData()); arFlush(); } // 用掉了：删掉存的，这次还留在页上
  arRender(true);
}
function arClear() {
  if (ar.busy) return;
  const old = { turns: ar.turns.map((t) => ({ ...t })), sel: ar.sel, ask: ar.ask };
  const key = ar.key;
  Object.assign(ar, { turns: [], sel: -1, ask: '', msg: '', bad: false, used: '', gap: null });
  arFlush();
  arRender(true);
  showUndo('已清空', 'panel', () => {
    if (ar.key !== key || ar.busy) return;
    Object.assign(ar, { turns: old.turns, sel: old.sel, ask: old.ask, bottom: true });
    arFlush();
    arRender(true);
  });
}

// ---- 两个选择：读最近几条聊天、留几轮（所有对话共用，在输入卡片最下面一行）----
function arSetPrefs(p) {
  ar.prefs = { ...ar.prefs, ...p };
  if (window.wa.aiPrefs) window.wa.aiPrefs(p);
  if (p.keep) { arTrim(); arSave(); }
  arRender(true);
}
// 选项的字自己带着说明（「读最近 20 条」「留 5 轮」），不另加标签
function arSel(label, key, choices, text) {
  const sel = h('select', { class: 'dk-lang ar-sel', 'aria-label': label, disabled: arOver(), onchange: (e) => arSetPrefs({ [key]: Number(e.target.value) }) },
    choices.map((n) => h('option', { value: String(n) }, text(n))));
  sel.value = String(ar.prefs[key] || (key === 'msgs' ? 20 : 5));
  return sel;
}

// ---- 界面 ----
function arHint(st) {
  if (!st.accountId) return ['先添加一个 WhatsApp 账号。'];
  const acc = s.accounts.find((a) => a.id === s.activeId);
  if (acc && acc.problem) return ['账号连上后可用。'];
  if (st.readable === 'qr') return ['扫码登录后可用。'];
  if (st.readable === 'nochat') return ['先在左边点开一个聊天。'];
  if (st.readable === 'loading') return ['正在读当前对话…'];
  if (st.readable === 'unreadable') return ['打开的聊天里认不出消息（可能是 WhatsApp 改版了）。', true];
  return null;
}
// 回复本身大半是汉字（客户写中文，不算 【…】 待填）：中文意思不用再列一遍
function arMostlyZh(text) {
  const t = String(text || '').replace(/【[^】]*】/g, '');
  const letters = (t.match(/\p{L}/gu) || []).length;
  return letters > 0 && (t.match(/\p{Script=Han}/gu) || []).length > letters / 2;
}
// 中文意思里的空位（【交期】）整块换行，不在括号中间断开，字是黄色的
// （split 带一个括号分组：单数位置就是认出来的空位，和 AR_GAP 同一个规则：1–20 个字、不跨行）
const arZhText = (zh) => String(zh || '').split(/(【[^】\n]{1,20}】)/).map((x, i) => (i % 2 ? h('span', { class: 'ar-tok' }, x) : x)).filter(Boolean);
const arShowZh = (v) => { const zh = String(v.zh || '').trim(); return !!zh && zh !== String(v.reply || '').trim() && !arMostlyZh(v.reply); };
// 这一页自己的小图标（画法照 shell.js 的 icon()）：发送（向上的箭头）、停止（方块）
const AR_ICONS = {
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/>',
};
function arIcon(name, size = 16) {
  const span = document.createElement('span');
  span.setAttribute('aria-hidden', 'true');
  span.style.display = 'flex';
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${AR_ICONS[name]}</svg>`;
  return span;
}
// 选中的那一版：一条通栏白纸。回复能直接改（空位在字里标黄），下面中文意思，再下面一行：主按钮、三个快捷说法、复制
function arPicked(v, i) {
  const box = h('textarea', { class: 'ar-reply', 'data-k': 'reply', maxlength: '4000', readonly: ar.busy, 'aria-label': '回复' }, v.reply);
  const edit = h('div', { class: 'ar-edit' }, h('div', { class: 'ar-mirror', 'aria-hidden': 'true' }), h('div', { class: 'ar-marks', 'aria-hidden': 'true' }), box);
  // 放到页上、宽度变了（窗口、滚动条）都重新量一次黄底的位置
  new ResizeObserver(() => arMirror(edit, v.reply)).observe(edit);
  const put = h('button', { type: 'button', disabled: ar.busy, onclick: arInsert });
  const syncPut = () => {
    const gap = arGaps(v.reply).length > 0;
    put.className = gap ? 'ar-put fill' : 'btn primary ar-put';
    put.title = gap ? '' : '放进当前聊天框，不会发送';
    put.textContent = arPutLabel(v);
  };
  syncPut();
  box.addEventListener('input', () => {
    v.reply = box.value;
    arMirror(edit, v.reply);
    const g = ar.gap;
    const inGap = g && g.i === i && v.reply.startsWith(g.before) && v.reply.endsWith(g.after) && v.reply.length >= g.before.length + g.after.length;
    if (!inGap) v.edited = true; // 填空位不算手改（「已改」不再显示，数据里照记）
    syncPut();
    arSave();
  });
  box.addEventListener('blur', arGapEnd);
  box.addEventListener('mouseup', () => arCaretGap(box));
  box.addEventListener('keyup', (e) => { if (!e.isComposing && AR_NAV.has(e.key) && !e.shiftKey) arCaretGap(box); }); // 输入法选字时的方向键不算
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); arInsert(); }
  });
  const off = ar.busy || arOver();
  const quick = (label, text = label) => h('button', { class: 'dk-link', type: 'button', disabled: off, onclick: () => arSend(text, label) }, label);
  const copy = h('button', { class: 'dk-tool', type: 'button', title: '复制', 'aria-label': '复制', onclick: async () => {
    if (box.value && await window.wa.panelCopy(box.value)) copyFlash(copy);
  } }, icon('copy', 16));
  return h('div', { class: 'ar-b ar-ai ar-draft on', 'aria-current': 'true' },
    edit,
    arShowZh(v) ? h('div', { class: 'ar-zh' }, arZhText(v.zh)) : null,
    h('div', { class: 'ar-acts' }, put, quick('换个说法', AR_REDO), quick('短一点'), quick('正式点'), h('span', { class: 'grow' }), copy));
}
// 我的话在右边灰气泡；AI 的话直接写在纸上。别的版本只留回复（不列中文意思），变淡，点了选它
function arBubble(t, i) {
  if (t.who === 'me') return h('div', { class: 'ar-b ar-me' }, t.label || t.text || '起草回复');
  if (t.kind === 'answer') return h('div', { class: 'ar-b ar-ai ar-answer' }, t.text);
  if (i === ar.sel) return arPicked(t, i);
  return h('div', { class: 'ar-b ar-ai ar-draft' },
    h('button', { class: 'ar-pick', type: 'button', disabled: ar.busy, title: '选这一版',
      onclick: () => { arGapEnd(); ar.sel = i; ar.showSel = true; arSave(); arRender(true); } }, t.reply));
}
// 对话最后一行（.ar-note）：出错（红字 .bad，带详细信息）、余额不足（黄字 .warn）、放进输入框以后的那句话（次要字色）。额度用完写在输入卡片里，这里不再写
function arNote() {
  if (!ar.msg || arOver()) return null;
  return h('div', { class: `ar-note${ar.bad ? ' bad' : ar.warn ? ' warn' : ''}` }, h('span', null, ar.msg), ar.bad ? rawDetail(ar.detail) : null);
}
// 对话贴着底部往上长（和 WhatsApp 一样）。还没说过：客户刚说的几句（AI 要回的就是这几句，最多 3 句）；我最后说的就什么都不列
function arTalk(st) {
  if (!ar.turns.length && !ar.pend) {
    const last = st.aiCtx && Array.isArray(st.aiCtx.last) ? st.aiCtx.last.slice(-3) : [];
    return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '客户刚说的' }, ...kids(last.map((t) => h('div', { class: 'ar-q' }, t)), arNote()));
  }
  const pend = ar.pend ? [
    h('div', { class: 'ar-b ar-me' }, ar.pend.label || ar.pend.text || '起草回复'),
    h('div', { class: 'ar-b ar-ai ar-pend' }, h('span', { class: 'mb-spin', 'aria-hidden': 'true' }), h('span', null, '正在写')),
  ] : [];
  return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' }, ...kids(ar.turns.map(arBubble), pend, arNote()));
}
function arAskKeys(box) {
  const mine = () => ar.turns.filter((t) => t.who === 'me' && !t.label && t.text).map((t) => t.text);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' || e.isComposing) return;
    // 空框（或正在翻以前的）按 ↑：一句句往前找回自己说过的
    const said = mine();
    if (!said.length) return;
    const showing = ar.recall >= 0 && box.value === said[said.length - 1 - ar.recall];
    if (box.value && !showing) return;
    e.preventDefault();
    ar.recall = Math.min(ar.recall + 1, said.length - 1);
    box.value = said[said.length - 1 - ar.recall];
    ar.ask = box.value;
  });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; // 输入法选字时的回车不算
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); if (arSelDraft()) arInsert(); return; }
    if (e.shiftKey) return; // 换行
    e.preventDefault();
    if (ar.turns.length || box.value.trim()) arSend(box.value);
  });
  box.addEventListener('input', () => { ar.ask = box.value; ar.recall = -1; arSave(); });
}
// 底部的输入卡片：上面是字，下面一行是两个选择、清空和发送。
// 还没有一版：发送的位置是写着字的「起草回复」（框里空着也能起草，这时这一页唯一的深色按钮）；有了以后是浅色圆箭头，框里空着是灰的；
// AI 在写的时候它变成停止（取消）。额度用完：框换成一句黄字，两个选择也不能改
function arBox() {
  const over = arOver();
  const off = ar.busy || over;
  const first = !ar.turns.length;
  const ask = h('textarea', { class: first ? 'ar-ask ar-gist' : 'ar-ask', 'data-k': 'ask', rows: '1', maxlength: '1000', readonly: ar.busy, 'aria-label': first ? '要点' : '发给 AI 的话' }, ar.ask);
  arAskKeys(ask);
  const blank = () => !ask.value.trim();
  // 发送和停止是同一个位置的两个按钮：同一个 data-k，换的时候键盘焦点跟过去（arRender 按 data-k 放回焦点）
  let send;
  if (ar.busy) send = h('button', { class: 'ar-send stop', type: 'button', 'data-k': 'send', title: '取消', 'aria-label': '取消', onclick: () => window.wa.trReplyCancel() }, arIcon('stop', 16));
  else if (!arHasDraft()) send = h('button', { class: 'ar-send go', type: 'button', 'data-k': 'send', disabled: over, onclick: () => arSend(ask.value) }, '起草回复');
  else {
    send = h('button', { class: 'ar-send', type: 'button', 'data-k': 'send', title: '发给 AI', 'aria-label': '发给 AI', disabled: off || blank(), onclick: () => arSend(ask.value) }, arIcon('send', 16));
    const sync = () => { send.disabled = off || blank(); };
    ask.addEventListener('input', sync);
    ask.addEventListener('keyup', sync); // ↑ 找回说过的话不发 input
  }
  return h('div', { class: 'ar-box' },
    over ? h('div', { class: 'ar-over' }, '本月额度用完了，请找管理员') : ask,
    h('div', { class: 'ar-foot' },
      arSel('AI 读最近几条聊天', 'msgs', [10, 20, 40], (n) => `读最近 ${n} 条`),
      arSel('每个对话留几轮', 'keep', [3, 5, 10], (n) => `留 ${n} 轮`),
      h('span', { class: 'grow' }),
      ar.turns.length ? h('button', { class: 'dk-link', type: 'button', disabled: ar.busy, onclick: arClear }, '清空') : null,
      send));
}

// 写字时跳过的重画（见 arRender）：离开框时补上。主进程只在变了的时候推，不补就一直是旧的（比如额度用完了按钮还亮着）
// 焦点还在这一页里（点了按钮、Tab 到下一个）就不画：按下按钮时重画会把它换掉，这一下就点空了
document.addEventListener('focusout', (e) => {
  const host = $panel && $panel.querySelector('.ar-host');
  if (!host || !host.contains(e.target)) return;
  if (e.relatedTarget && host.contains(e.relatedTarget)) return;
  setTimeout(() => arRender(false), 0);
});

const AR_SEL_STALE_MS = 15000;
function arSelected(host) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const talk = host && host.querySelector('.ar-talk');
  return !!talk && (talk.contains(sel.anchorNode) || talk.contains(sel.focusNode));
}
document.addEventListener('selectionchange', () => {
  if (!ar.selStale) return;
  const host = $panel && $panel.querySelector('.ar-host');
  if (!host || !arSelected(host)) arRender(false);
});

function arRender(force = false) {
  if (!arVisible()) return;
  const host = $panel.querySelector('.ar-host');
  if (!host) return;
  if (!dk.st || dk.st.accountId !== s.activeId) {
    if (!dk.fetching) { dk.fetching = true; dockFetch().finally(() => { dk.fetching = false; }); }
    if (!dk.st) { host.replaceChildren(h('p', { class: 'hint dk-hint' }, '加载中…')); return; }
  }
  const st = dk.st;
  const hint = arHint(st);
  // 主进程每 2 秒推一次状态：只有换了对话、提示变了、额度、选择、（还没说过时）客户刚说的几句变了才重画
  const base = JSON.stringify([st.accountId, st.chatKey, hint]);
  const sig = JSON.stringify([base, !!st.aiOver, ar.turns.length || !st.aiCtx ? null : st.aiCtx.last, ar.prefs, arTarget(st)]);
  if (!force && sig === host.dataset.sig && host.firstChild) return;
  // 正在框里写（包括输入法还在选字）：对话没换、提示没变就先不画，sig 不记，写完下次再画
  const ae = document.activeElement;
  const typing = ae && host.contains(ae) && ['TEXTAREA', 'SELECT'].includes(ae.tagName);
  if (!force && typing && base === host.dataset.base) return;
  // 用户在对话区选着字（客户刚说的、中文意思、AI 回答）：同对话先压着，选区没了再补画
  if (!force && base === host.dataset.base && arSelected(host)) {
    if (!ar.selStale) ar.selStale = Date.now();
    if (Date.now() - ar.selStale < AR_SEL_STALE_MS) return;
  }
  ar.selStale = 0;
  host.dataset.sig = sig;
  host.dataset.base = base;
  // 重画前记下焦点在哪个框、选到哪，画完放回去
  const focusK = ae && host.contains(ae) && ae.dataset ? ae.dataset.k : '';
  const sel = focusK && 'selectionStart' in ae ? [ae.selectionStart, ae.selectionEnd] : null;
  const oldTalk = host.querySelector('.ar-talk');
  const keepScroll = oldTalk ? oldTalk.scrollTop : 0;
  const atEnd = !oldTalk || oldTalk.scrollTop + oldTalk.clientHeight >= oldTalk.scrollHeight - 2; // 本来就在最下面（或刚打开这一页）：重画后还在最下面
  if (hint) { host.replaceChildren(h('p', { class: `hint dk-hint${hint[1] ? ' bad' : ''}` }, hint[0])); return; }
  const talk = arTalk(st);
  host.replaceChildren(h('div', { class: 'ar' }, talk, arBox()));
  // 新的一轮、换了对话、本来就在最下面：滚到最下面；不然留在原来的位置。
  // 选中那一版的回复框跟着字变高要等下一次排版：气泡变高的那一会儿（0.4 秒内）再滚到底
  const follow = (fn, els) => { fn(); const ro = new ResizeObserver(fn); els.forEach((b) => ro.observe(b)); setTimeout(() => ro.disconnect(), 400); };
  const on = ar.showSel && talk.querySelector('.ar-b.on');
  if (on) {
    talk.scrollTop = keepScroll;
    follow(() => on.scrollIntoView({ block: 'nearest' }), [on]);
  } else if (ar.bottom || atEnd) {
    follow(() => { talk.scrollTop = talk.scrollHeight; }, talk.querySelectorAll('.ar-b'));
  } else talk.scrollTop = keepScroll;
  ar.bottom = false;
  ar.showSel = false;
  if (focusK) {
    const el = host.querySelector(`[data-k="${focusK}"]`);
    if (el && !el.disabled) { el.focus({ preventScroll: true }); if (sel) el.setSelectionRange(sel[0], sel[1]); }
  }
}
