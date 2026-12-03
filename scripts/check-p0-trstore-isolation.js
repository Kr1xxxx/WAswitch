// P0-4 行为级自检：Windows 同机多用户 D:\WAswitch\translations 必须遵循 owner.json 归属隔离。
// 1. 仅当前 Windows 用户实际拥有 D:\WAswitch 所有权时 pickDir 才选 D:\WAswitch\translations；
// 2. 非归属用户（User B / broken owner / 未知旧数据 / shared / fallback）回退到自己的 userData/translations，
//    setupFloatCore / migrate 绝不把 C 盘译文迁入他人 D:\WAswitch\translations、不删源文件，outcache 自动隔离在当前用户目录；
// 3. 单用户/原归属用户（新装 / 已搬家 / 1.0.1 指针）与 macOS / Linux 100% 零回归。
// 运行：node scripts/check-p0-trstore-isolation.js（不联网，不需要 Electron）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const dd = require('../src/datadir');
const { TrStore, pickDir, migrate, textKey } = require('../src/trstore');
const { makeOutTranslate, OUT_ACC, OUT_CHAT } = require('../src/outcache');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.log(`失败：${name} -> ${e && e.message ? e.message : e}`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p0-tr-iso-'));
let seq = 0;
function makeMachine() {
  const base = path.join(tmpRoot, `m${++seq}`);
  const homeA = path.join(base, 'C-UserA', 'WAswitch');
  const homeB = path.join(base, 'C-UserB', 'WAswitch');
  const dRoot = path.join(base, 'D', 'WAswitch');
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  fs.mkdirSync(dRoot, { recursive: true });
  return { base, homeA, homeB, dRoot, dData: path.join(dRoot, 'data'), dTr: path.join(dRoot, 'translations') };
}
const fakeApp = (home, packaged = true) => ({
  paths: { userData: home, sessionData: home },
  isPackaged: packaged,
  getPath(k) { return this.paths[k]; },
  setPath(k, v) { this.paths[k] = v; },
});

(async () => {
  // 1) datadir.ownsRoot 共享所有权接口
  await check('datadir.ownsRoot 正确按 owner.json / dataStart 判定 D:\\WAswitch 归属', async () => {
    assert.strictEqual(typeof dd.ownsRoot, 'function', 'datadir 应导出 ownsRoot');
    const m = makeMachine();
    const appA = fakeApp(m.homeA);
    const startA = dd.apply(appA, { platform: 'win32', root: m.dRoot });
    assert.strictEqual(startA.dir, m.dData);
    assert.strictEqual(dd.ownsRoot({ root: m.dRoot, dataStart: startA }), true, '归属用户 User A 拥有 D 盘');
    assert.strictEqual(dd.ownsRoot({ root: m.dRoot, home: m.homeA }), true, '仅传 home 的 User A 也认得出');

    const appB = fakeApp(m.homeB);
    const startB = dd.apply(appB, { platform: 'win32', root: m.dRoot });
    assert.strictEqual(startB.dir, m.homeB);
    assert.strictEqual(dd.ownsRoot({ root: m.dRoot, dataStart: startB }), false, '非归属用户 User B 不拥有 D 盘');
    assert.strictEqual(dd.ownsRoot({ root: m.dRoot, home: m.homeB }), false, '仅传 home 的 User B 不拥有 D 盘');
  });

  // 2) 多用户核心隔离：User A 用 D:\WAswitch\translations，User B 回退到自己的 C 盘目录，绝不混入/删文件，outcache 隔离
  await check('Windows 多用户：User B 的 pickDir / migrate / outcache 彻底隔离，绝不污染 User A 的 D:\\WAswitch\\translations', async () => {
    const m = makeMachine();
    // User A 先启动并拥有 D:\WAswitch\data
    const appA = fakeApp(m.homeA);
    const startA = dd.apply(appA, { platform: 'win32', root: m.dRoot });
    const trDirA = pickDir(path.join(appA.getPath('userData'), 'translations'), { platform: 'win32', root: m.dRoot, dataStart: startA });
    assert.strictEqual(trDirA, m.dTr, 'User A 拥有 D 盘，译文存 D:\\WAswitch\\translations');
    const storeA = new TrStore(trDirA);
    storeA.put('1', 'chatA', 'Hello from A', { tr: 'A的客户消息', text: 'Hello from A' });
    const outA = makeOutTranslate({ store: () => storeA, translate: async () => ({ text: 'Reply from A', warn: [] }) });
    await outA({ text: 'A的话术', target: 'en', mode: { prompt: 'p' } });
    storeA.flush();
    const aChatFile = path.join(m.dTr, '1', 'chatA.json');
    const aOutFile = path.join(m.dTr, OUT_ACC, `${OUT_CHAT}.json`);
    const aChatBefore = fs.readFileSync(aChatFile);
    const aOutBefore = fs.readFileSync(aOutFile);

    // User B 在同机登录，C 盘已有自己的旧译文
    const appB = fakeApp(m.homeB);
    const startB = dd.apply(appB, { platform: 'win32', root: m.dRoot });
    assert.strictEqual(appB.getPath('userData'), m.homeB);
    const oldTrB = path.join(appB.getPath('userData'), 'translations');
    fs.mkdirSync(path.join(oldTrB, '1'), { recursive: true });
    const bOldFile = path.join(oldTrB, '1', 'chatB.json');
    const bOldContent = JSON.stringify({ [textKey('Bonjour B')]: { tr: 'B的原有译文', text: 'Bonjour B', edited: false, fixed: false, at: 1000 } });
    fs.writeFileSync(bOldFile, bOldContent);

    // pickDir 对 User B 必须回退到 oldTrB（绝不返回 D:\WAswitch\translations）
    const trDirB = pickDir(oldTrB, { platform: 'win32', root: m.dRoot, dataStart: startB });
    assert.strictEqual(trDirB, oldTrB, `User B 必须回退到自己的 C 盘译文目录（实际：${trDirB}）`);
    assert.strictEqual(pickDir(oldTrB, { platform: 'win32', root: m.dRoot, home: m.homeB }), oldTrB, '仅传 home 时 User B 也必须回退');

    // 模拟 translate-ipc.js:setupFloatCore 的完整初始化逻辑（含 migrate 与 outcache）
    if (trDirB !== oldTrB) migrate(oldTrB, trDirB);
    const storeB = new TrStore(trDirB);
    assert.strictEqual(storeB.get('1', 'chatB', 'Bonjour B').tr, 'B的原有译文', 'User B 正常读到自己的 C 盘译文');
    assert.strictEqual(storeB.get('1', 'chatA', 'Hello from A'), null, 'User B 读不到 User A 的译文');
    const outB = makeOutTranslate({ store: () => storeB, translate: async () => ({ text: 'Reply from B', warn: [] }) });
    await outB({ text: 'B的话术', target: 'en', mode: { prompt: 'p' } });
    storeB.flush();

    // 验证：User B 源文件未删，User A 的 D 盘译文和 _out/replies.json 逐字节未动，User B 的 _out/replies.json 落在自己的 C 盘目录
    assert.ok(fs.existsSync(bOldFile), 'User B 的 C 盘原译文文件未被删除');
    assert.ok(!fs.existsSync(path.join(m.dTr, '1', 'chatB.json')), 'User B 的译文未混入 User A 的 D:\\WAswitch\\translations');
    assert.ok(fs.readFileSync(aChatFile).equals(aChatBefore), 'User A 的译文文件逐字节未受影响');
    assert.ok(fs.readFileSync(aOutFile).equals(aOutBefore), 'User A 的 _out/replies.json 逐字节未受影响');
    assert.ok(fs.existsSync(path.join(oldTrB, OUT_ACC, `${OUT_CHAT}.json`)), 'User B 的 outcache 落在当前用户隔离目录');
  });

  // 3) 真实 translate-ipc.js:setupFloatCore 联动 ctx.dataStart（User A 用 D:\WAswitch\translations，User B 隔离留在 C）
  await check('translate-ipc.js:setupFloatCore 透传 ctx.dataStart：User A 用 D，User B 隔离在 C 且不迁入/删文件', async () => {
    const m = makeMachine();
    const appA = fakeApp(m.homeA);
    const startA = dd.apply(appA, { platform: 'win32', root: m.dRoot });
    const oldTrA = path.join(appA.getPath('userData'), 'translations');
    fs.mkdirSync(path.join(oldTrA, '1'), { recursive: true });
    fs.writeFileSync(path.join(oldTrA, '1', 'a.json'), '{"a":{"tr":"A"}}');

    const appB = fakeApp(m.homeB);
    const startB = dd.apply(appB, { platform: 'win32', root: m.dRoot });
    const oldTrB = path.join(m.homeB, 'translations');
    fs.mkdirSync(path.join(oldTrB, '1'), { recursive: true });
    fs.writeFileSync(path.join(oldTrB, '1', 'b.json'), '{"b":{"tr":"B"}}');

    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const origLoad = Module._load;
    const ipcPath = require.resolve('../src/translate-ipc');
    const runSetup = (appObj, startObj) => {
      delete require.cache[ipcPath];
      const fakeElectron = {
        app: appObj,
        session: { fromPartition: () => ({ setProxy: async () => {} }) },
        ipcMain: { handle() {}, on() {} },
        clipboard: {},
        shell: {},
        WebContentsView: function () {},
      };
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest); };
      try {
        const { setupTranslateIpc } = require('../src/translate-ipc');
        const stub = { handleShell() {}, onShell() {}, dataStart: startObj, activeId: '', translator: { raceSet: () => [] }, modeStore: { list: () => [] } };
        const ipc = setupTranslateIpc(new Proxy(stub, { get: (t, k) => (k in t ? t[k] : () => {}) }));
        ipc.setupFloatCore();
        return ipc;
      } finally {
        Module._load = origLoad;
        Object.defineProperty(process, 'platform', origPlatform);
        delete require.cache[ipcPath];
      }
    };

    const ipcA = runSetup(appA, startA);
    assert.strictEqual(ipcA.trStore.dir, m.dTr, `User A 应使用 D:\\WAswitch\\translations（实际：${ipcA.trStore.dir}）`);
    assert.ok(fs.existsSync(path.join(m.dTr, '1', 'a.json')), 'User A 原译文已迁移到 D');
    ipcA.trStore.flush();

    const ipcB = runSetup(appB, startB);
    assert.strictEqual(ipcB.trStore.dir, oldTrB, `User B 应使用自己的隔离目录（实际：${ipcB.trStore.dir}）`);
    assert.ok(fs.existsSync(path.join(oldTrB, '1', 'b.json')), 'User B 的原文件未被 migrate 删掉');
    assert.ok(!fs.existsSync(path.join(m.dTr, '1', 'b.json')), 'User B 的文件未被迁入他人 D 盘');
    ipcB.trStore.flush();
  });

  // 4) 边界场景：broken owner.json、未知旧数据、1.0.1 共用指针被拆分（shared）、D 盘打不开（fallback）、未搬家老电脑、macOS/Linux
  await check('边界场景：broken / 未知旧数据 / shared / fallback 全部回退；单用户与 macOS/Linux 零回归', async () => {
    // 4a: broken owner.json（非指针用户）
    {
      const m = makeMachine();
      fs.mkdirSync(m.dData, { recursive: true });
      fs.writeFileSync(path.join(m.dData, dd.OWNER), '{broken');
      const startB = dd.apply(fakeApp(m.homeB), { platform: 'win32', root: m.dRoot });
      const fb = path.join(m.homeB, 'translations');
      assert.strictEqual(pickDir(fb, { platform: 'win32', root: m.dRoot, dataStart: startB }), fb, 'broken owner 回退 C');
    }
    // 4b: 1.0.1 未知旧数据（无 owner.json 但有 accounts.json）
    {
      const m = makeMachine();
      fs.mkdirSync(m.dData, { recursive: true });
      fs.writeFileSync(path.join(m.dData, 'accounts.json'), '[{"id":"1"}]');
      const startB = dd.apply(fakeApp(m.homeB), { platform: 'win32', root: m.dRoot });
      const fb = path.join(m.homeB, 'translations');
      assert.strictEqual(pickDir(fb, { platform: 'win32', root: m.dRoot, dataStart: startB }), fb, '未知旧数据不共用 D');
      assert.strictEqual(pickDir(fb, { platform: 'win32', root: m.dRoot }), fb, '未传身份时若 D 有已有数据也不误用');
    }
    // 4c: 1.0.1 共用指针被拆开（shared）
    {
      const m = makeMachine();
      fs.mkdirSync(m.dData, { recursive: true });
      fs.writeFileSync(path.join(m.dData, 'accounts.json'), '[{"id":"1"}]');
      fs.writeFileSync(path.join(m.homeA, dd.POINTER), JSON.stringify({ dir: m.dData, cleanC: false }));
      fs.writeFileSync(path.join(m.homeB, dd.POINTER), JSON.stringify({ dir: m.dData, cleanC: false }));
      const startA = dd.apply(fakeApp(m.homeA), { platform: 'win32', root: m.dRoot });
      const startB = dd.apply(fakeApp(m.homeB), { platform: 'win32', root: m.dRoot });
      assert.strictEqual(pickDir(path.join(startA.dir, 'translations'), { platform: 'win32', root: m.dRoot, dataStart: startA }), m.dTr, '原归属用户 User A 继续用 D');
      assert.strictEqual(startB.shared, m.dData);
      const fbB = path.join(m.homeB, 'translations');
      assert.strictEqual(pickDir(fbB, { platform: 'win32', root: m.dRoot, dataStart: startB }), fbB, '被拆开的 User B 用自己的 C');
    }
    // 4d: D 盘拔掉（fallback: true）
    {
      const m = makeMachine();
      const fbA = path.join(m.homeA, 'translations');
      const startFallback = { active: true, dir: m.homeA, home: m.homeA, root: m.dRoot, fallback: true, shared: '' };
      assert.strictEqual(pickDir(fbA, { platform: 'win32', root: m.dRoot, dataStart: startFallback }), fbA, 'fallback=true 必须用 C');
    }
    // 4e: macOS / Linux 零回归
    {
      const m = makeMachine();
      const fb = path.join(m.homeA, 'translations');
      assert.strictEqual(pickDir(fb, { platform: 'darwin', root: m.dRoot }), fb, 'macOS 不变');
      assert.strictEqual(pickDir(fb, { platform: 'linux', root: m.dRoot }), fb, 'Linux 不变');
    }
  });

  // 5) 确认 main.js 已把 dataStart 暴露给 ctx
  await check('main.js 将 dataStart 暴露给 ctx 供 translate-ipc 使用', async () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const ctxBlock = mainSrc.slice(mainSrc.indexOf('const ctx = {'), mainSrc.indexOf('const trIpc = setupTranslateIpc(ctx);'));
    assert.ok(/\bdataStart\b/.test(ctxBlock), 'ctx 应包含 dataStart');
  });

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
