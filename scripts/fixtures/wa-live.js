// 会动的仿 WhatsApp 网页版：点对话会打开、能打字、按发送会真的多一条消息，内存里的聊天跟着变。
// 给 check-ai-page.js、check-mcp-app.js 用；只读的检查用 wa-memory.js（这里也用它造内存）。
// 照真的页面：左侧列表只画看得见的那几行，在 requestAnimationFrame 里重画（后台页面平时不画，见 ai-page.js）；有字才有发送按钮；每个对话各留各的草稿。
//   chats：[{ name, phone, unread, msgs: [{ min（几分钟前）, me, body }] }]；openPhone：/send?phone= 打开的那个
//   fault（测出错）：'stuck' 按发送没反应 | 'queue' 发出去一直排队 | 'fail' 发失败 | 'jump' 一打字就跳到别的对话 | 'slow' 点了对话 600 毫秒才打开 | 'lost' 发了但内存里读不到
//     | 'miss' 第一次按下那一刻列表重画，这一下落空
//     | 'blind' 看不出现在开着哪个对话：内存里没标，消息编号是新版的，不带号码
//     | 'cover' 出文件预览时，顶栏和消息从页面上拿掉（'blind'、'dropjump' 也这样）| 'dragjump' 文件拖到上面还没放下，跳到别的对话 | 'dropjump' 放下那一刻跳到别的对话
// 发出去的记在 window.__sent；打开过的对话记在 window.__opened
// 看得见又有焦点时，开着的对话算已读（照 WhatsApp 的做法），记在 window.__read；window.__receive(号码, 文字) 是客户又发来一条
const installMemory = require('./wa-memory');

/* eslint-disable no-undef */
function run({ chats, openPhone, fault, isNew }) {
  const ROW = 72;
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const hm = (t) => { const d = new Date(t * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const date = (t) => { const d = new Date(t * 1000); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`; };
  const box = () => document.querySelector('#main footer [contenteditable="true"]');
  const sent = window.__sent = [];
  const opened = window.__opened = [];
  const read = window.__read = [];
  window.__fault = fault || '';
  const drafts = new Map();
  let open = null;
  let archived = false;

  // ---- 内存 ----
  const models = () => window.require('WAWebCollections').Chat.getModelsArray();
  const modelOf = (c) => models().find((m) => m.__x_id._serialized === c.jid);
  function remember(c, m) {
    const x = modelOf(c);
    const model = { __x_id: { id: m.id, fromMe: !!m.me, remote: x.__x_id }, __x_type: m.type || 'chat', __x_t: m.t, __x_body: m.body, __x_filename: m.filename, __x_ack: m.ack };
    x.msgs._models.push(model);
    window.require('WAWebCollections').Msg._models.push(model);
    x.__x_t = m.t;
    return model;
  }

  // ---- 左侧列表 ----
  const pane = document.querySelector('#pane-side');
  const grid = pane.querySelector('[role="grid"]');
  const listed = () => chats.filter((c) => !!c.archived === archived && !c.hidden).sort((a, b) => b.t - a.t);
  const last = (c) => c.msgs[c.msgs.length - 1];
  function rowHtml(c, i) {
    const m = last(c) || { t: c.t, body: '' };
    return `<div role="row" data-testid="list-item-${i}" style="position:absolute;left:0;right:0;height:${ROW}px;transform:translateY(${i * ROW}px)" data-i="${chats.indexOf(c)}"><div tabindex="-1" aria-selected="${c === open}"><div data-testid="cell-frame-container"><div>
<div role="gridcell" aria-colindex="2"><div data-testid="cell-frame-title"><span dir="auto" title="${esc(c.name)}">${c.html || esc(c.name)}</span></div><div>${hm(m.t)}</div></div>
<div><div><span title="${esc(m.body)}">${m.me ? '<div><span data-testid="last-msg-status" aria-label=" Read "><span data-icon="msg-dblcheck"></span></span></div>' : ''}<span dir="ltr">${esc(m.body)}</span></span></div><div role="gridcell" aria-colindex="1"><span>${c.unread ? `<span aria-label="${c.unread} unread messages">${c.unread}</span>` : ''}</span></div></div>
</div></div></div></div>`;
  }
  let queued = false;
  const drawList = () => {
    queued = false;
    const list = listed();
    const from = Math.max(0, Math.floor(pane.scrollTop / ROW) - 1);
    const to = Math.min(list.length, Math.ceil((pane.scrollTop + pane.clientHeight) / ROW) + 1);
    grid.style.height = `${list.length * ROW}px`;
    grid.setAttribute('aria-rowcount', list.length);
    grid.innerHTML = list.slice(from, to).map((c, i) => rowHtml(c, from + i)).join('');
  };
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(drawList); } };
  window.__redraw = redraw;
  pane.addEventListener('scroll', redraw);
  addEventListener('resize', redraw);
  grid.addEventListener('contextmenu', (e) => { const r = e.target.closest('[data-i]'); if (r) { e.preventDefault(); menu(chats[r.dataset.i]); } }); // 真的网页也是：在一行上点右键出它的菜单
  grid.addEventListener('click', (e) => { const r = e.target.closest('[data-i]'); if (r) setTimeout(() => show(chats[r.dataset.i]), window.__fault === 'slow' ? 600 : 20); });
  grid.addEventListener('mousedown', () => { if (window.__fault === 'miss') { window.__fault = ''; drawList(); } });
  document.querySelector('#archived').onclick = () => { archived = !archived; document.querySelector('#archived').setAttribute('aria-pressed', archived); redraw(); };

  // ---- 右侧对话 ----
  const bubble = (c, m) => `<div role="row"><div tabindex="-1" data-id="${window.__fault === 'blind' ? m.id.padEnd(32, '0').slice(0, 32) : `${m.me ? 'true' : 'false'}_${c.phone}@c.us_${m.id}`}"><div class="message-${m.me ? 'out' : 'in'}">${m.me ? '' : '<span aria-hidden="true" data-icon="tail-in"></span>'}<div class="copyable-text" data-pre-plain-text="[${hm(m.t)}, ${date(m.t)}] ${esc(m.me ? 'Emma' : c.name)}: "><div><span class="selectable-text copyable-text"><span>${esc(m.body)}</span></span></div></div><div>${hm(m.t)}${m.me ? '<span data-icon="msg-dblcheck"></span>' : ''}</div></div></div></div>`;
  const text = () => { const b = box(); return b ? [...b.childNodes].map((n) => n.textContent).join('\n') : ''; };
  const setText = (t) => { box().innerHTML = t ? t.split('\n').map((l) => `<p dir="auto">${esc(l) || '<br>'}</p>`).join('') : '<p><br></p>'; };
  function foot() {
    const has = !!text().trim();
    const act = document.querySelector('#main footer .act');
    if (!!act.dataset.send === has && act.firstChild) return;
    act.dataset.send = has ? '1' : '';
    act.innerHTML = has ? '<button aria-label="Send"><span data-icon="wds-ic-send-filled"><svg width="24" height="24"></svg></span></button>' : '<button aria-label="Voice message"><span data-icon="mic-outlined"><svg width="24" height="24"></svg></span></button>';
    if (has) act.firstChild.onclick = send;
  }
  function markRead() {
    if (!open || !document.hasFocus() || document.visibilityState !== 'visible') return;
    open.unread = 0;
    modelOf(open).__x_unreadCount = 0;
    if (!read.includes(open.name)) read.push(open.name);
  }
  addEventListener('focus', markRead);
  document.addEventListener('visibilitychange', markRead);
  function show(c) {
    if (!c) return;
    if (open && box()) drafts.set(open.jid, text());
    if (window.__fault !== 'blind') for (const m of models()) m.__x_active = m === modelOf(c);
    open = c;
    if (!opened.includes(c.name)) opened.push(c.name);
    markRead();
    document.querySelector('#main')?.remove();
    document.querySelector('#app').insertAdjacentHTML('beforeend', `<div id="main"><header><div role="button" tabindex="0"><span dir="auto" title="${esc(c.name)}">${c.html || esc(c.name)}</span><span title="online">online</span></div><button aria-label="Menu"><span data-icon="more-refreshed"><svg width="24" height="24"></svg></span></button></header>
<div class="scroll"><div role="application">${c.msgs.map((m) => bubble(c, m)).join('')}</div></div>
<footer><button aria-label="Attach"><span data-icon="plus-rounded"><svg width="24" height="24"></svg></span></button><div class="write"><div contenteditable="true" role="textbox" data-tab="10" aria-label="Type to ${esc(c.name)}"></div></div><div class="act"></div></footer></div>`);
    setText(drafts.get(c.jid) || '');
    foot();
    box().addEventListener('input', () => { foot(); if (window.__fault === 'jump') setTimeout(() => show(chats.find((x) => x !== c)), 0); });
    box().addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    document.querySelector('#main [aria-label="Menu"]').onclick = () => menu(c);
    document.querySelector('#main [aria-label="Attach"]').onclick = () => {
      if (window.__fault !== 'inputFallback' || document.querySelector('#attach-menu')) return;
      document.querySelector('#app').insertAdjacentHTML('beforeend', '<div id="attach-menu" style="position:absolute;left:320px;bottom:70px;background:white"><span>照片和视频</span><input type="file" accept="image/*,video/mp4"><input type="file" accept="*"></div>');
      for (const inp of document.querySelectorAll('#attach-menu input[type="file"]')) {
        inp.addEventListener('change', () => {
          const f = inp.files && inp.files[0];
          document.querySelector('#attach-menu')?.remove();
          if (f) openPreview(f);
        });
      }
    };
    document.querySelector('#main .scroll').scrollTop = 1e6;
    redraw();
  }
  function add(c, body, more = {}) {
    const m = { id: `3EB0${Math.random().toString(16).slice(2, 14).toUpperCase()}`, me: true, t: Math.floor(Date.now() / 1000), body, ack: 0, ...more };
    c.msgs.push(m);
    c.t = m.t;
    sent.push({ to: c.name, phone: c.phone, body, at: Date.now() });
    if (location.protocol === 'https:') navigator.sendBeacon('/sent', JSON.stringify({ to: c.name, phone: c.phone, body }));
    if (c === open) document.querySelector('#main [role="application"]').insertAdjacentHTML('beforeend', bubble(c, m));
    if (window.__fault !== 'lost') { const model = remember(c, m); if (window.__fault !== 'queue') setTimeout(() => { model.__x_ack = window.__fault === 'fail' ? -1 : 1; }, 60); }
    redraw();
  }
  function send() {
    const t = text().trim();
    if (!t || window.__fault === 'stuck') return;
    add(open, t);
    setText('');
    foot();
  }
  // 文件拖进对话：先盖一层「放在这里」，放下以后出预览，按预览上的发送才发出去。发了的记在 window.__sent：[文件] 名字 (大小)
  let over = null;
  const jump = () => { over = null; show(chats.find((x) => x !== open)); };
  addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (over || !e.target.closest?.('#main') || !e.dataTransfer.types.includes('Files')) return;
    document.querySelector('#main').insertAdjacentHTML('beforeend', '<div id="over" style="position:absolute;inset:0 0 0 300px;background:white">Drag file here</div>');
    over = document.querySelector('#over');
    if (window.__fault === 'dragjump') { window.__fault = ''; setTimeout(jump, 50); }
  });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('dragleave', (e) => { if (over && !e.relatedTarget?.closest?.('#main')) { over.remove(); over = null; } }); // 拖出对话区才收掉
  async function openPreview(f) {
    if (window.__fault === 'dropjump') jump();
    const c = open;
    const body = await f.text();
    const cover = ['cover', 'blind', 'dropjump'].includes(window.__fault);
    if (cover) document.querySelectorAll('#main header, #main [role="application"]').forEach((x) => x.remove());
    const close = () => { document.querySelector('#preview')?.remove(); if (cover) show(c); };
    const counted = window.__fault === 'countedSend' || window.__fault === 'countedSend2';
    const sendLabel = window.__fault === 'countedSend2' ? '发送 2 项所选内容' : counted ? '发送 1 项所选内容' : 'Send';
    const sendIcon = counted ? '<svg width="24" height="24"></svg>' : '<span data-icon="wds-ic-send-filled"><svg width="24" height="24"></svg></span>';
    const decoy = counted ? '<button aria-label="发送反馈" style="position:absolute;left:20px;bottom:20px">反馈</button>' : '';
    document.querySelector('#app').insertAdjacentHTML('beforeend', `<div id="preview" style="position:absolute;inset:0 0 0 300px;background:white"><button aria-label="Close">x</button><span>${esc(f.name)}</span>${decoy}<div role="button" tabindex="0" aria-label="${sendLabel}" style="position:absolute;right:20px;bottom:20px">${sendIcon}</div></div>`);
    document.querySelector('#preview [aria-label="Close"]').onclick = close;
    document.querySelector(`#preview [aria-label="${sendLabel}"]`).onclick = () => {
      if (window.__fault === 'stuck') return;
      close();
      add(c, `[文件] ${f.name} (${body.length})`, { type: /^image\//.test(f.type) ? 'image' : 'document', filename: f.name });
    };
  }
  addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.target === over && e.dataTransfer.files[0];
    over?.remove();
    over = null;
    if (!f || window.__fault === 'nofile' || window.__fault === 'inputFallback') return;
    await openPreview(f);
  });
  // 右上角菜单：归档、转发最后一条（弹窗里选人，再按发送）
  function menu(c) {
    document.querySelector('#menu')?.remove();
    document.body.insertAdjacentHTML('beforeend', '<div id="menu" role="application"><ul><li role="button" tabindex="0">Archive chat</li><li role="button" tabindex="0">Forward last message</li></ul></div>');
    const [arc, fwd] = document.querySelectorAll('#menu li');
    arc.onclick = () => { c.archived = true; modelOf(c).__x_archive = true; document.querySelector('#menu').remove(); redraw(); };
    fwd.onclick = () => {
      document.querySelector('#menu').remove();
      document.body.insertAdjacentHTML('beforeend', `<div id="fwd" role="dialog"><h1>Forward message to</h1>${chats.slice(0, 4).map((x, i) => `<div role="checkbox" aria-checked="false" tabindex="0" data-f="${i}">${esc(x.name)}</div>`).join('')}<div class="go"></div></div>`);
      const d = document.querySelector('#fwd');
      d.onclick = (e) => {
        const b = e.target.closest('[data-f]');
        if (b) { b.setAttribute('aria-checked', String(b.getAttribute('aria-checked') !== 'true')); d.querySelector('.go').innerHTML = d.querySelector('[aria-checked="true"]') ? '<div role="button" tabindex="0"><span data-icon="send"><svg width="24" height="24"></svg></span></div>' : ''; return; }
        if (e.target.closest('.go [role="button"]')) { const body = last(c).body; for (const x of d.querySelectorAll('[aria-checked="true"]')) add(chats[x.dataset.f], body); d.remove(); }
      };
    };
  }
  // 客户发来一条
  window.__receive = (phone, body) => { const c = chats.find((x) => x.phone === phone); const m = { id: `3A${Math.random().toString(16).slice(2, 14).toUpperCase()}`, me: false, t: Math.floor(Date.now() / 1000), body }; c.msgs.push(m); c.t = m.t; c.unread = (c.unread || 0) + 1; remember(c, m); modelOf(c).__x_unreadCount = c.unread; if (c === open) document.querySelector('#main [role="application"]').insertAdjacentHTML('beforeend', bubble(c, m)); redraw(); };
  window.__show = (name) => show(chats.find((c) => c.name === name));
  window.__drafts = () => { const all = new Map(drafts); if (open && box()) all.set(open.jid, text()); return [...all].filter(([, t]) => t.trim()).map(([jid, t]) => `${chats.find((c) => c.jid === jid).name}: ${t}`); };
  window.__draft = (t) => { setText(t); foot(); };

  drawList();
  if (openPhone) {
    if (isNew === 'bad') document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="bad"><div>Phone number shared via url is invalid.</div><button>OK</button></div>');
    else show(chats.find((c) => c.phone === openPhone));
  }
}
/* eslint-enable no-undef */

const CSS = `body{margin:0;font:14px sans-serif;background:#fff;color:#111b21} button,[role=button]{cursor:pointer} #app{display:flex;height:100vh}
#side{width:300px;display:flex;flex-direction:column} #side [data-tab]{height:20px;border:1px solid #ccc} #pane-side{flex:1;overflow:auto;position:relative} #pane-side [role=grid]{position:relative} #pane-side [role=row]{overflow:hidden;cursor:pointer}
#main{flex:1;display:flex;flex-direction:column;min-width:0} header{height:40px;display:flex;justify-content:space-between} .scroll{flex:1;overflow-y:auto} footer{display:flex;min-height:44px} .write{flex:1} .write>div{min-height:24px;outline:0} .write p{margin:0}
.message-in,.message-out{margin:6px 20px;width:fit-content} .message-out{margin-left:auto} #menu{position:fixed;right:10px;top:40px;background:#fff;border:1px solid #ccc} #fwd,#bad{position:fixed;left:30%;top:20%;width:300px;background:#fff;border:1px solid #ccc;padding:10px}`;

// 一页 HTML。openPhone 不在 chats 里：当成没聊过的新号码，10 位以下的算没注册
function page({ chats, openPhone = '', fault = '' }) {
  const now = Math.floor(Date.now() / 1000);
  const known = chats.some((c) => c.phone === openPhone);
  const isNew = openPhone && !known ? (openPhone.length < 11 ? 'bad' : 'new') : '';
  const all = [...chats, ...(isNew === 'new' ? [{ name: `+${openPhone}`, phone: openPhone, msgs: [] }] : [])].map((c, i) => {
    const msgs = c.msgs.map((m, k) => ({ id: `3EB0${c.phone.slice(-6)}${String(k).padStart(4, '0')}`, me: !!m.me, t: Math.floor(now - m.min * 60), body: m.body, ack: m.me ? 3 : undefined }));
    return { ...c, jid: c.jid || `${c.phone}@c.us`, msgs, t: msgs.length ? msgs[msgs.length - 1].t : now - 86400 - i, unread: c.unread || 0, hidden: isNew === 'new' && c.phone === openPhone };
  });
  const memory = { shape: 'fields', chats: all.map((c) => ({ jid: c.jid, name: c.name, title: c.name, t: c.t, unread: c.unread, archive: c.archived, complete: true, msgs: c.msgs })) };
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp</title><style>${CSS}</style></head><body>
<div id="app"><div id="side"><button id="archived" aria-pressed="false">Archived</button><div contenteditable="true" role="textbox" data-tab="3" aria-label="Search input textbox"></div><div id="pane-side"><div role="grid" aria-label="Chat list"></div></div></div></div>
<script>(${installMemory})(${json(memory)});(${run})(${json({ chats: all, openPhone, fault, isNew })});</script></body></html>`;
}

module.exports = { page };
