# 阶段交接
- 目标及约束
- 已完成与验证证据
- 产物路径和可复用缓存
- 未通过项及下一步
- 无需重复读取或生成的材料

Git 仓库内可用 agy-resume.mjs。阶段结束以 save 会话号 从标准输入接收精简 JSON。续作先 list 再 resume 会话号，只复查失效证据和未决任务。账本只代表记录状态，不自动派单。操作详见仓库 USAGE-v1.8.md。

在仓库根目录运行 node ~/.gemini/config/scripts/agy-resume.mjs save 会话号，标准输入仅传 UTF-8 JSON。示例

```json
{"goal":"验证功能","constraints":"只读","verified":[{"source":"README.md","result":"入口已核对"}],"jobs":[],"pending":"核对示例","next":"检查命令"}
```

每项一行短句，来源为仓库相对路径，jobs 可列现有 gl_ 任务号。稳定项目事实单独通过 remember 会话号 键 保存，输入仅含 source 和 result，facts 会话号 查看，forget 会话号 键 删除。
