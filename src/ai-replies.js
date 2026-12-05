// 工作台「AI 回复」页每个对话和 AI 的几轮对话，存在本机：切到别的对话再切回来、重启软件都还在。
// 只有一个文件：userData/ai-replies.json，键是 `${号}:${chatKey}`（chatKey 是对话的 hash，不含号码，见 floatcore.js）。
// 每个对话：{ turns, sel, ask, at }。turns 从旧到新，一句是 { who: 'me', kind: 'ask', text, label? }（业务员说的；快捷按钮的 label 是按钮上的字）、
// { who: 'ai', kind: 'draft', reply, zh, edited }（一版回复）或 { who: 'ai', kind: 'answer', text }（AI 用中文回答问题）；
// sel 是选中的那一版在 turns 里的位置（-1 = 没有）；ask 是框里还没发的话。
// 留多少（shen 2026-12-05）：每个对话留几轮由 AI 回复页上的「留 N 轮」定（3 / 5 / 10，默认 5），一轮 = 业务员说一句 + AI 回一句；
// 7 天没动的丢掉；最多 200 个对话，最久没动的先丢。1.0.26 存的 { versions, asks } 读的时候换成对话：每一版 = 业务员那句（by）+ 一版回复。
// AI 回复页上的两个选择（读最近几条聊天、留几轮）也存在这个文件的 _prefs 里，所有对话共用，只在这台电脑上。
// 放进输入框、点「清空」、删号时删掉。界面停手 300ms 后发来，这里 1 秒内写盘，退出前再写一次。
const fs = require('fs');
const { writeJsonAtomic } = require('./atomic');

const CHATS_MAX = 200;
const ROUNDS_MAX = 10; // 硬上限；平时按 prefs.keep
const MSGS_CHOICES = [10, 20, 40]; // 读最近几条聊天
const KEEP_CHOICES = [3, 5, 10]; // 每个对话留几轮
const PREFS_DEFAULT = { msgs: 20, keep: 5 };
const PREFS_KEY = '_prefs';
const LABEL_CHARS = 20; // 快捷按钮上的字
const UNSENT_CHARS = 1000; // 业务员说的一句、没发出去的话
const TEXT_CHARS = 4000; // 回复、中文意思、AI 的回答各自
const IDLE_MS = 7 * 24 * 3600 * 1000;
const ACC_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CHAT_RE = /^[0-9a-f]{16}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,80}:[0-9a-f]{16}$/;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const has = (v) => typeof v === 'string' && !!v.trim();

// 两个选择：不在选项里的用默认
function cleanPrefs(p) {
  const o = p && typeof p === 'object' ? p : {};
  return { msgs: MSGS_CHOICES.includes(o.msgs) ? o.msgs : PREFS_DEFAULT.msgs, keep: KEEP_CHOICES.includes(o.keep) ? o.keep : PREFS_DEFAULT.keep };
}

// 一句：认得的才留，返回 null = 丢掉
function cleanTurn(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.who === 'me') {
    const me = { who: 'me', kind: 'ask', text: str(t.text, UNSENT_CHARS) };
    if (has(t.label)) me.label = str(t.label, LABEL_CHARS);
    return me;
  }
  if (t.who !== 'ai') return null;
  if (t.kind === 'draft' && has(t.reply)) return { who: 'ai', kind: 'draft', reply: str(t.reply, TEXT_CHARS), zh: str(t.zh, TEXT_CHARS), edited: t.edited === true };
  if (t.kind === 'answer' && has(t.text)) return { who: 'ai', kind: 'answer', text: str(t.text, TEXT_CHARS) };
  return null;
}

// 1.0.26 的 { versions: [{ n, reply, zh, by, edited }], cur } -> 对话：每一版 = 业务员那句 + 一版回复；sel 跟着 cur
function fromVersions(d) {
  const turns = [];
  let sel = -1;
  for (const v of Array.isArray(d.versions) ? d.versions : []) {
    if (!v || typeof v !== 'object' || !has(v.reply)) continue;
    turns.push({ who: 'me', text: v.by }, { who: 'ai', kind: 'draft', reply: v.reply, zh: v.zh, edited: v.edited });
    if (v.n === d.cur) sel = turns.length - 1;
  }
  return { turns, sel };
}

// 只留认得的字段；没有对话也没有没发的话就是 null（= 删掉）。keep：留几轮
function clean(d, keep = PREFS_DEFAULT.keep) {
  if (!d || typeof d !== 'object') return null;
  keep = Math.min(ROUNDS_MAX, Math.max(1, keep | 0));
  const src = Array.isArray(d.turns) ? { turns: d.turns, sel: d.sel } : Array.isArray(d.versions) ? fromVersions(d) : { turns: [], sel: -1 };
  // 丢掉认不出的句子，和不是紧跟在业务员那句后面的 AI 那句（存坏了；一轮只有一句 AI 的），选中的位置跟着挪
  let sel = -1;
  let turns = [];
  src.turns.forEach((t, i) => {
    const c = cleanTurn(t);
    if (!c) return;
    if (c.who !== 'me' && !(turns.length && turns[turns.length - 1].who === 'me')) return;
    if (i === src.sel) sel = turns.length;
    turns.push(c);
  });
  // 最多留 keep 轮（从最后第 keep 个业务员那句开始）
  const mine = turns.map((t, i) => (t.who === 'me' ? i : -1)).filter((i) => i >= 0);
  if (mine.length > keep) {
    const cut = mine[mine.length - keep];
    turns = turns.slice(cut);
    sel -= cut;
  }
  if (!(turns[sel] && turns[sel].kind === 'draft')) sel = turns.map((t) => t.kind).lastIndexOf('draft');
  const ask = str(d.ask, UNSENT_CHARS);
  if (!turns.length && !ask.trim()) return null;
  return { turns, sel, ask };
}

class AiReplyStore {
  constructor(file, now = () => Date.now()) {
    this.file = file;
    this.now = now;
    this.data = null; // key -> { ...clean, at }
    this.dirty = false;
    this.timer = null;
    this.broken = false; // 文件读不出来：已经备份成 .bad，从空的开始
    this.opts = { ...PREFS_DEFAULT };
  }

  // AI 回复页的两个选择：{ msgs, keep }（keep = 留几轮）
  prefs() { this.load(); return { ...this.opts }; }
  setPrefs(p) {
    const data = this.load();
    this.opts = cleanPrefs({ ...this.opts, ...(p && typeof p === 'object' ? p : {}) });
    // 留的轮数改少了：每个对话马上按新的数删
    for (const [k, d] of data) { const c = clean(d, this.opts.keep); if (c) data.set(k, { ...c, at: d.at }); else data.delete(k); }
    this.touch();
    return this.prefs();
  }

  load() {
    if (this.data) return this.data;
    this.data = new Map();
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return this.data; } // 没有：空的
    let v;
    try { v = JSON.parse(raw); } catch { v = null; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      // 坏了：先备份，不当成空的直接盖掉
      this.broken = true;
      try { fs.copyFileSync(this.file, `${this.file}.bad`); } catch {}
      return this.data;
    }
    this.opts = cleanPrefs(v[PREFS_KEY]);
    const rows = Object.entries(v).filter(([k]) => KEY_RE.test(k)).sort((a, b) => (Number(a[1] && a[1].at) || 0) - (Number(b[1] && b[1].at) || 0));
    for (const [k, d] of rows) {
      const c = clean(d, this.opts.keep);
      const at = Number(d && d.at) || 0;
      if (c && this.now() - at < IDLE_MS) this.data.set(k, { ...c, at });
      else this.dirty = true;
      if (c && !Array.isArray(d.turns)) this.dirty = true; // 1.0.26 的样子换过了：写回新的样子
    }
    while (this.data.size > CHATS_MAX) { this.data.delete(this.data.keys().next().value); this.dirty = true; }
    if (this.dirty) this.touch();
    return this.data;
  }

  get(acc, chat) {
    if (!ACC_RE.test(String(acc)) || !CHAT_RE.test(String(chat))) return null;
    const data = this.load();
    const k = `${acc}:${chat}`;
    const d = data.get(k);
    if (!d) return null;
    if (this.now() - d.at >= IDLE_MS) { data.delete(k); this.touch(); return null; }
    const { at, ...rest } = d;
    return JSON.parse(JSON.stringify(rest));
  }

  // 返回 true = 收下了（存了或删了）
  set(acc, chat, d) {
    if (!ACC_RE.test(String(acc)) || !CHAT_RE.test(String(chat))) return false;
    const data = this.load();
    const k = `${acc}:${chat}`;
    const c = clean(d, this.opts.keep);
    if (!c) {
      if (data.delete(k)) this.touch();
      return true;
    }
    data.delete(k); // 挪到最后（最近动过）
    data.set(k, { ...c, at: this.now() });
    while (data.size > CHATS_MAX) data.delete(data.keys().next().value);
    this.touch();
    return true;
  }

  forgetAccount(acc) {
    const data = this.load();
    let n = 0;
    for (const k of [...data.keys()]) if (k.startsWith(`${acc}:`)) { data.delete(k); n++; }
    if (n) this.touch();
  }

  touch() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 1000);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.dirty || !this.data) return true;
    try {
      writeJsonAtomic(this.file, { [PREFS_KEY]: this.opts, ...Object.fromEntries(this.data) });
      this.dirty = false;
      return true;
    } catch (err) {
      console.warn(`AI 回复保存失败：${err.message}`);
      return false;
    }
  }
}

module.exports = { AiReplyStore, clean, cleanTurn, cleanPrefs, MSGS_CHOICES, KEEP_CHOICES, PREFS_DEFAULT, CHATS_MAX, ROUNDS_MAX, LABEL_CHARS, UNSENT_CHARS, TEXT_CHARS, IDLE_MS };
