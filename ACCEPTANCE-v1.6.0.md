# v1.6.0 分阶段验收记录

2026-12-18 · 第 0、1、2、3 阶段均已完成验证（含真实 Gemini 网页端联调与只读双路并发冒烟），本机已部署至 `~/.gemini/config/`，已同步推送至 main 分支（P4–P5 待评估）。

## 1. 包、路径与配置

- Windows x86_64 ZIP 的 SHA-256 为 12334077292d05e8f08bab087b7e0e252690429531cbe1ceb3cee0160d8dc1c6。初次传输中断，续传后与[官方摘要](https://github.com/DicSeek/gemlatch/releases/download/v0.7.2/SHA256SUMS.txt)匹配才解压。可执行文件 SHA-256 为 328ca1efb3faa58314b6a5958b17cb87188e5304a75ec632cedc63c85ae8fbb5。
- 在原包相邻位置试运行时仍见 Windows 错误 5。相同文件改放本地应用目录后，通过全新运行目录和另一盘中文空格工作根的测试。没有关闭系统防护，没有证明错误根因。
- 切换前没有运行中的 GemLatch 进程。已原子替换安装副本 config.json，旁边保留 config.json.bak-0.6.4-20261218，内容与原配置一致。只改 gemlatchExe 和 allowlist，两个版本的允许列表摘要一致。运行状态随允许列表目录分开。保留原 ngrok、密钥、浏览器、报告路径、旧包和规则。不可删除旧包，ngrok 仍引用其中的程序。
- 本机仅增装 plan-swarm.mjs，未覆盖其他技能或全局配置。没有安装风桥。

## 2. 可复现检查

在仓库根目录运行。最后一项要求已安装的 0.7.2，仅使用随机回环端口、临时工作区、合成允许列表和临时密钥。运行目录由网关自行创建。不会读取真实密钥或启动浏览器。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tests/check.ps1
$config = Join-Path $HOME '.gemini/config/skills/gemlatch-web/scripts/config.json'
$exe = (Get-Content -Raw -Encoding UTF8 $config | ConvertFrom-Json).gemlatchExe
node tests/gemlatch-local.mjs $exe
~~~

| 验收项 | 结果 |
|---|---|
| Windows PowerShell 5.1 / PowerShell 7.7 | 均退出 0，既有七组、12 项专项、清单检查通过。初次写回测试脚本丢失原 BOM 导致 PS 5.1 中文断言失败，恢复原编码后通过 |
| 独立网关 | 版本、/health、initialize、tools/list 精确比对 14 项、batch_read 中文内容通过。仅确认四个 batch 工具已列出，尚未调用真实网页批次 |
| 任务状态 | 普通合成任务 pending → claimed → completed。review 合成任务领取后拒绝普通完成回执，随后取消并核对 cancelled。没有把拒绝误记为只读任务成功 |
| 分发清单 | core、full 隔离安装检查通过。本机副本生成两任务、并发 2 的清单，submitted=false；同路径再次写入被拒绝 |
| 未覆盖 | 真实网页、登录、模型选择、有效授权、网页最终回执、批次恢复、真实工作区写入和省额数据 |

## 3. 真实网页联调与 P3 验收实测（2026-12-18）

在独立合成工作区完成 Gemini Web（Custom MCP App `Gemlatch`，读取/任务领回报工具设 `Allow`，写/执行/回滚工具保持 `Always ask`）真机联调与清理验证；所有敏感连接地址与密钥均已脱敏。

| 阶段 / 用例 | 执行方式 | 关键结果 |
|---|---|---|
| **P2 单路只读 (`Test 1A`)** | `gemlatch delegate --template review` | 退出 0，`completed`，`duration_ms=53684`，`mcp_tool_calls=2`，准确返回 `TOKEN_ALPHA_4927e5` 与 `Verdict: APPROVE`，未混入乙材料标记 |
| **P2 旧版长稿回归 (`Test 1B`)** | `run-gemlatch.ps1 -OutFile ... -RequiredSection @('## 核对结论')` | 退出 0，`extract_method=clipboard_hook`，`chat_cleaned=true`，产出 `1660` 字符、必填章节与标记完整 |
| **P2 双路并发 (`Test 2`)** | `plan-swarm.mjs` + `delegate-batch --max-parallel 2` | 退出 0，`succeeded=2, failed=0, skipped=0`；墙钟 `23,245 ms` vs 累计任务 `45,681 ms`（约 1.96x 加速），两个页签 `target_id` 与会话 URL 完全隔离、零串话、零重发 |
| **P3 离线全量回归 (`9 项`)** | `tests/swarm.mjs`（本地模拟 `/health` + `gemlatch.cmd` + 真实文件锁） | 覆盖 `0.6.4/tools=10` 版本错配拒单（21）、跨入口 `runner.lock` 争用拦截（16）、非法清单拦截（10）、正常双路执行并自动还原工作根、`stop_on_error`、`needs_human`（4）、限流（15）、已取消批次禁续跑（11）与 `--resume` 恢复 |
| **P3 真机双路冒烟 (`4 Neon`)** | `plan-swarm.mjs`（`recon` + `review` + `context_files`）+ `run-swarm.ps1 -MaxParallel 2 -WebModel Neon` | 退出 0，`succeeded=2, failed=0`；墙钟 `207,167 ms` vs 累计 `407,257 ms`；两项各调用 `2` 次 MCP 且零串话；产出脱敏摘要并自动将网关 `root` 还原回工作区 |
| **P2 / P3 合成对话清理** | `cleanup-chat.mjs`（仅清理本次 6 个合成测试会话） | 6 个合成对话均返回 `CONFIRMED_DELETE` 且 `still_in_sidebar=false`，未触碰既有历史对话 |
| **`desktop-control` 缺陷修复** | `tests/update.mjs`（14/14）+ PS 5.1 / pwsh 7 双版本 `tests/check.ps1` | 修复 `saveObservation()` 未读取 `el.elementId` 导致短 ID 报错，以及字符串 `windowId` / `pid` / `title` / `processName` 归一化；回归验证均退出 0 |

### 尚待后续阶段（P4 / P5）

- P4：受限写任务独立工作树、越界拒写、补丁回滚（不含命令副作用）与 High 复核评估。
- P5：与串行对照执行至少 10 对 A/B 样本，验证 2/4/8 路并发完成率、耗时降幅及 High 额度变化。

## 4. 回退

停止派新任务，确认无运行中的任务或网关。对照备份检查当前配置，若切换后有个人修改，仅恢复 gemlatchExe、allowlist 两项，保留其他改动。原配置若未再修改可用备份原子恢复。不得把新版批次状态拷回旧目录。新开会话，确认旧 CLI 报告 0.6.4，按原有单任务链路复核。不要用只接受 0.7.2 的脚本判断旧版成功。回退路径已核对，未实切回旧版。
