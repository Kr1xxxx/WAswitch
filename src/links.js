// 聊天里的链接只允许这几种，用系统浏览器或系统程序打开；其他（file:、javascript: 等）一律不开。
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const OFFICIAL_RELEASE_URL = 'https://github.com/Kr1xxxx/WAswitch/releases';

function isSafeLink(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  try {
    return ALLOWED_SCHEMES.has(new URL(raw).protocol);
  } catch {
    return false;
  }
}

// 未登录遇 426 强制更新时，只允许打开固定的官方发布页，拒绝渲染层传入任意链接。
function isOfficialReleaseUrl(raw) {
  if (!isSafeLink(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'github.com' && !u.port && !u.username && !u.password
      && !u.search && !u.hash
      && (u.pathname === '/Kr1xxxx/WAswitch/releases' || u.pathname === '/Kr1xxxx/WAswitch/releases/latest');
  } catch {
    return false;
  }
}

module.exports = { isSafeLink, isOfficialReleaseUrl, OFFICIAL_RELEASE_URL, ALLOWED_SCHEMES };
