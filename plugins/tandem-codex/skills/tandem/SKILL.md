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
| 再问它，如果不能重启呢 | `codex_consult(intent="followup", route="resume", replyToJobId=上次jobId)`，只传新增约束和事实 |
| 顺便让 Codex 看另一个问题 | `codex_consult(intent="diagnose", route="new")`，保留原议题绑定 |
| 让 Codex 独立判断（别看你结论） | `codex_consult(intent="independent")`，仅传事实，不传 `hypotheses` / `previousReviews` |
| 让 Codex 盲审这份方案 | `codex_consult(intent="blindReview")`，只传 `artifact` 和判据，不传 `selfReview` / 作者 / 旧评语 |
| 你们讨论一下分歧 | `codex_consult(intent="discuss")`，最多 2 轮（首轮 + 核验带新证据追问 1 次） |
| 用之前做这个项目的 Codex 对话 | `codex_threads(action="list", query=...)` 给出最多 3 条脱敏候选 -> 用户确认后 `bind` 或直接 `codex_consult(route="fork", sourceRef=...)` |
| 这次用中等，问完恢复 | `codex_consult(..., effort="medium")`，不改偏好 |
| 以后默认用中等 / 这个项目默认中等 | `codex_preferences(action="set", scope="user"/"project", effort="medium")` |
| 进度呢 / 停止这次咨询 / 给我看原文 | `codex_job(action="status"/"cancel"/"result", jobId=...)`，均不得重发模型请求 |
| 先别问 Codex / 帮我写一句发给它的提示 | 不调任何咨询工具；后者只输出草稿 |

## 三、本轮等待、回传与简报格式
1. 调用 `codex_consult` 前先生成唯一 UUID 作为 `requestId`；逻辑重试保持原 `requestId`，新追问生成新 `requestId`。
2. `codex_consult` 受理返回 `jobId` 后，**本轮必须主动调用 `codex_job(action="wait", jobId=..., waitMs=15000)`** 持续等待直至终态，超过约 60 秒可向用户简报一次进度。若达到宿主时长上限，留下 `jobId` 方便下次取回。
3. 终态为 `completed` 后调用 `codex_job(action="result", jobId=...)`（有 `nextCursor` 时继续翻页取全）。
4. 默认简报包含三栏：**Codex 建议**、**AGY 核实结果**、**尚未解决的分歧**，并附本次路由（新建/续聊/分支）、设置证据（requested / serverReported / rerouted）与可追问 `jobId`。用户索要原文时原样展示，不二次改写。
5. 遇 `uncertain` / 断线 / 超时，禁止自动重派；先调用 `codex_job(action="result")` 做只读对账。

## 四、5 个核心工具
- `codex_status(scope="local"|"probe")`
- `codex_threads(action="list"|"bind"|"unbind"|"topics", workspace, ...)`
- `codex_consult(requestId, workspace, intent, route, handoff, ...)`
- `codex_job(action="status"|"wait"|"result"|"cancel", jobId, ...)`
- `codex_preferences(action="get"|"set"|"reset", scope="user"|"project"|"topic", ...)`
