// 自检：PR 2 后台按月完整同步纯 Node 测试矩阵（W1-W3，零 Electron 弹窗）
// W1: keyIdOf 三段/四段与带符号编号、8B 加密索引次月零发包、密文零明文 PII、.unreadable 拒覆写、selfWidHash 换号清游标、四路清理钩子
// W2: 多账号 Round-Robin 均衡轮转、实时绝对优先让路、429 与 idb_err>=3 24h 熔断、办法 1->2 白名单回退、fullSyncDays 热切换
// W3: 日志脱敏（fmtCount 百万逗号穿透 scrubLine/stripPii 零损）、零中点与静态接线/物理红线断言
// 运行：node scripts/check-full-sync.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { keyIdOf, hashOf } = require('../src/crm/queue');
const { CrmUploader } = require('../src/crm/upload');
const { TeamSync } = require('../src/team');
const logUpload = require('../src/log-upload');
const diagCopy = require('../src/diag-copy');
const syncProbeMod = require('../src/sync-probe');
const syncProbePage = require('../src/sync-probe-page');
const waPage = require('../src/wa-page');

let fullSyncMod = null;
let fullSyncPage = null;
let fullSyncMem = null;
try { fullSyncMod = require('../src/full-sync'); } catch {}
try { fullSyncPage = require('../src/full-sync-page'); } catch {}
try { fullSyncMem = require('../src/full-sync-mem'); } catch {}

const root = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');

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

// 模拟真实 AES-256-GCM safeStorage（带可切换可用状态）
function makeSafeStorage(availableRef = { ok: true }) {
  const key = crypto.createHash('sha256').update('test-safe-storage-key').digest();
  return {
    isEncryptionAvailable: () => availableRef.ok,
    getSelectedStorageBackend: () => (availableRef.ok ? 'gnome_libsecret' : 'basic_text'),
    encryptString: (str) => {
      if (!availableRef.ok) throw new Error('encryption unavailable');
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(String(str), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]);
    },
    decryptString: (buf) => {
      if (!availableRef.ok) throw new Error('encryption unavailable');
      const b = Buffer.from(buf);
      const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

const SRV_RE_URL_CRED_SLASH = /\b([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/?#:@]{1,128}:[^\s?#]{1,256}@(?=[A-Za-z0-9[])/gi;
function serverScrubLine(line) {
  let s = logUpload.scrubLine(line);
  s = s.replace(SRV_RE_URL_CRED_SLASH, `$1${logUpload.HIDDEN}@`);
  s = s.replace(/([^\s"'<>]*)\?[^\s"'<>]*/g, '$1');
  return s.length > logUpload.LINE_MAX ? s.slice(0, logUpload.LINE_MAX) : s;
}

(async () => {
  // ---------------- W1 ----------------
  await test('W1.1 sync-probe-page 导出公共纯函数且 keyIdOf 支持三段/四段与 6-128 位带符号编号', async () => {
    for (const k of ['extractDecryptCandidates', 'validateDecryptedBytes', 'toBytes', 'isBinaryBuf', 'isEncObject', 'META_STORE_RE', 'DM_PN_RE', 'DM_LID_RE', 'EXCLUDE_JID_RE']) {
      assert.ok(syncProbePage[k], `sync-probe-page 必须导出 ${k}`);
    }
    assert.strictEqual(typeof waPage.runMainReadonly, 'function', 'wa-page 必须导出 runMainReadonly');

    assert.strictEqual(keyIdOf('true_4915112345678@c.us_3EB0X1Y2Z3'), '3EB0X1Y2Z3');
    assert.strictEqual(keyIdOf('false_4915112345678@c.us_3EB0-ABC_12.34:5_4915199999999@c.us'), '3EB0-ABC_12.34:5');
    assert.strictEqual(keyIdOf('false_271828180000@lid_MSG-99_01.2:3_271828180001:1@lid'), 'MSG-99_01.2:3');
    assert.strictEqual(keyIdOf('false_4915112345678@s.whatsapp.net_A1B2-C3.D4:E5_4915199999999:2@s.whatsapp.net'), 'A1B2-C3.D4:E5');
    assert.strictEqual(keyIdOf('a'.repeat(6)), 'a'.repeat(6));
    assert.strictEqual(keyIdOf('b'.repeat(128)), 'b'.repeat(128));
    assert.strictEqual(keyIdOf('a'.repeat(5)), '');
    assert.strictEqual(keyIdOf('b'.repeat(129)), '');
    assert.strictEqual(keyIdOf('../bad'), '');
    assert.strictEqual(keyIdOf(null), '');
  });

  await test('W1.2 8B 加密索引次月零发包 + full-sync.bin/idx 密文零明文 PII + .unreadable 拒覆写 + 损坏改名', async () => {
    assert.ok(fullSyncMod && typeof fullSyncMod.createFullSync === 'function', 'src/full-sync.js 必须导出 createFullSync');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-w1-'));
    try {
      let nowMs = Date.UTC(2026, 10, 1, 10, 0, 0);
      const safeRef = { ok: true };
      const safe = makeSafeStorage(safeRef);
      const accA = { id: 'acc-1', mode: 'web', teamId: '11111111-1111-4111-8111-111111111111', teamCrm: true, teamHidden: false };
      const uploads = [];
      const team = {
        enrolled: () => true,
        tokenPlain: () => 'tok-w1',
        handleAuthFailure: () => null,
        post: async (pathname, body) => {
          uploads.push({ pathname, body });
          return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
        },
      };
      const items = [
        { mid: 'false_491511112222@c.us_MSG-HIST-001', peer: '491511112222', out: false, at: nowMs - 40 * 86400 * 1000, text: 'SECRET_BERLIN_ORDER_991', name: 'Hannah Weber' },
        { mid: 'true_491511112222@c.us_MSG-HIST-002', peer: '491511112222', out: true, at: nowMs - 39 * 86400 * 1000, text: 'SECRET_MUNICH_QUOTE_882', name: 'Hannah Weber' },
      ];
      const makeEngine = (overrides = {}) => fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team,
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA],
        crmOn: (a) => Boolean(a && a.teamId && a.teamCrm && !a.teamHidden),
        isLite: (a) => a.mode === 'lite',
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'clara.schmidt@example.de',
        getOwnPhone: () => '+491519990000',
        runM1Slice: async () => ({ ok: true, done: true, cursor: null, selfWidHash: 'aaaa1111bbbb2222', items, skip_lid: 0, skip_media: 0 }),
        log: () => {},
        ...overrides,
      });

      const fs1 = makeEngine();
      fs1.setFullSyncDays(30);
      await fs1.tick();
      assert.strictEqual(uploads.length, 1, '首轮应上传 1 批');
      assert.strictEqual(uploads[0].pathname, '/api/device/chats');
      assert.strictEqual(uploads[0].body.history, true);
      assert.strictEqual(uploads[0].body.items.length, 2);
      assert.strictEqual(uploads[0].body.items[0].k, 'MSG-HIST-001');

      // 检查落盘密文零明文 PII
      const files = fs.readdirSync(dir);
      const binFile = path.join(dir, 'full-sync.bin');
      const idxName = files.find((f) => f.startsWith('full-sync-idx-') && f.endsWith('.bin'));
      assert.ok(fs.existsSync(binFile), 'full-sync.bin 必须落盘');
      assert.ok(idxName, 'full-sync-idx-<slot>.bin 必须落盘');
      const rawAll = Buffer.concat([fs.readFileSync(binFile), fs.readFileSync(path.join(dir, idxName))]).toString('latin1');
      for (const secret of ['491511112222', 'SECRET_BERLIN_ORDER_991', 'SECRET_MUNICH_QUOTE_882', 'clara.schmidt', 'MSG-HIST-001', 'Hannah Weber']) {
        assert.ok(!rawAll.includes(secret), `密文文件绝不能包含明文 ${secret}`);
      }

      // 次月（+31天）复扫：本地 8B 索引拦截 100%，零发包
      nowMs += 31 * 86400 * 1000;
      const fs2 = makeEngine();
      fs2.setFullSyncDays(30);
      await fs2.tick();
      assert.strictEqual(uploads.length, 1, '次月复扫命中 8B 索引应 0 发包');

      // .unreadable 拒覆写
      const beforeBytes = fs.readFileSync(binFile);
      safeRef.ok = false;
      const fsUnreadable = makeEngine();
      fsUnreadable.setFullSyncDays(30);
      await fsUnreadable.tick();
      assert.ok(fs.existsSync(binFile), '.unreadable 时绝不能删除 full-sync.bin');
      assert.ok(fs.readFileSync(binFile).equals(beforeBytes), '.unreadable 时绝不能覆写 full-sync.bin');

      // 损坏文件改名为 .bad-<ts>
      safeRef.ok = true;
      fs.writeFileSync(binFile, Buffer.from('corrupted-not-valid-ciphertext'));
      const fsBad = makeEngine();
      fsBad.setFullSyncDays(30);
      await fsBad.tick();
      const badList = fs.readdirSync(dir).filter((f) => f.startsWith('full-sync.bin.bad-'));
      assert.ok(badList.length >= 1, '损坏的 full-sync.bin 必须改名为 .bad-<ts>');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('W1.3 selfWidHash 换号清游标与索引 + 四路清理钩子（onTokenGone 留周期与索引；logout/personChanged/403 revoked 全清）', async () => {
    assert.ok(fullSyncMod && typeof fullSyncMod.createFullSync === 'function');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-w1c-'));
    try {
      let nowMs = Date.UTC(2026, 10, 1, 12, 0, 0);
      const safe = makeSafeStorage({ ok: true });
      const accA = { id: 'acc-1', mode: 'web', teamId: '22222222-2222-4222-8222-222222222222', teamCrm: true, teamHidden: false };
      let uploads = 0;
      let curSelfWidHash = '1111222233334444';
      let sliceCalls = 0;
      const team = {
        enrolled: () => true,
        tokenPlain: () => 'tok-w1c',
        handleAuthFailure: () => null,
        post: async (_p, body) => {
          uploads += 1;
          return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
        },
      };
      const engine = fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team,
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA],
        crmOn: (a) => Boolean(a && a.teamId && a.teamCrm && !a.teamHidden),
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'lukas.braun@example.de',
        runM1Slice: async ({ cursor }) => {
          sliceCalls += 1;
          if (!cursor) {
            return {
              ok: true,
              done: false,
              cursor: { afterKey: 'raw-cursor-key-1', keyType: 'string' },
              selfWidHash: curSelfWidHash,
              items: [{ mid: 'false_491511110001@c.us_ID-0001', peer: '491511110001', out: false, at: nowMs - 86400000, text: 'hello' }],
              skip_lid: 0,
              skip_media: 0,
            };
          }
          return {
            ok: true,
            done: true,
            cursor: null,
            selfWidHash: curSelfWidHash,
            items: [{ mid: 'false_491511110001@c.us_ID-0002', peer: '491511110001', out: false, at: nowMs - 86400000, text: 'world' }],
            skip_lid: 0,
            skip_media: 0,
          };
        },
        log: () => {},
      });
      engine.setFullSyncDays(30);
      await engine.tick(); // batch 1, cursor = raw-cursor-key-1
      assert.strictEqual(uploads, 1);

      // selfWidHash 变化：清空游标和 8B 索引并从头重扫
      nowMs += 20000;
      curSelfWidHash = '9999888877776666';
      await engine.tick(); // 应检测到 selfWidHash 变更，清旧游标和索引，重新上传
      assert.strictEqual(uploads, 2);

      // 完成本轮
      nowMs += 20000;
      await engine.tick();
      assert.strictEqual(uploads, 3);

      // onTokenGone (401/403 disabled)：清 cursor，保留 lastCycleCompletedAt 与 8B 索引
      const idxBefore = fs.readdirSync(dir).filter((f) => f.startsWith('full-sync-idx-'));
      assert.strictEqual(idxBefore.length, 1);
      engine.onTokenGone();
      const decAfterTokenGone = JSON.parse(safe.decryptString(fs.readFileSync(path.join(dir, 'full-sync.bin'))));
      const recAfter = decAfterTokenGone.accounts[accA.teamId];
      assert.strictEqual(recAfter.cursor, null, 'onTokenGone 必须清除原始游标键');
      assert.ok(recAfter.lastCycleCompletedAt > 0, 'onTokenGone 必须保留 lastCycleCompletedAt');
      assert.strictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('full-sync-idx-')).length, 1, 'onTokenGone 必须保留 8B 索引');

      // 创建残留 .tmp 与 .bad-123 验证 onLogout / onPersonChanged / onRevoked 物理全清
      fs.writeFileSync(path.join(dir, 'full-sync.bin.tmp'), 'tmp');
      fs.writeFileSync(path.join(dir, 'full-sync.bin.bad-123'), 'bad');
      engine.onLogout();
      assert.strictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('full-sync')).length, 0, 'onLogout 必须物理清除全部 full-sync 文件');

      // 验证 TeamSync 403 { revoked: true } 触发 hooks.onRevoked -> fullSync.onRevoked 全清
      const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-team-rev-'));
      try {
        let revokedHookHits = 0;
        const ts = new TeamSync({
          dir: tDir,
          safeStorage: safe,
          appVersion: '1.0.47',
          platform: 'darwin',
          hooks: {
            accounts: () => [],
            save: () => {},
            statusOf: () => ({}),
            deviceInfo: () => ({}),
            park: () => {},
            unpark: () => {},
            createSeat: () => ({}),
            refresh: () => {},
            onRevoked: () => { revokedHookHits += 1; engine.onRevoked(); },
          },
        });
        ts.state.deviceId = '33333333-3333-4333-8333-333333333333';
        ts.state.token = safe.encryptString('tok-rev').toString('base64');
        fs.writeFileSync(path.join(dir, 'full-sync.bin'), 'x');
        fs.writeFileSync(path.join(dir, 'full-sync-idx-abcdef.bin'), 'y');
        fs.writeFileSync(path.join(dir, 'full-sync.bin.bad-999'), 'z');
        const res = ts.handleAuthFailure(403, { revoked: true, device_id: ts.state.deviceId }, 'tok-rev');
        assert.ok(res && res.revoked === true);
        assert.strictEqual(revokedHookHits, 1, '403 { revoked: true } 必须触发 hooks.onRevoked');
        assert.strictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('full-sync')).length, 0, 'onRevoked 必须物理清除全部文件');
      } finally {
        fs.rmSync(tDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------- W2 ----------------
  await test('W2.1 多账号 Round-Robin 均衡轮转 + 忽略轻量号 + 实时 CrmUploader.isRecentlyBusy(15000) 立即让路', async () => {
    assert.ok(fullSyncMod && typeof fullSyncMod.createFullSync === 'function');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-w2-'));
    try {
      let nowMs = Date.UTC(2026, 10, 2, 10, 0, 0);
      const safe = makeSafeStorage({ ok: true });
      const accA = { id: 'a1', mode: 'web', teamId: 'aaaa1111-1111-4111-8111-111111111111', teamCrm: true };
      const accB = { id: 'b2', mode: 'web', teamId: 'bbbb2222-2222-4222-8222-222222222222', teamCrm: true };
      const accLite = { id: 'l3', mode: 'lite', teamId: 'cccc3333-3333-4333-8333-333333333333', teamCrm: true };

      // 先测 CrmUploader.isRecentlyBusy(15000)
      const qDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-q-w2-'));
      const { CrmQueue } = require('../src/crm/queue');
      const q = new CrmQueue({ dir: qDir, safeStorage: safe, now: () => nowMs });
      q.enable('a1');
      q.add('a1', { mid: 'false_491511110009@c.us_RT0001', peer: '491511110009', out: false, at: nowMs, text: 'live msg' });
      const rtTeam = {
        enrolled: () => true,
        tokenPlain: () => 'tok-rt',
        post: async () => ({ status: 200, data: { ok: true, results: ['stored'] } }),
      };
      const uploader = new CrmUploader({ queue: q, team: rtTeam, accounts: () => [accA], crmOn: () => true, now: () => nowMs });
      assert.strictEqual(typeof uploader.isRecentlyBusy, 'function', 'CrmUploader 必须提供 isRecentlyBusy');
      assert.strictEqual(uploader.isRecentlyBusy(15000), false);
      await uploader.run();
      assert.ok(uploader.lastActivityAt === nowMs, 'CrmUploader 上传后必须更新 lastActivityAt');
      assert.strictEqual(uploader.isRecentlyBusy(15000), true, '刚上传完 15 秒内 isRecentlyBusy 必须为 true');
      nowMs += 14999;
      assert.strictEqual(uploader.isRecentlyBusy(15000), true);
      nowMs += 1;
      assert.strictEqual(uploader.isRecentlyBusy(15000), false, '超过 15 秒后 isRecentlyBusy 为 false');
      fs.rmSync(qDir, { recursive: true, force: true });

      const order = [];
      const team = {
        enrolled: () => true,
        tokenPlain: () => 'tok-rr',
        handleAuthFailure: () => null,
        post: async (_p, body) => {
          order.push(body.team_id);
          return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
        },
      };
      let realtimeBusy = false;
      const engine = fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team,
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA, accLite, accB],
        crmOn: (a) => Boolean(a && a.teamId && a.teamCrm),
        isLite: (a) => a.mode === 'lite',
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => realtimeBusy,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'nina.klein@example.de',
        runM1Slice: async ({ acc, cursor }) => {
          const batchNo = cursor ? 2 : 1;
          return {
            ok: true,
            done: batchNo === 2,
            cursor: batchNo === 1 ? { afterKey: `k-${acc.id}-1`, keyType: 'string' } : null,
            selfWidHash: `hash-${acc.id}`.padEnd(16, '0'),
            items: [{ mid: `false_491510000010@c.us_${acc.id}-B${batchNo}`, peer: '491510000010', out: false, at: nowMs - 86400000, text: `msg ${acc.id} ${batchNo}` }],
            skip_lid: 0,
            skip_media: 0,
          };
        },
        log: () => {},
      });

      // 未收到 fullSyncDays 前不启动
      assert.strictEqual(await engine.tick(), false, 'fullSyncDays 初始 null 不得启动');
      engine.setFullSyncDays(30);

      // 实时忙碌时必须让路
      realtimeBusy = true;
      assert.strictEqual(await engine.tick(), false, '实时忙碌必须让路');
      realtimeBusy = false;

      // 连续 4 步 Round-Robin：A1 -> B1 -> A2 -> B2（每次间隔 15s）
      for (let i = 0; i < 4; i += 1) {
        await engine.tick();
        nowMs += 15000;
      }
      assert.deepStrictEqual(order, [accA.teamId, accB.teamId, accA.teamId, accB.teamId], `Round-Robin 顺序不对：${JSON.stringify(order)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('W2.2 429 退避不推进游标 + idb_err>=3 24h 熔断不切 m2 + 办法 1->2 白名单回退 + fullSyncDays 30->7 热切换', async () => {
    assert.ok(fullSyncMod && typeof fullSyncMod.createFullSync === 'function');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-w2b-'));
    try {
      let nowMs = Date.UTC(2026, 10, 5, 10, 0, 0);
      const safe = makeSafeStorage({ ok: true });
      const accA = { id: 'a1', mode: 'web', teamId: 'dddd1111-1111-4111-8111-111111111111', teamCrm: true };
      const accB = { id: 'b2', mode: 'web', teamId: 'eeee2222-2222-4222-8222-222222222222', teamCrm: true };
      const logs = [];
      let m2Calls = 0;
      let m1Behavior = { a1: 'idb_err', b2: 'no_key' };
      let postBehavior = { status: 200, data: { ok: true } };
      let postCount = 0;

      const team = {
        enrolled: () => true,
        tokenPlain: () => 'tok-w2b',
        handleAuthFailure: () => null,
        post: async (_p, body) => {
          postCount += 1;
          if (postBehavior.status === 200) {
            return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
          }
          return postBehavior;
        },
      };

      const engine = fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team,
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA, accB],
        crmOn: () => true,
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'sophie.martin@example.fr',
        runM1Slice: async ({ acc }) => {
          const b = m1Behavior[acc.id];
          if (b === 'ok') {
            return {
              ok: true,
              done: true,
              cursor: null,
              selfWidHash: `sw-${acc.id}`.padEnd(16, '0'),
              items: [{ mid: `false_33612345678@c.us_${acc.id}-${nowMs}`, peer: '33612345678', out: false, at: nowMs - 86400000, text: 'bonjour' }],
              skip_lid: 0,
              skip_media: 0,
            };
          }
          return { ok: false, why: b, done: true, items: [] };
        },
        runM2Slice: async ({ acc }) => {
          m2Calls += 1;
          return {
            ok: true,
            done: true,
            cursor: null,
            selfWidHash: `sw-${acc.id}`.padEnd(16, '0'),
            items: [{ mid: `false_33612345678@c.us_M2-${acc.id}-${m2Calls}`, peer: '33612345678', out: false, at: nowMs - 86400000, text: 'from m2' }],
            skip_lid: 0,
            skip_media: 0,
          };
        },
        log: (l) => logs.push(l),
      });
      engine.setFullSyncDays(30);

      // 1) a1 连续 3 次 idb_err -> 触发 24h 熔断 (idb_err_cap)，绝不切 m2
      //    b2 首次 no_key -> 切 m2 -> 下一轮 m2 成功上传
      for (let i = 0; i < 6; i += 1) {
        await engine.tick();
        nowMs += 70 * 1000;
      }
      assert.ok(logs.some((l) => l.includes('why=idb_err_cap')), `应触发 idb_err_cap 熔断，实际日志：${logs.join('\n')}`);
      assert.strictEqual(m2Calls, 1, '仅 b2(no_key) 切 m2 并运行一次，a1(idb_err) 绝不切 m2');
      assert.strictEqual(postCount, 1);

      // 2) 热切换 fullSyncDays: 30 -> 7，10 天前完成的 b2 立即到期
      nowMs += 10 * 86400 * 1000;
      // 先在 30 天周期下，a1(已过24h冷却)切 ok，b2(10天<30天)未到期
      m1Behavior.a1 = 'ok';
      // 先测试 429 history_paused 不推进游标且全局退避
      postBehavior = { status: 429, data: { ok: false, error: 'history_paused', retry_after_s: 1800 } };
      await engine.tick(); // a1 遇 429 history_paused
      const pAfter429 = postCount;
      nowMs += 60 * 1000;
      assert.strictEqual(await engine.tick(), false, 'history_paused 退避期内不应再发包');
      assert.strictEqual(postCount, pAfter429);

      // 退避期满后改 429 history_budget
      nowMs += 1800 * 1000;
      postBehavior = { status: 429, data: { ok: false, error: 'history_budget', retry_after_s: 3600 } };
      await engine.tick();
      const pAfterBudget = postCount;
      nowMs += 60 * 1000;
      assert.strictEqual(await engine.tick(), false, 'history_budget 退避期内不应再发包');
      assert.strictEqual(postCount, pAfterBudget);

      // 退避期满后改 429 history_peer_cap（按号退避）并同时热切 fullSyncDays=7 让 b2 到期
      nowMs += 3600 * 1000;
      engine.setFullSyncDays(7);
      postBehavior = { status: 429, data: { ok: false, error: 'history_peer_cap', retry_after_s: 7200 } };
      await engine.tick(); // a1 遇 history_peer_cap，仅 a1 退避
      postBehavior = { status: 200, data: { ok: true } };
      nowMs += 15 * 1000;
      // b2（距离上次完成已 > 10 天 >= 7 天）在热切 7 天后立即执行（新周期先试 m1 -> no_key 切 m2 -> m2 上传）
      await engine.tick();
      nowMs += 15 * 1000;
      await engine.tick();
      assert.strictEqual(m2Calls, 2, 'fullSyncDays 从 30 热切为 7 后，10 天前完成的 b2 应立即到期再跑');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('W2.3 TeamSync 解析 /api/device/sync 返回的 full_sync_days 并回调 onFullSyncDays', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-team-fsd-'));
    try {
      const safe = makeSafeStorage({ ok: true });
      const seen = [];
      let srvDays = 30;
      const ts = new TeamSync({
        dir,
        safeStorage: safe,
        appVersion: '1.0.47',
        platform: 'darwin',
        fetchImpl: async () => ({
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          text: async () => JSON.stringify({ ok: true, seats: [], cursor: 1, next_sync_s: 120, full_sync_days: srvDays }),
        }),
        hooks: {
          accounts: () => [],
          save: () => {},
          statusOf: () => ({}),
          deviceInfo: () => ({}),
          park: () => {},
          unpark: () => {},
          createSeat: () => ({}),
          refresh: () => {},
          onFullSyncDays: (d) => seen.push(d),
        },
      });
      ts.state.deviceId = '44444444-4444-4444-8444-444444444444';
      ts.state.token = safe.encryptString('tok-fsd').toString('base64');
      await ts.doSync();
      srvDays = 7;
      await ts.doSync();
      srvDays = 0;
      await ts.doSync();
      srvDays = 999; // 非法忽略
      await ts.doSync();
      assert.deepStrictEqual(seen, [30, 7, 0], `full_sync_days 解析序列不符：${JSON.stringify(seen)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------- W3 ----------------
  await test('W3.1 日志脱敏全矩阵（fmtCount 百万逗号 + 全部 why 穿透 scrubLine/stripPii 零损）', async () => {
    assert.ok(fullSyncMod && typeof fullSyncMod.formatLogLine === 'function' && typeof fullSyncMod.fmtCount === 'function');
    assert.strictEqual(fullSyncMod.fmtCount(0), '0');
    assert.strictEqual(fullSyncMod.fmtCount(999999), '999999');
    assert.strictEqual(fullSyncMod.fmtCount(1000000), '1,000,000');
    assert.strictEqual(fullSyncMod.fmtCount(12345678), '12,345,678');

    const methods = ['m1', 'm2', 'm3', 'none'];
    const states = ['ok', 'partial', 'skip', 'fail'];
    const whys = [
      'ok', 'no_db', 'bad_schema', 'no_key', 'key_locked', 'dec_fail', 'all_opaque',
      'idb_err', 'idb_err_cap', 'no_login', 'timeout', 'aborted', 'mem_no_store', 'mem_err',
      'history_paused', 'history_budget', 'history_peer_cap', 'rate', 'offline', 'paused',
      'auth', 'upgrade', 'bad_resp', 'mode_err',
      'text_locked', 'page_no_api', 'page_no_text', 'page_err',
    ];
    const counts = [0, 150, 999999, 1000000, 12345678];
    for (const method of methods) {
      for (const state of states) {
        for (const why of whys) {
          const n = counts[(why.length + method.length) % counts.length];
          const line = fullSyncMod.formatLogLine({
            slot: 'a1b2c3',
            method,
            state,
            why,
            extracted: n,
            stored: n,
            dup: 42,
            skip_lid: 3,
            skip_media: 7,
            cycle: '2026-12-16',
          });
          assert.ok(!line.includes('\u00b7'), `禁止中点：${line}`);
          assert.ok(line.length < logUpload.LINE_MAX, `日志行超长：${line.length}`);
          assert.strictEqual(logUpload.scrubLine(line), line, `scrubLine 改动：\n原：${line}\n新：${logUpload.scrubLine(line)}`);
          assert.strictEqual(serverScrubLine(line), line, `serverScrubLine 改动：\n原：${line}\n新：${serverScrubLine(line)}`);
          assert.strictEqual(diagCopy.stripPii(line), line, `stripPii 改动：\n原：${line}\n新：${diagCopy.stripPii(line)}`);
        }
      }
    }
  });

  await test('W3.2 办法 2 物理安全红线与 main.js 接线断言 + sync-probe 保持关闭', async () => {
    assert.strictEqual(syncProbeMod.ENABLED, false, 'sync-probe 必须保持关闭');
    const memSrc = fs.readFileSync(path.join(root, 'src', 'full-sync-mem.js'), 'utf8');
    for (const forbidden of [
      'webpackChunk', 'loadEarlierMsgs', 'loadEarlier', 'getMessagesById',
      'syncHistory', 'sendSeen', 'markSeen', 'openChat', 'requireLazy', 'window.__', 'postMessage',
    ]) {
      assert.ok(!memSrc.includes(forbidden), `src/full-sync-mem.js 严禁出现 ${forbidden}`);
    }
    assert.ok(memSrc.includes('Object.getOwnPropertyDescriptor'), 'full-sync-mem.js 必须使用 ownData 描述符直读');
    assert.ok(memSrc.includes('JSON.stringify'), 'full-sync-mem.js 必须用 JSON.stringify 回传');

    for (const hook of [
      "require('./full-sync')",
      'fullSync?.isScanning(',
      'fullSync?.abortAll()',
      'fullSync?.noteResume()',
      'fullSync?.onPersonChanged()',
      'fullSync?.onTokenGone()',
      'fullSync?.onRevoked()',
      'fullSync?.onLogout()',
      'fullSync?.setFullSyncDays(',
      'fullSync?.reconcileAccounts()',
    ]) {
      assert.ok(mainSrc.includes(hook), `src/main.js 缺少接线：${hook}`);
    }
  });

  // ---------------- R1 审计回归测试（Blocker 1 / Blocker 2 / Important 1 / Nit 1） ----------------
  await test('R1-B1 在途 team.post 挂起期间触发 onLogout/onPersonChanged/onRevoked/onRemoveAccount，返回 200/错误后磁盘零 full-sync-idx-*.bin 残留', async () => {
    const scenarios = [
      { name: 'onLogout+200', trigger: (eng) => eng.onLogout(), settle: 'ok' },
      { name: 'onLogout+reject', trigger: (eng) => eng.onLogout(), settle: 'reject' },
      { name: 'onPersonChanged+200', trigger: (eng) => eng.onPersonChanged(), settle: 'ok' },
      { name: 'onRevoked+429', trigger: (eng) => eng.onRevoked(), settle: '429' },
      { name: 'onRemoveAccount+200', trigger: (eng, acc) => eng.onRemoveAccount(acc), settle: 'ok' },
      { name: 'onRemoveAccount+multiChunkAbort', trigger: (eng, acc) => eng.onRemoveAccount(acc), settle: 'multi_chunk_abort' },
    ];
    for (const sc of scenarios) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-r1b1-'));
      try {
        const nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
        const safe = makeSafeStorage({ ok: true });
        const accA = { id: 'r1-acc', mode: 'web', teamId: '77777777-7777-4777-8777-777777777777', teamCrm: true, teamHidden: false };
        let releasePost = null;
        let postStarted = null;
        const postStartedP = new Promise((r) => { postStarted = r; });
        let postCalls = 0;
        const longText = 'A'.repeat(3800);
        const items = sc.settle === 'multi_chunk_abort'
          ? Array.from({ length: 60 }, (_, i) => ({
            mid: `false_491511112222@c.us_MC_${String(i).padStart(4, '0')}`,
            peer: '491511112222',
            out: false,
            at: nowMs - 86400 * 1000,
            text: `${longText}_${i}`,
          }))
          : [{ mid: 'false_491511112222@c.us_INFLIGHT_1', peer: '491511112222', out: false, at: nowMs - 86400 * 1000, text: 'hello inflight' }];

        const team = {
          enrolled: () => true,
          tokenPlain: () => 'tok-r1b1',
          handleAuthFailure: () => null,
          post: (_p, body) => {
            postCalls += 1;
            if (sc.settle === 'multi_chunk_abort' && postCalls === 1) {
              // 第 1 块成功返回，紧接着在进入第 2 块前触发删除/中止
              return Promise.resolve({ status: 200, data: { ok: true, results: body.items.map(() => 'stored') } });
            }
            if (postStarted) { postStarted(); postStarted = null; }
            return new Promise((resolve, reject) => {
              releasePost = () => {
                if (sc.settle === 'reject') reject(new Error('net down'));
                else if (sc.settle === '429') resolve({ status: 429, data: { ok: false, error: 'rate', retry_after_s: 60 } });
                else resolve({ status: 200, data: { ok: true, results: body.items.map(() => 'stored') } });
              };
            });
          },
        };

        const eng = fullSyncMod.createFullSync({
          dir,
          safeStorage: safe,
          team,
          now: () => nowMs,
          sleep: async () => {},
          uptimeSec: () => 300,
          getAccounts: () => [accA],
          crmOn: () => true,
          isLite: () => false,
          getLoginState: () => 'logged_in',
          getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
          isGlobalBusy: () => false,
          isAccountBusy: () => false,
          isRealtimeBusy: () => false,
          isWindowFocused: () => false,
          isLocked: () => false,
          getPage: () => 'account',
          getSystemIdleTime: () => 120,
          getLastTypedAt: () => 0,
          getMember: () => 'clara.schmidt@example.de',
          getOwnPhone: () => '+491519990000',
          runM1Slice: async () => ({ ok: true, done: true, cursor: null, selfWidHash: 'aaaa1111bbbb2222', items, skip_lid: 0, skip_media: 0 }),
          log: () => {},
        });
        eng.setFullSyncDays(30);

        const tickP = eng.tick();
        await postStartedP;
        // 挂起期间触发退登/换人/停用/删号
        sc.trigger(eng, accA);
        releasePost();
        await tickP;

        const leftover = fs.readdirSync(dir).filter((f) => f.startsWith('full-sync-idx-'));
        assert.strictEqual(leftover.length, 0, `${sc.name}: 绝不能复活 full-sync-idx-*.bin（残留：${leftover.join(',')}）`);
        if (sc.name !== 'onRemoveAccount+200' && sc.name !== 'onRemoveAccount+multiChunkAbort') {
          const allLeft = fs.readdirSync(dir).filter((f) => f.startsWith('full-sync'));
          assert.strictEqual(allLeft.length, 0, `${sc.name}: 全清后绝不能复活任何 full-sync 文件（残留：${allLeft.join(',')}）`);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  await test('R1-B2 isJsonSafeIdbKey 递归校验合法/非法 IDB 主键与 -0 规整', async () => {
    assert.strictEqual(typeof fullSyncPage.isJsonSafeIdbKey, 'function', 'full-sync-page 必须导出 isJsonSafeIdbKey');
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey('abc'), true);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(42), true);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(-0), true);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(['chat@c.us', 1700000000]), true);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(NaN), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(Infinity), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(new Uint8Array([1, 2, 3])), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(new ArrayBuffer(8)), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(new Date()), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(['chat@c.us', new Date()]), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey(['chat@c.us', new Uint8Array([9])]), false);
    assert.strictEqual(fullSyncPage.isJsonSafeIdbKey([[[[[[[[[1]]]]]]]]]), false, '深度 >= 8 必须拒绝');
  });

  await test('R1-I1 办法 2 execM2 解析 selfPhone 生成 selfWidHash 并删除原始 selfPhone，换号触发 resetAccountForWidChange', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-r1i1-'));
    try {
      let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
      const safe = makeSafeStorage({ ok: true });
      const accA = { id: 'm2-sw', mode: 'web', teamId: '88888888-8888-4888-8888-888888888888', teamCrm: true };
      let currentSelfPhone = '491511110001';
      let m2CursorsSeen = [];
      let uploads = 0;

      const eng = fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team: {
          enrolled: () => true,
          tokenPlain: () => 'tok-r1i1',
          handleAuthFailure: () => null,
          post: async (_p, body) => { uploads += 1; return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } }; },
        },
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA],
        crmOn: () => true,
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'nina.klein@example.de',
        getOwnPhone: () => '', // 模拟主进程 ownPhone 尚未更新，全靠 m2 实时回传 selfPhone
        runIsolated: async () => ({ ok: true, value: { ok: false, why: 'no_db', done: true, items: [], selfWidHash: fullSyncMod.selfWidHashOf(currentSelfPhone) } }),
        runMainReadonly: async (_wc, code) => {
          const m = /"afterMsgId":"([^"]*)"/.exec(code);
          const afterMsgId = m ? m[1] : '';
          m2CursorsSeen.push(afterMsgId);
          return {
            ok: true,
            value: JSON.stringify({
              ok: true,
              why: 'ok',
              done: Boolean(afterMsgId),
              cursor: afterMsgId ? null : { afterChatJid: '491510000123@c.us', afterMsgId: 'M2_CUR_1' },
              selfPhone: currentSelfPhone,
              items: [{ mid: `false_491510000123@c.us_M2_${afterMsgId ? '2' : '1'}`, peer: '491510000123', out: false, at: nowMs - 86400000, text: 'hello m2' }],
              skip_lid: 0,
              skip_media: 0,
            }),
          };
        },
        log: () => {},
      });
      eng.setFullSyncDays(30);
      await eng.tick(); // m1 no_db -> switch m2
      nowMs += 15000;
      await eng.tick(); // m2 batch 1 with selfPhone = 491511110001 -> cursor = M2_CUR_1
      assert.strictEqual(uploads, 1);

      // 页面换号登录 491519990002 -> m2 检测到 selfWidHash 变更，重置游标与 8B 索引并从头重扫
      nowMs += 15000;
      currentSelfPhone = '491519990002';
      await eng.tick(); // 检测到换号 -> resetAccountForWidChange (清游标与旧 8B 索引 -> m1 no_db -> 切回 m2)
      const decMid = JSON.parse(safe.decryptString(fs.readFileSync(path.join(dir, 'full-sync.bin'))));
      assert.strictEqual(decMid.accounts[accA.teamId].cursor, null, 'm2 换号后必须立即清空游标');
      assert.strictEqual(decMid.accounts[accA.teamId].selfWidHash, fullSyncMod.selfWidHashOf('491519990002'), 'm2 换号后必须落盘新 selfWidHash');
      assert.strictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('full-sync-idx-')).length, 0, 'm2 换号后必须删除旧 8B 索引');
      assert.ok(!JSON.stringify(decMid).includes('491519990002'), '落盘状态不得残留明文 selfPhone');
      nowMs += 15000;
      await eng.tick(); // 新号在 m2 从空游标重新起跑
      assert.strictEqual(m2CursorsSeen.filter((c) => c === '').length, 2, `m2 换号后应从空游标重新扫描（实测 ${JSON.stringify(m2CursorsSeen)}）`);
      assert.strictEqual(uploads, 2, 'm2 换号后新号应重新上传');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('R1-N1 200 畸形响应 bad_resp 保存前序已成功分块索引并设置退避 + loadIdx/saveIdx 清零 keyBuf', async () => {
    const fsSrc = fs.readFileSync(path.join(root, 'src', 'full-sync.js'), 'utf8');
    assert.ok((fsSrc.match(/keyBuf\.fill\(0\)/g) || []).length >= 2, 'loadIdx 与 saveIdx 的 finally 必须均对 keyBuf 执行 fill(0)');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waswitch-fs-r1n1-'));
    try {
      let nowMs = Date.UTC(2026, 11, 16, 14, 0, 0);
      const safe = makeSafeStorage({ ok: true });
      const accA = { id: 'n1-acc', mode: 'web', teamId: '99999999-9999-4999-8999-999999999999', teamCrm: true };
      const longText = 'B'.repeat(3800);
      // 60 条 * 3800 字节 ≈ 228KB > 180KB -> 拆分为 2 个 chunk
      const items = Array.from({ length: 60 }, (_, i) => ({
        mid: `false_491511112222@c.us_N1_${String(i).padStart(4, '0')}`,
        peer: '491511112222',
        out: false,
        at: nowMs - 86400 * 1000,
        text: `${longText}_${i}`,
      }));
      let callNo = 0;
      const chunk1Count = [];
      const eng = fullSyncMod.createFullSync({
        dir,
        safeStorage: safe,
        team: {
          enrolled: () => true,
          tokenPlain: () => 'tok-r1n1',
          handleAuthFailure: () => null,
          post: async (_p, body) => {
            callNo += 1;
            if (callNo === 1) {
              chunk1Count.push(body.items.length);
              return { status: 200, data: { ok: true, results: body.items.map(() => 'stored') } };
            }
            // 第 2 块返回 200 但 results 长度不匹配 (bad_resp)
            return { status: 200, data: { ok: true, results: [] } };
          },
        },
        now: () => nowMs,
        sleep: async () => {},
        uptimeSec: () => 300,
        getAccounts: () => [accA],
        crmOn: () => true,
        isLite: () => false,
        getLoginState: () => 'logged_in',
        getWebContents: () => ({ isDestroyed: () => false, isLoading: () => false }),
        isGlobalBusy: () => false,
        isAccountBusy: () => false,
        isRealtimeBusy: () => false,
        isWindowFocused: () => false,
        isLocked: () => false,
        getPage: () => 'account',
        getSystemIdleTime: () => 120,
        getLastTypedAt: () => 0,
        getMember: () => 'nina.klein@example.de',
        getOwnPhone: () => '+491519990000',
        runM1Slice: async () => ({ ok: true, done: true, cursor: null, selfWidHash: 'aaaa1111bbbb2222', items, skip_lid: 0, skip_media: 0 }),
        log: () => {},
      });
      eng.setFullSyncDays(30);
      await eng.tick();
      assert.strictEqual(callNo, 2, '应拆分成 2 个 chunk 上传');
      const idxFiles = fs.readdirSync(dir).filter((f) => f.startsWith('full-sync-idx-'));
      assert.strictEqual(idxFiles.length, 1, 'bad_resp 前必须把第 1 个已成功分块写入 8B 索引');
      const decState = JSON.parse(safe.decryptString(fs.readFileSync(path.join(dir, 'full-sync.bin'))));
      assert.ok(decState.accounts[accA.teamId].cooldownUntil > nowMs, 'bad_resp 必须设置 rec.cooldownUntil 退避');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (failures) {
    console.error(`check-full-sync: ${failures} 项失败`);
    process.exit(1);
  }
  console.log('check-full-sync: ok');
})();
