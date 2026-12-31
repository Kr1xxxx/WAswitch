// 从软件自己的变量文件里读一个 CSS 变量的值（cssVar('tokens.css', 'r-s') -> '6px'）：放进 WhatsApp 页面里的样式用，那边没有这些变量
const fs = require('fs');
const path = require('path');

function cssVar(file, name) {
  try {
    const m = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(fs.readFileSync(path.join(__dirname, file), 'utf8'));
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

module.exports = { cssVar };
