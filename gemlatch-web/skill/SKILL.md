---
name: gemlatch-web
description: 把大范围读码摸底、跨文件溯源、独立代码/方案审查，以及多文档/长日志跨文件综合、PDF/图片课件消化与长讲义初稿派给本机 GemLatch（Gemini 网页端 4 Neon High，0 弹窗只读，等待期 0 Token），为 Antigravity 主力节省高配额度；支持按需自动冷启动、跨通道并行（--detach / wait）以及精确按 chat_id 用完即删（0 历史残留）。当任务涉及读取/排查 ≥ 5 个代码文件、陌生仓库勘察、大范围 Diff 独立审查、≥ 3 份长文档/日志综合、附带 PDF/图片课件写重度讲义初稿，或用户要求用 Gemini 网页端 / GemLatch 分流省额度时触发。
---

# GemLatch（Gemini Web 4 Neon High）全自动省额执行手册

> 本技能配套脚本默认安装在 `~/.gemini/config/skills/gemlatch-web/scripts/`（或环境变量 `AGY_GEMLATCH_SCRIPTS` 指定目录），本机路径与隧道域名全部读取同目录 `config.json`（参见 `config.example.json`）。

## 1. 定位、并行边界与分工标准

- **网页端内部严禁并发**：单人单号串行（防封红线），多条网页任务用 `delegate-batch` 顺序排队。
- **跨通道真并行（推荐）**：主代理用 `--detach` 把耗时读码/审查/长文档综合丢给 Gemini 网页端后台跑，主代理同步做其他工作或并行拉起原生轻量 Flash 子代理 / Codex，需要结论时 `gemlatch wait <task_id>`（等待期 0 Token）收结果。
- **优先派给 Gemini Web（4 类高收益 0 弹窗只读场景）**：
  1. **大范围代码摸底 / 跨文件排错（`--template recon`）**：读取或检索 **≥ 5 个代码文件**、梳理陌生目录结构、追踪跨模块调用链。
  2. **独立 Diff / 架构方案第二意见审查（`--template review`）**：大改动完成后对 `git diff` 或关键模块/技术方案做独立审查。
  3. **多文档 / 长日志 / 交接文档跨文件综合**：综合阅读 **≥ 3 份长 `.md`/`.txt`/`.log`/`.json` 或总计 ≥50KB** 的文字材料并提炼结论（一律配合 `-ContextFile` 本地 MCP 0 秒直读）。
  4. **PDF / 图片课件消化与重度讲义 / 长文初稿**：一次性产出 **≥ 8,000 字**或 **≥ 3 份重度长文档初稿**（仅工作区外扫描 PDF/图片用 `-Attach`，长输出必用 `-OutFile` 走 `extract-last-reply.mjs` 无损抓原文，绕开 `summary` 5,200 字符硬截断）。
- **与原生 `flash` 子代理 / `context-mode` 的分工边界，及速度与质量防线**：
  - **不强塞网页端的盈亏与速度边界**：网页端单号严格串行且固有 2–3 分钟深度思考耗时，**≤5,000 字或 ≤5 页单份 PDF/速查表、强交互局部快改、SVG/LaTeX 精细调版、急需秒级返回的小任务**严禁强塞网页端（改由主力或单次 `flash` 2–3 分钟交付）。
  - **秒级检索与看图隔离走 `flash` 或 `context-mode`**：批量验收截图（≥3 张图）QA（仅修 P0 硬伤且最多返工 1 轮）、秒级磁盘/日志/多文档信息过滤，以及规格已完全冻结的 ≥3 个本地文件并发改写优先走原生 `flash` 子代理或 `context-mode`（`ctx_execute`/`ctx_index`/`ctx_search`）；严禁把核心架构决策或复杂深度推导降级丢给 `flash`。
  - **1~3 步轻任务、精准改代码与本地验收**（先 `recon` 摸清路径行号，再由主力 `read_file` 复核关键行并落盘）、多步骤网页点击/桌面交互均由主力或原生子代理完成。
  - **三条实测铁律（必守）**：① 优先通过 `run-gemlatch.ps1` 单命令调用（把 6 步合并成 1 个回合）；② 严禁在 `run_command` 中用 `--detach`（Windows Job Object 会误杀 worker）；③ 重度长文（>5,200 字）使用 `-AllowTextSentinel -OutFile` 无损抓 Copy 原文（重度 KaTeX 渲染触发 2.5s CDP 冻结时脚本自动 `--wait-done` 抢救抓回；也可分两段 ≤4,500 字走 `report_task_done`），工作区内文件一律走 `-ContextFile` 而非 `-Attach`（免网页附件 30s 超时）。
  - **代理未开时自动拉起与 12 秒熔断降级**：若 `proxy_ok=false` 且 `config.json` 配有 `proxyExe`，自动拉起并轮询复检 ≤12 秒；未配置或超时再温和降级。

## 2. 质量守门规则

1. 派单前执行 `prepare-web.mjs` 确保页面为英文 `?hl=en` 且模型锁定 **`4 Neon` + `Thinking level: High`**，派单加 `--web-model Neon`。
2. 动代码前必须用 `read_file` 复核简报中给出的关键行，不盲信摘要。
3. 同一子任务最多委派 2 轮；超时或截断由主力接管收尾。

## 3. 全自动单命令一键闭环（免手动开程序 + 零截断 + 0 历史残留）

设 `$S = if ($env:AGY_GEMLATCH_SCRIPTS) { $env:AGY_GEMLATCH_SCRIPTS } else { Join-Path $env:USERPROFILE ".gemini\config\skills\gemlatch-web\scripts" }`：

### 首选入口：`run-gemlatch.ps1`（1 条命令跑完探活、锁模型、派单、无损抓全文与删对话）
```powershell
# 1) 重度长文档 / 讲义初稿（加 -AllowTextSentinel 让网页端完整吐出正文并抓 Copy 原文落盘 -OutFile，绕开 5,200 字符截断）
powershell -ExecutionPolicy Bypass -File "$S\run-gemlatch.ps1" `
  -Root "<当前工作区绝对路径>" `
  -PromptFile "<提示词.txt>" `
  -ContextFile @("相对路径/讲义.md") `
  -OutFile "<目标输出.md>" `
  -AllowTextSentinel

# 2) 大范围读码摸底 / Diff 审查
powershell -ExecutionPolicy Bypass -File "$S\run-gemlatch.ps1" `
  -Root "<仓库绝对路径>" `
  -Template recon `
  -Prompt "<明确排查问题、范围，最后调用 report_task_done 提交>" `
  -OutFile "<分析报告.md>"
```
*(执行 `run_command` 设 `WaitMsBeforeAsync: 10000`、`NotificationTimeoutSeconds: 300`，勿用 `--detach`。)*

### 独立分步工具（备用）
- 探活/常驻保活：`powershell -ExecutionPolicy Bypass -File "$S\ensure-gemlatch.ps1" -CheckOnly`（或 `-RunServices` + `IsDaemon: true`）；
- 锁模型：`node "$S\prepare-web.mjs"`；
- 独立零截断抓取最后一条网页回复：`node "$S\extract-last-reply.mjs" "<out_file>" "<chat_url>"`；
- 独立按精确 `chat_url` 清理临时对话（≤5 秒硬超时）：`node "$S\cleanup-chat.mjs" "<chat_url>"`。

## 4. 避坑与安全红线
- 调试 Chrome 窗口可压在后台，但**不要最小化**（避免后台节流导致 `exit 7` 截断）。
- 免费版 ngrok 必须清除 `HTTP_PROXY`/`HTTPS_PROXY` 直连（否则 `ERR_NGROK_9009`）。
- 严禁自动点击官方 Allow/Deny 卡片或绕过人机校验；严禁打印 `secret.key` 明文。
