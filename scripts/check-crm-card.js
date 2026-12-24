// 自检：来财客户卡（src/shell/crm-card.js）在 350px 宽的工作台里怎么画、怎么改、怎么新建。
// 真的 crm-card.js 和样式 + 假数据（fixtures/crm-card.html、crm-states.js），api 是替身，不连来财。
// 用法：xvfb-run -a -s "-screen 0 1920x2000x24" npx electron --no-sandbox scripts/check-crm-card.js
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, x: 0, y: 0, width: 900, height: 600, webPreferences: { sandbox: true, contextIsolation: true } });
  const wc = win.webContents;
  try {
    await win.loadFile(path.join(__dirname, 'fixtures', 'crm-card.html'));
    const js = (f, ...a) => wc.executeJavaScript(`(${f})(${a.map((x) => JSON.stringify(x)).join(',')})`);
    const page = (code) => wc.executeJavaScript(code);
    const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
    await page('document.fonts.ready.then(() => 1)');
    const reset = () => page('window.__calls = []; window.__replies = []; window.__refreshTo = null; try { localStorage.clear(); } catch (e) {} true');
    const mk = async (code) => { await reset(); await page(`mk(${code})`); await wait(); };
    const has = (sel) => js((s) => !!document.querySelector(s), sel);
    const texts = (sel) => js((s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim()), sel);
    const calls = (kind) => js((k) => window.__calls.filter((c) => !k || c[0] === k).map((c) => c[1]), kind);
    const click = (sel) => js((s) => { const e = document.querySelector(s); if (!e) return false; e.click(); return true; }, sel);
    const clickText = (sel, t) => js((s, t) => { const e = [...document.querySelectorAll(s)].find((x) => x.textContent.trim() === t); if (!e) return false; e.click(); return true; }, sel, t);
    const type = (sel, text) => js((s, t) => { const i = document.querySelector(s); i.focus(); for (const ch of t) { i.value += ch; i.dispatchEvent(new Event('input', { bubbles: true })); } return true; }, sel, text);
    const setVal = (sel, v) => js((s, v) => { const i = document.querySelector(s); i.focus(); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); return true; }, sel, v);
    const key = (sel, init) => js((s, init) => { const i = document.querySelector(s); i.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init))); return true; }, sel, init);
    // 一字一行：某段两个字以上的文字，排出来的行数和字数一样
    const oneCharLines = () => js(() => {
      const bad = [];
      const walker = document.createTreeWalker(document.getElementById('host'), NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n.textContent.trim();
        if (t.length < 2 || !n.parentElement || !n.parentElement.getClientRects().length) continue;
        const r = document.createRange(); r.selectNodeContents(n);
        const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
        if (tops.size >= t.length) bad.push(t);
      }
      return bad;
    });
    const F = 'CrmFake';

    // ---------- 只照 card 画 ----------
    await mk(`${F}.state()`);
    check(await has('.lc-pin'), '有永久备注');
    check(JSON.stringify(await texts('.lc-summary .lc-facts .lc-field dt')) === JSON.stringify(['品牌名', '客户名', '客户等级', '跟进人', '国家地区', '客户编号', '当地时间', '创建时间', '客户阶段', '客户来源', '公司网址', '标签']), '客户资料按 card.facts 的顺序画');
    check(!(await has('.lc-flag, img')), '国家地区不画国旗，只有字');
    check((await texts('.lc-field[data-key=createdAt] dd'))[0] === '10/07 02:00（Lukas）', '创建时间后面小字（Lukas）');
    check(await js(() => { const s = document.querySelector('.lc-field[data-key=level] svg.lc-level'); return !!s && s.querySelector('circle').style.fill === 'var(--lai-level-a)' && s.textContent === 'A'; }), '客户等级画 A 级圆标');
    await page(`(() => { const s = ${F}.state(); s.customers[0].card.facts = s.customers[0].card.facts.filter((r) => r.key !== 'customerCode'); s.customers[0].card.contacts[0].rows = s.customers[0].card.contacts[0].rows.filter((r) => r.key !== 'address'); card.update(s); return 1; })()`);
    check(!(await has('.lc-field[data-key=customerCode]')), 'card 里删掉客户编号这一行，卡上也没有了');
    check(!(await has('.lc-cfield[data-key=address]')) && await has('.lc-cfield[data-key=contactTitle]'), 'card 里删掉联系人地址，卡上也没有了，别的行还在');
    await page(`card.update(${F}.state()); 1`);
    check(await has('.lc-field[data-key=customerCode]'), '加回来又画上');
    check((await texts('.lc-more')).join() === '展开更多资料（8）' && !(await has('.lc-more-wrap .lc-facts')), '更多资料默认收起，写条数');
    await click('.lc-more');
    check((await texts('.lc-more')).join() === '收起更多资料' && (await texts('.lc-more-wrap dt')).length === 8, '点开显示 more 的 8 行');
    check(await page("localStorage.getItem('crmCard.more') === '1'"), '开合记住');
    check(JSON.stringify(await texts('.lc-contacts .lc-contact-title')) === JSON.stringify(['Emma Schneider', 'Jonas Weber']), '联系人：只写名字，第一位不标「主」');
    check((await texts('.lc-contacts .lc-toggle')).join() === '联系人（2）', '联系人（2）');
    await click('.lc-contacts .lc-toggle');
    check(!(await has('.lc-contact')) && await page("localStorage.getItem('crmCard.contacts') === '0'"), '联系人能收起，记住');
    await click('.lc-contacts .lc-toggle');
    check((await js(() => document.querySelectorAll('.lc-cfield[data-key=phone] .lc-copyrow').length)) === 2, '联系电话一行一个，各带复制');
    // 2026-12-14：有图标的行只画图标，名称留给读屏（dt 里视觉隐藏）和悬停提示；邮箱在 350px 里完整显示
    const iconRows = await js(() => [...document.querySelector('.lc-contacts .lc-contact').querySelectorAll('.lc-cfield')].map((r) => {
      const dt = r.querySelector('dt'); const vh = dt && dt.querySelector('.lc-vh');
      return { name: dt ? dt.textContent.trim() : '', ok: !!dt && !!dt.querySelector('svg') && !!vh && vh.getBoundingClientRect().width <= 1 && dt.title === vh.textContent && dt.getBoundingClientRect().width <= 16.5 };
    }));
    check(iconRows.every((r) => r.ok) && JSON.stringify(iconRows.map((r) => r.name)) === JSON.stringify(['邮箱', '联系电话', '地址', '职位']), `联系人有图标的行只显示图标，读屏和悬停仍有「邮箱」「联系电话」「地址」「职位」（${JSON.stringify(iconRows)}）`);
    check(await js(() => { const r = (k) => document.querySelector(`.lc-contact .lc-cfield[data-key=${k}] dd`).getBoundingClientRect().left; const l = r('email'); return ['phone', 'address', 'contactTitle'].every((k) => Math.abs(r(k) - l) < 0.5); }), '联系人各行的值左边对齐');
    check(await js(() => [...document.querySelectorAll('.lc-cfield[data-key=email] .lc-copyrow > span')].every((e) => e.scrollWidth <= e.clientWidth && getComputedStyle(e).textOverflow !== 'ellipsis' && e.getClientRects().length === 1 && e.getBoundingClientRect().height <= 21)), '联系人邮箱（emma@salon-schneider.example）在 350px 里一行完整显示，没被截断');
    await page(`(() => { const s = ${F}.state(); s.customers[0].card.contacts[0].rows = [{ key: 'email', label: '邮箱', items: ['procurement.department.head@salon-schneider-friseurbedarf.example'] }, { key: 'website', label: '网站', text: 'salon-schneider.example' }]; card.update(s); return 1; })()`);
    await wait();
    check(await js(() => { const e = document.querySelector('.lc-cfield[data-key=email] .lc-copyrow > span'); return e.scrollWidth <= e.clientWidth && getComputedStyle(e).textOverflow !== 'ellipsis' && e.getBoundingClientRect().height > 30 && e.textContent.endsWith('.example'); }), '更长的邮箱折行显示，不用省略号');
    check(await js(() => { const r = document.querySelector('.lc-cfield[data-key=website]'); const dt = r.querySelector('dt'); const dd = r.querySelector('dd'); const em = document.querySelector('.lc-cfield[data-key=email] dd');
      return !dt.querySelector('svg') && dt.textContent === '网站' && dt.getBoundingClientRect().width > 16 && dt.getBoundingClientRect().bottom <= dd.getBoundingClientRect().top + 0.5 && Math.abs(dt.getBoundingClientRect().left - em.getBoundingClientRect().left) < 0.5 && Math.abs(dd.getBoundingClientRect().left - em.getBoundingClientRect().left) < 0.5; }), '没有图标的行照常写名称（在值上面），和别的行的值左对齐');
    await page(`card.update(${F}.state()); 1`);
    await wait();
    check(!(await has('.lc-contacts .lc-ghost')), '联系人旁边没有别的按钮');
    await click('.lc-field[data-key=customerCode] .lc-copy');
    await click('.lc-field[data-key=website] a');
    check(await has('.lc-order') && (await texts('.lc-order')).join() === '新建订单', '已识别客户资料卡显示「新建订单」按钮');
    // 2026-12-13：标题行只留「从聊天补全」「编辑」，「新建订单」是卡最下面一整行普通按钮
    check(await js(() => {
      const b = document.querySelector('.lc-order'); const box = document.querySelector('.lc-summary');
      return !b.closest('.lc-head') && box.lastElementChild === b && Math.abs(b.getBoundingClientRect().width - (box.clientWidth - parseFloat(getComputedStyle(box).paddingLeft) - parseFloat(getComputedStyle(box).paddingRight))) < 1;
    }), '「新建订单」不在标题行，在客户资料卡最下面，占满一整行');
    check(JSON.stringify(await texts('.lc-summary .lc-head-acts button')) === JSON.stringify(['编辑']) || JSON.stringify(await texts('.lc-summary .lc-head-acts button')) === JSON.stringify(['从聊天补全', '编辑']), `标题行只有「从聊天补全」「编辑」（${(await texts('.lc-summary .lc-head-acts button')).join('、')}）`);
    check(await js(() => [...document.querySelectorAll('.lc-summary .lc-head-acts button')].every((b) => {
      const st = getComputedStyle(b);
      return st.fontWeight === '400' && st.color === getComputedStyle(document.documentElement).getPropertyValue('--sand-11').trim().replace(/^#(..)(..)(..)$/, (_, r, g, bb) => `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(bb, 16)})`);
    })), '标题行按钮是常规字重（400）的灰字');
    await click('.lc-order');
    check(JSON.stringify(await calls()) === JSON.stringify(['C2026-0211', 'https://salon-schneider.example/', 'c-1001']), '客户编号复制、网址打开、「新建订单」传 customer.id');
    await page(`(() => { const s = ${F}.state(); s.customers[0].id = ''; card.update(s); return 1; })()`);
    check(await js(() => document.querySelector('.lc-order').disabled === true), '缺失 customer.id 时「新建订单」安全禁用');
    await page(`card.update(${F}.state()); 1`);
    check((await oneCharLines()).length === 0, `卡上没有一字一行的字（${(await oneCharLines()).join(' / ')}）`);
    check(await js(() => { const h = document.getElementById('host'); return h.getBoundingClientRect().width === 350 && h.scrollWidth <= 350; }), '350px 宽里不横向溢出');

    // ---------- 当地时间：tick 只改字，不重画 ----------
    await mk(`${F}.state()`);
    await page('window.__t = document.querySelector(".lc-time"); window.__d = document.querySelector(".lc-dot"); 1');
    const t0 = await page('window.__t.textContent');
    await page(`card.tick(${F}.NOW + 60000); 1`);
    check(await page('document.querySelector(".lc-time") === window.__t'), 'tick() 不重画：还是同一个节点');
    check(t0 === '09:30' && (await page('window.__t.textContent')) === '09:31', `过一分钟时间跟着走（${t0} → ${await page('window.__t.textContent')}）`);
    check(!(await page('window.__d.classList.contains("night")')), '柏林 9 点是白天（绿点）');
    await page(`card.tick(${F}.NOW + 12 * 3600000); 1`);
    check((await page('window.__t.textContent')) === '21:30' && await page('window.__d.classList.contains("night")'), '过了 21 点变成夜里（灰点）');
    check(await page('document.querySelector(".lc-time") === window.__t'), '还是同一个节点');

    // ---------- 只读角色 ----------
    await mk(`${F}.readonly()`);
    check(!(await has('.lc-edit')) && !(await has('.lc-addtag')) && !(await has('.lc-sched-act')), '只读角色：没有「编辑」、标签「+」、「修改」');
    check(!(await has('.lc-field[data-key=customerCode]')), '只读角色看不到的行整行没有');

    // ---------- 计划日程 ----------
    const sched = async (nf) => { await mk(`(() => { const s = ${F}.state(); ${nf === undefined ? 'delete s.customers[0].next_follow' : `s.customers[0].next_follow = ${nf}`}; return s; })()`); };
    await sched(`${F}.day(1)`);
    check((await texts('.lc-schedule h3')).join() === '计划日程（1）' && (await texts('.lc-sched-day')).join() === '12/05' && !(await has('.lc-late')), '明天：12/05 客户跟进，没有小标签');
    await sched(`${F}.day(0)`);
    check((await texts('.lc-late')).join() === '今天' && !(await has('.lc-late.bad')), '今天：提醒色「今天」');
    await sched(`${F}.day(-3)`);
    check((await texts('.lc-late.bad')).join() === '逾期 3 天', '过期：红色「逾期 3 天」');
    await sched("''");
    check((await texts('.lc-schedule h3')).join() === '计划日程（0）' && !(await has('.lc-sched')) && (await texts('.lc-sched-act')).join() === '添加', '没有日期：计划日程（0），按钮「添加」');
    await click('.lc-sched-act');
    check(JSON.stringify(await texts('.lc-schedule .lc-seg button')) === JSON.stringify(['明天', '3 天后', '1 周后', '2 周后', '选日期']), '没有日期时选项没有「清掉」');
    await sched();
    check(!(await has('.lc-schedule')), '回答里没有 next_follow 这个键：整张计划日程不显示');
    await sched(`${F}.day(1)`);
    await click('.lc-sched-act');
    check(JSON.stringify(await texts('.lc-schedule .lc-seg button')) === JSON.stringify(['明天', '3 天后', '1 周后', '2 周后', '选日期', '清掉']), '有日期时选项多「清掉」');
    check(await js(() => getComputedStyle(document.querySelector('.lc-schedule .lc-seg')).gridTemplateColumns.split(' ').length === 3), '选项每排 3 个');
    await page(`window.__replies.push((req) => Promise.resolve({ ok: true, customer: ${F}.customer({ version: 4, next_follow: req.fields.next_follow }) })); 1`);
    await clickText('.lc-schedule .lc-seg button', '3 天后');
    await wait();
    const sc = await calls('save');
    check(sc.length === 1 && JSON.stringify(sc[0].fields) === JSON.stringify({ next_follow: await page(`${F}.day(3)`) }) && sc[0].id === 'c-1001' && sc[0].version === 3, '点「3 天后」马上只存下次跟进');
    check((await texts('.lc-sched-day')).join() === '12/07', '存完按回答重画：12/07');

    // ---------- 标签「+」 ----------
    await mk(`${F}.state()`);
    await page(`window.__replies.push((req) => Promise.resolve({ ok: true, customer: ${F}.customer({ version: 4, tags: req.fields.tags, card: (() => { const c = ${F}.card(); c.facts.find((r) => r.key === 'tags').items = req.fields.tags; return c; })() }) })); 1`);
    await click('.lc-addtag');
    await wait();
    check(await page(`(() => { const i = document.querySelector('.lc-tagin'), p = i.parentElement; return Math.abs(p.getBoundingClientRect().right - i.getBoundingClientRect().right) < 1 && i.getBoundingClientRect().width >= 96; })()`), '新标签的输入框用满这一行剩下的宽度');
    await type('.lc-tagin', '样品');
    await key('.lc-tagin', { key: 'Enter', isComposing: true });
    check((await calls('save')).length === 0, '标签框里选字时的回车不存');
    await key('.lc-tagin', { key: 'Enter' });
    await wait();
    check(JSON.stringify((await calls('save'))[0].fields) === JSON.stringify({ tags: ['假发', '批发', '回头客', '样品'] }), '标签「+」回车马上存，只发标签');
    check(JSON.stringify(await texts('.lc-field[data-key=tags] .lc-tag')) === JSON.stringify(['假发', '批发', '回头客', '样品']), '存完按回答的 card 重画');

    // ---------- 编辑 ----------
    await mk(`${F}.state()`);
    check(!(await page('card.busy()')), '没开表单时 busy() 是 false');
    await click('.lc-edit');
    check(await page('card.busy()'), '开着编辑表单时 busy() 是 true');
    // 2026-12-14：「取消」「保存」从标题行挪到表单底部（和新建表单一样），标题行只留「客户资料」
    check(await js(() => { const h = document.querySelector('.lc-editing .lc-head'); return !!h && !h.querySelector('button') && h.textContent.trim() === '客户资料'; }), '编辑标题行只留「客户资料」，没有按钮');
    check(await js(() => { const card = document.querySelector('.lc-editing'); const bar = card.lastElementChild; return bar.classList.contains('lc-form-acts') && [...bar.querySelectorAll('button')].map((b) => b.textContent.trim()).join() === '取消,保存' && getComputedStyle(bar.querySelector('.lc-acts')).justifyContent === 'flex-end'; }), '编辑表单的「取消」「保存」在卡片最下面靠右，取消在前');
    // 普通按钮常规字重、主按钮加粗（AGENTS.md「字重」）：底部的「取消」不能和「保存」一样粗
    check(await js(() => { const c = document.querySelector('.lc-editing .lc-form-acts .lc-cancel'); const sv = document.querySelector('.lc-editing .lc-form-acts .lc-save'); return !!c && !!sv && getComputedStyle(c).fontWeight === '400' && getComputedStyle(sv).fontWeight === '600'; }), '编辑表单底部的「取消」是常规字重（400），「保存」加粗（600）');
    check(await js(() => { const all = [...document.querySelectorAll('.lc-editing button, .lc-editing input, .lc-editing select, .lc-editing textarea')].filter((e) => e.tabIndex >= 0 && e.getClientRects().length); const c = all.indexOf(document.querySelector('.lc-editing .lc-cancel')); const sv = all.indexOf(document.querySelector('.lc-editing .lc-save')); return c > 0 && sv === c + 1 && sv === all.length - 1 && all.slice(0, c).every((e) => e.closest('fieldset')); }), 'Tab 顺序：先过完表单字段，最后才到「取消」「保存」');
    check(JSON.stringify(await js(() => [...document.querySelectorAll('.lc-editing .lc-ce')].map((e) => e.dataset.key))) === JSON.stringify(['name', 'country', 'payment_email', 'payment_method', 'tags', 'next_follow', 'note', 'contact', 'additional_phones', 'email', 'address']), '编辑表单的顺序');
    check(await js(() => { const i = document.querySelector('.lc-editing input[data-peer]'); return !!i && i.readOnly && i.value === '+49 151 2345 6789'; }), '这个对话的号码只能看，不能改');
    check(await js(() => document.querySelector('.lc-save').disabled), '没改的时候「保存」不能点');
    check(await js(() => [...document.querySelectorAll('.lc-sel optgroup')].map((g) => g.label).join() === '亚洲,北美洲,南美洲,欧洲,非洲,大洋洲' && document.querySelector('.lc-sel').value === '德国'), '国家地区按洲分组，选中德国');
    check(JSON.stringify(await texts('.lc-editing .lc-seg button')) === JSON.stringify(['明天', '3 天后', '1 周后', '2 周后', '选日期', '清掉']) && (await texts('.lc-editing .lc-seg button.on')).join() === '明天', '下次跟进：等于明天就选中「明天」');
    await key('.lc-editing .lc-in[aria-label=联系人]', { key: 'Escape' });
    check(!(await has('.lc-editing')) && await has('.lc-summary .lc-facts') && !(await page('card.busy()')), 'Esc 等于取消，回到卡');
    await click('.lc-edit');
    await setVal('.lc-editing .lc-in[aria-label=联系人]', '');
    await type('.lc-editing .lc-in[aria-label=联系人]', 'Emma S.');
    check(!(await js(() => document.querySelector('.lc-save').disabled)), '改了以后「保存」能点');
    await key('.lc-editing .lc-in[aria-label=联系人]', { key: 'Enter', isComposing: true });
    await key('.lc-editing .lc-in[aria-label=联系人]', { key: 'Enter', keyCode: 229 });
    await wait();
    check((await calls('save')).length === 0, '输入法选字时的回车（isComposing、keyCode 229）不保存');
    await key('.lc-editing .lc-ta', { key: 'Enter' });
    await wait();
    check((await calls('save')).length === 0, '客户备注里回车是换行，不保存');
    // 存的时候：转圈、只读；保存途中换对话立即关闭表单防串客（B3），旧请求晚到不覆写新对话
    await page(`window.__hold = null; window.__replies.push((req) => new Promise((r) => { window.__hold = () => { const c = ${F}.customer({ version: 4, contact: 'Emma Schneider-Weber' }); c.card.facts.find((x) => x.key === 'contact').text = 'Emma Schneider-Weber'; r({ ok: true, customer: c }); }; })); 1`);
    await key('.lc-editing .lc-in[aria-label=联系人]', { key: 'Enter' });
    await wait();
    const ec = await calls('save');
    check(ec.length === 1 && JSON.stringify(ec[0].fields) === JSON.stringify({ contact: 'Emma S.' }) && JSON.stringify(ec[0].base) === JSON.stringify({ contact: 'Emma Schneider' }) && ec[0].version === 3 && ec[0].peer === '4915123456789', '回车保存：只发改了的联系人，带打开时的旧值');
    check(await has('.lc-save .lc-spin') && await js(() => document.querySelector('.lc-editing fieldset').disabled), '保存中：按钮转圈，表单只读');
    await page(`card.update(${F}.state({ seq: 2, peer: '33612345678', peerShown: '+33 6 12 34 56 78', customers: [] })); 1`);
    check(!(await has('.lc-editing')) && !(await page('card.busy()')) && await has('.lc-create'), 'B3：保存中换了对话立即安全关闭表单并展示新对话状态');
    await page('window.__hold(); 1');
    await wait();
    check(!(await has('.lc-editing')) && await has('.lc-create'), '旧对话保存回包晚到不覆写新对话');
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await setVal('.lc-editing .lc-in[aria-label=联系人]', 'Emma S.');
    await page(`window.__replies.push((req) => { const c = ${F}.customer({ version: 4, contact: 'Emma Schneider-Weber' }); c.card.facts.find((x) => x.key === 'contact').text = 'Emma Schneider-Weber'; return Promise.resolve({ ok: true, customer: c }); }); 1`);
    await click('.lc-save');
    await wait();
    check((await texts('.lc-field[data-key=contact] dd')).join() === 'Emma Schneider-Weber', '存完按回答的 card 重画，不用框里的字');

    // 付款方式胶囊：点别的、再点清掉；老写法多一个选中的
    await mk(`${F}.state()`);
    await click('.lc-edit');
    check(JSON.stringify(await texts('.lc-pill')) === JSON.stringify(['阿里信保', 'PayPal', '电汇', 'Stripe', '现金', '其他']) && (await texts('.lc-pill.on')).join() === 'PayPal', '付款方式按 payment_methods 的顺序，选中 PayPal');
    await clickText('.lc-pill', 'PayPal');
    check((await texts('.lc-pill.on')).length === 0, '再点选中的就清掉');
    await clickText('.lc-pill', '电汇');
    await page('window.__replies.push({ ok: true, customer: CrmFake.customer({ version: 4, payment_method: "电汇" }) }); 1');
    await click('.lc-save');
    await wait();
    check(JSON.stringify((await calls('save'))[0].fields) === JSON.stringify({ payment_method: '电汇' }), '只发付款方式');
    await mk(`${F}.state({ customers: [${F}.customer({ payment_method: 'T/T 银行转账' })] })`);
    await click('.lc-edit');
    check(JSON.stringify(await texts('.lc-pill.on')) === JSON.stringify(['T/T 银行转账']) && await js(() => !document.querySelector('.lc-pill.on').dataset.t), '老写法多画一个选中的胶囊');
    await setVal('.lc-editing .lc-in[aria-label=邮箱]', 'emma@schneider.example');
    await page('window.__replies.push({ ok: true, customer: CrmFake.customer({ version: 4 }) }); 1');
    await click('.lc-save');
    await wait();
    check(JSON.stringify((await calls('save'))[0].fields) === JSON.stringify({ email: 'emma@schneider.example' }), '没点胶囊时老写法不发');

    // 电话：加一个、校验格式不对、标签回车和逗号
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await click('.lc-editing .lc-ce[data-key=additional_phones] .lc-ghost');
    await wait();
    await type('.lc-editing .lc-ce[data-key=additional_phones] .lc-row2:last-child input', 'abc');
    await type('.lc-chipedit input', '样品，');
    await type('.lc-chipedit input', 'VIP');
    await key('.lc-chipedit input', { key: 'Enter' });
    check(JSON.stringify(await texts('.lc-chipedit .lc-tag')) === JSON.stringify(['假发', '批发', '回头客', '样品', 'VIP']), '标签：逗号和回车各加一个');
    await key('.lc-chipedit input', { key: 'Backspace' });
    check((await texts('.lc-chipedit .lc-tag')).length === 4, '空框按退格删最后一个');
    await click('.lc-save');
    await wait();
    check((await calls('save')).length === 0 && (await texts('.lc-editing .lc-ce[data-key=additional_phones] .lc-err')).join() === '格式不对', '电话格式不对：不发，框下面「格式不对」');
    await setVal('.lc-editing .lc-ce[data-key=additional_phones] .lc-row2:last-child input', '+33 6 12 34 56 78');
    await page('window.__replies.push({ error: { kind: "bad_input" } }); 1');
    await click('.lc-save');
    await wait();
    const pc = await calls('save');
    check(pc.length === 1 && JSON.stringify(pc[0].fields) === JSON.stringify({ tags: ['假发', '批发', '回头客', '样品'], additional_phones: ['+49 30 1234 5678', '+33 6 12 34 56 78'] }), '一次请求发电话和标签');
    check((await texts('.lc-formerr')).join() === '格式不对' && await has('.lc-editing'), '服务器回 bad_input：保存上面「格式不对」，表单不关');
    check(await js(() => { const e = document.querySelector('.lc-formerr'); const sv = document.querySelector('.lc-editing .lc-save'); return !!e.closest('.lc-form-acts') && e.getBoundingClientRect().bottom <= sv.getBoundingClientRect().top; }), '出错提示在底部按钮条里、按钮上面');

    // B3：打开编辑表单后切换对话，立即关闭表单防串客；同对话后台推送重画时号码保持只读
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await page(`card.update(${F}.state({ seq: 2, peer: '33612345678', peerShown: '+33 6 12 34 56 78', customers: [] })); 1`);
    check(!(await has('.lc-editing')) && !(await page('card.busy()')) && await has('.lc-create'), 'B3：编辑表单打开时切换对话必须立即安全关闭并重置');
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await click('.lc-editing .lc-ce[data-key=additional_phones] .lc-ghost');
    await wait();
    await type('.lc-editing .lc-ce[data-key=additional_phones] .lc-row2:last-child input', 'abc');
    await click('.lc-save');
    await wait();
    check(await has('.lc-editing .lc-ce[data-key=additional_phones] .lc-err') && await js(() => { const i = document.querySelector('.lc-editing input[aria-label=电话]'); return !!i && i.value === '+49 151 2345 6789' && i.readOnly && i.dataset.peer === '1'; }), '同对话表单重画后：当前对话的号码仍是只读');
    // 标签框没有占位提示（AGENTS 第 7 节）
    check(await js(() => [...document.querySelectorAll('.lc-editing input, .lc-editing textarea')].every((i) => !i.placeholder)), '表单里的框没有占位提示');
    // 保存的 429：保存按钮上倒计时 m:ss，时间到了恢复
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await setVal('.lc-editing .lc-in[aria-label=联系人]', 'Emma S.');
    await page(`window.__replies.push(() => { card.update(${F}.state({ seq: 3, wait: { save: ${F}.NOW + 90000, create: 0 } })); return Promise.resolve({ error: { kind: 'rate', text: '操作太频繁，2 分钟后再试', until: ${F}.NOW + 90000 } }); }); 1`);
    await click('.lc-save');
    await wait();
    check((await texts('.lc-editing .lc-save')).join() === '保存1:30' && await js(() => document.querySelector('.lc-editing .lc-save').disabled) && (await texts('.lc-formerr')).join() === '操作太频繁，2 分钟后再试', `保存的 429：保存按钮倒计时 1:30（${(await texts('.lc-editing .lc-save')).join()}）`);
    await page(`card.tick(${F}.NOW + 2000); 1`);
    check((await texts('.lc-editing .lc-save')).join() === '保存1:28', '倒计时跟着走');
    await page(`window.__now = ${F}.NOW + 90000; card.tick(${F}.NOW + 90000); 1`);
    check((await texts('.lc-editing .lc-save')).join() === '保存' && !(await js(() => document.querySelector('.lc-editing .lc-save').disabled)), '时间到了「保存」能点');
    await page(`window.__now = ${F}.NOW; 1`);
    // 新建的 429 只管新建表单
    await mk(`${F}.state({ customers: [], wait: { save: 0, create: ${F}.NOW + 60000 } })`);
    await click('.lc-create');
    await wait();
    await type('.lc-creating .lc-in[aria-label=品牌名]', 'Salon Lumière');
    check((await texts('.lc-creating .lc-save')).join() === '存到来财1:00', '新建的 429：「存到来财」倒计时');

    // 冲突：来财里刚改成
    await mk(`${F}.state()`);
    await click('.lc-edit');
    await setVal('.lc-editing .lc-ta', '我的备注');
    await page(`window.__replies.push({ conflicts: ['note'], customer: ${F}.customer({ version: 5, note: '来财里的新备注', address: 'Unter den Linden 1, 10117 Berlin' }) }); window.__replies.push({ ok: true, customer: ${F}.customer({ version: 6, note: '我的备注' }) }); 1`);
    await click('.lc-save');
    await wait();
    check((await texts('.lc-ce[data-key=note] .lc-conf')).join() === '来财里刚改成：来财里的新备注', '冲突：备注上面「来财里刚改成：…」');
    check(await has('.lc-editing') && (await page('document.querySelector(".lc-editing .lc-ta").value')) === '我的备注', '他的输入留在框里，表单不关');
    check((await page('document.querySelector(".lc-editing .lc-ta[aria-label=地址]").value')) === 'Unter den Linden 1, 10117 Berlin', '他没改的地址换成最新的');
    await click('.lc-save');
    await wait();
    const cc = await calls('save');
    check(cc.length === 2 && cc[1].version === 5 && JSON.stringify(cc[1].fields) === JSON.stringify({ note: '我的备注' }), '再点保存用最新的版本号');

    // 只给能改的键
    await mk(`${F}.state({ can: { save: true, create: true, editable: ['tags', 'note'] } })`);
    await click('.lc-edit');
    check(JSON.stringify(await js(() => [...document.querySelectorAll('.lc-editing .lc-ce')].map((e) => e.dataset.key))) === JSON.stringify(['name', 'tags', 'note']) && !(await has('.lc-group-title')), '只显示 editable 里的项');
    await page(`card.update(${F}.state({ seq: 9 })); 1`);
    check(await has('.lc-editing'), '表单开着时新的状态不换掉它');
    await click('.lc-cancel');
    check(!(await has('.lc-editing')) && await has('.lc-edit'), '取消回到卡');
    check((await oneCharLines()).length === 0, '卡上没有一字一行的字');

    // ---------- 状态 B：未建档暖纸卡、新建客户、关联已有客户、聊天线索卡 ----------
    await mk(`${F}.state({ customers: [] })`);
    check(await has('.lc-unlinked') && (await texts('.lc-unlinked-phone span')).join() === '+49 151 2345 6789' && (await texts('.lc-unlinked-nick')).join() === 'WhatsApp 昵称：Emma Schneider', '状态 B：暖纸白卡展示号码与 WhatsApp 昵称');
    check((await texts('.lc-unlinked-status')).join() === '来财里还没有这位客户' && (await texts('.lc-create')).join() === '新建客户' && (await texts('.lc-link-btn')).join() === '关联已有客户', '状态 B：展示「新建客户」主按钮与「关联已有客户」次按钮');
    check(!(await has('.lc-clue')), '无提取线索时不强行画空线索卡');
    await click('.lc-unlinked-phone .lc-copy');
    check(JSON.stringify(await calls('copy')) === JSON.stringify(['+49 151 2345 6789']), '状态 B 号码支持一键复制');
    // 带聊天线索卡（旧值睫毛自动平滑归一为密排）
    await mk(`${F}.state({ customers: [], clues: { name: 'Atelier Nord', country: '德国', email: 'clara@ateliernord.example', product_type: '睫毛' } })`);
    check(await has('.lc-clue') && (await texts('.lc-clue .lc-field[data-key=name] dd')).join() === 'Atelier Nord' && (await texts('.lc-clue .lc-field[data-key=product_type] dd')).join() === '密排', '状态 B 有线索时自然融合「聊天识别到线索」白卡，旧值睫毛归一为密排');
    // 关联已有客户轻搜索面板 -> 把当前号码安全补入已有客户 additional_phones
    await mk(`${F}.state({ customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-9', version: 4, name: 'Nordic Beauty Lab', contact: 'Eva Lindholm', country: '德国', phone: '+49 30 999888', additional_phones: [] })] }); 1`);
    await click('.lc-link-btn');
    await wait(50);
    check(await has('.lc-linking') && (await texts('.lc-match-item strong')).join() === 'Nordic Beauty Lab', '点「关联已有客户」打开轻搜索并列出已有客户');
    check((await texts('.lc-match-item span')).join() === '+49 30 999888 / 德国 / Eva Lindholm', '号码排最前，放不下时先截后面的联系人');
    await page(`window.__replies.push({ ok: true, customer: ${F}.customer({ id: 'c-9', version: 5, name: 'Nordic Beauty Lab', additional_phones: ['+4915123456789'] }) }); 1`);
    await click('.lc-match-pick');
    await wait(50);
    const linkSave = await calls('save');
    check(linkSave.length === 1 && linkSave[0].id === 'c-9' && JSON.stringify(linkSave[0].fields) === JSON.stringify({ additional_phones: ['+4915123456789'] }), '状态 B 点「关联」通过 save 安全补入 additional_phones');
    check(!(await has('.lc-linking')) && await has('.lc-summary .lc-facts'), '状态 B 关联成功后立即切回状态 A 客户资料卡');
    // 关联面板搜不到时的提示：云端答了没有、云端还不支持（只查了本机）、云端出错（报错，不说没有匹配）
    await mk(`${F}.state({ customers: [] })`);
    await click('.lc-link-btn');
    await wait(50);
    const linkTip = async () => ({ tip: (await texts('.lc-link-results .lc-match-empty')).join(), err: (await texts('.lc-link-results .lc-err')).join(), items: (await texts('.lc-link-results .lc-match-item strong')).join() });
    check(JSON.stringify(await linkTip()) === JSON.stringify({ tip: '输入品牌名、联系人或完整电话号码查找', err: '', items: '' }), '关联面板：没输入时提示怎么查');
    await page(`window.__searchReplies.push({ ok: true, customers: [], cloudSearch: true }); 1`);
    await type('.lc-link-search', 'Nordic');
    await wait(300);
    check(JSON.stringify(await linkTip()) === JSON.stringify({ tip: '你名下没有匹配的客户', err: '', items: '' }), '关联面板：云端答了没有匹配时说「你名下没有匹配的客户」');
    await page(`window.__searchReplies.push({ ok: true, customers: [], cloudSearch: false }); 1`);
    await type('.lc-link-search', 'x');
    await wait(300);
    check(JSON.stringify(await linkTip()) === JSON.stringify({ tip: '没有找到，可输入完整电话号码查找', err: '', items: '' }), '关联面板：云端还不能按名字搜时提示输入完整电话号码');
    await page(`window.__searchReplies.push({ ok: true, customers: [], cloudSearch: true, cloudFailed: true }); 1`);
    await type('.lc-link-search', 'y');
    await wait(300);
    check(JSON.stringify(await linkTip()) === JSON.stringify({ tip: '', err: '没查到客户列表', items: '' }), '关联面板：云端出错又没有本机结果时报错，不说没有匹配');
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-9', name: 'Nordic Beauty Lab' })], cloudSearch: true, cloudFailed: true }); 1`);
    await type('.lc-link-search', 'z');
    await wait(300);
    check(JSON.stringify(await linkTip()) === JSON.stringify({ tip: '', err: '', items: 'Nordic Beauty Lab' }), '关联面板：云端出错但本机有结果时照常列出');
    await click('.lc-link-cancel');
    await wait(20);
    // 新建流程
    await mk(`${F}.state({ customers: [] })`);
    await click('.lc-create');
    await wait();
    check(JSON.stringify(await calls('refresh')) === JSON.stringify([true]), '点了先不用缓存、重新查一次');
    check(await has('.lc-creating') && await page('card.busy()'), '重新查还是没有：打开新建表单');
    check(JSON.stringify(await js(() => [...document.querySelectorAll('.lc-creating .lc-ce')].map((e) => e.dataset.key))) === JSON.stringify(['peer', 'name', 'contact', 'country', 'next_follow']), '新建表单：号码、品牌名、客户名、国家地区、下次跟进');
    check(!(await has('.lc-creating .lc-ce[data-key=phone]')), '电话不放进表单');
    check((await page('document.querySelector(".lc-creating .lc-in[aria-label=品牌名]").value')) === 'Emma Schneider' && (await page('document.querySelector(".lc-creating .lc-sel").value')) === '德国', '品牌名先填聊天名字，国家按号码选好');
    check(JSON.stringify(await texts('.lc-creating .lc-seg button')) === JSON.stringify(['明天', '3 天后', '1 周后', '2 周后', '选日期']), '下次跟进没有「清掉」');
    await click('.lc-foldbtn');
    check(JSON.stringify(await js(() => [...document.querySelectorAll('.lc-creating .lc-ce')].map((e) => e.dataset.key))).endsWith('"tags","note","address","payment_method","payment_email"]'), '展开「更多」：标签、客户备注、地址、付款方式、付款邮箱');
    check((await oneCharLines()).length === 0, '新建表单没有一字一行的字');
    await click('.lc-foldbtn');
    check(!(await has('.lc-creating .lc-ce[data-key=tags]')), '再点收起来');
    await setVal('.lc-creating .lc-in[aria-label=品牌名]', '');
    check(await js(() => document.querySelector('.lc-creating .lc-save').disabled), '品牌名空着时「存到来财」不能点');
    await type('.lc-creating .lc-in[aria-label=品牌名]', 'Salon Schneider');
    check(!(await js(() => document.querySelector('.lc-creating .lc-save').disabled)), '填了品牌名能点');
    await page(`window.__replies.push({ exists: true, customer: ${F}.customer({ version: 7, additional_phones: ['+49 30 1234 5678'] }) }); 1`);
    await click('.lc-creating .lc-save');
    await wait();
    const cr = await calls('create');
    check(cr.length === 1 && cr[0].peer === '4915123456789' && cr[0].name === 'Salon Schneider' && !('phone' in cr[0].fields) && cr[0].fields.contact === 'Emma Schneider' && cr[0].fields.country === '德国', '新建请求：号码、品牌名、填了的字段，不带电话');
    check((await texts('.lc-exists .lc-say')).join() === '你已有同名客户' && (await texts('.lc-exists button')).join() === '把这个号码加到 Salon Schneider', '同名客户：「把这个号码加到 Salon Schneider」');
    await page(`window.__replies.push({ ok: true, customer: ${F}.customer({ version: 8 }) }); 1`);
    await click('.lc-exists button');
    await wait();
    const ex = await calls('save');
    check(ex.length === 1 && ex[0].id === 'c-1001' && ex[0].version === 7 && JSON.stringify(ex[0].fields) === JSON.stringify({ additional_phones: ['+49 30 1234 5678', '+4915123456789'] }), '加到同名客户：其他电话加上 +号码');
    check(!(await has('.lc-creating')) && await has('.lc-summary .lc-facts'), '加好以后显示那张卡');

    await mk(`${F}.state({ customers: [], title: '+49 151 2345 6789' })`);
    await click('.lc-create');
    await wait(80);
    check((await page('document.querySelector(".lc-creating .lc-in[aria-label=品牌名]").value')) === '' && await page('document.activeElement === document.querySelector(".lc-creating .lc-in[aria-label=品牌名]")'), '聊天名字就是号码：品牌名空着，光标放进去');
    await type('.lc-creating .lc-in[aria-label=品牌名]', 'Salon Lumière');
    await page("window.__replies.push({ taken: { reason: 'name', text: '这个客户已经有人在跟进，请找管理员' } }); 1");
    await click('.lc-creating .lc-save');
    await wait();
    check((await texts('.lc-creating .lc-ce[data-key=name] .lc-err')).join() === '这个客户已经有人在跟进，请找管理员', '名称被占用：品牌名下面说原因');
    await page("window.__replies.push({ taken: { reason: 'phone', text: '这个号码是 Mia 的客户，请找管理员' } }); 1");
    await click('.lc-creating .lc-save');
    await wait();
    check(!(await has('.lc-creating')) && (await texts('.lc-taken .lc-say')).join() === '这个号码是 Mia 的客户，请找管理员' && !(await has('.lc-create')), '号码被占用：说是谁的客户，不给按钮');
    await mk(`${F}.state({ customers: [] })`);
    await click('.lc-create');
    await wait();
    await page(`window.__replies.push({ ok: true, created: false, customer: ${F}.customer() }); 1`);
    await click('.lc-creating .lc-save');
    await wait();
    check((await texts('.lc-note')).join() === '已在来财' && await has('.lc-summary .lc-facts'), '已经是他的客户：显示那张卡，顶上「已在来财」');
    await mk(`${F}.state({ customers: [] })`);
    await click('.lc-create');
    await wait();
    await type('.lc-creating .lc-in[aria-label=品牌名]', 'Salon Schneider');
    await page(`window.__replies.push({ ok: true, created: false, found: true, customer: ${F}.customer() }); 1`);
    await click('.lc-creating .lc-save');
    await wait();
    check(!(await has('.lc-note')) && await has('.lc-summary .lc-facts'), '保存前重新查就查到了（found）：只显示那张卡，不说「已在来财」');
    await mk(`${F}.state({ customers: [] })`);
    await page(`window.__refreshTo = ${F}.state({ seq: 3 }); 1`);
    await click('.lc-create');
    await wait();
    check(!(await has('.lc-creating')) && await has('.lc-summary .lc-facts'), '重新查到了：直接显示那张卡，不开表单');
    await mk(`${F}.state({ customers: [], can: { save: false, create: false, editable: [] } })`);
    check(await has('.lc-unlinked') && !(await has('.lc-create')) && !(await has('.lc-link-btn')), '查不到又无写权限：显示未建档说明卡，不给写按钮');

    // ---------- 各种状态（状态 C：无号码 / 群聊 / 未打开对话） ----------
    await mk(`${F}.state({ chat: 'unknown', peer: '', jid: '98765@lid', chatKey: 'jid:98765@lid', customers: [] })`);
    check(await has('.lc-empty-card') && (await texts('.lc-empty-card h4')).join() === '当前对话未关联客户资料' && (await texts('.lc-create')).join() === '新建客户' && (await texts('.lc-link-btn')).join() === '关联已有客户', '状态 C（无号码）：单卡展示新建客户与关联已有客户按钮');
    // 状态 C 点「新建客户」：允许手动输入联系电话并校验
    await click('.lc-create');
    await wait(40);
    check(await has('.lc-creating .lc-in[aria-label="电话"]'), '状态 C 新建表单允许手动输入电话');
    await type('.lc-creating .lc-in[aria-label="电话"]', '+49 170 5550194');
    await type('.lc-creating .lc-in[aria-label="品牌名"]', 'Atelier Nord');
    await page(`window.__replies.push({ ok: true, created: true, customer: ${F}.customer({ id: 'c-new-c', name: 'Atelier Nord' }) }); 1`);
    await click('.lc-creating .lc-save');
    await wait(50);
    const crC = await calls('create');
    check(crC.length === 1 && crC[0].peer === '491705550194' && crC[0].bindChat === true && crC[0].chatKey === 'jid:98765@lid', '状态 C 新建提交带手输号码与 bindChat');
    // 状态 C 点「关联已有客户」：只走 bindChat 绝不调用 save 改电话
    await mk(`${F}.state({ chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', customers: [] })`);
    check(await has('.lc-empty-card') && (await texts('.lc-create')).join() === '新建客户' && (await texts('.lc-link-btn')).join() === '关联已有客户', '状态 C（群聊）：同样展示新建与关联按钮');
    check((await texts('.lc-empty-card p')).join() === '群聊和没有手机号的对话对不上客户', '状态 C（群聊）：说明写「群聊和没有手机号的对话对不上客户」');
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-1001', name: 'Salon Schneider' })] }); window.__bindReplies.push({ ok: true, customer: ${F}.customer({ id: 'c-1001', name: 'Salon Schneider' }) }); 1`);
    await click('.lc-link-btn');
    await wait(50);
    await click('.lc-match-pick');
    await wait(50);
    check((await calls('bindChat')).length === 1 && (await calls('save')).length === 0, '状态 C 群聊关联只调 bindChat，绝不改来财电话');

    // [B1] 状态 C：bind -> 取消关联 / 404 gone 必须清掉 override，绝不残留幽灵卡
    await mk(`${F}.state({ accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-1001', name: 'Salon Schneider' })] }); window.__bindReplies.push(() => { const c = ${F}.customer({ id: 'c-1001', name: 'Salon Schneider' }); card.update(${F}.state({ seq: 11, accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', manualBound: true, customers: [c] })); return { ok: true, customer: c }; }); 1`);
    await click('.lc-link-btn');
    await wait(40);
    await click('.lc-match-pick');
    await wait(40);
    check(await has('.lc-bound-bar') && await has('.lc-summary .lc-facts'), 'B1 前置：状态 C 绑定后显示已手动关联条与客户卡');
    await click('.lc-unbind');
    await page(`card.update(${F}.state({ seq: 12, accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', manualBound: false, phase: 'ready', customers: [] })); 1`);
    await wait(20);
    check(await has('.lc-empty-card') && !(await has('.lc-summary .lc-facts')), 'B1：状态 C 点「取消关联」后必须回到空态卡，绝不残留幽灵卡');
    // B1-2：状态 C 绑定后发生 404 gone（主进程推 manualBound: false, customers: [], phase: 'ready'）
    await mk(`${F}.state({ accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-1001', name: 'Salon Schneider' })] }); window.__bindReplies.push({ ok: true, customer: ${F}.customer({ id: 'c-1001', name: 'Salon Schneider' }) }); 1`);
    await click('.lc-link-btn');
    await wait(40);
    await click('.lc-match-pick');
    await wait(40);
    await page(`card.update(${F}.state({ seq: 13, accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', manualBound: false, phase: 'ready', notice: '这位客户已不在你名下', customers: [] })); 1`);
    await wait(20);
    check(await has('.lc-empty-card') && !(await has('.lc-summary .lc-facts')), 'B1：状态 C 404 gone 后必须清掉 override，绝不残留幽灵卡');

    // [B2] 跨账号同群不串客 + 锁屏解锁 / 换成员登录不跨会话泄漏客户卡
    await mk(`${F}.state({ accountId: 'acc-1', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', watchSessionEpoch: 1, customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-1001', name: 'Salon Schneider' })] }); window.__bindReplies.push({ ok: true, customer: ${F}.customer({ id: 'c-1001', name: 'Salon Schneider' }) }); 1`);
    await click('.lc-link-btn');
    await wait(40);
    await click('.lc-match-pick');
    await wait(40);
    check(await has('.lc-summary .lc-facts'), 'B2 前置：acc-1 绑定群聊后显示客户卡');
    await page(`card.update(${F}.state({ seq: 14, accountId: 'acc-2', chat: 'group', peer: '', jid: '120363@g.us', chatKey: 'jid:120363@g.us', watchSessionEpoch: 1, manualBound: false, phase: 'ready', customers: [] })); 1`);
    await wait(20);
    check(await has('.lc-empty-card') && !(await has('.lc-summary .lc-facts')), 'B2：切到 acc-2 同一个群绝不串出 acc-1 的客户卡');
    // B2-2：锁屏解锁（watchSessionEpoch 递增）即使切回同账号同对话也不残留旧 override/表单/关联面板
    await mk(`${F}.state({ accountId: 'acc-1', peer: '4915123456789', watchSessionEpoch: 2, customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-9', version: 4, name: 'Nordic Beauty Lab', phone: '+49 30 999888', additional_phones: [] })] }); window.__replies.push({ ok: true, customer: ${F}.customer({ id: 'c-9', version: 5, name: 'Nordic Beauty Lab', additional_phones: ['+4915123456789'] }) }); 1`);
    await click('.lc-link-btn');
    await wait(40);
    await click('.lc-match-pick');
    await wait(40);
    check(await has('.lc-summary .lc-facts'), 'B2 锁屏前置：acc-1 关联后存在 override');
    await page(`card.update(${F}.state({ seq: 15, accountId: 'acc-1', peer: '4915123456789', watchSessionEpoch: 3, phase: 'loading', customers: [] })); 1`);
    await wait(20);
    await page(`card.update(${F}.state({ seq: 16, accountId: 'acc-1', peer: '4915123456789', watchSessionEpoch: 3, phase: 'ready', customers: [] })); 1`);
    await wait(20);
    check(await has('.lc-unlinked') && !(await has('.lc-summary .lc-facts')), 'B2：锁屏/换成员 watchSessionEpoch 变更后必须清空 override，绝不跨会话泄漏客户卡');
    // B2-3：换成员（on: true -> on: false -> on: true）同样清掉旧 override 与未提交表单
    await mk(`${F}.state({ accountId: 'acc-1', peer: '4915123456789', watchSessionEpoch: 4, customers: [${F}.customer({ id: 'c-1001', name: 'Member A Customer' })] })`);
    await click('.lc-edit');
    await wait(20);
    check(await has('.lc-editing'), 'B2 换成员前置：已打开编辑表单');
    await page(`card.update(${F}.state({ seq: 17, on: false, accountId: 'acc-1', peer: '4915123456789', watchSessionEpoch: 4, customers: [] })); 1`);
    await wait(20);
    check(!(await has('.lc-editing')) && await has('.lc-empty-card'), 'B2：退出/换成员 on=false 时必须关闭未提交表单');

    // [B3] 状态 B「关联已有客户」过期缓存含当前号码时：refresh 后仍无匹配不得伪造关联成功，仅在服务端真实返回匹配客户时关闭面板
    await mk(`${F}.state({ accountId: 'acc-1', peer: '4915123456789', customers: [] })`);
    await page(`window.__searchReplies.push({ ok: true, customers: [${F}.customer({ id: 'c-stale', version: 4, name: 'Stale Cache Salon', phone: '+49 151 2345 6789', additional_phones: [] })] }); 1`);
    await click('.lc-link-btn');
    await wait(40);
    await click('.lc-match-pick');
    await wait(40);
    check(await has('.lc-linking') && (await texts('.lc-linking .lc-err')).length > 0 && !(await has('.lc-summary .lc-facts')), 'B3：过期缓存刷新后服务端仍无匹配，必须留在本面板报错且绝不伪造客户卡');
    // B3-2：当 refresh 真实返回包含该客户的最新 state 时才关闭面板并展示真实客户卡
    await page(`(() => { window.__onRefresh = () => { const c = ${F}.customer({ id: 'c-stale', version: 6, name: 'Fresh Server Salon', phone: '+49 151 2345 6789' }); c.card.facts[0].text = 'Fresh Server Salon'; card.update(${F}.state({ seq: 20, accountId: 'acc-1', peer: '4915123456789', phase: 'ready', customers: [c] })); }; return 1; })()`);
    await click('.lc-match-pick');
    await wait(40);
    check(!(await has('.lc-linking')) && await has('.lc-summary .lc-facts') && (await texts('.lc-field[data-key=name] dd'))[0] === 'Fresh Server Salon', 'B3：refresh 真实返回最新匹配客户后才关闭面板并展示服务端最新资料');
    // 没打开任何对话
    await mk(`${F}.state({ chat: 'none', peer: '', customers: [] })`);
    check(await has('.lc-empty-card') && !(await has('.lc-create')) && !(await has('.lc-link-btn')), 'chat=none：只展示克制提示，不展示关联按钮');
    await mk(`${F}.state({ phase: 'loading', customers: [] })`);
    check((await texts('#host .lc-loading-card')).join() === '读取中…', '没缓存时「读取中…」');
    await mk(`${F}.state({ phase: 'loading', customers: [${F}.customer({ card: null, card_cut: true })] })`);
    check((await texts('#host .lc-note')).join() === '读取中…', 'card_cut：在查的时候「读取中…」');
    await mk(`${F}.state({ customers: [${F}.customer({ card: null, card_cut: true })] })`);
    check(!(await has('#host .lc-note')) && (await texts('.lc-cut .lc-say')).join() === 'Salon Schneider' && (await texts('.lc-cut .lc-muted')).join() === '资料太多，没能显示', 'card_cut、没在查：名字和「资料太多，没能显示」，不说读取中');
    // 「2 位客户」切到卡没发全的那位：说资料太多，还能切回来
    await mk(`${F}.state({ customers: [${F}.customer(), ${F}.customer({ id: 'c-2002', name: 'Schneider Haarstudio', card: null, card_cut: true })] })`);
    await click('.lc-switch');
    check(!(await has('#host .lc-note')) && (await texts('.lc-cut .lc-say')).join() === 'Schneider Haarstudio' && (await texts('.lc-cut .lc-switch')).join() === '2 位客户', '切到卡没发全的客户：名字和「资料太多，没能显示」，「2 位客户」还在');
    await click('.lc-switch');
    check((await texts('.lc-field[data-key=name] dd')).join() === 'Salon Schneider', '切回来显示第一位的卡');
    await mk(`${F}.state({ phase: 'error', error: { kind: 'offline', text: '连不上来财' } })`);
    check((await texts('.lc-note.bad')).join() === '连不上来财重试' && await js(() => document.querySelector('.lc-edit').disabled) && !(await has('.lc-addtag')) && !(await has('.lc-sched-act')) && await has('.lc-summary .lc-facts'), '连不上：说「连不上来财」和重试；缓存的卡还在，编辑灰掉，「+」「修改」藏起');
    await click('.lc-note.bad .lc-ghost');
    check(JSON.stringify(await calls('refresh')) === JSON.stringify([true]), '点重试重新查');
    await mk(`${F}.state({ phase: 'ready', customers: [], error: { kind: 'rate', text: '操作太频繁，3 分钟后再试', until: ${F}.NOW + 179000 } })`);
    check((await texts('.lc-note.plain > span')).join() === '操作太频繁，3 分钟后再试' && (await texts('.lc-note.plain .lc-ghost')).join() === '重试2:59' && await js(() => document.querySelector('.lc-note.plain .lc-ghost').disabled) && (await texts('.lc-create')).join() === '新建客户2:59' && await js(() => document.querySelector('.lc-create').disabled), '429：说几分钟后再试，重试与新建按钮均倒计时 2:59');
    await page('window.__n = document.querySelector(".lc-create .lc-num"); 1');
    await page(`card.tick(${F}.NOW + 2000); 1`);
    check((await page('window.__n.textContent')) === '2:57' && await page('document.querySelector(".lc-create .lc-num") === window.__n'), '倒计时跟着走，不重画');
    await page(`window.__now = ${F}.NOW + 180000; card.tick(${F}.NOW + 180000); 1`);
    check(!(await js(() => document.querySelector('.lc-create').disabled)) && (await texts('.lc-create')).join() === '新建客户' && !(await js(() => document.querySelector('.lc-note.plain .lc-ghost').disabled)) && (await texts('.lc-note.plain .lc-ghost')).join() === '重试' && (await texts('.lc-note.plain > span')).join() === '操作太频繁，现在可重试', '时间到了新建与重试按钮恢复可点，且左侧文案切为「操作太频繁，现在可重试」');
    await click('.lc-note.plain .lc-ghost');
    check(JSON.stringify(await calls('refresh')) === JSON.stringify([true]), '429 冷却后点重试触发强制刷新');
    await page(`window.__now = ${F}.NOW; 1`);
    await mk(`${F}.state({ phase: 'error', error: { kind: 'busy', text: '来财正忙' } })`);
    check((await texts('.lc-note.bad')).join() === '来财正忙重试', '503：「来财正忙」和重试');
    await mk(`${F}.state({ phase: 'error', error: { kind: 'failed', text: '保存没成功' } })`);
    check((await texts('.lc-note.bad')).join() === '保存没成功重试', '500：「保存没成功」和重试');
    await mk(`${F}.state({ phase: 'error', error: { kind: 'rejected', text: '保存没成功' } })`);
    check((await texts('.lc-note.bad')).join() === '保存没成功' && !(await has('.lc-note.bad .lc-ghost')), '400、413、415（rejected）：「保存没成功」，不给重试');
    await mk(`${F}.state({ phase: 'error', error: { kind: 'auth', text: '这台电脑已被管理员停用' } })`);
    check((await texts('.lc-note.bad')).join() === '这台电脑已被管理员停用' && !(await has('.lc-note.bad .lc-ghost')), '401、停用：和翻译一样的话，不给重试');
    // 保存时 404：主进程回 { gone: true, text }，照它的话说
    await mk(`${F}.state()`);
    await page("window.__replies.push({ gone: true, text: '这位客户已不在你名下' }); 1");
    await click('.lc-sched-act');
    await wait();
    await clickText('.lc-seg button', '明天');
    await wait();
    check((await texts('.lc-note.bad')).join() === '这位客户已不在你名下', '保存时 404：「这位客户已不在你名下」');

    // 两位客户：切换
    await mk(`${F}.state({ customers: [${F}.customer(), (() => { const c = ${F}.customer({ id: 'c-2002', name: 'Schneider Haarstudio' }); c.card.facts[0].text = 'Schneider Haarstudio'; return c; })()] })`);
    check((await texts('.lc-switch')).join() === '2 位客户' && (await texts('.lc-field[data-key=name] dd')).join() === 'Salon Schneider', '一个号码两位客户：先显示最新的，标题旁「2 位客户」');
    await click('.lc-switch');
    check((await texts('.lc-field[data-key=name] dd')).join() === 'Schneider Haarstudio', '点了换到另一位');

    // 复制按钮反馈：失败不打勾，成功变绿勾（.ok）
    await mk(`${F}.state()`);
    await page('window.__copyOk = false; 1');
    await click('.lc-field[data-key=customerCode] .lc-copy');
    await wait(50);
    check(!(await page("document.querySelector('.lc-field[data-key=customerCode] .lc-copy').classList.contains('ok')")), '客户卡复制失败：按钮不变绿勾');
    await page('window.__copyOk = true; 1');
    await click('.lc-field[data-key=customerCode] .lc-copy');
    await wait(50);
    check(await page("document.querySelector('.lc-field[data-key=customerCode] .lc-copy').classList.contains('ok')"), '客户卡复制成功：按钮变绿勾');

    // 选区保护：拖选客户卡文字时同客户状态更新不冲掉选区，选区清掉后补画最新状态
    await page("(() => { const el = document.querySelector('.lc-field[data-key=name] dd span'); const r = document.createRange(); r.setStart(el.firstChild, 0); r.setEnd(el.firstChild, 5); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()");
    await page(`(() => { const s = ${F}.state(); s.customers[0].card.facts[0].text = 'Salon Updated'; card.update(s); return 1; })()`);
    await wait(50);
    check((await page('getSelection().toString()')) === 'Salon' && (await texts('.lc-field[data-key=name] dd'))[0] === 'Salon Schneider', '客户卡选着字时状态更新不冲掉选区');
    await page('getSelection().removeAllRanges(); 1');
    await wait(80);
    check((await texts('.lc-field[data-key=name] dd'))[0] === 'Salon Updated', '客户卡选区清掉后自动补画最新资料');

    // 新增验收：多行地址展示 + 清晰多行社交账号 + 切聊瞬间清空旧客户与禁按钮（Item 1 & Item 2）
    await page(`(() => {
      const c = ${F}.customer();
      c.card.contacts[0].rows = [
        { key: 'email', label: '邮箱', items: ['emma@salon-schneider.example'] },
        { key: 'phone', label: '电话', items: ['+49 151 2345 6789'] },
        { key: 'address', label: '地址', text: 'Friedrichstr. 88\\nSuite 4B, 10117 Berlin\\nGermany' },
        { key: 'socialAccount', label: '社交账号', text: 'Instagram @salonschneider_berlin、Facebook https://facebook.com/salonschneider、TikTok @schneider_lashes' },
      ];
      card.update(${F}.state({ seq: 30, customers: [c] }));
      return 1;
    })()`);
    await wait(40);
    const addrPre = await js(() => {
      const el = document.querySelector('.lc-cfield[data-key=address] .lc-addr-text');
      return !!el && getComputedStyle(el).whiteSpace === 'pre-line' && el.textContent.includes('\n');
    });
    const socials = await js(() => [...document.querySelectorAll('.lc-cfield-social')].map((r) => [r.querySelector('dt').textContent.trim(), r.querySelector('.lc-social-val').textContent.trim()]));
    check(addrPre, '联系人地址支持按换行清晰分段展示（white-space: pre-line）');
    check(JSON.stringify(socials) === JSON.stringify([['Instagram', '@salonschneider_berlin'], ['Facebook', 'https://facebook.com/salonschneider'], ['TikTok', '@schneider_lashes']]), `社交账号按平台清晰多行展示（${JSON.stringify(socials)}）`);
    check((await oneCharLines()).length === 0, '多行地址与社交账号行无一字一行挤压');
    check(await js(() => { const em = document.querySelector('.lc-cfield[data-key=email] dd').getBoundingClientRect().left; const ic = document.querySelector('.lc-cfield[data-key=email] dt').getBoundingClientRect().left;
      return [...document.querySelectorAll('.lc-cfield-social')].every((r) => Math.abs(r.querySelector('dt').getBoundingClientRect().left - em) < 0.5 && Math.abs(r.firstElementChild.getBoundingClientRect().left - ic) < 0.5); }), '社交账号行：图标和平台名分别和别的行的图标、值左对齐');
    // 切聊瞬间 onChatSwitching 立即清空旧客户进入加载态
    await page(`card.onChatSwitching({ accountId: 'acc-1', chatKey: '33612345678@c.us', title: 'Claire' }); 1`);
    await wait(20);
    check(await has('.lc-loading-card') && !(await has('.lc-summary')) && !(await has('.lc-edit')), 'B2：onChatSwitching 立即清空旧客户并进入加载态，旧按钮彻底不可点');
    // loading 态带缓存时所有操作按钮禁用（含 watchBanner 的忽略/一键采纳）
    await mk(`${F}.state({ seq: 31, phase: 'loading', cached: true, watch: { accountId: 'acc-1', peer: '4915123456789', jid: '4915123456789@c.us', customerId: 'c-1001', customerVersion: 3, items: [{ key: 'email', label: '邮箱', hintTitle: '聊到新邮箱', current: '', value: 'new@salon-schneider.example' }] } })`);
    check(await js(() => [...document.querySelectorAll('.lc-summary .lc-head-acts button, .lc-sched-act, .lc-watch-dismiss, .lc-watch-adopt')].every((b) => b.disabled)), 'B2 + Nit 4：loading 态下所有客户操作按钮与 watchBanner 按钮均禁用');

    // R1 Important 2：quickSave 在途切换对话后，新对话上的按钮必须恢复可点（不被 quick=true 卡死），旧回包迟到不覆写
    await mk(`${F}.state({ seq: 32, peer: '4915123456789' })`);
    await page(`window.__holdQuick = null; window.__replies.push(() => new Promise((r) => { window.__holdQuick = () => r({ ok: true, customer: ${F}.customer({ version: 5, next_follow: '2026-12-20' }) }); })); 1`);
    await click('.lc-sched-act');
    await wait(20);
    await clickText('.lc-seg button', '明天');
    await wait(20);
    check(await js(() => document.querySelector('.lc-edit').disabled), 'quickSave 在途时旧对话编辑按钮暂时禁用');
    await page(`card.update(${F}.state({ seq: 33, peer: '33612345678', peerShown: '+33 6 12 34 56 78', customers: [${F}.customer({ id: 'c-2002', name: 'Beauté Martin', peer: '33612345678' })] })); 1`);
    await wait(20);
    check(!(await js(() => document.querySelector('.lc-edit').disabled)) && !(await js(() => document.querySelector('.lc-sched-act').disabled)), 'Important 2：quickSave 在途切到新对话后，新对话操作按钮必须立刻可用（不被 quick=true 卡死）');
    await page('window.__holdQuick(); 1');
    await wait(30);
    check(!(await js(() => document.querySelector('.lc-edit').disabled)) && (await texts('.lc-field[data-key=name] dd')).join() === 'Salon Schneider', '旧对话 quickSave 迟到回包不破坏新对话按钮状态');

    if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, 'crm-card.png'), (await wc.capturePage()).toPNG());
  } catch (e) {
    failures += 1;
    console.log(`失败：${e && e.stack || e}`);
  }
  fs.writeSync(2, failures ? `check-crm-card FAIL ${failures}\n` : 'check-crm-card OK\n');
  app.exit(failures ? 1 : 0);
});
