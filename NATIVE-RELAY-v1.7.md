# 同用户 Gemini 原生任务接力

## 能力与边界

个人 Gemini App 保持运行。用一个原生任务模式会话连接专用本地文件夹。首单需要用户允许一次可见的发起操作。发出后可切回个人对话。后续单由 AGY 写入同一轮的文件夹，接力路径不控制窗口、不注入按键、不使用网页、CDP、GemLatch 或隧道。客户端自身的通知和账户同步仍可能出现。任务仍使用云端模型，只放允许上传的材料。Office 可能经 Drive。

新建队列默认持续接单，共用首单的模型、对话上下文和目录权限。只把能共享上下文的任务放在一起。首单选模采用本地规则，后续手选与首单冲突时拒绝。任务模式不显示思考等级。

持续模式不设单数上限，也没有启动十分钟或空闲两分钟的本地拒收条件。Gemini 需要在同一个原生任务内重新列目录。空闲时请求它约每 20 秒检查一次并更新 PULSE.json。模型未必精确遵守间隔，空闲检查也可能消耗额度。云端任务可能受超时、额度、上下文或应用退出影响。不能保证无限驻留，写入文件无法唤醒已经结束的任务。停止时只写 STOP，无法强制中断执行中的操作。

## 新单到来时恢复原生任务

在启动 AGY 的本机 PowerShell 中设置 `$env:AGY_RELAY_RESTART = 'idle'`，并让派单进程继承。仅对已经显式启动的持续接力生效。默认关闭，移除变量可屏蔽后续新单的恢复请求。首次启动仍需 relay arm。空闲恢复可能短暂激活窗口，如需绝对静默请保持关闭。

- 新单到来时检查 EXIT.json 或本机连接器日志末尾 512 KiB。最新会话数为零、记录晚于上次文件活动或启动且已过去五秒时，作为中断信号。会话计数是应用级信号，可能无法识别独立任务。仅心跳超时、日志缺失或仍有活动会话且无退出标记时，只入队。手动 STOP 永远阻止恢复。
- restart_pending 表示已登记恢复请求。独立进程最长等待十分钟，每十秒复核。Windows 最近 60 秒有输入、Gemini 在前台、有草稿、正在回答、窗口最小化或不可见时延后。该功能重建已打开 App 内的原生任务，不会启动已退出的 Gemini.exe。用户主动关掉 App 后不会强拉窗口。
- 从新任务的序号开始，请求模型跳过旧单。序号指令不提供权限隔离，旧单仍可见，需要单独核对回执。恢复期间禁止并发追加。发送结果不明时会写入 STOP 供复核，超时或辅助进程中断后保留 RESTART.json，超过 11 分钟显示 needs_review。不得自行删除占用标记或重复发送。可用 relay stop 取消等待。
- 验收包括显式退出、活动会话、过期日志、新心跳、手动停止、未知发送结果和重复启动。独立临时目录中使用模拟派单脚本验证真实后台进程仅处理第二个任务一次，第三单正常入队。未对个人窗口执行自动恢复实发。

## 使用

首次准备一个新的专用父目录，名字以 agy-desktop- 开头，后接至少四位英文或数字。在 Gemini 任务模式手工连接一次，确认出现在文件夹的最近列表中。不要连接项目根目录、用户主目录或凭据目录。该父目录下只放可共享的任务。每轮使用新的子目录，不复用历史任务。以下命令在工作区内运行，示例父目录须与实际已连接路径一致。

~~~powershell
$cli = Join-Path $HOME '.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs'
$mount = Join-Path $HOME 'agy-desktop-inbox'
$env:AGY_DESKTOP_ROOT = Join-Path $mount ('agy-desktop-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $env:AGY_DESKTOP_ROOT -ErrorAction Stop
$env:AGY_DESKTOP_UI = 'relay'
$env:AGY_RELAY_LIMIT = '0'
node $cli relay init
$a = node $cli delegate --backend desktop --prompt '整理第一份材料' --context-file first.txt | ConvertFrom-Json
# 确认首单 queued，用户明确允许本轮操作窗口后，才执行以下两行
$env:AGY_RELAY_ARM = 'once'
try { node $cli relay arm } finally { Remove-Item Env:AGY_RELAY_ARM }
# 只在 relay_started 后继续，之后不再操作 App
$b = node $cli delegate --backend desktop --prompt '整理第二份材料' --context-file second.txt | ConvertFrom-Json
node $cli wait $b.job.job_id --wait-ms 180000
node $cli read $b.job.job_id
node $cli relay status
~~~

启动 AGY 的进程需继承本轮目录与 relay 设置。CLI 和 MCP delegate 都可发布文件，MCP 不提供启动按钮。relay 下省略 backend 或显式 auto 选择原生桌面。未配置时兼容旧路由。只在当前 PowerShell 设置变量，结束后移除。可用 `node $cli relay stop` 请求停止。AGY_RELAY_LIMIT 为 0 或未设置时新队列不限制单数。正整数保留有限模式，旧配置沿用原限制。已结束的旧会话不会因升级而恢复。

## 如何判断是否还在接单

`relay status` 只读文件。total 是已发布数量，receipts 是发现的 DONE.json 数量，pending 是尚无回执文件的数量。只有单独的 status 或 read 验证回执和交付。

| 状态 | 依据与处理 |
| --- | --- |
| not_started / unconfirmed | 尚未启动，或已尝试启动但没有文件活动证据 |
| recent_activity | 最近 120 秒有心跳或回执变化，不能保证下一单成功 |
| stale | 最近活动超过 120 秒，可能在处理长任务。先核对原单，禁止重派 |
| stop_requested / ended | 本地已请求停止，或 Gemini 写入了 EXIT.json。停止发布，保留原单 |
| limit_reached | 仅有限模式，已看到指定数量的回执文件 |

未启用空闲恢复时，断线、失活和等待超时均不自动操作窗口。跨进程接力须沿用同一个 AGY_DESKTOP_ROOT，不能为每次派单重新初始化。

## 状态与验收

1. 个人 App 忙碌、存在草稿、目录路径不符或控件不明确时停止。每轮启动前独占创建 ARMED，拒绝二次启动。失败后先检查原对话和回执。禁止自动重派、清除 ARMED、跳到网页或接管个人窗口。
2. queued 只说明已写文件。先写 TASK.md、输入和输出目录，再原子发布 READY 文件。不同任务使用独立随机回执。仅验收任务号、随机标识、输出文件名、文件稳定性和格式都通过的结果。内容另行核验。needs_review 时保留原单复查。
3. 本机 Gemini 1.29.2 使用独立 Win32 桌面加 user-data-dir 试启动第二进程，日志记录单实例转交并请求唤起个人窗口。已放弃这条路径。参考 [Electron 单实例锁说明](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata)。
4. 同一用户已授权一次原生发起。现场驱动通过 Toggle 选任务、Expand 展开目录、Invoke 选择已挂载的测试沙盒并发送一次。A 在 45.63 秒完成。A 的 DONE.json 落盘后 221 毫秒才创建 B 的输入副本，252 毫秒后发布 B 的 READY。B 在总计 86.91 秒完成。两单的随机标识、计算值 72 和 97、结果和回执均通过，连接器日志观察到会话数由 1 回到 0。第二单仅文件交接。首次读取结果时恰逢 CLI 源码变更，修复导入后复验两份原文件，未重发。
5. 现场使用合成材料和单次驱动，随后将流程封装到 relay。最终命令的队列、回执、无权限拒绝和关闭路径离线回归，不为重复测试再启动真实对话。未实测用户同时打字、独立连续多轮、长期驻留、Office 接力或通知完全无打扰。

## 持续模式验收

- 用新建队列和已授权的测试沙盒，直接调用本版原生派单驱动一次。用户输入或客户端回答期间不操作。首单准备就绪后启动，随后只写文件，不再检查或控制个人窗口。测试脚本设有停止标记和独立时间预算，以免空闲测试持续消耗账户额度。测试预算不影响产品的持续模式。
- 各单使用独立随机标识、三项数字、输出和回执。以 ARMED 文件写入为起点，以各单 DONE.json 最后写入时间计算完成时间。后续输入均在前一单完成后生成。回执不符、正文错误、串单或二次调用窗口均不通过。
- 离线运行 PowerShell 5.1 和 7 完整回归。在模拟的一天前启动记录和旧回执下，默认队列仍可累计发布 25 单。伪回执不会通过结果校验。安装副本另行排入 10 个合成任务，未触发窗口。离线排队数不能作为原生处理量。

| 单次启动实测 | 发布与上一单完成的间隔 | 累计完成时间 | 安装版核验 |
| --- | ---: | ---: | --- |
| A | 启动前准备 | 46.13 秒 | 随机标识、求和及回执通过 |
| B | 0.40 秒 | 75.79 秒 | 通过 |
| C | 0.30 秒 | 107.49 秒 | 通过 |
| D | 130.98 秒 | 276.75 秒 | 通过 |

第三单与第四单之间观察到 10 次心跳更新。第四单发布后约 38.28 秒完成。写入 STOP 后约 14.42 秒检测到 EXIT.json，队列状态为 ended。此次验证覆盖约五分钟、四单及一次两分钟以上空闲。未验证跨日驻留、用户同时打字、账户限额耗尽、客户端重启后恢复或原生通知行为。
