// 自检：WAswitch #30 WhatsApp 改版读不到对话报警与上报 blind（纯 Node，零 Electron 依赖）
// 覆盖：
// 1. 信号 A（登录态 unknown）、信号 B（列表 unrecognized）、信号 C（开聊 nomatch）的持续墙钟 + 最少连续失败双重把关；
// 2. 防新号/空号误报交叉验证（未读 0 且从未读过对话永不触发 B；未读 > 0 或曾读到 >=1 对话正常触发）；
// 3. 排除「在此使用」、WhatsApp 同步/加载页、isLoading、筛选空结果、空白欢迎页、加载占位、媒体/端到端加密过渡态；
// 4. problems / netDown / !isOnline / 锁屏 / 未登录 needs_qr / 启动与 resume 60s 保护窗暂停且 30 分钟睡眠墙钟跳变不误触发；
// 5. parkAccount / removeAccount / destroyView / 换号 / 退登正确重置清零；
// 6. 单次失明持续期内 team.recordEvent(acc, 'blind') 仅上报一次，恢复后新一轮失明可再上报；
// 7. 对应读取恢复正常立即自动消警并清除黄点；
// 8. main.js 真实接线（teamStatusOf 优先级、checkLogin、isolatedObserver、生命周期钩子）与 shell 侧栏黄点/无中点文案。
// 运行：node scripts/check-blind-watch.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const shellJs = fs.readFileSync(path.join(root, 'src', 'shell', 'shell.js'), 'utf8');
const shellCss = fs.readFileSync(path.join(root, 'src', 'shell', 'shell.css'), 'utf8');
const waPage = require('../src/wa-page');
const {
  createBlindWatch,
  BLIND_THRESHOLD_MS,
  MIN_CONSECUTIVE_FAILS,
  RESUME_GRACE_MS,
  MAX_STEP_MS,
  BLIND_TIP,
} = require('../src/blind-watch');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

function extractFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `src/main.js 找不到函数：${signature}`);
  const parenStart = src.indexOf('(', start);
  let pDepth = 0;
  let pos = parenStart;
  for (; pos < src.length; pos += 1) {
    if (src[pos] === '(') pDepth += 1;
    else if (src[pos] === ')') {
      pDepth -= 1;
      if (pDepth === 0) break;
    }
  }
  const braceStart = src.indexOf('{', pos + 1);
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数花括号未闭合：${signature}`);
}

function makeHarness(opts = {}) {
  let now = opts.startAt || 10_000_000;
  const accounts = new Map();
  const baseAcc = {
    exists: true,
    lite: false,
    parked: false,
    hasProblem: false,
    netDown: false,
    online: true,
    locked: false,
    isLoading: false,
    loggedIn: true,
    needsQr: false,
    unread: 0,
  };
  accounts.set('a1', { ...baseAcc, ...(opts.acc || {}) });
  if (opts.extra) {
    for (const [id, data] of Object.entries(opts.extra)) {
      accounts.set(id, { ...baseAcc, ...data });
    }
  }
  const events = [];
  const changes = [];
  const bw = createBlindWatch({
    now: () => now,
    startupGraceMs: opts.startupGraceMs !== undefined ? opts.startupGraceMs : RESUME_GRACE_MS,
    getAccountSnapshot: (id) => accounts.get(id) || { exists: false },
    onBlindEvent: (id, kind) => events.push({ id, kind, at: now }),
    onChange: (id, blind, kind) => changes.push({ id, blind, kind, at: now }),
  });
  return {
    bw,
    accounts,
    events,
    changes,
    now: () => now,
    advance: (ms) => { now += ms; return now; },
    setAcc: (id, patch) => accounts.set(id, { ...(accounts.get(id) || baseAcc), ...patch }),
  };
}

// 轻量真实 DOM 沙箱：直接执行 wa-page.js 注入的 CHECK_DETAIL_CODE / LIST_CODE / READ_CHAT_CODE 源码
function parseMiniDom(html) {
  const VOID = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'source']);
  const makeNode = (tag, attrs = {}, parent = null) => {
    const node = {
      nodeType: tag === '#text' ? 3 : 1,
      tagName: tag === '#text' ? '' : tag.toUpperCase(),
      attrs,
      parentElement: parent && parent.nodeType === 1 ? parent : null,
      childNodes: [],
      nodeValue: tag === '#text' ? String(attrs.value || '') : null,
      get children() { return this.childNodes.filter((c) => c.nodeType === 1); },
      get textContent() {
        if (this.nodeType === 3) return this.nodeValue || '';
        return this.childNodes.map((c) => c.textContent).join('');
      },
      get innerText() { return this.textContent; },
      getAttribute(name) {
        const k = String(name || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; },
      matches(selList) { return matchesAny(this, selList); },
      closest(selList) {
        for (let cur = this; cur; cur = cur.parentElement) {
          if (matchesAny(cur, selList)) return cur;
        }
        return null;
      },
      querySelectorAll(selList) {
        const out = [];
        const walk = (el) => {
          for (const ch of el.children) {
            if (matchesAny(ch, selList)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selList) {
        const all = this.querySelectorAll(selList);
        return all.length ? all[0] : null;
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
        this.parentElement = null;
      },
      cloneNode(deep = false) {
        const copy = makeNode(this.nodeType === 3 ? '#text' : this.tagName.toLowerCase(), { ...this.attrs }, null);
        copy.nodeValue = this.nodeValue;
        if (deep) {
          for (const ch of this.childNodes) {
            const chCopy = ch.cloneNode(true);
            chCopy.parentElement = copy.nodeType === 1 ? copy : null;
            copy.childNodes.push(chCopy);
          }
        }
        return copy;
      },
    };
    return node;
  };

  const matchCompound = (el, compound) => {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound.trim();
    if (!rest) return false;
    const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.getAttribute('id') !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        const cls = String(el.getAttribute('class') || '').split(/\s+/);
        if (!m || !cls.includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = /^\[([a-zA-Z0-9_-]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\s\]"']+))(?:\s+([iI]))?)?\]/.exec(rest);
        if (!m) return false;
        const val = el.getAttribute(m[1]);
        if (val === null) return false;
        if (m[2]) {
          let expected = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
          let actual = String(val);
          if (m[6]) { actual = actual.toLowerCase(); expected = expected.toLowerCase(); }
          if (m[2] === '=' && actual !== expected) return false;
          if (m[2] === '*=' && !actual.includes(expected)) return false;
          if (m[2] === '^=' && !actual.startsWith(expected)) return false;
          if (m[2] === '$=' && !actual.endsWith(expected)) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  };

  const matchComplex = (el, complex) => {
    const parts = complex.trim().match(/(?:\[[^\]]*\]|[^\s])+/g) || [];
    if (!parts.length || !matchCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchCompound(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const matchesAny = (el, selList) => {
    const sels = String(selList || '').split(',').map((s) => s.trim()).filter(Boolean);
    return sels.some((s) => matchComplex(el, s));
  };

  const docRoot = makeNode('html', {}, null);
  const body = makeNode('body', {}, docRoot);
  docRoot.childNodes.push(body);
  const stack = [body];
  const tokenRe = /<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(String(html || '')))) {
    const parent = stack[stack.length - 1];
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === closeTag) { stack.length = i; break; }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(m[3] || ''))) {
        const v = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
        attrs[am[1].toLowerCase()] = v;
      }
      const el = makeNode(tag, attrs, parent);
      parent.childNodes.push(el);
      if (!m[4] && !VOID.has(tag)) stack.push(el);
    } else if (m[5]) {
      parent.childNodes.push(makeNode('#text', { value: m[5] }, parent));
    }
  }
  return {
    documentElement: docRoot,
    body,
    querySelector: (s) => docRoot.querySelector(s),
    querySelectorAll: (s) => docRoot.querySelectorAll(s),
  };
}

function makeDomWc(html) {
  const document = parseMiniDom(html);
  return {
    isDestroyed: () => false,
    isLoading: () => false,
    executeJavaScriptInIsolatedWorld: async (_world, scripts) => {
      const code = scripts && scripts[0] && scripts[0].code;
      return vm.runInNewContext(code, {
        document,
        window: {},
        getComputedStyle: () => ({ overflowY: 'visible', flexDirection: 'column' }),
      });
    },
  };
}

async function main() {
  await test('常量阈值符合 Opus 过审方案（15–20 分钟、>=3 次、60s 保护窗、文案无中点）', async () => {
    assert.ok(BLIND_THRESHOLD_MS >= 15 * 60 * 1000 && BLIND_THRESHOLD_MS <= 20 * 60 * 1000, `阈值应为 15–20 分钟，实际 ${BLIND_THRESHOLD_MS}`);
    assert.ok(MIN_CONSECUTIVE_FAILS >= 3, `最少连续失败次数应 >= 3，实际 ${MIN_CONSECUTIVE_FAILS}`);
    assert.strictEqual(RESUME_GRACE_MS, 60 * 1000);
    assert.ok(MAX_STEP_MS > 3 * 60 * 1000 && MAX_STEP_MS <= 10 * 60 * 1000);
    assert.strictEqual(BLIND_TIP, '读不到对话，可能要更新软件');
    assert.ok(!BLIND_TIP.includes('·'), '失明提示文案严禁中点');
  });

  await test('信号 A（登录态 unknown）：启动保护窗内不累计；满阈值 + 最少连续失败触发失明；logged_in 立即消警', async () => {
    const h = makeHarness({ acc: { loggedIn: false, needsQr: false } });
    // 启动 60s 保护窗内不累计
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    h.advance(30 * 1000);
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), false);

    // 过 60s 保护窗后开始正常按 3 分钟巡检累计
    h.advance(35 * 1000);
    const step = 3 * 60 * 1000;
    const needed = Math.ceil(BLIND_THRESHOLD_MS / step);
    for (let i = 0; i < needed; i += 1) {
      h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
      assert.strictEqual(h.bw.isBlind('a1'), false, `第 ${i + 1} 次（未满阈值）不应提前触发`);
      h.advance(step);
    }
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), true, '持续满阈值且 >=3 次连续失败应触发失明');
    assert.strictEqual(h.events.length, 1);
    assert.strictEqual(h.events[0].kind, 'login');
    assert.strictEqual(h.changes.at(-1).blind, true);

    // 同一失明持续期内重复失败不刷屏
    h.advance(step);
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    assert.strictEqual(h.events.length, 1, '同一次失明持续期内仅上报一次 blind');

    // 登录态恢复后立即消警
    h.bw.onLoginResult('a1', { state: 'logged_in', reason: 'logged_in' });
    assert.strictEqual(h.bw.isBlind('a1'), false, '恢复 logged_in 应立即消警');
    assert.strictEqual(h.changes.at(-1).blind, false);

    // 恢复后再发生新一轮失明，应能再次上报
    for (let i = 0; i <= needed; i += 1) {
      h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
      if (i < needed) h.advance(step);
    }
    assert.strictEqual(h.bw.isBlind('a1'), true);
    assert.strictEqual(h.events.length, 2, '恢复后新一轮失明应重新上报一次');
  });

  await test('信号 A 双重把关与排除页：高频短时抖动、仅 2 次失败、在此使用/同步页/加载中均不触发', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: false, needsQr: false } });
    // 1) 短时间 20 次抖动（未满墙钟阈值）不触发
    for (let i = 0; i < 20; i += 1) {
      h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
      h.advance(1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, '高频短时抖动不应触发');

    // 重置后测 2) 排除原因：use_here / syncing / loading / empty / timeout / error 永不触发
    h.bw.resetAccount('a1');
    for (const reason of ['use_here', 'syncing', 'loading', 'empty', 'timeout', 'error']) {
      for (let i = 0; i < 10; i += 1) {
        h.bw.onLoginResult('a1', { state: 'unknown', reason });
        h.advance(3 * 60 * 1000);
      }
      assert.strictEqual(h.bw.isBlind('a1'), false, `排除原因 ${reason} 不应触发失明`);
    }

    // 3) 仅有 2 次失败即使间隔合法也不触发（MIN_CONSECUTIVE_FAILS >= 3）
    h.bw.resetAccount('a1');
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    h.advance(8 * 60 * 1000);
    h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), false, '仅 2 次失败不应触发');

    // 4) isLoading === true 不累计
    h.bw.resetAccount('a1');
    h.setAcc('a1', { isLoading: true });
    for (let i = 0; i < 10; i += 1) {
      h.bw.onLoginResult('a1', { state: 'unknown', reason: 'unrecognized' });
      h.advance(3 * 60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, 'wc.isLoading() 期间不应触发');
  });

  await test('信号 B（列表 unrecognized）：新号/空号免误报；有未读或曾读过对话则正常触发并自动恢复', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: true, unread: 0 } });
    // 1) 新号/空号（unread === 0 且从未读出过对话）：持续 30 分钟也不触发
    for (let i = 0; i < 31; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, '新号/空号（未读 0 且从未读过对话）绝不能误报失明');
    assert.strictEqual(h.events.length, 0);

    // 2) 标题未读 > 0：允许累计并满阈值触发
    h.setAcc('a1', { unread: 2 });
    const mins = Math.ceil(BLIND_THRESHOLD_MS / 60000);
    for (let i = 0; i < mins; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      assert.strictEqual(h.bw.isBlind('a1'), false);
      h.advance(60 * 1000);
    }
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), true, '未读 > 0 时持续 unrecognized 应触发失明');
    assert.strictEqual(h.events.length, 1);

    // 读出 >=1 个对话立即消警并记住 everHadChats
    h.bw.onChatListResult('a1', { ok: true, chats: [{ name: 'Lena Weber', unread: 1 }] });
    assert.strictEqual(h.bw.isBlind('a1'), false, '列表恢复可读应立即消警');

    // 3) 即使现在未读回到 0，只要曾成功读到 >=1 个对话，仍能检测后续改版失明
    h.setAcc('a1', { unread: 0 });
    // 筛选/搜索中导致的 0 行（filtered: true）或 loading/empty/no_list 不累计
    for (let i = 0; i < 25; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized', filtered: true });
      h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, '筛选/搜索中不应误报失明');
    for (const reason of ['loading', 'empty', 'no_list', 'timeout', 'error']) {
      h.bw.onChatListResult('a1', { ok: false, reason });
      h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false);

    // 真实 unrecognized（非 filtered）累计满阈值触发
    for (let i = 0; i < mins; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized', filtered: false });
      h.advance(60 * 1000);
    }
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized', filtered: false });
    assert.strictEqual(h.bw.isBlind('a1'), true, '曾读到对话的老号即使未读为 0 也应能检测列表失明');
    assert.strictEqual(h.events.length, 2);
  });

  await test('信号 C（开聊 nomatch）：排除空白欢迎页/加载占位/媒体加密过渡态/空对话；满阈值触发且读出消息立即恢复', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: true } });
    // 各种非失明过渡态永不触发
    for (const res of [
      { ok: false, why: 'nochat' },
      { ok: false, why: 'qr' },
      { ok: false, why: 'loading', title: 'Carlos' },
      { ok: false, why: 'transitional', title: 'Carlos' },
      { ok: false, why: 'mixed' },
      { ok: false, why: 'timeout' },
      { ok: true, title: 'New Contact', chat: '', msgs: [] },
    ]) {
      for (let i = 0; i < 20; i += 1) {
        h.bw.onOpenChatResult('a1', res);
        h.advance(60 * 1000);
      }
      assert.strictEqual(h.bw.isBlind('a1'), false, `结果 ${JSON.stringify(res)} 不应触发失明`);
    }

    // 真实 nomatch 持续满阈值触发
    const mins = Math.ceil(BLIND_THRESHOLD_MS / 60000);
    for (let i = 0; i < mins; i += 1) {
      h.bw.onOpenChatResult('a1', { ok: false, why: 'nomatch', title: 'Carlos' });
      assert.strictEqual(h.bw.isBlind('a1'), false);
      h.advance(60 * 1000);
    }
    h.bw.onOpenChatResult('a1', { ok: false, why: 'nomatch', title: 'Carlos' });
    assert.strictEqual(h.bw.isBlind('a1'), true);
    assert.strictEqual(h.events.length, 1);
    assert.strictEqual(h.events[0].kind, 'chat');

    // 空对话 msgs:[] 不误消警；真正读出消息立刻消警
    h.bw.onOpenChatResult('a1', { ok: true, title: 'Empty', chat: '', msgs: [] });
    assert.strictEqual(h.bw.isBlind('a1'), true, '空对话不应误消警');
    h.bw.onOpenChatResult('a1', { ok: true, title: 'Carlos', chat: '34600000000@c.us', msgs: [{ id: 'false_1', out: false, text: 'Hola' }] });
    assert.strictEqual(h.bw.isBlind('a1'), false, '读出真实消息应立即消警');
  });

  await test('暂停与休眠 30 分钟跨墙钟跳变：problems/netDown/离线/锁屏/resume 60s 均不误计睡眠时长', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: true, unread: 1 } });
    // 先正常累计 6 分钟（7 次，每分钟 1 次）
    for (let i = 0; i < 7; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      if (i < 6) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false);

    // 电脑休眠 30 分钟后醒来并调用 noteResume()
    h.advance(30 * 60 * 1000);
    h.bw.noteResume();
    // 唤醒 60s 保护窗内失败忽略
    h.advance(30 * 1000);
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), false, 'resume 60s 保护窗内不应触发');
    // 过 60s 保护窗后第一次失败，绝不能把 30 分钟休眠算进去
    h.advance(35 * 1000);
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), false, '休眠 30 分钟醒来第一次失败绝不能误触发失明');

    // 即使没收到 noteResume 的静默墙钟跳变（30 分钟），单步 dt > MAX_STEP_MS 也不计入
    h.advance(30 * 60 * 1000);
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), false, '无 resume 事件的 30 分钟静默墙钟跳变也不应误触发');

    // problems / netDown / !online / locked 期间各自暂停 30 分钟再恢复，均不把暂停时长算进去
    for (const patch of [
      { hasProblem: true },
      { netDown: true },
      { online: false },
      { locked: true },
    ]) {
      h.setAcc('a1', patch);
      h.bw.pause('a1');
      h.advance(30 * 60 * 1000);
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      assert.strictEqual(h.bw.isBlind('a1'), false, `暂停态 ${JSON.stringify(patch)} 下不应触发`);
      h.setAcc('a1', { hasProblem: false, netDown: false, online: true, locked: false });
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      assert.strictEqual(h.bw.isBlind('a1'), false, `退出暂停态 ${JSON.stringify(patch)} 后首次失败不应计入暂停时长`);
    }

    // 还需要补足剩余 9 分钟的真实活跃失败才会触发（6 + 9 = 15 分钟）
    const remaining = Math.ceil((BLIND_THRESHOLD_MS - 6 * 60 * 1000) / 60000);
    for (let i = 1; i < remaining; i += 1) {
      h.advance(60 * 1000);
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      assert.strictEqual(h.bw.isBlind('a1'), false, `补足第 ${i} 分钟尚未满阈值`);
    }
    h.advance(60 * 1000);
    h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
    assert.strictEqual(h.bw.isBlind('a1'), true, '补足真实活跃失明时长后正常触发');
  });

  await test('退登 needs_qr、forget（parkAccount/removeAccount/destroyView）与 resetAll（换人/退登）彻底清零', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: true, unread: 0 }, extra: { a2: { loggedIn: true, unread: 1 } } });
    // a1 先成功读过对话（everHadChats = true），再触发失明
    h.bw.onChatListResult('a1', { ok: true, chats: [{ name: 'Emma' }] });
    const mins = Math.ceil(BLIND_THRESHOLD_MS / 60000);
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), true);

    // 退登（needs_qr）清零并重置 everHadChats
    h.bw.onLoginResult('a1', { state: 'needs_qr', reason: 'needs_qr' });
    assert.strictEqual(h.bw.isBlind('a1'), false);
    assert.strictEqual(h.changes.at(-1).blind, false);
    // 退登后重新登录一个空新号（unread: 0，未读过任何对话），不再继承旧号 everHadChats
    for (let i = 0; i <= mins + 5; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, '退登后重登空号不应继承旧号 everHadChats');

    // a2 触发失明后 forget 立即清零并通知
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onChatListResult('a2', { ok: false, reason: 'unrecognized' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a2'), true);
    h.bw.forget('a2');
    assert.strictEqual(h.bw.isBlind('a2'), false);
    assert.strictEqual(h.changes.at(-1).id, 'a2');
    assert.strictEqual(h.changes.at(-1).blind, false);

    // resetAll 清除所有号
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onChatListResult('a2', { ok: false, reason: 'unrecognized' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a2'), true);
    h.bw.resetAll();
    assert.strictEqual(h.bw.isBlind('a2'), false);
  });

  await test('wa-page.js 结构化失明原因：loginStateDetail / readChatList / readOpenChat 与观察者回调', async () => {
    assert.strictEqual(typeof waPage.loginStateDetail, 'function', 'wa-page 应导出 loginStateDetail');
    // 1) loginStateDetail 处理 isLoading / isDestroyed / timeout / 对象与字符串返回值
    const loadingWc = { isDestroyed: () => false, isLoading: () => true };
    assert.deepStrictEqual(await waPage.loginStateDetail(loadingWc), { state: 'unknown', reason: 'loading' });
    const deadWc = { isDestroyed: () => true, isLoading: () => false };
    assert.deepStrictEqual(await waPage.loginStateDetail(deadWc), { state: 'unknown', reason: 'destroyed' });

    const makeWc = (val) => ({
      isDestroyed: () => false,
      isLoading: () => false,
      executeJavaScriptInIsolatedWorld: async () => val,
    });
    assert.deepStrictEqual(await waPage.loginStateDetail(makeWc({ state: 'unknown', reason: 'use_here' })), { state: 'unknown', reason: 'use_here' });
    assert.deepStrictEqual(await waPage.loginStateDetail(makeWc({ state: 'unknown', reason: 'syncing' })), { state: 'unknown', reason: 'syncing' });
    assert.deepStrictEqual(await waPage.loginStateDetail(makeWc('logged_in')), { state: 'logged_in', reason: 'logged_in' });
    assert.strictEqual(await waPage.loginState(makeWc({ state: 'unknown', reason: 'use_here' })), 'unknown');
    assert.strictEqual(await waPage.loginState(makeWc({ state: 'logged_in', reason: 'logged_in' })), 'logged_in');

    // 2) isolatedObserver 接收 onChatList / onOpenChat（且仅触发一次）
    const seen = [];
    waPage.setIsolatedObserver({
      onChatList: (wc, res) => seen.push(['list', res]),
      onOpenChat: (wc, res) => seen.push(['chat', res]),
    });
    try {
      const listRes = await waPage.readChatList(makeWc({ ok: false, reason: 'unrecognized', filtered: false }));
      assert.strictEqual(listRes.reason, 'unrecognized');
      const chatRes = await waPage.readOpenChat(makeWc({ ok: false, why: 'transitional', title: 'Anna' }));
      assert.strictEqual(chatRes.why, 'transitional');
      assert.strictEqual(seen.length, 2);
      assert.strictEqual(seen[0][0], 'list');
      assert.strictEqual(seen[1][0], 'chat');
      assert.strictEqual(seen[1][1].why, 'transitional');
    } finally {
      waPage.setIsolatedObserver(null);
    }
  });

  await test('main.js 真实接线：teamStatusOf 优先级、checkLogin 喂入、生命周期重置与推状态', async () => {
    const teamStatusSrc = extractFn(mainSrc, 'function teamStatusOf(acc)');
    const checkLoginSrc = extractFn(mainSrc, 'async function checkLogin(acc)');
    const setProblemSrc = extractFn(mainSrc, 'function setProblem(id, problem)');
    const parkSrc = extractFn(mainSrc, 'function parkAccount(acc)');
    const destroySrc = extractFn(mainSrc, 'function destroyView(id)');
    const removeSrc = extractFn(mainSrc, 'async function removeAccount(id, { timeoutMs } = {})');
    const setLockedSrc = extractFn(mainSrc, 'function setLocked(on)');

    // 1) 在沙箱里真实运行 main.js 的 teamStatusOf 与 checkLogin
    let now = 10_000_000;
    const problems = new Map();
    const proxyHealth = new Map([['a1', { ok: true, ms: 42, country: 'DE' }]]);
    const loginStates = new Map([['a1', 'logged_in']]);
    const netDown = new Set();
    const bootQueued = new Set();
    const exitIps = new Map();
    const exitChanges = new Map();
    const notifier = { unread: new Map([['a1', 0]]), notify: () => {} };
    const loginChecking = new Set();
    const phoneRead = new Set(['a1']);
    const views = new Map([['a1', { webContents: { isDestroyed: () => false, isLoading: () => false } }]]);
    const recordedEvents = [];
    const pushes = [];
    let detailReturn = { state: 'unknown', reason: 'unrecognized' };

    const acc = { id: 'a1', name: 'Lukas', proxy: 'socks5://127.0.0.1:7890', teamNeedsProxy: false, mode: 'web' };
    const bw = createBlindWatch({
      now: () => now,
      startupGraceMs: 0,
      getAccountSnapshot: (id) => ({
        exists: id === 'a1',
        lite: false,
        parked: false,
        hasProblem: problems.has(id),
        netDown: netDown.has(id),
        online: true,
        locked: false,
        isLoading: false,
        loggedIn: loginStates.get(id) === 'logged_in',
        needsQr: loginStates.get(id) === 'needs_qr',
        unread: notifier.unread.get(id) || 0,
      }),
      onBlindEvent: (id) => { if (id === 'a1') recordedEvents.push('blind'); },
      onChange: () => pushes.push(bw.isBlind('a1')),
    });

    const ctx = vm.createContext({
      Set, Map, Array, Date, Math, String, Number, Boolean, Promise, console,
      problems, proxyHealth, loginStates, netDown, bootQueued, exitIps, exitChanges, notifier,
      loginChecking, phoneRead, views,
      electronNet: { isOnline: () => true },
      isParked: (a) => !!a._parked,
      accountStatus: () => 'ready',
      blindWatch: bw,
      netWatch: { forget: (id) => netDown.delete(id) },
      waPage: {
        loginStateDetail: async () => detailReturn,
        loginState: async () => detailReturn.state,
        readOwnNumber: async () => '',
      },
      team: { recordEvent: (_a, kind) => recordedEvents.push(kind) },
      clearDetectedPhone: () => {},
      setDetectedPhone: () => {},
      noteLoggedIn: () => {},
      armQrWatch: () => {},
      mcp: null,
      aiReader: { forget() {} },
      refresh: () => {},
    });
    vm.runInContext(`${teamStatusSrc}\n${checkLoginSrc}\n${setProblemSrc}\nthis.__exp = { teamStatusOf, checkLogin, setProblem };`, ctx);
    const { teamStatusOf, checkLogin } = ctx.__exp;

    // 正常时 ready
    assert.strictEqual(teamStatusOf(acc).state, 'ready');

    // 连续 checkLogin 返回 unknown(unrecognized) 满阈值 -> 触发 blind
    const step = 3 * 60 * 1000;
    const needed = Math.ceil(BLIND_THRESHOLD_MS / step);
    for (let i = 0; i <= needed; i += 1) {
      await checkLogin(acc);
      if (i < needed) now += step;
    }
    assert.strictEqual(bw.isBlind('a1'), true, 'checkLogin 喂入盲态状态机应触发 blind');
    assert.deepStrictEqual(recordedEvents, ['blind'], '应上报一次 blind 事件');

    // 单独 blind 时 teamStatusOf 返回 error 且不破坏 proxy_ok
    const stBlind = teamStatusOf(acc);
    assert.strictEqual(stBlind.state, 'error', '单独 blind 应向团队后台上报既有 error 状态');
    assert.strictEqual(stBlind.proxy_ok, true, 'blind 不应误改 proxy_ok');

    // teamStatusOf 优先级：needs_qr / problems / netDown / parked / teamNeedsProxy 均高于 blind
    netDown.add('a1');
    assert.strictEqual(teamStatusOf(acc).state, 'proxy_down', 'netDown 必须优先于 blind');
    netDown.delete('a1');

    loginStates.set('a1', 'needs_qr');
    assert.strictEqual(teamStatusOf(acc).state, 'needs_qr', 'needs_qr 必须优先于 blind');
    loginStates.set('a1', 'logged_in');

    problems.set('a1', { kind: 'proxyDown', title: 'x', short: 'x', text: 'x' });
    assert.strictEqual(teamStatusOf(acc).state, 'proxy_down', 'problems 必须优先于 blind');
    problems.delete('a1');

    acc._parked = true;
    assert.strictEqual(teamStatusOf(acc).state, 'stopped', 'isParked 必须优先于 blind');
    acc._parked = false;

    // checkLogin 恢复 logged_in -> 立即消警、teamStatusOf 恢复 ready
    detailReturn = { state: 'logged_in', reason: 'logged_in' };
    await checkLogin(acc);
    assert.strictEqual(bw.isBlind('a1'), false, 'checkLogin 恢复 logged_in 应立即消警');
    assert.strictEqual(teamStatusOf(acc).state, 'ready', '消警后 teamStatusOf 立即恢复 ready');

    // 2) 校验生命周期接线都已接入
    assert.ok(parkSrc.includes('blindWatch.forget('), 'parkAccount 必须清理 blindWatch');
    assert.ok(destroySrc.includes('blindWatch.forget('), 'destroyView 必须清理 blindWatch');
    assert.ok(removeSrc.includes('blindWatch.forget('), 'removeAccount 必须清理 blindWatch');
    assert.ok(setLockedSrc.includes('blindWatch.pauseAll('), 'setLocked 锁屏必须暂停 blindWatch');
    assert.ok(setProblemSrc.includes('blindWatch.pause('), 'setProblem 必须暂停 blindWatch');
    assert.ok(mainSrc.includes('blindWatch.noteResume()'), 'powerMonitor resume 必须调用 blindWatch.noteResume()');
    assert.ok(mainSrc.includes('blindWatch.resetAll()'), 'personChanged / onTokenGone 必须调用 blindWatch.resetAll()');
    assert.ok(mainSrc.includes('blindWatch.onChatListResult('), 'isolatedObserver 必须接入 onChatListResult');
    assert.ok(mainSrc.includes('blindWatch.onOpenChatResult('), 'isolatedObserver 必须接入 onOpenChatResult');
    assert.ok(/blind:\s*typeof blindWatch/.test(mainSrc), 'pushState 必须推送 acc.blind 字段');
  });

  await test('侧栏 UI（shell.js / shell.css）：失明黄点不撞红点、文案准确无中点、只用 Radix 变量', async () => {
    assert.ok(shellJs.includes('读不到对话，可能要更新软件'), 'shell.js 必须包含失明中文提示文案');
    assert.ok(shellJs.includes('dot warn'), 'shell.js 必须渲染失明黄点 .dot.warn');
    assert.ok(!/读不到对话[^'"`]*·/.test(shellJs), '侧栏失明文案严禁中点');
    assert.ok(shellCss.includes('.dot.warn') && shellCss.includes('var(--charcoal-amber-9)'), 'shell.css 必须用 Radix 琥珀色变量定义 .dot.warn');

    // 在极简 DOM 沙箱中执行 shell.js 的 accountRow(acc) 校验 DOM 优先级
    const accountRowSrc = extractFn(shellJs, 'function accountRow(acc)');
    const AccSub = require('../src/shell/acc-sub.js');
    const makeEl = (tag, attrs = {}, ...kids) => {
      const node = {
        tag,
        attrs: { ...attrs },
        children: [],
        append(...items) {
          for (const it of items) {
            if (it === null || it === undefined || it === false) continue;
            this.children.push(it);
          }
        },
      };
      node.append(...kids);
      return node;
    };
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (pred(node)) out.push(node);
      for (const c of node.children || []) findAll(c, pred, out);
      return out;
    };
    const ctx = vm.createContext({
      AccSub,
      s: { activeId: 'a1', page: 'account', locked: false, collapsed: false },
      h: (tag, attrs, ...kids) => makeEl(tag, attrs || {}, ...kids),
      avatarOf: () => makeEl('span', { class: 'avatar' }),
      icon: (name) => makeEl('i', { 'data-ico': name }),
      draggable: () => {},
      dropOn: () => {},
      window: { wa: { switchTo: () => {}, context: () => {} } },
    });
    vm.runInContext(`${accountRowSrc}\nthis.accountRow = accountRow;`, ctx);

    // 1) 单独 blind：黄点 .dot.warn + .acc-led.warn + .sub.warn + 文案
    const blindRow = ctx.accountRow({
      id: 'a1', name: 'Lukas', phone: '+49 151 2345 6789', color: '#30a46c',
      proxyLabel: '直连', mode: 'web', everLoggedIn: true, blind: true,
    });
    assert.strictEqual(findAll(blindRow, (n) => n.attrs.class === 'dot warn').length, 1, '失明应显示黄点 .dot.warn');
    assert.strictEqual(findAll(blindRow, (n) => n.attrs.class === 'dot bad').length, 0, '失明不应显示断线红点 .dot.bad');
    assert.strictEqual(findAll(blindRow, (n) => n.attrs.class === 'acc-led warn').length, 1, '失明应显示黄色状态灯');
    const subs = findAll(blindRow, (n) => typeof n.attrs.class === 'string' && n.attrs.class.includes('sub'));
    assert.strictEqual(subs.length, 1);
    assert.strictEqual(subs[0].attrs.class, 'sub warn');
    assert.strictEqual(subs[0].children[0], '读不到对话，可能要更新软件');
    assert.ok(blindRow.attrs.title.includes('读不到对话，可能要更新软件'), '悬停提示应包含失明提示');

    // 2) problem 与 blind 同时存在：红点优先，不撞色
    const probRow = ctx.accountRow({
      id: 'a1', name: 'Lukas', phone: '+49 151 2345 6789', color: '#30a46c',
      proxyLabel: '直连', mode: 'web', everLoggedIn: true, blind: true,
      problem: '代理连不上', problemShort: '代理断开',
    });
    assert.strictEqual(findAll(probRow, (n) => n.attrs.class === 'dot bad').length, 1, 'problem 应优先显示红点 .dot.bad');
    assert.strictEqual(findAll(probRow, (n) => n.attrs.class === 'dot warn').length, 0, 'problem 存在时不应叠黄点');

    // 3) 恢复正常（blind: false）：黄点与提示立即消失
    const okRow = ctx.accountRow({
      id: 'a1', name: 'Lukas', phone: '+49 151 2345 6789', color: '#30a46c',
      proxyLabel: '直连', mode: 'web', everLoggedIn: true, blind: false,
    });
    assert.strictEqual(findAll(okRow, (n) => n.attrs.class === 'dot warn').length, 0, '恢复后黄点必须彻底清除');
    assert.ok(!okRow.attrs.title.includes('读不到对话'), '恢复后悬停提示不残留');
  });

  await test('[B-1] 真实 READ_CHAT_CODE：Business 空对话、带年份中文/英文日期、撤回/通话行、zh-CN 上下午媒体与 ptt/canvas 归 transitional，未知行仍报 nomatch', async () => {
    const casesTransitional = [
      ['WhatsApp Business 0 消息空对话', '<div id="main"><header><span title="Acme Lash Co">Acme Lash Co</span></header><div role="row">2026年12月15日</div><div role="row"><span data-icon="business-info"></span><span>此商业账号使用来自 Meta 的安全服务来管理此对话。</span></div></div>'],
      ['英文 Business + 英文月份日期 + 限时消息', '<div id="main"><header><span title="Salon Paris">Salon Paris</span></header><div role="row">December 15, 2026</div><div role="row">15 Dec 2026</div><div role="row">This business account uses a secure service.</div><div role="row"><span data-icon="disappearing"></span>Disappearing messages are on</div></div>'],
      ['德/西/法日期 + 群创建 + 安全代码变更', '<div id="main"><header><span title="EU Team">EU Team</span></header><div role="row">Heute</div><div role="row">Ayer</div><div role="row">Aujourd\'hui</div><div role="row">Anna created group EU Team</div><div role="row">你的安全代码已更改</div></div>'],
      ['无 msg-container 的撤回行与通话记录行', '<div id="main"><header><span title="Carlos">Carlos</span></header><div role="row"><span data-icon="recalled"></span><span>此消息已删除</span></div><div role="row"><span data-icon="call-missed"></span><span>未接语音通话</span></div><div role="row"><span>You deleted this message</span></div><div role="row"><span>Missed video call</span></div></div>'],
      ['zh-CN 上下午时间图片行 + ptt 语音行 + canvas 动态贴纸 + PDF 文件行', '<div id="main"><header><span title="Lena">Lena</span></header><div role="row"><img src="blob:1"><span>下午 3:45</span></div><div role="row"><span data-icon="ptt-in"></span><span>0:18</span><span>上午 9:10</span></div><div role="row"><canvas></canvas><span>下午 4:02</span></div><div role="row"><span data-icon="document"></span><span>Catalog.pdf</span><span>2.4 MB</span><span>下午 4:05</span></div></div>'],
    ];
    for (const [label, html] of casesTransitional) {
      const r = await waPage.readOpenChat(makeDomWc(html));
      assert.strictEqual(r.ok, false, `${label}: ok 应为 false`);
      assert.strictEqual(r.why, 'transitional', `${label}: 应返回 transitional，实际 ${JSON.stringify(r)}`);
    }
    // 未知结构非系统消息行（含普通文字或带 emoji img 的改版消息行）仍必须准确报 nomatch
    const bad1 = await waPage.readOpenChat(makeDomWc('<div id="main"><header><span title="Client A">Client A</span></header><div role="row"><div>Can you quote 500 trays?</div></div></div>'));
    assert.strictEqual(bad1.why, 'nomatch', `未知非系统行应报 nomatch，实际 ${JSON.stringify(bad1)}`);
    const bad2 = await waPage.readOpenChat(makeDomWc('<div id="main"><header><span title="Client A">Client A</span></header><div role="row"><img alt="smile" src="data:,"><span>Need 200 boxes</span><span>下午 3:45</span></div></div>'));
    assert.strictEqual(bad2.why, 'nomatch', `带 emoji img 的改版文本消息行应报 nomatch，实际 ${JSON.stringify(bad2)}`);
  });

  await test('[B-2] 真实 CHECK_DETAIL_CODE：zh-CN「在此处使用 / 已在另一台电脑或浏览器中打开」与英文「open on another computer / Use WhatsApp here」返 use_here', async () => {
    const useHerePages = [
      ['zh-CN 按钮「在此处使用」', '<div><p>对话正在别处使用</p><button>  在此处使用 </button></div>'],
      ['zh-CN 正文「已在另一台电脑或浏览器中打开」', '<div><p>WhatsApp 已在另一台电脑或浏览器中打开。点击“在此处使用”即可继续。</p></div>'],
      ['zh-CN 正文「正在另一台计算机」', '<div><p>WhatsApp 正在另一台计算机上打开</p></div>'],
      ['EN 按钮「Use WhatsApp here」（含多余空白）', '<div><p>Session conflict</p><div role="button">Use   WhatsApp\n here</div></div>'],
      ['EN 正文「open on another computer」', '<div><p>WhatsApp is open on another computer. Click "Use WhatsApp here" to use it in this window.</p></div>'],
    ];
    for (const [label, html] of useHerePages) {
      const d = await waPage.loginStateDetail(makeDomWc(html));
      assert.deepStrictEqual(d, { state: 'unknown', reason: 'use_here' }, `${label}: 应返 use_here，实际 ${JSON.stringify(d)}`);
    }
    // 真实改版未知 DOM 仍准确报 unrecognized
    const unk = await waPage.loginStateDetail(makeDomWc('<div id="new-root"><section><div>Lena Weber</div><div>Order 200 boxes</div></section></div>'));
    assert.deepStrictEqual(unk, { state: 'unknown', reason: 'unrecognized' });
  });

  await test('[B-3] 真实 LIST_CODE：全部已归档或空收件箱返 empty，大批量未识别 list-item-* 仍返 unrecognized', async () => {
    const emptyCases = [
      ['全部已归档（无 row，含 archive 图标）', '<div id="side"><div id="pane-side"><button><span data-icon="archived"></span><span>已归档</span><span>12</span></button></div></div>'],
      ['全部已归档（1 个归档 row 无 span[title]）', '<div id="side"><div id="pane-side"><div role="row"><span data-testid="archived"></span><span>Archived</span><span>4</span></div></div></div>'],
      ['空收件箱中文「暂无对话」', '<div id="side"><div id="pane-side"><div>暂无对话，开始新对话</div></div></div>'],
      ['空收件箱英文「No chats」', '<div id="side"><div id="pane-side"><div data-testid="empty-state">No chats</div></div></div>'],
    ];
    for (const [label, html] of emptyCases) {
      const r = await waPage.readChatList(makeDomWc(html));
      assert.strictEqual(r.ok, false, `${label}: ok 应为 false`);
      assert.strictEqual(r.reason, 'empty', `${label}: 应返 empty，实际 ${JSON.stringify(r)}`);
    }
    // 大批量未识别 list-item-*（即使带一个归档按钮）仍必须报 unrecognized
    const brokenList = '<div id="side"><div id="pane-side">'
      + '<button><span data-icon="archived"></span>Archived</button>'
      + '<div role="row" data-testid="list-item-0"><div>Lena Weber</div></div>'
      + '<div role="row" data-testid="list-item-1"><div>Carlos Garcia</div></div>'
      + '<div role="row" data-testid="list-item-2"><div>Emma Brown</div></div>'
      + '</div></div>';
    const badList = await waPage.readChatList(makeDomWc(brokenList));
    assert.strictEqual(badList.ok, false);
    assert.strictEqual(badList.reason, 'unrecognized', `大批量未识别 list-item-* 应报 unrecognized，实际 ${JSON.stringify(badList)}`);
  });

  await test('[I-1] 信号 C 置位后收到 nochat 或页面重载立即自动消警，跨 nochat 散点 nomatch 不拼凑累加，且保留 everHadChats', async () => {
    const h = makeHarness({ startupGraceMs: 0, acc: { loggedIn: true, unread: 0 } });
    // 先成功读一次列表，建立 everHadChats = true
    h.bw.onChatListResult('a1', { ok: true, chats: [{ name: 'Lena' }] });
    // 信号 C 连续 nomatch 满阈值触发失明
    const mins = Math.ceil(BLIND_THRESHOLD_MS / 60000);
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onOpenChatResult('a1', { ok: false, why: 'nomatch', title: 'Lena' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), true);

    // 1) 回到欢迎页（why: 'nochat'）必须立即消警
    h.bw.onOpenChatResult('a1', { ok: false, why: 'nochat' });
    assert.strictEqual(h.bw.isBlind('a1'), false, '信号 C 置位后收到 nochat 必须立即消警');
    assert.strictEqual(h.changes.at(-1).blind, false);

    // 2) 跨 nochat 的多次 5 分钟孤立 nomatch 绝不能拼凑累加触发失明
    for (let round = 0; round < 5; round += 1) {
      for (let m = 0; m < 6; m += 1) {
        h.bw.onOpenChatResult('a1', { ok: false, why: 'nomatch', title: `Chat ${round}` });
        if (m < 5) h.advance(60 * 1000);
      }
      assert.strictEqual(h.bw.isBlind('a1'), false, `第 ${round + 1} 轮 5 分钟 nomatch 不应触发`);
      h.bw.onOpenChatResult('a1', { ok: false, why: 'nochat' });
      h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), false, '跨 nochat 的孤立 5 分钟 nomatch 绝不可拼凑累加触发失明');

    // 3) 页面重载（pause(id, { clearChat: true }) / clearChatSignal）也能立即清除已置位的信号 C 且不抹掉 everHadChats
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onOpenChatResult('a1', { ok: false, why: 'nomatch', title: 'Lena' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), true);
    h.bw.pause('a1', { clearChat: true });
    assert.strictEqual(h.bw.isBlind('a1'), false, '主框架重载 pause({ clearChat: true }) 必须立即清除信号 C 失明');

    // 验证 everHadChats 未被误清：即使 unread=0，列表持续 unrecognized 仍能正常触发信号 B
    for (let i = 0; i <= mins; i += 1) {
      h.bw.onChatListResult('a1', { ok: false, reason: 'unrecognized' });
      if (i < mins) h.advance(60 * 1000);
    }
    assert.strictEqual(h.bw.isBlind('a1'), true, 'clearChat 不应误清 everHadChats');
  });

  await test('[I-2 & N-1] main.js 换号 phoneRead 清理、did-finish-load needs_qr、setDetectedPhone 兜底及 logout/426/did-start-loading 接线', async () => {
    const setDetectedSrc = extractFn(mainSrc, 'function setDetectedPhone(acc, phone)');
    const destroySrc = extractFn(mainSrc, 'function destroyView(id)');
    const refreshSrc = extractFn(mainSrc, 'function refresh()');
    const createViewSrc = extractFn(mainSrc, 'async function createView(acc, loadDelay = 0)');
    const logoutIdx = mainSrc.indexOf("handleShell('team:logout'");
    assert.ok(logoutIdx >= 0, '找不到 team:logout');
    const logoutSrc = mainSrc.slice(logoutIdx, mainSrc.indexOf("onShell('team:later'", logoutIdx));

    // I-2a: setDetectedPhone 在 !prevDetected && !acc.phoneManual && cleanDetected(acc.phone) !== detected 时触发 resetAccount
    const resetCalls = [];
    const saved = [];
    const ctx = vm.createContext({
      cleanDetected: (p) => String(p || '').replace(/\D/g, ''),
      blindWatch: { resetAccount: (id) => resetCalls.push(id) },
      saveAccounts: () => saved.push(1),
      pushState: () => {},
    });
    vm.runInContext(`${setDetectedSrc}\nthis.setDetectedPhone = setDetectedPhone;`, ctx);
    // 场景 1：旧号 phoneDetected 已被清，但自动填过的 acc.phone 仍是旧号，新读到不同号码 -> 必须 resetAccount
    const accSwap = { id: 's1', phone: '+49 151 2345 6789', phoneDetected: '', phoneManual: false };
    ctx.setDetectedPhone(accSwap, '+44 7700 900123');
    assert.deepStrictEqual(resetCalls, ['s1'], '!prevDetected 且非手填旧号与新号不同时必须触发 resetAccount');
    // 场景 2：手填号码（phoneManual=true）首次读到本号 -> 不误清
    const accManual = { id: 's2', phone: '+49 151 2345 6789', phoneDetected: '', phoneManual: true };
    ctx.setDetectedPhone(accManual, '+44 7700 900123');
    assert.deepStrictEqual(resetCalls, ['s1'], '手填号码首次检测到不应误触发 resetAccount');

    // I-2b: destroyView 与 did-start-loading 清 phoneRead，did-finish-load 检出 needs_qr 喂给 blindWatch
    assert.ok(destroySrc.includes('phoneRead.delete(id)'), 'destroyView 必须清理 phoneRead');
    const startLoadIdx = createViewSrc.indexOf("wc.on('did-start-loading'");
    const startLoadBlock = createViewSrc.slice(startLoadIdx, createViewSrc.indexOf('let settleRun', startLoadIdx));
    assert.ok(startLoadBlock.includes('phoneRead.delete(acc.id)'), 'did-start-loading 必须清理 phoneRead');
    assert.ok(startLoadBlock.includes('blindWatch.pause(acc.id'), 'did-start-loading 必须暂停并清理信号 C（N-1 & I-1）');
    const finishSettleIdx = createViewSrc.indexOf('let settleRun');
    const finishSettleBlock = createViewSrc.slice(finishSettleIdx, createViewSrc.indexOf("wc.on('did-fail-load'", finishSettleIdx));
    assert.ok(finishSettleBlock.includes("if (st === 'needs_qr')") && finishSettleBlock.includes('blindWatch.onLoginResult(acc.id'), 'did-finish-load 检出 needs_qr 必须喂给 blindWatch');

    // N-1: team:logout 调 resetAll()，refresh() 进入 426 upgradeLocked 调 pauseAll()
    assert.ok(logoutSrc.includes('blindWatch.resetAll()'), 'team:logout 必须调用 blindWatch.resetAll()');
    const upgBlock = refreshSrc.slice(refreshSrc.indexOf('if (upgNow && !upgradeWasLocked)'), refreshSrc.indexOf('if (upgNow !== upgradeWasLocked)'));
    assert.ok(upgBlock.includes('blindWatch.pauseAll()'), 'refresh() 进入 426 upgradeLocked 必须调用 blindWatch.pauseAll()');
  });

  await test('[R2-B1] 真实 LIST_CODE：纯 E2E 空收件箱返 empty；顶部已归档 + 下方 10 个无 role=row 或 2 个无 list-item-* 改版会话必须返 unrecognized', async () => {
    // ① 清空收件箱后仅剩底部端到端加密提示（中/英）-> empty
    const e2eEmptyZh = '<div id="side"><div id="pane-side"><span data-icon="lock-small"></span>你的个人消息受端到端加密保护</div></div>';
    const rZh = await waPage.readChatList(makeDomWc(e2eEmptyZh));
    assert.strictEqual(rZh.ok, false);
    assert.strictEqual(rZh.reason, 'empty', `中文 E2E 空收件箱应返 empty，实际 ${JSON.stringify(rZh)}`);

    const e2eEmptyEn = '<div id="side"><div id="pane-side"><p><span data-icon="lock-small"></span><span>Your personal messages are end-to-end encrypted</span></p></div></div>';
    const rEn = await waPage.readChatList(makeDomWc(e2eEmptyEn));
    assert.strictEqual(rEn.ok, false);
    assert.strictEqual(rEn.reason, 'empty', `英文 E2E 空收件箱应返 empty，实际 ${JSON.stringify(rEn)}`);

    // ② 顶部有「已归档」按钮 + 下方 10 个改版无 role="row" 会话行 -> unrecognized
    const tenChats = Array.from({ length: 10 }, (_, i) => `<div class="chat-card"><span>Client ${i + 1}</span><span>Need 100 boxes</span></div>`).join('');
    const archivedPlus10 = `<div id="side"><div id="pane-side"><button><span data-icon="archived"></span><span>已归档</span><span>3</span></button>${tenChats}</div></div>`;
    const r10 = await waPage.readChatList(makeDomWc(archivedPlus10));
    assert.strictEqual(r10.ok, false);
    assert.strictEqual(r10.reason, 'unrecognized', `顶部已归档 + 10 个无 role=row 改版会话必须返 unrecognized，实际 ${JSON.stringify(r10)}`);

    // ③ 顶部有「已归档」按钮 + 下方 2 个无 data-testid="list-item-*" 活跃改版行（含 role=row 与无 role=row 两种）-> unrecognized
    const archivedPlus2Rows = '<div id="side"><div id="pane-side">'
      + '<button><span data-icon="archived"></span><span>已归档</span><span>2</span></button>'
      + '<div role="row"><div>Lena Weber</div><div>Quote for 0.07mm D curl</div></div>'
      + '<div role="row"><div>Carlos Garcia</div><div>Shipped today</div></div>'
      + '</div></div>';
    const r2Rows = await waPage.readChatList(makeDomWc(archivedPlus2Rows));
    assert.strictEqual(r2Rows.ok, false);
    assert.strictEqual(r2Rows.reason, 'unrecognized', `顶部已归档 + 2 个无 list-item-* 改版 row 必须返 unrecognized，实际 ${JSON.stringify(r2Rows)}`);

    const archivedPlus2Divs = '<div id="side"><div id="pane-side">'
      + '<div><button><span data-icon="archived"></span><span>Archived</span><span>2</span></button>'
      + '<div><span>Lena</span><span>Hi</span></div>'
      + '<div><span>Max</span><span>OK</span></div></div>'
      + '</div></div>';
    const r2Divs = await waPage.readChatList(makeDomWc(archivedPlus2Divs));
    assert.strictEqual(r2Divs.ok, false);
    assert.strictEqual(r2Divs.reason, 'unrecognized', `顶部已归档 + 2 个短文本改版 div 必须返 unrecognized，实际 ${JSON.stringify(r2Divs)}`);
  });

  await test('[R2-N1] 真实 READ_CHAT_CODE：发出方撤回文案「你删除了此消息 / 你刪除了這則訊息」归 transitional', async () => {
    const recallZh = '<div id="main"><header><span title="Lena">Lena</span></header><div role="row"><span>你删除了此消息</span></div><div role="row"><span>你刪除了這則訊息</span></div></div>';
    const r = await waPage.readOpenChat(makeDomWc(recallZh));
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.why, 'transitional', `发出方撤回文案应返 transitional，实际 ${JSON.stringify(r)}`);
  });

  await test('[R2-N2] 真实 CHECK_DETAIL_CODE：84KB 重复「点击」页面无 ReDoS（耗时 < 5ms），正常「点击此处以在此处使用 WhatsApp」仍命中 use_here', async () => {
    const okUseHere = await waPage.loginStateDetail(makeDomWc('<div><p>点击此处以在此处使用 WhatsApp</p></div>'));
    assert.deepStrictEqual(okUseHere, { state: 'unknown', reason: 'use_here' }, '正常限距文案应准确命中 use_here');

    const floodHtml = `<div>${'点击'.repeat(42000)}</div>`;
    const wc = makeDomWc(floodHtml);
    // 预热一次极短页面避免首次 vm 编译噪音
    await waPage.loginStateDetail(makeDomWc('<div>warmup</div>'));
    const t0 = performance.now();
    const res = await waPage.loginStateDetail(wc);
    const elapsedMs = performance.now() - t0;
    assert.deepStrictEqual(res, { state: 'unknown', reason: 'unrecognized' });
    assert.ok(elapsedMs < 5, `84KB 重复「点击」页面耗时 ${elapsedMs.toFixed(2)}ms 超过 5ms 红线（疑似 ReDoS 回溯）`);
    console.log(`  [R2-N2 实测] 84KB 重复「点击」页面耗时：${elapsedMs.toFixed(2)}ms`);
  });

  if (failures > 0) {
    console.error(`check-blind-watch 失败：${failures} 项`);
    process.exit(1);
  }
  console.log('check-blind-watch OK');
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
