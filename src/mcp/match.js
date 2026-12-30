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

module.exports = { fold, digits, looksLikePhone, samePhone, matcher };
