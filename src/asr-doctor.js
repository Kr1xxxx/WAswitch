// 本机语音转文字的自检和自己修复（shen 2026-12-31：「本地识别要是不好用的话……做一点这种自检和自己修复的功能」）。
// 来财的转写接口已经关了，没有云端可以退，本机这条路要自己稳住：
//   - 转文字失败（线程起不来、出错退出、卡住）时：核对线程要用的每个文件（每次都要用的几个 + 装了的语言包）的 sha256，
//     坏了、被删了的从 TinyASR 同一个提交再下一份放到 userDir（线程先找 userDir，见 local-asr-worker.js），重起线程再转一次；
//   - 文件都对还是失败：改用不带 relaxed SIMD 的那份 WebAssembly（个别电脑上 relaxed 指令出问题），重起再转一次；
//   - 软件起来后空闲时核对一遍（只读文件，不联网；坏了才下载），把上次没下完的 .part 清掉。
// 一次修复后 10 分钟内不再修（免得网络不通时一条接一条地重试）。不依赖 electron，自检可以直接 require。
const P = require('./asr-packs');

const GAP_MS = 10 * 60 * 1000;

class AsrDoctor {
  // opts: { packs: AsrPacks, asr: LocalAsr, log?, now?, gapMs? }
  constructor({ packs, asr, log, now = Date.now, gapMs = GAP_MS } = {}) {
    this.packs = packs;
    this.asr = asr;
    this.log = typeof log === 'function' ? log : () => {};
    this.now = now;
    this.gapMs = gapMs;
    this.last = -Infinity;
    this.busy = null;
  }

  // 线程会用到的文件：每次都要用的几个 + 内置的英语包（被删了也要找回来）+ 用户装了的语言包
  files() {
    return [...P.CORE.map((c) => c[0]), ...P.PACKS.map((p) => p[0]).filter((f) => f === P.BUILTIN || this.packs.where(f))];
  }

  // 核对一遍。-> [{ file, state: 'bad' | 'missing' }]（没装的语言包不算 missing）
  async check() {
    const out = [];
    for (const f of this.files()) {
      const state = await this.packs.verify(f);
      if (state !== 'ok') out.push({ file: f, state });
    }
    return out;
  }

  // 坏了的重新下。-> { fixed: [文件], failed: [{ file, error }] }
  async repair(bad) {
    const fixed = [];
    const failed = [];
    for (const { file } of bad) {
      const r = await this.packs.download(file, { force: true });
      if (r && r.ok && (await this.packs.verify(file)) === 'ok') fixed.push(file);
      else failed.push({ file, error: (r && r.error) || '下载失败，请重试' });
    }
    return { fixed, failed };
  }

  // 转文字失败了：找原因、修好。-> { retry: 要不要再转一次, did: 'files' | 'plain' | '', failed? }
  // 同时只修一次（几条语音一起失败时等同一次修复）；10 分钟内修过就不再修
  heal(why = '') {
    if (this.busy) return this.busy;
    if (this.now() - this.last < this.gapMs) return Promise.resolve({ retry: false, did: '' });
    this.last = this.now();
    this.busy = this.healOnce(why).catch((e) => { this.log(`语音转文字自检出错：${(e && e.message) || e}`); return { retry: false, did: '' }; })
      .finally(() => { this.busy = null; });
    return this.busy;
  }

  async healOnce(why) {
    this.log(`语音转文字失败（${why || '原因不明'}），开始自检`);
    const bad = await this.check();
    if (bad.length) {
      this.log(`语音转文字自检：${bad.map((b) => `${b.file} ${b.state === 'missing' ? '不见了' : '坏了'}`).join('，')}，重新下载`);
      const { fixed, failed } = await this.repair(bad);
      this.asr.stop();
      if (failed.length) this.log(`语音转文字自检：没修好 ${failed.map((f) => `${f.file}（${f.error}）`).join('，')}`);
      if (fixed.length) this.log(`语音转文字自检：修好了 ${fixed.join('，')}`);
      return { retry: fixed.length > 0, did: 'files', ...(failed.length ? { failed } : {}) };
    }
    if (!this.asr.plain) {
      this.log('语音转文字自检：文件都对，改用普通版的 WebAssembly 再试');
      this.asr.plain = true;
      this.asr.stop();
      return { retry: true, did: 'plain' };
    }
    this.log('语音转文字自检：文件都对，也已经用了普通版，没找到能修的');
    return { retry: false, did: '' };
  }

  // 转一条语音：失败（线程起不来、出错、卡住）就自检修复，修好了再转一次。和 LocalAsr.transcribe 一样的回答
  async transcribe(pcm) {
    const r = await this.asr.transcribe(pcm);
    if (r.kind !== 'other') return r;
    const h = await this.heal(r.detail || r.error);
    return h.retry ? this.asr.transcribe(pcm) : r;
  }

  // 软件起来后空闲时：清掉没下完的 .part，核对一遍，坏了就修（不弹任何东西）
  async startup() {
    const n = this.packs.clean();
    if (n) this.log(`语音转文字自检：清掉 ${n} 个没下完的文件`);
    const bad = await this.check();
    if (!bad.length) return { bad: [] };
    this.log(`语音转文字自检（启动后）：${bad.map((b) => b.file).join('，')} 不对，重新下载`);
    this.last = this.now();
    const r = await this.repair(bad);
    if (r.fixed.length) this.asr.reload();
    return { bad, ...r };
  }
}

module.exports = { AsrDoctor, GAP_MS };
