# Draw Multi-Family Models & Auto Workflow Routing Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Build a built-in model registry and multi-family backend system (`anima3.8b` / `anima2.9b` / `anima2b` / `krea2`, plus `sdxl` family reservation) so the fish selects **`model` + mode** (single / fast / multi / ref / custom-empty-prompt) and the harness automatically matches the exact `(family, mode)` workflow, LoRA family, and capability checks — reusing one workflow per family for same-family models.

**Architecture:** Introduce a single source of truth `src/tools/draw/models.ts` mapping model keys (`deltamix-3.8b`, `2.9v8`, `2.9v7.5`, `one-obsession`, `moody-krea2`) to `{ backendId, file }`. Extract a parameterized Anima family backend factory in `src/tools/draw/backends/anima3.8b/index.ts` so `anima3.8b`, `anima2.9b`, and `anima2b` share the 2-stage workflow templates (runtime `unet_name` override on cloned graphs, never mutating module templates) while differing in default UNet file, LoRA loader (`AnimaLoRARemapTagLoader` vs native `LoraLoader`), and `multi` capability (`anima2b` disables `multi` because `RSMultiCharacterLoRA` is an opaque RS node not governed by `loraMode`). Add an independent `krea2` single-stage backend (exact API workflow pinned in Task 3), and wire `(model, mode)` joint workflow routing in `src/tools/draw/tool.ts` with full backward compatibility for `fish.config.json`'s `drawBackend`.

**Tech Stack:** TypeScript (Node built-in test runner `node --test`), ComfyUI JSON graph templates, `src/tools/draw/` three-layer architecture (`tool.ts` / `engine.ts` / `backends/*`).

**Spec:** User requirements in conversation 2026-11-30 ("鱼选择模型 & 模式（自定义、快速、单人、双人），共同决定 workflow；按 sdxl / anima2b / anima2.9b / anima3.8b / krea2 分，同族换模型不换 workflow，跨族走各自 workflow；查询底模工具 comfy_models 先不上").

## Global Constraints

- Follow `AGENTS.md`: `npm test` must pass after code changes; `npm run prompts` must pass after any `TOOL.md` / `schema.json` / `messages.json` change.
- Model-visible text only lives in `prompt/` and `src/tools/<name>/TOOL.md` / `messages.json`; no prose/instructions embedded in `src/` code.
- `schema.json` must be strict static JSON (no comments, no trailing commas, no dynamic schema rewriting outside `meme`).
- `src/tools/draw/TOOL.md` must satisfy `test/draw-tool.test.ts` de-modelization regex: only use lowercase model keys (`deltamix-3.8b`, `2.9v8`, `2.9v7.5`, `one-obsession`, `moody-krea2`), never write `3.8B` or `V8`.
- `src/tools/config/TOOL.md` `drawBackend` row must preserve required keywords (`anima3.8b`, `字符串`, `热加载`, `显存驻留`, `it/s`) and list all `DRAW_BACKEND_IDS`.
- `src/tools/draw/` preserves: single-flight lock (`runExclusive`), `COMFYUI_URL` `127.0.0.1`-only check, `validateAllDrawBackends()` at startup, texture pass `denoise <= 0.25`, no 3x latent diffusion, no face/hand detailing, no re-POST on uncertain submit.
- `src/tools/draw/engine.ts` already registers `UNETLoader`, `CLIPLoader`, `VAELoader`, and `UpscaleModelLoader` in `DEFAULT_MODEL_FILE_FIELDS`; **do not modify `engine.ts`** in Tasks 1–4.
- `src/tools/characters.ts` + `src/tools/tags/*.json` remain the sole source of truth for character/style LoRAs; do not touch unrelated working-tree edits in `src/tools/tags/honkai3rd.json`.
- Git commits follow `type(scope): 中文祈使句` (<= 50 chars, no trailing period, no AI co-author). Prefer `git1`, fallback to `git`.

## Review Focus

1. **Unknown or non-string `model` argument in `draw`:** non-string `model` (`123`) must fail in Section 1 (before `round === undefined` check) with `draw_model_type`; unknown string `model` (`"sdxl-base"`) must fail in Section 3 (backend resolution) with `draw_model_unknown`; neither consumes the round or fires `onLongWork`.
2. **Same-family model override must not mutate shared templates:** calling `draw` with `model: "2.9v7.5"` followed by `model: "2.9v8"` (or no `model`) must produce graphs with exact respective `unet_name` without cross-call contamination, and `validateAnima38bTemplates` remains backward compatible with `test/draw-backends.test.ts`.
3. **Cross-family capability & LoRA isolation:** selecting `model: "moody-krea2"` with `characters` (multi) must reject pre-submit with `draw_mode_unsupported`; with `style` must reject pre-submit with `draw_style_mode_unsupported` (since `styleModes: []`); with `character: "claude"` must degrade cleanly to tag-only injection (`role.lora === undefined`) without inserting any LoRA loader node. Selecting `model: "one-obsession"` (`anima2b`) with `characters` (multi) must reject pre-submit with `draw_mode_unsupported`.
4. **Schema / Config / Registry mechanical sync:** `src/tools/draw/schema.json` `properties.model.enum` must strictly equal `DRAW_MODEL_KEYS`; `src/tools/config/TOOL.md` and `fish.config.example` must cover every id in `DRAW_BACKEND_IDS`; omitting `model` falls back to `deps.drawBackend?.() ?? DEFAULT_DRAW_BACKEND`.
5. **Pre-submit model file verification via `engine.ts`:** overriding `unet_name` (`2.9V8.safetensors`, `2.9DeMixV7.5.safetensors`, `Moody-Krea2-Mix-v7-fp8.safetensors`) and `krea2`'s `CLIPLoader` (`qwen3vl_4b_fp8_scaled.safetensors`) must be checked by `requireGraphModelFiles()` against `/object_info` and rejected cleanly when missing.

---

### Task 0: Revert Uncommitted `comfy_models` Tool Draft

**Depends on:** `none`

**Files:**
- Delete: `src/tools/comfy_models/` (untracked directory)
- Delete: `test/comfy-models.test.ts` (untracked file)
- Restore: `src/tools/draw/engine.ts`, `src/tools/loader.ts`, `src/tools/types.ts`, `test/prompts.test.ts`
- Keep untouched: `src/tools/tags/honkai3rd.json`

**Interfaces:**
- Produces: clean base working tree (except `src/tools/tags/honkai3rd.json`).

- [ ] **Step 1: Revert only the `comfy_models` files**

Run:
```bash
GIT=$(command -v git1 || command -v git)
rm -rf src/tools/comfy_models test/comfy-models.test.ts
"$GIT" checkout -- src/tools/draw/engine.ts src/tools/loader.ts src/tools/types.ts test/prompts.test.ts
"$GIT" status -s
```
Expected: only ` M src/tools/tags/honkai3rd.json` appears in `git status -s` (and `test/prompts.test.ts` returns to its pre-`comfy_models` state).

- [ ] **Step 2: Verify baseline tests pass**

Run: `npm test && npm run prompts`
Expected: EXIT 0, 0 fail.

---

### Task 1: Model Registry & Backend Contract Extension (`ids.ts`, `types.ts`, `models.ts`)

**Depends on:** `Task 0`

**Files:**
- Modify: `src/tools/draw/backends/ids.ts`
- Modify: `src/tools/draw/backends/types.ts`
- Create: `src/tools/draw/models.ts`
- Test: `test/draw-models.test.ts`

**Interfaces:**
- Produces (`src/tools/draw/backends/ids.ts`):
  - `DEFAULT_DRAW_BACKEND = "anima3.8b"`
  - `DRAW_BACKEND_IDS = ["anima3.8b", "anima2.9b", "anima2b", "krea2"] as const`
  - `DrawBackendId = (typeof DRAW_BACKEND_IDS)[number]`
- Produces (`src/tools/draw/backends/types.ts`):
  - `DrawBuildRequest` gains optional `readonly modelFile?: string`
  - `DrawBackend` gains `readonly defaultModelFile: string`
- Produces (`src/tools/draw/models.ts`):
  - `export interface DrawModelSpec { readonly key: DrawModelKey; readonly backendId: DrawBackendId; readonly file: string; readonly label: string }`
  - `export const DRAW_MODEL_KEYS = ["deltamix-3.8b", "2.9v8", "2.9v7.5", "one-obsession", "moody-krea2"] as const`
  - `export type DrawModelKey = (typeof DRAW_MODEL_KEYS)[number]`
  - `export const DRAW_MODELS: ReadonlyMap<string, DrawModelSpec>`
  - `export function resolveDrawModel(key: string): DrawModelSpec | undefined` (exact match after `.trim()`)

- [ ] **Step 1: Write failing tests in `test/draw-models.test.ts`**

Test cases:
1. `resolveDrawModel` resolves all 5 built-in keys (`deltamix-3.8b`, `2.9v8`, `2.9v7.5`, `one-obsession`, `moody-krea2`) with exact `backendId` and `file`.
2. `2.9v8` and `2.9v7.5` both map to `backendId: "anima2.9b"` with distinct `file` (`2.9V8.safetensors` vs `2.9DeMixV7.5.safetensors`).
3. Unknown key (`"sdxl-base"`, `""`, `"2.9V8"`) returns `undefined`.
4. Every `DrawModelSpec.backendId` is contained in `DRAW_BACKEND_IDS`.

- [ ] **Step 2: Run test to verify failure**

Run: `node --test test/draw-models.test.ts`
Expected: FAIL (module `src/tools/draw/models.ts` not found).

- [ ] **Step 3: Implement `ids.ts`, `types.ts`, and `models.ts`**

Update `src/tools/draw/backends/ids.ts` to declare `["anima3.8b", "anima2.9b", "anima2b", "krea2"] as const`, extend `DrawBuildRequest` (`modelFile?: string`) and `DrawBackend` (`defaultModelFile: string`) in `src/tools/draw/backends/types.ts`, and create `src/tools/draw/models.ts` with exact specs:
- `deltamix-3.8b` → `backendId: "anima3.8b"`, `file: "DeltaMix 3.8B V8.safetensors"`, `label: "DeltaMix 3.8B"`
- `2.9v8` → `backendId: "anima2.9b"`, `file: "2.9V8.safetensors"`, `label: "Anima DeltaMix 2.9B V8"`
- `2.9v7.5` → `backendId: "anima2.9b"`, `file: "2.9DeMixV7.5.safetensors"`, `label: "Anima DeltaMix 2.9B V7.5"`
- `one-obsession` → `backendId: "anima2b"`, `file: "oneObsessionAnima_v40.safetensors"`, `label: "OneObsession Anima 2B"`
- `moody-krea2` → `backendId: "krea2"`, `file: "Moody-Krea2-Mix-v7-fp8.safetensors"`, `label: "Moody Krea2 Mix v7"`

- [ ] **Step 4: Run `test/draw-models.test.ts` to verify pass**

Run: `node --test test/draw-models.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/tools/draw/backends/ids.ts src/tools/draw/backends/types.ts src/tools/draw/models.ts test/draw-models.test.ts
"$GIT" commit -m "feat(draw): 新增内置底模注册表与多族后端契约"
```

---

### Task 2: Shared Anima Family Factory (`anima3.8b`, `anima2.9b`, `anima2b`)

**Depends on:** `Task 1` *(parallelizable with Task 3 — disjoint files)*

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/index.ts` (keep all existing exports `anima38bBackend`, `ANIMA38B_RATIO_SIZES`, `makeGraph`, `makeInteractionGraph`, `makeInteractionSingleGraph`, `validateAnima38bTemplates` backward compatible)
- Create: `src/tools/draw/backends/anima2.9b/index.ts`
- Create: `src/tools/draw/backends/anima2b/index.ts`
- Test: `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: `DrawBackend`, `DrawBuildRequest`, `DrawBuiltGraph`, `DrawBackendId`
- Produces:
  - `export function createAnimaFamilyBackend(options: { id: DrawBackendId; defaultModelFile: string; loraMode: "remap" | "native"; allowMulti: boolean }): DrawBackend`
  - `anima38bBackend` (`id: "anima3.8b"`, `defaultModelFile: "DeltaMix 3.8B V8.safetensors"`, `loraMode: "remap"`, `allowMulti: true`)
  - `anima29bBackend` (`id: "anima2.9b"`, `defaultModelFile: "2.9V8.safetensors"`, `loraMode: "remap"`, `allowMulti: true`)
  - `anima2bBackend` (`id: "anima2b"`, `defaultModelFile: "oneObsessionAnima_v40.safetensors"`, `loraMode: "native"`, `allowMulti: false`)

- [ ] **Step 1: Write failing tests in `test/draw-backends-anima.test.ts`**

Test cases:
1. `anima38bBackend.buildGraph` uses `DeltaMix 3.8B V8.safetensors` by default and honors `modelFile` override across `single`, `fast`, `ref`, `multi` (node `"1"` in direct/single, node `"8"` in multi).
2. `anima29bBackend.buildGraph` defaults to `2.9V8.safetensors`, overrides to `2.9DeMixV7.5.safetensors` when `modelFile` is passed, and subsequent calls without `modelFile` still emit `2.9V8.safetensors` (no template mutation).
3. `anima29bBackend` uses `AnimaLoRARemapTagLoader` for character/style LoRA; `anima2bBackend` uses native `LoraLoader` (`lora_name`, `strength_model`, `strength_clip`) in `direct` (`fast`/`ref`) and `single`, and sets `capabilities.modes.multi === false` (throwing on `multi`).
4. All three backends have `loraFamily: "anima"`, pass `validateStartup()`, keep texture pass `denoise <= 0.25`, and `execGraph` against a mock `127.0.0.1` `/object_info/UNETLoader` rejects when overridden `unet_name` (`2.9V8.safetensors`) is absent.

- [ ] **Step 2: Run test to verify failure**

Run: `node --test test/draw-backends-anima.test.ts`
Expected: FAIL (`anima2.9b/index.ts` and `anima2b/index.ts` not found).

- [ ] **Step 3: Parameterize Anima graph builder and create `anima2.9b` & `anima2b` backends**

In `src/tools/draw/backends/anima3.8b/index.ts`:
- Keep `validateAnima38bTemplates(templates = { main: TEMPLATE, interaction: INTERACTION_TEMPLATE, single: SINGLE_TEMPLATE }, expectedUnet = "DeltaMix 3.8B V8.safetensors")` backward compatible (template JSON on disk keeps `DeltaMix 3.8B V8.safetensors`; runtime override happens only on `structuredClone`d graphs).
- Add `makeLoraNode(mode: "remap" | "native", model: Link, clip: Link, file: string, weight: number): Node`:
  - `"remap"` → `AnimaLoRARemapTagLoader` (existing `loraLoader`).
  - `"native"` → `{ class_type: "LoraLoader", inputs: { model, clip, lora_name: file, strength_model: weight, strength_clip: weight } }` (still calls `assertValidLora`).
- In `buildDirectGraph`, `buildSingleGraph`, and `buildMultiGraph`, accept `modelFile?: string` and `loraMode?: "remap" | "native"`; on the cloned graph set `graph["1"].inputs.unet_name = modelFile` (direct/single) or `graph["8"].inputs.unet_name = modelFile` (multi).
- Export `createAnimaFamilyBackend({ id, defaultModelFile, loraMode, allowMulti })`, setting `capabilities.modes.multi = allowMulti`, `framing = allowMulti`, `spacing = allowMulti`, and `validateStartup()` calling `validateAnima38bTemplates()` + preset checks.
- Create `src/tools/draw/backends/anima2.9b/index.ts` exporting `anima29bBackend`.
- Create `src/tools/draw/backends/anima2b/index.ts` exporting `anima2bBackend`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/draw-backends-anima.test.ts test/draw-backends.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/tools/draw/backends/anima3.8b/index.ts src/tools/draw/backends/anima2.9b/index.ts src/tools/draw/backends/anima2b/index.ts test/draw-backends-anima.test.ts
"$GIT" commit -m "feat(draw): 复用 Anima 管线并新增 anima2.9b 与 anima2b 后端"
```

---

### Task 3: Independent `krea2` Backend (`backends/krea2/`)

**Depends on:** `Task 1` *(parallelizable with Task 2 — disjoint files)*

**Files:**
- Create: `src/tools/draw/backends/krea2/workflow.json`
- Create: `src/tools/draw/backends/krea2/index.ts`
- Test: `test/draw-backend-krea2.test.ts`

**Interfaces:**
- Consumes: `DrawBackend`, `DrawBuildRequest`, `DrawBuiltGraph`, `Graph`
- Produces:
  - `export const KREA2_RATIO_SIZES: Readonly<Record<DrawRatio, readonly [number, number]>>`
  - `export function validateKrea2Template(template?: Graph): void`
  - `export const krea2Backend: DrawBackend` (`id: "krea2"`, `loraFamily: "krea"`, `defaultModelFile: "Moody-Krea2-Mix-v7-fp8.safetensors"`)

- [ ] **Step 1: Write failing tests in `test/draw-backend-krea2.test.ts`**

Test cases:
1. `validateKrea2Template()` passes on bundled template and throws when any required node (`1`, `2`, `3`, `4`, `5`, `6`, `7`, `8`, `9`) is missing or has wrong `class_type`.
2. Every entry in `KREA2_RATIO_SIZES` has `width % 16 === 0 && height % 16 === 0`.
3. `capabilities`: `modes = { single: true, fast: true, ref: true, multi: false }`, `hd: true`, `styleModes: []`, `framing: false`, `spacing: false`.
4. `single` builds single-stage graph: node `"1"` `UNETLoader` (`Moody-Krea2-Mix-v7-fp8.safetensors`, honors `modelFile` override without mutating template), `"2"` `CLIPLoader` (`qwen3vl_4b_fp8_scaled.safetensors`, `type: "krea2"`), `"3"` `VAELoader` (`qwen_image_vae.safetensors`), `"4"` `EmptyLatentImage`, `"5"` `CLIPTextEncode`, `"6"` `ConditioningZeroOut`, `"7"` `KSampler` (`steps: 12`, `cfg: 1`, `sampler_name: "euler_ancestral"`, `scheduler: "beta"`, `denoise: 1`), `"8"` `VAEDecode`, `"9"` `PreviewImage` (`outputNode: "9"`, `outputType: "temp"`).
5. `fast` sets `KSampler.steps = 8`.
6. `ref` deletes `"4"` (`EmptyLatentImage`), inserts `"19"` `LoadImage` (rejecting invalid name outside `^yugang-ref-[a-f0-9-]{36}\.png$`) + `"20"` `VAEEncode` (linked to `["3", 0]`), sets `"7"` `latent_image: ["20", 0]` and `denoise: 0.55` (or `request.refStrength`).
7. `hd: true` appends exact 3-node post-decode upscale: `"95"` `UpscaleModelLoader("4x-AnimeSharp.safetensors")` → `"96"` `ImageUpscaleWithModel` → `"97"` `ImageScaleBy("lanczos", 0.375)` → `"9".inputs.images = ["97", 0]` (zero extra diffusion).
8. `role` with `inject` prepends sanitized appearance tags to positive prompt without inserting any LoRA loader node; `multi` throws; mock `/object_info/CLIPLoader` missing `qwen3vl_4b_fp8_scaled.safetensors` causes `execGraph` to reject pre-submit.

- [ ] **Step 2: Run test to verify failure**

Run: `node --test test/draw-backend-krea2.test.ts`
Expected: FAIL (`krea2/index.ts` not found).

- [ ] **Step 3: Create `src/tools/draw/backends/krea2/workflow.json` and `index.ts`**

Exact API `workflow.json` (converted from verified WSL `Krea2_Moody_v7.json`, switching `SaveImage` to `PreviewImage` for `outputType: "temp"`):
```json
{
  "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "Moody-Krea2-Mix-v7-fp8.safetensors", "weight_dtype": "default" } },
  "2": { "class_type": "CLIPLoader", "inputs": { "clip_name": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2", "device": "default" } },
  "3": { "class_type": "VAELoader", "inputs": { "vae_name": "qwen_image_vae.safetensors" } },
  "4": { "class_type": "EmptyLatentImage", "inputs": { "width": 960, "height": 1280, "batch_size": 1 } },
  "5": { "class_type": "CLIPTextEncode", "inputs": { "text": "", "clip": ["2", 0] } },
  "6": { "class_type": "ConditioningZeroOut", "inputs": { "conditioning": ["5", 0] } },
  "7": {
    "class_type": "KSampler",
    "inputs": {
      "seed": 0, "steps": 12, "cfg": 1,
      "sampler_name": "euler_ancestral", "scheduler": "beta", "denoise": 1,
      "model": ["1", 0], "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["4", 0]
    }
  },
  "8": { "class_type": "VAEDecode", "inputs": { "samples": ["7", 0], "vae": ["3", 0] } },
  "9": { "class_type": "PreviewImage", "inputs": { "images": ["8", 0] } }
}
```
Ratio sizes (all multiples of 16): `1:1` `[1024, 1024]`, `3:4` `[960, 1280]`, `4:3` `[1280, 960]`, `2:3` `[832, 1248]`, `3:2` `[1248, 832]`, `9:16` `[768, 1344]`, `16:9` `[1344, 768]`.
`deadline: 240_000`, `workingVariant: request.fast ? "draw_fast" : "draw"`.

- [ ] **Step 4: Run test to verify pass**

Run: `node --test test/draw-backend-krea2.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/tools/draw/backends/krea2/workflow.json src/tools/draw/backends/krea2/index.ts test/draw-backend-krea2.test.ts
"$GIT" commit -m "feat(draw): 新增 krea2 单阶段画图后端"
```

---

### Task 4: Wire Registry, `draw` Tool `(model, mode)` Routing, Docs & Config Sync

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Modify: `src/tools/draw/backends/registry.ts`
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/draw/schema.json`
- Modify: `src/tools/draw/messages.json`
- Modify: `src/tools/draw/TOOL.md`
- Modify: `src/tools/config/TOOL.md`
- Modify: `fish.config.example`
- Modify: `test/draw-models.test.ts`
- Modify: `test/draw-tool.test.ts`
- Modify: `test/draw-config.test.ts`

**Interfaces:**
- Consumes: `anima38bBackend`, `anima29bBackend`, `anima2bBackend`, `krea2Backend`, `resolveDrawModel`, `DRAW_MODEL_KEYS`
- Produces: `draw` tool accepting optional `model?: DrawModelKey` and jointly routing `(model, mode)` to `(backend, modelFile)`.

- [ ] **Step 1: Write failing tests in `test/draw-models.test.ts`, `test/draw-tool.test.ts`, and `test/draw-config.test.ts`**

Add tests covering all Review Focus scenarios:
1. `test/draw-models.test.ts`: assert `src/tools/draw/schema.json`'s `parameters.properties.model.enum` is `deepEqual` to `[...DRAW_MODEL_KEYS]` (mechanical single-source sync guard).
2. `test/draw-tool.test.ts`:
   - `model: "2.9v8"` routes to `anima2.9b` with `unet_name: "2.9V8.safetensors"`; `model: "2.9v7.5"` routes to `anima2.9b` with `unet_name: "2.9DeMixV7.5.safetensors"`.
   - `model: "moody-krea2"` routes to `krea2` (`CLIPLoader.type === "krea2"`), rejects `characters` with `draw_mode_unsupported`, rejects `style` with `draw_style_mode_unsupported`, and degrades `character: "claude"` to tag-only without LoRA.
   - `model: "one-obsession"` routes to `anima2b` with native `LoraLoader` and rejects `characters` with `draw_mode_unsupported`.
   - Extend the pre-submit rejection matrix (all pre-submit checks reject before `onLongWork` and allow retry in the same round) to include `draw_model_type` (non-string `model`, checked before `round === undefined`) and `draw_model_unknown` (unknown string `model`).
   - Omitting `model` falls back to `deps.drawBackend?.() ?? DEFAULT_DRAW_BACKEND` with `backend.defaultModelFile`.
3. `test/draw-config.test.ts`: assert every id in `DRAW_BACKEND_IDS` appears in both `src/tools/config/TOOL.md` (`drawBackend` row) and `fish.config.example` (`_drawBackend` comment), while preserving existing assertions (`anima3.8b`, `字符串`, `热加载`, `显存驻留`, `it/s`).

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/draw-models.test.ts test/draw-tool.test.ts test/draw-config.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire `registry.ts`, `tool.ts`, `schema.json`, `messages.json`, `TOOL.md`, `config/TOOL.md`, `fish.config.example`**

- `src/tools/draw/backends/registry.ts`: register `anima38bBackend`, `anima29bBackend`, `anima2bBackend`, `krea2Backend`.
- `src/tools/draw/tool.ts`:
  - Add `model?: string` to `DrawArgs`.
  - In **Section 1** (next to `draw_character_type`, before `round === undefined`): `if (args.model !== undefined && typeof args.model !== "string") throw new Error(deps.prompts.messages["draw_model_type"] ?? "draw_model_type");`.
  - In **Section 3** (backend resolution): if `args.model !== undefined`, resolve via `resolveDrawModel(args.model)` (missing → throw `renderTemplate(deps.prompts.messages["draw_model_unknown"] ?? "{{key}}", { key: args.model })`), then pick `backendId = spec.backendId` and `modelFile = spec.file`; otherwise keep `backendId = deps.drawBackend?.() ?? DEFAULT_DRAW_BACKEND` and `modelFile = backend.defaultModelFile`.
  - Pass `modelFile` into `backend.buildGraph(...)`.
- `src/tools/draw/schema.json`: add optional `model` string with static `enum: ["deltamix-3.8b", "2.9v8", "2.9v7.5", "one-obsession", "moody-krea2"]`.
- `src/tools/draw/messages.json`: add `draw_model_type` and `draw_model_unknown`.
- `src/tools/draw/TOOL.md`: explain that **`model` + mode** (single / fast / multi / ref / custom `prompt: ""`) jointly select the workflow automatically; list the 5 lowercase model keys only (**never write `3.8B` or `V8`** to preserve the `test/draw-tool.test.ts` guard):
  - Anima family (`deltamix-3.8b` default, `2.9v8`, `2.9v7.5`, `one-obsession`): danbooru English tags, share Anima character/style LoRAs (`one-obsession` single/fast/ref only, no `characters`).
  - Krea2 family (`moody-krea2`): natural-language English sentences, fast single-stage, supports single/fast/ref/hd, no `characters` (multi) and no `style`.
- `src/tools/config/TOOL.md` & `fish.config.example`: update `drawBackend` allowed values to `anima3.8b` / `anima2.9b` / `anima2b` / `krea2` while preserving required keywords (`字符串`, `热加载`, `显存驻留`, `it/s`).

- [ ] **Step 4: Run full verification suite**

Run: `npm test && npm run prompts`
Expected: EXIT 0, 0 fail, prompt/manifest audit passes.

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/tools/draw/backends/registry.ts src/tools/draw/tool.ts src/tools/draw/schema.json src/tools/draw/messages.json src/tools/draw/TOOL.md src/tools/config/TOOL.md fish.config.example test/draw-models.test.ts test/draw-tool.test.ts test/draw-config.test.ts
"$GIT" commit -m "feat(draw): 支持模型与模式联合自动匹配多族 workflow"
```

---

### Task 5: WSL ComfyUI Text Encoder Symlink & Live Verification (Post-Merge Ops)

**Depends on:** `Task 4`

**Files:**
- WSL symlink: `/home/mhbzhy/anima-prod/models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors` → `/home/mhbzhy/anima-prod/ComfyUI/models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors`

- [ ] **Step 1: Symlink `qwen3vl_4b_fp8_scaled.safetensors` into prod `text_encoders` and verify `/object_info`**

Run via `home_exec(target="wsl")`:
```bash
ln -sf /home/mhbzhy/anima-prod/ComfyUI/models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors /home/mhbzhy/anima-prod/models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors
curl -sS -m 10 http://127.0.0.1:8188/object_info/CLIPLoader | python3 -c 'import sys,json; d=json.load(sys.stdin); print("has_krea2_clip:", "qwen3vl_4b_fp8_scaled.safetensors" in d["CLIPLoader"]["input"]["required"]["clip_name"][0])'
```
Expected: `has_krea2_clip: True`.

- [ ] **Step 2: Smoke-test live ComfyUI generation for `krea2` and `anima2b` + character LoRA (optional user confirmation)**

Verify both `moody-krea2` (`fast`) and `one-obsession` (`fast` + `character: "claude"` via native `LoraLoader`) complete cleanly on live WSL ComfyUI.

---

## Plan Review Record

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, model `glm-5.4` thinking `max`, task `99af78d9-d08a-4839-89b3-0fe530516977`).
- **Resolved findings (all Critical & Suggestion absorbed into plan):**
  - C1 (`anima2b` `multi` vs `RSMultiCharacterLoRA`): set `anima2b` `allowMulti: false` (`modes.multi = false`).
  - C2 (`validateAnima38bTemplates` hardcoded unet): parameterized `expectedUnet` default + runtime override on cloned graphs only.
  - C3 (`Krea2_Moody_v7.json` missing from repo + `hd` 3-node spec): inlined exact 9-node API `workflow.json` and 3-node `hd` upscale spec.
  - C4 (`draw_model_type` / `draw_model_unknown` validation order + pre-submit matrix): placed `draw_model_type` in Section 1 before `round` check, `draw_model_unknown` in Section 3, and extended matrix test.
  - S1–S6 & M1/M3/M4/M6: added `schema.json.enum === DRAW_MODEL_KEYS` guard, explicit no-edit of `engine.ts` + mock `/object_info` test, dropped dead `promptStyle` field, added `test/draw-config.test.ts` sync guard, added lowercase-only `TOOL.md` guard (`3.8B`/`V8`), added `% 16` check for `krea2`, and pinned `draw_style_mode_unsupported` expectation.
- **Deferred:** None.
