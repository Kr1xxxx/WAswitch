// 右键菜单模板：账号页面（拼写建议、图片、输入框、选中文字）与软件界面通用编辑菜单。
// main.js、sel-translate.js、mcp/index.js 和 scripts/check-page-menu.js 共用
// p 是 Electron context-menu 事件的 params；act 是显式动作：replaceMisspelling(word)、addWord(word)、copyImage()、translate()、cut()、copy()、paste()、selectAll()
function editActions(wc) {
  const run = (fn) => () => {
    if (!wc || wc.isDestroyed()) return;
    wc.focus();
    wc[fn]();
  };
  return { cut: run('cut'), copy: run('copy'), paste: run('paste'), selectAll: run('selectAll') };
}

function editItem(label, role, enabled, fn) {
  const item = fn ? { label, click: fn } : { label, role };
  if (typeof enabled === 'boolean') item.enabled = enabled;
  return item;
}

// 软件界面（工作台、轻量号、设置页、浮窗、MCP 设置窗）通用右键菜单：输入框给 剪切/复制/粘贴/全选，选中只读文字给 复制
function editMenuTemplate(p, act = {}) {
  const flags = (p && p.editFlags) || {};
  if (p && p.isEditable) {
    return [
      editItem('剪切', 'cut', flags.canCut, act.cut),
      editItem('复制', 'copy', flags.canCopy, act.copy),
      editItem('粘贴', 'paste', flags.canPaste, act.paste),
      editItem('全选', 'selectAll', flags.canSelectAll, act.selectAll),
    ];
  }
  if (p && p.selectionText) return [editItem('复制', 'copy', flags.canCopy !== false, act.copy)];
  return [];
}

function pageMenuTemplate(p, act = {}) {
  const items = [];
  if (p.misspelledWord) {
    for (const word of (p.dictionarySuggestions || []).slice(0, 5)) items.push({ label: word, click: () => act.replaceMisspelling(word) });
    if (!items.length) items.push({ label: '没有拼写建议', enabled: false });
    items.push({ label: `把「${p.misspelledWord.slice(0, 30)}」加入词典`, click: () => act.addWord(p.misspelledWord) });
    items.push({ type: 'separator' });
  }
  if (p.isEditable) {
    items.push(...editMenuTemplate(p, act));
    return items;
  }
  // 聊天里的图和点开后的大图；视频、还没加载出来的图不出这一项
  if (p.mediaType === 'image' && p.hasImageContents) items.push({ label: '复制图片', click: act.copyImage });
  if (p.selectionText) {
    if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' });
    items.push(editItem('复制', 'copy', undefined, act.copy));
    // 和选中后出现的小按钮同一条路：在选区旁边弹出悬浮译文窗
    if (p.selectionText.trim()) items.push({ label: '翻译', click: act.translate });
  }
  return items;
}

module.exports = { pageMenuTemplate, editMenuTemplate, editActions };
