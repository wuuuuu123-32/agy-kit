# agy-kit — Antigravity 自动化套件与个人插件合集

将 Google Antigravity（AGY）的**省额分流闭环（GemLatch × Gemini Web 4 Neon High）**与 7 个高频 Windows 实用插件打包整理为一套可复用、可一键恢复的开源配置库。

> 所有本机路径、代理端口、静态隧道域名与邮箱凭据均已彻底脱敏并改为 `config.json` / 环境变量配置，不含任何私钥、Token 或运行日志。

---

## 一、核心模块一览

### 1. `gemlatch-web/` — Gemini 网页端全自动省额子代理闭环

基于官方 MCP 网关 [DicSeek/gemlatch](https://github.com/DicSeek/gemlatch)，解决主力高配模型读码烧额度的问题，同时补齐了真实日常使用中的 5 个关键工程细节：

```text
Antigravity 主力触发大范围读码/审查（≥ 5 文件）
   │
   ├─ 1. ensure-gemlatch.ps1 -CheckOnly       (1 秒探活 7897 / 3006 / 4040 / 9222)
   ├─ 2. 自动冷启动缺失组件                     (ngrok 清代理直连避开 ERR_NGROK_9009；Chrome 仅单窗口走代理)
   ├─ 3. prepare-web.mjs                      (自动切 ?hl=en 英文新对话 + 强制锁定 4 Neon High，不改账号语言)
   ├─ 4. gemlatch delegate [--detach]         (0 弹窗只读侦察/审查，等待期主力 0 Token，支持跨通道并行)
   └─ 5. cleanup-chat.mjs <exact_chat_id>     (严格按返回的 16 位精确 ID 用完即删，正常历史 0 残留)
```

详见 [gemlatch-web/README.md](gemlatch-web/README.md)。

### 2. `plugins/` — 7 个 Antigravity 适配插件

| 插件 | 类型 | 说明 | 原仓库 / `agy` 分支 |
|---|---|---|---|
| `open-artifacts` | MCP App + Hook + Rule | 产物文件夹侧边栏可视化面板 + 写入追踪 + 一键资源管理器打开（支持中文路径与 Blender 独立目录） | [dsh-open-artifacts (`agy`)](https://github.com/wuuuuu123-32/dsh-open-artifacts/tree/agy) |
| `mailbox-notify` | Hooks + Worker | 任务完成 / 出错 / 长时间等待回答自动发邮件或 ntfy 提醒，独立后台 worker 不卡主进程 | [dsh-mailbox-notify (`agy`)](https://github.com/wuuuuu123-32/dsh-mailbox-notify/tree/agy) |
| `tandem-codex` | MCP + Skill | 按需桥接 `dsh-tandem`（Codex 并发派单、GPT 盲审会审、机械验收闭环） | [dsh-tandem (`agy`)](https://github.com/wuuuuu123-32/dsh-tandem/tree/agy) |
| `desktop-control` | MCP + Skill | Windows 原生 UIA / Win32 后台窗口截图、读树与不抢焦 GUI 操控（零外部依赖，开箱即用） | 本仓库原生 |
| `personal-memory` | MCP + Skill | 跨会话长期记忆库检索与落盘（兼容 `~/.mnemon` 文档目录） | 本仓库原生 |
| `cover-pipeline` | MCP + Skill | 桥接本地 AI 翻唱流水线 `dsh-cover-pipeline` 的全部 9 个工具 | 桥接上游 |
| `personal-skills` | Rules + 同步脚本 | AGY 原生适配规则 + 可配置的 `sync-skills.mjs` 技能桥接同步壳 | 本仓库原生 |

---

## 二、快速安装（Windows）

```powershell
git clone https://github.com/wuuuuu123-32/agy-kit.git
cd agy-kit

# 1. 一键安装全部插件 + gemlatch-web 技能与脚本到 ~/.gemini/config/
powershell -ExecutionPolicy Bypass -File .\install.ps1

# 可选：如果还没有全局 GEMINI.md，可追加 -InstallGlobalRuleTemplate
# 可选：只装指定插件，例如 -Plugins open-artifacts,desktop-control
```

安装完成后按需补齐以下本地配置（均已加入 `.gitignore`）：
1. **GemLatch**：编辑 `~/.gemini/config/skills/gemlatch-web/scripts/config.json`，填入你本机的 `gemlatch.exe`、`ngrok.exe`、静态域名与代理端口。
2. **桥接型插件环境变量**（按需设置，不用的插件可忽略）：
   - `AGY_MAILBOX_NOTIFY_DIR` / `AGY_MAILBOX_NOTIFY_CONFIG`（指向 `dsh-mailbox-notify` 与 `config.json`）
   - `AGY_TANDEM_DIR` / `AGY_TANDEM_WORK_ROOTS`（指向 `dsh-tandem` 与允许工作目录）
   - `AGY_COVER_PIPELINE_DIR`（指向 `dsh-cover-pipeline`）
   - `AGY_DEFAULT_WORKSPACE` / `AGY_BLENDER_ROOT`（供 `open-artifacts` 自定义默认目录）
3. **个人技能同步**：复制 `plugins/personal-skills/skills-map.example.json` 为 `skills-map.json`，填入你本机各技能目录后运行 `node sync-skills.mjs`。

---

## 三、许可协议

本项目采用 [MIT License](LICENSE) 开源。
