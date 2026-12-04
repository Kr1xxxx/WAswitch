// 工作台「客户资料」页的来财客户卡：主进程这边。按当前对话的号码问来财（customers/lookup），保存（save）、新建（create），
// 结果推给界面（crm:state，带 seq：invoke 的回复可能比后面的推送晚到，界面只留编号最大的）。
// 只在登录了团队、来财说能用（ai/status 的 customers: true）、单聊时查；别的时候不发任何请求。
// 规则见 customers.js；会变的状态（activeId、translator 等）通过 ctx 读，见 main.js 里的 ctx。号码不写日志。
const { peerOf, Client, classify, Cache, mergeStale, readLookup, cleanCustomer, TTL_MS, TAKEN_MS, PEER } = require('./customers');
const { parsePhone } = require('../phone-parse');

const ANSWER_MAX = 1.2 * 1024 * 1024; // 查询的回答最多 1 MB，留点余量
const CALL_TIMEOUT_MS = 30000;
const DEBOUNCE_MS = 300; // 换对话后等一下再查，快速翻过的对话不查
const STALE_TRIES = 2; // 409 stale 没有冲突时最多悄悄再发两次
const ROUTES = ['lookup', 'save', 'create'];

function setupCustomerIpc(ctx, opts = {}) {
  const now = opts.now || Date.now;
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
  const cache = new Cache({ now });
  const client = Client({
    wait: opts.wait,
    call: async (route, body) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort('timeout'), CALL_TIMEOUT_MS);
      try {
        return await ctx.translator.callCloud(`customers/${route}`, body, ac.signal, { max: ANSWER_MAX });
      } finally {
        clearTimeout(timer);
      }
    },
  });
  let seq = 0;
  let pushedFor = null;
  const views = new Map(); // accountId -> { chat, peer, title, phase, error, notice, timer }
  const live = new Map(); // 成员|号码 -> 卡没发全（card_cut）、不进缓存的那次回答
  const inflight = new Map(); // 成员|号码 -> 正在查的 Promise
  const taken = new Map(); // 成员|号码 -> { taken, until }：新建时号码或邮箱被占用，10 分钟内记住
  let until = Object.fromEntries(ROUTES.map((r) => [r, 0])); // 429：每个接口到什么时候为止不再发

  const gate = () => {
    try { return !!(ctx.crmReady && ctx.crmReady()); } catch { return false; }
  };
  // 成员变了（换人登录、退出、令牌换了）：缓存、记住的占用、限流全清
  function sync() {
    const key = ctx.crmKey ? ctx.crmKey() : '';
    if (!cache.member(key)) return;
    live.clear();
    inflight.clear();
    taken.clear();
    until = Object.fromEntries(ROUTES.map((r) => [r, 0]));
    relook();
  }
  // 缓存清掉了：开着的单聊回到「读取中」，push 时再查（kick）
  function relook() {
    for (const v of views.values()) if (v.chat === 'peer') Object.assign(v, { phase: 'loading', error: null, notice: '' });
  }
  const view = (accId) => {
    if (!views.has(accId)) views.set(accId, { chat: 'none', peer: '', title: '', phase: 'ready', error: null, notice: '', timer: null });
    return views.get(accId);
  };
  const limited = (route) => now() < until[route];
  const limitErr = (route) => ({ kind: 'rate', text: `操作太频繁，${Math.max(1, Math.ceil((until[route] - now()) / 60000))} 分钟后再试`, until: until[route] });
  const errOf = (c) => ({ kind: c.kind, text: c.text, until: c.until || 0 });
  // live：卡没发全、不进缓存的回答，也只留 10 分钟（和缓存一样），免得每次 crm:get 都再查
  const liveGet = (key) => { const hit = live.get(key); return hit && now() - hit.at < TTL_MS ? hit.entry : null; };
  const liveSet = (key, entry, at = now()) => live.set(key, { at, entry });
  const entryOf = (peer) => cache.get(peer) || liveGet(cache.key(peer)) || null;
  // 给界面看的：过期了也先显示上次的（cached），重新查到再换；查不成时旧卡留着，带出错提示
  const shownOf = (peer) => entryOf(peer) || cache.peek(peer) || (live.get(cache.key(peer)) || {}).entry || null;
  function takenFor(peer) {
    const hit = taken.get(cache.key(peer));
    if (!hit) return null;
    if (now() >= hit.until) { taken.delete(cache.key(peer)); return null; }
    return hit.taken;
  }

  function stateFor(accId) {
    sync();
    const on = gate();
    const v = view(accId);
    const s = {
      seq: ++seq, accountId: accId, on, chat: 'none', peer: '', peerShown: '', region: '', title: '', phase: 'ready',
      customers: [], can: { save: false, create: false, editable: [] }, payment_methods: [], cached: false, error: null, taken: null, notice: '',
      wait: { save: limited('save') ? until.save : 0, create: limited('create') ? until.create : 0 }, // 保存、新建的 429：按钮上倒计时
    };
    if (!on) return s;
    Object.assign(s, { chat: v.chat, title: v.title, notice: v.notice });
    if (v.chat !== 'peer') return s;
    const p = parsePhone(`+${v.peer}`);
    Object.assign(s, { peer: v.peer, peerShown: p.formatted || `+${v.peer}`, region: p.region || '', phase: v.phase, error: v.error });
    const entry = shownOf(v.peer);
    if (entry) Object.assign(s, { customers: entry.customers, can: entry.can, payment_methods: entry.payment_methods, cached: v.phase !== 'ready' || !entryOf(v.peer) });
    const t = takenFor(v.peer);
    if (t) s.taken = { text: t.text };
    return s;
  }
  function push(accId = ctx.activeId) {
    if (!accId || accId !== ctx.activeId) return;
    kick(accId);
    pushedFor = accId;
    const sv = ctx.shellView;
    if (sv && !sv.webContents.isDestroyed()) sv.webContents.send('crm:state', stateFor(accId));
  }
  // 号码相同的几个号（同一个客户在几个号上聊）一起更新
  const forPeer = (peer, fn) => { for (const [id, v] of views) if (v.chat === 'peer' && v.peer === peer) fn(v, id); };
  const pushPeer = (peer) => forPeer(peer, (_v, id) => push(id));

  // 问来财这个号码。同一个成员|号码同时只问一次。卡没发全（card_cut）：再单独问一次这个号码
  function fetchPeer(peer) {
    const key = cache.key(peer);
    if (inflight.has(key)) return inflight.get(key);
    const run = (async () => {
      // 只查这一个号码：来财保证第一位客户带卡，再查一次也一样，所以 card_cut 不再重查（进 live，不进缓存）
      const r = await client.lookup([peer]);
      let c = classify(r.status, r.json, r.retryAfter, now(), 'lookup');
      const entry = c.kind === 'ok' ? readLookup(r.json) : null;
      if (c.kind === 'ok' && !entry) c = classify(200, { ok: false }, null, now(), 'lookup');
      if (cache.key(peer) !== key) return { c: { kind: 'gone_member', text: '' }, entry: null }; // 中途换了成员：丢掉
      if (c.kind === 'rate') until.lookup = c.until;
      if (entry) {
        if (cache.set(peer, entry)) live.delete(key);
        else liveSet(key, entry);
      }
      forPeer(peer, (v) => {
        v.phase = entry ? 'ready' : 'error';
        v.error = entry ? null : errOf(c);
      });
      return { c, entry };
    })().finally(() => { if (inflight.get(key) === run) inflight.delete(key); pushPeer(peer); });
    inflight.set(key, run);
    return run;
  }
  // 这个号的当前对话：缓存里有就不问；force（刷新、存到来财前）一定问
  async function lookup(accId, { force = false } = {}) {
    sync();
    const v = view(accId);
    if (!gate() || v.chat !== 'peer') return null;
    const { peer } = v;
    if (!force && entryOf(peer)) { v.phase = 'ready'; v.error = null; push(accId); return null; }
    if (!force && inflight.has(cache.key(peer))) return inflight.get(cache.key(peer));
    if (limited('lookup')) { v.phase = 'error'; v.error = limitErr('lookup'); push(accId); return null; }
    if (force) inflight.delete(cache.key(peer));
    forPeer(peer, (x) => { x.phase = 'loading'; });
    const run = fetchPeer(peer); // 先记下在查，再推「读取中」（push 里的 kick 看到在查就不再查）
    push(accId);
    return run;
  }
  const panelOn = () => { try { return !ctx.panelShown || ctx.panelShown(); } catch { return true; } };

  // peer-clock 每 2 秒报一次当前账号打开的对话：{ chat, title, digits, why } 或 null（没打开对话）
  function onPeer(accId, info) {
    if (!accId) return;
    sync();
    const v = view(accId);
    const p = peerOf(info);
    const title = info && typeof info.title === 'string' ? info.title.slice(0, 200) : '';
    const changed = v.chat !== p.chat || v.peer !== p.peer;
    if (!changed) {
      if (v.title !== title || pushedFor !== accId) { v.title = title; push(accId); } else kick(accId);
      return;
    }
    clearTimeout(v.timer);
    Object.assign(v, { chat: p.chat, peer: p.peer, title, error: null, notice: '', timer: null });
    v.phase = p.peer && !entryOf(p.peer) ? 'loading' : 'ready';
    if (p.peer && gate() && panelOn() && !entryOf(p.peer)) {
      v.timer = setTimeout(() => { v.timer = null; if (v.peer === p.peer) lookup(accId); }, debounceMs);
    }
    push(accId);
  }

  // 保存、新建、stale 回来的客户：替换缓存里同 id 的。号码刚加到这位客户上（「把这个号码加到 …」）时放进这个号码的缓存
  function store(customer, peer) {
    cache.replace(customer);
    for (const [k, { at, entry: e }] of live) {
      if (e.customers.some((c) => c.id === customer.id)) liveSet(k, { ...e, customers: e.customers.map((c) => (c.id === customer.id ? customer : c)) }, at);
    }
    if (!peer || !PEER.test(peer)) return;
    const phones = [customer.phone, ...(Array.isArray(customer.additional_phones) ? customer.additional_phones : [])].map((x) => String(x || '').replace(/\D/g, ''));
    const entry = cache.get(peer);
    if (entry && !entry.customers.some((c) => c.id === customer.id) && phones.includes(peer)) {
      cache.set(peer, { ...entry, customers: [customer, ...entry.customers] });
    }
  }
  // 404、forbidden：这个号码的缓存删掉，重新查（按新的 can 重画）
  function dropAndLookup(peer) {
    if (!peer) return;
    cache.drop(peer);
    live.delete(cache.key(peer));
    let any = false;
    forPeer(peer, (_v, id) => { if (!any) { any = true; lookup(id, { force: true }); } });
  }
  const setNotice = (peer, text) => forPeer(peer, (v) => { v.notice = text; });

  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj ? obj[k] : undefined]).filter(([, x]) => x !== undefined));

  // 保存一次（悄悄合并 stale）。返回 { ok, customer } | { conflicts, customer } | { gone, text } | { taken } | { error }
  async function saveCore({ id, version, fields, base, peer }) {
    let ver = version;
    let send = fields;
    for (let tries = 0; ; tries++) {
      const r = await client.save(id, ver, send);
      const c = classify(r.status, r.json, r.retryAfter, now());
      if (c.kind === 'ok' || c.kind === 'stale') {
        const customer = cleanCustomer(r.json && r.json.customer);
        if (!customer) return { error: errOf(classify(200, { ok: false })) };
        store(customer, peer);
        // 存成了：来财连得上、这份资料是新的，之前查询的错误提示不再挂着
        if (peer) forPeer(peer, (v) => { v.phase = 'ready'; v.error = null; });
        if (c.kind === 'ok') return { ok: true, customer };
        const m = mergeStale(base, fields, customer);
        if (m.conflicts) return { conflicts: m.conflicts, customer };
        if (!Object.keys(m.resend).length) return { ok: true, customer, same: true };
        if (tries >= STALE_TRIES) return { error: errOf(classify(500, null)) };
        ver = m.version;
        send = m.resend;
        continue;
      }
      if (c.kind === 'gone') { setNotice(peer, c.text); dropAndLookup(peer); return { gone: true, text: c.text }; }
      if (c.kind === 'forbidden') { dropAndLookup(peer); return { error: errOf(c) }; }
      if (c.kind === 'taken') return { taken: c.taken };
      if (c.kind === 'rate') until.save = c.until;
      return { error: errOf(c) };
    }
  }

  // 撤销：用最新的版本号把这次改的几项旧值再存一次；撤不成显示「没撤销成」
  async function undoSave({ id, keys, old, saved, peer }) {
    const latest = (entryOf(peer)?.customers || []).find((c) => c.id === id) || saved;
    const r = await saveCore({ id, version: latest.version, fields: old, base: pick(saved, keys), peer });
    if (!r.ok) setNotice(peer, '没撤销成');
    pushPeer(peer);
    return r;
  }

  async function save(data) {
    sync();
    if (!gate()) return { error: { kind: 'off', text: '', until: 0 } };
    if (!isObj(data) || typeof data.id !== 'string' || !data.id || !Number.isSafeInteger(data.version) || !isObj(data.fields) || !Object.keys(data.fields).length) {
      return { error: errOf(classify(400, { error: 'bad_json' })) };
    }
    if (limited('save')) return { error: limitErr('save') };
    const peer = typeof data.peer === 'string' && PEER.test(data.peer) ? data.peer : '';
    const base = isObj(data.base) ? data.base : {};
    const r = await saveCore({ id: data.id, version: data.version, fields: data.fields, base, peer });
    if (r.ok && !r.same && r.customer.version !== data.version) {
      const keys = Object.keys(data.fields);
      const old = pick(base, keys);
      if (Object.keys(old).length === keys.length && ctx.offerUndo) {
        ctx.offerUndo({ kind: 'crm', where: 'panel', text: '已保存客户资料' }, () => { undoSave({ id: data.id, keys, old, saved: r.customer, peer }); });
      }
    }
    if (r.ok) setNotice(peer, '');
    pushPeer(peer);
    return r;
  }

  async function create(data) {
    sync();
    if (!gate()) return { error: { kind: 'off', text: '', until: 0 } };
    const peer = isObj(data) && typeof data.peer === 'string' ? data.peer : '';
    const name = isObj(data) && typeof data.name === 'string' ? data.name.trim() : '';
    if (!PEER.test(peer) || !name) return { error: errOf(classify(400, { error: 'bad_json' })) };
    const t = takenFor(peer);
    if (t) return { taken: t };
    if (limited('create')) return { error: limitErr('create') };
    // 先不用缓存、重新查一次：查到了直接显示那张卡
    inflight.delete(cache.key(peer));
    forPeer(peer, (x) => { x.phase = 'loading'; });
    pushPeer(peer);
    const found = await fetchPeer(peer);
    if (!found.entry) return { error: errOf(found.c) };
    if (found.entry.customers.length) return { ok: true, customer: found.entry.customers[0], created: false, found: true };
    const fields = isObj(data.fields) ? { ...data.fields } : {};
    delete fields.phone; // 电话就是这个号码
    const r = await client.create(peer, name, fields);
    const c = classify(r.status, r.json, r.retryAfter, now());
    if (c.kind === 'ok') {
      const customer = cleanCustomer(r.json.customer);
      if (!customer) return { error: errOf(classify(200, { ok: false })) };
      cache.set(peer, { ...found.entry, customers: [customer] });
      setNotice(peer, '');
      pushPeer(peer);
      return { ok: true, customer, created: r.json.created === true };
    }
    if (c.kind === 'exists') {
      const customer = cleanCustomer(r.json && r.json.customer);
      return customer ? { exists: true, customer } : { error: errOf(classify(500, null)) };
    }
    if (c.kind === 'taken') {
      if (c.taken.reason !== 'name') { taken.set(cache.key(peer), { taken: c.taken, until: now() + TAKEN_MS }); pushPeer(peer); }
      return { taken: c.taken };
    }
    if (c.kind === 'forbidden') { dropAndLookup(peer); return { error: errOf(c) }; }
    if (c.kind === 'rate') until.create = c.until;
    return { error: errOf(c) };
  }

  // 界面要卡时：缓存里没有、也没在查，就在后台查一次
  function ensure(accId) {
    const v = view(accId);
    if (gate() && v.chat === 'peer' && !entryOf(v.peer) && !inflight.has(cache.key(v.peer)) && !v.timer) lookup(accId);
  }
  // 开关后来才打开（ai/status 晚回）、换了成员、缓存清了：没换对话也要去查，不然一直「读取中…」。
  // 出错（phase error）的不自己重查，等用户点「重试」；工作台没开时等 crm:get
  let kicking = false;
  function kick(accId) {
    if (kicking || !gate() || !panelOn()) return;
    sync();
    const v = view(accId);
    if (v.chat !== 'peer' || v.phase === 'error') return;
    kicking = true;
    try { ensure(accId); } finally { kicking = false; }
  }
  function reset() {
    cache.clear();
    live.clear();
    inflight.clear();
    taken.clear();
    until = Object.fromEntries(ROUTES.map((r) => [r, 0]));
    relook();
    push();
  }

  if (ctx.handleShell) {
    ctx.handleShell('crm:get', () => { sync(); if (ctx.activeId) ensure(ctx.activeId); return stateFor(ctx.activeId); });
    // force（刷新、重试、点「存到来财」）：等这次查完再回答，界面拿到的就是查完的样子（查到了显示卡，没查到才开新建表单）
    ctx.handleShell('crm:refresh', async (o) => {
      sync();
      if (ctx.activeId) { if (o && o.force === true) await lookup(ctx.activeId, { force: true }); else ensure(ctx.activeId); }
      return stateFor(ctx.activeId);
    });
    ctx.handleShell('crm:save', (data) => save(data));
    ctx.handleShell('crm:create', (data) => create(data));
  }

  return { onPeer, push, reset, stateFor, lookup, save, create, cache, settle: () => Promise.all([...inflight.values()]) };
}

module.exports = { setupCustomerIpc, ANSWER_MAX };
