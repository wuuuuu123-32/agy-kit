# v1.9.6 / v2.0.x → v2.0.2 迁移说明与回退操作

[返回首页](../../README.md) · [新版使用指南](../guides/quickstart-v2.md) · [v2.0.1 验收记录](acceptance-v2.0.1.md)

## 一、版本变化摘要

- **唯一版本源与必装清单**：由 `scripts/core/version.json`（`v2.0.2` / `manifestSchemaVersion: 3`）和 `scripts/core/required-files.json` 统一提供，缺件或损坏直接报错中止（不再静默回退版本字面量）。
- **数据库兼容**：保持 **SQLite schema v1**，无需破坏性迁移，v1.9.6 历史工作库可直接只读打开。
- **安装清单升级（schema v3）**：保留 `updated_at`、`files`、`release_version`、`install_ready`、`drifted_skipped`、`last_backup`，新增每次真实安装刷新的 `install_id` 与组件级确定性 `build_ids`。

## 二、新旧命令对照

| 场景 | v1.9.6 旧入口 | v2.0.2 推荐入口 | 兼容性 |
|---|---|---|---|
| 查待办总览 | `snapshot control-center --short` | `snapshot inbox --short --workspace <绝对路径>` | 旧命令保留兼容 |
| 选第 N 项继续 | 手工抄 ID 再 `task pickup` | `snapshot select --stdin` | 新增 |
| 深度核对交付 | `snapshot show <id>` | `snapshot show <id> --verify` | 兼容并增强 |
| 按日期接续 | `task pickup` | `task pickup --short --date YYYY-MM-DD` | 兼容并增强 |
| 项目总览与改动 | 多次 `agy-map` / `git status` | `agy-map.mjs --brief [--query 符号]` | 新增 |
| 升级生效体检 | `agy-health.mjs --effective --short` | 相同（新增 `currentInstall` / `historical`） | 兼容并增强 |
| 过期清理 | `task purge` 直接删除并清事件 | `task purge --workspace <路径>` 默认预演 | **收紧默认行为** |
| 全库清空 | `task clear` 裸调用 | 需 `--confirm-clear-all --backup-confirmed` | **收紧默认行为** |
| 跨项目任务查询 | `task list`/`inspect`/`export` 无范围可查全库 | CLI 强制传 `--workspace <绝对路径>` | **收紧默认行为** |

## 三、收紧的权限与参数

1. **所有 CLI 项目级读写入口**（`list`/`inspect`/`handoff`/`export`/`start`/`branch`/`pause-branch`/`update`/`pause`/`finish`/`resume`/`preview`/`reconcile`）缺失 `--workspace` 均返回 `SCOPE_REQUIRED`，不泄露其他项目信息。
2. `task export` 取消偷偷截断到 50 项，支持 `--offset` / `--limit` 并返回 `total`、`more`、`complete`。
3. `task update` / `resume` / `finish` / `branch` / `pause-branch` 统一检查有效 15 分钟租约，被其他窗口持有时返回 `OTHER_WRITER`。
4. 严格 CLI 参数校验覆盖全部 `task` 与 `snapshot` 动作，拒绝未知旗标、无效布尔、冲突重复旗标、位置参数与 `--stdin` 冲突以及非法日历日期（如 `2026-02-31`）。
5. 写入与恢复统一核对 `workspace_key`、`is_git`、`git_branch`、`rootStamp`、`git_head` 与 `revision`；`git_head` 变化在预览映射为 `RECHECK`，写入时返回 `HEAD_CHANGED`（须核实后传 `reviewedHead`）；缺 `rootStamp` 的旧记录返回 `LEGACY_REVIEW_REQUIRED`。
6. `task clear` 强制要求显式 `--db <路径> --confirm-clear-all --backup-confirmed`，先做一致性备份并校验完整性，单事务执行并在 `meta` 写入失效标记防止旧 `operationId` 幽灵重放；旧无范围 JS `purge` 分支已停用。
7. 历史兼容：直接通过 JS 调用且未传 `opts.strictScope` 的内部调用方若未提供 `workspace`，仍保留既有单元测试兼容；一旦传入 `workspace`/`workspaceKey`，即强制执行范围隔离。

## 四、升级与回退操作

```powershell
# 1) 升级前预演
& .\install.ps1 -DryRun

# 2) 正式升级（保留个人 GEMINI.md / config.json / mcp_config.json / notes / 状态目录）
& .\install.ps1

# 3) 核对安装与批次证据
node scripts/agy-health.mjs --effective --short

# 4) 如需回退到升级前受管文件（不触碰个人配置和工作库）
& .\install.ps1 -RollbackInstall -RollbackFrom "<本次备份目录>"
```

**注意**：安装回退只还原受管程序文件、清单与已备份规则，不自动回退工作库（v2.0.2 / v2.0.1 / v2.0.0 与 v1.9.6 共用 schema v1）。
