---
name: yugang-lore-eval
description: "[已退役] 原用于观测鱼缸人格 Lorebook（lore.md / [人设参考]）按需召回与向量缓存；lore.md 现已直接并入各人格 system prompt 的 persona section，按需召回、向量缓存与 scripts/lore.ts 均已移除。"
---

# 人格背景词条（Lorebook）召回效果观测（已退役）

> **状态：已退役**
>
> `prompt/personas/<名>/lore.md` 已改为清洗（剥离 frontmatter 与 `keys:` 行）后直接紧跟 `persona.md` 并入各人格 system prompt 的 `persona` section（群聊与私聊共享、全程吃前缀缓存）。
> 原先的规则+语义混合按需召回（`[人设参考]`）、`var/persona-lore-vectors.json` 向量缓存、`src/prompt/lore.ts`、`src/prompt/lore-report.ts` 与 `scripts/lore.ts`（`npm run lore`）均已移除，仅保留 `src/channel/prompt-guard.ts` 与 `src/compact.ts` 对旧对话历史中 `[人设参考]` 的防伪/剥离兼容。
>
> 观测当前 system prompt 的 `persona` section 与 token 占比请改用 `yugang-prompt-eval`（`npm run prompt:inspect`）。
