// 修改客户资料（wa.saveCustomer）：AI 改客户名单里的名字、标签、备注、下次跟进时间，或者新建客户。
//
// 不弹窗确认（shen 2026-10-27 定的），换成：每次改动都记进「AI 操作记录」，在「连接 AI 软件」窗口里一键撤销。
// 不能删除客户，不碰 WhatsApp 页面。
//
// 撤销按字段来：只把“现在还是 AI 改成的那个值”的字段改回去；之后被人（或别的 AI 操作）改过的字段不动，
// 免得撤销把用户后来手动改的内容冲掉。撤销新建 = 删除这个客户，但它被改过就不删，请用户自己去客户名单删。
//
// 「AI 操作记录」里还有不能撤销的几样：读了哪些对话、放了什么草稿、改了哪个账号的名字（note）。
//
// 记录存在本机 <userData>/mcp-ai-log.json（和 customers.json 一样是明文，不上传），最多 500 条，读聊天的另算、最多 200 条。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic } = require('../atomic');

const LOG_FILE = 'mcp-ai-log.json';
const LOG_MAX = 500;
const READS_MAX = 200;
const SAME_MS = 10 * 60 * 1000; // 同一个 AI 十分钟内反复读同样的，只记一条
const FIELDS = ['name', 'phone', 'tags', 'note', 'followUpAt'];
const CREATE_FIELDS = [...FIELDS, 'lang', 'accountId', 'reminded', 'updatedAt'];
const LABEL = { name: '名字', phone: '电话', tags: '标签', note: '备注', followUpAt: '下次跟进' };
const MAX_FOLLOW_UP_MS = 5 * 366 * 24 * 3600 * 1000; // 跟进时间最多设到 5 年后

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
const phoneDigits = (p) => String(p || '').replace(/\D/g, '');
const EMPTY = { name: '', phone: '', tags: [], note: '', followUpAt: 0, reminded: false };
const pick = (c) => ({ name: c.name || '', phone: c.phone || '', tags: [...(c.tags || [])], note: c.note || '', followUpAt: c.followUpAt || 0, reminded: c.reminded === true, lang: c.lang || '', accountId: c.accountId || '', updatedAt: c.updatedAt || 0 });

// 「AI 操作记录」：增加、读取、撤销。hooks 见 editCustomer 上面的说明
class AiLog {
  constructor({ dir, hooks, now = Date.now, onChange = () => {} }) {
    this.file = path.join(dir, LOG_FILE);
    this.hooks = hooks;
    this.now = now;
    this.onChange = onChange;
    this.entries = this.read();
  }

  read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(raw) ? raw.filter((e) => e && typeof e.id === 'string' && (typeof e.customerId === 'string' || typeof e.text === 'string')).slice(0, LOG_MAX + READS_MAX) : [];
    } catch {
      return [];
    }
  }

  save() {
    try { writeJsonAtomic(this.file, this.entries, 1); } catch (e) { console.warn('AI 操作记录保存失败', e.message); }
  }

  // 换人登录时清空内存记录并删除磁盘 mcp-ai-log.json
  clearAll() {
    this.entries = [];
    try { fs.rmSync(this.file, { force: true }); } catch { /* 已经没了 */ }
    this.onChange();
  }

  add({ op, client, accountName, customerId, before, after, changed }) {
    const entry = { id: crypto.randomUUID(), at: this.now(), op, client, account: accountName, customerId, before, after, changed, undone: false, undoNote: '' };
    this.put(entry);
    return entry;
  }

  // 不能撤销的：一句话写清做了什么
  note({ op, client, text }) {
    if (!text) return;
    const last = this.entries.find((e) => e.op === op && e.client === client);
    if (op === 'read' && last && last.text === text && this.now() - last.at < SAME_MS) {
      this.entries.splice(this.entries.indexOf(last), 1);
      this.put({ ...last, at: this.now() });
      return;
    }
    this.put({ id: crypto.randomUUID(), at: this.now(), op, client, text });
  }

  put(entry) {
    this.entries.unshift(entry);
    let reads = 0;
    let rest = 0;
    this.entries = this.entries.filter((e) => { if (e.op === 'read') { reads += 1; return reads <= READS_MAX; } rest += 1; return rest <= LOG_MAX; });
    this.save();
    this.onChange();
  }

  // 给设置页看的：每条改了什么（之前 → 之后）
  view() {
    return this.entries.map((e) => (e.text !== undefined ? { id: e.id, at: e.at, client: e.client, text: e.text } : {
      id: e.id,
      at: e.at,
      op: e.op,
      client: e.client,
      account: e.account,
      customer: (e.after && (e.after.name || e.after.phone)) || (e.before && (e.before.name || e.before.phone)) || '一位客户',
      changes: (e.changed || []).map((f) => ({ field: f, label: LABEL[f] || f, before: e.before ? e.before[f] : null, after: e.after[f] })),
      undone: e.undone,
      undoNote: e.undoNote || '',
    }));
  }

  // 撤销一条。返回 { ok, message }（message 给设置页显示）
  undo(id) {
    const e = this.entries.find((x) => x.id === id);
    if (!e || e.text !== undefined) return { ok: false, message: '找不到这条记录' };
    if (e.undone) return { ok: false, message: '这条已经撤销过了' };
    const cur = this.hooks.customerGet(e.customerId);
    const done = (message, ok = true) => {
      if (ok) { e.undone = true; e.undoNote = message; this.save(); this.onChange(); }
      return { ok, message };
    };
    if (!cur) return done('这个客户已经不在客户名单里了（被删除，或者它的账号停用了），没有可撤销的', false);

    if (e.op === 'create') {
      if (!e.after || CREATE_FIELDS.some((f) => !Object.hasOwn(e.after, f))) {
        return done('这条旧记录缺少完整的新建快照，没有删除。请在客户名单里核对', false);
      }
      const current = pick(cur);
      const changedSince = CREATE_FIELDS.filter((f) => !same(current[f], e.after[f]));
      if (changedSince.length) {
        return done('新建之后客户资料又被改过，没有删除。确实不要的话，请在客户名单里删除', false);
      }
      if (!this.hooks.customerRemove(e.customerId)) return done('没能删除（客户资料保存失败）', false);
      return done('已撤销：删除了这个新建的客户');
    }

    const restore = {};
    const kept = [];
    for (const f of e.changed) {
      if (same(cur[f], e.after[f])) restore[f] = e.before[f];
      else kept.push(f);
    }
    if (!Object.keys(restore).length) return done(`「${kept.map((f) => LABEL[f]).join('、')}」之后又被改过，没有改回`, false);
    // 改回跟进时间时，“提醒过没有”也一起还原，免得已经过去的跟进时间又弹一次提醒
    const reminded = 'followUpAt' in restore ? e.before.reminded === true : undefined;
    if (!this.hooks.customerRestore(e.customerId, restore, reminded)) return done('没能改回（客户资料保存失败）', false);
    return done(kept.length
      ? `已撤销「${Object.keys(restore).map((f) => LABEL[f]).join('、')}」；「${kept.map((f) => LABEL[f]).join('、')}」之后又被改过，没动`
      : '已撤销');
  }
}

// 跟进时间：ISO 8601，例如 2026-11-03T10:00:00+01:00；不带时区的按这台电脑的时区。空字符串 = 清除
function parseFollowUp(v, now) {
  if (v === '') return { at: 0 };
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(s)) return { error: 'followUpAt 要用 ISO 8601 格式，例如 2026-11-03T10:00:00+01:00；清除跟进时间传空字符串' };
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00` : s.replace(' ', 'T'));
  if (!Number.isFinite(at)) return { error: 'followUpAt 不是有效的时间' };
  if (at > now + MAX_FOLLOW_UP_MS) return { error: '跟进时间不能超过 5 年后' };
  return { at };
}

const cleanTag = (t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 20);

const tagList = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(cleanTag).filter(Boolean);

// hooks（main.js 提供，只能看到没停用的账号名下的客户）：
//   listAccounts() -> [{ id, name }]
//   customerGet(id) -> { id, accountId, name, phone, tags, note, followUpAt, reminded } | null
//   customerFind(accountId, phone) -> 同上 | null   （同一账号下，电话只比数字）
//   customerSave(data) -> 同上 | null   data 带 id 是修改（只改给出的字段），不带是新建
//   customerRestore(id, fields, reminded?) -> boolean   撤销时用
//   customerRemove(id) -> boolean   撤销新建时用
// args：{ id?, accountId?, phone?, name?, tags?, addTags?, removeTags?, note?, appendNote?, followUpAt? }
// 返回 { id, created, changed: [字段] }；不对时抛出给 AI 看的话
function editCustomer({ hooks, log, client, args: a }) {
  if (a.tags && (a.addTags || a.removeTags)) throw new Error('tags 是整体替换，不能和 addTags / removeTags 一起用。');
  if (a.note !== undefined && a.appendNote) throw new Error('note 是整体替换，不能和 appendNote 一起用。');
  let followUpAt;
  if (a.followUpAt !== undefined && a.followUpAt !== null) {
    const r = parseFollowUp(a.followUpAt, log.now());
    if (r.error) throw new Error(r.error);
    followUpAt = r.at;
  }

  // 找客户
  let cur = null;
  if (a.id) {
    cur = hooks.customerGet(String(a.id));
    if (!cur) throw new Error(`客户名单里没有 id 为 ${a.id} 的客户`);
    if (a.accountId && a.accountId !== cur.accountId) throw new Error('这个客户不在 account 指定的账号下。');
  } else if (a.accountId && a.phone) {
    if (!phoneDigits(a.phone)) throw new Error('phone 里没有数字。');
    cur = hooks.customerFind(a.accountId, a.phone);
  }
  const accountId = cur ? cur.accountId : a.accountId;
  if (!cur && !accountId) throw new Error('要给 id；或者给 account + phone；新建客户要给 account。');
  const account = hooks.listAccounts().find((x) => x.id === accountId);

  // 算出改完的样子
  const before = cur ? pick(cur) : null;
  const next = pick(cur || EMPTY);
  if (a.name !== undefined) next.name = String(a.name).trim().slice(0, 60);
  // 按电话找到的客户，电话本来就一样，不改写格式
  if (a.phone !== undefined && (!cur || a.id)) next.phone = String(a.phone).trim().slice(0, 40);
  if (a.tags) next.tags = tagList(a.tags);
  if (a.addTags) next.tags = [...next.tags, ...tagList(a.addTags)];
  if (a.removeTags) {
    const drop = new Set(tagList(a.removeTags).map((t) => t.toLowerCase()));
    next.tags = next.tags.filter((t) => !drop.has(t.toLowerCase()));
  }
  // 去重：大小写不同算同一个标签，留先有的那个
  const seen = new Set();
  next.tags = next.tags.filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  if (next.tags.length > 10) throw new Error('标签最多 10 个。');
  if (a.note !== undefined) next.note = String(a.note).replace(/\r\n?/g, '\n').trim();
  if (a.appendNote) next.note = next.note ? `${next.note}\n${String(a.appendNote).trim()}` : String(a.appendNote).trim();
  if (next.note.length > 500) throw new Error(`备注最多 500 字，现在有 ${next.note.length} 字。`);
  if (followUpAt !== undefined) next.followUpAt = followUpAt;
  if (!cur && !next.name && !next.phone) throw new Error('新建客户至少要给 name 或 phone。');

  const changed = FIELDS.filter((f) => !same((before || EMPTY)[f], next[f]));
  if (cur && !changed.length) return { id: cur.id, created: false, changed: [] };

  const fields = {};
  for (const f of (cur ? changed : FIELDS)) fields[f] = next[f];
  const saved = hooks.customerSave(cur ? { id: cur.id, ...fields } : { accountId, ...fields });
  if (!saved) throw new Error('客户资料没能保存（内容不合格或已被删除）。');
  const after = pick(saved);
  const realChanged = FIELDS.filter((f) => !same((before || EMPTY)[f], after[f]));
  if (realChanged.length) log.add({ op: cur ? 'update' : 'create', client, accountName: account ? account.name : '', customerId: saved.id, before, after, changed: realChanged });
  return { id: saved.id, created: !cur, changed: realChanged };
}

module.exports = { editCustomer, AiLog, parseFollowUp, LOG_FILE, LOG_MAX };
