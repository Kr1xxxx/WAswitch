// 右侧工作台的「AI 回复」页（shen 2026-12-04：和翻译分开，自己一页）。
// 点一下起草一条回复，然后像聊天一样一句句让 AI 接着改，每改一次多一版；点哪一版看哪一版。只「放进输入框」，永远不按发送，也不会自己起草。
// 每个对话的几版存在本机（主进程 ai-replies.js）：放进输入框、清空、7 天没动就删。调 AI 时只发最近几条聊天、当前这一版和这一句改的话。
// 这个文件在 shell.js 之前加载，里面用到的 h、icon、kids、s、pn、dk、$panel、panelInsert、showUndo 等都在 shell.js、dock.js 里，运行时才调用。

const AR_REDO = '换一种说法重写，意思和数字不变'; // 「换个说法」发给 AI 的话
const AR_GAP = /【[^】\n]{1,20}】/g; // AI 留的空位（价格、交期这类）

const ar = {
  cap: false, // 能用 AI 回复（服务器开通了）：有这一页
  acc: null,
  key: '', // `${号}|${chatKey}`，chatKey 是 '' = 还没认出对话（新开的空对话）：先只放在内存里
  emptyTitle: '', // 还没认出对话时，这是在跟谁的对话里写的（标题）：认出来时标题一样才归到它，换了人就不带过去
  versions: [], // [{ n, reply, zh, by, edited }]，从旧到新
  cur: 0, // 正在看第几版（n）
  asks: [], // 最近改过的话（按 ↑ 找回）
  ask: '', // 底部框里还没发的：还没起草时是要点，起草后是要怎么改
  prefs: { msgs: 20, keep: 5 }, // 读最近几条聊天、留几版（主进程存，所有对话共用）
  busy: '', // '' | 'draft' | 'refine'
  pend: '', // 正在改：这一句（版本列表最上面显示）
  pendBy: '',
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
  gap: null, // 正在填的空位：{ n, label, before, after }
  top: false, // 下次画完把上面滚回顶（看新的一版）
  showCur: false, // 下次画完把正在看的那一版滚到看得见
};

const arVisible = () => !!(s && s.panelOpen && s.panelTab === 'ai' && !s.locked && s.page === 'account');
const arShown = () => ar.versions.find((v) => v.n === ar.cur) || ar.versions[ar.versions.length - 1] || null;
const arData = () => ({ versions: ar.versions, cur: ar.cur, asks: ar.asks, ask: ar.ask });
const arHas = () => ar.versions.length > 0 || !!ar.ask.trim();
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
// 留的版数、改的话（两倍，最多 20 句）
function arTrim() {
  const keep = ar.prefs.keep || 5;
  while (ar.versions.length > keep) ar.versions.shift();
  ar.asks = ar.asks.slice(-Math.min(20, keep * 2));
  if (!ar.versions.some((v) => v.n === ar.cur)) ar.cur = ar.versions.length ? ar.versions[ar.versions.length - 1].n : 0;
}
function arLoad(d) {
  d = d || {};
  Object.assign(ar, {
    versions: Array.isArray(d.versions) ? d.versions.map((v) => ({ ...v })) : [],
    cur: d.cur || 0, asks: Array.isArray(d.asks) ? [...d.asks] : [], ask: d.ask || '',
    busy: '', pend: '', pendBy: '', pendTyped: false, msg: '', bad: false, warn: false, detail: '', used: '', recall: -1, gap: null, top: true,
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
  // 新开的空对话认出来了：在这里写的归到它（它原来没有存的、还是同一个人的对话才这样）
  if (ar.key && oldAcc === st.accountId && !oldChat && st.chatKey && !st.aiDraft && arHas() && ar.emptyTitle && title === ar.emptyTitle) {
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
// 正在写的时候换了对话：取消，结果不要；正在改的那句留给那个对话，回去还在框里
function arStop() {
  if (!ar.busy) return;
  window.wa.trReplyCancel();
  ar.run += 1;
  if (ar.pend && ar.pendTyped && !ar.ask.trim()) ar.ask = ar.pend; // 快捷按钮的那句不放回框里
  ar.used = '';
}

// ---- 起草、接着改 ----
function arFail(r, back) {
  ar.busy = ''; ar.pend = ''; ar.pendBy = ''; ar.pendTyped = false;
  if (back && !ar.ask.trim()) ar.ask = back; // 改的那句放回框里
  if (r && r.kind === 'cancel') { ar.msg = ''; return arRender(true); }
  ar.msg = (r && r.error) || '没写出来，再试一次';
  ar.bad = !(r && r.kind === 'quota'); // 额度用完是黄字
  ar.warn = !ar.bad;
  ar.detail = (r && r.detail) || '';
  ar.showCur = true; // 出错的字会把列表往上推：把正在看的那一版留在看得见的地方
  arRender(true);
}
// 中文意思和回复一样、或回复大半是汉字（客户写中文）时卡片上不显示，见 arCard
function arAdd(r, by) {
  const n = (ar.versions.length ? ar.versions[ar.versions.length - 1].n : 0) + 1;
  ar.versions.push({ n, reply: r.reply, zh: r.zh || '', by, edited: false });
  ar.cur = n;
  arTrim();
  Object.assign(ar, { busy: '', pend: '', pendBy: '', pendTyped: false, msg: '', bad: false, warn: false, used: '', top: true });
  arSave();
  arRender(true);
}
async function arDraft() {
  const st = dk.st;
  if (ar.busy || !st || ar.versions.length) return;
  if (!ar.cap || arOver()) return arRender(true); // 页上还是旧样子（写字时跳过的重画）：画上，让人看到为什么不写
  const gist = ar.ask.trim();
  const target = arTarget(st);
  const p = { run: ++ar.run };
  Object.assign(ar, { busy: 'draft', msg: '', bad: false, warn: false });
  arRender(true);
  let r;
  try { r = await window.wa.trReply({ accountId: st.accountId, chatKey: st.chatKey || '', gist, target }); } catch { r = null; }
  if (p.run !== ar.run) return; // 换了对话（新开的空对话认出来不算换）
  if (!r || r.error) return arFail(r, '');
  ar.ask = '';
  arAdd(r, gist);
}
// ask：发给 AI 的话；by：版本列表里显示的（快捷按钮显示按钮上的字）
async function arRefine(ask, by = ask) {
  const st = dk.st;
  ask = String(ask || '').trim();
  const v = arShown();
  if (!ask || !v || ar.busy || !st) return;
  if (!ar.cap || arOver()) return arRender(true);
  arGapEnd();
  const typed = ar.ask.trim() === ask;
  const target = arTarget(st);
  const p = { run: ++ar.run };
  Object.assign(ar, { busy: 'refine', pend: ask, pendBy: by, pendTyped: typed, msg: '', bad: false, warn: false, recall: -1 });
  if (typed) ar.ask = '';
  ar.top = false;
  arRender(true);
  arScrollVers();
  let r;
  try { r = await window.wa.trReply({ accountId: st.accountId, chatKey: st.chatKey || '', gist: '', target, draft: v.reply, ask }); } catch { r = null; }
  if (p.run !== ar.run) return;
  if (!r || r.error) return arFail(r, typed ? ask : '');
  if (typed) { ar.asks = ar.asks.filter((a) => a !== ask); ar.asks.push(ask); }
  arAdd(r, by);
}

// ---- 待填的空位 ----
// 点「待填」里的一个：回复框里选中那个空位，滚到看得见。填完（离开回复框或点下一个）把填的字换进中文意思的同一个空位
function arGapPick(i) {
  arGapEnd();
  const v = arShown();
  const box = $panel.querySelector('.ar-reply');
  const g = v && arGaps(v.reply)[i];
  if (!g || !box) return;
  ar.gap = { n: v.n, label: g.text, before: v.reply.slice(0, g.start), after: v.reply.slice(g.end) };
  box.focus({ preventScroll: true });
  box.setSelectionRange(g.start, g.end);
  arScrollTo(box, g.start);
  const card = box.closest('.dk-card');
  if (card) card.scrollIntoView({ block: 'nearest' });
}
// 回复框里滚到第 at 个字：用一个同样的框（同样的宽度和字）量前面的字有多高
function arScrollTo(box, at) {
  const m = box.cloneNode();
  m.value = `${box.value.slice(0, at)}.`;
  Object.assign(m.style, { position: 'absolute', visibility: 'hidden', width: `${box.clientWidth}px`, height: '0', minHeight: '0', fieldSizing: 'fixed' });
  box.parentNode.append(m);
  const y = m.scrollHeight;
  m.remove();
  const line = parseFloat(getComputedStyle(box).lineHeight) || 21;
  if (y - line < box.scrollTop || y > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, y - line * 2);
}
// 填完一个空位：前后的字都没动，中间填的就是这个空位的
function arGapEnd() {
  const g = ar.gap;
  ar.gap = null;
  if (!g) return;
  const v = ar.versions.find((x) => x.n === g.n);
  if (!v) return;
  const t = v.reply;
  if (!t.startsWith(g.before) || !t.endsWith(g.after) || t.length < g.before.length + g.after.length) return;
  const fill = t.slice(g.before.length, t.length - g.after.length).trim();
  if (!fill || fill.includes('【') || fill === g.label) return;
  const i = v.zh.indexOf(g.label);
  if (i < 0) return;
  v.zh = v.zh.slice(0, i) + fill + v.zh.slice(i + g.label.length);
  const zh = $panel.querySelector('.ar-zh');
  if (zh) zh.textContent = v.zh;
  arSave();
}
function arGapRow(v) {
  const gaps = arGaps(v.reply);
  if (!gaps.length) return h('div', { class: 'ar-gaps', hidden: true });
  return h('div', { class: 'ar-gaps' }, h('span', { class: 'dk-label' }, '待填'),
    gaps.map((g, i) => h('button', { class: 'ar-gap', type: 'button', disabled: ar.busy === 'refine', onclick: () => arGapPick(i) }, g.text)));
}

// ---- 放进输入框、清空 ----
async function arInsert() {
  const v = arShown();
  if (!v || ar.busy === 'refine') return;
  if (arGaps(v.reply).length) {
    // 还有空位没填：选中第一个，待填那一行淡入一次；不放、不报错
    arGapPick(0);
    const row = $panel.querySelector('.ar-gaps');
    if (row) fxPlay(row, 'fx-fade');
    return;
  }
  arGapEnd();
  const key = ar.key;
  await panelInsert(v.reply);
  ar.msg = pn.msg; ar.bad = pn.bad; ar.detail = ''; pn.msg = '';
  if (!ar.bad && ar.msg && key === ar.key) { ar.used = JSON.stringify(arData()); arFlush(); } // 用掉了：删掉存的，这次还留在页上
  arRender(true);
}
function arClear() {
  if (ar.busy) return;
  const old = { ...arData(), versions: ar.versions.map((v) => ({ ...v })), asks: [...ar.asks] };
  const key = ar.key;
  Object.assign(ar, { versions: [], cur: 0, asks: [], ask: '', msg: '', bad: false, used: '', gap: null });
  arFlush();
  arRender(true);
  showUndo('已清空', 'panel', () => {
    if (ar.key !== key || ar.busy) return;
    Object.assign(ar, { versions: old.versions, cur: old.cur, asks: old.asks, ask: old.ask, top: true });
    arFlush();
    arRender(true);
  });
}

// ---- 两个选择：读最近几条聊天、留几版（所有对话共用）----
// 读几条只在还没起草时的「AI 会看」里选：放在「接着改」那一行 350px 放不下（2026-12-04 量过，会被截成「最近 20 ...」）
function arSetPrefs(p) {
  ar.prefs = { ...ar.prefs, ...p };
  if (window.wa.aiPrefs) window.wa.aiPrefs(p);
  if (p.keep) { arTrim(); arSave(); }
  arRender(true);
}
function arMsgsSel() {
  const sel = h('select', { class: 'dk-lang ar-sel', 'aria-label': 'AI 读最近几条聊天', onchange: (e) => arSetPrefs({ msgs: Number(e.target.value) }) },
    [10, 20, 40].map((n) => h('option', { value: String(n) }, `最近 ${n} 条`)));
  sel.value = String(ar.prefs.msgs || 20);
  return sel;
}
function arKeepSel() {
  const sel = h('select', { class: 'dk-lang ar-sel', 'aria-label': '每个对话留几版', onchange: (e) => arSetPrefs({ keep: Number(e.target.value) }) },
    [3, 5, 10].map((n) => h('option', { value: String(n) }, `留 ${n} 版`)));
  sel.value = String(ar.prefs.keep || 5);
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
// 还没起草：AI 会看什么
function arReads(st) {
  const c = st.aiCtx || {};
  const rows = [['对话', arMsgsSel()], c.note ? ['备注', '有'] : null, c.phrases ? ['话术', `${c.phrases} 条`] : null, ['回复用', arTarget(st)]].filter(Boolean);
  return h('div', { class: 'ar-sec' }, h('span', { class: 'dk-label' }, 'AI 会看'),
    h('dl', { class: 'ar-kv' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])));
}
// 回复本身大半是汉字（客户写中文，不算 【…】 待填）：中文意思不用再列一遍
function arMostlyZh(text) {
  const s = String(text || '').replace(/【[^】]*】/g, '');
  const letters = (s.match(/\p{L}/gu) || []).length;
  return letters > 0 && (s.match(/\p{Script=Han}/gu) || []).length > letters / 2;
}
function arCard(v) {
  const busy = ar.busy === 'refine';
  const edited = h('span', { class: 'dk-edited', hidden: !v.edited }, '已手动修改');
  const box = h('textarea', { class: 'ar-reply', 'data-k': 'reply', maxlength: '4000', readonly: busy, 'aria-label': '回复' }, v.reply);
  box.addEventListener('input', () => {
    v.reply = box.value;
    const g = ar.gap;
    const inGap = g && g.n === v.n && v.reply.startsWith(g.before) && v.reply.endsWith(g.after) && v.reply.length >= g.before.length + g.after.length;
    if (!inGap && !v.edited) { v.edited = true; edited.hidden = false; const tag = $panel.querySelector('.ar-zhbox .dk-dim'); if (tag) tag.hidden = false; }
    const row = $panel.querySelector('.ar-gaps');
    if (row) row.replaceWith(arGapRow(v));
    arSave();
  });
  box.addEventListener('blur', arGapEnd);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); arInsert(); }
  });
  const copy = h('button', { class: 'dk-tool', title: '复制', 'aria-label': '复制', onclick: async () => {
    if (box.value && await window.wa.panelCopy(box.value)) copyFlash(copy);
  } }, icon('copy', 18));
  const zh = String(v.zh || '').trim();
  const showZh = !!zh && zh !== String(v.reply || '').trim() && !arMostlyZh(v.reply);
  return h('div', { class: 'dk-card ar-card' },
    h('div', { class: 'dk-field' }, box, h('div', { class: 'dk-tools' }, copy, h('span', { class: 'dk-status' }, edited))),
    arGapRow(v),
    showZh ? h('div', { class: 'ar-zhbox' },
      h('div', { class: 'ar-head' }, h('span', { class: 'dk-label' }, '中文意思'), h('span', { class: 'dk-dim', hidden: !v.edited }, '改之前的')),
      h('div', { class: 'ar-zh' }, v.zh)) : null);
}
// 版本：最新的在最上面（正在改的那一行在它上面），900×600 下新的一版不会落到看不见的地方
function arVersions() {
  const rows = [...ar.versions].reverse().map((v) => {
    const on = v.n === ar.cur;
    return h('button', { class: `ar-ver${on ? ' on' : ''}`, type: 'button', 'aria-current': on ? 'true' : null, disabled: ar.busy === 'refine' && !on,
      onclick: () => { if (on) return; arGapEnd(); ar.cur = v.n; ar.showCur = true; arSave(); arRender(true); } },
    h('span', { class: 'ar-n' }, String(v.n)),
    h('span', { class: 'ar-by' }, v.by || '起草'),
    v.edited ? h('span', { class: 'ar-tag' }, '已改') : null);
  });
  const pend = ar.busy === 'refine' ? h('div', { class: 'ar-ver ar-pend' },
    h('span', { class: 'ar-n' }, h('span', { class: 'mb-spin', 'aria-hidden': 'true' })),
    h('span', { class: 'ar-by' }, ar.pendBy || ar.pend),
    h('button', { class: 'dk-link', type: 'button', onclick: () => window.wa.trReplyCancel() }, '取消')) : null;
  return h('div', { class: 'ar-sec' },
    h('div', { class: 'ar-head' }, h('span', { class: 'dk-label' }, '版本'), arKeepSel()),
    h('div', { class: 'ar-vers' }, pend, rows));
}
function arAskKeys(box, send) {
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' || e.isComposing || !ar.asks.length) return;
    // 空框（或正在翻以前的）按 ↑：一句句往前找回改过的话
    const showing = ar.recall >= 0 && box.value === ar.asks[ar.asks.length - 1 - ar.recall];
    if (box.value && !showing) return;
    e.preventDefault();
    ar.recall = Math.min(ar.recall + 1, ar.asks.length - 1);
    box.value = ar.asks[ar.asks.length - 1 - ar.recall];
    ar.ask = box.value;
  });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; // 输入法选字时的回车不算
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); if (ar.versions.length) arInsert(); return; }
    if (e.shiftKey) return; // 换行
    e.preventDefault();
    send();
  });
  box.addEventListener('input', () => { ar.ask = box.value; ar.recall = -1; arSave(); });
}
function arBar(st) {
  const over = arOver();
  if (!ar.versions.length) {
    const drafting = ar.busy === 'draft';
    const gist = h('textarea', { class: 'ar-ask ar-gist', 'data-k': 'ask', rows: '3', maxlength: '1000', readonly: drafting, disabled: over, 'aria-label': '要点' }, ar.ask);
    arAskKeys(gist, arDraft);
    return h('div', { class: 'ar-bar' },
      h('span', { class: 'dk-label' }, '要点'),
      gist,
      h('div', { class: 'ar-act' }, drafting
        ? h('button', { class: 'dk-btn ar-busy', type: 'button', onclick: () => window.wa.trReplyCancel() }, h('span', { class: 'mb-spin', 'aria-hidden': 'true' }), '起草中… 取消')
        : h('button', { class: 'btn primary', type: 'button', disabled: over, onclick: arDraft }, '起草回复')));
  }
  const off = ar.busy === 'refine' || over;
  const ask = h('textarea', { class: 'ar-ask', 'data-k': 'ask', rows: '1', maxlength: '300', disabled: off, 'aria-label': '要怎么改' }, ar.ask);
  arAskKeys(ask, () => arRefine(ask.value));
  const quick = (label, text = label) => h('button', { class: 'dk-btn', type: 'button', disabled: off, onclick: () => arRefine(text, label) }, label);
  return h('div', { class: 'ar-bar' },
    h('div', { class: 'ar-row' }, h('span', { class: 'dk-label' }, '接着改'), quick('换个说法', AR_REDO), quick('短一点'), quick('正式点')),
    h('div', { class: 'ar-row ar-askrow' }, ask, h('button', { class: 'dk-btn', type: 'button', disabled: off, onclick: () => arRefine(ask.value) }, '改一版')),
    h('div', { class: 'ar-act' },
      h('button', { class: 'dk-link', type: 'button', disabled: !!ar.busy, onclick: arClear }, '清空'),
      h('button', { class: 'btn primary', type: 'button', disabled: ar.busy === 'refine', title: '放进当前聊天框，不会发送', onclick: arInsert }, '放进输入框')));
}
// 开始改：把「版本」那一块滚到看得见（正在改的那一行在最上面）
function arScrollVers() {
  const head = $panel.querySelector('.ar-vers');
  if (head) head.closest('.ar-sec').scrollIntoView({ block: 'nearest' });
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
  const acc = s.accounts.find((a) => a.id === s.activeId);
  const hint = arHint(st);
  // 主进程每 2 秒推一次状态：只有换了对话、提示变了、额度、选择、（还没起草时）AI 会看的内容变了才重画
  const base = JSON.stringify([st.accountId, st.chatKey, hint]);
  const sig = JSON.stringify([base, !!st.aiOver, ar.versions.length ? null : st.aiCtx, ar.prefs, arTarget(st)]);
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
  const oldTop = host.querySelector('.ar-top');
  const keepScroll = oldTop ? oldTop.scrollTop : 0;
  if (hint) { host.replaceChildren(h('p', { class: `hint dk-hint${hint[1] ? ' bad' : ''}` }, hint[0])); return; }
  const v = arShown();
  const top = h('div', { class: 'ar-top' }, v ? [arCard(v), arVersions()] : arReads(st));
  const over = arOver();
  const msg = over ? h('div', { class: 'pn-msg ar-msg warn' }, '本月额度用完了，请找管理员')
    : ar.msg ? fx('ar-msg', ar.msg, h('div', { class: `pn-msg ar-msg${ar.bad ? ' bad' : ar.warn ? ' warn' : ''}` }, ar.msg, ar.bad ? rawDetail(ar.detail) : null)) : null;
  host.replaceChildren(h('div', { class: 'ar' }, ...kids(top, msg, arBar(st))));
  top.scrollTop = ar.top ? 0 : keepScroll;
  ar.top = false;
  if (ar.showCur) { const on = top.querySelector('.ar-ver.on'); if (on) on.scrollIntoView({ block: 'nearest' }); }
  ar.showCur = false;
  if (focusK) {
    const el = host.querySelector(`[data-k="${focusK}"]`);
    if (el && !el.disabled) { el.focus({ preventScroll: true }); if (sel) el.setSelectionRange(sel[0], sel[1]); }
  }
}
