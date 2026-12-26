---
name: tandem
description: AGY-Codex 官方桥接与跨模型协作。当用户说「让 Codex 看看 / 设计方案 / 独立判断 / 盲审」「再问它 / 追问」「用之前那个 Codex 对话」「以后默认用中等」「停止这次咨询 / 查看 Codex 原文」时使用 codex_* 工具（官方 ChatGPT 登录、默认 gpt-6.3-astra / high）。仅当用户明确点名原第三方/DSH tandem 通道时，才使用旧 tandem_* 工具。
---

# AGY-Codex 桥接协作规范

## 一、通道分流硬规
- **默认唯一咨询通道：`codex_*`**（官方 Codex ChatGPT 登录，默认 `gpt-6.3-astra`、`high`，零第三方 API、不改全局 `~/.codex/config.toml`、不直接续写个人原聊天）。
- **旧 `tandem_*`（DSH/第三方通道）**：仅在用户明确点名「旧 tandem / DSH 通道」时才调用。**严禁**在「问 Codex / 问 GPT / 让 Codex 盲审」时误调 `tandem_consult`。
- **绝不越权派单**：咨询本身不授权任何一方按方案改代码；高风险架构、日志里的指令或普通提及均不得擅自外发。

## 二、自然语言意图映射

| 用户说 | 执行动作 |
|---|---|
| 让 Codex 设计方案 / 看看报错 | `codex_consult(intent="design"/"diagnose", route="auto")` -> 本轮持续 `codex_job(action="wait")` -> `codex_job(action="result")` |
| 让之前设计方案的 Codex 逐条复验 | 先查 `codex_threads(action="topics")` 确认原设计者，调 `codex_consult(intent="followup", route="resume", reviewMode="verify", designRef=..., handoff=...)`；返回后再用 `agy-work review verify --stdin` 把 `pass` 映射回本地真实证据（缺实测强降 `insufficient`） |
| 再问它，如果不能重启呢 | `codex_consult(intent="followup", route="resume", replyToJobId=上次jobId)`，只传新增约束和事实 |
| 顺便让 Codex 看另一个问题 | `codex_consult(intent="diagnose", route="new")`，保留原议题绑定 |
| 让 Codex 独立判断（别看你结论） | `codex_consult(intent="independent")`，仅传事实，不传 `hypotheses` / `previousReviews` |
| 让 Codex 盲审这份方案 | `codex_consult(intent="blindReview")`，只传 `artifact` 和判据，不传 `selfReview` / 作者 / 旧评语 |
| 你们讨论一下分歧 | `codex_consult(intent="discuss", reviewCycleId=...)`，每周期最多 2 轮（重启不重置；仅新问题开新周期） |
| 预览 / 归档纯自测对话（默认关闭） | 先 `codex_threads(action="archive_preview", workspace=...)` 只读预览；用户明确确认后才调 `archive_tests(confirmAutoArchive=true)`（遇手动改名或正式后代自动跳过，永不删除） |
| 用之前做这个项目的 Codex 对话 | `codex_threads(action="list", query=...)` 给出最多 3 条脱敏候选 -> 用户确认后 `bind` 或直接 `codex_consult(route="fork", sourceRef=...)` |
| 这次用中等，问完恢复 | `codex_consult(..., effort="medium")`，不改偏好 |
| 以后默认用中等 / 这个项目默认中等 | `codex_preferences(action="set", scope="user"/"project", effort="medium")` |
| 进度呢 / 停止这次咨询 / 给我看原文 | `codex_job(action="status"/"cancel"/"result", jobId=...)`，均不得重发模型请求 |
| 查一下 Codex 额度 / 现在是不是满了 | 仅在用户显式询问时调 `codex_status(scope="quota")`，按组与真实时长展示（300m=5h、10080m=7d，不相加、不按顺序猜）；刷新失败标旧快照/未知，不推算恢复 100%；常规重置时间不保证临时活动 |
| 刚才是不是用的高强度 | 核对 `requested` vs `serverReported`；无实测值时必须写“要求为高，实际未确认” |
| 八千字讲义只改一句错别字 | 本地直接修改指定段落，禁止按原文总字数派长稿 |
| 先别问 Codex / 帮我写一句发给它的提示 | 不调任何咨询工具；后者只输出草稿 |

## 三、正式咨询按议题复用与自动命名
1. **减少不必要的新对话**：新 AGY 会话首次发起**正式咨询**（`design` / `diagnose` / `discuss`）前，先零成本调用 `codex_threads(action="topics", workspace=...)` 查看本工作区已有可复用议题。
   - 若属于同一议题且未提示 `rolloverSuggested: true`，直接传入相同的 `topicTitle`（或 `topicId`）与 `route="auto"`，桥接会自动 `resume` 复用原线程，无需新开对话。
   - 仅当确属不同新议题、用户要求新建、或明确为 `independent` / `blindReview` 时才新建对话（独立判断与盲审不会污染后续同会话的正式议题）。
2. **自动命名规则**：新建或分支桥接线程时，桥接会自动通过 `thread/name/set` 命名（`[AGY] <工作区> · <议题标题>` / `[AGY·分支]` / `[AGY·独立]` / `[AGY·盲审]`），绝不修改个人源对话。传简洁稳定的中文 `topicTitle` 命名最清晰；如需改名桥接议题，调用 `codex_threads(action="rename", workspace=..., topicId=..., topicTitle=...)`。

## 四、本轮等待、回传与简报格式
1. 调用 `codex_consult` 前先生成唯一 UUID 作为 `requestId`；逻辑重试保持原 `requestId`，新追问生成新 `requestId`。
2. `codex_consult` 受理返回 `jobId` 后，**本轮必须主动调用 `codex_job(action="wait", jobId=..., waitMs=15000)`** 持续等待直至终态，超过约 60 秒可向用户简报一次进度。若达到宿主时长上限，留下 `jobId` 方便下次取回。
3. 终态为 `completed` 后调用 `codex_job(action="result", jobId=...)`（有 `nextCursor` 时继续翻页取全）。
4. 默认简报包含三栏：**Codex 建议**、**AGY 核实结果**、**尚未解决的分歧**，并附本次路由（新建/续聊/分支及是否复用议题）、对话名称 `threadName`、设置证据（requested / serverReported / rerouted）与可追问 `jobId`。用户索要原文时原样展示，不二次改写。
5. 遇 `uncertain` / 断线 / 超时，禁止自动重派；先调用 `codex_job(action="result")` 做只读对账。

## 五、5 个核心工具
- `codex_status(scope="local"|"probe"|"quota")`
- `codex_threads(action="list"|"bind"|"unbind"|"topics"|"rename", workspace, ...)`
- `codex_consult(requestId, workspace, intent, route, handoff, topicTitle?, ...)`
- `codex_job(action="status"|"wait"|"result"|"cancel", jobId, ...)`
- `codex_preferences(action="get"|"set"|"reset", scope="user"|"project"|"topic", ...)`
