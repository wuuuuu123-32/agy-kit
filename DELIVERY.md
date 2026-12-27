# 查一次任务的用量，接回等待中的旧单

## 日常怎么用

在项目里问“上次这批用了多少，后台唤醒了几次”。安装更新后开新会话，让受管规则生效。也可以直接查本机，不调用模型。

~~~powershell
$cost = "$HOME/.gemini/config/scripts/bench/agy-delivery.mjs"
node $cost --workspace $PWD.Path --short
~~~

没有对应标记时返回 no_delivery_marker。旧会话可以通过本机的会话编号显式查询。下面的占位符需要替换。显式起点必须对应用户输入，终点必须对应模型交付回复。

~~~powershell
node $cost --session "<会话 UUID>" --short
node $cost --session "<会话 UUID>" --from 100 --to 160
node $cost --segments "<本机分段文件>" --manifest "<验收清单>" --workspace $PWD.Path
~~~

分段文件为 JSON 数组，每项包含 id、first、last。最多 64 段，不能重叠。遇到用户步号回退时分开计数，epoch 从 0 起，重号需在分段中指定 epoch 或用 --epoch 选择。自动范围选择最近一段的最后一个无工具正文回复，排除能匹配的单独守护退出回调。自动识别的回复可能是进度播报，仍标 provisional。跨对话多段由使用者明确选取，不凭标题自动拼接。

- main 是主段普通响应，compact 是主段压缩，child 是经本机父子索引验证的直接子会话，tail 是交付之后到下一次用户输入前的回调。total 已包含这四项。cache 为缓存读取，output 为输出。
- candidate 是同一会话同一个普通命令仍在运行，且只查这条命令状态的候选轮次。允许伴随进度更新。用户输入、混合通知、无法核实的任务号、模型变化和压缩边界不算。daemonExit 为匹配的守护完成通知。两者都是标签，不能再加到 total 上，也不能当成一定可省的输入。
- incomplete=true 时只看已观察小计。自动边界、尾段未结束、半行、字段缺失、旧分段、未覆盖子会话或嵌套都不出每件均值。查询时重算最新尾段，尚无下一条用户消息时 openTail 为真。不同项目不能共用工作区查询，多根会话用显式编号。
- 只有提供可信 agy.qa.manifest.v1 验收清单才统计合格件。只计明确标记 retrieved、format_ok 和 content_verified 的唯一件，并核对工作区内现有文件摘要。单文件上限 32 MiB，拒绝越界和链接。只收到文件不会自动变为内容通过。不得手填验收结果。订阅额度与外部应用用量保持未知。

## 自动结算与停用

token-guard 的 Stop 只在标准主会话日志位置写本机标记，兼容两种日志文件名，不发送消息，不额外唤醒模型。新版独立宿主启动后监听标记，变化合并后交给独立短进程结算。原本已运行的旧宿主不会热更新。未启动宿主、文件锁定或日志尚未写完时，可以直接查询补算。无需为查用量提前启动或重启宿主。没有 Stop 的历史对话使用 --session。

默认目录为 %LOCALAPPDATA%/agy-kit/work/delivery。只存会话定位、摘要、数字和事件关系。按文件身份、偏移与边缘摘要更新，截断或替换时重建。只读取可信标准目录的完整日志行。保留已有 relay-cost 显式统计入口。设置 AGY_DELIVERY_AUTO=0 后新启动的钩子和宿主不再自动登记或消费，显式查询仍可用。

## 只读等待

~~~powershell
$relay = "$HOME/.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs"
node $relay host await --job "<原单号>" --workdir $PWD.Path
~~~

普通 host await 由独立的只读子进程检查原单。默认内部等待 1,740 秒，外层再留约 59 秒用于异常退出。显式 --timeout-ms 或 --wait-ms 设置内部等待时间。外层预算从子进程启动后计时，不覆盖命令启动前的环境解析、整机冻结或系统休眠。AGY_GUARD_AWAIT=0 可退回原等待路径。--inline-host、首发、守护与外部作业不由这个看护进程控制。

- wait_timeout 只是此次等待到期。monitor_lost 表示判定不受管持续约 75 秒，另有心跳过期时间。先核对 host health 和原单 status。宿主确实离线时按原流程恢复，持原号继续观察。
- observer_timeout、observer_lost、wait_cancelled 等只涉及等待者。observerExit=unknown 时先确认旧观察者已结束。send_unknown 需核对实际投递。以上都不能据此重新发单。
- format_ready 表示可取回，仍需原有内容验收。看护只读，不操作窗口，不扩大自动续跑权限。用户原有最小化、免打扰和首发权限保持不变。
- 客户端提醒沿用原策略。只有在真实 AGY 中确认平台能及时通知完成、异常、权限和取消，且整条命令具备可靠时限后，才试验调整 run_command 提醒。不要统一关闭通知。
