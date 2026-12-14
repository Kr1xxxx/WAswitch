// 网页号线路中途断线检测（纯逻辑，零 Electron 依赖）。
//
// 仅复用 watchBlank() 既有的 onCompleted / onErrorOccurred 回调，严禁新增 webRequest 监听：
// - 只看 resourceType === 'webSocket'（非 CDN 的 WhatsApp 域名）与 host === 'web.whatsapp.com' 的 xhr；
// - 跳过 mmg / pps / static / media 等媒体与静态资源 CDN；
// - 连接层错误码白名单：ERR_PROXY_* / ERR_TUNNEL_* / ERR_SOCKS_* / ERR_CONNECTION_* /
//   ERR_TIMED_OUT / ERR_NAME_NOT_RESOLVED / ERR_INTERNET_DISCONNECTED / ERR_ADDRESS_UNREACHABLE；
// - 云端 Electron 44.11.4 实测：webSocket 握手失败会被 Chromium 折叠为 net::ERR_FAILED，
//   xhr 则保留精确连接层错误码；因此仅对 web.whatsapp.com 的 webSocket 额外兼容 net::ERR_FAILED，
//   xhr 仍严格拒绝 ERR_FAILED 防止 CORS/SW 误报；
// - ERR_ABORTED / ERR_NETWORK_CHANGED 只重置连续计数，不累计失败；
// - 连续失败 >= 3 次 + 距上次成功 >= 90s + !problems + logged_in + 不在 resume 后 60s 保护窗，
//   代理号再走单飞 proxy.test 复核（回调后二次校验账号状态与代理未变）确认不通后，才写入独立 netDown；
// - 任一有效成功回调立即清 netDown 并重置计数；绝不写入 problems，不触发整页重载或停读聊天。

const FAIL_THRESHOLD = 3;
const NO_SUCCESS_MS = 90 * 1000;
const RESUME_GRACE_MS = 60 * 1000;

const EXACT_CONN_ERRORS = new Set([
  'ERR_TIMED_OUT',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_ADDRESS_UNREACHABLE',
]);

const PREFIX_CONN_ERRORS = [
  'ERR_PROXY_',
  'ERR_TUNNEL_',
  'ERR_SOCKS_',
  'ERR_CONNECTION_',
];

function parseHost(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isCdnHost(host) {
  if (!host) return true;
  if (host === 'static.whatsapp.net' || host.endsWith('.static.whatsapp.net')) return true;
  if (/^(mmg|pps|static|media)[-.]/.test(host)) return true;
  if (/\.(mmg|pps|static|cdn)\./.test(host)) return true;
  return false;
}

function isTrackedRequest(d) {
  if (!d || typeof d !== 'object') return null;
  const type = d.resourceType;
  if (type !== 'xhr' && type !== 'webSocket') return null;
  const host = parseHost(d.url);
  if (!host || isCdnHost(host)) return null;
  if (type === 'xhr') return host === 'web.whatsapp.com' ? { type, host } : null;
  if (host === 'web.whatsapp.com' || host.endsWith('.whatsapp.com') || host.endsWith('.whatsapp.net')) {
    return { type, host };
  }
  return null;
}

function classifyError(err, type, host) {
  const code = String(err || '').replace(/^net::/i, '').trim();
  if (!code) return 'ignore';
  if (code === 'ERR_ABORTED' || code === 'ERR_NETWORK_CHANGED') return 'reset';
  if (EXACT_CONN_ERRORS.has(code) || PREFIX_CONN_ERRORS.some((p) => code.startsWith(p))) {
    return 'conn_error';
  }
  // Electron 44 实测将 webSocket 握手代理/TCP 失败折叠为 net::ERR_FAILED，仅放行 web.whatsapp.com 的 webSocket
  if (type === 'webSocket' && code === 'ERR_FAILED' && host === 'web.whatsapp.com') {
    return 'conn_error';
  }
  return 'ignore';
}

function createNetWatch({
  netDown = new Set(),
  now = Date.now,
  failThreshold = FAIL_THRESHOLD,
  noSuccessMs = NO_SUCCESS_MS,
  resumeGraceMs = RESUME_GRACE_MS,
  getAccountSnapshot = () => null,
  verifyProxy = async () => ({ ok: false }),
  onChange = () => {},
} = {}) {
  const states = new Map(); // id -> { failures, firstFailAt, lastSuccessAt, seq }
  const inFlight = new Map(); // id -> token（含排队中与执行中，防同号重复入队）
  const verifyQueue = []; // 后台 verifyProxy 串行队列，全局同时最多 1 个在途
  let verifyRunning = false;
  let lastResumeAt = 0;

  const ensure = (id) => {
    let st = states.get(id);
    if (!st) {
      st = { failures: 0, firstFailAt: 0, lastSuccessAt: 0, seq: 0 };
      states.set(id, st);
    }
    return st;
  };

  const safeSnapshot = (id) => {
    try { return getAccountSnapshot(id); } catch { return null; }
  };

  const inResumeGrace = (t) => lastResumeAt > 0 && t - lastResumeAt < resumeGraceMs;

  function drainVerifyQueue() {
    if (verifyRunning) return;
    while (verifyQueue.length > 0) {
      const job = verifyQueue.shift();
      if (inFlight.get(job.id) !== job.token) continue;
      const cur = states.get(job.id);
      if (!cur || cur !== job.st || cur.seq !== job.seqAtStart || inResumeGrace(now())) {
        inFlight.delete(job.id);
        continue;
      }
      const before = safeSnapshot(job.id);
      if (!before || !before.exists || before.parked || !before.loggedIn || before.hasProblem || !before.hasProxy || before.proxyKey !== job.proxyKeyAtStart) {
        inFlight.delete(job.id);
        continue;
      }
      verifyRunning = true;
      let checkPromise;
      try {
        checkPromise = Promise.resolve(verifyProxy(job.id, before));
      } catch {
        if (inFlight.get(job.id) === job.token) inFlight.delete(job.id);
        verifyRunning = false;
        continue;
      }
      checkPromise
        .then((res) => {
          if (inFlight.get(job.id) !== job.token) return;
          const live = states.get(job.id);
          if (!live || live !== job.st || live.seq !== job.seqAtStart) return;
          if (inResumeGrace(now())) return;
          if (res && res.ok) {
            live.failures = 0;
            live.firstFailAt = 0;
            live.lastSuccessAt = now();
            return;
          }
          const after = safeSnapshot(job.id);
          if (!after || !after.exists || after.parked || !after.loggedIn || after.hasProblem || !after.hasProxy || after.proxyKey !== job.proxyKeyAtStart) {
            return;
          }
          if (!netDown.has(job.id)) {
            netDown.add(job.id);
            try { onChange(job.id, true); } catch {}
          }
        }, () => {})
        .finally(() => {
          if (inFlight.get(job.id) === job.token) inFlight.delete(job.id);
          verifyRunning = false;
          drainVerifyQueue();
        });
      return;
    }
  }

  function noteResume() {
    lastResumeAt = now();
    inFlight.clear();
    for (const st of states.values()) {
      st.failures = 0;
      st.firstFailAt = 0;
      st.seq += 1;
    }
  }

  function forget(id) {
    if (!id) return;
    states.delete(id);
    inFlight.delete(id);
    netDown.delete(id);
  }

  function onDone(id, d) {
    if (!id || !d) return false;
    const req = isTrackedRequest(d);
    if (!req) return false;
    if (d.fromCache === true) return false;
    const code = d.statusCode;
    const okStatus = req.type === 'webSocket'
      ? code === 101
      : (typeof code === 'number' && ((code >= 200 && code < 300) || code === 304));
    if (!okStatus) return false;
    const st = ensure(id);
    st.failures = 0;
    st.firstFailAt = 0;
    st.lastSuccessAt = now();
    st.seq += 1;
    inFlight.delete(id);
    if (netDown.has(id)) {
      netDown.delete(id);
      try { onChange(id, false); } catch {}
    }
    return true;
  }

  function onError(id, d) {
    if (!id || !d) return false;
    const req = isTrackedRequest(d);
    if (!req) return false;
    const kind = classifyError(d.error, req.type, req.host);
    if (kind === 'ignore') return false;
    const st = ensure(id);
    if (kind === 'reset') {
      st.failures = 0;
      st.firstFailAt = 0;
      st.seq += 1;
      inFlight.delete(id);
      return false;
    }
    const t = now();
    if (inResumeGrace(t)) return false;
    const snap = safeSnapshot(id);
    if (!snap || !snap.exists || snap.parked || snap.hasProblem || !snap.loggedIn) return false;

    if (st.failures === 0) st.firstFailAt = t;
    st.failures += 1;
    if (netDown.has(id)) return false;

    const refAt = Math.max(st.lastSuccessAt, st.firstFailAt);
    if (st.failures < failThreshold || t - refAt < noSuccessMs) return false;

    if (!snap.hasProxy) {
      netDown.add(id);
      try { onChange(id, true); } catch {}
      return true;
    }

    if (inFlight.has(id)) return false;
    const token = {};
    inFlight.set(id, token);
    verifyQueue.push({
      id,
      token,
      st,
      seqAtStart: st.seq,
      proxyKeyAtStart: snap.proxyKey,
    });
    drainVerifyQueue();
    return true;
  }

  return {
    netDown,
    onDone,
    onError,
    noteResume,
    forget,
  };
}

// 区分「电脑没网」与代理/线路断线，避免本机断网时甩锅代理线路
function formatOfflineNotice(names, { online = true, fallback } = {}) {
  if (online !== false && typeof fallback === 'function') return fallback(names);
  if (online === false) {
    if (names.length === 1) {
      return { title: names[0], body: '电脑没网，已断线 2 分钟，客户发来的消息现在收不到。请检查本机网络。' };
    }
    const list = names.length > 3 ? `${names.slice(0, 3).join('、')} 等` : names.join('、');
    return { title: `${names.length} 个号断线了（电脑没网）`, body: `${list}因电脑没网已断线 2 分钟，客户发来的消息现在收不到。请检查本机网络。` };
  }
  if (names.length === 1) {
    return { title: names[0], body: '断线 2 分钟了，客户发来的消息现在收不到。点这里查看原因。' };
  }
  const list = names.length > 3 ? `${names.slice(0, 3).join('、')} 等` : names.join('、');
  return { title: `${names.length} 个号断线了`, body: `${list}断线 2 分钟了，客户发来的消息现在收不到。点这里查看。` };
}

function netDownDetail(acc, { online = true } = {}) {
  if (online === false) return '电脑没网';
  return acc && acc.proxy ? 'proxy' : 'network';
}

module.exports = {
  createNetWatch,
  formatOfflineNotice,
  netDownDetail,
  isTrackedRequest,
  classifyError,
  isCdnHost,
  FAIL_THRESHOLD,
  NO_SUCCESS_MS,
  RESUME_GRACE_MS,
};
