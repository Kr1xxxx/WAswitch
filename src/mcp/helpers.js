// 翻译用的语言名、客户当地时间：不碰聊天、不碰页面，方便单独测试。
const { fromText } = require('../customer-time');

// 软件里的语言名（translate.js 的 LANGS）和 AI 常用的写法
const LANG_ALIASES = {
  英语: ['en', 'en-us', 'en-gb', 'english'],
  西班牙语: ['es', 'spanish', 'español', 'espanol'],
  葡萄牙语: ['pt', 'pt-br', 'pt-pt', 'portuguese', 'português', 'portugues'],
  法语: ['fr', 'french', 'français', 'francais'],
  德语: ['de', 'german', 'deutsch'],
  意大利语: ['it', 'italian', 'italiano'],
  俄语: ['ru', 'russian'],
  阿拉伯语: ['ar', 'arabic'],
  土耳其语: ['tr', 'turkish'],
  印地语: ['hi', 'hindi'],
  印尼语: ['id', 'indonesian'],
  马来语: ['ms', 'malay'],
  泰语: ['th', 'thai'],
  越南语: ['vi', 'vietnamese'],
  菲律宾语: ['fil', 'tl', 'filipino', 'tagalog'],
  日语: ['ja', 'japanese'],
  韩语: ['ko', 'korean'],
  中文: ['zh', 'zh-cn', 'zh-hans', 'chinese', '汉语', '简体中文'],
};
const LANG_NAMES = Object.keys(LANG_ALIASES);
function normLang(v) {
  const s = String(v || '').trim().toLowerCase().replace(/_/g, '-');
  if (!s) return '';
  for (const [name, list] of Object.entries(LANG_ALIASES)) if (s === name || list.includes(s)) return name;
  return null;
}

// 没指定翻译模式时用的：忠实翻译，和“标准”模式一样
const PLAIN_MODE = { name: '标准', direction: 'out', prompt: '把用户的文字忠实地翻译成{目标语言}。保留数字、链接、表情和换行，不增不减内容。', temperature: 0.3 };

// 号码 → 数字。+ 或 00 开头按国际号码；纯数字（WhatsApp 里常见的 4915112345678）也当带国家码；单个 0 开头是本地写法，认不出国家
function phoneDigits(raw) {
  const s = String(raw || '').normalize('NFKC').trim();
  const intl = fromText(s);
  if (intl) return intl;
  const d = s.replace(/[\s\-().]/g, '');
  return /^[1-9]\d{6,14}$/.test(d) ? d : '';
}

const pad = (n) => String(n).padStart(2, '0');
// 某个时区现在的日期时间、星期、和 UTC 差几小时
function localNow(tz, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, minute);
  const diff = Math.round((asUtc - Math.floor(now.getTime() / 60000) * 60000) / 60000); // 分钟
  const sign = diff < 0 ? '-' : '+';
  const a = Math.abs(diff);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${pad(hour)}:${pad(minute)}`,
    weekday: parts.weekday,
    hour,
    utcOffset: `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`,
  };
}
// 现在适不适合联系：工作时间、早晚、夜里；周六周日算周末
function daypart(hour) {
  if (hour >= 22 || hour < 7) return 'night';
  if (hour < 9) return 'morning';
  if (hour < 18) return 'working_hours';
  return 'evening';
}

const MAX_FOLLOW_UP_MS = 5 * 366 * 24 * 3600 * 1000; // 跟进时间最多设到 5 年后
// 跟进时间：ISO 8601，例如 2026-11-03T10:00:00+01:00；不带时区的按这台电脑的时区。空字符串 = 清除
// kept：现在记着的时间。原样交回来的不算新填的，过去了也行
function parseFollowUp(v, now, kept = 0) {
  if (v === '') return { at: 0 };
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(s)) return { error: 'followUpAt 要用 ISO 8601 格式，例如 2026-11-03T10:00:00+01:00；清除跟进时间传空字符串' };
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00` : s.replace(' ', 'T'));
  if (!Number.isFinite(at)) return { error: 'followUpAt 不是有效的时间' };
  const today = new Date(now).setHours(0, 0, 0, 0);
  if (at < today && !(Math.abs(at - kept) < 60000)) { const d = new Date(now); return { error: `${s} 已经过去了，今天是 ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }; }
  if (at > now + MAX_FOLLOW_UP_MS) return { error: '跟进时间不能超过 5 年后' };
  return { at };
}

const cleanTag = (t, n = 20) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

module.exports = { normLang, phoneDigits, localNow, daypart, LANG_NAMES, PLAIN_MODE, parseFollowUp, cleanTag };
