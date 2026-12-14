// 工作台「客户资料」页签最上面的来财客户卡（2026-12-04）。只照来财发来的 card 画，不自己决定显示什么；
// 下次跟进（计划日程）、编辑表单、新建表单是 WAswitch 自己的。查询、保存、新建都在主进程做（src/crm/），
// 这里只画和收输入：window.CrmCard.create(api) → { mount(host), update(state), busy(), tick(now) }。
// api: { save(req), create(req), refresh(force), openLink(url), copy(text), now?() }，都可以返回 Promise。
// 颜色用来财的 --lai-* 变量（crm-card.css 第一段 :root，shen 12-04 定的例外）。纯函数在下面单独导出给 node 测。
(function (root) {
'use strict';

// ---------- 纯函数 ----------

const pad2 = (n) => String(n).padStart(2, '0');
const DAY = 86400000;
const localDayNumber = (t) => Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / DAY;

// 客户当地时间：zone {iana} 或 {offset_min}；now 是毫秒。和电脑今天不是同一天时前面加「昨天 」「明天 」或「12/05 」。
// 返回 { text, day }（day：当地 8 点到 21 点前），认不出时 null。
function clock(zone, now) {
  if (!zone || typeof zone !== 'object') return null;
  const t = new Date(now);
  let y, mo, d, hh, mm;
  if (typeof zone.iana === 'string' && zone.iana) {
    try {
      const p = {};
      for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: zone.iana, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t)) p[x.type] = x.value;
      y = Number(p.year); mo = Number(p.month); d = Number(p.day); hh = Number(p.hour) % 24; mm = Number(p.minute);
    } catch (_) { return null; }
  } else if (typeof zone.offset_min === 'number' && Number.isFinite(zone.offset_min)) {
    const s = new Date(t.getTime() + zone.offset_min * 60000);
    y = s.getUTCFullYear(); mo = s.getUTCMonth() + 1; d = s.getUTCDate(); hh = s.getUTCHours(); mm = s.getUTCMinutes();
  } else return null;
  if (![y, mo, d, hh, mm].every(Number.isFinite)) return null;
  const diff = Math.round(Date.UTC(y, mo - 1, d) / DAY - localDayNumber(t));
  const prefix = diff === 0 ? '' : diff === -1 ? '昨天 ' : diff === 1 ? '明天 ' : `${pad2(mo)}/${pad2(d)} `;
  return { text: `${prefix}${pad2(hh)}:${pad2(mm)}`, day: hh >= 8 && hh < 21 };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// 'YYYY-MM-DD' 离电脑今天几天（按本地日历），不是日期时 null
function daysFromToday(date, now) {
  const m = DATE.exec(String(date || ''));
  if (!m) return null;
  return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY - localDayNumber(new Date(now)));
}
const shortDay = (date) => { const m = DATE.exec(String(date || '')); return m ? `${m[2]}/${m[3]}` : String(date || ''); };
// 计划日程上的小标签：今天（提醒色）、鸽了 N 天（红），其余没有
function scheduleTag(date, now) {
  const n = daysFromToday(date, now);
  if (n === null || n > 0) return null;
  return n === 0 ? { text: '今天', bad: false } : { text: `鸽了 ${-n} 天`, bad: true };
}
// 从电脑今天往后数 n 天的 'YYYY-MM-DD'
function dayAfter(now, n) {
  const t = new Date(now);
  const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + n);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const FOLLOW_OPTIONS = [['明天', 1], ['3 天后', 3], ['1 周后', 7], ['2 周后', 14]];
function followOptions(now) { return FOLLOW_OPTIONS.map(([label, n]) => ({ label, value: dayAfter(now, n) })); }

// 客户等级圆标：圆的底色、边和字色（来财的颜色，--lai-level-*）
const LEVELS = {
  A: { fill: 'var(--lai-level-a)', line: '', ink: 'var(--lai-level-ink)' },
  B: { fill: 'var(--lai-level-b)', line: '', ink: 'var(--lai-level-ink)' },
  C: { fill: 'var(--lai-level-c)', line: '', ink: 'var(--lai-level-c-ink)' },
  D: { fill: 'var(--lai-level-d)', line: 'var(--lai-level-d-line)', ink: 'var(--lai-level-d-ink)' },
  E: { fill: '', line: 'var(--lai-level-e-line)', ink: 'var(--lai-level-e-ink)' },
  F: { fill: '', line: 'var(--lai-level-f-line)', ink: 'var(--lai-level-f-ink)' },
};
function levelStyle(grade) { return LEVELS[grade] || LEVELS.F; }

// 国家地区：和来财网页一样只存列表里的中文名，按洲排
const CONTINENTS = [
  ['亚洲', 'CN HK MO TW JP KR KP IN ID MY SG TH VN PH BD PK LK NP BT MM LA KH BN TL AF IR IQ IL JO LB SY SA AE QA BH KW OM YE KZ KG UZ TJ TM MN AM AZ GE TR MV'],
  ['北美洲', 'US CA MX PA CR GT BZ HN SV NI CU DO HT JM TT BS BB GD LC VC AG KN DM PR'],
  ['南美洲', 'BR AR CL PE CO VE EC BO PY UY GY SR GF'],
  ['欧洲', 'GB IE FR DE ES PT IT NL BE LU CH AT PL CZ SK HU RO BG GR CY MT SI HR RS BA ME MK AL XK EE LV LT FI SE NO DK IS UA BY MD RU VA SM LI MC AD'],
  ['非洲', 'ZA NG EG KE GH MA DZ TN LY SD SS ET UG TZ RW BI CD CG AO MZ ZM ZW BW NA SZ LS MG MU SC SN CI CM GA BF NE ML SO DJ ER GQ GM GN GW LR SL TG BJ CV CF TD MR ST KM MW RE YT EH'],
  ['大洋洲', 'AU NZ FJ PG SB VU WS TO KI TV NR PW FM MH NC PF GU AS MP CK NU'],
];
const FIXED_NAMES = { HK: '中国香港', MO: '中国澳门', TW: '中国台湾' };
let regionNames = null;
function countryName(code) {
  const cc = String(code || '').toUpperCase();
  if (FIXED_NAMES[cc]) return FIXED_NAMES[cc];
  try {
    if (!regionNames) regionNames = new Intl.DisplayNames(['zh'], { type: 'region' });
    const name = regionNames.of(cc);
    return name && !/^[A-Z]{2}$/.test(name) ? name : '';
  } catch (_) { return ''; }
}
// [{ label: '亚洲', items: [{ code, name }] }]；认不出的代码去掉，同名的只留第一个
let groupsCache = null;
function countryGroups() {
  if (groupsCache) return groupsCache;
  const seen = new Set();
  groupsCache = CONTINENTS.map(([label, codes]) => ({
    label,
    items: codes.split(' ').map((code) => ({ code, name: countryName(code) })).filter((x) => x.name && !seen.has(x.name) && seen.add(x.name)),
  }));
  return groupsCache;
}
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
let countryLookupCache = null;
function normalizeCountry(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!countryLookupCache) {
    let enNames = null;
    try { enNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (_) {}
    const codeToZh = new Map();
    const map = new Map();
    const put = (k, zh) => {
      const clean = String(k || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (clean && !map.has(clean)) map.set(clean, zh);
    };
    for (const g of countryGroups()) {
      for (const item of g.items) {
        codeToZh.set(item.code, item.name);
        put(item.name, item.name);
        put(item.code, item.name);
        if (enNames) {
          try {
            const en = enNames.of(item.code);
            if (en && !/^[A-Z]{2}$/.test(en)) put(en, item.name);
          } catch (_) {}
        }
      }
    }
    for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
      const zh = codeToZh.get(code);
      if (zh) put(alias, zh);
    }
    countryLookupCache = map;
  }
  const key = trimmed.toLowerCase().replace(/\s+/g, ' ');
  return countryLookupCache.get(key)
    || countryLookupCache.get(key.replace(/^the\s+/, ''))
    || countryLookupCache.get(key.replace(/\./g, ''))
    || countryLookupCache.get(key.replace(/^the\s+/, '').replace(/\./g, ''))
    || '';
}
// 已存的值不在列表里时照原样多一项，返回 { groups, extra }
function countryList(stored) {
  const groups = countryGroups();
  const v = String(stored || '').trim();
  const known = v && groups.some((g) => g.items.some((x) => x.name === v));
  return { groups, extra: v && !known ? v : '' };
}

// 和来财 readFields 一样的检查（服务器 device-customers.mjs）。返回 { 键: '格式不对' }，空对象就是都对。
const LIMITS = { contact: 200, country: 100, address: 500, note: 5000, payment_method: 200, product_type: 20, phone: 40, phones: 10, email: 254, payment_email: 254, tags: 20, tag: 40, name: 200 };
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
function productTypesFor(src) {
  if (!src || typeof src !== 'object') return PRODUCT_TYPES.slice();
  const can = src.can && typeof src.can === 'object' ? src.can : null;
  const noWig = [src.productLine, src.product_line, can && can.productLine, can && can.product_line]
    .some((l) => l && typeof l === 'object' && l.wig === false)
    || Boolean(can && can.wig === false);
  const rawList = Array.isArray(src.productTypes) && src.productTypes.length
    ? src.productTypes
    : Array.isArray(src.product_types) && src.product_types.length
      ? src.product_types
      : (can && Array.isArray(can.product_types) && can.product_types.length ? can.product_types : null);
  let base = PRODUCT_TYPES.slice();
  if (rawList) {
    const seen = new Set();
    for (const item of rawList) {
      const n = normalizeProductType(item);
      if (n) seen.add(n);
    }
    const ordered = PRODUCT_TYPES.filter((t) => seen.has(t));
    if (ordered.length) base = ordered;
  }
  return noWig ? base.filter((t) => t !== '假发') : base;
}
const PHONE = /^[0-9 +().-]*$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const BAD = '格式不对';
const phoneOk = (v) => typeof v === 'string' && v.trim().length <= LIMITS.phone && PHONE.test(v.trim()) && (!v.trim() || /\d/.test(v));
function dateOk(t) {
  if (!t) return true;
  const m = DATE.exec(t);
  if (!m || Number(m[1]) < 1) return false;
  const d = new Date(`${t}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === t;
}
function validate(fields, opts = {}) {
  const errs = {};
  const txt = (v, max) => typeof v === 'string' && v.trim().length <= max;
  for (const [key, v] of Object.entries(fields || {})) {
    let ok = true;
    if (key === 'contact' || key === 'country' || key === 'address' || key === 'note' || key === 'payment_method') ok = txt(v, LIMITS[key]);
    else if (key === 'product_type') {
      const allowed = Array.isArray(opts.productTypes) && opts.productTypes.length ? opts.productTypes : PRODUCT_TYPES;
      ok = typeof v === 'string' && (v.trim() === '' || Boolean(normalizeProductType(v, allowed)));
    }
    else if (key === 'phone') ok = phoneOk(v);
    else if (key === 'additional_phones') ok = Array.isArray(v) && v.length <= LIMITS.phones && v.every(phoneOk);
    else if (key === 'email' || key === 'payment_email') ok = txt(v, LIMITS.email) && (!v.trim() || EMAIL.test(v.trim()));
    else if (key === 'tags') ok = Array.isArray(v) && v.length <= LIMITS.tags && v.every((t) => typeof t === 'string' && t.trim().length <= LIMITS.tag);
    else if (key === 'next_follow') ok = typeof v === 'string' && v.trim().length <= 10 && dateOk(v.trim());
    else ok = false; // 不认识的键服务器回 bad_field
    if (!ok) errs[key] = BAD;
  }
  if (opts.create) {
    const name = typeof opts.name === 'string' ? opts.name.trim() : '';
    if (!name || name.length > LIMITS.name || CONTROL.test(name) || name === '__proto__') errs.name = BAD;
  }
  return errs;
}

// 标签：去空、去掉大小写相同的重复，留第一个（和来财一样）
function tagList(v) {
  const seen = new Set();
  return (Array.isArray(v) ? v : []).map((t) => String(t).trim()).filter((t) => { const k = t.toLowerCase(); if (!t || seen.has(k)) return false; seen.add(k); return true; });
}
const textOf = (v) => (v === undefined || v === null ? '' : String(v).trim());
const listOf = (v) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
function norm(key, v) {
  if (key === 'tags') return tagList(v);
  if (key === 'additional_phones') return listOf(v);
  if (key === 'product_type') {
    const s = textOf(v);
    return normalizeProductType(s) || s;
  }
  return textOf(v);
}
// 只留改过的键：{ 键: 新值 }。base 是打开表单时看到的值，form 是现在框里的值，keys 是能改的键
function diff(base, form, keys) {
  const out = {};
  for (const key of keys) {
    if (!form || !Object.prototype.hasOwnProperty.call(form, key)) continue;
    const a = norm(key, base && base[key]);
    const b = norm(key, form[key]);
    if (JSON.stringify(a) !== JSON.stringify(b)) out[key] = b;
  }
  return out;
}

// 翻译页页签下面那一条用的：{ name, stage, follow } 或 { create: true } 或 null
function stripInfo(state, now) {
  if (!state || !state.on || state.chat !== 'peer') return null;
  const list = Array.isArray(state.customers) ? state.customers : [];
  if (list.length) {
    const c = list[0];
    const n = daysFromToday(c.next_follow, now);
    const follow = n === null ? '' : n === 0 ? '今天' : n === 1 ? '明天' : shortDay(c.next_follow);
    return { name: textOf(c.name), stage: textOf(c.stage), follow };
  }
  if (state.phase === 'ready' && state.can && state.can.create && !state.taken) return { create: true };
  return null;
}

// 聊天识别字段清洗、差分与防覆盖预填（与 src/crm/extract.js 口径一致，纯函数可单测）
const EXTRACT_ORDER = ['name', 'contact', 'email', 'payment_email', 'country', 'address', 'payment_method', 'product_type', 'note'];
const EXTRACT_LABELS = {
  name: '品牌名',
  contact: '联系人',
  email: '邮箱',
  payment_email: '付款邮箱',
  country: '国家地区',
  address: '地址',
  payment_method: '常用收款方式',
  product_type: '主营产品',
  note: '客户备注',
};
const CREATE_MORE_SET = new Set(['email', 'product_type', 'tags', 'note', 'address', 'payment_method', 'payment_email']);
const VALID_PAY = ['阿里信保', 'PayPal', '电汇', 'Stripe', '现金'];
// eslint-disable-next-line no-control-regex
const NOTE_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function cleanExtractVal(key, raw, paymentMethods, productTypes) {
  if (typeof raw !== 'string') return '';
  let v = raw.trim();
  if (!v) return '';
  const max = LIMITS[key];
  if (!max || v.length > max) return '';
  if (key === 'note' || key === 'address') {
    const clean = v.replace(/\r\n?/g, '\n');
    return NOTE_CTRL.test(clean) ? '' : clean;
  }
  if (CONTROL.test(v)) return '';
  if (key === 'name' && v === '__proto__') return '';
  if (key === 'email' || key === 'payment_email') return EMAIL.test(v) ? v : '';
  if (key === 'product_type') return normalizeProductType(v, productTypes);
  if (key === 'payment_method') {
    const list = Array.isArray(paymentMethods) && paymentMethods.length ? paymentMethods : VALID_PAY;
    return list.includes(v) ? v : '';
  }
  if (key === 'country') return normalizeCountry(v);
  return v;
}
function normCompare(key, v) {
  const s = textOf(v);
  if (!s) return '';
  if (key === 'email' || key === 'payment_email') return s.toLowerCase();
  if (key === 'product_type') return normalizeProductType(s) || s;
  if (key === 'payment_method') return s;
  return s.replace(/\s+/g, ' ');
}
function diffFill(customer, extractedFields, editableKeys, paymentMethods, productTypes) {
  if (!customer || !extractedFields || typeof extractedFields !== 'object') return [];
  const allow = Array.isArray(editableKeys) ? new Set(editableKeys) : null;
  const out = [];
  for (const key of EXTRACT_ORDER) {
    if (key === 'name') continue;
    if (allow && !allow.has(key)) continue;
    const val = cleanExtractVal(key, extractedFields[key], paymentMethods, productTypes);
    if (!val) continue;
    const cur = textOf(customer[key]);
    if (normCompare(key, cur) === normCompare(key, val)) continue;
    out.push({ key, label: EXTRACT_LABELS[key] || key, current: cur, value: val });
  }
  return out;
}
function applyPrefill(formState, extractedFields, dirtyFields, paymentMethods, productTypes) {
  if (!formState || !extractedFields || typeof extractedFields !== 'object') return { appliedKeys: [], expandedMore: false };
  const dirty = dirtyFields instanceof Set ? dirtyFields : new Set(Array.isArray(dirtyFields) ? dirtyFields : []);
  const keys = Array.isArray(formState.keys) ? formState.keys : [];
  const appliedKeys = [];
  let expandedMore = false;
  const nameVal = cleanExtractVal('name', extractedFields.name, paymentMethods, productTypes);
  if (nameVal && !dirty.has('name')) {
    formState.name = nameVal;
    appliedKeys.push('name');
  }
  for (const key of EXTRACT_ORDER) {
    if (key === 'name' || !keys.includes(key) || dirty.has(key)) continue;
    const val = cleanExtractVal(key, extractedFields[key], paymentMethods, productTypes);
    if (!val) continue;
    formState.val[key] = val;
    appliedKeys.push(key);
    if (CREATE_MORE_SET.has(key)) expandedMore = true;
  }
  return { appliedKeys, expandedMore };
}

const SOCIAL_PLATFORMS = [
  'Instagram', 'Facebook', 'LinkedIn', 'TikTok', 'WhatsApp', 'Messenger',
  'Alibaba', 'YouTube', 'Telegram', 'Twitter', 'Pinterest', 'Snapchat',
  'WeChat', 'LINE', 'Website', '微信', '官网', 'X', '其他',
];
const SOCIAL_PLATFORM_RE = new RegExp(`^(${SOCIAL_PLATFORMS.join('|')})(?:\\s*[:：]\\s*|\\s+)(.+)$`, 'i');
function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const u = raw.trim();
  return /^https?:\/\/\S+$/i.test(u) ? u : '';
}
function canonicalPlatform(raw) {
  const s = textOf(raw);
  if (!s) return '';
  const hit = SOCIAL_PLATFORMS.find((p) => p.toLowerCase() === s.toLowerCase());
  return hit || s;
}
const scalarText = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
function parseSocialEntry(entry, fallbackLabel) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const platform = canonicalPlatform(scalarText(entry.platform) || scalarText(entry.label) || scalarText(entry.type)) || fallbackLabel;
    const url = safeHttpUrl(entry.url || entry.link || '');
    const account = scalarText(entry.account) || scalarText(entry.handle) || scalarText(entry.value) || scalarText(entry.text) || url;
    if (!account) return null;
    return { platform, account, url: url || safeHttpUrl(account) };
  }
  const raw = scalarText(entry);
  if (!raw) return null;
  const m = SOCIAL_PLATFORM_RE.exec(raw);
  if (m) {
    const platform = canonicalPlatform(m[1]);
    const account = textOf(m[2]);
    if (account) return { platform, account, url: safeHttpUrl(account) };
  }
  return { platform: fallbackLabel, account: raw, url: safeHttpUrl(raw) };
}
function parseSocialRows(row) {
  if (!row || typeof row !== 'object') return [];
  const fallbackLabel = textOf(row.label) || '社交账号';
  const out = [];
  if (Array.isArray(row.items) && row.items.length) {
    for (const item of row.items) {
      const parsed = parseSocialEntry(item, fallbackLabel);
      if (parsed) out.push(parsed);
    }
    return out;
  }
  const text = textOf(row.text);
  if (!text) return out;
  const parts = text.split(/[\n、；]+/).map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const parsed = parseSocialEntry(part, fallbackLabel);
    if (parsed) out.push(parsed);
  }
  return out;
}

const helpers = { clock, scheduleTag, daysFromToday, shortDay, followOptions, levelStyle, countryName, countryGroups, countryList, normalizeCountry, validate, diff, tagList, stripInfo, diffFill, applyPrefill, parseSocialRows, PRODUCT_TYPES, DEFAULT_PRODUCT_TYPE, normalizeProductType, productTypesFor };

// ---------- 画 ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
// 图标用软件统一的那套（src/icons/icons.js，Lucide），页面先引入它；node 自检只测纯函数，不画图标
const ROW_ICON = { email: 'mail', phone: 'phone', address: 'map-pin', contactTitle: 'briefcase', socialAccount: 'at-sign', social: 'at-sign' };
const icon = (name, size = 14) => root.Icons.svg(name, size);
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
const caret = () => el('span', { class: 'lc-caret', 'aria-hidden': 'true' }, icon('chevron-down', 12));
function levelBadge(letter, grade) {
  const st = levelStyle(grade);
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('class', 'lc-level'); s.setAttribute('width', '16'); s.setAttribute('height', '16'); s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('aria-hidden', 'true'); s.dataset.grade = grade || 'F';
  const c = document.createElementNS(SVG_NS, 'circle');
  c.setAttribute('cx', '8'); c.setAttribute('cy', '8'); c.setAttribute('r', st.line ? '7.5' : '8');
  c.style.fill = st.fill || 'none';
  if (st.line) { c.style.stroke = st.line; c.style.strokeWidth = '1'; }
  const t = document.createElementNS(SVG_NS, 'text');
  t.setAttribute('x', '8'); t.setAttribute('y', '8'); t.setAttribute('text-anchor', 'middle'); t.setAttribute('dominant-baseline', 'central');
  t.style.fill = st.ink;
  t.textContent = String(letter || '').slice(0, 2);
  s.append(c, t);
  return s;
}
const store = {
  get(k) { try { return root.localStorage ? root.localStorage.getItem(k) : null; } catch (_) { return null; } },
  set(k, v) { try { if (root.localStorage) root.localStorage.setItem(k, v); } catch (_) { /* 没有本地存储也照样能用 */ } },
};
const PAY_DOT = { 阿里信保: 'ali', PayPal: 'paypal', 电汇: 'tt', Stripe: 'stripe', 现金: 'cash' };
const DEFAULT_PAY = ['阿里信保', 'PayPal', '电汇', 'Stripe', '现金', '其他'];
const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${pad2(s % 60)}`; };
const digitsOf = (v) => String(v || '').replace(/\D/g, '');
const MANUAL_PEER_RE = /^[1-9]\d{7,14}$/;
const MANUAL_PHONE_CHARS = /^[0-9 +().-]+$/;
function parseManualPeer(raw) {
  const s = textOf(raw);
  if (!s || !MANUAL_PHONE_CHARS.test(s)) return '';
  let d = digitsOf(s);
  if (d.startsWith('00')) d = d.slice(2);
  return MANUAL_PEER_RE.test(d) ? d : '';
}
const shownValue = (v) => (Array.isArray(v) ? v.join('、') : textOf(v)) || '空';

function create(api) {
  api = api || {};
  const now = () => (typeof api.now === 'function' ? api.now() : Date.now());
  const extractFn = () => (typeof api.extract === 'function' ? api.extract : (root.wa && typeof root.wa.crmExtract === 'function' ? (req) => root.wa.crmExtract(req) : null));
  const extractAbortFn = () => (typeof api.extractAbort === 'function' ? api.extractAbort : (root.wa && typeof root.wa.crmExtractAbort === 'function' ? () => root.wa.crmExtractAbort() : null));
  const watchDismissFn = () => (typeof api.watchDismiss === 'function' ? api.watchDismiss : (root.wa && typeof root.wa.crmWatchDismiss === 'function' ? (req) => root.wa.crmWatchDismiss(req) : null));
  const searchFn = () => (typeof api.search === 'function' ? api.search : (root.wa && typeof root.wa.crmSearch === 'function' ? (req) => root.wa.crmSearch(req) : null));
  const bindChatFn = () => (typeof api.bindChat === 'function' ? api.bindChat : (root.wa && typeof root.wa.crmBind === 'function' ? (req) => root.wa.crmBind(req) : null));
  const unbindChatFn = () => (typeof api.unbindChat === 'function' ? api.unbindChat : (root.wa && typeof root.wa.crmUnbind === 'function' ? (req) => root.wa.crmUnbind(req) : null));
  const openOrderFn = () => (typeof api.openNewOrder === 'function' ? api.openNewOrder : (root.wa && typeof root.wa.crmOpenOrder === 'function' ? (id) => root.wa.crmOpenOrder(id) : null));
  let host = null;
  let rootEl = null;
  let state = null;
  let switching = null;
  let actionEpoch = 0;
  let form = null;          // 打开的编辑或新建表单
  let linkPanel = null;     // 打开的「关联已有客户」轻搜索面板
  let linkEpoch = 0;        // 关联搜索代次，切聊/取消/登出立即作废
  let linkDebounce = null;
  let clueCache = null;     // { accountId, peer, jid, fields } 状态 B 本对话已识别线索缓存
  let pick = 0;             // 一个号码对上几位客户时显示第几位
  let pickPeer = '';
  let schedOpen = false;
  let addingTag = false;
  let quick = false;        // 标签「+」、计划日程正在保存
  let flash = null;         // { accountId, peer, chatKey, text, bad } 这个对话上的一句提示
  let override = null;      // { accountId, peer, chatKey, customer } 保存、新建成功后回答里的客户
  let waitCreate = '';      // 点了「新建客户」、等重新查询的号码
  let extractEpoch = 0;     // 新建预填请求代次，切聊/取消/登出立即递增作废
  let fillEpoch = 0;        // 老客「从聊天补全」请求代次
  let fillBusy = false;     // 老客「从聊天补全」单飞锁
  let fillPanel = null;     // { accountId, peer, jid, customerId, items, selected, saving, err }
  let watchSaveEpoch = 0;   // 后台发现提示条一键采纳保存代次
  const watchInflight = new Map(); // accountId|peer|customerId -> { epoch }（切走再切回仍保持单飞）
  let watchSessionEpoch = null; // 同步自主进程的会话代次，锁屏/登出/换人时清空本地忽略与在途态
  const MAX_LOCAL_DISMISSED = 500;
  const localDismissed = new Set(); // 本会话有界本地乐观忽略 key: jid|field|normVal
  let panelObs = null;
  let timeNodes = [];
  let countNodes = [];
  let minuteTimer = null;
  let secTimer = null;

  function abortClientExtract() {
    extractEpoch += 1;
    const fn = extractAbortFn();
    if (fn) { try { fn(); } catch (_) {} }
  }
  function cancelFillState() {
    fillEpoch += 1;
    fillBusy = false;
    fillPanel = null;
  }
  function cancelLinkPanel() {
    linkEpoch += 1;
    if (linkDebounce) { clearTimeout(linkDebounce); linkDebounce = null; }
    linkPanel = null;
  }
  const accOf = (s) => (s && typeof s.accountId === 'string' ? s.accountId : '');
  const chatIdOf = (s) => (s ? `${accOf(s)}|${s.chat === 'peer' ? `peer:${s.peer || ''}` : (s.chatKey || `${s.chat || ''}:${s.jid || ''}`)}` : '');
  const overrideMatches = (o, s) => !!(o && s && (o.accountId || '') === accOf(s) && (o.peer ? o.peer === s.peer : (!!o.chatKey && o.chatKey === chatIdOf(s))));
  const flashMatches = (f, s) => !!(f && s && (f.accountId || '') === accOf(s) && ((f.peer && f.peer === s.peer) || (!f.peer && f.chatKey && f.chatKey === chatIdOf(s))));
  const dismissKey = (jid, key, val) => `${textOf(jid)}|${key}|${normCompare(key, val)}`;
  function rememberLocalDismissed(k) {
    if (!k) return;
    if (localDismissed.has(k)) {
      localDismissed.delete(k);
      localDismissed.add(k);
      return;
    }
    if (localDismissed.size >= MAX_LOCAL_DISMISSED) {
      const oldest = localDismissed.values().next().value;
      if (oldest !== undefined) localDismissed.delete(oldest);
    }
    localDismissed.add(k);
  }
  const watchKeyOf = (accId, peer, customerId) => `${accId || ''}|${peer || ''}|${customerId || ''}`;
  function isWatchSaving(c) {
    if (!state || !c) return false;
    return watchInflight.has(watchKeyOf(state.accountId, state.peer, c.id));
  }
  function activeWatch(c) {
    const s = state;
    const w = s && s.watch;
    if (!s || !s.on || s.chat !== 'peer' || form || !can().save || !c || !w || !Array.isArray(w.items) || !w.items.length) return null;
    if ((w.accountId || '') !== (s.accountId || '') || w.peer !== s.peer || (w.jid || '') !== (s.jid || '') || w.customerId !== c.id) return null;
    const items = w.items.filter((item) => {
      if (!item || !item.key || !item.value) return false;
      if (localDismissed.has(dismissKey(w.jid, item.key, item.value))) return false;
      return normCompare(item.key, c[item.key]) !== normCompare(item.key, item.value);
    });
    return items.length ? { ...w, items } : null;
  }
  function syncWatchTabDot() {
    if (typeof document === 'undefined' || !document.querySelector) return;
    const tab = document.querySelector('#panel .wb-tabs .tb-tab[data-tab="customers"]');
    if (!tab) return;
    const lbl = tab.querySelector('.tb-lbl');
    if (!lbl) return;
    const onTab = tab.getAttribute('aria-selected') === 'true';
    const want = !onTab && !!activeWatch(current());
    const old = lbl.querySelector('.lc-watch-dot');
    if (want && !old) lbl.append(el('span', { class: 'lc-watch-dot', title: '聊到新的客户资料', 'aria-label': '聊到新的客户资料' }));
    else if (!want && old) old.remove();
  }
  function bindPanelObserver() {
    if (panelObs || typeof document === 'undefined' || typeof MutationObserver !== 'function') return;
    const panel = document.getElementById('panel');
    if (!panel) return;
    panelObs = new MutationObserver(() => syncWatchTabDot());
    panelObs.observe(panel, { childList: true });
  }

  const can = () => (state && state.can) || {};
  const editable = () => (Array.isArray(can().editable) ? can().editable : []);
  const mayEdit = (key) => !!can().save && editable().includes(key);
  const loading = () => !!switching || !!(state && (state.phase === 'loading' || state.chat === 'switching'));
  const offline = () => !!(state && state.error && state.error.kind === 'offline');
  const rateUntil = () => { const e = state && state.error; return e && e.kind === 'rate' && e.until ? e.until : 0; };
  const rateLeft = () => { const u = rateUntil(); return u ? u - now() : 0; };
  // 表单的按钮：查询的 429，加上保存或新建自己的 429（state.wait，主进程按接口记的）
  const formUntil = () => { const w = (state && state.wait) || {}; return Math.max(rateUntil(), Number(w[form && form.kind === 'create' ? 'create' : 'save']) || 0); };

  function customers() {
    const list = (state && Array.isArray(state.customers)) ? state.customers : [];
    if (!override || !state) return list;
    if (!overrideMatches(override, state)) return list;
    const o = override.customer;
    if (!list.length) return state.phase === 'loading' ? list : [o];
    return list.map((c) => (c && c.id === o.id && (Number(c.version) || 0) < (Number(o.version) || 0) ? o : c));
  }
  function current() {
    const list = customers();
    if (!list.length) return null;
    return list[((pick % list.length) + list.length) % list.length];
  }
  // 回答里的客户只画在发请求时那个账号与对话上（换了账号或对话就不用它）
  function replaceCustomer(c, peer, chatKey, accountId) {
    if (!c) return;
    const acc = typeof accountId === 'string' ? accountId : accOf(state);
    if (peer) override = { accountId: acc, peer, chatKey: '', customer: c };
    else if (chatKey) override = { accountId: acc, peer: '', chatKey, customer: c };
  }

  // ---- 状态条 ----
  function note(text, kind, retry) {
    return el('div', { class: `lc-note ${kind || 'plain'}`, role: kind === 'bad' ? 'alert' : null },
      el('span', null, text),
      retry ? el('button', { class: 'lc-ghost', type: 'button', onclick: () => api.refresh && api.refresh(true) }, '重试') : null);
  }
  function errorNote(err) {
    const k = err.kind;
    if (k === 'rate') {
      const until = err.until || rateUntil();
      const left = until ? until - now() : 0;
      const btn = el('button', { class: 'lc-ghost', type: 'button', onclick: () => api.refresh && api.refresh(true) }, '重试');
      countdown(btn, '重试', until, { gap: false });
      const msg = left <= 0 ? '操作太频繁，现在可重试' : (err.text || '操作太频繁，稍后再试');
      return el('div', { class: 'lc-note plain' }, el('span', null, msg), btn);
    }
    if (k === 'offline') return note(err.text || '连不上来财', 'bad', true);
    if (k === 'busy') return note(err.text || '来财正忙', 'bad', true);
    if (k === 'failed') return note(err.text || '保存没成功', 'bad', true);
    return note(err.text || '保存没成功', 'bad');
  }
  function countdown(btn, label, until = rateUntil(), { gap = true } = {}) {
    const left = until ? until - now() : 0;
    if (left <= 0) return btn;
    btn.disabled = true;
    const n = el('span', { class: 'lc-num' }, mmss(left));
    btn.textContent = '';
    if (gap) btn.append(label, el('span', { class: 'lc-gap' }), n);
    else btn.append(label, n);
    countNodes.push({ n, until });
    return btn;
  }

  // ---- 卡 ----
  function factValue(row, more) {
    const dd = el('dd', { class: more ? 'lc-plain' : null });
    const cut = row.cut ? '…' : '';
    if (row.letter) {
      dd.append(el('span', { class: 'lc-inline' }, levelBadge(row.letter, row.grade), el('span', null, row.text + cut)));
    } else if (row.zone) {
      const c = clock(row.zone, now());
      const dot = el('span', { class: `lc-dot${c && !c.day ? ' night' : ''}` });
      const t = el('span', { class: 'lc-time' }, c ? c.text : row.text);
      dd.append(el('span', { class: 'lc-inline', title: row.title || null }, dot, t, row.tag ? el('span', { class: 'lc-muted' }, row.tag) : null));
      if (c) timeNodes.push({ zone: row.zone, t, dot });
      else dot.remove();
    } else if (row.url) {
      dd.append(el('a', { href: row.url, class: 'lc-link', onclick: (e) => { e.preventDefault(); if (api.openLink) api.openLink(row.url); } }, row.text + cut));
    } else if (Array.isArray(row.items) && row.key === 'tags') {
      dd.append(tagsRow(row));
    } else if (row.key === 'social' || row.key === 'socialAccount') {
      dd.classList.add('lc-items', 'lc-social-list');
      const items = parseSocialRows(row);
      for (const item of items) {
        const valEl = item.url
          ? el('a', { href: item.url, class: 'lc-link lc-social-val', onclick: (e) => { e.preventDefault(); if (api.openLink) api.openLink(item.url); } }, item.account)
          : el('span', { class: 'lc-social-val' }, item.account);
        const tag = item.platform && item.platform !== (row.label || '社交账号') ? el('span', { class: 'lc-social-plat' }, item.platform) : null;
        dd.append(el('span', { class: 'lc-copyrow lc-copyrow-wrap lc-social-item' }, tag, valEl, copyBtn(item.account)));
      }
      if (cut) dd.append(el('span', null, cut));
    } else if (Array.isArray(row.items)) {
      dd.classList.add('lc-items');
      for (const item of row.items) dd.append(copyRow(typeof item === 'string' ? item : textOf(item && (item.account || item.text || item.value))));
      if (cut) dd.append(el('span', null, cut));
    } else {
      const multiline = row.key === 'address' || String(row.text || '').includes('\n');
      dd.append(el('span', { class: multiline ? 'lc-addr-text' : null }, row.text + cut));
      if (row.by) dd.append(el('span', { class: 'lc-muted' }, `（${row.by}）`));
      if (row.copy) dd.append(copyBtn(row.text));
      if (row.copy || row.by) dd.classList.add('lc-inline-dd');
    }
    return dd;
  }
  function copyBtn(text) {
    const b = el('button', { class: 'lc-copy', type: 'button', 'aria-label': '复制', title: '复制' }, icon('copy', 12));
    let timer = 0;
    b.addEventListener('click', async () => {
      if (!api.copy) return;
      let ok = false;
      try { ok = (await api.copy(text)) === true; } catch { ok = false; }
      if (!ok || !b.isConnected) return;
      b.classList.add('ok');
      b.replaceChildren(icon('check', 12));
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!b.isConnected) return;
        b.classList.remove('ok');
        b.replaceChildren(icon('copy', 12));
      }, 1500);
    });
    return b;
  }
  function copyRow(text, wrap = false, spanClass = '') {
    return el('span', { class: wrap ? 'lc-copyrow lc-copyrow-wrap' : 'lc-copyrow' }, el('span', { class: spanClass || null }, text), copyBtn(text));
  }
  function tagsRow(row) {
    const box = el('div', { class: 'lc-tags' }, ...row.items.map((t) => el('span', { class: 'lc-tag' }, t)));
    if (row.cut) box.append(el('span', null, '…'));
    const c = current();
    if (!c || !mayEdit('tags') || offline() || loading() || rateLeft() > 0) return box;
    if (addingTag) {
      const input = el('input', { class: 'lc-in lc-tagin', 'aria-label': '加标签', maxlength: String(LIMITS.tag), disabled: quick });
      const done = (keep) => {
        const v = input.value.replace(/[,，]/g, '').trim();
        addingTag = false;
        if (keep && v) quickSave({ tags: tagList([...(c.tags || []), v]) });
        else render();
      };
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); return; }
        if (e.key === ',' || e.key === '，') { e.preventDefault(); done(true); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        done(true);
      });
      input.addEventListener('input', () => { if (/[,，]/.test(input.value)) done(true); });
      input.addEventListener('blur', () => { if (addingTag && !input.value.trim()) done(false); });
      box.append(input);
      setTimeout(() => input.focus(), 0);
    } else {
      box.append(el('button', { class: 'lc-ghost lc-ic lc-addtag', type: 'button', 'aria-label': '加标签', title: '加标签', disabled: quick, onclick: () => { addingTag = true; render(); } }, icon('plus', 14)));
    }
    return box;
  }
  function facts(rows, more) {
    return el('dl', { class: 'lc-facts' }, ...rows.map((row) => el('div', { class: 'lc-field', 'data-key': row.key },
      el('dt', null, row.label), factValue(row, more))));
  }
  // 一个号码对上好几位客户、这一位的卡没发过来（card_cut）：只写名字，再查也一样
  function cutCard(c) {
    const list = customers();
    const head = el('div', { class: 'lc-head' }, el('h3', null, '客户资料'));
    if (list.length > 1) head.append(el('button', { class: 'lc-ghost lc-switch', type: 'button', onclick: () => { pick += 1; render(); } }, `${list.length} 位客户`));
    return el('section', { class: 'lc-card lc-summary lc-cut', 'aria-label': '客户资料' }, head,
      el('div', { class: 'lc-stack' }, textOf(c.name) ? el('div', { class: 'lc-say' }, textOf(c.name)) : null, el('div', { class: 'lc-muted' }, '资料太多，没能显示')));
  }
  function openNewOrder(c) {
    const fn = openOrderFn();
    const id = c && typeof c.id === 'string' ? c.id.trim() : '';
    if (!fn || !id) return;
    Promise.resolve(fn(id)).catch(() => null);
  }
  function summary(c) {
    const card = c.card;
    const list = customers();
    const isLoading = loading();
    const acts = el('div', { class: 'lc-head-acts' });
    if (list.length > 1) acts.append(el('button', { class: 'lc-ghost lc-switch', type: 'button', disabled: isLoading, onclick: () => { pick += 1; schedOpen = false; addingTag = false; cancelFillState(); render(); } }, `${list.length} 位客户`));
    if (can().save && state && state.chat === 'peer' && !state.manualBound && extractFn()) {
      acts.append(el('button', {
        class: 'lc-ghost lc-fill',
        type: 'button',
        disabled: isLoading || offline() || quick || fillBusy || isWatchSaving(c) || rateLeft() > 0,
        onclick: () => startFill(c),
      }, fillBusy ? '识别中…' : '从聊天补全'));
    }
    if (can().save) {
      const b = el('button', { class: 'lc-ghost lc-edit', type: 'button', disabled: isLoading || offline() || quick || fillBusy || isWatchSaving(c) || rateLeft() > 0, onclick: () => openEdit(c) }, '编辑');
      acts.append(b);
    }
    // 标题行只放「从聊天补全」「编辑」两个灰字按钮（2026-12-13）；「新建订单」在卡的最下面，见下
    const head = el('div', { class: 'lc-head' }, el('h3', null, '客户资料'), acts.childNodes.length ? acts : null);
    const box = el('section', { class: 'lc-card lc-summary', 'aria-label': '客户资料' }, head, facts(card.facts || [], false));
    const more = card.more || [];
    if (more.length) {
      const open = store.get('crmCard.more') === '1';
      const btn = el('button', { class: 'lc-more', type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: () => { store.set('crmCard.more', open ? '0' : '1'); render(); } },
        open ? '收起更多资料' : `展开更多资料（${more.length}）`, caret());
      box.append(el('div', { class: 'lc-more-wrap' }, btn, open ? facts(more, true) : null));
    }
    // 「新建订单」：卡的最下面一整行普通按钮（不是黑色主按钮，这张卡不抢工作台的主次）；显示条件和原来标题行上的一样
    if (openOrderFn() && (!state || state.canOrder !== false)) {
      const hasId = !!(c && typeof c.id === 'string' && c.id.trim());
      box.append(el('button', {
        class: 'lc-secondary wide lc-order',
        type: 'button',
        disabled: isLoading || !hasId,
        onclick: () => openNewOrder(c),
      }, '新建订单'));
    }
    return box;
  }

  // ---- 老客「从聊天补全」（mode: 'fill'） ----
  async function startFill(c) {
    const fn = extractFn();
    if (!fn || fillBusy || !state || !state.on || state.chat !== 'peer' || !can().save || !c) return;
    const myEpoch = ++fillEpoch;
    const snap = { accountId: state.accountId || '', peer: state.peer, jid: state.jid || '', customerId: c.id };
    fillBusy = true;
    fillPanel = null;
    flash = null;
    render();
    let r = null;
    try {
      r = await fn({ mode: 'fill', accountId: snap.accountId, peer: snap.peer, jid: snap.jid, customerId: snap.customerId });
    } catch (_) {
      r = null;
    }
    if (fillEpoch !== myEpoch) return;
    fillBusy = false;
    const cur = current();
    if (!state || !state.on || state.chat !== 'peer' || !can().save || (state.accountId || '') !== snap.accountId || state.peer !== snap.peer || (state.jid || '') !== snap.jid || !cur || cur.id !== snap.customerId) {
      render();
      return;
    }
    const items = r && r.ok && r.fields ? diffFill(cur, r.fields, editable(), state.payment_methods, productTypesFor(state)) : [];
    if (!items.length) {
      flash = { accountId: snap.accountId, peer: snap.peer, chatKey: '', text: '聊天里暂未发现新资料', bad: false };
      render();
      return;
    }
    fillPanel = {
      accountId: snap.accountId,
      peer: snap.peer,
      jid: snap.jid,
      customerId: cur.id,
      items,
      selected: new Set(items.map((x) => x.key)),
      saving: false,
      err: '',
    };
    render();
  }

  async function adoptFill(adoptAll) {
    const fp = fillPanel;
    if (!fp || fp.saving || !api.save) return;
    const cur = current();
    if (!state || !state.on || (state.accountId || '') !== fp.accountId || state.peer !== fp.peer || (state.jid || '') !== fp.jid || !cur || cur.id !== fp.customerId) {
      fillPanel = null;
      render();
      return;
    }
    const chosen = adoptAll ? fp.items : fp.items.filter((x) => fp.selected.has(x.key));
    if (!chosen.length) return;
    const fields = {};
    const base = {};
    for (const item of chosen) {
      fields[item.key] = item.value;
      base[item.key] = textOf(cur[item.key]);
    }
    const errs = validate(fields);
    if (Object.keys(errs).length) {
      fp.err = BAD;
      render();
      return;
    }
    fp.saving = true;
    fp.err = '';
    render();
    let r;
    try { r = await api.save({ id: cur.id, version: cur.version, fields, base, peer: fp.peer }); } catch (_) { r = { error: { text: '保存没成功' } }; }
    if (fillPanel !== fp) return;
    fillPanel = null;
    afterQuick(r || {}, fp.peer, '', fp.accountId);
  }

  function fillBox() {
    const fp = fillPanel;
    if (!fp) return null;
    const rows = fp.items.map((item) => {
      const checked = fp.selected.has(item.key);
      const cb = el('input', { type: 'checkbox', class: 'lc-fill-cb', 'aria-label': `选择${item.label}` });
      cb.checked = checked;
      cb.disabled = fp.saving;
      cb.addEventListener('change', () => {
        if (cb.checked) fp.selected.add(item.key);
        else fp.selected.delete(item.key);
        render();
      });
      const vals = el('div', { class: 'lc-fill-vals' },
        item.current ? el('div', { class: 'lc-fill-old' }, `现有：${item.current}`) : null,
        el('div', { class: 'lc-fill-new' }, item.current ? `识别：${item.value}` : item.value));
      return el('label', { class: 'lc-fill-item', 'data-key': item.key }, cb, el('span', { class: 'lc-fill-lbl' }, item.label), vals);
    });
    const acts = el('div', { class: 'lc-acts' },
      el('button', { class: 'lc-ghost lc-fill-cancel', type: 'button', disabled: fp.saving, onclick: () => { fillPanel = null; render(); } }, '取消'),
      el('button', { class: 'lc-ghost lc-fill-apply', type: 'button', disabled: fp.saving || fp.selected.size === 0, onclick: () => adoptFill(false) }, '采纳所选'),
      el('button', { class: 'lc-primary lc-fill-all', type: 'button', disabled: fp.saving, onclick: () => adoptFill(true) }, fp.saving ? [el('span', { class: 'lc-spin', 'aria-hidden': 'true' }), '保存中…'] : '一键采纳'));
    return el('section', { class: 'lc-card lc-fill-box', 'aria-label': '从聊天补全确认' },
      el('div', { class: 'lc-fill-head' }, el('h4', null, '从聊天识别到新资料')),
      el('div', { class: 'lc-fill-list' }, ...rows),
      fp.err ? el('div', { class: 'lc-err' }, fp.err) : null,
      acts);
  }

  // ---- 后台静默发现提示条（mode: 'watch'） ----
  async function adoptWatch(w) {
    if (!w || !api.save) return;
    const cur = current();
    if (!state || !state.on || state.chat !== 'peer' || !can().save || (state.accountId || '') !== (w.accountId || '') || state.peer !== w.peer || (state.jid || '') !== (w.jid || '') || !cur || cur.id !== w.customerId) {
      render();
      return;
    }
    const key = watchKeyOf(w.accountId, w.peer, cur.id);
    if (watchInflight.has(key)) return;
    const fields = {};
    const base = {};
    for (const item of w.items) {
      fields[item.key] = item.value;
      base[item.key] = textOf(cur[item.key]);
    }
    if (Object.keys(validate(fields)).length) return;
    const myEpoch = ++watchSaveEpoch;
    const sessionSnap = watchSessionEpoch;
    watchInflight.set(key, { epoch: myEpoch });
    render();
    let r;
    try { r = await api.save({ id: cur.id, version: cur.version, fields, base, peer: w.peer }); } catch (_) { r = { error: { text: '保存没成功' } }; }
    const inflight = watchInflight.get(key);
    if (inflight && inflight.epoch === myEpoch) watchInflight.delete(key);
    if (sessionSnap !== watchSessionEpoch) return;
    const latest = current();
    const stillSame = !!(state && state.on && (state.accountId || '') === (w.accountId || '') && state.peer === w.peer && (state.jid || '') === (w.jid || '') && latest && latest.id === w.customerId);
    if (stillSame) afterQuick(r || {}, w.peer, '', w.accountId || '');
    else render();
  }

  function dismissWatch(w) {
    if (!w) return;
    for (const item of w.items) rememberLocalDismissed(dismissKey(w.jid, item.key, item.value));
    const fn = watchDismissFn();
    if (fn) Promise.resolve(fn({ accountId: w.accountId, peer: w.peer, jid: w.jid, items: w.items })).catch(() => null);
    render();
  }

  function watchBanner(w) {
    const busy = isWatchSaving(current());
    const rows = w.items.map((item) => el('div', { class: 'lc-watch-item', 'data-key': item.key },
      el('span', { class: 'lc-watch-tag' }, item.hintTitle || item.label),
      el('span', { class: 'lc-watch-val' }, item.value)));
    const acts = el('div', { class: 'lc-acts lc-watch-acts' },
      el('button', { class: 'lc-ghost lc-watch-dismiss', type: 'button', disabled: loading() || quick || busy, onclick: () => dismissWatch(w) }, '忽略'),
      el('button', { class: 'lc-primary lc-watch-adopt', type: 'button', disabled: loading() || quick || busy, onclick: () => adoptWatch(w) }, busy ? [el('span', { class: 'lc-spin', 'aria-hidden': 'true' }), '采纳中…'] : '一键采纳'));
    return el('div', { class: 'lc-watch', role: 'status', 'aria-label': '发现新的客户资料' },
      el('div', { class: 'lc-watch-list' }, ...rows),
      acts);
  }
  function optionGrid(value, choose, withClear, dateBtnLabel) {
    const t = now();
    const opts = followOptions(t);
    const hit = opts.some((o) => o.value === value);
    const date = el('input', { type: 'date', class: 'lc-date', tabindex: '-1', 'aria-hidden': 'true', value: DATE.test(value || '') ? value : null });
    date.addEventListener('change', () => { if (date.value) choose(date.value); });
    const pickBtn = el('button', { type: 'button', class: !hit && value ? 'on' : null, 'data-v': 'pick', onclick: () => {
      try { date.showPicker(); } catch (_) { date.focus(); date.click(); }
    } }, !hit && value && dateBtnLabel ? shortDay(value) : '选日期');
    const grid = el('div', { class: 'lc-seg', role: 'group', 'aria-label': '下次跟进' },
      ...opts.map((o) => el('button', { type: 'button', class: o.value === value ? 'on' : null, 'data-v': o.value, onclick: () => choose(o.value === value && !withClear ? '' : o.value) }, o.label)),
      pickBtn,
      withClear && value ? el('button', { type: 'button', 'data-v': '', onclick: () => choose('') }, '清掉') : null);
    return el('div', { class: 'lc-optbox' }, grid, date);
  }
  function schedule(c) {
    const date = textOf(c.next_follow);
    const editOk = mayEdit('next_follow') && !offline() && rateLeft() <= 0;
    const head = el('div', { class: 'lc-sec-head' }, el('h3', null, `计划日程（${date ? 1 : 0}）`));
    if (editOk) head.append(el('button', { class: 'lc-ghost lc-sched-act', type: 'button', disabled: quick || loading(), 'aria-expanded': schedOpen ? 'true' : 'false', onclick: () => { schedOpen = !schedOpen; render(); } }, date ? '修改' : '添加'));
    const box = el('section', { class: 'lc-card lc-sec lc-schedule', 'aria-label': '计划日程' }, head);
    if (date) {
      const tag = scheduleTag(date, now());
      box.append(el('div', { class: 'lc-sched' }, icon('clock', 16), el('span', { class: 'lc-sched-day' }, shortDay(date)), el('span', null, '客户跟进'),
        tag ? el('span', { class: `lc-late${tag.bad ? ' bad' : ''}` }, tag.text) : null));
    }
    if (editOk && schedOpen) box.append(el('div', { class: 'lc-opts' }, optionGrid(date, (v) => { schedOpen = false; quickSave({ next_follow: v }); }, true, false)));
    return box;
  }
  function contacts(card) {
    const list = Array.isArray(card.contacts) ? card.contacts : [];
    const n = list.length + (Number(card.contacts_more) || 0);
    if (!n) return null;
    const open = store.get('crmCard.contacts') !== '0';
    const head = el('div', { class: 'lc-sec-head' },
      el('button', { class: 'lc-toggle', type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: () => { store.set('crmCard.contacts', open ? '0' : '1'); render(); } }, caret(), `联系人（${n}）`));
    const box = el('section', { class: `lc-card lc-sec lc-contacts${open ? '' : ' shut'}`, 'aria-label': '联系人' }, head);
    if (!open) return box;
    for (const p of list) {
      const rows = [];
      for (const r of (p.rows || [])) {
        if (r.key === 'socialAccount' || r.key === 'social') {
          const socials = parseSocialRows(r);
          if (socials.length) {
            socials.forEach((item, idx) => {
              const dd = el('dd', null);
              const valNode = item.url
                ? el('a', { href: item.url, class: 'lc-link lc-social-val', onclick: (e) => { e.preventDefault(); if (api.openLink) api.openLink(item.url); } }, item.account + (r.cut && idx === socials.length - 1 ? '…' : ''))
                : el('span', { class: 'lc-social-val' }, item.account + (r.cut && idx === socials.length - 1 ? '…' : ''));
              dd.append(el('span', { class: 'lc-copyrow lc-copyrow-wrap' }, valNode, copyBtn(item.account)));
              rows.push(el('div', { class: 'lc-cfield lc-cfield-social', 'data-key': r.key },
                el('span', { 'aria-hidden': 'true' }, ROW_ICON[r.key] ? icon(ROW_ICON[r.key], 14) : null),
                el('dt', null, item.platform || r.label || '社交账号'),
                dd));
            });
            continue;
          }
        }
        const dd = el('dd', null);
        if (Array.isArray(r.items) && (r.key === 'email' || r.key === 'phone')) {
          // 邮箱不截断：放得下就一行，更长的折行（不用省略号）
          for (const item of r.items) dd.append(copyRow(item, r.key === 'email'));
          if (r.cut) dd.append(el('span', null, '…'));
        } else if (r.key === 'address') {
          const addr = (Array.isArray(r.items) ? r.items.join('\n') : String(r.text || '')).replace(/\r\n?/g, '\n');
          dd.append(el('span', { class: 'lc-copyrow lc-copyrow-wrap' },
            el('span', { class: 'lc-addr-text' }, addr + (r.cut ? '…' : '')),
            copyBtn(addr)));
        } else {
          const txt = (Array.isArray(r.items) ? r.items.join('、') : String(r.text || '')) + (r.cut ? '…' : '');
          dd.append(el('span', { class: txt.includes('\n') ? 'lc-addr-text' : null }, txt));
        }
        // 有图标的行只画图标：名称留给读屏和悬停提示（dt 里视觉隐藏的字），没图标的行照常写名称
        const ic = ROW_ICON[r.key];
        const dt = ic
          ? el('dt', { class: 'lc-cicon', title: r.label }, icon(ic, 14), el('span', { class: 'lc-vh' }, r.label))
          : el('dt', null, r.label);
        rows.push(el('div', { class: `lc-cfield${ic ? '' : ' lc-cfield-text'}`, 'data-key': r.key }, dt, dd));
      }
      box.append(el('div', { class: 'lc-contact' },
        el('div', { class: 'lc-contact-title' }, el('strong', null, (p.name || '') + (p.cut ? '…' : '')), p.main ? el('span', { class: 'lc-main' }, '主') : null),
        rows.length ? el('dl', { class: 'lc-cfields' }, ...rows) : null));
    }
    if (card.contacts_more) box.append(el('div', { class: 'lc-contact lc-muted' }, `还有 ${card.contacts_more} 位联系人`));
    return box;
  }

  // ---- 标签「+」、计划日程：点了马上存 ----
  async function quickSave(fields) {
    const c = current();
    if (!c || !api.save || loading()) return;
    const base = {};
    for (const k of Object.keys(fields)) base[k] = c[k];
    const acc = accOf(state);
    const peer = state && state.peer;
    const ck = chatIdOf(state);
    const myEpoch = actionEpoch;
    quick = true;
    render();
    let r;
    try { r = await api.save({ id: c.id, version: c.version, fields, base, peer }); } catch (_) { r = { error: { text: '保存没成功' } }; }
    if (myEpoch !== actionEpoch) return;
    quick = false;
    afterQuick(r || {}, peer, ck, acc);
  }
  function afterQuick(r, peer, ck, acc) {
    const accountId = typeof acc === 'string' ? acc : accOf(state);
    if (r.ok && r.customer) { replaceCustomer(r.customer, peer, ck, accountId); flash = null; }
    else if (r.conflicts && r.customer) {
      replaceCustomer(r.customer, peer, ck, accountId);
      const keys = Array.isArray(r.conflicts) ? r.conflicts : Object.keys(r.conflicts);
      flash = { accountId, peer, chatKey: ck, text: keys.map((k) => `来财里刚改成：${shownValue(r.customer[k])}`).join('\n'), bad: false };
    } else if (r.gone) {
      override = null;
      flash = { accountId, peer, chatKey: ck, text: goneText(r), bad: true };
    } else if (r.taken) flash = { accountId, peer, chatKey: ck, text: r.taken.text || '', bad: true };
    else if (r.error) flash = { accountId, peer, chatKey: ck, text: errText(r.error), bad: true };
    render();
  }
  // 主进程回 { gone: true, text }
  const goneText = (r) => (typeof r.gone === 'string' ? r.gone : typeof r.text === 'string' && r.text ? r.text : '这位客户已不在你名下');
  const errText = (e) => (e && (e.kind === 'bad_input' || e === 'bad_input' || e.error === 'bad_input') ? BAD : (e && e.text) || '保存没成功');

  // ---- 表单共用 ----
  function field(label, control, key, f) {
    const box = el('div', { class: 'lc-ce', 'data-key': key });
    if (f && f.conflicts && Object.prototype.hasOwnProperty.call(f.conflicts, key)) {
      box.append(el('div', { class: 'lc-conf' }, '来财里刚改成：', el('span', null, shownValue(f.conflicts[key]))));
    }
    box.append(typeof label === 'string' ? el('div', { class: 'lc-label' }, label) : label, control);
    if (f && f.errs && f.errs[key]) box.append(el('div', { class: 'lc-err' }, f.errs[key]));
    return box;
  }
  function input(f, key, attrs) {
    const i = el('input', Object.assign({ class: `lc-in${f.errs[key] ? ' bad' : ''}`, value: f.val[key] || '' }, attrs));
    i.addEventListener('input', () => { f.val[key] = i.value; if (f.dirty) f.dirty.add(key); changed(); });
    return i;
  }
  function countrySelect(f) {
    const { groups, extra } = countryList(f.val.country || '');
    const s = el('select', { class: 'lc-sel', 'aria-label': '国家地区' },
      el('option', { value: '' }, '不选'),
      extra ? el('option', { value: extra }, extra) : null,
      ...groups.map((g) => el('optgroup', { label: g.label }, ...g.items.map((x) => el('option', { value: x.name }, x.name)))));
    s.value = f.val.country || '';
    s.addEventListener('change', () => { f.val.country = s.value; if (f.dirty) f.dirty.add('country'); changed(); });
    return s;
  }
  function pills(f) {
    const list = (state && Array.isArray(state.payment_methods) && state.payment_methods.length) ? state.payment_methods : DEFAULT_PAY;
    const legacy = textOf(f.base.payment_method);
    const all = legacy && !list.includes(legacy) ? [...list, legacy] : list;
    const box = el('div', { class: 'lc-pills', role: 'group', 'aria-label': '常用收款方式' });
    const draw = () => {
      box.textContent = '';
      for (const m of all) {
        const on = textOf(f.val.payment_method) === m;
        box.append(el('button', { type: 'button', class: `lc-pill${on ? ' on' : ''}`, 'data-t': PAY_DOT[m] || null, 'aria-pressed': on ? 'true' : 'false',
          onclick: () => { f.val.payment_method = on ? '' : m; if (f.dirty) f.dirty.add('payment_method'); draw(); changed(); } }, el('i', null), m));
      }
    };
    draw();
    return box;
  }
  function productPills(f) {
    const list = Array.isArray(f.productTypes) && f.productTypes.length ? f.productTypes : productTypesFor(state);
    const legacy = normalizeProductType(f.base.product_type) || textOf(f.base.product_type);
    const box = el('div', { class: 'lc-pills', role: 'group', 'aria-label': '主营产品' });
    const draw = () => {
      box.textContent = '';
      const cur = normalizeProductType(f.val.product_type) || textOf(f.val.product_type);
      const all = list.slice();
      if (legacy && !all.includes(legacy)) all.push(legacy);
      if (cur && !all.includes(cur)) all.push(cur);
      for (const m of all) {
        const on = cur === m;
        box.append(el('button', { type: 'button', class: `lc-pill lc-pill-plain${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false',
          onclick: () => { f.val.product_type = on ? '' : m; if (f.dirty) f.dirty.add('product_type'); draw(); changed(); } }, m));
      }
    };
    draw();
    return box;
  }
  function tagEditor(f) {
    const box = el('div', { class: 'lc-chipedit' });
    const draw = (focus) => {
      box.textContent = '';
      const tags = f.val.tags || [];
      tags.forEach((t, i) => box.append(el('span', { class: 'lc-tag' }, t,
        el('button', { type: 'button', 'aria-label': `删掉标签 ${t}`, onclick: () => { f.val.tags = tags.filter((_, j) => j !== i); if (f.dirty) f.dirty.add('tags'); draw(true); changed(); } }, icon('x', 10)))));
      const i = el('input', { 'aria-label': '加标签', maxlength: String(LIMITS.tag) });
      const add = () => {
        const v = i.value.replace(/[,，]/g, '').trim();
        if (!v) return false;
        f.val.tags = tagList([...(f.val.tags || []), v]);
        if (f.dirty) f.dirty.add('tags');
        draw(true); changed();
        return true;
      };
      i.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === ',' || e.key === '，') { e.preventDefault(); add(); return; }
        if (e.key === 'Backspace' && !i.value && tags.length) { f.val.tags = tags.slice(0, -1); if (f.dirty) f.dirty.add('tags'); draw(true); changed(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (!add()) submitForm();
      });
      i.addEventListener('input', () => { if (/[,，]/.test(i.value)) add(); });
      box.append(i);
      if (focus) i.focus();
    };
    draw(false);
    return box;
  }
  function followField(f, withClear) {
    const box = el('div', null);
    const draw = () => { box.textContent = ''; box.append(optionGrid(f.val.next_follow || '', (v) => { f.val.next_follow = v; if (f.dirty) f.dirty.add('next_follow'); draw(); changed(); }, withClear, true)); };
    draw();
    return box;
  }
  function phonesField(f) {
    const box = el('div', { class: 'lc-stack' });
    const peer = f.peer; // 打开表单时那个对话的号码：换了对话、重画后也不能删、不能改
    const isPeer = (v) => peer && digitsOf(v) === peer;
    const draw = (focusLast) => {
      box.textContent = '';
      const rows = [];
      if (f.keys.includes('phone')) rows.push(['phone', -1, f.val.phone || '']);
      if (f.keys.includes('additional_phones')) (f.val.additional_phones || []).forEach((v, i) => rows.push(['additional_phones', i, v]));
      const plus = f.keys.includes('additional_phones') && (f.val.additional_phones || []).length < LIMITS.phones;
      rows.forEach(([key, i, v], n) => {
        const ro = isPeer(v);
        const inp = el('input', { class: `lc-in${f.errs[key] ? ' bad' : ''}`, value: v, readonly: ro, 'aria-label': i < 0 ? '电话' : '其他电话', inputmode: 'tel', 'data-peer': ro ? '1' : null });
        inp.addEventListener('input', () => {
          if (key === 'phone') f.val.phone = inp.value;
          else { const a = [...f.val.additional_phones]; a[i] = inp.value; f.val.additional_phones = a; }
          changed();
        });
        const last = n === rows.length - 1;
        box.append(el('div', { class: 'lc-row2' }, inp,
          last && plus ? el('button', { class: 'lc-ghost lc-ic', type: 'button', 'aria-label': '加一个电话', title: '加一个电话', onclick: () => { f.val.additional_phones = [...(f.val.additional_phones || []), '']; draw(true); changed(); } }, icon('plus', 14)) : null));
        if (focusLast && last) setTimeout(() => inp.focus(), 0);
      });
      if (!rows.length && plus) {
        box.append(el('button', { class: 'lc-ghost lc-ic', type: 'button', 'aria-label': '加一个电话', title: '加一个电话', onclick: () => { f.val.additional_phones = ['']; draw(true); changed(); } }, icon('plus', 14)));
      }
    };
    draw(false);
    return box;
  }
  function changed() {
    if (!form || !form.saveBtn) return;
    form.saveBtn.disabled = !canSubmit();
  }
  function canSubmit() {
    if (!form || form.saving || formUntil() > now()) return false;
    if (form.kind === 'create') {
      if (!textOf(form.name)) return false;
      if (form.manualPeer) return !!parseManualPeer(form.peerInput);
      return true;
    }
    return Object.keys(diff(form.base, form.val, form.keys)).length > 0;
  }
  function onFormKey(e) {
    if (!form) return;
    if (e.key === 'Escape') { e.preventDefault(); if (!form.saving) cancelForm(); return; }
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || t.type === 'date') return;
    e.preventDefault();
    submitForm();
  }
  function saveButton(label) {
    const b = el('button', { class: 'lc-primary lc-save', type: 'button', onclick: submitForm });
    if (form.saving) { b.disabled = true; b.append(el('span', { class: 'lc-spin', 'aria-hidden': 'true' }), label); return b; }
    b.append(label);
    b.disabled = !canSubmit();
    form.saveBtn = b;
    return countdown(b, label, formUntil());
  }
  // 编辑、新建表单底部的按钮条：固定在卡片底部（滚动时一直看得到），出错的话写在按钮上面
  function formActs(f, label) {
    return el('div', { class: 'lc-form-acts' },
      f.note ? el('div', { class: 'lc-err lc-formerr', role: 'alert' }, f.note) : null,
      el('div', { class: 'lc-acts' }, el('button', { class: 'lc-ghost lc-cancel', type: 'button', disabled: f.saving, onclick: cancelForm }, '取消'), saveButton(label)));
  }
  function cancelForm() {
    abortClientExtract();
    form = null;
    render();
  }
  function submitForm() {
    if (!form || !canSubmit()) return;
    if (form.kind === 'edit') submitEdit(); else submitCreate();
  }

  // ---- 编辑 ----
  const EDIT_TOP = ['country', 'product_type', 'payment_email', 'payment_method', 'tags', 'next_follow', 'note'];
  const EDIT_CONTACT = ['contact', 'phone', 'additional_phones', 'email', 'address'];
  function valuesOf(c, keys) {
    const v = {};
    for (const k of keys) v[k] = k === 'tags' ? tagList(c.tags) : k === 'additional_phones' ? listOf(c.additional_phones) : textOf(c[k]);
    return v;
  }
  function openEdit(c) {
    flash = null;
    addingTag = false; schedOpen = false;
    cancelFillState();
    cancelLinkPanel();
    const keys = [...EDIT_TOP, ...EDIT_CONTACT].filter((k) => editable().includes(k) && Object.prototype.hasOwnProperty.call(c, k));
    const base = valuesOf(c, keys);
    const val = valuesOf(c, keys);
    if (Object.prototype.hasOwnProperty.call(val, 'product_type')) {
      val.product_type = normalizeProductType(val.product_type) || val.product_type;
    }
    form = { kind: 'edit', id: c.id, version: c.version, name: textOf(c.name), keys, base, val, productTypes: productTypesFor(state), errs: {}, conflicts: {}, saving: false, note: '', accountId: accOf(state), peer: state && state.peer, chatKey: chatIdOf(state) };
    render();
  }
  function editForm() {
    const f = form;
    const head = el('div', { class: 'lc-head' }, el('h3', null, '客户资料'));
    const top = el('div', { class: 'lc-group' }, el('div', { class: 'lc-ce', 'data-key': 'name' }, el('div', { class: 'lc-label' }, '品牌名'), el('div', { class: 'lc-ro' }, f.name)));
    const has = (k) => f.keys.includes(k);
    if (has('country')) top.append(field('国家地区', countrySelect(f), 'country', f));
    if (has('product_type')) top.append(field('主营产品', productPills(f), 'product_type', f));
    if (has('payment_email')) top.append(field('付款邮箱', input(f, 'payment_email', { type: 'email', 'aria-label': '付款邮箱' }), 'payment_email', f));
    if (has('payment_method')) top.append(field('常用收款方式', pills(f), 'payment_method', f));
    if (has('tags')) top.append(field('标签', tagEditor(f), 'tags', f));
    if (has('next_follow')) top.append(field('下次跟进', followField(f, true), 'next_follow', f));
    if (has('note')) {
      const ta = el('textarea', { class: 'lc-ta', 'aria-label': '客户备注', rows: '4' });
      ta.value = f.val.note || '';
      ta.addEventListener('input', () => { f.val.note = ta.value; changed(); });
      top.append(field('客户备注', ta, 'note', f));
    }
    const groups = [top];
    if (EDIT_CONTACT.some(has)) {
      const g = el('div', { class: 'lc-group' }, el('div', { class: 'lc-group-title' }, '联系人与联系方式'));
      if (has('contact')) g.append(field('联系人', input(f, 'contact', { 'aria-label': '联系人' }), 'contact', f));
      if (has('phone') || has('additional_phones')) {
        const key = f.errs.phone ? 'phone' : 'additional_phones';
        const fake = { conflicts: f.conflicts, errs: f.errs };
        const box = field('电话', phonesField(f), key, fake);
        if (key === 'additional_phones' && Object.prototype.hasOwnProperty.call(f.conflicts, 'phone')) box.prepend(el('div', { class: 'lc-conf' }, '来财里刚改成：', el('span', null, shownValue(f.conflicts.phone))));
        g.append(box);
      }
      if (has('email')) g.append(field('邮箱', input(f, 'email', { type: 'email', 'aria-label': '邮箱' }), 'email', f));
      if (has('address')) {
        const ta = el('textarea', { class: `lc-ta lc-ta-addr${f.errs.address ? ' bad' : ''}`, 'aria-label': '地址', rows: '3' });
        ta.value = f.val.address || '';
        ta.addEventListener('input', () => { f.val.address = ta.value; changed(); });
        g.append(field('地址', ta, 'address', f));
      }
      groups.push(g);
    }
    const fs = el('fieldset', { class: 'lc-fs lc-form', disabled: f.saving }, ...groups);
    const card = el('section', { class: 'lc-card lc-summary lc-editing', 'aria-label': '改客户资料' }, head, fs, formActs(f, '保存'));
    card.addEventListener('keydown', onFormKey);
    return card;
  }
  async function submitEdit() {
    const f = form;
    const fields = diff(f.base, f.val, f.keys);
    const keys = Object.keys(fields);
    if (!keys.length) return;
    f.errs = validate(fields, { productTypes: f.productTypes });
    f.note = '';
    if (Object.keys(f.errs).length) { render(); return; }
    const base = {};
    for (const k of keys) base[k] = f.base[k];
    f.saving = true;
    render();
    let r;
    try { r = await api.save({ id: f.id, version: f.version, fields, base, peer: f.peer }); } catch (_) { r = { error: { text: '保存没成功' } }; }
    r = r || {};
    f.saving = false;
    if (form !== f) return;
    if (r.ok && r.customer) { form = null; replaceCustomer(r.customer, f.peer, f.chatKey, f.accountId); flash = null; render(); return; }
    if (r.conflicts && r.customer) {
      const c = r.customer;
      const ckeys = Array.isArray(r.conflicts) ? r.conflicts : Object.keys(r.conflicts);
      f.conflicts = {};
      for (const k of ckeys) f.conflicts[k] = c[k];
      const latest = valuesOf(c, f.keys);
      // 他没改的项换成最新的；他改了的留在框里；下次保存用最新的版本号
      for (const k of f.keys) {
        if (!Object.prototype.hasOwnProperty.call(fields, k)) {
          f.val[k] = k === 'product_type' ? (normalizeProductType(latest[k]) || latest[k]) : latest[k];
        }
      }
      f.base = latest;
      f.version = c.version;
      replaceCustomer(c, f.peer, f.chatKey, f.accountId);
      render();
      return;
    }
    if (r.gone) { form = null; override = null; flash = { accountId: f.accountId, peer: f.peer, chatKey: f.chatKey, text: goneText(r), bad: true }; render(); return; }
    if (r.taken) {
      const reason = r.taken.reason || r.taken.field;
      const key = reason === 'email' ? 'email' : (Object.prototype.hasOwnProperty.call(fields, 'phone') ? 'phone' : 'additional_phones');
      f.errs = { [key]: r.taken.text || '' };
      if (Object.prototype.hasOwnProperty.call(f.base, key)) f.val[key] = Array.isArray(f.base[key]) ? [...f.base[key]] : f.base[key];
      render();
      return;
    }
    f.note = errText(r.error);
    render();
  }

  // ---- 新建 ----
  function renderPreserveFocus() {
    if (!rootEl || typeof document === 'undefined') { render(); return; }
    const ae = document.activeElement;
    let saved = null;
    if (ae && rootEl.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) {
      const ce = ae.closest('.lc-ce');
      saved = {
        key: ce ? ce.dataset.key : '',
        tag: ae.tagName,
        start: typeof ae.selectionStart === 'number' ? ae.selectionStart : null,
        end: typeof ae.selectionEnd === 'number' ? ae.selectionEnd : null,
      };
    }
    render();
    if (saved && saved.key) {
      const next = rootEl.querySelector(`.lc-ce[data-key="${saved.key}"] ${saved.tag.toLowerCase()}`);
      if (next) {
        next.focus({ preventScroll: true });
        if (saved.start !== null && typeof next.setSelectionRange === 'function') {
          try { next.setSelectionRange(saved.start, saved.end ?? saved.start); } catch (_) {}
        }
      }
    }
  }
  function activeClues() {
    const s = state;
    if (!s || !s.on || s.chat !== 'peer' || !s.peer) return null;
    const raw = (s.clues && typeof s.clues === 'object')
      ? s.clues
      : (clueCache && clueCache.accountId === (s.accountId || '') && clueCache.peer === s.peer && clueCache.jid === (s.jid || '') ? clueCache.fields : null);
    if (!raw) return null;
    const cleaned = {};
    const pTypes = productTypesFor(s);
    for (const key of EXTRACT_ORDER) {
      const v = cleanExtractVal(key, raw[key], s.payment_methods, pTypes);
      if (v) cleaned[key] = v;
    }
    return Object.keys(cleaned).length ? cleaned : null;
  }
  function openCreate(opts = {}) {
    const s = state;
    const manualPeer = opts.manualPeer === true || !s || s.chat !== 'peer' || !s.peer;
    if (!s || !s.on) return;
    if (!manualPeer && (s.chat !== 'peer' || !s.peer)) return;
    if (manualPeer && s.chat !== 'unknown' && s.chat !== 'group') return;
    flash = null;
    cancelFillState();
    cancelLinkPanel();
    abortClientExtract();
    const title = textOf(s.title);
    const titleIsNumber = !title || (s.peer && digitsOf(title) === s.peer) || /^[+\d\s().-]+$/.test(title);
    const prefill = !manualPeer && !titleIsNumber ? title : '';
    const allow = editable();
    const baseKeys = ['contact', 'country', 'next_follow', 'email', 'product_type', 'tags', 'note', 'address', 'payment_method', 'payment_email'];
    const keys = allow.length ? baseKeys.filter((k) => allow.includes(k)) : (manualPeer ? baseKeys.slice() : []);
    const allowedProductTypes = productTypesFor(s);
    const defaultProductType = allowedProductTypes.includes(DEFAULT_PRODUCT_TYPE) ? DEFAULT_PRODUCT_TYPE : (allowedProductTypes[0] || '');
    const val = { contact: prefill, country: !manualPeer && s.region ? countryName(s.region) : '', next_follow: '', email: '', product_type: defaultProductType, tags: [], note: '', address: '', payment_method: '', payment_email: '' };
    const f = {
      kind: 'create',
      manualPeer,
      accountId: s.accountId || '',
      peer: manualPeer ? '' : s.peer,
      peerInput: '',
      jid: s.jid || '',
      chatKey: s.chatKey || '',
      chatId: chatIdOf(s),
      peerShown: manualPeer ? '' : (s.peerShown || `+${s.peer}`),
      name: prefill,
      keys,
      base: {},
      val,
      productTypes: allowedProductTypes,
      dirty: new Set(),
      errs: {},
      conflicts: {},
      saving: false,
      extracting: false,
      note: '',
      more: false,
      focusName: manualPeer ? false : !prefill,
      focusPeer: manualPeer,
      exists: null,
    };
    const cachedClues = !manualPeer ? activeClues() : null;
    if (cachedClues) {
      const applied = applyPrefill(f, cachedClues, f.dirty, s.payment_methods, f.productTypes);
      if (applied.expandedMore) f.more = true;
    }
    form = f;
    const fn = !manualPeer ? extractFn() : null;
    if (fn && can().create && !offline()) {
      f.extracting = true;
      const myEpoch = extractEpoch;
      const myAcc = f.accountId;
      const myPeer = f.peer;
      const myJid = f.jid;
      Promise.resolve(fn({ mode: 'create', accountId: myAcc, peer: myPeer, jid: myJid })).catch(() => null).then((r) => {
        if (form !== f || extractEpoch !== myEpoch) return;
        f.extracting = false;
        if (!state || !state.on || state.chat !== 'peer' || !can().create || customers().length > 0 || (state.accountId || '') !== myAcc || state.peer !== myPeer || (state.jid || '') !== myJid) {
          renderPreserveFocus();
          return;
        }
        if (r && r.ok && r.fields && typeof r.fields === 'object') {
          const prevFields = (clueCache && clueCache.accountId === myAcc && clueCache.peer === myPeer && clueCache.jid === myJid && clueCache.fields) || {};
          clueCache = { accountId: myAcc, peer: myPeer, jid: myJid, fields: { ...prevFields, ...r.fields } };
          const applied = applyPrefill(f, r.fields, f.dirty, state.payment_methods, f.productTypes);
          if (applied.expandedMore) f.more = true;
        }
        renderPreserveFocus();
      });
    }
    render();
  }
  function createForm() {
    const f = form;
    const has = (k) => f.keys.includes(k);
    const nameIn = el('input', { class: `lc-in${f.errs.name ? ' bad' : ''}`, value: f.name, 'aria-label': '品牌名', maxlength: String(LIMITS.name), 'aria-required': 'true' });
    nameIn.addEventListener('input', () => { f.name = nameIn.value; if (f.dirty) f.dirty.add('name'); changed(); });
    let peerEl;
    let peerIn = null;
    if (f.manualPeer) {
      peerIn = el('input', { class: `lc-in${f.errs.peer ? ' bad' : ''}`, value: f.peerInput || '', 'aria-label': '电话', inputmode: 'tel', maxlength: String(LIMITS.phone), 'aria-required': 'true' });
      peerIn.addEventListener('input', () => { f.peerInput = peerIn.value; if (f.errs.peer) delete f.errs.peer; changed(); });
      peerEl = field('电话', peerIn, 'peer', f);
    } else {
      peerEl = el('div', { class: 'lc-ce', 'data-key': 'peer' }, el('div', { class: 'lc-label' }, '号码'), el('div', { class: 'lc-ro' }, f.peerShown));
    }
    const g = el('div', { class: 'lc-group' }, peerEl, field('品牌名', nameIn, 'name', f));
    if (has('contact')) g.append(field('联系人', input(f, 'contact', { 'aria-label': '联系人' }), 'contact', f));
    if (has('country')) g.append(field('国家地区', countrySelect(f), 'country', f));
    if (has('next_follow')) g.append(field('下次跟进', followField(f, false), 'next_follow', f));
    const moreKeys = ['email', 'product_type', 'tags', 'note', 'address', 'payment_method', 'payment_email'].filter(has);
    if (moreKeys.length) {
      g.append(el('button', { class: 'lc-foldbtn', type: 'button', 'aria-expanded': f.more ? 'true' : 'false', onclick: () => { f.more = !f.more; render(); } }, caret(), '更多'));
      if (f.more) {
        if (has('email')) g.append(field('邮箱', input(f, 'email', { type: 'email', 'aria-label': '邮箱' }), 'email', f));
        if (has('product_type')) g.append(field('主营产品', productPills(f), 'product_type', f));
        if (has('tags')) g.append(field('标签', tagEditor(f), 'tags', f));
        if (has('note')) {
          const ta = el('textarea', { class: 'lc-ta', 'aria-label': '客户备注', rows: '4' });
          ta.value = f.val.note || '';
          ta.addEventListener('input', () => { f.val.note = ta.value; if (f.dirty) f.dirty.add('note'); });
          g.append(field('客户备注', ta, 'note', f));
        }
        if (has('address')) {
          const ta = el('textarea', { class: `lc-ta lc-ta-addr${f.errs.address ? ' bad' : ''}`, 'aria-label': '地址', rows: '3' });
          ta.value = f.val.address || '';
          ta.addEventListener('input', () => { f.val.address = ta.value; if (f.dirty) f.dirty.add('address'); changed(); });
          g.append(field('地址', ta, 'address', f));
        }
        if (has('payment_method')) g.append(field('常用收款方式', pills(f), 'payment_method', f));
        if (has('payment_email')) g.append(field('付款邮箱', input(f, 'payment_email', { type: 'email', 'aria-label': '付款邮箱' }), 'payment_email', f));
      }
    }
    const fs = el('fieldset', { class: 'lc-fs lc-form', disabled: f.saving }, g);
    if (f.exists) fs.append(existsBlock(f));
    const acts = formActs(f, '存到来财');
    const stat = f.extracting ? el('div', { class: 'lc-extract-stat', role: 'status' }, el('span', { class: 'lc-spin', 'aria-hidden': 'true' }), el('span', null, '正在识别聊天信息…')) : null;
    const card = el('section', { class: 'lc-card lc-summary lc-creating', 'aria-label': '新建客户' },
      el('div', { class: 'lc-head' }, el('h3', null, '新建来财客户')), stat, fs, acts);
    card.addEventListener('keydown', onFormKey);
    if (f.focusPeer && peerIn) { f.focusPeer = false; setTimeout(() => peerIn.focus(), 0); }
    else if (f.focusName) { f.focusName = false; setTimeout(() => nameIn.focus(), 0); }
    return card;
  }
  function existsBlock(f) {
    const c = f.exists;
    const others = listOf(c.additional_phones);
    const peerDigits = f.manualPeer ? parseManualPeer(f.peerInput) : f.peer;
    const ok = !!peerDigits && can().save && editable().includes('additional_phones') && others.length < LIMITS.phones;
    return el('div', { class: 'lc-stack lc-exists' }, el('div', { class: 'lc-say' }, '你已有同名客户'),
      ok ? el('div', { class: 'lc-acts start' }, el('button', { class: 'lc-primary grow-ok', type: 'button', onclick: () => addToExisting(f, c, peerDigits) }, `把这个号码加到 ${textOf(c.name)}`)) : null);
  }
  async function addToExisting(f, c, peerDigits) {
    const peer = peerDigits || f.peer;
    const others = listOf(c.additional_phones);
    f.saving = true; render();
    let r;
    try { r = await api.save({ id: c.id, version: c.version, fields: { additional_phones: [...others, `+${peer}`] }, base: { additional_phones: others }, peer }); } catch (_) { r = { error: { text: '保存没成功' } }; }
    r = r || {};
    f.saving = false;
    if (form !== f) return;
    if (r.ok && r.customer) {
      form = null;
      if (f.manualPeer && f.chatKey && bindChatFn()) {
        Promise.resolve(bindChatFn()({ customerId: r.customer.id, accountId: f.accountId, chatKey: f.chatKey })).catch(() => null);
        replaceCustomer(r.customer, '', f.chatId, f.accountId);
      } else {
        replaceCustomer(r.customer, peer, '', f.accountId);
      }
      render();
      return;
    }
    f.note = r.taken ? (r.taken.text || '') : r.gone ? goneText(r) : errText(r.error);
    render();
  }
  async function submitCreate() {
    const f = form;
    const fields = {};
    for (const k of f.keys) {
      const v = norm(k, f.val[k]);
      if (Array.isArray(v) ? v.length : v) fields[k] = v;
    }
    f.errs = validate(fields, { create: true, name: f.name, productTypes: f.productTypes });
    const peer = f.manualPeer ? parseManualPeer(f.peerInput) : f.peer;
    if (!peer) f.errs.peer = BAD;
    f.note = '';
    if (Object.keys(f.errs).length) { render(); return; }
    f.saving = true; f.exists = null;
    render();
    let r;
    const req = f.manualPeer
      ? { peer, name: textOf(f.name), fields, bindChat: true, accountId: f.accountId, chatKey: f.chatKey }
      : { peer, name: textOf(f.name), fields };
    try { r = await api.create(req); } catch (_) { r = { error: { text: '保存没成功' } }; }
    r = r || {};
    f.saving = false;
    if (form !== f) return;
    if (r.ok && r.customer) {
      abortClientExtract();
      form = null;
      if (f.manualPeer) replaceCustomer(r.customer, '', f.chatId, f.accountId);
      else replaceCustomer(r.customer, peer, '', f.accountId);
      // found：点保存前重新查时就查到了（不是这次新建撞上的），直接显示那张卡，不说「已在来财」
      flash = r.created === false && !r.found ? { accountId: f.accountId, peer: f.manualPeer ? '' : peer, chatKey: f.manualPeer ? f.chatId : '', text: '已在来财', bad: false } : null;
      render();
      return;
    }
    if (r.exists && r.customer) { f.exists = r.customer; render(); return; }
    if (r.taken) {
      if (r.taken.reason === 'name') { f.errs = { name: r.taken.text || '这个客户已经有人在跟进，请找管理员' }; render(); return; }
      if (f.manualPeer) { f.errs = { peer: r.taken.text || '' }; render(); return; }
      form = null;
      flash = { accountId: f.accountId, peer, chatKey: '', text: r.taken.text || '', bad: false, taken: true };
      render();
      return;
    }
    f.note = errText(r.error);
    render();
  }
  function startCreate(btn) {
    if (!state || !state.on) return;
    if (state.chat === 'unknown' || state.chat === 'group') {
      openCreate({ manualPeer: true });
      return;
    }
    if (!state.peer) return;
    const peer = state.peer;
    waitCreate = peer;
    btn.disabled = true;
    Promise.resolve(api.refresh ? api.refresh(true) : null).catch(() => null).then((s) => {
      if (s && typeof s === 'object' && 'phase' in s) update(s);
      if (waitCreate !== peer) return;
      waitCreate = '';
      if (!state || state.peer !== peer || form) return;
      if (customers().length || offline() || (state.error && state.error.kind === 'rate') || state.taken) { render(); return; }
      openCreate();
    });
  }

  // ---- 关联已有客户轻搜索面板（状态 B 补入附加电话 / 状态 C 仅会话关联） ----
  function canLinkPeer() {
    return !!(can().save && editable().includes('additional_phones') && !offline() && searchFn());
  }
  function canBindChat() {
    return !!(state && state.on && (state.chat === 'unknown' || state.chat === 'group') && !offline() && searchFn() && bindChatFn());
  }
  function openLinkPanel(mode) {
    const s = state;
    if (!s || !s.on) return;
    if (mode === 'peer' && (!s.peer || !canLinkPeer())) return;
    if (mode === 'chat' && !canBindChat()) return;
    flash = null;
    cancelFillState();
    cancelLinkPanel();
    const myEpoch = ++linkEpoch;
    linkPanel = {
      mode,
      accountId: s.accountId || '',
      peer: mode === 'peer' ? s.peer : '',
      peerShown: mode === 'peer' ? (s.peerShown || `+${s.peer}`) : '',
      jid: s.jid || '',
      chatKey: s.chatKey || '',
      chatId: chatIdOf(s),
      query: '',
      loading: true,
      busyId: '',
      items: [],
      searched: false,
      cloudSearch: true,
      err: '',
      epoch: myEpoch,
      focusSearch: true,
    };
    render();
    runLinkSearch(linkPanel);
  }
  async function runLinkSearch(lp) {
    const fn = searchFn();
    if (!lp || !fn) return;
    const myEpoch = ++linkEpoch;
    lp.epoch = myEpoch;
    lp.loading = true;
    lp.err = '';
    renderLinkResults();
    let r = null;
    try {
      r = await fn({ query: lp.query, accountId: lp.accountId, peer: lp.peer, jid: lp.jid, chatKey: lp.chatKey });
    } catch (_) {
      r = { ok: false, error: { text: '没查到客户列表' }, customers: [] };
    }
    if (linkPanel !== lp || linkEpoch !== myEpoch) return;
    lp.loading = false;
    lp.searched = true;
    if (r && r.ok && Array.isArray(r.customers)) {
      lp.items = r.customers;
      lp.cloudSearch = r.cloudSearch !== false;
      // 云端搜索出错（429、5xx、超时、断网）又没有本地结果：报错，不说「没有匹配」
      if (r.cloudFailed && !r.customers.length) lp.err = '没查到客户列表';
    } else if (r && !r.stale) {
      lp.items = [];
      lp.err = (r.error && r.error.text) || '没查到客户列表';
    }
    renderLinkResults();
  }
  async function pickLinkCustomer(lp, c) {
    if (!lp || !c || lp.busyId) return;
    const s = state;
    if (!s || !s.on || (s.accountId || '') !== lp.accountId) { cancelLinkPanel(); render(); return; }
    if (lp.mode === 'peer') {
      if (s.chat !== 'peer' || s.peer !== lp.peer || (s.jid || '') !== lp.jid) { cancelLinkPanel(); render(); return; }
      if (!can().save || !editable().includes('additional_phones')) { lp.err = '当前角色没有修改电话的权限'; render(); return; }
      const existingNums = [c.phone, ...(Array.isArray(c.additional_phones) ? c.additional_phones : [])].map(digitsOf);
      if (existingNums.includes(lp.peer)) {
        lp.busyId = c.id;
        lp.err = '';
        render();
        let refreshFailed = false;
        try {
          if (api.refresh) await api.refresh(true);
        } catch (_) {
          refreshFailed = true;
        }
        if (linkPanel !== lp) return;
        lp.busyId = '';
        const latest = state;
        const matched = !refreshFailed
          && latest
          && latest.on
          && accOf(latest) === lp.accountId
          && latest.chat === 'peer'
          && latest.peer === lp.peer
          && (latest.jid || '') === lp.jid
          && Array.isArray(latest.customers)
          && latest.customers.some((item) => item && item.id === c.id);
        if (matched) {
          cancelLinkPanel();
          flash = null;
          render();
          return;
        }
        lp.err = (latest && latest.error && latest.error.text) || '刷新后未在来财匹配到该客户，请重新搜索或刷新后再试';
        render();
        return;
      }
      const others = listOf(c.additional_phones);
      if (others.length >= LIMITS.phones) { lp.err = '该客户电话数量已达上限'; render(); return; }
      lp.busyId = c.id;
      lp.err = '';
      render();
      let r;
      try {
        r = await api.save({ id: c.id, version: c.version, fields: { additional_phones: [...others, `+${lp.peer}`] }, base: { additional_phones: others }, peer: lp.peer });
      } catch (_) {
        r = { error: { text: '关联没成功' } };
      }
      if (linkPanel !== lp) return;
      lp.busyId = '';
      r = r || {};
      if (r.ok && r.customer) {
        cancelLinkPanel();
        replaceCustomer(r.customer, lp.peer, '', lp.accountId);
        flash = null;
        render();
        return;
      }
      lp.err = r.taken ? (r.taken.text || '') : r.gone ? goneText(r) : r.conflicts ? '来财里刚被同事修改，请重新搜索后再关联' : errText(r.error);
      render();
      return;
    }
    // 状态 C：仅会话级手动关联，绝不修改来财电话字段
    if ((s.chat !== 'unknown' && s.chat !== 'group') || (s.chatKey || '') !== lp.chatKey) { cancelLinkPanel(); render(); return; }
    const fn = bindChatFn();
    if (!fn) return;
    lp.busyId = c.id;
    lp.err = '';
    render();
    let r;
    try { r = await fn({ customerId: c.id, accountId: lp.accountId, chatKey: lp.chatKey }); } catch (_) { r = { ok: false }; }
    if (linkPanel !== lp) return;
    lp.busyId = '';
    if (r && r.ok && r.customer) {
      cancelLinkPanel();
      replaceCustomer(r.customer, '', lp.chatId, lp.accountId);
      flash = null;
      render();
      return;
    }
    lp.err = (r && r.error && r.error.text) || '关联没成功';
    render();
  }
  function renderLinkResults() {
    if (!rootEl || !linkPanel) return;
    const box = rootEl.querySelector('.lc-link-results');
    if (!box) { render(); return; }
    box.replaceChildren(...linkResultNodes(linkPanel));
  }
  function linkResultNodes(lp) {
    if (lp.loading) return [el('div', { class: 'lc-match-empty' }, '正在查找在库客户…')];
    const out = [];
    if (lp.err) out.push(el('div', { class: 'lc-err', role: 'alert' }, lp.err));
    if (!lp.items.length) {
      if (out.length) return out;
      const tip = lp.query
        ? (lp.cloudSearch ? '你名下没有匹配的客户' : '没有找到，可输入完整电话号码查找')
        : '输入品牌名、联系人或完整电话号码查找';
      return [el('div', { class: 'lc-match-empty' }, tip)];
    }
    out.push(el('div', { class: 'lc-match-list' }, ...lp.items.map((c) => {
      const sub = [textOf(c.country), textOf(c.contact), textOf(c.phone)].filter(Boolean).join(' / ');
      const busy = lp.busyId === c.id;
      return el('div', { class: 'lc-match-item', 'data-id': c.id },
        el('div', { class: 'lc-match-info' },
          el('strong', null, textOf(c.name) || textOf(c.contact) || c.id),
          sub ? el('span', null, sub) : null),
        el('button', {
          class: 'lc-ghost lc-match-pick',
          type: 'button',
          disabled: !!lp.busyId,
          onclick: () => pickLinkCustomer(lp, c),
        }, busy ? '关联中…' : '关联'));
    })));
    return out;
  }
  function linkSearchCard(lp) {
    const inp = el('input', {
      class: 'lc-in lc-link-search',
      type: 'search',
      value: lp.query,
      placeholder: '输入品牌名、联系人或电话',
      'aria-label': '搜索在库客户',
      disabled: !!lp.busyId,
    });
    inp.addEventListener('input', () => {
      lp.query = inp.value;
      if (linkDebounce) clearTimeout(linkDebounce);
      linkDebounce = setTimeout(() => { linkDebounce = null; if (linkPanel === lp) runLinkSearch(lp); }, 200);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); if (!lp.busyId) { cancelLinkPanel(); render(); } return; }
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (linkDebounce) { clearTimeout(linkDebounce); linkDebounce = null; }
      runLinkSearch(lp);
    });
    const head = el('div', { class: 'lc-head' },
      el('h3', null, '关联已有客户'),
      el('button', { class: 'lc-ghost lc-link-cancel', type: 'button', disabled: !!lp.busyId, onclick: () => { cancelLinkPanel(); render(); } }, '取消'));
    const results = el('div', { class: 'lc-link-results' }, ...linkResultNodes(lp));
    const card = el('section', { class: 'lc-card lc-subpanel lc-linking', 'aria-label': '关联已有客户' }, head, inp, results);
    if (lp.focusSearch) { lp.focusSearch = false; setTimeout(() => inp.focus(), 0); }
    return card;
  }

  // ---- 状态 B 与 状态 C 卡片 ----
  function unlinkedCard(s) {
    const phoneText = s.peerShown || `+${s.peer}`;
    const title = textOf(s.title);
    const titleIsNumber = !title || digitsOf(title) === s.peer || /^[+\d\s().-]+$/.test(title);
    const top = el('div', { class: 'lc-unlinked-top' },
      el('div', { class: 'lc-icon-box', 'aria-hidden': 'true' }, icon('user-plus', 18)),
      el('div', { class: 'lc-unlinked-meta' },
        el('div', { class: 'lc-unlinked-phone' }, el('span', null, phoneText), copyBtn(phoneText)),
        !titleIsNumber ? el('div', { class: 'lc-unlinked-nick' }, `WhatsApp 昵称：${title}`) : null));
    const stack = el('div', { class: 'lc-btn-stack' });
    if (can().create && !offline()) {
      const b = el('button', { class: 'lc-primary wide lc-create', type: 'button' }, '新建客户');
      b.addEventListener('click', () => startCreate(b));
      stack.append(countdown(b, '新建客户'));
    }
    if (canLinkPeer()) {
      stack.append(el('button', { class: 'lc-secondary wide lc-link-btn', type: 'button', disabled: rateLeft() > 0, onclick: () => openLinkPanel('peer') }, icon('link', 14), '关联已有客户'));
    }
    return el('section', { class: 'lc-card lc-unlinked', 'aria-label': '未建档联系人' },
      top,
      el('div', { class: 'lc-unlinked-status' }, '来财里还没有这位客户'),
      stack.childNodes.length ? stack : null);
  }
  function clueCard(clues) {
    const rows = [];
    for (const key of EXTRACT_ORDER) {
      const v = clues[key];
      if (!v) continue;
      const isCopy = key === 'email' || key === 'payment_email';
      const dd = el('dd', null);
      if (isCopy) dd.append(copyRow(v));
      else dd.append(el('span', null, v));
      rows.push(el('div', { class: 'lc-field', 'data-key': key }, el('dt', null, EXTRACT_LABELS[key] || key), dd));
    }
    if (!rows.length) return null;
    return el('section', { class: 'lc-card lc-clue', 'aria-label': '聊天识别线索' },
      el('div', { class: 'lc-clue-head' },
        el('span', { class: 'lc-clue-title' }, icon('sparkle', 13), el('span', null, '聊天识别到线索')),
        el('span', { class: 'lc-clue-badge' }, '新建时自动预填')),
      el('dl', { class: 'lc-facts' }, ...rows));
  }
  function emptyCard(titleText, descText, withActions) {
    const stack = withActions ? el('div', { class: 'lc-btn-stack' }) : null;
    if (stack) {
      if (can().create !== false && !offline()) {
        const b = el('button', { class: 'lc-primary wide lc-create', type: 'button', onclick: () => startCreate(b) }, '新建客户');
        stack.append(countdown(b, '新建客户'));
      }
      if (canBindChat()) {
        stack.append(el('button', { class: 'lc-secondary wide lc-link-btn', type: 'button', onclick: () => openLinkPanel('chat') }, icon('link', 14), '关联已有客户'));
      }
    }
    return el('section', { class: 'lc-card lc-empty-card', 'aria-label': titleText },
      el('div', { class: 'lc-empty-icon', 'aria-hidden': 'true' }, icon('id-card', 19)),
      el('h4', null, titleText),
      descText ? el('p', null, descText) : null,
      stack && stack.childNodes.length ? stack : null);
  }
  function boundBar(s) {
    const unbind = unbindChatFn();
    return el('div', { class: 'lc-bound-bar', role: 'status' },
      el('span', null, '已手动关联客户'),
      el('div', { class: 'lc-bound-bar-acts' },
        canBindChat() ? el('button', { class: 'lc-ghost lc-rebind', type: 'button', onclick: () => openLinkPanel('chat') }, '更换') : null,
        unbind ? el('button', {
          class: 'lc-ghost lc-unbind',
          type: 'button',
          onclick: () => {
            override = null;
            flash = null;
            Promise.resolve(unbind({ accountId: s.accountId, chatKey: s.chatKey })).catch(() => null);
          },
        }, '取消关联') : null));
  }

  // ---- 整块 ----
  function blocks() {
    const out = [];
    const s = state;
    if (!s || !s.on) {
      out.push(emptyCard('暂未开启来财客户资料', '登录团队并开启客户资料功能后即可在此查看', false));
      return out;
    }
    if (switching || s.chat === 'switching') {
      out.push(el('section', { class: 'lc-card lc-loading-card', role: 'status', 'aria-label': '正在加载客户资料' },
        el('span', { class: 'lc-spin', 'aria-hidden': 'true' }),
        el('span', { class: 'lc-loading-text' }, '正在加载客户资料…')));
      return out;
    }
    if (s.chat === 'none') {
      out.push(emptyCard('当前未打开对话', '在左侧选择一个对话后查看来财客户资料', false));
      return out;
    }
    if (linkPanel) {
      out.push(linkSearchCard(linkPanel));
      return out;
    }
    if (s.error && s.error.kind) out.push(errorNote(s.error));
    if (s.notice) out.push(note(String(s.notice), 'plain'));
    if (flashMatches(flash, s) && flash.text && flash.text !== s.notice && !flash.taken) out.push(note(flash.text, flash.bad ? 'bad' : 'plain'));
    const list = customers();
    if (list.length) {
      const c = current();
      if (!c.card) { out.push(s.phase === 'loading' ? note('读取中…', 'plain') : cutCard(c)); return out; }
      if (s.manualBound) out.push(boundBar(s));
      const w = activeWatch(c);
      if (w) out.push(watchBanner(w));
      if (fillPanel && fillPanel.peer === s.peer && fillPanel.customerId === c.id && (fillPanel.accountId || '') === (s.accountId || '')) {
        out.push(fillBox());
      }
      if (c.card.pin_note) out.push(el('div', { class: 'lc-pin', role: 'note' }, el('div', { class: 'lc-pin-head' }, icon('pin', 12), '永久备注'), el('p', null, c.card.pin_note + (c.card.pin_note_cut ? '…' : ''))));
      out.push(summary(c));
      if (Object.prototype.hasOwnProperty.call(c, 'next_follow')) out.push(schedule(c));
      const people = contacts(c.card);
      if (people) out.push(people);
      return out;
    }
    if (s.chat === 'unknown' || s.chat === 'group') {
      out.push(emptyCard('当前对话未关联客户资料', '群聊和没有手机号的对话对不上客户', true));
      return out;
    }
    if (s.phase === 'loading' || waitCreate === s.peer) {
      out.push(el('section', { class: 'lc-card lc-loading-card', role: 'status', 'aria-label': '正在加载客户资料' },
        el('span', { class: 'lc-spin', 'aria-hidden': 'true' }),
        el('span', { class: 'lc-loading-text' }, '读取中…')));
      return out;
    }
    const taken = (s.taken && s.taken.text) || (flashMatches(flash, s) && flash.taken ? flash.text : '');
    if (taken) { out.push(el('div', { class: 'lc-card lc-summary lc-taken' }, el('div', { class: 'lc-num' }, s.peerShown || `+${s.peer}`), el('div', { class: 'lc-say' }, taken))); return out; }
    if (s.phase === 'ready') {
      out.push(unlinkedCard(s));
      const clues = activeClues();
      if (clues) {
        const cc = clueCard(clues);
        if (cc) out.push(cc);
      }
    }
    return out;
  }
  let pendingRender = false;
  let selHoldTimer = null;
  let selBound = false;
  const SEL_HOLD_MS = 15000;
  function cardSelected() {
    if (!rootEl || typeof document === 'undefined' || !document.getSelection) return false;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    return rootEl.contains(sel.anchorNode) || rootEl.contains(sel.focusNode);
  }
  function onSelChange() {
    if (!pendingRender || !rootEl || !rootEl.isConnected) return;
    if (!cardSelected()) render(true);
  }
  function render(force = true) {
    if (!rootEl) return;
    if (!force && !form && cardSelected()) {
      pendingRender = true;
      if (!selHoldTimer && typeof setTimeout === 'function') {
        selHoldTimer = setTimeout(() => { selHoldTimer = null; if (pendingRender) render(true); }, SEL_HOLD_MS);
      }
      return;
    }
    pendingRender = false;
    if (selHoldTimer) { clearTimeout(selHoldTimer); selHoldTimer = null; }
    timeNodes = [];
    countNodes = [];
    rootEl.textContent = '';
    const parts = form ? [state && state.error && state.error.kind === 'rate' ? errorNote(state.error) : null, form.kind === 'edit' ? editForm() : createForm()].filter(Boolean) : blocks();
    rootEl.append(...parts);
    rootEl.hidden = !parts.length;
    syncWatchTabDot();
    armTimers();
  }

  // ---- 走表 ----
  function tick(t) {
    syncWatchTabDot();
    const at = typeof t === 'number' ? t : now();
    for (const n of timeNodes) {
      const c = clock(n.zone, at);
      if (!c) continue;
      if (n.t.textContent !== c.text) n.t.textContent = c.text;
      n.dot.classList.toggle('night', !c.day);
    }
    if (countNodes.length) {
      if (countNodes.some((c) => c.until - at <= 0)) { if (!form || !form.saving) render(false); return; }
      for (const { n, until } of countNodes) { const v = mmss(until - at); if (n.textContent !== v) n.textContent = v; }
    }
  }
  function armTimers() {
    if (typeof setTimeout !== 'function' || !rootEl || !rootEl.isConnected) return;
    if (timeNodes.length && !minuteTimer) {
      const next = () => { minuteTimer = setTimeout(() => { minuteTimer = null; tick(now()); if (timeNodes.length) next(); }, 60000 - (Date.now() % 60000) + 50); };
      next();
    }
    if (countNodes.length && !secTimer) {
      secTimer = setInterval(() => { tick(now()); if (!countNodes.length) { clearInterval(secTimer); secTimer = null; } }, 1000);
    }
  }

  function resetTransientForSwitch() {
    actionEpoch += 1;
    quick = false;
    form = null;
    waitCreate = '';
    schedOpen = false;
    addingTag = false;
    override = null;
    flash = null;
    cancelFillState();
    cancelLinkPanel();
    abortClientExtract();
  }

  const switchDigits = (s) => {
    const d = String(s || '').replace(/\D/g, '');
    return d.length >= 7 && d.length <= 15 ? d : '';
  };
  const snapOf = (s) => (s ? {
    accountId: accOf(s),
    chat: s.chat || '',
    peer: s.peer || '',
    jid: s.jid || '',
    chatKey: s.chatKey || '',
    title: s.title || '',
    phase: s.phase || '',
  } : null);

  function onChatSwitching(nextCtx) {
    if (!state || !state.on) return;
    const nextAcc = nextCtx && typeof nextCtx.accountId === 'string' ? nextCtx.accountId : accOf(state);
    const nextKey = nextCtx && typeof nextCtx.chatKey === 'string' ? nextCtx.chatKey : '';
    const nextTitle = nextCtx && typeof nextCtx.title === 'string' ? nextCtx.title : '';
    if (nextAcc === accOf(state) && nextKey && nextKey === (state.chatKey || state.jid || '')) return;
    const prev = (switching && switching.prev) || snapOf(state);
    const staleTitles = new Set(switching && switching.staleTitles ? switching.staleTitles : []);
    const stalePeers = new Set(switching && switching.stalePeers ? switching.stalePeers : []);
    if (prev && prev.title) staleTitles.add(prev.title);
    if (prev && prev.peer) stalePeers.add(prev.peer);
    if (switching && switching.title) staleTitles.add(switching.title);
    const oldSwDigits = switching ? switchDigits(switching.title) : '';
    if (oldSwDigits) stalePeers.add(oldSwDigits);
    if (nextTitle) staleTitles.delete(nextTitle);
    const nextDigits = switchDigits(nextTitle);
    if (nextDigits) stalePeers.delete(nextDigits);
    const afterSeq = state && Number.isFinite(state.seq) ? state.seq : -1;
    switching = { accountId: nextAcc, chatKey: nextKey, title: nextTitle, prev, afterSeq, staleTitles, stalePeers };
    resetTransientForSwitch();
    render(true);
  }

  function clearSwitching() {
    if (!switching) return;
    switching = null;
    render(true);
  }

  function isSwitching() { return !!switching; }

  function update(s) {
    const prevPeer = state && state.peer;
    const prevAcc = state && state.accountId;
    const prevJid = state && state.jid;
    const prevChat = state && state.chat;
    const prevChatKey = state && state.chatKey;
    const prevOn = !!(state && state.on);
    state = s || null;
    const peer = state && state.peer;
    const acc = state && state.accountId;
    const jid = state && state.jid;
    const chat = state && state.chat;
    const chatKey = state && state.chatKey;
    const on = !!(state && state.on);
    const nextSession = state && Number.isInteger(state.watchSessionEpoch) ? state.watchSessionEpoch : null;
    const sessionReset = (!on && prevOn) || (nextSession !== null && watchSessionEpoch !== null && nextSession !== watchSessionEpoch);
    if (sessionReset) {
      localDismissed.clear();
      watchInflight.clear();
      watchSaveEpoch += 1;
      clueCache = null;
      switching = null;
      resetTransientForSwitch();
    }
    if (nextSession !== null) watchSessionEpoch = nextSession;
    const contextChanged = peer !== prevPeer || acc !== prevAcc || jid !== prevJid || chat !== prevChat || chatKey !== prevChatKey || !on;
    if (switching) {
      if (!on) {
        switching = null;
      } else {
        const sameAcc = acc === switching.accountId;
        const curTitle = (state && typeof state.title === 'string') ? state.title : '';
        const swTitle = switching.title || '';
        const swDigits = switchDigits(swTitle);
        const phoneMatch = !!(swDigits && peer && swDigits === peer);
        const isStaleTitle = !!(curTitle && switching.staleTitles && switching.staleTitles.has(curTitle) && curTitle !== swTitle && !phoneMatch);
        const isStalePeer = !!(!curTitle && peer && switching.stalePeers && switching.stalePeers.has(peer) && !phoneMatch);
        const isStaleTarget = isStaleTitle || isStalePeer;
        const prev = switching.prev;
        const curPhase = (state && state.phase) || '';
        const sameAsPrev = !!(prev
          && acc === prev.accountId
          && (chat || '') === prev.chat
          && (peer || '') === prev.peer
          && (jid || '') === prev.jid
          && (chatKey || '') === prev.chatKey
          && curTitle === prev.title
          && curPhase === prev.phase);
        const newerSeq = !!(switching.afterSeq >= 0 && state && Number.isFinite(state.seq) && state.seq > switching.afterSeq);
        const alignedEmpty = !!(sameAcc && !swTitle && !switching.chatKey && (chat === 'none' || chat === 'unknown'));
        if (sameAcc) {
          if (chat === 'switching' || (curPhase === 'loading' && !isStaleTarget)) {
            switching = null;
          } else if (!isStaleTarget && (!sameAsPrev || newerSeq || alignedEmpty)) {
            switching = null;
          }
        }
      }
    }
    if (contextChanged) {
      const nextPickKey = `${acc || ''}|${peer || ''}`;
      if (pickPeer !== nextPickKey) { pick = 0; pickPeer = nextPickKey; }
      if (clueCache && (clueCache.accountId !== (acc || '') || clueCache.peer !== (peer || '') || clueCache.jid !== (jid || ''))) clueCache = null;
      resetTransientForSwitch();
    }
    if (override) {
      const keep = !!(state && overrideMatches(override, state));
      if (!keep) override = null;
    }
    if (override && state) {
      const list = Array.isArray(state.customers) ? state.customers : [];
      const isStateC = state.chat === 'unknown' || state.chat === 'group';
      if ((isStateC && state.manualBound === false) || (state.phase === 'ready' && !list.length)) {
        override = null;
      } else {
        const same = list.find((c) => c && c.id === override.customer.id);
        if (same && (Number(same.version) || 0) >= (Number(override.customer.version) || 0)) override = null;
      }
    }
    // 同一对话的后台推送不打断编辑/新建表单；一旦切换对话或账号，上方已立即安全关闭表单防串客
    if (!contextChanged && form) { syncWatchTabDot(); return; }
    render(contextChanged);
  }

  return {
    mount(h) {
      host = h;
      rootEl = el('div', { class: 'cc-wrap cc-card' });
      host.append(rootEl);
      bindPanelObserver();
      if (!selBound && typeof document !== 'undefined' && document.addEventListener) {
        selBound = true;
        document.addEventListener('selectionchange', onSelChange);
      }
      render(true);
    },
    update,
    onChatSwitching,
    clearSwitching,
    isSwitching,
    busy() { return !!form; },
    tick,
  };
}

const api = Object.assign({ create }, helpers);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.CrmCard = api;
})(typeof window !== 'undefined' ? window : globalThis);
