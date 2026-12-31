// 悬浮翻译的核心逻辑（不碰界面和页面，方便单独测试）：
// 记下读到的“收到的消息”，决定哪些自动翻、哪些等用户点，排队调用翻译，控制每分钟和每天的上限。
// 消息的 data-id 里有对方号码，只留在主进程：对外（悬浮窗、大模型）只用 hash。
// 译文另外永久存到磁盘（deps.store，见 trstore.js）：切回对话、重启都直接显示，不再调模型。
// 客户发来的语音（轻量号和网页号）：先转文字（deps.transcribe，在本机转，见 local-asr.js），转出来的文字当原文照常翻译；按「voice:+消息编号」存，不再转。
// 转文字单独一条道（一次一条），不占文字翻译的队列：一条长语音转的时候，新来的文字消息照常翻。
// 翻译栏显示过哪些消息也记在磁盘上：重新打开对话时，页面上读不到的更早的译文按记录补回来（记录里有原文的连原文一起）。
// 同一个对话 WhatsApp 可能换编号（手机号 @c.us 换成隐私编号 @lid，data-id 中间那段变，消息编号不变）：
// 消息按方向 + 消息编号认（msgKey），对话按别名归到一个（trstore.js 的 canon/link），切回、重启都不重翻。
// 页面编号没有前缀时对话只能按顶栏标题认，标题变了也一样归到原来的对话（learnAlias）。
const crypto = require('crypto');
const { textKey, cleanVia, VIEW_MAX } = require('./trstore');
const { isChinese } = require('./langdetect');
const TrInfo = require('./shell/tr-info');
const { imgKeyOf } = require('./image-read');

const KEEP_PER_ACCOUNT = 200;
const BACKFILL = 5; // 打开自动翻译或切到一个对话时，最近 5 条没翻的照常自动翻（算额度）
const PER_MINUTE = 20;
const MAX_PARALLEL = 3; // 收到的消息最多同时翻 3 条（deps.parallel 说了算，见 maxParallel）；后台补翻也算在这 3 条里
const BUSY_RETRY = 700; // 对方说忙：700 毫秒后再来
const AUTO_MAX_CHARS = 1000;
// 翻好的消息文字变了（展开「阅读更多」、客户改了消息）重翻时：最多 4000 字也自动翻（是用户自己点开的），每条最多自动重翻 5 次
const RETEXT_MAX_CHARS = 4000;
const RETEXT_MAX = 5;
const RECENT = 40; // 每个号记住当前对话最近 40 条（双方），给上下文用；「AI 回复」最多读 40 条
const CONTEXT_N = 8; // 翻译时带上前面 8 条
const VOICE_MAX_S = 300; // 超过 5 分钟的语音不自动转（点「转文字」只转前 5 分钟：界面解码时只解前 5 分钟，见 shell/voice.js）
const VOICE_TRIP = 3; // 网页号连续 3 条语音读不到（存储改版等）：这次运行里不再自动去读，新语音只给「转文字」按钮
// 暂时的失败（网络、超时、服务器、太忙、别的）过一会儿自动再翻：10 秒、30 秒、90 秒各一次（各加减 15%），走和第一次一样的那条路（登录着就是来财）。
// 自动翻译的一条最多再翻 3 次；后台补翻失败先停，按这个间隔接着补，连着再失败 3 轮才退回「翻译」按钮（shen 2026-10-30）
const RETRY_MS = [10000, 30000, 90000];
const TEMP_FAIL = new Set(['network', 'timeout', 'server', 'overload', 'other']);
const HIST_MAX = 150; // 往上翻看到的旧消息（见 history）每个号最多记 150 条，最近看到的留着
const KEEP_VIEW = VIEW_MAX; // 40（和 trstore.js 存的条数一样）。读页面只读最后 20 条，被挤出去的旧消息也留在翻译栏上，加起来最多 40 条（轻量号一次读到更多就按读到的条数）

// 从最近消息里截上下文：这条消息之前的几条；这条不在里面就不给（别的对话的内容不能串进来）。
// 没转文字的语音（「[语音]」那几行）只给「AI 回复」看，翻译的上下文不要；这条本身是这样的语音也不给（和以前一样）
function contextFrom(list, h) {
  if (h) {
    const i = list.findIndex((m) => m.h === h);
    list = i >= 0 && !list[i].voice ? list.slice(0, i) : [];
  }
  // 没转文字的语音、没有说明文字的图片不算；有说明文字的图片只用说明文字
  return list.filter((m) => !m.voice && !(m.img && !m.cap)).slice(-CONTEXT_N).map(({ out, text, img, cap }) => ({ out, text: img ? cap : text }));
}
const hashOf = (accId, dataId) => crypto.createHash('sha256').update(`${accId}|${dataId}`).digest('hex').slice(0, 16);
// data-id: false_<对话>_<消息编号>[_<群成员>]，第二段是对话
// 页面上的 data-id 没有 true_/false_ 前缀时，wa-page.js 补成 true|false_chat:<对话标题>_<页面上的编号>（SYNTH_ID）。
// 标题会变（顶栏读到的不是名字、改了备注名），不能拿它认消息：消息按页面上的编号认，页面编号里带着对话的就按那个对话认。
// 读不到 data-id 时按内容算的编号（chat:<标题>_h<hash>.<序号>，HASHED_ID）离开对话就不唯一，照旧整条用
const JID = '[^_]+@(?:c\\.us|s\\.whatsapp\\.net|g\\.us|lid)';
const REAL_ID = new RegExp(`^(true|false)_${JID}_([^_]+)(?:_|$)`);
const SYNTH_ID = new RegExp(`^(true|false)_chat:[^_]*_(?:(${JID})_)?([^_]+)(?:_|$)`);
const HASHED_ID = /^(true|false)_chat:[^_]*_h[0-9a-z]+\.\d+$/;
// 页面编号要像真的消息编号（16 位以上十六进制，全局唯一）才拿来认消息；像每个对话自己的序号这种短编号，
// 两个对话会撞上，照旧整条用（带着标题）
const MSG_ID = /^[0-9A-Fa-f]{16,}$/;
const synth = (dataId) => {
  const s = String(dataId);
  const x = HASHED_ID.test(s) ? null : SYNTH_ID.exec(s);
  return x && MSG_ID.test(x[3]) ? x : null;
};
const chatOf = (dataId) => { const x = synth(dataId); return (x && x[2]) || String(dataId).split('_')[1] || ''; };
// 认消息用的：方向 + 消息编号，不带对话编号、标题和群成员（这几段都可能变：@c.us 和 @lid 之间换、标题变）。
const msgKey = (dataId) => {
  const m = REAL_ID.exec(String(dataId));
  if (m) return `${m[1]}_${m[2]}`;
  const x = synth(dataId);
  return x ? `${x[1]}_${x[3]}` : String(dataId);
};
// 消息编号认得出（不是按内容算的）：可以用它认出同一个对话的几个编号（见 learnAlias）
const keyedId = (dataId) => REAL_ID.test(String(dataId)) || !!synth(dataId);
// 日志用：消息编号的形状
const idShape = (dataId) => (REAL_ID.test(String(dataId)) ? '带号码' : synth(dataId) ? '无前缀' : HASHED_ID.test(String(dataId)) ? '按内容' : '其他');
const msgHash = (accId, dataId) => hashOf(accId, msgKey(dataId));
const chatHash = (accId, dataId) => hashOf(accId, `chat|${chatOf(dataId)}`);
// 核对过的 pair（{ pn, lid }）对得上这次读到的消息：消息编号里正好是两个对话编号，一个是这个号码的、一个是这个隐私编号。
// 返回两边各一条消息的编号 { pn, lid }，对不上返回 null
const pairChats = (msgs, pair) => {
  if (!pair || typeof pair.pn !== 'string' || typeof pair.lid !== 'string' || !/^[1-9]\d{7,14}$/.test(pair.pn) || !/^\d{5,25}@lid$/.test(pair.lid)) return null;
  const by = new Map();
  for (const m of msgs) {
    if (!REAL_ID.test(String(m.id))) return null;
    const c = chatOf(m.id);
    if (!by.has(c)) by.set(c, m.id);
  }
  if (by.size !== 2) return null;
  let pn = '';
  let lid = '';
  for (const [c, id] of by) {
    const p = /^([1-9]\d{7,14})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/.exec(c);
    const l = /^(\d{5,25})(?::\d+)?@lid$/.exec(c);
    if (p && p[1] === pair.pn) pn = id;
    else if (l && `${l[1]}@lid` === pair.lid) lid = id;
  }
  return pn && lid ? { pn, lid } : null;
};
const REAL_JID = /^[^_\s]+@(?:c\.us|s\.whatsapp\.net|g\.us|lid|broadcast|newsletter)$/i;
const GROUP_JID = /@(?:g\.us|broadcast|newsletter)$/i;
const RAW_MSG_ID = /^[0-9A-Za-z_-]{12,64}$/;
// 按本机日期算“今天”（北京时间 0 点换天，不是 UTC）
const today = (now) => { const d = new Date(now); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

// 客户发来的语音（voice 是时长，秒；网页号认不出时长是 0）：没有文字也显示在翻译栏上
const isVoice = (m) => !!m && typeof m.voice === 'number';
// 网页号的语音去 WhatsApp 存储里找要用页面上真正的编号：新版页面的编号没有 true_/false_ 前缀（raw），带前缀的就是 id 本身
const webSrc = (m) => (m.id.startsWith('false_') ? { dataId: typeof m.raw === 'string' && m.raw ? m.raw : m.id } : null);
// 翻译栏显示的消息：客户发来的，有文字或是语音
const shown = (m) => !m.out && (!!String(m.text || '').trim() || isVoice(m));
// 客户发来的图片（识图用，见 image-read.js）：img 是 1；记下 WhatsApp 的消息编号（和 crm/queue.js 的 keyIdOf 一样），按它找识图结果
const isImg = (m) => !!m && m.img === 1 && !m.out && !isVoice(m);
const imgRow = (m) => {
  const cap = String(m.text || '').trim() ? String(m.text).slice(0, 1000) : '';
  return { text: cap || '[图片]', img: imgKeyOf(m.id), cap };
};

// 消息上显示的时间（WhatsApp 页面上写的“几点几分”），认不出就空着
const hhmm = (t) => (t && Number.isInteger(t.h) && Number.isInteger(t.mi) ? `${String(t.h).padStart(2, '0')}:${String(t.mi).padStart(2, '0')}` : '');
const msgAt = (m) => (m && m.t && Number.isFinite(m.t.at) && m.t.at > 0 ? m.t.at : 0);

// 存着的记录里这条译文是什么时候、用多久、哪个模型翻的（点译文右下角的时间显示，shen 2026-10-30）：
// 记录有 via 就用；以前存的没有，没手动改过的记录时间就是翻译（或采用纠错）的时间，只给时间；手动改过的 at 是改的时间，不给
function viaOf(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const v = cleanVia(rec.via);
  if (v) return v;
  return !rec.edited && Number.isSafeInteger(rec.at) && rec.at > 0 ? { at: rec.at, fix: !!rec.fixed } : null;
}

// 没有任何文字（字母、汉字）的消息不用翻：时间、数字、编号、电话、表情、标点，原样看得懂（shen 2026-10-28）
const noWords = (text) => !/\p{L}/u.test(String(text));
// 不用翻的：没有字（时间、编号、号码、表情），或原文已经是中文（shen 2026-11-02「中文不翻译」）。状态 skip：不翻、不占额度、不显示翻译按钮，只显示原文
const noTr = (text) => noWords(text) || isChinese(text);
// 语音转出来的：只有中文才不翻。中文里夹着英文等别的语言的词（比如中英混说）照常翻成中文（shen 2026-12-31「语音必须先做出原文，再做成译文」）
const noTrVoice = (text) => noWords(text) || (isChinese(text) && !/\p{L}/u.test(String(text).replace(/[\u3400-\u4dbf\u4e00-\u9fff]/g, '')));
// 骨架：同一条消息两次读到的文字骨架一样，差的只是显示格式（方向符、空格、连字符、引号、表情、问号感叹号、大小写），译文照用。
// 留字母、数字、货币和数学符号、%；两个数字中间的 - . , : / 也留（1.5 和 15、5:30 和 53:0 不是一回事），各种连字符先归成一种
const skel = (t) => {
  const s = String(t).normalize('NFKC').replace(/\p{Pd}/gu, '-');
  return s.replace(/[^\p{L}\p{N}\p{Sc}\p{Sm}%]/gu, (c, i) => (/[-.,:/]/.test(c) && /\p{N}/u.test(s[i - 1] || '') && /\p{N}/u.test(s[i + 1] || '') ? c : '')).toLowerCase();
};
// WhatsApp 把长消息折起来时，页面上只有前面一段，结尾一个「…」，后面是「阅读更多」（重画列表时展开过的也可能又折回去）。
// short 是不是 long 折起来的样子：去掉结尾的「…」后，骨架是 long 骨架的开头
const folded = (short, long) => {
  const s = String(short).trimEnd();
  const m = /(?:…|\.\.\.)$/.exec(s);
  if (!m) return false;
  const stem = skel(s.slice(0, m.index));
  const all = skel(long);
  return stem.length >= 20 && all.length > stem.length && all.startsWith(stem);
};
// 翻好（或翻错、不用翻、正在翻）的这条，这次读到的文字真的变了（骨架不一样）：要按新文字重翻（见 retext）
const retold = (item, text) => !!item.text && !isVoice(item) && !!text.trim() && text !== item.text && skel(text) !== skel(item.text)
  && (!!item.tr || ['done', 'error', 'skip', 'running'].includes(item.state));
// 两段文字非字母非数字的字符差别，只记字符编号和个数，不含内容：「多了 U+2066×1 U+2069×1，少了 U+0020×1」
function formatDiff(from, to) {
  const count = (t) => { const m = new Map(); for (const c of String(t).normalize('NFKC')) if (!/[\p{L}\p{N}]/u.test(c)) m.set(c.codePointAt(0), (m.get(c.codePointAt(0)) || 0) + 1); return m; };
  const a = count(from);
  const b = count(to);
  const list = (x, y) => [...x].map(([c, n]) => [c, n - (y.get(c) || 0)]).filter(([, n]) => n > 0).slice(0, 6).map(([c, n]) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}×${n}`).join(' ');
  const more = list(b, a);
  const less = list(a, b);
  return [more && `多了 ${more}`, less && `少了 ${less}`].filter(Boolean).join('，') || '字符一样只是组合不同';
}
// 以前默认模式「看懂客户」会在译文后面另起一行写【要点】总结（shen 2026-10-28 不要）：存着的旧译文显示时去掉那段
function dropGist(tr) {
  const t = String(tr || '');
  const i = t.search(/\n\s*【要点】/);
  return i > 0 && t.slice(0, i).trim() ? t.slice(0, i).trim() : t;
}

// 轻量号的消息里图片、语音等是一个类型标签（见 lite/store.mjs 的 LABELS），本身不用翻；带说明文字的只翻说明
const LITE_LABEL = /^\[(?:图片|视频|语音|文件|贴纸|名片|位置|实时位置|投票|活动|暂不支持的消息，请在手机上查看)\]\s*/;
const liteText = (raw) => String(raw || '').replace(LITE_LABEL, '');

// 轻量号不用读网页：后台进程推来的当前对话（view）本来就有消息文字，换成和 readOpenChat 一样的格式。
// jid：用户在轻量聊天页点开的对话。view 还没跟上（刚点开）时返回 why: 'wait'
function fromLite(view, jid) {
  if (!jid) return { ok: false, why: 'nochat' };
  if (!view || view.jid !== jid) return { ok: false, why: 'wait' };
  const chat = String(jid).replace(/_/g, '');
  const msgs = [];
  for (const m of Array.isArray(view.messages) ? view.messages : []) {
    if (!m || !m.id) continue;
    const text = liteText(m.text);
    const voice = !m.me && typeof m.voice === 'number' && Number.isFinite(m.voice);
    // 客户发来的图片：没有说明文字也留着（识图、「AI 回复」要知道客户发过图）
    const img = !m.me && !voice && (m.img === 1 || /^\[图片\]/.test(String(m.text || '')));
    if (!text.trim() && !voice && !img) continue;
    const d = m.ts ? new Date(m.ts * 1000) : null;
    // raw：轻量聊天页上这条消息的编号（译文显示在消息下面时按它对上）
    const row = { id: `${!!m.me}_${chat}_${String(m.id).replace(/_/g, '')}`, raw: String(m.id), out: !!m.me, text, t: d ? { h: d.getHours(), mi: d.getMinutes(), at: d.getTime() } : null };
    // 语音：时长和下载用的对话、消息编号（只留在主进程，见 viewOf）
    if (voice) Object.assign(row, { text: '', voice: Math.max(0, Math.round(m.voice)), src: { jid: String(jid), id: String(m.id) } });
    if (img) row.img = 1;
    msgs.push(row);
  }
  const listed = (Array.isArray(view.chats) ? view.chats : []).find((c) => c && c.jid === jid);
  // 没名字的私聊用号码当标题（和 WhatsApp 网页一样），客户名单能按号码对上
  const user = String(jid).split('@')[0].split(':')[0];
  const number = String(jid).endsWith('@s.whatsapp.net') ? `+${user}` : '';
  // 轻量号拿到的总是对话里最新的那些（不跟着滑动变），算停在最下面
  return { ok: true, title: view.title || (listed && listed.name) || number, msgs, bottom: true };
}

// 网页号气泡里点了「翻译」「重试」（paintTranslations 收回来的 clicks）：要真去翻的（run）和要不要再放一遍（repaint）。
// counts：每条被点过几次，放进 inlineList 的 c，页面按它把点过以后变灰的按钮重画成能点的。
// 放的时候用户已经换了号（accId 不是 activeId）：不翻，次数照样加，下次放这个号时按钮恢复能点
function inlineClicks(clicks, list, accId, activeId, counts) {
  const sent = new Set(list.map((e) => e.h));
  const run = [];
  let repaint = false;
  for (const h of new Set(clicks)) {
    if (!sent.has(h)) continue; // 这次没放出去的：页面自己把按钮恢复（wa-page.js）
    if (counts.size > 500) counts.clear();
    counts.set(h, (counts.get(h) || 0) + 1);
    repaint = true;
    if (accId === activeId) run.push(h);
  }
  return { run, repaint };
}

function inlineWarnText(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const contacts = list.filter((w) => typeof w === 'string' && w);
  return contacts.length ? `译文里有原文没有的内容：${contacts.slice(0, 3).join('、')}` : '';
}

// 在转、在翻时显示的字：点了「下载××」的语音先下语言包
const busyText = (it) => (typeof it.voice === 'number' && !it.text ? (it.wantBtn ? `${it.wantBtn}中…` : '转文字中…') : '翻译中…');

// 一条消息下面显示什么：k = done（译文）| busy（翻译中）| error（原因 + 重试）| manual（「翻译」按钮）；不用翻的（skip）不显示。
// 语音转出了文字的多带 s：转出来的原文，显示在译文上面（shen 2026-12-31「语音必须先做出原文，再做成译文」）
function inlineEntry(it) {
  const voice = typeof it.voice === 'number' && !it.text;
  const said = typeof it.voice === 'number' ? String(it.text || '').trim() : '';
  const src = said ? { s: said } : {};
  const w = inlineWarnText(it.warn);
  if (it.state === 'done') return it.tr ? { k: 'done', t: it.tr, ...src, ...(w ? { w } : {}) } : null;
  // 已经有译文、正在纠错或纠错失败：气泡里照旧显示原来的译文（纠错的进度和报错在编辑小窗里）
  if (it.tr && ['queued', 'running', 'error', 'wait'].includes(it.state)) return { k: 'done', t: it.tr, ...src, ...(w ? { w } : {}) };
  // skip（不翻）：语音转出来的是中文时，只显示转出来的原文（不能看不到）；别的不显示
  if (it.state === 'skip') return said ? { k: 'done', t: '', s: said } : null;
  if (it.state === 'queued' || it.state === 'running') return { k: 'busy', t: busyText(it), ...src };
  // 听出是没装的语言：按钮是「下载××」，点了就下，下完接着转（见 manual 的 want）
  if (it.state === 'error') return { k: 'error', t: it.err || '翻译失败', b: it.errBtn || '重试', ...src };
  const label = voice ? (it.note === 'long' ? '转文字（太长，只转前 5 分钟）' : '转文字') : (it.note === 'long' ? '翻译（太长，不自动翻）' : '翻译');
  return { k: 'manual', b: label, ...src };
}

class FloatCore {
  // deps: { translate(text, { fix, prev, context, slow, signal, voice, queuedMs }) -> Promise<result>, now?(), store?: TrStore }
  constructor(deps) {
    this.deps = deps;
    this.accs = new Map(); // accId -> state
    this.queue = []; // { accId, h, auto }
    this.running = false; // 有没有正在翻的
    this.active = 0; // 正在翻几条
    this.changed = new Set(); // 文字变了、已经记过日志的消息（每条只记一次）
    this.slowRun = new Set(); // 正在翻的后台补翻（各带一个 AbortController，新消息、用户点的要位置时让出来）
    this.retryTimer = null;
    this.vq = []; // 等着转文字的语音（单独一条道）
    this.vrunning = false;
    this.waits = []; // 等着自动重翻的：{ accId, h, at, context }
    this.waitTimer = null; // 重翻和后台补翻接着补共用一个定时器
    this.bgFails = 0; // 后台补翻连着失败了几轮（有一条翻成就清零）
    this.bgRound = 0; // 后台补翻第几轮：停下来时加一，之前开始的那些再失败不算一轮
    this.bgUntil = 0; // 后台补翻停到什么时候（Date.now()）
    this.onChange = () => {};
  }

  // 自动重翻的间隔（测试里换短的）；第 n 次（从 0 起）超出就不再重翻
  retryDelay(n) {
    const list = Array.isArray(this.deps.retryMs) ? this.deps.retryMs : RETRY_MS;
    if (n >= list.length) return -1;
    return Math.round(list[n] * (0.85 + Math.random() * 0.3));
  }

  // 只用一个定时器：到最早那条该重翻、或后台补翻该接着补的时候
  armWait() {
    if (this.waitTimer) { clearTimeout(this.waitTimer); this.waitTimer = null; }
    const times = this.waits.map((w) => w.at);
    if (this.bgUntil) times.push(this.bgUntil);
    if (!times.length) return;
    this.waitTimer = setTimeout(() => { this.waitTimer = null; this.wake(); }, Math.max(0, Math.min(...times) - Date.now()));
    if (this.waitTimer.unref) this.waitTimer.unref();
  }

  // 到时间了（或网络换了，all=true）：等着的重新排上（和第一次一样的路，不走后台补翻那条），后台补翻接着补
  wake(all = false) {
    const now = Date.now();
    if (this.bgUntil && (all || this.bgUntil <= now)) this.bgUntil = 0;
    const due = this.waits.filter((w) => all || w.at <= now);
    this.waits = this.waits.filter((w) => !due.includes(w));
    for (const w of due) {
      const item = this.accs.get(w.accId)?.items.get(w.h);
      if (!item || item.state !== 'wait') continue; // 用户点过、改过，或者号删了
      item.state = 'queued';
      item.bg = true; // 真开始翻以前照常显示「翻译」
      this.queue.push({ accId: w.accId, h: w.h, retry: true, context: w.context });
    }
    this.armWait();
    this.pump();
  }

  // 网络恢复、换了线路：等着重翻的马上排上，后台补翻马上接着补，不等定时
  netChanged() {
    if (this.waits.length || this.bgUntil) this.wake(true);
  }

  now() { return this.deps.now ? this.deps.now() : Date.now(); }

  acc(accId) {
    let st = this.accs.get(accId);
    if (!st) {
      st = { chat: '', baseChat: '', msgSubKeys: new Map(), rawChat: '', rawMsgIds: [], group: false, title: '', items: new Map(), hist: new Map(), view: [], recent: [], seen: [], newest: 0, minute: [], day: { d: '', n: 0 }, paused: '', voiceFails: 0 };
      this.accs.set(accId, st);
    }
    return st;
  }

  // 进入 nochat / qr 时清空当前对话上下文，避免旧客状态悬停
  clearChat(accId) {
    const st = this.accs.get(accId);
    if (!st) return false;
    const had = !!(st.chat || st.title || st.view.length || st.recent.length);
    Object.assign(st, { chat: '', baseChat: '', rawChat: '', rawMsgIds: [], group: false, title: '', view: [], recent: [], seen: [], newest: 0 });
    return had;
  }

  // 这次没读出消息（nomatch 等），但读到了对话标题，而且和现在记的不一样：用户换到了一个读不出来的对话。
  // 当前对话清空（没有 chatKey、没有消息），标题换成新的，翻译页、AI 回复跟着换，
  // 不然面板一直停在上一个对话：「放进输入框」次次被拒，AI 回复还看着上一个客户的消息。返回 true = 悬浮窗要刷新
  readFailed(accId, read) {
    const title = read && typeof read.title === 'string' ? read.title : '';
    const st = this.accs.get(accId);
    if (!title || (st ? st.title : '') === title) return false;
    Object.assign(this.acc(accId), { chat: '', baseChat: '', rawChat: '', rawMsgIds: [], group: false, title, view: [], recent: [], seen: [], newest: 0 });
    return true;
  }

  forget(accId) {
    this.accs.delete(accId);
    if (this.deps.store) this.deps.store.forgetAccount(accId);
    this.queue = this.queue.filter((q) => q.accId !== accId);
    this.vq = this.vq.filter((q) => q.accId !== accId);
    for (const job of this.slowRun) if (job.accId === accId) job.ctl.abort(); // 删号：正在后台补翻的也停下
    this.waits = this.waits.filter((w) => w.accId !== accId);
    this.armWait();
  }

  // 网页号页面重新加载了：之前连续读不到语音的记录清掉，新语音再自动去读
  voiceReset(accId) {
    const st = this.accs.get(accId);
    if (st) st.voiceFails = 0;
  }

  // 自动翻译还能不能再翻一条（每分钟 20 条、每天 dailyCap 条，补翻也算）
  canAuto(st, dailyCap) {
    const now = this.now();
    st.minute = st.minute.filter((t) => now - t < 60000);
    if (st.day.d !== today(now)) st.day = { d: today(now), n: 0 };
    if (st.day.n >= dailyCap) { st.paused = 'day'; return false; }
    if (st.minute.length >= PER_MINUTE) { st.paused = 'minute'; return false; }
    if (st.paused === 'minute') st.paused = '';
    return true;
  }

  takeAuto(st) {
    st.minute.push(this.now());
    st.day.n += 1;
  }

  // recent：这次读到的最近消息（ingest 还没写回 st.recent 时传进来），上下文从里面截
  // fresh：看着对话时新来的消息（不是打开对话、重启、打开自动翻译时补的），只有它记下排队时间
  queueAuto(accId, st, item, opts, recent = st.recent, fresh = false) {
    if (item.state !== 'manual') return;
    if (item.text.length > (item.grown ? RETEXT_MAX_CHARS : AUTO_MAX_CHARS) || (isVoice(item) && !item.text && item.voice > VOICE_MAX_S)) { item.note = 'long'; return; }
    if (isVoice(item) && !item.text && !this.deps.transcribe) return;
    if (isVoice(item) && !item.text && item.src && item.src.dataId && st.voiceFails >= VOICE_TRIP) return;
    if (!this.canAuto(st, opts.dailyCap)) return;
    this.takeAuto(st);
    item.state = 'queued';
    // queuedAt：新消息第一次排进自动翻译的时间（语音从转文字之前算起），发请求时带上等了多久（只做统计）
    // 往上翻看到的旧消息（文字变了重翻时）：上下文用它在页面上前面的几条
    this.queue.push({ accId, h: item.h, context: item.hist ? item.ctx || [] : contextFrom(recent, item.h), ...(fresh ? { queuedAt: this.now() } : {}) });
  }

  // 自己发的消息上一次被当成了收到的（比如刚发出去时还认不出方向）：从列表里去掉；
  // 还在排队没开始翻的撤掉，并退回占用的自动翻译额度
  dropOwn(accId, st, id) {
    if (!id.startsWith('true_')) return;
    const h = msgHash(accId, 'false_' + id.slice(5));
    st.hist.delete(h);
    const item = st.items.get(h);
    if (!item) return;
    if (item.state === 'running') return;
    if (item.state === 'queued') {
      const i = this.queue.findIndex((q) => q.accId === accId && q.h === h);
      if (i >= 0 && this.queue[i].manual) return; // 用户自己点的翻译，照常翻
      const job = i >= 0 ? this.queue.splice(i, 1)[0] : null;
      if (job && (job.slow || job.retry)) { /* 后台补翻、自动重翻的不占额度，不用退 */ } else if (job) {
        if (st.day.n > 0) st.day.n -= 1;
        st.minute.pop();
        if (st.paused === 'day') st.paused = '';
      }
    }
    st.items.delete(h);
  }

  // 存着的译文里的【要点】留着不删：用户现在用的「收到」模式自己要要点（deps.keepGist），或者客户原文里本来就有【要点】
  keepGist(text) {
    return String(text).includes('【要点】') || !!(this.deps.keepGist && this.deps.keepGist());
  }

  // 读到一次当前对话。read: { title, msgs: [{ id, out, text }] }。opts: { auto, dailyCap }
  // 返回 true 表示悬浮窗要刷新
  ingest(accId, read, opts) {
    const st = this.acc(accId);
    st.opts = opts; // 往上翻看到的、翻的时候文字变了的，重翻时按这个（见 history、stale）
    const msgs = (read.msgs || []).filter((m) => m && typeof m.id === 'string');
    const readChat = read && typeof read.chat === 'string' ? read.chat.trim() : '';
    const msgChat = msgs.length ? chatOf(msgs[msgs.length - 1].id) : '';
    const rawChat = REAL_JID.test(readChat) ? readChat : (REAL_JID.test(msgChat) ? msgChat : '');
    const group = (read && read.group === true) || GROUP_JID.test(readChat) || GROUP_JID.test(rawChat);
    const rawMsgIds = [];
    for (const m of msgs) {
      if (typeof m.raw === 'string' && RAW_MSG_ID.test(m.raw)) rawMsgIds.push(m.raw);
    }
    const tailRawIds = rawMsgIds.slice(-8);
    const hs = msgs.map((m) => msgHash(accId, m.id));
    const newest = Math.max(0, ...msgs.map((m) => (m.t && Number.isFinite(m.t.at) ? m.t.at : 0)));
    const baseChat = msgs.length ? this.canon(accId, chatHash(accId, msgs[msgs.length - 1].id)) : '';
    const isTitleOnly = msgs.length > 0 && !rawChat && String(msgChat).startsWith('chat:');
    let chat = '';
    if (isTitleOnly) {
      // 1) 先查已知子键（当前 st.seen、内存 st.msgSubKeys、磁盘 store.seenChat），命中异客子键绝不走 behind()
      let knownChat = '';
      if (st.chat && baseChat && baseChat === st.baseChat && group === st.group && st.seen.length > 0 && hs.some((h) => st.seen.includes(h))) {
        knownChat = st.chat;
      } else {
        for (let i = hs.length - 1; i >= 0; i -= 1) {
          const rec = st.msgSubKeys.get(hs[i]);
          if (rec && rec.group === group && rec.ck) { knownChat = this.canon(accId, rec.ck); break; }
        }
        if (!knownChat && this.deps.store && this.deps.store.seenChat) {
          for (let i = hs.length - 1; i >= 0; i -= 1) {
            const seen = this.deps.store.seenChat(accId, hs[i]);
            if (seen) { knownChat = this.canon(accId, seen); break; }
          }
        }
      }
      // 2) 未命中异客子键且处于明确滚动截断态（bottom===false 或 bottom===null && st.seen.length>=20）才判 behind()，防同客上滚误旋转
      const hitOtherKnown = !!(knownChat && st.chat && knownChat !== st.chat);
      const scrollTruncated = read.bottom === false || (read.bottom === null && st.seen.length >= 20);
      if (!hitOtherKnown && st.chat && baseChat && baseChat === st.baseChat && group === st.group && scrollTruncated && this.behind(st, read, hs, newest)) {
        return false;
      }
      chat = knownChat || (group ? hashOf(accId, `chat-sub|${baseChat}|g|${hs[0]}`) : hashOf(accId, `chat-sub|${baseChat}|${hs[0]}`));
      if (chat) {
        for (const h of hs) {
          st.msgSubKeys.delete(h);
          st.msgSubKeys.set(h, { ck: chat, group });
        }
        while (st.msgSubKeys.size > 2000) st.msgSubKeys.delete(st.msgSubKeys.keys().next().value);
      }
      this.learnAlias(accId, st, msgs, true, chat, baseChat);
    } else {
      // 手机号和隐私编号混在一起、readOpenChat 核对过是同一个人的（带 pair，对话编号是手机号的）
      const pair = read && read.pair && typeof read.pair === 'object' && typeof read.pair.pn === 'string' && readChat === `${read.pair.pn}@c.us` ? read.pair : null;
      this.learnAlias(accId, st, msgs, false, '', baseChat, pair);
      const anchor = [...msgs].reverse().find((m) => !m.out && keyedId(m.id)) || msgs[msgs.length - 1];
      chat = anchor ? this.canon(accId, chatHash(accId, anchor.id)) : '';
    }
    const newChat = chat !== st.chat;
    if (!newChat && this.behind(st, read, hs, newest)) return false;
    const fresh = [];
    const views = new Map(); // 对话 -> 翻译栏记录（sameMessage 用，这次读页面里只读一次）
    const look = { hit: 0, same: 0, miss: 0, seen: 0 }; // 这次新读到的客户消息：按文字认出的、细微差别认出的、没认出的（其中以前在翻译栏记录里见过的）
    let filled = false;
    // 当前对话最近的消息（双方都有），入队时从这里截上下文；只在内存里，不含 data-id。
    // 下面判断“和上次读到的接不接得上”还要用上次的 st.recent，所以最后才写回
    // 没文字的语音记成「[语音]」（带 voice 标记，翻译的上下文跳过它，见 contextFrom）：AI 回复要知道客户发过语音
    // 客户发来的图片也记上（带 img、cap，「AI 回复」把它换成识图的说明，见 image-read.js 的 withImageLines）
    const recent = msgs.filter((m) => String(m.text || '').trim() || isVoice(m) || isImg(m)).slice(-RECENT).map((m) => {
      const at = msgAt(m);
      const row = isImg(m) ? { h: msgHash(accId, m.id), out: false, ...imgRow(m) } : String(m.text || '').trim()
        ? { h: msgHash(accId, m.id), out: !!m.out, text: String(m.text).slice(0, 1000) }
        : { h: msgHash(accId, m.id), out: !!m.out, text: '[语音]', voice: true };
      if (at) row.at = at;
      return row;
    });
    for (const m of msgs) {
      if (m.out) { this.dropOwn(accId, st, m.id); continue; }
      if (!shown(m)) continue;
      const h = msgHash(accId, m.id);
      let had = st.items.get(h);
      // 往上翻时见过的旧消息（history）这次正常读到了：挪过来接着用，不重翻
      if (!had && st.hist.has(h)) {
        had = st.hist.get(h); st.hist.delete(h); had.hist = false; st.items.set(h, had);
        // 还没翻的当成新读到的（往上翻时先在屏幕上见过的新消息，回到最下面要照常自动翻）
        if (had.state === 'manual') {
          if (!isVoice(had) && String(m.text).trim() && !folded(String(m.text), had.text)) had.text = String(m.text);
          fresh.push(had);
          continue;
        }
      }
      if (had) {
        st.items.delete(h); st.items.set(h, had); // 又读到了：挪到最后，内存满了先删别的对话的
        // 翻好了的这条，页面上的文字这次和翻译时不一样（显示的格式变了）：按这次的文字也存一份，以后挤出内存、重启都认得
        if (had.state === 'done' && had.tr && had.text && !isVoice(had) && had.ck && this.deps.store && String(m.text).trim() && String(m.text) !== had.text && skel(m.text) === skel(had.text)) {
          const k = textKey(String(m.text));
          if (!this.deps.store.getKey(accId, had.ck, k)) this.deps.store.putKey(accId, had.ck, k, { tr: had.tr, text: String(m.text), edited: had.edited, fixed: had.fixed, via: had.via });
          if (!this.changed.has(`${h}:fmt`)) { // 每条只记一次，页面上的文字来回变也不刷日志
            this.changed.add(`${h}:fmt`);
            if (this.changed.size > 500) this.changed.delete(this.changed.values().next().value);
            (this.deps.log || console.log)(`译文记录：同一条消息读到的文字有细微差别（格式差别：${formatDiff(had.text, m.text)}），沿用原来的译文`);
          }
          had.text = String(m.text);
          filled = true; // 展开的原文跟着刷新
          continue;
        }
        // 翻好的这条文字真的变了：WhatsApp 展开了「阅读更多」，或者客户改了消息
        if (retold(had, String(m.text))) { if (this.retext(accId, st, had, String(m.text), opts)) filled = true; continue; }
        if (!had.text && !isVoice(had) && this.fillItem(accId, had, String(m.text), true)) filled = true; // 补回来时没有原文的旧消息又读到了：补上原文
        // 还没开始翻的：页面上的文字变了（刚加进来时还没显示全）就用新的；又折回去的（见 folded）还用展开的
        else if (had.text && !isVoice(had) && (had.state === 'manual' || had.state === 'queued' || had.state === 'wait') && String(m.text).trim() && String(m.text) !== had.text && !folded(String(m.text), had.text)) { had.text = String(m.text); delete had.k; filled = true; }
        continue;
      }
      const item = { h, ck: isTitleOnly ? chat : this.canon(accId, chatHash(accId, m.id)), text: String(m.text), t: hhmm(m.t), state: 'manual', tr: '', err: '', warn: [], note: '' };
      if (isVoice(m)) {
        // 语音：按消息编号存（没有原文 hash）；以前转过、翻过的直接用转出来的文字和译文
        // 网页号：下载要用 data-id（只留在主进程）；时长认不出（0）时用以前存下的
        // 以前按整条 data-id 存（vOld）：找到就按新键再存一份，以后换了编号也认得出
        const vOld = textKey(`voice:${m.id}`);
        Object.assign(item, { text: '', voice: m.voice, src: m.src || webSrc(m), k: textKey(`voice:${msgKey(m.id)}`) });
        if (this.deps.store && this.deps.store.copyKey && vOld !== item.k) this.deps.store.copyKey(accId, item.ck, vOld, item.k);
        if (!item.voice && this.deps.store && this.deps.store.getView) {
          const x = this.deps.store.getView(accId, item.ck).find((v) => (v.k === item.k || v.k === vOld) && v.v > 0);
          if (x) item.voice = x.v;
        }
        const saved = this.deps.store ? this.deps.store.getKey(accId, item.ck, item.k) : null;
        if (saved && typeof saved.text === 'string' && saved.text.trim()) {
          const tr = saved.edited ? saved.tr : dropGist(saved.tr);
          Object.assign(item, { state: 'done', text: saved.text, tr, edited: !!saved.edited, fixed: !!saved.fixed, via: viaOf(saved), warn: [] });
        }
        else {
          // 转过、还没翻成的：用存着的文字照常翻，不再转；以前没听出话的显示原因，用户点「重试」才再转
          const heard = this.deps.store && this.deps.store.getHeard ? this.deps.store.getHeard(accId, item.ck, item.k) : null;
          if (heard !== null && !heard.trim()) Object.assign(item, { state: 'error', err: '没听出说的话', errKind: 'empty' });
          else if (heard !== null) Object.assign(item, { text: heard, state: noTrVoice(heard) ? 'skip' : 'manual' });
        }
        st.items.set(h, item);
        fresh.push(item);
        continue;
      }
      // 以前翻过（存在磁盘上）：直接用，不排队、不算额度
      const skip = noTr(item.text);
      let saved = !skip && this.deps.store ? this.deps.store.get(accId, item.ck, item.text) : null;
      if (!skip && saved) look.hit += 1;
      if (!skip && !saved && this.deps.store) {
        saved = this.sameMessage(accId, item, views);
        if (saved) look.same += 1;
        else { look.miss += 1; if (views.get(item.ck) && views.get(item.ck).has(item.h)) look.seen += 1; }
      }
      if (skip) item.state = 'skip';
      else if (saved) {
        item.state = 'done'; item.tr = saved.edited || this.keepGist(item.text) ? saved.tr : dropGist(saved.tr); item.edited = !!saved.edited; item.fixed = !!saved.fixed; item.via = viaOf(saved); item.warn = [];
        if (!saved.text) this.deps.store.fillText(accId, item.ck, textKey(item.text), item.text); // 以前存的没有原文：这次读到了，补上
      }
      st.items.set(h, item);
      fresh.push(item);
    }
    // 只保留最近 200 条（最早的先删）
    while (st.items.size > KEEP_PER_ACCOUNT) st.items.delete(st.items.keys().next().value);
    // 刚切到这个对话：已经在屏幕上的旧消息里没翻的补上（见 catchUp）；之后新来的都照常自动翻
    if (opts.auto) {
      if (newChat) this.catchUp(accId, st, hs, opts, recent);
      else for (const item of fresh) this.queueAuto(accId, st, item, opts, recent, true);
    }
    if (newChat && look.miss && this.deps.store && this.deps.store.info) this.logLook(accId, chat, msgs, look);
    let view = msgs.filter(shown).map((m) => msgHash(accId, m.id));
    // 读页面只读最后 20 条（双方）：自己每发一条，最老的一条就被挤出去。还是同一个对话、和上次读到的接得上，
    // 挤出去的客户消息照样留在翻译栏上面，不然每发一条，翻译栏就少一条、整列往上跳（shen 2026-10-28）
    const prevAll = new Set(st.recent.map((m) => m.h));
    if (!newChat && msgs.some((m) => prevAll.has(msgHash(accId, m.id)))) {
      // 只留比这次读到的都早的那一段（中间不见了的是客户撤回的，不留）；这次认出是自己发的（上次当成了收到的）也不留
      const inView = new Set(view);
      const first = st.view.findIndex((h) => inView.has(h));
      const own = new Set(msgs.filter((m) => m.out && m.id.startsWith('true_')).map((m) => msgHash(accId, 'false_' + m.id.slice(5))));
      const kept = (first < 0 ? st.view : st.view.slice(0, first)).filter((h) => !own.has(h) && st.items.has(h));
      // 只限制留下的旧消息，这次读到的一条不少；轻量号一次读到的多，按上次的条数留
      const room = Math.max(0, Math.max(KEEP_VIEW, st.view.length) - view.length);
      if (room && kept.length) view = [...kept.slice(-room), ...view];
    }
    // 刚打开（切回、重启后）这个对话：读页面只读得到最后 20 条，以前翻译栏上更早的译文按存的记录补在上面
    if (newChat && chat) view = [...this.restore(accId, st, chat, view, msgs, isTitleOnly), ...view];
    const changed = newChat || filled || fresh.length > 0 || view.join() !== st.view.join() || st.title !== (read.title || '');
    st.chat = chat;
    st.baseChat = baseChat;
    st.rawChat = rawChat;
    st.rawMsgIds = tailRawIds;
    st.group = group;
    st.title = read.title || '';
    st.recent = recent;
    st.view = view;
    st.seen = hs;
    st.newest = newChat ? newest : Math.max(st.newest, newest);
    if (chat) this.keepView(accId, st, chat);
    this.pump();
    return changed;
  }

  // 有结果（翻好、翻错、不用翻）或正在翻的这条，页面上的文字真的变了（见 retold）：WhatsApp 展开了「阅读更多」，或者客户改了消息。
  // 又折回去的（见 folded）：原文、译文都留着展开时的，不重翻。
  // 手动改过的译文不盖掉（shen 2026-10-25）：原文换成新的，按新原文也存一份，要重翻用户自己点「纠错」。
  // 别的清掉旧结果，按新文字认（见 settle）；正在翻的那次结果不要（见 run 的 stale）。返回 true 表示要刷新
  retext(accId, st, item, text, opts) {
    if (folded(text, item.text)) return false;
    const was = item.text;
    item.text = text;
    delete item.k; // 补回来的旧消息带着旧原文的 hash
    if (item.edited) { if (item.tr) this.save(accId, item); return true; }
    // 从折起来的那段展开：翻好以后按折起来的文字也存一份全文的译文，重启后还没展开时就显示全文的
    item.short = folded(was, text) ? was : '';
    Object.assign(item, { tr: '', err: '', errKind: '', errCode: '', errBtn: '', warn: [], note: '', fixed: false, via: null, suggest: '', suggestVia: null, suggestWarn: [], tries: 0, bg: false });
    if (item.state === 'running') return true;
    // 排着还没开始翻的（用户点了纠错、重新翻译）：拿掉，用户点的马上按新文字翻
    const i = this.queue.findIndex((q) => q.accId === accId && q.h === item.h && !q.taken);
    const pending = i >= 0 ? this.queue.splice(i, 1)[0] : null;
    if (pending && pending.manual) this.stale(pending, st, item);
    else this.settle(accId, st, item, opts);
    return true;
  }

  // 文字变了的这条按新文字认：不用翻的、按新文字存过译文的直接用（来回变不会每次都重翻）；
  // 别的开着自动翻译就马上排上（不受 1000 字的自动上限，照常算每分钟、每天的条数，每条最多 5 次），不然留「翻译」按钮
  settle(accId, st, item, opts) {
    item.state = 'manual';
    if (noTr(item.text)) { item.state = 'skip'; return; }
    const saved = this.deps.store && item.ck ? this.deps.store.get(accId, item.ck, item.text) : null;
    if (saved) {
      const tr = saved.edited || this.keepGist(item.text) ? saved.tr : dropGist(saved.tr);
      Object.assign(item, { state: 'done', tr, edited: !!saved.edited, fixed: !!saved.fixed, via: viaOf(saved), warn: [] });
      return;
    }
    item.redo = (item.redo || 0) + 1;
    if (!opts || !opts.auto || item.redo > RETEXT_MAX) return;
    item.grown = true;
    this.queueAuto(accId, st, item, opts, st.recent);
  }

  // 翻的时候页面上的文字变了：这次的结果不要。手动改过的留着原来的译文；用户点的马上按新文字再翻，自动的按 settle 再排
  stale(job, st, item) {
    item.bg = false;
    if (item.edited) { item.state = 'done'; return; }
    if (job.manual && !noTr(item.text)) {
      item.state = 'queued';
      this.queue.unshift({ accId: job.accId, h: job.h, manual: true, context: job.context });
      return;
    }
    this.settle(job.accId, st, item, st.opts);
  }

  // 按文字没找到译文时：翻译栏的记录里有同一条消息（消息编号一样），以前翻过，只是这次页面上读到的文字有细微差别
  // （不可见字符、空格、弯引号）：用原来的译文，再按这次的文字存一份，以后直接认得。
  // 文字真的不一样了（客户改了消息，或页面多出别的内容）：照旧重翻，日志里记一行（只有字数，不记内容）
  sameMessage(accId, item, views) {
    const store = this.deps.store;
    if (!store.getView || !item.text) return null;
    let map = views.get(item.ck);
    if (!map) { map = new Map(store.getView(accId, item.ck).map((x) => [x.h, x])); views.set(item.ck, map); }
    const x = map.get(item.h);
    if (!x || x.k === textKey(item.text)) return null;
    const rec = store.getKey(accId, item.ck, x.k);
    if (!rec) return null;
    // 这次读到的是记录里那条长消息折起来的样子（见 folded）：一样用全文的译文
    if (typeof rec.text === 'string' && rec.text && (skel(rec.text) === skel(item.text) || folded(item.text, rec.text))) {
      store.putKey(accId, item.ck, textKey(item.text), { tr: rec.tr, text: item.text, edited: rec.edited, fixed: rec.fixed, via: viaOf(rec) });
      (this.deps.log || console.log)(`译文记录：同一条消息读到的文字有细微差别（格式差别：${formatDiff(rec.text, item.text)}），沿用原来的译文`);
      return store.getKey(accId, item.ck, textKey(item.text));
    }
    if (!this.changed.has(item.h)) {
      this.changed.add(item.h);
      if (this.changed.size > 500) this.changed.delete(this.changed.values().next().value);
      (this.deps.log || console.log)(`译文记录：同一条消息的文字和上次不一样（上次${typeof rec.text === 'string' && rec.text ? ` ${rec.text.length} 字` : '没存原文'}，这次 ${item.text.length} 字），重新翻译`);
    }
    return null;
  }

  // 打开对话时有客户消息没认出译文：日志记一行（只有个数和消息编号的形状，不含内容），真机上翻了又翻时用来看是哪一种
  logLook(accId, chat, msgs, look) {
    const ids = msgs.filter((m) => !m.out).map((m) => m.id);
    const shapes = [...new Set(ids.map(idShape))];
    const shape = !shapes.length ? '无' : shapes.length > 1 ? '混合' : shapes[0];
    const chats = new Set(msgs.map((m) => chatOf(m.id))).size;
    const info = this.deps.store.info(accId, chat);
    if (!info.records && !info.unread && !look.seen) return; // 这个对话本来就没翻过：第一次打开，不用记
    (this.deps.log || console.log)(`译文记录：打开对话，新读到客户消息 ${look.hit + look.same + look.miss} 条，认出 ${look.hit} 条，细微差别认出 ${look.same} 条，没认出 ${look.miss} 条（以前在翻译栏记录里见过 ${look.seen} 条）；记录 ${info.records} 条${info.unread ? '，文件读不了' : ''}；编号${shape}，${chats} 个对话编号`);
  }

  canon(accId, ck) {
    const store = this.deps.store;
    return store && store.canon ? store.canon(accId, ck) : ck;
  }

  // 认出同一个对话的两个编号：
  // a. 一次读到的私聊里两种编号都有（手机号的和隐私编号的，比如客户的消息是 @c.us、自己刚发的是 @lid）；
  // b. 一条客户消息以前在另一个编号下见过（这次运行里看 st.items，重启后看存着的最近消息索引）。
  //    页面编号没有前缀时对话按标题认：标题变了（顶栏读到的变了、改了备注名）也这样归到原来的对话，不重翻。
  // 每条读到的客户消息都记进索引（只有 hash），以后换了编号也认得出
  // pair：readOpenChat 核对过是同一个人的 { pn, lid }。只有带它、而且消息里正好是这两个编号时，才把两个编号认成一个对话（情形 a）
  learnAlias(accId, st, msgs, isTitleOnly = false, subKey = '', baseChat = '', pair = null) {
    const store = this.deps.store;
    if (isTitleOnly) {
      let titleChangedSameChat = !!(st.chat && subKey && subKey === st.chat && st.baseChat && baseChat && baseChat !== st.baseChat);
      if (store && store.markSeen && subKey) {
        const canonSub = store.canon ? store.canon(accId, subKey) : subKey;
        for (const m of msgs) {
          if (!keyedId(m.id)) continue;
          const h = msgHash(accId, m.id);
          store.markSeen(accId, h, canonSub);
        }
      }
      if (titleChangedSameChat) (this.deps.log || console.log)('译文记录：同一个对话换了编号，沿用原来的译文');
      return;
    }
    if (!store || !store.link) return;
    let learned = false;
    const both = pairChats(msgs, pair);
    if (both && store.link(accId, chatHash(accId, both.pn), chatHash(accId, both.lid))) learned = true;
    for (const m of msgs) {
      if (m.out || !shown(m) || !keyedId(m.id)) continue;
      const h = msgHash(accId, m.id);
      const ck = chatHash(accId, m.id);
      const had = this.itemOf(st, h);
      const before = (had && had.ck) || store.seenChat(accId, h);
      if (before && store.link(accId, before, ck)) learned = true;
      store.markSeen(accId, h, store.canon(accId, ck));
    }
    if (learned) (this.deps.log || console.log)('译文记录：同一个对话换了编号，沿用原来的译文');
  }

  // 存的记录里，比这次读到的都早的、有译文的消息：放回 st.items，返回它们的 hash（按原来的顺序）
  restore(accId, st, ck, view, msgs, isTitleOnly = false) {
    const store = this.deps.store;
    if (!store || !store.getView) return [];
    const saved = store.getView(accId, ck);
    if (!saved.length) return [];
    // 和这次读到的接上：记录里这次读到的第一条之前的那些；接不上（不在的时候又来了 20 多条）就整张单子都比这次早
    const inRead = new Set(view);
    // 原文的 hash；语音是新旧两种消息键（老版本存的 _view 里消息的 hash 按整条 data-id 算，和这次的对不上，按这个去重）
    const readKeys = new Set(msgs.filter((m) => !m.out).flatMap((m) => (isVoice(m) && !String(m.text || '').trim()
      ? [textKey(`voice:${msgKey(m.id)}`), textKey(`voice:${m.id}`)] : [textKey(String(m.text || ''))])));
    const at = view.length ? saved.findIndex((x) => x.h === view[0]) : -1;
    // 无前缀 DOM 标题对话与旧 _view 零衔接时禁止整表回填，防跨客残留
    if (isTitleOnly && at < 0) return [];
    const older = (at >= 0 ? saved.slice(0, at) : saved).filter((x) => !inRead.has(x.h) && (at >= 0 || !readKeys.has(x.k)));
    const out = [];
    for (const x of older) {
      if (out.includes(x.h)) continue;
      let item = st.items.get(x.h);
      if (!item) {
        const rec = store.getKey(accId, ck, x.k);
        if (!rec) continue; // 没翻过的不补
        // 原文：记录里有就带上（能展开、能纠错）；以前存的没有原文，等读到那条消息或轻量号后台补（fillItem / fillText）。
        // 语音的原文是转出来的文字，按消息编号存，hash 对不上原文
        const voice = typeof x.v === 'number';
        const text = typeof rec.text === 'string' && (voice || textKey(rec.text) === x.k) ? rec.text : '';
        const tr = rec.edited || this.keepGist(text) ? rec.tr : dropGist(rec.tr);
        item = { h: x.h, ck, k: x.k, text, t: x.t, state: 'done', tr, edited: !!rec.edited, fixed: !!rec.fixed, via: viaOf(rec), err: '', warn: [], note: '', ...(voice ? { voice: x.v } : {}) };
        st.items.set(x.h, item);
      }
      out.push(x.h);
    }
    return out.slice(-Math.max(0, KEEP_VIEW - view.length));
  }

  // 翻译栏现在显示的消息记到磁盘上（只有 hash 和时间）
  keepView(accId, st, ck) {
    const store = this.deps.store;
    if (!store || !store.putView) return;
    const list = st.view.map((h) => st.items.get(h)).filter(Boolean)
      .map((it) => ({ h: it.h, k: it.k || textKey(it.text), t: it.t || '', ...(isVoice(it) ? { v: it.voice } : {}) }));
    store.putView(accId, ck, list);
  }

  // 用户往上翻聊天记录：WhatsApp 把最下面的新消息从页面上拿掉了，读到的最后 20 条是更早的。
  // 这样的读数整个不用，翻译栏一直是对话里最新的那些，不跟着滑动变（shen 2026-10-28）。
  // 上次读到的最后一条还在、或者页面说停在最下面：照常用（最新的那条被删了也不会卡住）
  behind(st, read, hs, newest) {
    if (!st.seen.length || read.bottom === true) return false;
    if (hs.includes(st.seen[st.seen.length - 1])) return false;
    // 读到了比以前都新的消息：往上翻只会露出更早的，所以照常用（位置认错了、一下来了 20 多条也不会卡住）
    if (newest && newest > st.newest) return false;
    if (read.bottom === false) return true;
    // 页面说不清在哪：读到的最新一条比以前读到的早，或者最后一条是以前就读到过的旧消息
    if (newest && st.newest && newest < st.newest) return true;
    return hs.length > 0 && st.seen.includes(hs[hs.length - 1]);
  }

  // 切到一个对话、打开自动翻译时，这次读到的客户消息（最后 40 条）里还没翻的：
  // 最后 5 条照常自动翻（算额度）；更早的交给后台补翻（走免费的那条路，最新的先翻，不算自动翻译的额度，shen 2026-10-29）。
  // 现在没有免费的路（来财按用量花钱，#209）：后台补翻马上退回「翻译」按钮，用户点了再翻。
  // 最后 5 条里因为每分钟 20 条的上限没排上的，也交给后台补（不然一直停在「翻译」按钮）。
  // 以前翻过、存着的不算在里面；同一次运行里切走再切回也会补（hs 是这次读到的，不只是第一次见到的）
  catchUp(accId, st, hs, opts, recent = st.recent) {
    const todo = hs.slice(-KEEP_VIEW).map((h) => st.items.get(h)).filter((it) => it && (it.text || isVoice(it)) && it.state === 'manual');
    const last = todo.slice(-BACKFILL);
    for (const item of last) this.queueAuto(accId, st, item, opts, recent);
    const capped = st.paused === 'minute' ? last.filter((it) => it.state === 'manual') : [];
    for (const item of [...todo.slice(0, -BACKFILL), ...capped].reverse()) this.queueSlow(accId, item, recent);
  }

  // 语音转文字要花钱：更早的语音不在后台补，留着「转文字」按钮
  queueSlow(accId, item, recent) {
    if (item.state !== 'manual' || !item.text || item.text.length > AUTO_MAX_CHARS) return;
    item.state = 'queued';
    item.bg = true; // 还没轮到：翻译栏照常显示「翻译」（见 viewOf），真开始翻才显示「翻译中…」
    this.queue.push({ accId, h: item.h, slow: true, context: contextFrom(recent, item.h) });
  }

  // 打开自动翻译：当前对话里没翻的补上（同 catchUp）
  backfill(accId, opts) {
    const st = this.acc(accId);
    this.catchUp(accId, st, st.seen, { ...opts, auto: true });
    this.pump();
  }

  // 用户点“翻译”或“纠错”：不受自动翻译的上限限制。fix=true 用更仔细的校对提示词重翻（会替换手动改过的）
  manual(accId, h, fix = false) {
    const st = this.accs.get(accId);
    const item = st && this.itemOf(st, h);
    if (!item || (!item.text && !(isVoice(item) && item.src)) || item.state === 'running' || item.state === 'skip') return false; // 补回来的旧译文还没补上原文的，不能重翻
    if (!item.text && !this.deps.transcribe) return false;
    if (item.state === 'wait') this.waits = this.waits.filter((w) => !(w.accId === accId && w.h === h)); // 等着自动重翻的：现在就翻，不再等
    if (item.state === 'queued') {
      // 在后台慢慢补的那条（或排着自动重翻的）用户等不及点了：插到最前面马上翻
      const i = this.queue.findIndex((q) => q.accId === accId && q.h === h && (q.slow || q.retry));
      if (i < 0) return false;
      this.queue.splice(i, 1);
    }
    // 「暂不支持××」时点的是「下载××」：转文字前先下这种语言的语言包
    if (item.errKind === 'lang' && item.errCode && item.errBtn) { item.want = item.errCode; item.wantBtn = item.errBtn; } else { item.want = ''; item.wantBtn = ''; }
    item.state = 'queued';
    item.bg = false;
    item.err = '';
    item.errKind = '';
    item.errCode = '';
    item.errBtn = '';
    item.tries = 0; // 用户自己点的：之前自动重翻过几次不再算
    // 往上翻看到的旧消息：上下文用它在页面上前面的几条，不用对话最新的
    this.queue.unshift({ accId, h, manual: true, fix: fix === true, context: item.hist ? item.ctx || [] : this.contextOf(accId, h) });
    this.pump();
    return true;
  }

  // 登录团队后：因为“先登录团队 / 来财没开通”失败的消息自动重翻一次。
  // 别的原因（额度、网络……）失败的不动。opts: { dailyCap, kinds（哪几类报错，默认只有 auth）, match(errKind, errCode) -> 要不要重翻 }
  // 正显示在面板上的：照自动翻译的上限排队（超了就退回“翻译”按钮，不再显示旧报错）；
  // 别的对话里的：直接忘掉，下次打开那个对话按新消息处理。返回改动了的号
  retryKeyErrors(opts = {}) {
    const kinds = Array.isArray(opts.kinds) ? opts.kinds : ['auth'];
    const touched = [];
    for (const [accId, st] of this.accs) {
      let hit = false;
      for (const [h, item] of [...st.items]) {
        if (item.state !== 'error' || !kinds.includes(item.errKind)) continue;
        if (opts.match && !opts.match(item.errKind, item.errCode)) continue;
        hit = true;
        item.err = ''; item.errKind = ''; item.errCode = ''; item.errBtn = '';
        // 纠错失败的：原来的译文还在，直接恢复，不再请求
        if (item.tr) { item.state = 'done'; continue; }
        if (!st.view.includes(h)) { st.items.delete(h); continue; }
        if (this.canAuto(st, opts.dailyCap ?? Infinity)) {
          this.takeAuto(st);
          item.state = 'queued';
          this.queue.push({ accId, h, context: this.contextOf(accId, h) });
        } else item.state = 'manual';
      }
      // 往上翻看到的旧消息：退回「翻译」按钮（不自动翻）
      for (const item of st.hist.values()) {
        if (item.state !== 'error' || !kinds.includes(item.errKind) || (opts.match && !opts.match(item.errKind, item.errCode))) continue;
        hit = true;
        item.err = ''; item.errKind = ''; item.errCode = ''; item.errBtn = '';
        item.state = item.tr ? 'done' : 'manual';
      }
      if (hit) touched.push(accId);
    }
    if (touched.length) this.pump();
    return touched;
  }

  // 纠错建议：采用（替换译文）或不用
  suggestion(accId, h, take) {
    const st = this.accs.get(accId);
    const item = st && this.itemOf(st, h);
    if (!item || !item.suggest) return false;
    if (take) {
      item.tr = item.suggest;
      item.edited = false;
      item.fixed = true;
      const baseWarn = Array.isArray(item.suggestWarn) ? item.suggestWarn : [];
      item.warn = baseWarn.filter((w) => typeof w === 'string' && w);
      item.via = item.suggestVia || item.via;
      this.save(accId, item);
    }
    item.suggest = '';
    item.suggestVia = null;
    item.suggestWarn = [];
    this.onChange(accId);
    return true;
  }

  // 用户手动改译文：保留，自动翻译不会再覆盖
  edit(accId, h, text) {
    const st = this.accs.get(accId);
    const item = st && this.itemOf(st, h);
    const t = String(text || '').slice(0, 4000);
    if (!item || !t.trim() || item.state === 'queued' || item.state === 'running' || item.state === 'skip') return false;
    item.tr = t; item.state = 'done'; item.err = ''; item.warn = []; item.edited = true; item.suggest = ''; item.suggestVia = null; item.suggestWarn = [];
    this.save(accId, item);
    this.onChange(accId);
    return true;
  }

  // 气泡译文的编辑小窗要的（见 translate-ipc.js 的 trEdit）：翻译栏里的或往上翻看到的都找，不带 data-id。
  // rows：翻译时间、用时、模型（tr-info.js 算好，小窗只管画）。找不到返回 null
  entry(accId, h) {
    const st = this.accs.get(accId);
    const item = st && typeof h === 'string' ? this.itemOf(st, h) : null;
    if (!item) return null;
    const state = (item.state === 'queued' && item.bg) || item.state === 'wait' ? 'manual' : item.state;
    return {
      h, state, orig: !!item.text, tr: item.tr || '', edited: !!item.edited, fixed: !!item.fixed, suggest: item.suggest || '',
      err: item.state === 'error' ? item.err || '翻译失败' : '',
      rows: TrInfo.rows(cleanVia(item.via)),
    };
  }

  // 译文和原文写到磁盘（手动改的、纠错采用的也存）
  save(accId, item) {
    if (this.deps.store && item.ck) this.deps.store.putKey(accId, item.ck, item.k || textKey(item.text), { tr: item.tr, text: item.text, edited: item.edited, fixed: item.fixed, via: item.via });
  }

  // 补回来时没有原文的旧消息：原文对得上（hash 一样）就补到这条上，也补进磁盘的记录
  // quiet：读页面时一次补好几条，由 ingest 的返回值统一刷新
  fillItem(accId, item, text, quiet = false) {
    if (item.text || !item.k || !text.trim() || textKey(text) !== item.k) return false;
    item.text = text;
    if (this.deps.store && item.ck) this.deps.store.fillText(accId, item.ck, item.k, text);
    if (!quiet) this.onChange(accId);
    return true;
  }

  // 轻量号后台补原文（见 trfill.js）补进了磁盘：正显示着的同一条也补上，不用重开对话
  fillText(accId, ck, k, text) {
    const st = this.accs.get(accId);
    if (!st) return;
    const c = this.canon(accId, ck);
    for (const item of st.items.values()) if (this.canon(accId, item.ck) === c && item.k === k && !item.text) this.fillItem(accId, item, text);
  }

  // 翻译用的上下文：这条消息之前的最近几条（不传 h 就是整个对话最近几条，写回复时用）
  // 当前对话最近读到的几条（双方，从旧到新，最多 40 条，没转文字的语音是「[语音]」）：[{ out, text }]。「AI 回复」用
  // 「AI 回复」另外读的一段（最近 40 条）是不是现在这个对话：上次读到的最后一条在里面才算
  sameChat(accId, msgs) {
    const st = this.accs.get(accId);
    if (!st || !st.recent.length || !Array.isArray(msgs)) return false;
    const last = st.recent[st.recent.length - 1].h;
    return msgs.some((m) => m && m.id && msgHash(accId, m.id) === last);
  }

  recentOf(accId) {
    const st = this.accs.get(accId);
    return st ? st.recent.map(({ out, text, at, img, cap }) => ({ ...(at ? { out, text, at } : { out, text }), ...(img ? { img, cap } : {}) })) : [];
  }

  lastIncomingHash(accId) {
    const st = this.accs.get(accId);
    if (!st) return '';
    for (let i = st.recent.length - 1; i >= 0; i--) {
      if (!st.recent[i].out) return st.recent[i].h || '';
    }
    return '';
  }

  contextOf(accId, h) {
    const st = this.accs.get(accId);
    return st ? contextFrom(st.recent, h) : [];
  }

  // 同时最多翻几条：deps.parallel() 说了算（登录着团队 3 条，没登录 1 条，见 translate-ipc.js）
  maxParallel() {
    const n = this.deps.parallel ? Number(this.deps.parallel()) : 1;
    return Number.isFinite(n) ? Math.min(MAX_PARALLEL, Math.max(1, Math.floor(n))) : 1;
  }

  // 从队列里取下一条开始翻，直到占满能同时翻的条数。
  // 新消息、用户点的、最近 5 条（非后台的）先取，最多 maxParallel() 条；
  // 后台补翻用自己的通道，和别的加起来最多 3 条，不隔时间；
  // 位置都被后台补翻占着时来了别的：让出一条后台补翻（取消它，放回队列前面，等会儿再翻）
  pump() {
    const max = this.maxParallel();
    for (;;) {
      const now = Date.now();
      const fg = this.active - this.slowRun.size;
      const next = fg < max ? this.queue.find((q) => !q.slow && !q.taken && !(q.after > now)) : null;
      if (next) {
        if (this.active >= MAX_PARALLEL) { if (next.after) return; this.yieldSlow(); } // 说过忙、等着重试的不抢后台的位置（不然每 700 毫秒取消一条）
        if (this.active >= MAX_PARALLEL) return; // 让出来的那条还在收尾：它结束时会再来
        this.start(next);
        continue;
      }
      // 刚才说忙的那条：到时间再来
      const later = this.queue.filter((q) => !q.slow && !q.taken && q.after > now).map((q) => q.after);
      if (later.length && !this.retryTimer) this.retryTimer = setTimeout(() => { this.retryTimer = null; this.pump(); }, Math.max(0, Math.min(...later) - now));
      if (this.active >= MAX_PARALLEL) return;
      // 后台补翻停着（刚失败、等着接着补）时不取补翻的
      const slow = this.bgUntil ? null : this.queue.find((q) => q.slow && !q.taken);
      if (!slow) return;
      this.start(slow);
    }
  }

  // 让出一条正在翻的后台补翻：最后开始的那条（它最晚翻完）
  yieldSlow() {
    const jobs = [...this.slowRun].filter((j) => !j.yielded);
    const job = jobs[jobs.length - 1];
    if (!job) return;
    job.yielded = true;
    job.ctl.abort();
    // 取消的那条要等通道收尾才真的空出来；先算它已经让出，不然新的要等它
    this.slowRun.delete(job);
    this.active -= 1;
    job.released = true;
  }

  // 转文字的那条道：一次一条。下载、解码、转写都在这里等，不挡文字翻译；转出来的文字回到翻译队列
  async vpump() {
    if (this.vrunning) return;
    this.vrunning = true;
    try {
      while (this.vq.length) {
        const job = this.vq.shift();
        const st = this.accs.get(job.accId);
        const item = st && this.itemOf(st, job.h);
        if (!item || item.state !== 'queued' || item.text) continue;
        item.state = 'running';
        this.onChange(job.accId);
        // 点了「下载××」：先下语言包。下载不占这条道（几十 MB 要一会儿，别的语音照常转），下好再排回来转
        if (job.manual && item.want && this.deps.prepare) { this.prepare(job, st, item); continue; }
        item.want = ''; item.wantBtn = '';
        let v;
        try { v = await this.deps.transcribe(job.accId, item.src, item.voice, { auto: !job.manual }); } catch { v = { error: '转文字失败', kind: 'other' }; }
        if (this.accs.get(job.accId) !== st || this.itemOf(st, job.h) !== item) continue; // 号被删了或重建了
        if (v && Number.isFinite(v.seconds) && v.seconds > 0) item.voice = Math.round(v.seconds); // 网页号：WhatsApp 存的时长
        const kind = v && v.kind;
        if (item.src && item.src.dataId) {
          if (kind === 'nomedia') st.voiceFails += 1; // 只有存储里读不出下载信息才算（单条文件不对不算）
          else if (kind !== 'network' && kind !== 'other' && kind !== 'later') st.voiceFails = 0; // 读到了下载信息
        }
        if (kind === 'long' || kind === 'later') {
          // 自动转时才发现超过 5 分钟（不下载），或页面正在加载：退回按钮，退回占用的自动翻译额度
          Object.assign(item, { state: 'manual' }, kind === 'long' ? { note: 'long' } : {});
          if (st.day.n > 0) st.day.n -= 1;
          st.minute.pop();
          if (st.paused === 'day') st.paused = '';
          this.onChange(job.accId);
          continue;
        }
        const heard = (t) => { if (this.deps.store && this.deps.store.putHeard && item.ck) this.deps.store.putHeard(job.accId, item.ck, item.k, t); };
        if (!(v && typeof v.text === 'string' && v.text.trim())) {
          if (kind === 'empty') heard(''); // 没听出话：记下来，重启后不再自动转
          Object.assign(item, { state: 'error', err: (v && v.error) || '转文字失败', errKind: kind || 'other', errCode: (v && typeof v.code === 'string' && v.code) || '', errBtn: (v && typeof v.btn === 'string' && v.btn) || '' });
          this.onChange(job.accId);
          continue;
        }
        item.text = v.text.trim().slice(0, 4000);
        heard(item.text); // 先存转出来的文字：翻译失败、重启后不再重转
        if (noTrVoice(item.text)) { item.state = 'skip'; this.onChange(job.accId); continue; }
        // 回到翻译队列：用户点的排最前
        item.state = 'queued';
        if (job.manual) this.queue.unshift(job); else this.queue.push(job);
        this.onChange(job.accId);
        this.pump();
      }
    } finally {
      this.vrunning = false;
    }
  }

  // 下语言包（deps.prepare(语言代码) -> { ok } 或 { error }），这时语音行显示「下载××中…」；
  // 下好了排到转文字的道最前面，没下成显示原因，按钮还是「下载××」
  prepare(job, st, item) {
    const code = item.want;
    const btn = item.wantBtn;
    const same = () => this.accs.get(job.accId) === st && this.itemOf(st, job.h) === item && item.state === 'running' && item.want === code;
    Promise.resolve().then(() => this.deps.prepare(code)).catch(() => ({ error: '下载失败，请重试' })).then((r) => {
      if (!same()) return;
      item.want = ''; item.wantBtn = '';
      if (r && r.ok) {
        item.state = 'queued';
        this.vq.unshift(job);
        this.onChange(job.accId);
        this.vpump();
        return;
      }
      Object.assign(item, { state: 'error', err: (r && r.error) || '下载失败，请重试', errKind: 'lang', errCode: code, errBtn: btn });
      this.onChange(job.accId);
    });
  }

  start(job) {
    job.taken = true;
    job.yielded = false;
    job.released = false;
    this.active += 1;
    this.running = true;
    if (job.slow) { job.ctl = new AbortController(); job.round = this.bgRound; this.slowRun.add(job); }
    this.run(job).catch(() => {}).finally(() => {
      job.taken = false;
      if (job.slow) this.slowRun.delete(job);
      if (!job.released) this.active -= 1;
      job.released = false;
      this.running = this.active > 0;
      this.pump();
    });
  }

  // 翻一条（job 在队列里，翻完才拿掉；对方说忙就放回去，700 毫秒后再来）
  async run(job) {
    const done = () => { const i = this.queue.indexOf(job); if (i >= 0) this.queue.splice(i, 1); };
    const st = this.accs.get(job.accId);
    const item = st && this.itemOf(st, job.h);
    if (!item || item.state !== 'queued') { done(); return; }
    item.state = 'running';
    item.bg = false;
    this.onChange(job.accId);
    // 语音还没转文字：交给转文字那条道（见 vpump），转好了再回到翻译队列，不占翻译的位置
    if (isVoice(item) && !item.text) {
      done();
      item.state = 'queued'; // 在转文字那条道里排队
      this.onChange(job.accId);
      this.vq.push(job);
      this.vpump();
      return;
    }
    let r;
    const asked = item.text;
    const t0 = this.now(); // 用时：包括同时发几家、太忙重试的等待、换备用；不包括排队等的时间
    // 等了多久只给新消息的自动翻译算：用户点的、纠错、后台补翻、重翻的都不带
    const waited = Number.isFinite(job.queuedAt) && !job.manual && !job.fix && !job.slow && !job.retry ? { queuedMs: () => this.now() - job.queuedAt } : {};
    try { r = await this.deps.translate(item.text, { fix: !!job.fix, prev: job.fix ? item.tr : '', context: job.context, slow: !!job.slow, voice: isVoice(item), ...waited, ...(job.slow ? { signal: job.ctl.signal } : {}) }); } catch { r = { error: '翻译失败', kind: 'other' }; }
    if (job.yielded && !(r && r.text)) {
      // 给新消息、用户点的让了位置：回到后台队列最前面，照旧显示「翻译」
      if (this.queue.includes(job)) { item.state = 'queued'; item.bg = true; this.queue.splice(this.queue.indexOf(job), 1); this.queue.unshift(job); } else if (item.state === 'running') { item.state = 'manual'; item.bg = false; } // 让的时候后台补翻已经整体退回按钮了
      this.onChange(job.accId);
      return;
    }
    if (r && r.kind === 'busy') {
      // 用户自己在翻、或付费的那条通道正忙：等一下再来（之前翻好的译文还在，状态先回到排队）
      if (this.queue.includes(job)) { item.state = 'queued'; job.after = Date.now() + BUSY_RETRY; }
      return;
    }
    const kept = this.queue.includes(job); // 后台补翻整体退回按钮时，排着的（包括正在翻的）都拿掉了
    done();
    if (this.accs.get(job.accId) !== st) return; // 号被删了或重建了
    if (item.text !== asked) { this.stale(job, st, item); this.onChange(job.accId); return; } // 翻的时候文字变了（见 retext）
    const via = r && r.text ? { at: this.now(), ms: Math.max(0, Math.round(this.now() - t0)), name: r.provider || '', model: r.model || '', fix: !!job.fix } : null;
    if (r && r.text && job.fix && item.edited) { item.state = 'done'; item.suggest = r.text; item.suggestVia = via; item.suggestWarn = Array.isArray(r.warn) ? r.warn : []; item.err = ''; } // 手动改过的：纠错结果只当建议，让用户选
    else if (job.retry && !(r && r.text)) this.retryFailed(job, item, r);
    else if (job.slow && !(r && r.text)) this.bgFailed(job, item, r, kept);
    else if (!(r && r.text) && !job.manual && !job.fix && this.retryLater(job, item, r)) { /* 自动翻译暂时失败：过一会儿再翻 */ }
    else if (r && r.text) {
      if (job.slow && !job.retry && job.round === this.bgRound) this.bgFails = 0; // 后台补翻这一轮翻成一条：重新计数（停下以前开始、晚回来的不算）
      item.state = 'done'; item.tr = r.text; item.warn = r.warn || []; item.err = ''; item.edited = false; item.fixed = !!job.fix; item.suggest = ''; item.suggestVia = null; item.suggestWarn = []; item.via = via; this.save(job.accId, item);
      if (item.short && this.deps.store && item.ck) this.deps.store.putKey(job.accId, item.ck, textKey(item.short), { tr: item.tr, text: item.short, fixed: item.fixed, via });
      item.tries = 0;
    }
    else this.showError(item, r);
    this.onChange(job.accId);
  }

  showError(item, r) {
    item.state = 'error'; item.err = (r && r.error) || '翻译失败'; item.errKind = (r && r.kind) || 'other';
  }

  // 自动翻译（新消息、最近 5 条、语音转出来的文字）暂时失败：先显示「翻译」按钮，过一会儿走和第一次一样的路再翻。
  // 登录、额度、内容、语言、设置这类再翻也一样的不重翻（没登录的登录后由 retryKeyErrors 重翻）。返回 true 表示排上了
  retryLater(job, item, r) {
    const kind = (r && r.kind) || 'other';
    if (!TEMP_FAIL.has(kind)) return false;
    const n = item.tries || 0;
    const ms = this.retryDelay(n);
    if (ms < 0) return false;
    item.tries = n + 1;
    item.state = 'wait';
    item.bg = false;
    this.waits.push({ accId: job.accId, h: job.h, at: Date.now() + ms, context: job.context });
    this.armWait();
    return true;
  }

  // 自动重翻又失败：还是暂时的就再等（最多 3 次），否则显示报错和「重试」
  retryFailed(job, item, r) {
    if (!this.retryLater(job, item, r)) this.showError(item, r);
  }

  // 后台补翻失败：暂时的（网络、超时……）整个后台补翻先停，10 秒、30 秒、90 秒后接着补，失败的那条排最前；
  // 连着再失败 3 轮，或者是再翻也一样的（没有免费的路、没登录……），才全部退回「翻译」按钮，下次切到对话再补。
  // 同时在翻的几条一起失败只算一轮（停下以前开始的再失败不算）
  bgFailed(job, item, r, kept) {
    if (!kept) { item.state = 'manual'; item.bg = false; return; } // 已经整体退回了
    const kind = (r && r.kind) || 'other';
    if (TEMP_FAIL.has(kind) && job.round !== this.bgRound) { this.requeueBg(job, item); return; }
    const ms = TEMP_FAIL.has(kind) ? this.retryDelay(this.bgFails) : -1;
    if (ms < 0) { this.bgFails = 0; this.bgUntil = 0; this.bgRound += 1; this.slowFailed(item); return; }
    this.bgFails += 1;
    this.bgRound += 1;
    this.bgUntil = Date.now() + ms;
    this.requeueBg(job, item);
    this.armWait();
  }

  // 放回后台队列最前面，照旧显示「翻译」
  requeueBg(job, item) {
    item.state = 'queued';
    item.bg = true;
    this.queue.unshift(job);
  }

  // 后台补翻放弃（见 bgFailed）：不显示报错，这条和排着的都退回「翻译」按钮，
  // 不再一条条去试（节点挂了时每条要等 30 秒，会一直占着翻译）；下次切到对话再补
  slowFailed(item) {
    item.state = 'manual';
    item.bg = false;
    this.queue = this.queue.filter((q) => {
      if (!q.slow) return true; // 自动重翻的（不是 slow）各自算次数
      const it = this.accs.get(q.accId)?.items.get(q.h);
      if (it && it.state === 'queued') { it.state = 'manual'; it.bg = false; this.onChange(q.accId); }
      return false;
    });
  }

  // 正常读到的（st.items）或往上翻看到的（st.hist）
  itemOf(st, h) {
    return st.items.get(h) || st.hist.get(h);
  }

  // 译文显示在消息下面、用户往上翻聊天记录时：屏幕上看得到的客户消息（vis，wa-page.js 读的）各显示什么。
  // 读页面只读最后 20 条，往上翻时那次读数也整个不用（见 behind），所以更早的消息在这里另外认：
  // 已经在翻译栏里的直接用；存过译文的（按原文、翻译栏记录、语音按消息编号）显示译文；没翻过的只给「翻译」按钮，
  // 点了才翻（manual），不自动翻、不算自动翻译的额度。这些不进翻译栏（st.view），只记在 st.hist（最多 HIST_MAX 条）。
  // 返回 Map h -> 条目
  history(accId, vis) {
    const st = this.acc(accId);
    const out = new Map();
    const msgs = (Array.isArray(vis) ? vis : []).filter((m) => m && typeof m.id === 'string');
    const views = new Map();
    let redo = false;
    msgs.forEach((m, i) => {
      if (m.out || !shown(m)) return;
      const h = msgHash(accId, m.id);
      let item = st.items.get(h);
      if (!item && st.hist.has(h)) {
        item = st.hist.get(h);
        st.hist.delete(h); st.hist.set(h, item); // 又看到了：挪到最后
        // 还没翻的：页面上的文字变了（刚加进来时还没显示全）就用新的；又折回去的还用展开的
        if (item.state === 'manual' && item.text && !isVoice(item) && String(m.text).trim() && !folded(String(m.text), item.text)) item.text = String(m.text);
      }
      // 翻好的这条文字真的变了（往上翻时点开了「阅读更多」）：和 ingest 一样重翻
      if (item && retold(item, String(m.text)) && this.retext(accId, st, item, String(m.text), st.opts)) redo = true;
      if (!item) {
        const context = msgs.slice(Math.max(0, i - CONTEXT_N), i).filter((x) => String(x.text || '').trim()).map((x) => ({ out: !!x.out, text: String(x.text).slice(0, 1000) }));
        item = this.histItem(accId, m, h, views, context, st);
        st.hist.set(h, item);
      }
      out.set(h, item);
    });
    // 超了先删最早看到的；正在翻的留着
    if (st.hist.size > HIST_MAX) {
      for (const [h, it] of [...st.hist]) {
        if (st.hist.size <= HIST_MAX) break;
        if (it.state !== 'queued' && it.state !== 'running') st.hist.delete(h);
      }
    }
    if (redo) this.pump();
    return out;
  }

  // 往上翻看到的一条旧消息：和 ingest 一样从存的记录里认，认不出就是「翻译」按钮
  histItem(accId, m, h, views, ctx, st = null) {
    const store = this.deps.store;
    const mc = chatOf(m.id);
    const titleOnly = !REAL_JID.test(mc) && String(mc).startsWith('chat:');
    const mapped = titleOnly && st ? ((st.msgSubKeys && st.msgSubKeys.get(h)?.ck) || st.chat) : '';
    const item = { h, ck: mapped ? this.canon(accId, mapped) : this.canon(accId, chatHash(accId, m.id)), text: String(m.text), t: hhmm(m.t), state: 'manual', tr: '', err: '', warn: [], note: '', hist: true, ctx };
    if (isVoice(m)) {
      Object.assign(item, { text: '', voice: m.voice, src: m.src || webSrc(m), k: textKey(`voice:${msgKey(m.id)}`) });
      const saved = store ? store.getKey(accId, item.ck, item.k) : null;
      if (saved && typeof saved.text === 'string' && saved.text.trim()) {
        const tr = saved.edited ? saved.tr : dropGist(saved.tr);
        return Object.assign(item, { state: 'done', text: saved.text, tr, edited: !!saved.edited, fixed: !!saved.fixed, via: viaOf(saved), warn: [] });
      }
      const heard = store && store.getHeard ? store.getHeard(accId, item.ck, item.k) : null;
      if (heard !== null && !heard.trim()) return Object.assign(item, { state: 'error', err: '没听出说的话', errKind: 'empty' });
      if (heard !== null) return Object.assign(item, { text: heard, state: noTrVoice(heard) ? 'skip' : 'manual' });
      if (item.voice > VOICE_MAX_S) item.note = 'long';
      return item;
    }
    if (noTr(item.text)) { item.state = 'skip'; return item; }
    const saved = store ? store.get(accId, item.ck, item.text) || this.sameMessage(accId, item, views) : null;
    if (saved) {
      const tr = saved.edited || this.keepGist(item.text) ? saved.tr : dropGist(saved.tr);
      Object.assign(item, { state: 'done', tr, edited: !!saved.edited, fixed: !!saved.fixed, via: viaOf(saved), warn: [] });
    }
    return item;
  }

  // 仅供主进程内部模块（如 AI 回复核对 CRM 客户）同步读取当前对话原始标识，绝不传给渲染层
  chatMetaOf(accId) {
    const st = this.accs.get(accId);
    if (!st) return { chatKey: '', jid: '', title: '', group: false, msgIds: [] };
    return { chatKey: st.chat || '', jid: st.rawChat || '', title: st.title || '', group: !!st.group, msgIds: Array.isArray(st.rawMsgIds) ? [...st.rawMsgIds] : [] };
  }

  // 给悬浮窗看的：当前对话里收到的消息（不含 data-id）
  viewOf(accId) {
    const st = this.accs.get(accId);
    if (!st) return { title: '', items: [], paused: '', chatKey: '' };
    return {
      title: st.title,
      // 对话的 hash（记住客户语言用），不含号码
      chatKey: st.chat || '',
      paused: st.paused,
      today: st.day.n,
      items: st.view.map((h) => st.items.get(h)).filter(Boolean)
        .map(({ h, text, t, state, bg, tr, err, errCode, errBtn, wantBtn, warn, note, edited, fixed, suggest, voice, via }) => ({ h, text, t, state: (state === 'queued' && bg) || state === 'wait' ? 'manual' : state, tr, err, code: errCode || '', btn: errBtn || '', busy: wantBtn ? `${wantBtn}中…` : '', warn, note, edited: !!edited, fixed: !!fixed, suggest: suggest || '', voice: typeof voice === 'number' ? voice : null, via: cleanVia(via) })),
    };
  }
}

// 读到的消息 -> 「AI 回复」看的聊天：[{ out, text, at? }]，没转文字的语音是「[语音]」，空的不要
const aiMsgs = (msgs) => (Array.isArray(msgs) ? msgs : [])
  .filter((m) => m && (String(m.text || '').trim() || isVoice(m) || isImg(m)))
  .map((m) => {
    const at = msgAt(m);
    const row = isImg(m) ? { out: false, ...imgRow(m) } : { out: !!m.out, text: String(m.text || '').trim() ? String(m.text).slice(0, 1000) : '[语音]' };
    if (at) row.at = at;
    return row;
  });

// 一条语音已经转出来的文字（AI 接口读聊天时用），没转过、没听出话是 ''
function voiceText(store, accId, dataId) {
  const ck = store.canon(accId, chatHash(accId, dataId));
  const k = textKey(`voice:${msgKey(dataId)}`);
  const saved = store.getKey(accId, ck, k);
  return String((saved && saved.text) || store.getHeard(accId, ck, k) || '').trim();
}

module.exports = { FloatCore, noTrVoice, voiceText, aiMsgs, inlineEntry, busyText, inlineClicks, viaOf, fromLite, liteText, hashOf, chatOf, msgKey, msgHash, noWords, dropGist, PER_MINUTE, BACKFILL, AUTO_MAX_CHARS, VOICE_MAX_S, VOICE_TRIP };
