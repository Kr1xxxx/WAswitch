// 纯 Node 单测：轻量号聊天顶栏头像缩写（支持欧美变音符与 Unicode 码点安全切片）及手机号数字归一去重。
// 用法：node scripts/check-lite-head.js
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const litePath = path.join(__dirname, '..', 'src', 'shell', 'lite.js');
const src = fs.readFileSync(litePath, 'utf8');

function loadLiteHelpers() {
  const ctx = {
    Map,
    Set,
    CSS: { escape: (s) => String(s) },
    window: {
      wa: { onLiteTr() {}, onState() {}, onSuggest() {}, onLiteFill() {} },
      addEventListener() {},
    },
    document: {
      addEventListener() {},
      getSelection() { return null; },
    },
  };
  vm.runInNewContext(src, ctx, { filename: litePath });
  return { liteHeadMono: ctx.liteHeadMono, liteHeadShowSub: ctx.liteHeadShowSub };
}

const LONE_SURROGATE = /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

function runLiteHeadChecks() {
  const { liteHeadMono, liteHeadShowSub } = loadLiteHelpers();
  assert.strictEqual(typeof liteHeadMono, 'function', 'lite.js 应定义 liteHeadMono');
  assert.strictEqual(typeof liteHeadShowSub, 'function', 'lite.js 应定义 liteHeadShowSub');

  // I-3: 欧美变音符、多词首字母与 Unicode 码点安全切片
  const monoCases = [
    ['Élodie', 'É'],
    ['Müller', 'M'],
    ['François', 'F'],
    ['Özgür', 'Ö'],
    ['Anna Weber', 'AW'],
    ['Élodie Moreau', 'ÉM'],
    ['⭐🔥', '⭐🔥'],
    ['(😊)', '(😊'],
    ['🔥🚀✨', '🔥🚀'],
    ['', '?'],
    ['   ', '?'],
    ['+', '?'],
  ];
  for (const [input, want] of monoCases) {
    const got = liteHeadMono(input);
    assert.strictEqual(got, want, `liteHeadMono(${JSON.stringify(input)}) 应为 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
    assert.strictEqual(LONE_SURROGATE.test(got), false, `liteHeadMono(${JSON.stringify(input)}) 不得包含孤立代理对：${JSON.stringify(got)}`);
    if (typeof got.isWellFormed === 'function') {
      assert.strictEqual(got.isWellFormed(), true, `liteHeadMono(${JSON.stringify(input)}) 应为合法 UTF-16 码点串`);
    }
    assert([...got].length >= 1 && [...got].length <= 2, `liteHeadMono(${JSON.stringify(input)}) 码点长度应在 1–2，实际 ${[...got].length}`);
  }

  // N-1: 轻量号顶栏手机号纯数字归一去重
  assert.strictEqual(liteHeadShowSub('+49 151 2345 6789', '+4915123456789'), false, '带空格格式化的同一号码不应重复显示副标题');
  assert.strictEqual(liteHeadShowSub('+4915123456789', '+4915123456789'), false, '完全相同的号码不应重复显示副标题');
  assert.strictEqual(liteHeadShowSub('49-151-2345-6789', '+4915123456789'), false, '横杠分隔的同一号码不应重复显示副标题');
  assert.strictEqual(liteHeadShowSub('Anna Weber', '+4915123456789'), true, '客户姓名不同时应显示号码副标题');
  assert.strictEqual(liteHeadShowSub('Salon 24', '+4915123456789'), true, '含少量数字的品牌名应正常显示号码副标题');
  assert.strictEqual(liteHeadShowSub('Anna Weber', ''), false, '无 JID 号码（如群聊）时不显示副标题');
}

if (require.main === module) {
  runLiteHeadChecks();
  console.log('check-lite-head: ok');
}

module.exports = { runLiteHeadChecks };
