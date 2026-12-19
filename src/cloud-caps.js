// 服务器能做什么（ai/status）记在主进程里的那一份怎么更新（main.js 的 askCaps、aiReplyQuota 用）。纯函数，好测。
// todo = 待跟进分析（followup.js），reply = 工作台的「AI 回复」页，over = 这个月 AI 回复的额度用完了，
// customers = 工作台「客户资料」页的来财客户卡（crm/customer-ipc.js）。
const CAPS_MS = 30 * 60 * 1000; // 问到了 30 分钟后再问
const CAPS_RETRY_MS = 5 * 60 * 1000; // 问不到（断网、超时）5 分钟后再问
const REPLY_MODEL_MAX = 20;
const MODEL_ID_RE = /^(?:auto|[a-z0-9_-]{1,32}:[a-zA-Z0-9._:/-]{1,96})$/;
const EMPTY_MODELS = Object.freeze([]);
const NO_CAPS = Object.freeze({
  at: 0, key: '', todo: false, reply: false, over: false, note: '', customers: false,
  replyModels: EMPTY_MODELS, replyDefaultModel: '',
  thinking: null, thinkingLevels: EMPTY_MODELS, thinkingByModel: Object.freeze({}),
});
// AI 回复的思考等级（来财 ai/status 的 reply_thinking 是公司统一的等级；reply_thinking_levels 是当前模型能用的等级，
// reply_thinking_levels_by_model 是菜单里每个模型能用的等级）。界面写 关 / 低 / 中 / 高
const THINK_LEVELS = Object.freeze(['off', 'low', 'medium', 'high']);
const NOTE_MAX = 80;

// 来财发来的一句话（AI 回复为什么用不了、该找谁）：只认字符串，控制字符和方向控制符去掉，空白并成一个，最多 80 个字。
// 界面上只当文字放（textContent），不当 HTML
function cleanServerNote(v) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > NOTE_MAX ? chars.slice(0, NOTE_MAX).join('').trimEnd() : s;
}

function cleanReplyModelId(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return MODEL_ID_RE.test(s) ? s : '';
}

// 公司的思考等级：只认这四个，别的（老服务端没有）是 null，界面上就不显示「思考」
function cleanThinking(v) {
  return typeof v === 'string' && THINK_LEVELS.includes(v) ? v : null;
}

// 模型能用的思考等级：只留认得的，去重，按 关 低 中 高 排。不是数组当空（不显示「思考」）
function cleanThinkingLevels(raw) {
  if (!Array.isArray(raw)) return [];
  return THINK_LEVELS.filter((x) => raw.includes(x));
}

// { 'provider:model': [等级] }：键要是认得的模型 id，最多 REPLY_MODEL_MAX 个
function cleanThinkingByModel(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const k of Object.keys(raw)) {
    if (n >= REPLY_MODEL_MAX) break;
    const id = cleanReplyModelId(k);
    if (!id || id !== k || !Array.isArray(raw[k])) continue;
    out[id] = cleanThinkingLevels(raw[k]);
    n += 1;
  }
  return out;
}

// 这个模型能用哪些等级：th = { level, levels, byModel }（main.js 的 aiReplyThinking）。
// 菜单里每个模型有自己的就用它的，没有就用当前模型的（reply_thinking_levels）。来财没给公司等级是 []
function thinkingLevelsFor(th, modelId) {
  if (!th || cleanThinking(th.level) === null) return [];
  const by = th.byModel && typeof th.byModel === 'object' ? th.byModel : {};
  if (modelId && Object.prototype.hasOwnProperty.call(by, modelId) && Array.isArray(by[modelId])) return cleanThinkingLevels(by[modelId]);
  return cleanThinkingLevels(th.levels);
}

// 想要的等级这个模型用不了：往上找最近的（关 → 低），上面没有再往下找。levels 空就是 null
function fitThinking(want, levels) {
  if (!Array.isArray(levels) || !levels.length) return null;
  if (levels.includes(want)) return want;
  const at = THINK_LEVELS.indexOf(want);
  if (at < 0) return null;
  for (let i = at + 1; i < THINK_LEVELS.length; i += 1) if (levels.includes(THINK_LEVELS[i])) return THINK_LEVELS[i];
  for (let i = at - 1; i >= 0; i -= 1) if (levels.includes(THINK_LEVELS[i])) return THINK_LEVELS[i];
  return null;
}

function cleanReplyModels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= REPLY_MODEL_MAX) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = cleanReplyModelId(item.id);
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 40) : '';
    const hint = typeof item.hint === 'string' ? item.hint.trim().slice(0, 16) : '';
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, hint });
  }
  return out;
}

// 可用具体模型（不含 auto）至少 2 个时才显示模型选择器，单模型与老服务端自动隐藏
function hasReplyModelPicker(models) {
  if (!Array.isArray(models) || models.length <= 1) return false;
  let concrete = 0;
  for (const m of models) {
    if (m && typeof m.id === 'string' && m.id && m.id !== 'auto') concrete += 1;
  }
  return concrete > 1;
}

// 持久化选中的模型在最新白名单下线、或退回单模型/老服务端时，平滑回落 auto
function resolveReplyModel(prefModel, models) {
  if (!hasReplyModelPicker(models)) return 'auto';
  const id = cleanReplyModelId(prefModel);
  if (id && models.some((m) => m.id === id)) return id;
  if (models.some((m) => m.id === 'auto')) return 'auto';
  return models[0].id;
}

// 冷启动 cloudCaps 异步到达时的默认页签决策：
// 未手动切过页且拿到 reply 权限时自动切入 AI 回复；失去 reply 权限时平稳退回翻译页
function nextPanelTabOnCaps({ panelTab, userPickedTab, replyReady }) {
  if (replyReady === true && !userPickedTab && panelTab !== 'ai') return 'ai';
  if (replyReady !== true && panelTab === 'ai') return 'translate';
  return panelTab;
}

// prev：记着的；key：现在的团队登录；r：ai/status 的回答（问不到是 null 或 { error }）
// 问到了：照回答记。reply_note（AI 回复开着但用不了的原因）和 reply_over 一样留着「AI 回复」页，页里写这句话。
// 问不到：同一个团队登录就留着上次知道的 reply / over / note / customers / replyModels（不然断一下网「AI 回复」页、客户卡、模型列表就不见了），
// todo 照旧当 false（待回复分析这次不做、排着的清掉）；换了团队登录全当 false
function capsAfterPoll(prev, key, r, now = Date.now()) {
  if (r && !r.error) {
    const replyOver = r.replyOver === true || r.reply_over === true;
    // reply_over 为 true 时保留「AI 回复」页签可见，由页签内展示超额提示；翻译 over_budget 不再误锁 AI 回复
    const note = cleanServerNote(r.replyNote);
    const reply = replyOver || !!note || (r.reply === true && r.ready === true);
    return {
      // 有原因（AI 回复用不了）时 5 分钟后就再问：管理员改好了，业务员不用等 30 分钟
      at: note ? now - CAPS_MS + CAPS_RETRY_MS : now,
      key,
      todo: r.todo === true,
      reply,
      over: replyOver,
      note,
      customers: r.customers === true,
      replyModels: reply ? cleanReplyModels(r.replyModels) : [],
      replyDefaultModel: reply ? cleanReplyModelId(r.replyDefaultModel) : '',
      thinking: reply ? cleanThinking(r.replyThinking) : null,
      thinkingLevels: reply ? cleanThinkingLevels(r.replyThinkingLevels) : [],
      thinkingByModel: reply ? cleanThinkingByModel(r.replyThinkingLevelsByModel) : {},
    };
  }
  const last = prev && prev.key === key ? prev : NO_CAPS;
  return {
    at: now - CAPS_MS + CAPS_RETRY_MS,
    key,
    todo: false,
    reply: !!last.reply,
    over: !!last.over,
    note: typeof last.note === 'string' ? last.note : '',
    customers: !!last.customers,
    replyModels: Array.isArray(last.replyModels) ? last.replyModels.map((m) => ({ ...m })) : [],
    replyDefaultModel: typeof last.replyDefaultModel === 'string' ? last.replyDefaultModel : '',
    thinking: cleanThinking(last.thinking),
    thinkingLevels: cleanThinkingLevels(last.thinkingLevels),
    thinkingByModel: cleanThinkingByModel(last.thinkingByModel),
  };
}

// 写回复时服务器说这个月额度用完了：记下 over（同一个团队登录才记）。没变就返回原来那份
function capsOnQuota(prev, key) {
  if (!key || !prev || prev.key !== key || prev.over) return prev;
  return { ...prev, over: true };
}

// AI 回复页要不要重画：reply、over、note、模型列表有没有变（换了团队登录时上次的当 false）
const capsSig = (caps, key) => {
  if (!caps || caps.key !== key) return 'false|false||';
  const list = Array.isArray(caps.replyModels) ? caps.replyModels.map((m) => `${m.id}:${m.label}:${m.hint}`).join(',') : '';
  const note = caps.note ? `|${JSON.stringify(caps.note)}` : '';
  const think = caps.thinking ? `|think:${caps.thinking}:${(caps.thinkingLevels || []).join(',')}:${JSON.stringify(caps.thinkingByModel || {})}` : '';
  return `${!!caps.reply}|${!!caps.over}|${caps.replyDefaultModel || ''}|${list}${note}${think}`;
};

// 客户卡能不能用（main.js 的 crmReady 再加上登录了团队）：记着的是这个团队登录的，而且来财说 customers: true
const capsCustomers = (caps, key) => !!(caps && key && caps.key === key && caps.customers === true);

module.exports = {
  CAPS_MS, CAPS_RETRY_MS, NO_CAPS, MODEL_ID_RE, REPLY_MODEL_MAX, NOTE_MAX, THINK_LEVELS,
  cleanThinking, cleanThinkingLevels, cleanThinkingByModel, thinkingLevelsFor, fitThinking,
  cleanServerNote, cleanReplyModelId, cleanReplyModels, hasReplyModelPicker, resolveReplyModel, nextPanelTabOnCaps,
  capsAfterPoll, capsOnQuota, capsSig, capsCustomers,
};
