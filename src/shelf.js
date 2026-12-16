// 常用资料：「文档/WAswitch 资料」文件夹里的文件列在顶栏下面，拖进聊天就能发。
// 只看文件夹第一层，不进子文件夹；软链接、隐藏文件、Office 临时文件、系统文件和可执行文件不列。
// 这里不直接 require('electron')：图标、拖动、打开文件夹都由 main.js 传进来，纯逻辑能用 node 直接测。
const fs = require('fs');
const path = require('path');
const { DANGEROUS_EXTS, isDangerousFileName } = require('./downloads');

const FOLDER_NAME = 'WAswitch 资料';
const MAX_FILES = 200;
const MAX_NAME = 255;
const ICON_JOBS = 8; // 同时取图标的个数
const SYSTEM_NAMES = new Set(['desktop.ini', 'thumbs.db']);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function folderPath(documentsDir) {
  return path.join(documentsDir, FOLDER_NAME);
}

// 名字本身合不合格：一段文件名，没有任何分隔符（/ 和 \ 在所有系统上都不认），不是 . 或 ..
// Windows 上不认冒号：`a.pdf:x` 是同一个文件的另一个数据流（`evil.exe::$DATA` 就是 evil.exe），正常的 Windows 文件名也不会有冒号。
// Mac 上 Finder 里写的「/」在盘上就是冒号（「Quote 12/2026.pdf」是 `Quote 12:2026.pdf`），Mac、Linux 都照常认
function validName(name, platform = process.platform) {
  if (typeof name !== 'string' || !name || name.length > MAX_NAME || name.includes('\0')) return false;
  if (platform === 'win32' && name.includes(':')) return false;
  if (name === '.' || name === '..') return false;
  return path.basename(name) === name && path.posix.basename(name) === name && path.win32.basename(name) === name;
}

// 不列出来的名字
function skipName(name, platform = process.platform) {
  if (!validName(name, platform)) return true;
  if (name.startsWith('.') || name.startsWith('~$')) return true;
  if (SYSTEM_NAMES.has(name.toLowerCase())) return true;
  if (DANGEROUS_EXTS.has(path.extname(name).toLowerCase())) return true;
  return isDangerousFileName(name);
}

// 列文件：[{ name, mtimeMs }]，按名字排（不分大小写，数字按大小），最多 MAX_FILES 个。
// 文件夹不存在时抛 ENOENT，别的错照样抛，由调用方区分。
async function list(dir, fsImpl = fs, platform = process.platform) {
  const names = (await fsImpl.promises.readdir(dir)).filter((n) => !skipName(n, platform)).sort(collator.compare);
  const out = [];
  for (const name of names) {
    if (out.length >= MAX_FILES) break;
    let st;
    try {
      st = await fsImpl.promises.lstat(path.join(dir, name));
    } catch {
      continue; // 列的时候刚被删掉
    }
    if (st.isFile()) out.push({ name, mtimeMs: st.mtimeMs });
  }
  return out;
}

// Windows、Mac 的文件名不分大小写（Mac 上还可能是另一种 Unicode 写法）；别的系统一个字都不能差
function sameName(a, b, platform) {
  if (platform === 'win32' || platform === 'darwin') return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
  return a === b;
}

// 名字换成文件夹里真实文件的绝对路径；不合格返回 null。
// 防软链和 .. 逃逸，做法同 downloads.js 的 isWithinDownloadDir：lstat 是普通文件，真实路径的上一级就是文件夹的真实路径。
// 真实文件的名字也要过一遍：Windows 的 8.3 短名（`SETUP~1.EXE`、`SECRET~1`）会指到列表里藏起来的文件，
// 所以真名本身不能是要藏的，而且要和界面给的名字一样（Windows、Mac 不分大小写）。
function resolve(dir, name, fsImpl = fs, platform = process.platform) {
  if (typeof dir !== 'string' || !dir || skipName(name, platform)) return null;
  const file = path.join(dir, name);
  const realpath = fsImpl.realpathSync.native || fsImpl.realpathSync;
  try {
    if (!fsImpl.lstatSync(file).isFile()) return null;
    const realDir = realpath(dir);
    const realFile = realpath(file);
    if (path.dirname(realFile) !== realDir) return null;
    const realName = path.basename(realFile);
    if (skipName(realName, platform) || !sameName(realName, name, platform)) return null;
    const rel = path.relative(realDir, realFile);
    if (!rel || rel !== path.basename(realFile)) return null;
    return realFile;
  } catch {
    return null;
  }
}

const usable = (img) => Boolean(img && typeof img.isEmpty === 'function' && !img.isEmpty());

// 图标缓存：按名字 + 修改时间存，列文件时填好，拖动时同步取。空图标会让 startDrag 什么都不做，所以拿不到就用兜底图标。
function createIconCache({ getFileIcon, fallbackIcon }) {
  if (!usable(fallbackIcon)) throw new Error('shelf: fallbackIcon must be a non-empty image');
  const cache = new Map(); // name -> { mtimeMs, icon }
  async function fetchOne(file) {
    if (typeof getFileIcon !== 'function') return null;
    try {
      const img = await getFileIcon(file);
      return usable(img) ? img : null;
    } catch {
      return null;
    }
  }
  // files: list() 的结果；不在列表里的名字从缓存里去掉
  async function fill(dir, files) {
    const keep = new Set(files.map((f) => f.name));
    for (const name of cache.keys()) if (!keep.has(name)) cache.delete(name);
    const todo = files.filter((f) => !cache.has(f.name) || cache.get(f.name).mtimeMs !== f.mtimeMs);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const f = todo[next++];
        const icon = await fetchOne(path.join(dir, f.name));
        cache.set(f.name, { mtimeMs: f.mtimeMs, icon: icon || null });
      }
    };
    await Promise.all(Array.from({ length: Math.min(ICON_JOBS, todo.length) }, worker));
  }
  function get(name, mtimeMs) {
    const hit = cache.get(name);
    if (hit && hit.mtimeMs === mtimeMs && usable(hit.icon)) return hit.icon;
    return fallbackIcon;
  }
  return { fill, get, size: () => cache.size };
}

// 给 main.js 注册 IPC 用的几个处理函数。sender 是 IPC 事件的 e.sender。
// guards：locked() 隐私锁着、page() 当前页面、shelfOpen() 资料条开着、isShellSender(sender) 是不是主壳的页面。
// 所有处理函数都要求 isShellSender 且没锁；drag 另外要求 page() === 'account' 且资料条开着。
function createShelf({ dir, fs: fsImpl = fs, getFileIcon, fallbackIcon, startDrag, showItemInFolder, openPath, guards = {} }) {
  if (typeof dir !== 'string' || !dir) throw new Error('shelf: dir is required');
  const icons = createIconCache({ getFileIcon, fallbackIcon });
  const g = {
    locked: guards.locked || (() => true),
    page: guards.page || (() => ''),
    shelfOpen: guards.shelfOpen || (() => false),
    isShellSender: guards.isShellSender || (() => false),
  };
  let dragging = false;
  const allowed = (sender) => Boolean(g.isShellSender(sender)) && !g.locked();
  const mkdir = () => fsImpl.promises.mkdir(dir, { recursive: true });

  // opts.create：第一次打开资料条时把文件夹建出来；窗口拿到焦点时刷新不建
  async function listFiles(sender, opts = {}) {
    if (!allowed(sender)) return { ok: false, reason: 'denied' };
    try {
      if (opts.create) await mkdir();
      const files = await list(dir, fsImpl);
      await icons.fill(dir, files);
      return { ok: true, files: files.map((f) => ({ name: f.name })) };
    } catch (e) {
      if (e && e.code === 'ENOENT' && !opts.create) return { ok: true, files: [] };
      return { ok: false, reason: 'unusable' };
    }
  }

  // 同步：startDrag 要在 dragstart 这次 IPC 里马上调
  function drag(sender, name) {
    if (dragging) return { ok: false, reason: 'busy' };
    if (!allowed(sender) || g.page() !== 'account' || !g.shelfOpen()) return { ok: false, reason: 'denied' };
    const file = resolve(dir, name, fsImpl);
    if (!file) return { ok: false, reason: 'invalid' };
    let mtimeMs = null;
    try {
      mtimeMs = fsImpl.lstatSync(path.join(dir, name)).mtimeMs;
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    const icon = icons.get(name, mtimeMs);
    dragging = true;
    try {
      startDrag({ file, icon }, sender); // 放下以后才返回，期间别的 IPC 照常处理
    } finally {
      dragging = false;
    }
    return { ok: true };
  }

  function reveal(sender, name) {
    if (!allowed(sender)) return { ok: false, reason: 'denied' };
    const file = resolve(dir, name, fsImpl);
    if (!file) return { ok: false, reason: 'invalid' };
    showItemInFolder(file);
    return { ok: true };
  }

  async function openDir(sender) {
    if (!allowed(sender)) return { ok: false, reason: 'denied' };
    try {
      await mkdir();
      const err = await openPath(dir); // shell.openPath：成功返回空字符串
      return err ? { ok: false, reason: 'unusable' } : { ok: true };
    } catch {
      return { ok: false, reason: 'unusable' };
    }
  }

  return { dir, list: listFiles, drag, reveal, openDir, iconFor: (name, mtimeMs) => icons.get(name, mtimeMs) };
}

module.exports = { FOLDER_NAME, MAX_FILES, MAX_NAME, folderPath, validName, skipName, sameName, list, resolve, createIconCache, createShelf };
