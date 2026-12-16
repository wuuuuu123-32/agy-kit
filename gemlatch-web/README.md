# gemlatch-web — Antigravity × Gemini 网页端（4 Neon High）全自动省额闭环

基于开源官方 MCP 网关 [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch) 打造的 Antigravity 全自动协同封装：

- **无需改动 Google 账号语言**：通过独立调试 Chrome + `?hl=en` 临时英文参数解锁 `Developer Mode`，手机端 Gemini App 与其他 Google 服务保持中文不受影响。
- **无需开启 Windows 系统代理**：仅给调试 Chrome 进程定向注入 `--proxy-server=http://127.0.0.1:<port>`，同时自动清除 `ngrok` 进程代理环境变量避开免费版 `ERR_NGROK_9009`。
- **用到时自动冷启动**：`ensure-gemlatch.ps1` 自动 1 秒探活并仅拉起缺失的 `gemlatch` 与 `ngrok`；配合 `desktop-control` 自动拉起调试 Chrome。
- **自动锁定 `4 Neon (High)`**：`prepare-web.mjs` 每次派单前切干净英文新对话并自动把模型和 Thinking level 校准为 `4 Neon / High`。
- **一键单命令闭环（v1.2.0）**：`run-gemlatch.ps1` 将探活自愈、热切工作区、锁定 `4 Neon High`、同步 `delegate`、CDP 零截断抓取全文与删对话收拢为 1 条命令。
- **零截断无损提取（v1.2.0）**：`extract-last-reply.mjs` 通过 CDP Hook 回复 Copy 按钮抓完整原始 Markdown（绕开 `summary` 5,200 字符硬截断，且不污染系统剪贴板）。
- **用完即删（≤5 秒）**：`cleanup-chat.mjs` 严格按派单返回的 16 位精确 `chat_id` 删除临时对话并带超时看门狗，绝不污染正常 Gemini 对话历史。

## 配置步骤

1. 下载 [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch/releases) 预编译包与 `ngrok`（免费账号可领取 1 个静态域名）。
2. 复制 `config.example.json` 为 `config.json`，填入你的本机路径、静态域名与代理端口（`config.json` 已被 `.gitignore` 忽略，切勿提交密钥）。
3. 首次运行 `powershell -ExecutionPolicy Bypass -File .\start-gemlatch-proxy.ps1 -Url "https://gemini.google.com/devmode?hl=en"`：
   - 在弹出的独立 Chrome 里登录你的个人 Google 账号；
   - 添加 Custom MCP App（协议 `Streamable HTTP`，URL 为 `https://<你的域名>/mcp/<secret.key内容>`，名称 `Gemlatch`）；
   - 首次执行只读派单触发 `report_task_done` 权限卡时点击一次 **`Always allow`**，之后所有只读侦察与审查即可永久 **0 弹窗全自动**。
