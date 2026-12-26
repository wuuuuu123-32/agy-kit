---
name: agy-workflow
description: agy-kit 公共工作流底座：任务暂停与临时插曲恢复（①）、Codex 原设计者复验本地证据回映（②）、五层更新生效检查（③）、有范围与有效期的偏好管理（⑤）、模型与工具实际调用追踪（⑦）。当用户说「现在有哪些事等我」「查看本项目进度」「先暂停这个去看另一个」「继续原来的任务」「更新生效了吗」「为什么没用上」「这次别弹窗」「以后这个项目默认…」「刚才到底用了哪个模型/问了几次」时启用。
---

# agy-workflow（公共工作流入口）

## 边界说明
- 本 Skill 只覆盖 **①②③⑤⑦ 五项公共能力**，底层入口为 `node ~/.gemini/config/scripts/agy-work.mjs` 和 `node ~/.gemini/config/scripts/agy-health.mjs --explain-task`。
- **个人业务已分离**：学习资料自动验收在私有 Skill `zero-base-motivation-explainer`；个人电脑维护档案在私有 Skill `pc-maintenance`。

## 触发词与执行动作（所有带 JSON 参数的命令必须显式传 `--stdin`）

| 用户说 | 执行命令 |
|---|---|
| “现在有哪些事等我 / 查看本项目进度” | `node ~/.gemini/config/scripts/agy-work.mjs snapshot control-center --workspace "<授权工作目录>"`（或 `snapshot show`）；只展示优先级文字摘要，注明上次记录时间，绝不自动查额度或写库。无记录不代表外部没运行。 |
| “先看能不能继续，不要切换” | `task preview --stdin` 传 workspace、taskId。reconcile.unknown/missing/recheck 有值先补查，不自动覆盖。 |
| “记录进度 / 开始追踪这个任务” | `$json \| node ~/.gemini/config/scripts/agy-work.mjs task start --stdin` |
| “先暂停这个，帮我看另一个问题” | 优先 `task pause-branch --stdin` 单事务原子保存父任务位置/证据并创建子任务（支持跨项目插曲不复制父任务私有文件）且切换单会话焦点；后台已提交作业不会因暂停自动取消 |
| “处理完了，继续原来的任务” | `task finish --stdin`（仅回传简短结论，不灌回调试日志）→ 再按文件摘要与在途作业对账恢复；旧 `blocked` 必须显式传 `unblockConfirmed: true` 方可解锁 |
| “以后更新说明带上我怎么用” | 先 `proposal classify --stdin` 判意图（纯解释/临时偏好/单次待复测/规则提案），确需长期变更时 `proposal create --stdin` 生成最小差异提案等待确认（拒绝后不再重复打扰；手改过基线拒绝覆盖） |
| “新对话接着干” | `task handoff --taskId <id>` 或 `task resume --stdin`（无唯一匹配时返回 `NEEDS_SELECTION` 让你选，绝不乱猜） |
| “这个窗口用上新功能了吗？为什么没用上？” | `node ~/.gemini/config/scripts/agy-health.mjs --explain-task <id> --pretty`（只读、零生成；拿不到原连接必答 `unknown`） |
| “这次别弹窗 / 今晚别抢前台 / 这个项目以后都…” | `prefs set --stdin`（只接收用户可信输入；临时要求用 `scope: "turn"/"task"/"session"` 并设过期时间） |
| “为什么这次这么做 / 撤销刚才的偏好” | `prefs explain --stdin` / `prefs reset --stdin` / `prefs undo --stdin` |
| “把 Codex 复验结果和本地证据对一下” | `review plan --stdin` / `review collect --stdin` / `review verify --stdin`（缺真实证据的 `pass` 强降 `insufficient`） |
| “刚才到底问了几次？哪步最慢？” | `trace show --stdin` / `trace summary --stdin`（`qc.mismatch > 0` 时禁用提速/省额宣称） |

## 状态和复验
- 只问用法时仅解释。切换前保存关键相对路径和本次 SHA-256 到 evidence，位置放 cursor，约束放 constraints。新对话先限定 workspace，再比对实际文件。blocked 或 uncertain 不得直接继续写。
- 外部 completed 仍待取回。真正读到后用 task update 保存 jobRefs 的 backend、jobId、state=retrieved、payload.resultDigest（结果 SHA-256），不要传正文。预览或对账不会替你存回执。
- review plan 每项用 targetRef 绑定工作区内相对文件；verify 必须核对 data.overall 和 unresolved。没有匹配版本的本地回执只报证据不足，不能把 ok 当通过。原始回执由测试程序生成，不能让模型自行填通过。

## 偏好读取与调用追踪约定
1. **按需读取偏好（零冷启动开销）**：在开始多步任务、切换任务或执行可能涉及前台窗口/弹出提示的操作前，按需调用 `prefs explain` 核对 `ui.noFocus` / `ui.noPopup` / `project.layout` / `report.detail`；普通短问答不强行启库。
2. **如实记录追踪事件**：在长任务路由跳过（如 `SHORT_LOCAL` / `CHANNEL_OFFLINE`）、外部提交、终态与采纳确认时，按需调用 `trace log --stdin`；未观测值保留 `null`，严禁补 `0`。
3. **诚实汇报红线**：只有命令实际返回成功才宣称“已保存 / 已恢复 / 已核验”；失败时保留原状态；无记录不等于没调用。
4. **单模块开关**：环境变量 `AGY_WORK_DISABLE=tasks,review,prefs,trace` 或 `%LOCALAPPDATA%\agy-kit\work\config.json` 中 `disabled_modules` 可单独停用，保留已受理作业只读查询。
