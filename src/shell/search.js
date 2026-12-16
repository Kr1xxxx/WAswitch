// 侧栏工具「搜索」：在本机存的译文记录里找客户说过的话，中文、原文都能搜（主进程 tr-search.js）。
// 结果按号（侧栏的顺序）、再按对话列出；点一个对话切到那个号，能直接打开对话的就打开（主进程 search:open）。
// 只在按回车或点「搜索」时搜，不边打边搜。查的字和结果只在这一页里，锁了、退出登录、换了人都清掉（主进程 search:reset）。
// 高亮用 <mark> 元素拼出来，不用 innerHTML。用到 shell.js 的 h、icon、emojiImg、mini、render、s（运行时才调用，加载顺序没关系）。

const SR_MIN = 2;
const SR_MAX = 80;
const sr = {
  q: '',
  busy: false,
  res: null, // { more, groups: [{ accountId, chats: [{ chatKey, name, total, hits: [{ at, tr, text }] }] }] }
  err: false,
  seq: 0, // 每次搜、每次清空加一：晚到的旧结果丢掉
  opening: '',
  sig: '',
};

const srFn = (k) => (window.wa && typeof window.wa[k] === 'function' ? window.wa[k] : null);
const srLen = (q) => [...q.trim()].length;

// 锁了、登录页、强制更新页、主进程说要清（换了人、退出登录）：查的字和结果都不留
function srClear() {
  if (!sr.q && !sr.res && !sr.err && !sr.busy && !sr.opening) return false;
  sr.seq += 1;
  sr.q = '';
  sr.busy = false;
  sr.res = null;
  sr.err = false;
  sr.opening = '';
  return true;
}

async function srRun() {
  const q = sr.q.trim();
  if (sr.busy || srLen(q) < SR_MIN || srLen(q) > SR_MAX || !srFn('searchRun')) return;
  const my = ++sr.seq;
  sr.busy = true;
  sr.err = false;
  render(true);
  let r = null;
  try { r = await window.wa.searchRun(q); } catch { r = null; }
  if (my !== sr.seq) return; // 这期间清空了或又搜了一次
  sr.busy = false;
  if (r && r.ok && Array.isArray(r.groups)) { sr.res = { more: !!r.more, groups: r.groups }; sr.err = false; }
  else { sr.res = null; sr.err = true; }
  render(true);
}

async function srOpen(accountId, chatKey) {
  if (sr.opening || !srFn('searchOpen')) return;
  const mine = `${accountId}/${chatKey}`;
  sr.opening = mine;
  render(true);
  try { await window.wa.searchOpen(accountId, chatKey); } catch { /* 开不了：主进程已经切到那个号或什么都不做 */ }
  // 这期间又搜了一次也要放开：不然新结果的每一行都点不了
  if (sr.opening !== mine) return;
  sr.opening = '';
  render(true);
}

// 整页重画以后光标回到框里、放在最后（搜的时候、结果回来时都重画）
function srFocus() {
  const i = document.querySelector('#content .sr-q');
  if (!i) return;
  i.focus();
  const n = i.value.length;
  i.setSelectionRange(n, n);
}

// 年月日：今天的只写几点几分，今年的写几月几日
function srDate(at) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const d = new Date(at);
  const n = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

// { pre, hit, post } -> 文字，命中的那段包在 <mark> 里
function srLine(cls, sn) {
  if (!sn || typeof sn !== 'object') return null;
  const str = (x) => (typeof x === 'string' ? x : '');
  const hit = str(sn.hit);
  return h('div', { class: cls }, str(sn.pre), hit ? h('mark', null, hit) : null, str(sn.post));
}

function srChat(acc, c) {
  const key = `${acc.id}/${c.chatKey}`;
  const hits = Array.isArray(c.hits) ? c.hits : [];
  const label = c.name || '未记下名字的对话';
  return h('button', { type: 'button', class: 'sr-chat', 'data-key': key, disabled: !!sr.opening, title: label, onclick: () => srOpen(acc.id, c.chatKey) },
    h('div', { class: 'sr-l1' },
      h('span', { class: `sr-name${c.name ? '' : ' none'}` }, label),
      c.total > hits.length ? h('span', { class: 'sr-n' }, `共 ${c.total} 条`) : null),
    hits.map((x) => h('div', { class: 'sr-hit' },
      srLine('sr-zh', x.tr),
      h('span', { class: 'sr-date' }, srDate(x.at)),
      srLine('sr-orig', x.text))));
}

function srResults() {
  if (sr.err) return h('div', { class: 'note bad', role: 'status' }, '搜索失败，请再试一次');
  if (!sr.res) return null;
  const byId = new Map(s.accounts.map((a) => [a.id, a]));
  // 号删了、藏起来了：那一组不再显示
  const groups = sr.res.groups.filter((g) => g && byId.has(g.accountId) && Array.isArray(g.chats) && g.chats.length);
  if (groups.length !== sr.res.groups.length) sr.res.groups = groups;
  // 没搜完（超过 4 秒、文件太多）又一个都没找到：不说「没有找到」
  if (!groups.length) return h('p', { class: 'empty-line', role: 'status' }, sr.res.more ? '没搜完，换个更具体的词再试。' : '没有找到。');
  const order = new Map(s.accounts.map((a, i) => [a.id, i]));
  groups.sort((a, b) => order.get(a.accountId) - order.get(b.accountId));
  return h('div', { class: 'sr-list' },
    groups.map((g) => {
      const a = byId.get(g.accountId);
      return h('section', { class: 'sr-acc' },
        h('div', { class: 'sr-ah' }, mini(a), h('span', { class: 'sr-acc-name' }, a.name)),
        g.chats.map((c) => srChat(a, c)));
    }),
    sr.res.more ? h('p', { class: 'empty-line sr-more' }, '结果较多，只显示最近的 30 个对话。') : null);
}

function searchPage(entering) {
  const page = h('div', { class: 'page narrow sr-page' }, h('h1', null, '搜索'));
  if (!s.accounts.length) { page.append(h('p', { class: 'empty-line' }, '没有账号。')); return page; }
  const enter = (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    srRun();
  };
  const go = h('button', { type: 'button', class: 'btn primary sr-go', disabled: sr.busy || srLen(sr.q) < SR_MIN, onclick: srRun }, sr.busy ? '正在搜索' : '搜索');
  const input = h('input', {
    class: 'sr-q', type: 'text', value: sr.q, maxlength: String(SR_MAX), placeholder: '客户说过的话，中文或原文', 'aria-label': '搜索客户说过的话',
    autocomplete: 'off', spellcheck: 'false', onkeydown: enter,
    oninput: (e) => { sr.q = e.target.value; if (!sr.busy) go.disabled = srLen(sr.q) < SR_MIN; },
  });
  if (entering) requestAnimationFrame(() => { if (input.isConnected) input.focus(); });
  page.append(h('div', { class: 'sr-bar' }, input, go));
  const res = srResults();
  if (res) page.append(res);
  return page;
}

// 什么时候整页重画：换进这一页、自己的状态变了、号的名字图标变了。打字时不重画（主进程推状态不打断输入）
function searchSig() {
  return JSON.stringify([s.accounts.map((a) => [a.id, a.name, a.color, a.emoji]), sr.seq, sr.busy, sr.err, !!sr.res, sr.opening]);
}

if (srFn('onSearchReset')) {
  window.wa.onSearchReset(() => { if (srClear() && s && s.page === 'search') render(true); });
}
