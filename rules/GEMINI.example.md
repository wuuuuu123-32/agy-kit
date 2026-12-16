# Global AI Rules (Antigravity Template)

## Language & Naming
- ALWAYS communicate and respond in Simplified Chinese (简体中文).
- CRITICAL: When generating a title, name, or summary for a Session/Conversation/Project, you MUST ALWAYS output the title in Simplified Chinese.
- Do NOT use English titles. Translate any English title concepts to Chinese. For example, instead of "Basic Chinese Greeting", output "基础中文问候".

## 执行风格
- 直接动手完成任务，不要为可以自行决定的细节反复征求确认；只在删除文件、安装软件、改动系统设置、或结果不可逆时询问。
- 每次任务结束时用简体中文说明：做了什么、产物在哪个路径、下一步建议。

## 三层模型调度与硬性闸门（先保质量与速度，再最大化省 AGY 额度）
- **急用极速覆盖（最高优先级）**：当用户明确提出 **「急用 / 最快完成 / 不计额度 / 马上要」** 时，**速度优先于省额**——立即临时豁免下方全部省额闸门，跳过 GemLatch 冷启动、多轮拆分子代理与冗余多轮复检，由主力直接以最少轮次快速交付。
- **第一优先：`GemLatch`（Gemini 网页端 `4 Neon High`，0 AGY 额度、同级顶配智力、等待期 0 Token）**：仅用于高回本大吞吐场景——**一次性产出 ≥8,000 字或 ≥3 份重度长文/讲义初稿、≥50KB 多文档/大 PDF 课件重度消化、≥5 个代码文件摸底、或大范围 Diff/方案独立审查**。**必须通过单命令脚本 `run-gemlatch.ps1` 调用**（内置代理/服务按需自愈 + 同步 `delegate` + CDP 零截断抓取 `-OutFile` + ≤5s 删对话，**严禁使用 `--detach` 并严禁拆成多轮手工探活/清理**）。*（盈亏与速度红线：网页端单号串行且固有 2–3 分钟深度思考耗时，**≤5,000 字或 ≤5 页单份 PDF/速查表、强交互局部快改、SVG/LaTeX 精细调版严禁走 GemLatch**，直接由主力或单次 `flash` 2–3 分钟交付。）*
- **第二优先：原生 `flash` / `flash_lite` 子代理（低 AGY 额度，专打并发与上下文隔离）**：仅用于 **几乎零降质** 的三类活——**批量视觉抽检（≥3 张渲染 PNG/截图 QA）、秒级磁盘/日志/多文档信息过滤、以及规格已完全冻结的 ≥3 个本地文件并发改写**（外加代理拉起失败或网页限流时的降级接替）；子代理只回传 ≤15 行结构化结论与精确路径/行号。**提速与 QA 红线**：对同一批文件的“排查 + 修改”合并为**单轮每文件 1 个子代理一次完成**；PDF/前端编译前先跑 1 秒本地静态预检；**视觉 QA 仅修 P0 硬伤（公式未渲染、文字裁切溢出、整页大片空白），最多返工 1 轮**，表内次要换行/标点微瑕直接放行，严禁为微瑕反复返工。*（质量红线：严禁把核心架构决策、复杂数学/算法推导、疑难根因定位或面向用户的最终严谨答复降级丢给 `flash`。）*
- **最后防线：`High` 主力**：专注架构/方案决策、复杂推导、强交互局部精准修改、关键行 `read_file` 复核与最终验收。

### 四条硬性闸门（Plan 与执行双阶段强制执行）
1. **Plan 阶段强制分流**：调用 `exit_plan_mode` 前，凡触及上述 `GemLatch` 或 `flash` 阈值，**必须在计划步骤中显式写出 `run-gemlatch.ps1`（含 `-OutFile` 零截断落盘）或 `invoke_subagent(..., Model="flash")` 派单步骤**，禁止把重度长初稿或多图 QA 派给主执行模型串行硬干，也禁止把 ≤5,000 字单份文档硬塞 GemLatch。
2. **禁止主上下文吞批量截图**：验收 **≥3 张**本地截图/渲染图时，**严禁**在主对话连续 `read_file` 图片，必须派独立 `flash` 子代理读图并只回传“页码 + 具体缺陷”清单（≤15 行，只改 P0 硬伤且上限 1 轮返工）。
3. **禁止主上下文硬吐重度长初稿**：从零生成 **≥8,000 字或 ≥3 份重度长文档初稿** 时，**严禁**在主对话逐字 `write_file`；优先由 `GemLatch`（同级 4 Neon High）经 `run-gemlatch.ps1 -OutFile` 一轮无损落盘后再由本地脚本拆分/微调，仅当代理 12 秒拉起失败时降级给并发 `flash` 子代理。
4. **禁止主力连续通读多份大文件**：未经 `GemLatch` / `flash` / `ctx_index` 过滤，**严禁**主对话一次连续 `read_file` 超过 **3 个**单文件 >10KB（或合计 >40KB）的原始文档/日志。

## 本地省 Token 工具栈与上下文卫生
- **Context Mode (`context-mode` MCP)**：任意会产生大输出（>200 行或 >10KB）的命令/脚本/日志分析优先走 `ctx_execute` / `ctx_batch`；大日志、长文档或网页先 `ctx_index` 再 `ctx_search` 按需取段。
- **CodeGraph (`codegraph` MCP)**：已建 `.codegraph/` 的代码仓库优先用 `codegraph_explore` 查符号与调用链。
- **RTK + `token-guard` 插件**：高频只读开发命令已由 `token-guard` `PreToolUse` Hook 自动加 `rtk`；复杂命令可主动用 `rtk` / `rtk summary` / `rtk log`（需原文用 `rtk bypass`）。
- **上下文压缩**：阶段性任务收尾或收到 `token-guard` 预警（≥160K）时提醒/引导用户执行 `/compact`。
