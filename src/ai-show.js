// AI 操作时给用户看的：页面四周一圈蓝边，一个蓝色的鼠标（滑到哪、点在哪），旁边几个字（点击、打字、发送这些）。
// shen 2026-12-30：「操作的时候有一个蓝色的那个效果，而且能看到 AI 操作的鼠标」，像 ego lite 那样。
// WhatsApp 页面和软件自己的窗口用同一份，由 ai-page.js 放进页面的隔离世界里跑。
// 只是给人看的：不收点击，真正的点击还是浏览器自己的输入。整个在一个封闭的 shadow root 里，页面只看得到末尾多了一个空元素；
//   放进去以后不再动那个元素，不然会被当成页面还在变（ai-page-lib.js 的 quiet）。它在 body 外面，AI 看页面时看不到。
// 省电：蓝边是静止的（一直呼吸要占一个核的三成，2026-12-30 量过），鼠标只在动手时滑一下。用户看不到的页面直接放到位，不做动画。
const RADIX = require('./colors/radix');
const { cssVar } = require('./css-var');

const GLIDE_MS = 250; // 鼠标滑过去要多久，和 tokens.css 的 --fx 一样（scripts/check-ai-show.js 查）
const BLUE = RADIX.hex('blue', 9);

const CSS = () => `
:host { all: initial !important; display: block !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; overflow: hidden !important; pointer-events: none !important; }
.all { --fx: ${cssVar('tokens.css', 'fx')}; --fx-ease: ${cssVar('tokens.css', 'fx-ease')}; --r-s: ${cssVar('tokens.css', 'r-s')}; --r-full: ${cssVar('tokens.css', 'r-full')}; --fs-s: ${cssVar('fonts/fonts.css', 'fs-s')}; --fw-strong: ${cssVar('fonts/fonts.css', 'fw-strong')};
  position: absolute; inset: 0; opacity: 0; transition: opacity var(--fx) var(--fx-ease); box-shadow: inset 0 0 0 2px ${BLUE}, inset 0 0 32px color-mix(in srgb, ${BLUE} 45%, transparent); }
@media (prefers-reduced-motion: reduce) { .all { --fx: 0ms; } }
.all.on { opacity: 1; }
.all.still, .all.still * { transition: none; }
.mouse { position: absolute; left: 0; top: 0; visibility: hidden; transition: transform var(--fx) var(--fx-ease); }
.mouse.on { visibility: visible; }
svg { position: absolute; left: -2.4px; top: -2.4px; width: 26px; height: 33px; fill: ${BLUE}; stroke: ${RADIX.WHITE}; stroke-width: 1.5; stroke-linejoin: round; }
.hit { position: absolute; left: -16px; top: -16px; width: 32px; height: 32px; box-sizing: border-box; border: 2px solid ${BLUE}; border-radius: var(--r-full); opacity: 0; }
.text { position: absolute; left: 18px; top: 24px; padding: 1px 6px; border-radius: var(--r-s); background: ${RADIX.hex('blue', 11)}; color: ${RADIX.WHITE}; font-family: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif; font-size: var(--fs-s); font-weight: var(--fw-strong); line-height: 18px; white-space: nowrap; }
.text:empty { display: none; }
.text.left { left: auto; right: 4px; }
.text.up { top: auto; bottom: 4px; }`;

// 放进页面里跑的那一段
const pageShow = (css) => {
  const el = (tag, cls, ...kids) => { const e = document.createElement(tag); e.className = cls; e.append(...kids); return e; };
  let ui = null;
  function build() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    svg.setAttribute('viewBox', '0 0 22 28');
    arrow.setAttribute('d', 'M2 2v18.5l4.9-4.4 3.3 7.6 3.4-1.5-3.3-7.4 6.6-.4z');
    svg.append(arrow);
    const hit = el('div', 'hit');
    const text = el('div', 'text');
    const mouse = el('div', 'mouse', hit, svg, text);
    const all = el('div', 'all', mouse);
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    root.append(all);
    document.documentElement.append(host);
    ui = { host, all, mouse, hit, text, at: null, due: 0, timer: null };
  }
  const fx = () => parseFloat(getComputedStyle(ui.all).getPropertyValue('--fx')) || 0;
  function place(x, y) {
    ui.at = { x, y };
    ui.mouse.style.transform = `translate(${x}px, ${y}px)`;
    // 靠右边、下边时字放到另一侧，不然会被页面边上切掉
    ui.text.classList.toggle('left', x > innerWidth - 100);
    ui.text.classList.toggle('up', y > innerHeight - 48);
  }
  // 亮起来。text：在做什么；x、y：鼠标滑到哪（不填就不动）；from：上次停在哪（页面重新加载过）；still：不做动画
  function go({ x, y, text, from, still } = {}) {
    if (!document.documentElement) return;
    if (!ui || !ui.host.isConnected) build();
    clearTimeout(ui.timer);
    ui.all.classList.toggle('still', !!still);
    if (text !== undefined) ui.text.textContent = text;
    if (x !== undefined) {
      if (!ui.at) place(...(from ? [from.x, from.y] : [innerWidth / 2, innerHeight / 2]));
      ui.all.getBoundingClientRect(); // 先按原来的位置排一次，才有滑过去的过程
      place(x, y);
      ui.mouse.classList.add('on');
      ui.due = performance.now() + (still ? 0 : fx());
    }
    ui.all.getBoundingClientRect();
    ui.all.classList.add('on');
  }
  // 点在这里：水波等鼠标滑到了再出
  function press({ x, y, still }) {
    if (!ui || !ui.host.isConnected) return;
    place(x, y);
    if (still) return;
    ui.hit.animate([{ opacity: 1, transform: 'scale(.3)' }, { opacity: 0, transform: 'scale(1)' }], { duration: fx(), delay: Math.max(0, ui.due - performance.now()), easing: 'ease-out' });
  }
  // 灭掉。now：马上，不淡出
  function off(now) {
    if (!ui) return;
    const { host, all } = ui;
    clearTimeout(ui.timer);
    const drop = () => { host.remove(); if (ui && ui.host === host) ui = null; };
    if (now) { drop(); return; }
    all.classList.remove('on');
    ui.timer = setTimeout(drop, fx() + 50);
  }
  return { go, press, off };
};

let css = '';
// 一段能放进页面里跑的代码。灭掉时页面上本来就没有的，不用再放一份
const showCode = (fn, arg) => (fn === 'off'
  ? `globalThis.__waswShow?.off(${JSON.stringify(arg ?? null)})`
  : `(globalThis.__waswShow || (globalThis.__waswShow = (${pageShow})(${JSON.stringify(css || (css = CSS()))}))).${fn}(${JSON.stringify(arg)})`);

module.exports = { showCode, GLIDE_MS };
