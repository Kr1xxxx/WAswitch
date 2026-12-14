// WhatsApp 网页版改版失明检测（纯内存状态机，零 Electron 依赖）。
//
// 按号追踪 3 类失明持续时长，同时要求真实持续墙钟 >= BLIND_THRESHOLD_MS 且连续失败 >= MIN_CONSECUTIVE_FAILS：
//   - 信号 A（login）：loginState 持续 unknown(unrecognized)，排除「在此使用」页、加载/同步进度页、wc.isLoading()、空白页与超时；
//   - 信号 B（list）：readChatList 持续 unrecognized（非筛选/搜索态），且仅在「标题未读数 > 0 或曾成功读到 >= 1 个对话」时累计，杜绝新号/空号误报；
//   - 信号 C（chat）：readOpenChat 持续 nomatch（已确认打开对话且排除空白欢迎页、加载占位、媒体/端到端加密过渡态后仍读不出消息）。
//
// 硬规则：
//   - problems / netDown / !online / 锁屏 / 未登录 needs_qr / 启动与 resume 后 60s 保护窗内暂停累计；
//   - 采用有界步进累加（dt > MAX_STEP_MS 不计入），休眠 30 分钟醒来或跨暂停段的墙钟跳变绝不会误触发失明；
//   - 同一次失明持续期内仅通过 onBlindEvent 上报一次 'blind'（防刷屏）；
//   - 对应读取一旦恢复正常立即消警、清黄点并允许下一轮重新上报；
//   - parkAccount / removeAccount / destroyView / 换号 / 退登彻底重置清零。

const BLIND_THRESHOLD_MS = 15 * 60 * 1000;
const MIN_CONSECUTIVE_FAILS = 3;
const RESUME_GRACE_MS = 60 * 1000;
const MAX_STEP_MS = 10 * 60 * 1000;
const BLIND_TIP = '读不到对话，可能要更新软件';

const LOGIN_EXCLUDED_REASONS = new Set([
  'use_here',
  'syncing',
  'loading',
  'empty',
  'destroyed',
  'timeout',
  'error',
]);

function makeSignal() {
  return { activeMs: 0, lastFailAt: 0, fails: 0, blind: false };
}

function createBlindWatch({
  now = Date.now,
  thresholdMs = BLIND_THRESHOLD_MS,
  minFails = MIN_CONSECUTIVE_FAILS,
  resumeGraceMs = RESUME_GRACE_MS,
  startupGraceMs = RESUME_GRACE_MS,
  maxStepMs = MAX_STEP_MS,
  getAccountSnapshot = () => null,
  onBlindEvent = () => {},
  onChange = () => {},
} = {}) {
  const states = new Map();
  const startedAt = now();
  let lastResumeAt = 0;

  const ensure = (id) => {
    let st = states.get(id);
    if (!st) {
      st = {
        signals: {
          login: makeSignal(),
          list: makeSignal(),
          chat: makeSignal(),
        },
        everHadChats: false,
        blind: false,
        reportedInEpisode: false,
        blindSince: 0,
      };
      states.set(id, st);
    }
    return st;
  };

  const safeSnapshot = (id) => {
    try { return getAccountSnapshot(id); } catch { return null; }
  };

  const inGrace = (t) => (
    (startupGraceMs > 0 && t - startedAt < startupGraceMs)
    || (lastResumeAt > 0 && t - lastResumeAt < resumeGraceMs)
  );

  const pauseSignal = (sig) => {
    sig.lastFailAt = 0;
  };

  const resetSignal = (sig) => {
    sig.activeMs = 0;
    sig.lastFailAt = 0;
    sig.fails = 0;
    sig.blind = false;
  };

  const pauseState = (st) => {
    pauseSignal(st.signals.login);
    pauseSignal(st.signals.list);
    pauseSignal(st.signals.chat);
  };

  const isPausedSnap = (snap, { requireLoggedIn = false } = {}) => {
    if (!snap || !snap.exists || snap.parked || snap.lite) return true;
    if (snap.hasProblem || snap.netDown || snap.online === false || snap.locked || snap.isLoading) return true;
    if (snap.needsQr) return true;
    if (requireLoggedIn && !snap.loggedIn) return true;
    return false;
  };

  function syncBlind(id, st, triggerKind) {
    const next = st.signals.login.blind || st.signals.list.blind || st.signals.chat.blind;
    if (next && !st.blind) {
      st.blind = true;
      st.blindSince = now();
      if (!st.reportedInEpisode) {
        st.reportedInEpisode = true;
        try { onBlindEvent(id, triggerKind); } catch {}
      }
      try { onChange(id, true, triggerKind); } catch {}
      return true;
    }
    if (!next && st.blind) {
      st.blind = false;
      st.blindSince = 0;
      st.reportedInEpisode = false;
      try { onChange(id, false, ''); } catch {}
      return true;
    }
    return false;
  }

  function advanceSignal(id, st, kind, t) {
    const sig = st.signals[kind];
    if (sig.lastFailAt > 0) {
      const dt = t - sig.lastFailAt;
      if (dt > 0 && dt <= maxStepMs) {
        sig.activeMs += dt;
      }
    }
    sig.lastFailAt = t;
    sig.fails += 1;
    if (!sig.blind && sig.fails >= minFails && sig.activeMs >= thresholdMs) {
      sig.blind = true;
      syncBlind(id, st, kind);
    }
  }

  function resetAccount(id) {
    if (!id) return false;
    const st = states.get(id);
    if (!st) return false;
    const wasBlind = st.blind;
    resetSignal(st.signals.login);
    resetSignal(st.signals.list);
    resetSignal(st.signals.chat);
    st.everHadChats = false;
    st.blind = false;
    st.reportedInEpisode = false;
    st.blindSince = 0;
    if (wasBlind) {
      try { onChange(id, false, ''); } catch {}
    }
    return wasBlind;
  }

  function forget(id) {
    if (!id) return false;
    const st = states.get(id);
    if (!st) return false;
    const wasBlind = st.blind;
    states.delete(id);
    if (wasBlind) {
      try { onChange(id, false, ''); } catch {}
    }
    return wasBlind;
  }

  function resetAll() {
    const blindIds = [];
    for (const [id, st] of states.entries()) {
      if (st.blind) blindIds.push(id);
    }
    states.clear();
    for (const id of blindIds) {
      try { onChange(id, false, ''); } catch {}
    }
  }

  function clearChatSignal(id) {
    if (!id) return false;
    const st = states.get(id);
    if (!st) return false;
    resetSignal(st.signals.chat);
    return syncBlind(id, st, '');
  }

  function pause(id, { clearChat = false } = {}) {
    if (!id) return;
    const st = states.get(id);
    if (!st) return;
    pauseState(st);
    if (clearChat) {
      resetSignal(st.signals.chat);
      syncBlind(id, st, '');
    }
  }

  function pauseAll() {
    for (const st of states.values()) pauseState(st);
  }

  function noteResume() {
    lastResumeAt = now();
    pauseAll();
  }

  function onLoginResult(id, result) {
    if (!id) return false;
    const state = typeof result === 'string'
      ? result
      : (result && typeof result === 'object' ? result.state : 'unknown');
    const reason = typeof result === 'string'
      ? (result === 'unknown' ? 'unrecognized' : result)
      : (result && typeof result === 'object' && typeof result.reason === 'string' ? result.reason : '');

    if (state === 'needs_qr') {
      resetAccount(id);
      return false;
    }
    if (state === 'logged_in') {
      const st = states.get(id);
      if (!st) return false;
      resetSignal(st.signals.login);
      syncBlind(id, st, '');
      return st.blind;
    }
    if (state !== 'unknown') return isBlind(id);

    const st = ensure(id);
    const t = now();
    if (LOGIN_EXCLUDED_REASONS.has(reason) || (reason && reason !== 'unrecognized')) {
      pauseSignal(st.signals.login);
      return st.blind;
    }
    if (inGrace(t) || isPausedSnap(safeSnapshot(id), { requireLoggedIn: false })) {
      pauseSignal(st.signals.login);
      return st.blind;
    }
    advanceSignal(id, st, 'login', t);
    return st.blind;
  }

  function onChatListResult(id, result) {
    if (!id || !result || typeof result !== 'object') return isBlind(id);
    if (result.ok) {
      const st = ensure(id);
      const count = Array.isArray(result.chats) ? result.chats.length : 0;
      if (count >= 1) {
        st.everHadChats = true;
        resetSignal(st.signals.login);
      }
      resetSignal(st.signals.list);
      syncBlind(id, st, '');
      return st.blind;
    }

    const st = ensure(id);
    const t = now();
    if (result.reason !== 'unrecognized' || result.filtered === true) {
      pauseSignal(st.signals.list);
      return st.blind;
    }
    const snap = safeSnapshot(id);
    if (inGrace(t) || isPausedSnap(snap, { requireLoggedIn: true })) {
      pauseSignal(st.signals.list);
      return st.blind;
    }
    const unread = Number(snap && snap.unread) || 0;
    // 防新号/空号误报交叉验证：仅当标题未读数 > 0 或该号曾成功读到 >= 1 个对话时才累计
    if (unread <= 0 && !st.everHadChats) {
      pauseSignal(st.signals.list);
      return st.blind;
    }
    advanceSignal(id, st, 'list', t);
    return st.blind;
  }

  function onOpenChatResult(id, result) {
    if (!id || !result || typeof result !== 'object') return isBlind(id);
    if (result.ok) {
      const count = Array.isArray(result.msgs) ? result.msgs.length : 0;
      const st = states.get(id);
      if (!st) return false;
      if (count >= 1) {
        resetSignal(st.signals.chat);
        syncBlind(id, st, '');
      } else {
        pauseSignal(st.signals.chat);
      }
      return st.blind;
    }
    if (result.why === 'qr') {
      resetAccount(id);
      return false;
    }
    if (result.why === 'nochat') {
      clearChatSignal(id);
      return isBlind(id);
    }

    const st = ensure(id);
    const t = now();
    if (result.why !== 'nomatch') {
      pauseSignal(st.signals.chat);
      return st.blind;
    }
    const snap = safeSnapshot(id);
    if (inGrace(t) || isPausedSnap(snap, { requireLoggedIn: true })) {
      pauseSignal(st.signals.chat);
      return st.blind;
    }
    advanceSignal(id, st, 'chat', t);
    return st.blind;
  }

  function isBlind(id) {
    const st = states.get(id);
    return !!(st && st.blind);
  }

  function detail(id) {
    const st = states.get(id);
    if (!st || !st.blind) return null;
    const reasons = [];
    if (st.signals.login.blind) reasons.push('login');
    if (st.signals.list.blind) reasons.push('list');
    if (st.signals.chat.blind) reasons.push('chat');
    return { reasons, since: st.blindSince };
  }

  return {
    onLoginResult,
    onChatListResult,
    onOpenChatResult,
    noteResume,
    clearChatSignal,
    pause,
    pauseAll,
    resetAccount,
    forget,
    resetAll,
    isBlind,
    detail,
  };
}

module.exports = {
  createBlindWatch,
  BLIND_THRESHOLD_MS,
  MIN_CONSECUTIVE_FAILS,
  RESUME_GRACE_MS,
  MAX_STEP_MS,
  BLIND_TIP,
};
