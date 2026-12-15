# Per-Group Model Configuration (`models.byGroup`) Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Support per-group overrides for all conversation-scoped model roles (`main`, `vision`, `vision_fallback`, `drawer`, `browser`, `wan_image`, plus compat `image`) in `config/models.json` under `models.byGroup`, with automatic global fallback to top-level `models.<role>` for any omitted role or unconfigured group (restart-only, no hot-switching).

**Architecture:** Extend `config/models.json`'s `models` object with an optional `byGroup` map (`groupKey -> partial role overrides`, using bare numeric ID for QQ groups and `<platform>:<id>` for non-QQ platforms, matching `engage.byGroup`). Every role omitted in a group's entry falls back to the top-level global `models.<role>` (`vision_fallback: null` or `wan_image: null` explicitly disables that optional role for that group). At boot, register all distinct providers referenced across global roles and `byGroup` into the shared `Models` pool and validate every model ref and credential. At runtime, resolve per-conversation models dynamically via `FishOptions` / `ToolPackageDeps` callbacks keyed by `chatKey` / `conversationId` while keeping all existing static fields backward-compatible.

**Tech Stack:** TypeScript (Node 22 `node --test`), `@earendil-works/pi-ai`, `@earendil-works/pi-durable`.

**Spec:** User requirements in conversation:
1. Support per-group model configuration in `config/models.json`, restart-only (no hot-switching).
2. Support all model roles per group (not just `main`).
3. Provide a global fallback mechanism: any role not specified for a group (or any group not listed in `byGroup`) automatically falls back to the top-level global `models.<role>`.

## Global Constraints

- Restart-only: `config/models.json` is the single entry point for model selection; do NOT add hot-switching or new model-selection environment variables (`AGENTS.md §4`).
- Never leak API keys into logs, banners, prompts, or templates (`AGENTS.md §3`).
- `src/index.ts` only registers; `src/harness.ts` only chains `.install(...)` (`test/index-registration.test.ts` & `test/harness-assembly.test.ts`).
- Do NOT break backward compatibility of existing `FishOptions`, `ToolPackageDeps`, `CompactorOptions`, `loadFishModels()`, or `config/models.example.json` tests (omit `byGroup` from `FishModelsSelection` when absent/empty).
- `embedding` is a process-wide shared vector index (`memes/vectors.json`, `memory-vectors.json`, `slang.db`) and cannot vary per group without corrupting shared vector indexes; reject `"embedding"` inside `models.byGroup` with a clear error message.
- Keep cross-group global background tasks (`slang`, `memory` publicizer, `ping`, `doctor`) on global `models.main`.
- Git commits follow `type(scope): 中文祈使句`, no AI co-author lines.
- Must run targeted suites, `npm run prompts`, and `npm test` (note: local gitignored `config/models.json` may cause pre-existing `test/bypass.test.ts` oauth failure — do NOT touch local `config/models.json`, report exact pass/fail counts).

## Review Focus

1. **Global fallback for every omitted role**: If Group A overrides only `main` in `models.byGroup["123"]`, its `vision`, `vision_fallback`, `drawer`, `browser`, `wan_image` must all resolve to the global `models.*` values; if Group B is not in `byGroup` (or is a private chat or `worker:*`), ALL roles resolve to global `models.*`.
2. **Explicit `null` disable vs omitted fallback**: For optional roles (`vision_fallback`, `wan_image`), omitting the key in `byGroup[g]` inherits the global config, while setting it to `null` explicitly disables it for that group (must NOT fall back to the static global `deps.visionFallbackModel` / `deps.wanImage`).
3. **Persona-suffixed `ChatsDoc` keys (`qq:group:123#爱莉希雅`)**: `resolveGroupModels` and `installStartupMigrations` must strip `#persona` before looking up `byGroup["123"]`, and `installStartupMigrations` must still commit all `configure()` calls in ONE `harness.commit()` transaction.
4. **Per-group `inlineVisionOn(chatKey)` consistency**: Computed against THAT group's resolved `main` AND THAT group's resolved `vision` (`resolved.main === resolved.vision` + API in `INLINE_IMAGE_APIS` + `!isLookDisabled()`). If Group A overrides `main` only (different from global `vision`), Group A disables inline vision and unlocks `look` (which uses global `vision`); if Group A sets both `main` and `vision` to the same local VLM, Group A gets inline vision!
5. **Per-group `compact` threshold and model**: `compact.limits(conversationId)` evaluates `compactTokenLimitOf` against that conversation's resolved `main` model (e.g. 64K local model triggers its own `byModel` threshold), and `compact` handoff/extract uses that conversation's resolved `main` model (via `modelOf(conversationId)`), while `publicizePatch` (cross-group public memory sanitization) remains on global `main`.

---

### Task 1: Parse `models.byGroup` & Global Fallback Resolver in `src/model/config.ts`

**Depends on:** `none`

**Files:**
- Modify: `src/model/config.ts`
- Test: `test/models.test.ts`

**Interfaces:**
- Produces in `src/model/config.ts`:
  - `GroupModelsOverrideFile`:
    ```ts
    export interface GroupModelsOverrideFile {
      main?: RoleRef;
      vision?: RoleRef;
      vision_fallback?: RoleRef | null;
      drawer?: RoleRef;
      browser?: RoleRef;
      image?: RoleRef;
      wan_image?: RoleRef | null;
    }
    ```
  - `GroupModelsOverride`:
    ```ts
    export interface GroupModelsOverride {
      main?: FishModelConfig;
      vision?: FishModelConfig;
      /** undefined = 未覆盖（回落全局）；null = 显式禁用该群兜底。 */
      visionFallback?: FishModelConfig | null;
      drawer?: FishModelConfig;
      browser?: FishModelConfig;
      image?: { provider: string; modelId: string; proxy?: string };
      /** undefined = 未覆盖（回落全局）；null = 显式禁用该群 wan_gif。 */
      wanImage?: FishModelsSelection["wanImage"] | null;
    }
    ```
  - `ResolvedGroupModels`:
    ```ts
    export interface ResolvedGroupModels {
      main: FishModelConfig;
      vision: FishModelConfig;
      visionFallback?: FishModelConfig;
      drawer: FishModelConfig;
      browser: FishModelConfig;
      image?: FishModelsSelection["image"];
      wanImage?: FishModelsSelection["wanImage"];
    }
    ```
  - `ModelsFile.models` allows optional `byGroup?: Record<string, GroupModelsOverrideFile>`
  - `FishModelsSelection.byGroup?: Record<string, GroupModelsOverride>` (omitted when absent/empty)
  - `resolveGroupModels(selection: Pick<FishModelsSelection, "main" | "vision" | "visionFallback" | "drawer" | "browser" | "image" | "wanImage" | "byGroup">, chatKey?: string): ResolvedGroupModels`
  - Group key validator: accepts bare QQ numeric group ID (`/^\d+$/`) and non-QQ `<platform>:<id>` (`/^[a-z][a-z0-9_-]*:[^#:\s]+$/`, rejecting `qq:...` and `...:group:...` with a clear hint to use bare numeric ID for QQ groups).

- [ ] **Step 1: Write failing unit tests in `test/models.test.ts`**
  Cover:
  - `loadFishModels()` parses `models.byGroup` with overrides for `main`, `vision`, `vision_fallback` (both object and `null`), `drawer`, `browser`, `wan_image` (both object and `null`), and `image`, deduplicating identical `{ provider, model }` refs to the same `FishModelConfig` object.
  - `loadFishModels()` omits `byGroup` when absent or `{}`.
  - `loadFishModels()` rejects: non-object `byGroup` (array/null/string), invalid group key (`""`, `"qq:group:123"`, `"123#爱莉希雅"`, `"bad key"`), non-object group entry, unknown role key inside `byGroup[g]`, `"embedding"` inside `byGroup[g]` (with clear global-only message), `null` on non-nullable roles (`main`/`vision`/`drawer`/`browser`), unknown provider, missing model, missing API key.
  - `resolveGroupModels(selection, chatKey)`:
    - Group with partial override (`main` only) overrides `main` and falls back `vision`/`visionFallback`/`drawer`/`browser`/`wanImage` to global defaults.
    - Group with `vision_fallback: null` and `wan_image: null` returns `visionFallback: undefined` and `wanImage: undefined` even when globals are set.
    - Persona-suffixed `"qq:group:123456#爱莉希雅"` matches `byGroup["123456"]`.
    - Non-QQ `"wechat:group:room1"` matches `byGroup["wechat:room1"]`.
    - Unconfigured group, private chat (`"qq:private:123456"`), `"worker:abc"`, and `undefined` `chatKey` all return global defaults.

- [ ] **Step 2: Run targeted test to verify it fails**
  Run: `node --test test/models.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `byGroup` parsing and `resolveGroupModels` in `src/model/config.ts`**
  - Keep `ModelRole` union unchanged; allow `"byGroup"` in `loadFishModels`'s key check on `file.models`.
  - Use a `builtByRef = new Map<string, FishModelConfig>()` cache keyed by `${provider}\0${model}` so shared refs across global and `byGroup` reuse the exact same `FishModelConfig`.
  - Reuse a helper for `wan_image` parsing (same validation as global `wan_image`: provider exists, `auth.json` has `api_key`, strip `/compatible-mode/v1` suffix, preserve `proxy`).
  - Only attach `byGroup` on `FishModelsSelection` when `Object.keys(byGroup).length > 0`.
  - Implement `resolveGroupModels` using `parseChatAddress(chatKey)` from `../channel/address.ts`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `node --test test/models.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/model/config.ts test/models.test.ts
  git commit -m "feat(model): 支持 models.byGroup 全角色分群配置与全局回落"
  ```

---

### Task 2: Per-Group Session Creation, Startup Reconciliation, and Per-Conversation Compaction

**Depends on:** `Task 1`

**Files:**
- Modify: `src/fish/types.ts`
- Modify: `src/fish/group.ts`
- Modify: `src/fish/startup.ts`
- Modify: `src/compact.ts`
- Modify: `src/fish/compactor.ts`
- Test: `test/durable.test.ts`, `test/startup.test.ts`, `test/compact.test.ts`

**Interfaces:**
- Produces in `src/fish/types.ts`:
  - `FishOptions.modelForChat?: (chatKey: string) => { model: ModelRef; thinkingLevel?: FishOptions["thinkingLevel"] }`
  - `FishOptions.inlineVisionOn?: (chatKey?: string) => boolean`
  - `FishOptions.visionModelOf?: (conversationId: string) => ModelRef`
  - `FishOptions.visionFallbackModelOf?: (conversationId: string) => ModelRef | undefined`
  - `FishOptions.drawerModelOf?: (conversationId: string) => ModelRef`
  - `FishOptions.browserModelOf?: (conversationId: string) => ModelRef`
  - `FishOptions.wanImageOf?: (conversationId: string) => FishOptions["wanImage"]`
  - `FishOptions.compact.limits?: (conversationId?: ConversationId) => { maxTokens: number }`
  - `FishOptions.compact.modelOf?: (conversationId: ConversationId) => ModelRef`
- Produces in `src/compact.ts`:
  - `CompactorOptions.limits?: (conversationId?: ConversationId) => { maxTokens: number }`
  - `CompactorOptions.modelOf?: (conversationId: ConversationId) => { provider: string; modelId: string }`
  - `CompactorOptions.extract.modelOf?: (conversationId: ConversationId) => { provider: string; modelId: string }`
  - `maybeCompact(conversation)` passes `conversation.id` to `limits`, `modelOf`, and `extract.modelOf` (falling back to static `options.model` / `options.extract.model`).

- [ ] **Step 1: Write failing tests**
  - In `test/durable.test.ts`: test `installGroup` with `options.modelForChat` — creating `"qq:group:999"` and `"qq:group:999#爱莉希雅"` passes per-group `model` and `thinkingLevel` to `createConversation`; unconfigured group falls back to `options.model`.
  - In `test/startup.test.ts`: test `installStartupMigrations` with `options.modelForChat` — stored sessions `"qq:group:111"`, `"qq:group:222#爱莉希雅"`, and `"qq:private:999"` each get their own `configure(tx, id, ...)` inside ONE `harness.commit()` transaction, stripping `#爱莉希雅` before calling `modelForChat`.
  - In `test/compact.test.ts`: test `createCompactor` passes `conversation.id` to `options.limits(conversationId)` and `options.modelOf(conversationId)` (different conversations trigger at different token limits and invoke their respective model).

- [ ] **Step 2: Run targeted tests to verify they fail**
  Run: `node --test test/durable.test.ts test/startup.test.ts test/compact.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement changes in `src/fish/types.ts`, `src/fish/group.ts`, `src/fish/startup.ts`, `src/compact.ts`, `src/fish/compactor.ts`**
  - `src/fish/types.ts`: add the optional `*Of` / `modelForChat` callbacks and widen `inlineVisionOn` / `compact.limits` / `compact.modelOf`.
  - `src/fish/group.ts`: resolve `options.modelForChat?.(groupKey)` when creating a conversation, falling back to `options.model` and `options.thinkingLevel`.
  - `src/fish/startup.ts`: iterate `Object.entries(snapshot?.chats ?? {})`, deduplicate by numeric `id`, verify each conversation exists, and inside one `harness.commit()` transaction call `configure(tx, id, ...)` using `options.modelForChat?.(baseChatKey(key))` (fallback to `options.model` / `options.thinkingLevel`).
  - `src/compact.ts`: pass `conversation.id` to `options.limits?.(conversation.id)`, resolve handoff model via `options.modelOf?.(conversation.id) ?? options.model`, and pass `extractModel = options.extract.modelOf?.(conversation.id) ?? options.extract.model` to `extractMemories`.
  - `src/fish/compactor.ts`: forward `options.compact.modelOf` to `createCompactor` (`modelOf` and `extract.modelOf`, while `completeWithExtractModel` for cross-group `reconcile`/`publicizePatch` stays on `extractModelRef` or uses `modelOf(conversationId)` for reconcile and global `extractModelRef` for cross-group `publicizePatch` — specifically: keep `publicizePatch` on global `extractModelRef`, and use `options.compact.modelOf?.(conversationId) ?? extractModelRef` when running per-conversation `reconcileExtractedPatch`).

- [ ] **Step 4: Run tests to verify pass**
  Run: `node --test test/durable.test.ts test/startup.test.ts test/compact.test.ts test/harness-assembly.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/fish/types.ts src/fish/group.ts src/fish/startup.ts src/compact.ts src/fish/compactor.ts test/durable.test.ts test/startup.test.ts test/compact.test.ts
  git commit -m "feat(fish): 会话创建、启动对齐与换页支持按群模型解析"
  ```

---

### Task 3: Per-Conversation Tool Resolution (`look`, `video`, `draw`, `browser`, `wan_gif`) and Runtime Wiring

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/tools/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/tools/look/tool.ts`
- Modify: `src/tools/video/tool.ts`
- Modify: `src/tools/meme_import/tool.ts`
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/browser/tool.ts`
- Modify: `src/tools/wan_gif/tool.ts`
- Modify: `src/tools/config/tool.ts` (read-only display of `byGroup` in `modelsText()`)
- Modify: `src/app/state.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/app/lifecycle.ts`
- Modify: `src/app/rounds.ts`
- Modify: `src/inbound/pipeline.ts`
- Test: `test/group-model-routing.test.ts`

**Interfaces:**
- Consumes: `resolveGroupModels`, `FishOptions.*Of`, `FishOptions.modelForChat`, `FishOptions.inlineVisionOn(chatKey?)`.
- Produces:
  - `src/app/state.ts`:
    - `modelsForChat(chatKey?: string): ResolvedGroupModels`
    - `inlineVisionOn(chatKey?: string): boolean` (compares THAT chat's resolved `main` vs THAT chat's resolved `vision`!)
    - Startup registration (`addFishProvider`), `assertModelExists`, and `thinkingOffWarning` across all global + `byGroup` entries.
  - `src/tools/types.ts`:
    - Widen `inlineVisionOn?: (chatKey?: string) => boolean`
    - Add optional `visionModelOf?`, `visionFallbackModelOf?`, `drawerModelOf?`, `browserModelOf?`, `wanImageOf?` (all accepting `(conversationId: string)`).

- [ ] **Step 1: Write failing tests in `test/group-model-routing.test.ts`**
  Cover:
  - `look` tool:
    - Inline lock honors `inlineVisionOn(chatKey)` per conversation (Group A locked, Group B unlocked).
    - When `visionModelOf` / `visionFallbackModelOf` are provided, `look` calls `describeImage` with Group B's vision model, and when `visionFallbackModelOf` returns `undefined` (representing explicit `vision_fallback: null`), it does NOT fall back to static `deps.visionFallbackModel`!
  - `meme_import` passes `chatKey` from `chatKeyOf(context.conversationId)` to `inlineVisionOn(chatKey)`.
  - `draw` tool resolves `drawerModelOf(convId)` per conversation (with fallback to static `deps.drawerModel`).
  - `browser` tool resolves `browserModelOf(convId)` per conversation (with fallback to static `deps.browserModel`).
  - `wan_gif` tool resolves `wanImageOf(convId)` per conversation, and when `wanImageOf` returns `undefined` (explicit `wan_image: null`), returns the unavailable error instead of falling back to static `deps.wanImage`.
  - `config` tool `models_list` displays `byGroup` overrides cleanly without leaking any key.

- [ ] **Step 2: Run targeted test to verify it fails**
  Run: `node --test test/group-model-routing.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement tool-level dynamic resolution and runtime wiring**
  - `src/tools/types.ts` & `src/fish/tool-surface.ts`: add & forward `visionModelOf`, `visionFallbackModelOf`, `drawerModelOf`, `browserModelOf`, `wanImageOf`, and widened `inlineVisionOn`.
  - `src/tools/look/tool.ts`:
    - Resolve `const convId = String(api.conversationId); const chatKey = deps.chatKeyOf?.(convId);`
    - Check `deps.inlineVisionOn?.(chatKey)`.
    - Resolve `const visionModel = deps.visionModelOf?.(convId) ?? deps.visionModel;` and `const visionFallbackModel = deps.visionFallbackModelOf ? deps.visionFallbackModelOf(convId) : deps.visionFallbackModel;`, pass to `describeImage`.
  - `src/tools/video/tool.ts`:
    - Resolve `const convId = String(api.conversationId);` and resolve `visionModel` / `visionFallbackModel` the same way at all `describeImage` / `describeMedia` / `describeVideo` call sites in `video/tool.ts` (check `src/media/video.ts` if `visionFallbackModel` or `visionModel` is passed through options).
  - `src/tools/meme_import/tool.ts`:
    - Resolve `const chatKey = deps.chatKeyOf?.(String(api.conversationId));` and call `deps.inlineVisionOn?.(chatKey)`.
  - `src/tools/draw/tool.ts`:
    - Resolve `const drawerModel = deps.drawerModelOf?.(String(api.conversationId)) ?? deps.drawerModel;` and pass to `runCloudDrawer` (verify how `cloud-drawer.ts` receives `modelRef`).
  - `src/tools/browser/tool.ts`:
    - Resolve `const browserModel = deps.browserModelOf?.(String(api.conversationId)) ?? deps.browserModel;` and pass to `runBrowserSubagent`.
  - `src/tools/wan_gif/tool.ts`:
    - Resolve `const wanImage = deps.wanImageOf ? deps.wanImageOf(String(api.conversationId)) : deps.wanImage;` at execute time!
  - `src/tools/config/tool.ts`:
    - In `modelsText()`, if `file.models?.byGroup` has entries, append concise read-only summary lines (`byGroup[123456]: main=p/m, vision=p/m, vision_fallback=off, ...`). Do NOT add hot-write for `byGroup`.
  - `src/app/state.ts`:
    - Maintain `registeredProviders = new Set<string>([modelSelection.main.providerId])` and register every distinct provider across `vision`, `visionFallback`, `drawer`, `browser`, AND every `FishModelConfig` in `modelSelection.byGroup` (`main`, `vision`, `visionFallback`, `drawer`, `browser`).
    - Call `assertModelExists(models, cfg.providerId, cfg.modelId)` for every role in `modelSelection.byGroup`, and run `thinkingOffWarning(entry.main)` when `!fishConfig().config.thinking` and `entry.main` is present.
    - Export `modelsForChat(chatKey?: string): ResolvedGroupModels` using `resolveGroupModels(modelSelection, chatKey)`.
    - Update `inlineVisionOn(chatKey?: string): boolean` to compare `resolved.main` vs `resolved.vision` + `INLINE_IMAGE_APIS.has(resolved.main.api)` + `!isLookDisabled()`.
  - `src/app/boot.ts`:
    - Wire `modelForChat`, `inlineVisionOn`, `visionModelOf`, `visionFallbackModelOf`, `drawerModelOf`, `browserModelOf`, `wanImageOf`, `compact.limits`, and `compact.modelOf` — all delegating through `chatKeyFor(conversationId)` → `modelsForChat(chatKey)`.
  - `src/app/lifecycle.ts`:
    - In `printBanner()`, if `modelSelection.byGroup` has entries, print a concise summary per group (never printing keys).
  - `src/app/rounds.ts` (`:464` & `:593`) and `src/inbound/pipeline.ts` (`:421` + type):
    - Pass `chatKey` (`anchor.chatKey` / `chatKey` / `msg.chatKey`) to `inlineVisionOn(...)`.

- [ ] **Step 4: Run targeted tests, `npm run prompts`, and full `npm test`**
  Run:
  - `node --test test/group-model-routing.test.ts test/models.test.ts test/durable.test.ts test/startup.test.ts test/compact.test.ts test/drawer-role.test.ts test/browser-tool.test.ts test/index-registration.test.ts test/harness-assembly.test.ts`
  - `npm run prompts`
  - `npm test`

- [ ] **Step 5: Commit**
  ```bash
  git add src/tools/types.ts src/fish/tool-surface.ts src/tools/look/tool.ts src/tools/video/tool.ts src/tools/meme_import/tool.ts src/tools/draw/tool.ts src/tools/browser/tool.ts src/tools/wan_gif/tool.ts src/tools/config/tool.ts src/app/state.ts src/app/boot.ts src/app/lifecycle.ts src/app/rounds.ts src/inbound/pipeline.ts test/group-model-routing.test.ts
  git commit -m "feat(runtime): 全模型角色接入分群解析与全局回落"
  ```
