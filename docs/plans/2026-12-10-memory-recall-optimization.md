# 长期记忆召回优化 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在保持「零主动检索工具、纯宿主被动召回 + 冷热分层」前提下，落地 6 项记忆召回优化：停用无用 `person` 向量化、规则匹配大小写/NFKC 归一化、单人多条 fact 相关性优先挑选、语义 Query 锚点聚焦防稀释、纯内存同页跨轮冷却去重，以及只读观测与离线回放报表（`npm run memory -- --report`）。

**Architecture:** 全部改动收敛在 `src/memory/`、`src/fish/memory-snapshot.ts`、`src/app/rounds.ts`、`src/inbound/pipeline.ts` 与 `scripts/memory.ts`。热层召回继续保持对 `var/fish.db` 严格只读（零写入）；页内冷却状态仅存进程内存（挂在 `installMemorySnapshot` 闭包内按 `conversationId` 隔离，随 `refreshMemorySnapshot` 换页清空）；离线报表走 `node:sqlite` 只读连接与 `localDay()` 本地切日，与 `src/slang/report.ts` 保持同一范式。

**Tech Stack:** TypeScript (ESM, Node >= 22.13 native TS strip-types), `node:test`, `node:assert/strict`, `node:sqlite` (`DatabaseSync` read-only), `tsc --noEmit`.

**Spec:** 用户确认的 6 项优化目标（不引入模型主动检索工具），延续 [docs/plans/2026-12-03-memory-tiered-cache-protection.md](2026-12-03-memory-tiered-cache-protection.md) 的冷热分层与 prefixes 保护设计。

## Global Constraints

- **零主动检索工具**：严禁在 `src/tools/` 新增或暴露任何 `memory_search` 类模型工具，保持 38 个既有工具与 `prompt/` 文案不变。
- **渲染与召回严格只读**：热路径 `recallMemoryHint` / `recallDynamicMemoryHint` 绝不向 `var/fish.db` 发起 `commit` 或修改 `MemoryDoc` / `MemoryPrivateDoc` / `MemorySnapshotDoc`；页内冷却状态只驻留内存。
- **禁止双进程写库**：`src/memory/report.ts` 与 `scripts/memory.ts --report` 必须以 `new DatabaseSync(path, { readOnly: true })` 打开数据库，不触发活鱼写锁、不创建或改写 WAL。
- **路径与时区唯一事实源**：数据文件路径统一派生自 `src/paths.ts`（`DATA_HOME`、`MEMORY_VECTORS_PATH`），自然日切分统一使用 `src/records/usage.ts` 的 `localDay()`。
- **向后兼容与 fail-open**：不破坏现有 `RoundScope` / `renderDynamicMemoryHint` / `renderMemory` 调用方；语义召回异常与超时继续严格 fail-open 退回纯规则结果。
- **验证与提交规范**：每个 Task 须通过对应单测与 `npm run typecheck`，全部完成后运行全量 `npm test`、`npm run typecheck`、`npm run prompts`；Git 优先 `git1`（不可用回退 `git`），commit message 符合 `type(scope): 中文祈使句`（无 AI 署名）。

## Review Focus

1. **尾裁丢弃条目不得被误记冷却**：当本轮命中 5 条记忆但因 600/350 字预算从尾部裁掉后 2 条时，被裁掉的条目本轮从未展示给模型，不得进入冷却表，下一轮仍应正常召回（Task 4 钉死）。
2. **同一人内容变化或命中不同 fact 时必须立刻穿透冷却**：若同一说话人在冷却窗口内因本轮新话题命中了不同的 fact（渲染行文本变化），或主人刚批准了该人物/说法/卡片的新文本，冷却键必须因内容指纹变化而立即放行，不得被旧指纹误杀（Task 4 钉死）。
3. **全水话 burst 不得发起无意义 embedding 请求，且不得阻断规则匹配**：当群消息仅含“哈哈哈”“草”“666”等水话时，`buildSemanticRecallQuery` 返回空串使语义补位静默跳过（零 embedding 调用），但若其中恰好包含某个规则 key（如 `lore.keys` 含 `"草"` 或在场人物画像），规则召回仍正常返回（Task 3 钉死）。
4. **旧磁盘 `var/memory-vectors.json` 含遗留 `person:` 键时的平滑兼容**：加载含遗留 `person:<hash>` 键的既有缓存文件时，必须自动忽略这些键且不抛错、不触发无效全量重算或空写盘（Task 1 钉死）。
5. **fact 相关性匹配防停用词误命中**：单人 8 条 fact 中，旧 fact 含高频词（如“喜欢”“经常”“平时”）但本轮正文仅出现“我也喜欢这个”时，不得误将无关旧 fact 置顶，应安全退回按时间倒序取最新 3 条（Task 2 钉死）。

---

### Task 1: 停用无用 `person` 向量化并清理死常量

**Depends on:** `none`

**Files:**
- Modify: `src/memory/vectors.ts:27-33,131-146,185-195,237-265,300-450`
- Modify: `src/memory/recall.ts:16`
- Test: `test/memory-vectors.test.ts`

**Interfaces:**
- Consumes: `MemoryState` (`src/memory/model.ts`)
- Produces:
  - `export type MemoryVectorKind = "lore" | "card"` (`src/memory/vectors.ts`)
  - `export interface MemoryVectorSnapshot { readonly lore: ReadonlyMap<string, readonly number[]>; readonly cards: ReadonlyMap<string, readonly number[]>; }` (`src/memory/vectors.ts`)

- [ ] **Step 1: Write failing tests in `test/memory-vectors.test.ts`**

更新并补充 `test/memory-vectors.test.ts`：
1. 重构第 1 个测试为 `lore`/`card` 内容寻址缓存测试：同 `lore.id`（如公共层与私有层或不同群态）不同文本内容交替调用互不覆盖、不 thrash，纯命中零写盘；并验证当 `state.people` 有数据时 `embedTexts` 调用入参**不包含**任何人物事实文本（`calls.flat().every((t) => !t.includes("群A的钻井事实"))`），磁盘持久化 `items` 中**无任何 `person:` 键**。
2. 新增测试 `加载含遗留 person: 键的旧缓存文件时静默忽略且不触发空写盘`：预先写入含 `"person:deadbeef": [1, 0, 0]` 与有效 `lore:<hash>` 键的 `memory-vectors.json`，调用 `readOrWarmMemoryVectors` 命中 `lore` 且 `embedder` 零调用、文件 mtime 不变；后续新增一条 `card` 触发正常原子写盘后，落盘 JSON 中不再包含 `person:deadbeef`（Review Focus #4）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-vectors.test.ts`
Expected: FAIL（`person` 仍被送入 `embedTexts` 且写入 `items`）

- [ ] **Step 3: Implement changes in `src/memory/vectors.ts` and `src/memory/recall.ts`**

1. `src/memory/vectors.ts`：
   - 将 `MemoryVectorKind` 收窄为 `"lore" | "card"`；
   - `MemoryVectorSnapshot` 移除 `people` 字段；
   - 删除 `buildPersonEmbedText` 函数及 `collectStateEntries` 中遍历 `state.people` 的代码块、`buildSnapshotFromCache` 中构建 `people` Map 的逻辑；
   - `loadVectorCache` 过滤合法条目时，额外要求 `!k.startsWith("person:")`（仅内存过滤，不触发额外写盘；下次正常新增/裁剪写盘时自然清除旧键）。
2. `src/memory/recall.ts`：
   - 删除未使用的死常量 `export const MEMORY_PERSON_SEMANTIC_THRESHOLD = 0.58;`。

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/memory-vectors.test.ts test/memory-recall.test.ts && npm run typecheck`
Expected: PASS，零类型错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/vectors.ts src/memory/recall.ts test/memory-vectors.test.ts
git1 commit -m "refactor(memory): 移除未消费的人物向量化与死常量"
```

---

### Task 2: 规则匹配大小写/NFKC 归一化与单人 Fact 相关性优先挑选

**Depends on:** `Task 1`

**Files:**
- Modify: `src/memory/render.ts:53-199,213-254`
- Modify: `src/memory/recall.ts:44-51,73-86,158-159`
- Test: `test/memory-recall.test.ts`

**Interfaces:**
- Consumes: `RoundScope` (`src/memory/scope.ts`)
- Produces:
  - `export function normalizeMatchText(text: string): string` (`src/memory/render.ts`)
  - `export function scoreFactRelevance(factText: string, normalizedQuery: string): number` (`src/memory/render.ts`)
  - `export function renderDynamicSelection(selection: DynamicMemorySelection, messages: Record<string, string>, budgetChars?: number, queryText?: string): string | undefined` (`src/memory/render.ts`)

- [ ] **Step 1: Write failing tests in `test/memory-recall.test.ts`**

新增 4 个单测用例：
1. `规则匹配支持大小写与全半角 NFKC 归一化`：`lore.keys = ["ComfyUI"]`、`card.keys = ["LoRA"]`、`person.names = ["Alice"]`，分别用 `"聊聊 comfyui"`、`"全角ＬｏＲＡ模型"`、`"问问 alice 在不在"` 触发，均经纯规则（不传 embedder）命中对应 lore / card / 提到的其他人；且 `matchPerson` 兜底 `name:Alice` 对 `speaker.name = "alice"` 唯一命中、同名冲突时仍返回 `undefined`。
2. `单人多条 fact 按本轮话题相关性优先挑选并按最新时间补齐 3 条`：人物有 6 条有效 fact（最新 3 条为普通近况，第 5 条为旧事实 `"在杭州做 iOS 客户端"`，第 6 条为 `"常用 Mac Studio 跑模型"`），当本轮正文说 `"最近杭州天气怎么样，ios 构建慢吗"` 时，渲染出的 3 条 fact 中 `"在杭州做 iOS 客户端"` 排在最前，剩余 2 个名额由最新的 2 条近况补齐。
3. `fact 相关性匹配不被高频停用词误触发（Review Focus #5）`：人物有 5 条有效 fact，旧 fact 为 `"平时喜欢看电影"`（at=10），最新 3 条为最近事实（at=300/400/500）；本轮正文仅说 `"我也喜欢这个，经常这样"`，渲染结果仍严格为最新 3 条（不包含 `"平时喜欢看电影"`）。
4. `不传 queryText 时 renderDynamicSelection 保持纯最新 3 条的向后兼容行为`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-recall.test.ts`
Expected: FAIL（大小写/全角未命中、旧相关 fact 未置顶）

- [ ] **Step 3: Implement normalization and fact relevance in `src/memory/render.ts` and `src/memory/recall.ts`**

1. `src/memory/render.ts`：
   - 新增 `export function normalizeMatchText(text: string): string { return text.normalize("NFKC").toLowerCase(); }`；
   - `hit(text, key)` 与 `selectRuleDynamicMemory`：用 `normalizeMatchText` 归一化 `scope.text`（预计算一次）和 `key.trim()` 后做子串 `includes`；
   - `matchPerson`：先 `people[speaker.subject]` 精确匹配；未命中时按 `normalizeMatchText(speaker.name)` 匹配 `person.subject.startsWith("name:") && normalizeMatchText(person.subject.slice(5)) === normalizedName`，仍要求 `byName.length === 1`；
   - 新增 `export function scoreFactRelevance(factText: string, normalizedQuery: string): number`：
     - 若 `!normalizedQuery.trim()` 返回 `0`；
     - 先对 `factText` 跑 `normalizeMatchText`；
     - **ASCII 词元**：提取 `/[a-z0-9]{2,}/g`，过滤极短英文虚词（`is/am/are/to/in/on/at/of/ok/no/hi/by/or/an/as/it/be/do/go/so/up/my/we/he/me`），在 `normalizedQuery` 中按非 `[a-z0-9]` 边界精确命中每个唯一词元 `+2` 分；
     - **中文实义片段**：将 `factText` 按非汉字切分后，用正则剥除高频泛停用词表（`喜欢|讨厌|经常|平时|最近|一直|自己|大家|群里|目前|之前|以前|已经|觉得|非常|比较|真的|有点|没有|不是|可以|应该|需要|准备|开始|还是|或者|因为|所以|但是|虽然|如果|时候|东西|地方|问题|这个|那个|什么|怎么|为什么` 及单字虚词 `的|了|在|是|和|与|也|都|很|就|会|能|要|把|被|给|对|从|用|去|来|做|说|有|个|人|去|上|下|中|里`），保留长度 `≥ 2` 的唯一中文实义块：
       - 若实义块整块出现在 `normalizedQuery` 中，加 `Math.min(4, block.length)` 分；
       - 否则若实义块长度 `≥ 3`，按去重 2-gram 检查命中，命中至少 1 个且不与已整块命中的片段重复时每个 2-gram `+1` 分；
     - 同一 fact 返回总分（无命中返回 `0`）。
   - `personBlock(person, display, normalizedQuery?)`：对有效 facts 按 `(scoreFactRelevance(b.text, normalizedQuery) - scoreFactRelevance(a.text, normalizedQuery)) || (b.at - a.at)` 排序取前 3 条；
   - `renderBlocksFromSelection` / `renderDynamicSelection` 增加末尾可选参数 `queryText?: string`（内部一次性 `normalizeMatchText` 后传给 `personBlock`）；`renderDynamicMemoryHint`、`renderMemory` 与 `src/memory/recall.ts` 调用处透传 `scope.text`。
2. `src/memory/recall.ts`：
   - `isNameMentioned(normalizedText, person)` 改用 `normalizeMatchText`（调用处预计算 `normalizedScopeText`），码点门槛仍对归一化 trim 后的名字校验 `>= MEMORY_MENTION_NAME_MIN_CHARS`。

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/memory-recall.test.ts test/compact.test.ts && npm run typecheck`
Expected: PASS，零类型错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/render.ts src/memory/recall.ts test/memory-recall.test.ts
git1 commit -m "feat(memory): 增加规则匹配归一化与人物事实相关性排序"
```

---

### Task 3: 语义 Query 防稀释（`RoundScope.semanticText` 锚点优先 + 过滤水话）

**Depends on:** `Task 2`

**Files:**
- Modify: `src/memory/scope.ts:17-86`
- Modify: `src/memory/recall.ts:90-100`
- Modify: `src/memory/index.ts:26`
- Modify: `src/app/rounds.ts:504-508`
- Modify: `src/inbound/pipeline.ts:415-417`
- Test: `test/memory-recall.test.ts`

**Interfaces:**
- Consumes: `stripMediaMarkersForRecall` (`src/memory/scope.ts`)
- Produces:
  - `RoundScope.semanticText?: string` (`src/memory/scope.ts`)
  - `export const MEMORY_SEMANTIC_QUERY_MAX_CHARS = 300` (`src/memory/scope.ts`)
  - `export function isLowSignalRecallLine(text: string): boolean` (`src/memory/scope.ts`)
  - `export function buildSemanticRecallQuery(primary: readonly (string | undefined)[], context?: readonly (string | undefined)[]): string` (`src/memory/scope.ts`)

- [ ] **Step 1: Write failing tests in `test/memory-recall.test.ts`**

新增 5 个单测用例：
1. `buildSemanticRecallQuery 过滤纯水话且优先保留锚点内容`：传入 `primary = ["哈哈哈", "最近 ComfyUI 显存爆了怎么办"]`、`context = ["666", "草", "今天中午吃啥"]`，结果只保留锚点核心句 `"最近 ComfyUI 显存爆了怎么办"`，不含 `"哈哈哈"` / `"666"` / `"今天中午吃啥"`；当 `primary` 很短（如 `"这个怎么弄"`，< 12 码点）时，才从新到旧补充 `context` 中非水话行，且总长不超过 `MEMORY_SEMANTIC_QUERY_MAX_CHARS`（300）。
2. `buildSemanticRecallQuery 单段长引用截断上限防淹没`：`primary` 包含 500 字长引用 + 20 字锚点问题，结果同时保留锚点问题且总长 `<= 300` 码点。
3. `全水话 burst 返回空 semanticText 时跳过 embedding 请求但保留规则召回（Review Focus #3）`：构造 `scope = { speakers: [{ subject: "qq:1", name: "小明" }], text: "哈哈哈 草 666", semanticText: buildSemanticRecallQuery(["哈哈哈", "草", "666"]) }`，其中 `lore.keys = ["草"]`，断言 `embedTexts` 被调用 **0 次**（未发起任何向量查询），但规则仍命中在场人物小明与 `lore` `"草"`。
4. `recallDynamicMemoryHint 规则扫 scope.text、语义向量优先用 scope.semanticText`：`scope.text` 含背景词（命中规则）与噪声，`scope.semanticText` 为精炼锚点句，断言发给 `embedTexts` 的查询文本严格等于 `scope.semanticText`。
5. `buildShardRecallScope 自动生成精炼 semanticText 过滤水话并保留规则全量 text`：输入含水话与实义句的 ambient 分片列表，验证 `scope.text` 保留全量原文、而 `scope.semanticText` 过滤掉了水话且不超过 `MEMORY_SEMANTIC_QUERY_MAX_CHARS`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-recall.test.ts`
Expected: FAIL（`buildSemanticRecallQuery` 未定义、`semanticText` 未被使用）

- [ ] **Step 3: Implement `buildSemanticRecallQuery` and wire call sites**

1. `src/memory/scope.ts`：
   - `RoundScope` 增加可选字段 `semanticText?: string`；
   - 导出常量：`MEMORY_SEMANTIC_QUERY_MAX_CHARS = 300`、`MEMORY_SEMANTIC_PRIMARY_MIN_CHARS = 12`、`MEMORY_SEMANTIC_PART_MAX_CHARS = 220`；
   - 实现 `isLowSignalRecallLine(text: string): boolean`：
     - 先 `stripMediaMarkersForRecall(text)` 并 `NFKC` + `toLowerCase()`；
     - 剥除空白、标点、符号、emoji，仅保留汉字/字母/数字；
     - 满足以下任一即判为低信号水话：有效字符 `< 2`；全部为同一字符重复（如 `哈哈哈哈` / `啊啊啊` / `6666` / `wwww`）；全部由数字组成且 `≤ 4` 位（如 `666`、`233`、`111`）；整句命中常见群聊叹词集合（`哈哈`/`呵呵`/`确实`/`好耶`/`收到`/`明白`/`好的`/`可以`/`没事`/`牛逼`/`牛批`/`厉害`/`离谱`/`绷不住`/`难绷`/`笑死`/`卧槽`/`我靠`/`草`/`典`/`麻了`/`ok`/`nb`/`lol`/`lmao`/`gg`/`nice`/`yes`/`no`/`thx`/`thanks`）。
   - 实现 `buildSemanticRecallQuery(primary, context?)`：
     - 清洗 `primary`：过滤空串与 `isLowSignalRecallLine`，每段超过 `MEMORY_SEMANTIC_PART_MAX_CHARS` 按码点截断头部，去重后按序拼装；
     - 若 `primary` 拼装结果有效码点 `< MEMORY_SEMANTIC_PRIMARY_MIN_CHARS` 且提供了 `context`，倒序（从新到旧）扫描 `context` 补充非水话且未重复的片段，直到满足下限或填满 `MEMORY_SEMANTIC_QUERY_MAX_CHARS`；
     - 整体按码点截断至 `MEMORY_SEMANTIC_QUERY_MAX_CHARS`（若全过滤完为空，返回 `""`）。
   - 更新 `buildShardRecallScope`：除原有 `text` 外，同时填充 `semanticText: buildSemanticRecallQuery(parts.slice(-6))`（过滤水话聚焦最新几条分片消息）。
2. `src/memory/recall.ts`：
   - 第 91 行改为 `const queryText = (scope.semanticText !== undefined ? scope.semanticText : scope.text).trim();`（显式空串 `""` 直接使 `[...queryText].length < 2` 为真，跳过语义向量调用）。
3. `src/memory/index.ts`：
   - 导出 `buildSemanticRecallQuery`、`isLowSignalRecallLine`、`MEMORY_SEMANTIC_QUERY_MAX_CHARS`。
4. 生产接线 2 处（`submitShardRound` 已随 `buildShardRecallScope` 自动获得）：
   - `src/app/rounds.ts` (`flushBurst` ~L504)：
     - `primary = [rawMemoryText.get(anchor) ?? memoryTextOf(anchor.text), anchor.quoted?.text]`；
     - `context = burst.messages.filter((m) => m !== anchor).flatMap((m) => [rawMemoryText.get(m) ?? memoryTextOf(m.text), m.quoted?.text])`；
     - `semanticText = buildSemanticRecallQuery(primary, context)`，传进 `fish.recallMemoryHint(conv.id, { speakers, text: recallText, semanticText })`。
   - `src/inbound/pipeline.ts` (`privateChatStage` ~L416)：
     - `semanticText = buildSemanticRecallQuery([memoryInbound.text, msg.quoted?.text], mctx.bucket.slice(-3).map((m) => memoryTextOf(m.text)))`（确认 `ChannelMessage` 存在 `quoted?: { text?: string }`），传进 `fish.recallMemoryHint(conv.id, { speakers, text: memoryInbound.text, semanticText })`。

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/memory-recall.test.ts test/inbound-pipeline.test.ts test/engage-free.test.ts && npm run typecheck`
Expected: PASS，零类型错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/scope.ts src/memory/recall.ts src/memory/index.ts src/app/rounds.ts src/inbound/pipeline.ts test/memory-recall.test.ts
git1 commit -m "feat(memory): 精炼语义召回查询文本防止群聊水话稀释"
```

---

### Task 4: 同页跨轮冷却去重（纯内存页级状态 + `compact` 换页清空）

**Depends on:** `Task 3`

**Files:**
- Create: `src/memory/cooldown.ts`
- Modify: `src/memory/render.ts:53-177,213-247`
- Modify: `src/memory/recall.ts:26-160`
- Modify: `src/memory/index.ts`
- Modify: `src/fish/memory-snapshot.ts:47-127`
- Modify: `src/fish/types.ts:241-245`
- Test: `test/memory-cooldown.test.ts` (Create)
- Test: `test/fish-assembly.test.ts:474-488`

**Interfaces:**
- Consumes: `normalizeMatchText`, `renderDynamicSelection`, `personBlock` (`src/memory/render.ts`)
- Produces:
  - `export const DEFAULT_MEMORY_COOLDOWN_TURNS = 4` (`src/memory/cooldown.ts`)
  - `export function memoryCooldownKey(kind: "person" | "lore" | "card", id: string, renderedLine: string): string` (`src/memory/cooldown.ts`)
  - `export class MemoryRecallCooldown` (`src/memory/cooldown.ts`)：方法 `nextTurn(): number`、`isCooling(key: string, currentTurn: number): boolean`、`markEmitted(keys: readonly string[], currentTurn: number): void`、`reset(): void`、`size(): number`
  - `export function selectRuleDynamicMemory(state: MemoryState, scope: RoundScope, options?: { isCooling?: (key: string) => boolean }): DynamicMemorySelection` (`src/memory/render.ts`)
  - `export function renderDynamicSelectionWithKeys(...) : { text: string; emittedKeys: string[] } | undefined` (`src/memory/render.ts`)
  - `HybridRecallOptions.cooldown?: MemoryRecallCooldown` (`src/memory/recall.ts`)
  - `MemorySnapshotParts.recallMemoryHint` 与 `Fish.recallMemoryHint` 同步支持 `options?: { mode?: "answer" | "ambient"; awaitWarm?: boolean; bypassCooldown?: boolean }` (`src/fish/memory-snapshot.ts`, `src/fish/types.ts`)

- [ ] **Step 1: Write failing tests in `test/memory-cooldown.test.ts` and `test/fish-assembly.test.ts`**

1. 新建 `test/memory-cooldown.test.ts`，覆盖以下 6 个核心场景：
   - **基础冷却窗口**：第 1 轮注入在场人物小明 + lore A；第 2–5 轮同内容全部被冷却跳过（返回 `undefined`）；第 6 轮（超过默认 `cooldownTurns = 4`）自动恢复注入。
   - **冷却腾出坑位给候补条目**：记忆库有 7 条都能命中的 lore（单轮 cap 5）；第 1 轮命中前 5 条；第 2 轮前 5 条进入冷却，后 2 条自动顶上注入（验证是在 `selectRuleDynamicMemory` `.slice(0, 5)` 之前过滤冷却，规则/语义补位均受益）。
   - **尾裁丢弃条目不得误记冷却（Review Focus #1）**：构造 600 字预算下在场人物 + 多个 lore/card，使末尾 card 被 `trimLinesFromTail` 裁掉；第 2 轮在场人物和前几条 lore 进入冷却后，上一轮被裁掉的那条 card 立刻成功注入（未误记冷却）。
   - **完整渲染内容指纹变更立刻穿透冷却（Review Focus #2）**：
     - 场景 A：同一人物有 6 条 fact，第 1 轮因默认排序渲染最新 3 条；第 2 轮聊到旧 fact 话题，渲染出的单人行变化 → 内容指纹变化 → 立即放行不被冷却；
     - 场景 B：同一 `lore.id` 的 `text` 或 `keys` 经审批更新后，完整渲染行变化 → 立即放行不被旧冷却拦住。
   - **`ambient` 模式推进轮次但不污染在场人物冷却**：第 1 轮 `answer` 注入在场人物；随后经过 4 次 `ambient` 轮次后，第 6 轮 `answer` 在场人物冷却到期恢复；若第 1 轮先 `ambient`（跳过在场人物），第 2 轮 `answer` 仍正常注入在场人物。
   - **`reset()` 立即清空冷却**：调用 `cooldown.reset()` 后，紧接着下一轮立即恢复全部注入。
2. 更新 `test/fish-assembly.test.ts`：
   - 既有测试 `装配层透传 memoryEmbedder...`（L480）对连续第二次断言 fail-open 的调用传 `{ awaitWarm: true, bypassCooldown: true }`（明确隔离该测试只测 embedder 降级，不与冷却耦合）；
   - 新增集成测试 `同页 recallMemoryHint 冷却去重，compact 换页后清零且跨会话互不干扰`：同一会话连续两次召回同一记忆第 2 次返回 `undefined`，另一会话同刻召回正常命中；写入一轮对话后调用真实 `await open.compact(conv, true)` 触发 `onAfterReset → refreshMemorySnapshot` 换页清零，原会话再次召回立即恢复。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/memory-cooldown.test.ts test/fish-assembly.test.ts`
Expected: FAIL（`src/memory/cooldown.ts` 不存在，冷却逻辑尚未实现）

- [ ] **Step 3: Implement `cooldown.ts`, update `render.ts`, `recall.ts`, `index.ts`, `memory-snapshot.ts`, and `fish/types.ts`**

1. 新建 `src/memory/cooldown.ts`：
   - `DEFAULT_MEMORY_COOLDOWN_TURNS = 4`；
   - `memoryCooldownKey(kind, id, renderedLine)`：使用 `createHash("sha256").update(`${kind}\0${id}\0${renderedLine}`).digest("hex").slice(0, 16)` 返回 `${kind}:${id}:${hash}`；
   - `MemoryRecallCooldown` 类：
     - 构造 `constructor(readonly cooldownTurns: number = DEFAULT_MEMORY_COOLDOWN_TURNS)`；
     - 内部 `private turn = 0`、`private readonly emittedAt = new Map<string, number>()`；
     - `nextTurn()`：`this.turn += 1`，同时清理 `this.turn - emittedTurn > this.cooldownTurns` 的过期键（防长页内存无界增长），返回 `this.turn`；
     - `isCooling(key, currentTurn)`：`cooldownTurns > 0` 且 `emittedAt.has(key)` 且 `currentTurn - emittedAt.get(key)! <= cooldownTurns`；
     - `markEmitted(keys, currentTurn)`：为每个 key 记录 `emittedAt.set(key, currentTurn)`；
     - `reset()`：`this.turn = 0; this.emittedAt.clear()`。
2. `src/memory/render.ts`：
   - 抽取出共享的单行渲染纯函数：`formatLoreLine(item)`、 `formatCardLine(card)` 与 `personBlock(person, display, normalizedQuery?)`，以及对应冷却键 helper：`personCooldownKey` / `loreCooldownKey` / `cardCooldownKey`（全部基于**完整最终渲染行**算内容指纹，确保过滤阶段与写入阶段 100% 同源）；
   - `selectRuleDynamicMemory(state, scope, options?: { isCooling?: (key: string) => boolean })`：
     - 当传入 `options?.isCooling` 时：
       - `presentPeople`：仅在 `!isCooling(personCooldownKey(person, speaker.name, normalizedText))` 时加入；
       - `lore`：先对全量命中的排序列表过滤 `!isCooling(loreCooldownKey(item))`，**再 `.slice(0, 5)`**（保证第 6/7 条候补能顶上来）；
       - `cards`：先对全量命中的排序列表过滤 `!isCooling(cardCooldownKey(card))`，**再 `.slice(0, 2)`**；
     - 不传 `options` 时 100% 保持原行为。
   - 内部将渲染行结构化为 `{ text: string; cooldownKey?: string; isHeader?: boolean }`，经 `trimEntriesFromTail` 按字符预算从尾部裁行并清理孤立小标题，精准返回保留下来的 `text` 与 `emittedKeys`；
   - 导出 `renderDynamicSelectionWithKeys(selection, messages, budgetChars?, queryText?)`，并让原 `renderDynamicSelection` 直接复用它返回 `.text`（零重复代码）。
3. `src/memory/recall.ts`：
   - `HybridRecallOptions` 新增 `cooldown?: MemoryRecallCooldown`；
   - 若传入 `cooldown`：
     - 在函数开头推进 `currentTurn = cooldown.nextTurn()`；
     - 定义 `isCooling = (key: string) => cooldown.isCooling(key, currentTurn)`；
     - 调用 `selectRuleDynamicMemory(state, scope, { isCooling })`（在 `.slice` 之前完成冷却过滤，腾出槽位）；
     - `mentionedPeople` 筛选时跳过 `isCooling(personCooldownKey(person, display, normalizedScopeText))`；
     - 语义补位 `semLore` / `semCards` 同样跳过 `isCooling(loreCooldownKey(item))` / `isCooling(cardCooldownKey(card))`；
     - 渲染阶段调用 `renderDynamicSelectionWithKeys(...)`，若结果非空则对 `result.emittedKeys` 调用 `cooldown.markEmitted(result.emittedKeys, currentTurn)`，返回 `result.text`。
4. `src/memory/index.ts`：导出 `cooldown.ts` 公共符号及 `renderDynamicSelectionWithKeys`。
5. `src/fish/memory-snapshot.ts` 与 `src/fish/types.ts`：
   - 同步更新 `MemorySnapshotParts.recallMemoryHint` 与 `Fish.recallMemoryHint` 的 `options` 类型，补充 `bypassCooldown?: boolean`；
   - 在 `installMemorySnapshot` 闭包内维护 `const recallCooldowns = new Map<string, MemoryRecallCooldown>()`；
   - `refreshMemorySnapshot(conversationId)` 刷新快照时同时执行 `recallCooldowns.get(String(conversationId))?.reset()`（新建会话 + `compact` 换页 `onAfterReset` 自动清零）；
   - `recallMemoryHint(conversationId, scope, recallOptions)`：当 `!recallOptions?.bypassCooldown` 时，按 `String(conversationId)` 懒创建并透传 `MemoryRecallCooldown` 给 `recallDynamicMemoryHint`。

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/memory-cooldown.test.ts test/memory-recall.test.ts test/fish-assembly.test.ts test/multiplatform-concurrent.test.ts && npm run typecheck`
Expected: PASS，零类型错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/cooldown.ts src/memory/render.ts src/memory/recall.ts src/memory/index.ts src/fish/memory-snapshot.ts src/fish/types.ts test/memory-cooldown.test.ts test/fish-assembly.test.ts
git1 commit -m "feat(memory): 增加纯内存同页跨轮召回冷却去重"
```

---

### Task 5: 只读记忆召回观测与离线回放报表（`src/memory/report.ts` + `scripts/memory.ts --report`）

**Depends on:** `Task 4`

**Files:**
- Create: `src/memory/report.ts`
- Modify: `scripts/memory.ts:1-120,160-200`（支持 `--report [--days N] [--json]`，早分流纯只读，不触发写锁）
- Test: `test/memory-report.test.ts` (Create)

**Interfaces:**
- Consumes:
  - `localDay` (`src/records/usage.ts`)
  - `MEMORY_ENGAGE_KIND` (`src/compact.ts`)
  - `MEMORY_INBOUND_KIND`, `MEMORY_RECALL_PREFIX`, `MEMORY_CAPS`, `mergeMemoryStates`, `recallDynamicMemoryHint`, `MemoryRecallCooldown`, `memoryContentKey`, `buildLoreEmbedText`, `buildCardEmbedText` (`src/memory/`)
  - `memoryKeyOf`, `privateMemoryKeyOf`, `baseChatKeyOf` (`src/memory/scope.ts` / `src/fish/memory-snapshot.ts`)
  - `DATA_HOME`, `MEMORY_VECTORS_PATH`, `PROMPT_ROOT` (`src/paths.ts`)
- Produces:
  - `export const MEMORY_REPORT_DEFAULT_DAYS = 3` (`src/memory/report.ts`)
  - `export const MEMORY_REPORT_MAX_DAYS = 30` (`src/memory/report.ts`)
  - `export interface MemoryReportOptions { fishDbPath: string; vectorsPath?: string; messages: Record<string, string>; days?: number; now?: number; cooldownTurns?: number; }` (`src/memory/report.ts`)
  - `export async function buildMemoryReport(options: MemoryReportOptions): Promise<MemoryReport>` (`src/memory/report.ts`)
  - `export function formatMemoryReport(report: MemoryReport): string` (`src/memory/report.ts`)

- [ ] **Step 1: Write failing tests in `test/memory-report.test.ts`**

构造临时 SQLite `fish.db`（使用真实 `openNodeSqliteStorage` + `createSession` 写入测试 doc 与 entries，然后关闭连接）与临时 `memory-vectors.json`，测试：
1. **严格只读打开与线上观测解析**：写入窗口内含 `[记忆参考]`（含四类子块、相邻重复注入行、逼近 600 字预算的样例）和不含 `[记忆参考]` 的 `answer`（`pi.user` / `fish.inbound`）与 `ambient`（`MEMORY_ENGAGE_KIND = "fish.engage_tick"`）entries，以及超出窗口天数的旧 entry；验证 `buildMemoryReport`：
   - 仅统计窗口内（按 `localDay` 本地时区切日）的轮次；
   - 准确统计 `totalRounds`、`answerRounds`、`ambientRounds`、`recalledRounds`、`recallRate`、四子块各自命中轮数与行数、注入字符均值/最大/近上限裁剪数、`adjacentDuplicateLines`（相邻轮次重复注入行数）与 `topInjectedLines`；
   - `fish.db` 文件 mtime/内容零改动（只读打开）。
2. **记忆库与向量缓存健康度**：构造公共层（`fish.memory`）+ 私有层（`fish.memory.private`）doc（通过真实 `documents` / `document_revisions` 存储，含 `people / lore / cards / feedback`）及含有效 `lore:`/`card:` 与 1 个遗留 `person:` 键的 `memory-vectors.json`，断言准确统计 `loreCoverage`、`cardCoverage` 与 `legacyPersonVectors === 1`。
3. **纯离线单锚点规则 + 冷却近似回放对比**：窗口内同一会话连续 3 轮 `fish.inbound` 触发同一人物与同一说法，断言回放报告 `replay.approximate === true`、`replay.withoutCooldown.recalledRounds === 3`、`replay.withCooldown.recalledRounds === 1`、`replay.cooldownSkippedRounds === 2`、`replay.savedChars > 0`，且全程零网络调用。
4. **`formatMemoryReport` 渲染与 CLI 子进程测试**：
   - `formatMemoryReport` 输出包含关键分节标题（明确注明回放为「离线纯规则近似回放（单锚点）」）与汇总指标；
   - 子进程运行 `node scripts/memory.ts --report --days 7 --json`（注入 `YUGANG_HOME=<tmpDir>`）退出码 0 且 stdout 为合法 JSON；运行非法参数组合 `--report --approve foo` 与 `--report --days 99` 返回非零退出码且不触碰数据库。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/memory-report.test.ts`
Expected: FAIL（`src/memory/report.ts` 不存在）

- [ ] **Step 3: Implement `src/memory/report.ts` and wire `scripts/memory.ts --report`**

1. 新建 `src/memory/report.ts`（严格对齐 `src/slang/report.ts` 与 `scripts/memory.ts:172-187` 的 SQLite 只读 schema）：
   - 用 `new DatabaseSync(fishDbPath, { readOnly: true })` 只读读取：
     - 文档读取复用 `documents` JOIN `document_revisions`（`r.kind = 'base'`, `d.scope_kind = 'session'`, `d.owner_id = 0`, `d.retired_at IS NULL`, `d.kind = JSON.stringify(kind)`）读取 `fish.chats`、`fish.memory`、`fish.memory.private`；
     - 轮次读取按 `src/slang/report.ts` 同样口径查询 `entries` 表（`kind IN ('pi.user', MEMORY_INBOUND_KIND, MEMORY_ENGAGE_KIND)`，导入常量绝不手写魔法字符串）。
   - 解析 `observed`：区分 `ambient`（`entry.kind === MEMORY_ENGAGE_KIND`）与 `answer`，从 `model` 文本块提取 `[记忆参考]` 尾段并按小标题分类统计四类子块、字符长度分布、近预算上限告警（`answer >= 540` / `ambient >= 310`）、同会话相邻轮次重复行计数与 Top 10 高频行；
   - 解析 `library`：汇总各人格公共层与私有层 `people / lore / cards / feedback` 条数，读取可选 `vectorsPath` 计算去重后的 `lore` / `card` 内容哈希向量覆盖率与遗留 `person:` 键数（文件不存在时优雅返回 0）；
   - 执行 `replay`（零网络请求，明确标明 `approximate: true`——基于 `fish.inbound` 持久化锚点用户与原话的单锚点纯规则近似回放，不复现线上多 speaker 背景桶与语义向量补位）：按 `conversationId` 经 `fish.chats` 解析对应 `memoryKey` + `chatKey` 合并记忆态，按时间顺序回放窗口内有结构化 `fish.inbound`（或可投影原文）的轮次，分别用「无冷却」与「启用 `MemoryRecallCooldown(cooldownTurns)`」运行纯规则 `recallDynamicMemoryHint`（不传 embedder），汇总 `recalledRounds`、`totalChars`、`savedChars`、`cooldownSkippedRounds`、`tailTrimmedRounds`；
   - 实现 `formatMemoryReport(report)` 输出清晰中文终端报表，并在回放小节标题中如实标注「离线纯规则近似回放（单锚点，不含向量补位）」。
2. 修改 `scripts/memory.ts`：
   - 顶部注释补充 `npm run memory -- --report [--days 3] [--json]`；
   - 解析 `--report` 与 `--days <N>`（校验 1–30 整数，默认 3；非 `--report` 传 `--days` 直接报错退出）；
   - 早分流校验：`--report` 属于独立只读模式，不可与 `--approve`/`--reject`/`--delete`/`--persona`/`--chat`/`--pending` 混用，允许单独搭配 `--json` 和 `--days`，且绕过 `writeMode` 活鱼校验与 `createSession`；
   - 在 `--report` 分支调用 `loadPrompts(PROMPT_ROOT).messages` 与 `buildMemoryReport({ fishDbPath: DB_PATH, vectorsPath: MEMORY_VECTORS_PATH, messages, days })`，按 `--json` 输出 JSON 或 `formatMemoryReport(report)`。

- [ ] **Step 4: Run tests, full test suite, typecheck, and prompt audit**

Run: `node --test test/memory-report.test.ts && npm run typecheck && npm test && npm run prompts`
Expected: 全部 PASS，零错误。

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/report.ts scripts/memory.ts test/memory-report.test.ts
git1 commit -m "feat(memory): 增加只读记忆召回观测与离线回放报表"
```

---

## Execution Parallelism Assessment

Task 1–4 依次迭代 `src/memory/recall.ts` 与 `src/memory/render.ts`，Task 5 的离线回放直接依赖 Task 2–4 的最终接口与 `MemoryRecallCooldown`，因此 **5 个 Task 存在顺序依赖，不适合并行拆分**，推荐在同一独立分支/worktree 上 **串行执行（`Serial`）**。

## Plan Review Record

- **Reviewer:** `pi-worker heavy`（只读独立评审，核查 50 条源码与测试命令，`npm run typecheck` 与 26 条既有记忆/装配测试全绿）
- **Resolved Criticals (4/4):**
  1. Task 4 冷却过滤前移至 `selectRuleDynamicMemory` `.slice(0, 5/2)` 之前，避免截断后过滤导致候补条目无法顶上；
  2. Task 4 同步更新 `src/fish/types.ts` 中 `Fish.recallMemoryHint` 的 `bypassCooldown?: boolean` 签名；
  3. Task 4 装配集成测试改走真实 `open.compact(conv, true)` 触发换页清零，不调用未暴露的 `refreshMemorySnapshot`；
  4. Task 5 修正 SQLite 表名为 `documents`/`document_revisions` 并导入常量 `MEMORY_ENGAGE_KIND`（`"fish.engage_tick"`）。
- **Applied Suggestions (4/4):**
  1. `lore` / `card` 冷却指纹改为基于完整渲染行（与 `person` 同口径）；
  2. Task 3 补 `buildShardRecallScope` 产出 `semanticText` 的单测；
  3. Task 5 明确 `scripts/memory.ts --report` 早分流校验并补子进程 CLI 测试；
  4. Task 5 明确标明离线回放为单锚点纯规则近似估算（`approximate: true`）。
