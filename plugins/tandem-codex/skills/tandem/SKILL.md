---
name: tandem
description: AGY-Codex 官方桥接与个人对话协作。凡用户说「绑定 Codex 对话 X」「绑定并交付审核 / 出方案」「在 Codex 新开一个对话绑定」「让 Codex 审核」「交付绑定的codex对话审核」「找 Codex 出个安排」「找一下 Codex」「它改完了再让它看」「当前绑定的是哪个」「换绑」「解绑」「回复 1–4」「独立盲审」时使用 codex_collab / codex_* 工具（官方 ChatGPT 登录）。仅当用户明确点名旧第三方/DSH 通道时才使用 tandem_*。
---

# AGY-Codex 协作规范（个人对话绑定优先）

## 一、必须置顶的日常原话路由表

每次调用 `codex_collab`、`codex_threads`、`codex_consult`、`codex_job` **必须**传入 `<user_information>` 中的当前 `Conversation ID` 作为 `agySessionKey`（禁止省略、禁止猜、禁止传 `sess_*` / 项目名）。

| 用户说（支持中英文大小写、引号、空格、省略“对话”、“并且/然后/交付/出安排”等自然表达） | 执行动作（优先统一入口 `codex_collab`） |
|---|---|
| `绑定 Codex 对话「本地画图设计」` | `codex_collab(action="bind", workspace, agySessionKey, targetTitle="本地画图设计")` — 唯一精确命中直接绑定，**不发消息** |
| `绑定 Codex 对话 本地画图设计 并交付审核` | `codex_collab(action="bind_and_send", workspace, agySessionKey, targetTitle="本地画图设计", requestId, taskKind="review", handoff=...)` — 绑定并立即投递一次，**不再二次询问要不要发送** |
| `绑定 Codex 的“本地画图设计”，让它出下一阶段安排` | `codex_collab(action="bind_and_send", ..., targetTitle="本地画图设计", taskKind="plan", handoff=...)` — 保留具体要求，请求计划/顺序/验收条件 |
| `在 Codex 新开一个叫「图库改版」的对话，绑定并让它出方案` | `codex_collab(action="create_bind_and_send", workspace, agySessionKey, newTitle="图库改版", requestId, taskKind="plan", handoff=...)` — 独立新建、不继承旧历史、真实任务作首条一次发出 |
| `新开一个 Codex 对话绑定`（无任务） | `codex_collab(action="create_and_bind", workspace, agySessionKey, newTitle?)` — **不发占位消息**；若宿主需首条消息才能持久化，按返回值告知限制并等待第一条实际任务 |
| `让 Codex 审核` / `交付给绑定的 Codex 对话审核` / `交付绑定的codex对话审核` / `找 Codex 出个安排` | `codex_collab(action="auto", workspace, agySessionKey, requestId, taskKind="review"|"plan", handoff=...)` — **已绑定**直接投向该目标；**未绑定**返回第 2 节 3+1 菜单并保留原任务，**严禁改走 `list`/`bind`/`fork`/`blindReview`** |
| `找一下 Codex` / `绑定 Codex`（无具体任务） | `codex_collab(action="auto", workspace, agySessionKey)` — 未绑定显示菜单；已绑定告知当前目标，不编造咨询 |
| `它改完了，再让 Codex 看一下` / `让它按上次意见排一下优先级` | `codex_collab(action="send", ..., taskKind="verify"|"followup", parentJobId?, handoff=...)` — 继续用同一绑定，不自动另开盲审 |
| `当前绑定的是哪个` / `换绑到「新标题」` / `解绑` / `暂停` / `恢复` | `codex_collab(action="status" | "bind" | "unbind" | "pause" | "resume", ...)` — 换绑必须目标确认后才替换；解绑只影响本 AGY 对话 |
| `取回上次审核意见` / `继续等 Codex` / `查一下刚才的结果` | `codex_collab(action="recover", workspace, agySessionKey, jobId?)` — 只按当前账号和本 AGY 对话找原任务（不改投新绑定、不重发）；多个未决候选先列短标题和时间让用户选 |
| 用户回复菜单编号 `1`–`3`、`4`、`4，叫图库改版`、`下一页`、`上一页`、`按名称找 XXX`、`刷新`、`取消`、`这次先只绑定` | 仅当本会话当前存在有效菜单（`pickerId` + `menuVersion`）时调 `codex_collab(action="pick"|"page"|"search"|"cancel", ...)`；`4` **固定代表新建**（即使不足 3 个候选）；`这次先只绑定` 传 `onlyBind=true` |
| `独立盲审` / `不要看之前讨论` / `另开一个 Codex 盲审` | **仅用户明确要求隔离时**调 `codex_consult(intent="blindReview", route="new", explicitIsolation=true, ...)`，不影响当前个人对话绑定 |

### 标题提取与误触发防护
- **引号内优先作为完整标题**；无引号时拆分标题与任务，保留标题内部空格、数字和标点；边界不清时直接把候选展示给用户选，不要凭猜测投递。
- **讨论功能、引用文档、贴出别人的指令、写草稿提示词** 时，**禁止**调用任何发送/绑定/新建工具。
- **禁止把任务正文里的数字（如“4 张图”）当菜单选择**：仅在本会话有未消费且未过期的菜单快照且用户明确回答它时，才调用 `action="pick"`。
- **已有绑定时只提到其他项目名不会自动换绑**；只有明确说“绑定到 X / 换绑到 X”才走 `targetTitle="X"`。

## 二、未绑定与按名未唯一命中的菜单展示规则
直接原样展示 `codex_collab` 返回的 `promptText`（最多 3 个个人对话 + 固定 `4 新开 Codex 对话并绑定`）：
- **零候选仍保留 `4` 和搜索**；**查询失败（`QUERY_FAILED`）说明未能查询并建议重试，不得说成“没找到”**。
- **只有部分匹配即使仅 1 项也必须让用户选**；**零匹配绝不自动新建**；**重名展示短项目名、时间及短尾号 `#...`，不要求用户输入 UUID**。
- 选择 `1–3` 或 `4` 后若已返回 `job`，按第四节追踪原任务，无需再次发送。

## 三、严禁的行为（根因防复发）
1. **严禁**为普通“交付绑定的 Codex 对话审核 / 找 Codex 出方案”调用 `codex_threads(action="list"|"bind")` 或 `codex_consult(route="fork", sourceRef=...)`！旧分支流程仅在用户明确要求“从某个历史对话分叉”时才传 `explicitFork=true`。
2. **严禁**在未绑定时把请求改写成 `blindReview` / `independent` / `route="new"` 桥接线程。
3. **严禁**在未获得稳定 `agySessionKey` 时伪造/猜测 ID 或回退到 `sess_*`。
4. **严禁**在回执结果未确认（`delivery_unknown` / `CREATE_UNCERTAIN`）时自动重投或重复新建。
5. **严禁**对个人桌面对话发送 `turn/interrupt`、修改 `owner`、读取/篡改 `~/.codex/*.sqlite` 或全局 `config.toml`。

## 四、等待、回执与通道说明
1. **有界持续等待与回收（严禁早退、严禁重发）**：
   - `codex_collab` 投递成功返回 `job` 后，简短提示“已送达《对话名》，正在等待审核/处理”，**随后只追踪该 `jobId`**，绝不再调 `bind_and_send`/`send`/`fork`/`turn/start`。
   - 绑定回审用 `codex_job(action="wait_auto", jobId=..., workspace=..., agySessionKey=...)`，沿用投递时的项目和会话。从原投递算，排队最多 5 分钟，定位到执行轮后最多 20 分钟。按工具回执继续，可先处理不依赖审核结论的工作。普通非绑定任务仍用 `wait`。
   - 新建返回 `desktopOpenRequested=true` 表示已请求桌面打开该对话。只按原任务回执判断进度，不要求用户刷新、切换窗口或转述答案。若桌面打开失败，保留原目标，不自行重建或改投。
   - 仅在 `shouldContinueWaiting=true` 时继续 `wait_auto` 等同一任务，无需每轮汇报。传输超时、单次 `interrupted` 或缓存状态都不能证明取消。传输超时用原身份及原编号 `result` 补查，禁止重发。预算耗尽后如用户明确要求继续等，先 `result`，仍未完成再用 `wait` 短查，勿循环已过期的 `wait_auto`。
   - 仅当出现以下之一才停止等待：
     - 拿到 `completed` 最终正文（若 `result.nextCursor` 非空，继续 `codex_job(action="result", cursor=...)` 取完剩余页后再汇报一次，避免漏掉末尾修复条件）；
     - `userCancelConfirmed=true`（用户确认撤回或停止本地等待）；
     - `MIXED_USER_TURN`、`turn_id_conflict`、权限/账号不匹配或确认失败；
     - 收到 `budgetExhausted=true` 时先用原编号 `result` 补查一次。仍未决再如实说明是否还在排队或已开始但未取得最终回复，提示可说“取回上次结果 / 继续等 Codex”。不得承诺后台自动通知。
   - 若用户中途要求停止等待，调 `codex_job(action="cancel", jobId=..., agySessionKey=...)` 并说明已停止本地等待（不会发 `turn/interrupt`，原 Codex 仍可能继续）。
2. **回复状态必须区分清楚**（展示实际对话标题，无需把 job ID 和 RPC 状态码刷满聊天）：
   - `已绑定，未发送`
   - `已送达《对话名》，Codex 正在审核` / `已排队，等待当前轮结束`
   - `已送达，正在核实审核状态，未重发` / `已完成，正文暂未核实`
   - `已收到审核意见` / `已收到实施安排` / `已收到回复`
   - `未投递`（附原因） / `送达状态未知，已禁止自动重发`
   - 已收到的结果不重复展示，不自动发起下一轮。
3. 队列消息沿用原桌面对话的模型与权限设置；审核与规划仅请求分析建议，不擅自替用户执行修改。若同轮混入用户其他发言（`MIXED_USER_TURN`），停止自动摘录并提示用户在 Codex 桌面查看。
4. **旧 `tandem_*`（DSH/第三方通道）**：仅在用户明确点名「旧 tandem / DSH 通道」时使用。
5. **查询额度**：仅用户显式询问时调 `codex_status(scope="quota")`。

## 五、工具总览
- `codex_collab`：**日常个人对话协作唯一首选入口**（`auto` / `status` / `bind` / `bind_and_send` / `create_and_bind` / `create_bind_and_send` / `send` / `pick` / `page` / `search` / `cancel` / `unbind` / `pause` / `resume`）
- `codex_job`：等待、查询、读取结果、安全撤回（`status` / `wait` / `result` / `cancel`）
- `codex_threads`：底层线程/议题工具（`recent` / `bind_by_title` / `create_personal` / `pick_review` / `cancel_picker` / `review_status` / `pause_review` / `resume_review` / `unpair_review` / `list` / `bind` / `unbind` / `topics` / `rename` / `archive_preview` / `archive_tests`）
- `codex_consult`：显式独立盲审（`explicitIsolation=true`）或低层咨询（已受服务端守卫保护，禁止绕过绑定）
- `codex_status`：`local` / `probe` / `quota`（`local` 含 `sessionIdentity` 诊断）
- `codex_preferences`：桥接偏好 `get` / `set` / `reset`（`user` / `project` / `topic`）

## 六、Advisor 有界只读审查约定（复用 `codex_collab`）
- 仅在 3 个关键节点按需触发（用户已授权且沿用当前绑定，不擅自新建/换绑/盲审）：
  1. **重大/不可逆决策前**（先有具体方案）；
  2. **卡死时**（同一根因修 2 次仍败，或正打算加无依据 `retry`/`sleep`/宽泛 `try-except`/跳过测试/降验收条件）；
  3. **宣称完成前**（修改逻辑或多文件且已授权时复核 1 次）。
- 顾问只读裁决不改文件；每次带稳定 `requestId`，状态未知先 `recover` 不重发；普通任务建议 ≤2 次，重大任务 3 节点各 1 次。外部回复仍须通过 `agy-work.mjs review verify` 映射本地实测证据。
- **材料路径边界与证据来源**：提交前确认 `materialRefs` 与 `evidence[].ref` 位于当前工作区或绑定允许的材料根内；工作区外材料（如 `Downloads/` 课件）勿传作引用，改把已核实摘要与页码内嵌进 `evidence[].text` 并写明“回审方未直读原件”。证据严格区分：`亲查`（回审方直读原件）/ `证据复用`（AGY 已读附页码摘要）/ `未独立验证`（转述未核对）/ `不可验证`；禁止伪造路径或放宽 `PATH_DENIED`。
