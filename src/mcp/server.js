// 本机 MCP 服务器（Streamable HTTP），跑在 Electron 主进程里。
//
// 安全措施：
//   - 只监听 127.0.0.1，并且只接受来自本机回环地址的连接
//   - Host 头只接受 127.0.0.1 / localhost，防止 DNS 重绑定
//   - 带 Origin 头的请求一律拒绝：浏览器网页发起的请求都会带 Origin，MCP 客户端不会
//   - 每个请求都要带 Authorization: Bearer <token>
//   - 默认关闭；关闭时删除 token 文件，重新开启时换新 token
//   - 每个 AI 软件第一次用时问用户一次，允许了一直有效，在设置里收回
//
// 只在开启时才加载 MCP 相关代码，关闭时不占内存。
const http = require('http');
const crypto = require('crypto');
const cfg = require('./config');
const { AiLog } = require('./customer-edit');
const { Api, METHODS, blank, callApi, noField } = require('./api');
const { overview } = require('./overview');
const { TOOLS, INSTRUCTIONS, GUIDE, DATA_NOTE } = require('./text');
const { target } = require('./connect');
const { Views } = require('./views');

const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;
const SCRIPT_TIMEOUT_MS = 50 * 1000; // 多数 AI 软件一次调用最多等 60 秒
const MAX_OUTPUT = 40000; // 一次最多给这么多字，太长 AI 读得慢还费钱
const HALTED = 'WAswitch 锁定了或退出了登录，已停止。';
const CLOSED = '用户关掉了 AI 接口，已停止。';
const STOPPED = '用户点了「停止」。先问用户要怎么做，再接着操作。';
const STOP_MS = 15 * 1000; // 点了停止以后，这么久以内不再动手（AI 软件会马上再试一次）
const RUNS = ['look', 'act', 'operate']; // 跑脚本的工具；send 直接给消息
const REPLY_MS = 100; // 断开之前等一下，让停下的调用把话回给 AI，不然它要干等到自己超时
const MAX_BODY = 1024 * 1024;
const MAX_SESSIONS = 8;
const SESSION_IDLE_MS = 30 * 60 * 1000;

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('请求太大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('JSON 格式错误'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function reply(res, status, message) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
const PLAIN = ['open', 'draft', 'show', 'addAccount', 'renameAccount', 'removeAccount']; // 只回一句做没做成，里面没有客户写的话
const isAct = (name) => METHODS.some((m) => m.name === name && m.act);

// 这个连接是哪个 AI 软件。点「连接」配好的带着编号（agy、codex）；自己配的用它报的名字。
// 都是对方自己说的：本机的程序想冒充拦不住，确认框和设置页上照这个名字显示
function clientOf(headers, body) {
  const t = target(String(headers['x-waswitch-client'] || ''));
  if (t) return { id: t.id, name: t.name };
  const info = ([].concat(body).find((m) => m && m.method === 'initialize')?.params || {}).clientInfo || {};
  // eslint-disable-next-line no-control-regex
  const name = String(info.title || info.name || '').replace(/[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, 40);
  return name ? { id: `name:${name}`, name } : { id: 'name:', name: '没写名字的 AI 软件' };
}

// 没写脚本，直接把函数的参数填在工具上的：look 填了 chat 就是看这个对话，operate 什么都不填就是看页面
function direct(name, args) {
  const { account, page, chat, limit, words, query, unread } = Object.fromEntries(Object.entries(args).filter(([, v]) => !blank(v)));
  const run = (fn, o) => `return wa.${fn}(${JSON.stringify(o)})`;
  if (name === 'operate') return run('page', { account: account ?? page ?? '' });
  if (name !== 'look') return '';
  if (chat) return run('messages', { account, chat, limit });
  if (words) return run('search', { words, account, limit });
  return query || unread || limit ? run('chats', { account, query, unread, limit }) : '';
}

class McpController {
  // hooks：main.js 的 mcpHooks（用法见 api.js）；onChange() 在状态变化时调用（刷新设置窗口）
  // runScript(source, { call, log, missed, signal, timeoutMs })：跑 AI 脚本的地方（sandbox.js；自检可以换成假的）
  constructor({ dataDir, version, hooks, onChange, runScript }) {
    this.dataDir = dataDir;
    this.version = version;
    this.hooks = hooks;
    this.onChange = onChange || (() => {});
    this.runScript = runScript;
    this.settings = cfg.loadSettings(dataDir);
    this.token = null;
    this.httpServer = null;
    this.sessions = new Map(); // sessionId -> { transport, server, client, connectedAt, lastSeen, calls, had（见 views.js） }
    this.asking = new Map(); // AI 软件 id -> 正在等用户点的那个确认框
    this.denied = new Map(); // AI 软件 id -> 名字：这次打开 WAswitch 后拒绝过的，重新连上也不再弹
    this.error = '';
    this.sweeper = null;
    this._op = Promise.resolve(); // 启停/换 token/换人清理严格异步串行化
    // AI 操作记录（改客户资料），存在本机，可撤销
    this.aiLog = new AiLog({ dir: dataDir, hooks, onChange: () => this.onChange() });
    this.running = new Set(); // 正在跑的调用 { client, tool, stop: AbortController, acting }
    this.sent = new Map(); // 最近发过的消息 -> { at, done }，免得 AI 软件等超时再叫一次时发成两条
    this.stoppedAt = 0;
  }

  status() {
    // 允许过的 AI 软件，加上现在连着但还没允许的、刚拒绝过的
    const seen = new Map();
    for (const [id, name] of this.denied) seen.set(id, { id, name, allowed: false, connected: false, lastSeen: 0 });
    for (const c of this.settings.clients) seen.set(c.id, { id: c.id, name: c.name, allowed: true, connected: false, lastSeen: 0 });
    for (const s of this.sessions.values()) {
      if (!s.client) continue;
      const row = seen.get(s.client.id) || { id: s.client.id, name: s.client.name, allowed: false, connected: false, lastSeen: 0 };
      row.connected = true;
      row.lastSeen = Math.max(row.lastSeen, s.lastSeen);
      seen.set(s.client.id, row);
    }
    return {
      enabled: this.settings.enabled,
      running: !!this.httpServer,
      port: this.settings.port,
      url: `http://127.0.0.1:${this.settings.port}/mcp`,
      token: this.token,
      tokenFile: cfg.tokenPath(this.dataDir),
      error: this.error,
      clients: [...seen.values()],
      aiLog: this.aiLog.view(),
    };
  }

  // ---- 允许哪个 AI 软件用 ----
  allowed(id) { return this.settings.clients.some((c) => c.id === id); }

  allow({ id, name }) {
    if (!this.allowed(id)) {
      this.settings.clients.push({ id, name, at: Date.now(), v: cfg.CONSENT });
      cfg.saveSettings(this.dataDir, this.settings);
    }
    this.denied.delete(id);
    this.onChange();
  }

  revoke(id) {
    this.settings.clients = this.settings.clients.filter((c) => c.id !== id);
    cfg.saveSettings(this.dataDir, this.settings);
    this.halt('用户收回了允许，已停止。', id);
    this.onChange();
  }

  // 第一次用时问一次，允许了一直有效。返回 null 表示可以用，否则返回给 AI 的说明
  async ensureAllowed(entry) {
    const { client } = entry;
    if (this.allowed(client.id)) return null;
    // 拒绝过的不再弹，免得断开重连一次又问一次；用户可以在设置里改成允许
    const no = `用户没有允许「${client.name}」使用 WAswitch。要用的话请用户在 设置 › AI 接口 里点「${target(client.id) ? '连接' : '允许'}」。`;
    if (this.denied.has(client.id)) return no;
    let ask = this.asking.get(client.id);
    if (!ask) {
      ask = Promise.resolve(this.hooks.confirmClient({ name: client.name, known: !!target(client.id), timeoutMs: CONFIRM_TIMEOUT_MS }))
        .finally(() => this.asking.delete(client.id));
      this.asking.set(client.id, ask);
    }
    const answer = await ask;
    if (answer === 'allow') { this.allow(client); return null; }
    if (answer === 'busy') return 'WAswitch 里有一个确认框在等用户处理，处理完再试。';
    if (answer === 'deny') { this.denied.set(client.id, client.name); this.onChange(); return no; }
    return '用户还没在 WAswitch 里点「允许」。请用户点一下再试。';
  }

  // 停掉正在跑的调用，已经读到的也不给，AI 只收到 why。clientId 不填就停全部
  // 锁屏、退出登录、要先更新时用：允许过的 AI 软件不变，解锁后接着能用
  halt(why = HALTED, clientId = '') {
    for (const { client, stop } of this.running) if (!clientId || client === clientId) stop.abort(why);
  }

  // 用户在 WAswitch 顶部点了「停止」：正在动手的都停，只是看的不管
  stopActing() {
    this.stoppedAt = Date.now();
    for (const run of this.running) if (run.tool !== 'look') run.stop.abort(STOPPED);
  }

  // 动手了：告诉主程序在窗口顶部写明是谁在操作。做完了再说一声（空的）
  acting(run, name) {
    run.acting = !!name;
    const others = [...this.running].find((x) => x !== run && x.acting);
    this.hooks.aiActing?.(name || (others ? others.name : ''));
  }

  async dropAll(why) {
    if (this.running.size) {
      this.halt(why);
      await new Promise((r) => { setTimeout(r, REPLY_MS); });
    }
    for (const id of [...this.sessions.keys()]) await this.dropSession(id);
  }

  // ---- 五个工具 ----
  async callTool(entry, name, args, signal) {
    if (name === 'guide') return ok(GUIDE);
    if (!TOOLS.some((t) => t.name === name)) return fail(`没有 ${name} 这个工具。能用的：${TOOLS.map((t) => t.name).join('、')}`);
    const no = await this.ensureAllowed(entry);
    if (no) return fail(no);
    if (signal && signal.aborted) return fail('已停止');
    const source = typeof args.script === 'string' && args.script.trim() ? args.script.trim() : direct(name, args);
    if (!source && RUNS.includes(name) && name !== 'look') return fail(`${name} 要填 script。能用的函数见 ${name} 的说明，或调用 guide。`);
    if (name !== 'look' && Date.now() - this.stoppedAt < STOP_MS) return fail(STOPPED);

    const stop = new AbortController();
    const both = AbortSignal.any([stop.signal, signal].filter(Boolean));
    const views = new Views(entry.had);
    const api = new Api({ hooks: this.hooks, log: this.aiLog, client: entry.client.name, signal: both, sent: this.sent, views });
    const mine = { client: entry.client.id, name: entry.client.name, tool: name, stop, acting: false };
    const began = () => { if (!mine.acting) this.acting(mine, mine.name); };
    const work = name === 'send' ? (began(), api.send(args).then((r) => (r.ok ? ok(r.text) : fail(`${r.text}\n${DATA_NOTE}`)))) : source
      ? this.runTool(entry, api, source, { canAct: name !== 'look', canOperate: name === 'operate' }, both, began)
      : overview(api, { account: api.filled(args.account) ? args.account : '' }).then((text) => ok(`${text}\n\n${DATA_NOTE}`));
    this.running.add(mine);
    try {
      const stopped = new Promise((r) => { stop.signal.addEventListener('abort', r, { once: true }); });
      const r = await Promise.race([work, stopped]);
      if (stop.signal.aborted) return fail([stop.signal.reason, stop.signal.reason === STOPPED && api.progress ? api.progress() : ''].filter(Boolean).join('\n'));
      if (!both.aborted) this.aiLog.note({ op: 'read', client: entry.client.name, text: api.readText() });
      views.delivered(r.content[0].text);
      return r;
    } finally {
      this.running.delete(mine);
      api.logSteps(); // 停下来的也记：已经点过的就是点过了
      if (mine.acting) this.acting(mine, '');
      stop.abort(); // 到时间停掉、没等就返回的：还在排队的（打开对话、翻译）不再做
    }
  }

  // signal：AI 软件那边按了停止，脚本跟着停
  async runTool(entry, api, source, can, signal, began) {
    const lines = [];
    const notes = [];
    const done = []; // 已经做完的动作
    const doing = new Set();
    let size = 0;
    let data = false; // 结果里可能有客户写的字：后面提醒一句
    api.warn = (m) => { if (!notes.includes(m) && notes.length < 20) notes.push(m); };
    const log = (text) => { size += text.length; if (size <= MAX_OUTPUT * 2) lines.push(text); };
    const call = async (name, args) => {
      if (signal && signal.aborted) throw new Error('已停止');
      const step = `wa.${name}(${(args || []).map((a) => JSON.stringify(a)).join(', ')})`.slice(0, 160);
      const acting = isAct(name);
      if (!PLAIN.includes(name)) data = true;
      if (acting) { began(); doing.add(step); }
      try {
        const v = await callApi(api, name, args, can);
        if (acting) done.push(step);
        return v === undefined ? null : v;
      } catch (e) {
        data = true; // 报错里常常列着客户的名字
        throw e;
      } finally { doing.delete(step); }
    };
    // 停下、出错时告诉 AI 做到哪了，免得重做
    api.progress = () => [
      done.length ? `这几步已经做完，不要重做：${done.join('；')}` : '',
      doing.size ? `这几步还没返回，不知道成没成，先看一眼再决定：${[...doing].join('；')}` : '',
    ].filter(Boolean).join('\n');
    let error = '';
    let value;
    const missed = (list) => { for (const m of list) { const s = noField(m); if (s) api.warn(s); } };
    try { value = await this.runScript(source, { call, log, missed, signal, timeoutMs: SCRIPT_TIMEOUT_MS }); } catch (e) { error = e.message; }
    if (value !== undefined && value !== null) lines.push(value);
    if (!error && api.unshown()) api.warn(api.unshown());
    let body = lines.join('\n');
    if (body.length > MAX_OUTPUT) body = `${body.slice(0, MAX_OUTPUT)}\n……（太长，后面 ${body.length - MAX_OUTPUT} 字没给。用 limit 或只 return 需要的字段）`;
    const tail = [];
    if (error) {
      // 照抄了函数说明 wa.messages(account, chat, limit)
      const [, word] = /^(\w+) is not defined$/.exec(error) || [];
      if (word && METHODS.some((m) => m.params.includes(word))) error += `。${word} 是说明里的参数名，要换成真的值，例如 wa.messages({ chat: 'Anna Müller' })。`;
      // 有的 AI 会把同一段错的脚本一遍遍原样再跑
      const again = entry.failed && entry.failed.source === source && entry.failed.error === error;
      entry.failed = { source, error };
      tail.push(`${again ? '和上一次一模一样的脚本，还是同样的错，要改了再跑。' : ''}出错：${error}`);
      if (api.progress()) tail.push(api.progress());
    } else if (!body) {
      tail.push('脚本跑完了，没有返回内容。用 return 或 console.log 给出结果。');
    }
    for (const n of notes) tail.push(`注意：${n}`);
    if (data && (body || error)) tail.push(DATA_NOTE);
    const text = [body, tail.join('\n')].filter(Boolean).join('\n\n');
    return error ? fail(text) : ok(text);
  }

  _serialize(fn) {
    const next = this._op.then(fn, fn);
    this._op = next.catch(() => {});
    return next;
  }

  // 换人登录：断开所有 AI 软件，收回允许，清掉磁盘上的 AI 操作记录
  clearForPersonChange() {
    return this._serialize(async () => {
      this.settings.clients = [];
      this.denied.clear();
      cfg.saveSettings(this.dataDir, this.settings);
      await this.dropAll(HALTED);
      this.aiLog.clearAll();
      this.onChange();
    });
  }

  // 软件启动时调用：上次开着就继续开，沿用 token 文件里的 token（HTTP 客户端的配置不用改）
  init() {
    return this._serialize(async () => {
      if (!this.settings.enabled) { cfg.removeTokenFile(this.dataDir); return; }
      const saved = cfg.readTokenFile(this.dataDir);
      this.token = saved && saved.port === this.settings.port ? saved.token : cfg.newToken();
      await this._listen();
    });
  }

  setEnabled(enabled) {
    return this._serialize(async () => {
      this.settings.enabled = !!enabled;
      cfg.saveSettings(this.dataDir, this.settings);
      if (enabled) {
        this.token = cfg.newToken();
        await this._listen();
      } else {
        await this._close();
        this.token = null;
        cfg.removeTokenFile(this.dataDir);
      }
      this.onChange();
    });
  }

  listen() {
    return this._serialize(() => this._listen());
  }

  async _listen() {
    if (this.httpServer) await this._close();
    if (!this.settings.enabled) return;
    this.error = '';
    const { port } = this.settings;
    // 依赖只在开启时加载
    const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
    const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const { isInitializeRequest, ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
    this.sdk = { Server, StreamableHTTPServerTransport, isInitializeRequest, ListToolsRequestSchema, CallToolRequestSchema };

    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => reply(res, e.status || 500, e.status ? e.message : '内部错误'));
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
    } catch (e) {
      this.error = e.code === 'EADDRINUSE' ? `端口 ${port} 被其他程序占用` : e.message;
      this.onChange();
      return;
    }
    this.httpServer = server;
    cfg.writeTokenFile(this.dataDir, { port, token: this.token });
    this.sweeper = setInterval(() => this.sweep(), 60 * 1000);
    this.sweeper.unref?.();
    this.onChange();
  }

  close() {
    return this._serialize(() => this._close());
  }

  async _close() {
    clearInterval(this.sweeper);
    this.sweeper = null;
    await this.dropAll(CLOSED);
    if (this.httpServer) {
      const s = this.httpServer;
      this.httpServer = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(() => resolve()));
    }
  }

  async dropSession(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    try { await s.transport.close(); } catch { /* 已经断开 */ }
    try { await s.server.close(); } catch { /* 已经断开 */ }
  }

  sweep() {
    const now = Date.now();
    for (const [id, s] of this.sessions) if (now - s.lastSeen > SESSION_IDLE_MS) this.dropSession(id);
    this.onChange();
  }

  // 返回 null 表示通过，否则返回 [状态码, 原因]
  check(req) {
    const addr = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) return [403, '只接受本机连接'];
    const host = String(req.headers.host || '').toLowerCase();
    const port = this.settings.port;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return [403, 'Host 不允许'];
    if (req.headers.origin !== undefined) return [403, '不接受浏览器网页发起的请求'];
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m || !this.token || !safeEqual(m[1].trim(), this.token)) return [401, 'token 无效'];
    const path = (req.url || '').split('?')[0];
    if (path !== '/mcp') return [404, '地址应为 /mcp'];
    return null;
  }

  async handle(req, res) {
    const bad = this.check(req);
    if (bad) return reply(res, bad[0], bad[1]);

    const sid = req.headers['mcp-session-id'];
    const body = req.method === 'POST' ? await readBody(req) : undefined;

    if (sid) {
      const s = this.sessions.get(String(sid));
      if (!s) return reply(res, 404, '会话已失效，请重新连接');
      s.lastSeen = Date.now();
      if (body && [].concat(body).some((m) => m && m.method === 'tools/call')) s.calls += 1;
      await s.transport.handleRequest(req, res, body);
      if (req.method === 'DELETE') this.dropSession(String(sid));
      this.onChange();
      return;
    }

    if (req.method !== 'POST' || !this.sdk.isInitializeRequest(body)) return reply(res, 400, '缺少 mcp-session-id');

    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      await this.dropSession(oldest[0]);
    }

    const entry = { transport: null, server: null, client: clientOf(req.headers, body), connectedAt: Date.now(), lastSeen: Date.now(), calls: 0, had: new Map() };
    const server = new this.sdk.Server({ name: 'waswitch', title: 'WAswitch', version: this.version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
    server.setRequestHandler(this.sdk.ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(this.sdk.CallToolRequestSchema, async (r, extra) => {
      try { return await this.callTool(entry, r.params.name, r.params.arguments || {}, extra.signal); } catch (e) { return fail(`${String((e && e.message) || e)}\n${DATA_NOTE}`); }
    });
    const transport = new this.sdk.StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, entry);
        this.onChange();
      },
    });
    // 断开（包括客户端正常结束会话）时走 dropSession
    transport.onclose = () => {
      if (transport.sessionId && this.sessions.get(transport.sessionId) === entry) {
        this.dropSession(transport.sessionId).then(() => this.onChange());
      }
    };
    entry.transport = transport;
    entry.server = server;
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}

module.exports = { McpController, CONFIRM_TIMEOUT_MS };
