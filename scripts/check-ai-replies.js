// 工作台「AI 回复」每个对话存的几版（src/ai-replies.js）自检：
// 默认 5 版、10 句改的话、每段的字数上限；页上的两个选择（读几条 10/20/40、留几版 3/5/10，改的话留两倍）存下来并跟着删；7 天没动的丢掉；最多 200 个对话（最久没动的先丢）；坏文件先备份再从空的开始；删号删干净。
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
const ver = (n, extra = {}) => ({ n, reply: `Hi Emma, version ${n}`, zh: `你好 Emma，第 ${n} 版`, by: n === 1 ? '' : '短一点', edited: false, ...extra });

try {
  // 1) 5 版、10 句、字数上限；cur 不在里面就指向最后一版
  let s = new A.AiReplyStore(file, clock);
  const versions = Array.from({ length: 8 }, (_, i) => ver(i + 1));
  versions[7].reply = 'r'.repeat(9000);
  versions[7].by = 'b'.repeat(900);
  const asks = Array.from({ length: 14 }, (_, i) => `ask ${i}`);
  asks[13] = 'x'.repeat(900);
  assert.strictEqual(s.set('a1', K1, { versions, cur: 2, asks, ask: 'u'.repeat(5000) }), true);
  let g = s.get('a1', K1);
  assert.deepStrictEqual(g.versions.map((v) => v.n), [4, 5, 6, 7, 8], '只留最后 5 版，编号照旧');
  assert.strictEqual(g.cur, 8, 'cur 被挤掉了：指向最后一版');
  assert.strictEqual(g.versions[4].reply.length, A.TEXT_CHARS);
  assert.strictEqual(g.versions[4].by.length, A.ASK_CHARS);
  assert.strictEqual(g.asks.length, 10);
  assert.strictEqual(g.asks[0], 'ask 4');
  assert.strictEqual(g.asks[9].length, A.ASK_CHARS);
  assert.strictEqual(g.ask.length, A.UNSENT_CHARS);
  // 一个对话最多多大（字符数）
  const size = JSON.stringify(s.data.get(`a1:${K1}`)).length;
  assert(size < 50000, `一个对话 ${size} 字`);
  // 空回复的版本不收；什么都没有就删
  s.set('a1', K2, { versions: [ver(1, { reply: '  ' })], ask: '' });
  assert.strictEqual(s.get('a1', K2), null);
  s.set('a1', K1, null);
  assert.strictEqual(s.get('a1', K1), null, '放进输入框、清空：删掉');
  // 只有没发的话也存（换对话时正在改的那句）
  s.set('a1', K2, { versions: [], ask: '正式点' });
  assert.deepStrictEqual(s.get('a1', K2), { versions: [], cur: 0, asks: [], ask: '正式点' });
  // 号、对话不对的不收
  assert.strictEqual(s.set('a/1', K1, { ask: 'x' }), false);
  assert.strictEqual(s.set('a1', 'short', { ask: 'x' }), false);
  // 拿到的是副本
  s.set('a1', K1, { versions: [ver(1)], cur: 1 });
  s.get('a1', K1).versions[0].reply = 'changed';
  assert.strictEqual(s.get('a1', K1).versions[0].reply, 'Hi Emma, version 1');

  // 2) 写盘、再读
  assert.strictEqual(s.flush(), true);
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1).versions[0].zh, '你好 Emma，第 1 版');

  // 3) 7 天没动的：读的时候丢掉，读文件时也丢掉
  t += A.IDLE_MS - 1000;
  assert(s.get('a1', K1), '还没到 7 天');
  t += 2000;
  assert.strictEqual(s.get('a1', K1), null, '7 天没动：丢掉');
  s.set('a1', K1, { versions: [ver(1)] });
  s.flush();
  t += A.IDLE_MS;
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 0, '读文件时 7 天前的都丢掉');
  s.flush();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { _prefs: { msgs: 20, keep: 5 } }, '丢掉的也从文件里删了');

  // 4) 最多 200 个对话，最久没动的先丢；动过的挪到最后
  s = new A.AiReplyStore(file, clock);
  const key = (i) => i.toString(16).padStart(16, '0');
  for (let i = 0; i < 205; i++) { t += 1; s.set('a1', key(i), { versions: [ver(1)] }); if (i === 10) s.set('a1', key(0), { versions: [ver(1)] }); }
  assert.strictEqual(s.load().size, A.CHATS_MAX);
  assert(s.get('a1', key(0)), '中途动过的留着');
  assert.strictEqual(s.get('a1', key(1)), null, '最久没动的先丢');
  assert(s.get('a1', key(204)));
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, A.CHATS_MAX);

  // 5) 删号
  s.set('a2', K1, { versions: [ver(1)] });
  s.forgetAccount('a1');
  assert.strictEqual(s.load().size, 1);
  assert(s.get('a2', K1));

  // 6) 坏文件：备份成 .bad，从空的开始，之后照常存
  fs.writeFileSync(file, '{ not json');
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.get('a1', K1), null);
  assert.strictEqual(s.broken, true);
  assert.strictEqual(fs.readFileSync(`${file}.bad`, 'utf8'), '{ not json', '坏文件备份了');
  s.set('a1', K1, { versions: [ver(1)] });
  s.flush();
  assert(JSON.parse(fs.readFileSync(file, 'utf8'))[`a1:${K1}`]);
  // 文件是数组、里面有认不出的键：不收那几条
  fs.writeFileSync(file, JSON.stringify({ [`a1:${K1}`]: { versions: [ver(1)], at: t }, 'bad key': { versions: [ver(1)], at: t }, [`a1:${K2}`]: 'x' }));
  s = new A.AiReplyStore(file, clock);
  assert.strictEqual(s.load().size, 1);

  // 7) 两个选择：默认 20 条、5 版；不在选项里的不收；留的版数改少马上删；改的话留两倍，最多 20 句；10 版是硬上限
  fs.rmSync(file, { force: true });
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 20, keep: 5 });
  assert.deepStrictEqual(s.setPrefs({ msgs: 30, keep: 7 }), { msgs: 20, keep: 5 }, '不在选项里的不收');
  assert.deepStrictEqual(s.setPrefs({ msgs: 40 }), { msgs: 40, keep: 5 });
  const many = { versions: Array.from({ length: 14 }, (_, i) => ver(i + 1)), asks: Array.from({ length: 30 }, (_, i) => `ask ${i}`) };
  s.setPrefs({ keep: 10 });
  s.set('a1', K1, many);
  g = s.get('a1', K1);
  assert.strictEqual(g.versions.length, 10, '留 10 版');
  assert.strictEqual(g.asks.length, 20, '改的话最多 20 句');
  s.setPrefs({ keep: 3 });
  g = s.get('a1', K1);
  assert.deepStrictEqual(g.versions.map((v) => v.n), [12, 13, 14], '改成留 3 版：马上只剩最后 3 版');
  assert.strictEqual(g.asks.length, 6, '改的话留两倍');
  s.flush();
  s = new A.AiReplyStore(file, clock);
  assert.deepStrictEqual(s.prefs(), { msgs: 40, keep: 3 }, '重启后还在');
  assert.strictEqual(s.get('a1', K1).versions.length, 3);
  assert.deepStrictEqual(A.cleanPrefs({ msgs: '20', keep: null }), { msgs: 20, keep: 5 });
  assert.strictEqual(A.clean(many, 50).versions.length, A.VERSIONS_MAX, '硬上限 10 版');
  console.log('AI 回复的本机存储：通过');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
