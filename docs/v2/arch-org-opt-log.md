# 架构与组织优化记录

基线为 2159ba6。每轮先复现问题，删除冗余路径，优先局部优化，只自动化有明确判据的检查。仅使用隔离测试数据，提交前检查工作区和暂存差异。

## fix(memory): 跨分块丢弃超长记录直至换行

A 轮复现了超长行尾段误入候选。沿用 2 MiB 上限和 offset，跨调用只保存丢弃状态，换行后恢复解析。memory-and-quota 的 M5、跨块两例通过。

## fix(memory): 按项目隔离同文候选的拒绝记录

B 轮先复现 A 项目拒绝后 B 项目同文候选消失。拒绝记录保留作用域，移除全局文本匹配。无作用域旧记录沿用候选指纹，无需迁移。M5、跨块与提案相关定向检查通过。

## fix(install): 预演与同步共用规则计划并在复制前检查预算

C 轮复现了超限预演仍就绪。删除重复合并算法，统一创建、追加、替换、损坏标记与预算判断。只序列化脱敏统计，写前重新检查目标。v190-step1 的 SyncGlobalRules 两项分别通过 PS 5.1 和 pwsh 7 隔离安装测试，后者通过 AGY_TEST_INSTALL_SHELL=pwsh 选择。

## perf(test): 补齐 Helium 选测路由与模板同步覆盖

D 轮实测单改记忆候选、帮助或配对脚本均触发全量，规则模板却漏选同步测试。复用选测表和 Set 去重，保持未知文件、共享入口及发布全量。v202-matrix、E05、R01 选测断言通过，未推算节时。

## fix(package): 用必装清单统一脚本分发与源缺件预检

E 轮删除隔离源的 agy-pairs 后原预演仍成功。将安装器的三个固定文件列表归入必装清单，补齐验收 Skill，保留 SkipGemlatch。core/full 干净预演文件名集合前后摘要一致（111/171），v202-package、v190-step1、v202-health 共 11 项通过。

## fix(verify): 核对被安装清单遗漏的核心和接力依赖

F 轮隔离安装后同时删除基准文件及清单项，原 ship verify-install 错误通过。统一检查核心、显式托管的 GemLatch 与已选插件，保留显式对照表。T14 和完整安装缺件测试通过，覆盖跳过接力与接力缺件。文本输出只展示前 25 个错误，断言改用完整 JSON。

## fix(verify): 对齐发布预检与仓库规则字节上限

G 轮实测恰好 15000 B 在发布预检仍退出 0。统一硬上限，13500 起提示偏紧，仓库链接测试同步约束模板小于 9000 B。隔离 14999/15000 边界及模板断言两项通过。

## refactor(work): 消除提案与候选发现的循环导入

H 轮发现两个命令入口互相导入，且独立维护相同目录及 JSON 读写。提取共用分类和存储约定，复用 core/digest，旧分类导出保留。同步必装清单、选测、安装副本动态导入。分类、抑制、续读和打包等 7 项通过。

## docs: 更新协作和故障定位入口并覆盖全部 docs 链接

I 轮定位到协作导航仍只指向旧 DSH，文档测试仅列出 6 个 docs 文件。按真实问题补充入口与最小测试映射，标记历史实验范围，自动枚举 docs 下的 Markdown。链接和规则预算两项通过。

## refactor(health): 单次体检复用同一安装清单快照

J 轮测得一次 effective 检查重复读清单 3 次，可能混用批次。把漂移比对移入已有 manifest 模块，按调用传递同一快照，复用摘要函数，不跨次缓存。计数降至每次 1 读，换批后可见新批次。损坏清单、缺件及生效证据等定向检查通过。

## fix(cli): 为未知操作统一返回安全帮助并正确解析前置布尔值

K 轮复现 proposal 等入口未知操作无提示、--short false 错认组名、constructor 帮助内部错误。集中在 CLI 输出补只读示例，保留错误码，限定帮助表自有键并按字面量插入路径。daily-cli 和 v2-contracts 三项帮助测试通过。

## fix(cli): 区分内部交付书签与只读续作入口

L 轮复现帮助给出的 task bookmark 实际返回 UNKNOWN_ACTION。书签只在 token-guard 校验主会话后写入。移除不可执行示例，帮助改指只读 pickup，未向 CLI 开放写入权限。真实帮助示例及 Stop 隔离用例两项通过。

## fix(package): 选装插件时校验配套 Skill 和规则

M 轮移除隔离副本的 tandem Skill 和个人技能路由规则后，full 预演仍通过。将现有 7 份入口文档按所属插件登记，不纳入个人配置。full 缺件阻断、core 跳过和正常安装校验共两项测试通过。

## 2026-12-30 隔离验收汇总

代码候选为 9efb5d8，基线为 2159ba6。按提交顺序 A 至 M 各自独立。全部使用合成数据和隔离目录，未部署、未推送。

| 验证范围 | 结果 |
| --- | --- |
| 最终 Node 24.21.0 组合测试 | 73/73，0 跳过，34.23 秒 |
| Windows PowerShell 5.1 与 pwsh 7 安装维护 | 两端均通过预演、部分安装、缺件和退役回滚 |
| 两个宿主的 core 与 full 临时安装 | 四组分别为 1 或 9 插件，规则 4465 B，缺件及漂移均为 0 |
| 两端 full 离线 MCP 与 ship verify-install | 初始化和工具枚举通过，分别比对 167 项受管文件 |
| 清单与源码、规则和编码 | 必装项均有源文件，模板小于 9000 B，tests/check.ps1 的 UTF-8 BOM 保留 |

组合测试在隔离环境运行，命令如下。

```powershell
node --test --test-concurrency=3 tests/memory-and-quota.mjs tests/evolution-and-control-center.mjs tests/v202-matrix.mjs tests/v2-contracts.mjs tests/daily-cli.mjs tests/continuity.mjs tests/p1-contracts.mjs tests/v2-links.mjs tests/v202-package.mjs tests/v190-step1.mjs tests/v202-health.mjs
```

没有执行全量双 Shell 发布回归。发布时仍须核对整合版本、运行完整回归并检查脱敏范围。此次未测在线模型消耗，不能推断额度节省。剩余任务状态机、通知投递和接力进程缺少可证明的低风险拆分收益，保持原样。若要整体撤回，按 M 至 A 逆序 revert，尤其先撤回依赖新清单和共享分类模块的改动。
