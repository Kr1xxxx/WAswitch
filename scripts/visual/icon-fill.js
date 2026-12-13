// 组件总览页的图标：<i data-ico="名字" data-size="14"> 换成软件里 icon() 画的同一个（src/icons/icons.js），
// 图标改了这一页跟着变，不用在 html 里抄一份 <svg>。带 data-bare 的换成光秃秃的 <svg>（Icons.svg，选中翻译小窗 seltr/card.js 就这么放）。
// 只给截图用，不进安装包。
(function () {
  for (const el of document.querySelectorAll('i[data-ico]')) el.replaceWith((el.hasAttribute('data-bare') ? Icons.svg : Icons.icon)(el.dataset.ico, Number(el.dataset.size) || 16));
})();
