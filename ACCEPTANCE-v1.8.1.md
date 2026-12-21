# agy-kit v1.8.1 验收流程与实测记录

配套 [v1.8.1 更新方案](UPDATE-PLAN-v1.8.1.md)。

## 离线回归与编码门禁
1. `tests/v181-enhancements.mjs` 覆盖全部 6 项改动（未登录判定、脱敏透传与 `auth-open` 拦截、通道体检、索引/日志轮转、`agy-run.ps1` 退出码透传、仪表盘诊断脱敏、`install.ps1 -RegisterGemlatchMcp` 幂等性）。
2. `tests/check.ps1` 保留 UTF-8 with BOM（`EF BB BF`），Windows PowerShell 5.1 与 PowerShell 7 均须全绿退出 `0`。
3. `gemlatch-web/mcp-server.mjs` 工具数维持 `6` 个（严禁暴露 `auth-open`）。

## 实测记录（2026-12-21）
- **新增单测与兼容回归**：
  - `node --test tests/v181-enhancements.mjs`：`7/7 PASS`（`duration_ms=2776ms`）。
  - `tests/model-policy.mjs`：`PASS`（100,000 次决策，median `5.15 μs` / p95 `6.90 μs`）。
  - `gemlatch-web/mcp-server.mjs` 工具数：`6`（不含 `auth-open`）。
  - `tests/check.ps1` UTF-8 BOM：`True`（`EF BB BF`）。
  - **Windows PowerShell 5.1** `tests/check.ps1`（直跑）：`rc=0`，98 行全绿（`model policy median 4.32 μs / p95 6.76 μs`）。
  - **PowerShell 7** `tests/check.ps1`（经 `agy-run.ps1` 直包）：`rc=0`，98 行全绿（`model policy median 5.50 μs / p95 7.43 μs`）。
  - 备注：PS 5.1 下 `agy-run.ps1` 跑 `HI` 与 `exit 17` 失败日志均通过，跑完整 `tests/check.ps1` 曾偶发 1 次空日志 `rc=-1`，留作后续细查。
- **本机实机验收**：
  - `install.ps1 -RegisterGemlatchMcp`：部署成功，保留 `mailbox-notify/config.json`（`smartDigest: true`）与 `mcp_config.json`（`codegraph, context-mode, gemlatch`）。
  - `agy-health.mjs --pretty`：第 5 节准确识别 `mailbox-notify`（上游正常、`smartDigest=true`、历史告警 `missing_upstream`、日志 `86.9 KB`）、`AGY_DESKTOP_ROOT=有效`、`gemlatch MCP: 已注册`。
  - `agy-dashboard.cjs`（2026-12-14 ～ 2026-12-21）：生成 `54,624 B` 独立脱敏 HTML，含 `诊断洞察`（高耗单工具 Top-10，最大单次 `read_file` `41,308` 字符 ≈ `10,327` Token；缓存断崖 `54` 次，其中 `41` 次由切模型引发），邮箱/用户路径/ngrok 泄露均为 `False`。
  - `gemlatch-cli.mjs auth-open`（不带 `--confirm-ui`）：`rc=1`，返回 `confirmation_required`，零弹窗。
  - 无头 `gemlatch-cli.mjs delegate --backend background --model Helium`：`exit_code=13`，秒报 `error_reason: "not_logged_in"` 与中文修复提示（不再误报 `model_option_missing: High`）。
