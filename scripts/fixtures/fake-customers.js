// 自检用的假来财客户接口：照来财的 customers/lookup、save、create 回答（回答的样子、错误码照服务器的约定）。
// 只在内存里，不发任何真实请求，示例全是欧美客户、.example 邮箱。用法：
//   const fake = fakeCustomers();
//   fake.call(route, body)        // route 'customers/lookup' 等，返回 translator.callCloud 的样子 { ok, status, json, retryAfter }
//   fake.session                  // fake.session.fetch 交给 Translator 的 fetch（走真的 callCloud）
//   fake.calls                    // 每次请求 { route, body }
//   fake.next(...plan)            // 下几次请求怎么回答：'net' | { status, error?, extra?, body?, headers? } | (req) => 上面那些 | { cut: true }（这次查询的卡都不发）
//   fake.customers                // 现在存着的客户（可以直接改，模拟网页上刚改过）
const SERVER = 'https://cloud.example';
const TOKEN = 'device-token-123';
const PAYMENT_METHODS = ['阿里信保', 'PayPal', '电汇', 'Stripe', '现金', '其他'];
const FIELDS = ['contact', 'country', 'phone', 'additional_phones', 'email', 'address', 'payment_method', 'payment_email', 'tags', 'note', 'next_follow'];
const PEER = /^\d{8,15}$/;
const digits = (v) => String(v || '').replace(/\D/g, '');

// 一位客户的卡（照来财 README 的样子：facts、more、contacts，行 {key, label, text, …}）
function cardOf(c) {
  const facts = [{ key: 'name', label: '品牌名', text: c.name }];
  if (c.contact) facts.push({ key: 'contact', label: '客户名', text: c.contact });
  facts.push({ key: 'level', label: '客户等级', text: c.level, letter: c.level.slice(0, 1), grade: c.level.slice(0, 1) });
  facts.push({ key: 'owner', label: '跟进人', text: 'Lukas' });
  if (c.country) facts.push({ key: 'country', label: '国家地区', text: c.country, cc: c.cc || 'DE' });
  facts.push({ key: 'timezone', label: '当地时间', text: '09:30', title: '德国当地时间（Europe/Berlin）', zone: { iana: 'Europe/Berlin' } });
  facts.push({ key: 'customerNo', label: '客户编号', text: c.code, copy: true });
  facts.push({ key: 'createdAt', label: '创建时间', text: '10/01 16:00', by: 'Lukas' });
  facts.push({ key: 'stage', label: '客户阶段', text: c.stage });
  if (c.tags.length) facts.push({ key: 'tags', label: '标签', text: c.tags.join('、'), items: [...c.tags] });
  const more = [];
  if (c.payment_method) more.push({ key: 'paymentMethod', label: '客户付款方式', text: c.payment_method });
  if (c.payment_email) more.push({ key: 'paymentEmail', label: '付款邮箱', text: c.payment_email });
  if (c.note) more.push({ key: 'note', label: '客户备注', text: c.note });
  const rows = [];
  if (c.email) rows.push({ key: 'email', label: '邮箱', text: c.email, items: [c.email] });
  const phones = [c.phone, ...c.additional_phones].filter(Boolean);
  if (phones.length) rows.push({ key: 'phone', label: '联系电话', text: phones.join('、'), items: phones });
  if (c.address) rows.push({ key: 'address', label: '地址', text: c.address });
  const card = { facts, more, contacts: [{ name: c.contact || c.name, main: true, rows }] };
  if (c.pin) card.pin_note = c.pin;
  return card;
}
// 回答里的一位客户：{peer?, id, version, name, contact, …, updated_at, card}
function out(c, peer) {
  const o = peer ? { peer } : {};
  Object.assign(o, { id: c.id, version: c.version, name: c.name });
  for (const k of ['contact', 'country', 'stage', 'level', 'phone', 'additional_phones', 'email', 'address', 'payment_method', 'payment_email', 'tags', 'note', 'next_follow']) {
    o[k] = Array.isArray(c[k]) ? [...c[k]] : c[k];
  }
  o.updated_at = c.updated_at;
  o.card = cardOf(c);
  return o;
}

function seed() {
  const base = { contact: '', country: '', stage: '未成单', level: 'F级', additional_phones: [], email: '', address: '', payment_method: '', payment_email: '', tags: [], note: '', next_follow: '', cc: 'DE' };
  return [
    { ...base, id: 'c-1', version: 3, code: 'C0001', name: 'Salon Schneider', contact: 'Lena Schneider', country: '德国', stage: '报价中', level: 'A级钻石客户', phone: '+49 151 12345678', email: 'lena@salon-schneider.example', address: 'Hauptstr. 5, Berlin', payment_method: 'PayPal', payment_email: 'pay@salon-schneider.example', tags: ['EU', 'VIP'], note: 'Likes mink lashes.', next_follow: '2026-12-05', pin: 'Only call after 10:00.', updated_at: '2026-12-03 10:00:00' },
    { ...base, id: 'c-2', version: 1, code: 'C0002', name: 'Beauté Martin', contact: 'Claire Martin', country: '法国', cc: 'FR', phone: '+33 6 12 34 56 78', additional_phones: ['+33 7 00 00 00 01'], email: 'claire@beaute-martin.example', updated_at: '2026-12-02 09:00:00' },
    { ...base, id: 'c-3', version: 5, code: 'C0003', name: 'Studio Rossi', contact: 'Giulia Rossi', country: '意大利', cc: 'IT', phone: '+33 6 12 34 56 78', payment_method: 'T/T 银行转账', updated_at: '2026-12-01 08:00:00' },
  ];
}

function fakeCustomers({ can = { save: true, create: true, editable: FIELDS.slice() } } = {}) {
  const st = { calls: [], plan: [], customers: seed(), can: JSON.parse(JSON.stringify(can)), takenNames: new Set(), takenPhones: new Map(), next: 4 };
  const fail = (status, error, extra = {}) => ({ status, json: { ok: false, error, ...extra } });
  const mine = (peer) => st.customers.filter((c) => [c.phone, ...c.additional_phones].some((p) => digits(p) === peer))
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  function apply(c, fields) {
    let changed = false;
    for (const [k, v] of Object.entries(fields)) {
      if (!st.can.editable.includes(k)) continue;
      if (JSON.stringify(c[k]) !== JSON.stringify(v)) { c[k] = Array.isArray(v) ? [...v] : v; changed = true; }
    }
    return changed;
  }
  function readFields(fields, allowed) {
    if (fields === undefined) return {};
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
    for (const k of Object.keys(fields)) if (!allowed.includes(k)) return 'bad_field';
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'tags' || k === 'additional_phones') { if (!Array.isArray(v)) return null; } else if (typeof v !== 'string') return null;
      if ((k === 'email' || k === 'payment_email') && v && !/^[^\s@]+@[^\s@]+$/.test(v)) return null;
      if (k === 'next_follow' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    }
    return fields;
  }
  const routes = {
    lookup(body, p) {
      if (!Array.isArray(body.peers) || !body.peers.length || body.peers.length > 50 || !body.peers.every((x) => typeof x === 'string' && PEER.test(x) && !x.startsWith('0'))) return fail(400, 'bad_peers');
      const customers = [];
      for (const peer of [...new Set(body.peers)]) for (const c of mine(peer)) customers.push(out(c, peer));
      if (p && p.cut) for (const c of customers) { c.card = null; c.card_cut = true; }
      return { status: 200, json: { ok: true, customers, can: JSON.parse(JSON.stringify(st.can)), payment_methods: PAYMENT_METHODS.slice() } };
    },
    save(body) {
      if (typeof body.id !== 'string' || !Number.isSafeInteger(body.version) || !body.fields || typeof body.fields !== 'object') return fail(400, 'bad_input');
      const fields = readFields(body.fields, FIELDS);
      if (fields === 'bad_field') return fail(400, 'bad_field');
      if (!fields) return fail(400, 'bad_input');
      if (!st.can.save) return fail(403, 'forbidden');
      const c = st.customers.find((x) => x.id === body.id);
      if (!c) return fail(404, 'not_found');
      if (c.version !== body.version) return fail(409, 'stale', { customer: out(c) });
      for (const p of [fields.phone, ...(fields.additional_phones || [])].filter(Boolean)) {
        const owner = st.takenPhones.get(digits(p));
        if (owner) return fail(403, 'taken', { reason: 'phone', ...owner });
      }
      if (apply(c, fields)) { c.version += 1; c.updated_at = '2026-12-04 12:00:00'; }
      return { status: 200, json: { ok: true, customer: out(c) } };
    },
    create(body) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return fail(400, 'bad_input');
      if (typeof body.peer !== 'string' || !PEER.test(body.peer) || body.peer.startsWith('0')) return fail(400, 'bad_peers');
      const fields = readFields(body.fields, FIELDS.filter((k) => k !== 'phone'));
      if (fields === 'bad_field') return fail(400, 'bad_field');
      if (!fields) return fail(400, 'bad_input');
      const had = mine(body.peer)[0];
      if (had) return { status: 200, json: { ok: true, customer: out(had), created: false } };
      if (!st.can.create) return fail(403, 'forbidden');
      const same = st.customers.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (same) return fail(409, 'exists', { customer: out(same) });
      if (st.takenNames.has(name.toLowerCase())) return fail(403, 'taken', { reason: 'name' });
      const owner = st.takenPhones.get(body.peer);
      if (owner) return fail(403, 'taken', { reason: 'phone', ...owner });
      const c = { ...seed()[1], id: `c-${st.next}`, code: `C000${st.next}`, version: 1, name, contact: '', country: '', phone: `+${body.peer}`, additional_phones: [], email: '', tags: [], next_follow: '2026-12-05', updated_at: '2026-12-04 12:00:00' };
      st.next += 1;
      apply(c, fields);
      st.customers.push(c);
      return { status: 200, json: { ok: true, customer: out(c), created: true } };
    },
  };
  async function handle(route, body) {
    const name = String(route).replace(/^customers\//, '');
    st.calls.push({ route: name, body: JSON.parse(JSON.stringify(body)) });
    if (!body || body.v !== 1) return fail(426, 'old_version');
    let p = st.plan.length ? st.plan.shift() : null;
    if (typeof p === 'function') p = p({ route: name, body });
    if (p === 'net') throw new Error('net::ERR_CONNECTION_REFUSED');
    if (p && p.status) {
      const r = p.body !== undefined ? { status: p.status, json: p.body } : fail(p.status, p.error || 'x', p.extra || {});
      r.headers = p.headers || {};
      return r;
    }
    if (!routes[name]) return fail(404, 'not_found');
    return routes[name](body, p);
  }
  // translator.callCloud 的样子（客户端单独测时直接用）
  async function call(route, body) {
    const r = await handle(route, { v: 1, ...body });
    const ra = r.headers && r.headers['retry-after'];
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json, text: JSON.stringify(r.json), retryAfter: ra ? Number(ra) * 1000 : null };
  }
  const session = {
    async fetch(url, opt) {
      const u = new URL(url);
      if (opt.method !== 'POST' || opt.redirect !== 'error' || u.origin !== SERVER || opt.headers.Authorization !== `Bearer ${TOKEN}`) throw new Error(`fake customers: bad request ${url}`);
      const r = await handle(u.pathname.replace(/^\/api\/device\//, ''), JSON.parse(opt.body));
      const text = JSON.stringify(r.json);
      const hd = r.headers || {};
      return { ok: r.status >= 200 && r.status < 300, status: r.status, body: null, headers: { get: (k) => hd[String(k).toLowerCase()] ?? null }, text: async () => text };
    },
  };
  return {
    call, session, handle,
    get calls() { return st.calls; },
    get customers() { return st.customers; },
    get can() { return st.can; },
    set can(v) { st.can = v; },
    takenNames: st.takenNames,
    takenPhones: st.takenPhones,
    next(...plan) { st.plan.push(...plan); },
    reset() { st.calls.length = 0; st.plan.length = 0; },
    login: () => ({ server: SERVER, token: TOKEN }),
    cardOf, out, FIELDS, PAYMENT_METHODS,
  };
}

module.exports = { fakeCustomers, SERVER, TOKEN, PAYMENT_METHODS, FIELDS };
