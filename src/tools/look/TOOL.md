---
name: look
description: 查看一张会话内图片的内容（普通看图或提取 PNG 正向 prompt）。
---

- `ref` 仅限当前会话沙盒内的 `inbound/`、`gen/`、`voice/`、`screenshots/`、`eh/`、`browser/<runId>/step-NN.png` 或本轮清单内的 `meme-inbox/`（每张仅看一次）。
- 主模型直读（inline）时返回图块（GIF 抽帧）；本轮已内联附图的返回 `look_already_inline`，直接查看附图即可。单轮最多直看 4 次、8 图块。
- `mode="metadata"` 仅支持 PNG，读取文件头正向 prompt 由宿主直发。
- 看完后直接结合语境给出反应，不复述画面细节，不报备已看图；无需看图时勿调用。
