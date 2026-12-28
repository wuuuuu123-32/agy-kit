# v1.8 本地工具

## 续作

在已提交过的 Git 工作树中使用。脚本路径可换为本机安装目录。阶段切换前仅填写脱敏摘要，不保存原始请求、秘密和个人路径。会话号由调用方指定。

```powershell
$tool = "$HOME/.gemini/config/scripts/agy-resume.mjs"
$OutputEncoding = [Text.UTF8Encoding]::new($false)
'{"goal":"核对文档","constraints":"只读","verified":[{"source":"README.md","result":"已核对入口"}],"pending":"检查示例","next":"核对命令","jobs":[]}' | node $tool save demo
node $tool list
node $tool resume demo
'{"source":"README.md","result":"使用 Node 24"}' | node $tool remember demo runtime
node $tool facts demo
node $tool forget demo runtime
node $tool clear demo
```

jobs 可填交接任务号。非默认账本用 AGY_JOBS_DIR 指定。list 只列最近十条，resume 检查 HEAD、Git 状态清单和指定来源文件 SHA-256，内容不变仅代表文件仍一致。Git 状态清单不能检测已修改文件的再次编辑，关键输入必须逐项列出。每项限仓库内 32 MiB。缺失、变化、不可读时重查相关结论，版本变更时另查未列出的依赖。禁止据记录自动重发。

默认存入用户 .gemini/agy-resume，按仓库、工作树和分支隔离。事实在同一分支的会话间共享，重复 remember 同一键即可纠正。clear 只移除指定会话。停用时退回 HANDOFF.md。

## 任务中心

打开产物侧栏，展开“任务中心”，手动刷新。支持搜索、定位所在目录、勾选两个版本比较字节大小与首个差异位置（每份最多 16 MiB）。当前会话文件沿用原面板的分组与数量上限，网页按工作区过滤，桌面显示本机 AGY_DESKTOP_ROOT 对应任务。桌面回执校验包含稳定读取，Office 验证可能较慢。不会启动客户端。

默认使用 GemLatch 账本，可指定 AGY_JOBS_DIR。AGY_SCRIPT_JOBS 可指向另一个可信本地目录，每个目录取最近 40 个标准 gl_日期_时间_六位小写十六进制号.json 文件。脚本写入 job_id、workdir、status 和 out_file（绝对路径）。仅在人工验收后记录 content_approved 和 sha256。该状态代表本机脚本声明，不能证明签发者身份。无目录或缺失账本可能为空。停用时收起任务中心，沿用原面板。

## Token 用量

PowerShell 7 下运行以下命令生成独立本地 HTML。去掉 --html 输出 JSON，默认今天及前六天，东八区，右端日期不含。Windows PowerShell 5.1 建议用 cmd 的重定向保留 UTF-8。

```powershell
node scripts/bench/agy-dashboard.cjs 2026-12-14 2026-12-21 --html > usage.html
```

按 planner 记录的新增输入、缓存、输出独立求和。未记录值显示未知，部分合计附覆盖数。任务使用最近 USER_INPUT 到下次输入之间的区间，不能据此判断业务任务完成。重复键按会话、事件类型、步骤号和时间识别。仅单工具且紧邻下一步 GENERIC 才统计返回文本，按每 4 字符约 1 Token 粗估，中文误差可能很大。导出只含汇总、模型名与匿名标识，未调用额度接口。停用后使用 agy-audit.cjs。

## 免打扰与恢复

默认保留已有通知行为。仅在已经配置、授权通知接收器后，按需在 mailbox-notify 本机配置中加入 smartDigest 为 true，digestMs 为合并等待毫秒数（默认 30000，范围 1000 至 600000），focusUntil 为含时区的 ISO 时间。专注期仅推迟普通完成，错误、提问与审批独立处理。draft 或 stopped 为 true 时暂停发送。关闭 smartDigest 回退原行为，不会重发历史已认领项。

普通通知按会话与轮次起点去重。汇总邮件包含脱敏单行任务标题（截取前 40 字），并同样遵循 `cleanupOld`（默认 `true`）在发送前自动清理旧 `[agy-notify]` 通知。手动取消会把该会话待发项设为已读。使用同一个 PLUGIN_DATA 目录执行 node plugins/mailbox-notify/scripts/worker.mjs counts 查状态，read 会话号 标为已读。不会推测用户是否读过邮件。专注剩余超过一天、临时延长专注或后台进程退出时，等待下次完成事件，或在已授权发送的情况下手动 flush。review 表示发送结果不明，不自动重发。状态保留在本机 SQLite。

已明确提交或排队的桌面任务，可在安装目录执行 node skills/gemlatch-web/scripts/gemlatch-cli.mjs recover 任务号 --wait-ms 3000。自动等待迟到的文件与回执，等待预算为 0 至 60000 毫秒，不含文件校验时间。仅在本机 AGY_DESKTOP_ROOT 与原任务一致时返回已校验结果，Markdown 可读正文，Office 仅返回大小与摘要。停止、退出、重启中、发送不明、回执不符或超时均需复核。不会启动、重启、重新投递或切换后端。网页恢复沿用原有人工确认流程。停用时改用 status。

## v1.8.1 增强入口

- **一行精简执行**：使用 `~/.gemini/config/scripts/agy-run.ps1 -Command "<命令>"`（或 `-FilePath` + `-ArgumentList`），完整输出留本地临时日志，终端只返摘要、原退出码与补读命令。
- **人工登录恢复（仅 CLI）**：专用无头 Chrome 掉线时，在终端手动执行 `node "$HOME/.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs" auth-open --confirm-ui` 弹出登录页（不带 `--confirm-ui` 默认拒绝且绝不暴露给 MCP）。未登录时 `prepare-web.mjs` 会直接返回 `not_logged_in`。
- **通道体检与 MCP 注册**：`agy-health.mjs --pretty` 新增第 5 节检查 `mailbox-notify`、`AGY_DESKTOP_ROOT`、`AGY_DESKTOP_UI=relay` 误配与 `gemlatch` MCP；可用 `install.ps1 -RegisterGemlatchMcp` 幂等注册。
- **仪表盘诊断洞察**：`agy-dashboard.cjs --html` 新增脱敏高耗单工具 Top-10 与 `≥80K` / `<120s` 缓存断崖（含切模型计数）。
- **索引与日志自动轮转**：`open-artifacts`（>512 KB）与 `mailbox-notify`（>256 KB）自动留 1 份 `.1` 备份并原子瘦身。
