// 来财客户卡的纯函数（src/shell/crm-card.js）：当地时间、计划日程小标签、等级颜色、国家列表、表单检查、只发改过的项。
// 用法：node scripts/check-crm-card-unit.js
// 电脑时区固定成台北，「昨天」「明天」按这台电脑的日历算
process.env.TZ = 'Asia/Taipei';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../src/shell/crm-card.js');
const SAMPLES = require('./fixtures/crm-field-samples.js');

// 台北时间 y-m-d hh:mm 的毫秒
const tpe = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh - 8, mm);

test('当地时间：offset_min 按 UTC 加分钟，过一分钟跟着走', () => {
  const zone = { offset_min: 60 }; // 柏林冬天
  const a = tpe(2026, 12, 4, 16, 29);
  assert.deepStrictEqual(C.clock(zone, a), { text: '09:29', day: true });
  assert.deepStrictEqual(C.clock(zone, a + 60000), { text: '09:30', day: true });
});

test('当地时间：iana 按 Intl 算，和 offset 一样', () => {
  const at = tpe(2026, 12, 4, 16, 30);
  assert.deepStrictEqual(C.clock({ iana: 'Europe/Berlin' }, at), { text: '09:30', day: true });
  assert.strictEqual(C.clock({ iana: 'Europe/Berlin' }, at).text, C.clock({ offset_min: 60 }, at).text);
  // 夏令时：7 月柏林是 UTC+2
  assert.strictEqual(C.clock({ iana: 'Europe/Berlin' }, tpe(2026, 7, 1, 16, 30)).text, '10:30');
});

test('当地时间：过 21 点变成夜里，8 点变回白天', () => {
  const zone = { iana: 'Europe/London' };
  // 台北 12/5 04:59 = 伦敦 12/4 20:59
  assert.deepStrictEqual(C.clock(zone, tpe(2026, 12, 5, 4, 59)), { text: '昨天 20:59', day: true });
  assert.deepStrictEqual(C.clock(zone, tpe(2026, 12, 5, 5, 0)), { text: '昨天 21:00', day: false });
  assert.deepStrictEqual(C.clock({ offset_min: 0 }, tpe(2026, 12, 5, 15, 59)), { text: '07:59', day: false });
  assert.deepStrictEqual(C.clock({ offset_min: 0 }, tpe(2026, 12, 5, 16, 0)), { text: '08:00', day: true });
});

test('当地时间：日期和电脑不同时加「昨天」「明天」', () => {
  // 台北 12/4 09:00 = 纽约 12/3 20:00
  assert.strictEqual(C.clock({ iana: 'America/New_York' }, tpe(2026, 12, 4, 9, 0)).text, '昨天 20:00');
  // 台北 12/4 23:00 = UTC+14 的 12/5 05:00
  assert.strictEqual(C.clock({ iana: 'Pacific/Kiritimati' }, tpe(2026, 12, 4, 23, 0)).text, '明天 05:00');
  assert.strictEqual(C.clock({ offset_min: 840 }, tpe(2026, 12, 4, 23, 30)).text, '明天 05:30');
  assert.strictEqual(C.clock({ offset_min: -720 }, tpe(2026, 12, 4, 0, 30)).text, '昨天 04:30');
  assert.strictEqual(C.clock({ offset_min: 480 }, tpe(2026, 12, 4, 0, 30)).text, '00:30');
});

test('当地时间：差两天以上时写 MM/DD', () => {
  // 电脑在 UTC-11 才可能和 UTC+14 差两天
  const saved = process.env.TZ;
  process.env.TZ = 'Pacific/Pago_Pago';
  try {
    assert.strictEqual(C.clock({ offset_min: 840 }, Date.UTC(2026, 11, 4, 12, 0)).text, '明天 02:00'); // 电脑 12/4 01:00
    assert.strictEqual(C.clock({ offset_min: 840 }, Date.UTC(2026, 11, 4, 10, 30)).text, '12/05 00:30'); // 电脑 12/3 23:30
  } finally { process.env.TZ = saved; }
});

test('当地时间：认不出的时区返回 null（照 text 显示）', () => {
  assert.strictEqual(C.clock({ iana: 'Mars/Olympus' }, Date.now()), null);
  assert.strictEqual(C.clock({}, Date.now()), null);
  assert.strictEqual(C.clock(null, Date.now()), null);
});

test('计划日程小标签：今天、鸽了 N 天、以后没有', () => {
  const now = tpe(2026, 12, 4, 23, 50);
  assert.deepStrictEqual(C.scheduleTag('2026-12-04', now), { text: '今天', bad: false });
  assert.deepStrictEqual(C.scheduleTag('2026-12-03', now), { text: '鸽了 1 天', bad: true });
  assert.deepStrictEqual(C.scheduleTag('2026-11-26', now), { text: '鸽了 8 天', bad: true });
  assert.strictEqual(C.scheduleTag('2026-12-05', now), null);
  assert.strictEqual(C.scheduleTag('', now), null);
  // 过了本地午夜就算明天
  assert.deepStrictEqual(C.scheduleTag('2026-12-04', tpe(2026, 12, 5, 0, 1)), { text: '鸽了 1 天', bad: true });
  assert.strictEqual(C.shortDay('2026-12-05'), '12/05');
});

test('下次跟进的选项按本地日历数天', () => {
  const opts = C.followOptions(tpe(2026, 12, 30, 22, 0));
  assert.deepStrictEqual(opts.map((o) => o.label), ['明天', '3 天后', '1 周后', '2 周后']);
  assert.deepStrictEqual(opts.map((o) => o.value), ['2026-12-31', '2027-01-02', '2027-01-06', '2027-01-13']);
});

test('等级圆标：A 到 F 的颜色和来财一样，自定义等级按 F', () => {
  const want = {
    A: ['var(--lai-level-a)', '', 'var(--lai-level-ink)'],
    B: ['var(--lai-level-b)', '', 'var(--lai-level-ink)'],
    C: ['var(--lai-level-c)', '', 'var(--lai-level-c-ink)'],
    D: ['var(--lai-level-d)', 'var(--lai-level-d-line)', 'var(--lai-level-d-ink)'],
    E: ['', 'var(--lai-level-e-line)', 'var(--lai-level-e-ink)'],
    F: ['', 'var(--lai-level-f-line)', 'var(--lai-level-f-ink)'],
  };
  for (const [g, [fill, line, ink]] of Object.entries(want)) assert.deepStrictEqual(C.levelStyle(g), { fill, line, ink }, g);
  assert.deepStrictEqual(C.levelStyle(''), C.levelStyle('F'));
  // CSS 里这些变量的值照来财的表
  const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'shell', 'crm-card.css'), 'utf8');
  const v = (n) => (css.match(new RegExp(`--lai-${n}:\\s*([^;]+);`)) || [])[1];
  assert.deepStrictEqual(['level-a', 'level-b', 'level-c', 'level-c-ink', 'level-d', 'level-d-line', 'level-d-ink', 'level-e-line', 'level-e-ink', 'level-f-line', 'level-f-ink', 'level-ink'].map(v),
    ['#4c1d95', '#7c3aed', '#c4b5fd', '#4c1d95', '#ede9fe', '#c4b5fd', '#5b21b6', '#a78bfa', '#6d28d9', '#d1cfc5', '#5e5d59', '#ffffff']);
});

test('国家列表：按洲分组，港澳台用固定名字，认不出的去掉，没有重复', () => {
  const groups = C.countryGroups();
  assert.deepStrictEqual(groups.map((g) => g.label), ['亚洲', '北美洲', '南美洲', '欧洲', '非洲', '大洋洲']);
  const all = groups.flatMap((g) => g.items);
  const byCode = Object.fromEntries(all.map((x) => [x.code, x.name]));
  assert.strictEqual(byCode.HK, '中国香港');
  assert.strictEqual(byCode.MO, '中国澳门');
  assert.strictEqual(byCode.TW, '中国台湾');
  assert.strictEqual(byCode.DE, '德国');
  assert.strictEqual(byCode.US, '美国');
  assert.strictEqual(new Set(all.map((x) => x.name)).size, all.length, '名字不能重复');
  assert(all.every((x) => x.name && !/^[A-Z]{2}$/.test(x.name)), '认不出的代码要去掉');
  assert(all.length > 150, `列表太短：${all.length}`);
  assert.strictEqual(C.countryName('QQ'), '');
  assert.strictEqual(C.countryName('de'), '德国');
});

test('国家列表：已存的值不在列表里时照原样多一项', () => {
  assert.strictEqual(C.countryList('德国').extra, '');
  assert.strictEqual(C.countryList('Deutschland').extra, 'Deutschland');
  assert.strictEqual(C.countryList('').extra, '');
});

test(`表单检查和来财服务器的 readFields 一样（${SAMPLES.length} 组样例）`, () => {
  for (const { fields, ok } of SAMPLES) {
    const errs = C.validate(fields);
    assert.strictEqual(Object.keys(errs).length === 0, ok, JSON.stringify(fields));
    for (const v of Object.values(errs)) assert.strictEqual(v, '格式不对');
  }
});

test('新建时品牌名必填：1 到 200 字，不能有控制字符', () => {
  assert.deepStrictEqual(C.validate({}, { create: true, name: 'Salon Schneider' }), {});
  assert.deepStrictEqual(C.validate({}, { create: true, name: '  ' }), { name: '格式不对' });
  assert.deepStrictEqual(C.validate({}, { create: true, name: 'a'.repeat(201) }), { name: '格式不对' });
  assert.deepStrictEqual(C.validate({}, { create: true, name: 'Salon\u0007' }), { name: '格式不对' });
});

test('只发改过的项：付款方式、老写法、电话、标签', () => {
  const base = { payment_method: 'T/T 银行转账', phone: '+49 151 2345 6789', additional_phones: ['+49 30 1234 5678'], tags: ['假发', '批发'], note: 'x', country: '德国' };
  const keys = Object.keys(base);
  // 什么都没动：老写法原样留着，不发
  assert.deepStrictEqual(C.diff(base, JSON.parse(JSON.stringify(base)), keys), {});
  // 点了别的胶囊、再点选中的清掉
  assert.deepStrictEqual(C.diff(base, { ...base, payment_method: 'PayPal' }, keys), { payment_method: 'PayPal' });
  assert.deepStrictEqual(C.diff(base, { ...base, payment_method: '' }, keys), { payment_method: '' });
  // 加了一个空的电话框没填：不算改
  assert.deepStrictEqual(C.diff(base, { ...base, additional_phones: ['+49 30 1234 5678', ' '] }, keys), {});
  assert.deepStrictEqual(C.diff(base, { ...base, additional_phones: ['+49 30 1234 5678', '+33 6 12 34 56 78'] }, keys), { additional_phones: ['+49 30 1234 5678', '+33 6 12 34 56 78'] });
  assert.deepStrictEqual(C.diff(base, { ...base, additional_phones: [] }, keys), { additional_phones: [] });
  // 标签：大小写重复、前后空格不算改；顺序变了、加了算改
  assert.deepStrictEqual(C.diff(base, { ...base, tags: ['假发 ', '批发', '假发'] }, keys), {});
  assert.deepStrictEqual(C.diff(base, { ...base, tags: ['假发', '批发', '回头客'] }, keys), { tags: ['假发', '批发', '回头客'] });
  // 只看给的键
  assert.deepStrictEqual(C.diff(base, { ...base, note: 'y', country: '法国' }, ['note']), { note: 'y' });
  // 去掉前后空格再比
  assert.deepStrictEqual(C.diff(base, { ...base, note: ' x ' }, keys), {});
});

test('翻译页那一条：客户名、阶段、下次跟进；查不到能新建时只有按钮', () => {
  const now = tpe(2026, 12, 4, 10, 0);
  const s = { on: true, chat: 'peer', phase: 'ready', customers: [{ name: 'Salon Schneider', stage: '报价中', next_follow: '2026-12-05' }], can: { create: true } };
  assert.deepStrictEqual(C.stripInfo(s, now), { name: 'Salon Schneider', stage: '报价中', follow: '明天' });
  assert.strictEqual(C.stripInfo({ ...s, customers: [{ ...s.customers[0], next_follow: '2026-12-04' }] }, now).follow, '今天');
  assert.strictEqual(C.stripInfo({ ...s, customers: [{ ...s.customers[0], next_follow: '2026-12-09' }] }, now).follow, '12/09');
  assert.deepStrictEqual(C.stripInfo({ ...s, customers: [] }, now), { create: true });
  assert.strictEqual(C.stripInfo({ ...s, customers: [], can: { create: false } }, now), null);
  assert.strictEqual(C.stripInfo({ ...s, customers: [], taken: { text: 'x' } }, now), null);
  assert.strictEqual(C.stripInfo({ ...s, customers: [], phase: 'loading' }, now), null);
  assert.strictEqual(C.stripInfo({ ...s, chat: 'group' }, now), null);
});

test('产品类型选项顺序、假发权限过滤、旧值睫毛归一与编辑不丢值', () => {
  assert.deepStrictEqual(C.PRODUCT_TYPES, ['密排', '假发', '对毛']);
  assert.strictEqual(C.DEFAULT_PRODUCT_TYPE, '密排');
  assert.deepStrictEqual(C.productTypesFor({}), ['密排', '假发', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ productLine: { wig: false } }), ['密排', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ can: { productLine: { wig: false } } }), ['密排', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ product_types: ['对毛', '睫毛'] }), ['密排', '对毛']);
  // [B2] product_types 全量列表与 wig:false 同现时仍剔除假发；空对象 productLine:{} 不得短路掩盖 can.productLine.wig:false
  assert.deepStrictEqual(C.productTypesFor({ product_types: ['密排', '假发', '对毛'], productLine: { wig: false } }), ['密排', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ product_types: ['密排', '假发', '对毛'], can: { wig: false } }), ['密排', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ productLine: {}, can: { productLine: { wig: false } } }), ['密排', '对毛']);
  assert.deepStrictEqual(C.productTypesFor({ product_line: {}, can: { product_line: { wig: false } } }), ['密排', '对毛']);
  // [I1] validate 受白名单 productTypes 约束，无假发权限禁止提交假发
  assert.deepStrictEqual(C.validate({ product_type: '假发' }, { productTypes: ['密排', '对毛'] }), { product_type: '格式不对' });
  assert.deepStrictEqual(C.validate({ product_type: '密排' }, { productTypes: ['密排', '对毛'] }), {});
  assert.deepStrictEqual(C.validate({ product_type: '睫毛' }, { productTypes: ['密排', '对毛'] }), {});
  assert.strictEqual(C.normalizeProductType('睫毛'), '密排');
  assert.strictEqual(C.normalizeProductType('对毛'), '对毛');
  assert.strictEqual(C.normalizeProductType(''), '');
  assert.strictEqual(C.normalizeProductType('未知'), '');
  // 历史值睫毛与归一后的密排在 diff 里视为未修改，不误发也不丢值
  assert.deepStrictEqual(C.diff({ product_type: '睫毛', note: 'a' }, { product_type: '密排', note: 'a' }, ['product_type', 'note']), {});
  assert.deepStrictEqual(C.diff({ product_type: '睫毛', note: 'a' }, { product_type: '密排', note: 'b' }, ['product_type', 'note']), { note: 'b' });
  assert.deepStrictEqual(C.diff({ product_type: '睫毛' }, { product_type: '对毛' }, ['product_type']), { product_type: '对毛' });
  assert.deepStrictEqual(C.diff({ product_type: '睫毛' }, { product_type: '' }, ['product_type']), { product_type: '' });
});

test('社交账号多平台拆分（parseSocialRows）与多行地址保留换行', () => {
  assert.deepStrictEqual(C.parseSocialRows({
    key: 'socialAccount',
    label: '社交账号',
    text: 'Instagram @salonschneider_berlin、Facebook https://facebook.com/salonschneider\nTikTok: @schneider_lashes',
  }), [
    { platform: 'Instagram', account: '@salonschneider_berlin', url: '' },
    { platform: 'Facebook', account: 'https://facebook.com/salonschneider', url: 'https://facebook.com/salonschneider' },
    { platform: 'TikTok', account: '@schneider_lashes', url: '' },
  ]);
  assert.deepStrictEqual(C.parseSocialRows({
    key: 'social',
    label: '社交账号',
    items: [
      { platform: 'LinkedIn', account: 'emma-schneider', url: 'https://linkedin.com/in/emma-schneider' },
      { platform: '微信', account: 'salon_berlin' },
      { platform: 'X', account: '@salon_x', url: 'javascript:alert(1)' },
    ],
  }), [
    { platform: 'LinkedIn', account: 'emma-schneider', url: 'https://linkedin.com/in/emma-schneider' },
    { platform: '微信', account: 'salon_berlin', url: '' },
    { platform: 'X', account: '@salon_x', url: '' },
  ]);
  assert.deepStrictEqual(C.validate({ address: 'Friedrichstr. 88\nSuite 4B\nBerlin' }), {});
  // Nit 4：嵌套对象不拼成 "[object Object]"
  assert.deepStrictEqual(C.parseSocialRows({
    key: 'social',
    label: '社交账号',
    items: [
      { platform: { bad: 1 }, account: { bad: 2 } },
      { platform: { bad: 1 }, account: '@clean_handle' },
      { platform: 'Instagram', account: 123456 },
    ],
  }), [
    { platform: '社交账号', account: '@clean_handle', url: '' },
    { platform: 'Instagram', account: '123456', url: '' },
  ]);
});
