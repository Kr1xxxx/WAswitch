// 藏着的账号页面不许拿键盘焦点（shen 2026-12-02「mac 复制不了」）。
//
// 窗口在前台时，页面一开始加载，Electron 就把键盘焦点给它（ReadyToCommitNavigation → SetInitialFocus），藏着的页面也给：
// 连不上时自动重试、后台回收内存、白屏自动刷新、页面崩溃后重建都会这样。之后 Cmd/Ctrl+C、打字都落到看不见的页面上，
// 复制不了、打的字不见了，要再点一下页面才好。GitHub 的 Mac 机器上用真鼠标、真按键复现过；Windows 同样会。
// 这种焦点马上还给刚才有焦点的页面（工作台的输入框、在看的账号页面、选字小窗），找不到就交给 fallback。
//
// deps：
//   hidden(wc) -> 是不是藏着的账号页面（现在看不见，不该有焦点）
//   windowFocused() -> 主窗口在不在前台。不在前台不动：给页面焦点会把窗口拉到前面
//   fallback() -> 找不到刚才有焦点的页面时把焦点给谁（main.js 的 focusActive）
const BLUR_MS = 500; // 被抢走的那一下，原来的页面失去焦点和藏着的页面拿到焦点几乎同时（实测同一毫秒）

function createFocusGuard(deps) {
  let lastBlur = null; // { wc, at }：最近一个失去焦点的页面

  function watch(wc) {
    // 只记不藏着的页面：两个藏着的页面同时加载时，焦点在它们之间来回过一遍，记了它们就找不回真正被抢的那个（#409 审计）
    wc.on('blur', () => { if (!deps.hidden(wc)) lastBlur = { wc, at: Date.now() }; });
    wc.on('focus', () => {
      if (!deps.hidden(wc)) return;
      const b = lastBlur;
      const prev = b && b.wc !== wc && Date.now() - b.at < BLUR_MS ? b.wc : null;
      // 等这次焦点切换走完再还（在 focus 事件里直接给焦点，Chromium 可能又给回来）
      setTimeout(() => {
        if (wc.isDestroyed() || !wc.isFocused() || !deps.hidden(wc) || !deps.windowFocused()) return;
        if (prev && !prev.isDestroyed() && !deps.hidden(prev)) prev.focus();
        else deps.fallback();
      }, 0);
    });
  }

  return { watch };
}

module.exports = { createFocusGuard, BLUR_MS };
