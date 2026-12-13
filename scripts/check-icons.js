// 图标自检：界面只有一套图标（src/icons/icons.js，Lucide），
// 代码里按名字取的图标都在表里、表里没有用不到的数据、线宽按大小走、Lucide 的许可文件在。
// 用法：node scripts/check-icons.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const I = require('../src/icons/icons.js');

const ROOT = path.join(__dirname, '..');
// 界面代码：软件界面、通知弹窗、网页号的选中翻译小窗、MCP 设置页（主进程不画图标）
const FILES = ['src/shell', 'src/popup', 'src/seltr', 'src/mcp'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`));

// 1. 按名字取的图标：icon('x')、Icons.svg('x')、{ icon: 'x' }、ROW_ICON 的值
const used = new Map();
const use = (name, where) => { if (!used.has(name)) used.set(name, []); used.get(name).push(where); };
for (const rel of FILES) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const m of src.matchAll(/(?:\bicon|Icons\.(?:icon|svg))\(\s*'([^']+)'/g)) use(m[1], rel);
  for (const m of src.matchAll(/\bicon: '([^']+)'/g)) use(m[1], rel);
  const row = /const ROW_ICON = \{([^}]*)\}/.exec(src);
  if (row) for (const m of row[1].matchAll(/:\s*'([^']+)'/g)) use(m[1], rel);
  // 不再各自带一张图标表、各自画 <svg>
  assert.ok(!/\b(?:AR_)?ICONS\s*=\s*\{/.test(src), `${rel} 里又有自己的图标表，用 src/icons/icons.js`);
  assert.ok(!/<svg[\s>]/.test(src.replace(/^\s*\/\/.*$/gm, '')), `${rel} 里直接写了 <svg>，用 src/icons/icons.js`);
}
// 放进 WhatsApp 网页里的小铅笔（wa-page.js）那边载入不了 icons.js，拷了一份：要和表里的 pencil 一字不差
const W = require('../src/wa-page.js');
assert.strictEqual(W.PENCIL_D.map((d) => `<path d="${d}"/>`).join(''), I.PATHS.pencil, 'wa-page.js 的 PENCIL_D 和 icons.js 的 pencil 不一样');
assert.ok(W.PAINT_CODE([], {}).includes(JSON.stringify(W.PENCIL_D)), '网页里画铅笔要用 PENCIL_D');
// 组件总览页（截图比对）里的 <i data-ico> 也要是表里有的
for (const m of fs.readFileSync(path.join(ROOT, 'scripts/visual/components.html'), 'utf8').matchAll(/data-ico="([^"]+)"/g)) assert.ok(I.has(m[1]), `组件总览页用了表里没有的图标 ${m[1]}`);
assert.ok(used.size > 20, `只找到 ${used.size} 个图标名，查找写法变了？`);
const missing = [...used].filter(([n]) => !I.has(n)).map(([n, w]) => `${n}（${[...new Set(w)].join('、')}）`);
assert.deepStrictEqual(missing, [], `这些图标表里没有：${missing.join('；')}`);
// 2. 表里只放用到的（不整包拷进来）
const unused = I.NAMES.filter((n) => !used.has(n));
assert.deepStrictEqual(unused, [], `表里有用不到的图标：${unused.join('、')}`);

// 3. 画出来的样子：24 格、跟文字颜色、线宽 18px 及以上 1.75，更小 2
for (const [size, sw] of [[12, '2'], [16, '2'], [17, '2'], [18, '1.75'], [24, '1.75']]) {
  const m = I.markup('plus', size);
  assert.ok(m.startsWith(`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}"`), `${size}px 的线宽该是 ${sw}：${m}`);
}
assert.ok(I.markup('plus').includes('width="16"'), '默认 16px');
// 认不得的名字画成空图，不抛错（界面不会因为一个图标整块画不出来）
assert.ok(/^<svg[^>]*><\/svg>$/.test(I.markup('no-such-icon', 16)), '认不得的名字画空图');
// 数据只有图形元素，没有脚本、事件、外链
for (const [n, d] of Object.entries(I.PATHS)) assert.ok(/^(?:<(?:path|rect|circle|line|polyline|polygon|ellipse) [^<>]*\/>)+$/.test(d) && !/\bon\w+=|script|href/i.test(d), `${n} 的数据不是纯图形`);

// 线宽只由 icons.js 按大小定，样式表里不再改图标的线宽（radix.css 是生成的，里面是表单控件自带的小图）
const cssFiles = (d) => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? cssFiles(`${d}/${e.name}`) : /\.(css|html)$/.test(e.name) ? [`${d}/${e.name}`] : []));
for (const rel of cssFiles('src').filter((f) => f !== 'src/colors/radix.css')) {
  const t = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  assert.ok(!/stroke-width\s*:/.test(t), `${rel} 里改了图标线宽，线宽由 src/icons/icons.js 按大小定`);
}

// 4. Lucide 的许可：ISC 原文跟着软件走（package.json 的 files 里有 src/**/*）
const lic = fs.readFileSync(path.join(ROOT, 'src/icons/LICENSE'), 'utf8');
assert.ok(/ISC License/.test(lic) && /Lucide Icons and Contributors/.test(lic), 'src/icons/LICENSE 要是 Lucide 的 ISC 许可原文');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
assert.ok(pkg.build.files.includes('src/**/*'), '安装包要带上 src/icons（含 LICENSE）');
// 5. 用到图标的页面都先引入 icons.js
for (const html of ['src/shell/index.html', 'src/popup/index.html', 'src/seltr/index.html', 'src/mcp/settings.html', 'scripts/fixtures/lite-tr.html']) {
  const t = fs.readFileSync(path.join(ROOT, html), 'utf8');
  const at = t.indexOf('icons/icons.js');
  assert.ok(at > 0, `${html} 没引入 icons.js`);
  for (const m of t.matchAll(/<script src="([^"]+)"/g)) if (!/radix|icons/.test(m[1])) assert.ok(m.index > at, `${html}：icons.js 要在 ${m[1]} 前面`);
}

console.log(`check-icons OK（${I.NAMES.length} 个图标）`);
