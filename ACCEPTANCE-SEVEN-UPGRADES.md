# agy-kit 公共工作流优化验收报告（边界整理版）

基线提交：`3c45193` ｜ v1.9.4 同步：`1eb9e25` ｜ 整理日期：2026-12-25

## 1. 归属边界调整（按独立复核与用户确认）

- **保留在公共 `agy-kit`（5 项，35 条规格）**：
  - ① 主任务与插曲恢复（`scripts/work/tasks.mjs` + `agy-resume.mjs`）
  - ② Codex 双向持续复核（`plugins/tandem-codex/scripts/bridge/*` + `scripts/work/review.mjs`）
  - ③ 五层更新生效验证（`scripts/work/{build-id,verify}.mjs` + `agy-health.mjs --explain-task`）
  - ⑤ 通用偏好作用域底座（`scripts/work/prefs.mjs`，已去除硬编码学科键，支持 `project.layout` 及外部 `custom.*` 扩展）
  - ⑦ 模型与工具调用追踪（`scripts/work/trace.mjs`）
- **已移出公共 `agy-kit` 至用户私有 Skill（2 项，14 条规格）**：
  - ④ 学习资料内容验收 → `~/.gemini/config/skills/zero-base-motivation-explainer/scripts/study-check.mjs`（并已修复空资料判通过 Bug，空输入返回 `NO_INPUT_PROVIDED` / `not_checked`）
  - ⑥ 个人电脑维护档案 → `~/.gemini/config/skills/pc-maintenance/scripts/case.mjs`（独立数据库，按需只读）
  - 公共 `agy-work.mjs` 收到 `study` / `case` 请求时明确返回 `MOVED_TO_PRIVATE_SKILL` 指引。

## 2. 自然语言入口接入状态

- 新增公共 Skill：`skills/agy-workflow/SKILL.md`（安装至 `~/.gemini/config/skills/agy-workflow/`），接入 ①②③⑤⑦ 触发规则、按需读取偏好与调用追踪约定。
- 更新 `plugins/tandem-codex/skills/tandem/SKILL.md`：接入 `reviewMode="verify"` 原设计者逐条复验、`reviewCycleId` 周期讨论预算、`archive_preview` / `archive_tests`（默认关闭、永不删除）。
- 更新 `rules/GEMINI.example.md` 受管块：补充 1 句 `agy-workflow` 索引。
- 私有 `zero-base-motivation-explainer/SKILL.md` 已接入 `study-check.mjs`；私有 `pc-maintenance/SKILL.md` 已接入 `case.mjs`。

## 3. 回归与停用说明

- 公共测试：`tests/seven-upgrades.mjs`（覆盖 U1/U2/U3/U5/U7 共 35 条规格 + 3 条跨模块链路 + `MOVED_TO_PRIVATE_SKILL` + CLI 非 TTY 防挂起 + 模块开关 + 静态 HTML + 冻结 `buildId`），已接入 `tests/check.ps1`（PS 5.1 与 pwsh 7）。
- 私有 Skill 自测：`study-check.test.mjs` 与 `case.test.mjs` 各自独立 `node --test` 通过（9/9）。
- 单模块停用：`AGY_WORK_DISABLE=tasks,review,prefs,trace` 或 `%LOCALAPPDATA%\agy-kit\work\config.json` 的 `disabled_modules`。
- 安装回退：`powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -RollbackInstall`。
