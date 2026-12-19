# 个人 Gemini App 与 AGY 后台任务共存

[同用户原生任务接力与实测](NATIVE-RELAY-v1.7.md) 支持一次显式启动后通过本地文件夹静默续单。新队列默认不限制单数，依赖原生任务仍在执行。用 `relay status` 查文件活动，只有本机显式设置 `AGY_RELAY_RESTART=idle` 才允许新单触发空闲恢复，禁止盲目重派。

## 分工

个人 App 由用户控制。AGY 的网页任务使用独立 Chrome 配置目录、无窗口进程、静音与禁通知参数。参考 [Chrome Headless](https://developer.chrome.com/docs/chromium/headless)。不恢复、移动、最小化或关闭个人窗口，不发系统按键。派单前检查本机调试端口的进程、可执行文件、配置目录与启动参数。冲突时停止，不自动打开登录页或代理软件。

独立 Win32 桌面仍用于显式原生任务。已有个人实例时，套件会主动拒绝再次启动。这项保护不能证明 Gemini 本身一定禁止多实例。仅把同一个窗口移到另一个桌面也无法让两方独立输入。故共存期间优先走网页，保留原生 Office 路径的限制。

| 选择 | 执行路径 |
| --- | --- |
| auto 单路纯指令或指令文件 | 无材料、无显式模板、不用文本哨兵时直发。指令必须自包含，工具需求须指定 web |
| background | 新建专用标签并锁定目标，直接发送文本，无需 Custom MCP、网关或隧道。允许显式附带 UTF-8 md、txt、csv、tsv，指令与序列化材料合计至多 96 KiB |
| web 或省略后端 | 兼容旧流程，仓库工具与 Swarm 走 GemLatch，常规运行只用专用无头浏览器 |
| desktop | 原生任务。auto 也会在已配置目录时将单路 Office 或显式 isolated 的多文件任务交给桌面。默认仅准备，绝不抢占个人实例 |

单路网页按本地规则选模并复核 High。任务模式不设置思考等级。同账号可能同步历史、偏好和配额。工作目录及运行报告可能留下指令和材料。仅发送允许上云的内容，路径过滤不能判断正文是否敏感。local_only 拒绝所有云路由。

## 操作与验收

1. 首次在专用 Chrome 配置中完成登录，退出该配置的可见窗口。保留个人 Gemini App 和日常浏览器。沿用已有 config.json、运行目录、代理和独立 chromeProfileDir。保护本机调试端口。手工启动脚本仅用于设置。
2. 在无敏感内容的测试工作区运行下例。先核对预览包含 -BackgroundText。实发时移除 --dry-run 并用新的随机测试标识。不要对状态未知的任务重派。

~~~powershell
$S = Join-Path $HOME '.gemini/config/skills/gemlatch-web/scripts'
node "$S/gemlatch-cli.mjs" delegate --backend auto --workdir . --prompt '将三个合成标签按字母排序' --dry-run --keep-chat
~~~

3. 约每 100 ms 记录前台进程，核对个人 App 存活、后台进程无可见主窗口、工具未抢焦点。检查文件内容、随机标识和末尾 AGY_END。长文另设 --min-chars 与 --required-section。成功后默认仅尝试清理本次新对话，--keep-chat 保留记录。
4. 发送状态未知时只用原 run 报告执行 `& "$S/run-gemlatch.ps1" -RecoverFromReport $reportPath -KeepChat`。未取得对话 URL 时只认原目标标签。标签丢失或不明确则停止。不要重发或自动切换后端。
5. 离线运行 powershell 和 pwsh 的 tests/check.ps1，覆盖进程归属、缺失静默参数、路由、材料限制、模型标签、回执和安装。

## 本机结果

- Helium High 直发在 15.8 秒内交付，随机标识与算术结果正确。146 次采样均未观察到后台浏览器抢焦点。
- 停止测试网关和隧道后，从 CLI 用 auto 发起另一项排序任务，实际选择 background 和 Helium High。29.2 秒完成，随机标识与排序均正确。264 次采样中 263 次识别到前台进程，1 次未知，0 次命中后台浏览器。原 App 进程持续存在。
- Neon 早期直发试验未在短等待内确认返回，已改为使用剩余预算。Custom MCP 试验约 156 秒超时，工具调用为零。均未重派，不能据此认定工具链已通过。
- 采样无法排除瞬时变化。未在个人窗口代用户打字，也未验证双方同时发送、共享配额或原生 Office 双实例。实测保留合成对话。
