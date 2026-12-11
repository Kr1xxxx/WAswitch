// 自检：客户资料聊天自动识别、老客「从聊天补全」、后台静默发现与跨页签提示点 UI（350px 工作台）。
// 用法：xvfb-run -a -s "-screen 0 1920x2000x24" npx electron --no-sandbox scripts/check-crm-extract-ui.js
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    show: true, x: 0, y: 0, width: 900, height: 600, useContentSize: true,
    webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false },
  });
  const wc = w.webContents;
  const errs = [];
  wc.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  const page = (code) => wc.executeJavaScript(code);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
    await page(fs.readFileSync(path.join(__dirname, 'fixtures', 'crm-states.js'), 'utf8'));
    await page('document.fonts.ready.then(() => 1)');

    // 注入可编程的 crmExtract / crmExtractAbort / crmWatchDismiss 替身
    await page(`(() => {
      window.__extCalls = [];
      window.__extReplies = [];
      window.__extAborts = 0;
      window.__watchDismisses = [];
      const origWa = window.wa;
      window.wa = new Proxy(origWa, {
        get(t, k) {
          if (k === 'crmExtract') return (req) => {
            window.__extCalls.push(JSON.parse(JSON.stringify(req)));
            const r = window.__extReplies.shift();
            return typeof r === 'function' ? r(req) : Promise.resolve(r || { ok: false, silent: true, fields: {} });
          };
          if (k === 'crmExtractAbort') return () => { window.__extAborts += 1; };
          if (k === 'crmWatchDismiss') return (req) => { window.__watchDismisses.push(JSON.parse(JSON.stringify(req))); return Promise.resolve(true); };
          return t[k];
        },
      });
      window.__app = (over) => window.__cbs.state({
        accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }],
        groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'customers', platform: 'linux', collapsed: false, ...over,
      });
      window.__cs = 10;
      window.__pushCrm = (over) => {
        window.__cs += 1;
        const st = CrmFake.state({
          seq: window.__cs,
          jid: '4915123456789@c.us',
          can: { save: true, create: true, editable: [...CrmFake.EDITABLE, 'product_type'] },
          ...over,
        });
        if (st.customers && st.customers.length) st.customers.forEach((c) => { if (!('product_type' in c)) c.product_type = ''; });
        window.__crm = st;
        window.__cbs.crm(JSON.parse(JSON.stringify(st)));
        return st;
      };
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
        for (const e of panel.querySelectorAll('button, dt, .lc-label, .lc-fill-lbl, .lc-watch-tag, .tb-tab, .lc-head h3')) {
          if (!e.getClientRects().length) continue;
          const cs = getComputedStyle(e);
          if (cs.textOverflow === 'ellipsis' || cs.display === 'inline') continue;
          const r = e.getBoundingClientRect();
          if (e.scrollWidth > e.clientWidth + 1 || r.right > pr.right + 0.5) clipped.push(e.textContent.trim().slice(0, 20));
        }
        return { oneChar, clipped, pw: Math.round(pr.width) };
      };
      return 1;
    })()`);

    // ---------- 1. 新客建档自动预填 + dirtyFields 防覆盖 + 不自动保存 ----------
    await page(`__app({ panelTab: 'customers' }); __pushCrm({ peer: '447700900999', jid: '447700900999@c.us', peerShown: '+44 7700 900999', title: '+44 7700 900999', customers: [] }); 1`);
    await sleep(120);
    await page(`window.__resolveCreate = null; window.__extReplies.push(() => new Promise((r) => { window.__resolveCreate = r; })); window.__crmCalls = []; 1`);
    await page(`document.querySelector('#panel .lc-create').click(); 1`);
    await sleep(100);
    check(await page(`!!document.querySelector('.lc-creating') && !!document.querySelector('.lc-extract-stat')`), '新建表单展示「正在识别聊天信息…」状态行');
    // 用户在识别途中手改品牌名（标记 dirty）
    await page(`(() => { const i = document.querySelector('.lc-creating .lc-in[aria-label="品牌名"]'); i.focus(); for (const ch of 'My Own Salon') { i.value += ch; i.dispatchEvent(new Event('input', { bubbles: true })); } return 1; })()`);
    // 迟到的提取结果回来
    await page(`window.__resolveCreate({ ok: true, source: 'ai', fields: { name: 'AI Overwrite Salon', contact: 'Anna Weber', email: 'anna@weber-studio.example', payment_email: 'billing@weber-studio.example', address: '10 Oxford St, London', payment_method: 'PayPal', product_type: '睫毛', note: 'Wants lash samples' } }); 1`);
    await sleep(80);
    check(!(await page(`!!document.querySelector('.lc-extract-stat')`)), '提取完成后状态行自然消失');
    check(await page(`document.querySelector('.lc-creating .lc-in[aria-label="品牌名"]').value === 'My Own Salon'`), 'dirtyFields 保护生效：用户手改的品牌名不被迟到提取覆盖');
    check(await page(`document.querySelector('.lc-creating .lc-in[aria-label="联系人"]').value === 'Anna Weber' && document.querySelector('.lc-creating .lc-in[aria-label="邮箱"]').value === 'anna@weber-studio.example' && document.querySelector('.lc-creating .lc-in[aria-label="付款邮箱"]').value === 'billing@weber-studio.example' && document.querySelector('.lc-creating .lc-pill.on')?.textContent.trim() === '密排'`), '未触碰字段自动预填并展开「更多」，旧值睫毛平滑归一为密排');
    check(await page(`JSON.stringify([...document.querySelectorAll('.lc-creating .lc-ce[data-key="product_type"] .lc-pill')].map((b) => b.textContent.trim())) === JSON.stringify(['密排', '假发', '对毛'])`), '产品类型选项顺序为「密排、假发、对毛」');
    check(await page(`window.__crmCalls.length === 0`), '仅预填，绝不自动保存');
    // 手动点击「存到来财」透传 email / payment_email / product_type
    await page(`window.__crmReplies = [{ ok: true, created: true, customer: CrmFake.customer({ id: 'c-new', name: 'My Own Salon', peer: '447700900999' }) }]; document.querySelector('.lc-creating .lc-save').click(); 1`);
    await sleep(80);
    const createdReq = await page(`window.__crmCalls.find((x) => x[0] === 'crmCreate')?.[1] || null`);
    check(!!createdReq && createdReq.name === 'My Own Salon' && createdReq.fields.email === 'anna@weber-studio.example' && createdReq.fields.payment_email === 'billing@weber-studio.example' && createdReq.fields.product_type === '密排', '手动保存时完整透传 email / payment_email / 归一后的 product_type');

    // ---------- 2. 老客「从聊天补全」：差分确认、逐项勾选采纳、无新资料提示 ----------
    await page(`__pushCrm({ customers: [CrmFake.customer({ email: 'emma@salon-schneider.example', product_type: '' })] }); 1`);
    await sleep(80);
    check(await page(`!!document.querySelector('#panel .lc-fill') && document.querySelector('#panel .lc-fill').textContent.trim() === '从聊天补全'`), '已建档老客卡片展示「从聊天补全」按钮');
    let lay = await page(`__layout()`);
    check(!lay.oneChar.length && !lay.clipped.length, `带「从聊天补全」按钮 350px 不裁切不折行（${JSON.stringify(lay)}）`);

    // 触发补全：含同值邮箱（应过滤）+ 新付款邮箱 + 新产品类型
    await page(`window.__extReplies.push({ ok: true, source: 'ai', fields: { email: 'EMMA@salon-schneider.example', payment_email: 'finance@salon-schneider.example', product_type: '假发' } }); window.__crmCalls = []; document.querySelector('#panel .lc-fill').click(); 1`);
    await sleep(80);
    const fillKeys = await page(`[...document.querySelectorAll('.lc-fill-item')].map((e) => e.dataset.key)`);
    check(JSON.stringify(fillKeys) === JSON.stringify(['payment_email', 'product_type']), `补全确认区仅列新增/变更项，过滤同值项（${JSON.stringify(fillKeys)}）`);
    lay = await page(`__layout()`);
    check(!lay.oneChar.length && !lay.clipped.length, `补全确认区 350px 不裁切不折行（${JSON.stringify(lay)}）`);
    // 取消勾选 product_type，仅采纳所选 payment_email
    await page(`document.querySelector('.lc-fill-item[data-key="product_type"] input').click(); 1`);
    await sleep(30);
    await page(`window.__crmReplies = [{ ok: true, customer: CrmFake.customer({ version: 4, payment_email: 'finance@salon-schneider.example' }) }]; document.querySelector('.lc-fill-apply').click(); 1`);
    await sleep(80);
    const fillSave = await page(`window.__crmCalls.find((x) => x[0] === 'crmSave')?.[1] || null`);
    check(!!fillSave && JSON.stringify(fillSave.fields) === JSON.stringify({ payment_email: 'finance@salon-schneider.example' }) && !(await page(`!!document.querySelector('.lc-fill-box')`)), '「采纳所选」只保存勾选字段并关闭确认区');

    // 无新资料提示
    await page(`window.__extReplies.push({ ok: true, source: 'local', fields: { email: 'emma@salon-schneider.example' } }); document.querySelector('#panel .lc-fill').click(); 1`);
    await sleep(80);
    check(await page(`document.querySelector('#panel .lc-note')?.textContent.trim() === '聊天里暂未发现新资料'`), '无新增/变更字段时给出克制轻提示');

    // ---------- 3. 后台静默发现提示条 + 非当前页签提示点 + 一键采纳 & 忽略 ----------
    await page(`__app({ panelTab: 'translate' }); 1`);
    await sleep(80);
    await page(`__pushCrm({
      customers: [CrmFake.customer({ version: 4 })],
      watch: {
        accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 4,
        items: [{ key: 'email', label: '邮箱', hintTitle: '聊到新邮箱', current: 'emma@salon-schneider.example', value: 'studio@salon-schneider.example' }],
      },
    }); 1`);
    await sleep(80);
    check(await page(`!!document.querySelector('#panel .wb-tabs .tb-tab[data-tab="customers"] .lc-watch-dot')`), '不在客户资料页签时右上挂 6px 轻量提示点');
    await page(`__app({ panelTab: 'customers' }); 1`);
    await sleep(80);
    check(!(await page(`!!document.querySelector('#panel .wb-tabs .tb-tab[data-tab="customers"] .lc-watch-dot')`)), '切回客户资料页签后提示点消失');
    check(await page(`!!document.querySelector('.lc-watch') && document.querySelector('.lc-watch-tag')?.textContent.trim() === '聊到新邮箱' && document.querySelector('.lc-watch-val')?.textContent.trim() === 'studio@salon-schneider.example'`), '客户资料卡顶部渲染柔和提示条');
    lay = await page(`__layout()`);
    check(!lay.oneChar.length && !lay.clipped.length, `后台发现提示条 350px 不裁切不折行（${JSON.stringify(lay)}）`);

    // 点击「一键采纳」调用保存并关闭提示条
    await page(`window.__crmCalls = []; window.__crmReplies = [{ ok: true, customer: CrmFake.customer({ version: 5, email: 'studio@salon-schneider.example' }) }]; document.querySelector('.lc-watch-adopt').click(); 1`);
    await sleep(80);
    const watchSave = await page(`window.__crmCalls.find((x) => x[0] === 'crmSave')?.[1] || null`);
    check(!!watchSave && watchSave.id === 'c-1001' && JSON.stringify(watchSave.fields) === JSON.stringify({ email: 'studio@salon-schneider.example' }) && !(await page(`!!document.querySelector('.lc-watch')`)), '点击「一键采纳」保存新邮箱并关闭提示条');

    // 点击「忽略」记录忽略态并立即隐藏
    await page(`__pushCrm({
      customers: [CrmFake.customer({ version: 5 })],
      watch: {
        accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 5,
        items: [{ key: 'address', label: '地址', hintTitle: '聊到新地址', current: '', value: 'Unter den Linden 10, Berlin' }],
      },
    }); 1`);
    await sleep(60);
    await page(`document.querySelector('.lc-watch-dismiss').click(); 1`);
    await sleep(60);
    check(!(await page(`!!document.querySelector('.lc-watch')`)) && await page(`window.__watchDismisses.length === 1 && window.__watchDismisses[0].items[0].key === 'address'`), '点击「忽略」调用 crmWatchDismiss 并隐藏提示条');

    // ---------- 4. [B-2] 新客表单英文国家全称/未知值不产生 extra 且不覆写已有有效国家 ----------
    await page(`__pushCrm({ peer: '4915199998888', jid: '4915199998888@c.us', region: 'DE', peerShown: '+49 151 9999 8888', title: '+49 151 9999 8888', customers: [] }); 1`);
    await sleep(60);
    await page(`window.__extReplies.push({ ok: true, source: 'ai', fields: { country: 'Germany' } }); document.querySelector('#panel .lc-create').click(); 1`);
    await sleep(100);
    check(await page(`document.querySelector('.lc-creating .lc-sel').value === '德国' && ![...document.querySelectorAll('.lc-creating .lc-sel option')].some((o) => o.value === 'Germany')`), '[B-2] 英文 Germany 归一为标准「德国」且无英文 extra 项');
    await page(`document.querySelector('.lc-creating .lc-cancel').click(); 1`);
    await sleep(40);
    await page(`window.__extReplies.push({ ok: true, source: 'ai', fields: { country: 'Atlantis' } }); document.querySelector('#panel .lc-create').click(); 1`);
    await sleep(100);
    check(await page(`document.querySelector('.lc-creating .lc-sel').value === '德国'`), '[B-2] 无法映射的未知国家字符串不覆写已预填的「德国」');
    await page(`document.querySelector('.lc-creating .lc-cancel').click(); 1`);
    await sleep(40);

    // ---------- 5. [I-1] 渲染层 fill 异步返回前权限撤销不弹窗、不误报 ----------
    await page(`__pushCrm({ peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 5 })] }); 1`);
    await sleep(60);
    await page(`window.__resolveFill = null; window.__extReplies.push(() => new Promise((r) => { window.__resolveFill = r; })); document.querySelector('#panel .lc-fill').click(); 1`);
    await sleep(40);
    await page(`__pushCrm({ peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 5 })], can: { save: false, create: false, editable: [] } }); 1`);
    await sleep(30);
    await page(`window.__resolveFill({ ok: true, source: 'ai', fields: { email: 'late@salon-schneider.example' } }); 1`);
    await sleep(60);
    check(!(await page(`!!document.querySelector('.lc-fill-box')`)) && !(await page(`!!document.querySelector('#panel .lc-note')`)), '[I-1] fill 回调发现无编辑权限后不打开确认区也不误提示');

    // ---------- 6. [I-2] adoptWatch 切走再切回仍保持单飞禁用，防重复调用 api.save ----------
    const watchA = `{ accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 6, items: [{ key: 'email', label: '邮箱', hintTitle: '聊到新邮箱', current: '', value: 'singleflight@salon-schneider.example' }] }`;
    await page(`__pushCrm({ watchSessionEpoch: 1, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 6 })], watch: ${watchA} }); 1`);
    await sleep(60);
    await page(`window.__crmCalls = []; window.__resolveAdopt = null; window.__crmReplies = [() => new Promise((r) => { window.__resolveAdopt = r; })]; document.querySelector('.lc-watch-adopt').click(); 1`);
    await sleep(40);
    // 切到客户 B 再切回客户 A
    await page(`__pushCrm({ watchSessionEpoch: 1, peer: '33612345678', jid: '33612345678@c.us', customers: [CrmFake.customer({ id: 'c-2002', name: 'Beauté Martin', peer: '33612345678', version: 2 })], watch: null }); 1`);
    await sleep(40);
    await page(`__pushCrm({ watchSessionEpoch: 1, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 6 })], watch: ${watchA} }); 1`);
    await sleep(40);
    check(await page(`document.querySelector('.lc-watch-adopt').disabled === true`), '[I-2] 切走再切回后 A 客户「一键采纳」仍保持禁用');
    await page(`document.querySelector('.lc-watch-adopt').click(); 1`);
    await sleep(30);
    check(await page(`window.__crmCalls.filter((x) => x[0] === 'crmSave').length === 1`), '[I-2] 切回再次点击不会重复触发 api.save');
    await page(`window.__resolveAdopt({ ok: true, customer: CrmFake.customer({ version: 7, email: 'singleflight@salon-schneider.example' }) }); 1`);
    await sleep(60);
    check(!(await page(`!!document.querySelector('.lc-watch')`)), '[I-2] 原保存完成后正常关闭提示条');

    // ---------- 7. [I-3] watchSessionEpoch 变化同步清空 localDismissed，且 localDismissed 有 500 上限 ----------
    const watchD = `{ accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 7, items: [{ key: 'address', label: '地址', hintTitle: '聊到新地址', current: '', value: 'Kurfürstendamm 99, Berlin' }] }`;
    await page(`__pushCrm({ watchSessionEpoch: 1, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 7 })], watch: ${watchD} }); 1`);
    await sleep(40);
    await page(`document.querySelector('.lc-watch-dismiss').click(); 1`);
    await sleep(40);
    check(!(await page(`!!document.querySelector('.lc-watch')`)), '[I-3] 同一会话代次内忽略后保持隐藏');
    // 主进程锁屏/重登导致 watchSessionEpoch 递增 -> 清空 localDismissed，提示重新可见
    await page(`__pushCrm({ watchSessionEpoch: 2, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 7 })], watch: ${watchD} }); 1`);
    await sleep(40);
    check(await page(`!!document.querySelector('.lc-watch')`), '[I-3] watchSessionEpoch 变化后清空 localDismissed');
    // 500 条 FIFO 上限验证：连续忽略 501 条不同地址，第 1 条被淘汰可重新显示，第 501 条仍隐藏
    await page(`(() => {
      for (let i = 0; i < 501; i += 1) {
        __pushCrm({
          watchSessionEpoch: 2, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 7 })],
          watch: { accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 7,
            items: [{ key: 'address', label: '地址', hintTitle: '聊到新地址', current: '', value: 'Street ' + i + ', Berlin' }] },
        });
        const btn = document.querySelector('.lc-watch-dismiss');
        if (btn) btn.click();
      }
      return 1;
    })()`);
    await sleep(40);
    await page(`__pushCrm({
      watchSessionEpoch: 2, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 7 })],
      watch: { accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 7,
        items: [{ key: 'address', label: '地址', hintTitle: '聊到新地址', current: '', value: 'Street 0, Berlin' }] },
    }); 1`);
    await sleep(30);
    const evictedShown = await page(`!!document.querySelector('.lc-watch')`);
    await page(`__pushCrm({
      watchSessionEpoch: 2, peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 7 })],
      watch: { accountId: 'a1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 7,
        items: [{ key: 'address', label: '地址', hintTitle: '聊到新地址', current: '', value: 'Street 500, Berlin' }] },
    }); 1`);
    await sleep(30);
    const latestHidden = !(await page(`!!document.querySelector('.lc-watch')`));
    check(evictedShown && latestHidden, '[I-3] localDismissed 严格限 500 条 FIFO 淘汰');

    // ---------- 8. 产品类型默认值、假发权限过滤与历史值回填不丢值 ----------
    // 8.1 无假发权限（productLine.wig = false）新建：默认选中密排，仅见 ['密排', '对毛']；打开后切到 chat:'none' 再展开「更多」仍不露出假发
    await page(`__pushCrm({ peer: '447700900888', jid: '447700900888@c.us', peerShown: '+44 7700 900888', title: 'No Wig Salon', customers: [], productLine: { wig: false } }); 1`);
    await sleep(60);
    await page(`window.__extReplies.push({ ok: true, source: 'ai', fields: { product_type: '假发' } }); document.querySelector('#panel .lc-create').click(); 1`);
    await sleep(80);
    // 模拟表单打开期间同对话推来不含 productLine 的更新后再展开「更多」，仍不露出假发；切到 chat: 'none' 时立即自动关闭表单防串客
    await page(`__pushCrm({ peer: '447700900888', jid: '447700900888@c.us', peerShown: '+44 7700 900888', title: 'No Wig Salon', customers: [] }); 1`);
    await sleep(40);
    await page(`const fb = document.querySelector('.lc-creating .lc-foldbtn'); if (fb && fb.getAttribute('aria-expanded') === 'false') fb.click(); 1`);
    await sleep(40);
    check(await page(`JSON.stringify([...document.querySelectorAll('.lc-creating .lc-ce[data-key="product_type"] .lc-pill')].map((b) => b.textContent.trim())) === JSON.stringify(['密排', '对毛'])`), '无假发权限仅见「密排、对毛」（同对话刷新不含 productLine 后展开更多仍不露出假发）');
    check(await page(`document.querySelector('.lc-creating .lc-ce[data-key="product_type"] .lc-pill.on')?.textContent.trim() === '密排'`), '新建默认选中「密排」，无假发权限时 AI 返回假发不覆盖');
    await page(`__pushCrm({ chat: 'none', peer: '', jid: '', customers: [] }); 1`);
    await sleep(40);
    check(!(await page(`!!document.querySelector('.lc-creating')`)), 'B3：切离对话（chat: none）时新建表单自动安全关闭');

    // 8.2 老客带历史值「睫毛」打开编辑：自动高亮「密排」，只改备注保存时不丢值不发 product_type
    await page(`__pushCrm({ peer: '4915123456789', jid: '4915123456789@c.us', customers: [CrmFake.customer({ version: 8, product_type: '睫毛', note: 'old note' })] }); 1`);
    await sleep(60);
    await page(`document.querySelector('#panel .lc-edit').click(); 1`);
    await sleep(60);
    check(await page(`document.querySelector('.lc-editing .lc-ce[data-key="product_type"] .lc-pill.on')?.textContent.trim() === '密排'`), '老客历史值「睫毛」编辑态平滑高亮「密排」');
    check(await page(`document.querySelector('.lc-editing .lc-save').disabled === true`), '未做任何修改时保存按钮保持禁用');
    await page(`window.__crmCalls = []; window.__crmReplies = [{ ok: true, customer: CrmFake.customer({ version: 9, product_type: '睫毛', note: 'updated note' }) }]; const ta = document.querySelector('.lc-editing .lc-ta'); ta.value = 'updated note'; ta.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.lc-editing .lc-save').click(); 1`);
    await sleep(80);
    const editLegacySave = await page(`window.__crmCalls.find((x) => x[0] === 'crmSave')?.[1] || null`);
    check(!!editLegacySave && JSON.stringify(editLegacySave.fields) === JSON.stringify({ note: 'updated note' }), '只改备注保存时不误清空或覆盖历史产品类型');

    // 8.3 无假发权限但老客已存「假发」：编辑态保留已存老值选项且高亮，不丢值
    await page(`__pushCrm({ peer: '4915123456789', jid: '4915123456789@c.us', productLine: { wig: false }, customers: [CrmFake.customer({ version: 9, product_type: '假发' })] }); 1`);
    await sleep(60);
    await page(`document.querySelector('#panel .lc-edit').click(); 1`);
    await sleep(60);
    check(await page(`JSON.stringify([...document.querySelectorAll('.lc-editing .lc-ce[data-key="product_type"] .lc-pill')].map((b) => b.textContent.trim())) === JSON.stringify(['密排', '对毛', '假发']) && document.querySelector('.lc-editing .lc-ce[data-key="product_type"] .lc-pill.on')?.textContent.trim() === '假发'`), '无假发权限但老客已存假发时，编辑态保留该值不丢值');
    await page(`document.querySelector('.lc-editing .lc-cancel').click(); 1`);
    await sleep(40);

    check(!errs.length, `页面零报错（${errs.join(' | ')}）`);
  } catch (e) {
    failures += 1;
    console.log(`失败：${e && e.stack || e}`);
  }
  fs.writeSync(2, failures ? `check-crm-extract-ui FAIL ${failures}\n` : 'check-crm-extract-ui OK\n');
  app.exit(failures ? 1 : 0);
});
