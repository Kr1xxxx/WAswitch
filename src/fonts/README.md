# 内置字体

只给 WAswitch 自己的界面用（主窗口、浮窗、MCP 设置页），不注入 WhatsApp 页面。

| 文件 | 字体 | 用在 | 许可 |
| --- | --- | --- | --- |
| `inter/InterVariable.woff2` | Inter 4（可变字重 400–700，只留拉丁字符） | Mac 和 Windows 的英文、数字 | SIL OFL 1.1，见 `inter/OFL.txt` |
| `misans/*.woff2` | 小米 MiSans VF（按官方切片分成 56 块） | Windows 上没有微软雅黑时兜底的中文（Windows 中文默认用系统自带的微软雅黑） | 小米《MiSans 字体知识产权许可协议》，见 `misans/LICENSE.md`；可免费商用、嵌入软件，需注明使用了 MiSans（已写在“关于”页） |

- Mac 中文用系统自带的苹方，所以 Mac 安装包不带 `misans/`：顶层 `build.files` 排除它，只有 `build.win.files` 把它加回来。（electron-builder 里只在 `mac.files` 写排除不生效，还会把整个仓库打进 Mac 包，别这么写。）
- MiSans 切片原样来自 npm 包 `misans@5.0.0`（字体版本 4.009），文件逐字节没改。`WAswitch MiSans` 只是 fonts.css 里 `@font-face` 起的别名，不改字体文件。
- Inter 来自 google/fonts，用 fonttools 固定 opsz=14、字重限制在 400–700 并只保留拉丁字符。
- 中文引号、省略号、破折号故意不交给 Inter，让它们跟中文字体走，排版更整齐。
