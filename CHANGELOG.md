# 更新日志

## v2.0.2 (2026-12-29)

- **收尾状态保护与返回关系防重开（`scripts/work/tasks.mjs`）**：
  - `finishTask` 在写锁 `BEGIN IMMEDIATE` 内先复核完全相同请求的 `operationId` 幂等重放，再检查终态与未决插曲约束。
  - 禁止新 `operationId` 重复 `finish` 改变已完成（`done`）或已取消（`cancelled`）任务的终态，统一拒绝返回 `NOT_ACTIVE` 且零写库；SQL `UPDATE` 增加 `AND state NOT IN ('done', 'cancelled')` 兜底。
  - 禁止在父任务存在跨项目待返回关系或同项目未完成子任务时直接 `finish` 父任务（返回 `RETURN_REVIEW_REQUIRED`）。
  - 跨项目返回关系仅允许从 `open` 状态迁移为 `child_done` / `child_cancelled`，禁止重新打开已 `consumed` / `abandoned` 或已失效的返回关系（返回 `REVIEW_REQUIRED`）。
- **租约持有者暂停与插曲恢复（`scripts/work/tasks.mjs`）**：
  - `pauseAndBranchTask` 在通过 `checkLeaseConflict` 校验且调用方确实为当前活动租约持有者时，于同一事务内安全清除父任务游标上的 `owner` 与 `until`（保留 `rootStamp` 等字段，返回 `releasedLease: true`），避免暂停后因 `RETURN_REVIEW_REQUIRED` / `OTHER_WRITER` 无法返回。
  - 其他窗口或未提供 `owner` 调用 `pause-branch` 时仍返回 `OTHER_WRITER`，不影响他人租约。
- **通知投递失败状态保护（`plugins/mailbox-notify/scripts/worker.mjs`）**：
  - 将 `ntfy` 投递结果判定与 `smartDigest` 解耦：无论 `smartDigest` 为 `true` 还是 `false`，非 2xx（如 HTTP 500）或网络异常均记录日志并抛出 `deliveryUnknown = true` 错误，使 `notice_dedup` 锁定为 `review` 而不是误标为 `acked`，且后续同事件重试不再盲目重发。
- **生产链路回归与验收（`tests/v202-*.mjs`、`scripts/work/`、`plugins/mailbox-notify/`、`plugins/quality-gate/`、`scripts/health/`）**：
  - 合入 `feat/v2.0.2-helium` 全部核心加固（严格范围、跨项目显式 `return` / `abandon-return` / `rebind-return`、通知跨进程租约令牌与发送前意图持久化、生效证据配对、包完整性核验）。
  - 在 `tests/v202-return.mjs` 与 `tests/v202-notice.mjs` 新增 `A5` 与 `B3` 回归用例，覆盖收尾终态保护、幂等重放、父有未决插曲禁结束、本人租约安全释放与 `smartDigest=false` 下 HTTP 500 锁定 `review`。

## v2.0.1 (2026-12-28)

- **统一任务身份、范围隔离、租约与并发保护（`scripts/work/scope.mjs`、`tasks.mjs`、`continuity.mjs`）**：
  - 所有 CLI 任务读写与恢复入口（`start`/`branch`/`pause-branch`/`update`/`pause`/`finish`/`resume`/`preview`/`reconcile`/`list`/`inspect`/`handoff`/`export`）强制核验 `--workspace`、`workspace_key`、`is_git`、`git_branch`、`rootStamp`、`git_head` 与 `revision`，拦截跨项目误写、跨分支误恢复、HEAD 前进后静默修改与矛盾 `workspaceKey`。
  - 租约冲突检查统一覆盖 `update`/`resume`/`finish`/`branch`/`pause-branch`（含父任务状态回写）；`branchTask` 全程纳入 `BEGIN IMMEDIATE` 事务；`updateTask` 与 `pauseAndBranchTask` 更新游标时自动继承原 `rootStamp`，避免降级为缺根戳旧记录。
  - 修复 `start`/`branch`/`pause-branch`/`finish` 幂等 `operationId` 漏传或不一致 `opScopeKey` 导致的重试误报 `OPERATION_CONFLICT`。
  - `scope.mjs` 新增真实日历日期校验 `isValidCalendarDate`（拒绝如 `2026-02-31`），并为普通 `.git` 目录增加安全 `.git/HEAD` 松散引用快路径（对 worktree、bare、符号链接、`.git` 内部目录、reftable 与 `GIT_*` 环境变量自动回退 `git rev-parse`）。
  - `continuity.mjs` 统一复用 `resolveTrustedScope`、`assessResumeIdentity`、`isValidCalendarDate` 与 `observationCache`，修复 `NEEDS_SELECTION` 固定截断前 5 项，补齐 `offset`/`limit`/`more`/`nextOffset` 分页。
  - 保持旧 JS API 兼容性：未传 `opts.strictScope` 的内部调用方若目录不存在仅在无矛盾 `workspaceKey` 时跳过磁盘验证，且允许合法的跨项目子任务回传父任务（仍强校验子任务租约与修订号）。
- **数据安全、原子清空、一致备份与失效重放保护（`scripts/work/tasks.mjs`、`maintenance.mjs`、`continuity.mjs`、`tests/v2-upgrade-rollback.ps1`）**：
  - `task clear` 严格模式强制要求显式 `--db <路径> --confirm-clear-all --backup-confirmed`；清空前先执行 `VACUUM INTO` 一致性备份与 `PRAGMA integrity_check`，失败立即中止不删数据；全部删除与 `meta` `checkpoint:%` 失效标记收拢在单一 `BEGIN IMMEDIATE ... COMMIT` 事务内，异常自动全额回滚。
  - `purgeApply` 在同一事务内同步写入失效标记；`continuity.mjs` 重放校验 `invalidated` 及任务存在性，拦截清理/清空后的幽灵重放并返回 `OPERATION_INVALIDATED`。
  - 停用无范围旧 JS `purge` 直删分支（未显式传入 `legacyAllowCrossProject` 一律返回 `SCOPE_REQUIRED`）。
  - 加固 `tests/v2-upgrade-rollback.ps1`：`-WorkRoot` 仅作父目录，拒绝符号链接/重解析点，仅创建并清理带 `.agy-test-owner` 归属令牌的随机子目录，回退后逐字节核对全部原受管文件 SHA-256。
- **安装完整性、唯一版本源与生效证据真实接入（`scripts/core/required-files.json`、`scripts/core/digest.mjs`、`install.ps1`、`scripts/health/`、`scripts/agy-health.mjs`）**：
  - 新增 `scripts/core/required-files.json` 作为预演、安装与体检共用的必装文件清单（`core` 41 项、`gemlatch` 11 项）；移除 `readKitVersion()` 与 `Get-KitVersionMeta` 的静默版本回退，缺件或损坏直接失败中止。
  - `install.ps1` 在 DryRun 与复制前校验源码必装文件，回退元数据 `rollback-meta.json` 落盘后再执行安装副本 `--help` 冒烟，最后才写入安装清单。
  - `adoption.mjs` 忽略自报 `paired: true` 并严格执行 `[updatedAt, now]` 同窗配对；新增只读 `extractBatchAdoptionEvents` 从 `trace_events` 提取同批次生产配对事件。
  - `manifest.mjs` 整合 `summarizeBatchAdoption` 与 `getExpectedRelease()`，缺件严格标记 `status: 'missing_files'` 与 `evidenceComplete: false`，无配对事件时标记 `installed_unobserved`。
  - 抽出 `scripts/health/format.mjs`（`summarizeHealthAudit` / `formatPrettyReport`），降低 `agy-health.mjs` 体积并保持原有导出兼容；严格校验 `--days` 与 `--log-mb`。
- **静默通知跨源去重与生产链路收口（`plugins/mailbox-notify/`、`plugins/quality-gate/`、`gemlatch-web/desktop-relay.mjs`、`scripts/work/snapshot.mjs`、`scripts/agy-map.mjs`、`scripts/agy-regress.mjs`）**：
  - `notice-policy.mjs` 新增进程内同步 `inFlightKeys` 原子占位与持久化 `createSqliteNoticeStore`（跨进程原子 `claim` / 过期租约 / `acknowledge` / `release`），并正式接入 `digest.mjs`、`worker.mjs` 与 `quality-gate/scripts/hook.mjs`（可选跨源去重，无同装时平滑降级，不再污染 `nudgedRunIds` 计数）。
  - `gemlatch-web/desktop-relay.mjs` 的 `peekDesktopRelayJob` 正式接入 `./relay/meta.mjs`（`resolveJobMetaPath`、`readRelayJsonSafe`、`buildReadOnlyUnitSummary`）。
  - `scripts/work/snapshot.mjs` 批量加载 `task_evidence` 与 `task_job_refs` 消除 N+1 查询，并在 `--short --verify` 模式下保留 `verification` 摘要与缓存统计；`scripts/work/evidence.mjs` 暴露观测统计 `.stats`。
  - `scripts/cli/args.mjs` 与 `scripts/agy-work.mjs` 补齐严格参数校验（仅 `short`/`stdin` 允许无值紧跟位置参数，其余布尔开关拒绝非法值如 `--activate maybe`），拒绝位置参数与 `--stdin` 冲突。
  - `scripts/agy-map.mjs --brief` 复用 `probeGitContext` 区分 `non_git_confirmed`/`no_commits`/`git_unavailable`/`permission_denied`。
  - `scripts/agy-regress.mjs` 合并去重为单条 `node --test ...` 命令，补齐 `health-and-evidence → v2-contracts` 与 `work-and-index → evolution-and-control-center` 漏选路由。
  - 消除 `skills/agy-workflow/SKILL.md` 查进度（`snapshot inbox --short`）与明确续作（`task pickup --short`）触发冲突；新增 `tests/v201-regressions.mjs` 与 `docs/v2/acceptance-v2.0.1.md`。

## v2.0.0 (2026-12-28)

- **统一版本源与安装清单 v3（`scripts/core/version.json`、`install.ps1`）**：
  - 将分散的版本字面量收拢到 `scripts/core/version.json`（`v2.0.0` / `manifestSchemaVersion: 3`），预演、安装、体检与回退共用同一来源。
  - 安装清单新增每次真实安装刷新的 `install_id` 与组件级确定性 `build_ids`；`scripts/{core,cli,health}` 与 `gemlatch-web/{cli,relay}` 全部纳入受管源映射、DryRun、requiredChecks 与回退。
- **工作区身份隔离、乐观并发与保守清理（`scripts/work/scope.mjs`、`index-query.mjs`、`maintenance.mjs`、`tasks.mjs`、`continuity.mjs`）**：
  - 区分 Git 已确认仓库、非 Git 已确认目录、无首个提交、Git 不可用与权限异常；探测失败严禁静默按非 Git 激活；detached HEAD 核对完整 commit hash。
  - CLI `task list` / `inspect` / `handoff` / `export` 强制要求 `--workspace`（缺失返回 `SCOPE_REQUIRED`）；按编号 SQL 与幂等 `operationId` 绑定范围，消除跨项目信息泄露。
  - `task export` 取消静默截断到 50 项，支持分页与 `complete` 标记；`task update` / `resume` 检查 15 分钟有效租约并使用 `WHERE workspace_key=? AND task_id=? AND revision=?` 断言变更行数。
  - `task purge` 默认仅预演（保守跳过关联作业/焦点/父子/review/租约/缺 `rootStamp` 旧任务，附分类跳过数，不清理 `trace_events`）；执行需显式授权、10 分钟有效期、`VACUUM INTO` 一致性备份与 `integrity_check` 校验，事务内重算计划防并发篡改。`task clear` 裸调用已拒绝。
- **一次查全待办、序号选单、深度核实与 `agy-map --brief`（`scripts/agy-work.mjs`、`scripts/cli/args.mjs`、`scripts/agy-map.mjs`）**：
  - 新增 `snapshot inbox --short`：固定两条只读 SQL 聚合查询，先按任务聚合作业再排序分页，修复 500/5000 项下最早待取回项漏报问题；支持 UTF-8 预算裁剪与 `viewId` 重算。
  - 新增 `snapshot select --stdin`：依据同页 `viewId`/`offset`/`limit` 与页内序号重验，只读返回续作卡；视图变更返回 `VIEW_CHANGED` 与新页。
  - 新增 `snapshot show <id> --verify` 与 `task pickup --date YYYY-MM-DD`；`continuity.mjs` 与 `snapshot.mjs` 支持请求内文件观测缓存。
  - 新增 `agy-map.mjs --brief [--query <符号>]`，一次汇总项目、暂存/未暂存/未跟踪、符号命中与建议验证（仅在 `agy-kit` 内提示 `agy-regress.mjs`）。
- **部署证据分离、跨源静默去重与外单拆分（`scripts/health/`、`plugins/mailbox-notify/scripts/notice-policy.mjs`、`gemlatch-web/cli/receipt.mjs`、`gemlatch-web/relay/meta.mjs`）**：
  - `agy-health.mjs --effective` 新增 `currentInstall` 与 `historical`，按 `moduleId`/`installId`/`buildId`/`callId` 严格配对 `invoke` 与 `result` 判定 `succeeded`。
  - `mailbox-notify` 新增跨源故障去重键与 `deliverNoticeOnce`，仅成功送达后确认；`digest.mjs` 保持发送异常进入 `review` 防重复发信，并归一化 `counts()` 为普通对象。
  - 从 `gemlatch-cli.mjs` 抽出 `cli/receipt.mjs`（脱敏、分类与短回执预算裁剪），从 `desktop-relay.mjs` 同目录建 `relay/meta.mjs`（只读元数据），保持单目录自包含与原有导出兼容。
- **依赖路由选测与文档导航（`scripts/agy-regress.mjs`、`skills/agy-workflow/SKILL.md`、`rules/GEMINI.example.md`、`docs/`）**：
  - 扩展 `agy-regress.mjs` 覆盖任务、体检、门禁、网页回执、文档链接与运行时技能契约；重命名按旧新双路径匹配，共享底座/未知项/`--release` 强制双 Shell 全量。
  - 新增 [新版使用指南](docs/guides/quickstart-v2.md)、[迁移与回退](docs/v2/migration.md)、[架构与错误码](docs/architecture/overview.md) 与 [验收账本](docs/v2/acceptance.md)。

## v1.9.6 (2026-12-28)

- **安装、升级、体检与验收对齐（`install.ps1`、`scripts/agy-health.mjs`、`skills/autonomous-verify-loop/scripts/auto-verify.mjs`）**：
  - 统一安装清单变量并新增 `gemlatch_managed` 标记，修复预演重复计数、`DryRun` 与回滚组合写盘、跳过网页模块误报缺件、以及升级清理误删本地手改旧模块等问题。
  - `agy-health.mjs` 识别缺件与损坏清单（`invalid_manifest`），新增 `--short` 与 `--help`（与 `--pretty` 互斥）；`auto-verify.mjs ship verify-install` 改为默认对照安装器托管清单，移走受管入口时准确失败。
  - 安装清单发布版本同步更新为 `v1.9.6`（此前滞留在 `v1.9.4`）。
- **公共抽取、回归路由与维护导航**：
  - 新增 `scripts/work/git-context.mjs`，将 Git 根目录、公共目录、`HEAD` 和分支探测合并为单次 `git rev-parse --path-format=absolute` 调用，供 `tasks.mjs` 与 `agy-resume.mjs` 复用。
  - 重组 `scripts/agy-regress.mjs` 路由组结构（去除数字下标映射），补齐 `agy-read.mjs`、`control-center.mjs` 独立回归组及 `--help`。
  - 新增 `docs/maintenance.md` 排障与升级回退指南；更新 `README.md`、`AGENTS.md`（修正插件数 `core=1 / full=9` 并补录 `plugins/quality-gate`）与 `WORK-FOUNDATION.md`。
- **日常 CLI、控制中心、快照与证据判定加固**：
  - `scripts/agy-work.mjs` 优先处理 `--help`，支持 `--flag=value` 与 `--short` 任意位置，严格校验非空字符串、布尔参数与 `--stdin` JSON 对象，拒绝带筛选条件的 `task clear`，按需动态加载任务/偏好/追踪模块。
  - `scripts/work/control-center.mjs` 将“已取消”独立为 `cancelled` 分组，补齐更新时间与读取失败提示，先全量分组再按 `--short` 裁剪；`scripts/work/snapshot.mjs` 新增 `--short` 并在无外部路径时跳过外部查询。
  - `scripts/work/verify.mjs` 改用只读事务读取轨迹证据，区分 `UNCONFIRMED_SUBMIT` 与缺少调用记录，无安装比对证据时不再误判已安装。
  - `gemlatch-web/gemlatch-cli.mjs` 补 `--help`，修复 `formatShortReceipt` 在兜底截断或异常下丢失 `never_redispatch`、`next_action`、`can_recover` 等关键恢复保护标志的问题。
- **读大文件、回执门禁、Hook 与 MCP 分帧加固**：
  - `scripts/agy-read.mjs`、`scripts/agy-map.mjs`、`scripts/agy-brief.mjs` 修复零上下文、截断续读、连续命中漏行、缓存复用、暂存/工作区差异分列与非 Git 基线完整摘要问题（非 Git 差异基线初次使用会重建）。
  - `plugins/quality-gate/scripts/hook.mjs` 与 `skills/autonomous-verify-loop/scripts/receipts.mjs` 细化目标缺失/不可读与依赖变更提示、合并去重写入（`markRunsNudged`），并在 `_registry.json` 损坏时改用旁文件去重避免覆盖原登记表；`mailbox-notify` 与 `open-artifacts` Hook 兼容空输入与 BOM。
  - `plugins/mcp-frames.mjs` 与独立 `gemlatch-web/mcp-server.mjs` 改为按块消费分帧解析；`plugins/cover-pipeline/scripts/mcp-server.mjs` 缺可选组件时返回简短中文定位建议，不再输出调用栈。
- **规则模板与测试补齐**：
  - `rules/GEMINI.example.md`、两个公共技能与 `USAGE-v1.8.md` 改用带引号 `"$HOME/..."` 路径以兼容 Windows PowerShell 5.1。
  - 新增 `tests/daily-cli.mjs`、`tests/install-maintenance.ps1`、`tests/installed-mcp.mjs` 并补齐多项现有回归。

## v1.9.5 (2026-12-28)

- **自主验证闭环技能 `skills/autonomous-verify-loop/`（v2.1.0）**：
  - 沉淀五层约束协议、7 大高频场景 `Feature Map`、绿/黄/红三区人工决策边界与轻量 `Eval Playbook`。
  - 新增结构化验证回执模块 `scripts/receipts.mjs`（按 `checker | canonicalTarget | policyDigest` 隔离键存储，采用 64 KiB 分块流式全量 SHA-256、外部依赖哈希、`startedAtMs` 防并发覆盖与 `nudgedRunIds` 防跨任务串扰）。
  - 新增 fail-closed 机械校验 CLI `scripts/auto-verify.mjs`（统一退出码 `0=passed / 1=failed / 2=env_error`）：覆盖 `study`（PyMuPDF 真实页树解析、`--manifest` 清单反向核对、同路径基线拦截、禁用正文内联豁免仅认外部策略、硬门禁与软线索分离）、`ship <preflight|verify-install|verify-remote>` 三阶段发布验收、`audio`（`ffmpeg -xerror` 完整解码 + `sleep/lecture` 分档 + 真实 SRT/VTT 字幕解析）、`pc-migrate`（只读快捷方式目标/工作目录/参数盘符 + UNC/无权限 `unknown_access` + `--since` / 快照 diff）、`hygiene`（委托 `agy-health.mjs`，中性汇报 0 轮子会话）及 `register` / `clear-task`。
- **回合收口门禁插件 `plugins/quality-gate/`（v2.1.0）**：
  - 仅挂 `Stop` 钩子（零热路径耗时，中位延迟 ~76 ms），完全基于结构化回执工作，零转录字符串正则、零 Git 推送越权；每条失败/漂移 `runId` 全会话最多提醒 1 次，遇 `USER_CANCELED`、`continuationActive=true`、`exit 2` 环境异常及 `token-guard >= 210K` 自动礼让；支持 `AGY_QUALITY_GATE_MODE=observe` 与 `AGY_QUALITY_GATE_DISABLE=1`。
- **安装器与回归测试**：`install.ps1`（`core`/`full`）同步安装与校验 `autonomous-verify-loop`、`full` 纳入第 9 个插件 `quality-gate`；新增 `tests/autonomous-verify.mjs` 与 `tests/quality-gate.mjs`（20 项对抗与 E2E 测试）并接入 `tests/check.ps1` 与 `scripts/agy-regress.mjs`。

## v1.7.0

- 持续接力支持按新单恢复。显式启用 AGY_RELAY_RESTART=idle 后，确认任务意外退出且用户空闲时尝试一次恢复。手动 STOP 优先，原单保留供复核。见 [启用与验收](NATIVE-RELAY-v1.7.md)。

- 新建原生接力默认不限制单数，持续模式移除本地十分钟和空闲两分钟截止。支持文件活动、停止及退出检测。旧队列保留原单数设置。

- [原生接力](NATIVE-RELAY-v1.7.md) 在同一 Gemini App 任务中读写后续本地文件，新增按轮启动保护、文件队列和回执验收。

- 新增后台文本直发和 auto 路由。常规网页单路与 Swarm 校验专用无头 Chrome 进程，拒绝接管可见浏览器。修正网页模型与 High 标签相连时的误判。详见 [共存验收](COEXIST-v1.7.md)。

- 增加可选 Win32 隔离桌面、单实例冲突保护及 UIA 归属检查。自动分配 Helium 和 Neon，短任务减少切换。网页单路核验 High，桌面任务只核验模型。

- 保留网页默认行为。CLI / MCP 增加桌面文件交接、禁止上云开关和前台策略。桌面默认不触碰窗口，单独的 wait 命令通过文件通知等待结果。
- 增加回执身份、文件稳定性、Office 包结构检查。自动操作窗口仍为实验功能。见 [验收记录](ACCEPTANCE-v1.7.0.md)。

## v1.6.0-dev（演进中）

- **对话固定中文命名与并发防丢锁库（`scripts/conversation-title-core.mjs`、`scripts/set-conv-title.mjs`）**：
  - 采用独立 SQLite WAL 锁库（`conversation-titles.db`，含 `revision` 版本号与一次性无损迁移旧 `.conv-titles.json`）+ 同会话跨进程 `wx` 互斥锁，彻底解决多会话并发丢记录与旧恢复覆盖新改名问题。
  - 取消 300 条静默裁剪，强化 UUID / 标题 / 回环地址校验、超时后自动 `GetConversation` 核对及 `--status` / `--unlock` / `--restore` / `--if-empty` / `--auto` 子模式。
- **`open-artifacts` v1.4.0**：
  - 集成对话标题管理：后端新增 `app_get_title_state` 与 `app_manage_title`（改名 / 锁定 / 恢复 / 解锁 / 采纳远端，写操作强制校验完整 `conversationId` 与 `expectedRevision`）。
  - 改用 `PRAGMA data_version` + 连接代次 `dbGeneration` + 项目配置签名缓存，放宽 SQL 过滤保留空标题真实长对话并支持超出最近 40 条会话定位。
  - 前端面板新增折叠式标题编辑器、`missing` 一键恢复条、`conflict` 对照处理、请求序号防乱序切换与焦点/可见性节流自动刷新。
  - 新增 `tests/conv-titles.mjs` 并发与端到端回归测试并接入 `tests/check.ps1`。

## v1.5.0 (2026-12-18)

- 截图审批强制绑定扫描批次，拒绝删页错批、页数不符和疑似空白页。重置后旧批次失效，重新扫描后才能审批。
- 五个 MCP 共用字节分帧。单独安装也要保留共享文件 `plugins/mcp-frames.mjs`。
- 记忆同名保存保留两份，关键词搜索复用内存文本并监听目录变更。
- 通知取消普通工具的全局后置钩子，轮末按日志统计工具请求，新增 -SkipMailboxNotify。
- 桌面助手串行复用，空闲回收，超时后不重放操作。网页任务增加派单预算检查、退避探测和有限提取宽限。
- 本版插件版本为 desktop-control、personal-memory、mailbox-notify 1.1.0，cover-pipeline 和 tandem-codex 1.0.1，open-artifacts 1.3.1。其余插件版本不变。
- 安装器保留本地笔记、配置及已有的 mcp_config.json。详见 [接手指南](AGENTS.md) 与 [验收记录](ACCEPTANCE.md)。

## v1.4.0 (2026-12-17)

### 新增
- **离线省额与速度审计套件（`scripts/bench/`）**：
  - `agy-audit.cjs`：只读统计本机 `transcript_full.jsonl` 的上下文分布、大上下文零缓存冷重算与工具输出长度（支持 `[from] [until]` 与 `--since` 参数，默认最近 7 天）。
  - `agy-speed.cjs`：关联 SQLite `steps.metadata` 核算模型与工具耗时占比及连续短命令分布（支持 `[start] [until]` 与 `--since`，内建 `qc` 一致性校验）。
  - `agy-hook-bench.cjs`：针对 `token-guard` 的纯临时目录合成基准与行为回归验证（支持 `--hook`，自动清理临时文件）。
- **`token-guard` 大上下文长间隔提醒**：当上下文 `≥120K` 且距上次有效模型响应已静默 `≥10 分钟` 时，在 `PreInvocation` 注入 0-Token 缓存失效预警（单次去重，阶段重置后恢复）。

### 改进
- **`token-guard` v2.1.0（`plugins/token-guard/`）**：从 `hooks.json` 移除高冷启动开销（~91ms/次）且与合并命令流互斥的 `PreToolUse` 自动 `rtk` 改写，仅保留 `PreInvocation` 统计与提醒（`hook.mjs` 对意外传入的 `PreToolUse` 保持直接 `allow` 兼容）。
- **安装器与回归测试（`install.ps1`、`tests/check.ps1`）**：同步安装并校验 `scripts/bench/` 3 个脚本；`check.ps1` 更新为验证无 `PreToolUse` 注册、长间隔提醒及 `bench` 语法/微基准闭环。

### 规则与文档
- **全局规则模板与文档（`rules/GEMINI.example.md`、`README.md`）**：融合日常提速 5 条规则（合并独立读取/检查、复用 Plan 结论、进度更新随实质操作同发、禁用 `Start-Sleep` 轮询、按风险合批验收）与 P0 省额卫生（先定位再分段读、阶段切换/长间隔恢复更新 `HANDOFF.md` 后 `/compact` 或开新会话、按需手动使用 `rtk`）。

## v1.3.0 (2026-12-16)

### 新增
- **离线回归测试与辅助脚本**：
  - `tests/check.ps1`、`tests/extract.mjs`、`tests/runner.fixture`：覆盖 `install.ps1`（`core`/`full`）、`token-guard` v2、`page-qa.mjs`、`run-gemlatch.ps1` 与 `extract-last-reply.mjs`。
  - `scripts/page-qa.mjs`：纯 Node.js 增量截图 QA 追踪（`reset` / `scan --expected --rubric` / `approve <页码|文件名|--all-pending>`），支持页数校验与 `<4KB` 疑似空白页拦截。
  - `scripts/diagnose.ps1`：Windows PowerShell 5.1/7 环境初诊工具（工具版本、系统错误事件、可选 UTF-8 日志尾部错误过滤）。
  - `scripts/HANDOFF.md`：长任务阶段交接模板。

### 改进
- **安装器补齐与校验（`install.ps1`）**：补装 `run-gemlatch.ps1`、`extract-last-reply.mjs` 及 `scripts/` 下 3 个辅助脚本；新增 `-Profile core|full`（默认 `full` 保留全部 8 个个人插件）与安装后完整性校验。
- **GemLatch 可靠性闭环（`gemlatch-web/`）**：
  - `prepare-web.mjs`：找不到干净 `/app` 首页时改为 CDP 新建专用空白页，不覆盖旧对话；支持 `--timeout-ms`，`MISSING` 立即失败并返回明确原因。
  - `run-gemlatch.ps1`：新增 `runner.lock` 独占锁、GUID 本次标识 `AGY_END`、工作区切换后忽略大小写复核、端到端统一超时预算、PS 5.1 `Start-Process` 空格路径引号转义，以及 `-RecoverFromReport`（只重提取、不重复派单）；失败保留原文件（覆盖前建 `.bak`）且不触发清理；清理前校验本次确属新创建会话。
  - `extract-last-reply.mjs`：`--wait-done` 超时明确失败（不抓旧文本），兼容 `AGY_END` 与 `GEMLATCH_DONE` 两种顺序及 12–32 位 `chat_id`，仅接受 `clipboard_hook` 验证正文，不回退摘要或误抓其他标签页。
  - `cleanup-chat.mjs`：收紧为单 `/app/<id>` 行容器、唯一 `.cdk-overlay-container` 菜单与包含 `Cancel`+`Delete` 的唯一确认弹窗。
- **`token-guard` v2（`plugins/token-guard/scripts/hook.mjs`）**：
  - 阈值更新为 `120K / 160K / 220K` 与阶段累计缓存 `≥1M`；支持 JSONL 增量扫描（冷启动大日志跳至尾部 4 MiB、跳过 >8 MiB 单行、文件头指纹防覆写漏重置）、按会话隔离状态文件与压缩后阶段重置；
  - 收紧 RTK 只读白名单，排除 `git branch -D/-d/-m`、`--fix`、`--add-noqa`、`-o`/`--output`、`--junitxml`、`--watch`、`--cache` 等写/阻塞参数。
- **调度规则统一（`rules/GEMINI.example.md`、`gemlatch-web/skill/SKILL.md`、`README.md`）**：
  - 收敛“默认 High 主导 + 本地脚本优先 + 按需 Flash/GemLatch”口径，取代 `v1.1.1`/`v1.2.0` 的“≥5 文件 / ≥50KB PDF 硬派单”规则；保留 Plan 阶段显式分工要求，移除互相冲突的 `--detach` 旧文案。

## v1.2.0 (2026-12-16)

### 新增
- **一键闭环封装 `gemlatch-web/run-gemlatch.ps1`**：将探活、按需拉起代理/网关/ngrok/调试 Chrome、热切工作区、`prepare-web.mjs` 锁模型、UTF-8 `--task-file` 同步 `delegate`、CDP 抓正文与用完删对话收拢为单条命令；避开 Windows `run_command` Job Object 误杀 `--detach` 子进程问题。
- **CDP 抓正文提取器 `gemlatch-web/extract-last-reply.mjs`**：利用 CDP 拦截 `navigator.clipboard.writeText` / `write` 并触发网页端回复原生 Copy 按钮，绕开 `report_task_done.summary` 5,200 字符截断。

### 改进
- **加固 `gemlatch-web/cleanup-chat.mjs`**：新增每步 4 秒 CDP 超时、15 秒看门狗与 `Page.bringToFront`。
- **同步 `gemlatch-web/prepare-web.mjs`**：干净 `/app` 首页不再强刷，等待模型按钮放宽至 25 秒并支持 `Open mode picker` 选择器。
- **静默过滤内部子代理通知（`plugins/mailbox-notify/scripts/hook.mjs`）**：通过 `isSubagentConversation` 识别无 `USER_INPUT` 的内部子代理并直接放行，消除“未命名对话完成”垃圾通知（可通过 `notifySubagents: true` 恢复）。

---

## v1.1.1 (2026-12-16)

### 改进
- **调度规则演进（已于 `v1.3.0` 精简替代）**：曾尝试将 GemLatch 与 Flash 设为最高优先级并加入 4 条硬性闸门。
- **代理自愈与质量/速度防线（`gemlatch-web/`）**：`config.example.json` 新增可选 `proxyExe` 字段，自动拉起代理。

---

## v1.1.0 (2026-12-16)

### 新增
- **原生省额插件 `plugins/token-guard/`（第 8 个插件）**：`PreToolUse` 白名单前置 `rtk` + `PreInvocation` 基于 `transcript.jsonl` 注入 0-Token `/compact` 提醒（原 `160K/260K/400K` 阈值已于 `v1.3.0` 调整为 `120K/160K/220K`）。
- **本地省 Token 工具集成脚本与示例配置**：新增 `scripts/install-token-tools.ps1` 与 `rules/mcp_config.example.json`。

---

## v1.0.0 (2026-12-16)

### 新增
- **gemlatch-web 协同套件**：`ensure-gemlatch.ps1`、`start-gemlatch-proxy.ps1`、`prepare-web.mjs`、`cleanup-chat.mjs`、`skill/SKILL.md`（早期文档中提及的 `--detach` 用法已于 `v1.2.0` 起禁用）。
- **7 个 Antigravity 原生/桥接插件**：`open-artifacts`、`mailbox-notify`、`tandem-codex`、`desktop-control`、`personal-memory`、`cover-pipeline`、`personal-skills`。
- **一键安装脚本 `install.ps1` 与全局规则模板 `rules/GEMINI.example.md`**。
