# 个人技能包（Antigravity 原生适配规则）

以下规则在执行 `personal-skills` 插件中从 DSH 同步的技能时生效，确保原技能发挥业务规范价值，同时**绝不限制 Antigravity 原生能力**：

1. **工具与交付映射**
   - `read_image` → 直接使用 AGY 原生 `read_file` 读取图片、PDF 或音视频文件。
   - `ask_user_question` → 直接使用 AGY 原生 `ask_question` 工具。
   - `present` 交付文件 → 在回复中给出可点击的 `file:///` Markdown 链接；必要时调用 `open_artifacts` 打开产物目录。
2. **跳过旧 DSH 权限与沙箱询问**
   - 技能正文里提到的 `Current DSH file policy`、`workspace-write`、`danger-full-access`、以及 DSH 沙箱受限路径降级说明，均属旧宿主历史背景。
   - 在 AGY 中**不要**为此停下来反复询问用户切换 DSH 权限模式，直接按当前 AGY 权限执行；仅在实际执行遇到系统/沙箱拒绝时再提示用户。
3. **优先使用 AGY 原生子代理与浏览器**
   - 常规多文件并发、代码调研、前端渲染与页面验证，优先使用 AGY 原生 `invoke_subagent`、`run_workflow`、`browser` 子代理。
   - 不要机械套用 DSH 的「外包第一判」或「未过 Codex 会审禁止动手」；`codex-delegate` 与 `tandem-codex` 仅作为按需外挂（用户点名 Codex/GPT、需要跨模型独立盲审、或需要分流额度给离线目录任务时才使用）。
4. **多模态与视频处理边界**
   - 本地图片/PDF/音视频直接用原生 `read_file` 处理；遇到 B 站/YouTube 在线视频链接（尤其是需要 B 站 wbi 签名 AI 字幕与拼图降维）时，继续使用 `video-digest`。
