// 内存回收与辅助窗口生命周期自检（纯 Node，不需要 Electron）：node scripts/check-memory.js
// 覆盖：设置迁移（memDefaults 3 -> 4 -> 5 -> 6，第 5 版 Windows 默认开机自启，第 6 版聊天锁默认关）、新默认线与防误刷护栏、启动参数合并、
// 多网页号后台降级、通知弹窗与划词翻译视图的懒创建/闲置销毁/护栏/竞态安全。
const Module = require('module');
const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mem-'));

let fakeNow = Date.now();
const realDateNow = Date.now;
Date.now = () => fakeNow;

const usage = new Map(); // pid -> MB
const switches = new Map(); // 假的 app.commandLine
let hwAccelOff = 0;

// ---- 假的 Electron（同时支持 memory / popup / sel-translate 纯 Node 单测） ----
const ipcOnMap = new Map();
const ipcHandleMap = new Map();
const fakeIpcMain = {
  on(ch, fn) {
    if (!ipcOnMap.has(ch)) ipcOnMap.set(ch, new Set());
    ipcOnMap.get(ch).add(fn);
  },
  removeListener(ch, fn) {
    const s = ipcOnMap.get(ch);
    if (s) s.delete(fn);
  },
  handle(ch, fn) {
    if (ipcHandleMap.has(ch)) throw new Error(`Attempted to register a second handler for '${ch}'`);
    ipcHandleMap.set(ch, fn);
  },
  removeHandler(ch) {
    ipcHandleMap.delete(ch);
  },
  emit(ch, event, ...args) {
    for (const fn of [...(ipcOnMap.get(ch) || [])]) fn(event, ...args);
  },
  listenerCount(ch) {
    return (ipcOnMap.get(ch) || new Set()).size;
  },
  hasHandler(ch) {
    return ipcHandleMap.has(ch);
  },
};

const createdBrowsers = [];
class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.focused = false;
    this.sent = [];
    this.closed = 0;
  }
  isDestroyed() { return this.destroyed; }
  isFocused() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    return this.focused;
  }
  focus() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.focused = true;
  }
  setWindowOpenHandler() {}
  send(ch, payload) {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.sent.push([ch, payload]);
  }
  loadFile(p) {
    this.loaded = p;
    return Promise.resolve();
  }
  close() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.closed += 1;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeBrowserWindow extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.destroyed = false;
    this.visible = false;
    this.focused = false;
    this.bounds = { x: opts.x || 0, y: opts.y || 0, width: opts.width || 300, height: opts.height || 300 };
    this.ignoreMouse = true;
    this.showInactiveCount = 0;
    this.showCount = 0;
    this.webContents = new FakeWebContents();
    createdBrowsers.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isVisible() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    return this.visible;
  }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents(ig) {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.ignoreMouse = ig;
  }
  setBounds(b) {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.bounds = { ...b };
  }
  getBounds() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    return { ...this.bounds };
  }
  showInactive() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.visible = true;
    this.showInactiveCount += 1;
  }
  show() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.visible = true;
    this.showCount += 1;
  }
  hide() {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.visible = false;
  }
  loadFile(p) {
    return this.webContents.loadFile(p);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.webContents.destroyed = true;
    this.emit('closed');
  }
}

const createdViews = [];
class FakeWebContentsView {
  constructor(opts) {
    this.opts = opts;
    this.visible = true;
    this.bounds = { x: 0, y: 0, width: 0, height: 0 };
    this.webContents = new FakeWebContents();
    createdViews.push(this);
  }
  setBackgroundColor() {}
  setVisible(v) {
    if (this.webContents.destroyed) throw new Error('Object has been destroyed');
    this.visible = v;
  }
  setBounds(b) {
    if (this.webContents.destroyed) throw new Error('Object has been destroyed');
    this.bounds = { ...b };
  }
  getBounds() { return { ...this.bounds }; }
}

const defaultDisplay = {
  id: 1,
  scaleFactor: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 24, width: 1440, height: 876 },
};
const fakeScreen = Object.assign(new EventEmitter(), {
  cursor: { x: 0, y: 0 },
  getAllDisplays: () => [defaultDisplay],
  getPrimaryDisplay: () => defaultDisplay,
  getCursorScreenPoint: () => fakeScreen.cursor,
});

const realLoad = Module._load;
Module._load = function load(req, ...rest) {
  if (req === 'electron') {
    return {
      app: {
        getPath: () => userData,
        disableHardwareAcceleration: () => { hwAccelOff += 1; },
        commandLine: {
          getSwitchValue: (k) => switches.get(k) || '',
          appendSwitch: (k, v) => switches.set(k, v), // 和真的一样：同名开关后写的换掉先写的
        },
        getAppMetrics: () => [...usage].map(([pid, mb]) => ({ pid, memory: { workingSetSize: mb * 1024 } })),
      },
      BrowserWindow: FakeBrowserWindow,
      WebContentsView: FakeWebContentsView,
      ipcMain: fakeIpcMain,
      Menu: { buildFromTemplate: () => ({ popup() {} }) },
      screen: fakeScreen,
      powerMonitor: { getSystemIdleTime: () => 0 },
    };
  }
  return realLoad.call(this, req, ...rest);
};

const {
  DEFAULTS,
  GROWTH_MB,
  MemoryManager,
  loadSettings,
  saveSettings,
  applyStartupSwitches,
  syncBackgroundThrottling,
  PANEL_TABS,
} = require('../src/memory');
const { PopupWindow, SOUND_PLAY_MS } = require('../src/popup');
const { createSelTranslate, IDLE_CLOSE_MS: SEL_IDLE_MS } = require('../src/sel-translate');

const settingsPath = path.join(userData, 'settings.json');
const writeRawSettings = (obj) => fs.writeFileSync(settingsPath, JSON.stringify(obj));

// 0. 工作台每次打开都在“翻译”，不记上次的页；新默认值为 800 / 2048 / 200 / memDefaults=6
assert.strictEqual(DEFAULTS.recycleMB, 800, '默认单个账号刷新线应为 800 MB');
assert.strictEqual(DEFAULTS.recycleLastMB, 800, '默认 recycleLastMB 应为 800 MB');
assert.strictEqual(DEFAULTS.capMB, 2048, '默认总上限应为 2048 MB');
assert.strictEqual(DEFAULTS.memDefaults, 6, 'memDefaults 版本应升级为 6');
assert.strictEqual(DEFAULTS.popupGroups, true, '默认开启群组消息提醒（popupGroups=true）');
writeRawSettings({ popupGroups: false });
assert.strictEqual(loadSettings().popupGroups, false, 'loadSettings 正确解析 popupGroups=false');
writeRawSettings({ popupGroups: 'invalid' });
assert.strictEqual(loadSettings().popupGroups, true, 'loadSettings 对非法 popupGroups 回退默认值 true');
writeRawSettings({});
assert.strictEqual(loadSettings().popupGroups, true, '老配置缺少 popupGroups 时默认 true');
assert.strictEqual(GROWTH_MB, 200, 'GROWTH_MB 应为 200 MB');
assert.strictEqual(loadSettings().panelTab, undefined, '设置里不再有 panelTab');
for (const old of ['customers', 'replies', 'bogus']) {
  writeRawSettings({ lockMinutes: 15, panelTab: old });
  assert.strictEqual(loadSettings().panelTab, undefined, `老设置文件里的 panelTab: ${old} 不应再读出来`);
}
saveSettings(loadSettings());
assert.ok(!('panelTab' in JSON.parse(fs.readFileSync(settingsPath, 'utf8'))), '保存后设置文件里不应有 panelTab');
assert.deepStrictEqual(PANEL_TABS, ['customers', 'translate', 'ai'], '工作台只有客户资料、翻译、AI 回复');
console.log('✓ 默认线升级为 800 / 2048 / 200，且设置里不再记工作台停在哪一页');

// 0a. 平滑迁移 memDefaults < 4 -> 4：仅迁移仍停留在旧默认值的项，绝不覆盖用户自选值（含 0 不限）
{
  // v3 旧默认值 -> 自动迁到 800 / 800 / 2048，memDefaults 升到 6
  writeRawSettings({ memDefaults: 3, recycleMB: 1024, recycleLastMB: 1024, capMB: 4096, lockMinutes: 15 });
  let st = loadSettings();
  assert.strictEqual(st.recycleMB, 800);
  assert.strictEqual(st.recycleLastMB, 800);
  assert.strictEqual(st.capMB, 2048);
  assert.strictEqual(st.memDefaults, 6);

  // 更老版本（ver=0/1，v1 默认 800/2048 + lockMinutes=5）链式迁移后落到 800 / 800 / 2048 + 聊天锁关
  writeRawSettings({ recycleMB: 800, recycleLastMB: 800, capMB: 2048, lockMinutes: 5 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 800);
  assert.strictEqual(st.recycleLastMB, 800);
  assert.strictEqual(st.capMB, 2048);
  assert.strictEqual(st.lockMinutes, 0);
  assert.strictEqual(st.memDefaults, 6);

  // v2 旧默认值（1024 / 4096，lockMinutes=5）链式迁移 -> 800 / 2048 + 聊天锁关
  writeRawSettings({ memDefaults: 2, recycleMB: 1024, recycleLastMB: 1024, capMB: 4096, lockMinutes: 5 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 800);
  assert.strictEqual(st.recycleLastMB, 800);
  assert.strictEqual(st.capMB, 2048);
  assert.strictEqual(st.lockMinutes, 0);
  assert.strictEqual(st.memDefaults, 6);

  // 用户在 v3 手选了 0（不限）和自定义档位：绝不覆盖
  writeRawSettings({ memDefaults: 3, autoRecycle: false, recycleMB: 0, recycleLastMB: 1500, capMB: 0 });
  st = loadSettings();
  assert.strictEqual(st.autoRecycle, false);
  assert.strictEqual(st.recycleMB, 0);
  assert.strictEqual(st.recycleLastMB, 1500);
  assert.strictEqual(st.capMB, 0);
  assert.strictEqual(st.memDefaults, 6);

  // 用户在 v3 手选了自定义高档位（1500 / 6144）或低档位（600 / 3072）：绝不覆盖
  writeRawSettings({ memDefaults: 3, recycleMB: 1500, recycleLastMB: 1500, capMB: 6144 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 1500);
  assert.strictEqual(st.recycleLastMB, 1500);
  assert.strictEqual(st.capMB, 6144);

  writeRawSettings({ memDefaults: 3, recycleMB: 600, recycleLastMB: 600, capMB: 3072 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 600);
  assert.strictEqual(st.recycleLastMB, 600);
  assert.strictEqual(st.capMB, 3072);

  // 用户只关了单号刷新线（0），总上限仍是旧默认（4096）：0 保留，4096 迁到 2048
  writeRawSettings({ memDefaults: 3, recycleMB: 0, recycleLastMB: 1500, capMB: 4096 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 0);
  assert.strictEqual(st.recycleLastMB, 1500);
  assert.strictEqual(st.capMB, 2048);

  // 已在 v4 后用户手动把阈值改回 1024 / 4096：绝不覆盖
  writeRawSettings({ memDefaults: 4, recycleMB: 1024, recycleLastMB: 1024, capMB: 4096 });
  st = loadSettings();
  assert.strictEqual(st.recycleMB, 1024);
  assert.strictEqual(st.recycleLastMB, 1024);
  assert.strictEqual(st.capMB, 4096);
  console.log('✓ memDefaults < 4 -> 4 平滑迁移不覆盖用户自定义值');
}

// 0a2. 开机自启：Windows 默认开，老设置文件（第 5 版以前）在 Windows 上打开一次，之后用户关掉就一直关着；Mac、Linux 默认关
{
  const login = (platform) => loadSettings(platform).openAtLogin;
  fs.rmSync(settingsPath, { force: true });
  assert.strictEqual(login('win32'), true, '没有设置文件：Windows 默认开机自启');
  assert.strictEqual(login('darwin'), false, '没有设置文件：Mac 默认不开机自启');
  assert.strictEqual(login('linux'), false, '没有设置文件：Linux 默认不开机自启');

  fs.writeFileSync(settingsPath, '{ broken');
  assert.strictEqual(login('win32'), true, '设置文件写坏了：Windows 仍默认开机自启');

  writeRawSettings({});
  assert.strictEqual(login('win32'), true, '空设置文件：Windows 开机自启');
  assert.strictEqual(loadSettings('win32').memDefaults, 6);

  writeRawSettings({ memDefaults: 4, openAtLogin: false });
  assert.strictEqual(login('win32'), true, '第 4 版的 false 是旧默认值：Windows 打开一次');
  assert.strictEqual(login('darwin'), false, 'Mac 上第 4 版的 false 不动');
  assert.strictEqual(login('linux'), false, 'Linux 上第 4 版的 false 不动');

  writeRawSettings({ memDefaults: 4, openAtLogin: true });
  assert.strictEqual(login('darwin'), true, 'Mac 上自己打开过的保持打开');

  writeRawSettings({ memDefaults: 5, openAtLogin: false });
  assert.strictEqual(login('win32'), false, '第 5 版以后在 Windows 上关掉的保持关闭');

  for (const raw of [{ memDefaults: 5 }, { memDefaults: 5, openAtLogin: 'x' }]) {
    writeRawSettings(raw);
    assert.strictEqual(login('win32'), true, `${JSON.stringify(raw)}：Windows 回退默认开`);
    assert.strictEqual(login('darwin'), false, `${JSON.stringify(raw)}：Mac 回退默认关`);
  }

  // 来回一趟：第 4 版文件在 Windows 上读出来是开，用户关掉保存，再读仍是关，文件里记成第 6 版
  writeRawSettings({ memDefaults: 4, openAtLogin: false, lockMinutes: 15 });
  const st = loadSettings('win32');
  assert.strictEqual(st.openAtLogin, true);
  st.openAtLogin = false;
  saveSettings(st);
  assert.strictEqual(login('win32'), false, '升级后用户关掉，重启后仍是关');
  const disk = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.strictEqual(disk.memDefaults, 6, '保存后文件里是第 6 版');
  assert.strictEqual(disk.openAtLogin, false);

  // 第 3 版文件在 Windows 上：原有的 800 / 2048 迁移照旧，开机自启也打开
  writeRawSettings({ memDefaults: 3, recycleMB: 1024, recycleLastMB: 1024, capMB: 4096, openAtLogin: false });
  const v3 = loadSettings('win32');
  assert.strictEqual(v3.recycleMB, 800);
  assert.strictEqual(v3.recycleLastMB, 800);
  assert.strictEqual(v3.capMB, 2048);
  assert.strictEqual(v3.openAtLogin, true);
  assert.strictEqual(v3.memDefaults, 6);
  console.log('✓ 开机自启：Windows 默认开、老设置打开一次、之后关掉保持关；Mac、Linux 默认关');
}

// 0a2b. 聊天锁：默认关（通知带消息内容）；第 6 版以前还停在旧默认值的关掉一次，自己选过的、之后自己打开的都不动
{
  const lock = (raw) => { writeRawSettings(raw); return loadSettings().lockMinutes; };
  fs.rmSync(settingsPath, { force: true });
  assert.strictEqual(loadSettings().lockMinutes, 0, '没有设置文件：聊天锁默认关');
  fs.writeFileSync(settingsPath, '{ broken');
  assert.strictEqual(loadSettings().lockMinutes, 0, '设置文件写坏了：聊天锁默认关');
  assert.strictEqual(lock({}), 0, '空设置文件：聊天锁关');
  for (const memDefaults of [3, 4, 5]) {
    assert.strictEqual(lock({ memDefaults, lockMinutes: 15 }), 0, `第 ${memDefaults} 版还停在 15 分钟：关掉`);
    for (const m of [0, 1, 3, 5, 10, 30]) assert.strictEqual(lock({ memDefaults, lockMinutes: m }), m, `第 ${memDefaults} 版自己选的 ${m} 不动`);
  }
  assert.strictEqual(lock({ memDefaults: 2, lockMinutes: 15 }), 0, '第 3 版以前的 15 分钟：关掉');
  assert.strictEqual(lock({ memDefaults: 2, lockMinutes: 10 }), 10, '第 3 版以前自己选的 10 分钟不动');
  assert.strictEqual(lock({ memDefaults: 6, lockMinutes: 'x' }), 0, '写坏的值回退成关');

  // 来回一趟：升级后关了，用户再选回 15 分钟保存，重启后仍是 15
  writeRawSettings({ memDefaults: 5, lockMinutes: 15 });
  const st = loadSettings();
  assert.strictEqual(st.lockMinutes, 0);
  st.lockMinutes = 15;
  saveSettings(st);
  assert.strictEqual(loadSettings().lockMinutes, 15, '升级后自己选 15 分钟，重启后不再被关掉');
  console.log('✓ 聊天锁：默认关、停在旧默认值的关掉一次、自己选的不动');
}

// 0a3. 带 --hidden 启动：平常缩在托盘；一打开就要登录或还没有账号时照样弹出窗口
{
  const { showAtBoot } = require('../src/boot-window');
  assert.strictEqual(showAtBoot({ hiddenStart: true, page: 'account' }), false, '平常开机自启缩在托盘');
  assert.strictEqual(showAtBoot({ hiddenStart: true, page: 'login' }), true, '要登录时弹出窗口');
  assert.strictEqual(showAtBoot({ hiddenStart: true, page: 'welcome' }), true, '还没有账号时弹出窗口');
  for (const page of ['account', 'login', 'welcome']) {
    assert.strictEqual(showAtBoot({ hiddenStart: false, page }), true, `不带 --hidden 时总是弹出窗口（${page}）`);
  }
  console.log('✓ 开机自启时要登录或没有账号会弹出窗口，平常缩在托盘');
}

// 0b. 启动参数合并：全平台禁用 SpareRendererForSitePerProcess，Windows 同时保留 CalculateNativeWinOcclusion
{
  switches.clear();
  applyStartupSwitches({}, 'win32');
  assert.strictEqual(
    switches.get('disable-features'),
    'SpareRendererForSitePerProcess,CalculateNativeWinOcclusion',
    'win32 需同时关闭 SpareRendererForSitePerProcess 与 CalculateNativeWinOcclusion',
  );
  applyStartupSwitches({}, 'win32');
  assert.strictEqual(
    switches.get('disable-features'),
    'SpareRendererForSitePerProcess,CalculateNativeWinOcclusion',
    'win32 调两次不重复',
  );
  switches.set('disable-features', 'Foo,CalculateNativeWinOcclusion');
  applyStartupSwitches({}, 'win32');
  assert.strictEqual(
    switches.get('disable-features'),
    'Foo,CalculateNativeWinOcclusion,SpareRendererForSitePerProcess',
    'win32 已有的 disable-features 不能丢且去重',
  );

  switches.clear();
  applyStartupSwitches({}, 'darwin');
  assert.strictEqual(
    switches.get('disable-features'),
    'SpareRendererForSitePerProcess',
    'macOS 关闭 SpareRendererForSitePerProcess 且不加 Windows 特性',
  );
  switches.set('disable-features', 'CustomFeat');
  applyStartupSwitches({}, 'darwin');
  assert.strictEqual(
    switches.get('disable-features'),
    'CustomFeat,SpareRendererForSitePerProcess',
    'macOS 保留已有 disable-features 并追加 SpareRendererForSitePerProcess',
  );

  switches.clear();
  applyStartupSwitches({}, 'linux');
  assert.strictEqual(switches.get('disable-features'), 'SpareRendererForSitePerProcess', 'Linux 同样禁用 SpareRendererForSitePerProcess');

  assert.strictEqual(hwAccelOff, 0);
  applyStartupSwitches({ lowMemoryMode: true }, 'darwin');
  assert.strictEqual(hwAccelOff, 1, '低内存模式仍然关硬件加速');
  console.log('✓ applyStartupSwitches 跨平台合并 disable-features 正确');
}

// 0c. 多网页号后台降级（syncBackgroundThrottling）：冷启动新建、切走、切回前台、切离账号页/隐藏窗口、已销毁跳过
{
  const makeView = () => {
    const calls = [];
    let destroyed = false;
    return {
      calls,
      destroy() { destroyed = true; },
      webContents: {
        isDestroyed: () => destroyed,
        setBackgroundThrottling: (allow) => calls.push(allow),
      },
    };
  };
  const v0 = makeView();
  const v1 = makeView();
  const v2 = makeView();
  const views = new Map([['a0', v0], ['a1', v1], ['a2', v2]]);
  const throttled = new WeakMap();

  // 冷启动：a0 可见，a1/a2 为后台新建账号
  let active = 'a0';
  let winShown = true;
  const isVisible = (id) => winShown && id === active;
  syncBackgroundThrottling(views, { isVisible, throttled });
  assert.deepStrictEqual(v0.calls, [false], '前台可见账号不节流');
  assert.deepStrictEqual(v1.calls, [true], '冷启动后台账号 a1 立即开启后台降级');
  assert.deepStrictEqual(v2.calls, [true], '冷启动后台账号 a2 立即开启后台降级');

  // 重复调用无冗余 IPC
  syncBackgroundThrottling(views, { isVisible, throttled });
  assert.strictEqual(v0.calls.length, 1);
  assert.strictEqual(v1.calls.length, 1);

  // 切到 a1：a1 恢复前台（false），原账号 a0 立即降级（true），a2 保持降级（无冗余调用）
  active = 'a1';
  syncBackgroundThrottling(views, { isVisible, throttled });
  assert.deepStrictEqual(v0.calls, [false, true], '切走后的原账号 a0 开启后台降级');
  assert.deepStrictEqual(v1.calls, [true, false], '切回前台的账号 a1 恢复不节流');
  assert.deepStrictEqual(v2.calls, [true], '其他后台账号保持节流');

  // 窗口隐藏/切离账号页：所有网页号全部降级
  winShown = false;
  syncBackgroundThrottling(views, { isVisible, throttled });
  assert.deepStrictEqual(v1.calls, [true, false, true], '窗口隐藏后当前账号也进入后台降级');

  // 窗口恢复且 a2 已销毁：a1 恢复，a2 跳过不抛错
  v2.destroy();
  winShown = true;
  syncBackgroundThrottling(views, { isVisible, throttled });
  assert.deepStrictEqual(v1.calls, [true, false, true, false], '窗口恢复后当前可见账号恢复前台');
  assert.deepStrictEqual(v2.calls, [true], '已销毁的 webContents 安全跳过');
  console.log('✓ 多网页号后台降级与切回恢复验证通过');
}

function setup(n, mb, settings, { unread, loading } = {}) {
  const views = new Map();
  const reloads = [];
  for (let i = 0; i < n; i += 1) {
    const id = `a${i}`;
    usage.set(i + 1, mb);
    views.set(id, {
      webContents: {
        isDestroyed: () => false,
        isLoading: () => (loading ? loading(id) : false),
        getOSProcessId: () => i + 1,
        reload: () => reloads.push(id),
      },
    });
  }
  const m = new MemoryManager({ ...DEFAULTS, ...settings }, {
    views,
    isBackground: (id) => id !== 'a0',
    unreadOf: (id) => (unread ? unread(id) : 0),
    onUpdate: () => {},
  });
  for (const id of views.keys()) m.markBackground(id, id !== 'a0');
  return { m, reloads };
}
const minutes = (k) => { fakeNow += k * 60 * 1000; };

// 1. 10 个账号各 350 MB、上限 2 GB：刚打开就超了，但刷新省不下来，一次都不刷，并建议调高上限
usage.clear();
let t = setup(10, 350);
for (let i = 0; i < 180; i += 1) { t.m.check(); minutes(1); }
assert.strictEqual(t.reloads.length, 0, `不应刷新，实际刷新了 ${t.reloads.length} 次`);
assert.ok(t.m.capAdvice > 2048 || t.m.capAdvice === -1, '应该建议调高上限');
console.log('✓ 10 个账号 × 350 MB，3 小时内 0 次刷新，建议上限', t.m.capAdvice);

// 2. 4 个账号，后台的涨到 900 MB：按涨幅回收，每个号 1 小时内最多 1 次
usage.clear();
t = setup(4, 350, { recycleMB: 0 });
for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); } // 量底数
for (const pid of [2, 3, 4]) usage.set(pid, 900);
for (let i = 0; i < 60; i += 1) { t.m.check(); minutes(1); }
assert.ok(t.reloads.length >= 1 && t.reloads.length <= 3, `一小时内应刷新 1–3 次，实际 ${t.reloads.length}`);
assert.ok(!t.reloads.includes('a0'), '不能刷新正在看的账号');
assert.strictEqual(new Set(t.reloads).size, t.reloads.length, '同一个号一小时内只能刷一次');
console.log('✓ 超上限时只刷后台涨得多的号，一小时', t.reloads.length, '次');

// 2a. 页面反复出错被停掉（视图没了、没有调 forget）：最后那个数不再算进总占用，不为它刷别的号；轻量号的占用照算
{
  usage.clear();
  t = setup(4, 350, { recycleMB: 0, capMB: 3072 });
  t.m.hooks.extraUsage = () => [['lite', 120]];
  for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); } // 量底数
  usage.set(4, 1500);
  t.m.measure();
  assert.strictEqual(t.m.usageMB.get('a3'), 1500);
  t.m.hooks.views.delete('a3');
  usage.delete(4);
  for (const pid of [2, 3]) usage.set(pid, 850);
  for (let i = 0; i < 90; i += 1) { t.m.check(); minutes(1); }
  assert.strictEqual(t.m.usageMB.has('a3'), false, '没有页面的号不该还有占用');
  assert.strictEqual(t.m.totalMB(), 350 + 850 + 850 + 120, `总占用只算还在的（${t.m.totalMB()}）`);
  assert.deepStrictEqual(t.reloads, [], '实际没超上限，不该刷新别的号');
  console.log('✓ 页面停掉的号不再算占用，轻量号照算');
}

// 2b. 新默认线（800 MB + 涨幅 200 MB）精准触发 & 全部防误刷护栏
{
  usage.clear();
  const unreadMap = new Map();
  const loadingSet = new Set();
  t = setup(4, 550, { capMB: 0 }, {
    unread: (id) => unreadMap.get(id) || 0,
    loading: (id) => loadingSet.has(id),
  });
  for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); } // 满 5 分钟记下底数 550 MB
  // 所有账号拉到 800 MB（比底数涨 250 >= 200，满足 800 MB 新默认线）
  for (const pid of [1, 2, 3, 4]) usage.set(pid, 800);
  unreadMap.set('a2', 2); // a2 有未读
  loadingSet.add('a3'); // a3 正在加载

  // 进入后台 29 分钟：不到 30 分钟谁都不刷
  minutes(23); // 已有 6 分钟 + 23 分钟 = 29 分钟
  t.m.check();
  assert.strictEqual(t.reloads.length, 0, '后台不满 30 分钟不能刷新');

  // 满 30 分钟：只有 a1 满足（a0 在看，a2 有未读，a3 在加载）
  minutes(1);
  t.m.check();
  assert.deepStrictEqual(t.reloads, ['a1'], '满 30 分钟后仅刷新安全后台号 a1');

  // 距上次刷新 59 分钟内不重复刷 a1
  usage.set(2, 950);
  minutes(59);
  t.m.check();
  assert.deepStrictEqual(t.reloads, ['a1'], '同一个号 60 分钟内不能重复刷新');

  // 满 60 分钟后允许再次刷新（但涨幅不足 200 MB 时不刷）
  minutes(1);
  t.m.baselineMB.set('a1', 700); // 底数 700，当前 850 -> 涨幅 150 < 200
  usage.set(2, 850);
  t.m.check();
  assert.deepStrictEqual(t.reloads, ['a1'], '涨幅不足 200 MB 不应刷新');

  usage.set(2, 900); // 涨幅 200 >= 200
  t.m.check();
  assert.deepStrictEqual(t.reloads, ['a1', 'a1'], '满 60 分钟且涨幅达到 200 MB 触发回收');
  console.log('✓ 新阈值 800/200 与全部防误刷护栏验证通过');
}

// 3. 涨了也一直超（刷新后又涨回去）：每小时总共不超过 3 次
usage.clear();
t = setup(12, 150, { recycleMB: 0 });
for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); }
for (let p = 2; p <= 12; p += 1) usage.set(p, 600);
for (let i = 0; i < 60; i += 1) { t.m.check(); minutes(1); }
assert.ok(t.reloads.length <= 3, `每小时最多 3 次，实际 ${t.reloads.length}`);
console.log('✓ 每小时总共', t.reloads.length, '次（上限 3）');

// 3b. 总开关「自动回收后台账号」关掉：两条线都不起作用，也不提示调上限
usage.clear();
t = setup(10, 350, { autoRecycle: false });
for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); }
for (let p = 2; p <= 10; p += 1) usage.set(p, 1600);
for (let i = 0; i < 120; i += 1) { t.m.check(); minutes(1); }
assert.strictEqual(t.reloads.length, 0, `总开关关掉后不应刷新，实际 ${t.reloads.length} 次`);
assert.strictEqual(t.m.capAdvice, 0, '总开关关掉后不该建议调上限');
console.log('✓ 总开关关掉后 0 次自动刷新');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 4. 立即清理 + 5. PopupWindow 与 SelTranslate 懒创建/闲置销毁/护栏/竞态安全
(async () => {
  usage.clear();
  t = setup(3, 350, { recycleMB: 0, capMB: 0 });
  for (let i = 0; i < 6; i += 1) { t.m.check(); minutes(1); }
  usage.set(2, 800); usage.set(3, 360);
  let r = await t.m.cleanNow();
  assert.deepStrictEqual([r.recycled, r.fresh], [1, 1]);
  t.m.markBackground('a1', false); t.m.markBackground('a1', true); // 刚切走
  usage.set(2, 800);
  r = await t.m.cleanNow();
  assert.strictEqual(r.recycled, 0); assert.strictEqual(r.skipped, 1);
  console.log('✓ 立即清理跳过没涨的和刚切走的');

  // 恢复真实 Date.now 供真实异步定时器单测使用
  Date.now = realDateNow;

  // 5. PopupWindow 懒创建、闲置销毁、护栏（新消息/悬停/提示音）、无感重建与销毁竞态
  {
    let clock = 10000;
    const opened = [];
    const later = [];
    const popupSettings = { popupSeconds: 0, popupSound: false, popupDnd: false, popupLater: true };
    createdBrowsers.length = 0;
    const popup = new PopupWindow({
      getWindow: () => null,
      account: (id) => ({ name: `Acc ${id}`, color: '#3b82f6' }),
      locked: () => false,
      settings: () => popupSettings,
      onOpen: (c) => opened.push(c),
      onLater: (c) => later.push(c),
      idleSeconds: () => 0,
    }, { now: () => clock, idleCloseMs: 40, screen: fakeScreen });

    // 5a. 启动时不预建 BrowserWindow
    assert.strictEqual(popup.win, null, '通知弹窗启动时应懒创建，不预先创建窗口');
    assert.strictEqual(createdBrowsers.length, 0);

    // 5b. 来消息后按需创建，不抢焦点（focusable: false, skipTaskbar: true, showInactive）
    assert.strictEqual(popup.show({ key: 'm:a1:Emma', kind: 'msg', accId: 'a1', chat: 'Emma', text: 'Hello', count: 1 }), true);
    assert.strictEqual(createdBrowsers.length, 1);
    const w1 = popup.win;
    assert.strictEqual(w1.opts.focusable, false, '弹窗不抢焦点');
    assert.strictEqual(w1.opts.skipTaskbar, true, '弹窗不占任务栏');
    popup.onReady(w1.webContents);
    assert.strictEqual(w1.showInactiveCount, 1, '使用 showInactive 展示');
    assert.strictEqual(w1.showCount, 0, '不调用抢焦点的 show()');

    // 5c. 点「稍后」保留回调；卡片清空后启动闲置销毁定时器；期间再来新消息立即取消销毁
    const uid1 = popup.queue.items[0].uid;
    popup.onAction(w1.webContents, uid1, 'later');
    assert.strictEqual(later.length, 1, '稍后提醒回调正常触发');
    assert.strictEqual(w1.visible, false, '清空后先隐藏');
    assert.ok(popup.idleTimer, '清空后启动闲置销毁定时器');

    await sleep(15);
    popup.show({ key: 'm:a1:Lucas', kind: 'msg', accId: 'a1', chat: 'Lucas', text: 'Hi again', count: 1 });
    assert.strictEqual(popup.idleTimer, null, '新消息到来立即取消销毁定时器');
    await sleep(60);
    assert.strictEqual(popup.win, w1, '新消息取消销毁后原窗口继续复用');
    assert.strictEqual(w1.isDestroyed(), false);

    // 5d. 悬停护栏：悬停期间不触发销毁，移开并清空后再销毁
    fakeScreen.cursor = { x: w1.bounds.x + 10, y: w1.bounds.y + 10 };
    popup.onHover(w1.webContents, true);
    assert.ok(popup.queue.hoverSince > 0, '进入悬停态');
    popup.closeWindow();
    assert.strictEqual(popup.win, w1, '悬停期间 closeWindow 绝不销毁窗口');
    popup.onHover(w1.webContents, false);

    // 清空后等待闲置超时自动销毁
    popup.dropKey('m:a1:Lucas');
    await sleep(80);
    assert.strictEqual(popup.win, null, '持续闲置后窗口自动销毁');
    assert.strictEqual(w1.isDestroyed(), true, '原 BrowserWindow 已彻底销毁释放渲染进程');

    // 5e. 销毁后再来新消息：无感重建且提示音播放期间延后销毁
    popupSettings.popupSound = true;
    clock += 5000;
    popup.show({ key: 'm:a1:Sophia', kind: 'msg', accId: 'a1', chat: 'Sophia', text: 'Order #4471', count: 1 });
    assert.strictEqual(createdBrowsers.length, 2, '闲置销毁后新消息无感重建窗口');
    const w2 = popup.win;
    assert.strictEqual(popup.pendingSound, true, '待播提示音标记已置位');
    popup.onReady(w2.webContents);
    assert.strictEqual(popup.pendingSound, false);
    assert.strictEqual(popup.soundUntil, clock + SOUND_PLAY_MS, '提示音播放窗口期已记录');

    // 刚发出提示音就清空卡片：播放期内不能提前销毁
    popup.dropKey('m:a1:Sophia');
    popup.closeWindow();
    assert.strictEqual(popup.win, w2, '提示音播放期内不得销毁窗口');
    // 拨快逻辑时钟超过 SOUND_PLAY_MS 后，再次 closeWindow 成功销毁
    clock += SOUND_PLAY_MS + 10;
    popup.closeWindow();
    assert.strictEqual(popup.win, null, '提示音播完后正常销毁');
    assert.strictEqual(w2.isDestroyed(), true);

    // 5f. 销毁竞态安全：窗口或 webContents 被并发销毁后操作不抛 Object has been destroyed
    popupSettings.popupSound = false;
    popup.show({ key: 'm:a1:Max', kind: 'msg', accId: 'a1', chat: 'Max', text: 'Race test', count: 1 });
    const w3 = popup.win;
    popup.onReady(w3.webContents);
    w3.webContents.destroyed = true; // 模拟 webContents 先一步销毁的竞态
    assert.doesNotThrow(() => {
      popup.send({ cards: [] });
      popup.render();
      popup.onReady(w3.webContents);
      popup.onHover(w3.webContents, true);
      popup.onLayout(w3.webContents, [{ x: 0, y: 0, width: 100, height: 50 }]);
      popup.onAction(w3.webContents, popup.queue.items[0].uid, 'open');
      popup.shutdown();
    }, '销毁竞态下不应抛出 Object has been destroyed');
    assert.strictEqual(popup.win, null);
    // 5g. popupGroups=false 拒弹群卡不置提示音；实时关闭时 dropGroups/refresh 清群卡保留私聊卡
    popupSettings.popupSound = true;
    popupSettings.popupGroups = false;
    clock += 5000;
    assert.strictEqual(
      popup.show({ key: 'm:a1:Group1', kind: 'msg', accId: 'a1', chat: 'EU Team', group: true, text: 'Hi all', count: 1 }),
      false,
      'popupGroups=false 时群聊卡片被拒弹',
    );
    assert.strictEqual(popup.pendingSound, false, 'popupGroups=false 时群聊被静默过滤不触发提示音');
    popupSettings.popupGroups = true;
    assert.strictEqual(popup.show({ key: 'm:a1:Group1', kind: 'msg', accId: 'a1', chat: 'EU Team', group: true, text: 'Hi all', count: 1 }), true);
    assert.strictEqual(popup.show({ key: 'm:a1:Emma', kind: 'msg', accId: 'a1', chat: 'Emma', group: false, text: 'Hello', count: 1 }), true);
    assert.strictEqual(popup.queue.size, 2);
    popup.dropGroups();
    assert.strictEqual(popup.queue.size, 1, 'dropGroups 立即移除群卡并保留私聊卡');
    assert.strictEqual(popup.queue.items[0].key, 'm:a1:Emma');
    assert.strictEqual(popup.show({ key: 'm:a1:Group2', kind: 'msg', accId: 'a1', chat: 'Sales Group', group: true, text: 'Update', count: 1 }), true);
    popupSettings.popupGroups = false;
    popup.refresh();
    assert.strictEqual(popup.queue.size, 1, 'popup.refresh 在 popupGroups=false 时清掉群卡保留私聊卡');
    assert.strictEqual(popup.queue.items[0].key, 'm:a1:Emma');
    popup.shutdown();
    console.log('✓ PopupWindow 懒创建、闲置销毁、护栏（新消息/悬停/提示音）、群组过滤与竞态安全通过');
  }

  // 6. createSelTranslate 懒创建、闲置销毁、在途翻译保护、无感重建、监听器解绑与竞态安全
  {
    createdViews.length = 0;
    const ops = [];
    const hostWin = {
      destroyed: false,
      focused: true,
      isDestroyed() { return this.destroyed; },
      isFocused() { return this.focused; },
      contentView: {
        children: [],
        addChildView(v) {
          const i = this.children.indexOf(v);
          if (i >= 0) this.children.splice(i, 1);
          this.children.push(v);
        },
        removeChildView(v) {
          ops.push('removeChildView');
          const i = this.children.indexOf(v);
          if (i >= 0) this.children.splice(i, 1);
        },
      },
    };
    const accWc = Object.assign(new FakeWebContents(), { getZoomFactor: () => 1 });
    const accView = { webContents: accWc, getBounds: () => ({ x: 200, y: 50, width: 800, height: 600 }) };
    let resolveTr = null;
    const selTr = createSelTranslate({
      win: () => hostWin,
      lockLocalPage: () => {},
      canShow: () => true,
      viewOf: () => accView,
      readSelection: async () => ({ text: 'Hello world', x: 50, y: 100, w: 80, h: 20, top: 100 }),
      translate: () => new Promise((res) => { resolveTr = res; }),
      copy: async () => true,
      focus: () => {},
    }, { idleCloseMs: 40 });

    assert.strictEqual(SEL_IDLE_MS, 30 * 1000, '默认闲置销毁时间为 30 秒');
    assert.strictEqual(selTr.alive, false, '划词翻译启动时不预先创建 WebContentsView');
    assert.strictEqual(createdViews.length, 0);

    // 6a. 触发翻译：懒创建视图；在途翻译未结束时即使收起并超过闲置时长也不销毁
    const menuPromise = selTr.fromMenu('a1', accWc, 'Hello world', { x: 60, y: 120 });
    await sleep(10);
    assert.strictEqual(createdViews.length, 1, '首次使用时懒创建视图');
    const v1 = createdViews[0];
    const origClose = v1.webContents.close.bind(v1.webContents);
    v1.webContents.close = () => { ops.push('closeWebContents'); origClose(); };
    fakeIpcMain.emit('seltr:ready', { sender: v1.webContents });
    await menuPromise;
    assert.strictEqual(selTr.alive, true);
    assert.strictEqual(selTr.inFlight, 1, '翻译请求在途');

    selTr.hide();
    await sleep(70); // 超过 idleCloseMs=40ms
    assert.strictEqual(selTr.alive, true, '存在在途翻译请求时绝不销毁视图');

    // 翻译结束后自动重装闲置定时器并在超时后先移除子视图再销毁 webContents
    resolveTr({ text: '你好世界' });
    await sleep(10);
    assert.strictEqual(selTr.inFlight, 0, '在途翻译计数归零');
    await sleep(70);
    assert.strictEqual(selTr.alive, false, '在途请求结束且持续闲置后自动销毁视图');
    assert.deepStrictEqual(ops, ['removeChildView', 'closeWebContents'], '必须先从主窗口移除子视图再关闭 webContents');

    // 6b. 销毁后再次划词触发：无感重建并正常工作
    const p2 = selTr.fromMenu('a1', accWc, 'Good morning', { x: 60, y: 120 });
    await sleep(10);
    assert.strictEqual(createdViews.length, 2, '闲置销毁后再次使用无感重建');
    const v2 = createdViews[1];
    fakeIpcMain.emit('seltr:ready', { sender: v2.webContents });
    await p2;
    resolveTr({ text: '早上好' });
    await sleep(10);
    assert.strictEqual(selTr.alive, true);

    // 6c. 销毁竞态安全 + shutdown 清理所有 ipcMain 监听器与 handler
    hostWin.destroyed = true;
    v2.webContents.destroyed = true;
    assert.doesNotThrow(() => {
      selTr.hide();
      selTr.sync();
      selTr.close();
      selTr.shutdown();
    }, '主窗口/视图并发销毁时不应抛错');

    assert.strictEqual(fakeIpcMain.listenerCount('seltr:ready'), 0, 'shutdown 必须解绑所有 ipcMain.on 监听');
    assert.strictEqual(fakeIpcMain.hasHandler('seltr:copy-sel'), false, 'shutdown 必须移除 seltr:copy-sel handler');
    assert.strictEqual(fakeIpcMain.hasHandler('seltr:copy'), false, 'shutdown 必须移除 seltr:copy handler');

    // 验证解绑干净：重新创建实例不会报重复注册 handler 错误
    hostWin.destroyed = false;
    const selTr2 = createSelTranslate({
      win: () => hostWin,
      lockLocalPage: () => {},
      canShow: () => true,
      viewOf: () => accView,
      readSelection: async () => null,
      translate: async () => ({ text: 'ok' }),
      copy: async () => true,
      focus: () => {},
    }, { idleCloseMs: 40 });
    selTr2.shutdown();
    console.log('✓ createSelTranslate 懒创建、闲置销毁、在途保护、无感重建与监听器清理通过');
  }

  console.log('全部通过');
})().catch((e) => { console.error(e); process.exit(1); });
