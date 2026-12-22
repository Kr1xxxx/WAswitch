// 「AI 回复」v2 结构化上下文组装与单行 JSON 响应解析（纯函数）。
// 请求走团队服务 ai/chat（v: 2, purpose: 'reply', temperature: 0.4, max_tokens: 900, replyCtx，见 translate.js 的 reply()）。
// 业务系统提示词由云端服务端托管，客户端仅负责组装脱敏转义后的结构化上下文并解析模型返回的 JSON：
// 支持纯中文说明/反问/拒答（say）、直接回复（reply + zh）以及说明+回复混合（say + reply + zh）。
const REPLY_PROTOCOL = 2;
const REPLY_TEMP = 0.4;
const REPLY_MAX_TOKENS = 900;
const MSGS = 20; // 默认读最近几条；AI 回复页上可以选 10 / 20 / 40（limit）
const MSGS_MAX = 40;
const ITEM_CHARS = 500;
const CHAT_CHARS = 5000;
const NOTE_CHARS = 1000;
const CUSTOMER_MAX_CHARS = NOTE_CHARS; // 适配云端 customerMaxChars: 1000
const LAST_MAX = 5; // last 最多几条
const OUT_MAX = 4000;
const DRAFT_CHARS = 4000; // 历史草稿上限
const ASK_CHARS = 1000; // 业务员本轮输入上限
const TALK_TEXT = 1000; // talk 里业务员话语与 AI 中文说明每句上限
const TALK_TURNS = 40; // talk 最多几条（最多 20 轮，超长按轮从最旧裁剪）
const TARGET_CHARS = 20;
const CONTENT_MAX = 20000; // replyCtx 字符串合计上限（为云端系统提示词和标签留足余量）
// 发给服务器的整个 JSON 请求体严格不超过 63 KB（与 translate.js 的 CLOUD_BODY_MAX 一致）
const BODY_MAX = 64 * 1024 - 1024;

// 资料里的 <chat>、</talk> 等标签（不分大小写、带空格的也算）拆开：资料里写的关不掉也开不了标签
const TAGS = 'chat|last|customer|talk|prices|draft|ask';
const esc = (t) => String(t).replace(new RegExp(`<(\\s*\\/?\\s*(?:${TAGS})\\b)`, 'gi'), '＜$1');
// 客户资料专用转义：将所有 < 转为全角 ＜（1:1 等长），防止 </customer>、<script>、< / customer > 等任意标签注入，且裁剪不破坏转义
const escCustomer = (t) => esc(String(t || '').replace(/</g, '＜'));
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const normKey = (t) => oneLine(t).toLowerCase();
// 剥离控制字符与 BiDi 双向覆盖符，防隐藏字符注入或视觉欺骗
// eslint-disable-next-line no-control-regex
const CTRL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const EMAIL_PII_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_PII_RE = /(?<!\d)(?:\+?\d[\d\s().-]{6,18}\d)(?!\d)/g;
const ISO_DATE_RE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/;

function redactPii(text) {
  return String(text || '')
    .replace(EMAIL_PII_RE, '[已隐藏邮箱]')
    .replace(PHONE_PII_RE, (m) => {
      const trimmed = m.trim();
      if (ISO_DATE_RE.test(trimmed)) return m;
      const digits = trimmed.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15 ? '[已隐藏号码]' : m;
    });
}

function cleanSummaryField(v, { redact = false } = {}) {
  if (typeof v !== 'string') return '';
  let s = v.replace(CTRL_BIDI_RE, ' ');
  if (redact) s = redactPii(s);
  return oneLine(s).replace(/；/g, '，');
}

function safeSlice(s, maxLen) {
  const str = String(s || '');
  if (str.length <= maxLen) return str;
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  }
  return str.slice(0, end);
}

// 严格白名单构造已识别来财 CRM 客户资料摘要，并与本地备注去重合并。
// 严禁读取 phone、additional_phones、email、payment_email、address 或任何非白名单字段。
// 未传入有效 CRM 客户对象时，仅沿用原有本地 note（空则返回 ''）。
function formatCustomerSummary(crmCustomer, localNote = '') {
  const cleanStr = (v) => cleanSummaryField(v);
  const cleanFree = (v) => cleanSummaryField(v, { redact: true });
  const local = cleanFree(localNote);
  if (!crmCustomer || typeof crmCustomer !== 'object' || Array.isArray(crmCustomer)) {
    return local ? safeSlice(escCustomer(local), CUSTOMER_MAX_CHARS) : '';
  }

  const name = cleanFree(crmCustomer.name);
  const contactRaw = cleanFree(crmCustomer.contact);
  const contact = contactRaw && normKey(contactRaw) !== normKey(name) ? contactRaw : '';
  const country = cleanStr(crmCustomer.country);
  const level = cleanStr(crmCustomer.level);
  const stage = cleanStr(crmCustomer.stage);
  const productType = cleanStr(crmCustomer.product_type);
  const paymentMethod = cleanStr(crmCustomer.payment_method);

  const tagSeen = new Set();
  const tags = [];
  const rawTags = Array.isArray(crmCustomer.tags)
    ? crmCustomer.tags
    : (typeof crmCustomer.tags === 'string' ? crmCustomer.tags.split(/[,，、;\n]/) : []);
  for (const item of rawTags) {
    const t = cleanFree(item);
    if (!t) continue;
    const k = t.toLowerCase();
    if (tagSeen.has(k)) continue;
    tagSeen.add(k);
    tags.push(t);
  }

  const pinNote = crmCustomer.card && typeof crmCustomer.card === 'object' && !Array.isArray(crmCustomer.card)
    ? cleanFree(crmCustomer.card.pin_note)
    : '';
  const crmNote = cleanFree(crmCustomer.note);
  const noteSeen = new Set();
  const notes = [];
  for (const candidate of [pinNote, crmNote, local]) {
    if (!candidate) continue;
    const k = normKey(candidate);
    if (noteSeen.has(k)) continue;
    noteSeen.add(k);
    notes.push(candidate);
  }

  const parts = [];
  if (name) parts.push(`客户：${name}`);
  if (contact) parts.push(`联系人：${contact}`);
  if (country) parts.push(`国家：${country}`);
  if (level) parts.push(`等级：${level}`);
  if (stage) parts.push(`阶段：${stage}`);
  if (productType) parts.push(`产品类型：${productType}`);
  if (paymentMethod) parts.push(`常用付款方式：${paymentMethod}`);
  if (tags.length) parts.push(`标签：${tags.join('、')}`);
  if (notes.length) parts.push(`备注：${notes.join('；')}`);

  if (!parts.length) return '';
  return safeSlice(escCustomer(parts.join('；')), CUSTOMER_MAX_CHARS);
}
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

// 提取单条消息的有效毫秒时间戳（兼容 at 毫秒、t.at 毫秒、ts 秒）；无有效时间戳返回 0
function msgTimeMs(m) {
  if (!m || typeof m !== 'object') return 0;
  if (Number.isFinite(m.at) && m.at > 0) return m.at;
  if (m.t && Number.isFinite(m.t.at) && m.t.at > 0) return m.t.at;
  if (Number.isFinite(m.ts) && m.ts > 0) return m.ts > 1e12 ? m.ts : m.ts * 1000;
  return 0;
}

// 轻量日期/时间间隔标记（避免使用中点，方便模型感知是几分钟前还是几天前的聊天）
function timeMarker(at, prevAt) {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const dateStr = ymd(d);
  const timeStr = hm(d);
  if (!prevAt) return `[${dateStr} ${timeStr}]`;
  const prev = new Date(prevAt);
  const diff = at - prevAt;
  if (diff < 0) return `[${dateStr} ${timeStr}]`;
  if (dateStr !== ymd(prev)) {
    if (diff >= 24 * 3600 * 1000) {
      const days = Math.floor(diff / (24 * 3600 * 1000));
      return `[间隔 ${days} 天 ${dateStr} ${timeStr}]`;
    }
    if (diff >= 3600 * 1000) {
      const hours = Math.round(diff / (3600 * 1000));
      return `[间隔 ${hours} 小时 ${dateStr} ${timeStr}]`;
    }
    return `[${dateStr} ${timeStr}]`;
  }
  if (diff >= 3600 * 1000) {
    const hours = Math.floor(diff / (3600 * 1000));
    return `[间隔 ${hours} 小时 ${timeStr}]`;
  }
  return '';
}

// 对话（[{ out, text, at? }]，从旧到新）-> 每条一行，带时间戳时插入轻量日期/间隔行。
// 只留最近 limit 条（默认 20，最多 40），每条最多 500 字，合计最多 limit × 250 字（从最新往前取）。
function chatLines(msgs, limit = MSGS) {
  const n = Math.min(MSGS_MAX, Math.max(1, Number(limit) | 0 || MSGS));
  const cap = CHAT_CHARS / MSGS * n;
  const picked = [];
  let total = 0;
  for (const m of (Array.isArray(msgs) ? msgs : []).slice(-n).reverse()) {
    if (!m || typeof m.text !== 'string') continue;
    const t = esc(oneLine(m.text).slice(0, ITEM_CHARS));
    if (!t) continue;
    if (total + t.length > cap) break;
    total += t.length;
    picked.unshift({ out: !!m.out, text: t, at: msgTimeMs(m) });
  }
  const out = [];
  let prevAt = 0;
  for (const item of picked) {
    if (item.at) {
      const mark = timeMarker(item.at, prevAt);
      if (mark) out.push(mark);
      prevAt = item.at;
    }
    out.push(`${item.out ? '我' : '客户'}：${item.text}`);
  }
  return out;
}

// 客户在我最后一条之后发的原文（从旧到新，最多 5 条，每条压成一行、最多 500 字）；最后一条是我发的就是空的。
// replyCtx.last（lastLines）和 AI 回复页展示的客户原话（translate-ipc.js 的 aiCtx.last）共用同一规则。
function lastTexts(msgs) {
  const list = (Array.isArray(msgs) ? msgs : []).filter((m) => m && typeof m.text === 'string' && oneLine(m.text));
  const out = [];
  for (let i = list.length - 1; i >= 0 && !list[i].out && out.length < LAST_MAX; i--) out.unshift(oneLine(list[i].text).slice(0, ITEM_CHARS));
  return out;
}
const lastLines = (msgs) => lastTexts(msgs).map((t) => `客户：${esc(t)}`);

// 业务员改过的草稿：AI 上次看到的原文（before）和改后的（after）-> 「A」改成「B」；加了「B」；删了「A」，用 ；连起来。
// 压成一行后一样返回 ''；改动太多、太长、太散（超过 5 处、超过 maxChars 字、超过 1500 个词、一半以上的词变了）返回「多处」。
const EDIT_ITEMS = 5;
const EDIT_SIDE = 40;
const EDIT_TOKENS = 1500;
const EDIT_WIDEN = 12;
const EDIT_MANY = '多处';
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
const wordish = (c) => !!c && !/\s/.test(c) && !CJK_RE.test(c);
let segmenter = null;
const words = (t) => {
  if (!segmenter) segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const toks = [];
  const offs = [];
  for (const x of segmenter.segment(t)) { toks.push(x.segment); offs.push(x.index); }
  offs.push(t.length);
  return { toks, offs };
};
const capSide = (t) => (t.length > EDIT_SIDE ? `${safeSlice(t, EDIT_SIDE - 1)}…` : t);

function draftEdits(before, after, maxChars = 160) {
  const a = oneLine(before);
  const b = oneLine(after);
  if (a === b) return '';
  const A = words(a);
  const B = words(b);
  const n = A.toks.length;
  const m = B.toks.length;
  if (n > EDIT_TOKENS || m > EDIT_TOKENS) return EDIT_MANY;
  // 先去掉相同的头尾，中间做 LCS
  let p = 0;
  while (p < n && p < m && A.toks[p] === B.toks[p]) p++;
  let q = 0;
  while (q < n - p && q < m - p && A.toks[n - 1 - q] === B.toks[m - 1 - q]) q++;
  const an = n - p - q;
  const bn = m - p - q;
  const w = bn + 1;
  const dp = new Uint16Array((an + 1) * w); // dp[i][j] = a[p+i..] 和 b[p+j..] 的 LCS 长度
  for (let i = an - 1; i >= 0; i--) {
    for (let j = bn - 1; j >= 0; j--) {
      dp[i * w + j] = A.toks[p + i] === B.toks[p + j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const same = p + q + dp[0];
  if ((n - same) + (m - same) > (n + m) / 2) return EDIT_MANY;
  // 走一遍对齐，连续不同的词合成一段；两段之间只隔着空白的也合起来
  const hunks = [];
  let i = 0;
  let j = 0;
  let cur = null;
  while (i < an || j < bn) {
    if (i < an && j < bn && A.toks[p + i] === B.toks[p + j]) {
      if (cur && !/^\s*$/.test(A.toks[p + i])) { hunks.push(cur); cur = null; }
      i++; j++;
      continue;
    }
    if (!cur) cur = { a0: p + i, a1: p + i, b0: p + j, b1: p + j };
    if (i < an && (j >= bn || dp[(i + 1) * w + j] >= dp[i * w + j + 1])) i++;
    else j++;
    cur.a1 = p + i;
    cur.b1 = p + j;
  }
  if (cur) hunks.push(cur);
  // 词号 -> 字的位置；收掉两边相同的空白，再往两边扩到整个词（数字、价格、单位），最多 12 个字
  const spans = [];
  for (const h of hunks) {
    let as = A.offs[h.a0];
    let ae = A.offs[h.a1];
    let bs = B.offs[h.b0];
    let be = B.offs[h.b1];
    while (as < ae && bs < be && a[as] === b[bs] && /\s/.test(a[as])) { as++; bs++; }
    while (as < ae && bs < be && a[ae - 1] === b[be - 1] && /\s/.test(a[ae - 1])) { ae--; be--; }
    // 改动本身以空白开头（或结尾）的一边，不和旁边的词连着，那一头不扩
    const edge = (t, s0, s1, at) => s0 === s1 || !/\s/.test(t[at]);
    const gluedL = edge(a, as, ae, as) && edge(b, bs, be, bs);
    const gluedR = edge(a, as, ae, ae - 1) && edge(b, bs, be, be - 1);
    let k = 0;
    while (gluedL && k < EDIT_WIDEN && as - k > 0 && bs - k > 0 && a[as - k - 1] === b[bs - k - 1] && wordish(a[as - k - 1])) k++;
    while (k > 0 && /[([{"'“‘]/.test(a[as - k])) k--;
    if (k > 0 && /[\uDC00-\uDFFF]/.test(a[as - k])) k--; // 不从半个 emoji 开始
    as -= k; bs -= k;
    k = 0;
    while (gluedR && k < EDIT_WIDEN && ae + k < a.length && be + k < b.length && a[ae + k] === b[be + k] && wordish(a[ae + k])) k++;
    while (k > 0 && /[.,!?;:)\]}"'”’]/.test(a[ae + k - 1])) k--;
    if (k > 0 && /[\uD800-\uDBFF]/.test(a[ae + k - 1])) k--; // 不在半个 emoji 处结束
    ae += k; be += k;
    const prev = spans[spans.length - 1];
    if (prev && as <= prev.ae) { prev.ae = Math.max(prev.ae, ae); prev.be = Math.max(prev.be, be); continue; }
    spans.push({ as, ae, bs, be });
  }
  // 只差空白的一段不算改动；全是空白返回 ''
  const items = [];
  for (const s of spans) {
    const x0 = oneLine(a.slice(s.as, s.ae));
    const y0 = oneLine(b.slice(s.bs, s.be));
    if (x0 === y0) continue;
    const x = capSide(x0);
    const y = capSide(y0);
    if (x === y) return EDIT_MANY; // 改在 40 字以后，截出来看不出差别
    if (x && y) items.push(`「${x}」改成「${y}」`);
    else if (y) items.push(`加了「${y}」`);
    else if (x) items.push(`删了「${x}」`);
  }
  if (!items.length) return '';
  if (items.length > EDIT_ITEMS) return EDIT_MANY;
  const out = items.join('；');
  return out.length > maxChars ? EDIT_MANY : esc(out);
}

// 此前对话记录（[{ who: 'me'|'ai', kind, text, say, reply }]，从旧到新）-> 按轮分组，裁的时候整轮去掉
// 业务员改过的草稿，只给最新 EDIT_DRAFTS 条算改了哪里，更早的标「多处」（省得每轮算 20 遍）
const EDIT_DRAFTS = 3;
const isEdited = (t) => !!t && typeof t === 'object' && t.who === 'ai' && t.kind === 'draft' && typeof t.aiText === 'string' && oneLine(t.aiText) !== oneLine(t.reply);
function talkRounds(turns) {
  const rounds = [];
  const list = (Array.isArray(turns) ? turns : []).slice(-TALK_TURNS);
  const precise = new Set(list.filter(isEdited).slice(-EDIT_DRAFTS));
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const lines = [];
    if (t.who === 'me') {
      lines.push(`业务员：${esc(oneLine(t.text).slice(0, TALK_TEXT)) || '（起草一条回复）'}`);
    } else if (t.who === 'ai' && t.kind === 'draft' && oneLine(t.reply)) {
      if (oneLine(t.say)) lines.push(`AI 说明：${esc(oneLine(t.say).slice(0, TALK_TEXT))}`);
      const text = esc(oneLine(t.reply).slice(0, DRAFT_CHARS));
      // 最长一行 14 + 160 + 2 + 4000 = 4176 字，不超过服务端 talk 单条上限 4200
      const edits = !isEdited(t) ? '' : (precise.has(t) ? draftEdits(t.aiText, t.reply) : EDIT_MANY);
      if (edits === EDIT_MANY) lines.push(`AI 回复草稿（业务员已改多处）：${text}`);
      else if (edits) lines.push(`AI 回复草稿（业务员已改：${edits}）：${text}`);
      else lines.push(`AI 回复草稿：${text}`);
    } else if (t.who === 'ai' && (t.kind === 'answer' || !t.kind) && oneLine(t.text || t.say)) {
      lines.push(`AI：${esc(oneLine(t.text || t.say).slice(0, TALK_TEXT))}`);
    }
    if (!lines.length) continue;
    if (t.who === 'me' || !rounds.length) rounds.push(lines);
    else rounds[rounds.length - 1].push(...lines);
  }
  return rounds;
}

// thinking：业务员自己选了思考等级才带（off / low / medium / high），没选就不带，来财用公司的等级
const replyBody = (replyCtx, model, thinking) => {
  const body = {
    v: REPLY_PROTOCOL,
    purpose: 'reply',
    temperature: REPLY_TEMP,
    max_tokens: REPLY_MAX_TOKENS,
    replyCtx,
  };
  const m = typeof model === 'string' ? model.trim() : '';
  if (m && m !== 'auto') body.model = m;
  if (['off', 'low', 'medium', 'high'].includes(thinking)) body.thinking = thinking;
  return body;
};

const chars = (ctx) => {
  if (!ctx || typeof ctx !== 'object') return 0;
  let total = 0;
  for (const k of ['chat', 'last', 'talk']) {
    if (Array.isArray(ctx[k])) for (const s of ctx[k]) total += String(s || '').length;
  }
  for (const k of ['customer', 'ask', 'target', 'today']) {
    if (typeof ctx[k] === 'string') total += ctx[k].length;
  }
  return total;
};

const bodyBytes = (ctx, model) => Buffer.byteLength(JSON.stringify(replyBody(ctx, model)), 'utf8');

// 回复长度选了「简洁」（len === 'short'）：在本轮 <ask> 后面补一句，让每一版都写短（云端提示词不用改）
const SHORT_ASK = '（回复写简短：一两句话，只回要紧的。）';
// 「报价」「核对订单」要一项一行列清单，「一两句话」会让 AI 漏掉明细：换成只管清单以外的话
const SHORT_LIST_ASK = '（清单照样一项一行写全；清单以外的话尽量少。）';
const LIST_TOPICS = ['quote', 'confirm'];
function askWithLen(ask, len, topic = '') {
  const a = String(ask || '').trim();
  if (len !== 'short') return a.slice(0, ASK_CHARS);
  const tail = LIST_TOPICS.includes(topic) ? SHORT_LIST_ASK : SHORT_ASK;
  const room = ASK_CHARS - tail.length - 1;
  return a ? `${a.slice(0, room)}\n${tail}` : tail;
}

// 快捷起草按钮的话题：云端按它只带话术库里对应的段落（没有或不认识就不带这个字段，云端按聊天内容挑）
const REPLY_TOPICS = ['follow', 'pay', 'quote', 'confirm', 'after'];

// { msgs, note, crmCustomer, turns, ask, target, limit, len, topic, now } -> 发给云端的 v: 2 结构化 replyCtx
// 太长：先从最旧的一轮去掉 talk，再去掉最旧的 chat，直到合计不超过 CONTENT_MAX 且总 JSON 不超过 BODY_MAX（63 KB）
function buildReplyContext({ msgs, note, crmCustomer, turns, ask, target, limit = MSGS, len = 'normal', topic = '', now = Date.now() } = {}) {
  const lang = typeof target === 'string' && target.trim() ? esc(oneLine(target).slice(0, TARGET_CHARS)) : '英语';
  const today = ymd(new Date(now));
  const a = esc(askWithLen(ask, len, topic));
  const lines = chatLines(msgs, limit);
  const last = lastLines(msgs);
  const rounds = talkRounds(turns);
  const n = formatCustomerSummary(crmCustomer, note);
  const make = () => {
    const ctx = { chat: lines.slice(), last: last.slice() };
    if (n) ctx.customer = n;
    ctx.talk = rounds.flat();
    ctx.ask = a;
    ctx.target = lang;
    ctx.today = today;
    if (REPLY_TOPICS.includes(topic)) ctx.topic = topic;
    return ctx;
  };
  let ctx = make();
  const big = () => chars(ctx) > CONTENT_MAX || bodyBytes(ctx) > BODY_MAX;
  while (rounds.length && big()) { rounds.shift(); ctx = make(); }
  while (lines.length && big()) {
    lines.shift();
    while (lines.length && lines[0].startsWith('[') && (lines.length === 1 || lines[1].startsWith('['))) lines.shift();
    ctx = make();
  }
  return ctx;
}

// 「AI 回复」读几条聊天：平时用翻译那边已经读到的（fallback，网页号只有最后 20 条）；选了 20 条以上的网页号另外读一次页面（read，最多 limit 条），
// 读不到、超时、读到的不是这个对话（sameChat）都退回 fallback
const READ_MS = 3000;
async function replyChat({ limit = MSGS, lite = false, read, sameChat, toMsgs, fallback, timeoutMs = READ_MS }) {
  if (!(limit > MSGS) || lite || typeof read !== 'function') return fallback();
  let timer;
  try {
    const r = await Promise.race([read(Math.min(limit, MSGS_MAX)), new Promise((res) => { timer = setTimeout(() => res(null), timeoutMs); })]);
    if (!r || !r.ok || !Array.isArray(r.msgs) || !sameChat(r.msgs)) return fallback();
    return toMsgs(r.msgs);
  } catch {
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}

// 模型的回答 -> { say } | { reply, zh } | { say, reply, zh }；读不出合法非空内容返回 null。
// 向后兼容：若模型偶发返回旧字段 answer 且无 say，自动映射为 say；空字符串按缺失处理。
function parseReply(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let o;
  try { o = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const rawSay = typeof o.say === 'string' && o.say.trim()
    ? o.say.trim().slice(0, OUT_MAX)
    : (typeof o.answer === 'string' && o.answer.trim() ? o.answer.trim().slice(0, OUT_MAX) : '');
  const rawReply = typeof o.reply === 'string' && o.reply.trim() ? o.reply.trim().slice(0, OUT_MAX) : '';
  if (!rawSay && !rawReply) return null;
  if (rawReply) {
    const zh = typeof o.zh === 'string' ? o.zh.trim().slice(0, OUT_MAX) : '';
    return rawSay ? { say: rawSay, reply: rawReply, zh } : { reply: rawReply, zh };
  }
  return { say: rawSay };
}

module.exports = {
  buildReplyContext, REPLY_TOPICS, askWithLen, SHORT_ASK, SHORT_LIST_ASK, formatCustomerSummary, replyBody, parseReply, replyChat, chatLines, lastLines, lastTexts, talkRounds, draftEdits, bodyBytes, chars,
  REPLY_PROTOCOL, REPLY_TEMP, REPLY_MAX_TOKENS, BODY_MAX, CONTENT_MAX, CUSTOMER_MAX_CHARS, NOTE_CHARS, MSGS, MSGS_MAX, CHAT_CHARS, DRAFT_CHARS, ASK_CHARS, LAST_MAX, TALK_TURNS,
};
