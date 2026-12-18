# gemlatch-web — Antigravity × Gemini 网页端（4 Neon High）协同封装

基于开源官方 MCP 网关 [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch) 打造的 Antigravity 协同封装：

- **无需改动 Google 账号语言**：通过独立调试 Chrome + `?hl=en` 临时英文参数解锁 `Developer Mode`，手机端 Gemini App 与其他 Google 服务保持中文不受影响。
- **无需开启 Windows 系统代理**：仅给调试 Chrome 进程定向注入 `--proxy-server=http://127.0.0.1:<port>`，同时自动清除 `ngrok` 进程代理环境变量避开免费版 `ERR_NGROK_9009`。
- **单命令自动闭环**：长文直出与大综合统一使用 [`run-gemlatch.ps1`](run-gemlatch.ps1) 自动探测并拉起缺失服务（代理、网关、`ngrok`、调试 Chrome），找不到干净首页时自动新开专用空白标签页（不覆盖既有对话），锁定 `4 Neon` + `High` 后同步派单并在端到端预算内回收结果；长文验收通过且确认为本次新建会话时才会精确清理该临时对话，清理脚本带全局菜单/弹窗单目标约束及 15 秒看门狗。详见 [调用示例](skill/SKILL.md)。
- **只读 Swarm 双路并发（v1.6.0）**：先用 [`plan-swarm.mjs`](plan-swarm.mjs) 生成只读清单（支持 `review`/`recon` 模板、DAG `depends_on`、`exclusive_group` 及安全相对 `context_files`），再由 [`run-swarm.ps1`](run-swarm.ps1) 持有共享 `runner.lock`、校验网关 `>=0.7.2 / tools>=14`、自动切根并在退出时还原、调用 `gemlatch delegate-batch` 并生成脱敏摘要（支持 `-Resume`，自动拦截已取消批次）。
- **零污染交接 CLI 与按需 Stdio MCP**：新增 [`handoff.mjs`](handoff.mjs)、[`gemlatch-cli.mjs`](gemlatch-cli.mjs) 与自包含 [`mcp-server.mjs`](mcp-server.mjs)（`gemlatch_doctor` / `gemlatch_prepare_handoff` / `gemlatch_delegate` / `gemlatch_jobs` / `gemlatch_status` / `gemlatch_read_result`）。交接目录落在 `<workdir>/.gemini-handoff/<job_id>/` 并自动写入 `.git/info/exclude`（绝不修改 `.gitignore`），作业台账全程脱敏，不存原始提示词与密钥。按需在 `mcp_config.json` 中挂载 `"command": "node", "args": ["~/.gemini/config/skills/gemlatch-web/scripts/mcp-server.mjs"]` 即可复用。
- **边界与失败恢复**：网页 DOM 改版、限流或未登录可能导致失败；禁止在 `run_command` 中使用 `--detach`；`run-gemlatch.ps1` 提取失败返回退出码 `22` 时保留原文件与网页会话，可用 `-RecoverFromReport <report_path>` 仅重提取、不重复派单。

## 配置步骤

1. 下载 [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch/releases) 预编译包与 `ngrok`（免费账号可领取 1 个静态域名）。
2. 复制 `config.example.json` 为 `config.json`，填入你的本机路径、静态域名与代理端口（`config.json` 已被 `.gitignore` 忽略，切勿提交密钥）。
3. 首次运行 `powershell -ExecutionPolicy Bypass -File .\start-gemlatch-proxy.ps1 -Url "https://gemini.google.com/devmode?hl=en"`：
   - 在弹出的独立 Chrome 里登录你的个人 Google 账号；
   - 添加 Custom MCP App（协议 `Streamable HTTP`，URL 为 `https://<你的域名>/mcp/<secret.key内容>`，名称 `Gemlatch`）；
   - 首次执行派单触发 `report_task_done` 权限卡时手工确认一次（如选择 `Always allow`），后续即可减少重复弹窗提示。
