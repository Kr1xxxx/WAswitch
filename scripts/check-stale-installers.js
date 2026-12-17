// 自检：用过的安装包移到回收站（src/stale-installers.js）
// 1. isStaleInstaller：不比当前版新的 WAswitch-Setup-x.y.z.exe 才算（同版也算）；新版不算；按数字比（1.0.9 < 1.0.45）；
//    认浏览器重复下载的「 (1)」「(1)」；不分大小写；别的名字（WAswitch.exe、.lnk、.crdownload、.part、.blockmap、别的软件）不算。
// 2. findStale：只看最上一层；名字像安装包的文件夹、链接跳过；同一个文件夹只看一次；文件夹不存在不抛错。
// 3. parseInstalledFrom：UTF-16LE 带 BOM、不带 BOM、UTF-8（带不带 BOM）、结尾 CRLF、空文件、乱码、相对路径。
// 4. sweep：先处理 installed-from.txt 指的安装包（读完删掉 txt；名字对不上、不是普通文件的不动；txt 没有时不报），
//    txt 指的只在用户自己的文件夹（home）里面才动，网络共享、home 外面的不动，C:\Users\al 不算包含 C:\Users\alice；
//    再扫桌面和下载，同一个文件不移两次；交给 trash 的是完整路径；日志只写文件名；一个失败照样处理下一个；
//    失败原因里不留文件夹路径。
// 5. main.js：只在 Windows 打包版上、启动一分钟后跑一次（退出中不跑），txt 在 exe 旁边，用 shell.trashItem。
// 运行：node scripts/check-stale-installers.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isStaleInstaller, parseInstalledFrom, isInside, findStale, sweep } = require('../src/stale-installers');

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
const put = (rel, body = 'x') => {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const utf16 = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
// 记下 trash、log、warn，trash 只记不删
function recorder(failIf = () => false) {
  const r = { trashed: [], logs: [], warns: [] };
  r.trash = async (p) => {
    if (failIf(p)) throw new Error(`Failed to move ${p} to trash`);
    r.trashed.push(p);
  };
  r.log = (m) => r.logs.push(m);
  r.warn = (m) => r.warns.push(m);
  return r;
}

(async () => {
  await test('旧版和同版算，新版不算', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-0.9.99.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.48.exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.49.exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.1.0.exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-2.0.0.exe', '1.9.99'), false);
  });

  await test('按数字比，不按字面', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.9.exe', '1.0.45'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.100.exe', '1.0.45'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45.exe', '1.0.100'), true);
  });

  await test('浏览器重复下载的「 (1)」「(1)」也认', () => {
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 (1).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 (12).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45(1).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.48 (1).exe', '1.0.48'), true);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.49 (1).exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45  (1).exe', '1.0.48'), false);
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.45 (a).exe', '1.0.48'), false);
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
    assert.strictEqual(isStaleInstaller('WAswitch-Setup-1.0.48.exe', '1.0.48-beta.1'), true);
  });

  await test('parseInstalledFrom：UTF-16LE、UTF-8、CRLF、空、乱码', () => {
    const win = 'C:\\Users\\Example\\Desktop\\WAswitch-Setup-1.0.45.exe';
    assert.strictEqual(parseInstalledFrom(utf16(win)), win);
    assert.strictEqual(parseInstalledFrom(utf16(`${win}\r\n`)), win);
    assert.strictEqual(parseInstalledFrom(utf16(`  ${win}  \r\nsecond line\r\n`)), win);
    assert.strictEqual(parseInstalledFrom(Buffer.from(win, 'utf16le')), win); // 没写 BOM
    assert.strictEqual(parseInstalledFrom(Buffer.from(`${win}\r\n`, 'utf8')), win);
    assert.strictEqual(parseInstalledFrom(Buffer.from(`\uFEFF${win}\n`, 'utf8')), win);
    const cn = 'D:\\下载\\WAswitch-Setup-1.0.45 (1).exe';
    assert.strictEqual(parseInstalledFrom(utf16(`${cn}\r\n`)), cn);
    assert.strictEqual(parseInstalledFrom(Buffer.from(cn, 'utf8')), cn);
    // 网络共享和 \\?\ 一律不认
    for (const unc of ['\\\\nas\\share\\WAswitch-Setup-1.0.45.exe', '\\\\?\\C:\\Users\\Example\\WAswitch-Setup-1.0.45.exe', '\\\\.\\C:\\WAswitch-Setup-1.0.45.exe', '//nas/share/WAswitch-Setup-1.0.45.exe', '\\/nas/WAswitch-Setup-1.0.45.exe']) {
      assert.strictEqual(parseInstalledFrom(utf16(unc)), null, unc);
      assert.strictEqual(parseInstalledFrom(Buffer.from(unc)), null, unc);
    }
    assert.strictEqual(parseInstalledFrom(Buffer.from('/tmp/WAswitch-Setup-1.0.45.exe\n')), '/tmp/WAswitch-Setup-1.0.45.exe');
    // 读不出路径
    assert.strictEqual(parseInstalledFrom(Buffer.alloc(0)), null);
    assert.strictEqual(parseInstalledFrom(Buffer.from([0xff, 0xfe])), null);
    assert.strictEqual(parseInstalledFrom(utf16('\r\n')), null);
    assert.strictEqual(parseInstalledFrom(Buffer.from('   \r\n')), null);
    assert.strictEqual(parseInstalledFrom(Buffer.from([0x00, 0x00, 0x13, 0x88, 0xc3, 0x28, 0xfe, 0x01])), null);
    assert.strictEqual(parseInstalledFrom(Buffer.from([0xc3, 0x28, 0xa0, 0xa1, 0x43, 0x3a])), null);
    assert.strictEqual(parseInstalledFrom(Buffer.from('WAswitch-Setup-1.0.45.exe')), null); // 相对路径
    assert.strictEqual(parseInstalledFrom(Buffer.alloc(8192, 0x41)), null); // 太大
    assert.strictEqual(parseInstalledFrom(null), null);
  });

  const desk = path.join(tmp, 'Desktop');
  const dl = path.join(tmp, 'Downloads');
  put('Desktop/WAswitch-Setup-1.0.45.exe');
  put('Desktop/WAswitch-Setup-1.0.48.exe');
  put('Desktop/WAswitch-Setup-1.0.49.exe');
  put('Desktop/WAswitch.lnk');
  put('Desktop/old/WAswitch-Setup-1.0.30.exe'); // 子文件夹里的不看
  fs.mkdirSync(path.join(desk, 'WAswitch-Setup-1.0.20.exe')); // 名字像安装包的文件夹
  const target = put('Desktop/notes.exe');
  fs.symlinkSync(target, path.join(desk, 'WAswitch-Setup-1.0.1.exe')); // 名字像安装包的链接
  put('Downloads/waswitch-setup-1.0.44 (1).exe');
  put('Downloads/WAswitch-Setup-1.0.43(2).exe');
  put('Downloads/WAswitch-Setup-1.0.47.exe.crdownload');

  await test('findStale：只看最上一层，只要普通文件，同一文件夹只看一次，文件夹不存在不抛错', async () => {
    const got = await findStale([desk, path.join(tmp, 'nope'), null, dl, desk, `${desk}${path.sep}`], '1.0.48');
    assert.deepStrictEqual(got.sort(), [
      path.join(desk, 'WAswitch-Setup-1.0.45.exe'),
      path.join(desk, 'WAswitch-Setup-1.0.48.exe'),
      path.join(dl, 'WAswitch-Setup-1.0.43(2).exe'),
      path.join(dl, 'waswitch-setup-1.0.44 (1).exe'),
    ].sort());
    assert.deepStrictEqual(await findStale([path.join(tmp, 'nope')], '1.0.48'), []);
    assert.deepStrictEqual(await findStale([], '1.0.48'), []);
    assert.deepStrictEqual(await findStale(undefined, '1.0.48'), []);
  });

  await test('sweep：完整路径交给 trash，日志只写文件名，一个失败照样处理下一个', async () => {
    const r = recorder((p) => p.endsWith('(1).exe'));
    const moved = await sweep({ dirs: [desk, dl, desk], version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
    assert.strictEqual(moved, 3);
    assert.deepStrictEqual(r.trashed.sort(), [
      path.join(desk, 'WAswitch-Setup-1.0.45.exe'),
      path.join(desk, 'WAswitch-Setup-1.0.48.exe'),
      path.join(dl, 'WAswitch-Setup-1.0.43(2).exe'),
    ].sort());
    assert.deepStrictEqual(r.logs.sort(), [
      '旧安装包已移到回收站：WAswitch-Setup-1.0.43(2).exe',
      '旧安装包已移到回收站：WAswitch-Setup-1.0.45.exe',
      '旧安装包已移到回收站：WAswitch-Setup-1.0.48.exe',
    ]);
    assert.strictEqual(r.warns.length, 1);
    assert.ok(r.warns[0].startsWith('安装包没移走：waswitch-setup-1.0.44 (1).exe'), r.warns[0]);
    for (const m of [...r.logs, ...r.warns]) assert.ok(!m.includes(tmp), `日志里不能有文件夹路径：${m}`);
    assert.ok(fs.existsSync(path.join(desk, 'WAswitch-Setup-1.0.45.exe')), 'sweep 自己不删安装包，只交给 trash');
  });

  await test('sweep：没有旧安装包、没有 txt 时不调 trash，不写日志', async () => {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const r = recorder();
    const moved = await sweep({ dirs: [empty], installedFrom: path.join(empty, 'installed-from.txt'), version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
    assert.strictEqual(moved, 0);
    assert.deepStrictEqual([r.trashed, r.logs, r.warns], [[], [], []]);
  });

  const inst = path.join(tmp, 'Programs', 'WAswitch');
  fs.mkdirSync(inst, { recursive: true });
  const txt = path.join(inst, 'installed-from.txt');

  await test('installed-from.txt：同版安装包移走、txt 删掉，桌面扫到同一个文件不再移一次', async () => {
    const setup = put('Desktop2/WAswitch-Setup-1.0.48.exe');
    put('Desktop2/WAswitch-Setup-1.0.40.exe');
    fs.writeFileSync(txt, utf16(`${setup}\r\n`));
    const r = recorder();
    const moved = await sweep({ dirs: [path.join(tmp, 'Desktop2')], installedFrom: txt, home: tmp, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
    assert.strictEqual(moved, 2);
    assert.ok(!fs.existsSync(txt), 'txt 读完要删掉');
    assert.deepStrictEqual(r.trashed, [setup, path.join(tmp, 'Desktop2', 'WAswitch-Setup-1.0.40.exe')]);
    assert.deepStrictEqual(r.logs, ['安装包已移到回收站：WAswitch-Setup-1.0.48.exe', '旧安装包已移到回收站：WAswitch-Setup-1.0.40.exe']);
    assert.deepStrictEqual(r.warns, []);
  });

  await test('installed-from.txt：UTF-8 也认；安装包在别的文件夹也移走', async () => {
    const setup = put('Elsewhere/WAswitch-Setup-1.0.46 (1).exe');
    fs.writeFileSync(txt, `${setup}\n`, 'utf8');
    const r = recorder();
    await sweep({ dirs: [], installedFrom: txt, home: tmp, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
    assert.deepStrictEqual(r.trashed, [setup]);
    assert.deepStrictEqual(r.logs, ['安装包已移到回收站：WAswitch-Setup-1.0.46 (1).exe']);
    assert.ok(!fs.existsSync(txt));
  });

  await test('installed-from.txt：名字对不上、新版、不是普通文件、不存在的都不动，txt 照样删掉', async () => {
    const other = put('Elsewhere/important.docx');
    const renamed = put('Elsewhere/WAswitch.exe');
    const newer = put('Elsewhere/WAswitch-Setup-1.0.49.exe');
    fs.mkdirSync(path.join(tmp, 'Elsewhere', 'WAswitch-Setup-1.0.10.exe'));
    fs.symlinkSync(other, path.join(tmp, 'Elsewhere', 'WAswitch-Setup-1.0.11.exe'));
    const cases = [
      other,
      renamed,
      newer,
      path.join(tmp, 'Elsewhere', 'WAswitch-Setup-1.0.10.exe'), // 文件夹
      path.join(tmp, 'Elsewhere', 'WAswitch-Setup-1.0.11.exe'), // 链接
      path.join(tmp, 'Elsewhere', 'WAswitch-Setup-1.0.12.exe'), // 不存在
    ];
    for (const ref of cases) {
      fs.writeFileSync(txt, utf16(ref));
      const r = recorder();
      const moved = await sweep({ dirs: [], installedFrom: txt, home: tmp, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
      assert.strictEqual(moved, 0, ref);
      assert.deepStrictEqual([r.trashed, r.logs, r.warns], [[], [], []], ref);
      assert.ok(!fs.existsSync(txt), `txt 要删掉：${ref}`);
    }
    for (const body of [Buffer.alloc(0), Buffer.from([0xc3, 0x28, 0xa0, 0xa1]), utf16('\r\n')]) {
      fs.writeFileSync(txt, body);
      const r = recorder();
      assert.strictEqual(await sweep({ dirs: [], installedFrom: txt, home: tmp, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn }), 0);
      assert.deepStrictEqual([r.trashed, r.logs, r.warns], [[], [], []]);
      assert.ok(!fs.existsSync(txt));
    }
    assert.ok(fs.existsSync(other) && fs.existsSync(renamed) && fs.existsSync(newer));
  });

  await test('isInside：按「home + 分隔符」比，不分大小写', () => {
    const w = path.win32;
    assert.strictEqual(isInside('C:\\Users\\alice\\Desktop\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice', w), true);
    assert.strictEqual(isInside('c:\\users\\ALICE\\Downloads\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\Alice', w), true);
    assert.strictEqual(isInside('C:\\Users\\alice\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice\\', w), true);
    assert.strictEqual(isInside('C:\\Users\\alice\\Desktop\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\al', w), false);
    assert.strictEqual(isInside('C:\\Users\\al\\Desktop\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice', w), false);
    assert.strictEqual(isInside('C:\\Users\\alice', 'C:\\Users\\alice', w), false);
    assert.strictEqual(isInside('C:\\Users\\alice\\..\\bob\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice', w), false);
    assert.strictEqual(isInside('Z:\\Soft\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice', w), false);
    assert.strictEqual(isInside('D:\\Users\\alice\\WAswitch-Setup-1.0.45.exe', 'C:\\Users\\alice', w), false);
    assert.strictEqual(isInside('C:\\Users\\alice\\x.exe', '', w), false);
    assert.strictEqual(isInside('C:\\Users\\alice\\x.exe', null, w), false);
    assert.strictEqual(isInside('/home/alice/Desktop/x.exe', '/home/alice', path.posix), true);
    assert.strictEqual(isInside('/home/alice/Desktop/x.exe', '/home/al', path.posix), false);
  });

  await test('installed-from.txt：只动 home 里面的；网络共享、home 外面、前缀相同的别的文件夹都不动，txt 都删掉', async () => {
    const homeAl = path.join(tmp, 'Users', 'al');
    const inHome = put('Users/al/Downloads/WAswitch-Setup-1.0.45.exe');
    const sibling = put('Users/alice/Desktop/WAswitch-Setup-1.0.45.exe'); // 前缀一样，不是 home 里面
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-installers-other-'));
    const outside = path.join(otherRoot, 'WAswitch-Setup-1.0.45.exe');
    fs.writeFileSync(outside, 'x');
    try {
      const run = async (body, homeDir) => {
        fs.writeFileSync(txt, body);
        const r = recorder();
        const moved = await sweep({ dirs: [], installedFrom: txt, home: homeDir, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn });
        assert.ok(!fs.existsSync(txt), 'txt 要删掉');
        assert.deepStrictEqual(r.warns, [], '不报');
        return { moved, r };
      };
      let res = await run(utf16(`${sibling}\r\n`), homeAl);
      assert.strictEqual(res.moved, 0, 'home 前缀相同的别的文件夹');
      res = await run(utf16(outside), homeAl);
      assert.strictEqual(res.moved, 0, 'home 外面');
      res = await run(utf16(inHome), null);
      assert.strictEqual(res.moved, 0, '拿不到 home');
      res = await run(utf16('\\\\nas\\share\\WAswitch-Setup-1.0.45.exe\r\n'), homeAl);
      assert.strictEqual(res.moved, 0, '网络共享');
      res = await run(utf16(`\\\\?\\${inHome}`), homeAl);
      assert.strictEqual(res.moved, 0, '\\\\?\\ 开头');
      res = await run(utf16(inHome), `${homeAl}${path.sep}`);
      assert.strictEqual(res.moved, 1, 'home 里面的要移走');
      assert.deepStrictEqual(res.r.trashed, [inHome]);
      assert.deepStrictEqual(res.r.logs, ['安装包已移到回收站：WAswitch-Setup-1.0.45.exe']);
      assert.ok(fs.existsSync(sibling) && fs.existsSync(outside));
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  await test('installed-from.txt 读不了（是个文件夹）时不报、不移', async () => {
    fs.mkdirSync(txt);
    const r = recorder();
    assert.strictEqual(await sweep({ dirs: [], installedFrom: txt, home: tmp, version: '1.0.48', trash: r.trash, log: r.log, warn: r.warn }), 0);
    assert.deepStrictEqual([r.trashed, r.logs, r.warns], [[], [], []]);
    fs.rmdirSync(txt);
  });

  await test('main.js：只在 Windows 打包版、启动一分钟后跑一次，退出中不跑，用回收站', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const at = src.indexOf("require('./stale-installers')");
    assert.ok(at > 0, 'main.js 要调用 stale-installers');
    assert.strictEqual(src.indexOf("require('./stale-installers')", at + 1), -1, '只接一处');
    const block = src.slice(src.lastIndexOf('if (process.platform', at), src.indexOf('.unref?.()', at) + 10);
    assert.ok(block.includes("process.platform === 'win32'") && block.includes('app.isPackaged'), block);
    assert.ok(/setTimeout\(\(\) => \{\s*if \(quitting\) return;/.test(block), block);
    assert.ok(block.includes('shell.trashItem('), block);
    assert.ok(block.includes("path.join(path.dirname(process.execPath), 'installed-from.txt')"), block);
    assert.ok(block.includes("app.getPath('home')") && /sweep\(\{[^}]*\bhome\b/.test(block), block);
    assert.ok(block.includes('60 * 1000'), block);
    assert.ok(!/unlink|rmSync|\.rm\(/.test(block), block);
    for (const k of ["'desktop'", "'downloads'"]) assert.ok(block.includes(k), k);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} 项失败`);
    process.exit(1);
  }
  console.log('\n安装包自检全部通过');
})();
