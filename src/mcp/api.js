// 给 AI 的脚本用的函数表（wa.xxx）：名字、参数、说明、做什么都在这一处。
// 工具说明（text.js）从这里生成，脚本调用（server.js → sandbox.js）也从这里分发，所以说明和实际不会对不上。
//   act: true 的只有 act 工具能用；其余只读，look 和 act 都能用。
// 参数按顺序给，或者给一个对象都行：wa.messages('Sales DE', 'Anna', 50)、wa.messages({ account: 'Sales DE', chat: 'Anna', limit: 50 })。
// 出错时抛出的话直接给 AI 看：写清为什么、下一步怎么办。
const { zoneOfNumber } = require('../customer-time');
const { searchCustomers } = require('./customers');
const { editCustomer } = require('./customer-edit');
const { normLang, phoneDigits, localNow, daypart, LANG_NAMES, PLAIN_MODE } = require('./helpers');
const { matcher, fold, digits, looksLikePhone, samePhone } = require('./match');

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 和软件的「待回复」一样：超过 7 天没回的不再列
const REMOVE_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TEXT = 4000;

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

// 去掉控制字符（换行、制表符保留）和改变文字方向的隐藏字符，统一换行符。AI 给的文字只当普通文字
function cleanText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .slice(0, MAX_TEXT);
}

// 带国家码的号码 → 数字；单个 0 开头（本国拨号，不知道国家码）不认。和 src/chat-open.js 的 normalizePhone 一致
function normalizePhone(raw) {
  const s = String(raw || '').trim();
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

const OPEN_FAIL = {
  not_loaded: '这个账号的页面还没加载好，过几秒再试，或请用户先点开这个账号。',
  problem: '这个账号的页面有问题（例如代理连不上），请用户先在 WAswitch 里处理好。',
  no_chat: '页面已经跳到这个号码，但 40 秒内没看到对话打开。可能这个号码没有注册 WhatsApp，或者网络慢。请用户看一下 WAswitch 窗口。',
  gone: '这个账号在打开过程中被删除或重新加载了。',
  locked: 'WAswitch 聊天已锁定。',
  stopped: '已停止。',
};

// ctx：{ hooks, log（AiLog）, client（AI 软件的名字）, signal（停了就不再往下做） }
class Api {
  constructor({ hooks, log, client, signal, now = Date.now }) {
    Object.assign(this, { hooks, log, client, signal, now, seen: { chats: new Map(), lists: new Set() } });
  }

  // 这次读了什么，一句话，给「AI 操作记录」
  readText() {
    const names = [...this.seen.chats.values()];
    return [
      names.length ? `读了${names.slice(0, 3).join('、')}${names.length > 3 ? `等 ${names.length} 个对话` : ''}` : '',
      ...this.seen.lists,
    ].filter(Boolean).join('，');
  }

  opened(acc, name) { this.seen.chats.set(`${acc.id}|${name}`, `「${name}」（${acc.name}）`); }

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
    throw new Error(`没有叫「${q}」的账号。现有：${names()}`);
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
    throw new Error(`「${acc.name}」里没找到「${s}」。${r.source === 'visible' ? '这次只读到列表最上面看得见的对话。' : ''}可以先用 wa.chats('${acc.name}', '名字的一部分') 找。`);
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
    const cards = this.cards();
    const rows = pairs.sort((a, b) => (a.chat.since || a.chat.at) - (b.chat.since || b.chat.at)).slice(0, limit);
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
        ? `「${acc.name}」这次读不到「${c.name}」的消息：WhatsApp 页面可能改版了，只能读正开着的那个对话。可以在 act 里用 wa.open 打开它再读，打开后客户会看到已读。`
        : `「${acc.name}」读「${c.name}」失败：${readFail(r && r.reason)}。`);
    }
    this.opened(acc, c.name);
    if (r.more && r.messages.length < n) {
      this.warn?.(`「${c.name}」只读到 ${r.messages.length} 条，更早的 WhatsApp 还没载入。真的需要时在 act 里用 wa.open 打开它再读，打开后客户会看到已读。`);
    }
    return r.messages.map((m) => ({ me: m.me, time: stamp(m.at), text: m.text, ...(m.sender ? { sender: m.sender } : {}) }));
  }

  // 按账号 + 号码找客户资料，返回 (accountId, number) => { tags?, note?, followUpAt? }
  cards() {
    const by = new Map();
    for (const c of this.hooks.listCustomers() || []) if (digits(c.phone)) by.set(`${c.accountId}|${digits(c.phone)}`, c);
    return (id, number) => {
      const c = number && by.get(`${id}|${number}`);
      if (!c) return {};
      return { ...(c.tags && c.tags.length ? { tags: c.tags } : {}), ...(c.note ? { note: c.note } : {}), ...(c.followUpAt ? { followUpAt: stamp(c.followUpAt) } : {}) };
    };
  }

  customers({ query, tag, account, limit }) {
    const acc = account ? this.account(account) : null;
    const all = searchCustomers(this.hooks.listCustomers() || [], { query, tag, accountId: acc ? acc.id : '' });
    const max = count(limit, 50, 1000);
    if (all.length > max) this.warn?.(`对得上的有 ${all.length} 个客户，只给了前 ${max} 个。`);
    return all.slice(0, max).map((c) => ({ ...c, followUpAt: stamp(c.followUpAt) }));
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
    const body = String(text || '').slice(0, MAX_TEXT);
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

  async open({ account, chat }) {
    const acc = this.account(account);
    await this.ready(acc);
    let phone = looksLikePhone(chat) ? normalizePhone(chat) : '';
    let name = '';
    if (!phone) {
      const c = await this.chat(acc, chat);
      if (!c.number) throw new Error(c.group ? '群暂时打不开，请用户自己点开。' : `「${c.name}」看不到手机号，打不开。请用户自己点开，或者填带国家码的手机号。`);
      phone = c.number;
      name = c.name;
    }
    const who = name ? `「${name}」（+${phone}）` : ` +${phone} `;
    const r = await this.hooks.openChat({ accountId: acc.id, phone, client: this.client, signal: this.signal });
    if (r.result === 'busy') throw new Error('窗口顶部还有一个请求在等用户处理，等用户处理完再试。');
    if (r.result === 'gone' || r.result === 'failed') throw new Error(OPEN_FAIL[r.result === 'gone' ? 'gone' : r.reason] || OPEN_FAIL.no_chat);
    if (r.result === 'pending') return `${r.why || '用户正在使用 WAswitch'}，已在窗口顶部问要不要打开。不用再调一次。`;
    this.opened(acc, name || `+${phone}`);
    if (r.result === 'already') return `「${acc.name}」里${who}的对话本来就开着。`;
    if (r.unconfirmed) return '已打开一个对话，但看不出号码，请用户看一眼是不是这个客户。';
    return `已在「${acc.name}」打开${who}的对话${acc.mode === 'lite' && !r.found ? '（本机还没有聊天记录）' : ''}。`;
  }

  async draft({ account, chat, text }) {
    const acc = this.account(account);
    const body = cleanText(text);
    if (!body.trim()) throw new Error('草稿是空的。');
    await this.ready(acc);
    const c = looksLikePhone(chat) ? { name: String(chat) } : await this.chat(acc, chat);
    const r = await this.hooks.placeDraft({ accountId: acc.id, chat: c.name, text: body, client: this.client });
    if (r.result === 'gone') throw new Error(OPEN_FAIL.gone);
    if (r.result === 'busy') throw new Error('上一条草稿还在窗口顶部等用户处理，等用户处理完再放下一条。');
    if (r.result === 'placed') this.log.note({ op: 'draft', client: this.client, text: `给「${c.name}」放了草稿（${acc.name}）` });
    if (r.result === 'placed') return r.unconfirmed ? '草稿已粘贴，但没能确认它出现在输入框里，请用户看一眼。没有发送。' : `草稿已放进「${c.name}」的输入框，没有发送。`;
    return `草稿在窗口顶部等用户点「放进输入框」${r.why ? `（${r.why}）` : ''}。没有发送，不用再调一次。`;
  }

  saveCustomer(a) {
    const acc = a.account ? this.account(a.account) : null;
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
    if (!this.hooks.renameAccount(acc.id, to)) throw new Error(OPEN_FAIL.gone);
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
    if (r === 'not_found') throw new Error(OPEN_FAIL.gone);
    throw new Error('用户没有点确认，账号保留。');
  }
}

function stateOf(a) {
  if (a.status === 'error') return '有问题';
  if (a.login === 'needs_qr') return '要重新扫码';
  if (a.status === 'not_loaded') return '没打开';
  return a.status === 'loading' || a.login !== 'logged_in' ? '加载中' : '在线';
}

const METHODS = [
  { name: 'accounts', params: [], doc: '所有账号：id、name、state（在线 / 加载中 / 要重新扫码 / 没打开 / 有问题）、unreadChats' },
  { name: 'waiting', params: ['account', 'limit'], doc: '没回的客户，等得最久的在前：account、chat、number、waitMinutes、since、unread、recent（最后几条 {me, time, text}）、tags、note。不填 account 看全部号' },
  { name: 'chats', params: ['account', 'query', 'unread', 'limit'], doc: '对话列表，最近的在前：account、chat、number、unread、lastTime、lastFromMe、lastText、group。query 按名字或号码找，unread 为 true 只要未读，不填 account 找全部号' },
  { name: 'messages', params: ['account', 'chat', 'limit'], doc: '一个对话的消息，从旧到新：{me, time, text, sender}。chat 填名字或手机号，limit 默认 30、最多 200' },
  { name: 'customers', params: ['query', 'tag', 'account', 'limit'], doc: '客户资料：id、account、name、phone、tags、note、followUpAt' },
  { name: 'time', params: ['number'], doc: '按手机号算客户当地时间：place、localTime、weekday、part（night / morning / working_hours / evening）' },
  { name: 'replies', params: ['query', 'limit'], doc: '用户存的常用回复：title、text' },
  { name: 'translate', params: ['text', 'to', 'from', 'mode'], doc: '翻译一段文字，返回译文。to 如 en、de、中文' },
  { name: 'open', act: true, params: ['account', 'chat'], doc: '打开对话（客户会看到已读，网页号会刷新一次页面）。连着开几个时一个一个来，中间隔几秒；只是要看消息用 wa.messages，不用打开' },
  { name: 'draft', act: true, params: ['account', 'chat', 'text'], doc: '把写好的回复放进这个对话的输入框，不发送' },
  { name: 'show', act: true, params: ['account'], doc: '窗口切到这个账号' },
  { name: 'saveCustomer', act: true, params: ['id', 'account', 'phone', 'name', 'tags', 'addTags', 'removeTags', 'note', 'appendNote', 'followUpAt'], doc: '新建或修改客户资料，给一个对象。给 id，或 account + phone；没有这个客户就新建。followUpAt 如 2026-11-03T10:00，空字符串清除。用户能撤销' },
  { name: 'addAccount', act: true, params: ['name'], doc: '打开「添加账号」，由用户保存和扫码' },
  { name: 'renameAccount', act: true, params: ['account', 'name'], doc: '改账号名字' },
  { name: 'removeAccount', act: true, params: ['account'], doc: '删除账号，软件会让用户点确认' },
];
const BY_NAME = new Map(METHODS.map((m) => [m.name, m]));

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// 参数按顺序给，或最后（唯一）一个是对象：按名字取
function bind(method, args) {
  const out = {};
  const list = Array.isArray(args) ? [...args] : [];
  const tail = list.length && isObj(list[list.length - 1]) ? list.pop() : null;
  if (list.length > method.params.length) throw new Error(`参数太多。写法：${signature(method)}`);
  list.forEach((v, i) => { out[method.params[i]] = v; });
  for (const [k, v] of Object.entries(tail || {})) {
    if (!method.params.includes(k)) throw new Error(`没有「${k}」这个参数。写法：${signature(method)}`);
    out[k] = v;
  }
  return out;
}
const signature = (m) => (m.name === 'saveCustomer' ? `wa.saveCustomer({ ${m.params.join(', ')} })` : `wa.${m.name}(${m.params.join(', ')})`);

// 脚本里每次 wa.xxx(...) 都走这里
async function callApi(api, name, args, { canAct }) {
  const m = BY_NAME.get(name);
  if (!m) throw new Error(`没有 wa.${name}。能用的：${METHODS.filter((x) => canAct || !x.act).map((x) => x.name).join('、')}`);
  if (m.act && !canAct) throw new Error(`wa.${name} 会改东西，要用 act 工具。`);
  return api[name](bind(m, args));
}

module.exports = { Api, METHODS, callApi, signature, stateOf, readFail, stamp, cleanText, normalizePhone, MAX_AGE_MS };
