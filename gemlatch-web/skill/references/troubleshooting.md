# Gemini Desktop 托管接力排错速查

> 本文档为 [SKILL.md](../SKILL.md) 的按需故障参考表，仅在遇到异常状态、中断或回写疑问时读取；平时派单无需预加载。**核心红线：注册或发送状态不明时遵守 `neverRedispatch`，禁止改名绕过或重复派发。**

## 一、恢复前先核对 7 项现有信息

只读收集以下状态（字段名以 CLI 实际输出为准，不要靠猜）：

```text
job_id / 原 workdir / host 状态 / 发送意图记录 / 实际发送证据 / 已登记文件与回写状态 / neverRedispatch
```

常用只读核查与原单恢复命令：

```powershell
$S = Join-Path $HOME '.gemini\config\skills\gemlatch-web\scripts'
node "$S\gemlatch-cli.mjs" status --job <job_id> --workdir <原工作目录>
node "$S\gemlatch-cli.mjs" host await --job <job_id> --workdir <原工作目录>
node "$S\gemlatch-cli.mjs" collect --hosted <job_id> --workdir <原工作目录>
```

## 二、常见故障处理表

| 现象 | 先确认什么 | 最小恢复动作 | 明确禁止 |
| :--- | :--- | :--- | :--- |
| `unsafe_window` | 目标窗口是否正确、是否最小化、是否已有发送意图或已实际发出 | 恢复正确窗口并重查原任务状态；仅确认**未发送**后再沿原流程继续 | 无条件重复发送、改用 `desktop-control` 强点 |
| `host_not_started` | 当前 `--workdir` 是否与建单时一致、原宿主是否存活 | 补齐**原 `--workdir`** 后重试只读查询或 `collect --hosted`；确需起宿主则按 `host ensure` 处理 | 换个目录新建同一任务 |
| `check_registration` | 注册记录、已有 `job`、产物、发送意图（此状态覆盖注册阶段各类异常，并非唯一指指纹冲突） | 沿原 `job` 只读调查并核对状态；若带 `neverRedispatch: true`，停止派发等待人工核查 | 一律当作指纹冲突、绕过保护重派 |
| 改名重跑仍命中旧任务 | 是否返回复用/已有登记及产物指纹 | 直接核对并复用原任务与已有产物，按需走 `relay revise` | 仅靠改文件名试图制造新单 |
| 等待中断 / 超时 | 托管任务与宿主进程是否仍在运行 | 执行一次 `host await --job <id> --workdir <原目录>` 继续观察原单 | 未查清原任务状态就另开新单或转无头 Web |
| 已收到响应但未完整回写 | 格式校验、目标路径、回写记录与内容终审 | 显式运行 `collect --hosted <id> --workdir <原目录>`，局部手改后 `relay revise` | 把“已收到响应”直接当成“交付完成” |

## 三、两个关键边界说明

1. **`unsafe_window` 不只由最小化引起**：还可能是目标窗口不匹配、草稿未清、权限弹窗或前台被接管；始终按「确认未发 / 已发 / 未知」三分法处理。
2. **`check_registration` 与 `neverRedispatch`**：这是防止重复发送的 fail-closed 保护。即使确实是因为规格指纹碰撞导致，也应先确认原任务是否未发送并妥善停办，绝不要盲目改名重试。
