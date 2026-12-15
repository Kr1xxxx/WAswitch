// 下载：每个号存到自己的文件夹，位置固定，不能改。
// 位置：系统“下载”文件夹/WAswitch/<账号名>。两个号同名时，文件夹名后面加上账号编号。
// 文件夹写不进去时，退回系统的“另存为”对话框。下载完不会自动打开文件。
// 0.5.8 起去掉了“下载文件夹”选项：之前改过文件夹的号也回到这个默认位置。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
// 高风险可执行/脚本/快捷方式扩展名：不静默落盘，统一退回系统“另存为”由用户显式确认
const DANGEROUS_EXTS = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.js', '.hta',
  '.scr', '.lnk', '.scf', '.url', '.library-ms', '.reg', '.pkg', '.command',
]);
function isDangerousFileName(name) {
  const cleaned = cleanName(name);
  if (!cleaned) return false;
  const rawExt = path.extname(cleaned).toLowerCase();
  if (DANGEROUS_EXTS.has(rawExt)) return true;
  const safe = safeFileName(name, '');
  return DANGEROUS_EXTS.has(path.extname(safe).toLowerCase());
}
function cleanName(name) {
  const n = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').trim();
  return n.replace(/[. ]+$/, ''); // Windows 不允许结尾是点或空格
}
function safeName(name, fallback) {
  let n = cleanName(name);
  if (WIN_RESERVED.test(n)) n = `_${n}`;
  n = n.slice(0, 80).replace(/[. ]+$/, '');
  return n || fallback;
}
// 文件名：太长时只截掉名字部分，扩展名要留着（没有扩展名 Windows 打不开）。
// 扩展名只认 1 到 10 个字母或数字；别的情况当没有扩展名，整体照 safeName 截到 80 个字。
function safeFileName(name, fallback) {
  let n = cleanName(name);
  if (WIN_RESERVED.test(n)) n = `_${n}`;
  let ext = path.extname(n);
  if (!/^\.[A-Za-z0-9]{1,10}$/.test(ext)) ext = '';
  let stem = n.slice(0, n.length - ext.length);
  if (stem.length + ext.length > 80) stem = stem.slice(0, 80 - ext.length).replace(/[. ]+$/, '');
  return stem ? stem + ext : fallback;
}

// downloadsPath()：系统“下载”文件夹；getAccounts()：全部账号；findAcc(id)：按编号找号；
// onStart({ downloadId, accountId, fileName, savePath }) / onDone({ downloadId, accountId, fileName, savePath }) / onFail({ downloadId, accountId, fileName, state })
function createDownloads({ downloadsPath, getAccounts, findAcc, onStart, onDone, onFail, warn = console.warn }) {
  function downloadDirOf(acc) {
    const list = getAccounts();
    const baseOf = (a) => safeName(a.name, `account-${safeName(a.id, 'x')}`);
    const idOf = (a) => safeName(a.id, 'x');
    const names = new Map();
    for (const a of list) names.set(a, baseOf(a));
    if (!names.has(acc)) names.set(acc, baseOf(acc));
    // 不区分大小写判重并做不动点迭代，彻底闭环解决连字符后缀撞车（如 Anna / anna / Anna-1）
    for (let round = 0; round < list.length + 2; round += 1) {
      const groups = new Map();
      for (const [a, name] of names) {
        const k = name.toLowerCase();
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(a);
      }
      let changed = false;
      for (const grp of groups.values()) {
        if (grp.length < 2) continue;
        for (const a of grp) {
          const cur = names.get(a);
          const next = `${cur}-${idOf(a)}`;
          if (next !== cur) { names.set(a, next); changed = true; }
        }
      }
      if (!changed) break;
    }
    return path.join(downloadsPath(), 'WAswitch', names.get(acc));
  }
  const reserved = new Set(); // 正在下载的目标路径，同时下两个同名文件不会撞
  function uniquePath(dir, filename) {
    const ext = path.extname(filename);
    const stem = filename.slice(0, filename.length - ext.length) || 'file';
    for (let i = 0; i < 1000; i += 1) {
      const p = path.join(dir, i ? `${stem} (${i})${ext}` : `${stem}${ext}`);
      if (!reserved.has(p) && !fs.existsSync(p)) return p;
    }
    return null;
  }
  const isEscaped = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  function isWithinDownloadDir(acc, filePath) {
    if (!acc || typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return false;
    const baseDir = path.resolve(downloadDirOf(acc));
    const target = path.resolve(filePath);
    const realpath = fs.realpathSync.native || fs.realpathSync;
    try {
      if (!fs.existsSync(baseDir)) {
        const rel = path.relative(baseDir, target);
        return Boolean(rel && !isEscaped(rel));
      }
      const realBase = realpath(baseDir);
      // 检查目标本身是否为悬空符号链接
      try {
        const lst = fs.lstatSync(target);
        if (lst.isSymbolicLink() && !fs.existsSync(target)) return false;
      } catch (e) {
        if (!e || e.code !== 'ENOENT') return false;
      }
      if (fs.existsSync(target)) {
        const realTarget = realpath(target);
        const realRel = path.relative(realBase, realTarget);
        return Boolean(realRel && !isEscaped(realRel));
      }
      // 目标尚不存在时，向上找到最近已存在祖先目录做真实路径归一化，兼顾防软链逃逸与大小写不敏感卷目录重命名
      const missingParts = [];
      let probe = target;
      while (probe && probe !== path.dirname(probe) && !fs.existsSync(probe)) {
        missingParts.unshift(path.basename(probe));
        probe = path.dirname(probe);
      }
      if (!probe || !fs.existsSync(probe)) return false;
      const realProbe = realpath(probe);
      const resolvedTarget = path.join(realProbe, ...missingParts);
      const realRel = path.relative(realBase, resolvedTarget);
      return Boolean(realRel && !isEscaped(realRel));
    } catch {
      return false;
    }
  }
  function resolveSafeSourceFile(acc, filePath) {
    if (!acc || typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
      return { ok: false, reason: 'invalid' };
    }
    if (!isWithinDownloadDir(acc, filePath)) return { ok: false, reason: 'invalid' };
    const realpath = fs.realpathSync.native || fs.realpathSync;
    let realBase;
    try {
      realBase = realpath(downloadDirOf(acc));
    } catch (e) {
      return { ok: false, reason: e && e.code === 'ENOENT' ? 'missing' : 'invalid' };
    }
    let realSrc;
    try {
      realSrc = realpath(filePath);
    } catch (e) {
      return { ok: false, reason: e && e.code === 'ENOENT' ? 'missing' : 'invalid' };
    }
    const realRel = path.relative(realBase, realSrc);
    if (!realRel || isEscaped(realRel)) return { ok: false, reason: 'invalid' };
    let stat;
    try {
      stat = fs.statSync(realSrc);
    } catch (e) {
      return { ok: false, reason: e && e.code === 'ENOENT' ? 'missing' : 'invalid' };
    }
    if (!stat.isFile()) return { ok: false, reason: 'invalid' };
    return { ok: true, realSrc, realBase, stat };
  }
  const active = new Map(); // id -> 正在下载的文件数，下载中的账号不做内存回收
  const hooked = new WeakSet(); // 每个 session 只挂一次（视图重建时 session 不变）
  let nextDownloadId = 0;
  function setup(acc, ses) {
    if (hooked.has(ses)) return;
    hooked.add(ses);
    const id = acc.id;
    ses.on('will-download', (_e, item) => {
      const cur = findAcc(id);
      if (!cur) return;
      active.set(id, (active.get(id) || 0) + 1);
      item.once('done', () => {
        const n = (active.get(id) || 1) - 1;
        if (n > 0) active.set(id, n); else active.delete(id);
      });
      const rawName = path.basename(item.getFilename() || '');
      if (isDangerousFileName(rawName)) return; // 危险扩展名不设路径，退回系统“另存为”对话框
      const dir = downloadDirOf(cur);
      let target = null;
      try {
        fs.mkdirSync(dir, { recursive: true });
        if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
        fs.accessSync(dir, fs.constants.W_OK);
        target = uniquePath(dir, safeFileName(rawName, 'download'));
      } catch (e) {
        warn(`账号 ${id} 的下载文件夹不可写（${e.code || e.message}），改用另存为对话框`);
      }
      if (!target) return; // 不设路径：Electron 会弹系统的“另存为”对话框
      reserved.add(target);
      item.setSavePath(target);
      const downloadId = ++nextDownloadId;
      const fileName = path.basename(target);
      if (typeof onStart === 'function') {
        onStart({ downloadId, accountId: id, fileName, savePath: target });
      }
      item.once('done', (_ev, state) => {
        reserved.delete(target);
        const doneState = typeof item.getState === 'function' ? item.getState() : state;
        if (doneState === 'completed') {
          if (typeof onDone === 'function') onDone({ downloadId, accountId: id, fileName, savePath: target });
        } else if (typeof onFail === 'function') {
          const failState = doneState === 'cancelled' ? 'cancelled' : (doneState || 'interrupted');
          onFail({ downloadId, accountId: id, fileName, state: failState });
        }
      });
    });
  }
  return { setup, downloadDirOf, isWithinDownloadDir, resolveSafeSourceFile, isDownloading: (id) => active.has(id) };
}

function createSavedTokenStore({ max = 20 } = {}) {
  const limit = Math.max(1, Number(max) || 20);
  const store = new Map();
  function issue({ accountId, destPath }) {
    const token = crypto.randomBytes(16).toString('hex');
    if (store.size >= limit) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    store.set(token, { accountId: String(accountId), destPath: String(destPath) });
    return token;
  }
  function get(token) {
    if (typeof token !== 'string' || !token) return null;
    return store.get(token) || null;
  }
  function clear() {
    store.clear();
  }
  return { issue, get, clear, size: () => store.size };
}

function resolveComparablePath(filePath) {
  const resolved = path.resolve(filePath);
  const realpath = fs.realpathSync.native || fs.realpathSync;
  try {
    return realpath(resolved);
  } catch {
    try {
      const realParent = realpath(path.dirname(resolved));
      return path.join(realParent, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function isSameFile(realSrc, srcStat, destPath) {
  const comp = resolveComparablePath(destPath);
  if (comp === realSrc) return true;
  try {
    const dstStat = fs.statSync(comp);
    if (srcStat && dstStat && dstStat.dev === srcStat.dev && dstStat.ino === srcStat.ino && dstStat.ino !== 0) {
      return true;
    }
  } catch { /* 目标尚未存在 */ }
  return false;
}

function createDownloadSaveActions({
  downloads,
  savedTokens,
  isLocked,
  isWinAlive,
  getWin,
  findAcc,
  isParked,
  getDefaultDir,
  showSaveDialog,
  showItemInFolder,
  onSaved,
}) {
  let saving = false;

  async function saveAs(data) {
    if (saving) return { ok: false, reason: 'busy' };
    if (isLocked()) return { ok: false, reason: 'locked' };
    if (!isWinAlive()) return { ok: false, reason: 'unavailable' };
    const { accountId, savePath } = data && typeof data === 'object' ? data : {};
    const acc = findAcc(accountId);
    if (!acc || isParked(acc)) return { ok: false, reason: 'account' };

    const src = downloads.resolveSafeSourceFile(acc, savePath);
    if (!src.ok) return src;

    saving = true;
    let tmpDest = null;
    try {
      const defaultDir = getDefaultDir(src.realSrc);
      let dialogRes;
      try {
        dialogRes = await showSaveDialog(getWin(), {
          title: '另存为',
          defaultPath: path.join(defaultDir, path.basename(src.realSrc)),
        });
      } catch {
        return { ok: false, reason: 'error' };
      }
      if (!dialogRes || dialogRes.canceled || typeof dialogRes.filePath !== 'string' || !dialogRes.filePath.trim()) {
        return { ok: false, canceled: true };
      }

      // 对话框返回后再次复核锁屏、窗口存活、账号与源文件状态
      if (isLocked()) return { ok: false, reason: 'locked' };
      if (!isWinAlive()) return { ok: false, reason: 'unavailable' };
      const accNow = findAcc(accountId);
      if (!accNow || isParked(accNow)) return { ok: false, reason: 'account' };
      const srcNow = downloads.resolveSafeSourceFile(accNow, savePath);
      if (!srcNow.ok) return srcNow;

      const dest = path.resolve(dialogRes.filePath);
      let finalDest;
      if (isSameFile(srcNow.realSrc, srcNow.stat, dest)) {
        finalDest = srcNow.realSrc;
      } else {
        tmpDest = path.join(path.dirname(dest), `.waswitch-save-${crypto.randomBytes(8).toString('hex')}.tmp`);
        try {
          await fs.promises.copyFile(srcNow.realSrc, tmpDest, fs.constants.COPYFILE_EXCL);
        } catch (e) {
          if (e && e.code === 'ENOENT' && !fs.existsSync(srcNow.realSrc)) {
            return { ok: false, reason: 'missing' };
          }
          return { ok: false, reason: 'error' };
        }

        // 拷贝完成后、原子 rename 前严格复核锁屏/窗活/账号，拦截时由 finally 删 tmpDest 零泄露
        if (isLocked()) return { ok: false, reason: 'locked' };
        if (!isWinAlive()) return { ok: false, reason: 'unavailable' };
        const accBeforeRename = findAcc(accountId);
        if (!accBeforeRename || isParked(accBeforeRename)) return { ok: false, reason: 'account' };

        try {
          await fs.promises.rename(tmpDest, dest);
          tmpDest = null;
          finalDest = resolveComparablePath(dest);
        } catch {
          return { ok: false, reason: 'error' };
        }
      }

      // 落盘后再复核一次，避免 rename 瞬间触发锁屏/窗毁/停号后残留 token
      if (isLocked()) return { ok: false, reason: 'locked' };
      if (!isWinAlive()) return { ok: false, reason: 'unavailable' };
      const accAfter = findAcc(accountId);
      if (!accAfter || isParked(accAfter)) return { ok: false, reason: 'account' };

      const savedToken = savedTokens.issue({ accountId: accAfter.id, destPath: finalDest });
      const fileName = path.basename(finalDest);
      if (typeof onSaved === 'function') {
        onSaved({ accountId: accAfter.id, fileName, savedToken });
      }
      return { ok: true, fileName, savedToken };
    } finally {
      if (tmpDest) {
        try { await fs.promises.unlink(tmpDest); } catch { /* 忽略 ENOENT */ }
      }
      saving = false;
    }
  }

  function openSaved(data) {
    if (isLocked()) return { ok: false, reason: 'locked' };
    const savedToken = data && typeof data === 'object' ? data.savedToken : '';
    const entry = savedTokens.get(savedToken);
    if (!entry) return { ok: false, reason: 'invalid' };
    const acc = findAcc(entry.accountId);
    if (!acc || isParked(acc)) return { ok: false, reason: 'account' };
    try {
      const st = fs.statSync(entry.destPath);
      if (!st.isFile()) return { ok: false, reason: 'missing' };
    } catch {
      return { ok: false, reason: 'missing' };
    }
    showItemInFolder(entry.destPath);
    return { ok: true };
  }

  return { saveAs, openSaved };
}

module.exports = {
  createDownloads,
  createSavedTokenStore,
  createDownloadSaveActions,
  safeName,
  safeFileName,
  isDangerousFileName,
  DANGEROUS_EXTS,
};
