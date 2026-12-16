// 纯本地确定性数字核对（零外部依赖、零 AI 费用）：
// 比对原文与译文中的数量、金额与美睫/假发行业规格（0.07mm、12mm、3D/10D、D curl、C/CC/D 卷度、8-15mm、#613 色号等）；30 percent、百分之30 都算 30%。
// 严格跳过时间、日期、URL、邮箱、7-15 位手机号、>=8 位纯数字订单号与单个「1」；16-inch、2-day 这类「数字-单词」照常比对。
// 订单 #2085、#1 / No.3 / 第3款 / 2号序号与字母数字混排编号（PO-4471、ORD20261214）里的数字不报，只当软数字：两边的编号先互相抵消，剩下的只抵消另一边同值的无单位数字。
// 按源/目标语言区解析小数点与千分位；遇歧义（如西语 1,500）两种解释均算一致（宁漏报不误报）。
// 主进程通过 require('./number-check') 加载，渲染层通过 <script> 挂在 window.NumberCheck。
(function (root) {
  'use strict';

  const PREFIX = '数字和原文不一样：';
  const MAX_LEN = 8000;
  const MAX_SHOW = 4;
  const KUHN_CAP = 64;

  const EURO_COMMA_LANGS = new Set([
    'de', 'es', 'fr', 'pt', 'it', 'tr', 'ru',
    '德语', '西班牙语', '法语', '葡萄牙语', '意大利语', '土耳其语', '俄语',
  ]);
  const SPACE_THOUSANDS_LANGS = new Set(['fr', 'ru', '法语', '俄语']);
  const DOT_DECIMAL_LANGS = new Set([
    'en', 'zh', 'ja', 'ko',
    '英语', '中文', '日语', '韩语',
  ]);
  const SPEC_UNITS = new Set(['mm', 'cm', 'inch', 'd', '%', 'g', 'kg', 'oz', 'ml']);
  // 具体币种 + 两个「说不准是哪国」的写法：dollar（$、dollars）与 yuan（单独的「元」「块」）
  const CURRENCY_UNITS = new Set(['usd', 'eur', 'gbp', 'cny', 'twd', 'hkd', 'aud', 'cad', 'sgd', 'brl', 'mxn', 'dollar', 'yuan']);
  // dollar 可能是美元、台币、港币、澳元、加元、新币、墨西哥比索；yuan（元/块）可能是人民币、台币、港元、澳元、加元、新币，也是 dollar 的常见译法
  const CURRENCY_LOOSE = new Map([
    ['dollar', new Set(['usd', 'twd', 'hkd', 'aud', 'cad', 'sgd', 'mxn', 'yuan'])],
    ['yuan', new Set(['cny', 'twd', 'hkd', 'aud', 'cad', 'sgd', 'dollar'])],
  ]);
  function currenciesCompatible(a, b) {
    if (a === b) return true;
    const la = CURRENCY_LOOSE.get(a);
    if (la && la.has(b)) return true;
    const lb = CURRENCY_LOOSE.get(b);
    return !!(lb && lb.has(a));
  }
  // 与某个货币兼容的全部货币单位（含裸数字 ''），供软数字抵消取桶
  const CURRENCY_PEERS = new Map([...CURRENCY_UNITS].map((c) => [c, [c, ''].concat([...CURRENCY_UNITS].filter((o) => o !== c && currenciesCompatible(c, o)))]));

  function getDetector() {
    if (typeof require === 'function' && typeof module !== 'undefined' && module.exports) {
      try { return require('./langdetect').detectLang; } catch { return null; }
    }
    if (root && root.LangDetect && typeof root.LangDetect.detectLang === 'function') {
      return root.LangDetect.detectLang;
    }
    return null;
  }

  function normLang(lang) {
    const raw = String(lang || '').trim();
    if (!raw) return '';
    if (EURO_COMMA_LANGS.has(raw) || DOT_DECIMAL_LANGS.has(raw)) return raw;
    return raw.toLowerCase().split(/[-_]/)[0];
  }

  function resolveLocale(lang, text) {
    let code = normLang(lang);
    if (!code) {
      const detect = getDetector();
      if (detect) code = normLang(detect(text));
    }
    if (!code) return { mode: 'unknown', spaceThousands: false };
    if (EURO_COMMA_LANGS.has(code)) {
      return { mode: 'euro', spaceThousands: SPACE_THOUSANDS_LANGS.has(code) };
    }
    if (DOT_DECIMAL_LANGS.has(code)) {
      return { mode: 'dot', spaceThousands: false };
    }
    return { mode: 'unknown', spaceThousands: false };
  }

  // 全角数字与部分符号归一化（不转换中文逗号「，」，避免把「500，100」粘成千分位）
  function normalizeChars(input) {
    const s = String(input || '').slice(0, MAX_LEN);
    if (!/[^\x00-\x7f]/.test(s)) return s;
    return s
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[％]/g, '%')
      .replace(/[＄]/g, '$')
      .replace(/[×✕✖]/g, 'x')
      .replace(/[″”＂]/g, '"')
      .replace(/[–—−]/g, '-');
  }

  const blank = (m) => ' '.repeat(m.length);

  // 允许保留的「字母+数字」业务组合（货币前缀、规格单位、尺寸、范围、德语复合词如 5D-Wimpern）
  const KEEP_PREFIX_CURRENCY = /^(?:USD|EUR|GBP|RMB|CNY|AUD|CAD|JPY|HKD|SGD|MXN|BRL|TRY|RUB|TWD|NTD)\d+(?:[.,]\d+)?$/i;
  const KEEP_NUM_SUFFIX = /^\d+(?:[.,]\d+)?(?:mm|cm|m|in|inch|inches|zoll|d|k|g|kg|oz|ml|l|pcs|pc|box|boxes|tray|trays|pack|packs|set|sets|pair|pairs|bag|bags|ctn|ctns|usd|eur|gbp|rmb|cny|twd|ntd|hkd|aud|cad|sgd|brl|mxn|st|nd|rd|th)$/i;
  const KEEP_RANGE_SPEC = /^\d+(?:[.,]\d+)?-\d+(?:[.,]\d+)?(?:mm|cm|in|inch|inches|zoll|d|k|g|kg|oz|ml|pcs|pc)?$/i;
  const KEEP_DIM = /^\d+(?:[.,]\d+)?x\d+(?:[.,]\d+)?(?:mm|cm|in|inch|inches)?$/i;
  const KEEP_CURL_HYPHEN = /^(?:CC|DD|[JBCMDL])-curls?$/i;
  const KEEP_SPEC_COMPOUND = /^\d+(?:[.,]\d+)?(?:mm|cm|d)-[\p{L}]+$/iu;
  // 数字（可带 13x4 尺寸或 16-18 范围）后接一段或几段纯字母：16-inch、18-Zoll、2-day、3-pack、16-inch-long、13x4-inch（2-in-1 后段有数字，不算）
  const KEEP_NUM_WORD = /^\d+(?:[x-]\d+)?(?:-[A-Za-z]+)+$/i;
  // 后跟英寸的其他写法（吋、pulgadas、pouces、polegadas、pollici、дюйм、インチ、인치）也算单位
  const TRAILING_QTY_OR_UNIT = /^\s*(?:€|£|\$|¥|￥|mm\b|cm\b|inch(?:es)?\b|zoll\b|pulgadas?\b|pouces?\b|polegadas?\b|pollic[ei]\b|%|kg\b|g\b|oz\b|ml\b|usd\b|eur\b|gbp\b|rmb\b|cny\b|k(?![A-Za-z])|pcs?\b|box(?:es)?\b|trays?\b|packs?\b|sets?\b|pairs?\b|千|万|萬|亿|億|百|盒|个|件|条|顶|副|对|套|箱|包|支|根|排|盘|元|块|美元|美金|欧元|英镑|人民币|毫米|厘米|公分|英寸|英吋|寸|吋|公斤|克|毫升|дюйм|インチ|인치)/i;
  const DATE_SPEC_FOLLOW = /^\s*(?:\/\s*\d+|(?:mm\b|cm\b|inch(?:es)?\b|zoll\b|pulgadas?\b|pouces?\b|polegadas?\b|pollic[ei]\b|d\b|%|g\b|kg\b|oz\b|ml\b|毫米|厘米|公分|英寸|英吋|寸|吋|克|公斤|毫升|дюйм|インチ|인치))/i;
  const SPACE_THOUSANDS_RE = /^[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+$/;

  // 抹掉的序号与编号里的数字记成「任意单位」软数字（键 SOFT_ANY）：只抵消另一边剩下的同值硬数字（订单 #2085 对 订单号2085）
  const SOFT_ANY = '*';
  function addSoftDigits(soft, m) {
    if (!soft) return;
    let i = 0;
    while (i < m.length) {
      const c = m.charCodeAt(i);
      if (c < 48 || c > 57) { i += 1; continue; }
      const from = i;
      while (i < m.length && isDigitCode(m.charCodeAt(i))) i += 1;
      if (i - from <= 15) addSoft(soft, SOFT_ANY, parseUintSlice(m, from, i));
    }
  }

  // soft（可选）：收集被抹掉的序号、订单号、编号里的数字
  // 连字符日期（15-Dec、Dec-15-26、2026-Dec-15、15-dic、3-févr）：英、西、葡、意、德、法月份全名与缩写
  const MONTH_WORDS = [
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'sept', 'october', 'november', 'december',
    'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre',
    // 'set'（西、葡、意的九月缩写）不放进来：3-set 多半是「3 套」，交给第 6 步按编号抹掉、留下软数字
    'ene', 'abr', 'ago', 'dic',
    'janeiro', 'fevereiro', 'março', 'maio', 'junho', 'julho', 'setembro', 'outubro', 'novembro', 'dezembro', 'fev', 'out', 'dez',
    'gennaio', 'febbraio', 'aprile', 'maggio', 'giugno', 'luglio', 'settembre', 'ottobre', 'dicembre', 'gen', 'mag', 'giu', 'lug', 'ott',
    'januar', 'februar', 'märz', 'juni', 'juli', 'oktober', 'dezember', 'mär', 'mrz', 'mai', 'okt',
    'janvier', 'février', 'mars', 'avril', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre', 'janv', 'févr', 'fév', 'avr', 'juil', 'déc',
  ];
  const MONTH_ALT = [...new Set(MONTH_WORDS)].sort((a, b) => b.length - a.length).join('|');
  const YEAR_TAIL = '(?:-(?:\\d{4}|\\d{2}))?';
  const HYPHEN_DATE_RE = new RegExp(
    `(?<![\\d\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}])(?:\\d{1,2}-(?:${MONTH_ALT})\\.?${YEAR_TAIL}|(?:${MONTH_ALT})\\.?-(?:\\d{4}|\\d{1,2}${YEAR_TAIL})|\\d{4}-(?:${MONTH_ALT})\\.?(?:-\\d{1,2})?)(?![\\d\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}])`,
    'giu',
  );
  const HYPHEN_DATE_HINT = /\d-\p{L}|\p{L}\.?-\d/u;
  // 月份的前三个字母：「15-decembre」「3-fevr」「15-Maerz」这类不带重音或别的拼法不保留成「数字-单词」
  const MONTH_STEMS = new Set('jan feb fev mar mae apr avr abr may mai mag jun jui giu jul lug aug ago aou sep set oct okt out ott nov dec dez dic ene gen'.split(' '));
  function isDayMonthToken(m) {
    let i = 0;
    while (i < m.length && i < 3 && isDigitCode(m.charCodeAt(i))) i += 1;
    if (i < 1 || i > 2 || m.charCodeAt(i) !== 45) return false;
    return MONTH_STEMS.has(m.slice(i + 1, i + 4).toLowerCase());
  }
  // 拉丁、希腊、西里尔字母或数字（不含汉字、假名、韩文：16-inch假发、3D睫毛 照常认）；ASCII 走快路径
  const WORD_LETTER = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
  function isWordCharAt(str, i) {
    if (i >= str.length) return false;
    const c = str.charCodeAt(i);
    if (c < 128) return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    return WORD_LETTER.test(str.charAt(i));
  }

  function maskNoise(text, locale, soft) {
    let s = text;
    const blankSoft = (m) => { addSoftDigits(soft, m); return blank(m); };
    const hasHan = /[\u4e00-\u9fff]/.test(s);
    const hasAlpha = /[A-Za-z]/.test(s);
    const hasDateSep = /[-/.]/.test(s);

    // 1. URL 与邮箱（先做 O(N) 关键词快筛 + 无回溯边界，防 ReDoS）
    if (hasAlpha && /https?:\/\/|www\./i.test(s)) {
      s = s.replace(/(?:https?:\/\/|www\.)[^\s<>"'）)\u4e00-\u9fff]+/gi, blank);
    }
    if (s.includes('@')) {
      s = s.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g, blank);
    }

    // 2. 日期（ISO / 斜杠 / 点分 / 中文年月日 / 英文月份；后跟规格单位时如 10/12 mm、8/10/12 mm 不当日期抹掉）
    if (hasDateSep) {
      if (HYPHEN_DATE_HINT.test(s)) s = s.replace(HYPHEN_DATE_RE, blank);
      const maskShortDate = (m, off, full) => (DATE_SPEC_FOLLOW.test(full.slice(off + m.length, off + m.length + 16)) ? m : blank(m));
      s = s.replace(/\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b/g, blank);
      s = s.replace(/\b(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:(?:19|20)?\d{2})\b/g, maskShortDate);
      s = s.replace(/\b(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:(?:19|20)?\d{2})\b/g, maskShortDate);
      s = s.replace(/\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])\b/g, blank);
      if (s.includes('/')) {
        s = s.replace(/\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\b/g, maskShortDate);
        s = s.replace(/\b(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\b/g, maskShortDate);
      }
    }
    if (hasHan) {
      s = s.replace(/(?:19|20)?\d{2}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?)?/g, blank);
      s = s.replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, blank);
      s = s.replace(/(?<!\d)(?:0?[1-9]|1[0-2])\s*月/g, blank);
    }
    if (hasAlpha) {
      // 月和日之间可以是空格或一个连字符（Dec 15、Dec-15、15 Dec、15-Dec、15-Dec-2026）
      s = s.replace(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?(?:\s+|-)\d{1,2}(?:st|nd|rd|th)?(?:(?:,?\s+|-)(?:19|20)\d{2})?\b/gi, blank);
      s = s.replace(/\b\d{1,2}(?:st|nd|rd|th)?(?:\s+(?:of\s+)?|-)(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?(?:(?:,?\s+|-)(?:19|20)\d{2})?\b/gi, blank);
    }

    // 3. 时间（10:30 / 10am / 10点30分）
    if (s.includes(':')) {
      s = s.replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*(?:am|pm|a\.m\.|p\.m\.))?\b/gi, blank);
    }
    if (hasAlpha) {
      s = s.replace(/\b(?:[01]?\d|2[0-3])\s*(?:am|pm|a\.m\.|p\.m\.)\b/gi, blank);
    }
    if (hasHan) {
      s = s.replace(/(?<!\d)(?:[01]?\d|2[0-3])\s*点(?:\s*[0-5]?\d\s*分?|\s*半|\s*整)?/g, blank);
    }

    // 4. 序号（显式订单 #4471、1-2 位序号 #1 / #12、No.3 / Nummer 2 / 第12款 / 2 号 / 行首 1. ；3 位假发色号如 #613 保留参与比对）
    if (s.includes('#')) {
      s = s.replace(/(?:\b(?:order|bestellung|commande|pedido|invoice|ref|ticket|case)|订单|单号)\s*#\s*\d+\b/gi, blankSoft);
      s = s.replace(/#\s*\d{1,2}\b/g, blankSoft);
    }
    if (hasAlpha) {
      s = s.replace(/\b(?:No|Nr|Nummer|Num)\.?\s*\d+\b/gi, blankSoft);
    }
    if (s.includes('°') || s.includes('№')) {
      s = s.replace(/(?:N°|№)\s*\d+\b/g, blankSoft);
    }
    if (hasHan) {
      s = s.replace(/第\s*\d+\s*[个条步项批次排款号位种版轮次]/g, blankSoft);
      s = s.replace(/(?<![\d.])\d{1,2}\s*号(?![\d])/g, blankSoft);
    }
    if (s.includes('.') || s.includes(')') || s.includes('、')) {
      s = s.replace(/(?:^|\n)[ \t]*\d{1,2}[.)、][ \t]+/g, blank);
    }

    // 5. 带分隔符手机号（7-15 位，已由 extraContacts 覆盖；跳过法/俄语空格千分位大数与后跟货币/单位的数量）
    if ((s.includes('+') || s.includes('(') || /\d\d/.test(s)) && /[+\-() ]/.test(s)) {
      s = s.replace(/(?<![\d.$€£¥￥])(?:\+\d[\d\s\-()]{6,18}\d|\(\d{2,4}\)\s*\d[\d\s\-]{4,14}\d|\d{2,4}[-\s]\d{3,4}[-\s]\d{3,4}(?:[-\s]\d{1,4})?)(?!\d)/g, (m, off, full) => {
        let digitCount = 0;
        let hasPhonePunct = false;
        for (let k = 0; k < m.length; k += 1) {
          const ch = m.charCodeAt(k);
          if (ch >= 48 && ch <= 57) digitCount += 1;
          else if (ch === 43 || ch === 45 || ch === 40 || ch === 41) hasPhonePunct = true;
        }
        if (digitCount < 7 || digitCount > 15) return m;
        if (!hasPhonePunct) {
          const after = full.slice(off + m.length, off + m.length + 16);
          if (TRAILING_QTY_OR_UNIT.test(after)) return m;
          if (locale && locale.spaceThousands && SPACE_THOUSANDS_RE.test(m)) return m;
        }
        return blank(m);
      });
    }

    // 6. 字母数字混排订单号 / 运单号 / SKU（如 ORD20261214、SKU-9981；里面的数字记成软数字）
    if (hasAlpha) {
      s = s.replace(/(?<![A-Za-z0-9.])([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)(?![A-Za-z0-9.])/g, (m, _g, off, full) => {
        if (!/[A-Za-z]/.test(m) || !/\d/.test(m)) return m;
        if (KEEP_PREFIX_CURRENCY.test(m) || KEEP_NUM_SUFFIX.test(m) || KEEP_RANGE_SPEC.test(m) || KEEP_DIM.test(m) || KEEP_CURL_HYPHEN.test(m) || KEEP_SPEC_COMPOUND.test(m)) {
          return m;
        }
        // 「数字-单词」只在单词到此为止时保留（2-días、15-déc 被非 ASCII 字母截断的照旧抹掉）
        if (KEEP_NUM_WORD.test(m) && !isWordCharAt(full, off + m.length) && !isDayMonthToken(m)) {
          return m;
        }
        return blankSoft(m);
      });
    }

    // 7. 连续 7-15 位手机号 & >=8 位纯数字订单号（前面不带货币且后面不带数量/单位）
    if (/\d{7}/.test(s)) {
      s = s.replace(/(?<![\d.,$€£¥￥])\d{7,}(?![\d.,])/g, (m, off, full) => {
        const after = full.slice(off + m.length, off + m.length + 16);
        if (TRAILING_QTY_OR_UNIT.test(after)) return m;
        return blank(m);
      });
    }

    return s;
  }

  function extractCurls(text) {
    const tokens = [];
    let s = text;

    const pushCodes = (codesRaw, suffixRaw) => {
      const codes = codesRaw.split(/\s*[/,、]\s*/).map((x) => x.trim().toUpperCase()).filter(Boolean);
      for (const code of codes) {
        tokens.push({
          kind: 'curl',
          values: [code],
          unit: 'curl',
          raw: suffixRaw ? `${code} ${suffixRaw}`.trim() : `${code} curl`,
        });
      }
    };

    // 先做无回溯关键词快筛，避免在无卷度词的超长 / , 链上浪费时间
    if (/(?:curls?|schwung|curv(?:a|atura)|courb(?:ure|e)|[卷翘弧])/i.test(s)) {
      // 前置卷度：收紧负向环视防 /,、 链中间 O(N^2) 重入，链长上限 8
      s = s.replace(/(?<![A-Za-z0-9/,、])((?:CC|DD|[JBCMDL])(?:\s*[/,、]\s*(?:CC|DD|[JBCMDL])){0,8})\s*[-]?\s*(curls?\b|Schwung\b|卷度|卷曲|卷|翘度|翘|弧度)/gi, (m, codes, kw) => {
        pushCodes(codes, kw);
        return blank(m);
      });

      // 后置卷度：末尾排除撇号 ' / ’（避免法语 C'est la courbe d'apprentissage 误匹配 courbe d）
      s = s.replace(/\b(curls?|curva|curvatura|courbure|courbe)\s+((?:CC|DD|[JBCMDL])(?:\s*[/,、]\s*(?:CC|DD|[JBCMDL])){0,8})(?![A-Za-z0-9'’])/gi, (m, kw, codes) => {
        pushCodes(codes, kw);
        return blank(m);
      });
    }

    // 美睫高频简写：粗度 0.03-0.25[mm]（含欧陆逗号小数 0,07）后紧跟独立大写卷度字母（如 0.07 D 12mm / 0,07 D 12mm）
    if (s.includes('0.') || s.includes('0,')) {
      s = s.replace(/(\b0[.,]\d{1,2}(?:mm)?\s+)((?:CC|DD|[JBCMDL])(?:\s*\/\s*(?:CC|DD|[JBCMDL])){0,5})(?![A-Za-z0-9'’])(?=\s*(?:\d|$|[,;.)）\n]|(?:lashes|trays|tray|fans|mix|卷|睫毛)))/g, (_m, pre, codes) => {
        pushCodes(codes, 'curl');
        return pre + blank(codes);
      });
    }

    return { text: s, tokens };
  }

  const NO_PREFIX = Object.freeze({ unit: '', text: '' });
  // parsePrefixCurrency 认得的前置货币写法
  const PREFIX_CURRENCY_MARK = /^(?:\$|€|£|¥|￥|USD|EUR|GBP|RMB|CNY|TWD|NTD|HKD|AUD|CAD|SGD|BRL|MXN)$/i;
  const CN_CURRENCY_WORDS = new Map([
    ['美元', 'usd'], ['美金', 'usd'], ['欧元', 'eur'], ['英镑', 'gbp'], ['人民币', 'cny'],
    ['新台币', 'twd'], ['台币', 'twd'], ['港币', 'hkd'], ['港元', 'hkd'], ['澳币', 'aud'], ['澳元', 'aud'],
    ['加币', 'cad'], ['加元', 'cad'], ['新加坡元', 'sgd'], ['新币', 'sgd'], ['雷亚尔', 'brl'], ['墨西哥比索', 'mxn'],
  ]);
  const ISO_CURRENCY = new Map([
    ['USD', 'usd'], ['EUR', 'eur'], ['GBP', 'gbp'], ['RMB', 'cny'], ['CNY', 'cny'], ['TWD', 'twd'], ['NTD', 'twd'],
    ['HKD', 'hkd'], ['AUD', 'aud'], ['CAD', 'cad'], ['SGD', 'sgd'], ['BRL', 'brl'], ['MXN', 'mxn'],
  ]);
  const DOLLAR_PREFIX = new Map([
    ['US$', 'usd'], ['NT$', 'twd'], ['HK$', 'hkd'], ['A$', 'aud'], ['AU$', 'aud'], ['C$', 'cad'], ['CA$', 'cad'],
    ['S$', 'sgd'], ['R$', 'brl'], ['MX$', 'mxn'], ['$', 'dollar'],
  ]);

  // 返回 { unit, text }：text 为原文里写的货币前缀（含与数字之间的空格），供提示文案原样展示
  function parsePrefixCurrency(before) {
    const m = /(\b(?:US|NT|HK|AU|A|CA|C|S|R|MX)\$|\$|€|£|¥|￥|\b(?:USD|EUR|GBP|RMB|CNY|TWD|NTD|HKD|AUD|CAD|SGD|BRL|MXN)|美元|美金|欧元|英镑|人民币|新台币|台币|港币|港元|澳币|澳元|加币|加元|新加坡元|新币|雷亚尔|墨西哥比索)\s*$/i.exec(before);
    if (!m) return NO_PREFIX;
    const tok = m[1].toUpperCase();
    let unit = DOLLAR_PREFIX.get(tok) || ISO_CURRENCY.get(tok) || CN_CURRENCY_WORDS.get(m[1]) || '';
    if (tok === '€') unit = 'eur';
    else if (tok === '£') unit = 'gbp';
    else if (tok === '¥' || tok === '￥') unit = 'cny';
    return unit ? { unit, text: m[0] } : NO_PREFIX;
  }

  function parseScale(after) {
    const m = /^(?:\s*(千万|百万|十万|亿|億|万|萬|千|百(?!分之))|\s*([kK])(?![A-Za-z])|\s+(thousand|million)\b)/i.exec(after);
    if (!m) return { mult: 1, len: 0, text: '' };
    const matched = m[0];
    const token = (m[1] || m[2] || m[3] || '').toLowerCase();
    let mult = 1;
    if (token === '百') mult = 1e2;
    else if (token === '千' || token === 'k' || token === 'thousand') mult = 1e3;
    else if (token === '万' || token === '萬') mult = 1e4;
    else if (token === '十万') mult = 1e5;
    else if (token === '百万' || token === 'million') mult = 1e6;
    else if (token === '千万') mult = 1e7;
    else if (token === '亿' || token === '億') mult = 1e8;
    return { mult, len: matched.length, text: matched.trim() };
  }

  const INCH_WORD_RE = /^(?:英吋|吋|pulgadas?|pouces?|polegadas?|pollic[ei]|inç|дюйм(?:а|ов)?|インチ|인치)$/u;
  const PERCENT_WORD_RE = /^(?:percent|per\s+cento?|pct|prozent|pour\s?cent|por\s+c(?:i?ento)|процент(?:а|ов)?)$/u;
  // 紧挨在数字前的「百分之」：百分之30 = 30%
  const isPctPrefixAt = (body, pos) => pos >= 3 && body.charCodeAt(pos - 1) === 0x4e4b && body.charCodeAt(pos - 2) === 0x5206 && body.charCodeAt(pos - 3) === 0x767e;
  function parseSuffixUnit(after, numStr) {
    // 紧贴的 3D / 10D / 3-D（不跨空格，避免误抓独立字母 D）
    const dMatch = /^-?([dD])/.exec(after);
    if (dMatch && /^\d{1,2}$/.test(numStr) && !isWordCharAt(after, dMatch[0].length)) {
      const n = Number(numStr);
      if (n >= 2 && n <= 30) return { unit: 'd', text: dMatch[1], len: dMatch[0].length };
    }
    // 紧贴的 16in（后面不能再跟字母数字：16 in stock、2in1 不算）
    if (/^in(?![A-Za-z0-9])/i.test(after)) return { unit: 'inch', text: after.slice(0, 2), len: 2 };
    // 紧贴的英寸引号 18"
    const quoteMatch = /^"/.exec(after);
    if (quoteMatch) return { unit: 'inch', text: '"', len: 1 };

    // 行业与物理规格单位（数字后紧跟一个连字符的 16-inch、12-mm、18-Zoll、50-percent 也算）
    const specMatch = /^(?:-(?=(?:mm|cm|inch|inches|zoll|kg|g|oz|ml|percent|pct|prozent|pourcent)\b)|\s*)(percent\b|per\s+cento?\b|pct(?![A-Za-z])|prozent\b|pour\s?cent\b|por\s+c(?:i?ento)\b|процент(?:а|ов)?(?!\p{L})|mm\b|毫米|cm\b|厘米|公分|inches\b|inch\b|zoll\b|英寸|英吋|寸|吋|pulgadas?\b|pouces?\b|polegadas?\b|pollic[ei]\b|inç(?!\p{L})|дюйм(?:а|ов)?(?!\p{L})|インチ|인치|%|kg\b|公斤|千克|g\b|克|oz\b|盎司|ml\b|毫升)/iu.exec(after);
    if (specMatch) {
      const u = specMatch[1].toLowerCase();
      let unit = '';
      if (u === 'mm' || u === '毫米') unit = 'mm';
      else if (u === 'cm' || u === '厘米' || u === '公分') unit = 'cm';
      else if (u === 'inch' || u === 'inches' || u === 'zoll' || u === '英寸' || u === '寸' || INCH_WORD_RE.test(u)) unit = 'inch';
      else if (u === '%' || PERCENT_WORD_RE.test(u)) unit = '%';
      else if (u === 'kg' || u === '公斤' || u === '千克') unit = 'kg';
      else if (u === 'g' || u === '克') unit = 'g';
      else if (u === 'oz' || u === '盎司') unit = 'oz';
      else if (u === 'ml' || u === '毫升') unit = 'ml';
      return { unit, text: specMatch[1], len: specMatch[0].length };
    }

    // 后置货币（含欧元/英镑/美元/人民币符号）
    const curMatch = /^\s*(€|£|\$|¥|￥|(?:usd|eur|gbp|rmb|cny|twd|ntd|hkd|aud|cad|sgd|brl|mxn)\b|dollars?\b|euros?\b|pounds?\b|美元|美金|欧元|英镑|人民币|新台币|台币|港币|港元|澳币|澳元|加币|加元|新加坡元|新币|雷亚尔|墨西哥比索|元|块)/i.exec(after);
    if (curMatch) {
      const c = curMatch[1].toLowerCase();
      let unit = ISO_CURRENCY.get(curMatch[1].toUpperCase()) || CN_CURRENCY_WORDS.get(curMatch[1]) || '';
      if (c === '$' || c.startsWith('dollar')) unit = 'dollar';
      else if (c === '€' || c.startsWith('euro')) unit = 'eur';
      else if (c === '£' || c.startsWith('pound')) unit = 'gbp';
      else if (c === '¥' || c === '￥') unit = 'cny';
      else if (c === '元' || c === '块') unit = 'yuan';
      return { unit, text: '', len: curMatch[0].length };
    }

    return { unit: '', text: '', len: 0 };
  }

  function parseUintSlice(s, from, to) {
    let n = 0;
    for (let i = from; i < to; i += 1) {
      const d = s.charCodeAt(i) - 48;
      if (d < 0 || d > 9) return NaN;
      n = n * 10 + d;
    }
    return n;
  }

  function parseLocaleNumber(raw, locale) {
    const s = raw;
    const len = s.length;
    if (!len) return null;

    const firstDot = s.indexOf('.');
    const firstComma = s.indexOf(',');
    const hasSpace = s.indexOf(' ') >= 0 || s.indexOf('\u00a0') >= 0 || s.indexOf('\u202f') >= 0;

    if (firstDot < 0 && firstComma < 0 && !hasSpace) {
      const v = len <= 15 ? parseUintSlice(s, 0, len) : Number(s);
      return Number.isFinite(v) ? [v] : null;
    }

    // 空格/不换行空格千分位（如 1 500、12 500 000、1\u00a0500,25）
    if (hasSpace) {
      const compact = s.replace(/[ \u00a0\u202f]/g, '');
      if (firstComma >= 0 && firstDot < 0) {
        const v = Number(compact.replace(',', '.'));
        return Number.isFinite(v) ? [v] : null;
      }
      const v = Number(compact.replace(/,/g, ''));
      return Number.isFinite(v) ? [v] : null;
    }

    // 同时包含点与逗号：看最后一个分隔符
    if (firstDot >= 0 && firstComma >= 0) {
      const lastDot = s.lastIndexOf('.');
      const lastComma = s.lastIndexOf(',');
      if (lastComma > lastDot) {
        if (!/^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/.test(s)) return null;
        const v = Number(s.replace(/\./g, '').replace(',', '.'));
        return Number.isFinite(v) ? [v] : null;
      }
      if (!/^[1-9]\d{0,2}(?:,\d{3})+\.\d+$/.test(s)) return null;
      const v = Number(s.replace(/,/g, ''));
      return Number.isFinite(v) ? [v] : null;
    }

    // 仅有点号
    if (firstDot >= 0) {
      if (s.indexOf('.', firstDot + 1) >= 0) {
        if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(s)) {
          const v = Number(s.replace(/\./g, ''));
          return Number.isFinite(v) ? [v] : null;
        }
        return null;
      }
      if (firstDot >= 1 && firstDot <= 3 && len - firstDot === 4 && s.charCodeAt(0) !== 48) {
        const left = parseUintSlice(s, 0, firstDot);
        const right = parseUintSlice(s, firstDot + 1, len);
        const asThousand = left * 1000 + right;
        const asDecimal = left + right / 1000;
        if (locale.mode === 'euro') return [asThousand];
        if (locale.mode === 'dot') return [asDecimal];
        return [asDecimal, asThousand];
      }
      const v = Number(s);
      return Number.isFinite(v) ? [v] : null;
    }

    // 仅有逗号
    if (s.indexOf(',', firstComma + 1) >= 0) {
      if (/^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(s)) {
        const v = Number(s.replace(/,/g, ''));
        return Number.isFinite(v) ? [v] : null;
      }
      return null;
    }
    // 单逗号三位：如 1,500（en/zh 视千分位；西语/欧陆/未知视歧义，两种解释均算一致）
    if (firstComma >= 1 && firstComma <= 3 && len - firstComma === 4 && s.charCodeAt(0) !== 48) {
      const left = parseUintSlice(s, 0, firstComma);
      const right = parseUintSlice(s, firstComma + 1, len);
      const asThousand = left * 1000 + right;
      if (locale.mode === 'dot') return [asThousand];
      return [left + right / 1000, asThousand];
    }
    const v = Number(s.replace(',', '.'));
    return Number.isFinite(v) ? [v] : null;
  }

  function cleanFloat(n) {
    return Math.round(n * 1e9) / 1e9;
  }

  const NO_SCALE = Object.freeze({ mult: 1, len: 0, text: '' });
  const NO_SUFFIX = Object.freeze({ unit: '', text: '', len: 0 });
  const isDigitCode = (c) => c >= 48 && c <= 57;
  const isSpaceThousandSep = (c, allowSpace) => c === 160 || c === 8239 || (allowSpace && c === 32);

  function scanNumberEnd(body, start, bodyLen, allowSpace) {
    // 尝试匹配千分位空格/不换行空格分组：[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?
    const c0 = body.charCodeAt(start);
    if (c0 >= 49 && c0 <= 57) {
      let p = start + 1;
      while (p < bodyLen && p - start < 3 && isDigitCode(body.charCodeAt(p))) p += 1;
      if (p < bodyLen && isSpaceThousandSep(body.charCodeAt(p), allowSpace)) {
        let q = p;
        let groups = 0;
        while (
          q + 3 < bodyLen
          && isSpaceThousandSep(body.charCodeAt(q), allowSpace)
          && isDigitCode(body.charCodeAt(q + 1))
          && isDigitCode(body.charCodeAt(q + 2))
          && isDigitCode(body.charCodeAt(q + 3))
          && (q + 4 >= bodyLen || !isDigitCode(body.charCodeAt(q + 4)))
        ) {
          q += 4;
          groups += 1;
        }
        if (groups > 0) {
          if (q + 1 < bodyLen && (body.charCodeAt(q) === 44 || (!allowSpace && body.charCodeAt(q) === 46)) && isDigitCode(body.charCodeAt(q + 1))) {
            q += 2;
            while (q < bodyLen && isDigitCode(body.charCodeAt(q))) q += 1;
          }
          return q;
        }
      }
    }
    // 普通数字：\d+(?:[.,]\d+)*
    let p = start + 1;
    while (p < bodyLen && isDigitCode(body.charCodeAt(p))) p += 1;
    while (p + 1 < bodyLen) {
      const sep = body.charCodeAt(p);
      if ((sep === 46 || sep === 44 || (allowSpace && (sep === 160 || sep === 8239))) && isDigitCode(body.charCodeAt(p + 1))) {
        p += 2;
        while (p < bodyLen && isDigitCode(body.charCodeAt(p))) p += 1;
      } else {
        break;
      }
    }
    return p;
  }

  // 中文数字（软数字）：只用来抵消另一边多出来的同值阿拉伯数字，自己永远不报
  const CN_DIGIT = new Map([
    [0x96f6, 0], [0x3007, 0], // 零 〇
    [0x4e00, 1], [0x4e8c, 2], [0x4e24, 2], [0x5169, 2], [0x4fe9, 2], // 一 二 两 兩 俩
    [0x4e09, 3], [0x56db, 4], [0x4e94, 5], [0x516d, 6], [0x4e03, 7], [0x516b, 8], [0x4e5d, 9],
  ]);
  const CN_UNIT = new Map([[0x5341, 10], [0x767e, 100], [0x5343, 1000], [0x4e07, 10000], [0x842c, 10000]]); // 十 百 千 万 萬
  const CN_RUN_MAX = 16;
  const CN_MAX_VALUE = 99999999;
  // 紧挨着这些字的中文数字不算（亿、半、几：数值说不准）
  const isCnBlockCode = (c) => c === 0x4ebf || c === 0x5104 || c === 0x534a || c === 0x51e0 || c === 0x5e7e; // 亿 億 半 几 幾
  // 可能是货币或单位开头的字（含英文字母、货币符号、% 和中文单位首字）
  const SOFT_UNIT_CJK = new Set([...'毫厘公英寸吋克千盎美欧人元块€£¥￥新台港澳加雷墨币金镑尔索イ인'].map((c) => c.charCodeAt(0)));
  const isSoftUnitEdge = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 37 || c === 34 || SOFT_UNIT_CJK.has(c);
  const ORDINAL_SUFFIX = /^(?:st|nd|rd|th)(?![A-Za-z])/i;
  // 序数后缀要和数字对得上（1st 2nd 3rd 11th 12th 13th 21st…），100st、500St.（德语 Stück）不算序数
  function ordinalSuffixOf(n) {
    const t = n % 100;
    if (t >= 11 && t <= 13) return 'th';
    const d = n % 10;
    return d === 1 ? 'st' : d === 2 ? 'nd' : d === 3 ? 'rd' : 'th';
  }
  const isCnNumCode = (c) => CN_DIGIT.has(c) || CN_UNIT.has(c);

  // 解析一段连续中文数字；解析不了或超过 99,999,999 返回 null
  function parseCnNumeral(run, from, to) {
    let allDigits = true;
    for (let i = from; i < to; i += 1) {
      if (!CN_DIGIT.has(run.charCodeAt(i))) { allDigits = false; break; }
    }
    if (allDigits) {
      // 单字或逐位读法（二零二六 = 2026）
      let v = 0;
      for (let i = from; i < to; i += 1) v = v * 10 + CN_DIGIT.get(run.charCodeAt(i));
      return v <= CN_MAX_VALUE ? v : null;
    }
    let total = 0;
    let section = 0;
    let secUnit = Infinity; // 本段（万以下）上一个用过的单位，单位必须递减
    let lastUnit = 0; // 紧挨在末尾数字前的单位（用于 一千二 = 1200、两万五 = 25000）
    let num = -1;
    let sawZero = false;
    let usedWan = false;
    for (let i = from; i < to; i += 1) {
      const c = run.charCodeAt(i);
      if (CN_DIGIT.has(c)) {
        const d = CN_DIGIT.get(c);
        if (num !== -1) return null; // 三四百 这类两个数字连写，说不准
        if (d === 0) { sawZero = true; lastUnit = 0; continue; }
        num = d;
        continue;
      }
      const u = CN_UNIT.get(c);
      if (u === 10000) {
        if (usedWan || (section === 0 && num === -1)) return null; // 万一、万万
        section += num === -1 ? 0 : num;
        total = section * 10000;
        section = 0;
        secUnit = Infinity;
        num = -1;
        usedWan = true;
        lastUnit = 10000;
        sawZero = false;
        continue;
      }
      if (u >= secUnit) return null;
      if (num === -1) {
        if (u !== 10 || section !== 0 || sawZero) return null; // 只有段首的「十」可省「一」（十五）
        num = 1;
      }
      section += num * u;
      secUnit = u;
      lastUnit = u;
      num = -1;
      sawZero = false;
    }
    if (num !== -1) {
      if (!sawZero && lastUnit >= 100) section += num * (lastUnit / 10);
      else section += num;
    }
    const v = total + section;
    return v <= CN_MAX_VALUE ? v : null;
  }

  function addSoft(soft, unit, value) {
    let byVal = soft.get(unit);
    if (!byVal) { byVal = new Map(); soft.set(unit, byVal); }
    byVal.set(value, (byVal.get(value) || 0) + 1);
  }

  function extractNumbers(rawText, lang) {
    return extractAll(rawText, lang).tokens;
  }

  // tokens：阿拉伯数字等硬数字（照旧比对）；soft：中文数字与英文序数（15th），只抵消不报（unit -> Map(value -> 个数)）
  function extractAll(rawText, lang) {
    const norm = normalizeChars(rawText);
    const locale = resolveLocale(lang, norm);
    const soft = new Map();
    const masked = maskNoise(norm, locale, soft);
    const { text: body, tokens: curlTokens } = extractCurls(masked);

    const rawNums = [];
    const bodyLen = body.length;
    const allowSpace = locale.spaceThousands;
    let hasSpecUnit = false;
    let hasSingleOne = false;
    let hasLeadZeroDec = false;
    let hardEnd = 0;

    for (let pos = 0; pos < bodyLen; ) {
      const ch = body.charCodeAt(pos);
      if (ch < 48 || ch > 57) {
        // 单独的「双」「雙」当软数字 2（双色 = 2-tone）；2双、两双、一双 里的是量词，双方 不是数，都不算
        if ((ch === 0x53cc || ch === 0x96d9) && pos >= hardEnd) {
          const pc = pos > 0 ? body.charCodeAt(pos - 1) : 0;
          if (!isDigitCode(pc) && !isCnNumCode(pc) && body.charCodeAt(pos + 1) !== 0x65b9) addSoft(soft, '', 2);
          pos += 1;
          continue;
        }
        if (ch >= 0x3007 && pos >= hardEnd && isCnNumCode(ch)) {
          const runStart = pos;
          let runEnd = pos + 1;
          while (runEnd < bodyLen && isCnNumCode(body.charCodeAt(runEnd))) runEnd += 1;
          pos = runEnd;
          if (runEnd - runStart > CN_RUN_MAX) continue;
          if (runStart > 0 && isCnBlockCode(body.charCodeAt(runStart - 1))) continue;
          if (runEnd < bodyLen && isCnBlockCode(body.charCodeAt(runEnd))) continue;
          const v = parseCnNumeral(body, runStart, runEnd);
          if (v === null) continue;
          // 单位快筛：前后紧邻（跳过空格）的字不可能是货币或单位开头时不跑正则
          let bp = runStart - 1;
          while (bp >= 0 && body.charCodeAt(bp) === 32) bp -= 1;
          const pre = bp >= 0 && isSoftUnitEdge(body.charCodeAt(bp))
            ? parsePrefixCurrency(body.slice(Math.max(0, runStart - 8), runStart)) : NO_PREFIX;
          let ap = runEnd;
          while (ap < bodyLen && body.charCodeAt(ap) === 32) ap += 1;
          const suf = ap < bodyLen && isSoftUnitEdge(body.charCodeAt(ap))
            ? parseSuffixUnit(body.slice(runEnd, runEnd + 24), '') : NO_SUFFIX;
          addSoft(soft, suf.unit || pre.unit || (isPctPrefixAt(body, runStart) ? '%' : ''), v);
          continue;
        }
        pos += 1;
        continue;
      }
      const start = pos;
      let p = start + 1;
      let intVal = ch - 48;
      while (p < bodyLen) {
        const dc = body.charCodeAt(p);
        if (dc < 48 || dc > 57) break;
        intVal = intVal * 10 + (dc - 48);
        p += 1;
      }
      const sep = p < bodyLen ? body.charCodeAt(p) : 0;
      let end;
      let numStr;
      let baseVals;
      if (sep !== 46 && sep !== 44 && sep !== 160 && sep !== 8239 && !(allowSpace && sep === 32)) {
        // 纯整数直扫快路径：跳过 scanNumberEnd 与 parseLocaleNumber 5 次 indexOf
        end = p;
        pos = end;
        numStr = body.slice(start, end);
        const v = end - start <= 15 ? intVal : Number(numStr);
        // 英文序数 15th / 2nd / 3rd：当软数字（15th 对「15日」「15号」「十五」都可能），不当硬数字报
        if (end - start <= 3 && (sep === 115 || sep === 110 || sep === 114 || sep === 116 || sep === 83 || sep === 78 || sep === 82 || sep === 84)) {
          const om = ORDINAL_SUFFIX.exec(body.slice(end, end + 3));
          if (om && om[0].toLowerCase() === ordinalSuffixOf(v)) {
            pos = end + om[0].length;
            hardEnd = pos;
            addSoft(soft, '', v);
            continue;
          }
        }
        baseVals = Number.isFinite(v) ? [v] : null;
      } else if (
        (sep === 44 || sep === 46) && p - start <= 3 && ch !== 48 && p + 3 < bodyLen
        && isDigitCode(body.charCodeAt(p + 1)) && isDigitCode(body.charCodeAt(p + 2)) && isDigitCode(body.charCodeAt(p + 3))
        && (p + 4 >= bodyLen || (!isDigitCode(body.charCodeAt(p + 4)) && body.charCodeAt(p + 4) !== 46 && body.charCodeAt(p + 4) !== 44 && body.charCodeAt(p + 4) !== 160 && body.charCodeAt(p + 4) !== 8239))
      ) {
        // 单千分位/三位小数直扫快路径（如 1,500 / 1.500）
        const right = (body.charCodeAt(p + 1) - 48) * 100 + (body.charCodeAt(p + 2) - 48) * 10 + (body.charCodeAt(p + 3) - 48);
        const asThousand = intVal * 1000 + right;
        end = p + 4;
        pos = end;
        numStr = body.slice(start, end);
        if (sep === 44) baseVals = locale.mode === 'dot' ? [asThousand] : [intVal + right / 1000, asThousand];
        else if (locale.mode === 'euro') baseVals = [asThousand];
        else if (locale.mode === 'dot') baseVals = [intVal + right / 1000];
        else baseVals = [intVal + right / 1000, asThousand];
      } else {
        end = scanNumberEnd(body, start, bodyLen, allowSpace);
        pos = end;
        numStr = body.slice(start, end);
        baseVals = parseLocaleNumber(numStr, locale);
      }
      if (!baseVals || !baseVals.length) continue;

      // 前置货币快筛：前一个非空字符是数字时直接跳过正则
      let prefixCur = NO_PREFIX;
      if (start > 0) {
        let bp = start - 1;
        while (bp >= 0 && body.charCodeAt(bp) === 32) bp -= 1;
        if (bp >= 0) {
          const bc = body.charCodeAt(bp);
          if (bc < 48 || bc > 57) {
            prefixCur = parsePrefixCurrency(body.slice(Math.max(0, start - 8), start));
            // 前一个数字已把这个货币当作后置货币吃掉（100 USD 90 EUR 里的 USD），不再算本数字的前置货币
            if (prefixCur.unit && start - prefixCur.text.length < hardEnd) prefixCur = NO_PREFIX;
          }
        }
      }

      // 后置量级与单位快筛：后一个非空字符是数字或标点时直接跳过全部后置正则
      let scale = NO_SCALE;
      let suffix = NO_SUFFIX;
      let after = '';
      if (end < bodyLen) {
        let ap = end;
        while (ap < bodyLen && body.charCodeAt(ap) === 32) ap += 1;
        if (ap < bodyLen) {
          const ac = body.charCodeAt(ap);
          const skipAfter = (ac >= 48 && ac <= 57) || ac === 44 || ac === 46 || ac === 59 || ac === 58 || ac === 10;
          if (!skipAfter) {
            after = body.slice(end, end + 24);
            scale = parseScale(after);
            suffix = parseSuffixUnit(after.slice(scale.len), numStr);
            if (CURRENCY_UNITS.has(suffix.unit)) {
              // 货币其实属于下一个数字时不当后置货币：本数字已有不同的前置货币（$5 ¥35、USD 100 RMB 700），
              // 或货币前有空格、后面紧跟数字、且这种写法能当前置货币（MOQ 100 $5；「3000 元2箱」的元只能是后置，保留）
              const rest = after.slice(scale.len);
              const r0 = rest.charCodeAt(0);
              const nextCh = rest.charCodeAt(suffix.len);
              if ((prefixCur.unit && !currenciesCompatible(suffix.unit, prefixCur.unit))
                || ((r0 === 32 || r0 === 9) && nextCh >= 48 && nextCh <= 57
                  && PREFIX_CURRENCY_MARK.test(rest.slice(0, suffix.len).trim()))) suffix = NO_SUFFIX;
              // 前后都写了且兼容（港币500元、NT$500元）：取说得更具体的那个
              else if (prefixCur.unit && CURRENCY_LOOSE.has(suffix.unit) && !CURRENCY_LOOSE.has(prefixCur.unit)) {
                suffix = { unit: prefixCur.unit, text: suffix.text, len: suffix.len };
              }
            }
          }
        }
      }

      const pctPrefix = !suffix.unit && !prefixCur.unit && isPctPrefixAt(body, start);
      const unit = suffix.unit || prefixCur.unit || (pctPrefix ? '%' : '');
      if (SPEC_UNITS.has(unit)) hasSpecUnit = true;
      const values = scale.mult === 1 ? baseVals : baseVals.map((v) => cleanFloat(v * scale.mult));

      // 展示用的精简原文片段（保留规格单位空格写法如 12mm / 24 Zoll，以及假发色号前缀 #613）
      let display = start > 0 && body.charCodeAt(start - 1) === 35 ? `#${numStr}` : numStr;
      if (pctPrefix) display = `百分之${display}`;
      if (scale.text) display = `${display}${scale.text}`;
      const rawUnit = SPEC_UNITS.has(unit) && suffix.text ? after.slice(scale.len, scale.len + suffix.len) : '';
      if (rawUnit) display = `${display}${rawUnit}`;
      // 金额照原文带上货币（$12.5、12.5欧元、3000 USD），币种不对时提示里看得出来
      if (CURRENCY_UNITS.has(unit)) {
        const curAfter = CURRENCY_UNITS.has(suffix.unit) ? after.slice(scale.len, scale.len + suffix.len) : '';
        display = `${prefixCur.text}${display}${curAfter}`.replace(/\s+/g, ' ').trim();
      }

      if (unit === '' && values.length === 1 && values[0] === 1 && scale.len === 0 && numStr.length === 1) hasSingleOne = true;
      if (unit === '' && numStr.length >= 3 && numStr.length <= 4 && numStr.charCodeAt(0) === 48 && (numStr.charCodeAt(1) === 46 || numStr.charCodeAt(1) === 44)) hasLeadZeroDec = true;

      rawNums.push({
        kind: 'num',
        values,
        unit,
        altUnits: null,
        raw: display,
        numStr,
        scaleLen: scale.len,
        suffixText: suffix.text,
        rawUnit,
        start,
        end: end + scale.len + suffix.len,
      });
      hardEnd = end + scale.len + suffix.len;
    }

    // 真范围连词（- / ~ / to / 到 / 至 / bis）将右侧规格单位强绑定到左侧（如 8-15mm）；
    // 逗号/斜杠/并列连词（, / 、 and 和）仅赋予可选兼容单位（altUnits），不把「Need 500, 12mm」里的 500 强绑成 500mm，也不剥夺单 1 豁免
    if (hasSpecUnit && rawNums.length >= 2) {
      const TRUE_RANGE_CONN = /^\s*(?:-|~|to|到|至|bis)\s*$/i;
      const LIST_CONN = /^\s*(?:\/|、|,|，|and|和|与)\s*$/i;
      for (let i = rawNums.length - 2; i >= 0; i -= 1) {
        const cur = rawNums[i];
        const next = rawNums[i + 1];
        const nextSpec = SPEC_UNITS.has(next.unit) ? next.unit : (next.altUnits && next.altUnits[0]) || '';
        if (cur.unit === '' && nextSpec) {
          const between = body.slice(cur.end, next.start);
          if (SPEC_UNITS.has(next.unit) && TRUE_RANGE_CONN.test(between)) {
            cur.unit = next.unit;
            cur.suffixText = next.suffixText;
            cur.rawUnit = next.rawUnit;
            if (next.rawUnit) cur.raw = `${cur.raw}${next.rawUnit}`;
          } else if (LIST_CONN.test(between)) {
            cur.altUnits = [nextSpec];
          }
        }
      }
    }

    // 美睫粗度简写兼容：上下文含卷度或 mm/D 规格时，0.03-0.25 裸小数（含欧陆 0,07）可与带 mm 互认
    if (hasLeadZeroDec && (curlTokens.length > 0 || hasSpecUnit)) {
      for (const t of rawNums) {
        if (t.unit === '' && /^0[.,]\d{1,2}$/.test(t.numStr) && t.values.length === 1 && t.values[0] > 0 && t.values[0] <= 0.3) {
          t.altUnits = t.altUnits ? (t.altUnits.includes('mm') ? t.altUnits : t.altUnits.concat('mm')) : ['mm'];
        }
      }
    }

    // 跳过单个无单位的「1」（因 one / 一个 常译成文字）
    let out = rawNums;
    if (hasSingleOne) {
      out = [];
      for (let i = 0; i < rawNums.length; i += 1) {
        const t = rawNums[i];
        if (t.unit === '' && t.values.length === 1 && t.values[0] === 1 && t.scaleLen === 0 && !/[.,]/.test(t.numStr)) {
          continue;
        }
        out.push(t);
      }
    }
    if (curlTokens.length) {
      for (let i = 0; i < curlTokens.length; i += 1) out.push(curlTokens[i]);
    }
    return { tokens: out, soft };
  }

  function valsMatch(aVals, bVals) {
    for (const a of aVals) {
      for (const b of bVals) {
        if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) return true;
      }
    }
    return false;
  }

  function unitsCompatible(a, b) {
    if (a.unit === b.unit) return true;
    // 两边都是货币：只有两个确定且不同的币种才不一致（$5 对 £5、3000 元 对 3000 USD）；$ / 元 这类说不准的按 currenciesCompatible
    if (CURRENCY_UNITS.has(a.unit) && CURRENCY_UNITS.has(b.unit)) return currenciesCompatible(a.unit, b.unit);
    if (a.altUnits && a.altUnits.includes(b.unit)) return true;
    if (b.altUnits && b.altUnits.includes(a.unit)) return true;
    if (a.altUnits && b.altUnits && a.altUnits.some((u) => b.altUnits.includes(u))) return true;
    // 物理/行业规格单位必须一致（12mm 只能对 12mm / 12毫米，不能对裸 12 或 12cm）
    if (SPEC_UNITS.has(a.unit) || SPEC_UNITS.has(b.unit)) return false;
    // 金额货币与裸数值之间按数值比对（如「报价 5」<->「$5」）
    if ((CURRENCY_UNITS.has(a.unit) || a.unit === '') && (CURRENCY_UNITS.has(b.unit) || b.unit === '')) return true;
    return false;
  }

  function tokensCompatible(a, b) {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'curl') return a.values[0] === b.values[0];
    return unitsCompatible(a, b) && valsMatch(a.values, b.values);
  }

  function exactSig(t) {
    return t.kind === 'curl'
      ? `c|${t.values[0]}`
      : `n|${t.unit}|${t.values.length === 1 ? t.values[0] : `${t.values[0]},${t.values[1]}`}`;
  }

  function pickFromBucket(srcTok, dstTokens, dstByVal, matchedR, requireSameUnit) {
    const vals = srcTok.values;
    for (let k = 0; k < vals.length; k += 1) {
      const entry = dstByVal.get(vals[k]);
      if (!entry) continue;
      // 已匹配只增不减：某个源单位扫过整桶都不兼容，本轮之后同单位源数字直接跳过，避免 $5×N 对 €5×N 时 O(N^2)
      // （源数字带可选单位 altUnits 时兼容性不只看 unit，不记）
      const memoKey = requireSameUnit ? 'failSame' : 'failAny';
      const memo = srcTok.altUnits ? null : (entry[memoKey] || (entry[memoKey] = new Set()));
      if (memo && memo.has(srcTok.unit)) continue;
      const list = entry.list;
      while (entry.head < list.length && matchedR[list[entry.head]]) entry.head += 1;
      for (let p = entry.head; p < list.length; p += 1) {
        const j = list[p];
        if (matchedR[j]) continue;
        const dstTok = dstTokens[j];
        if (requireSameUnit ? dstTok.unit === srcTok.unit : unitsCompatible(srcTok, dstTok)) {
          if (p === entry.head) entry.head += 1;
          return j;
        }
      }
      if (memo) memo.add(srcTok.unit);
    }
    return -1;
  }

  function kuhnDfs(u, adj, matchR, matchL, seen) {
    const edges = adj[u];
    for (let k = 0; k < edges.length; k += 1) {
      const v = edges[k];
      if (seen[v]) continue;
      seen[v] = 1;
      if (matchR[v] === -1 || kuhnDfs(matchR[v], adj, matchR, matchL, seen)) {
        matchR[v] = u;
        matchL[u] = v;
        return true;
      }
    }
    return false;
  }

  function runKuhn(srcTokens, dstTokens, matchedL, matchedR) {
    const n = srcTokens.length;
    const m = dstTokens.length;
    const remL = [];
    const remR = [];
    for (let i = 0; i < n; i += 1) if (!matchedL[i]) remL.push(i);
    for (let j = 0; j < m; j += 1) if (!matchedR[j]) remR.push(j);
    const rLen = remR.length;
    const lLen = remL.length;
    const adj = new Array(lLen);
    for (let u = 0; u < lLen; u += 1) {
      const srcTok = srcTokens[remL[u]];
      const edges = [];
      for (let r = 0; r < rLen; r += 1) {
        if (tokensCompatible(srcTok, dstTokens[remR[r]])) edges.push(r);
      }
      adj[u] = edges;
    }
    const matchR = new Int32Array(rLen).fill(-1);
    const matchL = new Int32Array(lLen).fill(-1);
    for (let u = 0; u < lLen; u += 1) {
      if (adj[u].length) kuhnDfs(u, adj, matchR, matchL, new Uint8Array(rLen));
    }
    for (let u = 0; u < lLen; u += 1) {
      if (matchL[u] !== -1) {
        matchedL[remL[u]] = 1;
        matchedR[remR[matchL[u]]] = 1;
      }
    }
  }

  // O(n+m) 线性桶抵消 + 限量二分匹配（全零闭包，杜绝多候选大输入触发 O(N^3) 卡顿与 V8 闭包上下文退化）
  function matchTokens(srcTokens, dstTokens) {
    const n = srcTokens.length;
    const m = dstTokens.length;
    const matchedL = new Uint8Array(n);
    const matchedR = new Uint8Array(m);
    let leftUnmatched = n;
    let rightUnmatched = m;

    // 阶段 1：O(n+m) 精确桶 1:1 抵消（纯裸单值/双值数字直走数值 Map 零字符串拼接，其余走签名桶）
    const dstPlain = new Map(); // number -> number[]
    const dstPlain2 = new Map(); // values[1] -> number[]（用于 1,500 等双候选裸数）
    const dstExact = new Map(); // string -> number[]
    for (let j = 0; j < m; j += 1) {
      const t = dstTokens[j];
      if (t.kind === 'num' && t.unit === '' && t.values.length === 1) {
        const v = t.values[0];
        let b = dstPlain.get(v);
        if (!b) { b = []; dstPlain.set(v, b); }
        b.push(j);
      } else if (t.kind === 'num' && t.unit === '' && t.values.length === 2) {
        const v = t.values[1];
        let b = dstPlain2.get(v);
        if (!b) { b = []; dstPlain2.set(v, b); }
        b.push(j);
      } else {
        const k = exactSig(t);
        let b = dstExact.get(k);
        if (!b) { b = []; dstExact.set(k, b); }
        b.push(j);
      }
    }
    for (let i = 0; i < n; i += 1) {
      const t = srcTokens[i];
      let j = -1;
      if (t.kind === 'num' && t.unit === '' && t.values.length === 1) {
        if (dstPlain.size) {
          const b = dstPlain.get(t.values[0]);
          if (b && b.length) j = b.pop();
        }
      } else if (t.kind === 'num' && t.unit === '' && t.values.length === 2) {
        if (dstPlain2.size) {
          const b = dstPlain2.get(t.values[1]);
          if (b && b.length) {
            for (let p = b.length - 1; p >= 0; p -= 1) {
              if (dstTokens[b[p]].values[0] === t.values[0]) {
                j = b[p];
                b.splice(p, 1);
                break;
              }
            }
          }
        }
      } else if (dstExact.size) {
        const b = dstExact.get(exactSig(t));
        if (b && b.length) j = b.pop();
      }
      if (j >= 0) {
        matchedL[i] = 1;
        matchedR[j] = 1;
        leftUnmatched -= 1;
        rightUnmatched -= 1;
      }
    }
    if (leftUnmatched === 0 && rightUnmatched === 0) return { matchedL, matchedR };

    // 阶段 2：O(n+m) 按数值哈希桶匹配剩余兼容 token（先同单位、再跨货币/可选单位，覆盖 es 1,500 x1333 <-> 1500 x1333）
    if (leftUnmatched > 0 && rightUnmatched > 0) {
      const dstByVal = new Map(); // val -> { list: number[], head: number }
      let srcHasSingle = false;
      let srcHasMulti = false;
      for (let i = 0; i < n; i += 1) {
        if (matchedL[i] || srcTokens[i].kind !== 'num') continue;
        if (srcTokens[i].values.length > 1) srcHasMulti = true;
        else srcHasSingle = true;
      }
      for (let j = 0; j < m; j += 1) {
        if (matchedR[j] || dstTokens[j].kind !== 'num') continue;
        const vals = dstTokens[j].values;
        for (let k = 0; k < vals.length; k += 1) {
          const v = vals[k];
          let entry = dstByVal.get(v);
          if (!entry) { entry = { list: [], head: 0 }; dstByVal.set(v, entry); }
          entry.list.push(j);
        }
      }

      // 先处理单值 token，再处理多候选歧义 token，避免歧义 token 抢占精确单值的槽位
      for (let multi = 0; multi <= 1 && leftUnmatched > 0 && rightUnmatched > 0; multi += 1) {
        if (multi === 0 && !srcHasSingle) continue;
        if (multi === 1 && !srcHasMulti) continue;
        for (let sameUnit = 1; sameUnit >= 0 && leftUnmatched > 0 && rightUnmatched > 0; sameUnit -= 1) {
          for (let i = 0; i < n && rightUnmatched > 0; i += 1) {
            if (matchedL[i] || srcTokens[i].kind !== 'num') continue;
            if ((srcTokens[i].values.length > 1 ? 1 : 0) !== multi) continue;
            const j = pickFromBucket(srcTokens[i], dstTokens, dstByVal, matchedR, sameUnit === 1);
            if (j >= 0) {
              matchedL[i] = 1;
              matchedR[j] = 1;
              leftUnmatched -= 1;
              rightUnmatched -= 1;
            }
          }
        }
      }
    }
    if (leftUnmatched === 0 && rightUnmatched === 0) return { matchedL, matchedR };

    // 阶段 3：阶段 1+2 未完全抵消时，常规短消息（n,m <= KUHN_CAP）清零重跑全量二分图增广路消除贪心锁定误报；
    // 超长输入（> KUHN_CAP）保持残余集限额，确保 2500~8000 字恶意输入仍 < 5ms
    if (leftUnmatched > 0 && rightUnmatched > 0) {
      if (n <= KUHN_CAP && m <= KUHN_CAP) {
        matchedL.fill(0);
        matchedR.fill(0);
        leftUnmatched = n;
        rightUnmatched = m;
      }
      if (leftUnmatched <= KUHN_CAP && rightUnmatched <= KUHN_CAP) {
        runKuhn(srcTokens, dstTokens, matchedL, matchedR);
      }
    }

    return { matchedL, matchedR };
  }

  const UNITS_FOR_BARE = Object.freeze([''].concat([...CURRENCY_UNITS]));

  // 阶段 4：硬数字比完后，一边剩下的硬数字可被另一边同值、单位兼容、还没用过的软数字抵消（每个软数字只抵消一个）。
  // soft 为 unit -> Map(value -> 个数)；候选单位只取与硬数字兼容的（同单位、可选规格单位、裸数字对货币）
  function cancelWithSoft(hardTokens, matched, soft) {
    if (!soft.size) return;
    for (let i = 0; i < hardTokens.length; i += 1) {
      if (matched[i]) continue;
      const t = hardTokens[i];
      if (t.kind !== 'num') continue;
      let units = t.unit === '' ? UNITS_FOR_BARE : CURRENCY_PEERS.get(t.unit) || [t.unit];
      if (t.altUnits) units = units.concat(t.altUnits);
      let hit = false;
      // 最后试「任意单位」桶（抹掉的序号、订单号、编号）；编号不会是英寸、毫米、百分比或金额，只给无单位的数字用
      const lastU = t.unit === '' ? units.length : units.length - 1;
      for (let u = 0; u <= lastU && !hit; u += 1) {
        const byVal = soft.get(u < units.length ? units[u] : SOFT_ANY);
        if (!byVal) continue;
        for (let v = 0; v < t.values.length && !hit; v += 1) {
          const c = byVal.get(t.values[v]);
          if (!c) continue;
          byVal.set(t.values[v], c - 1);
          hit = true;
        }
      }
      if (hit) matched[i] = 1;
    }
  }

  // 两边同值的编号软数字先互相抵消（#4 对 4号），不去抵消另一边的数量
  function pairOffSoftAny(a, b) {
    const ma = a.get(SOFT_ANY);
    const mb = b.get(SOFT_ANY);
    if (!ma || !mb) return;
    for (const [v, ca] of ma) {
      const cb = mb.get(v);
      if (!ca || !cb) continue;
      const k = Math.min(ca, cb);
      ma.set(v, ca - k);
      mb.set(v, cb - k);
    }
  }

  function formatDiffMessage(missing, extra) {
    const items = [];
    const seen = new Set();
    const maxLen = Math.max(missing.length, extra.length);
    for (let i = 0; i < maxLen && items.length < MAX_SHOW; i += 1) {
      for (const x of [missing[i], extra[i]]) {
        if (!x || seen.has(x) || items.length >= MAX_SHOW) continue;
        seen.add(x);
        items.push(x);
      }
    }
    return items.length ? `${PREFIX}${items.join('，')}` : '';
  }

  function checkNumbers(source, target, opts = {}) {
    const srcText = String(source || '');
    const dstText = String(target || '');
    if (!srcText.trim() || !dstText.trim()) return { ok: true, message: '', missing: [], extra: [] };
    const src = extractAll(srcText, opts.sourceLang || opts.source || '');
    const dst = extractAll(dstText, opts.targetLang || opts.target || '');
    const srcTokens = src.tokens;
    const dstTokens = dst.tokens;
    if (!srcTokens.length && !dstTokens.length) return { ok: true, message: '', missing: [], extra: [] };
    const { matchedL, matchedR } = matchTokens(srcTokens, dstTokens);
    pairOffSoftAny(src.soft, dst.soft);
    cancelWithSoft(srcTokens, matchedL, dst.soft);
    cancelWithSoft(dstTokens, matchedR, src.soft);
    const missing = [];
    const extra = [];
    for (let i = 0; i < srcTokens.length; i += 1) if (!matchedL[i]) missing.push(srcTokens[i].raw);
    for (let j = 0; j < dstTokens.length; j += 1) if (!matchedR[j]) extra.push(dstTokens[j].raw);
    if (!missing.length && !extra.length) return { ok: true, message: '', missing: [], extra: [] };
    return { ok: false, message: formatDiffMessage(missing, extra), missing, extra };
  }

  function numberWarn(source, target, opts = {}) {
    const r = checkNumbers(source, target, opts);
    return r.ok || !r.message ? [] : [r.message];
  }

  const api = { PREFIX, extractNumbers, checkNumbers, numberWarn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NumberCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);
