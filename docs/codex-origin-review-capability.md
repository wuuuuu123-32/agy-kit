# P0 能力表｜无抢占回到原 Codex 桌面对话

验证时间：2026-12-29（本机实测，未修改 Codex 数据库/锁文件/配置，未抢占个人主线程）。

## 1. 环境与版本指纹

| 组件 | 实测版本 / 路径 |
|---|---|
| Codex Desktop 宿主 | `OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0`（`ChatGPT.exe` PID `46440`） |
| 桌面端内部 App Server | `codex-cli 0.177.4`（`...\CodexRollback\0.177.4\...\bin\codex.exe`，PID `60896`） |
| 全局 npm Codex CLI | `codex-cli 0.163.0`（`codex.ps1`，**版本旧于桌面端**） |
| AGY 已安装插件 | `tandem-codex` `2.0.0`（`C:\Users\123\.gemini\config\plugins\tandem-codex`，与仓库一致） |
| AGY 会话身份环境变量 | `ANTIGRAVITY_CONVERSATION_ID`（已实测宿主有注入） |
| 桌面 App Server 传输 | 私有 `stdio://` 父子管道；**无 TCP 端口、无 `app-server-control.sock`**（`daemon version` 返回连接失败 os error 10050） |

## 2. 核心三问实测结论

| 问题 | 实测答案 | 证据等级 |
|---|---|---|
| **谁持有原对话？** | 桌面端 `ChatGPT.exe` 拉起的私有 `codex.exe 0.177.4 app-server`（PID `60896`）排他持有 `thread-writer-locks\<threadId>.lock`（尝试独占打开返回进程占用错误）。 | **已实测** |
| **谁能把独立请求排到原对话队尾？** | 独立 `codex.exe 0.177.4 app-server` 进程在 `initialize` 时声明 `capabilities: { experimentalApi: true }`，通过官方 **`thread/queue/add`**（与官方 `codex queue` CLI 同路径）入队。<br>双进程隔离实验证明：<br>1. 不触碰 `thread-writer-locks`，不报 `already has an active writer`（对比 `thread/resume` 直接拒绝）。<br>2. 持有该线程的私有 `stdio://` `app-server` 内置 `queued_thread_revisions` 轮询（约 10 秒，实测 `+10134ms`），自动触发 `thread/queue/changed` 并在线程空闲时自动启动新 turn。<br>3. 排队未执行前可用 `thread/queue/delete({ threadId, queuedSubmissionId })` 安全撤回。 | **已实测（隔离双进程）**，待单次授权真实闭环复核 |
| **如何准确取回该请求的回复？** | 通过无锁并发只读接口 **`thread/turns/list({ threadId, itemsView: 'full', sortDirection: 'desc', limit: 20 })`** 精确查找含 `userMessage.clientId === clientUserMessageId` 的 turn，检查该轮未混入其他 `userMessage` 后，仅提取该轮唯一 `agentMessage(phase: 'final_answer')`。 | **已实测（只读并发 + 目标线程结构核对）**，待真实闭环复核 |

## 3. 三层能力矩阵（协议有 ≠ 本机开放 ≠ AGY 获准调用）

| 能力 | 协议定义（0.177.4） | 本机运行时开放 | AGY 进程可调用（无抢锁） | 关键限制 |
|---|---|---|---|---|
| `thread/list` / `thread/read` / `thread/turns/list` | 有 | 是 | **是**（已实测并发读取目标线程） | 不读锁，不触发模型 |
| `thread/queue/add` | 二进制内部实现（未出现在导出的 `ClientRequest.json`） | 是（需 `experimentalApi: true`） | **是**（已隔离实测入队并约 10s 自动触发 turn） | **重复 `clientUserMessageId` 会重复入队**；须由桥接本地强幂等守卫；**不支持逐轮覆盖 sandbox/model/effort** |
| `thread/queue/list` / `thread/queue/delete` | 二进制内部实现 | 是（需 `experimentalApi: true`） | **是**（已实测） | 仅能撤回尚未转入 turn 的排队消息 |
| `thread/resume` / `turn/start` | 有 | 是 | **否（对桌面打开线程会冲突）** | 报 `already has an active writer`，严禁用于个人主线程 |
| `turn/interrupt` | 有 | 仅持有者 | **禁用** | 绝不中断个人主线程正在执行的轮次 |
| 逐轮强制 `read-only` 沙箱 | `thread/queue/add` 无此字段 | **否** | **否** | 排队消息沿用原桌面对话自身的权限、模型与审批策略；**不能把提示词“请只读”当成强制沙箱**，也不修改用户全局权限 |
| 桌面 `app-server-control.sock` 直连 | CLI 有 `daemon` / `proxy` | **否**（桌面未启用 daemon） | **否** | 当前仅通过官方队列机制联动 |

## 4. 安全边界与显式披露

1. **禁止行为**：绝不直接读写 `~/.codex/*.sqlite`、rollout、锁文件或所有者标记；绝不模拟键鼠、抢焦点、改剪贴板或修改 `~/.codex/config.toml`；绝不将个人主线程 `owner` 改为 `bridge`。
2. **权限限制披露**：`personal-desktop` 队列回审**无法逐轮强制改为 `read-only` 沙箱**；仅通过明确提示词约束「只审核，不改代码」并保留桌面端原有的审批提示边界。若需严格只读沙箱隔离，应使用独立盲审（`explicitIsolation=true`）。
3. **防混入原则**：若某轮 `turn.items` 出现多条 `userMessage` 或非本请求 `clientId`，桥接立即停止自动回传并标为 `MIXED_USER_TURN`。
4. **单次投递与恢复**：先写本地 `submitting` 再调一次 `thread/queue/add`；超时先查 `thread/queue/list` 与 `thread/turns/list` 对账 `clientUserMessageId`，找不到则标记 `delivery_unknown`，**绝不自动重投**。
5. **功能开关**：通过环境变量 `AGY_CODEX_BOUND_REVIEW=0`（或单绑定 `pause_review` / `unpair_review`）可随时关闭新投递，不影响现有正式议题与用户聊天。
