# 从一次使用找到负责模块

[返回首页](../README.md) · [完整开发约定](../AGENTS.md) · [长期实验](../FUTURE-OPTIMIZATIONS.md)

## 先确定问题发生在哪一步

| 现象 | 先核对 | 实现和最小回归 |
| --- | --- | --- |
| 错参示例执行失败 | 对照真实返回的示例与操作要求，检查工作区是否必须为绝对路径。 | [分层帮助](../scripts/cli/help.mjs) → [参数解析](../scripts/cli/args.mjs) → [日常入口测试](../tests/daily-cli.mjs) |
| 记忆候选重复或漏项 | 检查项目范围、拒绝指纹及分块游标。用脱敏记录和 `updateIndex:false` 验证，不重扫私人记录。 | [增量发现](../scripts/work/memory-candidates.mjs) → [分类与存储](../scripts/work/proposal-common.mjs) → [提案](../scripts/work/proposals.mjs) → [隔离测试](../tests/memory-and-quota.mjs) |
| 协作请求未返回 | 先查原单和会话绑定，未确认终态时只回收结果。 | [协作规范](../plugins/tandem-codex/skills/tandem/SKILL.md) → [队列](../plugins/tandem-codex/scripts/bridge/review-queue.mjs) → [原对话测试](../tests/codex-origin-review.mjs) |
| 通知重复或结果未知 | 查看投递状态和占位归属，保留待复核状态。 | [通知策略](../plugins/mailbox-notify/scripts/notice-policy.mjs) → [去重与失败测试](../tests/v202-notice.mjs) |
| 性能数据无法裁决 | 核实各指标有效样本、QC 与交付单位。H6 用总耗时。 | [实验口径](v2/helium-benchmark.md) → [配对](../scripts/bench/agy-pairs.mjs) → [契约](../tests/p1-contracts.mjs) |
| 源码已更新，AGY 仍然用旧行为 | 先看安装清单和本地差异，再查新会话是否加载。体检的功能项数与插件数量分开统计。 | [安装器](../install.ps1)、[体检](../scripts/agy-health.mjs)，跑 [安装维护测试](../tests/install-maintenance.ps1) |
| 当前项目没有记录、多个候选或接续条件变化 | 先看工作目录、分支、任务编号与修订号，再核对文件和作业。旧 Git 交接有独立的索引。 | [任务入口](../scripts/agy-work.mjs) → [短进度](../scripts/work/continuity.mjs) / [旧交接](../scripts/agy-resume.mjs)，跑 [接续测试](../tests/continuity.mjs) |
| 任务中心和作业状态对不上 | 看来源、更新时间、是否只取了简版。记录完成后，还需要核对是否取回、是否通过内容验收。 | [快照](../scripts/work/snapshot.mjs) → [对账](../scripts/work/reconcile.mjs) → [控制中心](../scripts/work/control-center.mjs)，跑 [日常入口测试](../tests/daily-cli.mjs) |
| 网页或桌面任务超时 | 保留原编号，先查 `status`。提取失败看原报告，未确认发送前不要再次派发。 | [GemLatch 命令](../gemlatch-web/gemlatch-cli.mjs)、[运行手册](../gemlatch-web/skill/SKILL.md)、[恢复测试](../tests/v192-reliability-and-recovery.mjs) |
| 回合结束提示未验证 | 核查登记的任务、策略、验收目标和依赖是否仍存在。只观察模式不消耗正式提醒。 | [回执](../skills/autonomous-verify-loop/scripts/receipts.mjs) → [收尾门禁](../plugins/quality-gate/scripts/hook.mjs)，跑 [门禁测试](../tests/quality-gate.mjs) |
| MCP 启动后没有工具 | 检查安装副本入口和桥接环境，离线调用 `initialize` 和 `tools/list`。能列出工具并不证明外部服务可用。 | 插件共享 [MCP 分帧](../plugins/mcp-frames.mjs)。[网页服务](../gemlatch-web/mcp-server.mjs)独立打包，跳过插件时也要可用。 |

## 更新和回退

1. 在仓库根目录用 `& .\install.ps1 -DryRun` 查看计划。自定义安装目录要在预演、安装和回退时指定相同的 `-TargetRoot`。预演不能和回滚参数一起使用。
2. 需要合并受管规则时在预演中加 `-SyncGlobalRules`，核对 `rules.action`、`afterBytes` 和 `would_be_ready`。无标记旧文件会追加，残缺标记或合并结果达到 15,000 B 会阻断。核对 `drifted_skip`，先保存本地改动。受管旧模块只有与上次安装内容一致时才进入 `retire_files`。已修改的旧模块需要手动核对，即使强制覆盖也不会自动清理。
3. 安装后用 `node scripts/agy-health.mjs --effective --pretty` 核对默认位置。隔离环境用 `--gemini-home` 指向测试目录，安装目标应是该目录下的 `config`。清单只覆盖受管文件。已跳过、已保留的个人设置和外部服务另行核实。
4. 回退前另存安装后新增的修改并核实备份批次。用 `-RollbackInstall -RollbackFrom <备份目录>` 还原该次受管文件、已有清单和已备份规则。该操作会删除该批次新装的受管文件。个人设置与任务产物不在此回退范围内。规则单独回退用 `-RollbackRules -BackupFile <规则备份>`。
5. 重新打开 AGY 对话后核实加载和调用。仓库改动要安装后才进入默认使用路径。现有全局规则不会随普通安装自动合并，按需比对[规则模板](../rules/GEMINI.example.md)。

验证完整交付组件可用 `node skills/autonomous-verify-loop/scripts/auto-verify.mjs ship verify-install --repo . --installed "<安装目录>" --no-receipt`。它会读取安装器清单，对比受管文件与源码，并检查自主验证技能和门禁插件。轻量档位没有门禁插件，按选装范围核对时用体检命令。显式传入部署文件对照表仍可覆盖默认清单。

## 离线验证

在仓库根目录执行。第一条只输出当前差异对应的回归计划。第二条检查日常路径。最后两条分别运行完整回归。

```powershell
node scripts/agy-regress.mjs
node --test tests/daily-cli.mjs tests/continuity.mjs tests/quality-gate.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
```

对照[工作流证据](../WORK-FOUNDATION.md)、[交付记录](../DELIVERY.md)和[历史网页实测](../ACCEPTANCE-v1.9.3.md)区分离线测试、已安装、已加载和实际使用。不要用本地合成测试推断真实网站成功率。
