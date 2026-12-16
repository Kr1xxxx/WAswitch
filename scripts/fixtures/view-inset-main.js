// Test-only app entry for scripts/check-view-inset.js: records the bounds and corner radius main.js gives the
// account views, drives the real layout() (window size, sidebar, workbench) and compares with the shell's #body.
const { app, BaseWindow, WebContentsView } = require('electron');
const fs = require('fs');
const { teamOff } = require('./team-off');
const profile = process.env.WASWITCH_TEST_PROFILE;
if (!profile || !fs.existsSync(profile)) throw new Error('Missing isolated view-inset profile');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
// 常用资料的文件夹建在临时目录里，不碰真的「文档」
app.setPath('documents', require('path').join(profile, 'Documents'));
Object.assign(process.env, teamOff(profile));

const rec = new WeakMap(); // view -> { bounds, radius }
const note = (v) => { if (!rec.has(v)) rec.set(v, {}); return rec.get(v); };
const setBounds = WebContentsView.prototype.setBounds;
WebContentsView.prototype.setBounds = function (b) { note(this).bounds = { ...b }; return setBounds.call(this, b); };
const setBorderRadius = WebContentsView.prototype.setBorderRadius;
WebContentsView.prototype.setBorderRadius = function (r) { note(this).radius = r; return setBorderRadius.call(this, r); };

require('../../src/main');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (line) => fs.writeSync(2, `${line}\n`);
async function waitFor(fn, ms = 20000) {
  for (let t = 0; t < ms; t += 100) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error(`等不到：${fn}`);
}

app.whenReady().then(async () => {
  let bad = 0;
  const check = (ok, text) => { out(`${ok ? '通过' : '失败'}：${text}`); if (!ok) bad += 1; };
  try {
    const win = await waitFor(() => BaseWindow.getAllWindows().find((w) => w.contentView && w.contentView.children.length));
    const shell = await waitFor(() => win.contentView.children[0]);
    const js = (code) => shell.webContents.executeJavaScript(code);
    await waitFor(async () => { try { return await js("typeof s === 'object' && !!s && s.page === 'account' && s.accounts.length === 1"); } catch { return false; } });
    const accView = await waitFor(() => win.contentView.children.slice(1).find((v) => rec.get(v) && rec.get(v).bounds));
    check(rec.get(accView).radius === 10, `WhatsApp 页面圆角 10（卡片 14 − 4），实际 ${rec.get(accView).radius}`);
    const state = () => js("({ collapsed: !!s.collapsed, panel: !!s.panelOpen })");
    // 软件界面那一侧量到的卡片内容区（#body 减去 #panel）和窗口大小
    const dom = () => js(`(() => { const box = (el) => { const q = el.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom }; };
      const p = document.getElementById('panel'); return { w: innerWidth, h: innerHeight, body: box(document.getElementById('body')), panel: p.hidden ? null : box(p) }; })()`);
    const near = (a, e) => Math.abs(a - e) <= 0.5;
    const fits = (b, r) => { const right = r.panel ? r.panel.l : r.body.r; return near(b.x, r.body.l + 4) && near(b.y, r.body.t + 4) && near(b.x + b.width, right - 4) && near(b.y + b.height, r.body.b - 4); };
    // 主进程的 layout() 和界面的重排是两个进程，慢机器上界面可能晚好几秒：等到真的对上为止（有上限），不睡固定时间
    const settle = async (cond, ms) => { for (let t0 = Date.now(); Date.now() - t0 < ms;) { const v = await cond(); if (v) return v; await sleep(50); } return null; };
    const diag = async () => JSON.stringify({ win: win.getContentBounds(), shellView: shell.getBounds(), view: rec.get(accView).bounds, dom: await dom() });
    const sized = (w, h) => async () => { const r = await dom(); return r.w === w && r.h === h; };
    for (const [w, h] of [[1440, 900], [900, 600]]) {
      win.setContentSize(w, h);
      // 主进程这边：窗口到了这个大小（900×600 是最小尺寸），layout() 把界面那层也设成整个窗口
      const mainOk = await settle(() => { const [cw, ch] = win.getContentSize(); const sb = shell.getBounds(); return cw === w && ch === h && sb.x === 0 && sb.y === 0 && sb.width === w && sb.height === h; }, 15000);
      check(!!mainOk, `主进程把窗口和界面那层都设成 ${w}×${h}${mainOk ? '' : `：${await diag()}`}`);
      if (!mainOk) continue;
      // 界面那一侧（另一个进程）按新大小排好。没有显卡、CPU 又被占满时（GitHub 的 Linux 机器；本机把 Electron 和 8 个死循环
      // 绑在同一个核上能复现），界面进程一帧都画不出来（requestAnimationFrame 一直不来），新大小一直到不了界面，innerWidth
      // 停在旧值，等多久、再改一次窗口大小都没用。把界面那层藏一下再显示，新大小马上就到。这只是让测试量得到界面的排版，
      // 不碰 main.js 给 WhatsApp 页面的位置（下面照样逐项查）
      let landed = await settle(sized(w, h), 5000);
      if (!landed) {
        out(`说明：界面没跟上窗口大小（${await diag()}），藏一下再显示`);
        shell.setVisible(false);
        shell.setVisible(true);
        landed = await settle(sized(w, h), 15000);
      }
      check(!!landed, `界面按 ${w}×${h} 排好${landed ? '' : `：${await diag()}`}`);
      if (!landed) continue;
      for (const collapsed of [false, true]) {
        for (const panel of [true, false]) {
          if ((await state()).collapsed !== collapsed) {
            await js('window.wa.toggleCollapse()');
            await settle(async () => (await state()).collapsed === collapsed, 15000);
          }
          await js(`window.wa.panelToggle(${panel})`);
          const want = await settle(async () => { const st = await state(); return st.collapsed === collapsed && st.panel === panel; }, 15000);
          // 主进程给的位置和界面排出来的内容区对上（两边都可能还在变：等到对上或超时）
          const r = want && await settle(async () => { const d = await dom(); return d.w === w && d.h === h && !!d.panel === panel && fits(rec.get(accView).bounds, d) ? d : null; }, 15000);
          check(!!r, `${w}×${h} 侧栏${collapsed ? '收起' : '展开'} 工作台${panel ? '开' : '关'}：页面四边各收 4px（${r ? `页面 ${JSON.stringify(rec.get(accView).bounds)}，卡片内容区 ${JSON.stringify(r)}` : `没对上：${await diag()}`}）`);
        }
      }
      // 顶栏「常用资料」开着：WhatsApp 页面让出资料条（main.js 的 SHELF），还是贴着 #body 四边各收 4px；关上后回到原位
      for (const panel of [true, false]) {
        await js(`window.wa.panelToggle(${panel})`);
        await js('window.wa.shelfToggle(true)');
        const opened = await settle(async () => { const st = await js('({ shelf: !!s.shelfOpen, panel: !!s.panelOpen, h: document.getElementById("shelf").getBoundingClientRect().height })'); return st.shelf && st.panel === panel && st.h > 0 ? st : null; }, 15000);
        check(!!opened, `${w}×${h} 工作台${panel ? '开' : '关'}：常用资料打开了（${JSON.stringify(opened)}）`);
        const r = opened && await settle(async () => { const d = await dom(); return d.w === w && d.h === h && !!d.panel === panel && fits(rec.get(accView).bounds, d) ? d : null; }, 15000);
        check(!!r, `${w}×${h} 常用资料开着 工作台${panel ? '开' : '关'}：页面在资料条下面、四边各收 4px（${r ? `页面 ${JSON.stringify(rec.get(accView).bounds)}，卡片内容区 ${JSON.stringify(r)}` : `没对上：${await diag()}`}）`);
        await js('window.wa.shelfToggle(false)');
        const back = await settle(async () => { const st = await js('!!s.shelfOpen'); const d = await dom(); return !st && !!d.panel === panel && fits(rec.get(accView).bounds, d) ? d : null; }, 15000);
        check(!!back, `${w}×${h} 常用资料关上：页面回到顶栏下面（${back ? JSON.stringify(rec.get(accView).bounds) : await diag()}）`);
      }
    }
    // 打开过常用资料：文件夹建在临时的「文档」里
    check(fs.existsSync(require('path').join(profile, 'Documents', 'WAswitch 资料')), '常用资料的文件夹建在临时的「文档」里');
  } catch (e) { out(`失败：${e.stack || e}`); bad += 1; }
  out(bad ? `VIEW-INSET FAIL ${bad}` : 'VIEW-INSET PASS');
  app.exit(bad ? 1 : 0);
});
