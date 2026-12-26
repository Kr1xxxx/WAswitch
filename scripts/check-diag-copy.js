// 自检：WAswitch #31 设置 › 连接记录 一键复制脱敏诊断信息（纯 Node，零 Electron 依赖）
// 覆盖：
// 1. stripPii 强脱敏对抗矩阵：7–15+ 位裸号、常见分隔手机号、JID/邮箱/@、代理 URL/IPv4/IPv6/端口/账密、
//    Bearer/JWT/Cookie/query 密钥、Windows/Mac/Linux 用户目录与文件名路径；同时保留合法日期时间与短版本号；
// 2. buildDiagReport / buildDiagText 零 PII 注入测试：账号名/备注/手机号/团队实名/代理串/脏 netLog 均零泄露、零中点；
// 3. 20 条上限测试：喂入 35 条 netLog（含首尾脏 PII）仅输出最新 20 条且全部脱敏；
// 4. W1/W2/W4 账号状态与事件中文映射（crashed/crash/crash_stop/hung/blind/down/up/qr/login/exit/exit_fail 等）及 2 位国家码校验；
// 5. 锁屏拦截实测（提取并运行 src/main.js 真实 diag:copy 处理器）：locked / loginLocked / upgradeLocked 三态均返回 { ok: false } 且 0 次写剪贴板、0 次读业务数据；剪贴板异常返回 { ok: false }；
// 6. preload / shell UI 接线与定时器清理守卫断言。
// 运行：node scripts/check-diag-copy.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(root, 'src', 'shell', 'preload.js'), 'utf8');
const shellJs = fs.readFileSync(path.join(root, 'src', 'shell', 'shell.js'), 'utf8');

const {
  MAX_EVENTS,
  stripPii,
  sanitizeCountry,
  accountStatusLabel,
  eventKindLabel,
  buildDiagReport,
  buildDiagText,
} = require('../src/diag-copy');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

// 严格零 PII 断言：用于所有最终输出文本校验
function assertZeroPii(text, forbiddenLiterals = []) {
  assert.strictEqual(typeof text, 'string', '诊断文本应为字符串');
  assert.ok(text.length > 0, '诊断文本不能为空');
  assert.ok(!text.includes('·'), `禁止出现中点「·」：\n${text}`);
  assert.ok(!text.includes('@'), `禁止出现 @ 符号（邮箱/JID/代理鉴权）：\n${text}`);
  assert.ok(!/\d{7,}/.test(text), `禁止出现 7 位及以上连续数字：\n${text}`);

  // 去掉合法的 ISO 时间戳（YYYY-MM-DD HH:MM 或 YYYY-MM-DD HH:MM:SS）后检查分隔手机号
  const noDates = text.replace(/\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\b/g, ' ');
  assert.ok(!/\+\d[\d\s\-().]{6,}\d/.test(noDates), `禁止出现带 + 号的分隔手机号：\n${text}`);
  assert.ok(!/\(\d{2,5}\)[\s\-.]?\d{2,5}[\s\-.]\d{3,5}/.test(noDates), `禁止出现带区号括号的手机号：\n${text}`);
  const sepCandidates = noDates.match(/\b\d{1,6}(?:[\s\-.]\d{2,6}){1,5}\b/g) || [];
  for (const cand of sepCandidates) {
    const digits = cand.replace(/\D/g, '');
    // 排除三段短语义版本号（如 1.0.44、10.10.100、24.10.102、10.0.22631，总位数 < 10）
    const isSemver = /^\d{1,3}\.\d{1,3}\.\d{1,5}$/.test(cand) && digits.length < 10;
    assert.ok(digits.length < 7 || isSemver, `禁止出现分隔手机号/长数字串「${cand}」：\n${text}`);
  }

  // 禁止 IPv4 / IPv6 / host:port / URL 协议
  assert.ok(!/(?<!\d)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}/.test(text), `禁止出现 IPv4：\n${text}`);
  assert.ok(!/\[[0-9a-fA-F:]+\]/.test(text), `禁止出现方括号 IPv6：\n${text}`);
  assert.ok(!/(?:[0-9a-fA-F]{1,4}:){3,}|::[0-9a-fA-F]{1,4}|[0-9a-fA-F]{1,4}::/.test(text), `禁止出现 IPv6：\n${text}`);
  assert.ok(!/\b(?:https?|wss?|socks[45]?h?|ftp|file):\/\//i.test(text), `禁止出现 URL / 代理协议串：\n${text}`);
  assert.ok(!/\b(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}):\d{1,5}\b/i.test(text), `禁止出现 host:port：\n${text}`);

  // 禁止鉴权 Token / JWT / Cookie / 密码参数
  assert.ok(!/\b(?:bearer|basic)\s+\S+/i.test(text), `禁止出现 Bearer/Basic 令牌：\n${text}`);
  assert.ok(!/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/i.test(text), `禁止出现 JWT：\n${text}`);
  assert.ok(!/\b(?:set-)?cookie\s*[:=]/i.test(text), `禁止出现 Cookie：\n${text}`);
  assert.ok(!/\b(?:token|api_?key|secret|password|passwd|pwd|sid)\s*[:=]\s*\S+/i.test(text), `禁止出现密钥/账密参数：\n${text}`);

  // 禁止本机用户目录路径
  assert.ok(!/[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]/i.test(text), `禁止出现 Windows 用户目录路径：\n${text}`);
  assert.ok(!/\/(?:Users|home)\/[^/\s]+/.test(text), `禁止出现 Mac/Linux 用户目录路径：\n${text}`);

  for (const lit of forbiddenLiterals) {
    assert.ok(!text.includes(lit), `禁止出现注入敏感字面量「${lit}」：\n${text}`);
  }
}

// 从 src/main.js 提取 handleShell('diag:copy', ...) 的真实回调函数源码
function extractDiagCopyHandler(src) {
  const marker = "handleShell('diag:copy',";
  const start = src.indexOf(marker);
  assert.ok(start >= 0, "src/main.js 必须注册 handleShell('diag:copy', ...)");
  const fnStart = src.indexOf('async', start);
  const parenStart = src.indexOf('(', start + marker.length);
  const exprStart = fnStart >= 0 && fnStart < parenStart ? fnStart : parenStart;
  const braceStart = src.indexOf('{', parenStart);
  assert.ok(braceStart > parenStart, 'diag:copy 处理器缺少函数体');
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(exprStart, i + 1);
    }
  }
  throw new Error('diag:copy 处理器花括号未闭合');
}

(async () => {
  await test('1. stripPii 强脱敏对抗矩阵：手机号/JID/邮箱/代理/IPv4/IPv6/Token/Cookie/用户路径全清除，保留时间与短版本', async () => {
    const dirty = [
      '裸号 13812345678 短号 1234567 长号 123456789012345 订单 2026121500001234',
      '分隔号 +86 138-1234-5678 和 +1 (415) 555-0199 和 (415) 555-0199 和 138-1234-5678 和 138 1234 5678',
      '欧洲号 +44 7700 900123 与 +49 151 2345 6789 与 +33 6 12 34 56 78 与 415.555.0199',
      'JID 13125550111@c.us 与 55500011122233@lid 邮箱 alice.smith@example.com 裸符号 @someone',
      '代理 socks5://user:pass@1.2.3.4:1080 与 http://admin:secret@proxy.example.com:8080/a?token=xyz&api_key=k999',
      '裸地址 192.168.1.10:7890 与 [2001:db8::1]:1080 与 2001:db8::1 与 fe80::1a2b:3c4d 与 proxy.internal.com:8080',
      '令牌 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      '头信息 Cookie: sid=abc123def; session_id=xyz789 与 Authorization: Basic dXNlcjpwYXNz',
      '路径 C:\\Users\\ZhangWei\\Downloads\\报价单.xlsx 与 C:/Users/alice.chen/AppData/log.txt',
      'Unix 路径 /Users/alex/Downloads/client-invoice.pdf 与 /home/ubuntu/secrets/token.json',
      '保留字段：时间 2026-12-15 04:30:00 版本 1.0.44 系统 10.0.22631',
    ].join('\n');

    const cleaned = stripPii(dirty);
    assertZeroPii(cleaned, [
      '13812345678', '1234567', '123456789012345', '415', '555-0199', '7700', '900123',
      'alice.smith', 'example.com', 'user:pass', 'admin:secret', '1.2.3.4', '192.168.1.10',
      '2001:db8', 'fe80::', 'proxy.internal.com', 'eyJhbGciOi', 'abc123def', 'dXNlcjpwYXNz',
      'ZhangWei', 'alice.chen', 'alex', 'ubuntu', '报价单.xlsx', 'client-invoice.pdf',
    ]);
    assert.ok(cleaned.includes('2026-12-15 04:30:00'), `应保留正常时间戳：\n${cleaned}`);
    assert.ok(cleaned.includes('1.0.44'), `应保留短版本号：\n${cleaned}`);
    assert.ok(cleaned.includes('10.0.22631'), `应保留 Windows 系统版本号：\n${cleaned}`);
  });

  await test('2. buildDiagText 全量 PII 注入对抗：账号名/备注/手机号/团队实名/代理/脏 netLog 零泄露', async () => {
    const report = buildDiagReport({
      version: '1.0.44',
      platform: 'darwin',
      arch: 'arm64',
      release: '24.3.0',
      now: Date.UTC(2026, 11, 15, 4, 30, 0),
      accounts: [
        {
          id: 'acc_secret_13812345678',
          name: '德国客户张三VIP',
          note: '高意向备注+86 138-1234-5678',
          phone: '+86 138-1234-5678',
          teamNote: '团队实名王小明',
          proxy: 'socks5://user:pass@1.2.3.4:1080',
          proxyPassword: 'superSecretPassword',
          exitIp: '203.0.113.42',
          mode: 'web',
          hasProxy: true,
          exitCountry: 'us',
          status: 'ready',
        },
        {
          id: 'acc_lite_2',
          name: '法国客户Sophie',
          note: 'emma@buyer.fr',
          phone: '+33 6 12 34 56 78',
          mode: 'lite',
          hasProxy: false,
          exitCountry: 'INVALID',
          problemKind: 'proxy',
        },
      ],
      netLog: [
        {
          id: 'acc_secret_13812345678',
          at: Date.UTC(2026, 11, 15, 4, 20, 0),
          kind: 'down',
          detail: '客户张伟 socks5://user:pass@1.2.3.4:1080 +1 (415) 555-0199 /Users/alice/报价.pdf',
        },
        {
          id: 'acc_lite_2',
          at: Date.UTC(2026, 11, 15, 4, 25, 0),
          kind: 'exit',
          ms: 13812345678,
        },
        {
          id: 'acc_secret_13812345678',
          at: Date.UTC(2026, 11, 15, 4, 28, 0),
          kind: 'Bearer eyJaaa.bbb.ccc Cookie: sid=secret123',
          detail: 'C:\\Users\\Bob\\secret.docx',
        },
      ],
    });

    assert.strictEqual(report.count, 3, '应保留 3 条事件');
    assert.strictEqual(buildDiagText({
      version: '1.0.44', platform: 'darwin', arch: 'arm64', release: '24.3.0',
      now: Date.UTC(2026, 11, 15, 4, 30, 0), accounts: [], netLog: [],
    }).includes('1.0.44'), true, 'buildDiagText 返回纯文本');

    assertZeroPii(report.text, [
      'acc_secret', '德国客户张三VIP', '高意向备注', '团队实名王小明', 'superSecretPassword',
      '203.0.113.42', '法国客户Sophie', 'buyer.fr', 'INVALID', '客户张伟', '报价.pdf', 'Bob', 'secret.docx',
    ]);
    assert.ok(report.text.includes('账号 1（网页）：正常，代理 有，出口 US'), `账号 1 脱敏摘要错误：\n${report.text}`);
    assert.ok(report.text.includes('账号 2（轻量）：代理不通，代理 无'), `账号 2 脱敏摘要错误：\n${report.text}`);
    assert.ok(!report.text.includes('出口 INVALID'), '非法国家码必须丢弃');
  });

  await test('3. 20 条上限测试：喂入 35 条 netLog（含首尾脏 PII）仅输出最新 20 条且全部脱敏', async () => {
    assert.strictEqual(MAX_EVENTS, 20, 'MAX_EVENTS 必须为 20');
    const baseAt = Date.UTC(2026, 11, 15, 0, 0, 0);
    const logs = [];
    for (let i = 1; i <= 35; i += 1) {
      logs.push({
        id: 'a1',
        at: baseAt + i * 60 * 1000,
        kind: i === 1 ? 'down' : i === 35 ? 'hung' : 'exit',
        ms: i * 10,
        detail: i === 1 ? 'old_head 13812345678 http://u:p@1.2.3.4:8080'
          : i === 18 ? 'mid_dirty alice@corp.com /Users/tom/x.txt'
            : i === 35 ? 'tail_dirty Cookie: sid=xyz999 +86 139-8765-4321' : 'proxy',
      });
    }
    const { text, count } = buildDiagReport({
      version: '1.0.44',
      platform: 'win32',
      arch: 'x64',
      release: '10.0.22631',
      now: baseAt + 40 * 60 * 1000,
      accounts: [{ id: 'a1', mode: 'web', hasProxy: true, status: 'ready' }],
      netLog: logs,
    });
    assert.strictEqual(count, 20, '超过 20 条必须截断为 20 条');
    assertZeroPii(text, ['old_head', 'mid_dirty', 'tail_dirty', 'alice', 'tom', 'xyz999']);
    // 提取事件行
    const eventLines = text.split('\n').filter((l) => l.startsWith('- ') && l.includes('：') && /\d{4}-\d{2}-\d{2}/.test(l));
    assert.strictEqual(eventLines.length, 20, `事件行必须恰好 20 条，实际 ${eventLines.length}`);
    // 最新一条（#35, hung）必须在结果中，最旧一批（#1..#15，用时 10ms..150ms）绝不能在结果中
    assert.ok(eventLines[0].includes('页面卡死'), `最新第 35 条应为页面卡死：\n${eventLines[0]}`);
    assert.ok(text.includes('用时 160 ms'), '第 16 条（最新 20 条边界）应在输出中');
    assert.ok(!text.includes('用时 150 ms') && !text.includes('用时 10 ms'), '第 1–15 条旧记录不应出现在输出中');

    // 倒序输入（模拟 netlog:get 结果）同样精准取最新 20 条
    const rev = buildDiagReport({
      version: '1.0.44',
      platform: 'win32',
      arch: 'x64',
      release: '10.0.22631',
      now: baseAt + 40 * 60 * 1000,
      accounts: [{ id: 'a1', mode: 'web', hasProxy: true, status: 'ready' }],
      netLog: [...logs].reverse(),
    });
    assert.strictEqual(rev.count, 20);
    assert.strictEqual(rev.text, text, '正序/倒序 netLog 输入必须产出一致的最新 20 条诊断文本');

    // 空账号 + 空日志边界
    const diskRep = buildDiagReport({
      version: '1.0.44', platform: 'darwin', arch: 'arm64', accounts: [{ id: 'a1', mode: 'web', status: 'ready' }], netLog: [],
      disk: { queueKb: 5e9, files: 1234, totalMb: 204, maxKb: 1873, over500: 3 },
    }).text;
    const diskLines = diskRep.split('\n');
    const accIdx = diskLines.findIndex((l) => l.startsWith('- 账号 1'));
    const diskIdx = diskLines.indexOf('本机文件：待传文件 999999 KB；译文文件 1234 个，共 204 MB，最大 1873 KB，超过 500 KB 的 3 个');
    assert.ok(accIdx >= 0 && diskIdx > accIdx, `本机文件一行要在账号几行后面、数字封顶 999999：\n${diskRep}`);
    assert.ok(diskIdx < diskLines.findIndex((l) => l.startsWith('最近连接记录')), '本机文件一行在连接记录前面');
    const nullRep = buildDiagReport({ version: '1.0.44', platform: 'darwin', arch: 'arm64', accounts: [], netLog: [], disk: null }).text;
    assert.ok(nullRep.split('\n').includes('本机文件：没量到'), nullRep);
    const empty = buildDiagReport({ version: '1.0.44', platform: 'darwin', arch: 'arm64', accounts: [], netLog: [] });
    assert.strictEqual(empty.count, 0);
    assertZeroPii(empty.text);
    assert.ok(empty.text.includes('账号状态：无') && empty.text.includes('最近连接记录：无'));
  });

  await test('4. W1/W2/W4 状态与事件中文映射及 2 位国家码严格校验', async () => {
    assert.strictEqual(sanitizeCountry('us'), 'US');
    assert.strictEqual(sanitizeCountry(' DE '), 'DE');
    assert.strictEqual(sanitizeCountry('USA'), '');
    assert.strictEqual(sanitizeCountry('12'), '');
    assert.strictEqual(sanitizeCountry('U@'), '');
    assert.strictEqual(sanitizeCountry(''), '');

    assert.strictEqual(accountStatusLabel({ status: 'ready' }), '正常');
    assert.strictEqual(accountStatusLabel({ problemKind: 'proxy', hasProxy: true }), '代理不通');
    assert.strictEqual(accountStatusLabel({ problemKind: 'crash' }), '页面崩溃');
    assert.strictEqual(accountStatusLabel({ problemKind: 'crashed' }), '页面崩溃');
    assert.strictEqual(accountStatusLabel({ problemKind: 'hung' }), '页面卡死');
    assert.strictEqual(accountStatusLabel({ blind: true, status: 'ready' }), '读不到对话');
    assert.strictEqual(accountStatusLabel({ netDown: true, hasProxy: true, online: true }), '代理不通');
    assert.strictEqual(accountStatusLabel({ netDown: true, hasProxy: false, online: true }), '网络不通');
    assert.strictEqual(accountStatusLabel({ netDown: true, hasProxy: true, online: false }), '电脑没网');
    assert.strictEqual(accountStatusLabel({ needsQr: true }), '需扫码');
    assert.strictEqual(accountStatusLabel({ bootQueued: true, status: 'not_loaded' }), '加载中');
    assert.strictEqual(accountStatusLabel({ status: 'loading' }), '加载中');
    assert.strictEqual(accountStatusLabel({ parked: true }), '已停用');
    assert.strictEqual(accountStatusLabel({ status: 'not_loaded', bootQueued: false }), '已停用');

    assert.ok(eventKindLabel({ kind: 'crashed' }).includes('页面崩溃'));
    assert.ok(eventKindLabel({ kind: 'crash' }).includes('页面崩溃'));
    assert.ok(eventKindLabel({ kind: 'crash_stop' }).includes('多次崩溃'));
    assert.ok(eventKindLabel({ kind: 'hung' }).includes('页面卡死'));
    assert.ok(eventKindLabel({ kind: 'blind' }).includes('读不到对话'));
    assert.ok(eventKindLabel({ kind: 'down', detail: 'proxy' }).includes('代理不通'));
    assert.ok(eventKindLabel({ kind: 'down', detail: '电脑没网' }).includes('电脑没网'));
    assert.ok(eventKindLabel({ kind: 'qr' }).includes('扫码'));
    assert.ok(eventKindLabel({ kind: 'up', ms: 120000 }).includes('恢复'));
    assert.ok(eventKindLabel({ kind: 'exit', ms: 320 }).includes('320 ms'));
    assert.ok(eventKindLabel({ kind: 'exit_fail' }).includes('网络检测失败'));
  });

  await test('5. 锁屏拦截与 copyText 复核实测（真实 main.js diag:copy 处理器）：三态锁屏零读业务零写剪贴板，复核失败返 false', async () => {
    const fnCode = extractDiagCopyHandler(mainSrc);

    const runHandler = async ({ locked = false, loginLockedVal = false, upgradeLockedVal = false, copyOk = true, disk = null, lockDuringDisk = false } = {}) => {
      let copyCalls = 0;
      let copyTextArg = '';
      let copyMaxLenArg = null;
      let visibleReads = 0;
      let netLogReads = 0;

      let diskReads = 0;
      const sandbox = {
        uiPrivacyLocked: () => locked || loginLockedVal || upgradeLockedVal,
        diskWatch: {
          forDiag: async () => {
            diskReads += 1;
            if (lockDuringDisk) locked = true; // 等量文件的时候锁了屏
            return disk;
          },
        },
        electronNet: { isOnline: () => true },
        visibleAccounts: () => {
          visibleReads += 1;
          return [
            { id: 'a1', name: '客户张伟', phone: '+86 138-1234-5678', mode: 'web', proxy: 'socks5://u:p@1.2.3.4:1080' },
          ];
        },
        isLite: (acc) => acc.mode === 'lite',
        isParked: () => false,
        isParkedId: () => false,
        problems: new Map(),
        proxyHealth: new Map([['a1', { ok: true, ms: 200, country: 'GB' }]]),
        loginStates: new Map([['a1', 'logged_in']]),
        netDown: new Set(),
        blindWatch: { isBlind: () => false },
        bootQueued: new Set(),
        accountStatus: () => 'ready',
        netLog: {
          load: () => {
            netLogReads += 1;
            return [
              { id: 'a1', at: Date.UTC(2026, 11, 15, 4, 10, 0), kind: 'hung' },
              { id: 'a1', at: Date.UTC(2026, 11, 15, 4, 20, 0), kind: 'blind' },
            ];
          },
        },
        buildDiagReport,
        app: { getVersion: () => '1.0.44' },
        process: { platform: 'darwin', arch: 'arm64' },
        os: { release: () => '24.3.0' },
        Date,
        copyText: async (t, maxLen) => {
          copyCalls += 1;
          copyTextArg = t;
          copyMaxLenArg = maxLen;
          return copyOk;
        },
      };

      const fn = vm.runInNewContext(`(${fnCode})`, sandbox);
      const rawRes = await fn();
      const res = rawRes && typeof rawRes === 'object' ? { ...rawRes } : rawRes;
      return { res, copyCalls, copyTextArg, copyMaxLenArg, visibleReads, netLogReads, diskReads };
    };

    // 三种锁屏态全部严格拒绝且零读取、零调用 copyText
    for (const [label, opts] of [
      ['locked', { locked: true }],
      ['loginLocked', { loginLockedVal: true }],
      ['upgradeLocked', { upgradeLockedVal: true }],
    ]) {
      const r = await runHandler(opts);
      assert.deepStrictEqual(r.res, { ok: false }, `${label} 锁屏必须返回 { ok: false }`);
      assert.strictEqual(r.copyCalls, 0, `${label} 锁屏严禁调用 copyText`);
      assert.strictEqual(r.visibleReads, 0, `${label} 锁屏严禁读取账号数据`);
      assert.strictEqual(r.netLogReads, 0, `${label} 锁屏严禁读取 netLog`);
      assert.strictEqual(r.diskReads, 0, `${label} 锁屏不量本机文件`);
    }

    // 等量本机文件期间锁了屏：不写剪贴板
    const lockedMid = await runHandler({ lockDuringDisk: true });
    assert.deepStrictEqual(lockedMid.res, { ok: false }, '量文件时锁屏必须返回 { ok: false }');
    assert.strictEqual(lockedMid.copyCalls, 0, '量文件时锁屏不写剪贴板');
    assert.strictEqual(lockedMid.visibleReads, 0, '先量文件再读账号：锁了就不读账号');
    assert.strictEqual(lockedMid.netLogReads, 0, '先量文件再读连接记录：锁了就不读');

    // 量到了：诊断里有本机文件那一行；没量到：写「没量到」
    const diskRun = await runHandler({ disk: { queueKb: 3225, files: 1234, totalMb: 204, maxKb: 1873, over500: 3 } });
    assert.strictEqual(diskRun.diskReads, 1);
    assert.ok(diskRun.copyTextArg.includes('本机文件：待传文件 3225 KB；译文文件 1234 个，共 204 MB，最大 1873 KB，超过 500 KB 的 3 个'), diskRun.copyTextArg);
    const noDisk = await runHandler({ disk: null });
    assert.ok(noDisk.copyTextArg.includes('本机文件：没量到'), noDisk.copyTextArg);

    // 剪贴板读回校验失败时返回 { ok: false }，绝不谎报成功
    const failRun = await runHandler({ copyOk: false });
    assert.deepStrictEqual(failRun.res, { ok: false }, 'copyText 读回校验失败必须返回 { ok: false }');
    assert.strictEqual(failRun.copyCalls, 1);
    assert.strictEqual(failRun.copyMaxLenArg, 32000, 'diag:copy 必须传 maxLen = 32000');

    // 正常解锁态通过 copyText 写入脱敏纯文本并返回 { ok: true, count: 2 }，不暴露文本
    const okRun = await runHandler();
    assert.deepStrictEqual(okRun.res, { ok: true, count: 2 }, '解锁正常复制返回 { ok: true, count }');
    assert.strictEqual(okRun.copyCalls, 1, '正常复制只调一次 copyText');
    assert.strictEqual(okRun.copyMaxLenArg, 32000, 'diag:copy 必须传 maxLen = 32000');
    assert.ok(!('text' in okRun.res), 'IPC 返回值不暴露诊断全文');
    assertZeroPii(okRun.copyTextArg, ['客户张伟', '138-1234-5678', '1.2.3.4']);
    assert.ok(okRun.copyTextArg.includes('账号 1（网页）：正常，代理 有，出口 GB'));
    assert.ok(okRun.copyTextArg.includes('页面卡死') && okRun.copyTextArg.includes('读不到对话'));
  });

  await test('6. preload 与 shell UI 接线及守卫断言', async () => {
    assert.ok(/diagCopy:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('diag:copy'\)/.test(preloadSrc),
      'preload.js 必须暴露 diagCopy -> diag:copy');

    const netPageIdx = shellJs.indexOf('function netPage(');
    assert.ok(netPageIdx >= 0, 'shell.js 必须存在 netPage');
    const netSection = shellJs.slice(Math.max(0, netPageIdx - 1800), netPageIdx + 2600);
    assert.ok(netSection.includes('复制诊断信息'), '连接记录页必须包含「复制诊断信息」按钮');
    assert.ok(netSection.includes('已复制'), '连接记录页必须包含「已复制」反馈');
    assert.ok(netSection.includes('2000'), '「已复制」反馈必须在 2 秒后恢复');
    assert.ok(/res\s*&&\s*res\.ok\s*===\s*true/.test(netSection), '仅在返回 ok === true 时才反馈「已复制」');
    assert.ok(netSection.includes('clearTimeout'), '必须清理 2 秒恢复定时器防串态');
    assert.ok(/typeof\s+window\.wa\?\.\s*diagCopy\s*!==\s*'function'|window\.wa\s*&&\s*typeof\s+window\.wa\.diagCopy/.test(netSection),
      '调用 diagCopy 前必须防御替身 preload 缺少该接口');
    assert.ok(!netSection.includes('·'), '连接记录页相关代码禁止使用中点「·」');

    // 确认 render() 在离页/切页签/锁屏时重置诊断复制状态
    const renderIdx = shellJs.indexOf('function render(');
    const renderBlock = shellJs.slice(renderIdx, renderIdx + 2600);
    assert.ok(renderBlock.includes('resetDiagCopy'), 'render() 必须在离页/切页签/锁屏时调用 resetDiagCopy 清理定时器');
  });

  await test('7. [R1 B-2 / B-3 / I-1 / N-1] 零宽/全角/Unicode 邮箱/IPv4-mapped IPv6/高熵密钥/含空格路径/三段版本/原型安全/net_down', async () => {
    // B-2a: 零宽/双向控制符与全角手机号/代理
    const fwCases = [
      ['全角分隔号', '＋８６　１３８－００１３－８０００', ['138', '0013', '8000', '８６']],
      ['全角裸号', '１３８００１３８０００', ['13800138000', '１３８']],
      ['全角括号号', '＋１（４１５）５５５－０１９９ 与 （４１５）５５５－０１９９', ['415', '555', '0199']],
      ['零宽拆号', '138\u200B1234\u200C5678 与 \u202E+86 139-8765-4321\uFEFF', ['138', '1234', '5678', '8765', '4321']],
      ['全角代理 URL', 'ｈｔｔｐ：／／ｕｓｅｒ：ｐａｓｓ＠１．２．３．４：８０８０', ['user', 'pass', '1.2.3.4', '8080']],
    ];
    for (const [label, raw, forb] of fwCases) {
      const out = stripPii(raw);
      assertZeroPii(out, forb);
      assert.ok(out.includes('[已脱敏]'), `${label} 应替换为脱敏标记：${out}`);
    }

    // B-2b: Unicode 邮箱与 user:pass@host
    const uniOut = stripPii('联系 张伟@公司.中国 或 müller@büro.de 或 账号:密码@代理.中国:8080');
    assertZeroPii(uniOut, ['张伟', '公司.中国', 'müller', 'büro.de', '账号:密码', '代理.中国', '8080']);

    // B-2c: IPv4-mapped IPv6
    const v6Out = stripPii('节点 ::ffff:192.0.2.1 与 ::ffff:192.0.2.1:8080 与 [::ffff:192.0.2.1]:8080 与 0:0:0:0:0:ffff:192.0.2.1');
    assertZeroPii(v6Out, ['ffff', '192.0.2.1', '0.2.1', '8080', ']:']);

    // B-2d: 凭据与高熵密钥（并保留合法 ERR_ 错误码）
    const secretOut = stripPii([
      'key=myVal99 app_key=ak_123 client_secret=cs_987 private_key=pk_abc sig=sg_001 signature=sig_999 x-api-key: xak_777',
      'sk-proj1234567890abcdef1234 ghp_1234567890abcdefghij123456 AKIAIOSFODNN7EXAMPLE',
      'hex 0123456789abcdef0123456789abcdef b64 AbCdEf123456GhIjKl7890MnOpQrStUvWx',
      '合法错误 ERR_PROXY_CONNECTION_FAILED',
    ].join('\n'));
    assertZeroPii(secretOut, [
      'myVal99', 'ak_123', 'cs_987', 'pk_abc', 'sg_001', 'sig_999', 'xak_777',
      'sk-proj', 'ghp_12345', 'AKIAIOSFODNN7EXAMPLE',
      '0123456789abcdef0123456789abcdef', 'AbCdEf123456GhIjKl7890MnOpQrStUvWx',
    ]);
    assert.ok(secretOut.includes('ERR_PROXY_CONNECTION_FAILED'), `合法错误码不应误杀：${secretOut}`);

    // B-2e: 分隔手机号增强（前缀下划线、斜杠、括号、单段数字）
    const sepPhoneOut = stripPii('acc_13800-138-000 | tel_1415-555-0123 | +49 (0) 151 / 2345 - 6789 | 138_0013_8000 | 0033 6 12 34 56 78 | 2026-12-15 04:30:00');
    assertZeroPii(sepPhoneOut, ['13800', '1415', '0123', '151', '2345', '6789', '0013', '8000', '0033', '56 78']);
    assert.ok(sepPhoneOut.includes('2026-12-15 04:30:00'), `应继续保留合法 ISO 时间：${sepPhoneOut}`);

    // B-2f: 字典原型链防御
    assert.strictEqual(accountStatusLabel({ problemKind: 'toString' }), '异常');
    assert.strictEqual(accountStatusLabel({ status: 'constructor' }), '异常');
    assert.strictEqual(eventKindLabel({ kind: 'down', detail: 'toString' }), '连不上');
    assert.strictEqual(eventKindLabel({ kind: 'down', detail: '__proto__' }), '连不上');

    // B-3 + R2 Important-1: 本机路径含空格用户名、file:// 前缀、混斜杠、sqlite/wal 扩展名与大写 /USERS/ 完整脱敏，同时保留后续正文
    const pathCases = [
      ['Mac 空格用户名', '打开 /Users/Zhang Wei/Desktop/报价单.pdf 失败，请重试', ['Zhang Wei', 'Zhang', 'Wei', 'Desktop', '报价单.pdf'], '失败，请重试'],
      ['Win 空格用户名', '保存 C:\\Users\\Zhang Wei\\Desktop\\报价单.pdf 失败，请重试', ['Zhang Wei', 'Zhang', 'Wei', 'Desktop', '报价单.pdf'], '失败，请重试'],
      ['Mac Application Support', '读取 /Users/张伟/Library/Application Support/WAswitch/team.json 出错', ['张伟', 'Library', 'Application Support', 'WAswitch', 'team.json'], '出错'],
      ['Linux 空格用户名', '拒绝 /home/zhang wei/secrets/id_rsa 权限', ['zhang wei', 'zhang', 'wei', 'secrets', 'id_rsa'], '权限'],
      ['R2 Mac file:// 含空格路径', 'ERR file:///Users/Zhang Wei/Desktop/报价单.pdf load failed', ['file://', 'Zhang', 'Wei', 'Desktop', '报价单.pdf'], 'load failed'],
      ['R2 Win file:// 含空格路径', 'ERR file:///C:/Users/Zhang Wei/Desktop/client quote 2026.pdf load failed', ['file://', 'C:', 'Zhang', 'Wei', 'client', 'quote', '2026.pdf'], 'load failed'],
      ['R2 Win 混斜杠无扩展名', 'ENOENT C:\\Users\\Zhang Wei/Desktop/报价单', ['C:', 'Zhang', 'Wei', 'Desktop', '报价单'], 'ENOENT [路径已脱敏]'],
      ['R2 sqlite 6+ 位扩展名', 'SQLITE_CANTOPEN: /Users/Zhang Wei/Library/Application Support/WAswitch/chat cache.sqlite unable to open', ['Zhang', 'Wei', 'Application Support', 'cache.sqlite'], 'unable to open'],
      ['R2 db-wal 连字符扩展名', 'SQLITE_BUSY: /Users/Zhang Wei/WAswitch/chat cache.db-wal unable to open', ['Zhang', 'Wei', 'cache.db-wal'], 'unable to open'],
      ['R2 db-shm 与 sqlite-journal', 'ERR /Users/Zhang Wei/chat cache.db-shm 和 /Users/Zhang Wei/chat cache.sqlite-journal failed', ['Zhang', 'Wei', 'cache.db-shm', 'cache.sqlite-journal'], 'failed'],
      ['R2 大写 /USERS/ 路径', 'ENOENT /USERS/Zhang Wei/Desktop/报价单.pdf failed', ['USERS', 'Zhang', 'Wei', 'Desktop', '报价单.pdf'], 'failed'],
    ];
    for (const [label, raw, forb, keep] of pathCases) {
      const out = stripPii(raw);
      assertZeroPii(out, forb);
      assert.ok(out.includes('[路径已脱敏]'), `${label} 必须替换为 [路径已脱敏]：${out}`);
      assert.ok(out.includes(keep), `${label} 不得吞掉路径后的正常句子「${keep}」：${out}`);
    }
    // 确认 http(s):// 含 /Users/ 仍整条脱敏为 [已脱敏] 不被误切成局部路径
    const httpWithUsers = stripPii('GET https://admin:secret@proxy.example.com:8080/Users/Zhang/file.pdf ok');
    assertZeroPii(httpWithUsers, ['admin', 'secret', 'proxy.example.com', '8080', 'Zhang', 'file.pdf']);
    assert.ok(httpWithUsers.includes('[已脱敏]') && httpWithUsers.includes('ok'), `普通 URL 应整条脱敏并保留后续正文：${httpWithUsers}`);

    // I-1: 保留合法三段软件版本与内核版本，同时保持模板中文标点
    const verRep = buildDiagReport({
      version: '10.10.100',
      platform: 'darwin',
      arch: 'arm64',
      release: '24.10.102',
      now: Date.UTC(2026, 11, 15, 4, 30, 0),
      accounts: [{ id: 'a1', mode: 'web', hasProxy: true, exitCountry: 'DE', status: 'ready' }],
      netLog: [{ id: 'a1', at: Date.UTC(2026, 11, 15, 4, 29, 0), kind: 'net_down', detail: 'proxy' }],
    });
    assertZeroPii(verRep.text);
    assert.ok(verRep.text.includes('软件版本：10.10.100'), `不应误杀合法三段软件版本 10.10.100：\n${verRep.text}`);
    assert.ok(verRep.text.includes('系统环境：darwin arm64（24.10.102）'), `不应误杀合法三段内核版本 24.10.102：\n${verRep.text}`);
    assert.ok(verRep.text.includes('账号 1（网页）：正常，代理 有，出口 DE'), `模板中文标点必须保持完整：\n${verRep.text}`);
    // N-1: net_down 映射
    assert.strictEqual(eventKindLabel({ kind: 'net_down', detail: 'proxy' }), '连不上（代理不通）');
    assert.ok(verRep.text.includes('连不上（代理不通）'), `net_down 事件应映射为连不上（代理不通）：\n${verRep.text}`);
  });

  await test('8. [R1 B-1] 100KB 极端恶意输入 ReDoS 压测（无 O(N^2) 回溯，全员线性耗时）', async () => {
    const limitMs = 20; // 100KB 要是平方级回溯，得好几秒；一般 1 到 9ms
    // 预热 V8 JIT（含全角与多符号路径）
    stripPii('warmup １２３４ 13812345678 alice@example.com /Users/a b/c.txt ::ffff:192.0.2.1 a:a:');
    const payloads = [
      ['100KB 重复数字', '1'.repeat(100000)],
      ['100KB 点号', '.'.repeat(100000)],
      ['100KB 12. 重复', '12.'.repeat(33333)],
      ['100KB a. 重复+!', `${'a.'.repeat(50000)}!`],
      ['100KB 冒号', ':'.repeat(100000)],
      ['100KB a: 重复', 'a:'.repeat(50000)],
      ['100KB 斜杠', '/'.repeat(100000)],
      ['100KB /Users/ 空格段', `/Users/${'a '.repeat(50000)}`],
      ['100KB C:\\Users\\ 空格段', `C:\\Users\\${'a '.repeat(50000)}`],
      ['100KB 连续 @', '@'.repeat(100000)],
      ['100KB a 重复+!', `${'a'.repeat(100000)}!`],
      ['100KB a@ 重复', 'a@'.repeat(50000)],
      ['100KB Users/a 重复', 'Users/a '.repeat(12500)],
      ['100KB token= 重复', 'token='.repeat(16666)],
      ['100KB eyJ+a', `eyJ${'a'.repeat(100000)}`],
      ['100KB 全角数字', '１２３４'.repeat(25000)],
      ['100KB 12- 重复+a', `${'12-'.repeat(33333)}a`],
      ['100KB R2 a:b@[ 重复', 'a:b@['.repeat(20000)],
      ['100KB R2 (12)长数字重复', '(12)1234567890123456789012345'.repeat(3448)],
      ['100KB R2 file:///Users/ 空格段', `file:///Users/${'a '.repeat(50000)}`],
    ];
    for (const [label, input] of payloads) {
      let out;
      // 跑 3 次取最快的：机器忙时单次会慢好几倍
      const ms = Math.min(...[1, 2, 3].map(() => {
        const t0 = process.hrtime.bigint();
        out = stripPii(input);
        return Number(process.hrtime.bigint() - t0) / 1e6;
      }));
      console.log(`  [ReDoS 100KB] ${label}: ${ms.toFixed(2)}ms (outLen=${out.length})`);
      assert.ok(ms < limitMs, `${label} 耗时 ${ms.toFixed(2)}ms 超过上限 ${limitMs}ms`);
      assert.ok(!out.includes('@'), `${label} 输出不得残留 @`);
      assert.ok(out.length <= input.length + 64, `${label} 输出异常膨胀：${out.length}`);
    }
  });

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
