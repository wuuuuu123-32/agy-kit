# 公共工作流核心与只读概览

本次改动落在 agy-workflow 和 scripts/work。仍使用现有工作库，无需迁移、清库、重配 Codex 或安装 npm 包。控制中心目前以本地文字快照提供，不创建模型会话，不向远程查询额度，不接管窗口。

## 在 AGY 中使用

- “现在有哪些事等我？” 请求本项目最近登记的任务摘要。未登记的旧聊天不会自动导入。
- “先看能不能继续，不要切换。” 先预览一个任务，文件已变或作业情况不清时先核对。
- “暂停这里，处理完临时问题后回到原任务。” 保存任务位置和关键文件的相对路径、摘要。临时任务结束会重新核对。暂停不会终止已经提交的外部任务。
- “把原设计的每一条要求和本次测试对一下。” 检查结果分通过、失败、证据不足和有理由跳过。没有原始回执就不能凭模型的表述认定通过。

以上是 Skill 触发示例。实际是否执行应以本次工具记录为准。

## 调用和集成

在仓库根下，PowerShell 直接查看本地状态。已安装时把 $cli 指向安装目录中的 scripts/agy-work.mjs。工作区是登记时指定的目录，不自动上溯到 Git 根。

```powershell
$cli = '.\scripts\agy-work.mjs'
node $cli snapshot control-center --short --workspace "$PWD"
node $cli snapshot show --short --workspace "$PWD"
node $cli snapshot show --workspace "$PWD"
node $cli task preview --workspace "$PWD" --taskId T-example
```

带 JSON 的调用仍需显式 `--stdin`，测试时用独立 `--db`。CLI 默认写出 JSON。工作区最多取 50 项，记录时间与本次读取时间不同。没有任务记录时，不能据此判断外部作业不存在。

- `snapshot control-center --short` 返回 `data.controlCenterText` 和各组计数。按完整快照分组，受阻、取消和已完成分列。需要所有明细时去掉 `--short`。
- `snapshot show --short` 返回 `data.summary` 和前五项的编号、状态与修订号。检查 `truncated` 和 `unknowns`，按需用 `snapshot show <任务编号>` 核对文件、作业与时间。指定编号无匹配只代表本项目未找到该编号。
- 遇到 `WORKSPACE_MISMATCH` 核对工作目录与工作区键。遇到 `SNAPSHOT_UNAVAILABLE` 或 `SCHEMA_UNSUPPORTED` 保留工作库，先核对读取权限、写入活动与软件版本。
- `--db 路径` 和 `--db=路径` 均可指定工作库。`task clear` 会清空所选工作库的整个任务索引。带编号或工作区筛选时会拒绝执行，避免误清除其他项目。

|入口|读取与副作用|
|---|---|
|snapshot show|只读事务、工作区过滤和脱敏摘要。静止库不创建辅助文件，活跃库读已提交的 WAL。无法保证一致时标未知。|
|task preview|当前工作区内先预览，不写焦点、作业或任务。多项需选。明确的工作区键可以用 workspaceKey 指定。|
|task reconcile|旧接口保留，纯对账，不再自动将完成写为取回。|
|task resume / finish|可能修改任务、焦点。先检查 data.state 及 reconcile.needsReview。焦点回到原任务不表示允许继续改原稿。|
|task update|明确记录本次观察与证据，带 expectedRevision 和独立 operationId。相同操作标识仅可复用同一内容。旧版未保存内容指纹的操作无法确认，返回 OPERATION_CONFLICT，先读原任务。|
|task handoff|短交接附约束、证据引用和摘要、修订号、未完成或待取回作业，不附作业正文。|

文件证据用 evidence 数组中的 ref 和 digest，ref 为相对路径，digest 是小写 SHA-256。传工作区目录时以当前磁盘内容为准，不信旧摘要。无目录模式允许旧调用方显式给出 currentDigests 做逻辑标识对照；没有观测就是 unknown。目录联接越界不可复用。缺失、变化或状态不确定先核对，不能把任务操作 ok 当作内容通过。

作业按 backend 和 jobId 区分。receipts 优先用 backend:jobId，同名冲突不采信裸编号。completed 只表示外部完成，需实际取回后用 task update 的 jobRefs 记录 retrieved 和 payload.resultDigest。该摘要由受信任的取回适配器对结果计算，不能填占位值。读侧校验格式与关联，不自动读取外部结果正文。旧 retrieved 没有摘要时按不确定处理。只读核对传入的最新回执不会持久化；需要保存时单独 update。尚未自动跨库收集 Bridge、桌面接力或账号信息。

## 给测试程序接入复验

1. review plan 指定 workspace、designRef、criteriaVersion 以及各项 id、text、targetRef。targetRef 绑定一个工作区内的相对目标文件。若需验证一组文件，先由测试程序维护并核对受测清单。只有明确允许跳过的项设置 allowSkip。
2. 由本地测试适配器使用下述接口。回调只接受受信任的进程内代码，返回实际整数退出码。输入 JSON 不能指定命令。回执另存到已批准、不会提交的本地工作区子目录，路径相对于 workspace，保持字节不变。
3. review verify 传同一 workspace、designRef、reviewCycleId、localEvidence 和 checks。检查 data.overall、unresolved、unexpected、checks。外层 ok 只表示执行完校验。缺项、重复、未经允许的跳过、仅有 verified 标志、文件变化、旧轮次或不一致的证据均不能整体通过。只有已登记的判据能获得整体通过。

```js
// 供受信任测试适配器集成，runSuite 是已有测试函数。示例使用唯一文件名。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runRecordedCheck } from './scripts/work/evidence.mjs';

export async function collect(workspace, runSuite) {
  const id = randomUUID();
  const ref = '.local-results/' + id + '.json'; // 先准备已授权、已忽略的本地目录
  const run = await runRecordedCheck({
    workspace, targetRef: 'src/example.mjs', designRef: 'D1', criterionId: 'R1',
    criteriaVersion: 'v1', reviewCycleId: 'V1', id,
  }, runSuite);
  writeFileSync(join(workspace, ref), run.text, { flag: 'wx' });
  return {
    workspace, designRef: 'D1', reviewCycleId: 'V1',
    localEvidence: [{ ...run.evidence, ref }],
    checks: [{ id: 'R1', verdict: run.outcome, evidence: [id] }],
  };
}
```

回执格式 agy.check.v1 绑定目标摘要、回执摘要、时间、判据、设计、轮次及结果。核验仅验证文件内容与关联，不能证明回执的作者身份或测试覆盖范围。不要让被复核的模型自行填写通过回执。原来只保存编号的判据需先重新登记目标再跑检查。

## 验证和回退

运行 `node --test tests/seven-upgrades.mjs tests/work-foundation.mjs`，完整回归仍按仓库说明依次使用两个 PowerShell。安装器自动收集 scripts/work 下模块，安装前可用 -DryRun -SkipPlugins -SkipGemlatch 预演。回退应整体恢复同一次安装的工作脚本和 Skill，保留任务库及后续个人记录。旧程序不理解新的操作结果格式，回退后不要盲目重放历史操作。
