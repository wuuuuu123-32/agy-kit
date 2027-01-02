# 跨会话记忆省心规范（Phase 1 静默暂存）

- **自动暂存（零打扰）**：仅当本轮完成已核实的排障、配置改动、长期偏好/流程拍板且结论可跨会话复用时，无需等用户开口，顺手静默运行 `node "$HOME/.gemini/config/scripts/agy-work.mjs" proposal capture --stdin` 写入 Phase 1 暂存队列（带 `project` 与 `verified:true`）。跳过寒暄、临时要求、未证实猜测和敏感内容；**绝不**自动改写 `notes/`、`managed-summary.md` 或 `~/.mnemon`。
- **轻提醒整理（不擅自合并）**：不自动执行 `consolidate apply:true`。若本轮执行过 `capture` 且返回暂存数，可仅在 `pending + failed_retryable >= 5` 时在末尾附一句：“待整理记忆已攒 N 条，想合并时说「整理一下待整理记忆」即可先预览。”
- **遗忘防误删**：用户要求“忘掉/别再提/作废”某记忆时，先调 `memory_forget(apply=false)` 预览命中范围，确认后再 `apply=true`；绝不修改 `~/.mnemon`。
