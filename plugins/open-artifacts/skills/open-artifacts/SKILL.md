---
name: open-artifacts
description: 一键用 Windows 资源管理器打开当前对话真正产出过文件的产物文件夹，或列出本会话产物目录清单。当用户说「打开产物」「打开产物文件夹」「打开输出目录」「文件放哪了」「打开 Blender 产物」时立即触发。
---

# 打开本会话产物文件夹

调用 `open-artifacts-mcp` 提供的工具：

- 用户要直接打开文件夹时，调用 `open_artifacts`（传入当前 `conversationId` 与工作区路径提示；如用户明确说「打开 Blender 产物目录」传 `preset: "blender"`，说「打开 AGY 内部产物」传 `preset: "brain"`）。
- 用户只想查看清单时，调用 `list_artifacts`。
- 若返回多个候选目录，把清单清晰列给用户，确认后传 `index` 打开。
