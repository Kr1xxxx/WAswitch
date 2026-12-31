// 本机语音转文字：TinyASR（Telegram 开源，Apache 2.0，github.com/dkaraush/tinyasr），不联网、不花来财的额度。
// 在一个后台线程里跑（local-asr-worker.js），不卡主进程；一次转一条。模型和 WebAssembly 在 asr/ 文件夹（打包后在
// resources/asr，见 package.json 的 extraResources），哪些语言看里面有哪些语言包。
// 空闲一阵就关掉线程，把模型占的内存（一个语言包约 100 MB）还给系统，下一条语音再起（约 1 秒）。
// 不依赖 electron，自检可以直接 require。
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

const IDLE_MS = 3 * 60 * 1000;
const START_MS = 30000; // 起线程、载入语种识别模型最多等这么久
const RATE = 16000;

// asr/ 在哪：打包后在 resources/asr，开发时在仓库根目录
function asrDir({ packaged = false, resources = '' } = {}) {
  return packaged && resources ? path.join(resources, 'asr') : path.join(__dirname, '..', 'asr');
}

class LocalAsr {
  // opts: { dirs: [用户下载的语言包文件夹（也放修好的文件），内置的 asr/]（每个文件用先找到的那份）， known?: 能下载到的所有语言, idleMs?, log? }
  constructor({ dirs, known = [], idleMs = IDLE_MS, log } = {}) {
    this.known = known;
    this.dirs = Array.isArray(dirs) ? dirs.filter(Boolean) : [];
    this.idleMs = idleMs;
    this.log = typeof log === 'function' ? log : () => {};
    this.worker = null;
    this.ready = null; // Promise<langs>
    this.langs = [];
    this.jobs = new Map(); // id -> { resolve, timer }
    this.chain = Promise.resolve();
    this.n = 0;
    this.idle = null;
    this.code = null;
    this.stale = false;
    this.abortStart = null;
    this.plain = false; // 反复出错后不用 relaxed SIMD 那份（见 asr-doctor.js）
  }

  start() {
    if (this.ready) return this.ready;
    if (this.code === null) this.code = fs.readFileSync(path.join(__dirname, 'local-asr-worker.js'), 'utf8');
    const w = new Worker(this.code, { eval: true });
    this.worker = w;
    w.unref();
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('start_timeout')), START_MS);
      this.abortStart = () => { clearTimeout(timer); reject(new Error('stopped')); }; // 起到一半被关掉（下好了新语言包）：不用等满 30 秒
      const first = (m) => {
        if (!m || (m.type !== 'ready' && m.type !== 'fail')) return;
        clearTimeout(timer);
        this.abortStart = null;
        w.off('message', first);
        if (m.type === 'ready') { this.langs = m.langs || []; resolve(this.langs); } else reject(new Error(m.error || 'start_failed'));
      };
      w.on('message', first);
      w.postMessage({ type: 'init', dirs: this.dirs, known: this.known, plain: this.plain });
    });
    w.on('message', (m) => {
      if (!m || m.type !== 'done') return;
      const j = this.jobs.get(m.id);
      if (!j) return;
      this.jobs.delete(m.id);
      clearTimeout(j.timer);
      j.resolve(m);
    });
    const gone = (why) => {
      if (this.worker !== w) return;
      this.worker = null;
      this.ready = null;
      for (const [id, j] of this.jobs) { clearTimeout(j.timer); j.resolve({ id, kind: 'other', error: '转文字失败', detail: why }); }
      this.jobs.clear();
    };
    w.on('error', (e) => { this.log(`本机转文字的线程出错：${e && e.message}`); gone('worker_error'); });
    w.on('exit', () => gone('worker_exit'));
    this.ready.catch(() => { if (this.worker === w) this.stop(); });
    return this.ready;
  }

  stop() {
    clearTimeout(this.idle);
    this.idle = null;
    const abort = this.abortStart;
    this.abortStart = null;
    if (abort) abort();
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    if (w) w.terminate().catch(() => {});
    for (const [id, j] of this.jobs) { clearTimeout(j.timer); j.resolve({ id, kind: 'other', error: '转文字失败', detail: 'stopped' }); }
    this.jobs.clear();
  }

  // 下载了新的语言包：空闲时关掉线程，下一条语音重起时重新看有哪些语言包；正在转的那条转完再关
  reload() {
    if (!this.worker) return;
    if (this.jobs.size) { this.stale = true; return; }
    this.stop();
  }

  // pcm：16 kHz 单声道 16 位（Int16Array，界面进程解码好的）。-> { text, seconds, lang } 或 { error, kind }
  // 一次一条，后来的排队
  transcribe(pcm) {
    const p = this.chain.then(() => this.once(pcm));
    this.chain = p.catch(() => {});
    return p;
  }

  async once(pcm) {
    if (!(pcm instanceof Int16Array) || !pcm.length) return { error: '语音是空的', kind: 'input' };
    clearTimeout(this.idle);
    this.idle = null;
    try {
      // 起到一半被关掉的，马上再起一次
      try { await this.start().catch((e) => (e && e.message === 'stopped' ? this.start() : Promise.reject(e))); } catch (e) {
        this.log(`本机转文字起不来：${e && e.message}`);
        return { error: '转文字失败', kind: 'other', detail: String((e && e.message) || e).slice(0, 200) };
      }
      const f = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i += 1) f[i] = pcm[i] / 32768;
      const seconds = pcm.length / RATE;
      this.n += 1;
      const id = this.n;
      const w = this.worker;
      const r = await new Promise((resolve) => {
        // 正常远快于实时（每秒语音几十毫秒）；卡住了就关掉线程，下一条重起
        const timer = setTimeout(() => {
          this.jobs.delete(id);
          this.log('本机转文字超时，重起线程');
          this.stop();
          resolve({ id, kind: 'other', error: '转文字失败', detail: 'timeout' });
        }, 30000 + seconds * 2000);
        this.jobs.set(id, { resolve, timer });
        w.postMessage({ type: 'run', id, pcm: f }, [f.buffer]);
      });
      if (typeof r.text === 'string' && r.text.trim()) {
        this.log(`本机转文字：${Math.round(seconds)} 秒，${r.lang}，用了 ${r.ms} 毫秒`);
        return { text: r.text.trim(), seconds: Math.round(seconds), lang: r.lang };
      }
      if (r.kind === 'lang') this.log(`本机转文字：听着像 ${r.lang}，没有这种语言`);
      else if (r.detail) this.log(`本机转文字失败：${r.detail}`);
      return { error: r.error || '转文字失败', kind: r.kind || 'other', ...(r.lang ? { lang: r.lang } : {}), ...(r.detail ? { detail: String(r.detail).slice(0, 200) } : {}) };
    } finally {
      if (this.stale && !this.jobs.size) { this.stale = false; this.stop(); }
      if (this.worker && !this.jobs.size) {
        this.idle = setTimeout(() => this.stop(), this.idleMs);
        if (this.idle.unref) this.idle.unref();
      }
    }
  }
}

module.exports = { LocalAsr, asrDir, IDLE_MS };
