// 自检：发给来财的请求走的那条路（src/cloud-net）。假会话 + 假时钟，不需要 Electron，不联网。
// - 先跟随系统代理；连不上代理本身（报代理的错，或代理回 407 要密码）时改直连再发一次，之后 10 分钟都直连，过了 10 分钟或网络变了回到跟随系统代理；
// - 连接被断开、超时、取消、域名解析不了：不重发（请求可能已经到了来财），原样报错；
// - mode() 给自动更新用；netChanged() 重新读系统代理、断开两个会话的旧连接，断开没回话也不会卡住。
// 运行：node scripts/check-cloud-net.js
const { createCloudNet, DIRECT_HOLD_MS, SYSTEM_PARTITION, DIRECT_PARTITION } = require('../src/cloud-net');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

function fakeElectron() {
  const made = [];
  const log = []; // [会话名, 地址]
  const plan = { [SYSTEM_PARTITION]: [], [DIRECT_PARTITION]: [] }; // 下几次请求怎么回答：'ok'、一个 Error、或者一个 { status } 回答
  const sessions = {};
  const session = {
    fromPartition(name, opts) {
      made.push([name, opts]);
      if (!sessions[name]) {
        sessions[name] = {
          name, proxy: null, reloads: 0, closes: 0, hangClose: false,
          async setProxy(c) { this.proxy = c.mode; },
          via: 'PROXY 127.0.0.1:7890', // resolveProxy 的回答
          async resolveProxy() { return this.via; },
          async fetch(url, init) {
            log.push([name, url, init]);
            const p = plan[name].length ? plan[name].shift() : 'ok';
            if (p instanceof Error) throw p;
            if (p && typeof p === 'object') return p;
            return { ok: true, status: 200, via: name };
          },
          async forceReloadProxyConfig() { this.reloads += 1; },
          closeAllConnections() { this.closes += 1; return this.hangClose ? new Promise(() => {}) : Promise.resolve(); },
        };
      }
      return sessions[name];
    },
  };
  return { session, sessions, made, log, plan };
}
const err = (code) => new Error(`net::${code}`);

(async () => {
  const clock = { t: 1_000_000 };
  const E = fakeElectron();
  const net = createCloudNet({ session: E.session, now: () => clock.t });
  const URL_SYNC = 'https://laicrm.com/api/device/sync';
  const init = { method: 'POST', body: '{"v":1}', redirect: 'error' };

  // 正常：只走跟随系统代理的会话，一次
  check(net.mode() === 'system', 'mode() 一开始是 system');
  let r = await net.fetch(URL_SYNC, init);
  check(r.via === SYSTEM_PARTITION && E.log.length === 1, `能连上时只发一次，走跟随系统代理的会话（${JSON.stringify(E.log.map((x) => x[0]))}）`);
  check(E.sessions[SYSTEM_PARTITION].proxy === 'system' && E.sessions[DIRECT_PARTITION].proxy === 'direct', '两个会话：一个跟随系统代理，一个直连');
  check(E.made.every(([, o]) => o && o.cache === false) && E.made.every(([n]) => !n.startsWith('persist:')), '两个会话都是内存会话，不碰账号分区');

  // 连不上代理：马上改直连再发一次（同样的地址和内容），之后 10 分钟都直连
  for (const code of ['ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_SOCKS_CONNECTION_FAILED', 'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED', 'ERR_NO_SUPPORTED_PROXIES', 'ERR_PROXY_AUTH_UNSUPPORTED']) {
    await net.netChanged();
    E.log.length = 0;
    E.plan[SYSTEM_PARTITION].push(err(code));
    r = await net.fetch(URL_SYNC, init);
    check(r.via === DIRECT_PARTITION && E.log.length === 2 && E.log[1][1] === URL_SYNC && E.log[1][2] === init && net.mode() === 'direct',
      `${code}：改直连再发一次，同样的请求，mode() 变成 direct（${JSON.stringify(E.log.map((x) => x[0]))}）`);
  }
  E.log.length = 0;
  clock.t += DIRECT_HOLD_MS - 1;
  r = await net.fetch(URL_SYNC, init);
  check(r.via === DIRECT_PARTITION && E.log.length === 1 && net.mode() === 'direct', '10 分钟内：直接走直连，不先试系统代理');
  clock.t += 1;
  E.log.length = 0;
  r = await net.fetch(URL_SYNC, init);
  check(r.via === SYSTEM_PARTITION && E.log.length === 1 && net.mode() === 'system', '满 10 分钟：回到跟随系统代理');

  // 代理要密码（Chromium 不报错，回一个 407）：丢掉这个回答，改直连再发一次，之后 10 分钟都直连
  {
    await net.netChanged();
    E.log.length = 0;
    let cancelled = 0;
    const r407 = { ok: false, status: 407, via: SYSTEM_PARTITION, body: { cancel: async () => { cancelled += 1; throw new Error('net::ERR_TUNNEL_CONNECTION_FAILED'); } } };
    E.plan[SYSTEM_PARTITION].push(r407);
    r = await net.fetch(URL_SYNC, init);
    await new Promise((res) => setImmediate(res));
    check(r.via === DIRECT_PARTITION && E.log.length === 2 && E.log[1][2] === init && net.mode() === 'direct' && cancelled === 1,
      `代理回 407：丢掉那个回答，改直连再发一次，mode() 变成 direct（${JSON.stringify(E.log.map((x) => x[0]))}，丢掉 ${cancelled} 个）`);
    E.log.length = 0;
    r = await net.fetch(URL_SYNC, init);
    check(r.via === DIRECT_PARTITION && E.log.length === 1, '代理回 407 之后 10 分钟内直接走直连');
    // 回 407 时已经取消了：不改直连，不重发，报取消
    await net.netChanged();
    E.log.length = 0;
    const ac = new AbortController();
    E.plan[SYSTEM_PARTITION].push({ ok: false, status: 407, get body() { ac.abort(); return null; } });
    let got = null;
    try { await net.fetch(URL_SYNC, { ...init, signal: ac.signal }); } catch (e) { got = e; }
    check(got && got.name === 'AbortError' && E.log.length === 1 && net.mode() === 'system', `回 407 时已经取消了：报取消，不重发，不改直连（${got && got.name}）`);
    // 这个地址根本不走代理（resolveProxy 回 DIRECT）：407 是对方自己回的，原样交回，不重发，不改直连
    E.log.length = 0;
    E.sessions[SYSTEM_PARTITION].via = 'DIRECT';
    let cancelled2 = 0;
    E.plan[SYSTEM_PARTITION].push({ ok: false, status: 407, via: SYSTEM_PARTITION, body: { cancel: async () => { cancelled2 += 1; } } });
    r = await net.fetch(URL_SYNC, init);
    check(r.status === 407 && r.via === SYSTEM_PARTITION && E.log.length === 1 && net.mode() === 'system' && cancelled2 === 0,
      `没走代理时回 407：原样交回，只发一次，不改直连（${JSON.stringify(E.log.map((x) => x[0]))}）`);
    E.sessions[SYSTEM_PARTITION].via = 'PROXY 127.0.0.1:7890';
    // 别的 4xx、5xx 是来财的回答：原样交回，不重发
    for (const status of [401, 403, 426, 429, 502]) {
      E.log.length = 0;
      E.plan[SYSTEM_PARTITION].push({ ok: false, status, via: SYSTEM_PARTITION });
      r = await net.fetch(URL_SYNC, init);
      check(r.status === status && E.log.length === 1 && net.mode() === 'system', `来财回 ${status}：原样交回，不重发，不改直连`);
    }
  }

  // 直连也连不上：报直连的错，不再试第三次
  E.log.length = 0;
  E.plan[SYSTEM_PARTITION].push(err('ERR_PROXY_CONNECTION_FAILED'));
  E.plan[DIRECT_PARTITION].push(err('ERR_INTERNET_DISCONNECTED'));
  let e1 = null;
  try { await net.fetch(URL_SYNC, init); } catch (e) { e1 = e; }
  check(e1 && /ERR_INTERNET_DISCONNECTED/.test(e1.message) && E.log.length === 2, `直连也失败：报直连的错，只发两次（${e1 && e1.message}）`);

  // 网络变了：回到跟随系统代理，两个会话都重新读系统代理、断开旧连接
  const before = { r: E.sessions[SYSTEM_PARTITION].reloads, c: E.sessions[DIRECT_PARTITION].closes };
  await net.netChanged();
  check(net.mode() === 'system' && E.sessions[SYSTEM_PARTITION].reloads === before.r + 1 && E.sessions[DIRECT_PARTITION].closes === before.c + 1,
    'netChanged()：mode() 回到 system，两个会话重新读系统代理、断开旧连接');
  E.log.length = 0;
  r = await net.fetch(URL_SYNC, init);
  check(r.via === SYSTEM_PARTITION && E.log.length === 1, 'netChanged() 之后先走系统代理');

  // 别的错误不重发：请求可能已经到了来财
  for (const code of ['ERR_CONNECTION_RESET', 'ERR_TIMED_OUT', 'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_CLOSED', 'ERR_CERT_AUTHORITY_INVALID']) {
    E.log.length = 0;
    E.plan[SYSTEM_PARTITION].push(err(code));
    let got = null;
    try { await net.fetch(URL_SYNC, init); } catch (e) { got = e; }
    check(got && got.message === `net::${code}` && E.log.length === 1 && net.mode() === 'system', `${code}：不重发，原样报错，不改直连`);
  }
  // 取消：哪怕报的是代理错误也不重发
  {
    E.log.length = 0;
    const ac = new AbortController();
    ac.abort();
    const abortErr = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    E.plan[SYSTEM_PARTITION].push(abortErr);
    let got = null;
    try { await net.fetch(URL_SYNC, { ...init, signal: ac.signal }); } catch (e) { got = e; }
    check(got === abortErr && E.log.length === 1 && net.mode() === 'system', '取消：不重发，报取消');
    E.log.length = 0;
    const ac2 = new AbortController();
    E.sessions[SYSTEM_PARTITION].fetch = async function f(url, i) { E.log.push([SYSTEM_PARTITION, url, i]); ac2.abort(); throw err('ERR_PROXY_CONNECTION_FAILED'); };
    got = null;
    try { await net.fetch(URL_SYNC, { ...init, signal: ac2.signal }); } catch (e) { got = e; }
    check(got && /ERR_PROXY_CONNECTION_FAILED/.test(got.message) && E.log.length === 1 && net.mode() === 'system', '连不上代理时已经取消了：不改直连，不重发');
  }

  // 换网前发出去的请求，换网后才因为连不上代理失败回来：这次照样改用直连发出去，但不再定 10 分钟直连
  {
    const E2 = fakeElectron();
    const n2 = createCloudNet({ session: E2.session, now: () => clock.t });
    await n2.fetch(URL_SYNC, init); // 先把会话建好
    let release;
    E2.sessions[SYSTEM_PARTITION].fetch = () => new Promise((_res, rej) => { release = () => rej(err('ERR_PROXY_CONNECTION_FAILED')); });
    const p = n2.fetch(URL_SYNC, init);
    await new Promise((res) => setImmediate(res));
    await n2.netChanged();
    release();
    const got = await p;
    check(got.via === DIRECT_PARTITION && n2.mode() === 'system', `换网前发出的请求换网后失败：这一次走直连，mode() 仍是 system（${n2.mode()}）`);
  }

  // 断开旧连接没回话（Chromium 的网络进程刚重开）：netChanged() 等 3 秒就结束，不卡住
  {
    const E3 = fakeElectron();
    const fired = [];
    const timers = { setTimeout: (fn, ms) => { fired.push(ms); setImmediate(fn); return fired.length; }, clearTimeout: () => {} };
    const n3 = createCloudNet({ session: E3.session, now: () => clock.t, timers });
    await n3.fetch(URL_SYNC, init);
    E3.sessions[SYSTEM_PARTITION].hangClose = true;
    await n3.netChanged();
    check(fired.includes(3000), `断开旧连接没回话：最多等 3 秒（${fired.join(',')}）`);
  }

  // 会话设不上代理：这次请求失败，下次重新设
  {
    const E4 = fakeElectron();
    const orig = E4.session.fromPartition.bind(E4.session);
    let failOnce = true;
    E4.session.fromPartition = (name, o) => {
      const s = orig(name, o);
      if (name === SYSTEM_PARTITION && failOnce) { s.setProxy = async () => { failOnce = false; throw new Error('设不了'); }; }
      else if (name === SYSTEM_PARTITION) s.setProxy = async (c) => { s.proxy = c.mode; };
      return s;
    };
    const n4 = createCloudNet({ session: E4.session, now: () => clock.t });
    let got = null;
    try { await n4.fetch(URL_SYNC, init); } catch (e) { got = e; }
    const ok = await n4.fetch(URL_SYNC, init);
    check(got && got.message === '设不了' && ok.via === SYSTEM_PARTITION && E4.sessions[SYSTEM_PARTITION].proxy === 'system', '会话设不上代理：这次失败，下次重新设好再发');
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
