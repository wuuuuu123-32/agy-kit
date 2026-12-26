---
name: gemlatch-web
description: 预计新增合计 ≥8000 字独立长稿/多日讲义初稿、大量跨材料综合或原生 Office/本地文件夹任务时，自发判断并派单（无需用户口头点名）。
---
`prepare-web.mjs` 会复用干净 `/app?hl=en` 首页或新开专用空白标签页，不覆盖旧对话；禁止 `--detach`、自动点击权限卡或盲目重复派单。High 保留复杂推导与验收；短稿、急用与局部改动直接本地处理。

### 方案 1 默认主通道：Gemini Desktop 文件夹接力（v1.9.4+，默认只读查询与独立观察）

实测无头 Gemini Web 存在服务端静默挂起（`processSession` 200 OK 后长期无正文），自 `v1.9.4` 起 **`--backend auto` / `--watch` 在已配置 `AGY_DESKTOP_ROOT` 时默认走 Gemini Windows 桌面端文件夹接力**（直接复用已有订阅、零额外 API 费用、零前台弹窗抢焦点）。

- **根目录规范**：必须使用非隐藏独立目录且优先放 **E 盘**（如 `E:\agy-desktop-relay01`，避开 C 盘空间与 `.gemini` 隐藏父目录；命名 `^agy-desktop-[a-z0-9_-]{4,}$`）。禁止挂载工作区、台账或敏感材料。
- **单任务与多单元批量（1–12 单元，混合 `md`/`docx`/`xlsx`）**：
  - 单任务：`gemlatch-cli.mjs delegate --backend desktop --watch --workdir <dir> --prompt-file <txt> --out <目标路径> [--min-chars N] [--required-section 标题] [--short]`
  - 批量：`gemlatch-cli.mjs batch plan --backend desktop --watch --spec <json> --workdir <dir>`（输出一键触发句 `trigger_text` 并启动独立观察器）→ 用户空闲时粘贴至 Gemini Desktop → `status` 纯只读查询进度 → `collect` 显式验收回写。
- **查询与收取严格分离**：`status <job_id>` / `batch status --job <job_id>` / `read <job_id>` **严格纯只读**（零写入、零回写、零清理），区分「收到 / 格式通过 / 已回写 / 已取回 / 内容未验收」五项事实；正式验收与原子回写统一显式运行 `gemlatch-cli.mjs collect <job_id>` 或 `batch collect --job <job_id>`。无 `out_file` 的单元用 `read <job_id> --confirm-read` 或 `collect --confirm-read` 登记已取回。
- **预检与复制触发句**：`gemlatch-cli.mjs relay doctor`、`relay copy --job <job_id>`、`relay observe --job <job_id>`、`relay collect --job <job_id>`。
- **独立托管宿主（`--hosted`，零 schedule 等待）**：需跨多条命令/会话持续观察时，先在独立终端运行 `serve.ps1`（或获准的长寿命宿主）拉起 `relay-host.mjs serve <jobs> <root> <work>`，再使用 `gemlatch-cli.mjs host health` → `batch plan --hosted --spec <groups模板>`（自动展开 `relay-brief` 模板、校验宿主在线、输出 ≤1 KiB 短回执，**禁止与 `--watch` 同用**）→ 确认真实受理后 `host follow --job <id> --binding <64hex>`（或重连只读 `host await`）→ 收齐后 `collect --hosted <id>`。等待期间 0 模型调用、0 `schedule`，宿主失联直接阻塞不静默改道 Web。支持 `host rebind`（显式补单换轮）、`host prune`（安全清理终态）、`host outbox`/`outbox-ack`、`host check-continue`（影子判定）。
- **验收与自动清理**：多采样稳定性（`md` 3s / Office 5s）+ Markdown/LaTeX/OOXML 双层验收 + 写前持久化预期摘要与跨卷原子回写（保留 `.bak`、发现目标被手动修改则拒覆盖 `destination_modified_conflict`）。全部单元 `verified`、已回写或已取回、且无活跃观察者后才**自动清理 `relay-<job_id>` 子目录**（加 `--keep-relay` 可保留）。部分失败自动归档旧轮产物与旧 `DONE.json`，基于 `request.orig.txt` 生成仅含失败单元的 `brief-resume-a<n>.txt`，绝不重跑已通过单元。
- **硬红线**：默认 `never` / v2 下**严禁**调用 `dispatch-desktop.ps1`、严禁激活窗口或操作 UIA、严禁在 Desktop 缺根或超时后静默回退无头 Web。

### 原生任务接力优先

用户要求 Gemini App 任务模式与本地文件夹时只用 desktop，禁止自行转到 background 或 web。AGY_DESKTOP_UI=relay 且 AGY_DESKTOP_ROOT 指向本轮已初始化目录时，使用 delegate --backend desktop 发布文件，queued 只表示入队。由用户在空闲时显式允许一次 CLI relay arm。禁止自行设置启动或恢复权限、重试、改动 ARMED 或操作个人窗口。若本机已启用 AGY_RELAY_RESTART=idle，可由新单触发一次空闲恢复。restart_pending 时用 relay status 复查，禁止重复派单。后续只用文件交接，尽快排队，用 wait、status 和 read 核对回执。新版 relay init 默认不限制单数，沿用同一模型和上下文。用 relay status 查回执文件与 PULSE.json 活动，recent_activity 仅表示近期文件变化。stale 或 unconfirmed 时不能承诺接单，stop_requested 时停止派发。ended 只在本机明确允许空闲恢复且没有 STOP 时可派新单。请勿把排队、心跳或文件数量当成交付。未接单、已超时或需新一轮时报告状态，绝不自行唤醒。仅当用户允许网页时才使用下节。

### 个人 Gemini App 与后台任务共存（仅用户显式要求网页时使用）

预计新增合计 ≥8,000 字的长稿或学习包 Markdown+LaTeX 正文初稿，**默认优先使用上方 Gemini Desktop 文件夹接力（`--backend auto` / `--backend desktop`）**；严禁以“含 LaTeX / 拆多文件”为由改用大批 `Model: inherit` 原生子代理绕过，也严禁在未获明确授权时静默回退无头 Web。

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
