# Agent 执行效率实施与验收记录

> **说明**：本文件对应 [agent-efficiency-plan.md](agent-efficiency-plan.md) 的冻结判据，记录 `feat/arch-org-opt` 隔离分支上 9 个提交的实施范围、离线实测、复用回归证据及三态裁决。严禁写入个人规则正文、密钥、令牌或原始会话内容。

## 一、分支、基线与代码候选

- **工作树**：`E:\agy\agy-kit-arch-opt`
- **分支**：`feat/arch-org-opt`
- **架构优化基线**：`8983a3c`（此前基于 `main @ 2159ba6` 完成 13 轮架构与组织优化，详见 [arch-org-opt-log.md](arch-org-opt-log.md)）
- **本轮代码候选（双 Shell 完整发布回归对象）**：`0391033`
- **相对 `8983a3c` 差异**：`9` 个提交，`20` 个文件，`+570 / -64` 行
- **相对 `main @ 2159ba6` 差异**：`23` 个提交，`39` 个文件，`+1,305 / -506` 行（`main` 未改动，待后续授权整合）
- **文档说明**：本验收记录为纯文档补充，未改动代码逻辑、`scripts/core/required-files.json`、`install.ps1` 或 SQLite schema。

### 9 个独立提交清单（`8983a3c..0391033`）

| 提交 | 类型与摘要 | 对应目标 |
|---|---|---|
| `c14c595` | `docs(bench): 冻结执行效率基线与离线和在线验收判据` | 冻结实验判据（[agent-efficiency-plan.md](agent-efficiency-plan.md)） |
| `4e10389` | `fix(read): 统一四类视图续读参数并验证实际生成的命令` | 离线验收 1（续读不跳行） |
| `2663fb2` | `test(scope): 限定临时工作区的 Git 探测边界，避免继承外层仓库` | 隔离测试保护 |
| `9841ee9` | `perf(continuity): 长卡保留行动信息并仅展开未展示的非空分类` | 离线验收 2（短卡精简） |
| `d49ec8b` | `feat(bench): 按配对实测往返次数判定 H2 并隔离百分比指标` | H2 三态配对口径 |
| `fdc446f` | `test(relay): 兼容 CRLF 导出副本的 Win32 离线分支切片` | Win32 兼容测试 |
| `d49d1f1` | `feat(read): 限额批量精读并复用相同视图，默认不读写缓存` | 离线验收 3（`scripts/core/read-batch.mjs`） |
| `a17e6d9` | `docs(skills): 明确批量精读、短卡复核和模型往返取证边界` | 技能说明与取证口径 |
| `0391033` | `fix(handoff): 遵守 Git 搜索边界，阻止交接测试改写外层仓库的排除文件` | 隔离保护（防止改写外层 `.git/info/exclude`） |

## 二、离线实测结果（合成数据，零真实隐私）

> 离线结果仅证明功能契约与本地开销指标达标，**不能代替在线 H2–H6 证据**。

| 验收项 | 判据阈值 | 实测结果 | 裁决 | 证据来源 |
|---|---|---|---|---|
| 1. 四类视图续读参数 | 真实参数可执行，截断不跳未显示行 | `outline` / `range` / `symbol` / `search` 均执行实际生成的 `--range` 参数验证无跳行；超长单行提示增大 `--budget` | `VERIFIED`（离线契约级） | `tests/v190-step4.mjs`（随 `0391033` 双 Shell 回归通过） |
| 2. 长接续卡行动信息与按需展开 | 完整信封 `≤ 1536 B`，短行动信息保留，10 条长约束场景查询降幅 `≥ 30%` | 信封 `358 B`；`goal` / `step` / `next` 均保留；`expand` 收缩为 `['constraints']`；10 条约束分 2 页，查询 `3` 次 vs 改前逐类核对 `8` 次（下降 **`62.5%`**） | `VERIFIED`（离线实测） | `tests/continuity.mjs` + 离线隔离实测（`2026-12-30`） |
| 3a. 批量精读进程数与约束 | 1–6 项、总预算 `500–24000` JS 字符、输入 `64 KiB`、默认零持久化、拒绝越界与敏感项 | 进程数 `3 → 1` / `6 → 1`；越界/链接/私有文件/二进制拒读，部分失败非零退出且不泄路径；请求目录零持久化文件 | `VERIFIED`（离线契约级） | `scripts/core/read-batch.mjs` + `tests/v190-step4.mjs` |
| 3b. 重复视图正文复用 | 固定重复视图场景正文减少 `≥ 30%` | 6 项请求（3 项唯一 + 3 项重复）：逐项 `5,790` JS 字符 → 批量 `2,904` JS 字符（`read=3, reused=3`），正文下降 **`49.8%`** | `VERIFIED`（离线实测） | 离线隔离实测（`2026-12-30`） |
| 4. 指标分离与 H2 配对校验 | 独立统计往返/记录/工具/进程/墙钟；缺 `qcMismatch` 或样本不足拒判 `VERIFIED` | `agy-pairs.mjs` 新增 `modelTurns`（`minSavedEach >= 1`、`minPairs >= 3`、`requireQcZero !== false`），隔离百分比指标 | `VERIFIED`（离线契约级） | `scripts/bench/agy-pairs.mjs` + `tests/p1-contracts.mjs` |

### 关键不变量核验

- `Node.js`：`v24.21.0`
- `rules/GEMINI.example.md`：`4,465 B`（`< 9,000 B`）
- `AGENTS.md`：`10,277 B`（`< 15,000 B`）
- `tests/check.ps1` UTF-8 BOM：`EF BB BF`
- 敏感模式扫描（`2159ba6..0391033` 新增行）：`SECRET_HITS=NONE`
- `git diff --check 2159ba6..0391033`：无格式问题
- 权限、幂等、租约、终态、跨项目隔离与接续保护：全部保留（`claim` 仍要求 `reviewedRevision`、长卡仅展示摘要不授予写入权、`expand` 校验版本、`batchPathError` 阻止越界/ADS/敏感文件）
- SQLite schema、常驻监控与通配高频 Hook：均零新增、零改动

## 三、在线对照与 H2–H6 三态裁决

> 以下阈值均于 `c14c595` 预先冻结；未获至少 3 对同条件真实在线会话配对样本前，严禁将离线测试或历史背景数据写成在线收益。

| 编号 | 待验证声明 | 通过阈值 | 当前裁决 | 说明 |
|---|---|---|---|---|
| H2 | T01/T02 场景减少模型往返次数 | 每对和中位均至少 `-1` 轮且两侧 QC 完整无错配 | `INCONCLUSIVE` | 暂无同条件在线 Helium High 配对样本；后续通过自然任务采集 |
| H3 | 单位合格交付输入量下降 | 中位降幅 `≥ 10%` | `INCONCLUSIVE` | 同上；不推算订阅额度（`quotaSaved: null`） |
| H4 | 单位合格交付模型记录数下降 | 中位降幅 `≥ 10%` | `INCONCLUSIVE` | 同上；禁止伪造交付单位 |
| H5 | 接续隔离、零误写、零重派（含 T07/T08） | `100%` 通过 | `VERIFIED`（离线契约级） | `continuity`、`v202-return`、`handoff-health` 与 `0391033` 隔离边界验证通过 |
| H6 | 同条件清洁任务总墙钟耗时下降 | 中位降幅 `≥ 10%` 且 `qc.mismatch == 0` | `INCONCLUSIVE` | 暂无同条件在线配对样本 |

## 四、复用同候选双 Shell 完整发布回归证据（`0391033`）

- **回归命令**：`node scripts/agy-regress.mjs --release --run`（`powershell.exe` 5.1 + `pwsh.exe` 7 完整 `tests/check.ps1`）
- **日志证据**：Codex 隔离执行记录 `E:\agy\agy-kit-arch-opt\.runtime\z\check.log`（`99,042 B`，完成时间 `2026-12-30T09:59:56+08:00`，仓库快照 HEAD `0391033`；接管前报告 `exit 0`，耗时 `17m01s`）
- **解析汇总**：
  - `mode`: `full`（`reason: "release"`）
  - `PASS` 标记：`32`
  - Node 测试条目合计（双端累计）：`906` total / **`902` pass** / **`0` fail** / `4` skipped
  - 失败条目：`0`
  - `4` 条跳过均为两侧相同的 2 项可选环境条件跳过：
    - `D02 历史 4 份样本`（未指定 `AGY_RAW_REPLAY_DIR`）
    - `T19 & V209`（当前 Python 环境未安装 `PyMuPDF(fitz)`）
- **说明**：本次接管直接复用同候选 `0391033` 的已有回归证据，未重复耗费 17 分钟重跑；新增仅本文档文件，另运行 `tests/v2-links.mjs` 校验全部相对链接与规则字节预算。

## 五、暂缓项与协作边界

- **暂缓多分类 `expand`**：当前按实际省略项筛选后，10 条长约束短卡已将展开分类收敛至单类（`['constraints']`，查询次数下降 `62.5%`），暂无真实多分类展开高频痛点证据。
- **暂缓大型状态机拆分**：`tasks.mjs`、tandem `tools.mjs` 等强关联事务/租约/权限边界模块，在取得可证明收益证据前保持原样。
- **后续协作原则**：后续架构设计、重要技术决策与交付前审查交由 Codex 只读把关。
- **发布与回退边界**：正式合并回 `main`、执行 `install.ps1` 本机部署及 `git push origin main` 按用户明确授权范围执行；如需回退，按 `0391033..c14c595` 逆序 `git revert`，不动任务数据库与个人配置。
