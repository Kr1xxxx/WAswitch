// 工作台「AI 回复」页每个对话和 AI 的多轮对话，存在本机：切到别的对话再切回来、重启软件都还在。
// 只有一个文件：userData/ai-replies.json，键是 `${号}:${chatKey}`（chatKey 是对话的 hash，不含号码，见 floatcore.js）。
// 每个对话：{ turns, ask, seenIncoming?, at }。turns 从旧到新：
// - { who: 'me', kind: 'ask', text, label? }（业务员说的话）
// - { who: 'ai', kind: 'draft', reply, zh, say?, edited, aiText? }（一版建议回复，可附带中文说明 say；
//   aiText = AI 上次看到的这版原文，只在业务员改过、和 reply 不一样时才有，下一轮告诉 AI 改了哪里；
//   draftId = 来财给这版的编号，切走再切回来还在，只在内存里、不写盘，见 reply-use.js）
// - { who: 'ai', kind: 'answer', text }（纯中文说明 / 先问后答 / 拒答）
// 内部按安全上限（ROUNDS_MAX = 20 轮）裁剪防膨胀；7 天没动丢掉；最多 200 个对话，最久没动的先丢。
// 放进输入框不再删除对话；只有点「新对话 / 清空」、7 天过期或删号时清除。
// 模型菜单里的「读最近几条聊天」（10 / 20 / 40）存在 _prefs.msgs，「思考」（关 低 中 高）存在 _prefs.thinking，回复长度（简洁 short / 标准 normal）存在 _prefs.len；兼容旧盘里的 keep 和 sel/versions 字段不崩溃。
const fs = require('fs');
const { writeJsonAtomic } = require('./atomic');
const { cleanReplyModelId, cleanThinking } = require('./cloud-caps');
const { isDraftId } = require('./reply-use');

const CHATS_MAX = 200;
const ROUNDS_MAX = 20; // 内部安全保留上限（不再向用户暴露「留几轮」下拉框）
const MSGS_CHOICES = [10, 20, 40]; // 读最近几条聊天
const LEN_CHOICES = ['short', 'normal']; // 回复长度：简洁 / 标准
const PREFS_DEFAULT = { msgs: 20, model: 'auto', thinking: '', len: 'normal' }; // thinking：'' = 业务员没选过，用公司的等级
const PREFS_KEY = '_prefs';
const LABEL_CHARS = 20;
const UNSENT_CHARS = 1000;
const TEXT_CHARS = 4000;
const SIG_CHARS = 64;
const IDLE_MS = 7 * 24 * 3600 * 1000;
const ACC_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CHAT_RE = /^[0-9a-f]{16}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,80}:[0-9a-f]{16}$/;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const has = (v) => typeof v === 'string' && !!v.trim();

// 偏好：读最近几条聊天（msgs）+ 选用的 AI 模型（model）+ 业务员自己选的思考等级（thinking）+ 回复长度（len）；忽略旧磁盘残留的 keep 等多余字段
function cleanPrefs(p) {
  const o = p && typeof p === 'object' ? p : {};
  const model = cleanReplyModelId(o.model) || PREFS_DEFAULT.model;
  return {
    msgs: MSGS_CHOICES.includes(o.msgs) ? o.msgs : PREFS_DEFAULT.msgs,
    model,
    thinking: cleanThinking(o.thinking) || '',
    len: LEN_CHOICES.includes(o.len) ? o.len : PREFS_DEFAULT.len,
  };
}

// 单条记录清洗：认得的才留，返回 null = 丢掉
function cleanTurn(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.who === 'me') {
    const me = { who: 'me', kind: 'ask', text: str(t.text, UNSENT_CHARS) };
    if (has(t.label)) me.label = str(t.label, LABEL_CHARS);
    return me;
  }
  if (t.who !== 'ai') return null;
  if ((t.kind === 'draft' || !t.kind) && has(t.reply)) {
    const draft = { who: 'ai', kind: 'draft', reply: str(t.reply, TEXT_CHARS), zh: str(t.zh, TEXT_CHARS), edited: t.edited === true };
    if (has(t.say)) draft.say = str(t.say, TEXT_CHARS);
    if (isDraftId(t.draftId)) draft.draftId = t.draftId;
    if (has(t.aiText)) {
      const aiText = str(t.aiText, TEXT_CHARS);
      if (aiText !== draft.reply) draft.aiText = aiText;
    }
    return draft;
  }
  const sayText = has(t.text) ? t.text : (has(t.say) ? t.say : '');
  if ((t.kind === 'answer' || !t.kind) && sayText) {
    return { who: 'ai', kind: 'answer', text: str(sayText, TEXT_CHARS) };
  }
  return null;
}

// 兼容 1.0.26 存的 { versions: [{ n, reply, zh, by, edited }] } -> 对话轮次
function fromVersions(d) {
  const turns = [];
  for (const v of Array.isArray(d.versions) ? d.versions : []) {
    if (!v || typeof v !== 'object' || !has(v.reply)) continue;
    turns.push({ who: 'me', text: v.by }, { who: 'ai', kind: 'draft', reply: v.reply, zh: v.zh, edited: v.edited });
  }
  return turns;
}

// 只留认得的字段；没有对话也没有没发的话返回 null（= 删掉）。keep 默认内部安全上限 ROUNDS_MAX
function clean(d, keep = ROUNDS_MAX) {
  if (!d || typeof d !== 'object') return null;
  keep = Math.min(ROUNDS_MAX, Math.max(1, keep | 0 || ROUNDS_MAX));
  const rawTurns = Array.isArray(d.turns) ? d.turns : (Array.isArray(d.versions) ? fromVersions(d) : []);
  let turns = [];
  for (const t of rawTurns) {
    const c = cleanTurn(t);
    if (!c) continue;
    if (c.who !== 'me' && !(turns.length && turns[turns.length - 1].who === 'me')) continue;
    turns.push(c);
  }
  const mine = turns.map((t, i) => (t.who === 'me' ? i : -1)).filter((i) => i >= 0);
  if (mine.length > keep) {
    turns = turns.slice(mine[mine.length - keep]);
  }
  const ask = str(d.ask, UNSENT_CHARS);
  if (!turns.length && !ask.trim()) return null;
  const out = { turns, ask };
  if (has(d.seenIncoming)) out.seenIncoming = str(d.seenIncoming, SIG_CHARS);
  return out;
}

// 写盘的样子：草稿编号不写
const forDisk = (d) => ({ ...d, turns: d.turns.map(({ draftId, ...t }) => t) });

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

  // AI 回复页偏好：{ msgs }
  prefs() { this.load(); return { ...this.opts }; }
  setPrefs(p) {
    this.load();
    const patch = p && typeof p === 'object' ? { ...p } : {};
    // 认不得的思考等级不改原来的（'' 是回到没选过）
    if ('thinking' in patch && patch.thinking !== '' && !cleanThinking(patch.thinking)) delete patch.thinking;
    this.opts = cleanPrefs({ ...this.opts, ...patch });
    this.touch();
    return this.prefs();
  }

  load() {
    if (this.data) return this.data;
    this.data = new Map();
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return this.data; }
    let v;
    try { v = JSON.parse(raw); } catch { v = null; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      this.broken = true;
      try { fs.copyFileSync(this.file, `${this.file}.bad`); } catch {}
      return this.data;
    }
    this.opts = cleanPrefs(v[PREFS_KEY]);
    const rows = Object.entries(v).filter(([k]) => KEY_RE.test(k)).sort((a, b) => (Number(a[1] && a[1].at) || 0) - (Number(b[1] && b[1].at) || 0));
    for (const [k, d] of rows) {
      const c = clean(d, ROUNDS_MAX);
      const at = Number(d && d.at) || 0;
      if (c && this.now() - at < IDLE_MS) this.data.set(k, { ...c, at });
      else this.dirty = true;
      if (c && (!Array.isArray(d.turns) || 'sel' in d)) this.dirty = true;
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
    const c = clean(d, ROUNDS_MAX);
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

  // 退登/换人/停用：立即清空内存与磁盘中的全部 AI 多轮对话记录（保留偏好）
  clearAll() {
    this.load();
    this.data = new Map();
    this.dirty = true;
    this.flush();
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
      writeJsonAtomic(this.file, { [PREFS_KEY]: this.opts, ...Object.fromEntries([...this.data].map(([k, d]) => [k, forDisk(d)])) });
      this.dirty = false;
      return true;
    } catch (err) {
      console.warn(`AI 回复保存失败：${err.message}`);
      return false;
    }
  }
}

module.exports = { AiReplyStore, clean, cleanTurn, cleanPrefs, MSGS_CHOICES, LEN_CHOICES, PREFS_DEFAULT, CHATS_MAX, ROUNDS_MAX, LABEL_CHARS, UNSENT_CHARS, TEXT_CHARS, SIG_CHARS, IDLE_MS };
