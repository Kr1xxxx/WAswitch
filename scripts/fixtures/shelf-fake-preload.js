// 「常用资料」自检用：假的主进程接口。shelfList 返回 window.__list（自检改它），记下 shelf* 的调用。
// __cbs.shelfRefresh 模拟主进程在窗口拿到焦点时发 shelf:refresh
window.__cbs = {};
window.__calls = [];
window.__list = { ok: true, files: [] };
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onShelfRefresh') return (cb) => { window.__cbs.shelfRefresh = cb; };
  if (k === 'shelfList') return async (create) => { window.__calls.push(['shelfList', create]); return JSON.parse(JSON.stringify(window.__list)); };
  // 主进程收到行数会推一次新状态（main.js 的 shelf:rows）：这里只记下来，自检自己推
  if (k === 'shelfRows') return (n) => { window.__rows = n; };
  if (k === 'shelfToggle' || k === 'shelfDrag') return (...a) => { window.__calls.push([k, ...a]); };
  if (k === 'shelfReveal') return async (name) => { window.__calls.push(['shelfReveal', name]); return { ok: true }; };
  if (k === 'shelfOpenDir') return async () => { window.__calls.push(['shelfOpenDir']); return { ok: true }; };
  if (k.startsWith('on')) return () => {};
  return async () => null;
} });
