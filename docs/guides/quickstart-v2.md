# agy-kit v2.0.2 新版使用指南

[返回首页](../../README.md) · [迁移与回退](../v2/migration.md) · [架构与错误码](../architecture/overview.md) · [v2.0.1 验收记录](../v2/acceptance-v2.0.1.md)

在 Windows 上一次查全项目待办、按编号可靠接续、少打扰通知、精准核对升级生效情况。

## 三句最常用的说法

1. **「现在有哪些事等我？」**
   运行 `agy-work.mjs snapshot inbox --short --workspace "<项目目录>"`。一次返回本项目本分支 6 组计数（待核对 `review` / 等你操作 `awaitingUser` / 待取回 `collect` / 进行中 `inProgress` / 已暂停 `paused` / 已结束 `closed`）、首页 5 项、页内序号、修订号和下一步。默认不读取文件正文、不查外部作业、不查额度。
2. **「继续第三个。」**
   运行 `agy-work.mjs snapshot select --stdin`，传入上页返回的 `previous: { viewId, offset, limit }` 与 `ordinal: 3`。工具会重新核验同一页的 `viewId` 和修订号，返回只读续作卡（零激活、零重派）。若期间分支/任务/修订变化，会返回 `VIEW_CHANGED` 与最新页面，不会误改错任务。
3. **「更新生效了吗？」**
   运行 `agy-health.mjs --effective --short`。优先展示 `currentInstall`（当前安装批次的配对证据状态：`missing_files` / `not_ready` / `installed_unobserved` / `verified_batch` / `legacy_unverified`），与 `historical`（历史调用观察）分离。缺少真实同批次配对事件时显示 `installed_unobserved`（绝不伪报已验证）；8 个功能项与 9 个插件分开计数；大日志只告警、不自动删除。

## 完整常用命令示例

在**登记任务时的项目目录**运行：

```powershell
$work = "$HOME/.gemini/config/scripts/agy-work.mjs"
$map  = "$HOME/.gemini/config/scripts/agy-map.mjs"
$hlth = "$HOME/.gemini/config/scripts/agy-health.mjs"

# 1) 查本项目待办首页（一次全范围聚合，不再漏报第 501 项待取回）
node $work snapshot inbox --short --workspace $PWD.Path

# 2) 按上页 viewId 选择第 1 项并只读预览续作卡
'{"workspace":"E:/example","previous":{"viewId":"<viewId>","offset":0,"limit":5},"ordinal":1}' | node $work snapshot select --stdin

# 3) 深度核对指定任务的本地文件与外部作业来源
node $work snapshot show T-123 --verify --workspace $PWD.Path

# 4) 接续昨天的工作（支持按本地日期筛选）
node $work task pickup --short --workspace $PWD.Path --date 2026-12-27

# 5) 一次看项目结构、暂存/未暂存/未跟踪、符号位置和建议验证
node $map --brief --query checkIdentity

# 6) 核对当前安装批次与生效证据
node $hlth --effective --short

# 7) 保守清理预演（默认仅预演，30 天前无关联的已完成任务，不删 trace_events）
node $work task purge --workspace $PWD.Path
```

## 清理与安全边界

- **`task purge` 默认仅预演**：保守保留任何关联作业、焦点、父子任务、`review_designs`、租约以及缺少 `rootStamp` 的旧任务，并返回各类跳过计数。
- **显式执行清理**：必须同时传 `--apply --planId <摘要> --at <预演毫秒> --confirm-user-authorized`。摘要有效期 10 分钟，拒绝未来时间。清理前通过 `VACUUM INTO` 做 SQLite 一致性备份并验证 `PRAGMA integrity_check === 'ok'`；写事务内重算计划，任一变化立即返回 `PLAN_CHANGED` 回滚。
- **`task clear` 裸调用与缺 `--db` 均已拒绝**：必须显式传入 `--db <路径> --confirm-clear-all --backup-confirmed`。执行前先生成并校验 `VACUUM INTO` 一致性备份，单事务清空并写入失效标记防止旧 `operationId` 幽灵重放；途中异常自动全部回滚。

## 跨项目插曲安全返回（v2.0.2 候选）

1. **暂停并切去插曲**：在主项目运行 `task pause-branch --stdin`（必传绝对路径 `childWorkspace`），原子保存父任务暂停修订、`return:v1:<childId>` 关系（不含路径/标题原文）并切换焦点到子任务。`task start` 不再允许借 `parentTaskId` 跨项目挂载。
2. **结束插曲（不自动返回）**：在子项目运行 `task finish --stdin`。若父任务在另一项目，只关闭子任务并返回 `returnStatus: "PARENT_REVIEW_REQUIRED"`、`focus: null`、`parent: null`，焦点停留在子任务，不读取或泄露父项目内容。
3. **显式返回原任务**：仅当用户明确说“回到原任务”时，在主项目运行 `task return --stdin`（含 `workspace`、`childWorkspace`、`parentTaskId`、`childTaskId`、`expectedRevision`、`childRevision`、`sessionKey`、`operationId`）。两端目录根、分支、HEAD、修订、焦点、租约与证据全核验通过才单事务恢复；任一变化保持只读返回定位码。
4. **待返回关系与显式恢复**：父任务存在未消费的跨项目 `return:v1:*` 关系期间，`resume`、`update`、`pause`、`claim`、`checkpoint` 与再次 `pause-branch` 均会返回 `RETURN_REVIEW_REQUIRED` 或 `PENDING_RETURN_EXISTS` 保持锁定；严格协议建立的新关系拒绝被旧 JS `finishTask` 兼容路径改动。若子任务已取消或不再需要自动返回，运行 `task abandon-return --stdin`（需 `confirmAbandon: true`）显式放弃关系并递增父版本，之后方可正常恢复；若双方核对无误需重新绑定，运行 `task rebind-return --stdin`（默认不抢焦点，仅显式传 `confirmRebindFocus: true` 才重绑焦点）。

## 双 Shell 验证与可选本地审计

- **开发去重回归**：`node scripts/agy-regress.mjs --fast-dual --run`（`pwsh 7` 跑全量、`PS 5.1` 跑 `-HostOnly`）；正式发布仍使用 `--release`（强制双端完整回归，优先级高于 `--fast-dual`）。
- **`page-qa.mjs` 可选审计**：默认关闭不建库；在已安装副本且入口哈希与清单一致时，传 `--audit-trace`（或 `AGY_ENABLE_LOCAL_AUDIT=1`）可写入成对 `module_invoke` / `module_result` 事件。测试请显式设 `AGY_AUDIT_PURPOSE=test`，正式生产统计会自动排除测试事件。

## 常见问题

- **为什么改了仓库代码没立刻生效？**
  必须运行 `& .\install.ps1` 部署到 `~/.gemini/config/` 并新开对话。预演请用 `& .\install.ps1 -DryRun`。
- **新版本和旧命令冲突吗？**
  旧 `snapshot show`、`snapshot control-center`、`task pickup` 等保留默认语义和字段兼容；仅项目跨范围裸查和 `task purge`/`task clear` 收紧为安全默认值。详见[迁移说明](../v2/migration.md)。
