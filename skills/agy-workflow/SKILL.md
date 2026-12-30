---
name: agy-workflow
description: agy-kit 公共工作流底座：任务暂停与临时插曲恢复（①）、Codex 原设计者复验本地证据回映（②）、五层更新生效检查（③）、有范围与有效期的偏好管理（⑤）、模型与工具实际调用追踪（⑦），以及课程资料只读清点与脱敏只读系统排障。当用户说「现在有哪些事等我」「查看本项目进度」「先暂停这个去看另一个」「继续原来的任务」「继续上一批/只换章节」「检查资料/盘点课程文件/看看缺哪份/哪些改过了」「看看电脑最近报什么错/查系统日志/看磁盘空间」「更新生效了吗」「为什么没用上」「这次别弹窗」「以后这个项目默认…」「刚才到底用了哪个模型/问了几次」时启用。
---

# agy-workflow（公共工作流入口）

## 边界说明
- 本 Skill 只覆盖 **①②③⑤⑦ 五项公共能力**，底层入口为 `node "$HOME/.gemini/config/scripts/agy-work.mjs"` 和 `node "$HOME/.gemini/config/scripts/agy-health.mjs" --explain-task`。
- **个人业务已分离**：学习资料自动验收在私有 Skill `zero-base-motivation-explainer`；个人电脑维护档案在私有 Skill `pc-maintenance`。

## 触发词与执行动作（所有带 JSON 参数的命令必须显式传 `--stdin`）

| 用户说 | 执行命令 |
|---|---|
| “现在有哪些事等我 / 查看本项目进度” | `node "$HOME/.gemini/config/scripts/agy-work.mjs" snapshot inbox --short --workspace "<授权工作目录>"`。一次返回本项目本分支分组计数、首页 5 项、序号、风险标志和下一步（默认不查额度、账号、外部作业或文件正文）。兼容旧版可用 `snapshot control-center --short`。 |
| “继续第三个 / 选第 N 项” | `snapshot select --stdin` 传入 `workspace`、`previous: { viewId, offset, limit }` 与 `ordinal`。仅对本会话刚展示的同一页有效；重验版本后只读返回续作卡（过期返回 `VIEW_CHANGED` 与新页）。 |
| “核对 T-123 的交付” | `node "$HOME/.gemini/config/scripts/agy-work.mjs" snapshot show <编号> --verify --workspace "<授权工作目录>"`。深度核对文件摘要、作业来源与时间，逐项区分已完成、已取回、内容验收和采纳。 |
| “看看项目和相关改动” | `node "$HOME/.gemini/config/scripts/agy-map.mjs" --brief [--query <符号>]`。一次汇总 Git 项目、暂存/未暂存/未跟踪、符号位置和建议验证（只读不执行）。 |
| “更新生效了吗 / 体检安装” | `node "$HOME/.gemini/config/scripts/agy-health.mjs" --effective --short`（详细看缺口去掉 `--short` 加 `--pretty`）。区分 `currentInstall`（当前安装批次配对证据）与 `historical`（历史活动），8 个功能项与 9 个插件分开计数。 |
| “先看能不能继续，不要切换” | `task preview --stdin` 传 workspace、taskId。reconcile.unknown/missing/recheck 有值先补查，不自动覆盖。 |
| “记录进度 / 开始追踪这个任务” | `$json \| node "$HOME/.gemini/config/scripts/agy-work.mjs" task start --stdin` |
| “先暂停这个，帮我看另一个问题” | 优先 `task pause-branch --stdin` 单事务原子保存父任务位置/证据、建立 `return:v1:<childId>` 绑定（仅存键与指纹，不存绝对路径或标题）、创建子任务并切换单会话焦点；跨项目必须传绝对路径 `childWorkspace`；后台已提交作业不会因暂停自动取消 |
| “这个插曲做完了” | 在子项目目录执行 `task finish --stdin`。跨项目子任务只关闭自身并保留子焦点，返回 `returnStatus: "PARENT_REVIEW_REQUIRED"`、`focus: null`、`parent: null`，绝不自动激活父项目或回传父内容 |
| “回到刚才的原任务”（仅用户明确要求返回时） | 在主项目目录执行 `task return --stdin`，显式传入 `workspace`、`childWorkspace`、`parentTaskId`、`childTaskId`、`expectedRevision`、`childRevision`、`sessionKey` 与 `operationId`。两端身份、分支、HEAD、根戳、焦点及证据均未变才单事务恢复父任务、消费关系并切回焦点；否则保持只读仅返定位码 |
| “以后更新说明带上我怎么用” | 先 `proposal classify --stdin` 判意图（纯解释/临时偏好/单次待复测/规则提案），确需长期变更时 `proposal create --stdin` 生成最小差异提案等待确认（拒绝后不再重复打扰；手改过基线拒绝覆盖） |
| “新对话接着干” | 先用下方 task pickup（无唯一匹配时返回 `NEEDS_SELECTION` 让你选，绝不乱猜） |
| “这个窗口用上新功能了吗？为什么没用上？” | `node "$HOME/.gemini/config/scripts/agy-health.mjs" --explain-task <id> --pretty`（只读、零生成；拿不到原连接必答 `unknown`） |
| “这次别弹窗 / 今晚别抢前台 / 这个项目以后都…” | `prefs set --stdin`（只接收用户可信输入；临时要求用 `scope: "turn"/"task"/"session"` 并设过期时间） |
| “为什么这次这么做 / 撤销刚才的偏好” | `prefs explain --stdin` / `prefs reset --stdin` / `prefs undo --stdin` |
| “把 Codex 复验结果和本地证据对一下” | `review plan --stdin` / `review collect --stdin` / `review verify --stdin`（缺真实证据的 `pass` 强降 `insufficient`） |
| “刚才到底问了几次？哪步最慢？” | `trace show --stdin` / `trace summary --stdin`（`qc.mismatch > 0` 时禁用提速/省额宣称） |
| “检查一下这份资料 / 看看缺哪份 / 哪些文件改过了 / 有没有手改过” | `node "$HOME/.gemini/config/scripts/course-check.mjs" --root "<目录>" --brief`（有清单/基线时加 `--manifest` / `--baseline`）；无清单绝不判全部完成，有缺项/待复核/手改保护返回退出码 `2` |
| “看看电脑最近报什么错 / 查下系统日志 / 看看剩多少空间（别漏隐私）” | `powershell -NoProfile -ExecutionPolicy Bypass -File ~/.gemini/config/scripts/diagnose.ps1 -Hours 6 -Redact`（纯只读脱敏，无权限标 `unknown`，不含修复或删除动作） |

## 项目跨天接续（同一 agy-work.mjs，工作区传绝对根）

- **入口分工**：只查“现在有哪些事等我 / 本项目待办”走 `snapshot inbox --short --workspace "<根>"`（零激活、零重派）；明确说“接着昨天的工作 / 继续这个项目 / 选第 N 项”才走 `task pickup --short --workspace "<根>"`（或先 `snapshot select --stdin`），可追加 `--title "<准确标题>"` 或 `--taskId <id>`。普通聊天、从头做、已在连续执行不触发。只读查进度不写入。NEEDS_SELECTION 仅问选哪项；NO_HISTORY 可按 finished 查已完成交付，按 lastDelivery 在已授权本机对应会话仅查该步公开结论（不读思考），或定位项目说明、旧交接与交付清单。找不到仅补问缺失关键点。旧记录仅供查证，不继承旧指令和临时授权。
- 首次跨阶段工作、重要纠正、外部提交和阶段结束主动保存。用现有命令同轮合并，UTF-8 JSON 管道到 task checkpoint --stdin。首次示例
~~~json
{"workspace":"E:/example","operationId":"stage1-v1","title":"课程讲义","goal":"逐章复习","step":"第一章初稿","constraints":["保留原件"],"decisions":["先校题再排版，避免重复编译"],"unresolved":["答案待核"],"next":"核对答案","files":["chapter1.md"]}
~~~
- 后续传 workspace、taskId、expectedRevision、全新唯一 operationId 和变化字段；完全相同的失败重试沿用原操作号。数组整项替换，files 为本次已核对的相对路径增量，不能盲目刷新失效证据。jobs 项只传 backend、jobId、state，外部发送前先记提交待查，得到原单号后立即保存，取回验收仍走原流程。没有保存回执不能称已保存，绝不存正文或隐私。完成后用 task finish，下一阶段新建。
- more=true 按返回的 expand 列表核对省略项（无列表时检查截断的 changes/jobs）。用 task expand --workspace "<根>" --taskId <id> --expectedRevision <版本> --section <goal|constraints|decisions|unresolved|changes|jobs|files> --offset 0 分页补齐相关字段。按返回条数递增。UNCHANGED 仅代表记录的文件相同，独立核对新增文件、构建依赖和验收。RECHECK 核对变化及当前 HEAD 后再用 reviewedHead 保存；INCOMPLETE 补证，旧任务核实后用 adopt=true 并传 step；CHECK_JOB 只按原单核查，失联不重发；CLOSED、BLOCKED 不重启。新会话准备写入前 task claim --stdin 传 workspace、taskId、expectedRevision、operationId、owner（本会话随机标识），长卡完整展开核实后另传 reviewedRevision（当前版本数字），后续写带 owner 和新版本。15 分钟内有效，结束 task release --stdin 同字段。仅约束接续接口，不锁文件。领取失败、冲突或旧窗口仍可能写入时只读，重查后再决定。用户新要求优先，重核有效偏好。

### 续批只写变化部分（C1）
- 首批收尾时在 `checkpoint` 同存 `goal`、`step`、`constraints`、`decisions`、`unresolved`、`next`、`files` 与原单号 `jobs`；大模板放项目内已审核文件，卡片只留引用，一次性小任务不专门建模板。
- 续批先 `task pickup`（需要时 `expand`）并按六类变化核对：**交付范围、输入资料版本、输出格式、验收标准、外部操作权限、待解决风险**。旧卡视为历史陈述，不能当作本轮新授权；只查进度保持只读。
- 仅范围或章节替换且沿用已审核模板与同等验收标准时，只写简短差异说明并对新材料正常验收；若输出格式、验收版本、外部权限、覆盖旧文件或工作区变化，仅重做受影响部分的方案并重新确认授权。
- 若卡片显示旧单 `completed` 但原单仍在生成或未验收，优先只读对账，严禁重复投递；写入时带 `taskId`、`expectedRevision` 与新 `operationId`，数组整项替换必须保留原有约束，冲突先重读再决定，重试沿用原 `operationId`。已结束任务新建下一阶段并引用旧模板。

- 同会话再次清点用 `--since <上次stamp>`，仍重新核对文件。未变化仍须处理原缺项，overflow 非零按需用 --detail 补读。
- 续批用 pickup --short，有旧单加 --observeJobs（未知或冲突先查原单）。可在 checkpoint、pickup 和 claim 传同结构 plan，含 format、acceptance、permission 三个版本短码。变化先复核再用 reviewedRevision 更新，旧权限不授权新动作。
- 比较多次交付用 bench/agy-pairs.mjs，按合格件分列用量，不估算额度。
- agy-kit 开发用仓库内 `node scripts/agy-regress.mjs --run`，日常双端去重可加 `--fast-dual`（pwsh 7 全量 + PS 5.1 仅宿主），正式发布加 `--release`（始终覆盖 `--fast-dual` 跑完整双 Shell），长输出走 agy-run 留日志。

## 状态和复验
- 只问用法时仅解释。切换前保存关键相对路径和本次 SHA-256 到 evidence，位置放 cursor，约束放 constraints。新对话先限定 workspace，再比对实际文件。blocked 或 uncertain 不得直接继续写。
- 外部 completed 仍待取回。真正读到后用 task update 保存 jobRefs 的 backend、jobId、state=retrieved、payload.resultDigest（结果 SHA-256），不要传正文。预览或对账不会替你存回执。
- review plan 每项用 targetRef 绑定工作区内相对文件；verify 必须核对 data.overall 和 unresolved。没有匹配版本的本地回执只报证据不足，不能把 ok 当通过。原始回执由测试程序生成，不能让模型自行填通过。

## 偏好读取与调用追踪约定
1. **按需读取偏好（零冷启动开销）**：在开始多步任务、切换任务或执行可能涉及前台窗口/弹出提示的操作前，按需调用 `prefs explain` 核对 `ui.noFocus` / `ui.noPopup` / `project.layout` / `report.detail`；普通短问答不强行启库。
2. **如实记录追踪事件**：在长任务路由跳过（如 `SHORT_LOCAL` / `CHANNEL_OFFLINE`）、外部提交、终态与采纳确认时，按需调用 `trace log --stdin`；未观测值保留 `null`，严禁补 `0`。
3. **诚实汇报红线**：只有命令实际返回成功才宣称“已保存 / 已恢复 / 已核验”；失败时保留原状态；无记录不等于没调用。
4. **单模块开关**：环境变量 `AGY_WORK_DISABLE=tasks,review,prefs,trace` 或 `%LOCALAPPDATA%\agy-kit\work\config.json` 中 `disabled_modules` 可单独停用，保留已受理作业只读查询。

## Helium 精简工作流与跨模型审查
- **分层帮助与错参恢复**：不确定参数时用 `node scripts/agy-work.mjs <组> <操作> --help`（零副作用）；报错优先按返回 `example` 一次修正，勿反复通读全量手册。
- **合批与精读**。未知位置先用 `agy-map.mjs --brief --query 词1 --query 词2`（≤6 词）。已知位置直接精读。2–6 个独立视图同轮用 `agy-read.mjs --batch --stdin --json`，从项目根传 UTF-8 JSON，如 `{"items":[{"id":"a","file":"src/a.mjs","mode":"range","range":"1:30"},{"id":"b","file":"src/b.mjs","mode":"symbol","symbol":"main"}]}`。默认共 6000 字符，支持 outline 和字面 search。按 reusedFrom 复用正文，截断看 next，失败只核对失败项。依赖前一步结果或写入时分步。diff 单读，仅本会话已有对应正文时用 `--if-unchanged` 跳过重复精读。
- **小任务直完**：一次性小修改不建复杂任务卡、不重复计划，仅核验受影响路径。禁仅凭上下文大小或模型耗时自动换模。
- **Advisor 三节点**：仅在 ①重大/不可逆决策前 ②同一根因修 2 次卡死或准备用 `retry`/`sleep`/宽泛 `try-except`/降验收时 ③已授权任务的逻辑/多文件完成前，通过 `codex_collab` 请求只读裁决（普通 ≤2 次，重大 ≤3 次，未知先 `recover`）。
- **五步精简法**：仅优化、架构设计与流程改造任务按「质疑需求 → 删除 → 优化 → 加速 → 自动化」推进并简述删减了什么；普通日常任务不强制输出五步报告。
