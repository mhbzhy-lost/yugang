# 群聊旁听策略与视觉链路架构减法实施计划

> **For agentic workers:** Implement this plan task-by-task in order inside isolated git worktree `/tmp/yugang-engage-simplify` (branch `refactor/engage-vision-simplify`). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在完整保留群聊旁听「门卫 + 极简唤醒路标」灵气、8s/20s 拍末防硬切、`skippedBacklog` 未读补齐、`style-hint` 全部 4 套纯宿主确定性轻提示（含 `meme_dry` 与 0.1 语音 hint）的前提下，退役 4 块失控复杂度：出口同轮重复引用去重、解绑 `inlineVisionOn` 并整链退役 `imageDigestCache`、退役群聊图片跨拍滞留滑窗 `WindowImageRetention`、退役在线表演导演层（`move` 五选一 + `style-drift.ts` 在线闭环 + `guide` 矛盾说教）并将 `engage.md` frontmatter 收敛为 6 键纯离线体检表。

**Architecture:** 群聊视觉回归「`main` 支持识图即原生 inline 直读 + 多模态裁判直看压缩缩略图 + 轮末立即剥图护前缀缓存」单轨模型；群聊策略回归「无状态门卫（`reply`/`no_reply`）+ 极简唤醒路标（`targetMsgId`/`angle`）+ 客观 1v1 软退场」；离线风格量化指标与在线运行时彻底解耦（运行时仅读 `signature_tokens` 作口癖防重白名单）；出口层 `say-shared.ts` 对同轮同目标引用做机械去重。

**Tech Stack:** TypeScript (Node.js native TS), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `node:test`, `npm run prompts`, `npm run typecheck`, `npm test`.

**Spec:** 本对话已锁定架构减法决议（对照 `docs/plans/2026-12-16-engage-policy-middleware-design.md` 初版极简边界与 `Mai-with-u/MaiBot` 演进复盘）。

**Offline Replay Ruling (2026-12-22):** 经今日下午飞行雪绒歌友会真实语料多模态离线回放验证，仅采纳 Task 1–3（`4ee0fb5..3aebca6`）；Task 4–5（`move` 与 `style-drift` 退役）因导致篇幅膨胀、招牌词飙升与主动追问归零不予采纳，保持现行运行时机制不变。

**Stage ① Plan Review:** 已由 `pi-worker heavy`（`Kimi-K3.1-Pro`）完成独立只读审查并全部吸收 3 项 Critical（① 引用去重改为入队前只读计算 + `commit` 成功后记账，防失败重试丢引用；② 轮末剥图失败/`unanswered` 保留轻量 `pendingStripEntries` 兜底集合，防后续纯文本候选吃到残留 base64 图；③ Task 3 补齐 `test/engage-policy-integration.test.ts`）与 3 项 Suggestion（Task 1 补 commit 失败重试边界用例、Task 2 把 `isInboundImageRef` 安全围栏测试迁入 `test/engage-policy.test.ts` 或 `test/round-images.test.ts`）。

## Global Constraints

- **隔离工作区**：仅在 `/tmp/yugang-engage-simplify`（分支 `refactor/engage-vision-simplify`）内修改，严禁改动 `/Users/leshi.zhy/yugang` 主工作树、未跟踪文件或旁路 worktree；严禁读取/打印 `.env` / `config/auth.json`；严禁启动本地鱼实例或触碰 `var/fish.db`。
- **Git Commit 规范**：`type(scope): 中文祈使句`（≤50 字、无结尾句号、严禁 `Co-Authored-By` 或任何 AI 署名）。
- **明确保留底座（严禁误删）**：
  - `src/channel/engage-next.ts`（60s 节拍 + 8s/20s 拍末静默防硬切）、`src/channel/gate.ts`（仅 `@` 必答 + 合集硬闸）；
  - `src/app/rounds.ts` 的 `skippedBacklog` 跳拍未读暂存与补齐；
  - `src/egress/style-hint.ts` 全部 4 套纯宿主机制（`closer/opener/dash`、`extractAiCliche`、`shouldHintMemeDry`、`shouldHintWatchedVoice` / `shouldHintMasterVoice` 0.1 概率语音尾注）功能 100% 不变，仅把 `hitSignatureTokens` import 源迁至 `../prompt/engage-profile.ts`；
  - Planner `{ action, reason, targetMsgId, angle }`、1v1 软退场（`soloExchangeTurns`）、群身份标签、`[引用原文]` 与 `audit-log.ts` JSONL 审计落盘。
- **验证门禁**：每个 Task 结束时目标单测与 `npm run typecheck` 必过；全部完成后 `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && npm test` 必全绿。

## Review Focus

1. **同轮拆条连发引用去重 vs 失败重试 / 跨对象分别引用（Task 1）**：首次 `say_words` 因 `validateOutbound` 被拒时不得提前占用该 `quoteId` 的首引名额；同轮第 2 次传相同 `quoteMsgId`（或 `@` 轮 `quoteForce: true` 默认同锚点）自动压掉重复引用框（`quote: false, quoteForce: false`），但第 2 次明确传不同群友合法 `quoteMsgId` 时必须照常挂引用。
2. **`models.main` 多模态 + `models.vision` 异模型时的直读开关与源码守卫（Task 2）**：`main` 支持识图而 `vision` 为另一模型时 `inlineVisionOn(chatKey)` 返回 `true`；`/关看图` 或 `effectiveMainForChat` 降级纯文本时返回 `false`；保留 `const resolved = modelsForChat(chatKey);` 形态以兼容 `test/group-model-routing.test.ts` 源码守卫。
3. **移除 `imageDigestCache` 后裁判的 `inbound/*` 路径安全围栏不退化（Task 2）**：`isInboundImageRef` 迁入 `src/qq/round-images.ts` 后，裁判对 `meme-inbox/*`、`browser/*`、`..`、含冒号/零宽字符的伪造图片占位仍严格拒绝送入 `planInlineImages`。
4. **移除 `WindowImageRetention` 后多模态轮内 failover 到纯文本候选的安全剥图（Task 3）**：首选多模态模型 `model_error` 切换纯文本兜底前，已落盘到当前活跃页的 `placedImageEntries` 仍必须经 `stripRoundImages(conv, placedImageEntries, ctx, { replaceText })` 剥离并把 `[图片提示]` 改写为 `look` 提示；`context_overflow` 强制换页成功清空 `placedImageEntries`，单候选预置换页不清。
5. **移除 5 个 `move_ratio` 键后 `style-hint` 招牌词白名单与 9 份 `engage.md` 启动校验不断裂（Task 4）**：9 份 `engage.md` 同步切为 6 键离线 frontmatter，`loadPrompts()` 零报错；`grok/engage.md` 保留 `无字`、`凯尔希/engage.md` 保留 `沉默是默认`；`prompt/messages.md` 删除 12 个废弃键后 `npm run prompts` 死文案守卫全绿。

---

### Task 1：出口层同轮同目标引用机械去重与 `say_words` 拆条文案校准

**Depends on:** `none`（文件集与 Tasks 2–5 完全无交集）

**Files:**
- Modify: `src/tools/say-shared.ts`
- Modify: `src/tools/say_words/tool.ts`, `src/tools/say_words/TOOL.md`
- Modify: `src/tools/say_media/tool.ts`, `src/tools/say_meme/tool.ts`
- Test: `test/say-quote-dedupe.test.ts`

**Interfaces:**
- Consumes: `resolveQuoteArg`, `isQuoteForced`, `chargeSayRound` (`src/tools/say-shared.ts`)
- Produces:
  ```ts
  export function resolveDedupedRoundQuote(
    conversationId: string,
    round: unknown,
    quoteArg: { readonly quote: boolean; readonly quoteId?: number | string },
    quoteForce: boolean,
    hasTrigger: boolean,
  ): { quote: boolean; quoteId?: number | string; quoteForce?: boolean; claimedTarget?: string }

  export function recordRoundQuoteSent(
    conversationId: string,
    round: unknown,
    targetKey: string | undefined,
  ): void
  ```

- [ ] **Step 1: 编写失败单测 `test/say-quote-dedupe.test.ts`**
  覆盖：① 同轮连续两次 `say_words` 传相同 `quoteMsgId` → 首条 `quote: true, quoteId: "101"`、次条 `quote: false`；② `@` 必答轮（`mentionsBot: true`）连调两次 `say_words` 不传 `quoteMsgId` → 首条 `quoteForce: true, quoteId: anchor`、次条 `quoteForce: false, quote: false`；③ 同轮两次 `say_words` 分别传 `"101"` 与 `"102"` → 两条各自保留引用；④ 首条因 `validateOutbound` 被拒或 `api.commit` 抛错/中止后重试同 `quoteMsgId` → 重试首条仍正常带引用（不提前消耗首引名额）；⑤ `say_words` + `say_meme` 同轮同目标组合仅首条带引用。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/say-quote-dedupe.test.ts`
  Expected: FAIL（`resolveDedupedRoundQuote` 未导出或次条仍带重复引用）。
- [ ] **Step 3: 实现只读计算 + 提交后记账的引用去重并接入 `say_words` / `say_media` / `say_meme` 与 `TOOL.md`**
  - `src/tools/say-shared.ts`：`saidIn` 扩展为 `{ round: unknown; count: number; quotedTargets: Set<string> }`，`chargeSayRound` 复用同轮 `quotedTargets`、换轮新建空集合；实现并导出：
    - `resolveDedupedRoundQuote(...)`（**纯只读**）：检查 `saidIn.get(conversationId)` 若同 `round` 且 `quotedTargets.has(String(quoteId))` → 返回 `{ quote: false, ...(hasTrigger ? { quoteForce: false } : {}) }`；否则原样返回引用字段并附 `claimedTarget: String(quoteId)`（仅 `willQuote && round !== undefined` 时）；
    - `recordRoundQuoteSent(conversationId, round, claimedTarget)`：仅在 `enqueueOutbound` / `api.commit` **成功后**（与 `noteSayEnqueued` / `recordSent` 同位）把 `claimedTarget` 写入 `quotedTargets`，确保 `commit` 失败或中止时绝不提前污染首引名额。
  - `src/tools/say_words/tool.ts`（常规 `ammoId.length === 0` 路径）、`src/tools/say_media/tool.ts`、`src/tools/say_meme/tool.ts`：在 `chargeSayRound(...)` 之后用 `resolveDedupedRoundQuote(...)` 生成 `payload` 引用字段，在 `enqueueOutbound` / `api.commit` 成功后调 `recordRoundQuoteSent(...)`。
  - `src/tools/say_words/TOOL.md:10`：明确同话题拆条连发时仅首条按需传 `quoteMsgId`，次条不传（更不填同拍其它消息 id）；分别回复不同人不同话题时才各自传对应 `quoteMsgId`。
- [ ] **Step 4: 运行测试与 prompt 审查确认通过**
  Run: `node --test test/say-quote-dedupe.test.ts && npm run prompts && npm run typecheck`
  Expected: PASS（0 失败）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/tools/say-shared.ts src/tools/say_words/tool.ts src/tools/say_words/TOOL.md src/tools/say_media/tool.ts src/tools/say_meme/tool.ts test/say-quote-dedupe.test.ts
  git1 commit -m "fix(egress): 同轮重复引用目标机械去重并校准拆条引用说明"
  ```

---

### Task 2：解绑 `inlineVisionOn` 原生多模态直读并整链退役 `imageDigestCache`

**Depends on:** `none`

**Files:**
- Delete: `src/media/image-digest-cache.ts`, `test/image-digest-cache.test.ts`
- Modify: `src/qq/round-images.ts`
- Modify: `src/app/state.ts:450-465,655-670`
- Modify: `src/app/boot.ts`, `src/app/runtime.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/tools/types.ts`, `src/tools/look/tool.ts`
- Modify: `src/engage-policy/index.ts`, `src/engage-policy/planner-agent.ts`, `agents/engage-planner/system.md`
- Test: `test/group-model-routing.test.ts`, `test/look-metadata.test.ts`, `test/engage-policy.test.ts`

**Interfaces:**
- Produces: `export function isInboundImageRef(ref: string): boolean` (`src/qq/round-images.ts`)

- [ ] **Step 1: 在 `test/group-model-routing.test.ts` 补充失败断言**
  验证 `models.main` 支持图片而 `models.vision` 为另一模型时 `inlineVisionOn(chatKey)` 返回 `true`；`main` 或 `effectiveMainForChat` 为纯文本、或 `/关看图` 时返回 `false`。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/group-model-routing.test.ts`
  Expected: FAIL（当前 `inlineVisionOn` 要求 `vision === main`）。
- [ ] **Step 3: 迁移 `isInboundImageRef`、解绑 `inlineVisionOn` 并整链删除 `imageDigestCache`**
  - `src/qq/round-images.ts`：迁入并导出 `isInboundImageRef(ref: string): boolean`（保留 `inbound/` 前缀、`REF_FORBIDDEN_CHARS_RE`、`hasInvisibleChars` 与 `.`/`..`/空段拦截）；删除 `src/media/image-digest-cache.ts` 与 `test/image-digest-cache.test.ts`。
  - `src/app/state.ts`：`inlineVisionOn` 去掉 `resolved.vision !== resolved.main` 判定（保留 `const resolved = modelsForChat(chatKey);`）；删除 `imageDigestCache` 导出与 import。
  - `src/tools/types.ts`、`src/tools/look/tool.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`、`src/app/boot.ts`、`src/app/runtime.ts`、`src/engage-policy/index.ts`：移除 `onImageDescribed` 与 `imageDigestOf` 透传。
  - `src/engage-policy/planner-agent.ts`：从 `../qq/round-images.ts` 导入 `isInboundImageRef`；删除 `makeDigestLookup`、`digestMemo`、`memoDigestOf`、`imageDigestOf` 与 `[图片 ref：摘要]` 分支；`preparePlannerTask` 直接对 `collectPlannerImageRefs(options.items, options.recent)` 调 `planImages`（保留 3 图 / GIF 2 帧预算、静态图优先、独立超时与伪造标签中和）。
  - `agents/engage-planner/system.md`：移除 `[图片 inbound/…：一句话]` 摘要形态描述，明确只有 `[图片#N inbound/…]` 缩略图与裸 `[图片 …]` 两档。
  - 同步更新 `test/look-metadata.test.ts` 与 `test/engage-policy.test.ts`（将 `isInboundImageRef` 词法安全围栏测试迁入 `test/engage-policy.test.ts` 或 `test/round-images.test.ts` 保留守卫，防止 `meme-inbox/*` / `browser/*` / `..` / 冒号 / 零宽字符回归）。
- [ ] **Step 4: 运行测试与类型检查确认通过**
  Run: `node --test test/group-model-routing.test.ts test/look-metadata.test.ts test/engage-policy.test.ts && npm run typecheck`
  Expected: PASS（0 失败）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add -A
  git1 commit -m "refactor(vision): 解绑主模型原生识图开关并退役看图摘要缓存链"
  ```

---

### Task 3：退役图片跨拍滞留滑窗 `WindowImageRetention`（统一轮末立即剥图护前缀缓存）

**Depends on:** `Task 2`

**Files:**
- Modify: `src/round-image-strip.ts`
- Modify: `src/app/rounds.ts`
- Test: `test/round-image-strip.test.ts`, `test/model-fallback-rounds.test.ts`, `test/engage-policy-integration.test.ts`

- [ ] **Step 1: 更新 `test/round-image-strip.test.ts` 与 `test/engage-policy-integration.test.ts` 契约断言（先红）**
  移除 `createWindowImageRetention` / `PLANNER_RECENT_WINDOW` 滑窗用例；断言 `src/app/rounds.ts` 不含 `createWindowImageRetention` / `PLANNER_RECENT_WINDOW`，群聊与私聊统一在 `finally` 释放在途前立即用 `stripRoundImagesWithStatus` 剥离 `placedImageEntries`（仅在剥离失败/`unanswered` 时记入轻量 `pendingStripEntries` 兜底集合，供下轮或纯文本候选前重试，绝不跨拍刻意滞留图片）；保留 `context_overflow` 清空 `placedImageEntries`、纯文本 failover 剥离本轮 `placedImageEntries` 与 `skippedBacklog` 联动断言。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/round-image-strip.test.ts test/engage-policy-integration.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 退役 `WindowImageRetention` 并统一 `rounds.ts` 轮末立即剥图 + 失败重试兜底**
  - `src/round-image-strip.ts`：删除 `PLANNER_RECENT_WINDOW`、`RetainedImageEntry`、`WindowImageRetention`、`createWindowImageRetention`。
  - `src/app/rounds.ts`：删除 `imageRetention`、`minArrivalSeq`、`SubmitRoundInput.maxArrivalSeq`（保留 `maxArrivalSeq` 辅助函数供 `advanceSeenSeq` 使用）、`imageFallbackStripped`；新增极简纯内存 `pendingStripEntries = new Map<string, Set<EntryId>>()`（**仅**在 `stripRoundImagesWithStatus` 抛错或返回 `unanswered` 时记录失败未剥离的 entryId，`ok`/`noop` 后删除，`compactWithGuard` 换页成功时 `pendingStripEntries.delete(String(conv.id))`）。
    - 纯文本候选开跑前或 failover 切纯文本候选前：若 `pendingStripEntries` 有上次失败残留 entry 先补剥（failover 时补剥失败则 `break candidateLoop`）；若本轮 `activeImageBlocks.length > 0` 再剥本轮 `placedImageEntries` 并改写 `[图片提示]` 为 `look` 提示；
    - `finally` 中（`releaseTrackedInFlight()` 之前）：对 `[...placedImageEntries, ...(pendingStripEntries.get(convKey) ?? [])]` 立即执行 `stripRoundImagesWithStatus(conv, targets, ctx)`，成功（`ok`/`noop`）即清零，仅失败/`unanswered` 时留入 `pendingStripEntries` 等下轮兜底。
  - 同步更新 `test/model-fallback-rounds.test.ts` 与 `test/engage-policy-integration.test.ts`。
- [ ] **Step 4: 运行测试与类型检查确认通过**
  Run: `node --test test/round-image-strip.test.ts test/model-fallback-rounds.test.ts test/engage-policy-integration.test.ts && npm run typecheck`
  Expected: PASS（0 失败）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/round-image-strip.ts src/app/rounds.ts test/round-image-strip.test.ts test/model-fallback-rounds.test.ts test/engage-policy-integration.test.ts
  git1 commit -m "refactor(rounds): 退役群聊历史图片滞留滑窗并统一轮末立即剥图"
  ```

---

### Task 4：退役在线表演导演层（`move` 五选一 + `style-drift.ts` 在线闭环 + `guide` 矛盾说教）并收敛 6 键纯离线体检表

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Delete: `src/engage-policy/style-drift.ts`
- Modify: `src/prompt/engage-profile.ts`, `src/egress/style-hint.ts`, `src/app/rounds.ts`, `src/app/runtime.ts`
- Modify: `src/engage-policy/types.ts`, `src/engage-policy/social-state.ts`, `src/engage-policy/planner-agent.ts`, `src/engage-policy/guidance.ts`, `src/engage-policy/index.ts`, `src/engage-policy/audit-log.ts`, `src/engage-policy/audit-report.ts`
- Modify: `agents/engage-planner/tool.json`, `agents/engage-planner/system.md`, `prompt/messages.md`
- Modify: `prompt/personas/{默认,gemini,claude,grok,qwen,鲸鱼娘,爱莉希雅,凯尔希,长征机}/engage.md`
- Modify: `scripts/style-eval.ts`, `scripts/style-replay.ts`
- Test: `test/engage-profile.test.ts`, `test/engage-policy.test.ts`, `test/engage-policy-integration.test.ts`, `test/planner-audit.test.ts`, `test/prompts.test.ts`, `test/prompt-inspect.test.ts`

**Interfaces:**
- Produces in `src/prompt/engage-profile.ts`:
  - `ENGAGE_PROFILE_KEYS = ["length_p50", "long_ratio", "signature_ratio", "signature_tokens"]` + optional `["short_ratio", "multi_msg_ratio"]`
  - `hitSignatureTokens`, `medianOf`, `quantileOf`, `iqrRatioOf`

- [ ] **Step 1: 迁移纯统计函数并删除 `src/engage-policy/style-drift.ts`**
  - 将 `hitSignatureTokens` / `medianOf` / `quantileOf` / `iqrRatioOf` 迁入 `src/prompt/engage-profile.ts`；`src/egress/style-hint.ts:18` 改为从 `../prompt/engage-profile.ts` 导入 `hitSignatureTokens`（保留 `style-hint.ts` 全部 4 套机制不动）；删除 `src/engage-policy/style-drift.ts`。
  - `src/prompt/engage-profile.ts` 移除 `moves` 与 5 个 `*_ratio` 动作键及和为 1 校验；`src/app/rounds.ts` `signatureAllowlistOf` 直接返回 `personaStyleProfileOf(...)?.signatureTokens ?? []`；`src/app/runtime.ts` 移除 `personaStyleProfileOf` 注入。
- [ ] **Step 2: 全面移除 Planner `move`、在线滑窗风格追踪与 `guide` 矛盾说教**
  - `agents/engage-planner/tool.json` 与 `system.md`：移除 `move` 字段与五选一说明，保留 `{ action, reason, targetMsgId, angle }` 极简唤醒路标。
  - `src/engage-policy/{types.ts,social-state.ts,planner-agent.ts,index.ts,audit-log.ts,audit-report.ts}`：移除 `ENGAGE_REPLY_MOVES`、`EngageReplyMove`、`StyleSample`、`recentMoves`、`styleSamples`、`roundSpokeCounts`、`beatMoveByBeatId`、`driftNotes`、`allowedSignatureTokens` 及新审计记录中的 `move`。
  - `src/engage-policy/guidance.ts`：移除 `moveLine` / `extraLines`；`renderGuideGuidance` 仅在 `dense` 或 `soloExchangeTurns >= 2` 时输出附注（不再输出 `quiet` / `neutral` 矛盾说教）；`prompt/messages.md` 删除 12 个已退役键（保留全部 `style_hint_*` 与语音提醒键）。
- [ ] **Step 3: 同步 9 份 `engage.md` 与离线评测脚本 `scripts/style-eval.ts` / `style-replay.ts`**
  - 9 份 `prompt/personas/*/engage.md` 删掉 frontmatter 5 个 `*_ratio` 动作键与正文中的 `move` 选动作指引（保留 `grok` 的 `无字` 与 `凯尔希` 的 `沉默是默认`）。
  - `scripts/style-eval.ts` 与 `scripts/style-replay.ts` 移除 `move` 归因与 `computeStyleDrift`，保留 6 项纯客观出站指标。
- [ ] **Step 4: 同步更新全部相关单测并跑通验证**
  更新 `test/engage-profile.test.ts`、`test/engage-policy.test.ts`、`test/engage-policy-integration.test.ts`、`test/planner-audit.test.ts`、`test/prompts.test.ts`、`test/prompt-inspect.test.ts`。
  Run: `npm run prompts && npm run typecheck && npm test`
  Expected: PASS（0 失败）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add -A
  git1 commit -m "refactor(engage): 退役在线风格导演层并收敛六键纯离线评测靶表"
  ```

---

### Task 5：同步校准 `persona-crafting` / `planner-eval` 技能指南与全量门禁验收

**Depends on:** `Task 4`

**Files:**
- Modify: `.agents/skills/persona-crafting/SKILL.md`
- Modify: `.agents/skills/persona-crafting/references/quant-spec-and-replay.md`
- Modify: `.agents/skills/persona-crafting/references/yugang-runtime.md`
- Modify: `.agents/skills/planner-eval/SKILL.md`
- Modify（按需核对）: `AGENTS.md`

- [ ] **Step 1: 更新两套技能文档与参考附录**
  - `persona-crafting`：更新为 4 必填 + 2 可选纯客观出站靶标，删除 5 个 `move` 比例与在线 `style-drift` 章节，明确写死防回潮红线（量化指标仅供离线 `style:eval` / `style:replay` 校准人设文本，严禁接入线上运行时尾注）。
  - `planner-eval`：移除 `move` 与 `imageDigestCache` 描述，对齐「多模态裁判 3 图/GIF 2 帧直读 + 主模型支持识图即 inline 直读 + 轮末立即剥图」。
  - 核对 `AGENTS.md` 若涉及已删机制则同步修订。
- [ ] **Step 2: 运行全量验证门禁**
  Run: `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && npm test`
  Expected: 全部 PASS（0 失败）。
- [ ] **Step 3: 提交**
  ```bash
  git1 add .agents/skills/ AGENTS.md
  git1 commit -m "docs(skills): 校准人格微调与裁判评估指南的纯离线量化边界"
  ```
