// 把 AI 给的一段 JavaScript 包成能在脚本页面里跑的代码。不依赖 Electron，自检直接用。
const vm = require('vm');

const MAX_VALUE = 200000; // 结果最多带回这么多字，再长 AI 也读不了（server.js 只给前 40000 字）

// 只编译、不执行，用来认出写法和报语法错
function syntaxError(code) {
  try { new vm.Script(code, { filename: 'script' }); return null; } catch (e) { return e; }
}

// 一串字段差不多的对象：字段名只写一次，每行都一样的也只写一次。写成表格反而长的，还是一行一个对象。
// 在脚本页面里跑，不能用外面的东西
// 有一个字段本身又是一串对象（几个对话各带最后几条消息）：放在那一行下面，缩进两格，字段名也只写一次
function table(rows) {
  const plain = rows.map((r) => JSON.stringify(r)).join('\n');
  if (rows.length < 2 || rows.some(Array.isArray)) return plain;
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => r[k] !== undefined)))];
  if (keys.length > 40) return plain; // 每个对象的字段都不一样，写不成表格
  const raw = (v) => (v === undefined ? '' : typeof v === 'string' && v && !/[|\n"]|^\s|\s$|^(null|true|false|[-\d.]+)$/.test(v) ? v : JSON.stringify(v));
  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const deep = keys.filter((k) => rows.some((r) => Array.isArray(r[k]) && r[k].length) && rows.every((r) => r[k] === undefined || (Array.isArray(r[k]) && r[k].every(isObj))));
  const sub = deep.length === 1 ? deep[0] : '';
  const inner = sub ? [...new Set(rows.flatMap((r) => (r[sub] || []).flatMap((x) => Object.keys(x))))] : [];
  const same = keys.filter((k) => k !== sub && rows.every((r) => r[k] !== undefined && JSON.stringify(r[k]) === JSON.stringify(rows[0][k])));
  const vary = keys.filter((k) => k !== sub && !same.includes(k));
  if (!vary.length) return plain;
  const line = (r, ks) => ks.map((k) => raw(r[k])).join(' | ');
  const out = [
    same.length ? `每行都是：${same.map((k) => `${k}=${raw(rows[0][k])}`).join(' | ')}` : '',
    `每行依次是：${vary.join(' | ')}${sub ? `。下面缩进的是它的 ${sub}：${inner.join(' | ')}` : ''}`,
    ...rows.flatMap((r) => [line(r, vary), ...(sub ? (r[sub] || []).map((x) => `  ${line(x, inner)}`) : [])]),
  ].filter(Boolean).join('\n');
  return out.length < plain.length ? out : plain;
}

// 脚本里常见的两种写错，都不报错、结果却是空的，AI 会当成真的没有：忘了 await；字段名记错（c.unreadCount，其实叫 unread）。
// 前一种照样能用（later）；后一种记下来，跑完告诉 AI 有哪些字段。在脚本页面里跑，不能用外面的东西
function helpers() {
  const missed = new Map(); // 函数名.字段 -> 有的字段
  const protos = new WeakSet();
  // 说的就是同一样东西的叫法：照样给，不算记错
  const ALSO = { name: 'chat', phone: 'number', number: 'phone', body: 'text', message: 'text', content: 'text', fromMe: 'me' };
  const field = (k) => typeof k === 'string' && !/^\d+$/.test(k) && k !== 'then' && k !== 'toJSON';
  // 结果本身不包：它还是普通的对象，排序、放进 Set、复制、冻结都照常。只换它的原型：自己没有的字段才会问到原型，在那里记下来
  const proto = (base, name, list, have) => {
    const added = new Set(); // 脚本自己加的字段（c.done = true），再读不算记错
    const p = new Proxy(Object.create(base), { get: (t, k, self) => {
      if (!list && !have.has(k) && !added.has(k) && Object.hasOwn(ALSO, k) && have.has(ALSO[k])) return self[ALSO[k]];
      if (field(k) && !(k in t) && !added.has(k) && (list || !have.has(k))) missed.set(`${name}.${k}`, { name, key: k, list, have: [...have] });
      return Reflect.get(t, k, self);
    }, set: (t, k, v, self) => {
      added.add(k); missed.delete(`${name}.${String(k)}`);
      return Reflect.set(t, k, v, self);
    } });
    protos.add(p);
    return p;
  };
  // 一串里别的行有的字段也算有（没回的客户不是每个都有 tags）
  const watch = (v, name) => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) {
      const rows = v.length > 0 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x));
      const have = new Set(rows ? v.flatMap((x) => Object.keys(x)) : []);
      const one = rows ? proto(Object.prototype, name, false, have) : null; // 一串里的每一行用同一个
      for (const x of v) if (rows) row(x, name, one); else watch(x, name);
      Object.setPrototypeOf(v, proto(Array.prototype, name, true, have));
    } else row(v, name, proto(Object.prototype, name, false, new Set(Object.keys(v))));
    return v;
  };
  const row = (x, name, p) => { for (const [k, y] of Object.entries(x)) watch(y, `${name}.${k}`); Object.setPrototypeOf(x, p); };
  // wa.xxx() 给的：写了 await 就是平常的 Promise；没写、直接用结果的（.length、.map、for…of、拼进字里），停下来等到结果（sync）再给
  const NOW = Symbol('now');
  const later = (promise, sync) => {
    const get = (_t, k) => {
      if (k === 'then' || k === 'catch' || k === 'finally') return promise[k].bind(promise);
      if (k === 'constructor' || k === Symbol.toStringTag) return promise[k];
      const v = sync();
      if (k === NOW) return v;
      if (k === 'toJSON') return () => v;
      if (k === Symbol.toPrimitive) return () => (v && typeof v === 'object' ? String(v) : v);
      if (k === Symbol.isConcatSpreadable) return Array.isArray(v);
      return typeof v[k] === 'function' ? v[k].bind(v) : v[k];
    };
    return new Proxy({}, {
      get,
      has: (_t, k) => k in Object(sync()),
      ownKeys: () => Object.keys(Object(sync())),
      getOwnPropertyDescriptor: (_t, k) => { const d = Object.getOwnPropertyDescriptor(Object(sync()), k); return d && { ...d, configurable: true }; },
    });
  };
  // 结果里还有没等的（return list.map(async …)）：等完再给
  const settle = async (v, depth = 0) => {
    const x = await v;
    if (!x || typeof x !== 'object' || depth > 3) return x;
    if (Array.isArray(x)) return Promise.all(x.map((y) => settle(y, depth + 1)));
    if (x instanceof Set) return settle([...x], depth);
    if (x instanceof Map) return settle([...x].every(([k]) => typeof k === 'string') ? Object.fromEntries(x) : [...x], depth);
    const p = Object.getPrototypeOf(x);
    if (p !== Object.prototype && !protos.has(p)) return x;
    return Object.fromEntries(await Promise.all(Object.entries(x).map(async ([k, y]) => [k, await settle(y, depth + 1)])));
  };
  return { missed, watch, later, settle, NOW };
}

// 语法错里 AI 常犯、改法只有一种的，改好再跑（只在本来就跑不了时才改）：
//   编号没加引号：wa.click('Sales DE', @12)；
//   参数写成别的语言的样子：wa.search(['MOQ'], account: 'Sales DE', limit=100)，换成 wa.search(['MOQ'], { account: 'Sales DE', limit: 100 })；
//   在 forEach、map 这种不是 async 的函数里写 await wa.xxx()：换成停下来等的 waNow.xxx()，意思一样
const NAMED = /^\s*([A-Za-z_]\w*)\s*(?::|=(?![=>]))/;
function named(src) {
  const call = /\bwa\s*\.\s*\w+\s*\(/g;
  let [out, from] = ['', 0];
  while (call.exec(src)) {
    const open = call.lastIndex;
    const args = [];
    let [i, start, depth, quote] = [open, open, 0, ''];
    for (; i < src.length; i += 1) {
      const c = src[i];
      if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; } else if (`'"\``.includes(c)) quote = c;
      else if ('([{'.includes(c)) depth += 1;
      else if (')]}'.includes(c)) { if (!depth) break; depth -= 1; } else if (c === ',' && !depth) { args.push(src.slice(start, i)); start = i + 1; }
    }
    args.push(src.slice(start, i));
    const list = args.filter((a) => a.trim());
    const at = list.findIndex((a) => NAMED.test(a));
    if (at < 0 || !list.slice(at).every((a) => NAMED.test(a))) continue;
    out += `${src.slice(from, open)}${[...list.slice(0, at), `{${list.slice(at).map((a) => a.replace(NAMED, ' $1:')).join(',')} }`].join(',')}`;
    from = i;
    call.lastIndex = i;
  }
  return out + src.slice(from);
}
// 引号里的是要发的话、要找的字，不改
const outside = (re, to) => (s) => s.replace(new RegExp(`'(?:\\\\.|[^'\\\\\n])*'|"(?:\\\\.|[^"\\\\\n])*"|${re.source}`, 'g'), (x) => (/^['"]/.test(x) ? x : to(x)));
const FIXES = [
  outside(/`(?:\\.|[^`\\])*`|(?<=[(,[:]\s*)@m?\d+(?=\s*[,)\]}])/, (x) => (x[0] === '@' ? `'${x}'` : x)),
  named,
  outside(/\bawait\s+wa\s*\./, () => 'waNow.'),
];

// AI 有时给一个表达式（await wa.waiting()），有时给几行带 return 的语句，有时给一个函数：都认。跑不了的返回 { bad }
function wrap(src) {
  const asValue = `async () => (\n${src.replace(/;+\s*$/, '')}\n)`;
  if (!syntaxError(`(${asValue})`)) return { fn: asValue };
  const asBody = `async () => {\n${src}\n}`;
  const bad = syntaxError(`(${asBody})`);
  return bad ? { bad } : { fn: asBody };
}

function compile(source) {
  let src = String(source || '').trim().replace(/^```(?:js|javascript)?\s*\n([\s\S]*?)\n?```$/, '$1');
  if (!src) throw new Error('script 是空的。');
  const { bad, ...first } = wrap(src);
  let { fn } = first;
  for (const fix of FIXES) if (!fn) { src = fix(src); fn = wrap(src).fn; }
  if (!fn) {
    const at = /^script:(\d+)/.exec(String(bad.stack || ''));
    throw new Error(`脚本写错了：${bad.message}${at ? `（第 ${Math.max(1, Number(at[1]) - 1)} 行）` : ''}`);
  }
  return `(async () => {
  const box = window.__wa;
  const cut = (s) => (s.length > ${MAX_VALUE} ? s.slice(0, ${MAX_VALUE}) : s);
  const show = (v) => { if (typeof v === 'string') return v; try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); } };
  const table = ${table};
  const { missed, watch, later, settle, NOW } = (${helpers})();
  const notes = () => [...missed.values()].slice(0, 10);
  let printed = false;
  const print = (...a) => { printed = true; box.log(a.map(show).join(' ')); };
  const busy = new Set(); // 还没做完的调用
  const lost = new Map(); // 没人接的错：wa.open(…) 前面没写 await，又没用它的结果
  addEventListener('unhandledrejection', (e) => { lost.set(e.promise, e.reason); });
  addEventListener('rejectionhandled', (e) => { lost.delete(e.promise); });
  let n = 0;
  let last = { at: 0 };
  const wa = new Proxy(Object.create(null), { get: (_t, name) => (typeof name !== 'string' || name === 'then' ? undefined : (...args) => {
    const at = n += 1;
    let got = null; // 只认第一次拿到的，同一次调用的结果是同一个
    const open = (r) => { got ||= r.ok ? { v: watch(r.value, name) } : { e: new Error(r.error) }; if (got.e) throw got.e; if (at >= last.at) last = { at, name, v: got.v }; return got.v; };
    const raw = box.call(at, name, JSON.stringify(args));
    const p = raw.then(open);
    if (name !== 'waitFor') { busy.add(raw); raw.then(() => busy.delete(raw)); } // 等两样东西、先到的算（race）：另一样不用等
    return later(p, () => { p.catch(() => {}); busy.delete(raw); return open(got ? null : box.wait(at)); });
  }) });
  const waNow = new Proxy(wa, { get: (t, name) => (...args) => t[name](...args)[NOW] });
  const [account, page] = []; // 照着函数说明把参数名原样抄进来的（wa.search(words, account)）：当没写
  const console = { log: print, info: print, warn: print, error: print, debug: print, table: print };
  try {
    let v = await (${fn})();
    if (typeof v === 'function') v = await v();
    // 脚本返回了，还有没等的调用：等它们做完，不能做到一半就丢下。forEach 里的 async 就是这样，返回的那句话里已经少了它们的结果。
    // 返回以后还不停地调用的（定时器、死循环）不等
    const loose = (x, d = 0) => !!x && typeof x === 'object' && (typeof x.then === 'function' || (d < 4 && Object.values(x).some((y) => loose(y, d + 1))));
    const left = busy.size && !loose(v);
    const from = n;
    while (busy.size && n - from < 500) { await Promise.all(busy); await new Promise((r) => { setTimeout(r); }); }
    if (left || lost.size) await new Promise((r) => { setTimeout(r, 20); }); // 浏览器过一会儿才说哪个错没人接、后来又接了
    if (lost.size) throw [...lost.values()][0];
    if (left && v !== undefined) print('注意：脚本返回时还有 wa 调用没做完，返回的结果里可能少了它们的。forEach 不等 async，改用 for…of。');
    // 忘了 return 也没打印：给最后一步的结果，不用再问一次。只做了一步、结果是一句话的不会弄错；别的要说明，不然 AI 把 find 没找到的当成找到了
    if (v === undefined && !printed && last.v !== undefined) {
      v = last.v;
      if (n > 1 || typeof v !== 'string') print('注意：脚本没有返回东西（忘了 return，或者要找的没找到），下面只是最后一步 wa.' + last.name + ' 的结果。');
    }
    const seen = notes(); // 下面写成文字时也会读字段，那时的不算
    v = await settle(v);
    return { ok: true, missed: seen, value: v === undefined ? undefined : Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object') ? cut(table(v)) : cut(show(v)) };
  } catch (e) {
    return { ok: false, missed: notes(), error: cut(String((e && e.message) || e)) };
  }
})()`;
}

module.exports = { compile, table, helpers };
