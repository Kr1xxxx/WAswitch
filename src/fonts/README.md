# 内置字体

只给 WAswitch 自己的界面用（主窗口、浮窗、MCP 设置页），不注入 WhatsApp 页面。

| 文件 | 字体 | 用在 | 许可 |
| --- | --- | --- | --- |
| `inter/InterVariable.woff2` | Inter 4（可变字重 400–700，只留拉丁字符） | Mac 和 Windows 的英文、数字 | SIL OFL 1.1，见 `inter/OFL.txt` |

- 中文不内置字体，用系统自带的：Mac 苹方，Windows 微软雅黑。
- Inter 来自 google/fonts，用 fonttools 固定 opsz=14、字重限制在 400–700 并只保留拉丁字符。
- 中文引号、省略号、破折号故意不交给 Inter，让它们跟中文字体走，排版更整齐。
