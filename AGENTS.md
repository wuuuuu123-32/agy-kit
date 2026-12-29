# agy-kit 新接手 Agent 研发指南

[v1.9.1 调研](RESEARCH-v1.9.1.md) · [v1.9.1 方案](UPDATE-PLAN-v1.9.1.md) · [v1.9.0 方案](UPDATE-PLAN-v1.9.0.md) · [v1.9.0 验收](ACCEPTANCE-v1.9.0.md) · [v1.8.0 方案](UPDATE-PLAN-v1.8.0.md)

[同用户原生任务接力与实测](NATIVE-RELAY-v1.7.md) 支持一次显式启动后通过本地文件夹静默续单。新队列默认不限制单数，依赖原生任务仍在执行。用 `relay status` 查文件活动，只有本机显式设置 `AGY_RELAY_RESTART=idle` 才允许新单触发空闲恢复，禁止盲目重派。

> 平台：Windows + Node.js 24+ + PowerShell 5.1 / 7+｜仓库：`https://github.com/wuuuuu123-32/agy-kit`｜设计详情与验收见 [UPDATE-PLAN.md](UPDATE-PLAN.md)、[ACCEPTANCE.md](ACCEPTANCE.md)、[v1.6.0 升级方案](UPDATE-PLAN-v1.6.0.md) 与 [v1.6.0 验收](ACCEPTANCE-v1.6.0.md)。
> [v1.7.0](UPDATE-PLAN-v1.7.0.md) 已增加可选桌面任务。默认只准备文件，禁止自行启用 UI、弹前或重派。独立桌面与自动选模见 [静默方案](MODEL-QUIET-v1.7.md)。见 [验收边界](ACCEPTANCE-v1.7.0.md)。
> 个人 App 与后台网页共存见 [共存方案与实测](COEXIST-v1.7.md)。禁止借用个人窗口、在代理缺失时拉起可见客户端、失败后自动改道或重派。
> 当前主版本：`v2.0.2`（版本单源 `scripts/core/version.json`，必装清单 `scripts/core/required-files.json`，SQLite schema v1，安装清单 schema v3）。入口指引见 [v2.0.2 使用指南](docs/guides/quickstart-v2.md)、[迁移与回退](docs/v2/migration.md)、[架构与错误码](docs/architecture/overview.md) 与 [v2.0.1 历史验收记录](docs/v2/acceptance-v2.0.1.md)。历史方案已归档索引于下方链接。

## 一、核心设计哲学

1. **三层按需调度，默认 High 主导**：**High** 负责复杂推导、架构决策、疑难根因定位与终审；原生 `flash`/`flash_lite` 仅做批量视觉抽检、秒级信息过滤与规格冻结的机械改写（回传简短结论）；`gemlatch-web` 仅用于预计新增 `≥ 8,000 字` 独立长稿或过滤后仍需跨材料大综合且允许等待的场景（`≤ 5 页` 短交付、快改与精细排版禁走网页端）；确定性任务优先用本地脚本，不耗模型额度。
2. **零外部 npm 依赖**：仓库根目录无 `package.json`/`node_modules`，全部 9 个插件与核心脚本仅依赖 Node.js 24+ 内置库（`node:fs`、`node:sqlite`、`node:test` 等）及 Windows PowerShell 5.1/7。唯一外部 CLI 工具为 `scripts/install-token-tools.ps1` 单独安装的 `context-mode` 与 `@colbymchenry/codegraph`。
3. **拒绝高频热路径钩子**：Windows 每次触发 Hook 都会冷启动 Node 进程（约 60–100 ms）。严禁注册 `PreToolUse: "*"` 或 `PostToolUse: "*"`；观测统计统一下沉至 `scripts/bench/` 离线脚本。

## 二、源码、安装目录与模块映射

修改仓库源码**不会自动在当前 AGY 中生效**；须运行 `& .\install.ps1` 安装到 `C:\Users\<user>\.gemini\config\` 后重启 AGY 或新开对话。`install.ps1` 会将各插件 `mcp_config.json` 中的 `__PLUGIN_ROOT__` 替换为实际路径（`/` 分隔），并保留已存在的 `GEMINI.md`、`config.json`、`mcp_config.json`、`notes/` 与状态目录。

| 模块/路径 | 说明 | 关键入口与备注 |
|---|---|---|
| `plugins/quality-gate` | 本仓库原生 Hook | Stop 读取自主验收回执，检查缺项、失效和失败，按会话去重 |
| `plugins/token-guard` | 本仓库原生 Hook | `PreInvocation` 增量提醒上下文；`Stop` 有界读取尾部，仅留交付定位，不触发续轮 |
| `plugins/desktop-control` | 本仓库原生 MCP+Skill | `scripts/mcp-server.mjs` + `helper-client.mjs` + `win32-helper.ps1`（PS 5.1 按需常驻，空闲 90s 回收） |
| `plugins/personal-memory` | 本仓库原生 MCP+Skill | 读写插件内 `notes/`，只读 `~/.mnemon/`；UUID 独占防同名覆盖，中文子串匹配 |
| `plugins/personal-skills` | 本仓库原生 Rule+同步 | `rules/AGENTS.md` + `sync-skills.mjs` |
| `plugins/open-artifacts` | 同步自 DSH（MCP App+Hook+Rule） | `track-hook.mjs`（仅匹配 `write_file`/`edit_file`）+ `scripts/conversation-title-core.mjs` |
| `plugins/mailbox-notify` | 同步自 DSH（Hook+Worker） | 仅 `ask_question` 挂 `PreToolUse`/`PostToolUse`；`PreInvocation` 记偏移、`Stop` 增量结算 |
| `plugins/tandem-codex` | MCP + Skill | [协作入口](plugins/tandem-codex/skills/tandem/SKILL.md)优先使用 `codex_collab`，旧 `tandem_*` 仅在明确指定时使用 |
| `plugins/cover-pipeline` | 纯桥接上游（MCP+Skill） | 通过 `AGY_COVER_PIPELINE_DIR` 桥接 `dsh-cover-pipeline` |
| `plugins/mcp-frames.mjs` | 公共字节分帧模块 | 供上述 5 个插件 `mcp-server.mjs` 共享，兼容 `Content-Length` 与逐行 JSON（安装时自动拷贝） |
| `gemlatch-web/` | Gemini 网页自动化与交接 | `run-gemlatch.ps1`（单路）、`plan-swarm.mjs` + `run-swarm.ps1`（双路只读 Swarm）、`handoff.mjs` + `gemlatch-cli.mjs` + `mcp-server.mjs`（`.git/info/exclude` 零污染交接、脱敏台账与按需 Stdio MCP）、`prepare-web.mjs`/`extract-last-reply.mjs`/`cleanup-chat.mjs`、`ensure-gemlatch.ps1` |
| `scripts/` 与 `rules/` | 离线工具、基准与规则模板 | `agy-health.mjs`（严格只读体检）、`page-qa.mjs`（增量截图 QA）、`conversation-title-core.mjs`/`set-conv-title.mjs`、`diagnose.ps1`、`HANDOFF.md`、`bench/agy-{audit,speed,hook-bench}.cjs`、`rules/GEMINI.example.md` |

## 三、关键架构契约与避坑红线

1. **Windows PowerShell 5.1 硬兼容**：AGY 默认常调用 `powershell.exe` 5.1。所有 `.ps1` **严禁**使用 `&&`、`||`、三元运算符 `?:`、`??`（语句用 `;` 连接并检查 `$LASTEXITCODE` / `$?`）；写跨工具 UTF-8 文件统一 `[IO.File]::WriteAllText($p, $s, [Text.UTF8Encoding]::new($false))`（注意 `tests/check.ps1` 须保留 **UTF-8 with BOM**）；调用 `run-gemlatch.ps1` 须在当前进程用 `&`（或经 `-EncodedCommand`），**严禁** `powershell -File` 跨进程传数组；传参外部 exe 复用 `Format-WinArg`。
2. **Node.js 24+ 零外部依赖**：仅用 Node 内置模块（`.mjs` / `.cjs`）；`gemlatch-web/mcp-server.mjs` 须保持单目录自包含（内置 `readMessages`），不可跨越到 `plugins/` 导包，以免 `-SkipPlugins` 时断裂。
3. **Antigravity Hooks 契约**：`PreToolUse` 放行必须返回 `{"decision":"allow"}`（返回 `{}` 会被宿主判为 `deny`！作安全门禁时注意失败兜底）。其他 Hook 无注入返回 `{}`，所有 Hook 严禁抛未捕获异常退出非 0。
4. **`tests/check.ps1` 隐式源码切片锚点**：第 4 部分离线单测从 `gemlatch-web/run-gemlatch.ps1` 精确切片以下位置并拼装 `tests/runner.fixture`：
   - `$partial = $null` 到文件末尾；
   - `if ($remForDel -lt 55)` 到 `$delArgs =`；
   - `function Format-WinArg` 到 `function Get-RemainingSec`。
   > **警告**：移动或重命名上述任一符号或函数顺序会直接导致 `check.ps1` 失败！改动时须同步核对 `tests/check.ps1` 与 `tests/runner.fixture`。
5. **GemLatch 失败恢复与共享锁契约**：`run-gemlatch.ps1` 与 `run-swarm.ps1` 共享 `$runtimeDir/runner.lock`（冲突返回 `exit 16`），`run-swarm.ps1` 强制校验网关 `>= 0.7.2` 且 `tools >= 14` 并在 `finally` 还原工作根。单路提取失败（`exit 22`）保留原 `-OutFile` 与网页会话，优先用 `-RecoverFromReport <report_json>` 重提不重派；覆盖前 `[IO.File]::Replace` 留 `.bak` 并校验 `AGY_END` 哨兵；预算守卫只在派单前强截断，派单后给提取留宽限。
6. **检索与桌面缓存红线**：`personal-memory` 中文短词维持子串匹配（禁用 FTS5 trigram，因 `<3` 字符失效）；`desktop-control` **禁止**默认开启 UIA 控件树短期缓存，每次操作现测界面并清空临时映射，提速靠按需常驻 PS 5.1 进程与批处理/局部截图。
7. **规则瘦身、脱敏与语言**：全局/项目 `GEMINI.md` / `AGENTS.md` 务必控制在 **`< 15 KB`**（超 `24 KB` 会被截断）；所有提交、日志、台账及输出严禁包含 `config.json`、`skills-map.json`、`notes/`、`secret.key`、`ngrokUrl`、邮箱、API Token 或原始提示词正文；统一使用简体中文。

### Non-goals（明确不做清单）
- 不接入 Cookie 导出与私有协议逆向后端、多账号轮换、代理池或非官方思考强度开关。
- 不自动注册公共第三方中转，不默认开启 GemLatch `Web Lead`，不引入常驻 ConPTY。
- 不通过 UIA 自动激活个人窗口，不删除归属不明对话，不因发送超时自动重派。
- 不新增通配高频热路径 Hook，不为省 Token 牺牲复杂任务质量，不增加外部 npm 依赖，不做 DSH 联动。

## 四、回归测试、体检与发版流程

```powershell
# 1) 仓库根目录运行完整回归（PS 5.1 与 pwsh 7 均须全绿，含桌面离线测试）
powershell -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1

# 2) 本机 Antigravity 环境严格只读体检 & GemLatch 只读诊断
node scripts/agy-health.mjs --workspace E:\agy\agy-kit --pretty
node gemlatch-web/gemlatch-cli.mjs doctor

# 3) 离线性能基准与日志审计
node scripts/bench/agy-hook-bench.cjs --hook plugins/token-guard/scripts/hook.mjs
node scripts/bench/agy-audit.cjs --since 2026-12-01
node scripts/bench/agy-speed.cjs --since 2026-12-01  # 仅当 qc.mismatch == 0 可采信

# 4) 安装部署（默认保留已有 GEMINI.md / mcp_config.json / notes / 状态目录）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**验证基线提醒**：改 `plugins/` 桥接插件需按安装 `env` 核查 `tools/list`；`install.ps1` 保持 `core=1 / full=9` 插件数；不要用真实邮箱、已登录网页或有写入副作用的动作做默认回归。在 `agy-kit` 完成更新、通过双 Shell 回归测试与脱敏核查后，**默认直接运行 `install.ps1` 更新本地配置（保留个人配置），并 `git commit` 且推送 `origin/main`**（无需重复确认；仍严禁提交敏感/未追踪隐私文件；打 Git tag 按需确认）。
