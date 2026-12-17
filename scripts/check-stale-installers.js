// 自检：桌面、下载里的旧安装包（src/stale-installers.js）
// 1. isStaleInstaller：比当前版旧的 WAswitch-Setup-x.y.z.exe 才算；同版、新版不算；按数字比（1.0.9 < 1.0.45）；
//    认浏览器重复下载的「 (1)」；不分大小写；别的名字（WAswitch.exe、.lnk、.crdownload、.part、.blockmap、别的软件）不算。
// 2. findStale：只看最上一层；名字像安装包的文件夹跳过；文件夹不存在不抛错。
// 3. sweep：交给 trash 的是完整路径；日志只写文件名；一个失败照样处理下一个；失败原因里不留文件夹路径。
// 4. main.js：只在 Windows 打包版上、启动一分钟后跑一次，用 shell.trashItem，不直接删文件。
// 运行：node scripts/check-stale-installers.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isStaleInstaller, findStale, sweep } = require('../src/stale-installers');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (e) {
    failures += 1;
    console.error(`失败：${name}\n  ${e && e.stack ? e.stack : e}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-installers-'));
const put = (rel) => {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'x');
  return f;
};

(async () => {
  await test('旧版算，同版和新版不算', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-0.9.99.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.48.exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.49.exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.1.0.exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-2.0.0.exe', '1.9.99'), false);
  });

  await test('按数字比，不按字面', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.9.exe', '1.0.45'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.100.exe', '1.0.45'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', '1.0.100'), true);
  });

  await test('浏览器重复下载的「 (1)」也认', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 (1).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 (12).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.48 (1).exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45(1).exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 - 副本.exe', '1.0.48'), false);
  });

  await test('不分大小写', () => {
    assert.strictEqual(isStaleInstaller('waswitch-setup-1.0.45.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WASWITCH-SETUP-1.0.45.EXE', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WaSwitch-Setup-1.0.45.Exe', '1.0.48'), true);
  });

  await test('别的名字不算', () => {
    for (const n of [
      'WAswitch.exe',
      'WAswitch.lnk',
      'WAswitch-Setup-1.0.45.exe.lnk',
      'WAswitch-Setup-1.0.45.exe.crdownload',
      'WAswitch-Setup-1.0.45.exe.part',
      'WAswitch-Setup-1.0.45.exe.blockmap',
      'WAswitch-Setup-1.0.45.zip',
      'WAswitch-Setup-1.0.exe',
      'WAswitch-Setup-1.0.45.1.exe',
      'WAswitch-1.0.45-x64.exe',
      'Other-Setup-1.0.45.exe',
      'MyWAswitch-Setup-1.0.45.exe',
      ' WAswitch-Setup-1.0.45.exe',
      'WAswitch-Setup-1.0.45.exe ',
      'Unconfirmed 123456.crdownload',
      '',
    ]) assert.strictEqual(isStaleInstaller(n, '1.0.48'), false, n);
    assert.strictEqual(isStaleInstaller(null, '1.0.48'), false);
  });

  await test('当前版本读不出来时一个都不算', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', ''), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', undefined), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', 'abc'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', '1.0.48-beta.1'), true);
  });

  const desk = path.join(tmp, 'Desktop');
  const dl = path.join(tmp, 'Downloads');
  put('Desktop/WAswitch-Setup-1.0.45.exe');
  put('Desktop/WAswitch-Setup-1.0.48.exe');
  put('Desktop/WAswitch.lnk');
  put('Desktop/old/WAswitch-Setup-1.0.30.exe'); // 子文件夹里的不看
  fs.mkdirSync(path.join(desk, 'WAswitch-Setup-1.0.20.exe')); // 名字像安装包的文件夹
  put('Downloads/waswitch-setup-1.0.44 (1).exe');
  put('Downloads/WAswitch-Setup-1.0.47.exe.crdownload');
  put('Downloads/WAswitch-Setup-1.0.49.exe');

  await test('findStale：只看最上一层，只要文件，文件夹不存在不抛错', async () => {
    const got = await findStale([desk, path.join(tmp, 'nope'), null, dl], '1.0.48');
    assert.deepStrictEqual(got.sort(), [
      path.join(desk, 'WAswitch-Setup-1.0.45.exe'),
      path.join(dl, 'waswitch-setup-1.0.44 (1).exe'),
    ].sort());
    assert.deepStrictEqual(await findStale([path.join(tmp, 'nope')], '1.0.48'), []);
    assert.deepStrictEqual(await findStale([], '1.0.48'), []);
    assert.deepStrictEqual(await findStale(undefined, '1.0.48'), []);
  });

  await test('sweep：完整路径交给 trash，日志只写文件名，一个失败照样处理下一个', async () => {
    const trashed = [];
    const logs = [];
    const warns = [];
    const moved = await sweep({
      dirs: [desk, dl],
      version: '1.0.48',
      trash: async (p) => {
        if (p.endsWith('(1).exe')) throw new Error(`Failed to move ${p} to trash`);
        trashed.push(p);
      },
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });
    assert.strictEqual(moved, 1);
    assert.deepStrictEqual(trashed, [path.join(desk, 'WAswitch-Setup-1.0.45.exe')]);
    assert.deepStrictEqual(logs, ['旧安装包已移到回收站：WAswitch-Setup-1.0.45.exe']);
    assert.strictEqual(warns.length, 1);
    assert.ok(warns[0].startsWith('旧安装包没移走：waswitch-setup-1.0.44 (1).exe'), warns[0]);
    for (const m of [...logs, ...warns]) assert.ok(!m.includes(tmp), `日志里不能有文件夹路径：${m}`);
    // sweep 自己不删文件，只交给 trash
    assert.ok(fs.existsSync(path.join(desk, 'WAswitch-Setup-1.0.45.exe')));
  });

  await test('sweep：没有旧安装包时不调 trash，不写日志', async () => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    let calls = 0;
    const logs = [];
    const moved = await sweep({ dirs: [empty], version: '1.0.48', trash: async () => { calls += 1; }, log: (m) => logs.push(m), warn: (m) => logs.push(m) });
    assert.strictEqual(moved, 0);
    assert.strictEqual(calls, 0);
    assert.deepStrictEqual(logs, []);
  });

  await test('main.js：只在 Windows 打包版、启动一分钟后跑一次，用回收站', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const at = src.indexOf("require('./stale-installers')");
    assert.ok(at > 0, 'main.js 要调用 stale-installers');
    assert.strictEqual(src.indexOf("require('./stale-installers')", at + 1), -1, '只接一处');
    const block = src.slice(src.lastIndexOf('if (', src.lastIndexOf('setTimeout(', at)), src.indexOf('.unref?.()', at) + 10);
    assert.ok(block.includes("process.platform === 'win32'") && block.includes('app.isPackaged'), block);
    assert.ok(block.includes('shell.trashItem('), block);
    assert.ok(block.includes('60 * 1000'), block);
    assert.ok(!/unlink|rmSync|\.rm\(/.test(block), block);
    for (const k of ["'desktop'", "'downloads'"]) assert.ok(block.includes(k), k);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n旧安装包自检全部通过');
})();
