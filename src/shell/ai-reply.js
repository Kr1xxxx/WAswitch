// 右侧工作台的「AI 回复」页（v2 折叠真对话版 + 暖纸一体化多模型底盒）：
// 1) 取消独立 36px 子顶栏，将「10/20/40 条」与「新对话」收进右侧页签栏 .wb-tabs 末尾空槽（非 AI 页签时不显示）。
// 2) 未开聊（0 轮）：展示客户刚发来最近 3 句 + 一键「帮我起草一条回复」，底部输入卡片可直接打字回车开聊。
// 3) 开聊后自动集合折叠：客户原话收成顶部一行可点击折叠条；对话 >= 2 轮时始终仅展开最新 1 轮，更早轮次自动集合进一条折叠分组条，发新轮自动并入并更新计数。
// 4) 取消「选中那一版」与待填项锁死：每张建议回复白卡（含展开的历史卡）均完整渲染外文回复（可直接微调）、中文意思、独立「放进输入框」与「复制」按钮；
//    含【交期】等待填项仅柔和标黄，绝不阻断「放进输入框」；点完「放进输入框」不清空右侧对话记录（7 天内持久保留）。
// 5) 底部暖纸双层同心输入盒：左下角仅在多模型可用（>=2 个具体模型）时显示轻量模型触发器与向上单选菜单，单模型/老服务端整块隐藏；右下角放圆形发送/停止按钮。
// 6) 复制粘贴友好：arRender 内置活跃选区重绘保护，防止 2 秒轮询冲掉拖选文字。
// 这个文件在 shell.js 之前加载，用到的 h、kids、s、pn、dk、$panel、panelInsert、showUndo、rawDetail 等在运行时调用。

const AR_GAP = /【[^】\n]{1,20}】/g; // AI 留的待填项（价格、交期等）
const AR_KEEP_MAX = 20; // 与 ai-replies.js 的 ROUNDS_MAX 保持一致
const AR_SEL_STALE_MS = 15000; // 活跃选区重绘保护超时兜底，避免长期选中卡死状态更新
const AR_MODEL_RE = /^(?:auto|[a-z0-9_-]{1,32}:[a-zA-Z0-9._:/-]{1,96})$/;
const AR_QUICK_DRAFT_ASK = '结合最近聊天，帮我直接起草一条自然得体的回复';
const AR_QUICK_DRAFT_LABEL = '帮我回';
const AR_REGEN_LABEL = '换一版';

const ar = {
  cap: false, // 服务器开通了 AI 回复：显示这一页
  acc: null,
  key: '', // `${号}|${chatKey}`，chatKey 为空表示尚未识别出的新对话
  emptyTitle: '', // 未识别出 chatKey 时记住当前对话标题，识别出来同人才归属
  turns: [], // 从旧到新：{ who:'me', kind:'ask', text, label? } / { who:'ai', kind:'draft', reply, zh, say?, edited } / { who:'ai', kind:'answer', text }
  ask: '', // 底部框里未发出的草稿
  prefs: { msgs: 20, model: 'auto' }, // 读最近几条聊天 + 选用的模型（主进程持久化，所有对话共用）
  models: [], // 服务器下发的可选模型白名单 [{ id, label, hint }]
  defaultModel: '', // 服务器默认模型 id
  menuOpen: false, // 底部模型单选菜单是否展开
  busy: false,
  pend: null, // 正在等待 AI 的这一轮：{ text, label }
  pendTyped: false, // 本轮是业务员自己打的字：出错或换对话时放回输入框
  pendPrevSeen: '', // 发本轮前的 seenIncoming：失败/取消时恢复，避免新消息提示条丢失
  run: 0, // 请求序号：换对话或取消后丢弃晚到结果
  msg: '',
  bad: false,
  warn: false,
  ok: false,
  detail: '',
  sent: '', // 上次写盘的 JSON 快照
  timer: null,
  recall: -1, // 按 ↑ 找回自己说过的第几句
  gap: null, // 光标落入某张白卡待填项时的同步辅助状态（绝不阻断放进输入框）
  ctxOpen: false, // 开聊后顶部「客户刚发来 N 句」折叠条是否展开
  earlierOpen: false, // >= 2 轮时「更早 N 轮对话」折叠组是否展开
  seenIncoming: '', // 上次与 AI 对话时看到的客户最新消息指纹
  initSeen: false, // 刚加载旧盘（未记录 seenIncoming）时首次同步基准，不误弹新消息条
  hasNewIncoming: false, // 客户刚发了新消息的提示条
  selStale: false, // 活跃选区保护期间跳过了非强制重绘
  selGuardAt: 0, // 活跃选区保护首次延后重绘的时间戳
  selGuardTimer: null, // 超时兜底定时器（AR_SEL_STALE_MS）
  putDoneIdx: -1, // 刚刚点「放进输入框」成功的白卡索引，用于短暂反馈
  putDoneTimer: null,
  bottom: false, // 下次重绘滚动到底部
  scrollTop: false, // 展开更早对话后滚到顶部
};

const arVisible = () => !!(s && s.panelOpen && s.panelTab === 'ai' && !s.locked && s.page === 'account');
const arData = () => {
  const out = { turns: ar.turns, ask: ar.ask };
  if (ar.seenIncoming) out.seenIncoming = ar.seenIncoming;
  return out;
};
const arHas = () => ar.turns.length > 0 || !!ar.ask.trim();
const arOver = () => !!(dk.st && dk.st.aiOver);
const arTarget = (st) => (dockManual(st) && st.target !== '中文' ? st.target : st.autoTarget || '英语');
const arChatReady = (st = dk.st) => !!(st && st.accountId && !arHint(st));
const arCanQuickDraft = (st = dk.st) => !!(ar.cap && !ar.busy && !arOver() && arChatReady(st));

function arQuickDraft() {
  if (!arCanQuickDraft()) return;
  arSend(AR_QUICK_DRAFT_ASK, AR_QUICK_DRAFT_LABEL);
}

function arRegenAsk(replyText) {
  const prev = String(replyText || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!prev) return '请换一种表达方式和角度重新起草一版回复，不要重复上一版句式。';
  return `请换一种表达方式和角度重新起草一版回复，不要重复这版句式：「${prev}」`;
}

function arRegen(turnIdx) {
  const v = ar.turns[turnIdx];
  if (!v || v.kind !== 'draft' || !arCanQuickDraft()) return;
  arGapEnd();
  arSend(arRegenAsk(v.reply), AR_REGEN_LABEL);
}

function arCleanModels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= 20) break;
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && AR_MODEL_RE.test(item.id.trim()) ? item.id.trim() : '';
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 40) : '';
    const hint = typeof item.hint === 'string' ? item.hint.trim().slice(0, 16) : '';
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, hint });
  }
  return out;
}
function arHasModelPicker(models = ar.models) {
  if (!Array.isArray(models) || models.length <= 1) return false;
  let concrete = 0;
  for (const m of models) if (m && m.id && m.id !== 'auto') concrete += 1;
  return concrete > 1;
}
function arActiveModel() {
  if (!arHasModelPicker(ar.models)) return null;
  const want = ar.prefs.model || 'auto';
  return ar.models.find((m) => m.id === want)
    || ar.models.find((m) => m.id === 'auto')
    || ar.models[0];
}

function arGaps(text) {
  return [...String(text || '').matchAll(AR_GAP)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

function arIncomingSig(st) {
  const ctx = st && st.aiCtx;
  if (!ctx) return '';
  if (typeof ctx.incomingSig === 'string' && ctx.incomingSig) return ctx.incomingSig;
  if (Array.isArray(ctx.last) && ctx.last.length) return `last:${JSON.stringify(ctx.last)}`;
  return '';
}

function arSyncIncoming(st) {
  const cur = arIncomingSig(st);
  if (!ar.turns.length) {
    ar.hasNewIncoming = false;
    ar.seenIncoming = cur;
    ar.initSeen = false;
    return;
  }
  if (ar.initSeen) {
    ar.initSeen = false;
    if (!ar.seenIncoming) ar.seenIncoming = cur;
  }
  if (cur && cur !== ar.seenIncoming) {
    ar.hasNewIncoming = true;
  } else if (!cur || cur === ar.seenIncoming) {
    ar.hasNewIncoming = false;
  }
}

// ---- 持久化（放进输入框不再删除，7 天保留期内持续保存） ----
function arFlush() {
  clearTimeout(ar.timer);
  ar.timer = null;
  const [acc, chat] = ar.key.split('|');
  if (!acc || !chat || !window.wa.aiDraft) return;
  const cur = JSON.stringify(arData());
  const json = !arHas() ? 'null' : cur;
  if (json === ar.sent) return;
  ar.sent = json;
  window.wa.aiDraft(acc, chat, json === 'null' ? null : arData());
}
function arSave() {
  clearTimeout(ar.timer);
  ar.timer = setTimeout(arFlush, 300);
}
window.addEventListener('beforeunload', arFlush);

// 内部按安全上限裁剪轮次（不暴露「留几轮」设置）
function arTrim() {
  const mine = ar.turns.map((t, i) => (t.who === 'me' ? i : -1)).filter((i) => i >= 0);
  if (mine.length > AR_KEEP_MAX) {
    ar.turns = ar.turns.slice(mine[mine.length - AR_KEEP_MAX]);
  }
}

function arLoad(d) {
  d = d || {};
  clearTimeout(ar.putDoneTimer);
  ar.putDoneTimer = null;
  arClearSelGuard();
  const turns = Array.isArray(d.turns) ? d.turns.map((t) => ({ ...t })) : [];
  const seen = typeof d.seenIncoming === 'string' ? d.seenIncoming : '';
  Object.assign(ar, {
    turns,
    ask: d.ask || '',
    busy: false, pend: null, pendTyped: false, pendPrevSeen: '', menuOpen: false,
    msg: '', bad: false, warn: false, ok: false, detail: '',
    recall: -1, gap: null,
    ctxOpen: false, earlierOpen: false,
    seenIncoming: seen,
    initSeen: turns.length > 0 && !seen,
    hasNewIncoming: false,
    putDoneIdx: -1,
    bottom: true, scrollTop: false,
  });
  arTrim();
  ar.sent = JSON.stringify(arData());
}

// 主进程推送新状态：换号或换对话时保存上一个对话并切到新对话
function arAdopt(st) {
  const cap = !!(st && st.accountId && st.aiReply);
  const models = st && Array.isArray(st.aiModels) ? arCleanModels(st.aiModels) : [];
  ar.models = models;
  ar.defaultModel = st && typeof st.aiDefaultModel === 'string' ? st.aiDefaultModel.trim() : '';
  if (!arHasModelPicker(models)) ar.menuOpen = false;
  if (st && st.aiPrefs) {
    const msgs = [10, 20, 40].includes(st.aiPrefs.msgs) ? st.aiPrefs.msgs : 20;
    const rawModel = typeof st.aiPrefs.model === 'string' && AR_MODEL_RE.test(st.aiPrefs.model.trim()) ? st.aiPrefs.model.trim() : 'auto';
    const model = arHasModelPicker(models)
      ? (models.some((m) => m.id === rawModel) ? rawModel : (models.some((m) => m.id === 'auto') ? 'auto' : models[0].id))
      : 'auto';
    ar.prefs = { msgs, model };
  } else if (arHasModelPicker(models) && !models.some((m) => m.id === ar.prefs.model)) {
    ar.prefs = { msgs: ar.prefs.msgs, model: models.some((m) => m.id === 'auto') ? 'auto' : models[0].id };
  } else if (!arHasModelPicker(models) && ar.prefs.model !== 'auto') {
    ar.prefs = { msgs: ar.prefs.msgs, model: 'auto' };
  }
  if (cap !== ar.cap) {
    ar.cap = cap;
    if (s && !cap && s.panelTab === 'ai') window.wa.panelTab('translate', { passive: true });
    if (s && typeof refreshPanelHead === 'function') refreshPanelHead();
  }
  if (!st) return;
  if (st.aiOver) {
    ar.menuOpen = false;
    if (ar.warn) { ar.msg = ''; ar.warn = false; }
  }
  const key = st.accountId ? `${st.accountId}|${st.chatKey || ''}` : '';
  const title = String(st.title || '');
  if (key === ar.key) {
    if (!key || st.chatKey || !title) {
      arSyncIncoming(st);
      return;
    }
    if (!ar.emptyTitle) { ar.emptyTitle = title; arSyncIncoming(st); return; }
    if (title === ar.emptyTitle) { arSyncIncoming(st); return; }
    arStop();
    ar.menuOpen = false;
    arLoad(null);
    ar.emptyTitle = title;
    arSyncIncoming(st);
    arRender(true);
    return;
  }
  const [oldAcc, oldChat] = ar.key.split('|');
  // 尚未识别出 chatKey 时起草的内容，识别出同一人对话后归属到该对话
  if (ar.key && oldAcc === st.accountId && !oldChat && st.chatKey && !st.aiDraft && (arHas() || (ar.busy && ar.pend)) && ar.emptyTitle && title === ar.emptyTitle) {
    ar.key = key;
    ar.emptyTitle = '';
    ar.sent = '';
    arSyncIncoming(st);
    arSave();
    return;
  }
  arStop();
  ar.menuOpen = false;
  arFlush();
  ar.acc = st.accountId;
  ar.key = key;
  ar.emptyTitle = st.chatKey ? '' : title;
  arLoad(st.chatKey ? st.aiDraft : null);
  arSyncIncoming(st);
}

function arStop() {
  if (!ar.busy) return;
  window.wa.trReplyCancel();
  ar.run += 1;
  if (ar.pend && ar.pendTyped && !ar.ask.trim()) ar.ask = ar.pend.text;
}

// ---- 发送一轮 ----
function arFail(r, back) {
  const prevSeen = ar.pendPrevSeen;
  ar.busy = false; ar.pend = null; ar.pendTyped = false; ar.pendPrevSeen = '';
  if (back && !ar.ask.trim()) ar.ask = back;
  if (typeof prevSeen === 'string') {
    ar.seenIncoming = prevSeen;
    arSyncIncoming(dk.st);
  }
  if (r && r.kind === 'cancel') { ar.msg = ''; ar.bad = false; ar.warn = false; ar.ok = false; return arRender(true); }
  ar.msg = (r && r.error) || '没写出来，再试一次';
  ar.bad = !(r && r.kind === 'quota');
  ar.warn = !ar.bad;
  ar.ok = false;
  ar.detail = (r && r.detail) || '';
  ar.bottom = true;
  arRender(true);
}

async function arSend(text, label = '') {
  const st = dk.st;
  text = String(text || '').trim();
  if (ar.busy || !st) return;
  if (!label && !text) return;
  if (!ar.cap || arOver()) return arRender(true);
  arGapEnd();
  const typed = !label;
  const target = arTarget(st);
  const p = { run: ++ar.run };
  const turns = ar.turns.map((t) => ({ ...t }));
  const prevSeen = ar.seenIncoming;
  const curSig = arIncomingSig(st);
  Object.assign(ar, {
    busy: true,
    menuOpen: false,
    pend: { text, label },
    pendTyped: typed && !!text,
    pendPrevSeen: prevSeen,
    msg: '', bad: false, warn: false, ok: false, detail: '',
    recall: -1,
    ctxOpen: false,
    earlierOpen: false,
    seenIncoming: curSig,
    initSeen: false,
    hasNewIncoming: false,
    bottom: true,
    scrollTop: false,
  });
  if (typed) ar.ask = '';
  arSave();
  arRender(true);
  let r;
  try {
    const active = arActiveModel();
    const req = { accountId: st.accountId, chatKey: st.chatKey || '', target, turns, ask: text };
    if (active && active.id && active.id !== 'auto') req.model = active.id;
    r = await window.wa.trReply(req);
  } catch { r = null; }
  if (p.run !== ar.run) return;
  const sayText = r && (typeof r.say === 'string' && r.say.trim() ? r.say.trim() : (typeof r.answer === 'string' && r.answer.trim() ? r.answer.trim() : ''));
  const replyText = r && typeof r.reply === 'string' && r.reply.trim() ? r.reply.trim() : '';
  if (!r || r.error || (!replyText && !sayText)) return arFail(r, typed ? text : '');
  const mine = { who: 'me', kind: 'ask', text };
  if (label) mine.label = label;
  ar.turns.push(mine);
  if (replyText) {
    const draft = { who: 'ai', kind: 'draft', reply: replyText, zh: (r.zh || '').trim(), edited: false };
    if (sayText) draft.say = sayText;
    ar.turns.push(draft);
  } else {
    ar.turns.push({ who: 'ai', kind: 'answer', text: sayText });
  }
  arTrim();
  Object.assign(ar, {
    busy: false, pend: null, pendTyped: false, pendPrevSeen: '',
    msg: '', bad: false, warn: false, ok: false, detail: '',
    seenIncoming: curSig,
    bottom: true,
  });
  arSyncIncoming(dk.st);
  arSave();
  arRender(true);
}

// ---- 待填项柔和标黄与就地编辑同步（绝不阻断放进输入框） ----
function arGapPick(turnIdx, gapIdx, box) {
  arGapEnd();
  const v = ar.turns[turnIdx];
  const g = v && v.kind === 'draft' && arGaps(v.reply)[gapIdx];
  if (!g || !box) return;
  ar.gap = { i: turnIdx, label: g.text, before: v.reply.slice(0, g.start), after: v.reply.slice(g.end) };
  box.focus({ preventScroll: true });
  box.setSelectionRange(g.start, g.end);
}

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
  const card = $panel && $panel.querySelector(`.ar-card[data-turn-idx="${g.i}"]`);
  const zh = card && card.querySelector('.ar-zh');
  if (zh) zh.replaceChildren(...arZhText(v.zh));
  arSave();
}

const AR_NAV = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
function arCaretGap(turnIdx, box) {
  if (box.selectionStart !== box.selectionEnd) return;
  const at = box.selectionStart;
  const i = arGaps(box.value).findIndex((g) => at > g.start && at < g.end);
  if (i >= 0) arGapPick(turnIdx, i, box);
}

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

// ---- 放进输入框（永不锁死、绝不清空对话）与新对话 ----
async function arInsert(turnIdx) {
  const v = ar.turns[turnIdx];
  if (!v || v.kind !== 'draft' || ar.busy) return;
  arGapEnd();
  const key = ar.key;
  const hasGaps = arGaps(v.reply).length > 0;
  await panelInsert(v.reply, { chatKey: key.split('|')[1] || '', title: dk.st ? dk.st.title || '' : '' });
  const ok = !pn.bad && !!pn.msg;
  const msg = pn.msg;
  const bad = pn.bad;
  pn.msg = '';
  if (key !== ar.key) return;
  if (ok && hasGaps) {
    ar.msg = '已放进输入框，含待填项，发送前记得补一下';
    ar.bad = false;
    ar.warn = true;
    ar.ok = false;
  } else {
    ar.msg = msg;
    ar.bad = bad;
    ar.warn = false;
    ar.ok = ok;
  }
  ar.detail = '';
  if (ok) {
    ar.putDoneIdx = turnIdx;
    clearTimeout(ar.putDoneTimer);
    ar.putDoneTimer = setTimeout(() => {
      ar.putDoneIdx = -1;
      ar.putDoneTimer = null;
      if (key !== ar.key) return;
      const btn = $panel && $panel.querySelector(`.ar-card[data-turn-idx="${turnIdx}"] .ar-put`);
      if (btn) { btn.classList.remove('done'); btn.textContent = '放进输入框'; }
    }, 1200);
  }
  arRender(true);
}

function arClear() {
  if (ar.busy || !ar.turns.length) return;
  ar.run += 1;
  const old = {
    turns: ar.turns.map((t) => ({ ...t })),
    ask: ar.ask,
    seenIncoming: ar.seenIncoming,
    hasNewIncoming: ar.hasNewIncoming,
  };
  const key = ar.key;
  clearTimeout(ar.putDoneTimer);
  ar.putDoneTimer = null;
  Object.assign(ar, {
    turns: [], ask: '', msg: '', bad: false, warn: false, ok: false, detail: '',
    gap: null, ctxOpen: false, earlierOpen: false, hasNewIncoming: false, menuOpen: false,
    seenIncoming: arIncomingSig(dk.st), putDoneIdx: -1, bottom: true,
  });
  arFlush();
  arRender(true);
  showUndo('已开启新对话', 'panel', () => {
    if (ar.key !== key || ar.busy) return;
    Object.assign(ar, {
      turns: old.turns, ask: old.ask,
      seenIncoming: old.seenIncoming, hasNewIncoming: old.hasNewIncoming,
      bottom: true,
    });
    arSyncIncoming(dk.st);
    arFlush();
    arRender(true);
  });
}

// ---- 偏好设置（读最近几条聊天 + 模型选择）与右侧页签栏槽位 ----
function arSetPrefs(p) {
  if (!p || typeof p !== 'object') return;
  const patch = {};
  let msgs = ar.prefs.msgs;
  let model = ar.prefs.model || 'auto';
  if ('msgs' in p && [10, 20, 40].includes(p.msgs)) { msgs = p.msgs; patch.msgs = msgs; }
  if ('model' in p && typeof p.model === 'string' && AR_MODEL_RE.test(p.model.trim())) {
    model = p.model.trim();
    patch.model = model;
  }
  ar.prefs = { msgs, model };
  if (window.wa.aiPrefs && Object.keys(patch).length) window.wa.aiPrefs(patch);
  arSyncTabTools();
  arRender(true);
}

// 收进右侧页签栏 .wb-tabs 末尾空槽的条数选择与「新对话」按钮（非 AI 页签时隐藏）
function arTabTools() {
  const sel = h('select', {
    class: 'ar-msgs-sel',
    'aria-label': 'AI 读最近几条聊天',
    title: 'AI 读最近几条聊天',
    disabled: arOver(),
    onchange: (e) => arSetPrefs({ msgs: Number(e.target.value) }),
  }, [10, 20, 40].map((n) => h('option', { value: String(n) }, `${n} 条`)));
  sel.value = String(ar.prefs.msgs || 20);
  const clearBtn = h('button', {
    class: 'ar-link ar-new-chat',
    type: 'button',
    disabled: ar.busy || !ar.turns.length,
    onclick: arClear,
  }, '新对话');
  return h('span', { class: 'wb-tools ar-tab-tools' }, sel, clearBtn);
}

function arSyncTabTools() {
  const box = $panel && $panel.querySelector('.wb-tabs .ar-tab-tools');
  if (!box) return;
  const sel = box.querySelector('.ar-msgs-sel');
  if (sel) {
    sel.disabled = arOver();
    if (document.activeElement !== sel) sel.value = String(ar.prefs.msgs || 20);
  }
  const clearBtn = box.querySelector('.ar-new-chat');
  if (clearBtn) clearBtn.disabled = ar.busy || !ar.turns.length;
}

// ---- 界面渲染 ----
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

function arMostlyZh(text) {
  const t = String(text || '').replace(/【[^】]*】/g, '');
  const letters = (t.match(/\p{L}/gu) || []).length;
  return letters > 0 && (t.match(/\p{Script=Han}/gu) || []).length > letters / 2;
}

const arZhText = (zh) => String(zh || '').split(/(【[^】\n]{1,20}】)/).map((x, i) => (i % 2 ? h('span', { class: 'ar-tok' }, x) : x)).filter(Boolean);
const arShowZh = (v) => { const zh = String(v.zh || '').trim(); return !!zh && zh !== String(v.reply || '').trim() && !arMostlyZh(v.reply); };

const AR_ICONS = {
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
  right: '<path d="M9 6l6 6-6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  chev: '<path d="M3 4.5l3 3 3-3"/>',
  check: '<path d="M3.5 8.5l3 3 6-6.5"/>',
};
function arIcon(name, size = 16) {
  const span = document.createElement('span');
  span.setAttribute('aria-hidden', 'true');
  span.style.display = 'flex';
  const vb = name === 'chev' ? '0 0 12 12' : name === 'check' ? '0 0 16 16' : '0 0 24 24';
  const sw = name === 'chev' ? '1.5' : name === 'check' ? '1.8' : '2';
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="${vb}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${AR_ICONS[name]}</svg>`;
  return span;
}

// 建议回复白卡：外文回复（支持微调与复制，待填项标黄）+ 中文意思 + 独立「放进输入框」与「复制」
function arDraftCard(v, idx) {
  const box = h('textarea', { class: 'ar-reply', 'data-k': `reply-${idx}`, maxlength: '4000', readonly: ar.busy, 'aria-label': '回复' }, v.reply);
  const edit = h('div', { class: 'ar-edit' }, h('div', { class: 'ar-mirror', 'aria-hidden': 'true' }), h('div', { class: 'ar-marks', 'aria-hidden': 'true' }), box);
  new ResizeObserver(() => arMirror(edit, v.reply)).observe(edit);

  const gapNote = h('span', { class: 'ar-gap-note' }, '含待填项');
  const syncGapNote = () => { gapNote.hidden = arGaps(v.reply).length === 0; };
  syncGapNote();

  const done = ar.putDoneIdx === idx;
  const put = h('button', {
    class: `btn primary ar-put${done ? ' done' : ''}`,
    type: 'button',
    disabled: ar.busy,
    title: '放进当前聊天框，不会发送',
    onclick: () => arInsert(idx),
  }, done ? '已放进' : '放进输入框');

  const regen = h('button', {
    class: 'ar-regen',
    type: 'button',
    disabled: !arCanQuickDraft(),
    onclick: () => arRegen(idx),
  }, AR_REGEN_LABEL);

  const copy = h('button', {
    class: 'ar-copy',
    type: 'button',
    onclick: async () => {
      if (box.value && await window.wa.panelCopy(box.value)) {
        copy.classList.add('ok');
        copy.textContent = '已复制';
        clearTimeout(copy._t);
        copy._t = setTimeout(() => { copy.classList.remove('ok'); copy.textContent = '复制'; }, 1200);
      }
    },
  }, '复制');

  box.addEventListener('input', () => {
    v.reply = box.value;
    arMirror(edit, v.reply);
    const g = ar.gap;
    const inGap = g && g.i === idx && v.reply.startsWith(g.before) && v.reply.endsWith(g.after) && v.reply.length >= g.before.length + g.after.length;
    if (!inGap) v.edited = true;
    syncGapNote();
    arSave();
  });
  box.addEventListener('blur', arGapEnd);
  box.addEventListener('mouseup', () => arCaretGap(idx, box));
  box.addEventListener('keyup', (e) => { if (!e.isComposing && AR_NAV.has(e.key) && !e.shiftKey) arCaretGap(idx, box); });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); arInsert(idx); }
  });

  return h('div', { class: 'ar-card', 'data-turn-idx': String(idx) },
    edit,
    arShowZh(v) ? h('div', { class: 'ar-zh' }, arZhText(v.zh)) : null,
    h('div', { class: 'ar-acts' }, put, regen, copy, gapNote));
}

// 把扁平 turns 组装成按轮次分组：[{ me, ai, meIdx, aiIdx, pend }]
function arRounds() {
  const rounds = [];
  for (let i = 0; i < ar.turns.length; i++) {
    const t = ar.turns[i];
    if (t.who === 'me') {
      rounds.push({ me: t, ai: null, meIdx: i, aiIdx: -1, pend: false });
    } else if (t.who === 'ai') {
      if (!rounds.length || rounds[rounds.length - 1].ai) {
        rounds.push({ me: { who: 'me', kind: 'ask', text: '' }, ai: t, meIdx: -1, aiIdx: i, pend: false });
      } else {
        rounds[rounds.length - 1].ai = t;
        rounds[rounds.length - 1].aiIdx = i;
      }
    }
  }
  if (ar.pend) {
    rounds.push({ me: { who: 'me', kind: 'ask', text: ar.pend.text, label: ar.pend.label }, ai: null, meIdx: -1, aiIdx: -1, pend: true });
  }
  return rounds;
}

// 渲染单轮对话块（展开的历史轮次显示轻标签「第 N 轮」）
function arRoundBlock(round, roundIndex, showTag) {
  const meText = round.me.label || round.me.text || '帮我起草一条回复';
  const aiChildren = [];
  if (round.pend) {
    const active = arActiveModel();
    const pendText = active && active.id !== 'auto' ? `正在用「${active.label}」起草…` : '正在起草…';
    aiChildren.push(h('div', { class: 'ar-b ar-ai ar-pend' }, h('span', { class: 'mb-spin', 'aria-hidden': 'true' }), h('span', null, pendText)));
  } else if (round.ai) {
    const parts = [];
    if (round.ai.kind === 'answer') {
      parts.push(h('div', { class: 'ar-ai-say' }, round.ai.text));
    } else if (round.ai.kind === 'draft') {
      if (round.ai.say) parts.push(h('div', { class: 'ar-ai-say' }, round.ai.say));
      parts.push(arDraftCard(round.ai, round.aiIdx));
    }
    aiChildren.push(h('div', { class: 'ar-b ar-ai' }, ...parts));
  }
  const tagText = showTag ? `第 ${roundIndex + 1} 轮${round.ai && round.ai.kind === 'draft' ? '' : ' 纯问答'}` : '';
  return h('div', { class: 'ar-round-block' },
    showTag ? h('span', { class: 'ar-round-tag' }, tagText) : null,
    h('div', { class: 'ar-b ar-me' }, meText),
    ...aiChildren);
}

// 对话最后一行状态/报错反馈
function arNote() {
  if (!ar.msg || arOver()) return null;
  const cls = `ar-note${ar.bad ? ' bad' : ar.warn ? ' warn' : ar.ok ? ' ok' : ''}`;
  return h('div', { class: cls }, h('span', null, ar.msg), ar.bad ? rawDetail(ar.detail) : null);
}

// 对话主区：0 轮空态 或 开聊后折叠栈 + 最新 1 轮
function arTalk(st) {
  const last = st.aiCtx && Array.isArray(st.aiCtx.last) ? st.aiCtx.last.slice(-3) : [];
  const rounds = arRounds();
  if (!rounds.length) {
    const over = arOver();
    const emptyKids = [];
    if (last.length) {
      emptyKids.push(h('div', { class: 'ar-ctx-head' }, h('span', null, `客户刚发来（最近 ${last.length} 句）`)));
      emptyKids.push(h('div', { class: 'ar-quotes' }, ...last.map((t) => h('div', { class: 'ar-q' }, t))));
    }
    emptyKids.push(h('button', {
      class: 'btn primary ar-draft-cta',
      type: 'button',
      disabled: over,
      onclick: () => {
        const typed = ar.ask.trim();
        if (typed) arSend(typed);
        else arSend('', '帮我起草一条回复');
      },
    }, '帮我起草一条回复'));
    const note = arNote();
    if (note) emptyKids.push(note);
    return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' },
      h('div', { class: 'ar-empty' }, ...emptyKids));
  }

  const foldBlocks = [];
  // 1) 开聊后：客户刚发来的原话自动收成顶部一行可点击折叠条
  if (last.length) {
    const open = !!ar.ctxOpen;
    foldBlocks.push(h('div', { class: `ar-fold-group${open ? ' open' : ''}`, 'data-fold': 'ctx' },
      h('button', {
        class: 'ar-fold-btn',
        type: 'button',
        'aria-expanded': open ? 'true' : 'false',
        onclick: () => { ar.ctxOpen = !ar.ctxOpen; arRender(true); },
      },
      h('span', { class: 'ar-fold-left' }, h('span', { class: 'ar-fold-arrow' }, arIcon(open ? 'down' : 'right', 12)), `客户刚发来 ${last.length} 句`),
      h('span', { class: 'ar-fold-action' }, open ? '收起' : '展开')),
      open ? h('div', { class: 'ar-fold-body' }, h('div', { class: 'ar-fold-quotes' }, ...last.map((t) => h('div', { class: 'ar-q' }, t)))) : null));
  }

  // 2) >= 2 轮：所有更早轮次自动集合进一条折叠分组条
  if (rounds.length >= 2) {
    const earlier = rounds.slice(0, -1);
    const draftCount = earlier.filter((r) => r.ai && r.ai.kind === 'draft').length;
    const open = !!ar.earlierOpen;
    const labelText = open
      ? `收起更早 ${earlier.length} 轮对话`
      : `更早 ${earlier.length} 轮对话${draftCount > 0 ? `（含 ${draftCount} 条建议）` : ''}`;
    foldBlocks.push(h('div', { class: `ar-fold-group${open ? ' open' : ''}`, 'data-fold': 'earlier' },
      h('button', {
        class: 'ar-fold-btn',
        type: 'button',
        'aria-expanded': open ? 'true' : 'false',
        onclick: () => {
          ar.earlierOpen = !ar.earlierOpen;
          if (ar.earlierOpen) ar.scrollTop = true;
          arRender(true);
        },
      },
      h('span', { class: 'ar-fold-left' }, h('span', { class: 'ar-fold-arrow' }, arIcon(open ? 'down' : 'right', 12)), labelText),
      h('span', { class: 'ar-fold-action' }, open ? '收起' : '展开')),
      open ? h('div', { class: 'ar-fold-body' }, ...earlier.map((r, idx) => arRoundBlock(r, idx, true))) : null));
  }

  const latest = rounds[rounds.length - 1];
  return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' },
    ...kids(
      foldBlocks.length ? h('div', { class: 'ar-fold-stack' }, ...foldBlocks) : null,
      h('div', { class: 'ar-spacer' }),
      h('div', { class: 'ar-latest' }, arRoundBlock(latest, rounds.length - 1, false)),
      arNote()));
}

// 底部客户新消息感知轻浮条
function arBanners() {
  if (!ar.hasNewIncoming || !ar.turns.length || arOver()) return null;
  return h('div', { class: 'ar-banners' },
    h('div', { class: 'ar-new-bar' },
      h('span', { class: 'ar-new-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'ar-new-text' }, '客户刚发了新消息，下一轮将对准最新内容'),
      h('button', {
        class: 'ar-new-btn',
        type: 'button',
        disabled: ar.busy,
        onclick: () => arSend('', '起草回复'),
      }, '起草回复')));
}

function arAskKeys(box) {
  const mine = () => ar.turns.filter((t) => t.who === 'me' && !t.label && t.text).map((t) => t.text);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' || e.isComposing) return;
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
    if (e.key !== 'Tab' || e.isComposing || e.keyCode === 229) return;
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (box.value.trim() || ar.busy || ar.menuOpen || !arCanQuickDraft()) return;
    e.preventDefault();
    if (box.value) { box.value = ''; ar.ask = ''; }
    arQuickDraft();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; // 输入法选字时的回车不算
    if (e.shiftKey) return;
    e.preventDefault();
    if (box.value.trim()) arSend(box.value);
  });
  box.addEventListener('input', () => { ar.ask = box.value; ar.recall = -1; arSave(); });
}

// ---- 底部一体化暖纸输入盒与向上模型单选菜单 ----
function arSyncModelMenu() {
  const composer = $panel && $panel.querySelector('.ar-composer');
  if (!composer) return;
  const trig = composer.querySelector('.ar-model-trig');
  const menu = composer.querySelector('.ar-model-menu');
  const open = !!(ar.menuOpen && arHasModelPicker(ar.models) && !ar.busy && !arOver());
  if (!open) ar.menuOpen = false;
  if (trig) trig.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (menu) menu.hidden = !open;
}

function arCloseModelMenu(refocus = false) {
  if (!ar.menuOpen) return;
  ar.menuOpen = false;
  arSyncModelMenu();
  if (refocus) {
    const trig = $panel && $panel.querySelector('.ar-model-trig');
    if (trig && !trig.disabled) trig.focus({ preventScroll: true });
  }
}

document.addEventListener('pointerdown', (e) => {
  if (!ar.menuOpen) return;
  if (e.target && e.target.closest && e.target.closest('.ar-composer')) return;
  arCloseModelMenu(false);
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !ar.menuOpen || !arVisible()) return;
  e.preventDefault();
  arCloseModelMenu(true);
});

function arModelMenu(active) {
  if (!arHasModelPicker(ar.models)) return null;
  const open = !!(ar.menuOpen && !ar.busy && !arOver());
  return h('div', { class: 'ar-model-menu', role: 'menu', 'aria-label': '选择 AI 模型', hidden: !open },
    ...ar.models.map((item) => {
      const checked = !!active && item.id === active.id;
      return h('button', {
        class: 'ar-model-item',
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': checked ? 'true' : 'false',
        'data-model-id': item.id,
        onclick: () => {
          ar.menuOpen = false;
          arSetPrefs({ model: item.id });
          const trig = $panel && $panel.querySelector('.ar-model-trig');
          if (trig && !trig.disabled) trig.focus({ preventScroll: true });
        },
      },
      h('span', { class: 'ar-mi-name' }, item.label),
      h('span', { class: 'ar-mi-right' },
        item.hint ? h('span', { class: 'ar-mi-hint' }, item.hint) : null,
        h('span', { class: 'ar-mi-chk', 'aria-hidden': 'true' }, arIcon('check', 14))));
    }));
}

// 底部暖纸双层同心输入盒：上多行输入 + 极简内嵌底栏（左下多模型触发器 / 右下圆形发送或停止按钮）
function arBox() {
  const over = arOver();
  const off = ar.busy || over;
  const ask = h('textarea', {
    class: 'ar-ask',
    'data-k': 'ask',
    rows: '1',
    maxlength: '1000',
    readonly: ar.busy,
    placeholder: '直接问我怎么回，或写要点按回车发送',
    'aria-label': '发给 AI 的话',
  }, ar.ask);
  arAskKeys(ask);
  const blank = () => !ask.value.trim();
  let send;
  if (ar.busy) {
    send = h('button', {
      class: 'ar-send stop',
      type: 'button',
      'data-k': 'send',
      title: '停止生成',
      'aria-label': '停止生成',
      onclick: () => window.wa.trReplyCancel(),
    }, arIcon('stop', 14));
  } else {
    send = h('button', {
      class: 'ar-send',
      type: 'button',
      'data-k': 'send',
      title: '发给 AI',
      'aria-label': '发给 AI',
      disabled: off || blank(),
      onclick: () => arSend(ask.value),
    }, arIcon('send', 15));
    const sync = () => { send.disabled = off || blank(); };
    ask.addEventListener('input', sync);
    ask.addEventListener('keyup', sync);
  }
  const active = arActiveModel();
  const trig = active ? h('button', {
    class: 'ar-model-trig',
    type: 'button',
    'data-k': 'model-trig',
    'aria-haspopup': 'menu',
    'aria-expanded': ar.menuOpen && !off ? 'true' : 'false',
    disabled: off,
    onclick: () => {
      if (off) return;
      ar.menuOpen = !ar.menuOpen;
      arSyncModelMenu();
    },
  },
  h('span', { class: 'ar-model-name' }, active.label),
  active.hint ? h('span', { class: 'ar-model-hint' }, active.hint) : null,
  h('span', { class: 'ar-model-chev', 'aria-hidden': 'true' }, arIcon('chev', 12))) : null;

  const canDraft = arCanQuickDraft();
  const quick = h('button', {
    class: 'ar-quick',
    type: 'button',
    'data-k': 'quick-draft',
    disabled: !canDraft,
    onclick: arQuickDraft,
  }, AR_QUICK_DRAFT_LABEL);

  return h('div', { class: 'ar-composer' },
    arModelMenu(active),
    h('div', { class: 'ar-shell' },
      h('div', { class: 'ar-box' },
        over ? h('div', { class: 'ar-over' }, '本月额度用完了，请找管理员') : ask,
        h('div', { class: 'ar-box-bar' },
          h('div', { class: 'ar-box-left' }, trig),
          h('div', { class: 'ar-box-right' }, quick, send)))));
}

// 原地同步底部新消息提示条：在输入区聚焦或选区保护暂缓全量重绘时，仍可即时增删 .ar-banners 且不碰 textarea
function arSyncBanners(host) {
  const wrap = host && host.querySelector('.ar');
  if (!wrap) return;
  const want = !!(ar.hasNewIncoming && ar.turns.length && !arOver());
  const old = wrap.querySelector('.ar-banners');
  if (!want) {
    if (old) old.remove();
    return;
  }
  if (old && old.querySelector('.ar-new-bar')) {
    const btn = old.querySelector('.ar-new-btn');
    if (btn) btn.disabled = ar.busy;
    return;
  }
  const next = arBanners();
  if (!next) return;
  const box = wrap.querySelector('.ar-composer');
  if (old) old.replaceWith(next);
  else if (box) wrap.insertBefore(next, box);
  else wrap.append(next);
}

// 活跃选区重绘保护：在 .ar-host 内拖选文字时暂缓非强制的 2 秒轮询重绘，选区清除或超 AR_SEL_STALE_MS 后自动补画
function arClearSelGuard() {
  ar.selStale = false;
  ar.selGuardAt = 0;
  clearTimeout(ar.selGuardTimer);
  ar.selGuardTimer = null;
}
function arSelected(host) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const hEl = host || ($panel && $panel.querySelector('.ar-host'));
  return !!hEl && (hEl.contains(sel.anchorNode) || hEl.contains(sel.focusNode));
}
document.addEventListener('selectionchange', () => {
  if (ar.selStale && !arSelected()) {
    arClearSelGuard();
    arRender(false);
  }
});

// 写字或下拉操作时跳过的重画：离开框时补上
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
  arSyncIncoming(st);
  const hint = arHint(st);
  const base = JSON.stringify([st.accountId, st.chatKey, hint]);
  const overFlag = st.aiOver ? '1' : '0';
  const overChanged = host.dataset.over !== undefined && overFlag !== host.dataset.over;
  const sig = JSON.stringify([base, !!st.aiOver, st.aiCtx ? st.aiCtx.last : null, arIncomingSig(st), ar.hasNewIncoming, ar.prefs, ar.models, arTarget(st)]);
  const modelsSig = JSON.stringify(ar.models);
  const modelsChanged = host.dataset.models !== undefined && modelsSig !== host.dataset.models;
  arSyncTabTools();
  if (!force && sig === host.dataset.sig && host.firstChild) return;
  if (!force && arSelected(host) && base === host.dataset.base && !overChanged) {
    const now = Date.now();
    if (!ar.selGuardAt) ar.selGuardAt = now;
    if (now - ar.selGuardAt < AR_SEL_STALE_MS) {
      ar.selStale = true;
      if (!ar.selGuardTimer) {
        ar.selGuardTimer = setTimeout(() => {
          ar.selGuardTimer = null;
          if (ar.selStale) arRender(false);
        }, Math.max(0, AR_SEL_STALE_MS - (now - ar.selGuardAt)));
      }
      arSyncBanners(host);
      return;
    }
  }
  arClearSelGuard();
  const ae = document.activeElement;
  const typing = ae && host.contains(ae) && ['TEXTAREA', 'SELECT'].includes(ae.tagName);
  if (!force && (typing || ar.menuOpen) && base === host.dataset.base && !overChanged && !modelsChanged) {
    arSyncBanners(host);
    return;
  }
  host.dataset.sig = sig;
  host.dataset.base = base;
  host.dataset.over = overFlag;
  host.dataset.models = modelsSig;
  const focusK = ae && host.contains(ae) && ae.dataset ? ae.dataset.k : '';
  const sel = focusK && 'selectionStart' in ae ? [ae.selectionStart, ae.selectionEnd] : null;
  const oldTalk = host.querySelector('.ar-talk');
  const keepScroll = oldTalk ? oldTalk.scrollTop : 0;
  const atEnd = !oldTalk || oldTalk.scrollTop + oldTalk.clientHeight >= oldTalk.scrollHeight - 2;
  if (hint) {
    ar.menuOpen = false;
    host.replaceChildren(h('p', { class: `hint dk-hint${hint[1] ? ' bad' : ''}` }, hint[0]));
    return;
  }
  const talk = arTalk(st);
  host.replaceChildren(h('div', { class: 'ar' }, ...kids(talk, arBanners(), arBox())));
  const follow = (fn, els) => { fn(); const ro = new ResizeObserver(fn); els.forEach((b) => ro.observe(b)); setTimeout(() => ro.disconnect(), 400); };
  if (ar.scrollTop) {
    talk.scrollTop = 0;
  } else if (ar.bottom || atEnd) {
    follow(() => { talk.scrollTop = talk.scrollHeight; }, talk.querySelectorAll('.ar-latest, .ar-empty, .ar-card'));
  } else {
    talk.scrollTop = keepScroll;
  }
  ar.bottom = false;
  ar.scrollTop = false;
  if (focusK) {
    const el = host.querySelector(`[data-k="${focusK}"]`);
    if (el && !el.disabled) { el.focus({ preventScroll: true }); if (sel) el.setSelectionRange(sel[0], sel[1]); }
  }
}
