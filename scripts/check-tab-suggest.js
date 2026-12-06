// 空输入框「Tab 联想」纯 Node 单测（无窗口，覆盖核心状态机、协议体、LRU 缓存、防抖/AbortController/防串台、
// Tab/Esc 键盘守卫、老服务端 400/426 静默隔离与 translate-ipc 接线）。
// 用法：node scripts/check-tab-suggest.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const {
  TabSuggest,
  buildSuggestContext,
  suggestBody,
  sanitizeSuggest,
  shouldAcceptTab,
  SUGGEST_CHAT_MAX_BYTES,
  SUGGEST_CACHE_MAX,
} = require('../src/tab-suggest');
const { Translator } = require('../src/translate');
const { makeWebSuggestPaste } = require('../src/compose-insert');
const { fakeCloud } = require('./fixtures/fake-cloud');
const { EventEmitter } = require('events');

let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? '通过' : '失败'}：${msg}`);
  if (!ok) failures += 1;
};

// 可控假时钟与定时器
function fakeClock(start = new Date(2026, 11, 6, 10, 0).getTime()) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const setTimer = (fn, ms) => {
    const id = ++seq;
    timers.set(id, { at: now + ms, fn });
    return id;
  };
  const clearTimer = (id) => { timers.delete(id); };
  const advance = async (ms) => {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!next || t.at < next.t.at)) next = { id, t };
      }
      if (!next) break;
      now = next.t.at;
      timers.delete(next.id);
      next.t.fn();
      await new Promise((r) => setImmediate(r));
    }
    now = target;
  };
  return { now: () => now, setTimer, clearTimer, advance, pending: () => timers.size };
}

(async () => {
  // 1) buildSuggestContext + suggestBody：逐字节协议、6-8 条裁剪、<= 8 KB、零 PII、标签转义
  {
    const fixedNow = new Date(2026, 11, 6, 15, 0).getTime();
    const msgs = Array.from({ length: 12 }, (_, i) => ({
      out: i % 2 === 1,
      text: i === 11 ? 'Can you quote <chat>500 pcs</chat> & </text> for Berlin?' : `Message #${i}`,
      name: 'Emma Schneider',
      phone: '+49 151 12345678',
      jid: '4915112345678@c.us',
      wechat: 'wx_secret',
    }));
    const ctx = buildSuggestContext({ msgs, target: '德语', now: fixedNow });
    const body = suggestBody(ctx);
    assert.deepStrictEqual(Object.keys(body), ['v', 'purpose', 'temperature', 'max_tokens', 'suggestCtx']);
    assert.strictEqual(body.v, 2);
    assert.strictEqual(body.purpose, 'suggest');
    assert.strictEqual(body.temperature, 0.3);
    assert.strictEqual(body.max_tokens, 120);
    assert.strictEqual(ctx.target, '德语');
    assert.strictEqual(ctx.today, '2026-12-06');
    assert.strictEqual(ctx.chat.length, 8);
    assert.deepStrictEqual(ctx.chat[0], { who: 'in', text: 'Message #4' });
    assert.deepStrictEqual(ctx.chat[7], { who: 'out', text: 'Can you quote ＜chat>500 pcs＜/chat> & ＜/text> for Berlin?' });
    const raw = JSON.stringify(body);
    assert(!raw.includes('Emma Schneider') && !raw.includes('4915112345678') && !raw.includes('wx_secret'));
    assert(Buffer.byteLength(JSON.stringify(ctx.chat), 'utf8') <= SUGGEST_CHAT_MAX_BYTES);
    // 超长多条消息裁剪至 <= 8 KB
    const huge = Array.from({ length: 8 }, (_, i) => ({ out: i % 2 === 1, text: `汉`.repeat(2000) }));
    const hugeCtx = buildSuggestContext({ msgs: huge, target: '英语', now: fixedNow });
    assert(hugeCtx.chat.length >= 1 && hugeCtx.chat.length <= 8);
    assert(Buffer.byteLength(JSON.stringify(hugeCtx), 'utf8') <= SUGGEST_CHAT_MAX_BYTES);
    check(true, '协议体 v:2 / purpose:suggest / temperature:0.3 / max_tokens:120、8 条裁剪、<= 8 KB、零 PII 与标签转义');
  }

  // 2) sanitizeSuggest：空串与含「【」静默丢弃
  {
    assert.strictEqual(sanitizeSuggest(''), '');
    assert.strictEqual(sanitizeSuggest('   \n\t '), '');
    assert.strictEqual(sanitizeSuggest('【要点】报价 5 美元'), '');
    assert.strictEqual(sanitizeSuggest('Sure, I will check 【soon】.'), '');
    assert.strictEqual(sanitizeSuggest('  Yes, 500 trays are in stock.  '), 'Yes, 500 trays are in stock.');
    check(true, 'sanitizeSuggest：空串与含「【」静默丢弃，正常建议保留');
  }

  // 3) shouldAcceptTab 键盘守卫
  {
    const base = { focused: true, empty: true, hasSuggestion: true, composing: false };
    assert.strictEqual(shouldAcceptTab({ key: 'Tab' }, base), true);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab' }, { ...base, focused: false }), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab' }, { ...base, empty: false }), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab' }, { ...base, hasSuggestion: false }), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab' }, { ...base, composing: true }), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', isComposing: true }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', keyCode: 229 }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', shiftKey: true }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', ctrlKey: true }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', metaKey: true }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Tab', altKey: true }, base), false);
    assert.strictEqual(shouldAcceptTab({ key: 'Enter' }, base), false);
    check(true, 'shouldAcceptTab：仅聚焦+空框+有建议+无修饰键+非输入法态放行 Tab');
  }

  // 4) 触发门禁、300ms 防抖、LRU 缓存、新消息刷新与 Esc 本轮忽略
  {
    const clk = fakeClock();
    let aiEnabled = false;
    const reqs = [];
    const states = [];
    const ts = new TabSuggest({
      enabled: () => aiEnabled,
      fetch: async (ctx, signal) => {
        reqs.push({ ctx, signal });
        return `Reply #${reqs.length} (${ctx.target})`;
      },
      onChange: (st) => states.push(st),
      now: clk.now,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
      debounceMs: 300,
      cacheMax: 30,
    });

    const chatA = { accountId: 'a1', chatKey: 'cA', lastIncomingSig: 's1', lastWho: 'in', msgs: [{ out: false, text: 'Price for 200 pcs?' }], target: '英语' };

    // aiReply 未启用：零请求、零 UI
    ts.updateChat(chatA);
    await clk.advance(500);
    assert.strictEqual(reqs.length, 0);
    assert.strictEqual(ts.current().text, '');

    // 启用后但最后一条是业务员自己发的（who === 'out'）：零请求、零 UI
    aiEnabled = true;
    ts.updateChat({ ...chatA, lastWho: 'out' });
    await clk.advance(500);
    assert.strictEqual(reqs.length, 0);
    assert.strictEqual(ts.current().text, '');

    // 最后一条来自客户 + 空框：299ms 不发，300ms 发一次
    ts.updateChat(chatA);
    await clk.advance(250);
    assert.strictEqual(reqs.length, 0, '未满 300ms 防抖不发请求');
    // 同聊天重复刷新不重置防抖
    ts.updateChat(chatA);
    await clk.advance(50);
    assert.strictEqual(reqs.length, 1, '满 300ms 发出唯一一次请求');
    assert.strictEqual(ts.current().text, 'Reply #1 (英语)');

    // 切到聊天 B 再切回聊天 A：聊天 A 命中缓存，零重复请求，秒出上次建议
    const chatB = { accountId: 'a1', chatKey: 'cB', lastIncomingSig: 'sb1', lastWho: 'in', msgs: [{ out: false, text: 'Bonjour?' }], target: '法语' };
    ts.updateChat(chatB);
    assert.strictEqual(ts.current().text, '', '切聊天立即清掉上一个聊天的幽灵字');
    await clk.advance(300);
    assert.strictEqual(reqs.length, 2);
    assert.strictEqual(ts.current().text, 'Reply #2 (法语)');

    ts.updateChat(chatA);
    assert.strictEqual(ts.current().text, 'Reply #1 (英语)', '切回聊天 A 命中 LRU 缓存秒出');
    await clk.advance(500);
    assert.strictEqual(reqs.length, 2, '缓存命中零重复请求');

    // 打字立即消失；删空后从缓存柔和复现
    ts.updateComposer({ accountId: 'a1', empty: false, composing: false, focused: true });
    assert.strictEqual(ts.current().text, '', '打字立即隐藏幽灵字');
    ts.updateComposer({ accountId: 'a1', empty: true, composing: false, focused: true });
    assert.strictEqual(ts.current().text, 'Reply #1 (英语)', '删空后按缓存柔和复现');
    assert.strictEqual(reqs.length, 2);

    // Tab 接受：消费并返回建议文本，隐藏幽灵字
    const accepted = ts.accept({ accountId: 'a1', chatKey: 'cA', lastIncomingSig: 's1' });
    assert.strictEqual(accepted, 'Reply #1 (英语)');
    assert.strictEqual(ts.current().text, '', 'Tab 上屏后立即隐藏幽灵字');

    // 输入法组合态（compositionstart）：不显示、不请求
    ts.updateComposer({ accountId: 'a1', empty: true, composing: true, focused: true });
    await clk.advance(400);
    assert.strictEqual(ts.current().text, '');
    ts.updateComposer({ accountId: 'a1', empty: true, composing: false, focused: true });
    assert.strictEqual(ts.current().text, 'Reply #1 (英语)');

    // 按 Esc 忽略：立即隐藏；再打字后删空本轮不再复现；直到客户发新消息（lastIncomingSig 变化）才刷新
    ts.dismiss();
    assert.strictEqual(ts.current().text, '', '按 Esc 立即隐藏');
    ts.updateComposer({ accountId: 'a1', empty: false, composing: false, focused: true });
    ts.updateComposer({ accountId: 'a1', empty: true, composing: false, focused: true });
    await clk.advance(500);
    assert.strictEqual(ts.current().text, '', 'Esc 后删空本轮不再复现');
    assert.strictEqual(reqs.length, 2, 'Esc 后不发新请求');

    ts.updateChat({ ...chatA, lastIncomingSig: 's2', msgs: [{ out: false, text: 'Any discount for 500?' }] });
    await clk.advance(300);
    assert.strictEqual(reqs.length, 3, '客户发新消息刷新指纹后重新请求');
    assert.strictEqual(ts.current().text, 'Reply #3 (英语)');

    check(true, '触发条件、300ms 防抖、LRU 缓存复用、打字隐藏/删空复现、Esc 本轮忽略与新消息刷新');
  }

  // 5) AbortController 取消在途请求与晚到旧响应严格防串台
  {
    const clk = fakeClock();
    const pending = [];
    const ts = new TabSuggest({
      enabled: () => true,
      fetch: (_ctx, signal) => new Promise((resolve) => {
        pending.push({ signal, resolve });
      }),
      now: clk.now,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
      debounceMs: 300,
    });
    const chat1 = { accountId: 'a1', chatKey: 'c1', lastIncomingSig: 'm1', lastWho: 'in', msgs: [{ out: false, text: 'Hi 1' }], target: '英语' };
    const chat2 = { accountId: 'a1', chatKey: 'c2', lastIncomingSig: 'm2', lastWho: 'in', msgs: [{ out: false, text: 'Hi 2' }], target: '德语' };

    ts.updateChat(chat1);
    await clk.advance(300);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].signal.aborted, false);

    // 切聊天立刻 abort 在途请求，且即使旧 Promise 无视 signal 晚到，绝不串台到 chat2
    ts.updateChat(chat2);
    assert.strictEqual(pending[0].signal.aborted, true, '切聊天立即 abort 在途请求');
    pending[0].resolve('Stale reply for chat1');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(ts.current().text, '', '晚到旧响应不串台显示');

    // chat2 请求在途时用户开始打字：立刻 abort，晚到响应丢弃
    await clk.advance(300);
    assert.strictEqual(pending.length, 2);
    ts.updateComposer({ accountId: 'a1', empty: false, composing: false, focused: true });
    assert.strictEqual(pending[1].signal.aborted, true, '开始打字立即 abort 在途请求');
    pending[1].resolve('Late reply while typing');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(ts.current().text, '', '打字期间晚到响应不显示');

    // 切账号同样立即 abort
    ts.updateComposer({ accountId: 'a1', empty: true, composing: false, focused: true });
    await clk.advance(300);
    assert.strictEqual(pending.length, 3);
    ts.updateChat({ accountId: 'a2', chatKey: 'c3', lastIncomingSig: 'm3', lastWho: 'in', msgs: [{ out: false, text: 'Hi 3' }], target: '法语' });
    assert.strictEqual(pending[2].signal.aborted, true, '切账号立即 abort 在途请求');

    check(true, '切聊天/打字/切账号立即 AbortController 取消，晚到旧响应零串台');
  }

  // 6) LRU 容量 30 条淘汰
  {
    const clk = fakeClock();
    let n = 0;
    const ts = new TabSuggest({
      enabled: () => true,
      fetch: async () => `S${++n}`,
      now: clk.now,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
      debounceMs: 10,
      cacheMax: SUGGEST_CACHE_MAX,
    });
    for (let i = 1; i <= SUGGEST_CACHE_MAX; i += 1) {
      ts.updateChat({ accountId: 'a1', chatKey: `k${i}`, lastIncomingSig: `sig${i}`, lastWho: 'in', msgs: [{ out: false, text: `hi ${i}` }], target: '英语' });
      await clk.advance(10);
    }
    assert.strictEqual(n, 30);
    // 访问 k1 刷新其 LRU 新鲜度
    ts.updateChat({ accountId: 'a1', chatKey: 'k1', lastIncomingSig: 'sig1', lastWho: 'in', msgs: [{ out: false, text: 'hi 1' }], target: '英语' });
    assert.strictEqual(ts.current().text, 'S1');
    assert.strictEqual(n, 30);
    // 插入第 31 条：应淘汰最旧未访问的 k2，而保留 k1
    ts.updateChat({ accountId: 'a1', chatKey: 'k31', lastIncomingSig: 'sig31', lastWho: 'in', msgs: [{ out: false, text: 'hi 31' }], target: '英语' });
    await clk.advance(10);
    assert.strictEqual(n, 31);
    assert.strictEqual(ts.cache.size, 30);
    ts.updateChat({ accountId: 'a1', chatKey: 'k1', lastIncomingSig: 'sig1', lastWho: 'in', msgs: [{ out: false, text: 'hi 1' }], target: '英语' });
    assert.strictEqual(ts.current().text, 'S1');
    assert.strictEqual(n, 31, '最近访问的 k1 未被淘汰');
    ts.updateChat({ accountId: 'a1', chatKey: 'k2', lastIncomingSig: 'sig2', lastWho: 'in', msgs: [{ out: false, text: 'hi 2' }], target: '英语' });
    await clk.advance(10);
    assert.strictEqual(n, 32, '最旧未访问的 k2 被淘汰并重新请求');
    check(true, 'LRU 容量 30 条精确淘汰最久未用项');
  }

  // 7) Translator.suggest + fakeCloud：协议校验、空串/含【、老服务端 400/426（含与不含 min_version）/429/超时/断网全静默且零触发 onUpgradeRequired
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tab-suggest-'));
    try {
      const cloud = fakeCloud();
      let upgradeHits = 0;
      const tr = new Translator({
        dir,
        fetch: (u, o) => cloud.session.fetch(u, o),
        cloud: cloud.login,
        onUpgradeRequired: () => { upgradeHits += 1; },
      });
      const ctx = buildSuggestContext({
        msgs: [{ out: false, text: 'Do you ship to France?' }],
        target: '英语',
        now: new Date(2026, 11, 6).getTime(),
      });
      // 正常响应 + 核对发出的 JSON 逐字节契约
      const okText = await tr.suggest(ctx);
      assert.strictEqual(okText, 'Sure, let me check that for you right away.');
      assert.strictEqual(cloud.calls.length, 1);
      assert.deepStrictEqual(cloud.calls[0].body, {
        v: 2,
        purpose: 'suggest',
        temperature: 0.3,
        max_tokens: 120,
        suggestCtx: {
          target: '英语',
          today: '2026-12-06',
          chat: [{ who: 'in', text: 'Do you ship to France?' }],
        },
      });
      // 老服务端 400、无 min_version 426、带 min_version 426、429 限流、500、断网、主动取消：全静默返回空串，零触发 onUpgradeRequired，不改 stats
      cloud.next(
        { status: 400, error: 'bad_input' },
        { status: 426, error: 'old_version' },
        { status: 426, error: 'old_version', extra: { min_version: '9.9.9' } },
        { status: 429, error: 'rate_limited' },
        { status: 500, error: 'server_error' },
        'net',
        { status: 200, body: { ok: true, text: '【说明】不能用' } },
        { status: 200, body: { ok: true, text: '   ' } },
      );
      for (let i = 0; i < 6; i += 1) {
        const r = await tr.suggest(ctx);
        assert.strictEqual(r, '', `错误场景 #${i + 1} 必须静默返回空串`);
      }
      assert.strictEqual(sanitizeSuggest(await tr.suggest(ctx)), '', '含「【」静默忽略');
      assert.strictEqual(sanitizeSuggest(await tr.suggest(ctx)), '', '纯空白静默忽略');
      assert.strictEqual(upgradeHits, 0, 'purpose:suggest 遇 426（无论是否带 min_version）绝不触发全局 onUpgradeRequired');
      assert.strictEqual(tr.stats.fail, 0, '后台联想失败不污染翻译统计');
      assert.strictEqual(tr.busy, null, '后台联想不占翻译通道');

      // 主动 AbortController 取消
      cloud.next('hang');
      const ac = new AbortController();
      const p = tr.suggest(ctx, ac.signal);
      setTimeout(() => ac.abort('cancel'), 20);
      assert.strictEqual(await p, '', '被取消时静默返回空串');

      // 未登录：不发任何请求
      cloud.logout();
      const before = cloud.calls.length;
      assert.strictEqual(await tr.suggest(ctx), '');
      assert.strictEqual(cloud.calls.length, before, '未登录零请求');
      check(true, 'Translator.suggest + fakeCloud：协议对齐、400/426/429/断网/取消/未登录全静默，零触发 426 强升');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 8) translate-ipc 接线测试：B-1/B-2（jid 防串台与 resetSuggest）、I-3（clearAll/clearSuggest）、I-4（target 进键 + dock:lang/tr:lang 刷新）
  {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-suggest-ipc-'));
    const origLoad = Module._load;
    Module._load = function (req, ...rest) {
      if (req === 'electron') {
        return {
          app: { getPath: () => ud, isPackaged: false },
          session: { fromPartition: () => ({ setProxy: async () => {} }) },
          shell: {},
          ipcMain: { handle() {}, on() {} },
          BrowserWindow: class {},
        };
      }
      return origLoad.call(this, req, ...rest);
    };
    const { setupTranslateIpc } = require('../src/translate-ipc');
    Module._load = origLoad;
    try {
      const handlers = {};
      const ons = {};
      const sent = [];
      const fetchedTargets = [];
      let curJid = '4915111111111@s.whatsapp.net';
      let chatLangs = {};
      let accLangs = {};
      const ctx = {
        handleShell: (n, f) => { handlers[n] = f; },
        onShell: (n, f) => { ons[n] = f; },
        findAcc: (id) => (id === 'l1' ? { id: 'l1', mode: 'lite' } : null),
        isLite: (a) => a.mode === 'lite',
        views: new Map(),
        problems: new Set(),
        parkedCustomer: () => false,
        panelShown: () => false,
        liteChat: () => ({ status: 'open', jid: curJid, view: null }),
        activeId: 'l1',
        page: 'account',
        locked: false,
        shellView: { webContents: { isDestroyed: () => false, send: (ch, d) => sent.push([ch, d]) } },
        aiReplyReady: () => true,
        aiReplyOver: () => false,
        aiReplyQuota: () => {},
        customerStore: { list: () => [] },
        modeStore: { list: () => [], get: () => null },
        translator: {
          load: () => ({ dailyCap: 500, accountLang: accLangs, accountAuto: {}, trPlace: 'inline' }),
          chatLang: (k) => chatLangs[k] || null,
          setChatLang: (k, lang, src) => { if (lang) chatLangs[k] = { lang, src }; else delete chatLangs[k]; return true; },
          setAccountLang: (id, lang) => { if (lang) accLangs[id] = lang; else delete accLangs[id]; },
          publicConfig: () => ({ providers: [{ id: 'cloud', name: '来财', model: '' }], primaryId: 'cloud', langs: ['英语', '德语', '法语'] }),
          setFloat() {},
          cloud: () => ({ server: 'https://cloud.example', token: 'tok' }),
          raceSet: () => [],
          suggest: async (suggestCtx) => {
            fetchedTargets.push(suggestCtx.target);
            return `Reply(${suggestCtx.target}) #${fetchedTargets.length}`;
          },
        },
      };
      const api = setupTranslateIpc(ctx);
      api.setupFloatCore();
      const fc = api.floatCore;
      const jidA = '4915111111111@s.whatsapp.net';
      const jidB = '4915122222222@s.whatsapp.net';
      curJid = jidA;
      fc.ingest('l1', {
        title: 'Anna Müller',
        msgs: [{ id: `false_${jidA}_M1`, out: false, text: 'Can you ship tomorrow?' }],
      }, { auto: false, dailyCap: 500 });
      const ck = fc.viewOf('l1').chatKey;
      const sig = fc.lastIncomingHash('l1');
      api.tabSuggest.deps.debounceMs = 10;
      api.tabSuggest.updateChat({
        accountId: 'l1',
        chatKey: ck,
        lastIncomingSig: sig,
        lastWho: 'in',
        msgs: fc.recentOf('l1'),
        target: '英语',
        jid: jidA,
      });
      await new Promise((r) => setTimeout(r, 40));
      let lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].text === 'Reply(英语) #1' && lastPush[1].jid === jidA, 'B-2: suggest:state 携带匹配 jid');

      // I-4: 切换客户语言（dock:lang）立即以新目标语种重算，不复用英语旧缓存
      handlers['dock:lang']({ accountId: 'l1', title: 'Anna Müller', lang: '德语' });
      await new Promise((r) => setTimeout(r, 40));
      lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].text === 'Reply(德语) #2' && fetchedTargets[1] === '德语', 'I-4: dock:lang 切语言后立即刷新德语联想');
      // 切回英语命中原英语缓存，零重复请求
      handlers['dock:lang']({ accountId: 'l1', title: 'Anna Müller', lang: '英语' });
      lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].text === 'Reply(英语) #1' && fetchedTargets.length === 2, 'I-4: 不同 target 各自独立缓存');
      // 清除对话手动语言后，tr:lang 修改账号默认语言同样立即刷新
      handlers['dock:lang']({ accountId: 'l1', title: 'Anna Müller', lang: '' });
      handlers['tr:lang']({ accountId: 'l1', lang: '法语' });
      await new Promise((r) => setTimeout(r, 40));
      lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].text === 'Reply(法语) #3' && fetchedTargets[2] === '法语', 'I-4: tr:lang 切账号默认语言后立即刷新联想');

      // B-2: A 有缓存 + 切聊过程中收到 B 的 suggest:composer（此时 liteChat.jid 还是 A）：reset 不得把 A 建议推给 B
      ons['suggest:composer']({ accountId: 'l1', jid: jidA, empty: false, composing: false, focused: true });
      const beforeMismatch = sent.filter(([ch]) => ch === 'suggest:state').length;
      ons['suggest:composer']({ accountId: 'l1', jid: jidB, empty: true, composing: false, focused: true });
      await new Promise((r) => setTimeout(r, 30));
      const afterMismatch = sent.filter(([ch]) => ch === 'suggest:state').slice(beforeMismatch);
      assert(afterMismatch.every(([, d]) => !d.text), 'B-2: jid 不匹配时 suggest:composer 直接 reset，绝不把 A 建议串台到 B');

      // B-1: Tab 上屏 -> 发送清空上报 empty:true -> 客户发新消息 M2 -> 再次成功触发联想
      curJid = jidA;
      api.tabSuggest.updateChat({
        accountId: 'l1', chatKey: ck, lastIncomingSig: sig, lastWho: 'in', msgs: fc.recentOf('l1'), target: '英语', jid: jidA, empty: true,
      });
      ons['suggest:accept']({ accountId: 'l1', chatKey: ck, lastIncomingSig: sig, target: '英语' });
      ons['suggest:composer']({ accountId: 'l1', jid: jidA, empty: false, composing: false, focused: true });
      // 发送清空后 lite.js 调用 reportComposer({ empty: true })，随后客户发来 M2
      ons['suggest:composer']({ accountId: 'l1', jid: jidA, empty: true, composing: false, focused: true });
      fc.ingest('l1', {
        title: 'Anna Müller',
        msgs: [
          { id: `false_${jidA}_M1`, out: false, text: 'Can you ship tomorrow?' },
          { id: `true_${jidA}_S1`, out: true, text: 'Reply(英语) #1' },
          { id: `false_${jidA}_M2`, out: false, text: 'Great, what is the DHL tracking fee?' },
        ],
      }, { auto: false, dailyCap: 500 });
      const sig2 = fc.lastIncomingHash('l1');
      api.tabSuggest.updateChat({
        accountId: 'l1', chatKey: ck, lastIncomingSig: sig2, lastWho: 'in', msgs: fc.recentOf('l1'), target: '英语', jid: jidA,
      });
      await new Promise((r) => setTimeout(r, 40));
      lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].lastIncomingSig === sig2 && lastPush[1].text.startsWith('Reply(英语)'), 'B-1: 发送清空上报 empty:true 后，客户新消息 M2 再次触发联想');

      // Esc 忽略 + I-3 clearSuggest() 彻底清空 30 条 LRU、dismissed 并撤下所有幽灵字
      ons['suggest:dismiss']({ accountId: 'l1', chatKey: ck, lastIncomingSig: sig2, target: '英语' });
      assert(api.tabSuggest.cache.size > 0 && api.tabSuggest.dismissed.size > 0);
      api.clearSuggest();
      assert.strictEqual(api.tabSuggest.cache.size, 0, 'I-3: clearSuggest 清空 LRU 缓存');
      assert.strictEqual(api.tabSuggest.dismissed.size, 0, 'I-3: clearSuggest 清空 dismissed');
      lastPush = sent.filter(([ch]) => ch === 'suggest:state').pop();
      assert(lastPush && lastPush[1].text === '', 'I-3: clearSuggest 立即撤下界面幽灵字');

      // 核验 main.js 在 team:logout、personChanged、lite:open 均有接线
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
      assert(/handleShell\('team:logout'[\s\S]{0,300}trIpc\?\.clearSuggest\(\)/.test(mainSrc), 'I-3: main.js team:logout 调用 clearSuggest');
      assert(/personChanged:\s*\(\)\s*=>\s*\{[\s\S]{0,120}trIpc\?\.clearSuggest\(\)/.test(mainSrc), 'I-3: main.js personChanged 调用 clearSuggest');
      assert(/onShell\('lite:open'[\s\S]{0,250}trIpc\.resetSuggest\(\)/.test(mainSrc), 'B-2: main.js lite:open 同步调用 resetSuggest');

      check(true, 'translate-ipc 回归：B-1 发送复原、B-2 jid 防串台、I-3 clearAll/退出清理、I-4 target 进键与切换语言刷新');
    } finally {
      fs.rmSync(ud, { recursive: true, force: true });
    }
  }

  // 9) B-3 回归：makeWebSuggestPaste 异步输入/导航中止、二次判空、监听清理与剪贴板防覆写
  {
    const makeEnv = ({ copyHook, secondNotEmpty = false, userChangesClip = false } = {}) => {
      const page = new EventEmitter();
      let pasted = 0;
      let clip = 'ORIGINAL_CLIP';
      let restores = 0;
      let composeChecks = 0;
      page.isDestroyed = () => false;
      page.focus = () => {};
      page.paste = () => {
        pasted += 1;
        if (userChangesClip) clip = 'USER_NEW_CLIP';
      };
      const clipboard = {
        readText: async () => clip,
        writeText: async (t) => { clip = t; },
      };
      const paste = makeWebSuggestPaste({
        blocked: () => '',
        chatKeyOf: () => 'ck1',
        readTitle: async () => 'Anna Schmidt',
        wc: () => page,
        clipboard,
        ClipboardItem: class {},
        copyText: async (t) => {
          clip = t;
          if (copyHook) await copyHook(page);
          return true;
        },
        focusCompose: async () => 'compose',
        composeState: async (_wc, probe) => {
          composeChecks += 1;
          if (probe) return { box: true, empty: false, has: pasted > 0, len: pasted > 0 ? 10 : 0 };
          const isEmpty = !(secondNotEmpty && composeChecks >= 2);
          return { box: true, empty: isEmpty, has: false, len: isEmpty ? 0 : 3 };
        },
        saveClipboard: async () => [{ 'text/plain': 'ORIGINAL_CLIP' }],
        restoreClipboard: async () => { restores += 1; clip = 'ORIGINAL_CLIP'; },
        wait: async () => {},
      });
      return { page, paste, getState: () => ({ pasted, clip, restores, listeners: page.listenerCount('before-input-event') + page.listenerCount('did-start-navigation') + page.listenerCount('destroyed') }) };
    };

    // B-3a: 写剪贴板期间用户敲键 -> 中止粘贴、零泄漏监听、恢复原剪贴板
    {
      const env = makeEnv({ copyHook: (p) => p.emit('before-input-event', {}, { type: 'keyDown', key: 'a' }) });
      const r = await env.paste('a1', 'Suggested reply', { chatKey: 'ck1', title: 'Anna Schmidt' });
      const s = env.getState();
      assert.strictEqual(r, 'changed');
      assert.strictEqual(s.pasted, 0);
      assert.strictEqual(s.listeners, 0);
      assert.strictEqual(s.clip, 'ORIGINAL_CLIP');
    }
    // B-3b: 写剪贴板期间发生导航 -> 中止粘贴、零泄漏监听
    {
      const env = makeEnv({ copyHook: (p) => p.emit('did-start-navigation') });
      const r = await env.paste('a1', 'Suggested reply', { chatKey: 'ck1', title: 'Anna Schmidt' });
      const s = env.getState();
      assert.strictEqual(r, 'changed');
      assert.strictEqual(s.pasted, 0);
      assert.strictEqual(s.listeners, 0);
    }
    // B-3c: 粘贴前二次判空发现非空 -> 中止粘贴、零泄漏监听
    {
      const env = makeEnv({ secondNotEmpty: true });
      const r = await env.paste('a1', 'Suggested reply', { chatKey: 'ck1', title: 'Anna Schmidt' });
      const s = env.getState();
      assert.strictEqual(r, 'not_empty');
      assert.strictEqual(s.pasted, 0);
      assert.strictEqual(s.listeners, 0);
    }
    // B-3d: 粘贴期间用户复制了新内容 -> finally 绝不覆写用户新剪贴板
    {
      const env = makeEnv({ userChangesClip: true });
      const r = await env.paste('a1', 'Suggested reply', { chatKey: 'ck1', title: 'Anna Schmidt' });
      const s = env.getState();
      assert.strictEqual(r, 'ok');
      assert.strictEqual(s.pasted, 1);
      assert.strictEqual(s.restores, 0);
      assert.strictEqual(s.clip, 'USER_NEW_CLIP');
      assert.strictEqual(s.listeners, 0);
    }
    // B-3e: 正常粘贴且剪贴板未被改动 -> 恢复原剪贴板且清零监听
    {
      const env = makeEnv();
      const r = await env.paste('a1', 'Suggested reply', { chatKey: 'ck1', title: 'Anna Schmidt' });
      const s = env.getState();
      assert.strictEqual(r, 'ok');
      assert.strictEqual(s.pasted, 1);
      assert.strictEqual(s.restores, 1);
      assert.strictEqual(s.clip, 'ORIGINAL_CLIP');
      assert.strictEqual(s.listeners, 0);
    }
    check(true, 'B-3 回归：makeWebSuggestPaste 异步输入/导航中止、二次判空、监听零泄漏与剪贴板防覆写');
  }

  if (failures) process.exit(1);
  console.log('空输入框 Tab 联想纯 Node 单测：全部通过');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
