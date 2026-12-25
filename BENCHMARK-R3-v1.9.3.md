# agy-kit v1.9.3 R3 并发对照与实机诊断报告

2026-12-25｜范围：100% 聚焦 AGY 后台批量执行器｜状态：**已修 4 项真机缺陷 + 完成离线调度模拟；在线 1/2/3/4 路因 Gemini 网页端上游挂起熔断停止，默认并发维持 `1`**

---

## 一、本次 R3 前置发现并已修复的 4 项真机缺陷

在启动 B1 真机基线前与首次探测中，实际命中并修复了以下 4 个关键问题（均已通过 T11 / T12 单测并同步至本机 `%USERPROFILE%\.gemini\config\`，`DRIFT: 0, BUNDLE_READY: true`）：

1. **P0 `selectRecoveryTab` 调用签名错误**：[batch-runner.mjs](gemlatch-web/batch-runner.mjs) 原先以单对象参数 `{ tabs, targetId, chatUrl }` 调用并检查 `sel.action === 'use_tab'`，与 [recover-chat.mjs](gemlatch-web/recover-chat.mjs) 实际签名 `selectRecoveryTab(tabs, { chatUrl, targetId })`（返回 `mode: 'matched_target' | 'matched_url'`）不匹配，真机必然报 `no_gemini_tab`。已修正并在 T11 回归锁定。
2. **高思考模型延迟更新 URL 导致误判 `send_unknown`**：实机 DOM 探测证实，Gemini Web 受理请求后（`user-query` 已含 `runMarker`、编辑器已清空、`Stop response` 已可见），地址栏仍停留在 `/app` 未及时切换为 `/app/<hex>`。已在 [background-text.mjs](gemlatch-web/background-text.mjs) 新增可选参数 `--allow-pending-url`（默认关闭，不影响单路 `run-gemlatch.ps1`），并在 `batch-runner.mjs` 实现**受理即释放串行发送锁 + `pollTab` 首次观测到 `/app/<hex>` 后原子回填 `chat_url`**（T12 回归锁定）。
3. **已完成标签页自动回收**：`cleanupTab` 成功清理对话且页面标签数 `> 1` 时，自动调用 CDP `/json/close/<targetId>` 关闭已完成空标签，避免多单元批次堆积空标签。
4. **诊断退出原因与脱敏指标增强**：pilot 未决停机时 `reason` 从 `ok` 修正为 `pilot_unresolved`（其余未决为 `unresolved_units`）；新增脱敏字段 `pilot_ms`、`post_pilot_ms`、`first_extract_attempt_count`、`first_extract_success_count`、`cleanup_ok_count`、`unit_metrics`（零正文/零 URL）。

---

## 二、在线真机对照受阻实证（诚实记录，未美化、未硬撞限流）

| 轮次 | 模型 / 提示词 | 鉴权态 | 发送后页面与网络证据 | 结果 |
|---|---|---|---|---|
| **B1 初测**（`concurrency=1`） | `Helium High` / 5 单元合成清单首单 `u01`（含 `AGY_END`） | `authenticated` | `u01` 点击后 90s 内 URL 未变为 `/app/<hex>` | `pilot_unresolved` (`chat_url_not_observed`)，严格零重派 |
| **发送后 15s 诊断** | `Helium High` / 1 句二叉树说明（含 `AGY_END`） | `authenticated` | `path: "/app", uq: 1, mr: 0, editorLen: 0, btns: ["Stop response"]` | 证实请求已进 `user-query`，但未出 `model-response` 与 URL |
| **B1 复测**（启用 `--allow-pending-url`） | `Helium High` / 5 单元合成清单首单 `u01` | `authenticated` | `08:31:38 submitting` → `08:31:43 accepted`（4.3s），随后 **150s** 内 `body_len_bucket: "0"` 且无 `chat_url` | `pilot_isolated` (`no_progress_timeout`)，严格零重派 |
| **最简探针 1**（无 `AGY_END`） | `Helium High` / `"Say hi in one sentence."` | `authenticated` | 24s 内持续 `path: "/app", uq: 1, mr: 0, stop: true`，无弹窗/告警 | 上游挂起 |
| **最简探针 2**（无 `AGY_END`） | `Helium High` / `"Say hi in 3 words."` | `authenticated` | 18s 内持续 `path: "/app", uq: 1, mr: 0, stop: true`；`POST` 仅见 `batchexecute (200)`，**无 `StreamGenerate`** | 上游/通道未发出生成流 |
| **对比探针 3**（切换模型） | `Neon High` / `"Reply with OK and nothing else."` | `authenticated` | 18s 内持续 `path: "/app", uq: 1, mr: 0, stop: true`；`POST` 仅见 `batchexecute (200)`，**无 `StreamGenerate`** | 同样挂起，排除单一模型故障 |

**结论**：当前时间窗口内，问题**不在** `batch-runner.mjs` 并发调度或 `AGY_END` 标记，而在于 Gemini 网页端在无头会话/当前代理出口下连最简英文 `"Reply with OK"` 也停留在 `uq: 1, mr: 0, stop: true` 且未观测到 `StreamGenerate` 请求。按纪律立即熔断停止，**未继续推进 C2/C3/C4 在线请求**。

- 在线 1/2/3/4 路并发吞吐实测数据：**暂无有效样本（待通道恢复后复跑）**。
- 生产默认并发策略：**继续保持 `1` 不变**。

---

## 三、离线调度器动态补位模拟（严格标注：仅离线模拟，不代表 Gemini 线上吞吐）

为验证 `batch-runner.mjs` 本身的动态补位、短互斥提取与防重派逻辑，使用零网络 mock 复算了 GPT R3 方案中的 11 批排队模型（时间缩放 `1/1000`：`u01` pilot = `120ms`，`u02` 慢单 = `480ms`，`u03..u11` = `120ms`；理论按组等待 vs 动态补位为 `28m / 16m / 12m / 10m`）：

| 并发槽位 | 完成/总数 | 互斥合计 | 总耗时（缩放） | pilot 耗时 | post-pilot 耗时 | 相对 1 路加速比 | 就绪到落盘 P50 / Max | 自动清理成功 | 最大尝试号 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1 路** | 11/11 | 11 | 2,169 ms | 147 ms | 2,022 ms | 1.00× | 8 ms / 14 ms | 11/11 | 1 |
| **2 路** | 11/11 | 11 | 1,169 ms | 151 ms | 1,018 ms | 1.86× | 7 ms / 9 ms | 11/11 | 1 |
| **3 路** | 11/11 | 11 | 858 ms | 147 ms | 711 ms | 2.53× | 6 ms / 15 ms | 11/11 | 1 |
| **4 路** | 11/11 | 11 | 708 ms | 134 ms | 574 ms | 3.06× | 10 ms / 16 ms | 11/11 | 1 |

*(注：真实线上 Gemini 并发加速比受服务端排队、代理延迟、模型思考时长及限流策略制约，必须待在线环境恢复后以实测为准。)*

---

## 四、恢复与复跑 R3 在线对照建议

1. **先做 10 秒人工环境核查**：
   - 在个人浏览器打开 Gemini 网页发送 `"hi"`，确认是否能正常秒回；
   - 若个人浏览器也卡住或无回复，尝试在 Clash Verge 切换稳定代理节点（避免触发异常/限流节点），或等待服务端/账号限流窗口恢复。
2. **确认正常后一键复跑 R3**：
   - 确认 `9222` 端口空闲且无活跃 `runner.lock`；
   - 用本机已同步的 `gemlatch-cli.mjs batch plan|run|status` 依次跑 `1 / 2 / 3 / 4` 路无隐私合成 5 单元清单（`--web-model Helium --timeout-sec 600 --no-progress-ms 150000`），用实测吞吐与首次提取成功率决定是否放开默认并发至 `2` 或 `3`。

---

## 五、2026-12-25 17:09 单路 vs 批量 A/B 复验（`v1.9.3` 基线，可见窗口确认正常后）

用户通过 `gemlatch-cli.mjs auth-open --confirm-ui` 在可见窗口确认专用配置正常后，在 `headless` 默认模式下完成最小副作用 A/B 复验（全部已匿名脱敏，零正文/零完整地址）：

| 试验号 | 入口 / 模式 | 提示词规格 | 结果与关键观测 | 延迟只读复核 |
|---|---|---|---|---|
| **V1** | 单路 `run-gemlatch.ps1` / `headless` | `Helium High` / 英文 3 句 BFS | ✅ `exit_code: 0`，生成约 58s，提取 `2,579ms`，总耗时 `77,395ms` | 已自动清理，侧栏无残留 |
| **V2** | 批量 `batch-runner.mjs` (`c=1`) / `headless` | `Helium High` / 简体中文 BFS 短讲义（`u01`） | ❌ 3.7s 受理并绑定会话，125s 无有效正文触发 `pilot_isolated`（`no_progress_timeout`），`u02–u05` 零派单 | 重开仍停在空 `"Gemini said"` 壳 + `Stop response` |
| **V3** | 单路 `run-gemlatch.ps1` / `headless` | `Helium High` / 同款 `u01` 中文 BFS | ❌ `exit_code: 22`，`extract_exit: 4`，`no_progress_timeout`（`elapsed_ms: 90,915`, `last_progress_ms: 190`） | 3 分钟后重开已重定向回 `/app` |

**推论边界**：V2 与 V3 在完全相同的 `u01` 上均出现受理后空壳超时，排除「仅 `batch-runner.mjs` 独有缺陷」；但尚不能把原因单独归咎于中文提示词或浏览器模式。

---

## 六、`v1.9.3.1` 热修、离线焦点实测与首单诊断（2026-12-25 17:18–17:54）

### 6.1 离线 `minimized` 焦点安全实测（`about:blank`，独立临时空目录，零 Gemini 请求）

使用 `quiet-browser.ps1` 新增的 `StartMinimizedNoActive`（`SW_SHOWMINNOACTIVE`）与 `Measure-QuietForegroundFocus`（仅比对目标 PID，不读取任何个人窗口标题）：

| 阶段 | 轮次 | `stolen` | `stolen_events` | `max_stolen_ms` | 耗时 (ms) |
|---|---:|---|---:|---:|---:|
| 冷启动 | 1 | `false` | 0 | 0 | 3,366 |
| 冷启动 | 2 | `false` | 0 | 0 | 3,351 |
| 冷启动 | 3 | `false` | 0 | 0 | 3,328 |
| 冷启动 | 4 | `false` | 0 | 0 | 3,374 |
| 冷启动 | 5 | `false` | 0 | 0 | 2,985 |
| 复用 `/json/new` | 1 | **`true`** | **1** | **843** | — |

**安全裁决**：冷启动 5/5 零抢焦点，但复用阶段调用 CDP `/json/new?about:blank` 立即触发 **1 次抢焦点（843ms）**。按熔断红线**立即中止剩余 4 次复用并在 `Start-QuietBrowser` 默认停用 `minimized`**（默认抛 `minimized_mode_disabled_focus_stolen`），不将 `minimized` 纳入线上日常后台路径。

### 6.2 新版统一状态机与异步调度实机单条诊断（`d01`，`headless`，严格 1 单，`--keep-chat`）

| 指标 | 实测值 |
|---|---|
| 实验号 / 模式 / 模型 | `d01` / `headless` / `Helium High`（`concurrency=1`） |
| 输入规格 | 简体中文 BFS（220–320 汉字、固定三节点 A–B–C、双二级标题、`min_chars=180`） |
| 生效预算（ms） | `total=240,000` / `first_text=150,000`（软检 `60,000`） / `stall=90,000`（软检 `60,000`） |
| 点击 / 绑定 / 验收 | `clicked=true` / `bound=true` / ✅ `stage=verified` (`exit_code=0`, `attempt_no=1`) |
| 提交耗时 `submit_queue_ms` | `9,321 ms` |
| 首次有效正文 `first_text_ms` | **`16,269 ms`** |
| 最后正文增长 `last_text_ms` | **`91,127 ms`** |
| 总耗时 `elapsed_ms` | `101,761 ms` |
| 有效长度 / 成品字数 | `effective_body_len=405` / `out_chars=390` |
| 首次提取尝试 / 成功 | `1 / 1`（`ready_to_verified_ms=288 ms`, `copy_queue_ms.max=288 ms`） |
| 观测间隔 `poll_gap_ms` | `p50=1,011 ms` / `max=1,078 ms` / `samples=90`（`event_loop_lag_ms.max=18 ms`） |
| 清理状态 / 超时细因 | `cleanup_reason="keep_chat"` / `detail_reason=""` |

**诚实边界**：单条 `d01` 通过验证了 `v1.9.3.1` 共享观测器、双阶段预算、异步队列遥测与成品校验链路工作正常，**但单样本不代表稳定性**，尚未重跑 5 单元 `c=1` 及 `2/3/4` 路对照批次；生产默认并发继续维持 `1`。

---

## 七、`thinking-overlay` 根因修复、入场门 2/2 通关与 R3 `c=1` 实测（2026-12-25 19:31–20:15）

### 7.1 `thinking-overlay` 根因修复（提交 `599a6c5`）

对 `d02` 首次入场门失败做零发送只读 DOM 结构检查后定位到精确根因：Gemini Web 在 `Helium High` 思考阶段将实时思考摘要渲染在与 `<model-response-content>` 同级的 **`<thinking-overlay>`** 中。旧版 `extract-core.mjs` 漏排了 `thinking-overlay` 与 `model-response-label-announcer`，导致把 38 字符思考头误判为首字正文，提前切入 `90s` 停滞预算并在 `127.8s` 误杀（`d01` 也因此出现 `16.3s -> 91.1s` 的 74.9 秒假间隔）。

已在 [extract-core.mjs](gemlatch-web/extract-core.mjs) 补齐排除并优先限定 `<model-response-content>`（新增 `T11` 单测，双 Shell `tests/check.ps1` 全绿，`v1.9.3.1` `-StrictBundle` 已同步）。

| 样本 / 阶段 | `first_text_ms` | `last_text_ms` | 真实吐字耗时 | `out_chars` | 结果 / 清理 |
|---|---:|---:|---:|---:|---|
| `d02` 修复前（`first=150s, stall=90s`） | `37,387`（误读思考叠层） | `37,387` | — | — | ❌ `127.8s` `generation_stalled`（随后服务端丢弃回 `/app`） |
| `d02` 修复后（`first=180s, stall=90s`） | **`134,838`** | **`136,877`** | **`2.04 s`** | `406` | ✅ `verified`，`ready_to_verified_ms=315ms`，`cleanup="ok"` |
| `l01` 长文（含公式/表格/代码块，`first=180s`） | `null`（180s 到期） | `null` | — | `2,298`（只读恢复） | 🟡 零重发 `recover-chat` + `extract-last-reply` 恢复 **100% 通过**：3 二级标题、LaTeX 公式、Markdown 表格、2 个闭合代码围栏（`ready_to_extract_ms=442ms`） |

### 7.2 正式 R3 `c=1` 实测（5 单元，`Helium High`，`headless`，`first=300s / stall=120s / total=1200s`）

| 单元 | 状态 | `first_text_ms` | `last_text_ms` | 吐字耗时 | `out_chars` | `ready_to_verified_ms` | `cleanup_reason` | `attempt_no` | 备注 |
|---|---|---:|---:|---:|---:|---:|---|---:|---|
| `u01`（BFS） | ✅ `verified` | `287,279` | `289,319` | `2.04 s` | `409` | `330` | `ok` | 1 | 思考耗时 4.8 分钟 |
| `u02`（DFS） | ✅ `verified` | `121,229` | `124,267` | `3.04 s` | `405` | `295` | `NOT_FOUND` | 1 | 清理时侧栏未命中 |
| `u03`（Dijkstra） | ✅ `verified` | `97,134` | `100,222` | `3.09 s` | `511` | `353` | `NOT_FOUND` | 1 | 清理时侧栏未命中 |
| `u04`（MST） | ❌ `needs_review` | `null` | `null` | — | — | — | — | 1 | 撞 `300s` 首字线；**只读复核证实服务端随后已完成 `452` 字符**（`stop=false, redirected=false`） |
| `u05`（拓扑排序） | ❌ `needs_review` | `null` | `null` | — | — | — | — | 1 | 撞 `300s` 首字线并升级 `escalated_shared:no_progress_timeout`；只读复核已重定向回 `/app` |

- **汇总与调度健康度**：`elapsed_ms=1,176,089`（19.6 分钟），`pilot_ms=302,197`，`post_pilot_ms=873,892`，`verified=3/5`，`first_extract_success/attempt=3/3`（100%），`cleanup_ok_count=1/3`，`ready_to_verified_ms` 原始值 `330 / 295 / 353 ms`（Max `353 ms`），`poll_gap_ms={p50: 1,012, max: 1,179, samples: 1,099}`，`event_loop_lag_ms.max=26 ms`，`submit_queue_ms={max: 11,793, total: 52,609}`，`copy_queue_ms.max=353 ms`。
- **熔断纪律**：因 `c=1` 触发 `escalated_shared:no_progress_timeout`（未达 `5/5` 升档门槛），**已严格停止，未继续跑 `c=2/3/4`，零重试刷量**；生产默认并发维持 **`1`** 不变。

### 7.3 本轮实证得出的核心工程结论

1. **真正瓶颈不是无头 Chrome 或提取器，而是 `Helium High` 极端波动的思考时长**：同一批 300 汉字短题，思考耗时分布在 **`97s → 121s → 287s → >300s`**，而**实际正文吐字仅 `2.04–3.09s`**（>97% 时间处于服务端思考等待）。
2. **`batch-runner` 故障域升级与零重派保护表现可靠**：`u04` 先隔离，`u05` 10 分钟内同类超时自动升级为 `escalated_shared:no_progress_timeout`，全程 0 重复派单。
3. **新增待优化项（清理侧栏刷新）**：`u02`/`u03` 均成功落盘但 `cleanup_reason="NOT_FOUND"`（`u01` 为 `"ok"`），后续可为 `cleanup-chat.mjs` 增加侧栏展开后等待新会话链接渲染的重试窗口。
4. **后续并发对照建议**：先决定是否将 `Helium High` 首字预算放宽至 `360–420s`（或改用思考耗时更短的档位/模型做 `c=1/2/3/4` 对照）；由于 97%+ 耗时在服务端思考等待，并发加速收益极大，待 `c=1` `5/5` 稳定通关后再放开 `2/3/4` 路对照与 3 轮轮换复测。
