// 启动时要不要弹出主窗口（纯函数，scripts/check-memory.js 里测）。
// 开机自启和更新后重启都带 --hidden，平时缩在托盘就好；但软件这时用不了（要登录、版本太旧要更新、
// 还没有账号）时，缩在托盘里谁也看不到，账号也不会启动，所以这几种情况照样弹出窗口。
function showAtBoot({ hiddenStart, page, upgradeLocked }) {
  if (!hiddenStart) return true;
  return page !== 'account' || !!upgradeLocked;
}

module.exports = { showAtBoot };
