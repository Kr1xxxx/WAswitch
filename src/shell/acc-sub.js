// 侧栏账号名下面那一行写什么。纯函数，渲染进程和 node 自检（scripts/check-acc-sub.js）都能用。
// 有问题时写问题；平时写号码，只写「尾号 」+ 最后 4 位数字（完整号码在悬停提示、设置、账号详情里）。锁着时什么都不写。
(function (root) {
  // 号码里数字的最后 4 位；数字不到 4 位就原样返回（手填的短号、内部号不硬凑）
  function phoneTail(phone) {
    const raw = String(phone || '').trim();
    const digits = raw.replace(/\D/g, '');
    return digits.length < 4 ? raw : `尾号 ${digits.slice(-4)}`;
  }
  // 扫码的两种情况：waiting 从没登录过的号停在二维码页（正常的第一步），lost 登录过又掉了。侧栏的红点、提示也看这个
  function qrState(acc) {
    const waiting = !!(acc.needsQr && !acc.everLoggedIn && !acc.problem);
    return { waiting, lost: !!acc.needsQr && !waiting };
  }
  // locked：聊天锁着（不露号码）
  function accountSub(acc, locked) {
    const { waiting, lost } = qrState(acc);
    if (acc.problem) return acc.problemShort || '';
    if (waiting) return '等待扫码';
    if (lost) return '需要扫码登录';
    if (acc.primaryClash) return '和主号同一个 IP';
    if (acc.exitChange) return '出口 IP 变了';
    if (locked) return '';
    return phoneTail(acc.phone);
  }
  const api = { phoneTail, qrState, accountSub };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AccSub = api;
})(typeof window !== 'undefined' ? window : globalThis);
