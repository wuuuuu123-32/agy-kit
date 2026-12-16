# Changelog

## v1.2.0 (2026-12-16)

### 新增
- **一键闭环封装 `gemlatch-web/run-gemlatch.ps1`**：将探活、按需拉起代理/网关/ngrok/调试 Chrome、热切工作区、`prepare-web.mjs` 锁模型、UTF-8 `--task-file` 同步 `delegate`（彻底避免 Windows 命令行引号/换行劈裂参数）、CDP 无损抓正文与用完删对话收拢为**单条命令（主 Agent 仅 1 个回合）**；彻底避开 Windows `run_command` Job Object 误杀 `--detach` 子进程问题，并在 `summary` 短于预期时自动以 `--wait-done` 等网页吐完后无损抓取 Copy 原文。
- **CDP 零截断全量提取 `gemlatch-web/extract-last-reply.mjs`**：利用 CDP 拦截 `navigator.clipboard.writeText` / `write` 并触发网页端回复的原生 Copy 按钮（不污染系统剪贴板，带 DOM 回退与 `--wait-done` 重度渲染冻结自动恢复），直接将 100% 原始 Markdown 落盘到 `-OutFile`，**彻底绕开 `report_task_done.summary` 5,200 字符硬截断**。

### 改进
- **加固 `gemlatch-web/cleanup-chat.mjs`**：新增每步 4 秒 CDP 超时、15 秒看门狗与 `Page.bringToFront` 防后台节流，将删对话耗时压到 ≤5 秒。
- **同步 `gemlatch-web/prepare-web.mjs`**：干净 `/app` 首页不再强刷，等待模型按钮放宽至 25 秒并支持 `Open mode picker` 选择器。
- **优化调度门槛与 QA 纪律（`rules/GEMINI.example.md`、`gemlatch-web/skill/SKILL.md`）**：
  - 明确 GemLatch 盈亏线：≤5,000 字 / 5 页以内单份文档不绕网页端；仅 ≥8,000 字长初稿、≥50KB 多文档消化或 ≥5 代码文件摸底走 `run-gemlatch.ps1`，工作区文件一律走 `-ContextFile` 免浏览器大附件上传超时；
  - 新增视觉 QA 只修 P0 硬伤且最多返工 1 轮的纪律，配合 `急用极速覆盖` 彻底解决单次任务长耗时痛点。
- **静默过滤内部子代理通知（`plugins/mailbox-notify/scripts/hook.mjs`）**：通过 `isSubagentConversation` 识别无 `USER_INPUT` 的内部子代理并直接放行，消除“未命名对话完成”垃圾通知（可通过 `notifySubagents: true` 恢复）。

---

## v1.1.1 (2026-12-16)

### 改进
- **调整三层模型调度优先级与四条硬性闸门（`rules/GEMINI.example.md`）**：
  - 将 `GemLatch`（Gemini 网页端 `4 Neon High`，0 AGY 额度）升为**第一优先**，`flash` 子代理定位为**第二优先**并发与上下文隔离层，`High` 主力作为最后防线；
  - 新增 Plan/执行双阶段四条硬性闸门：Plan 阶段强制显式分流、禁止主上下文吞 ≥3 张批量验收截图、禁止主上下文硬吐 >5,000 字重度长初稿、禁止主力连续通读 >40KB 多份大文件。
- **代理自愈与质量/速度防线（`gemlatch-web/`）**：
  - `config.example.json` 新增可选 `proxyExe` 字段，`SKILL.md` 新增 `proxy_ok=false` 时自动 `app_launch` 拉起代理并 12 秒熔断降级的闭环；
  - 明确速度与质量边界：严禁把核心架构决策/复杂推导降级丢给 `flash`，严禁把 ≤3,000 字中短文档与强交互局部快改强塞 `GemLatch`。

---

## v1.1.0 (2026-12-16)

### 新增
- **原生省额插件 `plugins/token-guard/`（第 8 个插件）**：
  - `PreToolUse (run_command)`：严格白名单匹配单行无副作用的只读高频开发命令（`git [-C ...] status/diff/log/show/branch`、`pytest`、`ruff check`、`tsc --noEmit`、`eslint`、`cargo check/test/clippy`、`gh pr/issue/run list/view/status/checks/diff`）自动前置 `rtk`；其余分支明确返回 `{"decision":"allow"}` 避免拦截正常命令。
  - `PreInvocation (invocationNum === 0)`：扫描 `transcript.jsonl` 末尾估算上下文体量，跨过 `160K / 260K / 400K` 时通过 `metadata.user_markdown` 注入 **0 模型 Token** 的 `/compact` 提醒，低于 `100K` 自动重置状态。
- **本地省 Token 工具集成脚本与示例配置**：
  - 新增 `scripts/install-token-tools.ps1`：一键全局安装/合并配置 `context-mode` MCP 与 `@colbymchenry/codegraph` MCP 到 `~/.gemini/config/mcp_config.json`（保留用户已有配置），并检测 `rtk` 安装状态。
  - 新增 `rules/mcp_config.example.json`（脱敏示例）。

### 改进
- **扩容 `gemlatch-web/skill/SKILL.md`**：适用范围从 ≥5 代码文件摸底与独立 Diff 审查，扩展到 **≥3 份长文档/长日志跨文件综合（`--context-file`）** 与 **PDF/图片课件消化、重度讲义/长文初稿（`--attach --attach-any --report-path`）**，并明确与原生 `flash` 子代理 / `context-mode` 的边界。
- **升级 `rules/GEMINI.example.md`**：建立 `L1 原生 flash/flash_lite 子代理` → `L2 GemLatch (4 Neon High)` → `L3 High 主力` 三层模型调度与 `context-mode + CodeGraph + RTK/token-guard + /compact` 完整闭环。

---

## v1.0.0 (2026-12-16)

### 新增
- **gemlatch-web 全自动省额闭环套件**：
  - `ensure-gemlatch.ps1`：1 秒探活与按需自动冷启动保活（自动清除 ngrok 代理环境变量，避免免费版 `ERR_NGROK_9009`）。
  - `start-gemlatch-proxy.ps1`：仅调试 Chrome 进程定向走本地代理，不开系统代理、不改 Google 账号语言（通过 `--lang=en-US` + `?hl=en` 保持英文 UI 与 Developer Mode）。
  - `prepare-web.mjs`：每次派单前切干净 `?hl=en` 新对话并自动校准模型为 **4 Neon (High)**。
  - `cleanup-chat.mjs`：严格按派单返回 JSON 的 16 位精确 `chat_id` 用完即删，保持正常 Gemini 对话历史 0 残留。
  - `skill/SKILL.md`：包含跨通道并行（`--detach` / `wait`）、两轮熔断与关键行复核的质量守门标准。
- **7 个 Antigravity 原生/桥接插件**（全部参数化去硬编码、无运行日志、无凭据）：
  - `open-artifacts`（v1.3.0 MCP App 面板 + 写入追踪 Hook）
  - `mailbox-notify`（生命周期 Hook + 独立后台发信/超时提醒 worker）
  - `tandem-codex`（按需桥接 `dsh-tandem` 双 Agent 会审与 Codex 委派）
  - `desktop-control`（Windows 原生 UIA/Win32 不抢焦桌面操控 MCP 插件）
  - `personal-memory`（桥接 `~/.mnemon` 跨会话长期记忆库 MCP 插件）
  - `cover-pipeline`（桥接 `dsh-cover-pipeline` 本地 AI 翻唱流水线 MCP 插件）
  - `personal-skills`（AGY 原生适配规则 + 可配置 `sync-skills.mjs` 技能同步壳）
- **一键安装脚本 `install.ps1` 与全局规则模板 `rules/GEMINI.example.md`**。
