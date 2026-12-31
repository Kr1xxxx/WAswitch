// 来财的客户资料：AI 看到的样子（crmRow）、修改和新建（editCrm）、撤销（undoCrm）。
// 登录了团队、来财开了客户资料时用这一套，和右侧「客户资料」是同一份；没有来财时用本机名单（customers.js、customer-edit.js）。
// 能改哪几项由来财按角色给（can.editable）。改之前先重新查一次；存的时候别人刚改过同一项就不存。
//
// hooks（main.js 提供，见 src/crm/customer-ipc.js 的 ai）：
//   crmGet({ id?, peer? }) -> { ok: true, peer, customers, can } | { ok: false, text }
//   crmSave({ id, version, fields, base, peer }) -> { ok, customer } | { conflicts } | { gone, text } | { taken } | { error }
//   crmCreate({ peer, name, fields }) -> { ok, customer, created } | { exists, customer } | { taken } | { error }
const { cleanTag, parseFollowUp } = require('./helpers');

const LABEL = { contact: '联系人', country: '国家地区', email: '邮箱', address: '地址', tags: '标签', note: '备注', next_follow: '下次跟进' };
const TAGS_MAX = 20;
const NOTE_MAX = 5000;
const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
const pick = (c, keys) => Object.fromEntries(keys.map((k) => [k, k === 'tags' ? [...(c.tags || [])] : c[k] || '']));
const labels = (keys) => keys.map((k) => LABEL[k] || k).join('、');

// 给 AI 的一位客户，空的不给
function crmRow(c) {
  const more = Array.isArray(c.additional_phones) ? c.additional_phones.filter(Boolean) : [];
  const row = {
    id: c.id, name: c.name, contact: c.contact, country: c.country, phone: c.phone, otherPhones: more, email: c.email, address: c.address,
    stage: c.stage, level: c.level, product: c.product_type, tags: c.tags, note: c.note, followUpAt: c.next_follow, paymentMethod: c.payment_method,
  };
  return Object.fromEntries(Object.entries(row).filter(([, v]) => (Array.isArray(v) ? v.length : typeof v === 'string' && v)));
}

// 存不进去时怎么说
function why(r) {
  if (r.conflicts) return `「${labels(r.conflicts)}」在来财里刚被别人改过，没有存。重新看一眼再决定。`;
  return `${r.text || r.taken?.text || r.error?.text || '保存没成功'}。`;
}

function tagsOf(a, old) {
  const list = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((t) => cleanTag(t, 40)).filter(Boolean);
  const drop = new Set(list(a.removeTags).map((t) => t.toLowerCase()));
  const seen = new Set();
  const out = [...(a.tags === undefined ? old : list(a.tags)), ...list(a.addTags)].filter((t) => !drop.has(t.toLowerCase()) && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  if (out.length > TAGS_MAX) throw new Error(`标签最多 ${TAGS_MAX} 个。`);
  return out;
}

// 一个一个改：几段脚本一起改同一位客户，会撞上来财的版本号
let queue = Promise.resolve();
const inTurn = (fn) => (...args) => {
  const run = queue.then(() => fn(...args));
  queue = run.catch(() => {});
  return run;
};

// a：wa.saveCustomer 的参数，peer 是整理好的号码。返回 { id, created, changed }
async function edit({ hooks, log, client, signal, args: a, peer }) {
  if (signal && signal.aborted) throw new Error('已停止');
  if (a.tags !== undefined && (a.addTags || a.removeTags)) throw new Error('tags 是整体替换，不能和 addTags / removeTags 一起用。');
  if (a.note !== undefined && a.appendNote) throw new Error('note 是整体替换，不能和 appendNote 一起用。');
  if (!a.id && !peer) throw new Error('要给 id，或者给带国家码的 phone。');
  const got = await hooks.crmGet({ id: a.id ? String(a.id) : '', peer });
  if (signal && signal.aborted) throw new Error('已停止');
  if (!got.ok) throw new Error(`${got.text || '没读到客户资料'}。`);
  if (got.customers.length > 1) throw new Error(`这个号码有 ${got.customers.length} 位客户：${got.customers.map((c) => `${c.name}（id ${c.id}）`).join('、')}。请填 id。`);
  const cur = got.customers[0] || null;
  if (!cur && a.id) throw new Error(`没有找到 id 为 ${a.id} 的客户。先用 wa.customers 找到再改。`);

  const next = {};
  for (const k of ['contact', 'country', 'email', 'address']) if (a[k] !== undefined) next[k] = String(a[k] ?? '').trim();
  if (a.tags !== undefined || a.addTags || a.removeTags) next.tags = tagsOf(a, cur?.tags || []);
  if (a.note !== undefined) next.note = String(a.note ?? '').replace(/\r\n?/g, '\n').trim();
  if (a.appendNote) next.note = [cur?.note, String(a.appendNote).trim()].filter(Boolean).join('\n');
  if (next.note && next.note.length > NOTE_MAX) throw new Error(`备注最多 ${NOTE_MAX} 字，现在有 ${next.note.length} 字。`);
  if (a.followUpAt !== undefined && a.followUpAt !== null) {
    const f = parseFollowUp(a.followUpAt, log.now(), cur?.next_follow ? Date.parse(`${cur.next_follow}T09:00`) : 0);
    if (f.error) throw new Error(f.error);
    const d = new Date(f.at);
    next.next_follow = f.at ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
  }
  const name = a.name === undefined ? '' : String(a.name).trim();
  if (cur && name && name !== cur.name && !a.found) throw new Error(`客户名称「${cur.name}」要到来财里改，这里改不了。别的可以改。`);
  const changed = Object.keys(next).filter((k) => !same(cur?.[k], next[k]));
  const no = changed.filter((k) => !(got.can?.editable || []).includes(k));
  if (no.length) throw new Error(`用户在来财里不能改「${labels(no)}」。`);
  const fields = Object.fromEntries(changed.map((k) => [k, next[k]]));

  if (cur) {
    if (!changed.length) return { id: cur.id, created: false, changed: [] };
    const before = pick(cur, changed);
    const r = await hooks.crmSave({ id: cur.id, version: cur.version, fields, base: before, peer: got.peer });
    if (!r.ok) throw new Error(why(r));
    log.add({ op: 'crm', client, accountName: '来财', customerId: cur.id, before: { name: cur.name, phone: got.peer, ...before }, after: { name: cur.name, phone: got.peer, ...pick(r.customer, changed) }, changed });
    return { id: cur.id, created: false, changed };
  }
  if (!name) throw new Error('来财里还没有这个号码的客户。新建要给 name（客户名称）。');
  const r = await hooks.crmCreate({ peer, name, fields });
  if (r.exists) throw new Error(`已经有同名的客户「${r.customer.name}」（id ${r.customer.id}）。换个名称，或者给 id 改那一位。`);
  if (!r.ok) throw new Error(why(r));
  if (r.created !== true) throw new Error(`来财里刚有了这个号码的客户「${r.customer.name}」（id ${r.customer.id}），没有新建。再调一次就是改这一位。`);
  log.note({ op: 'crm', client, text: `在来财新建了客户「${r.customer.name}」（+${peer}）` });
  return { id: r.customer.id, created: true, changed };
}

// 撤销一次修改：现在还是 AI 改成的那个值的才改回去。e 是操作记录里的一条
async function undo(hooks, e) {
  const got = await hooks.crmGet({ id: e.customerId, peer: e.after.phone });
  if (!got.ok) return { ok: false, message: got.text || '没读到客户资料' };
  const cur = got.customers.find((c) => c.id === e.customerId);
  if (!cur) return { ok: false, message: '这位客户已不在你名下' };
  const back = e.changed.filter((k) => same(cur[k], e.after[k]));
  const kept = e.changed.filter((k) => !back.includes(k));
  if (!back.length) return { ok: false, message: `「${labels(kept)}」之后又被改过，没有改回` };
  const r = await hooks.crmSave({ id: cur.id, version: cur.version, fields: pick(e.before, back), base: pick(cur, back), peer: got.peer });
  if (!r.ok) return { ok: false, message: why(r).replace(/。$/, '') };
  return { ok: true, message: kept.length ? `已撤销「${labels(back)}」；「${labels(kept)}」之后又被改过，没动` : '已撤销' };
}

module.exports = { crmRow, editCrm: inTurn(edit), undoCrm: inTurn(undo), LABEL };
