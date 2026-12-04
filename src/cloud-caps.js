// 服务器能做什么（ai/status）记在主进程里的那一份怎么更新（main.js 的 askCaps、aiReplyQuota 用）。纯函数，好测。
// todo = 待跟进分析（followup.js），reply = 工作台的「AI 回复」页，over = 这个月 AI 回复的额度用完了，
// customers = 工作台「客户资料」页的来财客户卡（crm/customer-ipc.js）。
const CAPS_MS = 30 * 60 * 1000; // 问到了 30 分钟后再问
const CAPS_RETRY_MS = 5 * 60 * 1000; // 问不到（断网、超时）5 分钟后再问
const NO_CAPS = Object.freeze({ at: 0, key: '', todo: false, reply: false, over: false, customers: false });

// prev：记着的；key：现在的团队登录；r：ai/status 的回答（问不到是 null 或 { error }）
// 问到了：照回答记。问不到：同一个团队登录就留着上次知道的 reply / over / customers（不然断一下网「AI 回复」页、客户卡就不见了），
// todo 照旧当 false（待回复分析这次不做、排着的清掉）；换了团队登录全当 false
function capsAfterPoll(prev, key, r, now = Date.now()) {
  if (r && !r.error) return { at: now, key, todo: r.todo === true, reply: r.reply === true && r.ready === true, over: r.overBudget === true, customers: r.customers === true };
  const last = prev && prev.key === key ? prev : NO_CAPS;
  return { at: now - CAPS_MS + CAPS_RETRY_MS, key, todo: false, reply: !!last.reply, over: !!last.over, customers: !!last.customers };
}

// 写回复时服务器说这个月额度用完了：记下 over（同一个团队登录才记）。没变就返回原来那份
function capsOnQuota(prev, key) {
  if (!key || !prev || prev.key !== key || prev.over) return prev;
  return { ...prev, over: true };
}

// AI 回复页要不要重画：reply、over 有没有变（换了团队登录时上次的当 false）
const capsSig = (caps, key) => (caps && caps.key === key ? `${!!caps.reply}|${!!caps.over}` : 'false|false');

// 客户卡能不能用（main.js 的 crmReady 再加上登录了团队）：记着的是这个团队登录的，而且来财说 customers: true
const capsCustomers = (caps, key) => !!(caps && key && caps.key === key && caps.customers === true);

module.exports = { CAPS_MS, CAPS_RETRY_MS, NO_CAPS, capsAfterPoll, capsOnQuota, capsSig, capsCustomers };
