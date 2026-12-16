// 自检：常用资料（src/shelf.js）的纯逻辑，用 node 直接跑，只在临时文件夹里建文件。
//   列文件：只列第一层的普通文件；跳过软链接、隐藏文件、~$ 临时文件、desktop.ini、Thumbs.db、可执行文件；按名字排；最多 200 个
//   resolve：..、/ 和 \、Windows 上的冒号（数据流；Mac、Linux 上照常认）、软链文件、软链文件夹、悬空链接、超长名字、NUL、可执行文件都拿不到路径；真名（8.3 短名展开后）也要过一遍
//   图标：拿不到、拿到空图标、拿图标出错都用兜底图标，永远不给空图标；改了文件以后重新取
//   拖动：没锁、在账号页、资料条开着、主壳发来的，少一个都不拖
// 运行：node scripts/check-shelf.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const shelf = require('../src/shelf');

let failures = 0;
const check = (ok, text) => { console.log(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const img = (name, empty = false) => ({ name, isEmpty: () => empty });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-check-'));
const canLink = (() => {
  try { fs.symlinkSync(__filename, path.join(root, 'probe-link')); fs.unlinkSync(path.join(root, 'probe-link')); return true; } catch { return false; }
})();

async function main() {
  check(shelf.folderPath('/home/demo/Documents') === path.join('/home/demo/Documents', 'WAswitch 资料'), 'folderPath 是 文档/WAswitch 资料');

  const dir = path.join(root, 'WAswitch 资料');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(dir);
  fs.mkdirSync(outside);
  const put = (name, body = 'x') => fs.writeFileSync(path.join(dir, name), body);
  put('Price list 2026.pdf', '%PDF-1.4 price list');
  put('Lash catalogue EN.pdf', '%PDF-1.4 catalogue');
  put('photo 10.jpg');
  put('photo 9.jpg');
  put('Zeta brochure.png');
  put('alpha terms.docx');
  put('.hidden.pdf');
  put('~$Price list 2026.xlsx');
  put('desktop.ini');
  put('Thumbs.db');
  put('DESKTOP.INI');
  put('setup.exe');
  put('run.BAT');
  put('link.lnk');
  put('tool.js');
  fs.mkdirSync(path.join(dir, 'Old prices'));
  fs.writeFileSync(path.join(dir, 'Old prices', 'Price list 2025.pdf'), 'old');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  fs.mkdirSync(path.join(outside, 'sub'));
  fs.writeFileSync(path.join(outside, 'sub', 'inner.pdf'), 'inner');
  if (canLink) {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'Linked offer.pdf'));
    fs.symlinkSync(path.join(outside, 'sub'), path.join(dir, 'Linked folder'));
    fs.symlinkSync(path.join(outside, 'gone.pdf'), path.join(dir, 'Dangling.pdf'));
  }

  // ---------- 列文件 ----------
  const names = (await shelf.list(dir)).map((f) => f.name);
  check(JSON.stringify(names) === JSON.stringify(['alpha terms.docx', 'Lash catalogue EN.pdf', 'photo 9.jpg', 'photo 10.jpg', 'Price list 2026.pdf', 'Zeta brochure.png']),
    `只列普通文件，按名字排（不分大小写、数字按大小）：${JSON.stringify(names)}`);
  const listed = await shelf.list(dir);
  check(listed.every((f) => typeof f.mtimeMs === 'number' && Object.keys(f).sort().join() === 'mtimeMs,name'), '每项只有 name 和 mtimeMs');
  if (!canLink) console.log('跳过：这台机器建不了软链接，软链相关的几项没测');
  let missingErr = null;
  try { await shelf.list(path.join(root, 'nope')); } catch (e) { missingErr = e; }
  check(missingErr && missingErr.code === 'ENOENT', '文件夹不存在时 list 抛 ENOENT');

  // ---------- resolve ----------
  const real = (p) => fs.realpathSync.native(p);
  check(shelf.resolve(dir, 'Price list 2026.pdf') === real(path.join(dir, 'Price list 2026.pdf')), 'resolve 正常文件给出真实绝对路径');
  const bad = [
    ['..', '..'],
    ['.', '.'],
    ['', '空名字'],
    ['../outside/secret.txt', '../ 逃出去'],
    ['..\\outside\\secret.txt', '..\\ 逃出去'],
    ['Old prices/Price list 2025.pdf', '/ 进子文件夹'],
    ['Old prices\\Price list 2025.pdf', '\\ 进子文件夹'],
    [path.join(dir, 'Price list 2026.pdf'), '绝对路径'],
    ['Old prices', '子文件夹本身'],
    ['Price list 2026.pdf\0.txt', 'NUL'],
    ['a'.repeat(256), '超过 255 个字'],
    ['setup.exe', '可执行文件 .exe'],
    ['run.BAT', '大写的 .BAT'],
    ['link.lnk', '快捷方式 .lnk'],
    ['tool.js', '脚本 .js'],
    ['setup.exe.', '结尾带点的 .exe'],
    ['.hidden.pdf', '隐藏文件'],
    ['~$Price list 2026.xlsx', 'Office 临时文件'],
    ['desktop.ini', 'desktop.ini'],
    ['Thumbs.db', 'Thumbs.db'],
    ['Not there.pdf', '不存在的文件'],
    [null, 'null'],
    [42, '数字'],
    [{ name: 'Price list 2026.pdf' }, '对象'],
  ];
  if (canLink) bad.push(['Linked offer.pdf', '指向外面的软链文件'], ['Linked folder', '软链文件夹'], ['Dangling.pdf', '悬空链接']);
  for (const [name, why] of bad) check(shelf.resolve(dir, name) === null, `resolve 拒绝：${why}`);
  check(shelf.resolve('', 'Price list 2026.pdf') === null, 'resolve 拒绝：没给文件夹');
  const n255 = `${'b'.repeat(251)}.pdf`;
  let long255 = true;
  try { put(n255); } catch { long255 = false; }
  if (long255) {
    check(shelf.resolve(dir, n255) !== null, '正好 255 个字的名字可以');
    fs.unlinkSync(path.join(dir, n255));
  } else console.log('跳过：这个文件系统建不了 255 个字的文件名');
  if (canLink) {
    // 整个资料文件夹本身是软链（比如挪到别的盘再链回来）照样能用：比的是真实路径
    const linkedDir = path.join(root, 'linked-shelf');
    fs.symlinkSync(dir, linkedDir);
    check(shelf.resolve(linkedDir, 'Price list 2026.pdf') === real(path.join(dir, 'Price list 2026.pdf')), '资料文件夹本身是软链时照样能取');
  }

  // ---------- 真实文件名也要过一遍（Windows 8.3 短名、数据流、大小写） ----------
  // 假的 fs：每个名字都是普通文件，realpathSync.native 把界面给的名字换成 map 里的真名（像 Windows 把短名展开）
  const D = path.join(path.sep, 'docs', 'WAswitch 资料');
  const stubFs = (map) => {
    const realpath = (p) => (p === D ? D : path.join(D, map[path.basename(p)] || path.basename(p)));
    realpath.native = realpath;
    return { lstatSync: () => ({ isFile: () => true, mtimeMs: 1 }), realpathSync: realpath };
  };
  const shortFs = stubFs({ 'SETUP~1.PDF': 'setup.exe', 'SECRET~1': '.hidden', 'OFFER~1.PDF': 'Price list 2026.pdf', 'TEMP~1.XLS': '~$Price list.xlsx', 'Price List 2026.PDF': 'Price list 2026.pdf' });
  for (const platform of ['win32', 'darwin', 'linux']) {
    check(shelf.resolve(D, 'SETUP~1.PDF', shortFs, platform) === null, `resolve 拒绝（${platform}）：短名指到可执行文件`);
    check(shelf.resolve(D, 'SECRET~1', shortFs, platform) === null, `resolve 拒绝（${platform}）：短名指到隐藏文件`);
    check(shelf.resolve(D, 'TEMP~1.XLS', shortFs, platform) === null, `resolve 拒绝（${platform}）：短名指到 Office 临时文件`);
    check(shelf.resolve(D, 'OFFER~1.PDF', shortFs, platform) === null, `resolve 拒绝（${platform}）：短名指到另一个能列出来的文件`);
    check(shelf.resolve(D, 'Price list 2026.pdf', shortFs, platform) === path.join(D, 'Price list 2026.pdf'), `resolve（${platform}）：真名一样的照常给`);
  }
  check(shelf.resolve(D, 'Price List 2026.PDF', shortFs, 'win32') === path.join(D, 'Price list 2026.pdf'), 'Windows 上只差大小写可以');
  check(shelf.resolve(D, 'Price List 2026.PDF', shortFs, 'darwin') === path.join(D, 'Price list 2026.pdf'), 'Mac 上只差大小写可以');
  check(shelf.resolve(D, 'Price List 2026.PDF', shortFs, 'linux') === null, 'Linux 上大小写不一样就不是同一个');
  check(shelf.sameName('Café.pdf'.normalize('NFD'), 'Café.pdf', 'darwin') && !shelf.sameName('Café.pdf'.normalize('NFD'), 'Café.pdf', 'linux'), 'Mac 上 Unicode 两种写法算同一个名字');
  // 冒号：Windows 上是数据流（同一个文件的另一面），一律不认；Mac 上是 Finder 里写的「/」，Mac、Linux 照常认
  const COLON_BAD = ['evil.exe::$DATA', 'Price list 2026.pdf:secret', 'Price list 2026.pdf::$DATA', 'C:Price list 2026.pdf', ':'];
  const readdirFs = (names) => ({ promises: { readdir: async () => names, lstat: async () => ({ isFile: () => true, mtimeMs: 1 }) } });
  for (const name of COLON_BAD) {
    check(!shelf.validName(name, 'win32') && shelf.resolve(D, name, stubFs({}), 'win32') === null && shelf.resolve(dir, name, fs, 'win32') === null, `Windows 上 resolve 拒绝带冒号的名字：${name}`);
  }
  const winListed = (await shelf.list(D, readdirFs([...COLON_BAD, 'Quote 12:2026.pdf', 'Price list 2026.pdf']), 'win32')).map((f) => f.name);
  check(JSON.stringify(winListed) === JSON.stringify(['Price list 2026.pdf']), `Windows 上带冒号的名字都不列（${JSON.stringify(winListed)}）`);
  const MAC_NAME = 'Quote 12:2026.pdf';
  for (const platform of ['darwin', 'linux']) {
    check(shelf.validName(MAC_NAME, platform) && shelf.resolve(D, MAC_NAME, stubFs({}), platform) === path.join(D, MAC_NAME), `${platform} 上「${MAC_NAME}」能取`);
    const names = (await shelf.list(D, readdirFs([MAC_NAME, 'Offer 1:2.exe', '.notes:1.pdf', '~$Quote 1:2.xlsx', 'Price list 2026.pdf']), platform)).map((f) => f.name);
    check(JSON.stringify(names) === JSON.stringify(['Price list 2026.pdf', MAC_NAME]), `${platform} 上带冒号的照常列，可执行文件、隐藏文件、临时文件照样不列（${JSON.stringify(names)}）`);
    check(shelf.resolve(D, 'Offer 1:2.exe', stubFs({}), platform) === null && shelf.resolve(D, '.notes:1.pdf', stubFs({}), platform) === null, `${platform} 上带冒号的可执行文件、隐藏文件照样拿不到`);
    check(shelf.resolve(D, 'SHORT~1.PDF', stubFs({ 'SHORT~1.PDF': 'Offer 1:2.exe' }), platform) === null, `${platform} 上真名是带冒号的可执行文件也不给`);
  }
  check(shelf.resolve(D, MAC_NAME, stubFs({}), 'win32') === null, `Windows 上「${MAC_NAME}」不认`);
  // 这台机器（Linux）的真文件夹里建一个带冒号的文件：列得出来、取得到；按 Windows 规则就没有
  if (process.platform !== 'win32') {
    put(MAC_NAME);
    check((await shelf.list(dir)).some((f) => f.name === MAC_NAME), `真文件夹里的「${MAC_NAME}」列得出来`);
    check(shelf.resolve(dir, MAC_NAME) === real(path.join(dir, MAC_NAME)), `真文件夹里的「${MAC_NAME}」取得到`);
    check(!(await shelf.list(dir, fs, 'win32')).some((f) => f.name === MAC_NAME) && shelf.resolve(dir, MAC_NAME, fs, 'win32') === null, `按 Windows 规则「${MAC_NAME}」不列、不给`);
    fs.unlinkSync(path.join(dir, MAC_NAME));
  }

  // ---------- 200 个上限 ----------
  const big = path.join(root, 'big');
  fs.mkdirSync(big);
  for (let i = 1; i <= 230; i += 1) fs.writeFileSync(path.join(big, `Offer ${i}.pdf`), '');
  fs.mkdirSync(path.join(big, 'Offer 0 folder'));
  const capped = await shelf.list(big);
  check(capped.length === 200 && capped[0].name === 'Offer 1.pdf' && capped[199].name === 'Offer 200.pdf', `最多 200 个，按名字排在前面的留下（${capped.length}，最后一个 ${capped[199] && capped[199].name}）`);

  // ---------- 图标缓存 ----------
  const fallback = img('fallback');
  let threw = false;
  try { shelf.createIconCache({ getFileIcon: async () => img('x'), fallbackIcon: img('empty', true) }); } catch { threw = true; }
  check(threw, '兜底图标是空的就不让建');
  const calls = [];
  const iconOf = async (file) => {
    calls.push(path.basename(file));
    const b = path.basename(file);
    if (b.startsWith('alpha')) return img('empty', true);
    if (b.startsWith('Zeta')) throw new Error('no icon');
    if (b.startsWith('photo 9')) return null;
    return img(`icon:${b}`);
  };
  const cache = shelf.createIconCache({ getFileIcon: iconOf, fallbackIcon: fallback });
  await cache.fill(dir, listed);
  const byName = Object.fromEntries(listed.map((f) => [f.name, f]));
  const iconName = (n, m) => cache.get(n, m === undefined ? byName[n].mtimeMs : m).name;
  check(iconName('Price list 2026.pdf') === 'icon:Price list 2026.pdf', '取到的图标按名字存着');
  check(iconName('alpha terms.docx') === 'fallback', '空图标换成兜底图标');
  check(iconName('Zeta brochure.png') === 'fallback', '取图标出错用兜底图标');
  check(iconName('photo 9.jpg') === 'fallback', '取到 null 用兜底图标');
  check(iconName('Price list 2026.pdf', 1) === 'fallback', '修改时间对不上用兜底图标');
  check(cache.get('Never listed.pdf', 0) === fallback, '没列过的名字用兜底图标');
  const all = [...listed.map((f) => cache.get(f.name, f.mtimeMs)), cache.get('x', 0), cache.get('Price list 2026.pdf', -1)];
  check(all.every((i) => i && !i.isEmpty()), '任何情况都不给空图标');
  calls.length = 0;
  await cache.fill(dir, listed);
  check(calls.length === 0, `没改过的文件不重新取图标（取了 ${calls.length} 次）`);
  const changed = listed.map((f) => (f.name === 'Lash catalogue EN.pdf' ? { ...f, mtimeMs: f.mtimeMs + 1000 } : f));
  await cache.fill(dir, changed.filter((f) => f.name !== 'photo 10.jpg'));
  check(calls.length === 1 && calls[0] === 'Lash catalogue EN.pdf', `改过的文件重新取图标（${JSON.stringify(calls)}）`);
  check(cache.size() === listed.length - 1, '列表里没了的文件从缓存里去掉');
  const noFn = shelf.createIconCache({ fallbackIcon: fallback });
  await noFn.fill(dir, listed);
  check(noFn.get('Price list 2026.pdf', byName['Price list 2026.pdf'].mtimeMs) === fallback, '没传 getFileIcon 也只给兜底图标');

  // ---------- createShelf：拖动和守卫 ----------
  const shellWc = { id: 1 };
  const otherWc = { id: 2 };
  const state = { locked: false, page: 'account', open: true };
  const drags = [];
  const shown = [];
  const opened = [];
  const make = (over = {}) => shelf.createShelf({
    dir,
    getFileIcon: iconOf,
    fallbackIcon: fallback,
    startDrag: (item, sender) => drags.push({ ...item, sender }),
    showItemInFolder: (p) => shown.push(p),
    openPath: async (p) => { opened.push(p); return ''; },
    guards: { locked: () => state.locked, page: () => state.page, shelfOpen: () => state.open, isShellSender: (s) => s === shellWc },
    ...over,
  });
  const s = make();
  const lr = await s.list(shellWc);
  check(lr.ok && lr.files.length === 6 && lr.files.every((f) => Object.keys(f).join() === 'name'), `list 给主壳 {ok, files:[{name}]}（${JSON.stringify(lr).slice(0, 80)}）`);

  const r1 = s.drag(shellWc, 'Price list 2026.pdf');
  check(r1.ok && drags.length === 1 && drags[0].file === real(path.join(dir, 'Price list 2026.pdf')) && drags[0].icon.name === 'icon:Price list 2026.pdf' && drags[0].sender === shellWc,
    '条件都满足时同步调 startDrag，带真实路径和缓存的图标');
  const refuse = (why, fn) => {
    const before = drags.length;
    const r = fn();
    check(!r.ok && drags.length === before, `不拖：${why}（${r.reason}）`);
  };
  state.locked = true; refuse('锁着', () => s.drag(shellWc, 'Price list 2026.pdf')); state.locked = false;
  state.page = 'translate'; refuse('不在账号页', () => s.drag(shellWc, 'Price list 2026.pdf')); state.page = 'account';
  state.open = false; refuse('资料条关着', () => s.drag(shellWc, 'Price list 2026.pdf')); state.open = true;
  refuse('不是主壳发来的', () => s.drag(otherWc, 'Price list 2026.pdf'));
  refuse('名字是 ..', () => s.drag(shellWc, '..'));
  refuse('名字带 /', () => s.drag(shellWc, '../outside/secret.txt'));
  refuse('可执行文件', () => s.drag(shellWc, 'setup.exe'));
  if (canLink) refuse('软链文件', () => s.drag(shellWc, 'Linked offer.pdf'));
  // 没传的守卫一律当不满足
  const bare = shelf.createShelf({ dir, fallbackIcon: fallback, startDrag: (item) => drags.push(item), showItemInFolder() {}, openPath: async () => '' });
  refuse('没传守卫', () => bare.drag(shellWc, 'Price list 2026.pdf'));
  // startDrag 放下以后才返回，期间又来一次拖动不叠加
  let inner = null;
  const reentrant = make({ startDrag: (item) => { drags.push(item); if (!inner) inner = reentrant.drag(shellWc, 'Lash catalogue EN.pdf'); } });
  const before = drags.length;
  const outer = reentrant.drag(shellWc, 'Price list 2026.pdf');
  check(outer.ok && inner && !inner.ok && inner.reason === 'busy' && drags.length === before + 1, '拖动没结束时再来一次拖动不叠加');
  check(reentrant.drag(shellWc, 'Lash catalogue EN.pdf').ok, '拖完以后又能拖');
  // startDrag 抛错以后不会卡在「正在拖」
  const throwing = make({ startDrag: () => { throw new Error('boom'); } });
  let thrown = 0;
  for (let i = 0; i < 2; i += 1) {
    try { throwing.drag(shellWc, 'Price list 2026.pdf'); } catch { thrown += 1; }
  }
  check(thrown === 2, 'startDrag 出错以后下一次照常去拖（不是 busy）');

  // 拖动时文件刚改过、图标缓存没对上：用兜底图标，不给空图标
  const fresh = make();
  await fresh.list(shellWc);
  fs.utimesSync(path.join(dir, 'Lash catalogue EN.pdf'), new Date(), new Date(Date.now() + 60_000));
  const n = drags.length;
  fresh.drag(shellWc, 'Lash catalogue EN.pdf');
  check(drags.length === n + 1 && drags[n].icon === fallback, '文件改过、图标没刷新时用兜底图标');

  // ---------- reveal、openDir、list 的守卫 ----------
  check(s.reveal(shellWc, 'Price list 2026.pdf').ok && shown[0] === real(path.join(dir, 'Price list 2026.pdf')), 'reveal 在文件夹里显示真实路径');
  check(!s.reveal(shellWc, '../outside/secret.txt').ok && shown.length === 1, 'reveal 不接受逃出去的名字');
  check(!s.reveal(otherWc, 'Price list 2026.pdf').ok && shown.length === 1, 'reveal 只听主壳的');
  state.locked = true;
  check(!s.reveal(shellWc, 'Price list 2026.pdf').ok && shown.length === 1, '锁着不 reveal');
  check(!(await s.list(shellWc)).ok, '锁着不列文件');
  check(!(await s.openDir(shellWc)).ok && opened.length === 0, '锁着不打开文件夹');
  state.locked = false;
  check(!(await s.list(otherWc)).ok, 'list 只听主壳的');

  const fresh2 = path.join(root, 'Documents', 'WAswitch 资料');
  const s2 = make({ dir: fresh2 });
  const empty = await s2.list(shellWc);
  check(empty.ok && empty.files.length === 0 && !fs.existsSync(fresh2), '文件夹还没建时刷新：空列表，不建文件夹');
  const created = await s2.list(shellWc, { create: true });
  check(created.ok && created.files.length === 0 && fs.statSync(fresh2).isDirectory(), '第一次打开（create）把文件夹建出来');
  fs.rmSync(path.join(root, 'Documents'), { recursive: true });
  const od = await s2.openDir(shellWc);
  check(od.ok && fs.statSync(fresh2).isDirectory() && opened[opened.length - 1] === fresh2, 'openDir 先建文件夹（含上级）再打开');
  const s3 = make({ dir: fresh2, openPath: async () => 'Failed to open path' });
  check(!(await s3.openDir(shellWc)).ok, 'openPath 报错时 openDir 返回失败');
  // 文件夹位置被一个文件占了：打不开
  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, '');
  const s4 = make({ dir: blocked });
  const br = await s4.list(shellWc, { create: true });
  check(!br.ok && br.reason === 'unusable', `资料文件夹打不开时 list 返回 unusable（${JSON.stringify(br)}）`);
  check(!(await make({ dir: blocked }).list(shellWc)).ok, '不建文件夹时，位置被文件占了也返回失败');
}

main().catch((e) => { console.log(`失败：${e && e.stack}`); failures += 1; }).finally(() => {
  fs.rmSync(root, { recursive: true, force: true });
  if (failures) { console.error(`check-shelf: ${failures} 项失败`); process.exit(1); }
  console.error('check-shelf: ok');
});
