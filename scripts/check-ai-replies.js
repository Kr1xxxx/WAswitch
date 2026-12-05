// 工作台「AI 回复」每个对话存的几轮对话（src/ai-replies.js）自检：
// 默认留 5 轮、每段的字数上限、选中的那一版跟着挪；页上的两个选择（读几条 10/20/40、留几轮 3/5/10）存下来并跟着删；
// 1.0.26 存的 { versions, asks } 读的时候换成对话；7 天没动的丢掉；最多 200 个对话（最久没动的先丢）；坏文件先备份再从空的开始；删号删干净。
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
// n 轮：第一轮起草，后面每轮「短一点」+ 一版
const rounds = (n) => Array.from({ length: n }, (_, i) => [me(i ? '短一点' : '报价 5 美金'), draft(i + 1)]).flat();
const replies = (d) => d.turns.filter((x) => x.kind === 'draft').map((x) => x.reply.replace('Hi Emma, version ', ''));

try {
  // 1) 留 5 轮、字数上限；选中的被挤掉了就选最新的一版
  let s = new A.AiReplyStore(file, clock);
  const turns = rounds(8);
  turns[15].reply = 'r'.repeat(9000);
  turns[14].text = 'b'.repeat(1900);
  turns[14].label = 'l'.repeat(90);
  assert.strictEqual(s.set('a1', K1, { turns, sel: 3, ask: 'u'.repeat(5000) }), true);
  let g = s.get('a1', K1);
  assert.strictEqual(g.turns.length, 10, '只留最后 5 轮');
  assert.deepStrictEqual(replies(g).slice(0, 4), ['4', '5', '6', '7'], '留的是最后 5 轮');
  assert.strictEqual(g.sel, 9, '选中的被挤掉了：选最新的一版');
  assert.strictEqual(g.turns[9].reply.length, A.TEXT_CHARS);
  assert.strictEqual(g.turns[8].text.length, A.UNSENT_CHARS);
  assert.strictEqual(g.turns[8].label.length, A.LABEL_CHARS);
  assert.strictEqual(g.ask.length, A.UNSENT_CHARS);
  // 选中的还在：跟着挪
  s.set('a1', K1, { turns: rounds(7), sel: 9 });
  assert.strictEqual(s.get('a1', K1).sel, 5, '第 5 版在留下的 5 轮里的位置');
  // 一个对话最多多大（字符数）
  s.set('a1', K1, { turns, sel: 15 });
  const size = JSON.stringify(s.data.get(`a1:${K1}`)).length;
  assert(size < 60000, `一个对话 ${size} 字`);
  // 回答也算一轮；认不出的句子丢掉，选中的位置跟着挪；AI 那句前面没有业务员的丢掉
  s.set('a1', K1, { turns: [answer('孤零零的'), me('起订量多少？'), answer('聊天里没提到起订量。'), { who: 'x' }, me('写一条'), draft(1), { who: 'ai', kind: 'draft', reply: '  ' }], sel: 5 });
  g = s.get('a1', K1);
  assert.deepStrictEqual(g.turns.map((x) => `${x.who}:${x.kind}`), ['me:ask', 'ai:answer', 'me:ask', 'ai:draft']);
  assert.strictEqual(g.sel, 3, '选中的跟着挪');
  // sel 指着回答或不在里面：选最新的一版；没有一版是 -1
  s.set('a1', K1, { turns: [me('起订量？'), answer('100 盒'), me('写一条'), draft(1), me('MOQ?'), answer('还是 100')], sel: 1 });
  assert.strictEqual(s.get('a1', K1).sel, 3);
  s.set('a1', K1, { turns: [me('起订量？'), answer('100 盒')], sel: 0 });
  assert.strictEqual(s.get('a1', K1).sel, -1);
  // 什么都没有就删
  s.set('a1', K2, { turns: [], ask: '' });
  assert.strictEqual(s.get('a1', K2), null);
  s.set('a1', K1, null);
  assert.strictEqual(s.get('a1', K1), null, '放进输入框、清空：删掉');
  // 只有没发的话也存（换对话时框里正写着的）
  s.set('a1', K2, { turns: [], ask: '正式点' });
  assert.deepStrictEqual(s.get('a1', K2), { turns: [], sel: -1, ask: '正式点' });
  // 号、对话不对的不收
  assert.strictEqual(s.set('a/1', K1, { ask: 'x' }), false);
  assert.strictEqual(s.set('a1', 'short', { ask: 'x' }), false);
  // 拿到的是副本
  s.set('a1', K1, { turns: rounds(1), sel: 1 });
  s.get('a1', K1).turns[1].reply = 'changed';
  assert.strictEqual(s.get('a1', K1).turns[1].reply, 'Hi Emma, version 1');

  // 2) 写盘、再读
  assert.strictEqual(s.flush(), true);
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1).turns[1].zh, '你好 Emma，第 1 版');

  // 3) 1.0.26 存的几版：换成对话（每一版 = 业务员那句 + 一版回复），选中跟着 cur，没发的话照旧
  const ver = (n, extra = {}) => ({ n, reply: `Hi Emma, version ${n}`, zh: `你好 Emma，第 ${n} 版`, by: n === 1 ? '报价 5 美金' : '短一点', edited: n === 2, ...extra });
  fs.writeFileSync(file, JSON.stringify({ _prefs: { msgs: 40, keep: 5 }, [`a1:${K1}`]: { versions: [ver(1), ver(2), ver(3)], cur: 2, asks: ['短一点'], ask: '正式点', at: t } }));
  s = new A.AiReplyStore(file, clock);
  g = s.get('a1', K1);
  assert.deepStrictEqual(g, { turns: [me('报价 5 美金'), draft(1), me('短一点'), draft(2, { edited: true }), me('短一点'), draft(3)], sel: 3, ask: '正式点' }, JSON.stringify(g));
  // 旧的只留 keep 轮，空回复的版本不要
  assert.strictEqual(A.clean({ versions: Array.from({ length: 8 }, (_, i) => ver(i + 1)).concat([ver(9, { reply: ' ' })]), cur: 9 }, 5).turns.length, 10);
  assert.strictEqual(A.clean({ versions: [ver(1, { reply: '' })], asks: ['x'] }), null, '旧的什么都没有：删掉');
  s.flush();
  assert(JSON.parse(fs.readFileSync(file, 'utf8'))[`a1:${K1}`].turns, '下次写盘就是新的样子');

  // 4) 7 天没动的：读的时候丢掉，读文件时也丢掉
  fs.rmSync(file, { force: true });
  s = new A.AiReplyStore(file, clock);
  s.set('a1', K1, { turns: rounds(1) });
  t += A.IDLE_MS - 1000;
  assert(s.get('a1', K1), '还没到 7 天');
  t += 2000;
  assert.strictEqual(s.get('a1', K1), null, '7 天没动：丢掉');
  s.set('a1', K1, { turns: rounds(1) });
  s.flush();
  t += A.IDLE_MS;
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 0, '读文件时 7 天前的都丢掉');
  s.flush();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { _prefs: { msgs: 20, keep: 5 } }, '丢掉的也从文件里删了');

  // 5) 最多 200 个对话，最久没动的先丢；动过的挪到最后
  s = new A.AiReplyStore(file, clock);
  const key = (i) => i.toString(16).padStart(16, '0');
  for (let i = 0; i < 205; i++) { t += 1; s.set('a1', key(i), { turns: rounds(1) }); if (i === 10) s.set('a1', key(0), { turns: rounds(1) }); }
  assert.strictEqual(s.load().size, A.CHATS_MAX);
  assert(s.get('a1', key(0)), '中途动过的留着');
  assert.strictEqual(s.get('a1', key(1)), null, '最久没动的先丢');
  assert(s.get('a1', key(204)));
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, A.CHATS_MAX);

  // AI 那句不是紧跟在业务员那句后面（存坏了）：丢掉，选中的跟着挪；一轮最多一句 AI 的
  g = A.clean({ turns: [draft(0), me('报价'), draft(1), draft(2), answer('多出来的'), me('短一点'), draft(3), answer('又多一句')], sel: 6 });
  assert.deepStrictEqual(g.turns.map((x) => x.reply || x.text), ['报价', 'Hi Emma, version 1', '短一点', 'Hi Emma, version 3'], `丢掉不跟着业务员的 AI 那句 ${JSON.stringify(g)}`);
  assert.strictEqual(g.sel, 3, '选中的跟着挪');
  g = A.clean({ turns: [me('x'), ...Array.from({ length: 500 }, (_, i) => draft(i))] }, 10);
  assert.strictEqual(g.turns.length, 2, `一轮里的 AI 那句不会越存越多：${g.turns.length}`);
  // 6) 删号
  s.set('a2', K1, { turns: rounds(1) });
  s.forgetAccount('a1');
  assert.strictEqual(s.load().size, 1);
  assert(s.get('a2', K1));

  // 7) 坏文件：备份成 .bad，从空的开始，之后照常存
  fs.writeFileSync(file, '{ not json');
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1), null);
  assert.strictEqual(s.broken, true);
  assert.strictEqual(fs.readFileSync(`${file}.bad`, 'utf8'), '{ not json', '坏文件备份了');
  s.set('a1', K1, { turns: rounds(1) });
  s.flush();
  assert(JSON.parse(fs.readFileSync(file, 'utf8'))[`a1:${K1}`]);
  // 里面有认不出的键：不收那几条
  fs.writeFileSync(file, JSON.stringify({ [`a1:${K1}`]: { turns: rounds(1), at: t }, 'bad key': { turns: rounds(1), at: t }, [`a1:${K2}`]: 'x' }));
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 1);
  // 里面有 null 的一条：照常读，那条不要
  fs.writeFileSync(file, JSON.stringify({ [`a1:${K1}`]: { turns: rounds(1), at: t }, [`a1:${K2}`]: null }));
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 1, 'null 的一条不让整个文件读不出');
  assert(s.get('a1', K1));

  // 8) 两个选择：默认 20 条、5 轮；不在选项里的不收；留的轮数改少马上删；10 轮是硬上限
  fs.rmSync(file, { force: true });
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 20, keep: 5 });
  assert.deepStrictEqual(s.setPrefs({ msgs: 30, keep: 7 }), { msgs: 20, keep: 5 }, '不在选项里的不收');
  assert.deepStrictEqual(s.setPrefs({ msgs: 40 }), { msgs: 40, keep: 5 });
  s.setPrefs({ keep: 10 });
  s.set('a1', K1, { turns: rounds(14) });
  g = s.get('a1', K1);
  assert.strictEqual(g.turns.length, 20, '留 10 轮');
  s.setPrefs({ keep: 3 });
  g = s.get('a1', K1);
  assert.deepStrictEqual(replies(g), ['12', '13', '14'], '改成留 3 轮：马上只剩最后 3 轮');
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 40, keep: 3 }, '重启后还在');
  assert.strictEqual(s.get('a1', K1).turns.length, 6);
  assert.deepStrictEqual(A.cleanPrefs({ msgs: '20', keep: null }), { msgs: 20, keep: 5 });
  assert.strictEqual(A.clean({ turns: rounds(14) }, 50).turns.length, A.ROUNDS_MAX * 2, '硬上限 10 轮');
  console.log('AI 回复的本机存储：通过');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
