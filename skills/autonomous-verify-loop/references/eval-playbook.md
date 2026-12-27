# Skill 与自动化检查轻量评测手册（Eval Playbook）

> 把 Eval 当作 Agent 技能与检查机制的单元测试：在投入日常大任务前，先用隔离正反例 + 独立跨模型裁判证实它「真的管用，且真的拦得住坏结果」。

---

## 什么时候跑 Eval

1. 新增或修改核心 Skill（如 `autonomous-verify-loop`、`agy-workflow`、`gemlatch-web`）。
2. 新增或修改自动检查脚本或 Hook（`auto-verify.mjs`、`receipts.mjs`、`quality-gate`）。
3. 某类人工纠错反复出现 ≥ 2 次，将其下沉为新门禁之后。

---

## 三步轻量评测法

### 第 1 步：构造「正例 + 必败反例 + 护栏例」自动化回归
每条新规则至少覆盖 3 类用例：
1. **干净正例**：符合规范的输入 → 返回 `exit 0` / `{}`（零误报）。
2. **历史真实反例**：复现真实事故（零匹配、伪造标记的损坏 PDF、3MiB 中部单字节篡改、正文内联自豁免、弱检验覆盖强失败、验后 PowerShell 改文件、无 upstream / 落后远端、缺 ffmpeg 返 `exit 2`）→ 必须精准拦住。
3. **安全护栏例**：防死循环（`continuationActive: true`）、`USER_CANCELED`、跨任务不串扰（`nudgedRunIds`）、`token-guard` 高上下文礼让、急停开关（`AGY_QUALITY_GATE_DISABLE=1`）与只观察模式（`AGY_QUALITY_GATE_MODE=observe`）。

在 `agy-kit` 仓库根目录运行：
```powershell
node --test tests/autonomous-verify.mjs tests/quality-gate.mjs
```

### 第 2 步：盲测隔离执行（针对 Skill 行为）
在临时目录（使用中性目录名如 `scratch/run-a`，避免命名含 `eval` 提示被测 Agent 临时装乖）下发真实任务，核对 Agent 是否真实执行校验并修复问题。

### 第 3 步：跨模型独立裁判（防自我偏见）
对高风险改动或新规则，调用 `codex_consult(intent="blindReview")` 独立挑刺；改完后用原线程 `intent="followup", route="resume", reviewMode="verify"` 逐条复验，再用 `agy-work.mjs review verify` 将结论映射回本地实测证据。
