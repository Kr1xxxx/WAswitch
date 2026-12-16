// 自检：src/chat-names.js（「搜索」结果里对话的名字：对话 hash -> 名字、轻量号的 jid）。
// 每个号最多 2000 个（最久没打开的先删）、文件坏了从空的开始、读不了不覆盖、删号一起删、
// 写盘有 2 秒的等待、写了再用新的实例读回来（旧文件 + 新代码）。
// 用法：node scripts/check-chat-names.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChatNames, PER_ACC, DEBOUNCE_MS } = require('../src/chat-names');

const ck = (n) => n.toString(16).padStart(16, '0');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-chatnames-'));
try {
  const file = path.join(dir, 'chat-names.json');
  assert.strictEqual(DEBOUNCE_MS, 2000);
  let t = 1000;
  const timers = [];
  const mk = () => new ChatNames({ file, now: () => t, setTimer: (fn, ms) => { const x = { fn, ms }; timers.push(x); return x; }, clearTimer: (x) => { x.dead = true; } });

  // ---- 没有文件：从空的开始；只认 16 位 hash 和有名字的 ----
  let cn = mk();
  assert.strictEqual(cn.learn('w1', { chatKey: ck(1), title: '  Emma   Schneider ' }), true);
  assert.strictEqual(cn.learn('w1', { chatKey: 'ABC', title: 'Bad key' }), false, '不是 16 位小写 hash 不记');
  assert.strictEqual(cn.learn('w1', { chatKey: ck(2), title: '   ' }), false, '没有名字不记');
  assert.strictEqual(cn.learn('w1', { chatKey: '', title: 'Lukas' }), false);
  assert.strictEqual(cn.learn('__proto__', { chatKey: ck(2), title: 'Lukas' }), false);
  assert.strictEqual(cn.learn('l1', { chatKey: ck(3), title: 'Carlos García', chat: '34612345678@c.us' }, { lite: true }), true);
  assert.strictEqual(cn.learn('w1', { chatKey: ck(4), title: 'Sophie Martin', chat: '33611111111@c.us' }), true);
  assert.strictEqual(cn.learn('w1', { chatKey: ck(5), title: 'x'.repeat(300) }), true);
  assert.deepStrictEqual(cn.lookup('w1', [ck(1)]), { name: 'Emma Schneider', jid: '' });
  assert.deepStrictEqual(cn.lookup('l1', [ck(3)]), { name: 'Carlos García', jid: '34612345678@c.us' }, '轻量号记 jid');
  assert.deepStrictEqual(cn.lookup('w1', [ck(4)]), { name: 'Sophie Martin', jid: '' }, '网页号不记 jid');
  assert.strictEqual(cn.lookup('w1', [ck(5)]).name.length, 100, '名字最多 100 字');
  assert.strictEqual(cn.lookup('w2', [ck(1)]), null, '别的号查不到');
  assert.strictEqual(cn.lookup('w1', 'nope'), null);

  // ---- 2 秒后才写盘；退出前 flush 马上写 ----
  assert.strictEqual(timers.filter((x) => !x.dead).length, 1, '一串改动只排一次写盘');
  assert.strictEqual(timers[0].ms, 2000);
  assert(!fs.existsSync(file), '还没写盘');
  timers[0].fn();
  assert(fs.existsSync(file), '2 秒到了写盘');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(disk.v, 1);
  assert.deepStrictEqual(Object.keys(disk.accounts).sort(), ['l1', 'w1']);

  // ---- 别名：几个 hash 里取最近记下的 ----
  t = 2000;
  cn.learn('w1', { chatKey: ck(6), title: 'Emma S. (new)' });
  assert.deepStrictEqual(cn.lookup('w1', [ck(1), ck(6)]), { name: 'Emma S. (new)', jid: '' });
  assert.strictEqual(cn.flush(), true);

  // ---- 旧文件 + 新代码：新的实例读回来，接着记，旧的还在 ----
  cn = mk();
  assert.deepStrictEqual(cn.lookup('w1', [ck(1)]), { name: 'Emma Schneider', jid: '' }, '重启后读得回来');
  assert.deepStrictEqual(cn.lookup('l1', [ck(3)]), { name: 'Carlos García', jid: '34612345678@c.us' });
  cn.learn('w1', { chatKey: ck(7), title: 'Hans Becker' });
  cn.flush();
  const cn2 = mk();
  assert.strictEqual(cn2.size('w1'), 5);
  assert.deepStrictEqual(cn2.lookup('w1', [ck(7)]), { name: 'Hans Becker', jid: '' });
  // 文件里的脏东西读的时候丢掉
  fs.writeFileSync(file, JSON.stringify({ v: 1, accounts: { w1: { [ck(1)]: { n: 'Emma', at: 5 }, BAD: { n: 'x', at: 1 }, [ck(2)]: { n: '', at: 1 }, [ck(3)]: { n: 'Lea', j: 'has space@c.us', at: 'x' } }, 'bad id!': { [ck(1)]: { n: 'x' } } }, extra: 1 }));
  const cn3 = mk();
  assert.strictEqual(cn3.size('w1'), 2);
  assert.deepStrictEqual(cn3.lookup('w1', [ck(3)]), { name: 'Lea', jid: '' }, '不像 jid 的 j 丢掉');
  assert.strictEqual(cn3.size('bad id!'), 0);

  // ---- 坏文件：从空的开始，之后照常写 ----
  fs.writeFileSync(file, '{ broken');
  cn = mk();
  assert.strictEqual(cn.size('w1'), 0, '坏文件当空的');
  cn.learn('w1', { chatKey: ck(1), title: 'Emma' });
  assert.strictEqual(cn.flush(), true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).accounts.w1[ck(1)].n, 'Emma');
  fs.writeFileSync(file, JSON.stringify({ v: 2, accounts: { w1: { [ck(1)]: { n: 'Future', at: 1 } } } }));
  assert.strictEqual(mk().size('w1'), 0, '不认得的版本当空的');

  // ---- 读不了（不是没有、不是坏了）：先不覆盖，读得到了再合并 ----
  if (process.platform !== 'win32' && process.getuid && process.getuid() !== 0) {
    fs.writeFileSync(file, JSON.stringify({ v: 1, accounts: { w1: { [ck(1)]: { n: 'Emma', at: 5 } }, w9: { [ck(9)]: { n: 'Gone', at: 5 } } } }));
    fs.chmodSync(file, 0o000);
    cn = mk();
    cn.learn('w1', { chatKey: ck(2), title: 'Lukas' });
    cn.dropAccount('w9');
    assert.strictEqual(cn.flush(), false, '读不了时不写');
    fs.chmodSync(file, 0o600);
    assert.strictEqual(cn.flush(), true, '读得到了再写');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(Object.keys(d.accounts.w1).sort(), [ck(1), ck(2)], '盘上的和新记的合在一起');
    assert(!d.accounts.w9, '删了的号读回来时也删掉');
  } else {
    // root 或 Windows 下 chmod 拦不住读：换成一个目录冒充文件（读时 EISDIR）
    const dfile = path.join(dir, 'as-dir.json');
    fs.mkdirSync(dfile);
    const cd = new ChatNames({ file: dfile, setTimer: () => ({}), clearTimer: () => {} });
    cd.learn('w1', { chatKey: ck(2), title: 'Lukas' });
    assert.strictEqual(cd.flush(), false, '读不了时不写');
    assert(fs.statSync(dfile).isDirectory(), '没有被覆盖');
  }

  // ---- 删号：这个号的名字一起删，写盘 ----
  fs.rmSync(file, { force: true });
  cn = mk();
  cn.learn('w1', { chatKey: ck(1), title: 'Emma' });
  cn.learn('w2', { chatKey: ck(2), title: 'Lukas' });
  cn.flush();
  cn.dropAccount('w1');
  assert.strictEqual(cn.lookup('w1', [ck(1)]), null);
  cn.flush();
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).accounts), ['w2'], '删号后盘上也没有');
  cn.learn('w2', { chatKey: ck(3), title: 'Anna' });
  cn.keepOnly(['w3']);
  assert.strictEqual(cn.size('w2'), 0, 'keepOnly 只留还在的号');

  // ---- 上限：每个号 2000 个，最久没打开过的先删 ----
  assert.strictEqual(PER_ACC, 2000);
  cn = mk();
  for (let i = 0; i < 2005; i += 1) { t = 10000 + i; cn.learn('w1', { chatKey: ck(10000 + i), title: `Customer ${i}` }); }
  assert.strictEqual(cn.size('w1'), 2000);
  assert.strictEqual(cn.lookup('w1', [ck(10000)]), null, '最早的先删');
  assert.strictEqual(cn.lookup('w1', [ck(10004)]), null);
  assert.deepStrictEqual(cn.lookup('w1', [ck(10005)]), { name: 'Customer 5', jid: '' });
  // 又打开了一次：挪到最新，不会被删
  t = 20000; cn.learn('w1', { chatKey: ck(10005), title: 'Customer 5 renamed' });
  t = 20001; cn.learn('w1', { chatKey: ck(30000), title: 'New one' });
  assert.deepStrictEqual(cn.lookup('w1', [ck(10005)]), { name: 'Customer 5 renamed', jid: '' });
  assert.strictEqual(cn.lookup('w1', [ck(10006)]), null);
  cn.flush();
  assert.strictEqual(mk().size('w1'), 2000, '读回来也是 2000');
  // 文件里超过的，读的时候也剪
  const over = { v: 1, accounts: { w1: {} } };
  for (let i = 0; i < 2100; i += 1) over.accounts.w1[ck(40000 + i)] = { n: `C${i}`, at: i };
  fs.writeFileSync(file, JSON.stringify(over));
  const cn4 = mk();
  assert.strictEqual(cn4.size('w1'), 2000);
  assert.strictEqual(cn4.lookup('w1', [ck(40099)]), null);

  // ---- 同一个名字一天内再打开：不写盘 ----
  cn = mk();
  t = 50000;
  cn.flush();
  assert.strictEqual(cn.learn('w1', { chatKey: ck(60000), title: 'Mia' }), true, '第一次打开记下时间');
  assert.strictEqual(cn.learn('w1', { chatKey: ck(60000), title: 'Mia' }), false, '马上又打开不再写');

  console.log('check-chat-names: ok');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
