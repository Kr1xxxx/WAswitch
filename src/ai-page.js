// AI 接口看页面、点页面、发消息（主进程这一侧，MCP 只通过 main.js 的 mcpHooks 调这里）。
// 出错时抛出的话直接给 AI 看：写清为什么、下一步怎么办。
//
// 能操作的页面：WAswitch 自己的窗口（id 填 ''）、每个网页号的 WhatsApp 页面（id 填账号 id）。轻量号的聊天在软件自己的窗口里。
// 怎么点：和人一样，用浏览器自己的鼠标、键盘输入（sendInputEvent），打字用浏览器自己的「插入文字」，不改 WhatsApp 的代码、不替它发事件。
//   藏在后台的号也能操作，不切过去、不抢键盘焦点、不碰剪贴板（2026-12-29 用真的 Lexical 输入框试过，WhatsApp 用的就是它）。
//   后台的页面平时不画，列表翻不动：操作这一会儿不让它节流，再开一路极小的截屏流，它就照常画（缩在托盘里也行），停手 6 秒后还原（截屏流 300 毫秒即停）。
//   这时页面看得见，但一直没有焦点：正开着的对话不会因为 AI 在这个号里做别的事变成已读。所以不模拟焦点。
// 封号风险（shen 2026-12-29「正常在可接受范围内的点击就行了」）：同一个号一次一下，两下之间像人一样隔零点几秒，
//   连着发几条中间停一两秒；不做群发功能。
// 和用户抢：用户在这个页面上点了、按了键，AI 马上停手；用户刚打过字的页面先不动。
// 发消息：打开对话后核对就是这个人，字放进输入框后核对一字不差，发之前再核对一次；发完看到消息真的出现才算发了。
//   哪一步对不上就不发，不自动重发。
// 给用户看的：动手时页面四周亮一圈蓝边，有个蓝色的鼠标滑过去点（ai-show.js）；停手 linger 毫秒后淡出，用户接手、停止、锁屏时马上灭。只是看时不亮。
const pageLib = require('./ai-page-lib');
const { showCode, GLIDE_MS } = require('./ai-show');
const { jidNumber, looksLikePhone } = require('./chat-match');

const MENU_MS = 2000; // AI 点了以后，这么久以内弹出来的菜单算它点出来的
const REST_MS = 6000; // 停手多久以后把页面还原成后台（截屏流 300ms 就停了不费电，多留几秒让连续工具调用免重复冷唤醒）
const DIM_MS = 300; // 停手多久以后不再画。最费电的就是藏着的页面一直在画（页面上有动画时占一个核的三成）
const NAP_MS = 800; // 换对话前、连着发之间按人的速度等，等得比这久就先不画，动手前再接着画
const LATE_MS = 800; // 点中了但页面没变：再等这么久，还没变才说没变化。软件自己的窗口画得快，等 300
const GAP_MS = [300, 700]; // WhatsApp 页面上两下之间。鼠标滑过去的时间算在这里面
const BEFORE_SEND_MS = [500, 1000]; // 字放好到按发送
const BETWEEN_SENDS_MS = [1200, 2500]; // 同一个号连着发
const SWITCH_MS = [2000, 3500]; // 同一个号从一个对话换到另一个对话
const TYPED_MS = 15 * 1000; // 用户正看着这个页面，而且刚打过字：等这么久没再打才动
const TOUCHED_MS = 3000; // 点过、滚过
const WAIT_USER_MS = 18 * 1000;
const OPEN_MS = 5000; // 点了对话那一行，最多等这么久打开（一半的时候还没开就再点一次）
const CONFIRM_MS = 8000; // 按了发送，最多等这么久看到它发出去
const PREVIEW_MS = 10 * 1000; // 文件放进对话，最多等这么久看到预览
const DRAG_PREVIEW_MS = 2500; // 拖放后先等这么久出预览；没出就切到 CDP input[type=file] 兜底
const MEDIA_EXT_RE = /\.(?:jpe?g|png|gif|webp|bmp|heic|heif|mp4|mov|m4v|webm|3gp)$/i;
const CALL_MS = 4000;
const DRAW_MS = 8000; // 页面还没画出第一帧时，最多等这么久
const KEYS = { enter: 'Enter', escape: 'Escape', esc: 'Escape', tab: 'Tab', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', up: 'Up', down: 'Down', left: 'Left', right: 'Right', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End', backspace: 'Backspace', delete: 'Delete', space: 'Space' };

const squash = (s) => String(s || '').replace(/[\u200b-\u200f\ufe0f]/g, '').replace(/\s+/g, ' ').trim();
// 比名字：表情在页面上是图片，两边读出来可能不一样，去掉再比；全是表情的名字才按原样比
const bare = (s) => squash(s).normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '').toLowerCase();
const sameName = (a, b) => (bare(a) || bare(b) ? bare(a) === bare(b) : squash(a) === squash(b));
const digits = (s) => (looksLikePhone(s) ? String(s).replace(/\D/g, '') : '');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const halt = (msg) => Object.assign(new Error(msg), { stop: true }); // 马上停手：蓝边也马上灭

// deps（main.js 提供）：
//   findAcc(id)、isLite(acc)、locked()、problem(id)、webContents(id) -> 已加载完的 webContents 或 null、shell() -> 软件界面的 webContents
//   waPage、reader（ai-read.js）、navigate(id, 号码) -> Promise<bool>  网页号打开没在列表里的号码
//   liteOpen(id, jid)、liteFill(id, jid, text)、liteSend(id, jid, text) -> { ok } | { error }、show(id) 切到这个号，不抢焦点
//   giveSize(wc)：从来没显示过的页面大小是 0，什么都不画：先让它有大小
//   rest(wc)：停手了，后台节流还原成这个页面该有的样子
//   log(msg)：只写原因，不写名字、号码、聊天内容
//   dialog() -> 软件正弹着的系统窗口（确认、选文件）上的话，没有是 ''
//   linger：停手多久以后蓝边淡出。lit(ids)：正亮着的账号变了，侧栏给它们的头像画一圈蓝
//   pace：自检里换成 0，不等
function createAiPages(deps) {
  const random = ([a, b]) => (deps.pace === 0 ? 0 : a + Math.random() * (b - a));
  const states = new WeakMap(); // webContents -> 见 stateOf
  const sentAt = new Map(); // 账号 id -> 上次发出去的时间
  const counts = new Map(); // 账号 id -> 编号编到几了
  const drafts = new Map(); // `账号 id|对话` -> AI 自己放进输入框、还没发的字。用户没改过，AI 才能换掉它

  function stateOf(wc) {
    let s = states.get(wc);
    if (!s) { s = { queue: Promise.resolve(), mine: false, typedAt: 0, touchedAt: 0, awake: false, cast: false, users: 0, rest: null, dim: null, since: 0, frames: 0, lastAt: 0, menu: null, sized: false }; states.set(wc, s); }
    return s;
  }
  // 建页面时调用：记下用户自己的鼠标、键盘。AI 发的输入在同一次调用里就触发这些事件，用 mine 分开
  function watch(wc) {
    const s = stateOf(wc);
    const took = () => { s.touchedAt = Date.now(); s.menu = null; for (const [id, x] of lit) if (x.wc === wc) dark(id, true); };
    wc.on('before-input-event', (_e, i) => { if (!s.mine && i.type === 'keyDown') { took(); s.typedAt = s.touchedAt; } });
    wc.on('before-mouse-event', (_e, i) => { if (!s.mine && (i.type === 'mouseDown' || i.type === 'mouseWheel')) took(); });
  }
  const byAi = (wc) => !!states.get(wc)?.mine;
  function input(wc, ev) {
    const s = stateOf(wc);
    s.mine = true;
    try { wc.sendInputEvent(ev); } finally { s.mine = false; }
  }

  // ---- 给用户看的蓝边和鼠标（ai-show.js）----
  const lit = new Map(); // 正亮着的：账号 id（软件自己的窗口是 ''）-> { wc（轻量号没有）, n 几件事在做, timer, at 鼠标停在哪, due 什么时候滑到 }
  // over：用户接手、停止、锁屏，马上灭的；顶部的提示也跟着马上收
  const tellLit = (over = false) => deps.lit?.([...lit.keys()].filter(Boolean), over);
  const show = (wc, fn, arg) => { if (wc && !wc.isDestroyed()) deps.waPage.runIsolated(wc, showCode(fn, arg), { timeout: CALL_MS, caller: 'aiPage', observe: false }); };
  // 每次 light 配一次 fade
  function light(id, wc = null) {
    for (const [other, o] of lit) if (other !== id && o.n <= 0) dark(other); // 换到别的页面去做了：原来那边先灭，免得看到两个鼠标
    const x = lit.get(id) || { n: 0, at: null, due: 0 };
    clearTimeout(x.timer);
    x.n += 1;
    x.wc = wc;
    if (lit.get(id) !== x) { lit.set(id, x); tellLit(); }
    if (wc) show(wc, 'go', { still: !deps.showing(wc) });
  }
  function fade(id) {
    const x = lit.get(id);
    if (!x) return;
    x.n -= 1;
    if (x.n > 0) return;
    x.timer = setTimeout(() => dark(id), deps.linger || 0);
    x.timer.unref?.();
  }
  function dark(id, now = false) {
    const x = lit.get(id);
    if (!x) return;
    clearTimeout(x.timer);
    lit.delete(id);
    show(x.wc, 'off', now);
    tellLit(now && !lit.size);
  }
  const darkAll = () => { for (const id of [...lit.keys()]) dark(id, true); tellLit(true); };
  // 动手前先写明要做什么、让鼠标滑过去。WhatsApp 页面上接着的 step 会等它滑到（本来就要等按人的手速）；软件自己的窗口不等，马上点，鼠标同时滑过去。
  // 鼠标停在哪只是给人看的：真的点在哪，以按下前最后量的位置为准。at 不填：鼠标不动
  function point(id, wc, text, at) {
    const x = lit.get(id);
    if (!x) return; // 用户刚接手，已经灭了
    const still = !deps.showing(wc);
    const to = at && at.x !== undefined ? { x: at.x, y: at.y } : null;
    show(wc, 'go', { text, still, from: x.at, ...to });
    if (!to) return;
    x.at = to;
    x.due = !id || still || deps.pace === 0 ? 0 : Date.now() + GLIDE_MS;
  }

  // ---- 系统菜单（账号菜单、「添加」这类）----
  // AI 点出来的不弹：弹出来它点不了，还挡着用户。记下来，当成页面的一部分给它看、给它点
  const byAiNow = (wc) => { const s = states.get(wc); return !!s && s.lastAt > s.touchedAt && Date.now() - s.lastAt < MENU_MS; };
  // menu：Electron 的 Menu。返回 true 表示已经收下，不用弹
  function takeMenu(menu) {
    const wc = deps.shell();
    if (!wc || !byAiNow(wc)) return false;
    const list = [];
    const add = (m, pre) => { for (const it of m.items) { if (it.type === 'separator' || !it.visible) continue; if (it.submenu) add(it.submenu, `${pre}${it.label} › `); else list.push({ label: pre + it.label, it }); } };
    add(menu, '');
    stateOf(wc).menu = list;
    return true;
  }
  const menuText = (list) => ['', '[菜单]', ...list.map(({ label, it }, i) => `@m${i + 1} menuitem ${label}${[it.enabled ? '' : '不能点', it.type === 'checkbox' || it.type === 'radio' ? (it.checked ? '开' : '关') : ''].filter(Boolean).map((x) => `（${x}）`).join('')}`)].join('\n');
  // 点菜单里的一项。target 不是菜单里的返回 null；点了别的，菜单就收起
  function menuItem(wc, target) {
    const s = stateOf(wc);
    const list = s.menu;
    s.menu = null;
    if (!list) return null;
    const t = squash(target);
    const n = /^@m(\d+)$/.exec(t);
    return n ? list[n[1] - 1] || null : list.find((x) => squash(x.label) === t) || list.find((x) => squash(x.label).endsWith(` › ${t}`)) || null;
  }

  // ---- 让后台的页面照常画 ----
  const cdp = async (wc, method, params) => { try { await Promise.race([wc.debugger.sendCommand(method, params), wait(1500)]); } catch { /* 刚断开 */ } };
  // 截屏流：开着时藏着的页面照常画
  async function cast(wc, on) {
    const s = stateOf(wc);
    if (s.cast === on) return;
    s.cast = on;
    await (on ? cdp(wc, 'Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 1 }) : cdp(wc, 'Page.stopScreencast'));
  }
  // 真的在画的页面不用截屏流。不能只看窗口显示着没有：整个窗口被别的软件挡住时，系统也会让它停画。
  // 停画的页面刚叫醒时也会带出两三帧，所以刚叫醒时多看几帧
  const draws = async (wc, first) => deps.showing(wc) && (await frames(wc, first ? 400 : 250, first ? 8 : 2)).ok;
  // 每次 wake 配一次 sleepSoon：几件事同时在做时，最后一件做完才还原。返回是不是刚叫醒的
  async function wake(wc) {
    const s = stateOf(wc);
    clearTimeout(s.rest);
    clearTimeout(s.dim);
    s.users += 1;
    wc.setBackgroundThrottling(false); // 每次都设：用户切号时会改回去
    const first = !s.awake;
    if (first) {
      Object.assign(s, { awake: true, since: Date.now(), frames: 0 });
      if (!s.sized) {
        s.sized = true;
        deps.giveSize(wc);
        // 整页重新加载后换了一个新的画面，它又是睡着的：再叫醒一次，不然什么都不画，点了也没反应
        wc.on('did-navigate', () => { if (s.awake && !wc.isDestroyed()) wc.setBackgroundThrottling(false); });
      }
      try {
        if (!wc.debugger.isAttached()) { wc.debugger.attach('1.3'); s.detach = true; }
        if (!s.ack) {
          s.ack = true;
          wc.debugger.on('message', (_e, method, p) => { if (method === 'Page.screencastFrame' && !wc.isDestroyed()) { s.frames += 1; wc.debugger.sendCommand('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {}); } });
          wc.debugger.on('detach', () => { s.awake = false; s.cast = false; }); // 用户打开了开发者工具：下次再接
        }
      } catch { return false; } // 开着开发者工具时接不上：在前台照样能用
    }
    if (!s.cast && !await draws(wc, first)) await cast(wc, true);
    return first;
  }
  function sleepSoon(wc) {
    const s = stateOf(wc);
    s.users -= 1;
    if (s.users > 0) return;
    clearTimeout(s.rest);
    clearTimeout(s.dim);
    s.dim = setTimeout(() => { if (!wc.isDestroyed()) cast(wc, false); }, deps.pace === 0 ? 20 : DIM_MS);
    s.rest = setTimeout(async () => {
      if (wc.isDestroyed()) return;
      s.awake = false;
      await cast(wc, false);
      if (s.awake || wc.isDestroyed()) return; // 这一会儿又开始操作了
      deps.log?.(`AI 操作完：页面醒着 ${((Date.now() - s.since) / 1000).toFixed(1)} 秒，藏着时画了 ${s.frames} 帧`);
      deps.rest(wc);
      if (s.detach) { s.detach = false; try { wc.debugger.detach(); } catch { /* 已经断开 */ } }
    }, deps.pace === 0 ? 50 : REST_MS);
    s.dim.unref?.();
    s.rest.unref?.();
  }

  // 等页面画完几帧。返回的 ok 是 false：到时间还没画够
  const frames = (wc, ms = 1000, n = 2) => deps.waPage.runIsolated(wc, `new Promise((r) => { let n = ${n}; const next = () => { n -= 1; if (n < 0) r(1); else requestAnimationFrame(next); }; next(); })`, { timeout: ms, caller: 'aiPage', observe: false });
  // 等页面画出第一帧：在这之前点击和按键会被浏览器直接丢掉（刚加载完、电脑慢的时候）
  async function drawn(id, wc, step) {
    const until = Date.now() + DRAW_MS;
    while (!await call(id, wc, 'drawn')) {
      if (Date.now() > until) { deps.log?.(`AI 等了 ${DRAW_MS / 1000} 秒，页面还没画出来`); return; }
      await step();
      await wait(50);
    }
  }
  // 找到要点的位置。要滚一下才看得见的，等列表重画完再量一次：不然按下和松开会落在两样东西上，不算点击
  async function locate(id, wc, fn, target) {
    const at = await call(id, wc, fn, target);
    if (!at || !at.moved) return at;
    await frames(wc);
    if (!at.ref) return call(id, wc, fn, target);
    const again = await call(id, wc, fn, at.ref);
    return again.error ? call(id, wc, fn, target) : { ...again, part: at.part };
  }

  // ---- 找页面 ----
  const nameOf = (id) => (id ? `「${deps.findAcc(id)?.name || id}」的 WhatsApp 页面` : 'WAswitch 的窗口');
  function pageOf(id) {
    if (!id) {
      const wc = deps.shell();
      if (!wc || wc.isDestroyed()) throw new Error('WAswitch 的窗口还没打开，过几秒再试。');
      return wc;
    }
    const acc = deps.findAcc(id);
    if (!acc) throw new Error('这个账号刚被删除或停用。');
    if (deps.isLite(acc)) throw new Error(`「${acc.name}」是轻量号，聊天在 WAswitch 自己的窗口里：先 wa.show 切过去，再用不填账号的 wa.page() 看。`);
    const wc = deps.webContents(id);
    if (!wc) throw new Error(deps.problem(id) ? `「${acc.name}」的页面有问题（例如代理连不上），请用户先处理好。` : `「${acc.name}」的页面还没加载好，过几秒再试。`);
    return wc;
  }
  const S = deps.waPage.SELECTORS;
  const cfg = (id) => ({ wa: !!id, from: counts.get(id) || 0, composeBox: S.composeBox, chatMain: S.chatMain, chatTitle: S.chatTitle, msgIn: S.messageIn, msgOut: S.messageOut, msgTick: S.messageTick, msgSkip: S.messageSkip });
  const PAGE_LIB_SRC = String(pageLib);
  async function call(id, wc, fn, ...args) {
    const argList = args.map((a) => JSON.stringify(a ?? null)).join(',');
    // 热路径只传极短调用，避免每次 call 重复向渲染进程传输并编译约 25KB 的 pageLib 源码
    const fast = `(() => { const A = globalThis.__waswAi; return A ? { ok: true, v: A.${fn}(${argList}), n: A.count() } : { ok: false }; })()`;
    let r = await deps.waPage.runIsolated(wc, fast, { timeout: CALL_MS, caller: 'aiPage', observe: false });
    if (r.ok && r.value && r.value.ok) {
      counts.set(id, Math.max(counts.get(id) || 0, r.value.n));
      return r.value.v;
    }
    if (r.ok && r.value && r.value.ok === false) {
      const init = `(() => { const A = globalThis.__waswAi || (globalThis.__waswAi = (${PAGE_LIB_SRC})(${JSON.stringify(cfg(id))})); const v = A.${fn}(${argList}); return { v, n: A.count() }; })()`;
      r = await deps.waPage.runIsolated(wc, init, { timeout: CALL_MS, caller: 'aiPage', observe: false });
      if (r.ok) { counts.set(id, Math.max(counts.get(id) || 0, r.value.n)); return r.value.v; }
    }
    throw new Error(r.timeout ? `${nameOf(id)}没有响应，过几秒再试。` : `${nameOf(id)}读不到，可能正在重新加载，过几秒再试。`);
  }

  // 用户上次碰这个页面是什么时候。动软件自己的窗口会换掉用户正在看的，所以别的页面上刚打过字、点过也算
  const near = (id, wc) => (id ? [wc] : [...deps.pages(), wc]).filter((x) => deps.showing(x)).map(stateOf);
  // 用户在用就等他停手，等不到就让开
  async function free(id, wc, check) {
    const until = Date.now() + (deps.pace === 0 ? 0 : WAIT_USER_MS);
    for (;;) {
      check();
      const now = Date.now();
      const left = Math.max(0, ...near(id, wc).map((s) => Math.max(s.typedAt + TYPED_MS, s.touchedAt + TOUCHED_MS))) - now;
      if (left <= 0) return;
      if (now + left > until) throw new Error(`用户正在用${nameOf(id)}，先没动。过半分钟再试，或请用户停一下。`);
      await wait(Math.min(left, 200));
    }
  }

  // 一个页面一次只做一件事。fn 拿到 step：每一步之前调用，锁屏、点了停止、用户接手、页面没了就停
  function hold(id, signal, fn) {
    const wc = pageOf(id);
    const s = stateOf(wc);
    const run = async () => {
      const check = () => {
        if (signal && signal.aborted) throw halt('已停止。');
        if (deps.locked()) throw halt('WAswitch 聊天已锁定。');
        if (wc.isDestroyed() || (id && deps.webContents(id) !== wc)) throw new Error(`${nameOf(id)}刚重新加载，过几秒再试。`);
      };
      await free(id, wc, check);
      const from = Date.now();
      const guard = () => {
        check();
        if (near(id, wc).some((x) => x.touchedAt >= from)) throw halt(`用户开始用${nameOf(id)}了，已停手。先看一眼页面到哪了再决定。`);
      };
      const step = async (gap = null) => {
        const until = Math.max(gap ? s.lastAt + random(gap) : 0, lit.get(id)?.due || 0);
        if (until > Date.now()) await step.rest(until - Date.now());
        guard();
        if (!s.cast && !deps.showing(wc)) { await cast(wc, true); await frames(wc, 1000, 8); } // 做到一半用户切走了，页面藏了起来
      };
      step.guard = guard;
      // 按人的速度等。等得久就先不画，等完接着画
      step.rest = async (ms) => {
        const until = Date.now() + ms;
        const nap = ms > NAP_MS && s.cast && s.users === 1;
        if (nap) await cast(wc, false);
        while (Date.now() < until) { guard(); await wait(Math.max(0, Math.min(200, until - Date.now()))); }
        guard();
        if (nap && !wc.isDestroyed()) { await cast(wc, true); await frames(wc, 1000, 8); }
      };
      const woke = await wake(wc);
      light(id, wc);
      try {
        await drawn(id, wc, step);
        if (woke && id) await frames(wc); // 刚醒的页面第一帧会按新的大小重排，点早了会落空
        return await fn({ wc, step });
      } catch (e) {
        if (e.stop) dark(id, true);
        throw e;
      } finally { sleepSoon(wc); fade(id); }
    };
    const next = s.queue.then(run, run);
    s.queue = next.catch(() => {});
    return next;
  }

  // ---- 点、按键、打字 ----
  async function tap(id, wc, at, button = 'left') {
    const zoom = id ? wc.getZoomFactor() : 1;
    const x = Math.round(at.x * zoom);
    const y = Math.round(at.y * zoom);
    if (lit.has(id)) show(wc, 'press', { x: at.x, y: at.y, still: !deps.showing(wc) });
    input(wc, { type: 'mouseMove', x, y });
    input(wc, { type: 'mouseDown', x, y, button, clickCount: 1 });
    // 软件自己的窗口按下就松开：中间留空的话，用户正好在这时按「停止」，AI 的松开会把用户这一下也结束掉，点不上
    try { if (id) await wait(deps.pace === 0 ? 0 : 40 + Math.random() * 50); } finally { if (!wc.isDestroyed()) input(wc, { type: 'mouseUp', x, y, button, clickCount: 1 }); }
    if (!wc.isDestroyed()) input(wc, { type: 'mouseMove', x: x + Math.ceil(zoom), y }); // 见 ai-page-lib 的 landed
    stateOf(wc).lastAt = Date.now();
  }
  function key(wc, name, modifiers = []) {
    input(wc, { type: 'keyDown', keyCode: name, modifiers });
    if (name === 'Enter') input(wc, { type: 'char', keyCode: '\r', modifiers });
    if (name === 'Space') input(wc, { type: 'char', keyCode: ' ', modifiers });
    input(wc, { type: 'keyUp', keyCode: name, modifiers });
    stateOf(wc).lastAt = Date.now();
  }
  async function type(wc, text) {
    await Promise.race([wc.insertText(text), wait(1500)]); // 调试协议的 Input.insertText 会让页面一直以为自己有焦点，不用它
    stateOf(wc).lastAt = Date.now();
  }
  async function clear(wc) {
    wc.selectAll();
    await wait(30);
    wc.delete();
    await wait(30);
  }

  // 做完一下，等页面不再变（最多 ms），再给出新的样子。软件自己的窗口画得快，不用等那么久
  async function settle(id, wc, ms = 1500) {
    await call(id, wc, 'quiet');
    const until = Date.now() + ms;
    const [first, still, again] = id ? [50, 90, 30] : [30, 50, 15];
    await wait(first);
    while (Date.now() < until && !wc.isDestroyed()) {
      if (await call(id, wc, 'quiet') >= still) break;
      await wait(again);
    }
    if (!wc.isDestroyed()) await call(id, wc, 'quiet', true).catch(() => {});
  }
  async function seen(id, wc) {
    const text = await call(id, wc, 'snapshot');
    if (!id) {
      const box = deps.dialog();
      const { menu } = stateOf(wc);
      return `页面：WAswitch 的窗口${box ? `\n[WAswitch 弹着一个系统窗口，只有用户能点：「${box}」。请用户处理]` : ''}\n${text}${menu ? menuText(menu) : ''}`;
    }
    const at = await current(id, wc);
    return `页面：${nameOf(id)}${at ? `，开着「${at.title || `+${at.number}`}」的对话` : '，没打开对话'}\n${text}`;
  }

  // 没找到，连名字相近的也没有：把页面现在的样子一起给它（e.page），省得它再来看一次
  const notFound = async (id, wc, at) => Object.assign(new Error(`${at.error}。`), at.look ? { page: await seen(id, wc) } : {}, at.missing ? { missing: at.missing } : {});

  async function page(id) {
    const wc = pageOf(id);
    // 藏着的号从来没显示过时，左侧列表还没画：让它画一次。没开着对话，不会有哪个变成已读
    if (id && await call(id, wc, 'blank')) {
      await wake(wc);
      try { await settle(id, wc); } finally { sleepSoon(wc); }
    }
    return seen(id, wc);
  }

  // send：发送按钮要用 send 工具点，这样 AI 软件才能只在发送时问用户
  const click = (id, target, { signal, send = false, right = false } = {}) => hold(id, signal, async ({ wc, step }) => {
    await step();
    const item = !id && menuItem(wc, target);
    if (item) {
      point(id, wc, '点击');
      if (!item.it.enabled) throw new Error(`菜单里的「${item.label}」现在不能点。`);
      stateOf(wc).lastAt = Date.now();
      item.it.click();
      await settle(id, wc);
      return { name: item.label, text: await seen(id, wc) };
    }
    const at = await locate(id, wc, 'aim', String(target));
    if (at.error) throw await notFound(id, wc, at);
    if (at.send && !send) throw new Error(`「${at.name || target}」是发送按钮。发消息用 send 工具：文字写明 account、chat、text；转发、图片这类已经准备好的，写 account 和 target: '${at.ref}'。`);
    if (send && !at.send) throw new Error(`「${at.name || target}」不是发送按钮。点别的用 operate。`);
    point(id, wc, at.send ? '发送' : right ? '右键' : '点击', at);
    await step(id ? GAP_MS : null);
    const chat = id && (send || at.row) ? await current(id, wc) : null;
    const open = send ? chat?.title : ''; // 记到操作记录里
    const was = await seen(id, wc);
    let r = await tapped(id, wc, at.ref, was, step, right);
    // 确实被浏览器丢了（没在画的页面会这样）：让它画起来，再点一次。发送按钮不再点
    if (r.lost && !send) {
      await cast(wc, true);
      await step(id ? GAP_MS : null);
      r = await tapped(id, wc, at.ref, was, step, right);
    }
    // 左侧的一行按下了，松开前列表正好重画，这一下没给到谁（一直来新消息时常有）：开着的对话没换，就再点，最多再两次
    const still = async () => { const now = await current(id, wc); return (now?.title || '') === (chat?.title || '') && (now?.key || '') === (chat?.key || ''); };
    for (let n = 0; n < 2 && at.row && !right && !r.broke && r.down && !r.click && await still(); n += 1) {
      await step(GAP_MS);
      r = await tapped(id, wc, at.ref, was, step, right);
    }
    const name = at.name || String(target);
    // 点下去以后才出的错（页面忙、正在重新加载）：不能说成没点，不然 AI 会再点一次
    if (r.broke) {
      const note = `点了「${name}」，还没看到结果：${r.broke}`;
      if (send) return { name: at.name, open, note, text: '' };
      throw new Error(`${note}先看一眼现在是什么样，不要直接再点。`);
    }
    const other = [r.click, r.down].find((x) => x && x !== true);
    let note = '';
    if (other) note = other === name ? `点下去那一刻页面换了，点到的是另一个「${name}」。先看清楚现在是什么样再接着做。` : `点到的是「${other}」，不是「${name}」：页面正好动了。先看清楚现在是什么样再接着做。`;
    else if (!r.click) note = r.down ? `按下了「${name}」，松开前页面正好动了，不一定算点中。看清楚现在是什么样再接着做。` : `页面没收到点「${name}」这一下。`;
    else if (r.same) note = `点了「${name}」，页面没有变化。`;
    else if (send && r.fresh) note = `点了「${name}」，页面跟着重新加载了。`;
    if (at.part && !other) note = `没有正好叫「${String(target).slice(0, 40)}」的，点的是「${name}」。${note}`; // 差一两个字可能是别的东西：「归档」和「已归档」
    return { name: at.name, open, note, text: r.text, inChat: at.inChat };
  });
  // 点一下，等页面不动了，看点中没有。返回 { text, same（和点之前一样）, down、click、lost（见 ai-page-lib 的 landed） }，点完以后读不到页面是 { broke 原因 }
  async function tapped(id, wc, ref, was, step, right) {
    await step();
    const at = await locate(id, wc, 'aim', ref); // 点之前最后再量一次：列表随时会往下挪
    if (at.error) throw await notFound(id, wc, at);
    step.guard(); // 量的这一会儿用户按下了鼠标、点了停止：不点了
    await tap(id, wc, at, right ? 'right' : 'left');
    try {
      await settle(id, wc);
      const until = Date.now() + (id ? LATE_MS : 300);
      let text = await seen(id, wc);
      const hit = await call(id, wc, 'landed').catch(() => null) || { down: true, click: true, fresh: true }; // 页面刚换过：读不到，不算没点中
      while (hit.click === true && text === was && Date.now() < until) { await wait(100); text = await seen(id, wc); }
      return { ...hit, text, same: text === was };
    } catch (e) { return { broke: e.message.replace('，过几秒再试', '') }; }
  }

  const fill = (id, target, text, { signal } = {}) => hold(id, signal, async ({ wc, step }) => {
    await step();
    stateOf(wc).menu = null;
    let at = await locate(id, wc, 'aim', String(target));
    if (at.error) throw await notFound(id, wc, at);
    if (at.select || at.edit) point(id, wc, at.select ? '选择' : '打字', at);
    await step(id ? GAP_MS : null);
    if (at.select) {
      const r = await call(id, wc, 'choose', at.ref, String(text));
      if (r.error) throw new Error(`${r.error}。`);
    } else {
      const no = () => new Error(`「${at.name || target}」不是能打字的地方。`);
      if (!at.edit) throw no(); // 先认再点：不然会点到发送这类按钮上
      at = await locate(id, wc, 'aim', at.ref); // 等的这一会儿页面可能动过
      if (at.error) throw await notFound(id, wc, at);
      step.guard();
      await tap(id, wc, at);
      await wait(60);
      if (!await call(id, wc, 'focused', at.ref)) throw no();
      await clear(wc);
      await step();
      if (text) await type(wc, String(text));
      await wait(30);
      const got = await call(id, wc, 'value', at.ref);
      if (got === null || squash(got) !== squash(text)) throw new Error(`「${at.name || target}」里现在是「${String(got || '').slice(0, 60)}」，和要填的不一样。先看一眼页面。`);
    }
    // 填的是对话输入框：也算 AI 放的草稿，之后能自己换
    const b = id && text ? await call(id, wc, 'box').catch(() => null) : null;
    if (b && b.focus && squash(b.text) === squash(text)) { const c = await current(id, wc); if (c) keepDraft(id, { key: c.key, number: c.number, name: c.title }, text); }
    await settle(id, wc);
    return { name: at.name, text: await seen(id, wc) };
  });

  const press = (id, name, { signal } = {}) => {
    const parts = String(name || '').split('+').map((x) => x.trim());
    const k = KEYS[parts.pop().toLowerCase()];
    if (!k || parts.some((m) => !/^shift$/i.test(m))) return Promise.reject(new Error(`不认识「${name}」这个键。能按：Enter、Escape、Tab、ArrowUp、ArrowDown、ArrowLeft、ArrowRight、PageUp、PageDown、Home、End、Backspace、Delete、Space，前面可以加 Shift+。打字用 wa.fill。`));
    return hold(id, signal, async ({ wc, step }) => {
      point(id, wc, `按 ${name}`);
      await step(id ? GAP_MS : null);
      stateOf(wc).menu = null;
      if (await call(id, wc, 'keySends', k, parts.length > 0)) throw new Error(`现在按 ${name} 会把消息发出去。发消息用 send 工具：写明 account、chat、text。`);
      key(wc, k, parts.length ? ['shift'] : []);
      await settle(id, wc);
      return seen(id, wc);
    });
  };

  const scroll = (id, dir, target, { signal } = {}) => hold(id, signal, async ({ wc, step }) => {
    await step(id ? GAP_MS : null);
    const r = await call(id, wc, 'scroll', dir === 'up' ? 'up' : 'down', target ? String(target) : null);
    if (r.error) throw await notFound(id, wc, r);
    stateOf(wc).lastAt = Date.now();
    point(id, wc, '翻页', r);
    if (!r.moved) return { note: `已经到${dir === 'up' ? '最上面' : '最下面'}了。`, text: await seen(id, wc) };
    await settle(id, wc);
    return { text: await seen(id, wc) };
  });

  async function waitFor(id, text, seconds, { signal } = {}) {
    const wc = pageOf(id);
    const s = Math.min(30, Number(seconds) > 0 ? Number(seconds) : 10);
    const until = Date.now() + s * 1000;
    for (;;) {
      if (signal && signal.aborted) throw new Error('已停止。');
      if (await call(id, wc, 'has', String(text)).catch(() => false)) return seen(id, wc);
      if (Date.now() > until) throw new Error(`等了 ${s} 秒，${nameOf(id)}上没出现「${String(text).slice(0, 40)}」。`);
      await wait(100);
    }
  }

  // ---- 对话 ----
  // 现在开着哪个对话：页面顶栏，加上 WhatsApp 内存里记的那个（读得到时）
  async function current(id, wc) {
    const [peer, active] = await Promise.all([deps.waPage.readChatPeer(wc), deps.reader.active(id).catch(() => null)]);
    if (!peer || (!peer.title && !peer.chat)) return null;
    return { title: peer.title, number: jidNumber(peer.chat) || (active && active.number) || '', key: active ? active.key : '' };
  }
  // 是不是开着这个对话。内存里记的读得到就按它（重名也分得开），再看顶栏换过来没有；读不到时按顶栏上的名字、号码
  //   chat.was：点开之前顶栏上的名字，还是它就说明页面还没换过来
  async function isOpen(id, wc, chat) {
    const at = await current(id, wc);
    if (!at) return false;
    const same = sameName(at.title, chat.name);
    if (chat.key && at.key) return chat.key === at.key && (same || chat.was === undefined || at.title !== chat.was);
    // 号码要整个一样：末尾相同的不算，国家不同的两个人可能刚好末尾一样
    const number = at.number || digits(at.title);
    if (chat.number && number) return chat.number === number;
    return same && !await twins(id, chat.name);
  }
  // 同上，给拖文件、出预览时用：顶栏可能被盖住，读不到就只按内存里记的那个；两边都读不到，算不是
  async function stillOpen(id, wc, chat) {
    if (await current(id, wc)) return isOpen(id, wc, chat);
    const at = await deps.reader.active(id).catch(() => null);
    return !!at && !!chat.key && at.key === chat.key;
  }
  // 只剩名字能对的时候：列表里还有同名的，就分不清是哪一个
  async function twins(id, name) {
    const r = await deps.reader.chats(id).catch(() => null);
    return !!r && r.ok && r.chats.filter((c) => sameName(c.name, name)).length > 1;
  }
  async function waitOpen(id, wc, chat, step, ms = OPEN_MS) {
    const until = Date.now() + ms;
    for (;;) {
      await step();
      if (await isOpen(id, wc, chat) && await call(id, wc, 'box')) {
        await wait(120); // 刚切过去的那一下，下面可能还是上一个对话的输入框：隔一会儿再对一次
        if (await isOpen(id, wc, chat)) return true;
      }
      if (Date.now() > until) return false;
      await wait(35);
    }
  }
  // 在左侧列表里点那一行；不在这一屏就从头往下翻
  async function clickRow(id, wc, chat, step) {
    let at = await locate(id, wc, 'row', chat.name);
    let home = null;
    if (at.n !== 1) {
      home = (await call(id, wc, 'list', 'top')).at;
      const until = Date.now() + 10 * 1000;
      for (let i = 0; i < 40 && Date.now() < until; i += 1) {
        await step();
        await wait(deps.pace === 0 ? 40 : 120);
        at = await locate(id, wc, 'row', chat.name);
        if (at.n === 1 || !(await call(id, wc, 'list', 'next')).moved) break;
      }
    }
    // 点下去那一刻列表正好重画，这一下会落空：再点一次。走号码要重新加载整个页面，慢得多
    let ok = false;
    for (let i = 0; i < 2 && !ok && at.n === 1; i += 1) {
      point(id, wc, '打开对话', at);
      await step(GAP_MS);
      const now = await locate(id, wc, 'row', chat.name); // 等的这一会儿来了新消息，那一行可能换了位置
      if (now.n !== 1) break;
      await step();
      await tap(id, wc, now);
      ok = await waitOpen(id, wc, chat, step, OPEN_MS / 2);
      if (!ok) {
        const [s, open] = [await call(id, wc, 'state'), await current(id, wc)];
        deps.log?.(`AI 点了对话没打开（第 ${i + 1} 次，点在 ${Math.round(now.x)},${Math.round(now.y)}）：${JSON.stringify({ ...s, name: open ? sameName(open.title, chat.name) : null, key: open && chat.key ? open.key === chat.key : null })}`);
      }
    }
    if (home !== null) await call(id, wc, 'list', home);
    return ok;
  }
  // 返回之后核对要用的 chat（多了 key 和 was）
  async function goto(id, wc, chat0, step) {
    if (await isOpen(id, wc, chat0) && await call(id, wc, 'box')) return withKey(id, wc, chat0);
    const s = stateOf(wc);
    await step.rest((s.switchedAt || 0) + random(SWITCH_MS) - Date.now());
    s.switchedAt = Date.now();
    const chat = { ...chat0, was: (await current(id, wc))?.title };
    try {
      if (!(chat.name && await clickRow(id, wc, chat, step))) await byNumber(id, wc, chat, step);
    } finally { s.switchedAt = Date.now(); }
    return withKey(id, wc, chat);
  }
  // 只给了号码的：打开以后从内存里补上是哪个对话，后面核对、数消息用
  const withKey = async (id, wc, chat) => (chat.key ? chat : { ...chat, key: (await current(id, wc))?.key || '' });
  async function byNumber(id, wc, chat, step) {
    await step();
    if (!chat.number) throw new Error(`没能打开「${chat.name}」。左侧列表里没找到它，或者有重名的，请用户自己点开。`);
    const b = await call(id, wc, 'box');
    if (b && squash(b.text)) throw new Error(`「${deps.findAcc(id)?.name}」现在开着的对话里有没发的字。打开 +${chat.number} 要重新加载页面，会丢掉，请用户先处理。`);
    if (!await deps.navigate(id, chat.number)) throw new Error(`没能打开 +${chat.number} 的对话。这个号码可能没有注册 WhatsApp，或者网络慢，请用户看一眼。`);
    await drawn(id, wc, step);
    if (!await waitOpen(id, wc, chat, step)) throw new Error(`打开了一个对话，但认不出是不是 +${chat.number}，先没往下做。请用户看一眼。`);
  }

  // 输入框里的是不是 AI 自己上次放的、用户没改过
  const draftAt = (id, chat) => `${id}|${chat.key || chat.number || squash(chat.name)}`;
  const ownDraft = (id, chat, b) => !!squash(b.text) && drafts.get(draftAt(id, chat)) === squash(b.text);
  function keepDraft(id, chat, text) {
    drafts.delete(draftAt(id, chat));
    drafts.set(draftAt(id, chat), squash(text));
    if (drafts.size > 500) drafts.delete(drafts.keys().next().value);
  }
  // 把字放进这个对话的输入框，并核对一字不差。replaced：换掉了自己之前放的草稿，说一声
  async function put(id, wc, chat0, text, step, replaced) {
    const chat = await goto(id, wc, chat0, step);
    const who = chat.name || `+${chat.number}`;
    let b = await call(id, wc, 'box');
    if (squash(b.text) === squash(text)) return chat; // 之前放好的草稿
    const old = ownDraft(id, chat, b) ? squash(b.text) : '';
    if (squash(b.text) && !old) throw new Error(`「${who}」的输入框里已经有没发的字：「${squash(b.text).slice(0, 40)}」。没有动它，请用户先处理。`);
    point(id, wc, '打字', b);
    await step(GAP_MS);
    if (await deps.waPage.focusCompose(wc, 0) !== 'compose') throw new Error(`光标放不进「${who}」的输入框，可能有弹窗挡着。先看一眼 wa.page。`);
    if (!await isOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有放。');
    await step();
    if (old) await clearOwn(id, wc, chat, who, replaced);
    await type(wc, text);
    for (let i = 0; i < 32; i += 1) {
      if (i > 0) await wait(25);
      b = await call(id, wc, 'box');
      if (b && squash(b.text) === squash(text)) { keepDraft(id, chat, text); return chat; }
    }
    await step();
    const mine = b && b.focus && await isOpen(id, wc, chat);
    if (mine) await clear(wc);
    throw new Error(mine ? `放进「${who}」输入框的字和要写的对不上，已清掉，没有发。` : `往「${who}」的输入框里放字时，对话被切走了，没有发。先看一眼 wa.page。`);
  }

  // 清掉自己之前放的草稿。清之前再核对一次：等的这一会儿用户可能改过
  async function clearOwn(id, wc, chat, who, replaced) {
    const b = await call(id, wc, 'box');
    if (!b || !b.focus || !ownDraft(id, chat, b)) throw new Error(`「${who}」的输入框里的字刚变了，没有动它。请用户先处理。`);
    await clear(wc);
    if (squash((await call(id, wc, 'box'))?.text)) throw new Error(`「${who}」输入框里原来的草稿没清掉，没有往下做。先看一眼 wa.page。`);
    drafts.delete(draftAt(id, chat));
    replaced?.(squash(b.text));
  }

  // 轻量号
  async function lite(id, chat, text, check) {
    check();
    if (!chat.key) throw new Error(`「${chat.name}」在这个轻量号里没有聊天记录，轻量号不能先找没聊过的人。`);
    if (text === null) { deps.liteOpen(id, chat.key); return; }
    if (deps.show(id) === 'pending') throw new Error('用户正在打字，轻量号的草稿要切过去才放得进，先没动。');
    deps.liteOpen(id, chat.key);
    const r = await deps.liteFill(id, chat.key, text);
    if (r === 'not_empty') throw new Error(`「${chat.name}」的输入框里已经有没发的字，没有动它。`);
    if (r !== 'ok') throw new Error(`没能放进「${chat.name}」的输入框，过几秒再试。`);
  }
  const checker = (signal) => () => { if (signal && signal.aborted) throw new Error('已停止。'); if (deps.locked()) throw new Error('WAswitch 聊天已锁定。'); };

  // chat：{ key, name, number }（ai-read.js 的 chats() 里的一项，或者只有号码）
  const liteLit = async (id, fn) => { light(id); try { return await fn(); } finally { fade(id); } };
  async function open(id, chat, { signal } = {}) {
    if (deps.isLite(deps.findAcc(id))) { await liteLit(id, () => lite(id, chat, null, checker(signal))); return; }
    await hold(id, signal, async ({ wc, step }) => goto(id, wc, chat, step));
  }
  async function draft(id, chat, text, { signal, replaced } = {}) {
    if (deps.isLite(deps.findAcc(id))) { await liteLit(id, () => lite(id, chat, text, checker(signal))); return; }
    await hold(id, signal, async ({ wc, step }) => put(id, wc, chat, text, step, replaced));
  }

  // 自己发过的、和这段一样的有几条，最新一条发出去没有。text 是 null：数自己发的图片、文件（读出来是「[文件] 名字」这样）
  async function mine(id, chat, text) {
    const r = await deps.reader.messages(id, chat, 30).catch(() => null);
    if (!r || !r.ok) return null;
    const list = r.messages.filter((m) => m.me && (text === null ? /^\[(?:图片|视频|动图|音频|文档|文件|其他消息)\]/.test(m.text) : squash(m.text) === squash(text)));
    const last = list[list.length - 1];
    return { n: list.length, at: last ? last.at : 0, ack: last ? last.ack : undefined };
  }
  // 按了发送以后等它出现。没看到返回 ''
  async function confirm(id, wc, chat, text, before) {
    sentAt.set(id, Date.now());
    const start = Date.now();
    const until = start + CONFIRM_MS;
    let seenIt = false;
    while (Date.now() < until && !wc.isDestroyed()) {
      await wait(Date.now() - start < 400 ? 50 : 100);
      const now = await mine(id, chat, text);
      seenIt = !!now && !!before && (now.n > before.n || now.at > before.at);
      if (seenIt && (now.ack === undefined || now.ack >= 1)) return 'sent';
      if (seenIt && now.ack < 0) throw new Error('WhatsApp 说这条没发出去（消息上有红色感叹号），请用户看一眼。');
    }
    return seenIt ? 'queued' : '';
  }
  // 通过 CDP 直接往隐藏 <input type="file"> 塞文件（不弹系统文件选择框），作为拖放未出预览时的稳定兜底
  async function injectFileInput(id, wc, chat, file, step) {
    const kind = MEDIA_EXT_RE.test(file) ? 'media' : 'doc';
    let openedMenu = false;
    let ok = false;
    try {
      if (await call(id, wc, 'previewSend').catch(() => null)) { ok = true; return { ok: true, openedMenu }; }
      let marked = await call(id, wc, 'markFileInput', kind).catch(() => false);
      if (!marked) {
        const attach = await call(id, wc, 'attachButton').catch(() => null);
        if (!attach) return { ok: false, openedMenu };
        await step();
        if (!await stillOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
        if (await call(id, wc, 'previewSend').catch(() => null)) { ok = true; return { ok: true, openedMenu }; }
        await tap(id, wc, attach);
        openedMenu = true;
        for (let i = 0; i < 10 && !marked; i += 1) {
          await step();
          await wait(50);
          if (await call(id, wc, 'previewSend').catch(() => null)) { ok = true; return { ok: true, openedMenu }; }
          marked = await call(id, wc, 'markFileInput', kind).catch(() => false);
        }
      }
      if (!marked) return { ok: false, openedMenu };
      await step();
      if (!await stillOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
      // 慢机上大文件拖放预览可能正好在此时弹出：已有预览就绝不再塞第二份，防重复发送
      if (await call(id, wc, 'previewSend').catch(() => null)) { ok = true; return { ok: true, openedMenu }; }
      try {
        const doc = await Promise.race([wc.debugger.sendCommand('DOM.getDocument', { depth: 1, pierce: true }), wait(1500)]);
        const rootId = doc && doc.root && doc.root.nodeId;
        if (!rootId) return { ok: false, openedMenu };
        const hit = await Promise.race([wc.debugger.sendCommand('DOM.querySelector', { nodeId: rootId, selector: 'input[type="file"][data-wasw-file-input="1"]' }), wait(1500)]);
        const nodeId = hit && hit.nodeId;
        if (!nodeId) return { ok: false, openedMenu };
        await Promise.race([wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] }), wait(1500)]);
        stateOf(wc).lastAt = Date.now();
        ok = true;
        return { ok: true, openedMenu };
      } catch {
        return { ok: false, openedMenu };
      }
    } finally {
      await cdp(wc, 'DOM.disable');
      await call(id, wc, 'clearFileInputMark').catch(() => {});
      // 仅在没能塞进文件、未触发停止/锁屏/用户接管且仍在原对话时收起附件菜单，避免误关用户弹窗或异步加载中的预览
      if (openedMenu && !ok && !wc.isDestroyed()) {
        let canEsc = true;
        try { step.guard(); } catch { canEsc = false; }
        if (canEsc && await stillOpen(id, wc, chat).catch(() => false)) key(wc, 'Escape');
      }
    }
  }
  // 同一个号连着发几条，中间隔一会儿
  const gap = async (id, rest = wait) => { const left = (sentAt.get(id) || 0) + random(BETWEEN_SENDS_MS) - Date.now(); if (left > 0) await rest(left); };
  // 发「WAswitch 资料」里的一个文件：和用户从「常用资料」拖进对话一样，放下、等 WhatsApp 出预览、按预览上的发送；拖放未出预览时自动走 CDP 文件输入框兜底。返回同 send
  async function sendFile(id, chat0, file, { signal, replaced } = {}) {
    if (deps.isLite(deps.findAcc(id))) throw new Error('轻量号还不能发文件，只能发文字。');
    return hold(id, signal, async ({ wc, step }) => {
      await gap(id, step.rest);
      const chat = await goto(id, wc, chat0, step);
      const who = chat.name || `+${chat.number}`;
      const b = await call(id, wc, 'box');
      if (b && ownDraft(id, chat, b)) {
        await step();
        if (await deps.waPage.focusCompose(wc, 0) !== 'compose' || !await isOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
        await step();
        await clearOwn(id, wc, chat, who, replaced);
      } else if (b && squash(b.text)) throw new Error(`「${who}」的输入框里有没发的字：「${squash(b.text).slice(0, 40)}」。放进文件会把它带上，先没动，请用户先处理。`);
      if (await call(id, wc, 'previewSend')) throw new Error(`「${who}」上开着一页还没发的预览或转发，先没动。先看一眼 wa.page。`);
      if (!wc.debugger.isAttached()) throw new Error('这个页面开着开发者工具，放不进文件。请用户先关掉。');
      const before = await mine(id, chat, null);
      point(id, wc, '放文件', await call(id, wc, 'dropAt'));
      await step(GAP_MS);
      const at = await call(id, wc, 'dropAt');
      if (!at || !await isOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
      // 这里的坐标是页面自己的，不用乘缩放（tap 用的 sendInputEvent 才要）
      const drag = async (type, { x, y } = at) => { await Promise.race([wc.debugger.sendCommand('Input.dispatchDragEvent', { type, x, y, data: { items: [], files: [file], dragOperationsMask: 1 } }), wait(1500)]); };
      // 拖到一半不放了：先拖出对话区再 cancel，页面才收得到 dragleave，避免残留「将文件拖放到此处」蒙层
      const clearDrag = async () => { try { await drag('dragOver', { x: 1, y: 1 }); await drag('dragCancel'); } catch { /* 页面已经关了 */ } };
      try {
        for (const type of ['dragEnter', 'dragOver']) { await drag(type); await wait(120); }
        await step();
        if (!await stillOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
      } catch (e) {
        await clearDrag();
        throw e;
      }
      await drag('drop');
      await wait(120);
      stateOf(wc).lastAt = Date.now();
      const startWait = Date.now();
      const dragUntil = startWait + (deps.pace === 0 ? 400 : DRAG_PREVIEW_MS);
      const until = startWait + PREVIEW_MS;
      let btn = null;
      while (!btn && Date.now() < dragUntil) { await step(); await wait(80); btn = await call(id, wc, 'previewSend'); }
      if (!btn) {
        if (!await stillOpen(id, wc, chat)) throw new Error('对话刚被切走了，没有发。');
        const injected = await injectFileInput(id, wc, chat, file, step);
        if (injected.ok) {
          while (!btn && Date.now() < until) { await step(); await wait(80); btn = await call(id, wc, 'previewSend'); }
          if (!btn && injected.openedMenu && !wc.isDestroyed()) {
            let canEsc = true;
            try { step.guard(); } catch { canEsc = false; }
            if (canEsc && await stillOpen(id, wc, chat).catch(() => false)) key(wc, 'Escape');
          }
        }
      }
      if (!btn) throw new Error(`文件放进「${who}」的对话了，没等到预览，没有发。先看一眼 wa.page。`);
      point(id, wc, '发送', btn);
      await step(BEFORE_SEND_MS);
      btn = await call(id, wc, 'previewSend');
      if (!btn || !await stillOpen(id, wc, chat)) throw new Error('发之前核对，对话或预览变了，没有发。先看一眼 wa.page。');
      if (btn.count > 1) throw new Error('发之前核对，预览里不止一个文件，没有发。先看一眼 wa.page。');
      await step();
      await tap(id, wc, btn);
      const r = await confirm(id, wc, chat, null, before);
      // 确认预览彻底收起，避免连续发多个文件时下一个撞上尚未关闭的旧预览
      const closeUntil = Date.now() + 1200;
      while (!wc.isDestroyed() && Date.now() < closeUntil && await call(id, wc, 'previewSend').catch(() => null)) await wait(80);
      if (r) return r;
      if (!wc.isDestroyed() && await call(id, wc, 'previewSend').catch(() => null)) throw new Error('按了发送，但预览还开着，没有发出去。请用户看一眼。');
      return 'unknown';
    });
  }
  // 返回 'sent' | 'queued'（在 WhatsApp 里排着，网络好了自己会发）| 'unknown'（按了发送，没看到它出现）
  async function send(id, chat0, text, { signal, replaced } = {}) {
    if (deps.isLite(deps.findAcc(id))) return liteLit(id, async () => {
      const check = checker(signal);
      if (!chat0.key) await lite(id, chat0, null, check);
      await gap(id);
      check();
      const r = await deps.liteSend(id, chat0.key, text);
      sentAt.set(id, Date.now());
      if (r.ok) return 'sent';
      if (r.maybe) return 'unknown';
      throw new Error(r.error || '没发出去。');
    });
    return hold(id, signal, async ({ wc, step }) => {
      await gap(id, step.rest);
      const chat = await put(id, wc, chat0, text, step, replaced);
      const before = await mine(id, chat, text);
      point(id, wc, '发送', await locate(id, wc, 'sendButton'));
      await step(BEFORE_SEND_MS);
      const b = await call(id, wc, 'box');
      const btn = await locate(id, wc, 'sendButton');
      if (!b || squash(b.text) !== squash(text) || !await isOpen(id, wc, chat)) throw new Error('发之前核对，对话或输入框里的字变了，没有发。');
      if (!btn && !b.focus && await deps.waPage.focusCompose(wc, 0) !== 'compose') throw new Error('找不到发送按钮，没有发。');
      await step();
      if (btn) await tap(id, wc, btn); else key(wc, 'Enter');
      drafts.delete(draftAt(id, chat));
      const r = await confirm(id, wc, chat, text, before);
      if (r) return r;
      const left = wc.isDestroyed() ? null : await call(id, wc, 'box').catch(() => null);
      if (left && squash(left.text) === squash(text)) throw new Error('按了发送，但字还在输入框里，没有发出去。请用户看一眼。');
      return 'unknown';
    });
  }

  // AI 正在用这个页面：切号、收进托盘时不能让它睡（main.js 的 syncThrottling）
  const awake = (wc) => !!wc && !!states.get(wc)?.awake;

  return { watch, awake, dark: darkAll, byAi, byAiNow, takeMenu, page, click, fill, press, scroll, waitFor, open, draft, send, sendFile };
}

module.exports = { createAiPages };
