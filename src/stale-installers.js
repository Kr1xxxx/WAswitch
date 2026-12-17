// 用过的 WAswitch 安装包：装完自动移到回收站
// 以前手发的旧安装包放在桌面上，有人把它当成软件双击，每次都把旧版装回来，软件再自动更新，来回循环。
// 软件启动一会儿后：
// 1. 安装包手动安装时在安装目录写了 installed-from.txt（安装包的完整路径，build/installer.nsh）：读出来、删掉这个 txt，
//    把那个安装包移到回收站；
// 2. 再看桌面、下载文件夹最上一层，把不比这一版新的安装包也移到回收站。
// 能从回收站还原，所以不问（AGENTS.md 第 8 节）。只认 WAswitch-Setup-x.y.z.exe（浏览器重复下载的「 (1)」「(1)」也认），
// 版本比正在运行的新的不动；名字对不上的一律不动（txt 被改过也不会误删别的文件）。
const fs = require('fs');
const path = require('path');

const INSTALLER_RE = /^waswitch-setup-(\d+)\.(\d+)\.(\d+)(?: ?\(\d+\))?\.exe$/i;
const INSTALLED_FROM = 'installed-from.txt';
const MAX_TXT_BYTES = 4096;

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

// 是安装包、而且版本不比正在运行的新（同版也算：已经装好了，留着只会被再点一次）
function isStaleInstaller(fileName, currentVersion) {
  const m = INSTALLER_RE.exec(String(fileName || ''));
  const cur = parseVersion(currentVersion);
  if (!m || !cur) return false;
  return compare([Number(m[1]), Number(m[2]), Number(m[3])], cur) <= 0;
}

// Windows 路径和 / 路径都取最后一段
const baseName = (p) => String(p || '').split(/[\\/]/).pop();
// Windows 上路径不分大小写，比较用
const samePathKey = (p) => path.resolve(String(p)).toLowerCase();

// installed-from.txt 的内容：UTF-16LE 带 BOM（NSIS 写的），也认 UTF-8；只取第一行。读不出路径就返回 null
function parseInstalledFrom(buf) {
  if (!buf || !buf.length || buf.length > MAX_TXT_BYTES) return null;
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) text = buf.subarray(3).toString('utf8');
  else if (buf.length >= 2 && buf[1] === 0 && buf[0] !== 0) text = buf.toString('utf16le'); // 没写 BOM 的 UTF-16LE
  else text = buf.toString('utf8');
  const line = text.replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
  if (!line || /[\u0000-\u001f\uFFFD]/.test(line)) return null;
  if (/^[\\/]{2}/.test(line)) return null; // 网络共享（\\nas\…、//nas/…）和 \\?\ 一律不认
  if (!path.win32.isAbsolute(line) && !path.posix.isAbsolute(line)) return null;
  return line;
}

// target 在 home 文件夹里面（不分大小写；按「home + 分隔符」比，C:\Users\al 不算包含 C:\Users\alice 里的文件）
function isInside(target, home, p = path) {
  if (!target || !home) return false;
  const t = p.resolve(String(target)).toLowerCase();
  const h = p.resolve(String(home)).toLowerCase();
  const prefix = h.endsWith(p.sep) ? h : h + p.sep;
  return t.length > prefix.length && t.startsWith(prefix);
}

async function isRegularFile(p, fsImpl) {
  try { return (await fsImpl.lstat(p)).isFile(); } catch { return false; }
}

// 返回各文件夹里旧安装包的完整路径（只要普通文件，链接不算）；文件夹打不开就跳过；
// 同一个文件夹只看一次（下载文件夹可能被改到桌面）
async function findStale(dirs, currentVersion, fsImpl = fs.promises) {
  const out = [];
  const seen = new Set();
  for (const dir of dirs || []) {
    if (!dir || seen.has(samePathKey(dir))) continue;
    seen.add(samePathKey(dir));
    let names;
    try { names = await fsImpl.readdir(dir); } catch { continue; }
    for (const name of names) {
      if (!isStaleInstaller(name, currentVersion)) continue;
      const full = path.join(dir, name);
      if (await isRegularFile(full, fsImpl)) out.push(full);
    }
  }
  return out;
}

// 读 installed-from.txt 并删掉它（这个文件是我们自己的）；没有或读不了就返回 null，不报
async function takeInstalledFrom(file, fsImpl = fs.promises) {
  if (!file) return null;
  let buf;
  try { buf = await fsImpl.readFile(file); } catch { return null; }
  try { await fsImpl.rm(file, { force: true }); } catch { /* 删不掉下次再读一遍，安装包那时已经不在了 */ }
  return parseInstalledFrom(buf);
}

// 先处理 installed-from.txt 指的安装包（只在用户自己的文件夹 home 里面才动：
// 网络共享、别的盘上的那份可能是公用的），再扫桌面和下载。trash 由调用方给（main.js 里是 shell.trashItem）。
// 日志只写文件名，不写带用户名的路径。返回移走了几个。
async function sweep({ dirs, version, trash, installedFrom, home, log = console.log, warn = console.warn, fsImpl = fs.promises } = {}) {
  const done = new Set();
  let moved = 0;
  const move = async (file, okText) => {
    const name = baseName(file);
    done.add(samePathKey(file));
    try {
      await trash(file);
      moved += 1;
      log(`${okText}${name}`);
    } catch (e) {
      const why = String(e && e.message ? e.message : e).split(file).join(name).split(path.dirname(file)).join('…');
      warn(`安装包没移走：${name}（${why}）`);
    }
  };
  const from = await takeInstalledFrom(installedFrom, fsImpl);
  if (from && isInside(from, home) && isStaleInstaller(baseName(from), version) && await isRegularFile(from, fsImpl)) {
    await move(from, '安装包已移到回收站：');
  }
  for (const file of await findStale(dirs, version, fsImpl)) {
    if (done.has(samePathKey(file))) continue;
    await move(file, '旧安装包已移到回收站：');
  }
  return moved;
}

module.exports = { isStaleInstaller, parseInstalledFrom, takeInstalledFrom, isInside, findStale, sweep, INSTALLED_FROM };
