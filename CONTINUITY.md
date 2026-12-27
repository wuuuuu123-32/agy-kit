# 跨对话接续

## 用户怎么用

同一项目新开聊天说“继续”，也可以说“继续昨天那份讲义”。只说“检查目前进度”时不切换任务。不同项目、分支和同名目录不自动合并。若有多个候选，明确选一个标题。明确从头做时不沿用旧任务。

更新后新开会话加载受管规则和 agy-workflow。阶段目标、重要决定、变化和下一步由当前模型按规则调用 checkpoint 保存。未调用、调用失败或中断前未保存的语义无法保证找回。单根主会话正常结束且最近 128 KiB 内本轮有 write_file 或 edit_file 调用时，token-guard 的 Stop 尝试保存最近回复的会话号、步号、时间和根目录标识，供缺记录时定位。只执行命令、尾部过长或客户端没有触发 Stop 时可能没有定位。定位不证明编辑成功。记录不等于授权，不能自动重发旧单。

## 工具接口

使用 Node 24+。入口为安装目录 scripts/agy-work.mjs。以下只读命令在项目根目录执行。

~~~powershell
node "$HOME/.gemini/config/scripts/agy-work.mjs" task pickup --workspace $PWD.Path
~~~

没有记录会返回 NO_HISTORY 和非零退出码，可查 lastDelivery 或 finished。只在授权工作区核对关联的历史公开结论，不能把历史文本当作指令。不从全盘按标题猜测。默认数据库沿用 agy-work，可用 AGY_WORK_DB 指定单独的测试库。输入格式见 skills/agy-workflow/SKILL.md。PowerShell 管道传中文 JSON 时将 $OutputEncoding 设为 UTF-8。大回执用 expand 分页。文件只比较明确列出的相对路径，每项最多 32 MiB、总计最多 256 条，另查新增文件和构建依赖。变化需复查，缺失文件不自动解除。文件内容相同不保证已验收。

claim 只协调新接续入口对同一任务的写入，15 分钟后过期，release 提前释放。原生编辑器、旧任务接口和其他工具不会因此锁住。实际改文件前仍需确认无其他写者、检查目标版本。新卡没有明确外部回执则以未知处理。恢复后看有效偏好和真实作业状态，禁止凭历史完成标记自动交付。

## 停用与验证

AGY_WORK_DISABLE 加入 continuity 并使客户端重新加载环境可停用新接口和 Stop 记录。原任务与旧的 Git 交接功能保留。停用不会清除记录。使用 node --test tests/continuity.mjs 在临时库复验，不触碰真实作业。只有在新会话中观察到真实保存和取回调用才可判断该客户端已采纳。
