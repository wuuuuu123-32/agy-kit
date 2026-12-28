# v1.9.6 → v2.0.0 迁移说明与回退操作

[返回首页](../../README.md) · [新版使用指南](../guides/quickstart-v2.md) · [验收记录](acceptance.md)

## 一、版本变化摘要

- **唯一版本源**：由 `scripts/core/version.json` 统一提供（`v2.0.0` / `manifestSchemaVersion: 3`），`install.ps1`、体检与部署核验共用同一来源。
- **数据库兼容**：保持 **SQLite schema v1**，无需破坏性迁移，v1.9.6 历史工作库可直接只读打开。
- **安装清单升级（schema v3）**：保留 `updated_at`、`files`、`release_version`、`install_ready`、`drifted_skipped`、`last_backup`，新增每次真实安装刷新的 `install_id` 与组件级确定性 `build_ids`。

## 二、新旧命令对照

| 场景 | v1.9.6 旧入口 | v2.0.0 推荐入口 | 兼容性 |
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

1. CLI `task list` / `inspect` / `handoff` / `export` 缺失 `--workspace` 返回 `SCOPE_REQUIRED`（不泄露其他项目信息）。
2. `task export` 取消偷偷截断到 50 项，支持 `--offset` / `--limit` 并返回 `total`、`more`、`complete`。
3. `task update` / `resume` 检查有效 15 分钟租约，被其他窗口持有时返回 `OTHER_WRITER`。
4. 严格 CLI 参数校验拒绝未知旗标、无效布尔、冲突重复旗标、额外位置参数与 `--stdin` 字段冲突。
5. 写入前统一核对 `workspace_key`、`is_git`、`git_branch`、`rootStamp`、`git_head` 与 `revision`，缺失 `rootStamp` 返回 `LEGACY_REVIEW_REQUIRED`。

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

**注意**：安装回退只还原受管程序文件、清单与已备份规则，不自动回退工作库（v2.0.0 与 v1.9.6 共用 schema v1）。
