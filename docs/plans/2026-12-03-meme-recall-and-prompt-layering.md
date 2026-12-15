# 鱼缸 Prompt 三层去重收口 & 表情包召回链路改造 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 收口 `runtime.md` / `persona.md` / 8 本具名人格书之间的重复与漂移，同时重构表情包检索与发送链路（修复误导性报错、统一打分底座、补全词表与发图回执、接入 `models.embedding` 语义召回兜底与群内近期发图降权）。

**Architecture:**
1. **Prompt 层（Group A）**：保持 `runtime` 与 `persona` 互斥替换机制不变，将所有人格共享的通用群聊行为守则上收至 `prompt/runtime.md`，瘦身 `prompt/persona.md` 与 `prompt/personas/*.md` 仅保留身份、语气与个性化覆写（不删同行混排与拒答/复命标志句），并统一修正 `[主人]` 标签措辞。
2. **表情包检索与发送层（Group B）**：新建共享检索与向量缓存模块 `src/media/meme-search.ts`，统一 `meme` 与 `say_meme` 的词面评分、fail-open 语义向量兜底（复用 `src/slang/embed.ts` 的 `EmbeddingClient`）以及基于 `src/egress/ledger.ts` 的群内近期发图降权；同步在 `say_media` 发送 `memes/` 图片时记入近期队列、修正 `meme` 二级滤空回执、`say_meme` 词表与 caption 回执、以及 `meme_add` 入库 tag 去重。

**Tech Stack:** TypeScript (ESM, Node.js), `node:test`, `prompt/*.md`, `src/tools/*` 工具包四件套, `src/slang/embed.ts` (`text-embedding-v4`).

**Spec:** 本次会话评估结论与用户确认（2026-12-03）：Prompt 三层去重收口 + 表情包链路技术改造一起做，不改变各人格对发表情包的既有风格倾向。

**Independent Plan Review:** Reviewed by `plan-reviewer` (`gemini-4-carbon-high`, read-only) on 2026-12-03. All 3 Critical (C1–C3), 4 Suggestion (S1–S4), and 2 Minor (M1–M2) findings have been incorporated below.

## Global Constraints

- 遵循 `AGENTS.md`：改代码必跑 `npm test`，改 prompt/工具说明必跑 `npm run prompts`。
- 所有运行时与配置路径唯一派生自 `src/paths.ts` / `mediaRoot`，禁止散落拼相对路径。
- 模型可见文案只放 `prompt/` 与 `src/tools/<name>/TOOL.md` / `messages.json`；工具文案 key 不得与 `prompt/messages.md` 或其它工具重名；模板 `{{var}}` 严格替换。
- **`test/prompts.test.ts:167` 静态死文案扫描契约**：源码引用 `prompts.messages` 必须使用双引号字面量下标 `deps.prompts.messages["key"]`，禁止抽成动态变量下标。
- 禁止往 system prompt 注入动态表情包库存（由 `test/prompts.test.ts` 守卫）。
- `prompt/runtime.md` 必须保留以 `自由活动群：` 开头的独立自然段（`src/qq/runtime-text.ts` 与 `scripts/verify-free-mode.ts` T1 稳定锚契约）。
- `embedding` 必须 fail-open：仅当外部 `opts.signal?.aborted` 为真时原样上抛 `AbortError`，内部超时（`EmbeddingUnavailableError("timeout")`）、缺 key、网络/HTTP 错误等一律静默降级为词面匹配，绝不阻断启动或发图，绝不泄露 apiKey。
- Git 提交遵循 `type(scope): 中文祈使句`，无 AI 署名；优先使用 `git1`，不可用时回退 `git`。

## Review Focus

1. **`runtime.md` T1 自由活动群段落锚被破坏**：编辑 `runtime.md` 时若合并或改写「自由活动群：」段首，会导致私聊/legacy 动态裁剪失效（Task 1 验证 `runtimeTextOf` 对 free/legacy 的裁剪行为）。
2. **向量缓存 `vectors.json` 并发、损坏或维度/模型变更**：按 `resolve(mediaRoot)` 加内存缓存与单飞串行保护，原子写回前清理孤儿 key；若 `modelId`/`dimensions` 变更或 JSON 损坏，忽略旧缓存重建而不抛异常（Task 4 单测覆盖）。
3. **空白关键词、空串 tag 与一级池为空边界**：`pickMemeMatch` 收到空白 `keyword` 必须立即返回 `undefined`（防止 `embed.ts` 将空串转为 `" "` 误打远端接口）；词面匹配跳过 `entry.tags` 中的空串（防止 `kw.includes("")` 恒真）；`searchMemesByMood` 一级池（含 loose）为空时直接返回 `mode: "empty"`，不进入空的 `mood_fallback`（Task 4 单测覆盖）。
4. **`meme → say_media` 闭环与异步化顺序**：`say_media` 发送 `<mediaRoot>/memes/` 下的图也须调 `recordMemeSent`（不改 `say_media` 不受 `memeCooldown` 约束的既有设计）；`say_meme` 异步 `pickMemeMatch` 前先校验 `peekSayRound`/`resolveQuoteArg`/`assertMentions`，返回后复核 `lastMemeAt`；`meme` 在 `searchMemesByMood` 前先校验 `USED`（Task 5 单测覆盖）。
5. **人格书瘦身误删个性化条款**：瘦身 `persona.md` 与 8 本 `personas/*.md` 时，必须保留各人格独有的拒答/复命标志句、同行混排 bullet 中的性格句、低频表情包约束（凯尔希/claude）、粗口红线（grok）、Carbon 纠错规则（gemini）、双形态/语音规则（qwen/gemini）及 `opener` frontmatter（Task 2 校验）。

---

## Parallelizable Task Groups

本计划分为两个**文件所有权完全不相交**的任务组，支持独立 worktree 并行实施后再顺序合并：
- **Group A（Prompt 三层去重收口）**：Task 1 → Task 2
  - 文件范围：`prompt/runtime.md`、`prompt/persona.md`、`prompt/personas/*.md`、`test/prompts.test.ts`
- **Group B（表情包召回、语义兜底与近期降权）**：Task 3 → Task 4 → Task 5
  - 文件范围：`src/egress/ledger.ts`、`src/media/meme-store.ts`、`src/media/meme-search.ts`（新）、`src/tools/meme/*`、`src/tools/meme_add/tool.ts`、`src/tools/say_media/tool.ts`、`src/tools/say_meme/*`、`src/tools/say-shared.ts`、`src/tools/types.ts`、`src/fish/types.ts`、`src/fish/tool-surface.ts`、`src/app/runtime.ts`、`test/meme-search.test.ts`（新）

---

### Task 1: 上收通用群聊行为守则至 `prompt/runtime.md` 并补齐单测守卫

**Depends on:** `none` (Group A)

**Files:**
- Modify: `prompt/runtime.md:1-39`
- Modify: `test/prompts.test.ts`

**Interfaces:**
- Consumes: `src/prompt/index.ts` (`loadPrompts`), `src/qq/runtime-text.ts` (`runtimeTextOf`)
- Produces: `prompt/runtime.md` 成为以下通用守则的唯一事实源：口语/no-markdown、被 @ 必答强度、主人同标准掉量、看图态度与群里不报过程/干完活必报、敏感话题与道德边界优先级说明。

- [ ] **Step 1: Write failing tests in `test/prompts.test.ts`**
  Add test cases asserting:
  1. `prompts.runtime` includes the no-markdown rule (`不用 markdown`), the master-standard rule（主人的话不用句句接/同标准掂量，正经实事要做）, the look/report rule（能不看就不看 + 群里不汇报过程 + 干完活必报）, and preserves `runtimeTextOf(prompts.runtime, "legacy")` stripping the `自由活动群` paragraph while `"free"` retains it.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/prompts.test.ts`
  Expected: FAIL on the newly added `runtime` assertions.

- [ ] **Step 3: Update `prompt/runtime.md`**
  - Keep paragraph `:29` starting verbatim with `自由活动群：`.
  - Add/refine concise paragraphs in `prompt/runtime.md`:
    1. **表达形式（并入 `:9` 附近）**：用口语。不用 markdown、不列表、不解释自己刚做了什么。
    2. **被 @ 强度与主人标准（并入 `:25` `[主人]` 语义段）**：补齐「哪怕只回一句短话也不许沉默」；补齐「主人的话也不用句句接，跟群友同一套标准自己掂量：琐碎日常、自言自语可以不理，但主人正经交代的实事要做、正经问题要答」。
    3. **看图与汇报（独立段）**：能力之外的活直说不会；群友发图看不懂时按图片规则看一眼，能不看就不看；群里做完直接说结果，不汇报过程；主人交代的实事干完必报（改了什么、成了没、下一步）。
    4. **优先级消歧**：在 `:37`（敏感争议话题）末尾补充「此纪律优先于日常攻防回击」；在 `:39`（群聊道德边界）将「禁止纠正其他人」明确为「禁止站在道德高地纠正或说教其他人（技术或事实纠错不在此限）」。

- [ ] **Step 4: Run `npm run prompts` and `node --test test/prompts.test.ts`**
  Expected: Both PASS.

- [ ] **Step 5: Commit**
  Run: `git1 add prompt/runtime.md test/prompts.test.ts && git1 commit -m "refactor(prompt): 将通用群聊行为守则上收至 runtime.md"` (fallback `git` if `git1` unavailable)

---

### Task 2: 瘦身 `prompt/persona.md` 与 8 本 `prompt/personas/*.md`

**Depends on:** `Task 1` (Group A)

**Files:**
- Modify: `prompt/persona.md`
- Modify: `prompt/personas/claude.md`
- Modify: `prompt/personas/gemini.md`
- Modify: `prompt/personas/grok.md`
- Modify: `prompt/personas/qwen.md`
- Modify: `prompt/personas/凯尔希.md`
- Modify: `prompt/personas/爱莉希雅.md`
- Modify: `prompt/personas/长征机.md`
- Modify: `prompt/personas/鲸鱼娘.md`
- Modify: `test/prompts.test.ts`

**Interfaces:**
- Consumes: Task 1's `prompt/runtime.md`
- Produces: 9 份去重后的人格书（保留全部 `opener` frontmatter 与人格差异）。

- [ ] **Step 1: Add the stale-wording & persona-preservation guard test in `test/prompts.test.ts`**
  Assert:
  1. Neither `prompts.persona` nor any `prompts.personas[name].body` contains `你主人`.
  2. All 8 named personas still load with unchanged names and preserved `opener` (where originally defined).

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/prompts.test.ts`
  Expected: FAIL because `你主人` still appears in `persona.md` and the 8 persona books.

- [ ] **Step 3: Deduplicate `prompt/persona.md` and all 8 files in `prompt/personas/`**
  For each file:
  - Remove pure-duplicate rules now owned by `runtime.md`: 「被 @ 必须开口」「别把冲别人说的话误认成在说自己（不对号入座）」「主人的话不用句句接、同一套标准」「不用 markdown、不列表、不解释自己刚做了什么」「群友发了图先看一眼、能不看就不看」「群里做完不汇报过程」「干完活必报（改了什么/成了没/下一步）」。
  - **Carefully preserve in-line & section-embedded persona signatures**:
    - `长征机.md`、`鲸鱼娘.md`、`persona.md` 的 `看图与汇报` / `干完活必报` 为纯重复可直接移除；
    - 其余 6 本（`claude`/`gemini`/`grok`/`qwen`/`凯尔希`/`爱莉希雅`）中的专属拒答/复命金句（如 `gemini` 不写「哈八股」、`凯尔希`「办完了。改了两处，一处要你拍板。」、`爱莉希雅`「这可难倒爱莉希雅了」与自夸式汇报）并入 `## 怎么说话` 或 `## 辈分`，同行混排 bullet 只裁剪通用半句、保留「自己刚说过话且没新话头就先收一收」「脑子里常忍不住列一二三…」等个性化内容。
  - Replace `消息里标「你主人」` with `消息里标 [主人]`.
  - **Preserve faithfully**: 身份、口癖、说话节奏/长度覆写、来历、核心性格段、老熟人段、双形态/语音/人设图规则、攻防个性化红线、表情包原有风格基调（不改发图意愿）、AI 身份与秘密段。

- [ ] **Step 4: Run verification**
  Run: `npm run prompts && npm test`
  Expected: Both PASS with 0 errors.

- [ ] **Step 5: Commit**
  Run: `git1 add prompt/persona.md prompt/personas test/prompts.test.ts && git1 commit -m "refactor(prompt): 精简人格书重复守则并统一主人标签措辞"`

---

### Task 3: 在 `src/egress/ledger.ts` 增加群内近期发送表情包记录

**Depends on:** `none` (Group B)

**Files:**
- Modify: `src/egress/ledger.ts:14-54`
- Create: `test/meme-search.test.ts`

**Interfaces:**
- Produces in `src/egress/ledger.ts`:
  - `Ledger.recentMemes?: { file: string; at: number }[]`
  - `recordMemeSent(conversationId: string, file: string, now: number, keep?: number): void` (default `keep = 12`; removes any existing entry with the same `file` before appending and trimming to `keep`, preventing repeated sends of the same file from evicting other recent entries)
  - `recentMemeFiles(conversationId: string): readonly string[]` (returns files ordered most-recent-first)

- [ ] **Step 1: Write failing unit tests in `test/meme-search.test.ts`**
  Test `recordMemeSent` and `recentMemeFiles`:
  - Records files in order, `recentMemeFiles` returns most-recent-first.
  - Re-recording an existing `file` moves it to most-recent without creating duplicates or evicting other entries.
  - Truncates to `keep` (default 12).
  - Isolates across different `conversationId`s.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/meme-search.test.ts`
  Expected: FAIL (`recordMemeSent` not exported).

- [ ] **Step 3: Implement `recentMemes`, `recordMemeSent`, `recentMemeFiles` in `src/egress/ledger.ts`**

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test test/meme-search.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  Run: `git1 add src/egress/ledger.ts test/meme-search.test.ts && git1 commit -m "feat(egress): 在出口账本中记录群内近期发送表情包"`

---

### Task 4: 新建共享表情包检索与语义向量缓存模块 `src/media/meme-search.ts`

**Depends on:** `Task 3` (Group B)

**Files:**
- Create: `src/media/meme-search.ts`
- Modify: `src/media/meme-store.ts` (`addMeme` 入库时对 `tags` 做大小写无关去重后再落库)
- Modify: `src/tools/meme_add/tool.ts` (去重后再 `.slice(0, 8)`，并用 `result.entry.tags` 打日志)
- Modify: `test/meme-search.test.ts`

**Interfaces:**
- Consumes: `src/media/meme-store.ts` (`MemeEntry`, `loadMemeIndex`), `src/slang/embed.ts` (`EmbeddingClient`, `l2Normalize`)
- Produces in `src/media/meme-search.ts`:
  ```ts
  export interface MemeSearchOptions {
    mediaRoot: string;
    embedder?: EmbeddingClient;
    recentFiles?: readonly string[];
    signal?: AbortSignal;
    semanticThreshold?: number; // default 0.45
    random?: () => number;      // injectable for deterministic tests
  }

  export interface MemeQueryResult {
    entries: MemeEntry[];
    mode: "exact" | "loose" | "semantic" | "mood_fallback" | "empty";
  }

  export async function searchMemesByMood(
    opts: MemeSearchOptions & { mood: string; tags?: readonly string[]; limit?: number },
  ): Promise<MemeQueryResult>;

  export async function pickMemeMatch(
    opts: MemeSearchOptions & { keyword: string },
  ): Promise<{ entry: MemeEntry; mode: "lexical" | "semantic" } | undefined>;
  ```
- Vector cache file: `<mediaRoot>/memes/vectors.json`, format:
  `{ version: 1, modelId: string, dimensions: number, items: Record<string, { hash: string; vec: number[] }> }`
  - Per `resolve(mediaRoot)`: keep an in-memory cache + single-flight serializing promise queue for concurrent vector updates.
  - `hash` = stable hash of `${entry.caption}\0${entry.tags.join(",")}`; text sent to `embedder.embedTexts` uses clean space-separated `${entry.caption} ${entry.tags.join(" ")}` (never `\0`).
  - Round stored vector floats to 6 decimal places; prune orphan keys no longer in `index.json`; atomic temp write (`pid + randomUUID` + `finally rmSync`, matching `meme-store.ts:164`); write failure is fail-open.
  - On `modelId`/`dimensions` mismatch or corrupt JSON: ignore cache and rebuild without throwing.
  - Error boundary (aligned with `src/slang/retrieve.ts:353-356`): rethrow ONLY when `opts.signal?.aborted` is true; all other `embedder` errors (including internal 15s `EmbeddingUnavailableError("timeout")`) fail open to lexical result.
- Ranking, edge cases & recency demotion:
  - Lexical matching always normalizes tags with `.trim().toLowerCase()` and skips empty strings `""` (prevents `kw.includes("")` false positive).
  - Recency ordering helper: candidates not in `recentFiles` rank ahead of candidates in `recentFiles`; among seen candidates, older (larger index in `recentFiles`) ranks ahead of newer; within the same `(score, recencyBucket)` tie group, Fisher-Yates shuffle using `opts.random ?? Math.random` (fixes old `meme/tool.ts` only randomizing the 1st item).
  - `searchMemesByMood`:
    - `mood === "按标签"`: lexical over all entries; if hits > 0 return top `limit` (default 3) with recency demotion (`mode: "exact"`); if 0 and `embedder` available, semantic search over all entries (`>= 0.45`, `mode: "semantic"`), else `{ entries: [], mode: "empty" }`.
    - Specific `mood`: primary pool = exact mood tag match, fallback to loose substring match. **If `pool.length === 0`, immediately return `{ entries: [], mode: "empty" }`.** If `tags` empty → return top `limit` from pool with recency demotion (`mode: loose ? "loose" : "exact"`). If `tags` non-empty → lexical filter inside pool; if 0 and `embedder` available, semantic search inside pool (`>= 0.45`, `mode: "semantic"`); if still 0, return top `limit` from `pool` with recency demotion (`mode: "mood_fallback"`).
  - `pickMemeMatch`:
    - **If `!opts.keyword.trim()`, immediately return `undefined`** (never send blank query to `embedder`).
    - Split `keyword` on whitespace; tag bidirectional substring `+2`, caption substring `+1`.
    - If lexical hits > 0: pick best from highest-score tier with recency demotion & random tie-break (`mode: "lexical"`).
    - If lexical 0 hits and `embedder` available: semantic search over all entries (`>= 0.45`); take candidates within `0.03` of best score, apply recency demotion & random tie-break (`mode: "semantic"`).
    - Otherwise return `undefined`.

- [ ] **Step 1: Write failing unit tests in `test/meme-search.test.ts`**
  Cover:
  1. `addMeme` deduplicates repeated tags case-insensitively (`["无语", "无语", "Q版", "q版"]` → `["无语", "Q版"]`).
  2. `searchMemesByMood`: mood exact match + secondary `tags` miss without embedder → `mode: "mood_fallback"` with entries from that mood; when `pool.length === 0` (missing mood entirely) → `mode: "empty"`.
  3. `searchMemesByMood`: `mood="按标签"` lexical miss + mock `embedder` → `mode: "semantic"` when `>= 0.45`, `mode: "empty"` when `< 0.45`.
  4. `pickMemeMatch`: blank `keyword` (`"   "`) returns `undefined` without calling `embedder`; empty tag `""` in `index.json` does not false-match.
  5. `pickMemeMatch`: lexical tie-break demotes `recentFiles` (unseen first; if all seen, oldest first).
  6. `pickMemeMatch`: lexical miss + mock `embedder` → `mode: "semantic"` when `>= 0.45`, `undefined` when `< 0.45`; throwing `embedder` (non-abort) fails open to `undefined`; aborted `signal` rethrows `AbortError`.
  7. Corrupt `vectors.json` or mismatched `modelId`/`dimensions` does not throw and rebuilds cleanly.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/meme-search.test.ts`
  Expected: FAIL (`src/media/meme-search.ts` not found).

- [ ] **Step 3: Implement `src/media/meme-search.ts`, tag dedupe in `src/media/meme-store.ts` & `src/tools/meme_add/tool.ts`**

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test test/meme-search.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  Run: `git1 add src/media/meme-search.ts src/media/meme-store.ts src/tools/meme_add/tool.ts test/meme-search.test.ts && git1 commit -m "feat(meme): 增加统一表情包检索、语义向量兜底与近期降权"`

---

### Task 5: 接入 `meme` / `say_meme` / `say_media` 工具与运行时 `memeEmbedder` 透传，更新工具文案

**Depends on:** `Task 4` (Group B)

**Files:**
- Modify: `src/tools/meme/tool.ts`
- Modify: `src/tools/meme/schema.json` (顺手清理过时的「词表以系统提示里的表情包词表为准」描述)
- Modify: `src/tools/meme/messages.json`
- Modify: `src/tools/say_meme/tool.ts`
- Modify: `src/tools/say_meme/TOOL.md`
- Modify: `src/tools/say_meme/messages.json`
- Modify: `src/tools/say_media/tool.ts` (发送 `<mediaRoot>/memes/` 下的图后同步 `recordMemeSent`，不改变 `say_media` 不受冷却约束的既有行为)
- Modify: `src/tools/say-shared.ts` (keep `pickMeme` exported for backward compatibility)
- Modify: `src/tools/types.ts` (add `memeEmbedder?: EmbeddingClient` to `ToolPackageDeps`)
- Modify: `src/fish/types.ts` (add `memeEmbedder?: EmbeddingClient` to `FishOptions`)
- Modify: `src/fish/tool-surface.ts` (forward `options.memeEmbedder`)
- Modify: `src/app/runtime.ts` (create dedicated `memeEmbedder` with `"system:meme-embed"` usage bucket and pass to `openFish`)
- Modify: `test/meme-search.test.ts` (add tool-level integration tests & `say_meme/TOOL.md` 13-mood guard)

**Interfaces:**
- Consumes: `searchMemesByMood`, `pickMemeMatch` from `src/media/meme-search.ts`; `recordMemeSent`, `recentMemeFiles` from `src/egress/ledger.ts`.
- Tool messages (all references in `.ts` MUST use literal `deps.prompts.messages["..."]` per `test/prompts.test.ts:167`):
  - `src/tools/meme/messages.json`: add `"meme_mood_fallback": "「{{mood}}」档里没找到带「{{tags}}」的图，按「{{mood}}」情绪挑了这几张：\n{{list}}"`
  - `src/tools/say_meme/messages.json`: add `"say_meme_sent": "已发到群里（{{caption}}）"` (distinct key from `prompt/messages.md`'s `say_sent`).
- `src/tools/say_meme/TOOL.md`: list all 13 primary mood tags (`无语 / 敷衍 / 嘲讽 / 震惊 / 生气 / 开心 / 卖萌 / 尴尬 / 疑惑 / 赞同 / 调侃 / 委屈 / 摆烂`) as keyword anchors, note that free keywords / scene words also work (lexical + semantic fallback).
- Async safety:
  - `meme/tool.ts`: check `USED.get(api.conversationId) === round` **before** `await searchMemesByMood(...)`; call `markUsed()` when `result.entries.length > 0` (including `mood_fallback`), skip `markUsed()` when `mode === "empty"`.
  - `say_meme/tool.ts`: run `peekSayRound`, `resolveQuoteArg`, `assertMentions`, and initial cooldown check **before** `await pickMemeMatch(...)`; re-read `now()` and re-check `ledger.lastMemeAt` cooldown **after** `await pickMemeMatch(...)` before `chargeSayRound` / `enqueueOutbound`; call `recordMemeSent(String(api.conversationId), matched.entry.file, ts)` after `enqueueOutbound`.

- [ ] **Step 1: Write failing tool-level tests in `test/meme-search.test.ts`**
  Cover:
  1. `createMemeTool`: `mood: "卖萌", tags: ["不存在的词"]` when `卖萌` has entries returns `meme_mood_fallback` containing `memes/...` and marks `USED`; when `mood` truly has 0 entries returns `meme_no_mood` and does not mark `USED`.
  2. `createSayMemeTool`: successful send returns `已发到群里（<caption...>）`, updates `ledger.lastMemeAt` and `recentMemeFiles`, and on a second call (cooldown=0) avoids repeating the just-sent meme when another candidate exists.
  3. `createSayMemeTool`: lexical miss with mock `memeEmbedder` succeeds via semantic fallback and returns the matched meme's caption.
  4. `createSayMediaTool`: sending `memes/<file>` records `<file>` in `recentMemeFiles(conversationId)`.
  5. `say_meme/TOOL.md` guide contains every mood tag from `prompt/meme-tags.md` (guards `AGENTS.md` §6 single source of truth).

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/meme-search.test.ts`
  Expected: FAIL on the new tool-level assertions.

- [ ] **Step 3: Implement wiring and tool updates**
  - Update `src/tools/meme/tool.ts`, `schema.json`, `messages.json`.
  - Update `src/tools/say_meme/tool.ts`, `TOOL.md`, `messages.json`.
  - Update `src/tools/say_media/tool.ts` to call `recordMemeSent` when resolved path is inside `<mediaRoot>/memes/`.
  - Forward `memeEmbedder` through `src/tools/types.ts` → `src/fish/types.ts` → `src/fish/tool-surface.ts` → `src/app/runtime.ts` (dedicated `createEmbeddingClient` with `system:meme-embed` usage accounting).

- [ ] **Step 4: Run full verification**
  Run: `npm run prompts && npm test`
  Expected: Both PASS with 0 errors.

- [ ] **Step 5: Commit**
  Run: `git1 add src/tools/meme src/tools/say_meme src/tools/say_media src/tools/say-shared.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/runtime.ts test/meme-search.test.ts && git1 commit -m "feat(meme): 接入语义召回、近期降权与发图回执并修复二级滤空文案"`

---

### Post-Merge Note (Non-Repo Production Data)
- 本地全量测试与验收完成后，待用户确认部署时：同步清理 macmini `~/yugang/var/media/memes/index.json` 中的 2 条历史重复 tag（`8a640d3ff9.png`、`0667f0377f.png`），并可按需把 `memeCooldownMinutes` 从 `0` 调整为 `2–3` 分钟。
