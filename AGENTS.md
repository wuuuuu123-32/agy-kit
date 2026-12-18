# agy-kit 新接手 Agent 研发指南

v1.6.0 开发中（P0–P3 已验证并本机部署，P4–P5 待评估），见 [GemLatch 0.7.2 升级方案](UPDATE-PLAN-v1.6.0.md) 与 [分阶段验收](ACCEPTANCE-v1.6.0.md)。只读 Swarm 已支持 `plan-swarm.mjs` 清单生成与 `run-swarm.ps1` 双路并发派单（共享 `runner.lock` 与 `>=0.7.2 / tools>=14` 版本守卫）。

> 适用对象：新接手或首次参与 agy-kit 研发、调试、性能优化或问题排查的 AI Agent 与开发者。
> 当前版本：`v1.5.0`（基于 `v1.4.0 / 29b9889`）｜运行平台：Windows + Node.js 24+ + PowerShell 5.1 / 7+｜官方仓库：`https://github.com/wuuuuu123-32/agy-kit`

---

首次接手先读 [更新方案](UPDATE-PLAN.md) 和 [验收记录](ACCEPTANCE.md)。勿把本地实测数字当作性能保证。

## 一、项目定位与核心设计哲学

`agy-kit` 是 **Antigravity（AGY）Windows 自动化套件与个人插件合集**，核心目标是在不牺牲工程正确性的前提下，**压缩日常工具调用延迟** 并 **最大化节省主模型额度**。

研发任何改动前，先理解三条底层设计哲学：

1. **三层按需调度，默认 High 主导**：
   - **High 主力模型**：负责复杂推导、架构决策、疑难根因定位、关键复核与最终交付。
   - **原生 `flash` / `flash_lite` 子代理**：仅用于批量视觉抽检、秒级信息过滤与规格完全冻结的多文件机械改写，只回传简短结论或页码缺陷。
   - **`gemlatch-web` 网页端**：仅用于预计新增 `≥ 8,000 字` 的独立长稿或过滤后仍需大量跨材料综合且允许等待的场景。`≤ 5 页` 短交付、强交互局部快改、SVG/LaTeX 精细排版禁止走网页端。
   - **本地确定性脚本优先**：能用本地脚本（统计、正则/AST 查找、日志离线审计、增量渲染检查）解决的，不耗模型 Token。
2. **零外部 npm 依赖**：
   - 全部 8 个内置插件与核心脚本（`page-qa.mjs`、`scripts/bench/*`）均基于 Node.js 24+ 内置标准库（`node:fs`、`node:path`、`node:crypto`、`node:sqlite` 等）与 Windows 原生 PowerShell 编写，仓库根目录**没有 `package.json` / `node_modules`**，拉起即跑，避免原生模块编译和依赖漂移。
   - 唯一借助全局 npm 安装的外部 MCP 工具是 `context-mode` 和 `@colbymchenry/codegraph`（由 `scripts/install-token-tools.ps1` 单独安装）。
3. **宁可离线审计，不做高税热路径钩子**：
   - Windows 上每次 hook 触发都需要冷启动一个 Node 进程（约 60–100ms 税）。
   - `v1.4.0` 最核心的架构转向就是**移除 `token-guard` 的 `PreToolUse` 自动改写钩子**，把高频观测/统计下沉到 `scripts/bench/` 离线只读审计，只保留 `PreInvocation` 的本地提示（仍有进程开销）。任何新功能如果打算挂 `*` 通配 `PreToolUse` / `PostToolUse`，**一票否决**。

---

## 二、源码、安装目录与外部依赖的映射关系

**最重要的一条认知**：修改仓库源码**不会自动在当前 AGY 中生效**！AGY 实际加载的是安装目标目录中的副本。

| 角色 | 路径（Windows） | 说明与注意事项 |
|---|---|---|
| **开发源码仓库** | 仓库根目录 | Git 源码库，所有开发、单测与发版都在这里进行。 |
| **本地安装目标（生效目录）** | `C:\Users\<user>\.gemini\config\` | 由 `install.ps1` 拷贝生成：`plugins/`、`skills/gemlatch-web/`、`scripts/`、`scripts/bench/`。 |
| **全局规则文件** | `C:\Users\<user>\.gemini\config\GEMINI.md` | **注意**：`install.ps1` 默认**不会覆盖**已存在的 `GEMINI.md`！修改 `rules/GEMINI.example.md` 后需提示用户或按授权手工合并并保留备份。 |
| **AGY 运行时数据** | `C:\Users\<user>\.gemini\antigravity\` | 含会话产物与日志 `brain/<convId>/`、插件持久化目录 `plugin_data/`（对应 hook/MCP 运行时的 `PLUGIN_DATA` 环境变量）、会话索引 `conversation_summaries.db`（含 `-wal`）。 |
| **历史长期记忆库** | `C:\Users\<user>\.mnemon\` | 外部只读数据源（`runtime/USER.md`、`runtime/MEMORY.md`、`documents/active/*.md`），被 `personal-memory` 检索。本机规模达数百篇（数 MB）。 |

### 部署与占位符机制

- `install.ps1` 拷贝每个插件的 `mcp_config.json` 时，会自动把字符串 `__PLUGIN_ROOT__` 替换为实际安装目录（将 `\` 转为 `/`），并以 UTF-8 无 BOM 写盘。
- 如需让插件代码改动在本机生效：必须执行 `& .\install.ps1`（或指定 `-Plugins <name>`），然后 **重启 AGY 或新建一个 Antigravity 对话**（Hooks 与 MCP Server 通常在会话启动或插件重载时读取配置）。

### 原生插件 vs 上游桥接插件

| 归属分类 | 插件名 | 上游 / 依赖说明 |
|---|---|---|
| **本仓库原生** | `token-guard`、`desktop-control`、`personal-memory`、`personal-skills` | 全部核心逻辑在本仓库内维护。`desktop-control` 内置 55KB `win32-helper.ps1`，零外部依赖开箱即用。 |
| **适配 / 同步自 DSH 上游** | `open-artifacts`、`mailbox-notify`、`tandem-codex` | 对应 `dsh-open-artifacts`、`dsh-mailbox-notify`、`dsh-tandem` 的 `agy` 适配。其中 `mailbox-notify` 与 `tandem-codex` 可通过环境变量复用本机 DSH 配置或二进制路径。 |
| **纯桥接上游** | `cover-pipeline` | 将请求桥接到本机已部署的 `dsh-cover-pipeline`（通过 `AGY_COVER_PIPELINE_DIR` 指定）。 |

---

## 三、仓库目录与模块全景

### 1. `plugins/` — 8 个 Antigravity 插件

| 插件名 | 形态 | 入口文件 | 热路径影响 | 核心环境变量 / 配置 |
|---|---|---|---|---|
| `token-guard` | Hook | `hooks.json` (`PreInvocation`) -> `scripts/hook.mjs` | 低（仅每轮 `PreInvocation` 增量读 transcript 尾部） | `PLUGIN_DATA` |
| `mailbox-notify` | Hook + Worker | `hooks.json` (`PreInvocation`, `PreToolUse[ask_question]`, `PostToolUse[ask_question]`, `Stop`) -> `scripts/hook.mjs`, `scripts/worker.mjs` | 按轮结算，普通工具不启动通知钩子 | `AGY_MAILBOX_NOTIFY_DIR`, `AGY_MAILBOX_NOTIFY_CONFIG`, `AGY_NOTIFY_KEEP_DSH_TAG`, `AGY_NOTIFY_DRYRUN`, `PLUGIN_DATA` |
| `open-artifacts` | MCP App + Hook + Rule | `scripts/mcp-server.mjs`, `ui/app.html`, `hooks.json` (`PostToolUse[write_file\|edit_file]`) -> `scripts/track-hook.mjs`, `rules/AGENTS.md` | 中低（Hook 仅匹配文件写操作。MCP 按 `PRAGMA data_version` + 连接代次缓存并复用 `scripts/conversation-title-core.mjs`） | `PLUGIN_DATA`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `AGY_CONV_TITLES_DB`, `AGY_DEFAULT_WORKSPACE`, `AGY_BLENDER_ROOT`, `DSH_ARTIFACT_ROOT` |
| `desktop-control` | MCP + Skill | `scripts/mcp-server.mjs`, `scripts/win32-helper.ps1`, `skills/desktop-control/SKILL.md` | 中（仅调用 GUI 工具时触发，但按需复用 PS 5.1） | 无（零外部依赖） |
| `personal-memory` | MCP + Skill | `scripts/mcp-server.mjs`, `skills/personal-memory/SKILL.md` | 中（首查加载，后续监听目录变更） | 无（默认读写插件内 `notes/`，只读 `~/.mnemon`） |
| `tandem-codex` | MCP + Skill | `scripts/mcp-server.mjs`, `skills/tandem/SKILL.md` | 低（按需调用） | `AGY_TANDEM_DIR`, `AGY_TANDEM_WORK_ROOTS`, `ANTIGRAVITY_CONVERSATION_ID` |
| `cover-pipeline` | MCP + Skill | `scripts/mcp-server.mjs`, `skills/cover-pipeline/SKILL.md` | 低（按需调用） | `AGY_COVER_PIPELINE_DIR` |
| `personal-skills` | Rules + 同步脚本 | `rules/AGENTS.md`, `sync-skills.mjs`, `skills-map.example.json` | 无（手动运行同步脚本） | `AGY_SKILLS_MAP` |

### 2. `gemlatch-web/` — Gemini 网页端自动化派单模块

- `run-gemlatch.ps1`：单任务长稿主调度脚本（参数校验 -> 代理与服务就绪 -> 切工作区 -> `prepare-web.mjs` -> 调 `gemlatch delegate` -> `extract-last-reply.mjs` -> `cleanup-chat.mjs` -> 输出单行短 JSON）。支持 `-RecoverFromReport` 断点抢救，并与 `run-swarm.ps1` 共享 `runner.lock`。
- `plan-swarm.mjs` & `run-swarm.ps1`：只读 Swarm 并发调度链路。`plan-swarm.mjs` 生成带 `review`/`recon` 模板、依赖与安全相对 `context_files` 的批次清单；`run-swarm.ps1` 获取共享 `runner.lock`、校验网关 `>=0.7.2` 且 `tools>=14`、按需切换并在 `finally` 还原工作根、调用 `gemlatch delegate-batch`（支持 `-Resume` 并拦截已取消批次）、输出脱敏摘要（仅记 `summary_chars`，不含正文与提示词）。
- `prepare-web.mjs` / `extract-last-reply.mjs` / `cleanup-chat.mjs`：通过 Chrome CDP 操控已登录的 Gemini 网页页签。提取优先通过拦截剪贴板/Markdown 源码保证公式与长文不截断。
- `ensure-gemlatch.ps1` / `start-gemlatch-proxy.ps1` / `config.example.json`：本机服务与 ngrok 隧道拉起（所有真实路径/端口/域名存于未追踪的 `config.json`）。
- `skill/SKILL.md`：安装到 `~/.gemini/config/skills/gemlatch-web/SKILL.md`，向模型约束调用语法。

### 3. `scripts/`、`rules/` 与 `tests/`

- `scripts/page-qa.mjs`：零依赖渲染截图增量 QA 状态机（`reset` / `scan` / `approve`，缓存存放在渲染目录父级的 `.<dir>.qa.json`）。
- `scripts/conversation-title-core.mjs` & `scripts/set-conv-title.mjs`：独立 SQLite WAL 锁库（`conversation-titles.db`）+ 同会话跨进程互斥锁 + `ConversationService` 固定中文标题管理核心与薄包装 CLI。
- `scripts/diagnose.ps1`：Windows 初诊脚本（输出系统/进程与指定 `-LogFile` 的 UTF-8 错误摘要 JSON）。
- `scripts/HANDOFF.md`：跨阶段交接模板。
- `scripts/install-token-tools.ps1`：安装与配置 `context-mode`、`codegraph` MCP 及 `mcp_config.json` 片段合并。
- `scripts/bench/`：离线只读审计与微基准套件（`agy-audit.cjs` 统计省额与冷重算、`agy-speed.cjs` 统计端到端耗时且内置 `qc.mismatch` 校验、`agy-hook-bench.cjs` 压测 hook 耗时与行为）。
- `rules/GEMINI.example.md` & `rules/mcp_config.example.json`：全局规则模板与 MCP 配置参考。
- `tests/check.ps1`、`tests/extract.mjs`、`tests/runner.fixture`、`tests/update.mjs`、`tests/conv-titles.mjs`：全仓库自动化回归入口。

---

## 四、关键架构契约与避坑指南（新 Agent 必读）

### 1. Windows PowerShell 5.1 硬兼容
本机虽可能安装了 `pwsh 7`，但 AGY 与外部终端默认经常调用 **Windows PowerShell 5.1**（`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`）。编写或修改任何 `.ps1` 必须严格遵守：
- **禁止**使用 PS 7 语法：`&&`、`||`、三元运算符 `a ? b : c`、空合并 `??`。语句连接用 `;` 并检查 `$LASTEXITCODE` 或 `$?`。
- **UTF-8 无 BOM 读写**：PS 5.1 的 `Set-Content -Encoding UTF8` 默认带 BOM，写 JSON / Markdown / 脚本互操作文件时统一用 `[System.IO.File]::WriteAllText($path, $text, [System.Text.UTF8Encoding]::new($false))`。读 UTF-8 文件用 `Get-Content -Encoding UTF8` 或 `[IO.File]::ReadAllText`。
- **跨进程与数组参数**：调用 `run-gemlatch.ps1` 必须在当前 PowerShell 进程使用 `&`（如 `& ...\run-gemlatch.ps1 -RequiredSection @('一','二')`），**严禁**用 `powershell -File ...` 跨进程传数组。
- **空格与中文路径引号**：传参给外部 exe 时注意 PS 5.1 历史引号吞没缺陷，参考 `run-gemlatch.ps1` 内的 `Format-WinArg` 处理。

### 2. Node.js 24+ 零外部依赖约束
- 保持无需 `npm install` 即可运行。允许并鼓励使用 Node 24 原生内置能力（如 `open-artifacts` 已使用的 `import { DatabaseSync } from 'node:sqlite'`、`node:test`、`node:crypto`）。
- 新建工具脚本优先用 `.mjs`（或与 `scripts/bench/*.cjs` 保持 `.cjs`），勿随意把 `.mjs` 改成混合 CommonJS 导致相对路径 ESM 导入断裂。

### 3. Antigravity Hooks 契约与性能红线
- **`PreToolUse` 返回值硬约束**：放行必须输出 `{"decision":"allow"}`！输出 `{}` 会被 AGY 宿主判定为 **deny**（详见 `plugins/mailbox-notify/scripts/hook.mjs` 及 `tests/update.mjs` 放行断言）。
- **其他 Hook（`PreInvocation` / `PostToolUse` / `Stop`）**：无注入信息时输出 `{}`，有注入时遵循 AGY hook 输出格式。**任何情况下禁止抛未捕获异常退出非 0**，必须在 `.catch()` 兜底输出 `{}`（或 `PreToolUse` 兜底 `allow`），否则会阻塞 Agent 工具调用。
- **禁止新增高频热路径钩子**：不要注册 `PreToolUse: "*"` 或 `PostToolUse: "*"`。如果必须统计整轮工具调用，优先在 `PreInvocation` 记录位置、在 `Stop` 增量结算。

### 4. 单测中的隐式源码切片锚点（极易踩坑！）
`tests/check.ps1` 第 4 部分为了在不触发真实网页/代理的前提下离线测试 `gemlatch-web/run-gemlatch.ps1` 的收尾提取与引号转义逻辑，使用了**源码文本精确切片拼接**：
- 查找标记 `$partial = $null`，截取从该行起到末尾的代码，拼在 `tests/runner.fixture` 后面运行 11 组校验用例（`missing`、`freeze`、`empty`、`short`、`truncated`、`section`、`oldchat`、`recover`、`valid`、`grace`、`expired`）。派单边界测试也截取从 `if ($remForDel -lt 55)` 到 `$delArgs =` 的片段。
- 查找标记 `function Format-WinArg` 到 `function Get-RemainingSec` 之间的源码，动态加载测试含中文空格路径的参数转义。
> **警告**：如果你在修改 `run-gemlatch.ps1` 时移动、重命名了 `$partial = $null`、`function Format-WinArg` 或 `function Get-RemainingSec`，或者调整了函数排列顺序，`tests/check.ps1` 会直接报错！改动上述位置时必须同步检查并更新 `tests/check.ps1` 和 `tests/runner.fixture`。

### 5. GemLatch 失败恢复与防重派契约
- `run-gemlatch.ps1` 失败或返回退出码 `22`（回执或提取失败）时，**保留原有 `-OutFile` 文件和网页对话不清理**，优先让用户/Agent 通过 `-RecoverFromReport <report_json>` 从 `reports/` 里的回执和 `meta` 文件直接重新提取，避免同一任务重复网页派单。
- 覆盖已存在文件前通过 `[IO.File]::Replace` 保留 `.bak` 备份。必须校验本轮随机生成的 `AGY_END: <tsTag>` 标识，防止错抓上一轮残留回复。
- 提取阶段改进预算守卫时，切忌因为总预算所剩无几而强行在网页已生成完正文的最后几秒硬掐断提取，应优先在**派单前**严格截断，派单完成后为提取留出合理收尾宽限或清晰输出可恢复路径。

### 6. 检索与缓存选型红线（已踩坑实证）
- 中文短词保持子串匹配。FTS5 trigram 的 MATCH 无法匹配不足三个字符的查询。热查询不要逐文件 stat。
- **`desktop-control` 不要默认开启 UIA 控件树短期缓存**：桌面客户端存在异步刷新、焦点切换和延时弹窗，即便“操作后失效”仍极易因异步 UI 变化导致读到陈旧坐标点歪。提速应聚焦 **按需常驻 PowerShell 工作进程 + 空闲自动回收 + 超时自动重启 + 批处理/局部截图**。

### 7. 脱敏与语言规范
- 严禁将任何 `config.json`、`skills-map.json`、`*.bak*`、`.state/`、`.data/`、`notes/`、邮箱账号/授权码、API Token、静态隧道域名或个人路径硬编码进仓库文件（参见 `.gitignore`）。
- 所有文档、代码注释、Commit 信息以及与用户的沟通，统一使用 **简体中文**。

---

## 五、当前实现与验收边界

基线为 `v1.4.0 / 29b9889`，以下为 v1.5.0 的行为与约束。先看 [更新方案](UPDATE-PLAN.md) 和 [验收记录](ACCEPTANCE.md)，再对照当前工作树。切勿把源码通过回归当作已安装或已发布。

| 场景 | 现有行为 | 再改时必须保留 |
|---|---|---|
| 截图验收 | `scan --expected N` 生成批次，`approve --scan ID 2 3` 按原页码审批。升级后先重扫。 | 校验全部文件名、完整哈希和批次。增删、改图、预期数量不符或过期时不能批准。小于 4096 字节的图必须复核并重新渲染。交付前检查页数、pending 与 suspect_blank。 |
| 五个 MCP | `plugins/mcp-frames.mjs` 先切字节再解码，兼容 Content-Length 和逐行 JSON。包括 cover-pipeline。 | 插件依赖上两级的共享文件，不能只复制单个插件目录。安装器按需拷贝。测中文、表情、拆包和粘包。 |
| 邮件 | 仅 ask_question 有工具前后钩子。首个 PreInvocation 记录偏移，Stop 读取增量 PLANNER_RESPONSE.tool_calls。 | 同轮后续模型调用不能覆盖起点。有调用 ID 才能去重。统计的是请求数，工具可能尚未完成。缺日志、截断、轮转、坏行或增量超过 16 MiB，计数为未知，保留耗时与错误等通知路径。 |
| 记忆 | 新建用 UUID 和独占写入。关键词首查加载，目录变化按需刷新，30 秒后下次检索复核元数据。空查询仍按修改时间取近期条目。 | 保留中文单字、双字和原评分。监听有延迟，外部写入不保证即时一致。不得把个人 notes、配置或状态打包。 |
| 桌面 | `helper-client.mjs` 按需启动 PS 5.1。整次工具调用串行，空闲 90 秒回收，单次默认 30 秒。 | 超时只终止助手，下次调用重建。禁止自动重放点击、输入和启动。复用进程时每次重新观测界面，清空临时状态。 |
| 网页任务 | 准备前不足 30 秒退出。派单前不足 55 秒返回 124。其余按剩余减 25 秒派单。提取预算上限 90 秒，允许用到原截止后 10 秒。 | 提取窗口小于 5 秒返回 22 和 extract_budget_exhausted，保留回执，恢复模式单独给 90 秒。这里约束传给子进程的预算，外部程序和清理耗时不保证按绝对时刻停止。 |

### 本机复核与后续维护

2026-12-18 已在原仓库完成双版本回归和本机增量部署。详见 [验收记录](ACCEPTANCE.md)。自 v1.5.0 起，本指南纳入 Git 跟踪。后续改动须同步维护相关测试、验收记录和升级说明。

- 重置截图时撤销旧批次，保留未变内容的通过摘要。需要完整重验时使用 `reset --clear-cache`。两种重置都会删除截图。
- 首装按目标路径展开 MCP 模板。重装保留已有 mcp_config.json，移动安装目录或改变启动参数后须核对路径并手工合并。路径配置只放在安装目录。不要将实际配置或个人目录纳入 Git。
- 验收桥接插件时既要检查 initialize，也要按安装配置加载 env 后检查 tools/list。上游路径缺失时初始化仍可能成功。检查 AGY 的 language_server 子进程，区分独立测试和真实宿主加载。
- 回滚前核对当前摘要，只恢复备份清单中本次覆盖且未再次修改的文件。新增模块需确认无调用方后移出。单独核对两个桥接配置备份，保留后续新增的配置与笔记。重新加载后再查工具清单。

### 后续联调

- 联调时优先比对通知阈值、无 ID 的重复日志、长任务日志轮转和真实客户端重载。不要用真实邮箱、已登录网页或有写入副作用的动作做默认回归。
- `open-artifacts` 已缓存索引，日志超过 8 MiB 时只取尾部 4 MiB，缓存最多 30 个会话。先测面板响应再考虑索引重写。
- 保持本地规则调度，暂缓通用任务缓存、运行时熔断中间件和全文数据库。

---

## 六、开发、验证与发布标准流程

### 1. 日常修改与回归测试

```powershell
# 在仓库根目录运行完整回归测试（PS 5.1 与 pwsh 7 均可）
powershell -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
```

当前测试套覆盖 10 组：
1. `install.ps1 -Profile core`、full 和指定插件的独立临时目录安装完整性。
2. `token-guard` v2.1 全状态机（`68KB`、`120K/160K/220K` 去重、压缩回落重置、`1M` 阶段缓存、小文件头哈希防伪增量、超大日志截尾、`PreToolUse` 空输出、`>=120K & >=10m` 静默告警）。
3. `page-qa.mjs`（`reset`、`scan --expected`、页码 `approve`、`stale_scan`、增量重扫、`suspect_blank`）。
4. `gemlatch-web/run-gemlatch.ps1` 11 组离线状态机 + `Format-WinArg` 中文带空格路径引号转义。
5. `tests/extract.mjs` 离线 CDP mock 测试。
6. `scripts/diagnose.ps1` PS 5.1 UTF-8 中文日志输出。
7. `scripts/bench/*.cjs` 语法检查与 `agy-hook-bench.cjs` 微基准校验。
8. `tests/update.mjs`（14 项）：覆盖截图、五个 MCP、记忆、通知与桌面助手（含短 `elementId` 映射与字符串 `windowId` / `target` 归一化）。
9. `tests/swarm.mjs`（9 项离线场景）：覆盖 `plan-swarm.mjs`（`recon` / `context_files` / 防越界）、`0.6.4` 版本错配拒单、跨入口 `runner.lock` 锁争用、非法清单、正常双路与工作根还原、`stop_on_error`、`needs_human`（4）、限流（15）、取消禁续跑与 `--resume`。
10. `tests/gemlatch-local.mjs`：真实 `0.7.2` 二进制 14 项工具与本地任务生命周期校验。

### 2. 离线性能基准与日志审计（Node 24+）

```powershell
# 1) 验证 hook 冷启动耗时与行为
node scripts/bench/agy-hook-bench.cjs --hook plugins/token-guard/scripts/hook.mjs

# 2) 审计本机近期对话 Token 与冷重算情况
node scripts/bench/agy-audit.cjs --since 2026-12-01

# 3) 端到端速度统计（仅当输出中 qc.mismatch == 0 时指标可采信）
node scripts/bench/agy-speed.cjs --since 2026-12-01
```

### 3. 本地部署与发版检查表

1. **仅在明确要求部署时安装到本机验证**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   # 或只部署核心 / 指定插件：
   & .\install.ps1 -Plugins @('token-guard','mailbox-notify')
   ```
2. **规则变更同步**：若修改了全局工作流约定，必须同步更新 `rules/GEMINI.example.md`（并提醒用户合并到 `~/.gemini/config/GEMINI.md`）。
3. **版本号与文档同步**：发版前按需更新对应 `plugins/<name>/plugin.json` 的 `version`、`README.md` 与 `CHANGELOG.md`。
4. **脱敏与干净工作区检查**：`git status` 确认无 `config.json`、`skills-map.json`、`notes/`、`.state/`、`.data/` 或测试临时产物后，仅在明确要求发布时提交、打 tag 并推送。

---

## 七、新 Agent 接手任务时的快速起步清单

1. **先读基准文件**：通读本文件与 `README.md`，定位你要改的模块对应源码路径。若涉及规则调整，再读 `rules/GEMINI.example.md`。
2. **按影响面切入**：确认改动属于热路径 Hook、按需 MCP Server、PowerShell 调度还是 `scripts/` 离线工具，切忌改动不相干插件。
3. **遵守单测与兼容性约束**：写 `.ps1` 保 PS 5.1。写 `.mjs` 保零外部依赖。改 `run-gemlatch.ps1` 前检查是否动到 `tests/check.ps1` 的切片锚点。
4. **先测后装再复核**：在仓库跑通 `tests/check.ps1`（新增逻辑必须补对应单测或基准），再按需要跑 `install.ps1` 部署到 `~/.gemini/config/` 并提示用户重启 AGY / 新开对话生效。
5. **汇报清晰**：向用户说明改了哪些文件、跑了哪些测试与实测数值、本地是否已安装生效，以及是否需要提交推送。
