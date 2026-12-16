// 「待回复」网页号首屏唯一同名轻点秒切（C5 / #36；shen 2026-12-15 事项 757 C5 授权）。
//
// 窄口子边界：
//   - 只由 main.js 注入给两个 createUnrepliedOpener（「待回复」的 unrepliedOpener、侧栏「搜索」的 searchOpener），只在用户亲手点击「待回复」里的网页号客户或搜索结果里的对话时触发。
//   - 隔离世界（wa-page.js 的 findQuickRow）只读扫描首屏唯一精确同名私聊行并校验命中元素，不改 DOM、不滚动、不派发页面事件。
//   - 主进程确认双采样位置稳定、缩放换算与视图边界一致、账号可见未锁后，通过原生输入管道（wc.sendInputEvent）发一次 mouseMove→mouseDown→mouseUp。
//   - 点后轮询验真右侧顶栏（含非群与号码校验），绝不点第二次；任何前置不满足或验真失败回退旧跳转路径，被打断（锁屏/切号/新点击）立即中止不回退。
const { quickKeyOf, withTimeout } = require('./unreplied');
const { jidNumber } = require('./draft-place');

const QUICK_SCAN_MS = 800; // 单次隔离世界扫描超时
const QUICK_SHOW_MS = 300; // 激活后等页面变可见（hidden 时每 100ms 重扫，最多 3 次）
const QUICK_STABLE_MS = 120; // 双采样稳定性间隔
const QUICK_DOWN_UP_MS = 40; // 原生鼠标按下与抬起间隔
const QUICK_VERIFY_MS = 1500; // 点后验真总时长
const QUICK_TOTAL_MS = 2500; // 从开始到准备点击的总截止

const GROUP_JID_RE = /@(?:g\.us|broadcast|newsletter)$/i;

function createQuickOpen(deps) {
  let gen = 0;
  const hasCustomWait = typeof deps.wait === 'function';
  const wait = hasCustomWait ? deps.wait : (ms) => new Promise((r) => setTimeout(r, ms));
  const now = deps.now || Date.now;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const sendMouse = deps.sendMouse || ((wc, ev) => {
    try {
      if (wc && !wc.isDestroyed()) wc.sendInputEvent(ev);
    } catch {}
  });

  const raceTimeout = (p, ms, fallbackVal) => {
    const t = Math.max(0, ms);
    if (!hasCustomWait) return withTimeout(p, t, fallbackVal);
    const timerP = wait(t);
    return Promise.race([
      Promise.resolve(p).catch(() => fallbackVal),
      Promise.resolve(timerP).then(() => fallbackVal),
    ]).finally(() => {
      if (timerP && typeof timerP.cancel === 'function') timerP.cancel();
    });
  };

  return async function quickOpen({ accountId, wc, name, digits = '', before = null, activate } = {}) {
    const my = ++gen;
    const fallback = (reason, extra) => {
      try { log(accountId, reason === 'wrong_chat' ? 'quick:wrong' : `quick:${reason}`); } catch {}
      return extra ? { result: 'fallback', reason, ...extra } : { result: 'fallback', reason };
    };
    const abort = (why) => ({ result: 'abort', why });
    const abortReason = () => (deps.locked() ? 'locked' : 'stale');

    const target = quickKeyOf(name);
    if (!target) return fallback('no_key');
    if (!wc || wc.isDestroyed()) return fallback('destroyed');
    if (deps.locked()) return abort('locked');

    const startAt = now();
    const deadline = startAt + QUICK_TOTAL_MS;

    if (typeof activate === 'function') await activate();

    // 激活后、第一次扫描前：锁了/新点击直接中止；未切到目标账号（如编辑页取消）走回退
    if (deps.locked()) return abort('locked');
    if (my !== gen) return abort('stale');
    if (deps.activeId() !== accountId) return fallback('not_active');
    if (!deps.viewShown(accountId)) return fallback('not_shown');
    if (deps.webContents(accountId) !== wc || wc.isDestroyed() || wc.isLoading()) return fallback('not_ready');

    const alive = () => my === gen
      && !deps.locked()
      && deps.activeId() === accountId
      && deps.viewShown(accountId)
      && deps.webContents(accountId) === wc
      && !!wc && !wc.isDestroyed() && !wc.isLoading();

    const runScan = async () => {
      const left = deadline - now();
      if (left <= 0) return { ok: false, reason: 'slow' };
      const r = await raceTimeout(deps.scan(wc, target), Math.min(QUICK_SCAN_MS, left), { ok: false, reason: 'timeout' });
      return r && typeof r === 'object' ? r : { ok: false, reason: 'error' };
    };

    let s1 = await runScan();
    const maxShowRetries = Math.floor(QUICK_SHOW_MS / 100);
    for (let i = 0; !s1.ok && s1.reason === 'hidden' && i < maxShowRetries; i += 1) {
      if (!alive()) return abort(abortReason());
      if (now() + 100 >= deadline) { s1 = { ok: false, reason: 'slow' }; break; }
      await wait(100);
      if (!alive()) return abort(abortReason());
      s1 = await runScan();
    }
    if (!alive()) return abort(abortReason());
    if (!s1.ok) return fallback(s1.reason || 'scan_fail');

    // 双采样防新消息插队重排
    if (now() + QUICK_STABLE_MS >= deadline) return fallback('slow');
    await wait(QUICK_STABLE_MS);
    if (typeof deps.beforeSecondScan === 'function') await deps.beforeSecondScan();
    if (!alive()) return abort(abortReason());

    const s2 = await runScan();
    if (!alive()) return abort(abortReason());
    if (!s2.ok) return fallback(s2.reason || 'scan_fail');

    const stable = s1.idx === s2.idx
      && Math.abs(s1.top - s2.top) <= 1
      && Math.abs(s1.h - s2.h) <= 1
      && Math.abs(s1.x - s2.x) <= 1
      && Math.abs(s1.y - s2.y) <= 1;
    if (!stable) return fallback('unstable');
    if (now() >= deadline) return fallback('slow');

    // 坐标换算与视图边界校验（不盲信缩放公式假设，偏差 > 2px 直接回退）
    if (!alive()) return abort(abortReason());
    const zf = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1;
    if (!Number.isFinite(zf) || zf <= 0) return fallback('zoom_mismatch');
    const b = deps.viewBounds(accountId);
    if (!b || !(b.width > 0) || !(b.height > 0)
      || Math.abs(s2.iw * zf - b.width) > 2
      || Math.abs(s2.ih * zf - b.height) > 2) {
      return fallback('zoom_mismatch');
    }
    const X = Math.round(s2.x * zf);
    const Y = Math.round(s2.y * zf);
    if (X < 1 || Y < 1 || X >= b.width - 1 || Y >= b.height - 1) return fallback('out_of_view');

    // 第二次扫描返回后同一轮事件循环立刻点一次；按下后无论如何必补抬起
    if (!alive()) return abort(abortReason());
    sendMouse(wc, { type: 'mouseMove', x: X, y: Y });
    sendMouse(wc, { type: 'mouseDown', x: X, y: Y, button: 'left', clickCount: 1 });
    try {
      await wait(QUICK_DOWN_UP_MS);
    } finally {
      sendMouse(wc, { type: 'mouseUp', x: X, y: Y, button: 'left', clickCount: 1 });
    }
    if (!alive()) return abort(abortReason());

    // 点后轮询验真：标题 key 对上且非群且号码不冲突才算成功；连续 2 次第三方对话立即回退
    const beforeKey = quickKeyOf(before && before.title);
    let strangers = 0;
    const until = now() + QUICK_VERIFY_MS;
    await wait(100);
    while (now() < until) {
      if (!alive()) return abort(abortReason());
      const left = until - now();
      if (left <= 0) break;
      const p = await raceTimeout(deps.readChatPeer(wc), Math.min(500, left), null);
      if (!alive()) return abort(abortReason());
      if (p) {
        const k = quickKeyOf(p.title);
        const isGroup = GROUP_JID_RE.test(p.chat || '');
        const rawDrawer = typeof p.drawerPhone === 'string' ? p.drawerPhone.replace(/\D/g, '') : '';
        const num = jidNumber(p.chat) || (p.pair && p.pair.pn) || (/^\d{7,15}$/.test(rawDrawer) ? rawDrawer : '');
        const wrongSameName = k === target && (isGroup || !!(digits && num && num !== digits));
        if (k === target && !wrongSameName) return { result: 'opened' };
        const leftBefore = !before || !before.chat || !p.chat || p.chat !== before.chat;
        if ((k && k !== target && k !== beforeKey) || (leftBefore && wrongSameName)) {
          strangers += 1;
          if (strangers >= 2) return fallback('wrong_chat', { clicked: true });
        } else {
          strangers = 0;
        }
      }
      if (now() >= until) break;
      await wait(100);
    }
    return fallback('no_switch', { clicked: true });
  };
}

module.exports = {
  createQuickOpen,
  QUICK_SCAN_MS,
  QUICK_SHOW_MS,
  QUICK_STABLE_MS,
  QUICK_DOWN_UP_MS,
  QUICK_VERIFY_MS,
  QUICK_TOTAL_MS,
};
