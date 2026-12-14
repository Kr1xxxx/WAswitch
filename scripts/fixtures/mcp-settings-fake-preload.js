// AI 接口设置窗自检用：假的 window.mcp（照 src/mcp/preload.js 的接口）。每次调用记进 window.__calls，
// 开关类接口把对应的值改掉再把整份状态还回去，和真的主进程一样；自检改 window.__state 换初始状态。
window.__calls = [];
window.__state = {
  enabled: true, running: true, error: '', url: 'http://127.0.0.1:52100/mcp',
  snippets: { claudeCode: 'claude mcp add --transport http waswitch http://127.0.0.1:52100/mcp --header "Authorization: Bearer ****"', claudeDesktop: '{\n  "mcpServers": {}\n}' },
  clients: [], layer2: false, preview: false, allows: [], readLog: [], drafts: false, draftLog: [],
  customers: false, customerAllows: [], customerLog: [], helpers: false, customerEdit: false, aiLog: [],
};
const copy = () => JSON.parse(JSON.stringify(window.__state));
const setter = (name, key) => async (on) => {
  window.__calls.push([name, on]);
  window.__state[key] = on;
  if (key === 'enabled') window.__state.running = on;
  return copy();
};
window.mcp = {
  status: async () => copy(),
  setEnabled: setter('setEnabled', 'enabled'),
  setLayer2: setter('setLayer2', 'layer2'),
  setPreview: setter('setPreview', 'preview'),
  setDrafts: setter('setDrafts', 'drafts'),
  setCustomers: setter('setCustomers', 'customers'),
  setHelpers: setter('setHelpers', 'helpers'),
  setCustomerEdit: setter('setCustomerEdit', 'customerEdit'),
  regenerate: async () => { window.__calls.push(['regenerate']); return copy(); },
  undo: async (id) => { window.__calls.push(['undo', id]); return { ok: true, message: '', view: copy() }; },
  revoke: async (key) => { window.__calls.push(['revoke', key]); return copy(); },
  revokeCustomers: async (key) => { window.__calls.push(['revokeCustomers', key]); return copy(); },
  copy: async (key) => { window.__calls.push(['copy', key]); },
  onUpdate: (cb) => { window.__update = cb; },
};
