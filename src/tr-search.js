// 侧栏工具「搜索」：在本机存的译文记录里找客户说过的话（中文译文或原文都行）。只读，直接读文件。
// 不经过 TrStore.load：那样会把翻译栏正在用的 20 个对话挤出内存缓存。
// 译文记录的样子见 trstore.js：<dir>/<号>/<对话 hash>.json = { 原文 hash(24 位): { tr, text?, heard?, at } }，
// 每个号的别名表在 <dir>/<号>/_chats.json（alias：别名 hash -> 正式 hash），结果按正式的对话合并。
// 只有翻译过、转写过的客户消息在里面；发出去的话不存（outcache.js 只存 hash），搜不到。
// 号由主进程给（visibleAccounts），删了的号、藏起来的号的文件夹不读。查的字和结果都不进日志。
const fs = require('fs');
const path = require('path');

const FILE_RE = /^[0-9a-f]{16}\.json$/;
const CHAT_KEY = /^[0-9a-f]{16}$/;
const HEX_KEY = /^[0-9a-f]{24}$/;
const SAFE_ACC = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,79}$/; // 和 trstore.js 的 safe 一样，另外不认 _ 开头的（_out 是发出的译文）
const STAT_BATCH = 16;
const MAX_FILE = 8 * 1024 * 1024; // 比这大的文件不读
const MAX_FILES = 5000;
const MAX_CHATS = 30;
const MAX_MS = 4000;
const HITS_PER_CHAT = 3;
const SNIP = 30; // 命中的前后各留多少字
const Q_MIN = 2;
const Q_MAX = 80;

// 查的字：去掉前后空白，2 到 80 个字；不合格返回 ''
function cleanQuery(q) {
  if (typeof q !== 'string') return '';
  const t = q.trim();
  const n = [...t].length;
  return n >= Q_MIN && n <= Q_MAX ? t : '';
}

// 文件里的字是 JSON 转义过的：查的字里有引号、反斜杠、控制字符时，按原始文本先筛一遍会漏，跳过这一步
const canPrefilter = (q) => !/["\\\u0000-\u001f]/.test(q);

// 大小写不敏感地找位置。toLowerCase 改变长度的字（很少见）逐字比，找不到就当没命中位置
function findAt(s, q) {
  const low = s.toLowerCase();
  if (low.length === s.length) return low.indexOf(q);
  const chars = [...s];
  let fold = '';
  for (const c of chars) { const l = c.toLowerCase(); fold += l.length === c.length ? l : c; }
  return fold.indexOf(q);
}

// 命中那一段：前后各 30 个字，截断的地方加省略号。没命中的那一行只留开头
function snippet(s, q, at) {
  if (at < 0) return { pre: '', hit: '', post: s.length > SNIP * 2 ? `${s.slice(0, SNIP * 2)}…` : s };
  const from = Math.max(0, at - SNIP);
  const end = at + q.length;
  return {
    pre: `${from > 0 ? '…' : ''}${s.slice(from, at)}`,
    hit: s.slice(at, end),
    post: `${s.slice(end, end + SNIP)}${end + SNIP < s.length ? '…' : ''}`,
  };
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nextTurn = () => new Promise((r) => setImmediate(r));

// dir：译文文件夹；accIds：要搜的号（主进程给）；isStale：搜到一半锁了、换了人等，返回 true 就停
// 返回 { ok, more, files, chats, groups: [{ accountId, chats: [{ chatKey, keys, total, hits: [{ at, tr, text }] }] }] }
async function search({ dir, accIds, query, isStale = () => false, fsp = fs.promises, now = Date.now, maxMs = MAX_MS }) {
  const q = cleanQuery(query);
  if (!q || typeof dir !== 'string' || !dir || !Array.isArray(accIds)) return { ok: false };
  const ql = q.toLowerCase();
  const pre = canPrefilter(q);
  const start = now();
  let more = false;
  const stop = () => {
    if (isStale()) return true;
    if (now() - start >= maxMs) { more = true; return true; }
    return false;
  };

  // 1. 每个号：列文件，读一次别名表
  const accs = [];
  const seenAcc = new Set();
  for (const id of accIds) {
    if (typeof id !== 'string' || !SAFE_ACC.test(id) || seenAcc.has(id)) continue;
    seenAcc.add(id);
    if (stop()) return { ok: false, stale: isStale() };
    const accDir = path.join(dir, id);
    let names = [];
    try { names = await fsp.readdir(accDir); } catch { continue; }
    let alias = {};
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(accDir, '_chats.json'), 'utf8'));
      if (isObj(meta) && isObj(meta.alias)) alias = meta.alias;
    } catch { /* 没有或坏了：不合并别名 */ }
    const canon = (k) => {
      const to = Object.hasOwn(alias, k) ? alias[k] : null;
      return typeof to === 'string' && CHAT_KEY.test(to) ? to : k;
    };
    const group = new Map(); // 正式 hash -> 这一组的 hash
    for (const [k, to] of Object.entries(alias)) {
      if (!CHAT_KEY.test(k) || typeof to !== 'string' || !CHAT_KEY.test(to)) continue;
      if (!group.has(to)) group.set(to, new Set([to]));
      group.get(to).add(k);
    }
    accs.push({ id, accDir, canon, group, files: names.filter((n) => FILE_RE.test(n)) });
  }

  // 2. 查修改时间，16 个一批；太大的跳过；最多 5000 个，最新的先读
  const all = [];
  for (const a of accs) {
    for (let i = 0; i < a.files.length; i += STAT_BATCH) {
      if (stop()) break;
      const part = a.files.slice(i, i + STAT_BATCH);
      const st = await Promise.all(part.map((n) => fsp.stat(path.join(a.accDir, n)).catch(() => null)));
      part.forEach((n, j) => {
        const s = st[j];
        if (s && s.isFile() && s.size <= MAX_FILE) all.push({ a, name: n, mtime: s.mtimeMs });
      });
    }
  }
  if (isStale()) return { ok: false, stale: true };
  all.sort((x, y) => y.mtime - x.mtime);
  if (all.length > MAX_FILES) { more = true; all.length = MAX_FILES; }

  // 3–6. 一个一个读，先按原始文本筛，筛中了才解析；够 30 个对话、超过 4 秒、或过时了就停
  const chats = new Map(); // `${号}/${正式 hash}` -> { accountId, chatKey, total, hits }
  let files = 0;
  for (const f of all) {
    if (stop()) break;
    if (chats.size >= MAX_CHATS) { more = true; break; }
    let raw;
    try { raw = await fsp.readFile(path.join(f.a.accDir, f.name), 'utf8'); } catch { continue; }
    files += 1;
    if (pre && !raw.toLowerCase().includes(ql)) { await nextTurn(); continue; }
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 坏文件：跳过（trstore 下次读到时会备份） */ }
    raw = null;
    await nextTurn(); // 大文件解析完让一下，界面和别的事不卡
    if (!isObj(data)) continue;
    const ck = f.a.canon(f.name.slice(0, 16));
    const id = `${f.a.id}/${ck}`;
    for (const [k, r] of Object.entries(data)) {
      if (!HEX_KEY.test(k) || !isObj(r)) continue;
      const tr = typeof r.tr === 'string' ? r.tr : '';
      const text = typeof r.text === 'string' ? r.text : '';
      const hitTr = !!tr && tr.toLowerCase().includes(ql);
      const hitText = !!text && text.toLowerCase().includes(ql);
      if (!hitTr && !hitText) continue;
      let c = chats.get(id);
      if (!c) {
        if (chats.size >= MAX_CHATS) { more = true; break; }
        c = { accountId: f.a.id, chatKey: ck, total: 0, hits: [] };
        chats.set(id, c);
      }
      c.total += 1;
      const at = Number.isFinite(r.at) ? r.at : 0;
      if (c.hits.length >= HITS_PER_CHAT && at <= c.hits[c.hits.length - 1].at) continue;
      c.hits.push({ at, tr: tr ? snippet(tr, ql, hitTr ? findAt(tr, ql) : -1) : null, text: text ? snippet(text, ql, hitText ? findAt(text, ql) : -1) : null });
      c.hits.sort((x, y) => y.at - x.at);
      if (c.hits.length > HITS_PER_CHAT) c.hits.length = HITS_PER_CHAT;
    }
  }
  if (isStale()) return { ok: false, stale: true };

  // 按号分组（顺序跟 accIds，也就是侧栏的顺序），号里的对话按最近一条命中排
  const groups = [];
  for (const a of accs) {
    const list = [...chats.values()].filter((c) => c.accountId === a.id)
      .map((c) => ({ ...c, keys: [...(a.group.get(c.chatKey) || [c.chatKey])] }))
      .sort((x, y) => (y.hits[0] ? y.hits[0].at : 0) - (x.hits[0] ? x.hits[0].at : 0));
    if (list.length) groups.push({ accountId: a.id, chats: list });
  }
  return { ok: true, more, files, chats: chats.size, groups };
}

module.exports = { search, cleanQuery, snippet, MAX_FILES, MAX_CHATS, MAX_FILE, HITS_PER_CHAT, Q_MIN, Q_MAX };
