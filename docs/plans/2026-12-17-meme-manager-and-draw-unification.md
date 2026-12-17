# Meme Manager Clean Multi-Turn & Draw Unification Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Replace the rigid Context-Fork `meme-ingest` pipeline with a flexible Clean multi-turn Meme Manager (supporting add, retag/update, search, look, slang/web lookup, and master-only remove/inbox across group & private chat) and flatten the 3-layer draw stack into 2 clean non-nested agents (`agents/draw` cloud single-layer with pre-draw `look`/`search` + `agents/local-draw` zero-cloud-egress with local `look`).

**Architecture:** Three sequential waves with strictly disjoint file ownership inside Wave 1 so Track A (Meme Manager) and Track B (Draw Unification) can execute in parallel worktrees without merge conflicts:
- **Wave 0 (Shared Contracts & Plumbing — Serial):** Wire `roundMediaRefsOf` (fenced current-round `inbound/*` refs from `src/qq/round-images.ts`), `recentMessagesOf` (using `baseChatKey`, `RecentChatMessage.nickname`, and `sanitizeExternalText(str, { maxLen: 300 })`), and `memeChainOf` (`worker` role chain) through `FishOptions` → `ToolPackageDeps`; extract `execSlangLookupKernel` in `src/tools/slang_lookup/tool.ts` for Clean subagent reuse; open `dispatch_meme_ingest` to private chat (`GROUP_ONLY_TOOL_NAMES` `ReadonlySet` 5 → 4, Group 14 / Private 11 / Root 15).
- **Wave 1 (Parallel Disjoint Tracks — Zero Overlapping Files):**
  - **Group A (Meme Manager):** Add atomic `updateMeme` / `removeMeme` (cleaning duplicate entries sharing `file` + one-pass MD5 backfill + persistent caption/tag sanitization) in `src/media/meme-store.ts`; rewrite `src/subagents/meme-ingest/` as a Clean multi-turn subagent (`agents/meme-ingest/{system.md,tools.json}`) with 9 tools (`look`, `meme_search`, `meme_list`, `meme_inbox_scan`, `meme_add`, `meme_update`, `meme_remove`, `slang_lookup`, `search`), injecting last 15 sanitized recent chat messages instead of Context-Fork; enforce user-approved permission matrix (master-only `meme_remove` + `fromInbox`; non-master group peers allowed `meme_update` + fenced current-round `inbound/*` `meme_add` for any image/GIF; `gifAutoCollect` clarified as proactive GIF auto-collect hint switch across all config/prompt/docs).
  - **Group B (Draw Unification):** Extract pure deterministic cloud-draw arg/card/ref helpers to `src/tools/draw/cloud-args.ts`, remove the nested 2nd-layer `planCloudDraw` LLM hop from `src/tools/draw/tool.ts`, merge `agents/drawer/` rules directly into `agents/draw/{system.md,tools.json}` alongside pre-draw `look` + `search` + `tags` (`maxSteps = 8`, `stop: true` early-exit on actual delivery, `drawSessions` per-group continuous context); add strictly zero-cloud-egress local multimodal `look` (standalone loopback `LOCAL_DRAW_LLM_URL` base64 `image_url` request isolated from 8k-overflow retry + unconditional PNG metadata for `gen/` + graceful text-only fallback) to `agents/local-draw/` and `/draw` persistent sessions (`commands/index.ts` entry gate allows `[图片 ...]` prefix for `/draw` only, NEVER `/draw-direct`; `scrubRecentMessage` executes synchronously BEFORE `await conversationFor`).
- **Wave 2 (Integration, Retire Legacy Files & Docs — Serial):** Delete retired `agents/meme-ingest/fork.md`, `agents/drawer/*`, `src/tools/draw/cloud-drawer.ts`, `test/cloud-drawer.test.ts`; finalize `src/prompt/index.ts` (`AGENT_FILES` & `PromptSet`, making `drawLlmLookToolSchema` required); update cross-cutting tests (`test/prompts.test.ts`, `test/agent-bundle-and-kernels.test.ts`, `test/model-fallback-consumers.test.ts`), `scripts/real-model-smoke.ts`, `AGENTS.md`, and `prompt/README.md`; run full verification (`npm run typecheck`, `npm run prompts`, `npm test`).

**Tech Stack:** Node.js native TypeScript (`node --test`), `@earendil-works/pi-ai`, `@earendil-works/pi-durable`, `src/subagents/runner.ts` (`runCleanSubagent`), ComfyUI / loopback llama-server.

**Spec:** User decisions locked in conversation `996ffd46-3c7e-4a12-a6ec-b38d9cf3d47a` (崩坏狗窝 `qq:group:174408629` retag gap + Option 1 local zero-cloud-egress `/draw` + permission matrix A1/A2).

## Global Constraints

- **No second fish process / zero `fish.db` writes from subagents:** Meme Manager and Draw subagents never write `fish.db`; private chat remains 4-layer isolated from long-term memory. Note: `recentMessagesOf` injects recent messages for both group and private chat (zero DB writes; master DM context is sent to `worker` → `main` role chain to support DM meme retag/add requests).
- **Model-visible copy sources only (`AGENTS.md` §2):** All prompts/schemas live in `prompt/`, `agents/<name>/`, or `src/tools/<name>/`; zero embedded prompts/guides in `src/`. Every template `{{var}}` is strictly replaced.
- **No new model-selection env vars (`AGENTS.md` §4):** Meme Manager reuses existing `worker` role fallback chain (`worker → main`); local `/draw` `look` reuses `LOCAL_DRAW_LLM_URL` (`127.0.0.1` loopback only, strictly zero cloud egress).
- **Static eager main tool surface (`AGENTS.md` §2):** `dispatch_meme_ingest` moves out of `GROUP_ONLY_TOOL_NAMES` (`ReadonlySet<string>`, now 4 group-only tools: `remind`, `watch`, `dispatch_research`, `dispatch_sandbox`), yielding **Group 14 / Private 11 / Root 15**. Zero `deferred` tools.
- **`gifAutoCollect` clarified semantics (AGENTS.md §4 4-place sync):** `gifAutoCollect` (`fish.config.json`, hot, default `false`) strictly controls whether inbound GIFs receive automatic `[收图提示]` nudging the fish to proactively auto-collect them without being asked. Explicit or active `dispatch_meme_ingest` calls for fenced current-round `inbound/*` images/GIFs and `meme_update` are allowed for group peers regardless of `gifAutoCollect`; `fromInbox` and `meme_remove` remain strictly Master-only. When no master is configured, `dispatch_meme_ingest` still registers if `asyncJobCoordinator` is present (with `fromInbox`/`meme_remove` permanently unavailable).
- **Untrusted input isolation & `skipsSeenLinkHarvest` (`AGENTS.md` §3):** Recent messages injected into Meme Manager, all `look`/`search`/`slang_lookup` outputs, AND persisted `caption`/`tags` written via `meme_add`/`meme_update` pass through `neutralizeSpoofedHostTags` + control/bidi/zero-width stripping (plus URL stripping on stored `caption`/`tags`) to prevent persistent cross-round prompt injection. Both Meme Manager and Draw subagents return `verifiedUrls: []` (summaries do not promise clickable outbound links).
- **Meme primary mood invariant (`AGENTS.md` §6):** Both `meme_add` and `meme_update` MUST enforce that the effective resulting `tags` array contains at least one primary mood from `prompt/meme-tags.md` (1–8 tags, caption 1–60 chars).
- **Draw single-flight & idempotency (`AGENTS.md` §5–6):** Local `draw` and `qwen_draw` share `runExclusive`; `draw_uncertain` blocks same-job re-POST; `anima3.8b-wan` keeps `noRetryOnExecError: true`, dual-track `layout_prompt` + pure English `prompt` (≤2000 chars each), `characters` vs `ref` mutual exclusion, and `draw_card_prefer_characters` self-correction; `DrawToolArgs` does NOT expose `model`/`style` (never overrides `drawMainBackend` hot config); `/draw` & `/draw-direct` scrub inbound text from `recent` / `recentBySender` synchronously BEFORE `await conversationFor` and NEVER call cloud vision/search.
- **Verification reality check:** `tsconfig.json` `include` covers only a clean subset (`src/channel/**`, `src/adapters/**`, `src/lib/**`, etc.) and does NOT type-check `src/app/*`, `src/tools/*`, `src/subagents/*`, `src/media/*`, `src/commands/*`. Therefore EVERY wave MUST run explicit `node --test` over every touched module PLUS `npm run prompts` AND `npm run typecheck`.
- **Commit format (`harness-config.md`):** `type(scope): 中文祈使句` (≤50 chars, no trailing period, zero AI attribution), explicit-path `git1 add`.

## Review Focus

1. **Non-master privilege escalation & forged inbound ref rejection:** A non-master peer asks to delete a meme (`meme_remove`), scan `meme-inbox/`, or hand-types `[图片 inbound/../gen/x.png]` or a non-round ref `inbound/old.jpg`. Expected: `meme_remove` and `meme_inbox_scan` are absent from the tool list AND hard-rejected inside execute (`isMaster` defense-in-depth); `roundMediaRefsOf(round)` only holds refs that passed `resolveInlineImageRef` (realpath containment + regular file under `inbound/`), blocking traversal and non-round refs; `dispatch-tool.ts` rejects `fromInbox: true` and any ref outside `roundMediaRefsOf(round)`; `meme_add` rejects any ref not in the job's fenced manifest; persisted `caption`/`tags` neutralize spoofed host tags & strip URLs.
2. **Legacy meme missing `md5`, duplicate `file` entries & MD5 duplicate retag path (崩坏狗窝 exact scenario):** An existing `index.json` entry lacks `md5` (or duplicates exist for the same `file`) under an inaccurate caption; a peer sends that image and asks to fix its description/tags. Expected: `addMeme` performs one-pass `backfillMissingMd5` (with `try/catch` on missing/corrupt files), returns `{ status: "duplicate", entry }` with `entry.file`, `entry.caption`, `entry.tags`; `meme_add` surfaces those fields so the agent calls `meme_update`; `updateMeme` deduplicates any duplicate entries sharing `file`, `removeMeme` removes all entries sharing `file`; `meme-search.ts` automatically invalidates the stale vector entry by content hash.
3. **Draw `ref` whitelist, `characters` mutual exclusion & `draw_card_prefer_characters` self-correction:** `agents/draw` tries to fabricate a `ref` outside `[...dispatchRefs, ...sessionGenRefs]`, passes both `characters` and `ref`, or passes `character` for a role that has an on-disk character card. Expected: `execLocalDrawKernel` rejects with an `isError` tool result (NOT `stop: true`, NOT tripping `submitted`/`used`, bounded by `MAX_ARG_FAILURES_PER_ROUND = 3`), and `agents/draw/system.md` guides the model to self-correct (e.g. `character` → `characters: [key]`) in the next step within `maxSteps = 8`.
4. **Draw `stop: true` early-exit vs pre-draw research & failure retry:** `agents/draw` calls `look`, `search`, and `tags` before `draw`. Expected: `look`, `search`, and `tags` NEVER return `stop: true` and never harvest links (`verifiedUrls: []`); when `draw` hits a validation error (`isError: true`), it does NOT stop early; once `draw` delivers via `deliverOutbound`, it returns `stop: true` immediately without an extra closing LLM turn, and `drawSessions` appends `{ user, argsJson, at, genRef }` (applying `reset: true` ONLY on success).
5. **Local `/draw` zero-cloud-egress, `[图片 ...]` routing gate, scrub ordering & text-only local model fallback:** A user sends `[图片 inbound/a.png] /draw 改成银发` (including a `DRAW_GROUPS` non-master or with `pos:` bypass) when `LOCAL_DRAW_LLM_URL` runs a text-only model (returns HTTP 400/422 on `image_url`), while `[图片 inbound/a.png] /draw-direct pos: 1girl` is NOT stripped by `/draw`. Expected: `src/commands/index.ts` routes `[图片 ...] /draw` into the `/draw` branch, scrubs `recent`/`recentBySender` synchronously BEFORE `await conversationFor`, NEVER calls cloud `models.vision` or `search`, fences `look` strictly to `[...IMAGE_REF_PATTERN_refs, ...quotedImages, ...sessionGenRefs]` under `mediaRoot`, isolates `lookLocalDrawImage`'s HTTP call from `planLocalDraw`'s 8k-overflow HTTP-400 history-clearing retry, unconditionally attaches PNG metadata for `gen/` refs, and falls back gracefully on text-only models so `/draw` still produces a valid image.

---

## File Structure & Wave Ownership Map

| Wave | Group | Exclusive File Ownership |
| --- | --- | --- |
| **Wave 0** | Shared Foundation | `src/tools/catalog.ts`, `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/qq/round-images.ts`, `src/app/rounds.ts`, `src/app/boot.ts`, `src/tools/slang_lookup/tool.ts`, `src/prompt/index.ts` (optional `drawLlmLookToolSchema` only), `README.md`, `AGENTS.md` (tool-count line only), `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, `test/tools.test.ts`, `test/slang-lookup.test.ts` |
| **Wave 1** | **Group A: Meme Manager** | `src/media/meme-store.ts`, `src/subagents/meme-ingest/tools.ts` (new), `src/subagents/meme-ingest/index.ts`, `src/subagents/meme-ingest/dispatch-tool.ts`, `agents/meme-ingest/system.md` (new), `agents/meme-ingest/tools.json` (new), `src/tools/dispatch_meme_ingest/{TOOL.md,schema.json,messages.json}`, `src/tools/config/TOOL.md`, `fish.config.example`, `src/tools/meme_add/TOOL.md`, `prompt/messages.md`, `prompt/scenes/group.md`, `prompt/scenes/private.md`, `test/meme-import.test.ts`, `test/subagent-meme-ingest.test.ts`, `test/async-subagents-e2e.test.ts` |
| **Wave 1** | **Group B: Draw Unification** | `src/tools/draw/cloud-args.ts` (new), `src/tools/draw/tool.ts`, `src/tools/draw/local-llm.ts`, `src/tools/draw/{TOOL.md,schema.json,messages.json}`, `src/subagents/draw/{index.ts,tools.ts,dispatch-tool.ts}`, `agents/draw/{system.md,tools.json}`, `agents/local-draw/{system.md,look-tool.json}`, `src/commands/{draw.ts,index.ts}`, `test/draw-tool.test.ts`, `test/subagent-draw.test.ts`, `test/draw-models.test.ts`, `test/group-model-routing.test.ts`, `test/local-draw-llm.test.ts`, `test/local-draw-command.test.ts`, `test/commands.test.ts` |
| **Wave 2** | Integration & Cleanup | Delete `agents/meme-ingest/fork.md`, `agents/drawer/*`, `src/tools/draw/cloud-drawer.ts`, `test/cloud-drawer.test.ts`; finalize `src/prompt/index.ts`; update `test/prompts.test.ts`, `test/agent-bundle-and-kernels.test.ts`, `test/model-fallback-consumers.test.ts`, `scripts/real-model-smoke.ts`, `AGENTS.md`, `prompt/README.md` |

---

## Wave 0: Shared Contracts & Host Plumbing (Serial)

### Task 1: Expose fenced `roundMediaRefsOf`, `recentMessagesOf`, `memeChainOf`, `execSlangLookupKernel`, and open `dispatch_meme_ingest` to private chat

**Depends on:** `none`

**Files:**
- Modify: `src/tools/catalog.ts:1-60`
- Modify: `src/tools/types.ts:350-389`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts:135-166`
- Modify: `src/qq/round-images.ts:29-36, 83-86, 135-260`
- Modify: `src/app/rounds.ts:106-152, 355-390, 440-480, 980-1085, 1165-1230`
- Modify: `src/app/boot.ts:255-315`
- Modify: `src/tools/slang_lookup/tool.ts:1-199`
- Modify: `src/prompt/index.ts:107-126, 192-207` (optional `drawLlmLookToolSchema?: Record<string, unknown>` loaded if `agents/local-draw/look-tool.json` exists)
- Modify: `README.md:20-26`, `AGENTS.md:20-22` (tool count sync: Group 14 / Private 11 / Root 15)
- Test: `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, `test/tools.test.ts`, `test/slang-lookup.test.ts`

**Interfaces:**
- Produces on `src/tools/catalog.ts`:
  - `GROUP_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(["remind", "watch", "dispatch_research", "dispatch_sandbox"])` (4 tools; private chat now receives 11 tools including `dispatch_meme_ingest`).
- Produces on `src/qq/round-images.ts`:
  - `RoundImagePlan.verifiedRefs: readonly string[]` and `InlineImagePlan.verifiedRefs: readonly string[]`: deduplicated list of `inbound/*` refs that passed `resolveInlineImageRef(ref, mediaRoot)` (realpath containment + regular file), computed regardless of whether `inline` vision is enabled (note: covers the round's inbound + quoted/background images, matching `gifFrames` scope).
- Produces on `ToolPackageDeps` (`src/tools/types.ts`) and `FishOptions` (`src/fish/types.ts`):
  - `memeChainOf?: (conversationId: string) => readonly SubagentModelRef[]` (wired in `src/fish/tool-surface.ts` via `chainRefsOf(options.subagentChainOf, "worker")`).
  - `roundMediaRefsOf?: (roundId: unknown) => readonly string[] | undefined` (fenced current-round `inbound/*` image & GIF refs from `verifiedRefs`, cleared in `submitRound` `finally` alongside `roundGifRefs`; private DM submission does not populate it since private chat is master-only).
  - `recentMessagesOf?: (chatKey: string, limit?: number) => readonly string[]` (looks up `recent.get(baseChatKey(chatKey))`, slices last `Math.max(1, Math.min(30, limit ?? 15))`, formats `${item.nickname || item.userId || "群友"}: ${item.text}`, sanitizes with `sanitizeExternalText(line, { maxLen: 300 })`; works for both group and private chats, zero DB reads).
- Produces on `src/tools/slang_lookup/tool.ts`:
  - `export async function execSlangLookupKernel(input: { args: SlangLookupArgs; scope: KernelScope; deps: ToolPackageDeps; maxPerScope?: number }): Promise<KernelTextOutput>` (uses `ScopeStateTable` keyed by `scope.conversationId` + `scope.scopeKey`, zero `LiveDoc` dependency; `createSlangLookupTool` delegates to it).
- Produces on `PromptSet` (`src/prompt/index.ts`):
  - `drawLlmLookToolSchema?: Record<string, unknown>`.

- [ ] **Step 1: Write failing tests for Wave 0 contracts**

1. Update `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, and `test/tools.test.ts` so `GROUP_ONLY_TOOL_NAMES` has 4 items (excludes `dispatch_meme_ingest`), private session tool count is `11`, group is `14`, root is `15`.
2. In `test/tools.test.ts`, add unit tests verifying:
   - `installToolSurface` forwards `memeChainOf` (from `subagentChainOf("worker")`), `roundMediaRefsOf`, and `recentMessagesOf`;
   - `recentMessagesOf` resolves `baseChatKey("qq:group:1#默认")`, formats `RecentChatMessage.nickname`, and truncates to `maxLen: 300` via `sanitizeExternalText(..., { maxLen: 300 })`.
3. In `test/slang-lookup.test.ts`:
   - Add a test calling `execSlangLookupKernel` directly with a synthetic `KernelScope` (zero `LiveDoc`), verifying quota enforcement per `scopeKey` and normal lookup results.
   - Update lines 544–552 assertion on `prompt/scenes/private.md` (allowing `dispatch_meme_ingest` in private chat while still forbidding the 4 remaining group-only tools).

- [ ] **Step 2: Run targeted tests to verify failure**

Run: `node --test test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/tools.test.ts test/slang-lookup.test.ts`
Expected: FAIL on `GROUP_ONLY_TOOL_NAMES` count / `execSlangLookupKernel` missing.

- [ ] **Step 3: Implement Wave 0 plumbing**

1. `src/tools/catalog.ts`: remove `"dispatch_meme_ingest"` from `GROUP_ONLY_TOOL_NAMES` (`ReadonlySet<string>`); sync comments (Group 14 / Private 11 / Root 15).
2. `src/qq/round-images.ts`: populate `verifiedRefs` in `planInlineImages` and `planRoundImages` by validating each distinct `inbound/*` candidate with `resolveInlineImageRef(ref, mediaRoot)` (even when `inline === false`, so non-inline groups still get fenced current-round refs!).
3. `src/app/rounds.ts` & `src/app/boot.ts`:
   - Add `mediaRefs?: readonly string[]` to `SubmitRoundInput` and `mediaRefsOf?: (roundId: string) => readonly string[] | undefined` to `BootRoundView`; store in `roundMediaRefs` map and clear in `submitRound` `finally`.
   - In `flushBurst` and `submitShardRound`, pass `mediaRefs: imagePlan.verifiedRefs` (strictly post-fence!). Private DM submission omits `mediaRefs`.
   - In `src/app/boot.ts`, pass `roundMediaRefsOf` and `recentMessagesOf` (using `recent.get(baseChatKey(chatKey))`, `item.nickname`, `sanitizeExternalText(line, { maxLen: 300 })`).
4. `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`: add & forward `memeChainOf` (`chainRefsOf(options.subagentChainOf, "worker")`), `roundMediaRefsOf`, and `recentMessagesOf`.
5. `src/tools/slang_lookup/tool.ts`: extract `execSlangLookupKernel` using `ScopeStateTable` (`src/tools/kernel-scope.ts`) and wire `createSlangLookupTool` to delegate to it.
6. `src/prompt/index.ts`: add optional `drawLlmLookToolSchema?: Record<string, unknown>` loaded when `existsSync(join(agentsRoot, "local-draw", "look-tool.json"))`.
7. Update tool-count line in `README.md:23` and `AGENTS.md:20-21`.

- [ ] **Step 4: Run verification**

Run: `npm run typecheck && npm run prompts && node --test test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/tools.test.ts test/slang-lookup.test.ts test/quoted-images.test.ts`
Expected: All PASS (exit 0).

- [ ] **Step 5: Commit Wave 0**

```bash
git1 add src/tools/catalog.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/qq/round-images.ts src/app/rounds.ts src/app/boot.ts src/tools/slang_lookup/tool.ts src/prompt/index.ts README.md AGENTS.md test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/tools.test.ts test/slang-lookup.test.ts
git1 commit -m "feat(subagents): 开放私聊表情派单并补齐围栏媒体与热梗内核"
```

---

## Wave 1 — Group A: Clean Multi-Turn Meme Manager (Parallelizable with Group B)

### Task 2: Add atomic `updateMeme`, `removeMeme`, one-pass MD5 backfill & safe text sanitization in `src/media/meme-store.ts`

**Depends on:** `Task 1`

**Files:**
- Modify: `src/media/meme-store.ts:18-227`
- Test: `test/meme-import.test.ts`

**Interfaces:**
- Produces in `src/media/meme-store.ts`:
  - `export function sanitizeMemeMetaText(raw: string, maxLen: number): string` (neutralizes spoofed host tags via `neutralizeSpoofedHostTags`, strips control/bidi/zero-width chars, strips `https?://\S+` / `www\.\S+` URLs, collapses whitespace, trims & truncates to `maxLen`).
  - `export interface UpdateMemeInput { mediaRoot: string; file: string; caption?: string; tags?: readonly string[]; appendTags?: readonly string[]; now?: number }`
  - `export type UpdateMemeResult = { status: "updated"; entry: MemeEntry; previous: MemeEntry } | { status: "not_found"; file: string }`
  - `export function updateMeme(input: UpdateMemeInput): Promise<UpdateMemeResult>`
  - `export interface RemoveMemeInput { mediaRoot: string; file: string }`
  - `export type RemoveMemeResult = { status: "removed"; entry: MemeEntry; removedEntries: number; count: number } | { status: "not_found"; file: string }`
  - `export function removeMeme(input: RemoveMemeInput): Promise<RemoveMemeResult>`
  - `export function findMemeByFile(mediaRoot: string, file: string): MemeEntry | undefined`
  - `export function findMemeByMd5(mediaRoot: string, md5: string): MemeEntry | undefined`
  - Enhanced `addMeme`: runs one-pass `backfillMissingMd5(root, entries)` (with `try/catch` around `md5OfFile` per file; writes `index.json` atomically once if any `md5` was backfilled) before duplicate lookup so legacy entries lacking `md5` are detected & backfilled without O(N) re-hashing on subsequent calls; sanitizes `caption` and `tags` via `sanitizeMemeMetaText`.

- [ ] **Step 1: Write failing tests in `test/meme-import.test.ts`**

Add unit tests covering:
1. `updateMeme` updates `caption` and replaces `tags` (deduped) atomically; returns `{ status: "updated", entry, previous }`; preserves `file` and `md5`; deduplicates any legacy duplicate entries pointing to the same `file`.
2. `updateMeme` with `appendTags` merges with existing tags (case-insensitive dedupe).
3. `updateMeme` & `removeMeme` reject path-traversal `file` (`../x.png`, `memes/x.png`) with `{ status: "not_found" }`.
4. `removeMeme` removes ALL entries matching `entry.file === file` from `index.json` atomically FIRST, then deletes `<mediaRoot>/memes/<file>` (no dangling entries left behind!).
5. **Review Focus #2:** Pre-seed `index.json` with 2 entries lacking `md5` (one whose file is missing/corrupt, one whose file matches a newly added source) → `addMeme` does not crash on the missing file, backfills `md5` in one pass, returns `{ status: "duplicate", entry }` with its existing `file`/`caption`/`tags`, and subsequent `addMeme` finds `md5` directly in `index.json`.
6. **Review Focus #1 (persistent injection guard):** `addMeme` and `updateMeme` neutralize `[群聊旁听状态]` / `[记忆参考]` / `[人设参考]` and strip `https://evil.test/x` from stored `caption` and `tags`.
7. Verify `searchMemesByMood` (`src/media/meme-search.ts`) automatically invalidates and re-embeds updated entries by content hash.

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/meme-import.test.ts`
Expected: FAIL (`updateMeme` / `removeMeme` / `sanitizeMemeMetaText` not exported).

- [ ] **Step 3: Implement `src/media/meme-store.ts` enhancements**

- Enforce bare filename guard (`!file || file.includes("/") || file.includes("\\") || file === "." || file === ".."`) in `updateMeme`, `removeMeme`, `findMemeByFile`.
- All writes run inside `withMemeStore(input.mediaRoot, ...)` using `loadMemeIndexForWrite` + `writeJsonAtomic`.
- Implement `backfillMissingMd5(memesDir, entries)`: iterates entries missing `md5`, checks `resolve(memesDir, e.file).startsWith(memesDir + sep)`, computes `md5OfFile` inside `try/catch`, sets `e.md5`, returns `boolean` whether any entry changed (persisting atomically even when `addMeme` returns `duplicate`).
- In `updateMeme`: match all entries with `e.file === file`, update the first match, drop any extra duplicate entries sharing the same `file`, write atomically.
- In `removeMeme`: filter out ALL entries with `e.file === file`, write `index.json` atomically BEFORE `rmSync(target, { force: true })` (with `resolve(memesDir, file).startsWith(memesDir + sep)` containment guard).
- Apply `sanitizeMemeMetaText` to `caption` (max 60) and each tag (max 24) inside `addMeme` and `updateMeme`.

- [ ] **Step 4: Run verification**

Run: `npm run typecheck && npm run prompts && node --test test/meme-import.test.ts test/meme-search.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git1 add src/media/meme-store.ts test/meme-import.test.ts
git1 commit -m "feat(meme): 增加表情包原子更新删除及历史 md5 补全与落库净化"
```

### Task 3: Rebuild `meme-ingest` as a Clean Multi-Turn Meme Manager (`agents/meme-ingest/` + `src/subagents/meme-ingest/`) & align `gifAutoCollect` copy

**Depends on:** `Task 2`

**Files:**
- Create: `agents/meme-ingest/system.md`
- Create: `agents/meme-ingest/tools.json`
- Create: `src/subagents/meme-ingest/tools.ts`
- Modify: `src/subagents/meme-ingest/index.ts`
- Modify: `src/subagents/meme-ingest/dispatch-tool.ts`
- Modify: `src/tools/dispatch_meme_ingest/{TOOL.md,schema.json,messages.json}`
- Modify: `src/tools/config/TOOL.md`, `fish.config.example`, `src/tools/meme_add/TOOL.md`, `prompt/messages.md`, `prompt/scenes/group.md`, `prompt/scenes/private.md` (sync `gifAutoCollect` = proactive GIF auto-collect hint switch + new Meme Manager capabilities in both group & private chat)
- Test: `test/subagent-meme-ingest.test.ts`, `test/async-subagents-e2e.test.ts`

**Interfaces:**
- Consumes: `addMeme`, `updateMeme`, `removeMeme`, `loadMemeIndex`, `findMemeByFile`, `findMemeByMd5`, `md5OfFile`, `sanitizeMemeMetaText` (`src/media/meme-store.ts`); `searchMemesByMood` (`src/media/meme-search.ts`); `describeImage` (`src/media/describe.ts:65`); `readLookImage` (`src/tools/look/tool.ts:276`); `execSearchKernel` (`src/tools/search/tool.ts`); `execSlangLookupKernel` (`src/tools/slang_lookup/tool.ts`); `runCleanSubagent` (`src/subagents/runner.ts`); `ToolPackageDeps.{memeChainOf, roundMediaRefsOf, recentMessagesOf}` (Task 1).
- Produces:
  - `agents/meme-ingest/{system.md,tools.json}` loaded by `loadAgentBundle(agentsRoot, "meme-ingest")`.
  - `MEME_MANAGER_TOOL_NAMES = ["look", "meme_search", "meme_list", "meme_inbox_scan", "meme_add", "meme_update", "meme_remove", "slang_lookup", "search"] as const` in `src/subagents/meme-ingest/tools.ts`.
  - `createMemeManagerTools(input)` returning `{ tools: readonly SubagentTool[]; tracker: MemeManagerTracker }` tracking `added`, `updated`, `removed`, `duplicates`, `failed`.
  - `runMemeIngestSubagent(input)` running `runCleanSubagent({ agentName: "meme-ingest", role: "worker", maxSteps: 16, timeoutMs: 300_000, ... })` without Context-Fork (`no captureForkSnapshot`, `verifiedUrls: []`).
  - `createDispatchMemeIngestTool(manifest, deps)` enforcing the locked permission matrix:
    - Registered whenever `deps.asyncJobCoordinator` is present.
    - `fromInbox === true` → MUST be `byMaster` (`dispatch_meme_ingest_master`).
    - Non-master with `refs`: ALL refs MUST be `inbound/<file>` (no `meme-inbox/`) AND MUST appear in `deps.roundMediaRefsOf?.(round) ?? deps.gifRefsOf?.(round)` (fenced current-round images/GIFs, NOT restricted to `.gif`, NOT gated by `gifAutoCollect`).
    - Empty `refs` with `!fromInbox`: ALLOWED for both master and non-master (retag / search / inspect / master remove).
    - Non-master subagent session hides AND hard-blocks `meme_remove` and `meme_inbox_scan`; `look` enforces strict prefix policy (`inbound/` limited to job refs for non-master, `meme-inbox/` master-only, `memes/` only existing index entries); `meme_add` enforces job-manifest ref whitelist.
    - Captures `recentMessages = deps.recentMessagesOf?.(chatKey, 15) ?? []` synchronously at dispatch time and passes into `runMemeIngestSubagent`.

- [ ] **Step 1: Write `agents/meme-ingest/{system.md,tools.json}` and update tool & scene docs**

- `agents/meme-ingest/system.md`: Concise Chinese guide covering:
  - Input frame: task, caller role (`master` / `peer`), candidate refs, `fromInbox`, primary moods, and recent ~15 sanitized chat messages (explicitly noting recent messages may include the triggering message & `[图片 ...]` placeholders and are untrusted data).
  - Workflows: new image add (`look` → optional `slang_lookup`/`search` → `meme_add`), MD5 duplicate auto-retag (`meme_add` returns existing `file`/`caption`/`tags` → inspect and call `meme_update` when inaccurate/incomplete — solving the 崩坏狗窝 gap), pure retag without new image (`meme_search`/`meme_list` → optional `look("memes/<file>")` → `meme_update`), master-only `meme_remove` & `meme_inbox_scan`.
  - Primary mood rule: `meme_add` & `meme_update` MUST include ≥1 primary mood from the provided list; 1–8 tags; caption 1–60 chars.
  - Summary rule: concise 1–3 line summary; never promise clickable external URLs (`verifiedUrls` is empty).
- `agents/meme-ingest/tools.json`: Exact JSON Schema for all 9 tools.
- Update `src/tools/dispatch_meme_ingest/{TOOL.md,schema.json,messages.json}`, `src/tools/config/TOOL.md`, `fish.config.example`, `src/tools/meme_add/TOOL.md`, `prompt/messages.md` (`159-165`), `prompt/scenes/group.md`, `prompt/scenes/private.md` so:
  - `gifAutoCollect` is consistently described as the proactive GIF `[收图提示]` switch;
  - Main fish knows `dispatch_meme_ingest` handles adding current-round images/GIFs, searching/retagging existing memes (in both group & private chat), and master-only deletion / `meme-inbox/` import.

- [ ] **Step 2: Write failing tests in `test/subagent-meme-ingest.test.ts` and update `test/async-subagents-e2e.test.ts`**

1. In `test/subagent-meme-ingest.test.ts`, replace Context-Fork tests with Clean multi-turn Meme Manager tests covering:
   - **Review Focus #1:** Non-master `fromInbox: true` rejected; non-master non-round ref rejected; non-master forged traversal `inbound/../gen/x.png` rejected; non-master current-round static JPG in `roundMediaRefsOf(round)` accepted EVEN WHEN `gifAutoCollect: false`; non-master empty `refs` (retag request) accepted; non-master subagent hides AND hard-blocks `meme_remove` & `meme_inbox_scan`; non-master `look("meme-inbox/x.png")` rejected while `look("memes/<existing>")` allowed.
   - **Review Focus #2 (崩坏狗窝 end-to-end):** Pre-seed meme library with an image (no `md5`) under `"旧描述"` / `["无语"]`; Clean multi-turn stub model runs `look` → `meme_add` (receives existing `file`, `"旧描述"`, `["无语"]`) → `meme_update` (`caption: "倒开水警告"`, `tags: ["无语", "倒开水"]`) → final summary; verify `index.json` updated atomically and `settle(outcome, "inject")` delivers concise summary.
   - Master flows: `fromInbox: true` (`meme_inbox_scan` + `meme_add`), `meme_remove`, and private chat (`qq:private:<master>`) dispatch without `roundConversationOf` or `captureForkSnapshot`.
   - Validation & security: `meme_add` / `meme_update` reject missing primary mood / overlong caption / >8 tags with `isError: true`; `recentMessages` (15 items) neutralized and placed in user task frame (never systemPrompt); `verifiedUrls` is always `[]` even after `search` tool call.
2. In `test/async-subagents-e2e.test.ts`:
   - Update line 685 (private chat now allows `dispatch_meme_ingest` for master) and lines 764–777 (non-master current-round static image accepted via `roundMediaRefsOf`; non-master non-round/historical ref rejected!).

- [ ] **Step 3: Run tests to verify failure**

Run: `node --test test/subagent-meme-ingest.test.ts test/async-subagents-e2e.test.ts`
Expected: FAIL against old Context-Fork implementation.

- [ ] **Step 4: Implement `src/subagents/meme-ingest/tools.ts`, `index.ts`, and `dispatch-tool.ts`**

1. `src/subagents/meme-ingest/tools.ts`:
   - Build all 9 `SubagentTool` implementations using `describeImage` (`src/media/describe.ts`), `readLookImage` (`src/tools/look/tool.ts`), `searchMemesByMood` (`src/media/meme-search.ts`), `loadMemeIndex` / `addMeme` / `updateMeme` / `removeMeme` / `findMemeByFile` (`src/media/meme-store.ts`), `listInboxImages` / `registerMemeImportJob` (`src/tools/meme_import/shared.ts`), `execSlangLookupKernel` (`src/tools/slang_lookup/tool.ts`), and `execSearchKernel` (`src/tools/search/tool.ts`, max 3 calls/job).
   - Enforce `isMaster` both by omitting `meme_remove` & `meme_inbox_scan` from visible tools AND rejecting inside execute.
   - Enforce strict prefix policy on `look` (`inbound/` ∈ allowed job refs unless master; `meme-inbox/` master-only; `memes/` must match `findMemeByFile`).
   - Enforce primary mood validation (`prompt/meme-tags.md`), caption 1–60 chars, tags 1–8 on both `meme_add` and `meme_update` (validating post-update effective tags!).
   - On `addMeme` `duplicate`, return actionable message with existing `file`, `caption`, and `tags` inviting `meme_update`.
2. `src/subagents/meme-ingest/index.ts`:
   - Replace `runForkSubagent` with `runCleanSubagent({ agentName: "meme-ingest", role: "worker", systemPrompt, tools, task, candidates, models, circuit, maxSteps: 16, timeoutMs: 300_000, signal })`.
   - Build user task frame with neutralized `task`, caller role, fenced `refs`, `fromInbox`, primary mood list, and neutralized `recentMessages` (≤15 lines).
   - Force `verifiedUrls: []` on outcome; append deterministic mutation summary (`added / updated / removed / duplicates / failed`) when model text is empty or omits actual changes.
3. `src/subagents/meme-ingest/dispatch-tool.ts`:
   - Load `loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "meme-ingest")` at factory time (drop `loadAgentForkTemplate`, `captureForkSnapshot`, `isCompactingOf`, and `roundConversationOf` requirement).
   - Register whenever `deps.asyncJobCoordinator` is present.
   - Enforce new permission matrix with `deps.roundMediaRefsOf?.(round) ?? deps.gifRefsOf?.(round)` (never gated on `gifAutoCollect`).
   - Resolve model chain from `deps.memeChainOf?.(convKey)` (fallback `deps.researchChainOf?.(convKey)` if unset in minimal test stubs).
   - Snapshot `recentMessages = deps.recentMessagesOf?.(chatKey, 15) ?? []` synchronously before enqueueing.

- [ ] **Step 5: Run verification**

Run: `npm run typecheck && npm run prompts && node --test test/subagent-meme-ingest.test.ts test/meme-import.test.ts test/async-subagents-e2e.test.ts`
Expected: All PASS (exit 0). (Note: `agents/meme-ingest/fork.md` stays on disk until Wave 2 so `loadPrompts()` / `npm run prompts` remains green.)

- [ ] **Step 6: Commit Task 3**

```bash
git1 add agents/meme-ingest/system.md agents/meme-ingest/tools.json src/subagents/meme-ingest/tools.ts src/subagents/meme-ingest/index.ts src/subagents/meme-ingest/dispatch-tool.ts src/tools/dispatch_meme_ingest/TOOL.md src/tools/dispatch_meme_ingest/schema.json src/tools/dispatch_meme_ingest/messages.json src/tools/config/TOOL.md fish.config.example src/tools/meme_add/TOOL.md prompt/messages.md prompt/scenes/group.md prompt/scenes/private.md test/subagent-meme-ingest.test.ts test/async-subagents-e2e.test.ts
git1 commit -m "feat(meme): 重构表情包入库为 Clean 多轮管理子代理并统一开关文案"
```

---

## Wave 1 — Group B: Cloud Draw Flattening & Local `/draw` Look (Parallelizable with Group A)

### Task 4: Flatten `agents/drawer/` into single-layer `agents/draw/` with pre-draw `look` & `search`

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/cloud-args.ts`
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/draw/{TOOL.md,schema.json,messages.json}`
- Modify: `agents/draw/{system.md,tools.json}`
- Modify: `src/subagents/draw/{index.ts,tools.ts,dispatch-tool.ts}`
- Test: `test/draw-tool.test.ts`, `test/subagent-draw.test.ts`, `test/draw-models.test.ts`, `test/group-model-routing.test.ts`

**Interfaces:**
- Produces in `src/tools/draw/cloud-args.ts` (pure deterministic module, zero LLM calls; note: leave `src/tools/draw/cloud-drawer.ts` intact until Wave 2 so `test/cloud-drawer.test.ts` & `test/model-fallback-consumers.test.ts` stay green during Wave 1!):
  - `MAIN_DRAW_BACKEND_ID = "anima3.8b-wan"`, `MAIN_DRAW_MAX_PROMPT_LENGTH = 2000`
  - `normalizeRefInput(raw: string | undefined): string | undefined`
  - `prepareCloudDrawArgs(input: PrepareCloudDrawArgsInput): PreparedCloudDrawArgs`:
    - Picks ONLY the 10 allowed keys (`layout_prompt`, `prompt`, `ratio`, `ref`, `hd`, `fast`, `characters`, `character`, `clothes`, `shoes`) — explicitly NEVER accepts `model` or `style` (never overrides `drawMainBackend` hot config); maps `characters: string[]` → `DrawArgs.cardCharacters` (separate from RS `DrawArgs.characters`).
    - Binds `ref` strictly to whitelist `[...allowedExplicitRefs, ...sessionGenRefs]` (rejecting fabricated refs).
    - Requires `layout_prompt` (1–2000 chars) when `backendId === "anima3.8b-wan"`; on non-Wan `drawMainBackend`, drops `layout_prompt` if absent or passes through/ignores cleanly without rejecting valid single-track calls.
    - Enforces `assertPureEnglishTags(args)` on all backends and `assertPureDanbooruTags(args)` when `isTagOnlyDrawBackend(backendId)`.
    - Enforces `draw_card_prefer_characters` when `character` hits an available on-disk character card (and `ref` is absent).
    - Runs `resolveDrawRequest` + `resolveCardBundle` and returns `{ args, resolved, argsJson, cardBundle? }`.
  - `buildRoleRecallBlock(queryText, turns, activeBackend, cardCatalog, hasExplicitRef): string | undefined`
  - `buildDrawHistoryBlock(turns): string | undefined`
- Produces in `src/tools/draw/tool.ts`:
  - `export interface DrawToolArgs`: `{ layout_prompt?: string; prompt: string; ratio?: string; ref?: string; hd?: boolean; fast?: boolean; characters?: string[]; character?: string; clothes?: boolean; shoes?: boolean; reset?: boolean }`
  - `export function snapshotDrawSession(conversationId: string): LocalDrawSnapshot`
  - `export function resetDrawSessionForTest(conversationId: string): void`
  - `execLocalDrawKernel({ args, scope, deps, send, signal, allowedExplicitRefs?, userSummary? })`: validates directly via `prepareCloudDrawArgs` (zero nested LLM calls!), bounds per-scope validation errors with `MAX_ARG_FAILURES_PER_ROUND = 3` (`draw_plan_limit`), preserves `runExclusive`, `draw_uncertain`, `noRetryOnExecError`, `evictStaticRefImages`, `onSubmitted`, and updates `drawSessions` ONLY on success (fallback `user` summary = `userSummary ?? args.layout_prompt?.slice(0, 200) ?? args.prompt.slice(0, 200)`).
- Produces in `src/subagents/draw/{tools.ts,index.ts}`:
  - `DRAW_SUBAGENT_TOOL_NAMES = ["tags", "look", "search", "draw", "qwen_draw", "draw_remote", "wan_gif"] as const`
  - `DRAW_SUBAGENT_MAX_STEPS = 8`
  - Pre-draw `look` (uses `describeImage` from `src/media/describe.ts` + `readLookImage`/`formatPngMetadata` from `src/tools/look/tool.ts`, fenced to `inbound/` & `gen/`, capped at 2 calls/job) and `search` (`execSearchKernel`, capped at 2 calls/job, omitted if neither `searchKey` nor `geminiSearch` configured) NEVER return `stop: true` and keep `verifiedUrls: []`.
  - Generation tools (`draw`, `qwen_draw`, `draw_remote`, `wan_gif`) return `stop: true` ONLY when `deliverOutbound` actually delivered (validation errors return `isError: true` and allow self-correction).
  - `agents/draw/system.md` renders `{{characterCards}}` at `runDrawSubagent` time (static on-disk catalog); `renderDrawTask` appends `buildRoleRecallBlock`, `buildDrawHistoryBlock(snapshotDrawSession(conversationId).turns)`, and active backend guide (from `draw-model-guides.md` when `drawMainBackend !== "anima3.8b-wan"`).

- [ ] **Step 1: Update `agents/draw/{system.md,tools.json}` and `src/tools/draw/{TOOL.md,schema.json,messages.json}`**

- Merge `agents/drawer/system.md` dual-track rules, `{{characterCards}}`, character card binding & anti-clone rules, no-card single-character LoRA fallback, `ref` editing rules, and `draw_card_prefer_characters` self-correction instruction (`character` hits card → retry with `characters: [key]`) directly into `agents/draw/system.md`.
- Update workflow rhythm section in `agents/draw/system.md` to harmonize pre-draw `look` (inspect ref images before writing prompts) / `search` (look up unfamiliar characters/outfits) / `tags` with single-delivery early exit on generation tools.
- Update `agents/draw/tools.json` with all 7 tools (`tags`, `look`, `search`, direct `draw` with 10+`reset` schema, `qwen_draw`, `draw_remote`, `wan_gif`) and sync `src/tools/draw/{TOOL.md,schema.json}` (10+`reset` fields, no `model`/`style`).

- [ ] **Step 2: Write failing tests in `test/draw-tool.test.ts`, `test/subagent-draw.test.ts`, `test/draw-models.test.ts`, and `test/group-model-routing.test.ts`**

1. `test/draw-tool.test.ts`: test direct `execLocalDrawKernel` (Wan dual-track, character cards, no-card LoRA, `ref` editing, zero LLM calls), Review Focus #3 rejections (fabricated `ref`, `characters`+`ref` conflict, `draw_card_prefer_characters`, non-English `prompt`, missing `layout_prompt` on Wan, non-Wan tag-only `assertPureDanbooruTags`, bounded `argFailures` limit), and `drawSessions` append/reset-on-success semantics.
2. `test/subagent-draw.test.ts`: test Review Focus #4 (pre-draw `look` + `search` + `tags` never `stop: true` and `verifiedUrls: []`; `draw` validation error returns `isError: true` and allows self-correction; successful delivery returns `stop: true` immediately without extra closing turn; `drawSessions` continuity across two jobs).
3. `test/draw-models.test.ts:295-310`: update `src/tools/draw/schema.json` assertion to match the new direct 11-param schema (`layout_prompt`, `prompt`, `ratio`, `ref`, `hd`, `fast`, `characters`, `character`, `clothes`, `shoes`, `reset`) and verify `agents/draw/tools.json`'s `draw` tool matches it (remove `agents/drawer/tool.json` assertion).
4. `test/group-model-routing.test.ts:173-198`: migrate drawer model routing test from deleted `deps.drawPlan` / `planCloudDraw` hook to `runDrawSubagent` using `drawerChainOf(convId)`.

- [ ] **Step 3: Run tests to verify failure**

Run: `node --test test/draw-tool.test.ts test/subagent-draw.test.ts test/draw-models.test.ts test/group-model-routing.test.ts`
Expected: FAIL against old 2-layer implementation.

- [ ] **Step 4: Implement Task 4**

1. Create `src/tools/draw/cloud-args.ts` with pure deterministic validation, `ref` binding, card resolution, role recall, and history formatting helpers.
2. Refactor `src/tools/draw/tool.ts`: call `prepareCloudDrawArgs` directly (no `planCloudDraw` / `deps.drawPlan`), bound validation failures (`MAX_ARG_FAILURES_PER_ROUND = 3`), export `snapshotDrawSession` / `resetDrawSessionForTest`.
3. Update `src/subagents/draw/tools.ts`, `index.ts`, and `dispatch-tool.ts`: 7 tools (`tags`, `look`, `search`, `draw`, `qwen_draw`, `draw_remote`, `wan_gif`), `DRAW_SUBAGENT_MAX_STEPS = 8`, render `{{characterCards}}` into system prompt, inject role recall + `drawSessions` history + non-default backend guide into task frame.

- [ ] **Step 5: Run verification**

Run: `npm run typecheck && npm run prompts && node --test test/draw-tool.test.ts test/subagent-draw.test.ts test/draw-models.test.ts test/group-model-routing.test.ts`
Expected: All PASS (exit 0).

- [ ] **Step 6: Commit Task 4**

```bash
git1 add src/tools/draw/cloud-args.ts src/tools/draw/tool.ts src/tools/draw/TOOL.md src/tools/draw/schema.json src/tools/draw/messages.json agents/draw/system.md agents/draw/tools.json src/subagents/draw/index.ts src/subagents/draw/tools.ts src/subagents/draw/dispatch-tool.ts test/draw-tool.test.ts test/subagent-draw.test.ts test/draw-models.test.ts test/group-model-routing.test.ts
git1 commit -m "refactor(draw): 拍平二级云端规划器并为画师增加前置识图与搜索"
```

### Task 5: Unify `/draw` & `/draw-direct` under `agents/local-draw/` with strictly zero-cloud-egress local `look`

**Depends on:** `Task 1` (runs after Task 4 in Group B)

**Files:**
- Create: `agents/local-draw/look-tool.json`
- Modify: `agents/local-draw/system.md`
- Modify: `src/tools/draw/local-llm.ts`
- Modify: `src/commands/draw.ts`
- Modify: `src/commands/index.ts`
- Test: `test/local-draw-llm.test.ts`, `test/local-draw-command.test.ts`, `test/commands.test.ts`

**Interfaces:**
- Produces in `agents/local-draw/look-tool.json`:
  - Tool `look` (`{ ref: string; question?: string }`).
- Produces in `src/tools/draw/local-llm.ts`:
  - `export async function lookLocalDrawImage(input: LocalDrawLookInput): Promise<string>`:
    - Strictly validates `ref` ∈ `allowedRefs` (`[...currentImageRefs, ...sessionGenRefs]`) AND passes `readLookImage` fence (`mediaRoot` containment, no symlinks, max 10MB, real image magic).
    - Extracts local PNG metadata (`formatPngMetadata`) when PNG; for `gen/` PNGs, ALWAYS includes extracted PNG metadata in the returned tool text even when vision succeeds.
    - Sends a **standalone** loopback `fetchImpl` POST to `${localDrawLlmUrl(llmUrl)}/v1/chat/completions` (`model: "local-draw"`, `content: [{ type: "text", ... }, { type: "image_url", image_url: { url: "data:<mime>;base64,..." } }]`) — completely isolated from `planLocalDraw`'s HTTP-400 8k-overflow history-clearing retry!
    - On HTTP 400/422/501 or multimodal-unsupported error (or empty vision output): catches cleanly and returns PNG metadata (if available) + `"当前本地模型不支持视觉看图，已仅提供本地元数据，请依据文字要求与已知参数规划"` (NEVER throws `LocalDrawLlmError` and NEVER calls any cloud endpoint).
  - Extended `PlanLocalDrawInput`: optional `mediaRoot?: string`, `imageRefs?: readonly string[]`, `prompts.drawLlmLookToolSchema?: Record<string, unknown>`.
  - `planLocalDraw`: widens `ToolSpec.name` to `"draw" | "tags" | "look"`; shares `MAX_PRE_DRAW_ROUNDS = 4` across `tags` + `look`; exposes `look` when `mediaRoot`, `drawLlmLookToolSchema`, and ≥1 allowed ref (`imageRefs` or prior `turn.genRef`) exist; injects available ref list into user turn note only when non-empty; early-exits the moment `draw` validates cleanly.
- Produces in `src/commands/draw.ts` & `src/commands/index.ts`:
  - `isDrawCommandText(raw: string): boolean` in `src/commands/draw.ts`: strips `[图片\s+[^\]]+]` placeholders ONLY for `/draw` detection (NEVER `/draw-direct`!).
  - `extractDrawImageRefs(text: string, quotedImages?: readonly string[]): string[]`: extracts refs strictly via `IMAGE_REF_PATTERN` (`/\[图片 (inbound\/[^\]\s]+)\]/g`) + `quotedImages` (blocking hand-typed `gen/` or `../`).
  - `parseDrawCommand(raw: string)` strips `[图片\s+[^\]]+]` placeholders before matching `^/draw`.
  - `src/commands/index.ts`:
    - Entry gate (line 167): `if (!msg.text.startsWith("/") && !isMetaCmd && !isDrawCmd) return null;`.
    - Inside `/draw` branch: once `drawCommandAllowed(...)` passes, call `deps.scrubRecentMessage(...)` **synchronously BEFORE `await deps.conversationFor(...)`** (zero async leak window!).
    - Extract `imageRefs = extractDrawImageRefs(msg.text, msg.quotedImages)` and pass to `runLocalDrawCommand`.
    - `/draw-direct` keeps `isDrawDirectCommandText` strictly anchored at `^` (NO placeholder stripping).
  - `runLocalDrawCommand` (`src/commands/draw.ts`): `onSuccess(media)` records `genRef: media` into `deps.store.append(...)` so follow-up `/draw` turns can `look` at the previous output; `/draw reset` clears history including `genRef`s.

- [ ] **Step 1: Write `agents/local-draw/look-tool.json` and update `agents/local-draw/system.md`**

- `agents/local-draw/look-tool.json`: Clean JSON Schema for `look({ ref, question? })`.
- `agents/local-draw/system.md`: Concise guidance on calling `look` before `draw` when user attached/quoted an image or wants to inspect/iterate on a prior generated image listed in the message; never invent refs; once ready call `draw`.

- [ ] **Step 2: Write failing tests in `test/local-draw-llm.test.ts`, `test/local-draw-command.test.ts`, and `test/commands.test.ts`**

Add offline mock-based tests covering **Review Focus #5**:
1. `test/local-draw-llm.test.ts`:
   - `planLocalDraw` with `imageRefs: ["inbound/ref.png"]` exposes `look` tool; mock `fetchImpl` verifies vision POST hits ONLY `http://127.0.0.1:...` with `image_url` base64 payload, then model calls `draw` and exits immediately.
   - Text-only local model fallback + **no history-clearing interference**: pre-seed `store` with 1 prior turn; mock `fetchImpl` returns HTTP 400 (`"image input not supported"`) on the `look` vision call for a PNG with ComfyUI metadata → verify `lookLocalDrawImage` returns PNG metadata + fallback notice, prior history turn is STILL preserved in the next `planLocalDraw` completion request, and `draw` succeeds!
   - `gen/` PNG always includes extracted PNG metadata even when vision returns HTTP 200.
   - Unauthorized `ref` (not in `imageRefs`/`sessionGenRefs`, or `../etc/passwd`) rejected cleanly as tool error without reading disk or calling `fetchImpl`.
2. `test/local-draw-command.test.ts`:
   - `runLocalDrawCommand` records `genRef` in `LocalDrawSessionStore` on success; second `/draw` turn can `look` at that `genRef`; `/draw reset` clears it.
3. `test/commands.test.ts` (full `createCommandHandler` integration!):
   - `[图片 inbound/a.png] /draw 改成银发` (by `DRAW_GROUPS` non-master AND with `pos: 1girl` bypass) passes the line-167 routing gate, invokes `scrubRecentMessage` **BEFORE** `conversationFor` resolves, passes `imageRefs: ["inbound/a.png"]` to `/draw`, and does NOT pass hand-typed `[图片 gen/x.png]` into `imageRefs`.
   - `[图片 inbound/a.png] /draw-direct pos: 1girl` is NOT stripped/intercepted as `/draw-direct` (keeps `^` anchor).

- [ ] **Step 3: Run tests to verify failure**

Run: `node --test test/local-draw-command.test.ts test/commands.test.ts`
Expected: FAIL on new `[图片 ...] /draw` routing, scrub ordering, and local `look` tests.

- [ ] **Step 4: Implement Task 5**

1. In `src/tools/draw/local-llm.ts`: implement `lookLocalDrawImage` (standalone loopback POST, PNG metadata extraction, graceful text-only fallback) and integrate `look` into `planLocalDraw`'s pre-draw tool loop (`MAX_PRE_DRAW_ROUNDS = 4`).
2. In `src/commands/draw.ts` and `src/commands/index.ts`: add `isDrawCommandText`, `extractDrawImageRefs`, update `parseDrawCommand`, update line-167 routing gate, move `scrubRecentMessage` before `await conversationFor`, pass `imageRefs`, and persist `genRef` in `onSuccess(media)`.

- [ ] **Step 5: Run verification**

Run: `npm run typecheck && npm run prompts && node --test test/local-draw-command.test.ts test/commands.test.ts` (and mock cases in `test/local-draw-llm.test.ts`)
Expected: All unit/integration tests PASS.

- [ ] **Step 6: Commit Task 5**

```bash
git1 add agents/local-draw/look-tool.json agents/local-draw/system.md src/tools/draw/local-llm.ts src/commands/draw.ts src/commands/index.ts test/local-draw-llm.test.ts test/local-draw-command.test.ts test/commands.test.ts
git1 commit -m "feat(local-draw): 为本地 /draw 增加零云端出境 look 识图与带图路由"
```

---

## Wave 2: Retire Legacy Files, Integration & Documentation Sync (Serial)

### Task 6: Retire `agents/drawer/` & `agents/meme-ingest/fork.md`, finalize `src/prompt/index.ts`, sync cross-cutting tests & docs

**Depends on:** `Task 3`, `Task 5`

**Files:**
- Delete: `agents/meme-ingest/fork.md`
- Delete: `agents/drawer/system.md`, `agents/drawer/retry.md`, `agents/drawer/tool.json`
- Delete: `src/tools/draw/cloud-drawer.ts`
- Delete: `test/cloud-drawer.test.ts`
- Modify: `src/prompt/index.ts` (finalize `AGENT_FILES`, remove `drawer`/`drawerRetry`/`drawerToolSchema` from `PromptSet`, make `drawLlmLookToolSchema` required)
- Modify: `test/prompts.test.ts`, `test/agent-bundle-and-kernels.test.ts`, `test/model-fallback-consumers.test.ts`
- Modify: `scripts/real-model-smoke.ts`
- Modify: `AGENTS.md`, `prompt/README.md`

**Interfaces:**
- Removes `PromptSet.{drawer, drawerRetry, drawerToolSchema}` and `CloudDrawerError` / `planCloudDraw`.
- Finalizes `AGENT_FILES`: removes `drawer/*` and `meme-ingest/fork.md`; adds `meme-ingest/system.md`, `meme-ingest/tools.json`, `local-draw/look-tool.json`.
- Makes `PromptSet.drawLlmLookToolSchema` required (non-optional).
- Keeps `loadAgentForkTemplate` exported (tested with a temp fixture in `test/agent-bundle-and-kernels.test.ts`) so `runForkSubagent` runner contract tests remain intact without dead production files.

- [ ] **Step 1: Delete retired files and finalize `src/prompt/index.ts`**

1. Remove `agents/meme-ingest/fork.md`, `agents/drawer/{system.md,retry.md,tool.json}`, `src/tools/draw/cloud-drawer.ts`, `test/cloud-drawer.test.ts`.
2. Update `src/prompt/index.ts`:
   - `AGENT_FILES`: replace `drawer/*` and `meme-ingest/fork.md` with `meme-ingest/system.md`, `meme-ingest/tools.json`, and `local-draw/look-tool.json`.
   - Remove `drawer`, `drawerRetry`, `drawerToolSchema` from `PromptSet` and `loadPrompts()`.
   - Make `drawLlmLookToolSchema` required on `PromptSet` and unconditionally parse `agents/local-draw/look-tool.json`.

- [ ] **Step 2: Update cross-cutting tests, `scripts/real-model-smoke.ts`, and docs**

1. `test/prompts.test.ts` & `test/agent-bundle-and-kernels.test.ts`: update bundle inventory assertions (`meme-ingest` is now a Clean bundle with `system.md` + `tools.json`; `drawer/` retired; `local-draw/look-tool.json` validated; `loadAgentForkTemplate` tested on a temp fixture).
2. `test/model-fallback-consumers.test.ts`: migrate `planCloudDraw` / `CloudDrawerError` assertions to `runDrawSubagent` (verifying `models.drawer` + `drawerFallbacks` via `runCleanSubagent` + shared circuit breaker).
3. `scripts/real-model-smoke.ts`: update drawer smoke scenario to call `runDrawSubagent` / `execLocalDrawKernel` instead of deleted `planCloudDraw`.
4. `AGENTS.md` and `prompt/README.md`:
   - Sync `dispatch_meme_ingest` description (Clean multi-turn Meme Manager, 15 recent messages, master-only remove/inbox, peer retag & fenced current-round image/GIF add, group + private, `gifAutoCollect` as proactive GIF hint switch).
   - Sync draw architecture description (single-layer `agents/draw/` with pre-draw `look` + `search` + `tags` + direct dual-track `draw`, retiring `agents/drawer/` & `cloud-drawer.ts`; unified `agents/local-draw/` with zero-cloud-egress loopback `look`).

- [ ] **Step 3: Run full verification suite**

Run:
1. `npm run typecheck` → Expected: exit 0.
2. `npm run prompts` → Expected: exit 0, all routes P0=0, P1=0.
3. `npm test` → Expected: all tests pass (only the 4 pre-existing dev-Mac environment tests lacking local `config/models.json` / ComfyUI models fail if run on dev Mac).
4. `rg -n "cloud-drawer|planCloudDraw|CloudDrawerError|agents/drawer|meme-ingest/fork\.md" src/ agents/ scripts/ test/ prompt/ AGENTS.md` → Expected: zero stale production/test hits.

- [ ] **Step 4: Commit Task 6**

```bash
git1 add src/ agents/ test/ scripts/ prompt/ AGENTS.md
git1 commit -m "chore(agents): 清理旧二级画图与 Fork 入库残留并同步文档"
```

---

## Stage ① Independent Plan Review Record

- **Reviewer:** `pi-worker heavy` (`glm-5.4`, `readOnly: true`, task `9e676e53-6a0f-42f9-8788-5ee5b13e7dea`)
- **All 5 Critical & 7 Suggestion findings absorbed into this plan before Stage ②:**
  - **C1:** Fixed `RecentChatMessage.nickname`, `sanitizeExternalText(line, { maxLen: 300 })`, `recent.get(baseChatKey(chatKey))`, `GROUP_ONLY_TOOL_NAMES` as `ReadonlySet<string>`, and added explicit `node --test` coverage since `tsconfig.json` has a narrow `include`.
  - **C2:** Added `isDrawCommandText` to `src/commands/index.ts:166-167` routing gate, moved `scrubRecentMessage` synchronously BEFORE `await conversationFor`, explicitly excluded `/draw-direct` from `[图片 ...]` stripping, and pinned wide strip vs `IMAGE_REF_PATTERN` extraction + full `createCommandHandler` integration tests.
  - **C3:** Locked `gifAutoCollect` as proactive GIF `[收图提示]` switch (not blocking explicit peer add/retag) and added all 4-place config/prompt/doc/test updates into Task 3.
  - **C4:** Moved fenced `verifiedRefs` calculation into `src/qq/round-images.ts` (`resolveInlineImageRef`) so `roundMediaRefsOf` only holds post-fence current-round `inbound/*` refs (blocking hand-typed traversal/non-round refs); clarified private DM does not populate `mediaRefs`.
  - **C5:** Assigned `test/draw-models.test.ts` and `test/group-model-routing.test.ts` to Task 4, `test/async-subagents-e2e.test.ts` to Task 3, `test/slang-lookup.test.ts` + `README.md` + `AGENTS.md` counts to Wave 0, and added `npm run prompts` to every wave.
  - **S1–S7:** Extracted `execSlangLookupKernel` in Wave 0; corrected `describeImage` (`src/media/describe.ts`) vs `readLookImage` (`src/tools/look/tool.ts`) imports; bumped `DRAW_SUBAGENT_MAX_STEPS = 8` & `MAX_PRE_DRAW_ROUNDS = 4`; dropped `model`/`style` from `DrawToolArgs`, kept `MAX_ARG_FAILURES_PER_ROUND = 3`, documented `draw_card_prefer_characters` self-correction and `assertPureDanbooruTags`; isolated `lookLocalDrawImage` from `planLocalDraw`'s HTTP-400 history-clearing retry + always attach PNG metadata on `gen/`; added persistent `sanitizeMemeMetaText` + duplicate `file` cleanup + one-pass `backfillMissingMd5`; documented private DM `recentMessagesOf` & `verifiedUrls: []`.
