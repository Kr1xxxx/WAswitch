// 运行日志上传（src/log-upload.js、src/log-watchdog.js）自检：脱敏、只留尾部和字节上限、限流（假时钟）、
// 运行记号（正常退出、没正常退出、出错重启）、主进程卡住的计时（假时钟，不开进程）、上传结果的处理、team 的 want_logs 钩子。
// 不需要 Electron，不联网。node scripts/check-log-upload.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../src/log-upload');
const { proxyUrl } = require('../src/log-watchdog');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-logup-'));
const clock = (start) => { let t = start; const now = () => t; now.add = (ms) => { t += ms; }; now.set = (v) => { t = v; }; return now; };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('脱敏：号码、邮箱、令牌、代理账号、网址参数、用户目录', () => {
  const s = L.scrub;
  assert.equal(s('客户 +4915112345678 来消息'), '客户 +***5678 来消息');
  assert.equal(s('jid 4915112345678@c.us'), 'jid ***@c.us');
  assert.equal(s('邮箱 emma.schulz@example.de 登录'), '邮箱 ***@example.de 登录');
  assert.equal(s('Bearer AbCdEf0123456789abcdefGHIJKL_-xyz'), `Bearer ${L.HIDDEN}`);
  assert.equal(s('sha512 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'), `sha512 ${L.HIDDEN}`);
  assert.equal(s('key aB3dE6gH9jK2mN5pQ8sT1vW4yZ7/+abc='), `key ${L.HIDDEN}`);
  assert.equal(s('代理 socks5://max:geheim123@127.0.0.1:7890 连不上'), `代理 socks5://${L.HIDDEN}@127.0.0.1:7890 连不上`);
  assert.equal(s('代理 http://user:pass@proxy.example.com:8080'), `代理 http://${L.HIDDEN}@proxy.example.com:8080`);
  assert.equal(s('proxy max:geheim@10.0.0.2:1080'), `proxy ${L.HIDDEN}@10.0.0.2:1080`);
  assert.equal(s('GET https://example.com/api/x?token=abc&phone=49151 失败'), 'GET https://example.com/api/x 失败');
  assert.equal(s('C:\\Users\\Emma Schulz\\AppData\\Roaming\\WAswitch\\logs'), 'C:\\Users\\***\\AppData\\Roaming\\WAswitch\\logs');
  assert.equal(s('"C:\\\\Users\\\\emma\\\\AppData"'), '"C:\\\\Users\\\\***\\\\AppData"');
  assert.equal(s('at /Users/emma/Library/Application Support/WAswitch/x.js:1'), 'at /Users/***/Library/Application Support/WAswitch/x.js:1');
  // 带分隔的号码
  assert.equal(s('客户 +49 151 1234 5678 来消息'), '客户 +***5678 来消息');
  assert.equal(s('tel +1 (415) 555-0199,'), 'tel +***0199,');
  assert.equal(s('号码 (030) 1234-5678 不对'), '号码 ***5678 不对');
  assert.equal(s('号码 0151-1234-5678。'), '号码 ***5678。');
  assert.equal(s('call +44.20.7946.0958.'), 'call +***0958.');
  // 代理的另外几种写法
  assert.equal(s('代理 1.2.3.4:8080:bob:geheim 连不上'), `代理 1.2.3.4:8080:${L.HIDDEN} 连不上`);
  assert.equal(s('代理 proxy.example.com:1080:bob:geheim'), `代理 proxy.example.com:1080:${L.HIDDEN}`);
  assert.equal(s('代理 bob:geheim:1.2.3.4:8080 连不上'), `代理 ${L.HIDDEN}:1.2.3.4:8080 连不上`);
  assert.equal(s('proxy=bob:p@ss@10.0.0.2:1080'), `proxy=${L.HIDDEN}@10.0.0.2:1080`);
  assert.equal(s('socks5://bob:p@ss@10.0.0.2:1080'), `socks5://${L.HIDDEN}@10.0.0.2:1080`);
  // 排查要看的留着：时间、版本、端口、进程号、耗时、堆栈位置
  for (const keep of [
    '2026-12-16T00:33:07.612Z [info] 本机时间 2026-12-16 09:02:03 UTC+08:00',
    'WAswitch 1.0.44 启动，Electron 44.11.4，Chrome 152.0.7977.169，win32 x64',
    '代理 127.0.0.1:7890 连接超时，端口 49152，pid 12345，耗时 1234 ms，等了 15000ms',
    'ReferenceError: x is not defined at idle (C:\\Program Files\\WAswitch\\resources\\app.asar\\src\\main.js:3105:24)',
    '    at Timeout._onTimeout (/Applications/WAswitch.app/Contents/Resources/app.asar/src/main.js:3105:24)',
    '[boot] boot->ready=1234ms 内存 812 MB，3 个号，10 分钟',
    '出口 10.0.0.2 国家 DE，延迟 350 ms',
  ]) assert.equal(s(keep), keep);
  for (const keep of [
    '2026-12-16T09:02:03.123Z [warn] net::ERR_TUNNEL_CONNECTION_FAILED',
    'at /Applications/WAswitch.app/Contents/Resources/app.asar/src/main.js:123:45',
    'WAswitch 1.0.46 启动，Electron 44.11.4，Chrome 146.0.7680.0，win32 x64',
    'waswitch-2026-12-16.log 账号 3 页面暂时无响应',
  ]) assert.equal(s(keep), keep);
  // 每行最多 500 字
  const long = s(`${'很长'.repeat(400)}\n短行`).split('\n');
  assert.equal(long[0].length, L.LINE_MAX);
  assert.equal(long[1], '短行');
});

test('脱敏：密码里有 / @ = 的代理网址整段遮；主机:端口/路径里的 @ 不动', () => {
  const s = L.scrubLine;
  const H = L.HIDDEN;
  for (const [raw, want] of [
    ['socks5://admin:Zx/9q@203.0.113.4:1080', `socks5://${H}@203.0.113.4:1080`],
    ['代理 socks5://admin:Zx/9q@203.0.113.4:1080 连不上', `代理 socks5://${H}@203.0.113.4:1080 连不上`],
    ['http://user:p@ss@proxy.example.com:80', `http://${H}@proxy.example.com:80`],
    ['http://user:pa=ss@proxy.example.com:80', `http://${H}@proxy.example.com:80`],
    ['http://user:a/b/c@proxy.example.com:80/x', `http://${H}@proxy.example.com:80/x`],
    ['http://user:12345/x@proxy.example.com:80', `http://${H}@proxy.example.com:80`],
    ['socks5://bob:Zx/9q@localhost:1080', `socks5://${H}@localhost:1080`],
    // 网址路径里的 @ 不动主机名
    ['GET https://example.com/u/@name/x', 'GET https://example.com/u/@name/x'],
    ['http://localhost:3000/@vite/client', 'http://localhost:3000/@vite/client'],
    ['https://example.com:443/u/@name/x', 'https://example.com:443/u/@name/x'],
    ['http://127.0.0.1:9222/devtools/@page', 'http://127.0.0.1:9222/devtools/@page'],
    ['ws://host:80/a/b@c', 'ws://host:80/a/b@c'],
    // 没写 scheme:// 的：密码里有 / 也整段遮
    ['proxy=bob:Zx/9q@10.0.0.2', `proxy=${H}@10.0.0.2`],
    ['proxy=bob:Zx/9q@10.0.0.2:1080', `proxy=${H}@10.0.0.2:1080`],
    ['代理 bob:Zx/9q@proxy.example.com:1080 连不上', `代理 ${H}@proxy.example.com:1080 连不上`],
    // 路径、邮箱一样的写法和以前一样
    ['see a:b/c@d', 'see a:b/c@d'],
    ['a:b/c@d/e', 'a:b/c@d/e'],
    ['at C:/x/y@z', 'at C:/x/y@z'],
    ['file:///a/b@c', 'file:///a/b@c'],
    ['a:b/c@d.com', 'a:b/***@d.com'],
    ['x:y/z@sentry.io', 'x:y/***@sentry.io'],
    ['mailto:bob/x@mail.example.com', 'mailto:bob/***@mail.example.com'],
    // 密码里不吞 scheme://：后面的网址照样去掉参数
    ['x:a/http://y@10.0.0.2?token=abc', `x:a/http://${H}@10.0.0.2`],
  ]) assert.equal(s(raw), want, raw);
});

test('脱敏：号码、数字和以前一模一样（退出码、版本号也照旧处理）', () => {
  const s = L.scrubLine;
  for (const [raw, want] of [
    ['+44 7700 900123', '+***0123'],
    ['(415) 555-0134', '***0134'],
    ['415-555-0134', '***0134'],
    ['4915112345678', '***5678'],
    ['+4915112345678', '+***5678'],
    ['tel +1 (415) 555-0199,', 'tel +***0199,'],
    ['tel +44 20.7946.0958', 'tel +***0958'],
    ['+49.151.1234.5678', '+***5678'],
    ['+49 (0)30 1234.56.78', '+***5678'],
    ['+41 (0)44 555.01.00', '+***0100'],
    ['Tel.: +49 (0) 89 1234.5678.0', 'Tel.: +***6780'],
    ['+49 (0)151 1234.56.78', '+***5678'],
    ['+49 (0) 151 12.34.56.78', '+***5678'],
    ['+49  (151) 1234.5678.9', '+***6789'],
    ['+33 (0)1 23.45.67.89', '+***6789'],
    ['+33 (0)1 23 45 67 89', '+***6789'],
    ['+44 (0) 20.7946.0958', '+***0958'],
    ['+1 (415) 555.0134.99', '+***3499'],
    ['+852 9123.4567.8', '+***5678'],
    ['+1 415.555.0134', '+***0134'],
    ['+1 (415) 555.0134', '+***0134'],
    ['(+44) 20.7946.0958', '(+***0958'],
    ['+44-20.7946.0958', '+***0958'],
    ['(1.415.555.0134)', '***0134)'],
    ['(415.555.0134)', '***0134)'],
    ['(030.1234.5678)', '***5678)'],
    ['status=1-415-555-0134', 'status=***0134'],
    ['code: 1-415-555-0134', 'code: ***0134'],
    ['exit code 1-800-555-0199', 'exit code ***0199'],
    ['code 44-20-7946-0958', 'code ***0958'],
    ['exit code 0-1-2-3-4-5-6', 'exit code ***3456'],
    ['code 1 415 555 0134', 'code ***0134'],
    ['code: 1 (415) 555-0134', 'code: ***0134'],
    ['signal=1-415-555-0134 x', 'signal=***0134 x'],
    ['code=0x4915112345678', 'code=0x***5678'],
    ['code 12345678901234567890123456789', 'code ***6789'],
    ['code: 4915112345678', 'code: ***5678'],
    ['exitCode=14155550134', 'exitCode=***0134'],
    ['barcode 4915112345678', 'barcode ***5678'],
    ['status: 4915112345678', 'status: ***5678'],
    ['1.2.3.4915112345678', '1.2.3.***5678'],
    ['1.0.46.20261216', '1.0.46.***1216'],
    ['192.168.1.100.4155550134', '192.168.1.100.***0134'],
    ['Chrome/152.0.7977.4155550134', 'Chrome/152.0.7977.***0134'],
    ['1.0.46 415 555 0134', '1.0.46 415 555 0134'],
    ['152.0.7977.169 415-555-0134', '152.0.7977.169 415-555-0134'],
    ['exitCode=-1073741819', 'exitCode=-***1819'],
    ['code: 3221225477', 'code: ***5477'],
    ['signal=0xC0000005', 'signal=0xC***0005'],
    ['status=1073741819', 'status=***1819'],
    ['意外退出（3221225477）', '意外退出（***5477）'],
    ['exit_code=-1073741819', 'exit_code=-***1819'],
    ['version check 1.0.46 < 1.0.47 (152.0.7977.169)', 'version check 1.0.46 < ***7169)'],
    ['(152.0.7977.169)', '***7169)'],
    ['152.0.7977.169', '152.0.7977.169'],
    ['1.0.46', '1.0.46'],
    ['10.0.0.2:7890', '10.0.0.2:7890'],
    ['2026-12-16 09:02:03', '2026-12-16 09:02:03'],
  ]) assert.equal(s(raw), want, raw);
});

test('脱敏是线性的：大段没有分隔的字符也很快', () => {
  const line = (u) => u.repeat(Math.ceil(600 / u.length)).slice(0, 600);
  const units = ['a', '1', 'http://', 'x@', 'a:b:', '1 ', '1-', '+1 ', 'a:b@', '1.2.', 'a.b:1:', 'a:b/', '://a:', 'x://a:b/', 'code 1', '1.2.3 ', 'proxy=a:b/', ' a:b/c@', '中', '+49 (0)30 1234.56.78 ', '(1.0.46 ', 'http://h:80/@', ' a:b/c://'];
  const big = Array.from({ length: 2000 }, (_, i) => line(units[i % units.length])).join('\n');
  const t0 = process.hrtime.bigint();
  L.scrub(big);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 1000, `用了 ${ms} ms`);
});

test('收集：昨天在前、今天在后，只留末尾，JSON 字节数在上限内', () => {
  const dir = tmp();
  const now = Date.UTC(2026, 11, 16, 9, 0, 0);
  const y = path.join(dir, L.logName(now - 24 * HOUR));
  const d = path.join(dir, L.logName(now));
  fs.writeFileSync(y, 'Y-first\nY-last\n');
  fs.writeFileSync(d, 'D-first 号码 4915112345678\nD-last\n');
  const meta = { app_version: '1.0.46', platform: 'win32', arch: 'x64', uptime_s: 12, mem_mb: 300 };
  const text = L.collect({ dir, now, reason: 'crashed', meta });
  assert.match(text, /^WAswitch 1\.0\.46 win32 x64\n原因 crashed\n运行 12 秒，内存 300 MB\n本机时间 .+ UTC[+-]\d\d:\d\d\n----\n/);
  const body = text.split('----\n')[1];
  assert.equal(body, 'Y-first\nY-last\nD-first 号码 ***5678\nD-last');

  // 很大的日志（中文、反斜杠、控制字符都会让 JSON 变长）：留的是最后一行，整个请求体 ≤ 256 KB
  const line = (i) => `${i} C:\\x\\y 中文中文中文中文 "引号" \u0001 第${i}行`;
  fs.writeFileSync(d, Array.from({ length: 30000 }, (_, i) => line(i)).join('\n') + '\n');
  const big = L.collect({ dir, now, reason: 'main_stuck', meta });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= L.TEXT_BUDGET + 2, '正文 JSON 字节数在 200 KB 内');
  assert.ok(big.endsWith(L.scrubLine(line(29999))), '留的是最后的部分');
  assert.ok(!big.includes('Y-first'), '今天的已经够多，昨天的不要');
  const req = L.buildBody('main_stuck', meta, big);
  assert.ok(Buffer.byteLength(JSON.stringify(req)) <= L.MAX_BODY_BYTES);
  assert.deepEqual(Object.keys(req), ['v', 'reason', 'meta', 'text']);
  assert.deepEqual(req.meta, { app_version: '1.0.46', platform: 'win', uptime_s: 12, mem_mb: 300 });
  // 兜底：传进来的正文本身就超了也砍到上限内
  assert.ok(Buffer.byteLength(JSON.stringify(L.buildBody('requested', meta, '中'.repeat(200000)))) <= L.MAX_BODY_BYTES);

  // 从文件中间开始读：第一行半截不要
  const tail = L.readTail(d, 1000);
  assert.ok(!tail.startsWith(line(0)) && /^\d+ C:/.test(tail));
  assert.equal(L.readTail(path.join(dir, 'missing.log'), 1000), '');
});

test('限流：每天 6 份、同一版本一次、同一个号每小时一次、requested 10 分钟一次且不算数、429 今天停', () => {
  const dir = tmp();
  const now = clock(new Date(2026, 11, 16, 10, 0, 0).getTime());
  const file = path.join(dir, L.STATE_FILE);
  const lim = new L.Limiter({ file, now });
  assert.equal(lim.take('update_failed', '1.0.46'), true);
  assert.equal(lim.take('update_failed', '1.0.46'), false, '同一版本只一次');
  assert.equal(lim.take('page_hung', 'acc-1'), true);
  assert.equal(lim.take('page_crashed', 'acc-1'), false, '同一个号一小时内只一次');
  assert.equal(lim.take('page_crashed', 'acc-2'), true);
  assert.equal(lim.take('requested'), true);
  assert.equal(lim.take('requested'), false, 'requested 10 分钟一次');
  now.add(10 * MIN);
  assert.equal(lim.take('requested'), true);
  now.add(50 * MIN);
  assert.equal(lim.take('page_hung', 'acc-1'), true, '过了一小时又可以');
  assert.equal(lim.take('main_stuck'), true);
  assert.equal(lim.take('crashed'), true, '第 6 份');
  assert.equal(lim.take('main_stuck'), false, '一天最多 6 份');
  assert.equal(lim.take('requested'), true, 'requested 不算在 6 份里');
  assert.equal(lim.take('requested'), false, 'requested 还在 10 分钟里');
  // 另一个进程（看门进程）读同一个文件，也看到用完了
  assert.equal(new L.Limiter({ file, now }).take('main_stuck'), false);
  // 第二天（本地时间）重新算；同一版本仍然只一次
  now.set(new Date(2026, 11, 17, 0, 1, 0).getTime());
  assert.equal(lim.take('main_stuck'), true);
  assert.equal(lim.take('update_failed', '1.0.46'), false);
  lim.block();
  assert.equal(lim.take('crashed'), false, '429 之后今天不再传');
  assert.equal(lim.take('requested'), false);
  now.set(new Date(2026, 11, 18, 8, 0, 0).getTime());
  assert.equal(lim.take('crashed'), true);
  // 文件坏了不崩，当作新的
  fs.writeFileSync(file, '{bad');
  assert.equal(new L.Limiter({ file, now }).take('crashed'), true);
});

test('运行记号：第一次、正常退出、没正常退出、出错重启', () => {
  const dir = tmp();
  const file = path.join(dir, L.MARKER_FILE);
  assert.equal(L.startRun({ file, pid: 1, version: '1.0.46', now: 1000 }), null, '第一次启动');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { pid: 1, version: '1.0.46', started_at: 1000 });
  L.endRun(file);
  assert.equal(L.startRun({ file, pid: 2, version: '1.0.46', now: 2000 }), null, '上次正常退出');
  // 没删就又启动 = 没正常退出；读的是上次的记号，再写这次的
  const r = L.startRun({ file, pid: 3, version: '1.0.47', now: 3000 });
  assert.equal(r.reason, 'unclean_exit');
  assert.equal(r.prev.pid, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 3);
  // 出错后自动重启：参数里的出错时间晚于上次启动
  assert.equal(L.startRun({ file, pid: 4, version: '1.0.47', now: 5000, crashTimes: [4000] }).reason, 'crashed');
  // 参数里只有更早的出错（之前那次重启留下的）：不算
  assert.equal(L.startRun({ file, pid: 5, version: '1.0.47', now: 7000, crashTimes: [4000] }).reason, 'unclean_exit');
  // 记号坏了也算没正常退出
  fs.writeFileSync(file, 'garbage');
  assert.equal(L.startRun({ file, pid: 6, version: '1.0.47', now: 8000 }).reason, 'unclean_exit');
  // 去装更新：记号带 installing，退出时留着。下次启动版本没变 = 没装上；已经是新版本 = 装好了
  L.markRun({ file, pid: 8, version: '1.0.46', now: 10000, installing: '1.0.47' });
  const u = L.startRun({ file, pid: 9, version: '1.0.46', now: 11000, crashTimes: [10500] });
  assert.deepEqual([u.reason, u.key], ['update_failed', '1.0.47:install']);
  L.markRun({ file, pid: 9, version: '1.0.46', now: 12000, installing: '1.0.47' });
  assert.equal(L.startRun({ file, pid: 10, version: '1.0.47', now: 13000 }), null, '装好了不传');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).installing, undefined, '新的记号不带 installing');
  // 补写（更新没装上后）
  L.endRun(file);
  assert.equal(L.markRun({ file, pid: 6, version: '1.0.47', now: 9000 }), true);
  assert.equal(L.startRun({ file, pid: 7, version: '1.0.47', now: 9500 }).reason, 'unclean_exit');
});

test('主进程卡住的计时：3 分钟没心跳传一次，心跳回来再算；睡眠和醒来不算卡住', () => {
  const now = clock(0);
  const w = L.createStuckWatch({ now });
  const run = (ms) => { let fired = 0; for (let t = 0; t < ms; t += 10000) { now.add(10000); if (w.tick()) fired += 1; } return fired; };
  for (let i = 0; i < 20; i++) { now.add(10000); assert.equal(w.tick(), false); if (i % 3 === 0) w.beat(); }
  w.beat();
  assert.equal(run(170 * 1000), 0, '不到 3 分钟不传');
  assert.equal(run(20 * 1000), 1, '满 3 分钟传一次');
  assert.equal(run(30 * MIN), 0, '一直卡着也只传一次');
  w.beat();
  assert.equal(run(170 * 1000), 0);
  assert.equal(run(20 * 1000), 1, '心跳回来后又卡住，再传一次');
  // 系统睡眠：主进程转告 suspend，多久都不算
  w.beat();
  w.suspend();
  assert.equal(run(2 * HOUR), 0);
  w.resume();
  assert.equal(run(170 * 1000), 0, '醒来后重新给 3 分钟');
  assert.equal(run(20 * 1000), 1, '醒来后还是没心跳才算卡住');
  // 主进程没来得及转告：看门进程自己也被冻住，醒来时两次 tick 隔了很久，当作刚醒
  w.beat();
  now.add(5 * HOUR);
  assert.equal(w.tick(), false);
  assert.equal(run(170 * 1000), 0);
  assert.equal(run(20 * 1000), 1);
  // 时钟往回调了也不误报
  w.beat();
  now.add(-HOUR);
  assert.equal(w.tick(), false);
});

test('上传：没登录不传；记着的那份第一次同步成功后传一次；429 停、404 不再试、失败不排队', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, L.logName(Date.now())), 'hello 4915112345678\n');
  const sent = [];
  let reply = { status: 200, data: { ok: true } };
  let enrolled = false;
  const up = L.createUploader({
    dir,
    stateFile: path.join(dir, L.STATE_FILE),
    canSend: () => enrolled,
    meta: () => ({ app_version: '1.0.46', platform: 'darwin', arch: 'arm64', uptime_s: 5, mem_mb: 100 }),
    send: async (body) => { sent.push(body); if (reply instanceof Error) throw reply; return reply; },
  });
  up.remember('unclean_exit');
  assert.deepEqual(await up.trigger('page_hung', 'a'), { skipped: true }, '没登录团队不传');
  enrolled = true;
  assert.ok((await up.onSyncOk()).ok);
  assert.equal(sent.length, 2 - 1);
  assert.equal(sent[0].reason, 'unclean_exit');
  assert.equal(sent[0].meta.platform, 'mac');
  assert.match(sent[0].text, /hello \*\*\*5678/);
  assert.equal(up.onSyncOk(), null, '只传一次');
  assert.deepEqual(await up.trigger('bogus'), { skipped: true });
  // 失败不排队
  reply = new Error('fetch failed');
  assert.ok((await up.trigger('page_hung', 'a')).failed);
  reply = { status: 200, data: { ok: true } };
  assert.ok((await up.trigger('page_hung', 'b')).ok);
  assert.equal(sent.filter((b) => b.reason === 'page_hung').length, 2, '失败的那份没有再发');
  // 429：今天不再传
  reply = { status: 429, data: { error: 'too_many' } };
  assert.equal((await up.trigger('update_failed', '1.0.47')).status, 429);
  assert.ok((await up.trigger('requested')).limited);
  // 旧后台没有这个接口：这次运行不再试
  const dir2 = tmp();
  let n = 0;
  const old = L.createUploader({ dir: dir2, stateFile: path.join(dir2, L.STATE_FILE), canSend: () => true, meta: () => ({}), send: async () => { n += 1; return { status: 404, data: null }; } });
  assert.equal((await old.trigger('requested')).status, 404);
  assert.deepEqual(await old.trigger('page_hung', 'x'), { skipped: true });
  assert.equal(n, 1);
});

test('更新失败：只传下载卡住和安装失败，按「版本:种类」算', () => {
  assert.equal(L.updateFailKey({ version: '', kind: 'check' }, '1.0.46'), '');
  assert.equal(L.updateFailKey({ version: '1.0.47', kind: 'check' }, '1.0.46'), '');
  assert.equal(L.updateFailKey({ version: '1.0.47', kind: 'download' }, '1.0.46'), '1.0.47:download');
  assert.equal(L.updateFailKey({ version: '', kind: 'install' }, '1.0.46'), '1.0.46:install');
  const dir = tmp();
  const lim = new L.Limiter({ file: path.join(dir, L.STATE_FILE), now: clock(new Date(2026, 11, 16, 10).getTime()) });
  assert.equal(lim.take('update_failed', '1.0.47:download'), true);
  assert.equal(lim.take('update_failed', '1.0.47:install'), true, '下载卡住不占安装失败那一份');
  assert.equal(lim.take('update_failed', '1.0.47:install'), false);
});

test('上传：记着的那份在别的正在传时留到下次同步；同一次同步里后台要日志，传完记着的马上补 requested', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, L.logName(Date.now())), 'x\n');
  const sent = [];
  const gates = [];
  const up = L.createUploader({
    dir, stateFile: path.join(dir, L.STATE_FILE), canSend: () => true, meta: () => ({}),
    send: (body) => new Promise((resolve) => { sent.push(body.reason); gates.push(() => resolve({ status: 200, data: { ok: true } })); }),
  });
  // 正在传页面问题时同步成功：记着的那份不丢
  const p1 = up.trigger('page_hung', 'a');
  up.remember('update_failed', '1.0.47:install');
  assert.equal(up.onSyncOk(), null);
  assert.equal(up.pending(), 'update_failed');
  gates.shift()();
  await p1;
  // 下一次同步：先传记着的，同时后台要日志（同步回答里 want_logs）
  const p2 = up.onSyncOk();
  assert.ok(p2);
  assert.deepEqual(await up.trigger('requested'), { skipped: true, busy: true });
  assert.equal(up.pending(), '');
  gates.shift()();
  await p2;
  for (let i = 0; i < 50 && sent.length < 3; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['page_hung', 'update_failed', 'requested']);
  gates.shift()();
});

test('上传：请求一直不结束时 60 秒算失败，busy 放开；记着的那份留到下次同步再传，别的丢掉', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, L.logName(Date.now())), 'x\n');
  // 假时钟：只记定时器，手动触发
  const due = new Map();
  let seq = 0;
  const timers = { setTimeout: (fn, ms) => { const id = ++seq; due.set(id, { fn, ms }); return id; }, clearTimeout: (id) => { due.delete(id); } };
  const fire = () => { for (const [id, t] of [...due]) { due.delete(id); t.fn(); } };
  const sent = [];
  let hang = true;
  const up = L.createUploader({
    dir, stateFile: path.join(dir, L.STATE_FILE), canSend: () => true, meta: () => ({}), timers,
    send: (body) => { sent.push(body.reason); return hang ? new Promise(() => {}) : Promise.resolve({ status: 200, data: { ok: true } }); },
  });
  up.remember('unclean_exit');
  const p1 = up.onSyncOk();
  for (let i = 0; i < 20 && !due.size; i++) await new Promise((r) => setImmediate(r));
  assert.equal(due.size, 1);
  assert.equal([...due.values()][0].ms, L.SEND_TIMEOUT_MS);
  assert.deepEqual(await up.trigger('page_hung', 'a'), { skipped: true, busy: true });
  fire();
  assert.deepEqual(await p1, { failed: true, timeout: true });
  assert.equal(up.pending(), 'unclean_exit', '记着的那份留着');
  // 别的超时就丢掉
  const p2 = up.trigger('page_hung', 'b');
  for (let i = 0; i < 20 && !due.size; i++) await new Promise((r) => setImmediate(r));
  fire();
  assert.ok((await p2).timeout);
  assert.equal(up.pending(), 'unclean_exit');
  // 下次同步成功：再传一次（不再占限流）；结束后定时器清掉
  hang = false;
  assert.ok((await up.onSyncOk()).ok);
  assert.equal(up.pending(), '');
  assert.equal(due.size, 0, '请求结束后定时器清掉了');
  assert.deepEqual(sent, ['unclean_exit', 'page_hung', 'unclean_exit']);
  assert.equal(up.limiter.load().count, 2, '重试不再算一份');
});

test('上传：超时只重试一次；超时后才到的 429 今天不再传、404 不再试', async () => {
  const setup = () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, L.logName(Date.now())), 'x\n');
    const due = new Map();
    let seq = 0;
    const timers = { setTimeout: (fn, ms) => { const id = ++seq; due.set(id, { fn, ms }); return id; }, clearTimeout: (id) => { due.delete(id); } };
    const calls = []; // 每次发送的 { resolve, reject }，测试里决定什么时候回答
    const up = L.createUploader({
      dir, stateFile: path.join(dir, L.STATE_FILE), canSend: () => true, meta: () => ({}), timers,
      send: () => new Promise((resolve, reject) => { calls.push({ resolve, reject }); }),
    });
    // 等到计时开始，再让它到点
    const timeOut = async (p) => {
      for (let i = 0; i < 20 && !due.size; i++) await new Promise((r) => setImmediate(r));
      for (const [id, t] of [...due]) { due.delete(id); t.fn(); }
      return p;
    };
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
    return { up, calls, timeOut, settle };
  };

  // (a) 重试的那次也超时：不再留，不发第三次；晚到的出错也不会变成没处理的 rejection
  {
    const { up, calls, timeOut, settle } = setup();
    up.remember('crashed');
    assert.ok((await timeOut(up.onSyncOk())).timeout);
    assert.equal(up.pending(), 'crashed');
    assert.ok((await timeOut(up.onSyncOk())).timeout);
    assert.equal(up.pending(), '', '重试的那次超时后不再留');
    assert.equal(up.onSyncOk(), null);
    assert.equal(calls.length, 2);
    calls[0].reject(new Error('late'));
    calls[1].reject(new Error('late'));
    await settle();
  }

  // (b) 超时以后才回 429：今天不再传，记着的那份重试也不发
  {
    const { up, calls, timeOut, settle } = setup();
    up.remember('unclean_exit');
    assert.ok((await timeOut(up.onSyncOk())).timeout);
    assert.equal(up.pending(), 'unclean_exit');
    calls[0].resolve({ status: 429, data: { error: 'too_many' } });
    await settle();
    assert.equal(up.limiter.load().blockedDay, L.localDay(Date.now()));
    assert.deepEqual(await up.onSyncOk(), { limited: true });
    assert.equal(calls.length, 1, '重试没有发');
    assert.equal(up.limiter.load().count, 1, '没有多占一份');
  }

  // (c) 超时以后才回 404：这次运行不再试
  {
    const { up, calls, timeOut, settle } = setup();
    up.remember('update_failed', '1.0.47:install');
    assert.ok((await timeOut(up.onSyncOk())).timeout);
    calls[0].resolve({ status: 404, data: null });
    await settle();
    assert.equal(up.onSyncOk(), null);
    assert.deepEqual(await up.trigger('requested'), { skipped: true });
    assert.equal(calls.length, 1);
  }
});

test('收集：先按 2 倍预算截尾再脱敏（大文件只脱敏尾部）', () => {
  const dir = tmp();
  const now = Date.UTC(2026, 11, 16, 9);
  fs.writeFileSync(path.join(dir, L.logName(now)), `${'早期 4915112345678\n'.repeat(40000)}最后一行\n`);
  const t0 = process.hrtime.bigint();
  const text = L.collect({ dir, now, reason: 'requested', meta: {}, budget: 2000 });
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 200);
  assert.ok(text.endsWith('最后一行') && !text.includes('4915112345678'));
});

test('看门进程的代理：只认 HTTP 代理，别的直连', () => {
  assert.equal(proxyUrl('PROXY 127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(proxyUrl('PROXY 127.0.0.1:7890; DIRECT'), 'http://127.0.0.1:7890');
  assert.equal(proxyUrl('HTTPS proxy.example.com:443'), 'https://proxy.example.com:443');
  assert.equal(proxyUrl('DIRECT'), '');
  assert.equal(proxyUrl('SOCKS5 127.0.0.1:1080'), '');
  assert.equal(proxyUrl(''), '');
});

test('team：同步回答带 want_logs 时调 onWantLogs，同步成功调 onSyncOk', async () => {
  const { TeamSync } = require('../src/team/index.js');
  const dir = tmp();
  const fakeSafe = { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(`fake:${t}`), decryptString: (b) => Buffer.from(b).toString().replace(/^fake:/, '') };
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ server: 'https://team.example.com', policy: 'off', deviceId: '11111111-2222-4333-8444-555555555555', token: Buffer.from('fake:TOKEN').toString('base64'), lastOkAt: Date.now() }));
  let want = false;
  const calls = [];
  const fetchImpl = async () => new Response(JSON.stringify({ ok: true, seats: [], cursor: 0, next_sync_s: 120, login: 'off', ...(want ? { want_logs: true } : {}) }), { headers: { 'content-type': 'application/json' } });
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const team = new TeamSync({
    dir, safeStorage: fakeSafe, server: 'https://team.example.com', fetchImpl, timers,
    hooks: { accounts: () => [], save() {}, statusOf: () => ({}), deviceInfo: () => ({}), park() {}, unpark() {}, createSeat() {}, refresh() {}, onSyncOk: () => calls.push('ok'), onWantLogs: () => calls.push('want') },
  });
  assert.ok((await team.syncNow()).ok);
  want = true;
  assert.ok((await team.syncNow()).ok);
  assert.deepEqual(calls, ['ok', 'ok', 'want']);
});

test('看门进程发送：经 HTTP 代理（CONNECT）发；代理连不上时直连', async () => {
  const http = require('http');
  const net = require('net');
  const { postLogs } = require('../src/log-watchdog');
  const got = [];
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  let tunnels = 0;
  const proxy = http.createServer();
  proxy.on('connect', (req, sock, head) => {
    tunnels += 1;
    const [host, port] = req.url.split(':');
    const up = net.connect(Number(port), host, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  try {
    const cfg = { server: `http://127.0.0.1:${srv.address().port}`, token: 'TOKEN', proxy: `PROXY 127.0.0.1:${proxy.address().port}` };
    const r1 = await postLogs(cfg, { v: 1, reason: 'main_stuck', meta: {}, text: 'x' });
    assert.equal(r1.status, 200);
    assert.equal(tunnels, 1, '经过了代理');
    const r2 = await postLogs({ ...cfg, proxy: `PROXY 127.0.0.1:${deadPort}` }, { v: 1, reason: 'main_stuck', meta: {}, text: 'y' });
    assert.equal(r2.status, 200, '代理连不上时直连');
    assert.deepEqual(got.map((g) => [g.url, g.auth, g.body.text]), [['/api/device/logs', 'Bearer TOKEN', 'x'], ['/api/device/logs', 'Bearer TOKEN', 'y']]);
  } finally {
    srv.close(); proxy.close();
  }
});

test('启动行：程序文件夹和打开方式，上传时用户名仍被隐藏', () => {
  const { startLine } = require('../src/start-line');
  const base = { version: '1.0.44', electron: '44.11.4', chrome: '152.0.7977.169', platform: 'win32', arch: 'x64' };
  const head = 'WAswitch 1.0.44 启动，Electron 44.11.4，Chrome 152.0.7977.169，win32 x64';
  const win = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch\\WAswitch.exe';

  assert.equal(
    startLine({ ...base, execPath: win, argv: [win, '--updated'] }),
    `${head}，程序 C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch，打开方式 更新后`,
  );
  assert.equal(startLine({ ...base, execPath: win, argv: [win, '--hidden'] }), `${head}，程序 C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch，打开方式 后台（开机或重启）`);
  assert.equal(startLine({ ...base, execPath: win, argv: [win] }), `${head}，程序 C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch，打开方式 手动`);
  assert.match(startLine({ ...base, execPath: win, argv: [win, '--crashed-at=123', '--hidden'] }), /打开方式 出错重启$/);
  assert.match(startLine({ ...base, execPath: win, argv: [win, '--move-data=4242', '--hidden'] }), /打开方式 换数据位置后$/);
  assert.match(startLine({ ...base, execPath: win, argv: [win, '--hidden', '--crashed-at=1', '--updated'] }), /打开方式 出错重启$/);
  assert.match(startLine({ ...base, execPath: win, argv: [win, '--updated', '--move-data=1', '--hidden'] }), /打开方式 换数据位置后$/);
  assert.match(startLine({ ...base, execPath: win, argv: [win, '--updated', '--hidden'] }), /打开方式 更新后$/);

  // 弹窗路径的出错重启只带 --crash-history：最新一次在 2 分钟内算出错重启，旧的不算
  const now = 1_800_000_000_000;
  const hist = (...t) => `--crash-history=${t.join(',')}`;
  assert.match(startLine({ ...base, now, execPath: win, argv: [win, hist(now - 5 * 60_000, now - 30_000)] }), /打开方式 出错重启$/);
  assert.match(startLine({ ...base, now, execPath: win, argv: [win, hist(now - 5 * 60_000)] }), /打开方式 手动$/);
  assert.match(startLine({ ...base, now, execPath: win, argv: [win, hist(now - 9 * 60_000), '--hidden'] }), /打开方式 后台（开机或重启）$/);
  assert.match(startLine({ ...base, now, execPath: win, argv: [win, hist(now + 60_000)] }), /打开方式 手动$/);
  assert.equal(
    startLine({ ...base, platform: 'darwin', arch: 'arm64', execPath: '/Applications/WAswitch.app/Contents/MacOS/WAswitch', argv: ['/x'] }),
    'WAswitch 1.0.44 启动，Electron 44.11.4，Chrome 152.0.7977.169，darwin arm64，程序 /Applications/WAswitch.app，打开方式 手动',
  );
  assert.match(startLine({ ...base, execPath: 'D:\\WAswitch\\app\\WAswitch.exe', argv: [] }), /程序 D:\\WAswitch\\app，/);

  // 上传前：用户目录里的名字被隐藏，别的盘的路径原样保留
  assert.match(L.scrub(startLine({ ...base, execPath: win, argv: [win, '--updated'] })), /程序 C:\\Users\\\*\*\*\\AppData\\Local\\Programs\\WAswitch，打开方式 更新后$/);
  assert.equal(L.scrub('C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch'), 'C:\\Users\\***\\AppData\\Local\\Programs\\WAswitch');
  assert.equal(L.scrub('D:\\WAswitch\\app'), 'D:\\WAswitch\\app');
});

test('--updated 只算一次：搬家重启不带，出错重启排在更新后前面', () => {
  const { startLine } = require('../src/start-line');
  const datadir = require('../src/datadir');
  const exe = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\WAswitch\\WAswitch.exe';
  const now = Date.now();
  // 出错重启的参数在 main.js 里（check-self-heal.js 测）；这里确认下一次启动按出错重启记，不记成更新后
  const next = [exe, '--updated', `--crash-history=${now}`];
  assert.match(startLine({ version: '1', electron: '1', chrome: '1', platform: 'win32', arch: 'x64', execPath: exe, argv: next, now }), /打开方式 出错重启$/);
  // 搬家那次没拿到锁，重开时带的参数
  const relaunched = [];
  const fake = { requestSingleInstanceLock: () => false, relaunch: (o) => relaunched.push(o.args), exit() {} };
  datadir.takeLock(fake, [exe, '--updated', '--move-data=1'], true, { ms: 0, wait: () => {} });
  assert.deepEqual(relaunched, [['--hidden']]);
});
