// 自检用：不开 Electron，直接在 Node 的 vm 里跑 AI 脚本（真的在 src/mcp/sandbox.js 里跑，由 check-mcp-sandbox.js 查）
const vm = require('vm');
const { compile } = require('../../src/mcp/script');

module.exports = async function runScript(source, { call, log }) {
  const window = {
    __wa: {
      call: async (name, args) => { try { return { ok: true, value: await call(name, args) }; } catch (e) { return { ok: false, error: e.message }; } },
      log,
    },
  };
  const r = await vm.runInNewContext(compile(source), { window });
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
