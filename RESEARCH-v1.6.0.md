# v1.6.0 技术调研与隔离验证

本文保留升级前 0.6.4 调研基线。当前进度见 [0.7.2 验收记录](ACCEPTANCE-v1.6.0.md)。

2026-12-18 · agy-kit 789f9b9 · Windows / Node.js 24.21.0

**决策建议**　先在现有 GemLatch 路径上解决任务绑定和本机回执写入，再增加受限任务。风起浏览器提供设计参考，首版不引入浏览器分支、风桥桌面端、付费服务或额外常驻进程。按以下顺序完成了源码调研和本机验证。

## 一、风起浏览器的隔离与自动化

研究对象为官方 [Windrise Browser a36051d](https://github.com/WindriseAI/windrise-browser/tree/a36051de146550feb6f181af982ae17104c11a7f)。仓库 README 标注 Chromium 158、AGPL-3.0。上游 Git LFS 的一张文档图片返回 404，使用 Git 对象直接读取文本。没有构建或运行发行版。以下是仓库包含的 BrowserOS 模块行为，不能据此认定风桥发行版开放了全部 MCP 接口。

| 源码 | 确认的机制 | 对 kit 的意义 |
|---|---|---|
| [profiles.rs](https://github.com/WindriseAI/windrise-browser/blob/a36051d/packages/browseros-agent/crates/browseros-core/src/profiles.rs)、[browser_profiles.rs](https://github.com/WindriseAI/windrise-browser/blob/a36051d/packages/browseros-agent/crates/browseros-mcp/src/tools/browser_profiles.rs) | 发现、选择和加载分开处理。资料标识和运行中上下文标识各自独立。名称有歧义就失败，加载不创建窗口，也不完成任务绑定 | 不按窗口标题猜身份，重启后重新确认。不要将浏览器专属接口直接套在普通 Chrome 上 |
| [browser_target.rs](https://github.com/WindriseAI/windrise-browser/blob/a36051d/packages/browseros-agent/crates/browseros-mcp/src/tools/browser_target.rs) | 宿主保存逻辑任务绑定，未显式绑定时可落到默认资料 | kit 自动化只认专用浏览器实例，未能确认时退出，不回退到用户默认窗口 |
| [cdp_policy.rs](https://github.com/WindriseAI/windrise-browser/blob/a36051d/packages/browseros-agent/crates/browseros-core/src/target/cdp_policy.rs) | 逐方法校验参数，拒绝未知字段 | 分开定义准备、提取、清理各自允许的动作。方法校验本身不能保证只读 |
| [标签页说明](https://github.com/WindriseAI/windrise-browser/blob/a36051d/docs/neo/tabs-and-isolation.mdx) | 标签组标记任务归属，仍可能看到其他页的标题和地址 | 分组便于识别，不能代替独立资料目录或文件系统访问控制 |

### 映射到 agy-kit

[prepare-web.mjs](gemlatch-web/prepare-web.mjs) 对符合首页条件的标签用 find 取首个；[extract-last-reply.mjs](gemlatch-web/extract-last-reply.mjs) 已拒绝重复会话 URL；[cleanup-chat.mjs](gemlatch-web/cleanup-chat.mjs) 已检查菜单、链接和弹窗唯一性。改进优先放在派单前。

1. **实例**　对专用 Chrome 实例做独占检查，绑定调试端点、浏览器实例标识和任务编号。仅记录非敏感摘要。不同进程争用同一工作区可切换网关时也须串行，锁覆盖工作区选择至回收。遇到持有者状态不明先停止。
2. **标签**　零个干净首页才新建，一个才复用，多个则停止并返回数量。记录目标 ID、新建标志及派单前会话集合。先验证 0.6.4 是否沿用该目标；若另开页，必须能从回执和新增集合唯一关联。准备脚本选中了某页不能证明 CLI 使用了该页。
3. **收尾**　核对回执、会话地址和 AGY_END。身份冲突不覆盖、不清理；实例重启后只允许经已有恢复流程重新匹配并校验正文，禁止沿用旧标识删除会话。原有提取时限和备份约束保持不变。
4. **测试**　补零、一、两个首页，旧页复用、目标中途消失、重启、同 URL 两页、并发争用、恢复后不清理。只用离线替身。暂不移植 Chromium 补丁或 AGPL 代码。

## 二、GemLatch 本机能力

本机安装配置指向的二进制自报 **0.6.4**。对照 [v0.6.4 源码](https://github.com/DicSeek/gemlatch/tree/4af086a51abb3373b4479779eadc169663dce962) 与本机帮助，未核验构建摘要。不要套用最新上游的并发说明。

| 证据 | 结果 |
|---|---|
| 本机 --version、delegate-batch --help | 支持清单式串行批处理和 stop-on-error。未验证并发，规划按单任务处理 |
| delegate --help | 支持 allow-write、forbid-write、acceptance、验收重试上限、cross-review。当前 [封装](gemlatch-web/run-gemlatch.ps1) 支持 Template、上下文、附件、报告等，未透传上述写入和验收参数 |
| task submit --help | 可脱离 Chrome 向本地任务总线提交。该入口未列出 delegate 的两项写入范围参数，不能用它替代带范围限制的正式派单 |
| 独立测试进程 initialize、tools/list | 成功。仅回环随机端口、一次性测试材料、独立允许列表和工作根，启用委派，禁用任意 shell，文件系统为 sandbox。下列十项均已列出 |
| batch_read | 成功读取合成单行 sample.md，内容与行号一致。未读真实项目材料 |
| task submit | 未通过。首次创建运行目录遇到 Windows 错误 5。预建独立目录后可启动，提交仍在 .runtime 下端口目录的临时文件处返回 HTTP 500、拒绝访问。未取得任务编号，未验证状态、取消、回报与验收。未证明生产实例有同一问题 |
| node tests/extract.mjs | 通过既有七种离线情形，含重复页拒绝、标识、顺序及 8000 字提取。未运行完整双版本回归 |

十个工具按职责分组。只有 batch_read 实际执行了业务调用。

- 只读定位与核对：workspace_snapshot、code_outline、code_search、batch_read、git_diff。
- 修改和执行：safe_patch、scoped_exec、rollback_last。按[该版本工具说明](https://github.com/DicSeek/gemlatch/blob/v0.6.4/src/tools/mod.rs)，回滚只覆盖已快照的补丁，不能撤销命令副作用。
- 任务交接：get_pending_task、report_task_done。

### 建议实施与放行条件

1. **优先排除写入问题。** 参照 [runtime_state.rs](https://github.com/DicSeek/gemlatch/blob/v0.6.4/src/runtime_state.rs)，运行目录位于允许列表所在目录下，独立于工作根。用新的隔离目录检查进程身份、创建目录、临时文件写入及原子替换，核对系统应用控制记录。保留系统保护，不改生产配置。仅当合成 submit → status → cancel → status 成功后才测试回报。不要在已有任务的网关上执行取消。
2. **先做有答案的资料核对。** 使用三份脱敏合成材料和预设答案，限制可见材料，禁写并确认拒写有效。网页端按来源返回短证据，High 复核。并列测本地脚本、现有长稿路径和网页核对，计入等待与返工。不能只凭 review 模板认定只读。
3. **再试受限修改。** 独立工作副本只允许一个指定文件，拒绝越界和额外改动，验收预设由 kit 固定。验证通过、失败、超时、意外多文件变化、补丁回滚各一例。禁止自动合并。启用服务端验收时禁用文本哨兵兜底。代码任务独立验收，不沿用正文最小字数。
4. **最后评估串行批处理。** 每项独立编号与回执，失败即停，只恢复未完成项。跨模型会审继续用 tandem-codex；网页同模型复查单独记录。需要并发时另开升级评估，先回归工作区切换与跨任务隔离。

现阶段保留 [全局规则](rules/GEMINI.example.md) 的长稿和跨材料门槛。研发试验未改变实际路由。未连接已登录浏览器、启动隧道、发送网页任务或测量实际节省额度。
