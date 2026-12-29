# Helium 专项优化基线与三态实验账本

> **说明**：本文件只记录脱敏后的版本、环境、预冻结实验判据与本地实测结论；禁止写入个人敏感信息、原始提示词、令牌或真实配置正文。

## 一、基线环境与版本（M0）

- **采样时间**：2026-12-29（Asia/Shanghai）
- **开发工作树**：`E:\agy\agy-kit-v202-helium`（分支 `feat/v2.0.2-helium`）
- **同步基线提交**：`4c23632`（已快进合并 `main` 的 `c389ed4` 与 `4c23632`）
- **Node.js 版本**：`v24.21.0`
- **模板规则字节数**：`rules/GEMINI.example.md` 基线 `7,272 B` → 优化后 `4,465 B`（下降 `38.6%`，低于 `9,000 B` 建议预算；保留全部 `agy-health.mjs` 规则探测锚点）
- **个人合并规则字节数**：`~/.gemini/config/GEMINI.md` = `14,631 B`（硬上限 `15,000 B`，余量仅 `369 B`；本轮未覆盖用户个人文件）
- **基线单测**：7 个核心测试文件 `115/115` 通过（`duration_ms = 18,639.73 ms`）

### 历史采样参考（来源：`FUTURE-OPTIMIZATIONS.md`，2026-12-19，仅作背景不作因果宣称）

- 36 会话 / 1,037 模型响应 / 1,754 工具调用
- 55 个清洁任务累计耗时中模型独占约 `88.2%`
- 270 次短命令工具中位 `0.55 s`，对应模型轮次中位 `9.5 s`，存在 `68` 个连续短命令对
- 上下文中位约 `14.4 万`，`202` 次达 `22 万`
- Helium / Hydrogen / Neon 的 High 响应中位数：`6.28 s` / `8.97 s` / `14.81 s`

## 二、预冻结实验判据与当前裁决（H1–H6）

> 裁决仅允许三态：`VERIFIED`（证据完整且达标，零回归）/ `NOT VERIFIED`（证据充分但未达标或出现回归）/ `INCONCLUSIVE`（样本不足、环境不同、覆盖不全或无法归因）。

| 编号 | 待验证声明 | 测量指标 | 通过阈值 | 当前裁决 | 证据说明 |
|---|---|---|---|---|---|
| H1a | CLI 分层帮助、示例字段覆盖、错参单条示例及危险示例无确认字段 | 公开操作覆盖率 & 无副作用契约 | `100%` | `VERIFIED`（离线契约级） | `tests/daily-cli.mjs` 含 `UNKNOWN_ACTION` 与 R6 守卫通过 |
| H1b | 预设常见错误返回的示例在隔离环境实际一次执行通过 | 预设安全错参实测一次通过率 | `100%` | `VERIFIED`（隔离样本级，R5 修复后复验） | `daily-cli.mjs` 直接执行错误返回的真实 `data.example`（含 `task pickup`、`snapshot inbox`、`task list`、`prefs list`、`proposal list`、`UNKNOWN_ACTION`）；注：此前 `97fb46a` 因 `--workspace .` 相对路径失败曾记 `NOT VERIFIED` |
| H2 | 独立只读查询合批减少模型往返 | 固定独立查询场景每例模型往返差值 | 每例至少 `-1`，中位至少 `-1` | `INCONCLUSIVE` | 尚无同条件在线 Helium 会话配对样本 |
| H3 | 精简流程降低单位合格交付输入量 | `perAcceptedUnit.input.medianPct` | `≥ 10%` 下降 | `INCONCLUSIVE` | `agy-pairs --criteria` 已就绪，但无真实 ≥3 对在线任务配对回执（`quotaSaved: null`） |
| H4 | 精简流程降低单位交付模型记录数 | `perAcceptedUnit.n.medianPct` | `≥ 10%` 下降 | `INCONCLUSIVE` | 同上，禁止为凑样本伪造 `units=1` |
| H5 | 接续、歧义、状态未知场景零误写零重发 | 预设接续/歧义/未知/跨项目隔离测试通过率 | `100%` | `VERIFIED`（离线契约级） | `continuity`、`v202-return`、`codex-bridge`、`codex-origin-review` 全绿 |
| H6 | 同条件清洁任务总耗时下降 | 清洁任务墙钟中位下降且 `qc.mismatch == 0` | `≥ 10%` 下降且 `qc.mismatch == 0` | `INCONCLUSIVE` | 尚无在线同条件配对样本 |

## 三、变更与实测记录

| 里程碑 | 内容 | 状态 | 关键证据 |
|---|---|---|---|
| M0 | 同步 `feat/v2.0.2-helium` 到 `4c23632`，冻结基线 | 完成 | 基线 7 组单测 `115/115` 通过 |
| M1 | 新增 `scripts/cli/help.mjs`，`agy-work` 分层帮助与错参示例，修复 `course-check`/`page-qa` `--help`，加入 `required-files.json` | 完成 | `daily-cli` + `v2-contracts` `22/22` 通过 |
| M2 | 精简 `rules/GEMINI.example.md`（`7,272 B → 4,465 B`）与技能工作流，保留全部 `agy-health.mjs` 锚点并新增模板预算守卫 | 完成 | `context-policy` / `model-policy` / `v190-step1` 全绿 |
| M3 | 扩展 `scripts/bench/agy-pairs.mjs` 支持 `--criteria` 三态裁决（完全兼容旧版 `compare()`） | 完成 | `p1-contracts` 三态全矩阵通过 |
| M4 | 在 `autonomous-verify-loop`、`agy-workflow`、`tandem` 固化 Advisor 三节点有界审查规范 | 完成 | `codex-bridge` + `codex-origin-review` 全绿 |
| M5 | 新增 `scripts/work/memory-candidates.mjs`，接入 `proposal discover`（只读源材料增量、>2MiB 续读、半行/截断/轮转/敏感过滤/去重/拒绝全链路/诚实写入回执） | 完成（含 R3 修复） | `memory-and-quota` + 双 Shell 回归通过 |
| M6 | `memory-core.mjs` 新增受控原地合并（≤12 条纯 bullet、独立元数据、冲突阻断、强制摘要/元数据/非受管内容护栏）+ 五步精简法 + 最终双 Shell 回归 | 完成（含 R1–R7 修复） | 历史双 Shell 回归 `97217c6` 通过（`19m12s`）；最终发布候选需补跑一次完整双 Shell 回归并记录结果。已知非阻断后补项：R3 超长单行跨分块丢弃、`textSha256` 项目作用域抑制、R4 `would_be_ready` 统一纳入规则检查 |
