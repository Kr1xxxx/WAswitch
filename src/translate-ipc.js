// 翻译的接口：翻译设置、用户点的翻译、读当前对话自动翻译、面板“翻译”页、译文存放位置。
// 从 main.js 拆出来。会变的状态（activeId、page、translator 等）通过 ctx 读，见 main.js 里的 ctx。
const { app, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const waPage = require('./wa-page');
const { matchChatCustomer } = require('./chatlang');
const { extraContacts } = require('./translate');
const { TrStore, pickDir: pickTrDir, migrate: migrateTr } = require('./trstore');
const { FloatCore, inlineEntry, inlineClicks, fromLite, msgHash, VOICE_MAX_S, aiMsgs } = require('./floatcore');
const RADIX = require('./colors/radix');
const { cssVar } = require('./css-var');
const webVoice = require('./web-voice');
const { LocalAsr, asrDir } = require('./local-asr');
const asrPacks = require('./asr-packs');
const { AsrDoctor } = require('./asr-doctor');
const { detectLang } = require('./langdetect');
const { makeOutTranslate } = require('./outcache');
const { DraftStore } = require('./drafts');
const { AiReplyStore, cleanTurn } = require('./ai-replies');
const REPLY_TURNS = 40; // tr:reply 收的以前几轮，最多几句（最多 20 轮 = 40 句）
const { shortName } = require('./undo');
const ReplyLang = require('./shell/reply-lang');
const { friendly } = require('./errtext');
const { buildReplyContext, parseReply, replyChat, lastTexts } = require('./reply-ai');
const { hasReplyModelPicker, resolveReplyModel, thinkingLevelsFor, fitThinking } = require('./cloud-caps');
const { makeReplyUse, isDraftId } = require('./reply-use');
const { imgKeyOf, imageBlock, withImageLines } = require('./image-read');

function setupTranslateIpc(ctx) {
  const {
    handleShell, onShell, findAcc, isLite, views, problems, parkedCustomer, panelShown, liteChat,
  } = ctx;

  const trState = () => ({ config: ctx.translator.publicConfig(), modes: ctx.modeStore.list() });
  handleShell('tr:config', () => trState());
  // 设置页的提醒：来财那边开通了没有、这个月额度用完没有（{ ready, overBudget } 或 { error, kind }）
  handleShell('tr:cloud-status', () => ctx.translator.cloudStatus());
  // 设置 › 翻译 的「翻译服务」：每个选用的服务能不能用（{ services } 或 { error, kind }）
  handleShell('tr:cloud-check', () => ctx.translator.cloudCheck());
  // 刚登录团队后：之前因为“先登录团队”或来财没开通失败的收到消息自动重翻（别的原因失败的不动）
  function retryCloudErrors() {
    if (!floatCore || !ctx.translator.cloud()) return;
    const cfg = ctx.translator.load();
    const touched = floatCore.retryKeyErrors({ dailyCap: cfg.dailyCap, kinds: ['auth', 'config'], match: () => true });
    if (touched.length) pushFloat();
  }
  handleShell('tr:role', (text) => ({ ...ctx.translator.setRolePrompt(text), ...trState() }));
  handleShell('tr:wig', (on) => ({ ...ctx.translator.setWigTerms(on === true), ...trState() }));
  handleShell('tr:lash', (on) => ({ ...ctx.translator.setLashTerms(on === true), ...trState() }));
  // 用户点的翻译（面板、悬浮窗写中文）优先：自动翻译正在跑时等它这一条翻完（最多 35 秒），
  // 等的这段时间自动翻译不再取下一条。等的时候点“取消”只取消自己，不打断自动翻译那条。
  const userTr = { waiting: 0, running: false, gen: 0 };
  // run：真正要做的事（默认翻译）
  async function userTranslate(args, run = (a) => ctx.translator.translate(a)) {
    const gen = userTr.gen;
    const until = Date.now() + 35000;
    userTr.waiting += 1;
    try {
      for (;;) {
        if (userTr.gen !== gen) return { error: '已取消', kind: 'cancel' };
        if (!ctx.translator.busy) {
          userTr.running = true;
          let r;
          try { r = await run(args); } finally { userTr.running = false; }
          // 面板和悬浮窗同时点：后一个继续等
          if (!(r && r.kind === 'busy')) return r;
        }
        if (Date.now() > until) return { error: '上一段还在翻译', kind: 'busy' };
        await new Promise((res) => setTimeout(res, 250));
      }
    } finally {
      userTr.waiting -= 1;
    }
  }
  function userCancel() {
    if (userTr.running) return ctx.translator.cancel();
    userTr.gen += 1;
    return true;
  }
  // 发出的翻译：同一句中文、同一种语言、同一个模式翻过就直接用记下的译文（见 outcache.js）；fresh = 用户点了“重新翻译”
  // 角色设定（固定译法，含打开的假发词汇）也算进记录的键：改了固定译法或开关假发词汇，老译文不再用
  const outTranslate = makeOutTranslate({
    store: () => trStore,
    translate: (a) => userTranslate(a),
    warnOf: extraContacts,
    extra: () => ctx.translator.roleText(),
  });
  // 来财太忙要等着重试时，告诉界面还要等几毫秒（按钮上倒计时）；lane：dock = 工作台，page = 翻译页
  const waitTo = (lane) => (ms) => {
    const wc = ctx.shellView && ctx.shellView.webContents;
    if (wc && !wc.isDestroyed()) wc.send('tr:wait', { lane, ms });
  };
  handleShell('tr:run', async ({ text, modeId, target, source, ctxAccount, fix, draft, fresh } = {}) => {
    const onWait = waitTo('dock');
    // 工作台写回复：带上当前对话最近几条当上下文（只在请求的号还是当前号时）
    const hasCtx = typeof ctxAccount === 'string' && ctxAccount === ctx.activeId && !!floatCore;
    const context = hasCtx ? floatCore.contextOf(ctx.activeId) : undefined;
    const chatKey = hasCtx ? (floatCore.viewOf(ctx.activeId)?.chatKey || '') : '';
    // __back：回译成中文核对，用固定的忠实翻译提示词
    // 纠错要发的译文：内置校对提示词，对照中文原文和上下文改
    if (fix === true && typeof draft === 'string' && draft.trim()) return userTranslate({ text, mode: FIX_OUT, target, source, context, draft, fix: true, onWait });
    let mode = modeId === '__back' ? { prompt: '把用户的文字忠实地翻译成中文，不增不减，不润色。', temperature: 0 }
      : typeof modeId === 'string' ? ctx.modeStore.get(modeId) : null;
    if (modeId === '__back') return userTranslate({ text, mode, target, source, onWait });
    return outTranslate({ text, mode, target, source, context, accountId: hasCtx ? ctxAccount : '', chatKey, onWait }, fresh === true);
  });
  handleShell('tr:cancel', () => userCancel());
  // ---- 工作台的「AI 回复」页（见 reply-ai.js、shell/ai-reply.js）：组装 v: 2 结构化上下文发给云端，解析单行 JSON 响应交回工作台，不发送 ----
  // 只认当前号、当前对话（chatKey 对得上）。同一时间只写一条，不占翻译的通道。
  let replyRun = null; // { ac }
  // 草稿放进输入框、复制、改过：告诉来财一声（见 reply-use.js），界面不等结果
  const replyUse = makeReplyUse({ send: (b) => ctx.translator.replyUse(b) });
  onShell('ai:use', ({ draftId, event } = {}) => { replyUse.report(draftId, event); });
  // 「AI 回复」一轮（v2 折叠真对话版）：turns 是此前对话轮次，ask 是本轮业务员输入（第一轮可空）。
  // 回 { say } | { reply, zh } | { say, reply, zh }（有草稿、来财给了编号时带 draftId），出错回 { error, kind }
  handleShell('tr:reply', async ({ accountId, chatKey, target, turns, ask, model, topic } = {}) => {
    if (typeof target !== 'string' || target.length > 20) target = '';
    if (!ctx.aiReplyReady()) return { error: '来财还没开通 AI 回复', kind: 'config' };
    if (ctx.aiReplyOver()) return { error: '本月 AI 回复额度已用完，请找管理员', kind: 'quota' };
    const note = typeof ctx.aiReplyNote === 'function' ? ctx.aiReplyNote() : '';
    if (note) return { error: note, kind: 'config' };
    const acc = findAcc(accountId);
    if (!acc || accountId !== ctx.activeId || !floatCore) return { error: '当前账号变了，请重新点', kind: 'input' };
    const v = floatCore.viewOf(acc.id);
    const reqChatKey = typeof chatKey === 'string' ? chatKey : '';
    if ((v.chatKey || '') !== reqChatKey) return { error: '对话变了，请重新点', kind: 'input' };
    const beforeMeta = typeof floatCore.chatMetaOf === 'function' ? floatCore.chatMetaOf(acc.id) : null;
    const msgs = floatCore.recentOf(acc.id);
    const a = typeof ask === 'string' ? ask : '';
    if (!msgs.length && !a.trim()) return { error: '还没读到这个对话的消息', kind: 'input' };
    const talk = (Array.isArray(turns) ? turns : []).slice(-REPLY_TURNS).map(cleanTurn).filter(Boolean);
    if (replyRun) return { error: '上一条还在写', kind: 'busy' };
    const run = { ac: new AbortController() };
    replyRun = run;
    try {
      // 选了 40 条的网页号：另外读一次页面（翻译那边只读最后 20 条）；读不到、读到别的对话就用已经读到的
      const prefs = aiStore().prefs();
      const limit = prefs.msgs;
      const models = typeof ctx.aiReplyModels === 'function' ? ctx.aiReplyModels() : [];
      const chosen = typeof model === 'string' && model.trim() ? model.trim() : prefs.model;
      const effectiveModel = resolveReplyModel(chosen, models);
      if (hasReplyModelPicker(models) && prefs.model !== 'auto' && !models.some((m) => m.id === prefs.model)) {
        aiStore().setPrefs({ model: 'auto' });
      }
      const view = views.get(acc.id);
      const chatMsgs = await replyChat({
        limit, lite: isLite(acc) || !view || view.webContents.isDestroyed(),
        read: (max) => waPage.readOpenChat(view.webContents, { max }),
        sameChat: (list) => accountId === ctx.activeId && floatCore.sameChat(acc.id, list),
        toMsgs: aiMsgs, fallback: () => msgs,
      });
      if (run.ac.signal.aborted) return { error: '已取消', kind: 'cancel' };
      const c = replyCustomer(acc.id, v.title);
      const curView = floatCore.viewOf(acc.id);
      const afterMeta = typeof floatCore.chatMetaOf === 'function' ? floatCore.chatMetaOf(acc.id) : null;
      let stillSameChat = accountId === ctx.activeId && (curView.chatKey || '') === reqChatKey;
      if (stillSameChat && !reqChatKey) {
        const bJid = beforeMeta && typeof beforeMeta.jid === 'string' ? beforeMeta.jid.trim() : '';
        const bTitle = beforeMeta && typeof beforeMeta.title === 'string' ? beforeMeta.title.trim() : String(v.title || '').trim();
        const bGroup = !!(beforeMeta && beforeMeta.group);
        const aJid = afterMeta && typeof afterMeta.jid === 'string' ? afterMeta.jid.trim() : '';
        const aTitle = afterMeta && typeof afterMeta.title === 'string' ? afterMeta.title.trim() : String(curView.title || '').trim();
        const aGroup = !!(afterMeta && afterMeta.group);
        stillSameChat = !!(bJid || bTitle) && bJid === aJid && bTitle === aTitle && bGroup === aGroup;
      }
      const meta = stillSameChat ? afterMeta : null;
      const crmCustomer = stillSameChat && typeof ctx.crmMatched === 'function'
        ? ctx.crmMatched(acc.id, meta ? { jid: meta.jid, title: meta.title || v.title, group: meta.group, msgIds: meta.msgIds } : { title: v.title })
        : null;
      // 客户发来的图片：还没识图的先排进去、最多等 8 秒，再把图片换成识图的说明（「[图片：…]」「[付款截图：…]」）
      if (typeof ctx.imageKick === 'function') {
        const keys = chatMsgs.filter((m) => m && m.img && ctx.imageReader && ctx.imageReader.open(acc.id, m.img)).map((m) => m.img).slice(-10);
        if (keys.length) { try { await ctx.imageKick(acc.id, keys, IMG_WAIT_MS); } catch {} }
        if (run.ac.signal.aborted) return { error: '已取消', kind: 'cancel' };
      }
      const replyCtx = buildReplyContext({ msgs: imgLines(acc.id, chatMsgs), note: c ? c.note : '', crmCustomer, turns: talk, ask: a, target, limit, len: prefs.len, topic });
      // 思考等级：业务员自己选过才带；这个模型用不了选的那档就带往上最近的一档（关 → 低）；来财没给等级就不带
      const opts = {};
      if (effectiveModel !== 'auto') opts.model = effectiveModel;
      const th = prefs.thinking && typeof ctx.aiReplyThinking === 'function' ? ctx.aiReplyThinking() : null;
      const thinking = th ? fitThinking(prefs.thinking, thinkingLevelsFor(th, effectiveModel)) : null;
      if (thinking) opts.thinking = thinking;
      let draftId = '';
      const raw = await ctx.translator.reply(replyCtx, run.ac.signal, Object.keys(opts).length ? opts : undefined, (id) => { draftId = id; });
      if (run.ac.signal.aborted) return { error: '已取消', kind: 'cancel' };
      const finalView = floatCore.viewOf(acc.id);
      if (accountId !== ctx.activeId || (finalView.chatKey || '') !== reqChatKey) {
        return { error: '对话变了，请重新点', kind: 'input' };
      }
      const r = parseReply(raw);
      if (r && r.reply && isDraftId(draftId)) { replyUse.got(draftId); r.draftId = draftId; }
      return r || { error: '没写出来，再试一次', kind: 'other' };
    } catch (e) {
      // 这个月额度用完（不是某家服务余额不足）：记下，AI 回复页马上变黄；再问一次服务器，补上额度后会自己恢复
      if (e && e.kind === 'quota' && e.code === 'budget') ctx.aiReplyQuota();
      return { error: (e && e.text) || '没写出来，再试一次', kind: (e && e.kind) || 'other', detail: (e && e.detail) || '' };
    } finally {
      if (replyRun === run) replyRun = null;
    }
  });
  handleShell('tr:reply:cancel', () => { if (replyRun) replyRun.ac.abort(); return true; });
  // 识图的结果（见 image-read.js）：ctx.imageReader 在 main.js 里建好
  const IMG_WAIT_MS = 8000;
  const imgResult = (accId, k) => (ctx.imageReader ? ctx.imageReader.result(accId, k) : null);
  const imgLines = (accId, msgs) => withImageLines(msgs, (k) => imgResult(accId, k), (k) => !!ctx.imageReader && ctx.imageReader.notImage(accId, k));
  // 「AI 回复」给哪位客户写：对上客户资料（没填语言的也算，要的是备注）
  const replyCustomer = (accId, title) => (title ? matchChatCustomer(ctx.customerStore.list().filter((x) => !parkedCustomer(x)), accId, title, false) : null);
  // 每个对话和 AI 的几轮对话（见 ai-replies.js）：界面停手 300ms 发来，空的就删
  let aiReplies = null;
  const aiStore = () => aiReplies || (aiReplies = new AiReplyStore(path.join(app.getPath('userData'), 'ai-replies.json')));
  onShell('ai:draft', ({ accountId, chatKey, data } = {}) => {
    if (!findAcc(accountId)) return;
    aiStore().set(accountId, chatKey, data);
  });
  // AI 回复页上的选择（读最近几条聊天）：所有对话共用，存在本机
  onShell('ai:prefs', (p) => { aiStore().setPrefs(p); pushFloat(); });
  // AI 回复页空着或开聊后折叠条列出的客户刚发来原话（最多 3 句，从旧到新），附带客户最新消息指纹 incomingSig 供新消息感知
  function aiCtxOf(acc) {
    if (!acc || !floatCore) return { last: [], incomingSig: '' };
    return {
      last: lastTexts(imgLines(acc.id, floatCore.recentOf(acc.id))).slice(-3),
      incomingSig: floatCore.lastIncomingHash(acc.id),
    };
  }
  // 左侧栏「翻译」页：不跟任何对话绑定，忠实翻译，不带上下文、不用发出译文的缓存。
  // 没指定原文语言时顺便返回本机认出来的语言（只用来显示）
  // 用单独的翻译通道（translator.lane()）：不让工作台的自动翻译排队等，也不等它
  let pageLane = null;
  const pageTr = () => {
    if (!pageLane || Object.getPrototypeOf(pageLane) !== ctx.translator) pageLane = ctx.translator.lane();
    return pageLane;
  };
  let urLane = null;
  const urTr = () => {
    if (!urLane || Object.getPrototypeOf(urLane) !== ctx.translator) urLane = ctx.translator.lane();
    return urLane;
  };
  const PAGE_MODE = { prompt: '把用户的文字忠实地翻译成{目标语言}。保留数字、链接、表情和换行，不增不减内容。', temperature: 0.2 };
  // 「待回复」中文意思（unreplied-tr.js）：忠实翻译、不带上下文、不走发出译文缓存（不落盘）
  async function bgTranslateZh(text) {
    return urTr().translate({ text, mode: PAGE_MODE, target: '中文', source: '' });
  }
  function cancelBgZh() {
    return urLane ? urLane.cancel() : false;
  }
  handleShell('tr:page', async ({ text, source, target, fix, draft } = {}) => {
    if (typeof text !== 'string') return { error: '先放一段要翻译的文字', kind: 'input' };
    const detected = source ? '' : detectLang(text.slice(0, 2000));
    const r = fix === true && typeof draft === 'string' && draft.trim()
      ? await pageTr().translate({ text, mode: FIX_OUT, target, source, draft, fix: true, onWait: waitTo('page') })
      : await pageTr().translate({ text, mode: PAGE_MODE, target, source, onWait: waitTo('page') });
    return { ...r, detected };
  });
  handleShell('tr:page:cancel', () => pageTr().cancel());
  // 聊天里选中文字后的悬浮译文窗（sel-translate.js、轻量号聊天页）：外文翻成中文，中文翻成客户的语言（和工作台“自动”一样）。
  // 忠实翻译、不带上下文；同一句翻过的直接用记下的译文
  async function selTranslate(text) {
    if (typeof text !== 'string' || !text.trim()) return { error: '没有选中文字', kind: 'input' };
    const t = text.trim().slice(0, 4000);
    const zh = ReplyLang.isChinese(t);
    const st = floatState();
    const target = zh ? (st.autoTarget && st.autoTarget !== '中文' ? st.autoTarget : '英语') : '中文';
    const r = await outTranslate({ text: t, mode: PAGE_MODE, target, source: zh ? '中文' : '' });
    return { ...r, target };
  }
  handleShell('seltr:translate', ({ accountId, text } = {}) => (accountId === ctx.activeId ? selTranslate(text) : { error: '当前账号变了，请重新选', kind: 'input' }));
  // 当前对话对上的客户（用客户填的语言翻译）
  const chatCustomer = (accId, title) => matchChatCustomer(ctx.customerStore.list().filter((c) => !parkedCustomer(c)), accId, title);
  handleShell('tmode:save', (data) => {
    if (!data || typeof data !== 'object') return { error: '数据不对' };
    const rec = ctx.modeStore.upsert({ id: data.id, name: data.name, direction: data.direction, prompt: data.prompt, temperature: data.temperature });
    return rec ? { ok: true, id: rec.id, ...trState() } : { error: ctx.modeStore.list().length >= 200 ? '最多 200 个模式' : '名字和提示词都要填', ...trState() };
  });
  handleShell('tmode:delete', (id) => {
    const old = typeof id === 'string' ? ctx.modeStore.remove(id) : false;
    if (old) {
      ctx.offerUndo({ kind: 'tr', where: 'body', text: `已删除「${shortName(old.name)}」` }, () => { ctx.modeStore.restore(old); pushFloat(); });
    }
    return trState();
  });

  // ---- 悬浮翻译窗（shen 2026-10-24 选的方案 B） ----
  // 只读当前打开的对话（隔离环境，见 wa-page.js 的 readOpenChat），不改页面、不碰输入框。
  // 读当前对话、自动翻译收到的消息，给右侧工作台的「翻译」页用（原来的悬浮翻译窗已经删掉，名字里的 float 是历史沿用）
  let floatTimer = null;
  let floatFails = 0;
  let floatReadable = 'loading'; // ok | nochat | qr | unreadable | loading
  let floatCore = null;
  let trStore = null; // 收到的消息的译文，永久存在磁盘上
  let drafts = null; // 工作台回复框没发的草稿，每个对话一份（见 drafts.js）
  const draftStore = () => drafts || (drafts = new DraftStore(path.join(app.getPath('userData'), 'reply-drafts.json')));
  // 自动翻译默认开，只有手动关掉的号是 false
  const floatAuto = (id) => !!id && ctx.translator.load().accountAuto[id] !== false;
  // 收到的消息的译文显示在聊天里消息下面（默认）还是右侧工作台的翻译页
  const inlineOn = () => ctx.translator.load().trPlace !== 'panel';
  // 读当前对话的条件：右侧面板开着（翻译页显示收到的消息，其他页给“翻译”记未读），或者译文显示在消息下面
  const readerOn = () => panelShown() || inlineOn();
  let floatBusy = false;
  function floatInMode() {
    const cfg = ctx.translator.load();
    const list = ctx.modeStore.list().filter((m) => m.direction === 'in' || m.direction === 'both');
    return list.find((m) => m.id === cfg.floatInMode) || list[0] || null;
  }
  // 纠错（AI 校对）的内置提示词：[原文] = <text>，[译文] = <draft>，[上下文] = <context>
  const FIX_IN = {
    prompt: '你是翻译校对员。<text> 里是客户原文，<draft> 里是当前中文译文，<context> 里是最近聊天记录，只用来理解意思，不要翻译。'
      + '对照原文和上下文检查译文：错译、漏译、多译、语气不对，人名、数字、金额、日期、型号是否正确，俚语、缩写、错别字是否理解对。'
      + '只输出改好的中文译文，不要解释；如果已经正确，原样输出。',
    temperature: 0.2,
  };
  const FIX_OUT = {
    prompt: '你是{目标语言}母语的校对员。<text> 里是原文，<draft> 里是{目标语言}译文，<context> 里是最近聊天记录，只用来理解意思。'
      + '检查译文是否准确表达原文、有没有漏译多译，修正语法和拼写，让说法自然、符合当地人聊天习惯，保持原来的语气。'
      + '保留数字、链接、表情和换行，不增加任何承诺。只输出改好的译文，不要解释。',
    temperature: 0.2,
  };
  // ---- 语音转文字（客户发来的语音） ----
  // 轻量号：后台进程下载语音；网页号：读 WhatsApp 本机存储里的下载信息，用这个号自己的会话下载解密（见 web-voice.js）。
  // 都只走这个号自己的代理 → 界面进程解码成 16 kHz 单声道（主进程没有 Opus 解码器，Chromium 自带）→ 在本机转文字
  // （TinyASR，见 local-asr.js），不发到任何地方。音频只在内存里，不写盘
  const builtinAsr = asrDir({ packaged: app.isPackaged, resources: process.resourcesPath });
  const userAsr = path.join(app.getPath('userData'), 'asr');
  const localAsr = new LocalAsr({ dirs: [userAsr, builtinAsr], known: asrPacks.PACKS.flatMap(([f]) => asrPacks.langsOf(f)), log: (t) => console.log(t) });
  const packs = new asrPacks.AsrPacks({
    builtinDir: builtinAsr,
    userDir: userAsr,
    fetch: (url, init) => ctx.cloudFetch(url, init),
    fallback: ctx.proxyFetch ? (url, init) => ctx.proxyFetch(url, init) : undefined,
    log: (t) => console.warn(t),
    onChange: () => { const wc = ctx.shellView && ctx.shellView.webContents; if (wc && !wc.isDestroyed()) wc.send('asr:packs', packs.list()); },
    // 下好一个语言包：转文字的线程重新看有哪些语言；之前因为这种语言「暂不支持」的语音重转一次
    onReady: () => {
      localAsr.reload();
      if (!floatCore) return;
      const now = (kind, code) => !!code && packs.has(asrPacks.packOf(code));
      if (floatCore.retryKeyErrors({ kinds: ['lang'], match: now, dailyCap: ctx.translator.load().dailyCap }).length) { pushFloat(); inlineSoon(); }
    },
  });
  const doctor = new AsrDoctor({ packs, asr: localAsr, log: (t) => console.log(t) });
  // 软件起来一阵后、空闲时核对一遍（只读文件；坏了才下载）
  const doctorTimer = setTimeout(() => { doctor.startup().catch(() => {}); }, 90 * 1000);
  if (doctorTimer.unref) doctorTimer.unref();
  handleShell('asr:packs', () => packs.list());
  // 点「下载」：马上开始下，不等下完就回（进度从 asr:packs 推过去）
  handleShell('asr:download', (file) => { if (typeof file === 'string') packs.download(file); return packs.list(); });
  handleShell('asr:remove', (file) => { if (typeof file === 'string' && packs.remove(file)) localAsr.reload(); return packs.list(); });
  // 用户点了「下载××」：下这种语言的语言包（已经有了马上好）。-> { ok } 或 { error }
  function prepareLang(code) {
    const file = asrPacks.packOf(code);
    if (!file) return Promise.resolve({ error: '暂不支持这种语言' });
    return packs.download(file);
  }
  // 转文字：听出是没装的语言时，告诉界面是哪种、给「下载××」（code 是语言代码）
  async function hear(pcm) {
    // 线程起不来、出错、卡住：自检（文件坏了重新下、换普通版），修好了再转一次（见 asr-doctor.js）
    const r = await doctor.transcribe(pcm);
    if (r.kind !== 'lang') return r;
    const name = asrPacks.nameOf(r.lang);
    const pack = asrPacks.packOf(r.lang);
    if (!name || !pack) return { error: '暂不支持这种语言', kind: 'lang' };
    return { error: `暂不支持${name}`, kind: 'lang', code: r.lang, btn: `下载${name}` };
  }
  let decodeN = 0;
  const decodes = new Map(); // n -> { resolve, reject, timer }
  function decodeVoice(bytes) {
    const wc = ctx.shellView && ctx.shellView.webContents;
    if (!wc || wc.isDestroyed()) return Promise.reject(new Error('界面没准备好'));
    return new Promise((resolve, reject) => {
      decodeN += 1;
      const n = decodeN;
      const timer = setTimeout(() => { decodes.delete(n); reject(new Error('解码超时')); }, 30000);
      decodes.set(n, { resolve, reject, timer });
      wc.send('voice:decode', { n, bytes });
    });
  }
  onShell('voice:decoded', (n, r) => {
    const d = decodes.get(n);
    if (!d) return;
    decodes.delete(n);
    clearTimeout(d.timer);
    if (r && r.pcm instanceof Int16Array && r.pcm.length) d.resolve(r.pcm); else d.reject(new Error('解不开'));
  });
  // 网页号页面重新加载后：之前连续读不到语音的记录清掉（见 FloatCore.voiceReset）
  const hooked = new WeakSet();
  async function webVoiceBytes(acc, src, opts) {
    const view = views.get(acc.id);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return { error: '页面还没准备好，请稍后重试', kind: 'other' };
    if (!hooked.has(wc)) { hooked.add(wc); wc.on('did-finish-load', () => { if (floatCore) floatCore.voiceReset(acc.id); }); }
    const ses = session.fromPartition(`persist:wa-${acc.id}`);
    const r = await webVoice.fetchVoice(wc, (url, o) => ses.fetch(url, o), src.dataId, { accId: acc.id, maxSeconds: opts && opts.auto ? VOICE_MAX_S : 0 });
    if (r.ok) return r;
    const seconds = r.seconds || 0;
    if (r.kind === 'long') return { kind: 'long', seconds };
    if (r.kind === 'expired') return { error: '语音已过期，在 WhatsApp 里播放一次后重试', kind: 'expired', code: r.code, seconds };
    if (r.kind === 'network') return { error: friendly(r.error, '下载语音失败，请重试').text, kind: 'network', code: r.code, seconds };
    if (r.kind === 'nomedia' || r.kind === 'badfile') return { error: '读不到这条语音，请在 WhatsApp 里听', kind: r.kind, code: r.code, seconds };
    // 页面正在加载：自动转的退回按钮，下次再排（不报错）
    if (opts && opts.auto) return { kind: 'later' };
    return { error: '页面还没准备好，请稍后重试', kind: 'other', code: r.code, seconds };
  }
  async function transcribeVoice(accId, src, opts = {}) {
    const acc = findAcc(accId);
    let bytes;
    let seconds = 0;
    if (acc && !isLite(acc) && src && typeof src.dataId === 'string') {
      const r = await webVoiceBytes(acc, src, opts);
      if (!r.ok) return r;
      bytes = r.data;
      seconds = r.seconds;
    } else {
      const host = ctx.liteHost;
      if (!host || !src || typeof src.jid !== 'string' || typeof src.id !== 'string') return { error: '找不到这条语音，请在手机上听', kind: 'other' };
      try { bytes = await host.voice(accId, src.jid, src.id); } catch (e) { return { error: friendly(e, '下载语音失败，请重试').text, kind: 'network' }; }
    }
    let pcm;
    try { pcm = await decodeVoice(bytes); } catch { return { error: acc && !isLite(acc) ? '这条语音打不开，请在 WhatsApp 里听' : '这条语音打不开，请在手机上听', kind: 'other', seconds }; } finally { if (Buffer.isBuffer(bytes)) bytes.fill(0); }
    const r = await hear(pcm);
    pcm.fill(0);
    return seconds ? { ...r, seconds } : r;
  }

  // 后台补翻更早的消息：以前只用免费的翻译服务；来财按用量花钱，不在后台补（#209）。
  // 返回 nofree：floatcore 把排着的退回「翻译」按钮，用户点了再翻
  async function slowTranslate() {
    return { error: '没有免费的翻译服务', kind: 'nofree' };
  }
  function setupFloatCore() {
    // 启动时同步定位置（D 盘归属当前用户且能用就是 D 盘，否则 C），D 盘能用而 C 盘还有译文就搬过去一次；只往 D 搬，选了 C 不动 D 盘的
    const oldTrDir = path.join(app.getPath('userData'), 'translations');
    const dataStart = ctx.dataStart && typeof ctx.dataStart === 'object' ? ctx.dataStart : null;
    const dir = pickTrDir(oldTrDir, dataStart ? { dataStart } : undefined);
    if (dir !== oldTrDir) {
      try { migrateTr(oldTrDir, dir); } catch (e) { console.warn(`译文搬家失败：${e.message}`); }
      console.log(`译文存在：${dir}`);
    }
    trStore = new TrStore(dir);
    floatCore = new FloatCore({
      store: trStore,
      keepGist: () => { const m = floatInMode(); return !!m && m.prompt.includes('要点'); },
      transcribe: (accId, src, _seconds, opts) => transcribeVoice(accId, src, opts),
      prepare: (code) => prepareLang(code),
      translate: (text, { fix, context, prev, slow, signal, voice, queuedMs } = {}) => {
        // 纠错：不用平时的模式，用内置的校对提示词，对照现在的译文和上下文改
        const draft = fix && typeof prev === 'string' ? prev : '';
        const mode = fix ? (draft ? FIX_IN : { prompt: '结合上下文，把用户的文字准确地翻译成中文。', temperature: 0.2 }) : floatInMode();
        if (!mode) return Promise.resolve({ error: '没有「收到」方向的翻译模式', kind: 'input' });
        if (slow) return slowTranslate();
        // 登录着团队：收到的消息各走各的通道发给来财，不占用户翻译用的那条，可以同时翻好几条（见 parallel）
        if (!fix && ctx.translator.raceSet().length) {
          return ctx.translator.raceFree({ text, mode, target: '中文', context, voice, queuedMs });
        }
        // 用户点的翻译在等：先让它
        if (userTr.waiting || userTr.running) return Promise.resolve({ error: '让用户先翻', kind: 'busy' });
        return ctx.translator.translate({ text, mode, target: '中文', context, draft, fix: !!fix, voice, queuedMs });
      },
    });
    // 同时翻几条：登录着团队 3 条，没登录 1 条（反正都是「先登录团队」）
    floatCore.deps.parallel = () => (ctx.translator.raceSet().length ? 3 : 1);
    // 后台补翻走免费的那条路（slowTranslate）：现在没有，更早的消息留着「翻译」按钮。自动重翻走和第一次一样的路（不是 slow）
    // 自检里缩短自动重翻的间隔（只有开发版认，见 check-tr-inline.js）
    if (!app.isPackaged && process.env.WASWITCH_TEST_RETRY_MS) floatCore.deps.retryMs = process.env.WASWITCH_TEST_RETRY_MS.split(',').map(Number);
    floatCore.onChange = (accId) => { if (accId === ctx.activeId) { pushFloat(); inlineSoon(); trEditSync(); } };
  }

  // ---- 译文显示在消息下面（shen 2026-10-30）----
  // 网页号：在 WhatsApp 页面里客户消息的气泡下面放译文（wa-page.js 的 paintTranslations，唯一改页面的地方）；
  // 轻量号：聊天页是软件自己画的，把每条消息的译文发给界面（lite:tr），lite.js 画在原文下面。
  // 用最近一次读到的消息（data-id 只在主进程）对上翻译栏里的状态；按钮（翻译、重试）点了和工作台里点一样（readerItem）
  let inlineRead = null; // { accId, wc, lite, msgs, vis }
  let inlineTimer = null;
  let inlineBusy = false;
  let inlineAgain = false;
  // 字号、圆角的值从软件自己的变量文件读（WhatsApp 页面里没有这些变量），颜色用 Radix 色阶。
  // 颜色有浅、深两套：WhatsApp 是浅色主题用 light（Radix 浅色色阶），深色主题用 dark（Radix 深色色阶，只给这一块用；译文字用 12 号，和 WhatsApp 深色下的正文一样白）。字号、圆角两套一样
  let inlineLookCache = null;
  const inlineLook = () => {
    if (inlineLookCache) return inlineLookCache;
    const base = { fsS: cssVar('fonts/fonts.css', 'fs-s') || 'inherit', rS: cssVar('tokens.css', 'r-s') || '0' };
    return (inlineLookCache = {
      light: {
        ...base,
        text: RADIX.hex('slate', 11), strong: RADIX.hex('slate', 12), line: RADIX.hex('slate', 6), bad: RADIX.hex('red', 11),
        warn: RADIX.hex('amber', 12), warnBg: RADIX.hex('amber', 3), warnLine: RADIX.hex('amber', 7),
        btn: RADIX.hex('slate', 4), btnHover: RADIX.hex('slate', 5), focus: RADIX.hex('blue', 8),
        ok: RADIX.hex('green', 11), okBg: RADIX.hex('green', 3), okLine: RADIX.hex('green', 7),
      },
      dark: {
        ...base,
        text: RADIX.hexDark('slate', 12), strong: RADIX.hexDark('slate', 12), line: RADIX.hexDark('slate-a', 6), bad: RADIX.hexDark('red', 11),
        warn: RADIX.hexDark('amber', 11), warnBg: RADIX.hexDark('amber', 3), warnLine: RADIX.hexDark('amber', 7),
        btn: RADIX.hexDark('slate-a', 4), btnHover: RADIX.hexDark('slate-a', 5), focus: RADIX.hexDark('blue', 8),
        ok: RADIX.hexDark('green', 11), okBg: RADIX.hexDark('green', 3), okLine: RADIX.hexDark('green', 7),
      },
    });
  };
  function inlineList(r) {
    if (!inlineOn()) return [];
    const items = new Map(floatCore.viewOf(r.accId).items.map((it) => [it.h, it]));
    const out = [];
    const done = new Set();
    for (const m of r.msgs) {
      if (m.out) continue;
      // 页面上的编号：新格式按 raw；按内容算出来的编号（读不到 data-id 时）在页面上找不到，不显示
      const dom = m.raw || (/^(true|false)_chat:/.test(m.id) ? '' : m.id);
      if (!dom) continue;
      const h = msgHash(r.accId, m.id);
      const it = items.get(h);
      if (it) done.add(h);
      const e = it ? inlineEntry(it) : null;
      // c：这条消息的按钮被点过几次。点了马上又失败（没登录、额度用完）时文字不变，靠它让页面把按钮重画成能点的
      if (e) out.push({ id: dom, h, k: e.k, t: e.t || '', b: e.b || '', c: inlineClickCount.get(h) || 0, o: trOpenOf(r.accId, h, e), ...(e.s ? { s: e.s } : {}), ...(e.w ? { w: e.w } : {}) });
    }
    // 往上翻聊天记录时屏幕上看得到的更早的客户消息（不在翻译栏里）：存过的显示译文，没翻过的给「翻译」按钮（见 FloatCore.history）
    if (Array.isArray(r.vis) && r.vis.length) {
      const hist = floatCore.history(r.accId, r.vis);
      for (const m of r.vis) {
        if (m.out) continue;
        const dom = m.raw || (/^(true|false)_chat:/.test(m.id) ? '' : m.id);
        const h = msgHash(r.accId, m.id);
        if (!dom || done.has(h)) continue;
        done.add(h);
        const it = hist.get(h);
        // 排着后台补翻、等着自动重翻的（翻译栏里显示「翻译」）一样显示按钮
        const e = it ? inlineEntry((it.state === 'queued' && it.bg) || it.state === 'wait' ? { ...it, state: 'manual' } : it) : null;
        if (e) out.push({ id: dom, h, k: e.k, t: e.t || '', b: e.b || '', c: inlineClickCount.get(h) || 0, o: trOpenOf(r.accId, h, e), ...(e.s ? { s: e.s } : {}), ...(e.w ? { w: e.w } : {}) });
      }
    }
    return out;
  }
  const inlineClickCount = new Map();

  // ---- 气泡译文的编辑小窗（点译文末尾的小铅笔，shen 2026-11-02）----
  // 网页号：小窗放在选中文字翻译的那个小视图里（sel-translate.js 的 openTr，不放进 WhatsApp 页面，页面会抢键盘）；
  // 轻量号：shell 自己画（lite.js），数据走 tr:item 和工作台同样的 dock:edit / dock:item / dock:suggest。
  // 改了没保存就收起：不弹确认，改的字记着（每条一份，最多 50 条，软件开着期间），下次打开同一条还在；这条译文被换掉了就不再用
  let selTr = null; // main.js 建好后给（useSelTr）
  const trDrafts = new Map(); // `${accId}:${h}` -> { base: 当时的译文, text }
  const trDraftKey = (accId, h) => `${accId}:${h}`;
  function trDraftOf(accId, h, tr) {
    const d = trDrafts.get(trDraftKey(accId, h));
    if (!d) return '';
    if (d.base !== tr) { trDrafts.delete(trDraftKey(accId, h)); return ''; }
    return d.text;
  }
  function trDraftSet(accId, h, text) {
    const e = floatCore && floatCore.entry(accId, h);
    const k = trDraftKey(accId, h);
    trDrafts.delete(k);
    if (!e || typeof text !== 'string' || text === e.tr) return;
    trDrafts.set(k, { base: e.tr, text: text.slice(0, 4000) });
    while (trDrafts.size > 50) trDrafts.delete(trDrafts.keys().next().value);
  }
  // 小窗开着的那条（网页号）：消息下面的铅笔保持显示
  function trOpenOf(accId, h, e) {
    const s = selTr && selTr.shown;
    return s && s.mode === 'tr' && s.id === accId && s.h === h && e.k === 'done' ? 1 : 0;
  }
  // 小窗要的：这条现在的状态（只认当前号）
  const trEntry = (accId, h) => (floatCore && accId === ctx.activeId && typeof h === 'string' ? floatCore.entry(accId, h) : null);
  // 保存：文字和译文一样就不用存
  function trSave(accId, h, text) {
    const e = trEntry(accId, h);
    if (!e || typeof text !== 'string' || !text.trim()) return false;
    if (text === e.tr) return true;
    const ok = floatCore.edit(accId, h, text);
    if (ok) trDrafts.delete(trDraftKey(accId, h));
    return ok;
  }
  // 纠错：框里改了先保存（这时结果按「改过的」处理，只给建议）
  function trFix(accId, h, text) {
    const e = trEntry(accId, h);
    if (!e || !e.orig) return false;
    if (typeof text === 'string' && text.trim() && text !== e.tr && !trSave(accId, h, text)) return false;
    const ok = floatCore.manual(accId, h, true);
    pushFloat();
    return ok;
  }
  // 网页号的小窗开着时：状态变了就推过去；这条不在了（换了对话、被挤出去）就收起
  function trEditSync() {
    const s = selTr && selTr.shown;
    if (!s || s.mode !== 'tr') return;
    if (s.id !== ctx.activeId) { selTr.hideTr(); return; }
    selTr.updateTr(trEntry(s.id, s.h));
  }
  // 点了网页号气泡里的铅笔：hit = { h, rect, top }
  function trOpenWeb(r, hit, list) {
    if (!selTr || r.accId !== ctx.activeId || !hit || !list.some((x) => x.h === hit.h && x.k === 'done')) return;
    const entry = trEntry(r.accId, hit.h);
    if (!entry || !entry.tr) return;
    selTr.openTr({ id: r.accId, wc: r.wc, h: hit.h, rect: hit.rect, top: hit.top, entry, draft: trDraftOf(r.accId, hit.h, entry.tr) })
      .then((opened) => { if (opened) inlineSoon(); });
  }
  // sel-translate.js 用（只认当前号）
  const trEdit = {
    save: (id, h, text) => trSave(id, h, text),
    fix: (id, h, text) => trFix(id, h, text),
    take: (id, h, yes) => (trEntry(id, h) ? floatCore.suggestion(id, h, yes === true) : false),
    draft: (id, h, text) => { if (findAcc(id)) trDraftSet(id, h, text); },
    closed: () => inlineSoon(), // 铅笔不用再常亮
  };
  // 轻量号：小窗要的这条现在的状态 + 上次没保存的字（草稿表在 shell 里，这里不给）
  handleShell('tr:item', ({ accountId, h } = {}) => trEntry(accountId, h));

  function inlineSoon() {
    if (inlineTimer) return;
    inlineTimer = setTimeout(() => { inlineTimer = null; inlinePaint(); }, 30);
  }
  function inlineLiteClear(accId) {
    const wc = ctx.shellView && ctx.shellView.webContents;
    if (wc && !wc.isDestroyed()) wc.send('lite:tr', { accountId: accId, list: [] });
  }
  async function inlinePaint() {
    if (inlineBusy) { inlineAgain = true; return; }
    const r = inlineRead;
    if (!r || !floatCore || !inlineOn()) return; // 换回右侧工作台时已经全部拿掉了（inlineClearAll）
    const list = inlineList(r);
    if (r.lite) {
      const wc = ctx.shellView && ctx.shellView.webContents;
      if (wc && !wc.isDestroyed()) wc.send('lite:tr', { accountId: r.accId, list });
      return;
    }
    if (!r.wc || r.wc.isDestroyed()) return;
    inlineBusy = true;
    let clicks = [];
    let edit = null;
    try {
      const res = await waPage.paintTranslations(r.wc, list, inlineLook());
      if (res && typeof res === 'object') {
        clicks = Array.isArray(res.clicks) ? res.clicks : [];
        edit = res.edit || null;
      }
    } catch {
      // 超时或脚本异常：本次跳过，不卡死后续重绘
    } finally {
      inlineBusy = false;
    }
    if (edit) trOpenWeb(r, edit, list);
    // 点了气泡里的「翻译」「重试」：只翻当前号、这次放出去的消息（换了号的不翻，但按钮要恢复能点）
    const { run, repaint } = inlineClicks(clicks, list, r.accId, ctx.activeId, inlineClickCount);
    for (const h of run) readerItem(h);
    if (repaint) inlineAgain = true;
    if (inlineAgain) { inlineAgain = false; inlineSoon(); }
  }
  // ---- 识图的说明放在图片下面（见 image-read.js、wa-page.js 的 paintImages）----
  // 用最近一次读到的消息（inlineRead）；和译文放哪无关，读到对话就放。网页号放进 WhatsApp 页面，轻量号发给聊天页（lite:img）
  let imgTimer = null;
  let imgBusy = false;
  let imgAgain = false;
  function imageList(r) {
    if (!ctx.imageReader) return [];
    const out = [];
    const seen = new Set();
    for (const m of [...(r.msgs || []), ...(r.vis || [])]) {
      if (!m || m.out || m.img !== 1) continue;
      const dom = r.lite ? String(m.raw || '') : (m.raw || (/^(true|false)_chat:/.test(m.id) ? '' : m.id));
      const k = imgKeyOf(m.id);
      if (!dom || !k || seen.has(dom)) continue;
      seen.add(dom);
      const b = imageBlock(ctx.imageReader.result(r.accId, k));
      if (b) out.push({ id: dom, ...b });
    }
    return out;
  }
  function imageSoon() {
    if (imgTimer) return;
    imgTimer = setTimeout(() => { imgTimer = null; imagePaint(); }, 30);
  }
  async function imagePaint() {
    if (imgBusy) { imgAgain = true; return; }
    const r = inlineRead;
    if (!r || r.accId !== ctx.activeId) return;
    const list = imageList(r);
    if (r.lite) {
      const wc = ctx.shellView && ctx.shellView.webContents;
      if (wc && !wc.isDestroyed()) wc.send('lite:img', { accountId: r.accId, list });
      return;
    }
    if (!r.wc || r.wc.isDestroyed()) return;
    imgBusy = true;
    try { await waPage.paintImages(r.wc, list, inlineLook()); } catch { /* 超时：下次读到再放 */ } finally { imgBusy = false; }
    if (imgAgain) { imgAgain = false; imageSoon(); }
  }

  // 换成「右侧工作台」：所有网页号页面里放的译文都拿掉，轻量聊天页也清掉
  function inlineClearAll() {
    for (const view of views.values()) {
      const wc = view && view.webContents;
      if (wc && !wc.isDestroyed()) waPage.paintTranslations(wc, [], inlineLook());
    }
    if (selTr) selTr.hideTr();
    const wc = ctx.shellView && ctx.shellView.webContents;
    if (wc && !wc.isDestroyed()) wc.send('lite:tr', { accountId: '', list: [] });
  }
  // 读页面的条件：悬浮窗开着、在账号页、窗口看得见、没锁、号正常、页面不在加载
  function floatCanRead() {
    if (!readerOn() || ctx.page !== 'account' || ctx.locked || !ctx.win || (typeof ctx.win.isDestroyed === 'function' && ctx.win.isDestroyed()) || !ctx.win.isVisible() || ctx.win.isMinimized()) return null;
    const acc = findAcc(ctx.activeId);
    if (!acc || problems.has(acc.id)) return null;
    // 轻量号：消息本来就在软件里（后台进程推来的当前对话），不用读网页
    if (isLite(acc)) return liteChat(acc.id).status === 'open' ? { acc, lite: true } : null;
    const view = views.get(acc.id);
    if (!view || view.webContents.isDestroyed() || view.webContents.isLoading()) return null;
    return { acc, wc: view.webContents };
  }
  async function floatTick() {
    floatTimer = null;
    if (!readerOn() || floatBusy) return;
    const target = floatCanRead();
    let delay = 2000;
    let readAt = 0;
    let scheduled = false;
    const schedule = (ms) => { scheduled = true; scheduleFloat(ms); };
    const wait = (wc, at) => { scheduled = true; waitFloat(wc, at); };
    try {
      if (target) {
        floatBusy = true;
        readAt = Date.now();
        let r;
        try {
          if (target.lite) { const lc = liteChat(target.acc.id); r = fromLite(lc.view, lc.jid); }
          else r = await waPage.readOpenChat(target.wc, { vis: inlineOn() });
        } catch {
          r = { ok: false, why: 'error' };
        } finally {
          floatBusy = false;
        }
        if (!r || typeof r !== 'object') r = { ok: false, why: 'error' };
        if (!readerOn() || target.acc.id !== ctx.activeId) { schedule(500); return; }
        if (r.why === 'wait') { schedule(300); return; } // 轻量号刚点开对话，消息还没推过来
        if (r.ok) {
          // 打开的对话里还没有消息也算读到了（悬浮窗会提示没有文字消息）
          floatFails = 0;
          inlineRead = { accId: target.acc.id, wc: target.lite ? null : target.wc, lite: !!target.lite, msgs: r.msgs || [], vis: r.vis || [] };
          const was = floatReadable;
          floatReadable = 'ok';
          // 「待回复」的待跟进：我们说完话的对话交给 followup.js（不多读页面）
          try { if (ctx.followupSeen) ctx.followupSeen(target.acc.id, target.lite ? liteChat(target.acc.id).jid : null, r); } catch (e) { console.warn('待跟进', e && e.message); }
          const cfg = ctx.translator.load();
          const liteJid = target.lite ? String(liteChat(target.acc.id).jid || '') : '';
          const prevView = floatCore.viewOf(target.acc.id);
          const prevChatKey = prevView.chatKey || '';
          const prevTitle = prevView.title || '';
          const ingestRead = target.lite
            ? { ...r, chat: liteJid, group: /@(?:g\.us|broadcast|newsletter)$/.test(liteJid) }
            : r;
          let changed = floatCore.ingest(target.acc.id, ingestRead, { auto: floatAuto(target.acc.id), dailyCap: cfg.dailyCap });
          const nextView = floatCore.viewOf(target.acc.id);
          const nextChatKey = nextView.chatKey || '';
          const nextTitle = nextView.title || '';
          if ((prevChatKey !== nextChatKey || prevTitle !== nextTitle) && (prevChatKey || prevTitle || nextChatKey || nextTitle) && typeof ctx.onChatSwitch === 'function') {
            try { ctx.onChatSwitch(target.acc.id, { chat: ingestRead.chat || '', title: nextTitle, chatKey: nextChatKey }); } catch {}
          }
          if (changed) changed = rememberDetected(target.acc.id) || changed;
          if (changed || was !== 'ok') pushFloat();
          inlineSoon(); // 每次读到都放一遍：WhatsApp 重画了气泡、译文块被冲掉时补回来（没变就不动页面）
          imageSoon(); // 识图的说明也一样
          // 轻量号：读到对话时把还没识图的客户图片排进去（网页号在 CRM 采集读对话时排，见 main.js 的 crmReadWeb）
          if (target.lite && typeof ctx.liteImages === 'function') { try { ctx.liteImages(target.acc.id, liteJid, r.msgs || []); } catch {} }
        } else if (r.why === 'nochat' || r.why === 'qr') {
          if (inlineRead && inlineRead.accId === target.acc.id) { inlineRead = null; inlineLiteClear(target.acc.id); }
          const cleared = floatCore.clearChat(target.acc.id);
          if ((cleared || floatReadable === 'ok') && typeof ctx.onChatSwitch === 'function') {
            try { ctx.onChatSwitch(target.acc.id, { chat: '', title: '', chatKey: '' }); } catch {}
          }
          // 没打开对话：不算失败，0.3 秒后再看（没有 #main，页面变化等不到，用户一点开对话要马上显示）
          // 还在二维码页没登录：不算失败，3 秒后再看
          floatFails = 0;
          delay = r.why === 'nochat' && !target.lite ? 300 : 3000; // 轻量号靠 liteChanged 唤醒，不用轮询
          if (floatReadable !== r.why || cleared) { floatReadable = r.why; pushFloat(); }
        } else {
          // 读不出消息，但标题换了（换到了读不出来的对话）：翻译页跟着换到这个对话，上一个对话的消息不再挂着
          if (floatCore.readFailed(target.acc.id, r)) {
            if (inlineRead && inlineRead.accId === target.acc.id) inlineRead = null;
            if (typeof ctx.onChatSwitch === 'function') {
              try { ctx.onChatSwitch(target.acc.id, { chat: '', title: (r && typeof r.title === 'string' ? r.title : ''), chatKey: '' }); } catch {}
            }
            pushFloat();
          }
          // 读不到，或对话里有消息行但一条都认不出来：连续 3 次就放慢到 30 秒一次，并提示
          floatFails += 1;
          if (floatFails >= 3) {
            delay = 30000;
            if (floatReadable !== 'unreadable') { floatReadable = 'unreadable'; pushFloat(); }
          }
        }
      }
      // 网页号读到了对话：不干等 2 秒，页面上对话一有变化（客户发来新消息）就再读；没变化最多等 2 秒再读一次
      if (target && !target.lite && delay === 2000 && floatReadable === 'ok') wait(target.wc, readAt);
      else schedule(delay);
    } catch (e) {
      console.warn('悬浮翻译读取异常', e && e.message);
    } finally {
      floatBusy = false;
      if (!scheduled && readerOn()) scheduleFloat(delay);
    }
  }
  const READ_GAP = 150; // 两次读之间至少隔 150 毫秒（页面一直在变时也不会一直读）
  let floatWaitGen = 0;
  let floatWaiting = false; // 正在等页面变化（等完会自己安排下一次读）
  let floatWatchWc = null; // 在看着哪个页面（面板关了就停）
  function waitFloat(wc, readAt) {
    if (floatTimer) clearTimeout(floatTimer);
    floatTimer = null;
    const gen = ++floatWaitGen;
    floatWaiting = true;
    floatWatchWc = wc;
    waPage.waitChatChange(wc, 2000).catch(() => false).then(() => {
      if (gen !== floatWaitGen) return; // 等的时候已经另外安排了（换号、开关面板……）
      floatWaiting = false;
      scheduleFloat(Math.max(0, READ_GAP - (Date.now() - readAt)));
    });
  }
  function scheduleFloat(ms) {
    floatWaitGen += 1;
    floatWaiting = false;
    if (floatTimer) clearTimeout(floatTimer);
    floatTimer = readerOn() ? setTimeout(floatTick, ms) : null;
  }
  // 从最近收到的几条认出客户用的语言，记在这个对话上（手动选过的不改）
  function rememberDetected(accId) {
    const v = floatCore.viewOf(accId);
    if (!v.chatKey || !v.items.length) return false;
    const lang = detectLang(v.items.slice(-5).map((it) => it.text).join('\n'));
    if (!lang) return false;
    return ctx.translator.setChatLang(`${accId}:${v.chatKey}`, lang, 'detected');
  }
  // 发出的目标语言和它的来源：手动选的 > 客户名单里填的 > 认出来的 > 这个号的默认语言
  function outTarget(acc, v) {
    const key = acc && v.chatKey ? `${acc.id}:${v.chatKey}` : '';
    const kept = key ? ctx.translator.chatLang(key) : null;
    const chat = acc && v.title ? chatCustomer(acc.id, v.title) : null;
    if (kept && kept.src === 'manual') return { lang: kept.lang, from: 'manual', name: chat ? chat.name : '', auto: autoTarget(acc, chat, null) };
    return { ...autoTarget(acc, chat, kept), auto: null };
  }
  // “自动”会翻成哪种：客户名单里填的 > 从客户消息认出来的 > 这个号的默认语言 > 英语
  function autoTarget(acc, chat, kept) {
    const cfg = ctx.translator.load();
    if (chat) return { lang: chat.lang, from: 'customer', name: chat.name };
    if (kept && kept.src === 'detected') return { lang: kept.lang, from: 'detected', name: '' };
    return { lang: (acc && cfg.accountLang[acc.id]) || '英语', from: 'default', name: '' };
  }
  // 每算一次状态编一个号：界面里 invoke 拿回来的状态可能比之后推来的晚到（dock:get 的回复排在 dock:state 后面），
  // 界面按号认先后，旧的不盖新的。不然先拿到的「正在读」盖掉了刚推来的「没打开对话」，主进程看状态没变不再推，翻译页就一直停在「正在读」
  let floatSeq = 0;
  function floatState() {
    const cfg = ctx.translator.load();
    const acc = findAcc(ctx.activeId);
    const modes = ctx.modeStore.list();
    const v = acc ? floatCore.viewOf(acc.id) : { title: '', items: [], paused: '' };
    const pub = ctx.translator.publicConfig();
    const inMode = floatInMode();
    const out = outTarget(acc, v);
    const aiReady = !!acc && ctx.aiReplyReady();
    const aiModels = aiReady && typeof ctx.aiReplyModels === 'function' ? ctx.aiReplyModels() : [];
    const aiDefaultModel = aiReady && typeof ctx.aiReplyDefaultModel === 'function' ? ctx.aiReplyDefaultModel() : '';
    let aiPrefs = aiStore().prefs();
    // 之前记住的模型如果已从最新白名单下线，自动平滑回落 auto
    if (hasReplyModelPicker(aiModels) && aiPrefs.model !== 'auto' && !aiModels.some((m) => m.id === aiPrefs.model)) {
      aiPrefs = aiStore().setPrefs({ model: 'auto' });
    }
    return {
      seq: ++floatSeq,
      accountId: acc ? acc.id : '',
      accountName: acc ? acc.name : '',
      lite: !!(acc && isLite(acc)),
      inline: inlineOn(), // 译文显示在聊天里消息下面：翻译页只留回复框

      readable: floatReadable,
      title: v.title,
      items: v.items,
      paused: floatAuto(acc && acc.id) ? v.paused : '',
      today: v.today || 0,
      auto: !!(acc && floatAuto(acc.id)),
      dailyCap: cfg.dailyCap,
      hasProvider: true,
      providerName: pub.providers[0].name,
      primaryId: pub.primaryId,
      fallbackId: '',
      providers: pub.providers.map((p) => ({ id: p.id, name: p.name, model: p.model })),
      engine: pub.providers[0].model,
      modes: {
        out: modes.filter((m) => m.direction !== 'in').map(({ id, name }) => ({ id, name })),
        in: modes.filter((m) => m.direction !== 'out').map(({ id, name }) => ({ id, name })),
      },
      inModeId: inMode ? inMode.id : '',
      langs: pub.langs,
      target: out.lang,
      targetSrc: out.from, // manual | customer | detected | default
      autoTarget: (out.auto || out).lang, // “自动选择”时中文翻成的语言（客户的语言）
      accountLang: (acc && cfg.accountLang[acc.id]) || '', // 读不到对话时，手动选的语言记在号上
      canRemember: !!v.chatKey, // 认得出是哪个对话，才能把语言记在对话上
      chatKey: v.chatKey || '', // 回复框的草稿按它存（对话的 hash，不含号码）
      draft: acc && v.chatKey ? draftStore().get(acc.id, v.chatKey) : null, // 这个对话上次没发的草稿
      aiReply: aiReady, // 服务器能写「AI 回复」：工作台显示「AI 回复」页
      aiOver: !!acc && ctx.aiReplyOver(), // 这个月额度用完了：AI 回复页不能再写，已有的照样能放
      aiNote: acc && typeof ctx.aiReplyNote === 'function' ? ctx.aiReplyNote() : '', // AI 回复开着但用不了：来财说的原因，页里照它写，也不能再写
      aiDraft: acc && v.chatKey ? aiStore().get(acc.id, v.chatKey) : null, // 这个对话和 AI 的几轮对话（见 ai-replies.js）
      aiCtx: aiReady ? aiCtxOf(acc) : null, // AI 回复页空着时列出客户刚说的几句
      aiModels, // 可选模型白名单（老服务端或单模型时为空或仅 1 项，前端自动隐藏选择器）
      aiDefaultModel,
      aiPrefs, // AI 回复页偏好：{ msgs, model, thinking, len }（thinking '' = 没选过，用公司的）
      aiThinking: aiReady && typeof ctx.aiReplyThinking === 'function' ? ctx.aiReplyThinking() : null, // { level, levels, byModel } 或 null（不显示「思考」）
    };
  }
  function pushFloat() {
    if (!panelShown() || !ctx.shellView || ctx.shellView.webContents.isDestroyed()) return;
    ctx.shellView.webContents.send('dock:state', floatState());
  }
  let floatLastAcc = null;
  // 每次重新布局时调用（切号、面板开关、回到账号页、解锁）：按需要开始或重新开始读当前对话
  function layoutFloat() {
    // 换了号：重新开始读，面板只显示新号的内容
    if (readerOn() && ctx.activeId !== floatLastAcc) {
      floatLastAcc = ctx.activeId;
      floatFails = 0;
      floatReadable = 'loading';
      pushFloat();
      scheduleFloat(200);
    } else if (readerOn() && !floatTimer && !floatBusy && !floatWaiting) scheduleFloat(300); // 面板刚打开、回到账号页、解锁
    if (!readerOn()) { // 面板关了：不再等页面变化，页面里也停止看着
      floatLastAcc = null; floatWaitGen += 1; floatWaiting = false;
      if (floatWatchWc) { waPage.stopChatWatch(floatWatchWc); floatWatchWc = null; }
    }
  }
  function readerItem(h, fix) {
    if (typeof h !== 'string' || !ctx.activeId) return null;
    floatCore.manual(ctx.activeId, h, fix === true);
    pushFloat();
    return { ok: true };
  }
  function readerAuto(on) {
    const acc = findAcc(ctx.activeId);
    if (!acc) return null;
    const cfg = ctx.translator.load();
    ctx.translator.setFloat({ accId: acc.id, auto: on === true });
    if (on) floatCore.backfill(acc.id, { dailyCap: cfg.dailyCap });
    pushFloat();
    return { ok: true };
  }
  const readerInMode = (id) => { if (typeof id === 'string' && ctx.modeStore.get(id)) ctx.translator.setFloat({ inMode: id }); pushFloat(); return true; };
  // 面板“翻译”页用的同一套（只接受软件界面发来的）
  handleShell('dock:get', () => floatState());
  handleShell('dock:item', ({ h, fix } = {}) => readerItem(h, fix));
  handleShell('dock:suggest', ({ accountId, h, take } = {}) => (accountId === ctx.activeId && typeof h === 'string' ? floatCore.suggestion(ctx.activeId, h, take === true) : false));
  handleShell('dock:edit', ({ accountId, h, text } = {}) => {
    if (accountId !== ctx.activeId || typeof h !== 'string' || typeof text !== 'string') return false;
    return floatCore.edit(ctx.activeId, h, text);
  });
  handleShell('dock:auto', readerAuto);
  handleShell('dock:inmode', readerInMode);
  // 手动选这个对话的客户语言，记住；lang 为空 = 忘掉，回到自动。对话已经换了就不记
  handleShell('dock:lang', ({ accountId, title, lang } = {}) => {
    const acc = findAcc(accountId);
    if (!acc || accountId !== ctx.activeId) return floatState();
    const v = floatCore.viewOf(acc.id);
    if (v.chatKey && v.title === title) ctx.translator.setChatLang(`${acc.id}:${v.chatKey}`, lang || '', 'manual');
    else if (!v.chatKey) ctx.translator.setAccountLang(acc.id, lang || ''); // 读不到对话：改这个号的默认语言，空 = 回到自动
    pushFloat();
    return floatState();
  });
  // 回复框的草稿：写了、翻了、改了就存；清空就删。对话可能已经切走了（切走时才把上一个对话的写下来），所以按 chatKey 存，不看当前对话
  onShell('dock:draft', ({ accountId, chatKey, draft } = {}) => {
    if (!findAcc(accountId)) return;
    draftStore().set(accountId, chatKey, draft);
  });
  // 设置 › 翻译 里按号拨的自动翻译开关（和面板、悬浮窗里的是同一个设置）
  handleShell('tr:auto', ({ accountId, on } = {}) => {
    const acc = findAcc(accountId);
    if (!acc) return trState();
    ctx.translator.setFloat({ accId: acc.id, auto: on === true });
    if (on === true) floatCore.backfill(acc.id, { dailyCap: ctx.translator.load().dailyCap });
    pushFloat();
    return trState();
  });
  handleShell('tr:dailycap', (n) => { ctx.translator.setFloat({ dailyCap: n }); pushFloat(); return trState(); });
  // 设置 › 翻译：译文显示在消息下面 | 右侧工作台
  handleShell('tr:place', (place) => {
    if (place !== 'inline' && place !== 'panel') return trState();
    ctx.translator.setFloat({ place });
    if (place === 'panel') inlineClearAll();
    else inlineSoon();
    layoutFloat(); // 面板关着时：开始或停止读当前对话
    pushFloat();
    return trState();
  });
  onShell('trdir:open', () => {
    if (!trStore) return;
    const dir = trStore.dir;
    try { fs.mkdirSync(dir, { recursive: true }); if (!fs.statSync(dir).isDirectory()) return; } catch { return; }
    shell.openPath(dir);
  });

  return {
    retryCloudErrors,
    setupFloatCore,
    pushFloat,
    layoutFloat,
    selTranslate,
    bgTranslateZh,
    cancelBgZh,
    // MCP translate_text 用：和用户点的翻译同一条队列
    userTranslate,
    // 轻量号的对话有变化（新消息、换对话）：马上读一次，不等 2 秒
    liteChanged(id) { if (id === ctx.activeId && readerOn() && !floatBusy) scheduleFloat(50); },
    get floatBusy() { return floatBusy; },
    get floatTimer() { return floatTimer; },
    get inlineBusy() { return inlineBusy; },
    get floatCore() { return floatCore; },
    // 识图有了新结果：当前号的图片下面马上放上
    imageChanged(accId) { if (accId === ctx.activeId) imageSoon(); },
    // 选中文字翻译的小视图（sel-translate.js）：编辑小窗也放在它里面
    useSelTr(s) { selTr = s; },
    trEdit,
    // 当前网页号松开鼠标（可能刚点了铅笔）：马上放一次译文，不等读页面那一轮
    inlineNudge() { if (inlineOn() && inlineRead && !inlineRead.lite && inlineRead.accId === ctx.activeId) inlineSoon(); },
    get trStore() { return trStore; },
    get drafts() { return drafts; },
    get aiReplies() { return aiReplies; },
    // 删号：这个号的草稿和 AI 回复一起删
    forgetDrafts(id) { draftStore().forgetAccount(id); aiStore().forgetAccount(id); },
    // 退登/换人/停用：清空本机全部回复草稿与 AI 多轮记录，并通知渲染层清内存态
    clearSessionDrafts() {
      if (replyRun) replyRun.ac.abort();
      draftStore().clearAll();
      aiStore().clearAll();
      replyUse.clear();
      trDrafts.clear();
      const wc = ctx.shellView && ctx.shellView.webContents;
      if (wc && !wc.isDestroyed()) wc.send('dock:clear-session');
    },
  };
}

module.exports = { setupTranslateIpc };
