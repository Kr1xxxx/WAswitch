// 主进程卡住时把运行日志传到后台：一个很小的看门进程（Electron utilityProcess）。
// 主进程每 30 秒发一次心跳；连续 3 分钟没有心跳，看门进程自己读日志尾部（src/log-upload.js 的 collect/scrub），
// 以 main_stuck 传一份，然后等心跳回来。它只传日志，不结束、不重启主进程。
//
// 这个文件两用：
// - 主进程 require 它，用 startHost() 开看门进程、发心跳、转告系统睡眠和醒来；
// - utilityProcess 以它为入口运行时（有 process.parentPort）跑 runChild()。
// 设备令牌只经消息端口传进来，只放在内存里，不写盘、不写日志。
//
// 怎么连到后台：主进程卡住时 Chromium 的网络进程可能被收掉重开（见 docs/testing-pitfalls.md），而重新接上要靠主进程，
// 所以这里不用 Electron 的 net，用 Node 自己的 fetch，不经过 Chromium。Node 的 fetch 不读系统代理：
// 主进程把来财地址在系统代理下解析出的代理（cloud-net.proxyFor，形如 "PROXY 127.0.0.1:7890"）随配置传进来，
// 是 HTTP 代理就经它发（undici 的 ProxyAgent），连不上代理再直连一次（和 cloud-net 一样）。
// 限制：SOCKS 代理和 PAC 里更复杂的规则不支持，只能直连；只能走 SOCKS 才出得去的电脑上，main_stuck 传不上。
const path = require('path');

const BEAT_MS = 30 * 1000;
const TICK_MS = 10 * 1000;
const SEND_TIMEOUT_MS = 15 * 1000;
const PROXY_REFRESH_MS = 10 * 60 * 1000;
const MAX_SPAWNS_PER_HOUR = 3;

// ---------- 主进程这边 ----------
// config() -> null（没登录团队：不开看门进程）或 { token, server, logDir, stateFile, appVersion, platform, arch, startedAt }
// proxyFor(url) -> Promise<string>；memMb() -> 数字
function startHost({ utilityProcess, powerMonitor, config, proxyFor = async () => 'DIRECT', memMb = () => 0, log = () => {}, beatMs = BEAT_MS }) {
  let child = null;
  let sentSig = '';
  let proxy = 'DIRECT';
  let proxyAt = 0;
  let stopped = false;
  const spawns = [];

  function post(msg) {
    if (!child) return;
    try { child.postMessage(msg); } catch { /* 进程刚退出 */ }
  }
  function kill() {
    const c = child;
    child = null;
    sentSig = '';
    if (c) try { c.kill(); } catch {}
  }
  function spawn() {
    const now = Date.now();
    while (spawns.length && now - spawns[0] > 3600 * 1000) spawns.shift();
    if (spawns.length >= MAX_SPAWNS_PER_HOUR) return;
    spawns.push(now);
    try {
      const c = utilityProcess.fork(path.join(__dirname, 'log-watchdog.js'), [], { serviceName: 'WAswitch watchdog', stdio: 'ignore' });
      c.on('exit', (code) => {
        if (child !== c) return;
        child = null;
        sentSig = '';
        if (!stopped) log(`看门进程退出了（${code}），下次心跳时再开`);
      });
      child = c;
    } catch (e) {
      log(`看门进程开不起来：${e && e.message ? e.message : e}`);
    }
  }
  async function refreshProxy(server) {
    if (Date.now() - proxyAt < PROXY_REFRESH_MS && proxyAt) return;
    proxyAt = Date.now();
    try { proxy = String(await proxyFor(server)) || 'DIRECT'; } catch { proxy = 'DIRECT'; }
  }
  async function beat() {
    if (stopped) return;
    const cfg = config();
    if (!cfg) { kill(); return; }
    await refreshProxy(cfg.server);
    if (stopped) return;
    if (!child) spawn();
    if (!child) return;
    const full = { ...cfg, proxy };
    const sig = JSON.stringify(full);
    if (sig !== sentSig) { post({ t: 'config', cfg: full }); sentSig = sig; }
    post({ t: 'beat', mem_mb: Math.round(Number(memMb()) || 0) });
  }
  const onSuspend = () => post({ t: 'suspend' });
  const onResume = () => post({ t: 'resume' });
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  const timer = setInterval(() => { beat().catch(() => {}); }, beatMs);
  beat().catch(() => {});
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      powerMonitor.removeListener('suspend', onSuspend);
      powerMonitor.removeListener('resume', onResume);
      kill();
    },
    running: () => !!child,
    pid: () => (child ? child.pid : 0),
  };
}

// ---------- 看门进程这边 ----------
const PROXY_ERR_RE = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_CONNECT|407|Proxy/i;

// 来财地址的代理：只认 "PROXY host:port" / "HTTPS host:port"（第一项）；别的（DIRECT、SOCKS、空）都直连
function proxyUrl(spec) {
  const first = String(spec || '').split(';')[0].trim();
  const m = /^(PROXY|HTTPS)\s+([^\s]+)$/i.exec(first);
  if (!m) return '';
  return `${m[1].toUpperCase() === 'HTTPS' ? 'https' : 'http'}://${m[2]}`;
}

async function postLogs(cfg, body) {
  const url = `${cfg.server}/api/device/logs`;
  const init = () => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const p = proxyUrl(cfg.proxy);
  if (p) {
    try {
      const undici = require('undici');
      return await undici.fetch(url, { ...init(), dispatcher: new undici.ProxyAgent(p) });
    } catch (e) {
      const raw = `${e && e.message} ${e && e.cause && (e.cause.code || e.cause.message)}`;
      if (!PROXY_ERR_RE.test(raw) || (e && e.name === 'TimeoutError')) throw e;
      // 连不上代理：直连再试一次（请求还没到后台）
    }
  }
  return fetch(url, init());
}

function runChild() {
  const { collect, buildBody, createStuckWatch, Limiter } = require('./log-upload');
  let watch = null; // 第一次收到配置时建（自检会把时间调短：cfg.stuckMs、cfg.tickMs）
  let timer = null;
  let cfg = null;
  let mem = 0;
  let sending = false;
  const parentPid = process.ppid;

  async function upload() {
    if (!cfg || !cfg.token || sending) return;
    const limiter = new Limiter({ file: cfg.stateFile });
    if (!limiter.take('main_stuck')) return;
    sending = true;
    try {
      const now = Date.now();
      const meta = { app_version: cfg.appVersion, platform: cfg.platform, arch: cfg.arch, uptime_s: (now - cfg.startedAt) / 1000, mem_mb: mem };
      const body = buildBody('main_stuck', meta, collect({ dir: cfg.logDir, now, reason: 'main_stuck', meta, probeFile: cfg.probeFile || '' }));
      const res = await postLogs(cfg, body);
      if (res.status === 429) limiter.block();
      try { await res.arrayBuffer(); } catch {}
    } catch { /* 传不上就算了，不重试 */ } finally {
      sending = false;
    }
  }

  process.parentPort.on('message', (e) => {
    const m = e && e.data;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'config' && m.cfg && typeof m.cfg === 'object') { cfg = m.cfg; if (!watch) begin(); }
    else if (!watch) return;
    else if (m.t === 'beat') { watch.beat(); if (Number.isFinite(m.mem_mb)) mem = m.mem_mb; }
    else if (m.t === 'suspend') watch.suspend();
    else if (m.t === 'resume') watch.resume();
    else if (m.t === 'stop') process.exit(0);
  });
  process.parentPort.on('close', () => process.exit(0));
  function begin() {
    watch = createStuckWatch(cfg.stuckMs > 0 ? { timeoutMs: cfg.stuckMs } : {});
    timer = setInterval(() => {
      // 主进程不在了（被结束进程）：自己也退出
      try { process.kill(parentPid, 0); } catch (err) { if (err && err.code === 'ESRCH') process.exit(0); }
      if (watch.tick()) upload();
    }, cfg.tickMs > 0 ? cfg.tickMs : TICK_MS);
  }
}

if (require.main === module && process.parentPort) runChild();

module.exports = { startHost, proxyUrl, postLogs, BEAT_MS, TICK_MS };
