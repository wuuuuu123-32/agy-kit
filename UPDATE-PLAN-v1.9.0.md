# agy-kit v1.9.0 技术方案与验收标准（纯聚焦 AGY）

> 定位：**静默执行、额度优化与可靠性升级**。保留现有三条 Gemini 通道（`background` / `web` / `desktop`），暂不引入第四套执行后端；**完全聚焦 Antigravity (AGY) 本身，不涉及 DSH 适配或共享状态，维持 Desktop 自动操作冻结**。

## 一、实施顺序与分批交付

### v1.9.0（当前版本，六项核心优化）

| 顺序 | 编号 | 模块 | 优先级 | 核心内容 |
|---:|---|---|---|---|
| ① | A6 | 实际生效核验 + 规则增量部署 | 🔴 P0 | `agy-health.mjs --effective` 五级状态核验（L1~L5）+ `install.ps1` 受管规则区块（`AGY-KIT:BEGIN/END`）增量合并、备份与回滚 |
| ② | A4 | 零前台打扰 + 基础防误删 | 🔴 P0 | 移除 `extract-last-reply.mjs` / `cleanup-chat.mjs` 默认 `Page.bringToFront`；`Get-CdpChatIds` 查询失败或归属证据不足时一律禁止删除 |
| ③ | A1 | 缓存感知保模与归因统计 | 🔴 P0 | 明确区分**检测 / 建议 / 控制**三层（不虚称宿主可强制控模），追踪 `lastModel` / `warmModel` / `modelSwitchDrops` 并补充切模原因与标准化失效率统计 |
| ④ | A2 | 智能大文件读取 `scripts/agy-read.mjs` | 🔴 P0 | 零依赖流式大文件读取（`outline` / `symbol` / `search` / `range` / `diff` + `--if-unchanged`）、预算控制、歧义候选提示与路径防越界 |
| ⑤ | A3 | PS 5.1 长任务与日志可靠性 | 🟠 P1 | `scripts/agy-run.ps1` 改用受限 UTF-8 BOM 临时脚本消除 32,767 字符 `-EncodedCommand` 上限，持续流式写日志、精确区分失败类型且禁止自动重跑 |
| ⑥ | A5 | ngrok 统一健康检查 | 🟠 P1 | 统一 `ensure-gemlatch.ps1`、`run-gemlatch.ps1`、`run-swarm.ps1`、`handoff.mjs` 四处校验逻辑（公网域名、回环地址、端口、网关身份与必要能力） |

### v1.9.1（下一批独立交付）

| 顺序 | 编号 | 模块 | 优先级 | 核心内容 |
|---:|---|---|---|---|
| ⑦ | B1 | GemLatch 0.8.0 兼容升级 | 🟠 P1 | 并行安装验证并保留 0.7.2 回滚；按工具名能力检测替换硬编码；默认关闭 Web Lead 与验证缓存 |
| ⑧ | B2 | 会话生命周期治理 | 🟠 P1 | 普通会话跑完可选清理（不用网页临时对话防静默降级）；八道 Fail-Closed 防误删门槛、延迟删除、干跑先行、保留会话前缀重命名 |
| ⑨ | B3 | 模型身份核验与统一错误体系 | 🟡 P2 | 账本区分 `requested_model` / `selected_model` / `response_model` / `verification_level` / `model_mismatch`；标准化错误枚举与恢复策略 |

### 冻结预研（v1.10.0 候选）

- **Desktop 只读观察模式**：仅观察用户明确授权的交接目录（文件稳定性与回执校验），保持 `awaiting_user` 安全边界，禁止自动激活桌面窗口、点击发送或改写应用内部会话目录。

---

## 二、五级实际生效核验规范（`agy-health.mjs --effective`）

防止再次出现「代码已安装但规则未更新、或未实际触发却报已生效」，所有模块均按五级客观证据判定：

| 等级 | 名称 | 客观证据要求 |
|---|---|---|
| L1 | 已安装 | 目标文件存在；传入 `--repo-root` 时校验与仓库源码 SHA-256 一致 |
| L2 | 已配置 | `GEMINI.md` 含有效受管区块及对应模块规则指引；插件配置/环境变量有效 |
| L3 | 已加载 | 已在 `plugin.json` / `hooks.json` / `mcp_config.json` 有效注册且路径无损（钩子可查运行态 state 文件） |
| L4 | 已验证 | 本机只读静态检查或 `~/.gemini/config/.state/agy-effective-verify.json` 冒烟记录明确通过 |
| L5 | 已使用 | 近 N 天（默认 7 天）真实会话 `transcript.jsonl` 或任务台账存在实际调用记录 |

**关键状态约束**：
- 文件存在 ≠ 已生效；规则存在 ≠ 已调用；模拟测试通过 ≠ 真实使用。
- L1~L4 就绪但近 N 天无符合条件的真实任务时，标记为 `idle_no_eligible_tasks`，**不得误判为故障**。
- 尚未实现或未安装的模块（如 Step 4 前的 `agy_read`）必须诚实标为 `L0 / not_installed`。
- 已安装但缺少 `GEMINI.md` 规则指引的模块必须标为 `missing_rule`，在汇总 `gaps` 中显式列出。
- `L5` 输出同时保留 `recent_calls`、`success_count`、`fail_count`（不可可靠识别时填 `null`）、`last_used_at`。

---

## 三、标准化验收指标

| 指标 | 当前基线 | 目标线 | 验收时机 |
|---|---:|---:|---|
| 高上下文切模缓存失效率 | `40.34%` | `≤20%` | 上线一周后 `agy-dashboard` 复查（不阻塞代码提交） |
| 同模型高上下文缓存失效率 | `0.72%` | `≤1%` | 上线一周后 `agy-dashboard` 复查 |
| 工具返回匹配覆盖率 | `28.75%` | `≥60%` | A1 统计改进后验收 |
| 适用场景大文件读取 Token | 基准回放 | 降低 `≥50%` | A2 基准回放验收 |
| 后台任务前台抢焦点 | 待测 | `0` | A4 静态审计 + 真机冒烟 |
| 误删用户对话 / 重复派单 | 待测 | `0` | A4 + B2 Fail-Closed 单测 |
| 安装后缺少必要规则 | 待测 | `0` | A6 `agy-health --effective` |
| 新增外部 npm 运行时依赖 | `0` | `0` | 每次提交检查 |

---

## 四、明确不做清单（Non-goals）

1. 不接入 Cookie 导出和私有协议逆向后端（如 `Gemini-Web2API` 直连主力环境）。
2. 不引入多账号自动轮换或代理池。
3. 不强制开启非官方思考强度（如 `TASK_THINKING`）。
4. 不自动注册或接入公共第三方中转服务。
5. 不默认开启 GemLatch `Web Lead` 多层调度。
6. 不引入常驻 ConPTY 任意命令执行服务。
7. 不通过 UIA 自动激活个人窗口或 `Gemini.exe`。
8. 不自动删除无法证明归属的历史对话。
9. 不因发送超时或结果不明自动重派。
10. 不新增通配型高频热路径 Hook（`PreToolUse: "*"` / `PostToolUse: "*"`）。
11. 不为节省 Token 牺牲复杂任务质量。
12. 不增加外部 npm 运行时依赖。
13. 不涉及任何 DSH 适配、迁移或共享状态。
