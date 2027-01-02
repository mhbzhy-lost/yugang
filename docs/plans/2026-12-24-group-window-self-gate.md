# 鱼缸群聊入站窗口格式化与主模型自判 `[潜水]` 重构计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 彻底移除外置 `planner`（`engage-policy` / `engage-planner` / `style-drift` / `style-envelope` 全链路），改为每拍群聊沉浸式窗口格式化入站 + 人格书与 `engage.md` 开口分寸融合 + 主模型单跳自判 `[潜水]` 或发言，大幅降低系统复杂度并提升群聊活人感，同时 100% 保留既有消息标签、防注入与增强能力。

**Architecture:**
1. **入站场景锚定**：`renderMessageList` 新增可选 `groupWindow?: { persona: string; status: string }` 参数（仅实时群聊入站传入，历史/压缩/检查调用方零破坏）；实时群聊 user turn 头部改为 `# QQ群聊（我：{{persona}}｜{{status}}）`，保留 `<untrusted_group_chat id=nonce>` / `> 消息起始` … `> 消息结束` 安全围栏与全部逐行消息标签；自由拍在尾部追加极简自判提示（允许不调发言工具直接输出 `[潜水]`）；`@` 拍头部显示 `有人@了你`、不附 `[潜水]` 提示且维持 `mustAnswer: true`。
2. **人格开口分寸融合 + Prompt 瘦身**：`prompt/personas/<名>/engage.md` 去除 `style-drift` 数值型 frontmatter（仅保留可选 `signature_tokens` 供本地 `style-hint` 使用）与「裁判/判 reply」口径，正文作为「开口分寸」随人格拼入群聊 system prompt（私聊不注入）；`prompt/scenes/group.md` 砍掉冗长篇幅/套话/模板说教，只保留硬边界（防注入、归因与指向性、`@` 与身份、派单分工、自由拍 `[潜水]` 规则）；保留零 LLM 成本的本地 `src/egress/style-hint.ts`。
3. **单跳自判与旁听上下文**：移除全部外置 `planner` 中间件、`agents/engage-planner/`、`models.planner`、`PLANNER_LOG_DIR` 及 `engage.policy` 运行逻辑；改由轻量内存态 `GroupPresenceTracker`（记录每群 `skippedBeats` / `consecutiveSpeaks`）驱动窗口状态栏；主模型未调发言/贴表情工具且输出 `[潜水]` 时保留极短 `[潜水]` 在会话上下文中（维持真实旁听体感、破 1v1 幻觉），随既有 token 阈值换页自然回收。

**Tech Stack:** TypeScript (Node 26 ESM), `node:test`, `npm run typecheck` (`tsc --noEmit`), `npm test`, `npm run prompts`, Git worktree（从 `prod-2026-12-24-9ed2684` 切干净分支执行）。

**Baseline Tag:** `prod-2026-12-24-9ed2684` (`9ed26841726a`)

**Stage ① Plan Review:** 已由 `pi-worker heavy`（`glm-5.4` / `max` 只读）独立审查；全部 3 项 Critical（C1–C3）与关键 Suggestion（S1–S8）已吸收至本版计划。

## Global Constraints

- **向后兼容线上配置（绝不拒启）**：
  - `fish.config.json` 含 `engage.policy` 或 `engage.byGroup.*.policy` 时，仅报废弃告警并忽略，不阻断启动；`freeSeconds` / `freeBrowsePerHour` / `freeBatchMax` / `answerContextSize` / `answerSenderHistorySize` / `byGroup` 保持原语义。
  - `config/models.json` 含全部 4 种 `planner` 残留形态——全局 `models.planner`、全局 `fallbacks.planner`、分群 `byGroup[g].planner`、分群 `byGroup[g].fallbacks.planner`——均宽容忽略不抛错；`config` 工具不再暴露 `planner` 角色。
- **既有功能与消息元数据 100% 保留清单（严禁误删）**：
  - 逐行群消息标签（`src/channel/model-input.ts`）：`[m:id]`、`[回复了m:rid]`、`[转发合集]`、`[这条消息@了你]`、`[这条消息回复了你]`、`[此消息的接收对象是X，不是你]`、`[主人]`、`[特别关注]`、`[群主]`、`[管理员]`、`[头衔:…]`、`[发送于HH:mm]`、`昵称(userId): 正文`。
  - 既有增强与安全机制：`[引用原文]`、`[转发合集]`、图片直读 `[图片#N]` 与纯文本 `look` 回退、视频卡片 / 语音转写 `[语音]`、`[记忆参考]`、`[人设参考]`、热梗提示、主人/特别关注语音提示（`watched_voice` / `master_voice`）、`[主动交流机会]`（`freeBrowse`）、零成本 `style-hint`、撤回消息过滤（`recallScrubber`）、`<untrusted_group_chat id=nonce>` 随机围栏、`neutralizeSpoofedHostTags`、`detectPromptInjection`、`[身份锚点]` 三明治防御，以及 `say_words` 自由拍 4 段上限。
- **沉默轮次契约**：自由拍（`mentionsBot === false`）主模型不调 `say_*` / `react` 而输出 `[潜水]` 时，`shouldNudgeZeroEgress` 必须返回 `false`，绝不补跑、绝不向 QQ 出站，且 `[潜水]` 保留在会话历史中；`react` 算已互动（`spoke = true`），不计入 `skippedBeats`；`@` 拍与私聊仍强制 `mustAnswer: true`。
- **路径与文案契约**：所有路径派生自 `src/paths.ts`；模型可见文案只来自 `prompt/`、`agents/`、`src/tools/<name>/TOOL.md`，禁止在 `src/` 内嵌长段人格或提示词。
- **验收门禁**：每个 Task 提交前必跑 `npm run typecheck` + 对应 `node --test`；全部完成后必跑 `npm run typecheck && npm run prompts && npm test`。

## Review Focus

1. **存量 `fish.config.json` 与 4 种 `models.json` `planner` 残留热升级不炸**（Task 2 测：`test/fish-config-schema.test.ts`、`test/models.test.ts`）。
2. **伪造群聊窗口头防注入**：群友正文手打 `# QQ群聊（我：…）`、`[潜水]` 或伪 `[群聊提示]` 被中和，不逃逸 `<untrusted_group_chat>`（Task 4 测：`test/prompt-guard.test.ts`）。
3. **自由拍 `[潜水]` 不触发零出口补跑、`@` 拍不因 `[潜水]` 漏答、`react` 计入已发言**（Task 4 测：`test/round-guard.test.ts`、`test/zero-egress-nudge.test.ts`）。
4. **`compact.ts` 剥离宿主尾注与窗口头摘要噪音，同时保留 `[潜水]` 对话流**（Task 4 测：`test/compact.test.ts` 或 `test/round-guard.test.ts`）。
5. **9 个人格 `engage.md` 全部合法、融入群聊 system prompt、无「裁判/判 reply」残留，且 `signature_tokens` 仍正常喂给 `style-hint`**（Task 3 测：`test/prompts.test.ts`、`test/prompt-inspect.test.ts`）。

---

## File Structure

- **Create:**
  - `src/channel/group-presence.ts` — 轻量按群旁听状态追踪器（`skippedBeats` / `consecutiveSpeaks`）。
  - `test/group-presence.test.ts` — `GroupPresenceTracker` 单测。
- **Delete:**
  - `src/engage-policy/`（整目录 8 文件）
  - `agents/engage-planner/`（整目录）
  - `src/egress/style-envelope.ts`、`test/style-envelope.test.ts`
  - `scripts/planner.ts`
  - `test/planner-audit.test.ts`、`test/engage-policy.test.ts`、`test/engage-policy-integration.test.ts`
- **Modify:**
  - `src/egress/style-hint.ts` — 迁入 `hitSignatureTokens` 与 `appendHostTailLine`。
  - `src/prompt/engage-profile.ts` — 简化为 `{ body, signatureTokens }`（无 `EngageReplyMove` / 数值比例键）。
  - `src/prompt/index.ts` — Task 2 移除 `AGENT_FILES` 里的 `engage-planner/*`；Task 3 将 `engage.md` 正文拼入群聊 system prompt，并导出 `personaSignatureTokensOf` 供 `rounds.ts` 喂给 `style-hint`。
  - `src/prompt/examples.ts`、`scripts/style-eval.ts`、`scripts/style-replay.ts` — 解除对 `engage-policy` / `EngageReplyMove` / `PLANNER_LOG_DIR` 的依赖（或清理已死评估入口）。
  - `src/tools/say_words/tool.ts`、`src/tools/types.ts` — 移除 `styleEnvelope` 分支（保留 4 段上限）。
  - `src/paths.ts`、`.env.example`、`src/model/config.ts`、`src/model/config-schema.ts`、`src/app/state.ts`、`src/tools/config/{tool.ts,schema.json,TOOL.md,messages.json}`、`config/models.example.json`、`src/fish-config.ts`、`fish.config.example` — 移除 `PLANNER_LOG_DIR`、`planner` 角色与 `engage.policy`（4 种 `models.json` 残留形态与 `engage.policy` 全宽容兼容）。
  - `src/app/runtime.ts`、`src/app/rounds.ts` — 移除 `engagePolicy` 中间件与 `plannerAuditLogger`（保留 `recallScrubber` 撤回过滤！），接入 `GroupPresenceTracker` 并在 `submitRound` 结束后按 `totalSayCount > 0 || reacted` 更新状态。
  - `src/channel/model-input.ts`、`src/channel/debounce.ts`、`src/qq/round-input.ts`、`src/channel/prompt-guard.ts`、`src/compact.ts`、`src/fish/scene-text.ts` — 群聊窗口头、自由拍 `[潜水]` 自判提示、防伪中和与换页剥离。
  - `prompt/messages.md`、`prompt/scenes/group.md`、`prompt/personas/*/engage.md`（9 份）、`prompt/README.md`、`AGENTS.md`、`package.json`、`.agents/skills/ops/scripts/fish.sh`。

---

### Task 1: 解耦 `engage-policy` 的复用原语并简化 `engage-profile`

**Depends on:** `none`

**Files:**
- Modify: `src/egress/style-hint.ts`
- Modify: `src/prompt/engage-profile.ts`
- Modify: `src/channel/prompt-guard.ts`
- Modify: `src/prompt/index.ts`（适配 `parseEngageDoc` 返回结构，暴露 `signatureTokens`）
- Test: `test/style-hint.test.ts`, `test/engage-profile.test.ts`, `test/prompt-guard.test.ts`

**Interfaces:**
- Produces:
  - `src/egress/style-hint.ts`: `hitSignatureTokens(text: string, tokens: readonly string[]): string[]`、`appendHostTailLine(existing: string | undefined, extraLine: string | undefined, header: string): string | undefined`
  - `src/prompt/engage-profile.ts`: `parseEngageDoc(raw: string, path?: string): { readonly body: string; readonly signatureTokens: readonly string[] }`（仅解析可选 `signature_tokens` + 正文 `body`，宽容忽略未知旧 frontmatter 键直至 Task 3 清理完毕）
  - `src/channel/prompt-guard.ts`: `cleanPeerText(text: string, maxLen?: number): string`

- [ ] **Step 1: 为迁出的原语与简化后的 `parseEngageDoc` 写失败单测**
  在 `test/engage-profile.test.ts` 断言 `parseEngageDoc` 返回 `{ body, signatureTokens }`（支持无 frontmatter、仅含 `signature_tokens`、以及正文非空校验）；在 `test/style-hint.test.ts` 增加 `appendHostTailLine` 与 `hitSignatureTokens` 单测。
- [ ] **Step 2: 运行单测确认失败**
  Run: `node --test test/engage-profile.test.ts test/style-hint.test.ts`
  Expected: FAIL
- [ ] **Step 3: 实现原语迁移与解耦**
  - 将 `hitSignatureTokens` 与 `appendHostTailLine` 迁入 `src/egress/style-hint.ts`，删除其对 `../engage-policy/` 的 import。
  - 简化 `src/prompt/engage-profile.ts`，移除对 `../engage-policy/types.ts` 的依赖；在 `src/prompt/index.ts` 保存 `book.signatureTokens`（同时兼容现有调用点直到 Task 2 移除 `engage-policy`）。
  - 将 `cleanPeerText` 迁入 `src/channel/prompt-guard.ts`，更新 `test/prompt-guard.test.ts` import。
- [ ] **Step 4: 运行类型检查与单测**
  Run: `npm run typecheck && node --test test/engage-profile.test.ts test/style-hint.test.ts test/prompt-guard.test.ts`
  Expected: PASS
- [ ] **Step 5: Commit**
  `refactor(egress): 迁出 style-hint 与 engage-profile 复用原语以解耦 engage-policy`

---

### Task 2: 彻底移除外置 `planner` / `engage-policy` 全链路

**Depends on:** `Task 1`

**Files:**
- Delete: `src/engage-policy/`（全目录）、`agents/engage-planner/`（全目录）、`src/egress/style-envelope.ts`、`test/style-envelope.test.ts`、`scripts/planner.ts`、`test/planner-audit.test.ts`、`test/engage-policy.test.ts`、`test/engage-policy-integration.test.ts`
- Modify: `src/prompt/index.ts`（**同步移除 `AGENT_FILES` 中 `engage-planner/system.md` 与 `engage-planner/tool.json`**）、`src/paths.ts`、`.env.example`、`src/model/config.ts`、`src/model/config-schema.ts`、`src/app/state.ts`、`src/tools/config/{tool.ts,schema.json,TOOL.md,messages.json}`、`config/models.example.json`、`src/fish-config.ts`、`fish.config.example`、`src/tools/say_words/tool.ts`、`src/tools/types.ts`、`src/app/runtime.ts`、`src/app/rounds.ts`、`src/prompt/examples.ts`、`prompt/messages.md`、`package.json`、`scripts/style-eval.ts`、`scripts/style-replay.ts`、`.agents/skills/ops/scripts/fish.sh`
- Test: `test/fish-config-schema.test.ts`, `test/models.test.ts`, `test/zero-egress-nudge.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `appendHostTailLine`、`book.signatureTokens`
- Produces:
  - `src/fish-config.ts`: `engage.policy` 与 `engage.byGroup.*.policy` 仅记入 `problems` 废弃告警并忽略，不拒启。
  - `src/model/config.ts` & `src/model/config-schema.ts`: 全局 `models.planner`、`fallbacks.planner`、`byGroup[g].planner`、`byGroup[g].fallbacks.planner` 四种存量形态均宽容忽略不抛错。
  - `src/app/rounds.ts`: `signatureAllowlistOf` 直接读 `book.signatureTokens`（确保不恒空）；移除 `engagePolicy` 中间件但**保留 `recallScrubber` 撤回过滤**。

- [ ] **Step 1: 为存量配置兼容写失败单测**
  - `test/fish-config-schema.test.ts`：含 `engage.policy` 与 `engage.byGroup["123"].policy` 时正常解析且 `problems` 报废弃提示。
  - `test/models.test.ts`：含全局 `models.planner`、`fallbacks.planner`、`byGroup["123"].planner`、`byGroup["123"].fallbacks.planner` 时全部正常加载不抛错。
- [ ] **Step 2: 运行单测确认失败**
  Run: `node --test test/fish-config-schema.test.ts test/models.test.ts`
  Expected: FAIL
- [ ] **Step 3: 整块移除 planner / engage-policy / style-envelope 并清理全部引用**
  - 删除 `src/engage-policy/`、`agents/engage-planner/`、`src/egress/style-envelope.ts`、`scripts/planner.ts` 及对应 4 个测试文件。
  - `src/prompt/index.ts` 移除 `AGENT_FILES` 里的 `engage-planner/*`（确保 `loadPrompts()` 立即可启）。
  - `src/model/config.ts`、`src/model/config-schema.ts`、`src/app/state.ts`、`src/tools/config/{tool.ts,schema.json,TOOL.md,messages.json}`、`config/models.example.json` 移除 `planner` 角色，并对 4 种 `models.json` 残留 `planner` 形态做忽略兼容。
  - `src/tools/say_words/tool.ts` 与 `src/tools/types.ts` 移除 `styleEnvelope` 分支（**保留 4 段上限校验**）。
  - `src/fish-config.ts` 与 `fish.config.example` 移除 `policy` 生效逻辑并改为废弃告警；`src/paths.ts` 与 `.env.example` 移除 `PLANNER_LOG_DIR`。
  - `src/app/runtime.ts` 与 `src/app/rounds.ts` 移除 `engagePolicy` 中间件、`plannerAuditLogger`、`policyGuidance`、`policyStyleEnvelope`，保留 `recallScrubber` 过滤；将 `signatureAllowlistOf` 接到 `book.signatureTokens`；尾注追加改调 `appendHostTailLine`。
  - `prompt/messages.md` 清理已死 `engage_policy_*` 键（保留尾注 header、`engage_policy_watched_voice`、`engage_policy_master_voice`、`style_hint_*`）；同步清理 `src/prompt/examples.ts`、`scripts/style-eval.ts`、`scripts/style-replay.ts`、`package.json`、`.agents/skills/ops/scripts/fish.sh` 与其他断链测试。
- [ ] **Step 4: 验证零悬空引用、类型检查与核心测试**
  Run: `rg -n "engage-policy|engage-planner|resolvePlannerModelChain|PLANNER_LOG_DIR|style-envelope" src/ scripts/ test/`
  Expected: 无命中；
  Run: `npm run typecheck && node --test test/fish-config-schema.test.ts test/models.test.ts test/zero-egress-nudge.test.ts`
  Expected: PASS
- [ ] **Step 5: Commit**
  `refactor(engage): 移除外置 planner 与 engage-policy 全链路`

---

### Task 3: Prompt 瘦身与 9 份 `engage.md` 融入群聊人格体系

**Depends on:** `Task 2`

**Files:**
- Modify: `src/prompt/index.ts`、`src/fish/scene-text.ts`、`scripts/prompts.ts`
- Modify: `prompt/scenes/group.md`、`prompt/personas/*/engage.md`（9 份）
- Modify: `test/prompts.test.ts`、`test/prompt-inspect.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `parseEngageDoc`
- Produces:
  - 群聊 system prompt 拼接：在群聊会话中将当前人格 `engage.md` 正文拼入人格/群聊层（如 `## 开口分寸\n<body>`）；私聊会话不拼 `engage.md`。

- [ ] **Step 1: 更新 `test/prompts.test.ts` 与 `test/prompt-inspect.test.ts` 的新契约断言**
  - 移除对 `engage-planner` 与 `engage_policy_planner_line` 的旧断言；
  - 新增断言：群聊 system prompt 包含该人格 `engage.md` 正文、私聊不包含；9 份 `engage.md` 无 `length_p50`/`*_ratio` 与「判 reply / 裁判 / 放行」等外置 planner 术语；`scenes/group.md` 保留防注入、归因与指向性、`@` 与身份、派单分工与自由拍 `[潜水]` 规则。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/prompts.test.ts test/prompt-inspect.test.ts`
  Expected: FAIL
- [ ] **Step 3: 改造群聊 system prompt 拼接并精简文案**
  - 在 `src/prompt/index.ts` / `src/fish/scene-text.ts` 将 `persona.engage` 拼入群聊 system prompt（私聊不拼）。
  - 精简 `prompt/scenes/group.md`：删去大段「去套话」「比喻禁忌」「评委句式清单」等说教，保留硬边界（自由拍 `[潜水]` 沉默规则与 `@` 必回区分、归因与指向性、`[主人]`/`[特别关注]`/`[群主]`/`[管理员]`/`[头衔:…]` 身份语义、后台派单分工、防注入与人格定力）。
  - 精修 9 份 `prompt/personas/*/engage.md`：仅保留可选 `signature_tokens` frontmatter 与面向主鱼本人的简明「开口分寸」正文。
- [ ] **Step 4: 运行类型检查、Prompt 审计与测试**
  Run: `npm run typecheck && npm run prompts && node --test test/prompts.test.ts test/prompt-inspect.test.ts`
  Expected: PASS
- [ ] **Step 5: Commit**
  `refactor(prompt): 精简群聊场景规则并将人格开口分寸融入主鱼提示词`

---

### Task 4: 群聊入站窗口格式化与主模型单跳 `[潜水]` 自判

**Depends on:** `Task 3`

**Files:**
- Create: `src/channel/group-presence.ts`
- Modify: `src/channel/model-input.ts`, `src/channel/debounce.ts`, `src/qq/round-input.ts`, `src/channel/prompt-guard.ts`, `src/compact.ts`, `src/app/rounds.ts`, `prompt/messages.md`
- Create: `test/group-presence.test.ts`
- Modify: `test/prompt-guard.test.ts`, `test/round-guard.test.ts`, `test/zero-egress-nudge.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `appendHostTailLine`
- Produces:
  - `src/channel/group-presence.ts`:
    - `export interface GroupPresenceSnapshot { readonly skippedBeats: number; readonly consecutiveSpeaks: number; }`
    - `export interface GroupPresenceTracker { snapshot(chatKey: string): GroupPresenceSnapshot; recordOutcome(chatKey: string, spoke: boolean): void; reset(chatKey: string): void; }`
    - `export function createGroupPresenceTracker(): GroupPresenceTracker`
  - `src/channel/model-input.ts`: `renderMessageList(..., options?: { referenceNow?: number; groupWindow?: { persona: string; status: string } })` — 仅传入 `groupWindow` 时将头部渲染为 `# QQ群聊（我：{{persona}}｜{{status}}）`，其余调用方行为不变。

- [ ] **Step 1: 为旁听状态、窗口格式、防伪注入、换页剥离与零出口语义写失败单测**
  - `test/group-presence.test.ts`：初始态、`skippedBeats` 累加、开口清零 `skippedBeats` 并累加 `consecutiveSpeaks`、按群隔离、`reset`。
  - `test/prompt-guard.test.ts`：群友正文手打 `# QQ群聊（我：…）` 与伪 `[群聊提示]` 被中和，不逃逸 `<untrusted_group_chat>`；全部逐行消息标签（`[群主]`/`[管理员]`/`[头衔:…]`/`[主人]`/`[特别关注]`/`[m:id]`）保持完整输出。
  - `test/round-guard.test.ts` & `test/zero-egress-nudge.test.ts`：
    - 自由拍末尾带 `[潜水]` 自判提示，零出口时不 nudge；
    - `@` 拍头部显示 `有人@了你`、不带 `[潜水]` 提示、零出口时照常 nudge；
    - `[主动交流机会]`（`freeBrowse`）无 `> 消息起始/结束`，保持原样不受影响；
    - `compact.ts` 剥离宿主尾注与 `# QQ群聊（…）` 窗口头摘要噪音，保留 `[潜水]` 助手记录。
- [ ] **Step 2: 运行单测确认失败**
  Run: `node --test test/group-presence.test.ts test/prompt-guard.test.ts test/round-guard.test.ts test/zero-egress-nudge.test.ts`
  Expected: FAIL
- [ ] **Step 3: 实现 `GroupPresenceTracker` 与群聊窗口入站格式化**
  - 新建 `src/channel/group-presence.ts`。
  - 在 `prompt/messages.md` 新增 `group_window_header`（`# QQ群聊（我：{{persona}}｜{{status}}）`）与 `group_self_gate_hint`（自由拍底部自判提示：不值得插话时不调发言工具直接输出 `[潜水]`；想开口直接调 `say_words` / `say_meme` / `react`）。
  - 更新 `src/channel/model-input.ts`、`src/channel/debounce.ts`、`src/qq/round-input.ts`：仅实时群聊入站传入 `groupWindow`，完整保留 `<untrusted_group_chat id=nonce>` + `> 消息起始` … `> 消息结束` + 全部逐行消息标签 + `[身份锚点]` + 图片/记忆/人设/热梗/语音提示；仅自由拍（`!mentionsBot` 且非 `freeBrowse`）追加 `group_self_gate_hint`。
  - 更新 `src/channel/prompt-guard.ts`（中和伪 `# QQ群聊（` 窗口头）与 `src/compact.ts`（剥离新尾注前缀并在摘要渲染时跳过 `# QQ群聊（` 窗口头行，保留 `[潜水]`）。
  - 在 `src/app/rounds.ts` 接入 `createGroupPresenceTracker()`：入站拼装读取 `snapshot(chatKey)`；`submitRound` 成功结束时按 `totalSayCount > 0 || reactedInRound` 调用 `recordOutcome(chatKey, spoke)`；切人格或 `/new` 时调用 `reset(chatKey)`。
- [ ] **Step 4: 运行类型检查与单测**
  Run: `npm run typecheck && node --test test/group-presence.test.ts test/prompt-guard.test.ts test/round-guard.test.ts test/zero-egress-nudge.test.ts`
  Expected: PASS
- [ ] **Step 5: Commit**
  `feat(group): 接入群聊窗口入站格式化与主模型单跳潜水自判`

---

### Task 5: 同步文档契约与全量回归验证

**Depends on:** `Task 4`

**Files:**
- Modify: `AGENTS.md`, `prompt/README.md`
- Verify: 全仓类型检查、Prompt 审计与测试套件

- [ ] **Step 1: 更新 `AGENTS.md` 与 `prompt/README.md`**
  同步反映：外置 `planner` / `engage-policy` 已移除、`engage.md` 作为人格「开口分寸」融入群聊 system prompt、群聊采用沉浸式窗口入站 + 主模型单跳 `[潜水]` 自判、本地 `style-hint` 与全部消息标签保留。
- [ ] **Step 2: 跑全量门禁**
  Run: `npm run typecheck && npm run prompts && npm test`
  Expected: 0 错误、0 失败。
- [ ] **Step 3: 检查 `git status` / `git diff --stat`**
  Run: `git1 status -sb`
  Expected: 仅包含本计划预期变更，无临时或孤儿文件。
- [ ] **Step 4: Commit**
  `docs: 更新 AGENTS.md 与 prompt 文档以同步群聊自判架构`
