// 软件界面：左侧账号栏、顶栏、右侧卡片里的页面（代理断开提示、编辑账号、设置、首次打开）。
// WhatsApp 页面本身是主进程叠在卡片上面的独立视图，这里不碰它。
// 所有来自用户或账号的数据一律用 textContent 显示，不拼 HTML。

const COLORS = RADIX.ACCOUNT_COLORS; // src/colors/radix.js
const COLOR_NAMES = ['绿色', '紫色', '橙色', '蓝色', '粉色', '灰色'];
// 代理预设：直连 + Clash 本机端口（7891–7893 一直显示，7890–7899 里别的端口开着或被别的号用着才显示）+ 带密码模板
const PORT_DEFAULT = [7891, 7892, 7893];
const PORT_RANGE = [7890, 7891, 7892, 7893, 7894, 7895, 7896, 7897, 7898, 7899];
const portUrl = (port) => `socks5://127.0.0.1:${port}`;
// 本机端口代理的端口号（socks5://127.0.0.1:7891 → { port: 7891, socks: true }），别的地址返回 null
function localProxyPort(raw) {
  const m = /^(socks5|socks4|https?):\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})\/?$/i.exec(String(raw || '').trim());
  return m ? { port: Number(m[2]), socks: m[1].toLowerCase().startsWith('socks') } : null;
}
// 名字太长时截短（完整的放在悬停提示里）
const shortName = (n) => (n.length > 8 ? `${n.slice(0, 7)}…` : n);
const usedText = (names) => `「${shortName(names[0])}」${names.length > 1 ? `等 ${names.length} 个号` : ''}在用`;
// 一个端口在预设按钮上的状态：[class, 文字, 悬停说明]
function portStatus(st) {
  if (!st) return ['wait', '检测中…', '正在检测这个端口有没有开'];
  if (st.usedBy.length) return ['used', usedText(st.usedBy), `「${st.usedBy.join('」「')}」已经在用这个端口，两个号会是同一个出口 IP。${st.open ? '' : '（端口现在也没开）'}`];
  if (!st.open) return ['off', '没开', '这个端口现在没开：Clash 没开，或者还没在 Clash 里开这个端口'];
  if (!st.socks) return ['bad', '不能用', '端口被别的程序占着，或者要密码，不能当 socks5 代理用'];
  return ['ok', '能用', '端口开着，可以当代理用。点「测试」看出口 IP'];
}
let liveColor = null; // 编辑页里点了色块、还没保存的颜色（窗口背景先跟着变）

// 图标只有一套：src/icons/icons.js（Lucide），index.html 先引入它。dock.js、trpage.js、lite.js、ai-reply.js 也用这个 icon()
const icon = (name, size = 16) => Icons.icon(name, size);

// 复制成功：按钮原地换成绿色小对勾（同位置同大小，缩放+描线动画），约 1.5 秒后变回原样。不弹提示（shen 2026-10-26）
function copyFlash(btn) {
  if (btn._copyTimer) clearTimeout(btn._copyTimer);
  else {
    btn._copyOld = { kids: [...btn.childNodes], title: btn.title, minWidth: btn.style.minWidth, height: btn.style.height };
    btn.style.minWidth = `${btn.offsetWidth}px`;
    btn.style.height = `${btn.offsetHeight}px`;
  }
  const size = btn.classList.contains('dk-tool') ? 18 : 14;
  btn.replaceChildren(icon('check', size));
  btn.title = '已复制';
  btn.classList.remove('copy-back');
  btn.classList.add('copy-ok');
  btn._copyTimer = setTimeout(() => {
    const o = btn._copyOld;
    btn.replaceChildren(...o.kids);
    btn.title = o.title;
    btn.style.minWidth = o.minWidth;
    btn.style.height = o.height;
    btn.classList.remove('copy-ok');
    btn.classList.add('copy-back');
    btn._copyTimer = null;
    btn._copyOld = null;
  }, 1500);
}

// 状态按钮：点了要等结果的按钮，在原位置转圈，再显示 ✓ 或 ✗ 一会儿，然后变回原样。
// 几种状态的文字叠在同一格里，按钮宽度取最宽的那个，切换时不跳。
// 界面经常整块重画，状态记在 morphState[key] 里，重画出来的新按钮照样显示；结束后按 key 找到页面上的按钮更新。
// run() 返回 { ok: true/false }；返回别的（比如没填完就提前 return）直接回到原样。
// labels: { idle, busy, ok?, err? }，没给 ok/err 就不显示那一步。
// 状态由主进程推送决定时传 attrs.busy（true/false）：点了先转圈，之后跟着推送重画
const morphState = {};
const MORPH_HOLD = 1800;
function morphPaint(b) {
  const m = morphState[b.dataset.morph];
  const st = b._busy ? 'busy' : (m && m.st) || 'idle';
  if (b._st && b._st !== st) { b.classList.remove('mb-anim'); void b.offsetWidth; b.classList.add('mb-anim'); }
  b._st = st;
  b.dataset.st = st;
  // 转圈时不用 disabled：disabled 会把键盘焦点丢掉。点击由下面的判断挡住
  b.disabled = b._off;
  b.setAttribute('aria-disabled', String(b._off || st === 'busy'));
  b.setAttribute('aria-busy', String(st === 'busy'));
}
function morphBtn(key, labels, run, attrs = {}) {
  const { disabled, busy, ...rest } = attrs;
  const part = (st, mark, text) => (text ? h('span', { class: `mb-${st}` }, mark, text) : null);
  const b = h('button', { type: 'button', ...rest, class: `${rest.class || 'btn'} morph`, 'data-morph': key, 'aria-live': 'polite' },
    part('idle', null, labels.idle),
    part('busy', h('span', { class: 'mb-spin', 'aria-hidden': 'true' }), labels.busy),
    part('ok', icon('check', 14), labels.ok),
    part('err', icon('x', 14), labels.err));
  b._off = !!disabled;
  b._busy = !!busy;
  if (busy !== undefined) {
    b.addEventListener('click', () => { if (b._busy) return; b._busy = true; morphPaint(b); run(); });
    morphPaint(b);
    return b;
  }
  b.addEventListener('click', async () => {
    const m = morphState[key];
    if ((m && m.st === 'busy') || b._busy) return;
    if (m) clearTimeout(m.timer);
    const set = (st) => {
      morphState[key] = { st };
      document.querySelectorAll(`[data-morph="${CSS.escape(key)}"]`).forEach(morphPaint);
    };
    set('busy');
    let r;
    try { r = await run(); } catch (e) { console.error('[morphBtn]', key, e); r = { ok: false }; }
    const st = r && r.ok === true && labels.ok ? 'ok' : r && r.ok === false && labels.err ? 'err' : 'idle';
    set(st);
    if (st !== 'idle') morphState[key].timer = setTimeout(() => set('idle'), MORPH_HOLD);
  });
  morphPaint(b);
  return b;
}
// key 里带一次性部分（比如编辑页每开一次换一个 editorNonce）时，开新的之前把同前缀的旧状态删掉，morphState 不会越攒越多
function morphDrop(prefix, keep) {
  for (const k of Object.keys(morphState)) if (k.startsWith(prefix) && k !== keep) { clearTimeout(morphState[k].timer); delete morphState[k]; }
}

// 小工具：h('div', { class: 'x', onclick() {} }, '文字', 子元素...)
// 几段并排的短文字，用间距隔开，不用中点（shen 2026-10-28）。样式 .seg 在 shell.css
function segs(...xs) {
  return xs.filter((x) => x !== null && x !== undefined && x !== false && x !== '').map((x) => h('span', { class: 'seg' }, x));
}

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') for (const [p, val] of Object.entries(v)) { if (p.startsWith('--')) el.style.setProperty(p, val); else el.style[p] = val; }
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// 报错的原话（英文错误码、对方的原话）收在“详细信息”里，平时不占地方，排查时点开看。
// 界面经常整块重画，点开过的记下来，重画后还是开着
const rawOpen = new Set();
function rawDetail(text) {
  if (!text) return null;
  const el = h('details', { class: 'err-raw', open: rawOpen.has(text) }, h('summary', null, '详细信息'), h('code', null, text));
  el.addEventListener('toggle', () => { if (el.open) rawOpen.add(text); else rawOpen.delete(text); if (rawOpen.size > 50) rawOpen.clear(); });
  return el;
}

// ---------- 过渡动画 ----------
// 界面每次状态变化都整块重画，CSS transition 接不上。这里按“槽位”记住上次的值，值真的变了才给新元素放一次动画。
// 动画只用 opacity/transform，时长在 src/tokens.css 的 --fx 里统一改；系统开了“减少动态效果”就不动
const fxLast = new Map();
function fxChanged(slot, key, first = true) {
  const had = fxLast.has(slot);
  const prev = fxLast.get(slot);
  if (fxLast.size > 3000) fxLast.clear();
  fxLast.set(slot, key);
  return had ? prev !== key : first;
}
// 给元素放一次动画；同一个元素再放时先摘掉 class 重排一下，才能重新开始
function fxPlay(el, cls = 'fx-in') {
  if (!el || !el.classList) return el;
  if (el.classList.contains(cls)) { el.classList.remove(cls); void el.offsetWidth; }
  el.classList.add(cls);
  return el;
}
function fx(slot, key, el, cls = 'fx-in', first = true) {
  if (el && fxChanged(slot, key, first)) fxPlay(el, cls);
  return el;
}

// 主进程挪 WhatsApp 页面前问一声（main.js 的 layoutAfterPaint）：收到的状态画完了没有。常用资料刚打开时等文件列出来，不先露一条空的
async function shellPainted() {
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  await frame();
  if (sh.open && !sh.files && !sh.err) { await sh.ready; await frame(); }
  await frame();
}

// 去掉条件不成立时留下的 null，避免 append 把它当成文字 "null"
const kids = (...xs) => xs.flat().filter((x) => x !== null && x !== undefined && x !== false);

const $side = document.getElementById('side');
const $top = document.getElementById('topbar');
const $ai = document.getElementById('aibar');
const $aiDoing = document.getElementById('aidoing');
const $content = document.getElementById('content');
const $lock = document.getElementById('lock');
const $panel = document.getElementById('panel');
let s = null; // 主进程推过来的状态
let shown = ''; // 当前卡片里画的是哪个页面，用来决定是否重画
let settingsTab = 'quick'; // 打开设置先看到「快捷设置」
let checkResult = null;
let checkRunning = false;
// 跑一次隔离自检（自检页和快捷设置共用，结果也共用）
let checkAutoRan = false;
async function runCheckNow() {
  checkRunning = true; render(true);
  try { checkResult = await window.wa.runCheck(); } finally { checkRunning = false; render(true); }
}
// 团队页：操作结果（状态推送会重画页面，值存在这里不丢）
const teamForm = { result: '', detail: '', showUpload: false };
// 缓存大小：进入“内存”设置时查一次（30 秒内不重复查）
let cacheInfo = { mb: null, at: 0, busy: false, result: '' };
let memClean = { busy: false, result: '' };
// 立即清理内存（内存页和快捷设置共用）
async function runMemClean() {
  memClean.busy = true; memClean.result = ''; render(true);
  const r = await window.wa.memClean();
  memClean.busy = false;
  if (r.error) memClean.result = r.error;
  else {
    const skip = r.skipped ? `${r.skipped} 个有未读、刚切走或正在加载/下载的跳过了。` : '';
    if (r.recycled) memClean.result = `已刷新 ${r.recycled} 个后台账号，预计省下约 ${mb(r.savedMB)}，一分钟内占用数字会更新。${skip}`;
    else if (r.skipped) memClean.result = `这次没有刷新。${skip}`;
    else memClean.result = '后台账号都刚刷新过或占用不大，不用清理。';
  }
  render(true);
  return { ok: !r.error };
}
const memCleanBtn = (cls) => morphBtn('memClean', { idle: '立即清理', busy: '清理中', ok: '完成', err: '失败' }, runMemClean, { class: cls, disabled: !s.accounts.length });
function refreshCacheSize() {
  if (cacheInfo.busy || Date.now() - cacheInfo.at < 30000) return;
  cacheInfo.at = Date.now();
  window.wa.cacheSize().then((r) => { cacheInfo.mb = Math.round(r.bytes / 1048576); render(true); }, () => {});
}

const active = () => (s.accounts || []).find((a) => a.id === s.activeId);
const mb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${n} MB`);

// 账号头像：打包的 emoji 图（src/emoji），Mac 和 Windows 显示一样。没有 emoji 的（不该出现）退回名字第一个字
function emojiImg(a, size) {
  const e = a && window.EMOJI ? window.EMOJI.get(a.emoji) : null;
  return e ? h('img', { class: 'emo', src: `../emoji/svg/${e.id}.svg`, alt: '', width: size, height: size, draggable: 'false' }) : null;
}
function avatarOf(a, extra = '') {
  const img = emojiImg(a, 24);
  return h('span', { class: `avatar${img ? ' emoji' : ''}${extra}`, style: img ? null : { background: RADIX.avatarColor(a.color) } }, img || a.name.trim().charAt(0) || '?');
}
// 列表里名字前面的小图标（以前是颜色小方块）
const mini = (a) => emojiImg(a, 16) || h('span', { class: 'sw', style: { background: a ? a.color : 'var(--sand-7)' } });

// ---------- 侧栏 ----------

// 拖动排序：拖的过程中不重画侧栏（重画会打断拖动），松手后再画
let dragId = null;
let sideStale = false;
function dropOn(el, groupId, beforeId) {
  el.addEventListener('dragover', (e) => {
    if (!dragId || dragId === beforeId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('drop');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('drop');
    const id = dragId;
    dragId = null;
    if (id && id !== beforeId) window.wa.moveAccount(id, groupId, beforeId || '');
  });
}
function draggable(el, id) {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    dragId = id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    dragId = null;
    el.classList.remove('dragging');
    if (sideStale) { sideStale = false; renderSide(); }
  });
}

function accountRow(acc) {
  const on = acc.id === s.activeId && s.page === 'account';
  // 自己关了通知，或者所在分组整组关了，都显示成灰色
  const quiet = acc.muted || acc.groupMuted;
  const avatar = avatarOf(acc, acc.ai ? ' ai' : '');
  // 从没登录过的号停在二维码页是正常的第一步：灰色“等待扫码”，不标红
  const { waiting, lost } = AccSub.qrState(acc);
  const liteNotOpen = acc.mode === 'lite' && acc.liteStatus !== 'open';
  const blind = !!(acc.blind && !acc.problem && !lost && !waiting);
  const blindTip = blind ? '读不到对话，可能要更新软件' : '';
  const ledTone = acc.problem || lost ? ' bad' : (waiting || acc.primaryClash || acc.exitChange || liteNotOpen || blind) ? ' warn' : '';
  avatar.append(h('span', { class: `acc-led${ledTone}`, 'aria-hidden': 'true' }));
  if (acc.problem || lost) avatar.append(h('span', { class: 'dot bad' }, '!'));
  else if (blind) avatar.append(h('span', { class: 'dot warn', title: blindTip }, '!'));
  else if (s.collapsed && acc.unread) avatar.append(h('span', { class: `dot${quiet ? ' quiet' : ''}` }, acc.unread > 9 ? '9+' : acc.unread));
  const via = acc.mode === 'lite' ? `轻量模式，${acc.proxyLabel}` : acc.proxyLabel;
  const tip = [acc.name, acc.ai ? 'AI 正在操作' : '', s.locked ? '' : acc.phone, via, acc.note, acc.unread ? `${acc.unread} 个未读对话` : '', acc.problem, waiting ? '等待扫码登录' : lost ? '需要扫码登录' : '', blindTip].filter(Boolean).join('\n');
  // 名字下面一行：有问题时写问题，平时写号码尾号（完整号码和连接方式在悬停提示里）。锁着时不露号码（acc-sub.js）
  const baseSub = AccSub.accountSub(acc, s.locked);
  const showBlindSub = blind && !acc.primaryClash && !acc.exitChange;
  const sub = showBlindSub ? blindTip : baseSub;
  const mute = quiet ? h('span', { class: 'mute', title: acc.muted ? '不弹通知' : '所在分组整组不弹通知' }, icon('bell-off', 13)) : null;
  const row = h('button', {
    class: `row acc-row${on ? ' on' : ''}`, 'data-k': acc.id, style: { '--acc-color': acc.color }, title: tip, 'aria-current': on ? 'true' : null,
    onclick: () => window.wa.switchTo(acc.id),
    oncontextmenu: (e) => { e.preventDefault(); window.wa.context(acc.id); },
  },
  avatar,
  h('span', { class: 'meta' },
    h('span', { class: 'name' },
      h('span', { class: 'name-text' }, acc.name),
      acc.mode === 'lite' ? h('span', { class: 'acc-kind' }, '轻量') : null),
    sub ? h('span', { class: `sub${acc.problem || lost ? ' bad' : (acc.primaryClash || acc.exitChange || showBlindSub) ? ' warn' : ''}${mute ? ' has-mute' : ''}` }, mute ? [h('span', { class: 'sub-text' }, sub), mute] : sub) : null),
  sub ? null : mute, // 静音图标跟在号码后面，不占名字那一行；没有第二行时才放在名字右边
  acc.unread ? h('span', { class: `pill${quiet ? ' quiet' : ''}` }, acc.unread) : null);
  draggable(row, acc.id);
  dropOn(row, acc.groupId || '', acc.id);
  return row;
}

// 分组的组头：点一下折叠/展开，右键改名、整组静音、解散；把号拖到组头上就放进这个组的最后
// 没放进分组的号排在最前面，不加组头
function groupHead(g) {
  if (s.editGroupId === g.id && !s.collapsed) {
    let done = false;
    const commit = (name) => { if (done) return; done = true; window.wa.groupRename(g.id, name); };
    const input = h('input', {
      class: 'group-name', value: g.name, maxlength: '20', 'aria-label': '分组名称',
      onkeydown: (e) => {
        if (e.isComposing || e.keyCode === 229) return; // 输入法还在选字，这个回车是上屏，不算改完
        if (e.key === 'Enter') commit(input.value);
        if (e.key === 'Escape') commit(g.name);
      },
      onblur: () => commit(input.value),
    });
    requestAnimationFrame(() => { input.focus(); input.select(); });
    return h('div', { class: 'group-head editing' }, icon('chevron-down', 12), input);
  }
  // 箭头一直是朝下的那个，折起来转 -90°（不放动画）
  const chev = icon('chevron-down', 12);
  chev.classList.add('gchev');
  const head = h('button', {
    // 折着时里面的号看不到，AI 在里面操作就把圈画在这一行
    class: `group-head${g.collapsed ? ' closed' : ''}${g.collapsed && s.accounts.some((a) => a.groupId === g.id && a.ai) ? ' ai' : ''}`,
    'data-k': g.id,
    title: `${g.name}：${g.count} 个号${g.muted ? '，整组不弹通知' : ''}${g.collapsed ? '（已折叠，点开）' : ''}\n右键：改名、整组不弹通知、解散`,
    'aria-expanded': String(!g.collapsed),
    onclick: () => window.wa.groupToggle(g.id),
    oncontextmenu: (e) => { e.preventDefault(); window.wa.groupContext(g.id); },
  },
  s.collapsed ? null : chev, // 侧栏收起时组头只是一条短分隔线（shell.css body.collapsed .group-head::before）
  h('span', { class: 'gname' }, g.collapsed ? segs(g.name, h('span', { class: 'count' }, g.count)) : g.name),
  g.muted ? h('span', { class: 'mute', title: '整组不弹通知' }, icon('bell-off', 12)) : null,
  g.collapsed && g.unread ? h('span', { class: `pill${g.muted ? ' quiet' : ''}` }, g.unread) : null);
  dropOn(head, g.id, null);
  return head;
}

// 侧栏「账号」旁的 + 号：弹出菜单选添加账号还是添加分组（菜单在主进程里弹，和右键菜单一样）
function addBtn() {
  const on = s.page === 'editor' && !s.editorId;
  return h('button', {
    class: `icon-btn add-btn${on ? ' on' : ''}`, title: '添加', 'aria-label': '添加', 'aria-haspopup': 'menu',
    onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); window.wa.addMenu(Math.round(r.left), Math.round(r.bottom + 4)); },
  }, icon('plus', 18));
}

// 「账号」那一行：把号拖到这里就移出分组，放到最前面那段的最后（没放进分组的号一个都不剩时也能拖回来）
function sideLabel() {
  const el = h('div', { class: 'label side-label' }, s.collapsed ? null : h('span', null, ...segs('账号', h('span', { class: 'count' }, s.accounts.length))), addBtn());
  if ((s.groups || []).length) dropOn(el, '', null);
  return el;
}

// 账号列表：没放进分组的号排在最前面（不加组头），再按组排
function accountList() {
  const groups = s.groups || [];
  if (!groups.length) return s.accounts.map(accountRow);
  const out = s.accounts.filter((a) => !a.groupId).map(accountRow);
  for (const g of groups) {
    out.push(groupHead(g));
    // 折叠的组只藏起侧栏里的行（页面照常开着、照常收消息）；正在看的那个号仍然露出来
    const rows = s.accounts.filter((a) => a.groupId === g.id && (!g.collapsed || (a.id === s.activeId && s.page === 'account'))).map(accountRow);
    out.push(...rows);
  }
  return out;
}

// 0 账号首次启用引导态或强制登录锁屏态：左侧栏切换为方案 A 双阶硬件领航轨
// 已有账号的正常用户（如从设置页打开登录/换绑）保留原有账号列表侧栏
function isOnboardingSide() {
  return !!(s && (s.loginLocked || (!s.accounts.length && (s.page === 'login' || s.page === 'welcome'))));
}
function onboardingTelemetry() {
  const st = (s && s.team) || {};
  const upgrade = !!(loginForm.upgradeRequired || st.upgradeRequired);
  const disabled = !!(loginForm.disabled || st.login === 'disabled');
  const offline = !upgrade && !disabled && !!(loginForm.offline || (st.locked && st.login === 'ok') || st.offline);
  const led = upgrade ? 'warn' : (disabled || offline) ? 'bad' : 'ok';
  const label = upgrade ? '需更新' : disabled ? '已停用' : offline ? '后台离线' : '在线';
  const rawVer = (s && s.about && s.about.version) || (s && s.update && s.update.current) || '';
  const version = rawVer ? (rawVer.startsWith('v') ? rawVer : `v${rawVer}`) : '';
  return { upgrade, disabled, offline, led, label, version };
}
function teamBadgeInfo(st) {
  if (!st) return { name: '来财团队', email: '' };
  const name = st.teamName || st.orgName || st.userName || st.user || '来财团队';
  return { name, email: st.email || '' };
}
function renderOnboardingSide() {
  const isWelcome = s.page === 'welcome';
  const st = s.team || {};
  const step1Done = isWelcome && st.login === 'ok';
  const skipped = isWelcome && !step1Done;
  const tele = onboardingTelemetry();
  const teamInfo = teamBadgeInfo(st);
  const brandLedCls = tele.led === 'warn' ? ' warn' : tele.led === 'bad' ? ' bad' : '';
  const step1LedCls = tele.led === 'warn' ? 'dark-warn' : tele.led === 'bad' ? 'dark-bad' : 'dark-ok';
  const step1Sub = step1Done ? teamInfo.name : skipped ? '稍后绑定' : '邮箱验证身份';
  const step2Sub = isWelcome ? '起名并扫码上线' : '绑定后开启';
  const u = s.update;
  // 426 版本过旧锁屏态严格收口单入口：左栏底不叠加全宽更新卡，仅在遥测位用琥珀微灯提示「需更新」
  const sideUpd = !tele.upgrade && u && ['downloading', 'downloaded'].includes(u.status) ? updateCard() : null;
  const showSettingsBtn = isWelcome && !s.loginLocked && !tele.upgrade;
  $side.append(...kids(
    h('div', { class: 'ob-head' },
      h('div', { class: 'ob-brand' },
        h('span', { class: 'ob-brand-glyph' }, icon('brand', 14), h('span', { class: `ob-brand-led${brandLedCls}`, 'aria-hidden': 'true' })),
        h('span', { class: 'brand' }, 'WAswitch'))),
    h('div', { class: 'ob-rail-label' }, '首次启用'),
    h('div', { class: 'ob-steps' },
      h('div', { class: `ob-step${!isWelcome ? ' active' : step1Done ? ' done' : ''}` },
        h('span', { class: 'ob-step-dot' }, step1Done ? icon('check', 11) : h('span', { class: `ob-led ${!isWelcome ? step1LedCls : 'dark-off'}`, 'aria-hidden': 'true' })),
        h('div', { class: 'ob-step-meta' },
          h('span', { class: 'ob-step-num' }, '01'),
          h('span', { class: 'ob-step-title' }, '绑定来财团队'),
          h('span', { class: 'ob-step-sub' }, step1Sub))),
      h('div', { class: `ob-step${isWelcome ? ' active' : ''}` },
        h('span', { class: 'ob-step-dot' }, h('span', { class: `ob-led ${isWelcome ? 'dark-ok' : 'dark-off'}`, 'aria-hidden': 'true' })),
        h('div', { class: 'ob-step-meta' },
          h('span', { class: 'ob-step-num' }, '02'),
          h('span', { class: 'ob-step-title' }, '添加首个账号'),
          h('span', { class: 'ob-step-sub' }, step2Sub)))),
    step1Done ? h('div', { class: 'ob-team-badge' },
      h('div', { class: 'ob-team-top' }, h('span', { class: 'ob-led dark-ok', 'aria-hidden': 'true' }), h('span', { class: 'ob-team-name', title: teamInfo.name }, teamInfo.name)),
      teamInfo.email ? h('div', { class: 'ob-team-sub', title: teamInfo.email }, teamInfo.email) : null) : null,
    h('div', { class: 'ob-telemetry' },
      sideUpd,
      isWelcome ? null : h('div', { class: 'ob-status-card' },
        h('div', { class: 'ob-status-row' },
          h('span', null, '团队服务'),
          h('span', { class: 'ob-status-val' }, h('span', { class: `ob-led ${step1LedCls}`, 'aria-hidden': 'true' }), h('span', null, tele.label))),
        tele.version ? h('div', { class: 'ob-status-row' },
          h('span', null, '客户端'),
          h('span', { class: 'ob-status-val' }, tele.version)) : null),
      showSettingsBtn ? h('button', {
        type: 'button',
        class: 'ob-side-settings',
        onclick: () => {
          settingsTab = 'quick';
          window.wa.showPage('settings');
          render(true);
        },
      }, icon('settings', 14), h('span', null, '设置')) : null)));
}

// 键盘焦点停在侧栏、顶栏的哪个按钮上：整块重画后放回同一个。认 data-k（账号、分组），没有就认 aria-label，再没有认字。
// 只管键盘走过去的（:focus-visible）：鼠标点过的不放回，免得凭空冒出焦点环；焦点已经在别处、锁着时也不动
const focusKey = (b) => b.dataset.k || b.getAttribute('aria-label') || b.textContent;
function keepFocus(root, draw) {
  const at = document.activeElement;
  const key = at && at.tagName === 'BUTTON' && root.contains(at) && at.matches(':focus-visible') ? focusKey(at) : '';
  draw();
  if (!key || document.activeElement !== document.body || s.locked || s.loginLocked || isUpgradePage()) return;
  const b = [...root.querySelectorAll('button')].find((x) => focusKey(x) === key);
  if (b) b.focus({ preventScroll: true });
}

let sideActive = null; // 侧栏上次画的时候在看哪个号
function renderSide() {
  if (dragId) { sideStale = true; return; }
  // 正在给分组改名：不重画，免得输入框被换掉
  const editing = document.activeElement && document.activeElement.classList.contains('group-name');
  if (editing && s.editGroupId) return;
  // 账号多了列表能滚：重画后停在原来的位置（设置页的分页列表是另一个，不接着用）
  const old = $side.querySelector('.list');
  const [top, kind] = old ? [old.scrollTop, old.dataset.list] : [0, ''];
  keepFocus($side, drawSide);
  const list = $side.querySelector('.list');
  const switched = sideActive !== s.activeId;
  sideActive = s.activeId;
  if (!top || !list || list.dataset.list !== kind) return;
  list.scrollTop = top;
  // 换到了露不出来的号：照旧回到最上面
  const row = switched && list.querySelector('.acc-row.on');
  if (!row) return;
  const [r, box] = [row.getBoundingClientRect(), list.getBoundingClientRect()];
  if (r.bottom <= box.top || r.top >= box.bottom) list.scrollTop = 0;
}
function drawSide() {
  const mac = s.platform === 'darwin';
  const upgLocked = isUpgradePage();
  $side.classList.toggle('upgrade-locked', upgLocked);
  $side.replaceChildren();
  $side.append(h('div', { class: 'win-drag' }));
  if (isOnboardingSide()) {
    renderOnboardingSide();
    document.body.classList.toggle('mac', mac);
    return;
  }
  if (s.page === 'settings' && !upgLocked) {
    $side.append(
      h('button', { class: 'back', onclick: () => window.wa.showPage('account') }, icon('chevron-left', 14), '返回账号'),
      h('div', { class: 'list', 'data-list': 'settings' }, settingsGroups().map(([title, tabs], i) => [
        i ? h('div', { class: 'tab-group' }, title) : null,
        ...tabs.map(([id, label]) =>
          h('button', { class: `tab${settingsTab === id ? ' on' : ''}`, onclick: () => { settingsTab = id; trSay = ''; render(true); } }, label,
            id === 'about' && updateReady() ? h('span', { class: 'tab-dot', title: '有新版本' }) : null))]).flat()));
    return;
  }
  const label = s.collapsed ? '展开侧栏' : '收起侧栏';
  $side.append(...kids(
    h('div', { class: 'head' },
      s.collapsed ? null : h('span', { class: 'brand' }, 'WAswitch'),
      h('button', { class: 'icon-btn', 'data-k': 'collapse', title: label, 'aria-label': label, onclick: () => window.wa.toggleCollapse() }, icon('panel-left', 18))),
    sideLabel(),
    h('div', { class: 'list', 'data-list': 'accounts' }, accountList()),
    s.collapsed ? null : h('div', { class: 'label side-tools' }, '工具'),
    h('div', { class: 'tool-list' },
      h('button', { class: `row tool-row${s.page === 'translate' ? ' on' : ''}`, title: '翻译', 'aria-label': '翻译', 'aria-current': s.page === 'translate' ? 'page' : null, onclick: () => window.wa.showPage('translate') },
        h('span', { class: 'avatar tool' }, icon('languages', 18)), s.collapsed ? null : h('span', { class: 'name' }, '翻译')),
      unrepliedRow(),
      h('button', { class: `row tool-row${s.page === 'opennum' ? ' on' : ''}`, title: '开聊', 'aria-label': '开聊', 'aria-current': s.page === 'opennum' ? 'page' : null, onclick: () => window.wa.showPage('opennum') },
        h('span', { class: 'avatar tool' }, icon('message-circle-plus', 18)), s.collapsed ? null : h('span', { class: 'name' }, '开聊')),
      h('button', { class: `row tool-row${s.page === 'search' ? ' on' : ''}`, title: '搜索', 'aria-label': '搜索', 'aria-current': s.page === 'search' ? 'page' : null, onclick: () => window.wa.showPage('search') },
        h('span', { class: 'avatar tool' }, icon('search', 18)), s.collapsed ? null : h('span', { class: 'name' }, '搜索'))),
    h('div', { class: 'grow' })));
  const upd = updateCard();
  if (upd) $side.append(upd);
  // 内存卡平时不占位置：设了总上限、用到八成以上才出现（到八成黄，超过上限红）
  const memLevel = sideMemLevel();
  if (memLevel) {
    const total = s.accounts.reduce((n, a) => n + (a.memMB || 0), 0) || 1;
    $side.append(h('div', { class: `membox ${memLevel}`, title: `近似值：只统计每个账号的主页面进程\n上限 ${mb(s.settings.capMB)}` },
      h('div', { class: 'top' }, h('span', null, '内存'), h('b', null, mb(s.totalMB))),
      h('div', { class: 'bars' }, s.accounts.map((a) => h('span', { style: { width: `${((a.memMB || 0) / total) * 100}%`, background: a.color } })))));
  }
  const totalUnread = s.accounts.reduce((n, a) => n + (a.unread || 0), 0);
  const bell = h('button', { class: `icon-btn bell${s.page === 'overview' ? ' on' : ''}`, title: `未读总览和通知记录${totalUnread ? `\n共 ${totalUnread} 个未读对话` : ''}`, 'aria-label': '未读总览', onclick: () => window.wa.showPage('overview') }, icon('bell', 18));
  if (totalUnread) bell.append(h('span', { class: s.collapsed ? 'dot' : 'pill quiet' }, totalUnread > 99 ? '99+' : totalUnread));
  const showUpdDot = updateReady() && !upgLocked;
  $side.append(h('div', { class: 'foot' },
    h('button', { class: 'icon-btn', title: showUpdDot ? `设置\n新版本 ${s.update.version} 已就绪` : '设置', 'aria-label': '设置', onclick: () => { if (isUpgradePage()) return; settingsTab = 'quick'; window.wa.showPage('settings'); render(true); } }, icon('settings', 18),
      showUpdDot ? h('span', { class: 'dot new', 'aria-hidden': 'true' }) : null),
    !upgLocked && s.settings?.showUpdateButton ? checkUpdateBtn() : null,
    bell));
  if (upgLocked) {
    for (const b of $side.querySelectorAll('button')) { b.disabled = true; b.tabIndex = -1; }
  }
  document.body.classList.toggle('mac', mac);
}

// 侧栏内存卡：'' 不显示，'warn' 用到总上限的八成，'bad' 超过上限
function sideMemLevel() {
  const st = s.settings || {};
  const used = s.totalMB || 0;
  if (!s.accounts.length || !used || st.autoRecycle === false || !(st.capMB > 0)) return '';
  return used > st.capMB ? 'bad' : used >= st.capMB * 0.8 ? 'warn' : '';
}

// 侧栏底部的“检查更新”按钮（设置里打开才显示）：点了只是立刻检查一次，下载和安装照旧走更新卡片
function checkUpdateBtn() {
  const u = s.update;
  const st = u ? u.status : 'dev';
  const busy = st === 'checking' || st === 'downloading';
  const title = {
    dev: '检查更新\n开发版不检查更新',
    off: '检查更新\n这种安装方式不能自动更新',
    checking: '正在检查更新…',
    downloading: `正在下载 ${u && u.version}`,
    downloaded: `新版本 ${u && u.version} 已就绪`,
    none: u && u.needLogin ? '检查更新\n登录团队后才能检查更新' : u && u.pending ? '检查更新\n新版本正在上传' : '检查更新\n已是最新版本',
    error: '检查更新\n上次检查失败',
  }[st] || '检查更新';
  return h('button', { class: `icon-btn upd-check${busy ? ' busy' : ''}`, title, 'aria-label': '检查更新', disabled: st === 'dev' || st === 'off',
    onclick: () => { if (st === 'downloaded') { settingsTab = 'about'; window.wa.showPage('settings'); } else if (!busy) window.wa.updateCheckOnly(); } }, icon('refresh-cw', 16));
}

// ---------- 侧栏里的更新提示 ----------
// 下载中显示进度，下载好显示“立即更新”。点“稍后”只在这次运行里藏起这个版本的提示（关于页和设置图标上的小点还在）
let updateHidden = '';
const updateReady = () => !!(s.update && s.update.status === 'downloaded');
// 设置侧栏分组：最上面是快捷设置（不带分组标题），常用设置在前，诊断和其他在后。
// 团队页只在登记过后台后常驻；没登记时从「关于 › 加入团队…」点进去才临时出现。
function settingsGroups() {
  const showTeam = (s.team && (s.team.joined || s.team.policy !== 'off')) || settingsTab === 'team';
  return [
    ['', [['quick', '快捷设置']]],
    ['分项设置', [['general', '通用'], ['translate', '翻译'], ['notify', '通知'], ['memory', '内存']]],
    ['诊断', [['check', '隔离自检'], ['net', '连接记录']]],
    ['其他', [['tips', '使用提示'], showTeam ? ['team', '团队'] : null, ['mcp', 'AI 接口'], ['about', '关于']].filter(Boolean)],
  ];
}

// 点过更新、下好后还没装时的说明：在等什么
function updateWaitLine(u) {
  return u.waitReason ? `${u.waitReason}，结束后自动更新` : '';
}
function openAbout() { settingsTab = 'about'; window.wa.showPage('settings'); render(true); }
function updateCard() {
  if (isUpgradePage()) return null;
  const u = s.update;
  if (s.collapsed) return null;
  if (u && ['downloading', 'downloaded'].includes(u.status)) {
    if (u.status === 'downloaded' && updateHidden === u.version) return null;
    if (u.status === 'downloading') {
      return h('button', { class: 'updcard busy', 'data-k': 'updcard', title: !u.manual ? '下载完自动更新' : u.userAsked ? '下载完会自动打开安装包' : '下载好后会提示你', onclick: openAbout },
        h('div', { class: 'top' }, h('span', { class: 'updicon' }, icon('download', 13)), h('span', { class: 'grow' }, `正在下载 ${u.version}`), h('b', null, `${u.percent}%`)),
        h('div', { class: 'progress thin' }, h('span', { style: { width: `${u.percent}%` } })));
    }
    const ready = { line: u.manual ? '打开后把新的 WAswitch 拖进「应用程序」替换旧版。' : updateWaitLine(u) };
    return h('div', { class: 'updcard ready', role: 'status' },
      h('div', { class: 'top' }, h('span', { class: 'updicon' }, icon('download', 13)), h('b', { class: 'grow' }, `新版本 ${u.version} 已就绪`)),
      ready.line ? h('small', null, ready.line) : null,
      h('div', { class: 'updbtns' },
        h('button', { class: 'later', onclick: () => { updateHidden = u.version; if (u.waitReason) window.wa.updateLater(); render(); } }, '稍后'),
        h('button', { class: 'go', onclick: () => window.wa.updateInstall() }, u.manual ? '打开安装包' : '立即更新')));
  }
  const needUpgrade = !!(s.team && s.team.upgradeRequired);
  if (!needUpgrade) return null;
  const canAuto = !!(s.team && s.team.login === 'ok' && u && !['dev', 'off'].includes(u.status));
  const checking = !!(u && u.status === 'checking');
  return h('div', { class: 'updcard ready', role: 'status' },
    h('div', { class: 'top' }, h('span', { class: 'updicon' }, icon('download', 13)), h('b', { class: 'grow' }, '需要更新')),
    h('small', null, canAuto ? '这个版本太旧，请更新 WAswitch' : '这个版本太旧，请联系管理员获取最新安装包'),
    canAuto
      ? h('div', { class: 'updbtns' },
        h('button', { class: 'go', disabled: checking, onclick: () => window.wa.updateCheck() }, checking ? '检查中…' : '检查并更新'))
      : null);
}

// ---------- 顶栏 ----------

// 鼠标停在线路上：出口 IP 和上次测到的时间
function exitTitle(acc) {
  if (acc.direct) return acc.mode === 'lite' ? '网络线路：直连（这台电脑的真实 IP）' : '网络线路：直连（跟随电脑的系统代理）';
  if (!acc.exitIp) return '网络线路。还没测过出口 IP，可以在编辑里点「测试」，或跑一次隔离自检';
  const at = acc.exitAt ? `（上次测到：${new Date(acc.exitAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}）` : '';
  const lat = acc.latency ? `\n最近一次检测用时 ${acc.latency.ms} ms（设置 › 连接记录 里有掉线和延迟记录）` : '';
  return `网络线路：出口 IP ${acc.exitIp}${at}${lat}`;
}

// 线路：出口 IP 直接显示；巡检发现 IP 变了就标黄，点一下表示知道了
function exitChip(acc) {
  if (acc.problem) return h('span', { class: 'chip exit bad', title: exitTitle(acc) }, h('span', { class: 'chip-led bad', 'aria-hidden': 'true' }), h('span', null, acc.problemShort));
  // 换主号后后台比对发现这个轻量小号和主号出口相同：标黄，换个代理端口或节点后消失
  if (acc.primaryClash) return h('span', { class: 'chip exit night', title: `和主号的出口 IP 相同：${acc.primaryClash}。请在编辑账号里换一个代理端口或节点。` }, h('span', { class: 'chip-led warn', 'aria-hidden': 'true' }), h('span', null, `和主号同一个 IP ${acc.primaryClash}`));
  const ch = acc.exitChange;
  if (ch) {
    const when = new Date(ch.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const moved = ch.fromLabel && ch.toLabel && ch.fromLabel !== ch.toLabel;
    return h('button', {
      class: 'chip exit night', type: 'button',
      title: `${when} 巡检发现出口 IP 变了：${ch.from} → ${ch.to}${moved ? `（${ch.fromLabel} → ${ch.toLabel}，国家也变了）` : ''}。机场节点常会自动换 IP，频繁变化容易被 WhatsApp 当成异常。点一下表示知道了。`,
      onclick: () => window.wa.exitAck(acc.id),
    }, h('span', { class: 'chip-led warn', 'aria-hidden': 'true' }), h('span', null, ...segs(`出口 IP 变了${moved ? `（${ch.toLabel}）` : ''}`, ch.to)));
  }
  return h('span', { class: 'chip exit', title: exitTitle(acc) }, h('span', { class: 'chip-led', 'aria-hidden': 'true' }), h('span', null, ...(acc.exitIp && !acc.direct ? segs(acc.proxyLabel, acc.exitIp) : [acc.proxyLabel])));
}

// 当地时间：按账号的时区显示，22:00–8:00 变黄，提醒这时候发消息不像真人。5:00 前写“深夜”，5:00–8:00 写“清晨”
const clockFormats = new Map();
function clockParts(tz) {
  const key = tz || '';
  if (!clockFormats.has(key)) {
    clockFormats.set(key, new Intl.DateTimeFormat('zh-CN', { ...(tz ? { timeZone: tz } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  const parts = Object.fromEntries(clockFormats.get(key).formatToParts(new Date()).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  const night = hour >= 22 || hour < 8;
  return { text: `${parts.hour}:${parts.minute}`, hour, night, when: night ? (hour >= 5 && hour < 8 ? '清晨' : '深夜') : '' };
}
// 当前对话的客户在哪个时区（主进程按客户号码算好推过来，不带号码）：{ accountId, zone: { tz, place, approx } | null }
let peer = null;
// 认不出客户（群聊、查不到号码）时，同时显示伦敦、纽约、加州的时间（客户在欧美，不显示本机时间，shen 2026-10-27）
const DEFAULT_ZONES = [{ tz: 'Europe/London', place: '伦敦' }, { tz: 'America/New_York', place: '纽约' }, { tz: 'America/Los_Angeles', place: '加州' }];
function clockChip(acc) {
  const chip = h('span', { class: 'chip clock' }, icon('clock', 12), h('span'));
  const draw = () => {
    // 认得出客户号码：显示客户当地时间；认不出：显示伦敦、纽约、加州时间
    const z = peer && peer.accountId === acc.id ? peer.zone : null;
    if (z) {
      const c = clockParts(z.tz);
      chip.lastChild.replaceChildren(...segs(`客户 ${z.approx ? '约 ' : ''}${z.place} ${c.text}`, c.night ? c.when : null));
      chip.classList.toggle('night', c.night);
      chip.classList.add('peer');
      chip.title = `客户当地时间（按客户号码的国家码和区号推算：${z.tz}）${z.approx ? '。这个国家有好几个时区，号码看不出具体在哪，按主要时区显示，仅供参考' : ''}${c.night ? `。客户那边现在是${c.when}，这时候发消息容易打扰客户` : ''}`;
      return;
    }
    // 只写城市和时间，不写星期（设计复查第 2 条）：“伦敦 16:44  纽约 11:44  加州 08:44”
    const zones = DEFAULT_ZONES.map((d) => ({ ...d, ...clockParts(d.tz) }));
    chip.lastChild.replaceChildren(...segs(...zones.map((x) => `${x.place} ${x.text}`)));
    const night = zones.every((x) => x.night); // 几个地方都是深夜 / 清晨才标黄
    chip.classList.toggle('night', night);
    chip.classList.remove('peer');
    chip.title = `${zones.map((x) => `${x.place}（${x.tz}）`).join('、')}的时间，认不出客户时默认显示。打开有号码的私聊时，这里会换成客户的当地时间${night ? '。这几个地方现在都是休息时间' : ''}`;
  };
  draw();
  chip.draw = () => { draw(); fitTop(); };
  return chip;
}
window.wa.onPeerZone((z) => {
  peer = z && typeof z === 'object' ? z : null;
  const c = $top.querySelector('.chip.clock');
  if (c && c.draw) c.draw();
});
// 每 20 秒只刷新时钟文字，不重画整个顶栏
setInterval(() => {
  if ($top.hidden || document.hidden) return;
  const c = $top.querySelector('.chip.clock');
  if (c && c.draw) c.draw();
}, 20000);

// 顶栏放不下时按优先级整块藏起来，不出现省略号（设计复查第 2 条）。
// data-fit 小的先藏：备注 → 线路 → 时钟 → 有问题的线路。账号名和右边的按钮（刷新、常用资料、工作台、账号菜单）一直留着
function fitTop() {
  if ($top.hidden) return;
  const items = [...$top.querySelectorAll('[data-fit]')].sort((x, y) => x.dataset.fit - y.dataset.fit);
  items.forEach((el) => el.classList.remove('fit-off'));
  $top.classList.add('fitting');
  for (const el of items) {
    if ($top.scrollWidth <= $top.clientWidth) break;
    el.classList.add('fit-off');
  }
  $top.classList.remove('fitting');
}
// 顶栏按自己的宽度重排，不看窗口：拖窗口、收起展开侧栏，宽度一变就重新藏放
let topW = 0;
new ResizeObserver(([e]) => {
  const w = Math.round(e.contentRect.width);
  if (w && w !== topW) { topW = w; fitTop(); }
}).observe($top);

function isUpgradePage() {
  return !!(s && s.team && s.team.upgradeRequired && s.team.login === 'ok' && !(s.loginLocked && s.page === 'login'));
}

function renderTop() {
  if (isUpgradePage()) {
    $top.classList.remove('ob-topbar');
    $top.hidden = true;
    return;
  }
  if (s.page === 'login' || s.page === 'welcome') {
    $top.hidden = false;
    $top.classList.add('ob-topbar');
    // 首次使用页顶栏留空（只当窗口拖动区），也不画线
    if (s.page === 'welcome') { $top.replaceChildren(); return; }
    const title = isOnboardingSide() ? '步骤 1 绑定来财团队' : '绑定来财团队';
    $top.replaceChildren(h('span', { class: 'ob-topbar-title' }, title));
    return;
  }
  $top.classList.remove('ob-topbar');
  const acc = active();
  // 锁着时整条顶栏不画（不占高度、没有底线），锁屏卡片在整块主区居中；账号名、出口 IP、内存这些都不露出来。
  // 窗口照样能从顶上拖：锁屏页顶上有一条一样高的透明拖动区（shell.css 的 .lockpage::before）
  $top.hidden = !(s.page === 'account' && acc) || !!s.locked;
  if ($top.hidden) { if (s.locked) $top.replaceChildren(); return; }
  const lite = acc.mode === 'lite';
  // 缩放和内存在右边“⋯”菜单里（设计复查第 2 条）
  const exit = exitChip(acc);
  exit.dataset.fit = acc.problem || exit.classList.contains('night') ? 4 : 2;
  const clock = clockChip(acc);
  clock.dataset.fit = 3;
  keepFocus($top, () => $top.replaceChildren(...kids(
    emojiImg(acc, 16), h('span', { class: 'who', title: acc.note || null }, acc.name),
    acc.note ? h('span', { class: 'who-note', 'data-fit': 1 }, acc.note) : null,
    h('span', { class: 'grow' }),
    s.aiDoing ? aiDoing() : null,
    exit,
    clock,
    // 右边的按钮放成一组：刷新、常用资料（只有网页号）、工作台、账号菜单（shen 2026-10-27 把刷新挪到最前）
    h('span', { class: 'top-acts' },
      h('button', { class: 'icon-btn', title: lite ? '重新连接' : '刷新', 'aria-label': lite ? '重新连接' : '刷新', onclick: () => window.wa.reload(acc.id) }, icon('rotate-cw', 18)),
      // 常用资料（shelf-ui.js）：只有网页号有
      lite ? null : h('button', { class: `icon-btn shelf-btn${s.shelfOpen ? ' on' : ''}`, title: '常用资料', 'aria-label': '常用资料', 'aria-pressed': String(!!s.shelfOpen), onclick: () => window.wa.shelfToggle() }, icon('folder-open', 18)),
      h('button', { class: `icon-btn${s.panelOpen ? ' on' : ''}`, title: `工作台：客户资料、翻译、AI 回复（${s.platform === 'darwin' ? 'Cmd' : 'Ctrl'} + Shift + K）`, 'aria-label': '工作台', 'aria-pressed': String(!!s.panelOpen), onclick: () => window.wa.panelToggle() }, icon('panel-right', 18)),
      h('button', { class: 'icon-btn', title: '账号菜单（右键账号也可以打开）', 'aria-label': '账号菜单', onclick: () => window.wa.context(acc.id, 'top') }, icon('ellipsis', 18))))));
  fitTop();
}

// 右侧工作台顶部的切页：客户资料（未建档新客单聊时右上 6px 暖橙轻点）/ 翻译（翻译有未读数）/ AI 回复（服务器开通了才有，见 ai-reply.js）。
// 做成等分的分段按钮，这一行只放页签（2026-12-13）：自动翻译开关在翻译页「回复」那一行右边（dock.js 的 dockTabTools），
// 读最近几条在 AI 输入框左下的菜单里（ai-reply.js 的 arBoxTools），新对话在 AI 回复页最上面（arTop）。
// 没有收起按钮了（shen 2026-10-27），收起用顶栏的“工作台”按钮或 Ctrl/Cmd + Shift + K。
// 页签都不带图标（2026-12-04 去掉了翻译的）；话术页 2026-12-04 去掉了（存着的话术留在本机，MCP 的 list_quick_replies 还能读）
function crmUnsavedDot() {
  const st = crm.st;
  if (!st || !s || st.accountId !== s.activeId || typeof CrmCard === 'undefined') return false;
  const info = CrmCard.stripInfo(st, Date.now());
  return !!(info && info.create);
}
function syncCrmDot() {
  const lbl = $panel.querySelector('.wb-tabs .tb-tab[data-tab="customers"] .tb-lbl');
  if (!lbl) return;
  const want = crmUnsavedDot();
  const old = lbl.querySelector('.crm-dot');
  if (want && !old) lbl.append(h('span', { class: 'crm-dot', title: '当前新客尚未存到来财', 'aria-label': '未建档新客' }));
  else if (!want && old) old.remove();
}
function panelHead() {
  const tab = (id, label) => {
    const on = s.panelTab === id;
    const badge = id === 'translate' && !on && dk.unread > 0 ? h('span', { class: 'tb-badge', 'aria-label': `${dk.unread} 条新消息` }, dk.unread > 99 ? '99+' : String(dk.unread)) : null;
    const dot = id === 'customers' && crmUnsavedDot() ? h('span', { class: 'crm-dot', title: '当前新客尚未存到来财', 'aria-label': '未建档新客' }) : null;
    const content = id === 'customers' ? h('span', { class: 'tb-lbl' }, label, dot) : label;
    return h('button', { class: `tb-tab${on ? ' on' : ''}`, role: 'tab', 'data-tab': id, 'aria-selected': String(on), onclick: () => { if (!on) window.wa.panelTab(id); } }, content, badge);
  };
  return h('div', { class: 'wb-tabs', role: 'tablist', 'aria-label': '工作台' },
    tab('customers', '客户资料'), tab('translate', '翻译'), (ar.cap || s.panelTab === 'ai') ? tab('ai', 'AI 回复') : null);
}
function refreshPanelHead() {
  const old = $panel.querySelector('.wb-tabs');
  if (old) old.replaceWith(panelHead());
}

// AI 正在操作：写明是哪个软件，按下「停止」马上停，不等松手：AI 正好点了会换页的按钮时，换页的重画会把按钮换掉，等松手就丢了这一下（onclick 留给键盘）。账号页在顶栏里（WhatsApp 页面盖不到，也不用挪它的位置），别的页面浮在右上角
const aiDoing = () => h('span', { class: 'ai-doing', role: 'status', 'data-ai-skip': '' }, h('span', { class: 'ai-doing-who', title: s.aiDoing }, s.aiDoing), h('span', null, '正在操作'),
  h('button', { class: 'btn', onpointerdown: (e) => { if (e.button === 0) window.wa.aiStop(); }, onclick: () => window.wa.aiStop() }, '停止'));
function renderAiDoing() {
  const float = !!s.aiDoing && $top.hidden;
  $aiDoing.hidden = !float;
  keepFocus($aiDoing, () => $aiDoing.replaceChildren(...(float ? [aiDoing()] : [])));
}

// AI（MCP 客户端）想切换账号或打开添加页，但用户正在打字：问一下，不直接切
function renderAi() {
  const r = s.aiRequest;
  $ai.hidden = !r;
  if (!r) return;
  const what = r.kind === 'add'
    ? (r.name ? `AI 想打开「添加账号」（预填「${r.name}」）` : 'AI 想打开「添加账号」')
    : `AI 想切到「${r.name}」`;
  $ai.replaceChildren(
    h('span', { class: 'grow' }, what),
    h('button', { class: 'btn', onclick: () => window.wa.aiAnswer(false) }, '忽略'),
    h('button', { class: 'btn primary', onclick: () => window.wa.aiAnswer(true) }, r.kind === 'add' ? '打开' : '切换'));
}

// 删除、清空、解散分组不先问，直接做，然后在旁边给几秒“撤销”（主进程发来 undo:offer）。
// 放在用户刚才操作的地方，而且不能被 WhatsApp 页面盖住：panel 右侧面板列表底部；
// 账号页的其他操作（侧栏解散分组）放顶栏；其他页面（设置、未读总览）放内容区底部。再删别的，换成新的这一条
const UNDO_SHOW_MS = 8000;
const UNDO_MAX_MS = 14000; // 主进程 15 秒后就不认了：鼠标停在上面也最多留这么久
let undoBox = null;
let undoTimer = null;
let undoCap = null;
let undoGone = null;
let undoWatch = null; // 撤销条显示期间盯着工作台：客户卡开关表单、滚动时重新摆放
function hideUndo() {
  clearTimeout(undoTimer);
  clearTimeout(undoCap);
  undoTimer = null;
  undoCap = null;
  if (undoWatch) undoWatch();
  undoWatch = null;
  if (undoBox) undoBox.remove();
  undoBox = null;
  placeDownloadToast();
  const g = undoGone;
  undoGone = null;
  if (g) g();
}
function undoRect(where) {
  const visible = (el) => el && !el.hidden && el.getBoundingClientRect().width > 0;
  const panel = document.getElementById('panel');
  // 客户资料页统一在 .cc-scroll 里滚动：撤销条按滚动区底部居中放置
  const list = panel && panel.querySelector('.cc-scroll');
  if (where === 'panel' && visible(panel)) {
    const box = (visible(list) ? list : panel).getBoundingClientRect();
    // AI 回复页：对话贴着底，最下面是「帮我回」和输入框；撤销条放在对话区顶上（刚点的「新对话」旁边），不盖住按钮
    const talk = panel.querySelector('.ar-talk');
    if (visible(talk)) return { r: talk.getBoundingClientRect(), at: 'top' };
    // 客户卡的新建、编辑表单底部固定着「取消」「保存」，翻译页底下是「放进输入框」：撤销条放到按钮条上面，不盖住按钮
    const acts = panel.querySelector('.lc-form-acts, .dk-acts');
    if (!visible(acts)) return { r: box, at: 'bottom' };
    return { r: { left: box.left, width: box.width, bottom: Math.min(acts.getBoundingClientRect().top, box.bottom) }, at: 'bottom', gap: 10 };
  }
  const hist = document.querySelector('.tp-hist');
  if (where === 'tp-hist' && s.page === 'translate' && visible(hist)) return { r: hist.getBoundingClientRect(), at: 'middle' };
  if (s.page === 'account' && visible($top)) return { r: $top.getBoundingClientRect(), at: 'middle' };
  return { r: document.getElementById('body').getBoundingClientRect(), at: 'bottom' };
}
function placeUndo() {
  if (!undoBox) return;
  const { r, at, gap = 12 } = undoRect(undoBox.dataset.where);
  const w = Math.max(0, r.width - 16);
  Object.assign(undoBox.style, { left: `${r.left + r.width / 2}px`, maxWidth: `${w}px` });
  if (at === 'top') Object.assign(undoBox.style, { top: `${r.top + gap}px`, bottom: '', transform: 'translateX(-50%)' });
  else if (at === 'middle') Object.assign(undoBox.style, { top: `${r.top + r.height / 2}px`, bottom: '', transform: 'translate(-50%, -50%)' });
  else Object.assign(undoBox.style, { top: '', bottom: `${window.innerHeight - r.bottom + gap}px`, transform: 'translateX(-50%)' });
}
async function runUndo(o) {
  hideUndo();
  let ok = false;
  try { ok = await window.wa.undo(o.token); } catch {}
  if (!ok) return;
  if (o.kind === 'tr') { try { const r = await window.wa.trConfig(); tr.cfg = r.config; tr.modes = r.modes; } catch {} render(true); }
  else if (o.kind === 'notif') loadNotifLog();
  else if (o.kind === 'netlog') loadNetLog();
}
// 也给只存在界面里的东西用（翻译页的最近记录）：onUndo 自己放回去，onGone 在撤销条没点就消失时调用
function showUndo(text, where, onUndo, onGone) {
  if (s && (s.locked || isUpgradePage() || s.loginLocked)) return;
  hideUndo();
  undoGone = onGone || null;
  const btn = h('button', { class: 'undo-btn', type: 'button', onclick: () => { undoGone = null; hideUndo(); onUndo(); } }, '撤销');
  undoBox = h('div', { class: 'undo', role: 'status', 'data-where': where || 'body' }, h('span', { class: 'undo-text' }, String(text || '')), btn);
  // 鼠标停在上面时不消失
  const arm = () => { clearTimeout(undoTimer); undoTimer = setTimeout(hideUndo, UNDO_SHOW_MS); };
  undoBox.addEventListener('mouseenter', () => clearTimeout(undoTimer));
  undoBox.addEventListener('mouseleave', arm);
  document.body.append(undoBox);
  placeUndo();
  // 客户卡自己重画（打开、关掉表单）不经过 render()，滚动时按钮条也会挪：这两种都跟着重新摆放
  const panel = document.getElementById('panel');
  let frame = 0;
  const again = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; placeUndo(); }); };
  const mo = panel ? new MutationObserver(again) : null;
  if (mo) mo.observe(panel, { childList: true, subtree: true });
  document.addEventListener('scroll', again, true);
  undoWatch = () => { if (mo) mo.disconnect(); document.removeEventListener('scroll', again, true); cancelAnimationFrame(frame); };
  arm();
  undoCap = setTimeout(hideUndo, UNDO_MAX_MS);
  placeDownloadToast();
}
window.wa.onUndoOffer((o) => {
  if (!o || !Number.isInteger(o.token)) return;
  showUndo(o.text, o.where, () => runUndo(o));
});

// 下载完成提示条：复用 .undo 简洁样式，但完全独立于撤销槽（不覆盖 undoBox / undoTimer）
const DL_TOAST_DONE_MS = 10000;
const DL_TOAST_FAIL_MS = 5000;
const DL_TOAST_RESUME_MIN_MS = 4000;
const dlActiveMap = new Map(); // downloadId -> { downloadId, accountId, fileName, savePath }
let dlToastBox = null;
let dlToastTimer = null;
let dlToastAccountId = '';
let dlToastDownloadId = null;
let dlToastHovered = false;
let dlToastSaving = false;
let dlToastDuration = 0;
let dlToastRemaining = 0;
let dlToastStartedAt = 0;
let dlToastSeq = 0;
let dlToastToken = '';
function hideDownloadToast() {
  clearTimeout(dlToastTimer);
  dlToastTimer = null;
  dlToastAccountId = '';
  dlToastDownloadId = null;
  dlToastHovered = false;
  dlToastSaving = false;
  dlToastDuration = 0;
  dlToastRemaining = 0;
  dlToastStartedAt = 0;
  dlToastToken = '';
  dlToastSeq += 1;
  if (dlToastBox) dlToastBox.remove();
  dlToastBox = null;
}
function clearAllDownloadToasts() {
  dlActiveMap.clear();
  hideDownloadToast();
}
function latestActiveDownload() {
  let last = null;
  for (const item of dlActiveMap.values()) last = item;
  return last;
}
function pauseDownloadToastTimer() {
  if (!dlToastTimer) return;
  clearTimeout(dlToastTimer);
  dlToastTimer = null;
  dlToastRemaining = Math.max(0, dlToastRemaining - (Date.now() - dlToastStartedAt));
}
function resumeDownloadToastTimer() {
  if (!dlToastBox || dlToastHovered || dlToastSaving || dlToastDuration <= 0) return;
  if (dlToastRemaining <= 0) { hideDownloadToast(); return; }
  clearTimeout(dlToastTimer);
  dlToastStartedAt = Date.now();
  dlToastTimer = setTimeout(hideDownloadToast, dlToastRemaining);
}
function armDownloadToastTimer(ms) {
  clearTimeout(dlToastTimer);
  dlToastTimer = null;
  dlToastDuration = ms > 0 ? ms : 0;
  dlToastRemaining = dlToastDuration;
  if (dlToastDuration > 0 && !dlToastHovered && !dlToastSaving) {
    dlToastStartedAt = Date.now();
    dlToastTimer = setTimeout(hideDownloadToast, dlToastRemaining);
  }
}
function ensureDownloadToastBox() {
  if (dlToastBox) return dlToastBox;
  dlToastBox = h('div', { class: 'undo dl-toast', role: 'status', 'data-toast': 'download' });
  dlToastBox.addEventListener('mouseenter', () => {
    dlToastHovered = true;
    pauseDownloadToastTimer();
  });
  dlToastBox.addEventListener('mouseleave', () => {
    dlToastHovered = false;
    resumeDownloadToastTimer();
  });
  document.body.append(dlToastBox);
  return dlToastBox;
}
function placeDownloadToast() {
  if (!dlToastBox) return;
  const panel = document.getElementById('panel');
  const panelVisible = !!(panel && !panel.hidden && panel.getBoundingClientRect().width > 0);
  // 账号页绝不从顶栏向下推入原生 WebContentsView 底下：右侧工作台可见时优先放工作台底部；
  // 否则放顶栏，若顶栏正被 undoBox 占用则暂隐，等 hideUndo() 后自动显现
  const where = s.page === 'account' && panelVisible ? 'panel' : 'body';
  const { r, at, gap = 12 } = undoRect(where);
  if (at === 'middle' && undoBox && undoBox.dataset.where !== 'panel' && undoBox.dataset.where !== 'tp-hist') {
    dlToastBox.hidden = true;
    return;
  }
  dlToastBox.hidden = false;
  const w = Math.max(0, r.width - 16);
  const sameAnchor = !!undoBox && (
    where === 'panel'
      ? undoBox.dataset.where === 'panel'
      : (at === 'bottom' && undoBox.dataset.where !== 'panel' && undoBox.dataset.where !== 'tp-hist')
  );
  const stackOffset = sameAnchor ? 44 : 0;
  Object.assign(dlToastBox.style, { left: `${r.left + r.width / 2}px`, maxWidth: `${w}px` });
  if (at === 'middle') Object.assign(dlToastBox.style, { top: `${r.top + r.height / 2}px`, bottom: '', transform: 'translate(-50%, -50%)' });
  else Object.assign(dlToastBox.style, { top: '', bottom: `${window.innerHeight - r.bottom + gap + stackOffset}px`, transform: 'translateX(-50%)' });
}
function showDownloadToast(d) {
  if (!d) { clearAllDownloadToasts(); return; }
  const kind = typeof d.kind === 'string' && d.kind ? d.kind : 'done';
  const hasDlId = d.downloadId !== undefined && d.downloadId !== null;
  const dlId = hasDlId ? d.downloadId : null;
  const fileName = typeof d.fileName === 'string' ? d.fileName : '';

  if (kind === 'start') {
    if (!fileName) return;
    if (hasDlId) {
      dlActiveMap.delete(dlId);
      dlActiveMap.set(dlId, { downloadId: dlId, accountId: d.accountId, fileName, savePath: d.savePath });
    }
    if (dlToastSaving) return;
  } else if (kind === 'done') {
    if (hasDlId) dlActiveMap.delete(dlId);
    if (dlToastSaving) return;
    if (!fileName) return;
  } else if (kind === 'fail') {
    if (hasDlId) dlActiveMap.delete(dlId);
    if (dlToastSaving) return;
    if (d.state === 'cancelled') {
      const matchesCurrent = hasDlId ? (!!dlToastBox && dlToastDownloadId === dlId) : true;
      if (!matchesCurrent) return;
      const fallback = latestActiveDownload();
      if (fallback) {
        showDownloadToast({ kind: 'start', ...fallback });
        return;
      }
      hideDownloadToast();
      return;
    }
    if (!fileName) return;
  } else if (kind !== 'missing' && kind !== 'error') {
    if (!fileName) return;
  }

  if (kind === 'saved' && dlToastBox && dlToastToken && d.savedToken && dlToastToken === d.savedToken) return;

  dlToastSeq += 1;
  const seq = dlToastSeq;
  dlToastSaving = false;
  dlToastDownloadId = dlId;
  dlToastToken = kind === 'saved' && typeof d.savedToken === 'string' ? d.savedToken : '';
  if (typeof d.accountId === 'string') dlToastAccountId = d.accountId;

  const closeBtn = h('button', {
    class: 'dl-toast-close',
    type: 'button',
    'aria-label': '关闭',
    onclick: () => hideDownloadToast(),
  }, '×');

  let text = '';
  const acts = [];
  let timeoutMs = 0;

  if (kind === 'start') {
    text = `正在下载 ${fileName}…`;
    acts.push(closeBtn);
    timeoutMs = 0;
  } else if (kind === 'done') {
    text = `已保存 ${fileName}`;
    const openBtn = h('button', {
      class: 'undo-btn',
      type: 'button',
      onclick: () => {
        hideDownloadToast();
        if (typeof window.wa.openDownloadFolder === 'function') {
          window.wa.openDownloadFolder({ accountId: d.accountId, savePath: d.savePath }).catch(() => {});
        }
      },
    }, '打开文件夹');
    const saveBtn = h('button', {
      class: 'undo-btn',
      type: 'button',
      onclick: () => {
        if (dlToastSaving || typeof window.wa.saveDownloadAs !== 'function') return;
        dlToastHovered = false;
        dlToastSaving = true;
        pauseDownloadToastTimer();
        openBtn.disabled = true;
        saveBtn.disabled = true;
        window.wa.saveDownloadAs({ accountId: d.accountId, savePath: d.savePath }).then((r) => {
          if (seq !== dlToastSeq) return;
          dlToastSaving = false;
          if (r && r.ok && r.savedToken) {
            showDownloadToast({ kind: 'saved', downloadId: dlId, accountId: d.accountId, fileName: r.fileName || fileName, savedToken: r.savedToken });
            return;
          }
          if (r && r.reason === 'missing') {
            showDownloadToast({ kind: 'missing', downloadId: dlId, accountId: d.accountId });
            return;
          }
          if (r && (r.reason === 'locked' || r.reason === 'account')) {
            hideDownloadToast();
            return;
          }
          if (r && (r.canceled || r.reason === 'busy')) {
            openBtn.disabled = false;
            saveBtn.disabled = false;
            dlToastRemaining = Math.max(dlToastRemaining, DL_TOAST_RESUME_MIN_MS);
            resumeDownloadToastTimer();
            return;
          }
          showDownloadToast({ kind: 'error', downloadId: dlId, accountId: d.accountId });
        }).catch(() => {
          if (seq !== dlToastSeq) return;
          dlToastSaving = false;
          showDownloadToast({ kind: 'error', downloadId: dlId, accountId: d.accountId });
        });
      },
    }, '另存为…');
    acts.push(openBtn, saveBtn, closeBtn);
    timeoutMs = DL_TOAST_DONE_MS;
  } else if (kind === 'saved') {
    text = `已另存 ${fileName}`;
    const openSavedBtn = h('button', {
      class: 'undo-btn',
      type: 'button',
      onclick: () => {
        if (typeof window.wa.openSavedDownload === 'function' && d.savedToken) {
          window.wa.openSavedDownload(d.savedToken).then((r) => {
            if (seq !== dlToastSeq) return;
            if (r && r.reason === 'missing') showDownloadToast({ kind: 'missing', downloadId: dlId, accountId: d.accountId });
            else hideDownloadToast();
          }).catch(() => {
            if (seq === dlToastSeq) hideDownloadToast();
          });
        } else {
          hideDownloadToast();
        }
      },
    }, '打开文件夹');
    acts.push(openSavedBtn, closeBtn);
    timeoutMs = DL_TOAST_DONE_MS;
  } else if (kind === 'fail') {
    text = `下载未完成：${fileName}`;
    acts.push(closeBtn);
    timeoutMs = DL_TOAST_FAIL_MS;
  } else if (kind === 'missing') {
    text = '原文件已移走或删除';
    acts.push(closeBtn);
    timeoutMs = DL_TOAST_FAIL_MS;
  } else if (kind === 'error') {
    text = '另存失败，请换个位置再试';
    acts.push(closeBtn);
    timeoutMs = DL_TOAST_FAIL_MS;
  } else {
    return;
  }

  const box = ensureDownloadToastBox();
  box.replaceChildren(h('span', { class: 'undo-text' }, text), h('div', { class: 'dl-toast-acts' }, ...acts));
  placeDownloadToast();
  armDownloadToastTimer(timeoutMs);
}
if (typeof window.wa.onDownloadDone === 'function') {
  window.wa.onDownloadDone((d) => {
    if (!d) { clearAllDownloadToasts(); return; }
    if (s.locked || s.page === 'login' || isUpgradePage()) return;
    showDownloadToast(d);
  });
}
window.addEventListener('resize', () => { placeUndo(); placeDownloadToast(); });

// ---------- 卡片里的页面 ----------


// 按出错的类型配按钮：重连没用的情况不给“重新连接”，直连号不提代理和 Clash
function problemButtons(acc) {
  const btn = (text, onclick, primary) => h('button', { class: `btn${primary ? ' primary' : ''}`, onclick }, text);
  const del = () => btn('删除这个号…', () => window.wa.remove(acc.id));
  // 自动重试时也给「重新连接」：点了马上重连，自动重试从头算
  const retry = (text = '重新连接', primary = true) => btn(text, () => window.wa.retry(acc.id), primary);
  switch (acc.problemKind) {
    case 'authError': return [del()];
    case 'banned': return [del(), retry('仍要重试', false)];
    case 'outdated': return [btn('检查并更新', () => { settingsTab = 'about'; window.wa.showPage('settings'); window.wa.updateCheck(); }, true)];
    case 'loggedOut': case 'qrExpired': return [retry('重新扫码')];
    case 'teamProxy': return [btn('设置代理', () => window.wa.edit(acc.id), true)];
    case 'crashLoop': case 'crashed': return [btn('打开日志文件夹', () => window.wa.openLogs()), retry()];
    case 'crash': return [btn('打开日志文件夹', () => window.wa.openLogs()), retry('重新刷新')];
    default: return [acc.direct ? null : btn('修改代理', () => window.wa.edit(acc.id)), retry(acc.mode === 'lite' && acc.needsQr ? '重新扫码' : '重新连接')];
  }
}

function problemPage(acc) {
  return h('div', { class: 'center' }, h('div', { class: 'panel' },
    h('div', { class: 'warnicon' }, icon('triangle-alert', 26)),
    h('h2', null, acc.problemTitle || '代理连不上，这个账号已暂停联网'),
    h('p', null, String(acc.problem).split(/(?<=[。；：])/).map((x) => h('span', { class: 'sent' }, x))),
    acc.connecting ? h('p', { class: 'hint' }, '正在连接…') : acc.retrying ? h('p', { class: 'hint' }, '正在自动重试…') : null,
    h('div', { class: 'btns' }, ...kids(...problemButtons(acc))),
    problemDetails(acc)));
}

// 折起来的详细信息：问题代码（日志里也记着同一个代码）和日志文件夹。
// 界面会整块重画，记住展开的是哪个号的哪个问题，重画后保持展开
let detailsOpenKey = '';
function problemDetails(acc) {
  if (!acc.problemCode) return null;
  const key = `${acc.id}|${acc.problemKind}`;
  const logs = h('a', { href: '#', onclick: (e) => { e.preventDefault(); window.wa.openLogs(); } }, '打开日志文件夹');
  return h('details', { class: 'pdetails', open: detailsOpenKey === key, ontoggle: (e) => { if (e.currentTarget.open) detailsOpenKey = key; else if (detailsOpenKey === key) detailsOpenKey = ''; } },
    h('summary', null, ...segs('详细信息', acc.problemCode)),
    // 系统的原话（英文错误码），排查时看
    acc.problemDetail ? h('code', null, acc.problemDetail) : null,
    h('p', null, '日志里也记着这个代码。', ' ', logs));
}

// Clash 分端口设置说明内置在界面里，不跳转外链
const CLASH_YAML = [
  'listeners:',
  '  - name: wa-1',
  '    type: socks',
  '    port: 7891',
  '    listen: 127.0.0.1',
  '    udp: true',
  '    proxy: "美国 01"',
].join('\n');
function clashGuideBox() {
  return h('div', { class: 'note plain clash-guide', hidden: true, style: { fontSize: 'var(--fs-s)' } },
    h('div', null, '在 Clash（mihomo 内核，如 Clash Verge Rev、FlClash）的「配置覆写 / 扩展配置」里加入下面这段，把 proxy 改成单个固定节点名称（不要选自动选择或故障转移），保存并重载配置：'),
    h('pre', { class: 'mono', style: { margin: '8px 0', padding: '8px 10px', borderRadius: 'var(--r-s)', background: 'var(--white)', border: 'var(--hair) solid var(--line)', overflowX: 'auto', fontSize: 'var(--fs-s)', lineHeight: '1.5', color: 'var(--text)' } }, CLASH_YAML),
    h('div', null, '每个账号单独开一个端口（如 7891、7892），再把地址填成 socks5://127.0.0.1:7891 并点「测试」。'));
}

// ---------- 未读总览 ----------
// 上半：哪些号有未读（多的在前），点一下切过去；下半：最近的通知记录（只有号、时间、未读数）
let notifLogCache = [];
let overviewTotal = 0;
let overviewSig = '';
async function loadNotifLog() {
  try { notifLogCache = await window.wa.notifLog(); } catch { notifLogCache = []; }
  if (s.page === 'overview') render(true);
}
function overviewPage() {
  const page = h('div', { class: 'page narrow' });
  const byId = new Map(s.accounts.map((a) => [a.id, a]));
  const unread = s.accounts.filter((a) => a.unread).sort((a, b) => b.unread - a.unread);
  const total = unread.reduce((n, a) => n + a.unread, 0);
  const groupName = (a) => (s.groups || []).find((g) => g.id === a.groupId)?.name || '';
  // 没有未读时中间那块是 null：要过一遍 kids，不然页面上会显示 “null”
  page.append(...kids(
    h('div', { class: 'col', style: { gap: '6px' } }, h('h1', null, '未读总览'),
      h('p', { class: 'lead' }, total ? `${unread.length} 个号共有 ${total} 个未读对话。` : '所有号都没有未读对话。')),
    unread.length ? h('div', { class: 'box ov-list' }, unread.map((a) => h('button', { class: 'ov-row', onclick: () => window.wa.switchTo(a.id) },
      mini(a),
      h('span', { class: 'ov-name' }, ...segs(a.name, groupName(a) ? h('span', { class: 'hint' }, groupName(a)) : null)),
      a.muted || a.groupMuted ? h('span', { class: 'hint' }, '不弹通知') : null,
      h('span', { class: `pill${a.muted || a.groupMuted ? ' quiet' : ''}` }, a.unread)))) : null,
    h('div', { class: 'hstack', style: { justifyContent: 'space-between', marginTop: '8px' } },
      h('h2', { class: 'ov-h2' }, '通知记录'),
      notifLogCache.length ? h('button', { class: 'btn sm', onclick: async () => { await window.wa.notifClear(); loadNotifLog(); } }, '清空记录') : null),
    notifLogCache.length
      ? h('div', { class: 'box ov-log' }, notifLogCache.map((e) => {
        const a = byId.get(e.id);
        const t = new Date(e.at);
        const today = t.toDateString() === new Date().toDateString();
        return h(a ? 'button' : 'div', { class: 'ov-logrow', onclick: a ? () => window.wa.switchTo(a.id) : null },
          h('span', { class: 'hint ov-time' }, t.toLocaleString('zh-CN', today ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
          mini(a),
          h('span', { class: 'ov-name' }, a ? a.name : '已删除的号'),
          h('span', { class: 'hint' }, ...segs(`${e.count} 个未读`, e.popped ? null : '没弹')));
      }))
      : h('p', { class: 'empty-line' }, '还没有记录。')));
  return page;
}

// ---------- 待回复 ----------
// 一页三段：待回复（客户说了话、我们 30 分钟以上没回，第二行是客户最后一句，主进程每分钟读一遍，见 unreplied.js）、
// 待跟进（AI 认出我们还欠客户一件事，第二行是那件事，见 followup.js）、已完成（点了圆圈的和回过的，默认收起）。
// 前两段等得最久的在前，已完成最近的在前；没有内容的段不显示。
// 点一行切到那个号并打开这个对话；点左边的圆圈挪到已完成，在已完成里点绿勾放回原来那一段
const urCount = () => (s.unreplied && s.unreplied.count) || 0;
function unrepliedRow() {
  const on = s.page === 'unreplied';
  const n = urCount();
  const avatar = h('span', { class: 'avatar tool' }, icon('message-circle-more', 18));
  if (s.collapsed && n) avatar.append(h('span', { class: 'dot' }, n > 9 ? '9+' : n));
  return h('button', { class: `row tool-row${on ? ' on' : ''}`, title: n ? `待回复：${n} 个对话` : '待回复', 'aria-label': '待回复', 'aria-current': on ? 'page' : null, onclick: () => window.wa.showPage('unreplied') },
    avatar, s.collapsed ? null : h('span', { class: 'name' }, '待回复'), n ? h('span', { class: 'pill' }, n) : null);
}
const waitText = (since) => {
  const m = Math.max(0, Date.now() - since) / 60000;
  if (m < 60) return `${Math.max(1, Math.floor(m))} 分钟`;
  return m < 24 * 60 ? `${Math.floor(m / 60)} 小时` : `${Math.floor(m / 1440)} 天`;
};
// 已完成那一行的时间：今天写钟点，昨天写「昨天」，更早写几月几日
const doneText = (at) => {
  const d = new Date(at);
  const today = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86400000);
  if (diff <= 0) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return diff === 1 ? '昨天' : `${d.getMonth() + 1}月${d.getDate()}日`;
};
const ur = { ask: '', askFresh: false, busy: '', sig: '', openDone: false, nodes: new Map(), clocks: [] };
const urId = (e) => `${e.accountId}\n${e.key}`;
function urZhText(e) {
  if (!e || typeof e.zh !== 'string' || !e.zh.trim()) return '';
  const t = e.zh.trim();
  if (typeof e.last === 'string' && e.last.length === 120 && !/(?:…|\.\.\.)$/.test(t)) return `${t}…`;
  return t;
}
function urFillBub(bub, e) {
  const said = e && e.last ? String(e.last) : '';
  const zh = urZhText(e);
  if (!zh) {
    bub.classList.remove('has-zh');
    bub.replaceChildren(document.createTextNode(said));
    return;
  }
  bub.classList.add('has-zh');
  let orig = bub.querySelector(':scope > .ur-orig');
  let zhEl = bub.querySelector(':scope > .ur-zh');
  if (!orig || !zhEl) {
    orig = h('span', { class: 'ur-orig', title: said }, said);
    zhEl = h('span', { class: 'ur-zh', title: zh }, zh);
    bub.replaceChildren(orig, zhEl);
  } else {
    if (orig.textContent !== said) { orig.textContent = said; orig.title = said; }
    if (zhEl.textContent !== zh) { zhEl.textContent = zh; zhEl.title = zh; }
  }
}
function urDrawClock(el, z) {
  if (!z || typeof z.tz !== 'string' || !z.tz) { el.hidden = true; return false; }
  let c;
  try { c = clockParts(z.tz); } catch { el.hidden = true; return false; }
  el.hidden = false;
  const place = `${z.approx ? '约 ' : ''}${z.place || ''} ${c.text}`.trim();
  el.replaceChildren(...segs(place, c.night ? c.when : null));
  el.classList.toggle('night', c.night);
  el.setAttribute('aria-label', `客户当地时间 ${place}${c.night ? `，${c.when}` : ''}`);
  el.title = `客户当地时间（${z.tz}）${z.approx ? '，国家多时区仅供参考' : ''}${c.night ? `，现在是${c.when}` : ''}`;
  return true;
}
function urPatch(list) {
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || e.kind === 'todo' || !e.last) continue;
    const bub = ur.nodes.get(urId(e));
    if (bub && bub.isConnected) urFillBub(bub, e);
  }
}
// 每 20 秒原地刷新待回复页的客户当地时间，不重画整页
setInterval(() => {
  if (!s || s.page !== 'unreplied' || document.hidden || !ur.clocks.length) return;
  for (const item of ur.clocks) {
    if (item.el && item.el.isConnected) urDrawClock(item.el, item.z);
  }
}, 20000);
async function urOpen(e, force = false) {
  const id = urId(e);
  ur.busy = id;
  ur.ask = '';
  ur.askFresh = false;
  render(true);
  let r = null;
  try { r = await window.wa.unrepliedOpen(e.accountId, e.key, force); } catch { r = null; }
  ur.busy = '';
  if (r && r.result === 'not_empty') {
    ur.ask = id;
    ur.askFresh = !!(s && s.page !== 'unreplied');
  }
  render(true);
}
// 一行：圆圈（已完成里是绿勾）、客户名、号、时间，第二行是客户最后一句（放在「收到的消息」气泡里）
// 或者我们欠的那件事（不加气泡）。等了一天以上的时间用琥珀色。输入框有字时下面多一行问要不要仍然打开
const UR_LATE = 24 * 60 * 60 * 1000;
// 正在拖选按钮内文字松开鼠标时，外层按钮的 click 不触发跳页或重绘；键盘触发（detail === 0）或选区落在别处时正常放行
function hasSelection(el, ev) {
  if (ev && ev.detail === 0) return false;
  const sel = window.getSelection && window.getSelection();
  if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return false;
  return !el || el.contains(sel.anchorNode) || el.contains(sel.focusNode);
}

// 手动稍后跟进到期时间：今天写「到期 HH:MM」，昨天写「昨天 HH:MM 到期」，更早写「M月D日 HH:MM 到期」
const remindText = (at) => {
  if (!Number.isFinite(at)) return '';
  const d = new Date(at);
  const today = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86400000);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff === 0) return `到期 ${hm}`;
  if (diff === 1) return `昨天 ${hm} 到期`;
  if (diff === -1) return `明天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm} 到期`;
};
function urRows(e, a, done) {
  const id = urId(e);
  const isManual = !done && e.manual === true;
  const said = !done && e.kind !== 'todo' && e.last ? e.last : '';
  const owe = !done && !said ? e.what || '' : '';
  const late = !done && (isManual && e.kind === 'todo' ? true : Date.now() - e.since >= UR_LATE);
  const back = e.kind === 'todo' ? '放回待跟进' : '放回待回复';
  const timeLabel = done
    ? doneText(e.doneAt)
    : (isManual && e.kind === 'todo' && Number.isFinite(e.remindAt) ? remindText(e.remindAt) : waitText(e.since));
  let clockEl = null;
  if (!done && e.zone && e.zone.tz) {
    const el = h('span', { class: 'ur-clock' });
    if (urDrawClock(el, e.zone)) {
      clockEl = el;
      ur.clocks.push({ el, z: e.zone });
    }
  }
  let bubEl = null;
  if (said) {
    bubEl = h('span', { class: 'ur-bub' });
    urFillBub(bubEl, e);
    ur.nodes.set(id, bubEl);
  }
  const row = h('div', { class: `ur-row${done ? ' done' : ''}${isManual ? ' manual' : ''}` },
    h('button', {
      class: 'ur-done',
      title: done ? back : '完成',
      'aria-label': done ? `${back}「${e.name}」` : `完成「${e.name}」`,
      onclick: () => (done ? window.wa.unrepliedRestore(e.accountId, e.key, e.kind === 'todo' ? 'todo' : 'reply') : window.wa.unrepliedDismiss(e.accountId, e.key)),
    }, h('span', { class: 'ur-circle' }, icon('check', 12))),
    h('button', { class: 'ur-open', disabled: ur.busy === id, onclick: (ev) => { if (!hasSelection(ev.currentTarget, ev)) urOpen(e); } },
      h('span', { class: 'ur-main' },
        h('span', { class: 'ur-l1' },
          h('span', { class: 'ur-name' }, e.name),
          h('span', { class: 'ur-acc' }, mini(a), a.name),
          isManual ? h('span', { class: 'ur-tag' }, '手动跟进') : null,
          h('span', { class: 'ur-meta' },
            clockEl,
            h('span', { class: `ur-wait${late ? ' late' : ''}` }, timeLabel))),
        bubEl,
        isManual && said ? h('span', { class: 'ur-what ur-manual-note' }, ...segs(e.what || '稍后跟进', Number.isFinite(e.remindAt) ? remindText(e.remindAt) : null)) : null,
        owe ? h('span', { class: 'ur-what' }, owe) : null)),
    isManual ? h('button', {
      type: 'button',
      class: 'ur-cancel-btn',
      title: '取消稍后跟进',
      'aria-label': `取消稍后跟进「${e.name}」`,
      onclick: () => { if (typeof window.wa.unrepliedManualCancel === 'function') window.wa.unrepliedManualCancel(e.accountId, e.key); },
    }, '取消') : null);
  if (ur.ask !== id) return [row];
  return [row, h('div', { class: 'hstack ur-ask' },
    h('span', { class: 'grow bad' }, `「${a.name}」的输入框里有没发的字，打开要刷新页面，字可能会丢`),
    h('button', { class: 'btn', onclick: () => { ur.ask = ''; render(true); } }, '取消'),
    h('button', { class: 'btn primary', onclick: () => urOpen(e, true) }, '仍然打开'))];
}
function unrepliedPage() {
  ur.nodes.clear();
  ur.clocks = [];
  const page = h('div', { class: 'page narrow ur-page' });
  const byId = new Map(s.accounts.map((a) => [a.id, a]));
  const mine = (e) => byId.has(e.accountId);
  const list = ((s.unreplied && s.unreplied.list) || []).filter(mine);
  const done = ((s.unreplied && s.unreplied.done) || []).filter(mine);
  const sec = (title, rows) => (rows.length
    ? h('section', { class: 'ur-sec' }, h('div', { class: 'ur-sh' }, title, h('span', { class: 'ur-n' }, rows.length)), rows.flatMap((e) => urRows(e, byId.get(e.accountId), false)))
    : null);
  page.append(h('h1', null, '待回复'));
  if (!list.length) page.append(h('p', { class: 'empty-line' }, '没有要回复或跟进的对话。'));
  page.append(...[
    sec('待回复', list.filter((e) => e.kind !== 'todo')),
    sec('待跟进', list.filter((e) => e.kind === 'todo')),
    done.length ? h('section', { class: 'ur-sec' },
      h('button', { class: 'ur-sh ur-fold', 'aria-expanded': String(ur.openDone), onclick: () => { ur.openDone = !ur.openDone; render(true); } },
        '已完成', h('span', { class: 'ur-n' }, done.length), h('span', { class: 'ur-chev' }, icon('chevron-right', 14))),
      ur.openDone ? done.flatMap((e) => urRows(e, byId.get(e.accountId), true)) : null) : null,
  ].filter(Boolean));
  return page;
}

// ---------- 开聊 ----------
// 侧栏工具「开聊」：选一个网页号，粘贴号码（可填名字），回车就切到这个号、打开和这个号码的对话，号码和名字记进客户资料。
// 走 WhatsApp 自己的 /send?phone= 网址，不碰 WhatsApp 的通讯录（见 chat-open.js）。轻量号不能给没聊过的号码发消息，不在可选的号里。
// 默认选当前的号（当前是轻量号就选上次在这里选的）；每次进这一页重新对一次
const OPEN_FAIL = {
  bad_phone: '号码不对，请检查一下',
  need_cc: '请带上区号，例如 +49 151 2345678',
  changed: '这个号已经不在了，换一个号再试',
  locked: '软件锁着，先解锁再开聊',
  lite: '轻量号不能给没聊过的号码发消息',
  not_loaded: '这个号的页面还没加载好，稍后再试',
  problem: '这个号的页面有问题，先处理好再试',
  no_chat: '没看到对话打开，这个号码可能没有注册 WhatsApp',
  not_empty: '这个号的输入框里有没发的字，打开对话要刷新页面，这些字可能会丢',
};
// info：号码框下面那一行（主进程按所选的号算好的预览，见 main.js 的 chat:numberInfo）；autoName：从客户资料带出来的名字
const op = { acc: '', phone: '', name: '', busy: false, force: false, msg: '', info: null, autoName: '', seq: 0 };
const webAccs = () => s.accounts.filter((a) => a.mode !== 'lite');
function opPickDefault() {
  const list = webAccs();
  const cur = list.find((a) => a.id === s.activeId);
  if (cur) op.acc = cur.id;
  else if (!list.some((a) => a.id === op.acc)) op.acc = list.length ? list[0].id : '';
}
async function openNumber() {
  if (op.busy || !op.acc || !op.phone.trim()) return;
  op.busy = true; op.msg = '';
  render(true);
  let r;
  try { r = await window.wa.chatOpenNumber({ accountId: op.acc, phone: op.phone, name: op.name, force: op.force }); } catch { r = null; }
  op.busy = false;
  const done = !!r && (r.result === 'opened' || r.result === 'already' || r.reason === 'no_chat');
  op.force = !done && !!r && r.reason === 'not_empty';
  if (done) { op.phone = ''; op.name = ''; op.autoName = ''; op.info = null; op.seq += 1; }
  op.msg = done && r.reason !== 'no_chat' ? '' : !r ? '没有打开' : r.result === 'busy' ? '正在打开另一个对话，稍后再试' : r.result === 'gone' ? OPEN_FAIL.changed : OPEN_FAIL[r.reason] || '没有打开';
  render(true);
}
// 账号用一排按钮选（不用系统下拉框：Mac 上弹出来是深色的系统菜单），方向键在里面换，和单选一样。
// 换了号，没写区号的号码按新的号补，下面那一行跟着重算
function opPick(id) {
  if (op.busy || id === op.acc) return;
  op.acc = id; op.force = false; op.msg = '';
  render(true);
  opLookup();
}
function opAccKey(e) {
  const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!d) return;
  e.preventDefault();
  const list = webAccs();
  const i = list.findIndex((a) => a.id === op.acc);
  if (list.length) opPick(list[(i + d + list.length) % list.length].id);
}
// 边打边问主进程这个号码是哪国的；只认最后一次的结果，回来后原地改那一行（不整页重画，打字不丢焦点）
async function opLookup() {
  const seq = ++op.seq;
  const phone = op.phone.trim();
  let info = null;
  if (phone && op.acc) { try { info = await window.wa.chatNumberInfo({ accountId: op.acc, phone }); } catch { info = null; } }
  if (seq !== op.seq) return;
  op.info = info;
  // 客户资料里已有这个号码：名字框空着才带出名字；换成别的号码时，带出来的名字（用户没改过）跟着清掉
  const c = info && info.customer;
  if (c && c.name && !op.name.trim()) { op.name = c.name; op.autoName = c.name; }
  else if ((!c || !c.name) && op.autoName && op.name === op.autoName) { op.name = ''; op.autoName = ''; }
  opPaint();
}
// 框下沿的结果条：整理好的号码、区号是按哪个号补的或者是谁的客户、当地时间（9 点到 21 点绿点，其余琥珀色：对方多半不在线）；
// 位数不对、要带区号时整条换成琥珀色的提醒。没认出号码时没有这一条
function opSee() {
  const i = op.info;
  if (!i || !op.phone.trim()) return null;
  if (i.err === 'need_cc') return h('div', { class: 'op-see warn', role: 'status' }, h('span', null, '请带上区号，例如 +49'));
  if (i.err || !i.formatted) return null;
  if (!i.lenOk && i.expect && i.expect.length) {
    return h('div', { class: 'op-see warn', role: 'status' }, h('span', null, `${i.country}号码一般 ${i.expect.join(' 或 ')} 位，现在 ${i.got} 位`));
  }
  const acc = s.accounts.find((a) => a.id === op.acc);
  const c = i.zone ? clockParts(i.zone.tz) : null;
  const late = !!c && (c.hour < 9 || c.hour >= 21);
  return h('div', { class: 'op-see', role: 'status' },
    h('b', null, i.formatted),
    i.added && acc ? h('span', { class: 'op-see-opt' }, `区号按 ${acc.name} 补的`) : null,
    i.customer && i.customer.owner ? h('span', { class: 'op-see-opt' }, `${i.customer.owner} 的客户`) : null,
    c ? h('span', { class: `op-see-time${late ? ' late' : ''}`, title: late ? '客户那边现在多半不在线' : null }, h('i', { class: 'op-dot' }), `当地${i.zone.approx ? '约' : ''} ${c.text}`) : null);
}
// 认出国家后号码前面的国家小标签
const opCc = () => (op.info && op.info.country && op.phone.trim() && op.info.err !== 'need_cc' ? h('span', { class: 'op-cc' }, op.info.country) : null);
function opPaint() {
  const wrap = $content.querySelector('.op');
  if (!wrap) return;
  wrap.querySelector('.op-see')?.remove();
  const see = opSee();
  if (see) wrap.append(see);
  const line = wrap.querySelector('.op-line');
  line.querySelector('.op-cc')?.remove();
  const cc = opCc();
  if (cc) line.prepend(cc);
  const name = wrap.querySelector('.op-name');
  if (name && name.value !== op.name) name.value = op.name;
  const go = wrap.querySelector('.op-go');
  if (go) go.disabled = op.busy || !op.phone.trim();
}
// 开聊历史一行：今天、昨天带钟点，更早的写日期
function opWhen(at) {
  const d = new Date(at);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(d)) / 86400000);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return diff === 0 ? `今天 ${hm}` : diff === 1 ? `昨天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日`;
}
// 点一行：号码、名字、账号填回上面的框，光标停在号码框，用户看一眼再点「开聊」（不直接开：开聊会刷新那个号的页面）
function opRefill(e) {
  if (op.busy) return;
  op.acc = e.accountId; op.phone = e.phone; op.name = e.name || ''; op.autoName = op.name;
  op.force = false; op.msg = ''; op.info = null;
  render(true);
  const num = $content.querySelector('.op-num');
  if (num) { num.focus(); num.setSelectionRange(num.value.length, num.value.length); }
  opLookup();
}
function opHistory() {
  const list = (s.openHistory || []).filter((e) => webAccs().some((a) => a.id === e.accountId));
  if (!list.length) return null;
  return h('div', { class: 'oh' }, h('h2', { class: 'oh-t' }, '开聊历史'),
    list.map((e) => {
      const a = s.accounts.find((x) => x.id === e.accountId);
      return h('button', { type: 'button', class: 'oh-row', disabled: op.busy, onclick: (ev) => { if (!hasSelection(ev.currentTarget, ev)) opRefill(e); } },
        h('span', { class: 'oh-who' }, e.name ? [h('span', { class: 'oh-name' }, e.name), h('span', { class: 'oh-num' }, e.phone)] : h('span', { class: 'oh-name' }, e.phone)),
        h('span', { class: 'oh-acc', title: a.name }, emojiImg(a, 16) || mini(a), h('span', { class: 'oh-acc-name' }, a.name)),
        h('span', { class: 'oh-at' }, opWhen(e.at)));
    }));
}
function openNumPage(entering) {
  // 标题下不再加说明（2026-12-13）：号码框的示例和「名字，可不填」已经说清楚
  const page = h('div', { class: 'page narrow' }, h('h1', null, '开聊'));
  const list = webAccs();
  if (entering) { opPickDefault(); if (!op.busy) { op.msg = ''; op.force = false; } } // 上次的提示（多半是在账号页上没看到的）不留到这次
  else if (!list.some((a) => a.id === op.acc)) opPickDefault();
  if (!list.length) { page.append(h('p', { class: 'empty-line' }, '没有网页号。')); return page; }
  if (entering && op.phone.trim()) opLookup(); // 号码还在（上次没开成）：按现在的号再算一遍
  const enter = (e) => { if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; e.preventDefault(); openNumber(); };
  const acc = h('div', { class: 'op-accs', role: 'radiogroup', 'aria-label': '账号', onkeydown: opAccKey },
    list.map((a) => {
      const on = a.id === op.acc;
      return h('button', { type: 'button', class: `op-acc${on ? ' on' : ''}`, role: 'radio', 'aria-checked': on ? 'true' : 'false', tabindex: on ? '0' : '-1', 'data-id': a.id, disabled: op.busy, title: a.name, onclick: () => opPick(a.id) },
        emojiImg(a, 18) || mini(a), h('span', { class: 'op-acc-name' }, a.name));
    }));
  const phone = h('input', {
    class: 'op-num', value: op.phone, maxlength: '80', inputmode: 'tel', placeholder: '+49 151 2345678', 'aria-label': '号码', disabled: op.busy, onkeydown: enter,
    oninput: (e) => { op.phone = e.target.value; op.force = false; opPaint(); opLookup(); },
  });
  const name = h('input', { class: 'op-name', value: op.name, maxlength: '60', placeholder: '名字，可不填', 'aria-label': '名字', disabled: op.busy, onkeydown: enter, oninput: (e) => { op.name = e.target.value; } });
  if (entering && !op.busy) requestAnimationFrame(() => { if (phone.isConnected) phone.focus(); });
  // 一个框：号码、名字、用哪个号和「开聊」都在里面，认出来的结果贴在框的下沿。
  // 「开聊」固定在号码和名字两行的右边，账号单独占下面一整行（shell.css 的 .op-box 网格）；按 Tab 仍是先选号再到「开聊」
  page.append(h('div', { class: 'op' },
    h('div', { class: 'op-box' }, h('div', { class: 'op-line' }, opCc(), phone), name, acc,
      h('button', { class: 'btn primary op-go', disabled: op.busy || !op.phone.trim(), onclick: openNumber }, op.busy ? '正在打开' : op.force ? '仍然打开' : '开聊')),
    opSee()));
  if (op.msg) page.append(h('div', { class: 'note bad', role: 'status' }, op.msg));
  const hist = opHistory();
  if (hist) page.append(hist);
  return page;
}

// ---------- 右侧工作台 ----------
// panelInsert 给翻译页、AI 回复页的「放进输入框」用：等于帮你按一次 Ctrl+V 贴进当前聊天框（会覆盖剪贴板），不会自动发送
const pn = { tab: 'translate', msg: '', bad: false, accountId: null, sig: '', off: false };
// ---------- 来财客户卡（crm-card.js 画，主进程 crm/customer-ipc.js 查和存） ----------
// 卡只建一次，放在 crm.host 里；renderPanel 每次把 crm.host 挪进新的 .cc-scroll，表单里填的字不丢。
// 状态带 seq：invoke 的回复可能比后面的推送晚到，只留编号最大的（testing-pitfalls）。window.wa.crm* 都先判断有没有（替身 preload 没有）
const crm = { card: null, host: null, st: null, seq: -1 };
const crmFn = (k) => (window.wa && typeof window.wa[k] === 'function' ? window.wa[k] : null);
function crmBusy() { return !!(crm.card && crm.card.busy()); }
function crmTake(st) {
  if (!st || typeof st !== 'object' || !('phase' in st)) return false;
  const n = Number.isFinite(st.seq) ? st.seq : 0;
  if (n < crm.seq) return false;
  crm.seq = n;
  crm.st = st;
  return true;
}
function crmCard() {
  if (crm.card || typeof CrmCard === 'undefined') return crm.card;
  const off = { error: { kind: 'off', text: '', until: 0 } };
  crm.card = CrmCard.create({
    save: (req) => (crmFn('crmSave') ? window.wa.crmSave(req) : off),
    create: (req) => (crmFn('crmCreate') ? window.wa.crmCreate(req) : off),
    // force 的回答等主进程查完才回；交给卡的是手上最新的那份（回复晚到时不用旧的）
    refresh: async (force) => { if (!crmFn('crmRefresh')) return null; crmTake(await window.wa.crmRefresh(force === true)); return crm.st; },
    search: (req) => (crmFn('crmSearch') ? window.wa.crmSearch(req) : { ok: false, customers: [] }),
    bindChat: (req) => (crmFn('crmBind') ? window.wa.crmBind(req) : { ok: false }),
    unbindChat: (req) => (crmFn('crmUnbind') ? window.wa.crmUnbind(req) : { ok: false }),
    openNewOrder: (customerId) => (crmFn('crmOpenOrder') ? window.wa.crmOpenOrder(customerId) : { ok: false }),
    openLink: (url) => { if (crmFn('openLink')) window.wa.openLink(url); },
    copy: (text) => (crmFn('panelCopy') ? window.wa.panelCopy(text) : false),
  });
  crm.host = h('div', { class: 'cc-host' });
  crm.card.mount(crm.host);
  if (crm.st) crm.card.update(crm.st);
  return crm.card;
}
// 工作台显示出来、换了页：问主进程要一次（主进程这时才去查没缓存的号码）
async function crmFetch() {
  if (!crmFn('crmGet')) return;
  let st = null;
  try { st = await window.wa.crmGet(); } catch { return; }
  if (crmTake(st)) crmShow();
}
// 切聊瞬时进入 switching 后向主进程拉一次最新权威状态：仅接受严格更新的 seq（避免旧桩回滚，真实环境必解开 switching）
async function crmSyncAfterSwitch() {
  if (!crmFn('crmGet')) return;
  let st = null;
  try { st = await window.wa.crmGet(); } catch { return; }
  if (!st || typeof st !== 'object' || !('phase' in st)) return;
  const n = Number.isFinite(st.seq) ? st.seq : 0;
  if (n <= crm.seq) return;
  if (crmTake(st)) crmShow();
}
function crmShow() {
  if (crmCard()) crm.card.update(crm.st);
  syncCrmDot();
  crmStrip();
}
// 换了号、换了对话、客户卡关了：按着鼠标也马上换（pressHold 见 dock.js）
const crmMoved = (st) => !st || !crm.st || ['accountId', 'chat', 'peer', 'jid', 'chatKey'].some((k) => (st[k] || '') !== (crm.st[k] || '')) || !!st.on !== !!crm.st.on;
if (crmFn('onCrm')) window.wa.onCrm((st) => pressHold('crm', crmMoved(st), () => { if (crmTake(st)) crmShow(); }));
// 翻译页和 AI 回复页页签下面那一行（仅已建档老客单聊）：Salon Schneider　报价中　下次跟进 明天 ›，点了打开客户资料；未建档新客单聊不再放黑钮，改为「客户资料」页签右上 6px 轻点。
// 客户资料页不放（那一页本身就是这个客户）
function crmStripEl() {
  const st = crm.st;
  if (!st || st.accountId !== s.activeId || typeof CrmCard === 'undefined') return null;
  const info = CrmCard.stripInfo(st, Date.now());
  if (!info || info.create) return null;
  const parts = segs(info.name, info.stage, info.follow ? `下次跟进 ${info.follow}` : '');
  if (parts[0] && info.name) parts[0].classList.add('cc-sname');
  return h('button', { class: 'cc-strip', type: 'button', title: '打开客户资料', onclick: () => window.wa.panelTab('customers') },
    ...parts, h('span', { class: 'grow' }), h('span', { 'aria-hidden': 'true' }, icon('chevron-right', 14)));
}
function crmStrip() {
  if ($panel.hidden || !['translate', 'ai'].includes(s.panelTab || 'translate')) return;
  const old = $panel.querySelector(':scope > .cc-strip');
  const el = crmStripEl();
  if (old && el) old.replaceWith(el);
  else if (old) old.remove();
  else if (el) { const tabs = $panel.querySelector(':scope > .wb-tabs'); if (tabs) tabs.after(el); }
}
// 客户资料页：卡放进滚动区最上面
function crmPlace(scroll) {
  if (!crmCard()) return;
  const at = document.activeElement;
  const refocus = at && crm.host.contains(at) ? at : null;
  scroll.prepend(crm.host);
  if (refocus) refocus.focus({ preventScroll: true });
  crm.card.tick();
}

// 导入结果：新加几条，已经有的、内容不全的各跳过几条
const importSay = (r, unit) => `导入了 ${r.added} ${unit}${r.dup ? `，${r.dup} ${unit}已经有了` : ''}${r.bad ? `，${r.bad} ${unit}内容不全跳过` : ''}`;
// 只记下结果，不重画：调 panelInsert 的 dockInsert、arInsert 自己会读 pn.msg 再画（整块重建会把列表滚到底、丢焦点）
function panelSay(msg, bad = false) { pn.msg = msg; pn.bad = bad; }
// chat：这段是给哪个对话写的 { chatKey, title }（面板上显示的那个对话）。主进程对一遍页面上现在打开的，换了对话就不放
async function panelInsert(text, chat) {
  const acc = active();
  if (!acc || acc.id !== pn.accountId) return panelSay('当前账号变了，请再点一次', true);
  const r = await window.wa.panelInsert(pn.accountId, text, chat);
  if (r === 'chat_changed') return panelSay('聊天已切换，没有放进输入框', true);
  if (r === 'busy') return panelSay('页面没响应，没有放进输入框，请再点一次', true);
  if (acc.mode === 'lite' && r === 'lite') {
    if (active()?.id !== acc.id) return panelSay('当前账号变了，请再点一次', true); // 等主进程回话时换了号
    // 轻量模式的输入框就在软件界面里：直接填进去，不碰剪贴板
    const box = $content.querySelector('.lite-compose textarea');
    if (!box) return panelSay('先在左边打开一个对话', true);
    const at = box.selectionStart ?? box.value.length;
    box.value = box.value.slice(0, at) + text + box.value.slice(box.selectionEnd ?? at);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
    return panelSay('已填进输入框，检查后自己按发送');
  }
  if (r === 'ok') panelSay('已贴进聊天框（剪贴板也换成了这段），检查后自己按发送');
  else if (r === 'no_chat') panelSay('先在左边打开一个对话', true);
  else if (r === 'focus') panelSay('没能把光标放进聊天输入框，没有贴', true);
  else if (r === 'clip') panelSay('没贴上，请再点一次', true);
  else panelSay(r === 'changed' || r === 'lite' ? '当前账号变了、已锁定或页面没打开，没有贴' : '没有贴进去', true);
}
// ---------- 翻译（面板里的第三个标签） ----------
const LS = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch {} return null; };
// 翻译设置的缓存（设置 › 翻译、客户表单的语言选项用）；面板“翻译”页在 dock.js
const tr = { cfg: null, modes: [] };
async function trLoad() {
  if (tr.loading) return;
  tr.loading = true;
  try { const r = await window.wa.trConfig(); tr.cfg = r.config; tr.modes = r.modes; } catch {}
  tr.loading = false;
  if (!tr.cfg) return; // 读不到就不重画，免得一直重试
  if (s.page === 'settings' && (settingsTab === 'translate' || settingsTab === 'quick')) render(true);
}
// ---------- 设置 › 翻译 ----------
// 翻译只走来财（#209）：这页只放翻译习惯（译文位置、行业词汇、自动翻译、角色设定、模式）
let trModeEdit = null;
let trSay = '';
// 翻译页默认是简单版。点“详细设置”才显示自动翻译、每天上限、角色设定、翻译模式（记在本机）
let trAdvanced = LS('trAdvanced') === '1';
// 来财那边翻译开通了没有（tr:cloud-status）：st = { ready, overBudget } 或 { error, kind }；null = 还没问过
const trCloud = { st: null, at: 0, login: '', busy: false };
const TR_CLOUD_TTL = 60 * 1000;
// 进 设置 › 翻译 或快捷设置时问一次；团队登录状态变了、过了一分钟再问。没登录团队就不问了
function trCloudLoad() {
  const login = (s.team && s.team.login) || 'none';
  if (trCloud.busy || (login === trCloud.login && trCloud.st && Date.now() - trCloud.at < TR_CLOUD_TTL)) return;
  trCloud.login = login;
  trCloud.at = Date.now();
  if (login !== 'ok') { trCloud.st = { error: '先登录团队才能翻译', kind: 'auth' }; return; }
  trCloud.busy = true;
  window.wa.trCloudStatus().then((r) => r, () => null).then((r) => {
    trCloud.busy = false;
    trCloud.st = r && typeof r === 'object' ? r : { error: '连不上来财', kind: 'network' };
    trCloud.at = Date.now();
    if (s.page === 'settings' && (settingsTab === 'translate' || settingsTab === 'quick')) render(true);
  });
}
// 每个选用的翻译服务能不能用（tr:cloud-check，来财给每家试翻一句）。rows：上次查到的行（主进程已经配好 text、time、tone），null = 没查到或来财没给 services
// error：连不上来财时的一行字。seq：每次请求加一，晚到的旧回答不要
const trCheck = { rows: null, error: '', at: 0, login: '', busy: false, seq: 0 };
const TR_CHECK_TTL = 5 * 60 * 1000;
// 进 设置 › 翻译 时查一次，5 分钟内不重查；force：点了「重新检查」。团队登录状态变了就清掉重查，没登录不查
function trCheckLoad(force = false) {
  if (!window.wa || typeof window.wa.trCloudCheck !== 'function') return;
  const login = (s.team && s.team.login) || 'none';
  if (login !== trCheck.login) Object.assign(trCheck, { rows: null, error: '', at: 0, login, busy: false, seq: trCheck.seq + 1 });
  if (login !== 'ok') return;
  if (!force && (trCheck.busy || (trCheck.at && Date.now() - trCheck.at < TR_CHECK_TTL))) return;
  const seq = ++trCheck.seq;
  trCheck.busy = true;
  trCheck.at = Date.now();
  Promise.resolve().then(() => window.wa.trCloudCheck()).then((r) => r, () => null).then((r) => {
    if (seq !== trCheck.seq) return;
    trCheck.busy = false;
    trCheck.at = Date.now();
    if (r && Array.isArray(r.services)) { trCheck.rows = r.services; trCheck.error = ''; }
    else if (r && r.error && ['network', 'timeout', 'server'].includes(r.kind)) { trCheck.rows = null; trCheck.error = '连不上来财'; }
    // 来财太忙（429）：留着上一次的结果；来财还没有这个功能（services: null）或别的错：不显示这一块
    else if (!(r && r.kind === 'overload')) { trCheck.rows = null; trCheck.error = ''; }
    if (s.page === 'settings' && settingsTab === 'translate') render(true);
  });
}
function trCheckBox() {
  const rows = trCheck.rows || [];
  if (!rows.length && !trCheck.error) return null;
  const busy = trCheck.busy;
  // 连不上来财时只有一行；再查的时候这一行写「检查中…」
  const items = !rows.length
    ? [h('span', { class: `tr-svc-err${busy ? ' busy' : ''}` }, busy ? '检查中…' : trCheck.error)]
    : rows.map((r) => {
      const st = busy ? { text: '检查中…', time: '', tone: 'off' } : r;
      return h('div', { class: 'tr-svc' },
        h('b', { title: r.model ? `${r.provider} ${r.model}` : r.provider }, r.provider),
        h('span', { class: 'hint' }, r.roles.join('、')),
        h('span', { class: `tr-svc-st ${st.tone}` }, st.text),
        h('span', { class: 'tr-svc-ms' }, st.time));
    });
  return h('div', { class: 'tr-svcs-wrap' },
    secHead('翻译服务',
      h('button', { class: 'link-btn', disabled: busy, onclick: () => { trCheckLoad(true); render(true); } }, '重新检查')),
    h('div', { class: 'box tr-svcs' }, items));
}
// 设置 › 翻译 顶上的黄条：没登录团队、没开通、额度用完才有；能用时什么都不显示
function trCloudWarn() {
  const st = trCloud.st;
  if (!st) return '';
  if (st.error) return st.kind === 'auth' ? st.error : '';
  if (!st.ready) return '翻译还没开通，请找管理员';
  if (st.overBudget) return '本月翻译额度用完了，请找管理员';
  return '';
}
function trModeForm() {
  const m = trModeEdit;
  const name = h('input', { value: m.name || '', maxlength: '40', placeholder: '模式名字，例如 商务正式' });
  const dir = h('select', { 'aria-label': '方向' }, [['out', '发出（中文→外语）'], ['in', '收到（外语→中文）'], ['both', '都可以']].map(([v, l]) => h('option', { value: v }, l)));
  dir.value = m.direction || 'out';
  const prompt = h('textarea', { maxlength: '4000', placeholder: '写给 AI 的要求，例如：翻译得正式、礼貌。可以用 {目标语言} 和 {原文语言}', style: { minHeight: '120px' } }, m.prompt || '');
  const temp = h('input', { type: 'number', min: '0', max: '1.5', step: '0.1', value: String(m.temperature ?? 0.3), style: { width: '80px' } });
  const keep = () => Object.assign(m, { name: name.value, direction: dir.value, prompt: prompt.value, temperature: Number(temp.value) });
  for (const el of [name, dir, prompt, temp]) { el.addEventListener('input', keep); el.addEventListener('change', keep); }
  return h('div', { class: 'box tr-form', style: { gap: '8px' } },
    h('b', null, m.id ? '修改模式' : '新建模式'), name, h('label', { class: 'inline' }, '方向', dir), prompt,
    h('label', { class: 'inline' }, '随机度（越低越稳定）', temp),
    h('div', { class: 'hstack' },
      h('button', { class: 'btn primary', onclick: async () => {
        const r = await window.wa.tmodeSave({ id: m.id, name: name.value, direction: dir.value, prompt: prompt.value, temperature: Number(temp.value) });
        tr.cfg = r.config; tr.modes = r.modes;
        if (r.error) trSay = r.error; else { trSay = '已保存'; trModeEdit = null; }
        render(true);
      } }, '保存'),
      h('button', { class: 'btn', onclick: () => { trModeEdit = null; render(true); } }, '取消')));
}
let trRoleDraft = null; // 没保存的角色设定（重画时不丢）
function trRoleBox(c, apply) {
  const ta = h('textarea', { maxlength: '4000', 'aria-label': '角色设定', style: { minHeight: '160px' },
    placeholder: '例如：\n你是睫毛产品的外贸业务员，翻译要专业、礼貌。\n这些词固定这样翻译：\n贴牌 = private label' },
  trRoleDraft ?? (c.rolePrompt || ''));
  ta.addEventListener('input', () => { trRoleDraft = ta.value; });
  return h('div', { class: 'col', style: { gap: '8px' } }, ta,
    h('div', { class: 'hstack' }, h('button', { class: 'btn primary', onclick: async () => {
      const r = await window.wa.trRole(ta.value);
      if (!r.error) { trRoleDraft = null; trSay = '角色设定已保存'; }
      apply(r);
    } }, '保存角色设定')));
}
// 内置行业词汇开关：假发、睫毛（都默认开），各自单独存。打开后词表跟在角色设定后面一起带去翻译
// 收到的消息的译文显示在哪：聊天里消息下面（默认）或右侧工作台的翻译页（shen 2026-10-30）
function trPlaceRow(c, apply) {
  const sel = h('select', { 'aria-label': '译文显示在', onchange: async (e) => apply(await window.wa.trPlace(e.target.value)) },
    [['inline', '消息下面'], ['panel', '右侧工作台']].map(([v, l]) => h('option', { value: v }, l)));
  sel.value = c.trPlace === 'panel' ? 'panel' : 'inline';
  return setRow('收到的消息译文显示在', '', sel);
}

function trWigBox(c, apply) {
  // 每个词条不拆行（“胶片发”不会断成两行）
  const terms = (list) => h('span', { class: 'desc' }, (list || []).flatMap((t, i) => [i ? '　' : '', h('span', { style: { whiteSpace: 'nowrap' } }, `${t.zh} = ${t.en}`)]));
  const row = (title, on, list, set) => setRow(title, '',
    sw(on, title, async (v) => { const r = await set(v); if (!r.error) trSay = v ? `${title}已打开` : `${title}已关闭`; apply(r); }), terms(list));
  return h('div', { class: 'set-card' },
    row('假发词汇', c.wigTerms !== false, c.wigList, (v) => window.wa.trWig(v)),
    row('睫毛词汇', c.lashTerms !== false, c.lashList, (v) => window.wa.trLash(v)));
}
// 设置 › 翻译 › 语音转文字：每个语言包一行，点「下载」当场下（进度推过来，见 asr-packs.js）。常用的在前，别的收在「更多语言」里
let asrList = null;
let asrMore = false;
function asrLoad() {
  if (asrList) return;
  asrList = [];
  window.wa.asrPacks().then((l) => { asrList = Array.isArray(l) ? l : []; if (s.page === 'settings' && settingsTab === 'translate') render(true); }, () => {});
}
if (window.wa.onAsrPacks) window.wa.onAsrPacks((l) => { asrList = Array.isArray(l) ? l : []; if (s.page === 'settings' && settingsTab === 'translate') render(true); });
function asrBox() {
  asrLoad();
  const set = (l) => { if (Array.isArray(l)) asrList = l; render(true); };
  // 下载中：大小那里换成进度，右边是「取消」
  const row = (p) => setRow(p.name, p.state === 'none' && p.error ? h('span', { class: 'bad' }, p.error) : p.state === 'downloading' ? h('span', { class: 'asr-pct' }, `下载中 ${p.pct || 0}%`) : p.size,
    p.state === 'builtin' ? h('span', { class: 'desc' }, '内置')
      : p.state === 'downloading' ? h('button', { class: 'btn', onclick: async () => set(await window.wa.asrRemove(p.file)) }, '取消')
        : p.state === 'ready' ? h('button', { class: 'btn', onclick: async () => set(await window.wa.asrRemove(p.file)) }, '删除')
          : h('button', { class: 'btn', onclick: async () => set(await window.wa.asrDownload(p.file)) }, '下载'));
  const list = asrList || [];
  const rest = list.filter((p) => !p.common);
  const shown = list.filter((p) => p.common || asrMore || p.state !== 'none');
  return h('div', { class: 'set-sec' },
    secHead('语音转文字', rest.length ? h('button', { class: 'btn sm', 'aria-expanded': String(asrMore), onclick: () => { asrMore = !asrMore; render(true); } }, asrMore ? '收起' : '更多语言') : null),
    h('div', { class: 'set-card' }, shown.map(row)));
}
function translatePage(page) {
  if (!tr.cfg) { trLoad(); page.append(h('h1', null, '翻译'), h('p', { class: 'lead' }, '加载中…')); return; }
  trCloudLoad();
  trCheckLoad();
  const c = tr.cfg;
  const apply = (r) => { tr.cfg = r.config; tr.modes = r.modes; if (r.error) trSay = r.error; render(true); };
  const toggle = h('button', { class: 'btn sm', 'aria-expanded': String(trAdvanced), onclick: () => {
    trAdvanced = !trAdvanced; LS('trAdvanced', trAdvanced ? '1' : '0'); trSay = '';
    if (!trAdvanced) trModeEdit = null;
    render(true);
  } }, trAdvanced ? '回到简单设置' : '详细设置');
  const warn = trCloudWarn();
  const head = [
    h('div', { class: 'tr-head' }, h('h1', null, '翻译'), toggle),
    warn ? h('div', { class: 'tr-warn', role: 'status' }, warn) : null,
    trSay ? h('div', { class: 'hint', role: 'status' }, trSay) : null,
    trCheckBox(),
  ];
  if (!trAdvanced) {
    page.append(...kids(...head,
      h('div', { class: 'set-card' }, trPlaceRow(c, apply)),
      h('div', { class: 'set-sec' },
        secHead('行业词汇'),
        trWigBox(c, apply)),
      asrBox()));
    return;
  }
  page.append(...kids(...head,
    h('div', { class: 'set-card' },
      trPlaceRow(c, apply),
      s.accounts.length ? setRow('自动翻译收到的消息', '',
        h('span', { class: 'col tr-auto' }, s.accounts.map((a) => h('span', { class: 'hstack tr-auto-row' },
          h('span', { class: 'tr-auto-name' }, mini(a), a.name),
          sw(c.accountAuto[a.id] !== false, `${a.name} 自动翻译`, async (v) => apply(await window.wa.trAuto(a.id, v))))))) : null,
      setRow('每个号每天最多自动翻译', '',
        (() => { const sel = h('select', { 'aria-label': '每天上限', onchange: async (e) => apply(await window.wa.trDailyCap(Number(e.target.value))) }, (c.dailyCaps || [500]).map((n) => h('option', { value: String(n) }, `${n} 条`))); sel.value = String(c.dailyCap || 500); return sel; })())),
    h('div', { class: 'set-sec' },
      secHead('角色设定'),
      h('div', { class: 'box tr-form' }, trRoleBox(c, apply))),
    h('div', { class: 'set-sec' },
      secHead('行业词汇'),
      trWigBox(c, apply)),
    asrBox(),
    h('div', { class: 'set-sec' },
      secHead('翻译模式'),
      h('p', { class: 'hint' }, '工作台的回复用排第一个的「发出」模式。'),
      trModeEdit ? trModeForm() : null,
      h('div', { class: 'box' }, tr.modes.map((m) => h('div', { class: 'tr-prow' },
        h('b', { title: m.name }, m.name), h('span', { class: 'hint' }, { out: '发出', in: '收到', both: '都可以' }[m.direction]),
        h('span', { class: 'hint', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.prompt),
        h('span', { class: 'hstack', style: { gap: '4px' } },
          h('button', { class: 'pn-btn', onclick: () => { trModeEdit = { ...m }; render(true); } }, '修改'),
          h('button', { class: 'pn-btn', onclick: async () => apply(await window.wa.tmodeDelete(m.id)) }, '删除'))))),
      h('div', { class: 'hstack' },
        h('button', { class: 'btn', onclick: () => { trModeEdit = { direction: 'out', temperature: 0.3 }; trSay = ''; render(true); } }, '+ 新建模式'),
        h('button', { class: 'btn', onclick: async () => { const r = await window.wa.panelImport('tmodes'); if (!r) return; if (r.error) trSay = `导入失败：${r.error}`; else { trSay = importSay(r, '个'); tr.modes = r.modes; } render(true); } }, '导入'),
        h('button', { class: 'btn', onclick: async () => { const r = await window.wa.panelExport('tmodes', 'json'); if (r) { trSay = `导出了 ${r.count} 个`; render(true); } } }, '导出')))));
}

// force：用户在面板里操作了；不 force 时，面板里正在输入就不重画
function renderPanel(force = false) {
  const wasHidden = $panel.hidden;
  const show = !!s.panelOpen && !s.locked && !isUpgradePage() && s.page === 'account';
  $panel.hidden = !show;
  if (!show) { dk.info = null; if (typeof dockHistRestore === 'function') dockHistRestore(); if (typeof arCloseModelMenu === 'function') arCloseModelMenu(false); return; }
  const tab = s.panelTab || 'translate';
  const now = s.accounts.find((a) => a.id === s.activeId);
  const sig = `${s.activeId}|${tab}|${s.accounts.map((a) => a.id + a.name).join(',')}`;
  // 翻译、AI 回复页：当前号连不上、又连上了马上重画，不等下一次轮询才换成「账号连上后可用。」。
  // 客户资料页不受连接影响，重画会让正在看、正在填的卡跳回最上面，所以不算
  const off = tab !== 'customers' && !!(now && now.problem);
  if (wasHidden || sig !== pn.sig) crmFetch(); // 工作台刚显示、换了页或号：要一次来财客户卡
  if (!force && !wasHidden && sig === pn.sig && off === pn.off && $panel.firstChild) return;
  // 正在面板里打字：不重画。换了号例外（翻译、AI 回复页）：要跟着换到新号，不然「放进输入框」第一下会被当成换了号挡掉；
  // 打到一半的字已经在 dk、ar 里，换号时存成原来那个号的草稿
  const at = document.activeElement;
  const typing = !force && pn.tab === tab && $panel.contains(at) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(at.tagName);
  if (typing && (tab === 'customers' || pn.accountId === s.activeId)) return;
  const back = !typing || !document.hasFocus() ? '' : at.dataset.k ? `[data-k="${at.dataset.k}"]` : at.classList.contains('dk-in') ? '.dk-in' : '';
  const refocus = () => { const el = back && $panel.querySelector(back); if (el) el.focus({ preventScroll: true }); };
  pn.sig = sig;
  pn.off = off;
  const tabChanged = fxChanged('wb-tab', tab, false);
  // 来财客户卡的表单（crmBusy）不在这里清：卡只建一次，换页时整块挪走、回来原样放回
  if (pn.tab !== tab) { pn.msg = ''; dk.info = null; if (typeof dockHistRestore === 'function') dockHistRestore(); if (typeof arCloseModelMenu === 'function') arCloseModelMenu(false); }
  pn.tab = tab;
  pn.accountId = s.activeId; // 面板画出来时记下目标账号，插入时要对得上
  $panel.classList.toggle('dock', tab === 'translate' || tab === 'ai');
  $panel.setAttribute('aria-label', '工作台');
  if (tab === 'translate') {
    const host = h('div', { class: 'dk-host' });
    $panel.replaceChildren(...kids(panelHead(), crmStripEl(), host));
    dockRender(true);
    refocus();
    // 从设置页回来（可能刚改了翻译设置）：主进程那时不推状态，这里重新拿一次
    if (dk.st) dockFetch();
    if (tabChanged) fxPlay(host, 'fx-swap');
    return;
  }
  if (tab === 'ai') {
    const host = h('div', { class: 'ar-host' });
    $panel.replaceChildren(...kids(panelHead(), crmStripEl(), host));
    arRender(true);
    refocus();
    if (dk.st) dockFetch();
    if (tabChanged) fxPlay(host, 'fx-swap');
    return;
  }
  // 剩下的只有客户资料页：纯粹承载来财客户卡（状态 A / B / C），彻底移除底部废弃列表与导入导出
  const scroll = h('div', { class: 'cc-scroll' });
  $panel.replaceChildren(panelHead(), scroll);
  crmPlace(scroll);
  if (tabChanged) fxPlay(scroll, 'fx-swap');
}

// ---------- 登录页（方案 A 非对称双列工作台） ----------
// 后台要求必须登录时整个软件只有这一页；“提示登录”时多一个“稍后”。
// 用来财的公司邮箱收验证码登录：邮箱 + 「获取验证码」，发码或点「已有验证码」展开 6 格验证码，填满自动绑定。
const LOGIN_CAPS = [
  { icon: 'contact', title: '客户档案自动关联', desc: '对话旁自动调出客户档案，无需切窗。' },
  { icon: 'languages', title: '实时双向翻译与 AI 回复', desc: '收发消息双语原位对照，工作台起草。' },
  { icon: 'users', title: '团队多号协同', desc: '同窗在线多个网页号，线路独立隔离。' },
];
const loginForm = {
  busy: false, sending: false, error: '', offline: false, upgradeRequired: false, minVersion: '',
  disabled: false, badCode: false, retry: '', sentTo: '', cooldownEmail: '', until: 0, manualOtpOpen: false,
  digits: ['', '', '', '', '', ''],
};
let loginEl = null;
let loginTick = null;
let lastSideTeleKey = '';
function loginPage() {
  if (!loginEl) {
    const email = h('input', {
      type: 'email', autocomplete: 'email', spellcheck: 'false', maxlength: '254',
      placeholder: 'name@company.example', 'aria-label': '公司邮箱',
    });
    const getCode = h('button', { type: 'button', class: 'btn login-code' });
    const err = h('div', { class: 'login-err', role: 'alert', hidden: true });
    const sentEmailEl = h('span', { class: 'otp-sent-email' });
    const sentStrip = h('div', { class: 'otp-sent-strip login-sent', hidden: true },
      h('div', { class: 'otp-sent-left' }, h('span', { class: 'ob-led ok', 'aria-hidden': 'true' }), h('span', null, '已发至'), sentEmailEl),
      h('span', { class: 'otp-sent-meta' }, '6 位数字'));
    const otpInputs = Array.from({ length: 6 }, (_, idx) => h('input', {
      class: 'otp-cell', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
      maxlength: '6', 'data-otp': String(idx), 'aria-label': `验证码第 ${idx + 1} 位`,
    }));
    const otpSlots = h('div', { class: 'otp-slots', role: 'group', 'aria-label': '6 位邮箱验证码' },
      otpInputs[0], otpInputs[1], otpInputs[2], h('span', { class: 'otp-sep', 'aria-hidden': 'true' }), otpInputs[3], otpInputs[4], otpInputs[5]);
    const otpCounter = h('span', { class: 'num' }, '0/6');
    const otpBlock = h('div', { class: 'otp-block', hidden: true },
      sentStrip,
      h('div', { class: 'field' },
        h('div', { class: 'ob-field-head' }, h('span', null, '邮箱验证码'), h('span', { class: 'ob-field-sub' }, '填满 6 位自动绑定')),
        otpSlots),
      h('div', { class: 'otp-foot' }, h('span', null, '未收到请核对邮箱拼写或检查垃圾邮件'), otpCounter));
    const revealOtpBtn = h('button', { type: 'button', class: 'link-btn' }, '已有验证码');
    const preOtpFoot = h('div', { class: 'otp-foot' }, h('span', null, '发送后输入邮件中的 6 位数字即可完成绑定'), revealOtpBtn);
    const go = h('button', { type: 'button', class: 'btn primary' }, '验证并绑定');
    const laterBtn = h('button', { type: 'button', class: 'link-btn', onclick: () => window.wa.teamLater() }, '稍后');
    const laterRow = h('div', { class: 'ob-later-row', hidden: true }, laterBtn);
    const actionsWrap = h('div', { class: 'ob-actions' }, go, laterRow);
    const emailLeft = () => {
      const cur = email.value.trim().toLowerCase();
      const changed = !!(loginForm.cooldownEmail && cur !== loginForm.cooldownEmail);
      return changed ? 0 : Math.ceil((loginForm.until - Date.now()) / 1000);
    };
    const joinedCode = () => loginForm.digits.join('');
    const clearDigits = () => {
      for (let i = 0; i < 6; i += 1) { loginForm.digits[i] = ''; otpInputs[i].value = ''; }
    };
    const clearBadCode = () => {
      if (!loginForm.badCode) return;
      loginForm.badCode = false;
      loginForm.error = '';
      err.hidden = true;
      for (const inp of otpInputs) inp.classList.remove('err-shake');
    };
    const isBlocked = () => {
      const st = (s && s.team) || {};
      return !!(loginForm.upgradeRequired || st.upgradeRequired);
    };
    const fail = (r, again) => {
      loginForm.error = (r && r.error) || '连不上团队后台';
      loginForm.upgradeRequired = !!(r && r.upgradeRequired);
      loginForm.minVersion = (r && typeof r.minVersion === 'string' && r.minVersion) || '';
      loginForm.disabled = !!(r && r.disabled);
      loginForm.badCode = !!(r && r.badCode);
      loginForm.offline = !r || (!!r.offline && !loginForm.upgradeRequired && !loginForm.disabled); // 主进程那边出错（r 为空）也当连不上，给「重试」
      loginForm.retry = loginForm.offline ? again : '';
    };
    const requestCode = async () => {
      if (isBlocked() || loginForm.sending || loginForm.busy || emailLeft() > 0) return;
      if (!email.value.trim()) { email.focus(); return; }
      loginForm.sending = true; loginForm.error = ''; loginForm.offline = false; loginForm.upgradeRequired = false; loginForm.disabled = false; loginForm.badCode = false; paint();
      let r;
      try { r = await window.wa.teamCode({ email: email.value }); } catch { r = null; }
      loginForm.sending = false;
      if (r && r.ok) {
        loginForm.sentTo = email.value.trim();
        loginForm.cooldownEmail = loginForm.sentTo.toLowerCase();
        loginForm.until = Date.now() + r.resendAfterS * 1000;
        loginForm.manualOtpOpen = false;
        loginForm.badCode = false;
        clearDigits();
        paint();
        otpInputs[0].focus();
        return;
      }
      fail(r, 'code');
      if (r && r.retryAfterS) {
        loginForm.cooldownEmail = email.value.trim().toLowerCase();
        loginForm.until = Date.now() + r.retryAfterS * 1000;
      }
      paint();
    };
    const submit = async () => {
      if (isBlocked() || loginForm.busy) return;
      if (!email.value.trim()) { email.focus(); return; }
      const pin = joinedCode();
      if (!/^\d{6}$/.test(pin)) {
        const firstEmpty = loginForm.digits.findIndex((d) => !d);
        otpInputs[firstEmpty >= 0 ? firstEmpty : 0].focus();
        return;
      }
      loginForm.busy = true; loginForm.error = ''; loginForm.offline = false; loginForm.upgradeRequired = false; loginForm.disabled = false; loginForm.badCode = false; paint();
      let r;
      try { r = await window.wa.teamLogin({ email: email.value, code: pin }); } catch { r = null; }
      loginForm.busy = false;
      if (r && r.ok) {
        clearDigits();
        loginForm.error = ''; loginForm.offline = false; loginForm.upgradeRequired = false;
        loginForm.disabled = false; loginForm.badCode = false; loginForm.retry = '';
        loginForm.sentTo = ''; loginForm.cooldownEmail = ''; loginForm.until = 0; loginForm.manualOtpOpen = false;
      } else {
        fail(r, 'login');
        // 码不对：清空 6 格，焦点回到第 1 格
        if (r && r.badCode) { clearDigits(); paint(); otpInputs[0].focus(); return; }
      }
      paint();
    };
    const fillFrom = (startIdx, digitsStr) => {
      const start = digitsStr.length >= 6 ? 0 : startIdx;
      for (let i = 0; i < digitsStr.length && start + i < 6; i += 1) {
        loginForm.digits[start + i] = digitsStr[i];
        otpInputs[start + i].value = digitsStr[i];
      }
      paint();
      const nextIdx = Math.min(start + digitsStr.length, 5);
      otpInputs[nextIdx].focus();
      if (/^\d{6}$/.test(joinedCode())) submit();
    };
    otpInputs.forEach((inp, idx) => {
      let composing = false;
      inp.addEventListener('compositionstart', () => { composing = true; });
      inp.addEventListener('compositionend', () => { composing = false; inp.dispatchEvent(new Event('input', { bubbles: true })); });
      inp.addEventListener('focus', () => { if (inp.value) inp.select(); });
      inp.addEventListener('input', () => {
        if (composing) return;
        const clean = inp.value.replace(/\D/g, '');
        if (!clean) {
          loginForm.digits[idx] = '';
          inp.value = '';
          paint();
          return;
        }
        clearBadCode();
        if (clean.length > 1) {
          if (clean.length === 2 && loginForm.digits[idx]) {
            const nextChar = clean[0] === loginForm.digits[idx] ? clean[1] : clean[0];
            loginForm.digits[idx] = nextChar;
            inp.value = nextChar;
            paint();
            if (idx < 5) otpInputs[idx + 1].focus();
            if (/^\d{6}$/.test(joinedCode())) submit();
            return;
          }
          fillFrom(idx, clean.slice(0, 6));
          return;
        }
        loginForm.digits[idx] = clean[0];
        inp.value = clean[0];
        paint();
        if (idx < 5) otpInputs[idx + 1].focus();
        if (/^\d{6}$/.test(joinedCode())) submit();
      });
      inp.addEventListener('paste', (e) => {
        const text = (e.clipboardData || window.clipboardData)?.getData('text') || '';
        const digits = text.replace(/\D/g, '').slice(0, 6);
        e.preventDefault();
        if (!digits) return;
        clearBadCode();
        if (digits.length === 6) clearDigits();
        fillFrom(digits.length === 6 ? 0 : idx, digits);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Backspace') {
          e.preventDefault();
          if (loginForm.digits[idx]) {
            loginForm.digits[idx] = '';
            inp.value = '';
            paint();
          } else if (idx > 0) {
            loginForm.digits[idx - 1] = '';
            otpInputs[idx - 1].value = '';
            paint();
            otpInputs[idx - 1].focus();
          }
        } else if (e.key === 'ArrowLeft' && idx > 0) {
          e.preventDefault();
          otpInputs[idx - 1].focus();
        } else if (e.key === 'ArrowRight' && idx < 5) {
          e.preventDefault();
          otpInputs[idx + 1].focus();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });
    });
    email.addEventListener('input', () => {
      if (loginForm.disabled) {
        loginForm.disabled = false;
        loginForm.error = '';
        loginForm.offline = false;
        loginForm.retry = '';
      }
      paint();
    });
    email.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      requestCode();
    });
    getCode.addEventListener('click', requestCode);
    go.addEventListener('click', submit);
    revealOtpBtn.addEventListener('click', () => {
      if (isBlocked()) return;
      loginForm.manualOtpOpen = true;
      paint();
      const firstEmpty = loginForm.digits.findIndex((d) => !d);
      otpInputs[firstEmpty >= 0 ? firstEmpty : 0].focus();
    });
    // 「重试」：7 天连不上而锁住的先同步一次（令牌还有效就直接解锁）；其它就是把刚才没成功的那一步再做一次
    const retryBtn = h('button', { type: 'button', class: 'btn sm', onclick: async () => {
      if (!loginForm.error && (s.team || {}).login === 'ok') {
        loginForm.busy = true; paint();
        try { await window.wa.teamRetry(); } finally { loginForm.busy = false; paint(); }
      } else if (loginForm.retry === 'code') requestCode();
      else submit();
    } }, '重试');
    // 已有下好更新时直接安装（426 单入口主钮）；支持自动更新时可触发检查并更新；未登录遇 426 无本地安装包则提示联系管理员获取最新版
    const installUpdateBtn = h('button', { type: 'button', class: 'btn sm primary', onclick: () => window.wa.updateInstall() }, '立即更新');
    const checkUpdateBtn426 = h('button', { type: 'button', class: 'btn sm primary', onclick: () => window.wa.updateCheck() }, '检查并更新');
    const valueCol = h('div', { class: 'ob-value-col' },
      h('div', { class: 'ob-value-head' }, h('span', null, '绑定后自动解锁'), h('span', { class: 'num' }, `${LOGIN_CAPS.length} 项能力`)),
      h('div', { class: 'ob-value-list' }, ...LOGIN_CAPS.map((c) => h('div', { class: 'ob-value-item' },
        h('span', { class: 'ob-value-ico' }, icon(c.icon, 15)),
        h('div', { class: 'ob-value-txt' }, h('b', null, c.title), h('span', null, c.desc))))));
    loginEl = h('div', { class: 'center login-page' },
      h('div', { class: 'ob-bench' },
        h('div', { class: 'login-card' },
          h('div', { class: 'ob-form-head' },
            h('h1', null, '绑定来财团队'),
            h('p', null, '使用公司邮箱验证，自动同步团队工作台能力')),
          err,
          h('label', { class: 'field' }, '公司邮箱', h('div', { class: 'login-row' }, email, getCode)),
          otpBlock,
          preOtpFoot,
          actionsWrap),
        valueCol));
    const paint = () => {
      const st = (s && s.team) || {};
      if (!email.value && st.email && document.activeElement !== email) email.value = st.email;
      const upgrade = !!(loginForm.upgradeRequired || st.upgradeRequired);
      const disabled = !!(loginForm.disabled || st.login === 'disabled');
      // 只有 426 升级锁才锁定输入框与按钮；设备停用态仅显示诊断提示，允许新员工直接改邮箱换人登录接管设备
      const blocked = upgrade;
      const u = s && s.update;
      const downloaded = !!(u && u.status === 'downloaded');
      const downloading = !!(u && u.status === 'downloading');
      const canAuto = !!(u && (u.canAuto === true || (st.login === 'ok' && !['dev', 'off'].includes(u.status))));
      const checking = !!(u && u.status === 'checking');
      const offline = loginForm.error ? loginForm.offline : (!upgrade && !disabled && !!(st.locked && st.login === 'ok'));
      let alertTitle = '';
      let alertSub = '';
      let alertAction = null;
      let alertProgress = null;
      let alertWarn = false;
      if (upgrade) {
        alertWarn = true;
        const minVer = (st.minVersion || loginForm.minVersion || '').replace(/^v/i, '');
        const minHint = minVer ? `最低要求 v${minVer}，` : '';
        if (downloaded) {
          const ver = u.version ? (u.version.startsWith('v') ? u.version : `v${u.version}`) : '';
          alertTitle = '当前版本过旧，需更新后绑定';
          alertSub = ver ? `${minHint}新版本 ${ver} 已就绪，更新后继续绑定。` : `${minHint}新版本已就绪，更新后继续绑定。`;
          alertAction = installUpdateBtn;
        } else if (downloading) {
          const ver = u.version ? (u.version.startsWith('v') ? u.version : `v${u.version}`) : '';
          const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
          alertTitle = '当前版本过旧，正在下载更新';
          alertSub = `${minHint}正在下载${ver ? ` ${ver}` : ''}（${pct}%），下载完成后即可更新。`;
          alertProgress = h('div', { class: 'upg-bar-row' },
            h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' },
              h('span', { style: { width: `${pct}%` } })),
            h('span', { class: 'pct' }, `${pct}%`));
        } else if (canAuto) {
          alertTitle = '当前版本过旧，需更新后绑定';
          alertSub = `${minHint}点击检查并更新，完成后即可继续使用。`;
          checkUpdateBtn426.disabled = checking;
          checkUpdateBtn426.textContent = checking ? '检查中…' : '检查并更新';
          alertAction = checkUpdateBtn426;
        } else {
          alertTitle = '这个版本太旧，请联系管理员获取最新安装包';
          alertSub = `${minHint}安装最新版本后即可继续验证并绑定团队。`;
        }
      } else if (disabled) {
        alertTitle = '这台电脑已被管理员停用';
        alertSub = '请联系团队管理员在来财后台重新启用本设备授权。';
      } else if (loginForm.badCode) {
        alertTitle = loginForm.error || '验证码不对或已过期';
        alertSub = '请核对邮件中的 6 位数字后重新输入。';
      } else if (offline) {
        alertTitle = loginForm.error || '连不上团队后台';
        alertSub = '请检查当前网络或代理设置后重试。';
        alertAction = retryBtn;
      } else if (loginForm.error) {
        alertTitle = loginForm.error;
      }
      err.hidden = !alertTitle;
      err.classList.toggle('warn', alertWarn);
      if (alertTitle) {
        err.replaceChildren(...kids(
          h('div', { class: 'diag-body' },
            h('span', { class: `ob-led ${alertWarn ? 'warn' : 'bad'}`, 'aria-hidden': 'true' }),
            h('div', { class: 'diag-copy' },
              h('div', { class: 'diag-title' }, alertTitle),
              alertSub ? h('div', { class: 'diag-sub' }, alertSub) : null,
              alertProgress)),
          alertAction));
      } else {
        err.replaceChildren();
      }
      const otpVisible = !!(loginForm.sentTo || loginForm.manualOtpOpen || loginForm.badCode);
      const left = emailLeft();
      const rawLeft = Math.ceil((loginForm.until - Date.now()) / 1000);
      email.disabled = blocked || loginForm.busy;
      getCode.classList.toggle('primary', !otpVisible && !blocked);
      getCode.replaceChildren(...(loginForm.sending ? [h('span', { class: 'ob-spin', 'aria-hidden': 'true' }), '发送中'] : [left > 0 ? `${left} 秒后重发` : '获取验证码']));
      getCode.disabled = blocked || loginForm.sending || loginForm.busy || left > 0;
      otpBlock.hidden = !otpVisible;
      preOtpFoot.hidden = otpVisible;
      revealOtpBtn.hidden = blocked || otpVisible;
      sentStrip.hidden = !loginForm.sentTo;
      if (loginForm.sentTo) sentEmailEl.textContent = loginForm.sentTo;
      const filledCount = loginForm.digits.filter((d) => /^\d$/.test(d)).length;
      otpInputs.forEach((inp, idx) => {
        const d = loginForm.digits[idx] || '';
        if (inp.value !== d) inp.value = d;
        inp.disabled = blocked || loginForm.busy;
        inp.classList.toggle('filled', !!d);
        inp.classList.toggle('err-shake', !!loginForm.badCode);
      });
      otpCounter.textContent = `${filledCount}/6`;
      go.hidden = !otpVisible;
      go.disabled = blocked || loginForm.busy || filledCount < 6;
      go.replaceChildren(...(loginForm.busy ? [h('span', { class: 'ob-spin', 'aria-hidden': 'true' }), '验证中'] : ['验证并绑定']));
      retryBtn.disabled = loginForm.busy || loginForm.sending;
      laterRow.hidden = !!(s && s.loginLocked) || st.policy !== 'optional';
      laterBtn.hidden = laterRow.hidden;
      actionsWrap.hidden = go.hidden && laterRow.hidden;
      // 倒计时：每秒刷新按钮，到时停下
      if (rawLeft > 0 && !loginTick) loginTick = setInterval(paint, 1000);
      if (rawLeft <= 0 && loginTick) { clearInterval(loginTick); loginTick = null; }
      // 同步左栏遥测微灯状态（426/离线/停用变化时即时刷新）
      const tele = onboardingTelemetry();
      const teleKey = `${tele.led}|${tele.label}|${tele.version}`;
      if (teleKey !== lastSideTeleKey) {
        lastSideTeleKey = teleKey;
        if (s && isOnboardingSide()) renderSide();
      }
    };
    loginEl.paint = paint;
    loginEl.focusFirst = () => requestAnimationFrame(() => {
      if (loginEl.contains(document.activeElement) || isBlocked()) return;
      const otpVisible = !!(loginForm.sentTo || loginForm.manualOtpOpen || loginForm.badCode);
      if (email.value && otpVisible) {
        const firstEmpty = loginForm.digits.findIndex((d) => !d);
        otpInputs[firstEmpty >= 0 ? firstEmpty : 0].focus();
      } else if (email.value && !getCode.disabled) {
        getCode.focus();
      } else {
        email.focus();
      }
    });
  }
  loginEl.paint();
  if (shown !== 'login') loginEl.focusFirst();
  return loginEl;
}

let welcomeSig = '';
function welcomePage() {
  const st = (s && s.team) || {};
  const bound = st.login === 'ok';
  const showRebind = !bound && st.policy !== 'off' && typeof window.wa.showLogin === 'function';
  const clashGuide = clashGuideBox();
  const clashToggle = h('button', {
    type: 'button',
    class: 'link-btn ob-clash-toggle',
    'aria-expanded': 'false',
    onclick: () => {
      clashGuide.hidden = !clashGuide.hidden;
      clashToggle.setAttribute('aria-expanded', String(!clashGuide.hidden));
    },
  }, h('span', null, '需要多号分 IP？查看 Clash 说明'), h('span', { class: 'ob-chev', 'aria-hidden': 'true' }, icon('chevron-down', 13)));
  // 只留标题、主按钮、Clash 说明链接，三样在页面里居中成一列
  return h('div', { class: 'center welcome-page' }, h('div', { class: 'ob-welcome' },
    // D 盘打不开、这次先用 C 盘：账号为什么不见了
    s.dataNote ? h('div', { class: 'note bad' }, s.dataNote) : null,
    h('div', { class: 'ob-welcome-head' },
      h('h1', null, '添加你的第一个 WhatsApp 账号'),
      showRebind ? h('button', {
        type: 'button', class: 'btn sm ob-rebind-btn',
        onclick: () => window.wa.showLogin(),
      }, h('span', { class: 'ob-led warn', 'aria-hidden': 'true' }), h('span', null, '去绑定团队')) : null),
    h('button', { type: 'button', class: 'btn primary ob-add-btn', onclick: () => window.wa.add() }, icon('plus', 15), h('span', null, '添加第一个账号')),
    h('div', { class: 'ob-net-wrap' }, clashToggle, clashGuide)));
}

// 编辑账号（新建和修改共用）
function editorPage(id) {
  liveColor = null;
  const root = h('div', { class: 'page narrow ed-page' }, h('div', { class: 'col' }, h('p', { class: 'lead' }, '正在加载…')));
  window.wa.editorLoad(id).then((d) => {
    let color = d.color;
    let emoji = d.emoji;
    let tested = null;
    let mode = d.mode;
    // 主号：只能用网页版。已经是主号的不能在这里取消，要在别的号里勾选来更换
    const primary = h('input', { type: 'checkbox', checked: d.primary, disabled: d.primary && !d.isNew });
    const primaryText = d.primary && !d.isNew ? '要换主号，在另一个网页版账号里勾选。'
      : d.primaryName ? `现在的主号是「${d.primaryName}」，勾选后改为这个号。` : '';
    const primaryHint = primaryText ? h('span', { class: 'hint' }, primaryText) : null;
    const primaryRow = h('div', { class: 'field' }, '主号',
      h('label', { class: 'check-row' }, primary, h('span', null, '这是主号')), primaryHint);
    const liteConfirm = h('input', { type: 'checkbox' });
    const liteBox = h('div', { class: 'note bad lite-risk' },
      h('b', null, '轻量模式不是官方客户端'),
      h('span', null, 'WhatsApp 可能识别出来并封号，通常在几天到几周内。'),
      d.isNew ? h('label', { class: 'check-row' }, liteConfirm, h('span', null, '我知道这个号可能被封。我会先用不重要的号试用两周，再考虑用在正式号上。')) : null);
    const modeCard = (value, title, desc) => h('button', {
      type: 'button', class: `mode${mode === value ? ' on' : ''}`, 'aria-pressed': String(mode === value), 'data-mode': value,
      onclick: () => { if (!modeBtnDisabled(value)) { mode = value; onModeChange(); } },
    }, h('b', null, title), h('span', null, desc));
    const modeCards = h('div', { class: 'modes' },
      modeCard('web', '网页版（推荐）', '最稳，每个号约 300 MB 内存。'),
      modeCard('lite', '轻量模式', '每个号几十 MB，只收发文字，有封号风险。'));
    const modeBtnDisabled = (value) => value === 'lite' && (primary.checked || !d.liteAvailable);
    // 轻量模式卡片灰掉的原因直接写在下面，不只放在悬停提示里
    const liteReason = h('span', { class: 'hint' });
    const modeRow = d.isNew
      ? h('div', { class: 'field' }, '账号类型', modeCards, liteReason,
        !d.liteAvailable ? h('span', { class: 'hint' }, '这台电脑不支持加密保存，不能使用轻量模式。') : null)
      : h('div', { class: 'field' }, '账号类型', h('div', { class: 'tags' }, h('span', { class: 'tag' }, mode === 'lite' ? '轻量模式（添加后不能改）' : '网页版（添加后不能改）')));
    const name = h('input', { type: 'text', value: d.name, 'aria-label': '名称', maxlength: '40' });
    const note = h('input', { type: 'text', value: d.note || '', 'aria-label': '备注', maxlength: '200' });
    const phone = h('input', { type: 'text', class: 'num', value: d.phone || '', 'aria-label': '手机号', maxlength: '24' });
    const proxyInput = h('input', { type: 'text', class: 'num', value: d.proxy, placeholder: '留空表示直连，例如 socks5://127.0.0.1:7891', 'aria-label': '代理地址' });
    const password = h('input', { type: 'password', autocomplete: 'off', 'aria-label': '代理密码', placeholder: d.hasPassword ? '已保存，留空表示不修改' : '' });
    const passwordRow = h('label', { class: 'field' }, '代理密码', password);
    // 直连号才有：允许网页版通话（WebRTC 用 UDP 走本机网卡）
    const allowCalls = h('input', { type: 'checkbox', checked: d.allowCalls });
    const callsRow = h('div', { class: 'field' }, '通话',
      h('label', { class: 'check-row' }, allowCalls, h('span', null, '允许通话（直连号）')),
      h('span', { class: 'hint' }, '通话走这台电脑的真实 IP。Clash 开着「系统代理」时别打开，或者把 Clash 改成 TUN 模式。'));
    const result = h('div', { role: 'status' });
    const tags = h('div', { class: 'tags' });
    const error = h('div', { class: 'hint', role: 'alert', style: { color: 'var(--red-11)', minHeight: '18px' } });
    const swatches = h('div', { class: 'swatches' });
    const presets = h('div', { class: 'presets' });
    const testKey = `editorTest:${d.id || 'new'}:${s.editorNonce}`;
    morphDrop('editorTest:', testKey);
    const testBtn = morphBtn(testKey, { idle: '测试', busy: '测试中', ok: '通过', err: '未通过' }, () => runTest());
    const saveBtn = h('button', { class: 'btn primary', type: 'button' }, d.isNew ? '保存并扫码登录' : '保存');

    // 图标：名称输入框左边的方块，点开下面展开一整套 emoji，点一个就换上并收起
    let emojiOpen = false;
    const emojiBtn = h('button', { class: 'emoji-btn', type: 'button', onclick: () => { emojiOpen = !emojiOpen; drawEmoji(); } });
    const emojiGrid = h('div', { class: 'emoji-grid', role: 'group', 'aria-label': '选一个图标' });
    emojiGrid.addEventListener('keydown', (e) => { if (e.key === 'Escape') { emojiOpen = false; drawEmoji(); emojiBtn.focus(); } });
    const drawEmoji = () => {
      const cur = window.EMOJI.get(emoji);
      emojiBtn.replaceChildren(emojiImg({ emoji }, 24) || icon('smile', 20));
      emojiBtn.setAttribute('aria-label', `图标：${cur ? cur.name : '未选'}`);
      emojiBtn.setAttribute('aria-expanded', String(emojiOpen));
      emojiBtn.classList.toggle('on', emojiOpen);
      emojiGrid.hidden = !emojiOpen;
      emojiGrid.replaceChildren(...(emojiOpen ? window.EMOJI.LIST.map((x) => h('button', {
        class: `emoji-cell${x.id === emoji ? ' on' : ''}`, type: 'button', title: x.name,
        'aria-label': x.name, 'aria-pressed': String(x.id === emoji),
        onclick: () => { emoji = x.id; emojiOpen = false; drawEmoji(); emojiBtn.focus(); },
      }, emojiImg({ emoji: x.id }, 24))) : []));
    };
    const drawSwatches = () => swatches.replaceChildren(...COLORS.map((c, i) => h('button', {
      class: `swatch${c === color ? ' on' : ''}`, type: 'button', style: { background: c, '--c': c },
      'aria-label': COLOR_NAMES[i] + (c === color ? '，已选' : ''),
      onclick: () => { color = c; liveColor = c; drawSwatches(); },
    })));
    // 本机 7890–7899 端口检测结果：{ 7891: { open, socks, usedBy } }；null 表示还在检测
    let portState = null;
    let probing = 0;
    const probePorts = async () => {
      const n = ++probing;
      try {
        const list = await window.wa.editorPorts(d.id);
        if (n !== probing) return;
        portState = Object.fromEntries(list.map((p) => [p.port, p]));
      } catch { if (n === probing) portState = {}; }
      drawPresets();
      drawPortNote();
    };
    const presetBtn = (label, v, status) => h('button', {
      class: `preset${proxyInput.value.trim() === v ? ' on' : ''}${status ? ` st-${status[0]}` : ''}`, type: 'button', title: status ? status[2] : null,
      onclick: () => {
        proxyInput.value = v;
        onProxyChange();
        // 带密码的模板：选中“用户名@代理IP:端口”，直接输入替换
        if (v.includes('用户名')) { proxyInput.focus(); proxyInput.setSelectionRange(7, v.length); }
      },
    }, h('span', { class: 'pname' }, label), status ? h('span', { class: 'pst' }, status[1]) : null);
    // 端口一行一个；「重新检测」在列表下面
    const presetRefresh = h('button', { class: 'preset-refresh', type: 'button', title: '重新检测本机 7890–7899 端口', onclick: () => { portState = null; drawPresets(); drawPortNote(); probePorts(); } });
    const drawPresets = () => {
      const cur = localProxyPort(proxyInput.value);
      const shown = PORT_RANGE.filter((p) => PORT_DEFAULT.includes(p) || (cur && cur.port === p)
        || (portState && portState[p] && ((portState[p].open && portState[p].socks) || portState[p].usedBy.length)));
      presets.replaceChildren(
        presetBtn('直连', ''),
        ...shown.map((p) => presetBtn(`Clash ${p}`, portUrl(p), portStatus(portState ? portState[p] : null))),
        presetBtn('带密码的 http', 'http://用户名@代理IP:端口'));
      presetRefresh.disabled = !portState;
      presetRefresh.textContent = portState ? '重新检测' : '检测中…';
    };
    // 选了（或手动填了）本机端口时，按检测结果说一句：没开怎么办、被谁用了、7890 是 Clash 主端口
    const clashGuide = clashGuideBox();
    const clashHelpBtn = h('button', {
      type: 'button',
      class: 'link-btn help',
      'aria-expanded': 'false',
      onclick: () => {
        clashGuide.hidden = !clashGuide.hidden;
        clashHelpBtn.setAttribute('aria-expanded', String(!clashGuide.hidden));
      },
    }, '怎么在 Clash 里开端口？');
    const openClashGuide = () => {
      clashGuide.hidden = false;
      clashHelpBtn.setAttribute('aria-expanded', 'true');
      clashGuide.scrollIntoView({ block: 'nearest' });
    };
    const clashNoteBtn = () => h('button', {
      type: 'button',
      class: 'link-btn',
      style: { fontSize: 'inherit', color: 'inherit', fontWeight: 'var(--fw-strong)' },
      onclick: openClashGuide,
    }, 'Clash 设置说明');
    const portNote = h('div', { role: 'status' });
    const drawPortNote = () => {
      const cur = localProxyPort(proxyInput.value);
      const st = cur && portState ? portState[cur.port] : null;
      const lines = [];
      if (st && !st.open) {
        lines.push(h('div', { class: 'note bad' }, `${cur.port} 端口现在没开：要么 Clash 没开，要么还没在 Clash 里开这个端口。按 `, clashNoteBtn(), ` 加上这个端口，重新加载配置后点「重新检测」或「测试」。这样保存也可以，端口开好之前这个号会暂停联网，不会改用直连。`));
      } else if (st && cur.socks && !st.socks) {
        lines.push(h('div', { class: 'note bad' }, `${cur.port} 端口被别的程序占着，或者要密码，不能当 socks5 代理用。请换一个端口，详见 `, clashNoteBtn(), '。'));
      }
      if (st && st.usedBy.length) {
        lines.push(h('div', { class: 'note warn' }, `「${st.usedBy.join('」「')}」已经在用这个端口，两个号会是同一个出口 IP，有被关联的风险。建议给这个号单独开一个端口。`));
      }
      if (cur && cur.port === 7890 && (!st || st.open)) {
        lines.push(h('div', { class: 'note plain' }, '7890 一般是 Clash 自己的端口，跟着 Clash 界面上选的节点走，节点一换出口 IP 就变，也可能和直连号同一个 IP。建议按 ', clashNoteBtn(), ' 给这个号单独开一个端口。'));
      }
      portNote.replaceChildren(...lines);
      portNote.hidden = !lines.length;
    };
    const drawTags = () => {
      tags.replaceChildren(
        h('span', { class: 'tag' }, '时区：新加坡'),
        h('span', { class: 'tag' }, `界面语言：${d.uiLanguage || '中文'}`),
        h('span', { class: 'tag' }, '浏览器：Chrome，操作系统跟随本机'),
        h('span', { class: 'tag' }, proxyInput.value.trim() ? 'WebRTC 只走代理' : '直连：跟随系统代理'));
    };
    // 选直连时提醒一句，不拦。网页号直连跟随系统代理，轻量号直连用这台电脑的真实 IP，
    // 只有同一种直连的号才一定是同一个出口 IP
    const names = (list) => (list || []).map((n) => `「${n}」`).join('、');
    const webOthers = names(d.otherDirect);
    const liteOthers = names(d.otherLiteDirect);
    const liteDirectHint = h('span', { class: 'hint', style: { color: 'var(--amber-12)' } });
    const drawLiteDirect = () => {
      const direct = !proxyInput.value.trim();
      const lite = mode === 'lite';
      liteDirectHint.hidden = !(direct && (lite || webOthers));
      // 轻量号直连不用测试，“填了代理要先测试”那句只在填了代理时显示
      proxyHint.hidden = direct && lite;
      liteDirectHint.textContent = lite
        ? `提示：轻量号直连不经过系统代理，用这台电脑的真实 IP${liteOthers ? `，和${liteOthers}是同一个 IP` : ''}，有被关联的风险。`
        : `提示：和${webOthers}都是直连，都跟随系统代理，出口 IP 相同，有被关联的风险。`;
    };
    let testGeneration = 0;
    const invalidateTest = () => {
      testGeneration += 1; tested = null; result.replaceChildren();
      const key = testBtn.dataset.morph;
      const progress = morphState[key];
      if (progress && progress.st !== 'busy') {
        clearTimeout(progress.timer); delete morphState[key]; morphPaint(testBtn);
      }
    };
    const onProxyChange = () => {
      drawLiteDirect();
      passwordRow.hidden = !/^https?:\/\/[^/@]+@/i.test(proxyInput.value.trim());
      callsRow.hidden = mode === 'lite' || !!proxyInput.value.trim();
      invalidateTest();
      drawPresets();
      drawPortNote();
      drawTags();
    };
    const envRow = h('div', { class: 'field' }, '环境', tags);
    // 有分组才出现：新号默认放进正在看的那个号所在的组
    const groupSel = h('select', { 'aria-label': '分组' }, h('option', { value: '' }, '未分组'), (d.groups || []).map((g) => h('option', { value: g.id }, g.name)));
    groupSel.value = d.groupId || '';
    const groupRow = d.groups && d.groups.length ? h('label', { class: 'field' }, '分组', groupSel) : null;
    const proxyHint = h('span', { class: 'hint' });
    // 编辑已有的号：代理说明下面加一句改了代理会怎样
    const reloadHint = d.isNew ? null : h('span', { class: 'hint' });
    const onModeChange = () => {
      invalidateTest();
      const lite = mode === 'lite';
      for (const b of modeCards.children) {
        const on = b.dataset.mode === mode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
        b.disabled = modeBtnDisabled(b.dataset.mode);
        b.title = b.dataset.mode === 'lite' && primary.checked ? '主号只能用网页版' : '';
      }
      liteReason.textContent = !d.liteAvailable || !primary.checked ? ''
        : !d.primaryName ? '第一个号必须是网页版主号，之后添加的号才能选轻量模式。' : '主号只能用网页版；取消勾选下面的「这是主号」后可以选轻量模式。';
      proxyInput.placeholder = '留空表示直连，例如 socks5://127.0.0.1:7891';
      primaryRow.hidden = lite;
      envRow.hidden = lite;
      drawTags();
      callsRow.hidden = lite || !!proxyInput.value.trim();
      liteBox.hidden = !lite;
      proxyHint.replaceChildren(...(lite
        ? ['填了代理要先「测试」通过，出口 IP 不能和主号相同。带密码的代理请用 http://。']
        : ['代理连不上时这个号会暂停联网，不会改用直连。带密码的代理请用 http://。']));
      drawLiteDirect();
      if (reloadHint) reloadHint.textContent = lite ? '改了代理会重新连接，不用重新扫码。' : '改了代理会重新加载，不用重新扫码。';
    };
    primary.addEventListener('change', () => { if (primary.checked && mode === 'lite') mode = 'web'; onModeChange(); });
    proxyInput.addEventListener('input', onProxyChange);
    password.addEventListener('input', invalidateTest);

    const runTest = async () => {
      invalidateTest();
      const generation = testGeneration;
      const res = await window.wa.editorTest({ id: d.id, proxy: proxyInput.value, password: password.value, mode });
      if (generation !== testGeneration) return { ok: false };
      if (localProxyPort(proxyInput.value)) probePorts();
      if (res.error) { result.replaceChildren(h('div', { class: 'note bad' }, res.error, rawDetail(res.detail))); return { ok: false }; }
      tested = res;
      const where = [res.country, res.city].filter(Boolean).join(' ');
      const tail = `${where ? `，${where}` : ''}，用时 ${res.ms} ms。`;
      let text = `连接成功。出口 IP ${res.ip}${tail}`;
      if (res.direct === 'system') text = `直连，跟随系统代理。出口 IP ${res.ip}${tail}`;
      if (res.direct === 'real') text = `直连，用这台电脑的真实 IP ${res.ip}${tail}`;
      if (res.sameAs) {
        text += res.sameAt
          ? `\n注意：和「${res.sameAs}」上次测到（${new Date(res.sameAt).toLocaleString('zh-CN')}）的出口 IP 相同，两个号可能会被认为在同一个地方。`
          : `\n注意：和「${res.sameAs}」的出口 IP 相同，两个号会被认为在同一个地方。`;
      }
      if (res.direct === 'real') text += '\n轻量号直连不经过系统代理；想让它走 Clash，要开 Clash 的 TUN 模式。';
      result.replaceChildren(h('div', { class: `note ${res.sameAs ? 'bad' : 'ok'}`, style: { whiteSpace: 'pre-line' } }, text));
      drawTags();
      return { ok: true };
    };

    saveBtn.onclick = async () => {
      error.textContent = '';
      if (!name.value.trim()) { error.textContent = '请填写名称'; name.focus(); return; }
      saveBtn.disabled = true;
      if (mode === 'lite' && d.isNew && !liteConfirm.checked) { error.textContent = '请先勾选风险确认'; saveBtn.disabled = false; return; }
      // 直连不用测试；填了代理的轻量号仍要先测试通过
      if (mode === 'lite' && proxyInput.value.trim() && !tested && (d.isNew || proxyInput.value.trim() !== d.proxy || password.value)) { error.textContent = '请先点「测试」，代理测试通过后才能保存'; saveBtn.disabled = false; return; }
      const res = await window.wa.editorSave({ id: d.id, name: name.value.trim(), note: note.value, phone: phone.value, color, emoji, proxy: proxyInput.value, password: password.value, mode, primary: mode === 'web' && primary.checked, liteConfirm: liteConfirm.checked, allowCalls: allowCalls.checked, groupId: groupRow ? groupSel.value : undefined });
      saveBtn.disabled = false;
      if (res && res.error) error.textContent = res.error;
    };

    // 新建且无代理、且不存在其它直连号时默认收折代理区，避免与下方「出口 IP 相同」提醒冲突；已有代理、已有直连号或编辑已有号默认展开
    let proxyExpanded = !d.isNew || !!d.proxy || !!(d.otherDirect && d.otherDirect.length) || d.mode === 'lite';
    let portsProbed = false;
    const ensurePorts = () => { if (!portsProbed) { portsProbed = true; probePorts(); } };
    const proxyTitle = h('span', null, proxyExpanded ? '网络线路（代理）' : '网络线路');
    const proxyToggle = h('button', {
      type: 'button', class: 'link-btn', 'aria-expanded': String(proxyExpanded),
      onclick: () => {
        proxyExpanded = true;
        syncProxyFold();
        ensurePorts();
        proxyInput.focus();
      },
    }, '展开配置代理');
    const proxySummary = h('div', { class: 'ed-proxy-summary', hidden: proxyExpanded },
      h('span', { class: 'ed-proxy-direct' }, h('span', { class: 'ob-led ok', 'aria-hidden': 'true' }), h('span', null, '默认直连（无需配置）')),
      proxyToggle);
    const proxyBody = h('div', { class: 'ed-proxy-body', hidden: !proxyExpanded },
      clashGuide, presets, presetRefresh, portNote, h('div', { class: 'hstack' }, proxyInput, testBtn), result, proxyHint, reloadHint);
    const syncProxyFold = () => {
      proxyTitle.textContent = proxyExpanded ? '网络线路（代理）' : '网络线路';
      clashHelpBtn.hidden = !proxyExpanded;
      proxySummary.hidden = proxyExpanded;
      proxyBody.hidden = !proxyExpanded;
      proxyToggle.setAttribute('aria-expanded', String(proxyExpanded));
    };

    drawSwatches();
    drawEmoji();
    onProxyChange();
    syncProxyFold();
    if (proxyExpanded) ensurePorts();
    // 去 Clash 里改完配置再切回来：自动重新检测一次（离开编辑页后自己移除）
    const onFocus = () => { if (!root.isConnected) { window.removeEventListener('focus', onFocus); return; } if (proxyExpanded) probePorts(); };
    window.addEventListener('focus', onFocus);
    // 有改动就告诉主进程：离开编辑页（切号、点通知等）前会先问一句
    let dirty = false;
    const markDirty = () => { if (!dirty) { dirty = true; window.wa.editorDirty(true); } };
    root.addEventListener('input', markDirty);
    root.addEventListener('change', markDirty);
    root.addEventListener('click', (e) => { if (e.target.closest('.swatch, .emoji-cell, .mode, .preset')) markDirty(); });
    root.replaceChildren(
      h('div', { class: 'col' },
        h('h1', null, d.isNew ? '添加账号' : '编辑账号'),
        h('div', { class: 'hstack name-row' },
          h('div', { class: 'field name-field' }, '名称', h('div', { class: 'hstack name-input' }, emojiBtn, name)),
          h('div', { class: 'field' }, '颜色', swatches)),
        emojiGrid,
        h('label', { class: 'field' }, '手机号', phone),
        h('label', { class: 'field' }, '备注', note),
        groupRow,
        modeRow,
        primaryRow,
        h('div', { class: 'field' },
          h('span', { class: 'field-head' }, proxyTitle, clashHelpBtn),
          proxySummary,
          proxyBody,
          liteDirectHint),
        passwordRow,
        callsRow,
        envRow,
        liteBox,
        error,
        h('div', { class: 'btns sticky-btns' }, h('button', { class: 'btn', type: 'button', onclick: () => window.wa.showPage('account', true) }, '取消'), saveBtn)));
    onModeChange();
    name.focus();
  });
  return root;
}

// ---------- 设置 ----------

function sw(on, label, onchange) {
  // 开关刚被拨过：小圆点从另一头滑过来
  const flip = fxChanged(`sw:${label}`, !!on, false);
  return h('button', { class: `switch${flip ? (on ? ' fx-sw-on' : ' fx-sw-off') : ''}`, role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, onclick: () => onchange(!on) });
}
function setRow(title, desc, control, extra) {
  // 只有标题的行：标题和右边的控件上下居中
  return h('div', { class: `setrow${desc || extra ? '' : ' solo'}` }, h('div', { class: 'meta' }, h('span', { class: 'title' }, title), desc ? h('span', { class: 'desc' }, desc) : null, extra), control);
}
// 设置各页卡片上方的小标题，右边可以带一个按钮或链接
function secHead(title, action) {
  return h('div', { class: 'set-sec-head' }, h('h2', { class: 'sec-h' }, title), action || null);
}
// 设置里的时间：今天 16:48、昨天 16:48、12月13日 16:48，往年只写日期 2025年12月13日（钟点和日期沿用 TrInfo.when）
function setWhen(at) {
  const t = TrInfo.when(at);
  if (/^\d{2}:\d{2}$/.test(t)) return `今天 ${t}`;
  return t.includes('年') ? t.slice(0, t.lastIndexOf(' ')) : t;
}

// ---------- 连接记录 ----------
let netLogCache = [];
let netLogAt = 0;
let netFilter = '';
let diagCopied = false;
let diagBusy = false;
let diagTimer = null;
let diagGen = 0;
const isDiagLocked = () => !!(s && (s.locked || s.loginLocked || isUpgradePage()));
function resetDiagCopy() {
  if (!diagTimer && !diagCopied && !diagBusy) return;
  diagGen += 1;
  if (diagTimer) { clearTimeout(diagTimer); diagTimer = null; }
  diagCopied = false;
  diagBusy = false;
}
async function copyDiagInfo() {
  if (diagBusy || isDiagLocked() || typeof window.wa?.diagCopy !== 'function') return;
  const gen = ++diagGen;
  diagBusy = true;
  diagCopied = false;
  if (diagTimer) { clearTimeout(diagTimer); diagTimer = null; }
  render(true);
  let res = null;
  try { res = await window.wa.diagCopy(); } catch { res = null; }
  if (gen !== diagGen) return;
  diagBusy = false;
  if (res && res.ok === true && !isDiagLocked() && s.page === 'settings' && settingsTab === 'net') {
    diagCopied = true;
    diagTimer = setTimeout(() => {
      diagTimer = null;
      diagCopied = false;
      if (s.page === 'settings' && settingsTab === 'net') render(true);
    }, 2000);
  } else {
    diagCopied = false;
  }
  if (s.page === 'settings' && settingsTab === 'net') render(true);
}
async function loadNetLog() {
  netLogAt = Date.now();
  try { netLogCache = await window.wa.netLog(); } catch { netLogCache = []; }
  if (s.page === 'settings' && settingsTab === 'net') render(true);
}
const NET_TEXT = {
  down: (e) => `连不上（${{ proxy: '代理', network: '网络' }[e.detail] || e.detail || '未知'}）`,
  up: (e) => `恢复了${e.ms ? `，断了 ${fmtDur(e.ms)}` : ''}`,
  qr: () => '掉线，需要重新扫码',
  login: () => '重新登录成功',
  crash: () => '页面崩溃，已自动重新打开',
  crash_stop: () => '页面多次崩溃，已暂停自动刷新',
  hung: () => '页面无响应，已自动重新打开',
  exit: (e) => `网络检测正常，用时 ${e.ms} ms`,
  exit_fail: () => '网络检测失败（代理没响应）',
};
const BAD_NET_KINDS = ['down', 'qr', 'crash', 'crash_stop', 'hung', 'exit_fail'];
function fmtDur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
}
function netPage(page) {
  if (Date.now() - netLogAt > 10000) loadNetLog();
  const byId = new Map(s.accounts.map((a) => [a.id, a]));
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const filterSel = h('select', { 'aria-label': '只看某个号', onchange: (e) => { netFilter = e.target.value; render(true); } },
    h('option', { value: '' }, '全部账号'), s.accounts.map((a) => h('option', { value: a.id }, a.name)));
  filterSel.value = byId.has(netFilter) ? netFilter : '';
  const rows = netLogCache.filter((e) => !netFilter || e.id === netFilter).slice(0, 300);
  page.append(
    h('h1', null, '连接记录'),
    // 各号汇总：一张四列的表，每行用同一套列宽（subgrid）
    h('div', { class: 'box net-sum', role: 'table', 'aria-label': '各账号连接情况' },
      h('div', { class: 'net-row net-head', role: 'row' },
        ['账号', '最近用时', '24 小时掉线', '现在'].map((t) => h('span', { role: 'columnheader' }, t))),
      s.accounts.map((a) => {
        const drops = netLogCache.filter((e) => e.id === a.id && e.at >= dayAgo && (e.kind === 'down' || e.kind === 'qr')).length;
        return h('div', { class: 'net-row', role: 'row' },
          h('span', { class: 'net-name', role: 'cell', title: a.name }, mini(a), a.name),
          h('span', { class: 'net-soft', role: 'cell' }, a.direct ? '直连' : a.latency ? `${a.latency.ms} ms` : '没测过'),
          h('span', { class: `net-drops${drops ? ' bad' : ''}`, role: 'cell' }, drops ? `${drops} 次` : '0'),
          h('span', { class: a.problem ? 'net-soft bad' : 'net-soft', role: 'cell' }, a.problem ? a.problemShort : '正常'));
      })),
    h('div', { class: 'hstack net-filter' }, filterSel,
      h('button', { class: 'btn sm', type: 'button', disabled: diagBusy || isDiagLocked(), onclick: copyDiagInfo }, diagCopied ? '已复制' : '复制诊断信息'),
      netLogCache.length ? h('button', { class: 'btn sm', onclick: async () => { await window.wa.netLogClear(); loadNetLog(); } }, '清空记录') : null),
    rows.length
      ? h('div', { class: 'box ov-log' }, rows.map((e) => {
        const a = byId.get(e.id);
        const t = new Date(e.at);
        return h('div', { class: 'ov-logrow' },
          h('span', { class: 'hint ov-time' }, t.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
          mini(a),
          h('span', { class: 'ov-name', style: { flex: 'none', width: '110px' } }, a ? a.name : '已删除的号'),
          h('span', { class: `ov-name${BAD_NET_KINDS.includes(e.kind) ? ' bad-text' : ''}` }, (NET_TEXT[e.kind] || (() => e.kind))(e)));
      }))
      : h('p', { class: 'empty-line' }, '还没有记录。'));
  return page;
}

// ---------- 设置 › 快捷设置 ----------
// 设置的第一页：把常用的开关从各分页挑出来。每个开关用的都是原分页那一个（同一个设置、同一个接口），两边一起变。
const goTab = (id) => { settingsTab = id; trSay = ''; render(true); };
function qkHead(title, tab) {
  return secHead(title,
    h('button', { class: 'link-btn qk-more', 'aria-label': `${title}的更多设置`, onclick: () => goTab(tab) }, '更多', icon('chevron-right', 12)));
}
function qkTile(k, v, tone, sub, action) {
  return h('div', { class: 'qk-tile' },
    h('span', { class: 'qk-k' }, k),
    h('b', { class: `qk-v${tone ? ` ${tone}` : ''}` }, v),
    sub ? h('span', { class: 'qk-s' }, sub) : null,
    action instanceof Node ? action : action ? h('button', { class: 'qk-act', disabled: !!action.disabled, onclick: action.on }, action.label) : null);
}
function quickTiles() {
  const st = s.settings;
  // 内存
  const autoOn = st.autoRecycle !== false;
  const memTile = qkTile('内存', mb(s.totalMB || 0), autoOn && st.capMB > 0 && (s.totalMB || 0) > st.capMB ? 'bad' : '',
    autoOn && st.capMB > 0 ? `上限 ${mb(st.capMB)}` : '不设上限',
    memCleanBtn('qk-act'));
  // 翻译：来财那边能不能用（见 trCloudLoad）
  let trTile;
  const cw = trCloud.st;
  const trMore = { label: '查看', on: () => goTab('translate') };
  if (!cw) trTile = qkTile('翻译', '读取中…', '', '', null);
  else if (cw.error && cw.kind === 'auth') trTile = qkTile('翻译', trCloud.login === 'ok' ? '要重新登录' : '没登录团队', 'bad', '', { label: '登录', on: () => window.wa.showLogin() });
  else if (cw.error) trTile = qkTile('翻译', '连不上来财', 'warn', '', trMore);
  else if (!cw.ready) trTile = qkTile('翻译', '还没开通', 'bad', '请找管理员', trMore);
  else if (cw.overBudget) trTile = qkTile('翻译', '额度用完了', 'bad', '请找管理员', trMore);
  else trTile = qkTile('翻译', '可以用', 'ok', '来财', trMore);
  // 隔离自检：显示这次打开软件后最近一次的结果（和自检页同一份）
  let ckTile;
  if (checkRunning) ckTile = qkTile('隔离自检', '检查中…', '', '', null);
  else if (!checkResult) ckTile = qkTile('隔离自检', '未检查', '', '', { label: '开始检查', disabled: !s.accounts.length, on: runCheckNow });
  else {
    const bad = checkResult.items.filter((c) => c.level === 'bad').length;
    const warn = checkResult.items.filter((c) => c.level === 'warn').length;
    const at = `${String(checkResult.time).split(' ').pop().slice(0, 5)} 查的`;
    if (bad || warn) ckTile = qkTile('隔离自检', bad ? `${bad} 个问题` : `${warn} 个提醒`, bad ? 'bad' : 'warn', at, { label: '查看', on: () => goTab('check') });
    else ckTile = qkTile('隔离自检', '全部通过', 'ok', at, { label: '再查一次', on: runCheckNow });
  }
  // 版本和检查更新
  const u = s.update;
  const ust = u ? u.status : 'dev';
  const usub = {
    dev: '开发版不检查更新', off: '这种安装方式不能自动更新', checking: '正在检查…',
    downloading: `正在下载 ${u && u.version}`, downloaded: `${u && u.version} 已就绪`, none: u && u.needLogin ? '还没登录团队' : u && u.pending ? '新版本正在上传' : '已是最新', error: '上次检查失败', idle: '每 10 分钟自动检查',
  }[ust] || '';
  const upTile = qkTile('版本', (s.about && s.about.version) || '', ust === 'downloaded' ? 'ok' : '', usub,
    ust === 'downloaded' ? { label: '去更新', on: () => goTab('about') }
      : { label: '检查更新', disabled: ['dev', 'off', 'checking', 'downloading'].includes(ust), on: () => window.wa.updateCheckOnly() });
  return h('div', { class: 'qk-tiles' }, memTile, trTile, ckTile, upTile);
}
function quickPage(page) {
  const st = s.settings;
  trCloudLoad();
  page.append(...kids(
    h('h1', null, '快捷设置'),
    quickTiles(),
    memClean.result ? h('span', { class: 'hint', role: 'status' }, memClean.result) : null,
    h('div', { class: 'set-sec' },
      qkHead('消息提醒', 'notify'),
      h('div', { class: 'set-card' },
        setRow('提示音', '',
          sw(st.popupSound !== false, '弹窗提示音', (v) => window.wa.setSetting('popupSound', v))),
        setRow('弹窗自动消失', '',
          h('select', { 'aria-label': '弹窗自动消失时间', onchange: (e) => window.wa.setSetting('popupSeconds', Number(e.target.value)) },
            (s.popupChoices || [4, 6, 10, 0]).map((n) => h('option', { value: String(n), selected: st.popupSeconds === n }, n ? `${n} 秒` : '不自动消失')))))),
    h('div', { class: 'set-sec' },
      qkHead('锁定和窗口', 'general'),
      h('div', { class: 'set-card' },
        setRow('聊天锁', '',
          h('span', { class: 'hstack', style: { gap: '8px', flex: 'none' } },
            h('select', { 'aria-label': '聊天锁等待时间', onchange: (e) => window.wa.setSetting('lockMinutes', Number(e.target.value)) },
              (s.lockChoices || [0, 5]).map((m) => h('option', { value: String(m), selected: st.lockMinutes === m }, m ? `${m} 分钟` : '关闭'))),
            h('button', { class: 'btn', disabled: !s.accounts.length, title: s.accounts.length ? '' : '还没有账号', onclick: () => window.wa.lock(true) }, '立即锁定'))),
        s.canLoginItem ? setRow('开机自动启动', '',
          sw(st.openAtLogin, '开机自动启动', (v) => window.wa.setSetting('openAtLogin', v))) : null)),
    h('div', { class: 'set-sec' },
      qkHead('内存', 'memory'),
      h('div', { class: 'set-card' },
        setRow('自动回收后台账号', '不退出登录，不漏消息。',
          sw(st.autoRecycle !== false, '自动回收后台账号', (v) => window.wa.setSetting('autoRecycle', v)))))));
}

function settingsPage() {
  const st = s.settings;
  const page = h('div', { class: 'page narrow' });
  if (settingsTab === 'quick') {
    quickPage(page);
  } else if (settingsTab === 'memory') {
    const max = Math.max(800, ...s.accounts.map((a) => a.memMB || 0));
    const autoOn = st.autoRecycle !== false;
    const select = h('select', { 'aria-label': '单个账号刷新线', onchange: (e) => window.wa.setSetting('recycleMB', Number(e.target.value)) },
      [0, ...s.recycleChoices].map((n) => h('option', { value: n }, n ? `${n} MB` : '不限')));
    select.value = String(st.recycleMB ?? 1024);
    const capSelect = h('select', { 'aria-label': '总内存上限', onchange: (e) => window.wa.setSetting('capMB', Number(e.target.value)) },
      (s.capChoices || [0, 4096]).map((n) => h('option', { value: n }, n ? mb(n) : '不限')));
    capSelect.value = String(st.capMB ?? 4096);
    const over = autoOn && st.capMB > 0 && (s.totalMB || 0) > st.capMB;
    page.append(
      h('h1', null, '内存'),
      h('div', { class: 'box' },
        h('div', { class: 'hstack', style: { justifyContent: 'space-between' } }, h('b', null, '当前占用'),
          h('span', { class: 'mem-total' }, mb(s.totalMB || 0), autoOn && st.capMB > 0 ? h('span', { class: `mem-cap${over ? ' bad-text' : ''}` }, `上限 ${mb(st.capMB)}`) : null)),
        s.accounts.map((a) => h('div', { class: 'memrow' },
          h('span', { class: 'memname', title: a.name }, mini(a), h('span', { class: 'memname-t' }, a.name),
            h('span', { class: 'hint' }, a.problem ? a.problemShort : a.mode === 'lite' ? '轻量模式' : a.id === s.activeId ? '正在看' : '后台')),
          h('span', { class: 'bar' }, h('span', { style: { width: `${((a.memMB || 0) / max) * 100}%` } })),
          h('span', { class: 'memnum' }, `${a.memMB || 0} MB`)))),
      h('div', { class: 'set-card' },
        setRow('立即清理内存', '不退出登录，不漏消息。',
          memCleanBtn('btn'),
          memClean.result ? h('span', { class: 'hint', role: 'status' }, memClean.result) : null),
        setRow('自动回收后台账号', '不影响当前和有未读的账号。',
          sw(autoOn, '自动回收后台账号', (v) => window.wa.setSetting('autoRecycle', v)),
          autoOn ? h('div', { class: 'col', style: { gap: '2px' } },
            h('label', { class: 'inline' }, '单个后台账号超过', select, '时自动刷新'),
            h('label', { class: 'inline' }, '所有账号加起来超过', capSelect, '时刷新占用最多的'),
            st.capMB > 0 && s.capAdvice ? h('span', { class: 'inline', role: 'status' },
              h('span', { class: 'bad-text' }, '账号多，总上限够不着，现在不起作用。'),
              h('button', { class: 'btn', style: { height: 'var(--h-s)', padding: '0 12px' }, onclick: () => window.wa.setSetting('capMB', 0) }, '改为不限')) : null) : null),
        setRow(h('span', null, '省内存模式 ', h('span', { class: 'badge-warn' }, '重启后生效')), '滚动可能变慢。',
          h('span', { class: 'hstack', style: { gap: '10px' } },
            s.restartNeeded ? h('button', { class: 'btn primary', style: { height: 'var(--h-m)', padding: '0 14px' }, onclick: () => window.wa.restart() }, '立即重启') : null,
            sw(st.lowMemoryMode, '省内存模式', (v) => window.wa.setSetting('lowMemoryMode', v)))),
        setRow('磁盘缓存',
          `${cacheInfo.mb === null ? '' : `约 ${mb(cacheInfo.mb)}。`}不退出登录，不删聊天记录。`,
          morphBtn('cacheClean', { idle: '清空', busy: '清空中', ok: '完成', err: '失败' }, async () => {
            cacheInfo.busy = true; cacheInfo.result = ''; render(true);
            const r = await window.wa.clearCache();
            cacheInfo.busy = false;
            if (r.error) cacheInfo.result = r.error;
            else {
              cacheInfo.mb = r.afterMB;
              cacheInfo.at = Date.now();
              cacheInfo.result = `至少释放了 ${mb(r.freedMB)}${r.skipped ? `，${r.skipped} 个正在出错或加载的账号这次跳过了` : ''}。`;
            }
            render(true);
            return { ok: !r.error };
          }, { disabled: cacheInfo.busy || !s.accounts.length }),
          cacheInfo.result ? h('span', { class: 'hint', role: 'status' }, cacheInfo.result) : null)));
    refreshCacheSize();
  } else if (settingsTab === 'notify') {
    page.append(
      h('h1', null, '通知'),
      h('div', { class: 'set-card' },
        setRow('弹窗自动消失', '',
          h('select', { 'aria-label': '弹窗自动消失时间', onchange: (e) => window.wa.setSetting('popupSeconds', Number(e.target.value)) },
            (s.popupChoices || [4, 6, 10, 0]).map((n) => h('option', { value: String(n), selected: st.popupSeconds === n }, n ? `${n} 秒` : '不自动消失')))),
        setRow('提示音', '',
          sw(st.popupSound !== false, '弹窗提示音', (v) => window.wa.setSetting('popupSound', v))),
        setRow('稍后提醒', '',
          sw(st.popupLater !== false, '稍后提醒', (v) => window.wa.setSetting('popupLater', v))),
        setRow('群组消息提醒', '关闭后，群聊有新消息不再弹窗和响提示音。',
          sw(st.popupGroups !== false, '群组消息提醒', (v) => window.wa.setSetting('popupGroups', v))),
        setRow('勿扰', '掉线、退出登录、有新版本照样提醒，不响。',
          sw(!!st.popupDnd, '勿扰', (v) => window.wa.setSetting('popupDnd', v))),
        setRow('测试通知', '',
          h('button', { class: 'btn', disabled: !!st.popupDnd, title: st.popupDnd ? '勿扰开着，先关掉勿扰' : '', onclick: () => window.wa.popupTest() }, '发送'))),
      h('div', { class: 'set-sec' },
        secHead('接收通知的账号'),
        s.accounts.length
          ? h('div', { class: 'set-card' }, s.accounts.map((a) => h('div', { class: 'setrow solo' },
            avatarOf(a),
            h('span', { class: 'meta' }, h('span', { class: 'title' }, a.name)),
            sw(!a.muted, `${a.name}的通知`, (v) => window.wa.setMuted(a.id, !v)))))
          : h('p', { class: 'lead' }, '还没有账号。')));
  } else if (settingsTab === 'general') {
    const mod = s.platform === 'darwin' ? 'Cmd' : 'Ctrl';
    page.append(h('h1', null, '通用'),
      h('div', { class: 'set-card' },
        setRow('关闭窗口时缩到托盘', '',
          sw(st.closeToTray, '关闭窗口时缩到托盘', (v) => window.wa.setSetting('closeToTray', v))),
        s.canLoginItem ? setRow('开机自动启动', '',
          sw(st.openAtLogin, '开机自动启动', (v) => window.wa.setSetting('openAtLogin', v))) : null,
        setRow('显示检查更新按钮', '在侧栏底部齿轮旁边。',
          sw(st.showUpdateButton, '显示检查更新按钮', (v) => window.wa.setSetting('showUpdateButton', v))),
        setRow('聊天锁', '',
          h('select', { 'aria-label': '聊天锁等待时间', onchange: (e) => window.wa.setSetting('lockMinutes', Number(e.target.value)) },
            (s.lockChoices || [0, 5]).map((m) => h('option', { value: String(m), selected: st.lockMinutes === m }, m ? `${m} 分钟` : '关闭')))),
        setRow('切换到第几个账号', '', h('kbd', null, `${mod} + 1 … 9`)),
        setRow('立即锁定聊天', '', h('kbd', null, `${mod} + L`))));
  } else if (settingsTab === 'net') {
    netPage(page);
  } else if (settingsTab === 'tips') {
    tipsPage(page);
  } else if (settingsTab === 'translate') {
    translatePage(page);
  } else if (settingsTab === 'team') {
    page.append(teamPage(s.team));
  } else if (settingsTab === 'mcp') {
    mcpPage(page, s.mcp);
  } else if (settingsTab === 'check') {
    // 打开自检页就直接开始查（这次打开软件后还没查过时），不先给一个空白页加按钮
    if (!checkResult && !checkRunning && !checkAutoRan && s.accounts.length) { checkAutoRan = true; setTimeout(runCheckNow, 0); }
    const run = h('button', { class: checkResult ? 'btn sm' : 'btn sm primary', disabled: checkRunning || !s.accounts.length, onclick: runCheckNow }, checkRunning ? '检查中…' : (checkResult ? '重新检查' : '开始检查'));
    page.append(
      h('div', { class: 'tr-head' }, h('h1', null, '隔离自检'), run));
    if (checkResult) {
      page.append(h('div', { class: 'checks' }, checkResult.items.map((c) => h('div', { class: 'check' },
        h('span', { class: `mark${c.level === 'bad' ? ' bad' : c.level === 'warn' ? ' warn' : ''}` }, c.level === 'ok' ? icon('check', 12) : '!'),
        h('span', { class: 'meta' }, h('span', null, c.title), c.detail ? h('span', { class: 'hint' }, c.detail) : null, rawDetail(c.raw),
          c.logs ? h('span', null, h('button', { class: 'btn', style: { height: 'var(--h-m)', padding: '0 14px', marginTop: '4px' }, onclick: () => window.wa.openLogs() }, '打开日志文件夹')) : null)))),
      h('span', { class: 'hint' }, `检查时间：${checkResult.time}`));
    }
  } else {
    const a = s.about;
    page.append(
      h('div', { class: 'hstack', style: { gap: '18px' } },
        h('img', { class: 'about-icon', src: '../../assets/icon.png', alt: '', width: '64', height: '64' }),
        h('div', { class: 'col', style: { gap: '2px' } }, h('h1', null, 'WAswitch'), h('span', { class: 'hint about-ver', style: { fontSize: 'var(--fs-m)' } }, `版本 ${a.version}`))),
      h('div', { class: 'box kv' },
        ...(a.updated ? [h('span', null, '最后更新'), h('span', null, a.updated)] : []),
        h('span', null, '浏览器版本'), h('span', null, `Chrome ${a.chrome}`),
        ...(s.team && s.team.login === 'none' ? [h('span', null, '团队'), h('span', null, h('button', { class: 'link-btn', type: 'button', onclick: () => window.wa.showLogin() }, '登录…'))] : [])),
      updateBox(s.update),
      h('div', { class: 'btns' },
        h('button', { class: 'btn sm', onclick: () => window.wa.openLogs() }, '打开日志文件夹'),
        h('button', { class: 'btn sm', onclick: () => window.wa.openTrDir() }, '打开译文文件夹')));
  }
  return page;
}

// ---------- 设置 › 使用提示 ----------
// 给业务员看的注意事项（shen 2026-12-04 要的，说明文字只放在这一页）。Mac 才有的两条只在 Mac 上显示。
// 「14 天」「30 天」是 WhatsApp 关联设备的规则：faq.whatsapp.com/647349420360876
function tipsList() {
  const mac = s.platform === 'darwin';
  return [
    ['别让号掉线', [
      '每个号的手机至少两周打开一次 WhatsApp。手机超过 14 天没打开，电脑上的这个号会被退出，要重新扫码。',
      '某个号在电脑上超过 30 天没开着，也会被退出。',
      '在手机里退出这台电脑、换手机、重装 WhatsApp，电脑上的号也会跟着退出。',
    ]],
    ['代理', [
      '一个号固定用一个节点，长期不换；几个号不要共用一个节点。',
      '不要选「自动选择」「故障转移」这类会自己换的节点，IP 变来变去容易被风控。',
      '代理断开时这个号会断网，不会改用本机网络。',
      '走代理的号不能在电脑上打语音和视频电话，要打请用手机。',
    ]],
    ['时间和翻译', [
      '网页号里的消息时间按新加坡时间显示，和北京时间一样，不跟着节点变。',
      '译文不对时，点译文末尾的小铅笔，可以直接改，也可以点「纠错」让 AI 再校对一遍。',
    ]],
    ['更新', [
      '新版本会自己下载。离开电脑 5 分钟或把软件缩到托盘时，自动安装并重新打开，不用管。',
      mac ? 'WAswitch 要放在「应用程序」文件夹里才能自动更新。' : null,
      mac ? '更新后如果弹出「钥匙串」窗口，输入电脑开机密码，点「始终允许」。' : null,
    ].filter(Boolean)],
  ];
}
function tipsPage(page) {
  page.append(h('h1', null, '使用提示'),
    ...tipsList().map(([title, items]) => h('section', { class: 'tips' },
      secHead(title),
      h('ul', null, items.map((t) => h('li', null, t))))));
}

// ---------- 设置 › AI 接口（MCP） ----------
// MCP 不在安装包里：先下载（校验 sha512），下载后开关默认关，要自己打开。
function mcpUninstallRow() {
  return setRow('卸载 MCP', '断开所有 AI 软件，删掉下载的文件。',
    h('button', { class: 'btn', onclick: () => window.wa.mcpUninstall() }, '卸载'));
}
function mcpPage(page, m) {
  page.append(h('div', { class: 'col', style: { gap: '6px' } }, h('h1', null, 'AI 接口'),
    h('p', { class: 'lead' }, '让 AGY、Codex 这类 AI 软件连上 WAswitch。')));
  if (!m || m.status === 'unavailable') {
    page.append(h('div', { class: 'note warn' }, '这个版本没带 MCP 的下载信息。更新到新版后就能下载。'));
    return;
  }
  const rows = h('div', { class: m.status === 'downloading' ? '' : 'set-card' });
  let errNote = null;
  if (m.legacy) page.append(h('div', { class: 'note warn' }, 'MCP 现在要单独下载。你之前开着 MCP：下载后在这里重新打开，再连接一次 AI 软件。'));
  if (m.status === 'none' || m.status === 'error') {
    rows.append(setRow('下载 MCP', `约 ${m.sizeMB} MB`,
      h('button', { class: 'btn primary', onclick: () => window.wa.mcpDownload() }, m.status === 'error' ? '重试' : '下载')));
    if (m.status === 'error') errNote = h('div', { class: 'note bad', role: 'status' }, `${m.error}${m.updating ? ' 软件更新后要配套的新版 MCP，30 分钟后会自动再试。' : ''}`);
  } else if (m.status === 'downloading') {
    rows.append(h('div', { class: 'update-box busy', role: 'status' },
      h('div', { class: 'upd-main' },
        h('span', { class: 'upd-mark' }, h('span', { class: 'spin', 'aria-hidden': 'true' })),
        h('div', { class: 'upd-text' }, h('b', null, m.updating ? `软件更新了，正在下载配套的 MCP ${m.version}` : `正在下载 MCP ${m.version}`)),
        h('button', { class: 'btn', onclick: () => window.wa.mcpCancel() }, '取消')),
      h('div', { class: 'upd-progress' },
        h('div', { class: 'progress' }, h('span', { style: { width: `${m.percent}%` } })),
        h('span', { class: 'pct' }, `${m.percent}%`))));
  } else {
    // ready（已下载）或 dev（从源码运行）
    rows.append(...[
      setRow('开启 AI 接口', m.running ? `运行中：${m.url}` : '',
        sw(m.enabled, '开启 AI 接口', (v) => window.wa.mcpEnable(v))),
      setRow('连接 AI 软件', '',
        h('button', { class: 'btn', onclick: () => window.wa.mcpOpen() }, '打开…')),
      m.status === 'dev' ? null : mcpUninstallRow(),
    ].filter(Boolean));
    if (m.runError) errNote = h('div', { class: 'note bad', role: 'status' }, `没能开启：${m.runError}`);
  }
  if (m.status === 'error' && m.installed) rows.append(mcpUninstallRow());
  page.append(rows);
  if (errNote) page.append(errNote);
  page.append(h('span', { class: 'hint' }, m.status === 'dev' ? '开发版：直接用源码里的 MCP，不下载。' : `MCP ${m.version}，跟着软件一起更新。`));
}

// ---------- 设置 › 团队 ----------
function teamPage(t) {
  const wrap = h('div', { class: 'col set-team', style: { gap: '20px' } });
  if (!t) return wrap;
  const when = (ms) => (ms ? setWhen(ms) : '还没有');
  const result = teamForm.result ? h('div', { class: `note ${teamForm.result.startsWith('✓') ? 'ok' : 'bad'}`, role: 'status' }, teamForm.result, teamForm.result.startsWith('✓') ? null : rawDetail(teamForm.detail)) : null;
  wrap.append(h('h1', null, '团队'));
  // 退出登录能撤回（再登录一次就回来），直接退，不弹确认
  const logout = h('button', { class: 'btn sm', onclick: async () => { teamForm.result = ''; await window.wa.teamLogout(); render(true); } }, '退出登录');

  if (t.login !== 'ok') {
    wrap.append(...kids(
      t.login === 'disabled' ? h('div', { class: 'note bad' }, '这台电脑已被管理员停用，团队号已暂停并隐藏（数据还在）。') : null,
      !t.canEncrypt ? h('div', { class: 'note bad' }, '这台电脑不能加密保存登录信息，没法登录。') : null,
      t.canEncrypt ? h('div', { class: 'btns' }, h('button', { class: 'btn sm primary', onclick: () => window.wa.showLogin() }, '登录'), t.login === 'disabled' ? logout : null) : null));
    return wrap;
  }

  const ok = !t.offline && !t.lastError;
  wrap.append(...kids(
    h('div', { class: 'box kv' },
      h('span', null, '登录'), h('span', null, t.userName || '已登录'),
      ...(t.email ? [h('span', null, '邮箱'), h('span', null, t.email)] : []),
      h('span', null, '团队账号'), h('span', null, `${t.teamCount} 个`),
      h('span', null, '上次同步'), h('span', null, when(t.lastOkAt))),
    ok ? null : h('div', { class: 'note warn' }, `${t.lastError || '后台暂时连不上'}。账号照常收发，连上后自动补上。`, rawDetail(t.lastErrorDetail)),
    t.held ? h('div', { class: 'note warn' }, `后台要一次收回 ${t.held} 个号，数量太多，先暂停，等管理员确认。`) : null,
    h('div', { class: 'btns' },
      morphBtn('teamSync', { idle: '立即同步', busy: '同步中', ok: '已同步', err: '失败' }, async () => {
        teamForm.result = ''; render(true);
        const r = await window.wa.teamSync();
        teamForm.result = r && r.ok ? '' : (r && r.error) || '同步没成功'; teamForm.detail = (r && r.detail) || '';
        render(true);
        return { ok: !!(r && r.ok) };
      }, { class: 'btn sm' }),
      h('button', { class: 'btn sm', onclick: () => { teamForm.showUpload = !teamForm.showUpload; render(true); } }, teamForm.showUpload ? '收起上传内容' : '查看上传内容'),
      logout),
    result,
    teamForm.showUpload ? h('pre', { class: 'mono note plain', style: { whiteSpace: 'pre-wrap', fontSize: 'var(--fs-s)', maxHeight: '320px', overflow: 'auto' } }, t.lastUpload || '还没有上传过。') : null));
  return wrap;
}

// 关于页里的“软件更新”：状态图标、标题、进度条、上次检查的时间和结果。连续失败 3 次标黄
function updateBox(u) {
  if (!u) return null;
  const when = u.lastCheckAt ? setWhen(u.lastCheckAt) : '还没检查过';
  const needUpgrade = !!(s.team && s.team.upgradeRequired);
  const [title, line, tone] = {
    dev: ['开发版不检查更新', '', 'idle'],
    off: ['不支持自动更新', '请手动安装新版。', 'idle'],
    idle: ['自动更新已开启', '', 'idle'],
    checking: ['正在检查更新…', '', 'busy'],
    // 没登录团队时不检查（更新从来财下，要设备令牌）
    none: u.needLogin ? [needUpgrade ? '需要更新 WAswitch' : '还没登录团队', needUpgrade ? '这个版本太旧，请联系管理员获取最新安装包' : '', needUpgrade ? 'new' : 'idle']
      : u.pending ? [`新版本${u.version ? ` ${u.version} ` : ''}正在上传`, '稍后自动再查', 'idle']
      : ['已是最新版本', '', 'ok'],
    downloading: [`正在下载 ${u.version}`, u.userAsked ? (u.manual ? '下载完会自动打开安装包。' : '下载完自动更新') : '', 'busy'],
    downloaded: u.manual
      ? [`新版本 ${u.version} 已就绪`, `已下载并校验通过。${u.mac ? 'WAswitch 不在「应用程序」里或没有写入权限，没法自动替换：' : ''}打开安装包，把新的 WAswitch 拖进「应用程序」替换旧版。`, 'new']
      : [`新版本 ${u.version} 已就绪`, updateWaitLine(u), 'new'],
    // 失败不等于没有新版本：标题直说失败，下面写原因
    error: ['检查更新失败', u.errorText || '', 'idle'],
  }[u.status] || ['软件更新', '', 'idle'];
  const t = u.warn ? 'warn' : tone;
  const busy = ['checking', 'downloading'].includes(u.status);
  const mark = t === 'ok' ? icon('check', 18) : t === 'warn' ? icon('triangle-alert', 18) : t === 'busy' ? h('span', { class: 'spin', 'aria-hidden': 'true' }) : icon('download', 18);
  const action = u.status === 'dev' || u.status === 'off' || (u.status === 'downloading' && u.userAsked) ? null
    : u.status === 'downloading' ? h('button', { class: 'btn', onclick: () => window.wa.updateCheck() }, u.manual ? '下好后打开安装包' : '立即更新')
    : u.status === 'downloaded'
      ? h('button', { class: 'btn primary', onclick: () => window.wa.updateInstall() }, u.manual ? '打开安装包' : '立即更新')
      : u.status === 'none' && u.needLogin && needUpgrade
        ? null
        : morphBtn('updateCheck', { idle: '检查并更新', busy: '检查中' }, () => window.wa.updateCheck(), { busy });
  return h('div', { class: `update-box ${t}`, role: 'status' },
    h('div', { class: 'upd-main' },
      h('span', { class: 'upd-mark' }, mark),
      h('div', { class: 'upd-text' }, h('span', { class: 'upd-label' }, '软件更新'), h('b', null, title), line ? h('span', null, line) : null),
      action),
    u.status === 'downloading' ? h('div', { class: 'upd-progress' },
      h('div', { class: 'progress' }, h('span', { style: { width: `${u.percent}%` } })),
      h('span', { class: 'pct' }, `${u.percent}%`)) : null,
    u.warn ? h('div', { class: 'note warn' }, `连续 ${u.failures} 次检查失败，可能是网络问题。`) : null,
    u.status === 'dev' ? null : h('span', { class: 'hint upd-foot' }, `上次检查：${when}${u.lastResult && !line && u.status !== 'error' && tone !== 'ok' ? `，${u.lastResult}` : ''}`),
    u.status === 'error' ? rawDetail(u.lastDetail) : null);
}

// ---------- 总渲染 ----------

// ---------- 聊天锁 ----------

let lockEl = null;
function lockPage() {
  if (lockEl) return lockEl;
  const thumb = h('button', { class: 'lock-thumb', type: 'button', 'aria-label': '向右拖动解锁（也可以按回车）' }, icon('chevron-right', 16));
  const track = h('div', { class: 'lock-track' }, h('span', { class: 'lock-text' }, '向右滑动解锁'), thumb);
  let startX = null;
  let dx = 0;
  const max = () => track.clientWidth - thumb.offsetWidth - 8;
  const place = (x) => { dx = Math.max(0, Math.min(max(), x)); thumb.style.transform = `translateX(${dx}px)`; track.style.setProperty('--p', String(dx / Math.max(1, max()))); };
  const unlock = () => window.wa.lock(false);
  thumb.addEventListener('pointerdown', (e) => { startX = e.clientX - dx; thumb.setPointerCapture(e.pointerId); thumb.classList.add('drag'); });
  thumb.addEventListener('pointermove', (e) => { if (startX !== null) place(e.clientX - startX); });
  const end = () => {
    if (startX === null) return;
    startX = null;
    thumb.classList.remove('drag');
    if (dx >= max() * 0.85) { place(max()); unlock(); } else place(0);
  };
  thumb.addEventListener('pointerup', end);
  thumb.addEventListener('pointercancel', end);
  // 锁上时自动给的焦点不画焦点环，按过键盘才画
  thumb.addEventListener('blur', () => thumb.classList.remove('quiet'));
  thumb.addEventListener('keydown', (e) => {
    thumb.classList.remove('quiet');
    if (e.isComposing || e.keyCode === 229) return; // 滑块不会有输入法选字，这行是为了所有回车处理一个写法（check:ime-enter）
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') { e.preventDefault(); unlock(); }
  });
  lockEl = h('div', { class: 'lockpage' },
    h('div', { class: 'lock-card' },
      h('span', { class: 'lock-icon' }, icon('lock', 22)),
      h('h1', null, '聊天已锁定'),
      h('p', { class: 'lead' }, '消息照常接收。'),
      track));
  // 每次重新锁上时：滑块回到最左，焦点放到滑块上（按回车也能解锁）
  lockEl.reset = () => { startX = null; place(0); requestAnimationFrame(() => { thumb.focus(); thumb.classList.add('quiet'); }); };
  return lockEl;
}

// HTTP 426「版本太旧」整页必更新引导页（克制极简工具卡片：版本对比、实时下载进度、「立即更新」与「退出登录」）
function upgradePage() {
  const st = (s && s.team) || {};
  const u = (s && s.update) || {};
  const curRaw = String(u.current || s.version || '').replace(/^v/i, '');
  const minRaw = String(st.minVersion || '').replace(/^v/i, '');
  const targetRaw = String(u.version || '').replace(/^v/i, '');
  const status = u.status || 'idle';
  const manual = !!u.manual;
  const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
  const canAuto = !['dev', 'off'].includes(status);

  // 版本只写一句话，不带 v
  const lead = curRaw && minRaw ? `现在是 ${curRaw}，要 ${minRaw} 以上才能继续用。`
    : curRaw && targetRaw ? `现在是 ${curRaw}，要更新到 ${targetRaw} 才能继续用。`
      : '这个版本太旧，要更新才能继续用。';

  // 下载中、检查中不放按不了的按钮
  let statusNote = '';
  let progressEl = null;
  let primaryBtn = null;
  if (status === 'downloading') {
    statusNote = manual ? '下载完会打开安装包' : '下载完自动安装';
    progressEl = h('div', { class: 'upg-prog' },
      h('div', { class: 'upg-bar-row' },
        h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100' },
          h('span', { style: { width: `${pct}%` } })),
        h('span', { class: 'pct' }, `${pct}%`)));
  } else if (status === 'downloaded') {
    statusNote = '新版本已下载好';
    primaryBtn = h('button', { type: 'button', class: 'btn primary upg-primary', onclick: () => window.wa.updateInstall() }, manual ? '打开安装包' : '立即更新');
  } else if (status === 'checking') {
    statusNote = '正在检查更新…';
  } else if (!canAuto) {
    statusNote = '这种安装方式不能自动更新，请找管理员要最新的安装包。';
  } else {
    statusNote = status === 'error'
      ? (u.errorText || '检查更新失败，请再试一次。')
      : '点「立即更新」开始下载。';
    primaryBtn = h('button', { type: 'button', class: 'btn primary upg-primary', onclick: () => window.wa.updateCheck() }, '立即更新');
  }

  const logoutBtn = st.login === 'ok'
    ? h('button', {
      type: 'button',
      class: 'btn upg-logout',
      onclick: async () => {
        loginForm.upgradeRequired = false;
        loginForm.minVersion = '';
        await window.wa.teamLogout();
        render(true);
      },
    }, '退出登录')
    : null;

  return h('div', { class: 'lockpage upgrade-page' },
    h('section', { class: 'lock-card upgrade-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '必须更新 WAswitch' },
      h('h1', null, '必须更新 WAswitch'),
      h('p', { class: 'lead upg-lead' }, lead),
      progressEl,
      statusNote ? h('div', { class: `upg-status${status === 'error' ? ' bad' : ''}`, role: status === 'error' ? 'alert' : 'status' }, statusNote) : null,
      (primaryBtn || logoutBtn) ? h('div', { class: 'upg-acts' }, ...kids(primaryBtn, logoutBtn)) : null));
}

// 锁着时只盖住账号页面（网页版和轻量模式的聊天）和翻译页，设置、编辑、总览这些页面照常能打开使用。
// 锁定状态一直保留：从设置页切回任何账号，看到的还是锁屏卡片，要右滑解锁才能看聊天。
// 收到 426 必须更新时优先整页展示「必须更新」锁屏引导页。
function renderLock() {
  if (s.locked || isUpgradePage() || s.loginLocked) hideUndo();
  if (isUpgradePage()) {
    const was = !$lock.hidden && $lock.firstElementChild?.classList.contains('upgrade-page');
    $lock.hidden = false;
    $content.hidden = true;
    const el = upgradePage();
    $lock.replaceChildren(el);
    if (!was) fxPlay(el, 'fx-fade');
    return;
  }
  // 翻译页、搜索页也盖住：译文、最近记录和搜索结果里有客户原话
  const on = !!s.locked && (s.page === 'account' || s.page === 'translate' || s.page === 'search');
  const was = !$lock.hidden && $lock.firstElementChild?.classList.contains('lockpage') && !$lock.firstElementChild?.classList.contains('upgrade-page');
  $lock.hidden = !on;
  $content.hidden = on;
  if (on && !was) {
    const el = lockPage();
    if ($lock.firstChild !== el) $lock.replaceChildren(el);
    el.reset();
    fxPlay(el, 'fx-fade');
  }
}

function render(forceContent = false) {
  const narrowSide = s.collapsed && s.page !== 'settings' && !isOnboardingSide();
  document.body.style.setProperty('--side', narrowSide ? '64px' : '200px');
  document.body.classList.toggle('collapsed', narrowSide);
  const acc = active();
  // 账号页上盖着 WhatsApp 页面（网页号、没出问题、没锁）：顶栏底线和工作台左线去掉（shell.css，main.js 的 VIEW_INSET）
  document.body.classList.toggle('wa-view', s.page === 'account' && !!acc && !acc.problem && acc.mode !== 'lite' && !s.locked && !isUpgradePage());
  if (s.page !== 'editor') liveColor = null;
  if (s.page !== 'settings' || settingsTab !== 'net' || isDiagLocked()) resetDiagCopy();
  renderSide();
  renderAi();
  renderTop();
  renderAiDoing();
  renderShelf();
  renderLock();
  renderPanel();
  if (s.locked || isUpgradePage() || s.loginLocked) hideUndo();
  else placeUndo(); // 换页、开关面板以后“撤销”跟着挪
  // 搜索页的查的字和结果：锁了、登录页、强制更新页都清掉（search.js）
  if (s.locked || s.loginLocked || isUpgradePage() || s.page === 'login') srClear();
  if (s.locked || s.page === 'login' || isUpgradePage()) clearAllDownloadToasts();
  else {
    const aliveIds = new Set((s.accounts || []).map((a) => a.id));
    for (const [dlId, info] of dlActiveMap) {
      if (info.accountId && !aliveIds.has(info.accountId)) dlActiveMap.delete(dlId);
    }
    if (dlToastAccountId && !aliveIds.has(dlToastAccountId)) hideDownloadToast();
    else placeDownloadToast();
  }
  // 刚进 设置 › 翻译：重新读一次配置（面板或悬浮窗里可能拨过某个号的自动翻译）
  const onTr = s.page === 'settings' && (settingsTab === 'translate' || settingsTab === 'quick');
  if (fxChanged('tr-view', onTr, false) && onTr && tr.cfg) trLoad();

  // 卡片内容：账号页每次都画（很轻）；编辑页只在打开时画一次，避免打字时被重置
  const key = s.page === 'editor' ? `editor:${s.editorId || 'new'}:${s.editorNonce}` : s.page;
  if (s.page === 'editor') {
    if (key !== shown) $content.replaceChildren(editorPage(s.editorId)); // 表单自己更新；别处的 render(true)（点设置、自检跑完）不能清掉没保存的字
  } else if (s.page === 'settings') {
    // 设置页里的下拉框打开时不重画，免得被关掉
    // 输入框正在输入时也不重画（团队页的登记表单）
    if (forceContent || key !== shown || !$content.contains(document.activeElement) || !['SELECT', 'INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) $content.replaceChildren(settingsPage());
  } else if (s.page === 'overview') {
    // 只有内容变了才重画，免得滚动位置被打回顶部
    const sig = JSON.stringify([s.accounts.map((a) => [a.id, a.name, a.color, a.emoji, a.unread, a.muted, a.groupMuted, a.groupId]), s.groups, notifLogCache.length, notifLogCache[0]?.at]);
    if (key !== shown) loadNotifLog();
    if (forceContent || key !== shown || sig !== overviewSig) { overviewSig = sig; $content.replaceChildren(overviewPage()); }
    // 有新的未读时顺便刷新记录
    else if (s.accounts.reduce((n, a) => n + (a.unread || 0), 0) !== overviewTotal) loadNotifLog();
    overviewTotal = s.accounts.reduce((n, a) => n + (a.unread || 0), 0);
  } else if (s.page === 'unreplied') {
    // 只有内容变了才重画（等了几小时每 10 分钟对一次），免得滚动位置被打回顶部；
    // 仅译文 zh 到来时原地补进 .ur-bub，不整页重画
    // 每次进这一页「已完成」都是收起的；普通切进/重进时清掉陈旧的 not_empty 确认条（当次恢复带 askFresh 保活）
    if (key !== shown) {
      ur.openDone = false;
      if (ur.askFresh) ur.askFresh = false;
      else ur.ask = '';
    }
    const rawList = (s.unreplied && s.unreplied.list) || [];
    const listNoZh = rawList.map(({ zh, ...rest }) => rest);
    const sig = JSON.stringify([listNoZh, (s.unreplied && s.unreplied.done) || [], s.accounts.map((a) => [a.id, a.name, a.color, a.emoji]), ur.ask, ur.busy, ur.openDone, Math.floor(Date.now() / 600000)]);
    if (forceContent || key !== shown || sig !== ur.sig) {
      ur.sig = sig;
      $content.replaceChildren(unrepliedPage());
    } else {
      urPatch(rawList);
    }
  } else if (s.page === 'opennum') {
    // 开聊页：打字时不重画（状态推过来也不打断输入），换了号或点了按钮才重画
    const typing = $content.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    const onAcc = $content.contains(document.activeElement) && document.activeElement.classList.contains('op-acc');
    if (forceContent || key !== shown || !typing) $content.replaceChildren(openNumPage(key !== shown));
    // 用键盘在账号里换：重画以后焦点留在选中的那个号上
    if (onAcc && key === shown) $content.querySelector('.op-acc.on')?.focus();
  } else if (s.page === 'search') {
    // 搜索页（search.js）：换进来、自己的状态或号变了才重画；打字时主进程推状态不打断输入
    const sig = searchSig();
    if (forceContent || key !== shown || sig !== sr.sig) {
      const hadFocus = !!document.activeElement && document.activeElement.classList.contains('sr-q') && $content.contains(document.activeElement);
      sr.sig = sig;
      $content.replaceChildren(searchPage(key !== shown));
      if (hadFocus) srFocus();
    }
  } else if (s.page === 'translate') {
    // 翻译页：同一个元素原地更新，不重建（打字、按钮动画不会被打断）
    const el = trPage(key !== shown);
    if ($content.firstChild !== el || $content.childNodes.length !== 1) $content.replaceChildren(el);
  } else if (s.page === 'welcome') {
    const sig = JSON.stringify([!!(s.team && s.team.login === 'ok'), s.team && s.team.policy, s.dataNote || '']);
    if (forceContent || key !== shown || sig !== welcomeSig) { welcomeSig = sig; $content.replaceChildren(welcomePage()); }
  } else if (s.page === 'login') {
    // 同一个元素原地更新：重画时填了一半的账号密码不丢
    const el = loginPage();
    if ($content.firstChild !== el || $content.childNodes.length !== 1) $content.replaceChildren(el);
  } else if (acc && !acc.problem && acc.mode === 'lite') {
    // 轻量模式聊天页：同一个元素反复更新，不重建
    const el = litePage(acc, s.lite);
    if ($content.firstChild !== el || $content.childNodes.length !== 1) $content.replaceChildren(el);
  } else {
    $content.replaceChildren(acc && acc.problem ? problemPage(acc) : '');
  }
  // 换了页面（设置里换了分页、切到别的号的出错页）：卡片内容淡入。WhatsApp 页面本身不动
  const fxKey = s.page === 'settings' ? `${key}|${settingsTab}` : s.page === 'account' ? `${key}|${s.activeId}|${acc && acc.problem ? 'p' : acc && acc.mode === 'lite' ? 'l' : ''}` : key;
  if (fxChanged('content', fxKey) && $content.firstElementChild) fxPlay($content.firstElementChild, 'fx-swap');
  liteForget(s.accounts.map((a) => a.id));
  // 侧栏、设置页每来一次状态就整块重画（下载时每涨 1% 一次），新画出来的转圈会从 0 度重转，看着一抽一抽的。
  // 这次新建的转圈（还没画过，startTime 为空）都对到页面时钟的 0 点，重画后接着原来的角度转。
  for (const a of document.getAnimations()) if (a.animationName === 'spin' && a.startTime === null) a.startTime = 0;
  if (s.page !== 'unreplied' && s.page !== 'account') ur.askFresh = false;
  shown = key;
}

// 工作台只有客户资料、翻译、AI 回复三页：不认得的页（比如 2026-12-04 去掉的话术 'replies'）当翻译
const WB_TABS = ['customers', 'translate', 'ai'];
// 状态里决定「在看什么、能不能看」的几样：变了就绝不压着（pressHold 见 dock.js）。
// AI 请求也算：aiAnswer 只回「同意」，不带是哪一条，压着会让人点到没看见的那条
const stateCtx = (st) => JSON.stringify([st.activeId, st.page, !!st.locked, !!st.loginLocked,
  !!(st.team && st.team.upgradeRequired), (st.team && st.team.login) || '', st.editorId || '', st.editorNonce || 0,
  (st.lite && st.lite.openJid) || '', st.aiRequest || null, (st.accounts || []).map((a) => a.id).sort()]);
const stateMoved = (st) => !st || !s || stateCtx(st) !== stateCtx(s);
window.wa.onState((state) => pressHold('state', stateMoved(state), () => {
  if (state && state.panelTab && !WB_TABS.includes(state.panelTab)) state.panelTab = 'translate';
  if (state && state.team && state.team.upgradeRequired === false && loginForm.upgradeRequired) {
    loginForm.upgradeRequired = false;
    loginForm.minVersion = '';
    loginForm.error = '';
    loginForm.offline = false;
    loginForm.retry = '';
  }
  s = state;
  render();
}));
