// 来财客户卡的假数据（欧美客户，.example 邮箱），给 scripts/fixtures/crm-card.html、scripts/check-crm-card.js 和
// 组件总览页（scripts/visual/crm-sections.js）用。都是编出来的，不是真实客户。
// 时间固定：NOW 是 UTC 2026-12-04 08:30；日期按电脑本地日历往后数（和 crm-card.js 一样）。
(function (root) {
  const NOW = Date.UTC(2026, 11, 4, 8, 30);
  const pad2 = (n) => String(n).padStart(2, '0');
  const day = (n) => { const t = new Date(NOW); const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + n); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  const PEER = '4915123456789';
  const clone = (x) => JSON.parse(JSON.stringify(x));

  function card() {
    return {
      pin_note: '只走 DHL，不接受到付；周五在家办公，回复慢。',
      facts: [
        { key: 'name', label: '品牌名', text: 'Salon Schneider' },
        { key: 'contact', label: '客户名', text: 'Emma Schneider' },
        { key: 'level', label: '客户等级', text: 'A', letter: 'A', grade: 'A' },
        { key: 'owner', label: '跟进人', text: 'Lukas' },
        { key: 'country', label: '国家地区', text: '德国', cc: 'DE' },
        { key: 'customerCode', label: '客户编号', text: 'C2026-0211', copy: true },
        { key: 'timezone', label: '当地时间', text: '09:30', title: '德国当地时间（Europe/Berlin）', zone: { iana: 'Europe/Berlin' } },
        { key: 'createdAt', label: '创建时间', text: '10/07 02:00', by: 'Lukas' },
        { key: 'customerStage', label: '客户阶段', text: '报价中' },
        { key: 'source', label: '客户来源', text: 'WhatsApp' },
        { key: 'website', label: '公司网址', text: 'salon-schneider.example', url: 'https://salon-schneider.example/' },
        { key: 'tags', label: '标签', text: '假发、批发、回头客', items: ['假发', '批发', '回头客'] },
      ],
      more: [
        { key: 'createdBy', label: '创建人', text: 'Lukas' },
        { key: 'updated', label: '资料更新时间', text: '12/03 18:20' },
        { key: 'customerType', label: '客户类型', text: '美发店' },
        { key: 'paymentMethod', label: '客户付款方式', text: 'PayPal' },
        { key: 'paymentEmail', label: '付款邮箱', text: 'pay@salon-schneider.example' },
        { key: 'companyProducts', label: '主营产品', text: 'Lace Front Wigs' },
        { key: 'companyAddress', label: '详细地址', text: 'Friedrichstraße 123, 10117 Berlin' },
        { key: 'note', label: '客户备注', text: '在柏林开两家美发店，主要要 13x4 蕾丝头套。\n每次 30 到 50 顶，走 DHL。' },
      ],
      contacts: [
        { name: 'Emma Schneider', main: true, rows: [
          { key: 'email', label: '邮箱', text: 'emma@salon-schneider.example', items: ['emma@salon-schneider.example'] },
          { key: 'phone', label: '联系电话', text: '+49 151 2345 6789、+49 30 1234 5678', items: ['+49 151 2345 6789', '+49 30 1234 5678'] },
          { key: 'address', label: '地址', text: 'Friedrichstraße 123, 10117 Berlin' },
          { key: 'contactTitle', label: '职位', text: 'Inhaberin' },
        ] },
        { name: 'Jonas Weber', main: false, rows: [
          { key: 'email', label: '邮箱', text: 'jonas@salon-schneider.example', items: ['jonas@salon-schneider.example'] },
        ] },
      ],
    };
  }
  function customer(over) {
    return Object.assign({
      peer: PEER, id: 'c-1001', version: 3, name: 'Salon Schneider', contact: 'Emma Schneider', country: '德国', stage: '报价中', level: 'A',
      phone: '+49 151 2345 6789', additional_phones: ['+49 30 1234 5678'], email: 'emma@salon-schneider.example', address: 'Friedrichstraße 123, 10117 Berlin',
      payment_method: 'PayPal', payment_email: 'pay@salon-schneider.example', tags: ['假发', '批发', '回头客'], note: '在柏林开两家美发店，主要要 13x4 蕾丝头套。',
      next_follow: day(1), updated_at: '2026-12-03T10:20:00Z', card: card(),
    }, over || {});
  }
  const EDITABLE = ['contact', 'country', 'phone', 'additional_phones', 'email', 'address', 'payment_method', 'payment_email', 'tags', 'note', 'next_follow'];
  const PAY = ['阿里信保', 'PayPal', '电汇', 'Stripe', '现金', '其他'];
  function state(over) {
    return Object.assign({
      seq: 1, accountId: 'a1', on: true, chat: 'peer', peer: PEER, peerShown: '+49 151 2345 6789', region: 'DE', title: 'Emma Schneider',
      phase: 'ready', customers: [customer()], can: { save: true, create: true, editable: EDITABLE.slice() }, payment_methods: PAY.slice(),
      cached: false, error: null, taken: null, notice: '',
    }, over || {});
  }
  // 只读角色：看不到客户编号、付款方式，没有「编辑」
  function readonly() {
    const c = customer();
    c.card.facts = c.card.facts.filter((r) => r.key !== 'customerCode');
    c.card.more = c.card.more.filter((r) => r.key !== 'paymentMethod' && r.key !== 'paymentEmail');
    delete c.payment_method; delete c.payment_email;
    return state({ customers: [c], can: { save: false, create: false, editable: [] } });
  }
  // 六种等级各一位客户：只留等级那一行
  function level(grade, letter) {
    const c = customer({ id: `c-${grade || 'x'}`, level: `${letter} 级` });
    c.card = { facts: [{ key: 'level', label: '客户等级', text: `${letter} 级`, letter, grade }], more: [], contacts: [] };
    return c;
  }
  root.CrmFake = { NOW, PEER, day, clone, card, customer, state, readonly, level, EDITABLE, PAY };
})(typeof window !== 'undefined' ? window : globalThis);
