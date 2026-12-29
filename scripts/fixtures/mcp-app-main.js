// 只给 check-mcp-app.js 用的软件入口：软件弹的确认框不真的弹，把问了什么记进文件，按 answers.json 里的顺序回答
// （按钮序号；没写就点最后一个），其余和 login-lock-main.js 一样（单独的用户目录、假钥匙串）。
const { app, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const dir = process.env.WASWITCH_TEST_PROFILE;
const answers = path.join(dir, 'answers.json');
dialog.showMessageBox = async (...args) => {
  const o = args[args.length - 1];
  let list = [];
  try { list = JSON.parse(fs.readFileSync(answers, 'utf8')); } catch { /* 没写 */ }
  const response = list.length ? list.shift() : o.buttons.length - 1;
  fs.writeFileSync(answers, JSON.stringify(list));
  fs.appendFileSync(path.join(dir, 'asked.jsonl'), `${JSON.stringify({ message: o.message, detail: o.detail, buttons: o.buttons, response, fromSettings: args.length > 1 && /连接 AI/.test(args[0].getTitle()) })}\n`);
  return { response, checkboxChecked: false };
};
// 从这个文件启动时软件以为自己在 scripts/fixtures 里，写给 AI 软件的桥接路径会错
app.getAppPath = () => process.env.WASWITCH_TEST_ROOT || path.join(__dirname, '..', '..');
require(process.env.WASWITCH_TEST_MAIN || './login-lock-main');
