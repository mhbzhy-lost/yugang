---
name: look
description: 查看一张会话内图片的内容（普通看图或提取 PNG 正向 prompt）。
---

- `ref` 仅限当前会话沙盒内的 `inbound/…`、`gen/…` 图片路径（即消息里 `[图片 …]` 括号中的引用）。
- 主模型直读（inline）时返回图块（GIF 抽帧）；本轮已内联附图的返回 `look_already_inline`，直接查看附图即可。已 OCR 转写但未附原图的纯文字图，如需查看画面或排版可主动调用 `look`。单轮最多直看 4 次、8 图块。
- `mode="metadata"` 仅支持 PNG，读取文件头正向 prompt 由宿主直发。
- 无需看图时勿调用。
