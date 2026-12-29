const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
let failed = {}; // AI 软件 id -> 上次没连上的原因

function row(name, desc, cls, label, onclick) {
  const r = el('div', 'row');
  const txt = el('span', 'txt');
  txt.append(el('span', 'name', name), el('span', `desc ${cls}`, desc));
  const btn = el('button', '', label);
  btn.onclick = async () => { btn.disabled = true; try { await onclick(); } finally { btn.disabled = false; } };
  r.append(txt, btn);
  return r;
}

function render(s) {
  $('enabled').checked = s.enabled;
  const st = $('state');
  st.className = `desc ${s.error ? 'bad' : ''}`;
  st.textContent = s.error ? `没能开启：${s.error}` : '';

  // 点「连接」：问一次允许，写进它的配置，AI 接口没开的话一起开
  $('targets').replaceChildren(...s.targets.map((t) => {
    if (t.on) {
      return row(t.name, t.used ? '已连接' : `已连接，重新打开 ${t.name} 后就能用`, 'ok', '断开', async () => {
        const r = await window.mcp.disconnect(t.id);
        failed = r.ok ? {} : { [t.id]: r.message };
        render(r.view);
      });
    }
    return row(t.name, failed[t.id] || '', 'bad', '连接', async () => {
      const r = await window.mcp.connect(t.id);
      failed = r.ok ? {} : { [t.id]: r.message };
      render(r.view);
    });
  }));

  // 自己配的 AI 软件：允许过的能收回，拒绝过的能改成允许
  $('others').replaceChildren(...s.others.map((c) => row(c.name, c.allowed ? '已允许' : '没有允许', c.allowed ? 'ok' : '', c.allowed ? '收回' : '允许',
    async () => render(await (c.allowed ? window.mcp.revoke(c.id) : window.mcp.allow(c.id))))));
  renderAiLog(s.aiLog || []);
}

// AI 操作记录：每条写清改了谁、改了什么（之前 → 之后），后面一个“撤销”按钮
const when = (t) => new Date(t).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const short = (v, n = 40) => { const t = String(v).replace(/\s+/g, ' '); return t.length > n ? `${t.slice(0, n)}…` : t; };
function showValue(field, v) {
  if (field === 'tags') return v && v.length ? v.join('、') : '无';
  if (field === 'followUpAt') return v ? when(v) : '无';
  return v ? `「${short(v)}」` : '空';
}
function renderAiLog(list) {
  const ul = $('aiLog');
  ul.innerHTML = '';
  for (const e of list) {
    const li = document.createElement('li');
    const what = document.createElement('div');
    what.className = 'what';
    const head = document.createElement('div');
    head.textContent = e.text ? e.text : e.op === 'create'
      ? `新建客户「${e.customer}」${e.account ? `（${e.account}）` : ''}`
      : `改了「${e.customer}」${e.account ? `（${e.account}）` : ''}`;
    what.appendChild(head);
    const body = document.createElement('div');
    body.className = 'meta';
    body.textContent = (e.changes || []).map((c) => (e.op === 'create'
      ? `${c.label}：${showValue(c.field, c.after)}`
      : `${c.label}：${showValue(c.field, c.before)} → ${showValue(c.field, c.after)}`)).join('；');
    if (e.changes) what.appendChild(body);
    const meta = document.createElement('div');
    meta.className = 'meta';
    // 几段用间距隔开，不用中点
    for (const t of [when(e.at), e.client, e.undone && e.undoNote !== '已撤销' ? e.undoNote : '']) {
      if (!t) continue;
      const seg = document.createElement('span');
      seg.className = 'seg';
      seg.textContent = t;
      meta.appendChild(seg);
    }
    what.appendChild(meta);
    li.appendChild(what);
    if (e.text) {
      // 读聊天、放草稿、改账号名：没有可撤销的
    } else if (e.undone) {
      const done = document.createElement('span');
      done.className = 'done';
      done.textContent = '已撤销';
      li.appendChild(done);
    } else {
      const btn = document.createElement('button');
      btn.textContent = '撤销';
      btn.onclick = async () => {
        btn.disabled = true;
        const r = await window.mcp.undo(e.id);
        const msg = $('undoMsg');
        msg.textContent = r.message;
        msg.className = `hint ${r.ok ? 'ok' : 'bad'}`;
        render(r.view);
      };
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  $('aiLogBox').hidden = !list.length;
}

$('enabled').onchange = async (e) => {
  const box = e.target;
  box.disabled = true;
  try { render(await window.mcp.setEnabled(box.checked)); } finally { box.disabled = false; }
};
// 复制成功：按钮原地换成绿色小对勾（同位置同大小），约 1.5 秒后变回，和主窗口一致。对勾用全软件那套图标（icons.js）
for (const b of document.querySelectorAll('[data-copy]')) {
  const label = b.textContent;
  b.onclick = async () => {
    let ok = false;
    try { ok = (await window.mcp.copy(b.dataset.copy)) !== false; } catch { /* 没复制成 */ }
    if (!ok) return; // 没复制成：不打对勾，原来的文字留着，可以再点
    clearTimeout(b._t);
    if (!b.classList.contains('copy-ok')) b.style.minWidth = `${b.offsetWidth}px`;  // 高度由 CSS 固定
    b.replaceChildren(Icons.svg('check', 14));
    b.title = '已复制';
    b.classList.add('copy-ok');
    b._t = setTimeout(() => { b.textContent = label; b.title = ''; b.style.minWidth = ''; b.classList.remove('copy-ok'); }, 1500);
  };
}
window.mcp.onUpdate(render);
window.mcp.status().then(render);
