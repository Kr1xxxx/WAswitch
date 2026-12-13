// 侧栏账号名下面那一行（src/shell/acc-sub.js）：号码只写尾号，问题、扫码、IP 提示照旧，锁着时为空。
// 用法：node scripts/check-acc-sub.js
const assert = require('assert');
const { phoneTail, qrState, accountSub } = require('../src/shell/acc-sub.js');

// 尾号：号码里数字的最后 4 位，空格、加号、横线、括号都不算
assert.strictEqual(phoneTail('+49 151 2345 6789'), '尾号 6789');
assert.strictEqual(phoneTail('+44 7700 900123'), '尾号 0123');
assert.strictEqual(phoneTail('+1 (415) 555-0147'), '尾号 0147');
assert.strictEqual(phoneTail('4915123456789'), '尾号 6789');
assert.strictEqual(phoneTail('6789'), '尾号 6789');
// 数字不到 4 位：原样显示，不硬凑
assert.strictEqual(phoneTail('123'), '123');
assert.strictEqual(phoneTail('+1 23'), '+1 23');
assert.strictEqual(phoneTail(''), '');
assert.strictEqual(phoneTail(undefined), '');

const ok = { name: 'Emma', phone: '+49 151 2345 6789', everLoggedIn: true };
assert.strictEqual(accountSub(ok, false), '尾号 6789');
assert.strictEqual(accountSub({ ...ok, phone: '' }, false), '');
// 锁着时不露号码
assert.strictEqual(accountSub(ok, true), '');
// 有问题、扫码、IP 提示的分支不变，锁着时也照样写
assert.strictEqual(accountSub({ ...ok, problem: '代理连不上', problemShort: '代理断开' }, false), '代理断开');
assert.strictEqual(accountSub({ ...ok, problem: '代理连不上', problemShort: '代理断开' }, true), '代理断开');
assert.strictEqual(accountSub({ ...ok, needsQr: true, everLoggedIn: false }, false), '等待扫码');
assert.strictEqual(accountSub({ ...ok, needsQr: true }, false), '需要扫码登录');
assert.strictEqual(accountSub({ ...ok, primaryClash: true }, false), '和主号同一个 IP');
assert.strictEqual(accountSub({ ...ok, exitChange: true }, true), '出口 IP 变了');

// 扫码状态（侧栏的红点、悬停提示和这一行共用）：从没登录过是 waiting，登录过又掉了是 lost，有问题时不算 waiting
assert.deepStrictEqual(qrState(ok), { waiting: false, lost: false });
assert.deepStrictEqual(qrState({ ...ok, needsQr: true, everLoggedIn: false }), { waiting: true, lost: false });
assert.deepStrictEqual(qrState({ ...ok, needsQr: true }), { waiting: false, lost: true });
assert.deepStrictEqual(qrState({ ...ok, needsQr: true, everLoggedIn: false, problem: '代理连不上' }), { waiting: false, lost: true });

console.log('check-acc-sub OK');
