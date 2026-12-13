// Test-only app entry for scripts/check-view-inset.js: records the bounds and corner radius main.js gives the
// account views, drives the real layout() (window size, sidebar, workbench) and compares with the shell's #body.
const { app, BaseWindow, WebContentsView } = require('electron');
const fs = require('fs');
const { teamOff } = require('./team-off');
const profile = process.env.WASWITCH_TEST_PROFILE;
if (!profile || !fs.existsSync(profile)) throw new Error('Missing isolated view-inset profile');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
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
    for (const [w, h] of [[1440, 900], [900, 600]]) {
      win.setContentSize(w, h);
      await waitFor(async () => { const [cw] = win.getContentSize(); return cw === w; });
      for (const collapsed of [false, true]) {
        for (const panel of [true, false]) {
          for (let i = 0; i < 3 && (await state()).collapsed !== collapsed; i++) { await js('window.wa.toggleCollapse()'); await sleep(300); }
          await js(`window.wa.panelToggle(${panel})`);
          await waitFor(async () => { const st = await state(); return st.collapsed === collapsed && st.panel === panel; }, 5000);
          await sleep(300);
          const b = rec.get(accView).bounds;
          const r = await js(`(() => { const box = (el) => { const q = el.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom }; };
            const p = document.getElementById('panel'); return { body: box(document.getElementById('body')), panel: p.hidden ? null : box(p) }; })()`);
          const right = r.panel ? r.panel.l : r.body.r;
          const near = (a, e) => Math.abs(a - e) <= 0.5;
          const ok = near(b.x, r.body.l + 4) && near(b.y, r.body.t + 4) && near(b.x + b.width, right - 4) && near(b.y + b.height, r.body.b - 4);
          check(ok && !!r.panel === panel, `${w}×${h} 侧栏${collapsed ? '收起' : '展开'} 工作台${panel ? '开' : '关'}：页面四边各收 4px（页面 ${JSON.stringify(b)}，卡片内容区 ${JSON.stringify(r)}）`);
        }
      }
    }
  } catch (e) { out(`失败：${e.stack || e}`); bad += 1; }
  out(bad ? `VIEW-INSET FAIL ${bad}` : 'VIEW-INSET PASS');
  app.exit(bad ? 1 : 0);
});
