// 账号页面的右键菜单（src/page-menu.js）。模板用假的 params 测各种情况；真页面用和账号页面一样的 WebContentsView
// （sandbox、contextIsolation、缩放 0.9），页面里放 blob: 图片（WhatsApp 的聊天图就是 blob:），右键后拿真的 params 建模板，
// 点「复制图片」，剪贴板里要有 image/png。右键没图的文字处，菜单为空。
// 用法：xvfb-run -a npx electron --no-sandbox scripts/check-page-menu.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, WebContentsView, clipboard } = require('electron');
const { pageMenuTemplate, editMenuTemplate, editActions } = require('../src/page-menu');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const done = (code, msg) => { require('fs').writeSync(2, `${msg}\n`); app.exit(code); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const flags = { canCut: true, canCopy: true, canPaste: false, canSelectAll: true };
const params = (o) => ({ misspelledWord: '', dictionarySuggestions: [], isEditable: false, mediaType: 'none', hasImageContents: false, selectionText: '', editFlags: flags, x: 10, y: 10, ...o });
const calls = [];
const act = {
  replaceMisspelling: (w) => calls.push(['replace', w]),
  addWord: (w) => calls.push(['add', w]),
  copyImage: () => calls.push(['copyImage']),
  translate: () => calls.push(['translate']),
};
const labels = (items) => items.map((i) => (i.type === 'separator' ? '-' : i.label));

function checkTemplates() {
  const t = (o) => labels(pageMenuTemplate(params(o), act));
  assert.deepStrictEqual(t({ mediaType: 'image', hasImageContents: true }), ['复制图片'], '右键图片只有「复制图片」');
  assert.deepStrictEqual(t({ mediaType: 'image', hasImageContents: true, selectionText: 'Guten Tag' }), ['复制图片', '-', '复制', '翻译'], '图片加选中文字：复制图片、分隔线、复制、翻译');
  assert.deepStrictEqual(t({ mediaType: 'image', hasImageContents: true, selectionText: '  ' }), ['复制图片', '-', '复制'], '选中的只有空白时不出翻译');
  assert.deepStrictEqual(t({ mediaType: 'image', hasImageContents: false }), [], '图片还没加载出来：不弹菜单');
  assert.deepStrictEqual(t({ mediaType: 'video', hasImageContents: false }), [], '视频不出菜单');
  assert.deepStrictEqual(t({}), [], '没选中的文字：不弹菜单');
  assert.deepStrictEqual(t({ selectionText: 'Hola' }), ['复制', '翻译'], '选中文字：复制、翻译');
  assert.deepStrictEqual(t({ isEditable: true }), ['剪切', '复制', '粘贴', '全选'], '输入框：剪切复制粘贴全选');
  assert.deepStrictEqual(t({ isEditable: true, mediaType: 'image', hasImageContents: true }), ['剪切', '复制', '粘贴', '全选'], '输入框里不加复制图片');
  assert.deepStrictEqual(pageMenuTemplate(params({ isEditable: true }), act).map((i) => i.enabled), [true, true, false, true], '输入框各项的可用状态跟 editFlags 走');
  assert.deepStrictEqual(t({ misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help'], isEditable: true }), ['hello', 'help', '把「helo」加入词典', '-', '剪切', '复制', '粘贴', '全选'], '拼写建议在最前面');
  assert.deepStrictEqual(t({ misspelledWord: 'helo' }), ['没有拼写建议', '把「helo」加入词典', '-'], '没有建议时的提示照旧');
  const withSpell = t({ misspelledWord: 'helo', dictionarySuggestions: ['hello'], mediaType: 'image', hasImageContents: true });
  assert.deepStrictEqual(withSpell, ['hello', '把「helo」加入词典', '-', '复制图片'], '拼写建议之后才是复制图片');
  // click 接到对应的动作
  const items = pageMenuTemplate(params({ mediaType: 'image', hasImageContents: true, selectionText: 'Bonjour' }), act);
  items[0].click();
  items[items.length - 1].click();
  assert.deepStrictEqual(calls, [['copyImage'], ['translate']]);

  // 显式目标 wc 动作（editActions）和通用界面编辑菜单（editMenuTemplate）
  const wcCalls = [];
  const fakeWc = {
    isDestroyed: () => false,
    focus: () => wcCalls.push('focus'),
    cut: () => wcCalls.push('cut'),
    copy: () => wcCalls.push('copy'),
    paste: () => wcCalls.push('paste'),
    selectAll: () => wcCalls.push('selectAll'),
  };
  const edit = editActions(fakeWc);
  const edItems = editMenuTemplate(params({ isEditable: true }), edit);
  assert.deepStrictEqual(labels(edItems), ['剪切', '复制', '粘贴', '全选'], '通用编辑菜单输入框四项');
  assert.deepStrictEqual(edItems.map((i) => i.enabled), [true, true, false, true], '通用编辑菜单启禁跟 editFlags 走');
  assert(edItems.every((i) => typeof i.click === 'function' && !i.role), '显式绑定目标 wc，不走易漂移的 role');
  edItems[1].click();
  edItems[2].click();
  assert.deepStrictEqual(wcCalls, ['focus', 'copy', 'focus', 'paste'], '右键复制/粘贴先 focus 目标 wc 再执行');
  const roItems = editMenuTemplate(params({ selectionText: 'Hello' }), edit);
  assert.deepStrictEqual(labels(roItems), ['复制'], '通用界面选中只读文字有「复制」');
  assert.deepStrictEqual(editMenuTemplate(params({}), edit), [], '通用界面无选区不弹菜单');
  // 网页号传了 editActions 时，复制/粘贴也显式绑定目标 wc
  const pageEdit = pageMenuTemplate(params({ isEditable: true }), { ...act, ...edit });
  assert(pageEdit.every((i) => typeof i.click === 'function' && !i.role), '网页号输入框右键菜单显式绑定目标 wc');
  // 源码确认 shellView / sel-translate / mcp 设置窗都挂了通用编辑菜单
  const root = path.join(__dirname, '..');
  assert(/setupEditMenu\(shellView\.webContents/.test(fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8')), 'main.js 给 shellView 挂载了右键编辑菜单');
  assert(/editMenuTemplate\(p,\s*edit\)/.test(fs.readFileSync(path.join(root, 'src', 'sel-translate.js'), 'utf8')), 'sel-translate.js 给浮窗挂载了右键编辑菜单');
  assert(/editMenuTemplate\(p,\s*edit\)/.test(fs.readFileSync(path.join(root, 'src', 'mcp', 'index.js'), 'utf8')), 'mcp/index.js 给设置窗挂载了右键编辑菜单');
}

const PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0;font:16px sans-serif">
<p id="t" style="margin:0;padding:20px;width:300px">Hello, is the wig still available?</p>
<div id="blank" style="height:24px;width:200px"></div>
<textarea id="ta" style="display:block;margin:20px;width:240px;height:40px"></textarea>
<img id="im" style="display:block;margin:20px;width:120px;height:80px">
<script>
const c = document.createElement('canvas'); c.width = 120; c.height = 80;
const g = c.getContext('2d'); g.fillStyle = '#3b82f6'; g.fillRect(0, 0, 120, 80); g.fillStyle = '#fff'; g.fillRect(20, 20, 40, 40);
c.toBlob((b) => { const im = document.getElementById('im'); im.onload = () => { document.title = 'ready'; }; im.src = URL.createObjectURL(b); });
</script>`;

async function checkRealPage() {
  const win = new BrowserWindow({ show: true, width: 700, height: 500 });
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 700, height: 500 });
  const wc = view.webContents;
  wc.setZoomFactor(0.9);
  win.focus();
  wc.focus();
  await wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
  for (let i = 0; i < 40 && wc.getTitle() !== 'ready'; i += 1) await wait(100);
  assert.strictEqual(wc.getTitle(), 'ready', '页面里的 blob: 图片没加载出来');
  const rectOf = (id) => wc.executeJavaScript(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const rightClick = async (id) => {
    const pt = await rectOf(id);
    const x = Math.round(pt.x * 0.9);
    const y = Math.round(pt.y * 0.9);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`右键 #${id} 没触发 context-menu`)), 5000);
      wc.once('context-menu', (_e, p) => { clearTimeout(timer); resolve(p); });
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'right', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 });
    });
  };

  // 右键图片：真 params 里是 image，模板只有「复制图片」，点了剪贴板里有 image/png
  clipboard.clear();
  const pImg = await rightClick('im');
  assert.strictEqual(pImg.mediaType, 'image', `右键图片的 mediaType 不是 image：${pImg.mediaType}`);
  assert.strictEqual(pImg.hasImageContents, true);
  const items = pageMenuTemplate(pImg, { ...act, copyImage: () => wc.copyImageAt(pImg.x, pImg.y) });
  assert.deepStrictEqual(labels(items), ['复制图片']);
  items[0].click();
  let types = [];
  for (let i = 0; i < 20 && !types.includes('image/png'); i += 1) {
    await wait(100);
    types = (await clipboard.read()).flatMap((it) => it.types || []);
  }
  assert(types.includes('image/png'), `剪贴板里没有图片：${JSON.stringify(types)}`);

  // 右键没选中的区域：菜单为空（macOS 右键文字正中会自动选词，所以额外验证空白区）
  const pBlank = await rightClick('blank');
  assert.strictEqual(pBlank.mediaType, 'none');
  assert.deepStrictEqual(pageMenuTemplate(pBlank, act), [], '右键空白区域不弹菜单');
  if (process.platform !== 'darwin') {
    const pTxt = await rightClick('t');
    assert.strictEqual(pTxt.mediaType, 'none');
    assert.deepStrictEqual(pageMenuTemplate(pTxt, act), [], '右键没选中的文字不弹菜单');
  }

  // 非网页壳层场景（editMenuTemplate + editActions）：选中只读文字右键复制、输入框右键粘贴，显式目标 wc 真实生效
  await wc.executeJavaScript("(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('t')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 1; })()");
  const pSel = await rightClick('t');
  const ro = editMenuTemplate(pSel, editActions(wc));
  assert.deepStrictEqual(labels(ro), ['复制'], '真页面选中只读文字：通用右键菜单有「复制」');
  await clipboard.writeText('(空)');
  ro[0].click();
  await wait(250);
  assert.strictEqual(await clipboard.readText(), 'Hello, is the wig still available?', '通用右键菜单点击「复制」真实写入剪贴板');
  await wc.executeJavaScript("document.getElementById('ta').focus(); 1");
  const pTa = await rightClick('ta');
  const taMenu = editMenuTemplate(pTa, editActions(wc));
  assert.deepStrictEqual(labels(taMenu), ['剪切', '复制', '粘贴', '全选'], '真页面输入框：通用右键菜单四项齐全');
  taMenu[2].click();
  await wait(250);
  assert.strictEqual(await wc.executeJavaScript("document.getElementById('ta').value"), 'Hello, is the wig still available?', '通用右键菜单点击「粘贴」真实粘进输入框');
  win.destroy();
}

app.whenReady().then(async () => {
  setTimeout(() => done(1, 'check-page-menu FAILED: 30 秒内没跑完'), 30000).unref();
  checkTemplates();
  await checkRealPage();
  done(0, 'check-page-menu: ok');
}).catch((e) => done(1, `check-page-menu FAILED: ${e.stack || e.message}`));
