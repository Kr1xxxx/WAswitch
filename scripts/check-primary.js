// 主按钮、开关、勾选框的颜色（AGENTS.md 第 1 节，shen 2026-12-22）：
// 1) 看得见、能点的主按钮都是橙底墨字（--primary、--on-primary），不能点的是灰底灰字（--primary-off、--on-primary-off）；
// 2) 底色本身有颜色的地方（黄色提示条和纠错建议、绿色更新卡）主按钮是墨底白字；会真的发出去的「发送」和「已放进」是绿色；
// 3) 鼠标移上去、按下时底色跟着深一点，字色不变（绿色按钮的白字不会变黑）；不能点的不变；
// 4) 橙色、灰色、墨色按钮的字和底对比度都不低于 4.5；橙底上没有白字（按钮里的图标、转圈也算）；
// 5) 开着的开关、勾上的勾选框是墨色（--control-on）；
// 6) 琥珀色的提示字、头像上的首字和底对比度都不低于 4.5。
// 看的是组件总览页（scripts/visual/components.html）、通知弹窗和网页号上的悬浮小窗，算出来的颜色和用途变量比，不写死色值。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-primary.js
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

// 所有写法的主按钮
const MAIN_BTN = '.btn.primary, .pn-btn.primary, .dk-btn.primary, .tc-btn.primary, .btn.pri, .tp-go[data-st="idle"], .tp-pop-yes';

// 页面里跑：把看得见的主按钮、开关和颜色都读出来
function read(MAIN_BTN) {
  const color = (v) => {
    const i = document.createElement('i');
    i.style.cssText = `transition: none; color: ${v}`;
    document.body.append(i);
    const c = getComputedStyle(i).color;
    i.remove();
    return c;
  };
  const want = Object.fromEntries(['primary', 'primary-hover', 'primary-active', 'on-primary', 'primary-off', 'on-primary-off', 'control-on', 'control-on-hover', 'text', 'white', 'green-9', 'green-10'].map((n) => [n, getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim() && color(`var(--${n})`)]));
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility === 'visible'; };
  const look = (e) => { const cs = getComputedStyle(e); return { name: `${e.getAttribute('class') || e.tagName}「${(e.innerText || e.getAttribute('aria-label') || '').trim()}」`, bg: cs.backgroundColor, ink: cs.color, line: cs.borderTopColor, opacity: cs.opacity }; };
  const all = [...document.querySelectorAll(MAIN_BTN)].filter(seen);
  const kind = (e) => (e.matches('.lite-send, .ar-put.done') ? 'green' : e.disabled ? 'off' : e.closest('#aibar, .login-err, .dk-suggest, .update-box.new') ? 'ink' : 'main');
  const buttons = { main: [], off: [], ink: [], green: [] };
  for (const e of all) buttons[kind(e)].push(look(e));
  // 橙底上的白字：橙底的元素自己和里面每一层
  const whites = [...document.querySelectorAll('body *')].filter((e) => seen(e) && getComputedStyle(e).backgroundColor === want.primary)
    .flatMap((e) => [e, ...e.querySelectorAll('*')]).filter((e) => seen(e) && [getComputedStyle(e).color, getComputedStyle(e).stroke].includes(want.white)).map((e) => look(e).name);
  const on = [...document.querySelectorAll('.switch[aria-checked="true"], .dk-switch:checked, input[type="checkbox"]:not([role="switch"]):checked:enabled')].filter(seen).map(look);
  return { want, buttons, whites, on };
}

// 页面里跑：琥珀色的提示字、头像上的首字，和它真正的底色（半透明的一层层叠起来算）
function readTips() {
  const nums = (c) => { const n = c.match(/[\d.]+/g).map(Number); return n.length < 4 ? [...n, 1] : n; };
  const css = (n) => { const i = document.createElement('i'); i.style.cssText = `transition: none; color: var(--${n})`; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; };
  const amber = [css('amber-11'), css('amber-12')];
  const under = (e) => {
    const layers = [];
    for (let n = e; n; n = n.parentElement) { const c = nums(getComputedStyle(n).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] === 1) break; }
    return `rgb(${layers.reverse().reduce((b, c) => b.map((v, i) => v * (1 - c[3]) + c[i] * c[3]), [255, 255, 255]).join(', ')})`;
  };
  return [...document.querySelectorAll('body *')].flatMap((e) => {
    const text = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.trim()).join('');
    const cs = getComputedStyle(e);
    if (!text || !e.getBoundingClientRect().width || cs.visibility !== 'visible') return [];
    const kind = e.matches('.avatar') ? 'avatar' : amber.includes(cs.color) ? 'amber' : '';
    return kind ? [{ kind, name: `${e.getAttribute('class') || e.tagName}「${text}」`, ink: cs.color, bg: under(e) }] : [];
  });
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
    const { want, buttons, whites, on } = await js(`(${read})(${JSON.stringify(MAIN_BTN)})`);
    for (const [name, v] of Object.entries(want)) assert(v, `没有 --${name} 这个颜色变量`);
    assert.strictEqual(new Set([want.primary, want['primary-off'], want['control-on'], want.white, want['green-9']]).size, 5, `橙、灰、墨、白、绿是五种颜色：${JSON.stringify(want)}`);

    // ---- 1、2、3. 每种主按钮的底色和字色：平常、鼠标移上去、按下 ----
    const rules = {
      main: ['主按钮橙底墨字', [want.primary, want['primary-hover'], want['primary-active']], want['on-primary']],
      off: ['不能点的主按钮灰底灰字', [want['primary-off'], want['primary-off'], want['primary-off']], want['on-primary-off']],
      ink: ['有颜色的底上主按钮墨底白字', [want.text, want['control-on-hover'], want['control-on-hover']], want.white],
      green: ['「发送」「已放进」绿底白字', [want['green-9'], want['green-10'], want['green-10']], want.white],
    };
    const same = (got, state) => {
      for (const [kind, [what, bgs, ink]] of Object.entries(rules)) {
        const bg = bgs[state];
        assert(got[kind].length, `总览页里有「${what}」这一种`);
        for (const b of got[kind]) assert(b.bg === bg && b.ink === ink && b.opacity === '1', `${what}（${['平常', '鼠标移上去', '按下'][state]}）：${b.name} 底 ${b.bg}、字 ${b.ink}、不透明度 ${b.opacity}，应为底 ${bg}、字 ${ink}`);
      }
    };
    same(buttons, 0);
    // 鼠标移上去、按下用 CDP 强制（和 visual/shoot.js 一样）；关掉过渡，马上读到最后的颜色
    const dbg = w.webContents.debugger;
    dbg.attach('1.3');
    await dbg.sendCommand('DOM.enable');
    await dbg.sendCommand('CSS.enable');
    await w.webContents.insertCSS('* { transition: none !important; }');
    const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
    const { nodeIds } = await dbg.sendCommand('DOM.querySelectorAll', { nodeId: root.nodeId, selector: MAIN_BTN });
    const force = async (states) => {
      for (const nodeId of nodeIds) await dbg.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states });
      return (await js(`(${read})(${JSON.stringify(MAIN_BTN)})`)).buttons;
    };
    const hover = await force(['hover']);
    same(hover, 1);
    const press = await force(['hover', 'active']);
    same(press, 2);
    dbg.detach();
    // 每种写法的主按钮都看到了（少一种说明总览页里没放）
    for (const cls of ['btn', 'pn-btn', 'dk-btn', 'tc-btn', 'tp-go', 'tp-pop-yes']) assert(buttons.main.some((b) => b.name.split('「')[0].split(' ').includes(cls)), `总览页里有能点的 .${cls} 主按钮`);

    // ---- 4. 看得清、没有白字 ----
    for (const b of [buttons, hover, press].flatMap((x) => [...x.main, ...x.off, ...x.ink])) assert(contrast(b.ink, b.bg) >= 4.5, `${b.name} 字 ${b.ink} 在底 ${b.bg} 上对比度 ${contrast(b.ink, b.bg).toFixed(2)}，要 4.5`);
    assert.deepStrictEqual(whites, [], '橙底上没有白字、白图标');

    // ---- 5. 开关和勾选框 ----
    assert(on.length >= 3, `总览页里有开着的开关和勾上的勾选框：${on.length}`);
    for (const s of on) assert(s.bg === want['control-on'] && s.line === want['control-on'], `开着是墨色：${s.name} 底 ${s.bg}、边 ${s.line}，应为 ${want['control-on']}`);

    // ---- 6. 黄色提示和头像上的字 ----
    // 总览页里没放的几种提示，补在页面底色上一起看
    await js(`(() => { for (const c of ['note warn', 'mark warn', 'dk-edited', 'ur-tag', 'ur-clock night', 'ur-manual-note', 'ar-note warn']) { const e = document.createElement('div'); e.className = c; e.textContent = c; document.body.append(e); } })()`);
    const tips = await js(`(${readTips})()`);
    const ambers = tips.filter((t) => t.kind === 'amber');
    const avatars = tips.filter((t) => t.kind === 'avatar');
    assert(ambers.length >= 20 && avatars.length >= 5, `总览页里有黄色提示和首字头像：${ambers.length}、${avatars.length}`);
    for (const t of tips) assert(contrast(t.ink, t.bg) >= 4.5, `${t.name} 字 ${t.ink} 在底 ${t.bg} 上对比度 ${contrast(t.ink, t.bg).toFixed(2)}，要 4.5`);

    // ---- 通知弹窗的「打开」（自己的样式表，总览页里放不下） ----
    await w.loadFile(path.join(__dirname, '..', 'src', 'popup', 'index.html'));
    const pop = await js(`(() => { const b = document.createElement('button'); b.className = 'btn pri'; b.textContent = '打开'; document.body.append(b); return (${read})(${JSON.stringify(MAIN_BTN)}); })()`);
    assert.deepStrictEqual(pop.buttons.main.map((b) => [b.bg, b.ink]), [[want.primary, want['on-primary']]], '通知弹窗的「打开」橙底墨字');

    // ---- 网页号上的悬浮小窗：编辑译文里纠错建议的「采用」（自己的页面，漏加载颜色文件时总览页看不出来） ----
    await w.loadFile(path.join(__dirname, '..', 'src', 'seltr', 'index.html'));
    const sel = await js(`(() => { const t = document.createElement('div'); t.className = 'tc'; t.innerHTML = '<div class="tc-foot"><button class="tc-btn primary" type="button">采用</button></div>'; document.body.append(t); return (${read})(${JSON.stringify(MAIN_BTN)}); })()`);
    assert.deepStrictEqual(sel.buttons.main.map((b) => [b.bg, b.ink]), [[want.primary, want['on-primary']]], '悬浮小窗的「采用」橙底墨字');

    process.stderr.write(`主按钮颜色自检通过（${buttons.main.length} 个橙色、${buttons.off.length} 个不能点、${buttons.ink.length} 个墨色、${buttons.green.length} 个绿色，${on.length} 个开着的开关和勾选框，${ambers.length} 处黄色提示、${avatars.length} 个首字头像，都看过平常、移上去、按下；通知弹窗、悬浮小窗）\n`);
    app.exit(0);
  } catch (e) {
    process.stderr.write(`主按钮颜色自检没通过：${e.stack || e}\n`);
    app.exit(1);
  }
});
