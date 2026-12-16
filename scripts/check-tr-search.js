// 自检：src/tr-search.js（侧栏「搜索」在本机译文记录里找客户说过的话）。
// 中文、原文都搜得到，大小写不敏感，别名合并到正式对话，_chats.json / .broken / _out 不当对话读，
// 删了的号的文件夹不读，查的字带引号，2 MB 的文件，上限（30 个对话、5000 个文件、8 MB、4 秒）和 more，
// 搜到一半过时了，每个文件之间让出事件循环（数 setImmediate 的轮数，不看毫秒）。
// 用法：node scripts/check-tr-search.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { search, cleanQuery, snippet } = require('../src/tr-search');

const hex = (n, len) => n.toString(16).padStart(len, '0');
const ck = (n) => hex(n, 16); // 对话 hash
const tk = (n) => hex(n, 24); // 原文 hash

function writeChat(dir, acc, chat, recs, mtimeSec) {
  fs.mkdirSync(path.join(dir, acc), { recursive: true });
  const f = path.join(dir, acc, typeof chat === 'string' && !/^[0-9a-f]{16}$/.test(chat) ? chat : `${chat}.json`);
  fs.writeFileSync(f, JSON.stringify(recs));
  if (mtimeSec) fs.utimesSync(f, mtimeSec, mtimeSec);
  return f;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-trsearch-'));
  try {
    // ---- 查的字 ----
    assert.strictEqual(cleanQuery(' a '), '', '1 个字不搜');
    assert.strictEqual(cleanQuery('  ab  '), 'ab');
    assert.strictEqual(cleanQuery('x'.repeat(81)), '', '超过 80 个字不搜');
    assert.strictEqual(cleanQuery('x'.repeat(80)).length, 80);
    assert.strictEqual(cleanQuery(42), '');
    assert.deepStrictEqual(await search({ dir, accIds: ['w1'], query: 'a' }), { ok: false });

    // ---- 片段 ----
    const long = `${'a'.repeat(40)}Berlin${'b'.repeat(40)}`;
    assert.deepStrictEqual(snippet(long, 'berlin', 40), { pre: `…${'a'.repeat(30)}`, hit: 'Berlin', post: `${'b'.repeat(30)}…` });
    assert.deepStrictEqual(snippet('Hallo Berlin', 'berlin', 6), { pre: 'Hallo ', hit: 'Berlin', post: '' });
    assert.deepStrictEqual(snippet('短', 'x', -1), { pre: '', hit: '', post: '短' });

    // ---- 基本：两个号，一个删了的号的文件夹 ----
    const now = Math.floor(Date.now() / 1000);
    writeChat(dir, 'w1', ck(1), {
      [tk(1)]: { tr: '这款假睫毛周五前能寄到柏林吗？', text: 'Können Sie die Wimpern bis Freitag nach Berlin schicken?', at: 1000 },
      [tk(2)]: { tr: '谢谢', text: 'Danke schön', at: 2000 },
      _view: { at: 1, list: [] },
    }, now - 10);
    writeChat(dir, 'l1', ck(2), {
      [tk(3)]: { tr: '我想要 38 码的', text: '¿Tienen la talla 38 en negro?', at: 3000 },
      [tk(4)]: { tr: '', text: 'Hola, ¿me llamas mañana?', heard: true, at: 3500 }, // 语音转写，还没翻
    }, now - 20);
    writeChat(dir, 'gone', ck(3), { [tk(5)]: { tr: '柏林的仓库', text: 'Lager in Berlin', at: 4000 } }, now);
    // 不当对话读的
    writeChat(dir, 'w1', '_chats.json', { alias: {}, seen: {}, note: 'Berlin 柏林' });
    writeChat(dir, 'w1', `${ck(9)}.json.broken-1700000000000`, { [tk(6)]: { tr: '柏林', text: 'Berlin', at: 1 } });
    writeChat(dir, 'w1', 'notes.json', { [tk(7)]: { tr: '柏林', text: 'Berlin', at: 1 } });
    writeChat(dir, '_out', 'replies', { [tk(8)]: { tr: '柏林', at: 1 } });
    fs.renameSync(path.join(dir, '_out', 'replies'), path.join(dir, '_out', 'replies.json'));

    const read = [];
    const readFiles = [];
    const spy = {
      readdir: (p, ...a) => { read.push(p); return fs.promises.readdir(p, ...a); },
      readFile: (p, ...a) => { read.push(p); readFiles.push(path.basename(p)); return fs.promises.readFile(p, ...a); },
      stat: (p) => { read.push(p); return fs.promises.stat(p); },
    };
    let r = await search({ dir, accIds: ['w1', 'l1', '_out'], query: '柏林', fsp: spy });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.more, false);
    assert.deepStrictEqual(r.groups.map((g) => g.accountId), ['w1'], `只有 w1 有中文命中 ${JSON.stringify(r.groups)}`);
    assert.strictEqual(r.groups[0].chats.length, 1);
    let c = r.groups[0].chats[0];
    assert.strictEqual(c.chatKey, ck(1));
    assert.strictEqual(c.total, 1);
    assert.deepStrictEqual(c.hits[0].tr, { pre: '这款假睫毛周五前能寄到', hit: '柏林', post: '吗？' });
    assert.deepStrictEqual(c.hits[0].text.hit, '', '原文这一行没命中：不高亮');
    assert(!read.some((p) => p.split(path.sep).includes('gone')), '删了的号的文件夹一个都不读');
    assert(!read.some((p) => p.split(path.sep).includes('_out')), '_out 不当号读');
    assert.deepStrictEqual(readFiles.sort(), ['_chats.json', '_chats.json', `${ck(1)}.json`, `${ck(2)}.json`].sort(), `.broken 和别的文件不读 ${readFiles}`);
    assert.strictEqual(r.files, 2, `两个号各读了一个对话文件 ${r.files}`);

    // 原文、大小写不敏感
    r = await search({ dir, accIds: ['w1', 'l1'], query: 'BERLIN' });
    assert.strictEqual(r.chats, 1, '原文大小写不敏感');
    assert.strictEqual(r.groups[0].chats[0].hits[0].text.hit, 'Berlin');
    r = await search({ dir, accIds: ['w1', 'l1'], query: 'talla 38' });
    assert.deepStrictEqual(r.groups.map((g) => g.accountId), ['l1']);
    r = await search({ dir, accIds: ['w1', 'l1'], query: 'mañana' });
    assert.strictEqual(r.chats, 1, '语音转写的原文也搜得到');
    assert.strictEqual(r.groups[0].chats[0].hits[0].tr, null, '没有译文时这一行是空的');
    // 侧栏顺序：accIds 的顺序
    r = await search({ dir, accIds: ['l1', 'w1'], query: '38' });
    assert.deepStrictEqual(r.groups.map((g) => g.accountId), ['l1']);

    // ---- 查的字里有引号、反斜杠（文件里是转义过的，不能按原始文本先筛） ----
    writeChat(dir, 'w1', ck(4), { [tk(9)]: { tr: '要"大号"的', text: 'I need size "L" please, path C:\\shop', at: 5000 } }, now - 30);
    r = await search({ dir, accIds: ['w1'], query: 'size "L"' });
    assert.strictEqual(r.chats, 1, '带引号的也找得到');
    assert.strictEqual(r.groups[0].chats[0].hits[0].text.hit, 'size "L"');
    r = await search({ dir, accIds: ['w1'], query: 'C:\\shop' });
    assert.strictEqual(r.chats, 1, '带反斜杠的也找得到');

    // ---- 别名：两个 hash 的文件合并到正式的那个 ----
    writeChat(dir, 'a2', ck(10), { [tk(10)]: { tr: '样品什么时候发？', text: 'When will you ship the samples?', at: 100 } }, now - 50);
    writeChat(dir, 'a2', ck(11), {
      [tk(11)]: { tr: '样品收到了', text: 'Samples received, thanks', at: 300 },
      [tk(12)]: { tr: '样品不错', text: 'The samples look great', at: 200 },
      [tk(13)]: { tr: '还要样品', text: 'More samples please', at: 400 },
    }, now - 40);
    writeChat(dir, 'a2', '_chats.json', { alias: { [ck(11)]: ck(10) }, seen: {} });
    r = await search({ dir, accIds: ['a2'], query: 'samples' });
    assert.strictEqual(r.chats, 1, `别名合并成一个对话 ${JSON.stringify(r.groups)}`);
    c = r.groups[0].chats[0];
    assert.strictEqual(c.chatKey, ck(10), '用正式的 hash');
    assert.deepStrictEqual(c.keys.sort(), [ck(10), ck(11)].sort(), '带上这一组的 hash（主进程查名字用）');
    assert.strictEqual(c.total, 4, '共 4 条');
    assert.deepStrictEqual(c.hits.map((h) => h.at), [400, 300, 200], '最多 3 条，最新的在前');

    // ---- 2 MB 的文件 ----
    const big = {};
    for (let i = 0; i < 9000; i += 1) big[tk(100000 + i)] = { tr: `第 ${i} 条普通的话，没有要找的字。`.padEnd(60, '。'), text: `Regular message number ${i} with nothing special in it at all.`.padEnd(120, '.'), at: i };
    big[tk(999999)] = { tr: '请把发票寄到马德里', text: 'Please send the invoice to Madrid', at: 99999 };
    const bigFile = writeChat(dir, 'b1', ck(20), big, now);
    assert(fs.statSync(bigFile).size > 2 * 1024 * 1024, '测试文件要超过 2 MB');
    r = await search({ dir, accIds: ['b1'], query: 'madrid' });
    assert.strictEqual(r.chats, 1, '2 MB 的文件里也找得到');
    assert.deepStrictEqual(r.groups[0].chats[0].hits[0].tr, { pre: '', hit: '', post: '请把发票寄到马德里' }, '译文没命中时只留开头、不高亮');
    assert.strictEqual(r.groups[0].chats[0].hits[0].text.hit, 'Madrid');

    // ---- 超过 8 MB 的不读 ----
    const huge = {};
    for (let i = 0; i < 40000; i += 1) huge[tk(200000 + i)] = { tr: 'x'.repeat(100), text: 'y'.repeat(120), at: i };
    huge[tk(888888)] = { tr: '里斯本', text: 'Lisbon', at: 1 };
    const hugeFile = writeChat(dir, 'h1', ck(21), huge, now);
    assert(fs.statSync(hugeFile).size > 8 * 1024 * 1024);
    r = await search({ dir, accIds: ['h1'], query: 'lisbon' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.chats, 0, '超过 8 MB 的文件跳过');
    assert.strictEqual(r.files, 0);

    // ---- 30 个对话就停，more ----
    for (let i = 0; i < 35; i += 1) writeChat(dir, 'm1', ck(1000 + i), { [tk(i + 1)]: { tr: '报价单', text: `Quote request ${i}`, at: i }, [tk(9999)]: { tr: '你好', text: 'Hello', at: 0 } }, now - i);
    r = await search({ dir, accIds: ['m1'], query: 'quote request' });
    assert.strictEqual(r.chats, 30, '最多 30 个对话');
    assert.strictEqual(r.more, true, '没搜完：more');
    assert.strictEqual(r.groups[0].chats[0].chatKey, ck(1000 + 29), '命中时间最新的对话排第一');
    assert(r.groups[0].chats.every((x) => x.chatKey <= ck(1000 + 29) && x.chatKey >= ck(1000)), '读的是最新修改的 30 个文件');

    // ---- 5000 个文件就停 ----
    const many = path.join(dir, 'f1');
    fs.mkdirSync(many);
    for (let i = 0; i < 5003; i += 1) fs.writeFileSync(path.join(many, `${ck(50000 + i)}.json`), '{}');
    r = await search({ dir, accIds: ['f1'], query: 'nothing here' });
    assert.strictEqual(r.files, 5000, `最多读 5000 个文件，实际 ${r.files}`);
    assert.strictEqual(r.more, true);

    // ---- 4 秒就停（假时钟，每问一次走 1 秒） ----
    let t = 0;
    r = await search({ dir, accIds: ['m1'], query: 'quote request', now: () => { t += 1000; return t; } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.more, true, '超过 4 秒：more');
    assert(r.files < 35, `超过 4 秒就不再读 ${r.files}`);

    // ---- 查修改时间时就过了 4 秒：一个文件都没读，more，没有结果（界面说没搜完，不说没找到） ----
    let clock = 0;
    r = await search({
      dir, accIds: ['m1'], query: 'quote request', now: () => clock,
      fsp: { ...fs.promises, stat: (p) => { clock += 5000; return fs.promises.stat(p); } },
    });
    assert.deepStrictEqual({ ok: r.ok, more: r.more, files: r.files, chats: r.chats, groups: r.groups }, { ok: true, more: true, files: 0, chats: 0, groups: [] }, `查修改时间时超时 ${JSON.stringify(r)}`);

    // ---- 过时了（锁了、换了人）：ok:false，不再往下读 ----
    let n = 0;
    r = await search({ dir, accIds: ['m1'], query: 'quote request', isStale: () => { n += 1; return n > 5; } });
    assert.deepStrictEqual({ ok: r.ok, groups: r.groups }, { ok: false, groups: undefined }, '过时了不返回结果');
    const staleRead = [];
    let flip = false;
    r = await search({
      dir, accIds: ['m1'], query: 'quote request', isStale: () => flip,
      fsp: { ...spy, readFile: (p, ...a) => { staleRead.push(p); if (staleRead.length === 3) flip = true; return fs.promises.readFile(p, ...a); } },
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(staleRead.length, 3, `过时后不再读文件 ${staleRead.length}`);

    // ---- 每个文件之间让出事件循环：数 setImmediate 的轮数 ----
    let turns = 0;
    let spinning = true;
    const spin = () => { if (!spinning) return; turns += 1; setImmediate(spin); };
    setImmediate(spin);
    r = await search({ dir, accIds: ['m1'], query: 'nothing at all', fsp: { ...fs.promises, readFile: async (p, enc) => fs.readFileSync(p, enc) } });
    spinning = false;
    assert.strictEqual(r.files, 35);
    assert(turns >= r.files, `每读一个文件至少让一轮：读了 ${r.files} 个，让了 ${turns} 轮`);
    // 命中、要解析的文件也让
    turns = 0; spinning = true; setImmediate(spin);
    r = await search({ dir, accIds: ['m1'], query: 'quote', fsp: { ...fs.promises, readFile: async (p, enc) => fs.readFileSync(p, enc) } });
    spinning = false;
    assert(turns >= r.files, `解析后也让：读了 ${r.files} 个，让了 ${turns} 轮`);

    // ---- 坏文件、没有文件夹 ----
    fs.writeFileSync(path.join(dir, 'w1', `${ck(30)}.json`), '{ not json Berlin');
    r = await search({ dir, accIds: ['w1', 'nobody'], query: 'berlin' });
    assert.strictEqual(r.ok, true, '坏文件和没有的文件夹跳过');
    assert.strictEqual(r.chats, 1);

    console.log('check-tr-search: ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
