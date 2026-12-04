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
  if (k === 'dockLang') return async () => window.__dock || null;
  if (k === 'panelData') return async () => ({ replies: [], customers: [] });
  if (k === 'panelTab') return (tab) => { (window.__panelTabs = window.__panelTabs || []).push(tab); };
  if (k === 'panelCopy') return async (t) => { (window.__copies = window.__copies || []).push(t); return window.__copyOk !== false; };
  if (k === 'panelInsert') return async (id, t) => { (window.__inserted = window.__inserted || []).push(t); return window.__insertResult || null; };
  if (k === 'trPage') return async (a) => { (window.__trCalls = window.__trCalls || []).push(a); return window.__trPage ? window.__trPage(a) : null; };
  return async () => null;
} });
