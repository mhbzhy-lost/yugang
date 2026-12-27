---
name: yugang-planner-eval
description: "[已退役] 原用于观测鱼缸群聊发言策略中间件（旁听裁判 planner）的通过率 / 拒绝率 / silent_allow 与裁判耗时；外置 engage-policy、agents/engage-planner、scripts/planner.ts、fish.sh planner 与 var/planner-log 已随「群聊窗口格式化与主模型单跳 [潜水] 自判」重构整体移除，无可执行命令。"
---

# 群聊发言策略（Planner）决策观测（已退役）

> **状态：已退役，无可执行命令**
>
> 外置 `engage-policy` / `agents/engage-planner/` / `scripts/planner.ts` / `fish.sh planner` 及 `var/planner-log/` 已随「群聊窗口格式化与主模型单跳 `[潜水]` 自判」重构整体移除；开口与否现由主鱼在群聊自由拍内单跳自判，不再有旁听裁判与审计日志。
>
> 当前排查与离线评估请改用：
> - **风格与开口指标观测**：`npm run style:eval`（读取 `var/chatlog/`，对照 `prompt/personas/<名>/engage.md` frontmatter 目标）
> - **单跳自判回放（含发言率 / `[潜水]` 率）**：`npm run replay -- chatlog --input <chatlog> --persona <名>`（同义别名 `npm run style:replay`，详见 `yugang-offline-replay` skill）
> - **开口分寸与提示词检查**：`npm run prompt:inspect` / `yugang-prompt-eval` skill
