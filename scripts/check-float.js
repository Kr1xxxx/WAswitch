// 悬浮翻译自检：自动翻译的取舍（只翻收到的、切对话只补最近 5 条、每分钟 20 条、每天上限、太长不自动翻）、
// 对外不出现 data-id、删号清缓存；再用 Electron 打开一个仿 WhatsApp 的页面，检查只读脚本读到的内容。
// 不连网络，不发真实请求。
const assert = require('assert');
const { FloatCore, inlineEntry, inlineClicks, fromLite, hashOf, msgHash, msgKey, chatOf, aiMsgs } = require('../src/floatcore');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 消息编号带上对话（真 WhatsApp 的消息编号各不相同；按消息编号认消息，不同对话不能撞号）
const msg = (n, out = false, chat = '111@c.us', text = `hola ${n}`) => ({ id: `${out}_${chat}_ID${chat.replace(/\W/g, '')}N${n}`, out, text });

async function core() {
  let now = Date.parse('2026-10-24T10:00:00Z');
  const sent = [];
  // 没有免费的路（slow 回 nofree）：更早的消息不在后台补翻
  const fc = new FloatCore({ now: () => now, translate: async (text, o = {}) => { if (o.slow) return { error: '没有免费的翻译服务', kind: 'nofree' }; sent.push(text); return { text: `译:${text}`, warn: [] }; } });
  // 第一次看到一个对话：12 条收到的，只自动翻最后 5 条
  const first = Array.from({ length: 12 }, (_, i) => msg(i));
  first.push(msg(99, true)); // 自己发的不翻
  fc.ingest('A', { title: 'Carlos', msgs: first }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['hola 7', 'hola 8', 'hola 9', 'hola 10', 'hola 11']);
  const v = fc.viewOf('A');
  assert.strictEqual(v.items.length, 12);
  assert(!JSON.stringify(v).includes('c.us'), '悬浮窗拿到的数据里不能有 data-id');
  assert.strictEqual(v.items[0].state, 'manual');
  // 记客户语言用的对话 hash：固定、不含号码
  assert.match(v.chatKey, /^[0-9a-f]{16}$/);
  assert.strictEqual(fc.viewOf('A').chatKey, v.chatKey);
  // 上下文：这条之前的几条（双方都有）；手动改的译文保留，纠错结果只当建议
  const ctxMsgs = [msg(1, false, '333@c.us'), msg(2, true, '333@c.us'), msg(3, false, '333@c.us')];
  fc.ingest('C', { title: 'c', msgs: ctxMsgs }, { auto: false, dailyCap: 500 });
  assert.deepStrictEqual(fc.contextOf('C', msgHash('C', ctxMsgs[2].id)).map((m) => m.out), [false, true]);
  assert.strictEqual(fc.contextOf('C').length, 3);
  // 没转文字的语音：「AI 回复」看到「[语音]」，翻译的上下文不要
  const vMsgs = [msg(1, false, '444@c.us'), { id: 'false_444@c.us_V2', out: false, text: '', voice: 7 }, msg(3, false, '444@c.us')];
  fc.ingest('D', { title: 'd', msgs: vMsgs }, { auto: false, dailyCap: 500 });
  assert.deepStrictEqual(fc.recentOf('D').map((m) => m.text), ['hola 1', '[语音]', 'hola 3']);
  assert.deepStrictEqual(fc.contextOf('D').map((m) => m.text), ['hola 1', 'hola 3']);
  assert.deepStrictEqual(fc.contextOf('D', msgHash('D', vMsgs[2].id)).map((m) => m.text), ['hola 1']);
  assert.deepStrictEqual(fc.contextOf('D', msgHash('D', vMsgs[1].id)), [], '语音本身翻译时不带上下文（和以前一样）');
  // 「AI 回复」另读的 40 条是不是现在这个对话：上次读到的最后一条在里面才算
  assert.strictEqual(fc.sameChat('D', vMsgs), true, '同一个对话');
  assert.strictEqual(fc.sameChat('D', [msg(7, false, '444@c.us'), ...vMsgs.slice(0, 2)]), false, '没有上次的最后一条');
  assert.strictEqual(fc.sameChat('D', ctxMsgs), false, '别的对话');
  assert.strictEqual(fc.sameChat('Z', vMsgs), false, '这个号还没读过');
  assert.strictEqual(fc.sameChat('D', null), false);
  // 读到的消息 -> AI 回复看的聊天：语音记成「[语音]」，空的不要，不带 data-id
  assert.deepStrictEqual(aiMsgs([...vMsgs, { id: 'false_444@c.us_E', out: true, text: '  ' }, null, msg(4, true, '444@c.us')]),
    [{ out: false, text: 'hola 1' }, { out: false, text: '[语音]' }, { out: false, text: 'hola 3' }, { out: true, text: 'hola 4' }]);
  assert.deepStrictEqual(aiMsgs(undefined), []);
  const hc = msgHash('C', ctxMsgs[2].id);
  assert(fc.edit('C', hc, '我改的'));
  assert(fc.manual('C', hc, true));
  await sleep(20);
  const ci = fc.viewOf('C').items.find((x) => x.h === hc);
  assert.strictEqual(ci.tr, '我改的');
  assert.strictEqual(ci.suggest, '译:hola 3');
  assert(fc.suggestion('C', hc, true));
  assert.strictEqual(fc.viewOf('C').items.find((x) => x.h === hc).tr, '译:hola 3');
  // 消息时间（页面上写的几点几分）
  fc.ingest('T', { title: 'x', msgs: [{ ...msg(1, false, '222@c.us'), t: { h: 9, mi: 5 } }] }, { auto: false, dailyCap: 500 });
  assert.strictEqual(fc.viewOf('T').items[0].t, '09:05');
  // 同一个对话来了新消息：自动翻
  fc.ingest('A', { title: 'Carlos', msgs: [...first.slice(1), msg(12)] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.strictEqual(sent[sent.length - 1], 'hola 12');
  // 手动翻一条旧的
  assert(fc.manual('A', msgHash('A', first[0].id)));
  await sleep(20);
  assert.strictEqual(sent[sent.length - 1], 'hola 0');
  // 每分钟最多 20 条（已经自动翻了 6 条）：一下来 30 条新消息，只再翻 14 条
  sent.length = 0;
  const burst = Array.from({ length: 20 }, (_, i) => msg(100 + i));
  fc.ingest('A', { title: 'Carlos', msgs: burst }, { auto: true, dailyCap: 500 });
  await sleep(50);
  // 换了对话编号相同（同一个对话），20 条全新：只翻 14 条
  assert.strictEqual(sent.length, 14, `minute cap: ${sent.length}`);
  assert.strictEqual(fc.viewOf('A').paused, 'minute');
  // 过一分钟，每天上限设成 25：今天已经 20 条，只能再翻 5 条
  now += 61000;
  sent.length = 0;
  const more = Array.from({ length: 10 }, (_, i) => msg(200 + i));
  fc.ingest('A', { title: 'Carlos', msgs: more }, { auto: true, dailyCap: 25 });
  await sleep(50);
  assert.strictEqual(sent.length, 5);
  assert.strictEqual(fc.viewOf('A').paused, 'day');
  // 太长的不自动翻
  now += 24 * 3600 * 1000;
  sent.length = 0;
  fc.ingest('A', { title: 'Carlos', msgs: [msg(300, false, '111@c.us', 'x'.repeat(1500))] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(fc.viewOf('A').items[0].note, 'long');
  // 自动关着：什么都不翻
  fc.ingest('B', { title: 'X', msgs: [msg(1, false, '222@c.us')] }, { auto: false, dailyCap: 500 });
  await sleep(20);
  assert.strictEqual(sent.length, 0);
  // 打开自动后补翻
  fc.backfill('B', { dailyCap: 500 });
  await sleep(20);
  assert.strictEqual(sent.length, 1);
  // 群消息：发给大模型的只有文字
  sent.length = 0;
  fc.ingest('B', { title: 'X', msgs: [msg(1, false, '222@c.us'), { id: 'false_333@g.us_ID5_444@c.us', out: false, text: 'hello group' }] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['hello group']);
  // 删号清缓存
  fc.forget('A');
  assert.strictEqual(fc.viewOf('A').items.length, 0);
  console.log('悬浮翻译逻辑自检通过');
  await keyRetry();
  await scrolledHistory();
  await persisted();
  await noWordsGist();
  await sendNoJump();
  scrollNoBottom();
  await reopenKeepsAll();
  await oldRecordsGetOriginals();
  await catchUpOlder();
  await parallelAuto();
  await lidSwitch();
  await titleChange();
  readFailedSwitch();
  await slowLanes();
  await translateVia();
  await sameMessageOtherText();
  await textDrift();
  await autoRetry();
  await queuedWait();
  await longFolded();
}

// 长消息：WhatsApp 折起来时页面上只有前一段加「…」，点「阅读更多」后同一条消息变成全文。
// 译文要换成全文的（全文超过 1000 字也自动翻）；来回折起、展开不再发请求；翻的过程中展开，那次结果不要；
// 客户改了消息跟着重翻；只差格式的照用；手动改过的不盖；每条最多自动重翻 5 次；往上翻看到的也一样（shen 2026-11-17）
async function longFolded() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-long-'));
  const sent = [];
  let delay = 0;
  let clock = Date.parse('2026-11-17T09:00:00Z');
  const make = () => {
    const store = new TrStore(dir);
    return { store, fc: new FloatCore({ store, now: () => clock, log: () => {}, translate: async (text) => { sent.push(text); if (delay) await sleep(delay); return { text: `译(${text.length}字)${text.slice(-6)}`, warn: [] }; } }) };
  };
  const idle = async (fc) => { for (let i = 0; i < 300 && (fc.running || fc.queue.length); i += 1) await sleep(5); };
  const opts = { auto: true, dailyCap: 500 };
  const LINES = ['Hello, I am interested in your mink lash strips for my salon in Lyon.', 'Could you send me the price list for 3D and 5D styles, with lengths from 12 mm to 25 mm?',
    'We would start with 200 pairs per month and grow to 500 pairs if the quality is good.', 'Please tell me the lead time for custom boxes with our logo, in purple, black and white.',
    'Do you ship to France by DHL, and who pays the import tax?', 'We also need lash glue, tweezers and a few display trays for the counter.'];
  let full = '';
  for (let i = 0; full.length < 1300; i += 1) full += `${LINES[i % LINES.length]} `;
  full = `${full}Thank you, I look forward to your reply.`;
  const cut = `${full.slice(0, 768).trimEnd()}…`; // 折起来时页面上的文字
  const chat = '33612345678@c.us';
  const m = (n, text) => ({ id: `false_${chat}_3EB0LONG${n}`, out: false, text });
  const read = (fc, text, n = 1, o = opts) => fc.ingest('L', { title: 'Camille', bottom: true, msgs: [m(0, 'Bonjour'), m(n, text)] }, o);
  const it = (fc, n = 1) => fc.viewOf('L').items.find((x) => x.h === msgHash('L', m(n, '').id));
  const trFull = `译(${full.length}字)${full.slice(-6)}`;
  let { store, fc } = make();
  read(fc, cut);
  await idle(fc);
  assert.deepStrictEqual(sent, ['Bonjour', cut], '折起来时照常自动翻那一段');
  // 点「阅读更多」：同一条消息变成全文（超过 1000 字），马上按全文重翻
  sent.length = 0;
  assert.strictEqual(read(fc, full), true, '文字变了要刷新');
  assert(['queued', 'running'].includes(it(fc).state), it(fc).state);
  await idle(fc);
  assert.deepStrictEqual(sent, [full], '展开后按全文重翻一次');
  assert.strictEqual(it(fc).tr, trFull, '译文换成全文的');
  // 再读几次、WhatsApp 又折回去、再展开：都不发请求，译文和原文都留着全文的
  for (const t of [full, cut, full, cut, cut, full]) { read(fc, t); await idle(fc); }
  assert.deepStrictEqual(sent, [full], '来回折起、展开不重复请求');
  assert.strictEqual(it(fc).tr, trFull);
  assert.strictEqual(it(fc).text, full, '折回去时原文还是全文');
  // 重启：页面上又是折起来的，直接显示全文的译文；展开也不发请求
  store.flush();
  ({ store, fc } = make());
  sent.length = 0;
  read(fc, cut);
  await idle(fc);
  assert.deepStrictEqual(sent, [], '重启后不重翻');
  assert.strictEqual(it(fc).tr, trFull, '重启后折起来的也显示全文的译文');
  read(fc, full);
  await idle(fc);
  assert.deepStrictEqual(sent, [], '重启后展开不发请求');
  assert.strictEqual(it(fc).tr, trFull);
  // 再重启，这次折起来的文字有格式差别（不可见字符）：也认得，不把半截再翻一遍
  store.flush();
  ({ store, fc } = make());
  read(fc, cut.replace('salon', 'sa\u200blon'));
  await idle(fc);
  assert.deepStrictEqual(sent, [], '重启后折起来的文字有格式差别也不重翻');
  assert.strictEqual(it(fc).tr, trFull);
  // 翻的过程中展开：折起来那段的结果不要，按全文再翻；翻的时候气泡里显示「翻译中…」
  delay = 30;
  sent.length = 0;
  const cut2 = cut.replace('Lyon', 'Nice');
  const full2 = full.replace('Lyon', 'Nice');
  read(fc, cut2, 2);
  await sleep(5);
  assert.strictEqual(it(fc, 2).state, 'running');
  read(fc, full2, 2);
  assert.strictEqual(inlineEntry(it(fc, 2)).k, 'busy');
  await idle(fc);
  await sleep(40);
  await idle(fc);
  assert.deepStrictEqual(sent, [cut2, full2], '翻的过程中展开：按全文再翻一次');
  assert.strictEqual(it(fc, 2).tr, trFull, '留下的是全文的译文');
  assert.strictEqual(it(fc, 2).state, 'done');
  delay = 0;
  // 客户改了消息：跟着重翻；改回去按存的译文，不发请求
  sent.length = 0;
  read(fc, 'I will pay on Friday', 3);
  await idle(fc);
  read(fc, 'I will pay on Monday', 3);
  await idle(fc);
  assert.deepStrictEqual(sent, ['I will pay on Friday', 'I will pay on Monday'], '客户改了消息跟着重翻');
  assert.strictEqual(it(fc, 3).tr, '译(20字)Monday');
  read(fc, 'I will pay on Friday', 3);
  await idle(fc);
  assert.strictEqual(sent.length, 2, '改回去的用存着的译文');
  assert.strictEqual(it(fc, 3).tr, '译(20字)Friday');
  // 用户点了「纠错」还没轮到（前面有一条在翻）时文字变了：排着的那次拿掉，按新文字翻一次（自动关着也翻，是用户点的）
  delay = 30;
  read(fc, 'Please wait a moment', 7, { auto: true, dailyCap: 500 });
  await sleep(5);
  assert(fc.manual('L', msgHash('L', m(3, '').id), true));
  read(fc, 'I will pay on Tuesday', 3, { auto: false, dailyCap: 500 });
  await idle(fc);
  await sleep(40);
  await idle(fc);
  delay = 0;
  assert.deepStrictEqual(sent.slice(2), ['Please wait a moment', 'I will pay on Tuesday'], '排着的纠错拿掉，按新文字翻一次');
  assert.strictEqual(it(fc, 3).tr, '译(21字)uesday');
  read(fc, 'I will pay on Friday', 3);
  await idle(fc);
  sent.splice(2);
  // 只差格式（弯引号、空格）：照用，不重翻
  read(fc, 'I will pay on Friday ', 3);
  read(fc, 'I will pay on Friday!', 3);
  await idle(fc);
  assert.strictEqual(sent.length, 2, '只差格式不重翻');
  // 手动改过的译文：文字变了也不盖掉，不发请求
  assert(fc.edit('L', it(fc, 3).h, '周五付款（我改的）'));
  read(fc, 'I will pay on Saturday', 3);
  await idle(fc);
  assert.strictEqual(sent.length, 2, '手动改过的不自动重翻');
  assert.strictEqual(it(fc, 3).tr, '周五付款（我改的）');
  assert.strictEqual(it(fc, 3).text, 'I will pay on Saturday', '原文换成新的');
  // 页面抽风，一直读到不一样的文字：每条最多自动重翻 5 次，之后留「翻译」按钮
  sent.length = 0;
  read(fc, 'Order 0 please', 4);
  await idle(fc);
  for (let k = 1; k <= 8; k += 1) { clock += 61000; read(fc, `Order ${k} please`, 4); await idle(fc); }
  assert.strictEqual(sent.length, 6, `最多自动重翻 5 次（发了 ${sent.length} 次）`);
  assert.strictEqual(it(fc, 4).state, 'manual');
  assert.strictEqual(it(fc, 4).text, 'Order 8 please');
  // 自动翻译关着：文字变了退回「翻译」按钮，不发请求
  sent.length = 0;
  read(fc, 'Can you send samples?', 5);
  await idle(fc);
  read(fc, 'Can you send samples to Paris?', 5, { auto: false, dailyCap: 500 });
  await idle(fc);
  assert.deepStrictEqual(sent, ['Can you send samples?']);
  assert.strictEqual(it(fc, 5).state, 'manual');
  assert.strictEqual(it(fc, 5).tr, '');
  // 超过 4000 字：不自动翻，显示「太长」
  read(fc, 'Short one', 6);
  await idle(fc);
  sent.length = 0;
  read(fc, 'x '.repeat(2100), 6);
  await idle(fc);
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(it(fc, 6).note, 'long');
  // 往上翻看到的旧消息（history）：点开「阅读更多」一样按全文重翻，来回折起不再请求
  sent.length = 0;
  const cut3 = cut.replace('Lyon', 'Metz');
  const full3 = full.replace('Lyon', 'Metz');
  const old = { id: `false_${chat}_3EB0LONGOLD`, out: false, text: cut3 };
  const hOld = msgHash('L', old.id);
  assert(fc.history('L', [old]).get(hOld).state === 'manual');
  assert(fc.manual('L', hOld));
  await idle(fc);
  fc.history('L', [{ ...old, text: full3 }]);
  await idle(fc);
  for (const t of [cut3, full3, cut3]) { fc.history('L', [{ ...old, text: t }]); await idle(fc); }
  assert.deepStrictEqual(sent, [cut3, full3], '往上翻看到的：展开后按全文重翻一次');
  assert.strictEqual(fc.history('L', [old]).get(hOld).tr, trFull);
  store.flush();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('长消息展开后重翻自检通过');
}

// 发给来财的 purpose 和 queued_ms（只做统计）：语音转出来的文字标 voice；新消息自动翻译时带上从排队到发出等了多久
// （语音从转文字之前算起）。打开对话、重启、打开自动翻译时补翻的（最后 5 条）和用户点的、纠错、后台补翻、重翻的不带。
// 假时钟只在这里走，等了多久正好算得出来
async function queuedWait() {
  const chat = '4930123456@c.us';
  const m = (n, text = `Guten Tag ${n}`) => ({ id: `false_${chat}_3QW${n}`, out: false, text });
  const voiceMsg = (n) => ({ id: `false_${chat}_3QV${n}`, out: false, text: '', voice: 0, raw: `3QV${n}` });
  const opts = { auto: true, dailyCap: 500 };
  const own = { id: `true_${chat}_3QO1`, out: true, text: 'Hallo!' }; // 先打开对话（只有自己发的一条），之后来的才是新消息
  const open = (fc, acc, title) => fc.ingest(acc, { title, bottom: true, msgs: [own] }, opts);
  const settle = async (fc, ms = 1500) => { const end = Date.now() + ms; while (Date.now() < end && (fc.running || fc.queue.length || fc.vrunning || fc.vq.length || fc.waits.length)) await sleep(5); };
  const mk = (plan = () => null, extra = {}) => {
    let clock = Date.parse('2026-11-13T09:00:00Z');
    const calls = [];
    const fc = new FloatCore({
      now: () => clock, parallel: () => 1, retryMs: [20],
      transcribe: async (acc, src) => { clock += 5000; return { text: `Sprachnachricht ${src.dataId}`, seconds: 4 }; }, // 转文字花了 5 秒
      translate: async (text, o = {}) => {
        clock += 1234; // 发请求前又过了 1.234 秒
        calls.push({ text, fix: !!o.fix, slow: !!o.slow, voice: o.voice, queued: typeof o.queuedMs === 'function' ? o.queuedMs() : undefined });
        return plan(text, calls.length - 1) || { text: `译:${text}`, warn: [] };
      },
      ...extra,
    });
    return { fc, calls };
  };
  // 文字消息自动翻：purpose 照旧，等了 1234 毫秒
  {
    const { fc, calls } = mk();
    open(fc, 'Q', 'Jonas');
    fc.ingest('Q', { title: 'Jonas', bottom: true, msgs: [own, m(1)] }, opts);
    await settle(fc);
    assert.deepStrictEqual(calls, [{ text: 'Guten Tag 1', fix: false, slow: false, voice: false, queued: 1234 }]);
    // 两条一起来、一次只翻一条：第二条等的包括第一条在翻的时间
    fc.ingest('Q', { title: 'Jonas', bottom: true, msgs: [own, m(1), m(2), m(3)] }, opts);
    await settle(fc);
    assert.deepStrictEqual(calls.slice(1).map((c) => [c.text, c.queued]), [['Guten Tag 2', 1234], ['Guten Tag 3', 2468]]);
    // 用户点「翻译」、点「纠错」：不带
    assert(fc.manual('Q', msgHash('Q', m(1).id)));
    await settle(fc);
    assert(fc.manual('Q', msgHash('Q', m(2).id), true));
    await settle(fc);
    assert.deepStrictEqual(calls.slice(3).map((c) => [c.fix, c.queued]), [[false, undefined], [true, undefined]]);
  }
  // 语音自动转、自动翻：voice，等的时间包括转文字的 5 秒；对语音纠错：fix 照样带着 voice（来财那边记成 fix），不带等了多久
  {
    const { fc, calls } = mk();
    open(fc, 'V', 'Lena');
    fc.ingest('V', { title: 'Lena', bottom: true, msgs: [own, voiceMsg(1)] }, opts);
    await settle(fc);
    assert.deepStrictEqual(calls, [{ text: 'Sprachnachricht 3QV1', fix: false, slow: false, voice: true, queued: 6234 }]);
    assert(fc.manual('V', msgHash('V', voiceMsg(1).id), true));
    await settle(fc);
    assert.deepStrictEqual(calls[1], { text: 'Sprachnachricht 3QV1', fix: true, slow: false, voice: true, queued: undefined });
  }
  // 打开对话时补翻的：最后 5 条自动翻、更早的交给后台，都不带（不是刚来的，算进去会把平均等待拉低）；之后新来的照样带
  {
    const { fc, calls } = mk();
    const old = Array.from({ length: 7 }, (_, i) => m(i));
    fc.ingest('B', { title: 'Paul', bottom: true, msgs: old }, opts);
    await settle(fc);
    assert.strictEqual(calls.filter((c) => !c.slow).length, 5);
    assert.deepStrictEqual(calls.map((c) => c.queued), Array(7).fill(undefined), '最后 5 条和后台补翻都不带');
    fc.ingest('B', { title: 'Paul', bottom: true, msgs: [...old, m(7)] }, opts);
    await settle(fc);
    assert.deepStrictEqual([calls[7].text, calls[7].queued], ['Guten Tag 7', 1234], '看着对话时新来的带');
  }
  // 打开自动翻译（backfill）时补的：不带
  {
    const { fc, calls } = mk();
    fc.ingest('F', { title: 'Lea', bottom: true, msgs: [m(1), m(2)] }, { auto: false, dailyCap: 500 });
    fc.backfill('F', { dailyCap: 500 });
    await settle(fc);
    assert.deepStrictEqual(calls.map((c) => [c.text, c.queued]), [['Guten Tag 1', undefined], ['Guten Tag 2', undefined]]);
  }
  // 没登录团队失败、登录后（retryKeyErrors）重新排上：重发那次不带
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '先登录团队才能翻译', kind: 'auth' } : null));
    open(fc, 'K', 'Ben');
    fc.ingest('K', { title: 'Ben', bottom: true, msgs: [own, m(1)] }, opts);
    await settle(fc);
    assert.strictEqual(fc.viewOf('K').items[0].state, 'error');
    assert.deepStrictEqual(fc.retryKeyErrors({ dailyCap: 500 }), ['K']);
    await settle(fc);
    assert.deepStrictEqual(calls.map((c) => [c.slow, c.queued]), [[false, 1234], [false, undefined]]);
    assert.strictEqual(fc.viewOf('K').items[0].tr, '译:Guten Tag 1');
  }
  // 第一次失败、过一会儿自己重翻：重翻那次不带
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '来财那边出错了', kind: 'server' } : null));
    open(fc, 'R', 'Mia');
    fc.ingest('R', { title: 'Mia', bottom: true, msgs: [own, m(1)] }, opts);
    await settle(fc);
    assert.deepStrictEqual(calls.map((c) => [c.slow, c.queued]), [[false, 1234], [false, undefined]]);
  }
  // 用户自己在翻（busy）、等一下再发：起点不变，发出去那次带的是一共等了多久
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '让用户先翻', kind: 'busy' } : null));
    open(fc, 'U', 'Noah');
    fc.ingest('U', { title: 'Noah', bottom: true, msgs: [own, m(1)] }, opts);
    await settle(fc);
    assert.deepStrictEqual(calls.map((c) => c.queued), [1234, 2468]);
    assert.strictEqual(fc.viewOf('U').items[0].tr, '译:Guten Tag 1');
  }
  // 时钟往回拨了：FloatCore 照实给出负数，发请求时（translate.js 的 queuedWait）收成 0；只做统计，不影响翻译
  {
    const { fc, calls } = mk();
    fc.deps.translate = async (text, o = {}) => { calls.push(o.queuedMs()); return { text: '译', warn: [] }; };
    const back = fc.deps.now;
    let t = back();
    fc.deps.now = () => t;
    open(fc, 'N', 'Emil');
    fc.ingest('N', { title: 'Emil', bottom: true, msgs: [own, m(1)] }, opts);
    t -= 5000;
    await settle(fc);
    assert(calls.length === 1 && calls[0] <= 0, JSON.stringify(calls));
    const { queuedWait: wait } = require('../src/translate');
    assert.strictEqual(wait(() => calls[0]), 0);
  }
  console.log('排队等了多久、语音标记自检通过');
}

// 同一条消息（消息编号一样）重启后页面上读到的文字有细微差别（不可见字符、空格、弯引号）：认得出是翻过的，不重翻
// （shen 2026-10-30「每次点了客户会话又是重新翻译」）；客户真的改了消息、文字变了：照旧重翻，日志里记一行，不记内容
async function sameMessageOtherText() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore, textKey } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-same-'));
  const sent = [];
  const logs = [];
  let clock = Date.parse('2026-10-30T09:00:00Z');
  const make = () => {
    const store = new TrStore(dir);
    return { store, fc: new FloatCore({ store, now: () => clock, log: (x) => logs.push(x), translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } }) };
  };
  const opts = { auto: true, dailyCap: 500 };
  const chat = '16625550143@c.us';
  const m = (n, text) => ({ id: `false_${chat}_3EB0SM${n}`, out: false, text });
  const first = [m(1, 'I don’t like it at all'), m(2, 'Hey I received my hair'), m(3, 'It’s really thin before adding the bundle'), m(4, 'Thank you')];
  let { store, fc } = make();
  fc.ingest('S', { title: 'Tyra', bottom: true, msgs: first }, opts);
  await sleep(40);
  store.flush();
  assert.strictEqual(sent.length, 4);
  // 重启后同样的消息、文字有细微差别
  sent.length = 0;
  ({ store, fc } = make());
  const again = [m(1, 'I don\'t like it at all'), m(2, 'Hey I received​ my  hair'), m(3, 'It’s really thin before adding the bundle\n'), m(4, 'Thank you')];
  fc.ingest('S', { title: 'Tyra', bottom: true, msgs: again }, opts);
  await sleep(40);
  assert.deepStrictEqual(sent, [], '细微差别不重翻');
  let items = fc.viewOf('S').items;
  assert.deepStrictEqual(items.map((x) => x.state), ['done', 'done', 'done', 'done']);
  assert.deepStrictEqual(items.map((x) => x.tr), first.map((x) => `译:${x.text}`), '用原来的译文');
  assert.strictEqual(logs.filter((x) => x.includes('细微差别')).length, 3);
  assert(!logs.some((x) => x.includes('hair') || x.includes('Tyra')), '日志里不放聊天内容');
  // 按这次的文字也存了一份：再重启，同样的文字直接认
  store.flush();
  logs.length = 0;
  ({ store, fc } = make());
  fc.ingest('S', { title: 'Tyra', bottom: true, msgs: again }, opts);
  await sleep(40);
  assert.deepStrictEqual(sent, []);
  assert.deepStrictEqual(logs, [], '第二次直接认得，不用再比较');
  assert.strictEqual(fc.viewOf('S').items.length, 4);
  // 客户改了消息：文字真的不一样，重翻，日志只记字数
  sent.length = 0;
  logs.length = 0;
  ({ store, fc } = make());
  fc.ingest('S', { title: 'Tyra', bottom: true, msgs: [m(1, 'I like it now, thank you so much'), ...again.slice(1)] }, opts);
  await sleep(40);
  assert.deepStrictEqual(sent, ['I like it now, thank you so much']);
  const changed = logs.filter((x) => x.includes('和上次不一样'));
  assert.strictEqual(changed.length, 1);
  assert(!changed[0].includes('like'), changed[0]);
  // 打开对话时有没认出的：记一行个数（有记录的对话才记），不含内容
  const opened = logs.filter((x) => x.includes('打开对话'));
  assert.strictEqual(opened.length, 1, logs.join('\n'));
  assert(opened[0].includes('没认出 1 条') && opened[0].includes('见过 1 条') && !opened[0].includes('like'), opened[0]);
  // 另一条消息碰巧同样的话：各自按文字认，不受影响
  sent.length = 0;
  fc.ingest('S', { title: 'Tyra', bottom: true, msgs: [...again, m(5, 'Thank you')] }, opts);
  await sleep(20);
  assert.deepStrictEqual(sent, [], '同一句话翻过的直接用');
  store.flush();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('同一条消息文字有细微差别不重翻自检通过');
}

// 同一条消息刚出现时读到的文字（first）和之后再读到的（later）只差显示格式（方向符、不换行空格和连字符、表情、弯引号）：
// 内存只留 200 条，切去别的对话被挤出去再切回、重启，都认得是翻过的，不重翻（shen 2026-10-30「点开会话又重新翻译」）
async function textDrift() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const DRIFT = {
    方向符: ['My phone number is (662) 997-8241.', 'My phone number is ⁦(662) 997-8241⁩.'],
    不换行空格和连字符: ['My phone number is (662) 997-8241.', 'My phone number is (662) 997‑8241.'],
    表情: ['Thanks a lot 😊', 'Thanks a lot '],
    弯引号: ["I don't like it at all", 'I don’t like it at all'],
  };
  for (const [kind, [first, later]] of Object.entries(DRIFT)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-drift-'));
    const sent = [];
    const logs = [];
    const make = () => {
      const store = new TrStore(dir);
      return { store, fc: new FloatCore({ store, log: (x) => logs.push(x), translate: async (text) => { sent.push(text); await sleep(2); return { text: `译:${text}`, warn: [] }; } }) };
    };
    const msgs = (c, n) => Array.from({ length: n }, (_, i) => ({ id: `false_${5550000 + c}@c.us_3EB0${c}X${i}`, out: false, text: `msg ${c}-${i}` }));
    const opts = { auto: true, dailyCap: 1e6 };
    let { store, fc } = make();
    const base = msgs(0, 6);
    const live = { id: 'false_5550000@c.us_3EB0LIVE', out: false, text: first };
    fc.ingest('A', { title: 'Lucy', msgs: base, bottom: true }, opts);
    await sleep(40);
    fc.ingest('A', { title: 'Lucy', msgs: [...base, live], bottom: true }, opts);
    await sleep(40);
    assert.strictEqual(sent.filter((t) => t === first).length, 1, kind);
    // 之后再读到的文字不一样：不重翻，日志只记字符编号
    for (let k = 0; k < 3; k++) { fc.ingest('A', { title: 'Lucy', msgs: [...base, { ...live, text: later }], bottom: true }, opts); await sleep(15); }
    assert.strictEqual(sent.filter((t) => t === later).length, 0, `${kind}：再读到不重翻`);
    assert(logs.some((x) => x.includes('格式差别：')), kind);
    assert(!logs.some((x) => x.includes('Lucy') || x.includes('phone') || x.includes('Thanks')), '日志里不放聊天内容');
    // 切去 16 个别的对话（224 条，超过 200 条上限，对话 0 被挤出内存），再切回
    for (let c = 1; c <= 16; c++) { fc.ingest('A', { title: `C${c}`, msgs: msgs(c, 14), bottom: true }, opts); await sleep(15); }
    const before = sent.length;
    fc.ingest('A', { title: 'Lucy', msgs: [...base, { ...live, text: later }], bottom: true }, opts);
    await sleep(80);
    assert.deepStrictEqual(sent.slice(before), [], `${kind}：切回不重翻`);
    assert(fc.viewOf('A').items.every((x) => x.state === 'done'), `${kind}：切回后都是翻好的`);
    assert.strictEqual(fc.viewOf('A').items[fc.viewOf('A').items.length - 1].tr, `译:${first}`, `${kind}：用原来的译文`);
    // 重启
    store.flush();
    ({ store, fc } = make());
    const before2 = sent.length;
    fc.ingest('A', { title: 'Lucy', msgs: [...base, { ...live, text: later }], bottom: true }, opts);
    await sleep(60);
    assert.deepStrictEqual(sent.slice(before2), [], `${kind}：重启不重翻`);
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 客户改了消息（字母数字变了）：不管挤没挤出内存，照旧重翻
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-drift-'));
  const sent = [];
  const store = new TrStore(dir);
  const fc = new FloatCore({ store, log: () => {}, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } });
  const opts = { auto: true, dailyCap: 1e6 };
  const id = 'false_5550000@c.us_3EB0EDIT';
  fc.ingest('E', { title: 'Lucy', msgs: [{ id, out: false, text: 'I will pay on Friday' }], bottom: true }, opts);
  await sleep(30);
  assert.deepStrictEqual(sent, ['I will pay on Friday']);
  fc.ingest('E', { title: 'Lucy', msgs: [{ id, out: false, text: 'I will pay on Monday' }], bottom: true }, opts);
  await sleep(30);
  assert.strictEqual(fc.viewOf('E').items.length, 1);
  // 只改数字里的标点、货币、正负号：不是格式差别，重启后读到新文字照旧重翻（外贸最在意的数字）
  const NUM = [['1.5 kg', '15 kg'], ['price €100 each', 'price $100 each'], ['+5% off', '-5% off'], ['at 5:30 pm', 'at 53:0 pm'], ['2,500 pcs', '25,00 pcs']];
  for (const [i, [x, y]] of NUM.entries()) {
    const nid = `false_5550000@c.us_3EB0NUM${i}`;
    fc.ingest('E', { title: 'Lucy', msgs: [{ id: nid, out: false, text: x }], bottom: true }, opts);
    await sleep(30);
    store.flush();
    sent.length = 0;
    const fcB = new FloatCore({ store: new TrStore(dir), log: () => {}, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } });
    fcB.ingest('E', { title: 'Lucy', msgs: [{ id: nid, out: false, text: y }], bottom: true }, opts);
    await sleep(30);
    assert.deepStrictEqual(sent, [y], `${x} 改成 ${y}：重翻`);
  }
  // 文字在两种格式间来回变：日志每条只记一次，记录里已有就不再写
  {
    const logs2 = [];
    const fcL = new FloatCore({ store, log: (x) => logs2.push(x), translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
    const lid = 'false_5550000@c.us_3EB0FLIP';
    const A = 'Call me at (662) 997-8241 please';
    const B = 'Call me at \u2066(662) 997-8241\u2069 please';
    fcL.ingest('E', { title: 'Lucy', msgs: [{ id: lid, out: false, text: A }], bottom: true }, opts);
    await sleep(30);
    assert.strictEqual(fcL.ingest('E', { title: 'Lucy', msgs: [{ id: lid, out: false, text: B }], bottom: true }, opts), true, '展开的原文要刷新');
    for (let k = 0; k < 3; k++) {
      fcL.ingest('E', { title: 'Lucy', msgs: [{ id: lid, out: false, text: k % 2 ? B : A }], bottom: true }, opts);
      fcL.ingest('E', { title: 'Lucy', msgs: [{ id: lid, out: false, text: k % 2 ? A : B }], bottom: true }, opts);
    }
    assert.strictEqual(logs2.filter((x) => x.includes('格式差别')).length, 1, logs2.join('\n'));
  }
  // 又读到的挪到最后：内存满了先挤别的对话的，正在看的对话的译文不被挤掉
  const items = (n, c) => Array.from({ length: n }, (_, i) => ({ id: `false_${5560000 + c}@c.us_3EB0${c}Y${i}`, out: false, text: `row ${c}-${i}` }));
  const fc2 = new FloatCore({ store: new TrStore(fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-drift-'))), log: () => {}, translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
  const cur = items(20, 0);
  fc2.ingest('M', { title: 'Cur', msgs: cur, bottom: true }, opts);
  await sleep(60);
  for (let c = 1; c <= 12; c++) { // 13 个对话 260 条，超过 200 条上限
    fc2.ingest('M', { title: `O${c}`, msgs: items(20, c), bottom: true }, opts);
    await sleep(30);
    fc2.ingest('M', { title: 'Cur', msgs: cur, bottom: true }, opts); // 来回切，当前对话一直在看
    await sleep(10);
  }
  const kept = [...fc2.accs.get('M').items.values()];
  assert.strictEqual(kept.length, 200);
  assert(kept.filter((x) => x.text.startsWith('row 0-')).length === 20, '当前对话 20 条都留在内存里');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('同一条消息显示格式变了不重翻自检通过');
}

// 自动翻译暂时失败（网络、超时、服务器、太忙）：不用点，过一会儿（10、30、90 秒，测试里缩短）走和第一次一样的路再翻（不是 slow），
// 每条最多再翻 3 次；等着的时候显示「翻译」；用户点了马上翻、定时到了不再翻；
// 登录、内容、额度、没有免费的路的不重翻；后台补翻失败先停再接着补；网络换了马上再试；删号不再翻（shen 2026-10-30）
async function autoRetry() {
  const chat = '4915112345678@c.us';
  const m = (n, text = `Hallo ${n}`) => ({ id: `false_${chat}_3RT${n}`, out: false, text });
  const opts = { auto: true, dailyCap: 500 };
  const settle = async (fc, ms = 400) => { const end = Date.now() + ms; while (Date.now() < end && (fc.running || fc.queue.length || fc.waits.length || fc.bgUntil)) await sleep(5); };
  const mk = (plan, retryMs = [20, 40, 60]) => {
    const calls = [];
    const fc = new FloatCore({ retryMs, translate: async (text, o = {}) => {
      const n = calls.filter((c) => c.text === text).length;
      calls.push({ text, slow: !!o.slow });
      const r = plan(text, n, o);
      return r || { text: `译:${text}`, warn: [] };
    } });
    return { fc, calls };
  };
  const st = (fc, acc, h) => fc.accs.get(acc).items.get(h);
  // 1. 服务器出错一次：不点任何东西，过一会儿自己有译文；重翻走和第一次一样的路（不是 slow），额度只算第一次
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '来财那边出错了', kind: 'server' } : null));
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(1)] }, opts);
    await sleep(10);
    const h = msgHash('R', m(1).id);
    assert.strictEqual(st(fc, 'R', h).state, 'wait');
    assert.strictEqual(fc.viewOf('R').items[0].state, 'manual', '等着重翻时显示「翻译」，不显示报错');
    assert.strictEqual(fc.viewOf('R').items[0].err, '');
    await settle(fc);
    assert.deepStrictEqual(calls, [{ text: 'Hallo 1', slow: false }, { text: 'Hallo 1', slow: false }], '重翻走和第一次一样的路');
    assert.deepStrictEqual([fc.viewOf('R').items[0].state, fc.viewOf('R').items[0].tr], ['done', '译:Hallo 1']);
    assert.strictEqual(fc.viewOf('R').today, 1, '重翻不算额度');
  }
  // 2. 一直失败：再翻 3 次后显示报错和「重试」，之后不再自动翻；最后显示最后一次的报错
  {
    const { fc, calls } = mk((text, n) => ({ error: n < 3 ? '连接超时' : '网络不通', kind: n < 3 ? 'timeout' : 'network' }));
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(2)] }, opts);
    await settle(fc, 800);
    assert.strictEqual(calls.length, 4, `第一次 + 再翻 3 次：${calls.length}`);
    assert.deepStrictEqual(calls.map((c) => c.slow), [false, false, false, false]);
    const v = fc.viewOf('R').items[0];
    assert.deepStrictEqual([v.state, v.err], ['error', '网络不通']);
    await sleep(150);
    assert.strictEqual(calls.length, 4, '不再自动翻');
    // 用户点「重试」：马上翻，失败了不再自动重翻
    assert(fc.manual('R', v.h));
    await settle(fc, 200);
    assert.strictEqual(calls.length, 5);
    assert.strictEqual(fc.viewOf('R').items[0].state, 'error');
    assert.strictEqual(fc.waits.length, 0, '用户点的失败不排自动重翻');
  }
  // 3. 登录、内容、额度、没有免费的路、语言：不自动重翻
  for (const kind of ['auth', 'input', 'quota', 'nofree', 'lang', 'model', 'config', 'big', 'bad', 'cancel']) {
    const { fc, calls } = mk(() => ({ error: '不行', kind }));
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(3)] }, opts);
    await settle(fc, 150);
    assert.strictEqual(calls.length, 1, `${kind} 不重翻`);
    assert.strictEqual(fc.viewOf('R').items[0].state, 'error', kind);
  }
  // 4. 重翻时碰到再翻也一样的（额度用完）：显示这次的报错，不再等
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '来财那边出错了，请稍后再试', kind: 'server' } : { error: '今天的额度用完了', kind: 'quota' }));
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(4)] }, opts);
    await settle(fc);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual([fc.viewOf('R').items[0].state, fc.viewOf('R').items[0].err], ['error', '今天的额度用完了']);
    assert.strictEqual(fc.waits.length, 0);
  }
  // 4b. 按 translate-ipc.js 的接法（后台补翻那条 slow 没有，回 nofree）：自动翻译失败一次，过一会儿自己翻好，不用点
  {
    const { fc, calls } = mk((text, n, o) => (o.slow ? { error: '没有免费的翻译服务', kind: 'nofree' } : n === 0 ? { error: '来财那边出错了，请稍后再试', kind: 'server' } : null));
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(8)] }, opts);
    await sleep(10);
    assert.deepStrictEqual([fc.viewOf('R').items[0].state, fc.viewOf('R').items[0].err], ['manual', ''], '等着重翻时显示「翻译」');
    assert.strictEqual(fc.waits.length, 1);
    await settle(fc);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual([fc.viewOf('R').items[0].state, fc.viewOf('R').items[0].tr], ['done', '译:Hallo 8']);
  }
  // 5. 等着重翻时用户点「翻译」：马上翻，定时到了不再翻
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '太忙', kind: 'overload' } : null), [80]);
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(5)] }, opts);
    await sleep(10);
    const h = msgHash('R', m(5).id);
    assert(fc.manual('R', h));
    await sleep(10);
    assert.deepStrictEqual(calls.map((c) => c.slow), [false, false]);
    assert.strictEqual(fc.viewOf('R').items[0].state, 'done');
    await sleep(120);
    assert.strictEqual(calls.length, 2, '定时到了不再重复翻');
  }
  // 6. 等着重翻时网络换了：马上排上，不等定时
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '网络不通', kind: 'network' } : null), [5000]);
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(6)] }, opts);
    await sleep(10);
    assert.strictEqual(fc.waits.length, 1);
    fc.netChanged();
    await sleep(20);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(fc.viewOf('R').items[0].state, 'done');
    assert.strictEqual(fc.waitTimer, null, '没有等着的，定时器也清掉');
  }
  // 7. 删号：等着的不再翻
  {
    const { fc, calls } = mk((text, n) => (n === 0 ? { error: '网络不通', kind: 'network' } : null), [40]);
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(7)] }, opts);
    await sleep(10);
    fc.forget('R');
    assert.strictEqual(fc.waits.length, 0);
    await sleep(80);
    assert.strictEqual(calls.length, 1);
  }
  // 8. 很多条一起失败：只用一个定时器
  {
    const { fc } = mk((text, n) => (n === 0 ? { error: '网络不通', kind: 'network' } : null), [60]);
    fc.ingest('R', { title: 'Lukas', bottom: true, msgs: [m(10), m(11), m(12)] }, opts);
    await sleep(15);
    assert.strictEqual(fc.waits.length, 3);
    await settle(fc);
    assert(fc.viewOf('R').items.every((x) => x.state === 'done'));
  }
  // 9. 语音转出文字后的翻译也自动重翻（转文字本身不重转）
  {
    let heard = 0;
    const calls = [];
    const fc = new FloatCore({ retryMs: [20], transcribe: async () => { heard += 1; return { text: 'Hola, ¿tienen pelucas?' }; },
      translate: async (text, o = {}) => { calls.push(!!o.slow); return calls.length === 1 ? { error: '网络不通', kind: 'network' } : { text: `译:${text}` }; } });
    fc.ingest('V', { title: 'Lucía', bottom: true, msgs: [{ id: 'false_34612345678@c.us_3RV1', out: false, text: '', voice: 4, src: { jid: 'x', id: 'y' } }] }, opts);
    await settle(fc);
    assert.deepStrictEqual([heard, calls], [1, [false, false]]);
    assert.strictEqual(fc.viewOf('V').items[0].tr, '译:Hola, ¿tienen pelucas?');
  }
  // 10. 后台补翻：一条失败，整排先停，过一会儿接着补（失败的那条先），最后都补上；中间翻成一条就重新计数
  {
    let failing = 1;
    const calls = [];
    const fc = new FloatCore({ retryMs: [50, 50, 50], parallel: () => 1, translate: async (text, o = {}) => {
      calls.push({ text, slow: !!o.slow, at: Date.now() });
      await sleep(2);
      if (o.slow && failing > 0) { failing -= 1; return { error: '网络不通', kind: 'network' }; }
      return { text: `译:${text}` };
    } });
    const msgs = Array.from({ length: 9 }, (_, i) => m(20 + i, `Guten Tag ${i}`));
    fc.ingest('B', { title: 'Jonas', bottom: true, msgs }, opts);
    await sleep(15);
    const slowCalls = () => calls.filter((c) => c.slow);
    const firstFail = slowCalls()[0];
    assert(fc.bgUntil > 0, '后台补翻先停');
    await settle(fc);
    assert(fc.viewOf('B').items.every((x) => x.state === 'done'), '最后都补上');
    const after = slowCalls().filter((c) => c.at > firstFail.at + 5);
    assert.strictEqual(after[0].text, firstFail.text, '失败的那条先接着补');
    assert(after[0].at - firstFail.at >= 35, `停了一会儿才接着补：${after[0].at - firstFail.at}ms`);
    assert.strictEqual(fc.bgFails, 0, '翻成一条就重新计数');
    assert.strictEqual(fc.viewOf('B').today, 5, '后台补翻不算额度');
    // 网络换了：停着的马上接着补
    failing = 1;
    const fc2 = new FloatCore({ retryMs: [5000], parallel: () => 1, translate: async (text, o = {}) => (o.slow && failing-- > 0 ? { error: '网络不通', kind: 'network' } : { text: `译:${text}` }) });
    fc2.ingest('B', { title: 'Jonas', bottom: true, msgs }, opts);
    await sleep(20);
    assert(fc2.bgUntil > 0);
    fc2.netChanged();
    await settle(fc2, 300);
    assert(fc2.viewOf('B').items.every((x) => x.state === 'done'), '网络换了马上接着补');
  }
  console.log('翻译失败自动重翻自检通过');
}

// 点译文右下角的时间显示这条是什么时候翻的、用了多久、哪个模型翻的（shen 2026-10-30）：
// 翻好的一条记着 via；存盘后切回、重启（ingest 命中、restore 补回来）显示的还是当时的，不是这次打开的时间；
// 手动改不动 via，纠错换成纠错那次，改过再纠错采用后才换；以前存的记录没有 via；viewOf 只给 5 项；语音只算翻译这一步
async function translateVia() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-via-'));
  let now = Date.parse('2026-10-30T20:45:00Z');
  const make = () => {
    const store = new TrStore(dir);
    const fc = new FloatCore({
      now: () => now,
      store,
      transcribe: async () => { now += 5000; return { text: 'Hallo, ist das noch lieferbar?', seconds: 3 }; },
      translate: async (text, o = {}) => {
        now += o.fix ? 3000 : 1234;
        return o.fix ? { text: `纠:${text}`, provider: '来财', model: 'DeepSeek', warn: [] } : { text: `译:${text}`, provider: '来财', model: 'DeepSeek', warn: [] };
      },
    });
    return { store, fc };
  };
  const opts = { auto: true, dailyCap: 500 };
  const chat = '4915112345678@c.us';
  const m = (n, text) => ({ id: `false_${chat}_VIA${n}`, out: false, text, t: { h: 20, mi: n, at: now } });
  const get = (fc, n) => fc.viewOf('V').items.find((x) => x.h === msgHash('V', `false_${chat}_VIA${n}`));
  let { store, fc } = make();
  const msgs = [m(1, 'Guten Tag, haben Sie die Perücke in Blond?'), m(2, 'Wie lange dauert der Versand?'), m(3, 'Kann ich per PayPal bezahlen?')];
  fc.ingest('V', { title: 'Lukas', msgs }, opts);
  await sleep(30);
  // 1. 翻好的一条有 via：at 是翻好的时间，ms 按假时钟，只有 5 项
  const v1 = get(fc, 1).via;
  assert.deepStrictEqual(v1, { at: v1.at, ms: 1234, name: '来财', model: 'DeepSeek', fix: false });
  assert(v1.at <= now && v1.at >= Date.parse('2026-10-30T20:45:00Z') + 1234, `at 是翻好的时间 ${v1.at}`);
  const allKeys = fc.viewOf('V').items.flatMap((x) => Object.keys(x.via));
  assert(allKeys.every((k) => ['at', 'ms', 'name', 'model', 'fix'].includes(k)), `viewOf 的 via 只有那 5 项 ${allKeys}`);
  assert(!JSON.stringify(fc.viewOf('V').items.map((x) => x.via)).includes('c.us'), 'via 里没有号码和消息编号');
  const v2 = get(fc, 2).via;
  const v3 = get(fc, 3).via;
  assert(v2.at > v1.at && v3.at > v2.at, '每条是各自翻好的时间');
  // 2. 手动改：via 不变，也不改变存盘里的 via
  assert(fc.edit('V', get(fc, 1).h, '我改的'));
  assert.deepStrictEqual(get(fc, 1).via, v1, '手动改不动 via');
  assert.strictEqual(get(fc, 1).edited, true);
  // 3. 纠错：换成纠错那次，fix: true
  now += 60000;
  assert(fc.manual('V', get(fc, 2).h, true));
  await sleep(30);
  const f2 = get(fc, 2);
  assert.strictEqual(f2.fixed, true);
  assert.deepStrictEqual(f2.via, { at: f2.via.at, ms: 3000, name: '来财', model: 'DeepSeek', fix: true });
  assert(f2.via.at > v2.at);
  // 改过再纠错：结果只当建议，via 还是原来的；采用后才换成纠错那次
  assert(fc.manual('V', get(fc, 1).h, true));
  await sleep(30);
  assert.strictEqual(get(fc, 1).suggest, '纠:Guten Tag, haben Sie die Perücke in Blond?');
  assert.deepStrictEqual(get(fc, 1).via, v1, '建议还没采用，via 不变');
  assert(fc.suggestion('V', get(fc, 1).h, true));
  const f1 = get(fc, 1);
  assert.deepStrictEqual(f1.via, { at: f1.via.at, ms: 3000, name: '来财', model: 'DeepSeek', fix: true });
  assert(f1.via.at > v1.at);
  // 改过再纠错，不用建议：via 还是原来的；再采用不了（建议已清）
  assert(fc.edit('V', get(fc, 3).h, '我也改了'));
  assert(fc.manual('V', get(fc, 3).h, true));
  await sleep(30);
  assert.strictEqual(get(fc, 3).suggest, '纠:Kann ich per PayPal bezahlen?');
  assert(fc.suggestion('V', get(fc, 3).h, false));
  assert.deepStrictEqual(get(fc, 3).via, v3, '不用建议，via 还是原来的');
  const before = ['1', '2', '3'].map((n) => get(fc, Number(n)).via);
  // 4. 存盘后重启：ingest 命中的 via 一样，不是这次打开的时间
  store.flush();
  now += 3600000;
  ({ store, fc } = make());
  fc.ingest('V', { title: 'Lukas', msgs }, opts);
  await sleep(30);
  assert.deepStrictEqual([1, 2, 3].map((n) => get(fc, n).via), before, '重启后显示当时存下的，不是这次的时间');
  // 重启后再手动改：via 照旧
  assert(fc.edit('V', get(fc, 2).h, '重启后改的'));
  assert.deepStrictEqual(get(fc, 2).via, before[1]);
  store.flush();
  // 5. 以前存的记录没有 via：没改过的给 { at: 记录时间, fix }，改过的给 null
  const file = path.join(dir, 'V', fs.readdirSync(path.join(dir, 'V')).find((f) => f !== '_chats.json'));
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const recs = Object.entries(data).filter(([k, r]) => /^[0-9a-f]{24}$/.test(k) && r && r.tr);
  assert.strictEqual(recs.length, 3);
  for (const [, r] of recs) { assert(r.via, '新记录带 via'); delete r.via; }
  fs.writeFileSync(file, JSON.stringify(data));
  ({ store, fc } = make());
  fc.ingest('V', { title: 'Lukas', msgs }, opts);
  await sleep(30);
  const recOf = (n) => Object.values(data).find((r) => r && r.text === msgs[n - 1].text);
  assert.deepStrictEqual(get(fc, 1).via, { at: recOf(1).at, fix: true }, '老记录没改过（采用了纠错）：只有时间，是纠错时间');
  assert.strictEqual(get(fc, 2).via, null, '老记录手动改过：at 是改的时间，不给');
  assert.strictEqual(get(fc, 3).via, null, '老记录手动改过：不给');
  assert.strictEqual(get(fc, 1).edited, false);
  // 老记录再手动改一次（没传 via）：保留记录里原来的（没有就还是没有）
  // 6. 补回来（restore）：聊着聊着攒到 26 条，重启后读页面只读 20 条，更早的 6 条按记录补回来，via 一样
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  ({ store, fc } = make());
  const rchat = '123456789012345@lid';
  const conv = Array.from({ length: 26 }, (_, i) => ({ id: `false_${rchat}_VIA${100 + i}`, out: false, text: `Message ${i} about the lace front wig`, t: { h: 9, mi: i, at: 1700000000000 + i * 60000 } }));
  const read = (n) => ({ title: 'Emma', bottom: true, msgs: conv.slice(0, n).slice(-20) });
  for (let n = 1; n <= 26; n += 1) { now += 61000; fc.ingest('R', read(n), opts); await sleep(2); } // 每分钟最多自动翻 20 条：假时钟走快点
  await sleep(30);
  const live = fc.viewOf('R').items;
  assert.strictEqual(live.length, 26);
  assert(live.every((x) => x.state === 'done' && x.via && x.via.ms === 1234));
  assert.strictEqual(new Set(live.map((x) => x.via.at)).size, 26, '每条的翻译时间不同');
  store.flush();
  now += 7200000;
  ({ store, fc } = make());
  fc.ingest('R', read(26), opts);
  await sleep(30);
  const again = fc.viewOf('R').items;
  assert.strictEqual(again.length, 26, '更早的 6 条补回来了');
  assert.deepStrictEqual(again.map((x) => x.via), live.map((x) => x.via), '补回来的和读到的 via 都是当时存下的');
  // 7. 语音：转文字（5 秒）不算在用时里，只算翻译这一步
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  ({ store, fc } = make());
  const vid = `false_${chat}_VOICE1`;
  fc.ingest('V', { title: 'Lukas', msgs: [{ id: vid, out: false, text: '', voice: 3, t: { h: 20, mi: 59, at: now } }] }, opts);
  await sleep(50);
  const vi = fc.viewOf('V').items[0];
  assert.strictEqual(vi.state, 'done');
  assert.deepStrictEqual(vi.via, { at: vi.via.at, ms: 1234, name: '来财', model: 'DeepSeek', fix: false }, '语音的用时只算翻译');
  store.flush();
  ({ store, fc } = make());
  fc.ingest('V', { title: 'Lukas', msgs: [{ id: vid, out: false, text: '', voice: 3, t: { h: 20, mi: 59, at: now } }] }, opts);
  await sleep(30);
  assert.deepStrictEqual(fc.viewOf('V').items[0].via, vi.via, '语音重启后显示当时存下的');
  // 8. 翻译失败、对方说忙的那次不记 via
  const bad = new FloatCore({ now: () => now, retryMs: [], translate: async () => ({ error: '翻译失败', kind: 'network' }) });
  bad.ingest('E', { title: 'x', msgs: [m(9, 'Hallo, wie geht es Ihnen?')] }, opts);
  await sleep(20);
  assert.strictEqual(bad.viewOf('E').items[0].state, 'error');
  assert.strictEqual(bad.viewOf('E').items[0].via, null);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('译文时间详情（via）自检通过');
}

// WhatsApp 把同一个对话的编号从手机号（@c.us）换成隐私编号（@lid）：data-id 中间那段变，消息编号不变。
// 切回、重启都不重翻；草稿和客户语言跟着对话走；老版本按整条 data-id 存的语音、_view 照样用（客户反馈 2026-10-29「切回来怎么又在重新翻译」）
async function lidSwitch() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore, textKey } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-lid-'));
  const calls = [];
  const heard = [];
  const logs = [];
  const make = () => {
    const store = new TrStore(dir);
    const fc = new FloatCore({ store, parallel: () => 3, log: (x) => logs.push(x),
      transcribe: async () => { heard.push(1); return { text: 'Voice words' }; },
      translate: async (text, o = {}) => { calls.push((o.slow ? '慢:' : '') + text); await sleep(5); return { text: `译:${text}` }; } });
    return { store, fc };
  };
  const idle = async (fc) => { for (let i = 0; i < 300 && (fc.running || fc.queue.length || fc.vrunning); i += 1) await sleep(10); };
  const IN = [0, 2, 5, 8, 11, 14, 17, 19];
  const win = (jid) => Array.from({ length: 20 }, (_, i) => { const inc = IN.includes(i); return { id: `${!inc}_${jid}_3EB0${i}`, out: !inc, text: inc ? `Customer ${i}` : `Me ${i}`, t: { h: 10, mi: i, at: 1e12 + i * 60000 } }; });
  const other = [{ id: 'false_999@lid_3EB0X', out: false, text: 'Other chat', t: { h: 11, mi: 0, at: 2e12 } }];
  const opts = { auto: true, dailyCap: 500 };
  const phone = '4915112345678@c.us';
  const lid = '123456789012345@lid';
  const unique = (items) => { assert.strictEqual(new Set(items.map((x) => x.h)).size, items.length, '没有重复的行'); assert.strictEqual(new Set(items.map((x) => x.text)).size, items.length, '没有重复的行'); };
  let { store, fc } = make();
  // 后台慢慢补的还没轮到：显示「翻译」，不显示「翻译中…」
  fc.ingest('W', { title: 'Mia', msgs: win(phone), bottom: true }, opts);
  await sleep(1);
  const st0 = fc.viewOf('W').items.map((x) => x.state);
  assert.deepStrictEqual(st0.slice(0, 3), ['manual', 'manual', 'manual'], '后台排队的看起来没开始');
  assert(st0.slice(3).every((x) => x === 'queued' || x === 'running' || x === 'done'), '最新 5 条照常');
  assert(fc.manual('W', fc.viewOf('W').items[0].h), '点了马上翻');
  await idle(fc);
  assert.strictEqual(calls.length, 8);
  assert(calls.includes('Customer 0') && !calls.includes('慢:Customer 0'), '点的那条不走后台');
  const key0 = fc.viewOf('W').chatKey;
  // 1. 换编号切回：0 次，都是已翻译，没有重复的行
  fc.ingest('W', { title: 'Other', msgs: other, bottom: true }, opts);
  await idle(fc);
  calls.length = 0;
  fc.ingest('W', { title: 'Mia', msgs: win(lid), bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, [], '换编号切回不重翻');
  let items = fc.viewOf('W').items;
  assert.strictEqual(items.length, 8);
  assert(items.every((x) => x.state === 'done'));
  unique(items);
  assert.strictEqual(fc.viewOf('W').chatKey, key0, '草稿、客户语言跟着对话走');
  assert.strictEqual(logs.filter((x) => x.includes('换了编号')).length, 1, '认出别名时记一行日志');
  assert(!logs.some((x) => x.includes('@')), '日志里没有编号');
  // 2. 换编号 + 重启（新的 FloatCore 和 TrStore，同一个文件夹）
  store.flush();
  ({ store, fc } = make());
  fc.ingest('W', { title: 'Mia', msgs: win('987654321098765@lid'), bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, [], '重启后换编号也不重翻');
  assert.strictEqual(fc.viewOf('W').items.length, 8);
  assert.strictEqual(fc.viewOf('W').chatKey, key0);
  // 3. 一屏两种编号：客户的 @c.us，自己刚发的 @lid 是最后一条：不算换对话
  ({ store, fc } = make());
  const mixed = win('31612345678@c.us');
  fc.ingest('X', { title: 'Sanne', msgs: mixed, bottom: true }, opts);
  await idle(fc);
  calls.length = 0;
  const keyX = fc.viewOf('X').chatKey;
  const n = fc.viewOf('X').items.length;
  const mine = { id: 'true_99988877766655@lid_3EB0Z', out: true, text: 'Sure', t: { h: 10, mi: 30, at: 1e12 + 30 * 60000 } };
  fc.ingest('X', { title: 'Sanne', msgs: [...mixed.slice(1), mine], bottom: true }, opts);
  assert.strictEqual(fc.viewOf('X').chatKey, keyX);
  assert.strictEqual(fc.viewOf('X').items.length, n, '翻译栏条数不变');
  await idle(fc);
  assert.deepStrictEqual(calls, []);
  // 6. 群：群成员编号变了也是同一条
  fc.ingest('X', { title: 'Team', msgs: [{ id: 'false_120363@g.us_3EBG1_4915112345678@c.us', out: false, text: 'Group hello' }], bottom: true }, opts);
  await idle(fc);
  calls.length = 0;
  fc.ingest('X', { title: 'Team', msgs: [{ id: 'false_120363@g.us_3EBG1_123456789012345@lid', out: false, text: 'Group hello' }], bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(fc.viewOf('X').items.length, 1);
  // 4. 网页号语音：老版本按整条 data-id 存的转写和译文照用，不再转；之后换了编号也认得出
  const vid = 'false_447700900123@c.us_3EBV1';
  const vck = hashOf('V', 'chat|447700900123@c.us');
  store.putKey('V', vck, textKey(`voice:${vid}`), { tr: '语音译文', text: 'Voice words' });
  fc.ingest('V', { title: 'Oliver', msgs: [{ id: vid, out: false, text: '', voice: 12 }], bottom: true }, opts);
  await idle(fc);
  assert.strictEqual(heard.length, 0, '老键的转写照用');
  assert.deepStrictEqual(fc.viewOf('V').items.map((x) => [x.state, x.tr]), [['done', '语音译文']]);
  store.flush();
  ({ store, fc } = make());
  fc.ingest('V', { title: 'Oliver', msgs: [{ id: 'false_555666777888999@lid_3EBV1', out: false, text: '', voice: 12 }], bottom: true }, opts);
  await idle(fc);
  assert.strictEqual(heard.length, 0, '换了编号也不再转');
  assert.deepStrictEqual(fc.viewOf('V').items.map((x) => x.tr), ['语音译文']);
  // 5. 老版本写的 _view（消息 hash 按整条 data-id 算）：升级后打开不出现重复的行
  const ock = hashOf('O', 'chat|33612345678@c.us');
  const old = Array.from({ length: 4 }, (_, i) => ({ id: `false_33612345678@c.us_3EBO${i}`, out: false, text: `Bonjour ${i}` }));
  for (const m of old) store.put('O', ock, m.text, { tr: `存:${m.text}`, text: m.text });
  store.putView('O', ock, old.map((m) => ({ h: hashOf('O', m.id), k: textKey(m.text), t: '' })));
  calls.length = 0;
  fc.ingest('O', { title: 'Camille', msgs: old.slice(2), bottom: true }, opts);
  await idle(fc);
  items = fc.viewOf('O').items;
  assert.deepStrictEqual(items.map((x) => x.text), ['Bonjour 0', 'Bonjour 1', 'Bonjour 2', 'Bonjour 3']);
  assert.deepStrictEqual(calls, []);
  // 8. 别名表和索引只有 hash；索引超过上限删最旧的
  store.flush();
  for (const acc of ['W', 'X', 'V', 'O']) {
    const raw = fs.readFileSync(path.join(dir, acc, '_chats.json'), 'utf8');
    assert(!/@|Customer|Bonjour|Voice|\d{9}/.test(raw), '别名表里没有号码和原文');
  }
  // 先见到的那边还没有译文文件、另一边有：正式的用有文件的（草稿、记住的客户语言在它下面）
  const cOld = hashOf('Y', 'chat|4477@c.us');
  const cNew = hashOf('Y', 'chat|4477@lid');
  store.put('Y', cOld, 'Hi', { tr: '你好' });
  assert(store.link('Y', cNew, cOld));
  assert.strictEqual(store.canon('Y', cNew), cOld);
  for (let i = 0; i < 2100; i += 1) store.markSeen('Z', hashOf('Z', `m${i}`), hashOf('Z', 'chat|x'));
  assert.strictEqual(Object.keys(store.meta('Z').data.seen).length, 2000);
  assert.strictEqual(store.seenChat('Z', hashOf('Z', 'm0')), null, '最旧的先删');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('同一个对话换编号不重翻自检通过');
}

// 页面上的 data-id 没有 true_/false_ 前缀时，消息编号是 wa-page.js 用顶栏标题补出来的（chat:<标题>_<页面编号>）。
// 标题一会儿一变（顶栏读到的是「在线」「正在输入…」「最后上线时间」，或改了备注名）时不能当成新对话重翻
// （shen 2026-11-02「翻译一会会自动重新翻译一遍」）：这次运行里不重翻，重启后标题又变了也不重翻
// 读得出的对话 Anna 之后换到读不出消息的对话 Jean（nomatch，只读到标题）：翻译页跟着换到 Jean（没有 chatKey、没有消息），
// 不然面板一直停在 Anna（「放进输入框」次次被拒、AI 回复看着 Anna 的消息）。同一个对话偶尔读不出不动；没读到标题不动
function readFailedSwitch() {
  const fc = new FloatCore({ translate: async () => ({ text: '译', warn: [] }) });
  fc.ingest('R', { title: 'Anna Schmidt', msgs: [msg(1, false, '491511@c.us'), msg(2, true, '491511@c.us')] }, { auto: false, dailyCap: 500 });
  const a = fc.viewOf('R');
  assert.match(a.chatKey, /^[0-9a-f]{16}$/);
  assert.strictEqual(fc.readFailed('R', { ok: false, why: 'nomatch', title: 'Anna Schmidt' }), false, '同一个对话读不出：不动');
  assert.strictEqual(fc.readFailed('R', { ok: false, why: 'error' }), false, '没读到标题：不动');
  assert.strictEqual(fc.viewOf('R').chatKey, a.chatKey);
  assert.strictEqual(fc.readFailed('R', { ok: false, why: 'nomatch', title: 'Jean Dupont' }), true, '换到读不出的对话：要刷新');
  const j = fc.viewOf('R');
  assert.deepStrictEqual([j.title, j.chatKey, j.items.length, fc.recentOf('R').length], ['Jean Dupont', '', 0, 0], '翻译页换到 Jean：没有 chatKey、没有 Anna 的消息');
  assert.strictEqual(fc.readFailed('R', { ok: false, why: 'nomatch', title: 'Jean Dupont' }), false, '还是 Jean：不再刷新');
  assert.strictEqual(fc.readFailed('NEW', { ok: false, why: 'nomatch', title: 'Jean Dupont' }), true, '刚开软件就是读不出的对话：标题也跟上');
  assert.strictEqual(fc.viewOf('NEW').title, 'Jean Dupont');
  // 回到 Anna 读得出：照常认出 Anna
  fc.ingest('R', { title: 'Anna Schmidt', msgs: [msg(1, false, '491511@c.us'), msg(2, true, '491511@c.us')] }, { auto: false, dailyCap: 500 });
  assert.deepStrictEqual([fc.viewOf('R').title, fc.viewOf('R').chatKey], ['Anna Schmidt', a.chatKey]);
}

async function titleChange() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-title-'));
  const calls = [];
  const logs = [];
  const make = () => {
    const store = new TrStore(dir);
    const fc = new FloatCore({ store, parallel: () => 3, log: (x) => logs.push(x),
      translate: async (text, o = {}) => { calls.push((o.slow ? '慢:' : '') + text); await sleep(5); return { text: `译:${text}` }; } });
    return { store, fc };
  };
  const idle = async (fc) => { for (let i = 0; i < 300 && (fc.running || fc.queue.length); i += 1) await sleep(10); };
  const IN = [0, 2, 5, 8, 11, 14, 17, 19];
  const at = (i) => ({ h: 10, mi: i % 60, at: 1e12 + i * 60000 });
  // 真 WhatsApp 的消息编号：20 位十六进制
  const rid = (i) => `3EB0A1B2C3D4E5F6${String(i).padStart(4, '0')}`;
  const win = (title, from = 0, n = 20) => Array.from({ length: n }, (_, k) => {
    const i = from + k;
    const inc = IN.includes(i % 20);
    return { id: `${!inc}_chat:${title}_${rid(i)}`, out: !inc, text: inc ? `Kunde ${i}` : `Ich ${i}`, t: at(i) };
  });
  const opts = { auto: true, dailyCap: 500 };
  let { store, fc } = make();
  // 编号：标题不算在消息编号里；页面编号里带着对话的按那个对话认，和带前缀的同一条消息认成一条
  assert.strictEqual(msgKey(`false_chat:online_${rid(1)}`), msgKey(`false_chat:typing…_${rid(1)}`));
  assert.strictEqual(msgKey(`false_chat:Anna_4915112345678@c.us_${rid(1)}`), msgKey(`false_4915112345678@c.us_${rid(1)}`));
  assert.strictEqual(chatOf(`false_chat:Anna_4915112345678@c.us_${rid(1)}`), '4915112345678@c.us');
  assert.strictEqual(chatOf(`false_chat:Anna_${rid(1)}`), 'chat:Anna');
  // 页面编号不像消息编号（每个对话自己数的 1、2、3）：两个对话会撞号，照旧整条用
  assert.strictEqual(msgKey('false_chat:Anna_1'), 'false_chat:Anna_1');
  assert.notStrictEqual(msgKey('false_chat:Anna_1'), msgKey('false_chat:Lucas_1'));
  // 按内容算的编号（读不到 data-id）离开对话就不唯一：照旧整条用
  assert.strictEqual(msgKey('false_chat:Anna_h1x2y3.1'), 'false_chat:Anna_h1x2y3.1');
  assert.notStrictEqual(msgKey('false_chat:Anna_h1x2y3.1'), msgKey('false_chat:Ben_h1x2y3.1'));
  // 1. 打开对话：顶栏读到「click here for contact info」，8 条客户消息
  fc.ingest('W', { title: 'click here for contact info', msgs: win('click here for contact info'), bottom: true }, opts);
  await idle(fc);
  assert.strictEqual(calls.filter((c) => !c.startsWith('慢:')).length, 5, '最新 5 条照常');
  for (const it of fc.viewOf('W').items.filter((x) => x.state !== 'done')) fc.manual('W', it.h);
  await idle(fc);
  assert(fc.viewOf('W').items.every((x) => x.state === 'done'));
  const key0 = fc.viewOf('W').chatKey;
  calls.length = 0;
  // 2. 一会儿后顶栏变成「online」「typing…」：同一批消息，0 次，还是同一个对话，翻译栏不多不少
  for (const title of ['online', 'typing…', 'online']) {
    fc.ingest('W', { title, msgs: win(title), bottom: true }, opts);
    await idle(fc);
  }
  assert.deepStrictEqual(calls, [], '顶栏标题变了不重翻');
  assert.strictEqual(fc.viewOf('W').items.length, 8);
  assert(fc.viewOf('W').items.every((x) => x.state === 'done'));
  assert.strictEqual(fc.viewOf('W').chatKey, key0, '草稿、客户语言跟着对话走');
  assert(logs.some((x) => x.includes('换了编号')), '认出是同一个对话时记一行日志');
  // 3. 标题是「last seen…」时来了新消息：只翻新的那条
  fc.ingest('W', { title: 'last seen today at 14:20', msgs: win('last seen today at 14:20', 1), bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, ['Kunde 20'], '只翻新来的');
  fc.ingest('W', { title: 'online', msgs: win('online', 2), bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, ['Kunde 20'], '自己发的不翻');
  // 4. 重启后顶栏又是另一个样子：0 次，译文都在，还是同一个对话
  store.flush();
  ({ store, fc } = make());
  calls.length = 0;
  fc.ingest('W', { title: 'Emma Schneider', msgs: win('Emma Schneider', 2), bottom: true }, opts);
  await idle(fc);
  assert.deepStrictEqual(calls, [], '重启后标题变了也不重翻');
  assert(fc.viewOf('W').items.every((x) => x.state === 'done'));
  assert(fc.viewOf('W').items.some((x) => x.text === 'Kunde 20'), '标题是别的样子时翻的那条也在');
  assert.strictEqual(fc.viewOf('W').chatKey, key0);
  // 5. 两个不同的对话（消息编号不同）标题不一样：不会归到一起
  fc.ingest('W', { title: 'Lucas Martin', msgs: [{ id: `false_chat:Lucas Martin_${rid(40)}`, out: false, text: 'Bonjour', t: at(40) }], bottom: true }, opts);
  await idle(fc);
  assert.notStrictEqual(fc.viewOf('W').chatKey, key0, '别的对话');
  assert.deepStrictEqual(calls, ['Bonjour']);
  // 6. 两个对话的页面编号都是 1、2、3（不像消息编号）：不能归成一个，各翻各的
  calls.length = 0;
  const seq = (title, words) => words.map((text, i) => ({ id: `false_chat:${title}_${i + 1}`, out: false, text, t: at(50 + i) }));
  fc.ingest('S', { title: 'Anna', msgs: seq('Anna', ['Hallo', 'Preis?', 'Danke']), bottom: true }, opts);
  await idle(fc);
  const keyA = fc.viewOf('S').chatKey;
  fc.ingest('S', { title: 'Lucas', msgs: seq('Lucas', ['Bonjour', 'Prix?', 'Merci']), bottom: true }, opts);
  await idle(fc);
  assert.notStrictEqual(fc.viewOf('S').chatKey, keyA, '页面编号一样的两个对话不归到一起');
  assert.deepStrictEqual(fc.viewOf('S').items.map((x) => x.text), ['Bonjour', 'Prix?', 'Merci'], '翻译栏是 Lucas 的消息');
  assert.deepStrictEqual(calls, ['Hallo', 'Preis?', 'Danke', 'Bonjour', 'Prix?', 'Merci'], '各翻各的');
  store.flush();
  const raw = fs.readFileSync(path.join(dir, 'W', '_chats.json'), 'utf8');
  assert(!/Kunde|Emma|online|click/.test(raw), '别名表里只有 hash');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('顶栏标题变了不重翻自检通过');
}

// 2026-10-29 之前存的译文记录没有原文（shen「英文的可以也存吗」）：重启后补回来的旧消息先只有译文；
// 网页号那条消息又读到时补上原文；轻量号按本机聊天缓存在后台补（trfill.js）。只补进已有的记录，翻译栏不多出一条
async function oldRecordsGetOriginals() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const { fillLite } = require('../src/trfill');
  const { textKey } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-orig-'));
  const sent = [];
  let clock = Date.parse('2026-10-29T09:00:00Z');
  const make = () => {
    const store = new TrStore(dir);
    return { store, fc: new FloatCore({ store, now: () => clock, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } }) };
  };
  // 把记录改成旧格式：去掉原文
  const strip = (acc) => {
    for (const f of fs.readdirSync(path.join(dir, acc))) {
      const file = path.join(dir, acc, f);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const r of Object.values(data)) if (r && r.tr) delete r.text;
      fs.writeFileSync(file, JSON.stringify(data));
    }
  };
  const opts = { auto: true, dailyCap: 500 };
  const unique = (items) => {
    assert.strictEqual(new Set(items.map((x) => x.h)).size, items.length, '没有重复的消息');
    const texts = items.map((x) => x.text).filter(Boolean);
    assert.strictEqual(new Set(texts).size, texts.length, '同一条原文只出现一次');
  };

  // 网页号：30 条客户消息，读页面只读最后 20 条
  const chat = '447700900456@c.us';
  const conv = Array.from({ length: 30 }, (_, i) => ({ id: `false_${chat}_3EA${i}`, out: false, text: `Hello ${i}`, t: { h: 11, mi: i, at: 1700000000000 + i * 60000 } }));
  const read = (from, to) => ({ title: 'Olivia', bottom: true, msgs: conv.slice(from, to) });
  let { store, fc } = make();
  for (let n = 1; n <= 30; n += 1) { clock += 10000; fc.ingest('W', read(Math.max(0, n - 20), n), opts); await sleep(2); }
  await sleep(30);
  store.flush();
  strip('W');
  sent.length = 0;
  ({ store, fc } = make());
  fc.ingest('W', read(10, 30), opts);
  let items = fc.viewOf('W').items;
  assert.strictEqual(items.length, 30);
  assert.deepStrictEqual(items.slice(0, 10).map((x) => x.text), Array(10).fill(''), '旧记录补回来时只有译文');
  assert.strictEqual(fc.manual('W', items[0].h, true), false, '没有原文的不能纠错');
  assert.deepStrictEqual(sent, [], '旧记录不重翻');
  // 读到的 20 条在磁盘上有译文没原文：读到时就补进记录
  const ck = fc.viewOf('W').chatKey;
  assert.strictEqual(store.missingText('W', ck).size, 10, '读到的 20 条已经补上，更早的 10 条还缺');
  // 用户往下滚回去（或客户的旧消息又出现在最后 20 条里）：补回来的那条补上原文，还是同一条
  fc.ingest('W', { title: 'Olivia', bottom: true, msgs: [...conv.slice(2, 10), ...conv.slice(18, 30)] }, opts);
  items = fc.viewOf('W').items;
  unique(items);
  assert.deepStrictEqual(items.slice(0, 2).map((x) => x.text), ['', ''], '没读到的还缺');
  assert.deepStrictEqual(items.slice(2, 10).map((x) => x.text), conv.slice(2, 10).map((m) => m.text), '读到的补上了原文');
  assert(fc.manual('W', items[2].h, true), '补上原文后能纠错');
  await sleep(20);
  assert.deepStrictEqual(sent, ['Hello 2']);
  assert.strictEqual(store.missingText('W', ck).size, 2);
  assert.strictEqual(store.getKey('W', ck, textKey('Hello 2')).text, 'Hello 2');

  // 轻量号：记录里缺原文的，按聊天缓存（带 [图片] 这种标签的去掉标签再认）在后台补
  const jid = '4915123456789@s.whatsapp.net';
  const lite = [...Array.from({ length: 30 }, (_, i) => (i === 3 ? `[图片] Look at this ${i}` : `Guten Tag ${i}`))];
  const liteView = (n) => ({ jid, title: 'Lukas', messages: lite.slice(0, n).slice(-20).map((text, i, a) => ({ id: `3EB0L${n - a.length + i}`, me: false, ts: 1700000000 + (n - a.length + i) * 60, text })) });
  for (let n = 1; n <= 30; n += 1) { clock += 10000; fc.ingest('L', fromLite(liteView(n), jid), opts); await sleep(2); }
  await sleep(30);
  store.flush();
  strip('L');
  ({ store, fc } = make());
  fc.ingest('L', fromLite(liteView(30), jid), { auto: false, dailyCap: 500 });
  const lck = fc.viewOf('L').chatKey;
  assert.strictEqual(fc.viewOf('L').items.length, 30);
  assert.strictEqual(store.missingText('L', lck).size, 10, '轻量号旧记录：更早的 10 条缺原文');
  const before = fc.viewOf('L').items.map((x) => x.h);
  // 还有一条旧记录，那条消息已经不在缓存里了：补不上
  store.putKey('L', lck, textKey('Gone from cache'), { tr: '已经不在缓存里' });
  const filled = [];
  const asked = [];
  const cache = ['Guten Tag 0', ...lite]; // 同一句出现两次也只补一次
  const runFill = () => fillLite({
    store, accId: 'L', gap: 0, alive: () => true,
    jids: async () => [['111111111@s.whatsapp.net', 1], [jid, cache.length]],
    incoming: async (j) => { asked.push(j); return j === jid ? cache : ['Hi']; },
    onFill: (c, k, text) => { filled.push(text); fc.fillText('L', c, k, text); },
  });
  const n = await runFill();
  assert.strictEqual(n, 10);
  assert.strictEqual(filled.length, 10);
  assert(filled.includes('Look at this 3'), '去掉 [图片] 标签再认');
  assert.deepStrictEqual([...store.missingText('L', lck)], [textKey('Gone from cache')]);
  assert.deepStrictEqual(asked, [jid], '没有译文记录的对话不去要缓存');
  assert.strictEqual(await runFill(), 0);
  assert.deepStrictEqual(asked, [jid], '缓存条数没变：下次启动不再去要');
  cache.push('Gute Nacht');
  assert.strictEqual(await runFill(), 0);
  assert.deepStrictEqual(asked, [jid, jid], '缓存变多了（历史同步晚到）：再补一次');
  items = fc.viewOf('L').items;
  assert.deepStrictEqual(items.map((x) => x.h), before, '补原文不多出、不挪动翻译栏上的消息');
  assert(items.every((x) => x.text), '翻译栏上的也补上了原文');
  unique(items);
  assert.strictEqual(fs.existsSync(path.join(dir, 'L')) && fs.readdirSync(path.join(dir, 'L')).filter((f) => f !== '_chats.json').length, 1, '没有译文的对话不建文件');
  assert.strictEqual(await fillLite({ store, accId: 'L', gap: 0, alive: () => true, jids: async () => [[jid, 99]], incoming: async () => lite }), 0, '再跑一次没有要补的');
  // 重启后：补回来的直接带原文
  store.flush();
  ({ store, fc } = make());
  fc.ingest('L', fromLite(liteView(30), jid), { auto: false, dailyCap: 500 });
  items = fc.viewOf('L').items;
  assert.strictEqual(items.length, 30);
  assert(items.every((x) => x.text));
  unique(items);
  // 超过 4000 字的原文不截断（截了 hash 对不上，补回来时认不出）
  const long = 'Lorem ipsum dolor sit amet. '.repeat(150);
  store.putKey('L', lck, textKey(long), { tr: '长', text: long });
  assert.strictEqual(store.getKey('L', lck, textKey(long)).text, long);
  store.putKey('L', lck, textKey(long + '!'), { tr: '长' });
  assert(store.fillText('L', lck, textKey(long + '!'), long + '!'), '长原文也能补');
  // 原文对不上（hash 不一样）的不补
  assert.strictEqual(store.fillText('L', lck, textKey('x'), 'y'), false);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('旧译文记录补原文自检通过');
}

// 切到一个对话时没翻的旧消息（shen 2026-10-29 截图：后面 4 条存着译文，前面 3 条只剩「翻译」按钮）：
// 打开没翻过的对话，更早的消息在后台补得快（shen 2026-10-30「翻译读取还是很慢」）：
// 后台补翻不再一条一条、每条隔 2 秒，和别的一起最多同时 3 条；新消息、用户点的永远先翻：
// 3 个位置都被后台补翻占着时，让出一条（取消它，回到后台队列最前面，照旧显示「翻译」，等会儿再翻）；
// 最近 5 条里被每分钟上限挡下的也交给后台；删号时正在补的停下；付费的默认服务商一次一条，后台补翻照样用另外两个位置
async function slowLanes() {
  const chat = '4915112345678@c.us';
  const opts = { auto: true, dailyCap: 500 };
  const wins = (n, c = chat, pre = 'Alt') => Array.from({ length: n }, (_, i) => msg(i, false, c, `${pre} ${i}`));
  const make = (par = 3, ms = 30) => {
    const t = { now: 0, max: 0, maxFg: 0, fgNow: 0, sent: [], aborted: [], par };
    t.fc = new FloatCore({ parallel: () => t.par, translate: (text, o = {}) => new Promise((res) => {
      t.now += 1; t.max = Math.max(t.max, t.now);
      if (!o.slow) { t.fgNow += 1; t.maxFg = Math.max(t.maxFg, t.fgNow); }
      t.sent.push((o.slow ? '慢:' : '') + text);
      let timer = null;
      const end = (r) => { clearTimeout(timer); t.now -= 1; if (!o.slow) t.fgNow -= 1; res(r); };
      timer = setTimeout(() => end({ text: `译:${text}`, warn: [] }), ms);
      if (o.slow) {
        assert(o.signal, '后台补翻带着能取消的 signal');
        o.signal.addEventListener('abort', () => { t.aborted.push(text); end({ error: '已取消', kind: 'cancel' }); }, { once: true });
      }
    }) });
    return t;
  };
  const idle = async (fc) => { for (let i = 0; i < 500 && (fc.running || fc.queue.length); i += 1) await sleep(5); assert(!fc.running && !fc.queue.length, '都翻完了'); };
  // 1. 14 条没翻过：最近 5 条 + 9 条后台，同时最多 3 条，不隔时间
  {
    const t = make();
    const t0 = Date.now();
    t.fc.ingest('S', { title: 'Lena', bottom: true, msgs: wins(14) }, opts);
    await idle(t.fc);
    const took = Date.now() - t0;
    assert.strictEqual(t.max, 3, '同时最多 3 条');
    assert.strictEqual(t.sent.filter((x) => x.startsWith('慢:')).length, 9);
    assert.deepStrictEqual(t.sent.slice(0, 5), ['Alt 9', 'Alt 10', 'Alt 11', 'Alt 12', 'Alt 13'], '最近 5 条先翻');
    assert.deepStrictEqual(t.sent.slice(5).map((x) => x.slice(2)), ['Alt 8', 'Alt 7', 'Alt 6', 'Alt 5', 'Alt 4', 'Alt 3', 'Alt 2', 'Alt 1', 'Alt 0'], '后台的最新的先翻');
    assert(took < 400, `14 条 5 轮左右翻完（${took} ms），不是一条一条隔 2 秒`);
    assert(t.fc.viewOf('S').items.every((x) => x.state === 'done'));
    assert.strictEqual(t.fc.viewOf('S').today, 5, '后台补翻不算额度');
  }
  // 2. 3 个位置都在后台补翻：客户发来新消息、用户点「翻译」，马上开始，让出的那条等会儿再翻
  {
    const t = make(3, 80);
    const c2 = '33612345678@c.us';
    const old = wins(12, c2, 'Vieux');
    t.fc.ingest('T', { title: 'Camille', bottom: true, msgs: old }, opts);
    await sleep(100); // 最近 5 条：第一轮 3 条翻完，后两条 + 1 条后台在翻
    await sleep(90); // 第二轮翻完：3 条都是后台
    assert.strictEqual(t.fc.slowRun.size, 3, '3 个位置都是后台补翻');
    const before = t.sent.length;
    const fresh = msg(99, false, c2, 'Nouveau message');
    t.fc.ingest('T', { title: 'Camille', bottom: true, msgs: [...old, fresh] }, opts);
    assert.strictEqual(t.sent[before], 'Nouveau message', '新消息马上开始，不等后台');
    assert.strictEqual(t.aborted.length, 1, '让出一条后台补翻');
    assert(t.max <= 3, '加上新消息也不超过 3 条');
    await sleep(1);
    const yielded = t.fc.viewOf('T').items.find((x) => x.text === t.aborted[0]);
    assert.strictEqual(yielded.state, 'manual', '让出的那条照旧显示「翻译」');
    // 用户点了一条还在后台排着的：也马上开始
    const waiting = t.fc.viewOf('T').items.find((x) => x.state === 'manual' && x.text !== t.aborted[0]);
    assert(t.fc.manual('T', waiting.h));
    assert.strictEqual(t.sent[t.sent.length - 1], waiting.text, '用户点的马上开始');
    assert.strictEqual(t.aborted.length, 2);
    await idle(t.fc);
    assert(t.max <= 3);
    assert(t.fc.viewOf('T').items.every((x) => x.state === 'done' && !x.err), '让出的后来也翻好了');
    assert(t.sent.includes('慢:' + t.aborted[0]), '让出的回去重新翻');
  }
  // 3. 每分钟 20 条的上限挡下了最近 5 条：交给后台补，不占额度
  {
    let now = 1e12;
    const t = make();
    t.fc.deps.now = () => now;
    const c3 = '447700900123@c.us';
    t.fc.ingest('U', { title: 'Oliver', bottom: true, msgs: [] }, opts);
    t.fc.acc('U').minute = Array(18).fill(now);
    t.fc.ingest('U', { title: 'Oliver', bottom: true, msgs: wins(8, c3, 'Hey') }, opts);
    await idle(t.fc);
    assert.strictEqual(t.sent.filter((x) => !x.startsWith('慢:')).length, 2, '上限内的 2 条照常');
    assert.deepStrictEqual(t.sent.filter((x) => x.startsWith('慢:')), ['慢:Hey 7', '慢:Hey 6', '慢:Hey 5', '慢:Hey 2', '慢:Hey 1', '慢:Hey 0'], '挡下的 3 条和更早的都在后台补，最新的先翻');
    assert(t.fc.viewOf('U').items.every((x) => x.state === 'done'));
    assert.strictEqual(t.fc.acc('U').minute.length, 20, '后台补的不算额度');
  }
  // 4. 删号：正在后台补的停下，不再写回
  {
    const t = make(3, 200);
    t.fc.ingest('V', { title: 'Sofia', bottom: true, msgs: wins(14, '34612345678@c.us', 'Hola') }, opts);
    await sleep(450);
    assert(t.fc.slowRun.size > 0);
    t.fc.forget('V');
    await sleep(5);
    assert(t.aborted.length > 0, '删号时取消正在补的');
    await idle(t.fc);
    assert(!t.fc.accs.has('V'));
  }
  // 5. 默认是付费的（一次一条）：后台补翻照样用另外两个位置，同时最多 3 条
  {
    const t = make(1);
    t.fc.ingest('W', { title: 'Emily', bottom: true, msgs: wins(14, '12125550123@c.us', 'Hi') }, opts);
    await idle(t.fc);
    assert.strictEqual(t.maxFg, 1, '付费的一次一条');
    assert.strictEqual(t.max, 3, '加上后台补翻最多 3 条');
    assert(t.fc.viewOf('W').items.every((x) => x.state === 'done'));
  }
  // 6. 让出的那条取消还没回来时，另一条后台补翻出错（后台整体退回按钮）：让出的那条回来也退回「翻译」，能点，不停在「翻译中…」
  {
    const hang = new Map();
    const fc = new FloatCore({ parallel: () => 3, translate: (text, o = {}) => new Promise((res) => {
      if (!o.slow) return setTimeout(() => res({ text: `译:${text}` }), 5);
      hang.set(text, res);
      o.signal.addEventListener('abort', () => setTimeout(() => res({ error: '已取消', kind: 'cancel' }), 30), { once: true });
    }) });
    const c6 = '491701234567@c.us';
    const old = wins(8, c6, 'Alt');
    fc.ingest('Y', { title: 'Jonas', bottom: true, msgs: old }, opts);
    for (let i = 0; i < 100 && fc.slowRun.size < 3; i += 1) await sleep(5);
    assert.strictEqual(fc.slowRun.size, 3);
    fc.ingest('Y', { title: 'Jonas', bottom: true, msgs: [...old, msg(50, false, c6, 'Neu')] }, opts); // 让出 Alt 0（最后开始的）
    hang.get('Alt 2')({ error: '网络不通', kind: 'network' });
    await sleep(60);
    const it = fc.viewOf('Y').items.find((x) => x.text === 'Alt 0');
    assert.strictEqual(it.state, 'manual', '让出的那条退回「翻译」');
    assert(fc.manual('Y', it.h), '能点');
    hang.get('Alt 1')({ text: '译:Alt 1' });
  }
  // 7. 新消息说忙、等着重试时，不反复取消后台补翻
  {
    let busy = true;
    const t = make(1, 1000);
    const orig = t.fc.deps.translate;
    t.fc.deps.translate = (text, o = {}) => (!o.slow && busy ? Promise.resolve({ error: '让用户先翻', kind: 'busy' }) : orig(text, o));
    const c7 = '4369912345678@c.us';
    t.fc.ingest('Z', { title: 'Anna', bottom: true, msgs: [] }, opts);
    t.fc.acc('Z').minute = Array(19).fill(Date.now());
    t.fc.ingest('Z', { title: 'Anna', bottom: true, msgs: wins(10, c7, 'Hallo') }, opts);
    await sleep(2000);
    assert(t.aborted.length <= 1, `等着重试的不反复抢位置（取消了 ${t.aborted.length} 次）`);
    busy = false;
    for (let i = 0; i < 100 && (t.fc.running || t.fc.queue.length); i += 1) await sleep(50);
    assert(t.fc.viewOf('Z').items.every((x) => x.state === 'done'));
  }
  console.log('后台补翻同时 3 条、给新消息让位置自检通过');
}

// 最后 5 条没翻的照常自动翻，存着的不占名额；更早的有免费的路时在后台慢慢补（slow，现在没有），最新的先翻，不算额度；
// 没有免费服务商就留着「翻译」按钮；同一次运行里切走再切回也补；补的时候来了新消息先翻新的；用户点了马上翻
// 用免费服务商时收到的消息最多同时翻 3 条（shen 2026-10-29「提速做,同时做的仅限于免费 API」），付费的一次一条；
// 每条只算一次额度；说忙的那条过一会儿再来，不卡住别的
async function parallelAuto() {
  let par = 3;
  let now = 0;
  let max = 0;
  const order = [];
  let busyOnce = new Set();
  const fc = new FloatCore({ parallel: () => par, translate: async (text) => {
    if (busyOnce.has(text)) { busyOnce.delete(text); return { error: '让用户先翻', kind: 'busy' }; }
    now += 1; max = Math.max(max, now);
    await sleep(30);
    now -= 1;
    order.push(text);
    return { text: `译:${text}`, warn: [] };
  } });
  const idle = async () => { for (let i = 0; i < 300 && (fc.running || fc.queue.length); i += 1) await sleep(10); assert(!fc.running && !fc.queue.length); };
  const chat = '4915112345678@c.us';
  const opts = { auto: true, dailyCap: 500 };
  fc.ingest('P', { title: 'Lukas', bottom: true, msgs: [msg(0, false, chat)] }, opts);
  await idle();
  max = 0;
  const burst = [1, 2, 3, 4].map((i) => msg(i, false, chat));
  const t0 = Date.now();
  fc.ingest('P', { title: 'Lukas', bottom: true, msgs: [msg(0, false, chat), ...burst] }, opts);
  await idle();
  assert.strictEqual(max, 3, '最多同时 3 条');
  assert(Date.now() - t0 < 300, '4 条两轮翻完（不是一条一条）');
  assert.strictEqual(fc.viewOf('P').today, 5, '每条只算一次');
  // 付费的：一次一条
  par = 1;
  max = 0;
  fc.ingest('P', { title: 'Lukas', bottom: true, msgs: [msg(0, false, chat), ...burst, ...[5, 6, 7].map((i) => msg(i, false, chat))] }, opts);
  await idle();
  assert.strictEqual(max, 1);
  assert.deepStrictEqual(order.slice(-3), ['hola 5', 'hola 6', 'hola 7'], '按顺序');
  // 说忙的那条：别的先翻，它过一会儿再来
  par = 3;
  busyOnce = new Set(['hola 8']);
  const more = [8, 9].map((i) => msg(i, false, chat));
  fc.ingest('P', { title: 'Lukas', bottom: true, msgs: [msg(0, false, chat), ...burst, ...[5, 6, 7].map((i) => msg(i, false, chat)), ...more] }, opts);
  await idle();
  assert.deepStrictEqual(order.slice(-2), ['hola 9', 'hola 8']);
  assert(fc.viewOf('P').items.every((x) => x.state === 'done'));
  assert.strictEqual(fc.viewOf('P').today, 10);
  // 刚读到时文字还没显示全，下次读到的变了：还没开始翻的用新的，已经在翻的翻完再按新的翻
  {
    const got = [];
    let release;
    const fc2 = new FloatCore({ translate: (text) => { got.push(text); return new Promise((res) => { release = () => res({ text: `译:${text}`, warn: [] }); }); } });
    const a = msg(1, false, chat, 'Hallo');
    const b = msg(2, false, chat, 'Wart');
    fc2.ingest('Q', { title: 'Lukas', bottom: true, msgs: [] }, opts);
    fc2.ingest('Q', { title: 'Lukas', bottom: true, msgs: [a, b] }, opts);
    assert(fc2.ingest('Q', { title: 'Lukas', bottom: true, msgs: [{ ...a, text: 'Hallo, wie geht es?' }, { ...b, text: 'Warten Sie bitte' }] }, opts));
    release(); await sleep(5); release(); await sleep(5); release(); await sleep(5);
    // 已经在翻的那条：那次结果不要，按新文字再翻（长消息展开、客户改了消息，见 longFolded）
    assert.deepStrictEqual(got, ['Hallo', 'Warten Sie bitte', 'Hallo, wie geht es?'], '排着的用新的，在翻的翻完按新的再翻');
    assert.deepStrictEqual(fc2.viewOf('Q').items.map((x) => x.tr), ['译:Hallo, wie geht es?', '译:Warten Sie bitte']);
  }
  console.log('同时翻几条自检通过');
}

async function catchUpOlder() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-catchup-'));
  const store = new TrStore(dir);
  const sent = [];
  let free = true;
  let slowErr = '';
  const fc = new FloatCore({ store, retryMs: [20, 20, 20], translate: async (text, o = {}) => {
    if (o.slow && !free) return { error: '没有免费的翻译服务', kind: 'nofree' };
    if (o.slow && slowErr) { sent.push(`错:${text}`); return { error: '网络不通', kind: slowErr }; }
    sent.push(o.slow ? `慢:${text}` : text);
    return { text: `译:${text}`, warn: [] };
  } });
  const idle = async () => { for (let i = 0; i < 300 && (fc.running || fc.queue.length); i += 1) await sleep(10); assert(!fc.running && !fc.queue.length, '排着的都翻完了'); };
  const chat = '31612345678@c.us';
  const texts = ['Hi', 'Hello', 'Thank you', 'Then I have to wait till December', 'Did you get my message on Tuesday?', 'Oh, I see', 'OK, next order then', 'Can you send it to my husband?', 'Oohhh'];
  const msgs = texts.map((text, i) => ({ id: `false_${chat}_3EB${i}`, out: false, text }));
  const ck = hashOf('N', `chat|${chat}`);
  for (const t of texts.slice(5, 8)) store.put('N', ck, t, { tr: `存:${t}` });
  const opts = { auto: true, dailyCap: 500 };
  const fg = () => sent.filter((x) => !x.startsWith('慢:'));
  const bg = () => sent.filter((x) => x.startsWith('慢:'));
  fc.ingest('N', { title: 'Sanne', bottom: true, msgs }, opts);
  await idle();
  assert.deepStrictEqual(fg(), ['Hello', 'Thank you', 'Then I have to wait till December', 'Did you get my message on Tuesday?', 'Oohhh'], '存着的不占最近 5 条');
  assert.deepStrictEqual(bg(), ['慢:Hi'], '更早的用免费服务商在后台补，不等别的翻完');
  assert(fc.viewOf('N').items.every((x) => x.state === 'done'));
  assert.strictEqual(fc.viewOf('N').today, 5, '后台补翻不算额度');
  const late = { id: `false_${chat}_3EB9`, out: false, text: 'Are you there?' };
  fc.ingest('N', { title: 'Sanne', bottom: true, msgs: [...msgs, late] }, opts);
  await idle();
  assert.strictEqual(sent[sent.length - 1], 'Are you there?');
  assert.strictEqual(fc.viewOf('N').today, 6);
  // 没有免费的路：留着「翻译」按钮，不报错；之后有了，切走再切回就补上
  free = false;
  sent.length = 0;
  const chat2 = '4915112345678@c.us';
  const m2 = Array.from({ length: 8 }, (_, i) => ({ id: `false_${chat2}_3EC${i}`, out: false, text: `Hallo ${i}` }));
  fc.ingest('N', { title: 'Lukas', bottom: true, msgs: m2 }, opts);
  await idle();
  assert.deepStrictEqual(fc.viewOf('N').items.map((x) => [x.state, x.err]).slice(0, 4), [['manual', ''], ['manual', ''], ['manual', ''], ['done', '']]);
  free = true;
  sent.length = 0;
  fc.ingest('N', { title: 'Sanne', bottom: true, msgs: [...msgs, late] }, opts);
  fc.ingest('N', { title: 'Lukas', bottom: true, msgs: m2 }, opts);
  await idle();
  assert.deepStrictEqual(sent, ['Hallo 0', 'Hallo 1', 'Hallo 2'], '切回对话也补（没翻的不到 5 条，照常自动翻）');
  // 用户等不及点了排着的那条：马上翻
  sent.length = 0;
  const chat3 = '447700900123@c.us';
  const m3 = Array.from({ length: 9 }, (_, i) => ({ id: `false_${chat3}_3ED${i}`, out: false, text: `Hey ${i}` }));
  fc.ingest('N', { title: 'Oliver', bottom: true, msgs: m3 }, opts);
  assert(fc.manual('N', msgHash('N', m3[0].id)));
  await idle();
  assert.deepStrictEqual(fg().slice(0, 2), ['Hey 4', 'Hey 0'], '点了的插到最前面（正在翻的那条翻完就轮到它）');
  assert.deepStrictEqual(bg(), ['慢:Hey 3', '慢:Hey 2', '慢:Hey 1'], '后台补的最新的先翻，点了的那条不再走后台');
  // 免费服务商一直出错（网络不通）：每轮只试同时在翻的那几条，停一会儿再接着补；连着 4 轮（第一次 + 再补 3 轮）都失败，
  // 排着的都退回「翻译」按钮，不一条条去试
  slowErr = 'network';
  sent.length = 0;
  const chat5 = '12125550123@c.us';
  const m5 = Array.from({ length: 12 }, (_, i) => ({ id: `false_${chat5}_3EF${i}`, out: false, text: `Hello ${i}` }));
  fc.ingest('N', { title: 'Emily', bottom: true, msgs: m5 }, opts);
  await idle();
  const errs = sent.filter((x) => x.startsWith('错:'));
  // （这个号一分钟里已经自动翻了 20 多条：最近 5 条也被每分钟的上限挡下，一起交给后台，最新的先试）
  assert(errs.length >= 4 && errs.length <= 12 && errs[0] === '错:Hello 11', `每轮只试同时在翻的那几条，共 4 轮：${errs}`);
  assert.strictEqual(errs.filter((x) => x === '错:Hello 11').length, 4, '失败的那条每轮先试');
  assert.strictEqual(fc.bgFails, 0, '放弃后重新计数');
  assert(fc.viewOf('N').items.every((x) => (x.state === 'manual' || x.state === 'done') && !x.err), '退回「翻译」按钮，不报错');
  slowErr = '';
  // 自动关着打开对话，再打开自动：一样，存着的不占名额，更早的后台补
  sent.length = 0;
  const chat4 = '33612345678@c.us';
  const m4 = Array.from({ length: 8 }, (_, i) => ({ id: `false_${chat4}_3EE${i}`, out: false, text: `Bonjour ${i}` }));
  store.put('M', hashOf('M', `chat|${chat4}`), 'Bonjour 7', { tr: '存' });
  fc.ingest('M', { title: 'Camille', bottom: true, msgs: m4 }, { auto: false, dailyCap: 500 });
  fc.backfill('M', { dailyCap: 500 });
  await idle();
  assert.deepStrictEqual(fg(), ['Bonjour 2', 'Bonjour 3', 'Bonjour 4', 'Bonjour 5', 'Bonjour 6']);
  assert.deepStrictEqual(bg(), ['慢:Bonjour 1', '慢:Bonjour 0']);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('切到对话补翻更早的消息自检通过');
}

// 重新打开对话、重启软件后，翻译栏上以前的译文一条不少（shen 2026-10-28「后续打开页面，翻译的文本都一直在这」）：
// 页面只读最后 20 条（双方），聊着聊着翻译栏攒到 20 条译文；切走再切回、重启后，读不到的更早的译文按存的记录补回来，
// 不调模型；补回来的带着原文，能展开、能纠错；客户再发来照常接在后面
async function reopenKeepsAll() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-reopen-'));
  const sent = [];
  const make = () => {
    const store = new TrStore(dir);
    return { store, fc: new FloatCore({ store, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } }) };
  };
  const chat = '123456789012345@lid';
  const conv = [];
  for (let i = 0; i < 46; i += 1) conv.push({ id: `${i % 2 === 1}_${chat}_3EB${i}`, out: i % 2 === 1, text: `Message ${i}`, t: { h: 9, mi: i, at: 1700000000000 + i * 60000 } });
  const read = (n) => ({ title: 'Emma', bottom: true, msgs: conv.slice(0, n).slice(-20) });
  const opts = { auto: true, dailyCap: 500 };
  let { store, fc } = make();
  for (let n = 1; n <= 40; n += 1) { fc.ingest('R', read(n), opts); await sleep(2); }
  await sleep(20);
  const live = fc.viewOf('R').items.map((x) => [x.state, x.tr]);
  assert.strictEqual(live.length, 20, '聊着聊着翻译栏攒到 20 条');
  assert(live.every(([st]) => st === 'done'));
  // 切到别的对话再切回：20 条都在，不调模型
  fc.ingest('R', { title: 'Megan', bottom: true, msgs: [msg(1, false, '999@lid', 'Hi there')] }, opts);
  await sleep(20);
  sent.length = 0;
  fc.ingest('R', read(40), opts);
  await sleep(20);
  assert.deepStrictEqual(fc.viewOf('R').items.map((x) => [x.state, x.tr]), live, '切回对话：以前的译文一条不少');
  assert.deepStrictEqual(sent, [], '切回对话不调模型');
  // 重启：同样 20 条，按原来的顺序，不调模型
  store.flush();
  ({ store, fc } = make());
  fc.ingest('R', read(40), opts);
  await sleep(20);
  let items = fc.viewOf('R').items;
  assert.deepStrictEqual(items.map((x) => [x.state, x.tr]), live, '重启后：以前的译文一条不少、顺序不变');
  assert.deepStrictEqual(sent, [], '重启后不调模型');
  assert.deepStrictEqual(items.slice(0, 10).map((x) => x.text), Array.from({ length: 10 }, (_, i) => `Message ${i * 2}`), '补回来的带着原文（能展开）');
  assert.strictEqual(new Set(items.map((x) => x.h)).size, items.length, '重启后没有重复');
  assert.strictEqual(new Set(items.map((x) => x.text)).size, items.length, '读到的 20 条里的和记录里的同一条只出现一次');
  assert.strictEqual(items[0].t, '09:00', '补回来的带着时间');
  assert(fc.manual('R', items[0].h, true), '补回来的有原文，能纠错');
  await sleep(20);
  assert.deepStrictEqual(sent, ['Message 0'], '纠错按原文重翻');
  sent.length = 0;
  // 补回来的也能手动改，改了存住，再重启还在
  assert(fc.edit('R', items[0].h, '我改的'));
  store.flush();
  const raw = fs.readFileSync(path.join(dir, 'R', fs.readdirSync(path.join(dir, 'R'))[0]), 'utf8');
  assert(raw.includes('"text":"Message 0"'), '磁盘上存着原文');
  assert(!raw.includes('123456789012345'), '磁盘上不存号码');
  ({ store, fc } = make());
  fc.ingest('R', read(40), opts);
  assert.deepStrictEqual(fc.viewOf('R').items[0].tr, '我改的');
  // 客户接着发：接在后面，补回来的留在上面，最多 40 条
  for (let n = 41; n <= 46; n += 1) { fc.ingest('R', read(n), opts); await sleep(2); }
  await sleep(20);
  items = fc.viewOf('R').items;
  assert.strictEqual(items.length, 23);
  assert.deepStrictEqual(items.slice(-3).map((x) => x.tr), ['译:Message 40', '译:Message 42', '译:Message 44']);
  assert.strictEqual(new Set(items.map((x) => x.h)).size, items.length, '没有重复');
  assert.deepStrictEqual(sent, ['Message 40', 'Message 42', 'Message 44']);
  // 以前存的译文带【要点】那行（#240 之前的默认模式）：补回来时也去掉
  {
    const e = store.load('R', items[1].h && fc.viewOf('R').chatKey);
    const k = store.getView('R', fc.viewOf('R').chatKey)[1].k;
    e.data[k].tr = '译:Message 2\n【要点】客户问货';
    e.dirty = true;
    store.flush();
    const again = make();
    again.fc.ingest('R', read(46), opts);
    assert.strictEqual(again.fc.viewOf('R').items[1].tr, '译:Message 2', '补回来的译文也去掉【要点】');
  }
  // 不在的时候来了很多（接不上）：存的整张单子都比这次读到的早，照样补在上面
  store.flush();
  const more = [];
  for (let i = 46; i < 70; i += 1) more.push({ id: `false_${chat}_3EB${i}`, out: false, text: `Late ${i}`, t: { h: 10, mi: i - 10, at: 1700000000000 + i * 60000 } });
  ({ store, fc } = make());
  fc.ingest('R', { title: 'Emma', bottom: true, msgs: more.slice(-20) }, { auto: false, dailyCap: 500 });
  items = fc.viewOf('R').items;
  assert.strictEqual(items.length, 40);
  assert.deepStrictEqual(items.slice(19, 21).map((x) => [x.tr, x.text]), [['译:Message 44', 'Message 44'], ['', 'Late 50']]);
  assert.strictEqual(new Set(items.map((x) => x.h)).size, items.length, '接不上时也没有重复');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('重新打开对话、重启后译文一条不少自检通过');
}

// 自己发消息时翻译栏不动（shen 2026-10-28）：页面只读最后 20 条，自己每发一条，最老的客户消息就被挤出读的范围。
// 同一个对话里被挤出去的照样留着，列表不变、不推送、不重画；客户再发来才加在最后
async function sendNoJump() {
  const fc = new FloatCore({ translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
  const opts = { auto: false, dailyCap: 500 };
  // 20 条：客户 6 条，自己 14 条，客户的在前面
  let page = Array.from({ length: 20 }, (_, i) => msg(i, ![0, 1, 4, 8, 12, 15].includes(i)));
  const texts = () => fc.viewOf('S').items.map((x) => x.text);
  assert(fc.ingest('S', { title: 'Emma', msgs: page }, opts));
  const start = texts();
  assert.strictEqual(start.length, 6);
  let pushes = 0;
  for (let i = 0; i < 16; i++) {
    page = [...page.slice(1), msg(100 + i, true)]; // 发一条：最老的一条被挤出读的范围
    if (fc.ingest('S', { title: 'Emma', msgs: page }, opts)) pushes += 1;
    assert.deepStrictEqual(texts(), start, `发第 ${i + 1} 条后翻译栏的消息变了`);
  }
  assert.strictEqual(pushes, 0, '自己发消息不该让翻译栏重画');
  assert(page.every((m) => m.out), '这时读到的 20 条全是自己发的');
  // 客户回了一条：加在最后，前面的都还在
  page = [...page.slice(1), msg(200)];
  assert(fc.ingest('S', { title: 'Emma', msgs: page }, opts));
  assert.deepStrictEqual(texts(), [...start, 'hola 200']);
  // 换到别的对话再回来（和上次读到的接不上）：只显示这次读到的
  fc.ingest('S', { title: 'Max', msgs: [msg(1, false, '999@c.us')] }, opts);
  fc.ingest('S', { title: 'Emma', msgs: page }, opts);
  assert.deepStrictEqual(texts(), ['hola 200']);
  // 上次当成收到的、这次认出是自己发的（还在翻译中删不掉）：不留在列表上
  {
    let release;
    const fc2 = new FloatCore({ translate: () => new Promise((res) => { release = () => res({ text: '译', warn: [] }); }) });
    const a = { id: 'false_777@c.us_A', out: false, text: 'Hallo' };
    const b = { id: 'false_777@c.us_B', out: false, text: 'Bis morgen' };
    fc2.ingest('R', { title: 'Anna', msgs: [a, b] }, { auto: true, dailyCap: 500 });
    await sleep(5);
    fc2.manual('R', msgHash('R', b.id)); // b 排在 a 后面；先让 a 跑着
    fc2.ingest('R', { title: 'Anna', msgs: [a, { ...b, id: 'true_777@c.us_B', out: true }] }, { auto: true, dailyCap: 500 });
    assert.deepStrictEqual(fc2.viewOf('R').items.map((x) => x.text), ['Hallo']);
    fc2.ingest('R', { title: 'Anna', msgs: [{ ...b, id: 'true_777@c.us_B', out: true }, msg(1, true, '777@c.us')] }, { auto: true, dailyCap: 500 });
    assert.deepStrictEqual(fc2.viewOf('R').items.map((x) => x.text), ['Hallo'], '认出是自己发的那条不能被当成旧消息留下');
    release();
  }
  // 轻量号一次读到的超过 40 条：一条不少，发消息也不变
  const many = Array.from({ length: 60 }, (_, i) => msg(i, false, '555@c.us'));
  fc.ingest('M', { title: 'Big', msgs: many }, opts);
  assert(!fc.ingest('M', { title: 'Big', msgs: [...many.slice(1), msg(60, true, '555@c.us')] }, opts), '轻量号发消息也不重画');
  assert.strictEqual(fc.viewOf('M').items.length, 60);
  // 客户撤回了中间一条（没被挤出去，是不见了）：不留，也不会挪到前面
  const rv = [msg(1, false, '666@c.us'), msg(2, false, '666@c.us'), msg(3, false, '666@c.us'), msg(4, true, '666@c.us')];
  fc.ingest('V', { title: 'Rev', msgs: rv }, opts);
  fc.ingest('V', { title: 'Rev', msgs: [rv[0], rv[2], rv[3]] }, opts);
  assert.deepStrictEqual(fc.viewOf('V').items.map((x) => x.text), ['hola 1', 'hola 3']);
  console.log('发消息时翻译栏不动自检通过');
}

// 页面说不清停在哪（bottom 是 null）：靠消息时间、和上次读到的接不接得上，认出是往上翻了（@lid 对话）
function scrollNoBottom() {
  const opts = { auto: false, dailyCap: 500 };
  const lid = '98765432101234@lid';
  const at = (i) => Date.parse('2026-03-02T08:00:00Z') + i * 60000;
  const all = (timed) => Array.from({ length: 120 }, (_, i) => ({ ...msg(i, i % 3 !== 0, lid), ...(timed ? { t: { h: 8, mi: i % 60, at: at(i) } } : {}) }));
  for (const timed of [true, false]) {
    const fc = new FloatCore({ translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
    const list = all(timed);
    const read = (end) => ({ title: 'Amanda Hardy', msgs: list.slice(end - 20, end), bottom: null });
    const texts = () => fc.viewOf('N').items.map((x) => x.text);
    fc.ingest('N', read(120), opts);
    const start = texts();
    // 有时间的：一直翻到最早也认得出；没时间的：只认得出和上次读到的接得上的那一段
    const ends = timed ? [115, 100, 80, 60, 40, 20, 60, 100, 119] : [115, 110, 105, 101];
    for (const e of ends) {
      assert(!fc.ingest('N', read(e), opts), `${timed ? '有' : '没'}时间，翻到 ${e} 时翻译栏不该重画`);
      assert.deepStrictEqual(texts(), start, `${timed ? '有' : '没'}时间，翻到 ${e} 时翻译栏变了`);
    }
    assert(!fc.ingest('N', read(120), opts));
    assert.deepStrictEqual(texts(), start);
  }
  // 最新一条被删了（页面上不见了）：停在最下面就照常用；说不清在哪时，客户再发来一条也照常加上，不会卡住
  {
    const fc = new FloatCore({ translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
    const list = all(true);
    const texts = () => fc.viewOf('D').items.map((x) => x.text);
    fc.ingest('D', { title: 'A', msgs: list.slice(100, 120), bottom: true }, opts);
    // 最后一条（自己发的 119）删了，页面往前多露出一条客户的 99：停在最下面，这次读到的照常用
    assert(fc.ingest('D', { title: 'A', msgs: list.slice(99, 119), bottom: true }, opts));
    assert.strictEqual(texts()[0], 'hola 99');
    const fc2 = new FloatCore({ translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
    fc2.ingest('E', { title: 'A', msgs: list.slice(100, 120), bottom: null }, opts);
    const next = { ...msg(500, false, lid), t: { h: 10, mi: 0, at: at(200) } };
    assert(fc2.ingest('E', { title: 'A', msgs: [...list.slice(100, 118), list[119], next].slice(-20), bottom: null }, opts));
    assert.strictEqual(fc2.viewOf('E').items.slice(-1)[0].text, 'hola 500');
    // 页面把位置认错了（说不在最下面），但读到了更新的消息：照常加上，不冻住
    const later = { ...msg(501, false, lid), t: { h: 10, mi: 1, at: at(201) } };
    assert(fc2.ingest('E', { title: 'A', msgs: [...list.slice(102, 118), list[119], later], bottom: false }, opts));
    assert.strictEqual(fc2.viewOf('E').items.slice(-1)[0].text, 'hola 501');
    // 换了对话：照常显示新对话的
    fc2.ingest('E', { title: 'B', msgs: [msg(1, false, '111222333444555@lid')], bottom: false }, opts);
    assert.deepStrictEqual(fc2.viewOf('E').items.map((x) => x.text), ['hola 1']);
  }
  console.log('说不清停在哪时翻译栏也不变自检通过');
}

// 登录团队后：“没登录 / 没开通”失败的自动重翻；别的原因失败的不动；照每天上限；别的对话里的忘掉；纠错失败的恢复原译文
async function keyRetry() {
  const now = Date.parse('2026-10-24T10:00:00Z');
  let mode = 'nologin';
  const sent = [];
  const fc = new FloatCore({ now: () => now, translate: async (text) => {
    sent.push(text);
    if (mode === 'nologin') {
      if (text.includes('quota')) return { error: '本月翻译额度用完了，请找管理员', kind: 'quota' };
      if (text.includes('setup')) return { error: '翻译还没开通，请找管理员在来财 设置 › WAswitch 填密钥', kind: 'config' };
      return { error: '先登录团队才能翻译', kind: 'auth' };
    }
    return { text: `译:${text}`, warn: [] };
  } });
  // 另一个对话先失败一条，然后切走
  fc.ingest('K', { title: 'old', msgs: [msg(1, false, '900@c.us', 'old chat')] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  const msgs = [msg(1, false, '901@c.us', 'a'), msg(2, false, '901@c.us', 'b quota'), msg(3, false, '901@c.us', 'c'), msg(4, false, '901@c.us', 'd setup')];
  fc.ingest('K', { title: 'Emma', msgs }, { auto: true, dailyCap: 500 });
  await sleep(20);
  let items = fc.viewOf('K').items;
  assert.deepStrictEqual(items.map((x) => x.state), ['error', 'error', 'error', 'error']);
  assert(!('errPid' in items[0]), '报错不再带服务商');
  mode = 'ok';
  sent.length = 0;
  // match 不认：不重翻
  assert.deepStrictEqual(fc.retryKeyErrors({ dailyCap: 500, match: () => false }), []);
  // 只认 auth（默认）：没开通那条不动
  assert.deepStrictEqual(fc.retryKeyErrors({ dailyCap: 500 }), ['K']);
  await sleep(20);
  assert.deepStrictEqual(sent.sort(), ['a', 'c']);
  items = fc.viewOf('K').items;
  assert.deepStrictEqual(items.map((x) => x.state), ['done', 'error', 'done', 'error']);
  // 登录后（translate-ipc 的 retryCloudErrors）：auth、config 都重翻，额度用完那条不动
  sent.length = 0;
  assert.deepStrictEqual(fc.retryKeyErrors({ dailyCap: 500, kinds: ['auth', 'config'], match: () => true }), ['K']);
  await sleep(20);
  assert.deepStrictEqual(sent, ['d setup']);
  items = fc.viewOf('K').items;
  assert.deepStrictEqual(items.map((x) => x.state), ['done', 'error', 'done', 'done']);
  assert.strictEqual(items[0].tr, '译:a');
  assert.strictEqual(items[1].err, '本月翻译额度用完了，请找管理员');
  // 切回之前的对话：失败的那条按新消息补翻
  sent.length = 0;
  fc.ingest('K', { title: 'old', msgs: [msg(1, false, '900@c.us', 'old chat')] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['old chat']);
  assert.strictEqual(fc.viewOf('K').items[0].tr, '译:old chat');
  // 每天上限到了：不重翻，旧报错也不再显示，退回“翻译”按钮
  const fc2 = new FloatCore({ now: () => now, translate: async () => ({ error: '先登录团队才能翻译', kind: 'auth' }) });
  fc2.ingest('L', { title: 'x', msgs: [msg(1, false, '902@c.us'), msg(2, false, '902@c.us')] }, { auto: true, dailyCap: 3 });
  await sleep(20);
  let n = 0;
  fc2.deps.translate = async (text) => { n += 1; return { text: `译:${text}`, warn: [] }; };
  fc2.retryKeyErrors({ dailyCap: 3, match: () => true });
  await sleep(20);
  assert.strictEqual(n, 1);
  assert.deepStrictEqual(fc2.viewOf('L').items.map((x) => [x.state, x.err]), [['done', ''], ['manual', '']]);
  assert.strictEqual(fc2.viewOf('L').paused, 'day');
  // 纠错失败（登录失效）：原译文恢复，不再请求
  const fc3 = new FloatCore({ now: () => now, translate: async (text, o) => (o.fix ? { error: '团队登录失效，请重新登录', kind: 'auth' } : { text: `译:${text}`, warn: [] }) });
  fc3.ingest('M', { title: 'x', msgs: [msg(1, false, '903@c.us')] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  const hm = fc3.viewOf('M').items[0].h;
  fc3.manual('M', hm, true);
  await sleep(20);
  assert.strictEqual(fc3.viewOf('M').items[0].state, 'error');
  fc3.deps.translate = async () => { throw new Error('不该再请求'); };
  fc3.retryKeyErrors({ dailyCap: 500, match: () => true });
  assert.deepStrictEqual([fc3.viewOf('M').items[0].state, fc3.viewOf('M').items[0].tr], ['done', '译:hola 1']);
  console.log('登录团队后自动重翻自检通过');
}

// 译文显示在消息下面、往上翻聊天记录（1.0.4 bug 检查第 3 条）：屏幕上看得到的旧消息（history）
// 存过的显示译文，没翻过的只给按钮、不自动翻；点了才翻，上下文用它前面的；翻译栏（view）不动；之后正常读到时接着用
async function scrolledHistory() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore, textKey } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-hist-'));
  try {
    const store = new TrStore(dir);
    const chat = '910@c.us';
    const old = Array.from({ length: 30 }, (_, i) => msg(i, i % 7 === 3, chat, `frage ${i}`));
    const ck = hashOf('H', `chat|${chat}`);
    store.putKey('H', ck, textKey('frage 1'), { tr: '存:1', text: 'frage 1' });
    const sent = [];
    let fail = false;
    const fc = new FloatCore({ store, translate: async (text, o = {}) => {
      sent.push({ text, ctx: (o.context || []).map((m) => m.text) });
      return fail ? { error: '先登录团队才能翻译', kind: 'auth' } : { text: `译:${text}`, warn: [] };
    } });
    // 停在最下面：最后 20 条（双方）
    fc.ingest('H', { title: 'Emma', msgs: old.slice(-20), bottom: true }, { auto: true, dailyCap: 500 });
    await sleep(20);
    const autoSent = sent.length;
    const viewBefore = fc.viewOf('H').items.map((x) => x.h).join();
    // 往上翻：这次读数（最后 20 条已经是更早的）照旧不用
    assert.strictEqual(fc.ingest('H', { title: 'Emma', msgs: old.slice(0, 20), bottom: false }, { auto: true, dailyCap: 500 }), false);
    const vis = old.slice(0, 12);
    const hist = fc.history('H', vis);
    await sleep(20);
    assert.strictEqual(sent.length, autoSent, '往上翻不自动翻');
    const st = (i) => hist.get(msgHash('H', old[i].id));
    assert.strictEqual(st(1).state, 'done');
    assert.strictEqual(st(1).tr, '存:1');
    assert.strictEqual(st(0).state, 'manual');
    assert.strictEqual(st(3), undefined, '自己发的不放');
    assert.strictEqual(fc.viewOf('H').items.map((x) => x.h).join(), viewBefore, '翻译栏不动');
    // 再看一次：同一条，不重新查
    assert.strictEqual(fc.history('H', vis).get(msgHash('H', old[0].id)), st(0));
    // 点「翻译」：上下文是它前面看得到的几条（双方）
    assert(fc.manual('H', msgHash('H', old[8].id)));
    await sleep(20);
    assert.strictEqual(sent.length, autoSent + 1);
    assert.deepStrictEqual(sent[sent.length - 1], { text: 'frage 8', ctx: ['frage 0', 'frage 1', 'frage 2', 'frage 3', 'frage 4', 'frage 5', 'frage 6', 'frage 7'] });
    assert.strictEqual(st(8).state, 'done');
    assert.strictEqual(store.get('H', ck, 'frage 8').tr, '译:frage 8', '点过的存盘');
    // 气泡译文的编辑小窗：往上翻看到的旧消息也能改、纠错、采用建议，entry 能找到（不带 data-id）
    const h8 = msgHash('H', old[8].id);
    const e8 = fc.entry('H', h8);
    assert.strictEqual(e8.tr, '译:frage 8');
    assert.strictEqual(e8.orig, true);
    assert(Array.isArray(e8.rows) && e8.rows[0][0] === '翻译时间', '有翻译信息');
    assert(!JSON.stringify(e8).includes('@c.us'), 'entry 不带 data-id');
    assert.strictEqual(fc.entry('H', 'ffffffffffffffff'), null);
    assert(fc.edit('H', h8, '改:8'), '旧消息能改');
    assert.strictEqual(fc.entry('H', h8).edited, true);
    assert.strictEqual(store.get('H', ck, 'frage 8').tr, '改:8', '改的存盘');
    assert(fc.manual('H', h8, true));
    assert(['queued', 'running'].includes(fc.entry('H', h8).state), '纠错中');
    await sleep(20);
    assert.strictEqual(fc.entry('H', h8).suggest, '译:frage 8', '改过的再纠错只给建议');
    assert.strictEqual(fc.entry('H', h8).tr, '改:8');
    assert(fc.suggestion('H', h8, true), '旧消息能采用建议');
    assert.strictEqual(fc.entry('H', h8).tr, '译:frage 8');
    assert.strictEqual(fc.entry('H', h8).fixed, true);
    // 纠错失败：原来的译文还在（消息下面照旧显示译文，见 translate-ipc.js 的 inlineEntry），entry 带报错
    fail = true;
    fc.manual('H', h8, true);
    await sleep(20);
    assert.strictEqual(fc.entry('H', h8).state, 'error');
    assert.strictEqual(fc.entry('H', h8).tr, '译:frage 8');
    assert.deepStrictEqual([fc.entry('H', h8).err, 'errPid' in fc.entry('H', h8)], ['先登录团队才能翻译', false]);
    fail = false;
    fc.retryKeyErrors({ dailyCap: 500, match: () => true });
    assert.strictEqual(fc.entry('H', h8).state, 'done');
    // 没登录失败的：登录后退回按钮，不自动重翻
    fail = true;
    fc.manual('H', msgHash('H', old[9].id));
    await sleep(20);
    assert.strictEqual(st(9).state, 'error');
    fail = false;
    const n = sent.length;
    assert.deepStrictEqual(fc.retryKeyErrors({ dailyCap: 500, match: () => true }), ['H']);
    await sleep(20);
    assert.strictEqual(st(9).state, 'manual');
    assert.strictEqual(sent.length, n);
    // 往上翻看过的这条之后被正常读到（比如新开对话读到了）：接着用，不重翻
    const fc2h = msgHash('H', old[11].id);
    fc.manual('H', fc2h);
    await sleep(20);
    const m = sent.length;
    fc.ingest('H', { title: 'Emma', msgs: old.slice(0, 20), bottom: true }, { auto: true, dailyCap: 500 });
    await sleep(20);
    assert.strictEqual(fc.viewOf('H').items.find((x) => x.h === fc2h).tr, '译:frage 11');
    assert(!sent.slice(m).some((x) => x.text === 'frage 11'), '看过的不重翻');
    // 往上翻时新来的客户消息先在屏幕上见过（还是「翻译」按钮）：回到最下面照常自动翻
    const newer = msg(500, false, chat, 'frage neu');
    fc.history('H', [newer]);
    await sleep(20);
    assert(!sent.some((x) => x.text === 'frage neu'), '只在屏幕上见过时不翻');
    fc.ingest('H', { title: 'Emma', msgs: [...old.slice(0, 19), newer], bottom: true }, { auto: true, dailyCap: 500 });
    await sleep(20);
    assert(sent.some((x) => x.text === 'frage neu'), '回到最下面照常自动翻');
    // 最多记 HIST_MAX 条
    const many = Array.from({ length: 200 }, (_, i) => msg(1000 + i, false, '911@c.us', `x ${i}`));
    for (let i = 0; i < many.length; i += 40) fc.history('H', many.slice(i, i + 40));
    assert(fc.accs.get('H').hist.size <= 150);
    console.log('往上翻看到的旧消息自检通过');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 译文存盘：切走再切回、重启后直接显示，不再调模型；手动改的也存；删号也保留
// 时间、数字、表情这类没有文字的消息不翻；存着的旧译文显示时去掉以前默认模式加的【要点】那行（shen 2026-10-28）
async function noWordsGist() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const { noWords, dropGist } = require('../src/floatcore');
  for (const t of ['08:02', '28-1', '+1 (555) 010-2233', '👍👍', '12/03/2026', '...', '$120']) assert(noWords(t), t);
  for (const t of ['ok', 'And ok…', '谢谢', 'Größe M', '2 wigs']) assert(!noWords(t), t);
  assert.strictEqual(dropGist('谢谢，请发送发票\n\n【要点】客户要求发送发票'), '谢谢，请发送发票');
  assert.strictEqual(dropGist('第一行\n第二行\n【要点】客户确认'), '第一行\n第二行');
  assert.strictEqual(dropGist('【要点】只有这一行'), '【要点】只有这一行');
  assert.strictEqual(dropGist('普通译文'), '普通译文');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-'));
  const store = new TrStore(dir);
  const sent = [];
  const fc = new FloatCore({ store, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } });
  const chat = '777@c.us';
  const ck = hashOf('G', `chat|${chat}`);
  store.put('G', ck, 'Thanks, please send the invoice', { tr: '谢谢，请发送发票\n\n【要点】客户要求发送发票' });
  store.put('G', ck, 'Paid', { tr: '已付\n【要点】我自己写的', edited: true });
  const msgs = [msg(1, false, chat, 'Thanks, please send the invoice'), msg(2, false, chat, 'Paid'), msg(3, false, chat, '08:02'),
    msg(4, false, chat, '28-1'), msg(5, false, chat, 'And ok…')];
  fc.ingest('G', { title: 'g', msgs }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['And ok…'], '时间、编号不翻，存过的不再翻');
  const items = fc.viewOf('G').items;
  assert.deepStrictEqual(items.map((x) => [x.state, x.tr]), [['done', '谢谢，请发送发票'], ['done', '已付\n【要点】我自己写的'], ['skip', ''], ['skip', ''], ['done', '译:And ok…']]);
  // 中文原文不翻（shen 2026-11-02）：不自动翻、不占额度、不给「翻译」按钮；自己发的也不翻；其他语言照常
  {
    const sent2 = [];
    const f2 = new FloatCore({ translate: async (text) => { sent2.push(text); return { text: `译:${text}`, warn: [] }; } });
    const c2 = '888@c.us';
    const zh = [msg(1, false, c2, '好的，我明天付款'), msg(2, false, c2, '好'), msg(3, false, c2, 'ok 好的'), msg(4, false, c2, 'Hola, ¿cuánto cuesta?'),
      msg(5, true, c2, 'Hello, the price is 10 EUR'), msg(6, false, c2, 'Mi pedido de 订单 12345'), msg(7, false, c2, 'こんにちは、ありがとう')];
    f2.ingest('Z', { title: 'z', msgs: zh }, { auto: true, dailyCap: 500 });
    await sleep(20);
    assert.deepStrictEqual(sent2, ['Hola, ¿cuánto cuesta?', 'Mi pedido de 订单 12345', 'こんにちは、ありがとう'], '中文和自己发的不翻，其他语言照常翻');
    const zi = f2.viewOf('Z').items;
    assert.deepStrictEqual(zi.slice(0, 3).map((x) => x.state), ['skip', 'skip', 'skip']);
    assert(!f2.manual('Z', zi[0].h), '中文消息没有翻译按钮');
    // 中文夹英文行业词、型号还是中文（汉字数不少于外文单词数）；外文夹一两个汉字照常翻；链接里的英文不算
    const { isChinese } = require('../src/langdetect');
    for (const t of ['请发 invoice 给我', 'iPhone 15 Pro Max 有货吗', '订单号 ABC12345 已发', '價格多少？', '看这个 https://x.com/lace-front-wig 好看吗']) assert(isChinese(t), t);
    for (const t of ['Mi pedido de 订单 12345', 'Please send the invoice', 'こんにちは', '안녕하세요', '12345']) assert(!isChinese(t), t);
    // 消息下面：中文不翻的不显示翻译按钮；语音转出来的中文要把转出来的字显示出来
    assert.strictEqual(inlineEntry(zi[0]), null);
    assert.deepStrictEqual(inlineEntry({ state: 'skip', voice: 5, text: '好的，我明天付款' }), { k: 'done', t: '', s: '好的，我明天付款' });
    // 语音：先原文（s），再译文（t）；翻译中、翻译失败、等着点「翻译」时原文也在
    assert.deepStrictEqual(inlineEntry({ state: 'done', voice: 5, text: 'Can you ship on Monday?', tr: '周一能发货吗？', warn: [] }), { k: 'done', t: '周一能发货吗？', s: 'Can you ship on Monday?' });
    assert.deepStrictEqual(inlineEntry({ state: 'running', voice: 5, text: 'Can you ship on Monday?' }), { k: 'busy', t: '翻译中…', s: 'Can you ship on Monday?' });
    assert.deepStrictEqual(inlineEntry({ state: 'error', voice: 5, text: 'Hi', err: '网络不通' }), { k: 'error', t: '网络不通', b: '重试', s: 'Hi' });
    assert.deepStrictEqual(inlineEntry({ state: 'manual', voice: 5, text: 'Hi' }), { k: 'manual', b: '翻译', s: 'Hi' });
    assert.deepStrictEqual(inlineEntry({ state: 'running', voice: 5, text: '' }), { k: 'busy', t: '转文字中…' }, '还没转出来的没有原文');
    assert.deepStrictEqual(inlineEntry({ state: 'done', text: 'Hi', tr: '你好', warn: [] }), { k: 'done', t: '你好' }, '文字消息原文就在气泡里，不再带');
    // 语音中英混说要翻；只有中文的不翻（文字消息照旧按「汉字不少于外文单词」算中文）
    const { noTrVoice } = require('../src/floatcore');
    assert(!noTrVoice('测试测试进行测试，语音测试今天吃了吗？ I want to have a happy day.'), '中英混说的语音要翻');
    assert(noTrVoice('好的，我明天付款 12345'), '只有中文的语音不翻');
    assert(!noTrVoice('请发 invoice 给我'));
    assert.strictEqual(inlineEntry({ state: 'skip', voice: 5, text: '' }), null);
    // 往上翻时看到的中文旧消息也一样
    const hs = f2.history('Z', [msg(20, false, c2, '谢谢你')]);
    assert.strictEqual([...hs.values()][0].state, 'skip');
  }
  // 不翻的：点不了翻译、改不了
  assert(!fc.manual('G', items[2].h));
  assert(!fc.edit('G', items[2].h, 'x'));
  // 用户自己的「收到」模式要要点：存着的要点不删；客户原文里本来就有【要点】也不删
  let keep = true;
  const fc2 = new FloatCore({ store, keepGist: () => keep, translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
  store.put('G', ck, 'The client wrote this【要点】', { tr: '客户\n【要点】原文就有' });
  fc2.ingest('G', { title: 'g', msgs: [msg(1, false, chat, 'Thanks, please send the invoice')] }, { auto: false, dailyCap: 500 });
  assert.strictEqual(fc2.viewOf('G').items[0].tr, '谢谢，请发送发票\n\n【要点】客户要求发送发票');
  keep = false;
  const fc3 = new FloatCore({ store, keepGist: () => keep, translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
  fc3.ingest('G', { title: 'g', msgs: [msg(9, false, chat, 'The client wrote this【要点】')] }, { auto: false, dailyCap: 500 });
  assert.strictEqual(fc3.viewOf('G').items.at(-1).tr, '客户\n【要点】原文就有');
  fs.rmSync(dir, { recursive: true, force: true });
}

async function persisted() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { TrStore } = require('../src/trstore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trstore-'));
  const sent = [];
  const make = () => {
    const store = new TrStore(dir);
    return { store, fc: new FloatCore({ store, translate: async (text) => { sent.push(text); return { text: `译:${text}`, warn: [] }; } }) };
  };
  let { store, fc } = make();
  const msgs = [msg(1, false, '555@c.us', 'hello'), msg(2, false, '555@c.us', 'bye')];
  fc.ingest('P', { title: 'p', msgs }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['hello', 'bye']);
  assert(fc.edit('P', msgHash('P', msgs[1].id), '再见（我改的）'));
  store.flush();
  const files = fs.readdirSync(path.join(dir, 'P')).filter((f) => f !== '_chats.json'); // _chats：别名表和最近消息索引
  assert.strictEqual(files.length, 1);
  const meta = fs.readFileSync(path.join(dir, 'P', '_chats.json'), 'utf8');
  assert(!meta.includes('555') && !meta.includes('hello'), '别名表和索引里只有 hash');
  const raw = fs.readFileSync(path.join(dir, 'P', files[0]), 'utf8');
  // 只查号码本身（555@），时间戳里碰巧有 555 不算
  assert(raw.includes('"text":"hello"') && !raw.includes('555@'), '磁盘上存原文，不存号码');
  // 重启：同样的消息（编号变了也认得出）直接显示，不调模型
  ({ store, fc } = make());
  sent.length = 0;
  const again = [{ ...msg(7, false, '555@c.us', 'hello') }, msg(2, false, '555@c.us', 'bye'), msg(3, false, '555@c.us', 'new one')];
  fc.ingest('P', { title: 'p', msgs: again }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['new one']);
  const items = fc.viewOf('P').items;
  assert.deepStrictEqual(items.map((x) => [x.state, x.tr, x.edited]), [['done', '译:hello', false], ['done', '再见（我改的）', true], ['done', '译:new one', false]]);
  // 别的对话里同样的话不串
  fc.ingest('P', { title: 'q', msgs: [msg(1, false, '666@c.us', 'hello')] }, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(sent, ['new one', 'hello']);
  fc.forget('P');
  assert.strictEqual(fs.readdirSync(path.join(dir, 'P')).filter((f) => f !== '_chats.json').length, 2, '删号不删存的译文');
  fs.rmSync(dir, { recursive: true, force: true });
  // 存哪（同步判断，不调 PowerShell）：Windows 上 D:\WAswitch 已经存在（安装包确认 D 盘是本机硬盘后才建）并且写得进去才放 D 盘，
  // 否则回到 C（userData）；软件自己不建 D:\WAswitch；Mac 不变。旧文件只从 C 搬到 D，选了 C 时 D 盘的一个都不动
  const { pickDir, migrate, dirInfo } = require('../src/trstore');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trdir-'));
  const oldDir = path.join(base, 'old');
  const dRoot = path.join(base, 'D', 'WAswitch');
  const dDir = path.join(dRoot, 'translations');
  assert.strictEqual(pickDir(oldDir, { platform: 'darwin', root: dRoot }), oldDir, 'Mac 不变');
  assert.strictEqual(pickDir(oldDir, { platform: 'win32', root: dRoot }), oldDir, 'D:\\WAswitch 不存在就用 C');
  assert(!fs.existsSync(dRoot), '软件自己不建 D:\\WAswitch（没有它就可能是 U 盘）');
  fs.mkdirSync(dRoot, { recursive: true });
  assert.strictEqual(pickDir(oldDir, { platform: 'win32', root: dRoot }), dDir, '根目录在、写得进去就放 D');
  assert(fs.statSync(dDir).isDirectory());
  assert.deepStrictEqual(fs.readdirSync(dDir), [], '探测用的临时文件删干净');
  fs.writeFileSync(path.join(base, 'file'), '');
  assert.strictEqual(pickDir(oldDir, { platform: 'win32', root: path.join(base, 'file') }), oldDir, '根目录是个文件，写不进去就用 C');
  fs.mkdirSync(path.join(base, 'ro'));
  fs.writeFileSync(path.join(base, 'ro', 'translations'), '');
  assert.strictEqual(pickDir(oldDir, { platform: 'win32', root: path.join(base, 'ro') }), oldDir, 'translations 建不了就用 C');
  fs.rmSync(dRoot, { recursive: true, force: true });
  // 选了 C 时（D 盘暂时打不开）：D 盘的译文一个都不动，也不往 C 搬（审计第 3 条的回归）
  fs.mkdirSync(path.join(dDir, 'A'), { recursive: true });
  fs.writeFileSync(path.join(dDir, 'A', 'c0.json'), '{"k":0}');
  fs.mkdirSync(path.join(oldDir, 'A'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'A', 'c9.json'), '{"k":9}');
  const gone = path.join(base, 'D-gone');
  assert.strictEqual(pickDir(oldDir, { platform: 'win32', root: path.join(gone, 'WAswitch') }), oldDir);
  assert.strictEqual(fs.readFileSync(path.join(dDir, 'A', 'c0.json'), 'utf8'), '{"k":0}', '选了 C，D 盘的不动');
  assert.strictEqual(fs.readFileSync(path.join(oldDir, 'A', 'c9.json'), 'utf8'), '{"k":9}', '选了 C，C 盘新存的留着');
  fs.rmSync(path.join(base, 'D'), { recursive: true, force: true });
  fs.rmSync(oldDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(oldDir, 'A'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'A', 'c1.json'), '{"k":1}');
  fs.writeFileSync(path.join(oldDir, 'A', 'c2.json'), '{"k":"old"}');
  fs.mkdirSync(path.join(dDir, 'A'), { recursive: true });
  fs.writeFileSync(path.join(dDir, 'A', 'c2.json'), '{"k":"new"}');
  assert.strictEqual(migrate(oldDir, dDir), 2);
  assert.strictEqual(fs.readFileSync(path.join(dDir, 'A', 'c1.json'), 'utf8'), '{"k":1}');
  assert.strictEqual(fs.readFileSync(path.join(dDir, 'A', 'c2.json'), 'utf8'), '{"k":"new"}');
  assert(!fs.existsSync(oldDir), '搬完删掉旧的');
  assert.strictEqual(migrate(oldDir, dDir), 0);
  assert.strictEqual(migrate(dDir, dDir), 0);
  // 搬家合并别名表 _chats.json：alias、seen 没有 at，按表合，目标那份为准
  const mA = path.join(base, 'mfrom');
  const mB = path.join(base, 'mto');
  fs.mkdirSync(path.join(mA, 'M'), { recursive: true });
  fs.mkdirSync(path.join(mB, 'M'), { recursive: true });
  fs.writeFileSync(path.join(mA, 'M', '_chats.json'), JSON.stringify({ alias: { A: 'B', X: 'old' }, seen: { h1: 'B' } }));
  fs.writeFileSync(path.join(mB, 'M', '_chats.json'), JSON.stringify({ alias: { C: 'D', B: 'Z', X: 'new' }, seen: { h2: 'D' } }));
  assert.strictEqual(migrate(mA, mB), 1);
  const merged = JSON.parse(fs.readFileSync(path.join(mB, 'M', '_chats.json'), 'utf8'));
  assert.deepStrictEqual(merged.alias, { A: 'Z', C: 'D', B: 'Z', X: 'new' }, '两边的别名都在；A→B 接上目标的 B→Z 压平成 A→Z；两边冲突留目标的');
  assert.deepStrictEqual(merged.seen, { h2: 'D', h1: 'B' }, '两边见过的都在');
  // 关于页显示的大小：只算每个号文件夹里的 .json
  fs.writeFileSync(path.join(dDir, 'A', 'note.txt'), 'xxxxxxxx');
  assert.deepStrictEqual(await dirInfo(dDir), { bytes: 7 + 11, files: 2 });
  assert.deepStrictEqual(await dirInfo(path.join(base, 'nope')), { bytes: 0, files: 0 });
  // 换位置：没写盘的先写到旧位置，之后读写新位置
  const st = new TrStore(oldDir);
  st.put('A', 'c9', 'hi', { tr: '你好' });
  st.setDir(dDir);
  assert(fs.existsSync(path.join(oldDir, 'A', 'c9.json')), '换位置前写盘');
  assert.strictEqual(st.get('A', 'c9', 'hi'), null, '新位置没有这条');
  assert.strictEqual(st.get('A', 'c1', 'x'), null);
  assert(st.load('A', 'c1').data.k === 1, '新位置读得到');
  fs.rmSync(base, { recursive: true, force: true });
  console.log('译文存盘自检通过');

  // 轻量号：不读网页，直接用后台进程推来的当前对话；图片、语音的类型标签不翻，带说明文字的只翻说明
  const jid = '4915112345678@s.whatsapp.net';
  assert.strictEqual(fromLite(null, null).why, 'nochat');
  assert.strictEqual(fromLite({ jid: 'other@s.whatsapp.net', messages: [] }, jid).why, 'wait', '刚点开、还没推过来');
  const lv = { jid, title: '', chats: [{ jid, name: '' }], messages: [
    { id: 'A1', me: false, ts: 1761559200, text: 'Hallo, ist das noch verfügbar?' },
    { id: 'A2', me: true, ts: 1761559260, text: 'Ja' },
    { id: 'A3', me: false, ts: 1761559320, text: '[图片]' },
    { id: 'A4', me: false, ts: 1761559380, text: '[图片] Wie dieses hier' },
    { id: 'A_5', me: false, ts: 1761559440, text: '[ok] danke' },
  ] };
  const lr = fromLite(lv, jid);
  assert(lr.ok);
  assert.strictEqual(lr.title, '+4915112345678', '没名字用号码，客户名单能对上');
  // 客户发来的图片（识图）：没有说明文字的也留着，带 img；有说明文字的只翻说明
  assert.deepStrictEqual(lr.msgs.map((m) => [m.out, m.text, m.img || 0]), [[false, 'Hallo, ist das noch verfügbar?', 0], [true, 'Ja', 0], [false, '', 1], [false, 'Wie dieses hier', 1], [false, '[ok] danke', 0]]);
  assert(lr.msgs.every((m) => m.id.split('_').length === 3 && m.id.split('_')[1] === jid), '编号能认出是哪个对话');
  assert(Number.isInteger(lr.msgs[0].t.h) && Number.isInteger(lr.msgs[0].t.mi));
  assert.strictEqual(fromLite({ ...lv, title: 'Lukas' }, jid).title, 'Lukas');
  // 和网页号走同一套：自动翻、存盘、重启后直接显示
  const ldir = fs.mkdtempSync(path.join(os.tmpdir(), 'trlite-'));
  const lsent = [];
  const lmake = () => {
    const store = new TrStore(ldir);
    return { store, fc: new FloatCore({ store, translate: async (text) => { lsent.push(text); return { text: `译:${text}`, warn: [] }; } }) };
  };
  let l = lmake();
  l.fc.ingest('L', lr, { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(lsent, ['Hallo, ist das noch verfügbar?', 'Wie dieses hier', '[ok] danke']);
  l.store.flush();
  l = lmake();
  lsent.length = 0;
  l.fc.ingest('L', fromLite(lv, jid), { auto: true, dailyCap: 500 });
  await sleep(20);
  assert.deepStrictEqual(lsent, [], '重启后不再调模型');
  assert.deepStrictEqual(l.fc.viewOf('L').items.map((x) => x.tr), ['译:Hallo, ist das noch verfügbar?', '译:Wie dieses hier', '译:[ok] danke']);
  fs.rmSync(ldir, { recursive: true, force: true });
  assert(!lsent.includes('Ja'), '轻量号自己发的（fromMe）不调模型');
  assert(!l.fc.viewOf('L').items.some((x) => x.text === 'Ja'), '轻量号自己发的不在翻译列表里');
  assert.strictEqual(l.fc.accs.get('L').day.n, 0, '重启后读到存盘的译文，自己发的也不算额度');
  // 自己发的消息上一次被当成收到的（刚发出去还认不出方向）：认出来后撤掉排队、退回额度
  {
    let release;
    const got = [];
    const fc2 = new FloatCore({ translate: (text) => { got.push(text); return new Promise((res) => { release = () => res({ text: `译:${text}`, warn: [] }); }); } });
    const one = { id: 'false_chat:Anna_3EB1', out: false, text: 'Hallo' };
    const mine = { id: 'false_chat:Anna_3EB2', out: false, text: 'Bis morgen' };
    fc2.ingest('W', { title: 'Anna', msgs: [one, mine] }, { auto: true, dailyCap: 500 });
    await sleep(5);
    assert.strictEqual(fc2.accs.get('W').day.n, 2);
    fc2.ingest('W', { title: 'Anna', msgs: [one, { ...mine, id: 'true_chat:Anna_3EB2', out: true }] }, { auto: true, dailyCap: 500 });
    assert.strictEqual(fc2.accs.get('W').day.n, 1, '退回自己那条占的额度');
    assert.deepStrictEqual(fc2.viewOf('W').items.map((x) => x.text), ['Hallo']);
    release();
    await sleep(5);
    assert.deepStrictEqual(got, ['Hallo'], '自己发的不调模型');
  }
  console.log('轻量号翻译自检通过');
}

// 上下滑聊天记录时翻译栏不变（shen 2026-10-28「上下滑客户聊天记录为什么右侧聊天记录会一直变」）：
// WhatsApp 往上翻时会把最下面的新消息从页面上拿掉，只读最后 20 条就读到了更早的消息。
// 仿一个这样的页面（@lid 对话，一次只留 40 条），往上翻、再翻回来，翻译栏一直是对话里最新的那些
async function scrollStable(w, waPage) {
  const N = 120;
  await w.webContents.executeJavaScript(`(() => {
    const lid = '98765432101234@lid';
    const pad = (n) => String(n).padStart(2, '0');
    window.__msgs = Array.from({ length: ${N} + 5 }, (_, i) => {
      const out = i % 3 !== 0;
      const pre = '[' + pad(8 + Math.floor(i / 60)) + ':' + pad(i % 60) + ', 2026/3/2] ' + (out ? 'Ich' : 'Amanda') + ': ';
      return '<div role="row"><div data-id="' + out + '_' + lid + '_3EB0' + i + '" class="' + (out ? 'message-out' : 'message-in') + '"><div class="copyable-text" data-pre-plain-text="' + pre + '"><span class="selectable-text copyable-text"><span>' + (out ? 'reply ' : 'msg ') + i + '</span></span></div></div></div>';
    });
    document.querySelector('#main') && document.querySelector('#main').remove();
    document.body.insertAdjacentHTML('beforeend', '<div id="main" style="width:600px"><header><span title="Amanda Hardy">Amanda Hardy</span></header>'
      + '<div id="sc" style="height:300px;overflow-y:auto"><div role="application"></div></div><footer></footer></div>');
    // end：页面上留着的最后一条（不含）；往上翻时 WhatsApp 只留 40 条，最下面的新消息被拿掉
    window.__show = (end, bottom) => {
      const app = document.querySelector('[role=application]');
      app.innerHTML = window.__msgs.slice(Math.max(0, end - 40), end).join('');
      const sc = document.getElementById('sc');
      sc.scrollTop = bottom ? sc.scrollHeight : Math.floor(sc.scrollHeight / 3);
      return sc.scrollHeight - sc.clientHeight - sc.scrollTop;
    };
    return 1; })()`);
  const fc = new FloatCore({ translate: async (text) => ({ text: `译:${text}`, warn: [] }) });
  const opts = { auto: false, dailyCap: 500 };
  const show = (end, bottom) => w.webContents.executeJavaScript(`window.__show(${end}, ${bottom})`);
  const texts = () => fc.viewOf('L').items.map((x) => x.text);
  await show(N, true);
  const r0 = await waPage.readOpenChat(w.webContents);
  assert(r0.ok && r0.msgs.length === 20, JSON.stringify(r0));
  assert.strictEqual(r0.bottom, true, '停在最下面');
  fc.ingest('L', r0, opts);
  const start = texts();
  assert.strictEqual(start[start.length - 1], 'msg 117');
  // 往上翻到最早，再翻回来：翻译栏一直不变、不重画
  const ends = [];
  for (let e = N - 5; e >= 40; e -= 5) ends.push(e);
  for (let e = 45; e < N; e += 5) ends.push(e);
  for (const e of ends) {
    await show(e, false);
    const r = await waPage.readOpenChat(w.webContents);
    assert(r.ok, JSON.stringify(r));
    assert.strictEqual(r.bottom, false, `翻到 ${e} 时认出不在最下面`);
    assert(!fc.ingest('L', r, opts), `翻到 ${e} 时翻译栏不该重画`);
    assert.deepStrictEqual(texts(), start, `翻到 ${e} 时翻译栏变了`);
  }
  // 回到最下面：还是原样
  await show(N, true);
  assert(!fc.ingest('L', await waPage.readOpenChat(w.webContents), opts));
  assert.deepStrictEqual(texts(), start);
  // 往上翻着的时候客户又发来一条：页面上没有，先不变；回到最下面就加在最后
  await show(N - 30, false);
  fc.ingest('L', await waPage.readOpenChat(w.webContents), opts);
  assert.deepStrictEqual(texts(), start);
  await show(N + 1, true);
  assert(fc.ingest('L', await waPage.readOpenChat(w.webContents), opts));
  assert.deepStrictEqual(texts(), [...start, 'msg 120']);
  console.log('上下滑聊天记录时翻译栏不变自检通过');
}

// 网页号气泡里点了「翻译」「重试」，放的时候用户已经换到别的号：不翻，但按钮不能一直灰着（点过次数加一，下次放这个号时重画成能点的）
{
  const counts = new Map();
  const list = [{ h: 'h1' }, { h: 'h2' }];
  let p = inlineClicks(['h1', 'h1'], list, 'A', 'A', counts);
  assert.deepStrictEqual(p, { run: ['h1'], repaint: true }, '当前号：点了就翻，同一条点两下算一次');
  assert.strictEqual(counts.get('h1'), 1);
  p = inlineClicks(['h2'], list, 'A', 'B', counts);
  assert.deepStrictEqual(p.run, [], '换了号：不翻');
  assert.strictEqual(counts.get('h2'), 1, '换了号：点过次数照样加，按钮下次重画成能点的');
  assert.strictEqual(p.repaint, true);
  p = inlineClicks(['gone'], list, 'A', 'A', counts);
  assert.deepStrictEqual(p, { run: [], repaint: false }, '这次没放出去的：交给页面自己恢复');
  console.log('气泡按钮点了以后换号自检通过');
}

core().then(() => {
  // 只读脚本：在 Electron 里跑（由 xvfb-run electron 调用时才跑）
  if (!process.versions.electron) return;
  const { app, BrowserWindow } = require('electron');
  const waPage = require('../src/wa-page');
  app.whenReady().then(async () => {
    const w = new BrowserWindow({ show: false });
    await w.loadFile(require('path').join(__dirname, 'fixtures', 'wa-chat.html'));
    while (w.webContents.isLoading()) await sleep(20);
    // 混合多 JID 过渡 DOM 必须 fail-closed 返回 mixed；随后归一化为单一对话再验证消息只读解析（与 check-ai-read.js / check-wa-page.js 一致）
    const rMixed = await waPage.readOpenChat(w.webContents);
    assert.strictEqual(rMixed.ok, false, '混合 JID 过渡页必须 fail-closed');
    assert.strictEqual(rMixed.why, 'mixed', `混合 JID 过渡页应返回 mixed，实际：${JSON.stringify(rMixed)}`);
    await w.webContents.executeJavaScript(`document.querySelector('[data-id="false_222@g.us_EEE_333@c.us"]').setAttribute('data-id', 'false_111@c.us_EEE'); true`);
    const before = await w.webContents.executeJavaScript('document.body.innerHTML.length');
    const r = await waPage.readOpenChat(w.webContents);
    const after = await w.webContents.executeJavaScript('document.body.innerHTML.length + "|" + Object.keys(window).filter(k => k.startsWith("__")).length');
    assert(r.ok, JSON.stringify(r));
    assert.strictEqual(r.title, 'Carlos García');
    const incoming = r.msgs.filter((m) => !m.out).map((m) => m.text);
    assert.deepStrictEqual(incoming, ['¿Tienen la talla M en negro?', '¿Cuánto cuesta el envío?', '', 'Hola grupo']);
    assert(!JSON.stringify(r).includes('18:40'), '不读时间');
    assert(!JSON.stringify(r).includes('Pedro'), '不读群发送人');
    // CRM 同步要时间：只在隔离环境里解析成数字，名字不带出来
    assert.deepStrictEqual(r.msgs[0].t, { y: 2026, mo: 10, d: 24, h: 18, mi: 40, ambig: false, at: new Date(2026, 9, 24, 18, 40).getTime(), altAt: null });
    assert(!JSON.stringify(r).includes('Carlos:'), '不带出发送人名字');
    assert(!JSON.stringify(r).includes('quoted text'), '不读引用');
    assert.strictEqual(after.split('|')[0], String(before), '页面没有被改');
    // 等页面变化（MutationObserver，只在隔离环境里看着，不改页面）：来了新消息马上返回，没变化等到时间；输入框里打字不算
    {
      const wc = w.webContents;
      const html0 = await wc.executeJavaScript('document.body.innerHTML');
      await waPage.waitChatChange(wc, 50); // 第一次：开始看着
      let t = Date.now();
      assert.strictEqual(await waPage.waitChatChange(wc, 300), false, '没变化');
      assert(Date.now() - t >= 250);
      assert.strictEqual(await wc.executeJavaScript('document.body.innerHTML'), html0, '看着不改页面');
      assert.strictEqual(await wc.executeJavaScript('Object.keys(window).filter((k) => k.startsWith("__ws")).length'), 0, '页面自己的环境里看不到');
      t = Date.now();
      setTimeout(() => wc.executeJavaScript(`document.querySelector('[role=application]').insertAdjacentHTML('beforeend', '<div role="row"><div data-id="false_111@c.us_W1" class="message-in"><span class="selectable-text"><span>Neu</span></span></div></div>'); 1`), 60);
      assert.strictEqual(await waPage.waitChatChange(wc, 2000), true, '来了新消息');
      assert(Date.now() - t < 400, `新消息要马上返回，用了 ${Date.now() - t} ms`);
      await wc.executeJavaScript(`(() => { const m = document.querySelector('#main'); if (!m.querySelector('footer')) m.insertAdjacentHTML('beforeend', '<footer><div contenteditable="true"></div></footer>'); return 1; })()`);
      await waPage.waitChatChange(wc, 50);
      setTimeout(() => wc.executeJavaScript(`document.querySelector('#main footer [contenteditable]').textContent = 'Hallo'; 1`), 30);
      assert.strictEqual(await waPage.waitChatChange(wc, 300), false, '输入框里打字不算');
      // 两次等之间来的消息也算
      await wc.executeJavaScript(`document.querySelector('[role=application]').insertAdjacentHTML('beforeend', '<div role="row"><div data-id="false_111@c.us_W2" class="message-in"><span class="selectable-text"><span>Neu 2</span></span></div></div>'); 1`);
      await sleep(80);
      assert.strictEqual(await waPage.waitChatChange(wc, 300), true, '两次等之间来的消息');
      // 换了对话（#main 整个换掉）
      setTimeout(() => wc.executeJavaScript(`(() => { const m = document.querySelector('#main'); const n = m.cloneNode(true); m.replaceWith(n); return 1; })()`), 30);
      assert.strictEqual(await waPage.waitChatChange(wc, 1000), true, '换了对话');
      await wc.executeJavaScript(`document.querySelectorAll('[data-id$="_W1"], [data-id$="_W2"]').forEach((n) => n.closest('[role=row]').remove()); document.querySelector('#main footer')?.remove(); 1`);
    }
    // 字数超了要丢掉旧的长消息，留下最新的
    await w.webContents.executeJavaScript(`(() => {
      const app = document.querySelector('[role=application]');
      const add = (id, t) => { const r = document.createElement('div'); r.setAttribute('role', 'row'); r.innerHTML = '<div data-id="' + id + '"><div class="copyable-text" data-pre-plain-text="x"><span class="selectable-text"><span></span></span></div></div>'; r.querySelector('span span').textContent = t; app.append(r); };
      for (let i = 0; i < 6; i++) add('false_111@c.us_L' + i, 'x'.repeat(4000));
      add('false_111@c.us_NEW', 'newest');
      return 1; })()`);
    const r3 = await waPage.readOpenChat(w.webContents);
    assert.strictEqual(r3.msgs[r3.msgs.length - 1].text, 'newest', '最新消息不能被字数上限挤掉');
    assert(r3.msgs.reduce((n, m) => n + m.text.length, 0) <= 20000);
    // 新版页面：编号没有 true_/false_ 前缀、标题不带 title 属性，靠气泡 class 认方向。
    // 名字下面那行（「在线」「正在输入…」）带 title、头像也带 title：标题要读名字，不能读成会变的那行
    await w.webContents.executeJavaScript(`(() => {
      document.querySelector('#main').innerHTML = '<header><div title="Profile details" role="button"><img alt=""></div><div role="button"><div><span dir="auto">Anna Müller</span></div><div><span id="sub" title="online">online</span></div></div></header><div role="application">'
        + '<div role="row"><div data-id="3EB0AA" class="message-in"><div data-pre-plain-text="[09:10, 26/10/2026] Anna: "><span dir="ltr"><span>Guten Morgen, ist das Paket schon unterwegs?</span></span></div></div></div>'
        + '<div role="row"><div data-id="3EB0BB" class="message-out"><div data-pre-plain-text="[09:11, 26/10/2026] Ich: "><span class="selectable-text"><span>Ja, heute verschickt.</span></span></div></div></div></div>';
      return 1; })()`);
    const r4 = await waPage.readOpenChat(w.webContents);
    assert(r4.ok, JSON.stringify(r4));
    assert.strictEqual(r4.title, 'Anna Müller');
    assert.deepStrictEqual(r4.msgs.map((m) => [m.out, m.text]), [[false, 'Guten Morgen, ist das Paket schon unterwegs?'], [true, 'Ja, heute verschickt.']]);
    assert(r4.msgs.every((m) => /^(true|false)_chat:Anna Müller_/.test(m.id)), '补出的编号要能认出是哪个对话');
    await w.webContents.executeJavaScript(`(() => { const s = document.getElementById('sub'); s.textContent = 'typing…'; s.title = 'typing…'; return 1; })()`);
    const r4b = await waPage.readOpenChat(w.webContents);
    assert.strictEqual(r4b.title, 'Anna Müller', '名字下面那行变了，标题不变');
    assert.deepStrictEqual(r4b.msgs.map((m) => m.id), r4.msgs.map((m) => m.id), '消息编号不变');
    assert.strictEqual(r4.group, false, '新版编号的单聊不算群（CRM 采集靠它查号码）');
    // 新版编号的群：编号里认不出对话，收到的消息有两个发送人就算群，CRM 采集不收
    await w.webContents.executeJavaScript(`(() => {
      document.querySelector('#main').innerHTML = '<header><div role="button"><div><span dir="auto">Team DACH</span></div></div></header><div role="application">'
        + '<div role="row"><div data-id="3EB0G1" class="message-in"><div data-pre-plain-text="[09:10, 26/10/2026] Lena Weber: "><span class="selectable-text"><span>Hallo zusammen</span></span></div></div></div>'
        + '<div role="row"><div data-id="3EB0G2" class="message-in"><div data-pre-plain-text="[09:11, 26/10/2026] Paul Schmitt: "><span class="selectable-text"><span>Moin</span></span></div></div></div></div>';
      return 1; })()`);
    const rg = await waPage.readOpenChat(w.webContents, { max: waPage.MAX_MSGS_LIMIT });
    assert(rg.ok && rg.msgs.length === 2, JSON.stringify(rg));
    assert.strictEqual(rg.group, true, '两个发送人：算群');
    assert.strictEqual(rg.oneToOne, false);
    // 只有一个人说过话：名字就是标题才算单聊；不是标题（同名的群里只有一个人说过话）不算
    const one = (sender) => w.webContents.executeJavaScript(`(() => {
      document.querySelector('#main').innerHTML = '<header><div role="button"><div><span dir="auto">ACME GmbH</span></div></div></header><div role="application">'
        + '<div role="row"><div data-id="3EB0S1" class="message-in"><div data-pre-plain-text="[09:10, 26/10/2026] ${sender}: "><span class="selectable-text"><span>Invoice attached</span></span></div></div></div>'
        + '<div role="row"><div data-id="3EB0S2" class="message-out"><div data-pre-plain-text="[09:11, 26/10/2026] Ich: "><span class="selectable-text"><span>Thanks</span></span></div></div></div></div>';
      return 1; })()`);
    await one('Lena Weber');
    const rs = await waPage.readOpenChat(w.webContents, { max: waPage.MAX_MSGS_LIMIT });
    assert(rs.ok && rs.group === false && rs.oneToOne === false, '发送人不是标题：不断定是单聊 ' + JSON.stringify(rs));
    await one('ACME GmbH');
    const rt = await waPage.readOpenChat(w.webContents, { max: waPage.MAX_MSGS_LIMIT });
    assert(rt.ok && rt.group === false && rt.oneToOne === true, '发送人就是标题：单聊 ' + JSON.stringify(rt));
    // 认不准收发的消息（没有气泡 class、位置也看不出）可能是群里别人发的：也不断定是单聊
    await w.webContents.executeJavaScript(`(() => {
      document.querySelector('#main').innerHTML = '<header><div role="button"><div><span dir="auto">ACME GmbH</span></div></div></header><div role="application">'
        + '<div role="row"><div data-id="3EB0Q1"><div data-pre-plain-text="[09:10, 26/10/2026] Lena Weber: "><span class="selectable-text"><span>Invoice attached</span></span></div></div></div>'
        + '<div role="row"><div data-id="3EB0Q2" class="message-out"><div data-pre-plain-text="[09:11, 26/10/2026] Ich: "><span class="selectable-text"><span>Thanks</span></span></div></div></div></div>';
      return 1; })()`);
    const rq = await waPage.readOpenChat(w.webContents, { max: waPage.MAX_MSGS_LIMIT });
    assert(rq.ok && rq.msgs.length === 2 && rq.group === false && rq.oneToOne === false, '认不准收发：不断定是单聊 ' + JSON.stringify(rq));
    // 刚点开、还没有消息的对话：算读到了，只是没有消息
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Lucas">Lucas</span></header><div role="application"></div>'; 1`);
    const r5 = await waPage.readOpenChat(w.webContents);
    assert(r5.ok && r5.msgs.length === 0, JSON.stringify(r5));
    // 右边空白（没点开聊天）：提示先点开一个聊天
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<div>WhatsApp</div>'; 1`);
    assert.strictEqual((await waPage.readOpenChat(w.webContents)).why, 'nochat');
    // 没有 data-id 也没有 class，只剩正文块：照样读，当成收到的
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Marie">Marie</span></header><div role="row"><div><div data-pre-plain-text="[10:00, 26/10/2026] Marie: ">Bonjour, <b>merci</b></div></div></div><div role="row"><div><div data-pre-plain-text="[10:01, 26/10/2026] Marie: ">Bonjour, <b>merci</b></div></div></div>'; 1`);
    const r6 = await waPage.readOpenChat(w.webContents);
    assert(r6.ok, JSON.stringify(r6));
    assert.deepStrictEqual(r6.msgs.map((m) => [m.out, m.text]), [[false, 'Bonjour, merci'], [false, 'Bonjour, merci']]);
    assert.notStrictEqual(r6.msgs[0].id, r6.msgs[1].id, '同样的话两次要有不同编号');
    // 没有 class，但带发送状态的勾：认成自己发的，翻译列表里不显示
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Marie">Marie</span></header>'
      + '<div role="row"><div data-id="3EB0CC"><div data-pre-plain-text="[10:00, 26/10/2026] Marie: "><span dir="ltr">Bonjour</span></div></div></div>'
      + '<div role="row"><div data-id="3EB0DD"><div data-pre-plain-text="[10:01, 26/10/2026] Moi: "><span dir="ltr">Merci à vous</span></div><span data-icon="msg-dblcheck"></span></div></div>'
      + '<div role="row"><div data-id="3EB0EE"><div role="button"><span data-icon="msg-dblcheck"></span>quoted</div><div data-pre-plain-text="[10:03, 26/10/2026] Marie: "><span dir="ltr">Super</span></div></div></div>'; 1`);
    const r7 = await waPage.readOpenChat(w.webContents);
    assert(r7.ok, JSON.stringify(r7));
    assert.deepStrictEqual(r7.msgs.map((m) => [m.out, m.text]), [[false, 'Bonjour'], [true, 'Merci à vous'], [false, 'Super']]);
    // 没有 data-id 只剩正文块时也一样
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Marie">Marie</span></header>'
      + '<div role="row"><div><div data-pre-plain-text="[10:01, 26/10/2026] Marie: ">Salut</div></div></div>'
      + '<div role="row"><div><div data-pre-plain-text="[10:02, 26/10/2026] Moi: ">Bonne journée</div><span data-icon="msg-check"></span></div></div>'; 1`);
    const r8 = await waPage.readOpenChat(w.webContents);
    assert.deepStrictEqual(r8.msgs.map((m) => [m.out, m.text]), [[false, 'Salut'], [true, 'Bonne journée']]);
    // 页面改版、方向标记全没了（没有前缀、没有 class、没有勾）：看气泡靠哪边
    const row = (side, name, t) => '<div role="row" style="display:flex;justify-content:flex-' + (side === 'r' ? 'end' : 'start') + '"><div data-id="3EB' + Math.random().toString(36).slice(2, 8) + '"><div data-pre-plain-text="[10:00, 26/10/2026] ' + name + ': " style="width:220px"><span dir="ltr">' + t + '</span></div></div></div>';
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Kunde Berlin">Kunde Berlin</span></header>'
      + ${JSON.stringify(row('l', 'Anna', 'Ist das noch da?') + row('r', 'Ich', 'Ja, noch da.') + row('l', 'Anna', 'Super, danke'))}; 1`);
    const r9 = await waPage.readOpenChat(w.webContents);
    assert.deepStrictEqual(r9.msgs.map((m) => [m.out, m.text]), [[false, 'Ist das noch da?'], [true, 'Ja, noch da.'], [false, 'Super, danke']]);
    // 读不出位置时看名字：私聊里对方名字就是对话标题，别的名字只能是自己
    const flat = (id, name, t, extra = '') => '<div role="row"><div data-id="' + id + '"><div data-pre-plain-text="[10:00, 26/10/2026] ' + name + ': "><span dir="ltr">' + t + '</span></div>' + extra + '</div></div>';
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Anna Müller">Anna Müller</span></header>'
      + ${JSON.stringify(flat('3EC1', 'Anna Müller', 'Hallo') + flat('3EC2', 'Max', 'Gern geschehen') + flat('3EC3', 'Anna Müller', 'Tschüss'))}; 1`);
    const r10 = await waPage.readOpenChat(w.webContents);
    assert.deepStrictEqual(r10.msgs.map((m) => [m.out, m.text]), [[false, 'Hallo'], [true, 'Gern geschehen'], [false, 'Tschüss']]);
    // 群里：认得出的自己那条（带勾）的名字，同名的也是自己；别人的名字照样当收到的，客户消息不漏
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="Team Lyon">Team Lyon</span></header>'
      + ${JSON.stringify(flat('3ED1', 'Pierre', 'On commande ?') + flat('3ED2', 'Moi', 'Oui', '<span data-icon="msg-dblcheck"></span>') + flat('3ED3', 'Moi', 'Demain matin') + flat('3ED4', 'Lucie', 'Parfait'))}; 1`);
    const r11 = await waPage.readOpenChat(w.webContents);
    assert.deepStrictEqual(r11.msgs.map((m) => [m.out, m.text]), [[false, 'On commande ?'], [true, 'Oui'], [true, 'Demain matin'], [false, 'Parfait']]);
    assert(!JSON.stringify([r9, r10, r11]).includes('Moi') && !JSON.stringify([r9, r10, r11]).includes('Max'), '发送人名字不带出隔离环境');
    // 读到的结果交给翻译：自己发的不显示、不调模型、不算每天的额度
    {
      const called = [];
      const fcw = new FloatCore({ translate: async (text) => { called.push(text); return { text: '译', warn: [] }; } });
      for (const rr of [r9, r10, r11]) { fcw.ingest('W', rr, { auto: true, dailyCap: 500 }); await new Promise((res) => setTimeout(res, 10)); }
      assert.deepStrictEqual(called, ['Ist das noch da?', 'Super, danke', 'Hallo', 'Tschüss', 'On commande ?', 'Parfait']);
      assert.strictEqual(fcw.accs.get('W').day.n, 6, '只有收到的算额度');
      assert.deepStrictEqual(fcw.viewOf('W').items.map((x) => x.text), ['On commande ?', 'Parfait'], '翻译列表只有客户的');
    }
    await scrollStable(w, waPage);
    // 有消息行但一条都认不出：才算读不到
    await w.webContents.executeJavaScript(`document.querySelector('#main').innerHTML = '<header><span title="X">X</span></header><div role="row"><div>hi</div></div>'; 1`);
    const nm = await waPage.readOpenChat(w.webContents);
    assert.deepStrictEqual([nm.why, nm.title], ['nomatch', 'X'], '读不出消息时标题照样带回来');
    const empty = await w.webContents.executeJavaScript('document.querySelector("#main").remove(); 1');
    assert(empty);
    const r2 = await waPage.readOpenChat(w.webContents);
    assert.strictEqual(r2.why, 'nochat');
    // 还在二维码页（没登录）：单独说 qr，翻译页提示“扫码登录后可用”
    await w.webContents.executeJavaScript(`document.body.innerHTML = '<div data-ref="2@abc"><canvas aria-label="Scan this QR code"></canvas></div>'; 1`);
    assert.strictEqual((await waPage.readOpenChat(w.webContents)).why, 'qr');
    console.log('悬浮翻译只读脚本自检通过');
    app.exit(0);
  }).catch((e) => { console.error(e); app.exit(1); });
}).catch((e) => { console.error(e); process.exit(1); });

