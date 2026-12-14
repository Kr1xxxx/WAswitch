// 自检：WAswitch #28 线路中途断线检测（零覆盖 webRequest、独立 netDown、代理复核防竞态、区分电脑没网）
// 与 #33 开机/解锁启动期间准确上报 loading（bootQueued）。
// 运行：node scripts/check-net-watch.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const { OfflineWatch, LITE_OFFLINE, WEB_OFFLINE, offlineMessage, DELAY_MS } = require('../src/offline-watch');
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
  const fns = [
    extractFn(mainSrc, 'function offlineIds()'),
    extractFn(mainSrc, 'function teamStatusOf(acc)'),
    extractFn(mainSrc, 'function reconnectStuck()'),
    extractFn(mainSrc, 'function trackNet()'),
    extractFn(mainSrc, 'function checkOffline()'),
    extractFn(mainSrc, 'async function runBootQueue('),
  ].join('\n\n');
  const ctx = vm.createContext({
    Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
    LITE_OFFLINE, WEB_OFFLINE, offlineMessage,
    formatOfflineNotice, netDownDetail,
    ...bindings,
  });
  vm.runInContext(`${fns}\nthis.__exports = { offlineIds, teamStatusOf, reconnectStuck, trackNet, checkOffline, runBootQueue };`, ctx);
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

  const nw = createNetWatch({
    netDown,
    now: () => now,
    getAccountSnapshot: (id) => {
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
    },
    verifyProxy: (id, snap) => {
      proxyCalls.push({ id, snap });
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

const WS_WA = { resourceType: 'webSocket', url: 'wss://web.whatsapp.com/ws/chat' };
const XHR_WA = { resourceType: 'xhr', url: 'https://web.whatsapp.com/api/ping' };

(async () => {
  await test('① 静态门禁：全仓 src/ 源码 webRequest.on 精确等于 5 处且不新增监听', async () => {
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
    assert.strictEqual(hits.length, 5, `期望 webRequest.on 精确等于 5 处，实际 ${hits.length} 处：\n${hits.join('\n')}`);
    assert.strictEqual(hits.filter((h) => h.startsWith('src/main.js:')).length, 4);
    assert.strictEqual(hits.filter((h) => h.startsWith('src/updater.js:')).length, 1);
    const watchBlankSrc = extractFn(mainSrc, 'function watchBlank(acc, view, ses)');
    assert.ok(watchBlankSrc.includes('netWatch.onDone(acc.id, d)'), 'watchBlank onCompleted 必须调用 netWatch.onDone');
    assert.ok(watchBlankSrc.includes('netWatch.onError(acc.id, d)'), 'watchBlank onErrorOccurred 必须调用 netWatch.onError');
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
      // 跳过非 web.whatsapp.com 的 xhr
      { resourceType: 'xhr', url: 'https://other.example.com/api', error: 'net::ERR_CONNECTION_REFUSED' },
      // 跳过非 xhr/webSocket 的资源类型
      { resourceType: 'image', url: 'https://web.whatsapp.com/a.png', error: 'net::ERR_CONNECTION_REFUSED' },
      { resourceType: 'script', url: 'https://web.whatsapp.com/a.js', error: 'net::ERR_CONNECTION_REFUSED' },
      // 跳过非连接层错误码，且 xhr 的 ERR_FAILED 不应误报
      { ...XHR_WA, error: 'net::ERR_FAILED' },
      { ...XHR_WA, error: 'net::ERR_CERT_AUTHORITY_INVALID' },
      { ...XHR_WA, error: 'net::ERR_BLOCKED_BY_CLIENT' },
      { ...WS_WA, error: 'net::ERR_CERT_COMMON_NAME_INVALID' },
    ];
    for (const d of cdnUrls) h.nw.onError('acc-1', d);
    assert.strictEqual(h.netDown.has('acc-1'), false, 'CDN/无关资源/非白名单错误不得置位 netDown');

    // 验证全部连接层错误码白名单均被识别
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
      h2.advance(NO_SUCCESS_MS + 1000);
      for (let i = 0; i < FAIL_THRESHOLD; i += 1) h2.nw.onError('acc-1', { ...XHR_WA, error: err });
      assert.strictEqual(h2.netDown.has('acc-1'), true, `白名单错误码 ${err} 连续 ${FAIL_THRESHOLD} 次应触发 netDown`);
    }

    // Electron 44 实测兼容：web.whatsapp.com 的 webSocket 握手失败折叠为 net::ERR_FAILED 时也能触发
    const hWs = makeHarness();
    hWs.nw.onDone('acc-1', { ...WS_WA, statusCode: 101 });
    hWs.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < FAIL_THRESHOLD; i += 1) hWs.nw.onError('acc-1', { ...WS_WA, error: 'net::ERR_FAILED' });
    assert.strictEqual(hWs.netDown.has('acc-1'), true, 'web.whatsapp.com webSocket ERR_FAILED 连续 3 次 + 90s 无成功应触发 netDown');
  });

  await test('②-b ERR_ABORTED / ERR_NETWORK_CHANGED 只重置连续计数，不累计失败', async () => {
    const h = makeHarness();
    h.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    h.advance(NO_SUCCESS_MS + 1000);

    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    // 来一次 ERR_ABORTED 重置计数
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_ABORTED' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_CONNECTION_RESET' });
    assert.strictEqual(h.netDown.has('acc-1'), false, 'ERR_ABORTED 后重置，2 次失败不该触发');

    // 再来一次 ERR_NETWORK_CHANGED 重置
    h.nw.onError('acc-1', { ...WS_WA, error: 'net::ERR_NETWORK_CHANGED' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), false, 'ERR_NETWORK_CHANGED 后重置，2 次失败不该触发');

    // 第 3 次才触发
    h.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h.netDown.has('acc-1'), true, '重新累计满 3 次后应触发');
  });

  await test('②-c 全部前置守卫：>=3次、>=90s无成功、!problems、logged_in、resume 60s保护窗及清理过渡计数', async () => {
    // 1. 距上次成功 < 90s 不触发，满 90s 才触发
    const h1 = makeHarness();
    h1.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    h1.advance(NO_SUCCESS_MS - 1000);
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h1.netDown.has('acc-1'), false, '< 90s 不得触发');
    h1.advance(1000);
    h1.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(h1.netDown.has('acc-1'), true, '满 90s 后应触发');

    // 2. 冷启动从未见过 onDone 时，也不能在 90s 内 3 次秒触发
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
    hProb.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 4; i += 1) hProb.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hProb.netDown.has('acc-1'), false);

    // 4. 非 logged_in（如 needs_qr）不触发
    const hQr = makeHarness({ acc: { loggedIn: false } });
    hQr.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hQr.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 4; i += 1) hQr.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hQr.netDown.has('acc-1'), false);

    // 5. resume 60s 保护窗且清理休眠前过渡计数
    const hRes = makeHarness();
    hRes.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hRes.advance(NO_SUCCESS_MS + 1000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    // 休眠醒来：清过渡计数 + 启 60s 保护窗
    hRes.nw.noteResume();
    hRes.advance(30_000);
    for (let i = 0; i < 5; i += 1) hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), false, 'resume 60s 保护窗内不得累计或触发');
    // 刚出 60s 保护窗：之前的 2 次过渡计数已被清理，再错 2 次不触发，第 3 次才触发
    hRes.advance(RESUME_GRACE_MS - 30_000 + 1000);
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), false, 'resume 清理过渡计数后，2 次错误不触发');
    hRes.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_TIMED_OUT' });
    assert.strictEqual(hRes.netDown.has('acc-1'), true, '保护窗外重新累计 3 次应触发');
  });

  await test('③ 代理号 proxy.test 复核：并发防重 + 异步回调前恢复/换代理/停号/删号/进problems/登出/resume 均不误置位', async () => {
    // 3a. 并发防重 + proxy.test 返回 ok:true 不置位
    let resolver;
    const hOk = makeHarness({
      acc: { proxy: 'socks5://127.0.0.1:7890' },
      verifyProxy: () => new Promise((r) => { resolver = r; }),
    });
    hOk.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hOk.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 6; i += 1) hOk.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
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
    hFail.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 3; i += 1) hFail.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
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
      hr.advance(NO_SUCCESS_MS + 1000);
      for (let i = 0; i < 3; i += 1) hr.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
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
    hTok.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 3; i += 1) hTok.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 1);
    hTok.nw.forget('acc-1');
    hTok.nw.onDone('acc-1', { ...XHR_WA, statusCode: 200 });
    hTok.advance(NO_SUCCESS_MS + 1000);
    for (let i = 0; i < 3; i += 1) hTok.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 2, 'forget 后应允许重新发起新的 proxy.test');
    // 旧请求先返回失败：不得置位，也不得清掉新请求的 inFlight 令牌
    resolvers[0]({ ok: false });
    await flush();
    assert.strictEqual(hTok.netDown.has('acc-1'), false);
    hTok.nw.onError('acc-1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    assert.strictEqual(resolvers.length, 2, '旧请求结束不得清掉新请求的并发防重锁');
    // 新请求返回失败：正常置位
    resolvers[1]({ ok: false });
    await flush();
    assert.strictEqual(hTok.netDown.has('acc-1'), true);
  });

  await test('④ netDown 独立于 problems：进 offlineIds 与 teamStatusOf(proxy_down)，不触发 reconnectStuck/停读，成功回调立清', async () => {
    const acc = { id: 'a1', name: '德国客户号', proxy: 'socks5://127.0.0.1:7890', loggedIn: true, mode: 'web' };
    const problems = new Map();
    const netDown = new Set();
    const bootQueued = new Set();
    const loginStates = new Map([['a1', 'logged_in']]);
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

    const helpers = loadMainHelpers({
      Date: { now: () => now },
      accounts: [acc],
      visibleAccounts: () => [acc],
      findAcc: (id) => (id === 'a1' ? acc : null),
      isLite: () => false,
      isParked: () => false,
      problems,
      netDown,
      bootQueued,
      loginStates,
      liteStates,
      proxyHealth,
      exitIps,
      exitChanges,
      accountStatus: () => 'ready',
      notifier: {
        unread: new Map(),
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
      views: new Map([['a1', {}]]),
      startAccount: async () => {},
      refresh: () => {},
    });

    // 通过 netWatch 触发 netDown（直连或代理确认不通）
    let t = now;
    const nw = createNetWatch({
      netDown,
      now: () => t,
      getAccountSnapshot: () => ({ exists: true, parked: false, loggedIn: true, hasProblem: problems.has('a1'), hasProxy: true, proxyKey: acc.proxy }),
      verifyProxy: async () => ({ ok: false }),
      onChange: () => {},
    });
    nw.onDone('a1', { ...WS_WA, statusCode: 101 });
    t += NO_SUCCESS_MS + 1000;
    for (let i = 0; i < 3; i += 1) nw.onError('a1', { ...XHR_WA, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
    await flush();

    // 1. netDown 置位但 problems 为空
    assert.strictEqual(netDown.has('a1'), true);
    assert.strictEqual(problems.size, 0, 'netDown 绝不写进 problems');

    // 2. offlineIds 包含 a1，复用既有 OfflineWatch 2 分钟延迟（每 15s tick 一次）
    assert.deepStrictEqual([...helpers.offlineIds()], ['a1']);
    helpers.checkOffline();
    assert.strictEqual(notices.length, 0, '断线刚开始不弹通知');
    for (let s = 0; s < 7; s += 1) {
      now += 15_000;
      helpers.checkOffline();
    }
    assert.strictEqual(notices.length, 0, '断线 105s（不满 2 分钟）不弹通知');
    now += 15_000;
    helpers.checkOffline();
    assert.strictEqual(notices.length, 1, '满 2 分钟应复用 OfflineWatch 弹一次通知');
    assert.strictEqual(notices[0].title, '德国客户号');
    assert.ok(!notices[0].body.includes('电脑没网'), '本机有网时不该提示电脑没网');

    // 3. teamStatusOf 映射为 proxy_down 且 proxy_ok: false
    const ts = helpers.teamStatusOf(acc);
    assert.strictEqual(ts.state, 'proxy_down');
    assert.strictEqual(ts.proxy_ok, false);

    // 4. reconnectStuck 绝不重载 netDown 账号，且 recheckUnread 不会因 netDown 停读聊天
    helpers.reconnectStuck();
    assert.deepStrictEqual(reconnected, [], 'reconnectStuck 绝不对 netDown 触发整页重载');
    const recheckSrc = extractFn(mainSrc, 'function recheckUnread()');
    assert.ok(!recheckSrc.includes('netDown'), 'recheckUnread 绝不因 netDown 停读聊天');

    // 5. trackNet 记录 down(proxy)，且无效状态码(407/502)和 CDN 成功不误清 netDown
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'down' && e.detail === 'proxy'), true);
    nw.onDone('a1', { ...XHR_WA, statusCode: 407 });
    nw.onDone('a1', { ...XHR_WA, statusCode: 502 });
    nw.onDone('a1', { resourceType: 'xhr', url: 'https://static.whatsapp.net/a.js', statusCode: 200 });
    assert.strictEqual(netDown.has('a1'), true, '407/502 或 CDN 成功不得清 netDown');

    // 6. 任一有效成功回调立即清 netDown，trackNet 记 up，teamStatusOf 恢复 ready
    nw.onDone('a1', { ...WS_WA, statusCode: 101 });
    assert.strictEqual(netDown.has('a1'), false);
    assert.deepStrictEqual([...helpers.offlineIds()], []);
    assert.strictEqual(helpers.teamStatusOf(acc).state, 'ready');
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'up'), true);

    // 7. 电脑没网时（electronNet.isOnline() === false），checkOffline 通知与 trackNet 均明确标出「电脑没网」
    online = false;
    now += 31 * 60 * 1000; // 过 30 分钟冷却
    helpers.checkOffline();
    netDown.add('a1');
    helpers.trackNet();
    assert.strictEqual(netEvents.some((e) => e.kind === 'down' && e.detail === '电脑没网'), true, '电脑没网时 trackNet 必须记「电脑没网」');
    for (let s = 0; s < 9; s += 1) {
      now += 15_000;
      helpers.checkOffline();
    }
    assert.strictEqual(notices.length, 2, '过冷却期再次断线满 2 分钟应弹一次通知');
    assert.ok(notices[1].body.includes('电脑没网'), `电脑没网通知应含「电脑没网」，实际：${notices[1].body}`);
  });

  await test('⑤ electronNet.isOnline() === false 时通知与连接记录均明确区分「电脑没网」', async () => {
    const m1 = formatOfflineNotice(['法国号'], { online: false, fallback: offlineMessage });
    assert.strictEqual(m1.title, '法国号');
    assert.ok(m1.body.includes('电脑没网'), `单号断网提示应含「电脑没网」，实际：${m1.body}`);

    const mN = formatOfflineNotice(['A', 'B', 'C', 'D'], { online: false, fallback: offlineMessage });
    assert.ok(mN.title.includes('电脑没网'), `多号标题应含「电脑没网」，实际：${mN.title}`);
    assert.ok(mN.body.includes('电脑没网') && mN.body.includes('A、B、C 等'));

    const mOn = formatOfflineNotice(['法国号'], { online: true, fallback: offlineMessage });
    assert.deepStrictEqual(mOn, offlineMessage(['法国号']));

    assert.strictEqual(netDownDetail({ proxy: 'socks5://127.0.0.1:7890' }, { online: false }), '电脑没网');
    assert.strictEqual(netDownDetail({ proxy: 'socks5://127.0.0.1:7890' }, { online: true }), 'proxy');
    assert.strictEqual(netDownDetail({ proxy: '' }, { online: true }), 'network');

    // 确认 main.js 真实接线：checkOffline + trackNet 均读取 electronNet.isOnline()
    const checkOfflineSrc = extractFn(mainSrc, 'function checkOffline()');
    assert.ok(checkOfflineSrc.includes('electronNet.isOnline()'), 'checkOffline 必须传入 electronNet.isOnline()');
    assert.ok(checkOfflineSrc.includes('formatOfflineNotice'), 'checkOffline 必须使用 formatOfflineNotice');
    const trackNetSrc = extractFn(mainSrc, 'function trackNet()');
    assert.ok(trackNetSrc.includes('netDownDetail') && trackNetSrc.includes('electronNet.isOnline()'), 'trackNet 必须区分电脑没网');
  });

  await test('⑥ bootQueued 与 #33：开机/解锁队列期 not_loaded 报 loading，停用/isParked/非队列报 stopped，中断与删停必清理', async () => {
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

    // 队列启动前未加载且未排队 -> stopped
    assert.strictEqual(helpers.teamStatusOf(accA).state, 'stopped');
    assert.strictEqual(helpers.teamStatusOf(accB).state, 'stopped');

    // 启动开机队列
    const p = helpers.runBootQueue([accA, accB, accC], { checkAbort: () => aborted });
    await flush();
    assert.strictEqual(statusSnapshots.length, 1);
    assert.deepStrictEqual(statusSnapshots[0], { when: 'during-a', a: 'loading', b: 'loading', c: 'loading' }, '排队期间全部未加载号必须上报 loading');

    // A 建好视图后出队，此时 B 和 C 仍在队列
    releaseA();
    await flush();
    assert.strictEqual(bootQueued.has('a'), false, '建好视图后应移除 bootQueued');
    assert.strictEqual(helpers.teamStatusOf(accA).state, 'ready');
    assert.strictEqual(helpers.teamStatusOf(accB).state, 'loading');
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'loading');

    // 模拟中途锁屏/登录锁中断：中断后剩余队列必须清空，C 回到 stopped
    aborted = true;
    releaseB();
    await p;
    assert.strictEqual(bootQueued.size, 0, '中断后 bootQueued 必须清空');
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'stopped', '未启动且已出队的号应报 stopped');

    // 即使 bootQueued 意外残留，isParked 也必须强制报 stopped
    bootQueued.add('c');
    parkedSet.add('c');
    assert.strictEqual(helpers.teamStatusOf(accC).state, 'stopped', 'isParked 账号必须报 stopped');

    // 静态验证 main.js 的清理挂点：parkAccount / removeAccount / destroyView / resume / 开机与解锁循环
    const parkSrc = extractFn(mainSrc, 'function parkAccount(acc)');
    assert.ok(parkSrc.includes('netWatch.forget(acc.id)'), 'parkAccount 必须清理 netWatch/netDown');
    assert.ok(parkSrc.includes('bootQueued.delete(acc.id)'), 'parkAccount 必须清理 bootQueued');

    const removeSrc = extractFn(mainSrc, 'async function removeAccount(id, { timeoutMs } = {})');
    assert.ok(removeSrc.includes('netWatch.forget(id)'), 'removeAccount 必须清理 netWatch/netDown');
    assert.ok(removeSrc.includes('bootQueued.delete(id)'), 'removeAccount 必须清理 bootQueued');

    const destroySrc = extractFn(mainSrc, 'function destroyView(id)');
    assert.ok(destroySrc.includes('netWatch.forget(id)'), 'destroyView（含换代理重建）必须清理 netWatch/netDown');

    const lockSrc = extractFn(mainSrc, 'async function checkLoginLock()');
    assert.ok(lockSrc.includes('runBootQueue('), '解锁启动循环必须接入 runBootQueue 维护 bootQueued');

    assert.ok(mainSrc.includes('netWatch.noteResume()'), 'powerMonitor resume 必须调用 netWatch.noteResume()');
  });

  if (failures) {
    console.error(`\n共 ${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
})();
