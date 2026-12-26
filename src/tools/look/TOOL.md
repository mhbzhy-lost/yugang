---
name: look
description: 查看一张会话内图片的内容（普通看图或提取 PNG 正向 prompt）。
---

- 传 `ref`：仅限当前会话沙盒内的 `inbound/`、`gen/`、`voice/`、`screenshots/`、`eh/`、`browser/<runId>/step-NN.png` 或本轮清单内的 `meme-inbox/`（每张只看一次）。
- 主模型直读（inline）时返回图块（GIF 抽帧）；本轮已附图的会返回 `look_already_inline`，直接看对应附图即可。单轮最多直看 4 次、8 图块。
- `mode="metadata"` 仅支持 PNG，读取头里的正向 prompt 由宿主直发，不经视觉模型与改写。
- 不需要看图就能聊时别调用。
