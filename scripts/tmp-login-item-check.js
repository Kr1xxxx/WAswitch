// 临时：在 windows-latest 上看开机启动登记到注册表的样子（合并前删掉）
const { app } = require('electron');
const { execFileSync } = require('child_process');

const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const APPROVED = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

function reg(key) {
  try {
    return execFileSync('reg', ['query', key], { encoding: 'utf8' });
  } catch (e) {
    return `(reg query 失败：${e.status}) ${e.stdout || ''}${e.stderr || ''}`;
  }
}

app.whenReady().then(() => {
  let code = 0;
  try {
    app.setAppUserModelId('com.waswitch.app');
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    console.log('打开后 getLoginItemSettings:', JSON.stringify(app.getLoginItemSettings({ args: ['--hidden'] }), null, 2));
    const run = reg(RUN);
    console.log('打开后 Run:\n' + run);
    console.log('打开后 StartupApproved\\Run:\n' + reg(APPROVED));
    const hit = run.split(/\r?\n/).find((l) => /REG_SZ/.test(l) && /--hidden/.test(l));
    if (!hit) {
      console.error('失败：Run 里没有带 --hidden 的项');
      code = 1;
    } else {
      console.log('找到：' + hit.trim());
    }

    app.setLoginItemSettings({ openAtLogin: false });
    console.log('关闭后 getLoginItemSettings:', JSON.stringify(app.getLoginItemSettings({ args: ['--hidden'] }), null, 2));
    console.log('关闭后 Run:\n' + reg(RUN));
  } catch (e) {
    console.error('失败：', e);
    code = 1;
  }
  app.exit(code);
});
