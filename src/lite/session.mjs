// 一个轻量模式账号的连接：扫码登录、收发文字、断线重连。
// 规则（审计要求）：
//   - 设了代理就只走账号自己的代理，没有直连兜底；连不上代理就等着重试
//   - 没设代理（用户选了直连）就用本机网络，这种号在单独的后台进程里
//   - 不向 GitHub 查 Baileys 版本；版本号只经账号自己的代理向 web.whatsapp.com 查（version.mjs）
//   - 上线时不发“在线”状态；已读回执只在用户打开对话时发
//   - 每个号每分钟最多发 10 条
//   - 被退出登录（401）或拒绝连接（403）后不再重连，交给用户处理
import fs from 'node:fs';
import net from 'node:net';
import { Readable } from 'node:stream';
import makeWASocket, { Browsers, DisconnectReason } from 'baileys';
import waMedia from '../wa-media.js';
import QRCode from 'qrcode';
import { makeTransport, makeDirectTransport } from './transport.mjs';
import { makeAuthState } from './vault.mjs';
import { ChatStore, phoneOf, lidKey } from './store.mjs';
import { waVersion, resetVersionCache } from './version.mjs';
import { crmItem, backfillItems } from './crm.mjs';

export const SEND_LIMIT = 10;
export const VOICE_MAX_BYTES = 16 * 1024 * 1024; // 一条语音最多下载这么多（5 分钟的语音一般不到 1 MB）
export const IMAGE_MAX_BYTES = 12 * 1024 * 1024; // 一张图片最多下载这么多（WhatsApp 发图一般不到 1 MB）
const VOICE_TIMEOUT_MS = 45 * 1000;
const SEND_WINDOW_MS = 60 * 1000;
const MAX_TEXT = 4000;
const MAX_SAME_ERROR = 5; // 这些错误连续出现这么多次就不再重连
// 只有这些断开原因重连没用（会话坏了、设备不匹配）；网络类断开（408、428、503 等）一直退避重连
const HOPELESS_CODES = new Set([500, 411]);
const MAX_RETRY_MS = 5 * 60 * 1000;
// 代理端口通、但一直连不上 WhatsApp（多半是 Clash 当前节点挂了）：
// 30 秒还没连上，或者连续失败 3 次，就报“连不上 WhatsApp”，界面换成带原因的问题页。
// 这时最长 1 分钟重试一次，节点恢复后很快自动连上（这种情况连接根本到不了 WhatsApp）。
export const SLOW_MS = 30 * 1000;
export const SLOW_FAILS = 3;
const SLOW_RETRY_MS = 60 * 1000;

// 只记录错误的简短说明，长数字（可能是号码）换掉
const scrub = (s) => String(s || '').replace(/\d{6,}/g, '[号码]').slice(0, 300);

function makeLogger(report) {
  const logger = {
    level: 'error',
    child: () => logger,
    trace() {}, debug() {}, info() {}, warn() {},
    error(obj, msg) { report(scrub(msg || obj?.err?.message || obj?.message || 'error')); },
    fatal(obj, msg) { report(scrub(msg || obj?.err?.message || obj?.message || 'fatal')); },
  };
  return logger;
}

// 先试一下代理端口通不通（只连代理本身）
function probe(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => { clearTimeout(timer); sock.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export function browserFor(os) {
  if (os === 'darwin') return Browsers.macOS('Desktop');
  if (os === 'win32') return Browsers.windows('Desktop');
  return Browsers.ubuntu('Desktop');
}

// 下载并解密一个媒体文件（语音、图片），代替 Baileys 的 downloadContentFromMessage：
// 地址只拼成 https://mmg.whatsapp.net + directPath，不跟随跳转（Baileys 用消息里 url 的主机、会跟随跳转，也不验校验码）；
// 密文最多读 max 加一点（补齐和校验码），先验校验码再解密。走这个号自己的代理（dispatcher）。
// 返回一个只有解密后内容的流；HTTP 出错时抛带 output.statusCode 的错（404、410 要请手机重新上传）
export async function downloadMedia({ mediaKey, directPath }, type, opts = {}) {
  const url = waMedia.mediaUrl({ directPath });
  if (!url) throw new Error('bad_host');
  const res = await fetch(url, {
    dispatcher: opts.options?.dispatcher,
    method: 'GET',
    redirect: 'error',
    headers: { Origin: 'https://web.whatsapp.com' },
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* 不要了 */ }
    throw Object.assign(new Error(`HTTP ${res.status}`), { output: { statusCode: res.status } });
  }
  const max = opts.max || VOICE_MAX_BYTES;
  const file = await waMedia.readCapped(res, max + 32);
  if (!file) throw new Error(opts.tooBig || 'too_big');
  const d = waMedia.decryptMedia(file, mediaKey, type === 'image' ? 'WhatsApp Image Keys' : 'WhatsApp Audio Keys');
  file.fill(0);
  if (!d.ok) throw new Error(type === 'image' ? '图片文件不对' : '语音文件不对，请在手机上听');
  return Readable.from([d.data]);
}

export class Session {
  // cfg: { id, proxy, dir, key(hex), os }；post(message) 发给主进程
  constructor(cfg, post, opts = {}) {
    this.id = cfg.id;
    this.cfg = cfg;
    this.post = post;
    this.key = Buffer.from(cfg.key, 'hex');
    if (this.key.length !== 32) throw new Error('密钥长度不对');
    this.makeSocket = opts.makeSocket || makeWASocket; // 自检时替换
    this.fetchVersion = opts.fetchVersion; // 自检时替换
    this.slowMs = opts.slowMs || SLOW_MS; // 自检时改短
    this.status = 'idle';
    this.attempt = 0;
    this.fails = 0; // 连续几次没连上（连上过或出了二维码就清零）
    this.unreachable = false; // 已经报了“连不上 WhatsApp”
    this.wasOpen = false; // 这次启动后连上过（没连上过的号界面写“正在连接”，不写“连接断开”）
    this.lastErr = '';
    this.sends = [];
    this.watched = false;
    this.watchJid = null;
    this.rev = 0;
    this.lastUnread = -1;
    this.crmSince = Number(cfg.crm) || 0; // 开了 CRM 同步：只收这个时间之后的消息；0 = 没开
  }

  // 主进程打开 / 关掉这个号的 CRM 同步
  setCrm(since) { this.crmSince = Number(since) || 0; }

  // 按 @lid 查真实号码：先查 Baileys 的 lidMapping，未命中或出错时回退查 store.altPn（键规范化一致）
  async resolveLidPn(sock, lid) {
    try {
      const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(lid);
      if (mapped) {
        this.store?.setAltPn?.(lid, String(mapped));
        return mapped;
      }
    } catch { /* Baileys 映射不可用时退回本地 altPn */ }
    const k = lidKey(lid);
    return this.store?.getAltPn?.(lid) || this.store?.altPn?.get(lid) || (k ? this.store?.altPn?.get(k) : '') || '';
  }

  // 只取单聊里开关打开之后的消息（见 crm.mjs）。历史同步（messaging-history.set）不走这里
  async captureCrm(sock, messages) {
    const since = this.crmSince;
    const items = [];
    let skipped = 0;
    const pnForLid = (lid) => this.resolveLidPn(sock, lid);
    for (const m of messages) {
      try {
        const r = await crmItem(m, since, pnForLid);
        if (!r) continue;
        if (r.skip) { skipped += 1; continue; }
        // 对方的 WhatsApp 名字：通讯录名字、对方自己设的名字（store 在 addMessage 时已经记下 pushName）
        const jid = String(m.key.remoteJid || '');
        const name = this.store ? this.store.nameOf(jid) || this.store.nameOf(`${r.item.peer}@s.whatsapp.net`) : '';
        // 客户发来的图片（下载信息在本机缓存里）：带上对话编号，主进程拿去识图（见 src/image-read.js）；队列不存它
        const img = !r.item.out && this.store?.image?.(jid, String(m.key.id)) ? { imgJid: jid } : {};
        items.push(name ? { ...r.item, name, ...img } : { ...r.item, ...img });
      } catch { /* 这一条取不出来就跳过 */ }
    }
    if (sock !== this.sock || this.crmSince !== since || (!items.length && !skipped)) return;
    this.post({ type: 'crm', id: this.id, items, skipped });
  }

  // 补传本机缓存里 since 之后的单聊（主进程在这个号第一次开始采集时调用一次）
  async crmBackfill(since) {
    if (!this.store || this.status !== 'open' || !this.sock) return null; // 没连上：主进程下一轮再试，不算补过
    const sock = this.sock;
    const pnForLid = (lid) => this.resolveLidPn(sock, lid);
    return backfillItems(this.store, Number(since) || 0, pnForLid);
  }

  log(msg) { this.post({ type: 'log', id: this.id, msg: scrub(msg) }); }

  setStatus(status, extra = {}) {
    this.status = status;
    this.post({ type: 'state', id: this.id, status, ...extra });
  }

  async start() {
    this.stopped = false;
    clearTimeout(this.retryTimer);
    if (this.sock || this.starting) return;
    this.starting = true;
    try {
      this.watchSlow();
      // 刚才是代理端口不通：先保持那个提示，这次连上了或者换了原因再更新，免得问题页来回跳
      if (this.status !== 'proxyDown') this.setDown('connecting');
      try {
        if (!this.auth) this.auth = makeAuthState(this.cfg.dir, this.key, (e) => this.log(`凭据写盘失败：${e.message}`));
        if (!this.store) this.store = new ChatStore(this.cfg.dir, this.key, (e) => this.log(`聊天缓存写盘失败：${e.message}`));
      } catch (e) {
        this.setStatus('authError', { detail: scrub(e.message) });
        return;
      }
      if (this.cfg.proxy) {
        const u = new URL(this.cfg.proxy);
        if (!(await probe(u.hostname, Number(u.port)))) {
          if (this.stopped) return;
          this.lastErr = '';
          this.setStatus('proxyDown');
          this.scheduleRetry();
          return;
        }
      }
      if (this.stopped) return;
      if (!this.transport) this.transport = this.cfg.proxy ? makeTransport(this.cfg.proxy) : makeDirectTransport();
      this.version = await waVersion(this.transport.dispatcher, (m) => this.log(m), this.fetchVersion);
      if (this.stopped || this.sock) return;
      this.connect();
    } finally {
      this.starting = false;
    }
  }

  // 还没连上时的状态：已经报了“连不上 WhatsApp”就一直显示它，免得每次重试问题页一闪就没
  setDown(status, extra = {}) {
    if (this.unreachable) this.setStatus('unreachable', { detail: this.lastErr, ...extra });
    else this.setStatus(status, { fresh: !this.wasOpen, ...extra });
  }

  // 开始等连接：30 秒还没连上（也没出二维码）就报原因
  watchSlow() {
    if (this.slowTimer || this.unreachable) return;
    this.slowTimer = setTimeout(() => { this.slowTimer = null; this.markUnreachable(); }, this.slowMs);
  }

  markUnreachable() {
    if (this.stopped || this.unreachable) return;
    this.unreachable = true;
    // 代理端口不通（proxyDown）原因更具体，保持不变；被封、退出登录这些也不覆盖
    if (['connecting', 'reconnecting'].includes(this.status)) this.setDown(this.status);
  }

  // 连上 WhatsApp 了（登录成功或出了二维码）：清掉计数和计时
  reached() {
    clearTimeout(this.slowTimer);
    this.slowTimer = null;
    this.fails = 0;
    this.unreachable = false;
    this.lastErr = '';
  }

  connect() {
    const { agent, dispatcher } = this.transport;
    const sock = this.makeSocket({
      auth: this.auth.state,
      logger: makeLogger((m) => this.log(m)),
      browser: browserFor(this.cfg.os),
      ...(this.version ? { version: this.version } : {}), // 查不到时用 Baileys 内置版本
      agent, // WebSocket
      fetchAgent: agent, // 上传：Baileys 在 Node 里用 http 模块上传，要的是 https.Agent（不是 undici dispatcher）
      options: { dispatcher }, // 历史同步、聊天记录等下载
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      emitOwnEvents: true,
      shouldIgnoreJid: (jid) => !!jid && (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')),
      getMessage: async (key) => this.store?.sentMessage(key.id), // 对方请求重发自己发过的消息
    });
    this.sock = sock;
    this.qrShown = false;
    const ev = sock.ev;
    ev.on('creds.update', () => this.auth && this.auth.saveCreds());
    ev.on('connection.update', (u) => this.onConnection(sock, u));
    const absorbContact = (c) => {
      if (!c) return;
      this.store.setName(c.id, c.name || c.notify || c.verifiedName);
      if (c.lid && c.phoneNumber) this.store.setAltPn(c.lid, c.phoneNumber);
      else if (c.id && c.phoneNumber) this.store.setAltPn(c.id, c.phoneNumber);
      else if (c.lid && c.id) this.store.setAltPn(c.lid, c.id);
    };
    ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      if (sock !== this.sock) return;
      for (const c of contacts || []) absorbContact(c);
      for (const c of chats || []) this.store.updateChat(c);
      for (const m of messages || []) this.store.addMessage(m, { countUnread: false });
      this.changed();
      if (messages && messages.length) this.post({ type: 'history', id: this.id });
    });
    // 在线时的对话变化：unreadCount 正数是 Baileys 这一批新增的条数，新消息的未读由下面 messages.upsert 一条条加（见 store.liveChat）
    // 都只认当前连接：退出登录后 store 是 null，旧连接晚到的事件不能让后台进程抛错重启
    const live = (fn) => (arg) => { if (sock === this.sock && this.store) fn(arg); };
    ev.on('chats.upsert', live((list) => { for (const c of list) this.store.liveChat(c); this.changed(); }));
    ev.on('chats.update', live((list) => { for (const c of list) this.store.liveChat(c); this.changed(); }));
    ev.on('chats.delete', live((ids) => { for (const id of ids) this.store.remove(id); this.changed(); }));
    const names = live((list) => { for (const c of list) absorbContact(c); this.changed(); });
    ev.on('contacts.upsert', names);
    ev.on('contacts.update', names);
    ev.on('groups.update', live((list) => { for (const g of list) if (g.subject) this.store.updateChat({ id: g.id, subject: g.subject }); this.changed(); }));
    ev.on('messages.upsert', ({ messages, type }) => {
      if (sock !== this.sock) return;
      for (const m of messages) {
        // notify：在线收到的；append：断线期间收到、重连后补发的（比缓存里最后一条新才算未读），或自己发的
        const r = this.store.addMessage(m, { countUnread: type === 'notify' ? true : type === 'append' ? 'newer' : false });
        if (r && r.incoming) this.post({ type: 'incoming', id: this.id, jid: r.jid });
      }
      if (this.crmSince) this.captureCrm(sock, messages);
      this.changed();
    });
  }

  onConnection(sock, { connection, lastDisconnect, qr }) {
    if (sock !== this.sock) return;
    if (qr) {
      this.qrShown = true;
      this.reached();
      QRCode.toDataURL(qr, { margin: 1, width: 264 }).then((url) => {
        if (sock === this.sock && !this.stopped) this.setStatus('qr', { qr: url });
      }, (e) => this.log(`二维码生成失败：${e.message}`));
    }
    if (connection === 'open') {
      this.reached();
      this.wasOpen = true;
      this.attempt = 0;
      this.lastCode = null;
      this.sameCode = 0;
      // 自己的号（如 "8613800000000:12@s.whatsapp.net"），主进程只取出手机号显示在侧栏
      this.setStatus('open', { me: String(this.auth?.state?.creds?.me?.id || '').slice(0, 100) });
      this.changed();
      // 群名称
      sock.groupFetchAllParticipating().then((groups) => {
        if (sock !== this.sock || !this.store) return;
        for (const g of Object.values(groups || {})) this.store.updateChat({ id: g.id, subject: g.subject });
        this.changed();
      }, () => {});
    }
    if (connection !== 'close') return;
    this.sock = null;
    if (this.stopped) return;
    const code = lastDisconnect?.error?.output?.statusCode;
    if (code === DisconnectReason.loggedOut) {
      // 手机上移除了设备或登录失效：删掉凭据和聊天缓存，不再 flush 回写磁盘，下次重新扫码
      if (this.auth) { this.auth.wipe(); this.auth = null; }
      if (this.store) {
        this.store.save.cancel();
        fs.rmSync(this.store.file, { force: true });
        this.store = null;
      }
      this.setStatus('loggedOut');
      return;
    }
    this.flush();
    if (code === DisconnectReason.forbidden) { this.setStatus('banned'); return; }
    if (code === DisconnectReason.connectionReplaced) { this.setStatus('replaced'); return; }
    if (code === 405) { resetVersionCache(); this.setStatus('outdated'); return; } // 版本被拒：下次连接重新查
    if (code === DisconnectReason.restartRequired) { this.start(); return; } // 扫码成功后的正常重启
    if (this.qrShown && !this.auth.state.creds.me) { this.setStatus('qrExpired'); return; }
    const errMsg = String(lastDisconnect?.error?.message || '').split('\n')[0];
    // 500 badSession、411 这类错误连续出现，重连也没用，停下来让用户处理；网络类断开不计数。
    // 连接本身没建立（Baileys 报 “WebSocket Error”，比如代理节点不通）也会带 500，那是网络问题，照样一直重试
    if (HOPELESS_CODES.has(code) && !/^WebSocket Error/.test(errMsg)) {
      this.sameCode = code === this.lastCode ? this.sameCode + 1 : 1;
      this.lastCode = code;
      if (this.sameCode >= MAX_SAME_ERROR) { this.setStatus('stuck', { code }); return; }
    }
    this.fails += 1;
    this.lastErr = scrub(errMsg);
    if (this.fails >= SLOW_FAILS) this.unreachable = true;
    this.watchSlow();
    this.setDown('reconnecting', { code: code || 0 });
    this.scheduleRetry();
  }

  scheduleRetry() {
    clearTimeout(this.retryTimer);
    const delay = Math.min(10000 * 2 ** Math.min(this.attempt, 10), this.unreachable ? SLOW_RETRY_MS : MAX_RETRY_MS);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => this.start(), delay);
  }

  // 主进程关心的变化（未读数、对话列表）合并后再发
  changed() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => { this.emitTimer = null; this.emitNow(); }, 250);
  }

  emitNow() {
    if (!this.store) return;
    const unread = this.store.unreadChats();
    // 带上最近几个有未读的对话（名字、未读条数、最后一条预览），主进程弹窗用。
    // 未读对话数没变、但某个客户又发了一条（未读条数变了）也推一次
    const chats = this.store.summary().filter((c) => c.unread > 0).slice(0, 5)
      .map((c) => ({ jid: c.jid, name: c.name, unread: c.unread, ts: c.ts, preview: String(c.preview || '').slice(0, 160), muted: c.muted, group: c.group, is_group: c.is_group }));
    const sig = `${unread}|${chats.map((c) => `${c.jid}:${c.unread}${c.muted ? 'm' : ''}`).join(',')}`;
    if (sig !== this.lastUnreadSig) {
      this.lastUnreadSig = sig;
      this.lastUnread = unread;
      this.post({ type: 'unread', id: this.id, count: unread, chats });
    }
    if (!this.watched) return;
    const jid = this.watchJid;
    this.rev += 1;
    this.post({
      type: 'view',
      id: this.id,
      rev: this.rev,
      chats: this.store.summary(),
      jid,
      title: jid ? (this.store.nameOf(jid) || '') : '',
      messages: jid ? this.store.messages(jid) : [],
    });
  }

  // 主进程告诉我们这个号正在被看、看的是哪个对话
  watch(watched, jid) {
    this.watched = !!watched;
    if (jid !== undefined) this.watchJid = jid || null;
    if (this.watched) this.emitNow();
  }

  // 用户打开对话时发已读回执
  async read(jid) {
    if (!this.store) return;
    const keys = this.store.takeUnread(jid);
    this.changed();
    if (keys.length && this.sock && this.status === 'open') {
      try { await this.sock.readMessages(keys); } catch (e) { this.log(`已读回执失败：${e.message}`); }
    }
  }

  // MCP 搜索对话用：本机保存的全部对话，只读。号码只给个人对话，群和隐藏号码的对话没有
  chatList() {
    if (!this.store) return null;
    return this.store.summary(2000).map((c) => ({
      jid: c.jid, name: c.name, number: phoneOf(c.jid), unread: c.unread, ts: c.ts, group: c.group,
      preview: String(c.preview || '').slice(0, 160),
      ...replyState(this.store.messages(c.jid, 500)),
    }));
  }

  // 顶栏“客户当地时间”用：对话的真实号码（只有数字）。隐私编号 @lid 先看消息里带的 remoteJidAlt，再查 Baileys 的 lid 映射
  async peerNumber(jid) {
    jid = String(jid || '');
    let m = /^(\d{6,20})(?::\d+)?@s\.whatsapp\.net$/.exec(jid);
    if (m) return m[1];
    if (!jid.endsWith('@lid')) return '';
    const k = lidKey(jid);
    const alt = this.store?.getAltPn?.(jid) || this.store?.altPn?.get(jid) || (k ? this.store?.altPn?.get(k) : '') || '';
    m = /^(\d{6,20})(?::\d+)?@s\.whatsapp\.net$/.exec(String(alt));
    if (m) return m[1];
    try {
      m = /^(\d{6,20})(?::\d+)?@s\.whatsapp\.net$/.exec(String((await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(jid)) || ''));
    } catch {
      return '';
    }
    return m ? m[1] : '';
  }

  // 转文字用：下载并解密客户发来的一条语音（OGG/Opus），只放内存，不写盘。
  // 只走这个号自己的代理（transport.dispatcher）；链接过期（404/410）就请手机重新上传一次再下。
  // opts.download 自检时替换
  async voice(jid, id, opts = {}) {
    const v = this.store?.voice(jid, id);
    if (!v) throw new Error('找不到这条语音，请在手机上听');
    return this.media(jid, id, v, 'audio', opts);
  }

  // 识图用：下载并解密客户发来的一张图片，只放内存，不写盘（和语音一样走这个号自己的代理，过期先请手机重新上传）
  async image(jid, id, opts = {}) {
    const v = this.store?.image(jid, id);
    if (!v) throw new Error('找不到这张图片');
    return this.media(jid, id, v, 'image', opts);
  }

  async media(jid, id, v, type, opts = {}) {
    const image = type === 'image';
    const max = image ? IMAGE_MAX_BYTES : VOICE_MAX_BYTES;
    const tooBig = image ? '图片太大' : '语音太大，请在手机上听';
    if (!this.transport) throw new Error(image ? '还没连上' : '还没连上，暂时不能转文字');
    const download = opts.download || downloadMedia;
    const get = async () => {
      // 地址自己拼：只用 directPath（或正好是 mmg.whatsapp.net 的 url 的路径），消息里带的主机不用
      const dp = waMedia.mediaPath(v.dp, v.url);
      if (!dp) throw new Error(image ? '图片地址不对' : '语音地址不对，请在手机上听');
      let stream = null;
      let timer;
      const stop = new AbortController();
      const read = (async () => {
        stream = await download({ mediaKey: Buffer.from(v.mk, 'base64'), directPath: dp }, type, { host: waMedia.MEDIA_HOST, max, tooBig, signal: stop.signal, options: { dispatcher: this.transport.dispatcher } });
        const parts = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > max) throw new Error(tooBig);
          parts.push(chunk);
        }
        return Buffer.concat(parts);
      })();
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(image ? '下载图片超时' : '下载语音超时')), VOICE_TIMEOUT_MS); });
      try {
        return await Promise.race([read, late]);
      } finally {
        clearTimeout(timer);
        stop.abort();
        read.catch(() => {});
        try { stream?.destroy?.(); } catch { /* 已经结束 */ }
      }
    };
    try {
      return await get();
    } catch (e) {
      const code = e?.output?.statusCode || e?.data?.statusCode;
      if (![404, 410].includes(code) || !this.sock || this.status !== 'open') throw e;
      // 链接过期：让手机重新上传（手机要在线），拿到新地址再下一次
      const field = image ? 'imageMessage' : 'audioMessage';
      const message = { [field]: { mediaKey: Buffer.from(v.mk, 'base64'), directPath: v.dp, url: v.url } };
      const updated = await this.sock.updateMediaMessage({ key: { remoteJid: jid, id, fromMe: false, ...(v.p ? { participant: v.p } : {}) }, message });
      const a = updated?.message?.[field] || message[field];
      if (image) this.store.setImagePath(jid, id, a.directPath, a.url);
      else this.store.setVoicePath(jid, id, a.directPath, a.url);
      v.dp = a.directPath || v.dp;
      v.url = a.url || v.url;
      return get();
    }
  }

  async send(jid, text) {
    text = String(text || '').trim();
    if (this.status === 'loggedOut') throw new Error('这个号已退出登录，请重新扫码');
    if (!text) throw new Error('消息是空的');
    if (text.length > MAX_TEXT) throw new Error(`一条消息最多 ${MAX_TEXT} 个字`);
    if (!this.sock || this.status !== 'open') throw new Error('还没连上，暂时不能发送');
    if (!this.store.chats.has(jid)) throw new Error('只能回复已有的对话');
    const now = Date.now();
    this.sends = this.sends.filter((t) => now - t < SEND_WINDOW_MS);
    if (this.sends.length >= SEND_LIMIT) throw new Error(`发送太快：每个号每分钟最多 ${SEND_LIMIT} 条，请稍后再发`);
    this.sends.push(now);
    const sent = await this.sock.sendMessage(jid, { text });
    if (sent?.key?.id && sent.message) this.store?.rememberSent(sent.key.id, sent.message);
  }

  flush() {
    try { this.auth && this.auth.flush(); } catch { /* 已在 onError 里记录 */ }
    try { this.store && this.store.save.flush(); } catch { /* 同上 */ }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.slowTimer);
    this.slowTimer = null;
    clearTimeout(this.emitTimer);
    this.emitTimer = null;
    const sock = this.sock;
    this.sock = null;
    if (sock) { try { sock.end(undefined); } catch { /* 已经断开 */ } }
    this.flush();
    this.status = 'idle';
  }

  // 删除账号：已连上时先让手机上的“已关联的设备”退出，再删本机数据
  async logout() {
    const sock = this.sock;
    if (sock && this.status === 'open') {
      try {
        await Promise.race([sock.logout(), new Promise((resolve) => { setTimeout(resolve, 6000); })]);
      } catch { /* 退不掉也继续删本机数据 */ }
    }
    this.stop();
    if (this.auth) this.auth.wipe();
    if (this.store) this.store.save.cancel();
    this.auth = null;
    this.store = null;
    fs.rmSync(this.cfg.dir, { recursive: true, force: true });
  }
}

// 待回复用：最后一条是不是自己发的（me），我们最后一条之后客户第一条的时间（wait，秒；没有是 0）
export function replyState(msgs) {
  if (!Array.isArray(msgs) || !msgs.length) return { me: null, wait: 0 };
  let wait = 0;
  for (let i = msgs.length - 1; i >= 0 && !msgs[i].me; i -= 1) wait = msgs[i].ts;
  return { me: !!msgs[msgs.length - 1].me, wait };
}
