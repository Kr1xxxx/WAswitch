// 客户资料自动识别与后台发现的纯逻辑：消息清洗、客户消息指纹、字段规范化与差分、新建防覆盖预填、后台监听状态机。
// 纯 Node 模块，不碰 Electron，所有核心逻辑都在 scripts/check-crm-extract.js 里直测。
const crypto = require('crypto');

const EXTRACT_MODES = ['create', 'fill', 'watch'];
const EXTRACT_FIELDS = ['name', 'contact', 'email', 'payment_email', 'country', 'address', 'payment_method', 'product_type', 'note'];
const WATCH_FIELDS = ['email', 'payment_email', 'address'];
const PRODUCT_TYPES = ['密排', '假发', '对毛'];
const DEFAULT_PRODUCT_TYPE = '密排';
const PRODUCT_TYPE_ALIASES = { 睫毛: '密排' };

function normalizeProductType(raw, allowed) {
  if (typeof raw !== 'string') return '';
  let v = raw.trim();
  if (!v) return '';
  if (Object.prototype.hasOwnProperty.call(PRODUCT_TYPE_ALIASES, v)) v = PRODUCT_TYPE_ALIASES[v];
  const list = Array.isArray(allowed) && allowed.length ? allowed : PRODUCT_TYPES;
  return list.includes(v) ? v : '';
}

function resolveProductTypes(opts = {}) {
  if (!opts || typeof opts !== 'object') return PRODUCT_TYPES.slice();
  const can = opts.can && typeof opts.can === 'object' ? opts.can : null;
  const rawList = Array.isArray(opts.productTypes) && opts.productTypes.length
    ? opts.productTypes
    : Array.isArray(opts.product_types) && opts.product_types.length
      ? opts.product_types
      : (can && Array.isArray(can.product_types) && can.product_types.length ? can.product_types : null);
  if (rawList) {
    const seen = new Set();
    for (const item of rawList) {
      const n = normalizeProductType(item);
      if (n) seen.add(n);
    }
    const ordered = PRODUCT_TYPES.filter((t) => seen.has(t));
    if (ordered.length) return ordered;
  }
  const line = (opts.productLine && typeof opts.productLine === 'object' ? opts.productLine : null)
    || (opts.product_line && typeof opts.product_line === 'object' ? opts.product_line : null)
    || (can && can.productLine && typeof can.productLine === 'object' ? can.productLine : null)
    || (can && can.product_line && typeof can.product_line === 'object' ? can.product_line : null);
  const noWig = (line && line.wig === false) || (can && can.wig === false);
  return noWig ? PRODUCT_TYPES.filter((t) => t !== '假发') : PRODUCT_TYPES.slice();
}
const DEFAULT_PAYMENT_METHODS = ['阿里信保', 'PayPal', '电汇', 'Stripe', '现金'];

const FIELD_LABELS = {
  name: '品牌名',
  contact: '客户名',
  email: '邮箱',
  payment_email: '付款邮箱',
  country: '国家地区',
  address: '地址',
  payment_method: '客户付款方式',
  product_type: '产品类型',
  note: '客户备注',
};

const WATCH_HINTS = {
  email: '聊到新邮箱',
  payment_email: '聊到新付款邮箱',
  address: '聊到新地址',
};

const FIELD_LIMITS = {
  name: 200,
  contact: 200,
  email: 254,
  payment_email: 254,
  country: 100,
  address: 500,
  payment_method: 200,
  product_type: 20,
  note: 5000,
};

const MAX_CHAT_MSGS = 40;
const MAX_MSG_CHARS = 1000;
const MAX_CHAT_BYTES = 32 * 1024;
const MAX_DISMISSED = 500;
const MAX_WATCH_SEEN = 500;
const WATCH_DEBOUNCE_MS = 1200;

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

// 与 src/shell/crm-card.js 国家地区下拉框完全对齐的标准国家代码与固定中文名
const COUNTRY_CODES = [
  'CN HK MO TW JP KR KP IN ID MY SG TH VN PH BD PK LK NP BT MM LA KH BN TL AF IR IQ IL JO LB SY SA AE QA BH KW OM YE KZ KG UZ TJ TM MN AM AZ GE TR MV',
  'US CA MX PA CR GT BZ HN SV NI CU DO HT JM TT BS BB GD LC VC AG KN DM PR',
  'BR AR CL PE CO VE EC BO PY UY GY SR GF',
  'GB IE FR DE ES PT IT NL BE LU CH AT PL CZ SK HU RO BG GR CY MT SI HR RS BA ME MK AL XK EE LV LT FI SE NO DK IS UA BY MD RU VA SM LI MC AD',
  'ZA NG EG KE GH MA DZ TN LY SD SS ET UG TZ RW BI CD CG AO MZ ZM ZW BW NA SZ LS MG MU SC SN CI CM GA BF NE ML SO DJ ER GQ GM GN GW LR SL TG BJ CV CF TD MR ST KM MW RE YT EH',
  'AU NZ FJ PG SB VU WS TO KI TV NR PW FM MH NC PF GU AS MP CK NU',
].join(' ').split(' ');
const FIXED_COUNTRY_NAMES = { HK: '中国香港', MO: '中国澳门', TW: '中国台湾' };
const COUNTRY_ALIASES = {
  usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US', 'u.s.a': 'US', us: 'US', 'united states': 'US', 'united states of america': 'US', america: 'US',
  uk: 'GB', 'u.k.': 'GB', 'u.k': 'GB', gbr: 'GB', 'united kingdom': 'GB', 'great britain': 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB',
  holland: 'NL', netherlands: 'NL', nld: 'NL',
  uae: 'AE', 'u.a.e.': 'AE', 'u.a.e': 'AE', 'united arab emirates': 'AE',
  'south korea': 'KR', 'republic of korea': 'KR', korea: 'KR', kor: 'KR',
  'north korea': 'KP', dprk: 'KP',
  'czech republic': 'CZ', czechia: 'CZ', cze: 'CZ',
  russia: 'RU', 'russian federation': 'RU', rus: 'RU',
  vietnam: 'VN', 'viet nam': 'VN', vnm: 'VN',
  deutschland: 'DE', deu: 'DE', ger: 'DE',
  fra: 'FR', esp: 'ES', ita: 'IT', can: 'CA', aus: 'AU', nzl: 'NZ', swe: 'SE', che: 'CH', aut: 'AT', bel: 'BE', pol: 'PL', prt: 'PT', irl: 'IE', dnk: 'DK', nor: 'NO', fin: 'FI', mex: 'MX', bra: 'BR', zaf: 'ZA', jpn: 'JP', sgp: 'SG', mys: 'MY', tha: 'TH', phl: 'PH', idn: 'ID', ind: 'IN', chn: 'CN', china: 'CN', prc: 'CN',
  turkey: 'TR', turkiye: 'TR', 'türkiye': 'TR', tur: 'TR',
  'hong kong': 'HK', 香港: 'HK',
  macau: 'MO', macao: 'MO', 澳门: 'MO',
  taiwan: 'TW', 台湾: 'TW',
  'ivory coast': 'CI', "cote d'ivoire": 'CI', "côte d'ivoire": 'CI',
  swaziland: 'SZ', eswatini: 'SZ',
  burma: 'MM', myanmar: 'MM',
  'cape verde': 'CV', 'cabo verde': 'CV',
  'dr congo': 'CD', drc: 'CD', 'democratic republic of the congo': 'CD',
  'republic of the congo': 'CG',
  tanzania: 'TZ', bolivia: 'BO', venezuela: 'VE', iran: 'IR', syria: 'SY', laos: 'LA', brunei: 'BN', moldova: 'MD', macedonia: 'MK', 'north macedonia': 'MK', bosnia: 'BA', 'bosnia and herzegovina': 'BA',
};
let countryIndex = null;
function buildCountryIndex() {
  if (countryIndex) return countryIndex;
  let zhNames = null;
  let enNames = null;
  try { zhNames = new Intl.DisplayNames(['zh'], { type: 'region' }); } catch {}
  try { enNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch {}
  const codeToZh = new Map();
  const lookup = new Map();
  const putKey = (k, zh) => {
    const clean = String(k || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (clean && !lookup.has(clean)) lookup.set(clean, zh);
  };
  for (const code of COUNTRY_CODES) {
    let zh = FIXED_COUNTRY_NAMES[code] || '';
    if (!zh && zhNames) {
      try {
        const n = zhNames.of(code);
        if (n && !/^[A-Z]{2}$/.test(n)) zh = n;
      } catch {}
    }
    if (!zh) continue;
    codeToZh.set(code, zh);
    putKey(zh, zh);
    putKey(code, zh);
    if (enNames) {
      try {
        const en = enNames.of(code);
        if (en && !/^[A-Z]{2}$/.test(en)) putKey(en, zh);
      } catch {}
    }
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
    const zh = codeToZh.get(code);
    if (zh) putKey(alias, zh);
  }
  countryIndex = { codeToZh, lookup };
  return countryIndex;
}
function normalizeCountry(raw, customCountryName) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const { codeToZh, lookup } = buildCountryIndex();
  const key = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const hit = lookup.get(key)
    || lookup.get(key.replace(/^the\s+/, ''))
    || lookup.get(key.replace(/\./g, ''))
    || lookup.get(key.replace(/^the\s+/, '').replace(/\./g, ''));
  if (hit) return hit;
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    const cc = trimmed.toUpperCase();
    if (codeToZh.has(cc)) return codeToZh.get(cc);
    if (typeof customCountryName === 'function') return customCountryName(cc) || '';
  }
  return '';
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const trimText = (v) => (v === undefined || v === null ? '' : String(v).trim());

// 把网页号或轻量号的消息列表整理成接口要的 [{ who: 'in' | 'out', text }]（最多 40 条，按字节上限保留最新）
function buildChatPayload(msgs, { maxMsgs = MAX_CHAT_MSGS, maxChars = MAX_MSG_CHARS, maxBytes = MAX_CHAT_BYTES } = {}) {
  if (!Array.isArray(msgs) || !msgs.length) return [];
  const capMsgs = Number.isInteger(maxMsgs) && maxMsgs > 0 ? Math.min(maxMsgs, MAX_CHAT_MSGS) : MAX_CHAT_MSGS;
  const capChars = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_MSG_CHARS;
  const capBytes = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_CHAT_BYTES;

  const cleaned = [];
  for (const m of msgs) {
    if (!isObj(m)) continue;
    const rawText = typeof m.text === 'string' ? m.text.trim() : '';
    if (!rawText) continue;
    let who = '';
    if (m.who === 'in' || m.who === 'out') who = m.who;
    else if (typeof m.out === 'boolean') who = m.out ? 'out' : 'in';
    else if (typeof m.me === 'boolean') who = m.me ? 'out' : 'in';
    else continue;
    cleaned.push({ who, text: rawText.slice(0, capChars) });
  }
  if (!cleaned.length) return [];

  const sliced = cleaned.slice(-capMsgs);
  const kept = [];
  let bytes = 2; // []
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const item = sliced[i];
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (kept.length ? 1 : 0);
    if (bytes + itemBytes > capBytes) break;
    kept.push(item);
    bytes += itemBytes;
  }
  kept.reverse();
  return kept;
}

// 客户（who === 'in'）最新消息的稳定指纹：我方发言或页面重绘不会改它，客户新发消息会变
function lastIncomingFingerprint(msgs) {
  if (!Array.isArray(msgs) || !msgs.length) return '';
  let last = null;
  let inCount = 0;
  for (const m of msgs) {
    if (!isObj(m)) continue;
    const text = typeof m.text === 'string' ? m.text.trim() : '';
    if (!text) continue;
    const isIn = m.who === 'in' || (m.who === undefined && m.out === false) || (m.who === undefined && m.out === undefined && m.me === false);
    if (!isIn) continue;
    inCount += 1;
    last = { id: typeof m.raw === 'string' && m.raw ? m.raw : (typeof m.id === 'string' ? m.id : ''), text };
  }
  if (!last) return '';
  const normText = last.text.replace(/\s+/g, ' ').slice(0, 500);
  const raw = `${inCount}|${last.id}|${normText}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

// 校验并规整单个提取字段，不合法或为空返回 ''
function normalizeFieldValue(key, raw, opts = {}) {
  const { paymentMethods = DEFAULT_PAYMENT_METHODS, countryName } = opts || {};
  if (typeof raw !== 'string') return '';
  const v = raw.trim();
  if (!v) return '';
  const max = FIELD_LIMITS[key];
  if (!max || v.length > max) return '';

  if (key === 'note') {
    if (CONTROL_RE.test(v)) return '';
    return v;
  }
  if (SINGLE_LINE_CONTROL_RE.test(v)) return '';
  if (key === 'name' && v === '__proto__') return '';
  if (key === 'email' || key === 'payment_email') {
    return EMAIL_RE.test(v) ? v : '';
  }
  if (key === 'product_type') {
    return normalizeProductType(v, resolveProductTypes(opts));
  }
  if (key === 'payment_method') {
    const allowed = Array.isArray(paymentMethods) && paymentMethods.length ? paymentMethods : DEFAULT_PAYMENT_METHODS;
    return allowed.includes(v) ? v : '';
  }
  if (key === 'country') {
    return normalizeCountry(v, countryName);
  }
  return v;
}

function cleanExtractFields(rawFields, opts = {}) {
  const out = {};
  if (!isObj(rawFields)) return out;
  for (const key of EXTRACT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(rawFields, key)) continue;
    const v = normalizeFieldValue(key, rawFields[key], opts);
    if (v) out[key] = v;
  }
  return out;
}

// 用于字段等价比较的归一化值
function normalizeCompare(key, val) {
  const s = trimText(val);
  if (!s) return '';
  if (key === 'email' || key === 'payment_email') return s.toLowerCase();
  if (key === 'product_type') return normalizeProductType(s) || s;
  if (key === 'payment_method') return s;
  return s.replace(/\s+/g, ' ');
}

// 老客「从聊天补全」：仅返回允许编辑且与当前档案不同（新增或变化）的字段
function diffFillFields(customer, extractedFields, opts = {}) {
  if (!isObj(customer) || !isObj(extractedFields)) return [];
  const { editable } = opts || {};
  const cleaned = cleanExtractFields(extractedFields, opts);
  const allow = Array.isArray(editable) ? new Set(editable) : null;
  const out = [];
  for (const key of EXTRACT_FIELDS) {
    if (key === 'name') continue; // 老客品牌名不可在编辑态修改
    if (allow && !allow.has(key)) continue;
    const nextVal = cleaned[key];
    if (!nextVal) continue;
    const curVal = trimText(customer[key]);
    if (normalizeCompare(key, curVal) === normalizeCompare(key, nextVal)) continue;
    out.push({
      key,
      label: FIELD_LABELS[key] || key,
      current: curVal,
      value: nextVal,
    });
  }
  return out;
}

// 本会话有界忽略集合：按 (jid, field, normalizedValue) 记录
class DismissedSet {
  constructor(max = MAX_DISMISSED) {
    this.max = max;
    this.set = new Set();
  }

  key(jid, field, value) {
    const j = trimText(jid);
    const f = trimText(field);
    const v = normalizeCompare(f, value);
    if (!j || !f || !v) return '';
    return `${j}|${f}|${v}`;
  }

  has(jid, field, value) {
    const k = this.key(jid, field, value);
    return !!k && this.set.has(k);
  }

  add(jid, field, value) {
    const k = this.key(jid, field, value);
    if (!k) return false;
    if (this.set.has(k)) {
      this.set.delete(k);
      this.set.add(k);
      return true;
    }
    if (this.set.size >= this.max) {
      const oldest = this.set.values().next().value;
      if (oldest !== undefined) this.set.delete(oldest);
    }
    this.set.add(k);
    return true;
  }

  clear() {
    this.set.clear();
  }

  get size() {
    return this.set.size;
  }
}

// 后台静默发现（mode: 'watch'）：只看 email / payment_email / address，剔除相同项与已忽略项
function diffWatchFields(customer, extractedFields, { editable, dismissed, jid } = {}) {
  if (!isObj(customer) || !isObj(extractedFields)) return [];
  const cleaned = cleanExtractFields(extractedFields);
  const allow = Array.isArray(editable) ? new Set(editable) : null;
  const out = [];
  for (const key of WATCH_FIELDS) {
    if (allow && !allow.has(key)) continue;
    const nextVal = cleaned[key];
    if (!nextVal) continue;
    const curVal = trimText(customer[key]);
    if (normalizeCompare(key, curVal) === normalizeCompare(key, nextVal)) continue;
    if (dismissed && typeof dismissed.has === 'function' && dismissed.has(jid, key, nextVal)) continue;
    out.push({
      key,
      label: FIELD_LABELS[key] || key,
      hintTitle: WATCH_HINTS[key] || FIELD_LABELS[key] || key,
      current: curVal,
      value: nextVal,
    });
  }
  return out;
}

const CREATE_MORE_KEYS = new Set(['email', 'product_type', 'tags', 'note', 'address', 'payment_method', 'payment_email']);

// 新客建档自动预填：严格保护用户手改过的 dirtyFields，绝不覆盖
function applyCreatePrefill(formState, extractedFields, dirtyFields, opts = {}) {
  if (!isObj(formState) || !isObj(extractedFields)) return { appliedKeys: [], expandedMore: false };
  const dirty = dirtyFields instanceof Set ? dirtyFields : new Set(Array.isArray(dirtyFields) ? dirtyFields : []);
  const cleaned = cleanExtractFields(extractedFields, opts);
  const keys = Array.isArray(formState.keys) ? formState.keys : [];
  const appliedKeys = [];
  let expandedMore = false;

  if (cleaned.name && !dirty.has('name')) {
    formState.name = cleaned.name;
    appliedKeys.push('name');
  }
  if (!isObj(formState.val)) formState.val = {};
  for (const key of EXTRACT_FIELDS) {
    if (key === 'name') continue;
    if (!keys.includes(key)) continue;
    if (dirty.has(key)) continue;
    const v = cleaned[key];
    if (!v) continue;
    formState.val[key] = v;
    appliedKeys.push(key);
    if (CREATE_MORE_KEYS.has(key)) expandedMore = true;
  }
  return { appliedKeys, expandedMore };
}

// 后台静默监听状态机（mode: 'watch'）：防抖 + (accountId, jid, lastInMsgFingerprint) 去重 + 单飞 + AbortController + 竞态保护
class WatchController {
  constructor({ extract, onChange, debounceMs = WATCH_DEBOUNCE_MS, maxSeen = MAX_WATCH_SEEN, maxDismissed = MAX_DISMISSED, timers } = {}) {
    this.extract = extract;
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.debounceMs = debounceMs;
    this.maxSeen = maxSeen;
    this.timers = timers || { setTimeout, clearTimeout };
    this.seen = new Set();
    this.dismissed = new DismissedSet(maxDismissed);
    this.epoch = 0;
    this.timer = null;
    this.pending = null;
    this.inflight = null; // { key, epoch, ac, promise }
    this.active = null; // { accountId, peer, jid, customerId, customerVersion, items }
  }

  _rememberSeen(key) {
    if (this.seen.has(key)) return;
    if (this.seen.size >= this.maxSeen) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.add(key);
  }

  _clearTimer() {
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }

  _abortInflight() {
    if (!this.inflight) return;
    const prev = this.inflight;
    this.inflight = null;
    try { prev.ac.abort('cancelled'); } catch {}
  }

  invalidate({ clearSession = false, notify = false, accountId } = {}) {
    const hadActive = !!this.active;
    const prevAcc = this.active ? this.active.accountId : accountId;
    this.epoch += 1;
    this._clearTimer();
    this._abortInflight();
    this.active = null;
    if (clearSession) {
      this.seen.clear();
      this.dismissed.clear();
    }
    if (notify && hadActive && prevAcc) this.onChange(prevAcc);
  }

  clearForChatChange(accountId, { notify = false } = {}) {
    this.invalidate({ clearSession: false, notify, accountId });
  }

  // 当客户档案或权限变化时即时清理或收敛当前提示条
  reconcile({ accountId, peer, jid, customer, can, notify = false } = {}) {
    if (!this.active) return false;
    const a = this.active;
    const editable = can && Array.isArray(can.editable) ? can.editable : [];
    const allowed = !!(can && can.save && WATCH_FIELDS.some((k) => editable.includes(k)));
    if (!allowed || !customer || a.accountId !== accountId || a.peer !== peer || a.jid !== jid || a.customerId !== customer.id) {
      const prevAcc = a.accountId;
      this.active = null;
      if (notify) this.onChange(prevAcc);
      return true;
    }
    const raw = {};
    for (const item of a.items) raw[item.key] = item.value;
    const kept = diffWatchFields(customer, raw, { editable, dismissed: this.dismissed, jid });
    if (!kept.length) {
      const prevAcc = a.accountId;
      this.active = null;
      if (notify) this.onChange(prevAcc);
      return true;
    }
    const same = kept.length === a.items.length && kept.every((x, i) => x.key === a.items[i].key && x.value === a.items[i].value && x.current === a.items[i].current);
    if (!same || a.customerVersion !== customer.version) {
      this.active = { ...a, customerVersion: customer.version, items: kept };
      if (notify) this.onChange(a.accountId);
      return true;
    }
    return false;
  }

  dismiss({ accountId, peer, jid, items } = {}) {
    const targetJid = trimText(jid || (this.active && this.active.jid));
    const list = Array.isArray(items) && items.length ? items : (this.active ? this.active.items : []);
    for (const item of list) {
      if (item && item.key && item.value) this.dismissed.add(targetJid, item.key, item.value);
    }
    if (!this.active) return false;
    if ((accountId && this.active.accountId !== accountId) || (peer && this.active.peer !== peer) || (targetJid && this.active.jid !== targetJid)) {
      return false;
    }
    const remaining = this.active.items.filter((x) => !this.dismissed.has(this.active.jid, x.key, x.value));
    const acc = this.active.accountId;
    this.active = remaining.length ? { ...this.active, items: remaining } : null;
    this.onChange(acc);
    return true;
  }

  forState({ accountId, peer, jid, customer, can } = {}) {
    if (!this.active) return null;
    const a = this.active;
    const editable = can && Array.isArray(can.editable) ? can.editable : [];
    if (!can || !can.save || !customer) return null;
    if (a.accountId !== accountId || a.peer !== peer || a.jid !== jid || a.customerId !== customer.id) return null;
    const raw = {};
    for (const item of a.items) raw[item.key] = item.value;
    const items = diffWatchFields(customer, raw, { editable, dismissed: this.dismissed, jid });
    if (!items.length) return null;
    return {
      accountId: a.accountId,
      peer: a.peer,
      jid: a.jid,
      customerId: customer.id,
      customerVersion: customer.version,
      items,
    };
  }

  observe({ accountId, peer, jid, customer, can, msgs, verify } = {}) {
    if (!accountId || !peer || !jid || !isObj(customer) || !customer.id) return false;
    const editable = can && Array.isArray(can.editable) ? can.editable : [];
    if (!can || !can.save || !WATCH_FIELDS.some((k) => editable.includes(k))) {
      this.reconcile({ accountId, peer, jid, customer, can, notify: true });
      return false;
    }
    const fp = lastIncomingFingerprint(msgs);
    if (!fp) return false;
    const watchKey = `${accountId}|${jid}|${fp}`;
    if (this.seen.has(watchKey)) return false;
    if (this.inflight && this.inflight.key === watchKey) return false;
    if (this.pending && this.pending.key === watchKey) return false;

    const chat = buildChatPayload(msgs);
    if (!chat.length) return false;

    const myEpoch = this.epoch;
    this._clearTimer();
    const job = { key: watchKey, epoch: myEpoch, accountId, peer, jid, customer, can, chat, verify };
    this.pending = job;

    const run = () => {
      this.timer = null;
      if (this.pending !== job) return;
      this.pending = null;
      if (this.epoch !== myEpoch) return;
      if (typeof job.verify === 'function' && !job.verify()) return;
      if (this.seen.has(watchKey)) return;
      this._start(job);
    };

    if (this.debounceMs <= 0) run();
    else this.timer = this.timers.setTimeout(run, this.debounceMs);
    return true;
  }

  _start(job) {
    this._abortInflight();
    const ac = new AbortController();
    this._rememberSeen(job.key);
    const run = { key: job.key, epoch: job.epoch, ac, promise: null };
    run.promise = (async () => {
      let res = null;
      try {
        res = await this.extract('watch', job.chat, ac.signal);
      } catch {
        res = null;
      }
      if (ac.signal.aborted || this.epoch !== job.epoch) {
        this.seen.delete(job.key);
        return;
      }
      const latest = typeof job.verify === 'function' ? job.verify() : true;
      if (!latest) {
        this.seen.delete(job.key);
        return;
      }
      if (!res || !res.ok || res.skipped === true) return;
      const curCustomer = (isObj(latest) && latest.customer) || job.customer;
      const curCan = (isObj(latest) && latest.can) || job.can;
      if (!curCustomer || curCustomer.id !== job.customer.id || !curCan || !curCan.save) return;
      const items = diffWatchFields(curCustomer, res.fields, { editable: curCan.editable, dismissed: this.dismissed, jid: job.jid });
      if (!items.length) return;
      this.active = {
        accountId: job.accountId,
        peer: job.peer,
        jid: job.jid,
        customerId: curCustomer.id,
        customerVersion: curCustomer.version,
        items,
      };
      this.onChange(job.accountId);
    })().finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
  }

  settle() {
    return this.inflight ? this.inflight.promise : Promise.resolve();
  }
}

module.exports = {
  EXTRACT_MODES,
  EXTRACT_FIELDS,
  WATCH_FIELDS,
  PRODUCT_TYPES,
  DEFAULT_PRODUCT_TYPE,
  normalizeProductType,
  resolveProductTypes,
  DEFAULT_PAYMENT_METHODS,
  FIELD_LABELS,
  WATCH_HINTS,
  FIELD_LIMITS,
  MAX_CHAT_MSGS,
  MAX_MSG_CHARS,
  MAX_CHAT_BYTES,
  MAX_DISMISSED,
  MAX_WATCH_SEEN,
  WATCH_DEBOUNCE_MS,
  buildChatPayload,
  lastIncomingFingerprint,
  normalizeCountry,
  normalizeFieldValue,
  cleanExtractFields,
  normalizeCompare,
  diffFillFields,
  diffWatchFields,
  applyCreatePrefill,
  DismissedSet,
  WatchController,
};
