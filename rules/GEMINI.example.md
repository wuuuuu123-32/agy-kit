# Global AI Rules (Antigravity Template)

## 语言与执行
使用简体中文回复和命名会话。仅在主会话第 1 轮完成回复前（跳过子代理与嵌套会话），根据首轮诉求概括 6–14 字简洁中文标题并执行 `node ~/.gemini/config/scripts/set-conv-title.mjs "<标题>" --auto` 写入并锁定；不覆盖已有显式/锁定标题，命名失败不阻塞主任务，用户明确改名加 `--force`，`/compact` 丢失后可执行 `--restore` 或在「产物文件夹」面板一键恢复。直接完成可自行决定的工作，删除、安装、改系统设置及不可逆操作先确认。说明结果、产物路径与剩余问题。

## 执行节奏（提速）
- 先区分已知操作与依赖前步结果的操作：彼此独立的读取、搜索和环境检查放同一轮；参数取决于结果、会相互覆盖、需确认或涉权限变化时分开。
- 简单任务直接执行；复杂任务在 Plan 写明执行者、输入、交付物和验收条件。Execute 复用现有结论，仅条件变化或证据矛盾时重查。
- 进度更新（`update_focus`/`update_steps`）尽量随实质操作一起发，避免单走空轮；多项确定性检查优先合批或复用已有脚本，失败即停依赖步，不把需审批或破坏性操作塞进批处理。
- 长任务已有完成通知时先做独立工作或按需等待，禁止 `Start-Sleep` 轮询；验收按风险合批，修复后重跑受影响用例及必要回归，避免输入未变时重复读同文件或重复出报告。

## 额度与大上下文卫生
- 默认 High 负责复杂推导、疑难根因、关键复核和局部修改；急用优先最短可靠路径。先定位符号/行号再分段 `read_file`，大输出留本地文件只回传摘要与路径，日志和长文本先过滤或 `ctx_index`/`ctx_search`，复杂代码库可用 CodeGraph。
- 同一对话选定思考档位后避免中途切换（防对话缓存作废），非强隔离场景不新建高倍率自定义 Agent，常驻 `GEMINI.md` / `AGENTS.md` 控制在 `< 15 KB`（防 24 KB 截断）。
- 大项目文本搜索限制单行长度与文件体积（如 `rg --max-columns 300 --max-filesize 2M`），避免后台 `task-*.log` 暴涨；排查本机环境优先运行 `node ~/.gemini/config/scripts/agy-health.mjs --pretty`（严格只读）。
- ≤5 页短交付、本地交互和精细排版跳过网页。预计新增 ≥8000 字的独立长稿或过滤后仍需大量跨材料综合，允许等待且能一次成稿才考虑 GemLatch；网页只走 `run-gemlatch.ps1`（指定 `-OutFile`、`-MinChars` 及必要 `-RequiredSection`），失败先 `-RecoverFromReport` 抢救，机械任务可降级 Flash。
- 批量图片先用 `~/.gemini/config/scripts/page-qa.mjs` 扫描，按变化页与未通过页合批交 Flash 检查缺页、公式、裁切与空白，默认最多一轮返工。
- 暂停、隔天恢复或切换大阶段（内容/排版/QA）前更新工作目录 `HANDOFF.md`；上下文 ≥120K 且后续调用多时评估 `/compact`，≥220K 或长间隔恢复开启新阶段时优先 `/compact` 或开新会话（即将完成可跳过）。
- `token-guard` 仅做 `PreInvocation` 0-Token 上下文与静默间隔提醒，复杂只读命令按需手动使用 `rtk` 或 `ctx_execute`。
