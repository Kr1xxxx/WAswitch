// 量本机两处整个文件重写的东西有多大（只量，不改怎么写）：
// 待传的聊天文件（crm/queue.js 的 crm-queue.bin）和译文记录（trstore.js 的 <trDir>/<号>/<对话>.json）。
// 只看大小和个数：不读文件内容，文件名只看后缀，日志里不出现文件名和编号。
// 每个数都不超过 999999：日志脱敏会遮掉 7 位以上的连续数字，这样整行原样留着。
const fs = require('fs');
const path = require('path');

const CAP = 999999;
const KB = 1024;
const MB = 1024 * 1024;
const BIG_KB = 500;
const BATCH = 16;
const MAX_DIRS = 200;
const MAX_FILES = 20000;
const FIRST_MS = 60 * 1000;
const EVERY_MS = 24 * 3600 * 1000;
const DIAG_MS = 2000;
const RUN_MS = 30 * 1000; // 一次最多量 30 秒：stat、readdir 一直不回也不能让以后每天的都停掉
const FAILED = '本机文件：没量成';
const NOT_MEASURED = '本机文件：没量到';

const clamp = (n) => Math.min(CAP, Math.max(0, Math.ceil(Number(n) || 0)));

// 译文文件夹下的号文件夹：_out（发出去的译文缓存）、点开头的不算
const accDirOk = (name) => !name.startsWith('_') && !name.startsWith('.');

async function statSize(fsp, file) {
  try {
    const st = await fsp.stat(file);
    return st.isFile() ? st.size : null;
  } catch {
    return null; // 刚好被删、读不了
  }
}

// 返回 { queueKb, files, totalMb, maxKb, over500 }；待传文件没有算 0，译文文件夹没有算 0 个。
// trDir 是 null（译文还没开始存，不知道在哪）：返回 null，记「没量到」，不当成 0 个。
// 别的读不了（不是 ENOENT）就抛出，由调用的人记「没量成」。
async function collect({ queueFile, trDir, fsp = fs.promises, maxDirs = MAX_DIRS, maxFiles = MAX_FILES } = {}) {
  if (trDir == null) return null;
  let queueBytes = 0;
  if (queueFile) {
    try {
      queueBytes = (await fsp.stat(queueFile)).size;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
  }

  let files = 0;
  let total = 0;
  let max = 0;
  let over = 0;
  let accs = [];
  if (trDir) {
    try {
      accs = (await fsp.readdir(trDir, { withFileTypes: true })).filter((d) => d.isDirectory() && accDirOk(d.name));
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
  }
  let dirs = 0;
  for (const a of accs) {
    if (dirs >= maxDirs || files >= maxFiles) break;
    dirs += 1;
    const accDir = path.join(trDir, a.name);
    let names = [];
    try { names = await fsp.readdir(accDir); } catch { continue; }
    const json = names.filter((f) => typeof f === 'string' && f.endsWith('.json'));
    for (let i = 0; i < json.length && files < maxFiles; i += BATCH) {
      const batch = json.slice(i, Math.min(i + BATCH, i + (maxFiles - files)));
      const sizes = await Promise.all(batch.map((f) => statSize(fsp, path.join(accDir, f))));
      for (const size of sizes) {
        if (size == null) continue;
        files += 1;
        total += size;
        if (size > max) max = size;
        if (size > BIG_KB * KB) over += 1;
      }
    }
  }

  return {
    queueKb: clamp(queueBytes / KB),
    files: clamp(files),
    totalMb: clamp(total / MB),
    maxKb: clamp(max / KB),
    over500: clamp(over),
  };
}

function formatLine(r) {
  if (!r || typeof r !== 'object') return NOT_MEASURED;
  return `本机文件：待传文件 ${clamp(r.queueKb)} KB；译文文件 ${clamp(r.files)} 个，共 ${clamp(r.totalMb)} MB，最大 ${clamp(r.maxKb)} KB，超过 500 KB 的 ${clamp(r.over500)} 个`;
}

// 定时量并写日志：开机队列跑完 60 秒后量一次，之后每 24 小时一次；退出中不量。
// forDiag()：「复制诊断信息」用，最多等 2 秒，等不到或出错就用上次的结果（没有就是 null）。
function createDiskWatch({
  paths,
  log = console.log,
  isQuitting = () => false,
  collectFn = collect,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  firstMs = FIRST_MS,
  everyMs = EVERY_MS,
  diagMs = DIAG_MS,
  runMs = RUN_MS,
} = {}) {
  let last = null;
  let running = null;
  let started = false;
  let failLogged = false;
  let firstTimer = null;
  let everyTimer = null;

  // 同一时间只量一次；超过 runMs 还没量完就算失败，下次重新量（晚到的结果不要）
  function measure() {
    if (running) return running;
    let timer = null;
    const run = Promise.race([
      Promise.resolve().then(() => collectFn(paths())),
      new Promise((resolve, reject) => {
        timer = timers.setTimeout(() => reject(new Error('timeout')), runMs);
        timer?.unref?.();
      }),
    ]).then((r) => {
      if (running === run) last = r;
      return r;
    }).finally(() => {
      if (timer) timers.clearTimeout(timer);
      if (running === run) running = null;
    });
    running = run;
    return run;
  }

  async function tick() {
    if (isQuitting()) return;
    try {
      const r = await measure();
      failLogged = false;
      if (!isQuitting()) log(formatLine(r));
    } catch {
      if (!failLogged) { failLogged = true; log(FAILED); }
    }
  }

  function start() {
    if (started) return;
    started = true;
    firstTimer = timers.setTimeout(() => {
      firstTimer = null;
      if (isQuitting()) return;
      tick();
      everyTimer = timers.setInterval(tick, everyMs);
      everyTimer?.unref?.();
    }, firstMs);
    firstTimer?.unref?.();
  }

  function stop() {
    if (firstTimer) timers.clearTimeout(firstTimer);
    if (everyTimer) timers.clearInterval(everyTimer);
    firstTimer = null;
    everyTimer = null;
  }

  async function forDiag() {
    let timer = null;
    const late = new Promise((resolve) => {
      timer = timers.setTimeout(() => resolve(last), diagMs);
      timer?.unref?.();
    });
    try {
      return await Promise.race([measure().catch(() => last), late]);
    } finally {
      if (timer) timers.clearTimeout(timer);
    }
  }

  return { start, stop, tick, forDiag, get last() { return last; } };
}

module.exports = { CAP, BATCH, MAX_DIRS, MAX_FILES, FIRST_MS, EVERY_MS, DIAG_MS, RUN_MS, FAILED, NOT_MEASURED, collect, formatLine, createDiskWatch };
