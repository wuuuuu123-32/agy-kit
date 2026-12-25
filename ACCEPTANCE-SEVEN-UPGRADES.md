# agy-kit 七项工作流优化验收报告

基线提交：`3c45193` ｜ 验收规格：`tests/seven-upgrades-acceptance.fixture.json`（49 项，与 `SEVEN-ACCEPTANCE.json` 同步）｜ 验收日期：2026-12-25

> [!NOTE]
> 所有自动化验证均在独立临时目录、合成状态与离线假后端（`tests/codex-bridge-fake-server.mjs`）上执行；未发起真实线上模型生成、未修改个人对话或系统设置、未执行真机安装或 `git push`。

## 1. 分批提交记录

| 批次 | 提交 | 交付范围 |
|---|---|---|
| Batch 1 | `bdba950` | `scripts/agy-work.mjs`、`scripts/work/{redact,db,tasks,prefs,trace}.mjs`、`scripts/agy-resume.mjs`（`jobRefs` 兼容扩展）、`install.ps1` 受管安装清单 |
| Batch 2 | `99f9e4a` | `plugins/tandem-codex/scripts/bridge/{build-info,constants,store,runtime,routing,evidence,jobs,worker,tools}.mjs`、`scripts/work/review.mjs`、`tests/codex-bridge-fake-server.mjs` |
| Batch 3 | `e8c0d2d` | `scripts/work/{build-id,verify}.mjs`、`scripts/agy-health.mjs`（新增只读 `--explain-task`） |
| Batch 4 | `e7ab9a0` | `scripts/work/study.mjs`（四件套结构/查表/题解/改版差异/掌握重排/渲染核验） |
| Batch 5 | 待本次提交 | `scripts/work/case.mjs`、`tests/seven-upgrades-acceptance.fixture.json`、`tests/seven-upgrades.mjs`、`tests/check.ps1`、本报告 |

> **并行改动隔离**：工作树中原有 3 个 Gemini 首字延迟文件（`gemlatch-web/prepare-web.mjs`、`gemlatch-web/diagnose-ttft.mjs`、`tests/v1932-thinking-and-timeline.mjs`）全程未触碰、未暂存、未还原。

## 2. 49 项规格验收与 3 条跨模块链路

- **自动化测试入口**：`node --test tests/seven-upgrades.mjs`（已接入 `tests/check.ps1`）
- **覆盖范围**：U1-01～U1-07、U2-01～U2-07、U3-01～U3-07、U4-01～U4-07、U5-01～U5-07、U6-01～U6-07、U7-01～U7-07（全部 49/49 条离线合成断言）
- **跨模块链路**：
  - 链路甲：课程任务 → 派单未知 → 排障插曲 → 原设计者复验 → 返回原题（零重发）
  - 链路乙：安装新版 → 旧窗口/新窗口识别 → 同一任务重复通知仅计 1 次生成
  - 链路丙：临时不抢前台 → 后台结果到达 → 偏好过期 → 仅回传结果无窗口动作
- **独立校验**：`AGY_WORK_DISABLE` 单模块开关仅阻断新写保留只读查询；静态 HTML 周复盘摘要不建空库；`build-info.mjs` 进程加载时冻结 `buildId`。

## 3. 真机未验项与原因

| 类别 | 状态 | 原因 / 下一步 |
|---|---|---|
| 本机 `C:\Users\123\.gemini\config\` 真机安装与旧窗口重启核验 | 未验 | 按计划边界未擅自覆盖用户安装目录；用户确认后运行 `install.ps1` 并新开会话核验 |
| 真实 Codex 账号 `thread/archive` 与 `thread/section/move` | 未验 | 需独立合成自测线程并在授权前提下测试，禁止操作既有个人聊天 |
| 真实课程单章 PDF 渲染与自然语言人机走查 | 未验 | 需用户指定一门课的授权目录 |
| 原有 `tests/model-policy.mjs` 失败 | 基线既有问题 | 源自工作树未提交的并行改动（`gemlatch-web/prepare-web.mjs` 导致的 `target.dispatchEvent is not a function`），本批未触碰该文件 |

## 4. 模块独立停用与回退办法

- **按模块停用**（不删除数据，保留已受理作业只读查询）：
  - 环境变量：`AGY_WORK_DISABLE=tasks,review,prefs,study,case,trace`（可单选或 `all`）
  - 配置文件：`%LOCALAPPDATA%\agy-kit\work\config.json` 中设置 `{ "disabled_modules": ["study"] }`
- **降级保护**：`scripts/work/db.mjs` 检查 `meta.schemaVersion`，遇高版本库自动只读拒绝写入，绝不清空重建。
- **安装回退**：若真机安装后需回退，使用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -RollbackInstall`，个人偏好、课程旧版、维修档案与对话历史默认保留。
