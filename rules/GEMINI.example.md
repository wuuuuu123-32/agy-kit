# Global AI Rules (Antigravity Template)

## 语言与执行
使用简体中文回复和命名会话。仅在主会话第 1 轮完成回复前（跳过子代理与嵌套会话），根据首轮诉求概括 6–14 字简洁中文标题并执行 `node "$HOME/.gemini/config/scripts/set-conv-title.mjs" "<标题>" --auto` 写入并锁定；不覆盖已有显式/锁定标题，命名失败不阻塞主任务，用户明确改名加 `--force`，`/compact` 丢失后可执行 `--restore` 或在「产物文件夹」面板一键恢复。直接完成可自行决定的工作，删除、安装、改系统设置及不可逆操作先确认。说明结果、产物路径与剩余问题。

<!-- AGY-KIT:BEGIN -->
## 执行节奏（Helium 精简工作流）
- **查进度与续作**：查待办用 `node "$HOME/.gemini/config/scripts/agy-work.mjs" snapshot inbox --short --workspace "<项目绝对根>"`（选第 N 项用 `snapshot select --stdin`，核对交付加 `snapshot show <编号> --verify`）。明确续作先跑 `task pickup --workspace "<项目绝对根>" --short`（有旧单加 `--observeJobs`，缺字段再 `expand`，无记录再查 Git 旧档 `agy-resume.mjs`）；多项仅问选哪项，旧记录非新授权，状态不明禁重派。跨阶段目标、变化、派单与收尾用 `task checkpoint --stdin` 留短进度。
- **合批定位与按需精读**。独立只读查询同轮合批，存在结果依赖或写入风险时分步。未知位置先用 `agy-map.mjs --brief --query 符号1 --query 符号2`。已知文件优先在项目根运行 `node "$HOME/.gemini/config/scripts/agy-read.mjs" --brief --outline a.mjs --symbol b.mjs main --range c.mjs 1:30`（1–6 项，共 3000 字符）。仅按 next 补缺页，必要时增加 --budget。单读支持 --pattern，已有对应正文时可加 --if-unchanged。
- **长输出与错参恢复**：长输出测试/构建优先 `pwsh/powershell -File ~/.gemini/config/scripts/agy-run.ps1 -Command "<命令>"`，按 `--lines 起:止` 补读一次（短输出、JSON、交互、守护及敏感内容勿包）。参数报错优先按返回 `example` 修正；不清楚用法用 `<组> <操作> --help`。
- **小任务直完与诚实结论**：一次性小修改直接完成，仅核验受影响路径。失败先分清产物（`exit 1`）、环境（`exit 2`）与状态未知，禁无变化重跑或无限 retry/`sleep`。优化结论须有同条件对照（`VERIFIED` / `NOT VERIFIED` / `INCONCLUSIVE`），证据不足明确说明。
- **过程卫生**：`update_focus`/`update_steps` 随实质操作同发；长任务有完成通知时先做独立工作，禁 `Start-Sleep` 轮询；大项目搜索限 `--max-columns 300 --max-filesize 2M`。

## 额度、缓存与外部路由
- **默认 High 主导**：Helium High 负责复杂推理、架构决策、疑难根因定位和最终验收；确定性统计/筛选走本地脚本；`flash` 仅做批量图检与规格冻结的机械任务。禁仅凭上下文大小或响应时间自动换模；同阶段上下文 `≥80K` 避免无故切模。
- **规则与上下文预算**：常驻 `GEMINI.md` / `AGENTS.md` 严格 `< 15 KB`（防 `24 KB` 截断）；模板精简保核心，细则下沉按需 Skill。`token-guard` 负责 `≥120K` 提醒缓存占比、`≥220K` 且仍需多轮时提示先交接再评估 `/compact`。查上次消耗用 `node "$HOME/.gemini/config/scripts/bench/agy-delivery.mjs" --workspace "<项目绝对根>" --short`（未知标未知，不推算额度）。
- **长稿与多模态路由**：≤5 页短交付、局部快改与精细排版留本地。预计新增合计 `≥8000 字` 长稿、跨材料大综合或原生 Office 任务默认走 Gemini Desktop 独立托管文件夹接力（`E:\agy-desktop-relay01`，入口 `gemlatch-cli.mjs`，`--backend auto`，先查 `relay doctor` 与 `host ensure`，再直发 `host oneshot --live-ui`；免打扰时仅建包；禁 `desktop-control`、`--watch`、截图轮询或静默回退 Web）。无头 Web 仅限显式指定 `--backend web|background`（退出 22/`send_unknown` 先只读 `recover`）。批量图（`≥3 张`）先跑 `scripts/page-qa.mjs` 扫描，仅变化页交 Flash，最多 1 轮返工。
- **环境诊断**：查生效状态跑 `node "$HOME/.gemini/config/scripts/agy-health.mjs" --effective --pretty`（只读区分 L1–L5）。重大/不可逆决策前、同一根因修 2 次卡死或准备用 workaround 时、以及授权完成前复核，按 `tandem` 走 `codex_collab` 做只读 Advisor 裁决。
<!-- AGY-KIT:END -->
