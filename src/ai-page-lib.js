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
  const ids = new WeakMap(); // 元素 -> 编号
  const refs = new Map(); // 编号 -> { el, role, sig }
  const MAX_REFS = 3000;
  const clean = (s) => String(s || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  const safe = (s) => s.replace(/\/\/[^\s/@]+@/g, '//***@'); // 代理地址里的账号密码不给 AI
  const cut = (s, n) => { const a = Array.from(s); return a.length > n ? `${a.slice(0, n).join('')}…` : s; };
  const fold = (s) => clean(s).normalize('NFKC').toLowerCase();
  const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  // 软件自己加的、不给 AI 的：「正在操作」提示，气泡里的译文（AI 读得懂原文，不用给两遍）
  const mark = (el) => el.hasAttribute('data-ai-skip') || el.hasAttribute('data-wasw-tr');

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
      if (n.nodeType !== 1 || SKIP.test(n.tagName) || mark(n) || (stop && stop(n))) continue;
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
  // 开着谁的对话。换了对话，顶栏、输入框、发送按钮常常还是原来那几个元素：编号要连同开着谁一起认，不然会把别人的草稿发出去。
  // 左侧列表和最左边那一排不跟着对话走。软件自己窗口里的轻量号标在 data-ai-chat 上
  const SIDE = '#side,#pane-side';
  const chatOf = (el) => {
    const own = el.closest('[data-ai-chat]');
    if (own) return own.getAttribute('data-ai-chat');
    if (!cfg.wa || el.closest(SIDE) || el.closest('header')?.parentElement?.querySelector(SIDE)) return '';
    for (const s of cfg.chatTitle) { const t = document.querySelector(s); if (t) return fold(t.getAttribute('title') || texts(t).join(' ')); }
    return '';
  };
  // 一个编号只认一样东西：角色、字、在哪一块哪一行、开着谁都一样。列表会拿同一个元素换着放别的对话：那时就换编号，AI 手里的旧编号不会指到别人身上
  const zoneOf = (el) => {
    const z = el.closest(`[role="dialog"],[role="alertdialog"],dialog,[role="menu"],#pane-side,${cfg.chatMain}`);
    if (!z) return '';
    if (z.id) return z.id;
    const w = document.createTreeWalker(z, NodeFilter.SHOW_TEXT);
    let first = clean(z.getAttribute('aria-label'));
    while (!first && w.nextNode()) first = clean(w.currentNode.data);
    return `${z.getAttribute('role')}:${first}`;
  };
  const homeOf = (el) => {
    const id = el.closest('[data-id]')?.getAttribute('data-id');
    if (id) return id;
    const line = el.parentElement && el.parentElement.closest('[role="row"],[role="listitem"],[role="option"],li,tr');
    return line ? sigOf(line, 'row') : '';
  };
  const lookOf = (el, role, sig = sigOf(el, role)) => [role, sig, homeOf(el), zoneOf(el), chatOf(el)].join('|');
  // 元素换掉了、还是那样东西的，编号照旧。只认上一次看的时候有、之后没翻过页、那时和现在都只有它一个是这样的：
  // 同名的两个人，翻一页就是另一个；弹窗里的同名行也不是列表里那一行
  let turn = 0; // 看了几次
  let rolls = 0; // 翻了几次
  const rolled = new Map(); // 翻过的那一块 -> 第几次
  addEventListener('scroll', (e) => { rolls += 1; rolled.set(e.target, rolls); if (rolled.size > 50) for (const t of rolled.keys()) if (!t.isConnected) rolled.delete(t); }, true);
  const still = (r, el) => ![...rolled].some(([t, n]) => n > r.rolls && t.contains(el));
  const keep = (id, x) => {
    ids.set(x.el, id);
    refs.delete(id);
    refs.set(id, { el: new WeakRef(x.el), role: x.role, sig: x.sig, look: x.look, turn, rolls });
    for (const old of refs.keys()) { if (refs.size <= MAX_REFS) break; refs.delete(old); }
    return id;
  };
  const known = (x) => { const id = ids.get(x.el); return id && refs.get(id)?.look === x.look ? id : ''; };
  const same = (r) => { const el = r.el.deref(); return el && el.isConnected && lookOf(el, r.role) === r.look ? el : null; };
  // 样子 -> 上一次看的编号，有几个一样的是 ''
  const latest = () => { const m = new Map(); for (const [id, r] of refs) if (r.turn === turn) m.set(r.look, m.has(r.look) ? '' : id); return m; };
  const refOf = (el, role) => {
    const sig = sigOf(el, role);
    const x = { el, role, sig, look: lookOf(el, role, sig) };
    if (slots) { slots.push(x); return `\u0001${slots.length - 1}\u0001`; }
    return keep(known(x) || `@${seq += 1}`, x);
  };
  // snapshot 走完一遍才知道哪些只有一个：先占位，最后一起编号
  let slots = null;
  function fillSlots(text) {
    const n = new Map();
    for (const x of slots) n.set(x.look, (n.get(x.look) || 0) + 1);
    const old = latest();
    const again = (x) => { const id = (x.role === 'row' || x.role === 'listitem') && x.sig && n.get(x.look) === 1 && old.get(x.look); const r = id && refs.get(id); return r && !same(r) && still(r, x.el) ? id : ''; };
    const got = slots.map((x) => known(x) || again(x));
    turn += 1;
    const named = slots.map((x, i) => keep(got[i] || `@${seq += 1}`, x));
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u0001(\d+)\u0001/g, (_m, i) => named[i]);
  }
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
  // 消息是谁发的，和 wa-page.js 读对话时认方向的办法一样；认不出就不标
  const sideOf = (el) => {
    const one = (s) => el.matches(s) || !!el.querySelector(s);
    const id = (el.closest('[data-id]') || el.querySelector('[data-id]'))?.getAttribute('data-id') || '';
    if (/^(true|false)_/.test(id)) return id.startsWith('true_') ? '我：' : '对方：';
    if (one(cfg.msgOut)) return '我：';
    if (one(cfg.msgIn)) return '对方：';
    return [...el.querySelectorAll(cfg.msgTick)].some((x) => !x.closest(cfg.msgSkip)) ? '我：' : '';
  };
  const fieldRole = (role) => role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'slider';
  // 一行里编号、角色后面写的那段字
  const nameOf = (el, role) => {
    const field = fieldRole(role);
    const label = labelOf(el);
    const words = field ? [] : texts(el);
    const row = cfg.wa && (role === 'row' || role === 'listitem');
    // 左侧列表只要看得出是谁：预览给短的（要看消息有 wa.messages）。对话里的消息标明是谁发的
    if (row && el.closest('#pane-side')) words.forEach((w, i) => { words[i] = cut(w, 40); });
    const who = row && el.closest(cfg.chatMain) ? sideOf(el) : '';
    return who + (FOLD.has(role) && words.length ? words.join(' ') : label || words.join(' '));
  };
  const lineOf = (el, role) => {
    const field = fieldRole(role);
    const name = nameOf(el, role);
    const flags = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('不能点');
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-current')) flags.push('选中');
    if (role === 'checkbox' || role === 'switch' || role === 'radio') flags.push((el.checked ?? el.getAttribute('aria-checked') === 'true') ? '开' : '关');
    if (el.getAttribute('aria-expanded') === 'true') flags.push('展开着');
    if (field && (document.activeElement === el || el.contains(document.activeElement))) flags.push('光标在这里');
    const v = field ? valueOf(el) : '';
    // 选项多的（几十种语言）只举几个：选错了会列出全部
    if (role === 'combobox' && el.tagName === 'SELECT') { const o = [...el.options].map((x) => clean(x.textContent)); flags.push(o.length > 8 ? `可选 ${o.length} 种，例如 ${cut(o.slice(0, 3).join('、'), 60)}` : `可选：${cut(o.join('、'), 300)}`); }
    return `${refOf(el, role)} ${role}${name ? ` ${cut(safe(name), 300)}` : ''}${flags.length ? `（${flags.join('，')}）` : ''}${v ? `：${cut(safe(v), 500)}` : ''}`;
  };

  const view = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
  const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const empty = (r) => r.right - r.left < 1 || r.bottom - r.top < 1;

  // 开着弹窗、弹窗外面什么都点不到时，返回这个弹窗。外面还有点得到的（弹窗不挡、菜单叠在弹窗上）返回 null，整页都给
  function cover() {
    const box = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]')].filter((x) => shown(x) && !empty(meet(view(), x.getBoundingClientRect()))).pop();
    if (!box) return null;
    for (const x of document.querySelectorAll(CAND)) {
      if (box.contains(x) || x.contains(box) || !shown(x) || x.closest('[data-ai-skip]')) continue;
      const r = meet(view(), x.getBoundingClientRect());
      if (empty(r) || !x.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2))) continue;
      if (kindOf(x, false)) return null;
    }
    return box;
  }

  // 只给看得见的部分
  function snapshot() {
    slots = [];
    try { return fillSlots(look()); } finally { slots = null; }
  }
  function look() {
    const lines = [];
    let size = 0;
    let buf = [];
    const put = (s) => { if (size < MAX) lines.push(s); size += s.length + 1; };
    const flush = () => { if (buf.length) { put(cut(safe(buf.join(' ')), 1000)); buf = []; } };
    const walk = (node, clip, inside, pad) => {
      for (const n of node.childNodes) {
        if (size > MAX) return;
        if (n.nodeType === 3) { if (!inside) { const t = clean(n.data); if (t) buf.push(t); } continue; }
        if (n.nodeType !== 1 || SKIP.test(n.tagName) || mark(n) || !shown(n)) continue;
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
    const top = cover();
    if (top) put('[弹窗]');
    walk(top || document.body, view(), false, '');
    flush();
    // 弹窗外面冒出来的提示照列，例如「消息没发出去」
    if (top) for (const n of document.querySelectorAll('[role="alert"],[role="status"]')) { const r = meet(view(), n.getBoundingClientRect()); if (!top.contains(n) && !n.contains(top) && !n.closest('[data-ai-skip]') && shown(n) && r.right - r.left > 8 && r.bottom - r.top > 8) { const t = texts(n).join(' '); if (t) put(`提示：${cut(safe(t), 300)}`); } }
    if (top) lines.push('（弹窗后面的点不到，没列）');
    if (size > MAX) lines.push('……（这一屏太长，后面的没给）');
    return lines.join('\n');
  }

  // ---- 找东西 ----
  const CAND = 'button,a,input,textarea,select,summary,[role],[contenteditable="true"],[tabindex],label';
  // 名字相近的，最多 5 个：有一个词一样，或者一半以上的字挨着的顺序一样
  function near(want, list) {
    const words = (x) => new Set(x.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
    const pairs = (x) => new Set(Array.from(x).map((c, i, a) => c + (a[i + 1] || '')).slice(0, -1));
    const share = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n += 1; return n; };
    const [w, p] = [words(want), pairs(want)];
    const score = (name) => { const q = pairs(name.slice(0, 80)); return share(w, words(name)) + (p.size && q.size ? (2 * share(p, q)) / (p.size + q.size) : 0); };
    return list.map((x) => ({ ...x, score: Math.max(...x.names.map(score)) })).filter((x) => x.score >= 0.5).sort((a, b) => b.score - a.score)
      .filter((x, i, all) => !all.some((y, k) => k !== i && y.el.contains(x.el))).slice(0, 5);
  }
  // AI 常把 wa.page 里的一整行抄过来，或者在名字前后加上「row」「chat」「按钮」：去掉这些再认
  const KIND = '(?:the )?(?:chat|conversation|contact|row|listitem|button|link|tab|menuitem|menu item|option|checkbox|switch|radio|textbox|searchbox|combobox)(?: with| for| of)?';
  const bare = (s) => [s.replace(new RegExp(`^${KIND} `), ''), s.replace(/ (?:chat|conversation|row|button|link|tab|icon|menu item|option)$/, ''), s.replace(/(?:的(?:对话|聊天|按钮))$|(?:对话|聊天|按钮|图标|选项)$/, '').trim()].filter((x) => x && x !== s);
  // 名字里有没有这几个字，拉丁字母的要是整个词：「Archive」不是「Archived」，点错了 AI 会以为办好了
  const LETTER = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}]/u;
  function hasWord(name, want) {
    for (let i = name.indexOf(want); i >= 0; i = name.indexOf(want, i + 1)) {
      const cut2 = (a, b) => !!a && !!b && LETTER.test(a) && LETTER.test(b);
      if (!cut2(name[i - 1], want[0]) && !cut2(want.at(-1), name[i + want.length])) return true;
    }
    return false;
  }
  function find(target) {
    const all = clean(target);
    const t = (/^@\d+(?= )/.exec(all) || [all])[0]; // 抄了一整行的，认它的编号
    if (/^@\d+$/.test(t)) {
      const it = refs.get(t);
      if (!it) return { look: true, error: `${t} 已经不在了，页面可能重新加载过` };
      let el = same(it);
      if (!el && it.sig && latest().get(it.look) === t) {
        const now = [...document.querySelectorAll(CAND)].filter((x) => (kindOf(x, false) === it.role || roleOf(x) === it.role) && shown(x) && lookOf(x, it.role) === it.look);
        if (now.length === 1 && still(it, now[0])) [el] = now;
      }
      if (el) return { el, role: it.role };
      return { look: true, error: `页面变了，${t}${it.sig ? `「${cut(it.sig, 40)}」` : ''} 已经不在了${it.look.endsWith('|pane-side|') ? '（列表往下挪了）。打开对话用 wa.open，写名字，不用编号' : ''}` };
    }
    const want = fold(t);
    if (!want) return { error: '要写明点什么：编号（如 @12），或上面的字' };
    let best = 0;
    let cutTail = false;
    let found = [];
    const seen = [];
    const add = (el, role, rank) => { if (rank < best) return; if (rank > best) { best = rank; found = []; } found.push({ el, role }); };
    for (const el of document.querySelectorAll(CAND)) {
      const r = roleOf(el);
      const role = ACT.has(r) ? r : el.tabIndex >= 0 || el.tagName === 'LABEL' || handy(el) ? 'button' : '';
      if (!role || !shown(el)) continue;
      const names = [sigOf(el, role), fold(labelOf(el))].filter(Boolean);
      if (!names.length) continue;
      seen.push({ el, role, names });
      add(el, role, names.includes(want) ? 3 : !names.some((x) => hasWord(x, want)) ? -1 : names.some((x) => x.startsWith(want)) ? 2 : 1);
    }
    if (best < 3) {
      // 没写角色的：按字找
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const plain = [];
      for (let n = w.nextNode(); n; n = w.nextNode()) if (fold(n.data) === want && n.parentElement && !SKIP.test(n.parentElement.tagName) && shown(n.parentElement)) plain.push({ el: n.parentElement, role: 'button' });
      if (plain.length) best = 3;
      if (plain.length) found = plain.map((p) => { const up = p.el.closest(CAND); return up && ACT.has(roleOf(up)) ? { el: up, role: roleOf(up) } : p; });
    }
    if (!found.length) {
      const [line, short] = [want.replace(/…$/, ''), bare(want)];
      const whole = (x) => { const n = fold(nameOf(x.el, x.role)); return n === line || (line.length > 20 && n.startsWith(line)); };
      found = seen.filter((x) => x.names.some((n) => short.includes(n)));
      cutTail = found.length > 0 && !want.endsWith(found[0].names.find((n) => short.includes(n))); // 「删除对话」点到了「删除」
      if (!found.length) found = seen.filter((x) => whole(x) || short.some((y) => fold(nameOf(x.el, x.role)) === y.replace(/…$/, '')));
      const name = t.replace(/\s*[（(](?:(?:不能点|选中|开|关|展开着|光标在这里)[，,]?\s*)+[）)]$/, ''); // 连后面写的「（开）」一起抄来的
      if (!found.length && name && name !== t) return find(name);
      const num = /^([a-z]+) @?(\d+)(?= |$)/.exec(want); // 「row 82」：@82 row 倒过来写的，角色也对得上才算
      if (!found.length && num && refs.get(`@${num[2]}`)?.role === num[1]) return find(`@${num[2]}`);
    }
    // 点到标签的，就是它管的那个勾选框、输入框；套在一起的只留外面那个
    found = found.map((f) => (f.el.tagName === 'LABEL' && f.el.control && shown(f.el.control) ? { el: f.el.control, role: roleOf(f.el.control) } : f));
    found = found.filter((a, i) => !found.some((b, k) => k !== i && (b.el === a.el ? k < i : b.el.contains(a.el))));
    if (!found.length) {
      let close = near(want, seen);
      let tip = '名字相近的有';
      // 名字都不像，但说得出是哪一类（「搜索框」「菜单图标」，页面多半是别的语言）：把这一类列出来
      const kind = close.length ? null : /框|输入|\b(?:box|input|field)\b/.test(want) ? /^(?:textbox|searchbox|combobox)$/ : /按钮|图标|\b(?:button|icon)\b/.test(want) ? /^button$/ : null;
      if (kind) { close = seen.filter((x) => kind.test(x.role) && !x.el.closest('[role=row],[role=listitem]')).slice(0, 8); tip = '这一类有'; }
      return { look: !close.length, missing: t, error: `页面上没有「${cut(t, 40)}」${close.length ? `，${tip}：${close.map((f) => lineOf(f.el, f.role)).join('；')}。都不是就先翻一翻（wa.scroll）或看整页（wa.page）` : '，可能要先翻一翻（wa.scroll）'}${cfg.wa && !(kind && kind.test('textbox')) && !document.querySelector('[role=menu],[role=application] [role=button]') ? '。归档、置顶、转发这些收在菜单里：在那个对话或那条消息上点右键（click 第三个参数写 true）' : ''}` };
    }
    if (found.length > 1) return { error: `有 ${found.length} 个对得上「${cut(t, 40)}」，请用编号：${found.slice(0, 8).map((f) => lineOf(f.el, f.role)).join('；')}` };
    return { ...found[0], part: cutTail || (best > 0 && best < 3) }; // part：名字不是正好这几个字，只是里面有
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
  // 发送按钮：图标名带 send，软件标了 data-ai-send，或者新版 WhatsApp 预览页带计数的发送按钮（「发送 1 项所选内容」/「Send 1 selected item」），排除「发送反馈 / Send feedback」
  const SEND_LABEL = /^(?:send(?:\s+\d+\s+selected\b.*)?|发送(?:\s*\d+\s*项.*)?|傳送(?:\s*\d+\s*項.*)?)$/i;
  const isSend = (el) => {
    const box = el.closest('[data-ai-send]') || el.querySelector('[data-ai-send]');
    if (box) return true;
    const btn = el.closest('button,[role="button"]') || el;
    return [btn, ...btn.querySelectorAll('[data-icon]')].some((x) => /(^|-)send(-|$)/i.test(x.getAttribute('data-icon') || '')) || SEND_LABEL.test(clean(btn.getAttribute('aria-label')));
  };

  function aim(what) {
    const f = find(what);
    if (f.error) return f;
    const p = point(f.el);
    const name = cut(clean(labelOf(f.el) || texts(f.el)[0]), 40);
    if (p.error) return { look: true, error: `「${name || what}」${p.error}` };
    if (f.el.disabled || f.el.getAttribute('aria-disabled') === 'true') return { error: `「${name || what}」现在不能点` };
    target(f.el, f.role, p);
    // row：左侧对话列表里的一行。点它只会打开那个对话，没点上时可以再点
    const row = cfg.wa && /^(row|listitem)$/.test(f.role) && !!f.el.closest(SIDE);
    return { ...p, ref: refOf(f.el, f.role), name, part: !!f.part, role: f.role, row, inChat: row || (cfg.wa && !!f.el.closest(cfg.chatMain)), select: f.el.tagName === 'SELECT', edit: typing(f.el) || !!f.el.querySelector(EDIT), send: !typing(f.el) && isSend(f.el) };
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
    let f = target ? find(target) : null;
    if (f && f.missing) f = { el: /列表|\blist\b|\bchats\b|sidebar/.test(fold(target)) ? document.querySelector('#pane-side [role=row],#pane-side') : null }; // 写的是哪一块（「聊天列表」「页面」），不是一样东西
    if (f && f.error) return f;
    if (f && f.el) {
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
    const v = meet(view(), box.getBoundingClientRect());
    return { moved: Math.abs(box.scrollTop - from) > 1, x: (v.left + v.right) / 2, y: (v.top + v.bottom) / 2 };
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
    for (const s of cfg.composeBox) for (const e of document.querySelectorAll(s)) { const x = e.isContentEditable ? e : e.querySelector('[contenteditable="true"]'); if (x && x.getClientRects().length) { const r = x.getBoundingClientRect(); return { text: boxText(x), focus: x === document.activeElement || x.contains(document.activeElement), x: r.right - Math.min(40, r.width / 2), y: r.top + r.height / 2 }; } }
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
    if (!at || at.error) return null;
    const m = /(?:send\s+(\d+)\s+selected\b|发送\s*(\d+)\s*项|傳送\s*(\d+)\s*項)/i.exec(clean(b.getAttribute('aria-label')));
    return { ...at, count: m ? Number(m[1] || m[2] || m[3]) : 1 };
  }
  // 对话底部「附加 / Attach」按钮：拖放未触发预览时，点开它让 WhatsApp 挂载隐藏 <input type="file">，再由主进程 CDP 灌文件（不点菜单项、不弹系统窗）
  function attachButton() {
    const f = document.querySelector(`${cfg.chatMain} footer`);
    if (!f) return null;
    const b = [...f.querySelectorAll('button,[role="button"]')].find((x) => {
      if (!shown(x)) return false;
      const lbl = clean(x.getAttribute('aria-label') || x.getAttribute('title') || '');
      if (/^(?:附加|添加文件|附加檔案|attach)$/i.test(lbl)) return true;
      return [x, ...x.querySelectorAll('[data-icon]')].some((n) => /(^|-)(?:plus|clip|attach)(-|$)/i.test(n.getAttribute('data-icon') || ''));
    });
    const at = b && point(b);
    return at && !at.error ? at : null;
  }
  function clearFileInputMark() {
    for (const el of document.querySelectorAll('input[type="file"][data-wasw-file-input]')) el.removeAttribute('data-wasw-file-input');
  }
  // kind: 'media'（图/视频）| 'doc'（PDF/文档/压缩包等其他文件）。排除侧栏 #side 且绝不跨类型兜底，挑最匹配的 <input type="file"> 打标记供 CDP 灌入
  function markFileInput(kind) {
    clearFileInputMark();
    const list = [...document.querySelectorAll('input[type="file"]')].filter((el) => !el.closest('#side'));
    if (!list.length) return false;
    const acc = (el) => String(el.getAttribute('accept') || '').toLowerCase();
    const isMedia = (el) => /image|video/.test(acc(el));
    const isPhotoVideo = (el) => /image/.test(acc(el)) && /video/.test(acc(el));
    const isWild = (el) => !acc(el) || acc(el).includes('*');
    const picked = kind === 'media'
      ? (list.find(isPhotoVideo) || list.find(isMedia) || list.find(isWild) || null)
      : (list.find((el) => !isMedia(el) && isWild(el)) || list.find((el) => !isMedia(el)) || null);
    if (!picked) return false;
    picked.setAttribute('data-wasw-file-input', '1');
    return true;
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

  // 点中没有：瞄准时记住要点的那样，看浏览器把按下和点击给了谁。页面自己的监听一跑就可能把它换掉，所以在最外面、最先听
  let aimed = null;
  const target = (el, role, { x, y }) => { const sig = sigOf(el, role); aimed = { el: new WeakRef(el), at: new WeakRef(document.elementFromPoint(x, y) || el), role, sig, look: lookOf(el, role, sig), x, y, heard: false, down: '', click: '', from: null, after: false }; };
  // 按下时要和瞄准时完全一样。按下以后页面自己会改按钮上的字、换对话，松开时不管这些；列表那一行还是要看：可能正好换成了别人
  const kept = (el) => (aimed.down === true ? !/^(row|listitem)$/.test(aimed.role) || sigOf(el, aimed.role) === aimed.sig : lookOf(el, aimed.role) === aimed.look);
  const hitBy = (e) => {
    const t = e.composedPath()[0];
    const el = aimed.el.deref();
    if (!(t instanceof Element)) return '空白处';
    if (el && (el.contains(t) || aimed.at.deref() === t || [...(el.labels || [])].some((l) => l.contains(t))) && kept(el)) return true;
    // 按下和松开落在两样东西上时，浏览器把点击给了包着它们的那一块：谁都没点中
    if (el && t !== el && t.contains(el)) return '';
    // 正好重画过：换了元素，还是那样东西
    for (let x = t; x && x !== document.body; x = x.parentElement) if (kindOf(x, false) === aimed.role && lookOf(x, aimed.role) === aimed.look) return true;
    const up = t.closest(CAND) || t;
    return cut(clean(labelOf(up) || texts(up)[0]) || up.tagName.toLowerCase(), 40);
  };
  for (const [type, k] of [['mousedown', 'down'], ['click', 'click'], ['contextmenu', 'click']]) addEventListener(type, (e) => { if (!aimed || !e.isTrusted) return; aimed.heard = true; if (!aimed[k]) aimed[k] = hitBy(e); }, true);
  // 点完再挪一下鼠标：输入按先后排队，听到了后面这一下、没听到前面的按下，才算真的丢了，不是还没到
  // 用 pointermove：挨得近的几下移动，浏览器会并成一次给页面，从它那里才拿得到每一下
  addEventListener('pointermove', (e) => {
    if (!aimed || !e.isTrusted) return;
    for (const m of [...e.getCoalescedEvents(), e]) {
      if (Math.abs(m.clientX - aimed.x) + Math.abs(m.clientY - aimed.y) > 4) continue; // 页面一变，浏览器会照鼠标原来停的地方补一个移动，不算
      if (aimed.from === null) aimed.from = m.clientX;
      else if (m.clientX !== aimed.from) aimed.after = true;
    }
  }, true);
  // { down, click, lost }。down、click：true 点中了，'' 谁都没点中，别的是点到了什么。lost：一下按下、点击都没听到，才能再点一次。没瞄准过（页面刚换）是 null
  const landed = () => aimed && { down: aimed.down, click: aimed.click, lost: aimed.after && !aimed.heard };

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

  return { snapshot, aim, count: () => seq, focused, value, keySends, choose, scroll, has, blank, row, list, box, sendButton, dropAt, previewSend, attachButton, markFileInput, clearFileInputMark, drawn, state, quiet, landed };
};
