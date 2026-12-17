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

// 打开方式，几种同时有时按这个顺序取第一个
function launchMode(argv) {
  const args = (Array.isArray(argv) ? argv : []).filter((a) => typeof a === 'string');
  if (args.includes('--updated')) return '更新后';
  if (args.some((a) => a.startsWith('--crashed-at='))) return '出错重启';
  if (args.some((a) => a === '--move-data' || a.startsWith('--move-data='))) return '换数据位置后';
  if (args.includes('--hidden')) return '后台（开机或重启）';
  return '手动';
}

function startLine({ version, electron, chrome, platform, arch, execPath, argv }) {
  return `WAswitch ${version} 启动，Electron ${electron}，Chrome ${chrome}，${platform} ${arch}，程序 ${programDir(execPath)}，打开方式 ${launchMode(argv)}`;
}

module.exports = { startLine, programDir, launchMode };
