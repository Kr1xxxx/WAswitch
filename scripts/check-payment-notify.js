// 收款桌面通知纯 Node 自检：冷启动水位线、全额/部分付款文案与兜底、按 id 去重与 200 条淘汰、
// 点击 https://laicrm.com/ 外链纵深校验、登出/换人/登录锁/401/403 竞态隔离、404/426/429 退避/5xx/超时静默，以及 main.js 接线校验。
// 不需要 Electron，不联网。运行：node scripts/check-payment-notify.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { fakeCloud } = require('./fixtures/fake-cloud');
const {
  PaymentNotifier,
  POLL_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  MAX_BACKOFF_MS,
  MAX_SEEN_IDS,
  safePaymentUrl,
  formatPaymentNotification,
  parseRetryAfterMs,
} = require('../src/payment-notify');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function makeFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    tasks,
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++;
        const handle = { id, fn, ms, unref() {} };
        tasks.set(id, handle);
        return handle;
      },
      clearTimeout(handle) {
        if (handle && handle.id) tasks.delete(handle.id);
      },
    },
    delays() { return [...tasks.values()].map((t) => t.ms); },
    fireNext() {
      const first = tasks.values().next().value;
      if (!first) return false;
      tasks.delete(first.id);
      first.fn();
      return true;
    },
  };
}

function makeFakeNotification({ supported = true } = {}) {
  const shown = [];
  class FakeNotification extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.shown = false;
      this.closed = false;
    }
    show() {
      this.shown = true;
      shown.push(this);
    }
    close() {
      this.closed = true;
      this.emit('close');
    }
  }
  FakeNotification.isSupported = () => supported;
  return { FakeNotification, shown };
}

function samplePayment(over = {}) {
  return {
    id: 'pay-101',
    paidAt: '2026-12-06T09:00:00.000Z',
    amount: 1280,
    currency: 'USD',
    formattedAmount: '$1,280.00',
    channel: 'Stripe',
    partial: false,
    customerName: 'Anna Weber',
    invoiceNo: 'INV-2026-101',
    invoiceId: 'inv-101',
    url: 'https://laicrm.com/#doc/inv-101',
    ...over,
  };
}

(async () => {
  console.log('收款桌面通知自检（纯 Node）');

  await test('默认常量与文案格式化：全额、部分付款、金额兜底、无发票号优雅省略、无中点', async () => {
    assert.strictEqual(POLL_INTERVAL_MS, 45 * 1000);
    assert.strictEqual(REQUEST_TIMEOUT_MS, 15 * 1000);
    assert.strictEqual(MAX_BACKOFF_MS, 5 * 60 * 1000);
    assert.strictEqual(MAX_SEEN_IDS, 200);

    const full = formatPaymentNotification(samplePayment());
    assert.deepStrictEqual(full, {
      title: '收到付款 $1,280.00',
      body: 'Anna Weber 已通过 Stripe 付款（发票 INV-2026-101）',
    });

    const partial = formatPaymentNotification(samplePayment({
      formattedAmount: '€640.50',
      channel: 'PayPal',
      partial: true,
      customerName: 'Claire Martin',
      invoiceNo: 'INV-2026-102',
    }));
    assert.deepStrictEqual(partial, {
      title: '收到付款 €640.50',
      body: 'Claire Martin 已通过 PayPal 部分付款（发票 INV-2026-102）',
    });

    const fallbackAmount = formatPaymentNotification({
      formattedAmount: '   ',
      currency: 'USD',
      amount: 1280,
      customerName: 'David Miller',
      channel: 'Stripe',
      partial: false,
      invoiceNo: '   ',
    });
    assert.deepStrictEqual(fallbackAmount, {
      title: '收到付款 USD 1280',
      body: 'David Miller 已通过 Stripe 付款',
    });
    assert.ok(!fallbackAmount.body.includes('发票'));

    const amountOnly = formatPaymentNotification({
      formattedAmount: '',
      currency: '',
      amount: 950,
      customerName: 'David Miller',
      channel: '',
      partial: true,
      invoiceNo: 'INV-2026-103',
    });
    assert.deepStrictEqual(amountOnly, {
      title: '收到付款 950',
      body: 'David Miller 已部分付款（发票 INV-2026-103）',
    });

    const minimal = formatPaymentNotification({
      formattedAmount: '',
      currency: 'USD',
      amount: null,
      customerName: '',
      channel: '',
      partial: false,
      invoiceNo: '',
    });
    assert.deepStrictEqual(minimal, {
      title: '收到付款',
      body: '已收到付款',
    });

    const channelOnly = formatPaymentNotification({
      formattedAmount: '$300.00',
      customerName: '  ',
      channel: 'PayPal',
      partial: false,
      invoiceNo: '',
    });
    assert.deepStrictEqual(channelOnly, {
      title: '收到付款 $300.00',
      body: '已通过 PayPal 付款',
    });

    for (const item of [full, partial, fallbackAmount, amountOnly, minimal, channelOnly]) {
      assert.ok(!/[\u00B7\u30FB\uFF65\u2027\u22C5\u2219]/.test(item.title + item.body), '文案不含中点');
      assert.ok(!/undefined|null|\s{2,}/.test(item.title + item.body), '文案不含 undefined/null/连续空格');
    }
  });

  await test('外链纵深校验：仅放行严格 https://laicrm.com/，拦截伪造域名、非 HTTPS、端口、凭据、非法协议与畸形 URL', async () => {
    assert.strictEqual(
      safePaymentUrl('https://laicrm.com/#doc/inv-101'),
      'https://laicrm.com/#doc/inv-101'
    );
    assert.strictEqual(
      safePaymentUrl('https://LAICRM.COM/#doc/inv%20102'),
      'https://laicrm.com/#doc/inv%20102'
    );
    const badUrls = [
      '',
      '   ',
      null,
      undefined,
      123,
      'http://laicrm.com/#doc/inv-101',
      'https://laicrm.com.evil.com/#doc/inv-101',
      'https://sub.laicrm.com/#doc/inv-101',
      'https://evil-laicrm.com/#doc/inv-101',
      'https://laicrm.com:8443/#doc/inv-101',
      'https://user:pass@laicrm.com/#doc/inv-101',
      'https://user@laicrm.com/#doc/inv-101',
      'https://:pass@laicrm.com/#doc/inv-101',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'mailto:anna@example.com',
      'tel:+4915112345678',
      'https://laicrm.com/#doc/1\r\nInjected',
      'not-a-valid-url',
    ];
    for (const u of badUrls) {
      assert.strictEqual(safePaymentUrl(u), '', `必须拦截非法外链：${String(u)}`);
    }
  });

  await test('冷启动水位线：首次不传 since 且附带历史条目也不弹；失败后仍无 since 重试直至拿到合法 cursor', async () => {
    const cloud = fakeCloud();
    cloud.setColdStartPayments([samplePayment({ id: 'hist-1', customerName: 'Anna Weber' })]);
    cloud.next('net', { status: 404 }, { status: 200, body: { ok: true, cursor: '   ', payments: [samplePayment({ id: 'hist-2' })] } });

    const ft = makeFakeTimers();
    const { FakeNotification, shown } = makeFakeNotification();
    const opened = [];
    const pn = new PaymentNotifier({
      fetchImpl: (u, o) => cloud.session.fetch(u, o),
      getAuth: () => ({ ...cloud.login(), member: 'sales@example.com' }),
      Notification: FakeNotification,
      openExternal: (u) => { opened.push(u); return Promise.resolve(); },
      timers: ft.timers,
    });

    pn.start();
    await pn.inflight;
    assert.strictEqual(pn.phase, 'priming');
    assert.strictEqual(cloud.calls[0].since, null, '第 1 次冷启动不传 since');
    assert.strictEqual(shown.length, 0);

    // 404 重试：依然无 since
    ft.fireNext();
    await pn.inflight;
    assert.strictEqual(pn.phase, 'priming');
    assert.strictEqual(cloud.calls[1].since, null, '网络失败后仍不传 since');
    assert.strictEqual(shown.length, 0);

    // 空 cursor：依然保持 priming，绝不跳过冷启动
    ft.fireNext();
    await pn.inflight;
    assert.strictEqual(pn.phase, 'priming');
    assert.strictEqual(cloud.calls[2].since, null, '404 后仍不传 since');
    assert.strictEqual(shown.length, 0);

    // 第 4 次拿到合法 cursor，虽带历史条目 hist-1 仍 0 弹窗
    ft.fireNext();
    await pn.inflight;
    assert.strictEqual(cloud.calls[3].since, null, '空 cursor 后仍不传 since');
    assert.strictEqual(pn.phase, 'watching');
    assert.strictEqual(pn.cursor, 'v1:1700000000000:init');
    assert.strictEqual(shown.length, 0, '冷启动历史条目绝不弹窗');
    assert.deepStrictEqual(ft.delays(), [POLL_INTERVAL_MS]);

    // 增量轮询带 encoded since，弹出全额与部分付款通知
    cloud.pushPayments(
      samplePayment({ id: 'pay-new-1', customerName: 'Anna Weber', formattedAmount: '$1,280.00', channel: 'Stripe', partial: false, invoiceNo: 'INV-2026-201', url: 'https://laicrm.com/#doc/inv-201' }),
      samplePayment({ id: 'pay-new-2', customerName: 'Claire Martin', formattedAmount: '€420.00', channel: 'PayPal', partial: true, invoiceNo: '', url: 'https://laicrm.com.evil.com/#doc/inv-202' }),
    );
    ft.fireNext();
    await pn.inflight;
    assert.strictEqual(cloud.calls[4].since, 'v1:1700000000000:init');
    assert.ok(cloud.calls[4].url.includes('?since=v1%3A1700000000000%3Ainit'), 'since 参数经过 URL 编码');
    assert.strictEqual(shown.length, 2);
    assert.strictEqual(pn.activeNotifications.size, 2, '活动通知实例被持有防 GC');

    // 点击合法链接打开；点击恶意链接被拦截且释放引用
    shown[0].emit('click');
    shown[1].emit('click');
    assert.deepStrictEqual(opened, ['https://laicrm.com/#doc/inv-201']);
    assert.strictEqual(pn.activeNotifications.size, 0, '点击后释放活动通知引用');
  });

  await test('按 id 严格去重、200 条上限淘汰与单飞锁', async () => {
    const cloud = fakeCloud();
    const ft = makeFakeTimers();
    const { FakeNotification, shown } = makeFakeNotification();
    const pn = new PaymentNotifier({
      fetchImpl: (u, o) => cloud.session.fetch(u, o),
      getAuth: () => ({ ...cloud.login(), member: 'sales@example.com' }),
      Notification: FakeNotification,
      openExternal: () => Promise.resolve(),
      timers: ft.timers,
    });

    pn.start();
    await pn.inflight;

    // 单飞锁测试：并发调用 poll() 只发一次请求
    let release;
    cloud.next(() => new Promise((r) => { release = () => r({ ok: true }); }));
    cloud.pushPayments(samplePayment({ id: 'dup-1' }), samplePayment({ id: 'dup-1' }));
    const p1 = pn.poll();
    const p2 = pn.poll();
    assert.strictEqual(p1, p2, '单飞锁复用同一个 inflight Promise');
    assert.strictEqual(cloud.calls.length, 2, '并发 poll 不产生重复请求');
    release();
    await p1;
    assert.strictEqual(shown.length, 1, '同批次重复 id 只弹一次');

    // 再次返回同一 id 仍去重
    cloud.pushPayments(samplePayment({ id: 'dup-1' }));
    await pn.poll();
    assert.strictEqual(shown.length, 1, '跨批次重复 id 仍去重');

    // 填满 200 条（目前已有 dup-1 共 1 条，再推 199 条 -> 200 条）
    const batch = [];
    for (let i = 2; i <= 200; i += 1) batch.push(samplePayment({ id: `p-${i}` }));
    cloud.pushPayments(...batch);
    await pn.poll();
    assert.strictEqual(pn.seenIds.size, 200);
    assert.strictEqual(shown.length, 200);

    // 刷新 dup-1（LRU）后新增 p-201：应淘汰最旧的 p-2，保留 dup-1
    cloud.pushPayments(samplePayment({ id: 'dup-1' }), samplePayment({ id: 'p-201' }));
    await pn.poll();
    assert.strictEqual(pn.seenIds.size, 200, 'seenIds 严格封顶 200 条');
    assert.strictEqual(shown.length, 201);
    assert.strictEqual(pn.seenIds.has('dup-1'), true);
    assert.strictEqual(pn.seenIds.has('p-2'), false, '最久未命中的 p-2 被淘汰');

    // 被淘汰的 p-2 再次出现时重新允许弹出
    cloud.pushPayments(samplePayment({ id: 'p-2' }));
    await pn.poll();
    assert.strictEqual(shown.length, 202);
    assert.strictEqual(pn.seenIds.size, 200);
  });

  await test('登出、换人、登录锁、401/403 立即中止在途请求并清空游标防跨账号串弹', async () => {
    const ft = makeFakeTimers();
    const { FakeNotification, shown } = makeFakeNotification();
    const opened = [];

    let auth = { server: 'https://laicrm.com', token: 'tok-alice', member: 'alice@example.com' };
    let resolveSlowA = null;
    let abortedSignals = 0;
    const calls = [];

    const fetchImpl = (url, opt) => {
      calls.push({ url, token: opt.headers.Authorization, signal: opt.signal });
      opt.signal.addEventListener('abort', () => { abortedSignals += 1; });
      if (calls.length === 1) {
        return Promise.resolve({
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ ok: true, cursor: 'v1:100:a', payments: [] }),
        });
      }
      if (calls.length === 2) {
        // 故意模拟忽略 abort 的慢响应（最严苛的跨账号串弹竞态）
        return new Promise((resolve) => {
          resolveSlowA = () => resolve({
            status: 200,
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({
              ok: true,
              cursor: 'v1:200:a-leak',
              payments: [samplePayment({ id: 'alice-secret-pay', customerName: 'Anna Weber' })],
            }),
          });
        });
      }
      if (calls.length === 3) {
        return Promise.resolve({
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({
            ok: true,
            cursor: 'v1:300:b-init',
            payments: [samplePayment({ id: 'bob-hist', customerName: 'David Miller' })],
          }),
        });
      }
      if (calls.length === 4) {
        return Promise.resolve({
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({
            ok: true,
            cursor: 'v1:301:b-new',
            payments: [samplePayment({ id: 'bob-pay-1', customerName: 'David Miller', url: 'https://laicrm.com/#doc/bob-1' })],
          }),
        });
      }
      return Promise.resolve({ status: 401, headers: { get: () => 'application/json' }, text: async () => '{"ok":false}' });
    };

    const pn = new PaymentNotifier({
      fetchImpl,
      getAuth: () => auth,
      Notification: FakeNotification,
      openExternal: (u) => { opened.push(u); return Promise.resolve(); },
      timers: ft.timers,
    });

    // Alice 启动并完成冷启动水位线
    pn.start();
    await pn.inflight;
    assert.strictEqual(pn.cursor, 'v1:100:a');

    // Alice 发起增量请求（挂起中）
    const slowA = pn.poll();
    assert.strictEqual(calls.length, 2);

    // 此时换人成 Bob：先触发 reset()，再 sync() 激活 Bob
    pn.reset();
    assert.strictEqual(abortedSignals, 1, '换人/登出立即 abort 在途请求');
    assert.strictEqual(pn.cursor, '', '游标立即清空');
    assert.strictEqual(pn.seenIds.size, 0, 'seenIds 立即清空');
    assert.strictEqual(pn.phase, 'idle');

    auth = { server: 'https://laicrm.com', token: 'tok-bob', member: 'bob@example.com' };
    pn.sync();
    await pn.inflight;
    assert.strictEqual(calls.length, 3);
    assert.ok(!calls[2].url.includes('since='), '新员工 Bob 必须重新走冷启动水位线（无 since）');
    assert.strictEqual(pn.cursor, 'v1:300:b-init');
    assert.strictEqual(shown.length, 0, 'Bob 冷启动不弹历史条目');

    // 现在 Alice 的慢响应迟到了：必须被 epoch 严格丢弃，绝不弹给 Bob 也不污染 Bob 游标
    resolveSlowA();
    const slowRes = await slowA;
    assert.strictEqual(slowRes.stale, true);
    assert.strictEqual(shown.length, 0, '前任员工迟到响应绝不串弹');
    assert.strictEqual(pn.cursor, 'v1:300:b-init', '前任员工迟到响应绝不覆写游标');

    // Bob 收到一笔新收款，但尚未点击就登出 -> 残留通知被关闭，即使伪造点击也不会打开外链
    await pn.poll();
    assert.strictEqual(shown.length, 1);
    const bobNotif = shown[0];
    auth = null;
    pn.sync();
    assert.strictEqual(bobNotif.closed, true, '登出清理残留通知引用');
    bobNotif.emit('click');
    assert.deepStrictEqual(opened, [], '登出后点击旧通知绝不打开外链');

    // 401/403 立即停止并清空状态，同一失效令牌调用 sync() 不重启，换新令牌后自动恢复
    auth = { server: 'https://laicrm.com', token: 'tok-expired', member: 'bob@example.com' };
    pn.sync();
    const r401 = await pn.inflight;
    assert.strictEqual(r401.stopped, true);
    assert.strictEqual(pn.phase, 'idle');
    assert.strictEqual(pn.cursor, '');
    assert.strictEqual(ft.tasks.size, 0, '401 后无待执行定时器');

    const callsBefore = calls.length;
    assert.strictEqual(pn.sync(), false, '失效令牌未更换前 sync() 不重复狂刷');
    assert.strictEqual(calls.length, callsBefore);

    // 403 revoked/disabled 立即停机清空；普通业务 403 改用长间隔退避不永久拉黑
    const pn403Revoked = new PaymentNotifier({
      fetchImpl: async () => ({ status: 403, headers: { get: () => 'application/json' }, text: async () => '{"ok":false,"revoked":true}' }),
      getAuth: () => ({ server: 'https://laicrm.com', token: 'tok-revoked', member: 'claire@example.com' }),
      Notification: FakeNotification,
      openExternal: () => Promise.resolve(),
      timers: ft.timers,
    });
    pn403Revoked.start();
    const r403Revoked = await pn403Revoked.inflight;
    assert.strictEqual(r403Revoked.stopped, true);
    assert.strictEqual(pn403Revoked.phase, 'idle');
    assert.strictEqual(pn403Revoked.cursor, '');

    const pn403Biz = new PaymentNotifier({
      fetchImpl: async () => ({ status: 403, headers: { get: () => 'application/json' }, text: async () => '{"ok":false,"error":"forbidden"}' }),
      getAuth: () => ({ server: 'https://laicrm.com', token: 'tok-biz', member: 'claire@example.com' }),
      Notification: FakeNotification,
      openExternal: () => Promise.resolve(),
      timers: ft.timers,
      forbiddenBackoffMs: 600_000,
    });
    pn403Biz.start();
    const r403Biz = await pn403Biz.inflight;
    assert.strictEqual(r403Biz.backoffMs, 600_000, '普通业务 403 改用长间隔退避');
    assert.strictEqual(pn403Biz.rejectedSessionKey, '', '普通业务 403 不永久拉黑会话');
    pn403Biz.stop();

    // stop()（退出应用）后永不重启
    pn.stop();
    auth = { server: 'https://laicrm.com', token: 'tok-new', member: 'bob@example.com' };
    assert.strictEqual(pn.sync(), false, 'stop() 后 sync() 不再启动');
  });

  await test('老服务端与异常完全静默：404/426/429（Retry-After 夹紧与指数退避）/500/超时/断网/坏 JSON', async () => {
    const cloud = fakeCloud();
    const ft = makeFakeTimers();
    const { FakeNotification, shown } = makeFakeNotification();
    let nowMs = 1_700_000_000_000;
    let upgradeHits = 0;

    // 验证 Retry-After 夹紧规则
    assert.strictEqual(parseRetryAfterMs('10', nowMs, 45_000, 300_000), 45_000, '低于 45s 夹紧到 45s');
    assert.strictEqual(parseRetryAfterMs('120', nowMs, 45_000, 300_000), 120_000, '120s 生效');
    assert.strictEqual(parseRetryAfterMs('999', nowMs, 45_000, 300_000), 300_000, '超过 5 分钟夹紧到 5 分钟');
    assert.strictEqual(parseRetryAfterMs('invalid', nowMs, 45_000, 300_000), 0);

    const pn = new PaymentNotifier({
      fetchImpl: (u, o) => cloud.session.fetch(u, o),
      getAuth: () => ({ ...cloud.login(), member: 'sales@example.com' }),
      Notification: FakeNotification,
      openExternal: () => Promise.resolve(),
      now: () => nowMs,
      timers: ft.timers,
      onUpgradeRequired: () => { upgradeHits += 1; },
    });

    // 冷启动成功
    pn.start();
    await pn.inflight;
    assert.strictEqual(pn.phase, 'watching');

    cloud.next(
      { status: 404, error: 'not_found' },
      { status: 426, error: 'old_version' },
      { status: 429, headers: { 'Retry-After': '120' } },
      { status: 429 },
      { status: 429 },
      { status: 429 },
      { ok: true },
      { status: 500, error: 'boom' },
      'net',
      { status: 200, body: '{bad-json' },
      { status: 200, body: { ok: false, cursor: 'v1:bad' } },
      'hang',
    );

    // 404
    ft.fireNext();
    const r404 = await pn.inflight;
    assert.strictEqual(r404.status, 404);
    assert.deepStrictEqual(ft.delays(), [45_000]);

    // 426：联动 onUpgradeRequired 通知强更
    ft.fireNext();
    const r426 = await pn.inflight;
    assert.strictEqual(r426.status, 426);
    assert.strictEqual(upgradeHits, 1);
    assert.deepStrictEqual(ft.delays(), [45_000]);

    // 429 带 Retry-After: 120 -> 120s
    ft.fireNext();
    const r429a = await pn.inflight;
    assert.strictEqual(r429a.backoffMs, 120_000);
    assert.deepStrictEqual(ft.delays(), [120_000]);

    // 429 无 Retry-After -> 指数退避（第 2 次 429：45s * 4 = 180s；第 3 次：封顶 300s；第 4 次：仍封顶 300s）
    ft.fireNext();
    const r429b = await pn.inflight;
    assert.strictEqual(r429b.backoffMs, 180_000);

    ft.fireNext();
    const r429c = await pn.inflight;
    assert.strictEqual(r429c.backoffMs, 300_000);

    ft.fireNext();
    const r429d = await pn.inflight;
    assert.strictEqual(r429d.backoffMs, 300_000);

    // 恢复 200 -> 退避清零，回到 45s
    ft.fireNext();
    const rOk = await pn.inflight;
    assert.strictEqual(rOk.ok, true);
    assert.strictEqual(pn.backoffMs, 0);
    assert.strictEqual(pn.rateHits, 0);
    assert.deepStrictEqual(ft.delays(), [45_000]);

    // 500 / 断网 / 坏 JSON / ok:false
    for (let i = 0; i < 4; i += 1) {
      ft.fireNext();
      const res = await pn.inflight;
      assert.strictEqual(res.ok, false);
      assert.deepStrictEqual(ft.delays(), [45_000]);
    }

    // 超时（hang -> 触发 15s 请求超时定时器 -> abort -> 静默并排 45s 后重试）
    ft.fireNext();
    const hangPromise = pn.inflight;
    assert.deepStrictEqual(ft.delays(), [REQUEST_TIMEOUT_MS], '在途请求挂载 15s 超时定时器');
    ft.fireNext(); // 触发 timeoutMs abort
    const rTimeout = await hangPromise;
    assert.strictEqual(rTimeout.network, true);
    assert.deepStrictEqual(ft.delays(), [45_000]);

    assert.strictEqual(shown.length, 0);
    assert.strictEqual(upgradeHits, 1);
  });

  await test('Notification.isSupported() 为 false 时安全降级不崩溃', async () => {
    const cloud = fakeCloud();
    const ft = makeFakeTimers();
    const { FakeNotification, shown } = makeFakeNotification({ supported: false });
    const pn = new PaymentNotifier({
      fetchImpl: (u, o) => cloud.session.fetch(u, o),
      getAuth: () => ({ ...cloud.login(), member: 'sales@example.com' }),
      Notification: FakeNotification,
      openExternal: () => Promise.resolve(),
      timers: ft.timers,
    });
    pn.start();
    await pn.inflight;
    cloud.pushPayments(samplePayment({ id: 'unsupported-1' }));
    const r = await pn.poll();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.notified, 0);
    assert.strictEqual(shown.length, 0);
  });

  await test('src/main.js 生命周期接线与静默隔离检查', async () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const modSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'payment-notify.js'), 'utf8');

    // payment-notify.js 绝不含中点，且通过回调联动 onAuthFailure / onUpgradeRequired
    assert.ok(!/[\u00B7\u30FB\uFF65\u2027\u22C5\u2219]/.test(modSrc), 'payment-notify.js 不含中点');

    // main.js 接线断言
    assert.ok(mainSrc.includes("require('./payment-notify')"), 'main.js 引入 payment-notify');
    assert.ok(/paymentNotify = new PaymentNotifier\(\{/.test(mainSrc), 'setupTeam 创建 PaymentNotifier');
    assert.ok(/fetchImpl:\s*cloudNet\.fetch/.test(mainSrc.slice(mainSrc.indexOf('paymentNotify = new PaymentNotifier'))), '复用 cloudNet.fetch');
    assert.ok(/if \(quitting \|\| !team \|\| !team\.enrolled\(\) \|\| loginLocked\(\)\) return null/.test(mainSrc), 'getAuth 严格门控退出/未登录/停用/登录锁');

    const lockFn = mainSrc.slice(mainSrc.indexOf('async function checkLoginLock()'), mainSrc.indexOf('function onUpgradeRequired()'));
    assert.ok(lockFn.includes('paymentNotify?.reset()'), '登录锁定时立即重置收款通知');
    assert.ok(lockFn.includes('paymentNotify?.sync()'), '登录解锁时同步启动收款通知');

    const logoutFn = mainSrc.slice(mainSrc.indexOf("handleShell('team:logout'"), mainSrc.indexOf("onShell('team:later'"));
    assert.ok(logoutFn.indexOf('paymentNotify?.reset()') > 0 && logoutFn.indexOf('paymentNotify?.reset()') < logoutFn.indexOf('team.logout()'), 'team:logout 先立即重置再登出');

    const loginFn = mainSrc.slice(mainSrc.indexOf("handleShell('team:login'"), mainSrc.indexOf("handleShell('team:logout'"));
    assert.ok(loginFn.includes('paymentNotify?.sync()'), 'team:login 成功后同步启动收款通知');

    const setupTeamFn = mainSrc.slice(mainSrc.indexOf('function setupTeam()'), mainSrc.indexOf('const SHELL_STALL_MS'));
    assert.ok(/personChanged:\s*\(\)\s*=>\s*\{[^}]*paymentNotify\?\.reset\(\)/.test(setupTeamFn), 'personChanged 立即重置收款通知');
    assert.ok(setupTeamFn.includes('paymentNotify?.sync()'), 'team hooks.refresh 同步收款通知状态');

    const beforeQuit = mainSrc.slice(mainSrc.indexOf("app.on('before-quit'"));
    assert.ok(beforeQuit.includes('paymentNotify?.stop()'), 'before-quit 停止收款通知');
    const sessionEnd = mainSrc.slice(mainSrc.indexOf("win.on('session-end'"), mainSrc.indexOf("win.on('close'"));
    assert.ok(sessionEnd.includes('paymentNotify?.stop()'), 'session-end 停止收款通知');
  });

  console.log(`全部通过（${passed} 项）`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
