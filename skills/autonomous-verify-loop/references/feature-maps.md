# 高频工作流 Feature Map（可观测终态与验证覆盖清单）

> 将每个高频工作流的「入口、必覆盖点、可观测终态、机械验收命令、自动修复路径、显式跳过边界」写死成检索表，消除临场盲摸和「只测最方便入口就报完成」。

---

## 1. 课程冲刺与学习包（`study-pack` / `daily-study-pack` / `zero-base-motivation-explainer`）

- **典型目录**：`<项目根>/D<n>-<月.日>/`
- **必覆盖集合**：
  - 根目录总纲 / 速查卡 + 每日固定 `1-今日计划`、`2-<主题>讲义`、`3-今日习题与作业`、`4-今日作业详解与习题答案`（严禁出现 `0-先看这页`）；
  - 当天学校作业完整原题、配图、零基础讲解、标准解答全内置在当天文件夹；
  - 改版或裁剪范围时，对照旧版/考纲确保必考知识点与动机链条零缩水、零丢题。
- **可观测终态**：
  1. `auto-verify.mjs study --dir "<目录>" [--manifest "<清单.json>"] [--baseline "<旧版>"]` 返回 `exit 0`；
  2. 浏览器无头导出 PDF 后，经 PyMuPDF 真实页树解析通过，且 `page-qa.mjs <预览图目录> scan` + `flash` 子代理视觉抽检无公式乱码、缺图、裁切或空白页。
- **失败自修复路径**：
  - 命中基线丢标题/节掏空/缩水 → 核对旧版补回漏删考点，或确认属明确不考项后经外部 `--allow-exemptions` 策略记录；
  - 缺图/公式未闭合/PDF 损坏 → 修复路径或补全 `$$`，重新导出 PDF 并仅复检变化页。
- **显式跳过（Manual）**：
  - 未写入任何本地材料的口头考纲变更；
  - 纸质照片字迹严重模糊无法辨认的题号（必须问，不许猜）。

---

## 2. `agy-kit` / 个人插件与 Skill 开发发布

- **典型目录**：`<agy-kit 仓库根>`、`~/.gemini/config/{skills,plugins,scripts}/`
- **必覆盖集合**：
  - 源码改动 + 双 Shell 回归测试（`powershell.exe` + `pwsh.exe` 运行 `tests/check.ps1` 或 `scripts/agy-regress.mjs --run --release`）；
  - 脱敏检查（无私密路径、邮箱、代理端口、Token）；
  - 本地安装同步（`install.ps1`）与远端推送（`git commit` + `git push origin main`）；
  - L1–L5 真实生效核验（`agy-health.mjs --effective --pretty`）。
- **可观测终态**：
  1. `auto-verify.mjs ship preflight --repo "<仓库>" --expect-license mitnc` 返回 `exit 0`；
  2. `auto-verify.mjs ship verify-install --repo "<仓库>"` 返回 `exit 0`（受管文件哈希 100% 一致）；
  3. `auto-verify.mjs ship verify-remote --repo "<仓库>"` 返回 `exit 0`（实时 `ls-remote` 一致且 `behind=0`）。
- **失败自修复路径**：
  - 哈希漂移 → 运行 `install.ps1` 并重跑 `ship verify-install`；
  - 回归失败 → 定位修复后先重跑受影响用例，再跑双 Shell 完整回归。
- **显式跳过（Manual）**：
  - 新增 MCP Server 需重启客户端或新开窗口完成加载。

---

## 3. 长稿派单与 Gemini Desktop 文件夹接力（`gemlatch-web`）

- **典型目录**：非 C 盘独立非隐藏目录（如 `<独立接力目录>`）
- **必覆盖集合**：
  - 路由前核验 `relay doctor` + `host ensure`（离线用 `IsDaemon: true` 启动）；
  - 查 `ui.noFocus` / `ui.noPopup` 免打扰偏好；
  - 公式多自动走 `--raw-spec` + `--dry-run` 预演；
  - 发送后进入只读等待与 `collect --hosted <id>` 双层回写校验。
- **可观测终态**：
  1. `relay doctor` 健康且目录不在 C 盘；
  2. `collect --hosted <id>` 返回回写成功，按 `windowAudit` 如实报告窗口行为；
  3. 回写后的正文通过下游内容校验（如 `auto-verify.mjs study`）。
- **失败自修复路径**：
  - 中断/超时/`observer_lost` → 仅执行一次只读 `host await --job <原ID>` 或 `status` 对账，**严禁重复发单**。
- **显式跳过（Manual）**：
  - 首次在桌面端手工挂载授权接力目录、账号登录或二次验证。

---

## 4. Windows 换盘迁移与系统诊断

- **必覆盖集合**：
  - 一上来先跑全量只读交叉扫描：`diagnose.ps1 -Hours 6 -Redact` + `auto-verify.mjs pc-migrate`；
  - 快捷方式实测 `TargetPath`、`WorkingDirectory` 与 `Arguments` 盘符，区分 `broken` 与 `unknown_access`；
  - 用 `--since <ISO>` 与 `--save-snapshot` / `--baseline-snapshot` 隔离迁移前历史崩溃与原有断链。
- **显式跳过（Manual）**：
  - 硬件检测（如 MemTest86 U 盘引导）、BIOS 调节、插拔硬件、UAC 提权及最终删除用户文件确认。

---

## 5. 本地助眠 / 背诵长音频产线

- **必覆盖集合**：
  - 完整解码无损（`ffmpeg -xerror`）、非全静音（`mean >= -55dB`）；
  - 按 `sleep`(15s) / `lecture`(6.5s) 分档提示长静默与削波风险；
  - 配合本地 ASR 转写（`.srt`/`.vtt`/`.txt`）抓相邻连读重复并给出精确时间戳。
- **显式跳过（Manual）**：
  - 最终音色情绪主观抽听。

---

## 6. UI / 插件界面改造与环境卫生

- **UI 验收**：通过 `browser` 子代理或 `chrome-devtools` 核验控制台 0 报错与元素无重叠（≥3 张截图走 `page-qa.mjs` + `flash`）。
- **跨模型盲审**：高风险架构/规则变更或顽固故障，经 `codex_consult` 独立盲审，再以 `agy-work.mjs review verify` 与本地实测回执对账。
- **环境卫生**：`auto-verify.mjs hygiene` 委托 `agy-health.mjs --effective` 检查配置预算、C 盘空间与接力目录位置。
