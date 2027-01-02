---
name: gemlatch-web
description: 预计新增合计 ≥8000 字独立长稿/多日讲义初稿、大量跨材料综合或原生 Office/本地文件夹任务时，自发判断并派单（无需用户口头点名）；提示词含大量 LaTeX 公式、反斜线或表格时自动选用原样规格编译并预演。
---
`prepare-web.mjs` 会复用干净 `/app?hl=en` 首页或新开专用空白标签页，不覆盖旧对话；禁止 `--detach`、自动点击权限卡或盲目重复派单。High 保留复杂推导与验收；短稿、急用与局部改动直接本地处理。

### 方案 1 默认主通道：Gemini Desktop 文件夹接力（v1.9.4+，默认独立托管 `--hosted` + 自动解析账号）

长任务默认使用独立托管 `--hosted`。用户只需交代任务，AGY 自动解析账号、启动监控并派单。旧 `--watch` 只作显式兼容，禁止与托管混用。网页仅限用户显式要求。

- **日常短入口（免读源码）**：执行已验证的派单流程默认只读规格、用法、健康状态与异常码；**严禁在日常派单前通读 `relay-*.mjs` 源码**，也不要先 `plan` 再 `oneshot` 建同一单（未结旧单只 `host await` / `collect`）。仅修改接力框架或排查特定错误码时按 `agy-map.mjs` 定位相关片段。大文件先查 `agy-map.mjs --outline 相对路径` 的声明行号（限已跟踪源码）。
- **公式多免转义（自动选用）**：当提示词正文含大量 LaTeX 公式、反斜线、空行或 Markdown 表格，且用户无需手写 JSON 时，直接用原样格式经 `relay-raw.mjs` 校验/编译或传 `host oneshot --raw-spec <文件>`（与 `--spec` 互斥，原 JSON 入口始终保留，出错只报行号不回显正文）。

~~~powershell
$S = Join-Path $HOME '.gemini\config\skills\gemlatch-web\scripts'
node "$S\gemlatch-cli.mjs" host ensure --workdir $PWD.Path
node "$S\gemlatch-cli.mjs" host oneshot --dry-run --spec <spec.json> --workdir $PWD.Path   # 预演校验（≈110 字节，不建单不发送）
node "$S\gemlatch-cli.mjs" host oneshot --live-ui --spec <spec.json> --workdir $PWD.Path --timeout-ms 1800000
node "$S\gemlatch-cli.mjs" collect --hosted <job_id> --workdir $PWD.Path
~~~

1. 根目录固定使用非隐藏独立目录，如 `E:/agy-desktop-relay01`。禁止挂载工作区、台账或敏感材料。先看本轮指令及本机 `ui.noFocus`、`ui.noPopup`。用户说“我来”“别打扰”“别弹窗”或免打扰开启时只建包，使用 `batch plan --hosted --spec <文件> --workdir <目录>` 和 `relay copy --job <id>` 供手动触发。禁止 UIA、开窗、截图、剪贴板和自动发送。`--local-only` 不写接力目录，`--dry-run` 不建包、不返回触发句。
2. 运行 `gemlatch-cli.mjs host ensure --workdir <目录>`。若返回 `start_daemon_required`，AGY 用 `run_command(IsDaemon: true)` 启动返回的 `daemonCommand`，再确认 live（实测 2026-12-26：AGY 命令环境中 `host ensure --start` 的分离进程跨命令会被回收，因此未获独立宿主验证前仍保留 `IsDaemon: true`）。仅用专用接力目录。规格支持 1–12 单元与 groups，长稿按预计耗时拆短批。不要重复通读源码或把正文和整棵控件树塞进上下文。
   - 仅显式试用单命令观察时，在无其他活跃任务、无独立宿主的工作区给 oneshot 加 --inline-host，无需另起守护。仅在命令运行期间监控，退出后看 inlineEnded。中断后用 host await --inline-host --job <原编号> --workdir <目录> 只接收文件，不发消息。此路径未完成 AGY 内真实验证，禁止自动回退或重派。
3. 日常用 `gemlatch-cli.mjs host oneshot --live-ui --spec <文件> --workdir <目录> --timeout-ms 1800000` 一次建单、直发、等待。不要先 plan 同一单。仅首发可临时展开已最小化窗口，期间可能可见。首发结束后仅当窗口身份、前台和最近输入未变才尝试收回。已接管、最小化、草稿、权限或会话不明均应尊重用户当前状态。禁止使用 `desktop-control`、`focusFallback`、旧 `dispatch-desktop.ps1` 或自写脚本强行点击、停止、取消或重派。窗口未启动或不可用时报告原因。
4. 宿主 `--auto-continue` 只读检查，不展开窗口。最小化时只看文件，自动续发暂停。可见且确认断联或持续停滞时，核对绑定、账号、无草稿和权限弹窗，双检后只允许发送“继续”。最多 5 次，每次间隔至少 30 秒，上次有新进展才可再续。发送不明禁止重试。界面显示生成中或被最小化时继续有界等待，距最近进展满 10 分钟仍无变化则报告阻塞。某一份缺章节可先收齐其余文件，不能自动覆盖。不要用 `schedule`、截图、频繁 status 查询代替等待。命令断开优先一次 `host await --job <id> --workdir <目录>`，超时或状态冲突不擅自停止回答、另开任务或转网页。
5. 使用 `collect --hosted <id> --workdir <原工作目录>` 显式收集并校验回写（必须沿用建单时的工作目录，托管保留接力目录）。遇到 `unsafe_window`、`host_not_started`、`check_registration` 或发送状态不明时，先核对原任务及实际发送状态，遵守 `neverRedispatch`，详见 [托管接力排错](./references/troubleshooting.md)。区分收到、格式通过、回写和内容终审。手改后用 `relay revise --job <id> --unit <uid>`，终审前 `relay manifest --job <id> --out <json>` 纳入计划页给 `page-qa.mjs --manifest`。大批优先用 `scan --short` 缩短输出，按返回的最新 `--scan <id>` 对明确页码/目标或 `--all-pending` 执行 `approve`（`more=true` 时补读完整清单）。带清单扫描后 `approve` 须带同一 `--manifest`。查询 `status`、`read`、`relay doctor` 只读。
旧单普通 host await 默认由独立子进程只读等待。observer_lost、observer_timeout、wait_cancelled 或 monitor_lost 只表示观察异常或结束，先查原单与宿主，禁止重派。observerExit=unknown 先确认旧观察者已退出。保留 AGY 原命令通知，不给交互、守护、oneshot 或未验证的等待延后提醒。查上次用量优先 agy-delivery.mjs --workspace <目录> --short，自动分段不代表交付确认。

6. 汇报先说结果、异常和是否需要用户处理。区分临时展开、实际前台与监控在线。按 `windowAudit` 的 initialForeground、expandedFromMinimized、restoreRequested、minimizedAfterReturn、foreground 和 coverage 说明首发到等待返回期间的观察结果。未记录或 partial 写证据不完整，不许承诺全程零干扰。续发看 continueCount，held 只表示没发。复盘用 `relay-cost.mjs <transcript> --latest-request <单元数>` 从最近用户消息统计到已记录步骤。多条指令时按实际起止步用显式范围，注明范围、准备/收尾、子代理与未统计项，不把派单后局部数字当整轮成本。Gemini 端消耗未知。交付后离线复核用 `relay-cost.mjs <transcript_full.jsonl> --delivery <单元数> <请求起始步> <交付步> --children`，按本机父子索引核对，分列压缩、子会话和下次用户输入前的迟到调用。incomplete 或观测期未结束时明确标注。

### 原生任务接力优先

用户要求 Gemini App 任务模式与本地文件夹时只用 desktop，禁止自行转到 background 或 web。AGY_DESKTOP_UI=relay 且 AGY_DESKTOP_ROOT 指向本轮已初始化目录时，使用 delegate --backend desktop 发布文件，queued 只表示入队。由用户在空闲时显式允许一次 CLI relay arm。禁止自行设置启动或恢复权限、重试、改动 ARMED 或操作个人窗口。若本机已启用 AGY_RELAY_RESTART=idle，可由新单触发一次空闲恢复。restart_pending 时用 relay status 复查，禁止重复派单。后续只用文件交接，尽快排队，用 wait、status 和 read 核对回执。新版 relay init 默认不限制单数，沿用同一模型和上下文。用 relay status 查回执文件与 PULSE.json 活动，recent_activity 仅表示近期文件变化。stale 或 unconfirmed 时不能承诺接单，stop_requested 时停止派发。ended 只在本机明确允许空闲恢复且没有 STOP 时可派新单。请勿把排队、心跳或文件数量当成交付。未接单、已超时或需新一轮时报告状态，绝不自行唤醒。仅当用户允许网页时才使用下节。

### 个人 Gemini App 与后台任务共存（仅用户显式要求网页时使用）

预计新增合计 ≥8,000 字的长稿或学习包 Markdown+LaTeX 正文初稿，**默认优先使用上方 Gemini Desktop 文件夹接力（`--hosted` + `host ensure`，禁止用旧 `--watch` 作为新默认）**；严禁以“含 LaTeX / 拆多文件”为由改用大批 `Model: inherit` 原生子代理绕过，也严禁在未获明确授权时静默回退无头 Web。

仅当用户显式允许云端网页派单且个人 App 可能在用时，保留它的窗口和进程。独立文本优先用下方脚本目录中的 `gemlatch-cli.mjs delegate --backend web`（或 `--backend background`）。需要读仓库、工具调用或 Swarm 时明确用 `--backend web`。不要把仓库工具请求当纯文本派发。
明确允许将材料正文发往云端时可用 --backend background 加逐个 --context-file，限 UTF-8 的 md、txt、csv、tsv，合计含指令和包装不超过 96 KiB。设 --min-chars 和 --required-section 核验长交付。默认成功后尝试清理本次新对话，需留存加 --keep-chat。同账号历史和额度可能共享。
使用已登录专用无头 Chrome 和已就绪的代理。冲突或未登录时报告原因，禁止弹窗或启动可见的设置脚本。background_send_unknown 仅用原报告恢复，禁止重新发送。仅原生 App 能做的 Office 任务保留桌面交接，禁止接管个人窗口。

### 静默及选模

默认自动选模，轻量提取、翻译、改写可选 Helium，复杂及不确定任务使用 Neon。手选 --model Helium 或 --model Neon 优先。单路网页独立确认 High。桌面任务模式不显示思考等级，不尝试切换。Swarm 同批统一选模型。
仅当宿主已配置 AGY_DESKTOP_UI=isolated 时使用独立桌面。遇到 instance_or_lock_busy、not_ready、send_unknown 时不得回退至普通桌面、结束进程或重派。不要在已打开个人 Gemini 时启动另一个实例。

### 网页派单

在当前 PowerShell 进程用 `&` 调用，数组勿经 `powershell -File` 跨进程传递。示例：

~~~powershell
$S = if ($env:AGY_GEMLATCH_SCRIPTS) { $env:AGY_GEMLATCH_SCRIPTS } else { Join-Path $HOME '.gemini\config\skills\gemlatch-web\scripts' }
& "$S\run-gemlatch.ps1" -Root $PWD.Path -PromptFile "$PWD\task.txt" -ContextFile @('a.md','b.md') -OutFile "$PWD\draft.md" -MinChars 7000 -RequiredSection @('核心公式','例题') -AllowTextSentinel
~~~

- 正文须在网页最终回复中，脚本自动附加本次 `AGY_END` 标识；若未传 `-OutFile`，则按报告模式执行且不清理会话。
- `-ContextFile` 优先传工作区相对路径（脚本会自动将工作区内绝对路径转为相对路径并拦截越界路径）；单份材料很大（如 `> 60 KB`）或提示词提到「附件」时，优先用 `-Attach` 原生上传或拆批，纯长文输出配合 `-Template review -AllowTextSentinel`（避免套用写码模板或未调 `report_task_done` 失败）。
- 提取失败（退出 22）或 `send_unknown` 时会保留网页会话与 `partial` 文件，**严禁重派或改走原生代理/桌面**；先用 `gemlatch-cli.mjs recover <job_id>` 或 `-RecoverFromReport "<run_或_meta_json>" -KeepChat` 仅做只读原单恢复，恢复流程始终保留原会话。
- 多日/多批长任务须按整批规模估算路由（记录计划通道、实际通道与偏离原因），优先使用生产入口 `gemlatch-cli.mjs batch plan|run|status|pause|resume`（单一 `runner.lock` 内复用专用无头 Chrome、发单串行、生成 1..4 路默认 1、每页独立观测、就绪优先短互斥读回）：先跑 1 个代表性 pilot 单元验收通过再放开并发；单页提取故障仅隔离当前单元，10 分钟窗口内 ≥2 个不同单元同类故障或共享环境故障才升级整批暂停。进展与消耗只按证据汇报，网页用量未知标未知（不补零、不承诺零额度或精确节省比例）。
- 首次验证请加 `-KeepChat`，勿打印密钥、原始正文或 DOM。
- 自动清理（`cleanup-chat.mjs`）已支持中英文双语按钮/菜单/弹窗，仅作用于本轮新建且归属已验证的新会话（失败时在 `cleanup_reason` 透传原因），绝不自动清扫历史旧对话。
- 如需 `.gemini-handoff/<job_id>/` + `.git/info/exclude` 零污染交接与脱敏台账，可用 `node "$S\gemlatch-cli.mjs" doctor|prepare|delegate|batch|jobs|status|read|recover`（演练加 `--dry-run`）。
