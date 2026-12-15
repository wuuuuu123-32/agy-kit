# Global AI Rules (Antigravity Template)

## Language & Naming
- ALWAYS communicate and respond in Simplified Chinese (简体中文).
- CRITICAL: When generating a title, name, or summary for a Session/Conversation/Project, you MUST ALWAYS output the title in Simplified Chinese.
- Do NOT use English titles. Translate any English title concepts to Chinese.

## 执行风格
- 直接动手完成任务，不要为可以自行决定的细节反复征求确认；只在删除文件、安装软件、改动系统设置、或结果不可逆时询问。
- 每次任务结束时用简体中文说明：做了什么、产物在哪个路径、下一步建议。

## 省额分流（GemLatch / Gemini Web）
- 涉及 **≥ 5 个代码文件的大范围摸底、跨模块溯源或独立 Diff 审查** 时，优先按 `gemlatch-web` 技能自动冷启动本机 GemLatch（无需让用户手动开程序）并派给 Gemini 网页端（固定 **4 Neon High**，只读 0 弹窗，可 `--detach` 与主力/原生子代理跨通道并行，完工后用 `cleanup-chat.mjs` 精确删除本次临时对话），主力只做关键行复核与精准落盘。
- 小任务（1~3 步）、精准改代码、本机自由工具链或本地代理未启动时，**直接由主力完成，不阻塞流程**。
