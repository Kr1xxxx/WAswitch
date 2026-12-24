// 翻译页滚动、翻译页 ⇄、回复草稿、AI 回复页自检用：假的主进程接口，只记下回调和存草稿的调用，其余调用什么都不做
window.__cbs = {};
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onDock') return (cb) => { window.__cbs.dock = cb; };
  if (k === 'dockGet') return async () => window.__dock || null;
  if (k === 'trConfig') return async () => window.__trcfg || null;
  if (k === 'dockDraft') return (acc, chat, d) => { (window.__drafts = window.__drafts || []).push({ acc, chat, d: JSON.parse(JSON.stringify(d)) }); };
  if (k === 'trRun') return (a) => (window.__trRun ? window.__trRun(a) : Promise.resolve({ text: `EN:${a.text}`, warn: [] }));
  // 「AI 回复」：window.__trReply 给结果（没给就一直等，等取消）
  if (k === 'trReply') return (a) => { (window.__replyCalls = window.__replyCalls || []).push(a); return window.__trReply ? window.__trReply(a) : new Promise((r) => { window.__replyDone = r; }); };
  if (k === 'trReplyCancel') return async () => { window.__replyCancels = (window.__replyCancels || 0) + 1; if (window.__replyDone) window.__replyDone({ error: '已取消', kind: 'cancel' }); return true; };
  // AI 回复页存的几版：记下每次发的（null = 删掉）
  if (k === 'aiPrefs') return (p) => { (window.__aiPrefs = window.__aiPrefs || []).push(p); };
  if (k === 'aiDraft') return (acc, chat, d) => { (window.__aiDrafts = window.__aiDrafts || []).push({ acc, chat, d: d === null ? null : JSON.parse(JSON.stringify(d)) }); };
  if (k === 'aiUse') return (id, event) => { (window.__aiUses = window.__aiUses || []).push([id, event]); };
  if (k === 'dockLang') return async () => window.__dock || null;
  if (k === 'panelTab') return (tab) => { (window.__panelTabs = window.__panelTabs || []).push(tab); };
  if (k === 'panelCopy') return async (t) => { (window.__copies = window.__copies || []).push(t); return window.__copyOk !== false; };
  // __insertChats：每次带的对话 { chatKey, title }（面板上是给哪个对话写的）
  if (k === 'panelInsert') return async (id, t, chat) => { (window.__inserted = window.__inserted || []).push(t); (window.__insertChats = window.__insertChats || []).push(chat ? JSON.parse(JSON.stringify(chat)) : null); return window.__insertResult || null; };
  // 来财客户卡：window.__crm 是 crmGet 回的状态，推送用 window.__cbs.crm；保存、新建的回答取 window.__crmReplies 里最前的一条
  if (k === 'onCrm') return (cb) => { window.__cbs.crm = cb; };
  if (k === 'crmGet') return async () => { window.__crmGets = (window.__crmGets || 0) + 1; return window.__crm || null; };
  if (k === 'crmRefresh') return async (force) => { (window.__crmRefreshes = window.__crmRefreshes || []).push(force); return window.__crmRefresh ? window.__crmRefresh(force) : window.__crm || null; };
  if (k === 'crmSave' || k === 'crmCreate') return async (req) => { (window.__crmCalls = window.__crmCalls || []).push([k, JSON.parse(JSON.stringify(req))]); const r = (window.__crmReplies || []).shift(); return typeof r === 'function' ? r(req) : r || { error: { kind: 'failed', text: '保存没成功', until: 0 } }; };
  if (k === 'crmSearch') return async (req) => { (window.__crmCalls = window.__crmCalls || []).push([k, JSON.parse(JSON.stringify(req))]); const r = (window.__crmSearchReplies || []).shift(); return typeof r === 'function' ? r(req) : r || { ok: true, customers: [] }; };
  if (k === 'crmBind' || k === 'crmUnbind') return async (req) => { (window.__crmCalls = window.__crmCalls || []).push([k, JSON.parse(JSON.stringify(req))]); const r = (window.__crmBindReplies || []).shift(); return typeof r === 'function' ? r(req) : r || { ok: true }; };
  if (k === 'crmOpenOrder') return async (id) => { (window.__openOrders = window.__openOrders || []).push(id); return { ok: true }; };
  if (k === 'openLink') return (url) => { (window.__links = window.__links || []).push(url); };
  if (k === 'trPage') return async (a) => { (window.__trCalls = window.__trCalls || []).push(a); return window.__trPage ? window.__trPage(a) : null; };
  return async () => null;
} });
