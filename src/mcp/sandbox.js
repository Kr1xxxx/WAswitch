// 跑 AI 写的脚本：每次开一个看不见的网页，跑完就关。
//   里面只有 wa.xxx() 和 console.log()：没有 Node、没有文件、没有网络（页面策略不许，会话拦掉请求，代理指向不存在的地址），也碰不到 WhatsApp 的页面。
//   wa.xxx() 由主进程做（server.js 传进来的 call），能做什么由那边决定。
//   脚本写成死循环时只卡住它自己的进程，到时间就结束掉；打印和调用的上限在 script-preload.js 里，消息堆不到主进程来。
const path = require('path');
const { compile } = require('./script');

const PARTITION = 'waswitch-ai-script'; // 只在内存里，不落盘
const PAGE = `data:text/html,${encodeURIComponent("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\"><title>script</title>")}`;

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

// uiDir：script-preload.js 所在的目录。返回 run(source, { call, log, signal, timeoutMs }) -> Promise<值>
function createSandbox({ uiDir }) {
  const live = new Set();

  async function run(source, { call, log, signal, timeoutMs }) {
    const { WebContentsView, session } = require('electron');
    const code = compile(source);
    const ses = await box(session);
    if (signal && signal.aborted) throw new Error('已停止');
    const view = new WebContentsView({
      webPreferences: { session: ses, preload: path.join(uiDir, 'script-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, spellcheck: false },
    });
    const wc = view.webContents;
    live.add(wc);
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    // 只有这个网页自己能调
    wc.ipc.handle('wa:call', async (_e, name, args) => {
      try { return { ok: true, value: await call(String(name), JSON.parse(args)) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    });
    wc.ipc.on('wa:log', (_e, text) => log(String(text)));
    let timer = null;
    let stuck = true;
    try {
      const stop = new Promise((_r, reject) => { signal?.addEventListener('abort', () => reject(new Error('已停止')), { once: true }); });
      const late = new Promise((_r, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`脚本跑了 ${Math.round(timeoutMs / 1000)} 秒还没完，已停下。`), { timeout: true })), timeoutMs); });
      const gone = new Promise((_r, reject) => { wc.once('render-process-gone', () => reject(new Error('脚本的运行环境退出了（可能占用内存太多）。'))); wc.once('destroyed', () => reject(new Error('AI 接口已关闭。'))); });
      const flood = new Promise((_r, reject) => { wc.ipc.once('wa:flood', () => reject(new Error('没等结果的调用堆了太多，已停下。每次 wa.xxx 前面加 await。'))); });
      const work = wc.loadURL(PAGE).then(() => wc.executeJavaScript(code, false));
      const r = await Promise.race([work, late, gone, stop, flood]);
      stuck = false;
      if (!r || !r.ok) throw new Error((r && r.error) || '脚本出错');
      return r.value;
    } finally {
      clearTimeout(timer);
      live.delete(wc);
      if (!wc.isDestroyed()) {
        wc.ipc.removeHandler('wa:call');
        // 没跑完就停的可能是死循环，正常关闭要等它让出来：直接结束它的进程
        if (stuck && wc.getOSProcessId()) wc.forcefullyCrashRenderer();
        wc.close({ waitForBeforeUnload: false });
      }
    }
  }

  return { run, dispose: () => { for (const wc of live) if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false }); } };
}

module.exports = { createSandbox };
