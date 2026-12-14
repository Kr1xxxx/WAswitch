// 下载：每个号存到自己的文件夹，位置固定，不能改。
// 位置：系统“下载”文件夹/WAswitch/<账号名>。两个号同名时，文件夹名后面加上账号编号。
// 文件夹写不进去时，退回系统的“另存为”对话框。下载完不会自动打开文件。
// 0.5.8 起去掉了“下载文件夹”选项：之前改过文件夹的号也回到这个默认位置。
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

// downloadsPath()：系统“下载”文件夹；getAccounts()：全部账号；findAcc(id)：按编号找号；onDone({ accountId, fileName, savePath })：完成通知
function createDownloads({ downloadsPath, getAccounts, findAcc, onDone, warn = console.warn }) {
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
  function isWithinDownloadDir(acc, filePath) {
    if (!acc || typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return false;
    const baseDir = path.resolve(downloadDirOf(acc));
    const target = path.resolve(filePath);
    const isEscaped = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const rel = path.relative(baseDir, target);
    if (!rel || isEscaped(rel)) return false;
    try {
      if (!fs.existsSync(baseDir)) return true;
      const realBase = fs.realpathSync(baseDir);
      // 检查目标本身是否为悬空符号链接
      try {
        const lst = fs.lstatSync(target);
        if (lst.isSymbolicLink() && !fs.existsSync(target)) return false;
      } catch (e) {
        if (!e || e.code !== 'ENOENT') return false;
      }
      if (fs.existsSync(target)) {
        const realTarget = fs.realpathSync(target);
        const realRel = path.relative(realBase, realTarget);
        if (!realRel || isEscaped(realRel)) return false;
        return true;
      }
      // 目标尚不存在时，向上找到最近已存在祖先目录校验真实路径，防目录软链逃逸
      let probe = path.dirname(target);
      while (probe && probe !== path.dirname(probe) && !fs.existsSync(probe)) {
        probe = path.dirname(probe);
      }
      if (!probe || !fs.existsSync(probe)) return false;
      const realProbe = fs.realpathSync(probe);
      const probeRel = path.relative(realBase, realProbe);
      if (probeRel && isEscaped(probeRel)) return false;
    } catch {
      return false;
    }
    return true;
  }
  const active = new Map(); // id -> 正在下载的文件数，下载中的账号不做内存回收
  const hooked = new WeakSet(); // 每个 session 只挂一次（视图重建时 session 不变）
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
      item.once('done', (_ev, state) => {
        reserved.delete(target);
        const doneState = typeof item.getState === 'function' ? item.getState() : state;
        if (doneState === 'completed' && typeof onDone === 'function') {
          onDone({ accountId: id, fileName: path.basename(target), savePath: target });
        }
      });
    });
  }
  return { setup, downloadDirOf, isWithinDownloadDir, isDownloading: (id) => active.has(id) };
}

module.exports = { createDownloads, safeName, safeFileName, isDangerousFileName, DANGEROUS_EXTS };
