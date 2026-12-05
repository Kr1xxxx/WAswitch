// 撤销提示自检用：假的主进程接口。删客户时像主进程一样发 undo:offer，记下撤销调用
window.__cbs = {};
window.__calls = [];
const cust = (id, name, phone, updatedAt) => ({ id, accountId: 'a1', accountName: 'Lukas', name, phone, note: '', tags: [], followUpAt: 0, updatedAt, lang: '' });
window.__customers = [cust('c1', 'Emma Wilson', '+44 7700 900123', 2), cust('c2', 'Lukas Becker', '+49 151 2345678', 1)];
window.wa = new Proxy({}, { get: (_t, k) => {
  if (k === 'onState') return (cb) => { window.__cbs.state = cb; };
  if (k === 'onUndoOffer') return (cb) => { window.__cbs.undo = cb; };
  if (k === 'panelData') return async () => ({ customers: window.__customers.slice() });
  if (k === 'custDelete') return async (id) => {
    window.__calls.push(['custDelete', id]);
    const c = window.__customers.find((x) => x.id === id);
    window.__customers = window.__customers.filter((x) => x.id !== id);
    setTimeout(() => window.__cbs.undo({ token: 7, kind: 'panel', where: 'panel', text: `已删除「${c.name}」` }), 0);
    return { customers: window.__customers.slice() };
  };
  if (k === 'undo') return async (token) => { window.__calls.push(['undo', token]); window.__customers.push(cust('c1', 'Emma Wilson', '+44 7700 900123', 2)); return true; };
  return async () => null;
} });
