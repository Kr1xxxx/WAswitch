// 「待回复」每行的中文意思与客户时区纯逻辑模块：
// - 只翻已列出来（等满 30 分钟）的客户最后一句外文，单并发串行、带去重与限流退避；
// - 译文只存内存 Map（只按账号 + 原文哈希建键），不落盘、不写日志，换人/退登/登录锁时清空；
// - 客户时区复用 customer-time.js，只返回 { tz, place, approx } 或 null，号码不出主进程。
const crypto = require('crypto');
const { isChinese } = require('./langdetect');
const { peerZone, customerPhone } = require('./customer-time');

const THRESHOLD_MS = 30 * 60 * 1000;
const CACHE_MAX = 300;
const WINDOW_MS = 10 * 60 * 1000;
const WINDOW_MAX = 20;
const DAY_MAX = 150;
const BACKOFF = [2, 10, 30].map((m) => m * 60 * 1000);
const FAIL_MAX = 3;
const COOLDOWN_MS = 10 * 60 * 1000;
const STOP_KINDS = new Set(['auth', 'config', 'quota', 'no_login']);

// 轻量号媒体占位前缀（对应 lite/store.mjs 的 LABELS），剥离后保留后面的外文说明文字
const LITE_PREFIX = /^\[(?:图片|视频|语音|文件|贴纸|名片|位置|实时位置|投票|活动|暂不支持的消息，请在手机上查看)\](?:\s+|$)/;
// WhatsApp 界面常见占位（中英文，整句相等才跳过且不计失败）
const PLACEHOLDER = /^(photo|video|gif|sticker|audio|voice message|document|contact( card)?|location|live location|poll|this message was deleted|you deleted this message|waiting for this message.*|typing(?:\.\.\.|…)?|recording audio(?:\.\.\.|…)?|照片|图片|视频|语音(消息)?|贴纸|文件|名片|位置|实时位置|投票|此消息已删除|你删除了此消息|正在输入(?:\.\.\.|…)?|正在录音(?:\.\.\.|…)?)$/i;
const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_RE = /[^\s@]+@[^\s@.]+\.[^\s@]+/g;

function textForTr(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const body = s.replace(LITE_PREFIX, '').trim();
  if (!body) return '';
  if (PLACEHOLDER.test(body)) return '';
  if (!/\p{L}/u.test(body)) return '';
  if (isChinese(body)) return '';
  const stripped = body.slice(0, 2000).replace(URL_RE, ' ').replace(EMAIL_RE, ' ');
  if (!/\p{L}/u.test(stripped)) return '';
  return body;
}

function needsTr(raw) {
  return !!textForTr(raw);
}

function keyOf(accId, text) {
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
  return `${String(accId)}\n${hash}`;
}

function dayKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// 待回复每行客户时区：只用已存 digits / jid 和客户名单里的电话，绝不扫页面；输出仅含 { tz, place, approx } 或 null
function zoneForEntry(e, t, { lite = false, accId = '', key = '', name = '', customers = [] } = {}) {
  const jid = (e && e.jid) || (t && t.jid) || (lite && typeof key === 'string' ? key : '');
  const digits = (e && e.digits) || (t && t.digits) || '';
  const title = name || (e && e.name) || (t && t.name) || '';
  const z = peerZone({
    chat: jid,
    title,
    lookedUp: digits,
    customerPhone: customerPhone(customers, accId, title),
  });
  if (!z || typeof z.tz !== 'string' || !z.tz) return null;
  return { tz: z.tz, place: String(z.place || ''), approx: !!z.approx };
}

class UnrepliedTr {
  constructor(deps = {}) {
    this.d = {
      now: Date.now,
      locked: () => false,
      visible: () => true,
      idle: () => true,
      cloud: () => true,
      translate: async () => ({ error: 'unconfigured', kind: 'config' }),
      cancel: () => false,
      onChange: () => {},
      timers: { setTimeout, clearTimeout },
      ...deps,
    };
    this.cache = new Map();
    this.fails = new Map();
    this.wanted = [];
    this.wantedKeys = new Set();
    this.sent = [];
    this.dayKey = '';
    this.dayCount = 0;
    this.busy = false;
    this.inFlightAcc = '';
    this.cooldown = 0;
    this.gen = 0;
    this.timer = null;
  }

  zhOf(accId, last) {
    if (!accId) return '';
    const text = textForTr(last);
    if (!text) return '';
    return this.cache.get(keyOf(accId, text)) || '';
  }

  want(rows) {
    const now = this.d.now();
    const list = [];
    const seen = new Set();
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || r.kind !== 'reply' || !r.accountId || !r.last) continue;
      if (!Number.isFinite(r.since) || now - r.since < THRESHOLD_MS) continue;
      const text = textForTr(r.last);
      if (!text) continue;
      const accId = String(r.accountId);
      const key = keyOf(accId, text);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ accId, key, text });
    }
    this.wanted = list;
    this.wantedKeys = seen;
  }

  pickNext(now) {
    for (const item of this.wanted) {
      if (this.cache.has(item.key)) continue;
      const f = this.fails.get(item.key);
      if (f && (f.count >= FAIL_MAX || now < f.nextAt)) continue;
      return item;
    }
    return null;
  }

  canSend(now) {
    if (this.busy || now < this.cooldown) return false;
    if (this.d.locked() || !this.d.visible() || !this.d.cloud()) return false;
    const dk = dayKeyOf(now);
    if (this.dayKey !== dk) {
      this.dayKey = dk;
      this.dayCount = 0;
    }
    if (this.dayCount >= DAY_MAX) return false;
    this.sent = this.sent.filter((t) => now - t < WINDOW_MS);
    if (this.sent.length >= WINDOW_MAX) return false;
    return true;
  }

  kick() {
    if (this.timer) return false;
    const now = this.d.now();
    if (!this.canSend(now) || !this.pickNext(now)) return false;
    this.timer = this.d.timers.setTimeout(() => {
      this.timer = null;
      this.tick().catch(() => {});
    }, 300);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    return true;
  }

  async tick() {
    const now = this.d.now();
    if (!this.canSend(now) || !this.d.idle()) return false;
    const item = this.pickNext(now);
    if (!item) return false;

    this.busy = true;
    this.inFlightAcc = item.accId;
    const gen = this.gen;
    this.sent.push(now);
    this.dayCount += 1;

    let ok = false;
    try {
      let res;
      try {
        res = await this.d.translate(item.text);
      } catch (e) {
        res = { error: (e && e.text) || '翻译失败', kind: (e && e.kind) || 'other' };
      }

      if (gen !== this.gen || this.d.locked() || !this.d.visible() || !this.wantedKeys.has(item.key)) {
        return false;
      }

      if (res && typeof res.text === 'string' && res.text.trim()) {
        const zh = res.text.replace(/\s+/g, ' ').trim();
        this.cache.delete(item.key);
        this.cache.set(item.key, zh);
        while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        this.fails.delete(item.key);
        ok = true;
      } else {
        const kind = (res && res.kind) || 'other';
        if (kind === 'busy') {
          this.sent.pop();
          this.dayCount = Math.max(0, this.dayCount - 1);
          return false;
        }
        if (kind === 'cancel') return false;
        if (STOP_KINDS.has(kind)) {
          this.cooldown = this.d.now() + COOLDOWN_MS;
          this.wanted = [];
          this.wantedKeys.clear();
          return false;
        }
        const prev = this.fails.get(item.key);
        const count = (prev ? prev.count : 0) + 1;
        const waitMs = BACKOFF[Math.min(count - 1, BACKOFF.length - 1)];
        this.fails.set(item.key, { count, nextAt: this.d.now() + waitMs });
        while (this.fails.size > CACHE_MAX * 2) this.fails.delete(this.fails.keys().next().value);
        return false;
      }
    } finally {
      this.busy = false;
      this.inFlightAcc = '';
    }

    if (ok) {
      this.d.onChange();
      this.kick();
    }
    return ok;
  }

  clear() {
    this.gen += 1;
    if (this.timer) {
      this.d.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    try { this.d.cancel(); } catch {}
    this.cache.clear();
    this.fails.clear();
    this.wanted = [];
    this.wantedKeys.clear();
  }

  dropAccount(accId) {
    const id = String(accId || '');
    if (!id) return;
    const prefix = `${id}\n`;
    for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
    for (const k of [...this.fails.keys()]) if (k.startsWith(prefix)) this.fails.delete(k);
    const hadInFlight = this.busy && this.inFlightAcc === id;
    this.wanted = this.wanted.filter((x) => x.accId !== id);
    this.wantedKeys = new Set(this.wanted.map((x) => x.key));
    if (hadInFlight) {
      this.gen += 1;
      try { this.d.cancel(); } catch {}
    }
  }
}

module.exports = {
  UnrepliedTr,
  textForTr,
  needsTr,
  zoneForEntry,
  THRESHOLD_MS,
  CACHE_MAX,
  WINDOW_MS,
  WINDOW_MAX,
  DAY_MAX,
  FAIL_MAX,
  COOLDOWN_MS,
};
