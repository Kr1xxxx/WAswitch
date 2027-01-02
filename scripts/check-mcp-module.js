// MCP 单独下载模块自检：不需要 Electron、不联网。
// 检查：打包出的单文件能当 MCP 服务和 stdio 桥接用；下载、校验、加载、取消、坏文件、软件更新后补下、卸载。
// 运行：node scripts/check-mcp-module.js（npm run check:mcp 会一起跑）
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { McpModule, loadExpected, BRIDGE_ARG } = require('../src/mcp-module');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
// 端口让系统挑：自己随机挑会撞上前面几项自检刚断开的本机连接（还在 TIME_WAIT 的端口监听不了，EADDRINUSE）
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// 在 Electron 里 'electron' 是内置模块；这里用普通 Node 跑，下载到临时目录的文件要能找到仓库里的 electron 包
process.env.NODE_PATH = path.join(__dirname, '..', 'node_modules');
require('module').Module._initPaths();

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

const root = path.join(__dirname, '..');
const hooks = {
  listAccounts: () => [{ id: 'a1', name: '工作号', active: true, unread: 0, muted: false, status: 'ready', login: 'logged_in', problem: '' }],
  activate: () => 'done',
  openAddAccount: () => 'done',
  renameAccount: () => true,
  removeAccount: async () => 'cancelled',
  checkLogin: async () => 'logged_in',
  readChats: async () => ({ ok: false, reason: 'empty' }),
  confirmClient: async () => 'deny',
};

async function checkBundle(bundle, tmp) {
  // 主进程那样 require：导出 setupMcp
  const mod = require(bundle);
  check(typeof mod.setupMcp === 'function' && mod.BRIDGE_ARG === BRIDGE_ARG, '打包文件导出 setupMcp');
  // 用打包文件里的服务端跑一遍：工具列表、调用
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ enabled: true, port: await freePort() }));
  const ctl = new mod.McpController({ dataDir, version: 'test', hooks });
  await ctl.init();
  const st = ctl.status();
  check(st.running, `打包文件里的 MCP 服务能启动（${st.error || st.url}）`);
  const client = new Client({ name: 'check-module', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(st.url), { requestInit: { headers: { Authorization: `Bearer ${st.token}` } } }));
  const tools = await client.listTools();
  check(tools.tools.map((t) => t.name).join() === 'look,act,operate,send,guide', `打包文件的工具列表（${tools.tools.length} 个）`);
  await client.close();
  // 像 Claude Desktop 那样用打包文件 + 桥接参数启动
  const bridge = new Client({ name: 'check-bridge', version: '1.0.0' });
  await bridge.connect(new StdioClientTransport({
    command: process.execPath,
    args: [bundle, BRIDGE_ARG],
    env: { ...process.env, WASWITCH_TOKEN_FILE: st.tokenFile },
  }));
  const bt = await bridge.listTools();
  check(bt.tools.map((t) => t.name).join() === 'look,act,operate,send,guide', `打包文件当 stdio 桥接用（${bt.tools.length} 个工具）`);
  await bridge.close();
  await ctl.close();
}

// 假的下载：按块把 bytes 交给 onData；hold 为 true 时停在半路等取消
function fakeFetch(state) {
  return async (url, { onData, signal, headers }) => {
    state.urls.push(url);
    state.headers.push(headers || {});
    if (state.status) throw Object.assign(new Error(`来财返回 ${state.status}`), { statusCode: state.status });
    const bytes = state.bytes;
    const step = Math.ceil(bytes.length / 4);
    for (let i = 0; i < bytes.length; i += step) {
      if (signal.aborted) throw Object.assign(new Error('已取消'), { cancelled: true });
      onData(bytes.subarray(i, i + step), Math.min(bytes.length, i + step), bytes.length);
      if (state.hold) {
        await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
        throw Object.assign(new Error('已取消'), { cancelled: true });
      }
    }
    if (state.fail) throw new Error(state.fail);
    return bytes.length;
  };
}

function makeModule(dataDir, expected, state) {
  const calls = { start: [], dispose: 0, disconnect: 0, changes: 0 };
  const m = new McpModule({
    dir: path.join(dataDir, 'modules', 'mcp'),
    dataDir,
    appDir: root,
    uiDir: path.join(root, 'src', 'mcp'),
    expected,
    dev: false,
    feed: 'https://laicrm.com/api/device/update/',
    deviceToken: () => state.token,
    fetch: fakeFetch(state),
    loadDev: () => { throw new Error('不该用开发版'); },
    start: async (setupMcp, extra) => {
      calls.start.push({ ok: typeof setupMcp === 'function', ...extra });
      let enabled = false;
      return {
        controller: { status: () => ({ enabled, running: enabled, url: 'http://127.0.0.1:1/mcp', error: '' }), setEnabled: async (on) => { enabled = on; } },
        disconnectAll: () => { calls.disconnect += 1; if (state.badConfig) throw new Error('写不了'); },
        dispose: async () => { calls.dispose += 1; },
        close: async () => {},
        openSettings: () => {},
      };
    },
    stopped: () => {},
    onChange: () => { calls.changes += 1; },
  });
  return { m, calls };
}

async function checkLoader(bundleFile, expected, tmp) {
  const bytes = fs.readFileSync(bundleFile);
  const dataDir = fs.mkdtempSync(path.join(tmp, 'user-'));
  const dir = path.join(dataDir, 'modules', 'mcp');
  // 旧版本开着 MCP
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ enabled: true, port: 39393, layer2: true, layer2Acknowledged: true }));
  fs.writeFileSync(path.join(dataDir, 'mcp-token.json'), JSON.stringify({ token: 'x'.repeat(40), url: 'u' }));

  const state = { bytes, urls: [], headers: [], token: 'tok-1' };
  let { m, calls } = makeModule(dataDir, expected, state);
  await m.init();
  check(m.status === 'none' && !state.urls.length && !calls.start.length, '没下载过：启动时不下载、不加载');
  check(m.view().legacy === true, '旧版本开着 MCP 的人看到“现在要单独下载”的提示');
  check(m.view().sizeMB > 0, `显示大小（约 ${m.view().sizeMB} MB）`);

  // 没登录团队：不下载，提示先登录
  state.token = '';
  await m.download();
  check(m.status === 'error' && m.error === '登录团队后才能下载' && !state.urls.length, `没登录团队：不下载，提示先登录（${m.error}）`);
  state.token = 'tok-1';
  // 来财说登录过期、电脑被停用
  state.status = 401;
  await m.download();
  check(m.status === 'error' && /登录已过期/.test(m.error), `401：提示重新登录（${m.error}）`);
  state.status = 403;
  await m.download();
  check(m.status === 'error' && /已被停用/.test(m.error) && !/GitHub/.test(m.error), `403：提示这台电脑已被停用（${m.error}）`);
  state.status = 0;
  state.urls.length = 0;

  // 校验不通过
  state.bytes = Buffer.concat([bytes, Buffer.from('\n// 被改过')]);
  await m.download();
  check(m.status === 'error' && /校验/.test(m.error), `下载的文件被改过：报错（${m.error}）`);
  check(!fs.existsSync(path.join(dir, 'waswitch-mcp.js')) && !fs.existsSync(path.join(dir, 'waswitch-mcp.js.part')) && !calls.start.length, '被改过的文件删掉、不加载');

  // 下载中取消
  state.bytes = bytes;
  state.hold = true;
  const p = m.download();
  await wait(20);
  check(m.status === 'downloading' && m.view().percent > 0, `下载中显示进度（${m.view().percent}%）`);
  m.cancel();
  await p;
  check(m.status === 'none' && !m.error && !fs.existsSync(path.join(dir, 'waswitch-mcp.js.part')), '取消下载：回到未下载，不留半截文件');
  state.hold = false;

  // 正常下载
  await m.download();
  if (m.status !== 'ready') console.log(`  （状态 ${m.status}：${m.error}）`);
  const url = state.urls[state.urls.length - 1];
  check(url === `https://laicrm.com/api/device/update/${expected.file}`, `下载地址是来财上同版本的文件（${url}）`);
  check(state.headers.length && state.headers.every((h) => h.authorization === 'Bearer tok-1'), '下载带设备令牌');
  const conf = JSON.parse(fs.readFileSync(path.join(dataDir, 'mcp.json'), 'utf8'));
  check(m.status === 'ready' && conf.enabled === false && conf.layer2 === true, '第一次下载后开关是关的（其他设置保留）');
  check(calls.start.length === 0, '开关关着时不加载 MCP 代码（不占内存）');
  check(m.view().legacy === false && m.view().enabled === false && m.available(), '下载后提示消失，开关显示关，托盘里有 MCP 设置');
  await m.setEnabled(true);
  check(calls.start.length === 1 && calls.start[0].ok && m.view().enabled === true, '打开开关时校验并加载');
  check(calls.start[0].bridgeArgs[0] === path.join(root, 'src', 'mcp-module.js') && calls.start[0].bridgeArgs[1] === BRIDGE_ARG && calls.start[0].bridgeArgs[2] === path.join(dir, 'waswitch-mcp.js'), '桥接经只读校验入口启动固定文件名，升级后 Claude Desktop 配置不用改');
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: true }));

  // 重启：开关开着，直接加载，不再下载
  const n = state.urls.length;
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  check(m.status === 'ready' && state.urls.length === n && calls.start.length === 1, '重启后校验本地文件直接加载，不重新下载');

  // 重启：开关关着，不加载；点「连接 AI 软件」时才加载
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: false }));
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  check(m.status === 'ready' && calls.start.length === 0, '重启后开关关着：不加载');
  await m.openSettings();
  check(calls.start.length === 1, '打开「连接 AI 软件」时才加载');

  // 开关关着时本地文件被改：打开开关时发现，不加载，报错可重试
  fs.appendFileSync(path.join(dir, 'waswitch-mcp.js'), '\n// 坏了');
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  await m.setEnabled(true);
  check(m.status === 'error' && calls.start.length === 0 && /校验/.test(m.error) && m.view().installed, `本地文件被改过：打开时不加载，报错（${m.error}）`);
  await m.download();
  check(m.status === 'ready' && state.urls.length === n + 1, '点“重试”重新下载');
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: true }));

  // 开关开着时本地文件被改：启动时不加载坏文件，自动重新下载
  fs.appendFileSync(path.join(dir, 'waswitch-mcp.js'), '\n// 坏了');
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  for (let i = 0; i < 50 && m.status === 'downloading'; i += 1) await wait(10);
  check(m.status === 'ready' && state.urls.length === n + 2 && calls.start.length === 1, '本地文件被改过：不加载坏文件，自动重新下载后加载');

  // 软件更新后要补下，但还没登录团队：不报错，等着，过一会儿再看
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '0.0.1', sha512: 'old' }));
  state.token = '';
  {
    const k = state.urls.length;
    const w = makeModule(dataDir, expected, state).m;
    await w.init();
    await wait(10);
    check(w.updating === true && w.status === 'none' && !w.error && state.urls.length === k && w.retryTimer, `没登录团队时补下：不报错，等着再试（${w.status} ${w.error}）`);
    clearTimeout(w.retryTimer);
  }
  state.token = 'tok-1';

  // 软件更新后补下失败：阶梯退避（首轮 30 秒，次轮 2 分钟），不再傻等 30 分钟；成功后归零
  {
    fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '0.0.1', sha512: 'old' }));
    const delays = [];
    const origSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms) => { delays.push(ms); return { unref() {} }; };
    try {
      state.status = 503;
      const w = makeModule(dataDir, expected, state).m;
      await w.init();
      await w._downloading;
      await w.download();
      state.status = 0;
      await w.download();
      check(delays[0] === 30 * 1000 && delays[1] === 2 * 60 * 1000 && w.autoRetryIndex === 0 && w.status === 'ready',
        `升级后补下失败按阶梯退避（${delays.slice(0, 2).join(' -> ')}ms），成功后归零`);
    } finally {
      state.status = 0;
      global.setTimeout = origSetTimeout;
    }
  }

  // renameWithRetry：遇 EBUSY 自动短重试后成功；取消信号可立即中止
  {
    const { renameWithRetry } = require('../src/mcp-module');
    const origRename = fs.renameSync;
    const srcF = path.join(dir, 'tmp-a.part');
    const dstF = path.join(dir, 'tmp-a.js');
    fs.writeFileSync(srcF, 'ok');
    let tries = 0;
    fs.renameSync = (...args) => {
      tries += 1;
      if (tries < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return origRename(...args);
    };
    try {
      await renameWithRetry(srcF, dstF, { retries: 4, gapMs: 5 });
      check(tries === 3 && fs.readFileSync(dstF, 'utf8') === 'ok', `renameWithRetry 遇瞬时 EBUSY 重试成功（${tries} 次）`);
    } finally {
      fs.renameSync = origRename;
      try { fs.unlinkSync(dstF); } catch { /* ok */ }
    }
    const ac = new AbortController();
    fs.renameSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    let cancelled = false;
    try {
      const p = renameWithRetry(srcF, dstF, { signal: ac.signal, retries: 5, gapMs: 500 });
      setTimeout(() => ac.abort(), 15);
      await p;
    } catch (e) {
      cancelled = !!e.cancelled;
    } finally {
      fs.renameSync = origRename;
    }
    check(cancelled, 'renameWithRetry 重试等待期间可响应取消信号立即中止');
  }

  // 软件更新后：版本对不上，自动补下，开关状态不变
  fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: true }));
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: '0.0.1', sha512: 'old' }));
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  check(m.updating === true, '软件更新后自动补下配套的 MCP');
  for (let i = 0; i < 50 && m.status === 'downloading'; i += 1) await wait(10);
  const conf2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'mcp.json'), 'utf8'));
  check(m.status === 'ready' && conf2.enabled === true && calls.start.length === 1, '补下后照常加载，开关保持原来的状态');

  // 卸载时开关关着、没加载：也要先加载，把 AI 软件配置里的 WAswitch 拿掉；配置写不了也照样卸掉
  {
    const inst = fs.readFileSync(path.join(dir, 'installed.json'));
    fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: false }));
    const off = makeModule(dataDir, expected, state);
    await off.m.init();
    state.badConfig = true;
    await off.m.uninstall();
    state.badConfig = false;
    check(off.calls.start.length === 1 && off.calls.disconnect === 1 && off.calls.dispose === 1 && off.m.status === 'none', '开关关着时卸载：照样从 AI 软件的配置里拿掉，写不了也不卡住');
    fs.writeFileSync(path.join(dir, 'waswitch-mcp.js'), bytes);
    fs.writeFileSync(path.join(dir, 'installed.json'), inst);
    fs.writeFileSync(path.join(dataDir, 'mcp.json'), JSON.stringify({ ...conf, enabled: true }));
  }

  // 卸载
  fs.writeFileSync(path.join(dataDir, 'mcp-token.json'), JSON.stringify({ token: 'x'.repeat(40), url: 'u' }));
  await m.uninstall();
  const conf3 = JSON.parse(fs.readFileSync(path.join(dataDir, 'mcp.json'), 'utf8'));
  check(m.status === 'none' && calls.dispose === 1 && calls.disconnect === 1, '卸载：关掉 MCP，从 AI 软件的配置里拿掉');
  check(!fs.existsSync(path.join(dir, 'waswitch-mcp.js')) && !fs.existsSync(path.join(dir, 'installed.json')) && !fs.existsSync(path.join(dataDir, 'mcp-token.json')), '卸载：删掉文件和 token');
  check(conf3.enabled === false && conf3.layer2 === true && m.view().legacy === false, '卸载：开关关掉，其他设置保留，不显示旧版本提示');
  ({ m, calls } = makeModule(dataDir, expected, state));
  await m.init();
  check(m.status === 'none' && calls.start.length === 0, '卸载后重启：不自动下载');

  // 安装包里没带信息（不是开发版）
  const u = makeModule(dataDir, null, state).m;
  check(u.status === 'unavailable', '安装包没带 MCP 信息时显示不可用');
}

async function main() {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-mcp.js')], { stdio: 'inherit' });
  const expected = loadExpected(path.join(root, 'dist-mcp', 'mcp-module.json'));
  check(!!expected, '生成了 mcp-module.json');
  const bundle = path.join(root, 'dist-mcp', expected.file);
  const sha = crypto.createHash('sha512').update(fs.readFileSync(bundle)).digest('base64');
  check(sha === expected.sha512, 'mcp-module.json 里的 sha512 和文件一致');
  const src = fs.readFileSync(bundle, 'utf8');
  check(!/require\("(@modelcontextprotocol|zod)/.test(src), '打包文件不依赖安装包里的库');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcpmod-'));
  try {
    await checkBundle(bundle, tmp);
    await checkLoader(bundle, expected, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
