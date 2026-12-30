// 工作台「客户资料」页的来财客户卡：主进程这边。按当前对话的号码问来财（customers/lookup），保存（save）、新建（create），
// 结果推给界面（crm:state，带 seq：invoke 的回复可能比后面的推送晚到，界面只留编号最大的）。
// 只在登录了团队、来财说能用（ai/status 的 customers: true）、单聊时查；别的时候不发任何请求。
// 规则见 customers.js；会变的状态（activeId、translator 等）通过 ctx 读，见 main.js 里的 ctx。号码不写日志。
const { peerOf, Client, classify, Cache, mergeStale, readLookup, cleanCustomer, parseCloudOrigin, buildNewOrderUrl, isSafeOrderUrl, TTL_MS, TAKEN_MS, PEER } = require('./customers');
const { MAX_CHAT_MSGS, buildChatPayload, cleanExtractFields, WatchController, resolveProductTypes } = require('./extract');
const { fromChatId, fromText } = require('../customer-time');
const { parsePhone } = require('../phone-parse');

const RAW_MSG_ID = /^[0-9A-Za-z_-]{12,64}$/;
const DEFAULT_NO_WIG_TYPES = ['密排', '对毛'];

const ANSWER_MAX = 1.2 * 1024 * 1024; // 查询的回答最多 1 MB，留点余量
const CALL_TIMEOUT_MS = 30000;
const EXTRACT_TIMEOUT_MS = 25000;
const DEBOUNCE_MS = 300; // 换对话后等一下再查，快速翻过的对话不查
const STALE_TRIES = 2; // 409 stale 没有冲突时最多悄悄再发两次
const ROUTES = ['lookup', 'save', 'create', 'search'];
const DEFAULT_CREATE_EDITABLE = ['contact', 'country', 'next_follow', 'email', 'product_type', 'tags', 'note', 'address', 'payment_method', 'payment_email'];
const MAX_MANUAL_BINDS = 200;
const MAX_SEARCH_POOL = 200;
const MAX_SEARCH_RESULTS = 15;
const SEARCH_RETRY_MS = 10 * 60 * 1000; // customers/search 回 404 后隔多久再试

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
  let chatSeq = 0;
  let pushedFor = null;
  const views = new Map(); // accountId -> { chat, peer, jid, chatKey, title, phase, error, notice, timer }
  const live = new Map(); // 成员|号码 -> 卡没发全（card_cut）、不进缓存的那次回答
  const brief = new Map(); // 成员|号码 -> { at, customers }：AI 接口一次查一批的回答（卡多半没发全），只给 AI 接口用，也留 10 分钟
  const inflight = new Map(); // 成员|号码 -> 正在查的 Promise
  const quiet = new Set(); // 成员|号码：工作台没开时为客户头像查的，见 customerState
  const taken = new Map(); // 成员|号码 -> { taken, until }：新建时号码或邮箱被占用，10 分钟内记住
  const lastChats = new Map(); // accountId -> { jid, title, group, oneToOne, msgs }
  const manualBinds = new Map(); // 成员|accountId|chatKey -> { customer, at }：仅会话级手动关联，不污染来财电话
  const searchPool = new Map(); // 成员|customerId -> customer：本成员已查证的在库客户池
  let lastCan = null;
  let lastPaymentMethods = [];
  let lastProductTypes = null;
  let lastProductLine = null;
  let searchRetryAt = 0; // customers/search 回 404 后，到这个时间前不再问云端（10 分钟后再试）
  let until = Object.fromEntries(ROUTES.map((r) => [r, 0])); // 429：每个接口到什么时候为止不再发
  let extractEpoch = 0;
  let extractInflight = null; // { epoch, ac }
  let watchSessionEpoch = 0;

  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const isGroupJid = (jid) => typeof jid === 'string' && /@(?:g\.us|broadcast|newsletter)$/.test(jid.trim());
  const normTitle = (t) => String(t || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanMsgIds = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string' && RAW_MSG_ID.test(x)).slice(-8) : []);
  function msgIdsFromObj(obj) {
    if (!isObj(obj)) return [];
    const out = cleanMsgIds(obj.msgIds);
    if (out.length) return out;
    if (!Array.isArray(obj.msgs)) return [];
    const fromMsgs = [];
    for (const m of obj.msgs) {
      if (m && typeof m.raw === 'string' && RAW_MSG_ID.test(m.raw)) fromMsgs.push(m.raw);
    }
    return fromMsgs.slice(-8);
  }
  function hasMsgOverlap(viewIds, otherObj) {
    if (!Array.isArray(viewIds) || !viewIds.length) return false;
    const other = msgIdsFromObj(otherObj);
    if (!other.length) return false;
    const set = new Set(viewIds);
    return other.some((id) => set.has(id));
  }
  function filterCustomerForMember(customer, permSrc) {
    if (!customer) return null;
    const allowed = resolveProductTypes(permSrc || { can: { wig: false } });
    if (!allowed.includes('假发') && customer.product_type === '假发') {
      return { ...customer, product_type: '' };
    }
    return customer;
  }

  // 静默调 customers/extract：所有错误（404/426/403/429/5xx/超时/断网/非法响应）一律静默降级，且绝不触发 onUpgradeRequired
  async function extractSilent(mode, chat, signal) {
    if (!ctx.translator || typeof ctx.translator.callCloud !== 'function') return { ok: false, silent: true, status: 0, fields: {} };
    const ac = new AbortController();
    const onAbort = () => { try { ac.abort('cancelled'); } catch {} };
    if (signal) {
      if (signal.aborted) return { ok: false, silent: true, aborted: true, status: 0, fields: {} };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => { try { ac.abort('timeout'); } catch {} }, opts.extractTimeoutMs ?? EXTRACT_TIMEOUT_MS);
    try {
      const res = await ctx.translator.callCloud('customers/extract', { v: 1, chat, mode }, ac.signal, { max: ANSWER_MAX, silentUpgrade: true });
      if (!res || res.status < 200 || res.status >= 300 || !isObj(res.json) || res.json.ok !== true) {
        return { ok: false, silent: true, status: (res && res.status) || 0, fields: {} };
      }
      if (res.json.skipped === true) return { ok: true, skipped: true, source: '', fields: {} };
      return {
        ok: true,
        skipped: false,
        source: res.json.source === 'ai' || res.json.source === 'local' ? res.json.source : '',
        fields: isObj(res.json.fields) ? res.json.fields : {},
      };
    } catch {
      return { ok: false, silent: true, aborted: !!(signal && signal.aborted), status: 0, fields: {} };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function abortExtract() {
    extractEpoch += 1;
    if (!extractInflight) return;
    const prev = extractInflight;
    extractInflight = null;
    try { prev.ac.abort('cancelled'); } catch {}
  }

  const watch = new WatchController({
    extract: (mode, chat, signal) => extractSilent(mode, chat, signal),
    onChange: (accId) => { if (accId && accId === ctx.activeId) push(accId); },
    debounceMs: opts.watchDebounceMs,
    timers: opts.watchTimers,
  });

  const gate = () => {
    try { return !!(ctx.crmReady && ctx.crmReady()); } catch { return false; }
  };
  // 成员变了（换人登录、退出、令牌换了）：缓存、记住的占用、限流、提取与后台监听态全清
  function sync() {
    const key = ctx.crmKey ? ctx.crmKey() : '';
    if (!cache.member(key)) return;
    watchSessionEpoch += 1;
    abortExtract();
    watch.invalidate({ clearSession: true });
    lastChats.clear();
    live.clear();
    brief.clear();
    inflight.clear();
    quiet.clear();
    taken.clear();
    manualBinds.clear();
    searchPool.clear();
    lastCan = null;
    lastPaymentMethods = [];
    lastProductTypes = null;
    lastProductLine = null;
    searchRetryAt = 0;
    until = Object.fromEntries(ROUTES.map((r) => [r, 0]));
    relook();
  }
  // 缓存清掉了：开着的单聊回到「读取中」，push 时再查（kick）
  function relook() {
    for (const v of views.values()) if (v.chat === 'peer') Object.assign(v, { phase: 'loading', error: null, notice: '' });
  }
  const view = (accId) => {
    if (!views.has(accId)) views.set(accId, { chat: 'none', peer: '', jid: '', chatKey: '', title: '', msgIds: [], phase: 'ready', error: null, notice: '', timer: null });
    return views.get(accId);
  };
  const bindKeyOf = (accId, chatKey) => (cache.memberKey && accId && chatKey ? `${cache.memberKey}|${accId}|${chatKey}` : '');
  const poolKeyOf = (id) => (cache.memberKey && id ? `${cache.memberKey}|${id}` : '');
  function rememberCustomer(c) {
    const cleaned = cleanCustomer(c);
    if (!cleaned || !cache.memberKey) return null;
    const k = poolKeyOf(cleaned.id);
    const prev = searchPool.get(k);
    if (prev && (Number(cleaned.version) || 0) < (Number(prev.version) || 0)) return prev;
    if (searchPool.has(k)) searchPool.delete(k);
    else if (searchPool.size >= MAX_SEARCH_POOL) {
      const oldest = searchPool.keys().next().value;
      if (oldest !== undefined) searchPool.delete(oldest);
    }
    searchPool.set(k, cleaned);
    return cleaned;
  }
  function cloneCan(can) {
    if (!can) return null;
    const nextCan = { save: can.save === true, create: can.create === true, editable: [...(can.editable || [])] };
    if (Array.isArray(can.product_types)) nextCan.product_types = [...can.product_types];
    if (can.productLine) nextCan.productLine = { ...can.productLine };
    if (typeof can.wig === 'boolean') nextCan.wig = can.wig;
    return nextCan;
  }
  function rememberEntry(entry) {
    if (!entry) return;
    if (entry.can) lastCan = cloneCan(entry.can);
    if (Array.isArray(entry.payment_methods) && entry.payment_methods.length) lastPaymentMethods = [...entry.payment_methods];
    lastProductTypes = Array.isArray(entry.product_types) && entry.product_types.length ? [...entry.product_types] : null;
    lastProductLine = entry.productLine ? { ...entry.productLine } : null;
    for (const c of entry.customers || []) rememberCustomer(c);
  }
  function setManualBind(accId, chatKey, customer) {
    const k = bindKeyOf(accId, chatKey);
    const cleaned = rememberCustomer(customer);
    if (!k || !cleaned) return null;
    if (manualBinds.has(k)) manualBinds.delete(k);
    else if (manualBinds.size >= MAX_MANUAL_BINDS) {
      const oldest = manualBinds.keys().next().value;
      if (oldest !== undefined) manualBinds.delete(oldest);
    }
    manualBinds.set(k, { customer: cleaned, at: now() });
    return cleaned;
  }
  function getManualBind(accId, chatKey) {
    const k = bindKeyOf(accId, chatKey);
    if (!k) return null;
    const hit = manualBinds.get(k);
    return hit ? hit.customer : null;
  }
  function dropCustomerEverywhere(id) {
    if (!id) return;
    searchPool.delete(poolKeyOf(id));
    for (const [k, hit] of manualBinds.entries()) {
      if (hit && hit.customer && hit.customer.id === id) manualBinds.delete(k);
    }
  }
  function orderServerBase() {
    try {
      if (typeof ctx.crmServer === 'function') {
        const s = ctx.crmServer();
        if (typeof s === 'string' && s.trim()) return s.trim();
      }
      if (ctx.translator && typeof ctx.translator.cloud === 'function') {
        const c = ctx.translator.cloud();
        if (c && typeof c.server === 'string' && c.server.trim()) return c.server.trim();
      }
    } catch {}
    return '';
  }
  function orderUrlOpts() {
    if (opts.allowTestOrderOrigin === true) {
      return { allowTest: true, testBase: typeof opts.testOrderBase === 'string' ? opts.testOrderBase : '' };
    }
    if (typeof ctx.testOrderBase === 'string' && ctx.testOrderBase.trim()) {
      return { allowTest: true, testBase: ctx.testOrderBase.trim() };
    }
    return {};
  }
  function setChatNotice(accId, chatKey, text) {
    if (!accId || !chatKey || accId !== ctx.activeId) return false;
    const v = view(accId);
    if (v.chatKey !== chatKey) return false;
    v.notice = text;
    return true;
  }
  const limited = (route) => now() < until[route];
  const limitErr = (route) => ({ kind: 'rate', text: `操作太频繁，${Math.max(1, Math.ceil((until[route] - now()) / 60000))} 分钟后再试`, until: until[route] });
  const errOf = (c) => ({ kind: c.kind, text: c.text, until: c.until || 0 });
  // live：卡没发全、不进缓存的回答，也只留 10 分钟（和缓存一样），免得每次 crm:get 都再查
  const liveGet = (key) => { const hit = live.get(key); return hit && now() - hit.at < TTL_MS ? hit.entry : null; };
  const liveSet = (key, entry, at = now()) => {
    const prev = live.get(key);
    let nextEntry = entry;
    if (prev && prev.entry && Array.isArray(prev.entry.customers) && entry && Array.isArray(entry.customers)) {
      const prevById = new Map(prev.entry.customers.filter((c) => c && c.id).map((c) => [c.id, c]));
      let keptHigher = false;
      const merged = entry.customers.map((c) => {
        const old = c && c.id ? prevById.get(c.id) : null;
        if (old && (Number(old.version) || 0) > (Number(c.version) || 0)) { keptHigher = true; return old; }
        return c;
      });
      if (keptHigher) nextEntry = { ...entry, customers: merged };
    }
    live.set(key, { at, entry: nextEntry });
  };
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
      seq: ++seq, accountId: accId, on, chat: 'none', peer: '', jid: '', chatKey: '', peerShown: '', region: '', title: '', phase: 'ready',
      customers: [], can: { save: false, create: false, editable: [] }, payment_methods: [], cached: false, error: null, taken: null, notice: '',
      manualBound: false,
      canOrder: !!parseCloudOrigin(orderServerBase(), orderUrlOpts()),
      wait: { save: limited('save') ? until.save : 0, create: limited('create') ? until.create : 0 }, // 保存、新建的 429：按钮上倒计时
      watch: null,
      watchSessionEpoch,
    };
    if (!on) {
      abortExtract();
      watch.invalidate({ clearSession: false });
      return s;
    }
    Object.assign(s, { chat: v.chat, jid: v.jid, chatKey: v.chatKey || '', title: v.title, notice: v.notice });
    if (v.chat === 'group' || v.chat === 'unknown') {
      const bound = getManualBind(accId, v.chatKey);
      // 尚未跑过单聊 lookup（lastCan === null）时默认隐藏并禁提「假发」，待服务端权限下发后再按真实权限开放
      const fallbackCan = lastCan
        ? cloneCan(lastCan)
        : { save: false, create: true, editable: [...DEFAULT_CREATE_EDITABLE], wig: false, productLine: { wig: false }, product_types: [...DEFAULT_NO_WIG_TYPES] };
      Object.assign(s, {
        can: fallbackCan,
        payment_methods: [...lastPaymentMethods],
        ...(Array.isArray(lastProductTypes) ? { product_types: [...lastProductTypes] } : (!lastCan ? { product_types: [...DEFAULT_NO_WIG_TYPES] } : {})),
        ...(lastProductLine ? { productLine: { ...lastProductLine } } : (!lastCan ? { productLine: { wig: false } } : {})),
      });
      if (bound) {
        Object.assign(s, { customers: [bound], manualBound: true });
      }
      return s;
    }
    if (v.chat === 'switching') {
      Object.assign(s, { phase: 'loading' });
      return s;
    }
    if (v.chat !== 'peer') return s;
    const p = parsePhone(`+${v.peer}`);
    Object.assign(s, { peer: v.peer, jid: v.jid, peerShown: p.formatted || `+${v.peer}`, region: p.region || '', phase: v.phase, error: v.error });
    const entry = shownOf(v.peer);
    if (entry) {
      Object.assign(s, {
        customers: entry.customers,
        can: entry.can,
        payment_methods: entry.payment_methods,
        ...(Array.isArray(entry.product_types) ? { product_types: [...entry.product_types] } : {}),
        ...(entry.productLine ? { productLine: { ...entry.productLine } } : {}),
        cached: v.phase !== 'ready' || !entryOf(v.peer),
      });
      if (!ctx.locked && entry.customers.length) {
        const targetCust = (watch.active && entry.customers.find((c) => c.id === watch.active.customerId)) || entry.customers[0];
        s.watch = watch.forState({ accountId: accId, peer: v.peer, jid: v.jid, customer: targetCust, can: entry.can });
      }
    }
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
      // force: true 取代了旧 inflight 时丢弃旧回包，避免旧结果覆写新查；快切 A->B->A 或多号同客复用同一 run 时照常落盘
      if (inflight.get(key) !== run) return { c: { kind: 'superseded', text: '' }, entry: null };
      if (c.kind === 'rate') until.lookup = c.until;
      if (entry) {
        rememberEntry(entry);
        if (cache.set(peer, entry)) live.delete(key);
        else liveSet(key, entry);
      }
      forPeer(peer, (v, id) => {
        v.phase = entry ? 'ready' : 'error';
        v.error = entry ? null : errOf(c);
        if (id === ctx.activeId) {
          const curCust = entry && entry.customers.length ? entry.customers[0] : null;
          watch.reconcile({ accountId: id, peer: v.peer, jid: v.jid, customer: curCust, can: entry && entry.can });
        }
      });
      return { c, entry };
    })().finally(() => {
      if (inflight.get(key) === run) inflight.delete(key);
      pushPeer(peer);
      if (ctx.activeId && view(ctx.activeId).peer === peer) tryWatch(ctx.activeId);
    });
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

  // 这个号码是不是这个成员的客户（客户头像上传前问，见 avatar.js）：'yes' | 'no' | 'wait'（现在不能问，没发请求）| 'error'。
  // 和客户卡用同一份缓存、同一个查询；工作台没开、客户卡没查过时在这里查一次。
  // 这样查到的不让后台识别（tryWatch）跟着开始，查不成也不留出错提示：和没查过一样，等工作台打开再说
  async function customerState(peer) {
    sync();
    if (!PEER.test(String(peer || '')) || !gate() || ctx.locked) return 'wait';
    let entry = entryOf(peer);
    if (!entry) {
      const key = cache.key(peer);
      if (!inflight.has(key) && limited('lookup')) return 'wait';
      const off = !panelOn();
      if (off && !shownOf(peer)) quiet.add(key);
      const r = await (inflight.get(key) || fetchPeer(peer));
      entry = r.entry;
      if (!entry) {
        quiet.delete(key);
        if (off) forPeer(peer, (v) => { if (v.phase === 'error') { v.phase = 'loading'; v.error = null; } });
        return ['rate', 'superseded', 'gone_member'].includes(r.c.kind) ? 'wait' : 'error';
      }
    }
    return entry.customers.length ? 'yes' : 'no';
  }

  // peer-clock 每 2 秒报一次当前账号打开的对话：{ chat, title, digits, why } 或 null（没打开对话）
  function onPeer(accId, info) {
    if (!accId) return;
    sync();
    const v = view(accId);
    const p = peerOf(info);
    const title = info && typeof info.title === 'string' ? info.title.slice(0, 200) : '';
    const rawJid = info && typeof info.chat === 'string' ? info.chat.trim().slice(0, 120) : '';
    const peerMsgIds = info ? cleanMsgIds(info.msgIds) : [];
    const jid = p.chat === 'peer' ? (rawJid || `peer:${p.peer}`) : (p.chat === 'group' || p.chat === 'unknown' ? rawJid : '');
    let nextChatKey = '';
    if (p.chat === 'peer') nextChatKey = jid;
    else if (p.chat === 'group' || p.chat === 'unknown') {
      if (rawJid) nextChatKey = `jid:${rawJid}`;
      else if (
        v.chat === p.chat
        && !v.jid
        && v.title === title
        && v.chatKey
        && v.chatKey.startsWith('ephemeral:')
        && !(v.msgIds.length && peerMsgIds.length && !hasMsgOverlap(v.msgIds, { msgIds: peerMsgIds }))
      ) nextChatKey = v.chatKey;
      else nextChatKey = `ephemeral:${++chatSeq}`;
    }
    const changed = v.chat !== p.chat || v.peer !== p.peer || v.jid !== jid || v.chatKey !== nextChatKey;
    if (!changed) {
      if (peerMsgIds.length) v.msgIds = peerMsgIds;
      if (v.title !== title || pushedFor !== accId) { v.title = title; push(accId); } else kick(accId);
      return;
    }
    if (accId === ctx.activeId) {
      abortExtract();
      watch.clearForChatChange(accId);
    }
    lastChats.delete(accId);
    clearTimeout(v.timer);
    Object.assign(v, { chat: p.chat, peer: p.peer, jid, chatKey: nextChatKey, title, msgIds: peerMsgIds, error: null, notice: '', timer: null });
    v.phase = p.peer && !entryOf(p.peer) ? 'loading' : 'ready';
    if (p.peer && gate() && panelOn() && !entryOf(p.peer)) {
      v.timer = setTimeout(() => { v.timer = null; if (v.peer === p.peer) lookup(accId); }, debounceMs);
    }
    push(accId);
  }

  // 保存、新建、stale 回来的客户：替换缓存里同 id 的。号码刚加到这位客户上（「把这个号码加到 …」）时放进这个号码的缓存
  function store(customer, peer) {
    rememberCustomer(customer);
    cache.replace(customer);
    for (const [k, { at, entry: e }] of live) {
      if (e.customers.some((c) => c.id === customer.id)) liveSet(k, { ...e, customers: e.customers.map((c) => (c.id === customer.id ? customer : c)) }, at);
    }
    for (const hit of brief.values()) hit.customers = hit.customers.map((c) => (c.id === customer.id ? customer : c));
    for (const [k, hit] of manualBinds.entries()) {
      if (hit && hit.customer && hit.customer.id === customer.id) manualBinds.set(k, { ...hit, customer });
    }
    if (!peer || !PEER.test(peer)) return;
    brief.delete(cache.key(peer)); // 刚新建、刚加上这个号码的：下次重新查
    const phones = phonesOf(customer);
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

  const phonesOf = (c) => [c.phone, ...(Array.isArray(c.additional_phones) ? c.additional_phones : [])].map((x) => String(x || '').replace(/\D/g, ''));
  const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj ? obj[k] : undefined]).filter(([, x]) => x !== undefined));

  // 保存一次（悄悄合并 stale）。返回 { ok, customer } | { conflicts, customer } | { gone, text } | { taken } | { error }
  async function saveCore({ id, version, fields, base, peer, accId, chatKey }) {
    let ver = version;
    let send = fields;
    for (let tries = 0; ; tries++) {
      const r = await client.save(id, ver, send);
      const c = classify(r.status, r.json, r.retryAfter, now());
      if (c.kind === 'ok' || c.kind === 'stale') {
        const customer = cleanCustomer(r.json && r.json.customer);
        if (!customer) return { error: errOf(classify(200, { ok: false })) };
        if (peer) inflight.delete(cache.key(peer)); // 丢弃保存前发起的慢查询旧回包，防缓存版本倒退
        store(customer, peer);
        // 存成了：来财连得上、这份资料是新的，之前查询的错误提示不再挂着
        if (peer) {
          forPeer(peer, (v, curAccId) => {
            v.phase = 'ready';
            v.error = null;
            if (curAccId === ctx.activeId) {
              const entry = shownOf(peer);
              watch.reconcile({ accountId: curAccId, peer: v.peer, jid: v.jid, customer, can: entry && entry.can });
            }
          });
        }
        if (c.kind === 'ok') return { ok: true, customer };
        const m = mergeStale(base, fields, customer);
        if (m.conflicts) return { conflicts: m.conflicts, customer };
        if (!Object.keys(m.resend).length) return { ok: true, customer, same: true };
        if (tries >= STALE_TRIES) return { error: errOf(classify(500, null)) };
        ver = m.version;
        send = m.resend;
        continue;
      }
      if (c.kind === 'gone') {
        dropCustomerEverywhere(id);
        if (peer) { setNotice(peer, c.text); dropAndLookup(peer); }
        else {
          setChatNotice(accId, chatKey, c.text);
          if (ctx.activeId) push(ctx.activeId);
        }
        return { gone: true, text: c.text };
      }
      if (c.kind === 'forbidden') { dropAndLookup(peer); return { error: errOf(c) }; }
      if (c.kind === 'taken') return { taken: c.taken };
      if (c.kind === 'rate') until.save = c.until;
      return { error: errOf(c) };
    }
  }

  // 撤销：用最新的版本号把这次改的几项旧值再存一次；撤不成显示「没撤销成」；锁屏或换成员后拒绝执行
  async function undoSave({ id, keys, old, saved, peer, accId, chatKey, snapMember }) {
    sync();
    if (ctx.locked || !gate() || (snapMember && cache.memberKey !== snapMember)) return { stale: true };
    const latest = (peer ? (entryOf(peer)?.customers || []).find((c) => c.id === id) : null) || searchPool.get(poolKeyOf(id)) || saved;
    const r = await saveCore({ id, version: latest.version, fields: old, base: pick(saved, keys), peer, accId, chatKey });
    if (!r.ok) {
      if (peer) setNotice(peer, '没撤销成');
      else setChatNotice(accId, chatKey, '没撤销成');
    }
    if (peer) pushPeer(peer);
    else if (ctx.activeId) push(ctx.activeId);
    return r;
  }

  // undoBar：存完在底部给「撤销」。AI 存的不给，「撤销」只记最近一次，会顶掉用户自己刚做的；AI 的在「AI 操作记录」里撤
  async function save(data, { undoBar = true } = {}) {
    sync();
    if (!gate()) return { error: { kind: 'off', text: '', until: 0 } };
    if (!isObj(data) || typeof data.id !== 'string' || !data.id || !Number.isSafeInteger(data.version) || !isObj(data.fields) || !Object.keys(data.fields).length) {
      return { error: errOf(classify(400, { error: 'bad_json' })) };
    }
    if (limited('save')) return { error: limitErr('save') };
    const peer = typeof data.peer === 'string' && PEER.test(data.peer) ? data.peer : '';
    const snapMember = cache.memberKey;
    const snapAcc = (typeof data.accountId === 'string' && data.accountId) || ctx.activeId || '';
    const snapChatKey = (typeof data.chatKey === 'string' && data.chatKey) || (snapAcc ? view(snapAcc).chatKey : '');
    const base = isObj(data.base) ? data.base : {};
    const permEntry = peer ? shownOf(peer) : null;
    const permSrc = permEntry
      ? { can: permEntry.can, product_types: permEntry.product_types, productLine: permEntry.productLine }
      : (lastCan ? { can: lastCan, product_types: lastProductTypes, productLine: lastProductLine } : null);
    if (permSrc && typeof data.fields.product_type === 'string' && data.fields.product_type.trim() === '假发' && !resolveProductTypes(permSrc).includes('假发')) {
      return { error: errOf(classify(400, { error: 'bad_input' })) };
    }
    const r = await saveCore({ id: data.id, version: data.version, fields: data.fields, base, peer, accId: snapAcc, chatKey: snapChatKey });
    if (r.ok && !r.same && r.customer.version !== data.version) {
      const keys = Object.keys(data.fields);
      const old = pick(base, keys);
      if (undoBar && Object.keys(old).length === keys.length && ctx.offerUndo) {
        ctx.offerUndo({ kind: 'crm', where: 'panel', text: '已保存客户资料' }, () => { undoSave({ id: data.id, keys, old, saved: r.customer, peer, accId: snapAcc, chatKey: snapChatKey, snapMember }); });
      }
    }
    if (r.ok) {
      if (peer) setNotice(peer, '');
      else setChatNotice(snapAcc, snapChatKey, '');
    }
    if (peer) pushPeer(peer);
    else if (ctx.activeId) push(ctx.activeId);
    return r;
  }

  function maybeBindCreated(data, customer, snapMember) {
    if (!isObj(data) || data.bindChat !== true || !customer) return false;
    if (cache.memberKey !== snapMember || ctx.locked || !gate()) return false;
    const accId = typeof data.accountId === 'string' && data.accountId ? data.accountId : '';
    const chatKey = typeof data.chatKey === 'string' && data.chatKey ? data.chatKey : '';
    if (!accId || !chatKey || accId !== ctx.activeId) return false;
    const curV = view(accId);
    if ((curV.chat !== 'group' && curV.chat !== 'unknown') || curV.chatKey !== chatKey) return false;
    if (!setManualBind(accId, chatKey, customer)) return false;
    push(accId);
    return true;
  }

  async function create(data) {
    sync();
    if (!gate()) return { error: { kind: 'off', text: '', until: 0 } };
    const rawPeer = isObj(data) && typeof data.peer === 'string' ? data.peer.trim() : '';
    const peerDigits = /^[0-9 +().-]+$/.test(rawPeer) ? rawPeer.replace(/\D/g, '') : '';
    const peer = peerDigits.startsWith('00') ? peerDigits.slice(2) : peerDigits;
    const name = isObj(data) && typeof data.name === 'string' ? data.name.trim() : '';
    if (!PEER.test(peer) || !name) return { error: errOf(classify(400, { error: 'bad_json' })) };
    const snapMember = cache.memberKey;
    const t = takenFor(peer);
    if (t) return { taken: t };
    if (limited('create')) return { error: limitErr('create') };
    // 先不用缓存、重新查一次：查到了直接显示那张卡
    inflight.delete(cache.key(peer));
    forPeer(peer, (x) => { x.phase = 'loading'; });
    pushPeer(peer);
    const found = await fetchPeer(peer);
    if (!found.entry) return { error: errOf(found.c) };
    if (found.entry.customers.length) {
      const hit = found.entry.customers[0];
      maybeBindCreated(data, hit, snapMember);
      return { ok: true, customer: hit, created: false, found: true };
    }
    const fields = isObj(data.fields) ? { ...data.fields } : {};
    delete fields.phone; // 电话就是这个号码
    const allowedTypes = resolveProductTypes({
      can: found.entry.can,
      product_types: found.entry.product_types,
      productLine: found.entry.productLine,
    });
    if (typeof fields.product_type === 'string' && fields.product_type.trim() === '假发' && !allowedTypes.includes('假发')) {
      return { error: errOf(classify(400, { error: 'bad_input' })) };
    }
    const r = await client.create(peer, name, fields);
    const c = classify(r.status, r.json, r.retryAfter, now());
    if (c.kind === 'ok') {
      const customer = cleanCustomer(r.json.customer);
      if (!customer) return { error: errOf(classify(200, { ok: false })) };
      inflight.delete(cache.key(peer)); // 丢弃新建期间在途的慢查询旧回包
      brief.delete(cache.key(peer));
      rememberCustomer(customer);
      cache.set(peer, { ...found.entry, customers: [customer] });
      setNotice(peer, '');
      pushPeer(peer);
      maybeBindCreated(data, customer, snapMember);
      return { ok: true, customer, created: r.json.created === true };
    }
    if (c.kind === 'exists') {
      const customer = cleanCustomer(r.json && r.json.customer);
      if (customer) rememberCustomer(customer);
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

  function matchCustomerQuery(c, qLower, qDigits) {
    if (!c) return false;
    if (!qLower) return true;
    const fields = [c.name, c.contact, c.country, c.email, c.phone, ...(Array.isArray(c.additional_phones) ? c.additional_phones : []), ...(Array.isArray(c.tags) ? c.tags : [])];
    if (c.card && Array.isArray(c.card.facts)) {
      for (const row of c.card.facts) if (row && typeof row.text === 'string') fields.push(row.text);
    }
    for (const f of fields) {
      if (typeof f === 'string' && f.toLowerCase().includes(qLower)) return true;
    }
    if (qDigits.length >= 4) {
      if (phonesOf(c).some((n) => n.includes(qDigits))) return true;
    }
    return false;
  }

  // 搜索已有在库客户：优先云端 customers/search（若支持）+ 号码直查 customers/lookup + 当前成员缓存与本地线索号码反查
  async function searchCustomers(req = {}) {
    sync();
    if (!gate() || ctx.locked) return { ok: false, error: { kind: 'off', text: '', until: 0 }, customers: [] };
    const accId = isObj(req) && typeof req.accountId === 'string' && req.accountId ? req.accountId : ctx.activeId;
    if (accId && accId !== ctx.activeId) return { ok: false, stale: true, customers: [] };
    const snapMember = cache.memberKey;
    const q = isObj(req) && typeof req.query === 'string' ? req.query.trim().slice(0, 120) : '';
    const qLower = q.toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    const byId = new Map();
    const addHit = (c) => {
      const cleaned = rememberCustomer(c);
      if (!cleaned) return;
      const prev = byId.get(cleaned.id);
      if (!prev || (Number(cleaned.version) || 0) >= (Number(prev.version) || 0)) byId.set(cleaned.id, cleaned);
    };

    // 1. 若服务端支持 customers/search，直接拉取云端匹配（404 静默记为不支持，10 分钟后再试；绝不触发升级弹窗）
    //    429、5xx、超时、断网、坏回答：cloudFailed，面板显示出错而不是「没有匹配」
    //    429、503 带 retryAfter：等到 until.search 之前不再问云端，按 cloudFailed 只给本地结果
    let cloudFailed = false;
    if (q && now() >= searchRetryAt && limited('search')) cloudFailed = true;
    else if (q && now() >= searchRetryAt && ctx.translator && typeof ctx.translator.callCloud === 'function') {
      const ac = new AbortController();
      const timer = setTimeout(() => { try { ac.abort('timeout'); } catch {} }, CALL_TIMEOUT_MS);
      try {
        const res = await ctx.translator.callCloud('customers/search', { q }, ac.signal, { max: ANSWER_MAX, silentUpgrade: true });
        if (cache.memberKey !== snapMember || ctx.locked) return { ok: false, stale: true, customers: [] };
        if (res && res.status === 404) searchRetryAt = now() + SEARCH_RETRY_MS;
        else if (res && res.status >= 200 && res.status < 300 && isObj(res.json) && res.json.ok === true && Array.isArray(res.json.customers)) {
          searchRetryAt = 0;
          const hasCan = isObj(res.json.can);
          const hasMethods = Array.isArray(res.json.payment_methods) && res.json.payment_methods.length > 0;
          const hasProductTypes = Array.isArray(res.json.product_types) && res.json.product_types.length > 0;
          const hasProductLine = isObj(res.json.productLine) || isObj(res.json.product_line);
          if (hasCan || hasMethods || hasProductTypes || hasProductLine) {
            const parsed = readLookup(res.json);
            if (parsed) {
              if (hasCan) lastCan = cloneCan(parsed.can);
              if (hasMethods && parsed.payment_methods.length) lastPaymentMethods = [...parsed.payment_methods];
              if (hasProductTypes && Array.isArray(parsed.product_types) && parsed.product_types.length) lastProductTypes = [...parsed.product_types];
              if (hasProductLine && parsed.productLine) lastProductLine = { ...parsed.productLine };
            }
          }
          for (const c of res.json.customers) addHit(c);
        } else {
          cloudFailed = true;
          if (res && (res.status === 429 || res.status === 503)) {
            const c = classify(res.status, res.json, res.retryAfter, now());
            if (c.until) until.search = c.until;
          }
        }
      } catch {
        cloudFailed = true;
      } finally {
        clearTimeout(timer);
      }
    }

    // 2. 当前成员已查证的缓存与客户池
    const prefix = `${snapMember}|`;
    const localPool = [...cache.allCustomers()];
    for (const [k, hit] of live.entries()) {
      if (k.startsWith(prefix) && hit && hit.entry && Array.isArray(hit.entry.customers)) localPool.push(...hit.entry.customers);
    }
    for (const [k, c] of searchPool.entries()) {
      if (k.startsWith(prefix)) localPool.push(c);
    }
    for (const c of localPool) {
      if (matchCustomerQuery(c, qLower, qDigits)) addHit(c);
    }

    // 3. 输入含完整国际号码时直接查来财 customers/lookup（若命中空客户负缓存则绕过负缓存实时重查一次）；否则从本机客户名单找匹配号码并经来财验证
    const peersToLookup = [];
    if (PEER.test(qDigits)) {
      const cached = entryOf(qDigits);
      if (!cached || !Array.isArray(cached.customers) || cached.customers.length === 0) peersToLookup.push(qDigits);
      else for (const c of cached.customers) addHit(c);
    }
    if (q && byId.size < 10 && ctx.customerStore && typeof ctx.customerStore.list === 'function') {
      try {
        const rows = ctx.customerStore.list();
        for (const row of rows) {
          if (peersToLookup.length >= 10) break;
          if (!row || (ctx.parkedCustomer && ctx.parkedCustomer(row))) continue;
          const hay = `${row.name || ''}\n${row.phone || ''}\n${Array.isArray(row.tags) ? row.tags.join(',') : ''}\n${row.note || ''}`.toLowerCase();
          if (!hay.includes(qLower)) continue;
          const d = String(row.phone || '').replace(/\D/g, '');
          if (!PEER.test(d) || peersToLookup.includes(d)) continue;
          const cached = entryOf(d);
          if (cached) { for (const c of cached.customers || []) addHit(c); continue; }
          peersToLookup.push(d);
        }
      } catch {}
    }
    if (peersToLookup.length && !limited('lookup')) {
      const r = await client.lookup(peersToLookup);
      if (cache.memberKey !== snapMember || ctx.locked) return { ok: false, stale: true, customers: [] };
      const c = classify(r.status, r.json, r.retryAfter, now(), 'lookup');
      if (c.kind === 'rate') until.lookup = c.until;
      const entry = c.kind === 'ok' ? readLookup(r.json) : null;
      if (entry) {
        rememberEntry(entry);
        for (const cust of entry.customers) addHit(cust);
        if (peersToLookup.length === 1) {
          if (cache.set(peersToLookup[0], entry)) live.delete(cache.key(peersToLookup[0]));
          else liveSet(cache.key(peersToLookup[0]), entry);
        }
      }
    }

    if (cache.memberKey !== snapMember || ctx.locked) return { ok: false, stale: true, customers: [] };
    const list = [...byId.values()]
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .slice(0, req.max || (q ? MAX_SEARCH_RESULTS : 8));
    const out = { ok: true, customers: list, cloudSearch: now() >= searchRetryAt };
    if (cloudFailed) out.cloudFailed = true;
    return out;
  }

  // ---- AI 接口（src/mcp）读写来财的客户 ----
  // 同一套查询、保存和限流，但不管现在开着哪个对话，也不动客户卡的显示。
  // 一次查一批号码（来财一次最多收 50 个）。fresh：不用记着的。返回 { ok: true, by: { 号码: [客户] } } | { ok: false, text }
  async function aiLookup(list, { fresh = false } = {}) {
    sync();
    const by = {};
    const ask = [];
    for (const peer of new Set(list.map(String).filter((x) => PEER.test(x)))) {
      const hit = fresh ? null : brief.get(cache.key(peer));
      const had = hit && now() - hit.at < TTL_MS ? hit.customers : fresh ? null : entryOf(peer)?.customers;
      if (had) by[peer] = had; else ask.push(peer);
    }
    const member = cache.memberKey;
    for (let i = 0; i < ask.length; i += 50) {
      if (!gate() || ctx.locked) return { ok: false, text: '现在用不了来财' };
      if (limited('lookup')) return { ok: false, text: limitErr('lookup').text };
      const peers = ask.slice(i, i + 50);
      const r = await client.lookup(peers);
      if (cache.memberKey !== member) return { ok: false, text: '刚换了人登录' };
      const c = classify(r.status, r.json, r.retryAfter, now(), 'lookup');
      const entry = c.kind === 'ok' ? readLookup(r.json) : null;
      if (c.kind === 'rate') until.lookup = c.until;
      if (!entry) return { ok: false, text: c.text || '没读到客户资料' };
      rememberEntry(entry);
      for (const peer of peers) {
        // 一批号码的回答里，每位客户带着是按哪个号码查到的
        by[peer] = entry.customers.filter((x) => (x.peer ? x.peer === peer : phonesOf(x).includes(peer)));
        if (brief.size >= 1000) brief.delete(brief.keys().next().value);
        brief.set(cache.key(peer), { at: now(), customers: by[peer] });
      }
    }
    return { ok: true, by };
  }
  // 改之前重新查一次这位客户，连同能改哪几项。给号码，或者给 id（要是这次登录以后见过的）
  async function aiGet({ id = '', peer = '' }) {
    sync();
    const known = id ? searchPool.get(poolKeyOf(id)) : null;
    const num = peer || (known ? phonesOf(known).find((x) => PEER.test(x)) : '') || '';
    if (!num) return { ok: true, peer: '', customers: known ? [known] : [], can: cloneCan(lastCan) };
    if (!PEER.test(num)) return { ok: false, text: '号码不对，要写全，带国家码，例如 +49 151 12345678' };
    const r = await aiLookup([num], { fresh: true });
    if (!r.ok) return r;
    return { ok: true, peer: num, customers: id ? r.by[num].filter((c) => c.id === id) : r.by[num], can: cloneCan(lastCan) };
  }
  const ai = { on: () => { sync(); return gate() && !ctx.locked; }, lookup: (peers) => aiLookup(peers), get: aiGet, search: (query, max) => searchCustomers({ query, max }), save: (data) => save(data, { undoBar: false }), create };

  // 会话级手动关联（仅限无号码 / 群聊状态 C，绝不改写来财电话字段）
  function bindChat(data) {
    sync();
    if (!gate() || ctx.locked) return { ok: false, error: { kind: 'off', text: '', until: 0 } };
    if (!isObj(data)) return { ok: false, error: { kind: 'rejected', text: '关联没成功', until: 0 } };
    const accId = typeof data.accountId === 'string' && data.accountId ? data.accountId : '';
    const chatKey = typeof data.chatKey === 'string' && data.chatKey ? data.chatKey : '';
    const customerId = typeof data.customerId === 'string' && data.customerId ? data.customerId : '';
    if (!accId || !chatKey || !customerId || accId !== ctx.activeId) return { ok: false, stale: true };
    const v = view(accId);
    if ((v.chat !== 'group' && v.chat !== 'unknown') || v.chatKey !== chatKey) return { ok: false, stale: true };
    // 只信任当前成员主进程已查证的真实客户（绝不信任前端伪造客户对象）
    const trusted = searchPool.get(poolKeyOf(customerId))
      || cache.allCustomers().find((c) => c.id === customerId)
      || null;
    if (!trusted) return { ok: false, error: { kind: 'gone', text: '请重新搜索后再关联', until: 0 } };
    const bound = setManualBind(accId, chatKey, trusted);
    if (!bound) return { ok: false, stale: true };
    v.notice = '';
    push(accId);
    return { ok: true, customer: bound };
  }

  function unbindChat(data) {
    sync();
    if (!isObj(data)) return { ok: false };
    const accId = typeof data.accountId === 'string' && data.accountId ? data.accountId : ctx.activeId;
    const chatKey = typeof data.chatKey === 'string' && data.chatKey ? data.chatKey : '';
    if (!accId || !chatKey || accId !== ctx.activeId) return { ok: false, stale: true };
    const v = view(accId);
    if (v.chatKey !== chatKey) return { ok: false, stale: true };
    const k = bindKeyOf(accId, chatKey);
    if (k) manualBinds.delete(k);
    push(accId);
    return { ok: true };
  }

  async function openNewOrder(data) {
    sync();
    if (!gate() || ctx.locked) return { ok: false, error: 'off' };
    const customerId = isObj(data) && typeof data.customerId === 'string' ? data.customerId : '';
    const base = orderServerBase();
    const uOpts = orderUrlOpts();
    const url = buildNewOrderUrl(base, customerId, uOpts);
    if (!url || !isSafeOrderUrl(url, base, uOpts)) return { ok: false, error: 'invalid_url' };
    if (typeof ctx.openExternal !== 'function') return { ok: false, error: 'no_opener' };
    try {
      await Promise.resolve(ctx.openExternal(url));
      return { ok: true, url };
    } catch {
      return { ok: false, error: 'open_failed' };
    }
  }

  // 界面要卡时：已有新鲜缓存且不在查则立即自愈成 ready；否则缓存里没有、也没在查，就在后台查一次
  function ensure(accId) {
    const v = view(accId);
    if (!gate() || v.chat !== 'peer') return;
    if (v.phase === 'loading' && entryOf(v.peer) && !inflight.has(cache.key(v.peer))) {
      v.phase = 'ready';
      v.error = null;
      return;
    }
    if (!entryOf(v.peer) && !inflight.has(cache.key(v.peer)) && !v.timer) lookup(accId);
  }
  // 开关后来才打开（ai/status 晚回）、换了成员、缓存清了：没换对话也要去查，不然一直「读取中…」。
  // 429 冷却到期后自动重查自愈；其它出错（phase error）等用户点「重试」；工作台没开时等 crm:get
  let kicking = false;
  function kick(accId) {
    if (kicking || !gate() || !panelOn()) return;
    sync();
    const v = view(accId);
    if (v.chat !== 'peer') return;
    if (v.phase === 'error') {
      const kind = v.error && v.error.kind;
      const retryAt = (v.error && Number(v.error.until)) || until.lookup || 0;
      if (kind === 'rate' && !limited('lookup') && now() >= retryAt) {
        v.phase = 'loading';
        v.error = null;
      } else {
        return;
      }
    }
    if (v.phase === 'loading' && entryOf(v.peer) && !inflight.has(cache.key(v.peer))) {
      v.phase = 'ready';
      v.error = null;
      return;
    }
    kicking = true;
    try { ensure(accId); } finally { kicking = false; }
  }
  // fail-closed 检查读到的聊天是否严格匹配当前单聊（拒绝群聊、广播与跨客串单）
  function readMatchesView(v, read) {
    if (!v || v.chat !== 'peer' || !v.peer || !v.jid) return false;
    if (!read || read.ok === false || read.group === true) return false;
    const readJid = typeof read.jid === 'string' && read.jid.trim()
      ? read.jid.trim()
      : (typeof read.chat === 'string' ? read.chat.trim() : '');
    if (isGroupJid(readJid) || isGroupJid(read.chat)) return false;

    const readTitle = typeof read.title === 'string' ? read.title.trim() : '';
    const viewTitle = typeof v.title === 'string' ? v.title.trim() : '';

    if (readJid) {
      if (!v.jid.startsWith('peer:')) {
        if (readJid === v.jid) return true;
        // 仅当 readJid 为同号码的电话 JID（@c.us/@s.whatsapp.net）时才允许匹配；两个不同 @lid 严禁落入标题兜底
        const parsed = fromChatId(readJid);
        return !parsed.group && !!parsed.digits && parsed.digits === v.peer;
      }
      const parsed = fromChatId(readJid);
      if (parsed.group) return false;
      return !!parsed.digits && parsed.digits === v.peer;
    }

    // 无前缀 DOM（!readJid）下：标题本身就是当前客户精确国际号码可直接放行；普通人名必须有消息锚点佐证，无锚点一律 fail-closed
    if (read.oneToOne !== true || !viewTitle || readTitle !== viewTitle) return false;
    if (fromText(readTitle) === v.peer) return true;
    return hasMsgOverlap(v.msgIds, read);
  }

  function chatMatchesView(v, lc) {
    return readMatchesView(v, lc) && Array.isArray(lc.msgs) && lc.msgs.length > 0;
  }

  // 后台静默发现入口（mode: 'watch'）：仅已建档老客单聊 + 有编辑权限 + 客户新消息指纹未检查过
  function tryWatch(accId) {
    sync();
    if (!gate() || ctx.locked || !accId || accId !== ctx.activeId) return false;
    const v = view(accId);
    if (v.chat !== 'peer' || !v.peer || !v.jid) return false;
    const lc = lastChats.get(accId);
    if (!chatMatchesView(v, lc)) return false;
    if (quiet.has(cache.key(v.peer))) {
      if (!panelOn()) return false;
      quiet.delete(cache.key(v.peer));
    }
    const entry = shownOf(v.peer);
    if (!entry || !entry.customers.length || !entry.can || !entry.can.save) {
      watch.reconcile({ accountId: accId, peer: v.peer, jid: v.jid, customer: null, can: entry && entry.can, notify: true });
      return false;
    }
    const customer = entry.customers[0];
    const targetPeer = v.peer;
    const targetJid = v.jid;
    return watch.observe({
      accountId: accId,
      peer: targetPeer,
      jid: targetJid,
      customer,
      can: entry.can,
      msgs: lc.msgs,
      verify: () => {
        if (!gate() || ctx.locked || accId !== ctx.activeId) return null;
        const curV = view(accId);
        if (curV.chat !== 'peer' || curV.peer !== targetPeer || curV.jid !== targetJid) return null;
        const curEntry = shownOf(targetPeer);
        if (!curEntry || !curEntry.can || !curEntry.can.save) return null;
        const curCustomer = curEntry.customers.find((c) => c.id === customer.id);
        if (!curCustomer) return null;
        return { customer: curCustomer, can: curEntry.can };
      },
    });
  }

  // floatTick 检测到对话切换时立即通知客户卡清空旧客户并进入加载态（防切聊 2 秒窗口串客误点）
  function onChatSwitch(accId, info = {}) {
    if (!accId || accId !== ctx.activeId) return false;
    sync();
    const v = view(accId);
    const chatJid = typeof info.chat === 'string' ? info.chat.trim().slice(0, 120) : '';
    const title = typeof info.title === 'string' ? info.title.trim().slice(0, 200) : '';
    const jidDigits = chatJid ? chatJid.replace(/@.*$/, '').replace(/\D/g, '') : '';
    if (chatJid && ((v.jid && chatJid === v.jid) || (!isGroupJid(chatJid) && v.peer && jidDigits && jidDigits === v.peer))) return false;
    if (v.chat === 'none' && !chatJid && !title) return false;
    abortExtract();
    watch.clearForChatChange(accId);
    lastChats.delete(accId);
    clearTimeout(v.timer);
    const nextSwitchKey = chatJid ? `switch:${chatJid}` : (typeof info.chatKey === 'string' && info.chatKey ? `switch:${info.chatKey}` : `switch:${++chatSeq}`);
    Object.assign(v, { chat: 'switching', peer: '', jid: chatJid, chatKey: nextSwitchKey, title, msgIds: [], phase: 'loading', error: null, notice: '', timer: null });
    push(accId);
    if (typeof ctx.pokePeer === 'function') {
      try { ctx.pokePeer(accId); } catch {}
    }
    return true;
  }

  // floatTick 每次读到当前对话消息时喂给客户卡，用于后台静默发现新邮箱/付款邮箱/地址
  function onChat(accId, jid, r) {
    if (!accId || !r || !r.ok || r.group === true) return;
    const chatJid = typeof jid === 'string' && jid.trim() ? jid.trim() : (typeof r.chat === 'string' ? r.chat.trim() : '');
    if (isGroupJid(chatJid) || isGroupJid(r.chat)) return;
    lastChats.set(accId, {
      jid: chatJid,
      title: typeof r.title === 'string' ? r.title : '',
      group: false,
      oneToOne: r.oneToOne === true,
      msgs: Array.isArray(r.msgs) ? r.msgs : [],
    });
    tryWatch(accId);
  }

  // 手动触发提取（新客建档自动预填 mode:'create' / 老客「从聊天补全」 mode:'fill'）
  async function extract(req = {}) {
    sync();
    const mode = isObj(req) && (req.mode === 'create' || req.mode === 'fill') ? req.mode : '';
    if (!mode || !gate() || ctx.locked) return { ok: false, silent: true, fields: {} };
    const accId = (isObj(req) && typeof req.accountId === 'string' && req.accountId) || ctx.activeId;
    if (!accId || accId !== ctx.activeId) return { ok: false, stale: true, fields: {} };
    const v = view(accId);
    if (v.chat === 'switching') return { ok: false, stale: true, fields: {} };
    if (v.chat !== 'peer' || !v.peer) return { ok: false, silent: true, fields: {} };
    if (isObj(req) && typeof req.peer === 'string' && req.peer && req.peer !== v.peer) return { ok: false, stale: true, fields: {} };
    if (isObj(req) && typeof req.jid === 'string' && req.jid && v.jid && req.jid !== v.jid) return { ok: false, stale: true, fields: {} };
    const reqCustomerId = isObj(req) && typeof req.customerId === 'string' ? req.customerId : '';
    const entry = shownOf(v.peer);
    if (mode === 'create') {
      if (!entry || !entry.can || !entry.can.create || entry.customers.length > 0) return { ok: false, silent: true, fields: {} };
    } else {
      if (!entry || !entry.can || !entry.can.save || !entry.customers.length) return { ok: false, silent: true, fields: {} };
      if (reqCustomerId && !entry.customers.some((c) => c.id === reqCustomerId)) {
        return { ok: false, stale: true, fields: {} };
      }
    }

    abortExtract();
    const myEpoch = extractEpoch;
    const myPeer = v.peer;
    const myJid = v.jid;
    const ac = new AbortController();
    const run = { epoch: myEpoch, ac };
    extractInflight = run;
    const stillSame = () => !ac.signal.aborted && extractEpoch === myEpoch && accId === ctx.activeId && !ctx.locked && gate() && view(accId).chat === 'peer' && view(accId).peer === myPeer && view(accId).jid === myJid;

    try {
      const read = typeof ctx.readChat === 'function' ? await ctx.readChat(accId, MAX_CHAT_MSGS) : (lastChats.get(accId) || null);
      if (!stillSame()) return { ok: false, stale: true, fields: {} };
      if (!read || read.ok === false) return { ok: true, empty: true, fields: {} };
      if (!readMatchesView(view(accId), read)) return { ok: false, stale: true, fields: {} };
      const chat = buildChatPayload(read.msgs, { maxMsgs: MAX_CHAT_MSGS });
      if (!chat.length) return { ok: true, empty: true, fields: {} };

      const res = await extractSilent(mode, chat, ac.signal);
      if (!stillSame()) return { ok: false, stale: true, fields: {} };
      if (!res.ok) return { ok: false, silent: true, fields: {} };
      // 返回渲染层前复核最新权限与客户存在性
      const latestEntry = shownOf(myPeer);
      if (mode === 'create') {
        if (!latestEntry || !latestEntry.can || !latestEntry.can.create || latestEntry.customers.length > 0) {
          return { ok: false, stale: true, fields: {} };
        }
      } else {
        if (!latestEntry || !latestEntry.can || !latestEntry.can.save || !latestEntry.customers.length) {
          return { ok: false, stale: true, fields: {} };
        }
        if (reqCustomerId && !latestEntry.customers.some((c) => c.id === reqCustomerId)) {
          return { ok: false, stale: true, fields: {} };
        }
      }
      const fields = cleanExtractFields(res.fields, {
        paymentMethods: latestEntry.payment_methods,
        productTypes: latestEntry.product_types,
        productLine: latestEntry.productLine || latestEntry.product_line,
        can: latestEntry.can,
      });
      return {
        ok: true,
        source: res.source,
        fields,
        accountId: accId,
        peer: myPeer,
        jid: myJid,
        customerId: reqCustomerId,
      };
    } finally {
      if (extractInflight === run) extractInflight = null;
    }
  }

  function onAccountChange(nextId) {
    abortExtract();
    watch.clearForChatChange(nextId || ctx.activeId);
    if (nextId) push(nextId);
  }

  function onLock(isLocked) {
    if (!isLocked) return;
    watchSessionEpoch += 1;
    abortExtract();
    lastChats.clear();
    manualBinds.clear();
    searchPool.clear();
    watch.invalidate({ clearSession: true, notify: false, accountId: ctx.activeId });
    if (ctx.activeId) {
      pushedFor = ctx.activeId;
      const sv = ctx.shellView;
      if (sv && !sv.webContents.isDestroyed()) sv.webContents.send('crm:state', stateFor(ctx.activeId));
    }
  }

  function reset() {
    watchSessionEpoch += 1;
    abortExtract();
    watch.invalidate({ clearSession: true });
    lastChats.clear();
    cache.clear();
    live.clear();
    brief.clear();
    inflight.clear();
    quiet.clear();
    taken.clear();
    manualBinds.clear();
    searchPool.clear();
    lastCan = null;
    lastPaymentMethods = [];
    lastProductTypes = null;
    lastProductLine = null;
    searchRetryAt = 0;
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
    ctx.handleShell('crm:extract', (data) => extract(data));
    ctx.handleShell('crm:search', (data) => searchCustomers(data));
    ctx.handleShell('crm:bind', (data) => bindChat(data));
    ctx.handleShell('crm:unbind', (data) => unbindChat(data));
    ctx.handleShell('crm:open-order', (data) => openNewOrder(data));
    ctx.handleShell('crm:watch-dismiss', (data) => {
      sync();
      return watch.dismiss(isObj(data) ? data : {});
    });
  }
  if (ctx.onShell) {
    ctx.onShell('crm:extract-abort', () => abortExtract());
  }

  // 纯内存同步读取当前账号 + 当前单聊对话已明确识别的唯一来财 CRM 客户（绝不发网络请求、不阻塞、不写日志）。
  // hint 可选：string（按 crm chatKey 严格校验）或 { chatKey?, jid?, peer?, title?, group? }。
  // 群聊、未登录/未开通/锁定、非活跃账号、未识别、查无客户、多客歧义或对话不匹配时一律返回 null。
  function matchedOf(accId, hint = null) {
    sync();
    if (!gate() || ctx.locked) return null;
    if (typeof accId !== 'string' || !accId) return null;
    if (ctx.activeId && accId !== ctx.activeId) return null;
    const v = views.get(accId);
    if (!v || v.chat === 'none' || v.chat === 'group' || v.chat === 'switching') return null;
    if (isGroupJid(v.jid)) return null;

    if (typeof hint === 'string') {
      if (!hint || v.chatKey !== hint) return null;
    } else if (isObj(hint)) {
      if (hint.group === true) return null;
      const hChatKey = typeof hint.chatKey === 'string' ? hint.chatKey.trim() : '';
      if (hChatKey && v.chatKey !== hChatKey) return null;
      const hPeer = typeof hint.peer === 'string' ? hint.peer.trim() : '';
      if (hPeer && (v.chat !== 'peer' || v.peer !== hPeer)) return null;
      const hJid = typeof hint.jid === 'string' ? hint.jid.trim() : '';
      const hTitle = typeof hint.title === 'string' ? normTitle(hint.title) : '';
      const vTitle = normTitle(v.title);
      if (hJid) {
        if (isGroupJid(hJid)) return null;
        if (v.chat === 'peer') {
          const sameJid = !!v.jid && !v.jid.startsWith('peer:') && hJid === v.jid;
          if (!sameJid) {
            // v.jid 与 hJid 均非空且不等（如异 @lid 同名）严禁落入标题兜底，仅放行同号码电话 JID
            const parsed = fromChatId(hJid);
            if (parsed.group || !parsed.digits || parsed.digits !== v.peer) return null;
          }
        } else if (v.jid) {
          if (hJid !== v.jid) return null;
        } else if (!hTitle || !vTitle || hTitle !== vTitle) {
          return null;
        }
      } else if (!hChatKey && !hPeer) {
        // !hJid 时：peer 视图需精确国际手机号标题或消息锚点佐证；unknown 无 jid 且有 msgIds 时须消息锚点重叠
        if (v.chat === 'peer') {
          if (!hTitle || !vTitle || hTitle !== vTitle) return null;
          if (fromText(hint.title) !== v.peer && !hasMsgOverlap(v.msgIds, hint)) return null;
        } else {
          if (!hTitle || !vTitle || hTitle !== vTitle) return null;
          if (v.chat === 'unknown' && !v.jid && v.msgIds.length > 0 && !hasMsgOverlap(v.msgIds, hint)) return null;
        }
      }
    } else if (hint !== null && hint !== undefined) {
      return null;
    }

    if (v.chat === 'peer') {
      if (!v.peer) return null;
      const entry = entryOf(v.peer);
      if (!entry || !Array.isArray(entry.customers) || entry.customers.length !== 1) return null;
      return filterCustomerForMember(entry.customers[0], {
        can: entry.can,
        product_types: entry.product_types,
        productLine: entry.productLine,
      });
    }
    if (v.chat === 'unknown') {
      const bound = getManualBind(accId, v.chatKey);
      if (!bound) return null;
      return filterCustomerForMember(bound, lastCan
        ? { can: lastCan, product_types: lastProductTypes, productLine: lastProductLine }
        : { can: { wig: false } });
    }
    return null;
  }

  return {
    onPeer, onChat, onChatSwitch, onAccountChange, onLock, abortExtract, push, reset, stateFor, matchedOf, lookup, customerState, save, create, extract, searchCustomers, bindChat, unbindChat, openNewOrder, watch, cache, ai,
    settle: async () => { await Promise.all([...inflight.values()]); await watch.settle(); },
  };
}

module.exports = { setupCustomerIpc, ANSWER_MAX };
