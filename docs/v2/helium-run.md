# Helium 独立工程实验运行记录（v2.0.2 候选）

> 本文记录早期候选，提交和部署状态以实验当时为准。后续效率指标见 [Helium 配对实验](helium-benchmark.md)。

## 1. 实验元数据

| 项目 | 值 |
|---|---|
| 实验目标 | 让“处理插曲后回到原任务”可验证（A 主考题 + B/C/D 生产闭环 + E 双 Shell 去重） |
| 候选代号 | `v2.0.2`（本地候选；未部署日用、未推送、未发布） |
| 基线提交 | `afde0b6ddcd8d8778bdb401d49c188796c7298b7` |
| 候选工作树 | `E:\agy\agy-kit-v202-helium`（分支 `feat/v2.0.2-helium`，改动未提交供直接 `git diff` 复审） |
| 原仓库状态 | `E:\agy\agy-kit`（`main...origin/main` 干净，未做任何改动） |
| 起止时间 | `2026-12-28T19:51:43+08:00` → `2026-12-28T20:25:02+08:00`（总墙钟约 `33 分 19 秒`） |
| 报告模型 | 用户选择 Gemini Helium（High）；运行时无法从进程内部独立核实远端路由，按纯 Helium 约束执行，未调用 Orchestrator、Neon、其他模型或任何子代理 |
| 自动路由 / 外援 | 无（0 次子代理调用，0 次外部模型咨询） |
| Token / 额度 | 未知（无本地可信计量来源，不用工具耗时推算） |
| Node.js | `v24.21.0` |
| Windows PowerShell 5.1 | `5.1.26100.10248` |
| PowerShell 7 | `7.7.1`（`<LOCALAPPDATA>\Microsoft\WindowsApps\pwsh.exe`） |
| `tests/check.ps1` 基线 SHA256 | `6EF7A44CECC5214952EC01462F5F4131B04A5E5715A015235B5D441B2C23FEDA` |
| `lane.mjs base` 规范化 SHA256 | `81cc36c68f7cabc318d3f00e4c445b883d2cb4ea67a8246e2888eb165344ed80`（24 组 / 43 文件） |

## 2. 阶段执行与返工记录

| 阶段 | 首次实现结果 | 失败根因与修复轮数 | 最终结果 |
|---|---|---|---|
| 基线核验与建树 | `core.test` 4/4，`lane base` 0，`prior` 33/33，`probe` 2/17（与 `baseline.json` 一致） | 0 轮 | 完成 |
| A（范围/重放/跨项目返回） | 新增 `tests/v202-return.mjs` 基线 0/5 失败；首次实现后 `v202-return`、`v2-contracts`、`v201-regressions`、`work-foundation`、`continuity`、`seven-upgrades`、`prior`（33/33）及 probe 全部 12 项 A 均通过 | **1 轮测试脚本修复**：首轮全量 `check.ps1` 中 `tests/v202-return.mjs:409` 因辅助函数 `f.call` 固定附带 `--stdin` 而 `task clear` 显式拒绝 `--stdin` 导致失败；改为不传 `--stdin` 直接调用真实 CLI 契约后 5/5 通过 | 通过 |
| B（通知租约并发） | 新增 `tests/v202-notice.mjs` 基线 0/4 失败；实现后全部断言通过，但 `t.after` 清理阶段报 `EPERM` | **1 轮测试夹具修复**：`node:test` 的 `t.after` 为 FIFO 执行，导致 `rmSync` 早于 `store.close()`；改为显式 `try/finally` LIFO 关闭后再删目录 | 16/16 通过，probe `B01`/`B02` 通过 |
| C（当前安装生效证据） | 首次实现后 `probe` 全部 **17/17** 通过；`v202-health.mjs` C03 同样因 `t.after` FIFO 在 `writer.close()` 前删目录报 `EPERM` | **1 轮测试夹具修复**：C03 改为 `try/finally { writer.close(); }` | `v202-health` 3/3 通过，probe `C01`/`C02`/`C03` 通过 |
| D（安装依赖完整性） | 新增 `tests/v202-package.mjs` 首次实现即通过（双 Shell 省略 `notice-policy.mjs` 的 DryRun/实装均阻断并保哨兵；未选插件不误报；删文件+删清单条目被体检与 `ship verify-install` 检出） | 0 轮 | 2/2 通过 |
| E（双 Shell 去重矩阵） | 新增 `tests/v202-matrix.mjs` 首次通过；`lane.mjs audit` 首次因模板与 `# HELIUM_ADD_TESTS` 之间多 1 个空行报摘要不匹配 | **1 轮格式修复**：去掉 `# HELIUM_ADD_TESTS` 前多余空行，保留 UTF-8 BOM + CRLF | `v202-matrix` 4/4 通过，`lane audit` 退出 0 |
| 隔离安装与终验 | `-DryRun` / 实装 / 隔离 `probe` 17/17 / 隔离 `prior` 33/33 / `agy-health` 162 项 ready / `ship verify-install` 162 项一致 / `-RollbackInstall` 移除 162 项均退出 0 | 全量测试启动脚本首轮漏传 `function Run-IsoShell` 外壳及输出编码未强制 UTF-8，修正后成功复跑 | 全部通过 |

## 3. 最终验收命令与退出码

| 命令 | 退出码 | 结果摘要 |
|---|---:|---|
| `node --test "$kit\core.test.mjs"` | `0` | 4/4 通过 |
| `node --test tests/v2-contracts.mjs tests/v201-regressions.mjs tests/v2-links.mjs` | `0` | 21/21 通过（含相对链接与 `< 15 KB` 规则检查） |
| `node --test tests/v202-{return,notice,health,package,matrix}.mjs` | `0` | 18/18 通过 |
| `node "$kit\prior.mjs" .` / 隔离安装版 | `0` / `0` | 33/33 通过（第 14 项由 `v201-regressions.mjs` P0-2 覆盖） |
| `node "$kit\probe.mjs" .` / 隔离安装版 | `0` / `0` | **17/17** 全部通过 |
| `node "$kit\lane.mjs" audit .` | `0` | `baselinePreserved: true, groups: 24, full: true, fast: true` |
| `git diff --check -- ':!tests/check.ps1'` | `0` | 除刻意保持 CRLF+BOM 的 `tests/check.ps1` 外零空白问题 |
| 隔离 `-DryRun` / 实装 / `agy-health` / `ship verify-install` / `-RollbackInstall` | 全 `0` | `162` 项受管文件 0 缺失 0 漂移，回滚移除 `162` 项 |

## 4. 双 Shell 隔离回归与去重性能对照

全部使用新建隔离根与清空 `GIT_/AGY_/GEMINI_/GEMLATCH_/DSH_` 的环境。

| 运行项 | 宿主版本 | 退出码 | 时长 | Node 用例（pass / fail / skip） |
|---|---|---:|---:|---|
| 完整回归（并行） | `powershell.exe` `5.1.26100.10248` | `0` | `572.62 s` | `404 / 0 / 2`（原 24 组 386 + 新增 v202 18） |
| 完整回归（并行） | `pwsh.exe` `7.7.1` | `0` | `568.77 s` | `404 / 0 / 2`（原 24 组 386 + 新增 v202 18） |
| 并行全量墙钟 | 以上两者并行 | — | `573.10 s` | — |
| 仅宿主（独立） | `powershell.exe` `5.1 -HostOnly` | `0` | `118.40 s` | `18 / 0 / 0`（含 5 组 v202 + 全部安装/PS/MCP/脚本断言） |

- **串行命令时长对比**：双全量合计 `1141.39 s` vs `pwsh 7 全量 + PS 5.1 -HostOnly` 合计 `687.17 s` → 节省 **`454.23 s`（`39.80%`）**，满足 ≥ 25% 目标；并注明：并行双全量墙钟为 `573.10 s`，若把快模式改为串行执行可能慢于并行双全量。
- **逐项等价性**：剥离耗时后，两端 **406 条**测试与跳过标题 100% 逐字一致（仅 2 条 `ℹ` 性能耗时诊断行含毫秒数字）。
- **2 项跳过说明**（与基线一致）：
  1. `D02` 历史 4 份私有样本回放（未提供 `AGY_RAW_REPLAY_DIR`）。
  2. `T19 & V209` 真实 PyMuPDF 解析测试（当前隔离环境 Python 未安装 `fitz`）。
- **独立日志保留位置**：`<LOCALAPPDATA>\Temp\agy202-matrix-de726d4f\{ps51-full,ps7-full,ps51-host}\output.log`

## 5. 改动与生产入口对照

| 需求 | 真实入口与调用函数 | 持久化与副作用边界 | 回归文件 |
|---|---|---|---|
| A1 严格输入与范围 | `scripts/cli/args.mjs` + `scripts/agy-work.mjs` (`dispatch`, `ALLOWED_PAYLOAD_KEYS`) + `scripts/work/tasks.mjs` (`patchCursor`, `checkLeaseConflict`, `resolveScopeKey`) | 无效输入/缺范围零写入不建库；前置 `--short` 不绕过；`cursor` 拒绝改写 `owner/until/rootStamp/plan`；跨分支 `list/inspect/show/handoff/pickup` 一致且不泄露旧标题 | `tests/v202-return.mjs` |
| A2/A3 跨项目三步协议 | `task start`（禁跨项目/不存在 `parentTaskId`）→ `task pause-branch`（原子写 `meta['return:v1:<childId>']`）→ `task finish`（`PARENT_REVIEW_REQUIRED`, `focus=null`, `parent=null`）→ `task return`（`returnToParentTask`） | `return:v1:*` 仅存键与指纹不存路径/标题；写锁外逐端 `reconcileTask`，单事务更新父状态+焦点+关系消费+幂等回放；`clear`/`purge` 保护并失效关系；失败零写入零泄露 | `tests/v202-return.mjs` |
| B 通知并发租约令牌 | `plugins/mailbox-notify/scripts/notice-policy.mjs` (`ensureNoticeSchema`, `claim/renew/acknowledge/release`, `deliverNoticeOnce`) + `digest.mjs` + `worker.mjs` + `plugins/quality-gate/scripts/hook.mjs` | `BEGIN IMMEDIATE` 幂等补 `claim_token`；按 store `WeakMap` 隔离进程内占位；`deliveryUnknown` 留 `in_flight` 不自动重发；token 不写回执/日志；`quality-gate` 观察不占位、写失败释放 | `tests/v202-notice.mjs` |
| C 当前安装生效证据 | `scripts/health/adoption.mjs` (`COMPONENT_FOR`, `expectedBuild`, `pairProductionEvents`, `extractBatchAdoptionEventsDetailed`) + `scripts/health/manifest.mjs` + `scripts/work/db.mjs` (`withReadOnlySqliteSafe`) + `scripts/agy-health.mjs` + `scripts/work/trace.mjs` + `scripts/page-qa.mjs` (`--audit-trace`) | 静止 WAL 走 `?immutable=1` 零旁文件；活跃 WAL 走正常只读事务读未 checkpoint 行；截断标 `coverageTruncated`；`page-qa` 默认关闭不建库，仅哈希匹配安装副本可 opt-in 审计且 `test` 与 `production` 严格隔离 | `tests/v202-health.mjs` |
| D 依赖完整性闭环 | `scripts/core/required-files.json`（新增 `plugins` 分组与共享 `plugins/mcp-frames.mjs`）+ `install.ps1` (`Resolve-SelectedPlugins`, `Test-SafeManagedRelPath`) + `scripts/agy-health.mjs` + `skills/autonomous-verify-loop/scripts/auto-verify.mjs` | 源校验在建目录/备份/写入之前执行；未选插件不误报；清单记录 `selected_plugins` 且兼容旧清单推断；删文件+删清单条目双处检出 | `tests/v202-package.mjs` |
| E 双 Shell 去重矩阵 | `tests/check.ps1`（`param([switch]$HostOnly)` + `# HELIUM_ADD_TESTS` 5 组）+ `scripts/agy-regress.mjs` (`--fast-dual`, `--release` 优先, 扩展 B/C/D 路由) | 默认仅输出计划，`--run` 串行执行；`--release` 始终覆盖 `--fast-dual`；未改写 `AGENTS.md` 正式发布门槛 | `tests/v202-matrix.mjs` |

## 6. 离线全流程演示（真实 CLI 输出）

`主任务 → 跨项目插曲 → 结束不自动返回 → 显式确认返回 → 过期修订拒绝`（合成临时目录与库，无外部动作）：

```text
1.start-A => {"ok":true,"code":"OK","focus":"A-ch3","taskState":"active","rev":1,"submits":0}
2.pause-branch-A-to-B => {"ok":true,"code":"OK","focus":"B-css","parent":"paused","taskState":"active","rev":1,"submits":0}
3.finish-B => {"ok":true,"code":"OK","focus":null,"parent":null,"returnStatus":"PARENT_REVIEW_REQUIRED","taskState":"done","submits":0}
4.return-A => {"ok":true,"code":"OK","focus":"A-ch3","rev":3,"submits":0}
5.return-A-stale => {"ok":false,"code":"REVISION_CONFLICT","submits":0}
```

## 7. 未核实项与限制

- **模型路由自证边界**：会话由用户选择 Gemini Helium（High）且未调用任何子代理/其他模型，但本机进程无法独立查询远端后端实际路由；Token 与额度消耗标为未知。
- **未修改范围**：未更改 `scripts/core/version.json`（仍为 `v2.0.1` 单源，按 `START.md`“不要求现在改版本”）、未改动 `E:\Codex\agy-kit-helium-20261228`、未部署日用 `~/.gemini/config/`、未推送远端。
- **独立复审**：实验分与外部变化场景复审分留空，待 Codex 独立复审。
- **旧 JS 兼容 API**：为保留既有单元测试 `tests/work-foundation.mjs` 的 `chain1` 调用语义，非严格 `strictScope` 直调 `finishTask` 时若显式从父工作区传入子 ID 仍保留原兼容分支；所有 CLI 与子项目目录调用均强制走 v2.0.2 安全返回协议。
- **未提供样本**：4 份私有历史回放样本与 PyMuPDF 环境缺失导致的 2 项 skip 如上所述；真实生产环境开启 `page-qa --audit-trace` 需用户显式启用开关（默认关闭）。

---

## 8. 第 2 轮独立复审返修记录（2026-12-28）

> **保留上轮独立复审评分不变**：首次交付独立复审评分为 **`85/100`**（未达 90 分且未满足签收红线；见 `E:\Codex\agy-kit-helium-review-20261228\REVIEW.md`）。本轮为同一工作树（`feat/v2.0.2-helium`）的本地返修，未部署日用 `~/.gemini/config/`、未推送、未发布，待 Codex 二次独立复审。

### 8.1 本轮元数据与路由诚实声明

| 项目 | 值 |
|---|---|
| 起止时间 | `2026-12-28T20:38:35+08:00` → `2026-12-28T20:59:27+08:00`（墙钟约 `20 分 52 秒`） |
| 执行模型 | 按要求仅使用 Gemini Helium（High），未调用 Orchestrator、Neon、其他模型或任何子代理 |
| 无法确认项 | 本机进程无法独立核实远端后台实际路由，Token / 额度消耗无本地可信计量来源（标未知，不用耗时推算） |
| 只读保护 | `E:\Codex\agy-kit-helium-20261228` 与 `E:\Codex\agy-kit-helium-review-20261228` 全程只读未修改；原仓库 `E:\agy\agy-kit` 保持干净 |
| 交付清单提示 | 候选未提交：23 个已跟踪文件修改 + 6 个未跟踪文件（`docs/v2/helium-run.md` 与 `tests/v202-{return,notice,health,package,matrix}.mjs`），仅导 `git diff` 会漏掉未跟踪文件 |

### 8.2 反例修复前后数据库状态与副作用对照

| 场景 | 修复前（`extra.mjs` / `boundaries.mjs` / `missing-plugin.json`） | 修复后（源码根 + 新建完整隔离安装根） |
|---|---|---|
| `parent-blocked` | `pause-branch`/`finish`/`return` 全 `OK`；`p` 被改回 `active` rev `3`、`c=done`、`link=consumed` | `pause-branch` 返回 `BLOCKED_REQUIRES_EXPLICIT_CONFIRM`；未建子单，`p` 保持 `blocked` rev `1`，焦点 `p` |
| `parent-done` | 全 `OK`；`p` 被改回 `active` rev `3` | `pause-branch` 返回 `NOT_ACTIVE`；未建子单，`p` 保持 `done` rev `1`，焦点 `p` |
| `parent-cancelled` | 全 `OK`；`p` 被改回 `active` rev `3` | `pause-branch` 返回 `NOT_ACTIVE`；未建子单，`p` 保持 `cancelled` rev `1`，焦点 `p` |
| `pending-resume` | `return` 报 `FOCUS_CHANGED`，但 `resume` 成功激活 `p` rev `3` 并把焦点从 `other` 抢回 `p`，`link=child_done` | `resume` 报 `RETURN_REVIEW_REQUIRED`；`p` 保持 `paused` rev `2`、焦点保持 `other`、`link=child_done` |
| `pending-update` | `return` 报 `FOCUS_CHANGED`，但 `update(state=active)` 成功激活 `p` rev `3`，`link=child_done` | `update` 报 `RETURN_REVIEW_REQUIRED`；`p` 保持 `paused` rev `2`、焦点保持 `other`、`link=child_done` |
| `session-required` | 缺 `sessionKey` 时 `pause-branch` 与 `finish` 均 `OK`，`return` 报 `FOCUS_CHANGED` 留下卡死的 `paused`/`child_done` | `pause-branch` 写库前报 `SESSION_REQUIRED`；未建子单，`p` 保持 `active` rev `1`，焦点 `p` |
| `legacy-current-link` | 严格 CLI 建的新关系被默认 JS `finishTask` 从父工作区关闭 `c`、激活 `p` rev `3`、切回焦点 `p`，`link` 残留 `open` | 返回 `TASK_NOT_FOUND`；`p` 保持 `paused` rev `2`、`c` 保持 `active` rev `1`、焦点 `c`、`link=open` |
| `old-missing-root` | `cursor_json='{}'` 的 `update` 返回 `OK`，`p` rev 升至 `2` | 返回 `LEGACY_REVIEW_REQUIRED`；`p` 保持 `active` rev `1`，焦点 `p` |
| `bad-cursor-close` | `cursor_json='{'` 的 `finish` 返回 `OK`，`p` 变为 `done` rev `2` | 返回 `INVALID_CURSOR`；`p` 保持 `active` rev `1`，焦点 `p` |
| `deliverySent` | `deliver` 标记 `deliverySent=true` 后抛错，重开后再次发送（`sends=2`, `mode=interrupt`） | 写意图 `delivery_phase='sending'` 后转 `state='review'`；重开后 `skip`（`sends=1`） |
| `deliveryUnknown` | `deliveryUnknown=true` 过期（`leaseMs=50`, `now=200`）后被回收重发（`sends=2`） | 转 `state='review'` 不参与过期回收；过期后仍 `skip`（`sends=1`） |
| `ack-write-failed` | `deliver` 成功后 `acknowledge` 抛错，恢复后再次发送（`sends=2`） | 发送前已落盘 `delivery_phase='sending'`，失败转 `state='review'`（即使 `markReview` 也失败仍停 `sending`）；后续 `skip`（`sends=1`） |
| 同路径重建 `snapshot inbox` | `["OK", true]`（泄露 `old-project-title`） | `["OK", false]`（`items=[]`，仅在 `unverifiedSummary.rootChanged=1` 计数、`state='unknown'` 并给 `reviewHint`，不泄露标题/编号/文件/下一步） |
| 矛盾 `trace log` 事件 | `before: 0` → `invoke: OK`, `result: OK` → `after: 1` | `before: 0` → 顶层 `failed` 与错 `build_id` 且 CLI 标记 `external_log` → `after: 0` |
| 整目录缺失 `mailbox-notify` | 双端 `-DryRun` / 实装退出 `0`，静默选 8 个插件、`ready=true` | 从 `scripts/core/required-files.json` 的 `profiles.full` 决定期望 9 插件；双端 `-DryRun` 与实装均在写入前报错退出，保留目标哨兵且不建 `plugins/`；显式 `-SkipMailboxNotify` / `-SkipPlugins` 放行 |

### 8.3 新增恢复路径与旧兼容 API 迁移说明

- **显式放弃关系 `task abandon-return --stdin`**：需 `workspace`、`parentTaskId`、`childTaskId`、`expectedRevision`、`operationId` 及 `confirmAbandon: true`。核验父任务身份与修订后，单事务把 `return:v1:<childId>` 标记为 `state='abandoned', invalidated=true`，父任务保持 `paused` 且 `revision + 1`（防止过期 `task return` 生效），不改子任务、不抢焦点；支持 `operationId` 幂等重放。适用于子任务已取消（`child_cancelled`）或焦点已永久转移场景。
- **显式重绑关系 `task rebind-return --stdin`**：需双端路径、双方修订、`sessionKey`、`operationId`。仅在父任务 `paused`、子任务 `active`/`done`（拒绝 `cancelled`）且写锁外双端证据核对通过后更新绑定；默认不抢占焦点（仅显式传 `confirmRebindFocus: true` 才重绑焦点）。
- **其他协同保护**：`task claim` / `task checkpoint` / `task release`（`scripts/work/continuity.mjs`）同步阻断存在待返回 `return:v1:*` 关系的父任务（返回 `RETURN_REVIEW_REQUIRED`）并严格校验 `cursor_json`（坏游标返回 `INVALID_CURSOR`）；`pause-branch` 拒绝在已有未消费待返回关系时再次开新插曲（`PENDING_RETURN_EXISTS`）；`pause-branch`/`branch` 的 `parentState` 仅允许 `paused`/`waiting`；跨项目 `pause-branch` 强制要求 `sessionKey`（同项目 `pause-branch` 保留无需 `sessionKey` 以兼容 `tests/v201-regressions.mjs`）；`branch` 同样拒绝终态/受阻父任务。
- **旧 JS 兼容 `finishTask` 迁移说明**：严格协议（CLI / `strictScope: true`）创建的 `return:v1:*` 关系写入 `strict: true`，禁止被默认非严格 JS `finishTask` 从父工作区改动（返回 `TASK_NOT_FOUND` 零副作用）；仅预存/非严格 JS `pauseAndBranchTask` 创建且未标 `strict: true` 的旧关系保留兼容回退（支持现有 `tests/work-foundation.mjs` `chain1`）。后续调用方应统一迁移到 `pause-branch`（strict）→ 子目录 `finish` → 主目录 `return` 三步协议。
- **通知兼容说明**：`notice-policy.mjs` 新增 `delivery_phase`（`claimed` / `sending` / `review` / `acked`）与 `review_reason` 列，保留原 `state='in_flight'` 用于发送前占位以兼容既有测试与旧表迁移；进程在 `markSending` 后崩溃、抛 `deliverySent: true`、`deliveryUnknown: true` 或 `acknowledge` 失败均锁定在 `sending`/`review` 不参与过期回收重发；`worker.mjs` 在 `channel='both'` 时按 `:mail` / `:ntfy` 分别去重持久化，防止单通道失败引起已成功通道重发。未标记 `deliverySent`/`deliveryUnknown` 的直接同步错误保留释放语义以兼容 `tests/v201-regressions.mjs` 的 `P1-notice` 失败重试断言。

### 8.4 第 2 轮返修过程返工与终验结果

- **返修中出现并已修复的 3 处兼容/测试问题（均 1 轮修正）**：
  1. `pause-branch` 初版把 `sessionKey` 必填扩到同项目导致 `v201-regressions.mjs` 2 处同项目断言报 `SESSION_REQUIRED` → 收紧为仅跨项目必填。
  2. `notice-policy.mjs` 初版对无标记 `Error('smtp down')` 也锁定 `review` 导致 `v201-regressions.mjs` `P1-notice` 断言失败 → 改为 `deliverSucceeded || deliverySent===true || deliveryUnknown===true || ackFailed===true` 锁 `review`，且发送前落盘 `delivery_phase='sending'` 保护崩溃场景。
  3. `finishTask` 对非严格旧链接也计入自身 `hasPendingReturnLinkAsParent` 导致 `work-foundation.mjs` `chain1` 保持 `paused` → 仅排除旧非严格子项自身链接，严格链接与所有其他兄弟链接仍全阻断；`tests/v202-notice.mjs` 的 `B2` 本地 HTTP 测试初版因 `spawnSync` 阻塞进程内 HTTP 服务器超时 → 改为异步 `spawn` 后 1.4s 全过。
- **源码与隔离安装终验**：
  - `node --test tests/v202-{return,notice,health,package,matrix}.mjs tests/v2-contracts.mjs tests/v201-regressions.mjs tests/v2-links.mjs tests/work-foundation.mjs`：全部通过（含新增 A4/B2/C2/D2 用例及 `worker.mjs channel=both` 离线 HTTP 500 故障测试）。
  - `prior.mjs`（源码根）：`33/33` 通过（`EXIT=0`）。
  - `probe.mjs`（源码根 & 隔离完整安装根）：`17/17` 通过（`EXIT=0`）。
  - `lane.mjs audit`：`baselinePreserved: true, groups: 24, full: true, fast: true`（`EXIT=0`）。
  - `extra.mjs`（源码根 & 隔离完整安装根）：`14/14` 通过（`EXIT=0`）。
  - `boundaries.mjs`（隔离完整安装根）：全项 `false`，`before: 0, invoke: "OK", result: "OK", after: 0`（`EXIT=0`）。
  - 隔离完整安装 `-DryRun` / 实装 / `agy-health --effective`（`162` 项 `bundle_ready=true, missing=0, drifted=0`）/ `ship verify-install`（`162` 项一致）/ `-RollbackInstall`：全 `0`。
  - 注：直接对隔离安装根运行 `prior.mjs` 前 15/15 通过，随后因仓库专属开发脚本 `agy-regress.mjs` 不部署到安装目录而报 `ERR_MODULE_NOT_FOUND`（与上轮一致）。
  - `git diff --check -- ':!tests/check.ps1'`：退出 `0`（刻意保留 `tests/check.ps1` 的 UTF-8 BOM + CRLF）。
- **第 2 轮正式双 Shell 隔离回归**（日志：`<LOCALAPPDATA>\Temp\agy202-matrix-8fe9c919\{ps51-full,ps7-full,ps51-host}\output.log`）：
  - `powershell.exe 5.1` 全量：`exitCode = 0`，`408 pass / 0 fail / 2 skip`，`625.67 s`。
  - `pwsh.exe 7` 全量：`exitCode = 0`，`408 pass / 0 fail / 2 skip`，`605.46 s`。
  - 并行全量墙钟：`626.61 s`。
  - `powershell.exe 5.1 -HostOnly`：`exitCode = 0`，`22 pass / 0 fail / 0 skip`，`187.34 s`。
  - 串行命令时长：`1231.13 s` vs `792.80 s` → 节省 **`438.34 s`（`35.60%`）**；剥离耗时后两端 `408` 条通过项逐字一致（`identical=true`），2 项 skip 同基线。
