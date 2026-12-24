# agy-kit v1.9.1 技术方案与验收标准（纯聚焦 AGY）

> 依据：[RESEARCH-v1.9.1.md](./RESEARCH-v1.9.1.md)（2026-12-24 社区真源审计）。
> 边界：**100% 聚焦 AGY 本身**，零 DSH 改动，零外部 npm 依赖，零前台打扰，**本次不替换本机 `gemlatch.exe 0.7.2` 二进制**。

## 一、本版落地模块（C0 / B1 / B2 / B3）

| 模块 | 来源 / 动机 | 改动文件 | 验收标准 |
|---|---|---|---|
| **C0 访客态与登录墙强化** | `Krittof/gemini-web-bridge-cli v1.4.3 (#18)` | `gemlatch-web/prepare-web.mjs`、`gemlatch-web/background-text.mjs` | 即使页面存在输入框，若出现可见 `ServiceLogin` / `v3/signin` 链接或 `Sign in to save your activity` / `登录即可保存活动记录` 横幅，一律 Fail-Closed 阻断并返回 `auth_required` / `guest_session_blocked` |
| **B1 GemLatch 0.8.x 按名能力核验** | `DicSeek/gemlatch v0.8.0/0.8.1` `scripts/start.ps1` | `gemlatch-web/handoff.mjs`、`gemlatch-web/run-swarm.ps1` | 存在 `tool_names` 时按必选工具名检查（含 `code_context`、`get_pending_task`、`report_task_done`），不再硬卡 `tools >= 14`；无 `tool_names` 时回退 `0.7.2` 兼容 |
| **B2 会话生命周期防误删与干跑** | 社区防误删最佳实践 + 八道门槛 | `gemlatch-web/cleanup-chat.mjs`、`gemlatch-web/run-gemlatch.ps1` | 新增 `--dry-run`（仅校验不点击删除）、活跃生成 `Stop` 按钮保护（`CHAT_ACTIVE_GENERATING`）、`run-gemlatch.ps1` 新增 `-CleanupDryRun` 与 `-CleanupDelaySec` |
| **B3 三态模型核验与标准错误枚举** | v1.9.0 规划遗留项 | `gemlatch-web/handoff.mjs`、`gemlatch-web/prepare-web.mjs`、`gemlatch-web/run-gemlatch.ps1` | 导出 `STANDARD_ERROR_CODES`、`classifyErrorCode` 与 `buildModelIdentity`；台账与回执区分 `requested_model` / `selected_model` / `response_model` / `verification_level` / `model_mismatch` |

## 二、向后兼容原则

1. 所有新增字段与 CLI 参数均为增量可选（不破坏 `tests/handoff-health.mjs`、`tests/v181-enhancements.mjs`、`tests/v190-step2.mjs` 及既有 `runner` 切片锚点）。
2. `gemlatch-web/run-gemlatch.ps1` 严守 4 个 `tests/check.ps1` 切片锚点：`$partial = $null`、`function Format-WinArg`、`function ConvertTo-WorkspaceRelativeContextFile`、`if ($remForDel -lt 55)`。
3. `tests/check.ps1` 保持 UTF-8 with BOM（`EF BB BF`）。

## 三、待 `GemLatch v0.8.1` 官方预编译发布后的 3 步无痛升级流程

1. **并行安装并校验**：下载 `gemlatch-v0.8.1-windows-x86_64.zip` 与 `SHA256SUMS.txt` 至新版本目录，校验 SHA-256，保留 `0.7.2` 目录随时可回滚。
2. **默认安全参数验证**：仅开启 `--enable-delegate`（**保持 `--enable-web-lead` 关闭**），启动后调用 `gemlatch-cli.mjs doctor` 确认 `gateway_capability_mode === "tool_names"`、`gateway_has_code_context === true`、`gateway_web_lead === false`。
3. **一次性刷新 MCP App**：由用户在 Gemini Developer Mode 手动刷新一次 Custom MCP App 工具定义并保存，再做单路/双路真机联调（需专用 Chrome 配置先手动登录 `auth-open --confirm-ui`）。
