// 自检脚本：不需要联网，不需要 WhatsApp 账号。
// 检查三件事：
//   1. 两个账号的浏览器标识、语言、时区各自生效、互不影响
//   2. 设了代理的账号，流量确实走代理
//   3. 页面刷新后以上设置仍然生效
//   4. 代理连不上时，请求失败，而不是悄悄改成直连
//   5. Shared Worker、Service Worker 里的 UA、语言、时区和页面一致（WhatsApp 网页版有 Service Worker）
// 运行：npx electron scripts/check-isolation.js
const { app, BrowserWindow, session } = require('electron');
const http = require('http');
const fingerprint = require('../src/fingerprint');
const proxy = require('../src/proxy');
const { clearSessionCache } = require('../src/cache');

const PROBE = `(async () => {
  const uad = navigator.userAgentData
    ? await navigator.userAgentData.getHighEntropyValues(['platform', 'fullVersionList'])
    : null;
  return {
    ua: navigator.userAgent,
    platform: navigator.platform,
    languages: navigator.languages,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    chPlatform: uad && uad.platform,
    chBrands: uad && uad.fullVersionList.map((b) => b.brand).join(', '),
    body: document.body.innerText,
  };
})()`;

// 一个最小的本地 HTTP 代理：收到请求就记下来，并返回一个固定页面
function startFakeProxy() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>p</title>via-proxy');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port })));
}

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

app.commandLine.appendSwitch('no-sandbox');
// 和 main.js 一开头一样：Shared Worker、Service Worker 的 UA 和语言
fingerprint.setupProcess(app);
// 测试中会逐个关闭窗口，不要因此退出
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const fake = await startFakeProxy();
  const results = {};

  for (const [name, region] of [['A', 'SG'], ['B', 'US']]) {
    const fp = fingerprint.generate(region);
    const ses = session.fromPartition(`check-${name}`);
    const r = fingerprint.resolve(fp);
    ses.setUserAgent(r.userAgent, r.acceptLanguage);
    await proxy.apply(ses, `http://127.0.0.1:${fake.port}`);
    const w = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } });
    await fingerprint.attach(w.webContents, fp);
    await w.loadURL(`http://account-${name}.check/`);
    results[name] = await w.webContents.executeJavaScript(PROBE);
    // 自动回收会刷新页面，刷新后伪装必须仍然生效
    await new Promise((resolve) => { w.webContents.once('did-finish-load', resolve); w.webContents.reload(); });
    results[name].afterReload = await w.webContents.executeJavaScript(PROBE);
    // Client Hints 只在安全页面（https 或本地文件）里可读
    await w.loadFile(__filename.replace(/check-isolation\.js$/, 'blank.html'));
    const ch = await w.webContents.executeJavaScript(PROBE);
    results[name].chPlatform = ch.chPlatform;
    results[name].chBrands = ch.chBrands;
    console.log(`账号 ${name}（${region}）：`, JSON.stringify(results[name]));
    w.destroy();
  }

  check(results.A.timezone === 'Asia/Singapore' && results.B.timezone === 'America/New_York', '两个账号的时区各自生效');
  check(['A', 'B'].every((n) => results[n].languages[0] === 'zh-CN'), '两个账号的界面语言都是中文（不跟地区走）');
  check(!/Electron|waswitch/i.test(results.A.ua), 'UA 里没有 Electron 或应用名');
  check(['A', 'B'].every((n) => {
    const a = results[n].afterReload;
    return a.ua === results[n].ua && a.timezone === results[n].timezone && a.languages[0] === results[n].languages[0];
  }), '页面刷新（自动回收）后 UA、时区、语言仍然生效');
  check(results.A.chBrands && results.A.chBrands.includes('Google Chrome'), 'Client Hints 里有 Google Chrome');
  check(results.A.body === 'via-proxy' && fake.hits.length === 4, '设了代理的账号流量走代理');

  // 预设里没有的出口（如加拿大）：直接用测到的时区
  const regions = require('../src/regions');
  check(regions.regionForTimezone('Asia/Tokyo') === 'JP' && regions.regionForTimezone('America/Toronto') === 'tz:America/Toronto', '出口时区有预设用预设，没有就直接存时区');
  check(!regions.regionForTimezone('Not/AZone') && !regions.isValidRegion('tz:Not/AZone') && !regions.isValidRegion('tz:') && !regions.isValidRegion('XX'), '无效的时区和地区被拒绝');
  check(fingerprint.normalize({ region: 'tz:Not/AZone' }).region === 'auto' && fingerprint.normalize({ region: 'tz:Australia/Sydney' }).region === 'tz:Australia/Sydney', '读取账号时无效时区回到“跟随本机”，有效的保留');
  {
    const fp = fingerprint.generate('tz:America/Toronto');
    const tw = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('check-tz'), sandbox: true } });
    await fingerprint.attach(tw.webContents, fp);
    await tw.loadURL('about:blank');
    const got = await tw.webContents.executeJavaScript('Intl.DateTimeFormat().resolvedOptions().timeZone');
    check(got === 'America/Toronto', `自定义出口时区生效（${got}）`);
    tw.destroy();
  }

  // 后台线程：按软件的做法设好一个美国号，在 Worker、Shared Worker、Service Worker 里读 UA、语言、时区。
  // Service Worker 要安全来源，用 localhost
  {
    const READ = '({ ua: navigator.userAgent, lang: navigator.languages[0], tz: Intl.DateTimeFormat().resolvedOptions().timeZone })';
    const wsrv = http.createServer((req, res) => {
      if (req.url === '/w.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(`const read = () => ${READ};
self.onmessage = (e) => (e.source || self).postMessage(read());
self.onconnect = (e) => e.ports[0].postMessage(read());
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>w</title>');
    });
    await new Promise((resolve) => wsrv.listen(0, '127.0.0.1', resolve));
    const fp = fingerprint.generate('US');
    const wses = session.fromPartition('check-workers');
    const r = fingerprint.resolve(fp);
    wses.setUserAgent(r.userAgent, r.acceptLanguage);
    const ww = new BrowserWindow({ show: false, webPreferences: { session: wses, sandbox: true } });
    await fingerprint.attach(ww.webContents, fp);
    await ww.loadURL(`http://localhost:${wsrv.address().port}/`);
    const got = await ww.webContents.executeJavaScript(`(async () => {
      const late = (ms) => new Promise((res) => setTimeout(() => res('超时'), ms));
      const page = ${READ};
      const worker = await new Promise((res) => { const k = new Worker('/w.js'); k.onmessage = (e) => res(e.data); k.postMessage(1); });
      const shared = await Promise.race([late(5000), new Promise((res) => { const k = new SharedWorker('/w.js'); k.port.onmessage = (e) => res(e.data); k.port.start(); })]);
      const service = await Promise.race([late(8000), (async () => {
        const reg = await navigator.serviceWorker.register('/w.js');
        await navigator.serviceWorker.ready;
        return new Promise((res) => { navigator.serviceWorker.onmessage = (e) => res(e.data); (reg.active || reg.waiting || reg.installing).postMessage(1); });
      })()]);
      return { page, worker, shared, service };
    })()`);
    console.log('后台线程：', JSON.stringify(got));
    for (const k of ['worker', 'shared', 'service']) {
      const g = got[k];
      check(g && typeof g === 'object' && g.ua === got.page.ua && !/Electron|waswitch/i.test(g.ua), `${k} 里的 UA 和页面一样，没有 Electron 或软件名`);
      check(g && g.lang === 'zh-CN', `${k} 里的语言是中文（${g && g.lang}）`);
      check(g && g.tz === 'America/New_York', `${k} 里的时区跟账号走（${g && g.tz}）`);
    }
    // main.js 一开头确实这样设了（这个脚本不加载 main.js）
    const mainSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const head = mainSrc.slice(0, mainSrc.indexOf('app.whenReady('));
    check(/^fingerprint\.setupProcess\(app\);/m.test(head), 'main.js 在 app ready 之前调了 fingerprint.setupProcess');
    ww.destroy();
    wsrv.close();
  }

  // 代理连不上：应该失败，而不是直连
  const ses = session.fromPartition('check-dead');
  await proxy.apply(ses, 'socks5://127.0.0.1:1');
  const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  let failCode = 0;
  w.webContents.on('did-fail-load', (_e, code) => { failCode = code; });
  await w.loadURL(`http://127.0.0.1:${fake.port}/direct`).catch(() => {});
  // 本机地址在代理白名单里，换一个外部地址测试
  await w.loadURL('http://example.com/').catch(() => {});
  check(failCode !== 0, `代理连不上时页面加载失败（错误码 ${failCode}），没有改用直连`);

  // 地址写错：应该被拒绝并进入黑洞
  const bad = await proxy.apply(session.fromPartition('check-bad'), 'socks5://user:pw@127.0.0.1:1080');
  check(!!bad.error, `带密码的 socks5 被拒绝：${bad.error}`);

  // 一键清理缓存：缓存变小，但 cookie、localStorage、IndexedDB 都还在（不会退出登录）
  const site = http.createServer((req, res) => {
    if (req.url.startsWith('/big')) {
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'max-age=3600' });
      res.end(`// ${'x'.repeat(200000)}`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'max-age=3600' });
    res.end('<title>c</title><script src="/big.js"></script>');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const cses = session.fromPartition('check-cache');
  const cw = new BrowserWindow({ show: false, webPreferences: { session: cses } });
  await cw.loadURL(`http://127.0.0.1:${site.address().port}/`);
  await cw.webContents.executeJavaScript(`(async () => {
    document.cookie = 'login=yes; max-age=3600';
    localStorage.setItem('login', 'yes');
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('wa', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('s');
      req.onsuccess = () => { const tx = req.result.transaction('s', 'readwrite'); tx.objectStore('s').put('yes', 'login'); tx.oncomplete = resolve; tx.onerror = reject; };
      req.onerror = reject;
    });
    const c = await caches.open('app'); await c.put('/app.js', new Response('x'.repeat(100000)));
  })()`);
  const before = await cses.getCacheSize();
  await clearSessionCache(cses);
  const after = await cses.getCacheSize();
  const kept = await cw.webContents.executeJavaScript(`(async () => ({
    cookie: document.cookie.includes('login=yes'),
    local: localStorage.getItem('login') === 'yes',
    idb: await new Promise((resolve) => { const req = indexedDB.open('wa', 1); req.onsuccess = () => { const g = req.result.transaction('s').objectStore('s').get('login'); g.onsuccess = () => resolve(g.result === 'yes'); g.onerror = () => resolve(false); }; req.onerror = () => resolve(false); }),
    cacheStorage: (await caches.keys()).length,
  }))()`);
  check(before > 0 && after < before, `清理缓存后 HTTP 缓存变小（${before} → ${after} 字节）`);
  check(kept.cacheStorage === 1, '清理缓存后 Cache Storage 保留');
  check(kept.cookie && kept.local && kept.idb, '清理缓存后 cookie、localStorage、IndexedDB 都还在（不会退出登录）');
  site.close();

  fake.server.close();
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  app.exit(failures ? 1 : 0);
});
