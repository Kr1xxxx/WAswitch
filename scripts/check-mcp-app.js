// 自检：用真的软件走一遍「连接 AI 软件」到 AI 读聊天、动手（fixtures/mcp-app.js：本机仿的 web.whatsapp.com，两个号）。
// 像用户那样：打开设置窗，点 AGY、Codex 的「连接」，再照写进它们配置里的命令启动桥接，和 AGY、Codex 启动它的方式一样。查：
//   没装 AGY 时说明；点「连接」只问一次；配置里的命令真的能用；「谁没回」一次答完，两个号都有，没点开对话、没标已读、没动页面；
//   act 能切账号、打开对话；没点「连接」的 AI 软件被拒绝后读不到；锁屏后读不到，解锁接着能用；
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
    const n = asked.length;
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
    check(!r.isError && /已在「Sales DE」打开/.test(text(r)) && app.hits.some((h) => h.url.includes('phone=4915111110003')), `Codex 能按名字打开对话：${text(r).split('\n')[0]}`);
    r = await look(codex, { script: "return (await wa.messages('Sales DE', 'Emma Schneider')).map((m) => m.text)" });
    check(/discount for 50 trays/.test(text(r)), '打开以后接着读得到');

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
    check(!!r && /Anna Müller/.test(text(r)) && app.asked().length === n + 1, '解锁后接着能用，不用再允许');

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
