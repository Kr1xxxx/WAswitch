// Wave 3 B3 行为自检（纯 Node，不需要 Electron）：node scripts/check-tray-dl-bounds.js
// 覆盖：#34 Windows 托盘未读绿点与点击 4 条件切号、#37 下载完成提示条与路径穿越防护、#38 记住窗口大小位置与 --hidden 延迟最大化
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-b3-'));
const trayImages = [];
const fakeElectron = {
  app: {
    getPath: () => tmpDir,
    setBadgeCount() {},
    setAppUserModelId() {},
    focus() {},
    isActive: () => false,
    on() {},
    removeListener() {},
    disableHardwareAcceleration() {},
    commandLine: { getSwitchValue: () => '', appendSwitch() {} },
    getAppMetrics: () => [],
  },
  Tray: class FakeTray extends EventEmitter {
    constructor(img) {
      super();
      this.img = img;
      this.tooltip = '';
      this.menu = null;
    }
    setImage(img) { this.img = img; trayImages.push(img); }
    setTitle() {}
    setToolTip(t) { this.tooltip = t; }
    setContextMenu(m) { this.menu = m; }
  },
  Menu: { buildFromTemplate: (tpl) => tpl },
  nativeImage: {
    createFromPath: (p) => ({ path: p, isEmpty: () => false, setTemplateImage() {} }),
  },
  BrowserWindow: class {},
  screen: {},
};

const origLoad = Module._load;
Module._load = function patchedLoad(req, ...rest) {
  if (req === 'electron') return fakeElectron;
  return origLoad.call(this, req, ...rest);
};

const { Notifier } = require('../src/notify');
const { createDownloads, DANGEROUS_EXTS } = require('../src/downloads');
const memory = require('../src/memory');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.log(`失败：${name}\n  ${e.stack || e.message}`);
  }
}

function decodePng(file) {
  const b = fs.readFileSync(file);
  assert.strictEqual(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file} 必须是合法 PNG`);
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  const bit = b[24];
  const colorType = b[25];
  let pos = 8;
  const idat = [];
  while (pos < b.length) {
    const len = b.readUInt32BE(pos);
    const type = b.toString('ascii', pos + 4, pos + 8);
    if (type === 'IDAT') idat.push(b.subarray(pos + 8, pos + 8 + len));
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y += 1) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? out[y * stride + i - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = (y > 0 && i >= bpp) ? out[(y - 1) * stride + i - bpp] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + up) & 255;
      else if (f === 3) v = (v + ((a + up) >> 1)) & 255;
      else if (f === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? up : c);
        v = (v + pr) & 255;
      }
      out[y * stride + i] = v;
    }
  }
  return { w, h, bit, colorType, data: out };
}

// ==================== 1. #34 Windows 托盘未读绿点与点击 4 条件切号 ====================
check('#34 托盘未读绿点三档 PNG（1x/1.5x/2x）尺寸、透明底与绿点像素校验', () => {
  const specs = [
    ['assets/trayUnread.png', 16, 16],
    ['assets/trayUnread@1.5x.png', 24, 24],
    ['assets/trayUnread@2x.png', 32, 32],
  ];
  for (const [rel, expW, expH] of specs) {
    const full = path.join(__dirname, '..', rel);
    assert.ok(fs.existsSync(full), `缺少 ${rel}`);
    const img = decodePng(full);
    assert.strictEqual(img.w, expW, `${rel} 宽应为 ${expW}`);
    assert.strictEqual(img.h, expH, `${rel} 高应为 ${expH}`);
    assert.strictEqual(img.bit, 8, `${rel} 位深应为 8`);
    assert.strictEqual(img.colorType, 6, `${rel} 应为 RGBA 透明底`);
    assert.ok(img.data[3] < 16, `${rel} 左上角应为透明底（alpha=${img.data[3]}）`);
    let greenPixels = 0;
    let redPixels = 0;
    for (let i = 0; i < img.data.length; i += 4) {
      const [r, g, b, a] = [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
      if (a > 200 && g > 170 && g - r > 80) greenPixels += 1;
      if (a > 200 && r > 190 && r - g > 100 && r - b > 100) redPixels += 1;
    }
    assert.ok(greenPixels >= 6, `${rel} 应包含清晰的绿色未读点（当前 ${greenPixels} 像素）`);
    assert.strictEqual(redPixels, 0, `${rel} 不应包含断线红点像素`);
  }
});

check('#34 Windows 托盘图标优先级（断线 > 未读 > 普通）且锁屏态不泄露未读', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    let locked = false;
    let offline = false;
    const accs = [{ id: 'a1', name: 'Berlin' }];
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => false,
      setOverlayIcon() {},
      setTitle() {},
    };
    const n = new Notifier({
      getAccounts: () => accs,
      getWindow: () => fakeWin,
      activate() {},
      quit() {},
      isOffline: () => offline,
      isLocked: () => locked,
    });
    assert.strictEqual(typeof n.resolveTrayKind, 'function', 'Notifier 需提供 resolveTrayKind');
    n.init();
    assert.ok(n.tray.img.path.endsWith('tray.png'), '初始无未读无断线应为普通图标');

    // 有未读、未锁屏、无断线 -> trayUnread.png
    n.unread.set('a1', 3);
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('trayUnread.png'), `有未读应切 trayUnread.png，实际 ${n.tray.img.path}`);

    // 锁屏态下有未读 -> 不泄露未读，回普通图标
    locked = true;
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('tray.png'), `锁屏态不应显示未读绿点，实际 ${n.tray.img.path}`);

    // 断线优先级高于未读与锁屏 -> trayOffline.png
    offline = true;
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('trayOffline.png'), `断线应优先于未读与锁屏，实际 ${n.tray.img.path}`);

    // 解锁后仍有断线与未读 -> 仍为 trayOffline.png
    locked = false;
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('trayOffline.png'), '断线与未读并存时必须保持断线红点');

    // 断线恢复、仍有未读 -> 回到 trayUnread.png
    offline = false;
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('trayUnread.png'), '断线恢复且有未读应切回绿点');

    // 未读清零 -> tray.png
    n.unread.set('a1', 0);
    n.refresh();
    assert.ok(n.tray.img.path.endsWith('tray.png'), '未读清零应切回普通图标');
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
  }
});

check('#34 点击托盘 4 条件精准切未读最多号（缺任一条件均不切号）', () => {
  const accs = [
    { id: 'a1', name: 'Berlin' },
    { id: 'a2', name: 'Paris' },
    { id: 'a3', name: 'London' },
  ];
  let visible = false;
  let locked = false;
  let page = 'account';
  let activeId = 'a1';
  const activated = [];
  let shownCount = 0;
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    isFocused: () => true,
    restore() {},
    show() { visible = true; shownCount += 1; },
    focus() {},
    setOverlayIcon() {},
    setTitle() {},
  };
  const n = new Notifier({
    getAccounts: () => accs,
    getWindow: () => fakeWin,
    activate: (id) => { activated.push(id); activeId = id; },
    quit() {},
    isLocked: () => locked,
    getPage: () => page,
    getActiveId: () => activeId,
  });
  n.init();
  n.unread.set('a1', 0);
  n.unread.set('a2', 2);
  n.unread.set('a3', 5);

  // 条件 1 不满足：窗口原本可见 -> 只显窗不切号
  visible = true;
  n.tray.emit('click');
  assert.deepStrictEqual(activated, [], '窗口原本可见时不应切号');

  // 条件 2 不满足：锁屏中 -> 不切号
  visible = false;
  locked = true;
  n.tray.emit('click');
  assert.deepStrictEqual(activated, [], '锁屏中不应切号');
  locked = false;

  // 条件 3 不满足：当前页面不是 account -> 不切号
  visible = false;
  page = 'settings';
  n.tray.emit('click');
  assert.deepStrictEqual(activated, [], '不在账号页不应切号');
  page = 'account';

  // 条件 4 不满足：当前号已有未读 -> 不切号
  visible = false;
  n.unread.set('a1', 1);
  n.tray.emit('click');
  assert.deepStrictEqual(activated, [], '当前号已有未读不应抢切');

  // 4 条件全部满足 -> 切到未读最多的 a3（5 个未读）
  visible = false;
  n.unread.set('a1', 0);
  const beforeShow = shownCount;
  n.tray.emit('click');
  assert.strictEqual(shownCount, beforeShow + 1, '点击托盘应显示窗口');
  assert.deepStrictEqual(activated, ['a3'], '4 条件全部满足应切到未读最多的账号 a3');
  if (n.refocusing) n.refocusing();
});

// ==================== 2. #37 下载完成提示条与右键打开文件夹 ====================
check('#37 下载完成回调仅在 completed 触发、16 类危险扩展名不变、路径穿越防护生效', () => {
  const dlRoot = path.join(tmpDir, 'Downloads');
  const accounts = [
    { id: 'a1', name: 'Emma Berlin' },
    { id: 'a2', name: 'Lucas Paris' },
  ];
  const doneEvents = [];
  const warns = [];
  const dl = createDownloads({
    downloadsPath: () => dlRoot,
    getAccounts: () => accounts,
    findAcc: (id) => accounts.find((a) => a.id === id),
    onDone: (ev) => doneEvents.push(ev),
    warn: (m) => warns.push(m),
  });
  const ses = new EventEmitter();
  dl.setup(accounts[0], ses);

  function fireDownload(filename, state) {
    const item = new EventEmitter();
    item.savePath = null;
    item.state = state;
    item.getFilename = () => filename;
    item.getState = () => item.state;
    item.setSavePath = (p) => { item.savePath = p; };
    ses.emit('will-download', {}, item);
    if (item.savePath && state === 'completed') fs.writeFileSync(item.savePath, 'ok');
    item.emit('done', {}, state);
    return item;
  }

  // completed -> 触发 onDone
  const okItem = fireDownload('quote.pdf', 'completed');
  assert.strictEqual(doneEvents.length, 1);
  assert.strictEqual(doneEvents[0].accountId, 'a1');
  assert.strictEqual(doneEvents[0].fileName, 'quote.pdf');
  assert.strictEqual(doneEvents[0].savePath, okItem.savePath);

  // cancelled / interrupted -> 不触发 onDone
  fireDownload('draft.pdf', 'cancelled');
  fireDownload('broken.pdf', 'interrupted');
  assert.strictEqual(doneEvents.length, 1, 'cancelled/interrupted 不应触发 download:done');

  // 16 类危险扩展名 -> 仍不设路径、不触发 onDone
  assert.strictEqual(DANGEROUS_EXTS.size, 16, '16 类危险扩展名数量不得缩减');
  for (const ext of DANGEROUS_EXTS) {
    const dItem = fireDownload(`payload${ext}`, 'completed');
    assert.strictEqual(dItem.savePath, null, `危险扩展名 ${ext} 必须退回另存为`);
  }
  assert.strictEqual(doneEvents.length, 1, '危险扩展名走另存为时不触发静默完成提示');

  // 路径穿越防护
  assert.strictEqual(typeof dl.isWithinDownloadDir, 'function', '需导出 isWithinDownloadDir');
  assert.strictEqual(dl.isWithinDownloadDir(accounts[0], okItem.savePath), true, '授权目录内文件应放行');
  assert.strictEqual(dl.isWithinDownloadDir(accounts[0], path.join(dl.downloadDirOf(accounts[0]), '..', 'Lucas Paris', 'secret.pdf')), false, '跨账号 ../ 穿越必须拦截');
  assert.strictEqual(dl.isWithinDownloadDir(accounts[0], path.join(tmpDir, 'outside.pdf')), false, '目录外绝对路径必须拦截');
  assert.strictEqual(dl.isWithinDownloadDir(accounts[0], dl.downloadDirOf(accounts[0])), false, '目录本身不应视为文件目标');
  assert.strictEqual(dl.isWithinDownloadDir(accounts[0], ''), false, '空路径必须拦截');
});

check('#37 源码接线：独立 download:done 通道（不撞 offerUndo）、锁屏拦截、无文件名日志、右键菜单', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'preload.js'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'shell.js'), 'utf8');
  const dlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'downloads.js'), 'utf8');

  assert.ok(mainSrc.includes("send('download:done'"), 'main.js 应通过独立 download:done IPC 推送');
  assert.ok(mainSrc.includes("'打开下载文件夹'"), '账号右键菜单应包含「打开下载文件夹」');
  assert.ok(preloadSrc.includes('onDownloadDone') && preloadSrc.includes('openDownloadFolder'), 'preload.js 需暴露下载提示与打开文件夹接口');
  assert.ok(shellSrc.includes('onDownloadDone') && shellSrc.includes('打开文件夹'), 'shell.js 需渲染下载完成提示条与打开文件夹按钮');
  assert.ok(!/(?:console\.(?:log|warn|error)|\bwarn)\([^)]*(?:fileName|savePath|rawName)/.test(dlSrc), 'downloads.js 日志严禁打印文件名或路径');
});

// ==================== 3. #38 记住窗口大小与位置 ====================
check('#38 windowBounds 读写 settings.json（绝不写 memory.json）与字段校验', () => {
  const settingsFile = path.join(tmpDir, 'settings.json');
  const memoryFile = path.join(tmpDir, 'memory.json');
  fs.rmSync(settingsFile, { force: true });
  fs.rmSync(memoryFile, { force: true });

  const st = memory.loadSettings('win32');
  assert.strictEqual(st.windowBounds, null, '默认 windowBounds 应为 null');
  st.windowBounds = { x: 120, y: 80, width: 1280, height: 780, maximized: true };
  memory.saveSettings(st);

  assert.ok(fs.existsSync(settingsFile), '应写入 settings.json');
  assert.ok(!fs.existsSync(memoryFile), '绝不能写入 memory.json');
  const loaded = memory.loadSettings('win32');
  assert.deepStrictEqual(loaded.windowBounds, { x: 120, y: 80, width: 1280, height: 780, maximized: true });

  // 非法值安全回退 null
  fs.writeFileSync(settingsFile, JSON.stringify({ windowBounds: { x: 'bad', y: 0, width: 100, height: 100 } }));
  assert.strictEqual(memory.loadSettings('win32').windowBounds, null, '非法 windowBounds 应回退 null');
});

check('#38 resolveWindowBounds 屏幕外回退居中、标题栏 120x40 校验与尺寸收敛', () => {
  assert.strictEqual(typeof memory.resolveWindowBounds, 'function', 'memory.js 需导出 resolveWindowBounds');
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, workAreaSize: { width: 1920, height: 1040 } };
  const screenApi = {
    getPrimaryDisplay: () => primary,
    getDisplayMatching: () => primary,
  };

  // 正常范围内：恢复坐标与尺寸
  const ok = memory.resolveWindowBounds({ x: 100, y: 60, width: 1200, height: 760, maximized: false }, screenApi);
  assert.deepStrictEqual(ok, { x: 100, y: 60, width: 1200, height: 760, center: false, maximized: false });

  // 外接显示器拔掉：完全在屏幕外 -> 回默认居中
  const off = memory.resolveWindowBounds({ x: 2500, y: 100, width: 1200, height: 760, maximized: true }, screenApi);
  assert.strictEqual(off.center, true, '飞出屏幕外必须回退居中');
  assert.strictEqual(off.maximized, false, '回退默认时不应强制最大化');
  assert.ok(off.width >= 900 && off.height >= 600);

  // 标题栏可见宽度不足 120px（只露出 100px）-> 回默认居中
  const narrowTitle = memory.resolveWindowBounds({ x: 1820, y: 40, width: 1000, height: 700, maximized: false }, screenApi);
  assert.strictEqual(narrowTitle.center, true, '标题栏可见宽 < 120px 必须回退居中');

  // 标题栏可见高度不足 40px（顶边在 -20，只露出 20px）-> 回默认居中
  const shallowTitle = memory.resolveWindowBounds({ x: 100, y: -20, width: 1000, height: 700, maximized: false }, screenApi);
  assert.strictEqual(shallowTitle.center, true, '标题栏可见高 < 40px 必须回退居中');

  // 刚好满足 120x40 -> 允许恢复
  const edgeOk = memory.resolveWindowBounds({ x: 1800, y: 0, width: 1000, height: 700, maximized: true }, screenApi);
  assert.strictEqual(edgeOk.center, false, '标题栏刚好 120x40 可见时允许恢复');
  assert.strictEqual(edgeOk.maximized, true);
});

check('#38 createBoundsTracker 防抖保存、同步 flush 与 --hidden 延迟 maximize 不弹窗', () => {
  assert.strictEqual(typeof memory.createBoundsTracker, 'function', 'memory.js 需导出 createBoundsTracker');
  let bounds = { x: 50, y: 60, width: 1100, height: 720 };
  let maximized = false;
  let minimized = false;
  const fakeWin = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => minimized,
    isMaximized: () => maximized,
    getNormalBounds: () => ({ ...bounds }),
    getBounds: () => ({ ...bounds }),
  });
  const saved = [];
  const tracker = memory.createBoundsTracker({
    win: fakeWin,
    onSave: (b) => saved.push(b),
    debounceMs: 30,
  });

  // 连续触发只保存最新一次（同步 flush 立即落盘）
  bounds = { x: 90, y: 110, width: 1200, height: 760 };
  tracker.schedule();
  bounds = { x: 150, y: 160, width: 1300, height: 800 };
  maximized = true;
  tracker.flush();
  assert.strictEqual(saved.length, 1);
  assert.deepStrictEqual(saved[0], { x: 150, y: 160, width: 1300, height: 800, maximized: true });

  // 最小化时不把异常坐标覆盖进去
  minimized = true;
  bounds = { x: -32000, y: -32000, width: 160, height: 28 };
  tracker.flush();
  assert.strictEqual(saved.length, 1, '最小化期间不应用无效坐标覆盖已保存 bounds');
  tracker.dispose();

  // 校验 --hidden 延迟 maximize 辅助逻辑与 main.js 接线
  assert.strictEqual(typeof memory.attachDeferredMaximize, 'function', 'memory.js 需导出 attachDeferredMaximize');
  let maxCalls = 0;
  const hiddenWin = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    maximize() { maxCalls += 1; },
  });
  memory.attachDeferredMaximize(hiddenWin, true);
  assert.strictEqual(maxCalls, 0, '--hidden 启动阶段绝不能直接调用 win.maximize()');
  hiddenWin.emit('show');
  assert.strictEqual(maxCalls, 1, '首次 show 事件触发一次 win.maximize()');
  hiddenWin.emit('show');
  assert.strictEqual(maxCalls, 1, '再次 show 不重复调用 win.maximize()');

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('attachDeferredMaximize'), 'main.js 需接入 attachDeferredMaximize 防止 --hidden 开机弹窗');
});

// ==================== 4. R1 返修 7 项回归（2 Blocker + 3 Important + 2 Nit） ====================
check('R1 [B-1] 锁屏态下侧栏右键「打开下载文件夹」必须校验 !uiPrivacyLocked()', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(
    /function openAccountDownloadFolder\(acc\)\s*\{\s*if \(!acc \|\| uiPrivacyLocked\(\)\) return \{ ok: false \};/.test(mainSrc),
    'openAccountDownloadFolder 首行必须拦截 uiPrivacyLocked()',
  );
  assert.ok(
    /label:\s*'打开下载文件夹',\s*enabled:\s*!uiPrivacyLocked\(\)/.test(mainSrc),
    '侧栏右键菜单「打开下载文件夹」必须带 enabled: !uiPrivacyLocked()',
  );
});

check('R1 [B-2] 426 升级锁屏、换人、退登、停号、删号必须立即清空下载提示条', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'shell.js'), 'utf8');
  assert.ok(!shellSrc.includes("s.page === 'upgrade'"), 'shell.js 不应使用不存在的 s.page === upgrade，需改用 isUpgradePage()');
  assert.ok(/isUpgradePage\(\)/.test(shellSrc.slice(shellSrc.indexOf('onDownloadDone'))), 'onDownloadDone 与 render 必须使用 isUpgradePage()');
  assert.ok(shellSrc.includes('dlToastAccountId'), 'shell.js 需记录提示条所属账号并在停号/删号时自动隐藏');
  assert.ok(mainSrc.includes('function clearDownloadToast('), 'main.js 需抽统一 helper clearDownloadToast()');
  const clearCalls = (mainSrc.match(/clearDownloadToast\(\)/g) || []).length;
  assert.ok(clearCalls >= 8, `clearDownloadToast() 应覆盖全部锁屏/换人/退登/停号/删号出口（当前仅 ${clearCalls} 处）`);
});

check('R1 [I-1] 账号页下载提示条绝不推入原生 WebContentsView 底下且与 undoBox 联动重排', () => {
  const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shell', 'shell.js'), 'utf8');
  const showUndoBody = shellSrc.slice(shellSrc.indexOf('function showUndo('), shellSrc.indexOf('window.wa.onUndoOffer('));
  const hideUndoBody = shellSrc.slice(shellSrc.indexOf('function hideUndo('), shellSrc.indexOf('function undoRect('));
  assert.ok(showUndoBody.includes('placeDownloadToast()'), 'showUndo 末尾必须调用 placeDownloadToast()');
  assert.ok(hideUndoBody.includes('placeDownloadToast()'), 'hideUndo 末尾必须调用 placeDownloadToast()');
  const placeDlBody = shellSrc.slice(shellSrc.indexOf('function placeDownloadToast('), shellSrc.indexOf('function showDownloadToast('));
  assert.ok(!placeDlBody.includes('top: `${r.top + r.height / 2 + stackOffset}px`'), '绝不能对顶栏 middle 锚点做 +44px 下推落入原生视图区');
  assert.ok(placeDlBody.includes("undoRect('panel')") || placeDlBody.includes('#panel') || placeDlBody.includes("getElementById('panel')"), '账号页右侧面板可见时应优先锚定面板底部');
});

check('R1 [I-2] 退登/故障号清零未读，且点击托盘跳过不可用账号', () => {
  const accs = [
    { id: 'a1', name: 'Berlin' },
    { id: 'a2', name: 'Paris' },
    { id: 'a3', name: 'London' },
  ];
  let visible = false;
  const activated = [];
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    isFocused: () => true,
    restore() {},
    show() { visible = true; },
    focus() {},
    setOverlayIcon() {},
    setTitle() {},
  };
  const n = new Notifier({
    getAccounts: () => accs,
    getWindow: () => fakeWin,
    activate: (id) => activated.push(id),
    quit() {},
    isLocked: () => false,
    getPage: () => 'account',
    getActiveId: () => 'a1',
    canActivate: (acc) => acc.id !== 'a3', // a3 已退登/故障
  });
  n.init();
  n.unread.set('a1', 0);
  n.unread.set('a2', 2);
  n.unread.set('a3', 9);
  n.tray.emit('click');
  assert.deepStrictEqual(activated, ['a2'], '点击托盘应跳过不可用账号 a3，切到可用的未读最多号 a2');
  if (n.refocusing) n.refocusing();

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('canActivate:'), 'main.js 需向 Notifier 注入 canActivate 跳过退登/故障号');
  assert.ok(/loggedOut.*authError/.test(mainSrc) || /authError.*loggedOut/.test(mainSrc), 'liteHost state 退登/封号/鉴权错误需清零未读');
});

check('R1 [I-3] --hidden 隐藏态或全屏态下 boundsTracker.flush() 不覆写已保存 maximized', () => {
  let visible = false;
  let fullScreen = false;
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    isFullScreen: () => fullScreen,
    isMaximized: () => false,
    getNormalBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }),
  };
  const saved = [];
  const tracker = memory.createBoundsTracker({ win: fakeWin, onSave: (b) => saved.push(b), debounceMs: 30 });
  assert.strictEqual(tracker.flush(), false, '窗口隐藏（--hidden 未显窗）时绝不能采样覆写 windowBounds');
  assert.strictEqual(saved.length, 0);

  visible = true;
  fullScreen = true;
  assert.strictEqual(tracker.flush(), false, '全屏态下绝不能采样覆写 windowBounds');
  assert.strictEqual(saved.length, 0);

  fullScreen = false;
  assert.strictEqual(tracker.flush(), true, '可见且非全屏时正常保存');
  assert.strictEqual(saved.length, 1);
  tracker.dispose();
});

check('R1 [N-1] download:open 防 null 解构与 realpath 规范化、isWithinDownloadDir 防空字节/放行 ..quote.pdf/拦截悬空软链', () => {
  const dlRoot = path.join(tmpDir, 'DownloadsN1');
  const acc = { id: 'n1', name: 'Munich' };
  const dl = createDownloads({
    downloadsPath: () => dlRoot,
    getAccounts: () => [acc],
    findAcc: () => acc,
  });
  const accDir = dl.downloadDirOf(acc);
  fs.mkdirSync(accDir, { recursive: true });
  const dotdotFile = path.join(accDir, '..quote.pdf');
  fs.writeFileSync(dotdotFile, 'ok');
  assert.strictEqual(dl.isWithinDownloadDir(acc, dotdotFile), true, '合法文件名 ..quote.pdf 不应被误判为路径穿越');
  assert.strictEqual(dl.isWithinDownloadDir(acc, `${dotdotFile}\0.png`), false, '含空字节路径必须拦截');

  // 悬空软链指向授权目录外必须拦截
  const danglingLink = path.join(accDir, 'dangling.pdf');
  try { fs.unlinkSync(danglingLink); } catch {}
  fs.symlinkSync(path.join(tmpDir, 'never-exists-outside.pdf'), danglingLink);
  assert.strictEqual(dl.isWithinDownloadDir(acc, danglingLink), false, '指向目录外的悬空软链必须拦截');

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.ok(/handleShell\('download:open',\s*\(data\)\s*=>/.test(mainSrc), 'download:open 需防 null 参数解构抛 TypeError');
  assert.ok(mainSrc.includes('fs.realpathSync(savePath)'), 'shell.showItemInFolder 前需规范化为 realpathSync');
});

check('R1 [N-2] sanitizeWindowBounds 严格 typeof number 且 resolveWindowBounds 防 workArea NaN 绕过', () => {
  assert.strictEqual(memory.sanitizeWindowBounds({ x: null, y: 0, width: 1000, height: 700 }), null, 'x=null 必须拒绝');
  assert.strictEqual(memory.sanitizeWindowBounds({ x: '', y: 0, width: 1000, height: 700 }), null, 'x="" 必须拒绝');
  assert.strictEqual(memory.sanitizeWindowBounds({ x: false, y: 0, width: 1000, height: 700 }), null, 'x=false 必须拒绝');

  const badScreen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getDisplayMatching: () => ({ workArea: { x: NaN, y: 0, width: 1920, height: 1040 } }),
  };
  const r = memory.resolveWindowBounds({ x: 100, y: 100, width: 1200, height: 800, maximized: true }, badScreen);
  assert.strictEqual(r.center, true, 'workArea.x=NaN 必须安全回落默认居中，绝不被 NaN 比较绕过');
  assert.strictEqual(r.maximized, false);
});

fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures) {
  console.log(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\nWave 3 B3 行为自检全部通过');
