// 自检用的启动入口（check-remove-account.js）：隔离数据、不联网、确认框自动点「删除」，再从侧栏的接口走一遍删除账号。
// 结果一行一条写到 stderr：CHECK {ok, text}，全部走完写 CHECK-DONE
const { app, dialog, webContents } = require('electron');
const fs = require('fs');
const path = require('path');
const { teamOff } = require('./team-off');
const profile = process.env.WASWITCH_TEST_PROFILE;
if (!profile || !fs.existsSync(profile)) throw new Error('Missing isolated profile');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
Object.assign(process.env, teamOff(profile));
dialog.showMessageBox = async () => ({ response: 1 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, text) => process.stderr.write(`CHECK ${JSON.stringify({ ok: !!ok, text })}\n`);
const ids = () => JSON.parse(fs.readFileSync(path.join(profile, 'accounts.json'), 'utf8')).map((a) => a.id).join(',');
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) return false; await sleep(50); }
  return true;
}

app.whenReady().then(async () => {
  let shell = null;
  await until(() => {
    shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('shell/index.html') && !wc.isLoading());
    return shell;
  }, 30000);
  // 侧栏收到的最新状态
  let st = {};
  const send = shell.send.bind(shell);
  shell.send = (ch, ...a) => { if (ch === 'state') [st] = a; return send(ch, ...a); };
  const wa = (code) => shell.executeJavaScript(`void window.wa.${code}`);

  await wa("switchTo('3')");
  await until(() => st.activeId === '3');
  await wa("remove('1')");
  await until(() => ids() === '2,3');
  await sleep(300);
  check(ids() === '2,3' && st.activeId === '3', `在看 3 号时删掉 1 号：还在看 3 号（现在 ${st.activeId}，剩 ${ids()}）`);

  await wa("remove('3')");
  await until(() => ids() === '2');
  await sleep(300);
  check(ids() === '2' && st.activeId === '2', `删掉正在看的 3 号：换到剩下的第一个（现在 ${st.activeId}，剩 ${ids()}）`);

  await wa("remove('2')");
  await until(() => ids() === '' && st.page === 'welcome');
  check(ids() === '' && st.activeId === null && st.page === 'welcome', `删到一个不剩：回欢迎页（${st.page}，现在 ${st.activeId}）`);

  process.stderr.write('CHECK-DONE\n');
  app.exit(0);
}).catch((e) => { process.stderr.write(`${e.stack}\n`); app.exit(1); });
require('../../src/main');
