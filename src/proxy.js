// 每个账号单独的代理。
//   socks5://127.0.0.1:7891          Clash 本地端口（推荐，DNS 也走代理）
//   http://127.0.0.1:7890
//   http://用户名:密码@1.2.3.4:8080  带密码的代理（Chromium 只支持 http 代理的密码验证）
// 留空表示直连：网页号跟随电脑的系统代理（Clash 开系统代理时走 Clash，关了就是本机网络）。
//
// 安全原则：代理配置了就必须走代理。代理连不上时请求直接失败，绝不悄悄改成直连，
// 否则会在用户不知情的情况下暴露真实 IP。
const { net, safeStorage, session } = require('electron');
const { canEncrypt } = require('./secure-storage');
const errtext = require('./errtext');
const { parse, normHost, passwordPlan, keepOldPassword } = require('./proxy-parse');

// 严禁向软件自身访问的后台/出口探测域名注入某个 WhatsApp 账号的代理凭据
function isSensitiveAuthTarget(rawUrl) {
  if (!rawUrl) return false;
  try {
    const host = normHost(new URL(String(rawUrl)).hostname);
    return host === 'laicrm.com' || host.endsWith('.laicrm.com')
      || host === 'ipinfo.io' || host.endsWith('.ipinfo.io');
  } catch {
    return false;
  }
}

function hostPortOf(rawUrl) {
  if (!rawUrl) return '';
  const s = String(rawUrl).trim();
  if (!s) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    const host = normHost(u.hostname);
    if (!host) return '';
    const port = u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : u.protocol === 'http:' || u.protocol === 'ws:' ? '80' : '');
    return port ? `${host}:${port}` : host;
  } catch {
    return '';
  }
}

// 追踪各账号会话里由 Service Worker / 后台发起（无 webContents）的在途请求，
// 使 app.on('login') 能精确归属到对应账号，解决同网关住宅代理多号 407 冲突。
function createSwAuthTracker({ now = Date.now, ttlMs = 60 * 1000, maxEntries = 2048 } = {}) {
  const inflight = new Map(); // reqId -> { accId, url, hostPort, at }
  const prune = () => {
    const cut = now() - ttlMs;
    for (const [id, rec] of inflight) if (rec.at < cut) inflight.delete(id);
  };
  return {
    onStart(accId, reqId, url) {
      if (!accId || reqId === undefined || !url) return;
      prune();
      const s = String(url);
      inflight.delete(reqId);
      inflight.set(reqId, { accId: String(accId), url: s, hostPort: hostPortOf(s), at: now() });
      while (inflight.size > maxEntries) inflight.delete(inflight.keys().next().value);
    },
    onDone(reqId) {
      inflight.delete(reqId);
    },
    forgetAccount(accId) {
      const id = String(accId);
      for (const [reqId, rec] of inflight) if (rec.accId === id) inflight.delete(reqId);
    },
    size() {
      prune();
      return inflight.size;
    },
    ownersFor(url) {
      if (!url) return [];
      prune();
      const target = String(url);
      const exact = new Set();
      for (const rec of inflight.values()) {
        if (rec.url === target) exact.add(rec.accId);
      }
      if (exact.size) return [...exact];
      const hp = hostPortOf(target);
      if (!hp) return [];
      const byHost = new Set();
      for (const rec of inflight.values()) {
        if (rec.hostPort && rec.hostPort === hp) byHost.add(rec.accId);
      }
      return [...byHost];
    },
  };
}

// 地址写错时用的“黑洞”代理：所有请求都会失败，而不是直连
const BLACKHOLE = 'socks5://127.0.0.1:9';

// 密码用系统钥匙串（Windows DPAPI / macOS Keychain）加密后再写盘
function encryptPassword(password) {
  if (!password) return '';
  if (!canEncrypt(safeStorage)) throw new Error('系统没有安全钥匙环，不能保存代理密码');
  return safeStorage.encryptString(password).toString('base64');
}

function decryptPassword(enc) {
  if (!enc) return '';
  if (!canEncrypt(safeStorage)) return '';
  try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch { return ''; }
}

// 候选账号必须先按请求所属 session 筛选。无法归属的后台请求仅在凭据完全一致时放行。
function credentialsFor(authInfo, accounts) {
  const targetHost = normHost(authInfo && authInfo.host);
  const choices = new Map();
  for (const acc of accounts) {
    const p = parse(acc.proxy);
    if (!p || p.error || !p.username || normHost(p.host) !== targetHost || p.port !== authInfo.port) continue;
    if (acc.proxyPassword && !canEncrypt(safeStorage)) return null;
    const password = decryptPassword(acc.proxyPassword);
    if (acc.proxyPassword && !password) return null;
    const value = { username: p.username, password };
    choices.set(JSON.stringify(value), value);
  }
  return choices.size === 1 ? [...choices.values()][0] : null;
}

// 断开这个会话的旧连接，等 Chromium 回话。回了算断开了，CLOSE_WAIT_MS 里没回算没断。
// 主进程卡了十几秒以上（Mac 上等钥匙串弹窗）之后，Chromium 的网络进程会被收掉重开；正好发给旧进程的这一句永远不回。
const CLOSE_WAIT_MS = 3000;
function closeConnections(ses) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), CLOSE_WAIT_MS);
    ses.closeAllConnections().then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
  });
}

// 把代理应用到账号的会话。返回 { ok } 或 { error }，出错时会话被设成黑洞，不会直连。
async function apply(ses, raw) {
  try {
    const p = parse(raw);
    if (p && p.error) {
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: BLACKHOLE });
      return { error: p.error };
    }
    // 断开旧连接没回话（见 closeConnections）：代理再设一遍、再断一次，这次是发给重开后的网络进程。
    // 还不回就当出错，不在没确认断开的情况下往下走
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // 直连号跟随系统代理：Clash 只开“系统代理”（没开 TUN）时也能连上 WhatsApp。
      // 代理号的规则里不写 DIRECT，代理不通时不会回落直连
      if (!p) await ses.setProxy({ mode: 'system' });
      else await ses.setProxy({ mode: 'fixed_servers', proxyRules: p.rules, proxyBypassRules: '<local>' });
      if (await closeConnections(ses)) return { ok: true };
    }
    throw new Error('断开旧连接没有回应');
  } catch (e) {
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: BLACKHOLE }).catch(() => {});
    return { error: e.message };
  }
}

// 通过某个会话访问查询出口 IP 的网址，返回出口 IP、国家、时区
function queryExit(ses, onLogin) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url: 'https://ipinfo.io/json', session: ses, useSessionCookies: false });
    const timer = setTimeout(() => { req.abort(); reject(new Error('连接超时（10 秒）')); }, 10000);
    req.on('login', (authInfo, callback) => onLogin(authInfo, callback));
    req.on('response', (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => { clearTimeout(timer); res.statusCode === 200 ? resolve(data) : reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })); });
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

function parseExit(body) {
  try { return JSON.parse(body); } catch { throw Object.assign(new Error(`ipinfo 返回的不是 JSON：${String(body).slice(0, 80)}`), { bad: true }); }
}

// 测出口失败：中文说明 + 原话（放进“详细信息”）。原话不带代理密码
function exitError(e, p) {
  const raw = errtext.rawOf(e);
  if (e && e.status) return { error: errtext.ipinfoStatus(e.status), detail: raw };
  if (e && e.bad) return { error: '查 IP 的网站返回的内容不对，过一会儿再测', detail: raw };
  if (errtext.hasChinese(raw)) return { error: p ? `代理连不上：${raw}` : raw };
  return { error: errtext.netReason(raw, { proxy: p }), detail: p ? `${raw}; ${p.rules}` : raw };
}

// 测试代理：通过它访问一个查询出口 IP 的网址，返回出口 IP、国家、时区。
// 用一个临时的内存会话，不影响任何账号。
// 所有测试共用一个临时分区，一次只跑一个，免得两个测试互相改代理、结果串号
let testQueue = Promise.resolve();
function test(raw, password) {
  const run = testQueue.then(() => testOnce(raw, password));
  testQueue = run.catch(() => {});
  return run;
}

async function testOnce(raw, password) {
  const p = parse(raw);
  if (!p) return { error: '没有填代理地址（直连无需测试）' };
  if (p.error) return { error: p.error };
  // 固定用一个内存分区，每次测试后清理
  const ses = session.fromPartition('proxytest', { cache: false });
  await ses.setProxy({ mode: 'fixed_servers', proxyRules: p.rules, proxyBypassRules: '<local>' });
  const started = Date.now();
  try {
    const body = await queryExit(ses, (authInfo, callback) => {
      if (authInfo.isProxy && p.username) callback(p.username, password || p.password);
      else callback();
    });
    const info = parseExit(body);
    return { ok: true, ip: info.ip, country: info.country, city: info.city, timezone: info.timezone, ms: Date.now() - started };
  } catch (e) {
    return exitError(e, p);
  } finally {
    ses.clearStorageData().catch(() => {});
    ses.closeAllConnections().catch(() => {});
  }
}

// 不填代理时查出口 IP：mode 'direct' 是这台电脑的真实 IP（轻量直连号、主号没设代理时比 IP 用），
// mode 'system' 跟随电脑的系统代理（直连网页号就是这么上网的）。只访问 ipinfo.io，不访问 WhatsApp。
async function testNoProxy(mode) {
  const ses = session.fromPartition(`proxytest-${mode}`, { cache: false });
  await ses.setProxy({ mode });
  const started = Date.now();
  try {
    const info = parseExit(await queryExit(ses, (_a, callback) => callback()));
    return { ok: true, ip: info.ip, country: info.country, city: info.city, timezone: info.timezone, ms: Date.now() - started };
  } catch (e) {
    return exitError(e, null);
  } finally {
    ses.clearStorageData().catch(() => {});
    ses.closeAllConnections().catch(() => {});
  }
}
const testDirect = () => testNoProxy('direct');
const testSystem = () => testNoProxy('system');

// 借某个号的代理下载一个文件（语音转文字的语言包：系统代理和直连都连不上 GitHub 时用，见 asr-packs.js）。
// 用一个单独的内存会话，不碰号自己的会话、Cookie 和登录状态；只认代理要的密码，网站要的不给。
// 返回和 fetch 差不多的 { ok, status, body }（body 是 ReadableStream），init.signal 能中途断开。
// key：每个号一个会话（asr-download-<key>），两个号同时下载时互不改对方的代理
async function fetchVia(key, raw, password, url, init = {}) {
  const p = parse(raw);
  if (!p || p.error) throw new Error('bad_proxy');
  const ses = session.fromPartition(`asr-download-${String(key).replace(/[^\w-]/g, '')}`, { cache: false });
  await ses.setProxy({ mode: 'fixed_servers', proxyRules: p.rules, proxyBypassRules: '<local>' });
  const signal = init.signal;
  if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  let finish;
  const done = new Promise((r) => { finish = r; });
  return new Promise((resolve, reject) => {
    const req = net.request({ url, session: ses, useSessionCookies: false, redirect: 'follow', cache: 'no-store' });
    let ctrl = null;
    const stop = () => {
      try { req.abort(); } catch {}
      const e = Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (ctrl) { try { ctrl.error(e); } catch {} } else reject(e);
      finish();
    };
    if (signal) signal.addEventListener('abort', stop, { once: true });
    req.on('login', (authInfo, callback) => { if (authInfo.isProxy && p.username) callback(p.username, password || p.password); else callback(); });
    req.on('response', (res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      if (!ok) { try { req.abort(); } catch {} finish(); resolve({ ok, status: res.statusCode, body: null }); return; }
      const body = new ReadableStream({
        start(c) {
          ctrl = c;
          res.on('data', (chunk) => { try { c.enqueue(new Uint8Array(chunk)); } catch {} });
          res.on('end', () => { try { c.close(); } catch {} finish(); });
          res.on('error', (e) => { try { c.error(e); } catch {} finish(); });
        },
        cancel() { try { req.abort(); } catch {} finish(); },
      });
      resolve({ ok, status: res.statusCode, body });
    });
    req.on('error', (e) => { if (ctrl) { try { ctrl.error(e); } catch {} } else reject(e); finish(); });
    req.end();
  }).finally(() => {
    // 下完再清这个会话（连接、缓存）
    done.then(() => { ses.closeAllConnections().catch(() => {}); });
  });
}

// 测试/连接时实际要用的明文密码：按 passwordPlan 决定，沿用旧密码时才解密已保存的那份
function passwordFor(oldRaw, oldEnc, newRaw, typed) {
  const plan = passwordPlan(oldRaw, newRaw, typed);
  if (plan.kind === 'new') return plan.password;
  if (plan.kind === 'old') return decryptPassword(oldEnc);
  return '';
}

module.exports = { parse, normHost, isSensitiveAuthTarget, createSwAuthTracker, passwordPlan, keepOldPassword, passwordFor, apply, test, testDirect, testSystem, fetchVia, encryptPassword, decryptPassword, credentialsFor };

