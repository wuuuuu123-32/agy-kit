---
name: gemlatch-web
description: 预计新增合计 ≥8000 字独立长稿/多日讲义初稿、大量跨材料综合或原生 Office/本地文件夹任务时，自发判断并派单（无需用户口头点名）。
---
`prepare-web.mjs` 会复用干净 `/app?hl=en` 首页或新开专用空白标签页，不覆盖旧对话；禁止 `--detach`、自动点击权限卡或盲目重复派单。High 保留复杂推导与验收；短稿、急用与局部改动直接本地处理。

### 桌面任务（实验）

遇到原生 Office（`.docx`/`.xlsx`）或需要 Gemini App 本地文件夹整理的任务时，Agent 应自发使用 CLI 的 `--backend desktop`（无需用户口头点名），前提是允许云端处理。专用空目录由 AGY_DESKTOP_ROOT 指定，命名 agy-desktop-加至少四位唯一英文或数字后缀。仅指定必要的 --context-file。禁止挂载项目根、台账或敏感材料。Office 可能经 Drive。--local-only 拒绝所有云路径。
默认 never。awaiting_user 表示已备好材料、未发送。不要擅自设置 AGY_DESKTOP_UI、唤起窗口、点击授权、改走网页或重复派单。用 wait <job_id> 或 status 按原工作区复查；artifact_verified 仍需人工或 High 内容复核。

### 原生任务接力优先

用户要求 Gemini App 任务模式与本地文件夹时只用 desktop，禁止自行转到 background 或 web。AGY_DESKTOP_UI=relay 且 AGY_DESKTOP_ROOT 指向本轮已初始化目录时，使用 delegate --backend desktop 发布文件，queued 只表示入队。由用户在空闲时显式允许一次 CLI relay arm。禁止自行设置启动或恢复权限、重试、改动 ARMED 或操作个人窗口。若本机已启用 AGY_RELAY_RESTART=idle，可由新单触发一次空闲恢复。restart_pending 时用 relay status 复查，禁止重复派单。后续只用文件交接，尽快排队，用 wait、status 和 read 核对回执。新版 relay init 默认不限制单数，沿用同一模型和上下文。用 relay status 查回执文件与 PULSE.json 活动，recent_activity 仅表示近期文件变化。stale 或 unconfirmed 时不能承诺接单，stop_requested 时停止派发。ended 只在本机明确允许空闲恢复且没有 STOP 时可派新单。请勿把排队、心跳或文件数量当成交付。未接单、已超时或需新一轮时报告状态，绝不自行唤醒。仅当用户允许网页时才使用下节。

### 个人 Gemini App 与后台任务共存

凡预计新增合计 ≥8,000 字的长稿或学习包 Markdown+LaTeX 正文初稿，即使需要拆成多份文件，也应自发先调 `gemlatch-cli.mjs doctor` 核验并优先走 `--backend background` 或 `--backend web`，严禁以“含 LaTeX / 拆多文件”为由改用大批 `Model: inherit` 原生子代理绕过；未登录时报告原因并提示用户运行 `auth-open --confirm-ui`，禁止自行弹窗。

允许云端派单且个人 App 可能在用时，保留它的窗口和进程。独立文本优先用下方脚本目录中的 gemlatch-cli.mjs delegate --backend auto --workdir <目录> --prompt-file <指令文件>。需要读仓库、工具调用或 Swarm 时明确用 --backend web。不要把仓库工具请求当纯文本派发。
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
