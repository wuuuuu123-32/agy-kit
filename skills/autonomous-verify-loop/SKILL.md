---
name: autonomous-verify-loop
description: Agent 自主执行、机械验证、定向修复与重验闭环协议（五层约束 + 结构化回执 + fail-closed 校验）。当需要让 Agent 自主完成交付并自证质量、改造易返工工作流、执行交付前机械验收（学习包/代码分阶段发布/长音频/系统迁移差异/环境卫生）、或为新 Skill/脚本做对抗评测时启用。
---

# autonomous-verify-loop（自主执行与机械验证闭环 v2.1）

## 核心原则（五层约束由强到弱 + 结构化验证回执）

不要靠在 `GEMINI.md` 里反复堆砌自然语言叮嘱来管住 Agent——文本规范（L5）必然遗忘漂移。每次出现需要人类返工或纠错的问题，必须按**自下而上硬化**原则下沉到更高约束层，并用**绑定产物哈希与策略指纹的结构化回执（`receipts.mjs`）**打通校验器与门禁：

| 层级 | 约束载体 | 硬度 | 本机对应实现 |
|---|---|---|---|
| **L1 任务范围、交付清单与回执** | 先立清单、回执绑定 `target + policyDigest + inputDigest`、明确授权阶段 | 最硬 | `--manifest`、`receipts.mjs`、日期自包含目录 `D<n>-<月.日>/1..4`、独立接力目录 |
| **L2 确定性脚本与回执门禁** | 机械失败（`exit 1`）与环境异常（`exit 2`）分离，**严格 fail-closed** | 硬门禁 | `scripts/auto-verify.mjs`、`study-check.mjs`、`verify_html.py`、`page-qa.mjs`、`agy-health.mjs`、`quality-gate` Stop Hook |
| **L3 跨模型盲审** | 针对高风险架构/规则改动/顽固错误用独立模型挑刺 | 半硬 | `codex_consult`（按需触发，并用 `agy-work review verify` 映射本地实测证据） |
| **L4 技能与 Feature Map** | 覆盖清单、可观测终态、修复路径与显式跳过口径 | 中 | 本 Skill + `references/feature-maps.md` + 各业务 Skill |
| **L5 自然语言规则** | 偏好与底线提示（常驻 `GEMINI.md` 严守 `<15 KB`） | 最软 | `GEMINI.md` |

---

## 统一退出码语义（严禁混用）

| 退出码 | 状态 | 含义与自动动作 |
|---|---|---|
| `0` | `passed` | 全部硬门禁通过（启发式线索记在 `warnings`，不阻断），写入通过回执 |
| `1` | `failed` | 检出明确产物/结构/内容回退缺陷 → 允许在预算内定向修复并重验 |
| `2` | `env_error` | 缺依赖（如缺 `ffmpeg`/PDF 解析器）、参数错误、无 upstream/远端不可达、校验中文件被改 → **绝不盲目改产物或死循环重试**，诚实上报环境卡点 |

---

## 标准五步闭环：执行 → 机械验证 → 定向修复 → 重验 → 诚实交付证据

### 1. 先查 Feature Map 并确定交付清单
- 对照 [`references/feature-maps.md`](./references/feature-maps.md) 锁定覆盖集合、可观测终态与显式跳过边界；
- 多日学习包/大批量产出先固定交付清单（`--manifest`）与修改前基线路径（`--baseline`）；需要防止遗忘验证时可先 `register` 登记必需校验项。

### 2. 自主执行（绿/黄/红三区清晰）
- 对照 [`references/human-boundary.md`](./references/human-boundary.md)：绿区小事直接做完不反问；黄区自主做完并附校验回执；红区（删用户文件/改注册表/付费登录/目标取舍）停下请人拍板。

### 3. 跑真实机械验证（自动写结构化回执；纯只读体检可加 `--no-receipt`）
统一入口：`node "$HOME/.gemini/config/skills/autonomous-verify-loop/scripts/auto-verify.mjs" <子命令> [参数]`

| 场景 | 机械校验命令 | 硬门禁（exit 1）vs 软线索（warn） |
|---|---|---|
| **学习包 / 讲义** | `auto-verify.mjs study --dir "<目录>" [--manifest <清单.json>] [--baseline <旧版>] [--allow-exemptions <外部策略.json>]` | **硬门禁**：零匹配、清单缺天/缺槽/缺题号、禁 `0-先看这页`、真实 PDF 解析失败（PyMuPDF）、公式 `$$` 未闭合、缺图、模板占位符、基线同路径/丢标题/节掏空/缩水 >25%（正文内联豁免无效，仅认外部策略文件）。**软线索**：跳步词、动机密度、碎分钟格、跨日引用 |
| **代码分阶段发布** | `auto-verify.mjs ship preflight\|verify-install\|verify-remote --repo "<仓库>" [--expect-license mitnc]` | **分三阶段绝不混查**：`preflight`（标准 MITNC 条款 + `GEMINI.md` 15000/24000 字节预算 + 工作区状态）；`verify-install`（CRLF/LF 归一化后的受管文件哈希 + 验证/门禁组件完整性）；`verify-remote`（`git ls-remote` 实时比对完整 SHA 且 `behind==0`，断网/无 upstream 返 `exit 2`） |
| **长音频 / 背诵音频** | `auto-verify.mjs audio --file "<音频>" [--transcript <srt/vtt/txt>] [--profile sleep\|lecture]` | **硬门禁**：缺 `ffmpeg` 返 `exit 2`；完整解码报错、缺音轨、全静音（<-55dB）返 `exit 1`。**软线索**：按 `sleep`(15s)/`lecture`(6.5s) 分档报长停顿、削波风险、解析真实 SRT/VTT 字幕后的连读重复时间戳（加 `--strict-dedup` 才升硬阻断） |
| **换盘迁移 / 系统诊断** | `auto-verify.mjs pc-migrate [--save-snapshot <f>] [--baseline-snapshot <f>] [--since <ISO>]` | 纯只读；`-LiteralPath` 实测快捷方式 `TargetPath` + `WorkingDirectory` + `Arguments` 盘符，区分 `broken` 与 `unknown_access`（UNC/特殊 Shell/无权限）；支持迁移前后快照 diff 与 `--since` 隔离历史旧崩溃 |
| **AGY 环境卫生** | `auto-verify.mjs hygiene` | 薄适配委托 `agy-health.mjs --effective` + 接力避 C 盘与 C 盘空间检查；中性汇报 0 轮子会话，不误判为垃圾 |
| **任务验收登记** | `auto-verify.mjs register --checker <c> --target <path> [--task <id>]` / `clear-task --task <id>` | 登记当前任务的必需验收目标，确保零回执任务也能被 `quality-gate` 捕获 |

### 4. 定向修复与有界重验
- `exit 1` 时按 `hardFailures` 精确定位修复并重跑同一命令直到 `exit 0`（文字/代码最多自修 **2 轮**、视觉截图 QA 最多 **1 轮**）；`quality-gate` Stop Hook 仅基于结构化回执工作，每条失败/失效 `runId` 全会话最多提醒 1 次，且在 `AGY_QUALITY_GATE_MODE=observe` 下仅记录不续跑。
- 绝不在正文里塞 `verify:shrink-ok` 绕过基线，绝不对 `exit 2` 环境缺失盲目改产物。

### 5. 诚实交付回执
固定三段汇报：**已机械证实（Proof，附命令与退出码）**、**软警告/显式跳过（Skipped / Manual）**、**残余风险与红区待决项**。

## 扩展协议（Helium R1）

### A. verify-this 三态对照验证（优化与性能声明专用）
任何重要优化声明须先改写为可证伪条件：**待验证声明 / 前提条件 / 测量指标 / 通过阈值 / baseline / treatment / 质量保护 / 原始证据 / 最终裁决**。
配对入口：`node scripts/bench/agy-pairs.mjs <pairs.json> --criteria <criteria.json>`（保持旧版无 `--criteria` 调用兼容；`quotaSaved` 无法确定时始终保留 `null`）。
H2 的两侧各提供实测 `modelTurns` 和 `qcMismatch`，至少 3 对。用 `"thresholds":{"modelTurns":{"minSavedEach":1}}` 检验每对至少少一次往返。工具调用数、进程数、模型记录 n 均不能代填。缺真实样本保留 INCONCLUSIVE。
最终裁决只允许三选一，**严禁把 `compare` 直接等价为 `VERIFIED`**：
- **`VERIFIED`**：证据完整、样本达标、`violations/zeroDelivery/reworkUp/fewerUnits == 0`、`qc.mismatch == 0` 且全部预设阈值达成。
- **`NOT VERIFIED`**：证据充分但未达阈值，或已证实出现质量、安全或返工回归。
- **`INCONCLUSIVE`**：证据不足、样本不足、快照不一致或无法可靠归因。已确认零交付按质量失败判 NOT VERIFIED。
旧状态语义映射：`pass`/`fail`/`insufficient` 与 `compare`/`insufficient`/`review` 保持内部兼容，但外部优化结论一律以三态裁决为准。

### B. Advisor 有界跨模型审查（仅 3 个节点触发）
顾问只读裁决、不改文件、不执行外部操作；严格走 `codex_collab`（稳定 `agySessionKey` + `requestId`，保留现有用户绑定，状态未知先 `recover` 不重发，未授权不发送）：
1. **重大或不可逆决策前**：涉及重大架构、数据迁移、删除、权限边界变更，须先有具体候选方案再请求裁决。
2. **卡死时**：同一根因修复 2 次仍失败，或正准备用无依据 `retry`、`sleep`、宽泛 `try-except`、跳过测试、降低验收条件或绕开已有保护糊弄过去。
3. **宣称完成前**：仅在用户已授权 Advisor 且修改逻辑或多文件时做 1 次最终候选只读复核；普通文案和小型机械修改不强制调用。
成本上限：普通任务建议最多 2 次独立咨询，重大任务 3 节点各 1 次；回复须经 `review verify` 映射本地实测证据才可采信。

### C. 五步精简法（仅优化/架构/流程改造任务启用）
严格按顺序执行：**① 质疑需求**（谁提出、为何需要、现有能力是否足够）→ **② 删除**（重复步骤/规则/无价值验证）→ **③ 优化** → **④ 加速**（仅针对已测瓶颈）→ **⑤ 自动化**（仅稳定重复边界明确项）。此类任务收尾简要说明质疑了哪条需求、删除了什么、保留了哪些保护及自动化依据；普通日常任务不强制输出五步报告。
