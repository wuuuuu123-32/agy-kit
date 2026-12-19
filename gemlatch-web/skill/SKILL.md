---
name: gemlatch-web
description: 允许等待的独立长文初稿（预计新增 ≥8000 字）或过滤后仍需大量跨材料综合时，使用同步单命令派单。
---
`prepare-web.mjs` 会复用干净 `/app?hl=en` 首页或新开专用空白标签页，不覆盖旧对话；禁止 `--detach`、自动点击权限卡或盲目重复派单。High 保留复杂推导与验收；短稿、急用与局部改动直接本地处理。

### 桌面任务（实验）

仅在明确要求桌面交接且允许云端处理时用 CLI 的 --backend desktop。专用空目录由 AGY_DESKTOP_ROOT 指定，命名 agy-desktop-加至少四位唯一英文或数字后缀。仅指定必要的 --context-file。禁止挂载项目根、台账或敏感材料。Office 可能经 Drive。--local-only 拒绝两条云路径。
默认 never。awaiting_user 表示已备好材料、未发送。不要擅自设置 AGY_DESKTOP_UI、唤起窗口、点击授权、改走网页或重复派单。用 wait <job_id> 或 status 按原工作区复查；artifact_verified 仍需人工或 High 内容复核。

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
- 提取失败（退出 22）时会保留网页会话与 `partial` 文件，可用 `-RecoverFromReport "<run_或_meta_json>"` 仅重提取不重派；首次验证请加 `-KeepChat`，勿打印密钥。
- 如需 `.gemini-handoff/<job_id>/` + `.git/info/exclude` 零污染交接与脱敏台账，可用 `node "$S\gemlatch-cli.mjs" doctor|prepare|delegate|jobs|status|read`（演练加 `--dry-run`）。
