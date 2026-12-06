// 空输入框「Tab 联想」共享核心逻辑（纯 Node，无 Electron 依赖，网页号与轻量号共用同一状态机）。
// 仅在团队登录有效且云端 aiReply 启用、已打开具体聊天、最后一条消息来自客户（who === 'in'）、
// 且当前输入框严格为空且非输入法组合态时触发；按 accountId + chatKey + lastIncomingSig 做 30 条 LRU 内存缓存、
// 300ms 防抖与 AbortController 取消，Esc 标记本轮忽略，空串或含「【」静默丢弃。
'use strict';

const SUGGEST_PROTOCOL = 2;
const SUGGEST_TEMP = 0.3;
const SUGGEST_MAX_TOKENS = 120;
const SUGGEST_MAX_MSGS = 8;
const SUGGEST_ITEM_CHARS = 500;
const SUGGEST_CHAT_MAX_BYTES = 8 * 1024;
const SUGGEST_TARGET_CHARS = 20;
const SUGGEST_OUT_MAX = 1000;
const SUGGEST_DEBOUNCE_MS = 300;
const SUGGEST_CACHE_MAX = 30;
const SUGGEST_DISMISSED_MAX = 200;

const TAGS = 'chat|last|customer|talk|prices|draft|ask|text|context|suggest';
const esc = (t) => String(t || '').replace(new RegExp(`<(\\s*\\/?\\s*(?:${TAGS})\\b)`, 'gi'), '＜$1');
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const EMPTY_SHOWN = Object.freeze({ accountId: '', chatKey: '', lastIncomingSig: '', target: '', jid: '', text: '' });

function suggestKey(accountId, chatKey, lastIncomingSig, target = '') {
  if (typeof accountId !== 'string' || !accountId) return '';
  if (typeof chatKey !== 'string' || !chatKey) return '';
  if (typeof lastIncomingSig !== 'string' || !lastIncomingSig) return '';
  const lang = typeof target === 'string' && target.trim() ? target.trim() : '英语';
  return `${accountId}\0${chatKey}\0${lastIncomingSig}\0${lang}`;
}

function suggestBody(suggestCtx) {
  return {
    v: SUGGEST_PROTOCOL,
    purpose: 'suggest',
    temperature: SUGGEST_TEMP,
    max_tokens: SUGGEST_MAX_TOKENS,
    suggestCtx,
  };
}

// 从当前对话最后 6-8 条消息组装零 PII 结构化上下文：
// 只保留 { who: 'in'|'out', text }，总字节严格 <= 8 KB，转义 XML 风格标签。
function buildSuggestContext({ msgs, target, now = Date.now() } = {}) {
  const lang = typeof target === 'string' && target.trim()
    ? esc(oneLine(target).slice(0, SUGGEST_TARGET_CHARS))
    : '英语';
  const today = ymd(new Date(now));
  const raw = Array.isArray(msgs) ? msgs : [];
  const baseBytes = Buffer.byteLength(JSON.stringify({ target: lang, today, chat: [] }), 'utf8');
  const maxChatBytes = Math.max(256, SUGGEST_CHAT_MAX_BYTES - baseBytes);
  const picked = [];
  for (let i = raw.length - 1; i >= 0 && picked.length < SUGGEST_MAX_MSGS; i -= 1) {
    const m = raw[i];
    if (!m || typeof m !== 'object' || typeof m.text !== 'string') continue;
    const text = esc(oneLine(m.text).slice(0, SUGGEST_ITEM_CHARS));
    if (!text) continue;
    const who = m.who === 'out' || m.out === true ? 'out' : 'in';
    const item = { who, text };
    const candidate = [item, ...picked];
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxChatBytes) {
      picked.unshift(item);
      continue;
    }
    if (!picked.length) {
      // 单条最新消息即超限时做字节级截断，确保仍能安全落在 8 KB 以内
      let lo = 1;
      let hi = text.length;
      let best = '';
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const cut = text.slice(0, mid);
        if (Buffer.byteLength(JSON.stringify([{ who, text: cut }]), 'utf8') <= maxChatBytes) {
          best = cut;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best) picked.push({ who, text: best });
    }
    break;
  }
  return { target: lang, today, chat: picked };
}

// 过滤模型响应：空串或包含「【」静默忽略
function sanitizeSuggest(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.replace(/\r\n/g, '\n').trim();
  if (!t || t.includes('【')) return '';
  return t.slice(0, SUGGEST_OUT_MAX);
}

// 统一的 Tab 上屏守卫（网页号、轻量号与单测共用）
function shouldAcceptTab(e, { focused = false, empty = false, hasSuggestion = false, composing = false } = {}) {
  if (!e || e.key !== 'Tab') return false;
  if (e.isComposing || e.keyCode === 229 || composing) return false;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
  return focused === true && empty === true && hasSuggestion === true;
}

class TabSuggest {
  constructor(deps = {}) {
    this.deps = {
      enabled: typeof deps.enabled === 'function' ? deps.enabled : () => false,
      fetch: typeof deps.fetch === 'function' ? deps.fetch : async () => '',
      onChange: typeof deps.onChange === 'function' ? deps.onChange : () => {},
      now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
      setTimer: typeof deps.setTimer === 'function' ? deps.setTimer : setTimeout,
      clearTimer: typeof deps.clearTimer === 'function' ? deps.clearTimer : clearTimeout,
      debounceMs: Number.isFinite(deps.debounceMs) && deps.debounceMs >= 0 ? deps.debounceMs : SUGGEST_DEBOUNCE_MS,
      cacheMax: Number.isInteger(deps.cacheMax) && deps.cacheMax > 0 ? deps.cacheMax : SUGGEST_CACHE_MAX,
    };
    this.cache = new Map(); // key -> text (LRU)
    this.dismissed = new Set(); // key (Esc 本轮忽略)
    this.ctx = { accountId: '', chatKey: '', lastIncomingSig: '', lastWho: '', msgs: [], target: '英语', jid: '' };
    this.composer = { accountId: '', empty: true, composing: false, focused: false };
    this.shown = { ...EMPTY_SHOWN };
    this.timer = null;
    this.pendingKey = '';
    this.inFlight = null; // { key, ac, gen }
    this.gen = 0;
  }

  cacheGet(key) {
    if (!key || !this.cache.has(key)) return '';
    const v = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, v);
    return v;
  }

  cacheSet(key, text) {
    if (!key || !text) return;
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, text);
    while (this.cache.size > this.deps.cacheMax) {
      this.cache.delete(this.cache.keys().next().value);
    }
  }

  markDismissed(key) {
    if (!key) return;
    if (this.dismissed.has(key)) this.dismissed.delete(key);
    this.dismissed.add(key);
    while (this.dismissed.size > SUGGEST_DISMISSED_MAX) {
      this.dismissed.delete(this.dismissed.values().next().value);
    }
  }

  currentKey() {
    if (this.ctx.lastWho !== 'in') return '';
    return suggestKey(this.ctx.accountId, this.ctx.chatKey, this.ctx.lastIncomingSig, this.ctx.target);
  }

  current() {
    return { ...this.shown };
  }

  emitShown(next) {
    const n = next && next.text
      ? {
        accountId: next.accountId || '',
        chatKey: next.chatKey || '',
        lastIncomingSig: next.lastIncomingSig || '',
        target: next.target || '',
        jid: next.jid || '',
        text: next.text,
      }
      : { ...EMPTY_SHOWN };
    if (
      n.accountId === this.shown.accountId
      && n.chatKey === this.shown.chatKey
      && n.lastIncomingSig === this.shown.lastIncomingSig
      && n.target === this.shown.target
      && n.jid === this.shown.jid
      && n.text === this.shown.text
    ) return;
    this.shown = n;
    this.deps.onChange({ ...n });
  }

  cancelPending() {
    if (this.timer) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    this.pendingKey = '';
    if (this.inFlight) {
      try { this.inFlight.ac.abort('cancel'); } catch {}
      this.inFlight = null;
    }
    this.gen += 1;
  }

  composerEligible() {
    if (!this.ctx.accountId) return false;
    if (this.composer.accountId && this.composer.accountId !== this.ctx.accountId) return false;
    return this.composer.empty === true && this.composer.composing !== true;
  }

  evaluate() {
    if (!this.deps.enabled()) {
      this.cancelPending();
      this.emitShown(EMPTY_SHOWN);
      return;
    }
    const key = this.currentKey();
    if (!key || !this.composerEligible() || this.dismissed.has(key)) {
      this.cancelPending();
      this.emitShown(EMPTY_SHOWN);
      return;
    }
    const cached = this.cacheGet(key);
    if (cached) {
      this.cancelPending();
      this.emitShown({
        accountId: this.ctx.accountId,
        chatKey: this.ctx.chatKey,
        lastIncomingSig: this.ctx.lastIncomingSig,
        target: this.ctx.target,
        jid: this.ctx.jid,
        text: cached,
      });
      return;
    }
    const shownKey = suggestKey(this.shown.accountId, this.shown.chatKey, this.shown.lastIncomingSig, this.shown.target);
    if (shownKey !== key) this.emitShown(EMPTY_SHOWN);
    if (this.inFlight && this.inFlight.key === key) return;
    if (this.timer && this.pendingKey === key) return;
    this.cancelPending();
    this.pendingKey = key;
    const snap = {
      accountId: this.ctx.accountId,
      chatKey: this.ctx.chatKey,
      lastIncomingSig: this.ctx.lastIncomingSig,
      target: this.ctx.target,
      jid: this.ctx.jid,
    };
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.pendingKey = '';
      this.runFetch(key, snap);
    }, this.deps.debounceMs);
  }

  async runFetch(key, snap) {
    if (!this.deps.enabled()) return;
    if (this.currentKey() !== key || !this.composerEligible() || this.dismissed.has(key)) return;
    const cached = this.cacheGet(key);
    if (cached) {
      this.emitShown({ ...snap, text: cached });
      return;
    }
    const suggestCtx = buildSuggestContext({ msgs: this.ctx.msgs, target: this.ctx.target, now: this.deps.now() });
    if (!suggestCtx.chat.length) return;
    const ac = new AbortController();
    const gen = ++this.gen;
    const run = { key, ac, gen };
    this.inFlight = run;
    let raw = '';
    try {
      raw = await this.deps.fetch(suggestCtx, ac.signal);
    } catch {
      raw = '';
    }
    if (this.inFlight === run) this.inFlight = null;
    if (ac.signal.aborted || gen !== this.gen) return;
    const text = sanitizeSuggest(raw);
    if (!text) return;
    if (!this.deps.enabled()) return;
    if (this.currentKey() !== key || !this.composerEligible() || this.dismissed.has(key)) return;
    this.cacheSet(key, text);
    this.emitShown({ ...snap, text });
  }

  updateChat({ accountId = '', chatKey = '', lastIncomingSig = '', lastWho = '', msgs = [], target = '英语', jid = '', empty, composing, focused } = {}) {
    const acc = typeof accountId === 'string' ? accountId : '';
    const ck = typeof chatKey === 'string' ? chatKey : '';
    const sig = typeof lastIncomingSig === 'string' ? lastIncomingSig : '';
    const who = lastWho === 'in' || lastWho === 'out' ? lastWho : '';
    const accChanged = acc !== this.ctx.accountId;
    this.ctx = {
      accountId: acc,
      chatKey: ck,
      lastIncomingSig: sig,
      lastWho: who,
      msgs: Array.isArray(msgs) ? msgs : [],
      target: typeof target === 'string' && target.trim() ? target.trim() : '英语',
      jid: typeof jid === 'string' ? jid : '',
    };
    if (accChanged) {
      this.composer = {
        accountId: acc,
        empty: typeof empty === 'boolean' ? empty : true,
        composing: typeof composing === 'boolean' ? composing : false,
        focused: typeof focused === 'boolean' ? focused : false,
      };
    } else {
      if (typeof empty === 'boolean') this.composer.empty = empty;
      if (typeof composing === 'boolean') this.composer.composing = composing;
      if (typeof focused === 'boolean') this.composer.focused = focused;
    }
    this.evaluate();
  }

  updateComposer({ accountId, empty, composing, focused } = {}) {
    const acc = typeof accountId === 'string' ? accountId : this.ctx.accountId;
    if (this.ctx.accountId && acc && acc !== this.ctx.accountId) return;
    this.composer = {
      accountId: acc || this.ctx.accountId,
      empty: typeof empty === 'boolean' ? empty : this.composer.empty,
      composing: typeof composing === 'boolean' ? composing : this.composer.composing,
      focused: typeof focused === 'boolean' ? focused : this.composer.focused,
    };
    this.evaluate();
  }

  dismiss({ accountId, chatKey, lastIncomingSig, target } = {}) {
    const key = suggestKey(
      accountId || this.shown.accountId || this.ctx.accountId,
      chatKey || this.shown.chatKey || this.ctx.chatKey,
      lastIncomingSig || this.shown.lastIncomingSig || this.ctx.lastIncomingSig,
      target || this.shown.target || this.ctx.target,
    );
    if (key) this.markDismissed(key);
    const active = this.currentKey();
    if (!key || key === active || key === suggestKey(this.shown.accountId, this.shown.chatKey, this.shown.lastIncomingSig, this.shown.target)) {
      this.cancelPending();
      this.emitShown(EMPTY_SHOWN);
    }
  }

  accept({ accountId, chatKey, lastIncomingSig, target } = {}) {
    if (!this.shown.text) return '';
    const shownKey = suggestKey(this.shown.accountId, this.shown.chatKey, this.shown.lastIncomingSig, this.shown.target);
    if (accountId && accountId !== this.shown.accountId) return '';
    if (chatKey && chatKey !== this.shown.chatKey) return '';
    if (lastIncomingSig && lastIncomingSig !== this.shown.lastIncomingSig) return '';
    if (target && target !== this.shown.target) return '';
    if (shownKey !== this.currentKey() || !this.composerEligible() || this.dismissed.has(shownKey)) return '';
    const text = this.shown.text;
    this.emitShown(EMPTY_SHOWN);
    return text;
  }

  refresh() {
    this.evaluate();
  }

  forgetAccount(accountId) {
    if (typeof accountId !== 'string' || !accountId) return;
    const prefix = `${accountId}\0`;
    for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
    for (const k of [...this.dismissed]) if (k.startsWith(prefix)) this.dismissed.delete(k);
    if (this.ctx.accountId === accountId) this.reset();
  }

  clearAll() {
    this.cache.clear();
    this.dismissed.clear();
    this.reset();
  }

  reset() {
    this.cancelPending();
    this.ctx = { accountId: '', chatKey: '', lastIncomingSig: '', lastWho: '', msgs: [], target: '英语', jid: '' };
    this.composer = { accountId: '', empty: true, composing: false, focused: false };
    this.emitShown(EMPTY_SHOWN);
  }
}

module.exports = {
  TabSuggest,
  buildSuggestContext,
  suggestBody,
  sanitizeSuggest,
  shouldAcceptTab,
  suggestKey,
  SUGGEST_PROTOCOL,
  SUGGEST_TEMP,
  SUGGEST_MAX_TOKENS,
  SUGGEST_MAX_MSGS,
  SUGGEST_CHAT_MAX_BYTES,
  SUGGEST_DEBOUNCE_MS,
  SUGGEST_CACHE_MAX,
};
