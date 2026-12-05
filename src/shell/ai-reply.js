// 右侧工作台的「AI 回复」页（shen 2026-12-04：和翻译分开，自己一页；2026-12-05：改成对话，「就跟咱们对话一样」）。
// 业务员和 AI 一轮轮说：第一轮写要点（可以不写）点「起草回复」，AI 回一版回复（客户的语言 + 中文意思）；之后说「短一点」「加交期」或问问题，
// AI 每轮要么回一版新的，要么用中文回答。点哪一版选哪一版，「放进输入框」、待填、手改都对选中的那一版。只放进输入框，永远不按发送，也不会自己起草。
// 样子照常见的 AI 对话（shen 2026-12-05「更像 claude 的设计」）：AI 的话不套框，每一版下面有「放进输入框」和复制；底部一张输入卡片，发送按钮在里面，AI 在写时变成停止。
// 每个对话的几轮存在本机（主进程 ai-replies.js）：放进输入框、清空、7 天没动就删。读几条聊天、留几轮在页顶，一直看得到。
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
// 点「待填」里的一个：回复框里选中那个空位。填完（离开回复框或点下一个）把填的字换进中文意思的同一个空位
function arGapPick(i) {
  arGapEnd();
  const v = arSelDraft();
  const box = $panel.querySelector('.ar-reply');
  const g = v && arGaps(v.reply)[i];
  if (!g || !box) return;
  ar.gap = { i: ar.sel, label: g.text, before: v.reply.slice(0, g.start), after: v.reply.slice(g.end) };
  box.focus({ preventScroll: true });
  box.setSelectionRange(g.start, g.end);
  box.closest('.ar-b').scrollIntoView({ block: 'nearest' });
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
function arGapRow(v) {
  const gaps = arGaps(v.reply);
  if (!gaps.length) return h('span', { class: 'ar-gaps', hidden: true });
  return h('span', { class: 'ar-gaps' }, h('span', { class: 'dk-label' }, '待填'),
    gaps.map((g, i) => h('button', { class: 'ar-gap', type: 'button', disabled: ar.busy, onclick: () => arGapPick(i) }, g.text)));
}

// ---- 放进输入框、清空 ----
async function arInsert() {
  const v = arSelDraft();
  if (!v || ar.busy) return;
  if (arGaps(v.reply).length) {
    // 还有空位没填：选中第一个，待填那一行淡入一次；不放、不报错
    arGapPick(0);
    const row = $panel.querySelector('.ar-b.on .ar-gaps');
    if (row) fxPlay(row, 'fx-fade');
    return;
  }
  arGapEnd();
  const key = ar.key;
  // 这几版是给 ar.key 那个对话写的；标题用面板上显示的
  await panelInsert(v.reply, { chatKey: key.split('|')[1] || '', title: dk.st ? dk.st.title || '' : '' });
  ar.msg = pn.msg; ar.bad = pn.bad; ar.detail = ''; pn.msg = '';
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

// ---- 两个选择：读最近几条聊天、留几轮（所有对话共用，页顶一直看得到）----
function arSetPrefs(p) {
  ar.prefs = { ...ar.prefs, ...p };
  if (window.wa.aiPrefs) window.wa.aiPrefs(p);
  if (p.keep) { arTrim(); arSave(); }
  arRender(true);
}
function arSel(label, key, choices, unit) {
  const sel = h('select', { class: 'dk-lang ar-sel', 'aria-label': label, onchange: (e) => arSetPrefs({ [key]: Number(e.target.value) }) },
    choices.map((n) => h('option', { value: String(n) }, `${n} ${unit}`)));
  sel.value = String(ar.prefs[key] || (key === 'msgs' ? 20 : 5));
  return sel;
}
function arHead() {
  return h('div', { class: 'ar-head' },
    h('label', { class: 'ar-pref' }, h('span', { class: 'dk-label' }, '读最近'), arSel('AI 读最近几条聊天', 'msgs', [10, 20, 40], '条')),
    h('label', { class: 'ar-pref' }, h('span', { class: 'dk-label' }, '留'), arSel('每个对话留几轮', 'keep', [3, 5, 10], '轮')),
    h('span', { class: 'grow' }),
    ar.turns.length ? h('button', { class: 'dk-link', type: 'button', disabled: ar.busy, onclick: arClear }, '清空') : null);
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
// 还没说过：AI 会看什么
function arReads(st) {
  const c = st.aiCtx || {};
  const rows = [['对话', `最近 ${ar.prefs.msgs || 20} 条`], c.note ? ['备注', '有'] : null, ['回复用', arTarget(st)]].filter(Boolean);
  return h('div', { class: 'ar-sec' }, h('span', { class: 'dk-label' }, 'AI 会看'),
    h('dl', { class: 'ar-kv' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])));
}
// 回复本身大半是汉字（客户写中文，不算 【…】 待填）：中文意思不用再列一遍
function arMostlyZh(text) {
  const t = String(text || '').replace(/【[^】]*】/g, '');
  const letters = (t.match(/\p{L}/gu) || []).length;
  return letters > 0 && (t.match(/\p{Script=Han}/gu) || []).length > letters / 2;
}
// 中文意思里的空位（【交期】）整块换行，不在括号中间断开
// （split 带一个括号分组：单数位置就是认出来的空位，和 AR_GAP 同一个规则：1–20 个字、不跨行）
const arZhText = (zh) => String(zh || '').split(/(【[^】\n]{1,20}】)/).map((x, i) => (i % 2 ? h('span', { class: 'ar-tok' }, x) : x)).filter(Boolean);
const arShowZh = (v) => { const zh = String(v.zh || '').trim(); return !!zh && zh !== String(v.reply || '').trim() && !arMostlyZh(v.reply); };
// 这一页自己的小图标（画法照 shell.js 的 icon()）：发送（向上的箭头）、停止（方块）、放进输入框
const AR_ICONS = {
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/>',
  put: '<path d="M9 10l-5 5 5 5"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
};
function arIcon(name, size = 16) {
  const span = document.createElement('span');
  span.setAttribute('aria-hidden', 'true');
  span.style.display = 'flex';
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${AR_ICONS[name]}</svg>`;
  return span;
}
const arNewest = () => ar.turns.map((t) => t.kind).lastIndexOf('draft');
// 点了某一版下面的「放进输入框」：不是选中的就先选它，再放（有空位时照样拦住，选中第一个空位）
function arInsertAt(i) {
  if (ar.busy) return;
  if (i !== ar.sel) { arGapEnd(); ar.sel = i; ar.showSel = true; arSave(); arRender(true); }
  arInsert();
}
// AI 每一轮下面的一行小按钮：回复有「放进输入框」（最新的一版是主按钮）、复制、已改；回答只有复制
function arActs(t, i, text) {
  const copy = h('button', { class: 'dk-tool', type: 'button', title: '复制', 'aria-label': '复制', onclick: async () => {
    const x = text();
    if (x && await window.wa.panelCopy(x)) copyFlash(copy);
  } }, icon('copy', 16));
  if (t.kind !== 'draft') return h('div', { class: 'ar-acts' }, copy);
  const put = h('button', { class: i === arNewest() ? 'btn primary ar-put' : 'ar-put', type: 'button', disabled: ar.busy, title: '放进当前聊天框，不会发送', onclick: () => arInsertAt(i) },
    arIcon('put', 14), '放进输入框');
  return h('div', { class: 'ar-acts' }, put, copy, h('span', { class: 'ar-tag', hidden: !t.edited }, '已改'));
}
// 选中的那一版：淡底色；回复能改（框和别的版本的字一个样子，跟着字变高）、待填
function arPicked(v, i) {
  const box = h('textarea', { class: 'ar-reply', 'data-k': 'reply', maxlength: '4000', readonly: ar.busy, 'aria-label': '回复' }, v.reply);
  const acts = arActs(v, i, () => box.value);
  const edited = acts.querySelector('.ar-tag');
  box.addEventListener('input', () => {
    v.reply = box.value;
    const g = ar.gap;
    const inGap = g && g.i === i && v.reply.startsWith(g.before) && v.reply.endsWith(g.after) && v.reply.length >= g.before.length + g.after.length;
    if (!inGap && !v.edited) { v.edited = true; edited.hidden = false; }
    const row = $panel.querySelector('.ar-b.on .ar-gaps');
    if (row) row.replaceWith(arGapRow(v));
    arSave();
  });
  box.addEventListener('blur', arGapEnd);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); arInsert(); }
  });
  return h('div', { class: 'ar-b ar-ai ar-draft on', 'aria-current': 'true' },
    h('div', { class: 'ar-body' }, box, arShowZh(v) ? h('div', { class: 'ar-zh' }, arZhText(v.zh)) : null, arGapRow(v)),
    acts);
}
// 我的气泡在右；AI 的不套框，字直接在页上，下面一行小按钮
function arBubble(t, i) {
  if (t.who === 'me') return h('div', { class: 'ar-b ar-me' }, t.label || t.text || '起草回复');
  if (t.kind === 'answer') return h('div', { class: 'ar-b ar-ai ar-answer' }, h('div', { class: 'ar-text' }, t.text), arActs(t, i, () => t.text));
  if (i === ar.sel) return arPicked(t, i);
  // 别的版本：点字选它
  return h('div', { class: 'ar-b ar-ai ar-draft' },
    h('button', { class: 'ar-body ar-pick', type: 'button', disabled: ar.busy, title: '选这一版',
      onclick: () => { arGapEnd(); ar.sel = i; ar.showSel = true; arSave(); arRender(true); } },
    h('span', { class: 'ar-rp' }, t.reply),
    arShowZh(t) ? h('span', { class: 'ar-zh' }, arZhText(t.zh)) : null),
    arActs(t, i, () => t.reply));
}
function arTalk(st) {
  if (!ar.turns.length && !ar.pend) return h('div', { class: 'ar-talk ar-empty' }, arReads(st));
  const pend = ar.pend ? [
    h('div', { class: 'ar-b ar-me' }, ar.pend.label || ar.pend.text || '起草回复'),
    h('div', { class: 'ar-b ar-ai ar-pend' }, h('span', { class: 'mb-spin', 'aria-hidden': 'true' }), h('span', null, '正在写…')),
  ] : [];
  return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' }, ar.turns.map(arBubble), pend);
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
// 底部：上面一排小圆角按钮（还没有一版时只有「起草回复」，有了以后是三个快捷说法），下面一张输入卡片，右下角圆的发送按钮。
// 框里空着发送按钮是灰的；AI 在写的时候它变成停止（取消）。还没有一版时「起草回复」是这一页唯一的深色主按钮，发送按钮用浅色
function arBar() {
  const off = ar.busy || arOver();
  const first = !ar.turns.length;
  const v = arSelDraft();
  const ask = h('textarea', { class: first ? 'ar-ask ar-gist' : 'ar-ask', 'data-k': 'ask', rows: '1', maxlength: '1000', disabled: arOver(), readonly: ar.busy, 'aria-label': first ? '要点' : '发给 AI 的话' }, ar.ask);
  arAskKeys(ask);
  const blank = () => !ask.value.trim();
  // 发送和停止是同一个位置的两个按钮：同一个 data-k，换的时候键盘焦点跟过去（arRender 按 data-k 放回焦点）
  const send = ar.busy
    ? h('button', { class: 'ar-send stop', type: 'button', 'data-k': 'send', title: '取消', 'aria-label': '取消', onclick: () => window.wa.trReplyCancel() }, arIcon('stop', 16))
    : h('button', { class: arHasDraft() ? 'ar-send' : 'ar-send quiet', type: 'button', 'data-k': 'send', title: '发给 AI', 'aria-label': '发给 AI', disabled: off || blank(), onclick: () => arSend(ask.value) }, arIcon('send', 16));
  const sync = () => { if (!ar.busy) send.disabled = off || blank(); };
  ask.addEventListener('input', sync);
  ask.addEventListener('keyup', sync); // ↑ 找回说过的话不发 input
  const chip = (label, onclick, disabled, primary) => h('button', { class: primary ? 'ar-chip primary' : 'ar-chip', type: 'button', disabled, onclick }, label);
  const quick = (label, text = label) => chip(label, () => arSend(text, label), off || !v);
  // 还没有一版：「起草回复」用框里写的当要点，空着也能起草
  const chips = arHasDraft() ? [quick('换个说法', AR_REDO), quick('短一点'), quick('正式点')] : [chip('起草回复', () => arSend(ask.value), off, true)];
  return h('div', { class: 'ar-bar' },
    h('div', { class: 'ar-chips' }, chips),
    h('div', { class: 'ar-box' }, ask, send));
}

// 写字时跳过的重画（见 arRender）：离开框时补上。主进程只在变了的时候推，不补就一直是旧的（比如额度用完了按钮还亮着）
// 焦点还在这一页里（点了按钮、Tab 到下一个）就不画：按下按钮时重画会把它换掉，这一下就点空了
document.addEventListener('focusout', (e) => {
  const host = $panel && $panel.querySelector('.ar-host');
  if (!host || !host.contains(e.target)) return;
  if (e.relatedTarget && host.contains(e.relatedTarget)) return;
  setTimeout(() => arRender(false), 0);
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
  // 主进程每 2 秒推一次状态：只有换了对话、提示变了、额度、选择、（还没说过时）AI 会看的内容变了才重画
  const base = JSON.stringify([st.accountId, st.chatKey, hint]);
  const sig = JSON.stringify([base, !!st.aiOver, ar.turns.length ? null : st.aiCtx, ar.prefs, arTarget(st)]);
  if (!force && sig === host.dataset.sig && host.firstChild) return;
  // 正在框里写（包括输入法还在选字）：对话没换、提示没变就先不画，sig 不记，写完下次再画
  const ae = document.activeElement;
  const typing = ae && host.contains(ae) && ['TEXTAREA', 'SELECT'].includes(ae.tagName);
  if (!force && typing && base === host.dataset.base) return;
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
  const over = arOver();
  const msg = over ? h('div', { class: 'pn-msg ar-msg warn' }, '本月额度用完了，请找管理员')
    : ar.msg ? fx('ar-msg', ar.msg, h('div', { class: `pn-msg ar-msg${ar.bad ? ' bad' : ar.warn ? ' warn' : ''}` }, ar.msg, ar.bad ? rawDetail(ar.detail) : null)) : null;
  host.replaceChildren(h('div', { class: 'ar' }, ...kids(arHead(), talk, msg, arBar())));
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
