// 右侧面板的“翻译”页（shen 2026-10-25 选的方案 C 指挥舱侧栏，风格先沿用软件现有的）。
// 上：当前对话收到的消息和译文（只读页面，和悬浮窗同一套）；
// 下：写回复（自动：中文翻成客户的语言，英文等翻成中文），翻好的译文可以直接改，改过就不会被自动覆盖。只“放进输入框”，永远不按发送。
// 这个文件在 shell.js 之前加载，里面用到的 h、icon、kids、s、pn、tr、panelInsert 等都在 shell.js 里，运行时才调用。

const dk = {
  listKey: '', // 消息列表上次画的是哪个号的哪个对话（判断要不要保持滚动位置）
  stick: true, // 消息列表是不是停在最底下（用户自己滚动时更新）；在底下就跟着新消息滚
  pill: false, // 往上翻着的时候来了新消息：列表底部显示「新消息」，点了回到最底下；滚回底部、换对话就收起
  st: null, // 主进程推来的：当前对话收到的消息、目标语言、额度
  text: '', // 写的回复（中文或外文）
  // 语言条的临时选择，只管当前这个对话（换对话、换号回到自动）：src 原文语言（'' = 自动检测），
  // tgt 按 ⇄ 对调出来的目标语言（'' = 用记下的/自动），swapped = 现在是对调过的状态（再按一次回到原样）
  lt: { title: null, src: '', tgt: '', swapped: false },
  out: '', // 译文（可以手动改）
  src: '', // 译文是从哪段中文翻的
  edited: false, // 译文手动改过
  fixed: false, // 译文是纠错后的
  suggest: '', // 手动改过之后再纠错：结果只当建议
  suggestWarn: [], // 纠错建议附带的提醒（采纳时同步刷新 dk.warn）
  forTitle: null, // 译文是给哪个对话翻的
  warn: [],
  warnAck: false, // 有提醒时第一次点「放进输入框」先出提醒，第二次点才放入
  busy: false,
  ai: false, // 译文框里是以前的「AI 回复」按钮写的（还可能有【价格】这类空位）：老草稿里还有，自己翻译、纠错以外的重翻后清掉
  waitUntil: 0, // 来财太忙、等着重试：等到什么时候（按钮上倒计时）
  msg: '',
  bad: false,
  listStale: 0, // 用户选着消息列表里的字，列表重画先压着：压了多久（开始压的时间，0 = 没压）
  editing: null, // 正在手动改哪条收到消息的译文（hash）
  editText: '',
  openOrig: new Set(), // 点开看原文的收到消息（hash）；默认原文完全隐藏
  seen: new Set(), // 看过的收到消息（给顶栏“翻译”算未读）
  seenTitle: null,
  unread: 0,
  acc: null,
  draftKey: '', // 回复框现在是哪个对话的草稿：`${号}|${chatKey}`，'' = 还没认出对话
  draftSent: '', // 上次存的草稿（JSON），没变就不再发
  draftTimer: null,
  draftUsed: '', // 放进输入框时的草稿（JSON）：没再改就算用掉了，不再存
  lastInput: 0, // 上次在回复框里打字的时间
  typingBase: null, // 这一阵打字之前的草稿
  redraw: false, // 换了对话：下次重画连回复框一起换
  info: null, // 点了时间、弹出翻译详情的那条收到消息（hash），没开是 null
  infoFade: false, // 刚点开：第一次放出来时淡入，之后重画、跟着滚动都不再放
  hist: [], // 最近 50 条已提交翻译或放进输入框的原句（纯内存，重启/换人/退登清空），最新在末尾
  histIdx: -1, // 历史浏览下标：-1 = 未在浏览，0 = 最新一条，1 = 倒数第二条…
  histDraft: '', // 进入历史浏览前暂存的输入框临时草稿，按 ↓ 退回最新条后恢复
  runSeq: 0, // 在途翻译请求代数：翻历史/换对话/换号/退登递增，丢弃过期慢回包
};

// ---- 按着鼠标时先压住主进程的推送 ----
// 界面每次推送都整块重画，按下和松开之间换掉了按钮，这一下点击就没了。按着主键时推送先留着（每种只留最新的），松开后再画；
// 最多压 1.5 秒。换了号、换了对话、锁屏这类（urgent）绝不压：马上画，同一种更早压着的丢掉。
// 状态、客户卡（shell.js）和这里的 dock 共用，三个文件里最先加载的是这个，所以放在这里
const PRESS_MAX_MS = 1500;
const press = { on: false, timer: 0, held: new Map() }; // held：哪种推送 → 怎么画
function pressHold(kind, urgent, run) {
  press.held.delete(kind); // 新的来了，旧的不要；重新放进去就排在最后，按到的先后画
  if (press.on && !urgent) press.held.set(kind, run);
  else run();
}
const pressDrop = (kind) => press.held.delete(kind);
function pressFlush() {
  clearTimeout(press.timer);
  press.on = false;
  const runs = [...press.held.values()];
  press.held.clear();
  for (const run of runs) { try { run(); } catch (e) { console.error('[press]', e); } }
}
document.addEventListener('pointerdown', (e) => {
  if (press.on || !e.isPrimary || e.button !== 0) return;
  press.on = true;
  press.timer = setTimeout(pressFlush, PRESS_MAX_MS);
}, true);
// click 紧跟着 pointerup 发，下一轮再画；还没画之前到的推送照样压着，先后不会乱
function pressEnd() {
  if (!press.on) return;
  clearTimeout(press.timer);
  press.timer = setTimeout(pressFlush, 0);
}
for (const ev of ['pointerup', 'pointercancel', 'dragend']) document.addEventListener(ev, pressEnd, true);
window.addEventListener('blur', pressEnd);

const DOCK_HIST_MAX = 50;
const DOCK_HIST_TEXT_MAX = 4000;
const dockPrivacyLocked = () => !!(s && (s.locked || s.loginLocked || (typeof isUpgradePage === 'function' && isUpgradePage()) || (s.team && s.team.upgradeRequired && s.team.login === 'ok')));
const dockVisible = () => !!(s && s.panelOpen && s.panelTab === 'translate' && !s.locked && s.page === 'account');

function dockAbortRun() {
  dk.runSeq += 1;
  if (dk.busy) {
    dk.busy = false;
    dockWait(0);
    if (window.wa && window.wa.trCancel) window.wa.trCancel();
  }
}
function dockHistExit() {
  dk.histIdx = -1;
  dk.histDraft = '';
}
function dockHistRestore() {
  if (dk.histIdx < 0) return false;
  dk.text = dk.histDraft;
  dk.histIdx = -1;
  dk.histDraft = '';
  dk.redraw = true;
  return true;
}
function dockHistClear() {
  dk.hist = [];
  dk.histIdx = -1;
  dk.histDraft = '';
}
function dockHistPush(raw) {
  const text = typeof raw === 'string' ? raw.trim().slice(0, DOCK_HIST_TEXT_MAX) : '';
  if (!text) return;
  const prev = dk.hist.indexOf(text);
  if (prev >= 0) dk.hist.splice(prev, 1);
  dk.hist.push(text);
  if (dk.hist.length > DOCK_HIST_MAX) dk.hist.splice(0, dk.hist.length - DOCK_HIST_MAX);
}
function dockHistApply(text) {
  dockAbortRun();
  Object.assign(dk, {
    text,
    out: '', plain: false, src: '', edited: false, fixed: false,
    suggest: '', suggestWarn: [], warn: [], warnAck: false,
    forTitle: null, ai: false, msg: '', bad: false, detail: '',
  });
  if (dk.histIdx < 0) dockDraftQueue();
  if (dockVisible()) dockRender(true);
}
function dockHistKey(e, input) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  if (dockPrivacyLocked() || !dockVisible() || !dk.hist.length) return;
  const browsing = dk.histIdx >= 0 && dk.histIdx < dk.hist.length && input.value === dk.hist[dk.hist.length - 1 - dk.histIdx];
  if (dk.histIdx >= 0 && !browsing) dockHistExit();
  const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
  if (e.key === 'ArrowUp') {
    if (input.value && !(browsing && atStart)) return;
    e.preventDefault();
    if (!browsing) {
      dk.histDraft = input.value;
      dk.histIdx = 0;
    } else {
      dk.histIdx = Math.min(dk.histIdx + 1, dk.hist.length - 1);
    }
    dockHistApply(dk.hist[dk.hist.length - 1 - dk.histIdx]);
    return;
  }
  if (e.key === 'ArrowDown') {
    if (!browsing || !atStart) return;
    e.preventDefault();
    if (dk.histIdx > 0) {
      dk.histIdx -= 1;
      dockHistApply(dk.hist[dk.hist.length - 1 - dk.histIdx]);
    } else {
      const draft = dk.histDraft;
      dockHistExit();
      dockHistApply(draft);
    }
  }
}

// 未读：打开这个对话以后新收到、还没在翻译页看过的
function dockCountUnread() {
  const st = dk.st;
  if (!st || st.inline) { dk.unread = 0; return; } // 译文在消息下面：翻译页不列消息，不记未读
  if (st.title !== dk.seenTitle) {
    dk.seenTitle = st.title;
    for (const it of st.items) dk.seen.add(it.h); // 刚打开的对话：屏幕上已有的不算
  }
  if (dockVisible()) for (const it of st.items) dk.seen.add(it.h);
  if (dk.seen.size > 2000) dk.seen = new Set(st.items.map((it) => it.h));
  dk.unread = st.items.filter((it) => !dk.seen.has(it.h)).length;
}

// ---- 草稿 ----
// 回复框写的话和译文按对话存在本机（主进程 drafts.js）：切到别的对话再切回来、重启软件都还在，清空回复框就删掉。
// 认对话用主进程给的 chatKey（对话的 hash）；还没认出对话（刚打开号、打开还没有消息的新对话）时先不存，认出来以后归到那个对话。
// 放进输入框以后草稿算用掉了：这次还留在框里，不再改就不存（切走、重启后不再出现）
const DRAFT_TYPING_MS = 2500; // 网页号每 2 秒读一次页面：换对话后这么久以内打的字算新对话的
const dockDraftOf = () => ({ text: dk.text, out: dk.out, src: dk.src, edited: dk.edited, fixed: dk.fixed, warn: dk.warn, ai: dk.ai });
function dockDraftSend(key, d) {
  if (!key || !window.wa.dockDraft) return;
  const [acc, chat] = key.split('|');
  window.wa.dockDraft(acc, chat, d);
}
function dockDraftFlush() {
  clearTimeout(dk.draftTimer);
  dk.draftTimer = null;
  if (!dk.draftKey || dk.histIdx >= 0) return;
  const cur = JSON.stringify(dockDraftOf());
  const used = cur === dk.draftUsed;
  const json = used ? 'null' : cur;
  if (json === dk.draftSent) return;
  dk.draftSent = json;
  dockDraftSend(dk.draftKey, used ? null : dockDraftOf());
}
// 打字时等停手 300ms 再存；重画时（翻译、纠错、对调这类一下子改完的）已经在等就不再往后推
function dockDraftQueue(restart = true) {
  if (dk.histIdx >= 0 || !dk.draftKey || (!restart && dk.draftTimer)) return;
  clearTimeout(dk.draftTimer);
  dk.draftTimer = setTimeout(dockDraftFlush, 300);
}
// 浏览态下给 dockFocused / dockTyped 用的安全底稿快照：绝不把未编辑的历史句当成上一对话原有草稿
const dockBaseDraftOf = () => (dk.histIdx >= 0 ? { text: dk.histDraft, out: '', src: '', edited: false, fixed: false, warn: [], ai: false } : dockDraftOf());
// 点进回复框（点 WhatsApp 换对话再点回来，焦点必然重新进来）：从这一刻起打的字算“这一阵”
function dockFocused() { dk.typingBase = dockBaseDraftOf(); dk.lastInput = 0; }
// 回复框里打了字（input 事件里、改 dk 之前调）：记下这一阵打字之前的草稿，换对话时用
function dockTyped() {
  const now = Date.now();
  if (now - dk.lastInput > DRAFT_TYPING_MS) dk.typingBase = dockBaseDraftOf();
  dk.lastInput = now;
}
// 点 WhatsApp 页面换对话时焦点会离开软件界面；焦点还在回复框里说明是换完对话才点进来打的字
const dockTypingNow = () => Date.now() - dk.lastInput < DRAFT_TYPING_MS && document.hasFocus() && !!document.activeElement && !!document.activeElement.closest('.dk-compose');
// 回复框换成某个对话存的草稿（没有就清空）
function dockLoadDraft(d, title) {
  dockAbortRun();
  dockHistExit();
  d = d || {};
  Object.assign(dk, {
    text: d.text || '', out: d.out || '', plain: false, src: d.src || '', edited: !!d.edited, fixed: !!d.fixed, warn: Array.isArray(d.warn) ? d.warn : [], warnAck: false, ai: !!d.ai,
    suggest: '', suggestWarn: [], forTitle: d.out ? title : null, msg: '', bad: false,
  });
  dk.draftSent = JSON.stringify(dockDraftOf());
  dk.draftUsed = '';
  dk.redraw = true; // 回复框要换成这个对话的内容（正在打字也换）
}
// 没认出对话时写的字归到认出来的对话；那个对话原来就有草稿的话，原来的写在前面
function dockCarry(d) {
  dockHistExit();
  if (d && (d.text || '').trim()) {
    dk.text = dk.text.trim() ? `${d.text}\n${dk.text}` : d.text;
    if (!dk.out.trim()) Object.assign(dk, { out: d.out || '', plain: false, src: d.src || '', edited: !!d.edited, fixed: !!d.fixed, warn: Array.isArray(d.warn) ? d.warn : [], warnAck: false, ai: !!d.ai });
    dk.redraw = true;
  }
  dk.draftSent = '';
  dk.draftUsed = '';
  dockDraftQueue();
}
// 主进程推来新状态：换了对话（或换了号）就先把上一个对话的草稿写下来，再换成这个对话的；切账号、切联系人稳停当前页签，不再强行回跳翻译页
function dockAdopt(st) {
  const prevTitle = dk.st ? (dk.st.title || '') : '';
  const prevReadable = dk.st ? (dk.st.readable || '') : '';
  const key = st.accountId && st.chatKey ? `${st.accountId}|${st.chatKey}` : '';
  if (dk.acc !== st.accountId) {
    dockHistRestore(); dockDraftFlush(); dockReset(); dk.acc = st.accountId; dk.draftKey = ''; dk.lastInput = 0;
  }
  dk.st = st;
  if (key === dk.draftKey) {
    if (!key) {
      const lostChat = (st.readable === 'nochat' || st.readable === 'qr') && (dk.histIdx >= 0 || prevReadable !== st.readable);
      const changedEmptyChat = !!(prevTitle && st.title && prevTitle !== st.title);
      if (lostChat || changedEmptyChat) {
        dockAbortRun();
        dockHistRestore();
        Object.assign(dk, { text: '', out: '', plain: false, src: '', edited: false, fixed: false, suggest: '', suggestWarn: [], warn: [], warnAck: false, forTitle: null, ai: false, msg: '', bad: false, detail: '' });
        dk.redraw = true;
      }
    }
    return;
  }
  dockHistRestore();
  const old = dk.draftKey;
  if (!key) {
    // 打开了还没有消息的对话（认不出是哪个）：上一个对话的写下来，回复框清空；这里写的等认出对话再存
    dockDraftFlush();
    dk.draftKey = '';
    dockLoadDraft(null, st.title);
    return;
  }
  if (!old) {
    dk.draftKey = key;
    if (dk.text.trim() || dk.out.trim()) dockCarry(st.draft);
    else dockLoadDraft(st.draft, st.title);
    return;
  }
  // 换对话后网页号要过一会儿才读到：刚点开新对话就打的字归到新对话，上一个对话留打字之前的那份
  if (dockTypingNow() && !(st.draft && ((st.draft.text || '').trim() || (st.draft.out || '').trim()))) {
    clearTimeout(dk.draftTimer);
    dk.draftTimer = null;
    const base = dk.typingBase || {};
    const bt = base.text || '';
    // 上一个对话留打字之前的那份；那时是空的就不动它（不删 300ms 前已经存好的）
    if (bt.trim() || (base.out || '').trim()) dockDraftSend(old, base);
    dk.draftUsed = '';
    // 新对话只拿这一阵打的字：接在上一个对话的原文后面打的，前面那段留给上一个对话
    if (bt && dk.text.startsWith(bt)) dk.text = dk.text.slice(bt.length).replace(/^\s+/, '');
    if (dk.out === (base.out || '')) Object.assign(dk, { out: '', plain: false, src: '', edited: false, fixed: false, warn: [], warnAck: false, suggest: '', suggestWarn: [], forTitle: null, ai: false });
    dk.draftKey = key;
    dk.draftSent = '';
    dk.redraw = true;
    dockDraftQueue();
    return;
  }
  dockDraftFlush();
  dk.draftKey = key;
  dockLoadDraft(st.draft, st.title);
}
window.addEventListener('beforeunload', () => { dockHistRestore(); dockDraftFlush(); });
function dockResetSession() {
  pressDrop('dock');
  clearTimeout(dk.draftTimer);
  dk.draftTimer = null;
  dockAbortRun();
  dockHistClear();
  dockReset();
  dk.st = null;
  dk.acc = null;
  dk.draftKey = '';
  dk.draftSent = '';
  dk.draftUsed = '';
  dk.typingBase = null;
  dk.lastInput = 0;
  dk.redraw = true;
  if (dockVisible()) dockRender(true);
  else {
    const host = $panel && $panel.querySelector('.dk-host');
    if (host) host.replaceChildren();
  }
}
if (window.wa && window.wa.onDockClear) window.wa.onDockClear(dockResetSession);

function dockReset() {
  dockAbortRun();
  dockHistExit();
  Object.assign(dk, { text: '', out: '', plain: false, src: '', edited: false, fixed: false, suggest: '', suggestWarn: [], forTitle: null, warn: [], warnAck: false, msg: '', bad: false, unread: 0, seenTitle: null, pill: false, info: null, ai: false });
  dk.seen.clear();
}

// 同一个对话、用户不在最底下，最后一条换成了以前没有的消息 = 来了新消息。
// 翻译中 → 译文、补回旧译文、上面的消息被挤掉，最后一条都不变；撤回最新一条，最后一条变成以前就有的，都不算
function dockHasNew(prev, st) {
  if (dk.stick || !prev || !st || !dockVisible()) return false;
  // dk.stick 可能过期（窗口拉高后不用滚了、滚回底的那一下被当成程序滚的）：再看一眼列表现在是不是在底下
  const l = $panel.querySelector('.dk-host .dk-list');
  if (!l || l.scrollHeight - l.scrollTop - l.clientHeight <= 24) { dk.stick = true; return false; }
  if (prev.accountId !== st.accountId || prev.title !== st.title || !prev.items.length || !st.items.length) return false;
  const last = st.items[st.items.length - 1].h;
  return !prev.items.some((it) => it.h === last);
}

function dockSay(msg, bad = false, detail = '') { dk.msg = msg; dk.bad = bad; dk.detail = detail || ''; dockRender(true); }

// 来财太忙、等着重试：转圈的按钮显示还要等几秒，等完回到「翻译中」
let dkWaitTimer = 0;
function dockBusyText() {
  const left = dk.waitUntil ? Math.ceil((dk.waitUntil - Date.now()) / 1000) : 0;
  return left > 0 ? `${left} 秒后重试… 取消` : '翻译中… 取消';
}
function dockWait(ms) {
  dk.waitUntil = ms > 0 && dk.busy ? Date.now() + ms : 0;
  clearInterval(dkWaitTimer);
  const paint = () => {
    const b = document.querySelector('.dk-cancel');
    if (b) b.textContent = dockBusyText();
    if (!dk.waitUntil || Date.now() >= dk.waitUntil) clearInterval(dkWaitTimer);
  };
  if (dk.waitUntil) dkWaitTimer = setInterval(paint, 250);
  paint();
}
if (window.wa.onTrWait) window.wa.onTrWait((w) => { if (w && w.lane === 'dock') dockWait(Number(w.ms) || 0); });

// 比手上的旧（主进程先算的）：不要。invoke 的回复可能比之后推来的状态晚到，见 translate-ipc.js 的 floatSeq
const dockStale = (st) => !!(st && dk.st && st.seq < dk.st.seq);
function dockOnState(st) {
  if (dockStale(st)) return;
  const prevAcc = dk.st ? dk.st.accountId : '';
  const prevChat = dk.st ? (dk.st.chatKey || dk.st.title || '') : '';
  const nextAcc = st ? st.accountId : '';
  const nextChat = st ? (st.chatKey || st.title || '') : '';
  const accChanged = !!(prevAcc && nextAcc && prevAcc !== nextAcc);
  const chatChanged = !!(prevAcc && nextAcc && prevAcc === nextAcc && prevChat && nextChat && prevChat !== nextChat);
  if ((accChanged || chatChanged) && typeof crm !== 'undefined' && crm.card && typeof crm.card.onChatSwitching === 'function') {
    const curCrm = crm.st;
    // 主进程 crm:state（按 seq 下发）可能先于 dock:state 到达：
    // 1) 切账号时 crm.st 已切到 nextAcc 则不再误锁 loading；
    // 2) 同账号切聊时 crm.st 已是对得上新标题的 ready 态也不误锁；
    // 3) 触发瞬时 switching 后主动调用 crmSyncAfterSwitch() 拉取主进程最新权威态兜底解开。
    const alreadyOnAcc = accChanged && !!(curCrm && curCrm.accountId === nextAcc);
    const prevDockTitle = dk.st ? (dk.st.title || '') : '';
    const nextTitle = (st && st.title) || '';
    const nextDigits = (() => { const d = String(nextTitle).replace(/\D/g, ''); return d.length >= 7 && d.length <= 15 ? d : ''; })();
    const titleMatchesCrm = !!(curCrm && nextTitle && (curCrm.title === nextTitle || (!curCrm.title && curCrm.peer && nextDigits && nextDigits === curCrm.peer)));
    const phaseAligned = !!(curCrm && (curCrm.phase === 'ready' || curCrm.phase === 'error' || curCrm.phase === 'loading'));
    const alreadyOnChat = chatChanged && !!(curCrm && curCrm.accountId === nextAcc && titleMatchesCrm && prevDockTitle !== nextTitle && phaseAligned);
    if (alreadyOnAcc || alreadyOnChat) {
      if (typeof crm.card.clearSwitching === 'function') crm.card.clearSwitching();
    } else {
      crm.card.onChatSwitching({ accountId: nextAcc, chatKey: nextChat, title: nextTitle });
      if (typeof crmSyncAfterSwitch === 'function') crmSyncAfterSwitch();
    }
  }
  const fresh = dockHasNew(dk.st, st); // 和上一次的状态比（换号时 dockAdopt 会清掉）
  dockAdopt(st);
  arAdopt(st); // AI 回复页（ai-reply.js）：换了对话就换成那个对话存的几轮
  if (fresh) dk.pill = true;
  const before = dk.unread;
  dockCountUnread();
  if (dockVisible()) dockRender(false);
  if (arVisible()) arRender(false);
  if (before !== dk.unread && s) refreshPanelHead();
}
// 换了号、换了对话、读不到了：按着鼠标也马上换
const dockMoved = (st) => !st || !dk.st || ['accountId', 'chatKey', 'title', 'readable'].some((k) => (st[k] || '') !== (dk.st[k] || ''));
window.wa.onDock((st) => pressHold('dock', dockMoved(st), () => dockOnState(st)));
async function dockFetch() {
  try { const st = await window.wa.dockGet(); if (st && !dockStale(st)) { dockAdopt(st); arAdopt(st); dockCountUnread(); } } catch {}
  dockRender(true);
  if (arVisible()) arRender(true);
}

// ---- 发出 ----
// 语气按钮去掉了（shen 2026-10-28），固定用第一个“发出”模式（默认是“标准”：忠实翻译）
const outModeId = () => (((dk.st && dk.st.modes.out) || [])[0] || {}).id || '';
// 语言条的临时选择：换了对话就清掉（不带到别的客户那里，Fable 审计 2026-10-28）
function dockLt() {
  const title = dk.st ? dk.st.title : null;
  if (dk.lt.title !== title || dk.lt.acc !== dk.acc) dk.lt = { title, acc: dk.acc, src: '', tgt: '', swapped: false };
  return dk.lt;
}
// 目标语言是不是手动选的（读不到对话的号，手动选的记在号上）
const dockManual = (st) => st.targetSrc === 'manual' || (!st.canRemember && !!st.accountLang);
// 这一句实际翻成什么：{ source, target }
// source 只在手动选了原文语言时才发给模型（自动认出来的中文不发，记下的译文还能对上）
function dockLangs(text = dk.text) {
  const st = dk.st;
  const lt = dockLt();
  const p = { text, src: lt.src, manual: lt.tgt || (dockManual(st) ? st.target : ''), autoTarget: st.autoTarget || st.target };
  const r = ReplyLang.pick(p);
  return { source: lt.src, target: r.target, same: ReplyLang.noTr(p) };
}
// 纠错：AI 对照中文原文和上下文校对现在的译文
function dockFix() {
  if (dk.busy || !dk.st || !dk.out.trim()) return;
  if (!dk.text.trim()) return dockSay('先写原文，纠错要对照它', true);
  const { source, target, same } = dockLangs();
  if (same) return dockSay('对方写中文，没有译文可纠错');
  if (dk.plain && !dk.edited) return dockSay('先翻译，再纠错', true); // 译文框里是没翻的中文，换了语言后要先翻
  return dockRun({ req: { text: dk.text, fix: true, draft: dk.out, target, source, ctxAccount: dk.st.accountId }, insert: false, acc: dk.st.accountId, title: dk.st.title });
}
// insert=true：翻译完直接放进输入框（不发送）。对话在翻译期间换了就不放
// 同一句中文、同一种语言、同一个模式翻过的，主进程直接给记下的译文，不调模型；fresh=true（点“重新翻译”）才重新翻
async function dockTranslate(insert = false, fresh = false) {
  if (dk.busy || !dk.st) return;
  const text = dk.text.trim();
  if (!text) return dockSay('先写要发的话', true);
  const { source, target, same } = dockLangs();
  // 对方写中文：原文就是要发的话，不调模型，不记译文
  if (same) {
    dockHistPush(text);
    dockHistExit();
    Object.assign(dk, { out: dk.text, src: dk.text, plain: true, edited: false, fixed: false, suggest: '', suggestWarn: [], warn: [], warnAck: false, forTitle: dk.st.title, ai: false });
    if (!insert) return dockSay('对方写中文，不用翻');
    return dockInsert();
  }
  const modeId = outModeId();
  if (!modeId) return dockSay('没有「发出」方向的模式，去设置 › 翻译里加一个', true);
  dockHistPush(text);
  dockHistExit();
  const req = { text: dk.text, modeId, target, source, ctxAccount: dk.st.accountId, fresh };
  return dockRun({ req, insert, acc: dk.st.accountId, title: dk.st.title });
}
function dockWarnText(list, incoming = false) {
  if (!Array.isArray(list) || !list.length) return '';
  const contacts = list.filter((w) => typeof w === 'string' && w);
  return contacts.length ? `${incoming ? '注意：译文里有原文没有的内容：' : '原文没有：'}${contacts.slice(0, 3).join('、')}` : '';
}
function dockWarnSay() {
  return '译文里有原文没有的内容，先看一眼再点「放进输入框」';
}
async function dockRun(p) {
  const seq = ++dk.runSeq;
  p.key = dk.draftKey;
  dk.busy = true; dk.msg = ''; dockRender(true);
  let r;
  try { r = await window.wa.trRun(p.req); } catch { r = { error: '翻译失败' }; }
  if (seq !== dk.runSeq) return;
  dk.busy = false;
  dockWait(0);
  if (dockPrivacyLocked() || !dk.st || p.acc !== dk.st.accountId || p.key !== dk.draftKey) return dockRender(true); // 锁屏、换号、换对话了：作废（再翻一次直接用记下的译文）
  if (r.error) return dockSay(r.error, true, r.detail);
  if (p.req.fix && dk.edited) { dk.suggest = r.text; dk.suggestWarn = Array.isArray(r.warn) ? r.warn : []; return dockSay(''); } // 改过的不直接覆盖，给用户选
  dk.out = r.text; dk.src = p.req.text; dk.plain = false; dk.edited = false; dk.fixed = !!p.req.fix; dk.suggest = ''; dk.suggestWarn = []; dk.warn = r.warn || []; dk.warnAck = false; dk.forTitle = p.title;
  if (!p.req.fix) dk.ai = false; // 自己翻的不是 AI 写的了；纠错是在 AI 写的上面改，空位可能还在
  if (!p.insert) return dockSay(r.cached ? '这句以前翻过，直接用了记下的译文（没再调模型）。要换一版点「重新翻译」' : '');
  if (dk.warn.length) { dk.warnAck = true; return dockSay(dockWarnSay(dk.warn), true); }
  if (dockPrivacyLocked()) return;
  return dockInsert();
}
async function dockInsert() {
  if (!dk.out.trim()) return dockSay('还没有译文', true);
  const gap = dk.ai && dk.out.match(/【[^】\n]{1,20}】/); // AI 回复留的空位（价格、交期这类）还没填。自己写的【】不管
  if (gap) return dockSay(`还有空位没填：${gap[0]}`, true);
  if (dk.st && dk.forTitle !== null && dk.st.title !== dk.forTitle) return dockSay('译文是给另一个对话翻的，没有放。看一下再点', true);
  if (dk.warn.length && !dk.warnAck) { dk.warnAck = true; return dockSay(dockWarnSay(dk.warn), true); }
  dockHistPush(dk.text);
  dockHistExit();
  const key = dk.draftKey;
  await panelInsert(dk.out, dk.st ? { chatKey: dk.st.chatKey || '', title: dk.st.title || '' } : null);
  dk.msg = pn.msg; dk.bad = pn.bad; pn.msg = '';
  if (!dk.bad && dk.msg && key === dk.draftKey) { dk.draftUsed = JSON.stringify(dockDraftOf()); dockDraftFlush(); } // 放进去了：草稿用掉了
  dockRender(true);
}
// 放进输入框：有译文就放（改过的就放改过的）；原文改了又没手动改译文，先重新翻
function dockInsertKey() {
  // 上次是“对方写中文，没翻”，现在要翻了（手动选了别的语言）：不能把中文原样放进去
  const untranslated = dk.plain && !dk.edited && !dockLangs().same;
  if (dk.out.trim() && !untranslated && (dk.edited || dk.src === dk.text)) return dockInsert();
  return dockTranslate(true);
}
// ---- 界面 ----
// 语言条（照 shen 2026-10-28 的参考图）：左边原文语言「自动检测」，中间 ⇄ 对调，右边目标语言「自动选择」。
// 自动选择：中文翻成客户的语言（客户资料 > 从客户消息认出来的 > 英语），英文等别的语言翻成中文。
// 手动选的目标语言记在这个对话上（读不到对话时记在号上）；原文语言和 ⇄ 只管当前对话，不记
function dockLangBar() {
  const st = dk.st;
  const manual = dockManual(st);
  const lt = dockLt();
  const toCustomer = ReplyLang.pick({ text: '中', autoTarget: st.autoTarget || st.target }).target;
  const noTr = toCustomer === '中文';
  const autoTip = { detected: '从客户发来的消息认出来的', customer: `客户资料里「${st.targetFrom}」填的`, default: '认不出客户的语言，先用英语' };
  const srcLangs = ['中文', ...st.langs.filter((l) => l !== '中文')];
  const src = h('select', { class: 'dk-lang dk-bar-sel', 'aria-label': '原文是哪种语言', title: '自动检测：写中文就当中文，写别的就交给模型认（只管这个对话）', onchange: (e) => {
    lt.src = e.target.value === '__auto' ? '' : e.target.value;
    lt.swapped = false;
    dockRender(true);
  } }, h('option', { value: '__auto' }, '自动检测'), srcLangs.map((l) => h('option', { value: l }, l)));
  src.value = lt.src || '__auto';
  const setTarget = async (lang) => {
    lt.tgt = ''; lt.swapped = false;
    const next = await window.wa.dockLang(st.accountId, st.title, lang);
    if (next && !dockStale(next)) dockAdopt(next);
    dockRender(true);
  };
  const tgt = h('select', { class: 'dk-lang dk-bar-sel', 'aria-label': '翻成哪种语言',
    title: lt.tgt ? '按 ⇄ 对调出来的，只管这个对话；再按一次 ⇄ 回到原样' : manual ? '你手动选的语言，已记在这个对话上；选「自动选择」就恢复中英互译'
      : noTr ? '自动选择：对方用中文，写中文不翻，写外文翻成中文'
        : `自动选择：中文翻成${toCustomer}（${autoTip[st.targetSrc] || '客户的语言'}），英文等别的语言翻成中文`,
    onchange: (e) => setTarget(e.target.value === '__auto' ? '' : e.target.value) },
  h('option', { value: '__auto' }, '自动选择'), st.langs.map((l) => h('option', { value: l }, l)));
  tgt.value = lt.tgt || (manual ? st.target : '__auto');
  const swapBtn = h('button', { class: 'dk-swap', title: '原文语言和目标语言对调（有译文就把译文换到上面）', 'aria-label': '对调语言', disabled: dk.busy, onclick: async () => {
    // 只改当前对话的临时选择，不写进对话/号的记录；对调过再按一次就回到原样
    if (lt.swapped) Object.assign(lt, { src: '', tgt: '', swapped: false });
    else {
      const next = ReplyLang.swap({ text: dk.text, src: lt.src, manual: lt.tgt || (manual ? st.target : ''), autoTarget: st.autoTarget || st.target });
      Object.assign(lt, { src: next.src, tgt: next.manual, swapped: true });
    }
    if (dk.out.trim()) {
      Object.assign(dk, { text: dk.out, out: '', plain: false, src: '', edited: false, fixed: false, suggest: '', suggestWarn: [], warn: [], warnAck: false, forTitle: null });
      dockHistExit();
      dockDraftQueue();
    }
    dockRender(true);
  } }, icon('arrow-right-left', 18));
  swapBtn.setAttribute('aria-pressed', String(lt.swapped));
  return h('div', { class: 'dk-bar' }, src, swapBtn, tgt);
}

// 收到消息的译文：纠错（用仔细校对的提示词重翻这一条）、编辑（直接改，改过的保留，不会被自动覆盖）
function dockItemEdit(it) {
  const box = h('textarea', { class: 'dk-out', rows: '2', 'aria-label': '改译文' }, dk.editText);
  box.addEventListener('input', () => { dk.editText = box.value; });
  const save = async () => {
    const ok = await window.wa.dockEdit(dk.st.accountId, it.h, dk.editText);
    dk.editing = null;
    if (!ok) return dockSay('没有保存（这条正在翻译或已经不在了）', true);
    dockRender(true);
  };
  box.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
    if (e.key === 'Escape') { dk.editing = null; dockRender(true); }
  });
  requestAnimationFrame(() => { if (box.isConnected && document.activeElement !== box) { box.focus({ preventScroll: true }); box.selectionStart = box.selectionEnd = box.value.length; } });
  return h('div', { class: 'dk-edit' }, box,
    h('div', { class: 'dk-row' },
      h('button', { class: 'pn-btn primary', onclick: save }, '保存'),
      h('button', { class: 'pn-btn', onclick: () => { dk.editing = null; dockRender(true); } }, '取消'),
      h('span', { class: 'dk-dim' }, 'Enter 保存，Esc 取消')));
}
function dockSuggestBox(text, take, drop) {
  return h('div', { class: 'dk-suggest' },
    h('span', { class: 'dk-label' }, '纠错建议'),
    h('span', { class: 'dk-tr' }, text),
    h('span', { class: 'dk-row' }, h('button', { class: 'pn-btn primary', onclick: take }, '采用'), h('button', { class: 'pn-btn', onclick: drop }, '不用')));
}
// 重新打开对话时补回来的旧译文没有原文（磁盘上只存译文）：不能纠错，也没有原文可展开
function dockItemActs(it) {
  return h('span', { class: 'dk-acts-mini' },
    it.text ? h('button', { class: 'dk-link', title: '用更仔细的校对方式重新翻这一条（会替换现在的译文）', onclick: () => window.wa.dockItem(it.h, true) }, '纠错') : null,
    h('button', { class: 'dk-link', title: '直接改译文，改过的不会被自动覆盖', onclick: () => { dk.editing = it.h; dk.editText = it.tr; dockRender(true); } }, '编辑'));
}

// 像 WhatsApp 的收到消息气泡：原文、译文，时间（和“已纠错/已手动修改”）在右下角；纠错/编辑悬停或聚焦时才出现在右上角
function dockSpacer() { return h('span', { class: 'dk-spacer', 'aria-hidden': 'true' }); }
// 时间旁边是消息的时间（页面上读来的）。这条译文记着翻译情况时，时间可以点：弹出翻译时间、用时、模型（见 tr-info.js）
function dockMeta(it) {
  const time = TrInfo.openable(it)
    ? h('button', { class: `dk-time dk-time-btn${dk.info === it.h ? ' open' : ''}`, type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': String(dk.info === it.h), onclick: () => dockInfoToggle(it.h) }, it.t)
    : h('span', { class: 'dk-time' }, it.t || '');
  return h('span', { class: 'dk-meta' },
    it.edited ? h('span', { class: 'dk-edited' }, '已手动修改') : it.fixed ? h('span', { class: 'dk-fixed' }, '已纠错') : null,
    time);
}

// ---- 翻译详情（点时间弹出） ----
// 挂在 .dk-listbox 里（它不滚动，列表的滚动区裁不到它），按那条的气泡算位置：气泡上方 4px、右边和时间对齐，上面放不下就放下面。
// 列表每 2 秒重画一次（连 .dk-listbox 一起换）：每次重画后重新放一遍；列表滚动、窗口变化时跟着走
function dockInfoClose() {
  dk.info = null;
  dockInfoPlace();
}
function dockInfoToggle(h) {
  dk.infoFade = dk.info !== h;
  dk.info = dk.info === h ? null : h;
  dockInfoPlace();
}
function dockInfoPlace() {
  const box = $panel.querySelector('.dk-host .dk-listbox');
  const old = box ? box.querySelector('.dk-info') : null;
  const list = box ? box.querySelector('.dk-list') : null;
  const item = dk.info !== null && dk.st ? dk.st.items.find((x) => x.h === dk.info) : null;
  const row = list && item ? [...list.querySelectorAll('.dk-item[data-h]')].find((r) => r.dataset.h === dk.info) : null;
  const btn = row ? row.querySelector('.dk-time-btn') : null;
  // 那条不在了（换对话、翻译被挤出去）或不能点了（重翻中）：关
  if (dk.info !== null && (!box || !item || !btn || !TrInfo.openable(item))) dk.info = null;
  // 时间按钮的展开状态跟着 dk.info
  if (list) {
    for (const b of list.querySelectorAll('.dk-time-btn')) {
      const on = !!row && dk.info !== null && b === btn;
      b.classList.toggle('open', on);
      b.setAttribute('aria-expanded', String(on));
    }
  }
  if (dk.info === null) { if (old) old.remove(); return; }
  const lines = TrInfo.rows(item.via);
  const sig = JSON.stringify(lines);
  let pop = old;
  if (!pop || pop.dataset.sig !== sig) {
    if (old) old.remove();
    pop = h('div', { class: 'dk-info', role: 'dialog', 'aria-label': '翻译详情', 'data-sig': sig },
      h('dl', null, lines.flatMap(([k, v]) => [h('dt', null, k), h('dd', { class: k === '模型' ? null : 'num' }, v)])));
    if (dk.infoFade) fxPlay(pop, 'fx-fade');
    box.append(pop);
  }
  dk.infoFade = false;
  const lb = box.getBoundingClientRect();
  const lr = list.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  // 那条滚出看得见的范围：先藏起来，滚回来再出现
  pop.hidden = rr.bottom <= lr.top || rr.top >= lr.bottom;
  if (pop.hidden) return;
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  // 上方放得下就放上方，放不下放下方；两边都放不下（工作台矮）就放宽松的那边，超出列表一点没关系，但不出面板
  const above = rr.top - lb.top - 4 - ph;
  const below = rr.bottom - lb.top + 4;
  const spill = below + ph - lb.height; // 放下方时超出列表多少
  let top = above >= 0 || -above < spill ? above : below;
  const pr = $panel.getBoundingClientRect();
  top = Math.max(pr.top - lb.top + 4, Math.min(top, pr.bottom - lb.top - ph - 4));
  const left = Math.max(8, Math.min(br.right - lb.left - pw, lb.width - 8 - pw));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}
let dkInfoFrame = 0;
function dockInfoSoon() {
  if (dk.info === null || dkInfoFrame) return;
  dkInfoFrame = requestAnimationFrame(() => { dkInfoFrame = 0; dockInfoPlace(); });
}
// 展开、收起原文会让气泡变高变矮（过渡 250ms）：这段时间每帧跟一下
function dockInfoFollow(ms = 320) {
  if (dk.info === null) return;
  const until = performance.now() + ms;
  const tick = () => { dockInfoPlace(); if (dk.info !== null && performance.now() < until) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
// 点框外、按 Esc 关（点时间按钮的由按钮自己切换）；Esc 关掉后焦点回到那个时间上
document.addEventListener('pointerdown', (e) => {
  if (dk.info === null || (e.target.closest && e.target.closest('.dk-info, .dk-time-btn'))) return;
  dockInfoClose();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || dk.info === null) return;
  if (e.target.closest && e.target.closest('.dk-edit')) return; // 改译文时按 Esc 是取消修改，不顺带关框
  const row = [...document.querySelectorAll('.dk-item[data-h]')].find((r) => r.dataset.h === dk.info);
  const btn = row ? row.querySelector('.dk-time-btn') : null;
  dockInfoClose();
  if (btn && btn.isConnected) btn.focus({ preventScroll: true });
});
window.addEventListener('resize', dockInfoSoon);

// 有译文时原文默认完全隐藏，折叠箭头放在中文译文左边：点箭头在译文上面展开原文，再点收起（shen 2026-10-27）。
// 没译文就直接显示原文。原地切换 class，不重画列表：高度平滑过渡，被点的这条上沿不动，列表不跳
// 返回 { box, btn }：box 是原文（放在译文上面），btn 是箭头（放在译文左边）。
// 语音：箭头换成语音图标，点它展开识别出的原文（shen 2026-10-29）；voice 是悬停提示「语音 0:23」
function dockOrig(key, text, hasTr, voice = '') {
  if (!hasTr) return { box: h('span', { class: 'dk-orig' }, text), btn: null };
  const btn = voice ? h('button', { class: 'dk-fold-btn dk-voice-btn' }, icon('audio-lines', 14)) : h('button', { class: 'dk-fold-btn' });
  const body = h('span', { class: 'dk-orig dk-fold-text' }, text);
  const box = h('span', { class: 'dk-fold' }, body);
  const set = (o) => {
    box.classList.toggle('open', o);
    box.setAttribute('aria-hidden', String(!o));
    btn.setAttribute('aria-expanded', String(o));
    const what = voice ? '识别的原文' : '原文';
    btn.setAttribute('aria-label', `${o ? '收起' : '展开'}${what}`);
    btn.title = voice ? `${voice}，点击${o ? '收起' : '展开'}${what}` : `${o ? '收起' : '展开'}${what}`;
  };
  btn.addEventListener('click', () => {
    const o = !dk.openOrig.has(key);
    if (o) dk.openOrig.add(key); else dk.openOrig.delete(key);
    dockHoldScroll(box);
    set(o);
    dockInfoFollow();
  });
  set(dk.openOrig.has(key));
  return { box, btn };
}
// 展开/收起的那一下先关掉浏览器的滚动锚定：不然它可能拿这条下面的译文当锚点，把整列往上推
function dockHoldScroll(el) {
  const list = el.closest('.dk-list');
  if (!list) return;
  list.style.overflowAnchor = 'none';
  clearTimeout(list._foldT);
  list._foldT = setTimeout(() => { list.style.overflowAnchor = ''; }, 400);
}

// 没自动翻的那条上的按钮：语音还没转文字的是「转文字」
function dockManualLabel(it) {
  if (typeof it.voice === 'number' && !it.text) return it.note === 'long' ? '转文字（太长，只转前 5 分钟）' : '转文字';
  return it.note === 'long' ? '翻译（太长，不自动翻）' : '翻译';
}
// 客户发来的语音：左边一个语音图标（悬停看「语音 0:23」，网页号还不知道时长时是「语音」），右边是译文或按钮
const dockVoiceLen = (s) => { const n = Math.max(0, Math.round(Number(s) || 0)); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; };
const dockVoiceName = (it) => (typeof it.voice !== 'number' ? '' : it.voice > 0 ? `语音 ${dockVoiceLen(it.voice)}` : '语音');
function dockVoiceTag(it) {
  const name = dockVoiceName(it);
  return name ? h('span', { class: 'dk-voice', title: name, role: 'img', 'aria-label': name }, icon('audio-lines', 14)) : null;
}

function dockItemRow(it, last) {
  const cls = `dk-item${last ? ' last' : ''}`;
  if (dk.editing === it.h && it.state === 'done') {
    return h('div', { class: `${cls} wide foot`, 'data-h': it.h }, dockVoiceTag(it), it.text ? h('span', { class: 'dk-orig' }, it.text) : null, fx('dk-edit', it.h, dockItemEdit(it), 'fx-fade'), dockMeta(it));
  }
  const warnText = dockWarnText(it.warn, true);
  const warn = warnText ? h('span', { class: 'tr-warn' }, warnText) : null;
  const foot = !!(warn || (it.state === 'done' && it.suggest));
  const sp = foot ? null : dockSpacer();
  // 译文出来（翻译中 → 完成）淡入；纠错建议出现时淡入
  const trFx = fxChanged(`dk-tr:${it.h}`, it.state === 'done' ? `done|${it.tr}` : it.state, false);
  const orig = it.text ? dockOrig(it.h, it.text, it.state === 'done' && !!it.tr, dockVoiceName(it)) : { box: null, btn: null };
  const trText = trFx ? fxPlay(h('span', { class: 'dk-tr' }, it.tr, sp), 'fx-fade') : h('span', { class: 'dk-tr' }, it.tr, sp);
  const tr = it.state === 'done' ? [orig.btn ? h('span', { class: 'dk-trline' }, orig.btn, trText) : trText, dockItemActs(it),
    it.suggest ? fx(`dk-sg:${it.h}`, it.suggest, dockSuggestBox(it.suggest, () => window.wa.dockSuggest(dk.st.accountId, it.h, true), () => window.wa.dockSuggest(dk.st.accountId, it.h, false))) : null]
    : it.state === 'skip' ? h('span', { class: 'dk-tr' }, it.text, sp) // 时间、数字、表情这类不用翻：原文当译文显示
    : it.state === 'queued' || it.state === 'running' ? h('span', { class: 'dk-tr dk-dim' }, it.busy || (typeof it.voice === 'number' && !it.text ? '转文字中…' : '翻译中…'), sp)
      // 语音听出是没装的语言：按钮是「下载××」，点了就下，下完接着转
      : it.state === 'error' ? h('span', { class: 'dk-tr bad', title: it.code || null }, it.err, ' ',
        h('button', { class: 'dk-link', onclick: () => window.wa.dockItem(it.h) }, it.btn || '重试'), sp)
        : h('span', null, h('button', { class: 'dk-link', onclick: () => window.wa.dockItem(it.h) }, dockManualLabel(it)), sp);
  // 语音还没有译文（等着转、转文字中、报错、不用翻）：图标放在这一行左边
  const voiceLine = typeof it.voice === 'number' && !orig.btn;
  return h('div', { class: `${cls}${foot ? ' foot' : ''}`, 'data-h': it.h },
    it.state === 'skip' ? null : orig.box,
    // 译文一行（done 时 tr 是 [译文, 纠错/编辑, 建议]）：图标只放在第一项左边
    !voiceLine ? tr : Array.isArray(tr) ? [h('span', { class: 'dk-trline' }, dockVoiceTag(it), tr[0]), ...tr.slice(1)] : h('span', { class: 'dk-trline' }, dockVoiceTag(it), tr),
    warn,
    dockMeta(it));
}

// 「新消息」浮在消息列表底部正中，不占列表的高度（不影响滚动位置）。box 是包着列表的 .dk-listbox
function dockPillSync(box) {
  if (!box) return;
  const old = box.querySelector('.dk-newpill');
  const play = fxChanged('dk-pill', dk.pill, false);
  if (!dk.pill) { if (old) old.remove(); return; }
  if (old) return;
  const pill = h('button', { class: 'dk-newpill', onclick: () => {
    const list = box.querySelector('.dk-list');
    dk.pill = false; dk.stick = true;
    if (list) { list.scrollTop = list.scrollHeight; list._setTop = list.scrollTop; }
    dockPillSync(box);
  } }, icon('chevron-down', 14), '新消息');
  box.append(play ? fxPlay(pill, 'fx-fade') : pill);
}

// 自动翻译暂停的提示：消息列表底部和“译文在消息下面”时的两个框上面都用
function dockPausedHint() {
  const st = dk.st;
  if (st.paused === 'day') return h('p', { class: 'hint dk-hint' }, `今天已经自动翻了 ${st.today} 条（上限 ${st.dailyCap}），自动翻译暂停到明天；可以手动点「翻译」。`);
  if (st.paused === 'minute') return h('p', { class: 'hint dk-hint' }, '一分钟内消息太多，暂时只翻前 20 条，其余可以手动点。');
  return null;
}

function dockIncoming() {
  const st = dk.st;
  // 译文显示在聊天里消息下面（设置 › 翻译）：不列消息，翻译页只有回复的两个框（shen 2026-11-02）
  // 扫码和认不出消息照样提示：气泡里没有译文时，用户在这里能看到原因
  if (st.inline) {
    if (st.readable === 'qr') return h('p', { class: 'hint dk-hint' }, '扫码登录后可用。');
    if (st.readable === 'unreadable') return h('p', { class: 'hint dk-hint bad' }, '打开的聊天里认不出消息（可能是 WhatsApp 改版了）。');
    return dockPausedHint();
  }
  const list = h('div', { class: 'dk-list' });
  const box = h('div', { class: 'dk-listbox' }, list);
  // 只看用户滚到了哪：内容自己变高（字体加载、展开原文）不会触发 scroll，不会把“在底下”误判成“在中间”
  // 程序自己设的滚动（恢复位置）也会触发 scroll：滚动距离没变就不算用户滚的
  list.addEventListener('scroll', () => {
    if (!list.isConnected) return;
    if (list.scrollTop === list._setTop) { list._setTop = null; return; } // 程序设一次只发一次 scroll，只吞这一次
    dk.stick = list.scrollHeight - list.scrollTop - list.clientHeight <= 24;
    if (dk.stick && dk.pill) { dk.pill = false; dockPillSync(box); }
  }, { passive: true });
  list.addEventListener('scroll', dockInfoSoon, { passive: true });
  if (!dk.editing) fxLast.delete('dk-edit'); // 下次点“编辑”还放淡入
  const add = (...x) => list.append(...kids(x));
  // 列表区空着时的一句话：和别的页面的空状态一个写法（.empty-line），和上面客户名那一行左对齐
  const hint = (t, bad) => h('p', { class: `empty-line dk-hint${bad ? ' bad' : ''}` }, t);
  if (st.readable === 'qr') add(hint('扫码登录后可用。'));
  else if (st.readable === 'nochat') add(hint('先在左边点开一个聊天。'));
  else if (st.readable === 'loading') add(hint('正在读当前对话…'));
  else if (st.readable === 'unreadable') add(hint('打开的聊天里认不出消息（可能是 WhatsApp 改版了）。', true));
  else if (!st.items.length) add(hint('这个对话最近没有收到文字消息。'));
  else st.items.forEach((it, i) => {
    const last = i === st.items.length - 1;
    const row = dockItemRow(it, last);
    // 同一个对话里来了新消息：最后一条从下面浮上来（刚打开或换对话时不放）
    if (last) fx(`dk-last:${st.accountId}|${st.title || ''}`, it.h, row, 'fx-in', false);
    add(row);
  });
  add(dockPausedHint());
  dockPillSync(box);
  return box;
}

// 重画时保持滚动位置（翻译中、点纠错/编辑都不跳）。
// 记下屏幕上第一条看得见的消息离列表顶部多远，重画后把同一条放回原处：上面的消息变高变矮（翻译中 → 译文）也不会把它挤走。
// 原来就在最底下（或换了对话、第一次画）就滚到底，新消息照样跟上。
// 必须在新列表放进页面后马上调（不等下一帧）：两次重画挨得近时，等下一帧会读到还没恢复的 0，列表就被打回顶部。
function dockScrollMark() {
  const st = dk.st;
  const key = st ? `${st.accountId}|${st.title || ''}` : '';
  const prev = $panel.querySelector('.dk-host .dk-list');
  const same = dk.listKey === key;
  dk.listKey = key;
  if (!same || !prev || !prev.isConnected) dk.stick = true;
  if (dk.stick) { dk.pill = false; return { bottom: true }; }
  // 用 offsetTop（列表是 position: relative）：不受淡入、上浮这些动画的位移影响
  const top = prev.scrollTop;
  const row = [...prev.querySelectorAll('.dk-item[data-h]')].find((r) => r.offsetTop + r.offsetHeight > top + 1);
  return { bottom: false, h: row ? row.dataset.h : '', off: row ? row.offsetTop - top : 0, scrollTop: top };
}
function dockScrollRestore(mark) {
  const list = $panel.querySelector('.dk-host .dk-list');
  if (!list || !mark) return;
  const row = !mark.bottom && mark.h ? [...list.querySelectorAll('.dk-item[data-h]')].find((r) => r.dataset.h === mark.h) : null;
  if (mark.bottom) list.scrollTop = list.scrollHeight;
  else if (row) list.scrollTop = row.offsetTop - mark.off;
  else list.scrollTop = mark.scrollTop; // 那条已经不在了：退回原来的滚动距离
  list._setTop = list.scrollTop;
}

// 自动翻译开关（和收到用的模式，有两个以上才显示）放在「回复」那一行右边；页签那一行只放页签（2026-12-13）
function dockTabTools() {
  const box = h('span', { class: 'wb-tools' });
  const st = dk.st;
  if (!st || !st.hasProvider || !st.accountId) return box;
  const sw = h('input', { type: 'checkbox', class: 'dk-switch', role: 'switch', 'aria-label': '自动翻译收到的消息', checked: st.auto,
    onchange: async (e) => {
      await window.wa.dockAuto(e.target.checked);
    } });
  const inModes = st.modes.in;
  const inSel = inModes.length > 1 ? h('select', { class: 'dk-mini', 'aria-label': '收到用的模式', title: '翻收到的消息用哪个模式', onchange: (e) => window.wa.dockInMode(e.target.value) }, inModes.map((m) => h('option', { value: m.id }, m.name))) : null;
  if (inSel) inSel.value = st.inModeId;
  box.append(...kids(inSel, h('label', { class: 'dk-auto', title: '自动翻译这个号当前对话里新收到的消息' }, '自动翻译', sw)));
  return box;
}
// 状态变了就换「回复」那一行右边的开关；焦点正在开关或下拉上时只改状态，不换元素（不然键盘焦点会丢）
function dockSyncTabTools() {
  const old = $panel.querySelector('.dk-head .wb-tools');
  if (!old) return;
  if (old.contains(document.activeElement) && dk.st) {
    const sw = old.querySelector('.dk-switch');
    if (sw) sw.checked = !!dk.st.auto;
    const sel = old.querySelector('.dk-mini');
    if (sel) sel.value = dk.st.inModeId;
    return;
  }
  old.replaceWith(dockTabTools());
}

// 一层白框（细线、14 圆角），复制图标在框内左下角（shen 2026-10-26 去掉朗读；2026-12-13 去掉里面那层灰底和按键提示）
// status：右下角放的元素（译文框用来放“已手动修改”这类状态）
function dockField(box, getText, status) {
  const copyBtn = h('button', { class: 'dk-tool', title: '复制', 'aria-label': '复制', onclick: async () => {
    const text = getText();
    if (!text) return;
    if (await window.wa.panelCopy(text)) copyFlash(copyBtn);
  } }, icon('copy', 18));
  // 框里没有字时不显示复制（位置留着，右边的状态不跳）。程序改的字都会整块重画，重画时在这里重新算
  const sync = () => { copyBtn.style.visibility = getText() ? '' : 'hidden'; };
  box.addEventListener('input', sync);
  sync();
  return h('div', { class: 'dk-card' }, box, h('div', { class: 'dk-tools' }, copyBtn, status || null));
}

// 这一块任何时候只有一个主按钮：没有译文时是「翻译」（翻译中是它变成的「翻译中… 取消」），
// 有译文以后是「放进输入框」；没有译文时「放进输入框」不能点。译文框被删空了也跟着换。
// 纠错建议等着选时，主按钮是建议里的「采用」，「放进输入框」变成普通按钮（照样能点）；采用、不用都会整块重画
function dockActsSync(root) {
  const has = !!dk.out.trim();
  const ins = root.querySelector('.dk-insert');
  if (ins) { ins.disabled = dk.busy || !has; ins.classList.toggle('primary', has && !dk.suggest); }
  const go = root.querySelector('.dk-go');
  if (!go) return;
  go.classList.toggle('primary', !has);
  // 原文是空的，点「翻译」没有东西可翻：灰着，写了字就亮；翻译中它是「取消」，一直能点
  if (!go.classList.contains('dk-cancel')) go.disabled = !dk.text.trim();
}

function dockCompose() {
  const st = dk.st;
  const input = h('textarea', { class: 'dk-in', maxlength: '4000', rows: '3', 'aria-label': '要回的话（中文翻成客户的语言，英文翻成中文）', 'aria-description': '回车翻译，Shift + 回车换行' }, dk.text);
  const dockHistLeaveForEdit = () => { dockTyped(); dockHistExit(); };
  input.addEventListener('input', () => { dockHistLeaveForEdit(); dk.text = input.value; dockActsSync(compose); dockDraftQueue(); });
  input.addEventListener('paste', dockHistLeaveForEdit);
  input.addEventListener('cut', dockHistLeaveForEdit);
  input.addEventListener('focus', dockFocused);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 输入法选字时的按键不算
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { dockHistKey(e, input); return; }
    if (e.key !== 'Enter') return;
    if (e.shiftKey) return; // 换行
    e.preventDefault();
    if (dk.out && dk.edited) return dockSay('译文手动改过，不会自动覆盖。要按新内容翻，点「重新翻译」', true);
    dockTranslate(dockLangs().same); // 对方写中文：不用翻，回车直接放进输入框
  });
  const out = h('textarea', { class: 'dk-out', rows: '3', 'aria-label': '译文（可以直接改）' }, dk.out);
  out.addEventListener('focus', dockFocused);
  const warnText = dockWarnText(dk.warn, false);
  const warnBox = warnText ? h('div', { class: 'tr-warn' }, warnText) : null;
  const acts = h('div', { class: 'dk-acts' },
    h('button', { class: 'btn dk-insert', title: '放进当前聊天框（会占用剪贴板），不会发送，发送自己按', onclick: dockInsertKey }, '放进输入框'));
  out.addEventListener('input', () => {
    dockTyped();
    dockHistExit();
    dk.out = out.value;
    dk.warnAck = false; // 改了译文：提醒重新生效，下次点「放进输入框」先提醒
    dockDraftQueue();
    if (!dk.edited) { dk.edited = true; editedTag.hidden = false; status.querySelectorAll('.dk-fixed, .dk-dim').forEach((x) => x.remove()); }
    dockActsSync(compose);
  });
  const stale = dk.out && !dk.edited && dk.src !== dk.text;
  // 译文的状态放在译文框右下角（像收到消息气泡那样），上面那行只留语言、模型和两个按钮，窄的时候不会把字挤成两行（shen 2026-10-27）
  const editedTag = h('span', { class: 'dk-edited', hidden: !dk.edited }, '已手动修改');
  const status = h('span', { class: 'dk-status' }, editedTag,
    dk.fixed && !dk.edited ? h('span', { class: 'dk-fixed' }, '已纠错') : null,
    stale ? h('span', { class: 'dk-dim' }, '原文改过了') : null);
  const compose = h('div', { class: 'dk-compose' },
    h('div', { class: 'dk-head' }, h('span', { class: 'dk-label' }, '回复'), dockTabTools()),
    dockField(input, () => input.value),
    h('div', { class: 'dk-outhead' },
      dockLangBar(),
      dk.busy ? h('button', { class: 'dk-btn dk-go dk-cancel', onclick: () => window.wa.trCancel() }, dockBusyText())
        : h('span', { class: 'dk-row' },
          dk.out ? h('button', { class: 'dk-btn', disabled: dk.busy, title: 'AI 对照原文和聊天上下文校对下面的译文（改过的只给建议）', onclick: dockFix }, '纠错') : null,
          h('button', { class: 'dk-btn dk-go', disabled: dk.busy, title: dk.out ? '按现在的原文重新调模型翻一版，会替换下面的译文和记下的译文' : '翻译（这句以前翻过就直接用记下的）', onclick: () => dockTranslate(false, !!dk.out && dk.src === dk.text) }, dk.out ? '重新翻译' : '翻译'))),
    dockField(out, () => out.value, status),
    dk.suggest ? dockSuggestBox(dk.suggest, () => {
      dk.out = dk.suggest;
      dk.warn = Array.isArray(dk.suggestWarn) ? dk.suggestWarn.slice() : [];
      dk.suggest = ''; dk.suggestWarn = []; dk.edited = false; dk.fixed = true; dk.warnAck = false; dockRender(true);
    }, () => { dk.suggest = ''; dk.suggestWarn = []; dockRender(true); }) : null,
    warnBox,
    acts);
  dockActsSync(compose);
  return compose;
}

// 换掉 root 下面的几块，留着的（正在写的回复、正在改的译文）不拿出来再放回去：拿出来焦点就丢了（打着字、开关上的焦点都会掉）
function dockKeepChildren(root, want) {
  for (const c of [...root.children]) if (!want.includes(c)) c.remove();
  let ref = null;
  for (let i = want.length - 1; i >= 0; i--) {
    const el = want[i];
    if (el.parentNode !== root || el.nextSibling !== ref) root.insertBefore(el, ref);
    ref = el;
  }
}

// force=false：只刷新状态条和消息列表，正在写的回复不动
function dockRender(force = false) {
  if (!dockVisible()) return;
  // 键盘焦点在某个时间按钮上：列表重画后按钮是新的，焦点放回去
  const at = document.activeElement;
  const focusH = at && at.classList && at.classList.contains('dk-time-btn') && at.closest('.dk-item') ? at.closest('.dk-item').dataset.h : '';
  dockRenderBody(force);
  dockInfoPlace(); // 列表重画过了：翻译详情放回那条气泡旁边（没有消息列表的状态会把它关掉）
  if (focusH && !(document.activeElement && document.activeElement.classList.contains('dk-time-btn'))) {
    const row = [...$panel.querySelectorAll('.dk-item[data-h]')].find((r) => r.dataset.h === focusH);
    const btn = row && row.querySelector('.dk-time-btn');
    if (btn) btn.focus({ preventScroll: true });
  }
}
const LIST_STALE_MS = 15000;
function dockListSelected() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const box = $panel.querySelector('.dk-listbox');
  return !!box && (box.contains(sel.anchorNode) || box.contains(sel.focusNode));
}
document.addEventListener('selectionchange', () => { if (dk.listStale && !dockListSelected()) dockRender(false); });
function dockRenderBody(force) {
  dockSyncTabTools();
  const host = $panel.querySelector('.dk-host');
  if (!host) return;
  if (!dk.st || dk.st.accountId !== s.activeId) { if (!dk.fetching) { dk.fetching = true; dockFetch().finally(() => { dk.fetching = false; }); } if (!dk.st) { host.replaceChildren(h('div', { class: 'hint dk-hint' }, '加载中…')); return; } }
  const st = dk.st;
  if (!st.accountId) { host.replaceChildren(h('p', { class: 'hint dk-hint' }, '先添加一个 WhatsApp 账号。')); return; }
  // 账号出了问题（代理不通、退出登录等）：读不到对话，工作台只留一句，不显示「正在读当前对话…」和回复框
  const acc = s.accounts.find((a) => a.id === s.activeId);
  if (acc && acc.problem) { host.replaceChildren(h('p', { class: 'hint dk-hint' }, '账号连上后可用。')); return; }
  const root = host.querySelector('.dk');
  // 用户在消息列表里选着字（要复制译文）：列表重画会把选区弄没，这次先不画，选区没了（selectionchange）再补画；
  // 选着不放超过 LIST_STALE_MS 也画一次，免得新消息一直不出来
  if (root && !force && !dk.redraw && dockListSelected()) {
    if (!dk.listStale) dk.listStale = Date.now();
    if (Date.now() - dk.listStale < LIST_STALE_MS) return;
  }
  dk.listStale = 0;
  const msg = dk.msg ? fx('dk-msg', dk.msg, h('div', { class: `pn-msg dk-msg${dk.bad ? ' bad' : ''}` }, dk.msg, dk.bad ? rawDetail(dk.detail) : null)) : null;
  const typing = root && root.contains(document.activeElement) && ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
  const mark = dockScrollMark();
  dockDraftQueue(false); // 翻译、纠错、对调这些改了草稿的，重画时一起存（没变就不发）
  const redraw = dk.redraw;
  dk.redraw = false;
  if (root && !force && !redraw && typing) {
    // 正在写或在选：只换上面几块
    const keep = root.querySelector('.dk-compose');
    const list = dk.editing ? root.querySelector('.dk-listbox') : null; // 正在改译文：消息列表先不动
    dockPillSync(list);
    root.classList.toggle('dk-inline', !!st.inline);
    dockKeepChildren(root, kids(list || dockIncoming(), msg, keep));
    dockScrollRestore(mark);
    return;
  }
  const el = h('div', { class: st.inline ? 'dk dk-inline' : 'dk' }, ...kids(dockIncoming(), msg, dockCompose()));
  const focusIn = root && document.activeElement && document.activeElement.classList.contains('dk-in');
  // 焦点在「回复」那一行的自动翻译开关或模式下拉上：换成新的以后焦点放回同一个（键盘用户不丢位置）
  const tool = root && document.activeElement && document.activeElement.closest('.dk-head .wb-tools') ? ['dk-switch', 'dk-mini'].find((c) => document.activeElement.classList.contains(c)) : '';
  host.replaceChildren(el);
  dockScrollRestore(mark);
  if (focusIn) { const box = el.querySelector('.dk-in'); box.focus(); const pos = dk.histIdx >= 0 ? 0 : box.value.length; box.selectionStart = box.selectionEnd = pos; }
  const toolEl = tool && el.querySelector(`.dk-head .${tool}`);
  if (toolEl) toolEl.focus({ preventScroll: true });
}
