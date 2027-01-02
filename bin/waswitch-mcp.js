#!/usr/bin/env node
// stdio 桥接：AI 软件（AGY、Codex、Claude Desktop……）启动它，它把请求转给正在运行的 WAswitch。
// 端口和 token 从 WAswitch 的 mcp-token.json 读，换了 token 不用改 AI 软件的配置。
// 工具清单和说明在这里直接回（和 WAswitch 里是同一份 src/mcp/text.js）：WAswitch 还没开时，AI 软件也能正常启动、看得到工具。
//
// 环境变量（「连接」按钮和「复制配置」会写好）：
//   WASWITCH_TOKEN_FILE   mcp-token.json 的位置
//   WASWITCH_CLIENT       是哪个 AI 软件（agy | codex），没有就用它自己报的名字
//   ELECTRON_RUN_AS_NODE=1  用 WAswitch 自带的 Electron 当 Node 跑
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { TOOLS, INSTRUCTIONS, GUIDE } = require('../src/mcp/text');

// 比 AI 软件自己的 180 秒短一点：第一次用要等用户点「允许」（最多 2 分钟）
const CALL_TIMEOUT_MS = 175 * 1000;
// WAswitch 升级重启或热重载 MCP 端口的短暂窗口：对肯定未送达的连接类错误做短退避重连，避免 Agy/Codex 直接报错
const RECONNECT_BACKOFF_MS = [300, 700, 1500];

function waitAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已停止。')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new Error('已停止。')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 没指定时按 Electron 的默认 userData 位置找
function candidates() {
  if (process.env.WASWITCH_TOKEN_FILE) return [process.env.WASWITCH_TOKEN_FILE];
  const base = process.platform === 'win32' ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return ['WAswitch', 'waswitch'].map((n) => path.join(base, n, 'mcp-token.json'));
}

function readToken() {
  for (const file of candidates()) {
    try {
      const t = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (t.token && t.url) return t;
    } catch { /* 下一个 */ }
  }
  return null;
}

const log = (msg) => process.stderr.write(`[waswitch-mcp] ${msg}\n`);

async function main() {
  const server = new Server({ name: 'waswitch', title: 'WAswitch', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  let connecting = null; // Promise<Client>：几个调用同时来时只连一次

  // 每次需要时才连接；WAswitch 重启或换 token 后自动重连
  async function open() {
    const t = readToken();
    if (!t) throw new Error('WAswitch 的 AI 接口没有开。请用户打开 WAswitch，在 设置 › AI 接口 里开启。');
    const me = server.getClientVersion() || {};
    const c = new Client({ name: me.name || 'waswitch-mcp-bridge', title: me.title, version: me.version || '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(t.url), {
      requestInit: { headers: { Authorization: `Bearer ${t.token}`, ...(process.env.WASWITCH_CLIENT ? { 'x-waswitch-client': process.env.WASWITCH_CLIENT } : {}) } },
    });
    try { await c.connect(transport); } catch (e) {
      const refused = e.cause && e.cause.code === 'ECONNREFUSED';
      throw Object.assign(
        new Error(`连不上 WAswitch，请用户打开它再试。${refused ? '' : `（${e.message}）`}`),
        { cause: e.cause, code: e.code, friendly: true },
      );
    }
    transport.onclose = () => { connecting = null; };
    return c;
  }
  function getClient() {
    if (!connecting) {
      const p = open();
      connecting = p;
      p.catch(() => { if (connecting === p) connecting = null; });
    }
    return connecting;
  }

  async function withRetry(fn, signal) {
    for (let attempt = 0; ; attempt += 1) {
      const used = getClient();
      try {
        return await fn(await used);
      } catch (e) {
        // 只有请求肯定没送到（会话失效：WAswitch 重启 → 404，换了 token → 401；WAswitch 正在重启/刚重载端口 → ECONNREFUSED）时才重连重试。
        // 其他错误绝不重试，避免同一个发消息操作执行两次。
        const refused = e.cause && e.cause.code === 'ECONNREFUSED';
        const retryable = e.code === 404 || e.code === 401 || refused;
        if (!retryable) throw (!e.friendly && e.cause) ? new Error('和 WAswitch 的连接断了，不知道刚才做到哪一步，先用 look 看一眼。') : e;
        if (connecting === used) connecting = null;
        if (attempt >= RECONNECT_BACKOFF_MS.length) {
          throw (refused && !e.friendly) ? new Error('连不上 WAswitch，请用户打开它再试。') : e;
        }
        await waitAbortable(RECONNECT_BACKOFF_MS[attempt], signal);
      }
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    if (req.params.name === 'guide') return { content: [{ type: 'text', text: GUIDE }] };
    const { name, arguments: args } = req.params;
    try {
      return await withRetry((c) => c.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: extra.signal }), extra.signal);
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
  });

  await server.connect(new StdioServerTransport());
}

main().catch((e) => { log(e.stack || e.message); process.exit(1); });
