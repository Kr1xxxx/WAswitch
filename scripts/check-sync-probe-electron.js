// 自检：真实 Chromium IndexedDB + WebCrypto 只读探测（隔离世界 ISOLATED_WORLD=1001，Linux xvfb 下运行）
// 覆盖：
// 1. 明文复合主键 12,000+ 条记录极速路径（openKeyCursor + 时间索引 O(1) + 有界抽样，混有 @c.us/@lid/@g.us/@broadcast/@newsletter/chat/ptt/image/ciphertext）；
// 2. extractable:false AES-GCM CryptoKey 合成端到端验证（wawc/keys -> 隔离世界解密 opaque/密文 -> 零留存清零）；
// 3. 全部原因码与零干扰矩阵：no_login / no_db(不建空库) / bad_schema / no_sample / no_key / key_locked / dec_fail / idb_err(并发升级让路) / timeout(零触发 hangGuard)；
// 4. 搭车回传集成验证：listen(0) 假来财服务 + 跨天删当天日志 / 600KB 噪声日志下 POST /api/device/logs 尾部完整带回 [sync-probe]。
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-sync-probe-electron.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-sync-probe-e-'));
app.setPath('userData', path.join(testRoot, 'profile'));

const waPage = require('../src/wa-page');
const logUpload = require('../src/log-upload');
const syncProbeMod = require('../src/sync-probe');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

// 本地极简测试页（同源，挂 DOM 变动/点击/滚动/聚焦计数器，用于验证 0 干扰）
const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Probe Fixture</title></head><body>
<div id="side"><div id="pane-side"><div role="row"><span title="Emma Schneider">Emma Schneider</span></div></div></div>
<script>
window.__events = { clicks: 0, scrolls: 0, focus: 0, mutations: 0 };
document.addEventListener('click', () => { window.__events.clicks += 1; }, true);
document.addEventListener('scroll', () => { window.__events.scrolls += 1; }, true);
window.addEventListener('focus', () => { window.__events.focus += 1; }, true);
new MutationObserver((list) => { window.__events.mutations += list.length; }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
</script></body></html>`;

async function runSingleProbe(wc, accId = 'acc-web-1', extra = {}) {
  const tmpFile = path.join(testRoot, `probe-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const logs = [];
  const rawPayloads = [];
  const origRun = waPage.runIsolated;
  const probe = syncProbeMod.createSyncProbe({
    file: tmpFile,
    now: () => Date.UTC(2026, 11, 16, 12, 0, 0),
    sleep: async () => {},
    uptimeSec: () => 300,
    appVersion: () => '1.0.45',
    isTeamReady: () => true,
    getMember: () => 'alex.mueller@example.de',
    isGlobalBusy: () => false,
    isWindowFocused: () => false,
    isLocked: () => false,
    getPage: () => 'account',
    getSystemIdleTime: () => 120,
    getLastTypedAt: () => 0,
    getWebAccounts: () => [{ id: accId, mode: 'web' }],
    isParked: () => false,
    getLoginState: () => 'logged_in',
    getWebContents: () => wc,
    isAccountBusy: () => false,
    stepTimeoutMs: extra.stepTimeoutMs || 5000,
    runIsolated: async (targetWc, code, opts) => {
      const r = await origRun(targetWc, code, opts);
      rawPayloads.push(r);
      return r;
    },
    log: (line) => logs.push(line),
  });
  await probe.tick();
  return { logs, rawPayloads, file: tmpFile, summaryLines: probe.getSummaryLines() };
}

function parseKv(line) {
  const map = {};
  for (const part of String(line || '').split(' ')) {
    const eq = part.indexOf('=');
    if (eq > 0) map[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return map;
}

const dropAllDbs = `new Promise(async (ok) => {
  const list = await indexedDB.databases();
  for (const d of list) {
    if (!d || !d.name) continue;
    await new Promise((res) => { const r = indexedDB.deleteDatabase(d.name); r.onsuccess = r.onerror = r.onblocked = () => res(); });
  }
  ok(true);
})`;

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let server = null;
  let win = null;
  try {
    // 起本地 HTTP 托管测试页，使页面拥有真实 http://127.0.0.1 origin（支持 IndexedDB + WebCrypto subtle）
    const srvLogs = [];
    server = http.createServer((req, res) => {
      if (req.url === '/fixture') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(pageHtml);
        return;
      }
      if (req.url === '/api/device/logs' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          srvLogs.push({ bytes: Buffer.byteLength(raw), body: JSON.parse(raw) });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end('not_found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    win = new BrowserWindow({ show: true, width: 900, height: 600, webPreferences: { sandbox: true, contextIsolation: true } });
    const wc = win.webContents;
    const page = (code) => wc.executeJavaScript(code);
    await win.loadURL(`${baseUrl}/fixture`);

    // 1. 明文 + 复合主键 12,000+ 条记录极速路径
    await page(dropAllDbs);
    await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
    await page(`new Promise((ok, bad) => {
      const r = indexedDB.open('model-storage', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('chat', { keyPath: 'id' });
        const ms = db.createObjectStore('message', { keyPath: 'id' });
        ms.createIndex('t', 't', { unique: false });
        db.createObjectStore('lid-mapping', { keyPath: 'id' });
      };
      r.onsuccess = () => {
        const db = r.result;
        const tx = db.transaction(['chat', 'message', 'lid-mapping'], 'readwrite');
        const cs = tx.objectStore('chat');
        const ms = tx.objectStore('message');
        // 50 个 1v1 对话 + 10 个群/广播/频道
        for (let i = 0; i < 30; i += 1) cs.put({ id: (491510000000 + i) + '@c.us' });
        for (let i = 0; i < 20; i += 1) cs.put({ id: (271828180000 + i) + '@lid' });
        for (let i = 0; i < 5; i += 1) cs.put({ id: (120363000000000000 + i) + '@g.us' });
        cs.put({ id: 'status@broadcast' });
        cs.put({ id: '99887766@newsletter' });
        // 脏头部时间戳（<2010），必须被时间索引扫描跳过
        ms.put({ id: 'false_491510000001@c.us_DIRTY0', type: 'chat', body: 'Dirty ts', t: 100 });
        // 10,000 条 1v1 复合键消息 + 2,200 条群/广播/频道消息 = 12,201 条
        const baseT = Math.floor(Date.UTC(2023, 7, 14, 8, 0, 0) / 1000);
        for (let i = 0; i < 10000; i += 1) {
          const jid = i % 2 === 0 ? ((491510000000 + (i % 30)) + '@c.us') : ((271828180000 + (i % 20)) + '@lid');
          const id = (i % 2 === 0 ? 'false_' : 'true_') + jid + '_M' + String(i).padStart(6, '0');
          let type = 'chat';
          let body = 'SECRET_PLAINTEXT_BERLIN_' + i;
          if (i % 50 === 0) { type = 'ciphertext'; body = ''; }
          else if (i % 25 === 0) { type = 'ptt'; body = ''; }
          else if (i % 20 === 0) { type = 'image'; body = ''; }
          ms.put({ id, type, body, t: baseT + i * 60 });
        }
        for (let i = 0; i < 2200; i += 1) {
          const jid = i % 3 === 0 ? '120363000000000001@g.us' : (i % 3 === 1 ? 'status@broadcast' : '99887766@newsletter');
          ms.put({ id: 'false_' + jid + '_G' + i, type: 'chat', body: 'Group noise', t: baseT - 86400 * 30 });
        }
        tx.oncomplete = () => { db.close(); ok(true); };
        tx.onerror = () => bad(tx.error);
      };
      r.onerror = () => bad(r.error);
    })`);
    await page('Object.assign(window.__events, { clicks: 0, scrolls: 0, focus: 0, mutations: 0 })');
    const htmlBefore = await page('document.documentElement.outerHTML');
    const res1 = await runSingleProbe(wc);
    const kv1 = parseKv(res1.logs.find((l) => l.startsWith('[sync-probe] ')));
    const ev1 = await page('window.__events');
    const htmlAfter = await page('document.documentElement.outerHTML');
    check(kv1.state === 'ok' && kv1.m1 === 'ok' && kv1.why === 'ok' && kv1.way === 'plain', `12,000+ 明文极速路径 m1=ok way=plain（${JSON.stringify(kv1)}）`);
    check(kv1.chats === '50', `chats 精确过滤群/广播/频道等于 50（实测 ${kv1.chats}）`);
    check(kv1.msgs === '10001', `msgs 精确等于 10001 条一对一消息（实测 ${kv1.msgs}）`);
    check(Number(kv1.e2e) > 0 && kv1.enc === '0', `ciphertext 归入 e2e 且不计入 enc（e2e=${kv1.e2e}, enc=${kv1.enc}）`);
    check(Number(kv1.nonempty) + Number(kv1.empty) === Number(kv1.msgs), `nonempty + empty === msgs（${kv1.nonempty} + ${kv1.empty} = ${kv1.msgs}）`);
    check(kv1.min === '2023-08-14', `时间索引 O(1) 跳过脏头部与群消息，min=2023-08-14（实测 ${kv1.min}）`);
    check(kv1.dbs === 'ms' && kv1.ms_st === 'c,m,l' && kv1.shape === 'str_body' && kv1.keys === 'none', `元数据完整（dbs=${kv1.dbs} ms_st=${kv1.ms_st} shape=${kv1.shape} keys=${kv1.keys}）`);
    check(ev1.clicks === 0 && ev1.scrolls === 0 && ev1.focus === 0 && ev1.mutations === 0 && htmlAfter === htmlBefore, `零页面干扰（${JSON.stringify(ev1)}）`);
    const rawStr1 = JSON.stringify(res1.rawPayloads);
    check(!rawStr1.includes('SECRET_PLAINTEXT_BERLIN') && !rawStr1.includes('491510000000') && !rawStr1.includes('@c.us') && !rawStr1.includes('@lid'), '零主键、零 JID、零明文离开隔离世界');

    // 2. extractable:false AES-GCM CryptoKey 合成端到端验证（含 opaque 整条加密）
    await page(dropAllDbs);
    await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
    await page(`(async () => {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await new Promise((ok, bad) => {
        const r = indexedDB.open('wawc', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('keys', { keyPath: 'id' }); };
        r.onsuccess = () => {
          const tx = r.result.transaction('keys', 'readwrite');
          tx.objectStore('keys').put({ id: 'storage-k1', key });
          tx.oncomplete = () => { r.result.close(); ok(true); };
          tx.onerror = () => bad(tx.error);
        };
        r.onerror = () => bad(r.error);
      });
      const encItems = [];
      for (let i = 0; i < 5; i += 1) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const pt = new TextEncoder().encode(JSON.stringify({ id: 'm' + i, body: 'SECRET_ENCRYPTED_MUNICH_' + i, t: 1710000000 + i }));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt));
        const packed = new Uint8Array(12 + ct.length);
        packed.set(iv, 0);
        packed.set(ct, 12);
        encItems.push({ k: i + 1, packed, iv, ct });
      }
      await new Promise((ok, bad) => {
        const r = indexedDB.open('model-storage', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('message'); r.result.createObjectStore('chat', { keyPath: 'id' }); };
        r.onsuccess = () => {
          const tx = r.result.transaction(['chat', 'message'], 'readwrite');
          tx.objectStore('chat').put({ id: '491519990001@c.us' });
          const ms = tx.objectStore('message');
          ms.put(encItems[0].packed, 'opaque-key-1');
          ms.put({ iv: encItems[1].iv, ciphertext: encItems[1].ct }, 'opaque-key-2');
          tx.oncomplete = () => { r.result.close(); ok(true); };
          tx.onerror = () => bad(tx.error);
        };
        r.onerror = () => bad(r.error);
      });
      return true;
    })()`);
    await page('Object.assign(window.__events, { clicks: 0, scrolls: 0, focus: 0, mutations: 0 })');
    const htmlBefore2 = await page('document.documentElement.outerHTML');
    const res2 = await runSingleProbe(wc);
    const kv2 = parseKv(res2.logs.find((l) => l.startsWith('[sync-probe] ')));
    const ev2 = await page('window.__events');
    check(kv2.m1 === 'ok' && kv2.why === 'ok' && kv2.way === 'ck_nonext' && kv2.keys === 'gcm1', `extractable:false AES-GCM 合成解密通过（${JSON.stringify(kv2)}）`);
    check(kv2.opaque === '2' && kv2.enc === '2' && kv2.shape === 'opaque' && kv2.dbs === 'ms,wc', `opaque 整条加密入样并上报结构（${JSON.stringify(kv2)}）`);
    check(ev2.clicks === 0 && ev2.scrolls === 0 && ev2.focus === 0 && ev2.mutations === 0 && await page('document.documentElement.outerHTML') === htmlBefore2, '加密试解过程零 DOM 干扰');
    const rawStr2 = JSON.stringify(res2.rawPayloads);
    check(!rawStr2.includes('SECRET_ENCRYPTED_MUNICH') && !rawStr2.includes('opaque-key-1') && !rawStr2.includes('491519990001'), '解密样本明文与主键绝不离开隔离世界');

    // 3. 全部原因码矩阵
    // 3a: no_login
    await page(`localStorage.removeItem('last-wid-md'); localStorage.removeItem('last-wid');`);
    const rNoLogin = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rNoLogin.m1 === 'fail' && rNoLogin.why === 'no_login', `no_login 正确识别（${rNoLogin.why}）`);

    // 3b: no_db 且绝不新建 model-storage
    await page(dropAllDbs);
    await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
    const rNoDb = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    const dbNamesAfterNoDb = await page(`indexedDB.databases().then((l) => l.map((d) => d.name))`);
    check(rNoDb.m1 === 'fail' && rNoDb.why === 'no_db' && !dbNamesAfterNoDb.includes('model-storage'), `no_db 且未新建空库（why=${rNoDb.why}, dbs=${dbNamesAfterNoDb}）`);

    // 3c: bad_schema（缺 message 表）
    await page(`new Promise((ok) => { const r = indexedDB.open('model-storage', 1); r.onupgradeneeded = () => { r.result.createObjectStore('chat', { keyPath: 'id' }); }; r.onsuccess = () => { r.result.close(); ok(true); }; })`);
    const rBadSchema = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rBadSchema.m1 === 'fail' && rBadSchema.why === 'bad_schema' && rBadSchema.ms_st === 'c', `bad_schema 缺 message 表（why=${rBadSchema.why}, ms_st=${rBadSchema.ms_st}）`);

    // 3d: no_sample（message 表仅群消息）
    await page(dropAllDbs);
    await page(`new Promise((ok) => {
      const r = indexedDB.open('model-storage', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('message', { keyPath: 'id' }); };
      r.onsuccess = () => {
        const tx = r.result.transaction('message', 'readwrite');
        tx.objectStore('message').put({ id: 'false_120363000000000001@g.us_G1', type: 'chat', body: 'Only group', t: 1710000000 });
        tx.oncomplete = () => { r.result.close(); ok(true); };
      };
    })`);
    const rNoSample = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rNoSample.m1 === 'fail' && rNoSample.why === 'no_sample', `no_sample 无 1v1/opaque 样本（why=${rNoSample.why}）`);

    // 3e: no_key（有密文，无任何密钥库）
    await page(dropAllDbs);
    await page(`new Promise((ok) => {
      const r = indexedDB.open('model-storage', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('message', { keyPath: 'id' }); };
      r.onsuccess = () => {
        const tx = r.result.transaction('message', 'readwrite');
        tx.objectStore('message').put({ id: 'false_491519990001@c.us_E1', type: 'chat', body: new Uint8Array(48), t: 1710000000 });
        tx.oncomplete = () => { r.result.close(); ok(true); };
      };
    })`);
    const rNoKey = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rNoKey.m1 === 'fail' && rNoKey.why === 'no_key' && rNoKey.keys === 'none', `no_key 正确归因（why=${rNoKey.why} keys=${rNoKey.keys}）`);

    // 3f: key_locked（wawc/keys 仅存不可导出且仅 ['encrypt'] 权限 CryptoKey）
    await page(`(async () => {
      const encOnlyKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
      await new Promise((ok) => {
        const r = indexedDB.open('wawc', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('keys', { keyPath: 'id' }); };
        r.onsuccess = () => {
          const tx = r.result.transaction('keys', 'readwrite');
          tx.objectStore('keys').put({ id: 'enc-only', key: encOnlyKey });
          tx.oncomplete = () => { r.result.close(); ok(true); };
        };
      });
    })()`);
    const rKeyLocked = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rKeyLocked.m1 === 'fail' && rKeyLocked.why === 'key_locked' && rKeyLocked.keys === 'other1', `key_locked 正确归因（why=${rKeyLocked.why} keys=${rKeyLocked.keys}）`);

    // 3g: dec_fail（存在 AES-GCM decrypt 密钥但密钥不匹配）
    await page(`(async () => {
      const wrongKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await new Promise((ok) => {
        const r = indexedDB.open('wawc');
        r.onsuccess = () => {
          const tx = r.result.transaction('keys', 'readwrite');
          tx.objectStore('keys').clear();
          tx.objectStore('keys').put({ id: 'wrong-k', key: wrongKey });
          tx.oncomplete = () => { r.result.close(); ok(true); };
        };
      });
    })()`);
    const rDecFail = parseKv((await runSingleProbe(wc)).logs.find((l) => l.startsWith('[sync-probe] ')));
    check(rDecFail.m1 === 'fail' && rDecFail.why === 'dec_fail' && rDecFail.keys === 'gcm1', `dec_fail 正确归因（why=${rDecFail.why} keys=${rDecFail.keys}）`);

    // 3h: idb_err（并发版本升级触发 onversionchange，隔离世界立即 close 让路，不阻塞升级）
    const initScript = require('../src/sync-probe-page').buildProbeScript({ runId: 'verchg-1', action: 'init' });
    const initRes = await waPage.runIsolated(wc, initScript, { timeout: 5000, caller: 'syncProbe', observe: false });
    check(initRes.ok && initRes.value && initRes.value.done === false, 'onversionchange 测试前 init 打开复用连接成功');
    const upgradedOk = await page(`new Promise((ok) => {
      const t = setTimeout(() => ok(false), 3000);
      const r = indexedDB.open('model-storage', 2);
      r.onupgradeneeded = () => {};
      r.onsuccess = () => { clearTimeout(t); r.result.close(); ok(true); };
      r.onerror = () => { clearTimeout(t); ok(false); };
    })`);
    check(upgradedOk === true, '主世界并发升级 model-storage 版本未被探测阻塞');
    const stepAfterUp = await waPage.runIsolated(wc, require('../src/sync-probe-page').buildProbeScript({ runId: 'verchg-1', action: 'step' }), { timeout: 5000, caller: 'syncProbe', observe: false });
    check(stepAfterUp.ok && stepAfterUp.value && stepAfterUp.value.why === 'idb_err', `onversionchange 让路后返回 idb_err（${JSON.stringify(stepAfterUp.value)}）`);

    // 3i: timeout 且零触发 hangGuard (isolatedObserver)
    let observerTimeouts = 0;
    waPage.setIsolatedObserver({ onTimeout: () => { observerTimeouts += 1; }, onSuccess: () => {} });
    const tRes = await waPage.runIsolated(wc, 'new Promise(() => {})', { timeout: 40, caller: 'syncProbe', observe: false });
    waPage.setIsolatedObserver(null);
    check(tRes.ok === false && tRes.timeout === true && observerTimeouts === 0, `observe:false 超时不触发 hangGuard（timeouts=${observerTimeouts}）`);

    // 4. 搭车回传集成验证：跨天无日志 + 600KB 噪声日志均由 POST /api/device/logs 尾部完整带回
    const logDir = path.join(testRoot, 'upload-logs');
    fs.mkdirSync(logDir, { recursive: true });
    const uploader = logUpload.createUploader({
      dir: logDir,
      stateFile: path.join(testRoot, 'log-upload.json'),
      probeFile: res1.file,
      canSend: () => true,
      meta: () => ({ app_version: '1.0.45', platform: process.platform, arch: process.arch, uptime_s: 300, mem_mb: 120 }),
      send: async (body) => {
        const resp = await fetch(`${baseUrl}/api/device/logs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: resp.status, data: await resp.json() };
      },
    });
    // 4a: 跨天（logDir 为空）
    const up1 = await uploader.trigger('requested');
    check(up1 && up1.ok === true && srvLogs.length === 1, '跨天场景 requested 搭车回传成功');
    check(srvLogs[0].bytes <= logUpload.MAX_BODY_BYTES && srvLogs[0].body.text.includes('[sync-probe] ') && srvLogs[0].body.text.includes('[sync-probe-sum] '), '跨天场景请求体尾部完整包含探测摘要');
    // 4b: 600KB 噪声日志
    const todayLog = path.join(logDir, logUpload.logName(Date.now()));
    fs.writeFileSync(todayLog, `${'2026-12-16T12:00:00Z [log] noise +4915112345678 '.padEnd(140, 'x')}\n`.repeat(5000));
    const collectedBig = logUpload.collect({ dir: logDir, now: Date.now(), reason: 'requested', meta: { app_version: '1.0.45' }, probeFile: res1.file });
    const bigBody = logUpload.buildBody('requested', { app_version: '1.0.45', platform: process.platform }, collectedBig);
    check(Buffer.byteLength(JSON.stringify(bigBody)) <= logUpload.MAX_BODY_BYTES && bigBody.text.endsWith(res1.summaryLines.join('\n')) && !bigBody.text.includes('4915112345678'), '600KB 噪声日志下尾部完整带回探测摘要且脱敏');
  } catch (e) {
    failures += 1;
    console.error(`失败：未捕获异常\n  ${e && e.stack ? e.stack : e}`);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    if (server) server.close();
    fs.rmSync(testRoot, { recursive: true, force: true });
    console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
    app.exit(failures ? 1 : 0);
  }
});
