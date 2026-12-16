// 出错、没正常退出、更新没装上、页面崩溃或卡住、主进程卡住、后台要的时候，把软件自己的运行日志（src/log.js 写的）
// 尾部传到后台（POST /api/device/logs）。日志本来就不记聊天内容；上传前在本机再遮一遍号码、邮箱、密钥（scrub）。
//
// 这个文件不引用 Electron：主进程和看门进程（src/log-watchdog.js，utilityProcess）都用它。
// 时钟、文件、发送都从外面传进来，自检（scripts/check-log-upload.js）用假的。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic, readJsonRetry } = require('./atomic');

const REASONS = ['unclean_exit', 'crashed', 'update_failed', 'page_crashed', 'page_hung', 'page_blind', 'main_stuck', 'requested'];
const PAGE_REASONS = ['page_crashed', 'page_hung', 'page_blind'];
const ENDPOINT = '/api/device/logs';
const MAX_BODY_BYTES = 256 * 1024; // 后台收的整个请求体上限
const TEXT_BUDGET = 200 * 1024; // 日志正文（JSON 编码后的字节）最多这么多，给头和 meta 留足余量
const READ_TAIL_BYTES = 512 * 1024; // 每个日志文件最多读末尾这么多（文件可能很大）
const LINE_MAX = 500;
const AUTO_PER_DAY = 6; // 自动上传每个本地日最多几份（requested 不算）
const REQUESTED_GAP_MS = 10 * 60 * 1000;
const PAGE_GAP_MS = 60 * 60 * 1000; // 同一个号的页面问题每小时最多一份
const MAX_VERSIONS = 20;
const STATE_FILE = 'log-upload.json';
const MARKER_FILE = 'run.json';
const HIDDEN = '[已隐藏]';

// ---------- 脱敏 ----------
// 每条规则都只看一行（先截到 500 字），量词有上限或只在固定前缀处开始，整体是线性的。
const RE_WIN_USER = /([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))[^\\/\r\n"'<>|:*?]+/gi;
const RE_MAC_USER = /(\/Users\/)[^/\r\n"'<>|:*?]+/g;
const RE_LINUX_USER = /(\/home\/)[^/\r\n"'<>|:*?]+/g;
const HOST = String.raw`((?:\d{1,3}\.){3}\d{1,3}|(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63})`;
const PORT = String.raw`(?:6553[0-5]|655[0-2]\d|65[0-4]\d\d|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3})`;
// 账号密码一直遮到主机名前最后一个 @（密码里也可能有 @）。密码里还可能有 /：账号后面有冒号时，冒号后面的 / 也算密码。
// 但「主机:端口/路径里的 @」（http://localhost:3000/@vite/client）不是密码：冒号后面是端口加 / 时，
// 只有 @ 后面像真的主机（IPv4 或带点的域名，后面是 : / ? # 空白或行尾）才当密码遮
const RE_URL_CRED = new RegExp(String.raw`\b([a-z][a-z0-9+.-]{0,15}:\/\/)(?:[^\s/?#]{1,256}@(?=[A-Za-z0-9[])|[^\s/?#:@]{1,128}:(?:(?!${PORT}\/)[^\s?#]{1,256}@(?=[A-Za-z0-9[])|[^\s?#]{1,256}@(?=${HOST}(?:[:/?#\s"']|$))))`, 'gi');
// 代理的另两种写法：主机:端口:账号:密码、账号:密码:主机:端口
// 没写 scheme:// 的账号:密码@主机。密码里有 / 时：不能以 / 开头（不碰 https://、C:/），
// @ 后面要是 IPv4 或「带点的域名:端口」（x:y/z@sentry.io 这类和以前一样只遮邮箱那段）
const RE_BARE_CRED = new RegExp(String.raw`(^|[\s"'=(,])[^\s:@/"'=(,]{1,128}:(?:[^\s/"']{1,128}@(?=[A-Za-z0-9[])|[^\s/"'][^\s"']{0,255}@(?=(?:\d{1,3}\.){3}\d{1,3}|(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}:\d))`, 'g');
const RE_PROXY_HOST_FIRST = new RegExp(String.raw`(?<![\w.-])${HOST}:(\d{2,5}):[^\s:@"']{1,128}:[^\s@"']{1,128}`, 'g');
const RE_PROXY_USER_FIRST = new RegExp(String.raw`(?<![\w.-])[^\s:@/"'=]{1,128}:[^\s@/"']{1,128}:${HOST}:(\d{2,5})\b`, 'g');
// 先看有没有「:主机:端口」再跑上一条：它在没有空格的长行（整行中文）上每个位置都要往后看 128 个字，很慢
const RE_HAS_HOST_PORT = new RegExp(String.raw`:${HOST}:\d`);
// 带分隔的号码：+ 或数字开头，数字中间夹空格、点、横线、括号；整体至少 7 位数字（是不是号码见 phoneLike）
const RE_PHONE = /(?<![\w.:/#+-])\+?\(?\d[\d ().-]{5,30}\d(?![\w:]|\.\d)/g;
const RE_URL_QUERY = /\b([a-z][a-z0-9+.-]{0,15}:\/\/[^\s?#"'<>]*)\?[^\s#"'<>]*/gi;
const RE_EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63})\b/g;
const RE_TOKEN = /[A-Za-z0-9+/_=-]{24,}/g;
const RE_DIGITS = /\d{7,}/g;
// 不当号码遮的数：退出码、错误码（exitCode=-1073741819、code: 3221225477、signal=0xC0000005、意外退出（3221225477））
// 和 3 到 5 段的版本号（152.0.7977.169、1.0.46）。十进制最多 10 位、十六进制最多 8 位、版本每段最多 5 位；
// 后面紧跟字母数字、点、横线或「空格/括号 + 数字」的不算（status=1-415-555-0134 是号码）。
// 和号码挨着的见 swapKept。前面是 + 或 +国家码 的版本号是号码（+44.20.7946.0958、+44 20.7946.0958）
const RE_KEEP_CODE = /(?<![A-Za-z0-9_])(?:exitcode[=:] ?|exit_code=|exit code |code[=:] ?|code |status=|signal=|errno[=:] ?)-?(?:0x[0-9a-f]{1,8}|\d{1,10})(?![\w.-]|[ (]\d)/gi;
const RE_KEEP_EXIT_CN = /退出了?（-?\d{1,10}(?=）)/g;
const RE_KEEP_VERSION = /(?<![\w.+])(?<!\+[\d ()-]{1,8})\d{1,5}(?:\.\d{1,5}){2,4}(?!\w|\.\d)/g;
const RE_KEPT = /\u0000([\uE000-\uF8FF])\u0000/g;

// 24 位以上的串：像令牌、密钥（字母和数字混着，或没有斜杠且大小写混着）才遮；
// ERR_TUNNEL_CONNECTION_FAILED、/Applications/WAswitch/Contents 这类留着，排查要看
function tokenLike(s) {
  const digit = /\d/.test(s);
  const letter = /[A-Za-z]/.test(s);
  if (digit && letter) return true;
  return !s.includes('/') && /[a-z]/.test(s) && /[A-Z]/.test(s);
}

// 时间（2026-12-16）、版本（152.0.7977.169）、地址（10.0.0.2）不是号码
function phoneLike(m) {
  const digits = m.replace(/\D/g, '').length;
  if (digits < 7 || digits > 20) return false;
  if (m[0] === '+' || m.includes('(')) return true;
  if (m.includes('.')) return false;
  if (/^\d{4}-\d{1,2}-\d{1,2}(?!\d)/.test(m)) return false;
  return /[ -]/.test(m);
}

const PHONE_MASK = (m) => (phoneLike(m) ? `${m[0] === '+' ? '+' : ''}***${m.replace(/\D/g, '').slice(-4)}` : m);
// 第一段以外有一段只有 1 位（1.0.47、152.0.7977.169、22.04.3）；1.415.555.0134 这种只有国家码是 1 位的不算
const ONE_DIGIT_GROUP = /\.\d(?:\.|$)/;

// 找出要留的退出码和版本号，换成记号（kept 收原文）。先在原样的行上找号码（RE_PHONE + phoneLike 会遮的段）：
// 挨着或碰到号码的退出码不留；号码段里的版本号只有在这段的数字全是版本号、而且每个版本号第一段以外都有一段只有 1 位时才留
// （「1.0.47 (152.0.7977.169)」留，「+49 (0)30 1234.56.78」「(030.1234.5678)」「(1.415.555.0134)」照样遮）
function swapKept(s, kept) {
  const phones = [];
  for (const m of s.matchAll(RE_PHONE)) if (phoneLike(m[0])) phones.push([m.index, m.index + m[0].length]);
  const cands = [];
  for (const re of [RE_KEEP_CODE, RE_KEEP_EXIT_CN]) for (const m of s.matchAll(re)) cands.push({ a: m.index, b: m.index + m[0].length, v: false });
  for (const m of s.matchAll(RE_KEEP_VERSION)) cands.push({ a: m.index, b: m.index + m[0].length, v: true, one: ONE_DIGIT_GROUP.test(m[0]) });
  // 每段号码：段里的数字是不是全在「第一段以外有 1 位段的版本号」里
  const covered = new Uint8Array(s.length);
  for (const c of cands) if (c.v && c.one) covered.fill(1, c.a, c.b);
  const explained = phones.map(([a, b]) => {
    for (let i = a; i < b; i++) if (!covered[i] && s[i] >= '0' && s[i] <= '9') return false;
    return true;
  });
  let p = 0;
  const ok = cands.sort((x, y) => x.a - y.a || y.b - x.b).filter((c) => {
    while (p < phones.length && phones[p][1] < c.a) p++; // phones 按位置排好，c.a 只增不减
    for (let j = p; j < phones.length && phones[j][0] <= c.b; j++) {
      if (!c.v || !c.one || !explained[j]) return false;
    }
    return true;
  });
  let out = '';
  let at = 0;
  for (const c of ok) {
    if (c.a < at || kept.length >= 0x1900) continue; // 重叠的只留前一个
    out += `${s.slice(at, c.a)}\u0000${String.fromCharCode(0xE000 + kept.push(s.slice(c.a, c.b)) - 1)}\u0000`;
    at = c.b;
  }
  return out + s.slice(at);
}

function scrubLine(line) {
  let s = line.length > LINE_MAX ? line.slice(0, LINE_MAX) : line;
  // 下面留数用 \u0000 做记号：原文里的 \u0000 先换掉，伪造的记号就换不回别的东西
  if (s.includes('\u0000')) s = s.replace(/\u0000/g, '\uFFFD');
  s = s.replace(RE_WIN_USER, '$1***').replace(RE_MAC_USER, '$1***').replace(RE_LINUX_USER, '$1***');
  s = s.replace(RE_URL_CRED, `$1${HIDDEN}@`);
  s = s.replace(RE_PROXY_HOST_FIRST, `$1:$2:${HIDDEN}`);
  if (RE_HAS_HOST_PORT.test(s)) s = s.replace(RE_PROXY_USER_FIRST, `${HIDDEN}:$1:$2`);
  s = s.replace(RE_BARE_CRED, `$1${HIDDEN}@`);
  s = s.replace(RE_URL_QUERY, '$1');
  s = s.replace(RE_EMAIL, '***@$1');
  s = s.replace(RE_TOKEN, (m) => (tokenLike(m) ? HIDDEN : m));
  // 留着的数先换成不含数字的记号，遮完号码再换回来
  const kept = [];
  s = swapKept(s, kept);
  s = s.replace(RE_PHONE, PHONE_MASK);
  s = s.replace(RE_DIGITS, (m) => `***${m.slice(-4)}`);
  if (kept.length) s = s.replace(RE_KEPT, (m, c) => kept[c.charCodeAt(0) - 0xE000] ?? m);
  return s.length > LINE_MAX ? s.slice(0, LINE_MAX) : s;
}

function scrub(text) {
  return String(text || '').split(/\r?\n/).map(scrubLine).join('\n');
}

// ---------- 收集 ----------
// src/log.js 按 UTC 日期起文件名
const logName = (ms) => `waswitch-${new Date(ms).toISOString().slice(0, 10)}.log`;

// 文件末尾最多 max 字节；从中间开始读时丢掉第一行（可能是半行，或切开的多字节字）
function readTail(file, max, fsi = fs) {
  let fd;
  try {
    fd = fsi.openSync(file, 'r');
    const size = fsi.fstatSync(fd).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fsi.readSync(fd, buf, got, len - got, size - len + got);
      if (!n) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString('utf8');
    if (size > len) {
      const nl = text.indexOf('\n');
      text = nl < 0 ? '' : text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fsi.closeSync(fd); } catch {}
  }
}

const jsonBytes = (s) => Buffer.byteLength(JSON.stringify(s)) - 2; // 放进 JSON 后占多少字节（不算两边引号）

// 从后往前留行，直到 JSON 编码后的字节数到 budget
function keepEnd(text, budget) {
  const lines = text.split('\n');
  const out = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = jsonBytes(lines[i]) + 2; // 换行 \n 在 JSON 里是两个字节
    if (used + cost > budget) break;
    out.push(lines[i]);
    used += cost;
  }
  return out.reverse().join('\n');
}

function tzOffset(ms) {
  const m = -new Date(ms).getTimezoneOffset();
  const sign = m >= 0 ? '+' : '-';
  const a = Math.abs(m);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

function localTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// meta: { app_version, platform, arch, uptime_s, mem_mb }
function header(reason, meta, now) {
  return [
    `WAswitch ${meta.app_version || ''} ${meta.platform || ''} ${meta.arch || ''}`.trim(),
    `原因 ${reason}`,
    `运行 ${meta.uptime_s || 0} 秒，内存 ${meta.mem_mb || 0} MB`,
    `本机时间 ${localTime(now)} ${tzOffset(now)}`,
    '----',
  ].join('\n');
}

// 昨天和今天的日志（先旧后新），脱敏，留最后的部分，前面加一小段头
function collect({ dir, now, reason, meta = {}, fsi = fs, budget = TEXT_BUDGET }) {
  const parts = [];
  for (const ms of [now - 24 * 3600 * 1000, now]) {
    const t = readTail(path.join(dir, logName(ms)), READ_TAIL_BYTES, fsi);
    if (t) parts.push(t.replace(/\n$/, ''));
  }
  const head = header(reason, meta, now);
  // 先按 2 倍预算留尾部再脱敏，不在一大段日志上跑正则
  const body = keepEnd(scrub(keepEnd(parts.join('\n'), budget * 2)), budget - jsonBytes(head) - 2);
  return `${head}\n${body}`;
}

const PLATFORMS = { win32: 'win', darwin: 'mac', linux: 'linux' };
function buildBody(reason, meta, text) {
  const body = {
    v: 1,
    reason,
    meta: {
      app_version: String(meta.app_version || ''),
      platform: PLATFORMS[meta.platform] || '',
      uptime_s: Math.max(0, Math.round(Number(meta.uptime_s) || 0)),
      mem_mb: Math.max(0, Math.round(Number(meta.mem_mb) || 0)),
    },
    text,
  };
  // 兜底：头太长等意外情况下还超，就从前面再砍
  while (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES && body.text.length) {
    body.text = body.text.slice(Math.ceil(body.text.length / 10));
  }
  return body;
}

// ---------- 限流（userData/log-upload.json） ----------
function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function cleanState(s) {
  const o = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  const pages = {};
  if (o.pages && typeof o.pages === 'object') {
    for (const [k, v] of Object.entries(o.pages)) if (Number.isFinite(v)) pages[k] = v;
  }
  return {
    day: typeof o.day === 'string' ? o.day : '',
    count: Number.isInteger(o.count) && o.count >= 0 ? o.count : 0,
    blockedDay: typeof o.blockedDay === 'string' ? o.blockedDay : '',
    lastRequestedAt: Number.isFinite(o.lastRequestedAt) ? o.lastRequestedAt : 0,
    versions: Array.isArray(o.versions) ? o.versions.filter((v) => typeof v === 'string').slice(-MAX_VERSIONS) : [],
    pages,
  };
}

// 每次都重新读文件（主进程和看门进程都会写），读不出来时用内存里的那份
class Limiter {
  constructor({ file, now = Date.now }) {
    this.file = file;
    this.now = now;
    this.mem = cleanState(null);
  }
  load() {
    const got = readJsonRetry(this.file);
    if (got.value !== undefined) this.mem = cleanState(got.value);
    else if (got.missing) this.mem = cleanState(this.mem);
    return this.mem;
  }
  save(s) {
    this.mem = s;
    try { writeJsonAtomic(this.file, s); } catch { /* 写不进去：这次运行用内存里的 */ }
  }
  // 能不能传这一份；能就马上记下（发之前记，发失败也算，免得反复试）。key：页面问题是账号编号，update_failed 是版本号
  take(reason, key = '') {
    const t = this.now();
    const s = this.load();
    const day = localDay(t);
    if (s.day !== day) { s.day = day; s.count = 0; }
    if (s.blockedDay === day) return false;
    if (reason === 'requested') {
      if (t - s.lastRequestedAt < REQUESTED_GAP_MS && t >= s.lastRequestedAt) return false;
      s.lastRequestedAt = t;
      this.save(s);
      return true;
    }
    if (s.count >= AUTO_PER_DAY) return false;
    if (reason === 'update_failed') {
      const v = String(key || '');
      if (s.versions.includes(v)) return false;
      s.versions = [...s.versions, v].slice(-MAX_VERSIONS);
    }
    if (PAGE_REASONS.includes(reason)) {
      const k = String(key || '');
      for (const [id, at] of Object.entries(s.pages)) if (t - at >= PAGE_GAP_MS || at > t) delete s.pages[id];
      if (k in s.pages) return false;
      s.pages[k] = t;
    }
    s.count += 1;
    this.save(s);
    return true;
  }
  // 后台回 429：今天不再传
  block() {
    const s = this.load();
    s.blockedDay = localDay(this.now());
    this.save(s);
  }
}

// ---------- 运行记号（userData/run.json） ----------
// 启动时写，正常退出时删。启动时发现上次的还在 = 上次没正常退出。
// crashTimes：这次启动参数 --crash-history 里的出错时间；有比上次启动晚的 = 上次是出错后自动重启的。
// 上次是去装更新（记号里有 installing = 新版本号，退出时没删）：这次的版本还不是那个 = 更新没装上（update_failed）；
// 已经是那个版本 = 装好了，什么都不传
function startRun({ file, pid, version, now, crashTimes = [] }) {
  const got = readJsonRetry(file);
  const prev = got.missing ? null : (got.value && typeof got.value === 'object' ? got.value : {});
  markRun({ file, pid, version, now });
  if (!prev) return null;
  if (typeof prev.installing === 'string' && prev.installing) {
    if (prev.installing === version) return null;
    return { reason: 'update_failed', key: `${prev.installing}:install`, prev };
  }
  const since = Number(prev.started_at) || 0;
  const crashed = crashTimes.some((t) => Number.isFinite(t) && t >= since);
  return { reason: crashed ? 'crashed' : 'unclean_exit', prev };
}

// 写（或补写）这次运行的记号。写不进去：下次就当正常退出
// installing：要去装的新版本号（安装前写上，退出时留着这个记号）
function markRun({ file, pid, version, now, installing = '' }) {
  try { writeJsonAtomic(file, { pid, version, started_at: now, ...(installing ? { installing } : {}) }); return true; } catch { return false; }
}

function endRun(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* 删不掉：下次多传一份，不要紧 */ }
}

// ---------- 主进程卡住的判断（看门进程用，纯计时） ----------
// beat() 收到心跳；suspend()/resume() 系统睡眠；tick() 每 tickMs 调一次，返回 true 就该传一份。
// 一次卡住只传一次，心跳回来后才可能再传。看门进程自己被冻住（系统睡眠时主进程来不及转告）醒来后，
// 两次 tick 隔得远（> jumpMs）：当作刚醒，重新给 3 分钟
function createStuckWatch({ now = Date.now, timeoutMs = 3 * 60 * 1000, jumpMs = 60 * 1000 } = {}) {
  let last = now();
  let lastTick = now();
  let suspended = false;
  let fired = false;
  return {
    beat() { last = now(); fired = false; suspended = false; },
    suspend() { suspended = true; },
    resume() { suspended = false; last = now(); lastTick = now(); },
    tick() {
      const t = now();
      if (t - lastTick > jumpMs || t < lastTick) { last = t; suspended = false; }
      lastTick = t;
      if (suspended || fired) return false;
      if (t - last >= timeoutMs) { fired = true; return true; }
      return false;
    },
  };
}

// updater 的 onFail({ version, kind })：只有下载卡住、安装没启动或没装成才传，检查失败（没网、后台出错，很常见）不传。
// 限流按「版本:种类」算，一次检查失败不会占掉真正安装失败的那一份
function updateFailKey({ version, kind } = {}, current = '') {
  if (kind !== 'install' && kind !== 'download') return '';
  return `${version || current}:${kind}`;
}

// ---------- 主进程用的上传 ----------
const HELD = ['unclean_exit', 'crashed', 'update_failed'];
const TIMED_OUT = Symbol('timed out');
// send(body) -> Promise<{ status, data }>（主进程用 team.post，401/403 交给 handleAuthFailure）
// canSend() 登录了团队、有令牌；meta() 当前的版本、系统、运行时长、内存
const SEND_TIMEOUT_MS = 60 * 1000; // 请求一直不结束（网络进程重开后可能连取消都不回）：最多等这么久，算没传上
function createUploader({ dir, stateFile, now = Date.now, send, canSend, meta, log = () => {}, timers = { setTimeout, clearTimeout }, sendTimeoutMs = SEND_TIMEOUT_MS }) {
  const limiter = new Limiter({ file: stateFile, now });
  let pending = null; // { reason, key }：unclean_exit / crashed / 装更新后没装上，等这次运行同步成功后传
  let busy = false;
  let wantAfter = false; // 正在传别的时后台要日志：传完马上补一份 requested（后台的记号已经用掉，不能等下次同步）
  let unsupported = false; // 后台还没有这个接口（404/405）：这次运行不再试

  // 后台的回答：429 今天不再传，404/405 这次运行不再试（超时以后才到的回答也算）
  function onStatus(status) {
    if (status === 429) limiter.block();
    if (status === 404 || status === 405) unsupported = true;
  }

  async function send1(reason) {
    try {
      const m = meta();
      const body = buildBody(reason, m, collect({ dir, now: now(), reason, meta: m }));
      let r;
      let timer = null;
      let sending = null;
      const late = new Promise((resolve) => {
        timer = timers.setTimeout(() => resolve(TIMED_OUT), sendTimeoutMs);
        if (timer && timer.unref) timer.unref();
      });
      try {
        sending = send(body);
        r = await Promise.race([sending, late]);
      } catch (e) {
        log(`运行日志没传上（${reason}）：${e && e.message ? e.message : e}`);
        return { failed: true };
      } finally {
        timers.clearTimeout(timer);
      }
      if (r === TIMED_OUT) {
        log(`运行日志没传上（${reason}，超时）`);
        Promise.resolve(sending).then((x) => onStatus(x && x.status), () => {});
        return { failed: true, timeout: true };
      }
      const status = r && r.status;
      if (status === 200 && r.data && r.data.ok === true) { log(`运行日志已传到后台（${reason}）`); return { ok: true }; }
      onStatus(status);
      if (status !== 404 && status !== 405) log(`运行日志没传上（${reason}，${status}）`);
      return { failed: true, status };
    } catch (e) {
      log(`运行日志没传上（${reason}）：${e && e.message ? e.message : e}`);
      return { failed: true };
    }
  }

  // 同步判断能不能开始；开始了就 busy，直到这份传完。taken：限流已经记过（超时后重试记着的那份）
  function upload(reason, key = '', taken = false) {
    if (!REASONS.includes(reason) || unsupported) return Promise.resolve({ skipped: true });
    if (busy) {
      if (reason === 'requested') wantAfter = true;
      return Promise.resolve({ skipped: true, busy: true });
    }
    if (!canSend()) return Promise.resolve({ skipped: true });
    // 重试那份不再占一份，但后台回过 429 的那天也不传
    if (taken ? limiter.load().blockedDay === localDay(now()) : !limiter.take(reason, key)) return Promise.resolve({ limited: true });
    busy = true;
    return send1(reason).then((res) => {
      // 超时：记着的那几种（没正常退出、出错重启、更新没装上）留到下次同步成功再传一次，别的丢掉；重试的那次再超时就不再留
      if (res.timeout && HELD.includes(reason) && !taken && !pending) pending = { reason, key, taken: true };
      return res;
    }).finally(() => {
      busy = false;
      if (wantAfter) {
        wantAfter = false;
        upload('requested').catch(() => {});
      }
    });
  }

  return {
    limiter,
    trigger: (reason, key = '') => upload(reason, key),
    remember(reason, key = '') { if (HELD.includes(reason)) pending = { reason, key }; },
    pending: () => (pending ? pending.reason : ''),
    // 每次同步成功都调。记着的那份真开始传了才不再留（正在传别的、还没登录时留到下次同步）；只传一次，成没成都一样
    onSyncOk() {
      if (!pending || busy || unsupported || !canSend()) return null;
      const p = pending;
      pending = null;
      return upload(p.reason, p.key, !!p.taken);
    },
  };
}

module.exports = {
  REASONS, PAGE_REASONS, ENDPOINT, SEND_TIMEOUT_MS, MAX_BODY_BYTES, TEXT_BUDGET, LINE_MAX, AUTO_PER_DAY, REQUESTED_GAP_MS, PAGE_GAP_MS,
  STATE_FILE, MARKER_FILE, HIDDEN,
  scrub, scrubLine, readTail, keepEnd, collect, buildBody, logName, localDay, tzOffset,
  Limiter, startRun, markRun, endRun, createStuckWatch, createUploader, updateFailKey,
};
