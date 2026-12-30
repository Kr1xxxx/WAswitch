// 给 AI 的脚本用的函数表（wa.xxx）：名字、参数、说明、做什么都在这一处。
// 工具说明（text.js）从这里生成，脚本调用（server.js → sandbox.js）也从这里分发，所以说明和实际不会对不上。
//   act: true 的会改东西，act 和 operate 工具能用；op: true 的直接点页面，只有 operate 能用；其余只读，都能用。
//   发消息不在这里：是单独的 send 工具（send()），这样 AI 软件可以只在发消息时问用户。
// 参数按顺序给，或者给一个对象都行：wa.messages('Sales DE', 'Anna', 50)、wa.messages({ account: 'Sales DE', chat: 'Anna', limit: 50 })。
// 出错时抛出的话直接给 AI 看：写清为什么、下一步怎么办。
const { zoneOfNumber } = require('../customer-time');
const { searchCustomers } = require('./customers');
const { editCustomer } = require('./customer-edit');
const { crmRow, editCrm } = require('./crm-edit');
const { normLang, phoneDigits, localNow, daypart, LANG_NAMES, PLAIN_MODE } = require('./helpers');
const { matcher, fold, digits, looksLikePhone, samePhone, nearest } = require('./match');
const { Views } = require('./views');

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 和软件的「待回复」一样：超过 7 天没回的不再列
const REMOVE_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TEXT = 4000;
const CRM_WAIT_MS = 2500; // 看没回的客户时，来财这么久没回答就先不带客户资料
const CRM_NUMBERS = 200; // 一次最多拿多少个号码去来财查

const pad = (n) => String(n).padStart(2, '0');
const stamp = (ms) => {
  if (!ms) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const plus = (d) => (d ? `+${d}` : null);
// q 出现在 name 里，而且前面不是字母或数字。中文没有词的界限，出现就算
const wordIn = (q, name) => {
  if (!q) return false;
  const joined = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(q);
  for (let i = name.indexOf(q); i >= 0; i = name.indexOf(q, i + 1)) if (joined || !/[\p{L}\p{N}\p{M}]$/u.test(name.slice(0, i))) return true;
  return false;
};
const count = (v, dflt, max) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : dflt; };

// 太长就不做，不悄悄截断：截了客户会收到半句话
const fits = (s) => { if (s.length > MAX_TEXT) throw new Error(`文字有 ${s.length} 个字，一次最多 ${MAX_TEXT} 个。请分成几段。`); return s; };
// 去掉控制字符（换行、制表符保留）和改变文字方向的隐藏字符，统一换行符。AI 给的文字只当普通文字
function cleanText(text) {
  return fits(String(text || '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ''));
}

// 带国家码的号码 → 数字；单个 0 开头（本国拨号，不知道国家码）不认。和 src/chat-open.js 的 normalizePhone 一致
function normalizePhone(raw) {
  const s = String(raw || '').trim().replace(/^((?:\+|00)[\s\d.-]*)\(0\)/, '$1'); // +49 (0)151：括号里的 0 只在本国拨
  if (!/^[+\d\s().-]+$/.test(s)) return '';
  let d = s.replace(/\D/g, '');
  if (s.startsWith('+')) d = d.replace(/^0+/, '');
  else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) return '';
  return d.length >= 7 && d.length <= 15 ? d : '';
}

const READ_FAIL = {
  loading: '页面还在加载，过几秒再试',
  no_login: '要重新扫码登录',
  gone: '账号刚被删除或停用',
  empty: '对话列表是空的',
  timeout: 'WhatsApp 页面没有响应，过几秒再试',
};
const readFail = (reason) => READ_FAIL[reason] || '读不到对话列表，WhatsApp 页面可能改版了，请告诉用户';
const LOGIN_FAIL = { needs_qr: '要重新扫码登录，请用户在 WAswitch 里扫码', unknown: '页面还没加载好，过几秒再试；一直这样就请用户在 WAswitch 里点开这个号看一眼' };

const GONE = '这个账号刚被删除或停用。';
const ACKS = { '-1': 'failed', 0: 'queued', 1: 'sent', 2: 'delivered', 3: 'read', 4: 'read' };

const SEND_MAX = 20; // 一次最多几条：再多就分几次，用户看得过来
const SEND_BUDGET_MS = 42 * 1000; // 多数 AI 软件一次最多等 60 秒：到点没轮到的退回去，让它再叫一次
const RESEND_MS = 2 * 60 * 1000; // AI 软件等超时会原样再叫一次：这么久以内发过一模一样的不再发

// ctx：{ hooks, log（AiLog）, client（AI 软件的名字）, signal（停了就不再往下做）, sent（最近发过的，几次调用共用） }
class Api {
  constructor({ hooks, log, client, signal, sent = new Map(), views = new Views(), now = Date.now }) {
    Object.assign(this, { hooks, log, client, signal, sent, views, now, seen: { chats: new Map(), lists: new Set() }, steps: new Map() });
  }

  // 这次读了什么，一句话，给「AI 操作记录」
  readText() {
    const names = [...this.seen.chats.values()];
    return [
      names.length ? `读了${names.join('、')}` : '',
      ...this.seen.lists,
    ].filter(Boolean).join('，');
  }


  // 在页面上点了、填了什么：一次调用记一条
  did(id, what) {
    const at = id ? `「${this.hooks.listAccounts().find((a) => a.id === id)?.name || id}」` : ' WAswitch 的窗口';
    this.steps.set(at, [...(this.steps.get(at) || []), what]);
    if (this.signal && this.signal.aborted) this.logSteps(); // 停下来以后才做完的那一下，单独记
  }

  logSteps() {
    for (const [at, list] of this.steps) this.log.note({ op: 'operate', client: this.client, text: `在${at}里${list.slice(0, 20).join('、')}${list.length > 20 ? `……一共 ${list.length} 下` : ''}` });
    this.steps.clear();
  }

  // ---- 找账号、找对话 ----
  account(q) {
    const list = this.hooks.listAccounts();
    if (!list.length) throw new Error('WAswitch 里还没有账号。');
    const names = () => list.map((a) => `「${a.name}」`).join('、');
    if (q === undefined || q === null || q === '') {
      if (list.length === 1) return list[0];
      throw new Error(`要写明哪个账号：${names()}`);
    }
    const s = fold(q);
    const hit = list.filter((a) => a.id === q);
    const same = hit.length ? hit : list.filter((a) => fold(a.name) === s);
    const found = same.length ? same : list.filter((a) => fold(a.name).includes(s));
    if (found.length === 1) return found[0];
    if (found.length) throw new Error(`有 ${found.length} 个账号对得上「${q}」：${found.map((a) => `${a.name}（id ${a.id}）`).join('、')}。请填 id。`);
    throw Object.assign(new Error(`没有叫「${q}」的账号。现有：${names()}`), { noAccount: true });
  }

  async ready(acc) {
    const login = await this.hooks.checkLogin(acc.id);
    if (login !== 'logged_in') throw new Error(`「${acc.name}」${LOGIN_FAIL[login] || LOGIN_FAIL.unknown}。`);
  }

  async read(acc) {
    await this.ready(acc);
    const r = await this.hooks.readChats(acc.id);
    if (!r || !r.ok) throw new Error(`「${acc.name}」${readFail(r && r.reason)}。`);
    return r;
  }

  async chat(acc, q) {
    if (q === undefined || q === null || String(q).trim() === '') throw new Error('要写明哪个对话：对话名字，或对方手机号。');
    const s = String(q).trim();
    const r = await this.read(acc);
    const same = (list) => {
      const live = list.filter((c) => !c.archived);
      return live.length ? live : list;
    };
    let found = looksLikePhone(s)
      ? r.chats.filter((c) => samePhone(s, c.number) || (looksLikePhone(c.name) && samePhone(s, c.name)))
      : same(r.chats.filter((c) => fold(c.name) === fold(s)));
    if (!found.length && !looksLikePhone(s)) {
      // 名字没有完全一样的：从某个词开头对得上的才算（「Anna」是「Anna Müller」，不是「Hannah」），并且告诉 AI 实际用的是谁
      found = same(r.chats.filter((c) => wordIn(fold(s), fold(c.name))));
      if (found.length === 1) this.warn?.(`「${acc.name}」里没有名字正好是「${s}」的对话，用的是「${found[0].name}」。不是同一个人就不要用这个结果。`);
    }
    if (found.length === 1) return found[0];
    if (found.length) throw new Error(`「${acc.name}」里有 ${found.length} 个对话对得上「${s}」：${found.slice(0, 8).map((c) => `${c.name}${c.number ? `（+${c.number}）` : ''}`).join('、')}。请写全名，重名的填手机号。`);
    const near = looksLikePhone(s) ? [] : nearest(s, r.chats, (c) => c.name);
    throw new Error(`「${acc.name}」里没找到「${s}」。${r.source === 'visible' ? '这次只读到列表最上面看得见的对话。' : ''}${near.length ? `名字相近的：${near.map((c) => `${c.name}${c.number ? `（+${c.number}）` : ''}`).join('、')}。` : `可以先用 wa.chats('${acc.name}', '名字的一部分') 找，不填账号就在全部号里找。`}`);
  }

  // ---- 只读 ----
  accounts() {
    return this.hooks.listAccounts().map((a) => ({
      id: a.id, name: a.name, showing: a.active, unreadChats: a.unread, muted: a.muted, type: a.mode === 'lite' ? 'lite' : 'web', state: stateOf(a), ...(a.problem ? { problem: a.problem } : {}),
    }));
  }

  // 一个号里没回的客户：最后一条是客户说的、不是群、没归档没静音、没在「待回复」里点过办完、7 天以内
  async waitingOf(acc) {
    const r = await this.read(acc);
    const all = r.chats.filter((c) => !c.group && c.me === false);
    const skipped = { archived: 0, muted: 0, done: 0, old: 0 };
    const t = this.now();
    const list = all.filter((c) => {
      const why = c.archived ? 'archived' : c.muted ? 'muted' : c.done ? 'done' : t - c.at > MAX_AGE_MS ? 'old' : '';
      if (why) skipped[why] += 1;
      return !why;
    });
    return { source: r.source, total: r.chats.length, list, skipped };
  }

  // 没回的客户带上最后几条和客户资料，等得最久的在前
  async waitingRows(pairs, limit) {
    const t = this.now();
    const rows = pairs.sort((a, b) => (a.chat.since || a.chat.at) - (b.chat.since || b.chat.at)).slice(0, limit);
    const cards = await this.cards(rows.map((r) => r.chat.number));
    return Promise.all(rows.map(async ({ acc, chat }) => {
      let recent = chat.recent;
      if (!recent) {
        const r = await this.hooks.readMessages(acc.id, chat, 5);
        recent = r && r.ok ? r.messages : chat.text ? [{ me: false, at: chat.at, text: chat.text }] : [];
      }
      const since = chat.since || chat.at;
      return {
        account: acc.name,
        chat: chat.name,
        number: plus(chat.number),
        waitMinutes: since ? Math.max(0, Math.round((t - since) / 60000)) : null,
        since: stamp(since),
        unread: chat.unread,
        recent: recent.map((m) => ({ me: m.me, time: stamp(m.at), text: m.text })),
        ...cards(acc.id, chat.number),
      };
    }));
  }

  async waiting({ account, limit }) {
    const accs = account ? [this.account(account)] : this.hooks.listAccounts();
    const pairs = [];
    const failed = [];
    await Promise.all(accs.map(async (acc) => {
      try { for (const chat of (await this.waitingOf(acc)).list) pairs.push({ acc, chat }); } catch (e) { failed.push(e.message); }
    }));
    if (account && failed.length) throw new Error(failed[0]);
    for (const f of failed) this.warn?.(`没读到：${f}`);
    this.seen.lists.add('看了没回的客户');
    return this.waitingRows(pairs, count(limit, 50, 200));
  }

  async chats({ account, query, unread, limit }) {
    const accs = account ? [this.account(account)] : this.hooks.listAccounts();
    const m = query ? matcher(query) : null;
    const out = [];
    const failed = [];
    await Promise.all(accs.map(async (acc) => {
      try {
        const r = await this.read(acc);
        if (r.source === 'visible') this.warn?.(`「${acc.name}」只读到列表最上面看得见的 ${r.chats.length} 个对话。`);
        for (const c of r.chats) if ((!m || m.test(c)) && (!unread || c.unread > 0)) out.push({ acc, c });
      } catch (e) { failed.push(e.message); }
    }));
    if (account && failed.length) throw new Error(failed[0]);
    for (const f of failed) this.warn?.(`没读到：${f}`);
    this.seen.lists.add('看了对话列表');
    out.sort((a, b) => b.c.at - a.c.at);
    const max = count(limit, 50, 1000);
    if (out.length > max) this.warn?.(`对得上的有 ${out.length} 个对话，只给了最近的 ${max} 个。`);
    return out.slice(0, max).map(({ acc, c }) => ({
      account: acc.name, chat: c.name, number: plus(c.number), unread: c.unread, lastTime: stamp(c.at), lastFromMe: c.me, lastText: c.text,
      ...(c.group ? { group: true } : {}), ...(c.archived ? { archived: true } : {}),
    }));
  }

  async messages({ account, chat, limit }) {
    const acc = this.account(account);
    const c = await this.chat(acc, chat);
    const n = count(limit, 30, 200);
    const r = await this.hooks.readMessages(acc.id, c, n);
    if (!r || !r.ok) {
      throw new Error(r && r.reason === 'not_open'
        ? `「${acc.name}」这次读不到「${c.name}」的消息：WhatsApp 页面可能改版了，只能读正开着的那个对话。可以在 act 里用 wa.open 打开它再读，打开后客户可能会看到已读。`
        : `「${acc.name}」读「${c.name}」失败：${readFail(r && r.reason)}。`);
    }
    this.seen.chats.set(`${acc.id}|${c.name}`, `「${c.name}」（${acc.name}）`);
    if (r.more && r.messages.length < n) {
      this.warn?.(`「${c.name}」只读到 ${r.messages.length} 条，更早的 WhatsApp 还没载入。真的需要时在 act 里用 wa.open 打开它再读，打开后客户可能会看到已读。`);
    }
    return r.messages.map((m) => ({ me: m.me, time: stamp(m.at), text: m.text, ...(m.sender ? { sender: m.sender } : {}), ...(ACKS[m.ack] ? { status: ACKS[m.ack] } : {}) }));
  }

  // 按号码找客户资料，返回 (accountId, number) => { tags?, note?, followUpAt?, … }
  async cards(numbers) {
    if (this.hooks.crmOn()) {
      const late = new Promise((r) => { setTimeout(r, CRM_WAIT_MS, { ok: false, text: '来财没及时回答' }).unref?.(); });
      const r = await Promise.race([this.hooks.crmLookup(numbers.filter(Boolean)), late]).catch(() => ({ ok: false, text: '没读到客户资料' }));
      this.noCards = r.ok ? '' : `这次没带来财的客户资料：${r.text}。`;
      if (!r.ok) { this.warn?.(this.noCards); return () => ({}); }
      return (_id, number) => {
        const c = (r.by[number] || [])[0];
        if (!c) return {};
        const { name: customer, country, stage, level, tags, note, followUpAt } = crmRow(c);
        return Object.fromEntries(Object.entries({ customer, country, stage, level, tags, note, followUpAt }).filter(([, v]) => v));
      };
    }
    const by = new Map();
    for (const c of this.hooks.listCustomers() || []) if (digits(c.phone)) by.set(`${c.accountId}|${digits(c.phone)}`, c);
    return (id, number) => {
      const c = number && by.get(`${id}|${number}`);
      if (!c) return {};
      return { ...(c.tags && c.tags.length ? { tags: c.tags } : {}), ...(c.note ? { note: c.note } : {}), ...(c.followUpAt ? { followUpAt: stamp(c.followUpAt) } : {}) };
    };
  }

  async customers({ query, tag, account, limit }) {
    const acc = account ? this.account(account) : null;
    if (this.hooks.crmOn()) return this.crmCustomers({ query, tag, account, max: count(limit, 50, CRM_NUMBERS) });
    const all = searchCustomers(this.hooks.listCustomers() || [], { query, tag, accountId: acc ? acc.id : '' });
    const max = count(limit, 50, 1000);
    if (all.length > max) this.warn?.(`对得上的有 ${all.length} 个客户，只给了前 ${max} 个。`);
    return all.slice(0, max).map((c) => ({ ...c, followUpAt: stamp(c.followUpAt) }));
  }

  // 来财的客户。来财不给整份名单：按名字、号码搜；不填 query 时，拿最近聊过的对话的号码去查
  async crmCustomers({ query, tag, account, max }) {
    const at = new Map(); // 客户 id -> 在哪个号的哪个对话里
    let list;
    if (query) {
      const r = await this.hooks.crmSearch(String(query), max);
      if (!r.ok) throw new Error('没读到来财的客户资料，过一会儿再试。');
      if (r.cloudFailed || !r.cloudSearch) this.warn?.('来财这次没回答搜索，只找了最近见过的客户。');
      list = r.customers;
    } else {
      const chats = (await this.chats({ account, limit: CRM_NUMBERS })).filter((c) => c.number && !c.group);
      const r = await this.hooks.crmLookup(chats.map((c) => digits(c.number)));
      if (!r.ok) throw new Error(`${r.text}。`);
      for (const c of chats) for (const x of r.by[digits(c.number)] || []) if (!at.has(x.id)) at.set(x.id, { x, account: c.account, chat: c.chat });
      list = [...at.values()].map((v) => v.x);
    }
    if (tag) list = list.filter((c) => (c.tags || []).some((t) => fold(t) === fold(tag)));
    if (list.length > max) this.warn?.(`对得上的有 ${list.length} 个客户，只给了前 ${max} 个。`);
    this.seen.lists.add('看了来财的客户资料');
    return list.slice(0, max).map((c) => ({ ...crmRow(c), ...(at.has(c.id) ? { account: at.get(c.id).account, chat: at.get(c.id).chat } : {}) }));
  }

  time({ number }) {
    const d = phoneDigits(number);
    const z = d && zoneOfNumber(d);
    if (!z) throw new Error('认不出这个号码的国家。要带国家码，例如 +49 151 12345678；0 开头的本地写法认不出。');
    const t = localNow(z.tz, new Date(this.now()));
    return { place: z.place, localTime: `${t.date} ${t.time}`, weekday: t.weekday, utcOffset: t.utcOffset, part: daypart(t.hour), ...(z.approx ? { approx: true } : {}) };
  }

  replies({ query, limit }) {
    const q = fold(query);
    return this.hooks.listQuickReplies()
      .filter((r) => r && r.text && (!q || fold(`${r.title || ''} ${r.text}`).includes(q)))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, count(limit, 50, 500))
      .map((r) => ({ title: r.title || '', text: r.text }));
  }

  async translate({ text, to, from, mode }) {
    const body = fits(String(text || ''));
    if (!body.trim()) throw new Error('要翻译的文字是空的。');
    const target = normLang(to);
    if (!target) throw new Error(`不认识目标语言「${to || ''}」。可以用：${LANG_NAMES.join('、')}，或 en、de、fr 这类代码。`);
    const source = from ? normLang(from) : '';
    if (source === null) throw new Error(`不认识原文语言「${from}」。可以不填，会自动认。`);
    let m = PLAIN_MODE;
    if (mode) {
      const modes = this.hooks.translateModes() || [];
      m = modes.find((x) => x && x.name === mode);
      if (!m) throw new Error(`没有叫「${mode}」的翻译模式。可以用：${modes.map((x) => x.name).join('、') || '（没有）'}，或者不填。`);
    }
    // 软件一次只翻一段：脚本里 Promise.all 一起来的按顺序排队，不让后面的等到超时
    const run = (this.translating || Promise.resolve()).then(() => {
      if (this.signal && this.signal.aborted) throw new Error('已停止'); // 脚本停了，还在排队的不再翻，不白花额度
      return this.hooks.translate({ text: body, mode: m, target, source: source || '' });
    });
    this.translating = run.catch(() => {});
    const r = await run;
    if (!r || r.error) throw new Error(`翻译失败：${(r && r.error) || '没有返回译文'}${r && r.kind === 'auth' ? '。请用户在 WAswitch 里登录团队。' : ''}`);
    if (r.warn && r.warn.length) this.warn?.(`译文里出现了原文没有的联系方式或链接：${r.warn.join('、')}，请核对。`);
    return r.text;
  }

  // ---- 动手 ----
  show({ account }) {
    const acc = this.account(account);
    if (this.hooks.activate(acc.id) === 'pending') return '用户正在打字，已在窗口顶部问要不要切换。不用再调一次。';
    return `已切到「${acc.name}」。`;
  }

  // 要打开、写草稿的那个对话。号码可以是还没聊过的（key 空着）
  async target(acc, chat) {
    const phone = looksLikePhone(chat) ? normalizePhone(chat) : '';
    if (!phone) return this.chat(acc, chat);
    const known = (await this.read(acc)).chats.filter((c) => !c.group && c.number === phone);
    return known.length === 1 ? known[0] : { key: '', name: '', number: phone };
  }

  // 发给谁。发出去就收不回，所以不猜：名字要正好一样；号码要带国家码，没带的要和列表里的整个一样
  async recipient(acc, chat) {
    const r = await this.read(acc);
    if (!looksLikePhone(chat)) {
      if (r.source === 'visible') throw new Error(`「${acc.name}」这次只读得到列表最上面的对话，不知道有没有重名的，不能按名字发。请写手机号，带国家码。`);
      const c = await this.chat(acc, chat);
      if (fold(c.name) !== fold(chat)) throw new Error(`「${acc.name}」里没有名字正好是「${chat}」的对话，最像的是「${c.name}」${c.number ? `（+${c.number}）` : ''}。确认是这个人就写全名或手机号。`);
      const same = r.chats.filter((x) => fold(x.name) === fold(c.name)); // 归档的也算：打开、放草稿时会先挑没归档的
      if (same.length > 1) throw new Error(`「${acc.name}」里有 ${same.length} 个对话叫「${c.name}」${same.some((x) => x.archived) ? '（有归档的）' : ''}：${same.map((x) => plus(x.number) || (x.group ? '群' : '没有号码')).join('、')}。请写手机号，带国家码。`);
      return c;
    }
    const full = /^[\s(]*(\+|00)[\s(]*[1-9]/.test(chat) && normalizePhone(chat);
    const number = full || digits(chat);
    const known = r.chats.filter((c) => !c.group && (c.number || (looksLikePhone(c.name) ? digits(c.name) : '')) === number);
    if (known.length === 1) return full ? { ...known[0], number } : known[0];
    if (!full) throw new Error(`「${chat}」要写全，带国家码，例如 +49 151 12345678。`);
    return { key: '', name: '', number };
  }

  async open({ account, chat }) {
    const acc = this.account(account);
    await this.ready(acc);
    const c = await this.target(acc, chat);
    await this.hooks.openChat(acc.id, c, { signal: this.signal });
    // 打开了客户就看到已读：做完马上记，脚本后来被停掉也有
    this.log.note({ op: 'open', client: this.client, text: `打开了「${nameOf(c)}」（${acc.name}）` });
    return `已在「${acc.name}」打开${whoOf(c)}的对话。`;
  }

  async draft({ account, chat, text }) {
    const acc = this.account(account);
    const body = cleanText(text);
    if (!body.trim()) throw new Error('草稿是空的。');
    await this.ready(acc);
    const c = await this.target(acc, chat);
    let old = '';
    await this.hooks.placeDraft(acc.id, c, body, { signal: this.signal, replaced: (t) => { old = t; } });
    this.log.note({ op: 'draft', client: this.client, text: `给「${nameOf(c)}」放了草稿（${acc.name}）` });
    return `草稿已放进${whoOf(c)}的输入框（${acc.name}），没有发送。${OLD_DRAFT(old)}`;
  }

  // ---- 看页面、点页面 ----
  // page 填账号就是它的 WhatsApp 页面；不填或 'WAswitch' 是软件自己的窗口
  pageId(page) {
    if (page === undefined || page === null || page === '' || fold(page) === 'waswitch') return '';
    const acc = this.account(page);
    if (acc.mode !== 'lite') return acc.id;
    if (acc.active) return '';
    throw new Error(`「${acc.name}」是轻量号，它的聊天在 WAswitch 自己的窗口里：先 wa.show('${acc.name}') 切过去，再看。`);
  }

  async page({ page }) {
    const id = this.pageId(page);
    return this.views.whole(id, await this.hooks.pageSee(id));
  }

  // 做一步，返回页面哪里变了（views.js）。出错时带着页面的（e.page），也只说哪里变了
  async step(id, run) {
    try {
      const r = await run();
      return this.views.after(id, r.text, r.note, r.inChat);
    } catch (e) {
      if (!e.page) throw e;
      throw new Error(this.views.after(id, e.page, e.message));
    }
  }

  async waitFor({ page, text, seconds }) {
    if (!String(text || '').trim()) throw new Error('要写明等什么字出现。');
    const id = this.pageId(page);
    const s = Number(seconds) >= 500 ? Number(seconds) / 1000 : seconds; // 写成毫秒了
    return this.step(id, async () => ({ text: await this.hooks.pageWaitFor(id, text, s, { signal: this.signal }) }));
  }

  async click({ page, target, right }) {
    const id = this.pageId(page);
    return this.step(id, async () => {
      const r = await this.hooks.pageClick(id, needTarget(target), { signal: this.signal, right: right === true });
      this.did(id, `点了「${r.name || target}」`);
      return r;
    });
  }

  async fill({ page, target, text }) {
    const id = this.pageId(page);
    return this.step(id, async () => {
      const r = await this.hooks.pageFill(id, needTarget(target), cleanText(text), { signal: this.signal });
      this.did(id, `填了「${r.name || target}」`);
      return r;
    });
  }

  async press({ page, key }) {
    const id = this.pageId(page);
    return this.step(id, async () => {
      const text = await this.hooks.pagePress(id, key, { signal: this.signal });
      this.did(id, `按了 ${key}`);
      return { text };
    });
  }

  async scroll({ page, direction, target }) {
    if (direction !== undefined && !['up', 'down'].includes(direction)) throw new Error("direction 填 'up' 或 'down'。");
    const id = this.pageId(page);
    return this.step(id, () => this.hooks.pageScroll(id, direction || 'down', target, { signal: this.signal }));
  }

  // ---- 发消息（send 工具） ----
  // messages：[{ account, chat, text }]，或 { account, target }：点页面上已经准备好的发送按钮（转发、图片）
  // 先把每一条都核对好，有一条不对就一条都不发。返回 { ok, text }
  async send({ messages }) {
    const list = Array.isArray(messages) ? messages : isObj(messages) ? [messages] : [];
    if (!list.length) throw new Error('messages 要填要发的消息：[{ account, chat, text }] 或 [{ account, chat, file }]。');
    if (list.length > SEND_MAX) throw new Error(`一次最多发 ${SEND_MAX} 条，这次有 ${list.length} 条。先让用户看过，再分几次。`);
    const t0 = this.now();
    for (const [k, v] of this.sent) if (t0 - v.at > RESEND_MS) this.sent.delete(k);
    const bad = [];
    const jobs = await Promise.all(list.map(async (m, i) => {
      try {
        if (!isObj(m)) throw new Error('要写成 { account, chat, text } 或 { account, chat, file }。');
        if (m.target) {
          // 只收编号：换了对话编号就作废，按钮上的字却哪个对话都一样，会把别人的草稿发出去
          if (!/^\s*@\d+\s*$/.test(m.target)) throw new Error("target 要填发送按钮的编号，例如 '@42'。先用 wa.page 看一眼。");
          const page = this.pageId(m.account);
          return { i, lane: page, where: page ? this.account(m.account).name : 'WAswitch', who: '页面上准备好的内容', run: async () => { const r = await this.hooks.pageClick(page, String(m.target), { signal: this.signal, send: true }); return { r: 'pressed', open: r.open, note: r.note }; } };
        }
        const acc = this.account(m.account);
        const file = String(m.file || '').trim();
        const body = file ? `[文件] ${file}` : cleanText(m.text).trim();
        if (!body) throw new Error('text 是空的。');
        if (file && String(m.text || '').trim()) throw new Error('文件和文字分两条写，先后按你排的顺序发。');
        const full = file ? await this.fileOf(file) : '';
        await this.ready(acc);
        const c = await this.recipient(acc, m.chat);
        const key = JSON.stringify([acc.id, c.number || c.key, body]); // 先用号码：没聊过的人发完才有 key，再叫一次时要认得出是同一条
        return { i, lane: acc.id, where: acc.name, who: nameOf(c), body, key, run: async () => {
          let old = '';
          const o = { signal: this.signal, replaced: (t) => { old = t; } };
          return { r: await (file ? this.hooks.sendFile(acc.id, c, full, o) : this.hooks.sendMessage(acc.id, c, body, o)), old };
        } };
      } catch (e) { bad.push(`第 ${i + 1} 条：${e.message}`); return null; }
    }));
    jobs.forEach((j, i) => { if (j && j.key && jobs.findIndex((x) => x && x.key === j.key) !== i) bad.push(`第 ${i + 1} 条和前面的一模一样。`); });
    if (bad.length) throw new Error(`一条都没发。\n${bad.join('\n')}`);

    const lanes = new Map();
    for (const j of jobs) lanes.set(j.lane, [...(lanes.get(j.lane) || []), j]);
    const out = [];
    const row = (j) => `${j.i + 1}. ${j.where}，${j.who}：${out[j.i] ? out[j.i].say : '正在发，不知道成没成，先用 wa.messages 看一眼。'}`;
    const going = new Set();
    this.progress = () => jobs.filter((j) => out[j.i] || going.has(j)).map(row).join('\n');
    await Promise.all([...lanes.values()].map(async (lane) => {
      for (const j of lane) { going.add(j); out[j.i] = await this.sendOne(j, t0); }
    }));
    const rows = jobs.map(row);
    const left = jobs.filter((_j, i) => out[i].later).map((j) => j.i + 1);
    if (left.length) rows.push(`时间到了，第 ${left.join('、')} 条还没轮到。接着发就把这几条再放进 send。`);
    return { ok: out.every((x) => x.ok), text: rows.join('\n') };
  }

  // 「WAswitch 资料」里的文件：名字要和文件夹里的一样
  async fileOf(name) {
    const full = this.hooks.filePath(name);
    if (full) return full;
    const all = await this.files({});
    if (!all.length) throw new Error('「文档」里的「WAswitch 资料」文件夹是空的。先把要发的文件放进去。');
    const near = all.filter((f) => fold(f).includes(fold(name)) || fold(name).includes(fold(f)));
    throw new Error(`「WAswitch 资料」里没有「${name}」。${near.length ? '相近的' : '现在有'}：${(near.length ? near : all).slice(0, 20).join('、')}。`);
  }

  files() { return this.hooks.listFiles(); }

  async sendOne(j, t0) {
    if (this.signal && this.signal.aborted) return { say: '没有发（已停止）。' };
    const before = j.key && this.sent.get(j.key);
    if (before && !before.done) return { say: '没有再发：上一次调用正在发这一条。过几秒用 wa.messages 看一眼。' };
    if (before) {
      const ago = `${Math.max(1, Math.round((this.now() - before.at) / 1000))} 秒前`;
      return before.sure ? { ok: true, say: `没有再发：${ago}刚发过一模一样的。` } : { say: `没有再发：${ago}点过发送，没能确认发出去。先用 wa.messages 看一眼。` };
    }
    if (this.now() - t0 > SEND_BUDGET_MS) return { later: true, say: '还没发。' };
    if (j.key) this.sent.set(j.key, { at: this.now(), done: false });
    let done;
    try { done = await j.run(); } catch (e) {
      if (j.key) this.sent.delete(j.key);
      return { say: `没有发。${e.message}` };
    }
    // 点页面上的发送：没点中、点了没变化的照实说，不说成已经点了
    const at = !j.key && done.open ? `开着「${done.open}」的对话，` : '';
    let how = done.note ? { say: `不知道发出去没有。${at}${done.note}不要重发，先用 wa.page 看一眼。` } : done.r === 'pressed' ? { ...SENT.pressed, say: `${at}${SENT.pressed.say}` } : SENT[done.r] || SENT.unknown;
    if (done.old) how = { ...how, say: `${how.say}${OLD_DRAFT(done.old)}` };
    if (j.key) this.sent.set(j.key, { at: this.now(), done: true, sure: how.ok });
    this.log.note({ op: 'send', client: this.client, text: j.key ? `发给「${j.who}」（${j.where}）：${j.body.replace(/\s+/g, ' ').slice(0, 200)}` : `点了页面上的发送（${j.where}${done.open ? `，开着「${done.open}」的对话` : ''}）` });
    return how;
  }

  async saveCustomer(args) {
    const a = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null)); // null 当没给，不是清空
    const acc = a.account ? this.account(a.account) : null;
    if (this.hooks.crmOn()) {
      const peer = a.phone ? normalizePhone(a.phone) : '';
      if (a.phone && !peer) throw new Error(`「${a.phone}」要写全，带国家码，例如 +49 151 12345678。`);
      return editCrm({ hooks: this.hooks, log: this.log, client: this.client, signal: this.signal, args: a, peer });
    }
    const only = ['contact', 'country', 'email', 'address'].filter((k) => a[k] !== undefined);
    if (only.length) throw new Error(`本机的客户名单没有 ${only.join('、')} 这几项，登录团队、用来财的客户资料才有。`);
    return editCustomer({ hooks: this.hooks, log: this.log, client: this.client, args: { ...a, accountId: acc ? acc.id : '' } });
  }

  addAccount({ name }) {
    const r = this.hooks.openAddAccount({ name: String(name || '').trim().slice(0, 40) || undefined });
    if (r === 'pending') return '用户正在打字，已在窗口顶部问要不要打开「添加账号」。不用再调一次。';
    return `${r === 'hidden' ? '「添加账号」已准备好，WAswitch 窗口在托盘里，请用户打开。' : '已打开「添加账号」。'}请用户确认名称和代理后点保存，再用手机扫码。`;
  }

  renameAccount({ account, name }) {
    const acc = this.account(account);
    const to = String(name || '').trim().slice(0, 40);
    if (!to) throw new Error('新名字是空的。');
    if (!this.hooks.renameAccount(acc.id, to)) throw new Error(GONE);
    this.log.note({ op: 'account', client: this.client, text: `账号「${acc.name}」改名为「${to}」` });
    return `「${acc.name}」已改名为「${to}」。`;
  }

  async removeAccount({ account }) {
    const acc = this.account(account);
    const r = await this.hooks.removeAccount(acc.id, { timeoutMs: REMOVE_TIMEOUT_MS });
    if (r === 'removed') {
      this.log.note({ op: 'account', client: this.client, text: `删除了账号「${acc.name}」` });
      return `已删除「${acc.name}」。`;
    }
    if (r === 'busy') throw new Error('已经有一个确认框在等用户处理。');
    if (r === 'not_found') throw new Error(GONE);
    throw new Error('用户没有点确认，账号保留。');
  }
}

const SENT = {
  sent: { ok: true, say: '已发送。' },
  pressed: { ok: true, say: '已点发送。用 wa.page 看一眼结果。' },
  queued: { ok: true, say: '已点发送，消息在 WhatsApp 里排队，网络好了会自己发出去。不要重发。' },
  unknown: { ok: false, say: '已点发送，但没能确认发出去。不要重发，先用 wa.messages 看一眼。' },
};
const OLD_DRAFT = (t) => (t ? `输入框里你之前放的草稿「${t.slice(0, 60)}」换掉了。` : '');
const nameOf = (c) => c.name || `+${c.number}`;
const whoOf = (c) => (c.name ? `「${c.name}」${c.number && !looksLikePhone(c.name) ? `（+${c.number}）` : ''}` : ` +${c.number} `);
const needTarget = (t) => { if (Number.isInteger(t) && t > 0) return `@${t}`; if (!String(t || '').trim()) throw new Error("要写明点什么：编号（如 '@12'），或上面的字。"); return String(t); };

function stateOf(a) {
  if (a.status === 'error') return '有问题';
  if (a.login === 'needs_qr') return '要重新扫码';
  if (a.status === 'not_loaded') return '没打开';
  return a.status === 'loading' || a.login !== 'logged_in' ? '加载中' : '在线';
}

const METHODS = [
  { name: 'accounts', params: [], doc: '所有账号：id、name、state（在线 / 加载中 / 要重新扫码 / 没打开 / 有问题）、unreadChats' },
  { name: 'waiting', params: ['account', 'limit'], doc: '没回的客户，等得最久的在前：account、chat、number、waitMinutes、since、unread、recent（最后几条 {me, time, text}），是客户的还有 customer、country、stage、level、tags、note、followUpAt。不填 account 看全部号' },
  { name: 'chats', params: ['account', 'query', 'unread', 'limit'], doc: '对话列表，最近的在前：account、chat、number、unread、lastTime、lastFromMe、lastText、group。query 按名字或号码找，unread 为 true 只要未读，不填 account 找全部号' },
  { name: 'messages', params: ['account', 'chat', 'limit'], doc: '一个对话的消息，从旧到新：{me, time, text, sender}。chat 填名字或手机号，limit 默认 30、最多 200' },
  { name: 'customers', params: ['query', 'tag', 'account', 'limit'], doc: '客户资料：id、name、contact、country、phone、email、address、stage、level、product、tags、note、followUpAt，空的不给。query 按名字、号码、邮箱找；不填 query 是最近聊过的那些客户，带着 account 和 chat' },
  { name: 'files', params: [], doc: '能发给客户的图片和文件的名字，在电脑「文档」的「WAswitch 资料」里。用 send 的 file 发' },
  { name: 'time', params: ['number'], doc: '按手机号算客户当地时间：place、localTime、weekday、part（night / morning / working_hours / evening）' },
  { name: 'replies', params: ['query', 'limit'], doc: '用户存的常用回复：title、text' },
  { name: 'translate', params: ['text', 'to', 'from', 'mode'], doc: '翻译一段文字，返回译文。to 如 en、de、中文' },
  { name: 'page', params: ['page'], doc: '页面现在的样子：一行一样东西，能点能填的前面有编号 @12。page 填账号是它的 WhatsApp 页面，不填是 WAswitch 自己的窗口' },
  { name: 'waitFor', params: ['page', 'text', 'seconds'], doc: '等页面上出现这些字（默认最多 10 秒），返回那时的样子' },
  { name: 'open', act: true, params: ['account', 'chat'], doc: '打开对话（客户可能会看到已读），不切换窗口。只是要看消息用 wa.messages，不用打开' },
  { name: 'draft', act: true, params: ['account', 'chat', 'text'], doc: '把写好的回复放进这个对话的输入框，不发送。可以给几个对话各放一条' },
  { name: 'show', act: true, params: ['account'], doc: '窗口切到这个账号' },
  { name: 'saveCustomer', act: true, params: ['id', 'account', 'phone', 'name', 'contact', 'country', 'email', 'address', 'tags', 'addTags', 'removeTags', 'note', 'appendNote', 'followUpAt'], doc: '新建或修改客户资料，给一个对象。给 id，或带国家码的 phone；没有这个客户就新建，要给 name。已有客户的 name 改不了。followUpAt 如 2026-11-03，空字符串清除。用户能撤销修改' },
  { name: 'addAccount', act: true, params: ['name'], doc: '打开「添加账号」，由用户保存和扫码' },
  { name: 'renameAccount', act: true, params: ['account', 'name'], doc: '改账号名字' },
  { name: 'removeAccount', act: true, params: ['account'], doc: '删除账号，软件会让用户点确认' },
  { name: 'click', act: true, op: true, params: ['page', 'target', 'right'], doc: '点一下。target 填编号（@12）或上面的字；right 为 true 是右键' },
  { name: 'fill', act: true, op: true, params: ['page', 'target', 'text'], doc: '把输入框里的字换成 text；下拉框填要选的那一项' },
  { name: 'press', act: true, op: true, params: ['page', 'key'], doc: '按键：Enter、Escape、Tab、ArrowDown、PageDown、Backspace 等' },
  { name: 'scroll', act: true, op: true, params: ['page', 'direction', 'target'], doc: "翻一屏：'down' 或 'up'。target 是要翻的那一块里的任何东西，不填翻最大的一块" },
];
const BY_NAME = new Map(METHODS.map((m) => [m.name, m]));

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// 参数按顺序给，或最后（唯一）一个是对象：按名字取
// 结果里的一行（wa.chats、wa.waiting 给的）可以整个传进来：wa.messages(c)、wa.draft({ ...c, text })
const isRow = (o) => o.account !== undefined && o.chat !== undefined && ('lastTime' in o || 'since' in o);
// 那一行自带的，传进来时略过。自己加的不在这里：认得的照用（limit），写错的照报
const ROW_KEYS = new Set(['number', 'unread', 'lastTime', 'lastFromMe', 'lastText', 'group', 'archived', 'waitMinutes', 'since', 'recent', 'customer', 'country', 'stage', 'level', 'tags', 'note', 'followUpAt']);
function bind(method, args) {
  const out = {};
  const list = Array.isArray(args) ? [...args] : [];
  const tail = list.length && isObj(list[list.length - 1]) ? list.pop() : null;
  const row = !!tail && isRow(tail) && method.params.includes('chat');
  if (list.length > method.params.length) throw new Error(`参数太多。写法：${signature(method)}`);
  list.forEach((v, i) => { out[method.params[i]] = v; });
  for (const [k, v] of Object.entries(tail || {})) {
    if (row && ROW_KEYS.has(k)) continue;
    if (!method.params.includes(k)) throw new Error(`没有「${k}」这个参数。写法：${signature(method)}`);
    out[k] = v;
  }
  return out;
}
const signature = (m) => (m.name === 'saveCustomer' ? `wa.saveCustomer({ ${m.params.join(', ')} })` : `wa.${m.name}(${m.params.join(', ')})`);

// 脚本读了没有的字段：m 是 { name 从哪个函数的结果里读的, key, list 是不是在一串上直接读的, have 有哪些 }（script.js 的 helpers）。
// 说明里写着的（没有值时就不给的，如 tags）不算写错
function noField({ name, key, list, have }) {
  const m = BY_NAME.get(String(name).split('.')[0]);
  if (!m || new RegExp(`\\b${key.replace(/\W/g, '')}\\b`).test(m.doc)) return '';
  const fields = have.length ? (list ? `，每一项有：${have.join('、')}` : `，有的是：${have.join('、')}`) : '';
  return `${list ? `wa.${name} 给的就是一串，没有 .${key}` : `wa.${name} 的结果里没有 ${key} 这一项`}${fields}。`;
}

// 第一个参数忘了写账号：照它写的补一个例子
function needsAccount(api, m, args) {
  if (!['account', 'page'].includes(m.params[0]) || m.params.length < 2 || typeof args?.[0] !== 'string' || isObj(args.at(-1))) return '';
  const [first] = api.hooks.listAccounts();
  return first ? `第一个参数是账号，例如 wa.${m.name}(${[first.name, ...args].slice(0, m.params.length).map((a) => JSON.stringify(a)).join(', ')})。` : '';
}

// 脚本里每次 wa.xxx(...) 都走这里
async function callApi(api, name, args, { canAct, canOperate }) {
  const m = BY_NAME.get(name);
  if (!m && /^send/.test(name)) throw new Error('发消息用 send 工具，不能写在脚本里。');
  if (!m) throw new Error(`没有 wa.${name}。能用的：${METHODS.filter((x) => (x.op ? canOperate : canAct || !x.act)).map((x) => x.name).join('、')}`);
  if (m.op && !canOperate) throw new Error(`wa.${name} 直接点页面，要用 operate 工具。`);
  if (m.act && !canAct) throw new Error(`wa.${name} 会改东西，要用 act 工具。`);
  const given = bind(m, args);
  try { return await api[name](given); } catch (e) {
    if (!e.noAccount) throw e;
    throw new Error(`${e.message}。${needsAccount(api, m, args)}`);
  }
}

module.exports = { Api, METHODS, callApi, noField, signature, stateOf, readFail, stamp, cleanText, normalizePhone, MAX_AGE_MS };
