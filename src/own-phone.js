// 这个号自己的号码。两个来源：
//   phoneDetected：登录后从 WhatsApp 网页自己的 id 读到的，一定是完整的国际号码（'+数字'）
//   phone：用户在编辑里填的（phoneManual），可能没写国家码，比如「138 0000 0000」
// 上报给团队后台（teamPhone）和本机按国家码补号码（ownNumber）都以读到的为准；读不到时才用填的。
// 填的号码没写 + 或 00 就不上报：猜不出国家码，宁可空着也不报错的号码。

const DETECTED_RE = /^\+\d{6,15}$/;
const INTL_RE = /^[1-9]\d{5,14}$/;

function cleanDetected(v) {
  const s = String(v == null ? '' : v).trim();
  return DETECTED_RE.test(s) ? s : '';
}

// 给团队后台的格式：'+数字'；不确定就是 ''
function teamPhone(acc) {
  if (!acc) return '';
  const detected = cleanDetected(acc.phoneDetected);
  if (detected) return detected;
  const typed = String(acc.phone || '').trim();
  let d;
  if (typed.startsWith('+')) d = typed.replace(/\D/g, '');
  else if (typed.startsWith('00')) d = typed.replace(/\D/g, '').slice(2);
  else return '';
  return INTL_RE.test(d) ? `+${d}` : '';
}

// 本机用来取国家码的号码（phone-parse 的 ccOf 自己会认写法）
function ownNumber(acc) {
  if (!acc) return '';
  return cleanDetected(acc.phoneDetected) || acc.phone || '';
}

module.exports = { cleanDetected, teamPhone, ownNumber };
