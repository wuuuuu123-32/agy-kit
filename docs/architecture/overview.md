# agy-kit v2.0.2 架构、错误码与数据字典

[返回首页](../../README.md) · [新版使用指南](../guides/quickstart-v2.md) · [维护指南](../maintenance.md)

## 一、模块分层

```text
scripts/agy-*.mjs            CLI 入口、帮助、参数校验与兼容
  ├─ scripts/cli/args.mjs    严格参数解析、冲突检测、--stdin 读取
  ├─ scripts/cli/help.mjs    操作元数据、分层帮助与安全示例
  ├─ scripts/bench/          离线统计，agy-delivery 提供回执，agy-pairs 比较配对
  ├─ scripts/work/           任务、续作、全范围索引、保守清理、SQLite
  │    proposal-common.mjs   共用分类与文件读写，供 proposals 和 memory-candidates 调用
  │    scope.mjs             可信工作区与 Git 身份探测
  │    index-query.mjs       固定双查询聚合、分页、viewId、序号重验
  │    maintenance.mjs       purge 预演/一致性备份执行、单次观测缓存
  │    tasks.mjs             任务 CRUD、租约、跨范围幂等
  │    continuity.mjs        短进度、pickup/expand/claim/release
  ├─ scripts/health/         单源版本、清单安全读取、配对生效证据与报告格式化
  │    manifest.mjs          install_id / build_ids / currentInstall vs historical
  │    adoption.mjs          严格同窗配对 + trace_events 只读提取
  │    format.mjs            summarizeHealthAudit / formatPrettyReport
  └─ scripts/core/           纯函数、唯一版本源与必装清单
       version.json          唯一版本源 (v2.0.2 / schema v1 / manifest v3)
       required-files.json   预演/安装/体检共用的必装文件清单
       digest.mjs            sha256 / canonicalJson / escapeHtml / truncateUnicode
plugins/mailbox-notify/      notice-policy.mjs 并发原子占位/SQLite 去重 + digest/worker 接入
plugins/quality-gate/        可选复用 notice-policy.mjs 跨源归一键
gemlatch-web/                独立自包含目录
  ├─ cli/receipt.mjs         脱敏、错误分类与短回执预算裁剪
  └─ relay/meta.mjs          只读元数据与单元计数（接入 peekDesktopRelayJob）
```

## 二、常见错误码

| 错误码 | 含义 | 推荐下一步 |
|---|---|---|
| `SCOPE_REQUIRED` | CLI 缺少必需的 `--workspace <绝对路径>` | 传入登记任务时的绝对目录 |
| `SCOPE_UNVERIFIED` | 工作区不存在、非目录或仅传 key 试图写入 | 检查目录路径与权限 |
| `WORKSPACE_MISMATCH` | 显式 `workspaceKey` 与路径推导结果矛盾 | 核对工作区路径，勿混用 |
| `GIT_UNVERIFIED` | Git 不可用、无首个提交、权限不足或探测超时 | 修复 Git 环境；不得静默按非 Git 激活 |
| `TASK_NOT_FOUND` | 当前范围内不存在该编号（不泄露其他项目） | 用 `snapshot inbox --short` 确认编号 |
| `BRANCH_CHANGED` | 任务所属分支或 Git 状态与当前不符 | 切回原分支或新建任务 |
| `ROOT_CHANGED` | 目录 `dev/ino/birthtimeMs` 变化（如重建） | 核实目录来源后再续作 |
| `HEAD_CHANGED` | 同分支提交 HEAD 前进 | 预览时映射为 `RECHECK`；核实后传 `reviewedHead` |
| `LEGACY_REVIEW_REQUIRED` | 旧记录缺少 `rootStamp` | 人工核实后用 `adopt: true` 更新 |
| `REVISION_CONFLICT` | 修订号过期（乐观并发保护） | 重查最新视图和修订号 |
| `OTHER_WRITER` | 15 分钟租约被其他窗口持有 | 只读核查，等待或显式释放 |
| `VIEW_CHANGED` | `snapshot select` 对应的页面摘要已过期 | 使用返回的新页 `fresh` 重新选择 |
| `INVALID_SELECTION` | 序号越界或目标为异常不可选旧记录 | 选择有效 `selectable !== false` 项 |
| `PLAN_CHANGED` / `PLAN_EXPIRED` / `PLAN_FUTURE_TIME` | 清理预演计划失效或超过 10 分钟 | 重新运行 `task purge` 预演 |
| `OPERATION_INVALIDATED` | 重试的 `operationId` 对应任务已被清理或清空 | 确认后新建全新 `operationId` 与任务 |
| `DB_REQUIRED` | `task clear` 未显式传入 `--db <路径>` | 核对目标库并显式传入 `--db` |
| `BACKUP_FAILED` / `CLEAR_FAILED` | 备份失败或清空事务中止（已全部回滚） | 检查磁盘空间与权限后重试 |
| `CONFIRMATION_REQUIRED` / `AUTHORIZATION_REQUIRED` | 缺少显式授权确认标志 | 仅在用户确认后传入授权参数 |

## 三、安装清单 schema v3 字段

- `schema_version`: `3`
- `release_version`: 来自 `scripts/core/version.json`（`v2.0.2`）
- `install_id`: 每次真实安装刷新的批次 UUID
- `build_ids`: 组件级确定性哈希（`core_scripts`、`work`、`health`、`gemlatch`、`plugins`、`workflow`）
- `install_ready`: 是否零漂移跳过
- `drifted_skipped`: 本地手改而保留未覆盖的文件清单
- `last_backup`: 本次对应的 `.state/release-backups/<stamp>` 目录
- `updated_at`: ISO 8601 安装时间戳
- `files`: 全部受管文件相对路径 → SHA-256 哈希映射
