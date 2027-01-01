---
title: WAswitch 索引
audience: agent
when_to_read: 每次进这个库的第一步
depends_on: []
updated: 2027-01-01
---

# WAswitch 索引

在一个窗口里同时登录多个 WhatsApp 账号的桌面软件 (Electron, Windows 和 Mac), 自己团队的外贸业务员在用.
先读本页, 再按要改的功能只打开对应的文件夹.
Kris 在这个库的其他文件里写作 shen, 是同一个人. 这个库是公开的, 不写密钥, 客户信息和公司名.

## 怎么跑

标 "试过" 的, 是 2027-01-01 在 Linux 云端跑过的. 没有屏幕的机器, 会开窗口的命令前面加 `xvfb-run -a`.

| 要做什么 | 命令或文件 |
| --- | --- |
| 安装 | `npm ci` (试过. 云端装完会缺 Electron 程序, 补法在 `docs/testing-pitfalls.md` 的 "环境") |
| 本地运行 | `npm start` (试过, 能启动. root 用户要写 `npm start -- --no-sandbox`) |
| 改了界面, 提交前 | `AGENTS.md` 的 "提交前" 列的那一组 (试过) |
| 只测改到的功能 | 下一节 "注意" 里写的自检 (都试过). 全部自检在 `package.json` 的 `check:*` 和 `.github/workflows/ci.yml` |
| 单独跑一个开窗口的自检 | `xvfb-run -a npx electron --no-sandbox scripts/check-wa-page.js` (试过, 换成要跑的文件名) |
| 测试停用的团队后台 | `npm test --prefix server` (试过) |
| 打安装包 | `npm run dist` (没试过) |
| 发布 | 先问 Kris 要不要发, 用哪个版本号. 做法在 `README.md` 的 "打包安装包" 和 `.github/workflows/release.yml` 开头, 发完更新 `RELEASES.md` (没试过, 会真的发给所有电脑) |

## 想改什么, 看哪里

`src/main.js` 和 `src/shell/shell.js` 很大, 不要整个读: 先搜功能名, 或搜 `// ----------` 看分段.
代码文件开头的注释写了它管什么. 自检名 `check:xxx` 用 `npm run check:xxx` 跑.

| 想改的功能 | 位置 | 注意 |
| --- | --- | --- |
| 侧栏, 顶栏, 设置页, 首次打开 | `src/shell/index.html`, `src/shell/shell.js`, `src/shell/shell.css` | 先读 `AGENTS.md` |
| 颜色, 字号, 圆角, 图标 | `src/colors/`, `src/fonts/fonts.css`, `src/tokens.css`, `src/icons/`, `src/emoji/` | 先读 `AGENTS.md`. 改 `src/colors/radix.js` 后跑 `npm run make:colors` |
| 账号的添加, 编辑, 删除, 分组 | `src/main.js`, `src/editor-ipc.js`, `src/account-id.js` | 删除要确认, 撤不回. `check:editor`, `check:atomic` |
| 账号隔离, 代理, 时区 | `src/proxy.js`, `src/proxy-parse.js`, `src/ports.js`, `src/fingerprint.js`, `src/check-ipc.js` | 先读 `docs/SECURITY.md`. `check:ports`, `scripts/check-isolation.js` |
| 轻量模式 (小号, 不开网页) | `src/lite/`, 界面 `src/shell/lite.js` | 先读 `docs/SECURITY.md`. `check:lite` |
| 读 WhatsApp 网页上的内容 | `src/wa-page.js` | WhatsApp 改版时先看这里, 翻译, 通知, 客户资料都靠它. `scripts/check-wa-page.js` |
| 翻译 | `src/translate.js`, `src/translate-ipc.js`, `src/floatcore.js`, 存译文 `src/trstore.js` | 界面在 `src/shell/dock.js` (工作台) 和 `src/shell/trpage.js` (翻译页). `check:translate`, `check:float` |
| 选中文字后的翻译和复制按钮 | `src/sel-translate.js`, `src/seltr/` | `scripts/check-sel-translate.js` |
| 语音转文字 | `src/local-asr.js`, `src/asr-packs.js`, `src/asr-doctor.js`, `src/web-voice.js`, 模型 `asr/` | 在本机转, 不联网. `check:asr` |
| 识图 | `src/image-read.js`, `src/web-image.js` | `scripts/check-image-read.js`, `scripts/check-image-app.js` |
| AI 回复 | `src/reply-ai.js`, `src/ai-replies.js`, `src/reply-use.js`, `src/shell/ai-reply.js` | 只起草不发送. `scripts/check-dock-ai.js` |
| 放进输入框 | `src/compose-insert.js`, `src/copy-text.js` | 不能自动发送. `scripts/check-draft.js` |
| 客户资料 | `src/crm/customer-ipc.js`, `src/crm/customers.js`, `src/crm/extract.js`, `src/shell/crm-card.js`, 本机客户名单 `src/records.js`, 撤销 `src/undo.js` | 来财那边的资料为准. `check:crm`, `scripts/check-crm-card.js`, `check:records` |
| 聊天同步到来财 | `src/crm/queue.js`, `src/crm/upload.js`, `src/crm/web.js`, 补以前的 `src/full-sync.js` | 先读 `docs/SECURITY.md` 的 "聊天内容会去哪". `check:crm-queue-purge`, `check:full-sync` |
| 待回复, 待跟进 | `src/unreplied.js`, `src/followup.js`, `src/quick-open.js` | `check:unreplied` |
| 开聊 (粘贴号码打开对话) | `src/chat-open.js`, `src/phone-parse.js`, `src/open-history.js` | `check:open-number` |
| 侧栏搜索 | `src/tr-search.js`, `src/chat-names.js`, `src/search-ipc.js`, `src/shell/search.js` | 只搜本机存的译文记录. `scripts/check-tr-search.js` |
| 常用资料, 下载 | `src/shelf.js`, `src/shell/shelf-ui.js`, `src/downloads.js` | `scripts/check-shelf.js`, `check:downloads` |
| 新消息弹窗, 勿扰, 收款通知, 断线提醒 | `src/notify.js`, `src/popup.js`, `src/popup/`, `src/dnd.js`, `src/payment-notify.js`, `src/offline-watch.js` | `check:notify` |
| 顶栏的客户当地时间 | `src/customer-time.js`, `src/peer-clock.js` | `check:customer-time` |
| AI 软件操作 WAswitch (MCP) | `src/mcp/`, `bin/`, `src/ai-page.js`, `src/ai-read.js`, `src/ai-show.js`, `src/mcp-module.js` | 先读 `README.md` 的 "AI 接口" 和 `docs/SECURITY.md`. 加函数在 `src/mcp/api.js`. `check:mcp` |
| 登录团队, 连来财的网络 | `src/team/index.js`, `src/cloud-net.js`, `src/cloud-caps.js` | 先读 `docs/SECURITY.md`. 来财的接口不在这个库. `check:team`, `check:login-lock`, `check:cloud-net` |
| 自动更新 | `src/updater.js`, `src/stale-installers.js`, `scripts/upload-cloud-release.mjs` | 改坏了, 已装的电脑会收不到新版. `check:updater`, `check:upload-release` |
| 省内存, 缓存, 白屏和卡死 | `src/memory.js`, `src/cache.js`, `src/cache-trim.js`, `src/hang-guard.js`, `src/net-watch.js` | 不能漏消息. `check:memory` |
| 数据存在哪, 怎么加密 | `src/datadir.js`, `src/atomic.js`, `src/secure-storage.js` | 会影响已装电脑上的旧数据. `check:datadir` |
| 日志, 报错文字 | `src/log.js`, `src/log-upload.js`, `src/diag-copy.js`, `src/errtext.js`, `src/problem-codes.js` | 日志不写聊天内容. `check:log-upload` |
| 安装界面, 软件图标 | `build/`, `assets/logo.svg` | 生成办法见 "不要动" |
| 自检, 打包流程 | `scripts/`, `.github/workflows/` | 先读 `docs/testing-pitfalls.md` |

## 说明文件

| 文件 | 什么时候读 | 里面有 |
| --- | --- | --- |
| [AGENTS.md](AGENTS.md) | 改任何东西之前 | 0-9 和 11 界面规则 (颜色, 字号, 圆角, 线, 动效, 文字, 输入框, 排版), 10 公开仓库和发版记录, 做完先自查, 提交前 |
| [docs/PRODUCT.md](docs/PRODUCT.md) | 加功能, 改做法之前 | 给谁用, 解决什么, 定过不做的 |
| [docs/SECURITY.md](docs/SECURITY.md) | 改登录, 代理, 密钥, 发送, 外链, 更新之前 | 最怕的事和靠什么挡, 聊天内容会去哪, 已经接受的风险 |
| [docs/testing-pitfalls.md](docs/testing-pitfalls.md) | 写测试, 跑自检之前 | 环境, Electron 自检, WhatsApp 页面的 fixture, 翻译和提示词, 截图, 存储, 安装包和 Windows CI, AI 接口, 合并前 |
| [docs/ISSUES.md](docs/ISSUES.md) | 改同步, 坐席, 代理认证, 采集, 密钥存储之前, 按编号搜 `WA-0` | WA-001 到 WA-012 的原因和修法, 修改前的检查, 怎么记新问题 |
| [docs/acceptance.md](docs/acceptance.md) | 要在真电脑上验收时 | 轻量模式, 清理缓存, 切换账号, 自动更新, 出错页和扫码 |
| [docs/clash.md](docs/clash.md) | 有人问怎么用 Clash 给每个号配不同线路时 | 配置, 填端口, 常见问题 |
| [README.md](README.md) | 要知道某个功能现在怎么用时, 只搜那一节 | 仓库, 安装和自动更新, 功能, 轻量模式, 账号隔离, 省内存, 话术和客户, 翻译, AI 接口, 本地运行, 打包 |
| [RELEASES.md](RELEASES.md) | 发版时, 合并会进下一版的改动时, 查某版有什么时 | 下一版, 已发版本 |
| [server/README.md](server/README.md) | 改 `server/` 时才读, 这个后台已停用 | 登录, 自检, 部署参考, 聊天同步 |
| [src/fonts/README.md](src/fonts/README.md) | 换字体时 | 内置哪些字体, 许可 |

## 还没定的

待补 (库里没有待定清单).

## 不要动

- `src/colors/radix.css`, `server/public/admin/radix.css`, `server/public/admin/radix.js`: 自动生成, 改 `src/colors/radix.js` 再跑 `npm run make:colors`.
- `src/phone-meta.js`, `src/phone-zones.js`: 自动生成, 改 `scripts/gen-phone-meta.js`, `scripts/gen-phone-zones.js` (没试过).
- `assets/` 里的 png, `src/emoji/png/`, `build/` 里的 png 和 bmp: 自动生成, 分别用 `scripts/make-icons.js`, `scripts/make-emoji-png.js`, `scripts/make-installer-art.js` (没试过).
- `scripts/visual/baseline/`: 界面截图的基准图, 有意改了控件样子才更新, 做法见 `AGENTS.md` 的 "提交前".
- `asr/`: 语音模型, 软件会核对文件有没有变.
- `src/sync-probe.js` 里的开关: 关着, 要 Kris 说才打开.

## 踩过的坑

测试的坑在 `docs/testing-pitfalls.md`, 软件出过的问题在 `docs/ISSUES.md`.

## 平时跳过

- `server/`: 停用的团队后台, 留着给 `check:team` 当假后台. 改它时才看.
- `openspec/`, [AUDIT-FIX-REPORT.md](AUDIT-FIX-REPORT.md): 2026-10-28 那次审计修复的记录, 查那次改了什么时才看.
- `.claude/skills/evil-buttons/`: 按钮动画的参考代码, Kris 点名要用时才看.
- `build/public-repo/`: 拆成两个仓库时才用的下载说明, 现在没用上.
- `scripts/fixtures/`, `scripts/visual/`: 自检用的假页面, 录音和截图, 改对应的自检时才看.
