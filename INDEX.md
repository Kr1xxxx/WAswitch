---
title: WAswitch 索引
audience: agent
when_to_read: 每次进这个库的第一步
depends_on: []
updated: 2027-01-01
---
# WAswitch 索引

在一个窗口里同时登录多个 WhatsApp 账号的桌面软件 (Electron, Windows 和 Mac), 自己团队的外贸业务员在用.
负责人: 产品负责人 (见 `AGENTS.md` 开头). 索引规则: 照 2027-01-01 版做.
先读本页, 再按要改的功能只打开对应的文件夹. 这个库是公开的, 能写什么见 `AGENTS.md` 第 10 节.

## 怎么跑
标 "试过" 的在 Linux 云端跑过. 会开窗口的命令, 在没有屏幕的机器上前面加 `xvfb-run -a`, 如 `xvfb-run -a npx electron --no-sandbox scripts/check-wa-page.js` (试过).

| 要做什么 | 命令或文件 |
| --- | --- |
| 安装 | `npm ci` (试过. 云端装完会缺 Electron 程序, 补法在 `docs/testing-pitfalls.md` 的 "环境") |
| 本地运行 | `npm start` (试过. root 用户要写 `npm start -- --no-sandbox`) |
| 测试 | 改了界面跑 `AGENTS.md` "提交前" 那一组; 别的跑下一节 "注意" 里的自检 (都试过). 全部自检在 `.github/workflows/ci.yml` |
| 打安装包 | `npm run dist` (没试过) |
| 发布 | 先问负责人要不要发, 用哪个版本号. 做法在 `README.md` 的 "打包安装包", 发完更新 `RELEASES.md` (没试过, 会真的发给所有电脑) |

## 想改什么, 看哪里
`src/main.js` 和 `src/shell/shell.js` 很大, 不要整个读: 先搜功能名, 或搜 `// ----------` 看分段. 自检名 `check:xxx` 用 `npm run check:xxx` 跑.

| 想改的功能 | 位置 | 注意 |
| --- | --- | --- |
| 侧栏, 顶栏, 设置页, 首次打开 | `src/shell/index.html`, `src/shell/shell.js`, `src/shell/shell.css` | 先读 `AGENTS.md` |
| 颜色, 字体字号, 圆角, 图标, 安装界面 | `src/colors/`, `src/fonts/`, `src/tokens.css`, `src/icons/`, `src/emoji/`, `assets/`, `build/` | 先读 `AGENTS.md` 和本页 "不要动" |
| 账号的添加, 编辑, 删除, 分组 | `src/main.js`, `src/editor-ipc.js` | 删除撤不回. `check:editor`, `check:atomic` |
| 账号隔离, 代理, 时区 | `src/proxy.js`, `src/ports.js`, `src/fingerprint.js` | 先读 `docs/SECURITY.md`. `check:ports`, `scripts/check-isolation.js` |
| 轻量模式 (小号, 不开网页) | `src/lite/`, `src/shell/lite.js` | 先读 `docs/SECURITY.md`. `check:lite` |
| 读 WhatsApp 网页上的内容 | `src/wa-page.js` | WhatsApp 改版先看这里, 翻译, 通知, 客户资料都靠它. `scripts/check-wa-page.js` |
| 翻译 | `src/translate.js`, `src/translate-ipc.js`, `src/floatcore.js`, 存译文 `src/trstore.js` | 界面: 工作台 `src/shell/dock.js`, 翻译页 `src/shell/trpage.js`, 选中文字的按钮 `src/sel-translate.js`. `check:translate`, `check:float` |
| 语音转文字, 识图 | `src/local-asr.js`, `src/asr-packs.js`, `src/image-read.js` | 语音在本机转, 图片交给来财. `check:asr`, `scripts/check-image-read.js` |
| AI 回复, 放进输入框 | `src/reply-ai.js`, `src/shell/ai-reply.js`, `src/compose-insert.js` | 不能自动发送. `scripts/check-dock-ai.js`, `scripts/check-draft.js` |
| 客户资料 | `src/crm/customer-ipc.js`, `src/crm/customers.js`, `src/shell/crm-card.js`, 本机名单 `src/records.js` | 来财那边的为准. `check:crm`, `scripts/check-crm-card.js`, `check:records` |
| 聊天同步到来财 | `src/crm/queue.js`, `src/crm/upload.js`, 补历史 `src/full-sync.js` | 先读 `docs/SECURITY.md` 的 "聊天内容会去哪". `check:crm-queue-purge`, `check:full-sync` |
| 待回复, 待跟进 | `src/unreplied.js`, `src/followup.js` | `check:unreplied` |
| 开聊 (粘贴号码打开对话), 顶栏的客户当地时间 | `src/chat-open.js`, `src/phone-parse.js`, `src/customer-time.js` | `check:open-number`, `check:customer-time` |
| 搜索, 常用资料, 下载 | `src/tr-search.js`, `src/shelf.js`, `src/downloads.js` | `scripts/check-tr-search.js`, `scripts/check-shelf.js`, `check:downloads` |
| 新消息弹窗, 勿扰, 收款通知, 断线提醒 | `src/notify.js`, `src/popup.js`, `src/dnd.js`, `src/payment-notify.js`, `src/offline-watch.js` | `check:notify` |
| AI 软件操作 WAswitch (MCP) | `src/mcp/`, `bin/`, `src/ai-page.js`, `src/ai-read.js`, `src/ai-show.js` | 先读 `README.md` 的 "AI 接口" 和 `docs/SECURITY.md`. `check:mcp` |
| 登录团队, 连来财的网络 | `src/team/index.js`, `src/cloud-net.js` | 先读 `docs/SECURITY.md`. 来财的接口不在这个库. `check:team`, `check:login-lock`, `check:cloud-net` |
| 自动更新 | `src/updater.js`, `scripts/upload-cloud-release.mjs` | 改坏了, 已装的电脑收不到新版. `check:updater`, `check:upload-release` |
| 省内存, 缓存, 白屏和卡死 | `src/memory.js`, `src/cache-trim.js`, `src/hang-guard.js` | 不能漏消息. `check:memory` |
| 数据存在哪, 日志 | `src/datadir.js`, `src/atomic.js`, `src/secure-storage.js`, `src/log.js`, `src/log-upload.js` | 会影响已装电脑上的旧数据; 日志不写聊天内容. `check:datadir`, `check:log-upload` |

## 说明文件
| 文件 | 什么时候读 | 里面有 |
| --- | --- | --- |
| [docs/requirements/README.md](docs/requirements/README.md) | 做任何事之前 | 负责人的长期要求: 每次都要守的, 做哪类事再读哪篇 |
| [AGENTS.md](AGENTS.md) | 改任何东西之前 | 界面规则, 公开仓库的规矩, 做完先自查, 提交前 |
| [docs/PRODUCT.md](docs/PRODUCT.md) | 加功能, 改做法之前 | 给谁用, 解决什么, 定过不做的 |
| [docs/SECURITY.md](docs/SECURITY.md) | 改登录, 代理, 密钥, 发送, 外链, 更新之前 | 最怕的事和靠什么挡, 聊天内容会去哪, 已经接受的风险 |
| [docs/testing-pitfalls.md](docs/testing-pitfalls.md) | 写测试, 跑自检, 改 `scripts/` 或 `.github/` 之前 | 环境, Electron 自检, 假页面, 截图, 存储, 安装包, AI 接口, 合并前 |
| [docs/ISSUES.md](docs/ISSUES.md) | 改同步, 坐席, 代理认证, 采集, 密钥存储之前, 搜 `WA-0` 看编号 | 出过的问题, 原因, 修法, 怎么记新问题 |
| [docs/acceptance.md](docs/acceptance.md) | 要在真电脑上验收时 | 轻量模式, 清理缓存, 切换账号, 自动更新, 出错页和扫码 |
| [docs/clash.md](docs/clash.md) | 有人问怎么用 Clash 给每个号配不同线路时 | 配置, 填端口, 常见问题 |
| [README.md](README.md) | 要知道某个功能现在怎么用时, 搜 `## ` 找到那一节再读 | 安装和自动更新, 每个功能的用法, AI 接口, 打包 |
| [RELEASES.md](RELEASES.md) | 发版, 合并会进下一版的改动, 查某版有什么时 | 下一版, 已发版本 |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 跨 AI 协作者接手修改或查看历史交接时 | 非 Claude Code 协作者（如 Antigravity / Codex）的改动记录与交接说明 |

## 还没定的
见 [docs/requirements/to-confirm.md](docs/requirements/to-confirm.md).

## 不要动
- `src/colors/radix.css`, `server/public/admin/radix.css`, `server/public/admin/radix.js`: 自动生成, 改 `src/colors/radix.js` 再跑 `npm run make:colors` (试过).
- `src/phone-meta.js`, `src/phone-zones.js`, `assets/` 和 `build/` 里的图, `src/emoji/png/`: 自动生成, 用 `scripts/` 里 `gen-` 和 `make-` 开头的脚本 (没试过).
- `asr/`: 语音模型, 软件会核对文件有没有变. `src/sync-probe.js` 里的开关: 关着, 负责人说了才打开.

## 踩过的坑
测试的坑在 `docs/testing-pitfalls.md`, 软件出过的问题在 `docs/ISSUES.md`.

## 平时跳过
- `server/`: 停用的团队后台, 留着给 `check:team` 当假后台, 改它时先读 `server/README.md`, 跑 `npm test --prefix server` (试过).
- `openspec/`, `AUDIT-FIX-REPORT.md`: 一次审计修复的记录, 查那次改了什么时才看.
- `.claude/skills/evil-buttons/`: 按钮动画的参考代码, 负责人点名要用时才看. `build/public-repo/`: 拆仓库时才用, 现在没用上.
- `scripts/fixtures/`, `scripts/visual/`: 自检用的假页面和截图基准, 改对应的自检时才看.
