// 顶栏“客户当地时间”：每 2 秒看一眼当前账号打开的是哪个对话，按客户号码算出时区告诉界面。
// 网页号在隔离环境里只读标题和对话编号（wa-page.js 的 readChatPeer），轻量号直接用打开的对话 jid。
// 新版 WhatsApp 的私聊编号常是隐私编号（@lid），存了名字的联系人标题又是名字：这时再查一次号码
// （网页号只读 WhatsApp 自己的本地数据，轻量号问后台进程的 lid 映射），查到的结果记一会儿，不每 2 秒都查。
// 只看当前账号、只在窗口看得见并且没锁时看。号码不出主进程，界面只拿到时区和城市名。
const waPage = require('./wa-page');
const { peerZone, customerPhone, fromChatId, fromText } = require('./customer-time');

const EVERY = 2000;
const FOUND_MS = 10 * 60 * 1000; // 查到的号码记 10 分钟
const MISS_MS = 60 * 1000; // 查不到的 1 分钟后再查（可能刚打开、本地数据还没写好）
const MAX_MISS_MS = 5 * 60 * 1000; // 同一证据档位连续未查到指数退避上限 5 分钟
const BACKOFF_THRESHOLD = 3; // 同一证据档位连续 3 次查不到才开始退避
const MIN_PARTIAL_ANCHORS = 2; // 滑动窗口部分命中至少需要 2 条较旧已验证锚点，防 1-2 条短对话误命中
const MAX_PARTIAL_TAIL_MISS = 2; // 滑动窗口部分命中仅允许最新端 1-2 条未命中
const PENDING_PHONE_MIN_MS = 500; // 连续 2 帧晋升 msg:stable 的最小间隔下限，防 pokePending 0ms 重入误晋升
const PENDING_PHONE_TTL_MS = 10 * 1000; // 改备注名导致的单聊 title_mismatch：连续 2 帧稳定在 10 秒内才晋升 msg:stable
const RAW_MSG_ID = /^[0-9A-Za-z_-]{12,64}$/;
const TRUSTED_WHY = /^(?:lid:|msg:|drawer:)/;
const normPendingTitle = (s) => String(s || '').normalize('NFKC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufe0e\ufe0f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// 查过的号码按身份锚点记一会儿，顶栏和 CRM 采集共用。号码只在主进程里用，不写日志
// - 有明确 chat JID（@lid 等）：按「账号|chat|标题」记，弱缓存仅在证据档位跃迁时升级
// - 无前缀对话（chat === ''）：已校验结果绝不按纯标题缓存，严格绑定到具体 msgIds / pair / drawer 锚点，
//   防止同名联系人互切、同名群/个人互切与切对话过渡帧串客；弱缓存（why:'name'/notfound）按证据档位节流 60 秒
const VERIFIED_WHY = /^(?:lid:|msg:|drawer:|group$)/;
const TRANSITIONAL_WHY = /^(?:title_mismatch|mixed_msg_chat|mismatch)$/;
const TRANSIENT_WHY = /^(?:timeout|loading|error(?::.*)?|bad)$/;
const BACKOFF_MISS_WHY = /^(?:|notfound|samename|lid_ambiguous|lite)$/;
const byChat = new Map(); // accId|chat|title -> { digits, why, chat, tier, at, until }
const byMsg = new Map(); // accId|msgId -> { digits, why, chat, title, until }
const byPair = new Map(); // accId|pair:pn:lid|title -> { digits, why, chat, at, until }
const byDrawer = new Map(); // accId|drawer:phone|title -> { digits, why, chat, until }
const weakTitle = new Map(); // accId||title -> { digits, why, chat, msgIds, checkedMsgIds, tier, at, until }
const notFoundState = new Map(); // accId -> { convKey, tier, misses, msgIds, cacheKind, cacheKey }

function cleanMsgIds(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  const seen = new Set();
  for (const id of list) {
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function trimMap(map, limit, now) {
  if (map.size <= limit) return;
  for (const [k, v] of map) {
    if (v && v.until <= now) map.delete(k);
  }
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function resetNotFound(accId) {
  if (!accId) return;
  notFoundState.delete(accId);
  const prefix = `${accId}|`;
  for (const map of [byChat, byPair, weakTitle]) {
    for (const [k, v] of map) {
      if (k.startsWith(prefix) && (!v || !VERIFIED_WHY.test(String(v.why || '')))) map.delete(k);
    }
  }
}

function syncNotFoundState(accId, r, isLiteAcc = false) {
  const st = notFoundState.get(accId);
  if (!st || !r || typeof r !== 'object') return;
  const chat = String(r.chat || '');
  const title = String(r.title || '');
  if (st.convKey !== `${chat}|${title}`) { resetNotFound(accId); return; }
  const tier = isLiteAcc ? '' : tierOf(r, !!chat);
  if (st.tier !== tier) { resetNotFound(accId); return; }
  if (!chat) {
    const msgIds = cleanMsgIds(r.msgIds);
    if (st.msgIds.length && msgIds.length && !msgIds.some((id) => st.msgIds.includes(id))) {
      resetNotFound(accId);
    }
  }
}

function nextMissTtl(accId, r, rawWhy, isLiteAcc, cacheKind, cacheKey) {
  if (!BACKOFF_MISS_WHY.test(rawWhy)) return MISS_MS;
  const chat = String((r && r.chat) || '');
  const title = String((r && r.title) || '');
  const convKey = `${chat}|${title}`;
  const tier = isLiteAcc ? '' : tierOf(r, !!chat);
  const msgIds = chat ? [] : cleanMsgIds(r && r.msgIds).slice(-16);
  const prev = notFoundState.get(accId);
  const sameConv = !!(prev && prev.convKey === convKey && prev.tier === tier
    && (chat || !prev.msgIds.length || !msgIds.length || msgIds.some((id) => prev.msgIds.includes(id))));
  const misses = sameConv ? prev.misses + 1 : 1;
  if (notFoundState.size > 300) notFoundState.clear();
  notFoundState.set(accId, { convKey, tier, misses, msgIds, cacheKind, cacheKey });
  if (misses < BACKOFF_THRESHOLD) return MISS_MS;
  return Math.min(MAX_MISS_MS, MISS_MS * (2 ** (misses - (BACKOFF_THRESHOLD - 1))));
}

function tierOf(r, hasChat) {
  if (!r || typeof r !== 'object') return '';
  const hasDrawer = typeof r.drawerPhone === 'string' && r.drawerPhone ? '1' : '0';
  if (hasChat) return hasDrawer;
  const hasMsg = Array.isArray(r.msgIds) && r.msgIds.length ? '1' : '0';
  const pair = r.pair && r.pair.pn && r.pair.lid ? `${r.pair.pn}:${r.pair.lid}` : '';
  return `${hasMsg}|${pair}|${hasDrawer}`;
}

function getCached(accId, r, isLiteAcc = false, { allowPartial = false, capMissMs = true } = {}) {
  syncNotFoundState(accId, r, isLiteAcc);
  const now = Date.now();
  const chat = String((r && r.chat) || '');
  const title = String((r && r.title) || '');
  const isNegExpired = (hit) => {
    if (hit.until <= now) return true;
    if (capMissMs && !VERIFIED_WHY.test(String(hit.why || ''))) {
      const createdAt = Number.isFinite(hit.at) ? hit.at : (hit.until - MISS_MS);
      if (now - createdAt >= MISS_MS) return true;
    }
    return false;
  };
  if (chat) {
    const hit = byChat.get(`${accId}|${chat}|${title}`);
    if (!hit || isNegExpired(hit)) return null;
    if (VERIFIED_WHY.test(hit.why)) return hit;
    const tier = isLiteAcc ? '' : tierOf(r, true);
    return tier === hit.tier ? hit : null;
  }
  if (r && r.pair && r.pair.pn && r.pair.lid) {
    const hit = byPair.get(`${accId}|pair:${r.pair.pn}:${r.pair.lid}|${title}`);
    return hit && !isNegExpired(hit) ? hit : null;
  }
  const msgIds = cleanMsgIds(r && r.msgIds);
  if (msgIds.length) {
    let common = null;
    let firstMiss = -1;
    let valid = true;
    for (let i = 0; i < msgIds.length; i += 1) {
      const hit = byMsg.get(`${accId}|${msgIds[i]}`);
      if (!hit) {
        if (firstMiss === -1) firstMiss = i;
        continue;
      }
      if (firstMiss !== -1) { valid = false; break; }
      if (hit.until <= now || hit.title !== title || !VERIFIED_WHY.test(hit.why)) { valid = false; break; }
      if (!common) {
        common = hit;
      } else if (common.chat !== hit.chat || common.digits !== hit.digits || common.why !== hit.why) {
        valid = false;
        break;
      }
    }
    if (valid && common) {
      if (firstMiss === -1) return common;
      if (allowPartial && Boolean(normPendingTitle(title))) {
        const hitCount = firstMiss;
        const missCount = msgIds.length - firstMiss;
        if (hitCount >= MIN_PARTIAL_ANCHORS && missCount >= 1 && missCount <= MAX_PARTIAL_TAIL_MISS) {
          return { ...common, verifiedMsgIds: msgIds.slice(0, firstMiss) };
        }
      }
    }
  } else if (r && typeof r.drawerPhone === 'string' && r.drawerPhone) {
    const hit = byDrawer.get(`${accId}|drawer:${r.drawerPhone}|${title}`);
    if (hit && hit.until > now) return hit;
  }
  const wHit = weakTitle.get(`${accId}||${title}`);
  if (!wHit || isNegExpired(wHit)) return null;
  const tier = isLiteAcc ? '' : tierOf(r, false);
  if (tier !== wHit.tier) return null;
  const wMsgIds = Array.isArray(wHit.msgIds) ? wHit.msgIds : [];
  const checkedMsgIds = Array.isArray(wHit.checkedMsgIds) ? wHit.checkedMsgIds : wMsgIds;
  if (msgIds.length && wMsgIds.length) {
    if (!msgIds.some((id) => wMsgIds.includes(id))) return null;
    const wAt = Number.isFinite(wHit.at) ? wHit.at : (wHit.until - MISS_MS);
    if (now - wAt >= MISS_MS) {
      if (msgIds.some((id) => !checkedMsgIds.includes(id))) return null;
    } else {
      const merged = [...wMsgIds];
      for (const id of msgIds) if (!merged.includes(id)) merged.push(id);
      wHit.msgIds = merged.slice(-16);
      const st = notFoundState.get(accId);
      if (st && st.cacheKind === 'weakTitle' && st.cacheKey === `${accId}||${title}`) st.msgIds = wHit.msgIds;
    }
  }
  return wHit;
}

function resolveAnchoredCandidate(accId, title, msgIds, candidate) {
  const nt = normPendingTitle(title);
  const candDigits = candidate && typeof candidate.digits === 'string' && /^[1-9]\d{7,14}$/.test(candidate.digits) ? candidate.digits : '';
  const candChat = candidate && typeof candidate.chat === 'string' && candidate.chat && !/@(?:g\.us|broadcast|newsletter)$/.test(candidate.chat) ? candidate.chat : '';
  if (!nt || !Array.isArray(msgIds) || !msgIds.length || !candDigits || !candChat) return null;
  const cacheNow = Date.now();
  let matched = false;
  for (const m of msgIds) {
    const b = byMsg.get(`${accId}|${m}`);
    if (!b || b.until <= cacheNow || !VERIFIED_WHY.test(b.why)) continue;
    if (b.digits !== candDigits || b.chat !== candChat) return null;
    if (normPendingTitle(b.title) === nt) matched = true;
  }
  return matched ? { digits: candDigits, chat: candChat, why: 'msg:stable' } : null;
}

function putCached(accId, r, digits, why = '', resolvedChat = '', isLiteAcc = false) {
  const rawWhy = String(why || '');
  if (rawWhy === 'name') return;
  if (!digits && (TRANSIENT_WHY.test(rawWhy) || TRANSITIONAL_WHY.test(rawWhy))) return;
  const now = Date.now();
  const chat = String((r && r.chat) || '');
  const title = String((r && r.title) || '');
  const cleanWhy = digits || rawWhy === 'group' ? rawWhy : '';
  const strong = VERIFIED_WHY.test(cleanWhy);
  const rc = typeof resolvedChat === 'string' ? resolvedChat : '';
  if (chat) {
    const key = `${accId}|${chat}|${title}`;
    const existing = byChat.get(key);
    if (existing && existing.until > now && VERIFIED_WHY.test(existing.why) && !strong) return;
    if (strong) notFoundState.delete(accId);
    const ttlMs = strong ? FOUND_MS : nextMissTtl(accId, r, rawWhy, isLiteAcc, 'byChat', key);
    if (byChat.size > 300) byChat.clear();
    byChat.set(key, {
      digits,
      why: cleanWhy,
      chat: rc,
      tier: isLiteAcc ? '' : tierOf(r, true),
      at: now,
      until: now + ttlMs,
    });
    return;
  }
  if (r && r.pair && r.pair.pn && r.pair.lid) {
    const key = `${accId}|pair:${r.pair.pn}:${r.pair.lid}|${title}`;
    if (strong) notFoundState.delete(accId);
    const ttlMs = strong ? FOUND_MS : nextMissTtl(accId, r, rawWhy, isLiteAcc, 'byPair', key);
    if (byPair.size > 200) byPair.clear();
    byPair.set(key, {
      digits,
      why: cleanWhy,
      chat: rc,
      at: now,
      until: now + ttlMs,
    });
    return;
  }
  const msgIds = cleanMsgIds(r && r.msgIds);
  if (strong) {
    notFoundState.delete(accId);
    weakTitle.delete(`${accId}||${title}`);
    if (msgIds.length && cleanWhy !== 'drawer:contact') {
      const rec = { digits, why: cleanWhy, chat: rc, title, until: now + FOUND_MS };
      for (const id of msgIds) {
        byMsg.set(`${accId}|${id}`, rec);
      }
      trimMap(byMsg, 1000, now);
      return;
    }
    if (cleanWhy === 'drawer:contact' && !msgIds.length && r && typeof r.drawerPhone === 'string' && r.drawerPhone) {
      if (byDrawer.size > 200) byDrawer.clear();
      byDrawer.set(`${accId}|drawer:${r.drawerPhone}|${title}`, { digits, why: cleanWhy, chat: rc, until: now + FOUND_MS });
      return;
    }
    return;
  }
  const key = `${accId}||${title}`;
  const ttlMs = nextMissTtl(accId, r, rawWhy, isLiteAcc, 'weakTitle', key);
  if (weakTitle.size > 300) weakTitle.clear();
  weakTitle.set(key, {
    digits,
    why: cleanWhy,
    chat: rc,
    msgIds: [...msgIds],
    checkedMsgIds: [...msgIds],
    tier: isLiteAcc ? '' : tierOf(r, false),
    at: now,
    until: now + ttlMs,
  });
}

// CRM 采集用：网页号打开的对话（readOpenChat 读到的 { chat, title }）是哪个号码。
// 编号里有号码就用编号的；标题本身是号码（没存名字的联系人）用标题；隐私编号（@lid）或新版页面认不出编号时，
// 查一次 WhatsApp 自己的本地数据（lookupPeerPhone）。群、查不到都返回 ''。
// 编号认不出时只能按标题找同名联系人：只有 readOpenChat 断定是和标题那个人的单聊（oneToOne）才找，
// 不然名字一样的群会被当成这个联系人
async function webPeerNumber(wc, accId, r) {
  if (!r || !wc) return '';
  syncNotFoundState(accId, r, false);
  const id = fromChatId(r.chat);
  if (id.group) return '';
  if (id.digits) return id.digits;
  const t = fromText(r.title);
  if (t) return t;
  const msgIds = Array.isArray(r.msgIds)
    ? r.msgIds.filter((x) => typeof x === 'string' && RAW_MSG_ID.test(x)).slice(-8)
    : [];
  if (!r.chat && !r.title && !msgIds.length) return '';
  if (!r.chat && r.oneToOne !== true && !msgIds.length) return '';
  const q = { chat: r.chat || '', title: r.title || '', ...(msgIds.length ? { msgIds } : {}) };
  const hit = getCached(accId, q, false, { allowPartial: false, capMissMs: true });
  if (hit) {
    if (hit.why === 'group') return '';
    return TRUSTED_WHY.test(String(hit.why || '')) && /^\d{7,15}$/.test(String(hit.digits || '')) ? hit.digits : '';
  }
  let digits = '';
  let why = '';
  let chat = '';
  let candidate = null;
  try { ({ digits, why, chat = '', candidate = null } = await waPage.lookupPeerPhone(wc, q)); } catch { digits = ''; why = 'error'; }
  if (String(why || '') === 'title_mismatch' && !digits && msgIds.length && candidate) {
    const anchored = resolveAnchoredCandidate(accId, q.title, msgIds, candidate);
    if (anchored) {
      digits = anchored.digits;
      chat = anchored.chat;
      why = anchored.why;
    }
  }
  const whyStr = String(why || '');
  const trusted = TRUSTED_WHY.test(whyStr);
  if (!trusted || !/^\d{7,15}$/.test(String(digits || ''))) digits = '';
  // 严禁按名字猜号（why === 'name'）：既不采纳也不写入 weakTitle 缓存，防跨客串单或污染后续查询
  if (whyStr !== 'name') {
    putCached(accId, q, digits, trusted || whyStr === 'group' ? whyStr : (whyStr || 'notfound'), chat, false);
  }
  return trusted ? digits : '';
}

function setupPeerClock(ctx) {
  const { findAcc, isLite, views, problems, liteChat, parkedCustomer } = ctx;
  const nowFn = typeof ctx.now === 'function' ? ctx.now : Date.now;
  let last = ''; // 上次发给界面的内容，没变就不发
  let busy = false;
  let pendingPhone = null; // 内存态单帧暂存：{ accId, nt, msgIds, digits, chat, at }，不落盘、不写日志

  function send(accountId, zone) {
    const msg = { accountId, zone };
    const key = JSON.stringify(msg);
    if (key === last) return;
    last = key;
    const sv = ctx.shellView;
    if (sv && !sv.webContents.isDestroyed()) sv.webContents.send('peer:zone', msg);
  }

  // 编号和标题里都没有号码时查一次，结果按“账号|编号|标题”记住。号码只在这里用，不写日志
  const logged = new Set(); // 查不到的原因每个对话只记一次日志（不带号码和名字）
  // 返回 { digits, why, chat }
  async function lookup(acc, r, wc) {
    const none = { digits: '', why: '', chat: '' };
    const liteAcc = isLite(acc);
    syncNotFoundState(acc.id, r, liteAcc);
    const id = fromChatId(r.chat);
    if (id.group || id.digits || fromText(r.title)) { pendingPhone = null; return none; }
    if (!r.chat && !r.title) { pendingPhone = null; return none; }
    const hit = getCached(acc.id, r, liteAcc, { allowPartial: true, capMissMs: false });
    if (hit) {
      pendingPhone = null;
      return {
        digits: hit.digits,
        why: hit.why || '',
        chat: hit.chat || '',
        ...(Array.isArray(hit.verifiedMsgIds) ? { verifiedMsgIds: hit.verifiedMsgIds } : {}),
      };
    }
    let digits = '';
    let why = '';
    let chat = '';
    let stores = [];
    let candidate = null;
    if (liteAcc) {
      try { digits = String((await ctx.liteHost?.peerNumber(acc.id, r.chat)) || ''); } catch { digits = ''; }
      if (!/^\d{7,15}$/.test(digits)) { digits = ''; why = 'lite'; } else why = 'lid:lite';
    } else if (wc) {
      ({ digits, why, chat = '', stores = [], candidate = null } = await waPage.lookupPeerPhone(wc, r));
    }
    const msgIds = Array.isArray(r.msgIds) ? r.msgIds.filter((x) => typeof x === 'string' && x) : [];
    const nt = normPendingTitle(r.title);
    const candDigits = candidate && typeof candidate.digits === 'string' && /^[1-9]\d{7,14}$/.test(candidate.digits) ? candidate.digits : '';
    const candChat = candidate && typeof candidate.chat === 'string' && candidate.chat && !/@(?:g\.us|broadcast|newsletter)$/.test(candidate.chat) ? candidate.chat : '';
    if (!liteAcc && why === 'title_mismatch' && !digits && nt && msgIds.length && candDigits && candChat) {
      const now = nowFn();
      const anchored = !!resolveAnchoredCandidate(acc.id, r.title, msgIds, candidate);
      const prev = pendingPhone;
      const hasSharedMsg = !!prev && prev.msgIds.some((m) => msgIds.includes(m));
      const sameCandidate = !!(prev && prev.accId === acc.id && prev.nt === nt && hasSharedMsg && prev.digits === candDigits && prev.chat === candChat);
      const elapsed = prev ? now - prev.at : -1;
      if (anchored || (sameCandidate && elapsed >= PENDING_PHONE_MIN_MS && elapsed <= PENDING_PHONE_TTL_MS)) {
        digits = candDigits;
        chat = candChat;
        why = 'msg:stable';
        pendingPhone = null;
      } else if (!(sameCandidate && elapsed >= 0 && elapsed < PENDING_PHONE_MIN_MS)) {
        pendingPhone = { accId: acc.id, nt, msgIds: [...msgIds], digits: candDigits, chat: candChat, at: now };
      }
    } else {
      pendingPhone = null;
    }
    putCached(acc.id, r, digits, why, chat, liteAcc);
    const key = `${acc.id}|${r.chat}|${r.title}`;
    const kind = /@lid$/.test(r.chat) ? 'lid' : r.chat ? 'other' : 'none';
    if (!digits && why !== 'group' && !logged.has(key)) {
      logged.add(key);
      if (logged.size > 300) logged.clear();
      console.log(`顶栏客户时间：认不出号码（编号 ${kind}，${why}${stores.length ? `，库表 ${stores.join(',')}` : ''}）`);
    }
    return { digits, why: digits || why === 'group' ? why : '', chat };
  }

  async function read(acc) {
    if (isLite(acc)) {
      pendingPhone = null;
      const lc = liteChat(acc.id);
      if (!lc.jid) { resetNotFound(acc.id); return null; }
      const r = { chat: lc.jid, title: lc.view && lc.view.jid === lc.jid ? lc.view.title || '' : '' };
      const l = await lookup(acc, r, null);
      return { ...r, lookedUp: l.digits, why: l.why };
    }
    const view = views.get(acc.id);
    if (!view || view.webContents.isDestroyed()) { pendingPhone = null; resetNotFound(acc.id); return null; }
    const r = await waPage.readChatPeer(view.webContents);
    if (!r) { pendingPhone = null; resetNotFound(acc.id); return null; }
    const l = await lookup(acc, r, view.webContents);
    return {
      ...r,
      ...(Array.isArray(l.verifiedMsgIds) ? { msgIds: l.verifiedMsgIds } : {}),
      chat: r.chat || l.chat || '',
      lookedUp: l.digits,
      why: l.why,
    };
  }

  let pokePending = false;
  let readGen = 0; // 单调递增代次：切聊/切号 poke 时推进，丢弃迟到的旧 tick 回包
  async function tick() {
    if (busy) { pokePending = true; return; }
    if (ctx.page !== 'account' || ctx.locked || !ctx.win || (typeof ctx.win.isDestroyed === 'function' && ctx.win.isDestroyed()) || !ctx.win.isVisible() || ctx.win.isMinimized()) return;
    const acc = findAcc(ctx.activeId);
    if (!acc || problems.has(acc.id)) { pendingPhone = null; if (acc) resetNotFound(acc.id); else if (ctx.activeId) resetNotFound(ctx.activeId); return; }
    busy = true;
    pokePending = false;
    const gen = ++readGen;
    try {
      const r = await read(acc);
      if (gen !== readGen || acc.id !== ctx.activeId) { pendingPhone = null; return; }
      // 客户资料卡（crm/customer-ipc.js）：当前对话和查到的号码，由它按规则认号码
      if (typeof ctx.onPeer === 'function') {
        const peerMsgIds = r && Array.isArray(r.msgIds) ? r.msgIds.filter((x) => typeof x === 'string' && RAW_MSG_ID.test(x)).slice(-8) : [];
        try {
          ctx.onPeer(acc.id, r ? {
            chat: r.chat || '',
            title: r.title || '',
            digits: r.lookedUp || '',
            why: r.why || '',
            ...(peerMsgIds.length ? { msgIds: peerMsgIds } : {}),
          } : null);
        } catch (e) { console.warn(`客户资料卡：${e && e.message}`); }
      }
      if (!r) { send(acc.id, null); return; }
      const customers = ctx.customerStore ? ctx.customerStore.list().filter((c) => !parkedCustomer(c)) : [];
      send(acc.id, peerZone({ chat: r.chat, title: r.title, lookedUp: r.lookedUp, customerPhone: customerPhone(customers, acc.id, r.title) }));
    } catch {
      // 读不到就保持上次的结果，下一轮再看
    } finally {
      busy = false;
      if (pokePending) {
        pokePending = false;
        setTimeout(() => tick(), 0);
      }
    }
  }

  // 每半秒看一下换没换号：换了马上读，没换就 2 秒读一次
  let readAt = 0;
  let readFor = '';
  const poke = (accId) => {
    if (accId && accId !== ctx.activeId) return;
    readGen += 1; // 立即使在途旧读失效，防切聊/切号后旧回包倒推覆盖
    readAt = Date.now();
    readFor = ctx.activeId;
    tick();
  };
  const timer = setInterval(() => {
    const now = Date.now();
    if (ctx.activeId === readFor && now - readAt < EVERY) return;
    readAt = now;
    readFor = ctx.activeId;
    tick();
  }, 500);
  const reset = () => {
    last = '';
    pendingPhone = null;
    logged.clear();
    byChat.clear();
    byMsg.clear();
    byPair.clear();
    byDrawer.clear();
    weakTitle.clear();
    notFoundState.clear();
  };
  return { tick, poke, reset, stop: () => { clearInterval(timer); pendingPhone = null; pokePending = false; } };
}

module.exports = { setupPeerClock, webPeerNumber };
