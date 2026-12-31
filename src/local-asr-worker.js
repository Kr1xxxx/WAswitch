// 本机语音转文字的后台线程（worker_threads，由 local-asr.js 起）：跑 TinyASR 的 WebAssembly 版，不联网。
// 不 require 本仓库别的文件：主进程把这段代码读出来用 eval 起线程（打进 asar 也能读）。
// 收：{ type: 'init', dirs, known（能下载到的所有语言）, plain（不用 relaxed SIMD 那份） }（先用户下载的，再内置的 asr/：
//   内置的文件坏了时，修好的那份放在用户的文件夹里，先找到它）一次；{ type: 'run', id, pcm: Float32Array（16 kHz 单声道，[-1, 1]） }
// 回：{ type: 'ready', langs } / { type: 'fail', error }；{ type: 'done', id, text, lang, ms } / { type: 'done', id, kind, error, lang? }
// 模型：tinylid.bin.gz（听是哪种语言）、silero_vad.onnx.gz（哪里在说话）、tinypar.tpar.gz（分段）、
// 每个语言包 <语言>-<语言>….tzf.gz（文件名就是它会的语言）。每个文件按 dirs 的顺序找，用找到的第一份。
// 语言包第一次用到才解压载入，一次只留一个
const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

let ex = null; // WebAssembly 的导出
let dirs = []; // 按顺序找模型文件的文件夹
const packDir = new Map(); // 语言包文件名 -> 所在文件夹
let vad = null; // silero_vad.onnx 的字节（每个语言包载入时要一份）
let para = null;
let lid = 0; // tinylid 模型的指针
const known = new Set(); // 能下载到语言包的所有语言（没装的也算），只有听出这些才提示下载
const packs = new Map(); // 语言代码 -> 语言包文件名（前面的优先：en 用 en-es-it-pt）
const models = new Map(); // 语言包文件名 -> tinyasr_models 指针
const BEAM = 4; // 整段识别的 beam 宽度（库的默认 4；1 最快但错得多一点）
// 听着最像的语言（在 tinylid 会的所有语言里）不在装了的语言包里、而且有这么像，就说不支持（给下载）；
// 不够像时照样在装了的语言里挑最像的转（口音重的英语常被听成别的语言，不能因此不转）
const OTHER_MIN_P = 0.6;

// 「zh-Hans」「ku-Sorani」这种按前面的语言算
const base = (code) => String(code || '').toLowerCase().split('-')[0];
const mem = () => new Uint8Array(ex.memory.buffer);
function str(p) {
  if (!p) return '';
  const m = mem();
  let e = p;
  while (m[e]) e += 1;
  return Buffer.from(m.subarray(p, e)).toString('utf8');
}
function put(bytes) {
  const p = ex.tinyasr_alloc(bytes.length);
  mem().set(bytes, p);
  return [p, bytes.length];
}
const cstr = (s) => put(Buffer.from(`${s}\0`, 'utf8'));
const free = ([p, n]) => ex.tinyasr_dealloc(p, n);
function floats(a) {
  const p = ex.tinyasr_alloc(a.length * 4);
  new Float32Array(ex.memory.buffer, p, a.length).set(a);
  return [p, a.length * 4];
}
// 一个文件在哪：按 dirs 的顺序，第一个有这个文件的
function find(name) {
  for (const d of dirs) { const f = path.join(d, name); if (fs.existsSync(f)) return f; }
  return path.join(dirs[0] || '.', name);
}
const gz = (name) => zlib.gunzipSync(fs.readFileSync(find(name)));

// 有 relaxed SIMD 的用快的那份（同样的结果），没有就用普通的；plain：反复出错后只用普通的那份（更稳）
function instantiate(plain) {
  const imports = { env: { now: () => performance.now() / 1000 } };
  for (const f of plain ? ['tinyasr.wasm'] : ['tinyasr-relaxed.wasm', 'tinyasr.wasm']) {
    let mod;
    try { mod = new WebAssembly.Module(fs.readFileSync(find(f))); } catch { continue; }
    return new WebAssembly.Instance(mod, imports).exports;
  }
  throw new Error('no_wasm');
}

function init(list, all, plain) {
  dirs = list;
  for (const l of all) known.add(base(l));
  ex = instantiate(plain);
  vad = gz('silero_vad.onnx.gz');
  try { para = gz('tinypar.tpar.gz'); } catch { para = null; }
  const b = put(gz('tinylid.bin.gz'));
  lid = ex.tinylid_load(b[0], b[1]);
  free(b);
  if (!lid) throw new Error('bad_lid');
  const v = put(vad);
  ex.tinylid_set_vad(lid, v[0], v[1]);
  free(v);
  const files = [];
  for (const d of list) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const f of names) if (/^[a-z]{2,3}(-[a-z]{2,3})*\.tzf\.gz$/i.test(f) && !packDir.has(f)) { packDir.set(f, d); files.push(f); }
  }
  // 只会一种语言的包优先（它在这种语言上更准），再按文件名
  files.sort((a, b) => a.split('-').length - b.split('-').length || (a < b ? -1 : 1));
  for (const f of files) for (const l of f.replace(/\.tzf\.gz$/i, '').toLowerCase().split('-')) if (!packs.has(l)) packs.set(l, f);
  if (!packs.size) throw new Error('no_packs');
  return [...packs.keys()];
}

function model(file) {
  if (models.has(file)) return models.get(file);
  // 一次只留一个语言包：换语言时先放掉上一个，线程的内存不会随语言越来越大
  for (const [f, m] of models) { ex.tinyasr_free(m); models.delete(f); }
  const a = put(zlib.gunzipSync(fs.readFileSync(path.join(packDir.get(file), file))));
  const v = put(vad);
  const err = ex.tinyasr_alloc(512);
  mem()[err] = 0;
  const m = ex.tinyasr_load(a[0], a[1], v[0], v[1], err, 512);
  free(a);
  free(v);
  const why = str(err);
  if (m && para) {
    const p = put(para);
    ex.tinyasr_set_para(m, p[0], p[1], err, 512);
    free(p);
  }
  ex.tinyasr_dealloc(err, 512);
  if (!m) throw new Error(`load ${file}: ${why}`);
  models.set(file, m);
  return m;
}

// 说的是哪种语言：先只留说话的部分（去掉静音、杂音），在 tinylid 会的所有语言里算概率，再收到我们有的语言上
function langOf(pcm) {
  const a = floats(pcm);
  const sp = ex.tinyasr_alloc(pcm.length * 4);
  try {
    const n = Number(ex.tinylid_speech(lid, a[0], pcm.length, sp));
    if (n < 16000 * 0.3) return { none: true }; // 说话不到 0.3 秒：没听出话
    const k = ex.tinylid_num_languages(lid);
    const probs = ex.tinyasr_alloc(k * 4);
    const out = ex.tinyasr_alloc(k * 4);
    const ours = cstr([...packs.keys()].join(','));
    try {
      ex.tinylid_predict(lid, sp, Math.min(n, 30 * 16000), 16000, 0, probs);
      ex.tinylid_restrict(lid, probs, ours[0], out);
      const p = new Float32Array(ex.memory.buffer, out, k);
      const raw = new Float32Array(ex.memory.buffer, probs, k);
      let best = -1;
      let top = -1;
      let other = -1;
      for (let i = 0; i < k; i += 1) {
        const code = str(ex.tinylid_language(lid, i));
        if (code === 'other') other = i;
        if (packs.has(base(code)) && (best < 0 || p[i] > p[best])) best = i;
        if (top < 0 || raw[i] > raw[top]) top = i;
      }
      const heard = base(str(ex.tinylid_language(lid, top)));
      // 最像的是没装的语言：它把握大，或者只在装了的语言里挑时「都不是」赢了，就说暂不支持（不拿英语模型乱转）
      const none = other >= 0 && best >= 0 && p[other] > p[best];
      if (best < 0 || (!packs.has(heard) && known.has(heard) && (raw[top] >= OTHER_MIN_P || none))) return { other: heard, p: raw[top] };
      return { lang: base(str(ex.tinylid_language(lid, best))), p: p[best], heard, hp: raw[top] };
    } finally {
      ex.tinyasr_dealloc(probs, k * 4);
      ex.tinyasr_dealloc(out, k * 4);
      free(ours);
    }
  } finally {
    free(a);
    ex.tinyasr_dealloc(sp, pcm.length * 4);
  }
}

function recognize(pcm, lang) {
  const m = model(packs.get(lang));
  const l = cstr(lang);
  const err = ex.tinyasr_alloc(512);
  mem()[err] = 0;
  const f = ex.tinyasr_file_new(m, l[0], BEAM, err, 512);
  free(l);
  const why = str(err);
  ex.tinyasr_dealloc(err, 512);
  if (!f) throw new Error(`file_new ${lang}: ${why}`);
  const words = [];
  const drain = () => { for (let r; (r = ex.tinyasr_file_next(f));) words.push(...JSON.parse(str(r))); };
  try {
    const STEP = 16000 * 5;
    for (let at = 0; at < pcm.length; at += STEP) {
      const c = floats(pcm.subarray(at, Math.min(pcm.length, at + STEP)));
      ex.tinyasr_file_push(f, c[0], c[1] / 4);
      free(c);
      drain();
    }
    ex.tinyasr_file_finish(f);
    drain();
  } finally {
    ex.tinyasr_file_free(f);
  }
  // 词之间加空格，标了 join 的（中文的字、分段模型给的 "\n" "\n\n"）直接接上
  return words.map((w, i) => (i && !w.join ? ' ' : '') + w.text).join('').replace(/ *(\n+) */g, '$1').replace(/[ \t]+/g, ' ').trim();
}

function run({ id, pcm }) {
  const t = performance.now();
  const ms = () => Math.round(performance.now() - t);
  const who = langOf(pcm);
  if (who.none) return { type: 'done', id, kind: 'empty', error: '没听出说的话', ms: ms() };
  if (who.other) return { type: 'done', id, kind: 'lang', lang: who.other, error: '暂不支持这种语言', ms: ms() };
  const text = recognize(pcm, who.lang);
  if (!text) return { type: 'done', id, kind: 'empty', error: '没听出说的话', lang: who.lang, ms: ms() };
  return { type: 'done', id, text, lang: who.lang, heard: who.heard, hp: Math.round(who.hp * 100) / 100, ms: ms() };
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    try { parentPort.postMessage({ type: 'ready', langs: init((Array.isArray(msg.dirs) ? msg.dirs : []).map(String), Array.isArray(msg.known) ? msg.known : [], msg.plain === true) }); } catch (e) { parentPort.postMessage({ type: 'fail', error: String((e && e.message) || e) }); }
    return;
  }
  if (msg.type === 'run') {
    let r;
    try {
      if (!ex) throw new Error('not_ready');
      if (!(msg.pcm instanceof Float32Array) || !msg.pcm.length) r = { type: 'done', id: msg.id, kind: 'input', error: '语音是空的' };
      else r = run(msg);
    } catch (e) {
      r = { type: 'done', id: msg.id, kind: 'other', error: '转文字失败', detail: String((e && e.message) || e).slice(0, 200) };
    }
    if (msg.pcm instanceof Float32Array) msg.pcm.fill(0);
    parentPort.postMessage(r);
  }
});
