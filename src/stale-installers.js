// 桌面、下载文件夹里比正在运行的这一版旧的 WAswitch 安装包
// 以前手发的旧安装包放在桌面上，有人把它当成软件双击，每次都把旧版装回来，软件再自动更新，来回循环。
// 软件启动一会儿后把这些旧安装包移到回收站（能从回收站还原，所以不问，见 AGENTS.md 第 8 节）。
// 只看文件夹最上一层，只认 WAswitch-Setup-x.y.z.exe（浏览器重复下载的「 (1)」也认），同版和新版不动。
const fs = require('fs');
const path = require('path');

const INSTALLER_RE = /^waswitch-setup-(\d+)\.(\d+)\.(\d+)(?: \(\d+\))?\.exe$/i;

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

function isStaleInstaller(fileName, currentVersion) {
  const m = INSTALLER_RE.exec(String(fileName || ''));
  const cur = parseVersion(currentVersion);
  if (!m || !cur) return false;
  return compare([Number(m[1]), Number(m[2]), Number(m[3])], cur) < 0;
}

// 返回各文件夹里旧安装包的完整路径（只要普通文件）；文件夹打不开就跳过
async function findStale(dirs, currentVersion, fsImpl = fs.promises) {
  const out = [];
  for (const dir of dirs || []) {
    if (!dir) continue;
    let names;
    try { names = await fsImpl.readdir(dir); } catch { continue; }
    for (const name of names) {
      if (!isStaleInstaller(name, currentVersion)) continue;
      const full = path.join(dir, name);
      try {
        if ((await fsImpl.lstat(full)).isFile()) out.push(full);
      } catch { /* 刚被删了 */ }
    }
  }
  return out;
}

// 找到的移到回收站（trash 由调用方给，main.js 里是 shell.trashItem），日志只写文件名，不写带用户名的路径
async function sweep({ dirs, version, trash, log = console.log, warn = console.warn, fsImpl } = {}) {
  const files = await findStale(dirs, version, fsImpl);
  let moved = 0;
  for (const file of files) {
    const name = path.basename(file);
    try {
      await trash(file);
      moved += 1;
      log(`旧安装包已移到回收站：${name}`);
    } catch (e) {
      const why = String(e && e.message ? e.message : e).split(file).join(name).split(path.dirname(file)).join('…');
      warn(`旧安装包没移走：${name}（${why}）`);
    }
  }
  return moved;
}

module.exports = { isStaleInstaller, findStale, sweep };
