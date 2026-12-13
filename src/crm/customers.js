// 客户资料卡（来财的客户）：认号码、调来财的 customers/lookup、save、create，错误怎么说，缓存，保存冲突怎么合。
// 只有纯逻辑，不碰 Electron，node 里就能测（scripts/check-crm-api.js）。接口在主进程里怎么用见 customer-ipc.js。
// 号码只在主进程里用，不写日志。
const { fromChatId, fromText } = require('../customer-time');
const { cloudError } = require('../translate');
const { isSafeLink } = require('../links');

const TTL_MS = 10 * 60 * 1000; // 查到和查不到都记 10 分钟
const TAKEN_MS = 10 * 60 * 1000; // 新建时号码、邮箱被占用：这个号码 10 分钟内记住
const BUSY_WAIT_MAX_S = 60; // 503：最多等 60 秒再悄悄试一次
const PEER = /^[1-9]\d{7,14}$/; // 来财要 8 到 15 位、不以 0 开头
const ORDER_CUSTOMER_ID = /^[A-Za-z0-9._:@-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const URL_CTRL = /[\u0000-\u001f\u007f]/;
const ALLOWED_ORDER_HOST = 'laicrm.com';
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i;

function parseCloudOrigin(serverBase, opts = {}) {
  if (typeof serverBase !== 'string') return '';
  const raw = serverBase.trim();
  if (!raw || URL_CTRL.test(raw)) return '';
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.username || u.password) return '';
  if (u.protocol === 'https:' && u.hostname === ALLOWED_ORDER_HOST && u.port === '' && u.origin === `https://${ALLOWED_ORDER_HOST}`) {
    return u.origin;
  }
  if (opts && opts.allowTest === true) {
    if ((u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOST.test(u.hostname)) return u.origin;
    if (typeof opts.testBase === 'string' && opts.testBase.trim()) {
      try {
        const tb = new URL(opts.testBase.trim());
        if (!tb.username && !tb.password && (tb.protocol === 'https:' || (tb.protocol === 'http:' && LOOPBACK_HOST.test(tb.hostname))) && u.origin === tb.origin) {
          return u.origin;
        }
      } catch {}
    }
  }
  return '';
}

function isSafeOrderUrl(rawUrl, serverBase, opts = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl || URL_CTRL.test(rawUrl) || !isSafeLink(rawUrl)) return false;
  const expectedOrigin = parseCloudOrigin(serverBase, opts);
  if (!expectedOrigin) return false;
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.username || u.password || u.origin !== expectedOrigin) return false;
  if (u.pathname !== '/' || u.search !== '') return false;
  return /^#order\/new\?customer=[^&#\s]+$/.test(u.hash);
}

function buildNewOrderUrl(serverBase, customerId, opts = {}) {
  if (typeof customerId !== 'string') return '';
  const id = customerId.trim();
  if (!id || !ORDER_CUSTOMER_ID.test(id) || URL_CTRL.test(id)) return '';
  const origin = parseCloudOrigin(serverBase, opts);
  if (!origin) return '';
  const url = `${origin}/#order/new?customer=${encodeURIComponent(id)}`;
  return isSafeOrderUrl(url, serverBase, opts) ? url : '';
}

// 当前打开的对话 -> { chat: 'none' | 'group' | 'unknown' | 'peer', peer }。
// 依次用：对话编号里的号码、标题本身是号码、经可靠来源查到的号码：
//   - why 以 lid: 开头（隐私编号映射，含轻量号 lid:lite 与同客混存校验 lid:pair）
//   - why 以 msg: 开头（当前对话真实消息 ID 在 model-storage 反查出的单聊 @c.us）
//   - why 以 drawer: 开头（已打开且标题精确匹配当前对话的单聊「聯絡人資料 / Contact info」唯一号码）
// 仍然绝不按名字猜（why:'name'），不用本地客户名单里的电话：猜错了会改到别人的客户
const TRUSTED_WHY = /^(?:lid:|msg:|drawer:)/;
function peerOf(input) {
  if (!input || typeof input !== 'object') return { chat: 'none', peer: '' };
  const { chat, title, digits, why } = input;
  if (!chat && !title) return { chat: 'none', peer: '' };
  const id = fromChatId(chat);
  if (id.group) return { chat: 'group', peer: '' };
  const looked = String(digits || '');
  const trusted = typeof why === 'string' && TRUSTED_WHY.test(why);
  const peer = [id.digits, fromText(title), trusted ? looked : ''].find((d) => d && PEER.test(d)) || '';
  return peer ? { chat: 'peer', peer } : { chat: 'unknown', peer: '' };
}

const str = (v, n = 2000) => (typeof v === 'string' ? v.slice(0, n) : '');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const waitS = (json, retryAfter) => {
  if (json && Number.isFinite(json.retry_after_s) && json.retry_after_s > 0) return json.retry_after_s;
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter / 1000;
  return 0;
};

// 新建、保存时号码或邮箱被占用（403 taken）怎么说
function takenText(taken) {
  const t = isObj(taken) ? taken : {};
  if (t.reason === 'name') return '这个客户已经有人在跟进，请找管理员';
  const what = t.reason === 'email' ? '邮箱' : '号码';
  if (t.reason === 'email' && t.unclear === true) return '这个邮箱一时查不清，请找管理员';
  if (typeof t.owner === 'string' && t.owner.trim()) return `这个${what}是 ${t.owner.trim().slice(0, 80)} 的客户，请找管理员`;
  if (t.pool === true) return `这个${what}在公海里，请找管理员`;
  return `这个${what}已经是别人的客户，请找管理员`;
}

// 来财的回答 -> { kind, text, until, taken }。status 0 = 连不上（请求没发出去或没回答）。
// kind：ok | offline | bad_input | rejected | failed | auth | config | forbidden | taken | gone | stale | exists | rate | busy
// 界面（crm-card.js）只给 offline、busy、failed 配「重试」：rejected（400、413、415）再发一次也一样，不给
// until：429、503 时到什么时候（毫秒时间戳）为止不再发；taken：403 taken 的原因（带 text）
// route 是 'lookup' 时，出错说「没读到客户资料」（不是保存）
function classify(status, json, retryAfter = null, now = Date.now(), route = '') {
  const j = isObj(json) ? json : {};
  const fail = route === 'lookup' ? '没读到客户资料' : '保存没成功';
  const code = typeof j.error === 'string' ? j.error : '';
  const out = (kind, text, extra = {}) => ({ kind, text, until: 0, taken: null, ...extra });
  if (!status) return out('offline', '连不上来财');
  if (status >= 200 && status < 300 && j.ok === true) return out('ok', '');
  if (status === 401 || (status === 403 && (code === 'revoked' || code === 'login_required' || j.revoked === true))) {
    return out('auth', cloudError(status, { ...j, revoked: j.revoked === true || code === 'revoked' }).text);
  }
  if (status === 426) return out('config', cloudError(426, j).text);
  if (status === 403 && code === 'taken') {
    const taken = { reason: j.reason === 'email' ? 'email' : j.reason === 'name' ? 'name' : 'phone' };
    if (typeof j.owner === 'string' && j.owner.trim()) taken.owner = j.owner.trim().slice(0, 80);
    if (j.pool === true) taken.pool = true;
    if (j.unclear === true) taken.unclear = true;
    taken.text = takenText(taken);
    return out('taken', taken.text, { taken });
  }
  if (status === 403) return out('forbidden', fail);
  if (status === 404) return out('gone', '这位客户已不在你名下');
  if (status === 409 && code === 'exists') return out('exists', '你已有同名客户');
  if (status === 409) return out('stale', '');
  if (status === 400 && code === 'bad_input') return out('bad_input', '格式不对');
  if (status === 400 || status === 413 || status === 415) return out('rejected', fail);
  if (status === 429) {
    const s = waitS(j, retryAfter) || 60;
    return out('rate', `操作太频繁，${Math.max(1, Math.ceil(s / 60))} 分钟后再试`, { until: now + Math.round(s * 1000) });
  }
  if (status === 503) {
    const s = Math.min(waitS(j, retryAfter) || 5, BUSY_WAIT_MAX_S);
    return out('busy', '来财正忙', { until: now + Math.round(s * 1000) });
  }
  return out('failed', fail); // 500、回答不对：可以重试
}

// 调来财的三个接口。call(route, body) -> { ok, status, json, retryAfter }（translator.callCloud 的样子），连不上时抛错。
// 返回 { status, json, retryAfter }；连不上时 status 0。503 按 retry_after_s 等一下（最多 60 秒）悄悄再试一次
function Client({ call, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function once(route, body) {
    try {
      const res = await call(route, body);
      return { status: res.status, json: res.json, retryAfter: res.retryAfter ?? null };
    } catch (e) {
      return { status: 0, json: null, retryAfter: null, error: (e && e.kind) || 'network' };
    }
  }
  async function send(route, body) {
    const r = await once(route, body);
    if (r.status !== 503) return r;
    await wait(Math.min(waitS(r.json, r.retryAfter) || 5, BUSY_WAIT_MAX_S) * 1000);
    return once(route, body);
  }
  return {
    lookup: (peers) => send('lookup', { peers }),
    save: (id, version, fields) => send('save', { id, version, fields }),
    create: (peer, name, fields) => send('create', { name, peer, ...(fields && Object.keys(fields).length ? { fields } : {}) }),
    search: (q) => send('search', { q }),
  };
}

// 来财回答里的一位客户：只留对的类型（防坏数据），card 原样留给界面画
function cleanCustomer(c) {
  if (!isObj(c) || typeof c.id !== 'string' || !c.id || !Number.isSafeInteger(c.version)) return null;
  return { ...c };
}
function cleanProductLine(line) {
  if (!isObj(line)) return null;
  const out = {};
  if (typeof line.wig === 'boolean') out.wig = line.wig;
  return Object.keys(out).length ? out : null;
}
function cleanCan(can) {
  const c = isObj(can) ? can : {};
  const out = { save: c.save === true, create: c.create === true, editable: Array.isArray(c.editable) ? c.editable.filter((k) => typeof k === 'string') : [] };
  if (Array.isArray(c.product_types)) out.product_types = c.product_types.filter((m) => typeof m === 'string');
  const pl = cleanProductLine(c.productLine || c.product_line);
  if (pl) out.productLine = pl;
  if (typeof c.wig === 'boolean') out.wig = c.wig;
  return out;
}
// lookup 的回答 -> { customers, can, payment_methods }；不对时 null
function readLookup(json) {
  if (!isObj(json) || json.ok !== true || !Array.isArray(json.customers)) return null;
  const out = {
    customers: json.customers.map(cleanCustomer).filter(Boolean),
    can: cleanCan(json.can),
    payment_methods: Array.isArray(json.payment_methods) ? json.payment_methods.filter((m) => typeof m === 'string') : [],
  };
  if (Array.isArray(json.product_types)) out.product_types = json.product_types.filter((m) => typeof m === 'string');
  const pl = cleanProductLine(json.productLine || json.product_line);
  if (pl) out.productLine = pl;
  return out;
}
const cutOf = (entry) => entry.customers.some((c) => c.card_cut === true || !isObj(c.card));

// 缓存：按「成员|号码」记 lookup 的回答，查到和查不到都记 10 分钟。带 card_cut（卡没发全）的不记。
// 成员变了（换人登录、退出登录、令牌换了）全清
class Cache {
  constructor({ ttl = TTL_MS, now = Date.now } = {}) {
    this.ttl = ttl;
    this.now = now;
    this.map = new Map();
    this.memberKey = '';
  }

  // 现在是哪个成员（server|token）。变了就全清，返回 true
  member(key) {
    const k = String(key || '');
    if (k === this.memberKey) return false;
    this.memberKey = k;
    this.map.clear();
    return true;
  }

  key(peer) { return `${this.memberKey}|${peer}`; }

  // 10 分钟内的才算查过（要不要再查看这个）；过期的不删，重新查的时候先给界面显示（peek）
  get(peer) {
    const hit = this.map.get(this.key(peer));
    if (!hit || this.now() - hit.at >= this.ttl) return null;
    return hit.entry;
  }

  peek(peer) {
    const hit = this.map.get(this.key(peer));
    return hit ? hit.entry : null;
  }

  // entry：{ customers, can, payment_methods }。有 card_cut 的不记，返回 false；同 id 客户按 version 防旧查询倒退覆盖
  set(peer, entry) {
    if (!this.memberKey || !entry || cutOf(entry)) return false;
    const k = this.key(peer);
    const prev = this.map.get(k);
    let nextEntry = entry;
    if (prev && prev.entry && Array.isArray(prev.entry.customers) && Array.isArray(entry.customers)) {
      const prevById = new Map(prev.entry.customers.filter((c) => c && c.id).map((c) => [c.id, c]));
      let keptHigher = false;
      const merged = entry.customers.map((c) => {
        const old = c && c.id ? prevById.get(c.id) : null;
        if (old && (Number(old.version) || 0) > (Number(c.version) || 0)) {
          keptHigher = true;
          return old;
        }
        return c;
      });
      if (keptHigher) nextEntry = { ...entry, customers: merged };
    }
    if (this.map.size > 500) this.map.clear();
    this.map.set(k, { at: this.now(), entry: nextEntry });
    return true;
  }

  drop(peer) { this.map.delete(this.key(peer)); }

  // 保存、新建、stale 回来的一位客户：替换缓存里所有同 id 的（不倒退高版本）。返回改了几条
  replace(customer) {
    let n = 0;
    const ver = Number(customer && customer.version) || 0;
    for (const hit of this.map.values()) {
      const i = hit.entry.customers.findIndex((c) => c.id === customer.id);
      if (i < 0) continue;
      if ((Number(hit.entry.customers[i].version) || 0) > ver) continue;
      hit.entry = { ...hit.entry, customers: hit.entry.customers.map((c, k) => (k === i ? customer : c)) };
      n += 1;
    }
    return n;
  }

  // 当前成员缓存里的全部不重复在库客户（按 updated_at 倒序），绝不跨成员
  allCustomers() {
    if (!this.memberKey) return [];
    const prefix = `${this.memberKey}|`;
    const byId = new Map();
    for (const [k, hit] of this.map.entries()) {
      if (!k.startsWith(prefix) || !hit || !hit.entry || !Array.isArray(hit.entry.customers)) continue;
      for (const c of hit.entry.customers) {
        if (!c || !c.id) continue;
        const prev = byId.get(c.id);
        if (!prev || (Number(c.version) || 0) >= (Number(prev.version) || 0)) byId.set(c.id, c);
      }
    }
    return [...byId.values()].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  clear() { this.map.clear(); }
}

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
// 表单里改了的项：mine 里和 base 不一样的键 -> mine 的值
function diffFields(base, mine) {
  const b = isObj(base) ? base : {};
  const out = {};
  for (const [k, v] of Object.entries(isObj(mine) ? mine : {})) if (!same(b[k], v)) out[k] = v;
  return out;
}

// 保存撞上 409 stale：base = 打开表单时看到的值，mine = 他要存的值，latest = 来财现在的客户。
// 他改的每一项，来财现在的值都还是他看到的值：{ resend: 要再发的字段, version }，用新版本号悄悄再发；
// 不然 { conflicts: [别人也改了的键], latest }
function mergeStale(base, mine, latest) {
  const changed = diffFields(base, mine);
  const l = isObj(latest) ? latest : {};
  const b = isObj(base) ? base : {};
  // 别人刚好改成了一样的值：不算冲突，这一项也不用再发
  const conflicts = Object.keys(changed).filter((k) => !same(l[k], b[k]) && !same(l[k], changed[k]));
  if (conflicts.length) return { conflicts, latest: l };
  const resend = {};
  for (const [k, v] of Object.entries(changed)) if (!same(l[k], v)) resend[k] = v;
  return { resend, version: l.version };
}

module.exports = { peerOf, Client, classify, Cache, diffFields, mergeStale, takenText, readLookup, cleanCustomer, parseCloudOrigin, buildNewOrderUrl, isSafeOrderUrl, TTL_MS, TAKEN_MS, BUSY_WAIT_MAX_S, PEER };
