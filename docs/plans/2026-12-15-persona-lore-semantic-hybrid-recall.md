# 人格 Lorebook 语义向量混合召回 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为人格按需背景（`prompt/personas/<名>/lore.md` → `[人设参考]`）接入与长期记忆同源的「规则 `keys:` 优先 + 语义向量兜底」混合召回，复用现有 `models.embedding`（`memoryEmbedder`）与向量缓存/熔断基础设施，并在群聊 burst 同轮与长期记忆共享查询向量（零额外 embedding 调用与零额外延迟）。

**Architecture:** 在 `src/memory/vectors.ts` 抽离通用文本向量缓存原语 `readOrWarmTextVectors` 与 `textContentKey`，并为 `embedRecallQuery` 增加 5 秒短 TTL + 按 `(timeoutMs, query)` 的无外部 signal 在途去重（群聊 burst 同轮 `Promise.all([recallMemoryHint, recallPersonaLoreHint])` 复用同一次查询嵌入）。人格 Lorebook 向量独立落盘至 `PERSONA_LORE_VECTORS_PATH`（`var/persona-lore-vectors.json`，仅在显式配置 `personaLoreVectorsPath` 时启用语义层，由 `src/app/boot.ts` 注入，避免离线脚本 `scripts/compact-all.ts` 与测试误写生产 `var/`），采用与长期记忆一致的懒预热模式（冷缓存首轮不阻塞、后台预热完成后后续轮次命中磁盘缓存）。单发言人路径（群聊 `burst` 与私聊）启用规则优先 + 严阈值（`0.60`）语义补位；多发言人环境拍（`shard`）仅走逐消息独立窗口的 `keys:` 规则匹配，杜绝跨群友聚合语义串味。

**Tech Stack:** TypeScript (Node ESM `.ts`), `node:test` + `node:assert/strict`, `EmbeddingClient` (`src/slang/embed.ts`), `src/memory/vectors.ts`, `src/memory/scope.ts`.

**Spec:** 本计划首段与 Global Constraints / Review Focus 兼作 Spec。

## Global Constraints

- 所有路径唯一派生自 `src/paths.ts`：`PERSONA_LORE_VECTORS_PATH = join(DATA_HOME, "persona-lore-vectors.json")`，严禁在 `src/` 各自拼相对路径。
- 物理与权限隔离：人格 Lorebook 向量缓存独立于 `memory-vectors.json` 与 `var/fish.db`，且**仅在显式传入 `FishOptions.personaLoreVectorsPath` 时启用语义层**（生产由 `src/app/boot.ts` 传入 `PERSONA_LORE_VECTORS_PATH`；`scripts/compact-all.ts` 与未传该项的测试自动退回纯规则模式，绝不污染真实 `var/`）。私聊长期记忆四层 fail-closed 不变量不得削弱（私聊可走人格语义兜底，但绝不读写 `MemoryDoc` / `MemoryPrivateDoc` / `MemorySnapshotDoc`；注：私聊文本含展开卡片会发往已配置的 `models.embedding` 服务商计算临时查询向量，仅驻 5 秒易失内存缓存、零落盘）。
- 严格 fail-open 与低延迟：无 `memoryEmbedder`、未传 `personaLoreVectorsPath`、`semanticText` 为空/不足 2 码点、1500ms 超时、网络/HTTP 错误或熔断打开时，自动回退纯 `keys:` 规则结果，绝不阻塞或抛错打断聊天；仅调用方外部 `signal?.aborted` 上抛 `AbortError`。
- 禁止把动态人格背景写入 system prompt 任意 section；`src/` 禁止 ≥ 12 汉字的硬编码 prompt 字面量；`src/harness.ts` 仅保留 `.install(...)`。
- Git 提交遵循 `type(scope): 中文祈使句`，不含 AI 署名；改代码必须跑 `npm test`，改文档/prompt 跑 `npm run prompts`。

## Review Focus

1. **同轮并发去重的超时/取消隔离与错误不缓存**：`embedRecallQuery` 入口先检查 `options?.signal?.aborted`（即便 TTL 缓存已命中也立即抛 `AbortError`）；在途合并键包含归一化 `timeoutMs`（`${timeoutMs}\0${trimmed}`）且仅在无自定义外部 `signal` 时共享；失败/超时/维度不匹配结果绝不写入 5 秒 TTL 缓存；上限 32 条超限驱逐最旧项；`resetMemoryVectorCacheForTest()` 同步清空 TTL 与在途表。
2. **规则满额短路零开销 & 多发言人 `shard` 禁跨人语义串味**：当 `keys:` 规则匹配已命中满额（`LORE_MAX_HITS = 2`）时绝不调用 `embedRecallQuery`；群聊 `shard` 环境拍（含多位群友消息）不传多人群聊聚合的 `shardScope.semanticText`，仅走逐消息独立窗口的 `keys:` 匹配，守住防跨群友串味底线。
3. **高阈值防日常闲聊误触与排序不倒挂**：语义兜底阈值设为 `PERSONA_LORE_SEMANTIC_THRESHOLD = 0.60`（高于长期记忆的 `0.56`，作为保守初始值上线观察调优），低于阈值绝不注入；规则命中条目永远排在语义补位条目之前，且同一词条绝不重复出现。
4. **冷缓存懒预热与生命周期洁净**：不在 `openFish` / `installPersonaLore` 启动期发起后台预热（杜绝 `compact-all.ts` 副作用、`close()` 悬空预热与测试误写 `var/`）；首轮冷缓存时 `awaitWarm: false` 热路径立即退回规则结果并后台预热，预热落盘后下一轮自动语义命中（单测同时覆盖 `awaitWarm: false` 冷启动两轮路径与 `awaitWarm: true` 确定性路径）。
5. **向后兼容 `memory-vectors` 与私聊隔离**：`src/memory/vectors.ts` 抽离通用 `readOrWarmTextVectors` 后，既有 `readOrWarmMemoryVectors` 全部行为（含 `person:` 遗留键过滤、LRU 裁剪、`withVectorLock` 串行写盘）与既有 `test/memory-vectors.test.ts` / `test/memory-*.test.ts` 100% 保持通过；私聊长期记忆继续四层 fail-closed。

---

## File Structure

- Modify: `src/paths.ts` — 新增导出 `PERSONA_LORE_VECTORS_PATH`。
- Modify: `src/memory/vectors.ts` — 抽离通用 `textContentKey`、`readOrWarmTextVectors`；为 `embedRecallQuery` 增加 5s TTL + 按 `(timeoutMs, text)` 的无外部 signal 在途去重并在 `resetMemoryVectorCacheForTest()` 清理。
- Modify: `src/prompt/lore.ts` — 抽离共享渲染函数，新增 `PERSONA_LORE_SEMANTIC_THRESHOLD = 0.60`、`buildPersonaLoreEmbedText` 与异步混合召回 `recallPersonaLoreHint`。
- Modify: `src/fish/types.ts` — `FishOptions` 新增 `personaLoreVectorsPath?: string`；`Fish.recallPersonaLoreHint` 升级为 `Promise<string | undefined>` 并接受 `{ semanticText?: string; awaitWarm?: boolean }`。
- Modify: `src/fish/persona-lore.ts` — 接入 `memoryEmbedder` + 显式 `personaLoreVectorsPath` 的懒预热混合召回（无启动期预热）。
- Modify: `src/app/boot.ts` — `openFish` 传入 `personaLoreVectorsPath: PERSONA_LORE_VECTORS_PATH`（紧邻 `memoryVectorsPath`）。
- Modify: `src/app/rounds.ts`, `src/inbound/pipeline.ts`, `src/fish/prompt-inspect.ts` — 群聊 burst 与私聊 `Promise.all` 并发召回并透传单人 `semanticText`；群聊 shard `await` 规则召回（不传多人聚合 `semanticText`）；`prompt-inspect` `await` 调用。
- Modify: `AGENTS.md`, `prompt/README.md` — 同步 `lore.md` 混合语义召回与独立向量缓存说明。
- Tests: Modify `test/persona-lore.test.ts`, `test/fish-assembly.test.ts`, `test/prompt-inspect.test.ts`.

---

### Task 1: 通用文本向量缓存原语、独立路径常量与查询向量短 TTL 去重

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts:29-33`
- Modify: `src/memory/vectors.ts:25-60,120-145,214-265,350-427`
- Test: Modify `test/persona-lore.test.ts`

**Interfaces:**
- Produces (`src/paths.ts`):
  - `export const PERSONA_LORE_VECTORS_PATH: string`
- Produces (`src/memory/vectors.ts`):
  - `export interface TextVectorEntry { readonly id: string; readonly key: string; readonly text: string }`
  - `export function textContentKey(namespace: string, embedText: string): string`
  - `export async function readOrWarmTextVectors(options: { cachePath: string; entries: readonly TextVectorEntry[]; embedder: EmbeddingClient; signal?: AbortSignal; timeoutMs?: number; awaitWarm?: boolean }): Promise<ReadonlyMap<string, readonly number[]>>`
  - `embedRecallQuery(text, embedder, options?)`：保留既有签名与 fail-open 语义，入口先检 `options?.signal?.aborted`，增加按 `(embedder, trimmed)` 的 5s 成功结果 TTL 缓存（上限 32 条，FIFO/最旧驱逐）与无外部 `signal` 时按 `${timeoutMs}\0${trimmed}` 的并发在途合并（失败/超时/维度不匹配绝不缓存）。

- [ ] **Step 1: 在 `test/persona-lore.test.ts` 编写失败单测**

覆盖：
1. `PERSONA_LORE_VECTORS_PATH` 位于 `DATA_HOME` 下且文件名为 `persona-lore-vectors.json`；
2. `readOrWarmTextVectors`：首次 `awaitWarm: false` 冷缓存返回空 Map 并后台预热落盘，稍等后二次调用零 embedder 调用直接命中；`awaitWarm: true` 同步等待并返回向量；文本修改后 `textContentKey` 改变自动补算；
3. `embedRecallQuery` 并发去重与边界：
   - 同时发起两次相同 `(embedder, "测试问题")`（默认相同 `timeoutMs`、无外部 signal）只调用 `embedTexts` 1 次，随后 5 秒内再调命中 TTL 缓存；
   - 不同 `timeoutMs`（如 `10ms` 与 `1500ms`）并发调用不共享短超时在途 Promise，短超时失败不会拖垮长超时调用；
   - `embedTexts` 抛错或维度不匹配返回 `undefined` 时绝不缓存，下一次重试可重新请求并成功；
   - 已有暖 TTL 缓存时传入已中止的外部 `signal`，仍立即抛 `AbortError`；
   - 写入超过 32 条不同查询后最旧条目被驱逐，且 `resetMemoryVectorCacheForTest()` 清空 TTL 与在途表。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/persona-lore.test.ts`
Expected: FAIL（`PERSONA_LORE_VECTORS_PATH` / `readOrWarmTextVectors` / `textContentKey` 尚未导出）。

- [ ] **Step 3: 实现 `src/paths.ts` 与 `src/memory/vectors.ts`**

1. `src/paths.ts`：在 `MEMORY_VECTORS_PATH` 后新增 `export const PERSONA_LORE_VECTORS_PATH = join(DATA_HOME, "persona-lore-vectors.json");`。
2. `src/memory/vectors.ts`：
   - 导出 `textContentKey(namespace: string, embedText: string): string`（`${namespace}:${sha256(`${namespace}\0${embedText}`).slice(0, 24)}`），让 `memoryContentKey` 直接委派它；
   - 导出 `TextVectorEntry`（`{ readonly id: string; readonly key: string; readonly text: string }`），`PendingEntry` 兼容 `TextVectorEntry`；
   - 实现并导出 `readOrWarmTextVectors(...)`（复用 `loadVectorCache` / `getTouchedMap` / `warmMissingEntries` / `BG_WARM_TIMEOUT_MS` / `MEMORY_RECALL_EMBED_TIMEOUT_MS`）；`readOrWarmMemoryVectors` 保持对外行为与 `person:` 遗留键过滤 100% 不变；
   - 在 `embedRecallQuery` 中：
     - 首行即检查 `if (options?.signal?.aborted) throw toAbortError(options.signal.reason);`；
     - 查 `queryVecCache`（`WeakMap<EmbeddingClient, Map<string, { vec: Float32Array; expiresAt: number }>>`，TTL `5_000` ms，上限 `32` 条），未过期则直接返回 `cached.vec`；过期则删掉；
     - 若 `!options?.signal`，按 `${timeoutMs}\0${trimmed}` 查 `queryInFlight`（`WeakMap<EmbeddingClient, Map<string, Promise<Float32Array | undefined>>>`），命中则直接 `return existing`；
     - 实际执行嵌入逻辑后，仅当拿到合法维度 `vec` 时写入 `queryVecCache`（超 32 条删最旧 key），在 `finally` 中删除 `queryInFlight` 对应键；失败/超时/维度不匹配绝不写入 `queryVecCache`；
     - `resetMemoryVectorCacheForTest()` 同步重置 `queryVecCache` 与 `queryInFlight`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/persona-lore.test.ts test/memory-*.test.ts`
Expected: PASS（既有 `memory` 向量与召回单测全部绿）。

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts src/memory/vectors.ts test/persona-lore.test.ts
git1 commit -m "refactor(memory): 抽离通用文本向量缓存并增加同轮查询向量去重"
```

---

### Task 2: 人格 Lorebook 规则 + 语义向量混合召回引擎 (`src/prompt/lore.ts`)

**Depends on:** `Task 1`

**Files:**
- Modify: `src/prompt/lore.ts:1-257`
- Test: Modify `test/persona-lore.test.ts`

**Interfaces:**
- Consumes: `cosineDot`, `embedRecallQuery`, `readOrWarmTextVectors`, `textContentKey` (`src/memory/vectors.ts`), `EmbeddingClient` (`src/slang/embed.ts`).
- Produces (`src/prompt/lore.ts`):
  - `export const PERSONA_LORE_SEMANTIC_THRESHOLD = 0.60`
  - `export function buildPersonaLoreEmbedText(entry: PersonaLoreEntry): string`
  - `export interface PersonaLoreRecallOptions { maxHits?: number; maxChars?: number; semanticText?: string; embedder?: EmbeddingClient; cachePath?: string; signal?: AbortSignal; timeoutMs?: number; awaitWarm?: boolean }`
  - `export async function recallPersonaLoreHint(entries: readonly PersonaLoreEntry[], texts: readonly (string | undefined)[], messages: Readonly<Record<string, string>>, options?: PersonaLoreRecallOptions): Promise<string | undefined>`

- [ ] **Step 1: 在 `test/persona-lore.test.ts` 编写混合召回失败单测**

覆盖：
1. **词面未命中 → 语义兜底命中**：用确定性 stub `EmbeddingClient` 验证 `keys:` 未命中时命中余弦分数 `>= 0.60` 的词条，低于 `0.60`（如 `0.59`）返回 `undefined`；
2. **冷缓存热路径（`awaitWarm: false`）两轮行为**：首次冷缓存不阻塞返回 `undefined` 并触发后台预热，预热完成后第二轮在零新增条目嵌入下命中语义词条；
3. **规则优先 + 语义补位 + 去重**：规则命中 1 条、语义同时高分匹配该条和另一条时，输出顺序为「规则命中在前、语义补位在后」，不重复，总数 ≤ `LORE_MAX_HITS=2`；
4. **规则已满额短路**：规则命中 2 条时，**零调用** `embedder.embedTexts`；
5. **短文本 / 无 embedder / 无 cachePath / 故障 fail-open**：`semanticText` 少于 2 码点不调 embedder；embedder 抛错时仍正常返回规则命中结果（规则也未命中则返回 `undefined`），绝不抛错。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/persona-lore.test.ts`
Expected: FAIL（`recallPersonaLoreHint` 与 `PERSONA_LORE_SEMANTIC_THRESHOLD` 尚未导出）。

- [ ] **Step 3: 实现 `recallPersonaLoreHint` 与 `buildPersonaLoreEmbedText`**

在 `src/prompt/lore.ts`：
1. 抽出内部纯渲染函数 `formatPersonaLoreSelection(matched, messages, maxChars)`，由既有 `renderPersonaLoreHint` 与新增 `recallPersonaLoreHint` 共用；
2. 实现 `buildPersonaLoreEmbedText(entry)`：将 `entry.id`、`entry.keys.map((k) => k.replaceAll("+", " ")).join(" ")` 与 `collapseSingleLine(entry.body)` 以空格拼成紧凑嵌入文本（不含 ≥12 汉字硬编码字面量）；
3. 实现 `recallPersonaLoreHint`：
   - 先同步跑 `const picked = [...matchPersonaLore(entries, texts, { maxHits })];`；
   - 计算 `queryText = (options?.semanticText ?? "").trim()`；
   - 仅当 `picked.length < maxHits && options?.embedder && options?.cachePath && codepointLength(queryText) >= 2 && entries.length > picked.length` 时：
     - 构造 `vecEntries`（`key: textContentKey("persona-lore", buildPersonaLoreEmbedText(e))`）；
     - `Promise.all([readOrWarmTextVectors(...), embedRecallQuery(queryText, embedder, ...)])`；
     - 对未入 `picked` 的条目算 `cosineDot(queryVec, vec)`，筛 `score >= PERSONA_LORE_SEMANTIC_THRESHOLD`，按 `score` 降序、声明顺序升序补齐至 `maxHits`；
   - 返回 `formatPersonaLoreSelection(picked, messages, maxChars)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/persona-lore.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/prompt/lore.ts test/persona-lore.test.ts
git1 commit -m "feat(prompt): 为人格 Lorebook 增加规则优先加语义向量混合召回"
```

---

### Task 3: `Fish` 装配、群/私聊并发接入、`boot.ts` 路径注入与全量验证

**Depends on:** `Task 2`

**Files:**
- Modify: `src/fish/types.ts:135-145,305-322`
- Modify: `src/fish/persona-lore.ts:1-35`
- Modify: `src/app/boot.ts:180-190`
- Modify: `src/app/rounds.ts:758-790,895-922`
- Modify: `src/inbound/pipeline.ts:414-445`
- Modify: `src/fish/prompt-inspect.ts:890-912`
- Modify: `AGENTS.md`, `prompt/README.md`
- Test: Modify `test/fish-assembly.test.ts`, `test/prompt-inspect.test.ts`

**Interfaces:**
- Consumes: `recallPersonaLoreHint` (`src/prompt/lore.ts`), `PERSONA_LORE_VECTORS_PATH` (`src/paths.ts`), `buildSemanticRecallQuery` (`src/memory/scope.ts`).
- Produces:
  - `FishOptions.personaLoreVectorsPath?: string`
  - `Fish.recallPersonaLoreHint(conversationId: ConversationId, texts: readonly (string | undefined)[], options?: { semanticText?: string; awaitWarm?: boolean }): Promise<string | undefined>`

- [ ] **Step 1: 在 `test/fish-assembly.test.ts` 更新异步调用并新增语义混合召回、同轮去重与零误写测试**

在 `test/fish-assembly.test.ts`：
1. `boot(...)` 支持透传 `personaLoreVectorsPath?: string`；既有 `recallPersonaLoreHint` 断言改为 `await`；
2. 新增测试 `recallPersonaLoreHint 复用 memoryEmbedder 语义兜底：显式缓存路径隔离、同 query 与 recallMemoryHint 共享一次嵌入且故障 fail-open`：
   - 临时 `promptRoot` 中写入 `qwen/lore.md`，传入独立的临时 `memoryVectorsPath` 与 `personaLoreVectorsPath`；
   - 构造带调用计数的 stub `EmbeddingClient`：
     - 群聊与私聊对未命中 `keys:` 但语义匹配的查询（传 `{ semanticText, awaitWarm: true }`）均返回 `[人设参考]`；
     - 私聊 `await fish.recallMemoryHint(...)` 仍严格返回 `undefined`；
     - 群聊同轮 `Promise.all([fish.recallMemoryHint(conv.id, { speakers: [], text: "x", semanticText: sharedQuery }, { awaitWarm: true }), fish.recallPersonaLoreHint(conv.id, ["x"], { semanticText: sharedQuery, awaitWarm: true })])` 在向量缓存就绪后对同一 `sharedQuery` 仅触发 **1 次** `embedTexts([sharedQuery])`；
     - embedder 故障时 fail-open 退回纯 `keys:` 规则命中，不抛错；
     - 未传 `personaLoreVectorsPath` 时即使传了 `memoryEmbedder` 也不写入 `PERSONA_LORE_VECTORS_PATH`（仅走纯规则）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/fish-assembly.test.ts test/prompt-inspect.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现装配接入、群/私聊并发调用与文档同步**

1. `src/fish/types.ts`：`FishOptions` 新增 `personaLoreVectorsPath?: string`（注释说明仅显式传入时启用语义兜底，生产由 `boot.ts` 传 `PERSONA_LORE_VECTORS_PATH`）；`Fish.recallPersonaLoreHint` 签名改为 `Promise<string | undefined>` 并增加 `options?: { semanticText?: string; awaitWarm?: boolean }`。
2. `src/fish/persona-lore.ts`：
   - `recallPersonaLoreHint` 改为 `async`，仅当 `state.options.memoryEmbedder && state.options.personaLoreVectorsPath` 同时存在时透传 `embedder` / `cachePath`；否则仅走纯 `keys:` 规则（零网络、零写盘、无启动期预热副作用）。
3. `src/app/boot.ts:182-186`：在 `...(memoryEmbedder ? { memoryEmbedder } : {})` 与 `memoryVectorsPath: MEMORY_VECTORS_PATH` 旁补一行 `personaLoreVectorsPath: PERSONA_LORE_VECTORS_PATH`（从 `../paths.ts` 导入）。
4. `src/app/rounds.ts`：
   - burst（`:767-782`）：并发执行 `const [memoryHint, personaLoreHint, enrichHints] = await Promise.all([fish.recallMemoryHint(conv.id, { speakers, text: recallText, semanticText }), fish.recallPersonaLoreHint(conv.id, burstLoreWindow ? [burstLoreWindow] : [], { semanticText }), enrichRound({ kind: "burst", chatKey: anchor.chatKey, texts: burst.messages.flatMap((m) => [m.text, m.quoted?.text]) })]);`；
   - shard（`:897-915`）：并发执行 `const [memoryHint, personaLoreHint] = await Promise.all([fish.recallMemoryHint(conv.id, shardScope, { mode: "ambient" }), fish.recallPersonaLoreHint(conv.id, shardLoreWindows)]);`（`shard` 为多发言人环境拍，刻意不传多人聚合的 `shardScope.semanticText`，防止跨群友串味）。
5. `src/inbound/pipeline.ts:415-426`：
   - `const dmSemanticText = buildSemanticRecallQuery([msg.text, msg.quoted?.text], mctx.bucket.slice(-3).map((m) => memoryTextOf(m.text)));`
   - `const [memoryHint, personaLoreHint] = await Promise.all([fish.recallMemoryHint(conv.id, { speakers, text: memoryInbound.text, semanticText }), fish.recallPersonaLoreHint(conv.id, dmLoreWindow ? [dmLoreWindow] : [], { semanticText: dmSemanticText })]);`。
6. `src/fish/prompt-inspect.ts:900`：`personaLoreHint = await fish.recallPersonaLoreHint(conv.id, loreProbeTexts);`（`prompt-inspect` 无外部 embedder，保持离线零网络纯规则同源观测）。
7. 更新 `AGENTS.md` 与 `prompt/README.md` 简述 `lore.md` 支持 `keys:` 优先 + `models.embedding` 语义兜底（独立缓存 `var/persona-lore-vectors.json`，仅单人 burst / 私聊启用语义补位）。

- [ ] **Step 4: 运行全量验证**

Run:
```bash
node --test test/persona-lore.test.ts test/memory-*.test.ts test/fish-assembly.test.ts test/prompt-inspect.test.ts test/prompts.test.ts test/compact.test.ts test/prompt-guard.test.ts test/durable.test.ts test/harness-assembly.test.ts test/model-input-templates.test.ts test/scene.test.ts
npm run prompts
npm run prompt:inspect -- --persona qwen --with-persona-lore
npm test
```
Expected: 全部相关测试与 `npm run prompts` 通过，`P0=0 / P1=0`；全量 `npm test` 除 `main` 既有未触碰的 3 条 `local-draw` 用例外全绿。

- [ ] **Step 5: Commit**

```bash
git1 add src/fish/types.ts src/fish/persona-lore.ts src/app/boot.ts src/app/rounds.ts src/inbound/pipeline.ts src/fish/prompt-inspect.ts AGENTS.md prompt/README.md test/fish-assembly.test.ts test/prompt-inspect.test.ts
git1 commit -m "feat(fish): 接入人格 Lorebook 语义向量混合召回与同轮查询去重"
```

---

## Independent Plan Review Record

- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro`，独立只读计划审查，2026-12-15）
- **Verdict:** `REVISE` → 全部 4 项 Critical 与关键 Suggestion 已彻底修订并并入本计划：
  - Critical #1（启动预热误写真实 `var/` + `scripts/compact-all.ts` 副作用 + `close()` 悬空预热）：移除 `installPersonaLore` 启动期预热，改为仅在显式传 `personaLoreVectorsPath`（由 `boot.ts` 注入）时启用懒预热，彻底消除测试与离线 CLI 副作用及生命周期竞态；
  - Critical #2（冷启动竞态与单测仅测 `awaitWarm: true`）：明确对齐 `memory/recall.ts` 懒预热契约（冷缓存首轮不阻塞退回规则、后台预热落盘后下一轮生效），并在 Task 2 新增 `awaitWarm: false` 两轮冷启动回归测试；
  - Critical #3（`shard` 聚合 `semanticText` 跨群友串味）：群聊 `shard` 环境拍明确不传多人聚合的 `shardScope.semanticText`，仅在单发言人的 `burst` 与私聊路径启用语义兜底；
  - Critical #4（`embedRecallQuery` 在途合并不区分 `timeoutMs` 且未先检已中止 `signal`）：入口先检 `signal?.aborted`，在途键改为 `${timeoutMs}\0${trimmed}`，并补齐 32 条上限驱逐、维度不匹配不缓存与 `resetMemoryVectorCacheForTest()` 清理单测；
  - Suggestion（私聊外发隐私口径、`npm test` 必跑、`prompt-inspect` 离线纯规则定位、阈值 `0.60` 保守初始值上线调优）：均已在 Global Constraints、Review Focus 与 Task 3 Step 4 明确记录。
