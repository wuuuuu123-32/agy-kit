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
  3. **多文档 / 长日志 / 交接文档跨文件综合**：综合阅读 **≥ 3 份长 `.md`/`.txt`/`.log`/`.json` 或总计 >40KB** 的文字材料并提炼结论（配合 `--context-file`）。
  4. **PDF / 图片课件消化与重度讲义 / 长文初稿**：预计输出 **>5,000 字**或一次新建/大改 **≥ 3 份重度长文档**（配合 `--attach <文件>`、跨目录加 `--attach-any`，并显式指定 `--report-path` 落盘，防止 3KB stdout 截断）。
- **与原生 `flash` 子代理 / `context-mode` 的分工边界，及速度与质量防线**：
  - **不强塞网页端的速度/质量边界**：网页端单号严格串行且有 20–40 秒冷启动，**≤3,000 字中短文档、强交互局部快改、SVG/LaTeX 精细调版、急需秒级返回的小任务**绝不强塞网页端。
  - **秒级检索与看图隔离走 `flash` 或 `context-mode`**：批量验收截图（≥3 张图）QA、秒级磁盘/日志/多文档信息过滤，以及规格已完全冻结的 ≥3 个本地文件并发改写优先走原生 `flash` 子代理或 `context-mode`（`ctx_execute`/`ctx_index`/`ctx_search`）；严禁把核心架构决策或复杂深度推导降级丢给 `flash`。
  - **1~3 步轻任务、精准改代码与本地验收**（先 `recon` 摸清路径行号，再由主力 `read_file` 复核关键行并落盘）、多步骤网页点击/桌面交互均由主力或原生子代理完成。
  - **代理未开时自动拉起与 12 秒熔断降级**：若 `proxy_ok=false` 且 `config.json` 配有 `proxyExe`，先尝试用 `app_launch` 自动拉起并轮询复检 ≤12 秒；未配置或超时再温和降级。

## 2. 质量守门规则

1. 派单前执行 `prepare-web.mjs` 确保页面为英文 `?hl=en` 且模型锁定 **`4 Neon` + `Thinking level: High`**，派单加 `--web-model Neon`。
2. 动代码前必须用 `read_file` 复核简报中给出的关键行，不盲信摘要。
3. 同一子任务最多委派 2 轮；超时或截断由主力接管收尾。

## 3. 全自动闭环流程（免手动开程序 + 0 历史残留）

设 `$S = if ($env:AGY_GEMLATCH_SCRIPTS) { $env:AGY_GEMLATCH_SCRIPTS } else { Join-Path $env:USERPROFILE ".gemini\config\skills\gemlatch-web\scripts" }`：

### Step 1：1 秒探活
```powershell
powershell -ExecutionPolicy Bypass -File "$S\ensure-gemlatch.ps1" -CheckOnly
```

### Step 2：自动冷启动缺失组件
- `proxy_ok=false`：若 `config.json` 配置了 `proxyExe`（如本地 Clash/代理客户端路径），**先自动调用 `desktop-control` 的 `app_launch` 拉起 `cfg.proxyExe` 并轮询复检 `proxyPort` 最多 12 秒**；就绪即正常派单，若未配置或 12 秒超时则触发熔断，温和降级由主力/原生子代理完成。
- `gateway_ok=false` 或 `ngrok_ok=false`：使用 **`run_command(IsDaemon: true)`** 启动保活：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$S\ensure-gemlatch.ps1" -RunServices -Root "<当前工作区绝对路径>"
  ```
- `cdp_ok=false`：通过 `desktop-control` 的 `app_launch` 拉起带 `--remote-debugging-port=9222`、`--user-data-dir=<独立目录>`、`--proxy-server=http://127.0.0.1:<proxyPort>`、`--proxy-bypass-list=localhost;127.0.0.1;<local>`、`--lang=en-US` 的调试 Chrome 打开 `https://gemini.google.com/app?hl=en`。
- 目标目录与当前 `root` 不同时，运行 `& $cfg.gemlatchExe workspace set "<目标目录>" --port <gatewayPort>` 热切目录。

### Step 3：切干净英文对话并锁定 `4 Neon (High)`
```powershell
node "$S\prepare-web.mjs"
```

### Step 4：同步或 `--detach` 跨通道并行派单
```powershell
# 同步模式（等待期主力 0 Token）
& $cfg.gemlatchExe delegate --prompt "<明确范围、要求输出文件路径与行号并调用 report_task_done>" --mention $cfg.mention --template recon --web-model Neon --format json --port $cfg.gatewayPort --cdp-port $cfg.cdpPort

# 跨通道并行模式
& $cfg.gemlatchExe delegate --detach --prompt "<任务说明>" --mention $cfg.mention --template recon --web-model Neon --format json --port $cfg.gatewayPort --cdp-port $cfg.cdpPort
# ... 主力同步处理其他任务后收结果：
& $cfg.gemlatchExe wait <task_id> --format json --port $cfg.gatewayPort

# 附带 PDF/图片 & 长输出落盘（课件讲义 / 多文档综合）
& $cfg.gemlatchExe delegate --prompt "<明确需消化的附件与长文结构要求，最后调用 report_task_done 提交>" --mention $cfg.mention --attach "<PDF/图片/长文档路径>" --attach-any --report-path "$($cfg.gemlatchDir)\.runtime\reports\<id>.json" --web-model Neon --format json --port $cfg.gatewayPort --cdp-port $cfg.cdpPort
```

### Step 5：精确按 `chat_url` 用完即删（0 历史残留）
任务完成且不再需要 `--continue` 追问后，**必须**用返回 JSON 中的精确 `chat_url` 清理本次临时对话：
```powershell
node "$S\cleanup-chat.mjs" "<JSON返回的chat_url>"
```

## 4. 避坑与安全红线
- 调试 Chrome 窗口可压在后台，但**不要最小化**（避免后台节流导致 `exit 7` 截断）。
- 免费版 ngrok 必须清除 `HTTP_PROXY`/`HTTPS_PROXY` 直连（否则 `ERR_NGROK_9009`）。
- 严禁自动点击官方 Allow/Deny 卡片或绕过人机校验；严禁打印 `secret.key` 明文。
