// 工作台「AI 回复」页每个对话的几版回复和改的话，存在本机：切到别的对话再切回来、重启软件都还在。
// 只有一个文件：userData/ai-replies.json，键是 `${号}:${chatKey}`（chatKey 是对话的 hash，不含号码，见 floatcore.js）。
// 留多少（shen 2026-12-04）：每个对话留几版由 AI 回复页上的「留 N 版」定（3 / 5 / 10，默认 5），改的话留版数的两倍；
// 7 天没动的丢掉；最多 200 个对话，最久没动的先丢。
// AI 回复页上的两个选择（读最近几条聊天、留几版）也存在这个文件的 _prefs 里，所有对话共用，只在这台电脑上。
// 放进输入框、点「清空」、删号时删掉。界面停手 300ms 后发来，这里 1 秒内写盘，退出前再写一次。
// 每次调 AI 只发最近几条聊天（页上选的 10 / 20 / 40 条）、当前这一版和这一句改的话，不发以前改的话（这里存的 asks 只给界面按 ↑ 找回）。
const fs = require('fs');
const { writeJsonAtomic } = require('./atomic');

const CHATS_MAX = 200;
const VERSIONS_MAX = 10; // 硬上限；平时按 prefs.keep
const ASKS_MAX = 20; // 硬上限；平时按 keep 的两倍
const MSGS_CHOICES = [10, 20, 40]; // 读最近几条聊天
const KEEP_CHOICES = [3, 5, 10]; // 每个对话留几版
const PREFS_DEFAULT = { msgs: 20, keep: 5 };
const PREFS_KEY = '_prefs';
const ASK_CHARS = 300; // 一句改的话
const UNSENT_CHARS = 1000; // 没发出去的要点或改的话
const TEXT_CHARS = 4000; // 回复、中文意思各自
const IDLE_MS = 7 * 24 * 3600 * 1000;
const ACC_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CHAT_RE = /^[0-9a-f]{16}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,80}:[0-9a-f]{16}$/;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// 两个选择：不在选项里的用默认
function cleanPrefs(p) {
  const o = p && typeof p === 'object' ? p : {};
  return { msgs: MSGS_CHOICES.includes(o.msgs) ? o.msgs : PREFS_DEFAULT.msgs, keep: KEEP_CHOICES.includes(o.keep) ? o.keep : PREFS_DEFAULT.keep };
}

// 只留认得的字段；没有版本也没有没发的话就是 null（= 删掉）。keep：留几版（改的话留两倍）
function clean(d, keep = PREFS_DEFAULT.keep) {
  if (!d || typeof d !== 'object') return null;
  keep = Math.min(VERSIONS_MAX, Math.max(1, keep | 0));
  const versions = (Array.isArray(d.versions) ? d.versions : [])
    .filter((v) => v && typeof v === 'object' && Number.isInteger(v.n) && v.n > 0 && typeof v.reply === 'string' && v.reply.trim())
    .slice(-keep)
    .map((v) => ({ n: v.n, reply: str(v.reply, TEXT_CHARS), zh: str(v.zh, TEXT_CHARS), by: str(v.by, ASK_CHARS), edited: v.edited === true }));
  const asks = (Array.isArray(d.asks) ? d.asks : []).filter((a) => typeof a === 'string' && a.trim()).slice(-Math.min(ASKS_MAX, keep * 2)).map((a) => a.slice(0, ASK_CHARS));
  const ask = str(d.ask, UNSENT_CHARS);
  if (!versions.length && !ask.trim()) return null;
  const cur = versions.some((v) => v.n === d.cur) ? d.cur : versions.length ? versions[versions.length - 1].n : 0;
  return { versions, cur, asks, ask };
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

  // AI 回复页的两个选择：{ msgs, keep }
  prefs() { this.load(); return { ...this.opts }; }
  setPrefs(p) {
    const data = this.load();
    this.opts = cleanPrefs({ ...this.opts, ...(p && typeof p === 'object' ? p : {}) });
    // 留的版数改少了：每个对话马上按新的数删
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
      const at = Number(d.at) || 0;
      if (c && this.now() - at < IDLE_MS) this.data.set(k, { ...c, at });
      else this.dirty = true;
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

module.exports = { AiReplyStore, clean, cleanPrefs, MSGS_CHOICES, KEEP_CHOICES, PREFS_DEFAULT, CHATS_MAX, VERSIONS_MAX, ASKS_MAX, ASK_CHARS, UNSENT_CHARS, TEXT_CHARS, IDLE_MS };
