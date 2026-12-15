// 下载自检（不需要 Electron）：node scripts/check-downloads.js
// 用假的 session 和下载项，看文件存到 下载/WAswitch/<账号名>/、同名不覆盖、同名账号分开、
// 老版本存的自定义文件夹不再生效、文件夹写不进去时退回“另存为”，以及右键菜单里没有“下载文件夹”了。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const downloadsMod = require('../src/downloads');
const { createDownloads } = downloadsMod;

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`通过：${name}`); } catch (e) { failures += 1; console.log(`失败：${name}\n  ${e.message}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-dl-'));
let downloadsRoot = path.join(tmp, 'Downloads');
const accounts = [];
const warns = [];
const dl = createDownloads({
  downloadsPath: () => downloadsRoot,
  getAccounts: () => accounts,
  findAcc: (id) => accounts.find((a) => a.id === id),
  warn: (m) => warns.push(m),
});
function fakeItem(filename) {
  const item = new EventEmitter();
  item.savePath = null;
  item.getFilename = () => filename;
  item.setSavePath = (p) => { item.savePath = p; };
  item.finish = () => { if (item.savePath) fs.writeFileSync(item.savePath, 'x'); item.emit('done'); };
  return item;
}
function addAccount(acc) {
  accounts.push(acc);
  const ses = new EventEmitter();
  dl.setup(acc, ses);
  return (filename) => { const item = fakeItem(filename); ses.emit('will-download', {}, item); return item; };
}

const downloadAnna = addAccount({ id: 'a1', name: 'Anna Berlin' });

check('下载存到 下载/WAswitch/<账号名>/', () => {
  const item = downloadAnna('invoice.pdf');
  assert.strictEqual(item.savePath, path.join(downloadsRoot, 'WAswitch', 'Anna Berlin', 'invoice.pdf'));
  assert.strictEqual(dl.isDownloading('a1'), true);
  item.finish();
  assert.strictEqual(dl.isDownloading('a1'), false);
  assert.ok(fs.existsSync(item.savePath));
});

check('同一个号再下同名文件：变成“文件 (1)”，不覆盖', () => {
  const item = downloadAnna('invoice.pdf');
  assert.strictEqual(path.basename(item.savePath), 'invoice (1).pdf');
  item.finish();
});

check('老版本改过的下载文件夹不再生效，回到默认位置', () => {
  const custom = path.join(tmp, 'custom');
  const download = addAccount({ id: 'b2', name: 'Lucas Paris', downloadDir: custom });
  const item = download('photo.jpg');
  assert.strictEqual(item.savePath, path.join(downloadsRoot, 'WAswitch', 'Lucas Paris', 'photo.jpg'));
  assert.ok(!fs.existsSync(custom));
  item.finish();
});

check('两个号同名：文件夹名后面加账号编号，不混在一起', () => {
  const download = addAccount({ id: 'c3', name: 'Anna Berlin' });
  const item = download('menu.pdf');
  assert.strictEqual(path.dirname(item.savePath), path.join(downloadsRoot, 'WAswitch', 'Anna Berlin-c3'));
  item.finish();
});

check('下载文件夹写不进去：不设路径，交给系统“另存为”', () => {
  downloadsRoot = path.join(tmp, 'not-a-folder');
  fs.writeFileSync(downloadsRoot, 'file');
  const item = downloadAnna('report.xlsx');
  assert.strictEqual(item.savePath, null);
  assert.ok(warns.some((m) => m.includes('另存为')));
  item.finish();
  downloadsRoot = path.join(tmp, 'Downloads');
});

check('长文件名：名字被截短，扩展名 .pdf 留着，总长不超过 80', () => {
  const name = 'Proforma Invoice PI-2026-1105 Maison des Cils Paris lash trays and tweezers order final v3.pdf';
  assert.ok(name.length > 80);
  const item = downloadAnna(name);
  const base = path.basename(item.savePath);
  assert.ok(base.endsWith('.pdf'), base);
  assert.ok(base.length <= 80, `${base.length}`);
  assert.ok(base.startsWith('Proforma Invoice PI-2026-1105'));
  item.finish();
  const again = downloadAnna(name);
  const base2 = path.basename(again.savePath);
  assert.ok(base2.endsWith(' (1).pdf') && base2.length <= 90, base2);
  again.finish();
});

check('长中文文件名：扩展名 .xlsx 留着，总长不超过 80', () => {
  const item = downloadAnna(`${'二零二六年十一月巴黎睫毛托盘与镊子订单明细汇总'.repeat(4)}.xlsx`);
  const base = path.basename(item.savePath);
  assert.ok(base.endsWith('.xlsx'), base);
  assert.ok(base.length <= 80, `${base.length}`);
  item.finish();
});

check('很长的“扩展名”不算扩展名：整体不超过 80', () => {
  const item = downloadAnna(`a.${'x'.repeat(30)}`);
  const base = path.basename(item.savePath);
  assert.ok(base.length <= 80 && base === `a.${'x'.repeat(30)}`, base);
  const long = downloadAnna(`${'n'.repeat(100)}.${'y'.repeat(30)}`);
  assert.ok(path.basename(long.savePath).length <= 80);
  item.finish();
  long.finish();
});

check('Windows 保留名带扩展名：con.pdf 前面加下划线；短文件名不变', () => {
  const reserved = downloadAnna('con.pdf');
  assert.strictEqual(path.basename(reserved.savePath), '_con.pdf');
  reserved.finish();
  const short = downloadAnna('Catalog 2026 (final).pdf');
  assert.strictEqual(path.basename(short.savePath), 'Catalog 2026 (final).pdf');
  short.finish();
  const none = downloadAnna('');
  assert.strictEqual(path.basename(none.savePath), 'download');
  none.finish();
});

check('右键菜单没有“下载文件夹”，读账号时丢掉老的 downloadDir', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert.ok(!src.includes("'下载文件夹"), 'main.js 里还有“下载文件夹”菜单');
  assert.ok(!/pickDownloadDir|openDownloadDir/.test(src), '还有改文件夹/打开文件夹的代码');
  assert.ok(src.includes('delete acc.downloadDir;'), '读账号时没丢掉 downloadDir');
});

async function checkAsync(name, fn) {
  try { await fn(); console.log(`通过：${name}`); } catch (e) { failures += 1; console.log(`失败：${name}\n  ${e.stack || e.message}`); }
}

// 构造轻量 DOM + 假时钟环境，直接运行 src/shell/shell.js 中真实的下载浮条区段
function createShellToastHarness(waOverrides = {}) {
  const shellSrc = fs.readFileSync(path.join(__dirname, '../src/shell/shell.js'), 'utf8');
  const start = shellSrc.indexOf('// 下载完成提示条');
  const end = shellSrc.indexOf("window.addEventListener('resize'", start);
  assert.ok(start > 0 && end > start, '未找到 shell.js 下载浮条源码区段');
  const code = shellSrc.slice(start, end);

  let now = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const setTimeoutFake = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const clearTimeoutFake = (id) => { timers.delete(id); };
  const advanceTime = (ms) => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };

  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this.attrs = {};
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.listeners = new Map();
      this._text = '';
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v == null ? '' : v);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || n === false) continue;
        if (typeof n === 'string' || typeof n === 'number') {
          this.children.push(String(n));
        } else {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) if (c && typeof c === 'object') c.parentNode = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    dispatch(ev, payload = {}) {
      for (const fn of this.listeners.get(ev) || []) fn(payload);
      if (ev === 'click' && typeof this.onclick === 'function' && !this.disabled) this.onclick(payload);
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 760, right: 1200, bottom: 760 }; }
    queryAll(pred, out = []) {
      for (const c of this.children) {
        if (typeof c === 'object' && c) {
          if (pred(c)) out.push(c);
          c.queryAll(pred, out);
        }
      }
      return out;
    }
  }

  const body = new FakeEl('body');
  const h = (tag, props, ...children) => {
    const el = new FakeEl(tag);
    if (props && typeof props === 'object') {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = String(v);
        else if (k === 'onclick') el.onclick = v;
        else if (k === 'disabled') el.disabled = !!v;
        else if (k.startsWith('data-')) el.dataset[k.slice(5)] = String(v);
        else el.attrs[k] = String(v);
      }
    }
    for (const c of children.flat()) el.append(c);
    return el;
  };

  let onDownloadCb = null;
  const waCalls = [];
  const state = { locked: false, page: 'account', accounts: [{ id: 'a1' }] };
  let upgradePage = false;

  const wa = {
    onDownloadDone: (cb) => { onDownloadCb = cb; },
    openDownloadFolder: async (arg) => { waCalls.push(['openDownloadFolder', arg]); return { ok: true }; },
    saveDownloadAs: async (arg) => { waCalls.push(['saveDownloadAs', arg]); return { ok: true, fileName: 'saved-video.mp4', savedToken: 'tok-abc' }; },
    openSavedDownload: async (arg) => { waCalls.push(['openSavedDownload', arg]); return { ok: true }; },
    ...waOverrides,
  };

  const sandbox = {
    Date: FakeDate,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    h,
    s: state,
    undoBox: null,
    isUpgradePage: () => upgradePage,
    undoRect: () => ({ r: { left: 200, top: 0, width: 1000, height: 760, bottom: 760 }, at: 'bottom', gap: 12 }),
    document: {
      body,
      getElementById: () => null,
    },
    window: {
      innerHeight: 760,
      wa,
      addEventListener: () => {},
    },
  };
  vm.runInContext(code, vm.createContext(sandbox));
  assert.strictEqual(typeof onDownloadCb, 'function', 'shell.js 必须注册 window.wa.onDownloadDone 监听');

  const getToasts = () => body.children.filter((c) => typeof c === 'object' && c.dataset.toast === 'download');
  const getButtons = (toast) => toast.queryAll((el) => el.tagName === 'BUTTON');
  return {
    emit: (payload) => onDownloadCb(payload),
    advanceTime,
    getToasts,
    getButtons,
    waCalls,
    state,
    setUpgradePage: (v) => { upgradePage = !!v; },
  };
}

(async () => {
  await checkAsync('下载生命周期回调：onStart / onDone / onFail（completed / interrupted / cancelled）完整触发且危险扩展名静默忽略', () => {
    const root2 = path.join(tmp, 'DownloadsLifecycle');
    const accs = [{ id: 'a1', name: 'Emma Berlin' }];
    const events = [];
    const d2 = createDownloads({
      downloadsPath: () => root2,
      getAccounts: () => accs,
      findAcc: (id) => accs.find((a) => a.id === id),
      onStart: (ev) => events.push({ kind: 'start', ...ev }),
      onDone: (ev) => events.push({ kind: 'done', ...ev }),
      onFail: (ev) => events.push({ kind: 'fail', ...ev }),
      warn: () => {},
    });
    const ses = new EventEmitter();
    d2.setup(accs[0], ses);

    const runItem = (filename, endState) => {
      const item = new EventEmitter();
      item.savePath = null;
      item.state = 'progressing';
      item.getFilename = () => filename;
      item.getState = () => item.state;
      item.setSavePath = (p) => { item.savePath = p; };
      ses.emit('will-download', {}, item);
      if (item.savePath && endState === 'completed') fs.writeFileSync(item.savePath, 'video-bytes');
      item.state = endState;
      item.emit('done', {}, endState);
      return item;
    };

    const ok = runItem('demo.mp4', 'completed');
    assert.deepStrictEqual(events.slice(0, 2), [
      { kind: 'start', accountId: 'a1', fileName: 'demo.mp4', savePath: ok.savePath },
      { kind: 'done', accountId: 'a1', fileName: 'demo.mp4', savePath: ok.savePath },
    ], '正常下载必须依次触发 onStart 与 onDone');

    runItem('big.mov', 'interrupted');
    assert.strictEqual(events[2].kind, 'start');
    assert.strictEqual(events[2].fileName, 'big.mov');
    assert.deepStrictEqual(events[3], { kind: 'fail', accountId: 'a1', fileName: 'big.mov', state: 'interrupted' }, '中断必须触发 onFail(interrupted)');

    runItem('cancel.pdf', 'cancelled');
    assert.strictEqual(events[4].kind, 'start');
    assert.deepStrictEqual(events[5], { kind: 'fail', accountId: 'a1', fileName: 'cancel.pdf', state: 'cancelled' }, '取消必须触发 onFail(cancelled)');

    // 危险扩展名不设 savePath，绝不触发 onStart / onDone / onFail
    const beforeLen = events.length;
    const exe = runItem('setup.exe', 'completed');
    assert.strictEqual(exe.savePath, null);
    assert.strictEqual(events.length, beforeLen, '危险扩展名退回系统另存为时不应触发静默下载提示');
  });

  await checkAsync('另存为安全闭环：成功复制保留原件、同路径无损、默认桌面回退下载、全部越权/软链/目录/锁屏/停号/缺失拦截', async () => {
    assert.strictEqual(typeof downloadsMod.createSavedTokenStore, 'function', 'downloads.js 需导出 createSavedTokenStore');
    assert.strictEqual(typeof downloadsMod.createDownloadSaveActions, 'function', 'downloads.js 需导出 createDownloadSaveActions');

    const root3 = path.join(tmp, 'DownloadsSaveAs');
    const desktopDir = path.join(tmp, 'Desktop');
    const outsideDir = path.join(tmp, 'Outside');
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const acc1 = { id: 'a1', name: 'Clara Munich', parked: false };
    const acc2 = { id: 'a2', name: 'Hugo Lyon', parked: false };
    let accList = [acc1, acc2];
    const d3 = createDownloads({
      downloadsPath: () => root3,
      getAccounts: () => accList,
      findAcc: (id) => accList.find((a) => a.id === id),
      warn: () => {},
    });

    const acc1Dir = d3.downloadDirOf(acc1);
    const acc2Dir = d3.downloadDirOf(acc2);
    fs.mkdirSync(acc1Dir, { recursive: true });
    fs.mkdirSync(acc2Dir, { recursive: true });

    const srcFile = path.join(acc1Dir, 'catalog.mp4');
    fs.writeFileSync(srcFile, 'original-video-content');
    const acc2File = path.join(acc2Dir, 'other.pdf');
    fs.writeFileSync(acc2File, 'other-account-secret');
    const subDir = path.join(acc1Dir, 'subdir');
    fs.mkdirSync(subDir, { recursive: true });
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'top-secret');
    const escapeLink = path.join(acc1Dir, 'escape.mp4');
    fs.symlinkSync(outsideSecret, escapeLink);
    const dirLink = path.join(acc1Dir, 'dir-link');
    fs.symlinkSync(subDir, dirLink);

    let locked = false;
    let winAlive = true;
    let desktopOk = true;
    let dialogHook = null;
    const dialogCalls = [];
    const shownItems = [];
    const savedEvents = [];

    const savedTokens = downloadsMod.createSavedTokenStore({ max: 20 });
    const actions = downloadsMod.createDownloadSaveActions({
      downloads: d3,
      savedTokens,
      isLocked: () => locked,
      isWinAlive: () => winAlive,
      getWin: () => ({ id: 'win-1', isDestroyed: () => !winAlive }),
      findAcc: (id) => accList.find((a) => a.id === id),
      isParked: (acc) => !!(acc && acc.parked),
      getDefaultDir: () => {
        if (desktopOk) return desktopDir;
        return root3;
      },
      showSaveDialog: async (_win, opts) => {
        dialogCalls.push(opts);
        if (dialogHook) return dialogHook(opts);
        return { canceled: false, filePath: path.join(desktopDir, 'copied-catalog.mp4') };
      },
      showItemInFolder: (p) => { shownItems.push(p); },
      onSaved: (ev) => { savedEvents.push(ev); },
    });

    // 1. 正常另存为到桌面：原件完好保留、目标写入成功、签发高熵 token、回调 onSaved
    const rOk = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rOk.ok, true);
    assert.strictEqual(rOk.fileName, 'copied-catalog.mp4');
    assert.ok(typeof rOk.savedToken === 'string' && /^[0-9a-f]{32}$/.test(rOk.savedToken), 'savedToken 应为 16 字节高熵十六进制串');
    assert.strictEqual(dialogCalls[0].title, '另存为');
    assert.strictEqual(dialogCalls[0].defaultPath, path.join(desktopDir, 'catalog.mp4'), '默认目录应优先 desktop');
    assert.strictEqual(fs.readFileSync(srcFile, 'utf8'), 'original-video-content', '原件必须完好保留');
    assert.strictEqual(fs.readFileSync(path.join(desktopDir, 'copied-catalog.mp4'), 'utf8'), 'original-video-content', '目标文件应完整复制');
    assert.strictEqual(savedEvents.length, 1);
    assert.strictEqual(savedEvents[0].savedToken, rOk.savedToken);
    assert.strictEqual(savedEvents[0].destPath, undefined, '推送事件不得暴露完整磁盘路径');

    // 2. 同路径另存：无损返回且绝不清空原件
    dialogHook = async () => ({ canceled: false, filePath: srcFile });
    const rSame = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rSame.ok, true);
    assert.strictEqual(fs.readFileSync(srcFile, 'utf8'), 'original-video-content', '同路径另存不得自我覆盖损坏原件');

    // 3. 用户取消对话框
    dialogHook = async () => ({ canceled: true, filePath: '' });
    const rCancel = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rCancel.ok, false);
    assert.strictEqual(rCancel.canceled, true);

    // 4. 全部入口安全拦截（不应弹出对话框）
    const beforeDialogCount = dialogCalls.length;
    dialogHook = async () => ({ canceled: false, filePath: path.join(desktopDir, 'should-not-happen.mp4') });

    // 目录穿越 ../
    const rTrav = await actions.saveAs({ accountId: 'a1', savePath: path.join(acc1Dir, '..', 'Hugo Lyon', 'other.pdf') });
    assert.strictEqual(rTrav.ok, false);
    // 跨账号路径
    const rCross = await actions.saveAs({ accountId: 'a1', savePath: acc2File });
    assert.strictEqual(rCross.ok, false);
    // 符号链接逃逸
    const rSym = await actions.saveAs({ accountId: 'a1', savePath: escapeLink });
    assert.strictEqual(rSym.ok, false);
    // 非普通文件（子目录 & 指向目录的软链）
    const rDir = await actions.saveAs({ accountId: 'a1', savePath: subDir });
    assert.strictEqual(rDir.ok, false);
    const rDirLink = await actions.saveAs({ accountId: 'a1', savePath: dirLink });
    assert.strictEqual(rDirLink.ok, false);
    // 不存在账号 / 停用号
    const rNoAcc = await actions.saveAs({ accountId: 'non-existent', savePath: srcFile });
    assert.strictEqual(rNoAcc.ok, false);
    acc1.parked = true;
    const rParked = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rParked.ok, false);
    acc1.parked = false;
    // 锁屏入口拦截
    locked = true;
    const rLock = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rLock.ok, false);
    locked = false;
    // 窗口已销毁拦截
    winAlive = false;
    const rDeadWin = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rDeadWin.ok, false);
    winAlive = true;
    // null / 非法参数
    const rNull = await actions.saveAs(null);
    assert.strictEqual(rNull.ok, false);
    // 原文件已删除 -> missing
    const rMiss = await actions.saveAs({ accountId: 'a1', savePath: path.join(acc1Dir, 'deleted.mp4') });
    assert.strictEqual(rMiss.ok, false);
    assert.strictEqual(rMiss.reason, 'missing');

    assert.strictEqual(dialogCalls.length, beforeDialogCount, '所有入口拦截用例绝不应弹出保存对话框');

    // 5. 弹窗期间状态变化复核：锁屏 / 停号 / 原文件被删
    const destWhileLocked = path.join(desktopDir, 'while-locked.mp4');
    dialogHook = async () => { locked = true; return { canceled: false, filePath: destWhileLocked }; };
    const rMidLock = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rMidLock.ok, false);
    assert.strictEqual(fs.existsSync(destWhileLocked), false, '弹窗期间锁屏后绝不能执行复制');
    locked = false;

    const destWhileParked = path.join(desktopDir, 'while-parked.mp4');
    dialogHook = async () => { acc1.parked = true; return { canceled: false, filePath: destWhileParked }; };
    const rMidPark = await actions.saveAs({ accountId: 'a1', savePath: srcFile });
    assert.strictEqual(rMidPark.ok, false);
    assert.strictEqual(fs.existsSync(destWhileParked), false, '弹窗期间停号后绝不能执行复制');
    acc1.parked = false;

    const ephemeralSrc = path.join(acc1Dir, 'ephemeral.mp4');
    fs.writeFileSync(ephemeralSrc, 'temp');
    const destAfterDel = path.join(desktopDir, 'after-del.mp4');
    dialogHook = async () => { fs.unlinkSync(ephemeralSrc); return { canceled: false, filePath: destAfterDel }; };
    const rMidDel = await actions.saveAs({ accountId: 'a1', savePath: ephemeralSrc });
    assert.strictEqual(rMidDel.ok, false);
    assert.strictEqual(rMidDel.reason, 'missing', '弹窗期间原文件被删必须返回 missing');
    assert.strictEqual(fs.existsSync(destAfterDel), false);

    // 6. savedToken 打开校验 + 20 条 FIFO 淘汰 + 任意路径参数不绕过 + 清空与缺失处理
    const openOk = actions.openSaved({ savedToken: rOk.savedToken });
    assert.strictEqual(openOk.ok, true);
    assert.strictEqual(shownItems.length, 1);
    assert.strictEqual(shownItems[0], fs.realpathSync(path.join(desktopDir, 'copied-catalog.mp4')));

    // 伪造 token + 试图传任意磁盘路径绝不绕过
    const openFake = actions.openSaved({ savedToken: 'forged-token', savePath: outsideSecret, destPath: outsideSecret });
    assert.strictEqual(openFake.ok, false);
    assert.strictEqual(shownItems.length, 1, '伪造 token 带任意路径绝不能触发 showItemInFolder');

    // 锁屏拦截 openSaved
    locked = true;
    assert.strictEqual(actions.openSaved({ savedToken: rOk.savedToken }).ok, false);
    locked = false;

    // 停号拦截 openSaved
    acc1.parked = true;
    assert.strictEqual(actions.openSaved({ savedToken: rOk.savedToken }).ok, false);
    acc1.parked = false;

    // 目标文件被移走 -> 返回 missing，不调 showItemInFolder
    fs.unlinkSync(path.join(desktopDir, 'copied-catalog.mp4'));
    const openMiss = actions.openSaved({ savedToken: rOk.savedToken });
    assert.strictEqual(openMiss.ok, false);
    assert.strictEqual(openMiss.reason, 'missing');
    assert.strictEqual(shownItems.length, 1);

    // 20 条 FIFO 淘汰验证
    savedTokens.clear();
    const tokens = [];
    for (let i = 0; i < 22; i += 1) {
      const f = path.join(desktopDir, `fifo-${i}.txt`);
      fs.writeFileSync(f, `v${i}`);
      tokens.push(savedTokens.issue({ accountId: 'a1', destPath: f }));
    }
    assert.strictEqual(savedTokens.size(), 20, 'savedToken 上限必须严格为 20 条');
    assert.strictEqual(actions.openSaved({ savedToken: tokens[0] }).ok, false, '第 1 条最老 token 应被 FIFO 淘汰');
    assert.strictEqual(actions.openSaved({ savedToken: tokens[1] }).ok, false, '第 2 条老 token 应被 FIFO 淘汰');
    assert.strictEqual(actions.openSaved({ savedToken: tokens[2] }).ok, true, '第 3 条起应保留可用');
    assert.strictEqual(actions.openSaved({ savedToken: tokens[21] }).ok, true, '最新 token 应可用');

    // clear() 后所有 token 立即失效
    savedTokens.clear();
    assert.strictEqual(actions.openSaved({ savedToken: tokens[21] }).ok, false, '清空后旧 token 必须立即失效');
  });

  await checkAsync('main.js 与 preload.js 接线：winAlive 门控、clearDownloadToast 清空 savedTokens、8 处出口全覆盖、受控 IPC 通道', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/shell/preload.js'), 'utf8');
    const dlSrc = fs.readFileSync(path.join(__dirname, '../src/downloads.js'), 'utf8');

    assert.ok(mainSrc.includes('onStart:'), 'main.js createDownloads 需接入 onStart');
    assert.ok(mainSrc.includes('onFail:'), 'main.js createDownloads 需接入 onFail');
    assert.ok(/handleShell\('download:save-as'/.test(mainSrc), 'main.js 需注册 download:save-as IPC');
    assert.ok(/handleShell\('download:open-saved'/.test(mainSrc), 'main.js 需注册 download:open-saved IPC');
    assert.ok(/function clearDownloadToast\([\s\S]*?savedTokens\.clear\(\)/.test(mainSrc), 'clearDownloadToast 必须立即清空 savedTokens');
    assert.ok(mainSrc.includes('winAlive()'), '下载推送与另存为入口需受 winAlive() 门控');
    assert.ok(preloadSrc.includes('saveDownloadAs') && preloadSrc.includes("invoke('download:save-as'"), 'preload.js 需暴露 saveDownloadAs');
    assert.ok(preloadSrc.includes('openSavedDownload') && preloadSrc.includes("invoke('download:open-saved'"), 'preload.js 需暴露 openSavedDownload');
    assert.ok(!/(?:console\.(?:log|warn|error)|\bwarn)\([^)]*(?:fileName|savePath|rawName|destPath|realSrc)/.test(dlSrc), 'downloads.js 日志严禁输出文件名或路径');
  });

  await checkAsync('前端浮条行为：下载中无按钮 -> 完成原地更新10s隐藏 -> 悬停暂停/恢复 -> 另存成功凭token打开 -> 缺失/取消/中断/锁屏', async () => {
    let resolveSaveAs = null;
    const h = createShellToastHarness({
      saveDownloadAs: (arg) => {
        h.waCalls.push(['saveDownloadAs', arg]);
        return new Promise((r) => { resolveSaveAs = r; });
      },
    });

    // 1. 下载中（start）：无「打开文件夹」「另存为…」，有「×」，长时间不自动消失
    h.emit({ kind: 'start', accountId: 'a1', fileName: 'clip.mp4', savePath: '/dl/clip.mp4' });
    assert.strictEqual(h.getToasts().length, 1);
    const toastEl = h.getToasts()[0];
    assert.ok(toastEl.textContent.includes('正在下载 clip.mp4…'), `下载中文案不对：${toastEl.textContent}`);
    const startBtns = h.getButtons(toastEl).map((b) => b.textContent);
    assert.ok(!startBtns.includes('打开文件夹') && !startBtns.includes('另存为…'), '下载中绝不能显示打开文件夹或另存为按钮');
    assert.ok(startBtns.includes('×'), '下载中应带关闭按钮 ×');
    h.advanceTime(60_000);
    assert.strictEqual(h.getToasts().length, 1, '下载中浮条不应自动超时消失');

    // 2. 下载完成（done）：原地更新同一 DOM 节点（不堆叠），显示「已保存 clip.mp4」+ 打开文件夹 + 另存为… + ×
    h.emit({ kind: 'done', accountId: 'a1', fileName: 'clip.mp4', savePath: '/dl/clip.mp4' });
    assert.strictEqual(h.getToasts().length, 1, '不得堆叠多条浮条');
    assert.strictEqual(h.getToasts()[0], toastEl, '完成态必须原地更新同一浮条节点');
    assert.ok(toastEl.textContent.includes('已保存 clip.mp4'), `完成文案不对：${toastEl.textContent}`);
    const doneBtns = h.getButtons(toastEl);
    assert.deepStrictEqual(doneBtns.map((b) => b.textContent), ['打开文件夹', '另存为…', '×']);

    // 3. 10 秒倒计时 + 悬停暂停、移出恢复
    h.advanceTime(4000);
    assert.strictEqual(h.getToasts().length, 1, '4 秒时应仍在');
    toastEl.dispatch('mouseenter');
    h.advanceTime(25_000);
    assert.strictEqual(h.getToasts().length, 1, '鼠标悬停期间绝不能自动隐藏');
    toastEl.dispatch('mouseleave');
    h.advanceTime(5900);
    assert.strictEqual(h.getToasts().length, 1, '移出后剩余 6 秒尚未耗尽应仍在');
    h.advanceTime(200);
    assert.strictEqual(h.getToasts().length, 0, '剩余倒计时走完后应自动收起');

    // 4. 另存为：取消不报错保留原状态；成功原地更新为「已另存」并仅凭 savedToken 打开
    h.emit({ kind: 'done', accountId: 'a1', fileName: 'clip.mp4', savePath: '/dl/clip.mp4' });
    const toast2 = h.getToasts()[0];
    const saveBtn = h.getButtons(toast2).find((b) => b.textContent === '另存为…');
    saveBtn.dispatch('click');
    h.advanceTime(20_000);
    assert.strictEqual(h.getToasts().length, 1, '打开另存为对话框期间浮条不应超时消失');
    resolveSaveAs({ ok: false, canceled: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.getToasts().length, 1, '用户取消另存对话框应保留原完成浮条');
    assert.ok(h.getToasts()[0].textContent.includes('已保存 clip.mp4'));

    // 再次点击另存为（模拟先悬停在浮条上再点击，原生弹窗不应让悬停态粘死） -> 成功
    toast2.dispatch('mouseenter');
    const saveBtn2 = h.getButtons(h.getToasts()[0]).find((b) => b.textContent === '另存为…');
    saveBtn2.dispatch('click');
    resolveSaveAs({ ok: true, fileName: 'desktop-clip.mp4', savedToken: 'tok-999' });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.getToasts().length, 1);
    assert.strictEqual(h.getToasts()[0], toast2, '另存成功应原地更新');
    assert.ok(toast2.textContent.includes('已另存 desktop-clip.mp4'), `另存成功文案不对：${toast2.textContent}`);
    const savedBtns = h.getButtons(toast2);
    assert.deepStrictEqual(savedBtns.map((b) => b.textContent), ['打开文件夹', '×']);
    // 确认另存成功后 10 秒倒计时正常工作且支持悬停暂停
    h.advanceTime(5000);
    assert.strictEqual(h.getToasts().length, 1, '另存成功 5 秒时应仍在');
    toast2.dispatch('mouseenter');
    h.advanceTime(12_000);
    assert.strictEqual(h.getToasts().length, 1, '另存成功悬停时应暂停倒计时');
    toast2.dispatch('mouseleave');
    savedBtns[0].dispatch('click');
    await Promise.resolve();
    const openSavedCall = h.waCalls.find((c) => c[0] === 'openSavedDownload');
    assert.deepStrictEqual(openSavedCall, ['openSavedDownload', 'tok-999'], '另存后点击打开文件夹必须仅传 savedToken');
    assert.strictEqual(h.getToasts().length, 0, '另存后打开文件夹成功应收起浮条');

    // 5. 另存为原文件已删除（missing）-> 温和提示并 5 秒自动收起
    h.emit({ kind: 'done', accountId: 'a1', fileName: 'gone.mp4', savePath: '/dl/gone.mp4' });
    const missSaveBtn = h.getButtons(h.getToasts()[0]).find((b) => b.textContent === '另存为…');
    missSaveBtn.dispatch('click');
    resolveSaveAs({ ok: false, reason: 'missing' });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.getToasts().length, 1);
    assert.ok(h.getToasts()[0].textContent.includes('原文件已移走或删除'), 'missing 时应提示原文件已移走或删除');
    h.advanceTime(4900);
    assert.strictEqual(h.getToasts().length, 1);
    h.advanceTime(200);
    assert.strictEqual(h.getToasts().length, 0, '原文件丢失提示应 5 秒自动收起');

    // 6. 下载中断（interrupted）-> 显示「下载未完成：<文件名>」，5 秒自动收起（支持悬停暂停）
    h.emit({ kind: 'fail', accountId: 'a1', fileName: 'broken.mp4', state: 'interrupted' });
    assert.strictEqual(h.getToasts().length, 1);
    assert.ok(h.getToasts()[0].textContent.includes('下载未完成：broken.mp4'));
    h.getToasts()[0].dispatch('mouseenter');
    h.advanceTime(10_000);
    assert.strictEqual(h.getToasts().length, 1, '中断提示悬停时应暂停倒计时');
    h.getToasts()[0].dispatch('mouseleave');
    h.advanceTime(5100);
    assert.strictEqual(h.getToasts().length, 0, '中断提示移出后 5 秒应自动收起');

    // 7. 用户取消（cancelled）-> 立即收起浮条
    h.emit({ kind: 'start', accountId: 'a1', fileName: 'stop.mp4', savePath: '/dl/stop.mp4' });
    assert.strictEqual(h.getToasts().length, 1);
    h.emit({ kind: 'fail', accountId: 'a1', fileName: 'stop.mp4', state: 'cancelled' });
    assert.strictEqual(h.getToasts().length, 0, '用户主动取消必须立即收起浮条');

    // 8. 锁屏态拒绝显示，且 null 立即清空并阻断延迟返回复活
    h.emit({ kind: 'done', accountId: 'a1', fileName: 'secret.pdf', savePath: '/dl/secret.pdf' });
    h.getButtons(h.getToasts()[0]).find((b) => b.textContent === '另存为…').dispatch('click');
    h.emit(null); // 锁屏清空
    assert.strictEqual(h.getToasts().length, 0, '收到 null 必须立即清空浮条');
    resolveSaveAs({ ok: true, fileName: 'late.pdf', savedToken: 'tok-late' });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.getToasts().length, 0, '锁屏清空后迟到的另存为结果绝不能复活浮条');

    h.state.locked = true;
    h.emit({ kind: 'start', accountId: 'a1', fileName: 'hidden.pdf', savePath: '/dl/hidden.pdf' });
    assert.strictEqual(h.getToasts().length, 0, '锁屏状态下绝不能显示下载浮条');
    h.state.locked = false;
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failures) { console.log(`\n${failures} 项失败`); process.exit(1); }
  console.log('\n下载自检全部通过');
})();
