// 自检：聊天完整同步第一步只读探测（纯 Node，零 Electron 弹窗）
// 覆盖：
// 1. 三重脱敏正则全矩阵验证（log-upload.js / 服务端增强 scrubLine / diag-copy.js stripPii）100% 原样保留；
// 2. 零泄露与反例测试（欧美虚构 PII、超大主日志 > 600KB、跨 5 天无本地日志文件仍尾部保留）；
// 3. 一对一过滤、text_plain/plain_other/enc/e2e/opaque 分类、95% 明文多数判定与复合键解析；
// 4. 主进程门控状态机（lastOkAt=0 阻断、冷启动 120s、parked 不唤醒、单号隔离、片间让步中止、
//    personChanged/onLogout 删盘、resume/unlock 60s 冷却、版本/7 天上限、6 小时重试冷却、wc 60s 超时退避）；
// 5. wa-page.js runIsolated observe:false 零接触 hangGuard，及 main.js / log-watchdog.js 接线断言。
// 运行：node scripts/check-sync-probe.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const logUpload = require('../src/log-upload');
const diagCopy = require('../src/diag-copy');
const waPage = require('../src/wa-page');
const probePage = require('../src/sync-probe-page');
const syncProbeMod = require('../src/sync-probe');

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const watchdogSrc = fs.readFileSync(path.join(root, 'src', 'log-watchdog.js'), 'utf8');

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

// 服务端增强 scrubLine（对齐 device-logs.mjs：客户端规则 + RE_URL_CRED_SLASH + 含 ? 词条 pathQuery）
const SRV_RE_URL_CRED_SLASH = /\b([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/?#:@]{1,128}:[^\s?#]{1,256}@(?=[A-Za-z0-9[])/gi;
function serverScrubLine(line) {
  let s = logUpload.scrubLine(line);
  s = s.replace(SRV_RE_URL_CRED_SLASH, `$1${logUpload.HIDDEN}@`);
  // 模拟服务端 pathQuery：任意含 ? 的非空白片段截去查询串
  s = s.replace(/([^\s"'<>]*)\?[^\s"'<>]*/g, '$1');
  return s.length > logUpload.LINE_MAX ? s.slice(0, logUpload.LINE_MAX) : s;
}

(async () => {
  await test('1. 三重脱敏正则全矩阵 100% 逐字节零损通过（12 种 why / 5 种 way / 全部元数据 / 百万逗号分隔）', async () => {
    const whys = ['ok', 'parked', 'no_login', 'no_db', 'bad_schema', 'no_sample', 'no_key', 'key_locked', 'dec_fail', 'idb_err', 'timeout', 'aborted'];
    const ways = ['plain', 'ck_nonext', 'ck_ext', 'raw_k', 'none'];
    const dbsList = ['none', 'ms', 'ms,wc', 'ms,wc,ss', 'ms,wc,ss,opfs'];
    const msStList = ['none', 'c', 'm', 'c,m', 'c,m,l'];
    const shapes = ['str_body', 'ab_body', 'obj_enc', 'b64_like', 'opaque', 'none'];
    const keysList = ['none', 'gcm1', 'other2', 'gcm1,other2', 'gcm12,other3'];
    const counts = [0, 142, 38420, 999999, 1000000, 1234567, 12345678];
    const mins = ['2023-08-14', '2021-05-03', 'none'];

    assert.strictEqual(syncProbeMod.fmtCount(0), '0');
    assert.strictEqual(syncProbeMod.fmtCount(38420), '38420');
    assert.strictEqual(syncProbeMod.fmtCount(999999), '999999');
    assert.strictEqual(syncProbeMod.fmtCount(1000000), '1,000,000');
    assert.strictEqual(syncProbeMod.fmtCount(1234567), '1,234,567');
    assert.strictEqual(syncProbeMod.fmtCount(12345678), '12,345,678');

    for (const w of whys) {
      assert.ok(w.length <= 10, `why 超长：${w}`);
      assert.ok((`why=${w}`).length <= 14, `why= 段超长：${w}`);
    }

    let checked = 0;
    for (let i = 0; i < whys.length; i += 1) {
      const why = whys[i];
      for (const way of ways) {
        for (const dbs of dbsList) {
          for (const shape of shapes) {
            const c = counts[(checked) % counts.length];
            const ms_st = msStList[(checked) % msStList.length];
            const keys = keysList[(checked) % keysList.length];
            const min = mins[(checked) % mins.length];
            const m1 = why === 'ok' ? 'ok' : 'fail';
            const state = (why === 'parked' || why === 'no_login') ? 'skip' : 'ok';
            const cap = checked % 7 === 0;
            const line = syncProbeMod.formatAccountLine({
              slot: syncProbeMod.slotOf(`acc-${checked}`),
              state,
              chats: c,
              msgs: c,
              plain: m1 === 'ok' ? c : 0,
              enc: m1 === 'ok' ? 0 : c,
              e2e: 12,
              opaque: shape === 'opaque' ? c : 0,
              nonempty: m1 === 'ok' ? c : 0,
              empty: m1 === 'ok' ? 0 : c,
              min,
              m1,
              why,
              way,
              dbs,
              ms_st,
              shape,
              keys,
              cap,
            }, '2026-12-16');

            assert.ok(!line.includes('\u00b7'), `禁止中点：${line}`);
            assert.ok(line.length < logUpload.LINE_MAX, `单行超 500 字：${line.length}`);
            for (const tok of line.split(' ')) {
              assert.ok(tok.length < 24, `单段 token >= 24 字可能触 RE_TOKEN：${tok}`);
            }
            assert.strictEqual(logUpload.scrubLine(line), line, `客户端 scrubLine 改动了探测行：\n原：${line}\n新：${logUpload.scrubLine(line)}`);
            assert.strictEqual(serverScrubLine(line), line, `服务端 scrubLine 改动了探测行：\n原：${line}\n新：${serverScrubLine(line)}`);
            assert.strictEqual(diagCopy.stripPii(line), line, `diag-copy stripPii 改动了探测行：\n原：${line}\n新：${diagCopy.stripPii(line)}`);
            checked += 1;
          }
        }
      }
    }
    assert.ok(checked >= 1800, `全矩阵组合数不足：${checked}`);

    const sumLine = syncProbeMod.formatSummaryLine([
      { state: 'ok', m1: 'ok', chats: 142, msgs: 38420, plain: 38420, enc: 0, e2e: 0, opaque: 0, nonempty: 29100, empty: 9320, min: '2023-08-14', cap: false },
      { state: 'ok', m1: 'fail', chats: 890, msgs: 1234567, plain: 0, enc: 1234567, e2e: 12, opaque: 1234567, nonempty: 0, empty: 1234567, min: '2021-05-03', cap: true },
      { state: 'skip', m1: 'fail', chats: 0, msgs: 0, plain: 0, enc: 0, e2e: 0, opaque: 0, nonempty: 0, empty: 0, min: 'none', cap: false },
    ], '2026-12-16');
    assert.ok(sumLine.startsWith('[sync-probe-sum] v=1 web=3 ok=2 skip=1 '));
    assert.ok(sumLine.includes('msgs=1,272,987'));
    assert.ok(sumLine.includes('min=2021-05-03'));
    assert.ok(sumLine.includes('m1_ok=1 m1_fail=1 at=2026-12-16 cap=1'));
    assert.strictEqual(logUpload.scrubLine(sumLine), sumLine);
    assert.strictEqual(serverScrubLine(sumLine), sumLine);
    assert.strictEqual(diagCopy.stripPii(sumLine), sumLine);
  });

  await test('2. 零泄露反例、collect() 跨天与超大主日志 (>600KB) 尾部强制保留、diag-copy 复检', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-probe-unit-'));
    try {
      const logDir = path.join(tmp, 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const probeFile = path.join(tmp, syncProbeMod.STATE_FILE);
      const summaryLines = [
        '[sync-probe] v=1 slot=a3f9c2 state=ok chats=142 msgs=1,234,567 plain=1,234,567 enc=0 e2e=0 opaque=0 nonempty=1,200,000 empty=34,567 min=2023-08-14 m1=ok why=ok way=plain dbs=ms,wc ms_st=c,m,l shape=str_body keys=gcm1 at=2026-12-16',
        '[sync-probe-sum] v=1 web=1 ok=1 skip=0 chats=142 msgs=1,234,567 plain=1,234,567 enc=0 e2e=0 opaque=0 nonempty=1,200,000 empty=34,567 min=2023-08-14 m1_ok=1 m1_fail=0 at=2026-12-16',
      ];
      fs.writeFileSync(probeFile, JSON.stringify({ v: 1, memberHash: '8f2a1c90', doneVersion: '1.0.45', doneAt: Date.UTC(2026, 11, 11), summaryLines }), { mode: 0o600 });

      // 场景 A：5 天后本地两天日志文件都不存在，collect() 仍稳定带上尾部探测摘要
      const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
      const crossDay = logUpload.collect({ dir: logDir, now: nowMs, reason: 'requested', meta: { app_version: '1.0.45', platform: 'darwin', arch: 'arm64' }, probeFile });
      assert.ok(crossDay.endsWith(summaryLines.join('\n')), `跨天 collect 必须在尾部保留探测摘要：\n${crossDay.slice(-500)}`);

      // 场景 B：当天主日志超过 600KB（含虚构欧美敏感串），collect() 仍严格 <= 200KB 且尾部完整保留摘要且零泄露
      const secrets = ['+4915112345678', 'emma.schneider@example.de', '/Users/emma/Desktop/quote.pdf', 'tok_AbCdEf1234567890GhIjKlMnOpQr'];
      const noiseLine = `2026-12-16T10:00:00.000Z [log] worker tick ${secrets.join(' ')} padding-xxxxxxxxxxxxxxxxxxxxxxxx\n`;
      const todayFile = path.join(logDir, logUpload.logName(nowMs));
      fs.writeFileSync(todayFile, noiseLine.repeat(4500));
      assert.ok(fs.statSync(todayFile).size > 600 * 1024, '主日志应大于 600KB');

      const bigCollected = logUpload.collect({ dir: logDir, now: nowMs, reason: 'requested', meta: { app_version: '1.0.45', platform: 'darwin', arch: 'arm64' }, probeFile });
      const body = logUpload.buildBody('requested', { app_version: '1.0.45', platform: 'darwin', arch: 'arm64' }, bigCollected);
      assert.ok(Buffer.byteLength(JSON.stringify(body)) <= logUpload.MAX_BODY_BYTES, '请求体不得超 256KB');
      assert.ok(bigCollected.endsWith(summaryLines.join('\n')), '超大主日志下探测摘要必须完整保留在末尾');
      for (const bad of ['4915112345678', 'emma.schneider', '/Users/emma/', 'tok_AbCdEf1234567890GhIjKlMnOpQr']) {
        assert.ok(!bigCollected.includes(bad), `主日志未脱敏干净：${bad}`);
      }

      // 场景 C：probeFile 中混入意外脏串时，collect() 也会再跑 scrub() 且截断至 <= 4KB
      const dirtyProbeFile = path.join(tmp, 'dirty-probe.json');
      const dirtyLines = [
        ...summaryLines,
        'accidental +4915112345678 emma@example.de /Users/emma/x',
        ...Array.from({ length: 40 }, (_, idx) => `[sync-probe] v=1 slot=0000${String(idx).padStart(2, '0')} pad=${'a'.repeat(120)}`),
      ];
      fs.writeFileSync(dirtyProbeFile, JSON.stringify({ v: 1, summaryLines: dirtyLines }));
      const dirtyOut = logUpload.collect({ dir: logDir, now: nowMs, reason: 'requested', meta: { app_version: '1.0.45' }, probeFile: dirtyProbeFile });
      assert.ok(!dirtyOut.includes('4915112345678') && !dirtyOut.includes('/Users/emma/'), 'probeFile 也必须过 scrub()');
      const tailOnly = dirtyOut.slice(dirtyOut.lastIndexOf('[sync-probe]'));
      assert.ok(Buffer.byteLength(tailOnly) <= 4 * 1024 + 512, 'probe 尾部总预算应受 4KB 上限约束');

      // 场景 D：diag-copy buildDiagReport 附带 probeLines 并通过 stripPii 零损保留
      const diag = diagCopy.buildDiagReport({
        version: '1.0.45',
        platform: 'darwin',
        arch: 'arm64',
        now: nowMs,
        accounts: [{ id: 'acc-1', mode: 'web', status: 'ready' }],
        netLog: [],
        probeLines: [...summaryLines, 'dirty Emma +4915112345678 SECRET_TEXT'],
      });
      assert.ok(diag.text.includes(summaryLines[0]), 'diag-copy 必须保留 [sync-probe] 摘要行');
      assert.ok(diag.text.includes(summaryLines[1]), 'diag-copy 必须保留 [sync-probe-sum] 摘要行');
      assert.ok(!diag.text.includes('4915112345678'), 'diag-copy 必须对 probeLines 跑 stripPii');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('3. 分类口径、纯 Base64 排除、e2e 与 opaque 规则及 95% 明文多数判定', async () => {
    // 1v1 vs 群/广播/频道
    assert.strictEqual(probePage.classifyJid('4915112345678@c.us'), 'dm');
    assert.strictEqual(probePage.classifyJid('4915112345678:12@s.whatsapp.net'), 'dm');
    assert.strictEqual(probePage.classifyJid('271828182845@lid'), 'dm');
    assert.strictEqual(probePage.classifyJid('120363000000000001@g.us'), 'exclude');
    assert.strictEqual(probePage.classifyJid('status@broadcast'), 'exclude');
    assert.strictEqual(probePage.classifyJid('12345678@newsletter'), 'exclude');

    // 纯 Base64 密文识别
    assert.strictEqual(probePage.isStrictBase64('QWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY='), true);
    assert.strictEqual(probePage.isStrictBase64('Hello Emma, sending the invoice today!'), false);
    assert.strictEqual(probePage.isStrictBase64('ShortBase64=='), false);

    // classifyMessage 白名单验证
    const dmKey = 'false_4915112345678@c.us_MSG001';
    assert.deepStrictEqual(
      probePage.classifyMessage({ id: dmKey, type: 'chat', body: 'Hello from Berlin', t: 1700000000 }, dmKey).kind,
      'text_plain',
    );
    assert.strictEqual(
      probePage.classifyMessage({ id: dmKey, type: 'chat', body: 'QWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY=', t: 1700000000 }, dmKey).kind,
      'enc',
    );
    assert.strictEqual(
      probePage.classifyMessage({ id: dmKey, type: 'ptt', body: 'ignored', t: 1700000000 }, dmKey).kind,
      'plain_other',
    );
    assert.strictEqual(
      probePage.classifyMessage({ id: dmKey, type: 'image', body: 'thumb', t: 1700000000 }, dmKey).kind,
      'plain_other',
    );
    assert.strictEqual(
      probePage.classifyMessage({ id: dmKey, type: 'ciphertext', body: '', t: 1700000000 }, dmKey).kind,
      'e2e',
    );
    assert.strictEqual(
      probePage.classifyMessage({ id: 'false_120363000000000001@g.us_M1_49151@c.us', type: 'chat', body: 'group hi', t: 1700000000 }, 'false_120363000000000001@g.us_M1').kind,
      'skip',
    );
    assert.strictEqual(
      probePage.classifyMessage({ chatId: '4915112345678@c.us', author: '4915112345678@c.us', type: 'chat', body: 'grp', t: 1700000000 }, 'bare-1').kind,
      'skip',
    );
    assert.strictEqual(
      probePage.classifyMessage({ chatId: '4915112345678@c.us', isGroup: true, type: 'chat', body: 'grp', t: 1700000000 }, 'bare-2').kind,
      'skip',
    );
    // opaque 整条加密记录（无外层明文 JID）不丢弃，归入 opaque 并标记 sample=true
    const opq1 = probePage.classifyMessage({ iv: new Uint8Array(12), ciphertext: new Uint8Array(40) }, 'bare-enc-1');
    assert.strictEqual(opq1.kind, 'opaque');
    assert.strictEqual(opq1.sample, true);
    assert.strictEqual(opq1.shape, 'opaque');
    const opq2 = probePage.classifyMessage(new Uint8Array(48), 1001);
    assert.strictEqual(opq2.kind, 'opaque');
    assert.strictEqual(opq2.sample, true);

    // 95% 多数占比判定
    assert.strictEqual(probePage.isMajorityPlain(95, 5), true);
    assert.strictEqual(probePage.isMajorityPlain(94, 6), false);
    assert.strictEqual(probePage.isMajorityPlain(0, 0), false);
    assert.strictEqual(probePage.isMajorityPlain(10, 0), true);
  });

  await test('4. wa-page.js runIsolated observe:false 零干扰 isolatedObserver (hangGuard)', async () => {
    const events = [];
    waPage.setIsolatedObserver({
      onTimeout: (_wc, caller) => events.push(`timeout:${caller}`),
      onSuccess: (_wc, caller) => events.push(`success:${caller}`),
    });
    try {
      const okWc = {
        isDestroyed: () => false,
        executeJavaScriptInIsolatedWorld: async () => 42,
      };
      const r1 = await waPage.runIsolated(okWc, '42', { timeout: 100, caller: 'probe_ok', observe: false });
      assert.strictEqual(r1.ok, true);
      assert.strictEqual(r1.value, 42);
      assert.strictEqual(events.length, 0, `observe:false 成功时不得通知 observer：${events}`);

      const hangWc = {
        isDestroyed: () => false,
        executeJavaScriptInIsolatedWorld: () => new Promise(() => {}),
      };
      const r2 = await waPage.runIsolated(hangWc, 'hang', { timeout: 30, caller: 'probe_hang', observe: false });
      assert.strictEqual(r2.ok, false);
      assert.strictEqual(r2.timeout, true);
      assert.strictEqual(events.length, 0, `observe:false 超时时不得通知 observer：${events}`);

      // 默认 observe:true 保持原有行为
      await waPage.runIsolated(okWc, '42', { timeout: 100, caller: 'normal_ok' });
      await waPage.runIsolated(hangWc, 'hang', { timeout: 30, caller: 'normal_hang' });
      assert.deepStrictEqual(events, ['success:normal_ok', 'timeout:normal_hang']);
    } finally {
      waPage.setIsolatedObserver(null);
    }
  });

  await test('5. 主进程编排器门控、单号隔离、片间中止、换人/退登删盘、休眠冷却与退避（假时钟）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-probe-host-'));
    try {
      const stateFile = path.join(tmp, syncProbeMod.STATE_FILE);
      let nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
      let uptimeS = 200;
      let idleS = 120;
      let lastTypedAt = 0;
      let winFocused = true;
      let pageName = 'account';
      let teamEnrolled = true;
      let upgradeLockedVal = false;
      let teamSynced = true;
      let teamLastOkAt = 0; // 先测 lastOkAt=0（即便 synced=true）必须阻断！
      let member = 'alex.mueller@example.de';
      let appVersion = '1.0.45';
      const logs = [];
      const calls = [];
      const wcA = { id: 'wcA', isDestroyed: () => false, isLoading: () => false };
      const wcB = { id: 'wcB', isDestroyed: () => false, isLoading: () => false };
      const wcParked = { id: 'wcParked', isDestroyed: () => false, isLoading: () => false };
      let accounts = [
        { id: 'acc-parked', name: 'Emma Parked', phone: '+4915112345678', mode: 'web', parked: true },
        { id: 'acc-loading', name: 'Hans Loading', mode: 'web', loading: true },
        { id: 'acc-qr', name: 'Klaus QR', mode: 'web', login: 'needs_qr' },
        { id: 'acc-ok', name: 'Lukas Good', mode: 'web', login: 'logged_in', wc: wcB },
        { id: 'acc-lite', name: 'Lite Ignored', mode: 'lite' },
      ];
      let scriptBehavior = async (wc, opts) => {
        calls.push({ wcId: wc.id, action: opts.action, observe: opts.observe });
        if (opts.action === 'init') return { ok: true, value: { done: false, stage: 'chat', dbs: 'ms,wc', ms_st: 'c,m,l', keys: 'none' } };
        if (opts.action === 'step') {
          return {
            ok: true,
            value: {
              done: true, m1: 'ok', why: 'ok', way: 'plain',
              chats: 15, msgs: 320, plain: 320, enc: 0, e2e: 2, opaque: 0, nonempty: 280, empty: 40,
              min: '2024-03-01', dbs: 'ms,wc', ms_st: 'c,m,l', shape: 'str_body', keys: 'none', cap: false,
            },
          };
        }
        return { ok: true, value: { done: true, why: 'aborted' } };
      };

      const makeProbe = () => syncProbeMod.createSyncProbe({
        file: stateFile,
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => uptimeS,
        appVersion: () => appVersion,
        isTeamReady: () => teamEnrolled && !upgradeLockedVal && teamLastOkAt > 0,
        getMember: () => member,
        isGlobalBusy: () => false,
        isWindowFocused: () => winFocused,
        isLocked: () => false,
        getPage: () => pageName,
        getSystemIdleTime: () => idleS,
        getLastTypedAt: () => lastTypedAt,
        getWebAccounts: () => accounts.filter((a) => a.mode !== 'lite'),
        isParked: (acc) => !!acc.parked,
        getLoginState: (id) => (accounts.find((a) => a.id === id)?.login || 'unknown'),
        getWebContents: (id) => {
          const a = accounts.find((x) => x.id === id);
          if (!a || a.loading) return null;
          return a.wc || null;
        },
        isAccountBusy: (id) => !!accounts.find((a) => a.id === id)?.loading,
        runPageAction: (wc, payload, opts) => scriptBehavior(wc, { ...payload, ...opts }),
        log: (line) => logs.push(line),
      });

      const probe = makeProbe();

      // 5a: team.state.lastOkAt === 0（即使 team.synced === true）绝不执行
      assert.strictEqual(teamSynced, true);
      await probe.tick();
      assert.strictEqual(calls.length, 0, 'lastOkAt === 0 时必须严格阻断');

      // 5b: 开机 < 120s 阻断
      teamLastOkAt = nowMs - 1000;
      uptimeS = 60;
      await probe.tick();
      assert.strictEqual(calls.length, 0, 'uptime < 120s 时必须阻断');

      // 5c: resume / unlock-screen 后 60s 冷却阻断
      uptimeS = 200;
      probe.noteResume();
      nowMs += 30 * 1000;
      await probe.tick();
      assert.strictEqual(calls.length, 0, 'resume/unlock 后未满 60s 必须阻断');

      // 5d: 满 60s 后执行：parked 记 why=parked 不唤醒、loading/needs_qr 仅跳过不连坐好号 acc-ok
      nowMs += 35 * 1000;
      await probe.tick();
      assert.ok(calls.some((c) => c.wcId === 'wcB' && c.observe === false), '好号 wcB 应被探测且 observe:false');
      assert.ok(!calls.some((c) => c.wcId === 'wcParked'), 'parked 号绝不能被唤醒或调用');
      assert.ok(logs.some((l) => l.includes('why=parked')), 'parked 号应记录 why=parked');
      assert.ok(logs.some((l) => l.includes('why=no_login')), 'needs_qr 号应记录 why=no_login');
      assert.ok(logs.some((l) => l.includes('m1=ok why=ok way=plain')), '好号应产出 m1=ok why=ok way=plain');
      assert.ok(logs.some((l) => l.startsWith('[sync-probe-sum]')), '应输出全设备汇总行');
      assert.ok(fs.existsSync(stateFile), '应原子落盘 sync-probe.json');
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(stateFile).mode & 0o777, 0o600, 'sync-probe.json 权限应为 0o600');
      }
      const rawDisk = fs.readFileSync(stateFile, 'utf8');
      for (const secret of ['Emma Parked', '+4915112345678', 'alex.mueller@example.de', 'acc-ok', 'Lukas Good']) {
        assert.ok(!rawDisk.includes(secret), `sync-probe.json 严禁包含敏感信息：${secret}`);
      }

      // 5e: 同版本 / 7 天内不重复跑
      const prevCalls = calls.length;
      nowMs += 24 * 3600 * 1000;
      await probe.tick();
      assert.strictEqual(calls.length, prevCalls, '同版本/7 天内最多运行一次');

      // 5f: personChanged 立即清盘并重置内存态
      probe.onPersonChanged();
      assert.strictEqual(fs.existsSync(stateFile), false, 'personChanged 必须删除 sync-probe.json');
      assert.deepStrictEqual(probe.getSummaryLines(), [], 'personChanged 必须清空内存摘要');

      // 5g: 片间用户活动立即发 abort，进入 6 小时重试冷却
      member = 'claire.dubois@example.fr';
      let stepCount = 0;
      const abortedCalls = [];
      scriptBehavior = async (wc, opts) => {
        if (opts.action === 'abort') { abortedCalls.push(opts.runId); return { ok: true, value: { done: true, why: 'aborted' } }; }
        if (opts.action === 'init') return { ok: true, value: { done: false, stage: 'chat' } };
        stepCount += 1;
        // 第 1 片后模拟用户动了鼠标/键盘（idle < 10s）
        idleS = 2;
        return { ok: true, value: { done: false, stage: 'msg_keys' } };
      };
      await probe.tick();
      assert.strictEqual(stepCount, 1);
      assert.strictEqual(abortedCalls.length, 1, '片间用户活动必须立刻向隔离世界发 abort');

      // 6 小时冷却期内不得重试
      idleS = 120;
      nowMs += 2 * 3600 * 1000;
      await probe.tick();
      assert.strictEqual(stepCount, 1, '6 小时重试冷却期内不得重启探测');

      // 5h: 过 6 小时后遇到 wc 超时 → 该 wc 进入 60s 退避
      nowMs += 5 * 3600 * 1000;
      let timeoutHits = 0;
      scriptBehavior = async (_wc, opts) => {
        if (opts.action === 'abort') return { ok: true, value: { done: true, why: 'aborted' } };
        timeoutHits += 1;
        return { ok: false, timeout: true };
      };
      await probe.tick();
      assert.strictEqual(timeoutHits, 1, '应尝试一次并记录超时');
      // 模拟绕过 6h 重试（切人清冷却），但 30s 内同 wc 仍在 60s 超时退避期内
      probe.onLogout();
      nowMs += 30 * 1000;
      await probe.tick();
      assert.strictEqual(timeoutHits, 1, 'wc 超时 60s 退避期内不得再次打该 wc');
      // 再次清 6h 冷却并推进到满 65s，验证 wc 60s 超时退避到期后放行
      probe.onLogout();
      nowMs += 35 * 1000;
      await probe.tick();
      assert.strictEqual(timeoutHits, 2, '过 60s 超时退避期后允许重试');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('6. main.js 与 log-watchdog.js 生命周期与搭车接线静态断言', async () => {
    assert.ok(watchdogSrc.includes('probeFile'), 'log-watchdog.js 必须将 probeFile 透传给 collect()');
    assert.ok(mainSrc.includes('syncProbe?.isScanning(id)'), 'memoryManager.skip 必须接入 syncProbe?.isScanning(id)');
    assert.ok(mainSrc.includes('syncProbe?.abortAll()'), 'checkLoginLock / suspend / lock-screen 必须接入 syncProbe?.abortAll()');
    assert.ok(mainSrc.includes('syncProbe?.noteResume()'), 'resume / unlock-screen 必须接入 syncProbe?.noteResume()');
    assert.ok(mainSrc.includes('syncProbe?.onPersonChanged()'), 'personChanged 必须接入 syncProbe?.onPersonChanged()');
    assert.ok(mainSrc.includes('syncProbe?.onLogout()'), 'onTokenGone / team:logout 必须接入 syncProbe?.onLogout()');
    assert.ok(mainSrc.includes('syncProbe?.abortAccount('), 'parkAccount / destroyView / removeAccount 必须接入 syncProbe?.abortAccount()');
    assert.ok(mainSrc.includes('syncProbe?.noteAccountNeedsQr('), 'checkLogin needs_qr 变更必须递增 accEpoch');
    assert.ok(mainSrc.includes('probeFile:'), 'main.js 必须向 logUploader 与 logWatchdog 透传 probeFile');
    assert.ok(mainSrc.includes('probeLines:'), 'main.js diag:copy 必须向 buildDiagReport 透传 probeLines');
    assert.ok(mainSrc.includes('team.state.lastOkAt > 0'), 'main.js 团队门控必须校验 team.state.lastOkAt > 0');
    assert.ok(!mainSrc.includes("logUploader.trigger('sync_probe'") && !mainSrc.includes("reason: 'sync_probe'"), '试验版严禁主动发 POST /api/device/logs');
  });

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
