// 自检：PR 2 后台按月完整同步 Electron 真实 Chromium 测试（W4 办法 1 IDB + WebCrypto，W5 办法 2 主世界只读回退，W6 办法 3 真实结构的加密文字）
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-full-sync-electron.js
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-full-sync-e-'));
app.setPath('userData', path.join(testRoot, 'profile'));

const waPage = require('../src/wa-page');
const fullSyncMod = require('../src/full-sync');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Full Sync Fixture</title></head><body>
<div id="side"><div id="pane-side"><div role="row"><span title="Claire Dubois">Claire Dubois</span></div></div></div>
<script>
window.__events = { clicks: 0, scrolls: 0, focus: 0, mutations: 0 };
document.addEventListener('click', () => { window.__events.clicks += 1; }, true);
document.addEventListener('scroll', () => { window.__events.scrolls += 1; }, true);
window.addEventListener('focus', () => { window.__events.focus += 1; }, true);
new MutationObserver((list) => { window.__events.mutations += list.length; }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
</script></body></html>`;

const dropAllDbs = `new Promise(async (ok) => {
  const list = await indexedDB.databases();
  for (const d of list) {
    if (!d || !d.name) continue;
    await new Promise((res) => { const r = indexedDB.deleteDatabase(d.name); r.onsuccess = r.onerror = r.onblocked = () => res(); });
  }
  ok(true);
})`;

function makeSafeStorage() {
  const key = crypto.createHash('sha256').update('electron-fs-test-key').digest();
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (str) => {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(String(str), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]);
    },
    decryptString: (buf) => {
      const b = Buffer.from(buf);
      const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let server = null;
  let win = null;
  try {
    server = http.createServer((req, res) => {
      if (req.url === '/fixture') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(pageHtml);
        return;
      }
      res.writeHead(404);
      res.end('not_found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    win = new BrowserWindow({ show: true, width: 900, height: 600, webPreferences: { sandbox: true, contextIsolation: true } });
    const wc = win.webContents;
    const rawPageExec = wc.executeJavaScript.bind(wc);
    let mainExecCount = 0;
    wc.executeJavaScript = (...args) => {
      mainExecCount += 1;
      return rawPageExec(...args);
    };
    const page = (code) => rawPageExec(code);
    await win.loadURL(`${baseUrl}/fixture`);

    const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
    const recentSec = Math.floor((NOW - 5 * 86400 * 1000) / 1000);
    const oldSec = Math.floor((NOW - 60 * 86400 * 1000) / 1000);

    // =========================================================================
    // W4.1 办法 1：明文 + @lid 冲突标记 __ambiguous__ + @c.us/@lid 归一化 + selfPhone 剔除 + 31d 分级 + 多片游标
    // =========================================================================
    await page(dropAllDbs);
    await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
    await page(`new Promise((ok, bad) => {
      const r = indexedDB.open('model-storage', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('chat', { keyPath: 'id' });
        db.createObjectStore('message', { keyPath: 'id' });
        db.createObjectStore('lid-mapping', { keyPath: 'id' });
        db.createObjectStore('contact', { keyPath: 'id' });
      };
      r.onsuccess = () => {
        const db = r.result;
        const tx = db.transaction(['chat', 'message', 'lid-mapping', 'contact'], 'readwrite');
        const cs = tx.objectStore('chat');
        const ms = tx.objectStore('message');
        const ls = tx.objectStore('lid-mapping');
        const ct = tx.objectStore('contact');

        // 客户 1：唯一 @lid 映射 + @c.us 混合
        cs.put({ id: '491510000001@c.us', name: 'Emma Weber' });
        ls.put({ id: '271828180001@lid', pn: '491510000001@c.us' });
        ct.put({ id: '271828180001@lid', phoneNumber: '491510000001@c.us', pushname: 'Emma Weber' });

        // 客户 2：@lid 跨表冲突（映射到两个不同手机号） -> 必须标 __ambiguous__ 并永久跳过
        ls.put({ id: '271828180002@lid', pn: '491510000002@c.us' });
        ct.put({ id: '271828180002@lid', phoneNumber: '491510000003@c.us' });

        // 自聊（必须剔除）
        ms.put({ id: 'true_4915112345678@c.us_SELF01', type: 'chat', body: 'note to self', t: ${recentSec}, fromMe: true });
        // 群聊 / 广播 / 频道 / 含 author（必须剔除）
        ms.put({ id: 'false_120363000000001@g.us_GRP001', type: 'chat', body: 'group msg', t: ${recentSec}, fromMe: false });
        ms.put({ id: 'false_status@broadcast_BRD001', type: 'chat', body: 'status msg', t: ${recentSec}, fromMe: false });
        ms.put({ id: 'false_99887766@newsletter_NWS001', type: 'chat', body: 'channel msg', t: ${recentSec}, fromMe: false });
        ms.put({ id: 'false_491510000001@c.us_AUTH01', type: 'chat', body: 'has author', t: ${recentSec}, fromMe: false, author: '491510000099@c.us' });
        // 冲突 @lid 消息（必须跳过并计入 skip_lid）
        ms.put({ id: 'false_271828180002@lid_CONF01', type: 'chat', body: 'ambiguous lid msg', t: ${recentSec}, fromMe: false });
        // 近 31 天系统/协议/密文消息（排除）
        for (const st of ['ciphertext', 'protocol', 'e2e_notification', 'gp2', 'revoked']) {
          ms.put({ id: 'false_491510000001@c.us_SYS_' + st, type: st, body: '', t: ${recentSec}, fromMe: false });
        }
        // 近 31 天非文字媒体（应输出 '[非文字消息]'）
        ms.put({ id: 'false_491510000001@c.us_RECENT_IMG', type: 'image', body: '', t: ${recentSec} + 1, fromMe: false });
        ms.put({ id: 'true_271828180001@lid_RECENT_PTT', type: 'ptt', body: '', t: ${recentSec} + 2, fromMe: true });
        // 超过 31 天非文字媒体（必须跳过并计入 skip_media）
        ms.put({ id: 'false_491510000001@c.us_OLD_IMG', type: 'image', body: '', t: ${oldSec}, fromMe: false });
        ms.put({ id: 'false_491510000001@c.us_OLD_VID', type: 'video', body: '', t: ${oldSec} + 1, fromMe: false });
        // 180 条有效文字消息（混排 @c.us 与 @lid，跨近 31 天与超 31 天，测试多批游标无漏无重）
        for (let i = 0; i < 180; i += 1) {
          const jid = i % 2 === 0 ? '491510000001@c.us' : '271828180001@lid';
          const ts = i < 90 ? (${oldSec} + 10 + i) : (${recentSec} + 10 + i);
          const pref = i % 3 === 0 ? 'true_' : 'false_';
          ms.put({ id: pref + jid + '_TXT' + String(i).padStart(4, '0'), type: 'chat', body: 'Hello Europe ' + i, t: ts, fromMe: pref === 'true_' });
        }
        tx.oncomplete = () => { db.close(); ok(true); };
        tx.onerror = () => bad(tx.error);
      };
      r.onerror = () => bad(r.error);
    })`);

    await page('Object.assign(window.__events, { clicks: 0, scrolls: 0, focus: 0, mutations: 0 })');
    const htmlBefore = await page('document.documentElement.outerHTML');
    mainExecCount = 0;

    let clock = NOW;
    const uploadedW4 = [];
    const logsW4 = [];
    const dirW4 = fs.mkdtempSync(path.join(testRoot, 'fs-w4-'));
    const accW4 = { id: 'w4-1', mode: 'web', teamId: '11111111-1111-4111-8111-111111111111', teamCrm: true };
    const engW4 = fullSyncMod.createFullSync({
      dir: dirW4,
      safeStorage: makeSafeStorage(),
      team: {
        enrolled: () => true,
        tokenPlain: () => 'tok-w4',
        handleAuthFailure: () => null,
        post: async (_p, body) => {
          uploadedW4.push(...body.items);
          return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
        },
      },
      now: () => clock,
      sleep: async () => {},
      uptimeSec: () => 300,
      getAccounts: () => [accW4],
      crmOn: () => true,
      isLite: () => false,
      getLoginState: () => 'logged_in',
      getWebContents: () => wc,
      isGlobalBusy: () => false,
      isAccountBusy: () => false,
      isRealtimeBusy: () => false,
      isWindowFocused: () => false,
      isLocked: () => false,
      getPage: () => 'account',
      getSystemIdleTime: () => 120,
      getLastTypedAt: () => 0,
      getMember: () => 'anna.koch@example.de',
      getOwnPhone: () => '+4915112345678',
      log: (l) => logsW4.push(l),
    });
    engW4.setFullSyncDays(30);
    for (let step = 0; step < 5; step += 1) {
      await engW4.tick();
      clock += 15000;
    }

    const evW4 = await page('window.__events');
    const htmlAfter = await page('document.documentElement.outerHTML');
    check(mainExecCount === 0, `W4.1 办法 1 期间主世界 executeJavaScript 调用为 0（实测 ${mainExecCount}）`);
    check(evW4.clicks === 0 && evW4.scrolls === 0 && evW4.focus === 0 && evW4.mutations === 0 && htmlBefore === htmlAfter, 'W4.1 零 DOM 干扰');
    // 期望：180 条文字 + 2 条近 31 天非文字占位 = 182 条，全部归一化到 491510000001
    const uniqKeys = new Set(uploadedW4.map((x) => x.k));
    check(uploadedW4.length === 182 && uniqKeys.size === 182, `W4.1 精准采集 182 条无重无漏（实测 ${uploadedW4.length}, 去重 ${uniqKeys.size}）`);
    check(uploadedW4.every((x) => x.peer === '491510000001'), 'W4.1 @c.us 与 @lid 混排统一归一化到真实 E.164 号码，零自聊/群/冲突号泄露');
    const imgItem = uploadedW4.find((x) => x.k === 'RECENT_IMG');
    const pttItem = uploadedW4.find((x) => x.k === 'RECENT_PTT');
    check(imgItem && imgItem.text === '[非文字消息]' && pttItem && pttItem.text === '[非文字消息]', 'W4.1 近 31 天非文字消息发轻量占位 [非文字消息]');
    check(!uploadedW4.some((x) => x.k === 'OLD_IMG' || x.k === 'OLD_VID'), 'W4.1 超过 31 天非文字媒体彻底跳过');
    check(logsW4.some((l) => l.includes('skip_lid=1')) && logsW4.some((l) => l.includes('skip_media=2')), `W4.1 日志正确统计 skip_lid 与 skip_media（${logsW4.join(' | ')}）`);

    // =========================================================================
    // W4.2 办法 1：AES-GCM 三种密钥（ck_nonext / ck_ext / raw_k）真实 WebCrypto 解密
    // =========================================================================
    for (const keyKind of ['ck_nonext', 'ck_ext', 'raw_k']) {
      await page(dropAllDbs);
      await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
      await page(`(async () => {
        const extractable = ${keyKind !== 'ck_nonext'};
        const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
        const rawBytes = ${keyKind === 'raw_k'} ? new Uint8Array(await crypto.subtle.exportKey('raw', key)) : null;
        await new Promise((ok, bad) => {
          const r = indexedDB.open('wawc', 1);
          r.onupgradeneeded = () => { r.result.createObjectStore('keys', { keyPath: 'id' }); };
          r.onsuccess = () => {
            const tx = r.result.transaction('keys', 'readwrite');
            tx.objectStore('keys').put({ id: 'k1', key: rawBytes || key });
            tx.oncomplete = () => { r.result.close(); ok(true); };
            tx.onerror = () => bad(tx.error);
          };
          r.onerror = () => bad(r.error);
        });
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const payload = JSON.stringify({ id: 'false_491510000088@c.us_ENCMSG01', type: 'chat', body: 'Encrypted hello ' + ${JSON.stringify(keyKind)}, t: ${recentSec}, fromMe: false });
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(payload)));
        const packed = new Uint8Array(12 + ct.length);
        packed.set(iv, 0); packed.set(ct, 12);
        await new Promise((ok, bad) => {
          const r = indexedDB.open('model-storage', 1);
          r.onupgradeneeded = () => { r.result.createObjectStore('message'); r.result.createObjectStore('chat', { keyPath: 'id' }); };
          r.onsuccess = () => {
            const tx = r.result.transaction(['chat', 'message'], 'readwrite');
            tx.objectStore('chat').put({ id: '491510000088@c.us' });
            tx.objectStore('message').put(packed, 'enc-pk-1');
            tx.oncomplete = () => { r.result.close(); ok(true); };
            tx.onerror = () => bad(tx.error);
          };
          r.onerror = () => bad(r.error);
        });
      })()`);

      mainExecCount = 0;
      const gotEnc = [];
      const dirEnc = fs.mkdtempSync(path.join(testRoot, `fs-enc-${keyKind}-`));
      const engEnc = fullSyncMod.createFullSync({
        dir: dirEnc,
        safeStorage: makeSafeStorage(),
        team: {
          enrolled: () => true,
          tokenPlain: () => 'tok-enc',
          handleAuthFailure: () => null,
          post: async (_p, body) => { gotEnc.push(...body.items); return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } }; },
        },
        now: () => NOW,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [{ id: `enc-${keyKind}`, mode: 'web', teamId: '22222222-2222-4222-8222-222222222222', teamCrm: true }],
        crmOn: () => true,
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => wc,
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'anna.koch@example.de',
        getOwnPhone: () => '+4915112345678',
        log: () => {},
      });
      engEnc.setFullSyncDays(30);
      await engEnc.tick();
      check(mainExecCount === 0 && gotEnc.length === 1 && gotEnc[0].text === `Encrypted hello ${keyKind}`, `W4.2 AES-GCM (${keyKind}) 隔离世界解密并提取成功（items=${gotEnc.length}, mainExec=${mainExecCount}）`);
    }

    // =========================================================================
    // W6 真实结构：消息没有 body，文字加密在 msgRowOpaqueData（AES-CBC，密钥由 HKDF 派生，盐只在页面内存里）。
    //    办法 1 解不开 -> 换办法 3，借页面自己的 msgFindBefore 读。页面这边的函数真的去查库、真的解密
    // =========================================================================
    const DAY = 86400 * 1000;
    const nowSec = Math.floor(NOW / 1000);
    const realShape = async () => {
      await page(dropAllDbs);
      await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
      await page(`(async () => {
        const root = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'HKDF', false, ['deriveKey']);
        const serverSalt = crypto.getRandomValues(new Uint8Array(32)); // 服务器登录时给的，不落盘
        const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: serverSalt, info: new TextEncoder().encode('enc-salt') }, root, { name: 'AES-CBC', length: 128 }, false, ['encrypt', 'decrypt']);
        const openDb = (name, up) => new Promise((ok, bad) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => up(r.result); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
        const keyDb = await openDb('wawc_db_enc', (d) => d.createObjectStore('keys', { keyPath: 'id' }));
        await new Promise((ok) => { const tx = keyDb.transaction('keys', 'readwrite'); tx.objectStore('keys').put({ id: 1, key: root }); tx.oncomplete = ok; });
        keyDb.close();

        const rows = [];
        const add = (jid, id, daysAgo, fromMe, type, text) => rows.push({ jid, id, t: ${nowSec} - Math.round(daysAgo * 86400), fromMe, type, text });
        // 客户 1：130 条文字跨 200 天（要翻三页），另有近期和早期的图各一张
        for (let i = 0; i < 130; i += 1) add('491510000001@c.us', 'AA' + String(i).padStart(6, '0'), 200 - i * 1.5, i % 3 === 0, 'chat', 'Bonjour ' + i + ' été €');
        add('491510000001@c.us', 'IMGNEW01', 2, false, 'image', '');
        add('491510000001@c.us', 'IMGOLD01', 90, false, 'image', '');
        // 客户 2：对话编号是 @lid，对照表里有手机号
        for (let i = 0; i < 20; i += 1) add('271828180001@lid', 'BB' + String(i).padStart(6, '0'), 100 - i, false, 'chat', 'Hallo ' + i);
        // 客户 3：对照表里没有，页面自己查得到号码；160 条，一批装不下，要从断点接着读
        for (let i = 0; i < 160; i += 1) add('271828180003@lid', 'CC' + String(i).padStart(6, '0'), 60 - i * 0.1, false, 'chat', 'Hola ' + i);
        // 客户 5：只有一条消息
        add('491510000005@c.us', 'EE000001', 60, false, 'chat', 'Ciao');
        // 一分钟里同一秒发了很多条
        for (let i = 0; i < 70; i += 1) add('491510000004@c.us', 'DD' + String(i).padStart(6, '0'), 40, false, 'chat', 'burst ' + i);
        // 不该传的：两处对不上号的、查不到号的、自己和自己聊、群、系统消息
        add('271828180002@lid', 'XX000001', 3, false, 'chat', 'ambiguous');
        add('271828180009@lid', 'XX000002', 3, false, 'chat', 'unknown lid');
        add('4915112345678@c.us', 'XX000003', 3, true, 'chat', 'note to self');
        add('120363000000001@g.us', 'XX000004', 3, false, 'chat', 'group');
        add('491510000001@c.us', 'XX000005', 1, false, 'e2e_notification', '');

        for (const r of rows) {
          r.iv = crypto.getRandomValues(new Uint8Array(16));
          r.enc = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: r.iv }, aes, new TextEncoder().encode(r.text || ' '));
        }
        const db = await openDb('model-storage', (d) => {
          d.createObjectStore('chat', { keyPath: 'id' });
          d.createObjectStore('message', { keyPath: 'id' });
          d.createObjectStore('contact', { keyPath: 'id' });
        });
        await new Promise((ok, bad) => {
          const tx = db.transaction(['chat', 'message', 'contact'], 'readwrite');
          tx.objectStore('contact').put({ id: '491510000001@c.us', name: 'Claire Dubois' });
          tx.objectStore('contact').put({ id: '271828180001@lid', phoneNumber: '491510000002@c.us', name: 'Jonas Weber' });
          tx.objectStore('contact').put({ id: '271828180002@lid', phoneNumber: '491510000091@c.us' });
          tx.objectStore('contact').put({ id: '4915559990002@c.us', lid: '271828180002@lid' });
          for (const r of rows) tx.objectStore('message').put({ id: (r.fromMe ? 'true_' : 'false_') + r.jid + '_' + r.id, type: r.type, t: r.t, from: r.fromMe ? '4915112345678@c.us' : r.jid, to: r.fromMe ? r.jid : '4915112345678@c.us', msgRowOpaqueData: { _data: r.enc, iv: r.iv, _keyId: 1, _scheme: 1 } });
          tx.oncomplete = ok; tx.onerror = () => bad(tx.error);
        });
        db.close();

        // 新版的消息编号没有 _serialized，只有 toString()
        class MsgKey {
          constructor(s) { if (typeof s !== 'string') throw new Error('bad key'); const m = /^(true|false)_([^_]+)_(.+)$/.exec(s); this.fromMe = m[1] === 'true'; this.remote = { _serialized: m[2] }; this.id = m[3]; this.$1 = s; }
          toString() { return this.$1; }
          static fromString(s) { return new MsgKey(s); }
        }
        window.__calls = { find: 0, maxCount: 0, forbidden: [], lose: false };
        const nope = (n) => () => { window.__calls.forbidden.push(n); throw new Error('forbidden ' + n); };
        const readAll = async () => {
          const d = await openDb('model-storage', () => {});
          const all = await new Promise((ok) => { const r = d.transaction('message').objectStore('message').getAll(); r.onsuccess = () => ok(r.result); });
          d.close();
          return all;
        };
        // 真实的函数按对话里的先后（internalId）排，不按时间；写入的先后就是对话里的先后
        const seq = new Map(rows.map((r, i) => [(r.fromMe ? 'true_' : 'false_') + r.jid + '_' + r.id, i]));
        const order = (a, b) => seq.get(a.id) - seq.get(b.id);
        const msgFindBefore = async ({ anchor, count }) => {
          window.__calls.find += 1;
          window.__calls.maxCount = Math.max(window.__calls.maxCount, count);
          const byKey = anchor instanceof MsgKey; // 不是消息编号、只有 remote：从这个对话最新一条开始
          if (!anchor.remote) return { messages: [], status: 200 };
          if (window.__calls.lose && byKey) { window.__calls.lose = false; return { messages: [], status: 404 }; }
          const all = (await readAll()).filter((r) => r.id.split('_')[1] === anchor.remote._serialized).sort(order);
          const at = byKey ? all.findIndex((r) => r.id === anchor.toString()) : all.length;
          if (at < 0) return { messages: [], status: 404 };
          const messages = [];
          for (const r of all.slice(Math.max(0, at - count), at)) {
            const body = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: r.msgRowOpaqueData.iv }, aes, r.msgRowOpaqueData._data));
            messages.push({ id: new MsgKey(r.id), type: r.type, t: r.t, body: r.type === 'chat' ? body : undefined });
          }
          return { messages, status: 200 };
        };
        // 对话列表里不放消息：补历史不靠页面里已经载入的那几条
        const chats = [...new Set(rows.map((r) => r.jid))].map((jid) => ({ id: { _serialized: jid, toString: () => jid }, msgs: { getModelsArray: nope('chat.msgs') }, loadEarlierMsgs: nope('loadEarlierMsgs') }));
        chats.push({ id: { _serialized: '491510000077@c.us' } }); // 空对话
        const mods = {
          WAWebDBMessageFindLocal: { msgFindBefore },
          WAWebCollections: { default: { Chat: { getModelsArray: () => chats, find: nope('Chat.find') }, Msg: { getMessagesById: nope('getMessagesById') } } },
          WAWebMsgKey: { default: MsgKey },
          WAWebApiContact: { getPhoneNumber: (w) => (w._serialized === '271828180003@lid' ? { _serialized: '491510000003@c.us' } : null) },
        };
        window.__mods = mods;
        window.require = (n) => { if (mods[n]) return mods[n]; throw new Error('no module ' + n); };
      })()`);
    };
    const makeReal = (dir, clockOf, got, lines, extra = {}) => {
      const eng = fullSyncMod.createFullSync({
        dir,
        safeStorage: makeSafeStorage(),
        team: {
          enrolled: () => true,
          tokenPlain: () => 'tok-w6',
          handleAuthFailure: () => null,
          post: async (_p, body) => { got.push(...body.items); return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } }; },
        },
        now: clockOf,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [{ id: 'w6-1', mode: 'web', teamId: '66666666-6666-4666-8666-666666666666', teamCrm: true }],
        crmOn: () => true,
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => wc,
        getSystemIdleTime: () => 120,
        getMember: () => 'anna.koch@example.de',
        getOwnPhone: () => '+4915112345678',
        log: (l) => lines.push(l),
        ...extra,
      });
      eng.setFullSyncDays(30);
      return eng;
    };
    let clock6 = NOW;
    const run6 = async (eng, steps) => { for (let i = 0; i < steps; i += 1) { await eng.tick(); clock6 += 15000; } };
    const WANT = 130 + 20 + 160 + 70 + 1; // 客户 1 到 5 的文字

    await realShape();
    await page('Object.assign(window.__events, { clicks: 0, scrolls: 0, focus: 0, mutations: 0 })');
    const keys6 = await page('Object.keys(window).sort().join()');
    const html6 = await page('document.documentElement.outerHTML');
    const dir6 = fs.mkdtempSync(path.join(testRoot, 'fs-w6-'));
    const got6 = [];
    const log6 = [];
    let eng6 = makeReal(dir6, () => clock6, got6, log6);
    await run6(eng6, 3);
    eng6.stop();
    eng6 = makeReal(dir6, () => clock6, got6, log6); // 读到一半关掉再开，接着读
    await run6(eng6, 12);
    const texts6 = got6.filter((x) => x.text !== '[非文字消息]');
    const by = (peer) => texts6.filter((x) => x.peer === peer);
    check(log6.some((l) => l.includes('why=text_locked')) && log6.some((l) => l.includes('method=m3 state=ok')), `W6 遇到加密的文字换办法 3 并读到头（${log6.join(' | ')}）`);
    check(texts6.length === WANT && new Set(texts6.map((x) => x.k)).size === WANT, `W6 真实结构 ${WANT} 条文字全部传出、无重无漏，中途重启接着读（实测 ${texts6.length}）`);
    check(by('491510000001').every((x) => x.text === `Bonjour ${Number(x.k.slice(2))} été €` && x.name === 'Claire Dubois'), 'W6 文字和名字对得上，每条都是它自己的正文');
    check(by('491510000001').every((x) => x.out === (Number(x.k.slice(2)) % 3 === 0)), 'W6 谁发的没有弄反');
    check(texts6.filter((x) => x.at < NOW - 31 * DAY).length > 150 && texts6.some((x) => x.at < NOW - 190 * DAY), `W6 31 天以前的文字也传了（${texts6.filter((x) => x.at < NOW - 31 * DAY).length} 条）`);
    check(by('491510000002').length === 20 && by('491510000003').length === 160, `W6 @lid 对话换成手机号：对照表里的、页面自己查到的都行，从断点接着读也不丢（实测 ${by('491510000003').length}）`);
    check(by('491510000004').length === 70, `W6 同一秒 70 条跨页不漏（实测 ${by('491510000004').length}）`);
    check(!got6.some((x) => /^XX/.test(x.k)), 'W6 对不上号的、自己和自己聊、群、系统消息都不传');
    check(got6.filter((x) => x.text === '[非文字消息]').map((x) => x.k).join() === 'IMGNEW01', 'W6 图片照旧：近 31 天的发占位，更早的不发');
    const calls6 = await page('window.__calls');
    const ev6 = await page('window.__events');
    check(calls6.forbidden.length === 0 && ev6.clicks + ev6.scrolls + ev6.focus + ev6.mutations === 0 && (await page('document.documentElement.outerHTML')) === html6 && (await page('Object.keys(window).sort().join()')) === keys6, `W6 没点、没滚、没改页面，没用会联网或改页面数据的函数（${calls6.forbidden.join()}）`);

    // 满 30 天收尾一轮，之后再也不跑
    const sent6 = got6.length;
    const find6 = calls6.find;
    clock6 = NOW + 29 * DAY;
    await run6(eng6, 3);
    check((await page('window.__calls.find')) === find6, 'W6 没满 30 天、这一轮也没到期：不重跑');
    clock6 = NOW + 30 * DAY + 60000;
    await run6(eng6, 15);
    const find30 = await page('window.__calls.find');
    check(find30 > find6 && got6.length === sent6, `W6 满 30 天收尾一轮：读了，没有新的就一条不发（${got6.length - sent6}）`);
    for (const d of [61, 200, 400]) { clock6 = NOW + d * DAY; await run6(eng6, 3); }
    eng6.setFullSyncDays(7);
    await run6(eng6, 3);
    eng6.stop();
    eng6 = makeReal(dir6, () => clock6, got6, log6);
    await run6(eng6, 3);
    check((await page('window.__calls.find')) === find30, 'W6 补齐以后不再碰历史：过 400 天、来财改周期、重启软件都不再读');
    eng6.stop();

    // 断点那条消息被删了：这个对话从头再来，不漏
    await realShape();
    clock6 = NOW;
    const gotLost = [];
    const engLost = makeReal(fs.mkdtempSync(path.join(testRoot, 'fs-w6-lost-')), () => clock6, gotLost, []);
    await run6(engLost, 2);
    const beforeLost = gotLost.length;
    await page('window.__calls.lose = true');
    await run6(engLost, 15);
    check(beforeLost > 0 && beforeLost < WANT && (await page('window.__calls.lose')) === false && gotLost.filter((x) => x.text !== '[非文字消息]').length === WANT, `W6 翻到一半断点那条没了，也补得全（实测 ${gotLost.filter((x) => x.text !== '[非文字消息]').length}）`);
    engLost.stop();

    // WhatsApp 改版、函数没了：占位照旧传，不算补齐，隔一天再试；函数回来就补上
    await realShape();
    await page(`window.__saved = window.__mods.WAWebDBMessageFindLocal; delete window.__mods.WAWebDBMessageFindLocal;`);
    clock6 = NOW;
    const gotNo = [];
    const logNo = [];
    const engNo = makeReal(fs.mkdtempSync(path.join(testRoot, 'fs-w6-no-')), () => clock6, gotNo, logNo);
    await run6(engNo, 10);
    check(logNo.some((l) => l.includes('method=m3 state=fail why=page_no_api')) && gotNo.map((x) => x.k).join() === 'IMGNEW01', `W6 页面的函数没了：日志写明，占位照旧传（${logNo.join(' | ')}）`);
    const linesNo = logNo.length;
    await run6(engNo, 5);
    check(logNo.length === linesNo, 'W6 当天不反复试');
    await page(`window.__mods.WAWebDBMessageFindLocal = window.__saved; delete window.__saved;`);
    clock6 = NOW + DAY + 600000;
    await run6(engNo, 15);
    check(gotNo.filter((x) => x.text !== '[非文字消息]').length === WANT, `W6 隔一天再试，函数回来了就把文字补上（实测 ${gotNo.length}）`);
    engNo.stop();

    // 老版本跑完过一轮、只传了占位的号：升级后自动重来，占位不重传
    await realShape();
    clock6 = NOW;
    const dirOld = fs.mkdtempSync(path.join(testRoot, 'fs-w6-old-'));
    const gotOld = [];
    const engOld = makeReal(dirOld, () => clock6, gotOld, [], { runM1Slice: async () => ({ ok: true, done: true, cursor: null, items: [{ mid: 'false_491510000001@c.us_IMGNEW01', peer: '491510000001', out: false, at: NOW - 2 * DAY, text: '[非文字消息]' }] }) });
    await run6(engOld, 1);
    engOld.stop();
    const ss = makeSafeStorage();
    const oldFile = path.join(dirOld, 'full-sync.bin');
    const oldState = JSON.parse(ss.decryptString(fs.readFileSync(oldFile)));
    for (const rec of Object.values(oldState.accounts)) {
      for (const k of ['textVersion', 'since', 'historyDoneAt', 'textRetryAt', 'skipLocked', 'textGaps', 'textSeen', 'textRead']) delete rec[k];
    }
    fs.writeFileSync(oldFile, ss.encryptString(JSON.stringify(oldState)));
    clock6 = NOW + 5 * DAY;
    const engUp = makeReal(dirOld, () => clock6, gotOld, []);
    await run6(engUp, 15);
    check(gotOld.length === 1 + WANT && gotOld.filter((x) => x.k === 'IMGNEW01').length === 1, `W6 老版本只传过占位的号，升级后马上重跑、补上文字，占位不重传（实测 ${gotOld.length}）`);
    engUp.stop();
    await page('delete window.require; delete window.__mods; delete window.__calls;');

    // =========================================================================
    // W5 办法 1 失败 (no_db) -> 自动切换办法 2 主世界只读回退（零网络、零 getter、零 push、零全局残留、keyset 续扫超大对话 + mem_no_store 降级）
    // =========================================================================
    await page(dropAllDbs);
    await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
    await page(`(() => {
      window.__traps = { net: 0, getter: 0, forbidden: 0, push: 0 };
      const origFetch = window.fetch;
      window.fetch = (...a) => { window.__traps.net += 1; return origFetch.apply(window, a); };
      const origXhrOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function(...a) { window.__traps.net += 1; return origXhrOpen.apply(this, a); };
      const OrigWS = window.WebSocket;
      window.WebSocket = function(...a) { window.__traps.net += 1; return new OrigWS(...a); };

      const chunkArr = [];
      Object.defineProperty(chunkArr, 'push', {
        value: function() { window.__traps.push += 1; return 0; },
      });
      Object.defineProperty(window, 'webpackChunkwhatsapp_web_client', { value: chunkArr, configurable: true });

      const mkTrap = () => () => { window.__traps.forbidden += 1; throw new Error('forbidden called'); };
      const proto = {};
      for (const p of ['body', 'type', 't', 'fromMe', 'id', 'msgs', 'contact', 'formattedTitle', 'isGroup', 'author', 'participant']) {
        Object.defineProperty(proto, p, { get() { window.__traps.getter += 1; return 'TRAP'; }, enumerable: true });
      }
      for (const fn of ['loadEarlierMsgs', 'loadEarlier', 'find', 'fetch', 'getMessagesById', 'syncHistory', 'sendSeen', 'markSeen', 'openChat']) {
        proto[fn] = mkTrap();
      }
      const mkModel = (ownProps) => Object.defineProperties(Object.create(proto), Object.getOwnPropertyDescriptors(ownProps));

      const bigMsgs = [];
      for (let i = 0; i < 210; i += 1) {
        bigMsgs.push(mkModel({
          __x_id: { _serialized: 'false_491510000555@c.us_BIG' + String(i).padStart(4, '0'), fromMe: false, remote: '491510000555@c.us', id: 'BIG' + String(i).padStart(4, '0') },
          __x_type: 'chat',
          __x_body: 'Large chat msg ' + i,
          __x_t: ${recentSec} + i,
          __x_fromMe: false,
        }));
      }
      // 自聊消息与近 31 天图片消息
      const selfMsgs = [mkModel({
        __x_id: { _serialized: 'true_4915112345678@c.us_SELF_M2', fromMe: true, remote: '4915112345678@c.us', id: 'SELF_M2' },
        __x_type: 'chat',
        __x_body: 'self chat',
        __x_t: ${recentSec},
        __x_fromMe: true,
      })];
      const lidMsgs = [
        mkModel({
          __x_id: { _serialized: 'false_271828180055@lid_LID_OK_1', fromMe: false, remote: '271828180055@lid', id: 'LID_OK_1' },
          __x_type: 'image',
          __x_body: '',
          __x_t: ${recentSec} + 5,
          __x_fromMe: false,
        }),
        mkModel({
          __x_id: { _serialized: 'false_271828180066@lid_LID_BAD_1', fromMe: false, remote: '271828180066@lid', id: 'LID_BAD_1' },
          __x_type: 'chat',
          __x_body: 'conflict lid',
          __x_t: ${recentSec} + 6,
          __x_fromMe: false,
        }),
      ];

      const chatBig = mkModel({ __x_id: { _serialized: '491510000555@c.us' }, __x_name: 'Marcus Klein', msgs: { _models: bigMsgs } });
      const chatSelf = mkModel({ __x_id: { _serialized: '4915112345678@c.us' }, msgs: { _models: selfMsgs } });
      const chatLidOk = mkModel({ __x_id: { _serialized: '271828180055@lid' }, msgs: { _models: [lidMsgs[0]] } });
      const chatLidBad = mkModel({ __x_id: { _serialized: '271828180066@lid' }, msgs: { _models: [lidMsgs[1]] } });

      const contacts = [
        mkModel({ __x_id: { _serialized: '271828180055@lid' }, __x_phoneNumber: '491510000777@c.us' }),
        mkModel({ __x_id: { _serialized: '271828180066@lid' }, __x_phoneNumber: '491510000881@c.us' }),
        mkModel({ __x_id: { _serialized: '271828180066@lid' }, phoneNumber: '491510000882@c.us' }),
      ];

      window.Store = {
        Chat: { _models: [chatBig, chatSelf, chatLidOk, chatLidBad], find: mkTrap(), loadEarlierMsgs: mkTrap() },
        Msg: { _models: [...bigMsgs, ...selfMsgs, ...lidMsgs], getMessagesById: mkTrap() },
        Contact: { _models: contacts },
      };
      window.requireLazy = mkTrap();
    })()`);
    const keysBefore = await page('Object.keys(window).sort()');

    let clock5 = NOW;
    const uploadedW5 = [];
    const logsW5 = [];
    const dirW5 = fs.mkdtempSync(path.join(testRoot, 'fs-w5-'));
    const engW5 = fullSyncMod.createFullSync({
      dir: dirW5,
      safeStorage: makeSafeStorage(),
      team: {
        enrolled: () => true,
        tokenPlain: () => 'tok-w5',
        handleAuthFailure: () => null,
        post: async (_p, body) => { uploadedW5.push(...body.items); return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } }; },
      },
      now: () => clock5,
      sleep: async () => {},
      uptimeSec: () => 300,
      getAccounts: () => [{ id: 'w5-1', mode: 'web', teamId: '33333333-3333-4333-8333-333333333333', teamCrm: true }],
      crmOn: () => true,
      isLite: () => false,
      getLoginState: () => 'logged_in',
      getWebContents: () => wc,
      isGlobalBusy: () => false,
      isAccountBusy: () => false,
      isRealtimeBusy: () => false,
      isWindowFocused: () => false,
      isLocked: () => false,
      getPage: () => 'account',
      getSystemIdleTime: () => 120,
      getLastTypedAt: () => 0,
      getMember: () => 'anna.koch@example.de',
      getOwnPhone: () => '+4915112345678',
      log: (l) => logsW5.push(l),
    });
    engW5.setFullSyncDays(30);

    // Step 1: 办法 1 遇 no_db -> 切 m2；Step 2 & 3: 办法 2 keyset 续扫 210+1=211 条
    for (let s = 0; s < 5; s += 1) {
      await engW5.tick();
      clock5 += 15000;
    }

    const traps = await page('window.__traps');
    const keysAfter = await page('Object.keys(window).sort()');
    const dbAfterNoDb = await page('indexedDB.databases().then((l) => l.map((d) => d.name))');

    check(!dbAfterNoDb.includes('model-storage'), 'W5 办法 1 遇 no_db 绝不新建空 model-storage');
    check(traps.net === 0, `W5 办法 2 零网络请求（实测 ${traps.net}）`);
    check(traps.getter === 0, `W5 办法 2 零 Backbone getter 触发（实测 ${traps.getter}）`);
    check(traps.forbidden === 0, `W5 办法 2 零禁用函数调用（实测 ${traps.forbidden}）`);
    check(traps.push === 0, `W5 办法 2 零 webpackChunk.push 篡改（实测 ${traps.push}）`);
    check(JSON.stringify(keysAfter) === JSON.stringify(keysBefore), 'W5 办法 2 零全局键残留');

    const w5Uniq = new Set(uploadedW5.map((x) => x.k));
    check(uploadedW5.length === 211 && w5Uniq.size === 211, `W5 办法 2 keyset 续扫超大对话共 211 条无重无漏（实测 ${uploadedW5.length}）`);
    check(uploadedW5.some((x) => x.k === 'LID_OK_1' && x.peer === '491510000777' && x.text === '[非文字消息]'), 'W5 办法 2 正确归一化唯一 @lid 并产出近 31 天占位');
    check(!uploadedW5.some((x) => x.k === 'SELF_M2' || x.k === 'LID_BAD_1'), 'W5 办法 2 剔除自聊与冲突 @lid');

    // W5.2 同步 window.require 路径（无 window.Store）
    await page(`(() => {
      const s = window.Store;
      delete window.Store;
      window.require = (name) => {
        if (name === 'WAWebChatCollection') return { ChatCollection: s.Chat };
        if (name === 'WAWebMsgCollection') return { MsgCollection: s.Msg };
        if (name === 'WAWebContactCollection') return { ContactCollection: s.Contact };
        if (name === 'WAWebLidPnCache') return { lidPnCache: { _lidToPn: new Map([['271828180055@lid', '491510000777@c.us']]) } };
        throw new Error('unknown');
      };
      Object.assign(window.__traps, { net: 0, getter: 0, forbidden: 0, push: 0 });
    })()`);
    const keysReqBefore = await page('Object.keys(window).sort()');
    const uploadedReq = [];
    const dirReq = fs.mkdtempSync(path.join(testRoot, 'fs-w5-req-'));
    const engReq = fullSyncMod.createFullSync({
      dir: dirReq,
      safeStorage: makeSafeStorage(),
      team: {
        enrolled: () => true,
        tokenPlain: () => 'tok-req',
        handleAuthFailure: () => null,
        post: async (_p, body) => { uploadedReq.push(...body.items); return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } }; },
      },
      now: () => clock5,
      sleep: async () => {},
      uptimeSec: () => 300,
      getAccounts: () => [{ id: 'w5-req', mode: 'web', teamId: '55555555-5555-4555-8555-555555555555', teamCrm: true }],
      crmOn: () => true,
      isLite: () => false,
      getLoginState: () => 'logged_in',
      getWebContents: () => wc,
      isGlobalBusy: () => false,
      isAccountBusy: () => false,
      isRealtimeBusy: () => false,
      isWindowFocused: () => false,
      isLocked: () => false,
      getPage: () => 'account',
      getSystemIdleTime: () => 120,
      getLastTypedAt: () => 0,
      getMember: () => 'anna.koch@example.de',
      getOwnPhone: () => '+4915112345678',
      log: () => {},
    });
    engReq.setFullSyncDays(30);
    for (let s = 0; s < 5; s += 1) {
      await engReq.tick();
      clock5 += 15000;
    }
    const trapsReq = await page('window.__traps');
    const keysReqAfter = await page('Object.keys(window).sort()');
    check(uploadedReq.length === 211 && trapsReq.net === 0 && trapsReq.getter === 0 && trapsReq.forbidden === 0 && trapsReq.push === 0 && JSON.stringify(keysReqAfter) === JSON.stringify(keysReqBefore), `W5.2 window.require 同步模块路径只读快照 211 条且零副作用（items=${uploadedReq.length}, traps=${JSON.stringify(trapsReq)}）`);

    // W5.3 改版 mem_no_store 优雅降级
    await page('delete window.Store; delete window.require;');
    const logsNoStore = [];
    const dirNS = fs.mkdtempSync(path.join(testRoot, 'fs-w5-ns-'));
    const engNS = fullSyncMod.createFullSync({
      dir: dirNS,
      safeStorage: makeSafeStorage(),
      team: { enrolled: () => true, tokenPlain: () => 'tok-ns', handleAuthFailure: () => null, post: async () => ({ status: 200, data: { ok: true, results: [] } }) },
      now: () => clock5,
      sleep: async () => {},
      uptimeSec: () => 300,
      getAccounts: () => [{ id: 'w5-ns', mode: 'web', teamId: '44444444-4444-4444-8444-444444444444', teamCrm: true }],
      crmOn: () => true,
      isLite: () => false,
      getLoginState: () => 'logged_in',
      getWebContents: () => wc,
      isGlobalBusy: () => false,
      isAccountBusy: () => false,
      isRealtimeBusy: () => false,
      isWindowFocused: () => false,
      isLocked: () => false,
      getPage: () => 'account',
      getSystemIdleTime: () => 120,
      getLastTypedAt: () => 0,
      getMember: () => 'anna.koch@example.de',
      log: (l) => logsNoStore.push(l),
    });
    engNS.setFullSyncDays(30);
    await engNS.tick(); // m1 no_db -> switch m2
    clock5 += 15000;
    await engNS.tick(); // m2 -> mem_no_store + 24h backoff
    check(logsNoStore.some((l) => l.includes('method=m2') && l.includes('why=mem_no_store')), `W5.2 改版 mem_no_store 优雅降级记脱敏码（${logsNoStore.join(' | ')}）`);

    // =========================================================================
    // R1-B2 Electron 实测：非 JSON 安全 IDB 主键（Uint8Array / Date / [chatJid, Date]）与畸形 CFG.cursor -> idb_err & 3连错 24h 熔断
    // =========================================================================
    const fullSyncPageMod = require('../src/full-sync-page');
    for (const badKind of ['uint8', 'date', 'comp_date']) {
      await page(dropAllDbs);
      await page(`localStorage.setItem('last-wid-md', '"4915112345678:1@c.us"')`);
      await page(`new Promise((ok, bad) => {
        const r = indexedDB.open('model-storage', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('message'); };
        r.onsuccess = () => {
          const db = r.result;
          const tx = db.transaction('message', 'readwrite');
          const ms = tx.objectStore('message');
          for (let i = 0; i < 160; i += 1) {
            let pk;
            if (${JSON.stringify(badKind)} === 'uint8') pk = new Uint8Array([1, 2, (i >> 8) & 255, i & 255]);
            else if (${JSON.stringify(badKind)} === 'date') pk = new Date(1700000000000 + i * 1000);
            else pk = ['491510000001@c.us', new Date(1700000000000 + i * 1000)];
            ms.put({ id: 'false_491510000001@c.us_BK_' + i, type: 'chat', body: 'hi ' + i, t: ${recentSec} + i, fromMe: false }, pk);
          }
          tx.oncomplete = () => { db.close(); ok(true); };
          tx.onerror = () => bad(tx.error);
        };
        r.onerror = () => bad(r.error);
      })`);
      const resBad = await waPage.runIsolated(wc, fullSyncPageMod.buildFullSyncPageScript({ cursor: null, pageEpoch: 77, nowMs: NOW, ownPhone: '+4915112345678', resetCache: true }), { timeout: 5000, observe: false });
      check(resBad.ok && resBad.value && resBad.value.ok === false && resBad.value.why === 'idb_err', `R1-B2 (${badKind}) 非 JSON 安全主键必须返回 idb_err（实测 ${JSON.stringify(resBad.value && resBad.value.why)}）`);
    }

    // 畸形 CFG.cursor 绝不退化为 range=null，直接返回 idb_err
    for (const badCur of [{ afterKey: 'abc' }, { afterKey: 123, keyType: 'string' }, { afterKey: ['x', null], keyType: 'array' }]) {
      const resCur = await waPage.runIsolated(wc, fullSyncPageMod.buildFullSyncPageScript({ cursor: badCur, pageEpoch: 78, nowMs: NOW, ownPhone: '+4915112345678' }), { timeout: 5000, observe: false });
      check(resCur.ok && resCur.value && resCur.value.ok === false && resCur.value.why === 'idb_err', `R1-B2 畸形 cursor (${JSON.stringify(badCur)}) 必须返回 idb_err（实测 ${JSON.stringify(resCur.value && resCur.value.why)}）`);
    }

    // 连续 3 次非安全主键 idb_err -> 触发 24h idb_err_cap 熔断且绝不切 m2
    let clockB2 = NOW;
    const logsB2 = [];
    const dirB2 = fs.mkdtempSync(path.join(testRoot, 'fs-r1b2-'));
    const engB2 = fullSyncMod.createFullSync({
      dir: dirB2,
      safeStorage: makeSafeStorage(),
      team: { enrolled: () => true, tokenPlain: () => 'tok-b2', handleAuthFailure: () => null, post: async () => ({ status: 200, data: { ok: true, results: [] } }) },
      now: () => clockB2,
      sleep: async () => {},
      uptimeSec: () => 300,
      getAccounts: () => [{ id: 'b2-1', mode: 'web', teamId: '66666666-6666-4666-8666-666666666666', teamCrm: true }],
      crmOn: () => true,
      isLite: () => false,
      getLoginState: () => 'logged_in',
      getWebContents: () => wc,
      isGlobalBusy: () => false,
      isAccountBusy: () => false,
      isRealtimeBusy: () => false,
      isWindowFocused: () => false,
      isLocked: () => false,
      getPage: () => 'account',
      getSystemIdleTime: () => 120,
      getLastTypedAt: () => 0,
      getMember: () => 'anna.koch@example.de',
      getOwnPhone: () => '+4915112345678',
      log: (l) => logsB2.push(l),
    });
    engB2.setFullSyncDays(30);
    for (let k = 0; k < 3; k += 1) {
      await engB2.tick();
      clockB2 += 70 * 1000;
    }
    check(logsB2.some((l) => l.includes('method=m1') && l.includes('why=idb_err_cap')) && !logsB2.some((l) => l.includes('method=m2')), `R1-B2 连续 3 次 idb_err 精确触发 24h idb_err_cap 熔断且不切 m2（${logsB2.join(' | ')}）`);

    // =========================================================================
    // R1-I1 Electron 实测：办法 1 & 办法 2 在 selfPhones.size === 0 时 Fail-Closed 返回 no_login
    // =========================================================================
    await page(`localStorage.setItem('last-wid-md', '"271828180001@lid"'); localStorage.removeItem('last-wid');`);
    const resM1Fc = await waPage.runIsolated(wc, fullSyncPageMod.buildFullSyncPageScript({ cursor: null, pageEpoch: 79, nowMs: NOW, ownPhone: '' }), { timeout: 5000, observe: false });
    check(resM1Fc.ok && resM1Fc.value && resM1Fc.value.ok === false && resM1Fc.value.why === 'no_login', `R1-I1 办法 1 selfPhones 为空 Fail-Closed 返回 no_login（实测 ${JSON.stringify(resM1Fc.value && resM1Fc.value.why)}）`);

    const fullSyncMemMod = require('../src/full-sync-mem');
    const resM2FcRaw = await waPage.runMainReadonly(wc, fullSyncMemMod.buildFullSyncMemScript({ cursor: null, nowMs: NOW, ownPhone: '' }), { timeout: 5000 });
    const resM2Fc = resM2FcRaw.ok ? JSON.parse(resM2FcRaw.value) : null;
    check(resM2Fc && resM2Fc.ok === false && resM2Fc.why === 'no_login', `R1-I1 办法 2 selfPhones 为空 Fail-Closed 返回 no_login（实测 ${JSON.stringify(resM2Fc && resM2Fc.why)}）`);
  } catch (e) {
    failures += 1;
    console.error('异常：', e && e.stack ? e.stack : e);
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
    try { if (server) server.close(); } catch {}
    try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch {}
    if (failures) {
      console.error(`check-full-sync-electron: ${failures} 项失败`);
      app.exit(1);
    } else {
      console.log('check-full-sync-electron: ok');
      app.exit(0);
    }
  }
});
