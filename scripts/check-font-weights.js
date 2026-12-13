// 字重检查（2026-12-13，AGENTS.md 第 2 节「字重：两档」）：Windows 的微软雅黑只有常规和粗体两种粗细，
// 中文写 450、500 落到常规，写 550 以上落到粗体，同一行里的英文（Inter 每一档都有）却跟着变，中英文粗细对不上。
// 所以全软件只用两档：var(--fw-regular)（400）和 var(--fw-strong)（600），也可以直接写 400、600、normal、inherit。
// 查 src/ 和团队后台 server/public/admin 下所有 .css、.html 的 <style> 和 style=""，以及 .js 里拼的 CSS 字符串、fontWeight 的值。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const bad = [];

// 1. 两档变量本身
const fontsCss = fs.readFileSync(path.join(SRC, 'fonts', 'fonts.css'), 'utf8');
const vars = Object.fromEntries([...fontsCss.matchAll(/--fw-([a-z]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
if (JSON.stringify(vars) !== JSON.stringify({ regular: '400', strong: '600' })) bad.push(`fonts.css 的字重变量应为 --fw-regular: 400、--fw-strong: 600，现在是 ${JSON.stringify(vars)}`);

const OK = /^(?:400|600|normal|inherit|var\(--fw-(?:regular|strong)\))(?:\s*!important)?$/i;
// font 简写里写在字号前面的粗细（font: 600 var(--fs-m)/1 …）
const SHORT_WEIGHT = /^(?:(?:italic|normal|small-caps)\s+)*(bold(?:er)?|lighter|[1-9]\d{2}|var\(--fw-[\w-]+\))\s/i;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!['node_modules', 'emoji', 'inter', 'misans'].includes(e.name)) walk(p, out); } else if (/\.(css|html|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

function checkText(text, isJs) {
  const found = [];
  text.split('\n').forEach((line, i) => {
    const report = (what) => found.push({ line: i + 1, what: what.trim().slice(0, 80) });
    // CSS 写法：.css、<style>、style=""、JS 里拼的 CSS 字符串（@font-face 里的 font-weight: 400 700 是字体文件的范围，不算）
    for (const m of line.matchAll(/(?<![\w-])font-weight\s*:\s*([^;}"'`]*)/gi)) {
      const v = m[1].trim();
      if (/^\d{3}\s+\d{3}$/.test(v)) continue;
      if (v && !OK.test(v)) report(m[0]);
    }
    for (const m of line.matchAll(/(?<![-\w.])font\s*:\s*([^;}"'`]*)/gi)) {
      const w = m[1].trim().match(SHORT_WEIGHT);
      if (w && !OK.test(w[1])) report(m[0]);
    }
    // JS 的 fontWeight：带引号的取整个字符串，不带引号的（数字、变量）取到逗号、分号、括号为止
    for (const m of line.matchAll(/(?<![\w-])fontWeight\s*[:=]\s*(?:(['"`])(.*?)\1|([^,;})\s]+))/g)) if (!OK.test((m[1] ? m[2] : m[3]).trim())) report(m[0]);
    if (isJs) for (const m of line.matchAll(/setProperty\(\s*['"`]font-weight['"`]\s*,\s*(['"`])([^'"`]*)\1/g)) if (!OK.test(m[2].trim())) report(m[0]);
  });
  return found;
}

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const files = [...walk(SRC), ...walk(path.join(ROOT, 'server', 'public', 'admin'))];
for (const f of files) for (const x of checkText(fs.readFileSync(f, 'utf8'), /\.(m?js)$/.test(f))) bad.push(`${rel(f)}:${x.line} ${x.what}（字重只能用 var(--fw-regular) 400 或 var(--fw-strong) 600）`);

// 2. 故意违规的样例，确认抓得到；合规的不报
for (const s of ['.a { font-weight: 500; }', '.a { font-weight: 700 }', '.a { font-weight: bold; }', '.b { font: 500 var(--fs-m)/1 var(--font-ui); }', "el.style.fontWeight = '650';", "h('b', { style: { fontWeight: 500 } })", "'.x { font-weight: 550 }'"]) {
  if (!checkText(s, true).length) bad.push(`字重检查漏掉了样例：${s}`);
}
for (const s of ['.a { font-weight: var(--fw-strong); }', '.a { font-weight: 400; }', '.b { font: var(--fw-strong) var(--fs-m)/1 var(--font-ui); }', '.b { font: inherit; }', "fontWeight: 'var(--fw-regular)'", '@font-face { font-weight: 400 700; }']) {
  if (checkText(s, true).length) bad.push(`字重检查误报了样例：${s}`);
}

if (bad.length) {
  console.error('字重检查没过：\n' + bad.map((b) => '  ' + b).join('\n'));
  process.exit(1);
}
console.log(`字重检查通过：只有 400 / 600 两档，扫了 ${files.length} 个文件`);
