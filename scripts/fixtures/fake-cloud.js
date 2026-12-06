// 自检用的假来财：照 #209 的「Desktop ↔ cloud contract」回答 /api/device/ai/chat、ai/transcribe、ai/status。
// 只在内存里，不发任何真实请求。用法：
//   const cloud = fakeCloud();                     // cloud.session.fetch 交给 Translator 的 fetch
//   new Translator({ dir, fetch: (u, o) => cloud.session.fetch(u, o), cloud: cloud.login })
//   cloud.calls：每次请求 { route, url, opt, body }；cloud.next(...)：下几次请求怎么回答
// 请求不合约定（没带令牌、v 不是 1、messages 不对、音频太大……）就按约定回 400 / 401 / 426，自检会因此失败。
const SERVER = 'https://cloud.example';
const TOKEN = 'device-token-123';
const json = (status, body, headers = {}) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

function checkReplyV2(b) {
  if (b.purpose !== 'reply') return 'purpose';
  if (b.messages !== undefined || b.mt_messages !== undefined || b.deepl !== undefined) return 'reply_v2_extra';
  if (b.temperature !== undefined && !(Number.isFinite(b.temperature) && b.temperature >= 0 && b.temperature <= 1.5)) return 'temperature';
  if (b.max_tokens !== undefined && !(Number.isInteger(b.max_tokens) && b.max_tokens >= 16 && b.max_tokens <= 8192)) return 'max_tokens';
  if (b.model !== undefined && (typeof b.model !== 'string' || b.model.length > 120)) return 'model';
  const c = b.replyCtx;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'replyCtx';
  for (const k of ['chat', 'last', 'talk']) {
    if (!Array.isArray(c[k]) || c[k].some((x) => typeof x !== 'string')) return `replyCtx.${k}`;
  }
  if (c.customer !== undefined && typeof c.customer !== 'string') return 'replyCtx.customer';
  if (typeof c.ask !== 'string' || typeof c.target !== 'string') return 'replyCtx.fields';
  if (typeof c.today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.today)) return 'replyCtx.today';
  return '';
}
function checkSuggestV2(b) {
  if (b.purpose !== 'suggest') return 'purpose';
  if (b.messages !== undefined || b.mt_messages !== undefined || b.deepl !== undefined || b.replyCtx !== undefined) return 'suggest_v2_extra';
  if (b.temperature !== undefined && !(Number.isFinite(b.temperature) && b.temperature >= 0 && b.temperature <= 1.5)) return 'temperature';
  if (b.max_tokens !== undefined && !(Number.isInteger(b.max_tokens) && b.max_tokens >= 16 && b.max_tokens <= 8192)) return 'max_tokens';
  const c = b.suggestCtx;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'suggestCtx';
  if (typeof c.target !== 'string' || !c.target.trim()) return 'suggestCtx.target';
  if (typeof c.today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.today)) return 'suggestCtx.today';
  if (!Array.isArray(c.chat) || !c.chat.length || c.chat.length > 8) return 'suggestCtx.chat';
  for (const item of c.chat) {
    if (!item || typeof item !== 'object' || !['in', 'out'].includes(item.who) || typeof item.text !== 'string' || !item.text.trim()) return 'suggestCtx.chat_item';
  }
  if (Buffer.byteLength(JSON.stringify(c.chat), 'utf8') > 8192) return 'suggestCtx.chat_size';
  return '';
}
function checkChat(b) {
  if (b.v === 2) return b.purpose === 'suggest' ? checkSuggestV2(b) : checkReplyV2(b);
  const roles = ['system', 'user', 'assistant'];
  if (!Array.isArray(b.messages) || b.messages.length < 1 || b.messages.length > 4) return 'messages';
  let total = 0;
  for (const m of b.messages) {
    if (!m || !roles.includes(m.role) || typeof m.content !== 'string') return 'message';
    total += m.content.length;
  }
  if (total > 24000) return 'too_long';
  if (b.temperature !== undefined && !(Number.isFinite(b.temperature) && b.temperature >= 0 && b.temperature <= 1.5)) return 'temperature';
  if (b.max_tokens !== undefined && !(Number.isInteger(b.max_tokens) && b.max_tokens >= 16 && b.max_tokens <= 8192)) return 'max_tokens';
  if (b.purpose !== undefined && !['translate', 'fix', 'test', 'voice', 'todo', 'reply'].includes(b.purpose)) return 'purpose';
  // 1.0.18 起：todo（「待回复」的待跟进分析）只带 messages，不带混元、DeepL 的写法
  if ((b.purpose === 'todo' || b.purpose === 'reply') && (b.mt_messages !== undefined || b.deepl !== undefined)) return 'todo_extra';
  // 1.0.14 起：voice（语音转出来的文字）、queued_ms（自动翻译排队等了多久，只做统计）
  if (b.queued_ms !== undefined && !(Number.isInteger(b.queued_ms) && b.queued_ms >= 0 && b.queued_ms <= 3600000)) return 'queued_ms';
  // 1.0.13 起：给混元翻译模型的 mt_messages（一条 user 消息）、给 DeepL 的 deepl
  if (b.mt_messages !== undefined) {
    const m = b.mt_messages;
    if (!Array.isArray(m) || m.length !== 1 || !m[0] || m[0].role !== 'user' || typeof m[0].content !== 'string' || !m[0].content || m[0].content.length > 24000) return 'mt_messages';
  }
  if (b.deepl !== undefined) {
    const d = b.deepl;
    if (!d || typeof d !== 'object' || typeof d.text !== 'string' || !d.text || d.text.length > 24000) return 'deepl';
    if (typeof d.target_lang !== 'string' || !/^[A-Z]{2}(-[A-Z]{2,4})?$/.test(d.target_lang)) return 'deepl_target';
    if (d.source_lang !== undefined && !(typeof d.source_lang === 'string' && /^[A-Z]{2}$/.test(d.source_lang))) return 'deepl_source';
    if (d.context !== undefined && !(typeof d.context === 'string' && d.context.length <= 24000)) return 'deepl_context';
  }
  return '';
}
function checkAudio(b) {
  if (typeof b.audio !== 'string' || !b.audio || b.audio.length > 1.4 * 1024 * 1024) return 'audio';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b.audio)) return 'base64';
  if (!Number.isFinite(b.seconds) || b.seconds <= 0 || b.seconds > 30) return 'seconds';
  return '';
}
function checkExtract(b) {
  if (!['create', 'fill', 'watch'].includes(b.mode)) return 'mode';
  if (!Array.isArray(b.chat) || !b.chat.length || b.chat.length > 40) return 'chat';
  for (const item of b.chat) {
    if (!item || typeof item !== 'object' || !['in', 'out'].includes(item.who) || typeof item.text !== 'string' || !item.text.trim()) return 'chat_item';
  }
  return '';
}
function extractMockAnswer(body) {
  const inTexts = (body.chat || []).filter((m) => m.who === 'in').map((m) => m.text);
  const joined = inTexts.join('\n');
  const emailMatch = joined.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const addrMatch = joined.match(/(?:address|ship to|deliver to)\s*[:：]?\s*([^\n]{6,120})/i);
  if (body.mode === 'watch') {
    const fields = {};
    if (emailMatch) fields.email = emailMatch[0];
    if (addrMatch) fields.address = addrMatch[1].trim();
    if (!Object.keys(fields).length) return json(200, { ok: true, skipped: true, fields: {} });
    return json(200, { ok: true, source: 'local', fields });
  }
  const fields = {
    name: 'Weber Hair Studio',
    contact: 'Anna Weber',
    email: emailMatch ? emailMatch[0] : 'anna@weber-studio.example',
    country: '德国',
    payment_method: 'PayPal',
    product_type: '假发',
  };
  if (addrMatch) fields.address = addrMatch[1].trim();
  return json(200, { ok: true, source: 'ai', fields });
}

const SERVICES = [
  { provider: '智谱', model: 'glm-4-flash', roles: ['默认'], key: true, state: 'ok', ms: 812 },
  { provider: 'DeepL', model: '', roles: ['纠错'], key: true, state: 'bad_key' },
  { provider: '腾讯混元', model: 'hy-mt2-plus', roles: ['备用'], key: false, state: 'no_key' },
];
// 默认回答：翻译回 Hola，转写回「第 n 段」，状态是开通了、没超额
function defaultAnswer(route, body, n) {
  if (route === 'ai/chat' && body && body.v === 2 && body.purpose === 'suggest') {
    return json(200, { ok: true, text: 'Sure, let me check that for you right away.', usage: { input_tokens: 18, output_tokens: 10 } });
  }
  if (route === 'ai/chat') return json(200, { ok: true, text: 'Hola', usage: { input_tokens: 12, output_tokens: 3 } });
  if (route === 'ai/transcribe') return json(200, { ok: true, text: `第${n}段` });
  // 1.0.14 起：带 check: true 时多回 services（每个选用的翻译服务试翻一句的结果）
  if (route === 'ai/status' && body && body.check === true) return json(200, { ok: true, ready: true, over_budget: false, services: SERVICES });
  if (route === 'ai/status') return json(200, { ok: true, ready: true, over_budget: false });
  if (route === 'customers/extract') return extractMockAnswer(body);
  return json(404, { ok: false, error: 'not_found' });
}

function fakeCloud({ token = TOKEN, server = SERVER } = {}) {
  const st = {
    loggedIn: true, calls: [], plan: [], n: { 'ai/chat': 0, 'ai/transcribe': 0, 'ai/status': 0, 'payments/recent': 0, 'customers/extract': 0 },
    paymentsCursor: 'v1:1700000000000:init',
    paymentsSeq: 0,
    paymentsQueue: [],
    coldStartPayments: [],
  };
  const answerPayments = async (url, opt, since) => {
    const authHeader = (opt.headers && (opt.headers.Authorization || opt.headers.authorization)) || '';
    if (authHeader !== `Bearer ${token}`) return json(401, { ok: false, error: 'login_required' });
    st.n['payments/recent'] = (st.n['payments/recent'] || 0) + 1;
    let p = st.plan.length ? st.plan.shift() : null;
    if (typeof p === 'function') p = await p({ route: 'payments/recent', url, opt, since });
    if (p === 'net') throw new Error('net::ERR_CONNECTION_REFUSED');
    if (p === 'hang') return new Promise((_res, rej) => opt.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    if (p && p.delay) await new Promise((r, rej) => { const t = setTimeout(r, p.delay); opt.signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }); });
    if (p && !p.ok) {
      if (p.body !== undefined) return { status: p.status || 200, body: typeof p.body === 'string' ? p.body : JSON.stringify(p.body), headers: { 'content-type': 'application/json', ...(p.headers || {}) } };
      return json(p.status, { ok: false, error: p.error || 'x', ...(p.extra || {}) }, p.headers);
    }
    if (!since) {
      return json(200, { ok: true, cursor: st.paymentsCursor, payments: st.coldStartPayments.slice() });
    }
    const items = st.paymentsQueue.splice(0, st.paymentsQueue.length);
    if (items.length) {
      st.paymentsSeq += 1;
      const last = items[items.length - 1];
      st.paymentsCursor = `v1:${1700000000000 + st.paymentsSeq * 1000}:${(last && last.id) || st.paymentsSeq}`;
    }
    return json(200, { ok: true, cursor: st.paymentsCursor, payments: items });
  };
  // plan 里的一项：'net'（连不上）| 'hang'（不回答，等取消）| { status, body?, error?, headers?, delay? } | (req) => 上面那些
  const answer = async (route, body, opt) => {
    const max = { 'ai/chat': 64 * 1024, 'ai/transcribe': 1.5 * 1024 * 1024, 'ai/status': 4 * 1024, 'customers/extract': 64 * 1024 }[route] || 0;
    if (opt.headers.Authorization !== `Bearer ${token}`) return json(401, { ok: false, error: 'login_required' });
    if (String(opt.body).length > max) return json(413, { ok: false, error: 'too_large' });
    const okVer = body && (body.v === 1 || (route === 'ai/chat' && body.v === 2 && (body.purpose === 'reply' || body.purpose === 'suggest')));
    if (!okVer) return json(426, { ok: false, error: 'old_version' });
    const bad = route === 'ai/chat' ? checkChat(body) : route === 'ai/transcribe' ? checkAudio(body) : route === 'customers/extract' ? checkExtract(body) : route === 'ai/status' && body.check !== undefined && body.check !== true ? 'check' : '';
    if (bad) return json(400, { ok: false, error: 'bad_input', why: bad });
    st.n[route] = (st.n[route] || 0) + 1;
    let p = st.plan.length ? st.plan.shift() : null;
    if (typeof p === 'function') p = p({ route, body, opt });
    if (p === 'net') throw new Error('net::ERR_CONNECTION_REFUSED');
    if (p === 'hang') return new Promise((_res, rej) => opt.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    if (!p) return defaultAnswer(route, body, st.n[route]);
    if (p.delay) await new Promise((r, rej) => { const t = setTimeout(r, p.delay); opt.signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }); });
    if (p.ok) return defaultAnswer(route, body, st.n[route]);
    if (p.body !== undefined) return { status: p.status || 200, body: typeof p.body === 'string' ? p.body : JSON.stringify(p.body), headers: { 'content-type': 'application/json', ...(p.headers || {}) } };
    return json(p.status, { ok: false, error: p.error || 'x', ...(p.extra || {}) }, p.headers);
  };
  const session = {
    async fetch(url, opt) {
      const u = new URL(url);
      const route = u.pathname.replace(/^\/api\/device\//, '');
      if (route === 'payments/recent') {
        const since = u.searchParams.get('since');
        const call = { route, url, opt, body: null, since };
        st.calls.push(call);
        if (opt.method !== 'GET' || opt.redirect !== 'error' || u.origin !== server) {
          throw new Error(`fake cloud: bad request ${opt.method} ${url} redirect=${opt.redirect}`);
        }
        const r = await answerPayments(url, opt, since);
        const hd = Object.fromEntries(Object.entries(r.headers || {}).map(([k, v]) => [String(k).toLowerCase(), v]));
        return { ok: r.status >= 200 && r.status < 300, status: r.status, body: null, headers: { get: (k) => hd[String(k).toLowerCase()] ?? null }, text: async () => r.body };
      }
      let body = null;
      try { body = JSON.parse(opt.body); } catch { body = null; }
      const call = { route, url, opt, body };
      st.calls.push(call);
      if (opt.method !== 'POST' || opt.redirect !== 'error' || opt.headers['Content-Type'] !== 'application/json' || u.origin !== server) {
        throw new Error(`fake cloud: bad request ${opt.method} ${url} redirect=${opt.redirect}`);
      }
      const r = await answer(route, body, opt);
      const hd = r.headers || {};
      return { ok: r.status >= 200 && r.status < 300, status: r.status, body: null, headers: { get: (k) => hd[String(k).toLowerCase()] ?? null }, text: async () => r.body };
    },
  };
  return {
    session,
    get calls() { return st.calls; },
    reset() {
      st.calls.length = 0;
      st.plan.length = 0;
      st.paymentsQueue.length = 0;
      st.coldStartPayments.length = 0;
      st.paymentsCursor = 'v1:1700000000000:init';
      st.paymentsSeq = 0;
    },
    next(...plan) { st.plan.push(...plan); },
    pushPayments(...items) { st.paymentsQueue.push(...items); },
    setColdStartPayments(items) { st.coldStartPayments = Array.isArray(items) ? items.slice() : []; },
    setPaymentsCursor(cursor) { st.paymentsCursor = cursor; },
    logout() { st.loggedIn = false; },
    loginAgain() { st.loggedIn = true; },
    // Translator 的 deps.cloud
    login: () => (st.loggedIn ? { server, token } : null),
    server,
    token,
  };
}

module.exports = { fakeCloud, SERVER, TOKEN, SERVICES };
