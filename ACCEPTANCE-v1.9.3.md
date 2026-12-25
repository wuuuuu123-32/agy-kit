# agy-kit v1.9.3 验收报告

2026-12-25｜离线回归 + 本机 R0 部署 + 受控在线合成实测（诚实分级记录）

## 一、离线回归与故障注入测试（T01–T10 + 双 Shell）

| 验收项 | 结果 | 关键证据 |
|---|---|---|
| `tests/v193-batch-and-cleanup.mjs`（T01–T12） | ✅ 12/12 通过 | 含 T11（`selectRecoveryTab` 契约修复、`pilot_unresolved`、脱敏指标）与 T12（`--allow-pending-url` 延迟绑定 `chat_url`） |
| `tests/v192-reliability-and-recovery.mjs` | ✅ 10/10 通过 | 三态身份核验、缺项报错、专用窗口保护、防重派台账、提取诊断细分、原单只读恢复、11 批台账、Desktop 合规目录、漂移防护、健康核验与任务中心 |
| `tests/runner.fixture` 12 用例 | ✅ 通过 | 修复 `--timeout-ms` 参数位置断言后 12/12 全过 |
| `tests/extract.mjs` 等其余套件 | ✅ 通过 | `extract`、`update`（14/14）、`swarm`（9/9）、`conv-titles`（6/6）、`handoff-health`（6/6）、`desktop`（9/9）、`quiet-browser`、`model-policy` 全绿 |
| `tests/check.ps1` 双 Shell（PS 5.1 + pwsh 7） | ✅ 双 Shell 全绿（exit 0） | `CHECK_PS1_BOM=True`、`FINAL_PS51_EXIT=0`、`FINAL_PWSH7_EXIT=0`（7m20s 全量通过） |

## 二、本机 R0 部署与实际生效核验

- **前置空闲确认**：端口 `9222`、`9223`、`3006`、`4040` 均空闲，无活跃 `runner.lock` 或专用 Chrome 进程。
- **配置恢复**：已将本机 `config.json` 备份为 `config.json.bak-v192-9223`，并将临时 `cdpPort: 9223` 恢复为默认 `9222`。
- **防混装预演与成套切换**：先执行 `install.ps1 -DryRun -RegisterGemlatchMcp -SyncGlobalRules` 确认无未合并现场热修后，执行 `-ForceOverwriteDrifted` 切换并在后续微修后用 `-StrictBundle` 同步。
- **健康核验**：
  - `GEMINI.md` 大小：`10,907` 字节（`< 15,360` 字节预算）；
  - `agy-health.mjs --effective --repo-root E:\agy\agy-kit`：`8/8 L5`、`缺规则=0`、`待修复=0`、`未安装=0`、`漂移=0`、`bundle_ready: true`、`release_version: "v1.9.3"`。

## 三、受控在线无隐私合成验证（均使用本机已安装副本，零课程材料、零前台弹窗）

| 用例 | 模型与参数 | 结果 | 关键实测数据 / 发现 |
|---|---|---|---|
| **O1** 短文合成题（中文“二分查找”） | `auto (Neon)`, 自动清理 | 🟡 诊断拦截（exit 22） | Gemini 返回固定拒答且前端永久保留 `Stop response` 无复制按钮；新版 `no_progress_timeout` 在 **91s**（`elapsed_ms: 90997`）精准拦截。探针发现嵌套标签导致 `response_count: 3`，已在 `extract-core.mjs` 修复去重 |
| **O1b** 短文合成题（英文 `Binary Search Demo`） | `Helium`, 自动清理 | ✅ **全绿通过** | `exit_code: 0`、`out_chars: 1315`、`extract_method: "clipboard_hook"`、**`ready_to_extract_ms: 313ms`**、`duration_ms: 44695ms`、**`chat_cleaned: true`**、**`cleanup_reason: "ok"`**、**`cleanup_ms: 1657ms`**（真机端到端自动删除已证实生效） |
| **O2** 长文综述（排序算法 + LaTeX + 表格）+ 冷重开只读恢复 | `Helium`, `--keep-chat` | 🟡 中断且恢复安全拒判 | `last_progress_ms: 89912` 后在 `elapsed_ms: 180634` 触发 `no_progress_timeout`；冷重开 `recover` 时，带与不带 `?hl=en` 打开该未完成会话 URL 均被 Gemini 跳转至 `/app`，`recover-chat.mjs` 正确返回 `needs_review / chat_inaccessible_or_redirected`（绝不误报“已删除”） |
| **O3** 生产 `batch` 执行器（3 单元、`--concurrency 2`） | `Helium`, 自动清理 | 🟡 验证了锁与防重派，并发完成待复测 | `batch plan`（`dispatched: false`, `mutex_sum: 3`）、`batch run` 获取 `runner.lock` 并仅派发 pilot `u01`；`u01` 点击后 60s 未观测到 URL（`chat_url_not_observed`），严格转 `send_unknown`、`u02`/`u03` 保持 `prepared`、零重派。*后续 R3 诊断已修复 `selectRecoveryTab` 调用签名、`pilot_unresolved` 与 `--allow-pending-url`，详情见 [BENCHMARK-R3-v1.9.3.md](BENCHMARK-R3-v1.9.3.md)* |

## 四、尚未完成 / 暂缓验证项（如实单列）

1. **R3 在线 1/2/3/4 路并发对照**：2026-12-25 16:27–16:37 复测窗口内，`Helium High` 与 `Neon High` 即使发送最简 `"Say hi"` / `"Reply with OK"` 亦停留于 `uq: 1, mr: 0, stop: true, path: "/app"`（未见 `StreamGenerate` 请求），已按熔断纪律停止并记录于 [BENCHMARK-R3-v1.9.3.md](BENCHMARK-R3-v1.9.3.md)；生产默认并发维持 `1`。
2. **R3 大规模 11 批并发对照（1 / 2 / 3 / 4 路）与自适应调优**：尚未启动，维持默认并发 `1`。
3. **7 天真实日常任务观察**：部署后需按台账统计首次提取成功率、就绪到落盘 P95、重复派单数与实际 AGY 消耗。
4. **Gemini 历史残留旧对话**：按安全红线未执行任何自动清扫，需用户自行按需手动删除。
5. **外部二进制升级**：`gemlatch.exe` 维持 `0.7.2`，未升级、未换隧道。

## 五、脱敏检查与回退说明

- 已对本次全部改动与新增文件执行脱敏检查（不含真实邮箱、密钥/token、ngrok 域名、本机用户名路径或原始对话正文）。
- 如需代码回滚，可执行：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File E:\agy\agy-kit\install.ps1 -RollbackInstall`（仅还原受管程序、规则与清单，保留 `config.json`、任务账本与笔记）。

## 六、`v1.9.3.1` 热修补充验收（2026-12-25）

| 验收项 | 结果 | 关键证据 |
|---|---|---|
| `tests/v1931-progress-and-mode.mjs`（T01–T10） | ✅ 10/10 通过 | 覆盖 GPT 3.1 四行空壳/标题模拟表、80s 首字软检/双预算分离、等长改写与 A↔B 防振荡、无 Stop 一次性完成与代码块复制排除、`detector_mismatch` / `probe_unavailable`、延迟绑定/回首页/串单、异步提交与观测解耦（T08）、`minimized` 独立契约与 MCP 禁暴露（T09） |
| `plugins/token-guard/scripts/hook.mjs` UTF-8 BOM 修复 | ✅ 通过 | 修复 PS 5.1 管道带 BOM UTF-8（`EF BB BF`）导致 `JSON.parse` 静默返回 `{}` |
| 双 Shell `tests/check.ps1`（PS 5.1 + pwsh 7） | ✅ 双 Shell 全绿（exit 0） | `CHECK_PS1_BOM=EF BB BF`、PS 5.1 与 pwsh 7 全部退出 `0`（含 `v192` 10/10、`v193` 12/12、`v1931` 10/10） |
| 本机 `-StrictBundle -SyncGlobalRules` 部署 | ✅ 生效一致 | `套件就绪=是(v1.9.3.1)`、`漂移=0`、`8/8 L5`、`GEMINI.md=10,907` 字节 |
| 离线 `minimized` 5+5 焦点实测 | ⚠️ 已按红线停用 | 冷启动 `5/5` 零抢焦点；复用第 1 次 `/json/new` 触发 **1 次抢焦点（843ms）** → 默认抛 `minimized_mode_disabled_focus_stolen` |
| 实机单条 `d01`（`headless`, `Helium High`, `--keep-chat`） | ✅ 1/1 通过 | `first_text_ms=16,269`、`last_text_ms=91,127`、`elapsed_ms=101,761`、`out_chars=390`、首次提取 `1/1`、`ready_to_verified_ms=288ms`、`poll_gap_ms={p50:1011, max:1078, samples:90}`（详细数据见 [BENCHMARK-R3-v1.9.3.md](BENCHMARK-R3-v1.9.3.md)） |
| `thinking-overlay` 修复（提交 `599a6c5` + `T11`） | ✅ 双 Shell 全绿 | 排除 `<thinking-overlay>` 与角色播报节点，优先限定 `<model-response-content>`；PS 5.1 / pwsh 7 `tests/check.ps1` 均 exit `0`，`v1931` 11/11 通过，本机已 `-StrictBundle` 同步（`漂移=0`、`8/8 L5`） |
| R3 入场门（`d02` + `l01` 长文） | ✅ 2/2 证实可用（`l01` 零重发恢复） | `d02` 修复后精确反映真实思考：`first_text_ms=134,838`、`last_text_ms=136,877`（吐字 `2.04s`）、`cleanup="ok"`；`l01` 撞 180s 后只读恢复 **2,298 字符**（3 标题 + LaTeX 公式 + 表格 + 2 闭合代码围栏，`ready_to_extract_ms=442ms`） |
| R3 正式 `c=1`（5 单元，`first=300s / stall=120s`） | 🟡 3/5 触发保护停机 | `u01/u02/u03` 均 `verified`（`first_text_ms=287s/121s/97s`，吐字 `2.04–3.09s`，提取 `3/3`、`ready_to_verified_ms` Max `353ms`）；`u04` 撞 300s 后只读核实服务端已完成 `452` 字符；`u05` 升级 `escalated_shared:no_progress_timeout`（已严格停机，未升 `2/3/4` 路）；另有 `u02/u03` `cleanup_reason="NOT_FOUND"` 待后续优化 |

- **尚未验证项**：完整 R3 5 单元 `c=1` `5/5` 通关、`2/3/4` 路多轮轮换对照、以及 7 天真实日常任务观察；生产默认并发维持 `1`。
