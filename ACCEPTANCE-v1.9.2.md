# agy-kit v1.9.2 验收记录

> 日期：2026-12-25 · 范围：纯仓库隔离离线验收（保护运行中的离散数学对话，本轮未覆盖部署本机运行态）

## 1. 验收项对照表

| 编号 | 验收场景 | 状态 | 依据 |
|---|---|---|---|
| 1 | 头像放行 / 访客拦截 / `AccountChooser` 不误认已登录 / 信号冲突判 `auth_unknown` | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 1 + `v191` (`4/4`) + `v181` |
| 2 | 新标签页慢渲染 / 缺模型按钮报 `missing_items` / 不跨标签不降级 | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 2 + `tests/model-policy.mjs` (`MODEL_POLICY_EXIT=0`) |
| 3 | 专用窗口归属保护（个人 Chrome 零操作 / 子进程排除 / 端口冲突拒绝） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 3 + `tests/quiet-browser.ps1` |
| 4 | 防重派规则与原子台账（`logical_task_id` / `submitting` / `send_unknown` 零重派） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 4 |
| 5 | 退出码 22 诊断细分（无进展超时 / 缺复制按钮 / 错结束标记不覆写旧成品 / 零正文泄露） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 5 + `tests/extract.mjs` + `runner.fixture` |
| 6 | 原单只读恢复（优先 `targetId` / 重开 / 跳转首页不报已删除 / 标识不符拒绑 / 保留会话） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 6 + `runner.fixture` (`recover_preserve_chat`) |
| 7 | 9 天拆 11 批合成任务（pilot 先行 / 第 3 批禁重派 / 共同故障暂停 / 单元隔离 / 未知用量不补零） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 7 |
| 8 | Desktop 合规目录（不合规且空闲时创建新空目录保留旧目录 / 活动队列拒改） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 8 + `tests/desktop.mjs` (`9/9`) |
| 9 | `install.ps1` 热修漂移防护（默认备份跳过 / `-ForceOverwriteDrifted` 覆盖 / 清单生成） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 9 + `check.ps1` core/full/selected |
| 10 | `agy-health --effective` 与任务中心（排除模拟单 / 显式证据 / `stage`/`reason`/`can_recover`/`forbid_redispatch`） | ✅ 通过 | `tests/v192-reliability-and-recovery.mjs` 用例 10 + `tests/tasks.mjs` |
| 11 | 双 Shell 全量回归（PS 5.1 + pwsh 7） | ✅ 通过 | PS 5.1 与 pwsh 7 均已跑通全部套件（`model-policy.mjs` 修复 `editorSupported` 兼容后复测退出码 `0`，`v192` `10/10`、`v191` `4/4`） |
| 12 | 脱敏扫描 | ✅ 通过 | `email=False`, `ngrok_url=False`, `secret_tok=False`, `hardcoded_user=False` |
| 13 | 本机部署 `~/.gemini/config/` | ⏸ 刻意延后 | 离散数学对话仍在运行，按用户要求严格隔离、零写入本机配置 |
| 14 | 在线合成单验证（短文/长文 + 原单复测读回） | ⏸ 未实测 | 待离散对话结束且专用通道完全空闲后人工确认执行 |
| 15 | 七天真实任务观察（每百单重派 / 读回率 / 人工介入 / AGY 开销） | ⏸ 待观察 | 上线部署后统计 |

## 2. 本轮回归中发现并修复的兼容性问题

1. **`gemlatch-cli.mjs` `openAuthWindow`**：无 `--confirm-ui` 时恢复返回 `status: 'confirmation_required'`（保留 `v181` 契约）并附带 `pending_auth: true, auth_state: 'auth_required'`；仅 `--focus-mode` 返回 `status: 'pending_auth'`。
2. **`install.ps1` `Get-FileSha256Hex`**：改为零模块依赖的 .NET `SHA256` 流计算，消除 `pwsh 7 -> powershell.exe 5.1` 嵌套调用下 `Get-FileHash` 模块未自动加载错误。
3. **`web-auth.mjs` / `prepare-web.mjs`**：在 `BUILD_AUTH_PROBE_JS` 安全判断 `typeof document.querySelector === 'function'`，修复 `tests/model-policy.mjs` 最小 mock DOM 兼容（真实浏览器仍严格强制编辑器就绪检查）。
4. **`tests/v192-reliability-and-recovery.mjs` 用例 5**：将 `--timeout-ms` 由 `8000` 调为 `12000`（扣除 `pollReserveMs=6000` 后留足 `no_progress_ms=3000` 触发窗口）。

## 3. 离散数学对话结束后的安全部署步骤

待离散数学任务完全结束、确认无活跃 `gemlatch-cli.mjs` / `runner.lock` 占用后，执行：

```powershell
# 1) 先不加 -ForceOverwriteDrifted 演练检查漂移文件并自动备份
powershell.exe -NoProfile -ExecutionPolicy Bypass -File E:\agy\agy-kit\install.ps1 -RegisterGemlatchMcp -SyncGlobalRules

# 2) 确认本地 4 份热修已全部被 v1.9.2 吸收后，覆盖部署并生成哈希清单
powershell.exe -NoProfile -ExecutionPolicy Bypass -File E:\agy\agy-kit\install.ps1 -RegisterGemlatchMcp -SyncGlobalRules -ForceOverwriteDrifted

# 3) 只读核验实际生效与零漂移
node "$HOME\.gemini\config\scripts\agy-health.mjs" --effective --pretty --repo-root E:\agy\agy-kit
```
