// 自检：工作台里的来财客户卡（shell.js 的 crm* 和 renderPanel 客户资料页、去翻译页黑钮改 6px 提示点、换对话稳停当前页签）。
// 真的 shell 页面 + 假的主进程（fixtures/dock-fake-preload.js），客户卡的假数据用 fixtures/crm-states.js，不连来财。
// 查：翻译页和 AI 回复页老客那一条（字、点了去客户资料；客户资料页不放；没有底色和下横线）；未建档新客单聊不放 .cc-strip.act 黑钮，改为「客户资料」页签右上 6px 暖橙轻点，建档后立即消失；
// 换对话无论是否在编辑表单均稳停当前页签不回跳翻译；客户资料页只有一个滚动区，卡和本地列表一起滚，导入导出固定在下面；
// 字不被裁、不一字一行；撤销条在滚动区里面，表单打开时挪到底部按钮条上面、不盖住「保存」。窗口 900×600，工作台 350px。
// 用法：xvfb-run -a -s "-screen 0 1920x1200x24" npx electron --no-sandbox scripts/check-crm-panel.js（SHOT_DIR=目录 时存截图）
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const helpers = () => {
  window.__wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
  window.__app = (over) => window.__cbs.state({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false, ...over });
  window.__dk = 0;
  window.__dock = null;
  window.__pushDock = (over) => {
    window.__dk += 1;
    const d = { seq: window.__dk, accountId: 'a1', readable: 'ok', title: 'Emma Schneider', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: true,
      items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
      providers: [{ id: 'cloud', name: '来财', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
      langs: ['英语', '德语'], target: '德语', targetSrc: 'default', autoTarget: '德语', canRemember: true, aiReply: true, ...over };
    window.__dock = d;
    window.__cbs.dock(JSON.parse(JSON.stringify(d)));
  };
  // 来财客户卡的状态：编号一直加，crmGet 也回这份
  window.__cs = 10;
  window.__pushCrm = (over) => { window.__cs += 1; const st = CrmFake.state({ seq: window.__cs, ...over }); window.__crm = st; window.__cbs.crm(JSON.parse(JSON.stringify(st))); return st; };
  // 电脑本地的明天（stripInfo 按真的时钟数天）
  window.__tomorrow = () => { const t = new Date(); const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  window.__q = (sel) => document.querySelector(sel);
  window.__text = (sel) => { const e = document.querySelector(sel); return e ? e.textContent.trim() : null; };
  // 一字一行、被裁：工作台里每段字
  window.__layout = () => {
    const panel = document.getElementById('panel');
    const pr = panel.getBoundingClientRect();
    const oneChar = [];
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent.trim();
      if (t.length < 2 || !n.parentElement || !n.parentElement.getClientRects().length) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
      if (tops.size >= t.length) oneChar.push(t);
    }
    const clipped = [];
    for (const e of panel.querySelectorAll('button, dt, label, .lc-label, .tb-tab, .seg, .lc-head h3, .pn-btn')) {
      if (!e.getClientRects().length) continue;
      const cs = getComputedStyle(e);
      if (cs.textOverflow === 'ellipsis' || cs.display === 'inline') continue;
      const r = e.getBoundingClientRect();
      if (e.scrollWidth > e.clientWidth + 1 || r.right > pr.right + 0.5) clipped.push(e.textContent.trim().slice(0, 20));
    }
    return { oneChar, clipped, pw: Math.round(pr.width) };
  };
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, x: 0, y: 0, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const wc = w.webContents;
  const errs = [];
  wc.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  const page = (code) => wc.executeJavaScript(code);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => { if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, name), (await wc.capturePage()).toPNG()); };
  try {
    await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
    await page(fs.readFileSync(path.join(__dirname, 'fixtures', 'crm-states.js'), 'utf8'));
    await page(`(${helpers})(); 1`);
    await page('document.fonts.ready.then(() => 1)');
    check(await page('typeof window.__cbs.crm === "function"'), 'shell.js 收主进程推来的客户卡状态（onCrm）');

    // 编辑、新建表单底部的按钮条：在哪、看不看得到、盖没盖住最后一个字段
    const barAt = (sel) => page(`(() => {
      const sc = __q('#panel .cc-scroll'); const card = __q('${sel}'); const bar = card && card.querySelector(':scope > .lc-form-acts');
      if (!bar) return null;
      const s = sc.getBoundingClientRect(); const b = bar.getBoundingClientRect(); const btn = bar.querySelector('.lc-save').getBoundingClientRect();
      const fields = [...card.querySelectorAll('fieldset .lc-in, fieldset .lc-ta, fieldset .lc-sel, fieldset .lc-foldbtn, fieldset .lc-pills')].filter((e) => e.getClientRects().length);
      const last = fields[fields.length - 1].getBoundingClientRect();
      const bg = getComputedStyle(bar).backgroundColor;
      return { last: card.lastElementChild === bar, btnIn: btn.top >= s.top - 0.5 && btn.bottom <= s.bottom + 0.5, scrolls: sc.scrollHeight > sc.clientHeight + 1, lastAbove: last.bottom <= b.top + 0.5, atEnd: sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1, opaque: bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent', line: getComputedStyle(bar).borderTopStyle === 'solid' };
    })()`);
    // ---------- 翻译页那一条 ----------
    await page(`window.__crm = CrmFake.state({ seq: 5, customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); 1`);
    await page('__app(); __pushDock(); 1');
    await sleep(300);
    check(await page('(window.__crmGets || 0) > 0'), '工作台显示出来时要一次客户卡（crmGet）');
    check(await page('__text("#panel > .cc-strip")') === 'Salon Schneider报价中下次跟进 明天', `翻译页那一条：品牌名、阶段、下次跟进（${await page('__text("#panel > .cc-strip")')}）`);
    check(await page('(() => { const k = [...document.getElementById("panel").children].map((e) => e.className); return k[0] === "wb-tabs" && k[1] === "cc-strip" && k[2] === "dk-host"; })()'), '那一条在页签下面、翻译内容上面');
    check(await page('[...document.querySelectorAll("#panel > .cc-strip .seg")].length === 3 && !!document.querySelector("#panel > .cc-strip .cc-sname")'), '三段用 segs() 分开，名字是第一段');
    let lay = await page('__layout()');
    check(lay.pw === 350, `工作台 350px 宽（${lay.pw}）`);
    check(!lay.oneChar.length && !lay.clipped.length, `翻译页：没有一字一行、没有被裁的字（${JSON.stringify(lay)}）`);
    await shot('crm-strip.png');
    await page('window.__panelTabs = []; document.querySelector("#panel > .cc-strip").click(); 1');
    check(JSON.stringify(await page('window.__panelTabs')) === '["customers"]', '点那一条打开客户资料');
    // 推送晚到：编号小的不用
    await page(`window.__cbs.crm(CrmFake.state({ seq: 1, customers: [CrmFake.customer({ name: 'Alt GmbH', next_follow: __tomorrow() })] })); 1`);
    await sleep(50);
    check((await page('__text("#panel > .cc-strip .cc-sname")')) === 'Salon Schneider', '编号比手上的小的状态不用');
    // 没缓存、在读：不显示条也不显示 6px 轻点
    await page(`__pushCrm({ phase: 'loading', customers: [] }); 1`);
    await sleep(50);
    check(!(await page('!!__q("#panel > .cc-strip")')) && !(await page('!!__q("#panel .wb-tabs .crm-dot")')), '没缓存、在读时那一条和轻点都不显示');
    // 查不到也不能新建：不显示条也不显示 6px 轻点
    await page(`__pushCrm({ customers: [], can: { save: false, create: false, editable: [] } }); 1`);
    await sleep(50);
    check(!(await page('!!__q("#panel > .cc-strip")')) && !(await page('!!__q("#panel .wb-tabs .crm-dot")')), '查不到又不能新建：不显示条和轻点');
    // 群聊：不显示条也不显示 6px 轻点
    await page(`__pushCrm({ chat: 'group', peer: '', customers: [] }); 1`);
    await sleep(50);
    check(!(await page('!!__q("#panel > .cc-strip")')) && !(await page('!!__q("#panel .wb-tabs .crm-dot")')), '群聊：不显示条和轻点');

    // ---------- 未建档新客单聊：彻底砍掉翻译页 .cc-strip.act 黑钮，改为客户资料页签右上 6px 暖橙轻点 ----------
    await page(`__pushCrm({ customers: [] }); 1`);
    await sleep(50);
    check(!(await page('!!__q("#panel > .cc-strip")')) && !(await page('!!__q("#panel > .cc-strip.act")')), '未建档新客单聊：翻译页不再显示 .cc-strip.act 孤儿黑钮');
    const dotRect = await page('(() => { const d = document.querySelector("#panel .wb-tabs .tb-tab[data-tab=customers] .crm-dot"); if (!d) return null; const r = d.getBoundingClientRect(); const cs = getComputedStyle(d); return { w: Math.round(r.width), h: Math.round(r.height), r: cs.borderRadius }; })()');
    check(!!dotRect && dotRect.w === 6 && dotRect.h === 6 && parseInt(dotRect.r, 10) >= 99, `客户资料页签右上显示 6px 圆形轻点（${JSON.stringify(dotRect)}）`);
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `未建档新客带 6px 轻点时页签不裁切不折行（${JSON.stringify(lay)}）`);
    // 切到客户资料页可正常点卡上「新建客户」开新建表单，且不自动强开，同时有「关联已有客户」次按钮
    await page(`__app({ panelTab: 'customers' }); 1`);
    await sleep(200);
    check(!(await page('!!__q(".lc-creating")')) && (await page('!!__q("#panel .lc-create")')) && (await page('!!__q("#panel .lc-link-btn")')), '切到客户资料：状态 B 显示新版未建档卡（「新建客户」与「关联已有客户」），不自动强开表单');
    check(!(await page('!!__q("#panel .pn-tools") || !!__q("#panel .pn-list") || !!__q("#panel .pn-foot")')), '客户资料页彻底移除底部废弃搜索、本地列表与导入导出');
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `状态 B 350px 无折行无裁切（${JSON.stringify(lay)}）`);
    await page('window.__crmRefreshes = []; __q("#panel .lc-create").click(); 1');
    await sleep(200);
    check(JSON.stringify(await page('window.__crmRefreshes')) === '[true]', '点卡上「新建客户」先强制重新查一次');
    check(await page('!!__q("#panel .cc-scroll .lc-creating")'), '重新查还是没有：开新建表单');
    check(await page('__q(".lc-creating .lc-in[aria-label=品牌名]").value') === 'Emma Schneider', '品牌名先填对话名字');
    // 2026-12-14：新建表单展开「更多」后要滚动，「取消」「存到来财」固定在卡片底部
    await page('__q(".lc-creating .lc-foldbtn").click(); 1');
    await sleep(50);
    let cbar = await barAt('#panel .lc-creating');
    check(!!cbar && cbar.last && cbar.scrolls && cbar.btnIn && cbar.opaque && cbar.line, `新建表单：按钮在表单底部，表单在顶部时也看得到（${JSON.stringify(cbar)}）`);
    await page('__q("#panel .cc-scroll").scrollTop = 1e6; 1');
    await sleep(50);
    cbar = await barAt('#panel .lc-creating');
    check(!!cbar && cbar.atEnd && cbar.btnIn && cbar.lastAbove, `新建表单滚到底：按钮可见，不盖住最后一个字段（${JSON.stringify(cbar)}）`);
    // 账号断线、恢复：客户资料页不重画，滚到哪还在哪；正在填的时候，也不会每推一次状态就多查一次客户卡
    const acc = (problem) => JSON.stringify([{ id: 'a1', name: 'Shop', color: '#3b82f6', problem }]);
    await page('document.activeElement.blur(); __q("#panel .cc-scroll").scrollTop = 60; 1');
    await sleep(50);
    const kept = await page(`(() => { const el = __q('#panel .cc-scroll'); __app({ panelTab: 'customers', accounts: ${acc('代理断开')} }); const a = __q('#panel .cc-scroll'); __app({ panelTab: 'customers', accounts: ${acc(null)} }); const b = __q('#panel .cc-scroll'); return { same: el === a && el === b, top: b.scrollTop }; })()`);
    check(kept.same && kept.top === 60, `账号断线再恢复：客户资料页不跳回最上面（${JSON.stringify(kept)}）`);
    const gets = await page(`(async () => { __q('.lc-creating .lc-in').focus(); const n = window.__crmGets; for (let i = 0; i < 10; i++) __app({ panelTab: 'customers', accounts: ${acc('代理断开')} }); await __wait(50); const typing = document.activeElement.className; __app({ panelTab: 'customers' }); return { more: window.__crmGets - n, typing }; })()`);
    check(gets.more === 0 && /lc-in/.test(gets.typing), `正在填客户资料时账号断线：不多查客户卡，光标不丢（${JSON.stringify(gets)}）`);
    await page('__q("#panel .cc-scroll").scrollTop = 0; 1');
    await page('__q(".lc-creating .lc-cancel").click(); 1');
    await sleep(50);
    check(await page('!__q(".lc-creating") && !!__q("#panel .lc-create")'), '取消后回到未建档卡片');
    // 建档后：6px 暖橙轻点立即消失
    await page(`__pushCrm({ customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); 1`);
    await sleep(50);
    check(!(await page('!!__q("#panel .wb-tabs .crm-dot")')), '客户存到来财建档后，客户资料页签右上 6px 轻点立即消失');

    // ---------- 状态 A：纯单一暖纸滚动区，彻底无底部旧列表与导入导出 ----------
    await page(`__pushCrm({ customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); renderPanel(true); 1`);
    await sleep(200);
    const sc = await page(`(() => {
      const panel = document.getElementById('panel');
      const scrollers = [...panel.querySelectorAll('*')].filter((e) => { const o = getComputedStyle(e).overflowY; return (o === 'auto' || o === 'scroll') && e.scrollHeight > e.clientHeight + 1; }).map((e) => e.className);
      const sc = panel.querySelector('.cc-scroll');
      const kids = sc ? [...sc.children].map((e) => e.className) : [];
      const hasLegacy = !!(panel.querySelector('.pn-tools') || panel.querySelector('.pn-list') || panel.querySelector('.pn-foot'));
      const text = panel.textContent || '';
      const hasLegacyText = /显示所有号的客户|还没有客户|导入|导出/.test(text);
      return { scrollers, kids, hasLegacy, hasLegacyText, hasOrder: !!panel.querySelector('.lc-summary > .lc-order:last-child') && !panel.querySelector('.lc-head .lc-order') };
    })()`);
    check(JSON.stringify(sc.scrollers) === '["cc-scroll"]' || sc.scrollers.length === 0, `只有一个滚动区（${JSON.stringify(sc.scrollers)}）`);
    check(JSON.stringify(sc.kids) === '["cc-host"]', `滚动区里只有来财客户卡，干净收尾（${sc.kids.join(' ')}）`);
    check(!sc.hasLegacy && !sc.hasLegacyText, '彻底清除底部搜索、勾选、本地列表与导入导出');
    check(sc.hasOrder, '状态 A 客户资料卡最下面提供「新建订单」按钮（不在标题行）');
    // 状态 C：群聊空态卡片 350px 布局校验
    await page(`__pushCrm({ chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', customers: [] }); 1`);
    await sleep(80);
    check(await page('!!__q("#panel .lc-empty-card") && !!__q("#panel .lc-create") && !!__q("#panel .lc-link-btn")'), '状态 C 群聊展示暖纸单卡并提供新建客户与关联已有客户');
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `状态 C 350px 无折行无裁切（${JSON.stringify(lay)}）`);
    await page(`__pushCrm({ customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); 1`);
    await sleep(80);
    // 撤销条：在滚动区里面靠下，不跑出窗口
    await page(`showUndo('已保存客户资料', 'panel', () => {}); 1`);
    await sleep(50);
    const un = await page(`(() => { const u = document.querySelector('.undo').getBoundingClientRect(); const s = document.querySelector('#panel .cc-scroll').getBoundingClientRect();
      return { inX: u.left >= s.left - 0.5 && u.right <= s.right + 0.5, inY: u.top >= s.top && u.bottom <= s.bottom, low: s.bottom - u.bottom, win: u.bottom <= innerHeight }; })()`);
    check(un.inX && un.inY && un.win && un.low <= 16, `撤销条在客户资料滚动区里、靠下（${JSON.stringify(un)}）`);
    await page('hideUndo(); __q("#panel .cc-scroll").scrollTop = 0; 1');
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `客户资料页：没有一字一行、没有被裁的字（${JSON.stringify(lay)}）`);
    await shot('crm-customers.png');
    // 2026-12-14：联系人邮箱在 350px 工作台里完整显示（没被截断）
    await page('__q("#panel .lc-contacts")?.scrollIntoView({ block: "start" }); 1');
    check(await page('(() => { const es = [...document.querySelectorAll("#panel .lc-cfield[data-key=email] .lc-copyrow > span")]; return es.length > 0 && es.every((e) => e.scrollWidth <= e.clientWidth && e.getClientRects().length === 1); })()'), '联系人邮箱在 350px 工作台里完整显示（scrollWidth <= clientWidth）');
    await page('__q("#panel .cc-scroll").scrollTop = 0; __q("#panel .lc-edit").click(); 1');
    await sleep(100);
    let bar = await barAt('#panel .lc-editing');
    check(!!bar && bar.last && bar.scrolls && bar.btnIn && bar.opaque && bar.line, `编辑表单：按钮在表单底部，表单在顶部时也看得到（${JSON.stringify(bar)}）`);
    await page('__q("#panel .cc-scroll").scrollTop = 150; 1');
    await sleep(50);
    bar = await barAt('#panel .lc-editing');
    check(!!bar && bar.btnIn, `编辑表单滚到中间按钮仍可见（${JSON.stringify(bar)}）`);
    await page('__q("#panel .cc-scroll").scrollTop = 1e6; 1');
    await sleep(50);
    bar = await barAt('#panel .lc-editing');
    check(!!bar && bar.atEnd && bar.btnIn && bar.lastAbove, `编辑表单滚到底：按钮可见，不盖住最后一个输入框（${JSON.stringify(bar)}）`);
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `编辑表单：没有一字一行、没有被裁的字（${JSON.stringify(lay)}）`);
    await page('__q("#panel .lc-editing .lc-cancel").click(); __q("#panel .cc-scroll").scrollTop = 0; 1');
    await sleep(50);
    // 撤销条显示期间打开编辑表单：撤销条挪到底部按钮条上面，「保存」「撤销」都点得到；关掉表单后回到原位
    await page(`showUndo('已删除客户 Lukas Becker', 'panel', () => {}); 1`);
    await sleep(50);
    const undoAt = () => page(`(() => {
      const u = document.querySelector('.undo'); if (!u) return null;
      const ur = u.getBoundingClientRect(); const bar = __q('#panel .lc-form-acts'); const br = bar && bar.getBoundingClientRect();
      const hit = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const x = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!x && (x === el || el.contains(x)); };
      return { bottom: Math.round(ur.bottom), top: Math.round(ur.top),
        overlap: !!br && ur.left < br.right && ur.right > br.left && ur.top < br.bottom && ur.bottom > br.top,
        gap: br ? Math.round(br.top - ur.bottom) : null,
        saveHit: hit(__q('#panel .lc-form-acts .lc-save')), cancelHit: hit(__q('#panel .lc-form-acts .lc-cancel')), undoHit: hit(u.querySelector('.undo-btn')),
        inScroll: ur.top >= __q('#panel .cc-scroll').getBoundingClientRect().top };
    })()`);
    const u0 = await undoAt();
    await page('__q("#panel .lc-edit").click(); 1');
    await sleep(100);
    let u1 = await undoAt();
    check(!!u1 && !u1.overlap && u1.gap >= 8 && u1.gap <= 12 && u1.saveHit && u1.cancelHit && u1.undoHit && u1.inScroll, `撤销条显示时打开编辑表单：撤销条在按钮条上面 8–12px，「保存」「取消」「撤销」都点得到（${JSON.stringify(u1)}）`);
    await shot('crm-undo-edit.png');
    await page('__q("#panel .cc-scroll").scrollTop = 1e6; 1');
    await sleep(80);
    u1 = await undoAt();
    check(!!u1 && !u1.overlap && u1.gap >= 8 && u1.gap <= 12 && u1.saveHit && u1.undoHit, `编辑表单滚到底：撤销条仍在按钮条上面（${JSON.stringify(u1)}）`);
    await page('__q("#panel .lc-editing .lc-cancel").click(); __q("#panel .cc-scroll").scrollTop = 0; 1');
    await sleep(100);
    const u2 = await undoAt();
    check(!!u2 && u2.bottom === u0.bottom && u2.top === u0.top, `关掉表单后撤销条回到原位（${JSON.stringify([u0, u2])}）`);
    await page('hideUndo(); 1');
    // 话术页 2026-12-04 去掉了：还发来 'replies' 时当翻译页，页签里也没有话术
    await page(`__app({ panelTab: 'replies' }); 1`);
    await sleep(100);
    check(await page('!!__q("#panel .dk-host") && ![...document.querySelectorAll("#panel .wb-tabs .tb-tab")].some((b) => b.textContent.includes("话术")) && __q("#panel .tb-tab.on").textContent === "翻译"'), '话术页没有了：发来 replies 当翻译页');
    await page(`__app({ panelTab: 'customers' }); 1`);
    await sleep(100);

    // ---------- 「AI 回复」页：和翻译页一样有那一条；客户资料页没有 ----------
    check(!(await page('!!__q("#panel .cc-strip")')), '客户资料页没有客户那一条（这一页本身就是这个客户）');
    await page(`__app({ panelTab: 'ai' }); 1`);
    await sleep(200);
    check(await page('!!__q("#panel .ar-host")') && (await page('[...document.getElementById("panel").children].map((e) => e.classList[0]).slice(0, 3).join()')) === 'wb-tabs,cc-strip,ar-host', 'AI 回复页也有客户那一条，在页签下面');
    await page(`__pushCrm({ customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); 1`);
    await sleep(50);
    check((await page('__text("#panel > .cc-strip")')) === 'Salon Schneider报价中下次跟进 明天' && (await page('document.querySelectorAll("#panel > .cc-strip").length')) === 1, 'AI 回复页上来了新的客户状态：那一条跟着换，不多出一条');
    // 那一条是一行字：没有底色、没有下横线，悬停才有淡底
    const look = await page('(() => { const el = __q("#panel > .cc-strip"); const cs = getComputedStyle(el); return { bg: cs.backgroundColor, line: cs.borderBottomWidth, h: el.getBoundingClientRect().height }; })()');
    check(look.bg === 'rgba(0, 0, 0, 0)' && look.line === '0px' && look.h <= 32, `那一条没有底色和下横线（${JSON.stringify(look)}）`);
    await page('window.__panelTabs = []; __q("#panel > .cc-strip").click(); 1');
    await sleep(50);
    check(JSON.stringify(await page('window.__panelTabs')) === '["customers"]', 'AI 回复页点那一条打开客户资料');
    lay = await page('__layout()');
    check(!lay.oneChar.length && !lay.clipped.length, `AI 回复页：没有一字一行、没有被裁的字（${JSON.stringify(lay)}）`);
    await shot('ai-tab.png');
    await page(`__app({ panelTab: 'translate' }); 1`);
    await sleep(200);
    check((await page('__text("#panel > .cc-strip .cc-sname")')) === 'Salon Schneider' && (await page('[...document.getElementById("panel").children].map((e) => e.classList[0]).slice(0, 3).join()')) === 'wb-tabs,cc-strip,dk-host', '回到翻译页：那一条还在页签下面');
    await shot('crm-strip.png');
    await page(`__app({ panelTab: 'customers' }); 1`);
    await sleep(100);

    // ---------- 换对话保持当前页签不回跳翻译 ----------
    await page('window.__panelTabs = []; __pushDock({ chatKey: "cccccccccccccccc", title: "Lucas Martin" }); 1');
    await sleep(50);
    check(JSON.stringify(await page('window.__panelTabs')) === '[]', '没在编辑：换对话也保持当前页签不踢回翻译');
    check(await page('!!__q("#panel .lc-loading-card") && !__q("#panel .lc-edit")'), 'B2：没在编辑时换对话立即清空旧客户并进入加载态，旧按钮不可误点');
    await page(`__pushCrm({ peer: '4915123456789', jid: '4915123456789@c.us', chatKey: 'cccccccccccccccc', title: 'Lucas Martin', customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); __app({ panelTab: 'customers' }); 1`);
    await sleep(100);
    await page('__q("#panel .lc-edit").click(); 1');
    await sleep(50);
    check(await page('!!__q("#panel .lc-editing")'), '点「编辑」打开表单');
    await page(`(() => { const t = __q('.lc-editing textarea'); t.focus(); for (const c of ' Ruft Freitag an.') { t.value += c; t.dispatchEvent(new Event('input', { bubbles: true })); } return 1; })()`);
    const typed = await page('__q(".lc-editing textarea").value');
    await page('window.__panelTabs = []; __pushDock({ chatKey: "bbbbbbbbbbbbbbbb", title: "Claire Martin" }); 1');
    await sleep(30);
    check(!(await page('!!__q("#panel .cc-scroll .lc-editing")')) && (await page('!!__q("#panel .cc-scroll .lc-loading-card")')), 'B2 & B3：切聊天瞬间立即关闭编辑表单、清空旧客户并进入加载态');
    await page(`(() => { const c = CrmFake.customer({ id: 'c-2002', peer: '33612345678', name: 'Beauté Martin', stage: '新客户', next_follow: '' }); c.card.facts[0].text = 'Beauté Martin'; __pushCrm({ peer: '33612345678', peerShown: '+33 6 12 34 56 78', region: 'FR', title: 'Claire Martin', customers: [c] }); return 1; })()`);
    await page(`__app({ panelTab: 'customers', accounts: [{ id: 'a1', name: 'Shop ', color: '#3b82f6' }] }); 1`); // 主进程推了新状态（sig 变了，会重画工作台）
    await sleep(150);
    check(!(await page('(window.__panelTabs || []).includes("translate")')), '编辑时换对话：不跳回翻译（不调 panelTab("translate")）');
    check(!(await page('!!__q("#panel .cc-scroll .lc-editing")')) && (await page('__text("#panel .lc-field[data-key=name] dd")')) === 'Beauté Martin', `换对话后旧表单已关闭且直接显示新对话客户（${await page('__text("#panel .lc-field[data-key=name] dd")')}）`);
    await page('window.__panelTabs = []; __pushDock({ chatKey: "dddddddddddddddd", title: "Oliver Brown" }); 1');
    await sleep(50);
    check(JSON.stringify(await page('window.__panelTabs')) === '[]', '表单关了以后换对话仍保持当前页签不踢回翻译');

    // ---------- 卡的 api 接到主进程 ----------
    await page(`__app({ panelTab: 'customers' }); __pushCrm({ customers: [CrmFake.customer({ next_follow: __tomorrow() })] }); 1`);
    await sleep(100);
    await page(`window.__crmReplies = [{ ok: true, customer: CrmFake.customer({ version: 4, next_follow: __tomorrow() }) }]; window.__copies = []; window.__links = []; window.__openOrders = []; 1`);
    await page('__q("#panel .lc-field[data-key=customerCode] .lc-copy").click(); __q("#panel .lc-field[data-key=website] a").click(); __q("#panel .lc-order").click(); 1');
    await page('__q("#panel .lc-sched-act").click(); 1');
    await sleep(30);
    await page('[...document.querySelectorAll("#panel .lc-seg button")].find((b) => b.textContent.trim() === "3 天后").click(); 1');
    await sleep(100);
    const wired = await page('({ copies: window.__copies, links: window.__links, orders: window.__openOrders, calls: window.__crmCalls })');
    check(JSON.stringify(wired.copies) === '["C2026-0211"]' && JSON.stringify(wired.links) === '["https://salon-schneider.example/"]' && JSON.stringify(wired.orders) === '["c-1001"]', '复制走 panelCopy、网址走 openLink、「新建订单」走 crmOpenOrder');
    const sv = wired.calls && wired.calls.at(-1);
    check(!!sv && sv[0] === 'crmSave' && sv[1].id === 'c-1001' && sv[1].version === 3 && Object.keys(sv[1].fields).join() === 'next_follow' && 'next_follow' in sv[1].base && sv[1].peer === '4915123456789', `保存走 crmSave，带 id、version、改了的字段、base、peer（${JSON.stringify(sv)}）`);

    // ---------- R1 Blocker 2：crm:state 先于 dock:state 到达（切账号 / 轻量切聊 / peerClock 抢先），绝不永久卡死 loading ----------
    // 1) 切账号：crm:state 先到 a2，dock:state 后到 a2
    await page(`(() => {
      const c2 = CrmFake.customer({ id: 'c-a2', peer: '33612345678', name: 'Atelier Lyon' });
      c2.card.facts[0].text = 'Atelier Lyon';
      __app({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }, { id: 'a2', name: 'Paris', color: '#10b981' }], activeId: 'a2', panelTab: 'customers' });
      __pushCrm({ accountId: 'a2', peer: '33612345678', jid: '33612345678@c.us', chatKey: '33612345678@c.us', title: 'Claire Martin', phase: 'ready', customers: [c2] });
      __pushDock({ accountId: 'a2', chatKey: 'hash-lyon-01', title: 'Claire Martin' });
      return 1;
    })()`);
    await sleep(60);
    check(!(await page('!!__q("#panel .lc-loading-card")')) && (await page('__text("#panel .lc-field[data-key=name] dd")')) === 'Atelier Lyon', 'Blocker 2（切账号）：crm:state 先于 dock:state 到达时绝不误锁 loading');

    // 2) peerClock 抢先于 floatTick：同账号切聊 crm:state 已 ready 到达，随后迟到的 dock:state 不误锁
    await page(`(() => {
      const c3 = CrmFake.customer({ id: 'c-a3', peer: '447700900111', name: 'London Hair Co' });
      c3.card.facts[0].text = 'London Hair Co';
      __pushCrm({ accountId: 'a2', peer: '447700900111', jid: '447700900111@c.us', chatKey: '447700900111@c.us', title: 'Oliver Brown', phase: 'ready', customers: [c3] });
      __pushDock({ accountId: 'a2', chatKey: 'hash-london-02', title: 'Oliver Brown' });
      return 1;
    })()`);
    await sleep(60);
    check(!(await page('!!__q("#panel .lc-loading-card")')) && (await page('__text("#panel .lc-field[data-key=name] dd")')) === 'London Hair Co', 'Blocker 2（peerClock 抢先）：crm:state 先到 ready 后 dock:state 迟到不误锁');

    // 3) 轻量切聊：即使标题不一致触发了瞬时 switching，crmSyncAfterSwitch 拉到主进程更大 seq 的 ready 权威态必立即解开
    await page(`(() => {
      const c4 = CrmFake.customer({ id: 'c-a4', peer: '491709998888', name: 'Munich Studio' });
      c4.card.facts[0].text = 'Munich Studio';
      window.__cs += 5;
      window.__crm = CrmFake.state({ seq: window.__cs, accountId: 'a2', peer: '491709998888', jid: '491709998888@c.us', chatKey: '491709998888@c.us', title: 'Hannah', phase: 'ready', customers: [c4] });
      __pushDock({ accountId: 'a2', chatKey: 'hash-munich-03', title: 'Hannah M.' });
      return 1;
    })()`);
    await sleep(80);
    check(!(await page('!!__q("#panel .lc-loading-card")')) && (await page('__text("#panel .lc-field[data-key=name] dd")')) === 'Munich Studio', 'Blocker 2（轻量切聊兜底）：crmSyncAfterSwitch 拉回权威 ready 态后立即解开 switching');

    check(!errs.length, `页面没有报错（${errs.join(' | ')}）`);
  } catch (e) {
    failures += 1;
    console.log(`失败：${e && e.stack || e}`);
  }
  fs.writeSync(2, failures ? `check-crm-panel FAIL ${failures}\n` : 'check-crm-panel OK\n');
  app.exit(failures ? 1 : 0);
});
