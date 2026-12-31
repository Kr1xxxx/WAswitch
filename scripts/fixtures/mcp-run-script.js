// 自检用：不开 Electron，直接在 Node 的 vm 里跑 AI 脚本（真的在 src/mcp/sandbox.js 里跑，由 check-mcp-sandbox.js 查）
const vm = require('vm');
const { compile } = require('../../src/mcp/script');

module.exports = async function runScript(source, { call, log, missed, signal }) {
  const window = {
    __wa: {
      call: async (name, args) => { try { return { ok: true, value: await call(name, JSON.parse(args)) }; } catch (e) { return { ok: false, error: e.message }; } },
      log,
    },
  };
  const code = compile(source);
  const stop = new Promise((_r, reject) => { signal?.addEventListener('abort', () => reject(new Error('已停止')), { once: true }); });
  const r = await Promise.race([vm.runInNewContext(code, { window }), stop]);
  if (r.missed) missed?.(r.missed);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
