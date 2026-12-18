// 组件总览页里 AI 回复那块的空位黄底：和 src/shell/ai-reply.js 的 arMirror 一样，量出下面那层文字里每个空位的位置，
// 在 .ar-marks 里画 .ar-mark。只给截图用，不进安装包。
(function () {
  document.fonts.ready.then(() => {
    for (const edit of document.querySelectorAll('.ar-edit')) {
      const node = edit.querySelector('.ar-mirror').firstChild;
      const layer = edit.querySelector('.ar-marks');
      const at = layer.getBoundingClientRect();
      for (const m of node.data.matchAll(/【[^】\n]{1,20}】/g)) {
        const r = document.createRange();
        r.setStart(node, m.index);
        r.setEnd(node, m.index + m[0].length);
        for (const q of r.getClientRects()) {
          if (q.width < 0.5) continue;
          const s = document.createElement('span');
          s.className = 'ar-mark';
          Object.assign(s.style, { left: `${q.left - at.left}px`, top: `${q.top - at.top}px`, width: `${q.width}px`, height: `${q.height}px` });
          layer.append(s);
        }
      }
    }
  });
})();
