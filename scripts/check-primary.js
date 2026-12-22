// 主按钮、开关、勾选框的颜色（AGENTS.md 第 1 节，shen 2026-12-22）：
// 1) 看得见、能点的主按钮都是橙底墨字（--primary、--on-primary），不能点的是灰底灰字（--primary-off、--on-primary-off）；
// 2) 底色本身有颜色的地方（黄色提示条、绿色更新卡）主按钮是墨底白字；会真的发出去的「发送」和「已放进」是绿色；
// 3) 橙色、灰色、墨色按钮的字和底对比度都不低于 4.5；橙底上没有白字（按钮里的图标、转圈也算）；
// 4) 开着的开关、勾上的勾选框是墨色（--control-on）。
// 看的是组件总览页（scripts/visual/components.html）和通知弹窗，算出来的颜色和用途变量比，不写死色值。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-primary.js
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

// 页面里跑：把看得见的主按钮、开关和颜色都读出来
function read() {
  const color = (v) => {
    const i = document.createElement('i');
    i.style.cssText = `transition: none; color: ${v}`;
    document.body.append(i);
    const c = getComputedStyle(i).color;
    i.remove();
    return c;
  };
  const want = Object.fromEntries(['primary', 'on-primary', 'primary-off', 'on-primary-off', 'control-on', 'text', 'white', 'green-9'].map((n) => [n, getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim() && color(`var(--${n})`)]));
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility === 'visible'; };
  const look = (e) => { const cs = getComputedStyle(e); return { name: `${e.getAttribute('class') || e.tagName}「${(e.innerText || e.getAttribute('aria-label') || '').trim()}」`, bg: cs.backgroundColor, ink: cs.color, line: cs.borderTopColor, opacity: cs.opacity }; };
  const all = [...document.querySelectorAll('.btn.primary, .pn-btn.primary, .dk-btn.primary, .tc-btn.primary, .btn.pri, .tp-go[data-st="idle"], .tp-pop-yes')].filter(seen);
  const kind = (e) => (e.matches('.lite-send, .ar-put.done') ? 'green' : e.disabled ? 'off' : e.closest('#aibar, .login-err, .update-box.new') ? 'ink' : 'main');
  const buttons = { main: [], off: [], ink: [], green: [] };
  for (const e of all) buttons[kind(e)].push(look(e));
  // 橙底上的白字：橙底的元素自己和里面每一层
  const whites = [...document.querySelectorAll('body *')].filter((e) => seen(e) && getComputedStyle(e).backgroundColor === want.primary)
    .flatMap((e) => [e, ...e.querySelectorAll('*')]).filter((e) => seen(e) && [getComputedStyle(e).color, getComputedStyle(e).stroke].includes(want.white)).map((e) => look(e).name);
  const on = [...document.querySelectorAll('.switch[aria-checked="true"], .dk-switch:checked, input[type="checkbox"]:not([role="switch"]):checked:enabled')].filter(seen).map(look);
  return { want, buttons, whites, on };
}

const lum = (c) => {
  const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((n) => { const v = n / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 760, height: 900, webPreferences: { sandbox: true, contextIsolation: true } });
  const js = (code) => w.webContents.executeJavaScript(code);
  try {
    await w.loadFile(path.join(__dirname, 'visual', 'components.html'));
    const { want, buttons, whites, on } = await js(`(${read})()`);
    for (const [name, v] of Object.entries(want)) assert(v, `没有 --${name} 这个颜色变量`);
    assert.strictEqual(new Set([want.primary, want['primary-off'], want['control-on'], want.white, want['green-9']]).size, 5, `橙、灰、墨、白、绿是五种颜色：${JSON.stringify(want)}`);

    // ---- 1、2. 每种主按钮的底色和字色 ----
    const rules = { main: ['主按钮橙底墨字', want.primary, want['on-primary']], off: ['不能点的主按钮灰底灰字', want['primary-off'], want['on-primary-off']], ink: ['有颜色的底上主按钮墨底白字', want.text, want.white], green: ['「发送」「已放进」绿底白字', want['green-9'], want.white] };
    for (const [kind, [what, bg, ink]] of Object.entries(rules)) {
      assert(buttons[kind].length, `总览页里有「${what}」这一种`);
      // 翻译页的「翻译」不能点时用自己的一档灰
      for (const b of buttons[kind].filter((x) => !(kind === 'off' && x.name.includes('tp-go')))) assert(b.bg === bg && b.ink === ink && b.opacity === '1', `${what}：${b.name} 底 ${b.bg}、字 ${b.ink}、不透明度 ${b.opacity}，应为底 ${bg}、字 ${ink}`);
    }
    // 每种写法的主按钮都看到了（少一种说明总览页里没放）
    for (const cls of ['btn', 'pn-btn', 'dk-btn', 'tc-btn', 'tp-go', 'tp-pop-yes']) assert(buttons.main.some((b) => b.name.split('「')[0].split(' ').includes(cls)), `总览页里有能点的 .${cls} 主按钮`);

    // ---- 3. 看得清、没有白字 ----
    for (const b of [...buttons.main, ...buttons.off, ...buttons.ink]) assert(contrast(b.ink, b.bg) >= 4.5, `${b.name} 字 ${b.ink} 在底 ${b.bg} 上对比度 ${contrast(b.ink, b.bg).toFixed(2)}，要 4.5`);
    assert.deepStrictEqual(whites, [], '橙底上没有白字、白图标');

    // ---- 4. 开关和勾选框 ----
    assert(on.length >= 3, `总览页里有开着的开关和勾上的勾选框：${on.length}`);
    for (const s of on) assert(s.bg === want['control-on'] && s.line === want['control-on'], `开着是墨色：${s.name} 底 ${s.bg}、边 ${s.line}，应为 ${want['control-on']}`);

    // ---- 通知弹窗的「打开」（自己的样式表，总览页里放不下） ----
    await w.loadFile(path.join(__dirname, '..', 'src', 'popup', 'index.html'));
    const pop = await js(`(() => { const b = document.createElement('button'); b.className = 'btn pri'; b.textContent = '打开'; document.body.append(b); return (${read})(); })()`);
    assert.deepStrictEqual(pop.buttons.main.map((b) => [b.bg, b.ink]), [[want.primary, want['on-primary']]], '通知弹窗的「打开」橙底墨字');

    process.stderr.write(`主按钮颜色自检通过（${buttons.main.length} 个橙色、${buttons.off.length} 个不能点、${buttons.ink.length} 个墨色、${buttons.green.length} 个绿色，${on.length} 个开着的开关和勾选框，通知弹窗）\n`);
    app.exit(0);
  } catch (e) {
    process.stderr.write(`主按钮颜色自检没通过：${e.stack || e}\n`);
    app.exit(1);
  }
});
