// 控件高度检查（2026-12-13，AGENTS.md「控件高度」）：按钮、下拉框、输入框的 height / min-height 只能写
// var(--h-l)（40）、var(--h-m)（32）、var(--h-s)（26），或拿它们算（calc(var(--h-m) - 8px)），或 0 / auto / 100% / inherit。
// 列表行、头像、角标、开关不算控件，不查。查的地方：主界面、通知弹窗、选中文字翻译、MCP 设置窗口的样式。
// 怎么认控件：选择器最后一段是 button / select / input（勾选框、单选、滑块、开关里的 input 除外），
// 或类名里有 btn，或是下面 CONTROLS 里列出的类。新加的控件类名不带 btn 的，加进 CONTROLS。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const bad = [];

// 1. 三档变量本身
const tokens = fs.readFileSync(path.join(ROOT, 'src', 'tokens.css'), 'utf8');
const heights = Object.fromEntries([...tokens.matchAll(/--h-([a-z]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const want = { l: '40px', m: '32px', s: '26px' };
if (JSON.stringify(heights) !== JSON.stringify(want)) bad.push(`tokens.css 的控件高度变量应为 ${JSON.stringify(want)}，现在是 ${JSON.stringify(heights)}`);

// 2. 控件的高度
const CONTROLS = new Set([
  'chip', 'back', 'preset', 'login-code', 'tb-tab', 'dk-lang', 'dk-mini', 'dk-swap', 'dk-newpill', 'tp-icon', 'tp-open2', 'tp-btn',
  'op-acc', 'ar-link', 'ar-put', 'ar-regen', 'ar-copy', 'ar-send', 'ar-quick', 'ar-model-trig', 'ar-msgs-sel', 'ob-side-settings', 'lite-send',
  'lc-ghost', 'lc-primary', 'lc-secondary', 'lc-pill', 'lc-in', 'lc-sel', 'lc-tagin', 'lc-addtag', 'lc-chipedit', 'sc-go',
]);
// 例外：写死高度有原因的，写清楚为什么
const EXCEPT = {
  // 选中文字后的「复制」「翻译」按钮：小视图的大小在主进程 src/sel-translate.js 的 BTN 里按 28 算死了，要改得两边一起改
  'src/seltr/card.css .sc-go': true,
  // 嵌在一行字里的 16px 小图标按钮（标签上的 ×、译文后面的展开箭头）：跟着字高走，不是一个控件的高度
  'src/shell/crm-card.css .lc-chipedit .lc-tag button': true,
  'src/shell/shell.css .dk-fold-btn': true,
};
const OK_VALUE = /^(?:0|auto|inherit|100%|var\(--h-[lms]\)|calc\([^;]*var\(--h-[lms]\)[^;]*\))(?:\s*!important)?$/;

function isControl(selector) {
  if (/::/.test(selector)) return false; // ::before、::after 这些不是控件本身
  if (/\.switch\b/.test(selector)) return false; // 开关
  const last = selector.trim().split(/\s*[>+~]\s*|\s+/).pop() || '';
  const plain = last.replace(/:[\w-]+(\([^)]*\))?/g, '');
  if (/^(button|select|input)\b/.test(plain) && !/\[type=["']?(checkbox|radio|range)/.test(plain)) return true;
  const classes = [...plain.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  return classes.some((c) => /(^|-)btn(-|$)/.test(c) || CONTROLS.has(c));
}

function problems(name, css) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].trim().split(',').map((x) => x.trim()).filter(Boolean);
    const controls = sels.filter((x) => isControl(x) && !EXCEPT[`${name} ${x}`]);
    if (!controls.length) continue;
    for (const d of m[2].matchAll(/(?<![\w-])(min-height|height)\s*:\s*([^;]+)/g)) {
      const v = d[2].trim();
      if (OK_VALUE.test(v)) continue;
      const line = text.slice(0, m.index + m[1].length + 1 + d.index).split('\n').length;
      out.push(`${name}:${line} ${controls.join(', ')} { ${d[1]}: ${v} } 控件高度只能用 var(--h-l) / var(--h-m) / var(--h-s)`);
    }
  }
  return out;
}

const files = [];
for (const dir of ['src/shell', 'src/popup', 'src/seltr']) {
  for (const f of fs.readdirSync(path.join(ROOT, dir))) if (f.endsWith('.css')) files.push(path.join(ROOT, dir, f));
}
for (const f of files) bad.push(...problems(rel(f), fs.readFileSync(f, 'utf8')));
for (const f of ['src/mcp/settings.html', 'src/shell/index.html', 'src/popup/index.html', 'src/seltr/index.html']) {
  const html = fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const m of html.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
    const before = html.slice(0, m.index + '<style>'.length).split('\n').length - 1;
    bad.push(...problems(f, '\n'.repeat(before) + m[1]));
  }
}

// 3. 故意违规的样例，确认抓得到；不该报的不报
const caught = (css) => problems('sample.css', css).length > 0;
for (const css of ['.x-btn { height: 30px; }', 'button.foo { min-height: 36px; }', '.lc-ghost:hover { height: 28px; }', 'select { height: 36px; }', '.a > .tp-icon { height: 32px; }']) {
  if (!caught(css)) bad.push(`控件高度检查漏掉了样例：${css}`);
}
for (const css of ['.row { height: 44px; }', '.avatar { height: 28px; }', '.btn { height: var(--h-l); }', '.lc-chipedit input { height: calc(var(--h-m) - 8px); }', '.switch input { height: 24px; }', '.x-btn::after { height: 2px; }', 'input[type=checkbox] { height: 16px; }']) {
  if (caught(css)) bad.push(`控件高度检查误报了样例：${css}`);
}

if (bad.length) {
  console.error('控件高度检查没过：\n' + bad.map((b) => '  ' + b).join('\n'));
  process.exit(1);
}
console.log(`控件高度检查通过：40 / 32 / 26 三档，扫了 ${files.length + 4} 个文件`);
