// 跑 AI 脚本的地方（src/mcp/sandbox.js）的自检，在 Electron 里用真的隐藏网页跑：
//   脚本里只有 wa.xxx 和 console.log；没有 Node、文件、网络，页面跳不走、弹不出窗口；
//   死循环、超时、按停止、占满内存都只影响它自己；连着跑接着用同一个空白网页，停手后关掉；开一次够快。
// 运行：xvfb-run -a npx electron --no-sandbox scripts/check-mcp-sandbox.js
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { app, webContents, BrowserWindow, WebContentsView } = require('electron');

let failures = 0;
const say = (s) => fs.writeSync(2, `${s}\n`); // app.exit 时 stdout 可能丢，写 stderr
const check = (ok, text) => { say(`${ok ? '通过' : '失败'}：${text}`); if (!ok) failures += 1; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

async function main() {
  const { createSandbox } = require('../src/mcp/sandbox');
  const box = createSandbox({ uiDir: path.join(__dirname, '..', 'src', 'mcp') });
  const calls = [];
  const call = async (name, args) => { calls.push([name, args]); if (name === 'fail') throw new Error('没有这个对话'); if (name === 'slow') await wait(100); if (name === 'note') return `note ${args[0]}`; if (name === 'rows') return [{ chat: 'Anna', last: [{ text: 'Hi' }], tags: ['VIP'] }, { chat: 'Lukas', last: [{ text: 'Yo' }] }]; return { name, args }; };
  const logs = [];
  const run = (src, o = {}) => box.run(src, { call, log: (t) => logs.push(t), timeoutMs: 5000, ...o });
  const err = async (p) => { try { return `没报错：${await p}`; } catch (e) { return e.message; } };

  check(await run('1 + 1') === '2' && await run('return "a"') === 'a' && await run('```js\nreturn [{ a: 1 }, { a: 2 }]\n```') === '每行依次是：a\n1\n2', '表达式、带 return 的几行、带代码块记号的都能跑；列表一行一个');
  check(await run('const r = await wa.chats("Sales DE", { unread: true }); console.log("n", 1, r.name); return r.args') === '["Sales DE",{"unread":true}]' && logs.join() === 'n 1 chats' && calls[0][0] === 'chats', 'wa.xxx 走主进程，console.log 收得到');
  const miss = [];
  check(await run('const r = await wa.rows(); r[0].extra = 1; return [r.length, r[0].chat, r[0].extra, r[0].title, r[1].tags, r.map((x) => x.last.at(-1).text), { ...r[1] }.chat, typeof r.list].join()', { missed: (l) => miss.push(...l) }) === '2,Anna,1,,,Hi,Yo,Lukas,undefined'
    && JSON.stringify(miss.map((m) => `${m.name}.${m.key}`)) === '["rows.title","rows.list"]' && miss[0].have.join() === 'chat,last,tags', `主进程给的结果照常能用，读了没有的字段会记下来（${JSON.stringify(miss)}）`);
  const own = [];
  check(await run(`const r = await wa.rows(); r.find((x) => x.chat === 'Lukas').done = true; for (const x of r) x.n = (x.n || 0) + 1; r.push({ chat: 'Eva' }); r.total = 3;
    return [r.filter((x) => x.done).map((x) => x.chat), r.map((x) => x.n || 0), r.length, r.total, r[0].title].join()`, { missed: (l) => own.push(...l) }) === 'Lukas,1,1,0,3,3,'
    && JSON.stringify(own.map((m) => [m.key, m.have.join()])) === '[["title","chat,last,tags"]]', `脚本自己加的字段不算记错，别的照记（${JSON.stringify(own)}）`);
  const same = await run(`const r = await wa.rows(); const [a] = r; const done = new Set([a]); const at = new Map(r.map((x, i) => [x, i])); r.sort((x, y) => (x.chat < y.chat ? 1 : -1));
    const kept = r.filter((x) => !done.has(x)).map((x) => x.chat); r.reverse(); r.reverse();
    return [r.map((x) => x.chat), r.indexOf(a), r.includes(a), at.get(r[0]), kept, structuredClone(r)[1].last[0].text, Object.freeze(r)[1] === Object.freeze(a), r instanceof Array, a instanceof Object, a.constructor === Object].join()`);
  check(same === 'Lukas,Anna,1,true,1,Lukas,Hi,true,true,true,true', `给的结果就是普通的对象：排过序再用 Set、Map、indexOf 找，还是同一个；能复制、能冻结（${same}）`);
  const lines = [];
  const lazy = await run(`const out = [wa.rows().length, wa.rows().map((x) => x.chat).join('+'), wa.rows()[1].chat, [...wa.rows()].length, wa.rows().some((x) => x.chat === 'Eva'), JSON.stringify(wa.rows()).length > 20, [].concat(wa.rows()).length, Object.keys(wa.rows()[0]).length, 'a' + wa.slow(1).args, wa.slow(2).args[0] + 1, 'chat' in { ...wa.rows()[0] }];
    for (const r of wa.rows()) out.push(r.chat);
    wa.rows().forEach((r) => out.push(r.chat)); const r = wa.rows(); out.push(r[0] === r[0], (await r)[0] === r[0]); return out.join()`, { log: (x) => lines.push(x) });
  check(lazy === '2,Anna+Lukas,Lukas,2,false,true,2,3,a1,3,true,Anna,Lukas,Anna,Lukas,true,true' && !lines.length, `忘了 await 直接用结果：停下来等到结果，照样对（${lazy}）`);
  check(await err(run('return wa.fail().length')) === '没有这个对话' && await run('try { return wa.fail().length } catch (e) { return "接住了" + e.message }') === '接住了没有这个对话', '忘了 await 的也报原来的错，能自己接住');
  const many = await run('const all = Array.from({ length: 200 }, (_, i) => wa.slow(i)); return all[199].args[0] + 1');
  check(many === '200', '排队排着的，用到时先去做，不会卡死');
  check(await run('const r = await wa.chats(account, page); return r.args') === '[null,null]' && await run('const page = 1; const account = 2; return page + account') === '3', '照着说明把参数名抄进来的当没写；脚本自己叫这个名字也行');
  check(await run("await wa.chats('Sales DE', @12); return (await wa.chats({ target: @m3 })).args[0].target") === '@m3', '编号忘了加引号：补上再跑');
  check(await run("const t = 'See (@15), ok'; return JSON.stringify([t, (await wa.chats('Sales DE', @12)).args])") === JSON.stringify(['See (@15), ok', ['Sales DE', '@12']]), '补引号时不改引号里的字');
  const odd = [
    ["return JSON.stringify((await wa.chats(query: 'Marie (VIP), a: b')).args)", [{ query: 'Marie (VIP), a: b' }]],
    ["return JSON.stringify({ x: (await wa.chats(['MOQ', 'min'], account: 'Sales DE', limit=100)).args }.x)", [['MOQ', 'min'], { account: 'Sales DE', limit: 100 }]],
    ["const n = 2; return JSON.stringify((await wa.chats(n > 1 ? 'a' : 'b', chat: `x=${n}, y: 1`, list=[1, 2])).args)", ['a', { chat: 'x=2, y: 1', list: [1, 2] }]],
  ];
  const wrong = [];
  for (const [src, want] of odd) { const got = await run(src).catch((e) => e.message); if (got !== JSON.stringify(want)) wrong.push(`${src} -> ${got}`); }
  check(!wrong.length, `参数写成 名字: 值、名字=值：当成一组参数（${wrong.join('；') || '3 种'}）`);
  const inner = await run('const out = []; [1, 2].forEach((i) => { const r = await wa.slow(i); out.push(r.args[0]); }); return [...out, ...[3, 4].filter((i) => (await wa.slow(i)).args[0] > 3)]');
  check(inner === '[1,2,4]' && /await is only valid/.test(await err(run('[1].forEach((i) => { await fetch(i); })'))), `不是 async 的函数里写了 await wa.xxx：照样按顺序等（${inner}）`);
  check(await run('await wa.slow(1); await wa.slow(2);') === '{"name":"slow","args":[2]}' && await run('wa.slow(1); wa.slow(2);') === '{"name":"slow","args":[2]}' && await run('await wa.slow(1); console.log("a");') === undefined, '忘了 return：给最后一步的结果；打印过的不给');
  const said = async (src) => { const out = []; const v = await run(src, { log: (t) => out.push(t) }); return [out.join(), String(v).slice(0, 200)]; };
  const lost = [await said("return (await wa.rows()).find((x) => x.chat === 'Nobody')"), await said("for (const c of ['Anna', 'Lukas']) await wa.note(c)"), await said("await wa.note('Anna');\nconst done = 1;"), await said("return 'ok'")];
  check(/没有返回东西（忘了 return，或者要找的没找到），下面只是最后一步 wa\.rows 的结果/.test(lost[0][0]) && /Anna/.test(lost[0][1]) && /最后一步 wa\.note 的结果/.test(lost[1][0]) && lost[1][1] === 'note Lukas' && !lost[2][0] && lost[2][1] === 'note Anna' && !lost[3][0], `没有返回东西、拿最后一步顶上的：说明（${lost[0][0]}）`);
  const each = await run('const out = []; [1, 2, 3].forEach(async (i) => { await wa.slow(i); out.push((await wa.slow(i)).args[0]); }); return out', { log: (x) => lines.push(x) });
  const each2 = await run('let s = ""; [1, 2, 3].forEach(async (i) => { s += (await wa.slow(i)).args[0]; }); return s', { log: (x) => lines.push(x) });
  check(each === '[1,2,3]' && each2 === '' && lines.length === 2 && /改用 for…of/.test(lines[1]), `forEach 里的 async：等它们做完再给，返回得太早的说清楚（${each}）`);
  check(await err(run('wa.fail(); return 1')) === '没有这个对话' && await run('try { await Promise.all([wa.slow(1), wa.fail()]) } catch {} const p = wa.fail(); await wa.slow(3); try { await p } catch {} return 1') === '1', '没写 await 的那一步出错也报出来；自己接住的不报');
  check(await run('return [1, 2].map(async (i) => { await wa.slow(i); return { i }; })') === '每行依次是：i\n1\n2', 'return 一串没等完的，等完再给');
  check(await err(run('await wa.fail()')) === '没有这个对话', '函数报的错原样给出来');
  check(await run('try { await wa.fail(); } catch (e) { return "接住了：" + e.message; }') === '接住了：没有这个对话', '脚本里能自己接住错误');
  check(/第 2 行/.test(await err(run('const a = 1;\nconst b = ;\nreturn a;'))), '语法错误写明第几行');
  check(await err(run('null.x')).then((m) => /null/.test(m)), '运行时出错给出原因');
  const t0 = Date.now();
  await run('return Promise.all([1,2,3,4,5,6,7,8].map((i) => wa.slow(i)))');
  check(Date.now() - t0 < 900, `Promise.all 是同时跑的（${Date.now() - t0} 毫秒）`);

  // ---------- 碰不到外面 ----------
  let hits = 0;
  const srv = http.createServer((_q, s) => { hits += 1; s.end('x'); });
  await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${srv.address().port}/`;
  check(await run('return [typeof require, typeof process, typeof module, typeof electron, typeof Buffer].join()') === 'undefined,undefined,undefined,undefined,undefined', '没有 Node');
  const got = await run(`const out = [];
    try { await fetch(${JSON.stringify(url)}); out.push('fetch'); } catch {}
    await new Promise((r) => { const i = new Image(); i.onload = i.onerror = r; i.src = ${JSON.stringify(url)}; setTimeout(r, 300); });
    try { new WebSocket(${JSON.stringify(url.replace('http', 'ws'))}); } catch {}
    try { navigator.sendBeacon(${JSON.stringify(url)}, 'x'); } catch {}
    const s = document.createElement('script'); s.src = ${JSON.stringify(url)}; document.head?.append(s);
    const f = document.createElement('iframe'); f.src = ${JSON.stringify(url)}; document.documentElement.append(f);
    try { out.push(window.open(${JSON.stringify(url)}) ? 'open' : ''); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    return out.join('');`);
  await err(run(`location.href = ${JSON.stringify(url)}; await new Promise((r) => setTimeout(r, 300)); return 'ok'`));
  check(hits === 0 && got === '', `联不了网：fetch、图片、WebSocket、beacon、script、iframe、开窗口、跳转都不行（收到 ${hits} 个请求）`);
  let calls2 = 0;
  const relay = net.createServer((c) => { calls2 += 1; c.on('error', () => {}); c.on('data', () => c.destroy()); });
  await new Promise((r) => { relay.listen(0, '127.0.0.1', r); });
  const viaRtc = (host) => run(`const pc = new RTCPeerConnection({ iceTransportPolicy: 'relay', iceServers: [{ urls: 'turn:${host}:${relay.address().port}?transport=tcp', username: 'hello', credential: 'x' }] });
    pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer()); await new Promise((r) => setTimeout(r, 1200)); pc.close(); return 1`);
  await err(viaRtc('127.0.0.1'));
  await err(viaRtc('localhost'));
  relay.close();
  check(calls2 === 0, `视频通话的连接方式也出不去（收到 ${calls2} 个连接）`);
  check(/disabled inside/.test(await err(run('localStorage.setItem("a", "b"); return "写进去了"'))), '存不了东西');
  await run('window.keep = 1; return 1');
  check(await run('return typeof window.keep') === 'undefined', '每次都是新的，变量不会留到下一次');

  // ---------- 乱来的脚本拖不垮主进程 ----------
  let worst = 0;
  let last = Date.now();
  const beat = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 20);
  const calm = async (what, src, o = {}) => {
    worst = 0; last = Date.now();
    const mem = process.memoryUsage().rss;
    const from = Date.now();
    const m = await err(run(src, { timeoutMs: 2000, ...o }));
    const took = Date.now() - from;
    await wait(50);
    const more = Math.round((process.memoryUsage().rss - mem) / 1048576);
    check(worst < 500 && took < 3000 && more < 200, `${what}：主进程最多卡 ${worst} 毫秒，内存多 ${more} MB，${took} 毫秒停下（${String(m).slice(0, 40)}）`);
  };
  logs.length = 0;
  await calm('不停地打印', "for (;;) console.log('checking', 1)");
  check(logs.length <= 2001 && /后面的没给/.test(logs.at(-1)), `打印到上限就不再送出来，最后写明没给全（${logs.length} 行）`);
  await calm('一次打印几百兆', "console.log('x'.repeat(3e8)); return 1");
  let busy = 0;
  let most = 0;
  let total = 0;
  await calm('不等结果，不停地调用', "for (;;) wa.chats()", { call: async () => { total += 1; busy += 1; most = Math.max(most, busy); await wait(20); busy -= 1; return 1; } });
  check(/前面加 await/.test(await err(run('for (;;) wa.chats()'))), '不等结果的调用堆太多：停下来，告诉 AI 要加 await');
  check(most <= 64, `同时进行的调用不超过 64 个（最多 ${most} 个，一共 ${total} 次）`);
  await calm('参数特别大', "await wa.chats('x'.repeat(3e8))");
  await calm('返回几百兆', "return 'x'.repeat(3e8)");
  clearInterval(beat);
  check(await run('return (await Promise.all(Array.from({ length: 300 }, (_, i) => wa.chats(i)))).length') === '300', '一次调用 300 个也都等得到结果');

  // ---------- 停得下来 ----------
  const count = () => webContents.getAllWebContents().length;
  let t = Date.now();
  check(/跑了 1 秒还没完/.test(await err(run('while (true) {}', { timeoutMs: 1000 }))) && Date.now() - t < 1500, `死循环：到时间就停（${Date.now() - t} 毫秒）`);
  t = Date.now();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  check(await err(run('while (true) {}', { signal: ac.signal })) === '已停止' && Date.now() - t < 700, '按停止：马上停');
  check(await err(run('return 1', { signal: AbortSignal.abort() })) === '已停止', '开始前就停了的不跑');
  await wait(300);
  check(count() === 0, `没跑完就停的不留网页（${count()} 个）`);
  t = Date.now();
  const other = run('while (true) {}', { timeoutMs: 1500 }).catch(() => {});
  await wait(100);
  t = Date.now();
  await run('return 1');
  check(Date.now() - t < 700, `一段卡死不影响另一段（${Date.now() - t} 毫秒）`);
  await other;
  const alive = (pid) => { try { process.kill(pid, 0); return !/ Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  let pid = 0;
  const pidNow = () => webContents.getAllWebContents().map((c) => !c.isDestroyed() && c.getOSProcessId()).find(Boolean) || 0;
  await run('await wa.pid(); setTimeout(() => { while (true) {} }, 0); return 1', { call: async () => { pid = pidNow(); } });
  t = Date.now();
  await run('return 1');
  const after = Date.now() - t;
  // 进程多久才没，不算进下一段的时间：GitHub 的机器上，被结束的进程过两秒多才消失（多半是系统在写崩溃转储），下一段不用等它
  for (let i = 0; i < 100 && alive(pid); i += 1) await wait(100);
  check(pid > 0 && !alive(pid) && after < 1500, `结果给出来以后还在后台转圈的，不耽误下一段（${after} 毫秒），一样结束，不留进程（${Date.now() - t} 毫秒后没了）`);

  // ---------- 连着跑的接着用同一个网页，互不相干 ----------
  await run('return 1');
  pid = pidNow();
  const late = [];
  const next = [];
  await run('window.name = "x"; window.keep = 1; Array.prototype.keep = 1; onbeforeunload = () => "x"; setInterval(() => wa.late(), 1); (async () => { for (;;) await wa.late(); })(); await wa.slow(); return 1', { call: async (n) => { late.push(n); if (n === 'slow') await wait(60); } });
  const had = late.length;
  const clean = await run('const a = [window.name, typeof window.keep, typeof [].keep, history.length].join(); await wa.slow(); return a', { call: async (n) => { next.push(n); await wait(60); } });
  check(had > 1 && next.join() === 'slow' && late.length <= had + 64 && clean === ',undefined,undefined,1', `上一段留下的变量、定时器、没做完的调用，到不了下一段（${clean}，下一段收到 ${next.join()}）`);
  await Promise.all([1, 2, 3].map((i) => run(`await wa.slow(${i}); return ${i}`)));
  await wait(300);
  check(alive(pid) && count() === 1, `连着跑一直用同一个进程；几段同时跑，跑完也只留一个（${count()} 个）`);
  const quick = createSandbox({ uiDir: path.join(__dirname, '..', 'src', 'mcp'), keepMs: 400 });
  await quick.run('return 1', { call, log: () => {}, timeoutMs: 5000 });
  await wait(200);
  const two = count();
  await wait(700);
  check(two === 2 && count() === 1, '停手一会儿就关掉');
  process.kill(pid, 'SIGKILL');
  await wait(200);
  check(count() === 0 && await run('return 5') === '5', '留着的那个自己退出了：换一个新的，照常跑');

  // ---------- 不抢键盘焦点：用户正在打字时 AI 在跑 ----------
  const w = new BrowserWindow({ show: true, width: 600, height: 400 });
  await w.loadURL('data:text/html,<input autofocus>');
  w.focus(); w.webContents.focus();
  await w.webContents.executeJavaScript("document.querySelector('input').focus()");
  await wait(200);
  let blurs = 0;
  w.webContents.on('blur', () => { blurs += 1; });
  for (let i = 0; i < 3; i += 1) await run('return wa.chats()');
  await wait(200);
  const kept = blurs === 0 && w.webContents.isFocused() && await w.webContents.executeJavaScript('document.hasFocus()');
  // 对照：放进窗口里的隐藏页面加载时确实会抢（说明这个检查测得出来）
  const v = new WebContentsView();
  w.contentView.addChildView(v); v.setVisible(false);
  await v.webContents.loadURL('data:text/html,x');
  await wait(200);
  check(kept, `不抢用户正在打字的输入框的焦点（对照：放进窗口的隐藏页面${blurs ? '会' : '不会'}抢）`);
  v.webContents.close(); w.destroy();

  // ---------- 快不快 ----------
  const times = [];
  for (let i = 0; i < 8; i += 1) { t = Date.now(); await run('return wa.chats()'); times.push(Date.now() - t); }
  times.sort((a, b) => a - b);
  check(times[0] < 300, `开一次跑一小段：最快 ${times[0]} 毫秒，中间值 ${times[4]} 毫秒`);
  const big = await run('return "x".repeat(200000)');
  check(big.length === 200000, '大的结果也传得回来');
  srv.close();
  box.dispose();
}

app.whenReady().then(main).then(() => {
  say(failures ? `\n${failures} 项失败` : '\nAI 脚本运行环境自检全部通过');
  app.exit(failures ? 1 : 0);
}, (e) => { say(String(e && e.stack)); app.exit(1); });
