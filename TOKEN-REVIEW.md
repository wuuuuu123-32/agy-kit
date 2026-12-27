# 续作与用量复验

## 课程清点

```powershell
node scripts/course-check.mjs --root <目录> --brief
node scripts/course-check.mjs --root <目录> --since <上次的stamp>
```

两次带相同的清单、基线和范围。每次重新读取资料，摘要覆盖当前清点范围的文件摘要和检查结果。仅在同一轮保有上次完整结论时复用回执。范围外资料没有做内容核验。无清单时 complete 为 null，review 为 unknown。退出码 2 表示存在缺陷，重复命中仍是 2。overflow 非零时用 --detail 0 --limit 20 分页。省略 --brief 与 --since 即恢复原输出。

## 接续和旧单

通过 agy-work.mjs task checkpoint --stdin 的 JSON 传入可选字段 `"plan":{"format":"pdf-v2","acceptance":"qa-v3","permission":"local-only"}`。只用短版本号，每项 1 到 64 个英文字母、数字、点、横线或下划线。只存标签摘要。pickup --short 和 claim 使用相同的 plan，变更触发 RECHECK，缺项或标签不明不能直接认领。确认本轮要求后用最新 expectedRevision 和 reviewedRevision 更新 checkpoint。标签不能授予发送、覆盖或删除权限。未启用 plan 的旧卡保持兼容。

pickup --observeJobs 和 expand --observeJobs 读取默认派单目录里的桌面 v2 元数据。使用原账号和项目，非默认目录、账号不符、读取失败或其他后端均可能返回 unknown。这里的 live 只代表磁盘台账快照，不代表客户端实时画面。completed 与 observing 冲突时按原单查，不重发。verified 仅代表台账格式验收，仍要核验内容。该选项不写台账，不启动宿主。

## 开发与排障

仓库根运行 `node scripts/agy-regress.mjs` 查看未提交差异对应的命令。--run 执行固定命令，--release --run 强制完整双版本。未知、无差异、公共依赖均全测。聚焦测试不能替代发版回归。若准备复验 D02，先把 AGY_RAW_REPLAY_DIR 设置为有四份历史规格的目录，未设置时记跳过。

agy-run.ps1 仅在原命令成功且 Node spec 的通过行与各组统计一致时压缩成一行。完整原文保留在日志中，可用 agy-brief.mjs 的 --lines 补读。diagnose.ps1 -Redact 只回传匹配类别、十六进制错误码与路径、邮箱占位符，不回显日志正文。事件读取被拒绝时回传 unknown 和 access_denied。

## 配对复核

执行 `node scripts/bench/agy-pairs.mjs pairs.json`。输入为数组，每项含唯一 id、旧版 a 和新版 b。两边各提供 project、model、level、snapshot、rubric 五个匿名短码，非负整数 rework、violations，及 report 对象。report 直接使用 agy-delivery.mjs --short 带明确区间和验收清单的 JSON。violations 包括漏报、重派和前台干扰。配对编号由记录者维护，同一任务不能重复计数。

按每件合格交付计算 (旧值－新值) / 旧值。输入、缓存、输出、轮数分列。零分母不计，零交付列出已观察消耗，未闭合或缺少验收记录不参与中位数。退出码 1 为输入错误，2 为需复核或证据不足，0 只表示可比较。至少三对，目标指标至少两对下降且中位降幅达 20% 后再扩至五对，并核查最差项、交付质量和耗时。工具不推算订阅额度。
