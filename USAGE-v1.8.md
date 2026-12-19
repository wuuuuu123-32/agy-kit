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

## 任务中心

打开产物侧栏，展开“任务中心”，手动刷新。支持搜索、定位所在目录、勾选两个版本比较字节大小与首个差异位置（每份最多 16 MiB）。当前会话文件沿用原面板的分组与数量上限，网页按工作区过滤，桌面显示本机 AGY_DESKTOP_ROOT 对应任务。桌面回执校验包含稳定读取，Office 验证可能较慢。不会启动客户端。

默认使用 GemLatch 账本，可指定 AGY_JOBS_DIR。AGY_SCRIPT_JOBS 可指向另一个可信本地目录，每个目录取最近 40 个标准 gl_日期_时间_六位小写十六进制号.json 文件。脚本写入 job_id、workdir、status 和 out_file（绝对路径）。仅在人工验收后记录 content_approved 和 sha256。该状态代表本机脚本声明，不能证明签发者身份。无目录或缺失账本可能为空。停用时收起任务中心，沿用原面板。
