// 日志里启动那一行：版本、系统，加上「从哪个程序文件夹启动」和「怎么打开的」。
// 纯函数，不依赖 Electron。上传时路径里的用户名由 log-upload.js 的 scrub 隐藏。
const path = require('path');

// 程序所在文件夹：Mac 取 .app 外壳，其余取 exe 所在的文件夹（Windows 路径在别的系统上也按反斜杠拆）
function programDir(execPath) {
  const p = String(execPath || '');
  if (!p) return '未知';
  const app = p.match(/^(.*?\.app)(?:[\\/]|$)/i);
  if (app) return app[1];
  const win = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.includes('\\');
  return (win ? path.win32 : path.posix).dirname(p);
}

// 弹窗路径的出错重启只带 --crash-history=<时间,...>（没有 --crashed-at），所以看最新一次出错是不是刚发生的
const CRASH_RECENT_MS = 2 * 60 * 1000;

function recentCrash(args, now) {
  const arg = args.find((a) => a.startsWith('--crash-history='));
  if (!arg) return false;
  const times = arg.slice('--crash-history='.length).split(',').map(Number).filter(Number.isFinite);
  if (!times.length) return false;
  const age = now - Math.max(...times);
  return age >= 0 && age <= CRASH_RECENT_MS;
}

// 打开方式，几种同时有时按这个顺序取第一个。--updated 只是安装程序带的一次性记号，重启时会去掉（main.js、datadir.js），
// 排在后面是防它漏网。Mac 上开机自动打开没有参数，记成手动
function launchMode(argv, now = Date.now()) {
  const args = (Array.isArray(argv) ? argv : []).filter((a) => typeof a === 'string');
  if (args.some((a) => a.startsWith('--crashed-at=')) || recentCrash(args, now)) return '出错重启';
  if (args.some((a) => a === '--move-data' || a.startsWith('--move-data='))) return '换数据位置后';
  if (args.includes('--updated')) return '更新后';
  if (args.includes('--hidden')) return '后台（开机或重启）';
  return '手动';
}

function startLine({ version, electron, chrome, platform, arch, execPath, argv, now = Date.now() }) {
  return `WAswitch ${version} 启动，Electron ${electron}，Chrome ${chrome}，${platform} ${arch}，程序 ${programDir(execPath)}，打开方式 ${launchMode(argv, now)}`;
}

module.exports = { startLine, programDir, launchMode };
