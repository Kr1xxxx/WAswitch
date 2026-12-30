// 在仿 WhatsApp 页面里造一份「内存里的聊天」，照 WhatsApp 网页版的样子：window.require('WAWebCollections') 给出 Chat / Msg / Contact 集合，
// 每一项是带取值器的模型（数据在 __x_ 开头的字段里，或只在取值器后面），集合用 getModelsArray() 列出。
//   shape: 'fields' 数据在 __x_ 字段里 | 'getters' 只有取值器 | 'store' 旧的 window.Store
// 读的时候碰到不该碰的东西都记进 window.__touched：调用集合或模型的任何别的方法、页面变化、点击、滚动、联网。
// 用法：executeJavaScript(`(${install})(${JSON.stringify({ shape, chats, extra })})`)
/* eslint-disable no-undef */
module.exports = function install({ shape, chats, contacts = [], bulk = null }) {
  const touched = [];
  window.__touched = touched;
  const trap = (name) => function trapped() { touched.push(name); return undefined; };
  const model = (data, own = {}) => {
    const proto = { sendSeen: trap('sendSeen'), markRead: trap('markRead'), delete: trap('delete'), set: trap('set'), toJSON: trap('toJSON') };
    const m = Object.create(proto);
    for (const [k, v] of Object.entries(data)) {
      if (shape === 'getters') Object.defineProperty(proto, k, { get: () => v, enumerable: true, configurable: true });
      else { m[`__x_${k}`] = v; Object.defineProperty(proto, k, { get() { return this[`__x_${k}`]; }, enumerable: true, configurable: true }); }
    }
    return Object.assign(m, own);
  };
  const wid = (jid) => { const [user, server] = jid.split('@'); return { user, server, _serialized: jid, toString: () => jid }; };
  const col = (list, name) => ({ getModelsArray: () => list, _models: list, loadEarlierMsgs: trap(`${name}.loadEarlierMsgs`), sendMsg: trap(`${name}.sendMsg`), find: trap(`${name}.find`), add: trap(`${name}.add`), on: trap(`${name}.on`) });
  const allMsgs = [];
  let seq = 0;
  const msgModel = (jid, m) => {
    seq += 1;
    const id = { id: m.id || `MSG${String(seq).padStart(6, '0')}`, fromMe: !!m.me, remote: wid(jid) };
    return model({ id, type: m.type || 'chat', t: m.t, body: m.body, caption: m.caption, filename: m.filename, author: m.author ? wid(m.author) : undefined, notifyName: m.notifyName, ack: m.ack });
  };
  const chatModels = chats.map((c) => {
    const inChat = (c.msgs || []).map((m) => msgModel(c.jid, m));
    // 全局那份里：对话自己那份的最后一条也在，加上打开软件以后收到的
    if (inChat.length) allMsgs.push(inChat[inChat.length - 1]);
    for (const m of c.global || []) allMsgs.push(msgModel(c.jid, m));
    return model({ id: wid(c.jid), t: c.t, unreadCount: c.unread || 0, archive: !!c.archive, mute: { expiration: c.mute || 0 }, formattedTitle: c.title, name: c.name }, { msgs: Object.assign(col(inChat, 'msgs'), { msgLoadState: { noEarlierMsgs: !!c.complete } }) });
  });
  if (bulk) {
    for (let i = 0; i < bulk.chats; i += 1) {
      const jid = `4917${String(1000000 + i)}@c.us`;
      const list = [];
      for (let k = 0; k < bulk.msgs; k += 1) list.push(msgModel(jid, { t: bulk.t - (bulk.msgs - k) * 60 - i, body: `Message ${k} from customer ${i}, please send the catalog and prices for Berlin.`, me: k % 3 === 0 }));
      allMsgs.push(...list);
      chatModels.push(model({ id: wid(jid), t: bulk.t - i, unreadCount: i % 5 ? 0 : 2, archive: false, mute: { expiration: 0 }, formattedTitle: `Customer ${i}` }, { msgs: col([list[list.length - 1]], 'msgs') }));
    }
  }
  const all = { Chat: col(chatModels, 'Chat'), Msg: col(allMsgs, 'Msg'), Contact: col(contacts.map((c) => model({ id: wid(c.id), name: c.name, phoneNumber: c.phone ? wid(c.phone) : undefined, lid: c.lid ? wid(c.lid) : undefined })), 'Contact') };
  if (shape === 'store') { window.Store = all; } else {
    window.require = (name) => {
      if (name === 'WAWebCollections') return all;
      if (/Send|Seen|Read|Action/.test(name)) touched.push(`require ${name}`);
      throw new Error(`Requiring unknown module "${name}"`);
    };
  }
  new MutationObserver((l) => touched.push(`DOM ×${l.length}`)).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  for (const e of ['click', 'mousedown', 'keydown', 'focusin', 'scroll']) document.addEventListener(e, () => touched.push(e), true);
  window.fetch = trap('fetch');
  window.WebSocket.prototype.send = trap('WebSocket.send');
  window.__names = Object.getOwnPropertyNames(window).join();
  return true;
};
