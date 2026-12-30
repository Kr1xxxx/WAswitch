// AI 看页面、点页面时在页面里跑的函数（隔离环境，页面自己看不到）。由 ai-page.js 转成文字送进去，所以不能用外面的变量。
// 只读布局和文字、滚动、量位置；不改页面内容，不替页面派发事件。真的点和打字由主进程按原生输入发（ai-page.js）。
//   snapshot()       页面现在的样子：一行一样东西，能点能填的前面有编号 @12
//   aim(target)      按编号或上面的字找到一样东西，滚到看得见，返回点哪里
//   row(name)        左侧对话列表里名字一样的那一行；list(to) 翻列表
//   scroll、has、box、clean、quiet：见各自的说明
/* eslint-disable no-undef */
module.exports = function pageLib(cfg) {
  const TAG_ROLE = { BUTTON: 'button', A: 'link', TEXTAREA: 'textbox', SELECT: 'combobox', SUMMARY: 'button', OPTION: 'option' };
  const INPUT_ROLE = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', image: 'button', reset: 'button', range: 'slider', file: 'button' };
  const ACT = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'tab', 'row', 'listitem', 'option', 'checkbox', 'radio', 'switch', 'slider', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem']);
  const FOLD = new Set(['button', 'link', 'tab', 'row', 'listitem', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem']); // 里面的字并成一行
  const BLOCK = /^(DIV|P|LI|UL|OL|SECTION|ARTICLE|HEADER|FOOTER|MAIN|ASIDE|NAV|TR|TABLE|FORM|FIELDSET|LABEL|DL|DT|DD|PRE|BLOCKQUOTE|H[1-6])$/;
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|HEAD|META|LINK)$/i;
  const MAX = 14000;

  let seq = cfg.from; // 接着上一个页面的编号往下编：页面重新加载以后，旧编号不会指到别的东西上
  const ids = new WeakMap(); // 元素 -> 编号：同一样东西一直是同一个编号
  const refs = new Map(); // 编号 -> { el, sig }
  const clean = (s) => String(s || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  const safe = (s) => s.replace(/\/\/[^\s/@]+@/g, '//***@'); // 代理地址里的账号密码不给 AI
  const cut = (s, n) => { const a = Array.from(s); return a.length > n ? `${a.slice(0, n).join('')}…` : s; };
  const fold = (s) => clean(s).normalize('NFKC').toLowerCase();
  const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });

  const roleOf = (el) => {
    const r = (el.getAttribute('role') || '').split(' ')[0];
    if (el.tagName === 'INPUT') return r && ACT.has(r) ? r : el.type === 'hidden' ? '' : INPUT_ROLE[el.type] || 'textbox';
    if (r) return r;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    return TAG_ROLE[el.tagName] || '';
  };
  // 没写角色、但鼠标放上去是小手的，也当按钮
  const handy = (el) => getComputedStyle(el).cursor === 'pointer' && !(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer');
  const kindOf = (el, inside) => { const r = roleOf(el); return ACT.has(r) ? r : !r && !inside && handy(el) ? 'button' : ''; };

  // 一段里看得见的字，按出现的先后；图标不算，表情图取 alt
  const texts = (root, out = [], stop = null) => {
    for (const n of root.childNodes) {
      if (n.nodeType === 3) { const t = clean(n.data); if (t) out.push(t); continue; }
      if (n.nodeType !== 1 || SKIP.test(n.tagName) || (stop && stop(n))) continue;
      if (n.tagName === 'IMG') { const t = clean(n.alt); if (t && t.length <= 40) out.push(t); continue; }
      if (!shown(n)) continue;
      const label = !n.firstChild && n.getAttribute('aria-label');
      if (label) out.push(clean(label));
      texts(n, out, stop);
    }
    return out;
  };
  const labelOf = (el) => {
    const by = el.getAttribute('aria-labelledby');
    return clean(el.getAttribute('aria-label') || (by && by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '))
      || (el.labels && el.labels.length ? texts(el.labels[0]).join(' ') : '') || el.getAttribute('placeholder') || el.getAttribute('title') || '');
  };
  // 认它用的字：标签，没有就是里面第一段字。列表行是第一个带 title 的（对话名字），预览变了也还是它
  const sigOf = (el, role) => {
    if (role === 'row' || role === 'listitem') { const t = el.querySelector('[title]'); if (t && clean(t.getAttribute('title'))) return fold(t.getAttribute('title')); }
    if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return fold(labelOf(el));
    return fold(el.getAttribute('aria-label') || texts(el)[0] || labelOf(el));
  };
  const refOf = (el, role) => {
    let id = ids.get(el);
    if (!id) { seq += 1; id = `@${seq}`; ids.set(el, id); }
    refs.set(id, { el: new WeakRef(el), role, sig: sigOf(el, role) });
    return id;
  };
  const boxText = (el) => {
    let s = '';
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) s += c.data;
        else if (c.nodeType === 1) { if (c.tagName === 'IMG') s += c.alt || ''; else if (c.tagName === 'BR') s += '\n'; else { if (BLOCK.test(c.tagName) && s) s += '\n'; walk(c); } }
      }
    };
    walk(el);
    return s;
  };
  const valueOf = (el) => {
    if (el.type === 'password') return el.value ? '（填了，不显示）' : '';
    if (el.tagName === 'SELECT') return clean(el.selectedOptions[0]?.textContent);
    if (el.isContentEditable) return clean(boxText(el));
    return 'value' in el ? clean(el.value) : '';
  };
  const lineOf = (el, role) => {
    const field = role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'slider';
    const label = labelOf(el);
    const words = field ? [] : texts(el);
    const name = FOLD.has(role) && words.length ? words.join(' ') : label || words.join(' ');
    const flags = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('不能点');
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-current')) flags.push('选中');
    if (role === 'checkbox' || role === 'switch' || role === 'radio') flags.push((el.checked ?? el.getAttribute('aria-checked') === 'true') ? '开' : '关');
    if (el.getAttribute('aria-expanded') === 'true') flags.push('展开着');
    if (field && (document.activeElement === el || el.contains(document.activeElement))) flags.push('光标在这里');
    const v = field ? valueOf(el) : '';
    if (role === 'combobox' && el.tagName === 'SELECT') flags.push(`可选：${cut([...el.options].map((o) => clean(o.textContent)).join('、'), 300)}`);
    return `${refOf(el, role)} ${role}${name ? ` ${cut(safe(name), 300)}` : ''}${flags.length ? `（${flags.join('，')}）` : ''}${v ? `：${cut(safe(v), 500)}` : ''}`;
  };

  const view = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
  const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const empty = (r) => r.right - r.left < 1 || r.bottom - r.top < 1;

  // 只给看得见的部分
  function snapshot() {
    const lines = [];
    let size = 0;
    let buf = [];
    const put = (s) => { if (size < MAX) lines.push(s); size += s.length + 1; };
    const flush = () => { if (buf.length) { put(cut(safe(buf.join(' ')), 1000)); buf = []; } };
    const walk = (node, clip, inside, pad) => {
      for (const n of node.childNodes) {
        if (size > MAX) return;
        if (n.nodeType === 3) { if (!inside) { const t = clean(n.data); if (t) buf.push(t); } continue; }
        if (n.nodeType !== 1 || SKIP.test(n.tagName) || n.hasAttribute('data-ai-skip') || !shown(n)) continue; // data-ai-skip：给用户看的「正在操作」提示
        const r = n.getBoundingClientRect();
        const has = r.width >= 1 && r.height >= 1;
        const st = getComputedStyle(n);
        const base = st.position === 'fixed' ? view() : clip; // 弹窗不受外面那块的裁切
        if (has && empty(meet(base, r))) continue;
        const next = has && st.overflow !== 'visible' && st.display !== 'inline' ? meet(base, r) : base;
        const role = kindOf(n, inside);
        if (role) {
          flush();
          put(`${pad}${lineOf(n, role)}`);
          if (role !== 'textbox' && role !== 'searchbox' && role !== 'combobox') walk(n, next, true, `${pad} `);
          continue;
        }
        if (n.tagName === 'IMG') { const t = clean(n.alt); if (t && t.length <= 40 && !inside) buf.push(t); continue; }
        const block = BLOCK.test(n.tagName);
        if (block) flush();
        if (/^H[1-6]$/.test(n.tagName) && !inside) buf.push('#');
        if (n.getAttribute('role') === 'dialog' && !inside) put('[弹窗]');
        walk(n, next, inside, pad);
        if (block) flush();
      }
    };
    walk(document.body, view(), false, '');
    flush();
    if (size > MAX) lines.push('……（这一屏太长，后面的没给）');
    return lines.join('\n');
  }

  // ---- 找东西 ----
  const CAND = 'button,a,input,textarea,select,summary,[role],[contenteditable="true"],[tabindex],label';
  function find(target) {
    const t = clean(target);
    if (/^@\d+$/.test(t)) {
      const it = refs.get(t);
      let el = it && it.el.deref();
      if (it && !(el && el.isConnected)) {
        // 页面重画过，原来那个元素换掉了：同样角色、同样字的只有一个，就是它
        const again = [...document.querySelectorAll(CAND)].filter((x) => kindOf(x, false) === it.role && shown(x) && sigOf(x, it.role) === it.sig);
        el = it.sig && again.length === 1 ? again[0] : null;
      }
      if (!el) return { error: `页面变了，${t} 已经不在了。再看一次 wa.page` };
      const now = sigOf(el, it.role);
      if (now !== it.sig) return { error: `页面变了，${t} 现在是「${cut(now, 40)}」，不是刚才的「${cut(it.sig, 40)}」。再看一次 wa.page` };
      return { el, role: it.role };
    }
    const want = fold(t);
    if (!want) return { error: '要写明点什么：编号（如 @12），或上面的字' };
    let best = 0;
    let found = [];
    const add = (el, role, rank) => { if (rank < best) return; if (rank > best) { best = rank; found = []; } found.push({ el, role }); };
    for (const el of document.querySelectorAll(CAND)) {
      const r = roleOf(el);
      const role = ACT.has(r) ? r : el.tabIndex >= 0 || el.tagName === 'LABEL' || handy(el) ? 'button' : '';
      if (!role || !shown(el)) continue;
      const names = [sigOf(el, role), fold(labelOf(el))].filter(Boolean);
      if (!names.length) continue;
      add(el, role, names.includes(want) ? 3 : names.some((x) => x.startsWith(want)) ? 2 : names.some((x) => x.includes(want)) ? 1 : -1);
    }
    if (best < 3) {
      // 没写角色的：按字找
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const plain = [];
      for (let n = w.nextNode(); n; n = w.nextNode()) if (fold(n.data) === want && n.parentElement && !SKIP.test(n.parentElement.tagName) && shown(n.parentElement)) plain.push({ el: n.parentElement, role: 'button' });
      if (plain.length) found = plain.map((p) => { const up = p.el.closest(CAND); return up && ACT.has(roleOf(up)) ? { el: up, role: roleOf(up) } : p; });
    }
    // 点到标签的，就是它管的那个勾选框、输入框；套在一起的只留外面那个
    found = found.map((f) => (f.el.tagName === 'LABEL' && f.el.control && shown(f.el.control) ? { el: f.el.control, role: roleOf(f.el.control) } : f));
    found = found.filter((a, i) => !found.some((b, k) => k !== i && (b.el === a.el ? k < i : b.el.contains(a.el))));
    if (!found.length) return { look: true, error: `页面上没有「${cut(t, 40)}」，可能要先翻一翻（wa.scroll）` };
    if (found.length > 1) return { look: true, error: `有 ${found.length} 个对得上「${cut(t, 40)}」，请用编号：${found.slice(0, 8).map((f) => lineOf(f.el, f.role)).join('；')}` };
    return found[0];
  }

  const EDIT = '[contenteditable="true"],textarea,input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])';
  // 点哪里：先滚到看得见，再挑一个真的点得到它、又不落在里面别的按钮上的位置
  function point(el) {
    const was = el.getBoundingClientRect();
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const is = el.getBoundingClientRect();
    const moved = Math.abs(is.top - was.top) > 1 || Math.abs(is.left - was.left) > 1; // 刚滚过来的，列表还会重画
    const all = el.getClientRects();
    const r = [...all].find((x) => x.width >= 1 && x.height >= 1) || el.getBoundingClientRect();
    const v = meet(view(), r);
    if (empty(v)) return { error: '看不见，点不到' };
    const w = v.right - v.left;
    const h = v.bottom - v.top;
    let cover = null;
    for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.5], [0.15, 0.5], [0.7, 0.5], [0.5, 0.25], [0.5, 0.75], [0.85, 0.5]]) {
      const x = v.left + w * fx;
      const y = v.top + h * fy;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(el.contains(hit) || hit.contains(el))) { cover = cover || hit; continue; }
      const inner = hit.closest('button,a[href],input,textarea,select,[role="button"],[role="checkbox"]');
      if (inner && inner !== el && el.contains(inner)) continue;
      return { x, y, iw: innerWidth, ih: innerHeight, ...(moved ? { moved } : {}) };
    }
    return { error: cover ? `被「${cut(clean(cover.getAttribute('aria-label') || cover.textContent) || cover.tagName.toLowerCase(), 40)}」挡住了，先关掉它` : '点不到，它里面全是别的按钮' };
  }
  const typing = (el) => !!el.closest(EDIT);
  // 发送按钮：图标名带 send，或者软件自己标了 data-ai-send
  const isSend = (el) => {
    const box = el.closest('[data-ai-send]') || el.querySelector('[data-ai-send]');
    if (box) return true;
    const btn = el.closest('button,[role="button"]') || el;
    return [btn, ...btn.querySelectorAll('[data-icon]')].some((x) => /(^|-)send(-|$)/i.test(x.getAttribute('data-icon') || '')) || /^(send|发送|傳送)$/i.test(clean(btn.getAttribute('aria-label')));
  };

  function aim(target) {
    const f = find(target);
    if (f.error) return f;
    const p = point(f.el);
    const name = cut(clean(labelOf(f.el) || texts(f.el)[0]), 40);
    if (p.error) return { error: `「${name || target}」${p.error}` };
    if (f.el.disabled || f.el.getAttribute('aria-disabled') === 'true') return { error: `「${name || target}」现在不能点` };
    return { ...p, ref: refOf(f.el, f.role), name, role: f.role, select: f.el.tagName === 'SELECT', edit: typing(f.el) || !!f.el.querySelector(EDIT), send: !typing(f.el) && isSend(f.el) };
  }

  // 光标是不是在这样东西里（填之前核对）
  function focused(ref) {
    const el = refs.get(ref)?.el.deref();
    const a = document.activeElement;
    return !!el && !!a && a !== document.body && a.matches(EDIT) && (a === el || el.contains(a) || a.contains(el));
  }
  const value = (ref) => { const el = refs.get(ref)?.el.deref(); const a = el && (el.matches(EDIT) ? el : el.querySelector(EDIT)); return a ? (a.isContentEditable ? boxText(a) : a.value) : null; };
  // 按下这个键会不会把消息发出去：光标在消息输入框里按 Enter；光标在发送按钮上（或者包着它的那一块）按 Enter、Space，带不带 Shift 都一样
  function keySends(name, shift) {
    const a = document.activeElement || document.body;
    if (name !== 'Enter' && name !== 'Space') return false;
    if (typing(a)) return name === 'Enter' && !shift && (a.hasAttribute('data-ai-send') || (cfg.wa && a.isContentEditable && !a.closest('#side')));
    return isSend(a);
  }
  // 软件自己的下拉框：系统画的选单点不到，直接选
  function choose(ref, text) {
    const el = refs.get(ref)?.el.deref();
    if (!el) return { error: '页面变了，再看一次 wa.page' };
    const o = [...el.options].find((x) => fold(x.textContent) === fold(text) || x.value === text);
    if (!o) return { error: `没有「${cut(clean(text), 40)}」这一项。可选：${[...el.options].map((x) => clean(x.textContent)).join('、')}` };
    if (el.value !== o.value) { el.value = o.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
    return { ok: true };
  }

  // ---- 翻页 ----
  const scrolls = (el) => { if (el.scrollHeight - el.clientHeight < 8 || el.clientHeight < 40) return false; const o = getComputedStyle(el).overflowY; return o === 'auto' || o === 'scroll' || el === document.scrollingElement; };
  function scroll(dir, target) {
    let box = null;
    if (target) {
      const f = find(target);
      if (f.error) return f;
      for (let e = f.el; e && !box; e = e.parentElement) if (scrolls(e)) box = e;
    } else {
      let area = 0;
      for (const e of document.querySelectorAll('*')) {
        if (!scrolls(e) || !shown(e)) continue;
        const r = meet(view(), e.getBoundingClientRect());
        const a = Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
        if (a > area) { area = a; box = e; }
      }
    }
    if (!box) return { error: '这里没有能翻的地方' };
    const from = box.scrollTop;
    box.scrollBy({ top: (dir === 'up' ? -0.85 : 0.85) * box.clientHeight, behavior: 'instant' });
    return { moved: Math.abs(box.scrollTop - from) > 1 };
  }
  const has = (text) => { const want = fold(text); return fold(texts(document.body).join(' ')).includes(want) || fold(document.body.innerText).includes(want); };

  // ---- WhatsApp 左侧对话列表 ----
  const pane = () => document.querySelector('#pane-side');
  const rowsOf = (p) => { const r = [...p.querySelectorAll('[role="row"]')]; return r.length ? r : [...p.querySelectorAll('[role="listitem"]')]; };
  // 登录了、没开着对话，左侧列表却没画出来
  const blank = () => { const p = pane(); return !!p && (!innerWidth || !rowsOf(p).length) && !document.querySelector(cfg.chatMain); };
  function row(name) {
    const p = pane();
    if (!p) return { n: 0 };
    const same = rowsOf(p).filter((r) => { const t = r.querySelector('[title]'); return t && clean(t.getAttribute('title')).normalize('NFKC') === clean(name).normalize('NFKC') && r.getBoundingClientRect().height >= 24; });
    if (same.length !== 1) return { n: same.length };
    const at = point(same[0]);
    return at.error ? { n: 0 } : { n: 1, ...at };
  }
  // to：'top' 回最上面 | 'next' 往下一屏 | 数字：回到原来的位置
  function list(to) {
    const p = pane();
    if (!p) return { moved: false, at: 0 };
    let box = null;
    for (let e = rowsOf(p)[0] || p; e && e !== document.body && !box; e = e.parentElement) if (scrolls(e)) box = e;
    if (!box) return { moved: false, at: 0 };
    const from = box.scrollTop;
    box.scrollTop = to === 'top' ? 0 : to === 'next' ? from + box.clientHeight * 0.85 : Number(to) || 0;
    return { moved: Math.abs(box.scrollTop - from) > 1, at: from };
  }

  // ---- WhatsApp 对话下方的输入框 ----
  function box() {
    for (const s of cfg.composeBox) for (const e of document.querySelectorAll(s)) { const x = e.isContentEditable ? e : e.querySelector('[contenteditable="true"]'); if (x && x.getClientRects().length) return { text: boxText(x), focus: x === document.activeElement || x.contains(document.activeElement) }; }
    return null;
  }
  function sendButton() {
    const f = document.querySelector(`${cfg.chatMain} footer`);
    const b = f && [...f.querySelectorAll('button,[role="button"]')].find((x) => shown(x) && isSend(x));
    const at = b && point(b);
    return at && !at.error ? at : null;
  }
  // 文件拖到对话中间放下；放下后 WhatsApp 盖上一页预览，上面有自己的发送按钮
  function dropAt() {
    const r = document.querySelector(cfg.chatMain)?.getBoundingClientRect();
    return r && r.width > 100 && r.height > 100 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  }
  function previewSend() {
    const b = [...document.querySelectorAll('button,[role="button"]')].find((x) => shown(x) && isSend(x) && !x.closest(`${cfg.chatMain} footer`) && !x.closest('#side'));
    const at = b && point(b);
    return at && !at.error ? at : null;
  }

  // 画出来没有。没画过的页面收得到鼠标移动，点击和按键会被浏览器直接丢掉。
  // 窗口收在托盘里时没有「第一次画出来」的记录，看它是不是一帧一帧在画：卡住的页面最多跑两三帧就停
  const FRAMES = 8;
  let ran = -1;
  const drawn = () => {
    if (performance.getEntriesByType('paint').length) return true;
    if (ran < 0) { ran = 0; const next = () => { ran += 1; if (ran < FRAMES) requestAnimationFrame(next); }; requestAnimationFrame(next); }
    return ran >= FRAMES;
  };

  // 点了没反应时写进日志的：页面收到几次按下、几次点击，多大，有没有开着对话。不含名字和聊天
  const heard = { mousedown: 0, click: 0 };
  for (const t of Object.keys(heard)) document.addEventListener(t, () => { heard[t] += 1; }, true);
  const state = () => ({ ...heard, size: `${innerWidth}x${innerHeight}`, visible: document.visibilityState === 'visible', main: !!document.querySelector(cfg.chatMain), box: !!box() });

  // 页面多久没再变了（毫秒）。第一次调用开始看，off 停掉
  let watch = null;
  function quiet(off) {
    if (off) { watch?.ob.disconnect(); watch = null; return 0; }
    if (!watch) {
      const w = { at: performance.now() };
      w.ob = new MutationObserver(() => { w.at = performance.now(); });
      w.ob.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
      watch = w;
    }
    return performance.now() - watch.at;
  }

  return { snapshot, aim, count: () => seq, focused, value, keySends, choose, scroll, has, blank, row, list, box, sendButton, dropAt, previewSend, drawn, state, quiet };
};
