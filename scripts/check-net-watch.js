// 自检：WAswitch #28 线路中途断线检测（零覆盖 webRequest、独立 netDown、代理复核防竞态、区分电脑没网）
// 与 #33 开机/解锁启动期间准确上报 loading（bootQueued）。
// 运行：node scripts/check-net-watch.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const { OfflineWatch, LITE_OFFLINE, WEB_OFFLINE, offlineMessage } = require('../src/offline-watch');
const {
  createNetWatch,
  formatOfflineNotice,
  netDownDetail,
  FAIL_THRESHOLD,
  NO_SUCCESS_MS,
  RESUME_GRACE_MS,
} = require('../src/net-watch');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

const flush = async (n = 20) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (ent.isFile() && /\.(m?js)$/.test(ent.name)) out.push(full);
  }
  return out;
}

// 从 src/main.js 精准抽取函数源码在沙箱中运行，验证主进程真实接线逻辑
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `src/main.js 找不到函数：${signature}`);
  // 先越过参数列表 (...)，避免把解构参数里的 { ... } 误当函数体
  const parenStart = src.indexOf('(', start);
  let pDepth = 0;
  let pos = parenStart;
  for (; pos < src.length; pos += 1) {
    if (src[pos] === '(') pDepth += 1;
    else if (src[pos] === ')') {
      pDepth -= 1;
      if (pDepth === 0) break;
    }
  }
  const braceStart = src.indexOf('{', pos + 1);
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数花括号未闭合：${signature}`);
}

function loadMainHelpers(bindings) {
  const bootStart = mainSrc.indexOf('const bootQueued = new Set();');
  const bootEnd = mainSrc.indexOf('\nfunction accountStatus(id)', bootStart);
  assert.ok(bootStart >= 0 && bootEnd > bootStart, '未找到 bootQueued / runBootQueue 区段');
  const bootBlock = mainSrc.slice(bootStart, bootEnd).replace('const bootQueued = new Set();', '');
  const fns = [
    bootBlock,
    extractFn(mainSrc, 'function offlineIds()'),
    extractFn(mainSrc, 'function teamStatusOf(acc)'),
    extractFn(mainSrc, 'function reconnectStuck()'),
    extractFn(mainSrc, 'function trackNet()'),
    extractFn(mainSrc, 'function checkOffline()'),
    extractFn(mainSrc, 'function setProblem(id, problem)'),
    extractFn(mainSrc, 'async function checkLogin(acc)'),
  ].join('\n\n');
  const ctx = vm.createContext({
    Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
    LITE_OFFLINE, WEB_OFFLINE, offlineMessage,
    formatOfflineNotice, netDownDetail,
    ...bindings,
  });
  vm.runInContext(
    `${fns}\nthis.__exports = { offlineIds, teamStatusOf, reconnectStuck, trackNet, checkOffline, setProblem, checkLogin, runBootQueue, dropBootQueued: typeof dropBootQueued === 'function' ? dropBootQueued : null };`,
    ctx,
  );
  return ctx.__exports;
}

function makeHarness(opts = {}) {
  let now = opts.startAt || 1_000_000;
  const netDown = new Set();
  const changes = [];
  const accounts = new Map();
  const proxyCalls = [];
  const defaultAcc = {
    id: 'acc-1',
    exists: true,
    parked: false,
    loggedIn: true,
    hasProblem: false,
    proxy: '',
    proxyPassword: '',
  };
  accounts.set('acc-1', { ...defaultAcc, ...(opts.acc || {}) });
  if (opts.extraAccounts) {
    for (const [id, data] of Object.entries(opts.extraAccounts)) {
      accounts.set(id, { ...defaultAcc, id, ...data });
    }
  }

  const nw = createNetWatch({
    netDown,
    now: () => now,
    getAccountSnapshot: opts.getAccountSnapshot || ((id) => {
      const a = accounts.get(id);
      if (!a || !a.exists) return { exists: false, parked: false, loggedIn: false, hasProblem: false, hasProxy: false, proxyKey: '' };
      return {
        exists: true,
        parked: !!a.parked,
        loggedIn: !!a.loggedIn,
        hasProblem: !!a.hasProblem,
        hasProxy: !!a.proxy,
        proxyKey: a.proxy ? `${a.proxy}\0${a.proxyPassword || ''}` : '',
      };
    }),
    verifyProxy: (id, snap) => {
      proxyCalls.push({ id, snap, at: now });
      if (opts.verifyProxy) return opts.verifyProxy(id, snap);
      return Promise.resolve({ ok: false, error: 'proxy dead' });
    },
    onChange: (id, down) => changes.push({ id, down, at: now }),
  });

  return {
    nw,
    netDown,
    changes,
    accounts,
    proxyCalls,
    now: () => now,
    advance: (ms) => { now += ms; },
  };
}

// 模拟真实持续断线：跨度 >= NO_SUCCESS_MS 的连续失败序列
function triggerSustainedErrors(h, id, detail, count = FAIL_THRESHOLD, spanMs = NO_SUCCESS_MS) {
  const step = Math.ceil(spanMs / Math.max(1, count - 1));
  for (let i = 0; i < count; i += 1) {
    if (i > 0) h.advance(step);
    h.nw.onError(id, detail);
  }
}

const WS_WA = { resourceType: 'webSocket', url: 'wss://web.whatsapp.com/ws/chat' };
const XHR_WA = { resourceType: 'xhr', url: 'https://web.whatsapp.com/api/ping' };

(async () => {
  await test('① 静态门禁：全仓 src/ 源码 webRequest.on 精确等于 6 处且不新增监听', async () => {
    const files = walkJsFiles(path.join(root, 'src'));
    const hits = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        const matches = line.match(/webRequest\.on/g);
        if (matches) {
          for (let i = 0; i < matches.length; i += 1) {
            hits.push(`${path.relative(root, file)}:${idx + 1}`);
          }
        }
      });
    }
    assert.strictEqual(hits.length, 6, `期望 webRequest.on 精确等于 6 处，实际 ${hits.length} 处：\n${hits.join('\n')}`);
    assert.strictEqual(hits.filter((h) => h.startsWith('src/main.js:')).length, 4);
    assert.strictEqual(hits.filter((h) => h.startsWith('src/updater.js:')).length, 1);
    assert.strictEqual(hits.filter((h) => h.startsWith('src/mcp/sandbox.js:')).length, 1); // 跑 AI 脚本的会话，和账号的会话无关：什么都不许联网
    const watchBlankSrc = extractFn(mainSrc, 'function watchBlank(acc, view, ses)');
    assert.ok(watchBlankSrc.includes('netWatch.onDone(acc.id, d)'), 'watchBlank onCompleted 必须调用 netWatch.onDone');
    assert.ok(watchBlankSrc.includes('netWatch.onError(acc.id, d)'), 'watchBlank onErrorOccurred 必须调用 netWatch.onError');
    assert.ok(watchBlankSrc.includes('try { netWatch.onDone(acc.id, d); } catch'), 'watchBlank onCompleted 调用 netWatch 必须有 try/catch 兜底');
    assert.ok(watchBlankSrc.includes('try { netWatch.onError(acc.id, d); } catch'), 'watchBlank onErrorOccurred 调用 netWatch 必须有 try/catch 兜底');
  });

  await test('② 信号过滤：仅统计 webSocket 与 web.whatsapp.com xhr 的连接层错误，跳过 CDN 与无关资源', async () => {
    const h = makeHarness();
    h.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    h.advance(NO_SUCCESS_MS + 1000);

    // 跳过 CDN（mmg / pps / static / media）
    const cdnUrls = [
      { resourceType: 'xhr', url: 'https://mmg.whatsapp.net/o1/v/t62', error: 'net::ERR_CONNECTION_RESET' },
      { resourceType: 'xhr', url: 'https://pps.whatsapp.net/v/t61', error: 'net::ERR_TIMED_OUT' },
      { resourceType: 'xhr', url: 'https://static.whatsapp.net/rsrc.php/a.js', error: 'net::ERR_PROXY_CONNECTION_FAILED' },
      { resourceType: 'webSocket', url: 'wss://mmg.whatsapp.net/ws', error: 'net::ERR_PROXY_CONNECTION_FAILED' },
      { resourceType: 'webSocket', url: 'wss://static.whatsapp.net/ws', error: 'net::ERR_FAILED' },
      { resourceType: 'webSocket', url: 'wss://pps.whatsapp.net/ws', error: 'net::ERR_CONNECTION_REFUSED' },
      { resourceType: 'xhr', url: 'https://other.example.com/api', error: 'net::ERR_CONNECTION_REFUSED' },
      { resourceType: 'image', url: 'https://web.whatsapp.com/a.png', error: 'net::ERR_CONNECTION_REFUSED' },
      { resourceType: 'script', url: 'https://web.whatsapp.com/a.js', error: 'net::ERR_CONNECTION_REFUSED' },
      { ...XHR_WA, error: 'net::ERR_FAILED' },
      { ...XHR_WA, error: 'net::ERR_CERT_AUTHORITY_INVALID' },
      { ...XHR_WA, error: 'net::ERR_BLOCKED_BY_CLIENT' },
      { ...WS_WA, error: 'net::ERR_CERT_COMMON_NAME_INVALID' },
    ];
    for (const d of cdnUrls) {
      h.advance(45_000);
      h.nw.onError('acc-1', d);
    }
    assert.strictEqual(h.netDown.has('acc-1'), false, 'CDN/无关资源/非白名单错误不得置位 netDown');

    // 验证全部连接层错误码白名单均被识别（跨度 >= 90s）
    const allowedErrors = [
      'net::ERR_PROXY_CONNECTION_FAILED',
      'net::ERR_TUNNEL_CONNECTION_FAILED',
      'net::ERR_SOCKS_CONNECTION_FAILED',
      'net::ERR_CONNECTION_RESET',
      'net::ERR_TIMED_OUT',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_INTERNET_DISCONNECTED',
      'net::ERR_ADDRESS_UNREACHABLE',
    ];
    for (const err of allowedErrors) {
      const h2 = makeHarness();
      h2.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
      h2.advance(10_000);
      triggerSustainedErrors(h2, 'acc-1', { ...XHR_WA, error: err });
      assert.strictEqual(h2.netDown.has('acc-1'), true, `白名单错误码 ${err} 持续满 90s 且连续 ${FAIL_THRESHOLD} 次应触发 netDown`);
    }

    // Electron 44 实测兼容：web.whatsapp.com 的 webSocket 握手失败折叠为 net::ERR_FAILED 时也能触发
    const hWs = makeHarness();
    hWs.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 });
    hWs.advance(10_000);
    triggerSustainedErrors(hWs, 'acc-1', { ...WS_WA, error: 'net::ERR_FAILED' });
    assert.strictEqual(hWs.netDown.has('acc-1'), true, 'web.whatsapp.com webSocket ERR_FAILED 持续满 90s 连续 3 次应触发 netDown');
  });

  await test('②-b [B-1] 长连接闲置满 90s 后 1.5s/2s/3s 闪断与 Clash 热重载绝不误报 netDown，必须连续失败跨度 >= 90s', async () => {
    // 场景 1：已登录并闲置 10 分钟（远超 90s），随后 3 秒内爆发 3 次断连闪断 -> 绝不误报
    const hBlip = makeHarness();
    hBlip.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 });
    hBlip.advance(10 * 60 * 1000); // 10 分钟无新 onDone
    hBlip.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    hBlip.advance(1000);
    hBlip.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    hBlip.advance(2000); // 总跨度仅 3s
    hBlip.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(hBlip.netDown.has('acc-1'), false, '闲置满 90s 后 3s 闪断绝不能置位 netDown');

    // 场景 2：Clash 热重载 2s 内连发 4 次 ERR_PROXY_CONNECTION_FAILED -> 绝不误报
    const hClash = makeHarness({ acc: { proxy: 'socks5://127.0.0.1:7890' } });
    hClash.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 });
    hClash.advance(5 * 60 * 1000);
    for (let i = 0; i < 4; i += 1) {
      hClash.advance(500); // 总跨度 2s
      hClash.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    }
    await flush();
    assert.strictEqual(hClash.proxyCalls.length, 0, 'Clash 2s 热重载闪断连 proxy.test 都不该触发');
    assert.strictEqual(hClash.netDown.has('acc-1'), false);

    // 场景 3：ERR_NETWORK_CHANGED 重置后 1.5s 内突发 3 次错误 -> 绝不误报
    const hNetChg = makeHarness();
    hNetChg.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hNetChg.advance(5 * 60 * 1000);
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_NETWORK_CHANGED' });
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    hNetChg.advance(750);
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    hNetChg.advance(750); // 总跨度 1.5s
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(hNetChg.netDown.has('acc-1'), false, 'ERR_NETWORK_CHANGED 后 1.5s 闪断绝不能误报');

    // 场景 4：继续持续失败满 90s（距本轮 firstFailAt >= 90s）才置位
    hNetChg.advance(NO_SUCCESS_MS - 1500 - 1000); // 89s
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(hNetChg.netDown.has('acc-1'), false, '距 firstFailAt 差 1s 满 90s 仍不触发');
    hNetChg.advance(1000); // 满 90s
    hNetChg.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(hNetChg.netDown.has('acc-1'), true, '连续失败跨度满 90s 才置位 netDown');
  });

  await test('②-c ERR_ABORTED / ERR_NETWORK_CHANGED 只重置连续计数与起点，不累计失败', async () => {
    const h = makeHarness();
    h.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    h.advance(NO_SUCCESS_MS + 1000);

    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    h.advance(50_000);
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    // 来一次 ERR_ABORTED 重置计数与 firstFailAt
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_ABORTED' });
    h.advance(50_000);
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    h.advance(50_000);
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(h.netDown.has('acc-1'), false, 'ERR_ABORTED 后重置，2 次失败不该触发');

    // 再来一次 ERR_NETWORK_CHANGED 重置
    h.nw.onError('acc-1', { ...WS_WA, error: 'net::ERR_NETWORK_CHANGED' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h.advance(45_000);
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), false, 'ERR_NETWORK_CHANGED 后重置，2 次失败不该触发');

    h.advance(45_000);
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), true, '重新累计满 3 次且跨度满 90s 后应触发');
  });

  await test('②-d 全部前置守卫：>=3次、>=90s无成功、!problems、logged_in、resume 60s保护窗及清理过渡计数', async () => {
    // 1. 距上次成功 < 90s 不触发，满 90s 才触发
    const h1 = makeHarness();
    h1.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h1.advance(45_000);
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h1.advance(44_000); // 89s
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h1.netDown.has('acc-1'), false, '< 90s 不得触发');
    h1.advance(1000); // 90s
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h1.netDown.has('acc-1'), true, '满 90s 后应触发');

    // 2. 冷启动从未见过 onDone 时，距首次失败 < 90s 不得秒触发
    const hCold = makeHarness();
    hCold.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hCold.advance(10_000);
    hCold.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hCold.advance(10_000);
    hCold.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hCold.netDown.has('acc-1'), false, '从未有成功记录时距首次失败 < 90s 不得秒触发');
    hCold.advance(NO_SUCCESS_MS);
    hCold.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hCold.netDown.has('acc-1'), true);

    // 3. problems.has(id) 时不触发
    const hProb = makeHarness({ acc: { hasProblem: true } });
    hProb.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hProb, 'acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' }, 4);
    assert.strictEqual(hProb.netDown.has('acc-1'), false);

    // 4. 非 logged_in（如 needs_qr）不触发
    const hQr = makeHarness({ acc: { loggedIn: false } });
    hQr.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hQr, 'acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' }, 4);
    assert.strictEqual(hQr.netDown.has('acc-1'), false);

    // 5. resume 60s 保护窗且清理休眠前过渡计数
    const hRes = makeHarness();
    hRes.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hRes.advance(10_000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hRes.advance(50_000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hRes.nw.noteResume();
    hRes.advance(30_000);
    for (let i = 0; i < 5; i += 1) hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), false, 'resume 60s 保护窗内不得累计或触发');
    hRes.advance(RESUME_GRACE_MS - 30_000 + 1000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hRes.advance(45_000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), false, 'resume 清理过渡计数后，2 次错误不触发');
    hRes.advance(45_000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), true, '保护窗外重新累计 3 次且跨度满 90s 应触发');
  });

  await test('②-e [I-3] onDone 严拒 fromCache===true 与非 304 的 3xx，webSocket 仅认 101，xhr 仅认 2xx/304', async () => {
    const h = makeHarness();
    h.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 });
    triggerSustainedErrors(h, 'acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), true);

    // 均不得误清 netDown
    const bogusDone = [
      { ...XHR_WA, statusCode: 200, fromCache: true },
      { ...XHR_WA, statusCode: 304, fromCache: true },
      { ...WS_WA, statusCode: 101, fromCache: true },
      { ...XHR_WA, statusCode: 301 },
      { ...XHR_WA, statusCode: 302 },
      { ...XHR_WA, statusCode: 307 },
      { ...XHR_WA, statusCode: 308 },
      { ...XHR_WA, statusCode: 407 },
      { ...XHR_WA, statusCode: 502 },
      { ...XHR_WA }, // 缺少 statusCode
      { ...WS_WA, statusCode: 200 },
      { ...WS_WA, statusCode: 302 },
      { ...WS_WA }, // 缺少 statusCode
    ];
    for (const d of bogusDone) {
      assert.strictEqual(h.nw.onDone('acc-1', d), false, `无效 onDone 必须返回 false：${JSON.stringify(d)}`);
      assert.strictEqual(h.netDown.has('acc-1'), true, `无效 onDone 不得清 netDown：${JSON.stringify(d)}`);
    }

    // xhr 304 (非缓存) 有效 -> 立即清 netDown
    assert.strictEqual(h.nw.onDone('acc-1', { ...XHR_WA, statusCode: 304, fromCache: false }), true);
    assert.strictEqual(h.netDown.has('acc-1'), false, 'xhr 非缓存 304 应清 netDown');

    // 再触发一次，用 xhr 204 清掉
    triggerSustainedErrors(h, 'acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), true);
    assert.strictEqual(h.nw.onDone('acc-1', { ...XHR_WA, statusCode: 204 }), true);
    assert.strictEqual(h.netDown.has('acc-1'), false);

    // 再触发一次，用 webSocket 101 清掉
    triggerSustainedErrors(h, 'acc-1', { ...WS_WA, error: 'net::ERR_FAILED' });
    assert.strictEqual(h.netDown.has('acc-1'), true);
    assert.strictEqual(h.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 }), true);
    assert.strictEqual(h.netDown.has('acc-1'), false);
  });

  await test('③ 代理号 proxy.test 复核：并发防重 + 跨号串行化 [N-1] + 异步回调前各竞态不误置位 + 异常兜底', async () => {
    // 3a. 同号并发防重 + proxy.test 返回 ok:true 不置位
    let resolver;
    const hOk = makeHarness({
      acc: { proxy: 'socks5://127.0.0.1:7890' },
      verifyProxy: () => new Promise((r) => { resolver = r; }),
    });
    hOk.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hOk, 'acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' }, 6);
    assert.strictEqual(hOk.proxyCalls.length, 1, '同号并发只允许发起 1 次 proxy.test');
    assert.strictEqual(hOk.netDown.has('acc-1'), false, 'proxy.test 未返回前不得提前置位');
    resolver({ ok: true, ms: 80 });
    await flush();
    assert.strictEqual(hOk.netDown.has('acc-1'), false, 'proxy.test 返回 ok:true 不得置位 netDown');

    // 3b. proxy.test 返回不通且状态未变 -> 置位 netDown
    const hFail = makeHarness({
      acc: { proxy: 'socks5://127.0.0.1:7890' },
      verifyProxy: () => Promise.resolve({ error: 'proxy unreachable' }),
    });
    hFail.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hFail, 'acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    await flush();
    assert.strictEqual(hFail.proxyCalls.length, 1);
    assert.strictEqual(hFail.netDown.has('acc-1'), true, 'proxy.test 确认不通后应置位 netDown');

    // 3c. 异步回调返回前发生各种状态变化：全部不得误置位
    const raceScenarios = [
      { name: '期间收到 onDone 恢复', mutate: (h) => h.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 }) },
      { name: '期间换了代理地址', mutate: (h) => { h.accounts.get('acc-1').proxy = 'socks5://127.0.0.1:7891'; } },
      { name: '期间换了代理密码', mutate: (h) => { h.accounts.get('acc-1').proxyPassword = 'new-secret'; } },
      { name: '期间账号停用 parked', mutate: (h) => { h.accounts.get('acc-1').parked = true; } },
      { name: '期间账号被删除', mutate: (h) => { h.accounts.get('acc-1').exists = false; } },
      { name: '期间账号进入 problems', mutate: (h) => { h.accounts.get('acc-1').hasProblem = true; } },
      { name: '期间账号登出', mutate: (h) => { h.accounts.get('acc-1').loggedIn = false; } },
      { name: '期间系统 resume', mutate: (h) => { h.nw.noteResume(); } },
      { name: '期间调用 forget', mutate: (h) => { h.nw.forget('acc-1'); } },
    ];
    for (const sc of raceScenarios) {
      let resFn;
      const hr = makeHarness({
        acc: { proxy: 'socks5://127.0.0.1:7890', proxyPassword: 'old' },
        verifyProxy: () => new Promise((r) => { resFn = r; }),
      });
      hr.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
      triggerSustainedErrors(hr, 'acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
      assert.strictEqual(hr.proxyCalls.length, 1, sc.name);
      sc.mutate(hr);
      resFn({ ok: false, error: 'timeout' });
      await flush();
      assert.strictEqual(hr.netDown.has('acc-1'), false, `竞态场景「${sc.name}」不得误置位 netDown`);
    }

    // 3d. forget 后新发起的第 2 次 proxy.test 不受旧请求结束干扰
    const resolvers = [];
    const hTok = makeHarness({
      acc: { proxy: 'socks5://127.0.0.1:7890' },
      verifyProxy: () => new Promise((r) => { resolvers.push(r); }),
    });
    hTok.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hTok, 'acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 1);
    hTok.nw.forget('acc-1');
    hTok.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    triggerSustainedErrors(hTok, 'acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 1, '串行队列下第 1 个仍在途，第 2 个须排队等待而非并发涌入');
    // 旧请求先返回失败：不得置位，且释放串行槽位后启动第 2 个请求
    resolvers[0]({ ok: false });
    await flush();
    assert.strictEqual(hTok.netDown.has('acc-1'), false, '旧请求结束不得误置位');
    assert.strictEqual(resolvers.length, 2, '旧请求结束后串行队列应自动推进第 2 个任务');
    // 新请求尚未返回期间，再来错误不重复入队
    hTok.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 2);
    // 新请求返回失败：正常置位
    resolvers[1]({ ok: false });
    await flush();
    assert.strictEqual(hTok.netDown.has('acc-1'), true);

    // 3e. [N-1] 多代理号同时触发时，verifyProxy 严格串行（并发数恒 <= 1），且排队期间已恢复的号跳过执行
    let activeCalls = 0;
    let maxActive = 0;
    const qResolvers = new Map();
    const hSer = makeHarness({
      acc: { proxy: 'socks5://127.0.0.1:7890' },
      extraAccounts: {
        'acc-2': { proxy: 'socks5://127.0.0.1:7891' },
        'acc-3': { proxy: 'socks5://127.0.0.1:7892' },
      },
      verifyProxy: (id) => {
        activeCalls += 1;
        if (activeCalls > maxActive) maxActive = activeCalls;
        return new Promise((r) => {
          qResolvers.set(id, (val) => { activeCalls -= 1; r(val); });
        });
      },
    });
    hSer.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hSer.nw.onDone('acc-2', { ...XHR_WA, statusCode: 200 });
    hSer.nw.onDone('acc-3', { ...XHR_WA, statusCode: 200 });
    // 三号同时开始持续失败 90s
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) hSer.advance(45_000);
      hSer.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
      hSer.nw.onError('acc-2', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
      hSer.nw.onError('acc-3', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    }
    assert.strictEqual(hSer.proxyCalls.length, 1, '多代理号同时达标时只能并发跑 1 个 verifyProxy');
    assert.strictEqual(maxActive, 1, 'verifyProxy 并发度必须严格 <= 1');
    // acc-2 在排队等待期间恢复了 -> 轮到它时必须跳过，不调用 verifyProxy
    hSer.nw.onDone('acc-2', { ...WS_WA, statusCode: 101 });
    qResolvers.get('acc-1')({ ok: false });
    await flush();
    assert.strictEqual(hSer.netDown.has('acc-1'), true);
    assert.strictEqual(hSer.proxyCalls.map((c) => c.id).join(','), 'acc-1,acc-3', '排队期间已恢复的 acc-2 应被跳过，直接跑 acc-3');
    qResolvers.get('acc-3')({ ok: false });
    await flush();
    assert.strictEqual(hSer.netDown.has('acc-2'), false);
    assert.strictEqual(hSer.netDown.has('acc-3'), true);
    assert.strictEqual(maxActive, 1);

    // 3f. [N-1] getAccountSnapshot 抛同步异常时不冒泡崩溃
    const hThrow = makeHarness({
      getAccountSnapshot: () => { throw new Error('boom'); },
    });
    assert.doesNotThrow(() => {
      hThrow.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    }, 'getAccountSnapshot 抛错不得冒泡触发 uncaughtException');
  });

  await test('④ netDown 独立于 problems + [I-1] needs_qr/setProblem 清 netDown + [I-2] 直连/断网不误报 proxy_down', async () => {
    const acc = { id: 'a1', name: '德国客户号', proxy: 'socks5://127.0.0.1:7890', loggedIn: true, mode: 'web' };
    const accDirect = { id: 'a2', name: '法国直连号', proxy: '', loggedIn: true, mode: 'web' };
    const problems = new Map();
    const netDown = new Set();
    const bootQueued = new Set();
    const loginStates = new Map([['a1', 'logged_in'], ['a2', 'logged_in']]);
    const liteStates = new Map();
    const proxyHealth = new Map([['a1', { ok: true, ms: 120, country: 'DE' }]]);
    const exitIps = new Map([['a1', '1.2.3.4']]);
    const exitChanges = new Set();
    const reconnected = [];
    const netEvents = [];
    const notices = [];
    let online = true;
    let now = 2_000_000;
    const offlineWatch = new OfflineWatch({ now: () => now });
    let loginStateReturn = 'needs_qr';

    let t = now;
    const nw = createNetWatch({
      netDown,
      now: () => t,
      getAccountSnapshot: (id) => {
        const a = id === 'a1' ? acc : id === 'a2' ? accDirect : null;
        if (!a) return { exists: false, parked: false, loggedIn: false, hasProblem: false, hasProxy: false, proxyKey: '' };
        return {
          exists: true,
          parked: false,
          loggedIn: loginStates.get(id) === 'logged_in',
          hasProblem: problems.has(id),
          hasProxy: !!a.proxy,
          proxyKey: a.proxy || '',
        };
      },
      verifyProxy: async () => ({ ok: false }),
      onChange: () => {},
    });

    const helpers = loadMainHelpers({
      Date: { now: () => now },
      accounts: [acc, accDirect],
      visibleAccounts: () => [acc, accDirect],
      findAcc: (id) => (id === 'a1' ? acc : id === 'a2' ? accDirect : null),
      isLite: () => false,
      isParked: () => false,
      problems,
      netDown,
      netWatch: nw,
      bootQueued,
      loginStates,
      liteStates,
      proxyHealth,
      exitIps,
      exitChanges,
      accountStatus: () => 'ready',
      notifier: {
        unread: new Map(),
        notify: () => {},
        notifyApp: (title, body) => notices.push({ title, body }),
        refresh: () => {},
        showWindow: () => {},
      },
      electronNet: { isOnline: () => online },
      offlineWatch,
      OFFLINE_TICK_MS: 15_000,
      offlineLastTick: 0,
      win: null,
      activeId: null,
      page: 'account',
      userActivate: () => {},
      netLog: true,
      netLastSeen: new Map(),
      netEvent: (id, kind, extra) => netEvents.push({ id, kind, ...extra }),
      problemCode: () => '',
      clearRetry: () => {},
      reconnect: (id) => reconnected.push(id),
      startLite: () => {},
      views: new Map([['a1', { webContents: {} }], ['a2', { webContents: {} }]]),
      pendingLoad: new Set(),
      loginChecking: new Set(),
      phoneRead: new Set(),
      clearDetectedPhone: () => {},
      setDetectedPhone: () => {},
      noteLoggedIn: () => {},
      armQrWatch: () => {},
      waPage: { loginState: async () => loginStateReturn, readOwnNumber: async () => '' },
      mcp: null,
      aiReader: { forget() {} },
      team: null,
      startAccount: async () => {},
      refresh: () => {},
    });

    // 通过 netWatch 持续失败 90s 触发 a1(代理) 和 a2(直连) netDown
    nw.onDone('a1', { ...WS_WA, statusCode: 101 });
    nw.onDone('a2', { ...WS_WA, statusCode: 101 });
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) t += 45_000;
      nw.onError('a1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
      nw.onError('a2', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    }
    await flush();

    // 1. netDown 置位但 problems 为空
    assert.strictEqual(netDown.has('a1'), true);
    assert.strictEqual(netDown.has('a2'), true);
    assert.strictEqual(problems.size, 0, 'netDown 绝不写进 problems');

    // 2. [I-2] teamStatusOf：本机有网时代理号报 proxy_down(proxy_ok:false)，直连号报 error(proxy_ok:null)
    const tsProxyOn = helpers.teamStatusOf(acc);
    assert.strictEqual(tsProxyOn.state, 'proxy_down');
    assert.strictEqual(tsProxyOn.proxy_ok, false);
    const tsDirectOn = helpers.teamStatusOf(accDirect);
    assert.strictEqual(tsDirectOn.state, 'error', '直连网页号 netDown 必须上报 error 而非 proxy_down');
    assert.strictEqual(tsDirectOn.proxy_ok, null);

    // 3. [I-2] 本机断网（pcOnline=false）时，代理号报 error 且 proxy_ok 不被强置 false（不甩锅代理）
    online = false;
    const tsProxyOff = helpers.teamStatusOf(acc);
    assert.strictEqual(tsProxyOff.state, 'error', '电脑没网时代理号应报 error 而非 proxy_down');
    assert.strictEqual(tsProxyOff.proxy_ok, true, '电脑没网时 proxy_ok 不得甩锅强置 false');
    online = true;

    // 4. [I-1] needs_qr 优先级高于 netDown，且 offlineIds 排除 needs_qr
    loginStates.set('a2', 'needs_qr');
    assert.strictEqual(helpers.teamStatusOf(accDirect).state, 'needs_qr', 'teamStatusOf 中 needs_qr 必须优先于 netDown');
    assert.deepStrictEqual([...helpers.offlineIds()], ['a1'], 'offlineIds 网页号分支必须排除 needs_qr');
    loginStates.set('a2', 'logged_in');
    nw.onDone('a2', { ...WS_WA, statusCode: 101 });

    // 5. offlineIds 包含 a1，复用既有 OfflineWatch 2 分钟延迟（每 15s tick 一次）
    assert.deepStrictEqual([...helpers.offlineIds()], ['a1']);
    helpers.checkOffline();
    assert.strictEqual(notices.length, 0);
    for (let s = 0; s < 7; s += 1) {
      now += 15_000;
      helpers.checkOffline();
    }
    assert.strictEqual(notices.length, 1 - 1, '断线 105s（不满 2 分钟）不弹通知');
    now += 15_000;
    helpers.checkOffline();
    assert.strictEqual(notices.length, 1, '满 2 分钟应复用 OfflineWatch 弹一次通知');
    assert.strictEqual(notices[0].title, '德国客户号');
    assert.ok(!notices[0].body.includes('电脑没网'));

    // 6. reconnectStuck 绝不重载 netDown 账号，且 recheckUnread 不会因 netDown 停读聊天
    helpers.reconnectStuck();
    assert.deepStrictEqual(reconnected, [], 'reconnectStuck 绝不对 netDown 触发整页重载');
    const recheckSrc = extractFn(mainSrc, 'function recheckUnread()');
    assert.ok(!recheckSrc.includes('netDown'), 'recheckUnread 绝不因 netDown 停读聊天');

    // 7. [I-1] setProblem(id, problem) 互斥清 netDown
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'down' && e.detail === 'proxy'), true);
    helpers.setProblem('a1', { kind: 'network', title: '打不开', short: '连不上', text: '测试' });
    assert.strictEqual(netDown.has('a1'), false, 'setProblem 设置问题时必须同步清 netDown 维持互斥');
    helpers.setProblem('a1', null);

    // 8. [I-1] checkLogin(acc) 查到 needs_qr 时必须清 netDown；mcpHooks.checkLogin 同样在源码里清 netDown
    netDown.add('a1');
    loginStateReturn = 'needs_qr';
    await helpers.checkLogin(acc);
    assert.strictEqual(netDown.has('a1'), false, 'checkLogin 查到 needs_qr 必须调用 netWatch.forget 清掉 netDown');
    const mcpCheckStart = mainSrc.indexOf('checkLogin: async (id) => {');
    const mcpCheckEnd = mainSrc.indexOf('readChats: async (id) => {', mcpCheckStart);
    assert.ok(mcpCheckStart > 0 && mcpCheckEnd > mcpCheckStart);
    const mcpCheckSrc = mainSrc.slice(mcpCheckStart, mcpCheckEnd);
    assert.ok(mcpCheckSrc.includes('netWatch.forget(id)'), 'mcpHooks.checkLogin 查到非 logged_in 时必须调用 netWatch.forget(id)');

    // 9. 任一有效成功回调立即清 netDown，trackNet 记 up，teamStatusOf 恢复 ready
    loginStates.set('a1', 'logged_in');
    netDown.add('a1');
    helpers.trackNet();
    nw.onDone('a1', { ...WS_WA, statusCode: 101 });
    assert.strictEqual(netDown.has('a1'), false);
    assert.deepStrictEqual([...helpers.offlineIds()], []);
    assert.strictEqual(helpers.teamStatusOf(acc).state, 'ready');
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'up'), true);

    // 10. 电脑没网时（electronNet.isOnline() === false），checkOffline 通知与 trackNet 均明确标出「电脑没网」
    online = false;
    now += 31 * 60 * 1000;
    helpers.checkOffline();
    netDown.add('a1');
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'down' && e.detail === '电脑没网'), true, '电脑没网时 trackNet 必须记「电脑没网」');
    for (let s = 0; s < 9; s += 1) {
      now += 15_000;
      helpers.checkOffline();
    }
    assert.strictEqual(notices.length, 2);
    assert.ok(notices[1].body.includes('电脑没网'));
  });

  await test('⑤ electronNet.isOnline() === false 时通知与连接记录均明确区分「电脑没网」', async () => {
    const m1 = formatOfflineNotice(['法国号'], { online: false, fallback: offlineMessage });
    assert.strictEqual(m1.title, '法国号');
    assert.ok(m1.body.includes('电脑没网'));

    const mN = formatOfflineNotice(['A', 'B', 'C', 'D'], { online: false, fallback: offlineMessage });
    assert.ok(mN.title.includes('电脑没网'));
    assert.ok(mN.body.includes('电脑没网') && mN.body.includes('A、B、C 等'));

    const mOn = formatOfflineNotice(['法国号'], { online: true, fallback: offlineMessage });
    assert.deepStrictEqual(mOn, offlineMessage(['法国号']));

    assert.strictEqual(netDownDetail({ proxy: 'socks5://127.0.0.1:7890' }, { online: false }), '电脑没网');
    assert.strictEqual(netDownDetail({ proxy: 'socks5://127.0.0.1:7890' }, { online: true }), 'proxy');
    assert.strictEqual(netDownDetail({ proxy: '' }, { online: true }), 'network');

    const checkOfflineSrc = extractFn(mainSrc, 'function checkOffline()');
    assert.ok(checkOfflineSrc.includes('electronNet.isOnline()'));
    assert.ok(checkOfflineSrc.includes('formatOfflineNotice'));
    const trackNetSrc = extractFn(mainSrc, 'function trackNet()');
    assert.ok(trackNetSrc.includes('netDownDetail') && trackNetSrc.includes('electronNet.isOnline()'));
  });

  await test('⑥ bootQueued 与 #33 + [N-2] 递增代数防锁屏闪断重入误清：开机/解锁 loading，停用/isParked stopped', async () => {
    const accA = { id: 'a', name: 'A', proxy: '', mode: 'web' };
    const accB = { id: 'b', name: 'B', proxy: '', mode: 'web' };
    const accC = { id: 'c', name: 'C', proxy: '', mode: 'web' };
    const parkedSet = new Set();
    const views = new Map();
    const bootQueued = new Set();
    const netDown = new Set();
    const problems = new Map();
    const loginStates = new Map();
    const liteStates = new Map();
    const existing = new Set(['a', 'b', 'c']);
    let aborted = false;

    const statusSnapshots = [];
    let releaseA;
    let releaseB;

    const helpers = loadMainHelpers({
      accounts: [accA, accB, accC],
      visibleAccounts: () => [accA, accB, accC].filter((a) => !parkedSet.has(a.id)),
      findAcc: (id) => (existing.has(id) ? [accA, accB, accC].find((a) => a.id === id) : null),
      isLite: () => false,
      isParked: (acc) => parkedSet.has(acc.id),
      problems,
      netDown,
      bootQueued,
      loginStates,
      liteStates,
      proxyHealth: new Map(),
      exitIps: new Map(),
      exitChanges: new Set(),
      notifier: { unread: new Map() },
      electronNet: { isOnline: () => true },
      views,
      accountStatus: (id) => (views.has(id) ? 'ready' : 'not_loaded'),
      startAccount: (acc) => {
        if (acc.id === 'a') {
          statusSnapshots.push({
            when: 'during-a',
            a: helpers.teamStatusOf(accA).state,
            b: helpers.teamStatusOf(accB).state,
            c: helpers.teamStatusOf(accC).state,
          });
          return new Promise((r) => { releaseA = () => { views.set('a', {}); r(); }; });
        }
        if (acc.id === 'b') {
          return new Promise((r) => { releaseB = () => { views.set('b', {}); r(); }; });
        }
        views.set(acc.id, {});
        return Promise.resolve();
      },
      refresh: () => {},
    });

    assert.strictEqual(helpers.teamStatusOf(accA).state, 'stopped');
    assert.strictEqual(helpers.teamStatusOf(accB).state, 'stopped');

    const p = helpers.runBootQueue([accA, accB, accC], { checkAbort: () => aborted });
    await flush();
    assert.strictEqual(statusSnapshots.length, 1);
    assert.deepStrictEqual(statusSnapshots[0], { when: 'during-a', a: 'loading', b: 'loading', c: 'loading' });

    releaseA();
    await flush();
    assert.strictEqual(bootQueued.has('a'), false);
    assert.strictEqual(helpers.teamStatusOf(accA).state, 'ready');
    assert.strictEqual(helpers.teamStatusOf(accB).state, 'loading');
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'loading');

    aborted = true;
    releaseB();
    await p;
    assert.strictEqual(bootQueued.size, 0);
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'stopped');

    // [N-2] 锁屏闪断重入：旧队列 #1 挂在 startAccount('a')，新队列 #2 启动后，旧队列 #1 结束不得误清 #2 的 bootQueued
    aborted = false;
    views.clear();
    let releaseRun1A;
    let releaseRun2A;
    let runCall = 0;
    const hReentry = loadMainHelpers({
      accounts: [accA, accB],
      visibleAccounts: () => [accA, accB],
      findAcc: (id) => [accA, accB].find((x) => x.id === id) || null,
      isLite: () => false,
      isParked: () => false,
      problems: new Map(),
      netDown: new Set(),
      bootQueued,
      loginStates: new Map(),
      liteStates: new Map(),
      proxyHealth: new Map(),
      exitIps: new Map(),
      exitChanges: new Set(),
      notifier: { unread: new Map() },
      electronNet: { isOnline: () => true },
      views,
      accountStatus: (id) => (views.has(id) ? 'ready' : 'not_loaded'),
      startAccount: (acc) => {
        runCall += 1;
        if (runCall === 1) return new Promise((r) => { releaseRun1A = r; });
        if (runCall === 2) return new Promise((r) => { releaseRun2A = () => { views.set(acc.id, {}); r(); }; });
        views.set(acc.id, {});
        return Promise.resolve();
      },
      refresh: () => {},
    });
    const q1 = hReentry.runBootQueue([accA, accB], { checkAbort: () => false });
    await flush();
    // 锁屏停号清空后又解锁重入启动新队列 #2
    bootQueued.clear();
    const q2 = hReentry.runBootQueue([accA, accB], { checkAbort: () => false });
    await flush();
    assert.strictEqual(bootQueued.has('a'), true);
    assert.strictEqual(bootQueued.has('b'), true);
    // 旧队列 #1 此时完成并走 finally：绝不能清掉新队列 #2 的 bootQueued
    releaseRun1A();
    await q1;
    assert.strictEqual(bootQueued.has('a'), true, '[N-2] 旧队列 finally 绝不能误清重入新队列的 a');
    assert.strictEqual(bootQueued.has('b'), true, '[N-2] 旧队列 finally 绝不能误清重入新队列的 b');
    assert.strictEqual(hReentry.teamStatusOf(accB).state, 'loading');
    // 新队列 #2 正常完成
    releaseRun2A();
    await q2;
    assert.strictEqual(bootQueued.size, 0);

    // 即使 bootQueued 意外残留，isParked 也必须强制报 stopped
    bootQueued.add('c');
    parkedSet.add('c');
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'stopped');

    // 静态验证 main.js 的清理挂点
    const parkSrc = extractFn(mainSrc, 'function parkAccount(acc)');
    assert.ok(parkSrc.includes('netWatch.forget(acc.id)'));
    assert.ok(parkSrc.includes('dropBootQueued(acc.id)'));

    const removeSrc = extractFn(mainSrc, 'async function removeAccount(id, { timeoutMs } = {})');
    assert.ok(removeSrc.includes('netWatch.forget(id)'));
    assert.ok(removeSrc.includes('dropBootQueued(id)'));

    const destroySrc = extractFn(mainSrc, 'function destroyView(id)');
    assert.ok(destroySrc.includes('netWatch.forget(id)'));

    const lockSrc = extractFn(mainSrc, 'async function checkLoginLock()');
    assert.ok(lockSrc.includes('runBootQueue('));
    assert.ok(mainSrc.includes('netWatch.noteResume()'));
  });

  if (failures) {
    console.error(`\n共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
})();
