// 自检：这个号自己的号码（src/own-phone.js）。登录后读到的优先；手填的没写国家码时不上报，不猜国家码。
// 运行：node scripts/check-own-phone.js
const { cleanDetected, teamPhone, ownNumber } = require('../src/own-phone');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const eq = (got, want, text) => check(got === want, `${text}（得到 ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}）`);

// cleanDetected
eq(cleanDetected('+8613800000000'), '+8613800000000', '读到的完整号码原样留下');
eq(cleanDetected('  +15550100000 '), '+15550100000', '去掉前后空格');
eq(cleanDetected('8613800000000'), '', '没有 + 不算');
eq(cleanDetected('+86 138 0000 0000'), '', '带空格不算（读到的不会带）');
eq(cleanDetected('+12345'), '', '太短不算');
eq(cleanDetected('+1234567890123456'), '', '太长不算');
eq(cleanDetected(undefined), '', 'undefined');
eq(cleanDetected(null), '', 'null');
eq(cleanDetected({}), '', '对象');

// teamPhone：读到的优先
for (const a of [{ phone: '+86 138 0000 0000' }, { phone: '138 0000 0000', phoneDetected: '+8613800000000' }, { phone: '130 0000 0000' }]) eq(teamPhone(a), ownNumber(a), `上报的和本机用的一样：${a.phone}`);
eq(teamPhone({ phone: '+15550100000', phoneManual: true, phoneDetected: '+8613800000000' }), '+8613800000000', '读到的号码盖过手填的');
eq(teamPhone({ phone: '138 0000 0000', phoneManual: true, phoneDetected: '+8613800000000' }), '+8613800000000', '手填没国家码、有读到的：报读到的');
// 手填的有国家码
eq(teamPhone({ phone: '+86 138 0000 0000', phoneManual: true }), '+8613800000000', '手填 +86 带空格');
eq(teamPhone({ phone: '0086 138 0000 0000', phoneManual: true }), '+8613800000000', '手填 0086：去掉 00');
eq(teamPhone({ phone: '+1 (555) 010-0000', phoneManual: true }), '+15550100000', '手填带括号和横线');
// 手填的没国家码：不猜
eq(teamPhone({ phone: '138 0000 0000', phoneManual: true }), '', '手填没国家码、没读到：不报（以前会变成 +1…）');
eq(teamPhone({ phone: '13800000000', phoneManual: true }), '', '纯数字也不报');
eq(teamPhone({ phone: '0151 1111111', phoneManual: true }), '', '本国写法 0 开头不报');
// 垃圾
eq(teamPhone({ phone: '+0123456789' }), '', '+0 开头不报');
eq(teamPhone({ phone: '+12' }), '', '太短不报');
eq(teamPhone({ phone: '00' }), '', '只有 00');
eq(teamPhone({ phone: 'abc' }), '', '不是号码');
eq(teamPhone({ phone: '', phoneDetected: 'junk' }), '', '读到的不合格也不报');
eq(teamPhone({}), '', '空账号');
eq(teamPhone(null), '', 'null');

// ownNumber：本机取国家码用，和上报的是同一个号码
eq(ownNumber({ phone: '138 0000 0000', phoneDetected: '+8613800000000' }), '+8613800000000', '有读到的用读到的');
eq(ownNumber({ phone: '+49 151 1111111' }), '+491511111111', '没读到的退回手填的（整理成 +数字）');
eq(ownNumber({ phone: '0049 151 1111111' }), '+491511111111', '手填 0049');
eq(ownNumber({ phone: '+49 (0)151 1111111' }), '+491511111111', '手填 +49 (0)151：(0) 不拨');
eq(ownNumber({ phone: '(+49) 151 1111111' }), '+491511111111', '手填 (+49) 151');
eq(ownNumber({ phone: '(+49) (0)151 1111111' }), '+491511111111', '手填 (+49) (0)151');
eq(ownNumber({ phone: 'wa.me/491511111111' }), '+491511111111', '手填 wa.me 链接');
eq(ownNumber({ phone: '0049 (0)151 1111111' }), '+491511111111', '手填 0049 (0)151');
eq(ownNumber({ phone: '4915111111111' }), '', '纯数字像完整号码也不猜');
eq(ownNumber({ phone: '(151) 1111111' }), '', '括号里不是 + 的不算');
eq(ownNumber({ phone: '+49 151 abc' }), '', '有字母的不算');
eq(ownNumber({ phone: '+49 151 1111111', phoneDetected: 'junk' }), '+491511111111', '读到的不合格退回手填的');
eq(ownNumber({ phone: '130 0000 0000', phoneManual: true }), '', '手填没国家码、没读到：不猜（以前补区号会当成 +1）');
eq(ownNumber({ phone: '13000000000', phoneManual: true }), '', '纯数字也不猜');
eq(ownNumber({ phone: '0151 1111111', phoneManual: true }), '', '本国写法不猜');
eq(ownNumber({}), '', '都没有');
eq(ownNumber(null), '', 'null');

if (failures) { console.error(`${failures} 项失败`); process.exit(1); }
console.log('全部通过');
