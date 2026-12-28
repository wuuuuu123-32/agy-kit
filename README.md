# agy-kit — Antigravity 自动化套件与个人插件合集

在 Windows 上用 AGY 接续项目、核对交付、管理插件和按需派单。基础脚本使用 Node.js 24+ 和 Windows PowerShell 5.1 或 PowerShell 7。项目定位和旧交接另需 Git。

## 从这里开始（v2.0.1）

| 我想做什么 | 最短路径 |
| --- | --- |
| 首次安装或升级 | 在仓库根目录运行 `& .\install.ps1 -DryRun` 预览，再按[安装步骤](#二快速安装windows)选择档位。[迁移与回退](docs/v2/migration.md) |
| 查项目进度 | 在项目目录问“现在有哪些事等我？”或运行 `snapshot inbox --short --workspace $PWD.Path`。优先看待核对、等你处理和待取回项。 |
| 换聊天接着做 | 说“继续上次的工作”或“继续第三个”。[新版使用指南](docs/guides/quickstart-v2.md) · [只读预览](CONTINUITY.md) |
| 核对单任务交付 | 运行 `snapshot show <编号> --verify --workspace $PWD.Path`，区分完成、取回、内容验收和采纳。 |
| 看项目与改动 | 运行 `node scripts/agy-map.mjs --brief --query <符号>`，一次汇总 Git 状态、符号位置与建议验证。 |
| 派单后超时 | [按原编号核实](DELIVERY.md)。先区分运行、完成、取回和内容验收，避免重复派发。 |
| 核对升级 | 运行 `node scripts/agy-health.mjs --effective --short`，区分当前安装批次证据与历史活动。 |
| 架构与错误码 | [架构与错误码](docs/architecture/overview.md) · [v2.0.1 验收记录](docs/v2/acceptance-v2.0.1.md) · [v2.0.0 历史验收](docs/v2/acceptance.md) · [模块维护](docs/maintenance.md) · [仓库约定](AGENTS.md) |

安装后在**登记任务时的项目目录**执行下列只读命令。只需运行符合当前目的的一条。查询不会激活任务或重派作业。

```powershell
$work = "$HOME/.gemini/config/scripts/agy-work.mjs"
node $work snapshot inbox --short --workspace $PWD.Path
node $work snapshot show T-123 --verify --workspace $PWD.Path
node $work task pickup --short --workspace $PWD.Path
node $work snapshot control-center --short --workspace $PWD.Path
node $work --help
```

第一条按优先级总结，第二条列出任务编号，第三条核对能否接续。没有记录时，先检查工作目录。若提示无法核实，保留原记录并排查工作库。源码试用可把 `$work` 指向仓库里的 `scripts/agy-work.mjs`。

### 相关手册

[公共工作流核心与只读概览](WORK-FOUNDATION.md) · 查看本项目记录、预览续作、区分外部完成和实际取回、按原设计核对测试回执。

[v1.8.0 更新方案](UPDATE-PLAN-v1.8.0.md) · [分阶段验收](ACCEPTANCE-v1.8.0.md) · [续作、任务中心、Token 仪表盘与免打扰](USAGE-v1.8.md)

[同用户原生任务接力与实测](NATIVE-RELAY-v1.7.md) 支持一次显式启动后通过本地文件夹静默续单。新队列默认不限制单数，依赖原生任务仍在执行。用 `relay status` 查文件活动，只有本机显式设置 `AGY_RELAY_RESTART=idle` 才允许新单触发空闲恢复，禁止盲目重派。

[未来优化方向与验收目标](FUTURE-OPTIMIZATIONS.md)

## 日常工具

### 查大文件与代码差异

在仓库根目录运行下面的例子。只读一个声明或区间时，可直接指定名称或行号。改过预算或上下文后，`--if-unchanged` 会按新范围重新读取。

```powershell
node scripts/agy-read.mjs scripts/agy-health.mjs --symbol runHealthAudit
node scripts/agy-read.mjs scripts/agy-health.mjs --pattern bundle_ready --context 0
node scripts/agy-read.mjs scripts/agy-health.mjs --range 10:40 --if-unchanged
node scripts/agy-read.mjs scripts/agy-health.mjs --mode diff
```

Git 差异分列已暂存和未暂存的修改，未跟踪文件会单独提示。非 Git 模式在本地状态目录保存文件摘要与最多 128 KiB 的开头预览，首次运行建立基线，后续与上一份比较。对不适合缓存正文的文件，避免使用非 Git 差异模式。工作区之外的文件不读取。

只需概览安装状态时用 `node scripts/agy-health.mjs --effective --short`。需要定位具体缺件再将 `--short` 换为 `--pretty`。跳过版本探测可加 `--skip-version`。

### 长输出精简

在仓库根目录执行示例。已安装时可换用 `~/.gemini/config/scripts/agy-brief.mjs`。安装器保留已有全局规则，按需合并 [规则模板](rules/GEMINI.example.md) 中的精简建议。

```powershell
$log = Join-Path $env:TEMP ('agy-test-' + [guid]::NewGuid().ToString('N') + '.log')
node --test tests/desktop.mjs *> $log
$rc = $LASTEXITCODE
node scripts/agy-brief.mjs $log --exit $rc
```

保留同一文件和路径供追查。需要复查时单独运行 `node scripts/agy-brief.mjs $log --lines 5:12 --budget 4000`。脚本中在补读前保存原退出码。上例由调用方管理临时文件，验收后及时清理。工具不持有历史记录，不拦截其他命令。仅在预期输出较长时使用，短输出、逐字核对、敏感内容直接按原流程处理。

支持 UTF-8 和带 BOM 的 UTF-16 普通文件，最多 16 MiB 和 30 万行。去掉 ANSI 控制序列并统一换行。默认摘要预算 1800 个 UTF-16 代码单元，可设 600–16000，非零退出码另占一行。超预算时优先展示首末诊断、统计、定位及部分首尾行，按原顺序标行号。候选行数并非失败数，长行可能截断，摘要不能保证覆盖全部错误。补读超预算会报错，需缩小范围或直接读取原文件。读取失败退出 2。不会自动脱敏，原文件仍是验收依据。见 [P1 实测与限制](ACCEPTANCE-v1.8.0.md#p1-实测记录)。

### 界面负载与按需节能

运行 `& ~/.gemini/config/scripts/agy-energy.ps1` 只读测量 AGY。显式使用 `-Mode Guard` 才会在两段采样均满足条件时尝试最小化后台窗口。不会常驻、修改电源设置或操作 Gemini。见 [测量、对照和恢复方法](ENERGY.md)。

### 一次定位 Git 项目中的多个符号

在仓库根目录运行。安装后可将脚本路径换为 `~/.gemini/config/scripts/agy-map.mjs`。已有全局规则的用户可按需合并 [规则模板](rules/GEMINI.example.md) 的执行节奏首条。

```powershell
node scripts/agy-map.mjs publishRelay restartReason
```

一次返回已跟踪文件数、顶层结构、已跟踪改动及各词的文件与行号。支持 0–6 个区分大小写的字面词，按参数顺序返回。每组 count 为过滤后总数，items 最多展示 16 个顶层项、10 个改动或每词 6 个命中行。不传词时跳过内容搜索。已知位置直接按行读取即可。

只用于允许查看的项目。忽略未跟踪文件和子模块内部改动，搜索跳过二进制文件。仅过滤部分常见敏感路径，文件名仍可能敏感。不回显源码或检索词。单个 Git 查询超 4 MiB 或 8 秒时报错，应缩小范围另查。并行读取期间工作区可能变化，修改前核对目标文件。

首轮本机交替测 10 对，排除一对预热。分步执行文件清单、已跟踪状态、两次字面搜索，对照上述一次查询。101 个文件、3 个改动、两组命中数 2 和 10 均一致。中位耗时从 370 ms 降到 264 ms，P95 从 384 ms 降到 303 ms。原始输出 4210 字符，摘要 721 字符。摘要省略正文及部分路径，按需补读。此处测量本地命令，未测模型轮次和端到端交付时间。

### 静默与选模

可以保持 Gemini App 打开。AGY 在独立的无窗口 Chrome 中执行网页任务。用 `--backend auto` 派发独立文本，用 `--backend background` 显式附带少量非敏感文本。需要仓库工具时选 `web`。原生任务模式仍受实例保护限制。见 [共存方案与实测](COEXIST-v1.7.md)。

见 [技术方案与验收](MODEL-QUIET-v1.7.md)。单路网页启用 Helium / Neon 自动选模，独立核对 High。桌面任务模式不显示思考等级，仅核验模型。桌面允许选择 isolated，在单独的 Win32 桌面内驱动 Gemini。普通桌面已有 Gemini 时不会强制退出或抢占。

### 在新聊天继续项目

回到同一项目，新开对话说“继续上次的工作”，只想了解进度就说“上次做到哪了”。多项未完时点名任务。使用全局规则受管段和 agy-workflow 技能时，代理会按规则在重要节点调用 task checkpoint，恢复时先用 task pickup 只读查找。没有进度记录时定位旧交付或查项目材料，不能保证还原未曾落盘的要求。见[接续用法和限制](CONTINUITY.md)。查上次任务的主会话、压缩、子会话和迟到通知用量，或接回原单，见[交付用量与只读等待](DELIVERY.md)。

### 桌面静默交接

[更新方案](UPDATE-PLAN-v1.7.0.md) · [验收流程](ACCEPTANCE-v1.7.0.md)。旧命令默认 web。以下命令在仓库根目录运行，仅用无敏感内容的合成任务。专用目录应为空且独立于工程。首次在 Gemini 任务模式手工连接该目录。

~~~powershell
$env:AGY_DESKTOP_ROOT = Join-Path $env:LOCALAPPDATA 'agy-desktop-demo'
New-Item -ItemType Directory -Path $env:AGY_DESKTOP_ROOT -Force | Out-Null
$cli = 'gemlatch-web/gemlatch-cli.mjs'
$r = node $cli delegate --backend desktop --prompt '生成一份示例日程表' --output-type xlsx | ConvertFrom-Json
$r.job.job_id
node $cli wait $r.job.job_id --wait-ms 600000
node $cli status $r.job.job_id
~~~

- 等待期间可在方便时自行告诉 Gemini「仅处理指定编号子目录中的 TASK.md」，将编号替换为上一步的 job_id。Gemini 不会自动消费目录。等待超时保留材料，status 随时复查。jobs 是派单台账，最新产物状态以 status 为准。read 对 Markdown 返回正文，对 Office 仅返回路径、摘要及大小。
- 默认 never 不启动或操作 Gemini。实验策略需 AGY_DESKTOP_UI 和 --foreground-policy 同时指定相同值。active_only 要求 Gemini 已在前台，idle_only 要求至少空闲 60 秒，allow 允许弹前。后两种可能打断用户。全部拒绝还原最小化窗口、复用非空输入框，不会自动重试。send_unknown 须查原单。
- 配好桌面目录后，auto 对 Office 或显式 isolated 且至少两份材料的单路任务选择桌面。Office 缺环境时拒绝。--local-only 在准备前拒绝云交接。--dry-run 桌面只验证输入并生成台账。
- 每单最多 16 个工作区相对文件（单份 8 MiB，合计 16 MiB）。共享目录的任务可互见，禁止放入隐私资料。文件存放在任务子目录，未自动删除。任务交给 Gemini 后可能上传云端并经 Drive 中转。

早期网页方案见 [GemLatch 0.7.2 升级方案](UPDATE-PLAN-v1.6.0.md) 与 [分阶段验收](ACCEPTANCE-v1.6.0.md)。已支持只读双路并发派单（`plan-swarm.mjs` + `run-swarm.ps1`）。

> 所有本机路径、代理端口、静态隧道域名与邮箱凭据均已脱敏并改为 `config.json` / 环境变量配置，不含私钥、Token 或运行日志。

---

## 一、核心模块一览

### 1. 使用说明

开发者先读 [AGENTS.md](AGENTS.md)。升级前查看 [验收记录](ACCEPTANCE.md)。

- **安装档位**：默认全量安装（9 个插件 + `gemlatch-web` / `agy-workflow` / `autonomous-verify-loop` 技能 + `~/.gemini/config/scripts/` 辅助脚本与 `scripts/bench/` 审计脚本）；轻量安装用 `& .\install.ps1 -Profile core` 仅装 `token-guard`、三个公共技能与 `scripts/`。可用 `-SkipMailboxNotify` 跳过本次安装通知插件，已安装的副本会保留。五个 MCP 依赖 `plugins/mcp-frames.mjs`，请通过安装器更新。已有 `GEMINI.md` 不会被覆盖，请手工合并 [全局规则模板](rules/GEMINI.example.md)。
- **GemLatch 网页派单**：详见 [调用手册](gemlatch-web/skill/SKILL.md)。请在当前 PowerShell 进程中以 `&` 调用并传数组（勿通过 `powershell -File` 跨进程传数组）。首次验证加 `-KeepChat`；正文默认需达 `-MinChars 1000` 并校验本轮 `AGY_END` 标识。失败或提取失败（退出码 `22`）时保留原文件与网页会话，可用 `-RecoverFromReport <report_json>` 仅重提取不重派；仅报告模式（无 `-OutFile`）不清理会话；覆盖已有文件会保留 `.bak` 备份。
- **增量截图 QA**：先执行 `node scripts/page-qa.mjs build/pages reset`（清空旧截图），渲染后运行 `node scripts/page-qa.mjs build/pages scan --expected <页数>`。只将 `pending` 页交给 Flash 检查，Flash 只需回传通过的页码，随后运行 `node scripts/page-qa.mjs build/pages approve --scan <scan_id> <页码...>`（升级后请先重新扫描）。文件变更、空图或疑似空白页（`<4KB`）都会保持未通过；切换验收标准可用 `--rubric <版本>`。
- **Windows 初诊与交接**：初诊运行 `powershell -ExecutionPolicy Bypass -File .\scripts\diagnose.ps1 -Hours 6`（可选 `-LogFile` 读取尾部错误摘要，分享前留意脱敏）；长任务阶段切换参考 [HANDOFF 模板](scripts/HANDOFF.md)。
- **离线省额/速度审计与微基准（`scripts/bench/`，Node 24+）**：
  - 省额与冷重算审计：`node scripts/bench/agy-audit.cjs [from] [until] [--since <YYYY-MM-DD|ISO>]`
  - 端到端速度复核：`node scripts/bench/agy-speed.cjs [start] [until] [--since <YYYY-MM-DD|ISO>]`（仅在 `qc.mismatch == 0` 时采信）
  - 钩子耗时与行为验证：`node scripts/bench/agy-hook-bench.cjs [--hook <path>]`
- **`token-guard`** 注册 PreInvocation 和 Stop。后者仅为单工作区主会话中有写文件记录的回复留本地定位，不存正文，不发起续轮。在 120K、160K、220K、阶段缓存读取累计 1M（当前至少 80K）或 120K 后静默十分钟时结合最近四轮给出建议，不自动压缩或换模型。阶段回落重置，无变化跳过写盘。见[上下文与分组选模](MODEL-QUIET-v1.7.md#上下文与分组选模)。
- **回归测试**：在 Windows PowerShell 5.1 或 PowerShell 7 下运行 `powershell -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1`。

### 2. 本地省 Token 工具栈与按需调度（`v1.1.0` 起）

配合全局规则模板 [rules/GEMINI.example.md](rules/GEMINI.example.md) 与安装脚本 [scripts/install-token-tools.ps1](scripts/install-token-tools.ps1)：

| 组件 | 作用 | 安装/集成方式 |
|---|---|---|
| **`context-mode` MCP** | `ctx_execute` / `ctx_batch` / `ctx_index` / `ctx_search`：将大输出（>200 行或 >10KB）的脚本、日志和网页锁在本地沙箱与 SQLite FTS5 索引中，按需切片返回 | `npm i -g context-mode` + `mcp_config.json`（`install-token-tools.ps1` 自动配置） |
| **`CodeGraph` MCP** | `codegraph_explore`：AST/调用链图索引，快速定位符号与影响面，减少整文件盲读 | `npm i -g @colbymchenry/codegraph` + `mcp_config.json` |
| **`RTK` (`rtk-ai/rtk`)** | 压缩只读 `git`、`pytest`、`cargo`、`tsc`、`eslint`、`gh`、`grep`、`log` 等输出（建议在复杂只读命令中按需手动前置 `rtk`） | 下载 `rtk.exe` 至 `~/.local/bin/rtk.exe` 并加入 `PATH` |
| **`token-guard` 插件** | `PreInvocation` 增量扫描 `transcript.jsonl`，在跨过阈值或大上下文长间隔静默恢复时注入 0-Token `/compact` 预警 | 随 `install.ps1` 自动安装至 `~/.gemini/config/plugins/token-guard/` |
| **`scripts/bench/`** | 离线只读审计本机日志的 Token/冷重算、端到端模型/工具耗时及 hook 微基准 | 随 `install.ps1` 安装至 `~/.gemini/config/scripts/bench/` |

### 3. `plugins/` — 9 个 Antigravity 适配插件

| 插件 | 类型 | 说明 | 原仓库 / `agy` 分支 |
|---|---|---|---|
| `token-guard` | Hooks | 基于 `transcript.jsonl` 增量统计的 0-Token `120K/160K/220K`、阶段 `≥1M` 缓存与长间隔静默 `/compact` 预警 | 本仓库原生 |
| `quality-gate` | Hooks | `Stop` 回合收口门禁（v2.1）：仅消费 `autonomous-verify-loop/scripts/receipts.mjs` 结构化回执，核查未通过项、已登记零回执任务与验后文件/依赖漂移；零转录正则、零 Git 推送越权、每条失败 `runId` 全会话最多提醒 1 次，支持 `AGY_QUALITY_GATE_MODE=observe` 与 `AGY_QUALITY_GATE_DISABLE=1` | 本仓库原生 |
| `open-artifacts` | MCP App + Hook + Rule | 产物文件夹侧边栏可视化面板 + 写入追踪 + 一键资源管理器打开 + 固定中文标题锁定/改名/一键恢复（v1.4.0） | [dsh-open-artifacts (`agy`)](https://github.com/wuuuuu123-32/dsh-open-artifacts/tree/agy) |
| `mailbox-notify` | Hooks + Worker | 任务完成 / 出错 / 长时间等待回答自动发邮件或 ntfy 提醒，独立后台 worker 不卡主进程 | [dsh-mailbox-notify (`agy`)](https://github.com/wuuuuu123-32/dsh-mailbox-notify/tree/agy) |
| `tandem-codex` | MCP + Skill | 按需桥接 `dsh-tandem`（Codex 并发派单、GPT 盲审会审、机械验收闭环） | [dsh-tandem (`agy`)](https://github.com/wuuuuu123-32/dsh-tandem/tree/agy) |
| `desktop-control` | MCP + Skill | Windows 原生 UIA / Win32 后台窗口截图、读树与不抢焦 GUI 操控（零外部依赖，开箱即用） | 本仓库原生 |
| `personal-memory` | MCP + Skill | 跨会话长期记忆库检索与落盘（兼容 `~/.mnemon` 文档目录） | 本仓库原生 |
| `cover-pipeline` | MCP + Skill | 桥接本地 AI 翻唱流水线 `dsh-cover-pipeline` 的全部 9 个工具 | 桥接上游 |
| `personal-skills` | Rules + 同步脚本 | AGY 原生适配规则 + 可配置的 `sync-skills.mjs` 技能桥接同步壳 | 本仓库原生 |

---

## 二、快速安装（Windows）

```powershell
git clone https://github.com/wuuuuu123-32/agy-kit.git
cd agy-kit

# 先预演，查看 new_files、update_files、retire_files、drifted_skip
& .\install.ps1 -DryRun

# 默认安装 9 个插件、三个公共技能及脚本。只装 token-guard 插件可追加 -Profile core
powershell -ExecutionPolicy Bypass -File .\install.ps1

# 可选扩展，需要联网。安装并配置本地省 Token MCP（context-mode + codegraph，可选指定 -Proxy）
# powershell -ExecutionPolicy Bypass -File .\scripts\install-token-tools.ps1

# 可选：如果还没有全局 GEMINI.md，可追加 -InstallGlobalRuleTemplate
# 可选：只装指定插件，例如 -Plugins open-artifacts,desktop-control,token-guard
```

预演仅列程序文件计划，未执行规则合并、注册或回滚。选择 `core` 不会卸载以前装过的插件。升级时可加 `-StrictBundle`，遇到漂移会保留相应文件并以 2 退出，其他文件可能已更新。先查看差异和备份，再决定如何合并。回退范围见[维护说明](docs/maintenance.md)。

重装会保留安装目录中已有的 `mcp_config.json`。如果改过安装位置，请核对其中的脚本路径。桥接插件可在安装副本的对应服务下设置 `env`，用 `tools/list` 核对上游是否加载。请勿把本机配置写回仓库模板。

安装完成后按需补齐以下本地配置。
1. **GemLatch**：编辑 `~/.gemini/config/skills/gemlatch-web/scripts/config.json`，填入你本机的 `gemlatch.exe`、`ngrok.exe`、静态域名与代理端口。
2. **桥接型插件环境变量**（按需设置，不用的插件可忽略）：
   - `AGY_MAILBOX_NOTIFY_DIR` / `AGY_MAILBOX_NOTIFY_CONFIG`（指向 `dsh-mailbox-notify` 与 `config.json`）
   - `AGY_TANDEM_DIR` / `AGY_TANDEM_WORK_ROOTS`（指向 `dsh-tandem` 与允许工作目录）
   - `AGY_COVER_PIPELINE_DIR`（指向 `dsh-cover-pipeline`）
   - `AGY_DEFAULT_WORKSPACE` / `AGY_BLENDER_ROOT`（供 `open-artifacts` 自定义默认目录）
3. **个人技能同步**：复制 `plugins/personal-skills/skills-map.example.json` 为 `skills-map.json`，填入你本机各技能目录后运行 `node sync-skills.mjs`。

---

## 三、许可协议

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）许可：除 Anthropic 及其关联方与 Claude 相关系统外，其他所有个人与组织均享有等同于 MIT 的宽松使用权限。
