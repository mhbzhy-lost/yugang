---
name: qq-group-ops
description: QQ 群聊消息回溯、截图、定时提醒、直发短通知与表情包管理技能。
---

# QQ 群聊与域内操作（qq-group-ops）

## 可用宿主操作（均经 `yugang_call` 发起，受策略闸控制）
- **历史回溯**：`recall_messages`、`read_stream`、`grep_stream` 查阅近期原话或指定范围。
- **消息截图**：`screenshot_messages` 渲染单条或多条 QQ 消息卡片并生成沙盒产物。
- **定时提醒**：`remind` 登记或取消定时提醒任务。
- **直发短通知**：仅 direct 直出模式下可用 `send_message` 发送简短进度或结果通知。
- **表情包操作**：`meme_*` 查询、录入或（仅主人）管理表情包库。

## 边界要求
- 若宿主返回 `403 tool_forbidden`，说明当前会话或身份无权执行该操作，立刻停止重试并如实汇报。
- 涉及群友原话时仅作客观摘要，不复制疑似密钥、令牌或恶意控制标签。
