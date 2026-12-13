// 自检：客户资料聊天自动识别与后台静默发现（纯逻辑、主进程 IPC、Translator + fakeCloud 静默降级与防 426 强升）。
// 不需要 Electron，不发任何真实请求。用法：node scripts/check-crm-extract.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const E = require('../src/crm/extract');
const C = require('../src/shell/crm-card');
const { setupCustomerIpc } = require('../src/crm/customer-ipc');
const { Translator } = require('../src/translate');
const { fakeCloud } = require('./fixtures/fake-cloud');
const { fakeCustomers } = require('./fixtures/fake-customers');

const DE = '4915112345678'; // Salon Schneider（c-1）
const FR = '33612345678';   // Beauté Martin（c-2）
const UK = '447700900999';  // 未建档新客
const NL = '31612345678';   // 未建档新客 B

function ipcHarness({ ready = true, panel = true, debounceMs = 0, watchDebounceMs = 0, readChat } = {}) {
  const fake = fakeCustomers();
  // 给测试客户补齐 product_type 可编辑字段，验证新字段透传
  fake.can.editable = [...fake.FIELDS, 'product_type'];
  fake.customers.forEach((c) => { if (!('product_type' in c)) c.product_type = ''; });

  const extractCalls = [];
  const extractPlan = [];
  const h = {
    fake,
    ready,
    panel,
    locked: false,
    key: 'https://cloud.example|tokA',
    clock: 1_000_000,
    sent: [],
    handlers: {},
    ons: {},
    extractCalls,
    extractPlan,
    upgradeHits: 0,
    readChatFn: readChat || (async () => null),
  };

  const ctx = {
    activeId: 'a',
    get locked() { return h.locked; },
    shellView: { webContents: { isDestroyed: () => false, send: (ch, msg) => h.sent.push({ ch, msg }) } },
    translator: {
      callCloud: async (route, body, signal, opt) => {
        if (route === 'customers/extract') {
          extractCalls.push({ route, body: JSON.parse(JSON.stringify(body)), opt: { ...(opt || {}) }, signal });
          let p = extractPlan.length ? extractPlan.shift() : null;
          if (typeof p === 'function') p = await p({ route, body, signal, opt });
          if (p === 'net') throw { kind: 'network', text: '连不上来财' };
          if (p === 'hang') {
            return new Promise((_res, rej) => {
              signal.addEventListener('abort', () => rej({ kind: 'cancel', text: '已取消' }), { once: true });
            });
          }
          if (p && p.delay) {
            await new Promise((res, rej) => {
              const t = setTimeout(res, p.delay);
              signal.addEventListener('abort', () => { clearTimeout(t); rej({ kind: 'cancel', text: '已取消' }); }, { once: true });
            });
          }
          if (p && p.status) {
            return { ok: p.status >= 200 && p.status < 300, status: p.status, json: p.body !== undefined ? p.body : { ok: false, error: p.error || 'err' }, retryAfter: null };
          }
          if (p && p.ok !== undefined) return { ok: true, status: 200, json: p, retryAfter: null };
          return { ok: true, status: 200, json: { ok: true, source: 'ai', fields: { name: 'Weber Hair Studio', contact: 'Anna Weber', email: 'anna@weber-studio.example', payment_email: 'billing@weber-studio.example', country: '德国', address: 'Kurfürstendamm 12, Berlin', payment_method: 'PayPal', product_type: '假发', note: 'Orders 50 units monthly.' } }, retryAfter: null };
        }
        return fake.call(route, body);
      },
    },
    crmReady: () => h.ready,
    crmKey: () => (h.ready ? h.key : ''),
    panelShown: () => h.panel,
    readChat: (accId, max) => h.readChatFn(accId, max),
    handleShell: (ch, fn) => { h.handlers[ch] = fn; },
    onShell: (ch, fn) => { h.ons[ch] = fn; },
  };
  h.ctx = ctx;
  h.ipc = setupCustomerIpc(ctx, { now: () => h.clock, wait: async () => {}, debounceMs, watchDebounceMs });
  h.flush = async () => { await new Promise((r) => setTimeout(r, Math.max(debounceMs, watchDebounceMs) + 10)); await h.ipc.settle(); await new Promise((r) => setImmediate(r)); };
  h.last = () => h.sent.filter((s) => s.ch === 'crm:state').at(-1).msg;
  h.open = async (chat, title = '', extra = {}) => { h.ipc.onPeer('a', chat === null ? null : { chat, title, digits: '', why: '', ...extra }); await h.flush(); };
  return h;
}

test('消息载荷与指纹：最多 40 条、兼容网页号/轻量号、空聊天不发、指纹只看客户消息', () => {
  const many = Array.from({ length: 55 }, (_, i) => ({ id: `m${i}`, out: i % 2 === 1, text: `msg ${i}` }));
  const chat = E.buildChatPayload(many);
  assert.equal(chat.length, 40);
  assert.deepEqual(chat[0], { who: 'out', text: 'msg 15' });
  assert.deepEqual(chat[39], { who: 'in', text: 'msg 54' });

  // 轻量号使用 me 布尔值
  const liteChat = E.buildChatPayload([{ me: false, text: '  Hi, my email is anna@weber-studio.example  ' }, { me: true, text: 'Sure!' }, { me: false, text: '   ' }]);
  assert.deepEqual(liteChat, [{ who: 'in', text: 'Hi, my email is anna@weber-studio.example' }, { who: 'out', text: 'Sure!' }]);
  assert.deepEqual(E.buildChatPayload([{ out: false, text: '   ' }, { out: true, text: '' }]), []);

  // 客户消息指纹：我方新发消息不改变指纹，客户新发消息才变
  const m1 = [{ id: '1', out: false, text: 'Hello' }];
  const m2 = [...m1, { id: '2', out: true, text: 'Hi there' }];
  const m3 = [...m2, { id: '3', out: false, text: 'My email is anna@weber-studio.example' }];
  const fp1 = E.lastIncomingFingerprint(m1);
  assert.ok(fp1);
  assert.equal(E.lastIncomingFingerprint(m2), fp1);
  assert.notEqual(E.lastIncomingFingerprint(m3), fp1);
  assert.equal(E.lastIncomingFingerprint([{ id: '2', out: true, text: 'Only outgoing' }]), '');
});

test('字段校验与差分：product_type / payment_method 枚举校验、归一化同值过滤、不覆盖 dirtyFields', () => {
  // crm-card.js 与 extract.js 同步校验 product_type（顺序、默认密排、旧值睫毛平滑归一）
  assert.deepEqual(E.PRODUCT_TYPES, ['密排', '假发', '对毛']);
  assert.deepEqual(C.PRODUCT_TYPES, ['密排', '假发', '对毛']);
  assert.equal(E.DEFAULT_PRODUCT_TYPE, '密排');
  assert.equal(C.DEFAULT_PRODUCT_TYPE, '密排');
  assert.deepEqual(E.resolveProductTypes({ productLine: { wig: false } }), ['密排', '对毛']);
  assert.deepEqual(E.resolveProductTypes({ product_types: ['密排', '假发', '对毛'], productLine: { wig: false } }), ['密排', '对毛']);
  assert.deepEqual(E.resolveProductTypes({ productLine: {}, can: { productLine: { wig: false } } }), ['密排', '对毛']);
  assert.deepEqual(C.productTypesFor({ productLine: { wig: false } }), ['密排', '对毛']);
  assert.deepEqual(C.productTypesFor({ can: { productLine: { wig: false } } }), ['密排', '对毛']);
  assert.deepEqual(C.validate({ product_type: '密排', email: 'anna@weber-studio.example' }), {});
  assert.deepEqual(C.validate({ product_type: '假发' }), {});
  assert.deepEqual(C.validate({ product_type: '对毛' }), {});
  assert.deepEqual(C.validate({ product_type: '睫毛' }), {});
  assert.deepEqual(C.validate({ product_type: '' }), {});
  assert.deepEqual(C.validate({ product_type: '指甲' }), { product_type: '格式不对' });

  // 旧值睫毛自动归一为密排；无假发权限时过滤假发；空值与非法值过滤
  assert.equal(E.normalizeProductType('睫毛'), '密排');
  assert.equal(E.normalizeProductType('  睫毛  '), '密排');
  assert.equal(E.normalizeProductType('对毛'), '对毛');
  assert.equal(E.normalizeProductType('假发', ['密排', '对毛']), '');
  assert.equal(E.normalizeProductType(''), '');
  assert.equal(E.normalizeProductType(null), '');
  assert.equal(E.normalizeProductType('未知产品'), '');
  assert.deepEqual(E.cleanExtractFields({ product_type: '睫毛' }), { product_type: '密排' });
  assert.deepEqual(E.cleanExtractFields({ product_type: '假发' }, { productLine: { wig: false } }), {});
  assert.deepEqual(E.cleanExtractFields({ product_type: '睫毛' }, { productLine: { wig: false } }), { product_type: '密排' });

  const cleaned = E.cleanExtractFields({
    name: 'Weber Studio',
    email: 'not-an-email',
    payment_email: 'billing@weber-studio.example',
    product_type: '非法类型',
    payment_method: '比特币',
    address: '  Berliner Str. 8  ',
  });
  assert.deepEqual(cleaned, { name: 'Weber Studio', payment_email: 'billing@weber-studio.example', address: 'Berliner Str. 8' });

  // create 预填：不覆盖用户已手改的 dirtyFields，且旧值睫毛平滑归一为密排
  const form = {
    name: 'My Custom Brand',
    keys: ['contact', 'country', 'email', 'payment_email', 'address', 'payment_method', 'product_type', 'note'],
    val: { contact: 'Manual Contact', country: '', email: '', payment_email: '', address: '', payment_method: '', product_type: '密排', note: '' },
  };
  const dirty = new Set(['name', 'contact']);
  const extracted = {
    name: 'AI Brand',
    contact: 'AI Contact',
    country: 'DE',
    email: 'anna@weber-studio.example',
    payment_email: 'billing@weber-studio.example',
    product_type: '睫毛',
    payment_method: 'PayPal',
  };
  const res = C.applyPrefill(form, extracted, dirty);
  assert.equal(form.name, 'My Custom Brand', '已手改的品牌名绝不被覆盖');
  assert.equal(form.val.contact, 'Manual Contact', '已手改的客户名绝不被覆盖');
  assert.equal(form.val.country, '德国', '国家代码自动映射中文名');
  assert.equal(form.val.email, 'anna@weber-studio.example');
  assert.equal(form.val.payment_email, 'billing@weber-studio.example');
  assert.equal(form.val.product_type, '密排', '旧值睫毛自动平滑归一为密排');
  assert.equal(form.val.payment_method, 'PayPal');
  assert.equal(res.expandedMore, true);

  // 老客历史值为睫毛时：AI 返回密排/睫毛视为同值不重复提示；返回对毛正常提示
  const legacyCust = { name: 'Legacy Lash', product_type: '睫毛' };
  assert.deepEqual(E.diffFillFields(legacyCust, { product_type: '密排' }, { editable: ['product_type'] }), []);
  assert.deepEqual(C.diffFill(legacyCust, { product_type: '睫毛' }, ['product_type']), []);
  assert.deepEqual(E.diffFillFields(legacyCust, { product_type: '对毛' }, { editable: ['product_type'] }).map((d) => [d.key, d.current, d.value]), [['product_type', '睫毛', '对毛']]);
  // 无假发权限时 diffFill 过滤假发
  assert.deepEqual(E.diffFillFields(legacyCust, { product_type: '假发' }, { editable: ['product_type'], productLine: { wig: false } }), []);
  assert.deepEqual(C.diffFill(legacyCust, { product_type: '假发' }, ['product_type'], undefined, ['密排', '对毛']), []);

  // fill 增量差分：同值（大小写/多余空格）过滤、剔除 name、仅留有权限的变更项
  const cust = {
    name: 'Salon Schneider',
    contact: 'Lena Schneider',
    email: 'LENA@salon-schneider.example',
    payment_email: '',
    address: 'Hauptstr. 5,   Berlin',
    payment_method: 'PayPal',
    product_type: '',
    note: '',
  };
  const diffs = E.diffFillFields(cust, {
    name: 'Other Name',
    email: 'lena@salon-schneider.example',
    payment_email: 'billing@salon-schneider.example',
    address: 'Hauptstr. 5, Berlin',
    product_type: '假发',
    note: 'Prefers DHL Express',
  }, { editable: ['contact', 'email', 'payment_email', 'address', 'product_type'] });
  assert.deepEqual(diffs.map((d) => [d.key, d.current, d.value]), [
    ['payment_email', '', 'billing@salon-schneider.example'],
    ['product_type', '', '假发'],
  ]);
  // crm-card.js 的 diffFill 口径完全一致
  assert.deepEqual(C.diffFill(cust, {
    name: 'Other Name',
    email: 'lena@salon-schneider.example',
    payment_email: 'billing@salon-schneider.example',
    address: 'Hauptstr. 5, Berlin',
    product_type: '假发',
    note: 'Prefers DHL Express',
  }, ['contact', 'email', 'payment_email', 'address', 'product_type']), diffs);
});

test('create 提取：单聊新客预填、空聊天不发、群聊不发、切聊/切号/登出作废在途请求零串客', async () => {
  let msgs = [{ id: '1', out: false, text: 'Hi, I am Anna Weber, email anna@weber-studio.example' }];
  const h = ipcHarness({ readChat: async () => ({ ok: true, chat: `${UK}@c.us`, group: false, msgs }) });

  // 未建档单聊 -> 正常提取
  await h.open(`${UK}@c.us`, 'Anna Weber');
  const r1 = await h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
  assert.equal(r1.ok, true);
  assert.equal(r1.fields.email, 'anna@weber-studio.example');
  assert.equal(r1.fields.product_type, '假发');
  assert.equal(h.extractCalls.length, 1);
  assert.equal(h.extractCalls[0].body.mode, 'create');
  assert.equal(h.extractCalls[0].opt.silentUpgrade, true);

  // 空聊天不发请求
  msgs = [{ id: '2', out: false, text: '   ' }];
  const rEmpty = await h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
  assert.deepEqual(rEmpty, { ok: true, empty: true, fields: {} });
  assert.equal(h.extractCalls.length, 1);

  // 群聊不发请求
  msgs = [{ id: '3', out: false, text: 'anna@weber-studio.example' }];
  await h.open('120363012345678901@g.us', 'EU Lash Buyers');
  const rGrp = await h.handlers['crm:extract']({ mode: 'create', accountId: 'a' });
  assert.equal(rGrp.ok, false);
  assert.equal(h.extractCalls.length, 1);

  // 切聊作废在途请求（AbortController.abort() + stale 丢弃）
  await h.open(`${UK}@c.us`, 'Anna Weber');
  h.extractPlan.push('hang');
  const pending = h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.extractCalls.length, 2);
  const sig = h.extractCalls[1].signal;
  assert.equal(sig.aborted, false);
  await h.open(`${NL}@c.us`, 'David Miller');
  assert.equal(sig.aborted, true, '切聊立即 abort 在途提取请求');
  const resStale = await pending;
  assert.equal(resStale.ok, false);

  // 切号作废在途请求
  h.readChatFn = async () => ({ ok: true, chat: `${NL}@c.us`, group: false, msgs });
  h.extractPlan.push('hang');
  const pendingAcc = h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: NL, jid: `${NL}@c.us` });
  await new Promise((r) => setTimeout(r, 15));
  const sigAcc = h.extractCalls[2].signal;
  h.ctx.activeId = 'b';
  h.ipc.onAccountChange('b');
  assert.equal(sigAcc.aborted, true, '切号立即 abort 在途提取请求');
  assert.equal((await pendingAcc).ok, false);

  // 登出 reset 作废在途请求
  h.ctx.activeId = 'a';
  h.ipc.onAccountChange('a');
  h.extractPlan.push('hang');
  const pendingLogout = h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: NL, jid: `${NL}@c.us` });
  await new Promise((r) => setTimeout(r, 15));
  const sigLogout = h.extractCalls[3].signal;
  h.ipc.reset();
  assert.equal(sigLogout.aborted, true, '登出立即 abort 在途提取请求');
  assert.equal((await pendingLogout).ok, false);
});

test('fill 提取：老客单聊可触发、无编辑权/跨客拒绝、支持轻量号消息', async () => {
  const h = ipcHarness({
    readChat: async () => ({ ok: true, chat: `${DE}@s.whatsapp.net`, group: false, msgs: [{ me: false, text: 'Please invoice billing@salon-schneider.example' }] }),
  });
  await h.open(`${DE}@s.whatsapp.net`, 'Lena Schneider');
  const c = h.last().customers[0];
  const r = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@s.whatsapp.net`, customerId: c.id });
  assert.equal(r.ok, true);
  assert.equal(r.customerId, c.id);
  assert.equal(h.extractCalls[0].body.mode, 'fill');

  // 错误的 customerId 拒绝（防跨客）
  const rWrong = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@s.whatsapp.net`, customerId: 'c-other' });
  assert.equal(rWrong.ok, false);
  assert.equal(rWrong.stale, true);
  assert.equal(h.extractCalls.length, 1);

  // 无编辑权不发请求
  h.fake.can = { save: false, create: false, editable: [] };
  await h.handlers['crm:refresh']({ force: true });
  const rNoEdit = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@s.whatsapp.net`, customerId: c.id });
  assert.equal(rNoEdit.ok, false);
  assert.equal(h.extractCalls.length, 1);
});

test('watch 后台静默发现：去重节流、仅提示邮箱/付款邮箱/地址、采纳清除、忽略本会话不再弹、切聊/登出/锁屏/权限变更清理', async () => {
  const h = ipcHarness({ watchDebounceMs: 20 });

  // 1. 群聊、未建档新客、未登录均零请求
  await h.open('120363012345678901@g.us', 'Group');
  h.ipc.onChat('a', '120363012345678901@g.us', { ok: true, group: true, msgs: [{ id: 'g1', out: false, text: 'new@group.example' }] });
  await h.flush();
  assert.equal(h.extractCalls.length, 0);

  await h.open(`${UK}@c.us`, 'Anna Weber');
  h.ipc.onChat('a', `${UK}@c.us`, { ok: true, chat: `${UK}@c.us`, group: false, msgs: [{ id: 'n1', out: false, text: 'anna@weber-studio.example' }] });
  await h.flush();
  assert.equal(h.extractCalls.length, 0, '未建档新客不触发 watch');

  // 2. 已建档老客：跳过响应（0 token）静默无提示
  await h.open(`${DE}@c.us`, 'Lena Schneider');
  h.extractPlan.push({ ok: true, skipped: true, fields: {} });
  const msg1 = [{ id: 'm1', out: false, text: 'Thanks for the quote!' }];
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg1 });
  await h.flush();
  assert.equal(h.extractCalls.length, 1);
  assert.equal(h.extractCalls[0].body.mode, 'watch');
  assert.equal(h.last().watch, null);

  // 同一指纹再次上报 / 我方回复后上报：绝不重复调 watch
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: [...msg1, { id: 'm2', out: true, text: 'You are welcome!' }] });
  await h.flush();
  assert.equal(h.extractCalls.length, 1, '同指纹不重复请求');

  // 3. 客户发来新邮箱 + 新地址 + 备注（备注不应在 watch 中提示）
  h.extractPlan.push({
    ok: true,
    source: 'ai',
    fields: {
      email: 'new-office@salon-schneider.example',
      address: 'Friedrichstraße 88, Berlin',
      note: 'Should not show in watch banner',
      country: '法国',
    },
  });
  const msg2 = [...msg1, { id: 'm3', out: false, text: 'Our new email is new-office@salon-schneider.example, ship to Friedrichstraße 88, Berlin' }];
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg2 });
  await h.flush();
  assert.equal(h.extractCalls.length, 2);
  const w1 = h.last().watch;
  assert.ok(w1, '推送了 watch 提示');
  assert.deepEqual(w1.items.map((x) => [x.key, x.hintTitle, x.value]), [
    ['email', '聊到新邮箱', 'new-office@salon-schneider.example'],
    ['address', '聊到新地址', 'Friedrichstraße 88, Berlin'],
  ]);

  // 4. 点「忽略」记录 (jid, field, normalizedValue)，本会话不再提醒同一值（大小写不敏感）
  await h.handlers['crm:watch-dismiss']({ accountId: 'a', peer: DE, jid: `${DE}@c.us`, items: w1.items });
  assert.equal(h.last().watch, null);
  h.extractPlan.push({
    ok: true,
    source: 'local',
    fields: { email: 'NEW-OFFICE@salon-schneider.example', address: 'Friedrichstraße 88,   Berlin' },
  });
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: [...msg2, { id: 'm4', out: false, text: 'Confirming NEW-OFFICE@salon-schneider.example' }] });
  await h.flush();
  assert.equal(h.extractCalls.length, 3);
  assert.equal(h.last().watch, null, '已忽略的同值本会话内不再反复提醒');

  // 5. 客户再发一个新的付款邮箱 -> 弹出提示 -> 保存后自动消失
  h.extractPlan.push({ ok: true, source: 'ai', fields: { payment_email: 'finance@salon-schneider.example' } });
  const msg3 = [...msg2, { id: 'm5', out: false, text: 'PayPal account is finance@salon-schneider.example' }];
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg3 });
  await h.flush();
  assert.deepEqual(h.last().watch.items.map((x) => [x.key, x.hintTitle, x.value]), [['payment_email', '聊到新付款邮箱', 'finance@salon-schneider.example']]);

  const cur = h.last().customers[0];
  const saved = await h.handlers['crm:save']({
    id: cur.id,
    version: cur.version,
    fields: { payment_email: 'finance@salon-schneider.example' },
    base: { payment_email: cur.payment_email },
    peer: DE,
  });
  assert.equal(saved.ok, true);
  assert.equal(h.last().watch, null, '一键采纳保存后提示条自动关闭');

  // 6. 切聊 / 锁屏 / 登出 / 权限撤销：在途 watch 立即 abort 并清理状态
  h.extractPlan.push('hang');
  const msg4 = [...msg3, { id: 'm6', out: false, text: 'Another address: Alexanderplatz 1, Berlin' }];
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg4 });
  await new Promise((r) => setTimeout(r, 40));
  const watchSig = h.extractCalls.at(-1).signal;
  assert.equal(watchSig.aborted, false);
  await h.open(`${FR}@c.us`, 'Claire Martin');
  assert.equal(watchSig.aborted, true, '切聊立即 abort 在途 watch');
  assert.equal(h.last().watch, null);

  // 锁屏立即清理并 abort
  await h.open(`${DE}@c.us`, 'Lena Schneider');
  h.extractPlan.push({ ok: true, source: 'ai', fields: { address: 'Alexanderplatz 1, Berlin' } });
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg4 });
  await h.flush();
  assert.ok(h.last().watch, '切回后重新识别成功（被 abort 的指纹未永久卡死）');
  h.locked = true;
  h.ipc.onLock(true);
  assert.equal(h.last().watch, null, '锁屏立即清空提示条与会话态');
  assert.equal(h.ipc.watch.dismissed.size, 0, '锁屏清理会话忽略集合');
  h.locked = false;

  // 登出 reset 清空所有会话态
  h.fake.can = { save: false, create: false, editable: [] };
  h.ipc.reset();
  assert.equal(h.ipc.watch.seen.size, 0);
  assert.equal(h.ipc.watch.dismissed.size, 0);
  assert.equal(h.ipc.watch.active, null);
  await h.flush();

  // 无编辑权不触发 watch
  const nBefore = h.extractCalls.length;
  h.ipc.onChat('a', `${DE}@c.us`, { ok: true, chat: `${DE}@c.us`, group: false, msgs: msg4 });
  await h.flush();
  assert.equal(h.extractCalls.length, nBefore, '无编辑权限零 watch 请求');
});

test('真实 Translator + fakeCloud：404 / 426 / 403 / 429 / 500 / 超时 / 断网 / 非法响应全部静默降级且零触发 onUpgradeRequired', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-crm-extract-'));
  try {
    const cloud = fakeCloud();
    let upgradeHits = 0;
    const translator = new Translator({
      dir,
      fetch: (u, o) => cloud.session.fetch(u, o),
      cloud: cloud.login,
      onUpgradeRequired: () => { upgradeHits += 1; },
    });
    const fake = fakeCustomers();
    const handlers = {};
    const ctx = {
      activeId: 'a',
      locked: false,
      shellView: { webContents: { isDestroyed: () => false, send: () => {} } },
      translator: {
        callCloud: (route, body, signal, opt) => {
          if (route === 'customers/extract') return translator.callCloud(route, body, signal, opt);
          return fake.call(route, body);
        },
      },
      crmReady: () => true,
      crmKey: () => 'https://cloud.example|tokA',
      panelShown: () => true,
      readChat: async () => ({ ok: true, chat: `${UK}@c.us`, group: false, msgs: [{ id: '1', out: false, text: 'Hi, my email is anna@weber-studio.example' }] }),
      handleShell: (ch, fn) => { handlers[ch] = fn; },
      onShell: () => {},
    };
    const ipc = setupCustomerIpc(ctx, { debounceMs: 0, watchDebounceMs: 0, extractTimeoutMs: 40 });
    ipc.onPeer('a', { chat: `${UK}@c.us`, title: 'Anna Weber', digits: '', why: '' });
    await new Promise((r) => setTimeout(r, 20));
    await ipc.settle();

    // 正常 200 通过 fakeCloud 契约
    const okRes = await handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.fields.email, 'anna@weber-studio.example');

    // 所有异常状态码 + 断网 + 超时 + 非法响应：一律静默降级，绝不触发 onUpgradeRequired
    const failures = [
      { status: 404, error: 'not_found' },
      { status: 426, error: 'old_version', extra: { min_version: '2.0.0' } },
      { status: 403, error: 'forbidden' },
      { status: 429, error: 'rate_limited', headers: { 'retry-after': '60' } },
      { status: 500, error: 'internal_error' },
      { status: 200, body: 'not-valid-json' },
      'net',
      'hang', // 触发 extractTimeoutMs (40ms) 超时
    ];
    for (const plan of failures) {
      cloud.next(plan);
      const r = await handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
      assert.equal(r.ok, false, `失败情形 ${JSON.stringify(plan)} 应返回 ok:false`);
      assert.equal(r.silent, true, `失败情形 ${JSON.stringify(plan)} 应标记 silent:true`);
      assert.deepEqual(r.fields, {});
    }
    assert.equal(upgradeHits, 0, 'customers/extract 遇 426 绝不触发 onUpgradeRequired 强升弹窗');

    // watch 跳过（0 token）通过 fakeCloud
    const watchSkip = await translator.callCloud('customers/extract', { v: 1, mode: 'watch', chat: [{ who: 'in', text: 'Sounds good, thanks!' }] }, new AbortController().signal, { silentUpgrade: true });
    assert.equal(watchSkip.status, 200);
    assert.deepEqual(watchSkip.json, { ok: true, skipped: true, fields: {} });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preload 与 main.js 接线完整：暴露 extract IPC、挂载 readChat / onChat / 切号 / 锁屏 / 登出清理', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'preload.js'), 'utf8');
  assert.match(preload, /crmExtract:\s*\(data\)\s*=>\s*ipcRenderer\.invoke\('crm:extract'/);
  assert.match(preload, /crmExtractAbort:\s*\(\)\s*=>\s*ipcRenderer\.send\('crm:extract-abort'/);
  assert.match(preload, /crmWatchDismiss:\s*\(data\)\s*=>\s*ipcRenderer\.invoke\('crm:watch-dismiss'/);

  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(main, /crmIpc\?\.onChat\(accId, jid, r\)/);
  assert.match(main, /crmIpc\?\.onLock\(on\)/);
  assert.match(main, /crmIpc\?\.onAccountChange\(id\)/);
  assert.match(main, /personChanged:[\s\S]*?crmIpc\?\.reset\(\)/);
  assert.match(main, /readChat:\s*\(accId, max\)\s*=>\s*readChatForExtract\(accId, max\)/);
});

test('[B-1] fail-closed 聊天身份校验：拦截 peer: 跨客串单、轻量号 @g.us/@broadcast 群聊与无 JID 非单聊，同时放行合法单聊', async () => {
  const h = ipcHarness({ watchDebounceMs: 0 });

  // 打开老客 A（通过标题号码识别，形成 peer:<digits> 虚拟 JID）
  await h.open('', '+49 151 12345678');
  assert.equal(h.last().peer, DE);
  assert.equal(h.last().jid, `peer:${DE}`);
  const cA = h.last().customers[0];

  // 1) peer:A 状态下收到 B 客户（33612345678@c.us）与 @lid 客户的 onChat -> 严格拦截
  h.ipc.onChat('a', `${FR}@c.us`, { ok: true, chat: `${FR}@c.us`, title: 'Claire Martin', msgs: [{ id: 'b1', out: false, text: 'claire-new@beaute-martin.example' }] });
  h.ipc.onChat('a', '98765432101234@lid', { ok: true, chat: '98765432101234@lid', title: 'Other', msgs: [{ id: 'b2', out: false, text: 'other@lid.example' }] });
  // 2) 轻量号群聊（fromLite 返回对象不含 group 字段）与广播 -> 严格拦截
  h.ipc.onChat('a', '120363012345678901@g.us', { ok: true, title: 'EU Salon Group', msgs: [{ id: 'g1', out: false, text: 'group@salon.example' }] });
  h.ipc.onChat('a', 'status@broadcast', { ok: true, title: 'Status', msgs: [{ id: 's1', out: false, text: 'status@broadcast.example' }] });
  // 3) peer:A 状态下无 JID 且 oneToOne !== true 或标题不匹配 -> 严格拦截
  h.ipc.onChat('a', '', { ok: true, chat: '', title: '+49 151 12345678', oneToOne: false, msgs: [{ id: 'x1', out: false, text: 'ambig@salon.example' }] });
  h.ipc.onChat('a', '', { ok: true, chat: '', title: 'Different Name', oneToOne: true, msgs: [{ id: 'x2', out: false, text: 'wrong-title@salon.example' }] });
  await h.flush();
  assert.equal(h.extractCalls.length, 0, '跨客/群聊/广播/非单聊均零 watch 请求');

  // 4) extract() 在 peer:A 状态下读到 B 客户或轻量号群聊 -> 严格拒绝返回 stale
  h.readChatFn = async () => ({ ok: true, chat: `${FR}@c.us`, title: 'Claire Martin', msgs: [{ id: 'b3', out: false, text: 'claire@beaute-martin.example' }] });
  const rCross = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `peer:${DE}`, customerId: cA.id });
  assert.equal(rCross.ok, false);
  assert.equal(rCross.stale, true);

  h.readChatFn = async () => ({ ok: true, chat: '120363012345678901@g.us', title: 'Group', msgs: [{ id: 'g2', out: false, text: 'group@salon.example' }] });
  const rGrp = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `peer:${DE}`, customerId: cA.id });
  assert.equal(rGrp.ok, false);
  assert.equal(rGrp.stale, true);

  // 5) 合法单聊放行：peer:A 匹配同号码 JID（4915112345678@c.us）与无 JID 同标题 oneToOne:true
  h.readChatFn = async () => ({ ok: true, chat: `${DE}@c.us`, title: '+49 151 12345678', msgs: [{ id: 'ok1', out: false, text: 'new-office@salon-schneider.example' }] });
  const rOk1 = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `peer:${DE}`, customerId: cA.id });
  assert.equal(rOk1.ok, true, 'peer:A + 同号码真实 JID 合法放行');

  h.readChatFn = async () => ({ ok: true, chat: '', title: '+49 151 12345678', oneToOne: true, msgs: [{ id: 'ok2', out: false, text: 'new-office@salon-schneider.example' }] });
  const rOk2 = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `peer:${DE}`, customerId: cA.id });
  assert.equal(rOk2.ok, true, 'peer:A + 空 JID + 同标题 oneToOne:true 合法放行');

  // 6) 真实 JID 视图下空 readJid：无消息锚点佐证一律 fail-closed（防同名新客串单），带重叠消息锚点且 oneToOne:true 才放行
  await h.open(`${DE}@c.us`, 'Lena Schneider', { msgIds: ['3EB0ANCHOR1111111111'] });
  h.readChatFn = async () => ({ ok: true, chat: '', title: 'Lena Schneider', oneToOne: false, msgs: [{ id: 'no1', raw: '3EB0ANCHOR1111111111', out: false, text: 'x@salon.example' }] });
  const rBadReal = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@c.us`, customerId: cA.id });
  assert.equal(rBadReal.ok, false);
  assert.equal(rBadReal.stale, true);

  h.readChatFn = async () => ({ ok: true, chat: '', title: 'Lena Schneider', oneToOne: true, msgs: [{ id: 'ok3', out: false, text: 'x@salon.example' }] });
  const rNoAnchor = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@c.us`, customerId: cA.id });
  assert.equal(rNoAnchor.ok, false);
  assert.equal(rNoAnchor.stale, true, '空 readJid 普通人名无消息锚点佐证必须 fail-closed');

  h.readChatFn = async () => ({ ok: true, chat: '', title: 'Lena Schneider', oneToOne: true, msgs: [{ id: 'ok4', raw: '3EB0ANCHOR1111111111', out: false, text: 'x@salon.example' }] });
  const rGoodReal = await h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@c.us`, customerId: cA.id });
  assert.equal(rGoodReal.ok, true);
});

test('[B-2] 国家归一化：英文全称/别名与 ISO 码均映射标准中文下拉名，未知值不覆写且不产生英文 extra 或 fill 误报', () => {
  const cases = [
    ['Germany', '德国'],
    ['DE', '德国'],
    ['Deutschland', '德国'],
    ['United States', '美国'],
    ['USA', '美国'],
    ['U.S.A.', '美国'],
    ['US', '美国'],
    ['United Kingdom', '英国'],
    ['UK', '英国'],
    ['Great Britain', '英国'],
    ['GB', '英国'],
    ['France', '法国'],
    ['Sweden', '瑞典'],
    ['SE', '瑞典'],
    ['The Netherlands', '荷兰'],
    ['Holland', '荷兰'],
    ['UAE', '阿拉伯联合酋长国'],
    ['Hong Kong', '中国香港'],
    ['Atlantis', ''],
    ['Europe', ''],
  ];
  for (const [raw, want] of cases) {
    assert.equal(E.normalizeCountry(raw), want, `extract.js: ${raw} -> ${want}`);
    assert.equal(C.normalizeCountry(raw), want, `crm-card.js: ${raw} -> ${want}`);
    if (want) assert.equal(C.countryList(want).extra, '', `${want} 必须在下拉标准列表内（无 extra）`);
  }

  // create 预填：已有区号预填的「德国」不被未知值覆写，英文 Germany 保持标准「德国」
  const form1 = { name: '', keys: ['country', 'email'], val: { country: '德国', email: '' } };
  C.applyPrefill(form1, { country: 'Atlantis', email: 'anna@weber-studio.example' }, new Set());
  assert.equal(form1.val.country, '德国', '未知国家绝不覆写已有有效国家');
  assert.equal(form1.val.email, 'anna@weber-studio.example');

  const form2 = { name: '', keys: ['country'], val: { country: '' } };
  C.applyPrefill(form2, { country: 'United States' }, new Set());
  assert.equal(form2.val.country, '美国');
  assert.equal(C.countryList(form2.val.country).extra, '');

  // fill 差分：老客已有「德国」，云端返回 Germany / DE / Atlantis 均返回零差异
  const cust = { country: '德国', email: 'lena@salon-schneider.example' };
  for (const c of ['Germany', 'DE', 'Deutschland', 'Atlantis']) {
    assert.deepEqual(E.diffFillFields(cust, { country: c }, { editable: ['country'] }), [], `fill 不应误报 ${c}`);
    assert.deepEqual(C.diffFill(cust, { country: c }, ['country']), [], `crm-card diffFill 不应误报 ${c}`);
  }
});

test('[I-1][I-3][N-1] extract 返回前复核最新权限与客户存在性、watchSessionEpoch 同步递增、WatchController 单次 verify', async () => {
  const h = ipcHarness({ watchDebounceMs: 0 });

  // [I-1] create 途中权限被收回 -> 返回 stale
  await h.open(`${UK}@c.us`, 'Anna Weber');
  h.readChatFn = async () => ({ ok: true, chat: `${UK}@c.us`, title: 'Anna Weber', msgs: [{ id: '1', out: false, text: 'anna@weber-studio.example' }] });
  let releaseCreate;
  h.extractPlan.push(() => new Promise((r) => { releaseCreate = () => r({ ok: true, source: 'ai', fields: { email: 'anna@weber-studio.example' } }); }));
  const pCreate = h.handlers['crm:extract']({ mode: 'create', accountId: 'a', peer: UK, jid: `${UK}@c.us` });
  await new Promise((r) => setTimeout(r, 15));
  // 途中权限收回，更新缓存
  h.fake.can = { save: false, create: false, editable: [] };
  await h.handlers['crm:refresh']({ force: true });
  releaseCreate();
  const resCreate = await pCreate;
  assert.equal(resCreate.ok, false);
  assert.equal(resCreate.stale, true, 'create 异步返回后发现无建档权应作废');

  // [I-1] fill 途中客户不在名下或无编辑权 -> 返回 stale
  h.fake.can = { save: true, create: true, editable: [...h.fake.FIELDS, 'product_type'] };
  await h.open(`${DE}@c.us`, 'Lena Schneider');
  const c1 = h.last().customers[0];
  h.readChatFn = async () => ({ ok: true, chat: `${DE}@c.us`, title: 'Lena Schneider', msgs: [{ id: '2', out: false, text: 'new@salon-schneider.example' }] });
  let releaseFill;
  h.extractPlan.push(() => new Promise((r) => { releaseFill = () => r({ ok: true, source: 'ai', fields: { email: 'new@salon-schneider.example' } }); }));
  const pFill = h.handlers['crm:extract']({ mode: 'fill', accountId: 'a', peer: DE, jid: `${DE}@c.us`, customerId: c1.id });
  await new Promise((r) => setTimeout(r, 15));
  h.fake.can = { save: false, create: false, editable: [] };
  await h.handlers['crm:refresh']({ force: true });
  releaseFill();
  const resFill = await pFill;
  assert.equal(resFill.ok, false);
  assert.equal(resFill.stale, true, 'fill 异步返回后发现无编辑权应作废');

  // [I-3] watchSessionEpoch 随锁屏 / reset / 换人递增
  const e0 = h.last().watchSessionEpoch;
  h.locked = true;
  h.ipc.onLock(true);
  const e1 = h.ipc.stateFor('a').watchSessionEpoch;
  assert.ok(e1 > e0, 'onLock(true) 递增 watchSessionEpoch');
  h.locked = false;
  h.ipc.reset();
  const e2 = h.ipc.stateFor('a').watchSessionEpoch;
  assert.ok(e2 > e1, 'reset() 递增 watchSessionEpoch');
  h.key = 'https://cloud.example|tokB';
  const e3 = h.ipc.stateFor('a').watchSessionEpoch;
  assert.ok(e3 > e2, '成员变更递增 watchSessionEpoch');

  // [N-1] WatchController._start 中仅在 await 后调用一次 job.verify()
  let postVerifyCount = 0;
  let started = false;
  const wc = new E.WatchController({
    debounceMs: 0,
    extract: async () => { started = true; return { ok: true, source: 'ai', fields: { email: 'billing@weber-studio.example' } }; },
    onChange: () => {},
  });
  const cust = { id: 'c-1', version: 1, email: 'old@weber-studio.example' };
  const can = { save: true, editable: ['email'] };
  wc.observe({
    accountId: 'a',
    peer: DE,
    jid: `${DE}@c.us`,
    customer: cust,
    can,
    msgs: [{ id: 'm1', out: false, text: 'billing@weber-studio.example' }],
    verify: () => {
      if (started) postVerifyCount += 1;
      return { customer: cust, can };
    },
  });
  await wc.settle();
  assert.equal(postVerifyCount, 1, 'WatchController._start 异步返回后只调用一次 job.verify()');
  assert.ok(wc.active && wc.active.items[0].value === 'billing@weber-studio.example');
});
