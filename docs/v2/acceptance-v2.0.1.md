# agy-kit v2.0.1 全面修复与验收记录

> 基线提交：`948dd8255bd5aeca262d2983be57ab991c69fe66`（v2.0.0）
> 对比基线：`8f8dcfd10e796c29b7907d7cf45db5f64e278cf3`（v1.9.6）
> 审查来源：独立审查报告（34 项补充检查，修复前 8 通过 / 26 未通过）
> 发布定位：**v2.0.1**（修复全部 P0/P1/P2 与反向审查问题、补齐生产链路真实接入、完成双 Shell 全量与隔离升级回退验证）

[返回首页](../../README.md) · [新版使用指南](../guides/quickstart-v2.md) · [迁移与回退](migration.md) · [架构与错误码](../architecture/overview.md)

## 一、独立审查 34 项补充检查复验表

| # | 检查项 | 修复前 | v2.0.1 结果 | 验证入口 |
|---|---|---|---|---|
| 01 | `01-inspect-other` | 失败 | 通过（`TASK_NOT_FOUND`） | `review.mjs` / `v2-contracts.mjs` |
| 02 | `02-finish-other` | 失败 | 通过（`TASK_NOT_FOUND`，原任务仍 `paused`） | `review.mjs` / `v201-regressions.mjs` |
| 03 | `03-unscoped-update` | 失败 | 通过（`SCOPE_REQUIRED`） | `review.mjs` / `v201-regressions.mjs` |
| 04 | `04-unscoped-resume` | 失败 | 通过（`SCOPE_REQUIRED`，原任务仍 `paused`） | `review.mjs` / `v201-regressions.mjs` |
| 05 | `05-branch-resume` | 失败 | 通过（跨分支 `BRANCH_CHANGED`） | `review.mjs` / `v201-regressions.mjs` |
| 06 | `06-branch-update` | 失败 | 通过（跨分支 `BRANCH_CHANGED`） | `review.mjs` / `v201-regressions.mjs` |
| 07 | `07-leased-finish` | 失败 | 通过（`OTHER_WRITER`，保持 `active`） | `review.mjs` / `v201-regressions.mjs` |
| 08 | `08-finish-retry` | 失败 | 通过（`OK`/`OK`，幂等去重） | `review.mjs` / `v201-regressions.mjs` |
| 09 | `09-conflict-ids` | 失败 | 通过（`INVALID_INPUT`） | `review.mjs` / `v201-regressions.mjs` |
| 10 | `10-unknown-flag` | 失败 | 通过（`INVALID_INPUT`） | `review.mjs` / `v201-regressions.mjs` |
| 11 | `11-invalid-date` | 失败 | 通过（`INVALID_INPUT`，拦截 `2026-02-31` 等） | `review.mjs` / `v201-regressions.mjs` |
| 12 | `12-pickup-pagination` | 失败 | 通过（10 项分页 5+5 无重叠） | `review.mjs` / `v201-regressions.mjs` |
| 13 | `13-clear-without-explicit-db` | 失败 | 通过（`DB_REQUIRED`） | `review.mjs` / `v201-regressions.mjs` |
| 14 | `14-clear-replay` | 失败 | 通过（`OPERATION_INVALIDATED`） | `v201-regressions.mjs`（授权 `--db` 清空后重放） |
| 15 | `15-adoption-pairing` | 失败 | 通过（忽略自报 `paired:true` 与安装前 `invoke`） | `review.mjs` / `v201-regressions.mjs` |
| 16 | `16-duplicate-notices` | 失败 | 通过（并发仅发送 1 次） | `review.mjs` / `v201-regressions.mjs` |
| 17 | `17-routing`（`adoption.mjs`） | 失败 | 通过（`focused` 命中 `v2-contracts.mjs`） | `review.mjs` / `v201-regressions.mjs` |
| 18 | `18-routing`（`snapshot.mjs`） | 失败 | 通过（`focused` 命中 `evolution-and-control-center.mjs`） | `review.mjs` / `v201-regressions.mjs` |
| 19 | `19-purge-replay` | 失败 | 通过（`OPERATION_INVALIDATED` / `TASK_NOT_FOUND`） | `review.mjs` / `v201-regressions.mjs` |
| 20 | `20-clear-atomicity` | 失败 | 通过（单事务回滚，任务/证据全保留） | `review.mjs` / `v201-regressions.mjs` |
| 21 | `21-missing-file-vs-batch` | 失败 | 通过（`missing_files` / `evidenceComplete:false`） | `review.mjs` / `v201-regressions.mjs` |
| 22 | `22-lease-pause-branch` | 失败 | 通过（`OTHER_WRITER`，保持 `active`） | `review.mjs` / `v201-regressions.mjs` |
| 23 | `23-file-change` | 通过 | 通过（`RECHECK`） | `review.mjs` |
| 24 | `24-select-id` | 通过 | 通过 | `review.mjs` |
| 25 | `25-stale-page` | 通过 | 通过（`VIEW_CHANGED`） | `review.mjs` |
| 26 | `26-branch-retry` | 失败 | 通过（`OK`/`OK`，幂等去重） | `review.mjs` / `v201-regressions.mjs` |
| 27 | `27-pause-branch-retry` | 失败 | 通过（`OK`/`OK`，幂等去重） | `review.mjs` / `v201-regressions.mjs` |
| 28 | `28-verify-short` | 失败 | 通过（保留 `verification` 摘要与缓存统计） | `review.mjs` / `v201-regressions.mjs` |
| 29 | `29-key-mismatch` | 失败 | 通过（`WORKSPACE_MISMATCH`） | `review.mjs` / `v201-regressions.mjs` |
| 30 | `30-new-task-card` | 通过 | 通过（`OK` / `INCOMPLETE`） | `review.mjs` |
| 31 | `31-head-change` | 通过 | 通过（`HEAD_CHANGED`） | `review.mjs` |
| 32 | `32-scoped-update` | 通过 | 通过（`TASK_NOT_FOUND`） | `review.mjs` |
| 33 | `33-purge-selector` | 通过 | 通过（`INVALID_INPUT`） | `review.mjs` |
| 34 | `34-start-retry` | 通过 | 通过（`OK`/`OK`，幂等去重） | `review.mjs` / `v201-regressions.mjs` |

> 注：外部 `review.mjs` 脚本中第 14 项仅在第 13 项失败时触发；第 13 项已修复返回 `DB_REQUIRED`，因此 `review.mjs` 实跑 33/33 通过，第 14 项在 `tests/v201-regressions.mjs` 中通过显式 `--db` 授权清空后独立复验为 `OPERATION_INVALIDATED`。

## 二、原始 v2.0 验收矩阵复核

| 编号 | 要求 | v2.0.1 验证结果 | 对应测试 |
|---|---|---|---|
| I01 | 跨项目编号与焦点隔离 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| I02 | Git 状态/detached/非 Git/矛盾 key | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| I03 | 损坏库/缺根戳/HEAD 前进 | 通过 | `v2-contracts.mjs` |
| I04 | 租约与 `operationId` 跨范围冲突 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| I05 | `purge` 严格校验与默认零删除预演 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| I06 | 一致性备份、`PLAN_CHANGED`、原子清空与失效重放 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| Q01–Q03 | 500+ 项全范围聚合、`snapshot select` 重验 | 通过 | `v2-contracts.mjs` |
| Q04 | 请求内观测缓存与越界保护 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| Q05 | `agy-map --brief` 区分 Git 状态并安全降级非 Git | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| H01–H02 | 严格同窗配对与当前批次/历史证据分离 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| N01–N02 | 跨源去重、并发占位、失败释放与短回执预算 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |
| P01 | `inbox` 性能与输出字节对照 | 通过（详见第五节） | `compare.mjs`、`v2-bench.mjs` |
| P02 | 单源版本与安装完整性 | 通过 | `v201-regressions.mjs`、隔离缺件验证 |
| P03 | 帮助入口零副作用 | 通过 | `v2-contracts.mjs`、`daily-cli.mjs` |
| R01 | 选测路由覆盖与未知/发布全量 | 通过 | `v2-contracts.mjs`、`v201-regressions.mjs` |

## 三、生产链路真实接入追踪

| 模块 / 能力 | 触发入口 | 生产调用链 | 失败降级 |
|---|---|---|---|
| `checkIdentity` / `assessResumeIdentity` | `task pickup`/`resume`/`update`/`finish`/`branch`/`pause-branch` | `SKILL.md` → `agy-work.mjs` → `tasks.mjs`/`continuity.mjs` → `index-query.mjs` → `scope.mjs` | 非法范围/分支/HEAD/修订直接返回错误码，零静默覆盖 |
| `pairProductionEvents` / `extractBatchAdoptionEvents` / `summarizeBatchAdoption` / `getExpectedRelease` | `agy-health.mjs --effective` | `SKILL.md` → `agy-health.mjs` → `health/manifest.mjs` + `health/adoption.mjs` + `health/format.mjs` → 只读 `trace_events` + `required-files.json` | 缺库/缺表返回空事件并标 `installed_unobserved`；缺文件标 `missing_files` 且 `evidenceComplete: false` |
| `deliverNoticeOnce` / `createSqliteNoticeStore` / `buildNoticeKey` | `mailbox-notify` 摘要/发送/超时等待、`quality-gate` Stop 钩子 | `digest.mjs` & `worker.mjs` → `notice-policy.mjs` → `digest.sqlite`；`quality-gate/scripts/hook.mjs` 动态可选复用 `buildNoticeKey` + `createSqliteNoticeStore` | 发送失败释放占位以便重试；观察模式不消耗去重；无同装平滑降级 standalone，不污染 `nudgedRunIds` |
| `relay/meta.mjs`（`resolveJobMetaPath`/`readRelayJsonSafe`/`buildReadOnlyUnitSummary`） | 桌面接力只读状态查看 | `gemlatch-cli.mjs` → `desktop-relay.mjs:peekDesktopRelayJob` → `relay/meta.mjs` | 非法 `jobId` 抛 `invalid_job_id`；损坏 JSON 返回 `null` 不中断只读查询 |
| `observationCache` / `createRequestObserver` | `task pickup` / `snapshot show --verify` | `agy-work.mjs` → `continuity.mjs`/`snapshot.mjs` → `maintenance.mjs`/`evidence.mjs` | 越界或异常返回 `unknown`，缓存仅保存 `status === 'observed'` |
| `required-files.json` & `readKitVersion` | 预演/安装/体检 | `install.ps1`、`scripts/core/digest.mjs`、`scripts/agy-health.mjs` | 缺件或损坏立即报错中止，不再静默回退旧版本字面量 |

## 四、隔离安装、升级、缺件与回退验证

| 场景 | PowerShell 5.1 | PowerShell 7 (`pwsh`) | 结果 |
|---|---|---|---|
| `v1.9.6 (8f8dcfd) → v2.0.1` 升级、DryRun、`-SkipPlugins`、`-SkipGemlatch`、回退与 149 文件 SHA-256 逐字节校验 | 通过 | 通过 | `all_hashes_restored: true`, `sentinel_preserved: true`, `v196_files: 149`, `v2_files: 162` |
| `v2.0.0 (948dd82) → v2.0.1` 升级、体检与回退（160 文件 SHA-256 全匹配） | 通过 | 同安装器已验证 | `PASS v2.0.0->v2.0.1 upgrade+rollback files=160 all_hashes_match=true` |
| `-Profile core` 独立安装（含 `required-files.json` 与 `format.mjs`） | 通过 | - | `PASS profile=core install` |
| 源码缺 `scripts/cli/args.mjs` 阻断 `-DryRun` 与正式安装 | 通过 | - | 两者均报错退出，拒绝误判 ready |

## 五、性能对照（同机交替，12 对采样）

### 5.1 `compare.mjs`（50 条任务，`v1.9.6` vs `v2.0.1`）

| 场景 | 旧 `show` P50/P95 | 旧组合（`show+pickup`）P50/P95 | 新 `inbox` P50/P95 | 较旧组合 P50 降幅 | 输出字节（show / 组合 / inbox） |
|---|---:|---:|---:|---:|---|
| 非 Git | 108.6 / 120.9 ms | 218.3 / 241.9 ms | **94.9 / 109.9 ms** | **-56.5%** | 810 / 1680 / **1203 B**（-28.4%） |
| Git（快路径） | 108.3 / 120.4 ms | 218.2 / 252.0 ms | **92.7 / 96.4 ms** | **-57.5%** | 810 / 1680 / **1203 B**（-28.4%） |

### 5.2 `tests/v2-bench.mjs`（50 / 500 / 5000 条任务，`v1.9.6` vs `v2.0.1`，12 对）

| 任务规模 | 最早待取回发现（旧 / 新） | 旧 P50/P95 | 新 P50/P95 | 延迟降幅 | 平均字节（旧 / 新） | 字节降幅 |
|---:|---|---:|---:|---:|---:|---:|
| 50 | `true` / **`true`** | 205.07 / 217.31 ms | **87.45 / 93.87 ms** | **-57.4%** | 1680 / 1203 B | **-28.4%** |
| 500 | `false` / **`true`** | 214.34 / 226.99 ms | **90.40 / 94.61 ms** | **-57.8%** | 1728 / 1217 B | **-29.6%** |
| 5000 | `false` / **`true`** | 223.98 / 240.44 ms | **101.79 / 105.22 ms** | **-54.6%** | 1747 / 1231 B | **-29.5%** |

- **通知去重基准**：10 条模拟事件，即时打扰 2 条、汇总 1 条、跳过 7 条（去重率 **70%**）。
- **选测路由回放（最近 20 个非合并提交）**：2 个命中精准 `focused`（`5bb7e6b` → `agy-brief`，`0159da1` → `runtime-skills-rules`），其余 18 个因触及共享核心、多模块发布或未分类文件按保守策略升级为 `full`。

## 六、已知限制与未实测项

- **未实测在线与外部链路**：未操作真实 Gemini Desktop 窗口、未连接真实在线账号、未执行真实外部邮件/ntfy 发送、未执行真实模型对话以测算真实端到端 Token 或模型轮次节省。
- **跨进程通知与工作库**：`createSqliteNoticeStore` 在并发测试中使用内存/SQLite 隔离模拟验证；实际多进程长期运行仍依赖 SQLite 锁超时与 60 秒默认租约回收。
- **历史根目录文档**：为避免破坏 `README.md`、`AGENTS.md`、`docs/maintenance.md` 及 `scripts/HANDOFF.md` 既有相对链接，保留既有历史根 Markdown 文件原位未搬迁。
- **旧 `v2.0.0` 批次事件**：本机正式部署完成并开始产生新的带 `install_id` / `build_id` 的真实生产 `trace_events` 前，`currentInstall.status` 会如实显示为 `installed_unobserved`（绝不虚报 `verified_batch`）。
