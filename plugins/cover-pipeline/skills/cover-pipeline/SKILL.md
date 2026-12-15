---
name: cover-pipeline
description: 本地 AI 翻唱全流程（分离、移调、换声、混音、技术验收）。当用户说「AI 翻唱」「换声」「用某某的声音唱」「检查翻唱环境」「人声伴奏分离/混音」时触发。
---

# 本地 AI 翻唱流水线（cover-pipeline）

`cover-pipeline-mcp` 完整暴露了本机 `dsh-cover-pipeline`（通过环境变量 `AGY_COVER_PIPELINE_DIR` 指定路径）的 9 个工具：
`cover_doctor`、`cover_setup`、`cover_plan`、`cover_status`、`cover_separate`、`cover_shift`、`cover_convert`、`cover_mix`、`cover_verify`。

## 标准工作流（baseline）

1. 任何翻唱任务开始前，先调 `cover_doctor` 检查 MSST / DDSP 环境、音色权重与磁盘空间（若需切换或发现音色，用 `cover_setup`）。
2. 先做 **25 秒试听段（pilot）**：裁 44.1 kHz 浮点 WAV → `cover_separate(karaoke: true)` → 只换主唱、保留原和声（`cover_convert(mode: "pilot")`；非八度 key 时同步用 `cover_shift` 处理伴奏与和声）→ `cover_mix(profile: "standard")` → `cover_verify` 技术验收。
3. 交付 pilot 让用户试听确认音色与 key 后，再建新目录跑完整整曲 `mode: "full"`。
4. 完整参数细节与坑位参见上游 `dsh-cover-pipeline/README.md`。
