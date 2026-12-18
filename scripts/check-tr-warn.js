// 翻译提醒自检（零外部依赖、零 AI 费用、无 Electron 窗口）：
// 译文里有原文没有的链接、电话、邮箱时提醒；数字不再核对（以前的「数字和原文不一样」误报太多，已去掉）。
// 1) translate.js + outcache.js：返回联系方式提醒，缓存命中时重算，保留 PR #489 上下文隔离；数字对不上不提醒；
// 2) 右侧「翻译」页签 dk.warn 两次点击才放入；3) 「AI 回复」不出数字提醒；
// 4) 收到消息气泡 [data-wasw-warn] 只走 textContent；5)-6) 选区、user-select、lite.js 去重；
// 7) 采用纠错建议刷新提醒；8) 从磁盘恢复的译文不带提醒；9) 数字核对已经彻底拿掉。
// 用法：node scripts/check-tr-warn.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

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
    click() {
      if (this.disabled) return;
      if (typeof this.onclick === 'function') this.onclick({ currentTarget: this, preventDefault() {}, stopPropagation() {} });
      this.dispatchEvent({ type: 'click', currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    setSelectionRange() {}
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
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
    replaceWith(...xs) {
      if (!this.parentNode) return;
      for (const x of xs) if (x != null && x !== false) this.parentNode.insertBefore(x, this);
      this.remove();
    }
    after(other) {
      if (!this.parentNode) return;
      const n = this._toNode(other);
      if (n.parentNode) n.remove();
      n.parentNode = this.parentNode;
      n.parentElement = this.parentElement;
      const ci = this.parentNode.childNodes.indexOf(this);
      this.parentNode.childNodes.splice(ci + 1, 0, n);
      if (n.nodeType === 1) {
        const ei = this.parentNode.children.indexOf(this);
        this.parentNode.children.splice(ei + 1, 0, n);
      }
    }
    get firstChild() { return this.childNodes[0] || null; }
    get textContent() {
      if (this.nodeType === 3) return this.data || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      if (this.nodeType === 3) { this.data = String(v); return; }
      this.replaceChildren(String(v));
    }
    set innerHTML(_v) {
      throw new Error('严禁使用 innerHTML 注入 DOM');
    }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
        const chain = part.split(/\s+/).filter(Boolean);
        if (chain.length > 1) {
          const last = chain[chain.length - 1];
          if (!this._matchesSimple(last)) return false;
          let cur = this.parentElement;
          for (let i = chain.length - 2; i >= 0; i -= 1) {
            while (cur && !cur._matchesSimple(chain[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
          }
          return true;
        }
        return this._matchesSimple(part);
      });
    }
    _matchesSimple(part) {
      if (part.startsWith('#')) return this.getAttribute('id') === part.slice(1);
      const m = /^([a-z0-9-]+)?((?:\.[a-z0-9_-]+)*)((?:\[[^\]]+\])*)$/i.exec(part);
      if (!m || (!m[1] && !m[2] && !m[3])) return false;
      if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
      if (m[2]) {
        for (const cls of m[2].split('.').filter(Boolean)) if (!this.classList.contains(cls)) return false;
      }
      if (m[3]) {
        for (const am of m[3].matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]/g)) {
          if (am[2] === undefined) { if (!this.hasAttribute(am[1])) return false; }
          else if (this.getAttribute(am[1]) !== am[2]) return false;
        }
      }
      return true;
    }
    closest(sel) {
      for (let p = this; p; p = p.parentElement) if (p.matches(sel)) return p;
      return null;
    }
    contains(n) {
      for (let p = n; p; p = p.parentNode) if (p === this) return true;
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const doc = {
    head: new MiniNode(1, 'head'),
    body: new MiniNode(1, 'body'),
    documentElement: new MiniNode(1, 'html'),
    activeElement: null,
    hasFocus: () => false,
    getSelection: () => ({ isCollapsed: true, rangeCount: 0 }),
    createElement: (tag) => new MiniNode(1, tag),
    createElementNS: (_ns, tag) => new MiniNode(1, tag),
    createRange: () => ({ setStart() {}, setEnd() {}, getClientRects: () => [] }),
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (this.head.matches(sel)) return this.head;
      return this.head.querySelector(sel) || this.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return [...this.head.querySelectorAll(sel), ...this.body.querySelectorAll(sel)];
    },
  };
  doc.documentElement.append(doc.head, doc.body);
  return { MiniNode, doc };
}

function makeH(doc) {
  return function h(tag, attrs, ...children) {
    const el = doc.createElement(tag);
    if (attrs && typeof attrs === 'object') {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'onclick') el.onclick = v;
        else if (k === 'onchange') el.onchange = v;
        else if (k === 'disabled') el.disabled = !!v;
        else if (k === 'hidden') el.hidden = !!v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    const flat = (arr) => {
      for (const x of arr) {
        if (Array.isArray(x)) flat(x);
        else if (x != null && x !== false) el.appendChild(x);
      }
    };
    flat(children);
    if (tag === 'textarea') el.value = el.textContent;
    return el;
  };
}


const URL_X = 'https://x.example/a';

// 右侧翻译页签（dock.js）跑在 MiniDom 里；trRun 决定「翻译」「纠错」拿到什么
function makeDock(trRun) {
  const { doc } = makeMiniDom();
  const h = makeH(doc);
  const panel = doc.createElement('aside');
  const dkHost = doc.createElement('div');
  dkHost.className = 'dk-host';
  panel.append(dkHost);
  doc.body.append(panel);
  const inserted = [];
  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, Error,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => fn(),
    document: doc,
    window: {
      addEventListener() {},
      wa: { onTrWait() {}, onDock() {}, onDockClear() {}, trRun, panelCopy: async () => true },
    },
    ReplyLang: require('../src/shell/reply-lang'),
    TrInfo: require('../src/shell/tr-info'),
    $panel: panel,
    s: { panelOpen: true, panelTab: 'translate', locked: false, page: 'account', activeId: 'a1', accounts: [{ id: 'a1', name: 'Shop' }] },
    pn: { msg: '', bad: false },
    h,
    icon: () => doc.createElement('svg'),
    kids: (...xs) => xs.flat().filter((x) => x != null && x !== false),
    fx: (_k, _v, el) => el, fxChanged: () => false, fxPlay: (el) => el, fxLast: new Map(),
    rawDetail: () => null, refreshPanelHead() {}, arAdopt() {}, arVisible: () => false, arRender() {},
    panelInsert: async (text) => { inserted.push(text); sandbox.pn.msg = '已放进输入框'; sandbox.pn.bad = false; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shell/dock.js'), 'utf8'), sandbox);
  const dkObj = vm.runInContext('dk', sandbox);
  sandbox.dockOnState({
    seq: 1, accountId: 'a1', readable: 'ok', title: 'Lena', chatKey: 'aaaaaaaaaaaaaaaa',
    inline: true, items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true,
    modes: { out: [{ id: 'o1', name: '标准' }], in: [{ id: 'i1', name: '收到' }] }, inModeId: 'i1',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
  });
  return { sandbox, dkObj, dkHost, inserted };
}

(async () => {
  // ===== 1. translate.js + outcache.js：联系方式提醒、缓存命中重算 & PR #489 上下文隔离 =====
  const T = require('../src/translate');
  const { fakeCloud } = require('./fixtures/fake-cloud');
  const { TrStore } = require('../src/trstore');
  const { makeOutTranslate, outKey, OUT_ACC, OUT_CHAT } = require('../src/outcache');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-trwarn-'));
  try {
    const cloud = fakeCloud();
    const tr = new T.Translator({ dir: tmpDir, fetch: (u, o) => cloud.session.fetch(u, o), cloud: cloud.login, retryMs: 5 });
    tr.setLashTerms(false);
    tr.setWigTerms(false);

    // 1a) 译文多出原文没有的链接：进 warn
    cloud.reset();
    cloud.next({ status: 200, body: { ok: true, text: `The price list is at ${URL_X}`, usage: {} } });
    const linkTr = await tr.translate({ text: '价目表我晚点发您', mode: { prompt: 'to {目标语言}' }, target: '英语', source: '中文' });
    assert.deepStrictEqual(linkTr.warn, [URL_X], `translate() 应返回原文没有的链接: ${JSON.stringify(linkTr)}`);

    // 1b) 数字对不上不再提醒
    cloud.reset();
    cloud.next({ status: 200, body: { ok: true, text: 'Price is $2.53 per tray', usage: {} } });
    const numTr = await tr.translate({ text: '每盒 2.35 美金', mode: { prompt: 'to {目标语言}' }, target: '英语', source: '中文' });
    assert.deepStrictEqual(numTr.warn, [], `数字对不上不应再提醒: ${JSON.stringify(numTr)}`);

    // 1c) 原文本来就有的链接不提醒
    cloud.reset();
    cloud.next({ status: 200, body: { ok: true, text: `Catalogue: ${URL_X}`, usage: {} } });
    const sameTr = await tr.translate({ text: `目录：${URL_X}`, mode: { prompt: 'to {目标语言}' }, target: '英语', source: '中文' });
    assert.deepStrictEqual(sameTr.warn, [], `原文有的链接不应提醒: ${JSON.stringify(sameTr)}`);

    // 1d) outcache 命中旧缓存时重算提醒，且不破坏 PR #489 上下文隔离
    const store = new TrStore(path.join(tmpDir, 'trstore'));
    const mode = { id: 'm1', prompt: '商务', temperature: 0.3 };
    const argsNoCtx = { text: '价目表我晚点发您', target: '英语', source: '中文', mode };
    const kNoCtx = outKey(argsNoCtx, '');
    store.put(OUT_ACC, OUT_CHAT, kNoCtx, { tr: `The price list is at ${URL_X}` }); // 以前记下的译文里有编出来的链接

    let modelCalls = 0;
    const outRun = makeOutTranslate({
      store: () => store,
      translate: async (a) => {
        modelCalls += 1;
        const text = `I will send the price list later (call ${modelCalls})`;
        return { text, warn: T.extraContacts(a.text, text) };
      },
      warnOf: T.extraContacts,
      extra: () => '',
    });

    const hitRes = await outRun(argsNoCtx);
    assert.strictEqual(hitRes.cached, true, '应命中缓存');
    assert.strictEqual(modelCalls, 0, '命中缓存不调模型');
    assert.deepStrictEqual(hitRes.warn, [URL_X], `命中缓存必须重算链接提醒: ${JSON.stringify(hitRes)}`);

    // 数字对不上的旧缓存：命中时不提醒
    const argsNum = { text: '每盒 2.35 美金', target: '英语', source: '中文', mode };
    store.put(OUT_ACC, OUT_CHAT, outKey(argsNum, ''), { tr: 'Price is $2.53 per tray' });
    const hitNum = await outRun(argsNum);
    assert.strictEqual(hitNum.cached, true);
    assert.deepStrictEqual(hitNum.warn, [], `命中缓存时数字对不上不应提醒: ${JSON.stringify(hitNum)}`);

    // PR #489 上下文隔离验证：同原文带不同上下文/对话不串用缓存
    const ctxA = { ...argsNoCtx, context: [{ out: false, text: 'Client A' }], accountId: 'a1', chatKey: '1111111111111111' };
    const ctxB = { ...argsNoCtx, context: [{ out: false, text: 'Client B' }], accountId: 'a1', chatKey: '2222222222222222' };
    const rA = await outRun(ctxA);
    assert.strictEqual(rA.cached, undefined, '带上下文不应命中无上下文缓存');
    assert.deepStrictEqual(rA.warn, []);
    const rB = await outRun(ctxB);
    assert.strictEqual(rB.cached, undefined, '不同对话上下文不得串用缓存');
    assert.notStrictEqual(rA.text, rB.text);
    const rA2 = await outRun(ctxA);
    assert.strictEqual(rA2.cached, true, '相同上下文可命中自身缓存');
    assert.strictEqual(rA2.text, rA.text);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // ===== 2. 右侧「翻译」页签 dk.warn 两次点击（第一次出黄条不放入，第二次才放入） =====
  {
    const { sandbox, dkObj, dkHost, inserted } = makeDock(async () => ({ text: `Details: ${URL_X}`, warn: [URL_X] }));

    // 场景 A：点「翻译」拿到带链接的译文 -> 黄条 -> 第一次点「放进输入框」不放入 -> 第二次才放入
    dkObj.text = '详情我晚点发您';
    await sandbox.dockTranslate(false);
    const warnEl = dkHost.querySelector('.tr-warn');
    assert(warnEl, '翻译页签必须渲染 .tr-warn 黄条');
    assert.strictEqual(warnEl.textContent, `原文没有：${URL_X}`, `黄条文字，实际: ${warnEl.textContent}`);

    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '第一次点击「放进输入框」不得直接放入');
    assert(dkObj.bad && dkObj.msg === '译文里有原文没有的内容，先看一眼再点「放进输入框」', `第一次点击应提示先看一眼再点，实际: ${dkObj.msg}`);

    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, [`Details: ${URL_X}`], '第二次点击「放进输入框」应放入译文');

    // 场景 B：原文改过后直接点「放进输入框」(insert=true) -> 第一次出黄条不放入 -> 第二次放入
    inserted.length = 0;
    dkObj.text = '详情我晚点发您，请查收';
    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '重翻后有提醒时第一次点击不得放入');
    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, [`Details: ${URL_X}`], '第二次点击应放入');

    // 场景 C：手动改译文后提醒重新生效，黄条还在
    inserted.length = 0;
    assert.strictEqual(dkObj.warnAck, true);
    const outBox = dkHost.querySelector('.dk-out');
    outBox.value = `Details: ${URL_X} thanks`;
    outBox.dispatchEvent({ type: 'input' });
    assert.strictEqual(dkObj.warnAck, false, '改了译文要重新提醒');
    assert.deepStrictEqual(dkObj.warn, [URL_X], '改译文不动链接提醒');
    assert.strictEqual(dkHost.querySelector('.tr-warn').textContent, `原文没有：${URL_X}`);
    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '改过译文后第一次点击又先提醒');
    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, [`Details: ${URL_X} thanks`]);
  }
  {
    // 场景 D：数字对不上（warn 为空）不出黄条，一次就放入；改译文也不冒出数字提醒
    const { sandbox, dkObj, dkHost, inserted } = makeDock(async () => ({ text: 'Price is $2.53 per tray', warn: [] }));
    dkObj.text = '每盒 2.35 美金';
    await sandbox.dockTranslate(false);
    assert.strictEqual(dkHost.querySelector('.tr-warn'), null, '数字对不上不出黄条');
    const outBox = dkHost.querySelector('.dk-out');
    outBox.value = 'Price is $9.99 per tray';
    outBox.dispatchEvent({ type: 'input' });
    assert.deepStrictEqual(dkObj.warn, [], '改译文不再核对数字');
    assert.strictEqual(dkHost.querySelector('.tr-warn'), null);
    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, ['Price is $9.99 per tray'], '没有提醒时一次就放入');
  }

  // ===== 3. 右侧「AI 回复」页签不再展示数字不一致黄条或放进输入框数字告警（保留待填项柔和提示） =====
  {
    const { doc } = makeMiniDom();
    const h = makeH(doc);
    const panel = doc.createElement('aside');
    const arHost = doc.createElement('div');
    arHost.className = 'ar-host';
    panel.append(arHost);
    doc.body.append(panel);

    const inserted = [];
    const sandbox = {
      console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, Error,
      setTimeout, clearTimeout, setInterval, clearInterval,
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ fontSize: '12px' }),
      document: doc,
      window: {
        addEventListener() {},
        wa: {
          onDockClear() {},
          aiDraft() {},
          trReplyCancel() {},
          panelCopy: async () => true,
        },
      },
      $panel: panel,
      s: { panelOpen: true, panelTab: 'ai', locked: false, page: 'account', activeId: 'a1', accounts: [{ id: 'a1', name: 'Shop' }] },
      pn: { msg: '', bad: false },
      dk: {
        st: {
          accountId: 'a1', readable: 'ok', title: 'Emma', chatKey: 'aaaaaaaaaaaaaaaa',
          target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
          aiReply: true, aiOver: false, aiCtx: { last: ['Price?'], incomingSig: 'sig-1' }, aiModels: [], aiPrefs: { msgs: 20, model: 'auto' },
        },
      },
      dockManual: () => false,
      dockFetch: async () => {},
      h,
      icon: () => doc.createElement('svg'),
      kids: (...xs) => xs.flat().filter((x) => x != null && x !== false),
      rawDetail: () => null,
      refreshPanelHead() {},
      showUndo() {},
      panelInsert: async (text) => { inserted.push(text); sandbox.pn.msg = '已放进输入框'; sandbox.pn.bad = false; },
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shell/ai-reply.js'), 'utf8'), sandbox);
    const arObj = vm.runInContext('ar', sandbox);

    // 场景 A：意译导致 reply 含 100% / 价格数字而 zh 未出现对应数字，绝不渲染 .ar-num-warn，放入不弹数字告警
    sandbox.arAdopt({
      ...sandbox.dk.st,
      aiDraft: {
        turns: [
          { who: 'me', kind: 'ask', text: '不太确定，先给个参考价' },
          { who: 'ai', kind: 'draft', reply: 'Hi Emma, I am not 100% sure yet, maybe $2.53 per tray.', zh: 'Emma 你好，我暂时不太确定，可能每盒两块多。', edited: false },
        ],
        ask: '',
      },
    });
    sandbox.arRender(true);

    const warnA = arHost.querySelector('.ar-num-warn');
    assert.strictEqual(!!warnA, false, `AI 回复意译含 100% / 价格数字时绝不得渲染 .ar-num-warn，实际: ${warnA && warnA.textContent}`);
    assert.strictEqual(!!arHost.querySelector('.tr-warn'), false, 'AI 回复卡片内不得渲染数字提醒黄条');
    const putBtn = arHost.querySelector('.ar-put');
    assert(putBtn && !putBtn.disabled, '「放进输入框」按钮绝不禁用');

    await sandbox.arInsert(1);
    assert.deepStrictEqual(inserted, ['Hi Emma, I am not 100% sure yet, maybe $2.53 per tray.'], 'AI 回复必须一次点击照常放入');
    assert.strictEqual(arObj.warn, false, '意译数字不一致时放入不得弹数字告警');
    assert.strictEqual(arObj.bad, false, '非红字报错');
    assert.strictEqual(arObj.ok, true, '放入后正常成功状态');
    assert.strictEqual(arObj.msg, '已放进输入框', '放入提示应保持正常成功文案');

    // 场景 B：明确数字差异且手动编辑回复，仍绝不渲染 .ar-num-warn 或弹数字告警
    arObj.turns[1] = { who: 'ai', kind: 'draft', reply: 'Hi Emma, $2.53 per tray for 50 trays.', zh: 'Emma 你好，每盒 2.35 美金，500 盒。', edited: false };
    sandbox.arRender(true);
    const warnB = arHost.querySelector('.ar-num-warn');
    assert.strictEqual(!!warnB, false, `AI 回复数字不同时也不得出现 .ar-num-warn，实际: ${warnB && warnB.textContent}`);
    const editBox = arHost.querySelector('.ar-reply');
    editBox.value = 'Hi Emma, $2.99 per tray for 80 trays.';
    editBox.dispatchEvent({ type: 'input' });
    const warnB2 = arHost.querySelector('.ar-num-warn');
    assert.strictEqual(!!warnB2, false, `编辑 AI 回复后也不得出现 .ar-num-warn，实际: ${warnB2 && warnB2.textContent}`);
    await sandbox.arInsert(1);
    assert.strictEqual(arObj.warn, false, '编辑后放入不得弹数字告警');
    assert.strictEqual(arObj.ok, true, '编辑后放入应保持成功状态');

    // 场景 C：含【待填项】时柔和提示照常保留
    arObj.turns[1] = { who: 'ai', kind: 'draft', reply: 'Hi Emma, lead time is 【交期】.', zh: 'Emma 你好，交期是【交期】。', edited: false };
    sandbox.arRender(true);
    assert.strictEqual(!!arHost.querySelector('.ar-num-warn'), false, '待填项卡片不得出现 .ar-num-warn');
    await sandbox.arInsert(1);
    assert.strictEqual(arObj.warn, true, '含待填项时放入仍应保留柔和黄字提醒');
    assert.strictEqual(arObj.bad, false, '含待填项非红字报错');
    assert(arObj.msg.includes('含待填项'), `含待填项放入文案应保留，实际: ${arObj.msg}`);
  }

  // ===== 4. 收到消息气泡下译文仅画入 [data-wasw-tr] 且严格 textContent（无新 DOM 注入路径） =====
  {
    const { inlineEntry } = require('../src/floatcore');
    const waPage = require('../src/wa-page');
    const waSrc = fs.readFileSync(path.join(ROOT, 'src/wa-page.js'), 'utf8');
    const paintSection = waSrc.slice(waSrc.indexOf('const PAINT_CODE ='), waSrc.indexOf('const HASH ='));
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(paintSection), 'PAINT_CODE 严禁出现 innerHTML/insertAdjacentHTML 等不安全 DOM 注入');

    const eWarn = inlineEntry({ state: 'done', tr: `详情见 ${URL_X}`, warn: [URL_X] });
    assert.strictEqual(eWarn.k, 'done');
    assert.strictEqual(eWarn.w, `译文里有原文没有的内容：${URL_X}`, 'inlineEntry 应把链接提醒放到 w');

    const eMany = inlineEntry({ state: 'done', tr: 'x', warn: [URL_X, 'sales@shop.example', '4930123456', 'https://y.example/b'] });
    assert.strictEqual(eMany.w, `译文里有原文没有的内容：${URL_X}、sales@shop.example、4930123456`, '最多列 3 个');

    const eClean = inlineEntry({ state: 'done', tr: '每盒 2.53 美金', warn: [] });
    assert.deepStrictEqual(eClean, { k: 'done', t: '每盒 2.53 美金' }, '无警告时 inlineEntry 结构保持不变');

    // 用真实 PAINT_CODE 在 MiniDom 中运行（MiniNode.innerHTML setter 会直接抛错，强验证零 innerHTML）
    const { doc } = makeMiniDom();
    const main = doc.createElement('div');
    main.setAttribute('id', 'main');
    const msg = doc.createElement('div');
    msg.setAttribute('data-id', 'false_4915111111111@c.us_M1');
    const msgIn = doc.createElement('div');
    msgIn.className = 'message-in';
    const body = doc.createElement('div');
    body.className = 'copyable-text';
    body.setAttribute('data-pre-plain-text', '[10:00, 14/12/2026] Lena: ');
    const span = doc.createElement('span');
    span.className = 'selectable-text';
    span.textContent = 'I will send the details later';
    body.append(span);
    msgIn.append(body);
    msg.append(msgIn);
    main.append(msg);
    doc.body.append(main);

    const xssWarn = '译文里有原文没有的内容：<img src=x onerror=alert(1)>';
    const code = waPage.PAINT_CODE(
      [{ id: 'false_4915111111111@c.us_M1', h: '0123456789abcdef', k: 'done', t: `详情见 ${URL_X}`, b: '', c: 0, o: 0, w: xssWarn }],
      { light: { fsS: '12px', fsM: '14px', rS: '6px', text: '#60646c', strong: '#1c2024', line: '#d9d9e0', bad: '#ce2c31', warn: '#ab6400', warnBg: '#fff7c2', warnLine: '#e9c162', btn: '#e8e8ec', btnHover: '#e0e1e6', focus: '#5eb1ef' }, dark: {} }
    );
    const paintCtx = {
      window: { addEventListener() {} },
      document: doc,
      CSS: { escape: (s) => s },
      getComputedStyle: () => ({ color: 'rgb(17, 27, 33)', overflowY: 'visible', flexDirection: 'column', position: 'static', display: 'block' }),
      NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
      Map, Set, Array, Object, String, Number, Math, JSON, RegExp,
    };
    vm.createContext(paintCtx);
    vm.runInContext(code, paintCtx);

    const trNodes = doc.querySelectorAll('[data-wasw-tr]');
    assert.strictEqual(trNodes.length, 1, '只能存在一个 [data-wasw-tr] 块');
    const warnNodes = doc.querySelectorAll('[data-wasw-warn]');
    assert.strictEqual(warnNodes.length, 1, '应画出一个 [data-wasw-warn]');
    assert.strictEqual(warnNodes[0].parentElement, trNodes[0], '警告元素必须严格画在现有 [data-wasw-tr] 块内部，不得开辟新 DOM 注入路径');
    assert.strictEqual(warnNodes[0].textContent, xssWarn, '必须严格走 textContent，原样保留文本');
    assert.strictEqual(warnNodes[0].querySelector('img'), null, '严禁解析 HTML 标签');
  }

  // ===== 5. [B-2] AI 回复待填槽位填值与失焦回填 v.zh 正常且无 .ar-num-warn，.lite-tr .tr-warn 保持 user-select: none =====
  {
    const css = fs.readFileSync(path.join(ROOT, 'src/shell/shell.css'), 'utf8');
    const liteRule = /\.lite-tr\s+\.tr-warn\s*\{([^}]*)\}/.exec(css);
    assert(liteRule && /user-select:\s*none/.test(liteRule[1]), '[I-1] .lite-tr .tr-warn 必须为 user-select: none');

    const { doc } = makeMiniDom();
    const h = makeH(doc);
    const panel = doc.createElement('aside');
    const arHost = doc.createElement('div');
    arHost.className = 'ar-host';
    panel.append(arHost);
    doc.body.append(panel);

    const sandbox = {
      console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, Error,
      setTimeout, clearTimeout, setInterval, clearInterval,
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ fontSize: '12px' }),
      document: doc,
      window: { addEventListener() {}, wa: { onDockClear() {}, aiDraft() {}, trReplyCancel() {}, panelCopy: async () => true } },
      $panel: panel,
      s: { panelOpen: true, panelTab: 'ai', locked: false, page: 'account', activeId: 'a1', accounts: [{ id: 'a1', name: 'Shop' }] },
      pn: { msg: '', bad: false },
      dk: {
        st: {
          accountId: 'a1', readable: 'ok', title: 'Emma', chatKey: 'aaaaaaaaaaaaaaaa',
          target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
          aiReply: true, aiOver: false, aiCtx: { last: ['Price?'], incomingSig: 'sig-1' }, aiModels: [], aiPrefs: { msgs: 20, model: 'auto' },
        },
      },
      dockManual: () => false,
      dockFetch: async () => {},
      h,
      icon: () => doc.createElement('svg'),
      kids: (...xs) => xs.flat().filter((x) => x != null && x !== false),
      rawDetail: () => null,
      refreshPanelHead() {},
      showUndo() {},
      panelInsert: async () => {},
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shell/ai-reply.js'), 'utf8'), sandbox);

    sandbox.arAdopt({
      ...sandbox.dk.st,
      aiDraft: {
        turns: [
          { who: 'me', kind: 'ask', text: '报价' },
          { who: 'ai', kind: 'draft', reply: 'Production takes 【交期】 and price is 【价格】.', zh: '生产需要【交期】，单价是【价格】。', edited: false },
        ],
        ask: '',
      },
    });
    sandbox.arRender(true);
    const replyBox = arHost.querySelector('.ar-reply');
    assert.strictEqual(arHost.querySelector('.ar-num-warn'), null, '[B-2] 初始待填卡不应有黄条');
    // 点进【交期】槽位并输入 5 days：inGap 期间不得闪出误报黄条
    sandbox.arGapPick(1, 0, replyBox);
    replyBox.value = replyBox.value.replace('【交期】', '5 days');
    replyBox.dispatchEvent({ type: 'input' });
    assert.strictEqual(!!arHost.querySelector('.ar-num-warn'), false, '[B-2] 填写【交期】槽位期间（inGap）不得闪出假阳性黄条');
    // 失焦触发 arGapEnd 同步 v.zh 后，中文回填正常且仍无 .ar-num-warn
    replyBox.dispatchEvent({ type: 'blur' });
    assert.strictEqual(!!arHost.querySelector('.ar-num-warn'), false, '[B-2] arGapEnd 同步 v.zh 后不得出现 .ar-num-warn');
    assert.strictEqual(arHost.querySelector('.ar-zh').textContent, '生产需要5 days，单价是【价格】。', '[B-2] arGapEnd 应正常回填 v.zh');
  }

  // ===== 6. [I-1] 气泡警告条 user-select: none + 选区仅落警告条不弹浮窗 + lite.js setTr 去重含 e.w =====
  {
    const waPage = require('../src/wa-page');
    const cssCode = waPage.PAINT_CODE([], { light: { fsS: '12px', fsM: '14px', rS: '6px', text: '#000', strong: '#000', line: '#000', bad: '#000', warn: '#000', warnBg: '#000', warnLine: '#000', btn: '#000', btnHover: '#000', focus: '#000' }, dark: {} });
    assert(/\[data-wasw-tr\]\s+\[data-wasw-warn\][^}]*user-select:\s*none/.test(cssCode), '[I-1] TR_CSS 必须给 [data-wasw-warn] 设 user-select: none');

    // 验证 SELECTION_CODE 在选区仅落入 [data-wasw-warn] 时返回 null（绝不回退 sel.toString()）
    const { doc } = makeMiniDom();
    const main = doc.createElement('div');
    main.setAttribute('id', 'main');
    const msg = doc.createElement('div');
    msg.setAttribute('data-id', 'false_4915111111111@c.us_M1');
    const trBlk = doc.createElement('div');
    trBlk.setAttribute('data-wasw-tr', '');
    trBlk.appendChild(`详情见 ${URL_X}`);
    const warnDiv = doc.createElement('div');
    warnDiv.setAttribute('data-wasw-warn', '');
    warnDiv.textContent = `译文里有原文没有的内容：${URL_X}`;
    trBlk.appendChild(warnDiv);
    msg.appendChild(trBlk);
    main.appendChild(msg);
    doc.body.appendChild(main);

    const warnTextNode = warnDiv.firstChild;
    const fakeRange = {
      commonAncestorContainer: warnDiv,
      startContainer: warnTextNode,
      startOffset: 0,
      endContainer: warnTextNode,
      endOffset: warnTextNode.data.length,
      intersectsNode: (n) => n === warnTextNode || n === warnDiv,
      getClientRects: () => [{ left: 10, top: 10, width: 80, height: 16 }],
    };
    const selCtx = {
      document: {
        ...doc,
        getSelection: () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => fakeRange, toString: () => warnTextNode.data }),
        createTreeWalker: (root) => {
          const nodes = [];
          const walk = (n) => { for (const c of n.childNodes) { nodes.push(c); walk(c); } };
          walk(root);
          let idx = -1;
          return { nextNode: () => (++idx < nodes.length ? nodes[idx] : null) };
        },
      },
      NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
      innerWidth: 1200,
      innerHeight: 800,
      Set, Array, String,
    };
    vm.createContext(selCtx);
    const selRes = vm.runInContext(waPage.SELECTION_CODE, selCtx);
    assert.strictEqual(selRes, null, `[I-1] 选区仅落在 [data-wasw-warn] 时 SELECTION_CODE 必须返回 null，实际: ${JSON.stringify(selRes)}`);

    // lite.js setTr 去重 key 必须包含 e.w
    const liteSrc = fs.readFileSync(path.join(ROOT, 'src/shell/lite.js'), 'utf8');
    const setTrFn = /function setTr\(list\)\s*\{[\s\S]*?\n  \}/.exec(liteSrc);
    assert(setTrFn && /e\.w/.test(setTrFn[0]), '[I-1] lite.js setTr(list) 去重 key 必须包含 e.w');
  }

  // ===== 7. [I-3] 采用纠错建议时刷新提醒（dock.js + floatcore.js） =====
  {
    // 7a) dock.js：手动改过的译文点「纠错」返回带链接的建议 -> 点「采用」必须刷新 dk.warn 并重置 dk.warnAck
    const { sandbox, dkObj, dkHost, inserted } = makeDock(async () => ({ text: `Price is $2.35, details at ${URL_X}`, warn: [URL_X] }));
    Object.assign(dkObj, { text: '每盒 2.35 美金', src: '每盒 2.35 美金', out: 'Price is $2.35', edited: true, warn: [], warnAck: true });
    await sandbox.dockFix();
    assert.strictEqual(dkObj.suggest, `Price is $2.35, details at ${URL_X}`);
    const takeBtn = dkHost.querySelectorAll('.dk-suggest button').find((b) => b.textContent === '采用');
    assert(takeBtn, '[I-3] 应渲染「采用」按钮');
    takeBtn.click();
    assert.deepStrictEqual(dkObj.warn, [URL_X], `[I-3] dock 采用纠错建议后必须刷新 dk.warn，实际: ${JSON.stringify(dkObj.warn)}`);
    assert.strictEqual(dkObj.warnAck, false, '[I-3] dock 采用纠错建议后必须重置 dk.warnAck');
    assert.strictEqual(dkHost.querySelector('.tr-warn').textContent, `原文没有：${URL_X}`);
    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '[I-3] 采用带提醒的建议后第一次点放入应先出提醒');
  }
  {
    // 7b) dock.js：建议没有提醒（只是数字不一样）-> 采用后旧提醒清掉，不重算数字
    const { sandbox, dkObj, dkHost, inserted } = makeDock(async () => ({ text: 'Price is $2.53 per tray', warn: [] }));
    Object.assign(dkObj, { text: '每盒 2.35 美金', src: '每盒 2.35 美金', out: `Price is $2.35 ${URL_X}`, edited: true, warn: [URL_X], warnAck: true });
    await sandbox.dockFix();
    dkHost.querySelectorAll('.dk-suggest button').find((b) => b.textContent === '采用').click();
    assert.deepStrictEqual(dkObj.warn, [], `采用没有提醒的建议后 dk.warn 应为空，实际: ${JSON.stringify(dkObj.warn)}`);
    assert.strictEqual(dkHost.querySelector('.tr-warn'), null);
    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, ['Price is $2.53 per tray'], '没有提醒时一次就放入');
  }
  {
    // 7c) floatcore.js：手动改过的收到消息，纠错建议带链接 -> suggestion(take=true) 用建议的提醒
    const { FloatCore, msgHash } = require('../src/floatcore');
    const mkFc = (fixWarn) => new FloatCore({
      translate: async (_text, o) => (o && o.fix
        ? { text: `每盒 2.53 美金 ${URL_X}`, warn: fixWarn }
        : { text: '每盒 2.35 美金', warn: [] }),
    });
    for (const [fixWarn, want] of [[[URL_X], [URL_X]], [[], []]]) {
      const fc = mkFc(fixWarn);
      const mId = 'false_4915111111111@c.us_F1';
      fc.ingest('a1', { title: 'Lena', msgs: [{ id: mId, out: false, text: 'Price is $2.35 per tray' }] }, { auto: true, dailyCap: 500 });
      await new Promise((r) => setTimeout(r, 30));
      const h1 = msgHash('a1', mId);
      fc.edit('a1', h1, '每盒 2.35 美元');
      fc.manual('a1', h1, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(fc.suggestion('a1', h1, true), true);
      const itAfter = fc.viewOf('a1').items.find((x) => x.h === h1);
      assert(itAfter, '应找到这条');
      assert.deepStrictEqual(itAfter.warn, want, `[I-3] floatcore 采用纠错建议后 item.warn，实际: ${JSON.stringify(itAfter.warn)}`);
    }
  }

  // ===== 8. 从磁盘恢复的译文不带提醒（数字不再重算） =====
  {
    const { FloatCore, hashOf, msgHash, inlineEntry } = require('../src/floatcore');
    const { TrStore, textKey } = require('../src/trstore');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-trwarn-restore-'));
    try {
      const store = new TrStore(dir);
      const chat = '4915111111111@c.us';
      const ck = hashOf('a1', `chat|${chat}`);
      const mOldId = `false_${chat}_OLD1`;
      const mCurId = `false_${chat}_CUR1`;
      const hOld = msgHash('a1', mOldId);
      const oldText = 'Price is $2.35 for 500 trays';
      const curText = 'Total 12mm lashes';
      // 以前记下的译文：数字对不上，还多了链接
      store.putKey('a1', ck, textKey(oldText), { tr: `50 盒每盒 2.53 美金 ${URL_X}`, text: oldText, edited: false });
      store.putKey('a1', ck, textKey(curText), { tr: '共 15mm 睫毛', text: curText, edited: false });
      store.putView('a1', ck, [{ h: hOld, k: textKey(oldText), t: '09:00' }]);

      const fc = new FloatCore({ store, translate: async () => ({ text: '不应调模型', warn: [] }) });
      fc.ingest('a1', { title: 'Lena', msgs: [{ id: mCurId, out: false, text: curText }] }, { auto: false, dailyCap: 500 });
      const items = fc.viewOf('a1').items;
      const curIt = items.find((x) => x.h === msgHash('a1', mCurId));
      const oldIt = items.find((x) => x.h === hOld);
      assert(curIt && curIt.state === 'done' && curIt.tr === '共 15mm 睫毛', `ingest 应命中磁盘缓存，实际: ${JSON.stringify(curIt)}`);
      assert.deepStrictEqual(curIt.warn, [], `ingest 命中磁盘缓存不带提醒，实际: ${JSON.stringify(curIt.warn)}`);
      assert(oldIt && oldIt.state === 'done', `restore 应恢复旧消息，实际: ${JSON.stringify(oldIt)}`);
      assert.deepStrictEqual(oldIt.warn, [], `restore 从磁盘恢复不带提醒，实际: ${JSON.stringify(oldIt.warn)}`);
      assert.strictEqual(inlineEntry(curIt).w, undefined);
      assert.strictEqual(inlineEntry(oldIt).w, undefined);
      // 往上翻从磁盘恢复也一样
      const mHistId = `false_${chat}_HIST1`;
      const histText = 'MOQ is 500 trays';
      store.putKey('a1', ck, textKey(histText), { tr: '起订量 50 盒', text: histText, edited: false });
      const histMap = fc.history('a1', [{ id: mHistId, out: false, text: histText }]);
      const histIt = histMap.get(msgHash('a1', mHistId));
      assert(histIt && histIt.tr === '起订量 50 盒', `histItem 应从磁盘恢复，实际: ${JSON.stringify(histIt)}`);
      assert.deepStrictEqual(histIt.warn, []);
      assert.strictEqual(inlineEntry(histIt).w, undefined, '往上翻恢复的译文不带提醒');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ===== 9. 数字核对已经彻底拿掉 =====
  {
    assert(!fs.existsSync(path.join(ROOT, 'src/number-check.js')), 'src/number-check.js 应已删除');
    const html = fs.readFileSync(path.join(ROOT, 'src/shell/index.html'), 'utf8');
    assert(!/number-check/.test(html), 'index.html 不应再加载 number-check.js');
    assert.strictEqual(T.translationWarns, undefined, 'translate.js 不应再导出 translationWarns');
  }

  console.log('翻译提醒自检（链接、电话、邮箱提醒，缓存重算与隔离，翻译页签两次点击，气泡 textContent，采用建议，磁盘恢复，数字核对已去掉）：全部通过');
})().catch((e) => { console.error(e); process.exit(1); });
