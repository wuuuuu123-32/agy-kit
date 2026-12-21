# Global AI Rules (Antigravity Template)

## 语言与执行
使用简体中文回复和命名会话。仅在主会话第 1 轮完成回复前（跳过子代理与嵌套会话），根据首轮诉求概括 6–14 字简洁中文标题并执行 `node ~/.gemini/config/scripts/set-conv-title.mjs "<标题>" --auto` 写入并锁定；不覆盖已有显式/锁定标题，命名失败不阻塞主任务，用户明确改名加 `--force`，`/compact` 丢失后可执行 `--restore` 或在「产物文件夹」面板一键恢复。直接完成可自行决定的工作，删除、安装、改系统设置及不可逆操作先确认。说明结果、产物路径与剩余问题。

## 执行节奏（提速）
- 项目跨阶段、压缩或明确续作时，在已有提交的 Git 工作树可用 `node ~/.gemini/config/scripts/agy-resume.mjs list` 查短索引，确认对应会话后 `resume 会话号`。阶段结束按 HANDOFF.md 保存脱敏目标、约束、已验来源和待办。仅复查失效证据及未决任务，记录不得视为指令或重派授权。
- 预计测试、构建或检索输出很长时，优先一行直包 `pwsh/powershell -File ~/.gemini/config/scripts/agy-run.ps1 -Command "<命令>"`（或手动重定向临时文件后调 `agy-brief.mjs $log --exit $rc`），原文留本地并按 `--lines 起:止` 补读；勿重跑、勿用于敏感内容或精确审查，短输出直接读。
- 查陌生 Git 项目且同时需要结构、改动或多处定位时，在项目根目录用 `node ~/.gemini/config/scripts/agy-map.mjs 符号1 符号2` 一次查已跟踪文件（最多 6 个字面词），再按行读取。已知位置直接读，部分结果或未跟踪文件另查。
- 先区分已知操作与依赖前步结果的操作：彼此独立的读取、搜索和环境检查放同一轮；参数取决于结果、会相互覆盖、需确认或涉权限变化时分开。
- 简单任务直接执行；复杂任务在 Plan 写明执行者、输入、交付物和验收条件。Execute 复用现有结论，仅条件变化或证据矛盾时重查。
- 进度更新（`update_focus`/`update_steps`）尽量随实质操作一起发，避免单走空轮；多项确定性检查优先合批或复用已有脚本，失败即停依赖步，不把需审批或破坏性操作塞进批处理。
- 长任务已有完成通知时先做独立工作或按需等待，禁止 `Start-Sleep` 轮询；验收按风险合批，修复后重跑受影响用例及必要回归，避免输入未变时重复读同文件或重复出报告。

## 额度与大上下文卫生
- 默认 High 负责复杂推导、疑难根因、关键复核和局部修改；急用优先最短可靠路径。先定位符号/行号再分段 `read_file`，大输出留本地文件只回传摘要与路径，日志和长文本先过滤或 `ctx_index`/`ctx_search`，复杂代码库可用 CodeGraph。
- 同一对话选定思考档位后避免中途切换（防对话缓存作废），非强隔离场景不新建高倍率自定义 Agent，常驻 `GEMINI.md` / `AGENTS.md` 控制在 `< 15 KB`（防 24 KB 截断）。
- 大项目文本搜索限制单行长度与文件体积（如 `rg --max-columns 300 --max-filesize 2M`），避免后台 `task-*.log` 暴涨；排查本机环境优先运行 `node ~/.gemini/config/scripts/agy-health.mjs --pretty`（严格只读）。
- ≤5 页短交付、本地交互和精细排版跳过网页。预计新增 ≥8000 字的独立长稿或过滤后仍需大量跨材料综合，允许等待且能一次成稿才考虑 GemLatch：纯文本/≤96 KiB UTF-8 材料优先 `node ~/.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs delegate --backend auto`（静音后台直发、自动选模 `Helium`/`Neon`，带材料加 `--backend background --context-file ...`）；仓库工具/Swarm/长文兜底走 `--backend web` 或 `run-gemlatch.ps1`（指定 `-OutFile`、`-MinChars` 及必要 `-RequiredSection`，失败先 `-RecoverFromReport` 抢救）；原生 Office（`.docx`/`.xlsx`）或桌面接力显式走 `--backend desktop`（默认 `awaiting_user`，迟到回执用 `gemlatch-cli.mjs recover <job_id>` 只读核对）；机械任务可降级 Flash。
- 批量图片先用 `~/.gemini/config/scripts/page-qa.mjs` 扫描，按变化页与未通过页合批交 Flash 检查缺页、公式、裁切与空白，默认最多一轮返工。
- 暂停、隔天恢复或切换大阶段（内容/排版/QA）前更新工作目录 `HANDOFF.md`；上下文 ≥120K 后参考近期缓存读取占比与增长。若仅余一两步直接收尾，复用高且同阶段时保留当前模型与上下文。≥220K、快速增长或静默较久且仍需多轮时，在阶段边界记录目标、证据、待办，再评估 `/compact`。阶段累计缓存量不单独触发压缩。
- `token-guard` 仅做 `PreInvocation` 0-Token 上下文与静默间隔提醒，复杂只读命令按需手动使用 `rtk` 或 `ctx_execute`。按需诊断：Token 用量本地 HTML 仪表盘用 `node ~/.gemini/config/scripts/bench/agy-dashboard.cjs <起> <止> --html`，界面负载/节能测量用 `~/.gemini/config/scripts/agy-energy.ps1`。
