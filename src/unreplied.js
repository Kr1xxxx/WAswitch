// 「待回复」：所有号里客户说了话、我们超过 30 分钟还没回的对话（shen 2026-11-18 选的第 2 项）。
//
// 网页号：每分钟在隔离环境里只读一次左侧对话列表（wa-page.js 的 readChatList，reply 选项），
//   看每个对话最后一条前面有没有发送状态的勾（有就是我们发的）和列表上的时间。扫描本身不点击、不滚动、不注入。
//   用户亲手点「待回复」里的网页号客户时（shen 2026-12-15 事项 757 C5 授权），先由 quick-open.js 尝试首屏唯一同名轻点秒切，不重载页面；不满足或失败则无损回退旧的 send?phone= 跳转路径。
//   列表只画出最上面十几个对话，所以记下来的对话要存住：看到它最后一条变成我们发的才去掉（回复后对话会排到最上面，一定看得到）。
//   只看到一次「客户发的」不算，要连着两次（对方正在输入时预览会暂时换成「正在输入…」，没有勾）。
//   列表画出来的对话已经往前排到比某个记下的对话还早，它却不在里面（存成联系人改了名字、归档、删了、换了号）：去掉。
//   只列私聊。群：默认群头像，或者预览前面有「发送人: 」（头像是照片的群只能这样认）。搜索或筛选时读到的不用。
//   以前只列查得到号码的，真号上存了名字的客户多半查不到，一个都列不出来（1.0.17）；现在查不到号码也列，点开时再查。
//   勾一个都认不出时（WhatsApp 改了图标名）只信未读角标：有未读的列，没未读的去掉。
// 轻量号：本机聊天缓存是全的（lite/session.mjs 的 chatList），每次整份替换。
//
// 已完成：点了圆圈的（how: 'tick'），和列出来以后我们回了、列表上看到最后一条是我们发的（how: 'replied'）。记下 doneAt，留 7 天。
//   客户再发一条（未读变多，或者今天的时间比记下的晚、连着两次读到）又回到待回复。
//   点已完成那行的绿勾放回原来那一段；放回的「回过的」记 keep，之后看到是我们发的也不再自己挪去已完成，要再点圆圈。
// 存在本机 unreplied.json（号、对话名字、号码、时间，加上客户最后一句的预览 last，最多 120 字，只在待回复页显示，不上传、不进日志）。
//   这是能重新读出来的数据，文件坏了就从空的开始。
//
// 待跟进（followup.js）：AI 看了打开的对话，认为我们还欠客户一件事。每个对话记一条 todos（看过的结尾编号 sig、我们最后说话的时间 at，
//   有事时多存 AI 写的那句 what（最多 20 字）和到期时间 due），不存聊天原文。到期了才列，和待回复在同一张表里。
//   我们在对话里又说了话：AI 重新看，换成新的或者去掉；没打开对话、但列表上看到我们后来又发了（手机上回的）：去掉。
//   客户回了话：留着。点了圆圈：记成办完了（同一个结尾不再出现）。到期 7 天后不再列。
const { dueOf } = require('./followup');
const THRESHOLD_MS = 30 * 60 * 1000; // 等了这么久才列出来（shen 2026-11-18 从 2 小时改成 30 分钟）
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 超过 7 天没回的不再列（多半是不用回的）
const MAX_PER_ACC = 300;
const MIN_HITS = 2;
const MIN = 60000;
// 一次读到这么多个已读的私聊、却一个勾都没有：多半是 WhatsApp 改了图标，这次只信未读角标（不然所有对话都会被当成没回）。
// 有未读的不算（早上一堆客户的未读本来就没有勾）
const NO_TICK_ROWS = 6;
const LAST_MAX = 120; // 客户最后一句最多存这么多字
const lastOf = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, LAST_MAX) : '');
// 已经在待回复里列出来过（不是刚冒出来的）
const listed = (e, now) => e.hits >= MIN_HITS && now - e.since >= THRESHOLD_MS;
// 去掉已完成的那几个字段（放回去、客户又发了一条）
const active = ({ doneAt, how, back, ...rest }) => ({ ...rest, dismissed: false });
const cleanKey = (name) => String(name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
// 待跟进按这个 key 记：对话列表和打开的对话顶上，名字前后的方向符号不一定一样，去掉再比
const todoKey = (name) => cleanKey(String(name || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''));

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

class Unreplied {
  constructor({ now = Date.now, load = () => null, save = () => {} } = {}) {
    this.now = now;
    this.save = save;
    this.byAcc = new Map(); // 账号 id -> Map(对话 key -> { name, since, hits, sig, unread, dismissed, digits?, jid?, last?, doneAt?, how?, back?, keep?, outAt? })
    this.todos = new Map(); // 账号 id -> Map(对话 key -> { name, sig, at, what?, due?, done?, doneAt?, how?, keep?, digits?, jid? })
    const data = load();
    if (isPlainObj(data) && data.v === 1 && isPlainObj(data.accounts)) {
      for (const [id, chats] of Object.entries(data.accounts)) {
        if (BAD_KEYS.has(id) || !isPlainObj(chats)) continue;
        const m = new Map();
        for (const [key, e] of Object.entries(chats)) {
          if (BAD_KEYS.has(key) || !isPlainObj(e) || !Number.isFinite(e.since) || typeof e.name !== 'string') continue;
          m.set(key, {
            name: e.name.slice(0, 100), since: e.since, hits: Number(e.hits) || 0, sig: String(e.sig || ''), unread: Number(e.unread) || 0, dismissed: e.dismissed === true,
            ...(typeof e.digits === 'string' && /^\d{7,15}$/.test(e.digits) ? { digits: e.digits } : {}),
            ...(typeof e.jid === 'string' ? { jid: e.jid } : {}),
            ...(typeof e.last === 'string' && e.last ? { last: e.last.slice(0, LAST_MAX) } : {}),
            ...(e.dismissed === true && Number.isFinite(e.doneAt) ? { doneAt: e.doneAt, how: e.how === 'replied' ? 'replied' : 'tick' } : {}),
            ...(e.back > 0 ? { back: 1 } : {}),
            ...(e.keep === true ? { keep: true } : {}),
            ...(Number.isFinite(e.outAt) ? { outAt: e.outAt } : {}),
          });
        }
        if (m.size) this.byAcc.set(String(id), m);
      }
      const todos = isPlainObj(data.todos) ? data.todos : {};
      for (const [id, chats] of Object.entries(todos)) {
        if (BAD_KEYS.has(id) || !isPlainObj(chats)) continue;
        const m = new Map();
        for (const [key, e] of Object.entries(chats)) {
          if (BAD_KEYS.has(key) || !isPlainObj(e)) continue;
          const normKey = todoKey(key);
          if (!normKey || BAD_KEYS.has(normKey)) continue;
          const t = cleanTodo(e);
          if (t) m.set(normKey, t);
        }
        if (m.size) this.todos.set(String(id), m);
      }
    }
  }

  toJSON() {
    const accounts = {};
    for (const [id, m] of this.byAcc) {
      if (BAD_KEYS.has(id)) continue;
      accounts[id] = Object.fromEntries([...m.entries()].filter(([k]) => !BAD_KEYS.has(k)));
    }
    const todos = {};
    for (const [id, m] of this.todos) {
      if (BAD_KEYS.has(id) || !m.size) continue;
      const entries = [...m.entries()].filter(([k]) => !BAD_KEYS.has(k));
      if (entries.length) todos[id] = Object.fromEntries(entries);
    }
    return { v: 1, accounts, todos };
  }

  changed() { this.save(this.toJSON()); }

  acc(id) {
    let m = this.byAcc.get(id);
    if (!m) { m = new Map(); this.byAcc.set(id, m); }
    return m;
  }

  // 网页号读到的对话列表（readChatList 的 chats，带 out、age、sender）。filtered：搜索或筛选时读到的；
  // atTop：列表在最上面（用户往下翻过时画出来的只是更早的对话，不能拿来判断谁不在列表上了）。
  // 返回这次读到的计数（只有数字，main.js 写日志用）；ok 为假表示这次读到的没用
  ingestWeb(id, chats, { filtered = false, atTop = false } = {}) {
    const st = { ok: false, rows: Array.isArray(chats) ? chats.length : 0, groups: 0, solo: 0, out: 0, unread: 0, aged: 0, noTick: false };
    if (!Array.isArray(chats) || filtered) return st;
    const isGroup = (c) => c.is_group === true || c.sender === true;
    const solo = chats.filter((c) => c && c.name && !isGroup(c));
    const read = solo.filter((c) => !(c.unread > 0));
    st.ok = true;
    st.groups = chats.length - solo.length;
    st.solo = solo.length;
    st.out = solo.filter((c) => c.out === true).length;
    st.unread = solo.length - read.length;
    st.aged = solo.filter((c) => Number.isFinite(c.age)).length;
    st.noTick = read.length >= NO_TICK_ROWS && st.out === 0;
    const m = this.acc(String(id));
    const now = this.now();
    let dirty = false;
    const seen = new Set();
    // 认出是群的：以前当成私聊记下的去掉
    for (const c of chats) {
      if (!c || !c.name || !isGroup(c)) continue;
      const key = cleanKey(c.name);
      if (m.has(key) && !m.get(key).jid) { m.delete(key); dirty = true; }
    }
    const todos = this.todos.get(String(id));
    for (const c of solo) {
      const key = cleanKey(c.name);
      if (!key) continue;
      seen.add(key);
      // 列表上看到我们在待跟进记下以后又发了消息（比如在手机上回的）：去掉。只信今天的钟点；手动标记（manual + keep）绝不自动误删
      const td = todos && todos.get(todoKey(key));
      if (td && !td.done && !td.keep && !td.manual && c.out === true && Number.isFinite(c.age) && /\d[:.]\d\d/.test(String(c.time || ''))) {
        const sent = Math.floor((now - c.age * MIN) / MIN) * MIN;
        if (sent > td.at + MIN) { this.todoReplied(todos, todoKey(key), now); dirty = true; }
      }
      const e = m.get(key);
      const unread = Number(c.unread) || 0;
      const incoming = unread > 0 || (!st.noTick && c.out === false);
      if (c.muted) { if (e) { m.delete(key); dirty = true; } continue; }
      if (!incoming) {
        if (!e) continue;
        // 我们最后发的那条的时间（今天的钟点才准）：之后看到比它新的时间才算客户又发了，「正在输入…」时列表上还是这个时间
        const outAt = c.out === true && /\d[:.]\d\d/.test(String(c.time || '')) && Number.isFinite(c.age) ? Math.floor((now - c.age * MIN) / MIN) * MIN : 0;
        // 已完成的留着（打字时的「正在输入…」算一次的那个也清掉）；放回去的照旧列着
        if (e.doneAt || e.keep) {
          const next = { ...e, ...(outAt > (e.outAt || 0) ? { outAt } : {}) };
          delete next.back;
          if (JSON.stringify(next) !== JSON.stringify(e)) { m.set(key, next); dirty = true; }
          continue;
        }
        // 列出来以后我们回了：挪到已完成。认不出勾的号、还没列出来的、旧版本点了圆圈的：照旧去掉
        if (c.out === true && !e.dismissed && listed(e, now)) m.set(key, { ...e, dismissed: true, unread: 0, doneAt: Math.floor(now / MIN) * MIN, how: 'replied', ...(outAt ? { outAt } : {}) });
        else m.delete(key);
        dirty = true;
        continue;
      }
      if (!Number.isFinite(c.age)) continue; // 认不出时间（更早的日期）：不新加，已有的照旧
      const since = Math.floor((now - c.age * MIN) / MIN) * MIN; // 取整到分钟，不然每分钟都要写盘
      const sig = String(c.time || '');
      const last = lastOf(c.last);
      if (!e) {
        const digits = digitsOfTitle(key);
        m.set(key, { name: key, since, hits: 1, sig, unread, dismissed: false, ...(digits ? { digits } : {}), ...(last ? { last } : {}) });
        dirty = true;
        continue;
      }
      // 今天的钟点是准的（客户又发了一条就用新的时间）；昨天、星期几只是下限，留着以前读到的更准的那个
      const exact = /\d[:.]\d\d/.test(sig);
      let next;
      if (e.dismissed) {
        // 办完的，客户又发了一条才回到待回复：未读变多，或者今天的时间比记下的晚。过了半夜「21:40」变成「昨天」不算。
        // 只看时间时要连着两次（我们回过以后，对方正在输入也会让预览暂时没有勾）
        const newer = exact && since > Math.max(e.since, e.outAt || 0) + MIN;
        if (unread > (e.unread || 0) || (newer && e.back)) next = { ...active(e), since, hits: MIN_HITS, sig, unread, ...(last ? { last } : {}) };
        else next = { ...e, unread, ...(newer ? { back: 1 } : {}) };
        if (next.dismissed === false) { delete next.back; delete next.keep; delete next.outAt; if (!last) delete next.last; }
        if (!newer && next.back) delete next.back;
      } else {
        // 放回去的回过的对话：列表时间还是我们发的那条（对方正在输入）时不挪等待时间；客户真的又发了一条就不再留着（下次回了照常进已完成）
        const fresh = exact && since > Math.max(e.since, e.outAt || 0) + MIN;
        const hold = e.keep && exact && !fresh && e.outAt && since <= e.outAt + MIN;
        next = { ...e, since: hold ? e.since : exact ? since : Math.min(e.since, since), hits: Math.min(e.hits + 1, MIN_HITS), sig, unread, ...(last ? { last } : {}) };
        if (e.keep && (fresh || unread > (e.unread || 0))) { delete next.keep; delete next.outAt; }
      }
      if (JSON.stringify(next) !== JSON.stringify(e)) { m.set(key, next); dirty = true; }
    }
    // 画出来的（不置顶的）对话往前排到了多久以前：记下的对话比这还新却不在里面，说明已经不在列表上了
    let reach = 0;
    for (const c of atTop ? chats : []) {
      if (!c || c.pinned || !c.time) continue;
      reach = Number.isFinite(c.age) ? Math.max(reach, c.age * MIN) : Infinity;
    }
    for (const [key, e] of m) {
      if (seen.has(key) || e.jid) continue;
      if (now - e.since + 2 * MIN < reach) { m.delete(key); dirty = true; }
    }
    if (this.trim(m)) dirty = true;
    if (todos && this.trimTodos(todos)) dirty = true;
    if (dirty) this.changed();
    return st;
  }

  // 轻量号：后台进程的全部对话 [{ jid, name, group, me, wait, ts }]（wait = 我们最后一条之后客户第一条的时间，秒）
  ingestLite(id, chats) {
    if (!Array.isArray(chats)) return;
    const old = this.byAcc.get(String(id)) || new Map();
    const m = new Map();
    const now = this.now();
    for (const c of chats) {
      if (!c || typeof c.jid !== 'string' || c.group) continue;
      const prev = old.get(c.jid);
      const name = String(c.name || '').slice(0, 100);
      if (c.me === true) {
        // 我们最后说话：已完成的、放回去的留着；列出来过的挪到已完成
        if (!prev) continue;
        if ((prev.dismissed && prev.doneAt) || (!prev.dismissed && prev.keep)) m.set(c.jid, { ...prev, name });
        else if (!prev.dismissed && listed(prev, now)) m.set(c.jid, { ...prev, name, dismissed: true, doneAt: Math.floor(now / MIN) * MIN, how: 'replied' });
        continue;
      }
      if (c.me !== false || !(c.wait > 0)) continue;
      const sig = String(c.ts || '');
      // 最后一条没变（ts 一样）：办完的、放回去的照旧
      if (prev && prev.sig === sig && (prev.dismissed || prev.keep)) { m.set(c.jid, { ...prev, name }); continue; }
      const last = lastOf(c.preview);
      m.set(c.jid, { name, since: c.wait * 1000, hits: MIN_HITS, sig, dismissed: false, jid: c.jid, ...(last ? { last } : {}) });
    }
    this.trim(m);
    // 待跟进：我们后来又发了消息（手机上回的）就去掉
    let dirty = false;
    const todos = this.todos.get(String(id));
    if (todos) {
      const byJid = new Map(chats.filter((c) => c && typeof c.jid === 'string').map((c) => [c.jid, c]));
      for (const [key, t] of todos) {
        const c = byJid.get(key);
        if (c && !t.done && !t.keep && !t.manual && c.me === true && Number(c.ts) * 1000 > t.at + MIN) { this.todoReplied(todos, key, now); dirty = true; }
      }
      if (this.trimTodos(todos)) dirty = true;
    }
    if (!dirty && JSON.stringify(Object.fromEntries(m)) === JSON.stringify(Object.fromEntries(old))) return;
    if (m.size) this.byAcc.set(String(id), m); else this.byAcc.delete(String(id));
    this.changed();
  }

  // 去掉太久的（已完成的从办完时算）；每个号最多留 MAX_PER_ACC 个（先丢最久的）
  trim(m) {
    const now = this.now();
    const at = (e) => (e.doneAt ? Math.max(e.since, e.doneAt) : e.since);
    let dirty = false;
    for (const [k, e] of m) if (now - at(e) > MAX_AGE_MS) { m.delete(k); dirty = true; }
    if (m.size > MAX_PER_ACC) {
      const keys = [...m.entries()].sort((a, b) => at(a[1]) - at(b[1])).slice(0, m.size - MAX_PER_ACC).map(([k]) => k);
      for (const k of keys) m.delete(k);
      dirty = true;
    }
    return dirty;
  }

  // 列出来的：等了 30 分钟以上、没点办完的待回复，加上到期了的待跟进（含手动稍后跟进），等得最久的在前。
  // 同一个对话两种都有时只列一行（kind: 'reply'，带上 what 与手动跟进标记）
  list(ids = null, member = undefined) {
    const now = this.now();
    const rows = new Map();
    for (const [id, m] of this.byAcc) {
      if (ids && !ids.has(id)) continue;
      for (const [key, e] of m) {
        if (e.dismissed || e.hits < MIN_HITS) continue;
        const wait = now - e.since;
        if (wait < THRESHOLD_MS || wait > MAX_AGE_MS) continue;
        rows.set(`${id}\n${todoKey(key)}`, { accountId: id, key, kind: 'reply', name: e.name, since: e.since, ...(e.last ? { last: e.last } : {}) });
      }
    }
    for (const [id, m] of this.todos) {
      if (ids && !ids.has(id)) continue;
      for (const [key, t] of m) {
        if (!todoVisibleForMember(t, member)) continue;
        if (!todoShown(t, now)) continue;
        const remindAt = t.manual ? (Number.isFinite(t.remindAt) ? t.remindAt : t.due) : null;
        const r = rows.get(`${id}\n${key}`);
        if (r) {
          r.what = t.what;
          if (t.manual) {
            r.manual = true;
            r.remindAt = remindAt;
          }
        } else {
          rows.set(`${id}\n${key}`, {
            accountId: id,
            key,
            kind: 'todo',
            name: t.name,
            since: t.manual ? remindAt : t.at,
            what: t.what,
            ...(t.manual ? { manual: true, remindAt } : {}),
          });
        }
      }
    }
    return [...rows.values()].sort((a, b) => a.since - b.since);
  }

  // 已完成：点了圆圈的和回过的（7 天内），最近办完的在前。还在上面两段里的对话不再列
  doneList(ids = null, member = undefined) {
    const open = new Set(this.list(ids, member).map((r) => `${r.accountId}\n${todoKey(r.key)}`));
    const rows = new Map();
    const add = (id, key, kind, name, doneAt) => {
      const k = `${id}\n${todoKey(key)}`;
      if (open.has(k)) return;
      const r = rows.get(k);
      if (!r || doneAt > r.doneAt) rows.set(k, { accountId: id, key: r ? r.key : key, kind: r ? r.kind : kind, name, doneAt });
    };
    for (const [id, m] of this.byAcc) {
      if (ids && !ids.has(id)) continue;
      for (const [key, e] of m) if (e.dismissed && Number.isFinite(e.doneAt)) add(id, key, 'reply', e.name, e.doneAt);
    }
    for (const [id, m] of this.todos) {
      if (ids && !ids.has(id)) continue;
      for (const [key, t] of m) {
        if (!todoVisibleForMember(t, member)) continue;
        if (t.done && Number.isFinite(t.doneAt)) add(id, key, 'todo', t.name, t.doneAt);
      }
    }
    return [...rows.values()].sort((a, b) => b.doneAt - a.doneAt);
  }

  get(id, key) { return this.byAcc.get(String(id))?.get(String(key)) || null; }
  getTodo(id, key) { return this.todos.get(String(id))?.get(todoKey(key)) || null; }
  // 这个对话点过「办完」，之后客户没再说话（key：网页号是对话名字，轻量号是 jid）。AI 接口列没回的客户时用
  isDone(id, key, lastAt) {
    const e = this.byAcc.get(String(id))?.get(/@/.test(key) ? String(key) : cleanKey(key));
    return !!(e && e.dismissed && e.doneAt && lastAt <= e.doneAt + MIN);
  }
  // 被动回填客户号码（仅接收可信来源，只补不改，已有值不覆盖）
  setDigits(id, key, digits) {
    const accId = String(id || '');
    const k = String(key || '');
    const d = String(digits || '');
    if (!accId || !k || !/^\d{7,15}$/.test(d)) return false;
    let dirty = false;
    const m = this.byAcc.get(accId);
    if (m) {
      let e = m.get(k);
      let realKey = k;
      if (!e) {
        const tk = todoKey(k);
        for (const [ek, ev] of m) {
          if (todoKey(ek) === tk) { e = ev; realKey = ek; break; }
        }
      }
      if (e && !e.digits) {
        m.set(realKey, { ...e, digits: d });
        dirty = true;
      }
    }
    const tm = this.todos.get(accId);
    if (tm) {
      const tk = todoKey(k);
      const t = tm.get(tk);
      if (t && !t.digits) {
        tm.set(tk, { ...t, digits: d });
        dirty = true;
      }
    }
    if (dirty) this.changed();
    return dirty;
  }
  // 打开对话用：待回复那条，没有就用待跟进那条（名字、号码、轻量号的 jid）；按成员归属隔离他人手动跟进
  entry(id, key, member = undefined) {
    const e = this.get(id, key);
    if (e) return e;
    const t = this.getTodo(id, key);
    return t && todoVisibleForMember(t, member) ? t : null;
  }

  // 待跟进：这个对话看过的那个结尾（followup.js 用来判断同一个结尾不再看）；他人隐藏的手动跟进不参与
  analyzed(id, key, member = undefined) {
    const t = this.getTodo(id, key);
    if (!t || !todoVisibleForMember(t, member)) return '';
    return t.sig || '';
  }

  // AI 看完了一个对话：info = { name, digits?, jid? }；result 是 followup.js parseTodo 的结果（null 当没有）；
  // sig = 看的那个结尾的编号，lastAt = 我们最后说话的时间。soon 和待回复一样过 30 分钟列
  setTodo(id, key, info, result, { sig, lastAt } = {}, member = undefined) {
    key = todoKey(key);
    if (!id || !key || typeof sig !== 'string' || !Number.isFinite(lastAt)) return false;
    let m = this.todos.get(String(id));
    if (!m) { m = new Map(); this.todos.set(String(id), m); }
    const existing = m.get(String(key));
    // 当前成员的进行中手动跟进不被 AI 覆盖，但同步推进 sig，防止 followup 每 45-60s 无限循环调 LLM
    if (existing && existing.manual === true && !existing.done && todoVisibleForMember(existing, member)) {
      const nextSig = sig.slice(0, 300);
      if (existing.sig !== nextSig) {
        m.set(String(key), { ...existing, sig: nextSig });
        this.changed();
      }
      return false;
    }
    const base = {
      name: String((info && info.name) || key).slice(0, 100), sig: sig.slice(0, 300), at: lastAt,
      ...(info && typeof info.digits === 'string' && /^\d{7,15}$/.test(info.digits) ? { digits: info.digits } : {}),
      ...(info && typeof info.jid === 'string' ? { jid: info.jid } : {}),
    };
    const t = result && result.todo === true && result.what ? { ...base, what: result.what, due: dueOf(result.when, lastAt, THRESHOLD_MS) } : base;
    m.set(String(key), t);
    this.trimTodos(m);
    this.changed();
    return true;
  }

  // 手动标记「稍后跟进」：带 manual: true, keep: true, member, remindAt；同对话重复设置覆盖更新，绝不产生重复行
  setManual(id, key, info, { remindAt, what = '稍后跟进', member = '' } = {}) {
    key = todoKey(key);
    if (!id || !key || !Number.isFinite(remindAt)) return null;
    let m = this.todos.get(String(id));
    if (!m) { m = new Map(); this.todos.set(String(id), m); }
    const prev = m.get(String(key));
    const mem = cleanMember(member);
    const label = Array.from(String(what || '稍后跟进').replace(/[\u00b7\u2022]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 20).join('').trim() || '稍后跟进';
    const digits = (info && typeof info.digits === 'string' && /^\d{7,15}$/.test(info.digits))
      ? info.digits
      : ((prev && prev.digits) || digitsOfTitle(key) || '');
    const jid = (info && typeof info.jid === 'string' && info.jid)
      ? info.jid
      : ((prev && prev.jid) || '');
    const entry = {
      name: String((info && info.name) || key).slice(0, 100),
      sig: 'manual',
      at: this.now(),
      what: label,
      due: remindAt,
      remindAt,
      manual: true,
      keep: true,
      member: mem,
      ...(digits ? { digits } : {}),
      ...(jid ? { jid } : {}),
    };
    m.set(String(key), entry);
    this.trimTodos(m);
    this.changed();
    return entry;
  }

  getManual(id, key, member = undefined) {
    const t = this.getTodo(id, key);
    if (!t || t.manual !== true || t.done) return null;
    if (!todoVisibleForMember(t, member)) return null;
    return t;
  }

  // 一键取消手动稍后跟进：只删 todos 里归属当前成员的 manual 项，绝不误伤自动检测的待回复（byAcc）、AI 待跟进或他人条目
  cancelManual(id, key, member = undefined) {
    const accId = String(id || '');
    const k = todoKey(key);
    if (!accId || !k) return null;
    const m = this.todos.get(accId);
    const t = m && m.get(k);
    if (!t || t.manual !== true || !todoVisibleForMember(t, member)) return null;
    m.delete(k);
    if (!m.size) this.todos.delete(accId);
    this.changed();
    return t;
  }

  // 隐私隔离：keepMember === null 清全部手动项（personChanged）；'' 清全部带 member 的手动项（退登/令牌失效）；非空字符串清非该成员的手动项
  pruneManual(keepMember) {
    let removed = 0;
    const keep = keepMember === null ? null : cleanMember(keepMember);
    for (const [accId, m] of [...this.todos.entries()]) {
      for (const [k, t] of [...m.entries()]) {
        if (!t || t.manual !== true) continue;
        const drop = keep === null ? true : keep ? t.member !== keep : !!t.member;
        if (drop) { m.delete(k); removed += 1; }
      }
      if (!m.size) this.todos.delete(accId);
    }
    if (removed) this.changed();
    return removed;
  }

  // 清理已不存在或已停用账号（!isValidAccount(accId)）在磁盘上残留的手动跟进项
  pruneManualAccounts(isValidAccount) {
    if (typeof isValidAccount !== 'function') return 0;
    let removed = 0;
    for (const [accId, m] of [...this.todos.entries()]) {
      if (isValidAccount(accId)) continue;
      for (const [k, t] of [...m.entries()]) {
        if (t && t.manual === true) { m.delete(k); removed += 1; }
      }
      if (!m.size) this.todos.delete(accId);
    }
    if (removed) this.changed();
    return removed;
  }

  // 账号停用（parkAccount）：只清该账号关联的手动跟进项，保留非手动缓存
  dropManual(id) {
    const accId = String(id || '');
    const m = this.todos.get(accId);
    if (!m) return 0;
    let removed = 0;
    for (const [k, t] of [...m.entries()]) {
      if (t && t.manual === true) { m.delete(k); removed += 1; }
    }
    if (!m.size) this.todos.delete(accId);
    if (removed) this.changed();
    return removed;
  }

  // 点了圆圈（办完了）：待回复那条、待跟进那条都挪到已完成。返回原来的，什么都没有返回 null。
  // 待跟进只在已经列出来（到期了、行上看得到那句）且归属当前成员时才一起办完：还没到期的（比如明天 9:00 的）照样到时间出现
  done(id, key, member = undefined) {
    const e = this.get(id, key);
    const tRaw = this.getTodo(id, key);
    const t = tRaw && todoVisibleForMember(tRaw, member) ? tRaw : null;
    const now = this.now();
    const at = Math.floor(now / MIN) * MIN;
    const old = { reply: e && !e.dismissed ? e : null, todo: t && todoShown(t, now) ? t : null };
    if (!old.reply && !old.todo) return null;
    if (old.reply) { const { keep, back, ...rest } = e; this.acc(String(id)).set(String(key), { ...rest, dismissed: true, doneAt: at, how: 'tick' }); }
    if (old.todo) { const { keep, ...rest } = t; this.todos.get(String(id)).set(todoKey(key), { ...rest, done: true, doneAt: at, how: 'tick' }); }
    this.changed();
    return { ...old, name: (old.reply || old.todo).name };
  }

  // 已完成那行点了绿勾：放回原来那一段（kind 是那一行写的 reply / todo，不给就两种都放回）。
  // 回过的（how: 'replied'）记 keep，不然下一次读列表又会自己挪回已完成；他人手动项不可操作
  restore(id, key, kind = null, member = undefined) {
    let dirty = false;
    const e = kind === 'todo' ? null : this.get(id, key);
    if (e && e.dismissed && e.doneAt) {
      this.acc(String(id)).set(String(key), { ...active(e), ...(e.how === 'replied' ? { keep: true } : {}) });
      dirty = true;
    }
    const tRaw = kind === 'reply' ? null : this.getTodo(id, key);
    const t = tRaw && todoVisibleForMember(tRaw, member) ? tRaw : null;
    if (t && t.done && t.doneAt) {
      const { done, doneAt, how, ...rest } = t;
      this.todos.get(String(id)).set(todoKey(key), { ...rest, ...(how === 'replied' || t.manual ? { keep: true } : {}) });
      dirty = true;
    }
    if (dirty) this.changed();
    return dirty;
  }

  // 待跟进：我们后来又发了消息。已经列出来的挪到已完成，还没到期的去掉
  todoReplied(todos, key, now) {
    const t = todos.get(key);
    if (t && todoShown(t, now)) todos.set(key, { ...t, done: true, doneAt: Math.floor(now / MIN) * MIN, how: 'replied' });
    else todos.delete(key);
  }

  dismiss(id, key) {
    const e = this.get(id, key);
    if (!e || e.dismissed) return null;
    this.acc(String(id)).set(String(key), { ...e, dismissed: true });
    this.changed();
    return e;
  }

  undismiss(id, key) {
    const e = this.get(id, key);
    if (!e || !e.dismissed) return false;
    this.acc(String(id)).set(String(key), { ...e, dismissed: false });
    this.changed();
    return true;
  }

  // 待跟进：太久的去掉；每个号最多留 MAX_PER_ACC 个（先丢最久的）
  trimTodos(m) {
    const now = this.now();
    let dirty = false;
    for (const [k, t] of m) if (now - Math.max(t.at, t.due || 0, t.doneAt || 0) > MAX_AGE_MS) { m.delete(k); dirty = true; }
    if (m.size > MAX_PER_ACC) {
      const keys = [...m.entries()]
        .sort((a, b) => (a[1].manual === true ? 1 : 0) - (b[1].manual === true ? 1 : 0) || a[1].at - b[1].at)
        .slice(0, m.size - MAX_PER_ACC)
        .map(([k]) => k);
      for (const k of keys) m.delete(k);
      dirty = true;
    }
    return dirty;
  }

  // 删掉了这个号（或者退出登录、换了号）
  drop(id) {
    const a = this.byAcc.delete(String(id));
    const b = this.todos.delete(String(id));
    if (a || b) this.changed();
  }
}

const cleanMember = (v) => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, 120) : '');
function todoVisibleForMember(t, member) {
  if (!t || t.manual !== true || member === undefined) return true;
  const cur = cleanMember(member);
  const owner = cleanMember(t.member);
  if (cur) return owner === cur;
  return !owner;
}

// 读文件时的一条待跟进：字段类型不对的丢掉
function cleanTodo(e) {
  if (!e || typeof e !== 'object' || typeof e.name !== 'string' || typeof e.sig !== 'string' || !Number.isFinite(e.at)) return null;
  const t = { name: e.name.slice(0, 100), sig: e.sig.slice(0, 300), at: e.at };
  if (e.manual === true) {
    const remindAt = Number.isFinite(e.remindAt) ? e.remindAt : (Number.isFinite(e.due) ? e.due : NaN);
    if (!Number.isFinite(remindAt)) return null;
    const rawWhat = typeof e.what === 'string' ? e.what.replace(/[\u00b7\u2022]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const what = Array.from(rawWhat || '稍后跟进').slice(0, 20).join('').trim() || '稍后跟进';
    Object.assign(t, { what, due: remindAt, remindAt, manual: true, member: cleanMember(e.member) });
    if (e.done === true) {
      t.done = true;
      if (Number.isFinite(e.doneAt)) Object.assign(t, { doneAt: e.doneAt, how: e.how === 'replied' ? 'replied' : 'tick' });
    } else if (e.keep === true) {
      t.keep = true;
    }
  } else {
    if (typeof e.what === 'string' && e.what.trim() && Number.isFinite(e.due)) Object.assign(t, { what: Array.from(e.what).slice(0, 20).join(''), due: e.due });
    if (t.what && e.done === true) {
      t.done = true;
      if (Number.isFinite(e.doneAt)) Object.assign(t, { doneAt: e.doneAt, how: e.how === 'replied' ? 'replied' : 'tick' });
    } else if (t.what && e.keep === true) t.keep = true;
  }
  if (typeof e.digits === 'string' && /^\d{7,15}$/.test(e.digits)) t.digits = e.digits;
  if (typeof e.jid === 'string') t.jid = e.jid;
  return t;
}
const todoShown = (t, now) => !!(t.what && !t.done && Number.isFinite(t.due) && now >= t.due && now - t.due <= MAX_AGE_MS);

// 号码样子的对话名字（没存联系人的号，如 "+33 6 12 34 56 78"）→ 只有数字；不是号码返回 ''
function digitsOfTitle(name) {
  const t = String(name || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!/^\+?[\d\s().-]{7,24}$/.test(t)) return '';
  const d = t.replace(/\D/g, '');
  return /^\d{7,15}$/.test(d) ? d : '';
}
const normTitle = (t) => String(t || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// 「待回复」秒切用的对话 key：号码样子的标题按数字比，其余按 cleanKey + normTitle 比（和 todoKey/normTitle 去方向符号的规则一致）。
// 这个函数会原样放进页面的隔离环境（wa-page.js 的 QUICK_ROW_CODE），不能引用外面的变量。
function quickKeyOf(name) {
  const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const bare = clean.replace(BIDI, '').trim();
  if (/^\+?[\d\s().-]{7,24}$/.test(bare)) {
    const d = bare.replace(/\D/g, '');
    if (/^\d{7,15}$/.test(d)) return 'tel:' + d;
  }
  const n = bare.replace(/\s+/g, ' ').trim().toLowerCase();
  return n ? 'name:' + n : '';
}

// 点了「待回复」里的一个对话：切到那个号并打开这个对话。
// 轻量号：直接选中这个对话。
// 网页号：已经开着就只切过去；否则若未带 force 且注入了 quickOpen（shen 2026-12-15 事项 757 C5 授权），
//   先尝试首屏唯一同名私聊轻点秒切（不重载页面，成功返回 { result: 'opened', via: 'click' }；被打断直接收手不回退）；
//   不满足或失败时无损回退 WhatsApp 自己的 send?phone= 链接打开（和 MCP 的打开对话同一条路），
//   号码从名字认（没存联系人的号），认不出就只读查 WhatsApp 本地的联系人（wa-page.js 的 lookupPeerPhone）。
//   跳转打开要刷新这个号的页面：输入框里有没发的字时先回 not_empty，界面问过用户再带 force 来。查不到号码就只切到那个号。
// deps（main.js 提供）：store()、findAcc(id)、isLite(acc)、locked()、webContents(id) -> wc | null、
//   waPage: { readChatPeer, lookupPeerPhone, composeState }、activate(id)（切过去并拿到前台）、liteOpen(id, jid)、
//   openNumber(id, digits) -> chat-open.js 的 openForUser 的结果、quickOpen?(ctx) -> { result: 'opened' | 'fallback' | 'abort', why? }
// 返回 { result: 'opened' | 'already' | 'switched' | 'not_empty' | 'gone' | 'busy' | 'failed', via?: 'click' }
function createUnrepliedOpener(deps) {
  let openGen = 0;
  async function open(accountId, key, force = false, opts = null) {
    const my = ++openGen;
    const acc = deps.findAcc(accountId);
    const member = typeof deps.member === 'function' ? deps.member() : undefined;
    const e = acc ? deps.store().entry(accountId, key, member) : null;
    if (!acc || !e || deps.locked()) return { result: 'gone' };
    let activated = false;
    const stale = () => {
      if (deps.locked()) return { result: 'gone' };
      if (my !== openGen) return { result: 'busy' };
      if (activated && typeof deps.activeId === 'function' && deps.activeId() !== accountId) return { result: 'busy' };
      return null;
    };
    const act = async () => { if (!activated) { activated = true; await deps.activate(accountId); } };
    if (deps.isLite(acc)) {
      await act();
      const s = stale();
      if (s) return s;
      deps.liteOpen(accountId, e.jid || key);
      return { result: 'opened' };
    }
    const wc = deps.webContents(accountId);
    if (!wc) {
      await act();
      const s = stale();
      if (s) return s;
      return { result: 'switched' };
    }
    const peer = await deps.waPage.readChatPeer(wc);
    { const s = stale(); if (s) return s; }
    if (peer && peer.title && normTitle(peer.title) === normTitle(e.name)) {
      await act();
      const s = stale();
      if (s) return s;
      return { result: 'already' };
    }
    if (!force && typeof deps.quickOpen === 'function') {
      const q = await deps.quickOpen({ accountId, wc, name: e.name, digits: e.digits || digitsOfTitle(e.name), before: peer, activate: act });
      if (q && q.result === 'opened') return { result: 'opened', via: 'click' };
      if (q && q.result === 'abort') return { result: q.why === 'locked' ? 'gone' : 'busy' };
      const s = stale();
      if (s) return s;
    }
    let digits = e.digits || digitsOfTitle(e.name);
    if (!digits) {
      const r = await deps.waPage.lookupPeerPhone(wc, { title: e.name });
      const s = stale();
      if (s) return s;
      digits = (r && r.digits) || '';
      if (digits && /^(?:lid:|msg:|drawer:)/.test(String((r && r.why) || '')) && typeof deps.store().setDigits === 'function') {
        if (deps.store().setDigits(accountId, key, digits) && typeof deps.onDigits === 'function') deps.onDigits();
      }
    }
    if (!digits) {
      await act();
      const s = stale();
      if (s) return s;
      return { result: 'switched' };
    }
    if (!force) {
      const st = await deps.waPage.composeState(wc, '');
      const s = stale();
      if (s) return s;
      if (st && st.box && !st.empty) {
        const restore = opts && Object.prototype.hasOwnProperty.call(opts, 'restoreUnreplied') ? opts.restoreUnreplied : deps.restoreUnreplied;
        if (activated && typeof restore === 'function') await restore();
        return { result: 'not_empty' };
      }
    }
    await act();
    { const s = stale(); if (s) return s; }
    const r = await deps.openNumber(accountId, digits);
    const result = r && ['opened', 'already', 'busy'].includes(r.result) ? r.result : 'failed';
    return { result };
  }
  return { open };
}

// 等 p 最多 ms 毫秒；超时或出错给 fallback（页面停在空地址上时，在里面跑脚本永远等不到回音）
function withTimeout(p, ms, fallback) {
  let timer;
  return Promise.race([Promise.resolve(p).catch(() => fallback), new Promise((r) => { timer = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(timer));
}

// ---- 手动「稍后跟进」时间计算与控制器（#41 / C2） ----
const pad2 = (n) => String(n).padStart(2, '0');
const localHM = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const sameLocalDay = (a, b) => {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};

const zonedFmtCache = new Map();
function zonedParts(ms, tz) {
  if (typeof tz !== 'string' || !tz.trim()) return null;
  const key = tz.trim();
  let fmt = zonedFmtCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: key,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      zonedFmtCache.set(key, fmt);
    } catch {
      return null;
    }
  }
  try {
    const out = {};
    for (const { type, value } of fmt.formatToParts(new Date(ms))) {
      if (type !== 'literal') out[type] = Number(value);
    }
    if (out.hour === 24) out.hour = 0;
    return Number.isFinite(out.year) && Number.isFinite(out.hour) ? out : null;
  } catch {
    return null;
  }
}

// 复用顶栏客户休息时段规则：22:00 ~ 次日 07:59 为深夜/清晨
function isPeerNight(tz, now = Date.now()) {
  const p = zonedParts(now, tz);
  if (!p) return { ok: false, night: false, hour: -1, when: '' };
  const night = p.hour >= 22 || p.hour < 8;
  return { ...p, ok: true, night, when: night ? (p.hour >= 5 && p.hour < 8 ? '清晨' : '深夜') : '' };
}

// 将 IANA 时区内的目标墙钟时间 (year, month, day, hour, minute) 精确换算为 UTC 毫秒时间戳（正确处理夏令时跳变与跨日/跨年）
function zonedWallToMs(tz, year, month, day, hour, minute = 0) {
  const wantUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = wantUtc;
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(guess, tz);
    if (!p) return null;
    const gotUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second || 0, 0);
    const diff = wantUtc - gotUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return Number.isFinite(guess) ? guess : null;
}

// 客户当地时间下一个早上 targetHour 点（默认 09:00）：客户 22:00~23:59 为次日 09:00；00:00~08:59 为当日 09:00
function peerNextMorningMs(tz, now = Date.now(), targetHour = 9) {
  const p = zonedParts(now, tz);
  if (!p) return null;
  const addDay = p.hour < targetHour ? 0 : 1;
  const cal = new Date(Date.UTC(p.year, p.month - 1, p.day + addDay));
  let ms = zonedWallToMs(tz, cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), targetHour, 0);
  if (!Number.isFinite(ms)) return null;
  if (ms <= now) {
    const next = new Date(Date.UTC(cal.getUTCFullYear(), cal.getUTCMonth(), cal.getUTCDate() + 1));
    ms = zonedWallToMs(tz, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), targetHour, 0);
  }
  return Number.isFinite(ms) ? ms : null;
}

// 计算顶栏「稍后跟进」的 3~4 个预设项（客户处于深夜/清晨时段时额外增加「客户明早 9 点」）
function manualPresetTimes(now = Date.now(), { peerTz = '' } = {}) {
  const d = new Date(now);
  const y = d.getFullYear();
  const mo = d.getMonth();
  const day = d.getDate();

  const today14 = new Date(y, mo, day, 14, 0, 0, 0).getTime();
  const afternoonAt = now < today14 ? today14 : (Math.ceil(now / MIN) * MIN + 2 * 60 * MIN);
  const afternoonCross = !sameLocalDay(now, afternoonAt);
  const afternoon = {
    id: 'afternoon',
    label: now < today14
      ? '今天下午（14:00）'
      : `2 小时后（${afternoonCross ? '明天 ' : ''}${localHM(afternoonAt)}）`,
    remindAt: afternoonAt,
    what: now < today14 ? '今天下午跟进' : '稍后跟进',
  };

  const tomorrowAt = new Date(y, mo, day + 1, 9, 0, 0, 0).getTime();
  const tomorrow = {
    id: 'tomorrow',
    label: '明天（09:00）',
    remindAt: tomorrowAt,
    what: '明天跟进',
  };

  const dow = d.getDay();
  const addMon = dow === 0 ? 1 : 8 - dow;
  const nextMonAt = new Date(y, mo, day + addMon, 9, 0, 0, 0).getTime();
  const nextMonday = {
    id: 'next_monday',
    label: '下周一（09:00）',
    remindAt: nextMonAt,
    what: '下周一跟进',
  };

  const out = [afternoon, tomorrow, nextMonday];
  if (peerTz && isPeerNight(peerTz, now).night) {
    const peerAt = peerNextMorningMs(peerTz, now, 9);
    if (Number.isFinite(peerAt)) {
      const peerCross = !sameLocalDay(now, peerAt);
      out.push({
        id: 'peer_morning',
        label: `客户明早 9 点（本机${peerCross ? '明天 ' : ' '}${localHM(peerAt)}）`,
        remindAt: peerAt,
        what: '客户明早 9 点跟进',
      });
    }
  }
  return out;
}

// 顶栏「稍后跟进」控制器：供 main.js 的 IPC（unreplied:manual-*）与顶栏「⋯」菜单共用，集中保障锁屏拦截与换人/退登/停号隔离
function createManualFollowupController(deps) {
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
  const locked = () => !!(deps.locked && deps.locked());
  const memberNow = () => (typeof deps.currentMember === 'function' ? cleanMember(deps.currentMember()) : '');
  const flushNow = () => { if (typeof deps.flushNow === 'function') deps.flushNow(); };
  const onChanged = () => { if (typeof deps.onChanged === 'function') deps.onChanged(); };

  async function resolve(accountId) {
    if (locked() || typeof accountId !== 'string' || !accountId) return null;
    const acc = deps.findAcc ? deps.findAcc(accountId) : null;
    if (!acc) return null;
    const chat = deps.resolveChat ? await deps.resolveChat(acc) : null;
    if (locked()) return null;
    if (!deps.findAcc || !deps.findAcc(accountId)) return null;
    return { acc, chat: chat && chat.key ? chat : null };
  }

  async function options(accountId) {
    if (locked()) return { ok: false };
    const r = await resolve(accountId);
    if (locked() || !r) return { ok: false };
    if (!r.chat) return { ok: true, available: false, options: [] };
    const opts = manualPresetTimes(nowFn(), { peerTz: r.chat.zone?.tz || '' });
    const existing = deps.store().getManual(r.acc.id, r.chat.key, memberNow());
    return {
      ok: true,
      available: true,
      chat: { key: r.chat.key, name: r.chat.name },
      existing: existing ? { remindAt: existing.remindAt, what: existing.what } : null,
      options: opts,
    };
  }

  function applyResolved(acc, chat, presetId, fixedOpt = null) {
    if (locked() || !acc || !chat || !chat.key) return { ok: false };
    const opt = fixedOpt || manualPresetTimes(nowFn(), { peerTz: chat.zone?.tz || '' }).find((o) => o.id === presetId);
    if (!opt || !Number.isFinite(opt.remindAt)) return { ok: false, reason: 'bad_preset' };
    const member = memberNow();
    const prev = deps.store().getManual(acc.id, chat.key, member);
    const prevCopy = prev ? { ...prev } : null;
    const item = deps.store().setManual(
      acc.id,
      chat.key,
      { name: chat.name, digits: chat.digits, jid: chat.jid },
      { remindAt: opt.remindAt, what: opt.what, member },
    );
    if (!item) return { ok: false };
    onChanged();
    return { ok: true, item, option: opt, prev: prevCopy, member };
  }

  async function set(accountId, presetId) {
    if (locked() || typeof presetId !== 'string' || !presetId) return { ok: false };
    const r = await resolve(accountId);
    if (locked() || !r) return { ok: false };
    if (!r.chat) return { ok: false, reason: 'no_chat' };
    const res = applyResolved(r.acc, r.chat, presetId);
    return res.ok ? { ok: true, item: res.item } : res;
  }

  function cancel(accountId, key) {
    if (locked() || typeof accountId !== 'string' || typeof key !== 'string') return { ok: false };
    if (deps.findAcc && !deps.findAcc(accountId)) return { ok: false };
    const removed = deps.store().cancelManual(accountId, key, memberNow());
    if (!removed) return { ok: false };
    onChanged();
    return { ok: true };
  }

  async function menuItems(accountId, { onSet, onCancel } = {}) {
    if (locked()) return [];
    const r = await resolve(accountId);
    if (locked() || !r) return [];
    if (!r.chat) return [{ label: '稍后跟进', enabled: false }];
    const opts = manualPresetTimes(nowFn(), { peerTz: r.chat.zone?.tz || '' });
    const existing = deps.store().getManual(r.acc.id, r.chat.key, memberNow());
    const submenu = opts.map((opt) => ({
      label: opt.label,
      click: () => {
        if (locked()) return;
        const curAcc = deps.findAcc ? deps.findAcc(accountId) : null;
        if (!curAcc) return;
        const applied = applyResolved(curAcc, r.chat, opt.id, opt);
        if (applied.ok && typeof onSet === 'function') onSet(applied, r.chat);
      },
    }));
    if (existing) {
      submenu.push({ type: 'separator' });
      submenu.push({
        label: '取消稍后跟进',
        click: () => {
          if (locked()) return;
          const res = cancel(accountId, r.chat.key);
          if (res.ok && typeof onCancel === 'function') onCancel(r.chat);
        },
      });
    }
    return [{ label: '稍后跟进', submenu }];
  }

  function onPersonChanged() {
    deps.store().pruneManual(null);
    flushNow();
    onChanged();
  }

  function onTokenGone() {
    deps.store().pruneManual('');
    flushNow();
    onChanged();
  }

  function onLogout() {
    deps.store().pruneManual('');
    flushNow();
    onChanged();
  }

  function onLogin() {
    const cur = memberNow();
    if (cur) {
      deps.store().pruneManual(cur);
      flushNow();
      onChanged();
    }
  }

  function onParkAccount(id) {
    if (!id) return;
    deps.store().dropManual(id);
    flushNow();
    onChanged();
  }

  function onRemoveAccount(id) {
    if (!id) return;
    deps.store().drop(id);
    flushNow();
    onChanged();
  }

  // 启动或团队状态刷新（如 optional 策略 403 revoked -> !enrolled）时，收敛清理成员失配与已停用/不存在账号的手动残余并立即落盘
  function reconcile() {
    const store = deps.store();
    const r1 = store.pruneManual(memberNow());
    const allowAccPrune = typeof deps.canPruneAccounts === 'function' ? !!deps.canPruneAccounts() : true;
    const r2 = allowAccPrune && deps.findAcc ? store.pruneManualAccounts((id) => !!deps.findAcc(id)) : 0;
    const removed = r1 + r2;
    if (removed) {
      flushNow();
      onChanged();
    }
    return removed;
  }

  return {
    options,
    set,
    cancel,
    menuItems,
    onPersonChanged,
    onTokenGone,
    onLogout,
    onLogin,
    onParkAccount,
    onRemoveAccount,
    reconcile,
  };
}

module.exports = {
  Unreplied,
  createUnrepliedOpener,
  createManualFollowupController,
  manualPresetTimes,
  peerNextMorningMs,
  isPeerNight,
  withTimeout,
  digitsOfTitle,
  quickKeyOf,
  todoKey,
  THRESHOLD_MS,
  MAX_AGE_MS,
  MIN_HITS,
};
