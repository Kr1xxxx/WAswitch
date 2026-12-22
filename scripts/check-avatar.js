// 自检：客户头像（src/crm/avatar.js）的纯逻辑，假来财、假下载，不联网。页面怎么读、真的下载见 check-avatar-page.js。
//   1. 地址：只认 https 的 *.whatsapp.net，不认 static.whatsapp.net、别的端口、带用户名的
//   2. 防止配错人：同一个号码、同一张图隔 10 秒以上两次；中间读到别人、别的图、断了都重来；认给了别人的图不要
//   3. 先问是不是客户，不是就不下载；现在不能问（wait）不算出错
//   4. 多久一次：存好 7 天，不是客户 / held 1 小时，出错 1 小时、最多 3 次，429 按来财说的等，404 这次运行不再传
//   5. 一次一张；锁屏、删号、退出登录时在排的不传；图片用完清零；请求只有 v、peer、image
//   6. 记录文件：没有号码、地址，拿号码直接算散列对不上；重开还在；坏文件从空的开始；最多 5000 条；系统不能加密就不写盘
//   7. 日志里没有地址、号码，每个号每种情况一行
//   8. main.js 的接线：接口名、会话、是不是客户、锁屏和换人都接上了
// 用法：node scripts/check-avatar.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AvatarSync, Guard, Records, picOf, STORED_MS, NOT_MS, FAIL_MS, RECORD_MAX, DOWNLOAD_MAX, SHRINK } = require('../src/crm/avatar');

const DE = '4915112345678';
const UK = '447700900123';
const FR = '33612345678';
const url = (n) => `https://media-fra5-1.cdn.whatsapp.net/v/t61.24694-24/${n}_n.jpg?ccb=11-4&oh=SECRETSIG&oe=6A`;
const JPG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const xor = (b) => Buffer.from(b.map((x) => x ^ 0x5a));
const safe = (on = true) => ({ isEncryptionAvailable: () => on, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (t) => xor(Buffer.from(t, 'utf8')), decryptString: (b) => xor(b).toString('utf8') });
const tick = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-')); dirs.push(d); return path.join(d, 'avatar-sent.json'); };
process.on('exit', () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, json, retryAfter: null });
const stored = () => reply(200, { ok: true, status: 'stored' });

function harness({ file = tmp(), safeStorage = safe() } = {}) {
  const h = { file, clock: 1_800_000_000_000, on: true, who: () => 'yes', answer: stored, res: () => new Response(JPG()), asked: [], gets: [], sent: [], logs: [], jpgs: [], raws: [] };
  h.a = new AvatarSync({
    file, safeStorage, now: () => h.clock, log: (s) => h.logs.push(s),
    on: () => h.on,
    isCustomer: async (p) => { h.asked.push(p); return h.who(p); },
    fetch: async (id, u, o) => { h.gets.push({ id, u, o }); return h.res(u); },
    shrink: (b) => { h.raws.push(b); const j = Buffer.from(b.subarray(0, 100)); h.jpgs.push(j); return j; },
    call: async (body) => { h.sent.push(body); return h.answer(); },
  });
  // 点开这个人、看了 10 秒以上
  h.open = async (peer, n = peer, acc = 'a') => {
    h.a.see(acc, peer, url(n));
    h.clock += 15000;
    h.a.see(acc, peer, url(n));
    await tick();
  };
  return h;
}

test('地址规则', () => {
  const kind = (s) => picOf(s).kind;
  assert.equal(kind(url('1')), 'https');
  assert.equal(picOf(url('1')).path, '/v/t61.24694-24/1_n.jpg', '按路径认图，签名不算');
  assert.equal(kind('https://pps.whatsapp.net/v/a.jpg'), 'https');
  for (const s of ['https://static.whatsapp.net/rsrc.php/a.png', 'http://pps.whatsapp.net/v/a.jpg', 'https://whatsapp.net/v/a.jpg', 'https://evilwhatsapp.net/a.jpg',
    'https://pps.whatsapp.net.evil.example/a.jpg', 'https://pps.whatsapp.net:8443/a.jpg', 'https://u:p@pps.whatsapp.net/a.jpg', 'https://127.0.0.1/a.jpg', 'nonsense']) assert.equal(kind(s), 'host', s);
  assert.equal(kind(''), 'none');
  assert.equal(kind('blob:'), 'blob');
  assert.equal(kind('data:'), 'data');
});

test('防止配错人', () => {
  let t = 1000;
  const g = new Guard(() => t);
  assert.equal(g.see('a', DE, '/1'), false);
  t += 9999;
  assert.equal(g.see('a', DE, '/1'), false, '不到 10 秒');
  t += 1;
  assert.equal(g.see('a', DE, '/1'), true);
  // 换到别人，图还是上一个人的
  assert.equal(g.see('a', UK, '/1'), false);
  t += 60000;
  assert.equal(g.see('a', UK, '/1'), false, '认给了别人的图一直不要');
  assert.equal(g.see('a', UK, '/2'), false);
  t += 15000;
  assert.equal(g.see('a', UK, '/2'), true);
  // 换对话那一下看错过一次（A 的图配上了 B 的号码）：不认准，回到 A 重新认，不会一直拒绝；认准以后再配上 B 就不要
  g.see('c', UK, '/9'); t += 15000;
  for (let i = 0; i < 4; i += 1) { assert.equal(g.see('c', DE, '/9'), false, '两个号码都出现过：这次打开里不再要'); t += 15000; }
  g.miss('c'); // 离开再点开
  assert.equal(g.see('c', DE, '/9'), false); t += 15000;
  assert.equal(g.see('c', DE, '/9'), true);
  assert.equal(g.see('c', UK, '/9'), false); t += 15000;
  assert.equal(g.see('c', UK, '/9'), false, '认准了的不改');
  assert.equal(g.see('c', DE, '/9'), false); t += 15000;
  assert.equal(g.see('c', DE, '/9'), true);
  // A 的图读到过一次，换到 B 后一直是旧图：读多少次都不给 B；B 自己的图到了照常认
  g.see('f', DE, '/7'); t += 15000;
  for (let i = 0; i < 4; i += 1) { assert.equal(g.see('f', UK, '/7'), false); t += 15000; }
  assert.equal(g.see('f', UK, '/6'), false); t += 15000;
  assert.equal(g.see('f', UK, '/6'), true);
  // 在另一个号里和别人对上了：两个号都重新认
  g.see('d', UK, '/8'); t += 5000; g.see('e', DE, '/8'); t += 5000;
  assert.equal(g.see('d', UK, '/8'), false);
  // 中间读到别的号码、别的图、断了：重来
  for (const between of [() => g.see('a', DE, '/1'), () => g.see('a', UK, '/3'), () => g.miss('a')]) {
    g.miss('a');
    g.see('a', UK, '/2');
    t += 15000;
    between();
    assert.equal(g.see('a', UK, '/2'), false);
    t += 10000;
    assert.equal(g.see('a', UK, '/2'), true);
  }
  // 另一个号不影响这个号
  g.miss('a'); g.see('a', DE, '/1'); t += 5000; g.see('b', UK, '/2'); t += 5000;
  assert.equal(g.see('a', DE, '/1'), true);
});

test('点开看了 10 秒以上才传，只传一次；带的东西对，图片用完清零', async () => {
  const h = harness();
  h.a.see('a', DE, url('de'));
  h.clock += 5000;
  h.a.see('a', DE, url('de'));
  await tick();
  assert.equal(h.asked.length + h.gets.length + h.sent.length, 0, '10 秒内再读到不算');
  h.clock += 10000;
  h.a.see('a', DE, url('de'));
  h.a.see('a', DE, url('de'));
  await tick();
  assert.deepEqual(h.asked, [DE]);
  assert.equal(h.gets.length, 1);
  assert.deepEqual([h.gets[0].id, h.gets[0].u, h.gets[0].o.redirect, h.gets[0].o.cache, h.gets[0].o.headers], ['a', url('de'), 'error', 'no-store', undefined], '走这个号的会话、不跟随跳转、不带 Origin');
  assert.ok(h.gets[0].o.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(h.sent[0]), ['v', 'peer', 'image']);
  assert.equal(h.sent[0].peer, DE);
  assert.ok(h.sent[0].image.startsWith('data:image/jpeg;base64,/9j/'));
  assert.ok(h.raws[0].every((x) => x === 0) && h.jpgs[0].every((x) => x === 0), '清零');
});

test('图还在加载、群、认不出号码、没有照片', async () => {
  const h = harness();
  // 同一个人中间一次图没加载好（null）：前面那次还算
  h.a.see('a', DE, url('de')); h.clock += 8000; h.a.see('a', DE, null); h.clock += 8000; h.a.see('a', DE, url('de'));
  await tick();
  assert.equal(h.sent.length, 1);
  // 中间点开过群、别人、默认图标、读不到：重来
  for (const between of [() => h.a.see('a', '', null), () => h.a.see('a', DE, null), () => h.a.see('a', UK, ''), () => h.a.miss('a')]) {
    h.a.see('a', UK, url('uk')); h.clock += 8000; between(); h.clock += 8000; h.a.see('a', UK, url('uk'));
    await tick();
    assert.equal(h.sent.length, 1);
    h.a.miss('a');
  }
  for (const bad of ['123', '0123456789', '1234567890123456', null, undefined]) { h.a.see('a', bad, url('x')); h.clock += 15000; h.a.see('a', bad, url('x')); }
  await tick();
  assert.equal(h.asked.length, 1, '号码不对的不问');
});

test('不是客户不下载，1 小时后才再问；现在不能问（wait）下次再来；存好 7 天', async () => {
  const h = harness();
  h.who = () => 'wait';
  await h.open(DE);
  h.who = () => 'no';
  await h.open(DE);
  assert.equal(h.asked.length, 2, 'wait 不记，下次再问');
  assert.equal(h.gets.length, 0);
  h.who = () => 'yes';
  h.clock += NOT_MS - 60000;
  await h.open(DE);
  assert.equal(h.gets.length, 0, '1 小时内不再问');
  h.clock += 60000;
  h.answer = () => reply(200, { ok: true, status: 'held' });
  await h.open(DE);
  assert.equal(h.sent.length, 1);
  await h.open(DE);
  assert.equal(h.sent.length, 1, 'held 也是 1 小时');
  h.clock += NOT_MS;
  h.answer = stored;
  await h.open(DE);
  assert.equal(h.sent.length, 2);
  h.clock += STORED_MS - 60000;
  await h.open(DE);
  assert.equal(h.sent.length, 2, '7 天内不再传');
  h.clock += 60000;
  await h.open(DE);
  assert.equal(h.sent.length, 3);
});

test('出错隔 1 小时、最多 3 次；429 按来财说的等；404 不再传', async () => {
  const bads = {
    '来财 500': (h) => { h.answer = () => reply(500, {}); },
    '来财 403': (h) => { h.answer = () => reply(403, { error: 'forbidden' }); },
    '连不上来财': (h) => { h.answer = () => { throw { kind: 'network' }; }; },
    '查客户出错': (h) => { h.who = () => 'error'; },
    '下载 403': (h) => { h.res = () => new Response('', { status: 403 }); },
    '下载断网': (h) => { h.res = () => { throw new TypeError('redirect'); }; },
    '太大': (h) => { h.res = () => new Response(Buffer.concat([JPG(), Buffer.alloc(DOWNLOAD_MAX)])); },
    '不是图片': (h) => { h.res = () => new Response('<html>not a picture</html>'); },
    '解不开': (h) => { h.a.deps.shrink = () => null; },
    '解图抛错': (h) => { h.a.deps.shrink = () => { throw new Error('x'); }; },
  };
  for (const [name, set] of Object.entries(bads)) {
    const h = harness();
    set(h);
    await h.open(DE);
    assert.equal(h.asked.length, 1, name);
    await h.open(DE);
    assert.equal(h.asked.length, 1, `${name}：1 小时内不再试`);
    for (let i = 0; i < 5; i += 1) { h.clock += FAIL_MS; await h.open(DE); }
    assert.equal(h.asked.length, 3, `${name}：一次运行最多 3 次`);
  }
  const h = harness();
  h.answer = () => reply(429, { error: 'rate_limited', retry_after_s: 600 });
  await h.open(DE);
  h.answer = stored;
  await h.open(UK);
  assert.equal(h.sent.length, 1, '等的时候谁都不传');
  h.clock += 600000;
  await h.open(DE);
  assert.equal(h.sent.length, 2, '到时间马上能传，不算出错');
  h.answer = () => reply(404, { error: 'not_found' });
  await h.open(UK);
  h.clock += STORED_MS;
  await h.open(UK);
  await h.open(DE);
  assert.equal(h.sent.length, 3, '来财还没有接口：这次运行不再传');
});

test('一次一张；锁屏、删号、退出登录时在排的不传', async () => {
  const h = harness();
  let open;
  let busy = 0;
  let most = 0;
  h.a.deps.fetch = async (id, u, o) => {
    h.gets.push(id); busy += 1; most = Math.max(most, busy);
    await new Promise((ok, bad) => { open = ok; o.signal.addEventListener('abort', () => bad(new Error('aborted'))); }).finally(() => { busy -= 1; });
    return new Response(JPG());
  };
  await h.open(DE, 'de', 'a');
  await h.open(UK, 'uk', 'b');
  await h.open(FR, 'fr', 'c');
  assert.deepEqual(h.gets, ['a'], '前一张没完不下下一张');
  h.a.clear('b'); // 删号
  open();
  await tick();
  assert.deepEqual(h.gets, ['a', 'c']);
  assert.equal(h.sent.length, 1);
  h.a.clear(); // 锁屏、退出登录：正在下的也停
  await tick();
  assert.equal(h.sent.length, 1);
  assert.equal(most, 1);
  assert.equal(h.a.fails.size, 0, '停下来不算出错');
  // 号不同步了：排着的不问也不下
  h.on = false;
  await h.open(UK, 'uk', 'b');
  assert.equal(h.asked.length, 2);
});

test('记录文件：看不出号码，重开还在，坏了从空的开始，最多 5000 条，换人登录清掉「不是客户」', async () => {
  const h = harness();
  await h.open(DE);
  h.who = () => 'no';
  await h.open(UK);
  h.a.flush();
  const raw = fs.readFileSync(h.file, 'utf8');
  for (const s of [DE, UK, 'whatsapp', 'SECRETSIG']) assert.ok(!raw.includes(s), s);
  const seen = Object.keys(JSON.parse(raw).seen);
  assert.equal(seen.length, 2);
  for (const alg of ['sha256', 'sha1', 'md5']) for (const s of [DE, `a|${DE}`, `+${DE}`]) assert.ok(!seen.includes(crypto.createHash(alg).update(s).digest('hex')), '不是直接拿号码算的散列');
  assert.ok(!raw.includes(h.a.records.key.toString('hex')), '钥匙不是明文');
  // 每次安装的钥匙不一样
  const other = harness();
  await other.open(DE);
  assert.ok(!seen.includes([...other.a.records.seen.keys()][0]));
  // 重开
  const again = harness({ file: h.file });
  await again.open(DE);
  await again.open(UK);
  assert.equal(again.asked.length, 0, '重开以后还记得');
  again.a.personChanged();
  await again.open(UK);
  await again.open(DE);
  assert.deepEqual(again.asked, [UK], '换了人：不是客户的重新问，存好的不用');
  // 坏文件
  for (const bad of ['', '{', '[]', 'null', '{"v":1}', '{"v":1,"key":"eA==","seen":{}}', JSON.stringify({ ...JSON.parse(raw), seen: null })]) {
    fs.writeFileSync(h.file, bad);
    const b = harness({ file: h.file });
    await b.open(DE);
    assert.equal(b.sent.length, 1, bad);
    b.a.flush();
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(h.file, 'utf8')).seen).length, 1);
  }
  // 读不出来（这里用文件夹代替）：不覆盖、不崩
  const dir = path.join(path.dirname(h.file), 'busy');
  fs.mkdirSync(dir);
  const busy = harness({ file: dir });
  await busy.open(DE);
  busy.a.flush();
  assert.equal(busy.sent.length, 1);
  assert.ok(fs.statSync(dir).isDirectory());
  // 上限
  const file = tmp();
  const r = new Records({ file, safeStorage: safe(), now: () => 5 });
  for (let i = 0; i < RECORD_MAX + 3; i += 1) r.put(String(4900000000 + i), true);
  r.flush();
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).seen).length, RECORD_MAX);
  assert.equal(r.due('4900000000'), true, '最早的先删');
  // 系统不能加密：只记在内存里
  const plain = harness({ safeStorage: safe(false) });
  await plain.open(DE);
  await plain.open(DE);
  plain.a.flush();
  assert.equal(plain.sent.length, 1);
  assert.ok(!fs.existsSync(plain.file));
});

test('日志：每个号每种情况一行，没有地址、号码', async () => {
  const h = harness();
  await h.open(DE); await h.open(UK);
  for (const s of ['', 'blob:', 'data:', 'https://static.whatsapp.net/x.png', 'https://evil.example/leak.png']) { h.a.see('a', FR, s); h.a.see('a', FR, s); }
  h.res = () => { throw new Error(url('leak')); };
  await h.open(FR);
  const kinds = h.logs.filter((l) => l.includes('页面给的是')).map((l) => l.split(' ').at(-1));
  assert.deepEqual(kinds, ['https', 'none', 'blob', 'data', 'host']);
  assert.equal(new Set(h.logs).size, h.logs.length);
  assert.ok(!/whatsapp\.net|evil|leak|SECRETSIG|\d{6,}/.test(h.logs.join('\n')), h.logs.join('\n'));
});

// main.js 的接线：上面的测试用的是替身，接口名写错、少接一处会照样通过，这里跑真的那一段
test('main.js 接线：接口名、会话、是不是客户、缩图、锁屏和换人', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const from = src.indexOf('avatars = new AvatarSync({');
  const to = src.indexOf('\n  });', from) + 6;
  assert.ok(from > 0 && to > from);
  const seen = {};
  const ctx = {
    AvatarSync: class { constructor(d) { this.deps = d; } }, AVATAR_SHRINK: SHRINK, avatars: null, path, safeStorage: {}, nativeImage: { n: 1 }, locked: false,
    app: { getPath: (k) => `/${k}` },
    findAcc: (id) => ({ id }), crmOn: (acc) => acc.id === 'a',
    crmIpc: { customerState: (peer) => `state ${peer}` },
    session: { fromPartition: (p) => ({ fetch: (u, o) => [p, u, o] }) },
    makeShrink: (img, opts) => { seen.shrink = [img, opts]; return () => null; },
    translator: { callCloud: (...a) => a },
  };
  require('vm').runInNewContext(src.slice(from, to), ctx);
  const d = ctx.avatars.deps;
  assert.equal(d.file, path.join('/userData', 'avatar-sent.json'));
  assert.deepEqual(seen.shrink, [ctx.nativeImage, SHRINK]);
  assert.deepEqual([d.on('a'), d.on('b')], [true, false]);
  ctx.locked = true;
  assert.equal(d.on('a'), false, '锁屏时不传');
  assert.equal(d.isCustomer(DE), `state ${DE}`);
  ctx.crmIpc = null;
  assert.equal(d.isCustomer(DE), 'wait');
  assert.deepEqual([...d.fetch('a', 'u', 1)], ['persist:wa-a', 'u', 1]);
  const [route, body, signal, opts] = d.call({ v: 1 }, 'sig');
  assert.deepEqual([route, body, signal, opts.max], ['customers/avatar', { v: 1 }, 'sig', 16 * 1024]);
  // 该停的地方都停：按函数看，挪了位置要跟着改
  const part = (a, b) => { const i = src.indexOf(a); assert.ok(i > 0, a); const j = src.indexOf(b, i + a.length); assert.ok(j > i, b); return src.slice(i, j); };
  assert.match(part('function setLocked(', '\n}'), /if \(on[^\n]*avatars\?\.clear\(\)/);
  assert.match(part('async function removeAccount(', '\n}'), /avatars\?\.clear\(id\)/);
  assert.match(part('async function checkLoginLock(', '\n}'), /avatars\?\.clear\(\)/);
  assert.match(part('personChanged: () => {', '\n      },'), /avatars\?\.personChanged\(\)/);
  assert.match(part('onTokenGone: () => {', '\n      },'), /avatars\?\.clear\(\)/);
  assert.match(part("handleShell('team:logout'", '\n});'), /avatars\?\.clear\(\)/);
  assert.match(part('function flushAll(', '\n}'), /avatars: \(\) => avatars\?\.flush\(\)/);
});
