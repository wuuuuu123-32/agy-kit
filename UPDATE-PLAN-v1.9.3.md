# agy-kit v1.9.3 升级与整改方案

2026-12-25｜对应复盘：[GemLatch-incident.md] / [GemLatch-remediation.md]｜范围：100% 聚焦 AGY 本身

## 一、目标与核心决策

针对 2026-12-25 离散数学长任务复盘暴露的耗时过长、现场与仓库版本分叉、单页异常拖慢整批、以及历史对话残留问题，本版落地 **R0 部署收口 + R1 读回与双语清理贯通 + R2 单一持锁批量执行器**，同时保持：
- 零外部 npm 运行时依赖、Node.js 24+；
- Windows PowerShell 5.1 与 PowerShell 7 双兼容；
- 保留全部既有 CLI 子命令、6 个 MCP 工具、`runner.lock` 互斥锁与退出码契约（`0 / 10 / 13 / 16 / 21 / 22 / 99 / 124`）；
- 不改 DSH、不升级 `gemlatch.exe`（维持 `0.7.2`）、不换隧道、不自动重派历史任务、不自动清扫 Gemini 中已残留的历史旧对话。

## 二、残留对话未删除的 4 个已证实根因

1. **纯英文清理选择器失配（核心）**：旧版 `gemlatch-web/cleanup-chat.mjs` 仅匹配 `Open sidebar`/`Main menu`、`More options`、`/^Delete$/i`、`/^Cancel$/i`，在简体中文账号界面下容易直接命中 `NO_MORE_BTN` / `NO_DELETE_ITEM` / `DIALOG_MISMATCH`。
2. **失败原因被黑盒吞掉**：旧版 `run-gemlatch.ps1` 将 `cleanup-chat.mjs` 输出重定向到 `$null`，报告只剩 `chat_cleaned: false` 而无诊断原因。
3. **防误删保护策略保留**：退出 22 的失败单及 `-RecoverFromReport` 恢复单均按安全设计保留原会话（`recover_preserve_chat`）。
4. **临时批跑脚本绕开清理闭环**：现场多批脚本未调用统一自动清理流程。

## 三、主要改动清单

### 1. 双语安全清理与诊断透传
- `gemlatch-web/cleanup-chat.mjs`：保留 8 道防误删门槛，导出纯辅助函数与中英文双语选择器（`Open sidebar`/`Main menu`/`侧边栏`/`主菜单`/`展开菜单`、`More options`/`更多选项`/`更多操作`、`Delete`/`删除`、`Cancel`/`取消`）。
- `gemlatch-web/run-gemlatch.ps1`：捕获清理 stdout 末行 JSON，新增 `cleanup_reason` 字段透传具体结果。

### 2. R0 防混装部署与代码/账本分离回滚
- `install.ps1`：新增 `-DryRun`（只读预演）、`-StrictBundle`（发现漂移跳过时以 exit 2 拒绝混装）、`-RollbackInstall`（仅还原受管程序/规则/清单，严禁触碰 `config.json`、`notes`、`.runtime`、`plugin_data` 与任务账本）；安装清单升级为 `schema_version: 2`，记录 `release_version: "v1.9.3"`、`install_ready`、`drifted_skipped` 与 `last_backup`。
- `scripts/agy-health.mjs`：将 `extract-core.mjs`、`batch-runner.mjs`、`run-background-batch.ps1` 等 6 个模块纳入必需检查，显式输出 `bundle_ready` 与 `mixed_not_ready`。

### 3. R1 提取核心抽取、身份与计时贯通、故障域分层
- 新增 `gemlatch-web/extract-core.mjs`：集中维护 `BUILD_POLL_STATE_JS`、`BUILD_CLIPBOARD_EXTRACT_JS`、`checkMarkdownIntegrity`、`validateExtractedMarkdown`、`atomicPromoteFile`；优先按 `model-response` 计数，修复嵌套容器导致的 `response_count: 3` 重复计数。
- `gemlatch-web/extract-last-reply.mjs`：复用 `extract-core.mjs`，新增 `ready_observed_at` 与 `ready_to_extract_ms`。
- `gemlatch-web/recover-chat.mjs`：冷重开场景增加 4 秒初始导航缓冲，非空白页连续观测 2 次跳转才判定 `chat_inaccessible_or_redirected`。
- `gemlatch-web/run-gemlatch.ps1`：常规提取贯通 `--target-id` 与 `--no-progress-ms`，透传 `ready_observed_at`、`ready_to_extract_ms`、`verified_at`。
- `gemlatch-web/batch-ledger.mjs`：故障域分层——`SHARED_ENV_FAULTS` 仅保留真正共享环境故障；新增 `UNIT_EXTRACT_FAULTS`（单页默认仅隔离该单元，10 分钟窗口内 ≥2 个不同单元同类故障才升级整批暂停）与 `UNIT_ISOLATE_FAULTS`；新增 `selectBatchDispatchPlan`（在途与未决单均计入槽位占用）与 `formatBatchStatusSummary`（严格互斥计数）。

### 4. R2 单一持锁批量执行器与生产 CLI
- 新增 `gemlatch-web/batch-runner.mjs`：单进程唯一账本写入者，解耦 **发单串行（1 路）+ 生成多槽位（默认 1，支持 1..4）+ 每页独立观测 + 就绪优先短互斥读回**；pilot 首单验收通过前禁止放开多路；点击前先持久化 `submitting` 意图；启动/恢复优先只读核查既有未决单且禁止重派。
- 新增 `gemlatch-web/run-background-batch.ps1`：与单路/Swarm 共享同一把 `runner.lock`，锁内复用单一专用无头 Chrome。
- `gemlatch-web/gemlatch-cli.mjs`：新增生产入口 `batch plan|run|status|pause|resume`。
- 同步更新 `plugins/open-artifacts/scripts/tasks.mjs`（可选只读展示 `AGY_BATCH_LEDGER` 摘要）、`rules/GEMINI.example.md` 与 `gemlatch-web/skill/SKILL.md`。

## 四、后续路线（R3 / R4）

- 待在线环境稳定后，用无隐私合成 11 批清单完成 `1 / 2 / 3 / 4` 路固定并发对照实验（A/B/C），再决定默认并发与自适应开关。
- 持续记录 7 天真实运行指标：首次提取成功率、就绪到落盘 P95、重复派单数、人工介入次数与已知 AGY 消耗。
