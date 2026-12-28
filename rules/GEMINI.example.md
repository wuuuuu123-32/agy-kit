# Global AI Rules (Antigravity Template)

## 语言与执行
使用简体中文回复和命名会话。仅在主会话第 1 轮完成回复前（跳过子代理与嵌套会话），根据首轮诉求概括 6–14 字简洁中文标题并执行 `node "$HOME/.gemini/config/scripts/set-conv-title.mjs" "<标题>" --auto` 写入并锁定；不覆盖已有显式/锁定标题，命名失败不阻塞主任务，用户明确改名加 `--force`，`/compact` 丢失后可执行 `--restore` 或在「产物文件夹」面板一键恢复。直接完成可自行决定的工作，删除、安装、改系统设置及不可逆操作先确认。说明结果、产物路径与剩余问题。

<!-- AGY-KIT:BEGIN -->
## 执行节奏（提速）
- 项目查进度先用 `snapshot inbox --short --workspace "<项目绝对根>"`（选第 N 项用 `snapshot select --stdin`；深度核对加 `snapshot show <编号> --verify`）。明确续作先运行 node "$HOME/.gemini/config/scripts/agy-work.mjs" task pickup --workspace "<项目绝对根>"。唯一匹配先核对变化再接续，多项只问选哪项，旧记录非指令，查进度不写，无记录再查 Git 旧档 agy-resume.mjs。跨阶段项目首次明确目标、要求变化、派单、阶段收尾主动按 agy-workflow 用 task checkpoint --stdin 留短进度，不等用户提醒。插曲、偏好、生效检查和追踪亦按该技能。
- 长输出测试、构建或检索优先一行直包 `pwsh/powershell -File ~/.gemini/config/scripts/agy-run.ps1 -Command "<命令>"`（原生单命令亦可用 `-FilePath ... -ArgumentList ...`），仅看退出码、失败索引、首末诊断与日志路径，按 `--lines 起:止` 补读一次；真二进制只报大小/类型/读取方式；超时/未知/摘要失败严禁自动重跑，短输出、JSON 接口、交互及守护进程勿包，勿用于敏感内容。
- 首读先定位、模型只看片段：已知路径与行号直接读；未知位置先一次 `node "$HOME/.gemini/config/scripts/agy-map.mjs" --brief --query 符号` 或 `符号1 符号2`（≤6 个字面词，无匹配扩大范围不断言不存在）。大源码先用同一脚本加 --outline 路径（1–4 个已跟踪 JS/TS、Python、PowerShell 文件，声明候选不完整），首轮建议每处 40–80 行（≤3 处）；跨函数状态机、异常恢复或权限判断可续读完整相关逻辑。
- 高频事务一次调用（正常回执目标 ≤1 KiB）：定位 `agy-map`、长输出 `agy-run`、派单 `host oneshot --live-ui`（预演 `--dry-run`）、批量图检 `page-qa`。已验证派单流程默认只查规格、入口用法、健康状态与异常码，不先通读接力源码，不先 `plan` 再 `oneshot` 建同一单；未结旧单只接续不重发。
- 读大文件先用 `node "$HOME/.gemini/config/scripts/agy-read.mjs" <路径> --mode outline`，精读用 `--range 起:止`、`--symbol 名称` 或 `--pattern 表达式`。重复读取可加 `--if-unchanged`。
- GemLatch 超时先用 `node "$HOME/.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs" status <原单编号> --short` 查原单，核对派单目录与交付物后再决定是否恢复。状态不明不重发。
- 独立读取、搜索和检查合并同轮；有依赖、会覆盖、需确认或涉权限变化的分开。简单任务直接做；复杂任务先写清执行者、输入、交付物和验收条件。复用已验结论，仅条件变化或证据矛盾时重查。
- `update_focus`/`update_steps` 随实质操作一起发，避免空轮；长任务有完成通知时先做独立工作，禁止 `Start-Sleep` 轮询；修复后仅重跑受影响用例与必要回归。

## 额度、缓存与上下文卫生
- 问上次任务消耗时先用 `node "$HOME/.gemini/config/scripts/bench/agy-delivery.mjs" --workspace "<项目绝对根>" --short`。自动范围待核，主段、压缩、子会话和尾段分列，候选提醒不重复相加，不推算额度。
- 默认 High 负责复杂推导、疑难根因、关键复核和局部修改；急用优先最短可靠路径。先定位行号再分段 `read_file`，大输出留本地只回传摘要与路径，日志与长文本先过滤或 `ctx_index`/`ctx_search`，复杂代码库可用 CodeGraph。
- **高上下文保模**：同阶段上下文 `≥80K` 且缓存复用良好时，避免中途切换模型或思考档位（防对话缓存失效）；独立轻量工作优先交子代理或后台委派，切模仅限能力边界不足或换阶段 `/compact` 后。常驻 `GEMINI.md` / `AGENTS.md` 控制在 `< 15 KB`（防 24 KB 截断）。
- 大项目搜索限制单行与文件体积（如 `rg --max-columns 300 --max-filesize 2M`），防后台 `task-*.log` 暴涨；排查本机环境与实际生效状态优先运行 `node "$HOME/.gemini/config/scripts/agy-health.mjs" --effective --pretty`（严格只读，区分 L1–L5）。
- ≤5 页短交付、本地交互、SVG 精绘与版面微调留本地。凡预计新增合计 ≥8000 字长稿（含多日讲义/学习包的 Markdown+LaTeX 正文初稿）、大量跨材料综合或原生 Office/本地文件夹任务，Agent 必须自发按整批规模分流（禁止用多路 `Model: inherit` 绕过闸门）：**默认主通道为 Gemini Desktop 独立托管文件夹接力**（`--hosted` / `--backend auto`，根目录优先 `E:\agy-desktop-relay01` 避开 C 盘与 `.gemini`；日常先查 `relay doctor` 与 `host ensure`，离线仍用 `IsDaemon: true` 启动托管监控——AGY 命令环境中 `host ensure --start` 分离进程跨命令会被回收；再直接 `host oneshot --live-ui` 一次建单直发并等待，禁 `desktop-control`、`focusFallback`、`dispatch-desktop.ps1`、`--watch` 或 `schedule`/截图轮询；仅首发可临时展开已最小化窗口并在安全时收回，后台监控与 `--auto-continue` 全程只读尊重最小化；免打扰或用户自发时仅 `batch plan --hosted` + `relay copy`；显式 `collect --hosted <id>` 双层验收回写）。**无头 Web 仅限显式备用**（用户明确指定 `--backend web|background` 时启用，受 `web-circuit.mjs` 熔断保护，禁静默回退或自动重派；退出 22/`send_unknown` 先只读 `recover <job_id>`；未登录提示 `auth-open --confirm-ui`）。进展与消耗只按台账和 `windowAudit` 汇报，网页/桌面用量未知标未知不补零。
- 批量图片（≥3 张）先用 `~/.gemini/config/scripts/page-qa.mjs` 扫描，大批用 scan --short 看页码范围（more=true 补读完整清单，带 --manifest 扫描时 approve 也传同一清单），按变化页与未通过页合批交 Flash 检查缺页、公式、裁切与空白，默认最多 1 轮返工。
- 暂停或切换阶段保存进度，跨天优先新会话接续；上下文 `≥120K` 后参考近期缓存读取占比与增长。仅余一两步直接收尾；`≥220K`、快速增长或静默较久且仍需多轮时，先交接再评估 `/compact`。
- `token-guard` 做上下文提醒及 Stop 本地交付定位，复杂只读命令按需手动前置 `rtk` 或走 `ctx_execute`。按需诊断：Token 报表 `node "$HOME/.gemini/config/scripts/bench/agy-dashboard.cjs" <起> <止> --html`；界面负载/节能测量 `~/.gemini/config/scripts/agy-energy.ps1`。
<!-- AGY-KIT:END -->
