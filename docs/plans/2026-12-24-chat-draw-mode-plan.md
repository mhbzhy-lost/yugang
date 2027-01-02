# Chat-Draw Mode (10s Fast Path) Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Add a minimal per-chat toggleable "Chat-Draw Mode" (`/开聊图` / `/关聊图` + `fish.config.json` `chatDraw`) where enabled group or private chats pair each main-fish text reply with a background `dispatch_draw` routed through a dedicated end-to-end ≤10s uncensored local single-stage `anima3.8b` fast path; when disabled (default), online chat and draw behavior remain 100% unchanged.

**Architecture:** Introduce a single-stage `chat` workflow (`single-chat.json`, `864×1152`, 30 steps, Stage 1 only, keeping SageAttention `901` + FBC `902` `fast` + HaDeS `101` + Role LoRA `93`, empirically measured at ~5.6s ComfyUI / ~6.2s E2E co-resident on RTX 5090 D) inside the `anima3.8b` backend. When `chatDraw` is enabled for a chat's `baseChatKey` and local draw prerequisites are ready without an in-flight draw, `submitRound` appends a short `[聊图测试模式]` user-tail hint (preserving the static system prompt and prefix cache, and stripped by `src/compact.ts`'s `HOST_TAIL_STRIP_PREFIXES`), and `dispatch_draw` diverts that chat to `runChatDrawFastPath`: a single-hop non-thinking call to the local uncensored LLM (`LOCAL_DRAW_LLM_URL`, ~0.6–1.2s warm) with automatic persona→LoRA resolution, followed by `runExclusive` + `anima3.8b` `chat` mode under a single shared 10s `AbortSignal` (with best-effort `POST /interrupt` on post-submit abort), writing the PNG to the per-chat sandbox `gen/` directory (`chatSandboxRoot(effectiveSandboxRoot(...), chatKey)/gen/`) and delivering silently on success while dropping silently (`settle(outcome, "none")`) on contention, timeout, or error.

**Tech Stack:** TypeScript (Node ESM, `--experimental-strip-types` / `node --test`, `npm run typecheck`), ComfyUI HTTP API (`DeltaMix 3.8B V8` / `anima3.8b`), local OpenAI-compatible uncensored LLM (`LOCAL_DRAW_LLM_URL`, `127.0.0.1`), `pi-durable`, `fish.config.json` hot config loader.

**Spec:** Confirmed user requirements in conversation (2026-12-24) + empirical 5090 D co-resident benchmark (`Magnitude Q4 Heretic` + `ComfyUI` @ 25.4/32.6 GiB VRAM: `864×1152` 30 steps single-stage = 0.59s LLM + 5.58s ComfyUI = 6.17s E2E; baseline 2-stage `single-fast` = 14.45s).

**Stage ① Plan Review Record:** Reviewed read-only by `pi-worker heavy` (`glm-5.4`, max thinking, 2026-12-24). All 5 Critical findings and Suggestions incorporated:
- C1 (`DrawMode` typecheck across 13 backends): `DrawCapabilities.modes` uses optional `chat?: boolean`, `MODE_LABELS` explicitly adds `chat`, and `npm run typecheck` is added to every verification gate.
- C2 (`runExclusive` already fails fast with `ComfyBusy`): removed redundant `tryRunExclusive`; reuse `runExclusive` directly.
- C3 (Guard tests): explicitly updated `test/draw-workflow-json.test.ts` (count `69` → `70`, `expectedJsonFiles`, `isChat` exclusions, `runtimeCases`), `test/draw-backends.test.ts` (`validateAnima38bTemplates` fixture), `anima3.8b/index.ts` (`validateAnima38bAccelSelfCheck`), and `test/prompts.test.ts` (mirrored `AGENT_FILES`).
- C4 (Per-chat sandbox PNG write path & `execGraph` 3-arg signature): write to `chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), chatKey)/gen/` via `ensureSubdirInRootNoFollow`, matching `src/app/emit.ts` `resolveOutboundTarget`; pinned exact 3-arg `execGraph(url, graph, opts)`.
- Suggestions adopted: best-effort `POST /interrupt` on post-submit abort; `[聊图测试模式]` added to `HOST_TAIL_STRIP_PREFIXES` in `src/compact.ts`; readiness + no-inflight gate on user-tail hint; `draw_dispatch_chat_accepted` placed in `src/tools/dispatch_draw/messages.json`; explicit `"none"` passed to every `handle.settle` branch in chat-draw mode; coordinator timeout given enough headroom (`chatDrawTimeoutMs + 5000`) for post-ComfyUI PNG write + outbound delivery.

## Global Constraints

- **Toggle-off zero impact:** `chatDraw` defaults to `{ enabledChats: [] }` (all chats off). When off for a chat, `submitRound` injects no chat-draw hint, `dispatch_draw` uses the untouched `agents/draw` pipeline, and existing `anima3.8b` templates / `/draw` / `dispatch_draw` behavior are unchanged.
- **10s E2E hard cap:** The entire chat-draw generation pipeline (single-hop local LLM + ComfyUI submission/execution/download) shares a single `10_000` ms (`CHAT_DRAW_TIMEOUT_MS`) `AbortSignal` deadline. On busy lock, timeout, or any failure, abort/skip silently (sending best-effort `POST /interrupt` if already submitted to ComfyUI) and explicitly call `handle.settle(outcome, "none")` (never inject error rounds into the main fish, never send error messages to chat).
- **Uncensored local-only path:** Chat-draw planning MUST go exclusively through loopback `LOCAL_DRAW_LLM_URL` (`127.0.0.1` via `localDrawLlmUrl`), with `enableThinking: false` and a single attempt (no retry loop, no `tags`/`look` multi-turn loop); image generation MUST use pure-local `anima3.8b` (`mode: "chat"`), never cloud Wan 2.7 (`anima3.8b-wan`) or `draw_remote`.
- **Prompt & AGENTS.md contracts:** Zero model-visible prompts embedded in `src/` — LLM prompt text lives in `agents/local-draw/chat-system.md` / `chat-tool.json` (registered in both `src/prompt/index.ts` and `test/prompts.test.ts` `AGENT_FILES`), tool-specific receipt `draw_dispatch_chat_accepted` lives in `src/tools/dispatch_draw/messages.json`, and command/hint keys live in `prompt/messages.md` (all referenced via literal `messages["..."]` for dead-key scanning). Do not modify static system prompts (`prompt/runtime.md`, `prompt/personas/*`, `prompt/scenes/*`). Keep `src/index.ts` registration-only and `src/harness.ts` assembly-only.
- **Config 4-place sync:** Adding `chatDraw` must update `src/fish-config.ts`, `src/tools/config/tool.ts` (`OBJECT_CONFIG_FIELDS`), `src/tools/config/TOOL.md`, and `fish.config.example` together.
- **Verification gates:** Every prompt/message change must pass `npm run prompts`; TypeScript changes must pass `npm run typecheck`; final and per-task verification must pass `npm test`. Git commits follow `type(scope): 中文祈使句` (prefer `git1`, fallback `git`).
- **Keep it minimal:** No cross-turn scene continuity store, no cooldown subsystem, no automatic host-side draw trigger outside main fish's `dispatch_draw`.

## Review Focus

1. **Toggle-off zero regression:** With `chatDraw.enabledChats` empty or containing only another chat, `dispatch_draw` routes to `agents/draw` and `submitRound` emits zero chat-draw tail text — verified in Task 4 and Task 5.
2. **Shared 10s E2E deadline (not 10s + 10s) + `/interrupt`:** When local LLM consumes 7s and ComfyUI takes 5s, the shared `AbortSignal` fires at 10s, aborts ComfyUI, fires best-effort `POST /interrupt`, and settles explicitly with `"none"` and zero failure injection — verified in Task 4.
3. **GPU lock contention (`runExclusive`):** When another draw holds the ComfyUI exclusive lock, `runChatDrawFastPath` immediately hits `ComfyBusy` without blocking or queueing, and settles explicitly with `"none"` — verified in Task 4.
4. **Unmapped persona & hallucinated character key:** `默认` / `长征机` omit `character` cleanly; if the local LLM outputs an unknown `character` string, `planLocalChatDraw` drops it and still builds a valid `anima3.8b` `chat` graph instead of failing — verified in Task 3.
5. **Master-only command, cross-chat isolation & compact tail stripping:** Non-master sending `/开聊图` or `/关聊图` is silently ignored by `commands/index.ts`; enabling for `qq:private:<master>` or `qq:group:<A>` uses exact `baseChatKey` match (stripping `#persona`) and never leaks into other groups or friend private chats; `stripHostRecallTail` strips `[聊图测试模式]` so summaries are never polluted — verified in Task 2 and Task 5.

## File Structure

- **Task 1 (`anima3.8b` single-stage `chat` workflow):**
  - Create: `src/tools/draw/backends/anima3.8b/single-chat.json`
  - Modify: `src/tools/draw/backends/types.ts`, `src/tools/draw/prepare.ts`, `src/tools/draw/backends/anima3.8b/index.ts`, `test/draw-backends.test.ts`, `test/draw-workflow-json.test.ts`
- **Task 2 (`chatDraw` hot config + atomic toggle helper):**
  - Modify: `src/fish-config.ts`, `src/tools/config/tool.ts`, `src/tools/config/TOOL.md`, `fish.config.example`
  - Create: `test/chat-draw-config.test.ts`
- **Task 3 (Persona→LoRA mapping + single-hop uncensored local planner):**
  - Create: `agents/local-draw/chat-system.md`, `agents/local-draw/chat-tool.json`, `src/tools/draw/persona-role.ts`, `test/chat-draw-planner.test.ts`
  - Modify: `src/prompt/index.ts`, `test/prompts.test.ts`, `src/tools/draw/local-llm.ts`
- **Task 4 (`dispatch_draw` 10s chat-draw fast path):**
  - Create: `src/subagents/draw/chat-fast-path.ts`, `test/chat-draw-fast-path.test.ts`
  - Modify: `src/subagents/draw/dispatch-tool.ts`, `src/tools/dispatch_draw/messages.json`
- **Task 5 (`/开聊图`/`/关聊图` commands + `submitRound` tail hint + compact strip + runtime wiring):**
  - Modify: `prompt/messages.md`, `src/compact.ts`, `src/commands/admin.ts`, `src/commands/help.ts`, `src/app/rounds.ts`, `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/boot.ts`, `src/app/runtime.ts`, `src/inbound/pipeline.ts`
  - Create: `test/chat-draw-integration.test.ts`

*(Parallelization note: Tasks 1 and 2 have completely disjoint file ownership and no mutual dependency; Task 3 depends on Task 1; Task 4 depends on Tasks 1, 2, 3; Task 5 depends on Tasks 2 and 4.)*

---

### Task 1: `anima3.8b` Single-Stage `chat` Workflow (`single-chat.json`)

**Depends on:** `none`

**Files:**
- Create: `src/tools/draw/backends/anima3.8b/single-chat.json`
- Modify: `src/tools/draw/backends/types.ts:1-60`
- Modify: `src/tools/draw/prepare.ts:95-110`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts:1-622`
- Modify: `test/draw-backends.test.ts:145-185`, `test/draw-workflow-json.test.ts:35-55,190-335`

**Interfaces:**
- Consumes: existing `anima-primitives.ts` (`fitFastBaseSize`, `createAnimaLoraNode`, `insertRoleAfterSubjectCount`, `renderPromptTemplate`, `renderNegativeTemplate`), `FBCACHE_PROFILES.fast`, `FAST_TARGET_PIXELS` (`864 * 1152`).
- Produces:
  - `DrawMode` in `src/tools/draw/backends/types.ts` extended with `"chat"` (`"single" | "fast" | "chat" | "ref" | "multi"`).
  - `DrawCapabilities.modes`: `Readonly<Record<Exclude<DrawMode, "chat">, boolean> & { readonly chat?: boolean }>` (only `anima3.8b` sets `chat: true`; all other 13 backends stay typecheck-clean without modification).
  - `anima38bBackend.buildGraph({ mode: "chat", fast: true, ... })` returning `{ graph, outputNode: "9", outputType: "temp", deadline: 10_000, workingVariant: "draw_fast", stageNodes: undefined }`.

- [ ] **Step 1: Write failing tests in `test/draw-backends.test.ts` and update `test/draw-workflow-json.test.ts` expectations**

1. In `test/draw-backends.test.ts`:
   - Update `validateAnima38bTemplates` fixture bundle (around L149-161) to include `singleChat: load("single-chat.json")` and add tampering assertions (bad node class on `"7"` or injecting Stage 2a `"72"` throws `/contract mismatch/`).
   - Add a dedicated test verifying:
     - `anima38bBackend.capabilities.modes.chat === true` and other backends have `capabilities.modes.chat !== true`.
     - `anima38bBackend.buildGraph({ mode: "chat", fast: true, prompt: "1girl, smile", width: 1200, height: 1600, hd: false, role: { inject: "aigirls, aigirls（deepseek）, blue hair", lora: { file: "aigrilsV1.0.safetensors", weight: 0.8 } } })` produces `outputNode === "9"`, `outputType === "temp"`, `deadline === 10_000`, `stageNodes === undefined`, `graph["9"].inputs.images` deep-equals `["43", 0]`, Stage 2a nodes `70/71/72/73/90/91/92` all `undefined`, `graph["6"].inputs` is `864×1152`, `graph["7"].inputs.steps === 30`, `graph["7"].inputs.cfg === 4.5`, `graph["901"]` is `PatchSageAttention`, `graph["902"].inputs` matches `FBCACHE_PROFILES.fast`, `graph["93"]` is `AnimaLoRARemapTagLoader` with `text === "<lora:aigrilsV1.0.safetensors:0.8>"` wired to `graph["101"].inputs.model` and `graph["4"].inputs.clip` / `graph["5"].inputs.clip`.
2. In `test/draw-workflow-json.test.ts`:
   - `expectedJsonFiles` (L35-49): push `"single-chat.json"` when `modes.chat === true`.
   - Topology guards (L194-250): define `const isChat = file === "single-chat.json"`; treat `isChat` like `isFast` for no FaceDetailer (`g["213"] === undefined`), skip Stage 2a denoise assertion for `isChat` (assert `g["72"] === undefined` and `g["27"] === undefined` instead), include `isChat` in `negNodes` (`[promptTextOf(g["5"])]`) and `posNodes` (`[promptTextOf(g["4"])]`).
   - Total count assertion (L299): update `69` → `70`.
   - `runtimeCases` (L315-335): add `if (modes.chat) cases.push({ mode: "chat", fast: true, hd: false, prompt: "" })`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-workflow-json.test.ts`
Expected: FAIL (`single-chat.json` missing / `unsupported draw mode: chat`).

- [ ] **Step 3: Create `src/tools/draw/backends/anima3.8b/single-chat.json`**

Create `single-chat.json` containing the 12 Stage 1 nodes copied from `single-fast.json`:
- `"1"` `UNETLoader` (`DeltaMix 3.8B V8.safetensors`, `weight_dtype: "default"`)
- `"2"` `CLIPLoader` (`qwen_3_06b_base.safetensors`, `type: "stable_diffusion"`, `device: "default"`)
- `"3"` `VAELoader` (`qwen_image_vae.safetensors`)
- `"4"` `CLIPTextEncode` (`text: "{{PROMPT}}, anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7"`, `clip: ["2", 0]`)
- `"5"` `CLIPTextEncode` (identical negative baseline to `single-fast.json`, `clip: ["2", 0]`)
- `"6"` `EmptySD3LatentImage` (`width: 864, height: 1152, batch_size: 1`)
- `"7"` `KSampler` (`seed: 1234567, steps: 30, cfg: 4.5, sampler_name: "dpmpp_2m", scheduler: "sgm_uniform", denoise: 1, model: ["101", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0]`)
- `"43"` `VAEDecode` (`samples: ["7", 0], vae: ["3", 0]`)
- `"9"` `PreviewImage` (`images: ["43", 0]`)
- `"101"` `HaDeSAnimaAttentionGuidance` (`model: ["902", 0]`, `start_percent: 0, end_percent: 0.65`, identical custom preset to `single-fast.json`)
- `"901"` `PatchSageAttention` (`model: ["1", 0], backend: "sage"`)
- `"902"` `AnimaFirstBlockCache` (`model: ["901", 0]`, `FBCACHE_PROFILES.fast` params)

Zero Stage 2a nodes (`70/71/72/73/90/91/92`).

- [ ] **Step 4: Wire `chat` mode in `types.ts`, `prepare.ts`, and `anima3.8b/index.ts`**

1. `src/tools/draw/backends/types.ts`:
   - `export type DrawMode = "single" | "fast" | "chat" | "ref" | "multi";`
   - `DrawCapabilities.modes`: `Readonly<Record<Exclude<DrawMode, "chat">, boolean> & { readonly chat?: boolean }>`.
2. `src/tools/draw/prepare.ts`:
   - Add `chat: "聊图极速"` to `MODE_LABELS: Readonly<Record<DrawMode, string>>`.
   - Guard `if (!backend.capabilities.modes[mode])` works seamlessly with optional `chat?: boolean`.
3. `src/tools/draw/backends/anima3.8b/index.ts`:
   - Load `SINGLE_CHAT_TEMPLATE` from `./single-chat.json`, define `SINGLE_CHAT_CONTRACT` (the 12 nodes above).
   - Add `singleChat: Graph` to `Anima38bTemplates` and `validateAnima38bTemplates` (defaulting `singleChat: SINGLE_CHAT_TEMPLATE`, validating `SINGLE_CHAT_CONTRACT`, `unet_name`, `validateAnima38bAccelInvariants`, and asserting `templates.singleChat["72"] === undefined`).
   - Add `{ mode: "chat", fast: true, hd: false }` expecting `FBCACHE_PROFILES.fast` to `validateAnima38bAccelSelfCheck` (L461-488).
   - Implement `buildChatGraph(args: DirectBuildInput): Graph`: clone `SINGLE_CHAT_TEMPLATE`, apply `modelFile`, optional `role.lora` on node `"93"` (re-wiring `101.inputs.model`, `4.inputs.clip`, `5.inputs.clip`), `seed`, `fitFastBaseSize(baseW, baseH, FAST_TARGET_PIXELS)` on node `"6"`, and render positive (`insertRoleAfterSubjectCount` + `renderPromptTemplate`) and negative (`renderNegativeTemplate`).
   - Add `chat: true` to `anima38bBackend.capabilities.modes` and handle `request.mode === "chat"` in `buildGraph` returning `{ graph, outputNode: "9", outputType: "temp", deadline: 10_000, workingVariant: "draw_fast", stageNodes: undefined }`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm run typecheck && node --test test/draw-backends.test.ts test/draw-workflow-json.test.ts test/draw-models.test.ts`
Expected: PASS (0 TS errors, 0 test failures).

- [ ] **Step 6: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/single-chat.json src/tools/draw/backends/anima3.8b/index.ts src/tools/draw/backends/types.ts src/tools/draw/prepare.ts test/draw-backends.test.ts test/draw-workflow-json.test.ts
git1 commit -m "feat(draw): 为 anima3.8b 增加单阶段极速 chat 出图模式"
```

---

### Task 2: `chatDraw` Hot Config Field & Atomic Persist Helper

**Depends on:** `none`

**Files:**
- Modify: `src/fish-config.ts`
- Modify: `src/tools/config/tool.ts:65-80`
- Modify: `src/tools/config/TOOL.md`
- Modify: `fish.config.example`
- Create: `test/chat-draw-config.test.ts`

**Interfaces:**
- Consumes: `baseChatKey`, `parseChatAddress` from `src/channel/address.ts`.
- Produces (exported from `src/fish-config.ts`):
  - `export interface ChatDrawConfig { readonly enabledChats: readonly string[] }`
  - `export const CHAT_DRAW_DEFAULTS: ChatDrawConfig` (`{ enabledChats: [] }`)
  - `FishConfig.chatDraw: ChatDrawConfig`
  - `export function isChatDrawEnabled(config: ChatDrawConfig | undefined, chatKey: string | undefined): boolean`
  - `export function setChatDrawEnabledInConfig(filePath: string, chatKey: string, enabled: boolean): ChatDrawConfig`

- [ ] **Step 1: Write failing tests in `test/chat-draw-config.test.ts`**

Test cases:
1. Default `loadFishConfig` returns `config.chatDraw` deep-equal to `{ enabledChats: [] }`.
2. Valid `chatDraw: { enabledChats: ["qq:group:123456", "qq:private:789012", "qq:group:123456"] }` parses cleanly and deduplicates to `["qq:group:123456", "qq:private:789012"]`.
3. Invalid entries (non-array `enabledChats`, malformed chatKey `"12345"`, unknown key inside `chatDraw`, credential keys like `apiKey` inside `chatDraw`) fail validation without crashing startup.
4. **Review Focus #5 (exact `baseChatKey` cross-chat isolation):** `isChatDrawEnabled({ enabledChats: ["qq:group:123456", "qq:private:789012"] }, ...)`:
   - `"qq:group:123456#鲸鱼娘"` → `true`
   - `"qq:group:999999"` → `false`
   - `"qq:private:789012#爱莉希雅"` → `true`
   - `"qq:private:111111"` (friend private chat) → `false`
   - `undefined` / `""` → `false`
5. `setChatDrawEnabledInConfig(tmpPath, "qq:group:123456#鲸鱼娘", true)` creates file on ENOENT, stores normalized `"qq:group:123456"`, preserves unrelated keys in existing `fish.config.json`, is idempotent on repeat `true`, removes on `false`, and throws without overwriting when existing file contains malformed JSON.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/chat-draw-config.test.ts`
Expected: FAIL (`isChatDrawEnabled` / `setChatDrawEnabledInConfig` not exported).

- [ ] **Step 3: Implement `chatDraw` validation, defaults, and atomic helper in `src/fish-config.ts`**

1. Define `ChatDrawConfig`, `CHAT_DRAW_DEFAULTS = Object.freeze({ enabledChats: Object.freeze([]) })`, add `chatDraw: ChatDrawConfig` to `FishConfig` and `DEFAULTS`.
2. Implement `checkChatDrawBlock(raw: unknown): FieldCheck`:
   - Plain object only; reject credential-like keys (`apiKey`/`key`/`token`/`secret`/`access`/`refresh`, matching existing soft-block security guards) and unknown keys beyond `enabledChats`.
   - `enabledChats` (default `[]`) must be `string[]`; each trimmed entry must contain no `#` and satisfy `parseChatAddress(item) !== undefined`; deduplicate preserving order.
3. Register `{ name: "chatDraw", effect: "hot", check: checkChatDrawBlock }` in `FISH_CONFIG_FIELDS`.
4. Implement `isChatDrawEnabled(config, chatKey)` using `baseChatKey(chatKey)` lookup.
5. Implement `setChatDrawEnabledInConfig(filePath, chatKey, enabled)`:
   - Normalize `normalized = baseChatKey(chatKey)` and assert `parseChatAddress(normalized) !== undefined`.
   - Read existing JSON from `filePath` (`{}` on `ENOENT`; rethrow on parse error or non-object top-level).
   - Update `chatDraw.enabledChats`, re-validate via `checkChatDrawBlock`, write `JSON.stringify(next, null, 2) + "\n"` atomically via sibling temp file (`${filePath}.tmp-${process.pid}-${Date.now()}`) + `renameSync`.

- [ ] **Step 4: Sync the other 3 config contract locations**

1. `src/tools/config/tool.ts`: add `"chatDraw"` to `OBJECT_CONFIG_FIELDS`.
2. `src/tools/config/TOOL.md`: add `chatDraw` row to the controlled fields table (hot effect, `{ enabledChats: string[] }` per-chat toggle for 10s chat-draw mode).
3. `fish.config.example`: add `"chatDraw": { "enabledChats": [] }` and `"_chatDraw"` explanatory comment.

- [ ] **Step 5: Run config, prompt, and typecheck gates**

Run: `npm run typecheck && npm run prompts && node --test test/chat-draw-config.test.ts test/fish-config.test.ts test/fish-config-schema.test.ts test/config-tool.test.ts`
Expected: PASS (0 errors, 0 failures).

- [ ] **Step 6: Commit**

```bash
git1 add src/fish-config.ts src/tools/config/tool.ts src/tools/config/TOOL.md fish.config.example test/chat-draw-config.test.ts
git1 commit -m "feat(config): 增加 chatDraw 按会话热配置字段与原子切换函数"
```

---

### Task 3: Persona→LoRA Map & Single-Hop Uncensored Local Planner (`planLocalChatDraw`)

**Depends on:** `Task 1`

**Files:**
- Create: `agents/local-draw/chat-system.md`
- Create: `agents/local-draw/chat-tool.json`
- Create: `src/tools/draw/persona-role.ts`
- Modify: `src/prompt/index.ts:47-105,270-305`
- Modify: `test/prompts.test.ts:36-60`
- Modify: `src/tools/draw/local-llm.ts`
- Create: `test/chat-draw-planner.test.ts`

**Interfaces:**
- Consumes: `anima38bBackend` (`mode: "chat"` from Task 1), `resolveCharacterParts` / `CHARACTERS` from `src/tools/characters.ts`, `requestCompletion` / `extractToolArgs` / `assertPureEnglishTags` / `localDrawLlmUrl` / `assembleDrawPrompt` in `src/tools/draw/local-llm.ts` & `prepare.ts`.
- Produces:
  - `resolvePersonaDrawRole(personaName: string | undefined): { readonly persona: string; readonly characterKey?: string; readonly label?: string }` in `src/tools/draw/persona-role.ts`.
  - `PromptSet.drawChatLlm: string` and `PromptSet.drawChatToolSchema: Record<string, unknown>` in `src/prompt/index.ts`.
  - `export interface PlanLocalChatDrawInput { prompt: string; scene: "group" | "private"; persona?: string; aspectRatio?: string; llmUrl: string; prompts: Pick<PromptSet, "drawChatLlm" | "drawChatToolSchema" | "messages">; drawBackends?: ReadonlyMap<string, DrawBackend>; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal }`
  - `export interface LocalChatDrawPlanResult { readonly built: DrawBuiltGraph; readonly prompt: string; readonly description?: string; readonly character?: string; readonly ratio: DrawRatio }`
  - `export async function planLocalChatDraw(input: PlanLocalChatDrawInput): Promise<LocalChatDrawPlanResult>` in `src/tools/draw/local-llm.ts`.

- [ ] **Step 1: Write failing tests in `test/chat-draw-planner.test.ts`**

Test cases:
1. `resolvePersonaDrawRole`:
   - Maps all 7 LoRA-backed personas (`claude`→`"claude"`, `gemini`→`"gemini"`, `grok`→`"grok"`, `qwen`→`"qwen"`, `鲸鱼娘`→`"deepseek"`, `爱莉希雅`→`"elysia"`, `凯尔希`→`"kaltsit"`), and asserts every returned `characterKey` exists in `CHARACTERS`.
   - Maps `默认`, `长征机`, unknown, and `undefined` to `characterKey === undefined`.
2. `loadPrompts()` loads non-empty `drawChatLlm` and valid `drawChatToolSchema`.
3. `planLocalChatDraw` happy path (mock `fetchImpl` returning a `draw` tool call):
   - Sends POST to `http://127.0.0.1:8895/v1/chat/completions` with `chat_template_kwargs: { enable_thinking: false }`, `max_tokens: 256`, `tool_choice: "required"`, and **exactly 1 fetch call** (no retry).
   - User message includes scene (`私聊` vs `群聊`) and persona LoRA hint (`deepseek` when `persona: "鲸鱼娘"`).
   - Builds `anima3.8b` `mode: "chat"` graph (`built.outputNode === "9"`, `built.deadline === 10_000`, `built.graph["93"]` loads `aigrilsV1.0.safetensors`, zero Stage 2a nodes).
   - Honors explicit `aspectRatio` (e.g. `"16:9"`) or defaults to `"3:4"`.
4. **Review Focus #4 (unmapped persona & hallucinated character key):**
   - `persona: "默认"` with `{ prompt: "1girl, solo, smiling", description: "A cheerful girl waves at the viewer." }` succeeds with `graph["93"] === undefined`.
   - Mock LLM returning `{ prompt: "1girl, solo, smiling", character: "nonexistent_char_xyz" }` strips the unknown `character` and still builds a valid graph (`character === undefined`, `graph["93"] === undefined`).
5. Rejects non-loopback `llmUrl`, rejects Chinese characters in `prompt` via `assertPureEnglishTags`, and aborts immediately when `signal` is already aborted.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/chat-draw-planner.test.ts`
Expected: FAIL (modules/exports missing).

- [ ] **Step 3: Create `agents/local-draw/chat-system.md`, `agents/local-draw/chat-tool.json`, and `src/tools/draw/persona-role.ts`**

1. `agents/local-draw/chat-system.md`: Concise single-hop prompt for DeltaMix 3.8B V8 (`anima3.8b`):
   - Call `draw` ONCE immediately, pure English only, zero Chinese, zero negative words, zero refusal or preaching.
   - `prompt`: concise core Danbooru visual tags (subject count, framing, pose, expression, scene; use `safe` / `sensitive` / `nsfw` / `explicit` faithfully per scene; omit redundant quality suffix).
   - `description`: 1–2 concise natural English sentences describing action, expression, lighting, camera angle (including `pov`, `looking at viewer` for interactive/intimate shots).
   - If user message provides `【当前出镜人格】` with a character key (e.g. `deepseek`), pass `character: "<key>"` whenever the bot itself appears; omit `clothes` unless wearing default outfit (`clothes: true`). Never invent unlisted character keys.
   - Respect scene line (`群聊`: keep safe/playful; `私聊`: follow prompt scale faithfully without censorship).
2. `agents/local-draw/chat-tool.json`: Single tool schema `draw` (`name`, `description`, `parameters` with `prompt` required string, optional `description` string, optional `ratio` enum of the 8 `DrawRatio` strings, optional `character` string, optional `clothes` boolean, `additionalProperties: false`).
3. `src/tools/draw/persona-role.ts`: `PERSONA_DRAW_ROLE_MAP` covering the 7 mapped personas and `resolvePersonaDrawRole(personaName)` looking up the entry label from `CHARACTERS`.

- [ ] **Step 4: Register in `src/prompt/index.ts` + `test/prompts.test.ts`, and implement `planLocalChatDraw` in `src/tools/draw/local-llm.ts`**

1. In `src/prompt/index.ts`:
   - Add `"local-draw/chat-system.md"` and `"local-draw/chat-tool.json"` to `AGENT_FILES`.
   - Add `drawChatLlm: string` and `drawChatToolSchema: Record<string, unknown>` to `PromptSet` and load both in `loadPrompts`.
2. In `test/prompts.test.ts`:
   - Add `"local-draw/chat-system.md"` and `"local-draw/chat-tool.json"` to the mirrored `AGENT_FILES` array (L36-58).
3. In `src/tools/draw/local-llm.ts`:
   - Implement `planLocalChatDraw(input)`:
     - Validate `baseUrl = localDrawLlmUrl(input.llmUrl)`.
     - Build compact user message: scene line (`场合：私聊（按描述忠实表现，不做额外保守收紧）` or `场合：群聊（保持安全自然）`), optional `【当前出镜人格】` line from `resolvePersonaDrawRole(input.persona)`, optional `比例：${aspectRatio}`, and `画面：${input.prompt.trim()}`.
     - Call `requestCompletion` ONCE with `{ messages, tools: [{ name: "draw", schema: input.prompts.drawChatToolSchema }], temperature: 0.5, maxTokens: 256, enableThinking: false }` and `input.timeoutMs ?? 8000` + `input.signal`.
     - Parse tool args with `extractToolArgs`; assert non-empty `prompt` and run `assertPureEnglishTags({ prompt, description })`.
     - Resolve `anima3.8b` backend via `getDrawBackend("anima3.8b", input.drawBackends)`.
     - Validate `character`: only resolve via `resolveCharacterParts` if `typeof rawChar === "string"` matches a known key in `CHARACTERS`; otherwise strip to `undefined`.
     - Choose `ratio`: valid `input.aspectRatio` > valid tool `ratio` > `"3:4"`; look up `[width, height]` from `backend.ratioSizes[ratio]`.
     - Assemble prompt via `assembleDrawPrompt("anima3.8b", prompt, description)` and call `backend.buildGraph({ mode: "chat", fast: true, prompt: assembled, width, height, hd: false, role })`.

- [ ] **Step 5: Run tests, prompt checks, and typecheck**

Run: `npm run typecheck && npm run prompts && node --test test/chat-draw-planner.test.ts test/prompts.test.ts`
Expected: PASS (0 errors, 0 failures).

- [ ] **Step 6: Commit**

```bash
git1 add agents/local-draw/chat-system.md agents/local-draw/chat-tool.json src/tools/draw/persona-role.ts src/prompt/index.ts test/prompts.test.ts src/tools/draw/local-llm.ts test/chat-draw-planner.test.ts
git1 commit -m "feat(draw): 增加人格 LoRA 映射与本地无审查单跳聊图规划器"
```

---

### Task 4: `dispatch_draw` 10s Chat-Draw Fast Path

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Create: `src/subagents/draw/chat-fast-path.ts`
- Modify: `src/subagents/draw/dispatch-tool.ts:75-315`
- Modify: `src/tools/dispatch_draw/messages.json`
- Create: `test/chat-draw-fast-path.test.ts`

**Interfaces:**
- Consumes: `planLocalChatDraw` (Task 3), `isChatDrawEnabled` (Task 2), `ComfyBusy` / `comfyUrl` / `execGraph` / `runExclusive` (`src/tools/draw/engine.ts`), `chatSandboxRoot` / `effectiveSandboxRoot` / `ensureSubdirInRootNoFollow` (`src/channel/chat-sandbox.ts`), `DrawDeliverOutbound` (`src/subagents/draw/tools.ts`), `OutboundPayload` (`src/tools/say-shared.ts`).
- Produces:
  - `export const CHAT_DRAW_TIMEOUT_MS = 10_000` and `export async function runChatDrawFastPath(input: ChatDrawFastPathInput): Promise<ChatDrawFastPathResult>` in `src/subagents/draw/chat-fast-path.ts`.
  - Extended `DispatchDrawExtraDeps` in `src/subagents/draw/dispatch-tool.ts`:
    - `chatDrawEnabledOf?: (chatKey: string) => boolean`
    - `personaOfChat?: (chatKey: string, conversationId: string) => string | undefined`
    - `localDrawLlmUrl?: string`
    - `chatDrawTimeoutMs?: number`

- [ ] **Step 1: Write failing tests in `test/chat-draw-fast-path.test.ts`**

Test cases:
1. **Review Focus #1 (toggle-off zero regression):** With `chatDrawEnabledOf: () => false`, `dispatch_draw` runs the standard `agents/draw` path (does not call `localDrawLlmUrl`, returns `draw_dispatch_accepted`).
2. **Happy path (toggle-on + per-chat sandbox write):** With `chatDrawEnabledOf: () => true`, `dispatch_draw`:
   - Returns `manifest.messages["draw_dispatch_chat_accepted"]` synchronously.
   - Calls `planLocalChatDraw` with `scene: "private"` (for `qq:private:...`) or `"group"` (for `qq:group:...`) and resolved `persona`.
   - Executes `anima3.8b` `chat` graph via 3-arg `execGraph`, writes PNG into `<chatSandboxRoot>/gen/<ts>-<uuid>.png` (verified readable by `resolveOutboundTarget`), calls `deliverOutbound(targetConvId, [{ items: [], media: genRef, quote: false, at, key }])`, and explicitly calls `handle.settle(outcome, "none")`.
3. **Review Focus #2 (shared 10s E2E deadline + best-effort `/interrupt`):** Configure `chatDrawTimeoutMs: 120`, mock LLM taking 70ms + mock ComfyUI waiting 200ms after `onSubmitted`. Verify `execGraph`'s `signal` aborts around ~120ms total (NOT 120ms + 120ms), a best-effort `POST /interrupt` request is sent to mock ComfyUI, `deliverOutbound` is NOT called, and `coordinator.settle` is called explicitly with `"none"` (zero `"inject"` failure round).
4. **Review Focus #3 (`runExclusive` GPU lock contention):** Hold `runExclusive` open with a deferred promise, then trigger `dispatch_draw` in chat-draw mode. Verify it immediately catches `ComfyBusy`, does not queue behind the held lock, does not call `deliverOutbound`, and settles explicitly with `"none"`.
5. **Silent failure:** When local LLM returns HTTP 500 or unreachable, `runChatDrawFastPath` catches cleanly and `dispatch_draw` settles explicitly with `"none"` (zero failure injection, zero unhandled rejection).
6. **Sync unconfigured guard:** When `chatDrawEnabledOf` is true but `localDrawLlmUrl` or `comfyUrl` is missing (or `drawEnabled` is false), `dispatch_draw` throws `draw_dispatch_unavailable` synchronously without occupying an async job slot (and does NOT require `drawerChainOf`).

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/chat-draw-fast-path.test.ts`
Expected: FAIL (`chat-fast-path.ts` missing).

- [ ] **Step 3: Add `draw_dispatch_chat_accepted` in `src/tools/dispatch_draw/messages.json` and implement `src/subagents/draw/chat-fast-path.ts`**

1. In `src/tools/dispatch_draw/messages.json`, add:
   - `"draw_dispatch_chat_accepted": "已静默受理聊图极速出图（10 秒内直发成品，超时或繁忙自动跳过）；不要预告「正在画了」，继续用 say_words 自然回复即可"`
2. In `src/subagents/draw/chat-fast-path.ts`:
   - Export `CHAT_DRAW_TIMEOUT_MS = 10_000`.
   - `runChatDrawFastPath(input)` (supports optional `execGraphImpl` / `fetchImpl` test seams):
     - Computes `deadlineAt = Date.now() + timeoutMs` (`remainingMs = () => Math.max(0, deadlineAt - Date.now())`) and `combinedSignal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])`.
     - Checks `(deps.drawEnabled?.() ?? true) !== false && Boolean(deps.comfyUrl) && Boolean(input.localDrawLlmUrl)`; returns `{ status: "skipped", delivered: [], reason: "unavailable" }` if not ready.
     - Calls `planLocalChatDraw({ prompt, scene, persona, aspectRatio, llmUrl, prompts, drawBackends, fetchImpl, timeoutMs: remainingMs(), signal: combinedSignal })`.
     - Inside `runExclusive` (already fails fast with `ComfyBusy`):
       - Re-check `drawEnabled()` and `remainingMs() > 250`.
       - Track `let submitted = false;` inside `onSubmitted`.
       - Call 3-arg `execGraph(deps.comfyUrl!, planned.built.graph, { deadline: Math.min(planned.built.deadline, remainingMs()), outputNode: planned.built.outputNode, outputType: planned.built.outputType, onSubmitted: () => { submitted = true; }, stageNodes: [], signal: combinedSignal })`.
       - If `execGraph` throws and `submitted && combinedSignal.aborted`: fire best-effort `POST ${comfyUrl(deps.comfyUrl!)}/interrupt` with `AbortSignal.timeout(1500)` (swallowing any error) so ComfyUI frees the GPU promptly.
     - Verify PNG magic header (`0x89 0x50 0x4e 0x47 0x0d 0x0a 0x1a 0x0a`) and `combinedSignal` not aborted.
     - Resolve per-chat sandbox write directory:
       - `const chatRoot = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), input.chatKey);`
       - `const targetRoot = chatRoot ?? resolve(deps.mediaRoot);`
       - `const genDir = ensureSubdirInRootNoFollow(targetRoot, "gen");`
       - Write `file = "${Date.now()}-${randomUUID()}.png"` with `{ flag: "wx" }`, `genRef = "gen/${file}"`.
     - Resolve `targetConvId = (await input.resolveDeliverConversationId?.()) ?? input.deliverConversationId`, and call `await input.deliverOutbound(targetConvId, [{ items: [], media: genRef, quote: false, at: Date.now(), key: "${input.conversationId}:chat_draw:${input.jobId}" }])`.
     - Wrap entire body in `try/catch`: catch `ComfyBusy` / abort / timeout / any error and return `{ status: "skipped" | "failed", delivered: [], reason }`; never throw.

- [ ] **Step 4: Hook chat-draw branch into `src/subagents/draw/dispatch-tool.ts`**

Inside `createDispatchDrawTool`'s `execute`:
- Move `chatKey` resolution (`deps.chatKeyOf?.(convKey)` + `parseChatAddress(chatKey)` fail-closed guard) **before** `probeDrawChannels` and `drawerChainOf`.
- Compute `const isChatDraw = deps.chatDrawEnabledOf?.(chatKey) === true;`.
- If `isChatDraw`:
  - Sync check: require `deliverOutbound`, `deps.comfyUrl`, `(deps.drawEnabled?.() ?? true) !== false`, and `deps.localDrawLlmUrl` (throw `say("draw_dispatch_unavailable")` if missing; bypasses `probeDrawChannels` and `drawerChainOf`, ignores `mode` and `refs`, honors `aspectRatio`).
  - Enqueue on `coordinator` with `timeoutMs: (deps.chatDrawTimeoutMs ?? CHAT_DRAW_TIMEOUT_MS) + 5_000` (giving headroom for post-ComfyUI PNG write + outbound drain).
  - Background IIFE invokes `runChatDrawFastPath(...)`, notifies `onDrawJobSettled`, and **in EVERY branch** explicitly calls `await handle.settle(outcome, "none")` (never omitting `"none"`, since coordinator defaults to `"inject"`).
  - Return `{ output: [{ type: "text", text: say("draw_dispatch_chat_accepted") }] }`.
- If `!isChatDraw`: execute the existing `probeDrawChannels` → `drawerChainOf` → `agents/draw` pipeline 100% unchanged.

- [ ] **Step 5: Run tests, prompt checks, and typecheck**

Run: `npm run typecheck && npm run prompts && node --test test/chat-draw-fast-path.test.ts test/draw-backends.test.ts`
Expected: PASS (0 errors, 0 failures).

- [ ] **Step 6: Commit**

```bash
git1 add src/subagents/draw/chat-fast-path.ts src/subagents/draw/dispatch-tool.ts src/tools/dispatch_draw/messages.json test/chat-draw-fast-path.test.ts
git1 commit -m "feat(draw): 为 dispatch_draw 增加 10 秒聊图极速本地通道"
```

---

### Task 5: `/开聊图` `/关聊图` Commands, `submitRound` Tail Hint, Compact Strip & Runtime Wiring

**Depends on:** `Task 2`, `Task 4`

**Files:**
- Modify: `prompt/messages.md`
- Modify: `src/compact.ts:875-895`
- Modify: `src/commands/admin.ts`
- Modify: `src/commands/help.ts`
- Modify: `src/app/rounds.ts:705-720`
- Modify: `src/tools/types.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/inbound/pipeline.ts`
- Create: `test/chat-draw-integration.test.ts`

**Interfaces:**
- Consumes: `isChatDrawEnabled` / `setChatDrawEnabledInConfig` (Task 2), `DispatchDrawExtraDeps` chat-draw callbacks (Task 4), `personaOf` (`src/qq/voice-route.ts`), `baseChatKey` (`src/channel/address.ts`).
- Produces:
  - Master-only commands `/开聊图` and `/关聊图` in `src/commands/admin.ts` (wired via `AdminCommandDeps.setChatDrawEnabled`).
  - `prompt/messages.md` keys: `cmd_chat_draw_on`, `cmd_chat_draw_off`, `chat_draw_group_hint`, `chat_draw_private_hint`.
  - Pure helper `export function appendChatDrawRoundHint(content: string, opts: { enabled: boolean; isGroup: boolean; isSubagentResult: boolean; messages: Readonly<Record<string, string>> }): string` in `src/app/rounds.ts`, called inside `submitRound` only when chat-draw is enabled, prerequisites are ready (`drawEnabled && comfyUrl && localDrawLlmUrl`), and no draw job is currently in-flight for `chatKey`.
  - `"[聊图测试模式]"` added to `HOST_TAIL_STRIP_PREFIXES` in `src/compact.ts`.
  - Full runtime wiring from `state.fishConfig()` / `mappingKeys` / `process.env.LOCAL_DRAW_LLM_URL` into `FishOptions` → `ToolPackageDeps` → `dispatch_draw`.

- [ ] **Step 1: Write failing tests in `test/chat-draw-integration.test.ts`**

Test cases:
1. **Review Focus #5 (master-only + cross-chat isolation + `scrubRecentMessage`):**
   - Master sends `/开聊图` in group `qq:group:100` → `setChatDrawEnabled("qq:group:100", true)` called, replies `cmd_chat_draw_on`, `scrubRecentMessage` invoked.
   - Master sends `/关聊图` in `qq:private:999#鲸鱼娘` → `setChatDrawEnabled("qq:private:999", false)` called, replies `cmd_chat_draw_off`.
   - Non-master (including friend-whitelist private chat) sends `/开聊图` or `/关聊图` → `createCommandHandler` returns `null`, `setChatDrawEnabled` NOT called.
2. **User-tail hint helper (`appendChatDrawRoundHint`):**
   - `enabled: false` → returns `content` byte-for-byte unchanged.
   - `enabled: true, isSubagentResult: true` → returns `content` unchanged.
   - `enabled: true, isGroup: true, isSubagentResult: false` → appends `messages["chat_draw_group_hint"]`.
   - `enabled: true, isGroup: false, isSubagentResult: false` → appends `messages["chat_draw_private_hint"]`.
3. **Review Focus #5 (`stripHostRecallTail`):**
   - `stripHostRecallTail` strips the `[聊图测试模式] ...` tail block so profile/memory summaries remain clean.
4. `renderHelpText` includes `/开聊图` and `/关聊图` for master and omits them for non-master.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/chat-draw-integration.test.ts`
Expected: FAIL (commands / helper / message keys / strip prefix missing).

- [ ] **Step 3: Add message keys in `prompt/messages.md` and strip prefix in `src/compact.ts`**

1. In `prompt/messages.md`, add:
   - `cmd_chat_draw_on = 本会话已开启聊图测试模式（每次文字回复搭配一张 10 秒极速本地生图），发 /关聊图 可随时恢复普通聊天。`
   - `cmd_chat_draw_off = 本会话已关闭聊图测试模式，恢复普通聊天。`
   - `chat_draw_group_hint = [聊图测试模式] 本轮如果你用 say_words 发言（非潜水），顺手调一次 dispatch_draw 配一张当下状态或与群友互动的画面；无需预告「在画了」，守住群聊安全尺度。`
   - `chat_draw_private_hint = [聊图测试模式] 本轮回复时顺手调一次 dispatch_draw 配一张当下状态或与对方互动的画面（尺度同私聊自由发挥，可画神态、姿势、POV 或亲密互动）；无需预告「在画了」，正常说话与描写即可。`
2. In `src/compact.ts` (`HOST_TAIL_STRIP_PREFIXES`, L878-892): add `"[聊图测试模式]"`.

- [ ] **Step 4: Implement `/开聊图` `/关聊图` in `src/commands/admin.ts`, update `src/commands/help.ts`, and inject tail hint in `src/app/rounds.ts`**

1. `src/commands/admin.ts`: add `setChatDrawEnabled?: (chatKey: string, enabled: boolean) => void` to `AdminCommandDeps`. In `runAdminCommand`, handle `msg.text === "/开聊图"` and `msg.text === "/关聊图"` right after `/开看图` (calling `deps.setChatDrawEnabled?.(baseChatKey(msg.chatKey), true/false)` and returning `cmd_chat_draw_on` / `cmd_chat_draw_off`).
2. `src/commands/help.ts`: add `/开聊图` / `/关聊图` next to `/开看图` / `/关看图` in master help items.
3. `src/app/rounds.ts`:
   - Export `appendChatDrawRoundHint(content, { enabled, isGroup, isSubagentResult, messages })`.
   - Accept optional `chatDrawReadyOf?: (chatKey: string) => boolean` in `createRoundEngine` deps.
   - Inside `submitRound` (right after `inflightTail`, L713-715), call `appendChatDrawRoundHint(content, { enabled: chatDrawReadyOf?.(chatKey) === true, isGroup, isSubagentResult, messages: fish.prompts.messages })`.

- [ ] **Step 5: Thread dependencies through `types.ts` / `tool-surface.ts` / `boot.ts` / `runtime.ts` / `pipeline.ts`**

1. `src/tools/types.ts` (`ToolPackageDeps`) & `src/fish/types.ts` (`FishOptions`) & `src/fish/tool-surface.ts`: forward optional `chatDrawEnabledOf`, `personaOfChat`, `localDrawLlmUrl`.
2. `src/app/boot.ts`: wire into `baseOptions`:
   - `chatDrawEnabledOf: (chatKey) => isChatDrawEnabled(fishConfig().config.chatDraw, chatKey)`
   - `personaOfChat: (chatKey, convId) => personaOf(mappingKeys.get(convId) ?? chatKey)`
   - `localDrawLlmUrl: process.env.LOCAL_DRAW_LLM_URL?.trim() || undefined`
3. `src/app/runtime.ts`:
   - Pass `chatDrawReadyOf` into `createRoundEngine`: returns `true` iff `isChatDrawEnabled(state.fishConfig().config.chatDraw, chatKey) && state.fishConfig().config.drawEnabled !== false && Boolean(state.config.comfyUrl) && Boolean(process.env.LOCAL_DRAW_LLM_URL?.trim()) && !asyncJobsModule.list(chatKey).some((job) => job.kind === "draw" && job.status === "running")`.
   - Pass `setChatDrawEnabled: (chatKey, enabled) => { setChatDrawEnabledInConfig(FISH_CONFIG_PATH, chatKey, enabled); }` into `createInboundPipeline` / `createCommandHandler` (`src/inbound/pipeline.ts`).

- [ ] **Step 6: Run full verification gates (`typecheck` + `prompts` + full `npm test`)**

Run: `npm run typecheck && npm run prompts && npm test`
Expected: PASS (0 TS errors, 0 prompt audit failures, entire test suite green including `test/index-registration.test.ts`, `test/harness-assembly.test.ts`, `test/tools.test.ts`, `test/commands.test.ts`, `test/fish-config-schema.test.ts`, `test/prompts.test.ts`).

- [ ] **Step 7: Commit**

```bash
git1 add prompt/messages.md src/compact.ts src/commands/admin.ts src/commands/help.ts src/app/rounds.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/boot.ts src/app/runtime.ts src/inbound/pipeline.ts test/chat-draw-integration.test.ts
git1 commit -m "feat(chat-draw): 接入聊图开关命令、轮次尾注与运行时装配"
```
