// 自检：src/search-ipc.js（侧栏「搜索」的 search:run / search:open 守卫），假的主进程依赖。
//   1. 等结果期间锁了、换了人、reset() 了：{ ok: false }（搜索本身不看 isStale 也一样）；reset() 以后上次的对话打不开；
//      等结果期间号停了、删了：那一组去掉、打不开；先写盘再搜，写盘出错照样搜
//   2. 搜哪些号只看 visibleAccounts()，界面传来的号不用
//   3. 打开：停着的、删了的、不认得的号 gone；hash 不对、不是上次搜到的 gone；锁着 gone
//   4. not_empty / failed / switched 只切号，开的时候从不带 force；没记下名字、轻量号没有 jid 只切号
//   5. 日志只有个数那一行，不含查的字
//   6. main.js 里 searchReset() 紧跟在锁屏、换人、令牌没了、退出登录这几处的 clearDownloadToast() 后面（删一处就失败）
// 用法：node scripts/check-search-ipc.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createSearchIpc } = require('../src/search-ipc');

const H1 = '00000000000000a1';
const H2 = '00000000000000a2';
const H3 = '00000000000000a3';

function harness() {
  const st = {
    locked: false,
    member: 'emma@example.com',
    accounts: [{ id: 'w1', mode: 'web' }, { id: 'l1', mode: 'lite' }, { id: 'p1', mode: 'web', parked: true }],
    names: { [`w1/${H1}`]: { name: 'Emma Schneider', jid: '' }, [`l1/${H2}`]: { name: 'Carlos García', jid: '' }, [`w1/${H3}`]: { name: 'Lukas Weber', jid: '' } },
    showing: null,
    openResult: { result: 'opened' },
    pending: null, // 设成 true：search 挂着，等 release
  };
  const calls = [];
  const logs = [];
  let release = null;
  const result = (accIds) => ({
    ok: true, more: false, files: 3, chats: 2,
    groups: accIds.map((id) => ({ accountId: id, chats: [{ chatKey: id === 'l1' ? H2 : H1, keys: [id === 'l1' ? H2 : H1], total: 1, hits: [{ at: 1, tr: { pre: '', hit: 'Berlin', post: '' }, text: null }] }] }))
      .concat([{ accountId: 'w1', chats: [{ chatKey: H3, keys: [H3], total: 1, hits: [] }] }]),
  });
  const visible = () => st.accounts.filter((a) => !a.parked);
  const ipc = createSearchIpc({
    locked: () => st.locked,
    member: () => st.member,
    visibleAccounts: visible,
    findAcc: (id) => visible().find((a) => a.id === id) || null,
    isLite: (a) => a.mode === 'lite',
    dir: () => '/tmp/translations',
    flush: () => { calls.push(['flush']); if (st.flushThrows) throw new Error('disk full'); },
    search: async (opts) => {
      calls.push(['search', opts.accIds.slice(), opts.query]);
      if (st.pending) await new Promise((r) => { release = r; });
      if (!st.ignoreStale && opts.isStale()) return { ok: false, stale: true };
      return result(opts.accIds);
    },
    names: () => ({ lookup: (id, keys) => { for (const k of keys) if (st.names[`${id}/${k}`]) return st.names[`${id}/${k}`]; return null; } }),
    opener: { open: async (...a) => { calls.push(['open', ...a]); return st.openResult; } },
    activate: async (id) => { calls.push(['activate', id]); st.showing = id; },
    showing: (id) => st.showing === id,
    log: (line) => logs.push(line),
    onReset: () => calls.push(['onReset']),
  });
  return { st, calls, logs, ipc, release: () => release && release() };
}

(async () => {
  // ---- 2. 号只从 visibleAccounts() 来；结果里只留找得到的号 ----
  let h = harness();
  let r = await h.ipc.run({ q: '  Berlin ', accIds: ['p1', 'gone'], accountId: 'p1' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(h.calls.find((c) => c[0] === 'search'), ['search', ['w1', 'l1'], 'Berlin'], '只搜可见的号，界面给的号不用');
  assert.deepStrictEqual(r.groups.map((g) => g.accountId), ['w1', 'l1', 'w1']);
  assert.strictEqual(r.groups[0].chats[0].name, 'Emma Schneider', '名字在主进程查');
  assert(!JSON.stringify(r).includes('keys'), '别名 hash 不交给界面');
  assert.deepStrictEqual(await h.ipc.run({ q: 'B' }), { ok: false }, '1 个字不搜');
  assert.deepStrictEqual(await h.ipc.run(null), { ok: false });

  // ---- 5. 日志只有个数那一行 ----
  assert.deepStrictEqual(h.logs, ['搜索：读了 3 个文件，命中 2 个对话']);
  assert(!h.logs.some((l) => /Berlin/i.test(l)), '日志里没有查的字');

  // ---- 1. 等结果期间锁了、换了人、reset()、又搜了一次：作废 ----
  for (const [what, act] of [
    ['锁了', (x) => { x.st.locked = true; }],
    ['换了人', (x) => { x.st.member = 'lukas@example.com'; }],
    ['reset', (x) => x.ipc.reset()],
  ]) {
    h = harness();
    h.st.pending = true;
    const p = h.ipc.run({ q: 'Berlin' });
    await new Promise((res) => setImmediate(res));
    act(h);
    h.release();
    assert.deepStrictEqual(await p, { ok: false }, `等结果期间${what}：作废`);
    assert.deepStrictEqual(h.logs, [], `${what}：不记日志`);
    h.st.locked = false;
    assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, `${what}：作废的结果打不开`);
  }
  h = harness();
  h.st.pending = true;
  const first = h.ipc.run({ q: 'Berlin' });
  await new Promise((res) => setImmediate(res));
  h.st.pending = false;
  const firstRelease = h.release;
  const second = await h.ipc.run({ q: 'Madrid' });
  firstRelease();
  assert.deepStrictEqual(await first, { ok: false }, '又搜了一次：前一次作废');
  assert.strictEqual(second.ok, true);
  h = harness();
  h.st.locked = true;
  assert.deepStrictEqual(await h.ipc.run({ q: 'Berlin' }), { ok: false }, '锁着不搜');
  assert(!h.calls.some((c) => c[0] === 'search'));
  // reset 通知界面
  h.ipc.reset();
  assert(h.calls.some((c) => c[0] === 'onReset'), 'reset() 发 search:reset');

  // ---- 1b. 搜索本身不看 isStale、照常返回：回来以后还要再查一次，结果作废，不记下可打开的对话 ----
  for (const [what, act] of [
    ['锁了', (x) => { x.st.locked = true; }],
    ['换了人', (x) => { x.st.member = 'lukas@example.com'; }],
  ]) {
    h = harness();
    h.st.pending = true;
    h.st.ignoreStale = true;
    const p = h.ipc.run({ q: 'Berlin' });
    await new Promise((res) => setImmediate(res));
    act(h);
    h.release();
    assert.deepStrictEqual(await p, { ok: false }, `搜索没看 isStale、等结果期间${what}：回来后还是作废`);
    assert.deepStrictEqual(h.logs, [], `${what}：不记日志`);
    h.st.locked = false;
    h.st.member = 'emma@example.com';
    assert.strictEqual(h.ipc.entry('w1', H1), null, `${what}：作废的结果不记下`);
    assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, `${what}：作废的结果打不开`);
  }

  // ---- 1c. 搜成功以后 reset()：记下的对话清掉，打不开 ----
  h = harness();
  r = await h.ipc.run({ q: 'Berlin' });
  assert.strictEqual(r.ok, true);
  assert(h.ipc.entry('w1', H1), '搜成功后记下了');
  h.ipc.reset();
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, 'reset() 以后上次的对话打不开');
  assert.strictEqual(h.ipc.entry('w1', H1), null);
  assert(!h.calls.some((c) => c[0] === 'open' || c[0] === 'activate'));

  // ---- 1d. 等结果期间号停了、删了：结果里去掉那个号，它的对话打不开（恢复了也打不开） ----
  for (const [what, act, undo] of [
    ['停了', (x) => { x.st.accounts.find((a) => a.id === 'w1').parked = true; }, (x) => { x.st.accounts.find((a) => a.id === 'w1').parked = false; }],
    ['删了', (x) => { x.saved = x.st.accounts; x.st.accounts = x.st.accounts.filter((a) => a.id !== 'w1'); }, (x) => { x.st.accounts = x.saved; }],
  ]) {
    h = harness();
    h.st.pending = true;
    const p = h.ipc.run({ q: 'Berlin' });
    await new Promise((res) => setImmediate(res));
    act(h);
    h.release();
    r = await p;
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.groups.map((g) => g.accountId), ['l1'], `等结果期间号${what}：那一组去掉`);
    assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, `号${what}：打不开`);
    undo(h);
    assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, `号${what}又回来：上次没列出来的对话也打不开`);
    assert.strictEqual(h.ipc.entry('w1', H1), null);
    assert(!h.calls.some((c) => c[0] === 'open' || c[0] === 'activate'));
  }

  // ---- 1e. 先写盘再搜；写盘出错照样搜 ----
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'flush' || c[0] === 'search').map((c) => c[0]), ['flush', 'search'], '先把没写盘的译文写掉再搜');
  h = harness();
  h.st.flushThrows = true;
  r = await h.ipc.run({ q: 'Berlin' });
  assert.strictEqual(r.ok, true, '写盘出错照样搜');
  assert.deepStrictEqual(h.calls.map((c) => c[0]), ['flush', 'search']);

  // ---- 3. 打开：号、hash 都要对上上次搜到的 ----
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  for (const bad of [
    { accountId: 'w1', chatKey: 'ZZ' },
    { accountId: 'w1', chatKey: H1.toUpperCase() },
    { accountId: 'w1', chatKey: '00000000000000ff' }, // 不是上次搜到的
    { accountId: 'l1', chatKey: H1 }, // 别的号的 hash
    { accountId: 'gone', chatKey: H1 },
    { accountId: 42, chatKey: H1 },
    null,
  ]) assert.deepStrictEqual(await h.ipc.open(bad), { result: 'gone' }, `打不开 ${JSON.stringify(bad)}`);
  // 停着的号、删了的号
  h.st.accounts.find((a) => a.id === 'w1').parked = true;
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, '停着的号打不开');
  h.st.accounts.find((a) => a.id === 'w1').parked = false;
  h.st.accounts = h.st.accounts.filter((a) => a.id !== 'l1');
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'l1', chatKey: H2 }), { result: 'gone' }, '删了的号打不开');
  h.st.locked = true;
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'gone' }, '锁着打不开');
  assert(!h.calls.some((c) => c[0] === 'open' || c[0] === 'activate'), `上面这些既不开也不切号 ${JSON.stringify(h.calls)}`);
  assert.strictEqual(h.ipc.entry('w1', '00000000000000ff'), null, 'entry 只认上次搜到的');
  assert.deepStrictEqual(h.ipc.entry('w1', H1), { name: 'Emma Schneider', jid: '', digits: '' });

  // ---- 4. 开不了只切号，从不带 force ----
  for (const res of ['not_empty', 'failed', 'switched', 'weird']) {
    h = harness();
    await h.ipc.run({ q: 'Berlin' });
    h.st.openResult = { result: res };
    r = await h.ipc.open({ accountId: 'w1', chatKey: H1, force: true });
    assert.deepStrictEqual(r, { result: res === 'weird' ? 'failed' : res });
    const opens = h.calls.filter((c) => c[0] === 'open');
    assert.deepStrictEqual(opens, [['open', 'w1', H1]], `${res}：开的时候只给号和 hash，不带 force`);
    assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'activate'), [['activate', 'w1']], `${res}：只切到那个号`);
  }
  // 已经在这个号：不再切
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  h.st.openResult = { result: 'not_empty' };
  h.st.showing = 'w1';
  await h.ipc.open({ accountId: 'w1', chatKey: H1 });
  assert(!h.calls.some((c) => c[0] === 'activate'), '已经在这个号的账号页：不再切');
  // 打开成功：不额外切号
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H1 }), { result: 'opened' });
  assert(!h.calls.some((c) => c[0] === 'activate'));
  // 没记下名字：只切号，不开
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  delete h.st.names[`w1/${H3}`];
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'w1', chatKey: H3 }), { result: 'switched' });
  assert(!h.calls.some((c) => c[0] === 'open'), '没有名字不开');
  assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'activate'), [['activate', 'w1']]);
  // 轻量号没有 jid：只切号
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'l1', chatKey: H2 }), { result: 'switched' });
  assert(!h.calls.some((c) => c[0] === 'open'), '轻量号没有 jid 不开');
  assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'activate'), [['activate', 'l1']]);
  // 轻量号有 jid：开
  h = harness();
  h.st.names[`l1/${H2}`].jid = '34612345678@s.whatsapp.net';
  await h.ipc.run({ q: 'Berlin' });
  assert.deepStrictEqual(await h.ipc.open({ accountId: 'l1', chatKey: H2 }), { result: 'opened' });
  assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'open'), [['open', 'l1', H2]]);
  // 等开的时候锁了：不再切号
  h = harness();
  await h.ipc.run({ q: 'Berlin' });
  h.st.openResult = { result: 'not_empty' };
  const open0 = h.ipc.open({ accountId: 'w1', chatKey: H1 });
  h.st.locked = true; // opener.open 是异步的：在它返回之前锁上
  assert.deepStrictEqual(await open0, { result: 'not_empty' });
  assert(!h.calls.some((c) => c[0] === 'activate'), '开的时候锁了：不再切号');

  // ---- 6. main.js：searchReset() 紧跟在这几处的 clearDownloadToast() 后面 ----
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const sites = [
    ['锁屏', 'function setLocked('],
    ['登录锁', 'async function checkLoginLock('],
    ['换了人', 'personChanged: () => {'],
    ['令牌没了', 'onTokenGone: () => {'],
    ['退出登录', "handleShell('team:logout'"],
  ];
  for (const [what, anchor] of sites) {
    const at = main.indexOf(anchor);
    assert(at >= 0, `main.js 里找不到 ${anchor}`);
    const c = main.indexOf('clearDownloadToast();', at);
    assert(c > at, `${what}：找不到 clearDownloadToast()`);
    const after = main.slice(c + 'clearDownloadToast();'.length).trimStart();
    assert(after.startsWith('searchReset();'), `${what}：clearDownloadToast() 后面要紧跟 searchReset()`);
  }
  assert(/function searchReset\(\) \{ searchIpc\.reset\(\); \}/.test(main), 'searchReset() 走 searchIpc.reset()');
  assert(/handleShell\('search:run', \(data\) => searchIpc\.run\(data\)\)/.test(main) && /handleShell\('search:open', \(data\) => searchIpc\.open\(data\)\)/.test(main), 'search:run / search:open 只转发给 searchIpc');

  console.log('check-search-ipc: ok');
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
