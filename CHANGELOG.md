# 更新日志

## v1.9.5 (2026-12-28)

- **自主验证闭环技能 `skills/autonomous-verify-loop/`（v2.1.0）**：
  - 沉淀五层约束协议、7 大高频场景 `Feature Map`、绿/黄/红三区人工决策边界与轻量 `Eval Playbook`。
  - 新增结构化验证回执模块 `scripts/receipts.mjs`（按 `checker | canonicalTarget | policyDigest` 隔离键存储，采用 64 KiB 分块流式全量 SHA-256、外部依赖哈希、`startedAtMs` 防并发覆盖与 `nudgedRunIds` 防跨任务串扰）。
  - 新增 fail-closed 机械校验 CLI `scripts/auto-verify.mjs`（统一退出码 `0=passed / 1=failed / 2=env_error`）：覆盖 `study`（PyMuPDF 真实页树解析、`--manifest` 清单反向核对、同路径基线拦截、禁用正文内联豁免仅认外部策略、硬门禁与软线索分离）、`ship <preflight|verify-install|verify-remote>` 三阶段发布验收、`audio`（`ffmpeg -xerror` 完整解码 + `sleep/lecture` 分档 + 真实 SRT/VTT 字幕解析）、`pc-migrate`（只读快捷方式目标/工作目录/参数盘符 + UNC/无权限 `unknown_access` + `--since` / 快照 diff）、`hygiene`（委托 `agy-health.mjs`，中性汇报 0 轮子会话）及 `register` / `clear-task`。
- **回合收口门禁插件 `plugins/quality-gate/`（v2.1.0）**：
  - 仅挂 `Stop` 钩子（零热路径耗时，中位延迟 ~76 ms），完全基于结构化回执工作，零转录字符串正则、零 Git 推送越权；每条失败/漂移 `runId` 全会话最多提醒 1 次，遇 `USER_CANCELED`、`continuationActive=true`、`exit 2` 环境异常及 `token-guard >= 210K` 自动礼让；支持 `AGY_QUALITY_GATE_MODE=observe` 与 `AGY_QUALITY_GATE_DISABLE=1`。
- **安装器与回归测试**：`install.ps1`（`core`/`full`）同步安装与校验 `autonomous-verify-loop`、`full` 纳入第 9 个插件 `quality-gate`；新增 `tests/autonomous-verify.mjs` 与 `tests/quality-gate.mjs`（20 项对抗与 E2E 测试）并接入 `tests/check.ps1` 与 `scripts/agy-regress.mjs`。

## v1.7.0

- 持续接力支持按新单恢复。显式启用 AGY_RELAY_RESTART=idle 后，确认任务意外退出且用户空闲时尝试一次恢复。手动 STOP 优先，原单保留供复核。见 [启用与验收](NATIVE-RELAY-v1.7.md)。

- 新建原生接力默认不限制单数，持续模式移除本地十分钟和空闲两分钟截止。支持文件活动、停止及退出检测。旧队列保留原单数设置。

- [原生接力](NATIVE-RELAY-v1.7.md) 在同一 Gemini App 任务中读写后续本地文件，新增按轮启动保护、文件队列和回执验收。

- 新增后台文本直发和 auto 路由。常规网页单路与 Swarm 校验专用无头 Chrome 进程，拒绝接管可见浏览器。修正网页模型与 High 标签相连时的误判。详见 [共存验收](COEXIST-v1.7.md)。

- 增加可选 Win32 隔离桌面、单实例冲突保护及 UIA 归属检查。自动分配 Helium 和 Neon，短任务减少切换。网页单路核验 High，桌面任务只核验模型。

- 保留网页默认行为。CLI / MCP 增加桌面文件交接、禁止上云开关和前台策略。桌面默认不触碰窗口，单独的 wait 命令通过文件通知等待结果。
- 增加回执身份、文件稳定性、Office 包结构检查。自动操作窗口仍为实验功能。见 [验收记录](ACCEPTANCE-v1.7.0.md)。

## v1.6.0-dev（演进中）

- **对话固定中文命名与并发防丢锁库（`scripts/conversation-title-core.mjs`、`scripts/set-conv-title.mjs`）**：
  - 采用独立 SQLite WAL 锁库（`conversation-titles.db`，含 `revision` 版本号与一次性无损迁移旧 `.conv-titles.json`）+ 同会话跨进程 `wx` 互斥锁，彻底解决多会话并发丢记录与旧恢复覆盖新改名问题。
  - 取消 300 条静默裁剪，强化 UUID / 标题 / 回环地址校验、超时后自动 `GetConversation` 核对及 `--status` / `--unlock` / `--restore` / `--if-empty` / `--auto` 子模式。
- **`open-artifacts` v1.4.0**：
  - 集成对话标题管理：后端新增 `app_get_title_state` 与 `app_manage_title`（改名 / 锁定 / 恢复 / 解锁 / 采纳远端，写操作强制校验完整 `conversationId` 与 `expectedRevision`）。
  - 改用 `PRAGMA data_version` + 连接代次 `dbGeneration` + 项目配置签名缓存，放宽 SQL 过滤保留空标题真实长对话并支持超出最近 40 条会话定位。
  - 前端面板新增折叠式标题编辑器、`missing` 一键恢复条、`conflict` 对照处理、请求序号防乱序切换与焦点/可见性节流自动刷新。
  - 新增 `tests/conv-titles.mjs` 并发与端到端回归测试并接入 `tests/check.ps1`。

## v1.5.0 (2026-12-18)

- 截图审批强制绑定扫描批次，拒绝删页错批、页数不符和疑似空白页。重置后旧批次失效，重新扫描后才能审批。
- 五个 MCP 共用字节分帧。单独安装也要保留共享文件 `plugins/mcp-frames.mjs`。
- 记忆同名保存保留两份，关键词搜索复用内存文本并监听目录变更。
- 通知取消普通工具的全局后置钩子，轮末按日志统计工具请求，新增 -SkipMailboxNotify。
- 桌面助手串行复用，空闲回收，超时后不重放操作。网页任务增加派单预算检查、退避探测和有限提取宽限。
- 本版插件版本为 desktop-control、personal-memory、mailbox-notify 1.1.0，cover-pipeline 和 tandem-codex 1.0.1，open-artifacts 1.3.1。其余插件版本不变。
- 安装器保留本地笔记、配置及已有的 mcp_config.json。详见 [接手指南](AGENTS.md) 与 [验收记录](ACCEPTANCE.md)。

## v1.4.0 (2026-12-17)

### 新增
- **离线省额与速度审计套件（`scripts/bench/`）**：
  - `agy-audit.cjs`：只读统计本机 `transcript_full.jsonl` 的上下文分布、大上下文零缓存冷重算与工具输出长度（支持 `[from] [until]` 与 `--since` 参数，默认最近 7 天）。
  - `agy-speed.cjs`：关联 SQLite `steps.metadata` 核算模型与工具耗时占比及连续短命令分布（支持 `[start] [until]` 与 `--since`，内建 `qc` 一致性校验）。
  - `agy-hook-bench.cjs`：针对 `token-guard` 的纯临时目录合成基准与行为回归验证（支持 `--hook`，自动清理临时文件）。
- **`token-guard` 大上下文长间隔提醒**：当上下文 `≥120K` 且距上次有效模型响应已静默 `≥10 分钟` 时，在 `PreInvocation` 注入 0-Token 缓存失效预警（单次去重，阶段重置后恢复）。

### 改进
- **`token-guard` v2.1.0（`plugins/token-guard/`）**：从 `hooks.json` 移除高冷启动开销（~91ms/次）且与合并命令流互斥的 `PreToolUse` 自动 `rtk` 改写，仅保留 `PreInvocation` 统计与提醒（`hook.mjs` 对意外传入的 `PreToolUse` 保持直接 `allow` 兼容）。
- **安装器与回归测试（`install.ps1`、`tests/check.ps1`）**：同步安装并校验 `scripts/bench/` 3 个脚本；`check.ps1` 更新为验证无 `PreToolUse` 注册、长间隔提醒及 `bench` 语法/微基准闭环。

### 规则与文档
- **全局规则模板与文档（`rules/GEMINI.example.md`、`README.md`）**：融合日常提速 5 条规则（合并独立读取/检查、复用 Plan 结论、进度更新随实质操作同发、禁用 `Start-Sleep` 轮询、按风险合批验收）与 P0 省额卫生（先定位再分段读、阶段切换/长间隔恢复更新 `HANDOFF.md` 后 `/compact` 或开新会话、按需手动使用 `rtk`）。

## v1.3.0 (2026-12-16)

### 新增
- **离线回归测试与辅助脚本**：
  - `tests/check.ps1`、`tests/extract.mjs`、`tests/runner.fixture`：覆盖 `install.ps1`（`core`/`full`）、`token-guard` v2、`page-qa.mjs`、`run-gemlatch.ps1` 与 `extract-last-reply.mjs`。
  - `scripts/page-qa.mjs`：纯 Node.js 增量截图 QA 追踪（`reset` / `scan --expected --rubric` / `approve <页码|文件名|--all-pending>`），支持页数校验与 `<4KB` 疑似空白页拦截。
  - `scripts/diagnose.ps1`：Windows PowerShell 5.1/7 环境初诊工具（工具版本、系统错误事件、可选 UTF-8 日志尾部错误过滤）。
  - `scripts/HANDOFF.md`：长任务阶段交接模板。

### 改进
- **安装器补齐与校验（`install.ps1`）**：补装 `run-gemlatch.ps1`、`extract-last-reply.mjs` 及 `scripts/` 下 3 个辅助脚本；新增 `-Profile core|full`（默认 `full` 保留全部 8 个个人插件）与安装后完整性校验。
- **GemLatch 可靠性闭环（`gemlatch-web/`）**：
  - `prepare-web.mjs`：找不到干净 `/app` 首页时改为 CDP 新建专用空白页，不覆盖旧对话；支持 `--timeout-ms`，`MISSING` 立即失败并返回明确原因。
  - `run-gemlatch.ps1`：新增 `runner.lock` 独占锁、GUID 本次标识 `AGY_END`、工作区切换后忽略大小写复核、端到端统一超时预算、PS 5.1 `Start-Process` 空格路径引号转义，以及 `-RecoverFromReport`（只重提取、不重复派单）；失败保留原文件（覆盖前建 `.bak`）且不触发清理；清理前校验本次确属新创建会话。
  - `extract-last-reply.mjs`：`--wait-done` 超时明确失败（不抓旧文本），兼容 `AGY_END` 与 `GEMLATCH_DONE` 两种顺序及 12–32 位 `chat_id`，仅接受 `clipboard_hook` 验证正文，不回退摘要或误抓其他标签页。
  - `cleanup-chat.mjs`：收紧为单 `/app/<id>` 行容器、唯一 `.cdk-overlay-container` 菜单与包含 `Cancel`+`Delete` 的唯一确认弹窗。
- **`token-guard` v2（`plugins/token-guard/scripts/hook.mjs`）**：
  - 阈值更新为 `120K / 160K / 220K` 与阶段累计缓存 `≥1M`；支持 JSONL 增量扫描（冷启动大日志跳至尾部 4 MiB、跳过 >8 MiB 单行、文件头指纹防覆写漏重置）、按会话隔离状态文件与压缩后阶段重置；
  - 收紧 RTK 只读白名单，排除 `git branch -D/-d/-m`、`--fix`、`--add-noqa`、`-o`/`--output`、`--junitxml`、`--watch`、`--cache` 等写/阻塞参数。
- **调度规则统一（`rules/GEMINI.example.md`、`gemlatch-web/skill/SKILL.md`、`README.md`）**：
  - 收敛“默认 High 主导 + 本地脚本优先 + 按需 Flash/GemLatch”口径，取代 `v1.1.1`/`v1.2.0` 的“≥5 文件 / ≥50KB PDF 硬派单”规则；保留 Plan 阶段显式分工要求，移除互相冲突的 `--detach` 旧文案。

## v1.2.0 (2026-12-16)

### 新增
- **一键闭环封装 `gemlatch-web/run-gemlatch.ps1`**：将探活、按需拉起代理/网关/ngrok/调试 Chrome、热切工作区、`prepare-web.mjs` 锁模型、UTF-8 `--task-file` 同步 `delegate`、CDP 抓正文与用完删对话收拢为单条命令；避开 Windows `run_command` Job Object 误杀 `--detach` 子进程问题。
- **CDP 抓正文提取器 `gemlatch-web/extract-last-reply.mjs`**：利用 CDP 拦截 `navigator.clipboard.writeText` / `write` 并触发网页端回复原生 Copy 按钮，绕开 `report_task_done.summary` 5,200 字符截断。

### 改进
- **加固 `gemlatch-web/cleanup-chat.mjs`**：新增每步 4 秒 CDP 超时、15 秒看门狗与 `Page.bringToFront`。
- **同步 `gemlatch-web/prepare-web.mjs`**：干净 `/app` 首页不再强刷，等待模型按钮放宽至 25 秒并支持 `Open mode picker` 选择器。
- **静默过滤内部子代理通知（`plugins/mailbox-notify/scripts/hook.mjs`）**：通过 `isSubagentConversation` 识别无 `USER_INPUT` 的内部子代理并直接放行，消除“未命名对话完成”垃圾通知（可通过 `notifySubagents: true` 恢复）。

---

## v1.1.1 (2026-12-16)

### 改进
- **调度规则演进（已于 `v1.3.0` 精简替代）**：曾尝试将 GemLatch 与 Flash 设为最高优先级并加入 4 条硬性闸门。
- **代理自愈与质量/速度防线（`gemlatch-web/`）**：`config.example.json` 新增可选 `proxyExe` 字段，自动拉起代理。

---

## v1.1.0 (2026-12-16)

### 新增
- **原生省额插件 `plugins/token-guard/`（第 8 个插件）**：`PreToolUse` 白名单前置 `rtk` + `PreInvocation` 基于 `transcript.jsonl` 注入 0-Token `/compact` 提醒（原 `160K/260K/400K` 阈值已于 `v1.3.0` 调整为 `120K/160K/220K`）。
- **本地省 Token 工具集成脚本与示例配置**：新增 `scripts/install-token-tools.ps1` 与 `rules/mcp_config.example.json`。

---

## v1.0.0 (2026-12-16)

### 新增
- **gemlatch-web 协同套件**：`ensure-gemlatch.ps1`、`start-gemlatch-proxy.ps1`、`prepare-web.mjs`、`cleanup-chat.mjs`、`skill/SKILL.md`（早期文档中提及的 `--detach` 用法已于 `v1.2.0` 起禁用）。
- **7 个 Antigravity 原生/桥接插件**：`open-artifacts`、`mailbox-notify`、`tandem-codex`、`desktop-control`、`personal-memory`、`cover-pipeline`、`personal-skills`。
- **一键安装脚本 `install.ps1` 与全局规则模板 `rules/GEMINI.example.md`**。
