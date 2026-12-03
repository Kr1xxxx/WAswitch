// 网页号账号页面上面的小视图：「复制」「翻译」按钮，点「翻译」变成悬浮译文窗；或者气泡译文的编辑小窗（点译文末尾的小铅笔）。
// 状态都由主进程推过来（sel-translate.js）
const card = window.SelCard({
  go: () => window.seltr.go(),
  copySel: () => window.seltr.copySel(),
  copy: (text) => window.seltr.copy(text),
  retry: () => window.seltr.retry(),
});
// 现在显示的是哪一块（body 里前面还有 script，不能用 firstElementChild）
const cur = () => (tr.root && tr.root.isConnected ? tr.root : card.root);
// 量高度：马上量一次（不等下一帧，没在出画面的时候也量得到），下一帧再量一次（样式、字体刚换上）
const sizeNow = () => window.seltr.size(cur().offsetHeight);
const sizeSoon = () => { sizeNow(); requestAnimationFrame(sizeNow); };
const tr = window.TrCard({
  save: (text) => window.seltr.trSave(text),
  fix: (text) => window.seltr.trFix(text),
  take: (yes) => window.seltr.trTake(yes),
  // 改了没保存的字每次都告诉主进程（收起后下次打开还在）
  draft: (text) => window.seltr.trDraft(text),
  resized: sizeSoon,
});
document.body.append(card.root);
let mode = '';
// 量过以后内容高度又变了（字体晚到换上、换行变了）：再量一次。不在译文窗、编辑小窗时主进程不理
const sizeWatch = new ResizeObserver(() => { if (mode === 'card' || mode === 'tr') sizeSoon(); });
sizeWatch.observe(card.root);
sizeWatch.observe(tr.root);
window.seltr.onState((st) => {
  if (st && st.mode === 'tr') {
    const first = mode !== 'tr' || st.open;
    if (first) tr.reset();
    mode = 'tr';
    if (card.root.isConnected) card.root.replaceWith(tr.root);
    tr.set(st);
    if (first) tr.focus();
    sizeSoon();
    return;
  }
  mode = st && st.mode;
  if (tr.root.isConnected) tr.root.replaceWith(card.root);
  card.set(st);
  // 译文窗高度跟着内容走：量好告诉主进程改视图大小
  if (st && st.mode === 'card') sizeSoon();
});
// 透明边上点一下当作点空白：收起
document.addEventListener('mousedown', (e) => { if (!cur().contains(e.target)) window.seltr.hide(); });
window.seltr.ready();
