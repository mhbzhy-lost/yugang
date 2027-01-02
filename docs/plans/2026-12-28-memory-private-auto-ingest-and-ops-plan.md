# 记忆默认入人格私有库、纯向量动态召回、入库即算向量与运维 Skill 实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 落地完整的长期记忆新架构：① 换页异步抽取旧页，新增人格私有记忆与人物画像默认直入人格私有库、公有库严禁自动写入/晋升；② 人物画像保留有上限（≤12 人 / ≤2,500 字）的 system prompt 冻结快照（换页才加载），动态记忆（`lore` + `cards`）彻底淘汰 `keys`/人物规则硬匹配、改为进库即刻计算向量的纯向量动态召回；③ 补齐人物画像清理、私有→公有原子迁移晋升与向量预热 CLI 及专属运维 Skill。

**Architecture:**
- **提取与落库**：保持 `src/compact.ts` 换页后对旧页快照的唯一后台异步抽取入口；收紧 `prompt/memory-extract.md` / `prompt/memory-reconcile.md` 的自动入库置信度口径；在 `src/fish/compactor.ts` 将所有新增 `ADD`（及替换回退项）直接原子合入来源会话的 `MemoryPrivateDoc`（`人格名@chatKey`），公有层 `MemoryDoc` 绝不自动写入任何新增或改写文本（`plan.autoPublic` 文本更新一律转入 `MemoryPendingDoc` 待人工批准，只推进 `lastExtractAt`），且提交成功后立即在后台任务内 `await readOrWarmMemoryVectors(..., { awaitWarm: true })` 同步算好新 `lore`/`cards` 向量。
- **冷热分离与纯向量召回**：`MemorySnapshotDoc`（`section("memory")`）仅渲染 `state.people` 人物画像，落库绝不推写活跃会话，待下次换页自然加载；`src/memory/recall.ts` 移除 `selectRuleDynamicMemory` 规则硬匹配，仅用 `text-embedding-v4` 余弦相似度召回已向量化的 `lore` + `cards`（向量未就绪或 embedder 不可用时静默返回 `undefined`，彻底消除无关卡片 200+ 次高频硬拽）。
- **人工巡检、删除与晋升**：`src/memory/query.ts` 补齐 `deletePersonProfile` / `clearPersonProfileField`；`src/memory/promote.ts` + `src/memory/publicize.ts`（修复纯画像跳过 AI 脱敏缺陷）+ `src/memory/model.ts`/`patch.ts`（保留原始 `at`）支持私有→公有原子迁移（脱敏成功写入 `MemoryDoc` 并同步移除原私有条目，保证零重复渲染与幂等）；`scripts/memory.ts` 重构互斥参数矩阵并新增 `--profiles`/`--memories`/`--delete-person`/`--clear-profile`/`--promote`/`--promote-person`/`--warm-vectors`；交付 `.agents/skills/memory-ops/SKILL.md` 并清理 `ops` 文档旧 `/记忆` 残留。

**Tech Stack:** TypeScript (Node.js native TS, `node:test`, `node:sqlite`), `@earendil-works/pi-durable`, `scripts/memory.ts`, Antigravity Skills.

**Spec & Confirmed Decisions:**
1. 记忆提取在换页时发生，对换下的旧页进行提取；
2. 抛弃一般记忆静态注入，仅走动态召回；人物画像继续走 system prompt 冻结快照注入（维持现行 ≤12 人 / ≤2,500 字上限）；
3. 记忆提取同步更新记忆库和人物画像（如有）；人物画像变更时不主动更新活跃会话，待换页时新页自然加载；记忆走动态召回随时更新不受影响；
4. 每个人格的私有记忆与人物画像默认自动入人格私有库，人工不定时巡检删除；公有记忆仍需人工批准，严禁自动晋升或自动覆写；提供记忆库与人物画像库运维 Skill；
5. **（新增拍板）进库即刻计算向量**，宁可计算完成前无法语义召回；
6. **（新增拍板）淘汰 `keys`/人物规则硬匹配**，`lore` + `cards` 动态召回全部走纯向量语义相似度；
7. **（新增拍板）收紧默认入库提取门槛**（去掉“依据不够硬留给主人审”的宽松口吻，无硬依据直接 `SKIP`）。

**Stage ① Plan Review Record:**
- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro` max thinking, read-only, task `77e01944-59bc-45cd-8a39-c11eae6074b7`）
- **Absorbed 7 Critical Findings:**
  1. 重构 `scripts/memory.ts` 参数互斥矩阵（原矩阵拦截 `--persona` + `--chat` 与写模式组合）；
  2. 处理 `compactor.ts` 中 `pendingFallback` 归属（`privKey` 存在时并入私有库，零静默丢失）；
  3. 禁止 `plan.autoPublic` 自动改写 `MemoryDoc`（全部公有层文本变更转入 `MemoryPendingDoc` 待人工批准，严守“公有需人工批准”红线）；
  4. `--promote` / `--promote-person` 改为**原子迁移**（脱敏写入 `MemoryDoc` 同事务移除原私有条目，消除 `mergeMemoryStates` 文本改写后重复渲染并保证幂等）；
  5. 修复 `src/memory/publicize.ts:181` `hasTexts` 漏判纯画像字段（`names`/`style`/`catchphrases`），确保纯画像晋升必过 AI 脱敏；
  6. `MemoryPatch` 项增加可选 `at?: number`，晋升时保留原入库时间戳与 `YYYY-MM` 锚点；
  7. 严守 `src/memory/reconcile.ts` LOC 棘轮（现 785/786，不修改 `reconcile.ts`）、清理空 glob 测试命令，并在运维文档禁止活鱼态使用 `--force`。

## Global Constraints

- **换页唯一触发**：记忆提取仅在 `src/compact.ts` 换页时对旧页快照异步触发，严禁引入每轮或定时抽取。
- **冷热严格分离**：`MemorySnapshotDoc` 只渲染 `state.people` 人物画像且仅在建会话/换页时刷新；`recallDynamicMemoryHint` 仅用纯向量相似度召回 `state.lore` + `state.cards`（零 `keys`/人物规则硬匹配），无 embedder 或向量未就绪时静默返回 `undefined`。
- **进库即算向量**：`compactor.ts` 私有自动入库 commit 完成后与 `scripts/memory.ts` 显式 `--promote` 写入完成后，立即 `await readOrWarmMemoryVectors(..., { awaitWarm: true })`（单条失败 fail-open 不回滚 DB）。
- **公私四层隔离红线**：新提取 `ADD` 只能写入 `MemoryPrivateDoc`（`人格名@chatKey`）；`MemoryDoc`（公共层）严禁任何自动 `ADD` 或自动文本改写（`plan.autoPublic` 文本更新一律转待审）；`privKey === undefined` 时 fail-closed 退回 `MemoryPendingDoc` 绝不写公共层；私聊与 `worker:*` 继续不参与长期记忆。
- **单写进程护栏**：`scripts/memory.ts` 只读与 `--warm-vectors`（只写独立 `memory-vectors.json`）走 `node:sqlite` 只读连接；所有 `fish.db` 写操作走 `assertNoLiveFishForMemoryWrite`，运维 Skill 严格执行「停鱼 → 备份 → 写库 → 启鱼」。
- **仓库门禁**：不修改 `src/memory/reconcile.ts`（LOC 785/786）；不修改保护区文件（`AGENTS.md` / `test/tools.test.ts` 等）；不触碰既有 `scripts/comfy-tuner/*` 与其他 `docs/plans/*`；修改 `prompt/` 后必跑 `npm run prompts`。

## Review Focus

1. **公有层零自动污染（`privKey === undefined` / `autoPublic` / `pendingFallback`）**：任何提取路径（包括无 `originChatKey`、公共层更新、待审替换失败回退）绝不得绕过人工审批自动向 `MemoryDoc` 写入文本 → **Task 1** 单测钉死。
2. **活跃会话快照零抖动 + 进库即刻向量化 + 纯向量召回**：换页抽取自动落入 `MemoryPrivateDoc` 并立即算好向量后，活跃会话 `MemorySnapshotDoc` 字节不变、纯向量召回立刻命中新 `lore`/`card`（且规则词面不再硬拽无关卡片）、下次换页才加载新人物画像 → **Task 1 & Task 2** 集成测试钉死。
3. **纯画像晋升必过 AI 脱敏 + 原子迁移零重复 + 保留原始 `at`**：仅含 `names`/`style`/`catchphrases`（无 `facts`）的画像晋升必须触发 `publicizePatch` LLM 脱敏且失败 fail-closed；脱敏成功后同事务写入 `MemoryDoc` 并移除原私有条目，`mergeMemoryStates` 不重复渲染且保留原 `at` → **Task 3** 单测钉死。
4. **CLI 互斥与作用域防误删**：`--delete-person` / `--clear-profile` / `--promote-person` 必须显式指定 `--persona` 与作用域（`--chat` 或 `--public` 二选一），非法组合或缺失参数严格退出码 1 fail-closed → **Task 4** 单测钉死。
5. **文档一致性与存量待审清理**：线上遗留 `MemoryPendingDoc` 仍可用 `--pending` / `--approve` / `--reject` 清理；`.agents/skills/memory-ops/SKILL.md` 与 `ops` 文档零过时 `/记忆` 误导指引 → **Task 4 & Task 5** 核验钉死。

---

## File Structure

- **Modify `prompt/memory-extract.md` & `prompt/memory-reconcile.md`**: 收紧默认入库门槛（删除“依据不够硬留给主人审”口吻，强调无明确依据直接 `SKIP`，`medium` 仍需具体行为/事实依据）。
- **Modify `src/fish/compactor.ts`**: 新增 `ADD` + `fallbackAdds` + `pendingFallback` 在 `privKey !== undefined` 时直接原子写入 `MemoryPrivateDoc`；禁止 `plan.autoPublic` 自动改写 `MemoryDoc`（公有文本更新转入 `MemoryPendingDoc` 待人工批准，仅推进 `lastExtractAt`）；私有落库 commit 成功后立即 `await readOrWarmMemoryVectors(..., { awaitWarm: true })`（fail-open）。
- **Modify `src/memory/recall.ts` & `src/memory/vectors.ts`**: `recallDynamicMemoryHint` 彻底移除 `selectRuleDynamicMemory` 规则硬匹配，改为纯向量语义召回（`lore` + `cards`，无 embedder 或向量未命中返回 `undefined`）；保留 `readOrWarmMemoryVectors` 供入库预热与只读补算复用。
- **Modify `src/memory/model.ts` & `src/memory/patch.ts`**: `MemoryPatchFact` / `MemoryPatchLore` / `MemoryPatchCard` 增加可选 `at?: number`，`applyPatch` 优先保留显式 `at`、缺省回落 `extractedAt`。
- **Modify `src/memory/publicize.ts`**: 修复 `hasTexts` 判定，将 `person.names?.length` / `person.style` / `person.catchphrases?.length` 纳入需 AI 脱敏范围，确保纯画像晋升绝不绕过脱敏。
- **Modify `src/memory/query.ts`**, **Create `src/memory/promote.ts`**, **Modify `src/memory/index.ts`**: 新增 `deletePersonProfile`、`clearPersonProfileField` 与 `extractPrivatePromotionPatch`。
- **Modify `scripts/memory.ts` & `.agents/skills/ops/scripts/fish.sh`**: 重构 `parseMemoryCliArgs` 参数矩阵，新增 `--profiles`、`--memories`、`--delete-person`、`--clear-profile`、`--promote`、`--promote-person`（原子迁移 + 立即预热向量）、`--warm-vectors`（只读 DB 预热向量缓存）；更新 `fish.sh memory` 只读入口。
- **Create `.agents/skills/memory-ops/SKILL.md`** & **Modify `.agents/skills/ops/SKILL.md` / `.agents/skills/ops/references/memory.md`**: 交付专属记忆与人物画像运维 Skill，清理旧 `/记忆` 过时指引。
- **Modify/Create Tests**: `test/memory-auto-apply.test.ts`、`test/memory-snapshot.test.ts`、`test/memory-recall.test.ts`、`test/memory-vectors.test.ts`、`test/memory-publicize.test.ts`、`test/memory-ops-promote.test.ts`。

---

### Task 1: 换页抽取默认直入人格私有库、公有层零自动写入与入库即算向量

**Depends on:** `none`

**Files:**
- Modify: `prompt/memory-extract.md`
- Modify: `prompt/memory-reconcile.md`
- Modify: `src/fish/compactor.ts:240-356`
- Modify: `src/fish/types.ts`（检查 `memoryVectorsPath` 是否已传进 `compactor`，若缺则透传）
- Test: `test/memory-auto-apply.test.ts`
- Test: `test/memory-snapshot.test.ts`

**Interfaces:**
- Consumes: `reconcileExtractedPatch`, `applyPatch`, `filterValidAutoPatch`, `mergePendingPatches`, `writeMemoryDraft`, `readOrWarmMemoryVectors`, `MEMORY_VECTORS_PATH`
- Produces: `savePendingMemories(memoryKey, outcome, conversationId)` 新落库契约：
  - `privKey !== undefined`：将 `plan.autoPrivate` 更新/淘汰 + `mergePendingPatches([plan.pendingAdd, ...fallbackAdds, ...pendingFallback])` 原子写入 `MemoryPrivateDoc(privKey)`，不写 `MemoryPendingDoc`；
  - `plan.autoPublic`：纯 `expire` 可自动失效已核验引用，或全部含新文本的公共更新（`people`/`lore`/`loreUpdates`/`cards`）**绝不自动写入 `MemoryDoc`**，统一转入 `MemoryPendingDoc` 待人工批准；`MemoryDoc` 仅更新 `lastExtractAt`；
  - `privKey === undefined`：fail-closed 退回 `MemoryPendingDoc`，绝不写入 `MemoryDoc`；
  - 私有库 commit 成功后，若 `options.memoryEmbedder` 在场且私有库含 `lore` 或 `cards`，立即 `await readOrWarmMemoryVectors({ cachePath, state: savedPriv, embedder, awaitWarm: true })`（失败只打日志、不抛错不影响落库）；
  - 绝不调用 `refreshMemorySnapshot`（活跃会话快照保持冻结）。

- [ ] **Step 1: 更新与新增失败单测（RED）**

在 `test/memory-auto-apply.test.ts` 与 `test/memory-snapshot.test.ts`：
1. 调整旧断言“纯新 ADD 进 `MemoryPendingDoc`”，改为验证：有 `originChatKey` 时新抽取的 `people`（含 `names`/`style`/`catchphrases`/`facts`）与 `lore`/`cards` **直接进入 `MemoryPrivateDoc`**，`MemoryPendingDoc` 为空，`MemoryDoc` 零新增；
2. 新增断言验证 **Review Focus #1**：
   - `privKey === undefined`（无 `chatKey` 映射）时，新 `ADD` 不写入 `MemoryDoc`，fail-closed 进 `MemoryPendingDoc`；
   - `plan.autoPublic` 含文本更新时**不自动改写 `MemoryDoc`**，转入 `MemoryPendingDoc` 待人工批准；
   - 替换遗留待审失败产生的 `pendingFallback` 在有 `privKey` 时并入 `MemoryPrivateDoc`（零静默丢失）；
3. 新增断言验证 **入库即算向量**：注入 mock `memoryEmbedder` + 临时 `memoryVectorsPath`，换页抽取自动入库 `lore`/`card` 后，`drainCompactionExtracts()` 返回时向量缓存文件已包含新条目的内容哈希向量；
4. 在 `test/memory-snapshot.test.ts` 新增端到端用例验证 **Review Focus #2**：
   - 换页后台抽取自动写入新人物画像 + 新 `lore`/`card` 到 `MemoryPrivateDoc` 后；
   - 当前活跃会话 `MemorySnapshotDoc.text` 保持冻结不变；
   - 触发下一次换页（`refreshMemorySnapshot`）后，新页 `MemorySnapshotDoc.text` 才包含新人物画像（且绝不含 `lore`/`cards`）。

- [ ] **Step 2: 运行单测确认按预期失败**

Run: `node --test test/memory-auto-apply.test.ts test/memory-snapshot.test.ts`
Expected: FAIL

- [ ] **Step 3: 实施 `prompt/memory-{extract,reconcile}.md` 收紧与 `src/fish/compactor.ts` 改造**

1. 在 `prompt/memory-extract.md` 收紧 `confidence` 说明：去掉“依据不够硬但值得主人过目”，明确默认直入人格私有库，没有明确对话依据的猜测一律计入 `skipped`；同步更新 `prompt/memory-reconcile.md` 去掉“宁可留给主人审”。
2. 在 `src/fish/compactor.ts`：
   - 不改动 `src/memory/reconcile.ts`（守住 785/786 LOC 棘轮）；
   - 将 `plan.autoPublic` 中含文本变更的部分（`people`/`lore`/`loreUpdates`/`cards`）转入 `publicPending` 写入 `MemoryPendingDoc`，不再自动写 `MemoryDoc`（若仅有 `expire` 且通过 `filterValidAutoPatch` 验证，可按现行逐字 quote 规则失效，或一并转待审；以零自动改写公有层文本为底线）；
   - 当 `privKey !== undefined` 时，将 `plan.pendingAdd` + `fallbackAdds` + `pendingFallback` 合并后直接 `applyPatch` 写入 `MemoryPrivateDoc(privKey)`，并记录 `savedPriv` 快照供提交后立即预热向量；
   - 事务成功后，若 `options.memoryEmbedder` 在场且 `savedPriv` 有 `lore` 或 `cards`，`try { await readOrWarmMemoryVectors({ cachePath: options.memoryVectorsPath ?? MEMORY_VECTORS_PATH, state: savedPriv, embedder: options.memoryEmbedder, awaitWarm: true }); } catch { /* fail-open */ }`；
   - 更新日志格式反映私有自动入库数与公有待审数。

- [ ] **Step 4: 运行校验与单测验证通过（GREEN）**

Run: `npm run typecheck && npm run prompts && node --test test/memory-auto-apply.test.ts test/memory-snapshot.test.ts test/compact.test.ts test/prompts.test.ts`
Expected: PASS（0 fail）

- [ ] **Step 5: 提交 Task 1**

```bash
git1 add prompt/memory-extract.md prompt/memory-reconcile.md src/fish/compactor.ts src/fish/types.ts test/memory-auto-apply.test.ts test/memory-snapshot.test.ts
git1 commit -m "feat(memory): 换页抽取默认直入私有库、禁公有自动写入并入库即算向量"
```

---

### Task 2: 淘汰 `keys`/人物规则硬匹配，动态召回改为纯向量模式

**Depends on:** `Task 1`

**Files:**
- Modify: `src/memory/recall.ts`
- Modify: `src/memory/report.ts`（同步只读观测报表的纯向量口径，避免引用已淘汰规则口径出错）
- Test: `test/memory-recall.test.ts`
- Test: `test/memory-vectors.test.ts`
- Test: `test/memory-snapshot.test.ts`

**Interfaces:**
- Consumes: `readOrWarmMemoryVectors`, `embedRecallQuery`, `cosineDot`, `renderDynamicSelectionWithKeys`, `MemoryRecallCooldown`
- Produces: `recallDynamicMemoryHint(state, scope, messages, options)` 纯向量语义召回契约：
  - 不再调用 `selectRuleDynamicMemory` 做 `keys`/人物规则硬匹配；
  - 仅在 `options?.embedder` 与 `options?.cachePath` 均在场、`[...queryText].length >= 2`、且 `state.lore.length + state.cards.length > 0` 时，读取已缓存向量（`readOrWarmMemoryVectors`）与当前 query 向量（`embedRecallQuery`）计算余弦相似度；
  - `lore` 按 `score >= MEMORY_LORE_SEMANTIC_THRESHOLD (0.56)` 取 Top 5，`cards` 按 `sim >= MEMORY_CARD_SEMANTIC_THRESHOLD (0.54)`（综合 `0.7 * sim + 0.3 * impNorm`）取 Top 2，继续遵守每页 `cooldown` 与 `ambient` 350 字预算；
  - 无 `embedder`、向量尚未算好、query 过短、超时或熔断时静默返回 `undefined`（宁缺毋滥，绝不退回噪声规则硬拽）。

- [ ] **Step 1: 更新与新增失败单测（RED）**

在 `test/memory-recall.test.ts` 与 `test/memory-snapshot.test.ts`：
1. 验证**淘汰规则硬匹配**：即使消息里精确出现 `card.keys` 或 `card.subjects` 发言，若未传 `embedder` 或向量缓存尚未就绪，或向量余弦相似度低于阈值，`recallDynamicMemoryHint` 必须返回 `undefined`（彻底杜绝无关卡片硬拽）；
2. 验证**纯向量召回命中**：传入已预热向量与匹配 query 向量时，按阈值与上限（`lore ≤ 5`、`cards ≤ 2`）准确渲染 `[记忆参考]`，并受 `cooldown`（跨轮去重）与 `ambient` 350 字预算约束；
3. 验证**与 Task 1 串联**：换页抽取自动入库 `lore`/`card` 并立即算完向量后，当前活跃会话立刻 `recallMemoryHint` 即可凭语义相似度命中新条目（无需词面 key 命中）。

- [ ] **Step 2: 运行单测确认按预期失败**

Run: `node --test test/memory-recall.test.ts test/memory-snapshot.test.ts`
Expected: FAIL（旧实现仍走规则匹配命中）

- [ ] **Step 3: 改造 `src/memory/recall.ts` 为纯向量召回并检查 `src/memory/report.ts`**

1. 在 `src/memory/recall.ts` 移除 `selectRuleDynamicMemory` 调用，直接走向量缓存 + `embedRecallQuery` 打分（注意：仅在 `needSemantic` 满足且 `queryVec` 非空时产出候选；未就绪或无命中返回 `undefined`；保留 `cooldown` 推进与 `markEmitted`）；
2. 检查 `src/memory/report.ts` 与 `test/memory-report.test.ts`（若有）是否依赖旧规则回放，保持只读报表与单测绿色。

- [ ] **Step 4: 运行单测与类型检查验证通过（GREEN）**

Run: `npm run typecheck && node --test test/memory-recall.test.ts test/memory-vectors.test.ts test/memory-snapshot.test.ts test/memory-report.test.ts`
Expected: PASS（0 fail）

- [ ] **Step 5: 提交 Task 2**

```bash
git1 add src/memory/recall.ts src/memory/report.ts test/memory-recall.test.ts test/memory-vectors.test.ts test/memory-snapshot.test.ts
git1 commit -m "refactor(memory): 淘汰规则硬匹配并将动态召回切换为纯向量模式"
```

---

### Task 3: 人物画像清理、纯画像 AI 脱敏修复与私有→公有原子晋升内核

**Depends on:** `none`（建议在 Task 2 之后串行执行）

**Files:**
- Modify: `src/memory/model.ts:80-115`
- Modify: `src/memory/patch.ts`
- Modify: `src/memory/publicize.ts:170-220`
- Modify: `src/memory/query.ts:35-60`
- Create: `src/memory/promote.ts`
- Modify: `src/memory/index.ts`
- Create: `test/memory-ops-promote.test.ts`
- Test: `test/memory-publicize.test.ts`

**Interfaces:**
- Consumes: `MemoryState`, `MemoryPatch`, `MemoryPerson`, `publicizePatch`, `applyPatch`, `deleteMemoryEntryById`
- Produces:
  - `MemoryPatchFact` / `MemoryPatchLore` / `MemoryPatchCard` 可选 `at?: number`（`applyPatch` 优先沿用 `item.at ?? extractedAt`，晋升时保留原时间戳与月份锚点）；
  - `publicizePatch` 修复：`hasTexts` 同时检查 `person.names?.length || person.style || person.catchphrases?.length`，纯画像晋升必走 AI 脱敏（fail-closed）；
  - `deletePersonProfile(state: MemoryState, subject: string): boolean`（`src/memory/query.ts`）；
  - `clearPersonProfileField(state: MemoryState, subject: string, field: "style" | "catchphrases" | "names", value?: string): boolean`（`src/memory/query.ts`）；
  - `export type PromoteSelector = { kind: "entry"; id: string } | { kind: "person"; subject: string }`（`src/memory/promote.ts`）；
  - `extractPrivatePromotionPatch(privState: MemoryState, selector: PromoteSelector): { patch: MemoryPatch; label: string } | undefined`（`src/memory/promote.ts`）；
  - `removePromotedSource(privState: MemoryState, selector: PromoteSelector): boolean`（`src/memory/promote.ts`，同事务移除已晋升的私有源条目/画像，防 `mergeMemoryStates` 重复渲染并保幂等）。

- [ ] **Step 1: 编写失败单测 `test/memory-ops-promote.test.ts` 与 `test/memory-publicize.test.ts`（RED）**

覆盖以下关键场景（含 **Review Focus #3**）：
1. `deletePersonProfile` 删除整人画像返回 `true`，不影响他人与 `lore`/`cards`；不存在返回 `false`；
2. `clearPersonProfileField` 支持清空 `style`、按值删除或全清 `catchphrases`/`names`，未命中返回 `false`；
3. `publicizePatch` 对**仅含 `names`/`style`/`catchphrases`（`facts` 为空）的纯画像 patch** 必须调用 `deps.complete` 执行 AI 脱敏，不再走 `cleanProfileOnly` 旁路，脱敏失败时返回 `status: "failed"`（Review Focus #3）；
4. `extractPrivatePromotionPatch`：
   - 提取单条有效 `f-*` / `l-*` / `c-*`（保留原始 `at`；已失效 `invalidAt !== undefined` 的 `f-*` 返回 `undefined`）；
   - 提取单个 `subject` 完整人物画像（`names`/`style`/`catchphrases` + 有效 `facts`，保留原 `at`）；
5. 完整原子迁移测试：私有条目经 `extractPrivatePromotionPatch` → `publicizePatch`（mock 改写文本）→ `applyPatch(pub)` + `removePromotedSource(priv)` 后：
   - `pub` 中条目保留原 `at` 与脱敏文本；
   - `priv` 中源条目已移除；
   - `mergeMemoryStates(pub, priv)` 仅渲染 1 条（零重复渲染），再次晋升同一 selector 返回 `undefined`（幂等）。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/memory-ops-promote.test.ts test/memory-publicize.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现内核改动**

1. `src/memory/model.ts` & `src/memory/patch.ts`：为 `MemoryPatchFact`/`MemoryPatchLore`/`MemoryPatchCard` 增加可选 `at?: number`，`applyPatch` 使用 `item.at ?? now`；
2. `src/memory/publicize.ts`：将 `hasTexts` 扩展为检查 `facts.length > 0 || (person.names?.length ?? 0) > 0 || Boolean(person.style) || (person.catchphrases?.length ?? 0) > 0 || input.lore.length > 0 || input.cards.length > 0`，确保纯画像也过 LLM 脱敏与结构校验；
3. `src/memory/query.ts`：实现 `deletePersonProfile` 与 `clearPersonProfileField`；
4. `src/memory/promote.ts` & `src/memory/index.ts`：实现并导出 `extractPrivatePromotionPatch` 与 `removePromotedSource`。

- [ ] **Step 4: 运行单测与类型检查验证通过（GREEN）**

Run: `npm run typecheck && node --test test/memory-ops-promote.test.ts test/memory-publicize.test.ts test/memory-merge.test.ts test/no-embedded-prompts.test.ts`
Expected: PASS（0 fail）

- [ ] **Step 5: 提交 Task 3**

```bash
git1 add src/memory/model.ts src/memory/patch.ts src/memory/publicize.ts src/memory/query.ts src/memory/promote.ts src/memory/index.ts test/memory-ops-promote.test.ts test/memory-publicize.test.ts
git1 commit -m "feat(memory): 补齐人物画像清理、纯画像脱敏修复与原子晋升内核"
```

---

### Task 4: 重构运维 CLI `scripts/memory.ts` 与 `fish.sh memory` 快捷入口

**Depends on:** `Task 3`

**Files:**
- Modify: `scripts/memory.ts`
- Modify: `.agents/skills/ops/scripts/fish.sh`
- Modify: `test/memory-ops-promote.test.ts`

**Interfaces:**
- Consumes: `deletePersonProfile`, `clearPersonProfileField`, `extractPrivatePromotionPatch`, `removePromotedSource`, `publicizePatch`, `applyPatch`, `readOrWarmMemoryVectors`, `assertNoLiveFishForMemoryWrite`
- Produces:
  - `parseMemoryCliArgs(argv: readonly string[])`（`scripts/memory.ts` 导出可测纯函数），重构原有写模式互斥矩阵，支持以下清晰独立模式：
    - **只读**：默认概览、`--persona <名>`、`--chat <chatKey>`、`--profiles [--persona <名>] [--chat <chatKey>] [--json]`、`--memories [--persona <名>] [--chat <chatKey>] [--json]`、`--pending [--json]`、`--report [--days N] [--json]`
    - **只读 DB 预热独立向量缓存**（不写 `fish.db`，不撞活鱼）：`--warm-vectors [--persona <名>]`
    - **写库（强制 `assertNoLiveFishForMemoryWrite` 活鱼拦截）**：
      - `--delete <id>`（`f-*`/`l-*`/`c-*`）
      - `--delete-person <subject> --persona <名> (--chat <chatKey> | --public)`
      - `--clear-profile <subject> <style|catchphrases|names> [值] --persona <名> (--chat <chatKey> | --public)`
      - `--promote <id>`（全局按唯一 id 在私有层定位 → AI 脱敏 → 原子写入 `MemoryDoc` 并移除原私有条目 → 立即预热公有 `lore`/`cards` 向量）
      - `--promote-person <subject> --persona <名> --chat <chatKey>`（从指定私有层提取画像 → AI 脱敏 → 原子写入 `MemoryDoc` 并移除原私有画像）
      - 保留 `--approve` / `--reject` 清理历史遗留待审项。
  - `.agents/skills/ops/scripts/fish.sh` 新增 `memory` 子命令：只读参数（含 `--profiles`/`--memories`/`--report`/`--pending`/`--warm-vectors`）安全转发至容器执行；检测到任意写库参数直接拦截并输出标准停鱼写库模板命令（绝不放行活鱼 `--force`）。

- [ ] **Step 1: 为参数解析与临时库端到端操作写失败单测（RED）**

在 `test/memory-ops-promote.test.ts` 补充：
1. `parseMemoryCliArgs` 全矩阵测试（**Review Focus #4**）：
   - 合法组合：`--profiles --persona gemini --chat qq:group:1`、`--delete-person qq:1 --persona gemini --chat qq:group:1`、`--delete-person qq:1 --persona gemini --public`、`--clear-profile qq:1 style --persona gemini --chat qq:group:1`、`--promote f-1`、`--promote-person qq:1 --persona gemini --chat qq:group:1`、`--warm-vectors`；
   - 非法组合严格报错：`--delete-person` 缺 `--persona`、缺 `--chat`/`--public`、同时传 `--chat` 和 `--public`；`--clear-profile` 传非法字段名；`--promote-person` 缺 `--chat`；写模式与 `--profiles`/`--memories`/`--report` 混用；
2. 针对临时 `fish.db` 的端到端测试：验证 `--profiles` / `--memories` 只读输出、`--delete-person` 与 `--clear-profile` 精准修改目标 doc 且零误伤其他 doc、以及存量 `--pending`/`--reject` 仍正常（**Review Focus #5**）。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/memory-ops-promote.test.ts`
Expected: FAIL

- [ ] **Step 3: 实施 `scripts/memory.ts` 重构与 `.agents/skills/ops/scripts/fish.sh` `memory` 子命令**

1. 抽出纯函数 `parseMemoryCliArgs` 替换旧的分散 `if (writeMode && ...)` 互斥判断，确保所有新旧命令组合清晰且 fail-closed；
2. 实现 `runProfilesView`、`runMemoriesView`、`runWarmVectors`、`runDeletePerson`、`runClearProfile`、`runPromote`、`runPromotePerson`；所有写日志只输出 id/subject 与 doc key，严禁输出记忆正文；
3. 更新 `.agents/skills/ops/scripts/fish.sh` 新增 `memory)` 分支（注意远端参数安全引用，拦截所有写库标志并提示停鱼命令）。

- [ ] **Step 4: 运行单测与类型检查验证通过（GREEN）**

Run: `npm run typecheck && node --test test/memory-ops-promote.test.ts test/referee-slots.test.ts`
Expected: PASS（0 fail）

- [ ] **Step 5: 提交 Task 4**

```bash
git1 add scripts/memory.ts .agents/skills/ops/scripts/fish.sh test/memory-ops-promote.test.ts
git1 commit -m "feat(ops): 重构记忆CLI支持画像与记忆巡检删除、原子晋升及向量预热"
```

---

### Task 5: 交付专属运维 Skill `yugang-memory-ops` 并同步运维文档与全量门禁

**Depends on:** `Task 4`

**Files:**
- Create: `.agents/skills/memory-ops/SKILL.md`
- Modify: `.agents/skills/ops/SKILL.md`
- Modify: `.agents/skills/ops/references/memory.md`

**Interfaces:**
- Consumes: Task 4 全部 `scripts/memory.ts` 命令与 `fish.sh memory` 入口
- Produces: 独立触发的 `yugang-memory-ops` Skill，及无过时 `/记忆` 残留的 `ops` 文档。

- [ ] **Step 1: 创建 `.agents/skills/memory-ops/SKILL.md`**

包含：
- Frontmatter：`name: yugang-memory-ops`，清晰触发词（检查记忆库、查记忆、查人物画像、删记忆、删画像、清理错误记忆、晋升公有记忆、向量预热、memory-ops）；
- 新架构四条铁律速记（换页旧页提取、人物画像静态快照换页加载、记忆纯向量动态召回且入库即算向量、默认入人格私有库 + 公有记忆须人工 `--promote` 脱敏晋升）；
- **操作手册 1（在线只读巡检，免停鱼）**：提供 `fish.sh memory` 与 `home_exec(target="mac")` 双路径命令（`--profiles`、`--memories`、`--report`、`--pending`、`--warm-vectors`）；
- **操作手册 2（安全删除错误记忆或人物画像）**：严格标准停机四步（`docker compose stop fish` → `cp var/fish.db var/fish.db.bak-...` → `docker compose run --rm --no-deps -T fish node scripts/memory.ts --delete / --delete-person / --clear-profile ... </dev/null` → `docker compose up -d fish`，严禁在活鱼态加 `--force` 绕过；说明删除一般记忆即时生效，删除画像待换页生效或按需跑 `scripts/compact-all.ts`）；
- **操作手册 3（显式人工晋升公有记忆/画像）**：停鱼 → `docker compose run --rm --no-deps -T fish node --env-file-if-exists=.env scripts/memory.ts --promote <id>` 或 `--promote-person <subject> --persona <名> --chat <chatKey>` → 启鱼（说明 AI 脱敏 fail-closed + 原子迁移移除私有源）。

- [ ] **Step 2: 同步更新 `.agents/skills/ops/SKILL.md` 与 `.agents/skills/ops/references/memory.md`**

- 移除已退役私聊 `/记忆` 指令和旧“ADD → 待审队列”过时描述，改为引流到 `yugang-memory-ops` 与新默认入私有库架构；
- 在 `.agents/skills/ops/SKILL.md` Quick Reference 与故障分流表补充 `fish.sh memory` 与 `yugang-memory-ops`。

- [ ] **Step 3: 核验文档零过时残留并跑全量上线门禁**

Run:
1. `grep -n "/记忆" .agents/skills/ops/SKILL.md .agents/skills/ops/references/memory.md .agents/skills/memory-ops/SKILL.md || true`（确认无过时「去私聊发 `/记忆`」指引）
2. `npm run typecheck`
3. `npm run prompts`
4. `npm test`

Expected: 0 过时 `/记忆` 操作指引；`typecheck`、`prompts`、全量 `npm test` 全部 0 fail。

- [ ] **Step 4: 提交 Task 5**

```bash
git1 add .agents/skills/memory-ops/SKILL.md .agents/skills/ops/SKILL.md .agents/skills/ops/references/memory.md
git1 commit -m "docs(ops): 新增记忆与人物画像运维Skill并同步默认入私有库文档"
```

---

## 说明：保护区文件 `AGENTS.md`
`AGENTS.md` §5 有一句「群聊记忆入库走审批闸」；因 `AGENTS.md` 属保护区文件（预置 hook 拦截），不在本计划自动修改范围内，待本分支验收合并时经主人明确确认后再同步更新（保持总字节 ≤ 12 KB）。
