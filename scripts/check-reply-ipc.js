// 「AI 回复」主进程这边的自检：
// 1) 服务器能做什么（cloud-caps.js）：问不到时留着上次的 reply / over、todo 当 false；问到了照回答（over 能清掉）；写回复碰到额度用完记下 over；
// 2) tr:reply（translate-ipc.js，假的 electron 和 ctx）：第一轮要点放进 <ask>、额度用完先拦住、选 40 条时另读一次页面（读到的是这个对话才用）、
//    以前几轮进 <talk>、回答问题回 { answer }、读的时候点了取消就不再调 AI、这个月额度用完才记 over（某家服务余额不足不记）。
// 用法：node scripts/check-reply-ipc.js（不连网络，不需要 Electron）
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
// 写回复时服务器说额度用完了：记下 over；已经记着就原样返回；换了团队登录不记
const q = C.capsOnQuota(caps, key);
assert.deepStrictEqual(q, { ...caps, over: true });
assert.strictEqual(C.capsOnQuota(q, key), q, '已经记着 over：不变');
assert.strictEqual(C.capsOnQuota(caps, 'other|tok'), caps, '换了团队登录：不记');
assert.strictEqual(C.capsOnQuota(caps, ''), caps);
// 问不到（断网、超时、{ error }）：留着 reply / over，todo 当 false，5 分钟后再问
for (const r of [null, { error: 'network' }]) {
  const f = C.capsAfterPoll(q, key, r, now + 1000);
  assert.deepStrictEqual(f, { at: now + 1000 - C.CAPS_MS + C.CAPS_RETRY_MS, key, todo: false, reply: true, over: true, customers: false }, JSON.stringify(r));
}
// 换了团队登录又问不到：全当 false
assert.deepStrictEqual(C.capsAfterPoll(q, 'other|tok', null, now), { at: now - C.CAPS_MS + C.CAPS_RETRY_MS, key: 'other|tok', todo: false, reply: false, over: false, customers: false });
// 客户卡（customers）：问到了照回答；问不到时同一个团队登录留着；换了团队登录不算
const cu = C.capsAfterPoll(C.NO_CAPS, key, { ...ok, customers: true }, now);
assert.strictEqual(cu.customers, true);
assert.strictEqual(C.capsCustomers(cu, key), true);
assert.strictEqual(C.capsCustomers(cu, 'other|tok'), false, '换了团队登录：不算');
assert.strictEqual(C.capsCustomers(cu, ''), false);
assert.strictEqual(C.capsCustomers(C.NO_CAPS, ''), false);
assert.strictEqual(C.capsAfterPoll(cu, key, null, now + 1000).customers, true, '断一下网：客户卡不消失');
assert.strictEqual(C.capsAfterPoll(cu, 'other|tok', null, now).customers, false);
assert.strictEqual(C.capsAfterPoll(cu, key, ok, now).customers, false, '来财说没有：关掉');
assert.strictEqual(C.capsSig(cu, key), 'true|false', '客户卡不影响 AI 回复页要不要重画');
// 问到了：照回答，管理员补了额度 over 就清掉；没准备好（ready 不是 true）不算能用
assert.strictEqual(C.capsAfterPoll(q, key, ok, now).over, false, '问到了：over 清掉');
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, overBudget: true }, now).over, true);
assert.strictEqual(C.capsAfterPoll(q, key, { ...ok, ready: false }, now).reply, false);
// 要不要推一次工作台：reply / over 变了才推
assert.strictEqual(C.capsSig(q, key), 'true|true');
assert.strictEqual(C.capsSig(q, 'other|tok'), 'false|false');

// ---- 2) tr:reply ----
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ipc-'));
// 退出时删临时目录（成功、失败都删）：译文存储是过一会儿才写盘的，在最后一条断言后面删会被它重新建出来
process.on('exit', () => fs.rmSync(ud, { recursive: true, force: true }));
const load = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { app: { getPath: () => ud }, session: { fromPartition: () => ({ setProxy: async () => {} }) }, shell: {}, ipcMain: { handle() {}, on() {} }, BrowserWindow: class {} };
  return load.call(this, req, ...rest);
};
const { setupTranslateIpc } = require('../src/translate-ipc');
Module._load = load;

const CHAT = '4915112345678@c.us';
// 消息编号全局唯一（别的对话的编号不一样）
const m = (i, chat = CHAT) => ({ id: `${i % 2 === 1}_${chat}_${chat === CHAT ? 'M' : 'O'}${i}`, out: i % 2 === 1, text: `m${i}` });
const page = Array.from({ length: 40 }, (_, i) => m(i)); // 页面上的 40 条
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
  customerStore: { list: () => [] },
  // 本机还存着话术也不给 AI（2026-12-04 去掉了话术页）
  replyStore: { list: () => [{ id: 'r1', title: 'MOQ', text: '100 trays', updatedAt: 1 }] },
  translator: { reply: async (messages) => { sent = messages; return '{"reply":"Hi Lukas","zh":"你好 Lukas"}'; }, publicConfig: () => ({}), setFloat() {}, cloud: () => null, raceSet: () => [] },
  modeStore: { list: () => [], get: () => null },
};
const api = setupTranslateIpc(ctx);
api.setupFloatCore();
const fc = api.floatCore;
// 翻译那边读到的最后 20 条（m20..m39）
fc.ingest('a1', { title: 'Lukas Becker', msgs: page.slice(20) }, { auto: false, dailyCap: 500 });
const chatKey = fc.viewOf('a1').chatKey;
const reply = (o) => handlers['tr:reply']({ accountId: 'a1', chatKey, target: '德语', ...o });
const chatLines = () => sent[1].content.split('</chat>')[0].split('\n').filter((l) => /^(我|客户)：/.test(l));

(async () => {
  // 第一轮：要点放在 <ask>，没有 <draft>、<talk>；默认 20 条，不另读页面
  let r = await reply({ ask: 'Preis 5 USD' });
  assert.deepStrictEqual(r, { reply: 'Hi Lukas', zh: '你好 Lukas' });
  assert(sent[1].content.includes('<ask>\nPreis 5 USD\n</ask>') && !sent[1].content.includes('<draft>') && !sent[1].content.includes('<talk>'));
  assert(!/phrases|话术|100 trays/.test(JSON.stringify(sent)), '话术不进提示词');
  assert.strictEqual(chatLines().length, 20);
  assert.strictEqual(reads.length, 0, '20 条：不另读');
  // 接着改：没写改的话不发
  assert.deepStrictEqual(await reply({ draft: 'Hi', ask: '' }), { error: '先写要怎么改', kind: 'input' });
  // 接着说：以前几轮进 <talk>（认不出的句子不收），选中的那一版进 <draft>
  r = await reply({ turns: [{ who: 'me', text: 'Preis 5 USD' }, { who: 'ai', kind: 'draft', reply: 'Hi Lukas', zh: '你好 Lukas' }, { who: 'x', text: 'bogus' }, 'junk'], draft: 'Hi Lukas', ask: 'kürzer' });
  assert(sent[1].content.includes('<draft>\nHi Lukas\n</draft>') && sent[1].content.includes('<ask>\nkürzer\n</ask>'), '接着说');
  assert(sent[1].content.includes('<talk>\n业务员：Preis 5 USD\nAI 回复草稿：Hi Lukas\n</talk>') && !sent[1].content.includes('bogus'), '以前几轮进 <talk>');
  // AI 回答问题
  const replyFn = ctx.translator.reply;
  ctx.translator.reply = async (messages) => { sent = messages; return '{"answer":"聊天里没提到起订量。"}'; };
  assert.deepStrictEqual(await reply({ ask: '客户问的起订量是多少？' }), { answer: '聊天里没提到起订量。' });
  ctx.translator.reply = replyFn;

  // 选 40 条：另读一次页面，40 条都进提示词
  ons['ai:prefs']({ msgs: 40 });
  r = await reply({ ask: 'x' });
  assert.strictEqual(reads.length, 1, '另读了一次');
  assert.strictEqual(chatLines().length, 40, '40 条');
  assert.strictEqual(chatLines()[0], '客户：m0');
  // 读到的是别的对话（没有上次的最后一条）：用已经读到的 20 条
  readPage = async () => ({ ok: true, msgs: Array.from({ length: 40 }, (_, i) => m(i, '33612345678@c.us')) });
  await reply({ ask: 'x' });
  assert.strictEqual(chatLines().length, 20, '别的对话：退回 20 条');
  assert(!sent[1].content.includes('客户：m0\n'));
  // 读不到：也退回
  readPage = async () => ({ ok: false, why: 'loading' });
  await reply({ ask: 'x' });
  assert.strictEqual(chatLines().length, 20);
  // 读的时候点了取消：不再调 AI
  let release;
  readPage = () => new Promise((res) => { release = () => res({ ok: true, msgs: page }); });
  sent = null;
  const pending = reply({ ask: 'x' });
  await new Promise((res) => setTimeout(res, 20));
  assert.strictEqual(await handlers['tr:reply']({ accountId: 'a1', chatKey, ask: 'x' }).then((x) => x.kind), 'busy', '同一时间只写一条');
  handlers['tr:reply:cancel']();
  release();
  assert.deepStrictEqual(await pending, { error: '已取消', kind: 'cancel' });
  assert.strictEqual(sent, null, '取消了：没调 AI');
  readPage = async () => ({ ok: true, msgs: page });

  // 这个月额度用完（budget）：记下 over；某家服务余额不足（no_balance）：不记，只把那句话交回去
  const { cloudError } = require('../src/translate');
  ctx.translator.reply = async () => { throw cloudError(402, { error: 'over_budget' }); };
  r = await reply({ ask: 'x' });
  assert.strictEqual(r.kind, 'quota');
  assert.strictEqual(quota, 1, '额度用完：记下');
  ctx.translator.reply = async () => { throw cloudError(402, { error: 'no_balance', provider: 'DeepSeek' }); };
  r = await reply({ ask: 'x' });
  assert.deepStrictEqual([r.kind, r.error], ['quota', 'DeepSeek余额不足，请找管理员']);
  assert.strictEqual(quota, 1, '余额不足：不记 over');
  // 已经记着额度用完：先拦住，不读页面、不调 AI
  over = true;
  reads = [];
  sent = null;
  ctx.translator.reply = async (messages) => { sent = messages; return '{"reply":"x"}'; };
  assert.deepStrictEqual(await reply({ ask: 'x' }), { error: '本月额度用完了，请找管理员', kind: 'quota' });
  assert.deepStrictEqual([reads.length, sent], [0, null]);
  over = false;
  // 对话变了：不写
  assert.strictEqual((await reply({ ask: 'x', chatKey: 'ffffffffffffffff' })).kind, 'input');
  // AI 回复页空着时列出的几句（floatState 的 aiCtx.last）：我最后说的（m39 是我发的）就是空的；
  // 客户接着说了几句：最多 3 句、从旧到新，和提示词的 <last> 同一个规则
  // floatState 要的翻译设置：给最少的几项
  Object.assign(ctx.translator, { load: () => ({ dailyCap: 500, accountLang: {}, accountAuto: {} }), chatLang: () => null,
    publicConfig: () => ({ providers: [{ id: 'cloud', name: 'Cloud', model: 'm' }], primaryId: 'cloud', langs: [] }) });
  const aiCtx = () => handlers['dock:get']().aiCtx;
  assert.deepStrictEqual(aiCtx().last, [], '我最后说的：没有');
  const more = [40, 42, 44, 46].map((i) => ({ id: `false_${CHAT}_M${i}`, out: false, text: `q${i}\nmore` }));
  fc.ingest('a1', { title: 'Lukas Becker', msgs: [...page.slice(20), ...more] }, { auto: false, dailyCap: 500 });
  assert.deepStrictEqual(aiCtx().last, ['q42 more', 'q44 more', 'q46 more'], JSON.stringify(aiCtx()));
  console.log('AI 回复主进程（服务器能力、tr:reply）：通过');
})().catch((e) => { console.error(e); process.exitCode = 1; });
