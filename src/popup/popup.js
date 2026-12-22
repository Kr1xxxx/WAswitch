// 通知弹窗页面：只负责把主进程发来的卡片画出来，再把点击和“鼠标停在上面”告诉主进程。
// 所有文字都用 textContent 放进去，不拼 HTML。
(() => {
  const zone = document.getElementById('zone');
  // App 图标（品牌图，和 assets/logo.svg 同一张，不走界面配色）
  const logo = (cls) => { const img = document.createElement('img'); img.src = '../../assets/logo.svg'; img.alt = ''; img.className = cls; return img; };
  const seen = new Set(); // 已经画过的卡片，只有新卡片带滑入动画
  let state = { cards: [], more: 0, platform: 'darwin' };

  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  // 一小时内写“现在”“N 分钟前”；更早的按本机日历日：今天 20:45，昨天 昨天 20:45，
  // 今年更早 10月28日 20:45，不是今年 2025年10月28日 20:45（和 shell/tr-info.js 的 when 同一套写法）。
  // 卡片不再自动收走，隔夜还在的卡片只写钟点会被当成今天。
  function timeText(at, now = Date.now()) {
    const s = Math.max(0, (now - at) / 1000);
    if (s < 60) return '现在';
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    const d = new Date(at);
    const n = new Date(now);
    const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const days = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    if (days <= 0) return clock;
    if (days === 1) return `昨天 ${clock}`;
    if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
  }

  function avatar(c) {
    const a = c.avatar || {};
    if (a.lock) {
      const el = h('span', 'av lock');
      el.append(Icons.svg('lock', 18), logo('badge')); // 图标：src/icons/icons.js
      return el;
    }
    if (a.logo) {
      const el = h('span', 'av logo');
      el.append(logo('big'));
      return el;
    }
    const el = h('span', 'av', a.text || '#');
    el.style.background = a.color || 'var(--slate-11)';
    el.append(logo('badge'));
    return el;
  }

  function card(c) {
    const el = h('div', `nt${c.avatar && c.avatar.lock ? ' locked' : ''}${seen.has(c.uid) ? '' : ' in'}`);
    seen.add(c.uid);
    el.dataset.uid = String(c.uid);
    el.dataset.act = 'open';
    const x = h('button', 'x', '✕');
    x.dataset.act = 'close';
    x.setAttribute('aria-label', '关闭');
    const top = h('div', 'top');
    const body = h('div', 'body');
    const line1 = h('div', 'line1');
    line1.append(h('span', 'who', c.who || ''));
    if (c.count > 1) line1.append(h('span', 'cnt', `${c.count} 条`));
    if (c.again) line1.append(h('span', 'again', '稍后提醒'));
    const t = h('time', null, timeText(c.at));
    t.dataset.at = String(c.at);
    line1.append(t);
    body.append(line1);
    if (c.acc && c.kind === 'msg') {
      const meta = h('div', 'meta');
      const chip = h('span', 'acc');
      // 账号的 emoji 图标（主进程只发这一套里的名字）；没有时还是颜色小圆点
      let dot;
      if (/^[a-z]+$/.test(c.acc.emoji || '')) {
        dot = document.createElement('img');
        dot.className = 'emo';
        dot.alt = '';
        dot.src = `../emoji/svg/${c.acc.emoji}.svg`;
      } else {
        dot = h('i');
        dot.style.background = c.acc.color || 'var(--slate-9)';
      }
      chip.append(dot, document.createTextNode(c.acc.name || ''));
      meta.append(chip);
      body.append(meta);
    }
    body.append(h('div', 'txt', c.text || ''));
    top.append(avatar(c), body);
    const acts = h('div', `acts${c.actions.length === 1 ? ' one' : ''}`);
    for (const a of c.actions) {
      const b = h('button', `btn${a === 'open' ? ' pri' : ''}`, a === 'open' ? '打开' : '稍后');
      b.dataset.act = a;
      acts.append(b);
    }
    el.append(x, top, acts);
    return el;
  }

  function render() {
    document.body.classList.toggle('win', state.platform === 'win32');
    zone.replaceChildren(...state.cards.map(card));
    // 多出来的只写条数，没有“全部收起”：一张一张点掉，不会一下子全没了（shen 2026-10-27）
    if (state.more > 0) zone.append(h('div', 'more', `还有 ${state.more} 条`));
    // 只留还在的卡片，免得集合一直变大
    const live = new Set(state.cards.map((c) => c.uid));
    for (const uid of seen) if (!live.has(uid)) seen.delete(uid);
    checkHover();
    reportLayout();
  }

  // 告诉主进程每张卡片（连同 Mac 上伸到卡片外面的关闭按钮）在窗口里的位置：
  // 主进程按这个核对鼠标还在不在卡片上，不在就让窗口恢复点穿
  function reportLayout() {
    const rects = [...zone.querySelectorAll('.nt, .nt .x, .more')].map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    window.pp.layout(rects);
  }
  new ResizeObserver(reportLayout).observe(zone);

  // 提示音：两个很短的音，不用音频文件
  let audio = null;
  function ding() {
    try {
      audio = audio || new AudioContext();
      const now = audio.currentTime;
      for (const [freq, at] of [[880, 0], [1320, 0.11]]) {
        const o = audio.createOscillator();
        const g = audio.createGain();
        o.type = 'sine';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0, now + at);
        g.gain.linearRampToValueAtTime(0.12, now + at + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.22);
        o.connect(g).connect(audio.destination);
        o.start(now + at);
        o.stop(now + at + 0.25);
      }
    } catch {
      // 放不出声音就算了
    }
  }

  // 鼠标是否停在卡片上：窗口平时是点穿的，主进程靠这个决定要不要接收点击、要不要暂停倒计时
  let hovering = false;
  let lastPoint = null;
  function setHover(on) {
    if (on === hovering) return;
    hovering = on;
    window.pp.hover(on);
  }
  function checkHover() {
    if (!lastPoint) return;
    const el = document.elementFromPoint(lastPoint.x, lastPoint.y);
    setHover(!!(el && el.closest('.nt, .more')));
  }
  document.addEventListener('mousemove', (e) => { lastPoint = { x: e.clientX, y: e.clientY }; checkHover(); });
  document.addEventListener('mouseleave', () => { lastPoint = null; setHover(false); });

  zone.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    const nt = t.closest('.nt');
    if (nt) window.pp.act(nt.dataset.uid, act);
  });

  setInterval(() => {
    for (const t of zone.querySelectorAll('time[data-at]')) t.textContent = timeText(Number(t.dataset.at));
  }, 30 * 1000);

  // ---- 按着卡片时先压住更新 ----
  // 每次更新都整块重画，按下和松开之间换掉了按钮，这一下点击就没了。按着卡片时更新先留着（只留最新的），松开后再画，最多压 1.5 秒
  const PRESS_MAX_MS = 1500;
  const press = { on: false, uid: '', timer: 0, held: null };
  let last = state; // 主进程最近一次发来的（可能还压着没画）
  function pressEnd() {
    clearTimeout(press.timer);
    press.on = false;
    const s = press.held;
    press.held = null;
    if (s) { state = s; render(); }
  }
  document.addEventListener('pointerdown', (e) => {
    const nt = e.target.closest('.nt');
    if (press.on || !nt || !e.isPrimary || e.button !== 0) return;
    press.on = true;
    press.uid = nt.dataset.uid;
    press.timer = setTimeout(pressEnd, PRESS_MAX_MS);
  }, true);
  // click 紧跟着 pointerup 发，下一轮再画
  for (const ev of ['pointerup', 'pointercancel']) {
    document.addEventListener(ev, () => { if (press.on) { clearTimeout(press.timer); press.timer = setTimeout(pressEnd, 0); } }, true);
  }
  // 不能压、要马上画的：卡片全收走（退出登录、换人）；上锁（画着的名字和内容要马上遮住）；按着的这张被收走
  const total = (s) => s.cards.length + (s.more || 0);
  const isLocked = (c) => !!(c.avatar && c.avatar.lock);
  function urgent(next) {
    if (!next.cards.length) return true;
    if (next.cards.some(isLocked) && state.cards.some((c) => c.kind === 'msg' && !isLocked(c))) return true;
    // 不是消息的卡片（跟进提醒等）没有锁的头像，但同一张的文字只有上锁、解锁时才会变
    if (state.cards.some((c) => c.kind !== 'msg' && next.cards.some((n) => n.uid === c.uid && n.text !== c.text))) return true;
    // 只是被新卡片挤进“还有 N 条”的不算收走：总数没变少
    return !next.cards.some((c) => String(c.uid) === press.uid) && total(next) < total(last);
  }

  window.pp.onState((s) => {
    const next = s || { cards: [], more: 0 };
    if (next.sound) ding(); // 提示音不等
    // 卡片都收走（窗口要藏起来）或主进程说悬停作废：忘掉记住的鼠标位置，
    // 不然窗口再显示时会拿旧位置误判“鼠标停在卡上”，把底下软件的点击挡住
    if (!next.cards.length || next.resetHover) { lastPoint = null; hovering = false; }
    const hold = press.on && !urgent(next);
    last = next;
    if (hold) { press.held = next; reportLayout(); return; } // 画面没动：卡片位置照旧报给主进程
    press.held = null;
    pressEnd(); // 马上画的：按着的按钮已经换掉，这一下不用再等
    state = next;
    render();
  });
  window.pp.ready();
})();
