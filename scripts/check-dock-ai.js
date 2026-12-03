// 工作台「AI 回复」自检（src/shell/dock.js 的 dockAi）：真的 shell 页面 + 假的主进程（fixtures/dock-fake-preload.js）。
// 1) 来财没说支持（aiReply 不是 true）：没有按钮；2) 点了：带上要点、语言、对话发请求，写的时候转圈可取消，框只读；
// 3) 写好：客户语言的放译文框，中文放回复框，存草稿；原来是空的不给撤销，原来写着东西的给撤销，撤销换回原来的；
// 4) 再点一次是换一版，要点用回上次的；5) 写的时候换了对话：结果丢掉；6) 报错显示红字；7) 还有【】空位不放进输入框；
// 8) 900×600 和工作台 350px 下按钮不折行、不被挤出。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-dock-ai.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const helpers = () => {
  window.__base = (over) => ({ seq: 0, accountId: 'a1', readable: 'ok', title: 'Emma Wilson', chatKey: 'aaaaaaaaaaaaaaaa', draft: null, inline: true,
    items: [], paused: '', auto: true, dailyCap: 500, hasProvider: true, primaryId: 'cloud', fallbackId: '',
    providers: [{ id: 'cloud', name: '来财', model: 'DeepSeek' }], modes: { out: [{ id: 'o', name: '标准' }], in: [{ id: 'i', name: '收到' }] }, inModeId: 'i',
    langs: ['英语', '德语'], target: '英语', targetSrc: 'default', autoTarget: '英语', canRemember: true, aiReply: true, ...over });
  window.__n = 0;
  window.__push = (over) => { window.__n += 1; const d = window.__base({ seq: window.__n, ...over }); window.__dock = d; window.__cbs.dock(JSON.parse(JSON.stringify(d))); };
  window.__wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__type = (sel, str) => { const el = document.querySelector(sel); el.focus(); for (const c of str) { el.value += c; el.dispatchEvent(new Event('input', { bubbles: true })); } };
  window.__box = () => ({ text: document.querySelector('.dk-in').value, out: document.querySelector('.dk-out').value });
  window.__ai = () => document.querySelector('.dk-compose .dk-ai');
  window.__msg = () => { const m = document.querySelector('.dk-msg'); return m ? { text: m.firstChild ? m.firstChild.textContent : '', bad: m.classList.contains('bad') } : null; };
};

const run = async () => {
  const out = {};
  window.__cbs.state({ accounts: [{ id: 'a1', name: 'Shop', color: '#3b82f6' }], groups: [], activeId: 'a1', page: 'account', panelOpen: true, panelTab: 'translate', platform: 'linux', collapsed: false });
  // 1) 来财没说支持：没有按钮
  window.__push({ aiReply: false });
  await window.__wait(300);
  out.hidden = !window.__ai() && !!document.querySelector('.dk-compose');
  window.__push({});
  await window.__wait(100);
  const b = window.__ai();
  out.shown = b ? b.textContent : null;
  // 2) 回复框写了要点再点
  window.__type('.dk-in', '报价 5 美金，起订 100');
  window.__ai().click();
  await window.__wait(50);
  out.call1 = window.__replyCalls && window.__replyCalls[0];
  const busy = window.__ai();
  out.busy = { text: busy.textContent, spin: !!busy.querySelector('.mb-spin'), ro: document.querySelector('.dk-in').readOnly && document.querySelector('.dk-out').readOnly,
    insertOff: document.querySelector('.dk-insert').disabled, trOff: [...document.querySelectorAll('.dk-outhead .dk-btn')].every((x) => x.disabled), noTrCancel: !document.querySelector('.dk-cancel') };
  // 取消
  busy.click();
  await window.__wait(50);
  out.cancelled = { n: window.__replyCancels || 0, ai: window.__ai().textContent, box: window.__box(), msg: window.__msg() };
  // 3) 写好：填两个框，原来写着要点 → 给撤销
  window.__replyUndos = [];
  window.__trReply = async () => ({ reply: 'Hi Emma, 5 USD per tray, MOQ 100.', zh: '你好 Emma，每盒 5 美金，起订 100。' });
  const drafts0 = (window.__drafts || []).length;
  window.__ai().click();
  await window.__wait(450);
  out.filled = window.__box();
  out.draft = (window.__drafts || []).slice(drafts0).pop();
  out.undo1 = window.__replyUndos.slice();
  // 4) 再点：换一版，要点用回上次的
  window.__trReply = async () => ({ reply: 'Hello Emma! Each tray is 5 USD (min. 100).', zh: '你好 Emma！每盒 5 美金（最少 100）。' });
  window.__ai().click();
  await window.__wait(100);
  out.call3 = window.__replyCalls[2];
  out.filled2 = window.__box();
  out.undo2 = window.__replyUndos.slice(1);
  // 撤销：换回上一版
  window.__cbs.replyUndo(window.__replyUndos[1]);
  await window.__wait(50);
  out.undone = window.__box();
  // 别的对话的撤销不动
  window.__cbs.replyUndo({ ...window.__replyUndos[1], chatKey: 'bbbbbbbbbbbbbbbb', prev: { text: 'X', out: 'Y' } });
  await window.__wait(50);
  out.undoOther = window.__box();
  // 5) 写的时候换了对话：结果丢掉
  let release;
  window.__trReply = () => new Promise((r) => { release = r; });
  window.__ai().click();
  await window.__wait(50);
  window.__push({ title: 'Lukas Becker', chatKey: 'bbbbbbbbbbbbbbbb' });
  await window.__wait(50);
  release({ reply: 'LATE', zh: '晚到的' });
  await window.__wait(100);
  out.late = window.__box();
  out.lateDrafts = (window.__drafts || []).filter((x) => x.chat === 'bbbbbbbbbbbbbbbb' && x.d && /LATE|晚到/.test(`${x.d.text}${x.d.out}`));
  // 原来是空的：不给撤销；客户写德语
  window.__push({ title: 'Lukas Becker', chatKey: 'bbbbbbbbbbbbbbbb', target: '德语', autoTarget: '德语' });
  window.__replyUndos = [];
  window.__trReply = async () => ({ reply: 'Hallo Lukas, der Preis ist 【价格】 pro Tray.', zh: '你好 Lukas，价格是每盒【价格】。' });
  window.__ai().click();
  await window.__wait(100);
  out.call5 = window.__replyCalls[window.__replyCalls.length - 1];
  out.de = window.__box();
  out.undoEmpty = window.__replyUndos.length;
  // 7) 还有空位：不放进输入框
  window.__inserted = [];
  document.querySelector('.dk-insert').click();
  await window.__wait(100);
  out.gap = { inserted: window.__inserted.length, msg: window.__msg() };
  // 6) 报错
  window.__trReply = async () => ({ error: '这个月的额度用完了', kind: 'quota' });
  window.__ai().click();
  await window.__wait(100);
  out.err = { msg: window.__msg(), box: window.__box() };
  return out;
};

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: true, width: 900, height: 600, useContentSize: true, webPreferences: { preload: path.join(__dirname, 'fixtures', 'dock-fake-preload.js'), contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  const errs = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (e.level === 'error' || /Error/.test(m)) errs.push(m); });
  await w.loadFile(path.join(__dirname, '..', 'src', 'shell', 'index.html'));
  await w.webContents.executeJavaScript(`(${helpers})()`);
  const r = await w.webContents.executeJavaScript(`(${run})()`);
  assert(r.hidden, '来财没说支持：没有「AI 回复」按钮');
  assert.strictEqual(r.shown, 'AI 回复');
  assert.deepStrictEqual(r.call1, { accountId: 'a1', chatKey: 'aaaaaaaaaaaaaaaa', gist: '报价 5 美金，起订 100', target: '英语' }, JSON.stringify(r.call1));
  assert.deepStrictEqual(r.busy, { text: '写回复中… 取消', spin: true, ro: true, insertOff: true, trOff: true, noTrCancel: true }, JSON.stringify(r.busy));
  assert.strictEqual(r.cancelled.n, 1);
  assert.strictEqual(r.cancelled.ai, 'AI 回复', '取消后按钮回来');
  assert.deepStrictEqual(r.cancelled.box, { text: '报价 5 美金，起订 100', out: '' }, '取消不动框');
  assert.strictEqual(r.cancelled.msg, null, '取消不报错');
  assert.deepStrictEqual(r.filled, { text: '你好 Emma，每盒 5 美金，起订 100。', out: 'Hi Emma, 5 USD per tray, MOQ 100.' });
  assert(r.draft && r.draft.d.out === 'Hi Emma, 5 USD per tray, MOQ 100.' && !r.draft.d.edited, `写好的存草稿 ${JSON.stringify(r.draft)}`);
  assert.strictEqual(r.undo1.length, 1, '原来写着要点：给撤销');
  assert.deepStrictEqual([r.undo1[0].chatKey, r.undo1[0].prev.text, r.undo1[0].prev.out], ['aaaaaaaaaaaaaaaa', '报价 5 美金，起订 100', '']);
  assert.strictEqual(r.call3.gist, '报价 5 美金，起订 100', '换一版：要点用回上次的，不拿 AI 写的中文当要点');
  assert.deepStrictEqual(r.filled2, { text: '你好 Emma！每盒 5 美金（最少 100）。', out: 'Hello Emma! Each tray is 5 USD (min. 100).' });
  assert.strictEqual(r.undo2.length, 1);
  assert.deepStrictEqual(r.undone, r.filled, '撤销换回上一版');
  assert.deepStrictEqual(r.undoOther, r.filled, '别的对话的撤销不动这里');
  assert.deepStrictEqual(r.late, { text: '', out: '' }, `写的时候换了对话：不填进新对话 ${JSON.stringify(r.late)}`);
  assert.deepStrictEqual(r.lateDrafts, [], '也不存进新对话的草稿');
  assert.deepStrictEqual([r.call5.gist, r.call5.target, r.call5.chatKey], ['', '德语', 'bbbbbbbbbbbbbbbb'], JSON.stringify(r.call5));
  assert.deepStrictEqual(r.de, { text: '你好 Lukas，价格是每盒【价格】。', out: 'Hallo Lukas, der Preis ist 【价格】 pro Tray.' });
  assert.strictEqual(r.undoEmpty, 0, '原来是空的不给撤销');
  assert.deepStrictEqual(r.gap, { inserted: 0, msg: { text: '还有空位没填：【价格】', bad: true } }, JSON.stringify(r.gap));
  assert.deepStrictEqual(r.err.msg, { text: '这个月的额度用完了', bad: true });
  assert.deepStrictEqual(r.err.box, r.de, '报错不动框');
  // 900×600、工作台 350px：按钮一行，不被挤出工作台
  const lay = await w.webContents.executeJavaScript(`(() => {
    const b = document.querySelector('.dk-compose .dk-ai'); const head = b.parentElement; const panel = document.querySelector('#panel');
    const r = b.getBoundingClientRect(); const p = panel.getBoundingClientRect(); const l = head.querySelector('.dk-label').getBoundingClientRect();
    return { pw: Math.round(p.width), bh: r.height, sw: b.scrollWidth, cw: b.clientWidth, inside: r.right <= p.right + 0.5, sameRow: Math.abs((r.top + r.bottom) / 2 - (l.top + l.bottom) / 2) < 2 };
  })()`);
  assert.strictEqual(lay.pw, 350, JSON.stringify(lay));
  assert(lay.bh < 30 && lay.sw <= lay.cw && lay.inside && lay.sameRow, `按钮折行或被挤出 ${JSON.stringify(lay)}`);
  if (process.env.SHOT_DIR) fs.writeFileSync(path.join(process.env.SHOT_DIR, 'dock-ai.png'), (await w.webContents.capturePage()).toPNG());
  assert.deepStrictEqual(errs, [], '页面没有报错');
  process.stderr.write('AI 回复自检通过\n');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
