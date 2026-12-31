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
    if (isObj(q)) q = q.id ?? q.account ?? q.name; // 把 wa.accounts() 的一行直接传进来
    if (q === undefined || q === null || q === '') {
      if (list.length === 1) return list[0];
      throw new Error(`要写明哪个账号：${names()}`);
    }
    q = unquote(q);
    const s = fold(q);
    const hit = list.filter((a) => a.id === q);
    const same = hit.length ? hit : list.filter((a) => fold(a.name) === s);
    let found = same.length ? same : list.filter((a) => fold(a.name).includes(s));
    if (!found.length) { // 人常说「法国那个号」，名字里写的是 FR
      const at = regionOf(s.replace(/\s*(那个|的)?(账号|号)$/, ''));
      found = at ? list.filter((a) => regionsIn(a.name).some((x) => sameRegion(x, at))) : [];
      if (found.length === 1) this.warn?.(`「${q}」用的是「${found[0].name}」。`);
    }
    if (found.length === 1) return found[0];
    if (found.length) throw new Error(`有 ${found.length} 个账号对得上「${q}」：${found.map((a) => `${a.name}（id ${a.id}）`).join('、')}。请填 id。`);
    throw Object.assign(new Error(`没有叫「${q}」的账号。现有：${names()}`), { noAccount: true });
  }

  // AI 常把不用填的账号写成 'None'、'all'：没有叫这个名字的账号，就当没填
  filled(account) {
    if (blank(account)) return false;
    return !/^(all|any|\*|全部|所有|所有账号|全部账号)$/i.test(String(account).trim()) || this.hooks.listAccounts().some((a) => a.id === account || fold(a.name) === fold(account));
  }

  async ready(acc) {
    const login = await this.hooks.checkLogin(acc.id);
    if (login !== 'logged_in') throw Object.assign(new Error(`「${acc.name}」${LOGIN_FAIL[login] || LOGIN_FAIL.unknown}。`), { login });
  }

  async read(acc) {
    await this.ready(acc);
    const r = await this.hooks.readChats(acc.id);
    if (!r || !r.ok) throw new Error(`「${acc.name}」${readFail(r && r.reason)}。`);
    return r;
  }

  // 一个号里对得上 q 的对话：{ r 读到的列表, found, exact 名字正好一样，或者按号码找到的 }
  async locate(acc, q) {
    const s = String(unquote(q)).trim();
    const r = await this.read(acc);
    const same = (list) => {
      const live = list.filter((c) => !c.archived);
      return live.length ? live : list;
    };
    const found = looksLikePhone(s)
      ? r.chats.filter((c) => samePhone(s, c.number) || (looksLikePhone(c.name) && samePhone(s, c.name)))
      : same(r.chats.filter((c) => fold(c.name) === fold(s)));
    if (found.length || looksLikePhone(s)) return { r, found, exact: true };
    // 名字没有完全一样的：从某个词开头对得上的才算（「Anna」是「Anna Müller」，不是「Hannah」）
    return { r, found: same(r.chats.filter((c) => wordIn(fold(s), fold(c.name)))), exact: false };
  }

  async chat(acc, q) {
    needChat(q);
    const s = String(unquote(q)).trim();
    const { r, found, exact } = await this.locate(acc, s);
    if (found.length === 1 && !exact) this.warn?.(`「${acc.name}」里没有名字正好是「${s}」的对话，用的是「${found[0].name}」。不是同一个人就不要用这个结果。`);
    if (found.length === 1) return found[0];
    if (found.length) throw new Error(`「${acc.name}」里有 ${found.length} 个对话对得上「${s}」：${found.slice(0, 8).map((c) => `${c.name}${c.number ? `（+${c.number}）` : ''}`).join('、')}。请写全名，重名的填手机号。`);
    const near = looksLikePhone(s) ? [] : nearest(s, r.chats, (c) => c.name);
    throw new Error(`「${acc.name}」里没找到「${s}」。${r.source === 'visible' ? '这次只读到列表最上面看得见的对话。' : ''}${near.length ? `名字相近的：${near.map((c) => `${c.name}${c.number ? `（+${c.number}）` : ''}`).join('、')}。` : `可以先用 wa.chats('${acc.name}', '名字的一部分') 找，不填账号就在全部号里找。`}`);
  }

  // 发消息只说了「Anna」：正好叫 Anna 的有一位，还有 Anna Müller。发出去收不回，列出来，写明账号再发。all：每个号读到的列表
  oneOnly(s, hits, all) {
    const more = hits.length ? all.flatMap((x) => x.r.chats.filter((c) => !c.group && !c.archived && fold(c.name) !== fold(s) && wordIn(fold(s), fold(c.name))).map((c) => ({ acc: x.acc, c }))) : [];
    if (more.length) throw new Error(`「${s}」可能是 ${hits.length + more.length} 位：${[...hits, ...more].slice(0, 8).map(who).join('、')}。请写明 account 和全名，或者手机号；不知道是哪一个就问用户。`);
  }

  // 没写账号：在全部号里找这个人，只有一个号里有就用那个号；几个号里都有就列出来，不猜。
  // sure（发消息用）：有哪个号还没读到就不敢说只有一个，请 AI 写明；掉线的号反正发不了，不算
  async anywhere(q, { sure = false } = {}) {
    needChat(q);
    const accs = this.hooks.listAccounts();
    const s = String(unquote(q)).trim();
    if (accs.length < 2) { // 只有一个号：不用找。是不是这个人，照写明了号的核对；只说了「Anna」的一样列出来
      const acc = this.account();
      if (sure && !looksLikePhone(s)) { const x = await this.locate(acc, s); if (x.exact) this.oneOnly(s, x.found.map((c) => ({ acc, c })), [{ acc, ...x }]); }
      return { acc };
    }
    const all = await Promise.all(accs.map(async (acc) => {
      try { return { acc, ...await this.locate(acc, s) }; } catch (e) { return { acc, found: [], r: { chats: [] }, why: e.message, off: e.login === 'needs_qr' }; }
    }));
    if (sure) {
      const full = /^[\s(]*(\+|00)/.test(s) && normalizePhone(s); // 带国家码的号码要整个一样，末几位一样的不算在这个号里聊过
      for (const x of all) {
        if (x.r.source === 'visible') x.why ||= `「${x.acc.name}」这次只读到列表最上面的对话。`;
        if (full) x.found = x.found.filter((c) => (c.number || digits(c.name)) === full);
      }
    }
    const exact = all.some((x) => x.exact && x.found.length);
    const hits = all.flatMap((x) => (x.exact || !exact ? x.found.map((c) => ({ acc: x.acc, c })) : []));
    const unread = all.filter((x) => x.why && !(sure && x.off));
    const names = `「${accs.map((a) => a.name).join('」「')}」`;
    if (hits.length > 1) throw new Error(`有 ${hits.length} 个对话对得上「${s}」：${hits.slice(0, 8).map(who).join('、')}。请写明 account 和全名，重名的填手机号；不知道是哪一个就问用户。`);
    if (exact && sure && !looksLikePhone(s)) this.oneOnly(s, hits, all);
    if (hits.length && sure && unread.length) throw new Error(`「${hits[0].acc.name}」里有「${hits[0].c.name}」，但${unread.map((x) => x.why).join('')}不知道那边有没有同一个人，请写明 account。`);
    if (hits.length) {
      const [h] = hits;
      this.warn?.(exact ? `「${s}」在「${h.acc.name}」里。` : `没有名字正好是「${s}」的对话，用的是「${h.acc.name}」里的「${h.c.name}」。不是同一个人就不要用这个结果。`);
      const miss = unread.filter((x) => !x.off); // 掉线的一直都读不到，不用每次说
      if (miss.length) this.warn?.(`别的号里有没有这个人不知道，没读到：${miss.map((x) => x.why).join('')}`);
      return h;
    }
    const why = unread.length ? `没读到：${unread.map((x) => x.why).join('')}` : '';
    if (looksLikePhone(s)) throw new Error(`「${s}」在哪个号里都没聊过，要写明用哪个号：${names}。${why}`);
    const near = nearest(s, all.flatMap((x) => x.r.chats.map((c) => ({ acc: x.acc, c }))), (h) => h.c.name);
    throw new Error(`${names}里都没找到「${s}」。${near.length ? `名字相近的：${near.map(who).join('、')}。` : ''}${why}`);
  }

  // 哪个号的哪个对话。find：在一个号里怎么找
  async place({ account, chat }, find = (acc) => this.chat(acc, chat)) {
    if (!this.filled(account) && this.hooks.listAccounts().length > 1) return this.anywhere(chat);
    const acc = this.account(this.filled(account) ? account : undefined);
    return { acc, c: await find(acc) };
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
    const [out, read, others] = [[], [], []];
    const failed = [];
    await Promise.all(accs.map(async (acc) => {
      try {
        const r = await this.read(acc);
        if (r.source === 'visible') this.warn?.(`「${acc.name}」只读到列表最上面看得见的 ${r.chats.length} 个对话。`);
        for (const c of r.chats) (m && !m.test(c) ? others : unread && !(c.unread > 0) ? read : out).push({ acc, c });
      } catch (e) { failed.push(e.message); }
    }));
    if (account && failed.length) throw new Error(failed[0]);
    for (const f of failed) this.warn?.(`没读到：${f}`);
    this.seen.lists.add('看了对话列表');
    // 空的、少了的说明为什么：AI 会把「没列出来」当成「没有这个人」
    const who = ({ acc, c }) => `${c.name}（${[acc.name, plus(c.number)].filter(Boolean).join('，')}）`;
    if (unread && read.length) this.warn?.(m ? `对得上「${query}」、但没有未读的没列：${read.slice(0, 8).map(who).join('、')}${read.length > 8 ? `，等 ${read.length} 个` : ''}。` : `只列了有未读的，没有未读的 ${read.length} 个没列。`);
    if (m && !out.length && !read.length) {
      const near = m.isNumber ? [] : nearest(query, others, (x) => x.c.name);
      this.warn?.(`没有对得上「${query}」的对话（找了 ${others.length} 个）。${near.length ? `名字相近的：${near.map(who).join('、')}。` : 'query 只找名字和号码，找说过的话用 wa.search。'}`);
    }
    out.sort((a, b) => b.c.at - a.c.at);
    const max = count(limit, 50, 1000);
    if (out.length > max) this.warn?.(`对得上的有 ${out.length} 个对话，只给了最近的 ${max} 个。`);
    return out.slice(0, max).map(({ acc, c }) => ({
      account: acc.name, chat: c.name, number: plus(c.number), unread: c.unread, lastTime: stamp(c.at), lastFromMe: c.me, lastText: c.text,
      ...(c.group ? { group: true } : {}), ...(c.archived ? { archived: true } : {}),
    }));
  }

  async messages({ account, chat, limit }) {
    const { acc, c } = await this.place({ account, chat });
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
    // 更早的读得到、只是没给：不说的话 AI 会以为全在这里了。自己写了几条的（一个个对话只看最后 5 条）不用说
    if (r.rest && (limit === undefined || n >= 30)) this.warn?.(`「${c.name}」更早的还有 ${r.rest} 条没给${n < 200 ? '，要看就把 limit 调大（最多 200）' : ''}；找说过的话用 wa.search。`);
    return r.messages.map((m) => ({ me: m.me, time: stamp(m.at), text: m.text, ...(m.sender ? { sender: m.sender } : {}), ...(ACKS[m.ack] ? { status: ACKS[m.ack] } : {}) }));
  }

  // 在说过的话里找：一次找完全部号，不用一个个对话读
  async search({ words, account, limit }) {
    const list = [...new Set((Array.isArray(words) ? words : [words]).flatMap((w) => String(w ?? '').split('|')).map((w) => w.trim()).filter(Boolean))];
    if (!list.length) throw new Error("要写明找什么字，例如 wa.search(['MOQ', 'minimum'])。");
    const accs = account ? [this.account(account)] : this.hooks.listAccounts();
    const rows = [];
    const failed = [];
    let [chats, read, full] = [0, 0, false];
    await Promise.all(accs.map(async (acc) => {
      try {
        const { chats: known } = await this.read(acc);
        const r = await this.hooks.searchMessages(acc.id, known, list);
        if (!r || !r.ok) throw new Error(`「${acc.name}」${readFail(r && r.reason)}。`);
        chats += r.chats; read += r.read;
        for (const x of r.hits) rows.push({ acc, ...x });
        if (r.full) full = true;
      } catch (e) { failed.push(e.message); }
    }));
    if (failed.length === accs.length && failed.length) throw new Error(failed[0]);
    for (const f of failed) this.warn?.(`没读到：${f}`);
    rows.sort((a, b) => b.m.at - a.m.at);
    const max = count(limit, 50, 200);
    // 词里写了人的名字：聊天里不会有自己的名字，要看的是跟这个人说过什么
    const people = (await Promise.all(list.map((w) => this.sameName(w).catch(() => null)))).filter(Boolean);
    if (people.length) {
      const [{ acc, c }] = people;
      this.warn?.(`「${c.name}」是对话的名字，不是聊天里的字：看跟这个人说过什么，用 wa.messages({ chat: ${JSON.stringify(c.name)} })。${rows.length ? '' : '别的字没找到，上面给的是跟这个人的最后几条。'}`);
      if (!rows.length) return (await this.messages({ account: acc.id, chat: c.number || c.name, limit: 10 })).map((m) => ({ account: acc.name, chat: c.name, number: plus(c.number), ...m }));
    }
    this.seen.lists.add(`在聊天里找了「${list.slice(0, 5).join('、')}」`);
    this.warn?.(`找了 ${chats} 个对话里已经载入的 ${read} 条消息${rows.length > max ? `，对得上的${full ? '至少' : ''}有 ${rows.length} 条，只给了最近的 ${max} 条` : ''}。更早没载入的找不到。${list.length === 1 || list.every((w) => /\p{Script=Han}/u.test(w)) ? `只找了「${list.slice(0, 3).join('」「')}」${list.length === 1 ? '这一种写法' : '，都是中文'}，客户各用各的语言：要找一个意思，把英、德、法、西几种说法一次给全，例如 wa.search(['MOQ', 'minimum', 'Mindest', 'mínimo'])。` : ''}`);
    return rows.slice(0, max).map(({ acc, chat: c, m }) => ({ account: acc.name, chat: c.name, number: plus(c.number), me: m.me, time: stamp(m.at), text: m.text }));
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

  async customers(args) {
    const list = await this.findCustomers(args);
    if (!list.length && args.query) this.warn?.(await this.onlyChat(String(args.query)));
    return list;
  }

  // 找客户资料没找到：多半是只聊过天、没建资料。查一下有没有这个对话，有就说清楚接着用什么，不然 AI 会说「没有这个人」
  async onlyChat(q) {
    const all = await Promise.all(this.hooks.listAccounts().map(async (acc) => { const { found = [] } = await this.locate(acc, q).catch(() => ({})); return found.map((c) => ({ acc, c })); }));
    const hits = all.flat().slice(0, 3);
    if (!hits.length) return `没有对得上「${q}」的客户资料，也没有这个名字的对话。找说过的话用 wa.search。`;
    const who = hits.map((h) => `「${h.c.name}」（${[h.acc.name, plus(h.c.number)].filter(Boolean).join('，')}）`).join('、');
    return `「${q}」没有客户资料，但有对话：${who}。看聊天用 wa.messages({ chat: ${JSON.stringify(hits[0].c.name)} })，发消息直接用 send。`;
  }

  async findCustomers({ query, tag, account, limit }) {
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
  // 脚本跑完说一句：用户说「打开给我看」的，AI 打开完就说好了，窗口上还是别的号
  unshown() {
    const acc = this.hooks.listAccounts().find((a) => a.id === this.opened);
    return acc && !acc.active ? `用户的窗口上不是「${acc.name}」，看不到刚打开的对话。要给用户看，再 await wa.show(${JSON.stringify(acc.name)})。` : '';
  }

  show({ account }) {
    const acc = this.account(account);
    if (acc.id === this.opened) this.opened = null;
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

  // 名字头一个词一样的还有谁：用户只说了「Emma」，AI 常常拿列表里第一个 Emma 就用
  async alike(c) {
    const first = (x) => fold(x.name).split(/[\s,.]+/)[0];
    const me = first(c);
    if (c.group || !/^\p{L}{3,}$/u.test(me)) return;
    const all = await Promise.all(this.hooks.listAccounts().map(async (acc) => ((await this.read(acc).catch(() => null))?.chats || []).map((x) => ({ acc, x }))));
    const others = all.flat().filter(({ x }) => !x.group && !x.archived && x.number !== c.number && fold(x.name) !== fold(c.name) && first(x) === me);
    if (!others.length) return;
    const word = c.name.trim().split(/[\s,.]+/)[0];
    this.warn?.(`叫 ${word} 的还有：${others.slice(0, 3).map(({ acc, x }) => `${x.name}（${acc.name}）`).join('、')}${others.length > 3 ? ` 等 ${others.length} 位` : ''}。用户只说了「${word}」的，先问清楚是哪一位。`);
  }

  async open({ account, chat }) {
    const { acc, c } = await this.place({ account, chat }, async (a) => { await this.ready(a); return this.target(a, chat); });
    await this.alike(c);
    await this.hooks.openChat(acc.id, c, { signal: this.signal });
    this.views.had.on = acc.id;
    // 打开了客户就看到已读：做完马上记，脚本后来被停掉也有
    this.log.note({ op: 'open', client: this.client, text: `打开了「${nameOf(c)}」（${acc.name}）` });
    this.opened = acc.id;
    return `已在「${acc.name}」打开${whoOf(c)}的对话。`;
  }

  async draft({ account, chat, text }) {
    const body = cleanText(text);
    if (!body.trim()) throw new Error('草稿是空的。');
    const { acc, c } = await this.place({ account, chat }, async (a) => { await this.ready(a); return this.target(a, chat); });
    await this.alike(c);
    let old = '';
    await this.hooks.placeDraft(acc.id, c, body, { signal: this.signal, replaced: (t) => { old = t; } });
    this.log.note({ op: 'draft', client: this.client, text: `给「${nameOf(c)}」放了草稿（${acc.name}）` });
    return `草稿已放进${whoOf(c)}的输入框（${acc.name}），没有发送。${OLD_DRAFT(old)}`;
  }

  // ---- 看页面、点页面 ----
  // page 填账号就是它的 WhatsApp 页面；不填或 'WAswitch' 是软件自己的窗口
  pageId(page) {
    if (!this.filled(page) || fold(page) === 'waswitch') return '';
    const acc = this.account(page);
    if (acc.mode !== 'lite') return acc.id;
    if (acc.active) return '';
    throw new Error(`「${acc.name}」是轻量号，它的聊天在 WAswitch 自己的窗口里：先 wa.show('${acc.name}') 切过去，再看。`);
  }

  // 没写哪个页面时：这个编号（或者这些字）只在给过 AI 的一个页面上有，就是那一页。几页都有、都没有返回 null，不猜
  seenOn(target) {
    const at = new Map([...this.views.had].map(([id, x]) => [id, x.text]));
    for (const x of this.views.shown) at.set(x.page, x.text);
    const t = String(target);
    const has = /^@m?\d+$/.test(t) ? (text) => text.includes(`\n${t} `) || new RegExp(`\\n +${t} `).test(text) : (text) => fold(text).includes(fold(t));
    const hit = [...at].filter(([, text]) => has(text));
    return hit.length === 1 ? hit[0][0] : null;
  }

  async page({ page }) {
    const id = this.pageId(page);
    const text = await this.hooks.pageSee(id);
    // 聊天页面是另一张网页，嵌在软件的窗口里：不说的话，AI 会以为窗口里就这些
    const on = id ? null : this.hooks.listAccounts().find((a) => a.active && a.mode !== 'lite');
    if (on) this.warn?.(`这里只有 WAswitch 自己的按钮。「${on.name}」的 WhatsApp 页面要另外看：wa.page(${JSON.stringify(on.name)})。`);
    return this.views.whole(id, text);
  }

  // 做一步，返回页面哪里变了（views.js）。出错时带着页面的（e.page），也只说哪里变了。
  // 没写是哪个页面（软件自己的窗口）、那里又没有要找的东西：看 AI 刚打开过对话、点过的那个号的页面。打开对话以后 AI 常常不再写是哪个号
  async step(page, run) {
    let id = this.pageId(page);
    try {
      let r;
      try { r = await run(id); } catch (e) {
        if (!e.missing || !this.lastPage(page)) throw e;
        id = this.lastPage(page);
        r = await run(id);
      }
      if (id) this.views.had.on = id;
      return this.views.after(id, r.text, r.note, r.inChat);
    } catch (e) {
      if (!e.page) throw e;
      throw new Error(this.views.after(id, e.page, e.message));
    }
  }

  lastPage(page) {
    const { on } = this.views.had;
    return blank(page) && on && this.hooks.listAccounts().some((a) => a.id === on) ? on : '';
  }

  async waitFor({ page, text, seconds }) {
    if (!String(text || '').trim()) throw new Error('要写明等什么字出现。');
    const s = Number(seconds) >= 500 ? Number(seconds) / 1000 : seconds; // 写成毫秒了
    const last = this.lastPage(page);
    const at = last && !fold(await this.hooks.pageSee('')).includes(fold(text)) ? last : page;
    return this.step(at, async (id) => ({ text: await this.hooks.pageWaitFor(id, text, s, { signal: this.signal }) }));
  }

  async click({ page, target, right }) {
    return this.step(page, async (id) => {
      const r = await this.hooks.pageClick(id, needTarget(target), { signal: this.signal, right: right === true }).catch(async (e) => { throw await this.asChat(id, e); });
      this.did(id, `点了「${r.name || target}」`);
      return r;
    });
  }

  // 页面上没有的（e.missing），是不是这个号里的一个对话：列表很长，页面只画看得到的几行，翻着找要很多步
  async asChat(id, e) {
    if (!id || !e.missing) return e;
    const acc = this.account(id);
    const { found = [] } = await this.locate(acc, e.missing).catch(() => ({}));
    if (!found.length) return e;
    const [c] = found;
    const how = /（弹窗后面的点不到，没列）/.test(e.page || '') ? '在弹窗里选人，先在搜索框里填名字' : `打开它写 await wa.open(${JSON.stringify(acc.name)}, ${JSON.stringify(nameOf(c))})`;
    return Object.assign(new Error(`「${nameOf(c)}」是一个对话，没显示出来：${how}。`), { page: e.page });
  }

  async fill({ page, target, text }) {
    return this.step(page, async (id) => {
      const r = await this.hooks.pageFill(id, needTarget(target), cleanText(text), { signal: this.signal });
      this.did(id, `填了「${r.name || target}」`);
      return r;
    });
  }

  async press({ page, key }) {
    return this.step(page, async (id) => {
      const text = await this.hooks.pagePress(id, key, { signal: this.signal });
      this.did(id, `按了 ${key}`);
      return { text };
    });
  }

  async scroll({ page, direction, target }) {
    if (direction !== undefined && !['up', 'down'].includes(direction)) throw new Error("direction 填 'up' 或 'down'。");
    return this.step(page, (id) => this.hooks.pageScroll(id, direction || 'down', target, { signal: this.signal }));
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
          // 几个号的发送按钮编号会一样，点错了就把别人的草稿发出去：不止一个号就要写明
          const page = this.pageId(this.filled(m.account) ? m.account : (this.hooks.listAccounts().length < 2 ? this.seenOn(m.target.trim()) : null) ?? needAccount());
          return { i, lane: page, where: page ? this.account(page).name : 'WAswitch', who: '页面上准备好的内容', run: async () => { const r = await this.hooks.pageClick(page, String(m.target), { signal: this.signal, send: true }); return { r: 'pressed', open: r.open, note: r.note }; } };
        }
        const acc = this.filled(m.account) ? this.account(m.account) : (await this.anywhere(m.chat, { sure: true })).acc;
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

  // 名字正好是这个的对话，只有一个、有号码的才算。几个重名的报错，不猜；没有返回 null
  async sameName(name, account) {
    const all = await Promise.all((account ? [this.account(account)] : this.hooks.listAccounts()).map(async (acc) => {
      const r = await this.locate(acc, name).catch(() => null);
      return r && r.exact ? r.found.filter((c) => c.number && !c.group).map((c) => ({ acc, c })) : [];
    }));
    const hits = all.flat();
    if (new Set(hits.map((h) => h.c.number)).size > 1) throw new Error(`有 ${hits.length} 个对话叫「${name}」：${hits.slice(0, 8).map((h) => `${h.acc.name} ${plus(h.c.number)}`).join('、')}。请写明 phone。`);
    return hits.find((h) => this.hooks.customerFind?.(h.acc.id, h.c.number)) || hits[0] || null; // 几个号都聊过的：用已经建了资料的那个
  }

  async saveCustomer(args) {
    const a = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null)); // null 当没给，不是清空
    // 只说了名字：聊过天的就用那个对话的号码（名字要正好一样），不然会建一个没有号码、对不上聊天的客户
    if (!a.id && !a.phone && a.name) {
      const hit = await this.sameName(a.name, a.account);
      if (hit) Object.assign(a, { account: hit.acc.id, phone: plus(hit.c.number), name: hit.c.name, found: true });
    }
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
// AI 写的「空」：None、''（带着引号写进来的）、（空）
const blank = (x) => x === undefined || x === null || /^(|none|null|undefined|nan|''|""|[(（]?空[)）]?)$/i.test(String(x).trim());
// 国家的中文名、英文名 -> 代码（法国、France -> FR），第一次用到时才列
let regions = null;
function regionOf(name) {
  if (!regions) {
    regions = new Map();
    const AZ = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    for (const l of ['zh', 'en']) {
      const names = new Intl.DisplayNames([l], { type: 'region', fallback: 'none' });
      for (const a of AZ) for (const b of AZ) { if (Intl.getCanonicalLocales(`und-${a}${b}`)[0] !== `und-${a}${b}`) continue; const x = names.of(a + b); if (x && !regions.has(fold(x))) regions.set(fold(x), a + b); }
    }
  }
  return regions.get(fold(name)) || '';
}
const sameRegion = (a, b) => a === b || [a, b].sort().join() === 'GB,UK';
// 账号名字里写着的国家：Sales FR、France
const regionsIn = (name) => String(name).split(/[^\p{L}]+/u).map((w) => (/^[A-Z]{2}$/.test(w) ? w : regionOf(w))).filter(Boolean);
// 名字外面多带的一层引号：'Sales DE'、「Anna」
const unquote = (x) => (typeof x === 'string' ? x.trim().replace(/^(?:'(.+)'|"(.+)"|「(.+)」|“(.+)”)$/, '$1$2$3$4') : x);
const who = (h) => `${h.c.name}（${[h.acc.name, plus(h.c.number)].filter(Boolean).join('，')}）`; // 哪个号的哪个对话
const needChat = (q) => { if (q === undefined || q === null || String(q).trim() === '') throw new Error('要写明哪个对话：对话名字，或对方手机号。'); };
const needAccount = () => { throw new Error('用 target 时要写 account：发送按钮在哪个号的页面上。'); };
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
  { name: 'waiting', params: ['account', 'limit'], doc: '没回的客户，等得最久的在前：account、chat（对方名字）、number、waitMinutes、since、unread、recent（最后几条 {me, time, text}），是客户的还有 customer、country、stage、level、tags、note、followUpAt。不填 account 看全部号' },
  { name: 'chats', params: ['account', 'query', 'unread', 'limit'], doc: '对话列表，最近的在前：account、chat、number、unread、lastTime、lastFromMe、lastText、group。query 按名字或号码找，unread 为 true 只要未读，不填 account 找全部号' },
  { name: 'messages', params: ['account', 'chat', 'limit'], doc: '一个对话的消息，从旧到新：{me, time, text, sender}。chat 填名字或手机号，limit 默认 30、最多 200。不知道在哪个号就不写 account：wa.messages({ chat })' },
  { name: 'search', params: ['words', 'account', 'limit'], doc: '在全部聊天里找说过的话，一次找完全部号：{account, chat, number, me, time, text}，最近的在前。words 是一串词，有一个对上就算，几种语言的说法都写上' },
  { name: 'customers', params: ['query', 'tag', 'account', 'limit'], doc: '客户资料：id、name、contact、country、phone、email、address、stage、level、product、tags、note、followUpAt，空的不给。query 按名字、号码、邮箱找；不填 query 是最近聊过的那些客户，带着 account 和 chat' },
  { name: 'files', params: [], doc: '能发给客户的图片和文件的名字，在电脑「文档」的「WAswitch 资料」里。用 send 的 file 发' },
  { name: 'time', params: ['number'], doc: '按手机号算客户当地时间：place、localTime、weekday、part（night / morning / working_hours / evening）' },
  { name: 'replies', params: ['query', 'limit'], doc: '用户存的常用回复：title、text' },
  { name: 'translate', params: ['text', 'to', 'from', 'mode'], doc: '翻译一段文字，返回译文。to 如 en、de、中文' },
  { name: 'page', params: ['page'], doc: "页面现在的样子：一行一样东西，能点能填的前面有编号 @12。account 是哪个号的 WhatsApp 页面，写 '' 是 WAswitch 自己的窗口" },
  { name: 'waitFor', params: ['page', 'text', 'seconds'], doc: '等页面上出现这些字（默认最多 10 秒），返回那时的样子' },
  { name: 'open', act: true, params: ['account', 'chat'], doc: '打开对话（客户可能会看到已读），不切换窗口。只是要看消息用 wa.messages，不用打开' },
  { name: 'draft', act: true, params: ['account', 'chat', 'text'], doc: '把写好的回复放进这个对话的输入框，不发送。可以给几个对话各放一条' },
  { name: 'show', act: true, params: ['account'], doc: '窗口切到这个账号' },
  { name: 'saveCustomer', act: true, params: ['id', 'account', 'phone', 'name', 'contact', 'country', 'email', 'address', 'tags', 'addTags', 'removeTags', 'note', 'appendNote', 'followUpAt'], doc: '新建或修改客户资料，给一个对象。给 id，或带国家码的 phone，或聊天里的名字 name（自己找号码）；没有这个客户就新建。已有客户的 name 改不了。followUpAt 如 2026-11-03，空字符串清除。用户能撤销修改' },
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
  const isAccount = (o) => isObj(o) && o.id !== undefined && o.state !== undefined && o.unreadChats !== undefined; // wa.accounts() 的一行，不是一组参数
  const tail = list.length && isObj(list[list.length - 1]) && !isAccount(list[list.length - 1]) ? list.pop() : null;
  const row = !!tail && isRow(tail) && method.params.includes('chat');
  if (list.length > method.params.length) throw new Error(`参数太多。写法：${signature(method)}`);
  list.forEach((v, i) => { out[method.params[i]] = v; });
  for (const [k, v] of Object.entries(tail || {})) {
    if (row && ROW_KEYS.has(k)) continue;
    if (k === 'account' && method.params[0] === 'page') { out.page = v; continue; }
    if (!method.params.includes(k)) throw new Error(`没有「${k}」这个参数。写法：${signature(method)}`);
    out[k] = v;
  }
  return out;
}
// 页面那几个的第一个参数（page）给 AI 看时也叫 account：写成 page，它会当成浏览器脚本里那个现成的 page 变量
const signature = (m) => { const names = m.params.map((x) => (x === 'page' ? 'account' : x)).join(', '); return m.name === 'saveCustomer' ? `wa.saveCustomer({ ${names} })` : `wa.${m.name}(${names})`; };

// 脚本读了没有的字段：m 是 { name 从哪个函数的结果里读的, key, list 是不是在一串上直接读的, have 有哪些 }（script.js 的 helpers）。
// 说明里写着的（没有值时就不给的，如 tags）不算写错
function noField({ name, key, list, have }) {
  const m = BY_NAME.get(String(name).split('.')[0]);
  if (!m || new RegExp(`\\b${key.replace(/\W/g, '')}\\b`).test(m.doc)) return '';
  const fields = have.length ? (list ? `，每一项有：${have.join('、')}` : `，有的是：${have.join('、')}`) : '';
  return `${list ? `wa.${name} 给的就是一串，没有 .${key}` : `wa.${name} 的结果里没有 ${key} 这一项`}${fields}。`;
}

// 第一个参数该写账号，写的却不是哪个账号。
//   后面要写的那个人（或者要找的字）空着：说的就是它，当没写账号，往后挪一格。wa.messages('Anna Müller')、wa.draft('Anna Müller', 'Hi')、wa.chats('Anna')
//   别的：返回空，照样报错
function withoutAccount(api, m, given) {
  const [first, second] = m.params;
  if (typeof given.account === 'number' && m.params.includes('limit') && given.limit === undefined) { // wa.search(['MOQ'], 100)：没有叫 100 的账号，说的是要几条
    try { api.account(given.account); return null; } catch (e) { if (!e.noAccount) throw e; }
    const { account: limit, ...rest } = given;
    return { ...rest, limit };
  }
  if (first !== 'account' || !['chat', 'query'].includes(second) || typeof given.account !== 'string') return null;
  try { api.account(given.account); return null; } catch (e) { if (!e.noAccount) throw e; }
  const { account, ...rest } = given;
  if (rest[second] === undefined) return { ...rest, [second]: account };
  if (m.name === 'messages' && typeof rest.chat === 'number') return { limit: rest.chat, ...rest, chat: account };
  if (m.name === 'draft' && rest.text === undefined) return { chat: account, text: rest.chat };
  return null;
}

// 第一个参数该写哪个页面，写的却是要点的东西：wa.click('@29')、wa.click('@29', 'Menu')、wa.fill('@36', 'Hi')、wa.scroll('down')。
// 这样东西只在给过它的一页上有，就是那一页；看不出是哪一页的返回空，照样报错
function withoutPage(api, m, given) {
  const [first, ...names] = m.params;
  if (first !== 'page' || !names.length) return null;
  const { page, ...rest } = given;
  const isNumber = (x) => typeof x === 'string' && /^@\d+$/.test(x.trim());
  if (!api.filled(page)) { // 不写是软件自己的窗口：那里没有这个编号，才看别的页面
    const at = isNumber(rest.target) ? api.seenOn(rest.target) : null;
    return at ? { ...rest, page: at } : null;
  }
  if (typeof page !== 'string') return null;
  try { api.pageId(page); return null; } catch (e) { if (!e.noAccount) throw e; }
  const words = [page, ...names.map((x) => rest[x]).filter((x) => x !== undefined)];
  if (words.length > names.length && !(isNumber(page) && m.name === 'click')) return null; // 该有的都有了：是账号写错了
  const moved = Object.fromEntries(names.map((x, i) => [x, words[i]]).filter(([, x]) => x !== undefined));
  if (typeof moved.right === 'string' && !isNumber(page)) return null; // wa.click('Anna Müller', 'Archive')：两样东西，不知道点哪个
  if (moved.direction !== undefined && !['up', 'down'].includes(moved.direction)) return null;
  const pages = new Set([...api.views.had.keys(), ...api.views.shown.map((x) => x.page)]);
  const id = moved.target !== undefined ? api.seenOn(moved.target) : pages.size === 1 ? [...pages][0] : null; // 按键、翻页没写是哪样东西：只给过它一页，就是那一页
  return id === null ? null : { ...moved, page: id };
}

// 写法不对时补一句怎么写
async function needsAccount(api, m, args) {
  if (!['account', 'page'].includes(m.params[0]) || m.params.length < 2 || typeof args?.[0] !== 'string' || isObj(args.at(-1))) return '';
  if (m.params[1] === 'chat') return `不知道在哪个号就不写账号：wa.${m.name}({ chat: ${JSON.stringify(args.find((a) => looksLikePhone(a)) || args[0])}${m.name === 'draft' ? ', text' : ''} })。`;
  if (m.params[0] === 'page') {
    const hit = await api.sameName(args[0]).catch(() => null); // 写成了对话的名字
    if (hit) return `「${args[0]}」是「${hit.acc.name}」里的对话，不是账号：先 await wa.open(${JSON.stringify(hit.acc.name)}, ${JSON.stringify(hit.c.name)})，再 await wa.${m.name}(${[hit.acc.name, ...args.slice(1)].map((a) => JSON.stringify(a)).join(', ')})。`;
  }
  const [first] = api.hooks.listAccounts();
  const rest = args.length >= (m.name === 'fill' ? 3 : 2) ? args.slice(1) : args; // 该有的都有了：第一个写成了别的，换掉它
  return first ? `第一个参数是账号，例如 wa.${m.name}(${[first.name, ...rest].slice(0, m.params.length).map((a) => JSON.stringify(a)).join(', ')})。` : '';
}

// 脚本里每次 wa.xxx(...) 都走这里
async function callApi(api, name, args, { canAct, canOperate }) {
  const m = BY_NAME.get(name);
  if (!m && /^send/.test(name)) throw new Error('发消息用 send 工具，不能写在脚本里。');
  if (!m) throw new Error(`没有 wa.${name}。能用的：${METHODS.filter((x) => (x.op ? canOperate : canAct || !x.act)).map((x) => x.name).join('、')}`);
  if (m.op && !canOperate) throw new Error(`wa.${name} 直接点页面，要用 operate 工具。`);
  if (m.act && !canAct) throw new Error(`wa.${name} 会改东西，要用 act 工具。`);
  const given = bind(m, args);
  // 账号写成一串：一个的就是它，把全部号都列上的就是不写
  if (Array.isArray(given.account)) { const all = new Set(given.account.map((a) => api.account(a).id)); given.account = all.size === api.hooks.listAccounts().length ? undefined : all.size === 1 ? [...all][0] : given.account.join('、'); }
  if ('account' in given && !api.filled(given.account)) delete given.account;
  try {
    const moved = withoutAccount(api, m, given) || withoutPage(api, m, given);
    const r = await api[name](moved || given);
    if (moved && name === 'chats' && !r.length) api.account(given.account); // 当成人名也没找到：多半是账号写错了，照账号写错的报
    return r;
  } catch (e) {
    if (!e.noAccount) throw e;
    throw new Error(`${e.message}。${await needsAccount(api, m, args)}`);
  }
}

module.exports = { Api, METHODS, blank, callApi, noField, signature, stateOf, readFail, stamp, cleanText, normalizePhone, MAX_AGE_MS };
