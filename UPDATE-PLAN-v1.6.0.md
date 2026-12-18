# agy-kit v1.6.0 升级方案｜GemLatch 0.7.2 与只读并发

2026-12-18 · 基线 v1.5.0 / 789f9b9 · 第 0–3 阶段已完成验证并部署本机，已推送至 main 分支（P4–P5 待评估）。见 [逐项验收](ACCEPTANCE-v1.6.0.md)、[旧版基线调研](RESEARCH-v1.6.0.md) 和 [研发约束](AGENTS.md)。

**优先复用上游的任务路由、标签页租约、派发锁和批次断点。** kit 负责挑选任务、收窄输入、复核结果及记录额度。风桥退出本次发布范围，不新增额外订阅、MCP 常驻进程或通配 Hook。

## 阶段与放行条件

| 顺序 | 更新 | 放行条件 |
|---|---|---|
| 0 已完成 | 固定 [v0.7.2 Windows x64](https://github.com/DicSeek/gemlatch/releases/tag/v0.7.2)，并排安装。仅切换 kit 的可执行文件和内容一致的允许列表 | 下载摘要匹配。真实二进制在独立合成环境通过 14 项工具清单、读取、领取、完成及取消。备份可读，0.6.4 不覆盖 |
| 1 已完成 | 安装器及本机新增 plan-swarm.mjs。仅生成清单，无网络。默认串行，显式选择双路；只有 review + read_only | 两个 PowerShell 版本回归通过。拒绝重复编号、向后引用、写入字段、附件和额外命令。输出独占创建 |
| 2 已完成 | 先刷新并重新保存 Gemini 自定义 MCP 应用，再以合成材料验证现有单任务和双路网页行为 | 已完成单路 `review`、旧版 `run-gemlatch.ps1` 提取清理与双路并发验证；双路零串话、零重发，已清理测试对话 |
| 3 已完成 | 新增独立批次入口 `run-swarm.ps1` 调用 `delegate-batch`，保留 `run-gemlatch.ps1`。共享 `runner.lock` 与网关 `>=0.7.2 / tools>=14` 版本守卫，扩展 `recon` 模板与安全相对 `context_files` | 离线 9 项全场景、双版本回归及真实 `4 Neon` 双路冒烟全部通过；脱敏摘要保存、切根后自动还原、异常/取消不续跑均已验证 |
| 4 待评估 | 受限写任务独立试验，起步仅单路、独立工作树、固定基线、限定文件与预设验收、只导出补丁 | 验证越界拒写、失败回滚、不触碰原树。High 复核后另行合并。禁止将命令副作用计入补丁回滚 |
| 5 待评估 | 以串行为对照，双路通过后才测 4 路，最后评估 8 路 | 对同一批材料交替执行至少 10 对。关键项零误批、完成率不降、耗时中位数至少降低 15%、High 用量不增加才建议扩容。样本不足维持串行 |

## 当前使用范围

全局规则保持不变。High 主导，确定性处理留在本地，变化页交 Flash。允许等待的大型综合、独立长稿仍用 run-gemlatch.ps1。已有正文校验、退出码 22、RecoverFromReport、.bak 和清理规则继续生效。不能将长稿的 AGY_END 直接当作 Swarm 回执。

在仓库根目录准备本地输入 JSON 数组。每项仅支持 `id`、`prompt`、`depends_on`、`exclusive_group`、`template`（`review`/`recon`，默认 `review`）和 `context_files`（安全工作区相对路径）。前置任务写在前面。依赖只约束执行顺序，不保证向下游注入上游结果。

~~~json
[
  {"id":"a","prompt":"核对材料甲的年份，只列证据","template":"recon","context_files":["a.md"]},
  {"id":"b","prompt":"核对材料乙的单位，只列证据","template":"review","context_files":["b.md"]}
]
~~~

~~~powershell
node gemlatch-web/plan-swarm.mjs tasks.json batch.json 2
& "$HOME\.gemini\config\skills\gemlatch-web\scripts\run-swarm.ps1" -Root $PWD.Path -BatchFile batch.json -MaxParallel 2
~~~

命令仅生成文件。省略末尾参数默认为 1。每批上限 8 项，不等于 8 路并发。输出含任务原文，放在未跟踪的本地目录。重新生成会产生新编号，不能当作失败重试。AGY 的五个原有 MCP 与 GemLatch 网关的 14 项工具分开统计，不把四项主机批次工具展示给网页模型。

## 异常与恢复

- 只读 review 按 get_pending_task 提供的最终回复格式验收。普通任务可走 report_task_done。结果缺失、重复或编号不符时保留现场，不按文本长度猜成功。
- 单任务失败按原报告恢复。批次优先查状态与检查点。按 [上游说明](https://github.com/DicSeek/gemlatch/blob/v0.7.2/docs/delegate-guide.md) 仅在确认适合恢复后使用原批次编号，可降为串行。已取消批次不续跑，未确认发送状态不重派。权限卡交人工处理。
- 不增加通用调度中间件。以后调整正式路由时再同步技能与规则模板。发布前复核真实宿主、安装副本、回滚演练及变更记录。
