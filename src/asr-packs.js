// 语音转文字的语言包：有哪些、多大、校验值、中文名，和下载（设置 › 翻译 › 语音转文字，或语音下面的「下载××」）。
// 安装包只带英语包（en-es-it-pt，顺带西班牙语、意大利语、葡萄牙语），别的语言点一下当场下载到 <userData>/asr。
// 下载地址固定在 TinyASR 仓库的一个提交上（Apache 2.0），下完核对 sha256，对不上就删掉不用：文件只是模型数据，
// 换了内容也进不来。走和来财一样的网络（跟随系统代理，连不上代理改直连，见 cloud-net.js）。
// 不依赖 electron，自检可以直接 require。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COMMIT = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84'; // github.com/dkaraush/tinyasr，2026-12-29
const ROOT = `https://raw.githubusercontent.com/dkaraush/tinyasr/${COMMIT}/`;
const BASE = `${ROOT}models/`;
const BUILTIN = 'en-es-it-pt.tzf.gz';
const STALL_MS = 30000; // 这么久没收到新数据就断开，算没下成（网络半路卡住时不会一直「下载中」）

// [文件名, 字节数, sha256]
const PACKS = [
  ['am.tzf.gz', 36730123, '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827'],
  ['ar.tzf.gz', 31288207, '5fe1ead077de58c3ad899b9ca8f25bf64797872ca8f8a380d41a8ed927e8cbb4'],
  ['be.tzf.gz', 36771925, '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744'],
  ['bg-sr-hr-bs-sl-mk.tzf.gz', 36792926, '633afa5ce0d5f8395bf340c40d74135e8c688e9039d7a29b2f3793ceb1fe55a9'],
  ['bn.tzf.gz', 35834382, 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791'],
  ['el.tzf.gz', 35845004, 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361'],
  ['en-es-it-pt.tzf.gz', 32201841, '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'],
  ['en-fa.tzf.gz', 30111631, '026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411'],
  ['en-km.tzf.gz', 30127841, '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590'],
  ['en-ru-uk.tzf.gz', 33400935, '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53'],
  ['fa.tzf.gz', 35815700, 'aaec798b1752cac92070a21f76ade1eb5773d118990345006f92891978a81514'],
  ['fr-de.tzf.gz', 32274593, 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226'],
  ['gu-bn-pa-si-or-as.tzf.gz', 38290793, '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d'],
  ['he.tzf.gz', 37799563, 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365'],
  ['hi-mr-ur.tzf.gz', 31845599, '5f537351717b1770462a9d5b5c073e02a8f861b7610afcf517f7b7127cff3840'],
  ['hu-fi-et.tzf.gz', 37774766, '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353'],
  ['id-ms.tzf.gz', 31307751, '6182c427226c7ac59e92690fb86cde8414eba8ecb41af1d048bfb19d0e552756'],
  ['ja.tzf.gz', 38764152, 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7'],
  ['ka-hy.tzf.gz', 36813389, '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b'],
  ['kk-ky.tzf.gz', 37766871, '8cebf29c2f128fbbeed46a93681f47303dc80d0418a723671ba56fe2c2da1f06'],
  ['ko.tzf.gz', 37771646, '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0'],
  ['ku.tzf.gz', 36787172, '9036cad19914bbdef6e57e75632c397bfea8a38fa2c247ac07098deb73e4b04a'],
  ['lt-lv.tzf.gz', 36807639, '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991'],
  ['mn.tzf.gz', 36715471, '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295'],
  ['my.tzf.gz', 35838550, 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce'],
  ['nl-sv-no-da-is-af.tzf.gz', 38278216, 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234'],
  ['pl-cs-sk.tzf.gz', 31813790, '571550b959e5214de3d8426db75cf108eda63bb532795200c32f0838fbb91849'],
  ['ro-sq.tzf.gz', 36809390, '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91'],
  ['ta-te-kn-ml.tzf.gz', 38749394, '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853'],
  ['tg.tzf.gz', 36742404, '33eaf337b15c98673606e8865be06aa5847c329aed16fd623ac80cdf46592785'],
  ['th-lo.tzf.gz', 36804890, 'eb8454822468b5d6b84846cd51ad92b1714278d435cefb818f8b43de68916e5c'],
  ['tk.tzf.gz', 36778359, '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967'],
  ['tr-az.tzf.gz', 31313514, '84120b4649fa4d0d44888ef149d03cac9e4cdfd895d3dd17739f07cc63c85f67'],
  ['tt-ba.tzf.gz', 37754690, 'ef115fb5378a2dfed47504c39383fb64a57561fdc417044e1732a2959b7feb7c'],
  ['uz.tzf.gz', 34192850, '525696fb30a35ca5adb5615faec55553f451b9c2aa5401b33fa15bec2ae833b6'],
  ['vi.tzf.gz', 36794081, '3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb'],
  ['yue.tzf.gz', 39728127, '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e'],
  ['zh.tzf.gz', 37248441, '5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea'],
];

// 语言包以外、每次都要用的文件（安装包带着）：坏了或被删了，自检时从同一个提交再下一份放到 userDir。[文件名, 字节数, sha256, 在仓库里的文件夹]
const CORE = [
  ['tinylid.bin.gz', 3878012, '3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79', 'models/'],
  ['silero_vad.onnx.gz', 1936861, '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13', 'models/'],
  ['tinypar.tpar.gz', 714848, 'e8b35212b43fd673de7fd86ced813fe44a2b126132a52b1c394d227e04917f4c', 'models/'],
  ['tinyasr.wasm', 885977, 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7', 'web/'],
  ['tinyasr-relaxed.wasm', 881201, '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d', 'web/'],
];

const NAMES = {
  am: '阿姆哈拉语',
  ar: '阿拉伯语',
  be: '白俄罗斯语',
  bg: '保加利亚语',
  sr: '塞尔维亚语',
  hr: '克罗地亚语',
  bs: '波斯尼亚语',
  sl: '斯洛文尼亚语',
  mk: '马其顿语',
  bn: '孟加拉语',
  el: '希腊语',
  en: '英语',
  es: '西班牙语',
  it: '意大利语',
  pt: '葡萄牙语',
  fa: '波斯语',
  km: '高棉语',
  ru: '俄语',
  uk: '乌克兰语',
  fr: '法语',
  de: '德语',
  gu: '古吉拉特语',
  pa: '旁遮普语',
  si: '僧伽罗语',
  'or': '奥里亚语',
  'as': '阿萨姆语',
  he: '希伯来语',
  hi: '印地语',
  mr: '马拉地语',
  ur: '乌尔都语',
  hu: '匈牙利语',
  fi: '芬兰语',
  et: '爱沙尼亚语',
  id: '印尼语',
  ms: '马来语',
  ja: '日语',
  ka: '格鲁吉亚语',
  hy: '亚美尼亚语',
  kk: '哈萨克语',
  ky: '吉尔吉斯语',
  ko: '韩语',
  ku: '库尔德语',
  lt: '立陶宛语',
  lv: '拉脱维亚语',
  mn: '蒙古语',
  my: '缅甸语',
  nl: '荷兰语',
  sv: '瑞典语',
  no: '挪威语',
  da: '丹麦语',
  'is': '冰岛语',
  af: '南非荷兰语',
  pl: '波兰语',
  cs: '捷克语',
  sk: '斯洛伐克语',
  ro: '罗马尼亚语',
  sq: '阿尔巴尼亚语',
  ta: '泰米尔语',
  te: '泰卢固语',
  kn: '卡纳达语',
  ml: '马拉雅拉姆语',
  tg: '塔吉克语',
  th: '泰语',
  lo: '老挝语',
  tk: '土库曼语',
  tr: '土耳其语',
  az: '阿塞拜疆语',
  tt: '鞑靼语',
  ba: '巴什基尔语',
  uz: '乌兹别克语',
  vi: '越南语',
  yue: '粤语',
  zh: '中文',
};

// 设置页里排在前面的（欧美客户常用的），其余收在「更多语言」里
const COMMON = ['fr-de.tzf.gz', 'zh.tzf.gz', 'nl-sv-no-da-is-af.tzf.gz', 'pl-cs-sk.tzf.gz', 'en-ru-uk.tzf.gz', 'ro-sq.tzf.gz', 'el.tzf.gz', 'hu-fi-et.tzf.gz', 'tr-az.tzf.gz', 'ar.tzf.gz'];

const langsOf = (file) => file.replace(/\.tzf\.gz$/, '').split('-');
const nameOf = (code) => NAMES[String(code || '').toLowerCase().split('-')[0]] || '';
// 一个包的名字：「法语、德语」。en-ru-uk 这种带英语的，英语已经内置，不再写
function packName(file) {
  const ls = langsOf(file);
  const shown = file === BUILTIN ? ls : ls.filter((l) => l !== 'en');
  return shown.map(nameOf).filter(Boolean).join('、');
}
const mb = (n) => `${Math.round(n / 1048576)} MB`;
// 这种语言在哪个包里（先找只会一种语言的包，它在这种语言上更准）
function packOf(code) {
  const c = String(code || '').toLowerCase().split('-')[0];
  if (!c) return null;
  if (langsOf(BUILTIN).includes(c)) return BUILTIN;
  const hit = PACKS.filter(([f]) => langsOf(f).includes(c)).sort((a, b) => langsOf(a[0]).length - langsOf(b[0]).length);
  return hit.length ? hit[0][0] : null;
}
const infoOf = (file) => PACKS.find((p) => p[0] === file) || null;
// 语言包和每次都要用的文件都算（自检、修复用）
const fileInfo = (file) => infoOf(file) || CORE.find((p) => p[0] === file) || null;
const urlOf = (file) => { const c = CORE.find((p) => p[0] === file); return c ? ROOT + c[3] + file : BASE + file; };

class AsrPacks {
  // opts: { builtinDir, userDir, fetch(url, init) -> Response, fallback?(url, init) -> Response（没有可借的代理时抛 no_proxy），
  //         onChange?(), onReady?(file), log?, stallMs? }
  constructor({ builtinDir, userDir, fetch, fallback, onChange, onReady, log, stallMs = STALL_MS } = {}) {
    this.stallMs = stallMs;
    this.fallback = fallback;
    this.builtinDir = builtinDir;
    this.userDir = userDir;
    this.fetch = fetch;
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.onReady = typeof onReady === 'function' ? onReady : () => {};
    this.log = typeof log === 'function' ? log : () => {};
    this.jobs = new Map(); // 文件名 -> { promise, got, size, ctl }
    this.errors = new Map(); // 文件名 -> 上次没下成的原因
  }

  has(file) {
    if (!infoOf(file)) return false;
    for (const d of [this.builtinDir, this.userDir]) {
      try { if (d && fs.statSync(path.join(d, file)).size === infoOf(file)[1]) return true; } catch {}
    }
    return false;
  }

  // 设置页用：[{ file, name, size, state: builtin | ready | downloading | none, pct?, error?, common }]
  list() {
    return PACKS.map(([file, size]) => {
      const j = this.jobs.get(file);
      const builtin = (() => { try { return fs.statSync(path.join(this.builtinDir, file)).size === size; } catch { return false; } })();
      const state = builtin ? 'builtin' : j ? 'downloading' : this.has(file) ? 'ready' : 'none';
      return { file, name: packName(file), size: mb(size), state, common: file === BUILTIN || COMMON.includes(file),
        ...(j ? { pct: Math.min(99, Math.floor((100 * j.got) / size)) } : {}),
        ...(state === 'none' && this.errors.get(file) ? { error: this.errors.get(file) } : {}) };
    }).sort((a, b) => (a.file === BUILTIN ? -1 : b.file === BUILTIN ? 1 : 0) || rank(a.file) - rank(b.file) || a.name.localeCompare(b.name, 'zh'));
  }

  // 点「下载」：已经在下的不重复下。-> { ok: true } 或 { error }
  // force（自检修复用）：内置的那份坏了也照样下一份放到 userDir，每次都要用的文件也能下
  download(file, { force = false } = {}) {
    const info = force ? fileInfo(file) : infoOf(file);
    if (!info) return Promise.resolve({ error: '没有这个语言包' });
    if (!force && this.has(file)) return Promise.resolve({ ok: true });
    const had = this.jobs.get(file);
    if (had) return had.promise;
    const job = { got: 0, size: info[1], ctl: new AbortController(), last: 0 };
    this.errors.delete(file);
    job.promise = this.attempts(file, info, job).then(
      () => { this.jobs.delete(file); this.onChange(); this.onReady(file); return { ok: true }; },
      (e) => {
        this.jobs.delete(file);
        const cancelled = job.ctl.signal.aborted && !job.stalled;
        const error = cancelled ? '已取消下载' : downloadText(job.stalled ? new Error('stalled') : e);
        if (!cancelled) this.errors.set(file, error);
        this.log(`语言包 ${file} 没下成：${(e && e.message) || e}`);
        this.onChange();
        return { error };
      });
    this.jobs.set(file, job);
    this.onChange();
    return job.promise;
  }

  // 先走 fetch（系统代理，连不上改直连）；网络不通或卡住时，有 fallback（借一个号的代理）就再下一次
  async attempts(file, info, job) {
    let first = null;
    for (const f of [this.fetch, this.fallback]) {
      if (typeof f !== 'function') continue;
      if (first) {
        if (!retryable(first, job)) break;
        Object.assign(job, { ctl: new AbortController(), got: 0, last: 0, stalled: false });
        this.onChange();
      }
      try { await this.fetchOne(file, info, job, f); return; } catch (e) {
        if (!first) { first = e; continue; }
        if (e && e.message === 'no_proxy') break; // 没有设了代理的号：报第一次的原因
        throw e;
      }
    }
    throw first;
  }

  async fetchOne(file, [, size, sha], job, fetcher = this.fetch) {
    fs.mkdirSync(this.userDir, { recursive: true });
    const part = path.join(this.userDir, `${file}.part`);
    let timer = null;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => { job.stalled = true; job.ctl.abort(); }, this.stallMs); };
    kick();
    let res;
    try { res = await fetcher(urlOf(file), { signal: job.ctl.signal, redirect: 'follow', cache: 'no-store' }); } catch (e) { clearTimeout(timer); throw e; }
    if (!res || !res.ok || !res.body) { clearTimeout(timer); throw Object.assign(new Error(`HTTP ${res && res.status}`), { http: res && res.status }); }
    const hash = crypto.createHash('sha256');
    const out = fs.openSync(part, 'w');
    let open = true;
    let kept = false;
    try {
      const reader = res.body.getReader();
      for (;;) {
        kick();
        const { done, value } = await reader.read();
        if (job.ctl.signal.aborted) throw new Error('aborted');
        if (done) break;
        job.got += value.length;
        if (job.got > size) throw new Error('too_big');
        hash.update(value);
        fs.writeSync(out, value);
        // 进度每涨 5% 告诉界面一次
        const pct = Math.floor((100 * job.got) / size);
        if (pct >= job.last + 5) { job.last = pct; this.onChange(); }
      }
      fs.closeSync(out);
      open = false;
      if (job.got !== size || hash.digest('hex') !== sha) throw new Error('bad_hash');
      fs.renameSync(part, path.join(this.userDir, file));
      kept = true;
    } finally {
      clearTimeout(timer);
      // 没下完、对不上、被删掉、卡住：不留半个文件
      if (open) { try { fs.closeSync(out); } catch {} }
      if (!kept) { try { fs.unlinkSync(part); } catch {} }
    }
  }

  // 转文字的线程用的是哪一份：先找 userDir，再找内置的（和 local-asr-worker.js 的 find 一样）
  where(file) {
    for (const d of [this.userDir, this.builtinDir]) {
      if (!d) continue;
      const f = path.join(d, file);
      if (fs.existsSync(f)) return f;
    }
    return '';
  }

  // 自检：这个文件（线程会用的那一份）对不对。-> 'ok' | 'bad'（大小或 sha256 对不上、读不出） | 'missing'
  async verify(file) {
    const info = fileInfo(file);
    const f = this.where(file);
    if (!info || !f) return 'missing';
    try {
      if (fs.statSync(f).size !== info[1]) return 'bad';
      const hash = crypto.createHash('sha256');
      await new Promise((ok, no) => fs.createReadStream(f).on('data', (c) => hash.update(c)).on('end', ok).on('error', no));
      return hash.digest('hex') === info[2] ? 'ok' : 'bad';
    } catch { return 'bad'; }
  }

  // 上次退出时没下完留下的 .part（正在下的不动）
  clean() {
    let names = [];
    try { names = fs.readdirSync(this.userDir); } catch { return 0; }
    let n = 0;
    for (const f of names) {
      if (!f.endsWith('.part') || this.jobs.has(f.slice(0, -5))) continue;
      try { fs.unlinkSync(path.join(this.userDir, f)); n += 1; } catch {}
    }
    return n;
  }

  // 删掉下载过的（只删 userDir 里的，内置的在安装文件夹里不动）
  remove(file) {
    if (!infoOf(file)) return false;
    const j = this.jobs.get(file);
    if (j) { j.ctl.abort(); return true; }
    try { fs.unlinkSync(path.join(this.userDir, file)); } catch { return false; }
    this.onChange();
    return true;
  }
}

const rank = (file) => { const i = COMMON.indexOf(file); return i < 0 ? 99 : i; };

// 换一条路再下有没有用：网络不通、卡住才换；用户取消、文件不对、磁盘满、网站回了错误码都不换
function retryable(e, job) {
  if (job.ctl.signal.aborted && !job.stalled) return false;
  if (job.stalled) return true;
  return !(e && (e.http || e.code === 'ENOSPC' || e.message === 'bad_hash' || e.message === 'too_big'));
}

function downloadText(e) {
  if (e && e.code === 'ENOSPC') return '磁盘空间不足';
  if (e && (e.message === 'bad_hash' || e.message === 'too_big')) return '下载的文件不完整，请重试';
  if (e && e.http) return '下载失败，请重试';
  return '网络不通，请检查网络后重试';
}

module.exports = { AsrPacks, STALL_MS, CORE, fileInfo, PACKS, NAMES, COMMON, BUILTIN, BASE, COMMIT, packOf, packName, nameOf, langsOf, mb };
