// 收款桌面通知：在已登录且未锁定的团队会话下，静默轮询来财 /api/device/payments/recent，
// 首次只记录水位线游标不弹历史旧单，之后增量弹出原生系统通知，点击后仅允许打开 https://laicrm.com/ 链接。
const { isSafeLink } = require('./links');

const POLL_INTERVAL_MS = 45 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const FORBIDDEN_BACKOFF_MS = 10 * 60 * 1000;
const MAX_SEEN_IDS = 200;
const MAX_ACTIVE_NOTIFICATIONS = 50;
const MAX_BODY = 1024 * 1024;
const ALLOWED_HOST = 'laicrm.com';
const LOCKED_TITLE = '收到一笔新付款';
const LOCKED_BODY = '解锁后查看';

function cleanText(raw) {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

function safePaymentUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\t]/.test(trimmed) || !isSafeLink(trimmed)) return '';
  let u;
  try { u = new URL(trimmed); } catch { return ''; }
  if (u.protocol !== 'https:' || u.hostname !== ALLOWED_HOST || u.port !== '' || u.username || u.password) return '';
  if (u.origin !== `https://${ALLOWED_HOST}`) return '';
  const normalized = u.toString();
  return isSafeLink(normalized) ? normalized : '';
}

function formatPaymentNotification(payment) {
  const p = payment && typeof payment === 'object' ? payment : {};
  const formattedAmount = cleanText(p.formattedAmount);
  const currency = cleanText(p.currency);
  const amount = (typeof p.amount === 'number' && Number.isFinite(p.amount))
    ? String(p.amount)
    : (typeof p.amount === 'string' ? cleanText(p.amount) : '');
  const amountText = formattedAmount || (amount ? `${currency} ${amount}`.trim() : '');
  const title = amountText ? `收到付款 ${amountText}` : '收到付款';

  const customerName = cleanText(p.customerName);
  const channel = cleanText(p.channel);
  const invoiceNo = cleanText(p.invoiceNo);
  const action = p.partial === true ? '部分付款' : '付款';
  const suffix = invoiceNo ? `（发票 ${invoiceNo}）` : '';

  let body;
  if (customerName && channel) body = `${customerName} 已通过 ${channel} ${action}${suffix}`;
  else if (customerName) body = `${customerName} 已${action}${suffix}`;
  else if (channel) body = `已通过 ${channel} ${action}${suffix}`;
  else body = `已收到${action}${suffix}`;

  return { title, body };
}

function parseRetryAfterMs(headerValue, nowMs, pollIntervalMs, maxBackoffMs) {
  if (typeof headerValue !== 'string') return 0;
  const raw = headerValue.trim();
  if (!raw) return 0;
  let ms = 0;
  if (/^\d+$/.test(raw)) {
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec > 0) ms = sec * 1000;
  } else {
    const ts = Date.parse(raw);
    if (Number.isFinite(ts) && ts > nowMs) ms = ts - nowMs;
  }
  if (!(ms > 0)) return 0;
  return Math.min(Math.max(ms, pollIntervalMs), maxBackoffMs);
}

class PaymentNotifier {
  constructor({
    fetchImpl,
    getAuth,
    Notification,
    openExternal,
    isLocked = () => false,
    isDnd = () => false,
    isUpgradeLocked = () => false,
    onAuthFailure = null,
    onUpgradeRequired = null,
    pollIntervalMs = POLL_INTERVAL_MS,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxBackoffMs = MAX_BACKOFF_MS,
    forbiddenBackoffMs = FORBIDDEN_BACKOFF_MS,
    maxSeenIds = MAX_SEEN_IDS,
    now = Date.now,
    timers = { setTimeout, clearTimeout },
  }) {
    this.fetchImpl = fetchImpl;
    this.getAuth = getAuth;
    this.Notification = Notification;
    this.openExternal = openExternal;
    this.isLocked = isLocked;
    this.isDnd = isDnd;
    this.isUpgradeLocked = isUpgradeLocked;
    this.onAuthFailure = onAuthFailure;
    this.onUpgradeRequired = onUpgradeRequired;
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.maxBackoffMs = maxBackoffMs;
    this.forbiddenBackoffMs = forbiddenBackoffMs;
    this.maxSeenIds = maxSeenIds;
    this.now = now;
    this.timers = timers;

    this.phase = 'idle'; // 'idle' | 'priming' | 'watching'
    this.stopped = false;
    this.epoch = 0;
    this.sessionKey = '';
    this.rejectedSessionKey = '';
    this.cursor = '';
    this.seenIds = new Set();
    this.inflight = null;
    this.abortCtl = null;
    this.timer = null;
    this.backoffMs = 0;
    this.rateHits = 0;
    this.activeNotifications = new Set();
  }

  readLocked() {
    try { return typeof this.isLocked === 'function' && this.isLocked() === true; } catch { return false; }
  }

  readDnd() {
    try { return typeof this.isDnd === 'function' && this.isDnd() === true; } catch { return false; }
  }

  readUpgradeLocked() {
    try { return typeof this.isUpgradeLocked === 'function' && this.isUpgradeLocked() === true; } catch { return false; }
  }

  // 聊天锁开启时立即关闭所有已弹出的明文收款通知（不抹游标，不停止轮询）
  onLockChanged(lockedNow = this.readLocked()) {
    if (!lockedNow) return;
    for (const n of [...this.activeNotifications]) {
      if (n && n._wsPlain === true) {
        this.activeNotifications.delete(n);
        try { if (typeof n.close === 'function') n.close(); } catch {}
      }
    }
  }

  pausePolling() {
    this.clearTimer();
    if (this.abortCtl) {
      const ctl = this.abortCtl;
      this.abortCtl = null;
      try { ctl.abort(); } catch {}
    }
  }

  readAuth() {
    let auth = null;
    try { auth = typeof this.getAuth === 'function' ? this.getAuth() : null; } catch { auth = null; }
    if (!auth || typeof auth !== 'object') return null;
    const server = typeof auth.server === 'string' ? auth.server.trim().replace(/\/+$/, '') : '';
    const token = typeof auth.token === 'string' ? auth.token.trim() : '';
    if (!server || !token) return null;
    const member = typeof auth.member === 'string' ? auth.member.trim() : '';
    return { server, token, member, key: `${server}\0${member}\0${token}` };
  }

  clearTimer() {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  clearNotifications() {
    for (const n of this.activeNotifications) {
      try { if (typeof n.close === 'function') n.close(); } catch {}
    }
    this.activeNotifications.clear();
  }

  reset({ rejectedKey = '' } = {}) {
    this.epoch += 1;
    this.clearTimer();
    if (this.abortCtl) {
      const ctl = this.abortCtl;
      this.abortCtl = null;
      try { ctl.abort(); } catch {}
    }
    this.inflight = null;
    this.phase = 'idle';
    this.sessionKey = '';
    this.rejectedSessionKey = rejectedKey;
    this.cursor = '';
    this.seenIds.clear();
    this.backoffMs = 0;
    this.rateHits = 0;
    this.clearNotifications();
  }

  stop() {
    this.stopped = true;
    this.reset();
  }

  start() {
    this.stopped = false;
    this.rejectedSessionKey = '';
    return this.sync();
  }

  sync() {
    if (this.stopped) return false;
    const auth = this.readAuth();
    if (!auth) {
      if (
        this.phase !== 'idle' || this.rejectedSessionKey || this.inflight || this.timer !== null
        || this.cursor || this.seenIds.size || this.activeNotifications.size
      ) {
        this.reset();
      }
      return false;
    }
    if (this.rejectedSessionKey && auth.key === this.rejectedSessionKey) return false;
    // 426 必更新锁屏期间暂停轮询，但绝不调用 reset() 抹掉 cursor，避免解除后漏单
    if (this.readUpgradeLocked()) {
      this.pausePolling();
      return false;
    }
    if (this.phase === 'idle' || this.sessionKey !== auth.key) {
      this.reset();
      this.sessionKey = auth.key;
      this.phase = 'priming';
      this.poll();
      return true;
    }
    if (!this.inflight && this.timer === null) {
      this.poll();
    }
    return true;
  }

  schedule(delayMs) {
    this.clearTimer();
    if (this.stopped || this.phase === 'idle') return;
    const ms = Math.max(0, Number(delayMs) || this.pollIntervalMs);
    const scheduledEpoch = this.epoch;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.epoch !== scheduledEpoch || this.phase === 'idle') return;
      this.poll();
    }, ms);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  rememberSeen(id) {
    if (this.seenIds.has(id)) {
      this.seenIds.delete(id);
      this.seenIds.add(id);
      return false;
    }
    this.seenIds.add(id);
    while (this.seenIds.size > this.maxSeenIds) {
      const oldest = this.seenIds.values().next().value;
      this.seenIds.delete(oldest);
    }
    return true;
  }

  showNotification(payment, shownEpoch) {
    if (this.readDnd()) return false;
    const Notif = this.Notification;
    if (typeof Notif !== 'function') return false;
    try {
      if (typeof Notif.isSupported === 'function' && !Notif.isSupported()) return false;
    } catch {
      return false;
    }
    const lockedNow = this.readLocked();
    const { title, body } = lockedNow
      ? { title: LOCKED_TITLE, body: LOCKED_BODY }
      : formatPaymentNotification(payment);
    const safeUrl = lockedNow ? '' : safePaymentUrl(payment.url);
    let n;
    try {
      n = new Notif({ title, body });
    } catch {
      return false;
    }
    n._wsPlain = !lockedNow;
    if (this.activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
      const oldest = this.activeNotifications.values().next().value;
      this.activeNotifications.delete(oldest);
    }
    this.activeNotifications.add(n);
    const release = () => { this.activeNotifications.delete(n); };
    const onClick = () => {
      release();
      if (lockedNow || this.readLocked() || this.readUpgradeLocked()) return;
      if (!safeUrl || this.stopped || this.epoch !== shownEpoch || this.phase === 'idle') return;
      if (!this.readAuth() || typeof this.openExternal !== 'function') return;
      try {
        Promise.resolve(this.openExternal(safeUrl)).catch(() => {});
      } catch {}
    };
    const listen = typeof n.once === 'function' ? 'once' : (typeof n.on === 'function' ? 'on' : '');
    if (listen) {
      n[listen]('close', release);
      n[listen]('failed', release);
      n[listen]('click', onClick);
    }
    try {
      if (typeof n.show === 'function') n.show();
    } catch {
      release();
      return false;
    }
    return true;
  }

  poll() {
    if (this.stopped || this.phase === 'idle') return Promise.resolve({ skipped: true });
    if (this.readUpgradeLocked()) {
      this.pausePolling();
      return Promise.resolve({ skipped: true, paused: true });
    }
    if (this.inflight) return this.inflight;

    const auth = this.readAuth();
    if (!auth) {
      this.reset();
      return Promise.resolve({ skipped: true });
    }
    if (auth.key !== this.sessionKey) {
      this.reset();
      this.sessionKey = auth.key;
      this.phase = 'priming';
    }
    if (this.phase === 'watching' && !this.cursor) {
      this.phase = 'priming';
    }

    this.clearTimer();
    const reqEpoch = this.epoch;
    const reqKey = this.sessionKey;
    const reqPhase = this.phase;
    const reqCursor = reqPhase === 'watching' ? this.cursor : '';
    const url = reqPhase === 'watching'
      ? `${auth.server}/api/device/payments/recent?since=${encodeURIComponent(reqCursor)}`
      : `${auth.server}/api/device/payments/recent`;

    const ctl = new AbortController();
    this.abortCtl = ctl;
    const reqTimer = this.timers.setTimeout(() => {
      try { ctl.abort(); } catch {}
    }, this.timeoutMs);
    if (reqTimer && typeof reqTimer.unref === 'function') reqTimer.unref();

    const isStale = () => {
      if (this.stopped || this.epoch !== reqEpoch || this.phase === 'idle' || this.sessionKey !== reqKey) return true;
      const cur = this.readAuth();
      return !cur || cur.key !== reqKey;
    };

    const run = (async () => {
      let res;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${auth.token}`,
            Accept: 'application/json',
          },
          redirect: 'error',
          signal: ctl.signal,
        });
      } catch {
        if (!isStale()) this.schedule(this.pollIntervalMs);
        return { ok: false, network: true };
      }

      if (isStale()) return { ok: false, stale: true };

      const readJsonBody = async () => {
        try {
          const raw = typeof res.text === 'function' ? await res.text() : '';
          if (typeof raw !== 'string' || raw.length > MAX_BODY) return null;
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      };

      const status = Number(res && res.status) || 0;
      if (status === 401 || status === 403) {
        const errData = await readJsonBody();
        if (isStale()) return { ok: false, stale: true };
        let authRes = null;
        if (typeof this.onAuthFailure === 'function') {
          try { authRes = this.onAuthFailure(status, errData, auth.token); } catch {}
        }
        const revokedOrDisabled = status === 401
          || !!(authRes && (authRes.revoked || authRes.loggedOut || authRes.disabled))
          || !!(errData && (errData.revoked === true || errData.disabled === true || errData.error === 'revoked' || errData.error === 'disabled'));
        if (revokedOrDisabled) {
          this.reset({ rejectedKey: reqKey });
          return { ok: false, status, stopped: true };
        }
        // 非吊销/非停用的普通业务 403（如暂未开通收款权限）：保留会话与游标，长间隔退避以便后续自动恢复
        this.schedule(this.forbiddenBackoffMs);
        return { ok: false, status: 403, backoffMs: this.forbiddenBackoffMs };
      }
      if (status === 426) {
        const errData = await readJsonBody();
        if (isStale()) return { ok: false, stale: true };
        if (typeof this.onUpgradeRequired === 'function') {
          try { this.onUpgradeRequired(errData && errData.min_version); } catch {}
        }
        if (!isStale() && !this.readUpgradeLocked()) this.schedule(this.pollIntervalMs);
        return { ok: false, status: 426 };
      }
      if (status === 429) {
        const retryHeader = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
        this.rateHits += 1;
        const headerMs = parseRetryAfterMs(retryHeader, this.now(), this.pollIntervalMs, this.maxBackoffMs);
        const expMs = Math.min(this.pollIntervalMs * (2 ** this.rateHits), this.maxBackoffMs);
        this.backoffMs = headerMs || expMs;
        this.schedule(this.backoffMs);
        return { ok: false, status: 429, backoffMs: this.backoffMs };
      }
      if (status !== 200) {
        this.schedule(this.pollIntervalMs);
        return { ok: false, status };
      }

      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        if (!isStale()) this.schedule(this.pollIntervalMs);
        return { ok: false, badBody: true };
      }

      if (isStale()) return { ok: false, stale: true };
      if (typeof text !== 'string' || text.length > MAX_BODY) {
        this.schedule(this.pollIntervalMs);
        return { ok: false, badBody: true };
      }

      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.ok !== true) {
        this.schedule(this.pollIntervalMs);
        return { ok: false, badJson: true };
      }

      this.rateHits = 0;
      this.backoffMs = 0;
      const nextCursor = typeof data.cursor === 'string' && data.cursor.trim() ? data.cursor : '';

      if (reqPhase === 'priming') {
        if (nextCursor) {
          this.cursor = nextCursor;
          this.phase = 'watching';
        }
        this.schedule(this.pollIntervalMs);
        return { ok: true, primed: !!nextCursor, notified: 0 };
      }

      if (nextCursor) this.cursor = nextCursor;
      const items = Array.isArray(data.payments) ? data.payments : [];
      const dndNow = this.readDnd();
      let notified = 0;
      for (const p of items) {
        if (isStale()) return { ok: false, stale: true };
        if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
        const id = cleanText(p.id);
        if (!id) continue;
        if (!this.rememberSeen(id)) continue;
        if (!dndNow && this.showNotification(p, reqEpoch)) notified += 1;
      }

      if (!isStale() && !this.readUpgradeLocked()) this.schedule(this.pollIntervalMs);
      return { ok: true, notified };
    })().finally(() => {
      this.timers.clearTimeout(reqTimer);
      if (this.abortCtl === ctl) this.abortCtl = null;
      if (this.inflight === run) this.inflight = null;
    });

    this.inflight = run;
    return run;
  }
}

module.exports = {
  PaymentNotifier,
  POLL_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  MAX_BACKOFF_MS,
  FORBIDDEN_BACKOFF_MS,
  MAX_SEEN_IDS,
  LOCKED_TITLE,
  LOCKED_BODY,
  safePaymentUrl,
  formatPaymentNotification,
  parseRetryAfterMs,
};
