// 「搜索」页自检用：假的主进程接口。searchRun 一直挂着，等自检放行（__release）；记下 searchOpen、showPage 的调用。
// __cbs.searchReset 模拟主进程发 search:reset
window.__cbs = {};
window.__calls = [];
window.__pending = [];
window.__openPending = [];
window.__holdOpen = false;
window.__releaseOpen = (r) => { const p = window.__openPending.shift(); if (p) p(r); return !!p; };
window.__release = (r) => { const p = window.__pending.shift(); if (p) p(r); return !!p; };
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onSearchReset') return (cb) => { window.__cbs.searchReset = cb; };
  if (k === 'searchRun') return (q) => { window.__calls.push(['searchRun', q]); return new Promise((res) => window.__pending.push(res)); };
  // __holdOpen 为真时 searchOpen 挂着，等 __releaseOpen
  if (k === 'searchOpen') return (...a) => { window.__calls.push(['searchOpen', ...a]); return window.__holdOpen ? new Promise((res) => window.__openPending.push(res)) : Promise.resolve({ result: 'opened' }); };
  if (k === 'showPage') return (p) => window.__calls.push(['showPage', p]);
  if (k.startsWith('on')) return () => {};
  return async () => null;
} });
