# v1.8 本地工具

## 续作

在已提交过的 Git 工作树中使用。脚本路径可换为本机安装目录。阶段切换前仅填写脱敏摘要，不保存原始请求、秘密和个人路径。会话号由调用方指定。

```powershell
$tool = "$HOME/.gemini/config/scripts/agy-resume.mjs"
$OutputEncoding = [Text.UTF8Encoding]::new($false)
'{"goal":"核对文档","constraints":"只读","verified":[{"source":"README.md","result":"已核对入口"}],"pending":"检查示例","next":"核对命令","jobs":[]}' | node $tool save demo
node $tool list
node $tool resume demo
'{"source":"README.md","result":"使用 Node 24"}' | node $tool remember demo runtime
node $tool facts demo
node $tool forget demo runtime
node $tool clear demo
```

jobs 可填交接任务号。非默认账本用 AGY_JOBS_DIR 指定。list 只列最近十条，resume 检查 HEAD、Git 状态清单和指定来源文件 SHA-256，内容不变仅代表文件仍一致。Git 状态清单不能检测已修改文件的再次编辑，关键输入必须逐项列出。每项限仓库内 32 MiB。缺失、变化、不可读时重查相关结论，版本变更时另查未列出的依赖。禁止据记录自动重发。

默认存入用户 .gemini/agy-resume，按仓库、工作树和分支隔离。事实在同一分支的会话间共享，重复 remember 同一键即可纠正。clear 只移除指定会话。停用时退回 HANDOFF.md。
