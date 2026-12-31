// 语音转文字自检（不发真实请求）：
// 1) asr-packs.js：语言清单（38 个包，每种语言找得到包和中文名）、下载（假的网络，流式写盘，核对大小和 sha256，
//    对不上不留文件、同一个包不重复下、下着点删除就取消、半路卡住 30 秒没数据就断开、连不上时借号的代理再下一次）、设置页列表（内置、下载中、已下载、没下）、删除
// 2) local-asr.js：本机转文字的线程（空的语音、没有说话的声音 → 没听出说的话；一次一条；关掉后再转会重起；起到一半被关掉马上重起）
// 3) FloatCore：轻量号语音行显示、自动转写后翻译、按「voice:+消息编号」存（重开不再转）、没开自动只给按钮、失败可重试、
//    超过 5 分钟不自动转、更早的语音不在后台补、自己发的语音不显示；听出没装的语言给「下载××」，点了先下语言包
//    （下载不占转文字的道），下好再转，没下成可以再点；下好后只重转这种语言的
// 4) FloatCore 网页号语音：按 data-id 去拿、时长回填、重开不再转、连续 3 条读不到就不再自动读（成功一次恢复）、
//    超过 5 分钟退回按钮并退额度、一条慢语音不挡后面的文字翻译
// 5) asr-doctor.js：模型文件坏了、不见了，转文字失败时自己发现、重新下载、再转；文件都对就换普通版 WebAssembly；
//    10 分钟内只修一次；没说话、没装的语言不算坏；启动后清掉 .part、核对一遍
// 真的录音转得对不对见 scripts/check-voice.js（要 Electron 界面解码 OGG）。
// 用法：node scripts/check-asr.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const P = require('../src/asr-packs');
const { LocalAsr, asrDir } = require('../src/local-asr');
const { FloatCore, fromLite, inlineEntry, VOICE_MAX_S, VOICE_TRIP, msgKey } = require('../src/floatcore');
const { TrStore, textKey } = require('../src/trstore');

const R = 16000;
const tone = (sec, amp = 4000) => { const a = new Int16Array(Math.round(sec * R)); for (let i = 0; i < a.length; i += 1) a[i] = Math.round(amp * Math.sin(i / 7)); return a; };

function catalog() {
  assert.strictEqual(P.PACKS.length, 38);
  assert.strictEqual(new Set(P.PACKS.map((p) => p[0])).size, 38, '没有重复的包');
  assert(P.PACKS.every(([f, n, h]) => /^[a-z]{2,3}(-[a-z]{2,3})*\.tzf\.gz$/.test(f) && n > 1e7 && /^[0-9a-f]{64}$/.test(h)), '文件名、大小、sha256 都像样');
  // 每种语言都有中文名，设置页和「下载××」才不会空着
  const langs = P.PACKS.flatMap(([f]) => P.langsOf(f));
  assert.deepStrictEqual(langs.filter((l) => !P.nameOf(l)), [], '每种语言都有中文名');
  for (const l of ['en', 'es', 'it', 'pt']) assert.strictEqual(P.packOf(l), P.BUILTIN, `${l} 在内置的英语包里`);
  assert.strictEqual(P.packOf('zh'), 'zh.tzf.gz');
  assert.strictEqual(P.packOf('de'), 'fr-de.tzf.gz');
  assert.strictEqual(P.packOf('fa'), 'fa.tzf.gz', '先找只有这一种语言的包');
  assert.strictEqual(P.packOf('xx'), null);
  assert.strictEqual(P.nameOf('DE-de'), '德语');
  assert.strictEqual(P.packName('fr-de.tzf.gz'), '法语、德语');
  assert.strictEqual(P.packName('en-ru-uk.tzf.gz'), '俄语、乌克兰语', '英语已经内置，不再写');
  assert(P.COMMON.every((f) => P.PACKS.some((p) => p[0] === f)));
  assert(P.BASE.startsWith('https://raw.githubusercontent.com/dkaraush/tinyasr/') && P.BASE.includes(P.COMMIT), '固定在一个提交上');
  // 仓库里的 asr/ 只带英语包（安装包里也就只有它）
  assert.deepStrictEqual(fs.readdirSync(asrDir()).filter((f) => f.endsWith('.tzf.gz')), [P.BUILTIN]);
}

// 假的网络：把 bytes 一块一块流出来
function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const a = await answer(url, init);
    if (a === 'net') throw new TypeError('fetch failed');
    if (typeof a === 'number') return { ok: false, status: a, body: null };
    let i = 0;
    const body = { getReader: () => ({ read: async () => {
      if (init && init.signal && init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      await new Promise((r) => setImmediate(r));
      if (i >= a.length) return { done: true };
      const value = a.subarray(i, i + 4 * 1048576);
      i += value.length;
      return { done: false, value };
    } }) };
    return { ok: true, status: 200, body };
  };
  fn.calls = calls;
  return fn;
}

async function packs() {
  // 拿真的英语包当「要下载的」：内置文件夹设成空的，它就算没装
  const real = fs.readFileSync(path.join(asrDir(), P.BUILTIN));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-in-'));
  const user = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asr-dl-')), 'asr');
  let answer = () => real;
  const fetch = fakeFetch((u, o) => answer(u, o));
  let changes = 0;
  const ready = [];
  const ps = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch, onChange: () => { changes += 1; }, onReady: (f) => ready.push(f) });
  assert.strictEqual(ps.has(P.BUILTIN), false);
  let row = () => ps.list().find((r) => r.file === P.BUILTIN);
  assert.deepStrictEqual([row().state, row().name, row().size, row().common], ['none', '英语、西班牙语、意大利语、葡萄牙语', '31 MB', true]);
  assert.strictEqual(ps.list()[0].file, P.BUILTIN, '英语包排第一');
  assert.strictEqual(ps.list().length, 38);
  // 下载：同时点两次只下一次；下着能看到进度
  const p1 = ps.download(P.BUILTIN);
  const p2 = ps.download(P.BUILTIN);
  assert.strictEqual(row().state, 'downloading');
  assert.strictEqual(row().pct, 0);
  assert.deepStrictEqual(await p1, { ok: true });
  assert.deepStrictEqual(await p2, { ok: true });
  assert.strictEqual(fetch.calls.length, 1);
  assert.strictEqual(fetch.calls[0].url, P.BASE + P.BUILTIN);
  assert(changes >= 5, `进度告诉界面：${changes} 次`);
  assert.deepStrictEqual(ready, [P.BUILTIN]);
  assert.strictEqual(ps.has(P.BUILTIN), true);
  assert.strictEqual(row().state, 'ready');
  assert.deepStrictEqual(fs.readdirSync(user), [P.BUILTIN], '没有留下 .part');
  // 已经有了：不再下
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { ok: true });
  assert.strictEqual(fetch.calls.length, 1);
  // 内置的显示「内置」；删除只删下载的那份，安装文件夹里的不动
  const inBuilt = new P.AsrPacks({ builtinDir: asrDir(), userDir: user, fetch });
  assert.strictEqual(inBuilt.list().find((r) => r.file === P.BUILTIN).state, 'builtin');
  fs.copyFileSync(path.join(user, P.BUILTIN), path.join(user, 'fr-de.tzf.gz')); // 大小不对的文件不算装好
  assert.strictEqual(inBuilt.remove(P.BUILTIN), true);
  assert.deepStrictEqual([fs.existsSync(path.join(user, P.BUILTIN)), inBuilt.has(P.BUILTIN), fs.existsSync(path.join(asrDir(), P.BUILTIN))], [false, true, true]);
  assert.strictEqual(ps.has('fr-de.tzf.gz'), false);
  fs.unlinkSync(path.join(user, 'fr-de.tzf.gz'));
  assert.strictEqual(ps.remove('nope.tzf.gz'), false);
  assert.deepStrictEqual(await ps.download('nope.tzf.gz'), { error: '没有这个语言包' });
  // 内容被改过（sha256 对不上）：不留文件，告诉用户重试
  const bad = Buffer.from(real); bad[1000] ^= 1;
  answer = () => bad;
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { error: '下载的文件不完整，请重试' });
  assert.deepStrictEqual(fs.readdirSync(user), []);
  assert.strictEqual(row().error, '下载的文件不完整，请重试');
  // 比说好的大、断在半路：一样不留
  answer = () => Buffer.concat([real, Buffer.alloc(10)]);
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { error: '下载的文件不完整，请重试' });
  answer = () => real.subarray(0, 1000);
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { error: '下载的文件不完整，请重试' });
  answer = () => 404;
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { error: '下载失败，请重试' });
  answer = () => 'net';
  assert.deepStrictEqual(await ps.download(P.BUILTIN), { error: '网络不通，请检查网络后重试' });
  assert.deepStrictEqual(fs.readdirSync(user), []);
  // 下着点删除：取消，不算出错，不留文件
  answer = () => real;
  const p3 = ps.download(P.BUILTIN);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(ps.remove(P.BUILTIN), true);
  assert.deepStrictEqual(await p3, { error: '已取消下载' });
  assert.deepStrictEqual([row().state, row().error], ['none', undefined]);
  assert.deepStrictEqual(fs.readdirSync(user), []);
  // 半路卡住（发了一点就不再发）：一段时间没收到数据就断开，算网络不通，不留文件，不会一直「下载中」
  let gotSignal = null;
  const hang = async (url, init) => {
    gotSignal = init.signal;
    let sent = false;
    return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise((ok, no) => {
      if (!sent) { sent = true; ok({ done: false, value: real.subarray(0, 1048576) }); return; }
      init.signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }) }) } };
  };
  const stuck = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: hang, stallMs: 200 });
  const t0 = Date.now();
  assert.deepStrictEqual(await stuck.download(P.BUILTIN), { error: '网络不通，请检查网络后重试' });
  assert(Date.now() - t0 < 3000, `卡住后很快放弃：${Date.now() - t0} 毫秒`);
  assert.strictEqual(gotSignal.aborted, true);
  assert.deepStrictEqual([stuck.list().find((r) => r.file === P.BUILTIN).state, stuck.list().find((r) => r.file === P.BUILTIN).error], ['none', '网络不通，请检查网络后重试']);
  assert.deepStrictEqual(fs.readdirSync(user), []);
  // 连上就没回应（拿不到响应头）也一样
  const silent = new P.AsrPacks({ builtinDir: empty, userDir: user, stallMs: 200,
    fetch: (url, init) => new Promise((ok, no) => init.signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  assert.deepStrictEqual(await silent.download(P.BUILTIN), { error: '网络不通，请检查网络后重试' });
  assert.strictEqual(P.STALL_MS, 30000);
  // 系统代理和直连都连不上（国内连 GitHub 常见）：借号的代理再下一次
  const viaCalls = [];
  const via = fakeFetch(() => real);
  const fb = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: async () => { throw new TypeError('fetch failed'); }, fallback: (u, o) => { viaCalls.push(u); return via(u, o); } });
  assert.deepStrictEqual(await fb.download(P.BUILTIN), { ok: true });
  assert.deepStrictEqual(viaCalls, [P.BASE + P.BUILTIN]);
  assert.strictEqual(fb.has(P.BUILTIN), true);
  fs.unlinkSync(path.join(user, P.BUILTIN));
  // 卡住也换路
  viaCalls.length = 0;
  const fb2 = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: hang, stallMs: 200, fallback: (u, o) => { viaCalls.push(u); return via(u, o); } });
  assert.deepStrictEqual(await fb2.download(P.BUILTIN), { ok: true });
  assert.strictEqual(viaCalls.length, 1);
  fs.unlinkSync(path.join(user, P.BUILTIN));
  // 网站回了错误码、文件不对：不换路
  viaCalls.length = 0;
  for (const bad2 of [404, Buffer.from(bad)]) {
    const fb3 = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: fakeFetch(() => bad2), fallback: (u, o) => { viaCalls.push(u); return via(u, o); } });
    assert((await fb3.download(P.BUILTIN)).error);
  }
  assert.strictEqual(viaCalls.length, 0, '只在连不上时换路');
  // 没有设了代理的号：报第一次的原因
  const fb4 = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: async () => { throw new TypeError('fetch failed'); }, fallback: async () => { throw new Error('no_proxy'); } });
  assert.deepStrictEqual(await fb4.download(P.BUILTIN), { error: '网络不通，请检查网络后重试' });
  // 借的代理也不通
  const fb5 = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: async () => { throw new TypeError('fetch failed'); }, fallback: async () => { throw new TypeError('proxy failed'); } });
  assert.deepStrictEqual(await fb5.download(P.BUILTIN), { error: '网络不通，请检查网络后重试' });
  assert.deepStrictEqual(fs.readdirSync(user), []);
  // 磁盘满了
  const full = new P.AsrPacks({ builtinDir: empty, userDir: user, fetch: async () => { throw Object.assign(new Error('nospace'), { code: 'ENOSPC' }); } });
  assert.deepStrictEqual(await full.download('zh.tzf.gz'), { error: '磁盘空间不足' });
}

async function localAsr() {
  const logs = [];
  const asr = new LocalAsr({ dirs: [asrDir()], known: P.PACKS.flatMap(([f]) => P.langsOf(f)), log: (t) => logs.push(t) });
  assert.deepStrictEqual(await asr.transcribe(new Int16Array(0)), { error: '语音是空的', kind: 'input' });
  assert.deepStrictEqual(await asr.transcribe('x'), { error: '语音是空的', kind: 'input' });
  assert.strictEqual(asr.worker, null, '空的不起线程');
  // 一直响的声音、静音：没听出说的话；两条一起来，一条一条转
  const [a, b] = await Promise.all([asr.transcribe(tone(2)), asr.transcribe(new Int16Array(R))]);
  assert.deepStrictEqual([a.kind, a.error, b.kind], ['empty', '没听出说的话', 'empty']);
  assert.deepStrictEqual(asr.langs.sort(), ['en', 'es', 'it', 'pt'], `只有内置的英语包：${asr.langs}`);
  assert(asr.worker && asr.idle, '转完留着线程，空闲一阵再关');
  // 关掉（空闲到点、下了新语言包）后再来一条：重起
  asr.reload();
  assert.strictEqual(asr.worker, null);
  assert.strictEqual((await asr.transcribe(tone(1))).kind, 'empty');
  // 线程起到一半被关掉（刚下好语言包）：马上重起，不用干等 30 秒
  asr.stop();
  const t0 = Date.now();
  const p = asr.transcribe(tone(1));
  await new Promise((r) => setImmediate(r));
  assert(asr.worker && asr.abortStart, '在起线程');
  asr.reload();
  const r0 = await p;
  assert.strictEqual(r0.kind, 'empty', JSON.stringify(r0));
  assert(Date.now() - t0 < 15000, `没有干等：${Date.now() - t0} 毫秒`);
  // 普通版的 WebAssembly（自检换过去的）也能用
  asr.stop();
  asr.plain = true;
  assert.strictEqual((await asr.transcribe(tone(1))).kind, 'empty');
  asr.stop();
  // 模型文件夹不对：报「转文字失败」，不卡住
  const none = new LocalAsr({ dirs: [fs.mkdtempSync(path.join(os.tmpdir(), 'asr-none-'))], log: (t) => logs.push(t) });
  const r = await none.transcribe(tone(1));
  assert.deepStrictEqual([r.kind, r.error], ['other', '转文字失败']);
  assert.strictEqual(none.worker, null);
  assert(logs.some((t) => t.startsWith('本机转文字起不来')), logs.join('\n'));
}

// 自检和自己修复（asr-doctor.js）：文件坏了、不见了，从同一个提交再下一份放到 userDir，重起再转；文件都对就换普通版
async function doctor() {
  const { AsrDoctor } = require('../src/asr-doctor');
  const built = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-built-'));
  for (const f of fs.readdirSync(asrDir())) fs.copyFileSync(path.join(asrDir(), f), path.join(built, f));
  const user = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asr-user-')), 'asr');
  const served = [];
  const fetch = fakeFetch((u) => { served.push(u.split('/').pop()); return fs.readFileSync(path.join(asrDir(), u.split('/').pop())); });
  const logs = [];
  const log = (t) => logs.push(t);
  const ps = new P.AsrPacks({ builtinDir: built, userDir: user, fetch });
  const asr = new LocalAsr({ dirs: [user, built], known: P.PACKS.flatMap(([f]) => P.langsOf(f)), log });
  let clock = 0;
  const doc = new AsrDoctor({ packs: ps, asr, log, now: () => clock });
  // 都好好的：核对完什么都不做
  assert.deepStrictEqual(doc.files().sort(), [...P.CORE.map((c) => c[0]), P.BUILTIN].sort());
  assert.deepStrictEqual(await doc.check(), []);
  assert.strictEqual((await doc.transcribe(tone(1))).kind, 'empty');
  // 语种识别模型坏了（被改了一个字节）：线程起不来 → 自检发现 → 下一份 → 重起再转，这一条照样有结果
  const lidFile = path.join(built, 'tinylid.bin.gz');
  const lid = fs.readFileSync(lidFile); lid[lid.length - 20] ^= 0xff; fs.writeFileSync(lidFile, lid);
  asr.stop();
  let r = await doc.transcribe(tone(1));
  assert.strictEqual(r.kind, 'empty', `修好后照常转：${JSON.stringify(r)} ${logs.join('\n')}`);
  assert.deepStrictEqual(served, ['tinylid.bin.gz'], '只下坏了的那个');
  assert(served.length === 1 && fs.existsSync(path.join(user, 'tinylid.bin.gz')), '修好的放在 userDir');
  assert.strictEqual(ps.where('tinylid.bin.gz'), path.join(user, 'tinylid.bin.gz'), '线程先用修好的那份');
  assert(logs.some((t) => t.includes('tinylid.bin.gz 坏了')) && logs.some((t) => t.includes('修好了')), logs.join('\n'));
  // 10 分钟内不再修：语言包被删了，这次只报错
  served.length = 0;
  fs.unlinkSync(path.join(built, P.BUILTIN));
  asr.stop();
  r = await doc.transcribe(tone(1));
  assert.deepStrictEqual([r.kind, served.length], ['other', 0], '刚修过不再修');
  // 过了 10 分钟：发现语言包不见了，重新下
  clock += 11 * 60 * 1000;
  r = await doc.transcribe(tone(1));
  assert.strictEqual(r.kind, 'empty', JSON.stringify(r));
  assert.deepStrictEqual(served, [P.BUILTIN]);
  // 下不下来（断网）：报错，不重转
  clock += 11 * 60 * 1000;
  const vad = path.join(built, 'silero_vad.onnx.gz');
  fs.writeFileSync(vad, Buffer.alloc(10));
  const offline = new AsrDoctor({ packs: new P.AsrPacks({ builtinDir: built, userDir: path.join(user, 'x'), fetch: async () => { throw new TypeError('fetch failed'); } }), asr: new LocalAsr({ dirs: [path.join(user, 'x'), built], log }), log, now: () => clock });
  const h = await offline.heal('start_failed');
  assert.deepStrictEqual([h.retry, h.did, h.failed.map((f) => f.file).sort(), h.failed[0].error], [false, 'files', [P.BUILTIN, 'silero_vad.onnx.gz', 'tinylid.bin.gz'], '网络不通，请检查网络后重试'], '这个新文件夹里没有修好的 tinylid 和英语包');
  // 文件都对还是失败：改用普通版的 WebAssembly 再试一次；再失败就不再折腾
  clock += 11 * 60 * 1000;
  const fakeAsr = { plain: false, stops: 0, stop() { this.stops += 1; }, reload() {}, n: 0, transcribe() { this.n += 1; return Promise.resolve(this.plain ? { text: 'Hello', seconds: 1, lang: 'en' } : { error: '转文字失败', kind: 'other', detail: 'worker_exit' }); } };
  const good = new P.AsrPacks({ builtinDir: asrDir(), userDir: path.join(user, 'none'), fetch });
  const doc2 = new AsrDoctor({ packs: good, asr: fakeAsr, log, now: () => clock });
  r = await doc2.transcribe(tone(1));
  assert.deepStrictEqual([r.text, fakeAsr.plain, fakeAsr.stops, fakeAsr.n], ['Hello', true, 1, 2]);
  clock += 11 * 60 * 1000;
  fakeAsr.transcribe = () => Promise.resolve({ error: '转文字失败', kind: 'other' });
  assert.deepStrictEqual(await doc2.heal('again'), { retry: false, did: '' });
  // 几条一起失败：只修一次
  clock += 11 * 60 * 1000;
  const doc3 = new AsrDoctor({ packs: good, asr: { ...fakeAsr, plain: false, stop() {}, transcribe: () => Promise.resolve({ error: '转文字失败', kind: 'other' }) }, log, now: () => clock });
  const [h1, h2] = await Promise.all([doc3.heal('a'), doc3.heal('b')]);
  assert.strictEqual(h1, h2, '同一次修复');
  // 没说话、没装的语言这类不是坏了：不自检
  const n0 = logs.length;
  const doc4 = new AsrDoctor({ packs: good, asr: { transcribe: () => Promise.resolve({ error: '没听出说的话', kind: 'empty' }) }, log, now: () => clock });
  assert.strictEqual((await doc4.transcribe(tone(1))).kind, 'empty');
  assert.strictEqual(logs.length, n0);
  // 启动后：清掉没下完的 .part；核对一遍，坏了就修
  clock += 11 * 60 * 1000;
  fs.writeFileSync(path.join(user, 'zh.tzf.gz.part'), 'half');
  const tp = path.join(built, 'tinypar.tpar.gz');
  fs.unlinkSync(tp);
  fs.unlinkSync(path.join(user, 'tinylid.bin.gz')); // 修好的那份也删掉，内置的还是坏的
  served.length = 0;
  const reloads = [];
  const doc5 = new AsrDoctor({ packs: new P.AsrPacks({ builtinDir: built, userDir: user, fetch }), asr: { reload: () => reloads.push(1) }, log, now: () => clock });
  const st = await doc5.startup();
  assert.deepStrictEqual(st.fixed.sort(), ['silero_vad.onnx.gz', 'tinylid.bin.gz', 'tinypar.tpar.gz']);
  assert.deepStrictEqual(reloads, [1]);
  assert(!fs.existsSync(path.join(user, 'zh.tzf.gz.part')), '清掉了 .part');
  assert.deepStrictEqual(await doc5.check(), []);
  asr.stop();
}

// 听出没装的语言：显示「暂不支持德语」和「下载德语」；点了先下语言包（不占转文字的道），下好再转，转好照常翻
async function langFlow() {
  const jid = '4915112345678@s.whatsapp.net';
  const calls = [];
  const asked = [];
  let answer = () => ({ error: '暂不支持德语', kind: 'lang', code: 'de', btn: '下载德语' });
  let ready = () => ({ ok: true });
  const core = new FloatCore({
    transcribe: async (acc, src, voice, opts) => { calls.push({ id: src.id, want: opts.want || '' }); return answer(src, opts); },
    prepare: (code) => { asked.push(code); return ready(code); },
    translate: async (text) => ({ text: `中:${text}`, warn: [] }),
  });
  const now = Math.floor(Date.now() / 1000);
  const msgs = [{ id: 'D1', me: false, ts: now - 3, text: '[语音]', voice: 6 }, { id: 'Z1', me: false, ts: now - 2, text: '[语音]', voice: 4 }];
  answer = (src) => (src.id === 'D1' ? { error: '暂不支持德语', kind: 'lang', code: 'de', btn: '下载德语' } : { error: '暂不支持中文', kind: 'lang', code: 'zh', btn: '下载中文' });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  let v = core.viewOf('a1');
  assert.deepStrictEqual(v.items.map((it) => [it.state, it.err, it.btn]), [['error', '暂不支持德语', '下载德语'], ['error', '暂不支持中文', '下载中文']]);
  assert.deepStrictEqual(calls.map((c) => c.want), ['', ''], '自动转的不下载');
  // 气泡里也是这个按钮
  const item = core.accs.get('a1').items.get(v.items[0].h);
  assert.deepStrictEqual(inlineEntry(item), { k: 'error', t: '暂不支持德语', b: '下载德语' });
  // 点「下载德语」：先下德语包，显示「下载德语中…」；下载没下完时，别的语音照常转（不排在它后面）
  let release;
  ready = () => new Promise((r) => { release = r; });
  answer = (src) => (src.id === 'D1' ? { text: 'Guten Tag, ist die Farbe noch da?' } : src.id === 'N1' ? { text: 'Hello, any news?' } : { error: '暂不支持中文', kind: 'lang', code: 'zh', btn: '下载中文' });
  assert.strictEqual(core.manual('a1', v.items[0].h), true);
  for (let i = 0; i < 20 && !release; i += 1) await tick();
  assert.deepStrictEqual(asked, ['de']);
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[0].state, v.items[0].busy], ['running', '下载德语中…']);
  assert.deepStrictEqual(inlineEntry(item), { k: 'busy', t: '下载德语中…' });
  msgs.push({ id: 'N1', me: false, ts: now - 1.5, text: '[语音]', voice: 2 });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[0].state, v.items[2].tr], ['running', '中:Hello, any news?'], '下载时别的语音照常转');
  assert(!calls.some((c) => c.id === 'D1' && c.want), '下载不经过转文字');
  release({ ok: true });
  await tick();
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[0].state, v.items[0].tr, v.items[0].btn, v.items[0].busy], ['done', '中:Guten Tag, ist die Farbe noch da?', '', '']);
  assert.deepStrictEqual(calls.slice(-1)[0], { id: 'D1', want: '' }, '下好后再转');
  msgs.splice(2, 1); // N1 不再参与后面的
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  // 没下成（卡住、断网、取消）：显示原因，按钮还是「下载中文」，可以再点
  ready = () => ({ error: '网络不通，请检查网络后重试' });
  assert.strictEqual(core.manual('a1', core.viewOf('a1').items[1].h), true);
  await settle(core);
  for (let i = 0; i < 5; i += 1) await tick();
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[1].state, v.items[1].err, v.items[1].btn, v.items[1].busy], ['error', '网络不通，请检查网络后重试', '下载中文', '']);
  assert.deepStrictEqual(asked, ['de', 'zh']);
  // 下好一个包后只重转这种语言的：这里只认德语，中文那条不动
  const n = calls.length;
  assert.deepStrictEqual(core.retryKeyErrors({ kinds: ['lang'], dailyCap: 100, match: (k, code) => code === 'de' }), []);
  assert.strictEqual(core.viewOf('a1').items[1].btn, '下载中文');
  answer = () => ({ text: '你好，这个颜色还有吗' });
  assert.deepStrictEqual(core.retryKeyErrors({ kinds: ['lang'], dailyCap: 100, match: (k, code) => code === 'zh' }), ['a1']);
  await settle(core);
  assert.strictEqual(calls.length, n + 1);
  assert.deepStrictEqual(calls.slice(-1)[0], { id: 'Z1', want: '' }, '自动重转不再下载');
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[1].state, v.items[1].text, v.items[1].btn], ['skip', '你好，这个颜色还有吗', ''], '中文不用翻');
  assert.deepStrictEqual(inlineEntry(core.accs.get('a1').items.get(v.items[1].h)), { k: 'done', t: '', s: '你好，这个颜色还有吗' }, '中文语音只显示原文');
  // 中英混说：照常翻，消息下面先原文、再译文
  msgs.push({ id: 'M1', me: false, ts: now, text: '[语音]', voice: 9 });
  answer = () => ({ text: '测试一下，今天吃了吗？ I want to have a happy day.' });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  const mixed = [...core.accs.get('a1').items.values()].find((it) => it.text.startsWith('测试一下'));
  assert.deepStrictEqual(inlineEntry(mixed), { k: 'done', t: '中:测试一下，今天吃了吗？ I want to have a happy day.', s: '测试一下，今天吃了吗？ I want to have a happy day.' });
  msgs.pop();
  // 普通的失败还是「重试」
  msgs.push({ id: 'X1', me: false, ts: now - 1, text: '[语音]', voice: 3 });
  answer = () => ({ error: '转文字失败', kind: 'other' });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  const x = core.viewOf('a1').items.slice(-1)[0];
  assert.deepStrictEqual([x.err, x.btn], ['转文字失败', '']);
  assert.strictEqual(inlineEntry(core.accs.get('a1').items.get(x.h)).b, '重试');
}

const tick = () => new Promise((r) => setTimeout(r, 10));
async function settle(core) { for (let i = 0; i < 50 && (core.running || core.queue.length || core.vrunning || core.vq.length); i += 1) await tick(); }

function liteView(jid, messages) {
  return { jid, title: 'Sophie Martin', chats: [{ jid, name: 'Sophie Martin' }], messages };
}

async function floatFlow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-fc-'));
  const jid = '33612345678@s.whatsapp.net';
  const heard = [];
  const translated = [];
  let answer = (src) => ({ text: `Bonjour ${src.id}` });
  const mk = (store) => new FloatCore({
    store,
    transcribe: async (acc, src) => { heard.push(src.id); return answer(src); },
    translate: async (text) => { translated.push(text); return { text: `中:${text}`, warn: [] }; },
  });
  let store = new TrStore(dir);
  let core = mk(store);
  const now = Math.floor(Date.now() / 1000);
  const msgs = [
    { id: 'T1', me: false, ts: now - 50, text: 'Hi there' },
    { id: 'V1', me: false, ts: now - 40, text: '[语音]', voice: 23 },
    { id: 'V2', me: true, ts: now - 30, text: '[语音]', voice: 5 }, // 自己发的语音：不显示
    { id: 'V3', me: false, ts: now - 20, text: '[语音]', voice: VOICE_MAX_S + 1 }, // 太长：不自动转
  ];
  let read = fromLite(liteView(jid, msgs), jid);
  assert.strictEqual(read.ok, true);
  assert.deepStrictEqual(read.msgs.map((m) => [m.out, m.text, m.voice ?? null]), [[false, 'Hi there', null], [false, '', 23], [false, '', VOICE_MAX_S + 1]]);
  assert.deepStrictEqual(read.msgs[1].src, { jid, id: 'V1' });
  // 没开自动：语音只给「转文字」按钮，不转、不花钱
  core.ingest('a1', read, { auto: false, dailyCap: 100 });
  await settle(core);
  let v = core.viewOf('a1');
  assert.deepStrictEqual(v.items.map((it) => [it.state, it.voice]), [['manual', null], ['manual', 23], ['manual', VOICE_MAX_S + 1]]);
  assert(!JSON.stringify(v).includes('V1') && !JSON.stringify(v).includes(jid), '界面拿不到消息编号和号码');
  assert.strictEqual(heard.length, 0);
  // 点「转文字」：先转再翻，存起来
  const hV1 = v.items[1].h;
  assert.strictEqual(core.manual('a1', hV1), true);
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual([v.items[1].state, v.items[1].text, v.items[1].tr], ['done', 'Bonjour V1', '中:Bonjour V1']);
  assert.deepStrictEqual(heard, ['V1']);
  store.flush();
  // 重启后打开同一个对话：直接显示转好的文字和译文，不再转
  store = new TrStore(dir);
  core = mk(store);
  core.ingest('a1', read, { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual(heard, ['V1'], '转过的不再转');
  assert.deepStrictEqual([v.items[1].state, v.items[1].text, v.items[1].voice], ['done', 'Bonjour V1', 23]);
  assert.strictEqual(v.items[2].note, 'long', '超过 5 分钟不自动转');
  assert.strictEqual(v.items[2].state, 'manual');
  // 存的键是 voice:+方向和消息编号（不带对话编号）
  const ck = core.accs.get('a1').items.get(hV1).ck;
  assert(store.getKey('a1', ck, textKey(`voice:${msgKey(`false_${jid.replace(/_/g, '')}_V1`)}`)), '按 voice:+消息编号 存');
  // 开着自动：新来的语音自动转、翻，算一条自动翻译额度
  const before = core.accs.get('a1').day.n;
  msgs.push({ id: 'V4', me: false, ts: now - 5, text: '[语音]', voice: 7 });
  read = fromLite(liteView(jid, msgs), jid);
  core.ingest('a1', read, { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual(heard, ['V1', 'V4']);
  assert.strictEqual(v.items[3].tr, '中:Bonjour V4');
  assert.strictEqual(core.accs.get('a1').day.n, before + 1);
  // 转文字失败：报错，点重试再转
  answer = () => ({ error: '本月翻译额度用完了，请找管理员', kind: 'quota' });
  msgs.push({ id: 'V5', me: false, ts: now - 2, text: '[语音]', voice: 3 });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('a1');
  const last = v.items[v.items.length - 1];
  assert.deepStrictEqual([last.state, last.err, last.text], ['error', '本月翻译额度用完了，请找管理员', '']);
  answer = () => ({ text: 'Merci' });
  assert.strictEqual(core.manual('a1', last.h), true);
  await settle(core);
  assert.strictEqual(core.viewOf('a1').items.find((it) => it.h === last.h).tr, '中:Merci');
  // 没登录团队：报错（没有「去填密钥」），登录后自动重转
  answer = () => ({ error: '先登录团队才能翻译', kind: 'auth' });
  msgs.push({ id: 'V6', me: false, ts: now - 1, text: '[语音]', voice: 3 });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  let v6 = core.viewOf('a1').items.find((it) => it.voice === 3 && it.state === 'error');
  assert.strictEqual(v6.err, '先登录团队才能翻译');
  assert(!('errPid' in v6), '没有服务商可填');
  answer = () => ({ text: 'Ciao' });
  assert.deepStrictEqual(core.retryKeyErrors({ dailyCap: 100, kinds: ['auth', 'config'], match: () => true }), ['a1']);
  await settle(core);
  v6 = core.viewOf('a1').items.find((it) => it.h === v6.h);
  assert.strictEqual(v6.tr, '中:Ciao');
  // 只听出数字、表情：不翻，转出来的当译文显示
  answer = () => ({ text: '123 456' });
  msgs.push({ id: 'V7', me: false, ts: now, text: '[语音]', voice: 2 });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  const v7 = core.viewOf('a1').items.slice(-1)[0];
  assert.deepStrictEqual([v7.state, v7.text], ['skip', '123 456']);
  return translated.length;
}

// 打开对话时：最近 5 条里的语音照常自动转；更早的语音不在后台补（要花钱），文字照常补
async function backfill() {
  const jid = '491701234567@s.whatsapp.net';
  const heard = [];
  const slow = [];
  const core = new FloatCore({
    transcribe: async (acc, src) => { heard.push(src.id); return { text: `Hallo ${src.id}` }; },
    translate: async (text, o) => { if (o.slow) slow.push(text); return { text: `中:${text}`, warn: [] }; },
  });
  const now = Math.floor(Date.now() / 1000);
  const msgs = [];
  for (let i = 0; i < 12; i += 1) msgs.push(i % 2 ? { id: `V${i}`, me: false, ts: now - 100 + i, text: '[语音]', voice: 4 } : { id: `T${i}`, me: false, ts: now - 100 + i, text: `Text ${i}` });
  core.ingest('a1', fromLite(liteView(jid, msgs), jid), { auto: true, dailyCap: 100 });
  await settle(core);
  assert.deepStrictEqual(heard.sort(), ['V11', 'V7', 'V9'], `只转最近 5 条里的语音：${heard}`);
  assert(slow.length > 0 && slow.every((t) => t.startsWith('Text')), '后台补的只有文字');
  const v = core.viewOf('a1');
  assert.strictEqual(v.items.find((it) => it.voice === 4 && it.state === 'manual') !== undefined, true, '更早的语音留着「转文字」按钮');
}

// 转写付过钱就存：翻译失败、没听出话，重启后都不再转（Fable 审计 #254 建议 1、2）
async function heardKept() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-heard-'));
  const jid = '34612345678@s.whatsapp.net';
  const heard = [];
  let trOk = false;
  const mk = (store) => new FloatCore({
    store,
    retryMs: [], // 翻译失败不自动重翻，直接看报错
    transcribe: async (acc, src) => { heard.push(src.id); return src.id === 'E1' ? { error: '没听出说的话', kind: 'empty' } : { text: 'Hola, ¿tienen pelucas rubias?' }; },
    translate: async (text) => (trOk ? { text: `中:${text}`, warn: [] } : { error: '网络不通', kind: 'network' }),
  });
  const now = Math.floor(Date.now() / 1000);
  const msgs = [{ id: 'S1', me: false, ts: now - 2, text: '[语音]', voice: 6 }, { id: 'E1', me: false, ts: now - 1, text: '[语音]', voice: 2 }];
  const read = fromLite(liteView(jid, msgs), jid);
  let store = new TrStore(dir);
  let core = mk(store);
  core.ingest('a1', read, { auto: true, dailyCap: 100 });
  await settle(core);
  let v = core.viewOf('a1');
  assert.deepStrictEqual(v.items.map((it) => [it.state, it.text]), [['error', 'Hola, ¿tienen pelucas rubias?'], ['error', '']]);
  assert.deepStrictEqual(heard.sort(), ['E1', 'S1']);
  store.flush();
  // 重启：转过的直接拿文字去翻，没听出话的显示原因，都不再转
  trOk = true;
  store = new TrStore(dir);
  core = mk(store);
  core.ingest('a1', read, { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('a1');
  assert.deepStrictEqual(heard.sort(), ['E1', 'S1'], '重启后不再转');
  assert.deepStrictEqual(v.items.map((it) => [it.state, it.tr, it.err]), [['done', '中:Hola, ¿tienen pelucas rubias?', ''], ['error', '', '没听出说的话']]);
  // 翻好后记录换成正常译文
  const it = core.accs.get('a1').items.get(v.items[0].h);
  assert.strictEqual(store.getKey('a1', it.ck, it.k).tr, '中:Hola, ¿tienen pelucas rubias?');
  // 用户点「重试」才再转
  assert.strictEqual(core.manual('a1', v.items[1].h), true);
  await settle(core);
  assert.strictEqual(heard.length, 3);
}

// 网页号：readOpenChat 读出来的样子（语音没有文字，voice 是 0）
async function webFlow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-web-'));
  const chat = '4930111222@c.us';
  const id = (k) => `false_${chat}_${k}`;
  const at = Date.now();
  const m = (k, x = {}) => ({ id: id(k), out: false, text: '', voice: 0, t: { h: 10, mi: 1, at: at + Number(String(k).replace(/\D/g, '')) }, ...x });
  const text = (k, t) => ({ id: id(k), out: false, text: t, t: { h: 10, mi: 2, at: at + Number(String(k).replace(/\D/g, '')) } });
  const calls = [];
  const translated = [];
  let answer = () => ({ text: 'Guten Tag, ist die Perücke noch da?', seconds: 23 });
  let gate = null;
  const mk = (store) => new FloatCore({
    store,
    transcribe: async (acc, src, sec, opts) => { calls.push({ src, opts }); if (gate) await gate; return answer(src, opts); },
    translate: async (t) => { translated.push(t); return { text: `中:${t}`, warn: [] }; },
  });
  let store = new TrStore(dir);
  let core = mk(store);
  const msgs = [text('T1', 'Hello'), m('V2')];
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  let v = core.viewOf('w');
  assert.deepStrictEqual(calls.map((c) => [c.src.dataId, c.opts.auto]), [[id('V2'), true]], '按 data-id 自动去拿');
  assert.deepStrictEqual([v.items[1].state, v.items[1].voice, v.items[1].text, v.items[1].tr], ['done', 23, 'Guten Tag, ist die Perücke noch da?', '中:Guten Tag, ist die Perücke noch da?'], '时长回填、转写后翻译');
  assert(!JSON.stringify(v).includes(chat), '界面拿不到 data-id 和号码');
  const ck = core.accs.get('w').items.get(v.items[1].h).ck;
  assert(store.getKey('w', ck, textKey(`voice:${msgKey(id('V2'))}`)), '按 voice:+方向和消息编号 存');
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 }); // 再读一次：记下时长
  store.flush();
  // 重启再打开：不再转，时长用存下的
  store = new TrStore(dir);
  core = mk(store);
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('w');
  assert.strictEqual(calls.length, 1, '重开不再转');
  assert.deepStrictEqual([v.items[1].state, v.items[1].voice], ['done', 23]);
  // 自动翻译关着：只给「转文字」按钮
  const off = mk(new TrStore(fs.mkdtempSync(path.join(os.tmpdir(), 'asr-web-off-'))));
  off.ingest('w', { title: 'Emma Schmidt', msgs: [m('V3')] }, { auto: false, dailyCap: 100 });
  await settle(off);
  assert.deepStrictEqual([off.viewOf('w').items[0].state, off.viewOf('w').items[0].voice, calls.length], ['manual', 0, 1]);
  // 连续 3 条读不到：报原因和代码，之后新来的不再自动读
  answer = () => ({ error: '读不到这条语音，请在 WhatsApp 里听', kind: 'nomedia', code: 'W2 no_media_fields' });
  for (let i = 0; i < VOICE_TRIP; i += 1) {
    msgs.push(m(`V${10 + i}`));
    core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
    await settle(core);
  }
  v = core.viewOf('w');
  const bad = v.items.filter((it) => it.state === 'error');
  assert.strictEqual(bad.length, VOICE_TRIP);
  assert(bad.every((it) => it.err.includes('读不到') && it.code === 'W2 no_media_fields'), JSON.stringify(bad));
  const before = calls.length;
  msgs.push(m('V20'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  v = core.viewOf('w');
  assert.strictEqual(calls.length, before, '熔断后不再自动去读');
  const v20 = v.items[v.items.length - 1];
  assert.strictEqual(v20.state, 'manual');
  // 用户点「转文字」照常去读；读成功一次就恢复自动
  answer = () => ({ text: 'Merci', seconds: 4 });
  assert.strictEqual(core.manual('w', v20.h), true);
  await settle(core);
  assert.strictEqual(calls[calls.length - 1].opts.auto, false);
  assert.strictEqual(core.viewOf('w').items.find((it) => it.h === v20.h).state, 'done');
  msgs.push(m('V21'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  assert.strictEqual(calls.length, before + 2, '恢复自动');
  // 单条文件不对（钥匙、格式）不算存储改版：不熔断
  answer = () => ({ error: '读不到这条语音，请在 WhatsApp 里听', kind: 'badfile', code: 'W2 not_ogg' });
  for (let i = 0; i < VOICE_TRIP; i += 1) {
    msgs.push(m(`V${30 + i}`));
    core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
    await settle(core);
  }
  assert.strictEqual(core.accs.get('w').voiceFails, 0, '单条文件不对不计入熔断');
  // 页面正在加载：退回按钮，不报错，退额度
  answer = () => ({ kind: 'later' });
  const n1 = core.accs.get('w').day.n;
  msgs.push(m('V40'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  const v40 = core.viewOf('w').items.at(-1);
  assert.deepStrictEqual([v40.state, v40.err, core.accs.get('w').day.n], ['manual', '', n1]);
  // 页面重新加载也恢复
  core.accs.get('w').voiceFails = VOICE_TRIP;
  core.voiceReset('w');
  assert.strictEqual(core.accs.get('w').voiceFails, 0);
  // 自动转时才知道超过 5 分钟：不下载，退回按钮，退回额度
  answer = () => ({ kind: 'long', seconds: VOICE_MAX_S + 100 });
  const n0 = core.accs.get('w').day.n;
  msgs.push(m('V22'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  const v22 = core.viewOf('w').items.at(-1);
  assert.deepStrictEqual([v22.state, v22.note, v22.voice], ['manual', 'long', VOICE_MAX_S + 100]);
  assert.strictEqual(core.accs.get('w').day.n, n0, '退回额度');
  // 一条慢语音：转的时候新来的文字照常翻
  answer = () => ({ text: 'Danke', seconds: 180 });
  let open;
  gate = new Promise((r) => { open = r; });
  msgs.push(m('V23'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  for (let i = 0; i < 5; i += 1) await tick();
  msgs.push(text('T24', 'Do you ship to Berlin?'));
  core.ingest('w', { title: 'Emma Schmidt', msgs }, { auto: true, dailyCap: 100 });
  for (let i = 0; i < 20 && !translated.includes('Do you ship to Berlin?'); i += 1) await tick();
  assert(translated.includes('Do you ship to Berlin?'), '文字没被语音挡住');
  assert.strictEqual(core.viewOf('w').items.find((it) => it.voice === 0 && it.state === 'running') !== undefined, true, '语音还在转');
  gate = null;
  open();
  await settle(core);
  assert(translated.includes('Danke'));
}

// 网页号、新版页面（2026-10 起）：页面上的编号只有消息自己的编号（raw，一串十六进制），读页面时补成 false_chat:<标题>_<编号>。
// 去 WhatsApp 存储里找语音要用 raw，不能用补出来的那条（存储里没有这种编号，一定找不到，连着 3 条还会停掉自动转写）
async function webNewIds() {
  const KEY = '3A5F0C2B9D8E7F6A1B2C3D4E5F6A7B8C';
  const calls = [];
  const core = new FloatCore({
    store: new TrStore(fs.mkdtempSync(path.join(os.tmpdir(), 'asr-web-raw-'))),
    transcribe: async (acc, src) => { calls.push(src); return { text: 'Hallo, ist die Farbe C noch da?', seconds: 11 }; },
    translate: async (t) => ({ text: `中:${t}`, warn: [] }),
  });
  const msgs = [
    { id: 'false_chat:Emma Schneider_0123456789ABCDEF0123456789ABCDEF', out: false, text: 'Guten Morgen!', t: null, raw: '0123456789ABCDEF0123456789ABCDEF' },
    { id: `false_chat:Emma Schneider_${KEY}`, out: false, text: '', voice: 0, t: null, raw: KEY },
  ];
  core.ingest('w', { title: 'Emma Schneider', msgs }, { auto: true, dailyCap: 100 });
  await settle(core);
  assert.deepStrictEqual(calls.map((c) => c.dataId), [KEY], '按页面上的编号去找语音');
  const v = core.viewOf('w');
  assert.deepStrictEqual([v.items[1].state, v.items[1].voice, v.items[1].tr], ['done', 11, '中:Hallo, ist die Farbe C noch da?'], '转写后翻译');
}

(async () => {
  catalog();
  await packs();
  await localAsr();
  const n = await floatFlow();
  await backfill();
  await heardKept();
  await webFlow();
  await webNewIds();
  await langFlow();
  await doctor();
  console.log(`语音转文字自检通过（语言包清单、下载和校验、本机转文字线程、转写后翻译 ${n} 次、存记录不重转、转了没翻成也不重转、额度、重试、补翻、网页号语音、没装的语言一键下载、自检和自己修复）`);
})().catch((e) => { console.error(e); process.exit(1); });
