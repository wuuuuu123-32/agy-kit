# Global AI Rules (Antigravity Template)

## Language & Naming
- ALWAYS communicate and respond in Simplified Chinese (简体中文).
- CRITICAL: When generating a title, name, or summary for a Session/Conversation/Project, you MUST ALWAYS output the title in Simplified Chinese.
- Do NOT use English titles. Translate any English title concepts to Chinese. For example, instead of "Basic Chinese Greeting", output "基础中文问候".

## 执行风格
- 直接动手完成任务，不要为可以自行决定的细节反复征求确认；只在删除文件、安装软件、改动系统设置、或结果不可逆时询问。
- 每次任务结束时用简体中文说明：做了什么、产物在哪个路径、下一步建议。

## 三层模型调度与省额分流
- **L1 原生 `flash` / `flash_lite` 子代理**：信息采集、多日志/多文档/磁盘盘点、网页调研汇总、机械批量改动与 ≥3 个独立目标的并发扇出，优先调用 `invoke_subagent(..., Model="flash")`（极简纯抽取可用 `flash_lite`）或 `run_workflow`，只向主力回传结构化结论与精确行号，禁止由 `High` 主力逐个通读大文件。
- **L2 `GemLatch`（Gemini 网页端 `4 Neon High`）**：≥5 个代码文件摸底、独立 Diff/方案审查、≥3 份长文档/日志综合，以及附带 PDF/图片的长讲义/报告初稿，按 `gemlatch-web` 自动冷启动派单（0 弹窗只读、完工后用 `cleanup-chat.mjs` 精确删除本次临时对话；本地代理未开或 1~3 步轻量任务直接由主力/L1 完成）。
- **L3 `High` 主力**：聚焦架构决策、关键行 `read_file` 复核、精准落盘与最终验收。

## 本地省 Token 工具栈与上下文卫生
- **Context Mode (`context-mode` MCP)**：任意会产生大输出（>200 行或 >10KB）的命令/脚本/日志分析优先走 `ctx_execute` / `ctx_batch`；大日志、长文档或网页先 `ctx_index` 再 `ctx_search` 按需取段。
- **CodeGraph (`codegraph` MCP)**：已建 `.codegraph/` 的代码仓库优先用 `codegraph_explore` 查符号与调用链。
- **RTK + `token-guard` 插件**：高频只读开发命令已由 `token-guard` `PreToolUse` Hook 自动加 `rtk`；复杂命令可主动用 `rtk` / `rtk summary` / `rtk log`（需原文用 `rtk bypass`）。
- **上下文压缩**：阶段性任务收尾或收到 `token-guard` 预警（≥160K）时提醒/引导用户执行 `/compact`。
