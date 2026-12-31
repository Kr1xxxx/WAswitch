// WAswitch 主进程。
// 窗口 = 一个本地界面视图（侧栏、顶栏、设置等，铺满整个窗口）+ 每个账号一个 WhatsApp 视图（盖在右侧卡片里）。
// 每个账号三层隔离：
//   1. 数据：独立的 session 分区（persist:wa-<id>），cookie、存储、缓存互不相通
//   2. 网络：独立代理（proxy.js），代理不通时不回落直连，并禁止 WebRTC 绕过代理
//   3. 环境：独立的浏览器标识、语言、时区（fingerprint.js），只用官方接口设置
// 小号可以用“轻量模式”（src/lite）：不开网页，在一个共用的后台进程里直接连 WhatsApp，省内存。
// 主号只能用网页版。轻量小号可以走代理，也可以直连（用户自己选，有风险提示）。
// 走代理的轻量号在带网络护栏的后台进程里，任何直连都会被拦下；直连的轻量号在另一个单独的进程里。
const { app, BaseWindow, WebContentsView, webContents, ipcMain, session, shell, Menu, Notification, dialog, powerMonitor, safeStorage, clipboard, screen, nativeImage, utilityProcess, net: electronNet } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const log = require('./log');
const logUpload = require('./log-upload');
const logWatchdog = require('./log-watchdog');
const { writeJsonAtomic, writeJsonQuiet, readJsonRetry, hasBrokenBackup } = require('./atomic');
const exitFlush = require('./exit-flush');
const fingerprint = require('./fingerprint');
fingerprint.setupProcess(app); // Shared Worker、Service Worker 的 UA 和语言，要在 app ready 之前
const { CacheTrimmer, DISK_CACHE_SIZE_BYTES } = require('./cache-trim');
app.commandLine.appendSwitch('disk-cache-size', String(DISK_CACHE_SIZE_BYTES)); // 限制单分区 HTTP 磁盘缓存上限（100 MB），要在 app ready 之前
const proxy = require('./proxy');
const errtext = require('./errtext');
const copyText = require('./copy-text').makeCopyText(clipboard);
const { addMenuTemplate } = require('./add-menu');
const dnd = require('./dnd');
const { dndMenuItem } = dnd;
// 勿扰选时长只在 Mac 上有（shen 2026-11-26「仅限 MAC」）。开发版设 WASWITCH_TEST_MAC_DND=1 时在别的系统上也给，自检用
const macDnd = process.platform === 'darwin' || (!app.isPackaged && process.env.WASWITCH_TEST_MAC_DND === '1');
const { pageMenuTemplate, editMenuTemplate, editActions } = require('./page-menu');
const ports = require('./ports');
const { Notifier } = require('./notify');
const { PaymentNotifier } = require('./payment-notify');
const { PopupWindow } = require('./popup');
const waSound = require('./wa-sound');
const { EventLog } = require('./eventlog');
const records = require('./records');
const { UndoSlot, shortName } = require('./undo');
const { Unreplied, createUnrepliedOpener, createManualFollowupController, withTimeout, todoKey } = require('./unreplied');
const trSearch = require('./tr-search');
const { ChatNames } = require('./chat-names');
const { createSearchIpc } = require('./search-ipc');
const { createShelf, folderPath: shelfFolderPath, list: shelfList, resolve: shelfResolve } = require('./shelf');
const { createQuickOpen } = require('./quick-open');
const { UnrepliedTr, zoneForEntry } = require('./unreplied-tr');
const { Followup, chatOf } = require('./followup');
const { customerHooks } = require('./customer-mcp');
const { Translator, DEFAULT_MODES, retireModes, updateModes } = require('./translate');
const { CAPS_MS, NO_CAPS, capsAfterPoll, capsOnQuota, capsSig, capsCustomers, nextPanelTabOnCaps } = require('./cloud-caps');
const memory = require('./memory');
const waPage = require('./wa-page');
const { createAiPages } = require('./ai-page');
const { makeInsert } = require('./compose-insert');
const { fromLite, voiceText } = require('./floatcore');
const { createChatOpener } = require('./chat-open');
const { parsePhone, ccOf } = require('./phone-parse');
const { cleanDetected, ownNumber } = require('./own-phone');
const { createOpenHistory, shownOpens } = require('./open-history');
const { createMessageReader } = require('./read-messages');
const { createAiReader } = require('./ai-read');
const { McpModule, loadExpected } = require('./mcp-module');
const { LiteHost } = require('./lite/host');
const { fillLite } = require('./trfill');
const { isSafeLink } = require('./links');
const { clearSessionCache } = require('./cache');
const { Updater, request: updateRequest, FEED: UPDATE_FEED } = require('./updater');
const { TeamSync } = require('./team');
const cloudNet = require('./cloud-net');
const { CrmQueue, keepQueue } = require('./crm/queue');
const crmWeb = require('./crm/web');
const webImage = require('./web-image');
const { ImageStore, ImageReader, makeShrink, imgKeyOf, imageLine } = require('./image-read');
const { AvatarSync, SHRINK: AVATAR_SHRINK } = require('./crm/avatar');
const { CrmUploader } = require('./crm/upload');
const { canEncrypt } = require('./secure-storage');
const { problemCode } = require('./problem-codes');
const { setupEditorIpc } = require('./editor-ipc');
const { createDownloads, createSavedTokenStore, createDownloadSaveActions } = require('./downloads');
const { createHangGuard } = require('./hang-guard');
const { newAccountId } = require('./account-id');
const { setupCheckIpc } = require('./check-ipc');
const { setupTranslateIpc } = require('./translate-ipc');
const { createSelTranslate } = require('./sel-translate');
const { createFocusGuard } = require('./focus-guard');
const { setupPeerClock, webPeerNumber } = require('./peer-clock');
const { setupCustomerIpc } = require('./crm/customer-ipc');
const { zoneOfNumber, peerZone, customerPhone, fromChatId, fromText } = require('./customer-time');
const { OfflineWatch, LITE_OFFLINE, WEB_OFFLINE, offlineMessage } = require('./offline-watch');
const { createNetWatch, formatOfflineNotice, netDownDetail } = require('./net-watch');
const { createBlindWatch } = require('./blind-watch');
const { buildDiagReport } = require('./diag-copy');
const syncProbeMod = require('./sync-probe');
const fullSyncMod = require('./full-sync');

// 页面缩放的几档（和 Chrome 一样），网页版号默认 90%
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const DEFAULT_ZOOM = 0.9;

// ---------- 账号数据放哪（Windows：D 盘能用就放 D:\WAswitch\data，见 datadir.js）----------
// 要在单实例锁（按 userData 路径算）和 app ready 之前定下来
const datadir = require('./datadir');
const dataStart = datadir.apply(app);

// ---------- 只允许运行一个 WAswitch ----------
// 开两个会让两个进程同时读写同一批账号数据。第二次打开时只把已有窗口显示出来。
// 老电脑空闲时带 --move-data=<上一个进程的 pid> 重启自己来搬：先等上一个完全退出、放开锁（等不到就普通重开，见 datadir.takeLock）
const { isPrimary, movingData } = datadir.takeLock(app, process.argv, dataStart.active);
// 搬家：拿到锁之后、日志开始写之前（日志也在要搬的文件夹里），不开窗口。搬完（成没成都一样）隐藏重启回托盘
const moveLog = [];
if (movingData) datadir.move({ home: dataStart.home, root: dataStart.root, log: (m) => moveLog.push(m) });

// 出错时：记日志、提示、自动重启。为免反复崩溃：刚启动 60 秒内出错不重启；
// 10 分钟内已经自动重启过 3 次也不再重启。次数通过重启参数传给下一次运行。
// 无人操作（窗口藏在托盘，或系统闲置满 5 分钟）且未超上限时跳过同步弹窗直接静默重启，重启后发一条桌面通知。
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const CRASH_NOTIFY_WINDOW_MS = 5 * 60 * 1000;
const CRASH_IDLE_SECONDS = 300;
function crashHistory(argv = process.argv, now = Date.now()) {
  const arg = argv.find((a) => typeof a === 'string' && a.startsWith('--crash-history='));
  return (arg ? arg.slice('--crash-history='.length).split(',').map(Number) : []).filter((t) => Number.isFinite(t) && now - t < CRASH_WINDOW_MS);
}
function crashedAtFromArgv(argv = process.argv, now = Date.now()) {
  let raw = '';
  for (const a of argv) {
    if (typeof a === 'string' && a.startsWith('--crashed-at=')) raw = a.slice('--crashed-at='.length);
  }
  if (!/^\d+$/.test(raw)) return 0;
  const ts = Number(raw);
  if (!Number.isSafeInteger(ts)) return 0;
  const age = now - ts;
  return age >= 0 && age <= CRASH_NOTIFY_WINDOW_MS ? ts : 0;
}
function buildCrashRelaunchArgs(argv, history, now, { silent = false, keepHidden = false } = {}) {
  const args = argv.slice(1).filter((a) => (
    typeof a === 'string'
    && !a.startsWith('--crash-history=')
    && !a.startsWith('--crashed-at=')
    && a !== '--updated'
    && (silent ? true : a !== '--hidden')
  ));
  if (silent && keepHidden && !args.includes('--hidden')) args.push('--hidden');
  args.push(`--crash-history=${[...history, now].join(',')}`);
  if (silent) args.push(`--crashed-at=${now}`);
  return args;
}
log.init((e) => {
  try {
    // 还没写盘的（CRM 队列、译文、草稿……）先存好：下面的提示框可能一直开着，期间关机、结束进程也不丢
    flushAll();
    // 先让轻量模式后台进程存好密钥再退出（它自己保存、退出；下面的提示框给它留出时间）
    try { liteHost?.shutdown(); } catch { /* 后台进程可能已经不在了 */ }
    if (app.isReady()) {
      const history = crashHistory();
      const relaunch = process.uptime() > 60 && history.length < 3;
      let idle = false;
      let winHidden = false;
      try {
        if (win && !win.isDestroyed()) {
          winHidden = !win.isVisible();
          idle = winHidden || powerMonitor.getSystemIdleTime() >= CRASH_IDLE_SECONDS;
        }
      } catch {
        idle = false;
        winHidden = false;
      }
      const silent = relaunch && idle;
      if (!silent) {
        dialog.showMessageBoxSync({
          type: 'error',
          title: 'WAswitch 出错了',
          message: relaunch ? 'WAswitch 遇到错误，马上自动重启。' : 'WAswitch 启动时出错，已经退出。',
          detail: `${e && e.message ? e.message : e}\n\n详细情况已写入日志文件夹：${log.logDir()}`,
        });
      } else {
        console.warn('无人操作，跳过错误弹窗直接自动重启');
      }
      if (relaunch) {
        const now = Date.now();
        app.relaunch({ args: buildCrashRelaunchArgs(process.argv, history, now, { silent, keepHidden: winHidden }) });
      }
    }
  } finally {
    app.exit(1);
  }
});
for (const m of moveLog) console.log(m);
if (dataStart.fallback) console.warn(`D 盘打不开（${dataStart.wanted}），这次用 C 盘的账号数据启动`);
else if (dataStart.shared) console.warn(`${dataStart.shared} 是这台电脑另一个 Windows 用户的账号数据，不再共用，改用 C 盘`);
else if (dataStart.dir !== dataStart.home) console.log(`账号数据在 ${dataStart.dir}`);
if (movingData) {
  const args = process.argv.slice(1).filter((a) => !a.startsWith('--move-data') && !a.startsWith('--crashed-at=') && a !== '--hidden' && a !== '--updated');
  app.relaunch({ args: [...args, '--hidden'] });
  app.exit(0);
}

// 省内存模式要在 app ready 之前生效
const settings = memory.loadSettings();
memory.applyStartupSwitches(settings);
const startupLowMemory = settings.lowMemoryMode; // 省内存模式要重启才生效，记下启动时的值

// 运行日志传到后台（src/log-upload.js）：上次没正常退出（或出错后自动重启）的，这次第一次同步成功后传一份。
// 记号 run.json 启动时写、正常退出时删（will-quit、关机）；出错退出（app.exit）不删
const runFile = path.join(app.getPath('userData'), logUpload.MARKER_FILE);
const runOwned = isPrimary && !movingData; // 第二个实例不碰记号
let logUploader = null;
let logWatch = null;
let syncProbe = null;
let fullSync = null;
let installingVersion = ''; // 正要去装的新版本：退出时留着记号，下次启动看装没装上
if (runOwned) try {
  const crashTimes = [...crashHistory(), crashedAtFromArgv()].filter(Boolean);
  const prevRun = logUpload.startRun({ file: runFile, pid: process.pid, version: app.getVersion(), now: Date.now(), crashTimes });
  logUploader = logUpload.createUploader({
    dir: log.logDir(),
    stateFile: path.join(app.getPath('userData'), logUpload.STATE_FILE),
    probeFile: path.join(app.getPath('userData'), syncProbeMod.STATE_FILE),
    canSend: () => !!(team && team.enrolled() && team.tokenPlain()),
    meta: () => ({ app_version: app.getVersion(), platform: process.platform, arch: process.arch, uptime_s: process.uptime(), mem_mb: logMemMb() }),
    send: async (body) => {
      const token = team ? team.tokenPlain() : '';
      if (!token) return { status: 0 };
      const r = await team.post(logUpload.ENDPOINT, body, token, { silentUpgrade: true });
      team.handleAuthFailure(r.status, r.data, token);
      return r;
    },
    log: (m) => console.log(m),
  });
  if (prevRun) {
    console.warn(prevRun.reason === 'update_failed' ? `上次去装的新版本 ${prevRun.prev.installing} 没装上` : `上次没有正常退出（${prevRun.reason}）`);
    logUploader.remember(prevRun.reason, prevRun.key || '');
  }
} catch (e) {
  console.warn(`运行日志上传没开起来：${e && e.message ? e.message : e}`);
}
function logMemMb() {
  try { return Math.round(memoryManager.totalMB() || 0); } catch { return 0; }
}
// 页面崩溃、卡住、读不到对话：每个号每小时最多一份
function pageLogs(reason, acc) {
  if (acc && logUploader) logUploader.trigger(reason, acc.id).catch(() => {});
}
function endRunMarker() {
  try { syncProbe?.stop(); } catch {}
  try { fullSync?.stop(); } catch {}
  try { logWatch?.stop(); } catch {}
  // 去装更新：记号留着（带 installing），下次启动时看新版本装没装上
  if (runOwned && !installingVersion) logUpload.endRun(runFile);
}
app.on('will-quit', endRunMarker);

// 自检用（只在从源码运行时）：把心跳、卡住判断、检查间隔调短（WASWITCH_TEST_WATCHDOG=心跳,超时,检查间隔 毫秒）
const testWatch = (() => {
  const v = app.isPackaged ? '' : String(process.env.WASWITCH_TEST_WATCHDOG || '');
  if (!/^\d+,\d+,\d+$/.test(v)) return {};
  const [beatMs, stuckMs, tickMs] = v.split(',').map(Number);
  return { beatMs, stuckMs, tickMs };
})();
// 主进程卡住时传日志的看门进程（src/log-watchdog.js）：只在登录了团队、有令牌时开
function setupLogWatchdog() {
  if (!runOwned) return;
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  logWatch = logWatchdog.startHost({
    utilityProcess,
    powerMonitor,
    config: () => {
      if (quitting || !team || !team.enrolled()) return null;
      const token = team.tokenPlain();
      if (!token) return null;
      return { token, server: team.server, logDir: log.logDir(), stateFile: path.join(app.getPath('userData'), logUpload.STATE_FILE), probeFile: path.join(app.getPath('userData'), syncProbeMod.STATE_FILE), appVersion: app.getVersion(), platform: process.platform, arch: process.arch, startedAt, ...testWatch };
    },
    proxyFor: (url) => cloudNet.proxyFor(url),
    memMb: logMemMb,
    log: (m) => console.warn(m),
    ...(testWatch.beatMs ? { beatMs: testWatch.beatMs } : {}),
  });
  // 自检用（只在从源码运行时）：看门进程开起来以后，主进程卡住一阵（WASWITCH_TEST_LOG_STALL=多久以后,卡多久）
  const stall = app.isPackaged ? '' : String(process.env.WASWITCH_TEST_LOG_STALL || '');
  if (/^\d+,\d+$/.test(stall)) {
    const [after, ms] = stall.split(',').map(Number);
    setTimeout(() => { console.log('[test] 主进程卡住'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); console.log('[test] 主进程恢复'); }, after);
  }
}

const WA_URL = 'https://web.whatsapp.com/';
const SIDE_EXPANDED = 200;
const SIDE_COLLAPSED = 64;
const GAP = 8; // 右侧卡片和窗口边缘的间距
const TOPBAR = 44; // 卡片顶栏高度
const AIBAR = 44; // “AI 想切换账号”横幅的高度
const shelfHeight = (rows) => 18 + 38 * rows; // 顶栏下面「常用资料」那一条的高度：文件有几行就多高，最多三行（shell/shelf.css 的 .shelf 同一个算法）
const PANEL_W = 350; // 右侧工作台（客户资料 / 翻译 / AI 回复）的宽度；要和 shell.css 的 #panel 一致
// WhatsApp 页面在卡片里四边各收 4px，露出卡片的暖纸底；圆角 10 = 卡片圆角 --r-l（14）− 4，和卡片左下角同心。
// Electron 只能四个角一起设圆角，所以四周都留边（顶栏底线、工作台左线在有 WhatsApp 页面时去掉，见 shell.css 的 body.wa-view）
const VIEW_INSET = 4;
const VIEW_RADIUS = 10;
// 窗口窄时给 WhatsApp 让地方：小于 1200 宽侧栏自动只显示图标，小于 1000 宽工作台默认收起（设计复查第 1 条）。
// 窄窗口里用户自己点开的，这次保持打开，直到窗口再变宽
const NARROW_SIDE = 1200;
const NARROW_PANEL = 1000;
const narrowOpen = { side: false, panel: false };
let lastNarrow = { side: false, panel: false };
const winAlive = () => !!(win && !(typeof win.isDestroyed === 'function' && win.isDestroyed()));
const winShown = () => winAlive() && win.isVisible() && !win.isMinimized();
function winWidth() { return winAlive() ? win.getContentBounds().width : Infinity; }
const narrowSide = () => winWidth() < NARROW_SIDE;
const narrowPanel = () => winWidth() < NARROW_PANEL;
// 窗口宽窄变了：变宽后忘掉窄窗口里手动点开的，下次变窄照样自动收起
function syncNarrow() {
  const now = { side: narrowSide(), panel: narrowPanel() };
  for (const k of ['side', 'panel']) if (!now[k] && lastNarrow[k]) narrowOpen[k] = false;
  const changed = now.side !== lastNarrow.side || now.panel !== lastNarrow.panel;
  lastNarrow = now;
  return changed;
}
const TYPING_MS = 30 * 1000; // 这么久内按过键，算用户正在用
const NOTE_MAX = 200;
// 账号颜色（Radix 9 号实色，见 src/colors/radix.js）
const RADIX = require('./colors/radix');
const COLORS = RADIX.ACCOUNT_COLORS;
// 账号头像的 emoji（打包在 src/emoji 里）
const EMOJI = require('./emoji/list');
// 从源码运行时登记的会是 electron.exe，所以只在打包好的软件里登记开机启动（设置里也不显示这一行）
const { showAtBoot } = require('./boot-window');
const canLoginItem = app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin');
// 开机自启时是否直接缩在托盘（在 app ready 之后判断）。
// macOS 13 以后系统不告诉软件是不是开机启动的，所以 Mac 上开机自启会正常弹出窗口。
function shouldStartHidden() {
  if (process.argv.includes('--hidden')) return true;
  if (takeUpdateMarker()) return true;
  if (process.platform !== 'darwin') return false;
  try { return app.getLoginItemSettings().wasOpenedAtLogin === true; } catch { return false; }
}

// ---------- 安全：链接、跳转、权限 ----------

// 只有这些域名允许在软件里打开，其他链接一律交给系统浏览器。
const ALLOWED_HOSTS = ['whatsapp.com', 'whatsapp.net'];
function isWhatsAppUrl(raw) {
  try {
    const { protocol, hostname } = new URL(raw);
    if (protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

// 只有 WhatsApp 页面能拿到这些权限（语音消息的麦克风、视频、剪贴板），其他一律拒绝。
// 网页通知也关掉：WhatsApp 自己的通知看不出是哪个号，改由 notify.js 按账号发。
const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
function setupPermissions(ses) {
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details.requestingUrl || wc.getURL();
    callback(ALLOWED_PERMISSIONS.has(permission) && isWhatsAppUrl(origin));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    ALLOWED_PERMISSIONS.has(permission) && isWhatsAppUrl(requestingOrigin));
}

// 外链（聊天里别人发的网址等）用系统浏览器打开；页面本身不允许跳转到 WhatsApp 以外的地方。
function setupNavigationGuards(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isWhatsAppUrl(url)) return;
    event.preventDefault();
    if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url);
  });
  wc.on('will-redirect', (event, url) => {
    if (!isWhatsAppUrl(url)) event.preventDefault();
  });
}

// 本地界面不允许打开新窗口或跳走
function lockLocalPage(wc) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
}

// ---------- 账号数据 ----------

const storeFile = () => path.join(app.getPath('userData'), 'accounts.json');
let accounts = [];
let accountsFileOk = false; // 账号文件读取正常时才清理残留的分区文件夹

// ---------- 分组 ----------
// 分组单独存在 groups.json（accounts.json 仍是账号数组，老版本照样能读）。账号上记 groupId。
// 分组只影响侧栏怎么显示：折叠只是不显示这几行，页面照常运行；整组静音和账号自己的静音是“或”的关系。
const groupsFile = () => path.join(app.getPath('userData'), 'groups.json');
const GROUP_MAX = 30;
let groups = [];
function loadGroups() {
  const file = groupsFile();
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('not an array');
    const seen = new Set();
    return raw.filter((g) => g && typeof g.id === 'string' && g.id && !seen.has(g.id) && seen.add(g.id)).slice(0, GROUP_MAX).map((g) => ({
      ...g,
      name: String(g.name || '分组').replace(/\s+/g, ' ').trim().slice(0, 20) || '分组',
      collapsed: g.collapsed === true,
      muted: g.muted === true,
    }));
  } catch (e) {
    // 和 accounts.json 一样：坏了先备份，不覆盖。分组丢了只是账号都回到“未分组”，账号本身不受影响
    const backup = `${file}.broken-${Date.now()}`;
    try { fs.copyFileSync(file, backup); } catch {}
    console.warn(`groups.json 无法读取（${e.message}），已备份到 ${backup}`);
    return [];
  }
}
// 写不进去（盘满、文件被锁）不抛错，只记日志：内存里是整份数据，下一次保存会补上。
// 抛错的话，启动、菜单点击、切号、页面事件都会中断，定时器里还会让软件退出
function saveGroups() {
  writeJsonQuiet(groupsFile(), groups, 2);
}
const groupOf = (acc) => (acc.groupId ? groups.find((g) => g.id === acc.groupId) : null);
// 是否不弹通知：账号自己关了，或者所在分组整组关了
const isMuted = (acc) => acc.muted || !!groupOf(acc)?.muted;
// 侧栏的显示顺序：先是没分组的号，再按分组顺序；同一段里按 accounts.json 的顺序。Ctrl+数字、托盘也按这个顺序
function displayOrder() {
  const list = visibleAccounts();
  return [...list.filter((a) => !groupOf(a)), ...groups.flatMap((g) => list.filter((a) => a.groupId === g.id))];
}
// 把账号挪到某个分组（'' 表示未分组）里，放在 beforeId 那个号前面；beforeId 为空就放到这一段的最后
function moveAccount(id, groupId, beforeId) {
  const acc = findAcc(id);
  if (!acc) return false;
  if (groupId && !groups.some((g) => g.id === groupId)) return false;
  const target = groupId || '';
  const before = beforeId ? findAcc(beforeId) : null;
  accounts.splice(accounts.indexOf(acc), 1);
  acc.groupId = target;
  if (before && before.id !== id && (before.groupId || '') === target) {
    accounts.splice(accounts.indexOf(before), 0, acc);
  } else {
    // 放到同一段最后一个号后面；这一段还没有号就放到最后
    const last = [...accounts].reverse().find((a) => (groupOf(a) ? a.groupId : '') === target);
    accounts.splice(last ? accounts.indexOf(last) + 1 : accounts.length, 0, acc);
  }
  saveAccounts();
  notifier.refresh();
  refresh();
  return true;
}
// 上移、下移：只在同一段里挪
function stepAccount(id, dir) {
  const acc = findAcc(id);
  if (!acc) return;
  const key = groupOf(acc) ? acc.groupId : '';
  const section = displayOrder().filter((a) => (groupOf(a) ? a.groupId : '') === key);
  const i = section.indexOf(acc);
  const j = i + dir;
  if (j < 0 || j >= section.length) return;
  const other = section[j];
  const ai = accounts.indexOf(acc);
  const oi = accounts.indexOf(other);
  accounts[ai] = other;
  accounts[oi] = acc;
  saveAccounts();
  notifier.refresh();
  refresh();
}
let editGroupId = ''; // 新建的分组：侧栏直接进入改名
function createGroup(moveId) {
  if (groups.length >= GROUP_MAX) return null;
  const used = new Set(groups.map((g) => g.name));
  let n = groups.length + 1;
  while (used.has(`分组 ${n}`)) n += 1;
  const g = { id: `g${Date.now().toString(36)}`, name: `分组 ${n}`, collapsed: false, muted: false };
  groups.push(g);
  saveGroups();
  editGroupId = g.id;
  if (moveId) moveAccount(moveId, g.id, null);
  else refresh();
  return g.id;
}

// 和 saveGroups 一样，写失败只记日志
function saveAccounts() {
  writeJsonQuiet(storeFile(), accounts, 2);
}

function loadAccounts() {
  const file = storeFile();
  let list = [];
  // 只有文件存在并且读取成功，才允许清理残留分区。文件丢了不能当成“没有账号”去删数据
  accountsFileOk = false;
  if (fs.existsSync(file)) {
    try {
      list = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(list)) throw new Error('not an array');
      accountsFileOk = true;
    } catch (e) {
      // 文件损坏时先备份，不直接覆盖，也不清理任何数据
      const backup = `${file}.broken-${Date.now()}`;
      try { fs.copyFileSync(file, backup); } catch (err) { console.warn(`备份 accounts.json 失败：${err.message}`); }
      console.warn(`accounts.json 无法读取（${e.message}），已备份到 ${backup}`);
      list = [];
      accountsFileOk = false;
    }
  }
  // 去掉不是账号的条目，老版本的账号缺字段，补上
  list = list.filter((acc) => acc && typeof acc === 'object' && acc.id !== undefined && acc.id !== null);
  list.forEach((acc, i) => {
    acc.id = String(acc.id);
    acc.name = String(acc.name || '未命名').slice(0, 40);
    // 备注：手机号、用途、负责人之类，只在本机显示，不给 MCP
    acc.note = typeof acc.note === 'string' ? cleanNote(acc.note) : '';
    // 手机号：登录后自动读到的，或用户在编辑里自己填的（phoneManual）。同样只在本机显示，不给 MCP
    acc.phone = cleanPhone(acc.phone);
    acc.phoneManual = acc.phoneManual === true && !!acc.phone;
    // 登录后读到的号码另存一份（phoneDetected，'+数字'），手填的号码盖不掉它；上报团队、补国家码都以它为准。
    // 老版本没有这个字段：没手填过的 phone 就是读到的，拿来当初值
    acc.phoneDetected = cleanDetected(acc.phoneDetected);
    if (!acc.phoneDetected && !acc.phoneManual && acc.phone.startsWith('+')) acc.phoneDetected = cleanDetected(`+${acc.phone.replace(/\D/g, '')}`);
    acc.color = RADIX.accountColor(acc.color) || COLORS[i % COLORS.length]; // 0.5.12 以前的旧颜色换成同位置的新颜色
    acc.proxy = typeof acc.proxy === 'string' ? acc.proxy : '';
    acc.proxyPassword = typeof acc.proxyPassword === 'string' ? acc.proxyPassword : '';
    acc.exitLabel = typeof acc.exitLabel === 'string' ? acc.exitLabel : '';
    acc.fingerprint = fingerprint.normalize(acc.fingerprint);
    acc.muted = acc.muted === true;
    // 分组：指向不存在的分组时显示成未分组，但不清掉（groups.json 坏了、从备份恢复后还能回到原来的组）
    acc.groupId = typeof acc.groupId === 'string' ? acc.groupId.slice(0, 40) : '';
    // 网页默认缩放 90%。zoomSet：用户自己调过。老版本没有这个字段：停在 100% 的当作没调过，改成 90%
    if (acc.zoomSet !== true) acc.zoomSet = ZOOM_STEPS.includes(acc.zoom) && acc.zoom !== 1;
    acc.zoom = acc.zoomSet && ZOOM_STEPS.includes(acc.zoom) ? acc.zoom : DEFAULT_ZOOM;
    acc.spellcheck = acc.spellcheck === true;
    // 0.5.8 起不能再改下载文件夹：老版本存的自定义文件夹丢掉，下次保存时就从账号文件里消失
    delete acc.downloadDir;
    acc.mode = acc.mode === 'lite' ? 'lite' : 'web';
    acc.liteKey = typeof acc.liteKey === 'string' ? acc.liteKey : '';
    // 老版本没有这个字段：当作登录过（之前已经在用的号），掉线照样标红
    acc.loggedIn = acc.loggedIn === undefined ? true : acc.loggedIn === true;
    // 直连号是否允许网页版通话（WebRTC 走 UDP），默认不允许
    acc.allowCalls = acc.allowCalls === true;
    acc.lastExit = acc.lastExit && typeof acc.lastExit.ip === 'string' && Number.isFinite(acc.lastExit.at) ? { ip: acc.lastExit.ip, at: acc.lastExit.at } : null;
    // 主号只能用网页版
    acc.primary = acc.primary === true && acc.mode === 'web';
    // 团队模式（src/team）：团队账号 id、是否被后台收回、是否还没填代理、后台下发的备注
    acc.teamId = typeof acc.teamId === 'string' && /^[0-9a-f-]{36}$/.test(acc.teamId) ? acc.teamId : '';
    acc.teamHidden = !!acc.teamId && acc.teamHidden === true;
    acc.teamNeedsProxy = !!acc.teamId && acc.teamNeedsProxy === true;
    acc.teamNote = typeof acc.teamNote === 'string' ? acc.teamNote.slice(0, 500) : '';
    acc.teamCrm = acc.teamCrm === true && !!acc.teamId;
    acc.teamExpected = typeof acc.teamExpected === 'string' && /^[A-Z]{2}$/.test(acc.teamExpected) ? acc.teamExpected : '';
  });
  // 头像 emoji：老版本没有，或者存的不在这一套里，随机给一个别的号没用的（加载后会写回文件，只换一次）
  const usedEmoji = list.map((a) => a.emoji).filter((e) => EMOJI.valid(e));
  list.forEach((acc) => {
    if (EMOJI.valid(acc.emoji)) return;
    acc.emoji = EMOJI.pick(usedEmoji);
    usedEmoji.push(acc.emoji);
  });
  // 只能有一个主号；没有时把第一个网页版账号设为主号
  const primaries = list.filter((a) => a.primary);
  primaries.slice(1).forEach((a) => { a.primary = false; });
  if (!primaries.length) {
    const first = list.find((a) => a.mode === 'web');
    if (first) first.primary = true;
  }
  return list;
}

// 只留数字、空格、+ - ( )，最多 24 个字符
function cleanPhone(phone) {
  return String(phone || '').replace(/[^\d+\-() ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

// 编辑里改了手机号：填了就以用户的为准；清空则回到自动读取
function applyPhone(acc, phone) {
  if (acc.phone === phone) return;
  acc.phone = phone;
  acc.phoneManual = !!phone;
  if (!phone) {
    phoneRead.delete(acc.id);
    // 轻量模式：用上次连上时读到的号，不用等下次重连
    setDetectedPhone(acc, waPage.parseWid(liteMe.get(acc.id)));
  }
}

// 登录后读到的本号手机号：总是记进 phoneDetected；显示的 phone 只在用户没自己填过时跟着改
function setDetectedPhone(acc, phone) {
  if (!acc || !phone) return;
  let changed = false;
  const prevDetected = acc.phoneDetected || '';
  const prevPhone = !acc.phoneManual && acc.phone ? cleanDetected(acc.phone) : '';
  const detected = cleanDetected(phone);
  if (detected && typeof blindWatch !== 'undefined' && (
    (prevDetected && prevDetected !== detected)
    || (!prevDetected && prevPhone && prevPhone !== detected)
  )) {
    blindWatch.resetAccount(acc.id);
  }
  if (detected && acc.phoneDetected !== detected) { acc.phoneDetected = detected; changed = true; }
  if (!acc.phoneManual && acc.phone !== phone) { acc.phone = phone; changed = true; }
  if (!changed) return;
  saveAccounts();
  pushState();
}

// 退出登录：读到的号码作废（下次登录再读）。手填的 phone 不动
function clearDetectedPhone(acc) {
  if (!acc || !acc.phoneDetected) return;
  acc.phoneDetected = '';
  saveAccounts();
  pushState();
}

function cleanNote(note) {
  return String(note || '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

function nextName() {
  const used = new Set(accounts.map((a) => a.name));
  let n = accounts.length + 1;
  while (used.has(`账号 ${n}`)) n += 1;
  return `账号 ${n}`;
}

function nextEmoji() {
  return EMOJI.pick(accounts.map((a) => a.emoji));
}

function nextColor() {
  return COLORS.find((c) => !accounts.some((a) => a.color === c)) || COLORS[accounts.length % COLORS.length];
}

// 账号分区在磁盘上的文件夹。id 只能是数字，路径必须正好在 Partitions 下面，
// 防止 accounts.json 被改坏后删到别的地方。
function partitionDir(id) {
  if (!/^\d+$/.test(id)) return null;
  const base = path.join(app.getPath('userData'), 'Partitions');
  const dir = path.join(base, `wa-${id}`);
  return path.dirname(dir) === base ? dir : null;
}

// 轻量模式账号的数据文件夹，规则同上
function liteDir(id) {
  if (!/^\d+$/.test(id)) return null;
  const base = path.join(app.getPath('userData'), 'lite');
  const dir = path.join(base, id);
  return path.dirname(dir) === base ? dir : null;
}

// 启动时删掉已删除账号残留的分区文件夹（删除账号时文件可能还被占用，删不掉）
function cleanupPartitions() {
  if (!accountsFileOk) return;
  // accounts.json 以前读坏过（留着 .broken- 备份）：之后员工又加了号、文件又“正常”了，
  // 但里面只有新号，其他号的登录数据还在等着从备份恢复，绝不能当残留删掉。备份被处理掉之前一直不清理
  if (hasBrokenBackup(storeFile())) {
    console.warn('发现 accounts.json 的损坏备份，跳过清理残留账号数据');
    return;
  }
  let liteNames = [];
  try { liteNames = fs.readdirSync(path.join(app.getPath('userData'), 'lite')); } catch { /* 没有轻量模式账号 */ }
  const keepLite = new Set(accounts.filter((a) => a.mode === 'lite').map((a) => a.id));
  for (const name of liteNames) {
    const dir = liteDir(name);
    if (!dir || keepLite.has(name)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); console.log(`已清理残留的轻量模式数据 ${name}`); } catch (e) { console.warn(`清理轻量模式数据 ${name} 失败：${e.message}`); }
  }
  const base = path.join(app.getPath('userData'), 'Partitions');
  let names = [];
  try { names = fs.readdirSync(base); } catch { return; }
  // 轻量模式账号没有网页分区，残留的也一起清掉
  const keep = new Set(accounts.filter((a) => a.mode === 'web').map((a) => `wa-${a.id}`));
  for (const name of names) {
    const m = name.match(/^wa-(\d+)$/);
    if (!m || keep.has(name)) continue;
    const dir = partitionDir(m[1]);
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`已清理残留的账号数据 ${name}`);
    } catch (e) {
      console.warn(`清理 ${name} 失败：${e.message}`);
    }
  }
}

// ---------- 状态 ----------

let win, shellView, cacheTrimmer, boundsTracker;
const views = new Map(); // id -> WebContentsView
const problems = new Map(); // id -> { title, text, retrying, config }
const retries = new Map(); // id -> { attempt, timer }
const exitIps = new Map(); // id -> 这次打开软件后测到的出口 IP（当作当前值用）
// 测到出口时同时存进 accounts.json（带时间）。重启后只用来提醒“上次测到相同”，不当作当前值
function recordExit(acc, ip) {
  exitIps.set(acc.id, ip);
  acc.lastExit = { ip, at: Date.now() };
  // 用户自己测到了新 IP，就不再提醒“变了”
  if (exitChanges.has(acc.id) && exitChanges.get(acc.id).to !== ip) exitChanges.delete(acc.id);
}

// 出口 IP 巡检：每 30 分钟按顺序测一遍走代理的号，IP 和上次不一样就在顶栏和侧栏标黄。
// 机场节点会悄悄换 IP，号在 WhatsApp 看来会忽东忽西。只访问 ipinfo.io，一次一个，不占多少资源。
const EXIT_WATCH_MS = 30 * 60 * 1000;
const exitChanges = new Map(); // id -> { from, to, fromLabel, toLabel, at }
let exitWatchRunning = false;
async function watchExits() {
  if (exitWatchRunning || quitting) return;
  exitWatchRunning = true;
  try {
    // 停着的号（被收回/电脑停用）不测：不用它的代理凭据联网，不上报，不改它的记录
    for (const acc of visibleAccounts()) {
      if (!acc.proxy || quitting || isParked(acc) || !findAcc(acc.id)) continue;
      const prev = exitIps.get(acc.id) || (acc.lastExit ? acc.lastExit.ip : '');
      const prevLabel = acc.exitLabel;
      const proxyAtStart = acc.proxy;
      const res = await proxy.test(acc.proxy, proxy.decryptPassword(acc.proxyPassword));
      // 测的时候代理被改了、号被删了或被收回：结果作废
      if (isParked(acc) || !findAcc(acc.id) || acc.proxy !== proxyAtStart) continue;
      noteProxyHealth(acc, res);
      // 记延迟：成功记往返毫秒数；失败只记“失败”，不记错误原文（里面可能有代理地址）
      if (res.ok) {
        lastLatency.set(acc.id, { ms: res.ms, at: Date.now() });
        netEvent(acc.id, 'exit', { ms: res.ms });
      } else {
        netEvent(acc.id, 'exit_fail');
      }
      if (!res.ok) continue;
      const label = regionName(res.country);
      if (prev && prev !== res.ip) {
        team?.recordEvent(acc, 'exit_changed', res.country);
        exitChanges.set(acc.id, { from: prev, to: res.ip, fromLabel: prevLabel, toLabel: label, at: Date.now() });
        console.warn(`[出口巡检] ${acc.name}：${prev} -> ${res.ip}`);
      }
      exitIps.set(acc.id, res.ip);
      acc.lastExit = { ip: res.ip, at: Date.now() };
      acc.exitLabel = label;
    }
    saveAccounts();
    refresh();
  } finally {
    exitWatchRunning = false;
  }
}
// 轻量小号的出口不能和主号相同。保存小号时比过；换了主号、主号改了代理以后在后台再比一次（不弹窗），
// 撞了就在侧栏和顶栏标黄，直到这个小号换了代理、或下次比对不再相同
const primaryClash = new Map(); // 轻量号 id -> 主号出口 IP
let clashRunning = false;
let clashAgain = false;
async function comparePrimary() {
  if (clashRunning) { clashAgain = true; return; }
  clashRunning = true;
  try {
    do {
      clashAgain = false;
      const primary = accounts.find((a) => a.primary);
      const lites = visibleAccounts().filter(isLite);
      if (!primary || !lites.length) { primaryClash.clear(); continue; }
      const pres = primary.proxy ? await proxy.test(primary.proxy, proxy.decryptPassword(primary.proxyPassword)) : await proxy.testSystem();
      if (!pres.ok || quitting) continue; // 查不到主号出口：保持原来的标记
      if (primary.proxy && findAcc(primary.id)) recordExit(primary, pres.ip);
      const clash = new Map();
      for (const acc of lites) {
        const res = acc.proxy ? await proxy.test(acc.proxy, proxy.decryptPassword(acc.proxyPassword)) : await proxy.testDirect();
        if (!findAcc(acc.id)) continue;
        if (res.ok && acc.proxy) recordExit(acc, res.ip);
        if (res.ok ? res.ip === pres.ip : primaryClash.has(acc.id)) clash.set(acc.id, pres.ip);
      }
      primaryClash.clear();
      for (const [id, ip] of clash) primaryClash.set(id, ip);
    } while (clashAgain && !quitting);
  } finally {
    clashRunning = false;
  }
  refresh();
}

// id -> 'logged_in' | 'needs_qr'。以后 MCP 的账号状态也从这里读
const loginStates = new Map();
const LOGIN_CHECK_MS = 3 * 60 * 1000;
let activeId = null;
let page = 'account'; // account | editor | settings | overview | translate | unreplied | welcome | login
let editorId = null;
let editorNonce = 0;
let editorColor = null;
let editorEmoji = null; // 新建账号时编辑页先随机给的 emoji，重新渲染编辑页时不变
let quitting = false;
// MCP 想切号或打开添加页、但用户正在打字时，先挂起，在窗口顶部问用户
let aiRequest = null; // { kind: 'switch' | 'add', id?, name? }：AI 想切号、打开添加页，但用户正在打字
let boxText = ''; // 正弹着的系统窗口上的话：AI 点不到，要告诉它在等用户
async function waitUser(text, box) {
  boxText = text;
  try { return await box; } finally { boxText = ''; }
}
const askBox = (parent, opts) => waitUser(opts.message, dialog.showMessageBox(parent, opts));
let aiDoing = ''; // 正在操作的 AI 软件的名字，窗口顶部写着，用户能点「停止」
let lastTypedAt = 0;

// 轻量模式（在 app ready 之后创建）
let liteHost = null;
const liteStates = new Map(); // id -> { status, qr }
const liteViews = new Map(); // id -> 后台进程推来的对话列表和当前对话
const liteUnreadChats = new Map(); // id -> 后台进程推来的有未读的对话（名字、未读条数、最后一条预览，弹窗里用）
const liteOpen = new Map(); // id -> 正在看的对话
let liteGuardHits = 0; // 网络护栏拦下的次数（隔离自检里显示）
const isLite = (acc) => acc && acc.mode === 'lite';

// 团队模式（在 app ready 之后创建）。被后台收回、电脑被停用、或后台不允许的私人号都“停着”：不运行、不显示，数据保留
let team = null;
let paymentNotify = null;
let crmIpc = null; // 客户资料卡（crm/customer-ipc.js），在 ctx 建好后设置
const isParked = (acc) => !!(team && acc && team.isParked(acc));
// 后台要求必须登录、而这台电脑没登录（或被停用、7 天连不上）：所有号停着，只显示登录页。自动更新不看这个
const loginLocked = () => !!(team && team.locked());
const upgradeLocked = () => !!(team && team.upgradeRequired && team.enrolled() && !loginLocked());
const uiPrivacyLocked = () => locked || loginLocked() || upgradeLocked();
// 锁屏、退出登录、要先更新：AI 正在做的停掉，页面上的蓝边和侧栏的蓝圈马上灭
const haltAi = () => { mcp?.controller.halt(); aiPages.dark(); };
let upgradeWasLocked = false;
let loginWasLocked = false;
let loginPrompted = false; // 后台是“提示登录”时，这次打开软件已经提示过（或点了“稍后”）
let loginAsked = false; // 用户自己从设置里点了“登录”
const visibleAccounts = () => accounts.filter((a) => !isParked(a));
const isParkedId = (id) => accounts.some((a) => a.id === String(id) && isParked(a));

const memoryManager = new memory.MemoryManager(settings, {
  views,
  // 轻量模式账号共用后台进程（走代理的一个、直连的一个），占用平均分给每个轻量账号（近似值）
  extraUsage: (byPid) => {
    const lite = accounts.filter(isLite);
    const pids = liteHost ? liteHost.pids() : [];
    if (!lite.length) return [];
    const each = Math.round(pids.reduce((sum, pid) => sum + (byPid.get(pid) || 0), 0) / lite.length);
    return lite.map((a) => [a.id, each]);
  },
  isBackground: (id) => id !== activeId || page !== 'account' || !winShown(),
  unreadOf: (id) => notifier.unread.get(id) || 0,
  skip: (id) => problems.has(id) || isParkedId(id) || downloads.isDownloading(id) || crmReading.has(id) || Boolean(syncProbe?.isScanning(id)) || Boolean(fullSync?.isScanning(id)), // 出错、停用、正在下载、采集、只读探测或后台完整同步的账号不刷新
  beforeRecycle: (id) => withTimeout(crmReadWeb(id), 8000, null), // 回收刷新前先刷一次采集快照，防冲掉刚发未入队消息
  onUpdate: () => { notifier.refresh(); pushState(); },
});

// 新消息弹窗要用的对话列表：名字、未读条数、最后一条消息的预览（对话列表里本来就显示的那一行）。
// 网页号在隔离环境里只读（不往页面注入）；轻量号用后台进程推来的。
// 聊天锁定、账号出错、页面还在加载时返回 null，弹窗退回“有 N 个未读对话”
async function readUnreadChats(acc) {
  if (uiPrivacyLocked() || problems.has(acc.id)) return null;
  if (isLite(acc)) return liteUnreadChats.get(acc.id) || null;
  const view = views.get(acc.id);
  if (!view || pendingLoad.has(acc.id)) return null;
  // 标题里的未读数先变，左边对话列表稍后才排好，等一下再读
  await new Promise((r) => setTimeout(r, 600));
  if (uiPrivacyLocked() || views.get(acc.id) !== view || view.webContents.isDestroyed()) return null;
  const r = await waPage.readChatList(view.webContents, { includePreview: true });
  return r && r.ok ? r.chats : null;
}

// 自带通知弹窗（屏幕右上角）。所有提醒都走它，不用系统通知
const popup = new PopupWindow({
  getWindow: () => win,
  account: (id) => { const a = accounts.find((x) => x.id === id); return a ? { name: a.name, color: a.color, emoji: a.emoji } : null; },
  locked: () => uiPrivacyLocked(),
  settings: () => settings,
  onOpen: (card) => notifier.open(card),
  onLater: (card) => notifier.later(card),
});
ipcMain.on('popup:ready', (e) => popup.onReady(e.sender));
ipcMain.on('popup:hover', (e, on) => popup.onHover(e.sender, on === true));
ipcMain.on('popup:layout', (e, rects) => popup.onLayout(e.sender, rects));
ipcMain.on('popup:act', (e, { uid, action } = {}) => {
  if (!['open', 'later', 'close'].includes(action)) return;
  popup.onAction(e.sender, Number(uid), action);
});

const notifier = new Notifier({
  getAccounts: () => displayOrder(),
  minimalMenu: () => loginLocked() || upgradeLocked(), // 登录锁或 426 必更新锁屏时托盘菜单只留“显示窗口”和“退出”
  readChats: (acc) => readUnreadChats(acc),
  popup,
  openChat: (id, jid) => { const acc = findAcc(id); if (isLite(acc) && typeof jid === 'string' && jid) { liteOpen.set(id, jid); syncLiteWatch(); pushState(); } },
  // 勿扰选时长只在 Mac 上有，Windows 托盘还是原来的勾选项
  ...(macDnd ? { dndMenu: () => dndMenuItem({ settings, set: setDndFor }) } : { setDnd: (on) => setSetting('popupDnd', on === true) }),
  isActive: (id) => id === activeId && page === 'account',
  isLocked: () => uiPrivacyLocked(),
  getPage: () => page,
  getActiveId: () => activeId,
  canActivate: (acc) => !!acc && !isParked(acc) && !problems.has(acc.id) && loginStates.get(acc.id) !== 'needs_qr',
  onNew: (e) => addNotifLog(e),
  // 弹过哪一条（只存指纹，不存消息内容）：软件重启后同一条不再弹
  loadPopped: () => { try { return JSON.parse(fs.readFileSync(poppedFile(), 'utf8')); } catch { return null; } },
  savePopped: (data) => savePoppedSoon(data),
  isMuted: (acc) => isMuted(acc),
  skipGroups: () => settings.popupGroups === false,
  getWindow: () => win,
  activate: (id) => { userActivate(id); },
  focusActive: () => focusActive(),
  isOffline: (id) => offlineWatch.marked(id),
  quit: () => { quitting = true; app.quit(); },
  memoryOf: (id) => memoryManager.usageMB.get(id) || 0,
  totalMemory: () => memoryManager.totalMB(),
  settingsMenu: () => [
    { label: '立即清理内存（刷新没有未读的后台账号）', click: () => { memoryManager.cleanNow(); } },
    ...(visibleAccounts().length ? [{ label: locked ? '聊天已锁定' : '立即锁定聊天', enabled: !locked, click: () => setLocked(true) }] : []),
    { label: '未读总览…', click: () => { notifier.showWindow(); showPage('overview'); } },
    { label: '设置…', click: () => { notifier.showWindow(); showPage('settings'); } },
    ...(mcpModule?.available() && !locked && !loginLocked() && !upgradeLocked() ? [{ label: '连接 AI 软件…', click: () => mcpModule.openSettings() }] : []),
  ],
  trayText: () => (updater ? updater.trayText() : ''),
  updateMenu: () => {
    const u = updater?.state;
    if (!u || u.status !== 'downloaded') return [];
    return u.manual
      ? [{ label: `打开新版本 ${u.version} 的安装包`, click: () => updater.openMacInstaller() }]
      : [{ label: `立即更新到 ${u.version}`, click: () => updater.install() }];
  },
});

// 弹过的消息记录，2 秒内的多次改动合成一次写盘；退出前补写
const poppedFile = () => path.join(app.getPath('userData'), 'notify-popped.json');
let poppedPending = null;
let poppedTimer = null;
function writePoppedNow() {
  clearTimeout(poppedTimer);
  poppedTimer = null;
  if (!poppedPending) return;
  const data = poppedPending;
  poppedPending = null;
  try { writeJsonAtomic(poppedFile(), data); } catch (e) { console.warn('弹窗记录保存失败', e.message); }
}
function savePoppedSoon(data) {
  poppedPending = data;
  if (!poppedTimer) poppedTimer = setTimeout(writePoppedNow, 2000);
}
app.on('will-quit', writePoppedNow);

// MCP 接口：单独下载的模块（见 mcp-module.js），下载并加载后 mcp 才有值；开关默认关闭。在 app ready 之后创建。
let mcp = null;
let mcpModule = null;

// 分批启动时还没开始加载的账号（页面停在 about:blank，不能算 ready）
const pendingLoad = new Set();
// 开机与解锁错峰启动队列中等待建视图的账号：teamStatusOf 期间上报 loading，不误报 stopped
const bootQueued = new Set();
const bootQueueGen = new Map(); // id -> 最近一次入队代数，防锁屏闪断重入时旧队列 finally 误清
let bootQueueSeq = 0;
const BOOT_ACCOUNT_TIMEOUT_MS = 15 * 1000; // 单号等待就绪上限：防托盘隐藏视图永不首绘或坏代理拖死后续账号
const BOOT_GAP_MS = 1000; // 正常前台启动的号间错峰间隔
const BOOT_HIDDEN_GAP_MS = 4000; // --hidden 缩托盘启动拉长号间错峰间隔，避开开机瞬时 CPU/网络尖峰
const BOOT_LOGIN_POLL_MS = 500;
const bootQueueCancels = new Map(); // gen -> Set<() => void>
const bootAccountCancels = new Map(); // id -> Set<() => void>

function registerBootCancel(gen, id, fn) {
  let gSet = bootQueueCancels.get(gen);
  if (!gSet) { gSet = new Set(); bootQueueCancels.set(gen, gSet); }
  gSet.add(fn);
  if (id != null) {
    let aSet = bootAccountCancels.get(id);
    if (!aSet) { aSet = new Set(); bootAccountCancels.set(id, aSet); }
    aSet.add(fn);
  }
  return () => {
    gSet.delete(fn);
    if (!gSet.size) bootQueueCancels.delete(gen);
    if (id != null) {
      const aSet = bootAccountCancels.get(id);
      if (aSet) {
        aSet.delete(fn);
        if (!aSet.size) bootAccountCancels.delete(id);
      }
    }
  };
}

function cancelBootByGen(excludeGen = null) {
  for (const [g, set] of [...bootQueueCancels.entries()]) {
    if (excludeGen !== null && g === excludeGen) continue;
    bootQueueCancels.delete(g);
    for (const fn of [...set]) {
      try { fn(); } catch { /* 取消回调异常静默 */ }
    }
  }
}

function cancelBootByAccount(id) {
  const set = bootAccountCancels.get(id);
  if (!set) return;
  bootAccountCancels.delete(id);
  for (const fn of [...set]) {
    try { fn(); } catch { /* 取消回调异常静默 */ }
  }
}

function dropBootQueued(id, gen = null) {
  if (id == null) return;
  if (gen !== null && bootQueueGen.get(id) !== gen) return;
  bootQueued.delete(id);
  bootQueueGen.delete(id);
  if (gen === null) cancelBootByAccount(id);
}

function waitBootAccountReady(acc, gen, {
  checkAbort,
  timeoutMs,
  pollMs,
  setTimeoutFn,
  clearTimeoutFn,
  probeLogin,
}) {
  const isKnownLogin = () => {
    const st = loginStates.get(acc.id);
    return Boolean(st && st !== 'unknown');
  };
  const shouldBail = () => (typeof quitting !== 'undefined' && quitting)
    || checkAbort()
    || gen !== bootQueueSeq
    || isParked(acc)
    || !findAcc(acc.id)
    || problems.has(acc.id);
  if (isLite(acc) || shouldBail()) return Promise.resolve('skip');
  const view = views.get(acc.id);
  const wc = view && view.webContents;
  if (!wc || typeof wc.on !== 'function' || typeof wc.removeListener !== 'function') return Promise.resolve('no-wc');
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return Promise.resolve('destroyed');

  let finishedLoad = false;
  if (typeof wc.isLoading === 'function' && !wc.isLoading()) {
    const url = typeof wc.getURL === 'function' ? String(wc.getURL() || '') : '';
    if (url && url !== 'about:blank') finishedLoad = true;
  }
  if (finishedLoad && isKnownLogin()) return Promise.resolve('ready');

  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = null;
    let pollId = null;
    let probing = false;
    let unregisterCancel = null;

    const onDidFinishLoad = () => {
      finishedLoad = true;
      tick();
    };
    const onDidFailLoad = (_e, code, _desc, _url, isMainFrame) => {
      if (isMainFrame === false || code === -3) return;
      done('fail-load');
    };
    const onDestroyed = () => done('destroyed');
    const onGone = () => done('gone');
    const listeners = [
      ['did-finish-load', onDidFinishLoad],
      ['did-fail-load', onDidFailLoad],
      ['destroyed', onDestroyed],
      ['render-process-gone', onGone],
    ];

    const cleanup = () => {
      if (timeoutId !== null && clearTimeoutFn) { clearTimeoutFn(timeoutId); timeoutId = null; }
      if (pollId !== null && clearTimeoutFn) { clearTimeoutFn(pollId); pollId = null; }
      if (unregisterCancel) { unregisterCancel(); unregisterCancel = null; }
      for (const [ev, fn] of listeners) {
        try { wc.removeListener(ev, fn); } catch { /* 视图可能已销毁 */ }
      }
    };

    const done = (reason) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(reason);
    };

    const schedulePoll = () => {
      if (settled || pollId !== null || !setTimeoutFn) return;
      pollId = setTimeoutFn(() => {
        pollId = null;
        tick();
      }, pollMs);
      pollId?.unref?.();
    };

    const tick = () => {
      if (settled) return;
      if (shouldBail() || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || views.get(acc.id) !== view) {
        done('bail');
        return;
      }
      if (finishedLoad && isKnownLogin()) {
        done('ready');
        return;
      }
      if (finishedLoad && probeLogin && !probing) {
        probing = true;
        Promise.resolve()
          .then(() => probeLogin(acc))
          .catch(() => false)
          .finally(() => {
            probing = false;
            if (settled) return;
            if (shouldBail() || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || views.get(acc.id) !== view) {
              done('bail');
              return;
            }
            if (isKnownLogin()) {
              done('ready');
              return;
            }
            schedulePoll();
          });
        return;
      }
      schedulePoll();
    };

    for (const [ev, fn] of listeners) wc.on(ev, fn);
    unregisterCancel = registerBootCancel(gen, acc.id, () => done('cancelled'));

    if (setTimeoutFn) {
      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        done('timeout');
      }, timeoutMs);
      timeoutId?.unref?.();
    }
    tick();
  });
}

function sleepBootGap(ms, gen, { checkAbort, setTimeoutFn, clearTimeoutFn }) {
  if (!ms || ms <= 0 || !setTimeoutFn) return Promise.resolve();
  if ((typeof quitting !== 'undefined' && quitting) || checkAbort() || gen !== bootQueueSeq) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let unregister = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null && clearTimeoutFn) { clearTimeoutFn(timer); timer = null; }
      if (unregister) { unregister(); unregister = null; }
      resolve();
    };
    unregister = registerBootCancel(gen, null, finish);
    timer = setTimeoutFn(() => {
      timer = null;
      finish();
    }, ms);
    timer?.unref?.();
  });
}

async function runBootQueue(order, opts = {}) {
  const {
    checkAbort = () => false,
    hiddenStart = false,
    accountTimeoutMs = BOOT_ACCOUNT_TIMEOUT_MS,
    gapMs = hiddenStart ? BOOT_HIDDEN_GAP_MS : BOOT_GAP_MS,
    pollMs = BOOT_LOGIN_POLL_MS,
    readyAt = 0,
    activeAccountId = null,
    logTiming = false,
    now = () => Date.now(),
    log = (msg) => console.log(msg),
    setTimeoutFn = typeof setTimeout === 'function' ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === 'function' ? clearTimeout : null,
    probeLogin = typeof checkLogin === 'function' ? checkLogin : null,
  } = opts;
  const gen = ++bootQueueSeq;
  cancelBootByGen(gen);
  const queued = [];
  for (const acc of order) {
    if (!acc || isParked(acc) || acc.teamNeedsProxy) continue;
    if (isLite(acc) ? liteStates.has(acc.id) : views.has(acc.id)) continue;
    bootQueued.add(acc.id);
    bootQueueGen.set(acc.id, gen);
    queued.push(acc);
  }
  const logPhase = (name) => {
    if (!logTiming || !readyAt) return;
    const ms = Math.max(0, Math.round(now() - readyAt));
    log(`[boot] ${name}=${ms}ms`);
  };
  let activeLogged = false;
  try {
    for (let i = 0; i < order.length; i += 1) {
      const acc = order[i];
      if ((typeof quitting !== 'undefined' && quitting) || checkAbort() || gen !== bootQueueSeq) break;
      if (!acc || isParked(acc) || !findAcc(acc.id)) {
        dropBootQueued(acc?.id, gen);
        continue;
      }
      if (isLite(acc) ? liteStates.has(acc.id) : views.has(acc.id)) {
        dropBootQueued(acc.id, gen);
        if (acc.id === activeAccountId && !activeLogged) {
          activeLogged = true;
          logPhase('ready->activeAccountReady');
        }
        continue;
      }
      try {
        await startAccount(acc, 0);
      } catch (e) {
        console.warn(`启动账号 ${acc.id} 出错：${e && e.message ? e.message : e}`);
      } finally {
        dropBootQueued(acc.id, gen);
      }
      if (gen !== bootQueueSeq) break;
      refresh();
      await waitBootAccountReady(acc, gen, {
        checkAbort,
        timeoutMs: accountTimeoutMs,
        pollMs,
        setTimeoutFn,
        clearTimeoutFn,
        probeLogin,
      });
      if (gen !== bootQueueSeq) break;
      refresh();
      if (acc.id === activeAccountId && !activeLogged) {
        activeLogged = true;
        logPhase('ready->activeAccountReady');
      }
      if (i + 1 < order.length) {
        if ((typeof quitting !== 'undefined' && quitting) || checkAbort() || gen !== bootQueueSeq) break;
        const hasMore = order.slice(i + 1).some((next) => next && !isParked(next) && !next.teamNeedsProxy && findAcc(next.id) && !(isLite(next) ? liteStates.has(next.id) : views.has(next.id)));
        if (hasMore) {
          await sleepBootGap(gapMs, gen, { checkAbort, setTimeoutFn, clearTimeoutFn });
        }
      }
    }
  } finally {
    for (const acc of queued) dropBootQueued(acc.id, gen);
    if (gen === bootQueueSeq) {
      logPhase('ready->bootQueueSettled');
      if (typeof diskWatch !== 'undefined') diskWatch.start(); // 60 秒后量一次本机文件大小，之后每天一次
    }
  }
}

function accountStatus(id) {
  const view = views.get(id);
  if (problems.has(id)) return 'error';
  if (isLite(accounts.find((a) => a.id === id))) {
    const st = liteStates.get(id)?.status;
    return st === 'open' || st === 'qr' ? 'ready' : 'loading';
  }
  if (!view) return 'not_loaded';
  return pendingLoad.has(id) || view.webContents.isLoading() ? 'loading' : 'ready';
}

// 活动中的系统确认框（删除账号、允许 AI 软件共用）：停号/锁屏/退登时统一中止
let activeConfirm = null; // { abort: AbortController, accountIds: Set<string> | null }
function abortConfirm(accountId = null) {
  if (!activeConfirm) return;
  if (accountId && activeConfirm.accountIds && !activeConfirm.accountIds.has(String(accountId))) return;
  try { activeConfirm.abort.abort(); } catch { /* 已中止 */ }
}

// 聊天锁、登录锁或 426 必更新锁屏时 MCP 的每个操作都拒绝（不该让 AI 继续读写或弹出含客户名的确认框）
const guardMcp = (hooks) => Object.fromEntries(Object.entries(hooks).map(([k, fn]) => [k, typeof fn !== 'function' ? fn : (...args) => {
  if (locked) throw new Error('WAswitch 聊天已锁定');
  if (loginLocked()) throw new Error('WAswitch 还没登录');
  if (upgradeLocked()) throw new Error('WAswitch 需要先更新到最新版本');
  return fn(...args);
}]));
const mcpHooks = guardMcp({
  listAccounts: () => visibleAccounts().map((a) => ({
    id: a.id,
    name: a.name,
    active: a.id === activeId,
    unread: notifier.unread.get(a.id) || 0,
    muted: a.muted,
    mode: a.mode, // web | lite
    status: accountStatus(a.id),
    // 只读掉线检测的结果：logged_in | needs_qr | unknown
    login: loginStates.get(a.id) || 'unknown',
    problem: problems.get(a.id)?.text || '',
  })),
  // MCP 引起的切换不抢键盘焦点；用户正在打字时不切，改为在窗口顶部问用户。返回 'done' | 'pending' | 'hidden'（添加页开在托盘里的窗口）
  activate: (id) => aiAsk({ kind: 'switch', id }),
  // 不直接创建：打开“添加账号”页面并预填，由人确认代理后保存，避免新号先用真实 IP 联网
  openAddAccount: ({ name }) => aiAsk({ kind: 'add', name }),
  renameAccount: (id, name) => {
    const acc = findAcc(id);
    if (!acc) return false;
    acc.name = String(name).slice(0, 40);
    saveAccounts();
    pushState();
    notifier.refresh();
    return true;
  },
  removeAccount: (id, opts) => (findAcc(id) ? removeAccount(id, opts) : 'not_found'),

  // 读之前现查一次是否已登录（只读检测），结果同步到掉线检测的状态里
  checkLogin: async (id) => {
    // 轻量模式没有网页，登录状态来自后台进程
    if (isLite(findAcc(id))) return problems.has(id) ? 'unknown' : (loginStates.get(id) || 'unknown');
    const view = views.get(id);
    if (!view || problems.has(id)) return 'unknown';
    const detail = typeof waPage.loginStateDetail === 'function'
      ? await waPage.loginStateDetail(view.webContents)
      : { state: await waPage.loginState(view.webContents), reason: '' };
    const state = detail && typeof detail === 'object' ? detail.state : detail;
    const hadNetDown = state !== 'unknown' && state !== 'logged_in' && netDown.has(id);
    if (state !== 'unknown' && state !== 'logged_in') netWatch.forget(id);
    if ((state !== 'unknown' && state !== loginStates.get(id)) || hadNetDown) {
      if (state !== 'unknown') { loginStates.set(id, state); noteLoggedIn(id, state); if (state === 'needs_qr') armQrWatch(); }
      pushState();
    }
    if (state !== 'unknown' && typeof blindWatch !== 'undefined') blindWatch.onLoginResult(id, detail);
    return state;
  },
  // ---- 读聊天：不点开对话、不标已读（见 ai-read.js）。done：在「待回复」里点过办完，之后客户没再说话 ----
  readChats: async (id) => {
    const r = await aiReader.chats(id);
    if (!r.ok) return r;
    const lite = isLite(findAcc(id));
    return { ...r, chats: r.chats.map((c) => ({ ...c, done: unrepliedStore().isDone(id, lite ? c.key : c.name, c.at) })) };
  },
  readMessages: (id, chat, limit) => aiReader.messages(id, chat, limit),
  searchMessages: (id, chats, words) => aiReader.search(id, chats, words),

  // 一个 AI 软件第一次用时问一次。返回 'allow' | 'deny' | 'busy' | 'timeout'（没人点，或问到一半锁屏了）
  // name 是它自己报的（known：点「连接」配好的 AGY、Codex）；parent：从哪个窗口问，不填就是主窗口
  confirmClient: async ({ name, known, timeoutMs, parent }) => {
    if (uiPrivacyLocked() || !winAlive()) return 'timeout';
    if (activeConfirm) return 'busy';
    const abort = new AbortController();
    activeConfirm = { abort, accountIds: null };
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const from = parent && !parent.isDestroyed() ? parent : null;
    if (!from) notifier.showWindow();
    try {
      const { response } = await askBox(from || win, {
        signal: abort.signal,
        type: 'question',
        buttons: ['拒绝', '允许'],
        defaultId: from ? 1 : 0, // 用户自己点「连接」来的才默认「允许」；突然弹出来的，正在打字时按回车不能算允许
        cancelId: 0,
        noLink: true,
        title: '允许 AI 使用 WAswitch',
        message: `允许「${name}」使用 WAswitch 吗？`,
        detail: [
          '它能读所有账号的聊天和客户资料，能操作 WAswitch 和 WhatsApp 的页面，也能发消息。',
          `发消息之前要不要先问你，在 ${name} 自己的设置里定。`,
          '读到的内容会发给它用的 AI 服务商。',
          ...(known ? [] : ['这个名字是它自己报的。不是你在用的软件就点「拒绝」。']),
          '只问这一次，在 设置 › AI 接口 里可以收回。',
        ].join('\n'),
      });
      if (abort.signal.aborted || uiPrivacyLocked()) return 'timeout';
      return response === 1 ? 'allow' : 'deny';
    } finally {
      clearTimeout(timer);
      if (activeConfirm && activeConfirm.abort === abort) activeConfirm = null;
    }
  },

  // ---- 打开对话、放草稿、发消息、看页面、点页面（见 ai-page.js） ----
  // 打开以后马上读一遍这个对话，里面的图片才会排去识图（藏着的号平时一分钟才读一次）
  openChat: async (id, chat, o) => { const r = await aiPages.open(id, chat, o); crmReadWeb(id).catch(() => {}); return r; },
  placeDraft: (id, chat, text, o) => aiPages.draft(id, chat, text, o),
  sendMessage: (id, chat, text, o) => aiPages.send(id, chat, text, o),
  // 发文件只认「文档/WAswitch 资料」里的（和顶栏「常用资料」一样由 shelf.js 查）：AI 被聊天里的话带偏时，发不出电脑上别的文件
  sendFile: (id, chat, file, o) => aiPages.sendFile(id, chat, file, o),
  listFiles: async () => (await shelfList(shelfFolderPath(app.getPath('documents'))).catch(() => [])).map((f) => f.name),
  filePath: (name) => shelfResolve(shelfFolderPath(app.getPath('documents')), name),
  pageSee: (id) => aiPages.page(id),
  pageWaitFor: (id, text, seconds, o) => aiPages.waitFor(id, text, seconds, o),
  pageClick: (id, target, o) => aiPages.click(id, target, o),
  pageFill: (id, target, text, o) => aiPages.fill(id, target, text, o),
  pagePress: (id, key, o) => aiPages.press(id, key, o),
  pageScroll: (id, dir, target, o) => aiPages.scroll(id, dir, target, o),

  // ---- 客户资料：登录了团队用来财的，和右侧「客户资料」是同一份（见 crm/customer-ipc.js 的 ai、mcp/crm-edit.js） ----
  crmOn: () => !!crmIpc && crmIpc.ai.on(),
  crmLookup: (peers) => crmIpc.ai.lookup(peers),
  crmSearch: (query, max) => crmIpc.ai.search(query, max),
  crmGet: (o) => crmIpc.ai.get(o),
  crmSave: (data) => crmIpc.ai.save(data),
  crmCreate: (data) => crmIpc.ai.create(data),
  // 没有来财时用本机客户名单（见 mcp/customers.js）：不含停着的号名下的客户；账号名只给看得见的号
  listCustomers: () => (customerStore ? panelData().customers : []),
  // ---- 辅助工具：话术、翻译（客户时间在 mcp/helpers.js 里按号码算，不用 hooks） ----
  listQuickReplies: () => (replyStore ? replyStore.list().map(({ id, title, text, updatedAt }) => ({ id, title, text, updatedAt })) : []),
  translateModes: () => (modeStore ? modeStore.list() : []),
  // 和面板里点“翻译”走同一条队列（自动翻译正在跑时等它这一条），不带对话上下文
  translate: ({ text, mode, target, source }) => trIpc.userTranslate({ text, mode, target, source }),
});
// 谁在动手（空的是做完了）：做完以后，顶部的提示、页面上的蓝边、侧栏的蓝圈都再留几秒，AI 想下一步的时候不闪。锁屏时也要能收到，所以不经过 guardMcp
const AI_LINGER_MS = 8000;
const AI_OVER_MS = 150; // 马上收也等这一下：用户可能正按着「停止」，主进程比界面先收到按下，立刻拿掉按钮，这一下就点不上。界面收到按下以后自己会压到松手再画（dock.js 的 pressHold）
const AI_QUIET_MS = 2 * 60 * 1000;
let aiDoingTimer = null;
let aiLit = []; // 正在操作哪几个号，侧栏的头像外面画一圈蓝
let aiAt = 0;
let aiNow = ''; // 这一刻真的在跑的；aiDoing 做完还多留几秒
let aiOver = false; // 用户接手、点了停止、锁屏：蓝边已经马上灭了，提示也不多留
// AI 正在操作，或者两分钟内操作过：它在想下一步，也可能等超时、把刚发过的再叫一次，这时重启会忘了发过什么
const aiBusy = () => !!aiDoing || Date.now() - aiAt < AI_QUIET_MS;
mcpHooks.aiActing = (name) => {
  aiAt = Date.now();
  if (name && !aiNow) aiOver = false;
  aiNow = name;
  if (name && name !== aiDoing) { aiDoing = name; pushState(); }
  aiDoingSoon();
};
// 没有在跑的了，过一会儿收提示
function aiDoingSoon() {
  clearTimeout(aiDoingTimer);
  if (!aiNow) aiDoingTimer = setTimeout(() => { if (aiDoing) { aiDoing = ''; pushState(); } }, aiOver ? AI_OVER_MS : AI_LINGER_MS);
}

// 轻量模式的输入框在软件界面里：请界面填进去，界面回 'ok' | 'not_empty' | 'chat' | 'none'
const liteFillWaits = new Map();
let liteFillSeq = 0;
function liteFill(id, jid, text, { force = false, focus = false } = {}) {
  if (!shellView || shellView.webContents.isDestroyed()) return Promise.resolve('none');
  liteFillSeq += 1;
  const n = liteFillSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { liteFillWaits.delete(n); resolve('none'); }, 3000);
    liteFillWaits.set(n, (r) => { clearTimeout(timer); liteFillWaits.delete(n); resolve(r); });
    shellView.webContents.send('draft:lite-fill', { n, id, jid, text, force: !!force, focus: !!focus });
  });
}

const messageReader = createMessageReader({
  findAcc: (id) => findAcc(id),
  isLite,
  webContents: (id) => {
    const view = views.get(id);
    return view && !view.webContents.isDestroyed() && !view.webContents.isLoading() && !pendingLoad.has(id) && !problems.has(id) ? view.webContents : null;
  },
  waPage,
  lite: () => liteHost,
  liteOpenChat: (id) => {
    const jid = liteOpen.get(id);
    if (!jid) return null;
    const v = liteViews.get(id);
    const title = (v && v.jid === jid && v.title) || ((v && v.chats) || []).find((c) => c && c.jid === jid)?.name || '';
    return { jid, title };
  },
});
// 网页号的 WhatsApp 页面，能读能操作时才给
const aiWebContents = (id) => {
  const view = views.get(id);
  return view && !view.webContents.isDestroyed() && !pendingLoad.has(id) && !problems.has(id) ? view.webContents : null;
};
// AI 接口读聊天：网页号读 WhatsApp 已经载入内存的那份，读不到时用上面的 messageReader 读正开着的对话
const aiReader = createAiReader({
  findAcc: (id) => findAcc(id),
  isLite,
  webContents: aiWebContents,
  waPage,
  lite: () => liteHost,
  openReader: messageReader,
  media: (id, kind, ids, cap) => {
    if (kind === 'image') { const r = imageReader?.result(id, imgKeyOf(ids[0])); return r ? imageLine(r, cap) : ''; }
    const store = trIpc.trStore;
    const said = store && ids.map((x) => voiceText(store, id, x)).find(Boolean);
    return said ? `[语音] ${said}` : '';
  },
  log: (msg) => console.log(msg),
});

// 按号码打开对话：让页面跳到 WhatsApp 自己的网址，不注入脚本
const chatOpener = createChatOpener({
  findAcc: (id) => findAcc(id),
  isLite,
  locked: () => uiPrivacyLocked(),
  problem: (id) => problems.has(id),
  activate: (id) => { page = 'account'; activate(id, { focus: false }); },
  webContents: (id) => {
    const view = views.get(id);
    return view && !view.webContents.isDestroyed() && !pendingLoad.has(id) ? view.webContents : null;
  },
  waPage,
  navigate: (id, url) => {
    const view = views.get(id);
    if (!view || view.webContents.isDestroyed() || !isWhatsAppUrl(url)) return false;
    view.webContents.loadURL(url).catch(() => {}); // 失败由 did-fail-load 处理
    return true;
  },
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
});
// AI 接口看页面、点页面、放草稿、发消息
const aiPages = createAiPages({
  findAcc: (id) => findAcc(id),
  isLite,
  locked: () => uiPrivacyLocked(),
  problem: (id) => problems.has(id),
  webContents: aiWebContents,
  shell: () => (shellView && !shellView.webContents.isDestroyed() ? shellView.webContents : null),
  pages: () => [...views.values()].map((v) => v.webContents).filter((wc) => !wc.isDestroyed()),
  // 用户现在看得到这个页面
  showing: (wc) => winShown() && (wc === shellView?.webContents || (viewShown(activeId) && views.get(activeId)?.webContents === wc)),
  waPage,
  reader: aiReader,
  navigate: async (id, phone) => ['opened', 'already'].includes((await chatOpener.openForUser({ accountId: id, phone, quiet: true })).result),
  show: (id) => aiAsk({ kind: 'switch', id }),
  dialog: () => boxText,
  linger: AI_LINGER_MS,
  lit: (ids, over) => {
    aiLit = ids;
    aiOver = over;
    if (over) aiDoingSoon();
    pushState();
  },
  log: (msg) => console.log(msg),
  // 藏着建的页面，要显示过一下才有大小（只设 setBounds 没用）。马上又藏起来，屏幕上看不到
  giveSize: (wc) => {
    const id = wcAccount.get(wc);
    const v = views.get(id);
    if (v?.webContents === wc && !viewShown(id)) { v.setVisible(true); v.setVisible(false); }
  },
  rest: (wc) => {
    const id = wcAccount.get(wc);
    const v = views.get(id);
    if (v?.webContents !== wc) { wc.setBackgroundThrottling(true); return; }
    throttled.delete(v);
    syncThrottling([[id, v]]);
  },
  liteOpen: (id, jid) => { liteOpen.set(id, jid); syncLiteWatch(); pushState(); },
  liteFill,
  liteSend: async (id, jid, text) => {
    const r = await liteSend(id, jid, text);
    if (r.ok && shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send('draft:lite-fill', { id, jid, text, drop: true });
    return r;
  },
});

// ---- 待回复：客户说了话、我们 30 分钟以上没回的对话（见 unreplied.js） ----
const unrepliedFile = () => path.join(app.getPath('userData'), 'unreplied.json');
let unrepliedPending = null;
let unrepliedTimer = null;
function writeUnrepliedNow() {
  clearTimeout(unrepliedTimer);
  unrepliedTimer = null;
  if (!unrepliedPending) return;
  const data = unrepliedPending;
  unrepliedPending = null;
  try { writeJsonAtomic(unrepliedFile(), data); } catch (e) { console.warn('待回复记录保存失败', e.message); }
}
let unreplied = null;
function unrepliedStore() {
  if (unreplied) return unreplied;
  unreplied = new Unreplied({
    // 能重新读出来的数据：文件没有或坏了就从空的开始
    load: () => { try { return JSON.parse(fs.readFileSync(unrepliedFile(), 'utf8')); } catch { return null; } },
    save: (data) => { unrepliedPending = data; if (!unrepliedTimer) unrepliedTimer = setTimeout(writeUnrepliedNow, 5000); },
  });
  return unreplied;
}
app.on('will-quit', writeUnrepliedNow);

// ---- 侧栏「搜索」：在本机译文记录里找客户说过的话（tr-search.js），对话的名字记在 chat-names.json（chat-names.js） ----
// 搜哪些号只看 visibleAccounts()；查的字和结果不进日志、不进 pushState。锁了、换了人、退出登录：searchReset() 让搜到一半的作废，界面清空
let chatNamesStore = null;
function chatNames() {
  if (!chatNamesStore) chatNamesStore = new ChatNames({ file: path.join(app.getPath('userData'), 'chat-names.json') });
  return chatNamesStore;
}
// 守卫和代数都在 search-ipc.js（自检 check-search-ipc.js），这里只把主进程的东西接进去
const searchIpc = createSearchIpc({
  locked: () => uiPrivacyLocked(),
  member: () => currentMember(),
  visibleAccounts: () => visibleAccounts(),
  findAcc: (id) => findAcc(id),
  isLite,
  dir: () => trIpc.trStore?.dir || '',
  flush: () => trIpc.trStore?.flush(),
  search: (opts) => trSearch.search(opts),
  names: () => chatNames(),
  opener: { open: (id, key) => searchOpener.open(id, key) },
  activate: async (id) => { notifier.showWindow(); await userActivate(id); },
  showing: (id) => page === 'account' && activeId === id,
  log: (line) => console.log(line),
  onReset: () => { if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send('search:reset'); },
});
function searchReset() { searchIpc.reset(); }
// 打开了一个对话（网页号、轻量号都会来）：记下名字，轻量号再记 jid
function learnChatName(id, info) {
  if (uiPrivacyLocked() || !info || !info.chatKey) return;
  const acc = findAcc(id);
  if (acc) chatNames().learn(acc.id, info, { lite: isLite(acc) });
}
// ---- 顶栏「常用资料」（shelf.js）：「文档/WAswitch 资料」里的文件列在顶栏下面，拖进聊天就能发 ----
// 界面只给文件名，路径由 shelf.js 在资料文件夹里查（不认软链、..、分隔符）。所有处理锁着都不做；只把文件交给系统拖动，放到哪里由用户定，不替用户发。
// 文件名不进日志、不进 pushState、不进诊断信息。开没开不存盘：重开软件是关着的。
// 只在网页号的账号页显示；锁了、退出登录、换了人、离开账号页就关上；网页号之间切换保持开着，切到轻量号时藏起来（切回网页号再显示）
let shelfOpen = false;
let shelfRows = 1; // 文件排成几行（1–3）：界面列完文件、窗口变宽变窄时告诉主进程（shelf:rows）
let shelfInst = null;
function shelfOffered() {
  if (page !== 'account' || uiPrivacyLocked()) return false;
  const acc = findAcc(activeId);
  return !!acc && !isLite(acc);
}
function shelfShown() { return shelfOpen && shelfOffered(); }
// 离开账号页、锁上：关掉（refresh() 每次先看一遍）
function shelfSync() { if (shelfOpen && (page !== 'account' || uiPrivacyLocked())) shelfOpen = false; }
// 退出登录、换了人、锁上：关掉；别处没跟着 refresh 的，下一轮补上页面位置
function shelfClose() {
  if (!shelfOpen) return;
  shelfOpen = false;
  setImmediate(() => { if (winAlive() && shellView) refresh(); });
}
function shelf() {
  if (!shelfInst) {
    shelfInst = createShelf({
      dir: shelfFolderPath(app.getPath('documents')),
      getFileIcon: (file) => app.getFileIcon(file, { size: 'normal' }),
      fallbackIcon: nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 32, height: 32 }),
      startDrag: (item) => shellView.webContents.startDrag(item),
      showItemInFolder: (p) => shell.showItemInFolder(p),
      openPath: (p) => shell.openPath(p),
      guards: {
        locked: () => uiPrivacyLocked(),
        page: () => page,
        shelfOpen: () => shelfShown(),
        isShellSender: (sender) => !!shellView && !shellView.webContents.isDestroyed() && sender === shellView.webContents,
      },
    });
  }
  return shelfInst;
}
const UNREPLIED_SCAN_MS = 60 * 1000;
let unrepliedSig = '';
let unrepliedScanning = false;
// 每分钟读一遍每个号：网页号只读左侧对话列表（隔离环境），轻量号读本机聊天缓存。锁着、出错、没登录的号跳过。
// 每一步都有超时：主进程卡过以后页面可能停在空地址上，在里面跑脚本永远等不到回音（见 docs/testing-pitfalls.md），不能让以后的读取都卡住
const UNREPLIED_STEP_MS = 5000;
// 每个号读到了什么，变了才往日志写一行：只有计数和 WhatsApp 的图标名，没有名字、号码和聊天内容
const unrepliedLogged = new Map();
function logUnreplied(id, line) {
  if (unrepliedLogged.get(id) === line) return;
  unrepliedLogged.set(id, line);
  console.log(`待回复 ${id}: ${line}`);
}
async function scanUnreplied() {
  if (unrepliedScanning || locked || loginLocked()) return;
  unrepliedScanning = true;
  const store = unrepliedStore();
  try {
    for (const acc of visibleAccounts()) {
      if (locked) break;
      if (problems.has(acc.id)) { logUnreplied(acc.id, '跳过 problem'); continue; }
      if (loginStates.get(acc.id) !== 'logged_in') { logUnreplied(acc.id, `跳过 login=${loginStates.get(acc.id) || 'none'}`); continue; }
      if (isLite(acc)) {
        if (!liteHost || liteStates.get(acc.id)?.status !== 'open') { logUnreplied(acc.id, '跳过 lite 没连上'); continue; }
        const list = await withTimeout(liteHost.chatList(acc.id), UNREPLIED_STEP_MS, null);
        if (!Array.isArray(list)) { logUnreplied(acc.id, 'lite 读取失败'); continue; }
        if (findAcc(acc.id)) store.ingestLite(acc.id, list);
        logUnreplied(acc.id, `lite 对话 ${list.length} 客户最后说话 ${list.filter((c) => c && !c.group && c.me === false && c.wait > 0).length}`);
        continue;
      }
      const view = views.get(acc.id);
      if (!view || pendingLoad.has(acc.id) || view.webContents.isDestroyed()) { logUnreplied(acc.id, '跳过 没有页面'); continue; }
      const wc = view.webContents;
      if (!isWhatsAppUrl(wc.getURL())) { logUnreplied(acc.id, '跳过 不在 WhatsApp 页面'); continue; }
      const r = await withTimeout(waPage.readChatList(wc, { reply: true }), UNREPLIED_STEP_MS, null);
      if (!r || !r.ok) { logUnreplied(acc.id, `读列表失败 ${(r && r.reason) || 'timeout'}`); continue; }
      if (!findAcc(acc.id)) continue;
      const st = store.ingestWeb(acc.id, r.chats, { filtered: !!r.filtered, atTop: r.atTop === true });
      const icons = Array.isArray(r.icons) ? r.icons.filter((n) => typeof n === 'string' && /^[\w-]{1,40}$/.test(n)).join(',') : '';
      logUnreplied(acc.id, st.ok
        ? `行 ${st.rows} 群 ${st.groups} 私聊 ${st.solo} 有勾 ${st.out} 未读 ${st.unread} 认出时间 ${st.aged}${st.noTick ? ' 勾认不出' : ''} 顶上 ${r.atTop === true} 记下 ${store.byAcc.get(acc.id)?.size || 0} 图标 ${icons}`
        : `不用 ${r.filtered ? 'filtered' : 'bad'}`);
    }
  } catch (e) {
    console.warn('待回复读取失败', e && e.message);
  } finally {
    unrepliedScanning = false;
  }
  unrepliedPushIfChanged();
}
const currentMember = () => (team && team.enrolled() ? String(team.state.email || team.state.deviceId || '').trim().toLowerCase() : '');
const lastPeers = new Map();
const UR_TRUSTED_WHY = /^(?:lid:|msg:|drawer:)/;
const UR_ZONE_TTL_MS = 10 * 60 * 1000;
const urZoneMemo = new Map();
function urZoneKey(accId, key, e, t) {
  const digits = (e && e.digits) || (t && t.digits) || '';
  const jid = (e && e.jid) || (t && t.jid) || '';
  return `${accId}\n${key}\n${digits}\n${jid}`;
}
function urZoneCompute(row, customers) {
  const s = unrepliedStore();
  const e = s.get(row.accountId, row.key);
  const t = s.getTodo(row.accountId, row.key);
  const acc = findAcc(row.accountId);
  const mk = urZoneKey(row.accountId, row.key, e, t);
  const now = Date.now();
  const hit = urZoneMemo.get(mk);
  if (hit && now - hit.at < UR_ZONE_TTL_MS) return hit.zone;
  const zone = zoneForEntry(e, t, { lite: !!(acc && isLite(acc)), accId: row.accountId, key: row.key, name: row.name, customers });
  urZoneMemo.set(mk, { at: now, zone });
  if (urZoneMemo.size > 600) {
    for (const [k, v] of urZoneMemo) if (now - v.at >= UR_ZONE_TTL_MS) urZoneMemo.delete(k);
    while (urZoneMemo.size > 600) urZoneMemo.delete(urZoneMemo.keys().next().value);
  }
  return zone;
}
function urZoneMemoGet(row) {
  const s = unrepliedStore();
  const e = s.get(row.accountId, row.key);
  const t = s.getTodo(row.accountId, row.key);
  const hit = urZoneMemo.get(urZoneKey(row.accountId, row.key, e, t));
  return hit ? hit.zone : null;
}
function urZoneDropAccount(accId) {
  const prefix = `${String(accId || '')}\n`;
  for (const k of [...urZoneMemo.keys()]) if (k.startsWith(prefix)) urZoneMemo.delete(k);
}
function rememberPeer(accId, info) {
  if (!accId) return;
  if (!info) { lastPeers.delete(accId); return; }
  const chat = typeof info.chat === 'string' ? info.chat : '';
  const title = typeof info.title === 'string' ? info.title : '';
  const digits = typeof info.digits === 'string' ? info.digits : '';
  const why = typeof info.why === 'string' ? info.why : '';
  lastPeers.set(accId, { chat, title, digits, why });
  if (digits && UR_TRUSTED_WHY.test(why)) {
    const acc = findAcc(accId);
    const k = acc && isLite(acc) ? chat : todoKey(title);
    if (k && unrepliedStore().setDigits(accId, k, digits)) unrepliedPushIfChanged();
  }
}
function unrepliedPushIfChanged() {
  const rows = unrepliedList();
  const customers = customerStore ? customerStore.list().filter((c) => !parkedCustomer(c)) : [];
  const sig = JSON.stringify([
    rows.map((e) => {
      const zh = e.kind === 'reply' && e.last ? urTr.zhOf(e.accountId, e.last) : '';
      const z = urZoneCompute(e, customers);
      return [e.accountId, e.key, e.kind, e.what || '', e.last || '', e.manual ? 1 : 0, e.remindAt || 0, zh ? 1 : 0, z ? `${z.tz}:${z.approx ? 1 : 0}` : ''];
    }),
    unrepliedDone().map((e) => [e.accountId, e.key, e.doneAt]),
  ]);
  if (sig !== unrepliedSig) { unrepliedSig = sig; pushState(); }
  if (!uiPrivacyLocked()) {
    urTr.want(rows);
    urTr.kick();
  }
}
function unrepliedList() {
  return unrepliedStore().list(new Set(visibleAccounts().map((a) => a.id)), currentMember());
}
function unrepliedDone() {
  return unrepliedStore().doneList(new Set(visibleAccounts().map((a) => a.id)), currentMember());
}
// ---- 来财能做什么（ai/status）：todo = 待跟进（见 followup.js），reply = 工作台的「AI 回复」（见 reply-ai.js）----
// 问到了 30 分钟后再问，问不到（断网、超时）5 分钟后再问；换了团队登录马上重问。同一时间只问一次（怎么记见 cloud-caps.js）
let cloudCaps = { ...NO_CAPS };
let capsAsking = null;
const capsKey = () => { const c = translator && translator.cloud(); return c ? `${c.server}|${c.token}` : ''; };
const CAPS_TTL_MS = (!app.isPackaged && Number(process.env.WASWITCH_TEST_CAPS_MS)) || CAPS_MS;
const capsFresh = (key) => cloudCaps.key === key && Date.now() - cloudCaps.at < CAPS_TTL_MS;
function askCaps(key) {
  if (capsAsking) return capsAsking;
  capsAsking = (async () => {
    let r = null;
    try { r = await translator.cloudStatus(); } catch { r = null; }
    const was = capsSig(cloudCaps, key);
    const crmWas = crmReady();
    // reply：服务器开通了、认识这个用途，就有「AI 回复」页；over：这个月额度用完了，页还在，只是不能再写（已有的几版照样能放进输入框）
    cloudCaps = capsAfterPoll(cloudCaps, key, r);
    const curKey = capsKey();
    const replyReady = !locked && !loginLocked() && !!curKey && cloudCaps.key === curKey && cloudCaps.reply;
    const nextTab = nextPanelTabOnCaps({ panelTab, userPickedTab, replyReady });
    const tabChanged = nextTab !== panelTab;
    if (tabChanged) { panelTab = nextTab; pushState(); }
    if (capsSig(cloudCaps, key) !== was) trIpc.pushFloat();
    if (crmReady() !== crmWas) crmIpc?.push(); // 客户卡：开关变了马上推（customer-ipc 的 kick 接着去查）
  })().finally(() => { capsAsking = null; });
  return capsAsking;
}
async function cloudCapsNow() {
  if (locked || loginLocked() || !translator) return null;
  const key = capsKey();
  if (!key) return null;
  if (!capsFresh(key)) await askCaps(key);
  return cloudCaps.key === key ? cloudCaps : null;
}
async function todoSupported() {
  const c = await cloudCapsNow();
  return !!(c && c.todo);
}
// 工作台要画按钮时问（不等）：记着的过期了就在后台问一次，问到的和记着的不一样再推一次工作台
function aiReplyReady() {
  if (locked || loginLocked() || !translator) return false;
  const key = capsKey();
  if (!key) return false;
  if (!capsFresh(key)) askCaps(key);
  return cloudCaps.key === key && cloudCaps.reply;
}
// 客户资料卡（crm/customer-ipc.js）：登录了团队、来财说有客户接口（customers: true）才查。和 aiReplyReady 一样不等
function crmReady() {
  if (locked || loginLocked() || !translator || !team || !team.enrolled()) return false;
  const key = capsKey();
  if (!key) return false;
  if (!capsFresh(key)) askCaps(key);
  return capsCustomers(cloudCaps, key);
}
// 「AI 回复」这个月额度用完了（跟着 aiReplyReady 一起问到的，不另外问）
function aiReplyOver() {
  return !!(aiReplyReady() && cloudCaps.over);
}
// 「AI 回复」开着但用不了：来财说的原因（ai/status 的 reply_note），空字符串就是没事
function aiReplyNote() {
  return aiReplyReady() && typeof cloudCaps.note === 'string' ? cloudCaps.note : '';
}
function aiReplyModels() {
  return aiReplyReady() && Array.isArray(cloudCaps.replyModels) ? cloudCaps.replyModels.map((m) => ({ ...m })) : [];
}
function aiReplyDefaultModel() {
  return aiReplyReady() && typeof cloudCaps.replyDefaultModel === 'string' ? cloudCaps.replyDefaultModel : '';
}
// AI 回复的思考等级：{ level（公司的）, levels（当前模型能用的）, byModel（菜单里每个模型能用的） }；来财没给（老服务端）是 null
function aiReplyThinking() {
  if (!aiReplyReady() || !cloudCaps.thinking) return null;
  return {
    level: cloudCaps.thinking,
    levels: Array.isArray(cloudCaps.thinkingLevels) ? cloudCaps.thinkingLevels.slice() : [],
    byModel: cloudCaps.thinkingByModel && typeof cloudCaps.thinkingByModel === 'object'
      ? Object.fromEntries(Object.entries(cloudCaps.thinkingByModel).map(([k, v]) => [k, v.slice()])) : {},
  };
}
// 写回复时服务器说额度用完了：先记下（AI 回复页马上变黄），再问一次服务器；管理员补了额度，问到的 over 是 false 就恢复
function aiReplyQuota() {
  const key = capsKey();
  if (!key || cloudCaps.key !== key) return;
  const next = capsOnQuota(cloudCaps, key);
  if (next !== cloudCaps) { cloudCaps = next; trIpc.pushFloat(); }
  askCaps(key);
}
// 排在翻译后面：用户点的翻译、收到消息的自动翻译（正在翻的和排着的）都没有时才问。后台补翻不算，不然可能一直等
const trIdle = () => {
  if (!translator || translator.busy) return false;
  const fc = trIpc.floatCore;
  return !fc || (fc.active - fc.slowRun.size <= 0 && !fc.queue.some((q) => !q.slow));
};
const followup = new Followup({
  analyzed: (id, key) => unrepliedStore().analyzed(id, key, currentMember()),
  supported: todoSupported,
  idle: trIdle,
  send: (messages) => translator.todo(messages),
  onResult: (id, key, info, result, meta) => {
    if (!findAcc(id)) return;
    unrepliedStore().setTodo(id, key, info, result, meta, currentMember());
    unrepliedPushIfChanged();
  },
});
const urTr = new UnrepliedTr({
  locked: uiPrivacyLocked,
  visible: () => page === 'unreplied' && !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
  idle: trIdle,
  cloud: () => !!(translator && translator.cloud()),
  translate: (text) => trIpc.bgTranslateZh(text),
  cancel: () => trIpc.cancelBgZh(),
  onChange: () => unrepliedPushIfChanged(),
});
// 翻译读到了当前打开的对话（translate-ipc.js 的 floatTick）：jid = 轻量号正在看的对话，网页号是 null。只看私聊（见 followup.js 的 chatOf）
function followupSeen(accId, jid, r) {
  if (locked || !findAcc(accId)) return;
  const c = chatOf(r, jid, todoKey);
  if (c) followup.observe(accId, c.key, c.info, r.msgs);
  crmIpc?.onChat(accId, jid, r);
}
async function readChatForExtract(accId, max = 40) {
  if (locked || page !== 'account' || accId !== activeId) return null;
  const acc = findAcc(accId);
  if (!acc || problems.has(acc.id)) return null;
  if (isLite(acc)) {
    const jid = liteOpen.get(acc.id) || '';
    if (!jid) return null;
    const isGroup = jid.endsWith('@g.us') || jid.endsWith('@broadcast');
    const r = fromLite(liteViews.get(acc.id) || null, jid);
    if (!r || !r.ok) return null;
    return { ...r, chat: jid, group: isGroup };
  }
  const view = views.get(acc.id);
  if (!view || pendingLoad.has(acc.id)) return null;
  const wc = view.webContents;
  if (wc.isDestroyed() || wc.isLoading() || !isWhatsAppUrl(wc.getURL())) return null;
  return withTimeout(waPage.readOpenChat(wc, { max: Math.min(max || 40, waPage.MAX_MSGS_LIMIT) }), 5000, null);
}
// 点了「待回复」里的一个对话：切到那个号并打开这个对话（做法见 unreplied.js 的 createUnrepliedOpener；网页号首屏秒切见 quick-open.js）
const unrepliedWebContents = (id) => {
  const view = views.get(id);
  return view && !view.webContents.isDestroyed() && !pendingLoad.has(id) && !problems.has(id) ? view.webContents : null;
};
const unrepliedQuickOpen = process.env.WASWITCH_NO_QUICK_OPEN === '1'
  ? null
  : createQuickOpen({
    scan: (wc, key) => waPage.findQuickRow(wc, { key }),
    readChatPeer: (wc) => waPage.readChatPeer(wc),
    viewBounds: (id) => (!win || win.isDestroyed() ? null : (views.get(id)?.getBounds() || null)),
    activeId: () => activeId,
    viewShown: (id) => {
      const wc = unrepliedWebContents(id);
      return !!wc && !wc.isDestroyed() && isWhatsAppUrl(wc.getURL())
        && viewShown(id) && loginStates.get(id) === 'logged_in' && !pendingLoad.has(id)
        && !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    },
    locked: () => uiPrivacyLocked(),
    webContents: (id) => {
      const wc = unrepliedWebContents(id);
      return wc && !wc.isDestroyed() && isWhatsAppUrl(wc.getURL()) ? wc : null;
    },
    now: Date.now,
    log: (id, code) => logUnreplied(id, code),
  });
const unrepliedOpener = createUnrepliedOpener({
  store: () => unrepliedStore(),
  findAcc: (id) => findAcc(id),
  isLite,
  locked: () => uiPrivacyLocked(),
  activeId: () => activeId,
  member: () => currentMember(),
  webContents: unrepliedWebContents,
  // 读页面都带超时：卡住的页面不能让这一行一直转着
  waPage: {
    readChatPeer: (wc) => withTimeout(waPage.readChatPeer(wc), UNREPLIED_STEP_MS, null),
    lookupPeerPhone: (wc, q) => withTimeout(waPage.lookupPeerPhone(wc, q), UNREPLIED_STEP_MS, { digits: '' }),
    composeState: (wc, probe) => withTimeout(waPage.composeState(wc, probe), UNREPLIED_STEP_MS, null),
  },
  activate: async (id) => { notifier.showWindow(); await userActivate(id); },
  restoreUnreplied: () => { if (!uiPrivacyLocked() && page === 'account') showPage('unreplied'); },
  liteOpen: (id, jid) => { liteOpen.set(id, jid); syncLiteWatch(); pushState(); },
  openNumber: (id, digits) => chatOpener.openForUser({ accountId: id, phone: digits, force: true }),
  quickOpen: unrepliedQuickOpen,
  onDigits: () => unrepliedPushIfChanged(),
});
// 「搜索」结果里点一个对话：第二个开法，和「待回复」同一套守卫（用户亲手点的）。名字、jid 在主进程按上次搜到的 hash 查，界面只给号和 hash。
// 网页号的名字不是号码时不去页面里查号码；输入框有字（not_empty）、开不了时只切到那个号，不刷新页面（见 search:open）
const searchOpener = createUnrepliedOpener({
  store: () => ({ entry: (id, key) => searchIpc.entry(id, key) }),
  findAcc: (id) => findAcc(id),
  isLite,
  locked: () => uiPrivacyLocked(),
  activeId: () => activeId,
  member: () => currentMember(),
  webContents: unrepliedWebContents,
  waPage: {
    readChatPeer: (wc) => withTimeout(waPage.readChatPeer(wc), UNREPLIED_STEP_MS, null),
    lookupPeerPhone: async () => ({ digits: '' }),
    composeState: (wc, probe) => withTimeout(waPage.composeState(wc, probe), UNREPLIED_STEP_MS, null),
  },
  activate: async (id) => { notifier.showWindow(); await userActivate(id); },
  liteOpen: (id, jid) => { liteOpen.set(id, jid); syncLiteWatch(); pushState(); },
  openNumber: (id, digits) => chatOpener.openForUser({ accountId: id, phone: digits, force: true }),
  quickOpen: unrepliedQuickOpen,
});
const canResolveManual = (acc) => !uiPrivacyLocked()
  && !!acc
  && page === 'account'
  && acc.id === activeId
  && !problems.has(acc.id)
  && loginStates.get(acc.id) === 'logged_in';
async function resolveActiveChatForManual(acc) {
  if (!canResolveManual(acc)) return null;
  const customers = customerStore ? customerStore.list().filter((c) => !parkedCustomer(c)) : [];
  if (isLite(acc)) {
    if (!liteHost || liteStates.get(acc.id)?.status !== 'open') return null;
    const jid = liteOpen.get(acc.id) || '';
    if (!jid) return null;
    const view = liteViews.get(acc.id);
    const title = view && view.jid === jid && view.title ? String(view.title).trim() : '';
    const name = title || jid;
    const prev = lastPeers.get(acc.id);
    const lookedUp = prev && prev.chat === jid ? (prev.digits || '') : '';
    const zone = peerZone({ chat: jid, title: name, lookedUp, customerPhone: customerPhone(customers, acc.id, name) });
    const idInfo = fromChatId(jid);
    const digits = idInfo.group ? '' : (idInfo.digits || fromText(name) || lookedUp || '');
    return { key: jid, name, digits, jid, zone };
  }
  const view = views.get(acc.id);
  if (!view || pendingLoad.has(acc.id) || view.webContents.isDestroyed()) return null;
  const wc = view.webContents;
  if (!isWhatsAppUrl(wc.getURL())) return null;
  const fresh = await withTimeout(waPage.readChatPeer(wc), 600, null);
  const latestAcc = findAcc(acc.id);
  if (!canResolveManual(latestAcc) || views.get(acc.id) !== view || pendingLoad.has(acc.id) || wc.isDestroyed() || !isWhatsAppUrl(wc.getURL())) return null;
  if (!fresh || !fresh.title || !String(fresh.title).trim()) return null;
  const title = String(fresh.title).trim();
  const key = todoKey(title);
  if (!key) return null;
  const prev = lastPeers.get(acc.id);
  const samePrev = !!(prev && todoKey(prev.title) === key && (!fresh.chat || !prev.chat || fresh.chat === prev.chat));
  const chat = fresh.chat || (samePrev ? prev.chat : '') || '';
  const lookedUp = samePrev ? (prev.digits || '') : '';
  const zone = peerZone({ chat, title, lookedUp, customerPhone: customerPhone(customers, acc.id, title) });
  const idInfo = fromChatId(chat);
  const digits = idInfo.group ? '' : (idInfo.digits || fromText(title) || lookedUp || '');
  return { key, name: key, digits, jid: '', zone };
}
const manualFollowup = createManualFollowupController({
  store: () => unrepliedStore(),
  locked: () => uiPrivacyLocked(),
  findAcc: (id) => findAcc(id),
  canPruneAccounts: () => accountsFileOk,
  currentMember,
  resolveChat: resolveActiveChatForManual,
  flushNow: writeUnrepliedNow,
  onChanged: unrepliedPushIfChanged,
});

const regionName = (() => {
  let names = null;
  try { names = new Intl.DisplayNames(['zh-CN'], { type: 'region' }); } catch { /* 没有 ICU 时直接显示代码 */ }
  return (code) => (names && code ? names.of(code) : code || '');
})();

function proxyLabel(acc) {
  const p = proxy.parse(acc.proxy);
  if (!p) return '直连';
  if (p.error) return '代理设置有误';
  return `${acc.exitLabel || p.scheme} ${p.port}`;
}

// 侧栏是否只显示图标：设置里选了，或者窗口窄（窄窗口里用户点了展开就展开）
function sideCollapsed() {
  if (page === 'settings') return false;
  return settings.sidebarCollapsed || (narrowSide() && !narrowOpen.side);
}
function sideWidth() {
  return sideCollapsed() ? SIDE_COLLAPSED : SIDE_EXPANDED;
}
function toggleSide() {
  if (!narrowSide()) { setSetting('sidebarCollapsed', !settings.sidebarCollapsed); return; }
  const open = sideCollapsed();
  narrowOpen.side = open;
  if (open && settings.sidebarCollapsed) setSetting('sidebarCollapsed', false);
  else refresh();
}

// ---------- 聊天锁 ----------
// 电脑一段时间没有键盘鼠标操作，就把聊天区遮住（藏起账号页面，界面上显示锁屏卡片），右滑解锁，不设密码。
// 只锁账号页面：设置、编辑、总览页照常可以用，切回账号时仍是锁屏卡片。
// 只是防路过的人看到聊天内容：页面照常在后台运行，消息、未读数、通知都不受影响。不往 WhatsApp 页面注入任何东西。
let locked = false;
const LOCK_POLL_MS = 10 * 1000;
function setLocked(on) {
  on = !!on;
  if (locked === on) return;
  if (on && !accounts.length) return;
  if (on && page === 'account' && activeId) crmReadWeb(activeId);
  locked = on;
  if (on) {
    abortConfirm();
    closeContextMenu();
    haltAi();
    undoSlot.clear();
    clearDownloadToast();
    searchReset(); shelfClose();
    mcpModule?.closeSettings();
    if (typeof blindWatch !== 'undefined') blindWatch.pauseAll();
  }
  paymentNotify?.onLockChanged(on);
  crmIpc?.onLock(on);
  if (on && typeof avatars !== 'undefined') avatars?.clear();
  popup.refresh(); // 锁上后弹窗马上遮住客户名字和内容
  notifier.refresh(); // 锁屏态托盘不泄露未读绿点
  // 先把键盘焦点从账号页面挪走，锁住后打字不会进到聊天里
  if (on && shellView && !shellView.webContents.isDestroyed()) shellView.webContents.focus();
  layout();
  refresh();
  if (!on) {
    focusActive();
    // 解锁后正在看的轻量号聊天马上标已读（锁着时不标）
    const jid = liteOpen.get(activeId);
    if (jid && page === 'account' && isLite(findAcc(activeId)) && winAlive() && win.isFocused()) liteHost.read(activeId, jid);
  }
}
// 空闲时间：窗口在前台时用系统空闲时间（键盘和鼠标都算，包括在 WhatsApp 页面里滚动、点击）；
// 窗口不在前台、最小化或缩到托盘时，从失去焦点那一刻起算空闲（用户在别的软件里忙也算没看这里）
let unfocusedSince = 0;
let appReadyAt = Date.now(); // 启动时间（app ready 时再更新一次）
function idleSeconds() {
  const sys = powerMonitor.getSystemIdleTime();
  // 刚启动时不按系统空闲时间算（开机自启、电脑放了很久再打开软件，不会一打开就锁）
  const sysSinceReady = Math.min(sys, Math.floor((Date.now() - appReadyAt) / 1000));
  if (winShown() && win.isFocused()) { unfocusedSince = 0; return sysSinceReady; }
  if (!unfocusedSince) unfocusedSince = Date.now();
  return Math.max(sysSinceReady, (Date.now() - unfocusedSince) / 1000);
}
function checkIdleLock() {
  const mins = settings.lockMinutes;
  if (!mins || locked || !visibleAccounts().length) return;
  if (idleSeconds() >= mins * 60) setLocked(true);
}

// 所有账号视图大小相同，只显示当前账号。其他账号设为隐藏，
// Chromium 会把它们当作后台页面处理（降低优先级、节流、释放画面缓存），但消息照常接收。
// ---------- 右侧面板：客户名单（只存本机，不同步、不上传）；话术页 2026-12-04 去掉了，存着的话术留在本机（MCP 的 wa.replies 还能读，panel:export/import 的 replies 也留着） ----------
// 一打开软件就展开；未拿到 cloudCaps 前先平稳停在「翻译」不闪空白 AI 页，拿到 reply 权限且未手动切过页时自动切入「AI 回复」；
// 切账号、切联系人保持当前页签不回跳；用户点顶栏按钮或 Ctrl/Cmd+Shift+K 收起后，这次运行内保持收起
let panelOpen = true;
let panelTab = 'translate'; // customers | translate | ai；不记在设置里
let userPickedTab = false;
let replyStore = null;
let customerStore = null;
let modeStore = null; // 翻译模式
let translator = null;
let avatars = null; // 客户头像（见 crm/avatar.js）：员工点开客户的单聊时存到来财
let imageReader = null; // 识图（见 image-read.js）：客户发来的图片交给来财看一次
// 窗口窄时工作台默认收起，用户点开才显示
const panelWanted = () => panelOpen && (!narrowPanel() || narrowOpen.panel);
const panelShown = () => panelWanted() && page === 'account' && !locked && !upgradeLocked() && visibleAccounts().length > 0;
function togglePanel(on = !panelWanted()) {
  const was = panelWanted();
  panelOpen = !!on;
  if (narrowPanel()) narrowOpen.panel = panelOpen;
  refresh();
  // 收起右侧工作台：把键盘焦点还给当前账号页面，直接能打字、粘贴
  if (was && !panelWanted() && page === 'account' && !locked) focusActive();
}
// 停着的号（团队收回等）名下的客户也不显示、不提醒，数据保留
const parkedCustomer = (c) => !!c.accountId && accounts.some((a) => a.id === c.accountId && isParked(a));
function panelData() {
  const names = new Map(visibleAccounts().map((a) => [a.id, a.name]));
  return {
    customers: customerStore.list().filter((c) => !parkedCustomer(c)).map((c) => ({
      id: c.id, accountId: c.accountId, accountName: names.get(c.accountId) || '', name: c.name, phone: c.phone,
      note: c.note, tags: c.tags, followUpAt: c.followUpAt, updatedAt: c.updatedAt, lang: c.lang,
    })),
  };
}
// MCP 修改客户资料（wa.saveCustomer）和撤销用的接口，见 customer-mcp.js
Object.assign(mcpHooks, guardMcp(customerHooks({
  store: () => customerStore,
  findAcc: (id) => findAcc(id),
  parked: parkedCustomer,
})));

// 跟进提醒：每分钟看一次，到时间的弹通知，只写名字（通知会显示在锁屏上，不写电话和备注）
// 一次最多弹 3 条，其余合成一条“还有 N 条跟进提醒”
function checkFollowUps() {
  if (!customerStore) return;
  const now = Date.now();
  const due = customerStore.list().filter((c) => c.followUpAt && !c.reminded && c.followUpAt <= now && !parkedCustomer(c));
  if (!due.length) return;
  for (const c of due) customerStore.patch(c.id, { reminded: true }, { save: false });
  // 写不进去也照常提醒：内存里已经标了已提醒，这次运行不会重复弹。定时器里抛错会让软件退出
  try { customerStore.save(); } catch (e) { console.warn(`跟进提醒保存失败：${e.code || e.message}`); }
  for (const c of due.slice(0, 3)) {
    const accId = c.accountId;
    notifier.notifyApp('跟进提醒', c.name || '一位客户', () => {
      notifier.showWindow();
      if (findAcc(accId)) userActivate(accId); // 只切换账号，不自动打开面板
    }, { sensitive: true, accId });
  }
  if (due.length > 3) notifier.notifyApp('跟进提醒', `还有 ${due.length - 3} 条跟进提醒`, () => notifier.showWindow());
}

// 后台降级：所有非当前可见网页号开启后台节流（省内存省电），当前可见网页号恢复前台不节流。
// 离开账号页时保持页面尺寸不变，切回时不重排；后台收消息推送和未读红点不受影响。
const throttled = new WeakMap(); // 账号页面 -> 现在是否允许后台节流（页面重建后重新设）
// AI 正在用的页面和看得见的一样，不节流
const syncThrottling = (list) => memory.syncBackgroundThrottling(list, { isVisible: (id) => viewVisible(id) || aiPages.awake(views.get(id)?.webContents), throttled });
const viewVisible = (id) => winShown() && viewShown(id);
let lastViewBounds = null;
let laidFor = ''; // 上次排版时显示着的网页号
// 卡片里顶栏下面、工作台左边那块（#body 减去 #panel），四边再各收 VIEW_INSET
function accountBounds(width, height) {
  const side = sideWidth();
  const top = TOPBAR + (aiRequest ? AIBAR : 0) + (shelfShown() ? shelfHeight(shelfRows) : 0);
  return {
    x: side + VIEW_INSET,
    y: GAP + top + VIEW_INSET,
    width: Math.max(0, width - side - GAP - (panelShown() ? PANEL_W : 0) - VIEW_INSET * 2),
    height: Math.max(0, height - GAP * 2 - top - VIEW_INSET * 2),
  };
}
// 正看着的页面要挪地方时谁先动。软件界面和 WhatsApp 页面是两个进程，做不到同一帧变，只能让多出来的那一两帧看着像没事：
//   先画界面再挪页面：收侧栏、关常用资料（不然页面压在还没收起的侧栏、资料条上）；开工作台、开常用资料（界面在页面底下画好，页面一让开就是完整的）
//   先挪页面再画界面：展开侧栏（页面先让开）；关工作台（页面直接盖住它，不露一块空的）
function shellFirst() {
  if (!winAlive() || !shellView || page !== 'account' || !lastViewBounds || !viewVisible(activeId) || laidFor !== activeId) return false;
  const [w, h] = win.getContentSize();
  const sb = shellView.getBounds();
  if (sb.width !== w || sb.height !== h) return false; // 窗口自己变了大小：马上排
  const [a, b] = [lastViewBounds, accountBounds(w, h)];
  if (a.x !== b.x) return b.x < a.x;
  return a.y !== b.y || b.width < a.width;
}
// 等界面画完两帧再挪；120ms 没画完（卡住）也挪。已经在等的就不重新等，免得一直刷新时老挪不动
let paintWait = null; // 这一轮的计时器；上一轮晚到的回调对不上，不会让这一轮提前挪
function layoutAfterPaint() {
  if (paintWait) return;
  const go = () => {
    if (paintWait !== timer) return;
    clearTimeout(timer);
    paintWait = null;
    if (!quitting) layout();
  };
  const timer = setTimeout(go, 120);
  paintWait = timer;
  shellView.webContents.executeJavaScript('shellPainted()').then(go, go);
}
function layout() {
  if (!winAlive() || !shellView) return;
  const { width, height } = win.getContentBounds();
  shellView.setBounds({ x: 0, y: 0, width, height });
  const onAccount = page === 'account';
  // 不在账号页（设置、内存页等）时账号页面都藏着，保持原来的尺寸，回来时 WhatsApp 不用重新排版
  const bounds = onAccount || !lastViewBounds ? accountBounds(width, height) : lastViewBounds;
  if (onAccount) lastViewBounds = bounds;
  laidFor = onAccount && viewVisible(activeId) ? activeId : '';
  const winHidden = !winShown();
  for (const [id, view] of views) {
    const current = onAccount && id === activeId;
    view.setBounds(bounds);
    view.setVisible(viewShown(id));
    memoryManager.markBackground(id, !current || winHidden);
  }
  syncThrottling(views);
  trIpc.layoutFloat();
  selTr.sync();
  syncLiteWatch();
  syncWaSound();
}

// 新消息只响一种提示音：没看着的网页号页面静音，只响 WAswitch 弹窗的（见 wa-sound.js）
function syncWaSound() {
  for (const [id, view] of views) {
    const acc = findAcc(id);
    if (!acc) continue;
    waSound.apply(view.webContents, waSound.wantMute({
      looking: notifier.looking(id === activeId && page === 'account'),
      sound: settings.popupSound,
      dnd: settings.popupDnd && !dnd.dndExpired(settings),
      muted: isMuted(acc),
      calls: callsOn(acc),
    }));
  }
}

// ---------- 连接记录（延迟和掉线） ----------
// 不额外发网络请求，只记已经看到的事：页面/代理连不上和恢复、掉线要扫码和重新登录、页面崩溃、
// 30 分钟一次的出口巡检（用它的往返时间当延迟）。detail 只放错误类型，不放代理地址和账号密码。
let netLog = null;
const netLastSeen = new Map(); // id -> { problem, login, downAt }
const lastLatency = new Map(); // id -> { ms, at }
function netEvent(id, kind, extra = {}) {
  if (!netLog) return;
  netLog.add({ id: String(id), kind, ...extra });
}
// 每次推状态前对比一下，状态变了就记一条（所有出问题的路径都会走到 pushState）
function trackNet() {
  if (!netLog) return;
  for (const acc of visibleAccounts()) {
    const prev = netLastSeen.get(acc.id) || { problem: '', login: '', downAt: 0 };
    const p = problems.get(acc.id);
    const rawProblem = p ? String(p.kind || 'unknown').slice(0, 20) : '';
    // 页面反复崩溃暂停刷新属于渲染进程故障，已由 crash_stop 单独记录，不混入网络掉线（down）统计
    const downDetail = (typeof netDown !== 'undefined' && netDown.has(acc.id))
      ? netDownDetail(acc, { online: typeof electronNet === 'undefined' || electronNet.isOnline() })
      : '';
    const problem = rawProblem === 'crash' ? '' : (rawProblem || downDetail);
    const login = loginStates.get(acc.id) || '';
    const next = { ...prev, problem, login };
    if (problem && problem !== prev.problem) {
      netEvent(acc.id, 'down', { detail: problem });
      console.warn(`账号 ${acc.id} 出现问题 ${problemCode(problem) || '-'}（${problem}）`);
      if (!prev.problem) next.downAt = Date.now();
    } else if (!problem && prev.problem) {
      netEvent(acc.id, 'up', { ms: prev.downAt ? Date.now() - prev.downAt : undefined, detail: prev.problem });
      next.downAt = 0;
    }
    if (login === 'needs_qr' && prev.login === 'logged_in') netEvent(acc.id, 'qr');
    if (login === 'logged_in' && prev.login === 'needs_qr') netEvent(acc.id, 'login');
    netLastSeen.set(acc.id, next);
  }
}

// ---------- 断线提醒 ----------
// 登录过的号断线满 2 分钟：弹一次通知，托盘和托盘菜单标出来（规则在 offline-watch.js）。
// 状态变化时（pushState）和每 15 秒各看一次；两次之间隔了很久说明电脑睡过，断线时间从现在重新算。
const offlineWatch = new OfflineWatch();
// 网页号线路中途断线集合：独立于 problems，只喂给 offlineIds / teamStatusOf / trackNet，不触发整页重载或停读聊天
const netDown = new Set();
const netWatch = createNetWatch({
  netDown,
  getAccountSnapshot: (id) => {
    const acc = findAcc(id);
    if (!acc) return { exists: false, parked: false, loggedIn: false, hasProblem: false, hasProxy: false, proxyKey: '' };
    return {
      exists: true,
      parked: isParked(acc),
      loggedIn: loginStates.get(id) === 'logged_in',
      hasProblem: problems.has(id),
      hasProxy: !!acc.proxy,
      proxyKey: acc.proxy ? `${acc.proxy}\0${acc.proxyPassword || ''}` : '',
    };
  },
  verifyProxy: (id) => {
    const acc = findAcc(id);
    if (!acc || !acc.proxy) return Promise.resolve({ ok: true });
    return proxy.test(acc.proxy, proxy.decryptPassword(acc.proxyPassword));
  },
  onChange: (id, down) => { if (down && typeof blindWatch !== 'undefined') blindWatch.pause(id); if (!quitting) pushState(); },
});
const blindWatch = createBlindWatch({
  getAccountSnapshot: (id) => {
    const acc = findAcc(id);
    if (!acc) return { exists: false };
    const view = views.get(id);
    const wc = view && !view.webContents.isDestroyed() ? view.webContents : null;
    return {
      exists: true,
      lite: isLite(acc),
      parked: isParked(acc),
      hasProblem: problems.has(id),
      netDown: netDown.has(id),
      online: typeof electronNet === 'undefined' || electronNet.isOnline(),
      locked: uiPrivacyLocked(),
      isLoading: !!(pendingLoad.has(id) || (wc && wc.isLoading())),
      loggedIn: loginStates.get(id) === 'logged_in',
      needsQr: loginStates.get(id) === 'needs_qr',
      unread: notifier.unread.get(id) || 0,
    };
  },
  onBlindEvent: (id) => {
    const acc = findAcc(id);
    if (acc) team?.recordEvent(acc, 'blind');
    pageLogs('page_blind', acc);
  },
  onChange: () => { if (!quitting) pushState(); },
});
const OFFLINE_TICK_MS = 15 * 1000;
let offlineLastTick = 0;
function offlineIds() {
  const ids = new Set();
  for (const acc of visibleAccounts()) {
    if (!acc.loggedIn || bootQueued.has(acc.id)) continue; // 还没登录过的新号或仍在开机排队中，不计断线
    const down = isLite(acc)
      ? LITE_OFFLINE.has(liteStates.get(acc.id)?.status || 'connecting')
      : loginStates.get(acc.id) !== 'needs_qr' && (WEB_OFFLINE.has(problems.get(acc.id)?.kind) || netDown.has(acc.id));
    if (down) ids.add(acc.id);
  }
  return ids;
}
// 网页号：同一个客户又发一条时标题里的未读对话数不变，每 10 秒看一眼有未读的号的对话列表（只读），
// 某个客户的未读条数变多了就弹（合并到这个客户的卡片上）。没有未读的号、静音的号、正在看的号不看
const RECHECK_MS = 10 * 1000;
function recheckUnread() {
  if (uiPrivacyLocked()) return; // 勿扰时也看：不弹，只记下这期间来过的，关掉勿扰后不把它们当新消息弹
  for (const acc of visibleAccounts()) {
    if (isLite(acc) || !(notifier.unread.get(acc.id) > 0) || problems.has(acc.id)) continue;
    notifier.recheck(acc, { isActive: acc.id === activeId && page === 'account' });
  }
}
function checkOffline() {
  const now = Date.now();
  if (offlineLastTick && now - offlineLastTick > OFFLINE_TICK_MS * 4) offlineWatch.restart();
  offlineLastTick = now;
  const { due, changed } = offlineWatch.update(offlineIds());
  // 正开着窗口看着这个号：问题页就在眼前，不用再弹
  const looking = (id) => !!win && !(typeof win.isDestroyed === 'function' && win.isDestroyed()) && id === activeId && page === 'account' && win.isVisible() && win.isFocused();
  const pop = due.map(findAcc).filter((acc) => acc && !looking(acc.id));
  for (const acc of pop) console.warn(`账号 ${acc.id} 断线满 2 分钟，已提醒`);
  if (pop.length) {
    const { title, body } = formatOfflineNotice(pop.map((a) => a.name), { online: electronNet.isOnline(), fallback: offlineMessage });
    notifier.notifyApp(title, body, () => { notifier.showWindow(); userActivate(pop[0].id); }, pop.length === 1 ? { accId: pop[0].id } : {});
  }
  if (changed) notifier.refresh();
}

function pushState() {
  // 锁没锁变了（比如 7 天宽限刚到）：马上停号或启动，不等定时器
  if (team && loginLocked() !== loginWasLocked) setImmediate(checkLoginLock);
  if (loginLocked()) page = 'login';
  else if (page === 'login' && !loginPageWanted()) page = visibleAccounts().length ? 'account' : 'welcome';
  team?.noteChange();
  crmReconcile();
  syncWaSound(); // 号或分组的「不弹通知」变了
  trackNet();
  checkOffline();
  if (!shellView || shellView.webContents.isDestroyed()) return;
  shellView.webContents.send('state', {
    platform: process.platform,
    dataNote: datadir.fallbackText(dataStart),
    page,
    activeId,
    editorId,
    editorNonce,
    editorColor,
    aiRequest: aiRequestForShell(),
    aiDoing: locked ? '' : aiDoing,
    update: updater ? updater.snapshot() : null,
    mcp: mcpModule ? mcpModule.view() : null,
    collapsed: sideCollapsed(),
    team: team ? team.snapshot() : null,
    loginLocked: loginLocked(),
    locked,
    panelOpen: panelShown(),
    panelTab,
    shelfOpen: shelfShown(), // 只有开没开；文件名由界面自己 shelf:list 取，不放进状态
    lockChoices: memory.LOCK_CHOICES,
    popupChoices: memory.POPUP_SECONDS,
    // 分组：每组带上未读总数，折叠后组头上也能看到
    groups: groups.map((g) => ({
      id: g.id,
      name: g.name,
      collapsed: g.collapsed,
      muted: g.muted,
      count: visibleAccounts().filter((a) => a.groupId === g.id).length,
      unread: visibleAccounts().filter((a) => a.groupId === g.id).reduce((n, a) => n + (notifier.unread.get(a.id) || 0), 0),
    })),
    editGroupId,
    accounts: displayOrder().map((acc) => {
      const problem = problems.get(acc.id);
      return {
        id: acc.id,
        name: acc.name,
        note: acc.note,
        phone: acc.phone,
        color: acc.color,
        emoji: acc.emoji,
        muted: acc.muted,
        groupId: groupOf(acc) ? acc.groupId : '',
        groupMuted: !!groupOf(acc)?.muted,
        ai: !locked && aiLit.includes(acc.id),
        zoom: acc.zoom || DEFAULT_ZOOM,
        unread: notifier.unread.get(acc.id) || 0,
        memMB: memoryManager.usageMB.get(acc.id) || 0,
        lastRecycle: memoryManager.recycleInfo.get(acc.id) || null, // 上次自动/手动刷新回收：{ at, mb }
        proxyLabel: proxyLabel(acc),
        exitIp: exitIps.get(acc.id) || (acc.lastExit ? acc.lastExit.ip : ''),
        exitAt: acc.lastExit ? acc.lastExit.at : 0,
        exitChange: exitChanges.get(acc.id) || null,
        primaryClash: primaryClash.get(acc.id) || '',
        latency: lastLatency.get(acc.id) || null,
        problem: problem ? problem.text : '',
        problemTitle: problem ? problem.title : '',
        problemShort: problem ? problem.short : '',
        problemDetail: problem ? problem.detail || '' : '',
        problemKind: problem ? problem.kind || '' : '',
        problemCode: problem ? problemCode(problem.kind) : '',
        direct: !acc.proxy,
        allowCalls: !!acc.allowCalls,
        // 从没登录成功过的号停在二维码页是正常的第一步，不算故障
        everLoggedIn: !!acc.loggedIn,
        retrying: !!(problem && problem.retrying),
        connecting: !!(problem && problem.connecting),
        needsQr: loginStates.get(acc.id) === 'needs_qr',
        blind: typeof blindWatch !== 'undefined' && blindWatch.isBlind(acc.id),
        mode: acc.mode,
        primary: acc.primary,
        liteStatus: isLite(acc) ? (liteStates.get(acc.id)?.status || 'connecting') : '',
        team: !!acc.teamId,
        teamNote: acc.teamNote || '',
      };
    }),
    // 待回复：锁着时只给个数，不给名字；登录锁或强制更新锁期间不外泄（兼容独立沙箱调用 pushState）
    unreplied: (() => {
      const lgnLocked = loginLocked();
      const upgLocked = typeof upgradeLocked === 'function' ? upgradeLocked() : !!(team && team.upgradeRequired && team.enrolled() && !lgnLocked);
      const priv = typeof uiPrivacyLocked === 'function' ? uiPrivacyLocked() : !!(locked || lgnLocked || upgLocked);
      const raw = unrepliedList();
      const list = priv ? [] : raw.map((e) => {
        const zh = e.kind === 'reply' && e.last && typeof urTr !== 'undefined' && urTr ? urTr.zhOf(e.accountId, e.last) : '';
        const zone = typeof urZoneMemoGet === 'function' ? urZoneMemoGet(e) : null;
        return {
          ...e,
          ...(zh ? { zh } : {}),
          ...(zone ? { zone } : {}),
        };
      });
      return {
        count: priv ? (locked && !lgnLocked && !upgLocked ? raw.length : 0) : raw.length,
        list,
        done: priv ? [] : unrepliedDone(),
      };
    })(),
    openHistory: page === 'opennum' && !locked ? recentOpens() : [], // 开聊页下面的开聊历史，只在这一页上算
    lite: liteStateForShell(),
    totalMB: memoryManager.totalMB(),
    settings,
    restartNeeded: settings.lowMemoryMode !== startupLowMemory,
    recycleChoices: memory.RECYCLE_CHOICES,
    capChoices: memory.CAP_CHOICES,
    capAdvice: memoryManager.capAdvice,
    canLoginItem,
    about: {
      version: app.getVersion(),
      updated: builtDateTaipei(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      dataDir: app.getPath('userData'),
    },
  });
}

// 这一版打包的日期（台北时间）。release.yml 打包前写 src/build-info.json；从源码运行、本地打包没有，关于页就不显示这一行。
function builtDateTaipei() {
  let t;
  try { t = Date.parse(JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8')).builtAt); } catch { return null; }
  if (!Number.isFinite(t)) return null;
  return new Date(t + 8 * 3600e3).toISOString().slice(0, 10); // 台北 UTC+8，没有夏令时
}

function refresh() {
  const upgNow = upgradeLocked();
  shelfSync();
  if (shellFirst()) {
    pushState();
    layoutAfterPaint();
  } else {
    layout();
    pushState();
  }
  if (upgNow && !upgradeWasLocked) {
    abortConfirm();
    closeContextMenu();
    haltAi();
    selTr?.hide();
    mcpModule?.closeSettings();
    undoSlot.clear();
    clearDownloadToast();
    if (typeof blindWatch !== 'undefined') blindWatch.pauseAll();
    focusActive();
    // 版本太旧、必须更新：缩在托盘里（开机自启）谁也看不到，弹出窗口
    if (winAlive() && !winShown()) notifier.showWindow();
  }
  if (upgNow !== upgradeWasLocked) {
    popup.refresh();
    paymentNotify?.sync();
    notifier.refresh();
  }
  upgradeWasLocked = upgNow;
}

// 第一次登录成功时记下来（存进 accounts.json）：之后再要扫码才算掉线，标红
function noteLoggedIn(id, state) {
  const acc = findAcc(id);
  if (state !== 'logged_in' || !acc || acc.loggedIn) return;
  acc.loggedIn = true;
  saveAccounts();
}

// WebRTC：默认禁止走代理以外的 UDP，防止泄露真实 IP。
// 直连号可以在编辑里打开“允许通话”：只用默认网卡（不暴露内网 IP），允许 UDP，网页版才能打电话。
// 注意“直连”实际走系统代理设置：Clash 开着系统代理时网页走 Clash，而通话的 UDP 走真实 IP，所以默认关。
// 团队状态用：每个号最近一次巡检的代理结果（只在内存里）
const proxyHealth = new Map(); // id -> { ok, ms, country }
function noteProxyHealth(acc, res) {
  const before = proxyHealth.get(acc.id);
  proxyHealth.set(acc.id, { ok: !!res.ok, ms: res.ok && Number.isFinite(res.ms) ? Math.round(res.ms) : null, country: res.ok ? String(res.country || '') : '' });
  if (before && before.ok && !res.ok) team?.recordEvent(acc, 'proxy_down');
  if (before && !before.ok && res.ok) team?.recordEvent(acc, 'proxy_up');
}

// 上报给团队后台的状态：只有白名单字段（见 src/team）。不含聊天、代理地址和员工活动
function teamStatusOf(acc) {
  const problem = problems.get(acc.id);
  const health = proxyHealth.get(acc.id);
  const pcOnline = typeof electronNet === 'undefined' || electronNet.isOnline();
  let state;
  if (acc.teamNeedsProxy) state = 'needs_proxy';
  else if (isParked(acc)) state = 'stopped';
  else if (problem) state = ['proxy', 'proxyDown', 'unreachable'].includes(problem.kind) ? 'proxy_down' : problem.kind === 'banned' ? 'banned' : 'error';
  else if (loginStates.get(acc.id) === 'needs_qr') state = 'needs_qr';
  else if (netDown.has(acc.id)) state = acc.proxy && pcOnline ? 'proxy_down' : 'error';
  else if (typeof blindWatch !== 'undefined' && blindWatch.isBlind(acc.id)) state = 'error';
  else {
    const st = accountStatus(acc.id);
    state = st === 'ready' ? 'ready' : st === 'not_loaded' ? (bootQueued.has(acc.id) ? 'loading' : 'stopped') : 'loading';
  }
  return {
    state,
    unread: notifier.unread.get(acc.id) || 0,
    proxy_ok: acc.proxy ? ((problem && ['proxy', 'proxyDown', 'unreachable'].includes(problem.kind)) || (netDown.has(acc.id) && pcOnline && loginStates.get(acc.id) !== 'needs_qr') ? false : health ? health.ok : null) : null,
    proxy_ms: acc.proxy && health ? health.ms : null,
    exit_ip: acc.proxy ? exitIps.get(acc.id) || '' : '',
    exit_country: acc.proxy && health ? health.country : '',
    exit_changed: exitChanges.has(acc.id),
  };
}

// 后台分来、还没填代理的号：不联网，卡片上提示去填代理
const TEAM_PROXY_PROBLEM = {
  kind: 'teamProxy',
  title: '这个号是管理员分给你的，请先设置代理',
  short: '待填代理',
  text: '填好代理并测试通过后才会联网扫码。代理只保存在这台电脑上，不会上传到后台。',
  config: true,
};

// 停掉并隐藏一个号（被后台收回、电脑被停用、或不允许私人号）。数据全部保留
function parkAccount(acc) {
  abortConfirm(acc.id);
  closeContextMenu();
  swAuthTracker.forgetAccount(acc.id);
  hangGuard.forget(acc.id);
  netWatch.forget(acc.id);
  blindWatch.forget(acc.id);
  if (typeof syncProbe !== 'undefined') syncProbe?.abortAccount(acc.id);
  if (typeof fullSync !== 'undefined') fullSync?.abortAccount(acc.id);
  dropBootQueued(acc.id);
  if (isLite(acc)) liteHost.stop(acc.id); else destroyView(acc.id);
  clearRetry(acc.id);
  problems.delete(acc.id);
  loginStates.delete(acc.id);
  liteStates.delete(acc.id);
  liteViews.delete(acc.id);
  liteUnreadChats.delete(acc.id);
  liteOpen.delete(acc.id);
  lastPeers.delete(acc.id);
  manualFollowup.onParkAccount(acc.id);
  urTr.dropAccount(acc.id);
  urZoneDropAccount(acc.id);
  resetLiteBackfill(acc.id);
  aiReader.forget(acc.id);
  notifier.forget(acc.id);
  clearDownloadToast();
  memoryManager.forget(acc.id);
  if (page === 'editor' && editorId === acc.id) page = 'account';
  if (aiRequest && aiRequest.id === acc.id) setAiRequest(null);
  if (activeId === acc.id) activeId = visibleAccounts()[0]?.id ?? null;
}

// 重新显示并启动（还没填代理的只显示，不联网）
async function unparkAccount(acc) {
  if (isParked(acc)) return;
  if (acc.teamNeedsProxy) { problems.set(acc.id, { ...TEAM_PROXY_PROBLEM }); return; }
  if (isLite(acc) ? liteStates.has(acc.id) : views.has(acc.id)) return;
  await startAccount(acc);
}

// 后台新分来的号：建一个本地账号，先不联网，等员工填代理
function createTeamSeat(seat) {
  const acc = {
    id: newAccountId(accounts), name: seat.name, color: RADIX.accountColor(seat.color) || nextColor(), emoji: nextEmoji(), proxy: '', proxyPassword: '', exitLabel: '',
    fingerprint: fingerprint.generate(), muted: false, mode: seat.mode, primary: false,
    liteKey: seat.mode === 'lite' ? newLiteKey() : '', loggedIn: false, allowCalls: false,
    teamId: seat.teamId, teamHidden: false, teamNeedsProxy: true, teamNote: seat.note, teamExpected: seat.expected, teamCrm: seat.crm === true,
  };
  accounts.push(acc);
  problems.set(acc.id, { ...TEAM_PROXY_PROBLEM });
  if (!activeId) activeId = acc.id;
  if (page === 'welcome') page = 'account';
  return acc;
}

// 直连号开了「允许通话」才打得了电话
const callsOn = (acc) => !acc.proxy && !!acc.allowCalls;
function webrtcPolicy(acc) {
  return callsOn(acc) ? 'default_public_interface_only' : 'disable_non_proxied_udp';
}

function setProblem(id, problem) {
  if (problem) {
    netWatch.forget(id);
    if (typeof blindWatch !== 'undefined') blindWatch.pause(id);
    problems.set(id, problem);
  } else {
    problems.delete(id);
  }
  refresh();
}

// ---------- 连不上时自动重试 ----------
// 开机自启时 Clash 往往还没起来，所以代理错误不能只提示一次：10 秒后重试，之后逐步拉长到 60 秒。

function clearRetry(id) {
  const r = retries.get(id);
  if (r) clearTimeout(r.timer);
  retries.delete(id);
}

function reconnect(id) {
  const view = views.get(id);
  if (view && !view.webContents.isDestroyed()) view.webContents.loadURL(WA_URL).catch(() => {}); // 失败由 did-fail-load 处理
}

function scheduleRetry(id) {
  const r = retries.get(id) || { attempt: 0, timer: null };
  clearTimeout(r.timer);
  const delay = Math.min(10000 * 2 ** r.attempt, 60000);
  r.attempt += 1;
  r.timer = setTimeout(() => { r.timer = null; reconnect(id); }, delay);
  retries.set(id, r);
}

// 用户点“重新连接”
async function retryNow(id) {
  const acc = findAcc(id);
  if (!acc) return;
  if (viewStarting.has(id)) return;
  clearRetry(id);
  const problem = problems.get(id);
  if (problem && problem.config) { openEditor(id); return; }
  if (isLite(acc)) { problems.delete(id); startLite(acc); refresh(); return; }
  if (problem && problem.kind === 'crash') {
    hangGuard.resetCrashes(id);
    problems.delete(id);
    destroyView(id);
    refresh();
    await startAccount(acc);
    refresh();
    return;
  }
  if (!views.has(id)) {
    if (typeof dropBootQueued === 'function') dropBootQueued(id);
    refresh();
    await startAccount(acc);
    refresh();
    return;
  }
  // 页面重新加载期间提示还在：标上「正在连接」，点了能看出有反应；加载失败会换成新的提示，成功就收起
  if (problem) setProblem(id, { ...problem, connecting: true });
  reconnect(id);
}

// ---------- 页面加载完却一直空白 ----------
// 页面外壳到了、WhatsApp 的脚本没下完（开机时网络切换断开连接会掐断下载）：did-finish-load 照样触发，
// 也没有 did-fail-load，页面一直空着（深色外观下一整块黑）。加载完后 20 秒里页面始终没画出东西、
// 也没有在下载的请求，就重新加载；前两次悄悄重来，之后显示「页面打不开」，按上面的退避继续重试。
// 慢的页面不算：还在加载、有请求在下（2 分钟内开始的）、或者已经画出了转圈、扫码页，都不重来。
const BLANK_MS = (!app.isPackaged && Number(process.env.WASWITCH_TEST_BLANK_MS)) || 20000;
const BLANK_POLL_MS = Math.min(2000, BLANK_MS / 4);
const BLANK_BUSY_MS = 120000;
const BLANK_SILENT = 2;
const blankCount = new Map(); // id -> 连着空白了几次，页面画出来后清零
const loadStartedAt = new Map(); // id -> 最近一次开始加载的时间（还没开始过加载的号没有）
const BLANK_PROBLEM = { kind: 'network', title: 'WhatsApp 页面打不开', short: '连不上', text: '页面没能加载完整。', retrying: true, blank: true };
// 网络切换时，认不出登录状态的号只在开始加载后这段时间里重新加载：之后还认不出多半是配对码页、「在此使用」、
// 同步进度，或者 WhatsApp 改了页面结构，不能每次换节点都整页重来
const NET_RELOAD_MS = (!app.isPackaged && Number(process.env.WASWITCH_TEST_NET_RELOAD_MS)) || 180000;

// 追踪无 webContents 的 Service Worker 请求归属，解决同网关住宅代理多号 407 冲突
const swAuthTracker = proxy.createSwAuthTracker();

function watchBlank(acc, view, ses) {
  const wc = view.webContents;
  // 这个号的会话里正在下载的请求（每个号一个会话）。webRequest 每种事件只能挂一个监听，别处不要再挂
  const inflight = new Map(); // 请求 id -> 开始时间
  // 只追踪非主框架且非长驻 webSocket 的后台请求，避免拖慢顶层导航并防长连接滞留 tracker
  ses.webRequest.onBeforeRequest(
    { urls: ['<all_urls>'], types: ['subFrame', 'stylesheet', 'script', 'image', 'font', 'object', 'xhr', 'ping', 'cspReport', 'media'] },
    (d, cb) => {
      if (!d.webContentsId || d.webContentsId < 0) swAuthTracker.onStart(acc.id, d.id, d.url);
      cb({});
    },
  );
  const alive = () => !wc.isDestroyed() && views.get(acc.id) === view;
  ses.webRequest.onSendHeaders((d) => { if (d.resourceType !== 'webSocket') inflight.set(d.id, Date.now()); });
  ses.webRequest.onCompleted((d) => { inflight.delete(d.id); swAuthTracker.onDone(d.id); if (alive()) { try { netWatch.onDone(acc.id, d); } catch {} } });
  ses.webRequest.onErrorOccurred((d) => { inflight.delete(d.id); swAuthTracker.onDone(d.id); if (alive()) { try { netWatch.onError(acc.id, d); } catch {} } });
  const busy = () => { const now = Date.now(); for (const t of inflight.values()) if (now - t < BLANK_BUSY_MS) return true; return false; };
  let running = false;
  let since = 0;
  async function loop() {
    running = true;
    since = Date.now();
    try {
      while (alive()) {
        await new Promise((r) => setTimeout(r, BLANK_POLL_MS));
        if (!alive()) return;
        const p = problems.get(acc.id);
        // 别的错误（代理不通等）有自己的提示和重试；还没轮到加载、正在加载、有请求在下：都不算空白
        // 已经约好了下一次重试：等它
        if ((p && !p.blank) || retries.get(acc.id)?.timer || pendingLoad.has(acc.id) || isParked(acc) || wc.isLoading() || busy()) { since = Date.now(); continue; }
        const st = await waPage.pageShown(wc);
        if (!alive()) return;
        if (st === 'shown') {
          blankCount.delete(acc.id);
          if (problems.get(acc.id)?.blank) { clearRetry(acc.id); setProblem(acc.id, null); }
          return;
        }
        if (st !== 'empty') { since = Date.now(); continue; }
        if (Date.now() - since < BLANK_MS) continue;
        since = Date.now();
        onBlank(acc);
      }
    } finally { running = false; }
  }
  wc.on('did-start-loading', () => { since = Date.now(); loadStartedAt.set(acc.id, since); if (!running) loop(); });
}

function onBlank(acc) {
  const n = (blankCount.get(acc.id) || 0) + 1;
  blankCount.set(acc.id, n);
  console.warn(`账号 ${acc.id} 页面加载完了却一直空白（第 ${n} 次），重新加载`);
  if (n <= BLANK_SILENT) { reconnect(acc.id); return; }
  notifier.hold(acc.id);
  setProblem(acc.id, { ...BLANK_PROBLEM });
  scheduleRetry(acc.id);
}

// 把连不上的账号马上重连一次（不清登录、不清聊天）
function reconnectStuck() {
  for (const [id, p] of problems) if (!p.config && p.kind !== 'crash') { clearRetry(id); reconnect(id); }
  // 轻量账号：代理断开、正在连、正在重连或停止重连的，马上重试一次
  for (const acc of visibleAccounts().filter(isLite)) {
    if (['proxyDown', 'unreachable', 'connecting', 'reconnecting', 'crashed', 'stuck', 'qrExpired'].includes(liteStates.get(acc.id)?.status)) startLite(acc);
  }
}

// ---------- 切换 VPN / 网络后尽快重连 ----------
// 换 Clash 节点、开关系统代理、开关 TUN、换 Wi-Fi 后，旧连接常常已经断了却还挂着，
// WhatsApp 要等心跳超时、再按越来越长的间隔重试，看起来就是“一直连不上”。
// 每 5 秒看一眼网卡地址和系统代理有没有变，变了就：重新读代理设置、断开旧连接、重连连不上的号。
const NET_POLL_MS = 5000;
let netSig = null;
let netBusy = false;
async function networkSignature() {
  const ifs = Object.entries(os.networkInterfaces())
    .flatMap(([name, list]) => (list || [])
      // 只看 IPv4：IPv6 临时地址会定时轮换，不代表换了网络
      .filter((a) => !a.internal && (a.family === 'IPv4' || a.family === 4)).map((a) => `${name}=${a.address}`))
    .sort().join(',');
  let sys = '';
  try {
    // 默认会话跟随系统代理，用它看系统代理现在指向哪里（只算规则，不联网）
    await session.defaultSession.forceReloadProxyConfig();
    sys = await session.defaultSession.resolveProxy(WA_URL);
  } catch {}
  return `${electronNet.isOnline()}|${ifs}|${sys}`;
}
async function onNetworkChange() {
  console.log('检测到网络或系统代理变化，重新连接');
  // 接下来几分钟里未读数掉了又回来是重连，不是新消息：弹过的不再弹（网页号、轻量号都一样）
  for (const acc of visibleAccounts()) notifier.hold(acc.id);
  for (const acc of visibleAccounts()) {
    if (isLite(acc)) continue;
    const ses = session.fromPartition(`persist:wa-${acc.id}`);
    await ses.forceReloadProxyConfig().catch(() => {});
    // 断开旧连接，WhatsApp 网页会立刻用新线路重连，登录和聊天都不受影响
    await ses.closeAllConnections().catch(() => {});
  }
  // 开机时网络常在号加载到一半时才通：上面断开连接会掐断还在下载的 WhatsApp 脚本，页面外壳到了却一直空白。
  // 还没加载完、页面空着、刚开始加载还没认出登录状态的号重新加载一次（连不上的号由 reconnectStuck 管；
  // 还没开始过加载的号可能还在挂指纹，不动）
  for (const acc of visibleAccounts()) {
    if (isLite(acc) || problems.has(acc.id) || pendingLoad.has(acc.id) || !loadStartedAt.has(acc.id)) continue;
    const wc = views.get(acc.id)?.webContents;
    if (!wc || wc.isDestroyed()) continue;
    const fresh = Date.now() - loadStartedAt.get(acc.id) < NET_RELOAD_MS;
    if (wc.isLoading() || (await waPage.pageShown(wc)) !== 'shown' || (fresh && (await waPage.loginState(wc)) === 'unknown')) {
      console.log(`账号 ${acc.id} 网络切换时还没加载完，重新加载`);
      reconnect(acc.id);
    }
  }
  // 发给来财的请求（同步、聊天上传、翻译、客户卡；更新按它设会话）：重新跟随系统代理，断开旧连接
  await cloudNet.netChanged().catch(() => {});
  // 等着自动重翻的、停着的后台补翻：换了线路马上再试（刚掉线那一下不试，试了也是白白用掉一次）
  if (trIpc.floatCore && electronNet.isOnline()) trIpc.floatCore.netChanged();
  reconnectStuck();
  // 轻量号要等心跳发现旧连接断了才进入“重连中”，30 秒后再补一次
  setTimeout(reconnectStuck, 30000);
}
function watchNetwork() {
  // 自检用：开发版收到 SIGUSR2 就当网络变了（scripts/check-blank-view.js）
  if (!app.isPackaged && process.env.WASWITCH_TEST_NET_SIGNAL) process.on('SIGUSR2', () => onNetworkChange().catch((e) => console.warn('网络切换后重连失败', e)));
  setInterval(async () => {
    if (netBusy) return;
    netBusy = true;
    try {
      const sig = await networkSignature();
      const changed = netSig !== null && sig !== netSig;
      netSig = sig;
      // 等 2 秒让 VPN 稳定下来再重连
      if (changed) setTimeout(() => onNetworkChange().catch((e) => console.warn('网络切换后重连失败', e)), 2000);
    } finally { netBusy = false; }
  }, NET_POLL_MS);
}

// ---------- 掉线检测 ----------
// 每 3 分钟只读检查一次每个账号是否停在扫码页（在隔离环境里看页面结构，不读聊天内容）。
// 从“已登录”变成“要扫码”时，不管有没有关通知都提醒，因为掉线会漏掉所有消息。

const liteMe = new Map(); // 轻量模式：上次连上时的本号 id
const phoneRead = new Set(); // 这次登录已经读过手机号的网页版账号
// 检查一个网页版账号的登录状态，变了返回 true。同一个号同时只查一次（慢检查和扫码快检查可能撞上）
const loginChecking = new Set();
async function checkLogin(acc) {
  const view = views.get(acc.id);
  if (!view || problems.has(acc.id) || loginChecking.has(acc.id)) return false;
  loginChecking.add(acc.id);
  try {
    const detail = typeof waPage.loginStateDetail === 'function'
      ? await waPage.loginStateDetail(view.webContents)
      : { state: await waPage.loginState(view.webContents), reason: '' };
    const state = detail && typeof detail === 'object' ? detail.state : detail;
    if (state === 'unknown') {
      if (typeof blindWatch !== 'undefined') blindWatch.onLoginResult(acc.id, detail);
      return false;
    }
    // 登录后读一次自己的手机号（只读 localStorage，见 wa-page.js）；掉线后重新登录再读
    // 停在扫码页：读到的号码作废（重新扫码的可能是另一个号）。已经清过就什么都不做，所以每次掉线只存一次；
    // MCP 读对话前的检查可能先把状态改成要扫码，这里不看之前的状态，照样清
    if (state === 'needs_qr') { phoneRead.delete(acc.id); clearDetectedPhone(acc); }
    if (state === 'logged_in' && !phoneRead.has(acc.id)) {
      const phone = await waPage.readOwnNumber(view.webContents);
      if (phone) { phoneRead.add(acc.id); setDetectedPhone(acc, phone); }
    }
    const hadNetDown = state !== 'logged_in' && typeof netDown !== 'undefined' && netDown.has(acc.id);
    if (state !== 'logged_in' && typeof netWatch !== 'undefined') netWatch.forget(acc.id);
    const before = loginStates.get(acc.id);
    if (state === before) {
      if (typeof blindWatch !== 'undefined') blindWatch.onLoginResult(acc.id, detail);
      return hadNetDown;
    }
    if (state === 'needs_qr') {
      if (typeof syncProbe !== 'undefined') syncProbe?.noteAccountNeedsQr(acc.id);
      if (typeof fullSync !== 'undefined') fullSync?.noteAccountNeedsQr(acc.id);
      aiReader.forget(acc.id);
      if (typeof notifier.update === 'function') notifier.update(acc, 0, { isActive: false });
      if (typeof rememberUnread === 'function') rememberUnread(acc.id, 0);
    }
    if (state === 'needs_qr' && before === 'logged_in') team?.recordEvent(acc, 'dropped');
    if (state === 'logged_in' && before === 'needs_qr') team?.recordEvent(acc, 'recovered');
    if (state === 'needs_qr' && before === 'logged_in') {
      console.warn(`账号 ${acc.id} 已退出登录，需要重新扫码`);
      notifier.notify(acc, '已退出登录，需要重新扫码。点这里打开这个号。');
    }
    loginStates.set(acc.id, state);
    noteLoggedIn(acc.id, state);
    if (typeof blindWatch !== 'undefined') blindWatch.onLoginResult(acc.id, detail);
    if (state === 'needs_qr') armQrWatch();
    return true;
  } catch (e) {
    console.warn(`账号 ${acc.id} 登录检查失败：${e && e.message}`);
    return false;
  } finally {
    loginChecking.delete(acc.id);
  }
}

async function checkLogins(list = accounts) {
  let changed = false;
  for (const acc of list) if (await checkLogin(acc)) changed = true;
  if (changed) pushState();
}

// 扫码快检查：有网页版账号停在二维码页（或刚加载完、还不知道状态）时，每 3 秒看一次，
// 扫完几秒内侧栏就变成已登录。没有这样的号、或窗口藏起来/最小化（没人在扫码）就停下，
// 登录后的号只走 LOGIN_CHECK_MS 的慢检查。
const QR_CHECK_MS = 3000;
const QR_FRESH_MS = 60 * 1000; // 页面加载完 1 分钟内状态还没认出来，也算可能在等扫码
let qrWatchTimer = null;
function qrWatchList() {
  const now = Date.now();
  return accounts.filter((a) => {
    if (isLite(a) || isParked(a) || !views.has(a.id) || problems.has(a.id) || pendingLoad.has(a.id)) return false;
    const st = loginStates.get(a.id);
    if (st === 'needs_qr') return true;
    return st !== 'logged_in' && now - (webLoadedAt.get(a.id) || 0) < QR_FRESH_MS;
  });
}
function armQrWatch() {
  if (qrWatchTimer || quitting) return;
  qrWatchTimer = setTimeout(qrWatchTick, QR_CHECK_MS);
}
async function qrWatchTick() {
  const list = qrWatchList();
  if (!list.length || !winShown()) { qrWatchTimer = null; return; }
  await checkLogins(list);
  qrWatchTimer = null;
  armQrWatch();
}

// 页面加载失败时，代理类错误要明确告诉用户，而不是一片空白
// 页面显示出对话列表后再等这么久让未读数涨回原数；整个过程最多等 RELOAD_QUIET_MAX_MS
const RELOAD_QUIET_MS = 5 * 1000;
const RELOAD_QUIET_MAX_MS = 2 * 60 * 1000;
const PROXY_ERRORS = new Set([-111, -115, -120, -122, -125, -130, -336]);

// 页面打不开时给用户看的提示：按错误码说人话，Chromium 的原话（ERR_XXX）收进“详细信息”
// port：出错后探一下本机端口的结果 { open, socks }（见 portProbeFor）。端口通着还连不上，就是 Clash 当前节点挂了
function loadProblem(acc, code, desc, port) {
  const raw = `${desc || 'ERR_UNKNOWN'} (${code})${acc.proxy ? `; ${acc.proxy}` : ''}`;
  const kind = errtext.netKind(desc);
  const p = acc.proxy ? proxy.parse(acc.proxy) : null;
  if (PROXY_ERRORS.has(code) || (p && !p.error && ['proxyDown', 'proxyNode', 'proxyAuth', 'refused'].includes(kind))) {
    const local = p && !p.error && errtext.isLocal(p.host);
    const nodeDead = local && kind === 'proxyDown' && !!(port && port.open && port.socks);
    const node = kind === 'proxyNode' || kind === 'dns' || nodeDead;
    const auth = kind === 'proxyAuth';
    const title = auth ? `${acc.name}的代理用户名或密码不对`
      : node ? (local ? `${acc.name}：Clash 当前节点不通` : `${acc.name}：代理打不开 WhatsApp`)
        : p && !p.error ? (local ? `${acc.name}连不上 Clash 的 ${p.port} 端口` : `${acc.name}连不上代理 ${p.host}:${p.port}`) : `${acc.name}连不上代理`;
    const why = auth ? '请在编辑里改好代理的用户名和密码。'
      : nodeDead ? `Clash 开着，${p.port} 端口也通，但这个端口对应的节点连不出去。去 Clash 给这个端口换个节点。`
      : node ? (local ? 'Clash 开着，但当前节点打不开 WhatsApp，在 Clash 里换个节点试试。' : '代理连上了，但通过它打不开 WhatsApp，代理那边的网络可能有问题。')
        : local ? '通常是 Clash 没开，或者 Clash 里没开这个端口。' : '代理可能停了，或者地址、端口不对。';
    return { kind: 'proxy', title, short: node && local ? '节点不通' : '代理连不上', text: why, detail: raw, retrying: !auth };
  }
  if (acc.proxy && (kind === 'dns' || kind === 'timeout' || kind === 'reset')) {
    return { kind: 'network', title: 'WhatsApp 页面打不开', short: '连不上', text: `${errtext.netReason(desc, { proxy: p && !p.error ? p : null })}。`, detail: raw, retrying: true };
  }
  const plain = {
    offline: ['这台电脑没联网', '没网', '网络恢复后会自动连上。'],
    changed: ['网络刚切换过', '网络切换', '马上会自动重新连接。'],
    dns: ['打不开 WhatsApp 网站', '连不上', acc.proxy ? '找不到 WhatsApp 的网站地址。' : '这个号是直连，跟随电脑的系统代理：要开着 Clash 的系统代理才能打开 WhatsApp。'],
    timeout: ['连接 WhatsApp 超时', '连不上', '网络太慢或不通。'],
    reset: ['到 WhatsApp 的连接被中断了', '连不上', '通常是网络不稳定。'],
    cert: ['安全连接出错', '连不上', '可能是网络被拦截，或者电脑时间不对。请检查电脑的日期和时间。'],
  }[kind] || ['WhatsApp 页面打不开', '连不上', '网络有问题，可能是没联网或代理不通。'];
  return { kind: 'network', title: plain[0], short: plain[1], text: plain[2], detail: raw, retrying: true };
}

// 本机端口代理报“连不上代理”时，先探一下端口：分清是 Clash/端口没开，还是端口开着但节点挂了。
// 只连本机，最多等 0.8 秒；不是本机端口或不是这类错误就不探
async function portProbeFor(acc, desc) {
  const p = acc.proxy ? proxy.parse(acc.proxy) : null;
  if (!p || p.error || !errtext.isLocal(p.host) || errtext.netKind(desc) !== 'proxyDown') return null;
  try { return await ports.probe(Number(p.port), { host: p.host.replace(/^\[|\]$/g, '') }); } catch { return null; }
}

// ---------- 缩放（每个号单独记） ----------
// 和 Chrome 一样的几档（ZOOM_STEPS 在文件开头）；只对网页版号生效（轻量模式的界面跟着软件走）
function applyZoom(acc) {
  const view = views.get(acc.id);
  if (view && !view.webContents.isDestroyed()) view.webContents.setZoomFactor(acc.zoom || DEFAULT_ZOOM);
}
// dir: 1 放大，-1 缩小，0 还原
function stepZoom(id, dir) {
  const acc = findAcc(id);
  if (!acc || isLite(acc)) return;
  const i = ZOOM_STEPS.indexOf(acc.zoom || DEFAULT_ZOOM);
  const next = dir === 0 ? DEFAULT_ZOOM : ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, i + dir))];
  if (next === acc.zoom) return;
  acc.zoom = next;
  acc.zoomSet = next !== DEFAULT_ZOOM;
  saveAccounts();
  applyZoom(acc);
  pushState();
}

// ---------- 通知记录 ----------
// 只记 {at, id, count, popped}：哪个号、什么时候、涨到几个未读、有没有弹通知。不记消息内容、不记联系人。最多 300 条
const NOTIF_LOG_MAX = 300;
const notifLogFile = () => path.join(app.getPath('userData'), 'notif-log.json');
let notifLog = null;
let notifLogTimer = null;
function loadNotifLog() {
  try {
    const raw = JSON.parse(fs.readFileSync(notifLogFile(), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((e) => e && Number.isFinite(e.at) && typeof e.id === 'string' && Number.isFinite(e.count))
      .slice(-NOTIF_LOG_MAX).map((e) => ({ at: e.at, id: e.id, count: e.count, popped: e.popped === true }));
  } catch {
    return []; // 文件不存在或坏了：从空的开始（只是记录，丢了不影响使用）
  }
}
function saveNotifLogSoon() {
  clearTimeout(notifLogTimer);
  notifLogTimer = setTimeout(() => {
    notifLogTimer = null;
    try {
      writeJsonAtomic(notifLogFile(), notifLog);
    } catch (e) { console.warn('通知记录保存失败', e.message); }
  }, 2000);
}
function addNotifLog({ id, count, popped }) {
  if (!notifLog) notifLog = loadNotifLog();
  notifLog.push({ at: Date.now(), id: String(id), count, popped: !!popped });
  if (notifLog.length > NOTIF_LOG_MAX) notifLog.splice(0, notifLog.length - NOTIF_LOG_MAX);
  saveNotifLogSoon();
}

// 每个号最后一次的未读数，存在磁盘上。软件重启后页面重新加载，未读数涨回这个数不算新消息
const unreadLastFile = () => path.join(app.getPath('userData'), 'unread-last.json');
let unreadLast = null;
let unreadLastTimer = null;
function savedUnread(id) {
  if (!unreadLast) {
    try {
      const raw = JSON.parse(fs.readFileSync(unreadLastFile(), 'utf8'));
      unreadLast = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      unreadLast = {}; // 文件不存在或坏了：当成都没有未读
    }
  }
  const n = unreadLast[id];
  return Number.isInteger(n) && n > 0 ? n : 0;
}
function rememberUnread(id, count) {
  if (savedUnread(id) === count) return;
  unreadLast[id] = count;
  clearTimeout(unreadLastTimer);
  unreadLastTimer = setTimeout(writeUnreadLastNow, 2000);
}
// 有没写盘的改动才写（退出前 flushAll 也调，调几次都行）
function writeUnreadLastNow() {
  if (!unreadLastTimer) return;
  clearTimeout(unreadLastTimer);
  unreadLastTimer = null;
  const ids = new Set(accounts.map((a) => a.id));
  for (const k of Object.keys(unreadLast)) if (!ids.has(k) || !unreadLast[k]) delete unreadLast[k];
  try { writeJsonAtomic(unreadLastFile(), unreadLast); } catch (e) { console.warn('未读数保存失败', e.message); }
}

// ---------- 拼写检查（每个号单独开关） ----------
// macOS 用系统自带的拼写检查，不下载东西；Windows 第一次开可能会下载英文词典，
// 走的是这个号自己的 session，也就是这个号的代理（代理没设好时不打开）
const proxyReady = new Map(); // id -> 这个号的代理是否已经设好（没设好时绝不打开拼写检查）
function applySpellcheck(acc, ses = session.fromPartition(`persist:wa-${acc.id}`)) {
  const on = acc.spellcheck && proxyReady.get(acc.id) === true;
  if (on && process.platform !== 'darwin') ses.setSpellCheckerLanguages(['en-US']);
  ses.setSpellCheckerEnabled(on);
}
function setSpellcheck(id, on) {
  const acc = findAcc(id);
  if (!acc || isLite(acc)) return;
  acc.spellcheck = !!on;
  saveAccounts();
  applySpellcheck(acc);
  pushState();
}
// 账号页面里的右键菜单（原生菜单，不往页面里加东西）：拼写建议、加入词典、右键图片有复制图片、剪切/复制/粘贴，选中聊天文字时还有「翻译」。不提供“检查元素”。菜单内容见 page-menu.js
function setupPageMenu(wc, ses, id) {
  const edit = editActions(wc);
  wc.on('context-menu', (_e, p) => {
    if (aiPages.byAiNow(wc)) return; // AI 右键：不弹系统菜单
    const items = pageMenuTemplate(p, {
      ...edit,
      replaceMisspelling: (word) => wc.replaceMisspelling(word),
      addWord: (word) => ses.addWordToSpellCheckerDictionary(word),
      copyImage: () => wc.copyImageAt(p.x, p.y),
      translate: () => selTr.fromMenu(id, wc, p.selectionText, { x: p.x, y: p.y }),
    });
    if (items.length && winAlive()) Menu.buildFromTemplate(items).popup({ window: win });
  });
}
function setupEditMenu(wc, getWin) {
  const edit = editActions(wc);
  wc.on('context-menu', (_e, p) => {
    if (aiPages.byAiNow(wc)) return; // AI 右键：不弹系统菜单
    const items = editMenuTemplate(p, edit);
    const w = getWin();
    if (items.length && w && !w.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: w });
  });
}

// ---------- 下载：每个号存到自己的文件夹（位置固定，见 downloads.js） ----------
const savedTokens = createSavedTokenStore({ max: 20 });

function sendDownloadToast(payload) {
  if (uiPrivacyLocked() || !winAlive() || !shellView || shellView.webContents.isDestroyed()) return;
  if (payload && payload.accountId && !findAcc(payload.accountId)) return;
  shellView.webContents.send('download:done', payload);
}

const downloads = createDownloads({
  downloadsPath: () => app.getPath('downloads'),
  getAccounts: () => accounts,
  findAcc: (id) => findAcc(id),
  onStart: ({ downloadId, accountId, fileName, savePath }) => {
    sendDownloadToast({ kind: 'start', downloadId, accountId, fileName, savePath });
  },
  onDone: ({ downloadId, accountId, fileName, savePath }) => {
    sendDownloadToast({ kind: 'done', downloadId, accountId, fileName, savePath });
  },
  onFail: ({ downloadId, accountId, fileName, state }) => {
    sendDownloadToast({ kind: 'fail', downloadId, accountId, fileName, state });
  },
});

const downloadSaveActions = createDownloadSaveActions({
  downloads,
  savedTokens,
  isLocked: () => uiPrivacyLocked(),
  isWinAlive: () => winAlive(),
  getWin: () => win,
  findAcc: (id) => findAcc(id),
  isParked: (acc) => isParked(acc),
  getDefaultDir: (realSrc) => {
    try {
      const desktop = app.getPath('desktop');
      if (typeof desktop === 'string' && desktop.trim()) return desktop;
    } catch { /* 桌面路径不可用时回退系统下载目录 */ }
    try {
      const dlDir = app.getPath('downloads');
      if (typeof dlDir === 'string' && dlDir.trim()) return dlDir;
    } catch { /* 兜底源文件所在目录 */ }
    return path.dirname(realSrc);
  },
  showSaveDialog: (w, opts) => waitUser('选保存到哪里', dialog.showSaveDialog(w, opts)),
  showItemInFolder: (p) => shell.showItemInFolder(p),
  onSaved: ({ accountId, fileName, savedToken }) => {
    sendDownloadToast({ kind: 'saved', accountId, fileName, savedToken });
  },
});

function clearDownloadToast() {
  savedTokens.clear();
  if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send('download:done', null);
}

function openAccountDownloadFolder(acc) {
  if (!acc || uiPrivacyLocked()) return { ok: false };
  const dir = downloads.downloadDirOf(acc);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(dir)) {
      shell.openPath(dir);
      return { ok: true };
    }
  } catch { /* 无法创建或打开时静默返回 */ }
  return { ok: false };
}

// 网页号卡死判定与页面进程崩溃重建限频（后台号也能触发，见 hang-guard.js）
const wcAccount = new WeakMap(); // webContents -> account id
const hangGuard = createHangGuard({
  isDownloading: (id) => downloads.isDownloading(id),
  isCurrentWc: (id, wc) => views.get(id)?.webContents === wc,
  onHung: (id) => {
    const acc = findAcc(id);
    console.warn(`账号 ${id} 页面持续无响应，正在强行重建`);
    if (acc) team?.recordEvent(acc, 'hung');
    pageLogs('page_hung', acc);
  },
  onCrashed: (id) => {
    const acc = findAcc(id);
    if (acc) team?.recordEvent(acc, 'crashed');
    pageLogs('page_crashed', acc);
  },
  onUnresponsive: (id) => {
    console.warn(`账号 ${id} 页面暂时无响应`);
  },
});
waPage.setIsolatedObserver({
  onTimeout: (wc, caller) => { const id = wcAccount.get(wc); if (id) hangGuard.onTimeout(id, caller, wc); },
  onSuccess: (wc, caller) => { const id = wcAccount.get(wc); if (id) hangGuard.onSuccess(id, caller, wc); },
  onChatList: (wc, res) => { const id = wcAccount.get(wc); if (id && views.get(id)?.webContents === wc) blindWatch.onChatListResult(id, res); },
  onOpenChat: (wc, res) => { const id = wcAccount.get(wc); if (id && views.get(id)?.webContents === wc) blindWatch.onOpenChatResult(id, res); },
});

const viewBuildSeq = new Map(); // id -> 递增视图构建代数，防并发/重建时旧代理晚到覆写或孤儿视图泄漏
const proxyApplySeq = new Map(); // id -> 同账号会话 proxy.apply 串行尾 Promise，防并发交叉覆写 ses.setProxy
function nextViewBuildSeq(id) {
  const seq = (viewBuildSeq.get(id) || 0) + 1;
  viewBuildSeq.set(id, seq);
  return seq;
}
function runProxyApplySerial(id, fn) {
  const prev = proxyApplySeq.get(id) || Promise.resolve();
  const result = prev.then(fn);
  const tail = result.then(() => {}, () => {}).finally(() => {
    if (proxyApplySeq.get(id) === tail) proxyApplySeq.delete(id);
  });
  proxyApplySeq.set(id, tail);
  return result;
}

async function createView(acc, loadDelay = 0) {
  const mySeq = nextViewBuildSeq(acc.id);
  const ses = session.fromPartition(`persist:wa-${acc.id}`);
  const r = fingerprint.resolve();
  // 网络请求层面的 UA 和语言（包括 Service Worker 发出的请求）
  ses.setUserAgent(r.userAgent, r.acceptLanguage);
  setupPermissions(ses);
  // 代理没设好之前先关掉拼写检查，免得词典下载走真实 IP
  ses.setSpellCheckerEnabled(false);
  downloads.setup(acc, ses);
  const applied = await runProxyApplySerial(acc.id, async () => {
    if (isParked(acc) || !findAcc(acc.id) || !winAlive() || viewBuildSeq.get(acc.id) !== mySeq) return null;
    return proxy.apply(ses, acc.proxy);
  });
  // 等代理的这一会儿号被停了（锁成登录页、被收回）、被删、主窗口已销毁或已被更新的构建取代：不再建页面
  if (!applied || isParked(acc) || !findAcc(acc.id) || !winAlive() || viewBuildSeq.get(acc.id) !== mySeq) return;
  // 拼写检查每个号单独开关，默认关。代理设好了才打开（打开时 Windows 可能会下载词典）
  proxyReady.set(acc.id, !applied.error);
  if (!applied.error) applySpellcheck(acc, ses);

  const view = new WebContentsView({
    // spellcheck 在这里打开，真正开不开由 session 的开关决定（applySpellcheck），切换时不用重开页面
    webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true },
  });
  if (typeof view.setBorderRadius === 'function') view.setBorderRadius(VIEW_RADIUS);
  view.setBackgroundColor(RADIX.hex('gold', 2)); // 页面变宽后 WhatsApp 重新排版要一会儿，多出来的地方先是暖纸色，不闪白条
  const wc = view.webContents;
  wcAccount.set(wc, acc.id);
  wc.on('unresponsive', () => hangGuard.onUnresponsive(acc.id, wc));
  wc.setWebRTCIPHandlingPolicy(webrtcPolicy(acc));
  setupNavigationGuards(wc);
  setupPageMenu(wc, ses, acc.id);
  selTr.watch(acc.id, wc);
  focusGuard.watch(wc);
  aiPages.watch(wc);
  view.setVisible(viewShown(acc.id));
  if (views.has(acc.id)) {
    const prevStart = typeof viewStarting !== 'undefined' ? viewStarting.get(acc.id) : undefined;
    destroyView(acc.id);
    viewBuildSeq.set(acc.id, mySeq);
    if (prevStart !== undefined) viewStarting.set(acc.id, prevStart);
  }
  if (!winAlive()) { view.webContents.close(); return; }
  win.contentView.addChildView(view);
  views.set(acc.id, view);
  syncThrottling([[acc.id, view]]);
  watchBlank(acc, view, ses);
  // 切走时正在放的语音放完了再静音；点进页面、开始放语音时也按当下看没看着重新对一遍
  wc.on('audio-state-changed', syncWaSound);
  wc.on('focus', syncWaSound);
  syncWaSound();

  // 从页面标题里读未读数，例如 "(3) WhatsApp"
  // 页面刚开始加载时标题会从 0 涨回刷新前的数：涨回原数不弹、不记，超过原数（真有新消息）照常弹。
  // 软件重启后也一样：原数用上次关掉前记下的未读数，所以刷新、重启都不会多出一条“N 个未读”的通知记录。
  // 等到什么时候：标题出现数字，或者页面已经显示出对话列表后再等几秒（扫码页直接结束），最多 2 分钟
  let quietUntil = 0;
  let baseline = 0;
  wc.on('page-title-updated', (_e, title) => {
    const m = title.match(/^\((\d+)\)/);
    const count = m ? Number(m[1]) : 0;
    const restoring = Date.now() < quietUntil;
    notifier.update(acc, count, { isActive: acc.id === activeId && page === 'account', baseline: restoring ? baseline : 0 });
    // 标题里出现了数字，说明页面已经读出未读数，之后照常算
    if (restoring && count > 0) quietUntil = 0;
    if (!restoring || count > 0) rememberUnread(acc.id, count);
    pushState();
  });

  let failed = false;
  let failToken = null;
  wc.on('did-stop-loading', () => { webLoadedAt.set(acc.id, Date.now()); armQrWatch(); });
  wc.on('did-start-loading', () => {
    failed = false;
    failToken = null;
    phoneRead.delete(acc.id);
    blindWatch.pause(acc.id, { clearChat: true });
    // 连续刷新时保留第一次的原数；软件刚打开时用上次记下的数
    if (Date.now() >= quietUntil) baseline = notifier.unread.has(acc.id) ? notifier.unread.get(acc.id) : savedUnread(acc.id);
    quietUntil = Date.now() + RELOAD_QUIET_MAX_MS;
    // 重试加载可能拖过 2 分钟（线路断了很久）：通知那边也记着刷新前的未读数，回来时弹过的不再弹
    notifier.hold(acc.id, baseline);
  });
  let settleRun = 0;
  wc.on('did-finish-load', async () => {
    const run = ++settleRun;
    while (run === settleRun && Date.now() < quietUntil && !wc.isDestroyed()) {
      const st = await waPage.loginState(wc); // 隔离环境只读检查，和掉线检测同一个
      if (run !== settleRun || Date.now() >= quietUntil) break;
      if (st === 'needs_qr') {
        quietUntil = 0;
        blindWatch.onLoginResult(acc.id, { state: 'needs_qr', reason: 'needs_qr' });
        break;
      }
      if (st === 'logged_in') { quietUntil = Math.min(quietUntil, Date.now() + RELOAD_QUIET_MS); break; }
      await new Promise((r) => setTimeout(r, 2000));
    }
    // 等完了数字也没回来（比如在手机上都读掉了）：记下现在的数，免得下次重启还拿旧数当原数
    const left = Math.max(0, quietUntil - Date.now());
    setTimeout(() => { if (run === settleRun && !wc.isDestroyed() && Date.now() >= quietUntil) rememberUnread(acc.id, notifier.unread.get(acc.id) || 0); }, left + 500);
  });
  wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 是被新的加载打断，不算错误
    failed = true;
    notifier.hold(acc.id); // 线路不通、等着重试：这期间标题里的数字没了不算读掉
    console.warn(`账号 ${acc.id} 页面加载失败：${code} ${desc}`);
    const token = {};
    failToken = token;
    portProbeFor(acc, desc).then((port) => {
      // 探端口期间又开始了新的加载（重试、换代理）或者这个号已经关了：这次结果作废
      if (failToken !== token || wc.isDestroyed() || views.get(acc.id)?.webContents !== wc) return;
      if (port) console.warn(`账号 ${acc.id} 的 ${port.port} 端口：${port.open ? (port.socks ? '开着，节点不通' : '开着，但不是 socks5') : '没开'}`);
      setProblem(acc.id, loadProblem(acc, code, desc, port));
      scheduleRetry(acc.id);
    });
  });
  // Ctrl + 鼠标滚轮（或触控板缩放手势）：和快捷键走同一条路，记下的比例和顶栏一直对得上
  wc.on('zoom-changed', (_e, dir) => { if (!locked) stepZoom(acc.id, dir === 'in' ? 1 : -1); });
  wc.on('did-finish-load', () => {
    hangGuard.resetHang(acc.id);
    blindWatch.clearChatSignal(acc.id);
    // 每次加载完都按这个号记下的比例设一次（刷新、崩溃重建后也一样）
    applyZoom(acc);
    if (failed || applied.error) return;
    // 「页面一直空白」的提示要等页面真画出来才收起（watchBlank），外壳加载完不算
    if (problems.get(acc.id)?.blank) return;
    clearRetry(acc.id);
    if (problems.has(acc.id)) setProblem(acc.id, null);
  });
  // 页面进程崩溃后调试连接会断开，直接重建这个账号的视图，保证环境设置重新生效
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    if (!accounts.includes(acc) || isParked(acc) || views.get(acc.id) !== view) return;
    const verdict = hangGuard.onRenderProcessGone(acc.id, wc);
    if (verdict.action === 'ignore') return;
    const reason = String(details.reason).slice(0, 20);
    if (verdict.action === 'stop') {
      netEvent(acc.id, 'crash_stop', { detail: reason });
      console.warn(`账号 ${acc.id} 的页面进程 10 分钟内退出已达 ${verdict.count} 次（${details.reason}），停止自动重建`);
      if (views.get(acc.id) === view) destroyView(acc.id);
      setProblem(acc.id, {
        kind: 'crash',
        title: 'WhatsApp 页面反复出错，已停止自动刷新',
        short: '页面出错',
        text: '10 分钟内出错超过 3 次。点「重新刷新」再试一次；如果还是不行，点「打开日志文件夹」，最新的日志里记着出错原因。',
      });
      return;
    }
    if (verdict.wasHungKill) netEvent(acc.id, 'hung');
    else netEvent(acc.id, 'crash', { detail: reason });
    console.warn(`账号 ${acc.id} 的页面进程退出（${details.reason}），正在重建`);
    rebuilding.add(acc.id);
    setTimeout(async () => {
      try {
        // 这 1 秒里账号被删了、停用了，或视图已经被别处重建（比如保存了设置），就不再动它
        if (!accounts.includes(acc) || isParked(acc) || views.get(acc.id) !== view) return;
        destroyView(acc.id);
        await startAccount(acc);
        refresh();
      } finally {
        rebuilding.delete(acc.id);
      }
    }, 1000);
  });

  if (applied.error) {
    setProblem(acc.id, {
      kind: 'config',
      title: '代理设置有误，这个账号已暂停联网',
      short: '代理设置有误',
      text: `${errtext.hasChinese(applied.error) ? applied.error : '代理设置没能生效'}。为避免暴露真实 IP，这个账号暂时不联网，请修改代理。`,
      detail: errtext.hasChinese(applied.error) ? '' : applied.error,
      config: true,
    });
    return view;
  }
  try {
    await fingerprint.attach(wc);
  } catch (e) {
    if (isParked(acc) || !findAcc(acc.id) || viewBuildSeq.get(acc.id) !== mySeq || views.get(acc.id) !== view || wc.isDestroyed()) return;
    throw e;
  }
  if (isParked(acc) || !findAcc(acc.id) || viewBuildSeq.get(acc.id) !== mySeq || views.get(acc.id) !== view || wc.isDestroyed()) return;
  if (loadDelay) {
    pendingLoad.add(acc.id);
    setTimeout(() => {
      if (views.get(acc.id) === view) pendingLoad.delete(acc.id);
      if (!wc.isDestroyed()) wc.loadURL(WA_URL).catch(() => {});
    }, loadDelay);
  } else {
    wc.loadURL(WA_URL).catch(() => {}); // 失败由 did-fail-load 处理
  }
  return view;
}

function destroyView(id) {
  nextViewBuildSeq(id);
  if (typeof viewStarting !== 'undefined') viewStarting.delete(id);
  clearRetry(id);
  hangGuard.resetHang(id);
  netWatch.forget(id);
  blindWatch.forget(id);
  if (typeof syncProbe !== 'undefined') syncProbe?.abortAccount(id);
  if (typeof fullSync !== 'undefined') fullSync?.abortAccount(id);
  phoneRead.delete(id);
  blankCount.delete(id);
  loadStartedAt.delete(id);
  pendingLoad.delete(id);
  const view = views.get(id);
  if (!view) return;
  if (winAlive()) win.contentView.removeChildView(view);
  if (view.webContents.debugger.isAttached()) view.webContents.debugger.detach();
  view.webContents.close();
  views.delete(id);
}

// ---------- 轻量模式 ----------

// 每个轻量账号一把随机数据密钥，用系统钥匙串加密后存在 accounts.json 里
function newLiteKey() {
  if (!canEncrypt(safeStorage)) throw new Error('系统没有安全钥匙环，不能使用轻量模式');
  return safeStorage.encryptString(crypto.randomBytes(32).toString('hex')).toString('base64');
}

function liteKeyOf(acc) {
  if (!canEncrypt(safeStorage)) throw new Error('系统没有安全钥匙环');
  const hex = safeStorage.decryptString(Buffer.from(acc.liteKey, 'base64'));
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('密钥格式不对');
  return hex;
}

const LITE_SCHEMES = ['socks5', 'http', 'https'];

// 后台进程用的代理地址：socks5 一律用 socks5h（域名交给代理解析）；http 代理带上解密后的密码。
// 直连返回 ''，代理设置有误返回 null
function liteProxyUrl(acc) {
  const p = proxy.parse(acc.proxy);
  if (!p) return '';
  if (p.error || !LITE_SCHEMES.includes(p.scheme)) return null;
  if (p.scheme === 'socks5') return `socks5h://${p.host}:${p.port}`;
  const pass = proxy.decryptPassword(acc.proxyPassword) || p.password;
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(pass)}@` : '';
  return `${p.scheme}://${auth}${p.host}:${p.port}`;
}

function startLite(acc) {
  if (removing.has(acc.id)) return;
  const url = liteProxyUrl(acc);
  if (url === null) {
    setProblem(acc.id, {
      kind: 'config',
      title: '代理设置有误，这个账号已暂停联网',
      short: '代理设置有误',
      text: '轻量模式只支持 socks5 或 http 代理，代理设置有误时不会改用直连。请在编辑里改好代理并测试，或者清空代理改成直连。',
      config: true,
    });
    return;
  }
  let key;
  try { key = liteKeyOf(acc); } catch {
    setProblem(acc.id, {
      kind: 'authError',
      title: '读不出这个号的本机数据',
      short: '数据读不出',
      text: '这个号的加密密钥解不开，可能换了系统用户，或系统钥匙串被重置。只能删除这个号后重新添加、重新扫码。',
    });
    return;
  }
  liteStates.set(acc.id, { status: 'connecting', qr: null });
  liteHost.start(acc.id, { proxy: url, key, os: process.platform, crm: crmOn(acc) ? crmQueue.enable(acc.id) : 0 });
}

// 正在建页面的号：启动队列、切号按需加载与恢复可能同时启动同一个号，单飞共享同一在途 Promise
const viewStarting = new Map();
// 正在删、数据还没清完的号：清完以前不能再启动，不然账号没了页面还活着
const removing = new Set();
function startAccount(acc, loadDelay = 0) {
  if (isParked(acc) || removing.has(acc.id)) return Promise.resolve();
  if (acc.teamNeedsProxy) { problems.set(acc.id, { ...TEAM_PROXY_PROBLEM }); return Promise.resolve(); }
  if (isLite(acc)) { startLite(acc); return Promise.resolve(); }
  if (viewStarting.has(acc.id)) return viewStarting.get(acc.id);
  if (views.has(acc.id)) return Promise.resolve(views.get(acc.id));
  const p = createView(acc, loadDelay).finally(() => {
    if (viewStarting.get(acc.id) === p) viewStarting.delete(acc.id);
  });
  viewStarting.set(acc.id, p);
  return p;
}

// 主进程看到的轻量模式状态 → 侧栏和卡片里的提示
const LITE_PROBLEMS = {
  proxyDown: (acc) => ({
    title: '代理连不上，这个账号已暂停联网',
    short: '代理连不上',
    text: `${acc.name} 设置的线路 ${acc.proxy} 没有响应。轻量模式不会改用直连。请检查 Clash 是否在运行、端口是否正确。`,
    retrying: true,
  }),
  // 代理端口通，但 30 秒还没连上 WhatsApp（或连续失败 3 次）：多半是 Clash 当前节点挂了
  unreachable: (acc, { detail } = {}) => {
    const raw = detail ? `${detail}${acc.proxy ? `; ${acc.proxy}` : ''}` : '';
    if (!acc.proxy) {
      return {
        kind: 'network', // 直连号没有代理可改，用“连不上”的代码 N1
        title: `${acc.name}连不上 WhatsApp`,
        short: '连不上',
        text: '这个号是直连轻量号，用这台电脑自己的网络，不经过系统代理。可能是电脑没联网，或者要把 Clash 改成 TUN 模式。',
        detail: raw,
        retrying: true,
      };
    }
    const p = proxy.parse(acc.proxy);
    const ok = p && !p.error;
    const local = ok && errtext.isLocal(p.host);
    return {
      title: local ? `${acc.name}：Clash 当前节点不通` : `${acc.name}：代理连不上 WhatsApp`,
      short: '节点不通',
      text: local
        ? `Clash 开着，${p.port} 端口也能连上，但当前节点连不上 WhatsApp：在 Clash 里给这个端口换个节点，或者点「修改代理」换个端口。`
        : `代理${ok ? ` ${p.host}:${p.port}` : ''}能连上，但通过它连不上 WhatsApp，代理那边的网络可能有问题。可以点「修改代理」换一条线路。`,
      detail: raw,
      retrying: true,
    };
  },
  loggedOut: () => ({
    title: '这个号已退出登录',
    short: '已退出登录',
    text: '手机上移除了这台设备，或者登录已经失效。点「重新连接」会显示新的二维码，用手机重新扫码即可。',
  }),
  banned: () => ({
    title: 'WhatsApp 拒绝了这个号的连接',
    short: '被拒绝连接',
    text: '这个号可能被封了或被限制了，已停止自动重连。请先在手机上打开 WhatsApp 看看情况。',
  }),
  replaced: () => ({
    title: '这个号的轻量模式在别处连上了',
    short: '在别处连上',
    text: '同一份登录数据在别的地方连接了 WhatsApp，这里已断开，不再自动重连。确认没有别处在用后，点「重新连接」。',
  }),
  outdated: () => ({
    title: 'WhatsApp 拒绝了旧版本',
    short: '需要更新',
    text: 'WhatsApp 拒绝了当前的协议版本，已停止自动重连。请更新 WAswitch：到 设置 › 关于 检查更新。',
  }),
  authError: () => ({
    title: '这个号的本机数据读不出来',
    short: '数据读不出',
    text: '登录数据可能损坏了。为了安全没有自动清除。可以删除这个号后重新添加。',
  }),
  stuck: () => ({
    title: '连接反复失败，已停止重连',
    short: '连接失败',
    text: 'WhatsApp 连续几次用同样的原因断开（可能是登录数据失效）。点「重新连接」再试一次；如果还是不行，删除这个号后重新添加、重新扫码。',
  }),
  crashLoop: () => ({
    title: '轻量模式后台进程反复出错，已停止自动恢复',
    short: '后台出错',
    text: '10 分钟内出错超过 3 次。点「重新连接」再试一次；如果还是不行，点「打开日志文件夹」，最新的日志里记着出错原因。',
  }),
  crashed: () => ({
    title: '轻量模式后台进程意外退出',
    short: '后台出错',
    text: '正在自动恢复。如果反复出现，点「打开日志文件夹」，最新的日志里记着出错原因。',
    retrying: true,
  }),
};

// 用户正在看这个号的这个对话（窗口在前台）
function userIsReading(id, jid) {
  return !locked && !!win && !(typeof win.isDestroyed === 'function' && win.isDestroyed()) && id === activeId && page === 'account' && win.isVisible() && win.isFocused() && liteOpen.get(id) === jid && !problems.has(id);
}

// 轻量号连上后：以前存的译文记录里没有原文的，按本机聊天缓存在后台慢慢补（见 trfill.js）。每次运行每个号补一次
const liteFilled = new Set();
function fillOriginalsSoon(id) {
  if (liteFilled.has(id)) return;
  liteFilled.add(id);
  setTimeout(() => {
    const store = trIpc.trStore;
    const alive = () => !quitting && isLite(findAcc(id)) && liteStates.get(id)?.status === 'open';
    if (!store || !alive()) { liteFilled.delete(id); return; }
    fillLite({
      store,
      accId: id,
      jids: () => liteHost.chatJids(id),
      incoming: (jid) => liteHost.incomingTexts(id, jid),
      alive,
      onFill: (ck, k, text) => { if (trIpc.floatCore) trIpc.floatCore.fillText(id, ck, k, text); },
    }).then((n) => { if (n) console.log(`轻量号补上了 ${n} 条译文的原文`); }, (e) => console.warn(`补原文失败：${e.message}`))
      .finally(() => { if (!alive()) liteFilled.delete(id); }); // 补到一半断线了：下次连上再补
  }, 30000);
}

function bindLiteEvents() {
  liteHost.on('state', ({ id, status, qr, me, detail, fresh }) => {
    const acc = findAcc(id);
    if (!acc || !isLite(acc)) return;
    const prev = liteStates.get(id)?.status;
    liteStates.set(id, { status, qr: status === 'qr' ? qr : null, fresh: fresh !== false });
    // 断开、重连中：连上后推来的未读回到断开前的数不算新消息
    if (['connecting', 'reconnecting', 'proxyDown', 'unreachable', 'crashed'].includes(status)) notifier.hold(id);
    if (status === 'open') fillOriginalsSoon(id);
    if (status === 'open' && prev !== 'open') {
      liteOpenAt.set(id, Date.now());
      scheduleCrmBackfill(id);
    }
    if (status !== 'open') resetLiteBackfill(id);
    if (status === 'loggedOut' && crmQueue && (crmOn(acc) || keepQueue(acc))) crmQueue.rebackfill(id);
    if (status === 'loggedOut') { liteMe.delete(id); clearDetectedPhone(acc); } // 重新扫码的可能是另一个号
    if (status === 'open') { loginStates.set(id, 'logged_in'); noteLoggedIn(id, 'logged_in'); if (me) liteMe.set(id, me); setDetectedPhone(acc, waPage.parseWid(me)); }
    if (['qr', 'qrExpired', 'loggedOut'].includes(status)) loginStates.set(id, 'needs_qr');
    if (['qr', 'qrExpired', 'loggedOut'].includes(status)) aiReader.forget(id);
    if (['qr', 'qrExpired', 'loggedOut', 'banned', 'authError'].includes(status)) {
      liteUnreadChats.delete(id);
      notifier.update(acc, 0, { isActive: false });
      rememberUnread(id, 0);
    }
    const make = LITE_PROBLEMS[status];
    if (make) problems.set(id, { kind: status, ...make(acc, { detail: typeof detail === 'string' ? detail.slice(0, 300) : '' }) });
    else if (status === 'open' || status === 'qr') problems.delete(id);
    // 掉线、被封：不管有没有关通知都提醒
    if (prev !== status && status === 'loggedOut') notifier.notify(acc, '已退出登录，需要重新扫码。点这里打开这个号。');
    if (prev !== status && status === 'banned') notifier.notify(acc, 'WhatsApp 拒绝了这个号的连接，可能被封了。');
    if (prev !== status && status === 'banned') team?.recordEvent(acc, 'banned');
    if (prev !== status && status === 'stuck') notifier.notify(acc, '连接反复出错，已停止重连。点这里打开这个号重试。');
    refresh();
  });
  liteHost.on('history', ({ id }) => {
    const acc = findAcc(id);
    if (!isLite(acc) || !crmOn(acc) || !crmQueue?.needsBackfill(id)) return;
    if (liteStates.get(id)?.status === 'open') {
      if (!liteOpenAt.has(id)) liteOpenAt.set(id, Date.now());
      scheduleCrmBackfill(id);
    }
  });
  liteHost.on('unread', ({ id, count, chats }) => {
    const acc = findAcc(id);
    if (!acc) return;
    liteUnreadChats.set(id, Array.isArray(chats) ? chats : []);
    const isActive = id === activeId && page === 'account';
    const grew = count > (notifier.unread.get(id) || 0);
    // 软件刚打开时的第一次：涨回上次关掉前的未读数不算新消息（和网页号一样），不然重启后会把以前弹过的再弹一遍
    const baseline = notifier.unread.has(id) ? 0 : savedUnread(id);
    notifier.update(acc, count, { isActive, baseline });
    rememberUnread(id, count);
    // 未读对话数没变、但某个客户又发了一条：也弹（同一个客户合并成一张）
    if (!grew) notifier.recheck(acc, { isActive });
    pushState();
  });
  liteHost.on('view', (v) => {
    if (!findAcc(v.id)) return;
    liteViews.set(v.id, v);
    pushState();
    trIpc.liteChanged(v.id); // 面板“翻译”页马上显示新消息
  });
  liteHost.on('incoming', ({ id, jid }) => {
    notifier.lastNewAt = Date.now(); // 自动装更新要看 10 分钟内有没有新消息
    if (userIsReading(id, jid)) liteHost.read(id, jid);
  });
  liteHost.on('guard', () => { liteGuardHits += 1; });
  // 轻量号采集到的 CRM 消息：主进程再查一遍开关，只进本机加密队列
  liteHost.on('crm', ({ id, items, skipped }) => {
    const acc = findAcc(id);
    if (!crmOn(acc) || !isLite(acc)) return;
    for (const item of Array.isArray(items) ? items.slice(0, 500) : []) crmQueue.add(acc.id, item);
    if (Number.isInteger(skipped) && skipped > 0) crmQueue.skip(acc.id, Math.min(skipped, 500));
    // 客户刚发来的图片：马上排去识图
    liteImagesWant(acc, (Array.isArray(items) ? items.slice(0, 500) : []).filter((it) => it && !it.out && typeof it.imgJid === 'string' && it.imgJid)
      .map((it) => ({ mid: String(it.mid), peer: it.peer, at: it.at, text: it.text, jid: it.imgJid })));
  });
}

// 告诉后台进程现在在看哪个轻量账号、哪个对话（只有它会推送对话列表）
function syncLiteWatch() {
  if (!liteHost) return;
  const acc = accounts.find((a) => a.id === activeId);
  const id = page === 'account' && isLite(acc) ? acc.id : null;
  liteHost.setWatch(id, id ? liteOpen.get(id) || null : null);
}

function liteStateForShell() {
  const acc = accounts.find((a) => a.id === activeId);
  if (!isLite(acc)) return null;
  const st = liteStates.get(acc.id) || {};
  const view = liteViews.get(acc.id);
  return {
    id: acc.id,
    status: st.status || 'connecting',
    qr: st.qr || null,
    fresh: st.fresh !== false, // 这次启动后还没连上过：写“正在连接”，不写“连接断开”
    openJid: liteOpen.get(acc.id) || null,
    view: view ? { rev: view.rev, chats: view.chats, jid: view.jid, title: view.title, messages: view.messages } : null,
  };
}

// focus：用户自己切的号（点侧栏、Ctrl+数字、托盘或通知）才把键盘焦点交给新账号，切完就能直接打字。
// MCP 引起的切换不给焦点，免得用户打的字落到别的号里。
function activate(id, { focus = false } = {}) {
  if (activeId && activeId !== id) {
    crmReadWeb(activeId); // 切走前把这个号打开的对话再读一次
    // 切回来的号：等它的页面显示出来 1 秒后马上读一次，不用等下一轮
    if (id) setTimeout(() => crmReadWeb(id), CRM_SWITCH_READ_MS).unref?.();
  }
  activeId = id;
  crmIpc?.onAccountChange(id);
  peerClock?.poke(id);
  // 记住在看哪个号，下次启动直接打开它
  if (id && settings.lastAccountId !== id) { settings.lastAccountId = id; memory.saveSettings(settings); }
  if (!visibleAccounts().length) page = 'welcome';
  const acc = id ? findAcc(id) : null;
  if (acc && !loginLocked() && !acc.teamNeedsProxy && (isLite(acc) ? !liteStates.has(id) : !views.has(id))) {
    dropBootQueued(id);
    startAccount(acc, 0).then(() => { refresh(); if (focus && activeId === id) focusActive(); }, () => {});
  }
  refresh();
  if (focus) focusActive();
}

// 账号页面现在是不是显示着：当前号、在账号页、没出问题、没锁、未进入 426 必更新页（layout() 按这个显示或藏起）
function viewShown(id) {
  return page === 'account' && id === activeId && !problems.has(id) && !locked && !upgradeLocked();
}

// 藏着的账号页面一加载就会抢走键盘焦点（Cmd/Ctrl+C、打字都落到它上面），马上还回去（focus-guard.js）
const focusGuard = createFocusGuard({
  hidden: (wc) => {
    for (const [id, v] of views) if (v.webContents === wc) return !viewShown(id);
    return false;
  },
  windowFocused: () => winAlive() && win.isFocused(),
  focused: () => webContents.getFocusedWebContents(),
  fallback: () => focusActive(),
});

function focusActive() {
  const acc = findAcc(activeId);
  const view = views.get(activeId);
  // 锁着或进入 426 必更新页时只把焦点给界面（锁屏卡片），绝不给藏起来的账号页面
  if (!locked && !upgradeLocked() && page === 'account' && acc && !isLite(acc) && view && !problems.has(acc.id) && !view.webContents.isDestroyed()) view.webContents.focus();
  else if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.focus();
}

// ---------- MCP 的切换请求 ----------

// 窗口在前台、30 秒内按过键，或者正在编辑账号（可能有没保存的修改），都算用户正在用
function userBusy() {
  if (!winShown()) return false;
  if (page === 'editor') return true;
  return win.isFocused() && Date.now() - lastTypedAt < TYPING_MS;
}

// 横幅 30 秒没人点就自动消失，算忽略。MCP 工具不等用户回答，立刻返回“已询问”
const AI_ASK_MS = 30 * 1000;
let aiTimer = null;
function setAiRequest(req) {
  clearTimeout(aiTimer);
  aiRequest = req;
  if (req) aiTimer = setTimeout(() => { aiRequest = null; refresh(); }, AI_ASK_MS);
  refresh();
}

function aiAsk(req) {
  if (req.kind === 'switch' && !findAcc(req.id)) return 'done';
  if (userBusy()) {
    setAiRequest(req);
    return 'pending';
  }
  runAiRequest(req, false);
  // 窗口在托盘里：添加页已经开好，但用户看不见，告诉 AI 让用户打开窗口
  return req.kind === 'add' && winAlive() && !winShown() ? 'hidden' : 'done';
}

// byUser：用户在横幅里点了“切换”，可以把窗口拿到前台并给焦点。
// MCP 直接切的时候窗口保持原样：在后台就留在后台，不 show、不抢焦点
function runAiRequest(req, byUser) {
  if (byUser) notifier.showWindow();
  if (req.kind === 'switch') {
    if (!findAcc(req.id)) return;
    if (byUser) { userActivate(req.id); return; }
    page = 'account';
    activate(req.id, { focus: false });
  } else {
    openEditor(null, { name: req.name }, { focus: byUser });
  }
}

function aiRequestForShell() {
  if (!aiRequest) return null;
  if (aiRequest.kind === 'add') return { kind: 'add', name: aiRequest.name || '' };
  const acc = findAcc(aiRequest.id);
  return acc ? { kind: 'switch', name: acc.name } : null;
}

function showPage(next) {
  if (loginLocked()) return;
  if (page === 'account' && next !== 'account' && activeId) crmReadWeb(activeId);
  loginPrompted = true;
  loginAsked = false;
  page = next === 'account' && !visibleAccounts().length ? 'welcome' : next;
  refresh();
  focusActive();
  if (page === 'unreplied') {
    unrepliedPushIfChanged();
    urTr.kick();
  }
}

// prefill：新建账号时预填的名称（MCP 的 wa.addAccount 用）
let editorPrefill = null;
function openEditor(id, prefill = null, { focus = true } = {}) {
  if (loginLocked()) return;
  if (page === 'account' && activeId) crmReadWeb(activeId);
  loginPrompted = true;
  loginAsked = false;
  const acc = accounts.find((a) => a.id === id);
  editorPrefill = acc ? null : prefill;
  editorId = acc ? acc.id : null;
  editorColor = acc ? acc.color : nextColor();
  editorEmoji = acc ? acc.emoji : nextEmoji();
  editorNonce += 1;
  editorIpc.resetTest();
  editorDirty = false;
  page = 'editor';
  refresh();
  if (focus && win && !win.isDestroyed() && win.isFocused()) focusActive();
}

// 返回 'removed' | 'cancelled' | 'busy' | 'not_found'。timeoutMs：超时没人点就当取消（MCP 调用用）
// MCP 引起的确认框同一时间只弹一个（删除账号、允许 AI 软件共用）
async function removeAccount(id, { timeoutMs } = {}) {
  const acc = findAcc(id);
  if (!acc) return 'not_found';
  // 已经有一个确认框在等用户时，不再叠第二个；正在删的号不再删一遍
  if (activeConfirm || removing.has(id)) return 'busy';
  const abort = new AbortController();
  activeConfirm = { abort, accountIds: new Set([String(id)]) };
  const timer = timeoutMs ? setTimeout(() => abort.abort(), timeoutMs) : null;
  if (timeoutMs) notifier.showWindow();
  let response;
  try {
    if (!winAlive()) return 'cancelled';
    ({ response } = await askBox(win, {
      signal: abort.signal,
      type: 'warning',
      buttons: ['取消', '删除'],
      defaultId: 0,
      cancelId: 0,
      title: '删除账号',
      message: `删除「${acc.name}」？`,
      detail: `${isLite(acc)
        ? '会让手机「已关联的设备」里的这台设备退出（已连上时），并清除这个号在本机的全部数据（登录状态、聊天缓存、代理设置）。手机上的聊天记录不受影响。'
        : '注意：这不会让手机退出。删除后请在手机 WhatsApp › 设置 › 已关联的设备 里手动退出这台电脑。\n\n会清除这个号在本机的全部数据（登录状态、聊天缓存、代理设置），之后要重新扫码才能登录。手机上的聊天记录不受影响。'}${timeoutMs ? '\n\n这个请求来自 MCP 客户端（AI 助手）。' : ''}`,
    }));
  } finally {
    clearTimeout(timer);
    if (activeConfirm && activeConfirm.abort === abort) activeConfirm = null;
  }
  if (response !== 1 || abort.signal.aborted || uiPrivacyLocked()) return 'cancelled';
  if (!findAcc(id)) return 'not_found';
  removing.add(id);
  try {
    swAuthTracker.forgetAccount(id);
    hangGuard.forget(id);
    netWatch.forget(id);
    blindWatch.forget(id);
    if (typeof syncProbe !== 'undefined') syncProbe?.abortAccount(id);
    if (typeof fullSync !== 'undefined') fullSync?.onRemoveAccount(acc);
    dropBootQueued(id);
    const lite = isLite(acc);
    if (lite) await liteHost.logout(id); else destroyView(id);
    problems.delete(id);
    exitIps.delete(id);
    exitChanges.delete(id);
    loginStates.delete(id);
    liteStates.delete(id);
    liteViews.delete(id);
    liteUnreadChats.delete(id);
    liteOpen.delete(id);
    lastPeers.delete(id);
    resetLiteBackfill(id);
    manualFollowup.onRemoveAccount(id);
    urTr.dropAccount(id);
    urZoneDropAccount(id);
    followup.forget(id);
    aiReader.forget(id);
    notifier.forget(id);
    clearDownloadToast();
    chatNames().dropAccount(id);
    if (translator) translator.forgetAccount(id);
    if (trIpc.floatCore) trIpc.floatCore.forget(id);
    memoryManager.forget(id);
    avatars?.clear(id);
    if (!lite) await session.fromPartition(`persist:wa-${id}`).clearStorageData();
    if (team) team.forget(acc); // 来财那边坐席还在：记下来，同步时不再建回来
    const wasPrimary = acc.primary;
    accounts = accounts.filter((a) => a.id !== id);
    trIpc.forgetDrafts(id); // 号已经不在了：之后晚到的草稿不再收
    imageReader?.forget(id); // 识图的说明、付款信息也一样
    // 删掉主号后，第一个网页版账号自动成为主号
    const newPrimary = wasPrimary ? accounts.find((a) => a.mode === 'web') : null;
    if (newPrimary) newPrimary.primary = true;
    saveAccounts();
    primaryClash.delete(id);
    // 主号换了：轻量小号只在保存时和主号比过出口，在后台和新主号再比一次（和在编辑里换主号一样）
    if (newPrimary && accounts.some(isLite)) comparePrimary();
    // 删掉磁盘上的数据文件夹；文件还被占用时删不掉，下次启动会再清理
    const dir = lite ? liteDir(id) : partitionDir(id);
    if (dir) fs.rm(dir, { recursive: true, force: true }, (e) => { if (e) console.warn(`暂时删不掉账号 ${id} 的数据，下次启动再清理`); });
    if (page === 'editor' && editorId === id) page = 'account';
    if (aiRequest && aiRequest.id === id) setAiRequest(null);
    // 删的不是正在看的号：留在原来的号上（findAcc 找不到停着的号，那种照旧换到第一个）
    if (findAcc(activeId)) refresh(); else activate(visibleAccounts()[0]?.id ?? null);
    return 'removed';
  } finally {
    removing.delete(id);
  }
}

// 代理认证必须属于请求的 session；严禁向软件自身的后台/探测域名（laicrm.com/ipinfo.io）注入账号凭据。
// 无 webContents 的 Service Worker 请求优先按 details.pid 匹配各账号渲染进程 OS PID，再回退 swAuthTracker（含 CONNECT host:port）。
app.on('login', (event, webContents, details, authInfo, callback) => {
  if (!authInfo.isProxy) return;
  if (proxy.isSensitiveAuthTarget(details && details.url)) {
    event.preventDefault();
    callback();
    return;
  }
  let owners = [];
  if (!webContents) {
    const pid = details && Number.isInteger(details.pid) && details.pid > 0 ? details.pid : 0;
    if (pid && typeof views !== 'undefined') {
      for (const a of accounts) {
        if (isLite(a) || isParked(a)) continue;
        try {
          const wc = views.get(a.id)?.webContents;
          if (wc && !wc.isDestroyed() && typeof wc.getOSProcessId === 'function' && wc.getOSProcessId() === pid) {
            owners.push(a.id);
          }
        } catch { /* webContents 已销毁 */ }
      }
    }
    if (!owners.length && typeof swAuthTracker !== 'undefined') {
      owners = swAuthTracker.ownersFor(details && details.url);
    }
  }
  const candidates = accounts.filter((a) => !isLite(a) && !isParked(a)
    && (webContents
      ? session.fromPartition(`persist:wa-${a.id}`) === webContents.session
      : (!owners.length || owners.includes(a.id))));
  const credentials = proxy.credentialsFor(authInfo, candidates);
  event.preventDefault();
  if (credentials) callback(credentials.username, credentials.password);
  else callback();
});

// ---------- 设置 ----------

function applyLoginItem() {
  if (!canLoginItem) return;
  // 开机启动时带 --hidden，直接缩在托盘
  app.setLoginItemSettings({ openAtLogin: settings.openAtLogin, args: ['--hidden'] });
}

// 勿扰选了时长（只在 Mac 上：菜单栏图标、Dock 图标、侧栏右键账号，见 dnd.js）。hours 是 0 表示关掉
function setDndFor(hours) {
  if (!dnd.DND_HOURS.includes(hours) && hours !== 0) return;
  Object.assign(settings, dnd.dndPatch(hours));
  dndChanged();
}
function dndChanged() {
  memory.saveSettings(settings);
  popup.refresh();
  notifier.refresh();
  refreshDockMenu();
  scheduleDndEnd();
  refresh();
}
// 限时的勿扰到点自动关。每 30 秒看一次，电脑睡眠醒来时也看（睡眠期间定时器不走）
let dndTimer = null;
function scheduleDndEnd() {
  clearInterval(dndTimer);
  dndTimer = null;
  if (!settings.popupDnd || !(settings.popupDndUntil > 0)) return;
  dndTimer = setInterval(checkDndEnd, 30 * 1000);
}
function checkDndEnd() {
  if (dnd.dndExpired(settings)) setDndFor(0);
}
// Mac 的 Dock 图标右键菜单：勿扰
function refreshDockMenu() {
  if (process.platform !== 'darwin' || !app.dock) return;
  app.dock.setMenu(Menu.buildFromTemplate([dndMenuItem({ settings, set: setDndFor })]));
}

function setSetting(key, value) {
  if (key === 'recycleMB') {
    if (value !== 0 && !memory.RECYCLE_CHOICES.includes(value)) return;
  } else if (key === 'capMB') {
    if (!memory.CAP_CHOICES.includes(value)) return;
  } else if (['autoRecycle', 'lowMemoryMode', 'closeToTray', 'openAtLogin', 'sidebarCollapsed', 'showUpdateButton', 'popupSound', 'popupDnd', 'popupLater', 'popupGroups'].includes(key)) {
    if (typeof value !== 'boolean') return;
  } else if (key === 'lockMinutes') {
    if (!memory.LOCK_CHOICES.includes(value)) return;
  } else if (key === 'popupSeconds') {
    if (!memory.POPUP_SECONDS.includes(value)) return;
  } else {
    return;
  }
  settings[key] = value;
  if (key === 'recycleMB' && value > 0) settings.recycleLastMB = value; // 关掉再打开时沿用
  memory.saveSettings(settings);
  if (key === 'openAtLogin') applyLoginItem();
  if (key === 'popupLater' && !value) notifier.cancelLater(); // 关掉：已经点过“稍后”的也不再弹
  if (key === 'popupGroups' && !value) notifier.dropGroups(); // 关掉：清掉群聊的稍后提醒并收掉当前群聊卡片
  // 设置里的勿扰开关：不限时，要手动关
  if (key === 'popupDnd') { settings.popupDndUntil = 0; dndChanged(); return; }
  if (key.startsWith('popup')) popup.refresh();
  notifier.refresh();
  refresh();
}

// 重启 WAswitch：走正常退出流程（轻量模式后台先写盘），再重新打开
async function relaunchApp() {
  // 有下好的更新：退出时 electron-updater 会静默装但装完不重新打开，所以直接走更新安装（装完自动打开）
  if (updater && await updater.restartWithUpdate()) return;
  const args = process.argv.slice(1).filter((a) => typeof a === 'string' && !a.startsWith('--crashed-at=') && a !== '--hidden' && a !== '--updated');
  app.relaunch({ args });
  quitting = true;
  app.quit();
}

// ---------- 编辑页没保存就离开 ----------

let editorDirty = false; // 编辑页有没有改过（界面告诉主进程）

// 用户要离开编辑页时：有改动先问一句。返回 true 表示可以离开
async function confirmLeaveEditor() {
  if (page !== 'editor' || !editorDirty) return true;
  if (!winAlive()) return false;
  const { response } = await askBox(win, {
    type: 'question',
    buttons: ['继续编辑', '放弃修改'],
    defaultId: 0,
    cancelId: 0,
    message: '放弃还没保存的修改？',
    detail: '编辑账号页里的修改还没有保存。',
  });
  if (response !== 1) return false;
  editorDirty = false;
  return true;
}

// 用户自己切号（侧栏、Ctrl+数字、托盘、通知）：编辑页有改动先问，再切过去并给焦点
async function userActivate(id) {
  if (!findAcc(id) || !(await confirmLeaveEditor())) return;
  page = 'account';
  activate(id, { focus: true });
}

// ---------- 快捷键和菜单 ----------

// Ctrl/Cmd + 1–9 切换账号。只在 WAswitch 窗口有焦点时生效，不抢其他软件的快捷键。
app.on('web-contents-created', (_e, wc) => {
  wc.on('before-input-event', (event, input) => {
    // 只管主窗口（软件界面和各账号页面）；MCP 设置窗口里按 Ctrl+数字不切号
    const inMain = (shellView && wc === shellView.webContents) || [...views.values()].some((v) => v.webContents === wc);
    if (!inMain) return;
    if (aiPages.byAi(wc)) return; // AI 按的键：不算用户在打字，也不触发快捷键
    if (input.type === 'keyDown') lastTypedAt = Date.now();
    if (input.type !== 'keyDown' || input.alt) return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    // 登录锁或 426 必更新锁屏期间拦截切号、锁屏、工作台与缩放快捷键
    if (mod && (loginLocked() || upgradeLocked())) {
      const k = String(input.key || '').toLowerCase();
      if ((input.shift && k === 'k') || (!input.shift && (k === 'l' || /^[1-9]$/.test(k))) || ['=', '+', '-', '_', '0'].includes(k)) {
        event.preventDefault();
        return;
      }
    }
    // Ctrl + = / - / 0（Mac 用 Cmd）：缩放当前网页版号，只在账号页面里按才算
    if (mod && page === 'account' && !locked && ['=', '+', '-', '_', '0'].includes(input.key)) {
      const acc = findAcc(activeId);
      if (acc && !isLite(acc)) {
        event.preventDefault();
        stepZoom(acc.id, input.key === '0' ? 0 : input.key === '-' || input.key === '_' ? -1 : 1);
      }
      return;
    }
    // Ctrl+Shift+K（Mac 是 Cmd+Shift+K）：打开/收起右侧的工作台
    if (mod && input.shift && input.key.toLowerCase() === 'k') {
      event.preventDefault();
      togglePanel();
      return;
    }
    if (input.shift) return;
    // Ctrl+L（Mac 是 Cmd+L）：立即锁定聊天
    if (mod && input.key.toLowerCase() === 'l') {
      event.preventDefault();
      setLocked(true);
      return;
    }
    if (!mod || !/^[1-9]$/.test(input.key)) return;
    const acc = displayOrder()[Number(input.key) - 1];
    if (!acc) return;
    event.preventDefault();
    userActivate(acc.id);
  });
});

function setupMenu() {
  if (process.platform === 'darwin') {
    // macOS 需要“编辑”菜单，Cmd+C / Cmd+V 才能用
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  } else {
    // Windows 不显示菜单栏（默认菜单里有开发者工具），复制粘贴照常可用
    Menu.setApplicationMenu(null);
  }
}

// ---------- 自动更新 ----------

// 在托盘里自动装更新时留个记号，装完重启后直接回到托盘（15 分钟内有效）
const updateMarker = () => path.join(app.getPath('userData'), 'update-relaunch-hidden');
function takeUpdateMarker() {
  try {
    const at = Number(fs.readFileSync(updateMarker(), 'utf8'));
    fs.rmSync(updateMarker(), { force: true });
    return Date.now() - at < 15 * 60 * 1000;
  } catch { return false; }
}

const QUIET_MS = 10 * 60 * 1000; // 10 分钟内有新消息就不自动装
const rebuilding = new Set(); // 页面进程崩溃后正在重建的账号
const webLoadedAt = new Map(); // 网页版账号最近一次页面加载完的时间
let updater = null;

// 软件手上有没有事（有就返回原因）：没点按钮的自动更新、搬数据重启前都要等这些做完
function updateWorkReason() {
  if (pendingLoad.size || bootQueued.size || [...views.values()].some((v) => !v.webContents.isDestroyed() && v.webContents.isLoading())) return '有页面在加载';
  // 网页版停在二维码页、且 10 分钟内刚加载过：可能有人正要扫码。长期掉线的号不挡更新
  if (accounts.some((a) => !isLite(a) && loginStates.get(a.id) === 'needs_qr' && Date.now() - (webLoadedAt.get(a.id) || 0) < QUIET_MS)) return '有网页版账号在等扫码';
  if (rebuilding.size) return '有页面在重建';
  if (liteHost && liteHost.busy()) return '有消息在发';
  if (clearingCache || Boolean(activeConfirm)) return '正在操作';
  if (aiBusy()) return 'AI 正在操作';
  return null;
}

// 搬数据到 D 盘（maybeMoveData）的时机：窗口缩在托盘、没有未读、10 分钟内没有新消息、手上没事；不能时返回原因（只记日志用）
function updateIdleReason() {
  if (!winAlive() || winShown()) return '窗口开着';
  if (win.isVisible()) return '窗口最小化但没缩到托盘';
  if (notifier.total() > 0) return '有未读';
  if (Date.now() - notifier.lastNewAt < QUIET_MS) return '10 分钟内有新消息';
  if (accounts.some((a) => isLite(a) && ['connecting', 'qr'].includes(liteStates.get(a.id)?.status || 'connecting'))) return '有轻量账号在登录或扫码';
  return updateWorkReason();
}

// 没点任何按钮时自动装更新的时机：人不在（窗口缩在托盘，或整台电脑 AWAY_S 秒没有键盘鼠标操作）、软件手上没事。
// 有没有未读、有没有新消息不管（重启十几秒，消息不会丢）。不用 idleSeconds()：它把“窗口没焦点”也算空闲，
// 用户在别的软件里打字时会被重启的窗口抢走焦点
const AWAY_S = 5 * 60;
function updateAwayReason() {
  if (!winAlive()) return '窗口还没建好';
  if (win.isVisible() && powerMonitor.getSystemIdleTime() < AWAY_S) return '有人在用电脑';
  // 没在运行的号（停着、待填代理、读不出密钥）没有状态，不挡更新
  if (accounts.some((a) => isLite(a) && ['connecting', 'qr'].includes(liteStates.get(a.id)?.status))) return '有轻量账号在登录或扫码';
  if (page === 'editor') return '正在编辑账号';
  return updateWorkReason();
}

// 用户点了更新、已经下好：会打断手上操作的几项窗口开不开都要等；
// 窗口开着时，30 秒内打过字、在编辑账号也先等
function updateBusyReason() {
  if (liteHost && liteHost.busy()) return '有消息在发';
  if (accounts.some((a) => isLite(a) && liteStates.get(a.id)?.status === 'qr')) return '有账号在扫码';
  // 网页版停在二维码页、且 10 分钟内刚加载过：可能有人正要扫码。长期掉线的号不挡更新
  if (accounts.some((a) => !isLite(a) && loginStates.get(a.id) === 'needs_qr' && Date.now() - (webLoadedAt.get(a.id) || 0) < QUIET_MS)) return '有账号在扫码';
  if (pendingLoad.size || bootQueued.size || [...views.values()].some((v) => !v.webContents.isDestroyed() && v.webContents.isLoading())) return '有页面在加载';
  if (rebuilding.size) return '有页面在重建';
  if (Boolean(activeConfirm) || clearingCache) return '正在操作';
  if (aiDoing) return 'AI 正在操作';
  if (!winShown()) return null;
  if (page === 'editor') return '正在编辑账号';
  if (Date.now() - lastTypedAt < TYPING_MS) return '正在打字';
  return null;
}

function setupUpdater() {
  updater = new Updater({
    onChange: () => { notifier.refresh(); pushState(); },
    idleReason: updateAwayReason,
    busyReason: updateBusyReason,
    beforeInstall: async () => {
      if (runOwned) {
        installingVersion = (updater && updater.state.version) || 'unknown';
        logUpload.markRun({ file: runFile, pid: process.pid, version: app.getVersion(), now: Date.now(), installing: installingVersion });
      }
      if (!winAlive() || !win.isVisible()) fs.writeFileSync(updateMarker(), String(Date.now()));
      quitting = true;
      // 和正常退出一样，先让轻量模式后台进程把凭据和聊天缓存写盘
      if (liteHost && liteHost.running() && !liteFlushed) {
        await liteHost.shutdown().catch(() => {});
        liteFlushed = true;
      }
    },
    // 没装成：取消退出状态、删掉回托盘记号、重新连上轻量账号，软件继续正常收消息
    installFailed: async () => {
      quitting = false;
      // 退出时已经删掉的运行记号补回来
      installingVersion = '';
      if (runOwned) logUpload.markRun({ file: runFile, pid: process.pid, version: app.getVersion(), now: Date.now() });
      liteFlushed = false;
      fs.rmSync(updateMarker(), { force: true });
      if (liteHost) {
        liteHost.resume();
        for (const acc of visibleAccounts().filter(isLite)) startAccount(acc); // 停着的号不重连，待填代理的号也不联网
      }
      refresh();
    },
    notify: (title, body, onClick) => notifier.notifyApp(title, body, onClick),
    // 更新从来财下，带团队登录的设备令牌；没登录团队时是空的，不检查
    deviceToken: () => (team ? team.tokenPlain() : ''),
    upgradeRequired: () => !!(team && team.upgradeRequired),
    // 下载卡住、安装没启动或没装成：传一份运行日志（同一个新版本、同一种失败只传一次）。检查失败（没网、后台出错）不传
    onFail: (info) => {
      const key = logUpload.updateFailKey(info, app.getVersion());
      if (key) logUploader?.trigger('update_failed', key).catch(() => {});
    },
  });
  updater.start();
  setInterval(maybeMoveData, 10 * 60 * 1000).unref?.();
}

// 老电脑：账号数据还在 C 盘、D:\WAswitch 能用。等空闲（updateIdleReason：窗口在托盘、没有未读、10 分钟没新消息……），
// 带 --move-data 重启自己去搬（见 datadir.move），搬完隐藏重启回托盘。每次至少隔 24 小时，最多试 3 次
function maybeMoveData() {
  if (quitting || process.uptime() < 15 * 60) return;
  // 有更新在下载或等着装：先让更新装完
  if (updateIdleReason() || !updater || updater.installing || ['downloading', 'downloaded'].includes(updater.state.status)) return;
  if (!datadir.shouldMove(dataStart)) return;
  const before = datadir.readState(dataStart.home).tries;
  datadir.noteAttempt(dataStart.home);
  if (datadir.readState(dataStart.home).tries === before) return; // 记不下来就不搬，免得反复重启
  console.log('空闲，重启一次把账号数据搬到 D 盘');
  const args = process.argv.slice(1).filter((a) => !a.startsWith('--crash-history=') && !a.startsWith('--crashed-at=') && !a.startsWith('--move-data') && a !== '--hidden' && a !== '--updated');
  app.relaunch({ args: [...args, `--move-data=${process.pid}`, '--hidden'] });
  quitting = true;
  app.quit();
}

// ---------- 启动 ----------

app.on('second-instance', () => notifier.showWindow());

// ---------- 团队模式 ----------
// ---------- 同步到 CRM：采集到本机加密队列，每 2 分钟传到来财 ----------
// 只有团队号（登录后本机的号都自动加入团队）、号没停着、系统能真加密时才采集
let crmQueue = null;
let crmTimer = null;
let crmUploader = null;
const CRM_UPLOAD_MS = 2 * 60 * 1000;
const CRM_READ_MS = 15 * 1000; // 定时器每 15 秒一轮；各号多久读一次见 crm/web.js 的 dueReads
const CRM_SWITCH_READ_MS = 1000;
const CRM_READ_STEP_MS = 5000; // 一次读最多等这么久：主进程卡过以后页面可能停在空地址上，脚本永远等不到回音
const CRM_BACKFILL_DAYS_MS = 30 * 24 * 3600 * 1000;
const CRM_BACKFILL_WAIT_MS = 2 * 60 * 1000; // 轻量号连上后等 2 分钟（手机把最近的聊天同步过来）再补传
const liteOpenAt = new Map(); // 轻量号这次连上的时间
const crmBackfilling = new Set();
const crmBackfillGen = new Map(); // 离开 open / loggedOut 时递增，防止旧在途回补误标新会话
const crmBackfillTimers = new Map(); // 连上且需回补时，满 CRM_BACKFILL_WAIT_MS 后主动触发回补
function clearCrmBackfillTimer(id) {
  const t = crmBackfillTimers.get(id);
  if (t) { clearTimeout(t); crmBackfillTimers.delete(id); }
}
function resetLiteBackfill(id) {
  liteOpenAt.delete(id);
  clearCrmBackfillTimer(id);
  crmBackfilling.delete(id);
  crmBackfillGen.set(id, (crmBackfillGen.get(id) || 0) + 1);
}
function scheduleCrmBackfill(id) {
  clearCrmBackfillTimer(id);
  const acc = findAcc(id);
  if (!isLite(acc) || !crmOn(acc) || !crmQueue?.needsBackfill(id) || !liteOpenAt.has(id)) return;
  const wait = Math.max(0, CRM_BACKFILL_WAIT_MS - (Date.now() - liteOpenAt.get(id)));
  const t = setTimeout(() => { crmBackfillTimers.delete(id); crmBackfill(); }, wait);
  t.unref?.();
  crmBackfillTimers.set(id, t);
}
// 重新加入的号（换了设备、换了后台，teamRejoin）：来财知道它自己的号码以后才采集和上传（来财靠号码在电脑之间去重）；426 必更新锁屏期间暂停采集上传
const crmOn = (acc) => !!(acc && crmQueue && team && team.enrolled() && !(typeof upgradeLocked === 'function' && upgradeLocked()) && acc.teamId && acc.teamCrm && !acc.teamRejoin && !isParked(acc) && crmQueue.canEncrypt());
// 不该采集的号：停止采集。号被收回、不再同步、删号、换人登录：连队列和去重表一起删（keepQueue）；
// 电脑被停用、登录失效、退出登录、号暂时停着、同一个人重新加入：队列留着，重新登录后接着传
function crmReconcile() {
  if (!crmQueue) return;
  for (const id of crmQueue.enabledIds()) {
    const acc = accounts.find((a) => a.id === id);
    if (crmOn(acc)) continue;
    if (liteHost) liteHost.setCrm(id, 0);
    if (keepQueue(acc)) continue;
    crmQueue.purge(id);
    crmWebReader.forget(id);
  }
  let rebackfilled = false;
  for (const acc of accounts) {
    if (!crmOn(acc)) continue;
    // 重新加入、队列留着的号：再补传一次（重新加入前这段时间的消息），来财去重；记下已经补过，重启后不再补
    if (acc.teamRebackfill) { crmQueue.rebackfill(acc.id); delete acc.teamRebackfill; rebackfilled = true; }
    const since = crmQueue.enable(acc.id);
    if (isLite(acc) && liteHost) {
      liteHost.setCrm(acc.id, since);
      if (typeof liteOpenAt !== 'undefined' && typeof scheduleCrmBackfill === 'function' && liteOpenAt.has(acc.id) && crmQueue.needsBackfill(acc.id)) {
        scheduleCrmBackfill(acc.id);
      }
    }
  }
  if (rebackfilled) saveAccounts();
  if (typeof fullSync !== 'undefined') fullSync?.reconcileAccounts();
}
// 网页版号：每个号读各自打开着的那个对话的最后 50 条（只读，不点、不滚动、不改已读）。
// 员工正在看的号每 15 秒读一次；后台号，和窗口最小化、藏到托盘、在设置等别的页面、锁着时，每 60 秒（crm/web.js 的 dueReads）。
// 切换号时切走的和切回的各马上读一次。后台号的页面照常收消息、照常更新（待回复每分钟读后台号的对话列表也是这样）。
// 被内存回收刷新过的号没有打开的对话，读不到就跳过，等员工再点开
const crmReadAt = new Map(); // 号 -> 上次开始读的时间
const crmReading = new Set(); // 正在读的号：上一次没读完不再读
const crmLookingId = () => (page === 'account' && !locked && win && !(typeof win.isDestroyed === 'function' && win.isDestroyed()) && win.isVisible() && !win.isMinimized() ? activeId : null);
async function crmReadWeb(id) {
  const acc = findAcc(id);
  if (!crmOn(acc) || isLite(acc) || problems.has(acc.id) || crmReading.has(acc.id)) return;
  const view = views.get(acc.id);
  if (!view || pendingLoad.has(acc.id)) return;
  const wc = view.webContents;
  if (wc.isDestroyed() || wc.isLoading() || !isWhatsAppUrl(wc.getURL())) return;
  const looking = crmLookingId() === acc.id;
  crmReading.add(acc.id);
  crmReadAt.set(acc.id, Date.now());
  try {
    // 先取走切走前存下的几份（wa-page.js 的 takeChatSnaps：发完马上切到别的对话，旧对话的消息页面上已经没有了），
    // 再读打开着的对话的最后 50 条。同一条消息读到几次只进一次队列
    // 超时、出错时这几份没确认（done），下次再取
    const snaps = await withTimeout(waPage.takeChatSnaps(wc), CRM_READ_STEP_MS, null);
    const reads = snaps ? [...snaps.reads] : [];
    const r = await withTimeout(waPage.readOpenChat(wc, { max: waPage.MAX_MSGS_LIMIT, pic: looking }), CRM_READ_STEP_MS, null); // 最后 50 条
    if (r && r.ok) reads.push(r);
    let n = 0;
    let livePeer = ''; // 打开着的这个对话是哪个号码（切走前存下的几份不算）
    for (const x of reads) {
      if (!crmOn(acc)) return;
      // 对方是隐私编号（@lid）或新版页面的编号里没有对方：按这次读到的对话编号和标题查号码（查到的记一会儿）。
      // 查不到时这些消息跳过计数，不会没有号码或者用错号码
      // 编号认不出时，只有断定是和标题那个人的单聊（oneToOne）才按标题找联系人的号码
      const got = await crmWeb.collectRead({
        accId: acc.id, r: x, reader: crmWebReader, queue: crmQueue,
        peerNumber: (peer) => withTimeout(webPeerNumber(wc, acc.id, peer), CRM_READ_STEP_MS, ''),
        still: () => crmOn(acc),
      });
      n += got.n;
      webImagesWant(acc, wc, got.images);
      if (x === r) livePeer = got.peer;
    }
    if (snaps) snaps.done();
    // 客户头像：读之前、读完都在看这个号才算。不等它，出错也不影响上面的采集（crm/avatar.js）
    if (avatars) {
      if (looking && r && r.ok && crmLookingId() === acc.id) avatars.see(acc.id, livePeer, r.pic);
      else avatars.miss(acc.id);
    }
    // 不在看的号读到了新消息：日志里记个数（没有名字、号码和内容），用来确认后台读得到
    if (n && !looking) console.log(`CRM 后台读到 ${acc.id}: ${n} 条进队列`);
  } finally {
    crmReading.delete(acc.id);
  }
}
// 每个对话读到过哪些消息（只在内存里）：读不出时间的旧消息不收、跳过的只算一次
const crmWebReader = new crmWeb.WebReader();

// ---- 识图：把读到的客户图片排给 imageReader（见 image-read.js）----
// 只给在同步到来财的号（crmOn）：来财按团队号、对方号码、消息编号对上聊天记录里的那一条。没登录团队不排
const imageOn = (acc) => !!imageReader && !!translator && !!translator.cloud() && crmOn(acc);
// 网页号：crmReadWeb 读到的图片（crm/web.js 的 imageItems），下载走这个号自己的会话。
// 页面上读不出时间的，查到存储里的时间后补进上传队列（queueImage），来财才有这一条、看得到说明
function webImagesWant(acc, wc, items) {
  if (!Array.isArray(items) || !items.length || !imageOn(acc)) return;
  const ses = session.fromPartition(`persist:wa-${acc.id}`);
  imageReader.want(items.map((it) => ({
    accId: acc.id, k: imgKeyOf(it.mid), teamId: acc.teamId, peer: it.peer, at: it.at, caption: it.caption,
    get: () => (wc.isDestroyed() ? Promise.resolve({ kind: 'loading' }) : webImage.fetchImage(wc, (url, o) => ses.fetch(url, o), it.dataId, {
      accId: acc.id, since: Date.now() - 31 * 24 * 3600 * 1000,
      onTime: (at) => { if (crmOn(acc)) crmWeb.queueImage(crmQueue, acc.id, it, at); },
    })),
  })));
}
// 轻量号：后台进程下载（只在内存里）。没有下载信息（这个版本以前收到的）、地址不是 WhatsApp 的、文件不对、太大：算读不到，不再试
const LITE_LABEL_IMG = /^\[图片\]\s*/;
const liteImageGet = (id, jid, mid) => () => liteHost.image(id, jid, mid).then(
  (u8) => { const data = Buffer.from(u8); if (u8 && u8.fill) u8.fill(0); return { ok: true, data }; },
  (e) => ({ kind: /找不到/.test(String(e && e.message)) ? 'nomedia' : /地址不对|文件不对|太大/.test(String(e && e.message)) ? 'badfile' : 'network' }),
);
function liteImagesWant(acc, list) {
  if (!liteHost || !imageOn(acc) || !Array.isArray(list) || !list.length) return;
  imageReader.want(list.map((x) => ({
    accId: acc.id, k: imgKeyOf(x.mid), teamId: acc.teamId, peer: x.peer, at: x.at, caption: String(x.text || '').replace(LITE_LABEL_IMG, ''),
    get: liteImageGet(acc.id, x.jid, x.mid),
  })));
}
// 轻量号读到打开的对话（翻译那边每次读到时调）：单聊里还没识图的客户图片，查到号码后排进去
async function liteChatImages(id, jid, msgs) {
  const acc = findAcc(id);
  if (!isLite(acc) || !imageOn(acc) || !/@(?:s\.whatsapp\.net|lid)$/.test(String(jid || ''))) return;
  const since = Date.now() - 31 * 24 * 3600 * 1000;
  const fresh = (Array.isArray(msgs) ? msgs : []).filter((m) => m && m.img === 1 && !m.out && m.raw && m.t && m.t.at > since
    && imageReader.open(id, imgKeyOf(m.id)));
  if (!fresh.length) return;
  const peer = await withTimeout(liteHost.peerNumber(id, jid), 5000, '');
  if (!/^\d{6,20}$/.test(String(peer || ''))) return;
  liteImagesWant(acc, fresh.map((m) => ({ mid: String(m.raw), peer, at: m.t.at, text: m.text, jid })));
}
// 「AI 回复」写之前：网页号先读一次对话把图片排进去，再等这几张看完（最多 ms 毫秒）
async function imageKick(id, keys, ms) {
  const acc = findAcc(id);
  if (!imageOn(acc)) return false;
  if (!isLite(acc)) await withTimeout(crmReadWeb(id), 4000, null);
  return imageReader.idle(id, keys, ms);
}

// 轻量号第一次开始采集（或这个版本第一次运行时已经在采集）：把本机缓存里最近 30 天的单聊补传一次。
// 号要连着、连上满 2 分钟；拿不到（没在运行、超时）就下一轮再试。网页版的号只看得到打开的对话，不补传
function crmBackfill() {
  if (!crmQueue || !liteHost) return;
  for (const acc of accounts) {
    if (!isLite(acc) || !crmOn(acc) || !crmQueue.needsBackfill(acc.id) || crmBackfilling.has(acc.id)) continue;
    const openAt = liteOpenAt.get(acc.id);
    if (!openAt || Date.now() - openAt < CRM_BACKFILL_WAIT_MS) continue;
    const gen = crmBackfillGen.get(acc.id) || 0;
    crmBackfilling.add(acc.id);
    liteHost.crmBackfill(acc.id, Date.now() - CRM_BACKFILL_DAYS_MS).then((r) => {
      if ((crmBackfillGen.get(acc.id) || 0) !== gen || liteOpenAt.get(acc.id) !== openAt) return;
      if (!r || !Array.isArray(r.items) || !crmOn(acc) || !crmQueue.needsBackfill(acc.id)) return;
      let n = 0;
      for (const item of r.items) if (crmQueue.add(acc.id, item, { backfill: true })) n += 1;
      if (Number.isInteger(r.skipped) && r.skipped > 0) crmQueue.skip(acc.id, r.skipped);
      crmQueue.markBackfilled(acc.id);
      console.log(`轻量号 ${acc.id} 补传最近 30 天的聊天：${n} 条进队列`);
    }, (e) => console.warn(`轻量号 ${acc.id} 补传没成功：${e.message}`)).finally(() => {
      if ((crmBackfillGen.get(acc.id) || 0) === gen) crmBackfilling.delete(acc.id);
    });
  }
}

// 后台是“提示登录”、还没登录：这次打开软件提示一次登录页（可以点“稍后”）
const loginPromptWanted = () => !!team && !loginPrompted && team.policy() === 'optional' && team.loginState() === 'none';
const loginPageWanted = () => !!team && team.loginState() !== 'ok' && loginAsked;
// 该提示就提示（每次打开软件最多一次）：之后点“稍后”或去别的页面都算看过了
function promptLogin() {
  if (!loginPromptWanted()) return false;
  loginPrompted = true;
  loginAsked = true;
  return true;
}

// 锁没锁变了：锁上就把所有号停掉（轻量号先写盘，数据都不删），显示登录页；解开就照常启动全部账号
async function checkLoginLock() {
  if (!team) return;
  const now = loginLocked();
  if (now === loginWasLocked) return;
  loginWasLocked = now;
  if (now) {
    console.warn('团队后台要求登录：所有账号停下，显示登录页');
    if (typeof syncProbe !== 'undefined') syncProbe?.abortAll();
    if (typeof fullSync !== 'undefined') fullSync?.abortAll();
    cancelBootByGen();
    abortConfirm();
    closeContextMenu();
    haltAi();
    undoSlot.clear();
    clearDownloadToast();
    searchReset(); shelfClose();
    mcpModule?.closeSettings();
    paymentNotify?.reset();
    crmIpc?.reset(); avatars?.clear();
    urTr.clear();
    urZoneMemo.clear();
    for (const acc of accounts) parkAccount(acc);
    setAiRequest(null);
    page = 'login';
    popup.refresh();
    refresh();
    notifier.refresh();
    // 缩在托盘里（开机自启）时账号已经全停了，不弹出来谁也不知道要登录
    if (winAlive() && !winShown()) notifier.showWindow();
    return;
  }
  console.log('已登录：启动账号');
  paymentNotify?.sync();
  page = visibleAccounts().length ? 'account' : 'welcome';
  activeId = (findAcc(settings.lastAccountId) || visibleAccounts()[0])?.id ?? null;
  popup.refresh();
  refresh();
  notifier.refresh();
  const order = visibleAccounts().sort((a, b) => (b.id === activeId) - (a.id === activeId));
  runBootQueue(order, { checkAbort: () => loginLocked(), hiddenStart: false })
    .catch((e) => console.warn(`解锁启动队列出错：${e && e.message}`));
}

function onUpgradeRequired() {
  if (team && team.tokenPlain()) updater?.checkForUpgrade();
}

// 换了人登录：AI 操作记录和「允许过哪些 AI 软件」都不留给下一个人。AI 接口没加载时（开关关着）也要清，所以直接改文件
function clearMcpDisk() {
  try { fs.rmSync(path.join(dataStart.home, 'mcp-ai-log.json'), { force: true }); } catch { /* 已经没了 */ }
  const file = path.join(dataStart.home, 'mcp.json');
  const { value } = readJsonRetry(file);
  if (value && Array.isArray(value.clients) && value.clients.length) writeJsonQuiet(file, { ...value, clients: [] }, 2);
}

function setupTeam() {
  team = new TeamSync({
    dir: app.getPath('userData'),
    // 后台地址写死在 src/team（TEAM_SERVER）。只有从源码运行时，自检可以换成本机的假后台
    ...(!app.isPackaged && process.env.WASWITCH_TEST_TEAM_SERVER ? { server: process.env.WASWITCH_TEST_TEAM_SERVER } : {}),
    safeStorage,
    appVersion: app.getVersion(),
    platform: process.platform,
    // 和翻译、客户卡、更新同一条路：跟随系统代理，代理连不上时改直连（src/cloud-net）
    fetchImpl: cloudNet.fetch,
    hooks: {
      accounts: () => accounts,
      save: () => saveAccounts(),
      statusOf: (acc) => teamStatusOf(acc),
      deviceInfo: () => ({ mem_mb: Math.round(memoryManager.totalMB() || 0), low_mem: settings.lowMemoryMode === true }),
      park: (acc) => parkAccount(acc),
      // 刚解锁（登录成功、恢复）：交给 checkLoginLock 按 2.5 秒错开启动，不在这里一起启动
      unpark: (acc) => { if (loginWasLocked) return; unparkAccount(acc).then(refresh, (e) => console.warn(`恢复账号 ${acc.id} 失败：${e.message}`)); },
      createSeat: (seat) => createTeamSeat(seat),
      // 换了人登录：上一个人解不开的旧队列文件也删（还在的队列由 crmReconcile 按 keepQueue 删）；断开 MCP 会话并清空日志、收回允许、弹窗、客户卡、收款通知、AI 回复/草稿与撤销槽
      personChanged: () => {
        abortConfirm();
        closeContextMenu();
        mcp?.controller.clearForPersonChange();
        clearMcpDisk();
        notifier.clearPopups();
        blindWatch.resetAll();
        syncProbe?.onPersonChanged();
        fullSync?.onPersonChanged();
        lastPeers.clear();
        manualFollowup.onPersonChanged();
        urTr.clear();
        urZoneMemo.clear();
        crmQueue?.dropBad(); crmIpc?.reset(); avatars?.personChanged(); imageReader?.reset(); paymentNotify?.reset(); trIpc?.clearSessionDrafts(); undoSlot.clear(); clearDownloadToast();
        searchReset(); shelfClose();
      },
      onTokenGone: () => {
        abortConfirm();
        closeContextMenu();
        haltAi();
        notifier.clearPopups();
        blindWatch.resetAll();
        syncProbe?.onLogout();
        fullSync?.onTokenGone();
        lastPeers.clear();
        manualFollowup.onTokenGone();
        urTr.clear();
        urZoneMemo.clear();
        crmIpc?.reset(); avatars?.clear(); imageReader?.reset(); paymentNotify?.reset(); trIpc?.clearSessionDrafts(); undoSlot.clear(); clearDownloadToast();
        searchReset(); shelfClose();
      },
      onUpgradeRequired,
      onUpgradeCleared: () => updater?.clearForcedUpgrade(),
      onRevoked: () => { fullSync?.onRevoked(); },
      onFullSyncDays: (days) => { fullSync?.setFullSyncDays(days); },
      onSyncOk: () => { logUploader?.onSyncOk()?.catch(() => {}); },
      onWantLogs: () => { logUploader?.trigger('requested').catch(() => {}); },
      refresh: () => {
        if (team && !team.upgradeRequired) updater?.clearForcedUpgrade();
        manualFollowup.reconcile();
        // 第一次问到后台是“提示登录”：用户在账号页或欢迎页时换成登录页
        if (!loginLocked() && ['account', 'welcome'].includes(page) && promptLogin()) page = 'login';
        refresh();
        checkLoginLock();
        paymentNotify?.sync();
      },
    },
  });
  paymentNotify = new PaymentNotifier({
    fetchImpl: cloudNet.fetch,
    Notification,
    openExternal: (u) => shell.openExternal(u),
    isLocked: () => locked,
    isDnd: () => !!(settings.popupDnd && !dnd.dndExpired(settings)),
    isUpgradeLocked: () => upgradeLocked(),
    onAuthFailure: (status, data, token) => team?.handleAuthFailure(status, data, token),
    onUpgradeRequired: (minVersion) => { if (team) team.noteUpgrade(minVersion); else onUpgradeRequired(); },
    getAuth: () => {
      if (quitting || !team || !team.enrolled() || loginLocked()) return null;
      const token = team.tokenPlain();
      if (!token) return null;
      return { server: team.server, token, member: team.state.email || team.state.deviceId || '' };
    },
  });
  loginWasLocked = loginLocked();
  // 必须登录时 7 天宽限是按时间算的：没有任何事件也要定时看一下
  setInterval(checkLoginLock, 60 * 1000).unref?.();
  crmQueue = new CrmQueue({ dir: app.getPath('userData'), safeStorage, onError: (e) => console.warn(`CRM 队列：${e.message}`) });
  crmTimer = setInterval(() => {
    crmQueue.sweep();
    const ids = accounts.filter((acc) => !isLite(acc) && views.has(acc.id)).map((acc) => acc.id);
    for (const id of crmWeb.dueReads(ids, crmLookingId(), crmReadAt, Date.now())) crmReadWeb(id);
  }, CRM_READ_MS);
  // 每 2 分钟（队列里有要传的时候）把本机队列传到来财；第一次在启动 60 秒后。来财回答了才从本机删
  crmUploader = new CrmUploader({ queue: crmQueue, team, accounts: () => accounts, crmOn });
  const upload = () => {
    crmBackfill();
    if (!crmUploader.due()) return;
    crmUploader.run().then(() => { if (crmUploader.last.error) console.warn(`CRM 上传：${crmUploader.last.error}`); }, (e) => console.warn(`CRM 上传失败：${e.message}`));
  };
  setTimeout(upload, 60 * 1000).unref?.();
  setInterval(upload, CRM_UPLOAD_MS).unref?.();
  // 停着的号启动时就不运行（以最后一次同步的结果为准）
  for (const acc of accounts) if (acc.teamNeedsProxy && !isParked(acc)) problems.set(acc.id, { ...TEAM_PROXY_PROBLEM });
  // 启动时收敛清理成员失配/退登/已停用或不存在账号的手动跟进磁盘残余
  manualFollowup.reconcile();
}

const SHELL_STALL_MS = 10000; // 主进程两次计时之间隔了这么久，算卡住过
const SHELL_RETRY_MS = 2000; // 重新加载界面后等这么久，还没出来再来一次，之后每次翻倍（卡完马上那一次偶尔赶上网络进程还没重开，不成）

app.whenReady().then(async () => {
  appReadyAt = Date.now();
  if (!isPrimary || movingData) return;
  console.log(`[boot] boot->ready=${Math.max(0, Math.round(process.uptime() * 1000))}ms`);
  setupMenu();
  // 本地界面用的默认会话不需要任何权限
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setSpellCheckerEnabled(false);

  const mac = process.platform === 'darwin';
  // 恢复上次记住的窗口大小与位置；若标题栏不在可见屏幕工作区内则回落默认尺寸居中
  const initialBounds = memory.resolveWindowBounds(settings.windowBounds, screen);
  win = new BaseWindow({
    width: initialBounds.width, height: initialBounds.height,
    ...(initialBounds.center ? { center: true } : { x: initialBounds.x, y: initialBounds.y }),
    minWidth: 900, minHeight: 600, show: false,
    title: 'WAswitch', backgroundColor: RADIX.SIDEBAR_BG,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    // Mac 不进全屏：绿色按钮只做放大/还原，双击标题栏缩放也保留
    // acceptFirstMouse：软件不在前台时点页面，这一下也算数（不然第一下只用来激活窗口）
    ...(mac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 }, fullscreenable: false, acceptFirstMouse: true } : {}),
  });
  const currentWin = win;
  win.on('closed', () => { if (win === currentWin) win = null; });
  // 带 --hidden 缩托盘启动且上次最大化时，绝不在启动阶段直接 maximize()，延迟到首次 show 时再执行
  memory.attachDeferredMaximize(win, initialBounds.maximized);
  boundsTracker = memory.createBoundsTracker({
    win,
    onSave: (b) => { settings.windowBounds = b; memory.saveSettings(settings); },
  });
  // 关着软件时限时的勿扰到期了：打开时就关掉（这时界面还没建好，只改设置）
  if (dnd.dndExpired(settings)) { Object.assign(settings, dnd.dndPatch(0)); memory.saveSettings(settings); }
  notifier.init();
  scheduleDndEnd();
  refreshDockMenu();
  // 窗口隐藏到托盘或最小化时，当前账号也算后台并启用降级
  win.on('hide', () => { if (page === 'account' && activeId) crmReadWeb(activeId); layout(); });
  win.on('minimize', () => { if (page === 'account' && activeId) crmReadWeb(activeId); layout(); });
  win.on('show', () => { layout(); armQrWatch(); focusGuard.onWindowFocus(); });
  win.on('restore', () => { layout(); armQrWatch(); focusGuard.onWindowFocus(); }); // 窗口回来时，恢复前台不节流并检查扫码与焦点
  // 回到窗口时，如果正开着某个轻量账号的对话，把它标成已读
  win.on('blur', () => { unfocusedSince = Date.now(); syncWaSound(); });
  win.on('focus', () => {
    syncWaSound();
    // 锁着（聊天锁/登录锁/426 强更锁屏）时切回窗口：焦点放回壳层，绝不把轻量号消息标成已读
    if (uiPrivacyLocked()) { if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.focus(); return; }
    focusGuard.onWindowFocus();
    // 常用资料开着：回到窗口时重新列一遍（用户可能刚往文件夹里放了文件）
    if (shelfShown() && shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send('shelf:refresh');
    const jid = liteOpen.get(activeId);
    if (jid && page === 'account' && isLite(findAcc(activeId))) liteHost.read(activeId, jid);
  });
  // 关闭窗口时缩到托盘，后台继续收消息；从托盘菜单“退出”才真正退出
  let hintShown = false;
  // Windows 关机或注销时不要拦着
  // Electron 这时不发 before-quit：数据在这里马上写盘，轻量模式后台进程也让它存好退出（和出错退出时一样，不等它）
  win.on('session-end', () => {
    quitting = true;
    endRunMarker(); // 关机、注销也算正常退出
    boundsTracker?.flush();
    boundsTracker?.dispose();
    cacheTrimmer?.stop();
    paymentNotify?.stop();
    flushAll();
    try { liteHost?.shutdown().catch(() => {}); } catch { /* 后台进程可能已经不在了 */ }
  });
  win.on('close', (event) => {
    boundsTracker?.flush();
    if (quitting) return;
    if (!settings.closeToTray) { quitting = true; app.quit(); return; }
    event.preventDefault();
    if (winAlive()) win.hide();
    if (!hintShown && !mac) {
      hintShown = true;
      notifier.notifyApp('WAswitch 还在运行', '已缩到托盘，继续接收消息。右键托盘图标可以退出。');
    }
  });

  shellView = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'shell', 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win.contentView.addChildView(shellView);
  lockLocalPage(shellView.webContents);
  setupEditMenu(shellView.webContents, () => win);
  focusGuard.watch(shellView.webContents);
  aiPages.watch(shellView.webContents);
  // 界面还没加载出来时主进程卡住十几秒以上（Mac 换了 Electron 版本的更新后，系统会弹「访问钥匙串」，
  // 没回答之前主进程一直等着），Chromium 的网络进程会被收掉，这次加载就永远停在空白页，也不报错：
  // 整个窗口只剩一块底色。卡过之后界面还没加载出来就重新加载，直到加载出来（每次多等一倍，加载得慢也总能等到）。
  // 没卡过的不管，慢电脑照常等。
  const loadShell = () => shellView.webContents.loadFile(path.join(__dirname, 'shell', 'index.html')).catch(() => {});
  const SHELL_CRASH_WINDOW_MS = 5 * 60 * 1000; // 本地界面进程 5 分钟内最多自动重载 3 次，防死循环
  const SHELL_CRASH_MAX = 3;
  let shellCrashes = [];
  let shellTick = Date.now();
  let shellStalled = false;
  let shellLoadAt = 0;
  let shellWait = SHELL_RETRY_MS;
  const shellWatch = setInterval(() => {
    const now = Date.now();
    if (now - shellTick > SHELL_STALL_MS) shellStalled = true;
    shellTick = now;
    if (!shellStalled || now - shellLoadAt < shellWait) return;
    if (shellLoadAt) shellWait *= 2;
    shellLoadAt = now;
    console.warn('主进程卡住过，界面还没加载出来，重新加载');
    loadShell();
  }, 1000);
  shellView.webContents.on('render-process-gone', (_e, details) => {
    if (details?.reason === 'clean-exit') return;
    if (quitting || !shellView || shellView.webContents.isDestroyed()) return;
    const now = Date.now();
    shellCrashes = shellCrashes.filter((t) => now - t < SHELL_CRASH_WINDOW_MS);
    const reason = String(details?.reason || 'unknown').slice(0, 32);
    if (shellCrashes.length >= SHELL_CRASH_MAX) {
      console.warn(`本地界面进程 5 分钟内已退出 ${shellCrashes.length} 次（${reason}），停止自动重载`);
      return;
    }
    shellCrashes.push(now);
    console.warn(`本地界面进程退出（${reason}），正在重新加载（第 ${shellCrashes.length}/${SHELL_CRASH_MAX} 次）`);
    loadShell();
  });
  shellView.webContents.on('did-finish-load', () => {
    clearInterval(shellWatch);
    undoSlot?.clear();
    peerClock?.reset();
    pushState();
    try { if (trIpc && typeof trIpc.pushFloat === 'function') trIpc.pushFloat(); } catch (e) { console.warn(`界面重载后重推工作台状态失败：${e && e.message}`); }
    try { peerClock?.poke(activeId); } catch {}
  });
  loadShell();
  // 自检用（只在从源码运行时）：界面刚开始加载，主进程就卡住这么久
  const stallMs = app.isPackaged ? 0 : Number(process.env.WASWITCH_TEST_BOOT_STALL_MS) || 0;
  if (stallMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
  // 宽窄跨过 1200 / 1000 时侧栏和工作台要跟着收起展开，界面也要重画；同步 1s 防抖记住窗口大小位置
  win.on('resize', () => { boundsTracker?.schedule(); if (syncNarrow()) refresh(); else layout(); });
  win.on('move', () => { boundsTracker?.schedule(); });
  syncNarrow(); // 记下打开时的宽窄

  liteHost = new LiteHost({ dataDir: app.getPath('userData') });
  bindLiteEvents();
  groups = loadGroups();
  netLog = new EventLog(path.join(app.getPath('userData'), 'net-log.json'), { max: 1500, maxAgeMs: 7 * 24 * 3600 * 1000, routine: ['exit', 'exit_fail'], routinePerId: 50 });
  replyStore = new records.Records(app.getPath('userData'), 'replies');
  customerStore = new records.Records(app.getPath('userData'), 'customers');
  modeStore = new records.Records(app.getPath('userData'), 'tmodes');
  try { modeStore.seed(DEFAULT_MODES); } catch (e) { console.warn(`翻译模式初始化失败：${e.message}`); }
  try {
    const flag = path.join(app.getPath('userData'), 'tmodes-retired-1');
    retireModes(modeStore, fs.existsSync(flag));
    fs.writeFileSync(flag, '1');
  } catch (e) { console.warn(`旧翻译模式清理失败：${e.message}`); }
  try { updateModes(modeStore); } catch (e) { console.warn(`翻译模式更新失败：${e.message}`); }
  // 翻译、纠错、语音转文字都走来财，用团队登录的设备令牌（team 在后面 setupTeam 里才建，这里用到时再读）
  // 和团队同步走同一条路（src/cloud-net）；发之前先等这次运行的第一次同步（最多 10 秒），刚更新完时来财才知道新版本号
  translator = new Translator({ dir: app.getPath('userData'), fetch: cloudNet.fetch,
    cloud: () => (team && team.enrolled() ? { server: team.server, token: team.tokenPlain() } : null),
    ready: () => (team ? team.whenSynced(10000) : Promise.resolve()),
    onAuthFailure: (status, data, token) => { if (team) team.handleAuthFailure(status, data, token); },
    onUpgradeRequired: (minVersion) => { if (team) team.noteUpgrade(minVersion); else onUpgradeRequired(); } });
  // 识图：结果记在本机（不存图片），有了新结果就放到当前号的图片下面
  imageReader = new ImageReader({
    store: new ImageStore(path.join(app.getPath('userData'), 'image-read.json')),
    call: (body) => translator.callCloud('ai/image', body, AbortSignal.timeout(90 * 1000), { max: 64 * 1024 }),
    shrink: makeShrink(nativeImage),
    onResult: (accId) => trIpc.imageChanged(accId),
  });
  // 客户头像：是不是客户按客户资料卡的查询和缓存问；图片走这个号自己的会话下载，不存盘
  avatars = new AvatarSync({
    file: path.join(app.getPath('userData'), 'avatar-sent.json'),
    safeStorage,
    on: (id) => !locked && crmOn(findAcc(id)),
    isCustomer: (peer) => (crmIpc ? crmIpc.customerState(peer) : 'wait'),
    fetch: (id, url, o) => session.fromPartition(`persist:wa-${id}`).fetch(url, o),
    shrink: makeShrink(nativeImage, AVATAR_SHRINK),
    call: (body, signal) => translator.callCloud('customers/avatar', body, signal, { max: 16 * 1024 }),
  });
  trIpc.setupFloatCore();
  setInterval(checkFollowUps, 60 * 1000);
  setTimeout(checkFollowUps, 15 * 1000);
  accounts = loadAccounts();
  if (accountsFileOk) saveAccounts();
  cleanupPartitions();
  cacheTrimmer = new CacheTrimmer({
    userDataDir: app.getPath('userData'),
    session,
    getActiveAccountIds: () => accounts.map((a) => a.id),
    getWebAccountIds: () => accounts.filter((a) => a.mode === 'web').map((a) => a.id),
    canCleanupOrphans: () => accountsFileOk && !hasBrokenBackup(storeFile()),
    log: (m) => console.log(m),
  });
  // 搬到 D 盘后第一次正常从 D 盘读到账号：过两分钟在后台删掉 C 盘那份旧数据
  if (accountsFileOk && dataStart.dir !== dataStart.home && dataStart.pointer?.cleanC) {
    setTimeout(() => datadir.cleanOld(dataStart.home, { log: (m) => console.log(m) }).catch((e) => console.warn(`删 C 盘旧数据出错：${e.message}`)), 2 * 60 * 1000).unref?.();
  }
  // 用过的安装包（安装目录 installed-from.txt 记的那个，桌面、下载里不比这一版新的）：一分钟后移到回收站，免得被当成软件双击装回旧版（stale-installers.js）
  if (process.platform === 'win32' && app.isPackaged) {
    setTimeout(() => {
      if (quitting) return;
      const dirs = ['desktop', 'downloads'].map((k) => { try { return app.getPath(k); } catch { return null; } });
      const installedFrom = path.join(path.dirname(process.execPath), 'installed-from.txt');
      let home = null;
      try { home = app.getPath('home'); } catch { /* 拿不到就不动 txt 指的那个 */ }
      require('./stale-installers').sweep({ dirs, installedFrom, home, version: app.getVersion(), trash: (p) => shell.trashItem(p) })
        .catch((e) => console.warn(`清旧安装包出错：${e && e.message ? e.message : e}`));
    }, 60 * 1000).unref?.();
  }
  applyLoginItem();
  setupTeam();
  try { setupLogWatchdog(); } catch (e) { console.warn(`看门进程没开起来：${e && e.message ? e.message : e}`); }
  activeId = (findAcc(settings.lastAccountId) || visibleAccounts()[0])?.id ?? null;
  // 锁着（必须登录而没登录）：visibleAccounts() 是空的，下面一个号都不启动，只显示登录页
  page = loginLocked() || promptLogin() ? 'login' : visibleAccounts().length ? 'account' : 'welcome';
  refresh();
  // 带 --hidden 启动时一般缩在托盘；要登录或还没有账号时照样弹出窗口（见 boot-window.js）
  if (showAtBoot({ hiddenStart: shouldStartHidden(), page })) win.show();
  if (dataStart.fallback) setTimeout(() => notifier.notifyApp('D 盘打不开', datadir.fallbackText(dataStart)), 5000);
  else if (dataStart.shared) setTimeout(() => notifier.notifyApp('账号数据已分开', datadir.fallbackText(dataStart)), 5000);
  if (crashedAtFromArgv()) setTimeout(() => { if (!quitting) notifier.notifyApp('WAswitch', '刚才出错，已自动重启'); }, 5000).unref?.();

  // 电脑睡眠醒来后，网络和 Clash 需要几秒恢复，之后重连所有连不上的账号
  setInterval(checkIdleLock, LOCK_POLL_MS);
  // 系统锁屏时直接锁上，回来解开系统锁屏后还要右滑一次
  powerMonitor.on('lock-screen', () => { blindWatch.pauseAll(); syncProbe?.abortAll(); fullSync?.abortAll(); if (settings.lockMinutes) setLocked(true); });
  powerMonitor.on('suspend', () => { blindWatch.pauseAll(); syncProbe?.abortAll(); fullSync?.abortAll(); if (settings.lockMinutes) setLocked(true); });
  powerMonitor.on('unlock-screen', () => { syncProbe?.noteResume(); fullSync?.noteResume(); });
  powerMonitor.on('resume', () => checkDndEnd());
  const onPowerResume = () => {
    hangGuard.noteResume();
    netWatch.noteResume();
    blindWatch.noteResume();
    syncProbe?.noteResume();
    fullSync?.noteResume();
    offlineWatch.restart();
    crmQueue?.sweep();
    setTimeout(reconnectStuck, 5000);
  };
  powerMonitor.on('resume', onPowerResume);
  app.on('will-quit', () => { powerMonitor.removeListener('resume', onPowerResume); });
  watchNetwork();

  // 非阻塞错峰启动：先打开当前账号，后续账号按就绪信号（上限 15 秒）与错峰间隔后台推进，不阻塞后台守卫
  const hiddenStart = process.argv.includes('--hidden') || !winAlive() || !win.isVisible();
  const order = visibleAccounts().sort((a, b) => (b.id === activeId) - (a.id === activeId)); // 正在看的号先开
  const bootPromise = runBootQueue(order, {
    checkAbort: () => loginLocked(),
    hiddenStart,
    readyAt: appReadyAt,
    activeAccountId: activeId,
    logTiming: true,
  }).catch((e) => console.warn(`启动队列出错：${e && e.message}`));
  if (order.length) cacheTrimmer.runAfter(bootPromise);
  else cacheTrimmer.schedule();
  memoryManager.start();
  // 只读探测先关着（sync-probe.js 的 ENABLED）：关着时 syncProbe 留 null，别处都是 syncProbe?. 调用
  syncProbe = syncProbeMod.ENABLED ? syncProbeMod.createSyncProbe({
    file: path.join(app.getPath('userData'), syncProbeMod.STATE_FILE),
    appVersion: () => app.getVersion(),
    isTeamReady: () => !!(team && team.enrolled() && !upgradeLocked() && team.state && team.state.lastOkAt > 0),
    getMember: () => (team && team.state ? (team.state.email || team.state.deviceId || '') : ''),
    isGlobalBusy: () => Boolean(
      quitting || movingData || clearingCache || activeConfirm || updater?.installing
      || loginLocked()
      || bootQueued.size > 0 || pendingLoad.size > 0 || rebuilding.size > 0 || viewStarting.size > 0
      || (liteHost && liteHost.busy())
    ),
    isWindowFocused: () => winAlive() && winShown() && win.isFocused(),
    isLocked: () => locked,
    getPage: () => page,
    getSystemIdleTime: () => { try { return powerMonitor.getSystemIdleTime(); } catch { return 0; } },
    getLastTypedAt: () => lastTypedAt,
    getWebAccounts: () => accounts.filter((a) => !isLite(a)),
    isParked: (acc) => isParked(acc),
    getLoginState: (id) => loginStates.get(id) || 'unknown',
    getWebContents: (id) => {
      const v = views.get(id);
      return v && !v.webContents.isDestroyed() ? v.webContents : null;
    },
    isAccountBusy: (id) => pendingLoad.has(id) || rebuilding.has(id) || problems.has(id) || viewStarting.has(id),
  }) : null;
  if (syncProbeMod.ENABLED && syncProbe) syncProbe.start();
  fullSync = fullSyncMod.createFullSync({
    dir: app.getPath('userData'),
    safeStorage,
    team,
    getAccounts: () => accounts,
    crmOn: (acc) => crmOn(acc),
    isLite: (acc) => isLite(acc),
    getLoginState: (id) => loginStates.get(id) || 'unknown',
    getWebContents: (id) => {
      const v = views.get(id);
      return v && !v.webContents.isDestroyed() ? v.webContents : null;
    },
    isGlobalBusy: () => Boolean(
      quitting || movingData || clearingCache || activeConfirm || updater?.installing
      || loginLocked()
      || bootQueued.size > 0 || pendingLoad.size > 0 || rebuilding.size > 0 || viewStarting.size > 0
      || (liteHost && liteHost.busy())
    ),
    isAccountBusy: (id) => pendingLoad.has(id) || rebuilding.has(id) || problems.has(id) || viewStarting.has(id) || crmReading.has(id),
    isRealtimeBusy: () => Boolean(crmUploader && (crmUploader.due() || crmUploader.running || crmUploader.isRecentlyBusy(15000))),
    isWindowFocused: () => winAlive() && winShown() && win.isFocused(),
    isLocked: () => locked,
    getPage: () => page,
    getSystemIdleTime: () => { try { return powerMonitor.getSystemIdleTime(); } catch { return 0; } },
    getLastTypedAt: () => lastTypedAt,
    getMember: () => (team && team.state ? (team.state.email || team.state.deviceId || '') : ''),
    getOwnPhone: (acc) => ownNumber(acc),
    log: (line) => console.log(line),
  });
  if (team && team.fullSyncDays !== null) fullSync.setFullSyncDays(team.fullSyncDays);
  fullSync.start();
  setInterval(checkOffline, OFFLINE_TICK_MS);
  setInterval(recheckUnread, RECHECK_MS);
  setInterval(checkLogins, LOGIN_CHECK_MS);
  setInterval(scanUnreplied, UNREPLIED_SCAN_MS);
  setInterval(() => {
    if (!locked && !loginLocked()) {
      followup.tick().catch((e) => console.warn('待跟进分析失败', e && e.message));
      urTr.tick().catch((e) => console.warn('待回复翻译失败', e && e.message));
    }
  }, 15 * 1000);
  setTimeout(scanUnreplied, 20 * 1000);
  setTimeout(checkLogins, 60 * 1000);
  setInterval(watchExits, EXIT_WATCH_MS);
  setTimeout(watchExits, 3 * 60 * 1000);

  mcpModule = new McpModule({
    // MCP 的文件一直留在 C 盘的 %APPDATA%\WAswitch：Claude Desktop 的配置里写死了这些路径，账号数据搬到 D 盘后不用重配
    dir: path.join(dataStart.home, 'modules', 'mcp'),
    dataDir: dataStart.home,
    appDir: app.getAppPath(),
    uiDir: path.join(__dirname, 'mcp'),
    // 从源码运行时总是用仓库里的 src/mcp（即使本地打过 mcp-module.json）
    expected: app.isPackaged ? loadExpected(path.join(__dirname, 'mcp-module.json')) : null,
    dev: !app.isPackaged,
    // 和自动更新同一个来财地址、同一个设备令牌
    feed: UPDATE_FEED,
    deviceToken: () => (team ? team.tokenPlain() : ''),
    fetch: updateRequest,
    loadDev: () => require('./mcp'),
    start: async (setupMcp, extra) => {
      const m = setupMcp({ hooks: mcpHooks, lockLocalPage, onStatus: () => mcpModule.tick(), dataDir: dataStart.home, ...extra });
      mcp = m;
      await m.init();
      return m;
    },
    stopped: () => { mcp = null; },
    onChange: pushState,
    log: (msg) => console.log(msg),
  });
  try { await mcpModule.init(); } catch (e) { console.warn(`MCP 没能启动：${e.message}`); }
  setupUpdater();
  team.start();
  paymentNotify?.sync();
  notifier.refresh();
});

// ---------- 本地界面发来的操作 ----------

// 只接受本地界面发来的消息，WhatsApp 页面没有这些接口
const fromShell = (e) => shellView && e.sender === shellView.webContents;
// 处理里同步抛错只记日志：一次点击出错不能让整个软件弹窗重启、所有号断一下
const onShell = (channel, fn) => ipcMain.on(channel, (e, ...args) => {
  if (!fromShell(e)) return;
  try { fn(...args); } catch (err) { console.error(`界面操作 ${channel} 出错：${err && err.stack ? err.stack : err}`); }
});
const handleShell = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
  if (!fromShell(e)) throw new Error('not allowed');
  return fn(...args);
});
// 停着的号（见 isParked）对界面、MCP 和所有操作都当作不存在
const findAcc = (id) => accounts.find((a) => a.id === id && !isParked(a));

onShell('switch', (id) => userActivate(id));
onShell('editor:dirty', (dirty) => { if (page === 'editor') editorDirty = dirty === true; });
onShell('remove', (id) => { if (findAcc(id)) removeAccount(id); });
onShell('app:restart', () => relaunchApp());
// 设置 › AI 接口：下载、取消、开关、卸载 MCP 模块
handleShell('mcp:download', () => mcpModule?.download());
handleShell('mcp:cancel', () => mcpModule?.cancel());
handleShell('mcp:enable', (on) => mcpModule?.setEnabled(on === true));
handleShell('mcp:uninstall', () => mcpModule?.uninstall());
onShell('mcp:open', () => { if (!locked && !loginLocked() && !upgradeLocked()) mcpModule?.openSettings(); });
// 用户在顶部横幅里回答 AI 的切换请求
onShell('ai:answer', (yes) => {
  const req = aiRequest;
  setAiRequest(null);
  if (yes === true && req) runAiRequest(req, true);
});
// 用户在顶部点了「停止」
// 提示不在这里收：正在跑的几件事一件件收尾，最后一件做完才算停了
onShell('ai:stop', () => { mcp?.controller.stopActing(); aiPages.dark(); });
onShell('add', async () => { if (await confirmLeaveEditor()) openEditor(null); });
onShell('edit', async (id) => { if (findAcc(id) && await confirmLeaveEditor()) openEditor(id); });
// 编辑页的“取消”是明确放弃，不再问（discard 为 true）
onShell('page', async (p, discard) => {
  if (!['account', 'settings', 'overview', 'translate', 'unreplied', 'opennum', 'search'].includes(p)) return;
  if (discard !== true && !(await confirmLeaveEditor())) return;
  editorDirty = false;
  showPage(p);
});
// 未读总览页要的通知记录（最新的在前）；清空只清记录，不动未读数
handleShell('notif:log', () => {
  if (!notifLog) notifLog = loadNotifLog();
  return notifLog.filter((e) => !isParkedId(e.id)).reverse();
});
handleShell('notif:clear', () => {
  const old = notifLog || loadNotifLog();
  notifLog = [];
  clearTimeout(notifLogTimer);
  try { fs.rmSync(notifLogFile(), { force: true }); } catch {}
  if (old.length) {
    offerUndo({ kind: 'notif', where: 'body', text: '已清空通知记录' }, () => {
      notifLog = [...old, ...(notifLog || [])].slice(-NOTIF_LOG_MAX);
      saveNotifLogSoon();
    });
  }
  return true;
});
// 待回复：点一个对话打开它；点圆圈（办完了）挪到「已完成」，那里点绿勾放回去（不再弹撤销）
handleShell('unreplied:open', async (data) => {
  if (uiPrivacyLocked()) return { result: 'gone' };
  if (!data || typeof data.accountId !== 'string' || typeof data.key !== 'string') return { result: 'gone' };
  const wasUnreplied = page === 'unreplied';
  const restoreUnreplied = wasUnreplied ? () => {
    if (!uiPrivacyLocked() && page === 'account') showPage('unreplied');
  } : null;
  const r = await unrepliedOpener.open(data.accountId, data.key, data.force === true, { restoreUnreplied });
  if (wasUnreplied && r && r.result === 'not_empty' && !uiPrivacyLocked() && page === 'account') {
    showPage('unreplied');
  }
  return r;
});
// 侧栏「搜索」：守卫在 search-ipc.js（见上面 searchIpc）
handleShell('search:run', (data) => searchIpc.run(data));
handleShell('search:open', (data) => searchIpc.open(data));
// 顶栏「常用资料」（见上面 shelf()）。on：true 开、false 关、不给就反过来；只在网页号的账号页能开
onShell('shelf:toggle', (on) => {
  const want = typeof on === 'boolean' ? on : !shelfShown();
  if (want && !shelfOffered()) return;
  if (want === shelfOpen && want === shelfShown()) return;
  shelfOpen = want;
  refresh();
  if (!want) focusActive();
});
onShell('shelf:rows', (n) => {
  const rows = Math.max(1, Math.min(3, Math.round(Number(n)) || 1));
  if (rows === shelfRows) return;
  shelfRows = rows;
  if (shelfShown()) refresh();
});
// 要用 IPC 事件的 sender（shelf.js 再查一遍是不是主壳）；fromShell 不对的直接不理
const shelfSender = (e) => (fromShell(e) ? e.sender : null);
ipcMain.handle('shelf:list', (e, opts) => shelf().list(shelfSender(e), { create: !!(opts && opts.create === true) }));
ipcMain.handle('shelf:reveal', (e, name) => shelf().reveal(shelfSender(e), name));
ipcMain.handle('shelf:openDir', (e) => shelf().openDir(shelfSender(e)));
// 拖动要在 dragstart 这一次消息里同步调 startDrag，所以用 send 不用 invoke。出错只记类型，不记信息（里面可能有文件名）
ipcMain.on('shelf:drag', (e, name) => {
  if (!fromShell(e)) return;
  try { shelf().drag(e.sender, name); } catch (err) { console.error(`常用资料拖动出错：${(err && err.name) || 'Error'}`); }
});
handleShell('unreplied:dismiss', (data) => {
  if (uiPrivacyLocked()) return false;
  if (!data || typeof data.accountId !== 'string' || typeof data.key !== 'string') return false;
  if (!findAcc(data.accountId)) return false;
  const store = unrepliedStore();
  if (!store.done(data.accountId, data.key, currentMember())) return false;
  unrepliedPushIfChanged();
  return true;
});
handleShell('unreplied:restore', (data) => {
  if (uiPrivacyLocked()) return false;
  if (!data || typeof data.accountId !== 'string' || typeof data.key !== 'string') return false;
  if (!findAcc(data.accountId)) return false;
  const kind = data.kind === 'reply' || data.kind === 'todo' ? data.kind : null;
  if (!unrepliedStore().restore(data.accountId, data.key, kind, currentMember())) return false;
  unrepliedPushIfChanged();
  return true;
});
// 手动「稍后跟进」（#41）：锁屏态拒绝全部读写并返回 { ok: false }；由 handleShell 保证 e.sender === shellView.webContents
handleShell('unreplied:manual-options', (data) => {
  if (uiPrivacyLocked() || !data || typeof data.accountId !== 'string') return { ok: false };
  return manualFollowup.options(data.accountId);
});
handleShell('unreplied:manual-set', (data) => {
  if (uiPrivacyLocked() || !data || typeof data.accountId !== 'string' || typeof data.preset !== 'string') return { ok: false };
  return manualFollowup.set(data.accountId, data.preset);
});
handleShell('unreplied:manual-cancel', (data) => {
  if (uiPrivacyLocked() || !data || typeof data.accountId !== 'string' || typeof data.key !== 'string') return { ok: false };
  return manualFollowup.cancel(data.accountId, data.key);
});
// ---- 撤销：删除、清空、解散分组以后，界面给几秒“撤销”（见 undo.js） ----
// kind：撤销后界面要刷新哪一块；where：在哪里操作的（panel 右侧面板、side 侧栏、body 内容区），界面按它摆提示
const undoSlot = new UndoSlot();
function offerUndo({ kind, where, text }, restore) {
  const token = undoSlot.put(restore);
  if (shellView && !shellView.webContents.isDestroyed()) shellView.webContents.send('undo:offer', { token, kind, where, text });
}
handleShell('undo:run', (token) => {
  if (!Number.isInteger(token)) return false;
  try { return undoSlot.run(token); } catch (e) { console.warn('撤销失败', e.message); return false; }
});
// 连接记录：最新的在前；清空只清记录
handleShell('netlog:get', () => (netLog ? netLog.load().filter((e) => !isParkedId(e.id)).reverse() : []));
handleShell('netlog:clear', () => {
  if (!netLog) return true;
  const old = netLog.clear();
  if (old.length) offerUndo({ kind: 'netlog', where: 'body', text: '已清空连接记录' }, () => { netLog.restore(old); pushState(); });
  return true;
});
// 本机两处整个重写的文件有多大（待传的聊天文件、译文记录）：只量大小和个数，写进运行日志和诊断信息
const diskWatch = require('./disk-stats').createDiskWatch({
  paths: () => ({
    queueFile: crmQueue ? crmQueue.file : path.join(app.getPath('userData'), 'crm-queue.bin'),
    trDir: trIpc.trStore ? trIpc.trStore.dir : null, // 译文还没开始存：算没量到
  }),
  isQuitting: () => quitting,
});
// 一键复制脱敏诊断信息：锁屏/未登录/必更新状态严格拦截，严禁读业务数据或写剪贴板
handleShell('diag:copy', async () => {
  if (uiPrivacyLocked()) return { ok: false };
  const disk = await diskWatch.forDiag(); // 先量（最多 2 秒），再取账号和连接记录，复制出去的不是 2 秒前的
  if (uiPrivacyLocked()) return { ok: false };
  const pcOnline = typeof electronNet === 'undefined' || electronNet.isOnline();
  const diagAccounts = visibleAccounts().map((acc) => {
    const problem = problems.get(acc.id);
    const health = proxyHealth.get(acc.id);
    return {
      id: acc.id,
      mode: isLite(acc) ? 'lite' : 'web',
      hasProxy: !!acc.proxy,
      exitCountry: acc.proxy && health ? health.country : '',
      teamNeedsProxy: !!acc.teamNeedsProxy,
      parked: isParked(acc),
      problemKind: problem ? problem.kind : '',
      needsQr: loginStates.get(acc.id) === 'needs_qr',
      netDown: netDown.has(acc.id),
      online: pcOnline,
      blind: typeof blindWatch !== 'undefined' && blindWatch.isBlind(acc.id),
      bootQueued: bootQueued.has(acc.id),
      status: accountStatus(acc.id),
    };
  });
  const events = netLog ? netLog.load().filter((e) => !isParkedId(e.id)) : [];
  const { text, count } = buildDiagReport({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    now: Date.now(),
    accounts: diagAccounts,
    netLog: events,
    disk,
    probeLines: typeof syncProbe !== 'undefined' && syncProbe ? syncProbe.getSummaryLines() : [],
  });
  if (!text) return { ok: false };
  const ok = await copyText(text, 32000);
  return ok ? { ok: true, count } : { ok: false };
});
// ---- 面板 ----
onShell('panel:toggle', (on) => togglePanel(typeof on === 'boolean' ? on : !panelWanted()));
// 工作台的“客户资料 / 翻译 / AI 回复”：点哪个就打开面板到哪一页；权限丢失触发的被动降级绝不标记 userPickedTab，也不强行撑开收起的工作台
onShell('panel:tab', (tab, opts) => {
  if (!memory.PANEL_TABS.includes(tab)) return;
  const passive = !!(opts && opts.passive === true);
  if (passive) {
    if (panelTab === 'ai' && tab === 'translate' && !aiReplyReady()) {
      panelTab = 'translate';
      pushState();
    }
    return;
  }
  if (tab === 'ai' && !aiReplyReady()) return;
  if (tab === 'translate' && !aiReplyReady() && (panelTab === 'ai' || (panelTab === 'translate' && !panelShown()))) {
    if (panelTab !== 'translate') { panelTab = 'translate'; pushState(); }
    return;
  }
  userPickedTab = true;
  panelTab = tab;
  togglePanel(true);
});
// 返回有没有真的写进剪贴板：界面只在成功时打对勾
handleShell('panel:copy', (text) => copyText(text));
// 插入到聊天框（翻译页、AI 回复页的「放进输入框」）：做法见 compose-insert.js。
// 面板画出来时记下的账号必须还是当前账号，并且没锁、页面正常，否则拒绝，免得贴到别的号里；
// 对话也要还是面板上那个（主进程记的 chatKey 和重新读到的标题都对得上），免得贴到别的客户的输入框里
const insertBlocked = (accountId) => {
  const acc = findAcc(accountId);
  if (!acc || accountId !== activeId || page !== 'account' || locked || problems.has(accountId)) return 'changed';
  if (isLite(acc)) return 'lite'; // 轻量模式的输入框在软件界面里，由界面自己填
  const view = views.get(accountId);
  return !view || view.webContents.isDestroyed() ? 'changed' : '';
};
// 现在打开的对话标题：网页号重新读一次页面，轻量号看正在看的对话。没打开对话 ''；
// 读不出来（页面在加载、超过 2 秒没回、轻量号后台进程还没推来这个对话）null
const READ_SLOW = Symbol('slow');
async function openChatTitle(accountId) {
  const acc = findAcc(accountId);
  if (!acc) return null;
  if (isLite(acc)) {
    const r = fromLite(liteViews.get(accountId) || null, liteOpen.get(accountId) || null);
    return r.ok ? r.title : r.why === 'nochat' ? '' : null;
  }
  const view = views.get(accountId);
  if (!view || view.webContents.isDestroyed() || view.webContents.isLoading()) return null;
  const peer = await withTimeout(waPage.readChatPeer(view.webContents), 2000, READ_SLOW);
  if (peer === READ_SLOW) return null;
  if (!peer) return '';
  return peer.chat ? peer.title : { title: peer.title, msgIds: Array.isArray(peer.msgIds) ? peer.msgIds : [] };
}
const insertText = makeInsert({
  blocked: insertBlocked,
  chatKeyOf: (id) => (trIpc.floatCore ? trIpc.floatCore.viewOf(id).chatKey || '' : ''),
  readTitle: openChatTitle,
  msgIdsOf: (id) => (trIpc.floatCore ? trIpc.floatCore.chatMetaOf(id).msgIds : []),
  wc: (id) => views.get(id)?.webContents || null,
  copyText,
  focusCompose: waPage.focusCompose,
  composeState: waPage.composeState,
});
handleShell('panel:insert', ({ accountId, text, chat } = {}) => insertText(accountId, text, chat));
// 侧栏工具「开聊」：用户选一个网页号、粘贴号码（可填名字），切到这个号并打开和这个号码的对话（做法见 chat-open.js），
// 号码和名字记进客户资料（同一个号下号码相同的只留一条；填了名字就改成这个名字）。不碰 WhatsApp 的通讯录
// 客户资料里的号码按它所在的号的国家码整理成国际号码（客户编辑里可能填的是本国写法）
// 同一个号码、同一个国家码算过的记一会儿（开聊页边打边查、状态推送时都要对一遍整个客户资料）
const digitsMemo = new Map();
const customerDigits = (c) => {
  const acc = c.accountId ? findAcc(c.accountId) : null;
  const cc = acc ? ccOf(ownNumber(acc)) : '';
  const key = `${cc}|${c.phone}`;
  if (!digitsMemo.has(key)) {
    if (digitsMemo.size > 3000) digitsMemo.clear();
    digitsMemo.set(key, parsePhone(c.phone, cc).digits);
  }
  return digitsMemo.get(key);
};
// 开聊历史（见 open-history.js）。开聊页上显示最近 8 条：只算还在的网页号下的，名字去这个号的客户资料里查
let openHistoryStore = null;
const openHistory = () => openHistoryStore || (openHistoryStore = createOpenHistory(path.join(app.getPath('userData'), 'open-history.json')));
function recentOpens() {
  const shown = shownOpens(openHistory().list(), (id) => { const a = findAcc(id); return !!a && !isLite(a) && !isParked(a); });
  if (!shown.length) return [];
  const custs = customerStore.list();
  return shown.map((e) => {
    const c = custs.find((x) => x.accountId === e.accountId && x.name && customerDigits(x) === e.digits);
    return { accountId: e.accountId, digits: e.digits, phone: parsePhone(`+${e.digits}`).formatted || `+${e.digits}`, name: c ? c.name : '', at: e.at };
  });
}
function rememberNumber(accountId, digits, name) {
  const nm = typeof name === 'string' ? name.trim().slice(0, 60) : '';
  const old = customerStore.list().find((c) => c.accountId === accountId && customerDigits(c) === digits);
  if (old && (!nm || nm === old.name)) return;
  if (!customerStore.upsert(old ? { ...old, name: nm } : { accountId, name: nm, phone: `+${digits}` })) return;
  trIpc.pushFloat(); // 回复的目标语言可能跟着这个客户
}
// 开聊页号码框下面那一行（边打边看）：认出的国家、整理好的号码、国家码是不是按所选的号补的、位数对不对、
// 客户当地时区、客户资料里已有的客户（所选的号下的优先；停着的号下的不算）。打开时主进程再按同一套规则算一遍
handleShell('chat:numberInfo', ({ accountId, phone } = {}) => {
  const acc = typeof accountId === 'string' ? findAcc(accountId) : null;
  if (!acc || isLite(acc) || page !== 'opennum' || locked || loginLocked() || typeof phone !== 'string') return null;
  const p = parsePhone(phone.slice(0, 80), ccOf(ownNumber(acc)));
  const out = { err: p.err, country: p.country, formatted: p.formatted, added: p.added, lenOk: p.lenOk, expect: p.expect, got: p.national.length, zone: null, customer: null };
  if (!p.digits) return out;
  const z = zoneOfNumber(p.digits);
  if (z) out.zone = { tz: z.tz, approx: z.approx };
  const shown = new Map(visibleAccounts().map((a) => [a.id, a.name]));
  const hits = customerStore.list().filter((c) => (!c.accountId || shown.has(c.accountId)) && customerDigits(c) === p.digits);
  if (hits.length) {
    const mine = hits.find((c) => c.accountId === accountId || !c.accountId);
    const named = hits.find((c) => c.name);
    out.customer = { name: (mine && mine.name) || (named && named.name) || '', owner: mine ? '' : shown.get(hits[0].accountId) };
  }
  return out;
});
handleShell('chat:openNumber', async ({ accountId, phone, name, force } = {}) => {
  const acc = typeof accountId === 'string' ? findAcc(accountId) : null;
  if (!acc || page !== 'opennum' || loginLocked()) return { result: 'failed', reason: 'changed' };
  if (locked) return { result: 'failed', reason: 'locked' };
  if (isLite(acc)) return { result: 'failed', reason: 'lite' };
  // 没写国家码的按这个号自己号码的国家码补（规则见 phone-parse.js），和号码框下面那一行显示的一样
  const p = parsePhone(phone, ccOf(ownNumber(acc)));
  if (!p.digits) return { result: 'failed', reason: p.err === 'need_cc' ? 'need_cc' : 'bad_phone' };
  const digits = p.digits;
  // 输入框有字时 openForUser 先停下、不切号；要打开时它把页面切到这个号（和点侧栏的号一样会离开开聊页）
  const r = await chatOpener.openForUser({ accountId, phone: digits, force: force === true });
  // 页面已经跳过去了（包括 40 秒还没看到对话的）才记，号码格式不对、页面没好、正在开别的都不记。记的是补好国家码的完整号码
  if (r.result === 'opened' || r.result === 'already' || r.reason === 'no_chat') {
    try { rememberNumber(accountId, digits, name); } catch (e) { console.warn(`开聊的号码没记进客户资料：${e.code || e.message}`); }
    openHistory().add(accountId, digits);
    pushState(); // 开聊历史多了一条
    if (r.result !== 'failed' && accountId === activeId && page === 'account') focusActive(); // 光标给 WhatsApp，直接能打字
  }
  return r;
});
// 导出导入：[文件名前缀, 保存框标题, 打开框标题]
const STORE_LABEL = { replies: ['话术', '导出话术', '导入话术'], customers: ['客户', '导出客户名单', '导入客户名单'], tmodes: ['翻译模式', '导出翻译模式', '导入翻译模式'] };
const storeOf = (kind) => ({ replies: replyStore, customers: customerStore, tmodes: modeStore })[kind];
handleShell('panel:export', async ({ kind, format } = {}) => {
  if (!STORE_LABEL[kind]) return null;
  const store = storeOf(kind);
  // 客户：停着的号（团队收回等）名下的也导出，账号名照写，方便收回前后都能备份
  let rows = store.list();
  let parked = 0;
  if (kind === 'customers') {
    const names = new Map(accounts.map((a) => [a.id, a.name]));
    parked = rows.filter(parkedCustomer).length;
    rows = rows.map((c) => ({ ...c, accountName: names.get(c.accountId) || '' }));
  }
  // 只有一个「导出」按钮：格式在保存对话框里选（默认 CSV），按保存的扩展名决定写哪种
  const stamp = new Date().toISOString().slice(0, 10);
  const csvFilter = { name: 'CSV（Excel 可以打开）', extensions: ['csv'] };
  const jsonFilter = { name: 'JSON', extensions: ['json'] };
  if (!winAlive()) return null;
  const r = await waitUser(STORE_LABEL[kind][1], dialog.showSaveDialog(win, {
    title: STORE_LABEL[kind][1],
    defaultPath: path.join(app.getPath('documents'), `${STORE_LABEL[kind][0]}-${stamp}.${format === 'json' ? 'json' : 'csv'}`),
    filters: format === 'json' ? [jsonFilter, csvFilter] : [csvFilter, jsonFilter],
  }));
  if (r.canceled || !r.filePath) return null;
  const json = path.extname(r.filePath).toLowerCase() === '.json';
  const out = json
    ? JSON.stringify(rows.map(({ deleted, reminded, updatedAt, ...rest }) => rest), null, 2)
    : records.toCsv(kind, rows);
  fs.writeFileSync(r.filePath, out);
  return { count: rows.length, parked };
});
handleShell('panel:import', async ({ kind } = {}) => {
  if (!STORE_LABEL[kind] || !winAlive()) return null;
  const r = await waitUser(STORE_LABEL[kind][2], dialog.showOpenDialog(win, {
    title: STORE_LABEL[kind][2],
    properties: ['openFile'],
    filters: [{ name: 'CSV、文本或 JSON', extensions: ['csv', 'txt', 'tsv', 'json'] }],
  }));
  if (r.canceled || !r.filePaths[0]) return null;
  const res = records.readImport(kind, r.filePaths[0]);
  if (res.error) return { error: res.error };
  // 客户：文件里的账号编号本机还有（包括停着的号）就用它，否则记到当前账号。
  // 同一账号下电话（没电话按名字）已经有的跳过，同一个文件导两次不会多出来
  const rows = kind === 'customers'
    ? res.rows.map((row) => ({ ...row, accountId: typeof row.accountId === 'string' && accounts.some((a) => a.id === row.accountId) ? row.accountId : activeId || '' }))
    : res.rows;
  const { added, dup, bad } = storeOf(kind).importRows(rows);
  return { added, dup, bad, skipped: dup + bad, data: panelData(), modes: modeStore.list() };
});
// ---------- 拆出去的接口模块（editor-ipc.js、check-ipc.js、translate-ipc.js）共用的上下文 ----------
// 会重新赋值的状态用 getter：模块里读 ctx.activeId 拿到的总是现在的值；写 ctx.page = 'account' 就是改这里的变量
const ctx = {
  dataStart,
  get accounts() { return accounts; },
  get groups() { return groups; },
  moveAccount,
  get activeId() { return activeId; },
  set activeId(v) { activeId = v; },
  get page() { return page; },
  set page(v) { page = v; },
  get locked() { return locked; },
  get win() { return win; },
  get shellView() { return shellView; },
  get translator() { return translator; },
  cloudFetch: (url, init) => cloudNet.fetch(url, init), // 来财以外也走这条路的下载（语音转文字的语言包，见 asr-packs.js）
  // 语言包下载连不上时借一个号的代理再下（shen 2026-12-31）：挑设了代理、最近测过能用的号；一个都没有就抛 no_proxy
  proxyFetch: (url, init) => {
    const ok = accounts.filter((a) => a.proxy && !isParked(a) && !(proxyHealth.get(a.id) && proxyHealth.get(a.id).ok === false));
    const acc = ok.find((a) => proxyHealth.get(a.id) && proxyHealth.get(a.id).ok) || ok[0];
    if (!acc) return Promise.reject(new Error('no_proxy'));
    return proxy.fetchVia(acc.id, acc.proxy, proxy.decryptPassword(acc.proxyPassword), url, init);
  },
  get modeStore() { return modeStore; },
  get customerStore() { return customerStore; },
  aiReplyReady,
  aiReplyOver,
  aiReplyNote,
  aiReplyModels,
  aiReplyDefaultModel,
  aiReplyThinking,
  aiReplyQuota,
  crmReady,
  crmKey: () => capsKey(),
  crmServer: () => (team && team.enrolled() ? team.server : ''),
  testOrderBase: !app.isPackaged && process.env.WASWITCH_TEST_TEAM_SERVER ? process.env.WASWITCH_TEST_TEAM_SERVER : '',
  openExternal: (url) => shell.openExternal(url),
  onPeer: (accId, info) => { rememberPeer(accId, info); crmIpc?.onPeer(accId, info); },
  crmMatched: (accId, hint) => (crmIpc ? crmIpc.matchedOf(accId, hint) : null),
  get imageReader() { return imageReader; },
  imageKick,
  liteImages: (id, jid, msgs) => { liteChatImages(id, jid, msgs).catch(() => {}); },
  readChat: (accId, max) => readChatForExtract(accId, max),
  get editorPrefill() { return editorPrefill; },
  get editorColor() { return editorColor; },
  get editorEmoji() { return editorEmoji; },
  get liteGuardHits() { return liteGuardHits; },
  get liteHost() { return liteHost; },
  offerUndo,
  followupSeen,
  onChatSwitch: (id, info) => { learnChatName(id, info); if (!crmIpc?.onChatSwitch(id, info)) peerClock?.poke(id); },
  pokePeer: (id) => peerClock?.poke(id),
  handleShell, onShell, findAcc, isParked, isLite, visibleAccounts, parkedCustomer, panelShown,
  // 轻量号正在看的对话和后台进程推来的内容（翻译页用）
  liteChat: (id) => ({ status: liteStates.get(id)?.status || '', jid: liteOpen.get(id) || null, view: liteViews.get(id) || null }),
  nextName, nextColor, cleanNote, cleanPhone, applyPhone, COLORS, LITE_SCHEMES, newLiteKey, WA_URL, webrtcPolicy,
  regionName, exitIps, exitChanges, recordExit, views, problems, notifier, primaryClash, comparePrimary,
  saveAccounts, startAccount, startLite, createView, destroyView, dropBootQueued, refresh, pushState, layout, focusActive, lockLocalPage, insertText,
};

// ---- 翻译和悬浮翻译窗（在 translate-ipc.js） ----
const trIpc = setupTranslateIpc(ctx);
// ---- 聊天里选中文字后的「翻译」小按钮和悬浮译文窗（在 sel-translate.js） ----
const selTr = createSelTranslate({
  win: () => win,
  lockLocalPage,
  canShow: (id) => {
    const acc = findAcc(id);
    return !!acc && !isLite(acc) && id === activeId && page === 'account' && !locked && !upgradeLocked() && !problems.has(id) && winShown();
  },
  viewOf: (id) => views.get(id) || null,
  readSelection: (wc) => waPage.readSelection(wc),
  translate: (text) => trIpc.selTranslate(text),
  copy: (text) => copyText(text),
  focus: () => focusActive(),
  watchFocus: (wc) => focusGuard.watch(wc),
  mouseUp: (id) => { if (id === activeId) trIpc.inlineNudge(); },
  trEdit: trIpc.trEdit,
});
trIpc.useSelTr(selTr);
// ---- 客户资料卡：来财的客户（在 crm/customer-ipc.js）；当前对话的号码由 peer-clock 报 ----
let peerClock = null;
crmIpc = setupCustomerIpc(ctx);
// ---- 顶栏“客户当地时间”（在 peer-clock.js） ----
peerClock = setupPeerClock(ctx);
onShell('collapse', () => toggleSide());
onShell('lock', (on) => setLocked(on === true));
onShell('setting', ({ key, value } = {}) => setSetting(key, value));
onShell('reload', (id) => {
  const acc = findAcc(id);
  if (!acc) return;
  if (problems.has(id) || isLite(acc) || !views.has(id)) retryNow(id);
  else views.get(id)?.webContents.reload();
});
onShell('retry', (id) => { if (findAcc(id)) retryNow(id); });
// 团队模式（设置 › 团队）
// 登录页和设置 › 团队：要验证码、登录、退出登录、“稍后”（提示登录时这次不再提示）
handleShell('team:code', async ({ email } = {}) => team.requestCode({ email: typeof email === 'string' ? email : '' }));
handleShell('team:login', async ({ email, code } = {}) => {
  const r = await team.login({ email: typeof email === 'string' ? email : '', code: typeof code === 'string' ? code : '' });
  if (r && r.ok) {
    loginPrompted = true; loginAsked = false;
    manualFollowup.onLogin();
    await checkLoginLock(); refresh(); trIpc.retryCloudErrors(); paymentNotify?.sync();
    const key = capsKey(); if (key && !capsFresh(key)) askCaps(key);
  }
  return r;
});
// 主动退出登录：停止采集，本机还没传的聊天留着（同一个人再登录接着传；换了人登录时 login() 清掉团队号，crmReconcile 再删）
handleShell('team:logout', async () => {
  abortConfirm();
  closeContextMenu();
  haltAi();
  notifier.clearPopups();
  undoSlot.clear();
  clearDownloadToast();
  searchReset(); shelfClose();
  mcpModule?.closeSettings();
  paymentNotify?.reset();
  blindWatch.resetAll();
  syncProbe?.onLogout();
  fullSync?.onLogout();
  lastPeers.clear();
  manualFollowup.onLogout();
  urTr.clear();
  urZoneMemo.clear();
  trIpc?.clearSessionDrafts();
  cloudCaps = { ...NO_CAPS };
  userPickedTab = false;
  const tabChanged = panelTab === 'ai';
  if (tabChanged) panelTab = 'translate';
  updater?.clearForcedUpgrade();
  const r = await team.logout();
  crmIpc?.reset(); // 客户资料卡的缓存只属于这个成员
  avatars?.clear();
  if (crmQueue && liteHost) for (const id of crmQueue.enabledIds()) liteHost.setCrm(id, 0);
  checkLoginLock();
  if (tabChanged) pushState();
  trIpc?.pushFloat();
  return r;
});
onShell('team:later', () => {
  if (loginLocked()) return;
  loginPrompted = true;
  loginAsked = false;
  refresh();
});
onShell('team:show-login', () => {
  if (loginLocked() || team.loginState() === 'ok') return;
  loginAsked = true;
  page = 'login';
  refresh();
});
// 登录页上“连不上团队后台”的“重试”：重新问一下后台（已登录的同步一次，没登录的问策略）
handleShell('team:retry', async () => { const r = await team.syncNow(); checkLoginLock(); return r; });
handleShell('team:sync', async () => team.syncNow());
onShell('mute', ({ id, muted } = {}) => {
  const acc = findAcc(id);
  if (!acc || typeof muted !== 'boolean') return;
  acc.muted = muted;
  saveAccounts();
  notifier.refresh();
  pushState();
});
// 设置 › 通知里的“试一下”：弹一张示例卡片（示例客户，不是真消息）
onShell('popup:test', () => {
  const acc = visibleAccounts()[0];
  popup.show({ key: 'sample', kind: 'sample', accId: acc ? acc.id : '', chat: 'Emma Schneider', text: 'Hallo! Ist der Liefertermin für Bestellung #4471 noch der 12.11.? Wir planen die Montage am 14.', count: 1 });
});
onShell('open-logs', () => { const dir = log.logDir(); if (dir) shell.openPath(dir); });
handleShell('download:open', (data) => {
  if (uiPrivacyLocked()) return { ok: false };
  const { accountId, savePath } = data && typeof data === 'object' ? data : {};
  const acc = findAcc(accountId);
  if (!acc || isParked(acc)) return { ok: false };
  if (typeof savePath === 'string' && downloads.isWithinDownloadDir(acc, savePath) && fs.existsSync(savePath)) {
    try {
      const realPath = fs.realpathSync(savePath);
      if (downloads.isWithinDownloadDir(acc, realPath)) {
        shell.showItemInFolder(realPath);
        return { ok: true };
      }
    } catch { /* 路径失效时回退打开该账号下载目录 */ }
  }
  return openAccountDownloadFolder(acc);
});
handleShell('download:save-as', (data) => downloadSaveActions.saveAs(data));
handleShell('download:open-saved', (data) => downloadSaveActions.openSaved(data));

// 轻量模式聊天页
onShell('draft:lite-filled', (n, r) => {
  const done = liteFillWaits.get(n);
  if (done) done(['ok', 'not_empty', 'chat', 'none'].includes(r) ? r : 'none');
});
onShell('lite:open', ({ id, jid } = {}) => {
  const acc = findAcc(id);
  if (!isLite(acc) || typeof jid !== 'string' || !jid || jid.length > 200) return;
  liteOpen.set(id, jid);
  syncLiteWatch();
  liteHost.read(id, jid); // 用户点开了这个对话，发已读回执
  trIpc.liteChanged(id);
  if (!crmIpc?.onChatSwitch(id, { chat: jid, chatKey: jid })) peerClock?.poke(id);
  pushState();
});
// 返回 { ok } | { error, detail?, maybe? }。maybe：可能已经发出去了
async function liteSend(id, jid, text) {
  const acc = findAcc(id);
  if (!isLite(acc) || typeof jid !== 'string' || typeof text !== 'string') return { error: '参数不对' };
  try {
    await liteHost.sendText(id, jid, text);
    return { ok: true };
  } catch (e) {
    // 等了很久没有回音：消息可能已经发出（回复晚到会被忽略），让用户先看聊天记录，免得重发成两条
    if (e && e.code === 'TIMEOUT') return { error: '可能已经发出，先看一下聊天记录再重发（文字还在输入框里）', maybe: true };
    // 自己写的提示是中文，原样给；底层库（Baileys）的英文换成人话，原话放“详细信息”
    const raw = errtext.rawOf(e);
    if (errtext.hasChinese(raw)) return { error: raw };
    console.warn(`轻量号 ${id} 发送失败：${raw}`);
    const kind = errtext.netKind(raw);
    const why = ['reset', 'timeout', 'offline', 'changed', 'dns', 'refused', 'unreachable'].includes(kind) || /closed|lost|not open|socket/i.test(raw)
      ? '没发出去：这个号正在重连，连上后再发一次（文字还在输入框里）'
      : '没发出去，稍后再发一次（文字还在输入框里）';
    return { error: why, detail: raw };
  }
}
handleShell('lite:send', ({ id, jid, text } = {}) => liteSend(id, jid, text));
// ---------- 一键清理缓存 ----------
// 只清网页版账号可以重新下载的缓存（见 cache.js），不清登录状态和本地聊天记录。
// 分区只从账号列表里枚举，不接受外部传入；不开放给 MCP。轻量模式账号没有网页缓存，不动。

const webSessions = () => accounts.filter((a) => a.mode === 'web').map((acc) => ({ acc, ses: session.fromPartition(`persist:wa-${acc.id}`) }));

async function cacheBytes() {
  let n = await session.defaultSession.getCacheSize();
  for (const { ses } of webSessions()) n += await ses.getCacheSize();
  return n;
}

let clearingCache = false;
handleShell('cache:size', async () => ({ bytes: await cacheBytes() }));
handleShell('cache:clear', async () => {
  if (clearingCache) return { error: '正在清理，请稍等' };
  clearingCache = true;
  try {
    const before = await cacheBytes();
    const later = [];
    for (const { acc, ses } of webSessions()) {
      const view = views.get(acc.id);
      // 正在加载的账号等加载完再清；出错的账号跳过
      if (problems.has(acc.id) || (view && view.webContents.isLoading())) { later.push({ acc, ses }); continue; }
      await clearSessionCache(ses);
    }
    let skipped = 0;
    for (const { acc, ses } of later) {
      const view = views.get(acc.id);
      const end = Date.now() + 15000;
      while (view && !view.webContents.isDestroyed() && view.webContents.isLoading() && Date.now() < end) {
        await new Promise((resolve) => { setTimeout(resolve, 500); });
      }
      if (problems.has(acc.id) || (view && !view.webContents.isDestroyed() && view.webContents.isLoading())) { skipped += 1; continue; }
      await clearSessionCache(ses);
    }
    await session.defaultSession.clearCache(); // 软件界面自己的
    const after = await cacheBytes();
    console.log(`清理缓存：${before} → ${after} 字节，跳过 ${skipped} 个账号`);
    return { ok: true, freedMB: Math.max(0, Math.round((before - after) / 1048576)), afterMB: Math.round(after / 1048576), skipped };
  } finally {
    clearingCache = false;
  }
});

// 立即清理内存：刷新所有没有未读的后台账号
handleShell('mem:clean', () => memoryManager.cleanNow());

// 聊天里的链接：只放行 http、https、mailto、tel，用系统程序打开
onShell('open-link', (url) => { if (isSafeLink(url)) shell.openExternal(url); });

// 右键账号或点顶栏“⋯”：编辑 / 刷新 / 通知 / 删除
// 顶栏“⋯”旁边已经有常驻的刷新按钮，从顶栏打开时菜单里不再放“刷新”（shen 2026-10-27）；右键侧栏的号照旧有
let activeContextMenu = null;
function closeContextMenu() {
  const m = activeContextMenu;
  activeContextMenu = null;
  if (!m) return;
  try { m.closePopup(winAlive() ? win : undefined); } catch {}
}
// 软件自己的菜单：用户点的弹系统菜单；AI 点出来的交给它看（见 ai-page.js 的 takeMenu）
function popMenu(menu, opts = {}) {
  if (!aiPages.takeMenu(menu) && winAlive()) menu.popup({ window: win, ...opts });
}
onShell('context', async (id, from) => {
  try {
    if (uiPrivacyLocked()) return;
    closeContextMenu();
    const acc = findAcc(id);
    if (!acc || !winAlive()) return;
    let followItems = [];
    if (from === 'top') {
      const items = await manualFollowup.menuItems(id, {
        onSet: (applied, chat) => {
          const expectedMember = applied.member;
          const prev = applied.prev;
          offerUndo({ kind: 'state', where: 'body', text: `已设稍后跟进：${applied.option.label}` }, () => {
            if (uiPrivacyLocked() || currentMember() !== expectedMember || !findAcc(id)) return;
            if (prev) unrepliedStore().setManual(id, chat.key, { name: prev.name, digits: prev.digits, jid: prev.jid }, { remindAt: prev.remindAt, what: prev.what, member: prev.member || '' });
            else unrepliedStore().cancelManual(id, chat.key, expectedMember);
            unrepliedPushIfChanged();
          });
        },
      });
      if (uiPrivacyLocked() || !findAcc(id) || !winAlive()) return;
      if (items.length) followItems = [...items, { type: 'separator' }];
    }
    const guardClick = (fn) => () => { if (uiPrivacyLocked() || !findAcc(id)) return; fn(); };
    const menu = Menu.buildFromTemplate([
      ...followItems,
      { label: '编辑名称、颜色和代理…', click: guardClick(() => openEditor(id)) },
      ...(from === 'top' ? [] : [{ label: isLite(acc) ? '重新连接' : '刷新', click: guardClick(() => (problems.has(id) || isLite(acc) || !views.has(id) ? retryNow(id) : views.get(id)?.webContents.reload())) }]),
      {
        label: '不弹通知', type: 'checkbox', checked: acc.muted,
        click: guardClick(() => { acc.muted = !acc.muted; saveAccounts(); notifier.refresh(); pushState(); }),
      },
      // 勿扰管所有号（和菜单栏图标、Dock 图标里的是同一个），只在 Mac 上有
      ...(macDnd ? [dndMenuItem({ settings, set: (ms) => { if (uiPrivacyLocked()) return; setDndFor(ms); } })] : []),
      {
        label: isLite(acc) ? '拼写检查（轻量模式不支持）'
          : process.platform === 'darwin' ? '拼写检查（英文）'
            : `拼写检查（英文，第一次会${acc.proxy ? '通过本号代理' : '直连'}下载词典）`, type: 'checkbox', checked: acc.spellcheck, enabled: !isLite(acc),
        click: guardClick(() => setSpellcheck(id, !acc.spellcheck)),
      },
      {
        label: isLite(acc) ? '缩放（轻量模式不支持）' : `缩放（${Math.round((acc.zoom || DEFAULT_ZOOM) * 100)}%）`,
        enabled: !isLite(acc),
        submenu: [
          { label: '放大', accelerator: 'CmdOrCtrl+=', registerAccelerator: false, click: guardClick(() => stepZoom(id, 1)) },
          { label: '缩小', accelerator: 'CmdOrCtrl+-', registerAccelerator: false, click: guardClick(() => stepZoom(id, -1)) },
          { label: '还原到默认 90%', accelerator: 'CmdOrCtrl+0', registerAccelerator: false, enabled: (acc.zoom || DEFAULT_ZOOM) !== DEFAULT_ZOOM, click: guardClick(() => stepZoom(id, 0)) },
        ],
      },
      { label: '打开下载文件夹', enabled: !uiPrivacyLocked(), click: guardClick(() => openAccountDownloadFolder(acc)) },
      // 内存数字从顶栏挪到这里（设计复查第 2 条），只看不点；轻量号是平均到每个号的近似值
      ...(memoryManager.usageMB.get(id) ? [{ label: `内存${isLite(acc) ? '约' : ''} ${memoryManager.usageMB.get(id)} MB`, enabled: false }] : []),
      { type: 'separator' },
      // 不用拖也能排：上移、下移、移到分组
      { label: '上移', click: guardClick(() => stepAccount(id, -1)) },
      { label: '下移', click: guardClick(() => stepAccount(id, 1)) },
      {
        label: '移到分组',
        submenu: [
          { label: '未分组', type: 'radio', checked: !groupOf(acc), click: guardClick(() => moveAccount(id, '', null)) },
          ...groups.map((g) => ({ label: g.name, type: 'radio', checked: acc.groupId === g.id, click: guardClick(() => moveAccount(id, g.id, null)) })),
          { type: 'separator' },
          { label: '新建分组…', enabled: groups.length < GROUP_MAX, click: guardClick(() => createGroup(id)) },
        ],
      },
      { type: 'separator' },
      { label: isLite(acc) ? `删除「${acc.name}」并退出登录…` : `删除「${acc.name}」…`, click: guardClick(() => removeAccount(id)) },
    ]);
    if (!winAlive()) return;
    activeContextMenu = menu;
    popMenu(menu, { callback: () => { if (activeContextMenu === menu) activeContextMenu = null; } });
  } catch (err) {
    console.error(`界面操作 context 出错：${err && err.stack ? err.stack : err}`);
  }
});

// ---------- 分组 ----------
// 分组只影响侧栏怎么摆，不卸载页面、不停收消息。解散分组只是把号放回“未分组”，绝不删号
const findGroup = (gid) => groups.find((g) => g.id === gid);
function setGroup(gid, patch) {
  const g = findGroup(gid);
  if (!g) return;
  Object.assign(g, patch);
  saveGroups();
  notifier.refresh();
  refresh();
}
function deleteGroup(gid) {
  const g = findGroup(gid);
  if (!g) return;
  // 撤销用：分组本身、它在分组里的位置、解散前账号的顺序、组里有哪些号
  const old = { group: { ...g }, index: groups.indexOf(g), order: accounts.map((a) => a.id), members: accounts.filter((a) => a.groupId === gid).map((a) => a.id) };
  // 组里的号挪到“未分组”最后，保持原来的先后
  const members = accounts.filter((a) => a.groupId === gid);
  accounts = [...accounts.filter((a) => a.groupId !== gid), ...members.map((a) => Object.assign(a, { groupId: '' }))];
  groups = groups.filter((g) => g.id !== gid);
  if (editGroupId === gid) editGroupId = '';
  saveAccounts();
  saveGroups();
  notifier.refresh();
  refresh();
  // 解散不再先问：直接解散，界面给几秒撤销
  offerUndo({ kind: 'state', where: 'side', text: `已解散「${shortName(old.group.name)}」` }, () => restoreGroup(old));
}
// 撤销解散：分组放回原位，还在“未分组”里的号回到组里，账号恢复解散前的先后
function restoreGroup(old) {
  if (findGroup(old.group.id)) return;
  groups.splice(Math.min(Math.max(0, old.index), groups.length), 0, { ...old.group });
  const members = new Set(old.members);
  for (const a of accounts) if (members.has(a.id) && !a.groupId) a.groupId = old.group.id;
  const pos = new Map(old.order.map((id, i) => [id, i]));
  accounts = accounts.map((a, i) => ({ a, i })).sort((x, y) => (pos.get(x.a.id) ?? old.order.length + x.i) - (pos.get(y.a.id) ?? old.order.length + y.i)).map((x) => x.a);
  saveAccounts();
  saveGroups();
  notifier.refresh();
  refresh();
}
onShell('acc:move', ({ id, groupId, beforeId } = {}) => {
  if (typeof id !== 'string' || typeof (groupId ?? '') !== 'string') return;
  moveAccount(id, groupId || '', typeof beforeId === 'string' ? beforeId : null);
});
// 侧栏 + 号：添加账号或分组。菜单在按钮下方弹出
onShell('add:menu', ({ x, y } = {}) => {
  const at = Number.isFinite(x) && Number.isFinite(y) ? { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } : {};
  if (!winAlive()) return;
  popMenu(Menu.buildFromTemplate(addMenuTemplate({
    canGroup: groups.length < GROUP_MAX,
    addAccount: async () => { if (await confirmLeaveEditor()) openEditor(null); },
    addGroup: () => createGroup(null),
  })), at);
});
onShell('group:rename', ({ id, name } = {}) => {
  if (editGroupId === id) editGroupId = '';
  const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
  if (clean) setGroup(id, { name: clean });
  else refresh();
});
onShell('group:toggle', (id) => { const g = findGroup(id); if (g) setGroup(id, { collapsed: !g.collapsed }); });
onShell('group:context', (id) => {
  const g = findGroup(id);
  if (!g || !winAlive()) return;
  popMenu(Menu.buildFromTemplate([
    { label: '改名', click: () => { editGroupId = id; refresh(); } },
    { label: g.collapsed ? '展开' : '折叠', click: () => setGroup(id, { collapsed: !g.collapsed }) },
    {
      label: '整组不弹通知', type: 'checkbox', checked: g.muted,
      // 整组静音不改组里每个号自己的设置；取消后各号恢复原来的设置
      click: () => setGroup(id, { muted: !g.muted }),
    },
    { type: 'separator' },
    { label: `解散「${g.name}」（号不会删）`, click: () => deleteGroup(id) },
  ]));
});

// ---------- 编辑账号，新建和修改共用（在 editor-ipc.js） ----------
const editorIpc = setupEditorIpc(ctx);

// ---------- 隔离自检（在 check-ipc.js） ----------
setupCheckIpc(ctx);

// 用户点了顶栏的“出口 IP 变了”：知道了，不再标黄
onShell('zoom', ({ id, dir } = {}) => { if (typeof id === 'string' && [1, -1, 0].includes(dir)) stepZoom(id, dir); });
handleShell('exit:ack', ({ id } = {}) => {
  if (exitChanges.delete(String(id))) refresh();
  return { ok: true };
});

// 关于页：检查更新、立即更新（Mac：打开安装包）
onShell('update:check', () => updater?.userUpdate()); // 用户点的：下好后自动安装并重新打开
onShell('update:later', () => updater?.userLater()); // 等停手时点了“稍后”：不马上更新了，改成人不在时再装
onShell('update:check-only', () => updater?.check()); // 侧栏的检查更新按钮：只检查，下好后和后台下好一样，人不在时再装
onShell('update:install', () => { if (!updater) return; if (updater.state.manual) updater.openMacInstaller(); else updater.install(); });

// 还没写盘的数据马上同步写掉（见 exit-flush.js）。正常退出、出错退出、Windows 关机三处都调。
// 用函数声明：出错处理在文件开头就装好，那时下面这些变量可能还没声明，取的时候抛错，exit-flush 会跳过那一项
function flushAll() {
  const failed = exitFlush.flushAll({
    crmQueue: () => crmQueue,
    netLog: () => netLog,
    trStore: () => trIpc.trStore,
    drafts: () => trIpc.drafts,
    aiReplies: () => trIpc.aiReplies,
    notifLog: () => {
      if (!notifLogTimer) return;
      clearTimeout(notifLogTimer);
      notifLogTimer = null;
      writeJsonAtomic(notifLogFile(), notifLog || []);
    },
    popped: writePoppedNow,
    unreplied: writeUnrepliedNow,
    unreadLast: writeUnreadLastNow,
    chatNames: () => chatNamesStore?.flush(),
    imageRead: () => imageReader?.deps.store.flush(),
    avatars: () => avatars?.flush(),
  });
  try { if (team?.persistDirty) team.persist(); } catch {}
  return failed;
}

// 退出前让轻量模式后台进程把凭据和聊天缓存写盘（最多等 4 秒）
let liteFlushed = false;
app.on('before-quit', (event) => {
  quitting = true;
  boundsTracker?.flush();
  boundsTracker?.dispose();
  cacheTrimmer?.stop();
  paymentNotify?.stop();
  popup.shutdown();
  selTr.shutdown(); // 选中文字的按钮/译文窗先拆掉，退出时不再处理账号页面的鼠标事件
  flushAll();
  if (liteHost && liteHost.running() && !liteFlushed) {
    event.preventDefault();
    liteHost.shutdown().finally(() => { liteFlushed = true; app.quit(); });
  }
});
// 关窗口时界面最后一次存的草稿可能晚于 before-quit 到：退出前再写一次
app.on('will-quit', () => { if (trIpc.drafts) trIpc.drafts.flush(); if (trIpc.aiReplies) trIpc.aiReplies.flush(); });
// 窗口只是隐藏，不因为“没有可见窗口”而退出
app.on('window-all-closed', () => {});
// macOS 点 Dock 图标时重新显示窗口
app.on('activate', () => notifier.showWindow());

