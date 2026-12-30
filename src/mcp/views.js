// 每动一步给 AI 的是页面哪里变了，不是整页。和「上次真的给过它的那一页」比：它两次调用之间来的新消息也算在变化里。
// had：页面 -> { text 上次给它的样子, under 弹窗盖上之前给它的样子, at 什么时候给的 }，一个连接一份（server.js 的 entry.had）。
// 有的 AI 软件换了新对话还用同一个连接：隔久了没用就作废，不然新对话会拿到和它没见过的页面比的变化。
// 一次调用里可能点了几下、只把最后一下给 AI，所以每一下都和 had 比；结果发出去时（delivered）才换掉 had。
const COVERED = '（弹窗后面的点不到，没列）'; // 和 ai-page-lib.js 的一样
const CUT = '……（这一屏太长'; // 同上：后面的没给，少了哪些说不准
const OLD_MS = 3 * 60 * 1000;
const BIG = 0.6; // 变化写出来有整页的这么长，就给整页

const idOf = (line) => (/^\s*(@m?\d+) /.exec(line) || [])[1] || '';
const cut = (s, n) => { const a = Array.from(s); return a.length > n ? `${a.slice(0, n).join('')}…` : s; };
// @3 @4 @5 @9 写成 @3-@5 @9
function short(ids) {
  const out = [];
  for (const id of ids) {
    const n = Number(id.replace(/\D/g, ''));
    const last = out.at(-1);
    if (last && !id.startsWith('@m') && !last.menu && n === last.to + 1) last.to = n; else out.push({ id, from: n, to: n, menu: id.startsWith('@m') });
  }
  return out.map((x) => (x.menu || x.from === x.to ? x.id : `@${x.from}-@${x.to}`)).join(' ');
}

// 从 a 变成 b，返回几行说明；没变是 ''。带编号的按编号比；没编号的字按有几行一样的比
function diff(a, b) {
  const [[, ...was], [, ...now]] = [a.split('\n'), b.split('\n')]; // 第一行是哪个页面、开着谁，每次都给
  const before = new Map(was.filter(idOf).map((l) => [idOf(l), l]));
  const after = new Set(now.map(idOf));
  const plain = new Map();
  for (const l of was) if (l && !idOf(l)) plain.set(l, (plain.get(l) || 0) + 1);
  const [changed, added] = [[], []];
  for (const l of now) {
    const id = idOf(l);
    if (id) { if (!before.has(id)) added.push(l); else if (before.get(id) !== l) changed.push(l.trim()); } else if (plain.get(l)) plain.set(l, plain.get(l) - 1); else if (l) added.push(l);
  }
  const ids = [...before.keys()].filter((id) => !after.has(id));
  const order = (lines, has) => lines.map(idOf).filter((id) => id && has.has(id)).join(' ');
  const moved = order(was, after) !== order(now, before);
  const words = [...plain].flatMap(([l, n]) => Array(n).fill(l)).filter((l) => l !== COVERED);
  const out = [];
  if (changed.length) out.push('变了：', ...changed);
  if (added.length) out.push('多了：', ...added);
  if (ids.length) out.push(`没了：${short(ids)}`);
  if (words.length) out.push(`没了的字：${words.slice(0, 5).map((l) => cut(l, 40)).join('；')}${words.length > 5 ? `，等 ${words.length} 行` : ''}`);
  if (moved) out.push('有的换了先后');
  return out.join('\n');
}

// 点的是一个对话、或者对话里的东西，又要给整页时：左侧整个列表用不着，写一句有几个就行（一屏三百来个 token）
const ROW = /^@\d+ (row|listitem) (?!对方：|我：)/;
function noList(text) {
  const lines = text.split('\n');
  const from = lines.findIndex((l) => ROW.test(l));
  if (from < 0 || !lines[0].includes('，开着「') || text.includes(COVERED)) return text;
  let to = from;
  while (to < lines.length && (ROW.test(lines[to]) || lines[to].startsWith(' '))) to += 1;
  const n = lines.slice(from, to).filter((l) => ROW.test(l)).length;
  return n < 4 ? text : [...lines.slice(0, from), `（左侧列表的 ${n} 个对话没列，要看用 wa.page）`, ...lines.slice(to)].join('\n');
}

class Views {
  constructor(had = new Map()) {
    this.had = had;
    for (const [page, x] of had) if (Date.now() - x.at > OLD_MS) had.delete(page);
    this.shown = []; // 这次调用里写出来的 { page, text, out, from }
  }

  put(page, text, out) {
    this.shown.push({ page, text, out, from: this.had.get(page) });
    return out;
  }

  // 整页
  whole(page, text) { return this.put(page, text, text); }

  // 做完一步。note：这一步要说明的（没点中这类），写在最前面；inChat：点的是一个对话，或者对话里的东西
  after(page, text, note = '', inChat = false) {
    const had = this.had.get(page);
    const say = (body) => this.put(page, text, [note, body].filter(Boolean).join('\n'));
    const all = () => say(inChat ? noList(text) : text);
    if (!had || text.includes(CUT) || had.text.includes(CUT)) return all();
    const head = text.split('\n', 1)[0];
    // 弹窗关了：和盖上之前的那一页比
    const back = had.under && had.text.includes(COVERED) && !text.includes(COVERED);
    const d = diff(back ? had.under : had.text, text);
    if (d.length > text.length * BIG) return all();
    if (!d) return say(back ? `${head}\n弹窗关了，页面和弹窗打开前一样。` : `${head}\n页面和这次调用前给你的一样。`);
    return say(`${head}\n${back ? '弹窗关了。和弹窗打开前比，' : '和这次调用前给你的比，'}${d}`);
  }

  // output 是真的发给 AI 的全文：里面有哪几次的，它就看过哪几次
  delivered(output) {
    const start = new Map(this.had);
    for (const { page, text, out, from } of this.shown) {
      if (!output.includes(out) && !output.includes(JSON.stringify(out).slice(1, -1))) continue;
      if (out !== text && start.get(page) !== from) { this.had.delete(page); continue; } // 同时跑的另一次调用刚给过别的：下次给整页
      const now = this.had.get(page);
      const under = text.includes(COVERED) ? (now && !now.text.includes(COVERED) ? now.text : now?.under) : '';
      this.had.set(page, { text, under: under || '', at: Date.now() });
    }
    this.shown = [];
  }
}

module.exports = { Views, diff };
