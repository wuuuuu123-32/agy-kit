# agy-kit v1.9.2 更新方案（实施版）

> 日期：2026-12-25 · 基线：`27bb151` (v1.9.1) · 范围：100% 聚焦 AGY · 零改动 DSH / 零新增 npm 依赖 / 不升级 `gemlatch.exe`

## 1. 背景与安全隔离约束

本版基于 [agy-kit-v1.9.2.md](file:///e:/Codex/2026-12-19/new-chat/outputs/agy-kit-v1.9.2.md) 落地全部 P0（止损与原单恢复）与 P1（多日可续作、Desktop 合规准备、漂移防护安装、真实生效证据与任务中心）改动。

因实施期间本机离散数学长任务仍在运行，本轮严格遵守：
- 仅修改 `E:\agy\agy-kit` 仓库并在 `$env:TEMP` 隔离目录完成全部离线测试与双 Shell 回归；
- **零写入** 本机 `~/.gemini/config/`、零触碰专用 Chrome / 端口 `9222/3006/4040` / `runner.lock` / 离散数学文件。
- 已通过只读比对完整吸收本机 4 份最新实时热修（`prepare-web.mjs`、`background-text.mjs`、`extract-last-reply.mjs`、`run-gemlatch.ps1`）。

## 2. 核心变更清单

### 第一批 P0 · 止损与原单恢复
1. **共享三态身份判断与就绪检查**
   - 新增 `gemlatch-web/web-auth.mjs`：统一 `authenticated` / `auth_required` / `auth_unknown` 三态判断；`SignOutOptions` / `ManageAccount` 头像链接不误判为未登录；`AccountChooser` 不误认已登录；正向与负向信号冲突返回 `auth_signal_conflict`（`auth_unknown`）。
   - 改造 `gemlatch-web/prepare-web.mjs`：有界等待分别检查身份、模型按钮、编辑器、发送按钮；首次 `auth_unknown` 等待一次稳定复查；超时报精确 `missing_items`，不切回复用标签、不静默降级。
   - 改造 `gemlatch-web/background-text.mjs`：在确认无历史轮次的全新空白标签页内清理残留草稿；兼容中英文发送按钮；区分点击前 `prepare_failed` (`clicked: false`) 与点击后 `send_unknown` (`clicked: true`)；取得合法会话 URL 后可选校验本轮 `user-query` 标记。
   - 扩展 `gemlatch-web/quiet-browser.ps1`：新增 `Test-DedicatedProfileProcess` 与 `Close-IdleDedicatedChrome`，仅在持锁、独占、空闲、获授权且排除个人 Chrome / 子进程时温和关闭可见专用窗口。
2. **分阶段台账与退出码 22 精准诊断**
   - 改造 `gemlatch-web/handoff.mjs`：新增 `JOB_STAGES`、`FORBID_REDISPATCH_STAGES`、`EXTRACT_REASON_CODES`、`computeLogicalTaskId`、`canRedispatch`、`writeJsonAtomic`；保留 `STANDARD_ERROR_CODES` 恰好 8 个键向后兼容。
   - 改造 `gemlatch-web/extract-last-reply.mjs`：吸收中英文 `Stop|停止` / `Copy|复制` / `response|回答|回复` 与 `response-container` 选择器；移除 90 次硬轮询上限；加入总预算 + 无进展预算（`--no-progress-ms`，仅正文长度增长刷新）；输出单条受控 JSON（仅计数、长度区间与布尔信号，零正文、零 DOM）。
3. **原单只读恢复闭环**
   - 新增 `gemlatch-web/recover-chat.mjs`：优先匹配 `targetId + chatId`，其次唯一精确 `chatUrl`，重启失联后仅凭可信回执合法会话 URL 只读重开一次；跳转首页返回 `needs_review` / `chat_inaccessible_or_redirected`（绝不误报“已删除”）；核对本轮 `user-query` 标记。
   - 改造 `gemlatch-web/run-gemlatch.ps1`：恢复模式先校验本地报告与元数据再检查 CDP 监听；监听缺失且空闲时允许一次无头重建；点击前持久化 `submitting` 意图；分离提取器 stdout/stderr；恢复模式始终保留原会话（`recover_preserve_chat`）。
   - 改造 `gemlatch-web/gemlatch-cli.mjs`：`recover <job_id>` 按可信台账区分 `desktop` 与 `web`/`background` 路由；`auth-open` 支持 `--focus-mode` 仅记录 `pending_auth`；台账完整记录阶段、提取原因、无进展时间、可恢复与下一步动作。

### 第二批 P1 · 多日可续作、合规准备、漂移防护与任务中心
1. **新增 `gemlatch-web/batch-ledger.mjs`**：支持日/批/交付文件分别编号（如 9 天拆 11 批）、整批估算路由与偏离记录、首单元 pilot 先行、默认单路串行、已 `verified` 复用、未决单禁重派、共同环境故障整批暂停、独立内容故障单元隔离、本地结构验收与 `content_approved` 分离、诚实进展与 `web_usage: "unknown"`。
2. **扩展 `gemlatch-web/desktop.mjs`**：新增 `inspectDesktopCompliance`（四维状态）与 `prepareCompliantDesktopDir`（空闲不合规时创建新合规空目录并保留旧目录，不启动客户端、不改运行中队列）及 `canDesktopTakeoverWebJob`。
3. **升级 `install.ps1`**：纳入 `web-auth.mjs`、`recover-chat.mjs`、`batch-ledger.mjs`；新增 `.state/agy-install-manifest.json` 哈希清单与热修漂移防护（默认备份并跳过本地热修，`-ForceOverwriteDrifted` 备份后覆盖）。
4. **升级 `scripts/agy-health.mjs`**：接入 Desktop 四维只读合规检查、安装漂移检测、显式区分 `l4_synthetic_smoke` 与 `l5_real_usage_success`、附 `evidence` 与 `status_bucket`、排除 `dry_run`/模拟单。
5. **升级 `plugins/open-artifacts/scripts/tasks.mjs` 与 `ui/app.html`**：只读显示 `stage`、`reason`、`can_recover`、`forbid_redispatch` 与新状态中文标签。
6. **同步精简更新 `rules/GEMINI.example.md` 与 `gemlatch-web/skill/SKILL.md`**。
