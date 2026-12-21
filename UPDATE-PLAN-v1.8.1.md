# agy-kit v1.8.1 更新方案（体验修复与诊断增强）

2026-12-21 · 基于 v1.8.0 本机实机验收暴露的真实问题，打包落地 **P0（3 项）+ P1（3 项）**，保持零外部 npm 依赖、Windows PowerShell 5.1/7 双兼容、零热路径通配钩子。

## P0 核心缺陷修复
1. **无头后台「未登录黑盒误报」修复**（`gemlatch-web/prepare-web.mjs`、`gemlatch-cli.mjs`）：
   - 识别 `accounts.google.com` 跳转、`Sign in` 菜单项与模型全 `lock` 状态，立即返回 `not_logged_in`（退出码 `4`）与清晰提示，不再误报 `model_option_missing: High`。
   - `gemlatch-cli.mjs` 通过 `sanitizeDetail()` 脱敏透传 `error_reason`、`detail` 与 `hint`，并写入任务台账。
2. **`agy-health.mjs` 通道体检盲区 + `install.ps1 -RegisterGemlatchMcp`**：
   - 新增只读 `channels` 体检：检查 `mailbox-notify` 上游依赖、`smartDigest`、日志尾部报错与体积、`AGY_DESKTOP_ROOT` 合法性、`AGY_DESKTOP_UI=relay` 全局劫持告警，以及 `gemlatch` MCP 注册状态。
   - `install.ps1` 增加 `-RegisterGemlatchMcp` 开关，幂等写入 `mcp_config.json` 并保留已有项。
3. **本地索引与日志自动轮转瘦身**（`track-hook.mjs`、`worker.mjs`）：
   - `open-artifacts` `artifacts-index.jsonl` 超过 512 KB 时备份 `.1` 并反向去重保留最近 1,200 条记录（原子替换）。
   - `mailbox-notify` `notify.log` 超过 256 KB 时备份 `.1` 并按行边界保留末尾 128 KB（原子替换）。

## P1 省 Token 与高频体验优化
4. **人工专用登录恢复入口 `gemlatch-cli.mjs auth-open`**（仅 CLI，**不暴露给 MCP**）：
   - 未传 `--confirm-ui` 时直接拒绝（零弹窗）；人工确认后校验代理端口与 profile 锁，弹出可见登录窗口。
5. **`scripts/agy-run.ps1` 一行直包封装**（保持 `agy-brief.mjs` 纯只读）：
   - 单行自动完成日志落盘、退出码捕获、`agy-brief.mjs` 摘要输出与原日志补读提示。
6. **`scripts/bench/agy-dashboard.cjs` 诊断洞察卡片**：
   - 在脱敏前提下新增 `diagnostics.heavy_tools`（高耗单工具 Top-10）与 `diagnostics.cache_drops`（≥80K 上下文且 <120s 缓存归零事件，含是否切模型标记），HTML 同步新增折叠表。
