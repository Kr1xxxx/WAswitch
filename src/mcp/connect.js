// 「连接」按钮：把 WAswitch 写进 AI 软件自己的配置文件，或者从里面拿掉。
//   AGY（Google Antigravity 的软件、编辑器、命令行共用）：~/.gemini/config/mcp_config.json
//   Codex（ChatGPT 桌面版的 Codex、编辑器插件、命令行共用）：~/.codex/config.toml
// 只动 waswitch 这一项，别的一个字不改；第一次写进去之前先把原文件留一份（文件名后面加 .waswitch-bak）。
// 看不懂的配置文件不写，请用户自己粘贴。AI 软件自己的权限设置（用工具前要不要问）从来不碰。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeFileAtomic } = require('../atomic');

const NAME = 'waswitch';
const TIMEOUT_SEC = 180;

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// ---- AGY：JSON ----
function parseAgy(text) {
  if (!text.trim()) return {};
  let j;
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
  return isObj(j) && (j.mcpServers === undefined || isObj(j.mcpServers)) ? j : null;
}
const agy = {
  id: 'agy',
  name: 'AGY',
  home: () => path.join(os.homedir(), '.gemini'),
  file: () => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
  command: (text) => { const j = parseAgy(text); const e = j && j.mcpServers && j.mcpServers[NAME]; return isObj(e) ? String(e.command || '') : ''; },
  set: (text, { command, args, env }) => {
    const j = parseAgy(text);
    if (!j) return null;
    const old = isObj(j.mcpServers?.[NAME]) ? { ...j.mcpServers[NAME] } : {};
    for (const k of ['disabled', 'serverUrl', 'url', 'httpUrl', 'headers']) delete old[k]; // 以前按网址配过的：两种写法不能同时在
    // eager：一开始就把工具给模型，不用先找一遍；用户在这一项里自己加的别的设置留着
    const tools = { ...old.tools };
    for (const t of ['look', 'act', 'operate', 'send', 'guide']) tools[t] = { eager: true, ...(isObj(tools[t]) ? tools[t] : {}) };
    j.mcpServers = { ...j.mcpServers, [NAME]: { ...old, command, args, env, tools } };
    return `${JSON.stringify(j, null, 2)}\n`;
  },
  remove: (text) => {
    const j = parseAgy(text);
    if (!j) return null;
    if (j.mcpServers) delete j.mcpServers[NAME];
    return `${JSON.stringify(j, null, 2)}\n`;
  },
};

// ---- Codex：TOML。不整份解析重写（会丢掉用户的注释和排版），只认自己那几张表，其余原样留着 ----
// 表名、键名：a.b、"a b".'C:\x]y' 这几种写法，引号里的 ] 和 . 不算
const KEY = '(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|\'[^\']*\')';
const KEYS = `${KEY}(?:\\s*\\.\\s*${KEY})*`;
const HEADER = new RegExp(`^\\s*\\[\\[?\\s*(${KEYS})\\s*\\]\\]?\\s*(?:#.*)?$`);
const ASSIGN = new RegExp(`^\\s*(${KEYS})\\s*=`);
const keyOf = (s) => (s.match(new RegExp(KEY, 'g')) || []).map((x) => (x[0] === "'" ? x.slice(1, -1) : x[0] === '"' ? unquote(x) : x));
const unquote = (x) => { try { return JSON.parse(x); } catch { return x.slice(1, -1); } };
// 表头属于哪一段：'main' 是 [mcp_servers.waswitch]，'env' 是它的环境变量，'more' 是它下面别的表（Codex 把用户选的「总是允许」记在这里）
const partOf = (header) => {
  const k = keyOf(header);
  if (k[0] !== 'mcp_servers' || k[1] !== NAME) return '';
  return k.length === 2 ? 'main' : k.length === 3 && k[2] === 'env' ? 'env' : 'more';
};
// 把文件分成行，标出每行属于哪一段。多行字符串（""" 或 '''）和多行数组里的 [ 不算表头
function tomlLines(text) {
  let part = '';
  let table = []; // 这一行在哪张表里
  let quote = '';
  let depth = 0; // 在几层 [ { 里面
  let odd = false;
  const lines = text.split(/(?<=\n)/).map((line) => {
    let head = false;
    if (!quote && !depth) {
      const h = HEADER.exec(line.trimEnd());
      const k = !h && ASSIGN.exec(line);
      head = !!h;
      if (h) { table = keyOf(h[1]); part = partOf(h[1]); }
      else if (k) {
        // waswitch 不是用 [mcp_servers.waswitch] 写的（mcp_servers = { … }、[mcp_servers] 下面的 waswitch = { … } 等），和表头写法混不到一起
        const full = [...table, ...keyOf(k[1])];
        if (full[0] === 'mcp_servers' && (!table.length || (table.length === 1 && full[1] === NAME))) odd = true;
      } else if (/^\s*[^\s#]/.test(line)) odd = true; // 认不出这一行是什么
    }
    for (let i = 0; i < line.length && !head; i += 1) {
      const three = line.slice(i, i + 3);
      if (quote) {
        if (three === quote) { quote = ''; i += 2; } else if (quote === '"""' && line[i] === '\\') i += 1;
      } else if (three === '"""' || three === "'''") {
        quote = three;
        i += 2;
      } else if (line[i] === '#') {
        break;
      } else if (line[i] === '"' || line[i] === "'") {
        const q = line[i];
        for (i += 1; i < line.length && line[i] !== q; i += 1) if (q === '"' && line[i] === '\\') i += 1;
      } else if (line[i] === '[' || line[i] === '{') depth += 1;
      else if (line[i] === ']' || line[i] === '}') depth -= 1;
    }
    return { line, part, head };
  });
  // 紧挨着别人表头的注释是写给别人那张表的，不跟着我们的表一起删
  let other = true;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].head) other = !lines[i].part;
    else if (!/^\s*(?:#.*)?$/.test(lines[i].line.trimEnd())) other = false;
    else if (other) lines[i].part = '';
  }
  return { lines, bad: odd || !!quote || depth !== 0 };
}
// 重新连接时，用户在 [mcp_servers.waswitch] 里自己加的这几项留着（要写在一行里）
const KEEP = /^\s*(?:default_tools_approval_mode|startup_timeout_sec|enabled_tools|disabled_tools|required|supports_parallel_tool_calls)\s*=\s*(?:"[^"]*"|\[[^[\]]*\]|[\w.]+)\s*(?:#.*)?$/;
const tomlText = (v) => JSON.stringify(v).replace(/\u007f/g, '\\u007F'); // TOML 的双引号字符串和 JSON 的转义写法一样
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const codex = {
  id: 'codex',
  name: 'Codex',
  home: codexHome,
  file: () => path.join(codexHome(), 'config.toml'),
  command: (text) => {
    const own = tomlLines(text).lines.filter((l) => l.part === 'main').map((l) => l.line).join('');
    const m = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m.exec(own);
    if (!m) return '';
    if (m[1][0] === "'") return m[1].slice(1, -1);
    try { return JSON.parse(m[1]); } catch { return ''; }
  },
  set: (text, { command, args, env }) => {
    const { lines, bad } = tomlLines(text);
    if (bad) return null;
    const nl = /\r\n/.test(text) ? '\r\n' : '\n';
    const rest = lines.filter((l) => l.part !== 'main' && l.part !== 'env').map((l) => l.line).join('').trimEnd();
    const block = [
      `[mcp_servers.${NAME}]`,
      `command = ${tomlText(command)}`,
      `args = [${args.map(tomlText).join(', ')}]`,
      `tool_timeout_sec = ${TIMEOUT_SEC}`,
      ...lines.filter((l) => l.part === 'main' && KEEP.test(l.line.trimEnd())).map((l) => l.line.trim()),
      '',
      `[mcp_servers.${NAME}.env]`,
      ...Object.entries(env).map(([k, v]) => `${k} = ${tomlText(v)}`),
      '',
    ].join(nl);
    return `${rest ? `${rest}${nl}${nl}` : ''}${block}`;
  },
  remove: (text) => {
    const { lines, bad } = tomlLines(text);
    if (bad) return null;
    return lines.filter((l) => !l.part).map((l) => l.line).join('');
  },
};

const TARGETS = [agy, codex];
const target = (id) => TARGETS.find((t) => t.id === id) || null;

// 'on' 已连接 | 'stale' 写过，但指向别的位置（软件换了地方）| 'off' 没连接
function stateOf(t, command) {
  let now = '';
  try { now = t.command(read(t.file())); } catch { return 'off'; }
  return !now ? 'off' : now === command ? 'on' : 'stale';
}

function write(t, next) {
  let file = t.file();
  try { file = fs.realpathSync(file); } catch { /* 还没有这个文件 */ } // 配置文件是链接时（有人用同步盘管配置）写到真的那个文件里
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
    // 里面已经有我们写的那一项，就不是用户原来的文件了，不拿它盖掉之前留的
    if (!t.command(read(file)) || !fs.existsSync(`${file}.waswitch-bak`)) fs.copyFileSync(file, `${file}.waswitch-bak`);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  writeFileAtomic(file, next, { mode });
}

const BAD = (t) => `认不出 ${t.name} 的配置文件，没有改动。请点「复制配置」，自己加到 ${t.file()}`;

// 这台电脑上有没有装过，没有就返回说明
const missing = (t) => (fs.existsSync(t.home()) ? '' : `这台电脑上没找到 ${t.name}。装好并打开过一次以后再点「连接」`);

// server：{ command, args, env }。返回 { ok, message }
function connect(id, server) {
  const t = target(id);
  if (!t) return { ok: false, message: '不认识这个 AI 软件' };
  if (missing(t)) return { ok: false, message: missing(t) };
  try {
    const next = t.set(read(t.file()), server);
    if (next === null || t.command(next) !== server.command) return { ok: false, message: BAD(t) }; // 写之前按同样的办法读回来对一遍
    write(t, next);
  } catch (e) { return { ok: false, message: `没能写进 ${t.name} 的配置文件（${e.code || e.message}）` }; }
  return { ok: true, message: `已连接。重新打开 ${t.name} 后就能用` };
}

function disconnect(id) {
  const t = target(id);
  if (!t) return { ok: false, message: '不认识这个 AI 软件' };
  try {
    const text = read(t.file());
    if (t.command(text)) {
      const next = t.remove(text);
      if (next === null) return { ok: false, message: BAD(t) };
      write(t, next);
    }
  } catch (e) { return { ok: false, message: `没能改 ${t.name} 的配置文件（${e.code || e.message}）` }; }
  return { ok: true, message: `已断开 ${t.name}` };
}

module.exports = { TARGETS, target, missing, connect, disconnect, stateOf, NAME };
