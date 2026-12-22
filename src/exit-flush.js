// 软件结束前，把还没写盘的数据马上写掉。三个地方调（main.js 的 flushAll）：
//   正常退出（before-quit）；出错退出（app.exit(1) 之前）；Windows 关机、重启、注销（session-end，
//   这时 Electron 不发 before-quit、will-quit，处理完这个事件进程随时会被结束）。
// 这里的写盘全是同步的（writeFileAtomic / writeJsonAtomic）：上面后两种情况不会再等异步写完。
// get：每项是取对象的函数。出错退出可能发生在启动早期，对象还没建好（返回空），
// 或者 main.js 里的变量还没声明（取的时候抛错）：这一项跳过，不耽误后面的。调几次都行。
function flushAll(get, onError = (e) => console.warn(`退出前保存失败：${e && e.message}`)) {
  const steps = [
    () => get.crmQueue()?.saveNow(), // 还没传到 CRM 的聊天（平时改完 2 秒、队列大时 30 秒才写盘）
    () => get.netLog()?.flush(),
    () => get.trStore()?.flush(), // 还没写盘的译文
    () => get.drafts()?.flush(), // 回复框的草稿
    () => get.aiReplies()?.flush(), // AI 回复页的几版
    () => get.notifLog?.(), // 通知记录
    () => get.popped?.(), // 弹过的消息
    () => get.unreplied?.(), // 待回复
    () => get.unreadLast?.(), // 每个号最后的未读数（没存上的话，重启后旧消息会再提醒一遍）
    () => get.chatNames?.(), // 「搜索」用的对话名字表
    () => get.avatars?.(), // 客户头像什么时候传过
  ];
  let failed = 0;
  for (const step of steps) {
    try { step(); } catch (e) { failed += 1; try { onError(e); } catch { /* 记日志也失败就算了 */ } }
  }
  return failed;
}

module.exports = { flushAll };
