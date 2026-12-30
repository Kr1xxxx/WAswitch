// 「连接 AI 软件」窗自检用：假的 window.mcp（照 src/mcp/preload.js 的接口）。每次调用记进 window.__calls，
// 改掉状态再把整份还回去，和真的主进程一样；自检改 window.__state 换初始状态，__fail 让连接失败。
window.__calls = [];
window.__fail = '';
window.__state = {
  enabled: false, running: false, error: '', url: 'http://127.0.0.1:52100/mcp',
  targets: [{ id: 'agy', name: 'AGY', on: false, used: false }, { id: 'codex', name: 'Codex', on: false, used: false }],
  others: [], aiLog: [],
};
const copy = () => JSON.parse(JSON.stringify(window.__state));
const log = (...a) => window.__calls.push(a);
const connect = (on) => async (id) => {
  log(on ? 'connect' : 'disconnect', id);
  if (window.__fail) return { ok: false, message: window.__fail, view: copy() };
  const t = window.__state.targets.find((x) => x.id === id);
  t.on = on; t.used = false;
  if (on) { window.__state.enabled = true; window.__state.running = true; }
  return { ok: true, message: '', view: copy() };
};
const allow = (on) => async (id) => {
  log(on ? 'allow' : 'revoke', id);
  window.__state.others.find((x) => x.id === id).allowed = on;
  return copy();
};
window.mcp = {
  status: async () => copy(),
  setEnabled: async (on) => { log('setEnabled', on); window.__state.enabled = on; window.__state.running = on; return copy(); },
  connect: connect(true),
  disconnect: connect(false),
  allow: allow(true),
  revoke: allow(false),
  undo: async (id) => { log('undo', id); window.__state.aiLog.find((e) => e.id === id).undone = true; return { ok: true, message: '已撤销', view: copy() }; },
  copy: async (key) => { log('copy', key); return true; },
  onUpdate: (cb) => { window.__update = cb; },
};
