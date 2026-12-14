// 启动时要不要弹出主窗口（纯函数，scripts/check-memory.js 里测）。
// 开机自启和更新后重启都带 --hidden，平时缩在托盘就好；但一打开就要登录、或者还没有账号时，
// 缩在托盘里谁也看不到，账号也不会启动，所以这两种情况照样弹出窗口。
// 启动后才变成用不了的（后台要求登录、电脑被停用、版本太旧）由 main.js 的 checkLoginLock() 和 refresh() 弹出窗口。
function showAtBoot({ hiddenStart, page }) {
  return !hiddenStart || page !== 'account';
}

module.exports = { showAtBoot };
