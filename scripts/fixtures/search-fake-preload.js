// 「搜索」页自检用：假的主进程接口。searchRun 一直挂着，等自检放行（__release）；记下 searchOpen、showPage 的调用。
// __cbs.searchReset 模拟主进程发 search:reset
window.__cbs = {};
window.__calls = [];
window.__pending = [];
window.__release = (r) => { const p = window.__pending.shift(); if (p) p(r); return !!p; };
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onSearchReset') return (cb) => { window.__cbs.searchReset = cb; };
  if (k === 'searchRun') return (q) => { window.__calls.push(['searchRun', q]); return new Promise((res) => window.__pending.push(res)); };
  if (k === 'searchOpen') return async (...a) => { window.__calls.push(['searchOpen', ...a]); return { result: 'opened' }; };
  if (k === 'showPage') return (p) => window.__calls.push(['showPage', p]);
  if (k.startsWith('on')) return () => {};
  return async () => null;
} });
