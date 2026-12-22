// 工作台「AI 回复」v2 本机存储自检（src/ai-replies.js）：
// 内部安全上限 20 轮、say+reply+zh 混合保存、seenIncoming 保存、兼容旧磁盘 keep/sel/1.0.26 versions 不崩溃、
// 7 天过期、最多 200 对话 LRU、坏文件备份、删号清理。
// 用法：node scripts/check-ai-replies.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../src/ai-replies');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ai-replies-'));
const file = path.join(dir, 'ai-replies.json');
let t = Date.UTC(2026, 11, 4, 2, 0);
const clock = () => t;
const K1 = 'aaaaaaaaaaaaaaaa';
const K2 = 'bbbbbbbbbbbbbbbb';
const me = (text, extra = {}) => ({ who: 'me', kind: 'ask', text, ...extra });
const draft = (n, extra = {}) => ({ who: 'ai', kind: 'draft', reply: `Hi Emma, version ${n}`, zh: `你好 Emma，第 ${n} 版`, edited: false, ...extra });
const answer = (text) => ({ who: 'ai', kind: 'answer', text });
const rounds = (n) => Array.from({ length: n }, (_, i) => [me(i ? '短一点' : '报价 5 美金'), draft(i + 1)]).flat();
const replies = (d) => d.turns.filter((x) => x.kind === 'draft').map((x) => x.reply.replace('Hi Emma, version ', ''));

try {
  // 1) 安全上限 20 轮、字数上限、say+reply 混合与 seenIncoming 持久化
  let s = new A.AiReplyStore(file, clock);
  const turns = rounds(24);
  turns[47].reply = 'r'.repeat(9000);
  turns[47].say = '说'.repeat(5000);
  turns[46].text = 'b'.repeat(1900);
  turns[46].label = 'l'.repeat(90);
  assert.strictEqual(s.set('a1', K1, { turns, ask: 'u'.repeat(5000), seenIncoming: 'sig-123' }), true);
  let g = s.get('a1', K1);
  assert.strictEqual(g.turns.length, A.ROUNDS_MAX * 2, '最多保留 20 轮');
  assert.deepStrictEqual(replies(g).slice(0, 3), ['5', '6', '7'], '保留最新 20 轮');
  assert.strictEqual(g.turns[g.turns.length - 1].reply.length, A.TEXT_CHARS);
  assert.strictEqual(g.turns[g.turns.length - 1].say.length, A.TEXT_CHARS);
  assert.strictEqual(g.turns[g.turns.length - 2].text.length, A.UNSENT_CHARS);
  assert.strictEqual(g.turns[g.turns.length - 2].label.length, A.LABEL_CHARS);
  assert.strictEqual(g.ask.length, A.UNSENT_CHARS);
  assert.strictEqual(g.seenIncoming, 'sig-123');
  assert(!('sel' in g), 'v2 存储不再依赖 sel');

  // 清洗非法句子、纯 say 映射为 answer、孤立 AI 句子丢弃
  s.set('a1', K1, {
    turns: [
      answer('孤零零的'),
      me('起订量多少？'),
      { who: 'ai', say: '请先确认起订量。' },
      { who: 'x' },
      me('写一条'),
      draft(1, { say: '已按 100 盒起草。' }),
      { who: 'ai', kind: 'draft', reply: '  ' },
    ],
  });
  g = s.get('a1', K1);
  assert.deepStrictEqual(g.turns.map((x) => `${x.who}:${x.kind}`), ['me:ask', 'ai:answer', 'me:ask', 'ai:draft']);
  assert.strictEqual(g.turns[1].text, '请先确认起订量。');
  assert.strictEqual(g.turns[3].say, '已按 100 盒起草。');

  // 空数据删除；只有未发文字也保存；非法 key 拒绝；返回副本
  s.set('a1', K2, { turns: [], ask: '' });
  assert.strictEqual(s.get('a1', K2), null);
  s.set('a1', K1, null);
  assert.strictEqual(s.get('a1', K1), null);
  s.set('a1', K2, { turns: [], ask: '正式点' });
  assert.deepStrictEqual(s.get('a1', K2), { turns: [], ask: '正式点' });
  assert.strictEqual(s.set('a/1', K1, { ask: 'x' }), false);
  assert.strictEqual(s.set('a1', 'short', { ask: 'x' }), false);
  s.set('a1', K1, { turns: rounds(1) });
  s.get('a1', K1).turns[1].reply = 'changed';
  assert.strictEqual(s.get('a1', K1).turns[1].reply, 'Hi Emma, version 1');

  // 2) 写盘再读
  assert.strictEqual(s.flush(), true);
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1).turns[1].zh, '你好 Emma，第 1 版');

  // 2b) 业务员改过的草稿：aiText（AI 上次看到的原文）和 reply 不一样才留，写盘再读还在；没有这个字段的旧记录照常读
  const ai = 'Hi Emma, the price is $3.2/box.';
  assert.strictEqual(A.cleanTurn(draft(1, { aiText: ai })).aiText, ai);
  assert.strictEqual('aiText' in A.cleanTurn(draft(1, { aiText: 'Hi Emma, version 1' })), false, '和 reply 一样：丢掉');
  for (const bad of ['', '   ', 42, null, { t: 1 }]) assert.strictEqual('aiText' in A.cleanTurn(draft(1, { aiText: bad })), false, `不是非空字符串：丢掉 ${JSON.stringify(bad)}`);
  assert.strictEqual(A.cleanTurn(draft(1, { aiText: 'x'.repeat(9000) })).aiText.length, A.TEXT_CHARS);
  assert.strictEqual('aiText' in A.cleanTurn(draft(1)), false);
  assert.strictEqual('aiText' in A.cleanTurn(me('报价', { aiText: ai })), false, '只有草稿带 aiText');
  s.set('a1', K2, { turns: [me('报价'), draft(1, { aiText: ai }), me('短一点'), draft(2)] });
  assert.strictEqual(s.flush(), true);
  const s2 = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s2.get('a1', K2).turns.map((x) => x.aiText), [undefined, ai, undefined, undefined]);
  s.set('a1', K2, null);
  s.flush();
  s = new A.AiReplyStore(file, clock);

  // 3) 兼容旧磁盘：旧 _prefs.keep、旧 sel 字段、以及 1.0.26 versions 结构均不崩溃
  const ver = (n, extra = {}) => ({ n, reply: `Hi Emma, version ${n}`, zh: `你好 Emma，第 ${n} 版`, by: n === 1 ? '报价 5 美金' : '短一点', edited: n === 2, ...extra });
  fs.writeFileSync(file, JSON.stringify({
    _prefs: { msgs: 40, keep: 3 },
    [`a1:${K1}`]: { versions: [ver(1), ver(2), ver(3)], cur: 2, asks: ['短一点'], ask: '正式点', at: t },
    [`a1:${K2}`]: { turns: rounds(6), sel: 5, ask: '', at: t },
  }));
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 40, model: 'auto', thinking: '', len: 'normal' }, '旧盘里的 keep 安全忽略，保留 msgs 并补齐默认 model');
  g = s.get('a1', K1);
  assert.deepStrictEqual(g, { turns: [me('报价 5 美金'), draft(1), me('短一点'), draft(2, { edited: true }), me('短一点'), draft(3)], ask: '正式点' });
  assert.strictEqual(s.get('a1', K2).turns.length, 12, '不再被旧 keep=3 截断');
  s.flush();
  const savedJson = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(savedJson._prefs, { msgs: 40, model: 'auto', thinking: '', len: 'normal' });
  assert(savedJson[`a1:${K1}`].turns && !('sel' in savedJson[`a1:${K2}`]));

  // 4) 7 天过期
  fs.rmSync(file, { force: true });
  s = new A.AiReplyStore(file, clock);
  s.set('a1', K1, { turns: rounds(1) });
  t += A.IDLE_MS - 1000;
  assert(s.get('a1', K1));
  t += 2000;
  assert.strictEqual(s.get('a1', K1), null);
  s.set('a1', K1, { turns: rounds(1) });
  s.flush();
  t += A.IDLE_MS;
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 0);
  s.flush();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { _prefs: { msgs: 20, model: 'auto', thinking: '', len: 'normal' } });

  // 5) 最多 200 对话 LRU
  s = new A.AiReplyStore(file, clock);
  const key = (i) => i.toString(16).padStart(16, '0');
  for (let i = 0; i < 205; i++) {
    t += 1;
    s.set('a1', key(i), { turns: rounds(1) });
    if (i === 10) s.set('a1', key(0), { turns: rounds(1) });
  }
  assert.strictEqual(s.load().size, A.CHATS_MAX);
  assert(s.get('a1', key(0)));
  assert.strictEqual(s.get('a1', key(1)), null);
  assert(s.get('a1', key(204)));

  // 6) 一轮最多一条 AI 消息 & 删号
  g = A.clean({ turns: [draft(0), me('报价'), draft(1), draft(2), answer('多出来的'), me('短一点'), draft(3), answer('又多一句')] });
  assert.deepStrictEqual(g.turns.map((x) => x.reply || x.text), ['报价', 'Hi Emma, version 1', '短一点', 'Hi Emma, version 3']);
  s.set('a2', K1, { turns: rounds(1) });
  s.forgetAccount('a1');
  assert.strictEqual(s.load().size, 1);
  assert(s.get('a2', K1));

  // 7) 坏文件备份
  fs.writeFileSync(file, '{ not json');
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1), null);
  assert.strictEqual(s.broken, true);
  assert.strictEqual(fs.readFileSync(`${file}.bad`, 'utf8'), '{ not json');

  // 8) 偏好设置：msgs（10/20/40）+ model（auto 或 provider:model），传入废弃 keep 或非法 model 不报错
  fs.rmSync(file, { force: true });
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 20, model: 'auto', thinking: '', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ msgs: 30, keep: 3, model: 'bad model!!' }), { msgs: 20, model: 'auto', thinking: '', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ msgs: 40 }), { msgs: 40, model: 'auto', thinking: '', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ model: 'gemini:gemini-3.8-flash' }), { msgs: 40, model: 'gemini:gemini-3.8-flash', thinking: '', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ msgs: 10 }), { msgs: 10, model: 'gemini:gemini-3.8-flash', thinking: '', len: 'normal' });
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 10, model: 'gemini:gemini-3.8-flash', thinking: '', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ model: 'auto' }), { msgs: 10, model: 'auto', thinking: '', len: 'normal' });
  // 思考等级：只认 off / low / medium / high；别的不改；换模型、换条数不动它；重开还在；'' 是回到没选过
  assert.deepStrictEqual(s.setPrefs({ thinking: 'high' }), { msgs: 10, model: 'auto', thinking: 'high', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ thinking: 'max' }), { msgs: 10, model: 'auto', thinking: 'high', len: 'normal' }, '认不得的等级不改');
  assert.deepStrictEqual(s.setPrefs({ msgs: 40, model: 'gemini:gemini-3.8-flash' }), { msgs: 40, model: 'gemini:gemini-3.8-flash', thinking: 'high', len: 'normal' });
  assert.deepStrictEqual(s.setPrefs({ thinking: 'off' }).thinking, 'off');
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.prefs().thinking, 'off', '思考等级存在本机，重开还在');
  assert.strictEqual(s.setPrefs({ thinking: '' }).thinking, '');
  s.setPrefs({ msgs: 10, model: 'auto' });
  // 回复长度：short / normal，别的值退回 normal；只改 len 不动 msgs、model、thinking
  assert.deepStrictEqual(s.setPrefs({ len: 'short' }), { msgs: 10, model: 'auto', thinking: '', len: 'short' });
  assert.deepStrictEqual(s.setPrefs({ msgs: 20 }), { msgs: 20, model: 'auto', thinking: '', len: 'short' });
  assert.deepStrictEqual(s.setPrefs({ thinking: 'high' }), { msgs: 20, model: 'auto', thinking: 'high', len: 'short' }, '改思考等级不动回复长度');
  assert.deepStrictEqual(s.setPrefs({ len: 'long' }), { msgs: 20, model: 'auto', thinking: 'high', len: 'normal' });
  assert.strictEqual(A.clean({ turns: rounds(25) }).turns.length, A.ROUNDS_MAX * 2);
  console.log('AI 回复 v2 本机存储：通过');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
