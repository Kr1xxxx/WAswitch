// 组件总览页里来财客户卡那几块：用真的 crm-card.js 画假数据（../fixtures/crm-states.js），时间固定在 CrmFake.NOW。
// 每个 [data-crm] 是一块 350px 宽（工作台的宽）的位置。只给截图用，不进安装包。
(function () {
  const F = window.CrmFake;
  const pending = () => new Promise(() => {});
  const mount = (host, state, more, api, shut) => {
    try { localStorage.setItem('crmCard.more', more ? '1' : '0'); localStorage.setItem('crmCard.contacts', shut ? '0' : '1'); } catch (_) { /* 没有本地存储也照样画 */ }
    const card = CrmCard.create(Object.assign({ save: pending, create: pending, refresh: () => Promise.resolve(null), search: pending, bindChat: pending, unbindChat: pending, openNewOrder() {}, openLink() {}, copy() {}, now: () => F.NOW }, api || {}));
    card.mount(host);
    card.update(state);
    return card;
  };
  const only = (host, keep) => { for (const n of [...host.firstChild.children]) if (!n.matches(keep)) n.remove(); };
  const at = (name) => document.querySelector(`[data-crm="${name}"]`);

  // 完整的卡：永久备注、等级 A、客户编号复制、当地时间白天、更多资料收起、计划日程（没有联系人那块，放在下一张）
  { const s = F.state(); s.customers[0].card.contacts = []; mount(at('full'), s, false); }
  // 更多资料展开、夜里的当地时间
  {
    const s = F.state();
    const c = s.customers[0];
    delete c.card.pin_note;
    c.card.facts = c.card.facts.filter((r) => ['name', 'timezone', 'tags'].includes(r.key));
    c.card.facts.find((r) => r.key === 'timezone').zone = { iana: 'America/New_York' };
    delete c.next_follow;
    c.card.contacts = [];
    mount(at('more'), s, true);
  }
  // 联系人
  { mount(at('contacts'), F.state(), false); only(at('contacts'), '.lc-contacts'); }
  // 等级 A 到 F 和自定义等级
  {
    const s = F.state({ can: { save: false, create: false, editable: [] } });
    const c = s.customers[0];
    c.card = { facts: [['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D'], ['E', 'E'], ['F', 'F'], ['', 'S']].map(([g, l]) => ({ key: 'level', label: '客户等级', text: `${l} 级`, letter: l, grade: g })), more: [], contacts: [] };
    delete c.next_follow;
    mount(at('levels'), s, false);
  }
  // 只读角色：没有编辑、「+」、修改；联系人收起。永久备注在上面「客户卡」那块里有，这里不放（2026-12-13 卡底下多了「新建订单」，整块要在 900px 以内）
  { const s = F.readonly(); delete s.customers[0].card.pin_note; mount(at('readonly'), s, false, null, true); }
  // 计划日程：有日期、今天、逾期 3 天、没有日期，和打开的选项
  for (const [name, nf] of [['s1', F.day(1)], ['s0', F.day(0)], ['s3', F.day(-3)], ['sn', '']]) {
    const s = F.state(); s.customers[0].next_follow = nf;
    mount(at(name), s, false);
    if (name === 's1') at(name).querySelector('.lc-sched-act').click();
    only(at(name), '.lc-schedule');
  }
  // 编辑表单：付款方式是列表外的老写法；客户备注冲突。整张比一屏高，画两份：edit 只露上半截（「取消」「保存」贴在露出部分的底边），edit-end 露下半截
  for (const name of ['edit', 'edit-end']) {
    const s = F.state({ can: { save: true, create: true, editable: ['country', 'payment_email', 'payment_method', 'tags', 'next_follow', 'note'] } });
    s.customers[0].payment_method = 'T/T 银行转账';
    s.customers[0].next_follow = F.day(10);
    const conflict = F.customer({ version: 4, payment_method: 'T/T 银行转账', next_follow: F.day(10), note: '在柏林开两家美发店，已确认 12 月中第一单，40 顶自然黑。' });
    mount(at(name), s, false, { save: () => Promise.resolve({ conflicts: ['note'], customer: conflict }) });
    at(name).querySelector('.lc-edit').click();
    const ta = at(name).querySelector('.lc-ta');
    ta.value = '在柏林开两家美发店，主要要 13x4 蕾丝头套。每次 30 到 50 顶，走 DHL，周五回复慢。';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    at(name).querySelector('.lc-save').click();
  }
  // 编辑表单的「客户与联系方式」：当前号码只读、再加一个
  {
    const s = F.state({ can: { save: true, create: true, editable: ['contact', 'phone', 'additional_phones', 'email', 'address'] } });
    mount(at('edit-contact'), s, false);
    at('edit-contact').querySelector('.lc-edit').click();
  }
  // 新建表单，「更多」展开
  {
    const s = F.state({ customers: [], can: { save: true, create: true, editable: ['country', 'next_follow', 'tags', 'note', 'payment_method'] } });
    mount(at('create'), s, false);
    at('create').querySelector('.lc-create').click();
    setTimeout(() => { const b = at('create').querySelector('.lc-foldbtn'); if (b) b.click(); }, 0);
  }
  // 状态：连不上（卡还在、编辑灰掉）、太频繁的倒计时、号码被占用、状态 B（未建档+聊天线索卡）、状态 C（无资料空态）
  {
    const s = F.state({ phase: 'error', error: { kind: 'offline', text: '连不上来财' } });
    const c = s.customers[0];
    c.card.facts = c.card.facts.slice(0, 3); c.card.more = []; c.card.contacts = []; delete c.card.pin_note; delete c.next_follow;
    mount(at('offline'), s, false);
    mount(at('rate'), F.state({ customers: [], error: { kind: 'rate', text: '操作太频繁，3 分钟后再试', until: F.NOW + 179000 } }), false);
    mount(at('taken'), F.state({ customers: [], taken: { text: '这个号码是 Mia 的客户，请找管理员' } }), false);
    mount(at('unlinked'), F.state({ customers: [], clues: { name: 'Atelier Nord', country: '德国', email: 'clara@ateliernord.example', product_type: '密排' } }), false);
    mount(at('unknown'), F.state({ chat: 'unknown', peer: '', jid: '98765@lid', chatKey: 'jid:98765@lid', customers: [] }), false);
  }
})();
