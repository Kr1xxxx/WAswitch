// 右侧工作台的「AI 回复」页（自然滚动对话流 + 暖纸一体化多模型底盒）：
// 1) 没有单独的子顶栏：「读最近消息 10/20/40 条」在模型菜单模型列表下面（没有模型菜单时是输入框左下的下拉框），「新对话」在这一页最上面靠右（.ar-top，2026-12-22 从输入框左下挪上来），没有对话时不显示。
//    「思考 关/低/中/高」在「读最近消息」下面一行，只列这个模型能用的档，来财没给公司等级就不显示；只有一个模型时左下的按钮写「设置」，
//    点开的菜单里是读最近消息、思考、回复长度三行；改过的才写在按钮上（「40 条」「思考：低」「简洁」），和默认一样的不写（2026-12-22）。
// 2) 未开聊（0 轮）：展示客户刚发来最近 3 句，底部输入盒支持直接打字回车、空框按 Tab 或点击「帮我回」开聊。
// 3) 开聊后（>= 1 轮）：隐藏顶部客户原话区，所有轮次按从旧到新顺序全部自然展开滚动（最多保留 20 轮，顶部「新对话」可清空），发新轮自动滚到底部。
// 4) 取消「选中那一版」与待填项锁死：每张建议回复白卡均完整渲染外文回复（可直接微调）、中文意思、独立「放进输入框」「换一版」与「复制」按钮；
//    含【交期】等待填项仅柔和标黄，绝不阻断「放进输入框」；点完「放进输入框」不清空右侧对话记录（7 天内持久保留）。
// 5) 底部一层白输入框（14 圆角）：左下角仅在多模型可用（>=2 个具体模型）时显示轻量模型触发器与向上单选菜单，单模型/老服务端整块隐藏；右下角放唯一的「帮我回」起草按钮与圆形发送/停止按钮；客户发来新消息时在输入盒上方显示单行纯轻提示条。
// 6) 复制粘贴友好：arRender 内置活跃选区重绘保护，防止 2 秒轮询冲掉拖选文字。
// 这个文件在 shell.js 之前加载，用到的 h、icon、kids、s、pn、dk、$panel、panelInsert、showUndo、rawDetail 等在运行时调用。

const AR_GAP = /【[^】\n]{1,20}】/g; // AI 留的待填项（价格、交期等）
const AR_KEEP_MAX = 20; // 与 ai-replies.js 的 ROUNDS_MAX 保持一致
const AR_SEL_STALE_MS = 15000; // 活跃选区重绘保护超时兜底，避免长期选中卡死状态更新
const AR_MODEL_RE = /^(?:auto|[a-z0-9_-]{1,32}:[a-zA-Z0-9._:/-]{1,96})$/;
const AR_QUICK_DRAFT_ASK = '结合最近聊天，帮我直接起草一条自然得体的回复';
const AR_QUICK_DRAFT_LABEL = '帮我回';
// 输入框上面一排快捷起草：按业务员最近两周最常手打的几类话挑的（2026-12-21），点一下等于把这段话发给 AI
const AR_CHIPS = [
  ['follow', '跟进', '客户这段时间没回。结合最近聊天起草一条简短的跟进：一两句话，接着上次谈到的事问一个好回答的小问题，不客套、不催。直接起草，不用先问我。'],
  ['pay', '催付款', '账单或付款链接已经发给客户，客户还没付。起草一条简短的付款提醒：一两句话，不列订单明细，问付款是否顺利，付了马上安排。直接起草，不用先问我。'],
  ['quote', '报价', '按客户问到的款式和数量起草报价：不写开场白，每项一行「单价 x 数量 = 小计」，再一行运费、一行手续费、一行总价，最后最多一句问话。手续费按货款加运费算：PayPal 付 5%，阿里巴巴付 3%；聊天里看不出客户用哪种付款就用【】留空。资料里没有的价格不要编，用【】留空让我填。直接起草，不用先问我。'],
  ['confirm', '核对订单', '把聊天里已经定下来的订单内容列成清单请客户确认：不写开场白，一项一行（款式、卷度、粗细、长度、数量、包装），最后一句请客户确认。还没定的用【】标出来。直接起草，不用先问我。'],
  ['after', '售后', '客户反映了问题（质量、少发错发、丢件或延误）。起草一条简短的售后回复：两三句话，先道歉，再说怎么处理（重做、补发或优惠，具体用【】留空让我定），不解释原因、不推卸、不乱承诺。直接起草，不用先问我。'],
];
const AR_REGEN_LABEL = '换一版';
const AR_SHORTER_LABEL = '简洁点';
const AR_MSGS = [10, 20, 40]; // AI 读最近几条消息（ai-replies.js 的 MSGS_CHOICES）
const AR_THINK = ['off', 'low', 'medium', 'high']; // 思考等级（cloud-caps.js 的 THINK_LEVELS）
const AR_THINK_LABEL = { off: '关', low: '低', medium: '中', high: '高' };
// 回复长度（ai-replies.js 的 LEN_CHOICES）：选了简洁，每一版都让 AI 写短（translate-ipc.js 在本轮要求后补一句）
const AR_LENS = [['short', '简洁'], ['normal', '标准']];
const arLen = (v) => (AR_LENS.some(([k]) => k === v) ? v : 'normal');

const ar = {
  cap: false, // 服务器开通了 AI 回复：显示这一页
  acc: null,
  key: '', // `${号}|${chatKey}`，chatKey 为空表示尚未识别出的新对话
  emptyTitle: '', // 未识别出 chatKey 时记住当前对话标题，识别出来同人才归属
  req: null, // 最近发出的一条请求 { run, key }
  turns: [], // 从旧到新：{ who:'me', kind:'ask', text, label? } / { who:'ai', kind:'draft', reply, zh, say?, edited, aiText?, draftId? } / { who:'ai', kind:'answer', text }
  ask: '', // 底部框里未发出的草稿
  prefs: { msgs: 20, model: 'auto', thinking: '', len: 'normal' }, // 读最近几条聊天 + 选用的模型 + 自己选的思考等级（'' = 没选过，用公司的）+ 回复长度（主进程持久化，所有对话共用）
  think: null, // 来财给的思考等级 { level（公司的）, levels（当前模型能用的）, byModel（菜单里每个模型能用的） }，null = 不显示「思考」
  models: [], // 服务器下发的可选模型白名单 [{ id, label, hint }]
  defaultModel: '', // 服务器默认模型 id
  menuOpen: false, // 底部模型单选菜单是否展开
  menuByKey: false, // 这次是用回车、空格打开的：打开后焦点放进菜单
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
  seenIncoming: '', // 上次与 AI 对话时看到的客户最新消息指纹
  initSeen: false, // 刚加载旧盘（未记录 seenIncoming）时首次同步基准，不误弹新消息条
  hasNewIncoming: false, // 客户刚发了新消息的提示条
  selStale: false, // 活跃选区保护期间跳过了非强制重绘
  selGuardAt: 0, // 活跃选区保护首次延后重绘的时间戳
  selGuardTimer: null, // 超时兜底定时器（AR_SEL_STALE_MS）
  putDoneIdx: -1, // 刚刚点「放进输入框」成功的白卡索引，用于短暂反馈
  putDoneTimer: null,
  bottom: false, // 下次重绘滚动到底部
};

const arVisible = () => !!(s && s.panelOpen && s.panelTab === 'ai' && !s.locked && s.page === 'account');
const arData = () => {
  const out = { turns: ar.turns, ask: ar.ask };
  if (ar.seenIncoming) out.seenIncoming = ar.seenIncoming;
  return out;
};
const arHas = () => ar.turns.length > 0 || !!ar.ask.trim();
// 页里不能再写的原因：这个月额度用完了，或来财说 AI 回复开着但用不了（aiNote，来财的原话，只当文字放）
const arStopText = (st) => {
  if (!st) return '';
  if (st.aiOver) return '本月 AI 回复额度已用完，请找管理员';
  return typeof st.aiNote === 'string' ? st.aiNote : '';
};
const arOver = () => !!arStopText(dk.st);
const arTarget = (st) => (dockManual(st) && st.target !== '中文' ? st.target : st.autoTarget || '英语');
const arChatReady = (st = dk.st) => !!(st && st.accountId && !arHint(st));
const arCanQuickDraft = (st = dk.st) => !!(ar.cap && !ar.busy && !arOver() && arChatReady(st));

function arQuickDraft() {
  if (!arCanQuickDraft()) return;
  arSend(AR_QUICK_DRAFT_ASK, AR_QUICK_DRAFT_LABEL);
}

function arChip(key) {
  const c = AR_CHIPS.find((x) => x[0] === key);
  if (!c || !arCanQuickDraft()) return;
  arSend(c[2], c[1], c[0]);
}

function arChips() {
  const can = arCanQuickDraft();
  return h('div', { class: 'ar-chips', role: 'group', 'aria-label': '快捷起草' },
    ...AR_CHIPS.map(([k, label]) => h('button', {
      class: 'ar-chip',
      type: 'button',
      'data-k': `chip-${k}`,
      disabled: !can,
      onclick: () => arChip(k),
    }, label)));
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

function arShorterAsk(replyText) {
  const prev = String(replyText || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!prev) return '请把上一版回复改得更简短，只留要紧的话。';
  return `请把这版回复改得更简短，只留要紧的话，意思和里面的金额、数量、日期不变：「${prev}」`;
}

function arShorter(turnIdx) {
  const v = ar.turns[turnIdx];
  if (!v || v.kind !== 'draft' || !arCanQuickDraft()) return;
  arGapEnd();
  arSend(arShorterAsk(v.reply), AR_SHORTER_LABEL);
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
function arCleanThink(raw) {
  if (!raw || typeof raw !== 'object' || !AR_THINK.includes(raw.level)) return null;
  const lv = (v) => (Array.isArray(v) ? AR_THINK.filter((x) => v.includes(x)) : []);
  const byModel = {};
  if (raw.byModel && typeof raw.byModel === 'object') {
    for (const [k, v] of Object.entries(raw.byModel)) if (AR_MODEL_RE.test(k) && Array.isArray(v)) byModel[k] = lv(v);
  }
  return { level: raw.level, levels: lv(raw.levels), byModel };
}
// 想要的那档这个模型用不了：往上找最近的（关 → 低），上面没有再往下（cloud-caps.js 的 fitThinking）
function arFitThink(want, levels) {
  if (!levels.length) return null;
  if (levels.includes(want)) return want;
  const at = AR_THINK.indexOf(want);
  if (at < 0) return null;
  for (let i = at + 1; i < AR_THINK.length; i += 1) if (levels.includes(AR_THINK[i])) return AR_THINK[i];
  for (let i = at - 1; i >= 0; i -= 1) if (levels.includes(AR_THINK[i])) return AR_THINK[i];
  return null;
}
// 选着的模型能用哪几档：菜单里的模型有自己的就用它的，不然用来财说的当前模型的；空就不显示「思考」
function arThinkLevels() {
  const t = ar.think;
  if (!t) return [];
  const active = arActiveModel();
  const id = active ? active.id : 'auto';
  return Object.prototype.hasOwnProperty.call(t.byModel, id) ? t.byModel[id] : t.levels;
}
// 现在选着的那档：自己选过的，没选过就是公司的；这个模型用不了就往上挪
function arThinkCur(levels = arThinkLevels()) {
  if (!ar.think) return null;
  return arFitThink(ar.prefs.thinking || ar.think.level, levels);
}

// 只有一个模型时左下按钮上写什么：只写和默认不一样的（20 条、公司的思考等级、标准），都没改过就写「设置」
function arSetVals() {
  const out = [];
  const msgs = ar.prefs.msgs || 20;
  if (msgs !== 20) out.push(`${msgs} 条`);
  const levels = arThinkLevels();
  const think = arThinkCur(levels);
  if (think && think !== arFitThink(ar.think.level, levels)) out.push(`思考：${AR_THINK_LABEL[think]}`);
  if (arLen(ar.prefs.len) === 'short') out.push('简洁');
  return (out.length ? out : ['设置']).map((t) => h('span', { class: 'ar-set-val' }, t));
}

// 输入框左下有没有向上的菜单：能选模型，或者有「思考」可选（只有一个模型时菜单里只放「读最近消息」「思考」「回复长度」三行）
function arHasMenu() {
  return arHasModelPicker(ar.models) || arThinkLevels().length > 0;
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
function arResetSession() {
  clearTimeout(ar.timer);
  ar.timer = null;
  arStop();
  ar.acc = null;
  ar.key = '';
  ar.emptyTitle = '';
  arLoad(null);
  ar.sent = '';
  if (arVisible()) arRender(true);
}
if (window.wa && window.wa.onDockClear) window.wa.onDockClear(arResetSession);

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
    busy: false, pend: null, pendTyped: false, pendPrevSeen: '', menuOpen: false, menuByKey: false,
    msg: '', bad: false, warn: false, ok: false, detail: '',
    recall: -1, gap: null,
    seenIncoming: seen,
    initSeen: turns.length > 0 && !seen,
    hasNewIncoming: false,
    putDoneIdx: -1,
    bottom: true,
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
  ar.think = st ? arCleanThink(st.aiThinking) : null;
  if (st && st.aiPrefs) {
    const msgs = AR_MSGS.includes(st.aiPrefs.msgs) ? st.aiPrefs.msgs : 20;
    const thinking = AR_THINK.includes(st.aiPrefs.thinking) ? st.aiPrefs.thinking : '';
    const rawModel = typeof st.aiPrefs.model === 'string' && AR_MODEL_RE.test(st.aiPrefs.model.trim()) ? st.aiPrefs.model.trim() : 'auto';
    const model = arHasModelPicker(models)
      ? (models.some((m) => m.id === rawModel) ? rawModel : (models.some((m) => m.id === 'auto') ? 'auto' : models[0].id))
      : 'auto';
    ar.prefs = { msgs, model, thinking, len: arLen(st.aiPrefs.len) };
  } else if (arHasModelPicker(models) && !models.some((m) => m.id === ar.prefs.model)) {
    ar.prefs = { ...ar.prefs, model: models.some((m) => m.id === 'auto') ? 'auto' : models[0].id };
  } else if (!arHasModelPicker(models) && ar.prefs.model !== 'auto') {
    ar.prefs = { ...ar.prefs, model: 'auto' };
  }
  if (!arHasMenu()) ar.menuOpen = false;
  if (cap !== ar.cap) {
    ar.cap = cap;
    if (s && !cap && s.panelTab === 'ai') window.wa.panelTab('translate', { passive: true });
    if (s && typeof refreshPanelHead === 'function') refreshPanelHead();
  }
  if (!st) return;
  if (arStopText(st)) {
    ar.menuOpen = false;
    if (ar.warn) { ar.msg = ''; ar.warn = false; }
  }
  const key = st.accountId ? `${st.accountId}|${st.chatKey || ''}` : '';
  const title = String(st.title || '');
  if (!st.accountId || st.readable === 'nochat' || st.readable === 'qr') {
    if (ar.key || ar.turns.length || ar.ask || ar.busy) {
      arStop();
      ar.menuOpen = false;
      ar.acc = st.accountId || null;
      ar.key = '';
      ar.emptyTitle = '';
      arLoad(null);
      ar.sent = '';
    }
    return;
  }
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
    if (ar.busy && ar.req) ar.req.key = key; // 正在写的这一条也跟过来，不然回来时当成别的对话的丢掉，一直停在「正在写」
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

async function arSend(text, label = '', topic = '') {
  const st = dk.st;
  text = String(text || '').trim();
  if (ar.busy || !st) return;
  if (!label && !text) return;
  if (!ar.cap || arOver()) return arRender(true);
  arGapEnd();
  const typed = !label;
  const target = arTarget(st);
  const sentKey = st.accountId ? `${st.accountId}|${st.chatKey || ''}` : '';
  const p = { run: ++ar.run, key: sentKey };
  ar.req = p;
  const turns = ar.turns.map((t) => ({ ...t }));
  const prevSeen = ar.seenIncoming;
  const curSig = arIncomingSig(st);
  Object.assign(ar, {
    busy: true,
    menuOpen: false,
    menuByKey: false,
    pend: { text, label },
    pendTyped: typed && !!text,
    pendPrevSeen: prevSeen,
    msg: '', bad: false, warn: false, ok: false, detail: '',
    recall: -1,
    seenIncoming: curSig,
    initSeen: false,
    hasNewIncoming: false,
    bottom: true,
  });
  if (typed) ar.ask = '';
  arSave();
  arRender(true);
  let r;
  try {
    const active = arActiveModel();
    const req = { accountId: st.accountId, chatKey: st.chatKey || '', target, turns, ask: text };
    if (topic) req.topic = topic;
    if (active && active.id && active.id !== 'auto') req.model = active.id;
    r = await window.wa.trReply(req);
  } catch { r = null; }
  if (p.run !== ar.run || ar.key !== p.key) return;
  const sayText = r && (typeof r.say === 'string' && r.say.trim() ? r.say.trim() : (typeof r.answer === 'string' && r.answer.trim() ? r.answer.trim() : ''));
  const replyText = r && typeof r.reply === 'string' && r.reply.trim() ? r.reply.trim() : '';
  if (!r || r.error || (!replyText && !sayText)) return arFail(r, typed ? text : '');
  const mine = { who: 'me', kind: 'ask', text };
  if (label) mine.label = label;
  ar.turns.push(mine);
  if (replyText) {
    // AI 已经看过改后的稿子并写了新的一版：旧稿不再带 aiText（只回话、失败、取消时留着，下次再告诉它）
    // 中文意思已经和改过的稿子对不上：一并清掉，不再显示
    for (const t of ar.turns) {
      if (t.kind !== 'draft') continue;
      if (arZhStale(t)) t.zh = '';
      delete t.aiText;
    }
    const draft = { who: 'ai', kind: 'draft', reply: replyText, zh: (r.zh || '').trim(), edited: false };
    if (sayText) draft.say = sayText;
    if (r.draftId) draft.draftId = r.draftId;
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
  fxPlay($panel.querySelector('.ar-latest > .ar-ai'));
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

// 这版草稿放进了输入框、复制了、改过：有来财给的编号才告诉主进程（每种只报一次，见 reply-use.js），不等结果
function arUse(v, event) {
  if (v.draftId && window.wa.aiUse) window.wa.aiUse(v.draftId, event);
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
  if (ok) arUse(v, 'insert');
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
    gap: null, hasNewIncoming: false, menuOpen: false, menuByKey: false,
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
  let thinking = ar.prefs.thinking || '';
  let len = arLen(ar.prefs.len);
  if ('msgs' in p && AR_MSGS.includes(p.msgs)) { msgs = p.msgs; patch.msgs = msgs; }
  if ('thinking' in p && AR_THINK.includes(p.thinking)) { thinking = p.thinking; patch.thinking = thinking; }
  if ('len' in p && AR_LENS.some(([k]) => k === p.len)) { len = p.len; patch.len = len; }
  if ('model' in p && typeof p.model === 'string' && AR_MODEL_RE.test(p.model.trim())) {
    model = p.model.trim();
    patch.model = model;
  }
  ar.prefs = { msgs, model, thinking, len };
  if (window.wa.aiPrefs && Object.keys(patch).length) window.wa.aiPrefs(patch);
  arSyncBoxTools();
  arRender(true);
}

// 最上面一行靠右的「新对话」（没有对话时整行不显示，起草中不能点）
function arTop() {
  return h('div', { class: 'ar-top' }, h('button', {
    class: 'ar-link ar-new-chat',
    type: 'button',
    'data-k': 'new-chat',
    hidden: !ar.turns.length,
    disabled: ar.busy,
    onclick: arClear,
  }, '新对话'));
}

// 输入框左下的读最近几条消息和回复长度：有菜单（模型菜单，或只有思考没有模型时的设置菜单）时放在菜单里，
// 没有菜单（只有一个模型又没有思考等级、老服务端）才在这里放两个下拉框
function arBoxTools(picker) {
  const sel = picker ? null : h('select', {
    class: 'ar-msgs-sel',
    'data-k': 'msgs-sel',
    'aria-label': '读最近几条消息',
    disabled: arOver(),
    onchange: (e) => arSetPrefs({ msgs: Number(e.target.value) }),
  }, AR_MSGS.map((n) => h('option', { value: String(n) }, `读最近 ${n} 条`)));
  if (sel) sel.value = String(ar.prefs.msgs || 20);
  const lenSel = picker ? null : h('select', {
    class: 'ar-msgs-sel ar-len-sel',
    'data-k': 'len-sel',
    'aria-label': '回复长度',
    disabled: arOver(),
    onchange: (e) => arSetPrefs({ len: e.target.value }),
  }, AR_LENS.map(([k, t]) => h('option', { value: k }, t)));
  if (lenSel) lenSel.value = arLen(ar.prefs.len);
  return [sel, lenSel];
}

// 输入框不重画时（正在打字、选着字）也要跟上额度、条数、有没有对话、在不在起草
function arSyncBoxTools() {
  const box = $panel && $panel.querySelector('.ar-host .ar-box-left');
  if (!box) return;
  const sel = box.querySelector('.ar-msgs-sel:not(.ar-len-sel)');
  const lenSel = box.querySelector('.ar-len-sel');
  if (lenSel) {
    lenSel.disabled = arOver();
    if (document.activeElement !== lenSel) lenSel.value = arLen(ar.prefs.len);
  }
  if (sel) {
    sel.disabled = arOver();
    if (document.activeElement !== sel) sel.value = String(ar.prefs.msgs || 20);
  }
  const want = String(ar.prefs.msgs || 20);
  for (const b of $panel.querySelectorAll('.ar-host .ar-msgs-opt[data-msgs]')) b.setAttribute('aria-checked', b.dataset.msgs === want ? 'true' : 'false');
  const think = arThinkCur();
  const setVals = box.querySelector('.ar-set-vals');
  if (setVals) {
    const next = arSetVals();
    if (next.map((x) => x.textContent).join() !== [...setVals.children].map((x) => x.textContent).join()) setVals.replaceChildren(...next);
  }
  for (const b of $panel.querySelectorAll('.ar-host .ar-think-opt')) b.setAttribute('aria-checked', b.dataset.think === think ? 'true' : 'false');
  const wantLen = arLen(ar.prefs.len);
  for (const b of $panel.querySelectorAll('.ar-host .ar-msgs-opt[data-len]')) b.setAttribute('aria-checked', b.dataset.len === wantLen ? 'true' : 'false');
  const clearBtn = $panel.querySelector('.ar-host .ar-new-chat');
  if (clearBtn) {
    clearBtn.disabled = ar.busy;
    // 点了「新对话」它就藏起来了：先把焦点给输入框，不掉到页面上
    if (!ar.turns.length && document.activeElement === clearBtn) {
      const ask = box.closest('.ar-box').querySelector('.ar-ask');
      if (ask) ask.focus({ preventScroll: true });
    }
    clearBtn.hidden = !ar.turns.length;
  }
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
// 比较时不管空白：首尾空白去掉，连着的空白算一个空格（AI 那边也不管空白）
const arFlat = (t) => String(t || '').trim().replace(/\s+/g, ' ');
// 只填了待填项：AI 原文里【】以外的字都在、顺序不变，每个空填的不超过 40 字、不换行。逐段 indexOf，线性时间（每次按键都跑）
function arGapOnly(aiText, reply) {
  const tidy = (t) => String(t || '').trim().replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n');
  const a = tidy(aiText);
  const r = tidy(reply);
  const parts = a.split(/【[^】\n]{1,20}】/);
  if (parts.length < 2) return false;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (r.length < first.length + last.length || !r.startsWith(first) || !r.endsWith(last)) return false;
  const end = r.length - last.length;
  const fills = [];
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const at = r.indexOf(parts[i], pos);
    if (at < 0 || at + parts[i].length > end) return false;
    fills.push(r.slice(pos, at));
    pos = at + parts[i].length;
  }
  fills.push(r.slice(pos, end));
  return fills.every((f) => f.length <= 40 && !f.includes('\n'));
}
// 改过的稿子和中文意思对不上了：藏起中文意思。只填了待填项的不算（中文意思跟着填，见 arGapEnd）
function arZhStale(v) {
  if (typeof v.aiText !== 'string' || arFlat(v.reply) === arFlat(v.aiText)) return false;
  return !arGapOnly(v.aiText, v.reply);
}
const arShowZh = (v) => { const zh = String(v.zh || '').trim(); return !!zh && zh !== String(v.reply || '').trim() && !arMostlyZh(v.reply); };

// 最新那张白卡在 ar.turns 里的位置：只有它的「放进输入框」是主按钮，往上的旧卡是普通按钮（shen 2026-12-22）
const arNewestDraft = () => ar.turns.findLastIndex((t) => t.who === 'ai' && t.kind === 'draft');

// 建议回复白卡：外文回复（支持微调与复制，待填项标黄）+ 中文意思 + 独立「放进输入框」「换一版」「简洁点」与「复制」
function arDraftCard(v, idx) {
  const box = h('textarea', { class: 'ar-reply', 'data-k': `reply-${idx}`, maxlength: '4000', readonly: ar.busy, 'aria-label': '回复' }, v.reply);
  const edit = h('div', { class: 'ar-edit' }, h('div', { class: 'ar-mirror', 'aria-hidden': 'true' }), h('div', { class: 'ar-marks', 'aria-hidden': 'true' }), box);
  new ResizeObserver(() => arMirror(edit, v.reply)).observe(edit);

  const gapNote = h('span', { class: 'ar-gap-note' }, '含待填项');
  const syncGapNote = () => { gapNote.hidden = arGaps(v.reply).length === 0; };
  syncGapNote();

  const done = ar.putDoneIdx === idx;
  const put = h('button', {
    class: `btn${idx === arNewestDraft() ? ' primary' : ''} ar-put${done ? ' done' : ''}`,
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

  const shorter = h('button', {
    class: 'ar-regen ar-shorter',
    type: 'button',
    disabled: !arCanQuickDraft(),
    onclick: () => arShorter(idx),
  }, AR_SHORTER_LABEL);

  const copy = h('button', {
    class: 'ar-copy',
    type: 'button',
    onclick: async () => {
      if (box.value && await window.wa.panelCopy(box.value)) {
        arUse(v, 'copy');
        copy.classList.add('ok');
        copy.textContent = '已复制';
        clearTimeout(copy._t);
        copy._t = setTimeout(() => { copy.classList.remove('ok'); copy.textContent = '复制'; }, 1200);
      }
    },
  }, '复制');

  const acts = h('div', { class: 'ar-acts' }, put, regen, shorter, copy, gapNote);
  const zhEl = arShowZh(v) ? h('div', { class: 'ar-zh', hidden: arZhStale(v) }, arZhText(v.zh)) : null;
  const card = h('div', { class: 'ar-card', 'data-turn-idx': String(idx) },
    edit,
    zhEl,
    acts);

  box.addEventListener('input', () => {
    // aiText：AI 上次看到的这版原文，只在改过、和原文不一样时留着（发给 AI 时告诉它改了什么）
    if (typeof v.aiText !== 'string') v.aiText = v.reply;
    v.reply = box.value;
    if (arFlat(v.reply) === arFlat(v.aiText)) delete v.aiText;
    if (zhEl) zhEl.hidden = arZhStale(v);
    arMirror(edit, v.reply);
    const g = ar.gap;
    const inGap = g && g.i === idx && v.reply.startsWith(g.before) && v.reply.endsWith(g.after) && v.reply.length >= g.before.length + g.after.length;
    if (!inGap && !v.edited) { v.edited = true; arUse(v, 'edit'); }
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

  return card;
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

// 渲染单轮对话块（所有轮次按从旧到新顺序自然展开展示）
function arRoundBlock(round, isLatest) {
  const meText = round.me.label || round.me.text || AR_QUICK_DRAFT_LABEL;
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
  return h('div', { class: isLatest ? 'ar-round-block ar-latest' : 'ar-round-block' },
    h('div', { class: 'ar-b ar-me' }, meText),
    ...aiChildren);
}

// 对话最后一行状态/报错反馈
function arNote() {
  if (!ar.msg || arOver()) return null;
  const cls = `ar-note${ar.bad ? ' bad' : ar.warn ? ' warn' : ar.ok ? ' ok' : ''}`;
  return h('div', { class: cls }, h('span', null, ar.msg), ar.bad ? rawDetail(ar.detail) : null);
}

// 对话主区：0 轮空态（展示客户最近原话）或 开聊后纯自然滚动多轮对话流
function arTalk(st) {
  const rounds = arRounds();
  if (!rounds.length) {
    const last = st.aiCtx && Array.isArray(st.aiCtx.last) ? st.aiCtx.last.slice(-3) : [];
    const emptyKids = [];
    if (last.length) {
      emptyKids.push(h('div', { class: 'ar-ctx-head' }, h('span', null, '客户刚发来')));
      emptyKids.push(h('div', { class: 'ar-quotes' }, ...last.map((t) => h('div', { class: 'ar-q' }, h('div', { class: 'ar-q-t' }, t)))));
    }
    const note = arNote();
    if (note) emptyKids.push(note);
    return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' },
      h('div', { class: 'ar-empty' }, ...emptyKids));
  }

  return h('div', { class: 'ar-talk', role: 'log', 'aria-label': '和 AI 的对话' },
    ...kids(
      ...rounds.map((r, idx) => arRoundBlock(r, idx === rounds.length - 1)),
      arNote()));
}

// 底部客户新消息感知轻提示条
function arBanners() {
  if (!ar.hasNewIncoming || !ar.turns.length || arOver()) return null;
  return h('div', { class: 'ar-banners' },
    h('div', { class: 'ar-new-bar' },
      h('span', { class: 'ar-new-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'ar-new-text' }, '客户发了新消息，下一轮按最新内容回复')));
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
  const open = !!(ar.menuOpen && arHasMenu() && !ar.busy && !arOver());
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
  if (!arHasMenu()) return null;
  const open = !!(ar.menuOpen && !ar.busy && !arOver());
  const picker = arHasModelPicker(ar.models);
  return h('div', { class: 'ar-model-menu', role: 'menu', 'aria-label': picker ? '选择 AI 模型' : '读最近消息、思考和回复长度', hidden: !open, onkeydown: arMenuKeys },
    // 模型多了只滚这一段，最下面「读最近消息」「思考」「回复长度」一直看得到
    picker ? h('div', { class: 'ar-model-list', role: 'group', 'aria-label': '模型' }, ...ar.models.map((item) => {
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
        h('span', { class: 'ar-mi-chk', 'aria-hidden': 'true' }, icon('check', 14))));
    })) : null,
    arMsgsRow(),
    arThinkRow(),
    arLenRow());
}

// 菜单里上下键、Home、End 在模型、「10 / 20 / 40 条」、「关 / 低 / 中 / 高」和「简洁 / 标准」之间按顺序走（Esc 见上面的 keydown）
function arMenuKeys(e) {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const items = [...e.currentTarget.querySelectorAll('.ar-model-item, .ar-msgs-opt, .ar-think-opt')].filter((b) => !b.disabled);
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement);
  let i;
  if (e.key === 'Home') i = 0;
  else if (e.key === 'End') i = items.length - 1;
  else if (at < 0) i = e.key === 'ArrowUp' ? items.length - 1 : 0;
  else i = (at + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
  items[i].focus({ preventScroll: true });
  items[i].scrollIntoView({ block: 'nearest' });
}

// 用键盘打开菜单：焦点放到选中的模型上（没有模型一段时放到选中的条数上）
function arFocusCheckedModel() {
  const menu = $panel && $panel.querySelector('.ar-model-menu');
  if (!menu || menu.hidden) return;
  const it = menu.querySelector('.ar-model-item[aria-checked="true"]') || menu.querySelector('.ar-model-item')
    || menu.querySelector('.ar-msgs-opt[aria-checked="true"]');
  if (!it) return;
  it.focus({ preventScroll: true });
  it.scrollIntoView({ block: 'nearest' });
}

// 模型列表下面第一行：读最近 10 / 20 / 40 条消息
function arMsgsRow() {
  const cur = ar.prefs.msgs || 20;
  return h('div', { class: 'ar-msgs-row', role: 'group', 'aria-label': '读最近消息' },
    h('span', { class: 'ar-msgs-label', 'aria-hidden': 'true' }, '读最近消息'),
    h('span', { class: 'ar-msgs-opts' }, ...AR_MSGS.map((n) => h('button', {
      class: 'ar-msgs-opt',
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': n === cur ? 'true' : 'false',
      'data-msgs': String(n),
      onclick: () => {
        ar.menuOpen = false;
        arSetPrefs({ msgs: n });
        const trig = $panel && $panel.querySelector('.ar-model-trig');
        if (trig && !trig.disabled) trig.focus({ preventScroll: true });
      },
    }, `${n} 条`))));
}

// 「读最近消息」下面一行：思考 关 / 低 / 中 / 高（只列选着的模型能用的档；来财没给公司等级、模型不能思考就没有这一行）
function arThinkRow() {
  const levels = arThinkLevels();
  if (!levels.length) return null;
  const cur = arThinkCur(levels);
  return h('div', { class: 'ar-think-row', role: 'group', 'aria-label': '思考' },
    h('span', { class: 'ar-think-label', 'aria-hidden': 'true' }, '思考'),
    h('span', { class: 'ar-think-opts' }, ...levels.map((x) => h('button', {
      class: 'ar-think-opt',
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': x === cur ? 'true' : 'false',
      'aria-label': `思考：${AR_THINK_LABEL[x]}`,
      'data-think': x,
      onclick: () => {
        ar.menuOpen = false;
        arSetPrefs({ thinking: x });
        const trig = $panel && $panel.querySelector('.ar-model-trig');
        if (trig && !trig.disabled) trig.focus({ preventScroll: true });
      },
    }, AR_THINK_LABEL[x]))));
}

// 模型菜单最下面一行：回复长度 简洁 / 标准
function arLenRow() {
  const cur = arLen(ar.prefs.len);
  return h('div', { class: 'ar-msgs-row ar-len-row', role: 'group', 'aria-label': '回复长度' },
    h('span', { class: 'ar-msgs-label', 'aria-hidden': 'true' }, '回复长度'),
    h('span', { class: 'ar-msgs-opts' }, ...AR_LENS.map(([k, t]) => h('button', {
      class: 'ar-msgs-opt',
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': k === cur ? 'true' : 'false',
      'data-len': k,
      onclick: () => {
        ar.menuOpen = false;
        arSetPrefs({ len: k });
        const trig = $panel && $panel.querySelector('.ar-model-trig');
        if (trig && !trig.disabled) trig.focus({ preventScroll: true });
      },
    }, t))));
}

// 底部一层白输入框：上多行输入 + 内嵌底栏（左下多模型触发器（菜单里选读几条）或条数下拉 / 右下「帮我回」和圆形发送或停止按钮）
function arBox() {
  const over = arOver();
  const off = ar.busy || over;
  const ask = h('textarea', {
    class: 'ar-ask',
    'data-k': 'ask',
    rows: '1',
    maxlength: '1000',
    readonly: ar.busy,
    placeholder: '写要点或直接问，回车发送',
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
    }, icon('square', 12));
  } else {
    send = h('button', {
      class: 'ar-send',
      type: 'button',
      'data-k': 'send',
      title: '发给 AI',
      'aria-label': '发给 AI',
      disabled: off || blank(),
      onclick: () => arSend(ask.value),
    }, icon('arrow-up', 16));
    const sync = () => { send.disabled = off || blank(); };
    ask.addEventListener('input', sync);
    ask.addEventListener('keyup', sync);
  }
  const active = arActiveModel();
  const think = active ? null : arThinkCur();
  const trig = active || think ? h('button', {
    class: 'ar-model-trig',
    type: 'button',
    'data-k': 'model-trig',
    'aria-haspopup': 'menu',
    'aria-expanded': ar.menuOpen && !off ? 'true' : 'false',
    disabled: off,
    // 回车、空格的 click 跟在 keydown 后面：记下是键盘开的，开了就把焦点放进菜单；上键直接开。
    // 按下鼠标或焦点离开就作废（空格按下后焦点走了，click 不会来，下次鼠标点开不能当成键盘开的）
    onpointerdown: () => { ar.menuByKey = false; },
    onblur: () => { ar.menuByKey = false; },
    onkeydown: (e) => {
      if (off || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' || e.key === ' ') { ar.menuByKey = true; return; }
      if (e.key !== 'ArrowUp') return;
      e.preventDefault();
      if (!ar.menuOpen) { ar.menuOpen = true; arSyncModelMenu(); }
      arFocusCheckedModel();
    },
    onclick: () => {
      const byKey = ar.menuByKey;
      ar.menuByKey = false;
      if (off) return;
      ar.menuOpen = !ar.menuOpen;
      arSyncModelMenu();
      if (byKey && ar.menuOpen) arFocusCheckedModel();
    },
  },
  // 只有一个模型时写「设置」或改过的几项（「思考：低」带冒号，不写成像「正在思考」的「思考中」；菜单里是读最近消息、思考、回复长度三行）
  ...(active ? [
    h('span', { class: 'ar-model-name' }, active.label),
    active.hint ? h('span', { class: 'ar-model-hint' }, active.hint) : null,
  ] : [
    h('span', { class: 'ar-set-vals' }, ...arSetVals()),
  ]),
  h('span', { class: 'ar-model-chev', 'aria-hidden': 'true' }, icon('chevron-down', 12))) : null;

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
    arChips(),
    h('div', { class: 'ar-box' },
      over ? h('div', { class: 'ar-over' }, arStopText(dk.st)) : ask,
      h('div', { class: 'ar-box-bar' },
        h('div', { class: 'ar-box-left' }, ...kids(trig, arBoxTools(!!trig))),
        h('div', { class: 'ar-box-right' }, quick, send))));
}

// 左下地方不够时模型名会被挤：至少留 6 个字宽，名字比这短就按名字本身的宽（CSS 的 min-width 写不出「取两者小的」）
function arFitModelName(host) {
  const name = host.querySelector('.ar-model-name');
  if (!name) return;
  const six = 6 * parseFloat(getComputedStyle(name).fontSize);
  name.style.minWidth = `${Math.min(six, name.scrollWidth)}px`;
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
  if (old && old.querySelector('.ar-new-bar')) return;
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

// 对话滚在最底下时，滚动区变矮、变高（打开常用资料、解锁、改窗口大小）以后还在最底下，最新那版草稿不会被切掉
const arTalkSize = new ResizeObserver((list) => {
  for (const { target: t } of list) {
    t._h = t.clientHeight;
    if (t._end) t.scrollTop = t.scrollHeight;
  }
});
// 滚在最底下没有。高度刚变、ResizeObserver 还没来得及贴底的那一刻，用变之前的答案：不是人滚上去的
const arAtEnd = (talk) => (talk.clientHeight === talk._h ? talk.scrollTop + talk.clientHeight >= talk.scrollHeight - 2 : talk._end);
function arStick(talk, end) {
  talk._end = end;
  talk._h = talk.clientHeight;
  talk.addEventListener('scroll', () => { talk._end = arAtEnd(talk); });
  arTalkSize.disconnect();
  arTalkSize.observe(talk);
}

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
  const overFlag = arStopText(st) || '0';
  const overChanged = host.dataset.over !== undefined && overFlag !== host.dataset.over;
  const sig = JSON.stringify([base, arStopText(st), st.aiCtx ? st.aiCtx.last : null, arIncomingSig(st), ar.hasNewIncoming, ar.prefs, ar.models, ar.think, arTarget(st)]);
  const modelsSig = JSON.stringify(ar.models);
  const modelsChanged = host.dataset.models !== undefined && modelsSig !== host.dataset.models;
  arSyncBoxTools();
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
  const atEnd = !oldTalk || arAtEnd(oldTalk);
  if (hint) {
    ar.menuOpen = false;
    host.replaceChildren(h('p', { class: `hint dk-hint${hint[1] ? ' bad' : ''}` }, hint[0]));
    return;
  }
  const talk = arTalk(st);
  host.replaceChildren(h('div', { class: 'ar' }, ...kids(arTop(), talk, arBanners(), arBox())));
  arFitModelName(host);
  const follow = (fn, els) => { fn(); const ro = new ResizeObserver(fn); els.forEach((b) => ro.observe(b)); setTimeout(() => ro.disconnect(), 400); };
  if (ar.bottom || atEnd) {
    follow(() => { talk.scrollTop = talk.scrollHeight; }, talk.querySelectorAll('.ar-latest, .ar-empty, .ar-card'));
  } else {
    talk.scrollTop = keepScroll;
  }
  arStick(talk, ar.bottom || atEnd);
  ar.bottom = false;
  if (focusK) {
    const el = host.querySelector(`[data-k="${focusK}"]`);
    if (el && !el.disabled) { el.focus({ preventScroll: true }); if (sel) el.setSelectionRange(sel[0], sel[1]); }
  }
}
