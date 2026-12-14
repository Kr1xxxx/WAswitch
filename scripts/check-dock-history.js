// #40 右侧翻译框最近 50 条中文原句 ↑/↓ 翻历史行为自检（纯 Node，无 Electron 弹窗）：
// 1) 50 条上限 FIFO 淘汰、空白忽略、trim 规范化、4000 字符上限裁剪、放进输入框入队；
// 2) 重复去重 / 移至最新；
// 3) 仅空框或浏览态光标在开头才触发，正常多行编辑/光标不在开头/带修饰键不干扰；
// 4) IME 组合态（isComposing / keyCode === 229）忽略；
// 5) ArrowDown 逐步退回并退出浏览态恢复空框；
// 6) 输入/粘贴/剪切/换号/换对话/无 chatKey 切聊与 nochat/qr/真实 renderPanel 切页签与藏面板退出浏览态；
// 7) 翻历史时不残留旧译文与旧数字黄条，按钮态同步复位；
// 8) 真实 DraftStore 落盘隔离（纯浏览态等待 >300ms、切对话、beforeunload 均零落盘）；
// 9) 在途 trRun 代数与取消竞态（翻历史/换人退登/锁屏后慢回包绝不自动放进输入框或写盘）；
// 10) personChanged 与 onTokenGone 彻底清空历史/dk.st/隐藏面板 DOM，锁屏态不响应快捷键，纯内存重启清空。
// 用法：node scripts/check-dock-history.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const { DraftStore, TEXT_MAX } = require(path.join(ROOT, 'src/drafts.js'));

function extractFunction(src, name) {
  const idx = src.indexOf(`function ${name}(`);
  assert(idx >= 0, `cannot find function ${name} in source`);
  let depth = 0;
  let started = false;
  for (let i = idx; i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') {
      depth--;
      if (started && depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeMiniDom() {
  class MiniNode {
    constructor(nodeType, tag = '') {
      this.nodeType = nodeType;
      this.tagName = tag.toUpperCase();
      this.parentElement = null;
      this.parentNode = null;
      this.childNodes = [];
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.isConnected = true;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.clientHeight = 100;
      this.classList = {
        _set: new Set(),
        add: (...cs) => { for (const c of cs) if (c) this.classList._set.add(c); this._syncClass(); },
        remove: (...cs) => { for (const c of cs) this.classList._set.delete(c); this._syncClass(); },
        toggle: (c, force) => {
          const on = force === undefined ? !this.classList._set.has(c) : !!force;
          if (on) this.classList._set.add(c); else this.classList._set.delete(c);
          this._syncClass();
          return on;
        },
        contains: (c) => this.classList._set.has(c),
      };
    }
    _syncClass() { this.attrs.set('class', [...this.classList._set].join(' ')); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) {
      this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean));
      this._syncClass();
    }
    get firstChild() { return this.childNodes[0] || null; }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k === 'class') this.className = val;
      if (k.startsWith('data-')) {
        const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[dk] = val;
      }
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    dispatchEvent(ev) {
      for (const fn of this.listeners.get(ev.type) || []) fn(ev);
    }
    focus() {
      const changed = doc.activeElement !== this;
      doc.activeElement = this;
      if (changed) this.dispatchEvent({ type: 'focus', target: this });
    }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    click() {
      if (this.disabled) return;
      if (typeof this.onclick === 'function') this.onclick({ currentTarget: this, preventDefault() {}, stopPropagation() {} });
      this.dispatchEvent({ type: 'click', currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 320, bottom: 400, width: 320, height: 400 }; }
    _toNode(x) {
      if (x instanceof MiniNode) return x;
      const t = new MiniNode(3, '#text');
      t.data = String(x);
      return t;
    }
    appendChild(child) {
      const n = this._toNode(child);
      if (n.parentNode) n.remove();
      n.parentNode = this;
      n.parentElement = this.nodeType === 1 ? this : null;
      this.childNodes.push(n);
      if (n.nodeType === 1) this.children.push(n);
      return n;
    }
    append(...xs) { for (const x of xs) if (x != null && x !== false) this.appendChild(x); }
    replaceChildren(...xs) {
      for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
      this.childNodes = [];
      this.children = [];
      this.append(...xs);
    }
    replaceWith(node) {
      if (!this.parentNode) return;
      const p = this.parentNode;
      p.insertBefore(node, this);
      this.remove();
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
      this.parentElement = null;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      const n = this._toNode(child);
      if (n.parentNode) n.remove();
      n.parentNode = this;
      n.parentElement = this.nodeType === 1 ? this : null;
      const ci = this.childNodes.indexOf(ref);
      if (ci < 0) return this.appendChild(n);
      this.childNodes.splice(ci, 0, n);
      if (n.nodeType === 1) {
        const ei = this.children.indexOf(ref);
        if (ei < 0) this.children.push(n);
        else this.children.splice(ei, 0, n);
      }
      return n;
    }
    get textContent() {
      if (this.nodeType === 3) return this.data || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.replaceChildren(String(v));
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((part) => {
        const tokens = part.split(/\s+/).filter(Boolean);
        if (tokens.length > 1) {
          if (!this._matchSimple(tokens[tokens.length - 1])) return false;
          let cur = this.parentElement;
          let idx = tokens.length - 2;
          while (cur && idx >= 0) {
            if (cur._matchSimple(tokens[idx])) idx--;
            cur = cur.parentElement;
          }
          return idx < 0;
        }
        return this._matchSimple(tokens[0]);
      });
    }
    _matchSimple(s) {
      if (!s) return false;
      const tagMatch = s.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch && this.tagName !== tagMatch[1].toUpperCase()) return false;
      for (const m of s.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!this.classList.contains(m[1])) return false;
      }
      for (const m of s.matchAll(/\[([^\]=]+)(?:=([^\]]+))?\]/g)) {
        const k = m[1].trim();
        const v = m[2] !== undefined ? m[2].replace(/^['"]|['"]$/g, '') : null;
        if (v === null) { if (!this.hasAttribute(k)) return false; }
        else if (this.getAttribute(k) !== v) return false;
      }
      return true;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const root = new MiniNode(1, 'div');
  const doc = {
    body: root,
    activeElement: null,
    listeners: new Map(),
    createElement: (tag) => new MiniNode(1, tag),
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    hasFocus: () => true,
    getSelection: () => ({ isCollapsed: true, rangeCount: 0 }),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
  };
  return { doc, MiniNode };
}

const CHAT_A = 'aaaaaaaaaaaaaaaa';
const CHAT_B = 'bbbbbbbbbbbbbbbb';
const CHAT_C = 'cccccccccccccccc';

function createDockEnv(draftFile) {
  const { doc } = makeMiniDom();
  const panel = doc.createElement('div');
  panel.className = 'panel';
  const host = doc.createElement('div');
  host.className = 'dk-host';
  panel.append(host);
  doc.body.append(panel);

  const kids = (...xs) => xs.flat(Infinity).filter((x) => x != null && x !== false);
  const h = (tag, attrs, ...children) => {
    const el = doc.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'disabled' || k === 'hidden' || k === 'checked') el[k] = !!v;
        else if (k.startsWith('on') && typeof v === 'function') el[k] = v;
        else el.setAttribute(k, v);
      }
    }
    const flat = kids(...children);
    if (tag === 'textarea') el.value = flat.join('');
    else el.append(...flat);
    return el;
  };

  let clearCb = null;
  let dockCb = null;
  const winListeners = new Map();
  const draftStore = draftFile ? new DraftStore(draftFile) : null;
  const draftCalls = [];
  const inserted = [];
  let cancelCount = 0;
  let trImpl = async (req) => ({ text: `EN:${req.text}`, warn: [] });

  const storageTrap = {
    getItem() { throw new Error('localStorage/sessionStorage must not be touched by dock history'); },
    setItem() { throw new Error('localStorage/sessionStorage must not be touched by dock history'); },
    removeItem() { throw new Error('localStorage/sessionStorage must not be touched by dock history'); },
    clear() { throw new Error('localStorage/sessionStorage must not be touched by dock history'); },
  };

  const state = {
    activeId: 'a1',
    accounts: [{ id: 'a1', name: 'Shop' }, { id: 'a2', name: 'Shop2' }],
    page: 'account',
    panelOpen: true,
    panelTab: 'translate',
    locked: false,
    loginLocked: false,
    team: { login: 'ok', upgradeRequired: false },
  };

  const pn = { msg: '', bad: false, sig: '', tab: 'translate', accountId: 'a1' };
  const ReplyLang = require(path.join(ROOT, 'src/shell/reply-lang.js'));
  const NumberCheck = require(path.join(ROOT, 'src/number-check.js'));

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    performance: { now: () => Date.now() },
    requestAnimationFrame: (fn) => fn(),
    document: doc,
    localStorage: storageTrap,
    sessionStorage: storageTrap,
    indexedDB: { open() { throw new Error('indexedDB must not be touched by dock history'); } },
    window: {
      addEventListener(ev, fn) {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      },
      wa: {
        onDockClear(cb) { clearCb = cb; },
        onDock(cb) { dockCb = cb; },
        onTrWait() {},
        dockDraft(acc, chat, d) {
          draftCalls.push({ acc, chat, d });
          if (draftStore) draftStore.set(acc, chat, d);
        },
        dockGet: async () => null,
        trRun: async (req) => trImpl(req),
        trCancel: async () => { cancelCount += 1; },
        panelCopy: async () => true,
      },
    },
    $panel: panel,
    s: state,
    pn,
    h,
    kids,
    icon: (name) => h('span', { class: `ic-${name}` }),
    fx: (_k, _v, el) => el,
    fxPlay: (el) => el,
    fxChanged: () => false,
    fxLast: new Map(),
    rawDetail: () => null,
    copyFlash: () => {},
    refreshPanelHead: () => {},
    panelHead: () => h('div', { class: 'wb-head' }),
    crmStripEl: () => null,
    crmFetch: () => {},
    crmPlace: () => {},
    arAdopt: () => {},
    arVisible: () => false,
    arRender: () => {},
    arCloseModelMenu: () => {},
    isUpgradePage: () => !!(state.team && state.team.upgradeRequired && state.team.login === 'ok' && !(state.loginLocked && state.page === 'login')),
    panelInsert: async (text, target) => {
      inserted.push({ text, target });
      pn.msg = '已放进输入框';
      pn.bad = false;
    },
    TrInfo: { openable: () => false, rows: () => [] },
    ReplyLang,
    NumberCheck,
  };
  ctx.globalThis = ctx;

  const dockCode = fs.readFileSync(path.join(ROOT, 'src/shell/dock.js'), 'utf8');
  const shellCode = fs.readFileSync(path.join(ROOT, 'src/shell/shell.js'), 'utf8');
  const renderPanelCode = extractFunction(shellCode, 'renderPanel');

  vm.createContext(ctx);
  vm.runInContext(dockCode, ctx, { filename: 'src/shell/dock.js' });
  vm.runInContext(renderPanelCode, ctx, { filename: 'src/shell/shell.js#renderPanel' });

  const baseDock = (over = {}) => ({
    seq: 1,
    accountId: 'a1',
    readable: 'ok',
    title: 'Emma Wilson',
    chatKey: CHAT_A,
    draft: null,
    items: [],
    paused: '',
    auto: true,
    dailyCap: 500,
    hasProvider: true,
    modes: { out: [{ id: 'o1', name: '标准' }], in: [{ id: 'i1', name: '收到' }] },
    inModeId: 'i1',
    langs: ['英语', '德语'],
    target: '英语',
    targetSrc: 'default',
    autoTarget: '英语',
    canRemember: true,
    ...over,
  });

  let seq = 1;
  const pushDock = (over = {}) => {
    seq += 1;
    dockCb(baseDock({ seq, ...over }));
  };

  const getInput = () => panel.querySelector('.dk-in');
  const getOut = () => panel.querySelector('.dk-out');
  const pressKey = (key, opts = {}) => {
    const input = getInput();
    assert(input, 'missing .dk-in textarea');
    let prevented = false;
    const ev = {
      type: 'keydown',
      key,
      isComposing: false,
      keyCode: 0,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault() { prevented = true; },
      ...opts,
    };
    input.dispatchEvent(ev);
    return prevented;
  };

  const dk = vm.runInContext('dk', ctx);
  const dockTranslate = vm.runInContext('dockTranslate', ctx);
  const dockInsert = vm.runInContext('dockInsert', ctx);
  const renderPanel = vm.runInContext('renderPanel', ctx);

  return {
    ctx,
    dk,
    dockTranslate,
    dockInsert,
    renderPanel,
    doc,
    panel,
    state,
    draftStore,
    draftCalls,
    inserted,
    get cancelCount() { return cancelCount; },
    pushDock,
    getInput,
    getOut,
    pressKey,
    setTrImpl(fn) { trImpl = fn; },
    triggerBeforeUnload() { for (const fn of winListeners.get('beforeunload') || []) fn(); },
    triggerClearSession() { assert(clearCb, 'onDockClear callback not registered'); clearCb(); },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasw-dock-hist-'));
  const draftFile = path.join(tmpDir, 'reply-drafts.json');
  try {
    const env = createDockEnv(draftFile);
    env.pushDock();

    // 1) 50 条上限 FIFO 淘汰 + 空白忽略 + trim 规范化 + 4000 字符裁剪
    for (let i = 1; i <= 55; i++) {
      const input = env.getInput();
      input.focus();
      input.value = `  第${i}条原句  `;
      input.dispatchEvent({ type: 'input' });
      await env.dockTranslate(false, false);
    }
    env.getInput().value = '   \n\t  ';
    env.getInput().dispatchEvent({ type: 'input' });
    await env.dockTranslate(false, false);

    assert.strictEqual(env.dk.hist.length, 50, 'history must cap at 50 items');
    assert.strictEqual(env.dk.hist[0], '第6条原句', 'oldest 5 items must be FIFO evicted');
    assert.strictEqual(env.dk.hist[49], '第55条原句', 'newest item must be at tail and trimmed');

    // N-1: 超长串裁剪至 TEXT_MAX (4000)
    const overlong = '长'.repeat(4500);
    env.getInput().focus();
    env.getInput().value = overlong;
    env.getInput().dispatchEvent({ type: 'input' });
    await env.dockTranslate(false, false);
    assert.strictEqual(env.dk.hist[49].length, TEXT_MAX, 'history entry must be capped at TEXT_MAX (4000)');

    // 2) 重复去重 / 移至最新（连续重复 + 非连续重复）
    for (const text of ['你好，有货', '你好，有货', '三天内发货', '你好，有货']) {
      const input = env.getInput();
      input.focus();
      input.value = text;
      input.dispatchEvent({ type: 'input' });
      await env.dockTranslate(false, false);
    }
    assert.strictEqual(env.dk.hist.length, 50, 'history length stays 50 after dedup');
    assert.strictEqual(env.dk.hist[49], '你好，有货', 'duplicate must move to latest');
    assert.strictEqual(env.dk.hist[48], '三天内发货', 'previous distinct item stays right before latest');
    assert.strictEqual(env.dk.hist.filter((x) => x === '你好，有货').length, 1, 'no duplicate entries allowed');

    // 放进输入框（dockInsert）也会记录非空原句
    env.dk.text = '直接放进输入框的一句';
    env.dk.out = 'Direct insert sentence';
    env.dk.forTitle = 'Emma Wilson';
    env.dk.warn = [];
    env.dk.ai = false;
    await env.dockInsert();
    assert.strictEqual(env.dk.hist[49], '直接放进输入框的一句', 'dockInsert must record non-empty source text');

    // 3) 正常多行编辑不干扰 + 空框/浏览态光标在开头才触发
    {
      const input = env.getInput();
      input.focus();
      input.value = '第一行\n第二行';
      input.dispatchEvent({ type: 'input' });
      input.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), false, 'non-empty non-browsing input must not hijack ArrowUp');
      assert.strictEqual(env.pressKey('ArrowDown'), false, 'non-empty non-browsing input must not hijack ArrowDown');
      assert.strictEqual(env.getInput().value, '第一行\n第二行');
    }

    // 4) IME 组合态忽略（空框 & 浏览态）
    {
      const input = env.getInput();
      input.focus();
      input.value = '';
      input.dispatchEvent({ type: 'input' });
      input.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp', { isComposing: true }), false, 'IME isComposing must be ignored');
      assert.strictEqual(env.pressKey('ArrowUp', { keyCode: 229 }), false, 'IME keyCode 229 must be ignored');
      assert.strictEqual(env.getInput().value, '');
      assert.strictEqual(env.dk.histIdx, -1);
    }

    // 5) 空框按 ↑ 进入浏览态，光标置 0；连按 ↑ 翻更早；光标移走/修饰键不干扰；按 ↓ 逐步退回恢复空框
    {
      const input = env.getInput();
      input.focus();
      input.value = '';
      input.dispatchEvent({ type: 'input' });
      input.setSelectionRange(0, 0);

      assert.strictEqual(env.pressKey('ArrowUp', { shiftKey: true }), false, 'Shift+ArrowUp must not hijack');
      assert.strictEqual(env.pressKey('ArrowUp', { metaKey: true }), false, 'Meta+ArrowUp must not hijack');

      assert.strictEqual(env.pressKey('ArrowUp'), true, 'ArrowUp on empty input must browse latest history');
      assert.strictEqual(env.getInput().value, '直接放进输入框的一句');
      assert.strictEqual(env.dk.histIdx, 0);
      assert.strictEqual(env.getInput().selectionStart, 0, 'cursor must be at start in browse mode');
      assert.strictEqual(env.getInput().selectionEnd, 0);

      assert.strictEqual(env.pressKey('ArrowUp', { isComposing: true }), false, 'IME isComposing in browse mode must be ignored');
      assert.strictEqual(env.pressKey('ArrowDown', { keyCode: 229 }), false, 'IME keyCode 229 in browse mode must be ignored');
      assert.strictEqual(env.dk.histIdx, 0);

      env.getInput().setSelectionRange(2, 2);
      assert.strictEqual(env.pressKey('ArrowUp'), false, 'cursor not at start must not hijack ArrowUp');
      assert.strictEqual(env.pressKey('ArrowDown'), false, 'cursor not at start must not hijack ArrowDown');
      env.getInput().setSelectionRange(0, 3);
      assert.strictEqual(env.pressKey('ArrowUp'), false, 'non-collapsed selection at 0 must not hijack ArrowUp');

      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.getInput().value, '你好，有货');
      assert.strictEqual(env.dk.histIdx, 1);

      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.getInput().value, '三天内发货');
      assert.strictEqual(env.dk.histIdx, 2);

      assert.strictEqual(env.pressKey('ArrowDown'), true);
      assert.strictEqual(env.getInput().value, '你好，有货');
      assert.strictEqual(env.dk.histIdx, 1);

      assert.strictEqual(env.pressKey('ArrowDown'), true);
      assert.strictEqual(env.getInput().value, '直接放进输入框的一句');
      assert.strictEqual(env.dk.histIdx, 0);

      // 自然按 ↓ 退回空框并退出浏览态（不手改内部字段）
      assert.strictEqual(env.pressKey('ArrowDown'), true);
      assert.strictEqual(env.getInput().value, '');
      assert.strictEqual(env.dk.histIdx, -1);
      assert.strictEqual(env.dk.histDraft, '');
    }

    // 6) [B-1] 真实 DraftStore 落盘隔离：按 ↑ 纯浏览后等 >300ms、切对话、beforeunload 重启，磁盘始终为空
    {
      env.draftStore.clearAll();
      env.pushDock({ title: 'Emma Wilson', chatKey: CHAT_A, draft: null });
      const inp = env.getInput();
      inp.focus();
      inp.value = '';
      inp.dispatchEvent({ type: 'input' });
      inp.setSelectionRange(0, 0);
      await wait(360);
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_A), null, 'baseline draft for CHAT_A must be empty');

      // 按 ↑ 纯浏览历史（不编辑、不提交），等待超过 300ms 防抖期
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      await wait(400);
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_A), null, 'B-1: pure history browsing must never write to DraftStore after >300ms');

      // 切到对话 B：被动退出浏览态，先还原为空且绝不把浏览的历史写进 CHAT_A
      env.pushDock({ title: 'Lukas Becker', chatKey: CHAT_B, draft: null });
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_A), null, 'B-1: chat switch during browse must not flush history to previous chat');
      assert.strictEqual(env.dk.histIdx, -1);
      assert.strictEqual(env.dk.text, '');

      // 在 CHAT_B 再次按 ↑ 浏览，然后触发 beforeunload（模拟重启/关窗）
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      env.triggerBeforeUnload();
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_B), null, 'B-1: beforeunload during browse must not persist history to DraftStore');
      assert.strictEqual(env.dk.histIdx, -1, 'B-1: beforeunload must restore and exit browse mode');
      assert.strictEqual(env.dk.text, '', 'B-1: beforeunload must restore unedited browse text to empty');

      // 验证落盘 JSON 文件中没有任何草稿残留
      const disk = JSON.parse(fs.readFileSync(draftFile, 'utf8'));
      assert.deepStrictEqual(disk, {}, 'B-1: reply-drafts.json must remain completely empty after browse/switch/beforeunload');

      // 反向校验：若用户编辑了翻出的历史（触发 input），则转为普通草稿正常保存
      env.renderPanel(true);
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      const editedIn = env.getInput();
      editedIn.value = `${editedIn.value}（已改）`;
      editedIn.dispatchEvent({ type: 'input' });
      assert.strictEqual(env.dk.histIdx, -1);
      await wait(360);
      env.draftStore.flush();
      const saved = env.draftStore.get('a1', CHAT_B);
      assert(saved && saved.text.endsWith('（已改）'), 'edited history text must save as normal draft');
      // 清理恢复
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      await wait(360);
      env.draftStore.flush();
    }

    // 6b) [R2-B-1] 2 秒轮询快切窗口（dockTypingNow）内 focus -> ArrowUp -> input / paste 补充，不截断新客输入且不污染旧空对话 DraftStore
    {
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Lukas Becker', chatKey: CHAT_B, draft: null });
      const bIn = env.getInput();
      bIn.blur();
      bIn.focus();
      bIn.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      const picked = env.getInput().value;
      assert(picked.length > 0, 'expected non-empty history item');
      // 模拟在浏览态直接打字补充（紧随 focus 之后）
      const bInAfter = env.getInput();
      bInAfter.value = `${picked} 补充细节`;
      bInAfter.dispatchEvent({ type: 'input' });
      // 2 秒内新对话 C 的 dock:state 到达
      env.pushDock({ accountId: 'a1', title: 'Sophie Martin', chatKey: CHAT_C, draft: null });
      await wait(360);
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_B), null, 'R2-B-1: previous empty chat B must have null draft on disk');
      assert.strictEqual(env.getInput().value, `${picked} 补充细节`, 'R2-B-1: new chat C input must keep full text without slicing history prefix');
      const savedC = env.draftStore.get('a1', CHAT_C);
      assert(savedC && savedC.text === `${picked} 补充细节`, 'R2-B-1: new chat C DraftStore must persist full text');

      // 同理验证 paste 后紧跟 input 的快切窗口
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Lukas Becker', chatKey: CHAT_B, draft: null });
      const bIn2 = env.getInput();
      bIn2.blur();
      bIn2.focus();
      bIn2.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      const bIn2After = env.getInput();
      bIn2After.dispatchEvent({ type: 'paste' });
      bIn2After.value = `${picked} 粘贴后缀`;
      bIn2After.dispatchEvent({ type: 'input' });
      env.pushDock({ accountId: 'a1', title: 'Sophie Martin', chatKey: CHAT_C, draft: null });
      await wait(360);
      env.draftStore.flush();
      assert.strictEqual(env.draftStore.get('a1', CHAT_B), null, 'R2-B-1 (paste): previous empty chat B must stay null on disk');
      assert.strictEqual(env.getInput().value, `${picked} 粘贴后缀`, 'R2-B-1 (paste): new chat C must keep full text');

      // 清理恢复到 CHAT_A
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Emma Wilson', chatKey: CHAT_A, draft: null });
    }

    // 6c) [R2-I-1] 浏览态直接编辑 .dk-out 或点击 .dk-swap 必须退出浏览态并正常落盘，切页签/beforeunload 不误清
    {
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Emma Wilson', chatKey: CHAT_A, draft: null });
      const inp = env.getInput();
      inp.blur();
      inp.focus();
      inp.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      const browsed = env.getInput().value;
      assert.strictEqual(env.dk.histIdx, 0);

      // 直接在下方 .dk-out 手写译文
      const outBox = env.getOut();
      outBox.focus();
      outBox.value = 'Manual translation from browse';
      outBox.dispatchEvent({ type: 'input' });
      assert.strictEqual(env.dk.histIdx, -1, 'R2-I-1: editing .dk-out in browse mode must exit browse mode');
      await wait(360);
      env.draftStore.flush();
      const savedOut = env.draftStore.get('a1', CHAT_A);
      assert(savedOut && savedOut.text === browsed && savedOut.out === 'Manual translation from browse', 'R2-I-1: edited .dk-out must persist both text and out to DraftStore');

      // 切页签往返不丢 .dk-in 和 .dk-out
      env.state.panelTab = 'ai';
      env.renderPanel(true);
      env.state.panelTab = 'translate';
      env.renderPanel(true);
      assert.strictEqual(env.getInput().value, browsed, 'R2-I-1: tab switch round-trip must preserve .dk-in');
      assert.strictEqual(env.getOut().value, 'Manual translation from browse', 'R2-I-1: tab switch round-trip must preserve .dk-out');

      // 浏览态下点 .dk-swap 换框（有译文时）：必须退出浏览态、落盘且 beforeunload 不丢文本
      if (env.doc.activeElement) env.doc.activeElement.blur();
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Lukas Becker', chatKey: CHAT_B, draft: null });
      const inp2 = env.getInput();
      inp2.blur();
      inp2.focus();
      inp2.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      env.dk.out = 'Swapped text to keep';
      const swapBtn = env.panel.querySelector('.dk-swap');
      assert(swapBtn, 'missing .dk-swap button');
      swapBtn.click();
      assert.strictEqual(env.dk.histIdx, -1, 'R2-I-1: .dk-swap in browse mode must exit browse mode');
      assert.strictEqual(env.dk.text, 'Swapped text to keep', 'R2-I-1: .dk-swap must move out into text');
      env.triggerBeforeUnload();
      env.draftStore.flush();
      const savedSwap = env.draftStore.get('a1', CHAT_B);
      assert(savedSwap && savedSwap.text === 'Swapped text to keep', 'R2-I-1: swapped text must persist across beforeunload');

      // 清理恢复到 CHAT_A
      env.draftStore.clearAll();
      env.pushDock({ accountId: 'a1', title: 'Emma Wilson', chatKey: CHAT_A, draft: null });
    }

    // 7) 翻历史时不残留上一条译文与旧数字黄条，按钮态同步复位
    {
      env.setTrImpl(async () => ({
        text: 'Price is 400 USD',
        warn: ['数字和原文不一样：原文 500，译文 400'],
      }));
      const input = env.getInput();
      input.focus();
      input.value = '价格是 500 美元';
      input.dispatchEvent({ type: 'input' });
      await env.dockTranslate(false, false);

      assert.strictEqual(env.getOut().value, 'Price is 400 USD');
      assert(env.panel.querySelector('.tr-warn'), 'old number warning bar should exist before browsing history');
      assert.strictEqual(env.panel.querySelector('.dk-insert').disabled, false);

      const curIn = env.getInput();
      curIn.focus();
      curIn.value = '';
      curIn.dispatchEvent({ type: 'input' });
      curIn.setSelectionRange(0, 0);

      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.getInput().value, '价格是 500 美元');
      assert.strictEqual(env.dk.out, '', 'stale translation must be cleared when browsing history');
      assert.strictEqual(env.getOut().value, '', 'DOM .dk-out must be cleared');
      assert.strictEqual(env.dk.warn.length, 0, 'stale number warning must be cleared');
      assert.strictEqual(env.panel.querySelector('.tr-warn'), null, 'DOM .tr-warn yellow bar must be removed');
      assert.strictEqual(env.panel.querySelector('.dk-insert').disabled, true, 'insert button must be disabled without translation');
      assert.strictEqual(env.panel.querySelector('.dk-go').classList.contains('primary'), true, 'translate button must become primary');
    }

    // 8) [B-2] 在途 trRun 代数与取消竞态：翻历史、换人退登、锁屏后慢回包绝不污染或自动插入
    {
      // 8a) 翻译并自动放入（insert=true）在途，用户按 ↑ 翻历史 -> 必须取消并丢弃慢回包，绝不贴进聊天框
      let resolveSlow1;
      env.setTrImpl(() => new Promise((r) => { resolveSlow1 = r; }));
      const beforeInsertCount = env.inserted.length;
      const beforeCancelCount = env.cancelCount;
      const inp = env.getInput();
      inp.focus();
      inp.value = '慢报价 999 美元';
      inp.dispatchEvent({ type: 'input' });
      const pending1 = env.dockTranslate(true, false);
      assert.strictEqual(env.dk.busy, true);

      // 翻译中清空并按 ↑ 翻历史
      env.getInput().focus();
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert(env.cancelCount > beforeCancelCount, 'B-2: browsing history during in-flight trRun must cancel it');
      assert.strictEqual(env.dk.busy, false, 'B-2: dockAbortRun must clear busy');

      resolveSlow1({ text: 'Wrong quote 999 USD', warn: [] });
      await pending1;
      assert.strictEqual(env.inserted.length, beforeInsertCount, 'B-2: stale slow trRun must NOT auto-insert into chat');
      assert.strictEqual(env.dk.out, '', 'B-2: stale slow trRun must NOT overwrite dk.out');

      // 8b) 翻译在途时锁屏 -> 慢回包绝不自动插入
      let resolveSlow2;
      env.setTrImpl(() => new Promise((r) => { resolveSlow2 = r; }));
      env.getInput().focus();
      env.getInput().value = '锁屏前发的报价';
      env.getInput().dispatchEvent({ type: 'input' });
      const pending2 = env.dockTranslate(true, false);
      env.state.locked = true;
      resolveSlow2({ text: 'Locked quote', warn: [] });
      await pending2;
      assert.strictEqual(env.inserted.length, beforeInsertCount, 'B-2: locked state must block auto-insert on slow trRun');
      env.state.locked = false;
      env.setTrImpl(async (req) => ({ text: `EN:${req.text}`, warn: [] }));
    }

    // 9) [I-1] 无 chatKey（0 消息新开聊之间切换，或退回 nochat / qr）必须退出浏览态并清空框
    {
      env.pushDock({ accountId: 'a1', readable: 'ok', title: 'New Lead A', chatKey: '', draft: null });
      env.getInput().focus();
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);

      // 切到另一个无 chatKey 的 0 消息对话
      env.pushDock({ accountId: 'a1', readable: 'ok', title: 'New Lead B', chatKey: '', draft: null });
      assert.strictEqual(env.dk.histIdx, -1, 'I-1: switching between 0-message chats must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'I-1: switching between 0-message chats must clear unedited browse text');

      // 在无 chatKey 对话按 ↑ 后退回 nochat
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      env.pushDock({ accountId: 'a1', readable: 'nochat', title: '', chatKey: '', draft: null });
      assert.strictEqual(env.dk.histIdx, -1, 'I-1: returning to nochat must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'I-1: returning to nochat must clear browse text');

      // 退回 qr 同理
      env.pushDock({ accountId: 'a1', readable: 'ok', title: 'New Lead C', chatKey: '', draft: null });
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      env.pushDock({ accountId: 'a1', readable: 'qr', title: '', chatKey: '', draft: null });
      assert.strictEqual(env.dk.histIdx, -1, 'I-1: returning to qr must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'I-1: returning to qr must clear browse text');

      // 恢复到正常有 chatKey 对话
      env.pushDock({ accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: CHAT_A, draft: null });
    }

    // 10) 用户输入、粘贴、剪切(N-1)、换号、真实 shell.js renderPanel 切页签与藏面板(N-2) 退出浏览态
    {
      // 输入退出
      env.getInput().focus();
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      const inp = env.getInput();
      inp.value = `${inp.value}！`;
      inp.dispatchEvent({ type: 'input' });
      assert.strictEqual(env.dk.histIdx, -1, 'typing must exit browse mode');

      // 粘贴退出
      inp.value = '';
      inp.dispatchEvent({ type: 'input' });
      inp.setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      env.getInput().dispatchEvent({ type: 'paste' });
      assert.strictEqual(env.dk.histIdx, -1, 'paste must exit browse mode');

      // N-1: 剪切退出
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      env.getInput().dispatchEvent({ type: 'cut' });
      assert.strictEqual(env.dk.histIdx, -1, 'N-1: cut must exit browse mode');

      // 换号退出（不清空同人历史，但还原未编辑文本）
      env.getInput().value = '';
      env.getInput().dispatchEvent({ type: 'input' });
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      env.state.activeId = 'a2';
      env.pushDock({ accountId: 'a2', title: 'Sophie Martin', chatKey: CHAT_C, draft: null });
      assert.strictEqual(env.dk.histIdx, -1, 'account switch must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'account switch must restore unedited browse text');
      assert(env.dk.hist.length > 0, 'account switch must keep same colleague history');

      // N-2: 真实 shell.js renderPanel 切页签（translate -> ai）退出浏览态并还原空框
      env.renderPanel(true);
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      env.state.panelTab = 'ai';
      env.renderPanel(true);
      assert.strictEqual(env.dk.histIdx, -1, 'N-2: real renderPanel tab switch must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'N-2: real renderPanel tab switch must restore unedited browse text');

      // N-2: 真实 shell.js renderPanel 藏面板（panelOpen=false）退出浏览态并还原空框
      env.state.panelTab = 'translate';
      env.renderPanel(true);
      env.getInput().focus();
      env.getInput().setSelectionRange(0, 0);
      assert.strictEqual(env.pressKey('ArrowUp'), true);
      assert.strictEqual(env.dk.histIdx, 0);
      env.state.panelOpen = false;
      env.renderPanel(true);
      assert.strictEqual(env.dk.histIdx, -1, 'N-2: real renderPanel panel hide must exit browse mode');
      assert.strictEqual(env.dk.text, '', 'N-2: real renderPanel panel hide must restore unedited browse text');

      // 恢复可见
      env.state.panelOpen = true;
      env.renderPanel(true);
    }

    // 11) 锁屏态（uiPrivacyLocked 各类状态）不响应快捷键
    {
      const resetEmpty = () => {
        env.state.locked = false;
        env.state.loginLocked = false;
        env.state.team = { login: 'ok', upgradeRequired: false };
        env.state.page = 'account';
        env.state.panelOpen = true;
        env.state.panelTab = 'translate';
        const inp = env.getInput();
        inp.focus();
        inp.value = '';
        inp.dispatchEvent({ type: 'input' });
        inp.setSelectionRange(0, 0);
      };

      const lockedCases = [
        ['s.locked', () => { env.state.locked = true; }],
        ['s.loginLocked', () => { env.state.loginLocked = true; }],
        ['upgradeRequired', () => { env.state.team = { login: 'ok', upgradeRequired: true }; }],
        ['page=login', () => { env.state.page = 'login'; }],
        ['panelTab=ai', () => { env.state.panelTab = 'ai'; }],
        ['panelOpen=false', () => { env.state.panelOpen = false; }],
      ];
      for (const [label, applyLock] of lockedCases) {
        resetEmpty();
        applyLock();
        assert.strictEqual(env.pressKey('ArrowUp'), false, `ArrowUp must be blocked under ${label}`);
        assert.strictEqual(env.dk.histIdx, -1, `histIdx must remain -1 under ${label}`);
        assert.strictEqual(env.getInput().value, '', `input must stay empty under ${label}`);
      }
      resetEmpty();
    }

    // 12) [B-2] personChanged / onTokenGone 彻底清空历史、dk.st、隐藏面板 DOM，并阻止在途慢回包写盘
    {
      let resolveCrossSession;
      env.setTrImpl(() => new Promise((r) => { resolveCrossSession = r; }));
      env.getInput().focus();
      env.getInput().value = '前同事的敏感报价 888';
      env.getInput().dispatchEvent({ type: 'input' });
      const pendingCross = env.dockTranslate(false, false);

      // 模拟退登/换人时面板已隐藏
      env.state.page = 'login';
      env.triggerClearSession();
      assert.strictEqual(env.dk.hist.length, 0, 'dockResetSession must wipe history');
      assert.strictEqual(env.dk.histIdx, -1, 'dockResetSession must reset histIdx');
      assert.strictEqual(env.dk.histDraft, '', 'dockResetSession must reset histDraft');
      assert.strictEqual(env.dk.st, null, 'B-2: dockResetSession must clear dk.st');
      assert.strictEqual(env.panel.querySelector('.dk-host').children.length, 0, 'B-2: hidden panel .dk-host must be emptied on session clear');

      // 慢回包在换人后到达：绝不写回界面，也绝不重落盘 DraftStore
      env.draftStore.clearAll();
      resolveCrossSession({ text: 'Leaked quote 888', warn: [] });
      await pendingCross;
      await wait(360);
      env.draftStore.flush();
      assert.strictEqual(env.dk.out, '', 'B-2: cross-session slow trRun must not write back to dk.out');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(draftFile, 'utf8')), {}, 'B-2: cross-session slow trRun must not persist to DraftStore');

      // 校验真实源码接线
      const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
      const trIpcSrc = fs.readFileSync(path.join(ROOT, 'src/translate-ipc.js'), 'utf8');
      const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/shell/preload.js'), 'utf8');
      const shellSrc = fs.readFileSync(path.join(ROOT, 'src/shell/shell.js'), 'utf8');
      assert(/personChanged:\s*\(\)\s*=>\s*\{[\s\S]*?trIpc\?\.clearSessionDrafts\(\)/.test(mainSrc), 'main.js personChanged must call trIpc?.clearSessionDrafts()');
      assert(/onTokenGone:\s*\(\)\s*=>\s*\{[\s\S]*?trIpc\?\.clearSessionDrafts\(\)/.test(mainSrc), 'main.js onTokenGone must call trIpc?.clearSessionDrafts()');
      assert(/clearSessionDrafts\(\)\s*\{[\s\S]*?wc\.send\('dock:clear-session'\)/.test(trIpcSrc), 'translate-ipc.js clearSessionDrafts must send dock:clear-session');
      assert(/onDockClear:\s*\(cb\)\s*=>\s*ipcRenderer\.on\('dock:clear-session'/.test(preloadSrc), 'preload.js must expose onDockClear for dock:clear-session');
      assert(/dockHistRestore/.test(shellSrc), 'shell.js must call dockHistRestore on panel hide / tab switch');
    }

    // 13) 纯内存不落盘 + 重启清空
    for (const c of env.draftCalls) {
      assert(!c.d || !('hist' in c.d), 'dockDraft payload must never persist hist');
    }
    const freshEnv = createDockEnv();
    freshEnv.pushDock();
    assert.strictEqual(freshEnv.dk.hist.length, 0, 'fresh app start must have empty history');

    console.log('翻译框历史记录自检（50条/4000字裁剪/去重/IME与光标守卫/真实DraftStore隔离/在途trRun竞态/无chatKey切聊/真实renderPanel/换人退登锁屏隔离）：全部通过');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
