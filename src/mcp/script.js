// 把 AI 给的一段 JavaScript 包成能在脚本页面里跑的代码。不依赖 Electron，自检直接用。
const vm = require('vm');

const MAX_VALUE = 200000; // 结果最多带回这么多字，再长 AI 也读不了（server.js 只给前 40000 字）

// 只编译、不执行，用来认出写法和报语法错
function syntaxError(code) {
  try { new vm.Script(code, { filename: 'script' }); return null; } catch (e) { return e; }
}

// AI 有时给一个表达式（await wa.waiting()），有时给几行带 return 的语句，有时给一个函数：都认
function compile(source) {
  const src = String(source || '').trim().replace(/^```(?:js|javascript)?\s*\n([\s\S]*?)\n?```$/, '$1');
  if (!src) throw new Error('script 是空的。');
  const asValue = `async () => (\n${src.replace(/;+\s*$/, '')}\n)`;
  const asBody = `async () => {\n${src}\n}`;
  let fn = asValue;
  if (syntaxError(`(${asValue})`)) {
    const bad = syntaxError(`(${asBody})`);
    if (bad) {
      const at = /^script:(\d+)/.exec(String(bad.stack || ''));
      throw new Error(`脚本写错了：${bad.message}${at ? `（第 ${Math.max(1, Number(at[1]) - 1)} 行）` : ''}`);
    }
    fn = asBody;
  }
  return `(async () => {
  const box = window.__wa;
  const cut = (s) => (s.length > ${MAX_VALUE} ? s.slice(0, ${MAX_VALUE}) : s);
  const show = (v) => { if (typeof v === 'string') return v; try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); } };
  const print = (...a) => { box.log(a.map(show).join(' ')); };
  const wa = new Proxy(Object.create(null), { get: (_t, name) => (typeof name !== 'string' || name === 'then' ? undefined : async (...args) => {
    const r = await box.call(name, JSON.stringify(args));
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }) });
  const console = { log: print, info: print, warn: print, error: print, debug: print, table: print };
  try {
    let v = await (${fn})();
    if (typeof v === 'function') v = await v();
    return { ok: true, value: v === undefined ? undefined : Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object') ? cut(v.map(show).join('\\n')) : cut(show(v)) };
  } catch (e) {
    return { ok: false, error: cut(String((e && e.message) || e)) };
  }
})()`;
}

module.exports = { compile };
