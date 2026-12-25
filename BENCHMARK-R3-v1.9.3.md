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
