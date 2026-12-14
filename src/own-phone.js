// 这个号自己的号码。两个来源：
//   phoneDetected：登录后从 WhatsApp 网页自己的 id 读到的，一定是完整的国际号码（'+数字'）
//   phone：用户在编辑里填的（phoneManual），可能没写国家码，比如「138 0000 0000」
// 上报给团队后台（teamPhone）和本机按国家码补号码（ownNumber）都以读到的为准；读不到时才用填的。
// 填的号码没明确写国家码就不用：猜不出国家码，宁可空着也不报错的号码。

const { parsePhone, clean } = require('./phone-parse');

const DETECTED_RE = /^\+\d{6,15}$/;
const INTL_RE = /^[1-9]\d{5,14}$/;

function cleanDetected(v) {
  const s = String(v == null ? '' : v).trim();
  return DETECTED_RE.test(s) ? s : '';
}

// 手填的号码明确写了国家码（+、00、(+49)、wa.me 链接）才算：按 phone-parse 的写法整理（去掉 (0) 等），
// 得到 '+数字'；没写的不猜，是 ''（parsePhone 对纯数字会猜，所以先自己判断是不是国际写法）
function typedIntl(phone) {
  const s = clean(phone);
  if (!s) return '';
  const t = s.replace(/^\(\s*(\+\s*\d+)\s*\)/, '$1'); // 「(+49) 151 …」
  if (!t.startsWith('+') && !t.replace(/\D/g, '').startsWith('00')) return '';
  if (/^\+[\s()./-]*0(?!0)/.test(t)) return ''; // 「+0123…」不是国家码（parsePhone 会去掉 0，这里不猜）
  const d = parsePhone(t).digits;
  return INTL_RE.test(d) ? `+${d}` : '';
}

// 这个号自己的完整号码：'+数字'；不确定就是 ''。上报团队后台（teamPhone）和本机取国家码（ownNumber）用同一套
function ownNumber(acc) {
  if (!acc) return '';
  return cleanDetected(acc.phoneDetected) || typedIntl(acc.phone);
}

// 给团队后台的格式
function teamPhone(acc) {
  return ownNumber(acc);
}

module.exports = { cleanDetected, teamPhone, ownNumber };
