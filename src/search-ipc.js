// 侧栏「搜索」的两个界面请求（main.js 只负责建它、转发）：search:run 搜，search:open 打开搜到的对话。
// 守卫都在这里，依赖由主进程传进来，自检（scripts/check-search-ipc.js）换成假的：
//   - 锁着（聊天锁、登录锁、强制更新）不搜、不开；
//   - 搜哪些号只看 visibleAccounts()（删了的、停着的号不在里面），界面传来的号一概不用；
//   - 搜之前记下代数和登录的人：等结果期间锁了、换了人、reset() 了，结果作废（{ ok: false }）；
//   - 打开时只认上次搜到的对话（号 + 对话 hash），名字、jid 在主进程查，界面只给号和 hash；
//   - 没记下名字（轻量号没有 jid）、输入框有字、开不了：只切到那个号，不刷新页面，不带 force；
//   - 日志只记个数，不记查的字和结果。
// deps：locked() member() visibleAccounts() findAcc(id) isLite(acc) dir() flush() search(opts) names()（有 lookup(id, keys)）
//       opener（有 open(id, key)）activate(id) showing(id)（已经在这个号的账号页） log(line) onReset()
const { cleanQuery } = require('./tr-search');

const CHAT_HASH = /^[0-9a-f]{16}$/;
const RESULTS = new Set(['opened', 'already', 'busy', 'gone', 'switched', 'not_empty', 'failed']);

function createSearchIpc(deps) {
  let gen = 0;
  let keys = new Map(); // 上次搜到的对话：`${号}/${正式 hash}` -> 这一组的 hash（只有 hash）

  function reset() {
    gen += 1;
    keys = new Map();
    if (typeof deps.onReset === 'function') deps.onReset();
  }

  async function run(data) {
    if (deps.locked()) return { ok: false };
    const q = cleanQuery(data && data.q);
    const dir = deps.dir();
    if (!q || !dir) return { ok: false };
    const my = ++gen;
    const member = deps.member();
    const stale = () => my !== gen || deps.locked() || deps.member() !== member;
    try { deps.flush(); } catch { /* 写不进去的下次再写；盘上已有的照样搜 */ }
    let r = null;
    try { r = await deps.search({ dir, accIds: deps.visibleAccounts().map((a) => a.id), query: q, isStale: stale }); } catch { r = null; }
    if (!r || !r.ok || stale()) return { ok: false };
    deps.log(`搜索：读了 ${Number(r.files) || 0} 个文件，命中 ${Number(r.chats) || 0} 个对话`);
    const next = new Map();
    const groups = [];
    for (const g of r.groups || []) {
      if (!deps.findAcc(g.accountId)) continue;
      groups.push({
        accountId: g.accountId,
        chats: g.chats.map((c) => {
          next.set(`${g.accountId}/${c.chatKey}`, c.keys);
          const e = deps.names().lookup(g.accountId, c.keys);
          return { chatKey: c.chatKey, name: e ? e.name : '', total: c.total, hits: c.hits };
        }),
      });
    }
    keys = next;
    return { ok: true, more: !!r.more, groups };
  }

  // 第二个开法（createUnrepliedOpener）的 store().entry：只认上次搜到的对话
  function entry(id, key) {
    const k = keys.get(`${id}/${key}`);
    const e = k ? deps.names().lookup(id, k) : null;
    return e ? { name: e.name, jid: e.jid || '', digits: '' } : null;
  }

  async function open(data) {
    if (deps.locked()) return { result: 'gone' };
    if (!data || typeof data.accountId !== 'string' || typeof data.chatKey !== 'string' || !CHAT_HASH.test(data.chatKey)) return { result: 'gone' };
    const acc = deps.findAcc(data.accountId);
    const k = keys.get(`${data.accountId}/${data.chatKey}`);
    if (!acc || !k) return { result: 'gone' };
    const toAccount = async () => {
      if (deps.locked() || !deps.findAcc(acc.id) || deps.showing(acc.id)) return;
      await deps.activate(acc.id);
    };
    const e = deps.names().lookup(acc.id, k);
    // 没记下名字（这版以前翻译的对话、轻量号没有 jid）：只切到那个号
    if (!e || (deps.isLite(acc) && !e.jid)) { await toAccount(); return { result: 'switched' }; }
    const r = await deps.opener.open(acc.id, data.chatKey);
    const result = r && RESULTS.has(r.result) ? r.result : 'failed';
    if (['not_empty', 'failed', 'switched'].includes(result)) await toAccount();
    return { result };
  }

  return { run, open, entry, reset };
}

module.exports = { createSearchIpc };
