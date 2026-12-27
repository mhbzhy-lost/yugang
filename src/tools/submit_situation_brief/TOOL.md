---
name: submit_situation_brief
description: 把眼前这一拍整理成一份客观《情境简报》交给下游 Speaker；每拍只调用一次，调用后本轮立即结束。
---

这是群聊大脑的唯一产出：每拍只调用一次 `submit_situation_brief`，调用后本轮立刻结束，不要再输出任何面向群友的话。

- `action`：`"handoff"` 或 `"ignore"`。`"ignore"` 只用于纯无关噪音（点名其他机器人、无意义刷屏、与机器人完全无关且无接话价值的拍）；其余一律 `"handoff"`，包括所有 @ 了机器人的必答拍、回复了机器人的拍与异步回注。
- `reason`：一两句客观说明为什么交棒或忽略（必填）。
- `scene`：现场客观描述；本拍有相关图片或视频时包含那 1 句纯客观视觉事实（Speaker 看不到图，只能靠这句理解画面）。
- `threads`：话题数组，每项 `{ "topic": "话题名", "msgIds": ["…"] }`，把本拍内同一话题的消息编号归在一起。
- `references`：隐式指代解析数组，每项 `{ "kind": "pronoun" | "ellipsis" | "reply", "msgId": "…", "targetMsgIds": ["…"], "note": "…" }`——代词、省略、回复指向了哪几条消息。
- `focusMsgIds`：最值得 Speaker 正视的消息编号（通常含 @ 机器人的那条）。

所有消息编号只能填本轮消息行 `[m:id]` 里出现过的数字；编造的编号会被静默剥离。只交事实，不替 Speaker 决定说或不说，也不写台词或口吻建议。
