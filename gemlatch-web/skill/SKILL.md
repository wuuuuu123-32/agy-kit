---
name: gemlatch-web
description: 预计新增合计 ≥8000 字独立长稿/多日讲义初稿、大量跨材料综合或原生 Office/本地文件夹任务时，自发判断并派单（无需用户口头点名）。
---
`prepare-web.mjs` 会复用干净 `/app?hl=en` 首页或新开专用空白标签页，不覆盖旧对话；禁止 `--detach`、自动点击权限卡或盲目重复派单。High 保留复杂推导与验收；短稿、急用与局部改动直接本地处理。

### 方案 1 默认主通道：Gemini Desktop 文件夹接力（v1.9.4+，默认独立托管 `--hosted`）

实测无头 Gemini Web 存在服务端静默挂起（`processSession` 200 OK 后长期无正文），且 AGY 普通命令退出会回收旧 `--watch` 子进程。自 Relay-2 起，**长任务与批量接力默认走独立托管宿主 `--hosted` + `host ensure`**（直接复用已有订阅、零额外 API 费用、零前台弹窗抢焦点、等待期间零模型调用与零 `schedule`）。

- **根目录规范**：必须使用非隐藏独立目录且优先放 **E 盘**（如 `E:\agy-desktop-relay01`，避开 C 盘空间与 `.gemini` 隐藏父目录；命名 `^agy-desktop-[a-z0-9_-]{4,}$`）。禁止挂载工作区、台账或敏感材料。
- **日常自动全流程（用户只需用中文交代任务，无需手工配哈希或启监控）**：
  1. AGY 先运行 `gemlatch-cli.mjs host ensure --workdir <dir>`：自动结合本机 Windows SID 与唯一 Gemini 本地配置目录解析可信账号作用域并检查宿主（不读取凭据或邮箱；多账号或异常立即阻塞）。若返回 `start_daemon_required`，AGY 直接用 `run_command(IsDaemon: true)` 自动启动返回的 `daemonCommand`（外部独立终端也可运行安装目录下的 `serve-host.ps1`）。
  2. 建单：`gemlatch-cli.mjs batch plan --hosted --spec <groups模板json> --workdir <dir>`（自动展开 `relay-brief` 模板、校验 `--dry-run` / `--local-only` 前置拦截、输出 ≤1 KiB 短回执；严禁与 `--watch` 同用）。
  3. 一步程序直发与等待（首选）：若未开启免打扰（`ui.noFocus`/`ui.noPopup`），优先用 `gemlatch-cli.mjs host oneshot --live-ui --spec <json> --workdir <dir> --timeout-ms 1800000` **一次调用**完成建包、检查空会话与挂载目录、UIA `ValuePattern` 填入触发句、点击发送、绑定脱敏 `sessionMeta`（`windowId`/`conversationHash`/`accountUiHash`/`rootChip`，零明文邮箱或 URL）及本地等待（0 截图、0 剪贴板、0 `schedule`、0 轮询；实测 `app-1.29.3` 一次直发 45.9s 全流程通过）。仅当免打扰开启时退回零 UI 人工粘贴；仅当 `oneshot` 报控件未识别时才按需回退 `desktop-control`。若已有任务只需续等，调用一次 `host await --job <id>`。
  4. 实用断联自动续跑：`host ensure` 返回的守护命令默认带 `--auto-continue`（采用日常实用策略 `PRACTICAL_CONTINUE_POLICY`）。只要还有未完成单元（如 `0/9`–`8/9`，不再要求只缺末份）、无失败/半写文件、免打扰关闭、且无用户正在输入的草稿/权限弹窗，无需等鼠标键盘空闲（后台 UIA 写入不抢焦点、不动剪贴板，最小化时也会后台无焦点恢复）；检测到明确断联文案/重试按钮（快通道）或无报错条但连续停滞 ≥45s 且页面无变化 ≥20s（静默通道）后，隔 2s 复核同一窗口与同一对话（URL 哈希优先，长对话滚出任务号不误拦；若观测到账号按钮则核对无漂移），自动经 UIA 发送硬编码 **`继续`**。每轮最多续 **5** 次（两次间隔 ≥30s），**仅当上次续完有新进展才继续下一次**（零进展立即停手防死循环）；若发送结果不明仍永久冻结 `send_unknown`，绝不盲目重发。
  4. 收取与修订：`gemlatch-cli.mjs collect --hosted <id>` 显式回写（记录 `raw_digest`/`final_revision_digest`）；后续人工改稿运行 `relay revise --job <id> --unit <uid>`，终审前用 `relay manifest --job <id> --out <json>` 生成含计划页的统一清单交 `page-qa.mjs --manifest` 验收。
- **兼容与诊断入口**：旧 `--watch` 仅作显式兼容且禁止与 `--hosted` 同用；`host info|health|events|rebind|prune|outbox|outbox-ack|check-continue|oneshot|continue` 均保持短回执与 fail-closed；`relay doctor`、`relay copy --job <job_id>`、`status` / `read` 严格纯只读，区分「收到 / 格式通过 / 已回写 / 已取回 / 内容未验收」五项事实。
- **验收与自动清理**：多采样稳定性（`md` 3s / Office 5s）+ Markdown/LaTeX/OOXML 双层验收 + 写前持久化预期摘要与跨卷原子回写（保留 `.bak`、发现目标被手动修改则拒覆盖 `destination_modified_conflict`）。全部单元 `verified`、已回写或已取回、且无活跃观察者后才**自动清理 `relay-<job_id>` 子目录**（加 `--keep-relay` 可保留）。部分失败自动归档旧轮产物与旧 `DONE.json`，基于 `request.orig.txt` 生成仅含失败单元的 `brief-resume-a<n>.txt`，绝不重跑已通过单元。
- **硬红线**：默认 `never` / v2 下**严禁**调用 `dispatch-desktop.ps1`、严禁激活窗口或操作 UIA、严禁在 Desktop 缺根/宿离线/超时后静默回退无头 Web 或旧 `--watch`；`--local-only` 严禁写入接力目录，`--dry-run` 严禁建包或返回触发句。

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
