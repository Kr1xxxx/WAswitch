// 临时探测（不合并）：在真实 Windows 上看界面字体栈下中文和英文在各字重的实际渲染。
// 用法：npx electron scripts/probe-win-fonts.js <输出目录>（Linux 本地调试加 --no-sandbox）
// 产出：<输出目录>/probe-result.json、<输出目录>/weights-1x.png，标准输出打印一张表。
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const WEIGHTS = [400, 450, 500, 550, 600, 650, 700];
const CN_TEXT = '客户资料 翻译 工作台 待回复 新建订单 设置';
// 同一段字去掉空格：空格落在 Inter 上，各字重宽度不同会挪动后面的汉字，
// 只看汉字字形是否一样要用这一列的哈希。
const CN_NOSPACE = CN_TEXT.replace(/ /g, '');
const LATIN_TEXT = 'Translate Workbench 0123';
const FONT_SIZE = 14; // --fs-m，正文、按钮
const HARD_TIMEOUT_MS = 90000;

const ROOT = path.join(__dirname, '..');
const scriptIdx = process.argv.findIndex((a) => /probe-win-fonts\.js$/.test(a));
const outArg = process.argv.slice(scriptIdx + 1).find((a) => !a.startsWith('--'));
const OUT = path.resolve(outArg || path.join(os.tmpdir(), 'probe-win-fonts-out'));
fs.mkdirSync(OUT, { recursive: true });

function fail(msg) {
  console.error('[probe] FAIL: ' + msg);
  try { fs.writeFileSync(path.join(OUT, 'probe-error.txt'), String(msg) + '\n'); } catch (_) {}
  // 还没 ready 时 app.exit 的退出码不可靠，直接退进程
  if (app.isReady()) app.exit(1); else process.exit(1);
}

const hardTimer = setTimeout(() => fail('hard timeout ' + HARD_TIMEOUT_MS + 'ms'), HARD_TIMEOUT_MS);
process.on('uncaughtException', (e) => fail(e && e.stack || e));
process.on('unhandledRejection', (e) => fail(e && e.stack || e));

app.disableHardwareAcceleration();
// 截图按 1 倍像素算，不受机器缩放设置影响
app.commandLine.appendSwitch('force-device-scale-factor', '1');

function pageHtml() {
  const css = pathToFileURL(path.join(ROOT, 'src', 'fonts', 'fonts.css')).href;
  const rows = WEIGHTS.map((w) => `
    <div class="row">
      <span class="label">${w}</span>
      <span class="s" id="cn-${w}" style="font-weight:${w}">${CN_TEXT}</span>
      <span class="s" id="cs-${w}" style="font-weight:${w}">${CN_NOSPACE}</span>
      <span class="s" id="lt-${w}" style="font-weight:${w}">${LATIN_TEXT}</span>
    </div>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="${css}">
<style>
  html, body { margin: 0; background: white; color: black; }
  body { font-family: var(--font-ui); font-size: ${FONT_SIZE}px; padding: 16px; }
  /* 固定整数列宽：每个样本都从整像素位置开始，前一列变宽不会挪动后一列（否则亚像素位置不同，哈希也不同） */
  .row { display: grid; grid-template-columns: 48px 360px 320px 260px; align-items: center; height: 40px; }
  .label { font-family: monospace; font-weight: 400; }
  .s { justify-self: start; display: inline-block; padding: 4px; white-space: nowrap; line-height: 24px; }
</style></head>
<body>${rows}</body></html>`;
}

function inkAndHash(img) {
  const size = img.getSize();
  const bmp = img.toBitmap(); // BGRA
  let ink = 0;
  for (let i = 0; i + 3 < bmp.length; i += 4) {
    const lum = 0.114 * bmp[i] + 0.587 * bmp[i + 1] + 0.299 * bmp[i + 2];
    if (lum < 128) ink++;
  }
  const hash = crypto.createHash('sha256').update(bmp).digest('hex').slice(0, 16);
  return { ink, hash, w: size.width, h: size.height };
}

async function run() {
  const win = new BrowserWindow({
    width: 1200, height: 900, show: true, backgroundColor: '#ffffff',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const htmlPath = path.join(OUT, 'probe-page.html');
  fs.writeFileSync(htmlPath, pageHtml());
  await win.loadFile(htmlPath);
  const wc = win.webContents;

  // 字体加载完（缺字体也不会卡：最多等 10 秒），再等两帧确保画上屏
  const fontInfo = await wc.executeJavaScript(`(async () => {
    await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 10000))]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const faces = [];
    document.fonts.forEach((f) => faces.push({ family: f.family, weight: f.weight, status: f.status }));
    return {
      faces,
      fontUi: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
      dpr: devicePixelRatio,
    };
  })()`);
  await new Promise((r) => setTimeout(r, 300));

  const dbg = wc.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('DOM.enable');
  await dbg.sendCommand('CSS.enable');
  const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });

  async function platformFonts(id) {
    const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#' + id });
    if (!nodeId) return [];
    const { fonts } = await dbg.sendCommand('CSS.getPlatformFontsForNode', { nodeId });
    return fonts.map((f) => ({ family: f.familyName, ps: f.postScriptName, custom: f.isCustomFont, glyphs: f.glyphCount }));
  }

  const rects = await wc.executeJavaScript(`(() => {
    const out = {};
    document.querySelectorAll('.s').forEach((el) => {
      const r = el.getBoundingClientRect();
      out[el.id] = { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.right) - Math.floor(r.left), height: Math.ceil(r.bottom) - Math.floor(r.top), textWidth: r.width };
    });
    return out;
  })()`);

  const results = [];
  for (const w of WEIGHTS) {
    const row = { weight: w };
    for (const [key, id] of [['cn', 'cn-' + w], ['cnNoSpace', 'cs-' + w], ['latin', 'lt-' + w]]) {
      const r = rects[id];
      const img = await wc.capturePage({ x: r.x, y: r.y, width: r.width, height: r.height });
      const m = inkAndHash(img);
      row[key] = { fonts: await platformFonts(id), ink: m.ink, hash: m.hash, width: +r.textWidth.toFixed(2), bitmap: m.w + 'x' + m.h };
    }
    results.push(row);
  }
  dbg.detach();

  const by = Object.fromEntries(results.map((r) => [r.weight, r]));
  for (const r of results) {
    for (const key of ['cn', 'cnNoSpace', 'latin']) {
      r[key].sameAs400 = r[key].hash === by[400][key].hash;
      r[key].sameAs700 = r[key].hash === by[700][key].hash;
    }
  }

  const full = await wc.capturePage();
  fs.writeFileSync(path.join(OUT, 'weights-1x.png'), full.toPNG());

  const result = {
    platform: process.platform, osRelease: os.release(), arch: process.arch,
    electron: process.versions.electron, chrome: process.versions.chrome,
    fontSizePx: FONT_SIZE, cnText: CN_TEXT, cnNoSpaceText: CN_NOSPACE, latinText: LATIN_TEXT,
    fontUi: fontInfo.fontUi, devicePixelRatio: fontInfo.dpr, fontFaces: fontInfo.faces,
    weights: results,
  };
  fs.writeFileSync(path.join(OUT, 'probe-result.json'), JSON.stringify(result, null, 2) + '\n');

  const fam = (fonts) => fonts.map((f) => f.family + (f.ps ? ' (' + f.ps + ')' : '') + ' x' + f.glyphs).join(' + ') || '-';
  const yn = (b) => (b ? 'yes' : 'no');
  const table = [['wt', 'CN ink', 'CN w', 'CN =400', 'CN =700', 'CNns ink', 'CNns hash', 'CNns =400', 'CNns =700',
    'Lt ink', 'Lt w', 'Lt hash', 'Lt =400', 'Lt =700']];
  for (const r of results) {
    table.push([r.weight, r.cn.ink, r.cn.width, yn(r.cn.sameAs400), yn(r.cn.sameAs700),
      r.cnNoSpace.ink, r.cnNoSpace.hash, yn(r.cnNoSpace.sameAs400), yn(r.cnNoSpace.sameAs700),
      r.latin.ink, r.latin.width, r.latin.hash, yn(r.latin.sameAs400), yn(r.latin.sameAs700)]);
  }
  const widths = table[0].map((_, i) => Math.max(...table.map((row) => String(row[i]).length)));
  console.log(`[probe] ${result.platform} ${result.osRelease} electron ${result.electron} chrome ${result.chrome} dpr ${result.devicePixelRatio}`);
  console.log('[probe] --font-ui: ' + result.fontUi);
  console.log('[probe] font faces: ' + JSON.stringify(result.fontFaces));
  for (const row of table) console.log(row.map((c, i) => String(c).padEnd(widths[i])).join('  '));
  console.log('[probe] platform fonts per weight (CN | CN no space | Latin):');
  for (const r of results) console.log(`  ${r.weight}: ${fam(r.cn.fonts)} | ${fam(r.cnNoSpace.fonts)} | ${fam(r.latin.fonts)}`);
  console.log('[probe] wrote ' + OUT);
  clearTimeout(hardTimer);
  app.exit(0);
}

app.whenReady().then(run).catch((e) => fail(e && e.stack || e));
