# 社区最新进展与真源审计（v1.9.1，2026-12-24）

> 审计原则：**只采信 GitHub API / 官方 Release / 源码真源**；100% 聚焦 Antigravity (AGY) 自身；零 DSH 改动；零外部 npm 运行时依赖；继续严禁 Cookie 导出、私有协议逆向、多账号池、公共中转与常驻 ConPTY。

## 一、核心项目最新动态汇总

| 项目 | 星标 / 活跃 | 最新 Release / 动态 | 关键发现 | 对 agy-kit 决策 |
|---|---|---|---|---|
| `DicSeek/gemlatch` | 524⭐ / 2026-12-23 | 正式预编译 Release：`v0.8.0`（2026-12-18）；`CHANGELOG.md` 已合入 `v0.8.1`（2026-12-23） | `v0.8.0` 新增可选 Web Lead（默认关）、`code_context`、批次幂等/增量等待；`v0.8.1` 修复 `#58 Helium` 菜单兼容/回退、`#61` 冷启动 `@mention` 自动转 `inline-chip`、`#60` Windows 脚本修复。`/health` 新增 `tool_names` 数组与 `web_lead` 字段。**但 `v0.8.1` GitHub Releases 尚未上传预编译资产（实测 HTTP 404）**。 | **先落地前向兼容代码**（按 `tool_names` 核验能力 + `0.7.2` 回退），**暂不替换本机 `gemlatch.exe 0.7.2`**，待 `v0.8.1` 预编译包发布后再一次性并行升级。 |
| `Krittof/gemini-web-bridge-cli` | 117⭐ / 2026-12-23 | `v1.4.3`（2026-12-23） | `#18 Signed-out guest page detection`：Gemini 网页版允许未登录访客看到输入框，仅检测 `editorFound` 会导致访客态静默派单；必须始终检查可见 `ServiceLogin` / `v3/signin` 链接及 `Sign in to save your activity` / `登录即可保存活动记录` 横幅。 | **立即吸收（C0）**：补齐 `prepare-web.mjs` 与 `background-text.mjs` 的访客态 Fail-Closed 拦截。 |
| Google Antigravity | 官方宿主 | `v2.43.0`（2026-12-22）/ `v2.42.0` | 完整支持 `SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `PreInvocation` / `PostInvocation` / `Stop`；无 Hook 侧强制锁定模型路由官方 API。 | 印证 `token-guard` 定位为 `detect_and_advise_only` 准确，不强行干预宿主内部路由。 |
| Gemini Apps (Windows Desktop) | 官方客户端 | 2026 年 12 月中旬更新 | 新增本地文件夹沙箱、Mini Chat（`Alt+G`）与窗口共享（个人成年账号可用）。 | 继续维持 `awaiting_user` 冻结边界，不自动激活窗口或操作 UIA。 |
| `Waddah0-0/gemini-pc-mcp` | 65⭐ / 2026-12-23 | `v0.3.2`（2026-12-23） | Windows PowerShell 显式路径解析、静态脚本传参、过滤 XML 控制字符。 | 参考其安全加固理念，后续按需纳入。 |
| `andrewngcanton-gif/MCP-SuperAssistant-G` | 1,054⭐ / 2026-12-23 | `v0.3.5`（2026-12-23） | 浏览器扩展循环、图片自动附带与 RTK 压缩。 | AGY 已有原生工具与 `agy-brief` / `agy-run`，不引入第三方浏览器扩展。 |
| `Sword-New-New/Gemini-Bridge` | 400⭐ / 2026-12-24 | `v0.3.0`（2026-12-22） | 免费固定中转、单实例优化与引导统一。 | 不引入公共第三方中转，继续保留现有固定域名 ngrok 通道。 |
| `TKY-27/gemini-web-bridge` | 158⭐ / 2026-12-24 | `v0.1.0-beta.2`（2026-12-22） | 忙碌保护（活跃请求时拒绝更新）、并发编辑校验。 | 仅借鉴忙碌保护理念，继续严格隔离私有协议逆向与 Cookie 导出。 |
| `myesxc/gemini-desktop-bridge` | 1⭐ / 2026-12-18 | 无正式 Release | 常驻 ConPTY shell + 四层命令审批。 | 不引入常驻 ConPTY，仅保留文件交接思想。 |

## 二、GemLatch v0.8.0 校验和存档

官方正式 Release `v0.8.0` `SHA256SUMS.txt`（2026-12-24 实测拉取）：

```text
259fcdb60c43ab1f6289e1e2c82eeec709ed0b489d336fd7357a335ef680c6e8  gemlatch-v0.8.0-windows-x86_64.zip
6d8f2fe956c00bc0f1bf15b8938cfa8199fde03bef55a5cf6669b0fb44740b71  gemlatch-v0.8.0-macos-aarch64.tar.gz
9d7715c08c838e9b22cd5df91b9cf25f8c6c83f4ed9c3ca7744da640dfb5d940  gemlatch-v0.8.0-linux-x86_64.tar.gz
```

> 注：本机当前仍运行 `gemlatch 0.7.2`；待官方 Release 页上传 `v0.8.1` 预编译包与对应 `SHA256SUMS.txt` 后，再按 [UPDATE-PLAN-v1.9.1.md](./UPDATE-PLAN-v1.9.1.md) 执行一次性并行升级（避免短期内两次刷新 Custom MCP App）。

## 三、对 `agy-kit` `/health` 校验的源码级真源发现

审计 `DicSeek/gemlatch` `main` 分支 `scripts/start.ps1` 确认：
1. `v0.8.0+` 的 `/health` 返回 `tool_names` 字符串数组与 `web_lead` 布尔值。
2. 基础安全模式暴露 9 个核心工具：`workspace_snapshot`、`code_outline`、`code_search`、`code_context`、`batch_read`、`safe_patch`、`git_diff`、`scoped_exec`、`rollback_last`。
3. 开启 `--enable-delegate` 后网关新增 `get_pending_task`、`report_task_done` 及 `batch_*` / `workspace_switch`（Worker 端对 Gemini Web 仅暴露 11/12/13 个工具）。
4. 旧版 `agy-kit` 硬编码 `tools >= 14` 会误判部分 `v0.8.x` 端点，因此在 `v1.9.1` 改为**优先按 `tool_names` 核验必选工具、缺失 `tool_names` 时平滑回退 `0.7.x` 计数兼容**。
