---
name: desktop-control
description: Windows 原生桌面 GUI 操控（Computer Use）：查看运行中的窗口、截取窗口/桌面图像、读取 UIA 无障碍树、并在不抢前台焦点的情况下点击、输入、滚动、按键或启动桌面软件。当用户要操作微信、QQ、Blender、本地桌面软件、看电脑屏幕或做桌面自动化时使用；若是操作网页/浏览器，优先使用 Antigravity 原生 browser 子代理。
---

# Windows 桌面操控（desktop-control）

## 与内置工具的分工
- **网页 / Web 应用 / localhost 页面**：优先用 Antigravity 原生 `browser` 子代理。
- **Windows 本地桌面软件（GUI）**：使用 `desktop-control-mcp` 提供的工具。

## 标准「观察 → 行动」流程
1. 先用 `app_list` 查到目标窗口的句柄/标题/进程，或用 `app_launch` 启动程序。
2. 用 `screen_read`（优先，拿到无障碍树元素 ID 如 `e12` 与 `observationId`）或 `screen_shot`（拿到屏幕截图图像与 `observationId`）观察当前界面；无无障碍树的自绘窗口可用 `screen_find`。
3. 所有变更动作（`click`、`type`、`scroll`、`key`）必须传入刚获得的 `basedOn: "<observationId>"`；若界面发生变化触发过期拒绝，重新观察后再操作。
4. 默认 `focusFallback: never`（不抢用户前台焦点），并做进程身份校验。
