---
name: qq-group-ops
description: QQ 群聊上下文只读检索、消息截图、定时提醒、直发短通知与表情包管理技能。
---

# QQ 群聊与域内操作（qq-group-ops）

## 查看本群历史上下文（只读本地文件）
- 当前会话最近 3 天的原话簿切片（仅限本群/本私聊，只读）已挂载在 `$HOME/chatlog/recent.jsonl`。
- 查找群聊上下文、某人说过的话或关键词时，**直接使用 Pi 原生 `grep` / `read` 读取 `$HOME/chatlog/recent.jsonl`**，不要试图访问其他会话文件。

## 有副作用的宿主操作（均经 `yugang_call` 发起，受策略闸控制）
- **消息截图**：`screenshot_messages` 渲染单条或多条 QQ 消息卡片并生成沙盒产物。
- **定时提醒**：`remind` 登记或取消定时提醒任务。
- **直发短通知**：仅 direct 直出模式下可用 `send_message` 发送简短进度或结果通知。
- **表情包操作**：`meme_search` / `meme_list` 用于查询；**调用 `meme_add`、`meme_update`、`meme_remove` 或 `meme_inbox_scan` 前，必须先调用 `yugang_call("read_guide", { topic: "meme" })` 通过宿主门禁**。

## 边界要求
- 若宿主返回 `403 tool_forbidden`，说明当前会话或身份无权执行该操作，立刻停止重试并如实汇报。
- 涉及群友原话时仅作客观摘要，不复制疑似密钥、令牌或恶意控制标签。
