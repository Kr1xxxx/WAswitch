// #35 纯本地确定性数字核对行为验收自检（零外部依赖、零 AI 费用、无 Electron 窗口）：
// 1) 零误报矩阵：行业规格、时间/日期/URL/邮箱/手机号/订单号/序号、欧陆与英美小数千分位、西语歧义、中英文量级、去量词、单 1 跳过；
// 2) 必报矩阵：价格篡改、数量错位、规格篡改、de->zh 千分位误读小数；
// 3) translate.js + outcache.js 缓存命中同步重算且保留 PR #489 上下文隔离；
// 4) UI 链路：翻译页签 dk.warn 二次确认、收到消息气泡仅画入 [data-wasw-tr] 且严格 textContent，AI 回复不再展示数字不一致黄条或放进输入框数字告警。
// 用法：node scripts/check-number-check.js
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

(async () => {
  // ===== 1. 加载纯本地数字核对模块 =====
  const NC = require('../src/number-check');
  assert.strictEqual(typeof NC.checkNumbers, 'function', '应导出 checkNumbers');
  assert.strictEqual(typeof NC.numberWarn, 'function', '应导出 numberWarn');

  // ===== 2. 零误报矩阵（不报） =====
  const okCases = [
    // 美睫/假发行业规格
    ['Need 0.07mm lashes', '需要 0.07mm 睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['We want 12mm trays', '我们要 12mm 的密排', { sourceLang: 'en', targetLang: 'zh' }],
    ['We want 12mm trays', '我们要 12 毫米的密排', { sourceLang: 'en', targetLang: 'zh' }],
    ['3D and 10D premade fans', '3D 和 10D 预制开花睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['0.07mm D curl lashes', '0.07mm D 卷睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['C/CC/D curl mix trays', 'C/CC/D 卷度混装密排', { sourceLang: 'en', targetLang: 'zh' }],
    ['Length 8-15mm mix', '长度 8-15mm 混装', { sourceLang: 'en', targetLang: 'zh' }],
    ['Length 8-15mm mix', '长度 8 到 15 毫米混装', { sourceLang: 'en', targetLang: 'zh' }],
    ['Yes, 60 pcs in 18" and 40 pcs in 20".', '可以的，18 寸 60 顶加 20 寸 40 顶。', { sourceLang: 'en', targetLang: 'zh' }],
    ['Gibt es die Perücke in 24 Zoll?', '这款头套有 24 英寸的吗？', { sourceLang: 'de', targetLang: 'zh' }],
    ['13×4 Lace Front Wig', '13x4 前蕾丝头套', { sourceLang: 'en', targetLang: 'zh' }],
    // 严格跳过噪声
    ['Call me at 10:30 tomorrow', '明天上午十点半联系我', { sourceLang: 'en', targetLang: 'zh' }],
    ['Ship date 2026-12-14', '发货日期 2026年12月14日', { sourceLang: 'en', targetLang: 'zh' }],
    ['Ship date 14/12/2026', '发货日期下周一', { sourceLang: 'en', targetLang: 'zh' }],
    ['My phone is +1 415 555 0100', '我的电话已发您', { sourceLang: 'en', targetLang: 'zh' }],
    ['Phone 13812345678', '手机号已发', { sourceLang: 'zh', targetLang: 'en' }],
    ['Item #12 is ready', '第12款准备好了', { sourceLang: 'en', targetLang: 'zh' }],
    ['Please check #1 and No.3', '请核对第一和第三条', { sourceLang: 'en', targetLang: 'zh' }],
    ['Order ORD20261214 shipped', '订单已发出', { sourceLang: 'en', targetLang: 'zh' }],
    ['Tracking 20261214008899 sent', '单号已发给您', { sourceLang: 'en', targetLang: 'zh' }],
    ['See https://example.com/item/8899?p=2', '请查看官网链接', { sourceLang: 'en', targetLang: 'zh' }],
    ['Email sales2026@salon.de please', '请发邮件给销售', { sourceLang: 'en', targetLang: 'zh' }],
    ['Super, und Nummer 2 in Naturschwarz?', '太好了，2 号有自然黑吗？', { sourceLang: 'de', targetLang: 'zh' }],
    // 语言区小数点与千分位
    ['Wir brauchen 1.500 Boxen', '我们需要 1,500 盒', { sourceLang: 'de', targetLang: 'zh' }],
    ['Wir brauchen 1.500 Boxen', '我们需要 1500 盒', { sourceLang: 'de', targetLang: 'zh' }],
    ['Der Preis ist 2,35 EUR', '价格是 2.35 欧元', { sourceLang: 'de', targetLang: 'zh' }],
    // 西语歧义 1,500 两种解释均一致
    ['Necesitamos 1,500 unidades', '我们需要 1500 个', { sourceLang: 'es', targetLang: 'zh' }],
    ['Necesitamos 1,500 kg', '我们需要 1.5 公斤', { sourceLang: 'es', targetLang: 'zh' }],
    // 中英文量级换算、去量词与跳过单个 1
    ['我们需要 5千 盒', 'We need 5000 boxes', { sourceLang: 'zh', targetLang: 'en' }],
    ['总计 1.2万 件', 'Total 12000 pcs', { sourceLang: 'zh', targetLang: 'en' }],
    ['MOQ is 1.5k trays', '起订量 1500 盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['500盒现货', '500 boxes in stock', { sourceLang: 'zh', targetLang: 'en' }],
    ['Send me 1 sample', '给我寄一个样品', { sourceLang: 'en', targetLang: 'zh' }],
    ['1', 'one', { sourceLang: 'en', targetLang: 'en' }],
    ['给我发1盒样品', 'Please send me one sample box', { sourceLang: 'zh', targetLang: 'en' }],
    // [I-2] R1 4 类外贸/美睫/假发高频误报回归
    ['Need 500, 12mm', '我们需要 500 盒 12mm', { sourceLang: 'en', targetLang: 'zh' }],
    ['Order 200, 18 inch', '订 200 顶 18 寸', { sourceLang: 'en', targetLang: 'zh' }],
    ['Price 25, 18 inch', '价格 25 美金，18 英寸', { sourceLang: 'en', targetLang: 'zh' }],
    ['1, 12mm', '一盒 12mm', { sourceLang: 'en', targetLang: 'zh' }],
    ['We need 10/12 mm lashes', '我们需要 10/12mm 睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['Mix 8/10/12 mm', '混装 8/10/12mm', { sourceLang: 'en', targetLang: 'zh' }],
    ['Le total est 12 500 000 €', '总计 1250 万欧元', { sourceLang: 'fr', targetLang: 'zh' }],
    ['Le total est 12 500 000', '总计 12,500,000', { sourceLang: 'fr', targetLang: 'zh' }],
    ["C'est la courbe d'apprentissage", '这是学习曲线', { sourceLang: 'fr', targetLang: 'zh' }],
    ['0.07 D 12mm', '0.07 D卷 12mm', { sourceLang: 'en', targetLang: 'zh' }],
    ['0.07 D curl 12mm', '0.07mm D卷 12mm', { sourceLang: 'en', targetLang: 'zh' }],
    ['Need #613 wig', '需要 613 头套', { sourceLang: 'en', targetLang: 'zh' }],
    // [R2 I-1] 常规短消息（<= 64 token）贪心桶锁定后全量 Kuhn 重算防误报
    ['We need 12/14mm and 12 trays', '我们需要 12mm 和 14mm，共 12 盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['10/12/14mm, 10 boxes and 12 boxes', '10mm、12mm、14mm，10 盒和 12 盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['单价 $1.5，总计 $1500', '1,500 cajas a 1,5', { sourceLang: 'zh', targetLang: 'es' }],
    ['$1.5 each, total $1500', 'Total 1,500, cada uno 1,5', { sourceLang: 'en', targetLang: 'es' }],
    // [R2 I-2] 欧陆逗号小数美睫粗度简写 & 3 位假发色号（#613 <-> 613号/613号色）双向零误报
    ['0,07 D 12mm', '0.07mm D卷 12mm', { sourceLang: 'de', targetLang: 'zh' }],
    ['0,07mm D 12mm', '0.07mm D卷 12mm', { sourceLang: 'de', targetLang: 'zh' }],
    ['0,07 D Schwung 12mm', '0.07mm D卷 12mm', { sourceLang: 'de', targetLang: 'zh' }],
    ['0,07 courbure D 12mm', '0.07mm D卷 12mm', { sourceLang: 'fr', targetLang: 'zh' }],
    ['Need #613 wig', '需要 613 号假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['Need #613 wig', '需要 613号色头套', { sourceLang: 'en', targetLang: 'zh' }],
    ['需要 613 号假发', 'Need #613 wig', { sourceLang: 'zh', targetLang: 'en' }],
    ['需要 613号色头套', 'Need 613 wig', { sourceLang: 'zh', targetLang: 'en' }],
    // [审计 3] 中文数字与英文序数（软数字）：只抵消另一边同值同类的数字，自己不报
    ['2 boxes', '两盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['两盒', '2 boxes', { sourceLang: 'zh', targetLang: 'en' }],
    ['in 2 weeks', '两周内', { sourceLang: 'en', targetLang: 'zh' }],
    ['buy 3 get 1 free', '买三送一', { sourceLang: 'en', targetLang: 'zh' }],
    ['the 2nd batch', '第二批', { sourceLang: 'en', targetLang: 'zh' }],
    ['第二批', 'the 2nd batch', { sourceLang: 'zh', targetLang: 'en' }],
    ['ship by the 15th', '15号前发货', { sourceLang: 'en', targetLang: 'zh' }],
    ['15号前发货', 'ship by the 15th', { sourceLang: 'zh', targetLang: 'en' }],
    ['ship by the 15th', '15日前发货', { sourceLang: 'en', targetLang: 'zh' }],
    ['15日前发货', 'ship by the 15th', { sourceLang: 'zh', targetLang: 'en' }],
    ['3rd floor', '三楼', { sourceLang: 'en', targetLang: 'zh' }],
    ['十分感谢', 'thanks a lot', { sourceLang: 'zh', targetLang: 'en' }],
    ['2 boxes', '俩盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['15 boxes', '十五盒', { sourceLang: 'en', targetLang: 'zh' }],
    ['20 pcs', '二十件', { sourceLang: 'en', targetLang: 'zh' }],
    ['300 pcs', '三百件', { sourceLang: 'en', targetLang: 'zh' }],
    ['1200 pcs', '一千二件', { sourceLang: 'en', targetLang: 'zh' }],
    ['25000 pcs', '两万五件', { sourceLang: 'en', targetLang: 'zh' }],
    ['2005 pcs', '两千零五件', { sourceLang: 'en', targetLang: 'zh' }],
    ['model 2026', '二零二六款', { sourceLang: 'en', targetLang: 'zh' }],
    ['12 trays', '十二盘', { sourceLang: 'en', targetLang: 'zh' }],
    ['2mm', '两毫米', { sourceLang: 'en', targetLang: 'zh' }],
    ['3000 RMB', '三千元', { sourceLang: 'en', targetLang: 'zh' }],
    ['the 1st and 2nd', '第一和第二', { sourceLang: 'en', targetLang: 'zh' }],
    // [审计 7] 同一币种不同写法一致；货币对裸数字照旧一致
    ['3000 元', '3000 RMB', { sourceLang: 'zh', targetLang: 'en' }],
    ['3000 RMB', '3000 元', { sourceLang: 'en', targetLang: 'zh' }],
    ['3000 元', '¥3000', { sourceLang: 'zh', targetLang: 'en' }],
    ['¥3000', '3000 元', { sourceLang: 'en', targetLang: 'zh' }],
    ['3000 元', 'CNY 3000', { sourceLang: 'zh', targetLang: 'en' }],
    ['CNY 3000', '3000 元', { sourceLang: 'en', targetLang: 'zh' }],
    ['3000 块', '¥3000', { sourceLang: 'zh', targetLang: 'en' }],
    ['¥3000', '3000 块', { sourceLang: 'en', targetLang: 'zh' }],
    ['3000 人民币', '￥3000', { sourceLang: 'zh', targetLang: 'en' }],
    ['报价 5', '$5', { sourceLang: 'zh', targetLang: 'en' }],
    ['$5', '报价 5', { sourceLang: 'en', targetLang: 'zh' }],
    // [审计 7 复审] 并排写的两种货币各归各的数字，不能把下一个数字的货币当成上一个的后置货币
    ...[
      ['$5 ¥35', '5美元 35元'],
      ['USD 100 RMB 700', '100美元 700人民币'],
      ['FOB USD 2.35 RMB 17', 'FOB 2.35美元 17元'],
      ['$100 €90 £80', '100美元 90欧元 80英镑'],
      ['100 USD 90 EUR', '100美元 90欧元'],
      ['5€ 10 $', '5欧元 10美元'],
    ].flatMap(([en, zh]) => [
      [en, zh, { sourceLang: 'en', targetLang: 'zh' }],
      [zh, en, { sourceLang: 'zh', targetLang: 'en' }],
    ]),
    // 序数后缀要和数字对得上，100st / 500St.（Stück）仍是普通数字
    ['100st', '100 件', { sourceLang: 'de', targetLang: 'zh' }],
    ['3000 元2箱', '3000 RMB, 2 cartons', { sourceLang: 'zh', targetLang: 'en' }],
    // [合并审计] NT$ / HK$ / A$ 等是各自的币种；$、dollars 与单独的「元」「块」说不准是哪国，不和对得上的币种报
    ...[
      ['NT$500', '新台币500元'],
      ['NT$500', '500元'],
      ['HK$500', '港币500元'],
      ['A$500', '澳币500元'],
      ['500 dollars', '500元'],
      ['$5 per box', '5块一盒'],
      ['C$5', '5加元'],
      ['S$5', '5新加坡元'],
      ['R$5', '5雷亚尔'],
      ['MX$5', '5墨西哥比索'],
      ['HKD 500', '500港元'],
      ['TWD 500', '500台币'],
    ].flatMap(([en, zh]) => [
      [en, zh, { sourceLang: 'en', targetLang: 'zh' }],
      [zh, en, { sourceLang: 'zh', targetLang: 'en' }],
    ]),
    ['the 11th and the 21st', '11日和21日', { sourceLang: 'en', targetLang: 'zh' }],
    // 「数字-单词」（16-inch、2-day）照常比对；订单 #2085、No. 135、第3款、PO-4471 里的数字当任意单位的软数字，抵消另一边同值的数字
    ...[
      ['I ordered a 16-inch wig (Order #2085) and want to swap it for an 18-inch one', '我订了一顶16英寸的假发（订单号2085），想换成18英寸的'],
      ['invoice #2231', '发票号2231'],
      ['No. 135 style', '135号款'],
    ].flatMap(([en, zh]) => [
      [en, zh, { sourceLang: 'en', targetLang: 'zh' }],
      [zh, en, { sourceLang: 'zh', targetLang: 'en' }],
    ]),
    ['16-inches long', '16英寸长', { sourceLang: 'en', targetLang: 'zh' }],
    ['12-mm lashes', '12毫米睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['0.07-mm thickness', '0.07毫米粗', { sourceLang: 'en', targetLang: 'zh' }],
    ['18-Zoll Perücke', '18英寸假发', { sourceLang: 'de', targetLang: 'zh' }],
    ['3-D lashes', '3D睫毛', { sourceLang: 'en', targetLang: 'zh' }],
    ['13x4-inch lace', '13x4英寸蕾丝', { sourceLang: 'en', targetLang: 'zh' }],
    ['16-18-inch wigs', '16-18英寸假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['a 5-kg box', '一箱5公斤', { sourceLang: 'en', targetLang: 'zh' }],
    ['2-day shipping', '2天送达', { sourceLang: 'en', targetLang: 'zh' }],
    ['24-hour support', '24小时客服', { sourceLang: 'en', targetLang: 'zh' }],
    ['a 3-pack', '3件装', { sourceLang: 'en', targetLang: 'zh' }],
    ['30-day returns', '30天退货', { sourceLang: 'en', targetLang: 'zh' }],
    ['150-density wig', '150密度假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['24h support', '24小时客服', { sourceLang: 'en', targetLang: 'zh' }],
    ['2-in-1 glue', '2合1胶水', { sourceLang: 'en', targetLang: 'zh' }],
    ['Order #2085', '2085号订单', { sourceLang: 'en', targetLang: 'zh' }],
    ['ticket #88', '工单88', { sourceLang: 'en', targetLang: 'zh' }],
    ['第3款', 'style 3', { sourceLang: 'zh', targetLang: 'en' }],
    ['PO-4471', '采购单4471', { sourceLang: 'en', targetLang: 'zh' }],
    ['pedido #2085', '订单号2085', { sourceLang: 'es', targetLang: 'zh' }],
    // 英寸的其他写法
    ['16in wig', '16英寸假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['16英寸', '16 pulgadas', { sourceLang: 'zh', targetLang: 'es' }],
    ['16英寸', '16 pouces', { sourceLang: 'zh', targetLang: 'fr' }],
    ['16吋假发', '16-inch wig', { sourceLang: 'zh', targetLang: 'en' }],
    // 千分位与单位同在
    ['1,500 pcs of 16-inch wigs', '1500顶16英寸假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['$1,467.50 for 16-inch', '16英寸的1467.50美元', { sourceLang: 'en', targetLang: 'zh' }],
    // 隔着空格的 in 不是英寸
    ['16 in stock', '有16件现货', { sourceLang: 'en', targetLang: 'zh' }],
    // 月和日用连字符连着的写法也是日期
    ['Ship on 15-Dec', '12月15日发货', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA 5-Jan', '预计1月5日到', { sourceLang: 'en', targetLang: 'zh' }],
    ['3-May', '5月3日', { sourceLang: 'en', targetLang: 'zh' }],
    ['Ship on 15-Dec-2026', '2026年12月15日发货', { sourceLang: 'en', targetLang: 'zh' }],
    // 百分比的文字写法：percent、Prozent、pour cent、por ciento、百分之
    ['30 percent deposit', '30%定金', { sourceLang: 'en', targetLang: 'zh' }],
    ['30% deposit', '百分之30定金', { sourceLang: 'en', targetLang: 'zh' }],
    ['30% deposit', '百分之三十定金', { sourceLang: 'en', targetLang: 'zh' }],
    ['30 Prozent Anzahlung', '30%定金', { sourceLang: 'de', targetLang: 'zh' }],
    ['pay 50-percent deposit', '付50%定金', { sourceLang: 'en', targetLang: 'zh' }],
    ['30 pour cent', '30%', { sourceLang: 'fr', targetLang: 'zh' }],
    ['30 por ciento', '30%', { sourceLang: 'es', targetLang: 'zh' }],
    ['定金百分之30，尾款百分之70', '30% deposit, 70% balance', { sourceLang: 'zh', targetLang: 'en' }],
    ['30% deposit, 70% balance', '定金百分之30，尾款百分之70', { sourceLang: 'en', targetLang: 'zh' }],
    // 连字符日期（两位年份、年份在前、其他语言的月份）不出数字
    ['Dec-15', '12月15日', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA 15-Dec-26', '预计12月15日到', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA 15-Dec-26', '预计26年12月15日到', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA Dec-15-26', '预计12月15日到', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA 2026-Dec-15', '预计2026年12月15日到', { sourceLang: 'en', targetLang: 'zh' }],
    ['ETA 2026-Dec', '预计2026年12月', { sourceLang: 'en', targetLang: 'zh' }],
    ['Envío el 15-dic', '12月15日发货', { sourceLang: 'es', targetLang: 'zh' }],
    ['Entrega 3-ene', '1月3日送达', { sourceLang: 'es', targetLang: 'zh' }],
    ['Consegna 15-dic', '12月15日送达', { sourceLang: 'it', targetLang: 'zh' }],
    ['Entrega 15-dez', '12月15日送达', { sourceLang: 'pt', targetLang: 'zh' }],
    ['Lieferung am 15-Dez', '12月15日送达', { sourceLang: 'de', targetLang: 'zh' }],
    ['Lieferung 15-Okt', '10月15日送达', { sourceLang: 'de', targetLang: 'zh' }],
    ['Lieferung 15-Mär', '3月15日送达', { sourceLang: 'de', targetLang: 'zh' }],
    ['livraison 15-mai', '5月15日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['Livraison 3-févr', '2月3日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['Livraison le 15-déc', '12月15日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    // 「双」当 2：双色 = 2-tone
    ['2-tone ombre wig', '双色渐变假发', { sourceLang: 'en', targetLang: 'zh' }],
    ['2-way stretch', '双向弹力', { sourceLang: 'en', targetLang: 'zh' }],
    ['2 tone', '双色', { sourceLang: 'en', targetLang: 'zh' }],
    // 贴着汉字的连字符日期、不带重音或别的拼法的月份
    ['ETA 15-Dec-26', '预计15-Dec-26到', { sourceLang: 'en', targetLang: 'zh' }],
    ['code 15-Dec-2026-A', '代码15-Dec-2026-A', { sourceLang: 'en', targetLang: 'zh' }],
    ['livraison le 15-decembre', '12月15日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['livraison 3-fevr', '2月3日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['livraison 15-fevrier', '2月15日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['livraison 15-aout', '8月15日送达', { sourceLang: 'fr', targetLang: 'zh' }],
    ['entrega 15-marco', '3月15日送达', { sourceLang: 'pt', targetLang: 'zh' }],
    ['Lieferung 15-Maerz', '3月15日送达', { sourceLang: 'de', targetLang: 'zh' }],
    ['consegna 15-febb', '2月15日送达', { sourceLang: 'it', targetLang: 'zh' }],
    ['3-set bundle', '3套装', { sourceLang: 'en', targetLang: 'zh' }],
  ];
  for (const [src, dst, opts] of okCases) {
    const res = NC.checkNumbers(src, dst, opts);
    assert.strictEqual(res.ok, true, `零误报失败: "${src}" <-> "${dst}" (${JSON.stringify(opts)}) 误报了 ${JSON.stringify(res)}`);
    assert.strictEqual(res.message, '');
  }

  // ===== 3. 必报矩阵 =====
  const badCases = [
    ['Price is $2.35', 'Price is $2.53', { sourceLang: 'en', targetLang: 'en' }, ['2.35', '2.53']],
    ['每盒 2.35 美金', '2,53 EUR pro Box', { sourceLang: 'zh', targetLang: 'de' }, ['2.35', '2,53']],
    ['500 boxes', '50 盒', { sourceLang: 'en', targetLang: 'zh' }, ['500', '50']],
    ['12mm lashes', '15mm 睫毛', { sourceLang: 'en', targetLang: 'zh' }, ['12mm', '15mm']],
    ['Wir brauchen 1.500 Boxen', '我们需要 1.5 盒', { sourceLang: 'de', targetLang: 'zh' }, ['1.500', '1.5']],
    ['Wir brauchen 1.500 Boxen für den Salon', '我们需要 1.5 盒给沙龙', { targetLang: '中文' }, ['1.500', '1.5']],
    ['3D fans 0.07mm D curl', '5D 开花 0.07mm C 卷', { sourceLang: 'en', targetLang: 'zh' }, ['3D']],
    ['Length 8-15mm', '长度 8-16mm', { sourceLang: 'en', targetLang: 'zh' }, ['15mm', '16mm']],
    // [I-2] 真错数仍精准命中
    ['0.07 D 12mm', '0.07 D卷 14mm', { sourceLang: 'en', targetLang: 'zh' }, ['12mm', '14mm']],
    ['0.07 D 12mm', '0.07 CC卷 12mm', { sourceLang: 'en', targetLang: 'zh' }, ['D']],
    ['Need #613 wig', 'Need #615 wig', { sourceLang: 'en', targetLang: 'en' }, ['#613', '#615']],
    // [R2 I-2] 欧陆逗号小数真错数 & 3 位假发色号双向真错数必报
    ['0,07 D 12mm', '0.07mm CC卷 12mm', { sourceLang: 'de', targetLang: 'zh' }, ['D']],
    ['0,07 D 12mm', '0.05mm D卷 12mm', { sourceLang: 'de', targetLang: 'zh' }, ['0,07', '0.05mm']],
    ['需要 613 号假发', 'Need #615 wig', { sourceLang: 'zh', targetLang: 'en' }, ['613', '#615']],
    ['Need #613 wig', '需要 615 号假发', { sourceLang: 'en', targetLang: 'zh' }, ['#613', '615']],
    ['需要 613 号假发', '需要 615 号假发', { sourceLang: 'zh', targetLang: 'zh' }, ['613', '615']],
    // [审计 3] 软数字不能掩盖真错数
    ['2 boxes', '三盒', { sourceLang: 'en', targetLang: 'zh' }, ['2']],
    ['两盒', '3 boxes', { sourceLang: 'zh', targetLang: 'en' }, ['3']],
    ['the 15th', '25日', { sourceLang: 'en', targetLang: 'zh' }, ['25']],
    ['2cm', '两毫米', { sourceLang: 'en', targetLang: 'zh' }, ['2cm']],
    ['10 boxes', '十几盒', { sourceLang: 'en', targetLang: 'zh' }, ['10']],
    ['5 boxes', '万一', { sourceLang: 'en', targetLang: 'zh' }, ['5']],
    ['3000 USD', '三千元', { sourceLang: 'en', targetLang: 'zh' }, ['3000 USD']],
    // [审计 7] 币种不同必报，提示里照原文带货币
    ['$12.5', '12.5欧元', { sourceLang: 'en', targetLang: 'zh' }, ['$12.5', '12.5欧元']],
    ['总价 3000 元', 'Total 3000 USD', { sourceLang: 'zh', targetLang: 'en' }, ['3000 元', '3000 USD']],
    ['€5', '£5', { sourceLang: 'en', targetLang: 'en' }, ['€5', '£5']],
    ['MOQ 100 $5', '起订量100，单价5欧元', { sourceLang: 'en', targetLang: 'zh' }, ['$5', '5欧元']],
    ['NT$500', '500美元', { sourceLang: 'en', targetLang: 'zh' }, ['NT$500', '500美元']],
    ['500美元', 'NT$500', { sourceLang: 'zh', targetLang: 'en' }, ['500美元', 'NT$500']],
    ['R$5', '$5', { sourceLang: 'en', targetLang: 'en' }, ['R$5', '$5']],
    ['总价 3000 元2箱', 'Total 3000 USD 2 cartons', { sourceLang: 'zh', targetLang: 'en' }, ['3000 元', '3000 USD']],
    ['单价 5 美元1000 个起订', '€5 each, MOQ 1000', { sourceLang: 'zh', targetLang: 'en' }, ['5 美元', '€5']],
    ['100st', '200 件', { sourceLang: 'de', targetLang: 'zh' }, ['100', '200']],
    ['500St.', '50 件', { sourceLang: 'de', targetLang: 'zh' }, ['500', '50']],
    // 「数字-单词」照常比对，序号与订单号的软数字不掩盖别的错数
    ['a 16-inch wig', '一顶18英寸的假发', { sourceLang: 'en', targetLang: 'zh' }, ['16-inch', '18英寸']],
    ['Order #2085, 500 pcs', '订单号2085，400个', { sourceLang: 'en', targetLang: 'zh' }, ['500', '400']],
    ['Order #2085', '订单号2058', { sourceLang: 'en', targetLang: 'zh' }, ['2058']],
    ['2-day shipping', '3天送达', { sourceLang: 'en', targetLang: 'zh' }, ['2', '3']],
    ['12-mm lashes', '12厘米睫毛', { sourceLang: 'en', targetLang: 'zh' }, ['12-mm', '12厘米']],
    ['12-mm lashes', '15毫米睫毛', { sourceLang: 'en', targetLang: 'zh' }, ['12-mm', '15毫米']],
    // 两边同一个编号先互相抵消，不再顶掉数量
    ['SKU-500, 500 pcs', 'SKU-500，400个', { sourceLang: 'en', targetLang: 'zh' }, ['500', '400']],
    ['#4 color, 4 pcs', '4号色', { sourceLang: 'en', targetLang: 'zh' }, ['4']],
    ['#12 wig 12 inch', '12号假发', { sourceLang: 'en', targetLang: 'zh' }, ['12 inch']],
    ['Order #3 3 boxes', '3号订单', { sourceLang: 'en', targetLang: 'zh' }, ['3']],
    ['#10 color, 10mm', '10号色', { sourceLang: 'en', targetLang: 'zh' }, ['10mm']],
    ['SKU-16, 16 inch', 'SKU-16', { sourceLang: 'en', targetLang: 'zh' }, ['16 inch']],
    ['No. 30, 30% deposit', '30号', { sourceLang: 'en', targetLang: 'zh' }, ['30%']],
    ['#12, $12', '12号', { sourceLang: 'en', targetLang: 'zh' }, ['$12']],
    // 英寸的其他写法照常报错数
    ['16 pulgadas', '18英寸', { sourceLang: 'es', targetLang: 'zh' }, ['16 pulgadas', '18英寸']],
    ['16in wig', '18英寸假发', { sourceLang: 'en', targetLang: 'zh' }, ['16in', '18英寸']],
    ['16吋', '18 inches', { sourceLang: 'zh', targetLang: 'en' }, ['16吋', '18 inches']],
    // 「数字-单词」照常是硬数字；双方 不是 2
    ['12-month plan', '6个月套餐', { sourceLang: 'en', targetLang: 'zh' }, ['12', '6']],
    ['Both sides agree, 2 pcs', '双方同意', { sourceLang: 'en', targetLang: 'zh' }, ['2']],
    ['30 percent deposit', '50%定金', { sourceLang: 'en', targetLang: 'zh' }, ['30 percent', '50%']],
    ['百分之30定金', '50% deposit', { sourceLang: 'zh', targetLang: 'en' }, ['百分之30', '50%']],
    ['30% deposit', '百分之五十定金', { sourceLang: 'en', targetLang: 'zh' }, ['30%']],
  ];
  for (const [src, dst, opts, wantParts] of badCases) {
    const res = NC.checkNumbers(src, dst, opts);
    assert.strictEqual(res.ok, false, `必报漏报: "${src}" -> "${dst}" (${JSON.stringify(opts)})`);
    assert(res.message.startsWith('数字和原文不一样：'), `提示文案格式不对: ${res.message}`);
    assert(!res.message.includes('·'), `禁止中点: ${res.message}`);
    for (const part of wantParts) {
      assert(res.message.includes(part), `提示文案应包含 ${part}，实际: ${res.message}`);
    }
  }
  // 核对精确文案示例
  assert.strictEqual(
    NC.checkNumbers('价格 2.35', 'Preis 2,53', { sourceLang: 'zh', targetLang: 'de' }).message,
    '数字和原文不一样：2.35，2,53'
  );
  assert.strictEqual(
    NC.checkNumbers('Und Nummer 1 in 24 Zoll?', '你好，1 号还有货吗？', { sourceLang: 'de', targetLang: 'zh' }).message,
    '数字和原文不一样：24 Zoll'
  );
  assert.strictEqual(
    NC.checkNumbers('€5', '£5', { sourceLang: 'en', targetLang: 'en' }).message,
    '数字和原文不一样：€5，£5'
  );
  // 每个金额只带一种货币（USD 100 EUR 92 不能变成「USD 100 EUR」）
  for (const [text, lang] of [['USD 100 EUR 92', 'en'], ['$5 ¥35', 'en'], ['FOB USD 2.35 RMB 17', 'en'], ['100 USD 90 EUR', 'en'], ['MOQ 100 $5', 'en']]) {
    for (const t of NC.extractNumbers(text, lang)) {
      const names = t.raw.match(/US\$|\$|€|£|¥|￥|USD|EUR|GBP|RMB|CNY|美元|欧元|英镑|人民币|元/gi) || [];
      assert(names.length <= 1, `金额应只带一种货币: "${text}" -> ${JSON.stringify(t.raw)}`);
    }
  }
  assert.deepStrictEqual(
    NC.extractNumbers('USD 100 EUR 92', 'en').map((t) => [t.raw, t.unit]),
    [['USD 100', 'usd'], ['EUR 92', 'eur']]
  );
  // 「数字-单词」漏译时报原文写法；订单号里的 2085 不报
  assert.deepStrictEqual(
    NC.checkNumbers('16-inch and 18-inch wigs', '16英寸的假发', { sourceLang: 'en', targetLang: 'zh' }).missing,
    ['18-inch']
  );
  {
    const res = NC.checkNumbers('Order #2085, 500 pcs', '订单号2085，400个', { sourceLang: 'en', targetLang: 'zh' });
    assert(![...res.missing, ...res.extra].includes('2085') && !res.message.includes('2085'), `订单号不应报: ${JSON.stringify(res)}`);
  }
  // 「双」只抵消 2：2-tone 对 三色 仍报 2
  assert.deepStrictEqual(
    NC.checkNumbers('2-tone wig', '三色假发', { sourceLang: 'en', targetLang: 'zh' }).missing,
    ['2']
  );
  // 百分之 后面的「百」不是量级
  assert.deepStrictEqual(
    NC.extractNumbers('百分之30百分之40', 'zh').map((t) => [t.raw, t.unit, t.values]),
    [['百分之30', '%', [30]], ['百分之40', '%', [40]]]
  );
  // 两边的编号先互相抵消；SKU-500 的数量漏译照报
  {
    const res = NC.checkNumbers('SKU-500, 500 pcs', 'SKU-500，400个', { sourceLang: 'en', targetLang: 'zh' });
    assert.deepStrictEqual([res.missing, res.extra], [['500'], ['400']], `编号互抵: ${JSON.stringify(res)}`);
  }
  // 不带重音的月份也是日期，同句的数量照常比
  {
    const res = NC.checkNumbers('15-decembre, 20 pcs', '12月15日，30个', { sourceLang: 'fr', targetLang: 'zh' });
    assert.deepStrictEqual([res.missing, res.extra], [['20'], ['30']], `不带重音的月份: ${JSON.stringify(res)}`);
  }
  // 连字符日期不出数字，同句的数量照常比
  {
    const res = NC.checkNumbers('20-Dec delivery, 20 pcs', '12月20日交货，30个', { sourceLang: 'en', targetLang: 'zh' });
    assert.deepStrictEqual([res.missing, res.extra], [['20'], ['30']], `连字符日期: ${JSON.stringify(res)}`);
  }
  // 抹掉的序号只抵消一次：ticket #88 对两个 88 仍报一个
  assert.deepStrictEqual(
    NC.checkNumbers('ticket #88', '工单88，另加88个', { sourceLang: 'en', targetLang: 'zh' }).extra,
    ['88']
  );
  // 软数字只抵消一次：两个 2 对一个「两」仍报一个 2
  assert.deepStrictEqual(
    NC.checkNumbers('2 boxes and 2 bags', '两盒', { sourceLang: 'en', targetLang: 'zh' }).missing,
    ['2']
  );

  // ===== 4. translate.js + outcache.js 缓存命中重算 & PR #489 上下文隔离 =====
  const T = require('../src/translate');
  const { fakeCloud } = require('./fixtures/fake-cloud');
  const { TrStore } = require('../src/trstore');
  const { makeOutTranslate, outKey, OUT_ACC, OUT_CHAT } = require('../src/outcache');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-numcheck-'));
  try {
    const cloud = fakeCloud();
    const tr = new T.Translator({ dir: tmpDir, fetch: (u, o) => cloud.session.fetch(u, o), cloud: cloud.login, retryMs: 5 });
    tr.setLashTerms(false);
    tr.setWigTerms(false);

    // 4a) translate() 检出数字错误并进入 warn
    cloud.reset();
    cloud.next({ status: 200, body: { ok: true, text: 'Price is $2.53 per tray', usage: {} } });
    const badTr = await tr.translate({ text: '每盒 2.35 美金', mode: { prompt: 'to {目标语言}' }, target: '英语', source: '中文' });
    assert(Array.isArray(badTr.warn) && badTr.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('2.35') && w.includes('2.53')), `translate() 应返回数字 warn: ${JSON.stringify(badTr)}`);

    // 4b) translate() 数字一致时 warn 为空
    cloud.reset();
    cloud.next({ status: 200, body: { ok: true, text: 'Price is $2.35 per tray for 500 boxes', usage: {} } });
    const okTr = await tr.translate({ text: '每盒 2.35 美金，500盒', mode: { prompt: 'to {目标语言}' }, target: '英语', source: '中文' });
    assert.deepStrictEqual(okTr.warn, [], `数字一致不应误报: ${JSON.stringify(okTr)}`);

    // 4c) outcache 命中旧缓存仍同步重算 warn，且不破坏 PR #489 上下文隔离
    const store = new TrStore(path.join(tmpDir, 'trstore'));
    const mode = { id: 'm1', prompt: '商务', temperature: 0.3 };
    const argsNoCtx = { text: '每盒 2.35 美金', target: '英语', source: '中文', mode };
    const kNoCtx = outKey(argsNoCtx, '');
    store.put(OUT_ACC, OUT_CHAT, kNoCtx, { tr: 'Price is $2.53 per tray' }); // 模拟历史坏缓存

    let modelCalls = 0;
    const outRun = makeOutTranslate({
      store: () => store,
      translate: async (a) => {
        modelCalls += 1;
        return { text: `Price is $2.35 (call ${modelCalls})`, warn: T.translationWarns(a.text, `Price is $2.35 (call ${modelCalls})`, { source: a.source, target: a.target }) };
      },
      warnOf: (text, trText, a) => T.translationWarns(text, trText, { source: a && a.source, target: a && a.target }),
      extra: () => '',
    });

    const hitRes = await outRun(argsNoCtx);
    assert.strictEqual(hitRes.cached, true, '应命中缓存');
    assert.strictEqual(modelCalls, 0, '命中缓存不调模型');
    assert(hitRes.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('2.35') && w.includes('2.53')), `命中缓存必须同步重算数字校验: ${JSON.stringify(hitRes)}`);

    // PR #489 上下文隔离验证：同原文带不同上下文/对话不串用缓存
    const ctxA = { ...argsNoCtx, context: [{ out: false, text: 'Client A' }], accountId: 'a1', chatKey: '1111111111111111' };
    const ctxB = { ...argsNoCtx, context: [{ out: false, text: 'Client B' }], accountId: 'a1', chatKey: '2222222222222222' };
    const rA = await outRun(ctxA);
    assert.strictEqual(rA.cached, undefined, '带上下文不应命中无上下文缓存');
    const rB = await outRun(ctxB);
    assert.strictEqual(rB.cached, undefined, '不同对话上下文不得串用缓存');
    assert.notStrictEqual(rA.text, rB.text);
    const rA2 = await outRun(ctxA);
    assert.strictEqual(rA2.cached, true, '相同上下文可命中自身缓存');
    assert.strictEqual(rA2.text, rA.text);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // ===== 5. 链路 1：右侧「翻译」页签 dk.warn 二次确认（第一次出黄条不放入，第二次才放入） =====
  {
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
        wa: {
          onTrWait() {},
          onDock() {},
          onDockClear() {},
          trRun: async () => ({ text: 'Price is $2.53 per tray', warn: ['数字和原文不一样：2.35，2.53'] }),
          panelCopy: async () => true,
        },
      },
      NumberCheck: NC,
      ReplyLang: require('../src/shell/reply-lang'),
      TrInfo: require('../src/shell/tr-info'),
      $panel: panel,
      s: { panelOpen: true, panelTab: 'translate', locked: false, page: 'account', activeId: 'a1', accounts: [{ id: 'a1', name: 'Shop' }] },
      pn: { msg: '', bad: false },
      h,
      icon: () => doc.createElement('svg'),
      kids: (...xs) => xs.flat().filter((x) => x != null && x !== false),
      fx: (_k, _v, el) => el,
      fxChanged: () => false,
      fxPlay: (el) => el,
      fxLast: new Map(),
      rawDetail: () => null,
      refreshPanelHead() {},
      arAdopt() {},
      arVisible: () => false,
      arRender() {},
      panelInsert: async (text) => { inserted.push(text); sandbox.pn.msg = '已放进输入框'; sandbox.pn.bad = false; },
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shell/dock.js'), 'utf8'), sandbox);
    const dkObj = vm.runInContext('dk', sandbox);

    sandbox.dockOnState({
      seq: 1, accountId: 'a1', readable: 'ok', title: 'Emma', chatKey: 'aaaaaaaaaaaaaaaa',
      inline: true, items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true,
      modes: { out: [{ id: 'o1', name: '标准' }], in: [{ id: 'i1', name: '收到' }] }, inModeId: 'i1',
      langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
    });

    // 场景 A：点击「翻译」拿到数字不一致译文 -> 出现黄条 -> 第一次点「放进输入框」不放入 -> 第二次点才放入
    dkObj.text = '每盒 2.35 美金';
    await sandbox.dockTranslate(false);
    const warnEl = dkHost.querySelector('.tr-warn');
    assert(warnEl, '翻译页签必须渲染 .tr-warn 黄条');
    assert.strictEqual(warnEl.textContent, '数字和原文不一样：2.35，2.53', `数字提醒不应拼接「原文没有：」，实际: ${warnEl.textContent}`);

    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '第一次点击「放进输入框」不得直接放入');
    assert(dkObj.bad && dkObj.msg.includes('数字'), `第一次点击应提示先看一眼再点，实际: ${dkObj.msg}`);

    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, ['Price is $2.53 per tray'], '第二次点击「放进输入框」应放入译文');

    // 场景 B：原文修改后直接点「放进输入框」(insert=true) -> 第一次出黄条不放入 -> 第二次放入
    inserted.length = 0;
    dkObj.text = '每盒 2.35 美金，请确认';
    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '重翻后有数字警告时第一次点击不得放入');
    await sandbox.dockInsertKey();
    assert.deepStrictEqual(inserted, ['Price is $2.53 per tray'], '第二次点击应放入');
  }

  // ===== 6. 链路 2：右侧「AI 回复」页签不再展示数字不一致黄条或放进输入框数字告警（保留待填项柔和提示） =====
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
      NumberCheck: NC,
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

  // ===== 7. 链路 3：收到消息气泡下译文仅画入 [data-wasw-tr] 且严格 textContent（无新 DOM 注入路径） =====
  {
    const { inlineEntry } = require('../src/floatcore');
    const waPage = require('../src/wa-page');
    const waSrc = fs.readFileSync(path.join(ROOT, 'src/wa-page.js'), 'utf8');
    const paintSection = waSrc.slice(waSrc.indexOf('const PAINT_CODE ='), waSrc.indexOf('const HASH ='));
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(paintSection), 'PAINT_CODE 严禁出现 innerHTML/insertAdjacentHTML 等不安全 DOM 注入');

    const eWarn = inlineEntry({ state: 'done', tr: '每盒 2.53 美金', warn: ['数字和原文不一样：2.35，2.53'] });
    assert.strictEqual(eWarn.k, 'done');
    assert.strictEqual(eWarn.w, '数字和原文不一样：2.35，2.53', 'inlineEntry 应透传数字提醒到 w');

    const eClean = inlineEntry({ state: 'done', tr: '每盒 2.35 美金', warn: [] });
    assert.deepStrictEqual(eClean, { k: 'done', t: '每盒 2.35 美金' }, '无警告时 inlineEntry 结构保持不变');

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
    body.setAttribute('data-pre-plain-text', '[10:00, 14/12/2026] Emma: ');
    const span = doc.createElement('span');
    span.className = 'selectable-text';
    span.textContent = 'Price is $2.35';
    body.append(span);
    msgIn.append(body);
    msg.append(msgIn);
    main.append(msg);
    doc.body.append(main);

    const xssWarn = '数字和原文不一样：2.35，<img src=x onerror=alert(1)>';
    const code = waPage.PAINT_CODE(
      [{ id: 'false_4915111111111@c.us_M1', h: '0123456789abcdef', k: 'done', t: '每盒 2.53 美金', b: '', c: 0, o: 0, w: xssWarn }],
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

  // ===== 8. [B-1] 性能与 ReDoS 防护：2500~8000 字恶意输入严格 < 5ms =====
  {
    const { performance } = require('perf_hooks');
    // 预热 V8 JIT（达到 TurboFan 优化阈值，避免把首调编译开销计入微基准）
    const warmEsA = '1,500 '.repeat(120);
    const warmEsB = '1500 '.repeat(120);
    const warmSoftA = '2 boxes by the 15th, 3000 RMB; '.repeat(120);
    const warmSoftB = '两盒，一 15日前，三千元；'.repeat(120);
    for (let w = 0; w < 20; w += 1) {
      NC.checkNumbers('Price $2.35 for 500 boxes', '价格 2.35 美金 500 盒', { sourceLang: 'en', targetLang: 'zh' });
      NC.checkNumbers(warmEsA, warmEsB, { sourceLang: 'es', targetLang: 'zh' });
      NC.checkNumbers(warmSoftA, warmSoftB, { sourceLang: 'en', targetLang: 'zh' });
    }
    const perfCases = [
      ['1-repeat-2500', '1'.repeat(2500), '1'.repeat(2500), { sourceLang: 'en', targetLang: 'zh' }],
      ['C-slash-1250', 'C/'.repeat(1250), 'C/'.repeat(1250), { sourceLang: 'en', targetLang: 'zh' }],
      ['C-slash-1250-curl', 'C/'.repeat(1250) + ' curl', 'C/'.repeat(1250) + ' curl', { sourceLang: 'en', targetLang: 'zh' }],
      ['2-space-1250', '2 '.repeat(1250), '2 '.repeat(1250), { sourceLang: 'en', targetLang: 'zh' }],
      ['es-1500-1333-same', '1,500 '.repeat(1333), '1500 '.repeat(1333), { sourceLang: 'es', targetLang: 'zh' }],
      ['es-1500-1333-diff', '1,500 '.repeat(1333), '2,500 '.repeat(1333), { sourceLang: 'es', targetLang: 'zh' }],
      ['at-spam-4000', 'a'.repeat(3990) + '@b.com', 'a'.repeat(3990) + '@b.com', { sourceLang: 'en', targetLang: 'zh' }],
      // [审计 3] 软数字：大量中文数字与序数抵消（与上面同量级：每边不超过约 1333 个数字）
      ['cn-soft-1000', '2 boxes '.repeat(1000), '两盒，'.repeat(1000), { sourceLang: 'en', targetLang: 'zh' }],
      ['cn-space-1250', '一 '.repeat(1250), '两 '.repeat(1250), { sourceLang: 'zh', targetLang: 'zh' }],
      ['cn-run-8000', '一'.repeat(8000), 'Price $2.35', { sourceLang: 'zh', targetLang: 'en' }],
      ['ordinal-800', '15th '.repeat(800), '15日 '.repeat(800), { sourceLang: 'en', targetLang: 'zh' }],
      // 连字符单位与日期、英寸、百分比、编号软数字：不出硬数字的写到约 8000 字；带单位的硬数字每边 500 个
      // （带单位的数字每个都要认单位、走签名桶：在这里跑，旧写法 3D x800 的中位数就要 2-5ms，和新规则无关）
      ['hyphen-d-500', '3-d '.repeat(500), '3D '.repeat(500), { sourceLang: 'en', targetLang: 'zh' }],
      ['in-500', '16in '.repeat(500), '16英寸 '.repeat(500), { sourceLang: 'en', targetLang: 'zh' }],
      ['hyphen-date-800', '15-Dec-26 '.repeat(800), '12月15日 '.repeat(800), { sourceLang: 'en', targetLang: 'zh' }],
      ['percent-500', '5 percent '.repeat(500), '5% '.repeat(500), { sourceLang: 'en', targetLang: 'zh' }],
      ['pct-prefix-500', '百分之3'.repeat(500), '3% '.repeat(500), { sourceLang: 'zh', targetLang: 'en' }],
      ['hash-2000', '#12 '.repeat(2000), '12号 '.repeat(2000), { sourceLang: 'en', targetLang: 'zh' }],
      ['a1-hyphen-2666', 'a1-'.repeat(2666), 'a1-'.repeat(2666), { sourceLang: 'en', targetLang: 'zh' }],
    ];
    const maxMs = process.env.CI ? 20 : 5;
    const medianMs = (src, dst, opts) => {
      NC.checkNumbers(src, dst, opts);
      const times = [];
      let res;
      for (let k = 0; k < 5; k += 1) {
        const t0 = performance.now();
        res = NC.checkNumbers(src, dst, opts);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return { dt: times[2], times, res };
    };
    const minMs = (src, dst, opts) => {
      NC.checkNumbers(src, dst, opts);
      let best = Infinity;
      let res;
      for (let k = 0; k < 7; k += 1) {
        const t0 = performance.now();
        res = NC.checkNumbers(src, dst, opts);
        best = Math.min(best, performance.now() - t0);
      }
      return { dt: best, res };
    };
    for (const [name, src, dst, opts] of perfCases) {
      const { dt, times, res } = medianMs(src, dst, opts);
      assert(dt < maxMs, `[B-1] ${name} 中位耗时 ${dt.toFixed(2)}ms 超过 ${maxMs}ms 红线 (${times.map((x) => x.toFixed(2)).join('/')})`);
      if (name === 'es-1500-1333-same') assert.strictEqual(res.ok, true, '[B-1] es 1,500 x1333 <-> 1500 x1333 必须保持一致');
      if (name === 'es-1500-1333-diff') assert.strictEqual(res.ok, false, '[B-1] es 1,500 x1333 <-> 2,500 x1333 必须检出差异');
      if (name === 'cn-soft-1000' || name === 'ordinal-800') assert.strictEqual(res.ok, true, `[审计 3] ${name} 软数字应全部抵消`);
    }
    for (const [name, s1, d1, s4, d4, opts] of [
      ['es-1500', '1,500 '.repeat(333), '1500 '.repeat(333), '1,500 '.repeat(1333), '1500 '.repeat(1333), { sourceLang: 'es', targetLang: 'zh' }],
      ['1-repeat', '1'.repeat(2500), '1'.repeat(2500), '1'.repeat(10000), '1'.repeat(10000), { sourceLang: 'en', targetLang: 'zh' }],
      // [审计 7 复审] 同值不同币种 / 不同规格单位：整桶不兼容时不能每个源数字重扫一遍（O(N^2) 时 4x 规模约 12-16x）
      ['usd-eur', '$5 '.repeat(333), '€5 '.repeat(333), '$5 '.repeat(1333), '€5 '.repeat(1333), { sourceLang: 'en', targetLang: 'en' }],
      ['mm-cm', '5mm '.repeat(333), '5cm '.repeat(333), '5mm '.repeat(1333), '5cm '.repeat(1333), { sourceLang: 'en', targetLang: 'en' }],
      // 连字符单位、紧贴的 in、百分比的文字写法：两边数量相同
      ['hyphen-d', '3-d '.repeat(333), '3D '.repeat(333), '3-d '.repeat(1333), '3D '.repeat(1333), { sourceLang: 'en', targetLang: 'zh' }],
      ['in', '16in '.repeat(333), '16英寸 '.repeat(333), '16in '.repeat(1333), '16英寸 '.repeat(1333), { sourceLang: 'en', targetLang: 'zh' }],
      // 「5 percent 」x1333 超过 8000 字上限会被截断，这里用 200 对 800（同样 4 倍）
      ['percent', '5 percent '.repeat(200), '5% '.repeat(200), '5 percent '.repeat(800), '5% '.repeat(800), { sourceLang: 'en', targetLang: 'zh' }],
      ['pct-prefix', '百分之3'.repeat(333), '3% '.repeat(333), '百分之3'.repeat(1333), '3% '.repeat(1333), { sourceLang: 'zh', targetLang: 'en' }],
    ]) {
      // 除 es-1500 / 1-repeat 外用「预热后 7 次取最小值」：机器忙时只会变慢，最小值最稳；
      // 实测线性实现约 3-5x，旧的 O(N^2) 实现约 12-16x
      const mustDiffer = name === 'usd-eur' || name === 'mm-cm';
      const useMin = name !== 'es-1500' && name !== '1-repeat';
      if (useMin) for (let w = 0; w < 10; w += 1) NC.checkNumbers(s1, d1, opts);
      const t1 = useMin ? minMs(s1, d1, opts).dt : medianMs(s1, d1, opts).dt;
      const r4 = useMin ? minMs(s4, d4, opts) : medianMs(s4, d4, opts);
      const t4 = r4.dt;
      if (mustDiffer) assert.strictEqual(r4.res.ok, false, `[审计 7] ${name} 必须检出差异`);
      else if (useMin) assert.strictEqual(r4.res.ok, true, `${name} 两边一致，不应报`);
      const ratio = t4 / Math.max(t1, 0.2);
      assert(ratio < 10, `[B-1] ${name} 4x 规模放大倍率 ${ratio.toFixed(2)}x 过高 (t1=${t1.toFixed(2)}ms, t4=${t4.toFixed(2)}ms)`);
    }
  }

  // ===== 9. [B-2] AI 回复待填槽位填值与失焦回填 v.zh 正常且无 .ar-num-warn，.lite-tr .tr-warn 保持 user-select: none =====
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
      NumberCheck: NC,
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

  // ===== 10. [I-1] 气泡警告条 user-select: none + 选区仅落警告条不弹浮窗 + lite.js setTr 去重含 e.w =====
  {
    const waSrc = fs.readFileSync(path.join(ROOT, 'src/wa-page.js'), 'utf8');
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
    trBlk.appendChild('每盒 2.53 美金');
    const warnDiv = doc.createElement('div');
    warnDiv.setAttribute('data-wasw-warn', '');
    warnDiv.textContent = '数字和原文不一样：2.35，2.53';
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

  // ===== 11. [I-3] 纠错建议采纳同步刷新 warn（dock.js + floatcore.js） =====
  {
    // 11a) dock.js：手动改过的译文点「纠错」返回含数字错误的建议 -> 点「采用」必须刷新 dk.warn 并重置 dk.warnAck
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
        wa: {
          onTrWait() {}, onDock() {}, onDockClear() {},
          trRun: async () => ({ text: 'Price is $2.53 per tray', warn: ['数字和原文不一样：2.35，2.53'] }),
          panelCopy: async () => true,
        },
      },
      NumberCheck: NC,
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
      seq: 1, accountId: 'a1', readable: 'ok', title: 'Emma', chatKey: 'aaaaaaaaaaaaaaaa',
      inline: true, items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true,
      modes: { out: [{ id: 'o1', name: '标准' }], in: [{ id: 'i1', name: '收到' }] }, inModeId: 'i1',
      langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true,
    });
    Object.assign(dkObj, { text: '每盒 2.35 美金', src: '每盒 2.35 美金', out: 'Price is $2.35', edited: true, warn: [], warnAck: true });
    await sandbox.dockFix();
    assert.strictEqual(dkObj.suggest, 'Price is $2.53 per tray');
    const takeBtn = dkHost.querySelectorAll('.dk-suggest button').find((b) => b.textContent === '采用');
    assert(takeBtn, '[I-3] 应渲染「采用」按钮');
    takeBtn.click();
    assert(dkObj.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('2.53')), `[I-3] dock 采用纠错建议后必须刷新 dk.warn，实际: ${JSON.stringify(dkObj.warn)}`);
    assert.strictEqual(dkObj.warnAck, false, '[I-3] dock 采用纠错建议后必须重置 dk.warnAck');
    await sandbox.dockInsertKey();
    assert.strictEqual(inserted.length, 0, '[I-3] 采用带数字错误建议后第一次点放入应先出提醒');

    // 11b) floatcore.js：手动改过的收到消息纠错建议含数字错 -> suggestion(take=true) 必须保留/重算 item.warn
    const { FloatCore, msgHash } = require('../src/floatcore');
    const fc = new FloatCore({
      translate: async (_text, o) => (o && o.fix
        ? { text: '每盒 2.53 美金', warn: ['数字和原文不一样：2.35，2.53'] }
        : { text: '每盒 2.35 美金', warn: [] }),
    });
    const mId = 'false_4915111111111@c.us_F1';
    fc.ingest('a1', { title: 'Emma', msgs: [{ id: mId, out: false, text: 'Price is $2.35 per tray' }] }, { auto: true, dailyCap: 500 });
    await new Promise((r) => setTimeout(r, 30));
    const h1 = msgHash('a1', mId);
    fc.edit('a1', h1, '每盒 2.35 美元');
    fc.manual('a1', h1, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(fc.suggestion('a1', h1, true), true);
    const itAfter = fc.viewOf('a1').items.find((x) => x.h === h1);
    assert(itAfter && itAfter.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('2.53')), `[I-3] floatcore 采用纠错建议后必须保留/重算 item.warn，实际: ${JSON.stringify(itAfter && itAfter.warn)}`);
  }

  // ===== 12. [N-1] floatcore 从磁盘 TrStore 恢复时对 !edited && text 自动重算 warn =====
  {
    const { FloatCore, hashOf, msgHash, inlineEntry } = require('../src/floatcore');
    const { TrStore, textKey } = require('../src/trstore');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-num-restore-'));
    try {
      const store = new TrStore(dir);
      const chat = '4915111111111@c.us';
      const ck = hashOf('a1', `chat|${chat}`);
      const mOldId = `false_${chat}_OLD1`;
      const mCurId = `false_${chat}_CUR1`;
      const hOld = msgHash('a1', mOldId);
      const oldText = 'Price is $2.35 for 500 trays';
      const curText = 'Total 12mm lashes';
      // 模拟历史磁盘缓存（未编辑但数字有误）
      store.putKey('a1', ck, textKey(oldText), { tr: '50 盒每盒 2.53 美金', text: oldText, edited: false });
      store.putKey('a1', ck, textKey(curText), { tr: '共 15mm 睫毛', text: curText, edited: false });
      store.putView('a1', ck, [{ h: hOld, k: textKey(oldText), t: '09:00' }]);

      const fc = new FloatCore({ store, translate: async () => ({ text: '不应调模型', warn: [] }) });
      fc.ingest('a1', { title: 'Emma', msgs: [{ id: mCurId, out: false, text: curText }] }, { auto: false, dailyCap: 500 });
      const items = fc.viewOf('a1').items;
      const curIt = items.find((x) => x.h === msgHash('a1', mCurId));
      const oldIt = items.find((x) => x.h === hOld);
      assert(curIt && curIt.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('12mm')), `[N-1] ingest 命中磁盘缓存应重算 warn，实际: ${JSON.stringify(curIt)}`);
      assert(oldIt && oldIt.warn.some((w) => w.startsWith('数字和原文不一样：') && w.includes('2.35')), `[N-1] restore 从磁盘恢复旧消息应重算 warn，实际: ${JSON.stringify(oldIt)}`);
      // histItem 往上翻恢复也应重算 warn
      const mHistId = `false_${chat}_HIST1`;
      const histText = 'MOQ is 500 trays';
      store.putKey('a1', ck, textKey(histText), { tr: '起订量 50 盒', text: histText, edited: false });
      const histMap = fc.history('a1', [{ id: mHistId, out: false, text: histText }]);
      const histIt = histMap.get(msgHash('a1', mHistId));
      assert(histIt && inlineEntry(histIt).w && inlineEntry(histIt).w.includes('500'), `[N-1] histItem 从磁盘恢复应重算 warn，实际: ${JSON.stringify(histIt)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('数字核对行为验收自检（零误报矩阵、必报矩阵、outcache 重算与隔离、三条 UI 链路、R1 六项回归）：全部通过');
})().catch((e) => { console.error(e); process.exit(1); });
