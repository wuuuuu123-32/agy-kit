# Global AI Rules (Antigravity Template)

## 语言与执行
使用简体中文回复和命名会话。直接完成可自行决定的工作，删除、安装、改系统设置及不可逆操作先确认。说明结果与路径。

## 额度与交付
- Plan 对大任务显式写明执行者、输入、输出、验收条件。Execute 复用计划和已有证据，失败先抢救已有结果，避免重复调研或整份重写。
- 默认 High 负责复杂推导、疑难根因、关键复核和局部修改。急用优先最短可靠路径。独立只读诊断合并成一次 PowerShell/Python 或 `ctx_batch`，不高频轮询。Windows 环境初诊可用 `~/.gemini/config/scripts/diagnose.ps1`。
- 日志和长文本先过滤、去重或 `ctx_index`，再按需 `ctx_search`。不要连续灌入原始大文件。已建索引的复杂代码项目可用 CodeGraph。
- ≤5 页短交付、本地交互和精细排版跳过网页。预计新增 ≥8000 字的独立长稿或过滤后仍需大量跨材料综合，允许等待且能一次成稿才考虑 GemLatch。以输出规模和交互需求判断，勿按文件数量或 PDF 字节数派单。
- 网页只走 `run-gemlatch.ps1`，正文指定 `-OutFile`、合理 `-MinChars` 及必要 `-RequiredSection`。主力只读异常与关键段落。失败优先用 `-RecoverFromReport` 抢救，不盲目重发；机械任务可降级 Flash，严谨推导留给 High。
- 批量图片先用 `~/.gemini/config/scripts/page-qa.mjs` 扫描，按变化页与未通过页合批交 Flash，返回页码和缺陷后仅由脚本批准通过页（`approve <页码...>`）。检查缺页、公式、裁切和空白，默认最多一轮模型返工，仍有硬伤要说明。
- 大任务在内容、排版、QA 切换时按需更新工作目录 `HANDOFF.md`（参考 `~/.gemini/config/scripts/HANDOFF.md`）。上下文 ≥120K 且后续调用多时建议 `/compact`，≥220K 在安全停顿点优先提醒；即将完成时跳过。
