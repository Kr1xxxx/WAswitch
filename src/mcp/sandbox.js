// 跑 AI 写的脚本：在一个看不见的网页里跑，跑完马上重新加载，变量、定时器、没做完的调用都没了，下一段从空白的网页开始。
//   AI 常常几秒一步地连着做：网页留 KEEP_MS 接着用，省掉每一步都开关一个进程（占后台一步处理器用量的四成）。没跑完就停的不留。
//   里面只有 wa.xxx() 和 console.log()：没有 Node、没有文件、没有网络（页面策略不许，会话拦掉请求，代理指向不存在的地址），也碰不到 WhatsApp 的页面。
//   wa.xxx() 由主进程做（server.js 传进来的 call），能做什么由那边决定。
//   脚本写成死循环时只卡住它自己的进程，到时间就结束掉；打印和调用的上限在 script-preload.js 里，消息堆不到主进程来。
const path = require('path');
const { compile } = require('./script');

const PARTITION = 'waswitch-ai-script'; // 只在内存里，不落盘
const PAGE = `data:text/html,${encodeURIComponent("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\"><title>script</title>")}`;

const KEEP_MS = 30000;
const STOPPED = { ok: false, error: '已停止' };
const FRESH_MS = 500; // 重新加载超过这么久：上一段还在里面死循环，结束它的进程

let ready = null;
function box(session) {
  if (ready) return ready;
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: d.url !== PAGE }));
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  // 不经过网页请求的连接（WebRTC）也要走代理，这里给一个连不上的：连 127.0.0.1 也不例外
  ready = ses.setProxy({ proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '<-loopback>' }).then(() => ses, (e) => { ready = null; throw e; });
  return ready;
}

// uiDir：script-preload.js 所在的目录。返回 run(source, { call, log, missed, signal, timeoutMs }) -> Promise<值>
function createSandbox({ uiDir, keepMs = KEEP_MS }) {
  const live = new Set();
  let spare = null; // 跑完留着的那一个，最多一个

  function open(ses) {
    const { WebContentsView } = require('electron');
    const view = new WebContentsView({
      webPreferences: { session: ses, preload: path.join(uiDir, 'script-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, spellcheck: false, backgroundThrottling: false },
    });
    const wc = view.webContents;
    // id：现在这一页的编号，每次加载 script-preload.js 自己取一个，脚本看不到；use：正在跑的那一段。编号对不上的是上一段剩下的，不理
    const b = { view, wc, id: '', use: null, ready: null, timer: null, fail: () => {} };
    const mine = (id) => (b.use && id === b.id ? b.use : null);
    live.add(b);
    wc.once('destroyed', () => { live.delete(b); clearTimeout(b.timer); if (spare === b) spare = null; b.fail('AI 接口已关闭。'); });
    wc.once('render-process-gone', () => { b.fail('脚本的运行环境退出了（可能占用内存太多）。'); if (spare === b) shut(b); });
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-prevent-unload', (e) => e.preventDefault());
    wc.ipc.on('wa:new', (_e, id) => { b.id = String(id); });
    // 只有这个网页自己能调
    const done = async (use, name, args) => { try { return { ok: true, value: await use.call(String(name), JSON.parse(args)) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } };
    wc.ipc.handle('wa:call', (_e, id, n, name, args) => {
      const use = mine(id);
      if (!use) return STOPPED;
      const r = done(use, name, args);
      use.done.set(n, r);
      return r;
    });
    // 没写 await 就用结果的：网页停着等，这一次做完才回话。同一个网页发来的按先后到，wa:call 一定在前
    wc.ipc.on('wa:wait', (e, id, n) => { Promise.resolve(mine(id)?.done.get(n) || STOPPED).then((r) => { if (!wc.isDestroyed()) e.returnValue = r; }); });
    wc.ipc.on('wa:log', (_e, id, text) => mine(id)?.log(String(text)));
    wc.ipc.on('wa:flood', (_e, id) => mine(id)?.flood());
    fresh(b, () => wc.loadURL(PAGE).catch(() => {}));
    return b;
  }
  // 换成一张空白的网页。b.ready 等它好了再跑
  function fresh(b, load) {
    b.ready = new Promise((ok) => { b.wc.once('did-finish-load', ok); });
    b.ready.then(() => { if (!b.wc.isDestroyed()) b.wc.navigationHistory.clear(); });
    load();
  }
  // stuck：没跑完就停的可能是死循环，正常关闭要等它让出来，直接结束它的进程
  function shut(b, stuck = false) {
    if (spare === b) spare = null;
    clearTimeout(b.timer);
    if (b.wc.isDestroyed()) return;
    if (stuck && b.wc.getOSProcessId()) b.wc.forcefullyCrashRenderer();
    b.wc.close({ waitForBeforeUnload: false });
  }
  function keep(b) {
    if (spare || b.wc.isDestroyed() || b.wc.isCrashed()) { shut(b); return; }
    spare = b;
    b.timer = setTimeout(() => shut(b, true), FRESH_MS);
    fresh(b, () => b.wc.reload());
    b.ready.then(() => { if (spare !== b) return; clearTimeout(b.timer); b.timer = setTimeout(() => shut(b), keepMs); b.timer.unref?.(); });
  }

  async function run(source, { call, log, missed, signal, timeoutMs }) {
    const code = compile(source);
    const ses = await box(require('electron').session);
    let b = spare;
    spare = null;
    if (b) {
      clearTimeout(b.timer);
      if (!await Promise.race([b.ready.then(() => true), new Promise((r) => { setTimeout(r, FRESH_MS, false); b.fail = () => r(false); })])) { shut(b, true); b = null; }
    }
    if (signal && signal.aborted) { if (b) keep(b); throw new Error('已停止'); }
    b ||= open(ses);
    const { wc } = b;
    let timer = null;
    let stuck = true;
    try {
      const stop = new Promise((_r, reject) => { signal?.addEventListener('abort', () => reject(new Error('已停止')), { once: true }); });
      const late = new Promise((_r, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`脚本跑了 ${Math.round(timeoutMs / 1000)} 秒还没完，已停下。`), { timeout: true })), timeoutMs); });
      const gone = new Promise((_r, reject) => { b.fail = (why) => reject(new Error(why)); });
      const work = b.ready.then(() => { b.use = { call, log, done: new Map(), flood: () => b.fail('没等结果的调用堆了太多，已停下。每次 wa.xxx 前面加 await。') }; return wc.executeJavaScript(code, false); });
      const r = await Promise.race([work, late, gone, stop]);
      stuck = false;
      if (r && r.missed) missed?.(r.missed);
      if (!r || !r.ok) throw new Error((r && r.error) || '脚本出错');
      return r.value;
    } finally {
      clearTimeout(timer);
      b.use = null;
      b.fail = () => {};
      if (stuck) shut(b, true); else keep(b);
    }
  }

  return { run, dispose: () => { for (const b of [...live]) shut(b); } };
}

module.exports = { createSandbox };
