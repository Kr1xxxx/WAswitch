// 手动「稍后跟进」（#41 / C2）行为自检。用法：node scripts/check-manual-followup.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomic } = require('../src/atomic');
const unrepliedMod = require('../src/unreplied');

const {
  Unreplied,
  createManualFollowupController,
  manualPresetTimes,
  peerNextMorningMs,
  isPeerNight,
} = unrepliedMod;

assert.strictEqual(typeof createManualFollowupController, 'function', '应导出 createManualFollowupController');
assert.strictEqual(typeof manualPresetTimes, 'function', '应导出 manualPresetTimes');
assert.strictEqual(typeof peerNextMorningMs, 'function', '应导出 peerNextMorningMs');
assert.strictEqual(typeof isPeerNight, 'function', '应导出 isPeerNight');

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;

function zonedParts(ms, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) {
    if (type !== 'literal') p[type] = Number(value);
  }
  if (p.hour === 24) p.hour = 0;
  return p;
}

(async () => {
  // =========================================================================
  // 1) 四种时间计算：今天下午（未过/已过/跨午夜）、明天、下周一（周一~周日全覆盖）、
  //    客户深夜 IANA 时区精确换算（含 23:00 跨日、02:30 同日、夏令时春跳/秋回、闰年/年末、非法时区）
  // =========================================================================
  {
    // 1a) 上午 10:15 -> 今天下午 14:00
    const morning = new Date(2026, 4, 13, 10, 15, 0, 0).getTime(); // 2026-05-13 周三 10:15
    const opts1 = manualPresetTimes(morning);
    assert.deepStrictEqual(opts1.map((o) => o.id), ['afternoon', 'tomorrow', 'next_monday'], '无客户时区时提供 3 项');
    assert.strictEqual(opts1[0].remindAt, new Date(2026, 4, 13, 14, 0, 0, 0).getTime(), '未过 14:00 -> 今天 14:00');
    assert.strictEqual(opts1[1].remindAt, new Date(2026, 4, 14, 9, 0, 0, 0).getTime(), '明天 09:00');
    assert.strictEqual(opts1[2].remindAt, new Date(2026, 4, 18, 9, 0, 0, 0).getTime(), '周三的下周一 = +5 天 09:00');
    for (const o of opts1) {
      assert(!/[\u00b7\u2022]/.test(o.label), `文案不能含中点：${o.label}`);
      assert(!/[\u00b7\u2022]/.test(o.what), `what 不能含中点：${o.what}`);
    }

    // 1b) 已过 14:00（14:30）-> 顺延 2 小时后（16:30），且文案明确标清
    const after14 = new Date(2026, 4, 13, 14, 30, 0, 0).getTime();
    const opts2 = manualPresetTimes(after14);
    assert.strictEqual(opts2[0].remindAt, new Date(2026, 4, 13, 16, 30, 0, 0).getTime(), '已过 14:00 顺延 2 小时');
    assert(opts2[0].label.includes('2 小时后') && opts2[0].label.includes('16:30'), `已过 14:00 文案应标清：${opts2[0].label}`);

    // 1c) 跨午夜（23:15）-> 2 小时后落在次日 01:15，且文案明确标「明天」
    const lateLocal = new Date(2026, 4, 13, 23, 15, 0, 0).getTime();
    const opts3 = manualPresetTimes(lateLocal);
    assert.strictEqual(opts3[0].remindAt, new Date(2026, 4, 14, 1, 15, 0, 0).getTime(), '23:15 顺延 2 小时跨午夜到次日 01:15');
    assert(opts3[0].label.includes('明天') && opts3[0].label.includes('01:15'), `跨午夜应标明天：${opts3[0].label}`);

    // 1d) 下周一覆盖周一到周日全部 7 天 + 年末跨年
    // 2026-05-11 是周一，2026-05-17 是周日
    const expectedNextMon = [
      [11, 18], // 周一 -> +7 下周一
      [12, 18], // 周二 -> +6
      [13, 18], // 周三 -> +5
      [14, 18], // 周四 -> +4
      [15, 18], // 周五 -> +3
      [16, 18], // 周六 -> +2
      [17, 18], // 周日 -> +1 次日周一
    ];
    for (const [day, wantMon] of expectedNextMon) {
      const t = new Date(2026, 4, day, 10, 0, 0, 0).getTime();
      const nm = manualPresetTimes(t).find((o) => o.id === 'next_monday');
      assert.strictEqual(nm.remindAt, new Date(2026, 4, wantMon, 9, 0, 0, 0).getTime(), `5/${day} 的下周一应为 5/${wantMon} 09:00`);
    }
    // 2026-12-31（周四）-> 明天是 2027-01-01 09:00，下周一是 2027-01-04 09:00
    const nye = new Date(2026, 11, 31, 10, 0, 0, 0).getTime();
    const nyeOpts = manualPresetTimes(nye);
    assert.strictEqual(nyeOpts[1].remindAt, new Date(2027, 0, 1, 9, 0, 0, 0).getTime(), '年末明天应跨年到 2027-01-01 09:00');
    assert.strictEqual(nyeOpts[2].remindAt, new Date(2027, 0, 4, 9, 0, 0, 0).getTime(), '年末下周一应跨年到 2027-01-04 09:00');

    // 1e) 客户深夜 IANA 时区精确换算（含 DST 春跳 2026-03-08 与秋回 2026-11-01）
    // 美东春跳前夜：2026-03-07 23:00 EST = 2026-03-08T04:00:00Z
    // 美东 2026-03-08 02:00 跳到 03:00 EDT（UTC-4），所以客户明早 09:00 = 2026-03-08T13:00:00Z（间隔 9 小时而非 10 小时）
    const nySpringEve = Date.UTC(2026, 2, 8, 4, 0, 0);
    assert.strictEqual(isPeerNight('America/New_York', nySpringEve).night, true, '纽约 23:00 属深夜');
    const nySpringOpts = manualPresetTimes(nySpringEve, { peerTz: 'America/New_York' });
    assert.deepStrictEqual(nySpringOpts.map((o) => o.id), ['afternoon', 'tomorrow', 'next_monday', 'peer_morning'], '客户深夜提供第 4 项');
    const nySpringTarget = nySpringOpts[3].remindAt;
    assert.strictEqual(nySpringTarget, Date.UTC(2026, 2, 8, 13, 0, 0), 'DST 春跳：纽约明早 9 点应为 UTC 13:00（精确 9 小时后）');
    assert.deepStrictEqual(zonedParts(nySpringTarget, 'America/New_York'), { year: 2026, month: 3, day: 8, hour: 9, minute: 0 });

    // 美东秋回前夜：2026-10-31 23:00 EDT = 2026-11-01T03:00:00Z
    // 美东 2026-11-01 02:00 回拨到 01:00 EST（UTC-5），所以客户明早 09:00 = 2026-11-01T14:00:00Z（间隔 11 小时而非 10 小时）
    const nyFallEve = Date.UTC(2026, 10, 1, 3, 0, 0);
    const nyFallTarget = peerNextMorningMs('America/New_York', nyFallEve);
    assert.strictEqual(nyFallTarget, Date.UTC(2026, 10, 1, 14, 0, 0), 'DST 秋回：纽约明早 9 点应为 UTC 14:00（精确 11 小时后）');
    assert.deepStrictEqual(zonedParts(nyFallTarget, 'America/New_York'), { year: 2026, month: 11, day: 1, hour: 9, minute: 0 });

    // 客户凌晨 02:30（同日 09:00，不能多加一天变成 30.5 小时后）
    // 2026-06-10 02:30 EDT = 2026-06-10T06:30:00Z -> 2026-06-10 09:00 EDT = 2026-06-10T13:00:00Z
    const nyEarlyMorning = Date.UTC(2026, 5, 10, 6, 30, 0);
    assert.strictEqual(isPeerNight('America/New_York', nyEarlyMorning).night, true, '纽约 02:30 属深夜');
    assert.strictEqual(peerNextMorningMs('America/New_York', nyEarlyMorning), Date.UTC(2026, 5, 10, 13, 0, 0), '客户凌晨 02:30 应换算为当日 09:00');

    // 欧洲年末跨年 2026-12-31 23:15 CET (UTC+1) = 2026-12-31T22:15:00Z -> 2027-01-01 09:00 CET = 2027-01-01T08:00:00Z
    const berlinNye = Date.UTC(2026, 11, 31, 22, 15, 0);
    assert.strictEqual(peerNextMorningMs('Europe/Berlin', berlinNye), Date.UTC(2027, 0, 1, 8, 0, 0), '柏林年末 23:15 应跨年换算为 2027-01-01 09:00 CET');

    // 客户白天（14:00）不提供第 4 项
    const nyDaytime = Date.UTC(2026, 5, 10, 18, 0, 0); // 14:00 EDT
    assert.strictEqual(isPeerNight('America/New_York', nyDaytime).night, false);
    assert.strictEqual(manualPresetTimes(nyDaytime, { peerTz: 'America/New_York' }).length, 3, '客户白天不显示第 4 项');

    // 非法 IANA 时区安全降级，不抛错
    assert.strictEqual(isPeerNight('Invalid/Zone', nySpringEve).ok, false);
    assert.strictEqual(peerNextMorningMs('Invalid/Zone', nySpringEve), null);
    assert.strictEqual(manualPresetTimes(nySpringEve, { peerTz: 'Invalid/Zone' }).length, 3);
  }

  // =========================================================================
  // 2) 我方回复绝不误删 manual + keep 项（网页号 ingestWeb、轻量号 ingestLite、AI setTodo）
  // =========================================================================
  {
    let now = Date.UTC(2026, 10, 18, 10, 0, 0);
    let saved = null;
    const u = new Unreplied({ now: () => now, save: (d) => { saved = d; } });

    const remindAt = now + 4 * H;
    const entry = u.setManual('a1', 'Emma Wilson', { name: 'Emma Wilson', digits: '447700900123' }, { remindAt, what: '今天下午跟进', member: 'alice@example.com' });
    assert.strictEqual(entry.manual, true);
    assert.strictEqual(entry.keep, true);
    assert.strictEqual(entry.member, 'alice@example.com');
    assert.strictEqual(entry.remindAt, remindAt);
    assert(saved && saved.todos && saved.todos.a1['Emma Wilson'].manual === true);

    // 5 分钟后我们在网页号发了回复（out: true）：绝不能删或自动挪去已完成
    now += 5 * MIN;
    u.ingestWeb('a1', [{ name: 'Emma Wilson', out: true, age: 0, time: '10:05', unread: 0, is_group: false, muted: false }], { atTop: true });
    const afterWebReply = u.getTodo('a1', 'Emma Wilson');
    assert(afterWebReply && afterWebReply.manual === true && afterWebReply.keep === true && !afterWebReply.done, '网页号我方回复绝不能误删手动稍后跟进');

    // 轻量号同样标记并回复：绝不能误删
    const jid = '4915112345678@s.whatsapp.net';
    u.setManual('l1', jid, { name: 'Lukas Weber', jid }, { remindAt, what: '今天下午跟进', member: 'alice@example.com' });
    now += 5 * MIN;
    u.ingestLite('l1', [{ jid, name: 'Lukas Weber', group: false, me: true, ts: Math.floor(now / 1000) }]);
    const afterLiteReply = u.getTodo('l1', jid);
    assert(afterLiteReply && afterLiteReply.manual === true && afterLiteReply.keep === true && !afterLiteReply.done, '轻量号我方回复绝不能误删手动稍后跟进');

    // 后台 AI 待跟进分析返回 todo:false 或新 todo：绝不能覆盖进行中的手动稍后跟进
    assert.strictEqual(u.setTodo('a1', 'Emma Wilson', { name: 'Emma Wilson' }, { todo: false }, { sig: 'ai-sig-1', lastAt: now }), false);
    assert.strictEqual(u.getTodo('a1', 'Emma Wilson').manual, true, 'AI todo:false 不能覆盖手动项');
    assert.strictEqual(u.setTodo('a1', 'Emma Wilson', { name: 'Emma Wilson' }, { todo: true, what: 'AI写的', when: 'soon' }, { sig: 'ai-sig-2', lastAt: now }), false);
    assert.strictEqual(u.getTodo('a1', 'Emma Wilson').what, '今天下午跟进', 'AI todo:true 不能覆盖手动项');
  }

  // =========================================================================
  // 3) 同对话重复设置覆盖去重（含双向控制字符归一化）
  // =========================================================================
  {
    let now = Date.UTC(2026, 10, 18, 10, 0, 0);
    const u = new Unreplied({ now: () => now });
    const t1 = now + 2 * H;
    const t2 = now + 24 * H;
    u.setManual('a1', '\u200e+49 151 2345678\u200f', { name: '+49 151 2345678' }, { remindAt: t1, what: '今天下午跟进', member: 'alice@example.com' });
    u.setManual('a1', '+49 151 2345678', { name: '+49 151 2345678', digits: '491512345678' }, { remindAt: t2, what: '明天跟进', member: 'alice@example.com' });
    assert.strictEqual(u.todos.get('a1').size, 1, '同对话重复设置必须覆盖去重，绝不产生重复行');
    const cur = u.getTodo('a1', '+49 151 2345678');
    assert.strictEqual(cur.remindAt, t2);
    assert.strictEqual(cur.due, t2);
    assert.strictEqual(cur.what, '明天跟进');
    assert.strictEqual(cur.digits, '491512345678');

    // 到期后列表中只出现 1 行
    now = t2 + MIN;
    const list = u.list(null, 'alice@example.com');
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].manual, true);
    assert.strictEqual(list[0].remindAt, t2);
  }

  // =========================================================================
  // 4) 未到期不打扰、到期醒目展现、一键取消/完成（绝不误伤自动检测的真实未回复项）
  // =========================================================================
  {
    let now = Date.UTC(2026, 10, 18, 10, 0, 0);
    const u = new Unreplied({ now: () => now });
    const dueAt = now + 3 * H;

    // 4a) 纯手动项：未到期不入 list（不刷侧栏角标）
    u.setManual('a1', 'Sophie Martin', { name: 'Sophie Martin' }, { remindAt: dueAt, what: '今天下午跟进', member: 'alice@example.com' });
    assert.deepStrictEqual(u.list(null, 'alice@example.com'), [], '未到 remindAt 不得进入待回复列表');

    // 4b) 临到期前 1ms 仍不入 list；到期即入 list
    now = dueAt - 1;
    assert.deepStrictEqual(u.list(null, 'alice@example.com'), [], '差 1ms 未到期仍不打扰');
    now = dueAt;
    let list = u.list(null, 'alice@example.com');
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].kind, 'todo');
    assert.strictEqual(list[0].manual, true);
    assert.strictEqual(list[0].remindAt, dueAt);
    assert.strictEqual(list[0].what, '今天下午跟进');

    // 4c) 点「完成」进 doneList；点绿勾「放回」后仍保留 manual + keep，回复不误删
    assert(u.done('a1', 'Sophie Martin'));
    assert.strictEqual(u.list(null, 'alice@example.com').length, 0);
    assert.strictEqual(u.doneList(null, 'alice@example.com').length, 1);
    assert.strictEqual(u.restore('a1', 'Sophie Martin', 'todo'), true);
    assert.strictEqual(u.getTodo('a1', 'Sophie Martin').keep, true, '放回的手动项必须保留 keep');
    now += 2 * MIN;
    u.ingestWeb('a1', [{ name: 'Sophie Martin', out: true, age: 0, time: '13:02', unread: 0, is_group: false, muted: false }], { atTop: true });
    assert.strictEqual(u.list(null, 'alice@example.com').length, 1, '放回后我方回复仍不误删手动项');

    // 4d) 与自动检测的真实未回复共存时：取消手动跟进绝不误伤真实未回复项
    const feedRow = (age) => [
      { name: 'Clara Rossi', out: false, age, time: '09:00', unread: 1, is_group: false, muted: false, last: 'Can you send the invoice?' },
      { name: 'Replied 1', out: true, age: 1, time: '13:01', unread: 0, is_group: false, muted: false },
      { name: 'Replied 2', out: true, age: 2, time: '13:00', unread: 0, is_group: false, muted: false },
    ];
    u.ingestWeb('a1', feedRow(240), { atTop: false });
    now += MIN;
    u.ingestWeb('a1', feedRow(241), { atTop: false });
    u.setManual('a1', 'Clara Rossi', { name: 'Clara Rossi' }, { remindAt: now, what: '稍后跟进', member: 'alice@example.com' });
    list = u.list(null, 'alice@example.com');
    const claraMerged = list.find((r) => r.name === 'Clara Rossi');
    assert(claraMerged && claraMerged.kind === 'reply' && claraMerged.manual === true && claraMerged.last === 'Can you send the invoice?', '共存时合并为一行并带 manual 标记');

    // 取消手动跟进：手动项消失，自动检测的真实未回复项完好无损
    assert(u.cancelManual('a1', 'Clara Rossi'));
    list = u.list(null, 'alice@example.com');
    const claraAfter = list.find((r) => r.name === 'Clara Rossi');
    assert(claraAfter && claraAfter.kind === 'reply' && !claraAfter.manual && claraAfter.last === 'Can you send the invoice?', '取消手动跟进不得误伤自动未回复项');

    // cancelManual 对非手动 AI todo 也不误删
    u.setTodo('a1', 'Paul Klein', { name: 'Paul Klein' }, { todo: true, what: '发报价', when: 'soon' }, { sig: 'ai-99', lastAt: now - 40 * MIN });
    assert.strictEqual(u.cancelManual('a1', 'Paul Klein'), null, 'cancelManual 不得删除 AI 自动待跟进');
    assert(u.getTodo('a1', 'Paul Klein'), 'AI 自动待跟进仍存在');
  }

  // =========================================================================
  // 5) 换人 / 退登 / 令牌失效 / 停用账号 / 删除账号 隐私隔离 + 锁屏 IPC 拦截
  // =========================================================================
  {
    let now = Date.UTC(2026, 10, 18, 10, 0, 0);
    let locked = false;
    let member = 'alice@example.com';
    let flushCount = 0;
    let pushCount = 0;
    let activeChat = { key: 'Emma Wilson', name: 'Emma Wilson', digits: '447700900123', jid: '', zone: { tz: 'America/New_York', place: 'New York', approx: false } };
    const accs = new Map([['a1', { id: 'a1', mode: 'web' }], ['a2', { id: 'a2', mode: 'web' }]]);
    const store = new Unreplied({ now: () => now });

    const ctrl = createManualFollowupController({
      store: () => store,
      now: () => now,
      locked: () => locked,
      findAcc: (id) => accs.get(id) || null,
      currentMember: () => member,
      resolveChat: async () => activeChat,
      flushNow: () => { flushCount += 1; },
      onChanged: () => { pushCount += 1; },
    });

    // 5a) 纽约此刻 05:00 EST（Date.UTC(2026,10,18,10,0) = 10:00Z = 05:00 EST -> 清晨/深夜）-> 返回 4 项
    const o1 = await ctrl.options('a1');
    assert.strictEqual(o1.ok, true);
    assert.strictEqual(o1.available, true);
    assert.strictEqual(o1.options.length, 4, '纽约 05:00 属休息时段，返回 4 项');

    const s1 = await ctrl.set('a1', 'peer_morning');
    assert.strictEqual(s1.ok, true);
    assert.strictEqual(s1.item.manual, true);
    assert.strictEqual(s1.item.keep, true);
    assert.strictEqual(s1.item.member, 'alice@example.com');
    assert.strictEqual(s1.item.remindAt, Date.UTC(2026, 10, 18, 14, 0, 0), '纽约 09:00 EST = UTC 14:00');
    assert.strictEqual(pushCount, 1);

    // 5b) 锁屏态 uiPrivacyLocked()：读/写/取消全部返回 { ok: false } 且不动存储
    locked = true;
    assert.deepStrictEqual(await ctrl.options('a1'), { ok: false }, '锁屏读取必须返回 { ok: false }');
    assert.deepStrictEqual(await ctrl.set('a1', 'tomorrow'), { ok: false }, '锁屏写入必须返回 { ok: false }');
    assert.deepStrictEqual(ctrl.cancel('a1', 'Emma Wilson'), { ok: false }, '锁屏取消必须返回 { ok: false }');
    assert.deepStrictEqual(await ctrl.menuItems('a1'), [], '锁屏菜单不展示稍后跟进');
    assert.strictEqual(store.getTodo('a1', 'Emma Wilson').remindAt, Date.UTC(2026, 10, 18, 14, 0, 0), '锁屏拒绝后存储未被篡改');
    locked = false;

    // 5c) 未打开具体对话时：options.available=false，set 返回 { ok: false }，菜单项为禁用
    const savedChat = activeChat;
    activeChat = null;
    const noChatOpts = await ctrl.options('a1');
    assert.deepStrictEqual(noChatOpts, { ok: true, available: false, options: [] });
    const noChatSet = await ctrl.set('a1', 'tomorrow');
    assert.strictEqual(noChatSet.ok, false);
    const disabledMenu = await ctrl.menuItems('a1');
    assert.strictEqual(disabledMenu.length, 1);
    assert.strictEqual(disabledMenu[0].enabled, false);
    activeChat = savedChat;

    // 5d) 同事 B（bob）视角：列表绝不可见 alice 的手动项
    now = Date.UTC(2026, 10, 18, 15, 0, 0);
    assert.strictEqual(store.list(null, 'alice@example.com').length, 1);
    assert.strictEqual(store.list(null, 'bob@example.com').length, 0, '换同事视角绝不可见前同事手动项');
    assert.strictEqual(store.list(null, '').length, 0, '未登录视角绝不可见团队成员手动项');

    // 5e) onTokenGone / team:logout 清理全部带 member 的手动项（保留无 member 的个人本地项）
    store.setManual('a2', 'Personal Chat', { name: 'Personal Chat' }, { remindAt: now, what: '稍后跟进', member: '' });
    const f0 = flushCount;
    ctrl.onTokenGone();
    assert.strictEqual(store.getTodo('a1', 'Emma Wilson'), null, 'onTokenGone 必须清理带 member 的手动项');
    assert(store.getTodo('a2', 'Personal Chat'), '无 member 本地项不受 tokenGone 影响');
    assert(flushCount > f0, 'onTokenGone 必须立即刷盘');

    // team:logout 同样清理带 member 的手动项
    store.setManual('a1', 'Emma Wilson', { name: 'Emma Wilson' }, { remindAt: now, what: '稍后跟进', member: 'alice@example.com' });
    ctrl.onLogout();
    assert.strictEqual(store.getTodo('a1', 'Emma Wilson'), null, 'team:logout 必须清理带 member 的手动项');

    // 5f) personChanged 清理全部旧成员手动项（即便在 team.state.email 尚未切新之前触发）
    store.setManual('a1', 'Emma Wilson', { name: 'Emma Wilson' }, { remindAt: now, what: '稍后跟进', member: 'alice@example.com' });
    store.setManual('a2', 'Legacy Chat', { name: 'Legacy Chat' }, { remindAt: now, what: '稍后跟进', member: '' });
    ctrl.onPersonChanged();
    assert.strictEqual(store.getTodo('a1', 'Emma Wilson'), null, 'personChanged 必须清掉前任手动项');
    assert.strictEqual(store.getTodo('a2', 'Legacy Chat'), null, 'personChanged 必须清掉前任遗留手动项');

    // 5g) onLogin(bob) 兜底清理任何 member !== bob 的项，保留 bob 自己的项
    store.setManual('a1', 'Alice Leftover', { name: 'Alice Leftover' }, { remindAt: now, what: '稍后跟进', member: 'alice@example.com' });
    store.setManual('a1', 'Bob Mine', { name: 'Bob Mine' }, { remindAt: now, what: '稍后跟进', member: 'bob@example.com' });
    member = 'bob@example.com';
    ctrl.onLogin();
    assert.strictEqual(store.getTodo('a1', 'Alice Leftover'), null);
    assert(store.getTodo('a1', 'Bob Mine'));

    // 5h) parkAccount 只清该账号手动项，不伤同号自动待回复；removeAccount 清整个账号
    store.acc('a1').set('Auto Reply', { name: 'Auto Reply', since: now - 2 * H, hits: 2, sig: '13:00', unread: 1, dismissed: false });
    ctrl.onParkAccount('a1');
    assert.strictEqual(store.getTodo('a1', 'Bob Mine'), null, 'parkAccount 必须清理该账号关联的手动项');
    assert(store.get('a1', 'Auto Reply'), 'parkAccount 清理手动项时不误删非手动待回复缓存');
    store.setManual('a2', 'Remove Me', { name: 'Remove Me' }, { remindAt: now, what: '稍后跟进', member: 'bob@example.com' });
    store.drop('a2');
    assert.strictEqual(store.getTodo('a2', 'Remove Me'), null, 'removeAccount (drop) 清理该账号关联的手动项');
  }

  // =========================================================================
  // 6) 原子持久化与重启恢复（writeJsonAtomic -> 重载 Unreplied）
  // =========================================================================
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-manual-followup-'));
    const file = path.join(dir, 'unreplied.json');
    try {
      const now = Date.UTC(2026, 10, 18, 10, 0, 0);
      const remindAt = now + 3 * H;
      const u1 = new Unreplied({
        now: () => now,
        save: (data) => writeJsonAtomic(file, data),
      });
      u1.setManual('a1', 'Lukas Müller', { name: 'Lukas Müller', digits: '4915112345678' }, { remindAt, what: '今天下午跟进', member: 'alice@example.com' });
      assert(fs.existsSync(file), '应原子写出 unreplied.json');

      // 模拟重启恢复
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const u2 = new Unreplied({ now: () => remindAt, load: () => raw });
      const loaded = u2.getTodo('a1', 'Lukas Müller');
      assert(loaded, '重启后手动稍后跟进应完整恢复');
      assert.strictEqual(loaded.manual, true);
      assert.strictEqual(loaded.keep, true);
      assert.strictEqual(loaded.member, 'alice@example.com');
      assert.strictEqual(loaded.remindAt, remindAt);
      assert.strictEqual(loaded.due, remindAt);
      assert.strictEqual(loaded.digits, '4915112345678');
      assert.strictEqual(u2.list(null, 'alice@example.com').length, 1);
      assert.strictEqual(u2.list(null, 'other@example.com').length, 0);

      // 损坏的手动项（缺 remindAt/due）安全丢弃不崩溃
      const bad = new Unreplied({
        now: () => now,
        load: () => ({ v: 1, accounts: {}, todos: { a1: { Broken: { name: 'Broken', sig: 'manual', at: now, manual: true } } } }),
      });
      assert.strictEqual(bad.getTodo('a1', 'Broken'), null, '缺 remindAt 的损坏手动项应安全丢弃');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // =========================================================================
  // 7) 源码接线断言（确保 main.js / preload.js / shell.js 完整接线无遗漏）
  // =========================================================================
  {
    const root = path.join(__dirname, '..');
    const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(root, 'src', 'shell', 'preload.js'), 'utf8');
    const shellSrc = fs.readFileSync(path.join(root, 'src', 'shell', 'shell.js'), 'utf8');

    for (const ch of ['unreplied:manual-options', 'unreplied:manual-set', 'unreplied:manual-cancel']) {
      assert(mainSrc.includes(`handleShell('${ch}'`), `main.js 必须通过 handleShell 注册 ${ch}（自动校验 e.sender === shellView.webContents）`);
      assert(preloadSrc.includes(`'${ch}'`), `preload.js 必须桥接 ${ch}`);
    }
    assert(mainSrc.includes('createManualFollowupController'), 'main.js 必须接入 createManualFollowupController');
    assert(/personChanged:\s*\(\)\s*=>\s*\{[\s\S]{0,600}manualFollowup\.onPersonChanged\(\)/.test(mainSrc), 'personChanged 必须清理手动稍后跟进');
    assert(/onTokenGone:\s*\(\)\s*=>\s*\{[\s\S]{0,600}manualFollowup\.onTokenGone\(\)/.test(mainSrc), 'onTokenGone 必须清理手动稍后跟进');
    assert(/handleShell\('team:logout'[\s\S]{0,800}manualFollowup\.onLogout\(\)/.test(mainSrc), 'team:logout 必须清理手动稍后跟进');
    assert(/function parkAccount\(acc\)\s*\{[\s\S]{0,900}manualFollowup\.onParkAccount\(acc\.id\)/.test(mainSrc), 'parkAccount 必须清理该号手动稍后跟进');
    assert(shellSrc.includes('unrepliedManualCancel'), 'shell.js 必须接入一键取消手动跟进');
    assert(shellSrc.includes('ur-cancel-btn'), 'shell.js 待回复列表必须渲染手动跟进取消按钮');
  }

  console.log('check-manual-followup: ok');
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
