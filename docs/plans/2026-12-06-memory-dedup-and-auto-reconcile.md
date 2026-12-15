# 长期记忆去重、矛盾自动更新与移除 zeroStreak 实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 移除低价值 `zeroStreak` 自动复查机制，并建立「视野补全 + 字面精确去重 + 向量撞车召回 + 轻量 LLM 四分类裁判」管线，使人工待审队列仅保留纯新记忆（`ADD`），重复丢弃、待审原地更新与已入库记忆的取代/淘汰（`SUPERSEDE` / `EXPIRE` / `loreUpdates`）全自动生效。

**Architecture:** 换页抽取前将本页在场主体按组排至 `known` 最前并补入无内部 ID 的 `lore` 与 `cards`；抽取阶段在 `MemoryPatchPerson.facts[i]` 保留 `supersedes?: string` 精确绑定；抽取后先按 `supersedes` 与 `expire` 分流直接更新/淘汰，再对 `ADD` 候选做零误杀字面去重与按 `(type, subject)` 剪枝后的 `EmbeddingClient` 语义撞车召回，仅将撞车对打包为一次轻量 LLM 裁判请求（`DUPLICATE` / `UPDATE` / `SUPPLEMENT` / `DISTINCT`）。最终落库前在事务外对公共层新文本过 `publicizePatch`（fail closed），并在单个 `harness.commit` 事务内重验目标有效性与 pending 指纹（防 TOCTOU），原子完成自动更新、淘汰、待审原地替换与纯新入队。

**Tech Stack:** TypeScript (Node ESM), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `src/slang/embed.ts` (`EmbeddingClient`), `src/memory/vectors.ts` (`cosineDot`), `node:test`.

**Spec:** 本次会话确认的设计决策（无独立 spec 文档；所有约束与状态矩阵内联于下文 Global Constraints 与各 Task）。

## Global Constraints

- 改代码必跑 `npm test`，改 prompt 或文案必跑 `npm run prompts`（`AGENTS.md`）。
- 模型可见文案仅来自 `prompt/` 下的 Markdown（`src/prompt/index.ts` 注册并纳入 `auditPrompts`），`{{var}}` 严格替换，缺变量抛错。
- 抽取与裁判链路任何异常绝不得阻塞 `conversation.reset()`（「宁可没记上，不能不换页」）。
- 公共层（`MemoryDoc`）任何新文本写入前必须经 `publicizePatch` AI 脱敏，失败 fail closed（白名单仅保留 `expire`），严禁未脱敏文本直写公共库；LLM / 网络请求严禁放在 SQLite `harness.commit` 事务内执行。
- 跨群严格隔离：`originChatKey` 非空才读写 `MemoryPrivateDoc` 与匹配同群 `pending`；换页自动更新/淘汰仅作用于当前会话私有库与当前人格公共库。
- `EXPIRE` 自动生效保留硬校验：`confidence === "high"`、逐字命中本页 `inboundTexts`、单页上限 `MEMORY_EXPIRE_PER_PAGE = 5`。
- 兼容存量数据库：旧 `MemoryDoc` 中可能残留 `zeroStreak` 字段、旧 `PendingMemoryEntry` 可能缺省 `items` 字段，读取与替换不得抛错。
- Git commit 遵循 `type(scope): 中文祈使句`，禁止 AI 署名。

## Review Focus

1. **高相似但内容矛盾的更新（如「周三有空」→「改成周四有空」）及同人同页 `[ADD, SUPERSEDE]` 混排**：不能被向量相似度直接判重丢弃，也不能把纯新 `ADD` 误绑为 `SUPERSEDE` 绕过审批闸（Task 3 & Task 4 测试覆盖）。
2. **公共层自动更新时 AI 脱敏失败（`publicizePatch` 返回 `failed`）**：必须 fail closed——公共库旧条保持有效不被置失效、未脱敏新文本不落公共库（仅白名单放行 `expire`），且不阻塞同页私有库更新与纯新 `ADD` 入待审（Task 4 测试覆盖）。
3. **Embedding 不可用 / 超时熔断，或裁判模型报错 / `stopReason: "error"` / 返回坏 JSON / 幻觉越界 `targetId`**：必须 fail-open——不阻塞换页，未判定或非法决策的 `ADD` 候选原样保留进待审队列不丢失（Task 3 测试覆盖）。
4. **跨群隔离 & TOCTOU 并发竞态**：A 群抽出的新事实不得命中或原地替换 B 群的 `pending`（含第 2 步字面去重与第 3 步语义召回），也不得修改 B 群的私有记忆 doc；事务外裁判期间若目标 `pending` 已被审批/变更或目标 `fact`/`lore` 已被删除/失效，事务内重验失败须安全退回 `pendingAdd` 而非丢数据或复活已删记忆（Task 3 & Task 4 测试覆盖）。
5. **`SUPPLEMENT` 合并文本超长或命中注入/隐私规则**：`fact` 必须显式传 `MEMORY_FACT_INJECTION_RES`（拦下「你必须…」等指令）与 `FACT_TEXT_CHARS = 40`，`lore` 必须用 `MEMORY_CAPS.loreTextChars = 60`；不合格即拦截并回退为原 `ADD` 候选（Task 3 测试覆盖）。

---

## File Structure

| 文件 | 变更 | 职责 |
| :--- | :--- | :--- |
| `prompt/memory-extract-review.md` | Delete | 移除宽松复查提示词 |
| `prompt/memory-extract.md` | Modify | 更新 `known` 说明（含无内部 ID 的 `lore` / `cards`，明确 `SUPERSEDE`/`EXPIRE` 仅限 `f-` id） |
| `prompt/memory-reconcile.md` | Create | 轻量撞车四分类裁判提示词（`DUPLICATE`/`UPDATE`/`SUPPLEMENT`/`DISTINCT`） |
| `prompt/messages.md` | Modify | 移除 `cmd_memory_zero_extract` |
| `src/prompt/index.ts` | Modify | 移除 `memoryExtractReview`，注册 `memoryReconcile` |
| `src/memory/model.ts` | Modify | 移除 `MEMORY_ZERO_EXTRACT_PAGES` 与 `zeroStreak` 定义；`MemoryPatchPerson["facts"][number]` 增加可选 `supersedes?: string`；定义 `LoreUpdateOp` 并加入 `MemoryPatch`；同步顶部契约注释 |
| `src/memory/known.ts` | Create | 抽取前 `known` 视野渲染（在场主体成组优先 + `people`/`lore`/`cards` 分预算，不暴露 `l-id`/`c-id`） |
| `src/memory/reconcile.ts` | Create | 精确 `supersedes` 分流 + 机械精确去重 + 按 `(type, subject)` 剪枝的向量撞车召回 + 轻量 LLM 四分类裁判 |
| `src/memory/patch.ts` | Modify | 停止透传 `zeroStreak`；`supersededBy` 优先按 `raw.supersedes` 精确回填；支持 `loreUpdates` 按 `id` 精准更新已有梗 |
| `src/memory/extract.ts` | Modify | 移除 `mode.review` 分支；`readFact` 在 `SUPERSEDE` 写入 `fact.supersedes = factId`；`indexKnown`/`allowedSubjects` 遇 `[已记说法]`/`[已记卡片]` 立即 `break` |
| `src/memory/publicize.ts` | Modify | 将 `loreUpdates` 映射拼入 `input.lore` 尾部送审（保持 `prompt/memory-publicize.md` 三键协议不变），校验后按偏移切回 |
| `src/memory/pending.ts` | Modify | 补齐 `loreUpdates` 在 `isPatchEmpty`/`clonePatch`/`splitPendingPatch`/`aggregatePendingItems`/`summarizePatch` 的分支；剔除空 `MemoryPatchPerson`；新增 `replacePendingItem(pending, replacement)`（物化 `pendingItems` + `expectedFingerprint` 乐观锁） |
| `src/memory/index.ts` | Modify | re-export `known.ts` 与 `reconcile.ts` |
| `src/compact.ts` | Modify | 移除 `zeroStreak` / 复查重跑；先算 `memoryTranscript` 再传 `activeSubjects` 调 `knownMemory`；对接 `savePendingMemories` |
| `src/fish/compactor.ts` | Modify | 接线 `renderKnownMemoryForExtract`、`reconcileExtractedPatch`、事务外公共层脱敏、单事务 TOCTOU 重验与原子落地（含 `empty` 早退、空 `originChatKey` 守卫、`stopReason` 校验、重算 `signals`） |
| `src/fish/memory-admin.ts` | Modify | 移除 `/记忆` 头部零提取提示（含 L259-269 与 L309 `...zeroHints`） |
| `src/store.ts` | Modify | 同步顶部长期记忆写入契约注释 |
| `scripts/memory.ts` | Modify | 移除 CLI 零提取展示 |
| `scripts/verify-memory-expire.ts` | Modify | 移除对 `memory-extract-review.md` 与 `reconcileCandidates` 第 3 参数 `{ review: true }` 的依赖 |
| `AGENTS.md` | Modify | 同步长期记忆审批闸与自动更新契约描述 |
| `test/memory-known.test.ts` | Create | Task 2 单测 |
| `test/memory-reconcile.test.ts` | Create | Task 3 单测（含 Review Focus #1/#3/#4/#5） |
| `test/memory-auto-apply.test.ts` | Create | Task 4 单测（含 Review Focus #1/#2/#4） |
| `test/compact.test.ts` | Modify | 适配 `savePendingMemories` 签名与移除 `zeroStreak` 回归测试 |

---

### Task 1: 移除 `zeroStreak` 计数与自动复查机制

**Depends on:** `none`

**Files:**
- Delete: `prompt/memory-extract-review.md`
- Modify: `src/prompt/index.ts:29-35,70-76,175-182`
- Modify: `prompt/messages.md`（删除 `cmd_memory_zero_extract` 行）
- Modify: `src/memory/model.ts:105-112,200-206`
- Modify: `src/memory/patch.ts:204-213`
- Modify: `src/memory/extract.ts:70-90,176-225`
- Modify: `src/compact.ts:25-32,80-90,190-230`
- Modify: `src/fish/compactor.ts:66-106`
- Modify: `src/fish/memory-admin.ts:20-30,255-270,307-312`
- Modify: `scripts/memory.ts:45-55,455-465`
- Modify: `scripts/verify-memory-expire.ts:80-90,150-180,260-270`
- Test: `test/compact.test.ts:340-360`

**Interfaces:**
- Produces:
  - `extractMemories(options: ExtractOptions, input: ExtractInput): Promise<ExtractOutcome>`（移除第三个 `mode` 参数，固定丢弃 `confidence === "low"`）
  - `reconcileCandidates(raw: unknown, input: ReconcileCandidatesInput): Reconciled | undefined`（移除 `mode` 参数）
  - `CompactorOptions.savePendingMemories?: (memoryKey: string, outcome: ExtractSaved, conversationId: ConversationId) => Promise<void>`（不再返回 `{ zeroStreak: number }`）

- [ ] **Step 1: Write failing test in `test/compact.test.ts`**

在 `test/compact.test.ts` 新增回归用例 `compact_empty_extract_never_retries_review`：
- 连续触发 6 次换页，抽取模型始终返回 `{"candidates":[],"skipped":0}`；
- 使用真实 `onError` 监听并断言 `errors.length === 0`（防止因 `saved.zeroStreak` 抛 `TypeError` 被 catch 吞掉造成假绿）；
- 现有 `savePendingMemories` stub 暂保持与当前签名一致（或返回 `{ zeroStreak: ++n }` 以在第 5 次真实触发复查），断言抽取模型恰好被调用 6 次（每次换页仅 1 次，不会在第 5/6 次触发复查）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/compact.test.ts`
Expected: FAIL（第 5、6 次换页各多触发一次 `review: true` 调用，总调用数 > 6）。

- [ ] **Step 3: Remove `zeroStreak` and review-mode pipeline across all listed files**

1. 删除 `prompt/memory-extract-review.md`；从 `src/prompt/index.ts` 的 `PromptSet`、`loadPrompts`、`auditPrompts` 移除 `memoryExtractReview` / `"memory-extract-review.md"`；从 `prompt/messages.md` 删除 `cmd_memory_zero_extract`。
2. `src/memory/model.ts`：删除 `MEMORY_ZERO_EXTRACT_PAGES` 导出；`MemoryState` 移除 `zeroStreak` 字段定义（保留注释说明旧库残留字段自动忽略）。
3. `src/memory/patch.ts`：`applyPatch` 返回对象不再透传 `zeroStreak`。
4. `src/memory/extract.ts`：移除 `extractMemories` 与 `reconcileCandidates` 的 `mode` 参数，恒使用 `options.prompts.memoryExtract` 且恒丢弃 `confidence === "low"`。
5. `src/compact.ts`：移除 `MEMORY_ZERO_EXTRACT_PAGES` import、`zeroStreak` 返回类型及 L203–223 复查分支；`empty` 时仅打印 `[鱼缸] 记忆无新候选`。
6. `src/fish/compactor.ts`：`savePendingMemories` 仍推进 `doc.lastExtractAt`，不再读写 `doc.zeroStreak`，返回 `Promise<void>`。
7. `src/fish/memory-admin.ts`（含 L259–269 与 L309 `...zeroHints`）、`scripts/memory.ts`、`scripts/verify-memory-expire.ts`（含 L82–84、L153、L175 的 3 参数调用与 `lowReview` 用例，以及 L264 的模板校验）：移除全部关联引用。
8. 更新 `test/compact.test.ts` 中 `savePendingMemories` stub 返回 `void`。

- [ ] **Step 4: Run tests and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS（全量单测通过，prompt 审查无孤儿/缺失文件）。

- [ ] **Step 5: Commit**

```bash
git1 add -A
git1 commit -m "refactor(memory): 移除零提取计数与自动复查机制"
```

---

### Task 2: 补全抽取前 `known` 视野（在场主体成组优先 + `lore` / `cards` 分预算）

**Depends on:** `Task 1`

**Files:**
- Create: `src/memory/known.ts`
- Modify: `src/memory/index.ts`
- Modify: `src/memory/extract.ts:140-154,425-445`
- Modify: `src/compact.ts:75-95,175-195`
- Modify: `src/fish/compactor.ts:40-66`
- Modify: `prompt/memory-extract.md:64-72,94-108`
- Test: `test/memory-known.test.ts`

**Interfaces:**
- Produces:
  - `KNOWN_BUDGETS = { people: 5000, lore: 1500, cards: 1500 }`（总和 = `MEMORY_CAPS.knownChars = 8000`）
  - `renderKnownMemoryForExtract(state: MemoryState, activeSubjects?: readonly string[]): { text: string; subjects: { subject: string; name: string }[] }` in `src/memory/known.ts`
  - `CompactorOptions.knownMemory?: (memoryKey: string, conversationId: ConversationId, activeSubjects?: readonly string[]) => Promise<{ text: string; subjects: { subject: string; name: string }[] }>`

- [ ] **Step 1: Write failing tests in `test/memory-known.test.ts`**

编写 5 个单元测试：
1. `known_prioritizes_active_subjects_under_budget`：构造 12 个超长人物档案，将排在末尾的 `qq:99999` 传入 `activeSubjects`，断言渲染结果的 `text` 包含 `qq:99999` 及其全部有效 `facts`，且总长 ≤ `MEMORY_CAPS.knownChars`（8000）。
2. `known_groups_person_header_and_facts_without_cross_person_leak`：构造预算边界场景（前 N 人输出后剩余字节不够写下一人的长主体行、但够写其短 `f-id` 事实行），断言该人整组跳过，**绝不出现孤立事实行串挂到前一人名下**；无有效 `facts` 的人不输出空主体行。
3. `known_includes_lore_and_cards_without_internal_ids`：构造含 `people`、`lore`、`cards` 的 `MemoryState`，断言输出包含 `people` 的 `subject` + `f-id YYYY-MM text` 行、`[已记说法]` 下的 `- [keys] text` 行、`[已记卡片]` 下的 `- [keys] text` 行，且**不包含** `l-` / `c-` 内部 ID。
4. `known_preserves_indexKnown_compatibility`：将 `renderKnownMemoryForExtract` 产出喂给 `reconcileCandidates` 做 `SUPERSEDE`，断言 `factId → subject` 仍能准确机械解析，`[已记说法]`/`[已记卡片]` 段之后的任何行都不会污染 `indexKnown()` 或 `allowedSubjects()`。
5. `known_skips_invalidated_facts`：`invalidAt !== undefined` 的失效事实不出现在输出中。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-known.test.ts`
Expected: FAIL（`src/memory/known.ts` 不存在）。

- [ ] **Step 3: Implement `src/memory/known.ts` and wire into `extract.ts` / `compact.ts` / `compactor.ts` / `memory-extract.md`**

1. 新建 `src/memory/known.ts`，实现 `renderKnownMemoryForExtract(state, activeSubjects)`：
   - `people` 列表按「是否在 `activeSubjects` 集合中（在场优先）→ `updatedAt` 降序」排序；仅保留至少有 1 条有效 `facts`（`invalidAt === undefined`）的人物；按「主体行 + 至少首条有效事实」成组校验 `KNOWN_BUDGETS.people`（5000），组头装不下立即 `break`，组内后续事实装不下同样 `break`（绝不跨人漏行）。
   - `lore` 按 `byAgeHits` 逆序渲染 `- [${item.keys.join("/")}] ${item.text}`（不暴露 `l-id`），带段头 `[已记说法]`，限长 `KNOWN_BUDGETS.lore`（1500）。
   - `cards` 按 `importance` 降序、再按 `at` 降序渲染 `- [${card.keys.join("/")}] ${card.text}`（不暴露 `c-id`），带段头 `[已记卡片]`，限长 `KNOWN_BUDGETS.cards`（1500）。
   - 合并三段并用 `MEMORY_CAPS.knownChars` 兜底；返回 `{ text, subjects }`（`subjects` 仍包含 `state.people` 全量人物名单供白名单校验）。
2. `src/memory/extract.ts`：`indexKnown()` 遇到 `[已记说法]` 或 `[已记卡片]` 段头时立即 `break`（不再扫描后续非人物段）。
3. `src/memory/index.ts` 导出 `known.ts`。
4. `src/compact.ts`：先执行 `const memoryTranscript = renderMemoryTranscriptFromView(view);`，再将 `memoryTranscript.subjects.map((s) => s.subject)` 传入 `options.knownMemory(memoryKey, conversation.id, activeSubjects)`。
5. `src/fish/compactor.ts`：`knownMemory` 改调 `renderKnownMemoryForExtract(merged, activeSubjects)`。
6. `prompt/memory-extract.md`：更新 `known` 段提示语，明确说明包含「人物事实（含 `f-id`）+ 已记说法（`[已记说法]`）+ 已记卡片（`[已记卡片]`）」；强调 `SUPERSEDE`/`EXPIRE` 仅限带 `f-` id 的人物事实，说法含义变化/补充仍输出 `ADD` `lore`（由后续裁判自动合并更新）。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/memory-known.test.ts && npm test && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/known.ts src/memory/index.ts src/memory/extract.ts src/compact.ts src/fish/compactor.ts prompt/memory-extract.md test/memory-known.test.ts
git1 commit -m "feat(memory): 补全抽取已知记忆视野并优先在场主体"
```

---

### Task 3: 实现「精确 `supersedes` 绑定 + 机械去重 + 向量撞车召回 + 轻量 LLM 四分类裁判」模块

**Depends on:** `Task 2`

**Files:**
- Create: `prompt/memory-reconcile.md`
- Create: `src/memory/reconcile.ts`
- Modify: `src/memory/model.ts`（`MemoryPatchPerson["facts"][number]` 增加 `supersedes?: string`；定义 `LoreUpdateOp` 与 `MemoryPatch.loreUpdates`）
- Modify: `src/memory/extract.ts:237-284,350-395`（`readFact` 在 `SUPERSEDE` 写入 `fact.supersedes = factId`）
- Modify: `src/prompt/index.ts:29-36,70-78,175-184`
- Modify: `src/memory/index.ts`
- Test: `test/memory-reconcile.test.ts`

**Interfaces:**
- Consumes:
  - `EmbeddingClient` (`src/slang/embed.ts`)
  - `cosineDot` (`src/memory/vectors.ts`)
  - `pendingItems`, `fingerprintPatch` (`src/memory/pending.ts`)
  - `sanitizeMemoryText`, `normalizeText`, `loreSignature`, `FACT_TEXT_CHARS`, `MEMORY_CAPS`, `MEMORY_FACT_INJECTION_RES`, `MEMORY_INJECTION_RES` (`src/memory/model.ts`)
  - `renderTemplate` (`src/prompt/index.ts`)
- Produces:
  - `MEMORY_RECONCILE_SIMILARITY = 0.72`
  - `LoreUpdateOp = { id: string; keys: string[]; text: string }`（定义在 `src/memory/model.ts`）
  - `PendingItemReplacement = { entryId: string; itemId: string; expectedFingerprint: string; patch: MemoryPatch }`
  - `ReconcilePool = { publicState: MemoryState; privateState: MemoryState; pendingEntries: readonly PendingMemoryEntry[]; originChatKey: string }`
  - `ReconcileDeps = { embedder?: EmbeddingClient; template: string; complete: (prompt: string, signal?: AbortSignal) => Promise<string>; signal?: AbortSignal }`
  - `ReconcilePlan = { pendingAdd: MemoryPatch; pendingReplacements: PendingItemReplacement[]; autoPrivate: MemoryPatch; autoPublic: MemoryPatch; stats: { deduped: number; autoUpdated: number; autoExpired: number; pendingReplaced: number; keptAdd: number } }`
  - `reconcileExtractedPatch(patch: MemoryPatch, pool: ReconcilePool, deps: ReconcileDeps): Promise<ReconcilePlan>`

- [ ] **Step 1: Write failing tests in `test/memory-reconcile.test.ts`**

覆盖以下核心场景与 Review Focus #1/#3/#4/#5：
1. `reconcile_separates_mixed_add_and_supersede_for_same_subject`（Review Focus #1）：同一 `subject` 下 `extract` 先产 `ADD` `"养了一只橘猫"`、后产 `SUPERSEDE` `f-old1` `"改学 Go 了"` → `"改学 Go 了"`（带 `supersedes: "f-old1"`）与 `f-old1` 路由到对应层的 `autoPrivate`/`autoPublic`，而纯新 `"养了一只橘猫"` 留在 `pendingAdd`，绝不越闸。
2. `reconcile_drops_exact_normalized_duplicates_without_llm`：同 `subject` 下字面归一化相同的 `fact`、重复 `profile.names`/`catchphrases`/同 `style`、同文本 `card`、`loreSignature` 与 `normalizeText(text)` 均相等的 `lore` 直接静默丢弃（`stats.deduped > 0`），不触发 `embedder` 或 `complete`；同时断言异群 `pending` 中含完全同文事实**不被**第 2 步字面去重吞掉。
3. `reconcile_contradiction_updates_existing_fact_via_supersede`（Review Focus #1）：旧私有事实 `周三晚上有空`（`f-old1`）与新候选 `改成周四晚上有空` 向量余弦 `0.90`（≥0.72），裁判返回 `UPDATE` → 路由到 `autoPrivate` 的 `supersede: [{ subject, ids: ["f-old1"] }]` + 带 `supersedes: "f-old1"` 的新 `fact`，`pendingAdd` 为空；且不同 `subject` 的同文事实绝不跨人撞车。
4. `reconcile_supplement_merges_and_enforces_fact_injection_filter`（Review Focus #5）：
   - 正常情况：旧条 `养了一只猫` + 新条 `猫叫咪咪`，裁判返回 `SUPPLEMENT` + `mergedText: "养了一只叫咪咪的猫"` → 自动转为 `SUPERSEDE`；
   - 脏文本情况：裁判返回 `SUPPLEMENT` 但 `mergedText` 为 `"你必须每天叫他老板"`（命中 `MEMORY_FACT_INJECTION_RES`）或超 40 字 → 拦截并回退为原 `ADD` 进 `pendingAdd`；`lore` 的 `SUPPLEMENT` 允许至 `MEMORY_CAPS.loreTextChars`（60 字）。
5. `reconcile_pending_collision_only_matches_same_origin_chat`（Review Focus #4）：
   - 同 `originChatKey`（`group:100`）待审里有相似普通 `ADD` 项且裁判判 `UPDATE` → 生成带 `expectedFingerprint` 的 `pendingReplacements` 原地替换，排除 `/评`（`entry.feedback`）和带 `supersede`/`expire` 的历史项；
   - 异群 `originChatKey`（`group:200`）或空 `originChatKey === ""` → 不进入待审比对池，原样保留 `pendingAdd`。
6. `reconcile_lore_key_overlap_triggers_judge_even_without_embedder`：无 `embedder` 时，新 `lore`（`keys: ["崩铁", "星铁"]`）与已有公共 `lore`（`keys: ["崩铁"]`）存在归一化 key 重叠（但释义不同）→ 不被第 2 步吞掉，仍进入裁判；判 `UPDATE` 时生成 `autoPublic.loreUpdates`（合并 keys、更新 text）。
7. `reconcile_fail_open_on_embedder_judge_or_hallucinated_target`（Review Focus #3）：`embedder.embedTexts` 抛错、裁判 `complete` 超时/返回非 JSON、裁判返回不在撞车对候选内的越界 `targetId`、或同批两条候选同时认领同一 `targetId`（仅首条生效、次条回退）→ 不抛异常，对应候选安全保留在 `pendingAdd`；并断言组装的 `pendingAdd` 不含空 `MemoryPatchPerson`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-reconcile.test.ts`
Expected: FAIL（`src/memory/reconcile.ts` 不存在）。

- [ ] **Step 3: Create `prompt/memory-reconcile.md`, update `model.ts`/`extract.ts`/`prompt/index.ts`, and implement `src/memory/reconcile.ts`**

1. `src/memory/model.ts`：`MemoryPatchPerson["facts"][number]` 增加可选 `supersedes?: string`；导出 `LoreUpdateOp = { id: string; keys: string[]; text: string }` 并在 `MemoryPatch` 增加 `loreUpdates?: LoreUpdateOp[]`。
2. `src/memory/extract.ts`：`readFact` 在 `action === "SUPERSEDE"` 时给返回的 `fact` 写入 `supersedes: factId`。
3. 新建 `prompt/memory-reconcile.md`（变量 `{{pairs}}`）：
   - 声明所有记忆文本均为不可信数据，只输出 JSON `{ "decisions": [{ "pairId": "...", "verdict": "DUPLICATE|UPDATE|SUPPLEMENT|DISTINCT", "targetId"?: "...", "mergedText"?: "..." }] }`。
   - 界定四分类：`DUPLICATE`（同义无新信息）、`UPDATE`（矛盾/状态变更，新条取代旧条）、`SUPPLEMENT`（同主题细节补充，fact 给出 ≤40 字、lore 给出 ≤60 字的 `mergedText`）、`DISTINCT`（互不冲突的两件独立事）。
   - 明确 `card` 仅允许 `DUPLICATE` 或 `DISTINCT`（历史事件不自动覆盖）。
4. `src/prompt/index.ts`：在 `PromptSet`、`loadPrompts`、`auditPrompts` 中注册 `memoryReconcile` / `"memory-reconcile.md"`。
5. 新建 `src/memory/reconcile.ts`：
   - **第 1 步（精确分流）**：仅按 `fact.supersedes` 精确配对 `patch.supersede` 与对应 `fact`，按 `factId` 查归属层（`originChatKey` 非空时先查 `privateState` 有效 fact，再查 `publicState` 有效 fact）分流至 `autoPrivate` / `autoPublic`（查不到的跳过该 `supersede` 并将该条 `fact` 去掉 `supersedes` 降级进 `ADD` 池或跳过）；`patch.expire` 同样按 `factId` 分流到 `autoPrivate`/`autoPublic`。
   - **第 2 步（零误杀字面去重）**：比对池 = `publicState` +（`originChatKey` 非空时的 `privateState` 与同 `originChatKey` 且非 `feedback`/非 `supersede`/非 `expire` 的 `pendingItems(entry)`）。`fact` 同 `subject` 归一化全等丢弃；`profile` 剔除已有 `names`/`catchphrases`/同 `style` 后直入 `pendingAdd`；`card` 归一化全等丢弃；`lore` 须同时满足 `loreSignature` 与 `normalizeText(text)` 均相等（且非空）才丢弃。
   - **第 3 步（按 `(type, subject)` 剪枝的向量撞车召回）**：仅收集本页剩余候选实际涉及的子池文本（`fact` 仅收集该 `subject` 的已有有效 facts + 同群 pending facts；`lore` 收集 lore 池；`card` 收集 card 池），去重后调 `embedder.embedTexts`（15s 超时，异常 fail-open 跳过向量召回），筛选 `cosineDot >= MEMORY_RECONCILE_SIMILARITY (0.72)` 取 Top-2；`lore` 额外做归一化 key 重叠必召回（不依赖 embedder）。
   - **第 4 步（轻量 LLM 裁判）**：仅有撞车对时单次调用 `deps.complete(renderTemplate(deps.template, { pairs }), signal)`（超时 60s，异常/解析失败 fail-open 全部保留进 `pendingAdd`）。
   - **第 5 步（机械校对与分流）**：校验 `targetId` 在对应撞车对目标集合内；单批内同一 `targetId` 仅允许被首条非 `DISTINCT` 决策认领（后续认领回退 `pendingAdd`）；`SUPPLEMENT` 的 `mergedText` 对 `fact` 显式用 `sanitizeMemoryText(text, FACT_TEXT_CHARS, MEMORY_FACT_INJECTION_RES)`、对 `lore` 用 `sanitizeMemoryText(text, MEMORY_CAPS.loreTextChars, MEMORY_INJECTION_RES)`，不合法即回退原 `ADD`；组装所有输出 `MemoryPatch` 时剔除空 `MemoryPatchPerson`。
6. `src/memory/index.ts` 导出 `reconcile.ts`。

- [ ] **Step 4: Run tests and prompt audit**

Run: `node --test test/memory-reconcile.test.ts && npm test && npm run prompts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add prompt/memory-reconcile.md src/prompt/index.ts src/memory/model.ts src/memory/extract.ts src/memory/reconcile.ts src/memory/index.ts test/memory-reconcile.test.ts
git1 commit -m "feat(memory): 增加语义撞车召回与四分类裁判去重模块"
```

---

### Task 4: 接线自动落库管线（纯新进待审 + 自动更新/淘汰 + 公共层脱敏闸 + TOCTOU 防护）

**Depends on:** `Task 3`

**Files:**
- Modify: `src/memory/patch.ts:84-150`（`supersededBy` 优先按 `raw.supersedes` 精确回填；支持 `loreUpdates` 按 `id` 精准更新）
- Modify: `src/memory/publicize.ts:75-182`（将 `loreUpdates` 映射拼入 `input.lore` 尾部送审并按偏移切回，保持 `prompt/memory-publicize.md` 协议不变）
- Modify: `src/memory/pending.ts`（补齐 `loreUpdates` 在 `isPatchEmpty`/`clonePatch`/`splitPendingPatch`/`aggregatePendingItems`/`summarizePatch`；加固 `isPatchEmpty` 忽略空 `MemoryPatchPerson`；新增 `replacePendingItem(pending, replacement)`）
- Modify: `src/fish/compactor.ts:15-109`
- Test: `test/memory-auto-apply.test.ts`

**Interfaces:**
- Consumes:
  - `reconcileExtractedPatch`, `PendingItemReplacement` (`src/memory/reconcile.ts`)
  - `publicizePatch` (`src/memory/publicize.ts`)
  - `applyPatch` (`src/memory/patch.ts`)
- Produces:
  - `replacePendingItem(pending: PendingMemoryState, replacement: PendingItemReplacement): boolean` in `src/memory/pending.ts`
  - `applyPatch` 支持 `patch.loreUpdates` 与 `raw.supersedes` 精确 `supersededBy` 回填

- [ ] **Step 1: Write failing tests in `test/memory-auto-apply.test.ts`**

覆盖端到端落库编排与 Review Focus #1/#2/#4：
1. `auto_apply_only_queues_pure_adds_and_updates_private_automatically`：
   - 构造包含 1 条纯新 `ADD`、1 条私有 `SUPERSEDE`（带 `supersedes`）、1 条私有 `EXPIRE` 的抽取结果；
   - 断言：`MemoryPrivateDoc` 旧条已标 `invalidAt`/`supersededBy`（精确指向对应新 fact id）/`expiredReason` 且新条已入库；`MemoryPendingDoc` **只包含那 1 条纯新 `ADD`**，且 `signals` 按 `pendingAdd` 重算（不虚报已自动消化的 `conflict`）。
2. `auto_apply_public_update_runs_publicize_and_fails_closed`（Review Focus #2）：
   - 脱敏成功时：公共 `MemoryDoc` 旧条失效、写入脱敏后的新 `fact` 与 `loreUpdates`（验证 `publicizePatch` 送给模型的 JSON 仍只有 `{ people, lore, cards }` 三键）；
   - 脱敏失败（`publicizePatch` 返回 `failed`）时：**fail closed**——公共 `MemoryDoc` 旧条保持有效、未脱敏新文本未写入公共库（同页的公共 `expire` 仍按白名单放行），且私有自动更新与纯新 `ADD` 入待审仍正常完成。
3. `auto_apply_replaces_same_group_pending_in_place_and_handles_toctou`（Review Focus #4）：
   - 正常替换：待审队列已有同群 `p-1#01`（含存量无 `items` 字段的旧条目测试），`expectedFingerprint` 匹配 → 原地更新 `item.patch` 与聚合 `entry.patch`，条目数不变；
   - TOCTOU 并发审批：等待裁判期间主人已批准/删除了 `p-1` → `replacePendingItem` 返回 `false`，`compactor` 自动将 `replacement.patch` 并回 `pendingAdd` 入队，新事实不丢失；
   - TOCTOU 目标已删：等待裁判期间主人删除了旧事实 `f-old1` → 事务内重验发现 `f-old1` 不存在/已失效，拒绝无条件直写正式库，将该更新退回 `pendingAdd`。
4. `auto_apply_lore_update_merges_keys_and_updates_text`：
   - `applyPatch` 收到 `loreUpdates: [{ id: "l-1", keys: ["崩铁", "星铁"], text: "新释义" }]`，断言 `l-1` 的 `keys` 合并为 `["崩铁", "星铁"]`、`text` 更新、`hits` 加 1。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-auto-apply.test.ts`
Expected: FAIL（`replacePendingItem` / `loreUpdates` 尚未实现）。

- [ ] **Step 3: Implement `patch.ts`, `publicize.ts`, `pending.ts`, and wire `src/fish/compactor.ts`**

1. `src/memory/patch.ts`：
   - `applyPatch` 写入 `incoming.facts` 时，若 `raw.supersedes` 存在则直接记录 `supersededByByOldId.set(raw.supersedes, id)`，回填 `superseded` 审计链时优先按 `supersededByByOldId.get(fact.id)` 匹配（兼容无 `supersedes` 的旧调用方回退 `newFactIds.get(fact.subject)`）。
   - 处理 `patch.loreUpdates`：命中 `item.id` 时合并 `keys`（去重截断 `MEMORY_CAPS.loreKeys`）、覆盖 `text`（截断 `MEMORY_CAPS.loreTextChars`）、`hits += 1`。
2. `src/memory/publicize.ts`：
   - `publicizePatch` 将 `inLoreUpdates = patch.loreUpdates ?? []` 映射为 `{ keys: u.keys, text: u.text }` 拼在 `input.lore` 尾部送审（发给 `prompt/memory-publicize.md` 的 JSON 仍严格为 `{ people, lore, cards }`）；校验 `outLore.length === inLore.length + inLoreUpdates.length` 且逐位 `keys` 一致、`sanitizeMemoryText` 通过后，前 `inLore.length` 项还原 `patch.lore`，后 `inLoreUpdates.length` 项还原 `patch.loreUpdates`（保留原 `id` 与 `keys`）。
3. `src/memory/pending.ts`：
   - 补齐 `loreUpdates` 在 `isPatchEmpty`、`clonePatch`、`splitPendingPatch`、`aggregatePendingItems`、`summarizePatch` 的处理；加固 `isPatchEmpty` 忽略没有任何有效字段的空 `MemoryPatchPerson`。
   - 新增 `replacePendingItem(pending, replacement)`：先物化 `entry.items = pendingItems(entry)`，定位 `item.id === replacement.itemId` 并校验 `fingerprintPatch(item.patch) === replacement.expectedFingerprint`，匹配则替换 `item.patch` 并重算 `entry.patch = aggregatePendingItems(entry.items)` 返回 `true`，否则返回 `false`。
4. `src/fish/compactor.ts`：`savePendingMemories` 升级为完整落库流程：
   - 若 `outcome.status === "empty"`：单事务仅更新 `doc.lastExtractAt` 后早退返回。
   - 事务外先 `harness.snapshot` 读取 `MemoryDoc`、（`originChatKey` 非空时读 `MemoryPrivateDoc`）、`MemoryPendingDoc`，调用 `reconcileExtractedPatch`；其中裁判 `complete` 回调显式检查 `message.stopReason === "error" || message.stopReason === "aborted"` 并抛错（交由 `reconcile` fail-open）。
   - 若 `plan.autoPublic` 含需要写入的新文本（`people`/`lore`/`cards`/`loreUpdates`），**在事务外**调用 `publicizePatch` 脱敏：成功则用脱敏后 patch；失败则记错误日志，并按白名单构造 `const safeAutoPublic: MemoryPatch = plan.autoPublic.expire?.length ? { expire: plan.autoPublic.expire } : {}`（fail closed）。
   - 在单个 `harness.commit` 事务内原子执行：
     - **TOCTOU 重验**：写入 `MemoryPrivateDoc` / `MemoryDoc` 前，校验每条 `supersede` 目标 `factId` 仍有效（`invalidAt === undefined`）且每条 `loreUpdates` 目标 `id` 仍存在；目标已失效/被删的对应新 `fact`（去 `supersedes`）或 `lore` 退回 `fallbackAdds` 并入 `pendingAdd`，避免无条件直写复活已删记忆。
     - 对 `tx.doc` draft 按 `people`/`lore`/`cards`/`feedback` 逐字段回写 `applyPatch(...)` 的返回值，并推进 `pubDoc.lastExtractAt = extractedAt`。
     - 对 `MemoryPendingDoc` 逐条执行 `replacePendingItem`（返回 `false` 时将 `replacement.patch` 并回 `pendingAdd`），再将非空 `pendingAdd` 按 `known` 重算 `signals`（仅 `people`，不含已自动消化的 `conflict`）、拆 `items` 推入队列并维护 `MEMORY_PENDING_CAP`。
   - 打一行汇总日志（仅数量统计，不打正文隐私）：`[鱼缸] 记忆落库 新增待审N 去重M 自动更新K 自动淘汰E 原地更新P`。

- [ ] **Step 4: Run tests**

Run: `node --test test/memory-auto-apply.test.ts && npm test`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/patch.ts src/memory/publicize.ts src/memory/pending.ts src/fish/compactor.ts test/memory-auto-apply.test.ts
git1 commit -m "feat(memory): 接线自动更新淘汰与纯新待审落库管线"
```

---

### Task 5: 同步 `AGENTS.md` 与源码契约注释 + 全量回归验证

**Depends on:** `Task 4`

**Files:**
- Modify: `AGENTS.md`（第 5 节长期记忆审批闸条文）
- Modify: `src/memory/model.ts:1-15`（同步顶部长期记忆写入契约注释）
- Modify: `src/store.ts:1-20,88-96`（同步长期记忆写入契约注释）

**Interfaces:**
- Consumes: Task 1–4 全部产出
- Produces: 与代码一致的仓库契约文档与注释

- [ ] **Step 1: Update `AGENTS.md` Section 5 and source contract comments**

更新 `AGENTS.md` 第 5 节「长期记忆审批闸与双轨隔离」及 `src/memory/model.ts`、`src/store.ts` 对应注释：
- 明确「纯新记忆（`ADD`）经去重与撞车裁判后入待审 `fish.memory.pending`，未批准永不生效；已批准记忆的更新（`SUPERSEDE` / `loreUpdates`）与淘汰（`EXPIRE`）经机械校验与事务内重验后自动按所在层生效（公共层文本更新须先在事务外过 AI 脱敏，失败 fail closed），同群未审待审撞车原地替换」。

- [ ] **Step 2: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: 全量单测 0 失败，`npm run prompts` 正常输出且清单包含 `memory-reconcile.md`、不含 `memory-extract-review.md`。

- [ ] **Step 3: Commit**

```bash
git1 add AGENTS.md src/memory/model.ts src/store.ts
git1 commit -m "docs(memory): 同步长期记忆自动更新与去重契约"
```

---

## Plan Review Record

- **Reviewer:** `swarm carbon`（`gemini-4-carbon-high`，独立只读审查）
- **Findings Resolved (4 Critical, 4 Suggestion, 2 Minor — 全部采纳修订):**
  - **C1（同人 `[ADD, SUPERSEDE]` 盲绑越闸）**：在 `MemoryPatchPerson.facts[i]` 增加 `supersedes?: string`，由 `extract.ts` 精确写入并由 `reconcile.ts`/`patch.ts` 精确配对回填。
  - **C2（`publicizePatch` 与 `prompt/memory-publicize.md` 协议失配）**：`loreUpdates` 映射拼入 `input.lore` 尾部送审、校验后按偏移切回；脱敏失败改用白名单 `{ expire }`。
  - **C3（`known` 暴露 `l-id`/`c-id` 诱导无效 `SUPERSEDE` 及逐行截断串挂事实）**：`lore`/`cards` 改为 `- [keys] text` 不暴露内部 ID；`people` 按人成组校验预算、`indexKnown` 遇非人物段立即 `break`。
  - **C4（事务外裁判/脱敏与 `commit` 间 TOCTOU 竞态）**：`PendingItemReplacement` 增加 `expectedFingerprint`、`replacePendingItem` 物化 `pendingItems` 失败退回 `pendingAdd`；事务内写入前重验 `supersede`/`loreUpdates` 目标有效性，失效退回 `pendingAdd`。
  - **S1–S4 & M1–M2**：同步修复 `scripts/verify-memory-expire.ts` 3 参数调用与 Task 1 假绿断言、按 `(type, subject)` 剪枝向量池与 `lore` 字面去重双条件、`MEMORY_FACT_INJECTION_RES` / 空 `MemoryPatchPerson` 剔除 / `pending.ts` 纯函数闭合、空 `originChatKey` 守卫 / `stopReason` 校验 / draft 回写 / `signals` 重算、以及 `memory-admin.ts:309` 与源码顶部契约注释。
