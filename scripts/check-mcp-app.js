// 自检：用真的软件走一遍「连接 AI 软件」到 AI 读聊天、动手（fixtures/mcp-app.js：本机仿的 web.whatsapp.com，两个号）。
// 像用户那样：打开设置窗，点 AGY、Codex 的「连接」，再照写进它们配置里的命令启动桥接，和 AGY、Codex 启动它的方式一样。查：
//   没装 AGY 时说明；点「连接」只问一次；配置里的命令真的能用；「谁没回」一次答完，两个号都有，没点开对话、没标已读、没动页面；
//   act 能切账号、打开对话、在几个对话里各放一条草稿；send 给两个号的 3 个客户各发一条，都发给对的人，写错人时一条都不发；
//   operate 能进软件的每一页、点账号菜单，看得到从没点开过的号；删除账号要用户自己确认；顶部写着谁在操作，点「停止」马上停；
//   没点「连接」的 AI 软件被拒绝后读不到；锁屏后读不到，解锁接着能用；
//   软件重启后不用再允许；软件关着时说明要先打开；在设置里断开后配置里拿掉、读不到。
// 用法：xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/check-mcp-app.js
const fs = require('fs');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { openApp, sleep } = require('./fixtures/mcp-app');

let failures = 0;
const check = (ok, t) => { console.log(`${ok ? '通过' : '失败'}：${t}`); if (!ok) failures += 1; };
const text = (r) => r.content.map((c) => c.text).join('\n');

const DE = [
  { name: 'Anna Müller', phone: '4915111110001', unread: 2, msgs: [{ min: 300, me: true, body: 'Here is our price list.' }, { min: 95, body: 'Thanks! Do you ship to Berlin?' }, { min: 90, body: 'And how long does it take?' }] },
  { name: 'Lukas Weber', phone: '4915111110002', msgs: [{ min: 400, body: 'Hello' }, { min: 380, me: true, body: 'Hi Lukas, catalog attached.' }] },
  { name: 'Emma Schneider', phone: '4915111110003', msgs: [{ min: 500, body: 'Can I get a discount for 50 trays?' }] },
  // 都回过了，排在后面：要翻列表才看得见
  ...Array.from({ length: 40 }, (_, i) => ({ name: `Customer ${i}`, phone: `49151222200${String(i).padStart(2, '0')}`, msgs: [{ min: 1000 + i, me: true, body: 'Thanks!' }] })),
];
const FR = [
  { name: 'Camille Laurent', phone: '33612340001', unread: 1, msgs: [{ min: 40, body: 'Bonjour, vous avez des échantillons ?' }] },
  { name: 'Hugo Martin', phone: '33612340002', msgs: [{ min: 700, me: true, body: 'Merci, à bientôt.' }] },
];

async function main() {
  const app = await openApp({ accounts: [{ id: '1', name: 'Sales DE', chats: DE }, { id: '2', name: 'Sales FR', chats: FR }] });
  const clients = [];
  // 照配置里写的命令启动，和 AI 软件一样
  const connect = async (cfg, name) => {
    const c = new Client({ name, version: '1.0.0' });
    await c.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args, env: { PATH: process.env.PATH, HOME: app.home, ...cfg.env }, stderr: 'ignore' }));
    clients.push(c);
    return c;
  };
  const look = (c, args = {}) => c.callTool({ name: 'look', arguments: args });
  const act = (c, script) => c.callTool({ name: 'act', arguments: { script } });
  const operate = (c, script) => c.callTool({ name: 'operate', arguments: { script } });
  const send = (c, messages) => c.callTool({ name: 'send', arguments: { messages } });
  try {
    let shell = await app.page('shell/index.html');
    await app.until(async () => (await Promise.all((await app.pages('web.whatsapp.com')).map((p) => p.evaluate('document.readyState').finally(p.close)))).every((s) => s === 'complete'));
    await shell.evaluate('window.wa.mcpOpen()');
    let set = await app.page('mcp/settings.html');
    const row = (id) => `[...document.querySelectorAll('.row')].find((x) => x.querySelector('.name')?.textContent.toLowerCase() === '${id}')`;
    const rowText = (id) => set.evaluate(`${row(id)}?.innerText || ''`);
    const press = (id) => set.evaluate(`${row(id)}.querySelector('button').click()`);
    await app.until(() => rowText('agy'), 5000);

    // ---------- 连接 ----------
    await press('agy');
    check(!!await app.until(async () => /没找到 AGY/.test(await rowText('agy')), 5000), '电脑上没有 AGY：在那一行说明');
    fs.mkdirSync(path.join(app.home, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(app.home, '.codex'), { recursive: true });
    await press('agy');
    check(!!await app.until(async () => /断开/.test(await rowText('agy')), 8000), '点「连接」：AGY 连接好，按钮变成「断开」');
    await press('codex');
    check(!!await app.until(async () => /断开/.test(await rowText('codex')), 8000), '点「连接」：Codex 连接好');
    const asked = app.asked();
    check(asked.length === 2 && asked.every((a) => /使用 WAswitch 吗/.test(a.message) && a.fromSettings && a.buttons.join() === '拒绝,允许'), `每个 AI 软件问一次，从设置窗里问，没装的不问（${asked.map((a) => a.message).join(' ')}）`);
    let n = asked.length;
    const agyCfg = JSON.parse(fs.readFileSync(path.join(app.home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers.waswitch;
    const toml = fs.readFileSync(path.join(app.home, '.codex', 'config.toml'), 'utf8');
    const codexEnv = Object.fromEntries([...toml.matchAll(/^(\w+)\s*=\s*"([^"]*)"$/gm)].map((m) => [m[1], JSON.parse(`"${m[2]}"`)]));
    const codexCfg = { command: JSON.parse(/^command = (".*")$/m.exec(toml)[1]), args: JSON.parse(/^args = (\[.*\])$/m.exec(toml)[1]), env: { ELECTRON_RUN_AS_NODE: codexEnv.ELECTRON_RUN_AS_NODE, WASWITCH_TOKEN_FILE: codexEnv.WASWITCH_TOKEN_FILE, WASWITCH_CLIENT: codexEnv.WASWITCH_CLIENT } };

    // ---------- 「谁没回」一次答完 ----------
    const agy = await connect(agyCfg, 'agy');
    const pages0 = app.hits.length;
    let t = Date.now();
    let r = await look(agy);
    const first = Date.now() - t;
    const over = text(r);
    check(!r.isError && ['Anna Müller', 'Emma Schneider', 'Camille Laurent'].every((x) => over.includes(x)) && !/Lukas Weber|Hugo Martin/.test(over), `AGY 问一次就看到两个号没回的 3 个客户，回过的不列（第一次 ${first} 毫秒）`);
    check(/Do you ship to Berlin/.test(over) && /And how long does it take/.test(over) && /Here is our price list/.test(over), '带着最近几条消息，含自己发的');
    t = Date.now();
    await look(agy);
    check(Date.now() - t < 1500, `再问一次 ${Date.now() - t} 毫秒`);
    const wa = await app.pages('web.whatsapp.com');
    const touched = (await Promise.all(wa.map((p) => p.evaluate('window.__touched')))).flat().filter((x) => !/^DOM/.test(x));
    check(!touched.length && app.hits.length === pages0 && (await Promise.all(wa.map((p) => p.evaluate("!document.querySelector('#main')")))).every(Boolean), `没点开对话、没标已读、没点没滚、没重新打开页面（${touched.join('、') || '什么都没碰'}）`);
    for (const p of wa) p.close();
    check(app.asked().length === n, '允许过了，用的时候不再问');

    // ---------- 动手 ----------
    const codex = await connect(codexCfg, 'codex-mcp-client');
    r = await act(codex, "const a = await wa.accounts(); const b = await wa.show('Sales FR'); return [a.length, b]");
    check(!r.isError && /已切到「Sales FR」/.test(text(r)), `Codex 能切账号：${text(r).split('\n').slice(0, 2).join(' ')}`);
    r = await act(codex, "return wa.open('Sales DE', 'Emma Schneider')");
    check(!r.isError && /已在「Sales DE」打开/.test(text(r)) && app.hits.length === pages0, `Codex 能按名字打开对话，页面不用重新加载：${text(r).split('\n')[0]}`);
    if (app.hits.length !== pages0) console.log(`  多打开的页面：${JSON.stringify(app.hits.slice(pages0))}\n  软件的日志：\n${app.log.split('\n').slice(-40).join('\n')}`);
    r = await look(codex, { script: "return (await wa.messages('Sales DE', 'Emma Schneider')).map((m) => m.text)" });
    check(/discount for 50 trays/.test(text(r)), '打开以后接着读得到');

    r = await act(codex, "for (const [c, t] of [['Anna Müller', 'Hi Anna, yes, we ship to Berlin.'], ['Lukas Weber', 'Hi Lukas, any questions about the catalog?'], ['Emma Schneider', 'Hi Emma, 5% for 50 trays.']]) await wa.draft('Sales DE', c, t)");
    const [de, fr] = await Promise.all((await app.pages('web.whatsapp.com')).map(async (p) => [p, await p.evaluate("document.body.innerText.includes('Camille')")])).then((l) => (l[0][1] ? [l[1][0], l[0][0]] : [l[0][0], l[1][0]]));
    const drafts = await de.evaluate('window.__drafts()');
    check(!r.isError && [...drafts].sort().join('|') === 'Anna Müller: Hi Anna, yes, we ship to Berlin.|Emma Schneider: Hi Emma, 5% for 50 trays.|Lukas Weber: Hi Lukas, any questions about the catalog?' && !app.sent.length, `一次放好 3 条草稿，各在各的对话里，没有发出去（${drafts.join('；')}）`);

    // ---------- 发消息 ----------
    r = await send(codex, [{ account: 'Sales DE', chat: 'Anna Müller', text: 'Hi Anna, yes.' }, { account: 'Sales DE', chat: 'Camille Laurent', text: 'Bonjour' }]);
    check(r.isError && !app.sent.length, `有一条写错了人：一条都不发（${text(r).split('\n')[0]}）`);
    t = Date.now();
    r = await send(codex, [
      { account: 'Sales DE', chat: 'Anna Müller', text: 'Hi Anna, yes, we ship to Berlin.' },
      { account: 'Sales FR', chat: '+33 6 12 34 00 01', text: 'Bonjour Camille, oui, bien sûr.\nQuelle adresse ?' },
      { account: 'Sales DE', chat: 'Emma Schneider', text: 'Hi Emma, 5% for 50 trays.' },
    ]);
    const got = app.sent.map((m) => `${m.from}>${m.to}:${m.body}`).sort();
    check(!r.isError && got.join('|') === ['Sales DE>Anna Müller:Hi Anna, yes, we ship to Berlin.', 'Sales DE>Emma Schneider:Hi Emma, 5% for 50 trays.', 'Sales FR>Camille Laurent:Bonjour Camille, oui, bien sûr.\nQuelle adresse ?'].join('|'), `给两个号的 3 个客户各发一条，都发给对的人，一字不差（${Date.now() - t} 毫秒；${got.join('；')}）`);
    r = await look(codex, { script: "return (await wa.waiting()).map((w) => w.chat)" });
    check(!/Anna|Emma|Camille/.test(text(r).split('完成：')[0]), '回过的客户不再列在「没回」里');

    // 屏幕上开着的是 Sales FR。没聊过的号码要重新加载页面才打得开；做到一半用户又切了号：两种时候页面都不能睡着，睡着的页面点了没反应
    let from = app.sent.length;
    r = await send(codex, [{ account: 'Sales DE', chat: '+49 160 5550101', text: 'Hi, our catalog.' }, { account: 'Sales DE', chat: '+49 160 5550102', text: 'Hi, our price list.' }]);
    check(!r.isError && app.sent.slice(from).map((m) => `${m.from}>${m.body}`).join('|') === 'Sales DE>Hi, our catalog.|Sales DE>Hi, our price list.', `不在屏幕上的号，给两个没聊过的号码也发得出去（${text(r).split('\n').slice(0, 2).join('；')}）`);
    from = app.sent.length;
    const loads = app.hits.length;
    await shell.evaluate("window.wa.switchTo('1')");
    await sleep(500);
    const going = send(codex, ['Customer 20', 'Customer 30', 'Customer 38'].map((c) => ({ account: 'Sales DE', chat: c, text: `Hi ${c}` })));
    for (const id of ['2', '1', '2']) { await sleep(id === '1' ? 1500 : 150); await shell.evaluate(`window.wa.switchTo('${id}')`); }
    r = await going;
    check(!r.isError && app.sent.slice(from).map((m) => m.to).join('、') === 'Customer 20、Customer 30、Customer 38' && app.hits.length === loads, `要翻列表才看得见的 3 个客户，发到一半用户切走、切回、再切走：都发出去，不重新加载页面（重新加载 ${app.hits.length - loads} 次；${text(r).split('\n').slice(0, 3).join('；')}）`);

    // 发「WAswitch 资料」里的图片：不在屏幕上的号也能发
    const shelf = path.join(app.home, 'WAswitch 资料'); // 没设过「文档」文件夹时，Linux 上就是主目录
    fs.mkdirSync(shelf, { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'assets', 'badge.png'), path.join(shelf, 'Volume lashes.png'));
    from = app.sent.length;
    r = await look(codex, { script: 'return wa.files()' });
    check(/Volume lashes\.png/.test(text(r)), `看得到「WAswitch 资料」里有什么：${text(r).split('\n')[0]}`);
    r = await send(codex, [{ account: 'Sales DE', chat: 'Lukas Weber', file: 'Volume lashes.png' }, { account: 'Sales DE', chat: 'Lukas Weber', text: 'Our volume lashes.' }]);
    check(!r.isError && app.sent.slice(from).map((m) => `${m.to}:${m.body.replace(/ \(\d+\)$/, '')}`).join('|') === 'Lukas Weber:[文件] Volume lashes.png|Lukas Weber:Our volume lashes.', `发一张图片，再跟一句话（${text(r).split('\n').slice(0, 2).join('；')}；${JSON.stringify(app.sent.slice(from))}）`);

    // ---------- 操作每一页 ----------
    r = await operate(agy, `const out = [];
      for (const t of ['搜索', '翻译', '待回复', '开聊', '设置']) out.push(await wa.click('', t));
      for (const t of ['通用', '翻译', '通知', '内存', '隔离自检', '连接记录', '使用提示', '团队', 'AI 接口', '关于']) out.push(await wa.click('', t));
      await wa.click('', '返回账号');
      return out.map((x) => (/^# (.*)$/m.exec(x) || [])[1]).join('、')`);
    check(!r.isError && text(r).startsWith('搜索、翻译、待回复、开聊、快捷设置、通用、翻译、通知、内存、隔离自检、连接记录、使用提示、团队、AI 接口、WAswitch'), `AGY 一次走完 15 页：${text(r).split('\n')[0]}（${/用时 \d+ 毫秒/.exec(text(r))}）`);
    r = await operate(agy, "await wa.click('', '账号菜单'); return wa.click('', '编辑名称、颜色和代理…')");
    check(/# 编辑账号/.test(text(r)), '点得到账号菜单里的项');
    r = await operate(agy, "await wa.fill('', '备注', 'Berlin team'); await wa.click('', '保存'); await wa.click('', '账号菜单'); return wa.click('', '编辑名称、颜色和代理…')");
    check(/备注：Berlin team/.test(text(r)), '改账号备注，存得住');
    await operate(agy, "return wa.click('', '取消')");
    r = await look(agy, { script: "return wa.page('Sales FR')" });
    check(/row Hugo Martin/.test(text(r)), '藏在后面的号，页面也看得到');
    app.answer('wait');
    r = await operate(agy, "await wa.click('', '账号菜单'); return wa.click('', '删除「Sales FR」…')");
    r = r.isError ? r : await look(agy, { script: 'return wa.page()' });
    check(/弹着一个系统窗口，只有用户能点：「删除「Sales FR」？」/.test(text(r)) && (await app.pages('web.whatsapp.com')).length === 2, `删除账号要用户自己确认，AI 知道在等用户（${text(r).split('\n')[1]}）`);

    app.answer(0);
    await app.until(async () => !/系统窗口/.test(text(await look(agy, { script: 'return wa.page()' }))), 3000);
    n = app.asked().length;

    // ---------- 没聊过的号码 ----------
    const fresh = [{ account: 'Sales FR', chat: '+31 6 12345678', text: 'Hallo, onze prijslijst.' }];
    const before = app.sent.length;
    r = await send(codex, fresh);
    await sleep(2500); // 对话列表的缓存过了，这时它已经是聊过的人
    const again = await send(codex, fresh);
    check(!r.isError && /已发送/.test(text(r)) && /没有再发/.test(text(again)) && app.sent.length === before + 1 && app.sent.at(-1).phone === '31612345678', `没聊过的号码也能发；AI 软件等不及、原样再叫一次，不会发成两条（${text(again).split('\n')[0]}）`);

    // ---------- 「停止」 ----------
    // 两件事并排做（一件点软件自己的窗口，一件点 WhatsApp），AI 刚点下会换页的按钮就用真的鼠标点「停止」：换页的重画正好在按下和松开之间
    const pillShown = () => shell.evaluate("[...document.querySelectorAll('.ai-doing')].filter((x) => x.checkVisibility()).map((x) => x.innerText.replace(/\\s+/g, ' ')).find((x) => x.startsWith('AGY')) || ''");
    const pressStop = async (when = null) => { // 像真的鼠标：按下，过 100 毫秒再松开。when：先量好位置，等到那一刻马上按
      const at = await shell.evaluate("(() => { const r = [...document.querySelectorAll('.ai-doing button')].find((x) => x.checkVisibility()).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
      await when?.();
      const mouse = (type) => shell.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
      mouse('mousePressed');
      await sleep(100);
      const up = Date.now();
      mouse('mouseReleased');
      return up;
    };
    // 点软件窗口的那件在按下时就让开了，说的可能是「用户开始用了」；下一次照样报「停止」
    const busy = operate(agy, "for (;;) { await wa.click('', '搜索'); await wa.click('', '翻译'); }");
    const busy2 = act(agy, "for (;;) for (const c of ['Camille Laurent', 'Hugo Martin']) await wa.open('Sales FR', c)");
    const pill = await app.until(pillShown, 5000);
    await sleep(1500);
    t = await pressStop(() => shell.evaluate("new Promise((r) => { const on = (e) => { if (e.target.closest('.ai-doing')) return; removeEventListener('pointerdown', on, true); r(1); }; addEventListener('pointerdown', on, true); })"));
    const left = await app.until(async () => !await pillShown(), 800);
    const took = Date.now() - t;
    r = await busy;
    const r2 = await busy2;
    check(/AGY 正在操作 停止/.test(pill) && r.isError && /用户点了「停止」|用户开始用 ?WAswitch 的窗口了/.test(text(r)) && r2.isError && /用户点了「停止」/.test(text(r2)) && Date.now() - t < 1000, `顶部写着「${pill}」，两件事并排做时点「停止」：${Date.now() - t} 毫秒后都停下`);
    check(left, left ? `顶部的提示 ${took} 毫秒后收起，不再多留` : '点了「停止」，顶部的提示还留着');
    r = await operate(agy, "return wa.click('', '翻译')");
    check(r.isError && /用户点了「停止」/.test(text(r)), '停了以后不会自己接着点');
    for (const p of [de, fr]) p.close();

    // ---------- 没允许的 AI 软件 ----------
    app.answer(0);
    const { WASWITCH_CLIENT: _drop, ...plain } = agyCfg.env;
    const other = await connect({ ...agyCfg, env: plain }, 'some-agent');
    r = await look(other);
    check(r.isError && /没有允许「some-agent」/.test(text(r)) && !/Anna/.test(text(r)) && !app.asked().at(-1).fromSettings, '没连接过的 AI 软件：问一次，拒绝了什么都读不到');
    r = await look(other);
    check(r.isError && app.asked().length === n + 1, '拒绝以后不再弹');

    // ---------- 锁屏 ----------
    const half = look(agy, { script: "await wa.waiting(); while (true) await wa.accounts()" });
    await sleep(300);
    t = Date.now();
    await shell.evaluate('window.wa.lock(true)');
    r = await half;
    check(r.isError && /锁定/.test(text(r)) && Date.now() - t < 3000, `脚本跑到一半锁屏：马上停（${Date.now() - t} 毫秒）`);
    r = await look(agy);
    check(r.isError && /锁定/.test(text(r)) && !/Anna/.test(text(r)), `锁着时读不到：${text(r).split('\n')[0]}`);
    await shell.evaluate('window.wa.lock(false)');
    r = await app.until(async () => { const x = await look(agy); return !x.isError && x; }, 5000);
    check(!!r && /Sales DE/.test(text(r)) && app.asked().length === n + 1, '解锁后接着能用，不用再允许');

    // ---------- 几个 AI 软件一起用 ----------
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => look(i % 2 ? agy : codex, i % 3 ? { script: 'return (await wa.waiting()).length' } : {})));
    check(many.every((x) => !x.isError), 'AGY 和 Codex 一起连着问 12 次，都答得出');

    // ---------- 重启 ----------
    set.close(); shell.close();
    await app.stop();
    r = await look(agy);
    check(r.isError && /WAswitch/.test(text(r)) && !/fetch failed|ECONN/.test(text(r)), `软件关着时说明怎么办：${text(r)}`);
    await app.start();
    r = await app.until(async () => { const x = await look(agy); return !x.isError && /Anna Müller/.test(text(x)) && x; }, 20000);
    check(!!r && app.asked().length === n + 1, '重新打开软件后，同一个 AI 接着能用，不用再允许');

    // ---------- AI 停手、在想下一步时点「停止」 ----------
    // 蓝边在按下时就灭了，「停止」要等松手才能拿掉，不然这一下点不上，AI 接着做
    shell = await app.page('shell/index.html');
    r = await operate(agy, "return wa.click('', '设置')");
    await sleep(1000);
    const lingers = await pillShown();
    await pressStop();
    const gone = await app.until(async () => !await pillShown(), 800);
    r = r.isError ? r : await operate(agy, "return wa.click('', '翻译')");
    check(lingers && gone && r.isError && /用户点了「停止」/.test(text(r)), `AI 停手 1 秒后点「停止」：点得上，下一次不动手（${text(r).split('\n')[0]}）`);
    shell.close();

    // ---------- 断开 ----------
    shell = await app.page('shell/index.html');
    await shell.evaluate('window.wa.mcpOpen()');
    set = await app.page('mcp/settings.html');
    await app.until(async () => /断开/.test(await rowText('agy')), 5000);
    await press('agy');
    check(!!await app.until(async () => /^AGY\s+连接$/.test((await rowText('agy')).trim()), 5000) && !JSON.parse(fs.readFileSync(path.join(app.home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers.waswitch, '点「断开」：从 AGY 的配置里拿掉');
    app.answer(0);
    r = await look(agy);
    check(r.isError && !/Anna/.test(text(r)), '断开以后，还开着的 AGY 也读不到了');
    set.close(); shell.close();
  } catch (e) {
    console.log(app.log.split('\n').slice(-30).join('\n'));
    throw e;
  } finally {
    for (const c of clients) await c.close().catch(() => {});
    await sleep(200);
    await app.close();
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
