// 自动控制浏览器磁盘缓存体积并清理超标缓存与孤儿分区。
// 原则：
//   1. 只清理 HTTP Cache 与 V8 Code Cache，绝不调用 clearStorageData，绝不触碰任何登录态或聊天存储。
//   2. 未超过阈值（默认 150 MB）跳过，避免反复清空导致页面重复编译 JS。
//   3. 后台延迟单飞执行，全部异常静默吸收，绝不阻塞启动或影响主流程。
//   4. 孤儿分区清理仅处理严格匹配 wa-<数字>、位于 Partitions 真实目录内、非符号链接、
//      既不在活跃账号也不在待恢复集合、且超过安全缓冲期（默认 24 小时）的目录。
const fs = require('fs');
const path = require('path');

const DISK_CACHE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB
const CACHE_TRIM_THRESHOLD_BYTES = 150 * 1024 * 1024; // 150 MB
const CACHE_TRIM_DELAY_MS = 15 * 1000; // 15 秒
const CACHE_TRIM_FALLBACK_MS = 3 * 60 * 1000; // 3 分钟兜底
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000; // 24 小时
const CACHE_SUBDIRS = ['Cache', 'Code Cache'];
const PARTITION_DIR_RE = /^wa-(\d+)$/;

async function dirSizeBytes(dirPath, fsPromises) {
  let entries;
  try {
    entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory && entry.isDirectory()) {
      total += await dirSizeBytes(full, fsPromises);
      continue;
    }
    if (entry.isFile && entry.isFile()) {
      try {
        const st = await fsPromises.lstat(full);
        if (!st.isSymbolicLink() && Number.isFinite(st.size) && st.size > 0) total += st.size;
      } catch {
        // 单文件消失或暂时被占用，跳过
      }
    }
  }
  return total;
}

async function cacheDirsSizeBytes(baseDir, fsPromises) {
  let total = 0;
  for (const sub of CACHE_SUBDIRS) {
    total += await dirSizeBytes(path.join(baseDir, sub), fsPromises);
  }
  return total;
}

async function trimSessionCacheOnly(ses) {
  if (!ses) return false;
  if (typeof ses.clearCache === 'function') await ses.clearCache();
  if (typeof ses.clearCodeCaches === 'function') await ses.clearCodeCaches({});
  return true;
}

function isStrictChildPath(parentReal, childReal) {
  if (!parentReal || !childReal || parentReal === childReal) return false;
  if (path.dirname(childReal) !== parentReal) return false;
  const prefix = parentReal.endsWith(path.sep) ? parentReal : `${parentReal}${path.sep}`;
  return childReal.startsWith(prefix);
}

class CacheTrimmer {
  constructor(opts = {}) {
    this.userDataDir = opts.userDataDir || '';
    this.fs = opts.fs || fs;
    this.session = opts.session || null;
    this.getActiveAccountIds = typeof opts.getActiveAccountIds === 'function' ? opts.getActiveAccountIds : () => [];
    this.getWebAccountIds = typeof opts.getWebAccountIds === 'function'
      ? opts.getWebAccountIds
      : this.getActiveAccountIds;
    this.getProtectedAccountIds = typeof opts.getProtectedAccountIds === 'function' ? opts.getProtectedAccountIds : () => [];
    this.canCleanupOrphans = typeof opts.canCleanupOrphans === 'function' ? opts.canCleanupOrphans : () => true;
    this.thresholdBytes = Number.isFinite(opts.thresholdBytes) ? opts.thresholdBytes : CACHE_TRIM_THRESHOLD_BYTES;
    this.delayMs = Number.isFinite(opts.delayMs) ? opts.delayMs : CACHE_TRIM_DELAY_MS;
    this.orphanGraceMs = Number.isFinite(opts.orphanGraceMs) ? opts.orphanGraceMs : ORPHAN_GRACE_MS;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.timers = opts.timers || { setTimeout, clearTimeout };
    this.log = typeof opts.log === 'function' ? opts.log : () => {};

    this.timer = null;
    this.afterTimer = null;
    this.afterPending = false;
    this.inflight = null;
    this.stopped = false;
  }

  schedule() {
    if (this.stopped || this.timer || this.afterTimer || this.afterPending || this.inflight) return false;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      this.runOnce().catch(() => {});
    }, this.delayMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    return true;
  }

  runAfter(promise, fallbackMs = CACHE_TRIM_FALLBACK_MS) {
    if (this.stopped || this.timer || this.afterTimer || this.afterPending || this.inflight) return false;
    const waitMs = Number.isFinite(fallbackMs) && fallbackMs >= 0 ? fallbackMs : CACHE_TRIM_FALLBACK_MS;
    this.afterPending = true;
    let settled = false;
    const trigger = () => {
      if (settled) return;
      settled = true;
      this.afterPending = false;
      if (this.afterTimer) {
        this.timers.clearTimeout(this.afterTimer);
        this.afterTimer = null;
      }
      if (this.stopped) return;
      this.runOnce().catch(() => {});
    };
    this.afterTimer = this.timers.setTimeout(trigger, waitMs);
    if (this.afterTimer && typeof this.afterTimer.unref === 'function') this.afterTimer.unref();
    Promise.resolve(promise).then(trigger, trigger);
    return true;
  }

  stop() {
    this.stopped = true;
    this.afterPending = false;
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.afterTimer) {
      this.timers.clearTimeout(this.afterTimer);
      this.afterTimer = null;
    }
  }

  runOnce() {
    if (this.stopped) return Promise.resolve({ skipped: 'stopped', trimmed: [], orphansRemoved: [] });
    if (this.inflight) return this.inflight;
    this.inflight = this._execute()
      .catch(() => ({ skipped: 'error', trimmed: [], orphansRemoved: [] }))
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async _execute() {
    const result = { trimmed: [], skipped: [], orphansRemoved: [] };
    if (!this.userDataDir || !this.fs || !this.fs.promises) return result;
    const fsp = this.fs.promises;

    // 1. 先安全清理孤儿分区，避免后续扫描把僵尸目录带入
    await this._cleanupOrphanPartitions(fsp, result);
    if (this.stopped) return result;

    // 2. 检测并瘦身默认目录（userData/Cache + Code Cache）
    await this._trimTarget(
      {
        label: 'default',
        dir: this.userDataDir,
        getSession: () => this.session?.defaultSession || null,
      },
      fsp,
      result,
    );
    if (this.stopped) return result;

    // 3. 检测并瘦身每个已存在的活跃网页号分区（userData/Partitions/wa-<id>）
    const partitionsRoot = path.join(this.userDataDir, 'Partitions');
    let baseReal = null;
    try {
      baseReal = await fsp.realpath(partitionsRoot);
    } catch {
      return result;
    }

    const webIds = new Set();
    try {
      for (const raw of this.getWebAccountIds() || []) {
        const id = String(raw);
        if (/^\d+$/.test(id)) webIds.add(id);
      }
    } catch {
      // 忽略外部状态读取异常
    }

    for (const id of webIds) {
      if (this.stopped) break;
      const partName = `wa-${id}`;
      const partPath = path.join(partitionsRoot, partName);
      let st;
      try {
        st = await fsp.lstat(partPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      let partReal;
      try {
        partReal = await fsp.realpath(partPath);
      } catch {
        continue;
      }
      if (!isStrictChildPath(baseReal, partReal)) continue;
      await this._trimTarget(
        {
          label: partName,
          dir: partReal,
          getSession: () => (typeof this.session?.fromPartition === 'function'
            ? this.session.fromPartition(`persist:${partName}`)
            : null),
        },
        fsp,
        result,
      );
    }

    return result;
  }

  async _trimTarget(target, fsp, result) {
    try {
      const sizeBytes = await cacheDirsSizeBytes(target.dir, fsp);
      if (this.stopped) return;
      if (sizeBytes <= this.thresholdBytes) {
        result.skipped.push({ target: target.label, sizeBytes });
        return;
      }
      const ses = target.getSession();
      if (!ses) return;
      await trimSessionCacheOnly(ses);
      result.trimmed.push({ target: target.label, sizeBytes });
      this.log(`已自动瘦身缓存 ${target.label}（原约 ${Math.round(sizeBytes / (1024 * 1024))} MB）`);
    } catch {
      // 静默吞掉单目标异常，不影响其余目标和主流程
    }
  }

  async _cleanupOrphanPartitions(fsp, result) {
    try {
      if (!this.canCleanupOrphans()) return;
    } catch {
      return;
    }

    const partitionsRoot = path.join(this.userDataDir, 'Partitions');
    let baseReal;
    let entries;
    try {
      baseReal = await fsp.realpath(partitionsRoot);
      entries = await fsp.readdir(partitionsRoot, { withFileTypes: true });
    } catch {
      return;
    }

    const keepIds = new Set();
    try {
      for (const id of this.getActiveAccountIds() || []) keepIds.add(String(id));
    } catch {
      return;
    }
    try {
      for (const id of this.getProtectedAccountIds() || []) keepIds.add(String(id));
    } catch {
      return;
    }

    const nowMs = this.now();
    for (const entry of entries) {
      if (this.stopped) break;
      const m = entry.name.match(PARTITION_DIR_RE);
      if (!m) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;

      const id = m[1];
      if (keepIds.has(id)) continue;

      const entryPath = path.join(partitionsRoot, entry.name);
      let st;
      try {
        st = await fsp.lstat(entryPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;

      let entryReal;
      try {
        entryReal = await fsp.realpath(entryPath);
      } catch {
        continue;
      }
      if (!isStrictChildPath(baseReal, entryReal)) continue;

      if (!Number.isFinite(st.mtimeMs) || nowMs - st.mtimeMs <= this.orphanGraceMs) continue;

      try {
        await fsp.rm(entryReal, { recursive: true, force: true });
        result.orphansRemoved.push(entry.name);
        this.log(`已清理孤儿账号分区 ${entry.name}`);
      } catch {
        // 文件可能被占用，静默跳过
      }
    }
  }
}

module.exports = {
  CacheTrimmer,
  DISK_CACHE_SIZE_BYTES,
  CACHE_TRIM_THRESHOLD_BYTES,
  CACHE_TRIM_DELAY_MS,
  CACHE_TRIM_FALLBACK_MS,
  ORPHAN_GRACE_MS,
  CACHE_SUBDIRS,
  PARTITION_DIR_RE,
  dirSizeBytes,
  cacheDirsSizeBytes,
  trimSessionCacheOnly,
};
