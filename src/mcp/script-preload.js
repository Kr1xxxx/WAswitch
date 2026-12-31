// AI 脚本页面（sandbox.js）的预加载：只给两样东西，其他一概没有。
// 上限在这里数，不在主进程数：脚本不停地打印、不停地调用时，消息堆在主进程里会把整个软件卡死。
const { contextBridge, ipcRenderer } = require('electron');

const MAX_LINES = 2000;
const MAX_CHARS = 80000; // server.js 最后只给 AI 前 40000 字
const MAX_ARGS = 200000;
const MAX_BUSY = 64; // 同时进行的调用，多出来的排队
const MAX_WAITING = 5000; // 排队排到这么多，多半是循环里忘了等结果：让主进程停掉这段脚本，不然它自己的进程会占掉几 GB 内存

// 这一页的编号：网页会接着用，主进程靠它认出上一段脚本剩下的调用（sandbox.js）。脚本看不到
const ID = crypto.getRandomValues(new Uint32Array(4)).join();
window.name = ''; // 重新加载后只有它会留下来
ipcRenderer.send('wa:new', ID);

let lines = 0;
let chars = 0;
function log(text) {
  if (lines > MAX_LINES) return;
  const s = String(text);
  lines += 1;
  if (lines > MAX_LINES || chars + s.length > MAX_CHARS) {
    lines = MAX_LINES + 1;
    ipcRenderer.send('wa:log', ID, `${s.slice(0, Math.max(0, MAX_CHARS - chars))}\n……（打印得太多，后面的没给）`);
    return;
  }
  chars += s.length;
  ipcRenderer.send('wa:log', ID, s);
}

let busy = 0;
let flooded = false;
const waiting = [];
function send({ n, name, args, done }) {
  busy += 1;
  ipcRenderer.invoke('wa:call', ID, n, name, args).then(done, (e) => done({ ok: false, error: String((e && e.message) || e) })).finally(() => { busy -= 1; next(); });
}
function next() { while (busy < MAX_BUSY && waiting.length) send(waiting.shift()); }
// n 是第几次调用；args 是 JSON 文字
function call(n, name, args) {
  if (String(args).length > MAX_ARGS) return Promise.resolve({ ok: false, error: '参数太长。' });
  if (waiting.length >= MAX_WAITING) {
    if (!flooded) ipcRenderer.send('wa:flood', ID);
    flooded = true;
    return new Promise(() => {});
  }
  return new Promise((done) => { waiting.push({ n: Number(n), name: String(name), args: String(args), done }); next(); });
}
// 脚本没写 await 就用第 n 次调用的结果：停在这里等到它（script.js 的 later）。只卡住这个网页自己的进程
function wait(n) {
  const i = waiting.findIndex((x) => x.n === n);
  if (i >= 0) send(...waiting.splice(i, 1)); // 还在排队：先发出去，不然等不到
  return ipcRenderer.sendSync('wa:wait', ID, Number(n));
}

contextBridge.exposeInMainWorld('__wa', { call, wait, log });
