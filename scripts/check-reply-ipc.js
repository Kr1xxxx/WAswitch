// 「AI 回复」主进程自检（cloud-caps.js + translate-ipc.js tr:reply / aiCtx）：
// 覆盖 v: 2 结构化 replyCtx 透传、无客户真实姓名/手机号泄漏、老服务端 400/426 中文降级提示、
// 响应解析（纯 say / reply+zh / say+reply+zh / 旧 answer 兼容）、talk 带入 say 与 draft、
// 时间戳进入 chat、aiCtx.incomingSig 客户新消息指纹、选 40 条另读页面、取消与额度用完。
// 用法：node scripts/check-reply-ipc.js
const { SHORT_ASK } = require('../src/reply-ai');
const assert = require('assert');
const Module = require('module');
const path = require('path');
const os = require('os');
const fs = require('fs');
const C = require('../src/cloud-caps');

// ---- 1) cloud-caps ----
const now = 1_800_000_000_000;
const key = 'https://team.example|tok';
const MODELS = [
  { id: 'auto', label: '自动', hint: '推荐' },
  { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
  { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' },
];
const ok = { todo: true, reply: true, ready: true, overBudget: false, replyModels: MODELS, replyDefaultModel: 'gemini:gemini-3.8-flash' };
let caps = C.capsAfterPoll(C.NO_CAPS, key, ok, now);
assert.deepStrictEqual(caps, {
  at: now, key, todo: true, reply: true, over: false, note: '', customers: false,
  replyModels: MODELS, replyDefaultModel: 'gemini:gemini-3.8-flash',
  thinking: null, thinkingLevels: [], thinkingByModel: {},
});
const q = C.capsOnQuota(caps, key);
assert.deepStrictEqual(q, { ...caps, over: true });
assert.strictEqual(C.capsOnQuota(q, key), q);
assert.strictEqual(C.capsOnQuota(caps, 'other|tok'), caps);
assert.strictEqual(C.capsOnQuota(caps, ''), caps);
for (const r of [null, { error: 'network' }]) {
  const f = C.capsAfterPoll(q, key, r, now + 1000);
  assert.deepStrictEqual(f, {
    at: now + 1000 - C.CAPS_MS + C.CAPS_RETRY_MS, key, todo: false, reply: true, over: true, note: '', customers: false,
    replyModels: MODELS, replyDefaultModel: 'gemini:gemini-3.8-flash',
    thinking: null, thinkingLevels: [], thinkingByModel: {},
  });
}
assert.deepStrictEqual(C.capsAfterPoll(q, 'other|tok', null, now), {
  at: now - C.CAPS_MS + C.CAPS_RETRY_MS, key: 'other|tok', todo: false, reply: false, over: false, note: '', customers: false,
  replyModels: [], replyDefaultModel: '',
  thinking: null, thinkingLevels: [], thinkingByModel: {},
});
const cu = C.capsAfterPoll(C.NO_CAPS, key, { ...ok, customers: true }, now);
assert.strictEqual(C.capsCustomers(cu, key), true);
assert.strictEqual(C.capsCustomers(cu, 'other|tok'), false);
assert.strictEqual(C.capsAfterPoll(cu, key, null, now + 1000).customers, true);
assert.strictEqual(C.capsAfterPoll(cu, key, ok, now).customers, false);
assert(C.capsSig(cu, key).startsWith('true|false|gemini:gemini-3.8-flash|'));
assert.notStrictEqual(
  C.capsSig(cu, key),
  C.capsSig(C.capsAfterPoll(cu, key, { ...ok, replyModels: MODELS.slice(0, 2) }, now), key),
  '模型列表变化时 capsSig 必须变化以触发推送'
);
assert.strictEqual(C.capsAfterPoll(q, key, ok, now).over, false);
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, overBudget: true }, now).over, false, '翻译超额不再误锁 AI 回复');
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, replyOver: true }, now).over, true, 'reply_over 为 true 才锁定 AI 回复');
assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false, replyOver: true }, now).reply, true, 'reply_over 为 true 时保留 AI 回复页签可见');
assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false, replyOver: true }, now).over, true);
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, ready: false }, now).reply, false);
assert.deepStrictEqual(C.capsAfterPoll(q, key, { ...ok, ready: false }, now).replyModels, []);
assert(C.capsSig(q, key).startsWith('true|true|'));

// reply_note：AI 回复开着但用不了（来财那边 reply: false）时，页签照样留着，页里写来财说的原因
const NOTE = 'AI 回复的型号已下线，请管理员到 设置 › AI 服务 重新选';
const nb = C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false, replyNote: NOTE }, now);
assert.deepStrictEqual([nb.reply, nb.over, nb.note], [true, false, NOTE], 'reply_note 有字时保留 AI 回复页签，写上原因');
assert.strictEqual(nb.at, now - C.CAPS_MS + C.CAPS_RETRY_MS, '有原因时 5 分钟后再问（管理员改好了很快恢复）');
assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, ok, now).at, now, '没有原因照旧 30 分钟后再问');
assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false }, now).reply, false, '老服务端没有 reply_note：照旧藏起页签');
for (const blank of ['', '   ', '\u0000\n\t', null, 42, { a: 1 }]) {
  const b = C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false, replyNote: blank }, now);
  assert.deepStrictEqual([b.reply, b.note], [false, ''], `空的或不是字符串的 reply_note 不算：${JSON.stringify(blank)}`);
}
assert.strictEqual(C.capsAfterPoll(nb, key, ok, now).note, '', '问到没有 reply_note 的回答就清掉原因');
assert.strictEqual(C.capsAfterPoll(nb, key, null, now + 1000).note, NOTE, '断网时同一个团队登录留着上次的原因');
assert.strictEqual(C.capsAfterPoll(nb, 'other|tok', null, now).note, '', '换了团队登录不留');
assert.notStrictEqual(C.capsSig(nb, key), C.capsSig(C.capsAfterPoll(C.NO_CAPS, key, { ready: true, reply: false, replyNote: '另一句' }, now), key), '原因变了 capsSig 跟着变（推送重画）');
assert.strictEqual(C.capsSig(cu, key).includes('"'), false, '没有原因时 capsSig 和以前一样');
// 来财原话的清理：去首尾空白、控制字符和方向控制符，空白并成一个，最多 80 个字（按字算，不切坏 emoji），HTML 原样当字
assert.strictEqual(C.cleanServerNote('  a\u0000b\n\tc\u202ed\u200b '), 'a b c d');
assert.strictEqual(C.cleanServerNote('<b>x</b>'), '<b>x</b>');
assert.strictEqual(C.cleanServerNote('字'.repeat(200)), '字'.repeat(C.NOTE_MAX));
assert.strictEqual(Array.from(C.cleanServerNote('😀'.repeat(100))).length, C.NOTE_MAX);
assert.strictEqual(C.cleanServerNote('😀'.repeat(100)), '😀'.repeat(C.NOTE_MAX));

// 多模型选择器显隐与回落、默认页签竞态状态机
assert.strictEqual(C.hasReplyModelPicker([]), false, '老服务端无列表：隐藏');
assert.strictEqual(C.hasReplyModelPicker([{ id: 'auto', label: '自动', hint: '推荐' }]), false, '仅 auto：隐藏');
assert.strictEqual(C.hasReplyModelPicker([{ id: 'auto', label: '自动', hint: '推荐' }, { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', hint: '均衡' }]), false, '单具体模型：隐藏');
assert.strictEqual(C.hasReplyModelPicker(MODELS), true, '至少 2 个具体模型：显示');
assert.strictEqual(C.resolveReplyModel('deepseek:deepseek-chat', MODELS), 'deepseek:deepseek-chat');
assert.strictEqual(C.resolveReplyModel('claude:retired-model', MODELS), 'auto', '下线模型自动回落 auto');
assert.strictEqual(C.resolveReplyModel('deepseek:deepseek-chat', MODELS.slice(0, 2)), 'auto', '退回单模型时回落 auto');
assert.strictEqual(C.nextPanelTabOnCaps({ panelTab: 'translate', userPickedTab: false, replyReady: true }), 'ai', '冷启动未手动切页拿到 reply 权限自动切入 ai');
assert.strictEqual(C.nextPanelTabOnCaps({ panelTab: 'customers', userPickedTab: true, replyReady: true }), 'customers', '冷启动用户先手动选页不被异步 caps 覆盖');
assert.strictEqual(C.nextPanelTabOnCaps({ panelTab: 'translate', userPickedTab: true, replyReady: true }), 'translate', '用户手动选了翻译不被切走');
assert.strictEqual(C.nextPanelTabOnCaps({ panelTab: 'ai', userPickedTab: false, replyReady: false }), 'translate', '失去 reply 权限平稳退回 translate');
assert.strictEqual(C.nextPanelTabOnCaps({ panelTab: 'translate', userPickedTab: false, replyReady: false }), 'translate', '无 AI 权限保持 translate');

// 思考等级（reply_thinking / reply_thinking_levels / reply_thinking_levels_by_model，translate.js 的 cloudStatus 改成 replyThinking 等）
const TH = { ...ok, replyThinking: 'medium', replyThinkingLevels: ['high', 'low', 'medium', 'x', 'low'],
  replyThinkingLevelsByModel: { 'deepseek:deepseek-chat': [], 'gemini:gemini-3.8-flash': ['low', 'medium', 'high'], 'bad id!': ['low'], 'claude:x': 'low' } };
const th = C.capsAfterPoll(C.NO_CAPS, key, TH, now);
assert.deepStrictEqual([th.thinking, th.thinkingLevels, th.thinkingByModel],
  ['medium', ['low', 'medium', 'high'], { 'deepseek:deepseek-chat': [], 'gemini:gemini-3.8-flash': ['low', 'medium', 'high'] }], '等级清理：只认四档、去重、按关低中高排；认不得的模型 id 和不是数组的去掉');
for (const bad of [undefined, null, '', 'max', 'Medium', 2, ['medium']]) {
  assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ...TH, replyThinking: bad }, now).thinking, null, `认不得的 reply_thinking 当没有：${JSON.stringify(bad)}`);
}
assert.deepStrictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ...TH, replyThinkingLevels: 'low' }, now).thinkingLevels, [], 'reply_thinking_levels 不是数组当空');
assert.strictEqual(C.capsAfterPoll(C.NO_CAPS, key, { ...TH, ready: false }, now).thinking, null, '没开 AI 回复不记等级');
assert.deepStrictEqual(C.capsAfterPoll(th, key, null, now + 1000).thinkingLevels, ['low', 'medium', 'high'], '断网留着上次的等级');
assert.strictEqual(C.capsAfterPoll(th, key, null, now + 1000).thinking, 'medium');
assert.strictEqual(C.capsAfterPoll(th, 'other|tok', null, now).thinking, null, '换了团队登录不留');
assert.notStrictEqual(C.capsSig(th, key), C.capsSig(C.capsAfterPoll(C.NO_CAPS, key, { ...TH, replyThinking: 'high' }, now), key), '公司等级变了要推送');
assert.notStrictEqual(C.capsSig(th, key), C.capsSig(C.capsAfterPoll(C.NO_CAPS, key, { ...TH, replyThinkingLevels: ['low'] }, now), key), '能用的等级变了要推送');
assert.strictEqual(C.capsSig(cu, key).includes('think'), false, '没有等级时 capsSig 和以前一样');
const thv = { level: 'medium', levels: ['low', 'medium', 'high'], byModel: { 'deepseek:deepseek-chat': [], 'gemini:gemini-3.8-flash': ['off', 'low'] } };
assert.deepStrictEqual(C.thinkingLevelsFor(thv, 'gemini:gemini-3.8-flash'), ['off', 'low'], '菜单里的模型用自己的等级');
assert.deepStrictEqual(C.thinkingLevelsFor(thv, 'deepseek:deepseek-chat'), [], '不能思考的模型是空');
assert.deepStrictEqual(C.thinkingLevelsFor(thv, 'claude:claude-sonnet-5-5'), ['low', 'medium', 'high'], '没有单独列的模型用 reply_thinking_levels');
assert.deepStrictEqual(C.thinkingLevelsFor(thv, 'auto'), ['low', 'medium', 'high']);
assert.deepStrictEqual(C.thinkingLevelsFor({ ...thv, level: null }, 'auto'), [], '没有公司等级就不显示');
assert.deepStrictEqual(C.thinkingLevelsFor(null, 'auto'), []);
assert.strictEqual(C.fitThinking('off', ['low', 'medium', 'high']), 'low', '关用不了：往上到低');
assert.strictEqual(C.fitThinking('medium', ['low', 'high']), 'high');
assert.strictEqual(C.fitThinking('high', ['off', 'low']), 'low', '上面没有再往下');
assert.strictEqual(C.fitThinking('medium', ['low', 'medium', 'high']), 'medium');
assert.strictEqual(C.fitThinking('medium', []), null);
assert.strictEqual(C.fitThinking('max', ['low']), null);

// ---- 2) tr:reply ----
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ipc-'));
process.on('exit', () => fs.rmSync(ud, { recursive: true, force: true }));
const load = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { app: { getPath: () => ud }, session: { fromPartition: () => ({ setProxy: async () => {} }) }, shell: {}, ipcMain: { handle() {}, on() {} }, BrowserWindow: class {} };
  return load.call(this, req, ...rest);
};
const { setupTranslateIpc } = require('../src/translate-ipc');
Module._load = load;

const CHAT = '4915112345678@c.us';
const tBase = new Date(2026, 11, 1, 9, 0).getTime();
const m = (i, chat = CHAT) => ({
  id: `${i % 2 === 1}_${chat}_${chat === CHAT ? 'M' : 'O'}${i}`,
  out: i % 2 === 1,
  text: `m${i}`,
  t: { at: tBase + i * 2 * 3600 * 1000 },
});
const page = Array.from({ length: 40 }, (_, i) => m(i));
const handlers = {};
const ons = {};
let sent = null;
let sentOpts = null;
let over = false;
let note = '';
let quota = 0;
let reads = [];
let availModels = MODELS.slice();
let readPage = async () => ({ ok: true, msgs: page });
const view = { webContents: { isDestroyed: () => false, isLoading: () => false, send() {},
  executeJavaScriptInIsolatedWorld: async () => { reads.push(1); return readPage(); } } };
const ctx = {
  handleShell: (n, f) => { handlers[n] = f; }, onShell: (n, f) => { ons[n] = f; },
  findAcc: (id) => (id === 'a1' ? { id: 'a1' } : null), isLite: () => false, views: new Map([['a1', view]]), problems: new Set(),
  parkedCustomer: () => false, panelShown: () => false, liteChat: () => ({}),
  activeId: 'a1', aiReplyReady: () => true, aiReplyOver: () => over, aiReplyNote: () => note, aiReplyQuota: () => { quota += 1; },
  aiReplyModels: () => availModels.map((x) => ({ ...x })),
  aiReplyDefaultModel: () => (availModels.length ? 'gemini:gemini-3.8-flash' : ''),
  customerStore: { list: () => [{ name: 'Lukas Becker', phone: '+49 151 12345678', note: 'Berlin salon VIP', lang: '德语', accountId: 'a1' }] },
  replyStore: { list: () => [{ id: 'r1', title: 'MOQ', text: '100 trays', updatedAt: 1 }] },
  translator: { reply: async (replyCtx, _sig, opts) => { sent = replyCtx; sentOpts = opts || null; return '{"say":"已按你给的价格起草。","reply":"Hi Lukas","zh":"你好 Lukas"}'; }, publicConfig: () => ({}), setFloat() {}, cloud: () => null, raceSet: () => [] },
  modeStore: { list: () => [], get: () => null },
};
const api = setupTranslateIpc(ctx);
api.setupFloatCore();
const fc = api.floatCore;
fc.ingest('a1', { title: 'Lukas Becker', msgs: page.slice(20) }, { auto: false, dailyCap: 500 });
const chatKey = fc.viewOf('a1').chatKey;
const reply = (o) => handlers['tr:reply']({ accountId: 'a1', chatKey, target: '德语', ...o });
const chatMsgLines = () => sent.chat.filter((l) => /^(我|客户)：/.test(l));

(async () => {
  // 第一轮：v2 结构化 replyCtx 透传，带客户备注但不含客户真实姓名/手机号；chat 带时间间隔标记
  let r = await reply({ ask: 'Preis 5 USD' });
  assert.deepStrictEqual(r, { say: '已按你给的价格起草。', reply: 'Hi Lukas', zh: '你好 Lukas' });
  assert.strictEqual(sent.ask, 'Preis 5 USD');
  assert.strictEqual(sent.target, '德语');
  assert.strictEqual(sent.customer, 'Berlin salon VIP');
  assert.deepStrictEqual(sent.talk, []);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(sent.today), `today 格式应为 YYYY-MM-DD：${sent.today}`);
  assert(sent.chat.some((l) => l.startsWith('[间隔 2 小时 ')), '带时间戳的消息在 chat 中应出现时间间隔标记');
  const rawSent = JSON.stringify(sent);
  assert(!rawSent.includes('Lukas Becker') && !rawSent.includes('4915112345678') && !rawSent.includes('151 12345678'), 'replyCtx 不得泄露客户真实姓名或手机号');
  assert(!/phrases|话术|100 trays/.test(rawSent));
  assert.strictEqual(chatMsgLines().length, 20);
  assert.strictEqual(reads.length, 0);
  assert(!('topic' in sent), '没点快捷起草按钮时不带话题');

  // 快捷起草按钮的话题透传到 replyCtx.topic
  await reply({ ask: '起草跟进', topic: 'follow' });
  assert.strictEqual(sent.topic, 'follow');

  // 多轮对话：以前几轮（含 say 与 draft）完整进入 replyCtx.talk
  r = await reply({
    turns: [
      { who: 'me', text: 'Preis 5 USD' },
      { who: 'ai', kind: 'draft', say: '已按 5 美元起草。', reply: 'Hi Lukas', zh: '你好 Lukas' },
      { who: 'x', text: 'bogus' },
      'junk',
    ],
    ask: 'kürzer',
  });
  assert.deepStrictEqual(sent.talk, [
    '业务员：Preis 5 USD',
    'AI 说明：已按 5 美元起草。',
    'AI 回复草稿：Hi Lukas',
  ]);
  assert(!JSON.stringify(sent).includes('bogus'));

  // 业务员改过的草稿：turns 带 aiText，发出去的 talk 标出改了哪里；没改的草稿行不变
  r = await reply({
    turns: [
      { who: 'me', text: 'Preis 5 USD' },
      { who: 'ai', kind: 'draft', reply: 'Hi Lukas, the price is $5/box.', aiText: 'Hi Lukas, the price is $3.2/box.', zh: '', edited: true },
      { who: 'me', text: 'kürzer' },
      { who: 'ai', kind: 'draft', reply: 'Hi Lukas, $5/box.', aiText: 'Hi Lukas, $5/box.', zh: '' },
    ],
    ask: 'MOQ dazu',
  });
  assert.deepStrictEqual(sent.talk, [
    '业务员：Preis 5 USD',
    'AI 回复草稿（业务员已改：「$3.2/box」改成「$5/box」）：Hi Lukas, the price is $5/box.',
    '业务员：kürzer',
    'AI 回复草稿：Hi Lukas, $5/box.',
  ]);

  // 纯 say（先问后答 / 拒答）与旧 answer 兼容映射为 say
  const replyFn = ctx.translator.reply;
  ctx.translator.reply = async (replyCtx) => { sent = replyCtx; return '{"say":"请先告诉我交期和起订量？"}'; };
  assert.deepStrictEqual(await reply({ ask: '帮我起草一条回复' }), { say: '请先告诉我交期和起订量？' });
  ctx.translator.reply = async (replyCtx) => { sent = replyCtx; return '{"answer":"聊天里没提到起订量。"}'; };
  assert.deepStrictEqual(await reply({ ask: '客户问的起订量是多少？' }), { say: '聊天里没提到起订量。' });
  ctx.translator.reply = replyFn;

  // 回复长度选简洁：本轮要求后面补一句写短；没写要求时只发这一句；改回标准就不补
  ons['ai:prefs']({ len: 'short' });
  await reply({ ask: 'Preis 5 USD' });
  assert.strictEqual(sent.ask, `Preis 5 USD\n${SHORT_ASK}`);
  await reply({ ask: '' });
  assert.strictEqual(sent.ask, SHORT_ASK);
  ons['ai:prefs']({ len: 'normal' });
  await reply({ ask: 'Preis 5 USD' });
  assert.strictEqual(sent.ask, 'Preis 5 USD');

  // 选 40 条：另读一次页面
  ons['ai:prefs']({ msgs: 40 });
  await reply({ ask: 'x' });
  assert.strictEqual(reads.length, 1);
  assert.strictEqual(chatMsgLines().length, 40);
  assert.strictEqual(chatMsgLines()[0], '客户：m0');

  // 读到别的对话 / 读不到：退回 20 条
  readPage = async () => ({ ok: true, msgs: Array.from({ length: 40 }, (_, i) => m(i, '33612345678@c.us')) });
  await reply({ ask: 'x' });
  assert.strictEqual(chatMsgLines().length, 20);
  readPage = async () => ({ ok: false, why: 'loading' });
  await reply({ ask: 'x' });
  assert.strictEqual(chatMsgLines().length, 20);

  // 取消与并发保护
  let release;
  readPage = () => new Promise((res) => { release = () => res({ ok: true, msgs: page }); });
  sent = null;
  const pending = reply({ ask: 'x' });
  await new Promise((res) => setTimeout(res, 20));
  assert.strictEqual(await handlers['tr:reply']({ accountId: 'a1', chatKey, ask: 'x' }).then((x) => x.kind), 'busy');
  handlers['tr:reply:cancel']();
  release();
  assert.deepStrictEqual(await pending, { error: '已取消', kind: 'cancel' });
  assert.strictEqual(sent, null);
  readPage = async () => ({ ok: true, msgs: page });

  // 老服务端不支持 v: 2（400 / 无 min_version 426）：给出清晰中文报错
  const { cloudError, replyCloudError } = require('../src/translate');
  ctx.translator.reply = async () => { throw replyCloudError(400, { error: 'bad_input' }); };
  r = await reply({ ask: 'x' });
  assert.deepStrictEqual([r.kind, r.error], ['server', '云端服务正在更新，请稍后再试']);
  ctx.translator.reply = async () => { throw replyCloudError(426, { error: 'old_version' }); };
  r = await reply({ ask: 'x' });
  assert.deepStrictEqual([r.kind, r.error], ['server', '云端服务正在更新，请稍后再试']);

  // 新服务端拒绝时带 message：显示它（清理过、最多 80 字、当文字），kind 照旧按状态码；401/403/426 用自己的字
  const MSG = 'AI 回复的型号已下线，请管理员到 设置 › AI 服务 重新选';
  const cases = [
    [409, { error: 'model_offline', message: MSG }, 'config', MSG],
    [409, { error: 'disabled', message: ` ${MSG}\n` }, 'config', MSG],
    [402, { error: 'no_balance', provider: 'DeepSeek', message: MSG }, 'quota', MSG],
    [402, { error: 'over_budget', message: MSG }, 'quota', MSG],
    [422, { error: 'bad_key', message: MSG }, 'config', MSG],
    [502, { error: 'upstream', message: MSG }, 'server', MSG],
    [429, { error: 'rate_limited', message: MSG }, 'overload', MSG],
    [400, { error: 'bad_input', message: MSG }, 'server', MSG],
    [409, { error: 'model_offline', message: '<img src=x onerror=1>' }, 'config', '<img src=x onerror=1>'],
    [409, { error: 'model_offline', message: '长'.repeat(300) }, 'config', '长'.repeat(80)],
    // 没有 message、空的、不是字符串：照旧
    [409, { error: 'model_offline' }, 'config', '当前模型暂不可用，请切换其他模型或稍后再试'],
    [409, { error: 'model_offline', message: '  \n ' }, 'config', '当前模型暂不可用，请切换其他模型或稍后再试'],
    [409, { error: 'model_offline', message: 7 }, 'config', '当前模型暂不可用，请切换其他模型或稍后再试'],
    [402, { error: 'no_balance', provider: 'DeepSeek' }, 'quota', 'DeepSeek余额不足，请找管理员'],
    // 401 / 403 / 426 不用 message
    [401, { error: 'auth', message: MSG }, 'auth', '团队登录失效，请重新登录'],
    [403, { error: 'revoked', revoked: true, message: MSG }, 'auth', '这台电脑已被管理员停用'],
    [426, { error: 'old_version', min_version: '2.1.0', message: MSG }, 'config', '这个版本太旧，请更新 WAswitch 到 v2.1.0 或更高版本'],
    [426, { error: 'old_version', message: MSG }, 'server', '云端服务正在更新，请稍后再试'],
  ];
  for (const [st, body, kind, text] of cases) {
    const e = replyCloudError(st, body);
    assert.deepStrictEqual([e.kind, e.text], [kind, text], `replyCloudError(${st}, ${JSON.stringify(body).slice(0, 60)})`);
  }
  assert.strictEqual(replyCloudError(402, { error: 'over_budget', message: MSG }).code, 'budget', 'message 不改 code');
  assert.strictEqual(replyCloudError(429, { error: 'rate_limited', message: MSG }, 3000).retryAfter, 3000, 'message 不改 retryAfter');
  ctx.translator.reply = async () => { throw replyCloudError(409, { error: 'model_offline', message: MSG }); };
  r = await reply({ ask: 'x' });
  assert.deepStrictEqual([r.kind, r.error], ['config', MSG], 'tr:reply 把 message 交给工作台');

  // 额度用完与余额不足
  ctx.translator.reply = async () => { throw cloudError(402, { error: 'over_budget' }); };
  r = await reply({ ask: 'x' });
  assert.strictEqual(r.kind, 'quota');
  assert.strictEqual(quota, 1);
  ctx.translator.reply = async () => { throw cloudError(402, { error: 'no_balance', provider: 'DeepSeek' }); };
  r = await reply({ ask: 'x' });
  assert.deepStrictEqual([r.kind, r.error], ['quota', 'DeepSeek余额不足，请找管理员']);
  assert.strictEqual(quota, 1);
  over = true;
  reads = [];
  sent = null;
  ctx.translator.reply = async (replyCtx) => { sent = replyCtx; return '{"reply":"x"}'; };
  assert.deepStrictEqual(await reply({ ask: 'x' }), { error: '本月 AI 回复额度已用完，请找管理员', kind: 'quota' });
  assert.deepStrictEqual([reads.length, sent], [0, null]);
  over = false;
  // 来财说 AI 回复用不了（reply_note）：不读页面、不发请求，直接回那句话
  note = MSG;
  reads = [];
  sent = null;
  assert.deepStrictEqual(await reply({ ask: 'x' }), { error: MSG, kind: 'config' });
  assert.deepStrictEqual([reads.length, sent], [0, null]);
  note = '';
  assert.strictEqual((await reply({ ask: 'x', chatKey: 'ffffffffffffffff' })).kind, 'input');

  // aiCtx：包含 last（最多 3 句）以及 incomingSig（随客户新消息变化）
  Object.assign(ctx.translator, {
    load: () => ({ dailyCap: 500, accountLang: {}, accountAuto: {} }),
    chatLang: () => null,
    publicConfig: () => ({ providers: [{ id: 'cloud', name: 'Cloud', model: 'm' }], primaryId: 'cloud', langs: [] }),
  });
  // 多模型偏好持久化、透传 model、下线自动回落与单模型省略
  ctx.translator.reply = async (replyCtx, _sig, opts) => { sent = replyCtx; sentOpts = opts || null; return '{"reply":"Hi Lukas","zh":"你好 Lukas"}'; };
  ons['ai:prefs']({ model: 'deepseek:deepseek-chat' });
  await reply({ ask: '报价' });
  assert.deepStrictEqual(sentOpts, { model: 'deepseek:deepseek-chat' }, '持久化选中的具体模型透传给云端');
  await reply({ ask: '报价', model: 'gemini:gemini-3.8-flash' });
  assert.deepStrictEqual(sentOpts, { model: 'gemini:gemini-3.8-flash' }, '显式指定模型覆盖透传');
  // 模拟后台下线 deepseek:deepseek-chat -> dock:get 自动平滑回落 auto，且发请求不带已下线 model
  availModels = [
    { id: 'auto', label: '自动', hint: '推荐' },
    { id: 'gemini:gemini-3.8-flash', label: 'Gemini 3.8 Flash', hint: '均衡' },
    { id: 'claude:claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: '均衡' },
  ];
  const stAfterRetire = handlers['dock:get']();
  assert.strictEqual(stAfterRetire.aiPrefs.model, 'auto', '模型下线后 aiPrefs.model 自动回落 auto');
  assert.strictEqual(stAfterRetire.aiModels.length, 3);
  await reply({ ask: '报价' });
  assert.strictEqual(sentOpts, null, '回落 auto 后请求省略 model');
  // 模拟老服务端不返回 reply_models -> 即使显式传入 model 也省略
  availModels = [];
  await reply({ ask: '报价', model: 'gemini:gemini-3.8-flash' });
  assert.strictEqual(sentOpts, null, '老服务端未下发模型白名单时省略 model');
  availModels = MODELS.slice();

  // 思考等级：业务员选过才带 thinking；用不了的那档往上带；来财没给等级（老服务端）、模型不能思考就不带
  ons['ai:prefs']({ model: 'auto' });
  let thinkCaps = { level: 'medium', levels: ['low', 'medium', 'high'], byModel: { 'deepseek:deepseek-chat': [], 'gemini:gemini-3.8-flash': ['off', 'low', 'medium', 'high'] } };
  ctx.aiReplyThinking = () => thinkCaps;
  await reply({ ask: '报价' });
  assert.strictEqual(sentOpts, null, '业务员没选过：不带 thinking，来财用公司的等级');
  assert.strictEqual(handlers['dock:get']().aiPrefs.thinking, '', '没选过是空');
  assert.deepStrictEqual(handlers['dock:get']().aiThinking, thinkCaps, '工作台拿到公司等级和每个模型能用的等级');
  ons['ai:prefs']({ thinking: 'high' });
  assert.strictEqual(handlers['dock:get']().aiPrefs.thinking, 'high', '选的等级记在本机');
  await reply({ ask: '报价' });
  assert.deepStrictEqual(sentOpts, { thinking: 'high' }, '选了高：带 thinking: high');
  // 快捷起草的话题、回复长度「简洁」和思考等级一起用：话题、简洁进 replyCtx，思考等级在外层
  ons['ai:prefs']({ len: 'short' });
  await reply({ ask: '起草跟进', topic: 'follow' });
  assert.deepStrictEqual([sentOpts, sent.topic, sent.ask], [{ thinking: 'high' }, 'follow', `起草跟进\n${SHORT_ASK}`]);
  ons['ai:prefs']({ len: 'normal' });
  assert.strictEqual(handlers['dock:get']().aiPrefs.thinking, 'high', '改回复长度不动思考等级');
  ons['ai:prefs']({ thinking: 'off' });
  await reply({ ask: '报价' });
  assert.deepStrictEqual(sentOpts, { thinking: 'low' }, '当前模型关不了思考：带往上最近的低');
  ons['ai:prefs']({ model: 'gemini:gemini-3.8-flash' });
  await reply({ ask: '报价' });
  assert.deepStrictEqual(sentOpts, { model: 'gemini:gemini-3.8-flash', thinking: 'off' }, '菜单里选的模型能关：按它自己的等级带 off');
  await reply({ ask: '报价', model: 'deepseek:deepseek-chat' });
  assert.deepStrictEqual(sentOpts, { model: 'deepseek:deepseek-chat' }, '不能思考的模型不带 thinking');
  ctx.aiReplyThinking = () => null;
  await reply({ ask: '报价', model: 'gemini:gemini-3.8-flash' });
  assert.deepStrictEqual(sentOpts, { model: 'gemini:gemini-3.8-flash' }, '来财没给等级（老服务端）：不带 thinking');
  assert.strictEqual(handlers['dock:get']().aiThinking, null);
  delete ctx.aiReplyThinking;
  await reply({ ask: '报价', model: 'gemini:gemini-3.8-flash' });
  assert.deepStrictEqual(sentOpts, { model: 'gemini:gemini-3.8-flash' }, '主进程没有 aiReplyThinking 也不出错');
  ons['ai:prefs']({ thinking: '', model: 'auto' });
  // 发给来财的 JSON：thinking 在最外层，和 model 并排；没选不带
  const { replyBody } = require('../src/reply-ai');
  assert.deepStrictEqual(Object.keys(replyBody({ ask: 'x' }, 'gemini:gemini-3.8-flash', 'low')), ['v', 'purpose', 'temperature', 'max_tokens', 'replyCtx', 'model', 'thinking']);
  assert.strictEqual(replyBody({ ask: 'x' }, 'auto', 'off').thinking, 'off');
  assert.strictEqual('thinking' in replyBody({ ask: 'x' }, 'auto'), false);
  assert.strictEqual('thinking' in replyBody({ ask: 'x' }, 'auto', 'max'), false);
  // translate.js：reply 把 opts.thinking 放进请求，cloudStatus 把 reply_thinking 等交给 cloud-caps 清理
  const { Translator } = require('../src/translate');
  let cloudBody = null;
  const fakeTr = { cloud: () => ({ server: 'https://team.example', token: 't' }), callCloud: async (_route, body) => { cloudBody = body; return { ok: true, json: { ok: true, text: '{}' } }; } };
  await Translator.prototype.reply.call(fakeTr, { ask: 'x' }, null, { model: 'gemini:gemini-3.8-flash', thinking: 'high' });
  assert.deepStrictEqual([cloudBody.model, cloudBody.thinking], ['gemini:gemini-3.8-flash', 'high']);
  await Translator.prototype.reply.call(fakeTr, { ask: 'x' }, null);
  assert.strictEqual('thinking' in cloudBody, false);
  const stTr = { callCloud: async () => ({ ok: true, json: { ok: true, ready: true, reply: true, reply_thinking: 'medium', reply_thinking_levels: ['low', 'medium', 'high'], reply_thinking_levels_by_model: { 'deepseek:deepseek-chat': [] } } }) };
  const stR = await Translator.prototype.cloudStatus.call(stTr);
  const stCaps = C.capsAfterPoll(C.NO_CAPS, key, stR, now);
  assert.deepStrictEqual([stCaps.thinking, stCaps.thinkingLevels, stCaps.thinkingByModel], ['medium', ['low', 'medium', 'high'], { 'deepseek:deepseek-chat': [] }], 'ai/status 的 reply_thinking 字段一路进到 caps');

  const aiCtx = () => handlers['dock:get']().aiCtx;
  const sig0 = aiCtx().incomingSig;
  assert.deepStrictEqual(aiCtx().last, [], '我最后说的：last 为空');
  assert(typeof sig0 === 'string' && sig0.length > 0, '历史里有客户消息时带出 incomingSig');
  const more = [40, 42, 44, 46].map((i) => ({ id: `false_${CHAT}_M${i}`, out: false, text: `q${i}\nmore` }));
  fc.ingest('a1', { title: 'Lukas Becker', msgs: [...page.slice(20), ...more] }, { auto: false, dailyCap: 500 });
  const ctxAfter = aiCtx();
  assert.deepStrictEqual(ctxAfter.last, ['q42 more', 'q44 more', 'q46 more']);
  assert(ctxAfter.incomingSig && ctxAfter.incomingSig !== sig0, '客户发新消息后 incomingSig 必须变化');

  // ---- 3) tr:reply + customer-ipc.matchedOf 端到端集成（单客/手动关联/群聊/多客歧义/未识别/切聊/换成员/隐私隔离）----
  const { setupCustomerIpc } = require('../src/crm/customer-ipc');
  const { fakeCustomers } = require('./fixtures/fake-customers');
  const fake = fakeCustomers();
  const crmHandlers = {};
  let crmReady = true;
  let crmKey = 'https://cloud.example|tokA';
  const crmCtx = {
    activeId: 'a1',
    locked: false,
    shellView: { webContents: { isDestroyed: () => false, send() {} } },
    translator: { callCloud: async (route, body) => fake.call(route, body) },
    crmReady: () => crmReady,
    crmKey: () => (crmReady ? crmKey : ''),
    crmServer: () => (crmReady ? 'https://cloud.example' : ''),
    customerStore: { list: () => [] },
    panelShown: () => true,
    handleShell: (ch, fn) => { crmHandlers[ch] = fn; },
  };
  const crmIpc = setupCustomerIpc(crmCtx, { wait: async () => {}, debounceMs: 0 });
  const flushCrm = async () => { await new Promise((res) => setTimeout(res, 10)); await crmIpc.settle(); await new Promise((res) => setImmediate(res)); };
  ctx.crmMatched = (accId, hint) => crmIpc.matchedOf(accId, hint);

  // 3a) 单聊单客命中：注入白名单字段并与本地 c.note 去重合并，绝不泄露 phone/email/payment_email/address，且不触发额外 lookup
  crmIpc.onPeer('a1', { chat: CHAT, title: 'Lukas Becker', digits: '', why: '' });
  await flushCrm();
  const lookupsAfterHit = fake.calls.filter((x) => x.route === 'lookup').length;
  fc.ingest('a1', { title: 'Lukas Becker', chat: CHAT, group: false, msgs: page.slice(20) }, { auto: false, dailyCap: 500 });
  const deChatKey = fc.viewOf('a1').chatKey;
  await handlers['tr:reply']({ accountId: 'a1', chatKey: deChatKey, target: '德语', ask: '报价' });
  assert.strictEqual(fake.calls.filter((x) => x.route === 'lookup').length, lookupsAfterHit, 'tr:reply 同步读取缓存，绝不发额外网络请求');
  assert(sent.customer.includes('客户：Salon Schneider'), `应注入 CRM 客户名：${sent.customer}`);
  assert(sent.customer.includes('联系人：Lena Schneider'), `应注入联系人：${sent.customer}`);
  assert(sent.customer.includes('国家：德国') && sent.customer.includes('等级：A级钻石客户') && sent.customer.includes('阶段：报价中'), `应注入等级与阶段：${sent.customer}`);
  assert(sent.customer.includes('常用付款方式：PayPal') && sent.customer.includes('标签：EU、VIP'), `应注入付款方式与标签：${sent.customer}`);
  assert(sent.customer.includes('Only call after 10:00.') && sent.customer.includes('Likes mink lashes.') && sent.customer.includes('Berlin salon VIP'), `应合并常驻备注与本地备注：${sent.customer}`);
  const rawCrmSent = JSON.stringify(sent);
  for (const secret of ['4915112345678', '151 12345678', 'lena@salon-schneider.example', 'pay@salon-schneider.example', 'Hauptstr. 5']) {
    assert(!rawCrmSent.includes(secret), `tr:reply 严禁泄露敏感字段 ${secret}：${rawCrmSent}`);
  }

  // 3b) 切换对话但 peer-clock 尚未同步：floatCore 已切到陌生对话，tr:reply 绝不把上一个客户的 CRM 资料串客注入
  const UK_CHAT = '447700900999@c.us';
  const ukMsgs = [m(0, UK_CHAT), m(1, UK_CHAT), m(2, UK_CHAT)];
  fc.ingest('a1', { title: '+44 7700 900999', chat: UK_CHAT, group: false, msgs: ukMsgs }, { auto: false, dailyCap: 500 });
  const ukChatKey = fc.viewOf('a1').chatKey;
  await handlers['tr:reply']({ accountId: 'a1', chatKey: ukChatKey, target: '英语', ask: '报价' });
  assert.strictEqual('customer' in sent, false, '切聊窗口期且无本地备注时不注入旧客户、也不拿标题/号码顶替');

  // 3c) 多客歧义（FR）：不注入 CRM
  const FR_CHAT = '33612345678@c.us';
  crmIpc.onPeer('a1', { chat: FR_CHAT, title: 'Claire', digits: '', why: '' });
  await flushCrm();
  fc.ingest('a1', { title: 'Claire', chat: FR_CHAT, group: false, msgs: [m(0, FR_CHAT), m(2, FR_CHAT)] }, { auto: false, dailyCap: 500 });
  await handlers['tr:reply']({ accountId: 'a1', chatKey: fc.viewOf('a1').chatKey, target: '法语', ask: '报价' });
  assert.strictEqual('customer' in sent, false, '多客歧义时不注入 CRM');

  // 3d) 无号码单聊手动关联（manualBinds）：正确注入
  const LID_CHAT = '98765432101234@lid';
  crmIpc.onPeer('a1', { chat: LID_CHAT, title: 'Oliver Brown', digits: '', why: '' });
  await flushCrm();
  const bindRes = await crmHandlers['crm:bind']({ customerId: 'c-1', accountId: 'a1', chatKey: crmIpc.stateFor('a1').chatKey });
  assert.strictEqual(bindRes.ok, true);
  fc.ingest('a1', { title: 'Oliver Brown', chat: LID_CHAT, group: false, msgs: [m(0, LID_CHAT), m(2, LID_CHAT)] }, { auto: false, dailyCap: 500 });
  await handlers['tr:reply']({ accountId: 'a1', chatKey: fc.viewOf('a1').chatKey, target: '英语', ask: '报价' });
  assert(sent.customer && sent.customer.includes('客户：Salon Schneider'), `单聊 manualBinds 应注入：${sent.customer}`);

  // 3e) 群聊（即便手动关联了客户）：绝不注入 CRM
  const GRP_CHAT = '120363012345678901@g.us';
  crmIpc.onPeer('a1', { chat: GRP_CHAT, title: 'Team DACH', digits: '', why: '' });
  await flushCrm();
  const grpBind = await crmHandlers['crm:bind']({ customerId: 'c-1', accountId: 'a1', chatKey: crmIpc.stateFor('a1').chatKey });
  assert.strictEqual(grpBind.ok, true);
  fc.ingest('a1', { title: 'Team DACH', chat: GRP_CHAT, group: true, msgs: [m(0, GRP_CHAT), m(2, GRP_CHAT)] }, { auto: false, dailyCap: 500 });
  await handlers['tr:reply']({ accountId: 'a1', chatKey: fc.viewOf('a1').chatKey, target: '德语', ask: '报价' });
  assert.strictEqual('customer' in sent, false, '群聊即使已手动关联也不注入 CRM');

  // 3f) 切换成员（crmKey 变化）后：立即失效不串客，仅保留本地备注
  crmIpc.onPeer('a1', { chat: CHAT, title: 'Lukas Becker', digits: '', why: '' });
  await flushCrm();
  fc.ingest('a1', { title: 'Lukas Becker', chat: CHAT, group: false, msgs: page.slice(20) }, { auto: false, dailyCap: 500 });
  crmKey = 'https://cloud.example|tokB';
  await handlers['tr:reply']({ accountId: 'a1', chatKey: fc.viewOf('a1').chatKey, target: '德语', ask: '报价' });
  assert.strictEqual(sent.customer, 'Berlin salon VIP', '切换成员后不注入旧成员 CRM，仅保留本地 c.note');

  // 3g) R1 [Important] 回归：空对话（chatKey === ''）跨 await replyChat 切到另一空对话时绝不把客户 B 注入对话 A
  crmKey = 'https://cloud.example|tokA';
  crmIpc.onPeer('a1', { chat: CHAT, title: 'Lukas Becker', digits: '', why: '' });
  await flushCrm(); // 确保客户 B（Salon Schneider）在缓存中
  crmIpc.onPeer('a1', { chat: UK_CHAT, title: 'Empty Stranger', digits: '', why: '' });
  await flushCrm();
  fc.ingest('a1', { title: 'Empty Stranger', chat: UK_CHAT, group: false, msgs: [] }, { auto: false, dailyCap: 500 });
  assert.strictEqual(fc.viewOf('a1').chatKey, '', '空对话 A 的 chatKey 为空字符串');
  ons['ai:prefs']({ msgs: 40 });
  let releaseEmpty;
  readPage = () => new Promise((res) => { releaseEmpty = () => res({ ok: false, why: 'empty' }); });
  sent = null;
  const emptyReplyPromise = handlers['tr:reply']({ accountId: 'a1', chatKey: '', target: '英语', ask: '帮我打个招呼' });
  await new Promise((res) => setTimeout(res, 20));
  // await replyChat 期间从空对话 A 切换到空对话 B（已命中 CRM 客户 Salon Schneider）
  crmIpc.onPeer('a1', { chat: CHAT, title: 'Lukas Becker', digits: '', why: '' });
  await flushCrm();
  fc.ingest('a1', { title: 'Lukas Becker', chat: CHAT, group: false, msgs: [] }, { auto: false, dailyCap: 500 });
  assert.strictEqual(fc.viewOf('a1').chatKey, '', '空对话 B 的 chatKey 同样为空字符串');
  releaseEmpty();
  await emptyReplyPromise;
  assert.strictEqual('customer' in sent, false, '空对话 A 跨 await 切到空对话 B 时绝不注入客户 B 的 CRM 资料');
  readPage = async () => ({ ok: true, msgs: page });

  console.log('AI 回复 v2 主进程（服务器能力、tr:reply v2 协议、aiCtx）：通过');
})().catch((e) => { console.error(e); process.exitCode = 1; });
