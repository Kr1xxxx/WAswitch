// 「连接」按钮写 AGY、Codex 配置文件的自检：用临时的家目录，不碰真的配置。
// 检查：新建、已有别的内容时只加自己那一项、用户自己加的设置留着、重复连接不重复写、断开后其余原样、
// 看不懂的文件不写、改之前留一份、没装那个软件时不建文件夹、路径里有空格和反斜杠、软件换了位置认得出来。
// Codex 的 TOML 用 Python 自带的 tomllib 读一遍（有 Python 3.11 以上时），确认是合法的。
// 运行：node scripts/check-mcp-connect.js（npm run check:mcp 里也会跑）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const c = require('../src/mcp/connect');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const hasToml = spawnSync('python3', ['-c', 'import tomllib']).status === 0;
const toml = (text) => {
  const r = spawnSync('python3', ['-c', 'import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.buffer.read().decode("utf8")), default=str))'], { input: text });
  if (r.status !== 0) throw new Error(`不是合法的 TOML：${r.stderr}\n${text}`);
  return JSON.parse(r.stdout);
};

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-connect-'));
os.homedir = () => home;
delete process.env.CODEX_HOME;
const read = (f) => fs.readFileSync(f, 'utf8');
const server = (client) => ({ command: 'C:\\Program Files\\WAswitch\\WAswitch.exe', args: ['C:\\Program Files\\WAswitch\\resources\\app.asar\\src\\mcp-module.js', '--waswitch-mcp-bridge', 'C:\\Users\\Jörg "J" Weiß\\waswitch-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', WASWITCH_CLIENT: client } });
const agy = c.target('agy');
const codex = c.target('codex');
const aFile = path.join(home, '.gemini', 'config', 'mcp_config.json');
const cFile = path.join(home, '.codex', 'config.toml');

// ---------- 没装 ----------
let r = c.connect('agy', server('agy'));
check(!r.ok && /没找到 AGY/.test(r.message) && !fs.existsSync(path.join(home, '.gemini')), `没装 AGY：不建文件夹，说明怎么办（${r.message}）`);
check(!c.connect('codex', server('codex')).ok && !fs.existsSync(path.join(home, '.codex')), '没装 Codex：不建文件夹');
check(c.disconnect('codex').ok && c.stateOf(codex, 'x') === 'off', '没装时断开不报错');

// ---------- AGY ----------
fs.mkdirSync(path.join(home, '.gemini'));
r = c.connect('agy', server('agy'));
let j = JSON.parse(read(aFile));
check(r.ok && j.mcpServers.waswitch.command === server().command && j.mcpServers.waswitch.args[2] === server().args[2] && j.mcpServers.waswitch.env.WASWITCH_CLIENT === 'agy', 'AGY 没有配置文件：建一份，写进命令、参数和编号');
check(j.mcpServers.waswitch.tools.look.eager === true && !JSON.stringify(j).includes('pprov'), '工具一开始就给模型；不写任何「总是允许」');
check(c.stateOf(agy, server().command) === 'on' && c.stateOf(agy, '/别的位置/WAswitch') === 'stale', '认得出已连接；软件换了位置算没连好');
fs.writeFileSync(aFile, JSON.stringify({ theme: 'x', mcpServers: { github: { command: 'npx', args: ['-y', 'gh'] }, waswitch: { command: 'old', serverUrl: 'http://127.0.0.1:39393/mcp', headers: { a: 'b' }, disabled: true, timeoutSeconds: 60, tools: { act: { eager: false } } } } }));
c.connect('agy', server('agy'));
j = JSON.parse(read(aFile));
check(j.theme === 'x' && j.mcpServers.github.args[1] === 'gh', 'AGY 配置里别的内容不动');
check(j.mcpServers.waswitch.timeoutSeconds === 60 && j.mcpServers.waswitch.tools.act.eager === false && !['disabled', 'serverUrl', 'headers'].some((k) => k in j.mcpServers.waswitch), '用户在这一项里自己加的设置留着，停用过的重新启用，以前按网址配的换成新的');
check(JSON.parse(read(`${aFile}.waswitch-bak`)).mcpServers.waswitch.command === 'old', '改之前的文件留了一份');
c.disconnect('agy');
j = JSON.parse(read(aFile));
check(!j.mcpServers.waswitch && j.mcpServers.github && j.theme === 'x' && c.stateOf(agy, server().command) === 'off', '断开只拿掉自己那一项');
fs.writeFileSync(aFile, '{ // 注释\n "mcpServers": {} }');
r = c.connect('agy', server('agy'));
check(!r.ok && /没有改动/.test(r.message) && read(aFile).startsWith('{ // 注释'), '看不懂的配置文件不写，请用户自己加');

// ---------- Codex ----------
fs.mkdirSync(path.join(home, '.codex'));
r = c.connect('codex', server('codex'));
check(r.ok && c.stateOf(codex, server().command) === 'on', 'Codex 没有配置文件：建一份');
const mine = [
  '# my settings',
  'model = "gpt-5"  # default',
  'notes = """',
  '[mcp_servers.waswitch]',
  'command = "in a string"',
  '"""',
  '',
  '[mcp_servers.waswitch]',
  "command = 'C:\\old\\WAswitch.exe'",
  'args = []',
  'default_tools_approval_mode = "writes" # chosen by me',
  '[mcp_servers.waswitch.env]',
  'OLD = "1"',
  '',
  '[mcp_servers.waswitch.tools.act]',
  'approval_mode = "approve"',
  '',
  '# github server',
  '[mcp_servers.github]',
  'command = "npx"',
  'args = ["-y", "[not a table]"]',
  '',
  '[projects."/Users/anna/work"]',
  'trust_level = "trusted"',
  '',
].join('\n');
fs.writeFileSync(cFile, mine);
check(c.stateOf(codex, 'C:\\old\\WAswitch.exe') === 'on', '认得出单引号写的命令');
c.connect('codex', server('codex'));
const once = read(cFile);
c.connect('codex', server('codex'));
check(read(cFile) === once, '连接两次和一次的结果一样');
check(['# my settings', 'model = "gpt-5"  # default', '# github server\n[mcp_servers.github]', '[projects."/Users/anna/work"]'].every((x) => once.includes(x)) && !once.includes('C:\\old') && !once.includes('OLD ='), 'Codex 配置里别的内容和注释原样，旧的命令换成新的');
if (hasToml) {
  const t = toml(once);
  const w = t.mcp_servers.waswitch;
  check(w.command === server().command && JSON.stringify(w.args) === JSON.stringify(server().args) && w.env.WASWITCH_CLIENT === 'codex' && w.tool_timeout_sec === 180, 'Codex 的配置是合法的 TOML，路径里的空格、反斜杠、引号都对');
  check(w.default_tools_approval_mode === 'writes' && w.tools.act.approval_mode === 'approve', '用户自己定的「用工具前要不要问」留着');
  check(t.notes.includes('in a string') && t.mcp_servers.github.args[1] === '[not a table]', '多行文字里像表头的内容不会被误删');
} else console.log('跳过：没有 Python 3.11，不查 TOML 是否合法');
check(read(`${cFile}.waswitch-bak`) === mine, '最早的原文件留了一份，没被后来的盖掉');
c.disconnect('codex');
const left = read(cFile);
check(!/^\[mcp_servers\.waswitch/m.test(left.replace(/"""[\s\S]*?"""/, '')) && left.includes('# github server\n[mcp_servers.github]') && left.includes('in a string'), '断开：自己的几张表都拿掉，别的留着');
if (hasToml) check(!toml(left).mcp_servers.waswitch, '断开后还是合法的 TOML');
fs.writeFileSync(cFile, 'model = "x"\r\n\r\n[a]\r\nb = 1\r\n');
c.connect('codex', server('codex'));
check(!/[^\r]\n/.test(read(cFile)), 'Windows 换行的文件还是 Windows 换行');
for (const odd of ['mcp_servers = { github = { command = "npx" } }\n', 'mcp_servers.waswitch.command = "x"\n', 'x = """ no end\n', '[mcp_servers]\nwaswitch = { command = "x" }\n', '[mcp_servers]\n"waswitch".command = "x"\n', '[mcp_servers]\nwaswitch.env.A = "1"\n', 'x = [\n  1,\n', '[broken\ny = 1\n']) {
  fs.writeFileSync(cFile, odd);
  r = c.connect('codex', server('codex'));
  check(!r.ok && read(cFile) === odd, `混不到一起的写法不改：${odd.trim()}`);
}

// 表名里带 ]、多行数组里单独一行的 ["x"]：不会当成我们那一段的一部分删掉
const tricky = [
  '[mcp_servers]', 'github = { command = "npx", args = ["a"] }', '',
  '[mcp_servers.waswitch]', "command = 'C:\\old\\WAswitch.exe'", 'args = [', '  "[mcp_servers.other]",', ']', '',
  '[projects."/Users/anna/[2024] client"]', 'trust_level = "trusted"', '',
  "[projects.'C:\\Users\\anna\\[x] y']", 'trust_level = "trusted"', '',
  '[tui]', 'groups = [', '  ["a", "b"],', '  ["mcp_servers"]', ']', 'theme = "dark"', '',
].join('\n');
fs.writeFileSync(cFile, tricky);
fs.rmSync(`${cFile}.waswitch-bak`);
c.connect('codex', server('codex'));
const kept = (x) => ['/Users/anna/[2024] client', "'C:\\Users\\anna\\[x] y'", '  ["mcp_servers"]\n]\ntheme = "dark"', 'github = {'].every((y) => x.includes(y)) && !x.includes('C:\\old');
check(kept(read(cFile)), '表名里带 ] 的、多行数组里的内容都还在');
if (hasToml) check(toml(read(cFile)).mcp_servers.waswitch.command === server().command && Object.keys(toml(read(cFile)).projects).length === 2 && toml(read(cFile)).tui.groups.length === 2, '还是合法的 TOML，读回来的内容对');
c.disconnect('codex');
check(kept(read(cFile)) && read(`${cFile}.waswitch-bak`) === tricky, '断开后也都在；最早的原文件一直留着');
if (hasToml) check(!toml(read(cFile)).mcp_servers.waswitch, '断开后还是合法的 TOML');

// ---------- 配置文件是链接（用同步盘管配置） ----------
if (process.platform !== 'win32') {
  const real = path.join(home, 'dotfiles.toml');
  fs.writeFileSync(real, 'model = "x"\n');
  fs.rmSync(cFile);
  fs.symlinkSync(real, cFile);
  c.connect('codex', server('codex'));
  check(fs.lstatSync(cFile).isSymbolicLink() && read(real).includes('[mcp_servers.waswitch]'), '配置文件是链接时，写进它指向的文件，链接还在');
}
process.env.CODEX_HOME = path.join(home, 'elsewhere');
fs.mkdirSync(process.env.CODEX_HOME);
c.connect('codex', server('codex'));
check(fs.existsSync(path.join(process.env.CODEX_HOME, 'config.toml')), '设了 CODEX_HOME 时写到那里');

fs.rmSync(home, { recursive: true, force: true });
console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
