# Changelog

## v1.0.0 (2026-12-16)

### 新增
- **gemlatch-web 全自动省额闭环套件**：
  - `ensure-gemlatch.ps1`：1 秒探活与按需自动冷启动保活（自动清除 ngrok 代理环境变量，避免免费版 `ERR_NGROK_9009`）。
  - `start-gemlatch-proxy.ps1`：仅调试 Chrome 进程定向走本地代理，不开系统代理、不改 Google 账号语言（通过 `--lang=en-US` + `?hl=en` 保持英文 UI 与 Developer Mode）。
  - `prepare-web.mjs`：每次派单前切干净 `?hl=en` 新对话并自动校准模型为 **4 Neon (High)**。
  - `cleanup-chat.mjs`：严格按派单返回 JSON 的 16 位精确 `chat_id` 用完即删，保持正常 Gemini 对话历史 0 残留。
  - `skill/SKILL.md`：包含跨通道并行（`--detach` / `wait`）、两轮熔断与关键行复核的质量守门标准。
- **7 个 Antigravity 原生/桥接插件**（全部参数化去硬编码、无运行日志、无凭据）：
  - `open-artifacts`（v1.3.0 MCP App 面板 + 写入追踪 Hook）
  - `mailbox-notify`（生命周期 Hook + 独立后台发信/超时提醒 worker）
  - `tandem-codex`（按需桥接 `dsh-tandem` 双 Agent 会审与 Codex 委派）
  - `desktop-control`（Windows 原生 UIA/Win32 不抢焦桌面操控 MCP 插件）
  - `personal-memory`（桥接 `~/.mnemon` 跨会话长期记忆库 MCP 插件）
  - `cover-pipeline`（桥接 `dsh-cover-pipeline` 本地 AI 翻唱流水线 MCP 插件）
  - `personal-skills`（AGY 原生适配规则 + 可配置 `sync-skills.mjs` 技能同步壳）
- **一键安装脚本 `install.ps1` 与全局规则模板 `rules/GEMINI.example.md`**。
