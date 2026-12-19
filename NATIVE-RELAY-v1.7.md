# 同用户 Gemini 原生任务接力

## 能力与边界

个人 Gemini App 保持运行。用一个原生任务模式会话连接专用本地文件夹。首单需要用户允许一次可见的发起操作。发出后可切回个人对话。后续单由 AGY 写入同一轮的文件夹，接力路径不控制窗口、不注入按键、不使用网页、CDP、GemLatch 或隧道。客户端自身的通知和账户同步仍可能出现。任务仍使用云端模型，只放允许上传的材料。Office 可能经 Drive。

每轮默认两单，共用首单的模型、对话上下文和目录权限。只把能共享上下文的任务放在一起。首单选模采用本地规则，后续手选与首单冲突时拒绝。任务模式不显示思考等级。由 Gemini 在任务内重新列目录，无法保证它会等待足够久。最后一单完成后很快提交下一单，或提前排好本轮任务。检查 10 次或空闲 2 分钟是给模型的停止指示。套件还会拒绝启动超过 10 分钟、所有已有回执超过 2 分钟或标有 STOP 的新请求。停止标记不会强制终止正在执行的任务。

## 使用

首次准备一个新的专用父目录，名字以 agy-desktop- 开头，后接至少四位英文或数字。在 Gemini 任务模式手工连接一次，确认出现在文件夹的最近列表中。不要连接项目根目录、用户主目录或凭据目录。该父目录下只放可共享的任务。每轮使用新的子目录，不复用历史任务。以下命令在工作区内运行，示例父目录须与实际已连接路径一致。

~~~powershell
$cli = Join-Path $HOME '.gemini/config/skills/gemlatch-web/scripts/gemlatch-cli.mjs'
$mount = Join-Path $HOME 'agy-desktop-inbox'
$env:AGY_DESKTOP_ROOT = Join-Path $mount ('agy-desktop-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $env:AGY_DESKTOP_ROOT -ErrorAction Stop
$env:AGY_DESKTOP_UI = 'relay'
node $cli relay init
$a = node $cli delegate --backend desktop --prompt '整理第一份材料' --context-file first.txt | ConvertFrom-Json
# 确认首单 queued，用户明确允许本轮操作窗口后，才执行以下两行
$env:AGY_RELAY_ARM = 'once'
try { node $cli relay arm } finally { Remove-Item Env:AGY_RELAY_ARM }
# 只在 relay_started 后继续，之后不再操作 App
$b = node $cli delegate --backend desktop --prompt '整理第二份材料' --context-file second.txt | ConvertFrom-Json
node $cli wait $b.job.job_id --wait-ms 180000
node $cli read $b.job.job_id
~~~

启动 AGY 的进程需继承本轮目录与 relay 设置。CLI 和 MCP delegate 都可发布文件，MCP 不提供启动按钮。relay 下省略 backend 或显式 auto 选择原生桌面。未配置时兼容旧路由。只在当前 PowerShell 设置变量，结束后移除。可用 `node $cli relay stop` 请求停止。设置 AGY_RELAY_LIMIT 后再 init 可实验性选择 2 至 8 单，超过两单未经实机验证。

## 状态与验收

1. 个人 App 忙碌、存在草稿、目录路径不符或控件不明确时停止。每轮启动前独占创建 ARMED，拒绝二次启动。失败后先检查原对话和回执。禁止自动重派、清除 ARMED、跳到网页或接管个人窗口。
2. queued 只说明已写文件。先写 TASK.md、输入和输出目录，再原子发布 READY 文件。不同任务使用独立随机回执。仅验收任务号、随机标识、输出文件名、文件稳定性和格式都通过的结果。内容另行核验。needs_review 时保留原单复查。
3. 本机 Gemini 1.29.2 使用独立 Win32 桌面加 user-data-dir 试启动第二进程，日志记录单实例转交并请求唤起个人窗口。已放弃这条路径。参考 [Electron 单实例锁说明](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata)。
4. 同一用户已授权一次原生发起。现场驱动通过 Toggle 选任务、Expand 展开目录、Invoke 选择已挂载的测试沙盒并发送一次。A 在 45.63 秒完成。A 的 DONE.json 落盘后 221 毫秒才创建 B 的输入副本，252 毫秒后发布 B 的 READY。B 在总计 86.91 秒完成。两单的随机标识、计算值 72 和 97、结果和回执均通过，连接器日志观察到会话数由 1 回到 0。第二单仅文件交接。首次读取结果时恰逢 CLI 源码变更，修复导入后复验两份原文件，未重发。
5. 现场使用合成材料和单次驱动，随后将流程封装到 relay。最终命令的队列、回执、无权限拒绝和关闭路径离线回归，不为重复测试再启动真实对话。未实测用户同时打字、独立连续多轮、长期驻留、Office 接力或通知完全无打扰。
