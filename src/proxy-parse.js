// 代理地址解析和“旧密码还能不能用”的判断。不依赖 Electron，自检脚本可以直接用 node 跑。

const normHost = (h) => String(h || '').trim().replace(/^\[|\]$/g, '').toLowerCase();

function parse(raw) {
  const text = (raw || '').trim();
  if (!text) return null;
  // 没写协议时不猜：Clash 说明里开的是 socks 端口，按 http 去连会一直失败，报错又看不出原因
  if (!text.includes('://')) return { error: `请写上代理类型，例如 socks5://${text}（Clash 的端口一般用 socks5://）` };
  let url;
  try { url = new URL(text); } catch { return { error: '代理地址格式不对' }; }
  const scheme = url.protocol.replace(':', '');
  if (!['http', 'https', 'socks5'].includes(scheme)) return { error: `不支持的代理类型：${scheme}` };
  // new URL() 会丢掉和协议默认值相同的端口（http 的 80、https 的 443）：用户明明写了，要从原文里补回来
  let port = url.port;
  if (!port) {
    const authority = text.slice(text.indexOf('://') + 3).split(/[/?#\\]/)[0];
    const m = /:(\d+)$/.exec(authority.slice(authority.lastIndexOf('@') + 1));
    if (m) port = String(Number(m[1]));
  }
  if (!url.hostname || !port) {
    return { error: '代理地址需要包含 IP 和端口，例如 socks5://127.0.0.1:7891' };
  }
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { error: '代理端口无效（需为 1–65535）' };
  }
  let username;
  let password;
  try {
    username = decodeURIComponent(url.username || '');
    password = decodeURIComponent(url.password || '');
  } catch {
    return { error: '代理用户名或密码编码格式不对' };
  }
  if (scheme.startsWith('socks') && (username || password)) {
    return { error: 'socks 代理不支持用户名密码，请改用 http:// 代理，或在 Clash 里转成本地端口' };
  }
  return {
    scheme,
    host: normHost(url.hostname),
    port: portNum,
    rules: `${scheme}://${url.hostname}:${portNum}`,
    username,
    password,
    // 保存到 accounts.json 的形式：不含密码
    display: `${scheme}://${username ? `${encodeURIComponent(username)}@` : ''}${url.hostname}:${portNum}`,
  };
}

// 决定这次用哪个代理密码（保存和测试共用）。
//   typed：编辑页密码框里新填的；oldRaw：账号原来保存的代理地址（不含密码）。
// 返回 { kind: 'new', password }（用新填的或地址里带的）、{ kind: 'old' }（沿用已保存的）或 { kind: 'none' }。
// 旧密码只在 主机、端口、用户名 都没变时才沿用，否则会把一个代理的密码发给另一个代理。
function passwordPlan(oldRaw, newRaw, typed) {
  const p = parse(newRaw);
  if (!p || p.error || !p.username) return { kind: 'none' };
  const fresh = String(typed || '') || p.password;
  if (fresh) return { kind: 'new', password: fresh };
  const o = parse(oldRaw);
  const same = !!o && !o.error && o.host.toLowerCase() === p.host.toLowerCase() && o.port === p.port && o.username === p.username;
  return same ? { kind: 'old' } : { kind: 'none' };
}

// 保存时能不能沿用原来的加密密码：系统加密同一个密码每次得到的结果都不一样，
// 所以重新填了和原来相同的密码时要沿用旧的那份，否则会被当成“密码改了”而重建页面、重新登录。
//   oldPlain：原来保存的密码解密后的明文（没有或解不开时为空）。
function keepOldPassword(plan, oldPlain) {
  if (plan.kind === 'old') return true;
  return plan.kind === 'new' && !!oldPlain && plan.password === oldPlain;
}

module.exports = { parse, normHost, passwordPlan, keepOldPassword };
