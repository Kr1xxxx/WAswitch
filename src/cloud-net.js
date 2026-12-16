// 发给来财（laicrm.com）的请求走的那条路：团队登录和同步、聊天上传、翻译、语音转文字、客户卡、AI 状态都用这里的 fetch，
// 自动更新（含 MCP 文件下载）按 mode() 设自己的会话。以前团队同步用 Node 的 fetch（不读系统代理）、更新固定直连、
// 翻译跟随系统代理，三条路各走各的：Clash 关了但系统代理没关时翻译和客户卡连不上，只能走代理上网时同步连不上、7 天后锁成登录页。
//
// 规则：
// - 先跟随电脑的系统代理（Clash 开着系统代理时走 Clash；没设系统代理就是直连）。
// - 只有连不上代理本身时，马上改用直连再发一次，之后 10 分钟都直连；网络或系统代理变了（netChanged）就回到跟随系统代理。
//   「连不上代理」是两种：请求报代理的错（代理没开、隧道建不起来），或者代理回 407 要密码（Chromium 不报错，
//   给回一个 407 的回答）。407 是代理在转发之前回的，请求一个字节也没到来财，再发一次不会重复。
// - 别的错误（连接被断开、超时、域名解析不了、取消）不重发：请求可能已经到了来财。
// - 两个会话都是内存会话，不和任何 WhatsApp 账号共用 cookie 和代理。
const PROXY_FAIL_RE = /ERR_(PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SOCKS_CONNECTION_FAILED|MANDATORY_PROXY_CONFIGURATION_FAILED|NO_SUPPORTED_PROXIES|PROXY_AUTH)/;
const DIRECT_HOLD_MS = 10 * 60 * 1000;
// 断开旧连接等 Chromium 回话最多这么久（照 proxy.js 的 closeConnections：网络进程刚重开时这一句可能永远不回）
const CLOSE_WAIT_MS = 3000;
const SYSTEM_PARTITION = 'wa-cloud';
const DIRECT_PARTITION = 'wa-cloud-direct';

// session：Electron 的 session 模块（自检时换成假的）；now、timers：时钟（自检时换成假的）
function createCloudNet({ session, now = Date.now, timers = { setTimeout, clearTimeout } } = {}) {
  let ready = null; // Promise<{ system, direct }>
  let directUntil = 0;
  let gen = 0; // netChanged 一次加一：换网前发出的请求失败回来时，不再把直连的时间设回去

  function open() {
    if (!ready) {
      const system = session.fromPartition(SYSTEM_PARTITION, { cache: false });
      const direct = session.fromPartition(DIRECT_PARTITION, { cache: false });
      const p = Promise.all([system.setProxy({ mode: 'system' }), direct.setProxy({ mode: 'direct' })]).then(() => ({ system, direct }));
      p.catch(() => { if (ready === p) ready = null; }); // 设不上：这次请求失败，下次再设
      ready = p;
    }
    return ready;
  }

  const holding = () => now() < directUntil;
  // 这个会话发这个地址时走不走代理（resolveProxy 回 'DIRECT' 就是不走）；问不出来当作走代理
  async function viaProxy(ses, url) {
    try { return String(await ses.resolveProxy(url)).trim().toUpperCase() !== 'DIRECT'; } catch { return true; }
  }
  const isProxyFail = (e) => PROXY_FAIL_RE.test(String((e && e.message) || e || ''));

  // 和 fetch 一样的用法；init.body 只用字符串（连不上代理时要原样再发一次）
  async function fetch(url, init = {}) {
    const s = await open();
    if (holding()) return s.direct.fetch(url, init);
    const g = gen;
    const aborted = () => !!(init.signal && init.signal.aborted);
    let res;
    try {
      res = await s.system.fetch(url, init);
    } catch (e) {
      if (!isProxyFail(e) || aborted()) throw e;
    }
    if (res) {
      if (res.status !== 407) return res;
      // 这个地址根本没走代理（系统代理里写了不走代理的，或没设系统代理）：407 是对方自己回的，原样交回
      if (!(await viaProxy(s.system, url))) return res;
      // 代理要密码：这个回答丢掉（读它的内容会报 ERR_TUNNEL_CONNECTION_FAILED），改直连
      try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch {}
      if (aborted()) throw new DOMException('This operation was aborted', 'AbortError');
    }
    if (g === gen) directUntil = now() + DIRECT_HOLD_MS;
    return s.direct.fetch(url, init);
  }

  // 'system'：跟随系统代理；'direct'：系统代理刚连不上，这 10 分钟直连
  const mode = () => (holding() ? 'direct' : 'system');

  function closeConnections(ses) {
    return new Promise((resolve) => {
      const timer = timers.setTimeout(() => resolve(false), CLOSE_WAIT_MS);
      ses.closeAllConnections().then(() => { timers.clearTimeout(timer); resolve(true); }, () => { timers.clearTimeout(timer); resolve(false); });
    });
  }

  // 网络或系统代理变了：回到跟随系统代理，重新读系统代理，断开旧连接
  async function netChanged() {
    directUntil = 0;
    gen += 1;
    if (!ready) return;
    const s = await ready.catch(() => null);
    if (!s) return;
    await Promise.all([s.system, s.direct].map(async (ses) => {
      await ses.forceReloadProxyConfig().catch(() => {});
      await closeConnections(ses);
    }));
  }

  // 看门进程（src/log-watchdog.js）用：这个地址现在走哪个代理（Chromium 的写法，如 "PROXY 127.0.0.1:7890"、"DIRECT"）
  async function proxyFor(url) {
    if (holding()) return 'DIRECT';
    const s = await open();
    try { return String(await s.system.resolveProxy(url)); } catch { return 'DIRECT'; }
  }

  return { fetch, mode, netChanged, proxyFor };
}

// 软件里用的那一份：第一次用到时才建（主进程，app ready 之后）
let shared = null;
function instance() {
  if (!shared) shared = createCloudNet({ session: require('electron').session });
  return shared;
}

module.exports = {
  createCloudNet, PROXY_FAIL_RE, DIRECT_HOLD_MS, SYSTEM_PARTITION, DIRECT_PARTITION,
  fetch: (url, init) => instance().fetch(url, init),
  mode: () => instance().mode(),
  netChanged: () => instance().netChanged(),
  proxyFor: (url) => instance().proxyFor(url),
};
