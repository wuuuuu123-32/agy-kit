# agy-kit v1.9.0 验收记录（纯聚焦 AGY）

> 日期：2026-12-24
> 范围：完成 [UPDATE-PLAN-v1.9.0.md](./UPDATE-PLAN-v1.9.0.md) 全部六项优化（Step ①–⑥），**零 DSH 改动、零外部 npm 依赖、零前台抢焦点**。

## 一、六项优化交付清单

| 顺序 | 编号 | 内容 | 核心文件 | 回归测试 | 状态 |
|---:|---|---|---|---|---|
| ① | A6 | L1–L5 实际生效核验 + 受管规则区块增量同步/备份/回滚 | `scripts/agy-health.mjs`、`install.ps1`、`rules/GEMINI.example.md` | `tests/v190-step1.mjs`（2/2 PASS） | ✅ 已部署推送（`c6b0617`） |
| ② | A4 | 移除默认 `Page.bringToFront` + 归属证据链基础防误删 | `gemlatch-web/extract-last-reply.mjs`、`cleanup-chat.mjs`、`run-gemlatch.ps1` | `tests/v190-step2.mjs`（4/4 PASS） | ✅ 已部署推送（`2ff5dda`） |
| ③ | A1 | 缓存感知保模（明确区分检测/建议/控制）+ 看板并行工具匹配与切模归因 | `plugins/token-guard/scripts/hook.mjs`、`scripts/bench/agy-dashboard.cjs` | `tests/v190-step3.mjs`（2/2 PASS） | ✅ 已完成 |
| ④ | A2 | 智能大文件流式读取（5 模式 + `--if-unchanged` + 安全边界） | `scripts/agy-read.mjs`、`install.ps1`、`rules/GEMINI.example.md` | `tests/v190-step4.mjs`（3/3 PASS） | ✅ 已完成 |
| ⑤ | A3 | 消除 `-EncodedCommand` 上限，改为 UTF-8 BOM 临时脚本 + 持续流式落盘 + 失败分类（禁自动重跑） | `scripts/agy-run.ps1` | `tests/v190-step5.mjs`（3/3 PASS） | ✅ 已完成 |
| ⑥ | A5 | 统一四处 ngrok 与网关健康检查及原因码 | `gemlatch-web/handoff.mjs`、`ensure-gemlatch.ps1`、`run-gemlatch.ps1`、`run-swarm.ps1` | `tests/v190-step6.mjs`（28 断言 100% 一致） | ✅ 已完成 |

> 附带修复（同日已提交 `43382c0`）：`mailbox-notify` 汇总模式（`smartDigest`）不再硬编码 `cleanupOld: false`，恢复发送前自动清理旧 `[agy-notify]` 邮件并在主题与正文附带任务标题。

## 二、实测指标对比

| 指标 | 优化前基线 | v1.9.0 实测 | 目标线 | 结论 |
|---|---:|---:|---:|---|
| 工具返回匹配覆盖率（近 7 天 97 份日志） | `28.75%` | **`99.92%`（2,585 / 2,587）** | `≥60%` | ✅ 达成 |
| 大文件读取 Token 节省（`scripts/agy-health.mjs`，50,835 字符） | 全量读取 | `outline` 1,245 字符（**节省 97.6%**）；二次 `--if-unchanged` 89 字符 | `≥50%` | ✅ 达成 |
| 高上下文同模型缓存失效率（`≥80K` / `<120s`） | `0.72%` | `0.85%`（8 / 945） | `≤1%` | ✅ 当前基线达标，一周后复查 |
| 高上下文切模缓存失效率（`≥80K` / `<120s`） | `40.34%` | `48.00%`（36 / 75；归因：`mid_turn_auto_or_routing=67`、`new_user_turn=8`、`after_delegation=0`） | `≤20%` | ⏳ 上线一周后复查 |
| 安装后缺少必要规则 | 待测 | **`0`** | `0` | ✅ 达成 |
| 本地全局规则体积（`GEMINI.md`） | `8.96 KB` | **`9.16 KB`（9,381 bytes）** | `<15 KB` | ✅ 达成 |
| 新增外部 npm 运行时依赖 | `0` | **`0`** | `0` | ✅ 达成 |
| `agy-run.ps1` 超长命令与流式测试 | `-EncodedCommand`（32,767 上限） | PS 5.1 与 pwsh 7 均通过 `>42K` 字符、`5,050` 行流式输出、中文 UTF-8、`exit_code`/`launch_failed`/`timeout` 分类；且 PS 5.1 直包全量 `tests/check.ps1` 返回 `status=ok`（161 行无丢行） | 全部通过 | ✅ 达成 |
| 四处 ngrok 健康检查一致性 | 不一致 | 7 种 mock 用例 × 4 处实现（`handoff.mjs` / `ensure-gemlatch.ps1` / `run-gemlatch.ps1` / `run-swarm.ps1`）100% 一致 | 100% 一致 | ✅ 达成 |
| 双 Shell 全量回归（`tests/check.ps1`） | — | `PS51_WRAPPED_EXIT=0`、`PWSH7_EXIT=0`（全部 `fail 0`） | 全部通过 | ✅ 达成 |

## 三、本机实际生效核验（`agy-health.mjs --effective --pretty`）

- 汇总：`总计=8, 已安装=8, 已配置=8, 已加载=8, 已验证=8, 已使用=8, 缺规则=0, 待修复=0, 未安装=0`
- 全部 8 个模块与仓库源码 SHA-256 一致，`GEMINI.md` 受管区块已同步并保留用户自定义规则及备份文件。
- 说明：`agy_map_resume`、`agy_read`、`agy_run_brief` 等近 7 天命中记录包含本次安装后的真实离线冒烟调用；`token-guard` 仅提供**检测与建议**（`capabilityMode: detect_and_advise_only`），不虚称可强制锁定宿主模型路由。

## 四、单独列出的未实机验证 / 后续复查项

1. **上线一周后缓存失效率复查**：需积累真实日常使用一周后再运行 `agy-dashboard.cjs --html` 核验切模失效率是否降至 `≤20%`。
2. **真机 Gemini 网页端联调**：专用浏览器配置 `gemlatch-chrome-profile` 需用户手动运行 `auth-open --confirm-ui` 登录后，再执行真实网页单路/双路冒烟（本次严格保持零前台打扰，未自动唤起浏览器）。
3. **线上 SMTP 汇总邮件实收确认**：`mailbox-notify` 已在 mock 上游完成端到端测试并清理收件箱历史 18 封旧邮件，下次真实任务触发汇总时可在收件箱复核主题含任务名且旧通知已自动清理。
4. **下一批范围（`v1.9.1`）**：B1 GemLatch 0.8.0 兼容升级（保留 0.7.2 回滚、默认关闭 Web Lead）、B2 八道 Fail-Closed 会话生命周期治理、B3 模型身份核验（`requested_model` / `selected_model` / `response_model` / `verification_level`）与统一错误枚举。
