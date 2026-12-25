// 顶栏「常用资料」：「文档/WAswitch 资料」文件夹里的文件列在顶栏下面，按住文件名拖进聊天就能发（主进程 shelf.js）。
// 开没开由主进程定（s.shelfOpen，只在网页号的账号页、没锁时为真）；文件名不在状态里，打开时和窗口拿到焦点时自己 shelfList 取。
// 界面只把文件名交给主进程，路径由主进程在资料文件夹里查。文字都用 DOM 节点拼，不用 innerHTML。
// 用到 shell.js 的 h、icon、s、active、isUpgradePage（运行时才调用，加载顺序没关系）。

const sh = {
  open: false,
  files: null, // null：还没列出来；[] 空文件夹
  err: false,
  seq: 0, // 每次列、每次关加一：晚到的旧结果丢掉
  ready: null, // 打开后第一次列文件的 promise（shell.js 的 shellPainted 等它）
  sig: '',
};
const $shelf = document.getElementById('shelf');
const shFn = (k) => (window.wa && typeof window.wa[k] === 'function' ? window.wa[k] : null);

// 文件排成几行（最多三行，再多在里面滚）：资料条按这个高，也告诉主进程，WhatsApp 页面让开一样多
function shCountRows() {
  const list = sh.open && shFn('shelfRows') ? $shelf.querySelector('.sf-list') : null;
  if (!list || (!sh.files && !sh.err)) return;
  const tops = new Set([...list.children].map((x) => x.offsetTop));
  const rows = Math.max(1, Math.min(3, tops.size));
  $shelf.style.setProperty('--shelf-rows', String(rows));
  window.wa.shelfRows(rows);
}
new ResizeObserver(() => requestAnimationFrame(shCountRows)).observe($shelf); // 等一帧再改高度，不在量尺寸的回调里改

async function shLoad(create) {
  if (!sh.open || !shFn('shelfList')) return;
  const my = ++sh.seq;
  let r = null;
  try { r = await window.wa.shelfList(create === true); } catch { r = null; }
  if (my !== sh.seq || !sh.open) return;
  if (r && r.ok && Array.isArray(r.files)) {
    sh.files = r.files.map((f) => (f && typeof f.name === 'string' ? f.name : '')).filter(Boolean);
    sh.err = false;
  } else if (!(r && r.reason === 'denied')) {
    sh.files = null;
    sh.err = true;
  }
  shDraw();
}

async function shReveal(name) {
  if (!shFn('shelfReveal')) return;
  let r = null;
  try { r = await window.wa.shelfReveal(name); } catch { r = null; }
  if (r && r.reason === 'invalid') shLoad(false); // 文件刚被挪走或改名：重新列
}

async function shOpenDir() {
  if (!shFn('shelfOpenDir')) return;
  let r = null;
  try { r = await window.wa.shelfOpenDir(); } catch { r = null; }
  if (!sh.open) return;
  if (r && r.ok) shLoad(false);
  else if (!(r && r.reason === 'denied')) { sh.err = true; shDraw(); }
}

const shClose = () => { if (shFn('shelfToggle')) window.wa.shelfToggle(false); };

// 显示用的名字去掉方向控制字符：名字里藏一个从右往左（U+202E）就能把「gpj.exe」显示成别的样子。交给主进程的还是原名
const SH_BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const shShown = (name) => name.replace(SH_BIDI, '');

function shRow(name) {
  const row = h('div', {
    class: 'sf-row', role: 'listitem', draggable: 'true', tabindex: '0', title: '拖进聊天发送', 'data-name': name,
    // 不让网页自己拖：交给主进程用系统拖动把真的文件拖出去，放到哪里由用户定
    ondragstart: (e) => { e.preventDefault(); if (shFn('shelfDrag')) window.wa.shelfDrag(name); },
    onkeydown: (e) => {
      if (e.target !== row) return;
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      shReveal(name);
    },
  },
  h('span', { class: 'sf-name', title: shShown(name) }, shShown(name)),
  h('button', { class: 'icon-btn sf-reveal', type: 'button', draggable: 'false', title: '在文件夹中显示', 'aria-label': '在文件夹中显示', onclick: () => shReveal(name) }, icon('folder-search', 16)));
  return row;
}

function shDraw() {
  const sig = JSON.stringify([sh.open, sh.err, sh.files]);
  if (sig === sh.sig) return;
  sh.sig = sig;
  if (!sh.open) { $shelf.replaceChildren(); return; }
  let list;
  if (sh.err) list = [h('p', { class: 'sf-msg bad' }, '资料文件夹打不开')];
  else if (!sh.files) list = [];
  else if (!sh.files.length) list = [h('p', { class: 'sf-msg' }, '资料文件夹是空的。')];
  else list = sh.files.map(shRow);
  // 焦点在某一行上时，重画后放回同名的那一行
  const focused = $shelf.contains(document.activeElement) ? document.activeElement.closest('.sf-row') : null;
  const keep = focused ? focused.dataset.name : null;
  $shelf.replaceChildren(
    h('div', { class: 'sf-list', role: 'list', 'aria-label': '常用资料' }, ...list),
    h('div', { class: 'sf-side' }, h('button', { class: 'btn sm sf-open', type: 'button', onclick: shOpenDir }, '打开资料文件夹')));
  if (keep) for (const r of $shelf.querySelectorAll('.sf-row')) if (r.dataset.name === keep) { r.focus(); break; }
  shCountRows();
}

// 每次主进程推状态都调；只在开、关、列表变了时重画（推状态很频繁，拖到一半不能重画）
function renderShelf() {
  const acc = typeof active === 'function' ? active() : null;
  const want = !!(s && s.shelfOpen && s.page === 'account' && acc && acc.mode !== 'lite' && !s.locked && !s.loginLocked && !isUpgradePage());
  $shelf.hidden = !want;
  document.body.classList.toggle('shelf-on', want);
  if (want && !sh.open) {
    sh.open = true;
    sh.files = null;
    sh.err = false;
    shDraw();
    sh.ready = shLoad(true); // 第一次打开时把文件夹建出来
  } else if (!want && sh.open) {
    sh.open = false;
    sh.seq += 1;
    sh.files = null;
    sh.err = false;
    shDraw();
  }
}

$shelf.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing) return;
  e.preventDefault();
  shClose();
});
if (shFn('onShelfRefresh')) window.wa.onShelfRefresh(() => { if (sh.open) shLoad(false); });
