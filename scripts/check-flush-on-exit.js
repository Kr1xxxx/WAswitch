// 自检（src/exit-flush.js）：软件没走正常退出就结束时，还没写盘的数据也要在。
// 两种情况 Electron 不发 before-quit：出错退出（app.exit(1)）、Windows 关机/重启/注销（session-end 之后进程被结束）。
// 以前这时 CRM 队列只在 2 秒（队列大时 30 秒）后才写盘，刚收到的聊天就丢了，轻量号以后也不会再采到。
// 做法：像软件一样在子进程里建好队列、收一条消息，调 main.js 退出前用的 flushAll，然后马上结束进程
// （process.exit(1) 和 SIGKILL 各一次），再在同一个目录里重新读。
//   1. 不调 flushAll 直接结束：消息丢了（证明这个检查查得出原来的问题）
//   2. 出错退出：调完 process.exit(1)，消息、草稿、通知记录、弹窗记录、待回复、未读数都在
//   3. 关机：调完被系统结束（SIGKILL），消息在
//   4. 启动早期就出错：有的对象还没建好（取的时候抛错、或者是空的）、有一项写盘抛错，其他项照样写；调两次也没事
// 运行：node scripts/check-flush-on-exit.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { CrmQueue } = require('../src/crm/queue');
const { DraftStore } = require('../src/drafts');

const root = path.join(__dirname, '..');
// 代替 Electron 的 safeStorage（这里不测加密本身）
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(s, 'utf8'),
  decryptString: (b) => Buffer.from(b).toString('utf8'),
};
const ITEM = { mid: 'false_4915112345678@s.whatsapp.net_3EB0AAAA0001', peer: '4915112345678', out: false, at: 1_000_500, text: 'Hallo, ist der Preis noch gültig?' };
const CHAT = 'a1b2c3d4e5f60718';

// 子进程：上次正常退出时已经开了采集（已写盘），这次收到一条消息（只排了 2 秒后写盘），然后按 how 结束
function child(dir, how) {
  const src = (f) => JSON.stringify(path.join(root, 'src', f));
  const code = `
    const fs = require('fs');
    const { CrmQueue } = require(${src('crm/queue.js')});
    const { DraftStore } = require(${src('drafts.js')});
    const { flushAll } = require(${src('exit-flush.js')});
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s, 'utf8'), decryptString: (b) => Buffer.from(b).toString('utf8') };
    const dir = ${JSON.stringify(dir)};
    const how = ${JSON.stringify(how)};
    const q = new CrmQueue({ dir, safeStorage, now: () => 1_000_000 });
    q.enable('1'); q.saveNow();
    if (!q.add('1', ${JSON.stringify(ITEM)})) { console.log('not-queued'); process.exit(3); }
    const drafts = new DraftStore(dir + '/reply-drafts.json');
    drafts.set('1', ${JSON.stringify(CHAT)}, { text: 'Danke, bis morgen.' });
    const notifLog = () => fs.writeFileSync(dir + '/notif-log.json', '[]');
    // main.js 里弹窗记录、待回复、未读数各自的「马上写」：这里各写一个文件，看有没有被调到
    const mark = (name) => () => fs.writeFileSync(dir + '/' + name + '.json', '{}');
    const popped = mark('notify-popped');
    const unreplied = mark('unreplied');
    const unreadLast = mark('unread-last');
    const avatars = mark('avatar-sent');
    const seen = [];
    let failed = [];
    if (how === 'early') {
      // 启动早期：netLog、弹窗记录的变量还没声明（取的时候抛 ReferenceError），译文库还没建；AI 回复写盘抛错
      const get = {
        crmQueue: () => q,
        netLog: () => { throw new ReferenceError("Cannot access 'netLog' before initialization"); },
        trStore: () => null,
        drafts: () => drafts,
        aiReplies: () => ({ flush() { throw new Error('disk full'); } }),
        notifLog: () => { seen.push('notif'); notifLog(); },
        popped: () => { throw new ReferenceError("Cannot access 'poppedTimer' before initialization"); },
        unreplied: () => { seen.push('unreplied'); unreplied(); },
        unreadLast: () => { seen.push('unreadLast'); unreadLast(); },
        avatars: () => { seen.push('avatars'); avatars(); },
      };
      const quiet = () => {};
      failed.push(flushAll(get, quiet), flushAll(get, quiet));
    } else if (how !== 'none') {
      flushAll({ crmQueue: () => q, netLog: () => null, trStore: () => null, drafts: () => drafts, aiReplies: () => null, notifLog, popped, unreplied, unreadLast, avatars });
    }
    console.log(JSON.stringify({ queued: true, failed, seen }));
    if (how === 'kill') process.kill(process.pid, 'SIGKILL'); // 关机时进程被系统结束
    process.exit(1); // app.exit(1)：before-quit 不会再跑
  `;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n').pop();
  assert.ok(line && line.startsWith('{'), `子进程没跑到结束那一步：${r.stdout}${r.stderr}`);
  return { ...JSON.parse(line), status: r.status, signal: r.signal };
}

// 下次启动：同一个目录重新读
function reopen(dir) {
  const q = new CrmQueue({ dir, safeStorage, now: () => 1_001_000 });
  return {
    queued: q.stats('1').queued,
    draft: new DraftStore(path.join(dir, 'reply-drafts.json')).get('1', CHAT),
    notif: fs.existsSync(path.join(dir, 'notif-log.json')),
    others: ['notify-popped', 'unreplied', 'unread-last', 'avatar-sent'].filter((n) => fs.existsSync(path.join(dir, `${n}.json`))),
  };
}

function run(how) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-flush-exit-'));
  try {
    const c = child(dir, how);
    return { c, after: reopen(dir) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 1. 原来的情况：不写盘就结束，消息丢了
{
  const { c, after } = run('none');
  assert.strictEqual(c.status, 1);
  assert.strictEqual(after.queued, 0, '不调 flushAll 时消息应该丢了；不然这个检查查不出原来的问题');
  console.log('1 ok：不写盘就结束，消息丢了（原来的问题）');
}

// 2. 出错退出
{
  const { c, after } = run('crash');
  assert.strictEqual(c.status, 1);
  assert.strictEqual(after.queued, 1, '出错退出后消息应该还在队列里');
  assert.strictEqual(after.draft && after.draft.text, 'Danke, bis morgen.', '草稿应该在');
  assert.ok(after.notif, '通知记录应该写了');
  assert.deepStrictEqual(after.others, ['notify-popped', 'unreplied', 'unread-last', 'avatar-sent'], '弹窗记录、待回复、未读数、头像记录都应该写了');
  console.log('2 ok：出错退出，消息、草稿、通知记录、弹窗记录、待回复、未读数都在');
}

// 3. Windows 关机：调完被系统结束
{
  const { c, after } = run('kill');
  assert.strictEqual(c.signal, 'SIGKILL');
  assert.strictEqual(after.queued, 1, '关机后消息应该还在队列里');
  console.log('3 ok：关机时被结束，消息在');
}

// 4. 启动早期出错：坏掉的项跳过，其他照写；调两次没事
{
  const { c, after } = run('early');
  assert.deepStrictEqual(c.failed, [3, 3], '每次应该只有三项失败（netLog、弹窗记录没声明，AI 回复写盘出错）');
  assert.deepStrictEqual(c.seen, ['notif', 'unreplied', 'unreadLast', 'avatars', 'notif', 'unreplied', 'unreadLast', 'avatars'], '失败项后面的几项两次都写了');
  assert.strictEqual(after.queued, 1, '消息应该在');
  assert.strictEqual(after.draft && after.draft.text, 'Danke, bis morgen.', '草稿应该在');
  assert.ok(after.notif);
  assert.deepStrictEqual(after.others, ['unreplied', 'unread-last', 'avatar-sent'], '没声明的弹窗记录跳过，后面几项写了');
  console.log('4 ok：有的项没建好或写盘出错，其他照写；调两次没事');
}

console.log('check-flush-on-exit 通过');
