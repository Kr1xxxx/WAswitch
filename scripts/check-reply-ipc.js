// 「AI 回复」主进程自检（cloud-caps.js + translate-ipc.js tr:reply / aiCtx）：
// 覆盖 v: 2 结构化 replyCtx 透传、无客户真实姓名/手机号泄漏、老服务端 400/426 中文降级提示、
// 响应解析（纯 say / reply+zh / say+reply+zh / 旧 answer 兼容）、talk 带入 say 与 draft、
// 时间戳进入 chat、aiCtx.incomingSig 客户新消息指纹、选 40 条另读页面、取消与额度用完。
// 用法：node scripts/check-reply-ipc.js
const assert = require('assert');
const Module = require('module');
const path = require('path');
const os = require('os');
const fs = require('fs');
const C = require('../src/cloud-caps');

// ---- 1) cloud-caps ----
const now = 1_800_000_000_000;
const key = 'https://team.example|tok';
const ok = { todo: true, reply: true, ready: true, overBudget: false };
let caps = C.capsAfterPoll(C.NO_CAPS, key, ok, now);
assert.deepStrictEqual(caps, { at: now, key, todo: true, reply: true, over: false, customers: false });
const q = C.capsOnQuota(caps, key);
assert.deepStrictEqual(q, { ...caps, over: true });
assert.strictEqual(C.capsOnQuota(q, key), q);
assert.strictEqual(C.capsOnQuota(caps, 'other|tok'), caps);
assert.strictEqual(C.capsOnQuota(caps, ''), caps);
for (const r of [null, { error: 'network' }]) {
  const f = C.capsAfterPoll(q, key, r, now + 1000);
  assert.deepStrictEqual(f, { at: now + 1000 - C.CAPS_MS + C.CAPS_RETRY_MS, key, todo: false, reply: true, over: true, customers: false });
}
assert.deepStrictEqual(C.capsAfterPoll(q, 'other|tok', null, now), { at: now - C.CAPS_MS + C.CAPS_RETRY_MS, key: 'other|tok', todo: false, reply: false, over: false, customers: false });
const cu = C.capsAfterPoll(C.NO_CAPS, key, { ...ok, customers: true }, now);
assert.strictEqual(C.capsCustomers(cu, key), true);
assert.strictEqual(C.capsCustomers(cu, 'other|tok'), false);
assert.strictEqual(C.capsAfterPoll(cu, key, null, now + 1000).customers, true);
assert.strictEqual(C.capsAfterPoll(cu, key, ok, now).customers, false);
assert.strictEqual(C.capsSig(cu, key), 'true|false');
assert.strictEqual(C.capsAfterPoll(q, key, ok, now).over, false);
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, overBudget: true }, now).over, true);
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, ready: false }, now).reply, false);
assert.strictEqual(C.capsSig(q, key), 'true|true');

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
let over = false;
let quota = 0;
let reads = [];
let readPage = async () => ({ ok: true, msgs: page });
const view = { webContents: { isDestroyed: () => false, isLoading: () => false, send() {},
  executeJavaScriptInIsolatedWorld: async () => { reads.push(1); return readPage(); } } };
const ctx = {
  handleShell: (n, f) => { handlers[n] = f; }, onShell: (n, f) => { ons[n] = f; },
  findAcc: (id) => (id === 'a1' ? { id: 'a1' } : null), isLite: () => false, views: new Map([['a1', view]]), problems: new Set(),
  parkedCustomer: () => false, panelShown: () => false, liteChat: () => ({}),
  activeId: 'a1', aiReplyReady: () => true, aiReplyOver: () => over, aiReplyQuota: () => { quota += 1; },
  customerStore: { list: () => [{ name: 'Lukas Becker', phone: '+49 151 12345678', note: 'Berlin salon VIP', lang: '德语', accountId: 'a1' }] },
  replyStore: { list: () => [{ id: 'r1', title: 'MOQ', text: '100 trays', updatedAt: 1 }] },
  translator: { reply: async (replyCtx) => { sent = replyCtx; return '{"say":"已按你给的价格起草。","reply":"Hi Lukas","zh":"你好 Lukas"}'; }, publicConfig: () => ({}), setFloat() {}, cloud: () => null, raceSet: () => [] },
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

  // 纯 say（先问后答 / 拒答）与旧 answer 兼容映射为 say
  const replyFn = ctx.translator.reply;
  ctx.translator.reply = async (replyCtx) => { sent = replyCtx; return '{"say":"请先告诉我交期和起订量？"}'; };
  assert.deepStrictEqual(await reply({ ask: '帮我起草一条回复' }), { say: '请先告诉我交期和起订量？' });
  ctx.translator.reply = async (replyCtx) => { sent = replyCtx; return '{"answer":"聊天里没提到起订量。"}'; };
  assert.deepStrictEqual(await reply({ ask: '客户问的起订量是多少？' }), { say: '聊天里没提到起订量。' });
  ctx.translator.reply = replyFn;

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
  assert.deepStrictEqual(await reply({ ask: 'x' }), { error: '本月额度用完了，请找管理员', kind: 'quota' });
  assert.deepStrictEqual([reads.length, sent], [0, null]);
  over = false;
  assert.strictEqual((await reply({ ask: 'x', chatKey: 'ffffffffffffffff' })).kind, 'input');

  // aiCtx：包含 last（最多 3 句）以及 incomingSig（随客户新消息变化）
  Object.assign(ctx.translator, {
    load: () => ({ dailyCap: 500, accountLang: {}, accountAuto: {} }),
    chatLang: () => null,
    publicConfig: () => ({ providers: [{ id: 'cloud', name: 'Cloud', model: 'm' }], primaryId: 'cloud', langs: [] }),
  });
  const aiCtx = () => handlers['dock:get']().aiCtx;
  const sig0 = aiCtx().incomingSig;
  assert.deepStrictEqual(aiCtx().last, [], '我最后说的：last 为空');
  assert(typeof sig0 === 'string' && sig0.length > 0, '历史里有客户消息时带出 incomingSig');
  const more = [40, 42, 44, 46].map((i) => ({ id: `false_${CHAT}_M${i}`, out: false, text: `q${i}\nmore` }));
  fc.ingest('a1', { title: 'Lukas Becker', msgs: [...page.slice(20), ...more] }, { auto: false, dailyCap: 500 });
  const ctxAfter = aiCtx();
  assert.deepStrictEqual(ctxAfter.last, ['q42 more', 'q44 more', 'q46 more']);
  assert(ctxAfter.incomingSig && ctxAfter.incomingSig !== sig0, '客户发新消息后 incomingSig 必须变化');
  console.log('AI 回复 v2 主进程（服务器能力、tr:reply v2 协议、aiCtx）：通过');
})().catch((e) => { console.error(e); process.exitCode = 1; });
