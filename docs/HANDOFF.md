# 跨 Agent 协作交接记录

> 本仓库此前主要由 Claude Code 维护；其他协作者（如 Antigravity / Agy、Codex）接手修改代码时，在此追加简洁客观的交接记录，方便后续协作者快速对齐上下文。
> 本仓库为公开仓库，所有记录严格遵守 `AGENTS.md` 第 10 节（不写密钥、令牌、真实客户信息、公司名及外部仓库名）。

## 2027-01-02（台北时间） · Antigravity (Agy) 交接

- **分支**：`agy/agent-speed-files-updater`（基于 `origin/main` `478e9cd`）
- **背景与目标**：按产品负责人要求，统一改进三件事：1) 修复并加固 AI 发送所有合法类型文件（图片、PDF、文档等）且支持连续多文件发送；2) 降低外部 AI 客户端（AGY、Codex 等）操作页面的技术空转耗时；3) 提升客户端与 MCP 模块升级及重启窗口期的稳定性。

### 改动清单

1. **发文件兼容性与双通道兜底**（`src/ai-page-lib.js`、`src/ai-page.js`）
   - `src/ai-page-lib.js`：放宽 `isSend()` 对预览页发送按钮 `aria-label` 的匹配，兼容新版 WhatsApp Web 计数文案（`发送 N 项所选内容`、`傳送 N 項所選內容`、`Send N selected item(s)`），同时严格排除 `发送反馈` / `Send feedback`；`previewSend()` 返回计数 `count` 供单文件发送防双发核对。新增 `attachButton()`、`markFileInput(kind)`（排除 `#side` 且绝不跨类型兜底）、`clearFileInputMark()` 供兜底注入文件使用。
   - `src/ai-page.js`：`sendFile()` 在拖放未放下前若中断则先 `dragOver({ x: 1, y: 1 })` 再 `dragCancel` 清理残留蒙层；当拖放超过 `DRAG_PREVIEW_MS`（2.5 秒）仍未弹出预览时，复核仍在同一对话且预览未出现后自动走 CDP `DOM.setFileInputFiles` 往隐藏 `<input type="file">` 塞入文件（按扩展名区分媒体与文档，不弹系统选文件窗；发送前校验 `count <= 1` 防重复附带双发）；发送完成后确认预览层已收起再返回，避免连发多文件撞预览；`mine()` 保持读取 30 条并补充识别 `[文档]` 前缀。
   - **安全边界未放宽**：AI 发文件仍严格限制在「文档/WAswitch 资料」单层白名单目录（`src/shelf.js`），未放开全盘路径。

2. **外部 Agent 操作提速（不破坏拟人反风控节奏）**（`src/ai-page.js`）
   - `call()` 热路径改为先发极短表达式直接调用已注入的 `globalThis.__waswAi`，仅首次或页面重载后才传输并编译约 25KB 的 `pageLib` 源码，消除高频轮询时的重复传输与编译开销。
   - 保持 `DIM_MS = 300ms`（停手即停截屏流省电）和拟人节奏常量（`GAP_MS`、`BEFORE_SEND_MS`、`BETWEEN_SENDS_MS`、`SWITCH_MS`）不变，将 `REST_MS` 由 `1500ms` 调至 `6000ms`（`deps.pace === 0` 时仍为 `50ms`），减少连续工具调用之间的冷唤醒和 `debugger` 反复挂载。
   - `confirm()` 前 400ms 轮询步长 `50ms`，`put()` 首检不白等 `50ms`，`waitOpen()` 与 `settle()` 步长适度收紧。

3. **升级与 MCP 桥接稳定性加固**（`src/updater.js`、`src/mcp-module.js`、`bin/waswitch-mcp.js`）
   - `src/updater.js`：`MAC_INSTALL_SCRIPT` 替换前清理历史中断残留的 `.WAswitch-new-*` / `.WAswitch-old-*`；清理旧备份容错不阻断拉起新版；`/usr/bin/open "$OLD"` 失败时等 1 秒重试一次并在仍失败时写入结果文件。`checkMac()` 对瞬时网络重置与 `502/503/504` 自动短退避重试一次（401/403/404/重定向/校验失败/磁盘满/取消不重试）。
   - `src/mcp-module.js`：软件更新后自动补下 MCP 模块失败时，由固定等 30 分钟改为阶梯退避（`30 秒 -> 2 分钟 -> 10 分钟 -> 30 分钟`），成功后归零；覆盖 `waswitch-mcp.js` 增加支持取消信号的 `renameWithRetry`（针对 Windows `EPERM`/`EBUSY`/`EACCES` 短重试）。
   - `bin/waswitch-mcp.js`：`open()` 保留错误 `cause`/`code` 属性，stdio 桥接遇到肯定未送达的连接类错误（`ECONNREFUSED` / `401` / `404`）时按阶梯退避重连最多 3 次（`300ms -> 700ms -> 1500ms`，遵守取消信号），平滑度过升级重启或端口重载窗口；已送达后的断连绝不重试，防止重发消息。

4. **回归测试与文档**
   - `scripts/fixtures/wa-live.js`、`scripts/check-ai-page.js`：补充新版计数发送按钮、排除「发送反馈」、多文件预览防双发、拖放失效自动走 CDP 文件输入兜底（且不误触 `#side` 文件框）并同一对话连发图+PDF 的回归测试。
   - `scripts/check-mcp.js`：补充重启窗口（450ms）桥接阶梯退避重连与已送达后断连绝不重试的回归测试。
   - `scripts/check-updater.js`、`scripts/check-mcp-module.js`：补充 Mac 更新瞬时 503 重试、历史残留清理、`open` 失败重试、MCP 阶梯退避及 `renameWithRetry` 重试与取消测试。
   - `RELEASES.md`、`INDEX.md`：更新「下一版」说明与本交接文档索引。

### 给后续 Claude Code 协作者的提示

- `src/ai-page.js` 的 `call()` 已假设 `globalThis.__waswAi` 在同一次文档生命周期内可复用；如在自检里手动替换或清空页面内对象，请记得清空 `globalThis.__waswAi`。
- `src/updater.js` 的 `checkMac()` 只对 502/503/504 和连接重置类瞬时错重试一次，不影响现有 `500`、`hang`、`404` 与连续失败 3 次标黄的语义。
- 本次改动未修改任何界面样式、版本号（`package.json`）或规则文件（`docs/requirements/`）。
