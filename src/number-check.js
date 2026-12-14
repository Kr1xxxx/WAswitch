// 纯本地确定性数字核对（零外部依赖、零 AI 费用）：
// 比对原文与译文中的数量、金额与美睫/假发行业规格（0.07mm、12mm、3D/10D、D curl、C/CC/D 卷度、8-15mm 等）。
// 严格跳过时间、日期、URL、邮箱、7-15 位手机号、字母数字混排或 >=8 位纯数字订单号、#1 / No.3 序号与单个「1」。
// 按源/目标语言区解析小数点与千分位；遇歧义（如西语 1,500）两种解释均算一致（宁漏报不误报）。
// 主进程通过 require('./number-check') 加载，渲染层通过 <script> 挂在 window.NumberCheck。
(function (root) {
  'use strict';

  const PREFIX = '数字和原文不一样：';
  const MAX_LEN = 8000;
  const MAX_SHOW = 4;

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
  const CURRENCY_UNITS = new Set(['usd', 'eur', 'gbp', 'cny']);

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
    const low = raw.toLowerCase().split(/[-_]/)[0];
    return low;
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
    return String(input || '').slice(0, MAX_LEN)
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[％]/g, '%')
      .replace(/[＄]/g, '$')
      .replace(/[×✕✖]/g, 'x')
      .replace(/[″”＂]/g, '"')
      .replace(/[–—−]/g, '-');
  }

  const blank = (m) => ' '.repeat(m.length);

  // 允许保留的「字母+数字」业务组合（货币前缀、规格单位、尺寸、范围、德语复合词如 5D-Wimpern）
  const KEEP_PREFIX_CURRENCY = /^(?:USD|EUR|GBP|RMB|CNY|AUD|CAD|JPY|HKD|SGD|MXN|BRL|TRY|RUB)\d+(?:[.,]\d+)?$/i;
  const KEEP_NUM_SUFFIX = /^\d+(?:[.,]\d+)?(?:mm|cm|m|inch|inches|zoll|d|k|g|kg|oz|ml|l|pcs|pc|box|boxes|tray|trays|pack|packs|set|sets|pair|pairs|bag|bags|ctn|ctns|usd|eur|gbp|rmb|cny|st|nd|rd|th)$/i;
  const KEEP_RANGE_SPEC = /^\d+(?:[.,]\d+)?-\d+(?:[.,]\d+)?(?:mm|cm|inch|inches|zoll|d|k|g|kg|oz|ml|pcs|pc)?$/i;
  const KEEP_DIM = /^\d+(?:[.,]\d+)?x\d+(?:[.,]\d+)?(?:mm|cm|inch|inches)?$/i;
  const KEEP_CURL_HYPHEN = /^(?:CC|DD|[JBCMDL])-curls?$/i;
  const KEEP_SPEC_COMPOUND = /^\d+(?:[.,]\d+)?(?:mm|cm|d)-[\p{L}]+$/iu;

  const TRAILING_QTY_OR_UNIT = /^\s*(?:mm\b|cm\b|inch(?:es)?\b|zoll\b|%|kg\b|g\b|oz\b|ml\b|usd\b|eur\b|gbp\b|rmb\b|cny\b|k(?![A-Za-z])|pcs?\b|box(?:es)?\b|trays?\b|packs?\b|sets?\b|pairs?\b|千|万|萬|亿|億|百|盒|个|件|条|顶|副|对|套|箱|包|支|根|排|盘|元|块|美元|美金|欧元|英镑|人民币|毫米|厘米|公分|英寸|寸|公斤|克|毫升)/i;

  function maskNoise(text) {
    let s = text;
    // 1. URL 与邮箱
    s = s.replace(/(?:https?:\/\/|www\.)[^\s<>"'）)\u4e00-\u9fff]+/gi, blank);
    s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, blank);

    // 2. 日期（ISO / 斜杠 / 点分 / 中文年月日 / 英文月份）
    s = s.replace(/\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b/g, blank);
    s = s.replace(/\b(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:(?:19|20)?\d{2})\b/g, blank);
    s = s.replace(/\b(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:(?:19|20)?\d{2})\b/g, blank);
    s = s.replace(/\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])\b/g, blank);
    s = s.replace(/\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\b/g, blank);
    s = s.replace(/\b(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\b/g, blank);
    s = s.replace(/(?:19|20)?\d{2}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?)?/g, blank);
    s = s.replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, blank);
    s = s.replace(/(?<!\d)(?:0?[1-9]|1[0-2])\s*月/g, blank);
    s = s.replace(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2})?\b/gi, blank);
    s = s.replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?(?:,?\s+(?:19|20)\d{2})?\b/gi, blank);

    // 3. 时间（10:30 / 10am / 10点30分）
    s = s.replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*(?:am|pm|a\.m\.|p\.m\.))?\b/gi, blank);
    s = s.replace(/\b(?:[01]?\d|2[0-3])\s*(?:am|pm|a\.m\.|p\.m\.)\b/gi, blank);
    s = s.replace(/(?<!\d)(?:[01]?\d|2[0-3])\s*点(?:\s*[0-5]?\d\s*分?|\s*半|\s*整)?/g, blank);

    // 4. 序号（#1 / #12 / No.3 / Nummer 2 / 第12款 / 2 号 / 行首 1. ）
    s = s.replace(/#\s*\d+\b/g, blank);
    s = s.replace(/\b(?:No|Nr|Nummer|Num)\.?\s*\d+\b/gi, blank);
    s = s.replace(/(?:N°|№)\s*\d+\b/g, blank);
    s = s.replace(/第\s*\d+\s*[个条步项批次排款号位种版轮次]/g, blank);
    s = s.replace(/(?<![\d.])\d{1,3}\s*号(?![\d])/g, blank);
    s = s.replace(/(?:^|\n)[ \t]*\d{1,2}[.)、][ \t]+/g, blank);

    // 5. 带分隔符手机号（7-15 位，已由 extraContacts 覆盖）
    s = s.replace(/(?<![\d.$€£¥￥])(?:\+\d[\d\s\-()]{6,18}\d|\(\d{2,4}\)\s*\d[\d\s\-]{4,14}\d|\d{2,4}[-\s]\d{3,4}[-\s]\d{3,4}(?:[-\s]\d{1,4})?)(?!\d)/g, (m, off, full) => {
      const digits = m.replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15) return m;
      const after = full.slice(off + m.length);
      if (!/[+\-()]/.test(m) && TRAILING_QTY_OR_UNIT.test(after)) return m;
      return blank(m);
    });

    // 6. 字母数字混排订单号 / 运单号 / SKU（如 ORD20261214、SKU-9981）
    s = s.replace(/(?<![A-Za-z0-9.])([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)(?![A-Za-z0-9.])/g, (m) => {
      if (!/[A-Za-z]/.test(m) || !/\d/.test(m)) return m;
      if (KEEP_PREFIX_CURRENCY.test(m) || KEEP_NUM_SUFFIX.test(m) || KEEP_RANGE_SPEC.test(m) || KEEP_DIM.test(m) || KEEP_CURL_HYPHEN.test(m) || KEEP_SPEC_COMPOUND.test(m)) {
        return m;
      }
      return blank(m);
    });

    // 7. 连续 7-15 位手机号 & >=8 位纯数字订单号（前面不带货币且后面不带数量/单位）
    s = s.replace(/(?<![\d.,$€£¥￥])\d{7,}(?![\d.,])/g, (m, off, full) => {
      const after = full.slice(off + m.length);
      if (TRAILING_QTY_OR_UNIT.test(after)) return m;
      return blank(m);
    });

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

    // 前置卷度：D curl / C/CC/D curl / D 卷 / C/CC/D 卷度
    s = s.replace(/(?<![A-Za-z0-9])((?:CC|DD|[JBCMDL])(?:\s*[/,、]\s*(?:CC|DD|[JBCMDL]))*)\s*[-]?\s*(curls?\b|Schwung\b|卷度|卷曲|卷|翘度|翘|弧度)/gi, (m, codes, kw) => {
      pushCodes(codes, kw);
      return blank(m);
    });

    // 后置卷度：curl D / curva C/CC/D / courbure D
    s = s.replace(/\b(curls?|curva|curvatura|courbure|courbe)\s+((?:CC|DD|[JBCMDL])(?:\s*[/,、]\s*(?:CC|DD|[JBCMDL]))*)(?![A-Za-z0-9])/gi, (m, kw, codes) => {
      pushCodes(codes, kw);
      return blank(m);
    });

    return { text: s, tokens };
  }

  function parsePrefixCurrency(before) {
    const m = /(US\$|AU\$|CA\$|\$|€|£|¥|￥|\b(?:USD|EUR|GBP|RMB|CNY))\s*$/i.exec(before);
    if (!m) return '';
    const tok = m[1].toUpperCase();
    if (tok === '$' || tok.endsWith('$') || tok === 'USD') return 'usd';
    if (tok === '€' || tok === 'EUR') return 'eur';
    if (tok === '£' || tok === 'GBP') return 'gbp';
    if (tok === '¥' || tok === '￥' || tok === 'RMB' || tok === 'CNY') return 'cny';
    return '';
  }

  function parseScale(after) {
    const m = /^(?:\s*(千万|百万|十万|亿|億|万|萬|千|百)|\s*([kK])(?![A-Za-z])|\s+(thousand|million)\b)/i.exec(after);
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

  function parseSuffixUnit(after, numStr) {
    // 紧贴的 3D / 10D（不跨空格，避免误抓独立字母 D）
    const dMatch = /^([dD])(?![A-Za-z0-9])/.exec(after);
    if (dMatch && /^\d{1,2}$/.test(numStr)) {
      const n = Number(numStr);
      if (n >= 2 && n <= 30) return { unit: 'd', text: dMatch[1], len: dMatch[0].length };
    }
    // 紧贴的英寸引号 18"
    const quoteMatch = /^"/.exec(after);
    if (quoteMatch) return { unit: 'inch', text: '"', len: 1 };

    // 行业与物理规格单位
    const specMatch = /^\s*(mm\b|毫米|cm\b|厘米|公分|inches\b|inch\b|zoll\b|英寸|寸|%|kg\b|公斤|千克|g\b|克|oz\b|盎司|ml\b|毫升)/i.exec(after);
    if (specMatch) {
      const u = specMatch[1].toLowerCase();
      let unit = '';
      if (u === 'mm' || u === '毫米') unit = 'mm';
      else if (u === 'cm' || u === '厘米' || u === '公分') unit = 'cm';
      else if (u === 'inch' || u === 'inches' || u === 'zoll' || u === '英寸' || u === '寸') unit = 'inch';
      else if (u === '%') unit = '%';
      else if (u === 'kg' || u === '公斤' || u === '千克') unit = 'kg';
      else if (u === 'g' || u === '克') unit = 'g';
      else if (u === 'oz' || u === '盎司') unit = 'oz';
      else if (u === 'ml' || u === '毫升') unit = 'ml';
      return { unit, text: specMatch[1], len: specMatch[0].length };
    }

    // 后置货币
    const curMatch = /^\s*(usd\b|dollars?\b|美元|美金|eur\b|euros?\b|欧元|gbp\b|pounds?\b|英镑|rmb\b|cny\b|人民币|元|块)/i.exec(after);
    if (curMatch) {
      const c = curMatch[1].toLowerCase();
      let unit = '';
      if (c === 'usd' || c.startsWith('dollar') || c === '美元' || c === '美金') unit = 'usd';
      else if (c === 'eur' || c.startsWith('euro') || c === '欧元') unit = 'eur';
      else if (c === 'gbp' || c.startsWith('pound') || c === '英镑') unit = 'gbp';
      else if (c === 'rmb' || c === 'cny' || c === '人民币' || c === '元' || c === '块') unit = 'cny';
      return { unit, text: '', len: curMatch[0].length };
    }

    return { unit: '', text: '', len: 0 };
  }

  function parseLocaleNumber(raw, locale) {
    const s = String(raw || '').trim();
    if (!s) return null;

    // 空格/不换行空格千分位（如 1 500、1\u00a0500,25）
    if (/[ \u00a0\u202f]/.test(s)) {
      const compact = s.replace(/[ \u00a0\u202f]/g, '');
      const hasComma = compact.includes(',');
      const hasDot = compact.includes('.');
      if (hasComma && !hasDot) {
        const v = Number(compact.replace(',', '.'));
        return Number.isFinite(v) ? [v] : null;
      }
      const v = Number(compact.replace(/,/g, ''));
      return Number.isFinite(v) ? [v] : null;
    }

    if (/^\d+$/.test(s)) {
      const v = Number(s);
      return Number.isFinite(v) ? [v] : null;
    }

    const dots = (s.match(/\./g) || []).length;
    const commas = (s.match(/,/g) || []).length;

    // 同时包含点与逗号：看最后一个分隔符
    if (dots > 0 && commas > 0) {
      const lastDot = s.lastIndexOf('.');
      const lastComma = s.lastIndexOf(',');
      if (lastComma > lastDot) {
        // 欧陆格式 1.500,25
        if (!/^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/.test(s)) return null;
        const v = Number(s.replace(/\./g, '').replace(',', '.'));
        return Number.isFinite(v) ? [v] : null;
      }
      // 英美格式 1,500.25
      if (!/^[1-9]\d{0,2}(?:,\d{3})+\.\d+$/.test(s)) return null;
      const v = Number(s.replace(/,/g, ''));
      return Number.isFinite(v) ? [v] : null;
    }

    // 仅有点号
    if (dots > 0) {
      if (dots >= 2) {
        // 多点号：只认三位一组千分位（1.500.000），跳过版本号（1.0.43）
        if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(s)) {
          const v = Number(s.replace(/\./g, ''));
          return Number.isFinite(v) ? [v] : null;
        }
        return null;
      }
      // 单点号：如 1.500
      if (/^[1-9]\d{0,2}\.\d{3}$/.test(s)) {
        const asThousand = Number(s.replace('.', ''));
        const asDecimal = Number(s);
        if (locale.mode === 'euro') return [asThousand];
        if (locale.mode === 'dot') return [asDecimal];
        return [asDecimal, asThousand];
      }
      const v = Number(s);
      return Number.isFinite(v) ? [v] : null;
    }

    // 仅有逗号
    if (commas > 0) {
      if (commas >= 2) {
        if (/^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(s)) {
          const v = Number(s.replace(/,/g, ''));
          return Number.isFinite(v) ? [v] : null;
        }
        return null;
      }
      // 单逗号三位：如 1,500（en/zh 视千分位；西语/欧陆/未知视歧义，两种解释均算一致）
      if (/^[1-9]\d{0,2},\d{3}$/.test(s)) {
        const asThousand = Number(s.replace(',', ''));
        const asDecimal = Number(s.replace(',', '.'));
        if (locale.mode === 'dot') return [asThousand];
        return [asDecimal, asThousand];
      }
      // 其余单逗号（如 2,53、0,07、12,5）一律视小数点
      const v = Number(s.replace(',', '.'));
      return Number.isFinite(v) ? [v] : null;
    }

    return null;
  }

  function cleanFloat(n) {
    return Math.round(n * 1e9) / 1e9;
  }

  function extractNumbers(rawText, lang) {
    const norm = normalizeChars(rawText);
    const locale = resolveLocale(lang, norm);
    const masked = maskNoise(norm);
    const { text: body, tokens: curlTokens } = extractCurls(masked);

    const numRe = locale.spaceThousands
      ? /(?:\b[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+(?:,\d+)?|\d+(?:[.,\u00a0\u202f]\d+)*)/g
      : /(?:\b[1-9]\d{0,2}(?:[\u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)*)/g;

    const rawNums = [];
    for (const m of body.matchAll(numRe)) {
      const numStr = m[0];
      const start = m.index;
      const end = start + numStr.length;
      const before = body.slice(Math.max(0, start - 8), start);
      const after = body.slice(end, end + 24);

      const baseVals = parseLocaleNumber(numStr, locale);
      if (!baseVals || !baseVals.length) continue;

      const prefixCur = parsePrefixCurrency(before);
      const scale = parseScale(after);
      const suffix = parseSuffixUnit(after.slice(scale.len), numStr);

      const unit = suffix.unit || prefixCur;
      const values = baseVals.map((v) => cleanFloat(v * scale.mult));

      // 展示用的精简原文片段
      let display = numStr;
      if (scale.text) display = `${numStr}${scale.text}`;
      if (SPEC_UNITS.has(unit) && suffix.text) {
        const sep = /^[A-Za-z%"″]/.test(suffix.text) ? '' : ' ';
        display = `${display}${sep}${suffix.text}`;
      }

      rawNums.push({
        kind: 'num',
        values,
        unit,
        raw: display,
        numStr,
        scaleLen: scale.len,
        suffixText: suffix.text,
        start,
        end: end + scale.len + suffix.len,
      });
    }

    // 范围与并列单位回传：如 8-15mm、8 到 15 毫米、12 bis 25 mm、8, 10, 12mm
    const RANGE_CONN = /^\s*(?:-|~|to|到|至|bis|和|与|and|、|,|\/)\s*$/i;
    for (let i = rawNums.length - 2; i >= 0; i -= 1) {
      const cur = rawNums[i];
      const next = rawNums[i + 1];
      if (cur.unit === '' && SPEC_UNITS.has(next.unit)) {
        const between = body.slice(cur.end, next.start);
        if (RANGE_CONN.test(between)) {
          cur.unit = next.unit;
          cur.suffixText = next.suffixText;
          if (next.suffixText) {
            const sep = /^[A-Za-z%"″]/.test(next.suffixText) ? '' : ' ';
            cur.raw = `${cur.raw}${sep}${next.suffixText}`;
          }
        }
      }
    }

    // 跳过单个无单位的「1」（因 one / 一个 常译成文字）
    const numTokens = [];
    for (const t of rawNums) {
      if (t.unit === '' && t.values.length === 1 && t.values[0] === 1 && t.scaleLen === 0 && !/[.,]/.test(t.numStr)) {
        continue;
      }
      numTokens.push({ kind: 'num', values: t.values, unit: t.unit, raw: t.raw });
    }

    return [...numTokens, ...curlTokens];
  }

  function valsMatch(aVals, bVals) {
    for (const a of aVals) {
      for (const b of bVals) {
        if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) return true;
      }
    }
    return false;
  }

  function unitsMatch(ua, ub) {
    if (ua === ub) return true;
    // 物理/行业规格单位必须一致（12mm 只能对 12mm / 12毫米，不能对裸 12 或 12cm）
    if (SPEC_UNITS.has(ua) || SPEC_UNITS.has(ub)) return false;
    // 金额货币与裸数值之间按数值比对（如「报价 5」<->「$5」）
    if ((CURRENCY_UNITS.has(ua) || ua === '') && (CURRENCY_UNITS.has(ub) || ub === '')) return true;
    return false;
  }

  function tokensCompatible(a, b) {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'curl') return a.values[0] === b.values[0];
    return unitsMatch(a.unit, b.unit) && valsMatch(a.values, b.values);
  }

  // 二分图最大匹配（Kuhn 算法）：确保含歧义多候选值（如西语 1,500）时总能找到合法全匹配
  function matchTokens(srcTokens, dstTokens) {
    const n = srcTokens.length;
    const m = dstTokens.length;
    const adj = Array.from({ length: n }, (_, i) => {
      const list = [];
      for (let j = 0; j < m; j += 1) {
        if (tokensCompatible(srcTokens[i], dstTokens[j])) list.push(j);
      }
      return list;
    });

    const matchR = new Array(m).fill(-1);
    const matchL = new Array(n).fill(-1);

    // 先做精确无歧义贪心初配，减少递归开销
    for (let i = 0; i < n; i += 1) {
      const a = srcTokens[i];
      if (a.values.length !== 1) continue;
      for (const j of adj[i]) {
        if (matchR[j] === -1 && dstTokens[j].unit === a.unit && dstTokens[j].values.length === 1) {
          matchL[i] = j;
          matchR[j] = i;
          break;
        }
      }
    }

    function dfs(u, seen) {
      for (const v of adj[u]) {
        if (seen[v]) continue;
        seen[v] = 1;
        if (matchR[v] === -1 || dfs(matchR[v], seen)) {
          matchR[v] = u;
          matchL[u] = v;
          return true;
        }
      }
      return false;
    }

    for (let i = 0; i < n; i += 1) {
      if (matchL[i] !== -1) continue;
      dfs(i, new Uint8Array(m));
    }

    const missing = [];
    const extra = [];
    for (let i = 0; i < n; i += 1) if (matchL[i] === -1) missing.push(srcTokens[i].raw);
    for (let j = 0; j < m; j += 1) if (matchR[j] === -1) extra.push(dstTokens[j].raw);
    return { missing, extra };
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
    const srcTokens = extractNumbers(srcText, opts.sourceLang || opts.source || '');
    const dstTokens = extractNumbers(dstText, opts.targetLang || opts.target || '');
    if (!srcTokens.length && !dstTokens.length) return { ok: true, message: '', missing: [], extra: [] };
    const { missing, extra } = matchTokens(srcTokens, dstTokens);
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
