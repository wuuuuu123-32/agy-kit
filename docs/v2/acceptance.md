# agy-kit v2.0.0 验收与进度账本

> 参考基线：`8f8dcfd10e796c29b7907d7cf45db5f64e278cf3`（v1.9.6）
> 基线副本：`%TEMP%\agy-kit-v196-baseline`（257 文件，完整导出校验）
> 环境版本：Node `v24.21.0`｜Windows PowerShell `5.1.26100.10248`｜PowerShell `7.7.1`
> 当前状态：v2.0.0 已完成一次正式本机部署（`install_id: 2d3d03051ab548a8897f25b6a718944c`，160 受管文件 100% 一致）并提交推送 `origin/main`。

## 一、开发前基线实测

| 指标 | v1.9.6 基线实测 | 备注 |
|---|---|---|
| 受管清单 | `release=v1.9.6`, `checked=149`, `missing=0`, `drifted=0`, `skipped=0` | `agy-health.mjs --effective --short` |
| 模块使用 | `modules: 8/8/8` | 插件 9 个单独计数 |
| 交接参考测试 | `14/14` 通过（169.4 ms） | `node --test E:\Codex\agy-kit-v2-handoff\reference\core.test.mjs` |
| 交接参考基准（50/500/5000 项） | `50: oldFound=true (8.371/11.144ms) vs index (1.767/2.157ms)`；`500: oldFound=false (8.147/10.273ms) vs index (3.092/3.472ms)`；`5000: oldFound=false (12.126/13.054ms) vs index (16.656/17.870ms)` | 复现 500/5000 项下旧控制中心漏报最早待取回项 |

## 二、工作包进度

| 顺序 | 工作包 | 状态 | 实现路径 | 验证与备注 |
|---|---|---|---|---|
| 0 | 固定基线、版本单源与验收文档 | 已完成 | `scripts/core/version.json`, `scripts/core/digest.mjs`, `docs/v2/acceptance.md` | 基线副本已导出，参考基准已复现 |
| 1 | 工作区、分支、任务身份、写入与清理 | 已完成 | `scripts/work/scope.mjs`, `index-query.mjs`, `maintenance.mjs`, `tasks.mjs`, `continuity.mjs`, `evidence.mjs`, `reconcile.mjs` | `tests/v2-contracts.mjs` I01–I06 全过 |
| 2 | 项目总览、序号选择、深度核实与 `agy-map --brief` | 已完成 | `scripts/cli/args.mjs`, `scripts/agy-work.mjs`, `scripts/work/snapshot.mjs`, `scripts/agy-map.mjs` | Q01–Q05 全过 |
| 3 | 部署证据、健康检查、通知静默与外单拆分 | 已完成 | `scripts/health/{adoption,manifest}.mjs`, `scripts/agy-health.mjs`, `plugins/mailbox-notify/scripts/{notice-policy,digest}.mjs`, `gemlatch-web/cli/receipt.mjs`, `gemlatch-web/relay/meta.mjs` | H01–H02、N01–N02 全过 |
| 4 | 安装清单、文档导航、规则技能与变更选测 | 已完成 | `install.ps1`, `scripts/agy-regress.mjs`, `skills/agy-workflow/SKILL.md`, `rules/GEMINI.example.md`, `docs/` | P03、R01、相对链接与规则 <15KB 全过 |
| 5 | 生产测试、双 Shell 回归、性能对照与升级回退 | 已完成 | `tests/v2-contracts.mjs`, `tests/v2-links.mjs`, `tests/v2-bench.mjs`, `tests/v2-upgrade-rollback.ps1` | 1–305 行双 Shell 全绿；修复 `args.mjs` 布尔校验后尾段 130/130 全绿；双 Shell 升级回退全绿 |
| 6 | 汇总 v2.0.0 统一部署与推送 | 已完成 | 本机 `~/.gemini/config` + `origin/main` | 备份目录 `C:\Users\123\.gemini\config\.state\release-backups\20261228-124824-233`；`ship verify-install` PASS（160/160） |

## 三、必交契约验收矩阵

| 编号 | 状态 | 验证入口与证据 | 遗留/说明 |
|---|---|---|---|
| I01 | 通过 | `tests/v2-contracts.mjs`（跨项目 `inspect`/`update` 拒绝，缺 `--workspace` 返 `SCOPE_REQUIRED`，`export` 分页完整 56 项） | — |
| I02 | 通过 | `tests/v2-contracts.mjs`（非 Git 确认、矛盾 key 拒绝、空 repo 报 `no_commits`/`GIT_UNVERIFIED`、detached HEAD 保留短码与完整 hash） | — |
| I03 | 通过 | `tests/v2-contracts.mjs`（损坏库只读保护、`LEGACY_REVIEW_REQUIRED`、`HEAD_CHANGED` → `RECHECK`） | — |
| I04 | 通过 | `tests/v2-contracts.mjs`（有效租约阻止 `update` 绕过，跨范围 `operationId` 报 `OPERATION_CONFLICT`） | — |
| I05 | 通过 | `tests/v2-contracts.mjs`（`purge` 拒未知参数/负值/按编号，`clear` 裸调用拒 `CONFIRMATION_REQUIRED`） | — |
| I06 | 通过 | `tests/v2-contracts.mjs`（未授权拒绝、变更报 `PLAN_CHANGED`、`VACUUM INTO` 备份通过 `integrity_check`） | — |
| Q01 | 通过 | `tests/v2-contracts.mjs` & `tests/v2-bench.mjs`（50/500/5000 项最老待取回项全部可见且置顶） | — |
| Q02 | 通过 | `tests/v2-contracts.mjs`（非法旧 ID 标 `selectable: false` 不吞整页，超长标题按 Unicode 裁剪） | — |
| Q03 | 通过 | `tests/v2-contracts.mjs`（`snapshot select` 有效重验返续作卡，修订变化返 `VIEW_CHANGED` 与新页） | — |
| Q04 | 通过 | `tests/v2-contracts.mjs`（`createRequestObserver` 去重、越界返 `unknown`、`observationCache` 失败不缓存） | — |
| Q05 | 通过 | `tests/v2-contracts.mjs`（`agy-map --brief` 非 Git 安全降级、混合暂存/未暂存/未跟踪分列、普通项目不跑 agy-kit 测试） | — |
| H01 | 通过 | `tests/v2-contracts.mjs`（严格按 `moduleId`/`installId`/`buildId`/`callId` 配对 `invoke`+`result`，隔离旧批次/测试/帮助） | — |
| H02 | 通过 | `tests/v2-contracts.mjs` & `tests/v2-upgrade-rollback.ps1`（旧清单标 `legacy_unverified`，新清单 `verified_batch`） | — |
| N01 | 通过 | `tests/v2-contracts.mjs`（跨源故障归一、`deliverNoticeOnce` 失败不消耗去重、观察模式不消耗、`digest.mjs` 未知异常保持 `review` 防重复发信） | — |
| N02 | 通过 | `tests/v2-contracts.mjs`（`formatShortReceipt` 与 `sanitizeDetail` 保留 `never_redispatch`/`can_recover`/`truncated`） | — |
| P01 | 通过 | `tests/v2-upgrade-rollback.ps1`（PS 5.1 与 PWSH 7 双端均通过：v1.9.6 149 文件 → DryRun +11/~11 → v2.0.0 160 文件 → 回退还原 11/移除 11 → 幂等二次安装，`SkipPlugins`/`SkipGemlatch` 冒烟） | — |
| P02 | 通过 | `tests/check.ps1` 双 Shell 均通过 `tests/installed-mcp.mjs` 与 Hook BOM/空输入契约 | — |
| P03 | 通过 | `tests/v2-contracts.mjs` & `tests/v2-links.mjs`（`--help` 零副作用，核心文档相对链接零死链，规则与 `AGENTS.md` < 15 KB） | — |
| R01 | 通过 | `tests/v2-contracts.mjs`（多文件去重路由、文档组、未知/共享/`--release` 全量） | — |

## 四、性能与体验对照（30 对交替冷进程 CLI 实测）

测试命令：`AGY_V2_PAIRS=30 node tests/v2-bench.mjs`（基线 `v1.9.6` 为 `control-center --short` + `show --short` 两次冷启动；`v2.0.0` 为单次 `snapshot inbox --short`）。

| 项目内任务数 | v1.9.6 P50 / P95 | v2.0.0 P50 / P95 | P50 耗时变化（目标 -40%） | 平均 UTF-8 字节（目标 -30%） | 最早待取回可见性 |
|---:|---:|---:|---:|---:|---|
| 50 | `208.65 / 216.81 ms` | `88.30 / 93.06 ms` | **-57.7%** | `1680 B → 1203 B`（**-28.4%**） | 两者均可见 |
| 500 | `214.45 / 220.12 ms` | `91.93 / 97.01 ms` | **-57.1%** | `1728 B → 1217 B`（**-29.6%**） | **仅 v2 可见** |
| 5,000 | `225.82 / 353.02 ms` | `104.77 / 156.26 ms` | **-53.6%** | `1747 B → 1231 B`（**-29.5%**） | **仅 v2 可见** |

- **关键优化说明**：`scripts/work/scope.mjs` 新增 `hasGitMarkerUpward` 检查——当无 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_CEILING_DIRECTORIES` 且沿祖先目录均无 `.git` 时直接零子进程确认 `non_git_confirmed`，省去每次约 40–50 ms 的 `git.exe` 冷启动；有 `.git` 标记时仍执行完整 `git rev-parse` 探测。
- **字节差说明**：平均字节降幅为 `-28.4%` 至 `-29.6%`（略低于 `-30%` 代理目标 0.4–1.6 个百分点），原因在于 v2 完整保留了每条记录的 `ordinal`、`taskId`、`revision`、`updatedAt`、`title`、`group`、`action`、`needsCollection`、`state` 与防过期 `viewId`，未通过省略风险或序号凑指标。此处为离线 CLI 字节代理值，不代表实际模型 Token。
- **通知去重仿真**：10 条混合事件流（1 首次阻塞 + 4 跨源重复 + 1 复发 + 4 成功合并）→ 即时送达 2 条（首次+复发无漏报）、摘要合并 1 条、跳过重复 7 条，**重复通知减少 70%**。
- **未测项**：模型往返轮次（需授权在线真实会话对比，离线不推算）、真实网页/桌面在线端到端派单（严格遵循不以测试名义发真实作业）。
