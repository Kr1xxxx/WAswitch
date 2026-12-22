// 撤销提示自检用：假的主进程接口，记下撤销调用
window.__cbs = {};
window.__calls = [];
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onUndoOffer') return (cb) => { window.__cbs.undo = cb; };
  if (k === 'undo') return async (token) => { window.__calls.push(['undo', token]); return true; };
  return async () => null;
} });
