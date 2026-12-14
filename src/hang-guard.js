// 网页号卡死判定与页面进程崩溃重建限频（纯逻辑，零 Electron 依赖）。
//
// 卡死主判定（后台号收不到 Electron 的 unresponsive，统一靠隔离世界超时信号）：
//   同一号在 >= 60s 墙钟时间内、来自 >= 2 个不同调用方的隔离世界调用连续超时 >= 3 次
//   （任一隔离世界调用成功即重置该号的连续超时计数与起始时间），
//   且同时满足：!wc.isLoading()、!wc.isDestroyed()、不在 powerMonitor resume 后 60s 内、!isDownloading(id)
//   -> 记 hung 事件并调用 wc.forcefullyCrashRenderer() 走既有 render-process-gone 重建流程。
// 前台 unresponsive 仅作辅助信号，不单独强杀、不绕过上述守卫。
//
// 重建限频（render-process-gone 唯一出口）：
//   10 分钟内最多自动重建 3 次，第 4 次不再自动重建，交由调用方切 kind:'crash' 问题页提示手动刷新；
//   正常崩溃记录 crashed；由卡死主动强杀进入的 render-process-gone 不重复记录 crashed，但计入同一限频窗口。

const HANG_MIN_SPAN_MS = 60 * 1000;
const HANG_MIN_TIMEOUTS = 3;
const HANG_MIN_CALLERS = 2;
const RESUME_GRACE_MS = 60 * 1000;
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const CRASH_MAX_REBUILDS = 3;
const HUNG_KILL_TTL_MS = 30 * 1000;

function createHangGuard({
  now = Date.now,
  isDownloading = () => false,
  isCurrentWc = () => true,
  onHung = () => {},
  onCrashed = () => {},
  onUnresponsive: onUnresponsiveCb = () => {},
} = {}) {
  const hangState = new Map(); // id -> { count, firstAt, callers: Set<string>, killing: boolean, unresponsiveAt: number }
  const hungKills = new Map(); // id -> { wc, at }
  const crashTimes = new Map(); // id -> number[]
  let lastResumeAt = 0;

  const ensure = (id) => {
    let st = hangState.get(id);
    if (!st) {
      st = { count: 0, firstAt: 0, callers: new Set(), killing: false, unresponsiveAt: 0 };
      hangState.set(id, st);
    }
    return st;
  };

  function noteResume() {
    lastResumeAt = now();
  }

  function onSuccess(id, _caller, wc) {
    if (!id) return;
    if (wc && !isCurrentWc(id, wc)) return;
    const st = hangState.get(id);
    if (!st) return;
    st.count = 0;
    st.firstAt = 0;
    st.callers.clear();
    st.unresponsiveAt = 0;
  }

  // 前台 unresponsive 仅作辅助信号，不单独触发强杀
  function onUnresponsive(id, wc) {
    if (!id || !wc || wc.isDestroyed() || !isCurrentWc(id, wc)) return;
    const st = ensure(id);
    st.unresponsiveAt = now();
    try { onUnresponsiveCb(id, wc); } catch {}
  }

  function onTimeout(id, caller, wc) {
    if (!id || !wc || wc.isDestroyed() || !isCurrentWc(id, wc)) return false;
    const st = ensure(id);
    if (st.killing) return false;
    if (wc.isLoading()) return false;
    const t = now();
    if (st.count === 0) st.firstAt = t;
    st.count += 1;
    if (typeof caller === 'string' && caller) st.callers.add(caller);

    const spanOk = t - st.firstAt >= HANG_MIN_SPAN_MS;
    const countOk = st.count >= HANG_MIN_TIMEOUTS;
    const callersOk = st.callers.size >= HANG_MIN_CALLERS;
    const notResuming = lastResumeAt <= 0 || t - lastResumeAt >= RESUME_GRACE_MS;
    const notDownloading = !isDownloading(id);
    if (!spanOk || !countOk || !callersOk || !notResuming || !notDownloading) return false;
    if (wc.isDestroyed() || wc.isLoading()) return false;

    // 触发强杀前先复位计数并立重入锁，防在 render-process-gone 到达前重复触发
    st.count = 0;
    st.firstAt = 0;
    st.callers.clear();
    st.unresponsiveAt = 0;
    st.killing = true;
    hungKills.set(id, { wc, at: t });
    try { onHung(id, wc); } catch {}
    try {
      if (!wc.isDestroyed() && typeof wc.forcefullyCrashRenderer === 'function') {
        wc.forcefullyCrashRenderer();
      }
    } catch {
      st.killing = false;
      hungKills.delete(id);
      return false;
    }
    return true;
  }

  function onRenderProcessGone(id, wc) {
    const t = now();
    hangState.delete(id);
    const hk = hungKills.get(id);
    const wasHungKill = !!hk && (!wc || hk.wc === wc) && (t - hk.at >= 0 && t - hk.at <= HUNG_KILL_TTL_MS);
    if (hk && (wasHungKill || t - hk.at > HUNG_KILL_TTL_MS)) hungKills.delete(id);
    if (!wasHungKill) {
      try { onCrashed(id, wc); } catch {}
    }
    const recent = (crashTimes.get(id) || []).filter((ts) => t - ts < CRASH_WINDOW_MS);
    recent.push(t);
    crashTimes.set(id, recent);
    const action = recent.length <= CRASH_MAX_REBUILDS ? 'rebuild' : 'stop';
    return { action, count: recent.length, wasHungKill };
  }

  function resetHang(id) {
    hangState.delete(id);
  }

  function resetCrashes(id) {
    crashTimes.delete(id);
    hungKills.delete(id);
    hangState.delete(id);
  }

  function forget(id) {
    hangState.delete(id);
    crashTimes.delete(id);
    hungKills.delete(id);
  }

  return {
    noteResume,
    onSuccess,
    onUnresponsive,
    onTimeout,
    onRenderProcessGone,
    resetHang,
    resetCrashes,
    forget,
  };
}

module.exports = {
  createHangGuard,
  HANG_MIN_SPAN_MS,
  HANG_MIN_TIMEOUTS,
  HANG_MIN_CALLERS,
  RESUME_GRACE_MS,
  CRASH_WINDOW_MS,
  CRASH_MAX_REBUILDS,
};
