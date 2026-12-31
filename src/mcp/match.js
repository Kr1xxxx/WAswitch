// 名字、号码怎么算对得上（找账号、找对话、找客户、找话术共用）。
// 名字：不分大小写、去掉重音（Müller 也能用 muller 找到）、空白合并
const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^00/, '');
const looksLikePhone = (v) => /^[+\d\s().-]+$/.test(String(v || '').trim()) && digits(v).length >= 6;

// 两个号码是不是同一个：去掉开头的 0，允许少写或多写国家码（号码末尾相同、重合至少 8 位）
function samePhone(a, b) {
  const x = digits(a).replace(/^0+/, '');
  const y = digits(b).replace(/^0+/, '');
  return x.length >= 6 && y.length >= 6 && (x === y || (Math.min(x.length, y.length) >= 8 && (x.endsWith(y) || y.endsWith(x))));
}

// 按名字或号码的一部分找对话。只有数字和 + ( ) . - 空格、至少 3 位数字时按号码找；本地写法 0151… 也试去掉开头的 0
function matcher(query) {
  const raw = String(query).trim();
  if (/^[\d\s+().-]+$/.test(raw) && digits(raw).length >= 3) {
    const alts = [...new Set([digits(raw), digits(raw).replace(/^0+/, '')])].filter((x) => x.length >= 3);
    return { isNumber: true, test: (c) => alts.some((x) => digits(c.number).includes(x) || (looksLikePhone(c.name) && digits(c.name).includes(x))) };
  }
  const q = fold(raw);
  return { isNumber: false, test: (c) => fold(c.name).includes(q) };
}

// 名字写错一点时最像的几个：一半以上的字两两挨着的顺序一样，或者有一个词一样（页面上找东西时也这么比，见 ai-page-lib.js 的 near）
function nearest(query, list, nameOf, max = 5) {
  const words = (x) => new Set(x.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
  const pairs = (x) => new Set(Array.from(x).map((c, i, a) => c + (a[i + 1] || '')).slice(0, -1));
  const share = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n += 1; return n; };
  const q = fold(query);
  const [w, p] = [words(q), pairs(q)];
  const score = (name) => { const t = pairs(name); return share(w, words(name)) + (p.size && t.size ? (2 * share(p, t)) / (p.size + t.size) : 0); };
  return list.map((x) => ({ x, s: score(fold(nameOf(x))) })).filter((r) => r.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, max).map((r) => r.x);
}

module.exports = { fold, digits, looksLikePhone, samePhone, matcher, nearest };
