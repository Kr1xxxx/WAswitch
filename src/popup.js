// 自带通知弹窗：屏幕右上角的一个透明小窗口，B 样式（WhatsApp 头像卡）。
// 不用系统通知（shen 2026-10-27：只要我们自己的弹窗）。
//
// - 只在有卡片时才建窗口；卡片都收走后先藏起来，空闲 1 分钟就关掉，平时不常驻（省内存）
// - 不抢焦点：窗口不能获得焦点，弹出时用 showInactive，别的软件里打字不会被打断
// - 窗口默认“点穿”：鼠标只有停在卡片上时才接收点击，其余透明的地方点下去落在下面的软件上。
//   不点穿的时候整个窗口（连透明的地方）都挡点击，所以主进程每 0.1 秒自己核对鼠标还在不在卡片上，不在就马上恢复点穿。
//   不能只靠页面报“移开了”：窗口被挪走、鼠标一下跳出去时页面收不到，透明的一大块会一直挡着下面的软件
//   （shen 2026-11-07：拔掉显示器后主窗口右上角正好在它下面，点一下没反应，要点第二下）
// - 倒计时只在用户在用电脑时走（shen 2026-10-27：没动鼠标、没按键就不要消失）：每半秒看一眼系统多久没输入，
//   刚有输入才扣时间；鼠标停在弹窗上、卡片藏在“还有 N 条”后面、窗口还没显示出来时也不扣
// - 离开电脑超过 5 分钟（shen 2026-10-27）：卡片不再自动消失，回来后要一张一张手动点；没有“全部收起”
// - 聊天锁打开时：不显示客户名字、头像和消息内容
// - 勿扰打开时：新消息不弹；退出登录、断线、新版本这类提醒照弹，只是不响（不然用户开着勿扰就永远不知道号掉了）
// - 拔掉、接上显示器或改了缩放：重新摆到该在的那块屏幕右上角；要去的地方缩放不一样就把窗口整个重建
//   （Windows 上把透明窗口挪到另一种缩放的屏幕，大小和里面卡片的位置会错）；缩放一样只挪位置
const { BrowserWindow, screen, powerMonitor } = require('electron');
const path = require('path');
const { PopupQueue } = require('./popup-queue');
const EMOJI = require('./emoji/list');
const RADIX = require('./colors/radix');
const { dndExpired } = require('./dnd');

const CARD_W = 344;
const PAD = { top: 10, right: 8, bottom: 24, left: 24 }; // 卡片四周留给阴影的透明边；上边要放得下 Mac 左上角伸出去的关闭按钮和它的阴影
const WIN_W = CARD_W + PAD.left + PAD.right;
const WIN_H = 600; // 3 张卡 + “还有 N 条”，透明部分点穿
const IDLE_CLOSE_MS = 60 * 1000;
const SOUND_GAP_MS = 2000; // 两次提示音至少隔这么久，连着来很多条不会响成一片
const SOUND_PLAY_MS = 500; // 提示音两段正弦波共约 360ms，留余量防止播放中途销毁窗口
const TICK_MS = 500; // 倒计时每多久走一步
const ACTIVE_WITHIN_S = 5; // 这么多秒内有过键盘鼠标输入才算“在用电脑”，倒计时才走
const AWAY_AFTER_S = 5 * 60; // 离开电脑超过这么久：现有的和期间来的卡片都不再自动消失，回来后要手动一张一张点掉
const HOVER_MAX_MS = 60 * 1000; // 悬停暂停最多这么久，之后当作鼠标已经不在上面（兜底）
const HOVER_POLL_MS = 100; // 窗口不点穿期间，主进程多久核对一次鼠标还在不在卡片上
const READY_TIMEOUT_MS = 10 * 1000; // 建窗后这么久页面还没就绪：销毁重建
const MAX_REBUILDS = 3; // 页面连续起不来最多重建几次，再多就等下一次 show()
// 显示器变了以后隔多久重新摆：先等系统把各个窗口挪完、屏幕信息更新完；过一会儿再看一次，系统挪主窗口有时更晚
const SCREEN_CHECKS_MS = [400, 2000];
const SCREEN_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];

const isMsg = (card) => card.kind === 'msg' || card.kind === 'sample';

class PopupWindow {
  // hooks: { getWindow(), account(id) -> { name, color }, locked(), settings() -> { popupSeconds, popupSound, popupDnd, popupLater },
  //          onOpen(card), onLater(card), idleSeconds?() -> 系统多少秒没有键盘鼠标输入（默认用 powerMonitor） }
  // screen：默认 Electron 的 screen（测试里换成假的几块屏幕）
  constructor(hooks, { now = () => Date.now(), idleCloseMs = IDLE_CLOSE_MS, screen: scr = screen } = {}) {
    this.hooks = hooks;
    this.now = now;
    this.idleCloseMs = idleCloseMs;
    this.screen = scr;
    this.builtFor = ''; // 窗口是按哪种缩放建的
    this.screenWatched = false;
    this.screenHandler = null;
    this.screenTimers = [];
    this.queue = new PopupQueue({ now, durationMs: this.durationMs() });
    this.win = null;
    this.ready = false;
    this.ticker = null;
    this.lastTick = 0;
    this.idleTimer = null;
    this.readyTimer = null;
    this.rebuilds = 0;
    this.lastSound = 0;
    this.pendingSound = false;
    this.soundUntil = 0;
    this.lastSig = ''; // 上次发给页面的内容，没变就不重发（页面不用重画，正按着的按钮不会丢）
    this.cardRects = null; // 页面报来的卡片在窗口里的位置；还没报（或刚发了新内容）时当作整个窗口
    this.hoverTimer = null;
  }

  wcAlive(w = this.win) {
    return !!(w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed());
  }

  cancelIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  armIdle(delayMs = this.idleCloseMs) {
    if (!this.win || this.win.isDestroyed()) return;
    if (this.queue.size || this.queue.hoverSince || this.pendingSound) return;
    if (this.win.isVisible()) return;
    if (this.idleTimer) return;
    const waitSound = Math.max(0, this.soundUntil - this.now());
    const wait = Math.max(delayMs, waitSound);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.closeWindow();
    }, wait);
  }

  durationMs() {
    const s = this.hooks.settings().popupSeconds;
    return Number.isInteger(s) && s >= 0 ? s * 1000 : 6000;
  }

  // 限时的勿扰过了时间就不算（主进程每 30 秒才去关一次）
  get dnd() { const s = this.hooks.settings(); return !!s.popupDnd && !dndExpired(s, this.now()); }

  // 系统多少秒没有键盘鼠标输入；拿不到就当作一直在用（倒计时照走）
  idleSeconds() {
    try {
      if (this.hooks.idleSeconds) return this.hooks.idleSeconds();
      return powerMonitor ? powerMonitor.getSystemIdleTime() : 0;
    } catch {
      return 0;
    }
  }

  get userActive() { return this.idleSeconds() < ACTIVE_WITHIN_S; }

  get userAway() { return this.idleSeconds() >= AWAY_AFTER_S; }

  // card: { key, kind: 'msg'|'notice'|'app'|'sample', accId?, chat?, text, count?, again?, sensitive?, onClick? }
  // 返回 true 表示弹出来了
  show(card) {
    const dnd = this.dnd;
    if (dnd && isMsg(card)) return false;
    if (this.hooks.settings().popupGroups === false && card.kind === 'msg' && card.group === true) return false;
    this.cancelIdle();
    this.queue.setDuration(this.durationMs());
    this.queue.push(card);
    if (this.userAway) this.queue.makeSticky(); // 人不在电脑前来的消息：留着等人回来点
    if (!dnd && this.hooks.settings().popupSound !== false && this.now() - this.lastSound >= SOUND_GAP_MS) {
      this.lastSound = this.now();
      this.pendingSound = true;
      this.cancelIdle();
    }
    this.rebuilds = 0;
    this.ensureWindow();
    this.render();
    return true;
  }

  // 某个号的卡片都不要了（未读清零、号被删了、用户切过去看了）
  dropAccount(accId, keep) {
    if (this.queue.removeWhere((x) => x.accId === accId && (!keep || !keep(x)))) this.render();
  }

  // 收掉某个 key 的卡（比如读到客户列表后，把“有 N 个未读对话”那张号的卡收掉）
  dropKey(key) {
    if (this.queue.removeWhere((x) => x.key === key)) this.render();
  }

  // 收掉群组消息卡片（设置里关掉「群组消息提醒」时调用，不影响私聊和系统提醒）
  dropGroups() {
    if (this.queue.removeWhere((x) => x.kind === 'msg' && x.group === true)) this.render();
  }

  // 设置或聊天锁变了：重新画（锁上后马上遮住名字和内容；开了勿扰就把新消息的卡收掉；关了群组提醒就把群聊的卡收掉）
  refresh() {
    this.queue.setDuration(this.durationMs());
    if (this.dnd) this.queue.removeWhere(isMsg);
    if (this.hooks.settings().popupGroups === false) this.queue.removeWhere((x) => x.kind === 'msg' && x.group === true);
    this.render();
  }

  ensureWindow() {
    this.cancelIdle();
    if (this.win && !this.win.isDestroyed()) return;
    this.watchScreen();
    const mac = process.platform === 'darwin';
    this.ready = false;
    this.lastSig = '';
    const spot = this.spot();
    this.builtFor = spot.key;
    this.win = new BrowserWindow({
      width: WIN_W, height: WIN_H, x: spot.x, y: spot.y,
      show: false, frame: false, transparent: true, backgroundColor: RADIX.TRANSPARENT, hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, closable: true,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, title: 'WAswitch 通知',
      ...(mac ? { type: 'panel' } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'popup', 'preload.js'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
        autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false,
      },
    });
    const w = this.win;
    this.cardRects = null;
    w.setAlwaysOnTop(true, 'screen-saver');
    if (mac) w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    w.setIgnoreMouseEvents(true, { forward: true });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    // 页面起不来（加载失败、渲染进程没了、迟迟不就绪）：销毁重建，不然卡片进了队列却永远不显示
    w.webContents.on('did-fail-load', (_e, code, desc) => { if (code !== -3) this.dropWindow(w, `加载失败 ${code} ${desc || ''}`); });
    w.webContents.on('render-process-gone', (_e, d) => this.dropWindow(w, `渲染进程退出 ${d && d.reason}`));
    clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => { if (this.win === w && !this.ready) this.dropWindow(w, '页面一直没就绪'); }, READY_TIMEOUT_MS);
    w.on('closed', () => { if (this.win === w) { this.win = null; this.ready = false; } });
    // 被挪了（拔掉显示器时系统挪的，或者重新摆到右上角）：鼠标多半已经不在卡片上了，马上核对
    w.on('move', () => { if (this.win === w) this.checkHover(); });
    w.loadFile(path.join(__dirname, 'popup', 'index.html')).catch(() => {});
  }

  dropWindow(w, why) {
    if (this.win !== w) return;
    this.cancelIdle();
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.hoverOff();
    console.warn(`通知弹窗窗口${why}，重建`);
    this.win = null;
    this.ready = false;
    this.cardRects = null;
    if (!w.isDestroyed()) { try { w.destroy(); } catch {} }
    if (!this.queue.size) return;
    this.rebuilds += 1;
    if (this.rebuilds <= MAX_REBUILDS) { this.ensureWindow(); this.render(); } else console.warn('通知弹窗页面连续起不来，先不再重建');
  }

  // 放在 WAswitch 主窗口所在那块屏幕的右上角（Mac 在菜单栏下面）。
  // key 记下那块屏幕的缩放：变了就要重建窗口，不能只挪
  spot() {
    const scr = this.screen;
    let mainBounds = null;
    try {
      const main = this.hooks.getWindow();
      if (main && !main.isDestroyed()) mainBounds = main.getBounds();
    } catch {
      mainBounds = null;
    }
    return spotOn(pickDisplay(scr.getAllDisplays(), scr.getPrimaryDisplay(), mainBounds), process.platform);
  }

  // 摆到 spot 那里。Windows 上从另一种缩放的屏幕挪过来时，系统会按原来的缩放把大小再换算一遍，
  // 第一次常常摆不对，读回来不对就再设一次
  place(w, spot) {
    const dead = () => !w || (typeof w.isDestroyed === 'function' && w.isDestroyed());
    if (dead()) return;
    const want = { x: spot.x, y: spot.y, width: WIN_W, height: WIN_H };
    try {
      w.setBounds(want);
      if (!dead() && !sameRect(w.getBounds(), want)) w.setBounds(want);
    } catch {}
  }

  // 显示器插拔、分辨率、缩放、任务栏位置变了都会来这几个事件；一次插拔会连着来好几个，等安静下来再处理
  watchScreen() {
    if (this.screenWatched) return;
    this.screenWatched = true;
    this.screenHandler = () => {
      for (const t of this.screenTimers) clearTimeout(t);
      this.screenTimers = SCREEN_CHECKS_MS.map((ms) => setTimeout(() => this.screenChanged(), ms));
    };
    for (const ev of SCREEN_EVENTS) this.screen.on(ev, this.screenHandler);
  }

  screenChanged() {
    const w = this.win;
    if (!w || w.isDestroyed()) return;
    if (!this.queue.size) { this.closeWindow(); return; } // 藏着没有卡片：直接关掉，下次按新的屏幕重建
    this.render(); // 缩放变了就重建，没变就挪到新的右上角
  }

  // 旧窗口是按原来的缩放建的，整个换掉；卡片都在主进程的队列里，新窗口就绪后照样画出来
  rebuild() {
    const old = this.win;
    this.win = null;
    this.ready = false;
    this.hoverOff();
    if (old && !old.isDestroyed()) old.destroy();
    this.ensureWindow();
    this.render();
  }

  // 鼠标在弹窗窗口里的哪儿（窗口里的坐标）；不在窗口里或窗口没显示时是 null；拿不到鼠标位置时是 { unknown: true }
  cursorInWindow() {
    const w = this.win;
    if (!w || w.isDestroyed() || !w.isVisible()) return null;
    let p;
    let b;
    try {
      p = this.screen.getCursorScreenPoint();
      b = w.getBounds();
    } catch {
      return { unknown: true };
    }
    const x = p.x - b.x;
    const y = p.y - b.y;
    return x >= 0 && y >= 0 && x < b.width && y < b.height ? { x, y } : null;
  }

  // 鼠标现在是否真的在某张卡片上（窗口藏过再显示、被挪走以后，页面记的旧位置不可信）；拿不到鼠标位置时信页面
  cursorOnCard() {
    const c = this.cursorInWindow();
    if (!c) return false;
    if (c.unknown || !this.cardRects) return true;
    return this.cardRects.some((r) => c.x >= r.x && c.x < r.x + r.width && c.y >= r.y && c.y < r.y + r.height);
  }

  // 鼠标停在卡片上：窗口接收点击、倒计时暂停，主进程开始自己盯着鼠标
  hoverOn() {
    if (!this.win || this.win.isDestroyed()) return;
    this.cancelIdle();
    try { this.win.setIgnoreMouseEvents(false); } catch { return; }
    this.queue.setHover(true);
    if (!this.hoverTimer) this.hoverTimer = setInterval(() => this.checkHover(), HOVER_POLL_MS);
  }

  // 恢复点穿、接着倒计时
  hoverOff() {
    this.queue.setHover(false);
    clearInterval(this.hoverTimer);
    this.hoverTimer = null;
    const w = this.win;
    if (w && !w.isDestroyed()) { try { w.setIgnoreMouseEvents(true, { forward: true }); } catch {} }
  }

  // 窗口不点穿期间每 0.1 秒、窗口挪动后、卡片位置变了以后：鼠标已经不在任何一张卡片上，就当作移开
  checkHover() {
    if (!this.queue.hoverSince) { if (this.hoverTimer) this.hoverOff(); return; }
    if (!this.cursorOnCard()) this.resetHover();
  }

  // 主进程发给弹窗页面的内容：聊天锁开着时名字、头像、内容都不发过去
  model() {
    const locked = !!this.hooks.locked();
    const { shown, more } = this.queue.view();
    const cards = shown.map((c) => {
      const acc = c.accId ? this.hooks.account(c.accId) : null;
      const accChip = acc ? { name: acc.name, color: acc.color, emoji: EMOJI.valid(acc.emoji) ? acc.emoji : '' } : null;
      if (isMsg(c)) {
        const hide = locked && c.kind === 'msg';
        return {
          uid: c.uid, kind: 'msg', at: c.at, again: !!c.again, acc: accChip,
          who: hide ? '新消息' : (c.chat || (acc ? acc.name : '新消息')),
          avatar: hide ? { lock: true } : (c.chat ? { text: initials(c.chat), color: colorFor(c.chat) } : { logo: true }),
          text: hide ? (acc ? '有新消息，聊天已锁定，解锁后查看' : '有新消息，解锁后查看') : c.text,
          count: hide ? 0 : (c.count > 1 ? c.count : 0),
          actions: this.hooks.settings().popupLater === false ? ['open'] : ['later', 'open'],
        };
      }
      const hide = locked && c.sensitive;
      return {
        uid: c.uid, kind: c.kind, at: c.at, again: !!c.again, acc: accChip,
        who: c.kind === 'notice' && acc ? acc.name : (c.title || 'WAswitch'),
        avatar: { logo: true },
        text: hide ? '有一条提醒，解锁后查看' : c.text,
        count: 0,
        actions: ['open'],
      };
    });
    return { cards, more, platform: process.platform };
  }

  send(state) {
    const w = this.win;
    if (!this.wcAlive(w) || !this.ready) return;
    try { w.webContents.send('popup:state', state); } catch {}
  }

  render() {
    const w = this.win;
    if (!this.queue.size) {
      this.stopTicker();
      this.pendingSound = false;
      if (w && !w.isDestroyed()) {
        this.lastSig = '';
        this.send({ cards: [], more: 0, platform: process.platform });
        this.hoverOff();
        try { w.hide(); } catch {}
        // 空闲 1 分钟就关掉窗口，不常驻
        this.armIdle();
      }
      return;
    }
    this.cancelIdle();
    if (!this.wcAlive(w)) return;
    const spot = this.spot();
    if (spot.key !== this.builtFor) { this.rebuild(); return; } // 该去的屏幕缩放和建窗时不一样了
    if (this.ready) {
      const state = this.model();
      const sig = JSON.stringify(state);
      if (sig !== this.lastSig || this.pendingSound) {
        this.lastSig = sig;
        if (this.pendingSound) {
          state.sound = true;
          this.pendingSound = false;
          this.soundUntil = this.now() + SOUND_PLAY_MS;
          this.cancelIdle();
        }
        this.cardRects = null; // 页面重画完会报新的卡片位置
        this.send(state);
      }
      this.place(w, spot);
      if (!w.isDestroyed() && !w.isVisible()) { try { w.showInactive(); } catch {} }
    }
    this.startTicker();
  }

  startTicker() {
    if (this.ticker || !this.queue.hasExpiring) return;
    this.lastTick = this.now();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  stopTicker() {
    clearInterval(this.ticker);
    this.ticker = null;
  }

  // 每半秒：决定这一步要不要扣倒计时
  tick() {
    const now = this.now();
    const dt = now - this.lastTick;
    this.lastTick = now;
    const w = this.win;
    if (!this.queue.size || !this.queue.hasExpiring) { this.stopTicker(); return; }
    if (!w || w.isDestroyed() || !this.ready || !w.isVisible()) return; // 还没显示出来：不算
    if (this.queue.hoverSince) {
      // 页面说鼠标停在上面，但鼠标其实不在窗口里（窗口藏过再显示时页面记的是旧位置），或者停得太久：当作移开
      if (!this.cursorOnCard() || now - this.queue.hoverSince > HOVER_MAX_MS) this.resetHover();
      else return;
    }
    if (this.userAway) { this.queue.makeSticky(); return; } // 离开超过 5 分钟：这些卡都留着，回来手动点
    if (!this.userActive) return; // 没动鼠标、没按键：不消失
    if (this.queue.advance(dt)) this.render();
  }

  // 悬停状态作废：恢复点穿、接着倒计时，并让页面忘掉记住的鼠标位置
  resetHover() {
    this.hoverOff();
    this.send({ ...this.model(), resetHover: true });
  }

  closeWindow() {
    this.cancelIdle();
    // 严格销毁护栏：仍有卡片、悬停中、待播提示音或窗口仍可见时不销毁
    if (this.queue.size || this.queue.hoverSince || this.pendingSound) return;
    const w = this.win;
    if (!w) return;
    if (!w.isDestroyed() && w.isVisible()) return;
    const soundLeft = this.soundUntil - this.now();
    if (soundLeft > 0) {
      this.armIdle(soundLeft);
      return;
    }
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.hoverOff();
    this.stopTicker();
    this.win = null;
    this.ready = false;
    this.cardRects = null;
    this.lastSig = '';
    if (!w.isDestroyed()) { try { w.destroy(); } catch {} }
  }

  shutdown() {
    this.cancelIdle();
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    for (const t of this.screenTimers) clearTimeout(t);
    this.screenTimers = [];
    if (this.screenWatched && this.screenHandler && this.screen && typeof this.screen.removeListener === 'function') {
      for (const ev of SCREEN_EVENTS) this.screen.removeListener(ev, this.screenHandler);
    }
    this.screenWatched = false;
    this.screenHandler = null;
    this.hoverOff();
    this.stopTicker();
    this.queue.clear();
    this.pendingSound = false;
    this.soundUntil = 0;
    const w = this.win;
    this.win = null;
    this.ready = false;
    this.cardRects = null;
    this.lastSig = '';
    if (w && !w.isDestroyed()) { try { w.destroy(); } catch {} }
  }

  // 弹窗页面发来的事件
  onReady(sender) {
    if (!this.wcAlive(this.win) || sender !== this.win.webContents) return;
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.ready = true;
    this.rebuilds = 0;
    this.render();
  }

  onHover(sender, on) {
    if (!this.wcAlive(this.win) || sender !== this.win.webContents) return;
    // 鼠标在卡片上：接收点击，暂停倒计时；离开：恢复点穿，接着倒计时
    if (!on) { this.hoverOff(); return; }
    // 鼠标其实不在卡片上（页面记的是旧位置）：不信，并让页面也忘掉，不然它以为还停在卡上，之后真停到卡上也不再报
    if (!this.cursorOnCard()) { this.resetHover(); return; }
    this.hoverOn();
  }

  // 页面画完（或卡片大小变了）报来每张卡片在窗口里的位置
  onLayout(sender, rects) {
    if (!this.wcAlive(this.win) || sender !== this.win.webContents) return;
    this.cardRects = Array.isArray(rects) ? rects.filter(isRect).slice(0, 32) : null;
    this.checkHover();
  }

  onAction(sender, uid, action) {
    if (!this.wcAlive(this.win) || sender !== this.win.webContents) return;
    const card = this.queue.get(uid);
    if (!card) return;
    this.queue.remove(uid);
    this.render();
    if (action === 'open') this.hooks.onOpen(card);
    else if (action === 'later' && this.hooks.settings().popupLater !== false) this.hooks.onLater(card);
    // 'close'：只是收起这一张
  }
}

// 主窗口在哪块屏幕上（重叠最多的那块）就放哪块；主窗口不在任何一块屏幕上就放主屏：
// 那块屏幕刚被拔掉、主窗口藏在托盘里还没被系统挪回来时，它记的还是旧位置
function pickDisplay(displays, primary, mainBounds) {
  let best = null;
  let most = 0;
  if (mainBounds) {
    for (const d of displays || []) {
      const a = overlap(d.bounds, mainBounds);
      if (a > most) { most = a; best = d; }
    }
  }
  return best || primary;
}

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

// 弹窗窗口在这块屏幕上的位置：卡片贴着工作区右上角（Mac 在菜单栏下面，Windows 不压任务栏）
function spotOn(display, platform) {
  const wa = display.workArea;
  const gap = platform === 'darwin' ? 10 : 12; // 卡片离屏幕边的距离
  return {
    x: Math.round(wa.x + wa.width - gap - CARD_W - PAD.left),
    y: Math.round(wa.y + gap - PAD.top),
    key: String(display.scaleFactor || 1), // 只看缩放：同样缩放的两块屏幕之间挪窗口不会错，不用重建
  };
}

function isRect(r) {
  return !!r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
}

function sameRect(a, b) {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// 头像：名字首字母，颜色按名字固定（不加载客户真实头像：那要从 WhatsApp 的服务器下载，会绕开账号的代理）
function initials(name) {
  const words = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '#';
  const first = [...words[0]][0] || '';
  if (/[㐀-鿿]/.test(first)) return first; // 中文名只写第一个字
  const second = words.length > 1 ? [...words[words.length - 1]][0] : '';
  return (first + second).toUpperCase();
}

const AVATAR_COLORS = RADIX.AVATAR_COLORS;
function colorFor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

module.exports = { PopupWindow, initials, colorFor, pickDisplay, spotOn, IDLE_CLOSE_MS, SOUND_PLAY_MS, ACTIVE_WITHIN_S, AWAY_AFTER_S, TICK_MS, WIN_W, WIN_H };
