# Q35 V6 (`anima3.8b-q35`) SFW / NSFW Dual-Mode Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Add empirically validated SFW/NSFW dual-mode prompt & negative profile switching to the `anima3.8b-q35` (`DeltaMix 3.8 1.1 V6`) draw backend, expose an optional `nsfw` boolean flag across local `/draw` and cloud `draw` tool interfaces with core-tag fallback, and update the `DeltaMix 3.8B Q35 V6` model guide with the verified NSFW spatial-only `description` protocol — while keeping SFW and all sibling backends 100% untouched.

**Architecture:** All Q35 NSFW policy logic (`Q35_NSFW_STYLE_SUFFIX`, `Q35_NSFW_NEGATIVE_TOKENS`, underscore-normalized core-tag fallback matcher, stray `explicit` token stripper, positive-and-role-conflict-aware negative builder, and slot helper `resolveQ35NsfwSlots`) lives in a new sibling module `src/tools/draw/backends/anima3.8b-q35/nsfw.ts` (avoiding extra `.json` files in the backend directory and adding ≤ 4 net lines to `index.ts` so it stays comfortably under its 676-LOC ratchet). `prepare.ts` / `cloud-args.ts` / `tool.ts` / `scripts/experiments/anima38b-eval.ts` forward optional `nsfw?: boolean` through `DrawBuildRequest` (silently ignored by all non-Q35 backends). When Q35 activates NSFW mode, `renderTextSlots` applies `prefixOverride: ""` + `suffixOverride: "flat colors, masterpiece, absurdres"` (always placed at the very end after `Description:` and any `pos` passthrough) and the conflict-guarded anti-oil negative baseline while respecting any caller-supplied `request.promptProfile` overrides.

**Tech Stack:** TypeScript (Node native test runner `node --test`, `npm run typecheck`), JSON Schema (`src/tools/draw/schema.json`, `agents/draw/tools.json`, `agents/local-draw/tool.json`), Markdown prompt guides (`agents/draw-model-guides.md`, validated by `npm run prompts`).

**Spec:** Empirically validated in this session (2026-12-29):
- User comfy-tuner gold benchmark `out_00405_.png`–`out_00407_.png` on `DeltaMix 3.8 1.1 V6.safetensors` (`Native 0.6 + q4b strong`, `er_sde / beta`, CFG 4.5);
- 24-image NSFW `Description:` factorial blind ablation (`D3_dry_before` #1: 88.0/100, Style 50.0/55, 0/4 oil drift vs `D1_lush_after` 71.25/100, 4/4 drift);
- 20-image SFW blind comparison (`A_prod_sfw` #1 on pure SFW `S01`–`S04` at 89.0/100 vs `C_user_dry` 78.25/100 → confirming SFW must stay untouched).

**Stage ① Independent Plan Review:** Reviewed read-only by `pi-worker heavy` (`Kimi-K3.1-Pro`, `thinking: max`, `task-723`). All 9 Critical findings were verified against source and resolved in this revision:
1. Normalize underscores (`_ → " "`) before `NSFW_TRIGGER_RE` & `CONFLICT_GUARDS` so `completely_nude` / `doggy_style` / `spread_pussy` / `large_breasts` / `dark_theme` / `mature_female` match reliably.
2. Add negative lookahead on `nude` (`nude(?!\s+(?:lipstick|lip|lips|nails?|makeup|polish|shoes?|heels?|stockings?|pantyhose|tights?|tone|color|shade|palette))`) so `"nude lipstick"` / `"nude heels"` never false-trigger.
3. Align `D3` punctuation assertions to `joinPromptSegments` (`anima-primitives.ts:64`): after terminal `.!?` in `Description:`, tail joins with single space (`"...upright. flat colors, masterpiece, absurdres"`); without terminal punctuation / without `Description:`, joins with `", "`.
4. When NSFW mode is active: strip stray `explicit` from `request.pos` as well as tag `body`, and when `description` is omitted place `pos` inside `body` (before `styleSuffix`) so `flat colors, masterpiece, absurdres` is always the final tail; SFW mode preserves exact existing `afterSuffix: description ? [] : [request.pos]`.
5. Include `request.role?.inject` in NSFW fallback detection and conflict-guard inspection so character LoRAs carrying `large breasts` / `mature female` are never fought by Q35's NSFW negative.
6. Explicitly include `test/prompts.test.ts:529` (12→13 sorted key list) alongside `test/draw-models.test.ts:325-333` (ordered key list) in Task 3.
7. Keep `src/tools/draw/backends/anima3.8b-q35/index.ts` (currently 669 lines under `split('\n').length`, cap `676`) within ≤ 4 net added lines by delegating slot resolution to `resolveQ35NsfwSlots` in `nsfw.ts`.
8. Forward `resolved.nsfw` in `scripts/experiments/anima38b-eval.ts`'s `buildGraphWithProfile` (`commonFields`) without altering its existing `--suffix-override` CLI guard tested in `test/anima38b-eval.test.ts`.
9. Run `test/local-draw-llm.test.ts` and `test/anima38b-eval.test.ts` alongside draw & prompt tests, and execute implementation in an isolated `git worktree` to avoid colliding with concurrent dirty files in the main tree.

## Global Constraints

1. **Zero sibling & shared-prompt drift**: The following SHA-256 fingerprints recorded before implementation MUST remain byte-identical after completion:
   - `agents/local-draw/system.md`: `12c5037603d6a0a400daf704f8d5b3ea5daa6d8de225727a3dffe5b85eb9b901`
   - `agents/local-draw/retry.md`: `70411337f0b5d9fabdcc629c8551e6806f3b1d29ce95faab6cc85381a733b4d1`
   - `src/tools/draw/backends/anima3.8b/single.json`: `7146d3486af82ed7bef590d42b8cfd1090c3108071d8ed5039ca5354090adcac`
   - `## DeltaMix 3.8B V8` section of `agents/draw-model-guides.md`: `3c416fbeefc354316e58afbceae9bfc4fa7f6f0714c1b73d556639d89fdf56c3`
   - `## oneObsessionAnima_v30` section of `agents/draw-model-guides.md`: untouched.
2. **Backend JSON file set guard**: `src/tools/draw/backends/anima3.8b-q35/` MUST contain ONLY `["single-fast.json", "single-hd.json", "single.json"]` as `.json` files (`test/draw-workflow-json.test.ts` and `test/draw-backends-q35.test.ts:138`). Do NOT add any `.json` file to `anima3.8b-q35/`.
3. **LOC ratchets (`spec/architecture.json`, counted via `split('\n').length`)**:
   - `src/tools/draw/backends/anima3.8b-q35/index.ts` ≤ 676 lines (currently 669; target ≤ 673).
   - `src/tools/draw/local-llm.ts` ≤ 1089 lines (currently 1089; do NOT modify `local-llm.ts`).
   - `src/tools/draw/prepare.ts` ≤ 600 lines (currently 465).
4. **AST literal guard (`test/no-embedded-prompts.test.ts`)**: `src/tools/draw/backends/**` is exempt in `test/helpers/literal-guard.ts:124`. Validation error copy in `src/tools/draw/prepare.ts` MUST live in `src/tools/draw/messages.json` (key `draw_nsfw`), NEVER hardcoded as Chinese text in `.ts`.
5. **Exact Q35 NSFW profile values (verbatim from benchmark `out_00405–407` & `D3_dry_before`)**:
   - `qualityPrefix`: `""`
   - `styleSuffix`: `"flat colors, masterpiece, absurdres"`
   - `negativeTokens`: `["worst quality", "low quality", "score_1", "score_2", "score_3", "blurry", "jpeg artifacts", "sketch", "pubic hair", "old", "early", "mature female", "adult female", "dark theme", "large breasts", "shiny skin", "comic"]`
   - Positive `explicit` tag stripped from tag segments (and `pos`) when NSFW mode is active.
6. **Schema parity**: `src/tools/draw/schema.json` and `agents/draw/tools.json` (`draw.parameters`) MUST remain byte-for-byte structurally identical (`test/draw-models.test.ts:346`, `test/prompts.test.ts:529`).
7. **Git & worktree discipline**: Execute in an isolated `git worktree` branched from `HEAD` (never contaminate concurrent uncommitted edits in main working tree). Prefer `git1`; Chinese imperative commit messages (`feat(draw): ...`), zero AI attribution.

## Review Focus

1. **Explicit `nsfw: false` overrides heuristic fallback & word/phrase boundary safety** (Task 1): Passing `nsfw: false` with `"completely nude, sex"` MUST keep SFW mode; `"nude lipstick"`, `"nude heels"`, `"unisex"`, `"sussex"` with `nsfw: undefined` MUST stay SFW; underscore forms `"completely_nude"`, `"doggy_style"`, `"spread_pussy"` MUST trigger NSFW.
2. **Negative conflict guard against positive tags AND `role.inject`** (Task 1 & Task 2): Requesting `huge_breasts` / `large breasts` / `mature_female` / `night` / `dark_theme` / `comic` / `sketch` in prompt, description, `pos`, OR `role.inject` omits ONLY conflicting negative token(s) while preserving all other anti-oil tokens (`shiny skin`, `old`, `early`, `pubic hair`).
3. **`sensitive` / swimsuit / mild ecchi boundary stays SFW** (Task 1): `"sensitive, 1girl, solo, white bikini, swimsuit, beach, cleavage, blush, hug, kiss, lingerie"` with `nsfw: undefined` stays 100% on SFW `masterpiece, best quality, highres` + SFW negative.
4. **Tail ordering with `Description:` / `pos` AND caller `request.promptProfile` precedence** (Task 2): With `Description:` ending in `.`, tail joins as `". flat colors, masterpiece, absurdres"`; without `Description:`, `pos` goes BEFORE `flat colors, masterpiece, absurdres` and stray `explicit` in `pos` is stripped; explicit caller `request.promptProfile` overrides (`qualityPrefix` / `styleSuffix` / `negativeBaseline`) win over Q35 NSFW defaults.
5. **Schema parity across 3 schemas + `prompts.test.ts` + `anima38b-eval.ts` + non-Q35 no-op** (Task 3): Non-boolean `nsfw` fails with `draw_nsfw`; `nsfw: null` in `pickCloudDrawArgs` normalizes to omitted; `schema.json` equals `agents/draw/tools.json` `draw.parameters` (13 keys); `test/prompts.test.ts` & `test/anima38b-eval.test.ts` pass; non-Q35 backends silently ignore `nsfw: true`.

## File Structure

- **Create** `src/tools/draw/backends/anima3.8b-q35/nsfw.ts` — Pure Q35 NSFW mode detector (`isQ35NsfwRequest`), stray `explicit` stripper (`stripExplicitRatingTag`), conflict-aware negative builder (`buildQ35NsfwNegative`), profile resolver (`resolveQ35NsfwProfile`), and slot adapter (`resolveQ35NsfwSlots`).
- **Modify** `src/tools/draw/backends/types.ts` — Add optional `readonly nsfw?: boolean` to `DrawBuildRequest`.
- **Modify** `src/tools/draw/backends/anima3.8b-q35/index.ts` — Call `resolveQ35NsfwSlots` inside `renderTextSlots` (≤ 4 net added lines; stays ≤ 673 / 676 LOC).
- **Modify** `src/tools/draw/prepare.ts` — Add `nsfw?: boolean` to `DrawArgs` and `ResolvedDrawRequest`, validate boolean via `messages["draw_nsfw"]`, forward to `backend.buildGraph`.
- **Modify** `src/tools/draw/cloud-args.ts` — Add `"nsfw"` to `CLOUD_DRAW_ARG_KEYS`.
- **Modify** `src/tools/draw/tool.ts` — Add `nsfw?: boolean` to `DrawToolArgs`.
- **Modify** `src/tools/draw/messages.json` — Add `"draw_nsfw"` validation error copy.
- **Modify** `src/tools/draw/schema.json` & `agents/draw/tools.json` — Add identical optional boolean `nsfw` property.
- **Modify** `agents/local-draw/tool.json` — Add optional boolean `nsfw` property for `/draw`.
- **Modify** `scripts/experiments/anima38b-eval.ts` — Forward `resolved.nsfw` in `buildGraphWithProfile` (`commonFields`).
- **Modify** `agents/draw-model-guides.md` — Update ONLY the `## DeltaMix 3.8B Q35 V6` section with the SFW/NSFW dual-mode writing protocol.
- **Modify** `test/draw-backends-q35.test.ts`, `test/draw-models.test.ts`, `test/prompts.test.ts` — Pin unit, contract, conflict-guard, schema-parity, and guide assertions.

---

### Task 1: Create `anima3.8b-q35/nsfw.ts` Pure Policy Module

**Depends on:** `none`

**Files:**
- Create: `src/tools/draw/backends/anima3.8b-q35/nsfw.ts`
- Test: `test/draw-backends-q35.test.ts`

**Interfaces:**
- Consumes: `DrawPromptProfile` from `../types.ts`
- Produces:
  - `export const Q35_NSFW_STYLE_SUFFIX: string` (`"flat colors, masterpiece, absurdres"`)
  - `export const Q35_NSFW_NEGATIVE_TOKENS: readonly string[]`
  - `export function isQ35NsfwRequest(input: { readonly nsfw?: boolean; readonly prompt: string; readonly description?: string; readonly pos?: string; readonly roleInject?: string }): boolean`
  - `export function stripExplicitRatingTag(text: string): string`
  - `export function buildQ35NsfwNegative(positiveText: string): string`
  - `export function resolveQ35NsfwProfile(input: { readonly nsfw?: boolean; readonly prompt: string; readonly description?: string; readonly pos?: string; readonly roleInject?: string; readonly promptProfile?: DrawPromptProfile }): { readonly active: boolean; readonly promptProfile?: DrawPromptProfile }`
  - `export function resolveQ35NsfwSlots(input: { readonly nsfw?: boolean; readonly prompt: string; readonly description: string; readonly body: readonly (string | undefined)[]; readonly pos?: string; readonly roleInject?: string; readonly promptProfile?: DrawPromptProfile }): { readonly active: boolean; readonly body: readonly (string | undefined)[]; readonly pos?: string; readonly afterSuffix: readonly (string | undefined)[]; readonly promptProfile?: DrawPromptProfile }`

- [ ] **Step 1: Write failing unit tests for `nsfw.ts` in `test/draw-backends-q35.test.ts`**

Add tests covering:
- `isQ35NsfwRequest`:
  - `nsfw: true` → `true` even on plain `"1girl, solo, smile"`
  - `nsfw: false` → `false` even when prompt contains `"completely nude, sex"` (Review Focus #1)
  - `nsfw: undefined` + `"sensitive, 1girl, solo, white bikini, swimsuit, beach, cleavage, blush, hug, kiss, lingerie"` → `false` (Review Focus #3)
  - `nsfw: undefined` + false-positive guard: `"1girl, nude lipstick, nude heels, unisex jacket, sussex street"` → `false` (Review Focus #1)
  - `nsfw: undefined` + underscore forms: `"1girl, completely_nude, 1boy, doggy_style"`, `"spread_pussy"`, `"upright_straddle"` → `true`
  - `nsfw: undefined` + weighted form `"(sex:1.1)"`, `"(sex)"`, `description: "missionary sex"` → `true`
- `stripExplicitRatingTag`:
  - `"explicit, 1girl, completely nude, (sex)"` → `"1girl, completely nude, (sex)"`
  - `"1girl, explicit, 1boy, (explicit:1.2), bed"` → `"1girl, 1boy, bed"`
  - Preserves `(sex)`, `claude_girl`, `inexplicit`.
- `buildQ35NsfwNegative`:
  - Neutral positive returns exact 17-token negative string:
    `"worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sketch, pubic hair, old, early, mature female, adult female, dark theme, large breasts, shiny skin, comic"`
  - Conflict guard (both space and underscore forms, Review Focus #2):
    - `"1girl, huge_breasts, completely_nude, dark_theme"` omits `"large breasts"` and `"dark theme"`, keeps `"shiny skin"`, `"mature female"`, `"old"`, `"early"`, `"comic"`, `"sketch"`.
    - `"1girl, mature_female, completely nude, comic"` omits `"mature female"`, `"adult female"`, `"comic"`, keeps `"large breasts"`, `"dark theme"`, `"shiny skin"`.
    - `"1girl, sketch, monochrome, nude"` omits `"sketch"`, keeps `"comic"`, `"shiny skin"`.
- `resolveQ35NsfwProfile` & `resolveQ35NsfwSlots`:
  - SFW returns `{ active: false, body, pos, afterSuffix: description ? [] : [pos], promptProfile }`.
  - NSFW strips `explicit` from `body` and `pos`, includes `roleInject` in conflict guard (e.g. `roleInject: "large_breasts"` omits `"large breasts"`), puts `pos` into `body` when `description` is empty (`afterSuffix: []`), and lets defined caller `promptProfile` fields override Q35 NSFW defaults.

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `node --test test/draw-backends-q35.test.ts`
Expected: FAIL (`Cannot find module '.../anima3.8b-q35/nsfw.ts'`)

- [ ] **Step 3: Implement `src/tools/draw/backends/anima3.8b-q35/nsfw.ts`**

Implement exact pure functions:
- Helper `normalizeForMatch(text: string): string` replaces `_` with `" "` before matching `NSFW_TRIGGER_RE` and `CONFLICT_GUARDS`.
- `NSFW_TRIGGER_RE`:
  `/\b(?:nsfw|explicit|completely\s+nude|nude(?!\s+(?:lipstick|lip|lips|nails?|makeup|polish|shoes?|heels?|stockings?|pantyhose|tights?|tone|color|shade|palette))|naked|topless|bottomless|nipples?|areolae?|pussy|vagina(?:l)?|penis|cock|testicles?|sex|intercourse|penetration|cowgirl(?:\s+position)?|doggystyle|doggy\s+style|missionary(?:\s+position)?|paizuri|fellatio|blowjob|handjob|footjob|fingering|cunnilingus|masturbation|cum(?:shot|ming|splosion)?|creampie|ejaculation|ahegao|spread\s+pussy|upright\s+straddle|mating\s+press|gangbang|threesome)\b/i`
- `CONFLICT_GUARDS`:
  - `"large breasts"` ↔ `/\b(?:large|huge|gigantic|hyper)\s+breasts\b/i`
  - `"mature female"` ↔ `/\b(?:mature\s+female|milf)\b/i`
  - `"adult female"` ↔ `/\b(?:adult\s+female|mature\s+female|milf)\b/i`
  - `"dark theme"` ↔ `/\b(?:dark\s+theme|dark\s+background|night|night\s+sky|moonlight|dim\s+lighting|candlelight|neon\s+lights?|darkness)\b/i`
  - `"comic"` ↔ `/\b(?:comic|manga|4koma|greyscale)\b/i`
  - `"sketch"` ↔ `/\b(?:sketch|monochrome|lineart)\b/i`
- `stripExplicitRatingTag(text)`: splits by `,`, drops trimmed tokens matching `/^\(*explicit(?::[0-9.]+)?\)*$/i`, rejoins with `", "`.
- `resolveQ35NsfwSlots`: combines `resolveQ35NsfwProfile`, strips `explicit` from `body` and `pos` when `active`, and places `pos` before `styleSuffix` (`afterSuffix: []`, `body: description ? cleanBody : [...cleanBody, cleanPos]`) when `active` while keeping SFW `afterSuffix: description ? [] : [pos]` unchanged.

- [ ] **Step 4: Run tests and typecheck to verify Task 1 passes**

Run: `npm run typecheck && node --test test/draw-backends-q35.test.ts`
Expected: PASS

- [ ] **Step 5: Commit Task 1**

```bash
git1 add src/tools/draw/backends/anima3.8b-q35/nsfw.ts test/draw-backends-q35.test.ts
git1 commit -m "feat(draw): 新增 Q35 后端 NSFW 判定与去油配置模块"
```

---

### Task 2: Integrate Dual-Mode Profile into `anima3.8b-q35/index.ts` and `types.ts`

**Depends on:** `Task 1`

**Files:**
- Modify: `src/tools/draw/backends/types.ts` (add `readonly nsfw?: boolean` on `DrawBuildRequest`)
- Modify: `src/tools/draw/backends/anima3.8b-q35/index.ts` (wire `resolveQ35NsfwSlots` inside `renderTextSlots`, ≤ 4 net lines added so `split('\n').length ≤ 673 ≤ 676`)
- Test: `test/draw-backends-q35.test.ts`

**Interfaces:**
- Consumes: `resolveQ35NsfwSlots` from `./nsfw.ts`
- Produces: `DrawBuildRequest.nsfw?: boolean`; `anima38bQ35Backend.buildGraph` keeps SFW byte-identical and renders `D3` tail-style + conflict-guarded anti-oil negative across `single` / `fast` / `hd` / `ref` when NSFW.

- [ ] **Step 1: Write failing integration tests in `test/draw-backends-q35.test.ts`**

Add tests verifying `anima38bQ35Backend.buildGraph`:
- SFW request (`prompt: "1girl, solo, smile"`, `description: "Golden sunlight."`) → node `7` starts with `masterpiece, best quality, highres,` and ends with `Description: Golden sunlight.`; node `8` equals exact `single.json` SFW negative.
- NSFW request (`nsfw: true`, `prompt: "explicit, 1girl, completely nude, 1boy, (sex), bedroom"`, `description: "On a bed in a bright bedroom, the girl sits upright."`) across `single`, `fast`, `hd`, and `ref`:
  - Node `7` has NO `masterpiece, best quality, highres` prefix, NO `explicit` token, preserves `Description: On a bed in a bright bedroom, the girl sits upright.`, and ends with `. flat colors, masterpiece, absurdres` (exact `joinPromptSegments` behavior after `.`).
  - Without `description` (and with `pos: "explicit, sunlight"`): `explicit` stripped from `pos`, `sunlight` placed BEFORE `, flat colors, masterpiece, absurdres`, ending with `, flat colors, masterpiece, absurdres` (Review Focus #4).
  - Node `8` equals `Q35_NSFW_NEGATIVE_TOKENS.join(", ")` (+ `request.neg` when supplied); when `role.inject` contains `"large breasts"`, `"large breasts"` is omitted from node `8` (Review Focus #2).
  - Passes `validateAnimaQ35RuntimeInvariants`.
- Fallback (`nsfw: undefined` + `"1girl, completely_nude, nipples, 1boy, (sex)"`) activates NSFW mode; `nsfw: false` on same prompt stays SFW; `"sensitive, 1girl, solo, white bikini"` stays SFW.
- Explicit caller `request.promptProfile` overrides (`qualityPrefix: "custom_pre"`, `negativeBaseline: "custom_neg"`) win over Q35 NSFW defaults (Review Focus #4).
- Non-Q35 backend (`anima3.8b` V8) receives `nsfw: true` and produces byte-identical node `7` / `8` output compared to `nsfw: undefined`.

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `node --test test/draw-backends-q35.test.ts`
Expected: FAIL (Q35 still renders SFW prefix/negative on NSFW requests)

- [ ] **Step 3: Implement `DrawBuildRequest.nsfw` in `types.ts` and wire `resolveQ35NsfwSlots` in `anima3.8b-q35/index.ts`**

- In `src/tools/draw/backends/types.ts`: add `readonly nsfw?: boolean;` to `DrawBuildRequest`.
- In `src/tools/draw/backends/anima3.8b-q35/index.ts`:
  - Import `{ resolveQ35NsfwSlots }` from `./nsfw.ts`.
  - In `renderTextSlots`, call `resolveQ35NsfwSlots({ nsfw: request.nsfw, prompt: request.prompt, description, body, pos: request.pos, roleInject: request.role?.inject, promptProfile: request.promptProfile })` and pass its `body`, `pos`, `afterSuffix`, and `promptProfile` to `renderPromptTemplate` / `renderNegativeTemplate`.
  - Verify `node -e "console.log(require('fs').readFileSync('src/tools/draw/backends/anima3.8b-q35/index.ts','utf8').split('\n').length)"` ≤ 676.

- [ ] **Step 4: Run tests, workflow-json guard, and LOC guard to verify Task 2 passes**

Run: `npm run typecheck && node --test test/draw-backends-q35.test.ts test/draw-workflow-json.test.ts test/referee-slots.test.ts`
Expected: PASS

- [ ] **Step 5: Commit Task 2**

```bash
git1 add src/tools/draw/backends/types.ts src/tools/draw/backends/anima3.8b-q35/index.ts test/draw-backends-q35.test.ts
git1 commit -m "feat(draw): 接入 Q35 后端 SFW 与 NSFW 双模式模板切换"
```

---

### Task 3: Expose Optional `nsfw` Flag Across Draw Tool, Local `/draw`, and Eval Harness

**Depends on:** `Task 2`

**Files:**
- Modify: `src/tools/draw/messages.json` (add `draw_nsfw`)
- Modify: `src/tools/draw/prepare.ts` (`DrawArgs.nsfw`, `ResolvedDrawRequest.nsfw`, boolean validation via `messages["draw_nsfw"]`, forward in `resolveDrawRequest` and `buildDrawGraph`)
- Modify: `src/tools/draw/cloud-args.ts` (add `"nsfw"` to `CLOUD_DRAW_ARG_KEYS`)
- Modify: `src/tools/draw/tool.ts` (add `nsfw?: boolean` to `DrawToolArgs`)
- Modify: `src/tools/draw/schema.json` (add `nsfw` boolean property)
- Modify: `agents/draw/tools.json` (mirror `nsfw` boolean property in `draw.parameters` identically to `schema.json`)
- Modify: `agents/local-draw/tool.json` (add `nsfw` boolean property)
- Modify: `scripts/experiments/anima38b-eval.ts` (forward `resolved.nsfw` in `buildGraphWithProfile` `commonFields`)
- Test: `test/draw-models.test.ts`, `test/prompts.test.ts`, `test/draw-backends-q35.test.ts`, `test/draw-tool.test.ts`, `test/local-draw-llm.test.ts`, `test/anima38b-eval.test.ts`

**Interfaces:**
- Consumes: `DrawBuildRequest.nsfw` from Task 2
- Produces: End-to-end `nsfw?: boolean` propagation across `/draw` (`local-draw/tool.json`), cloud `draw` (`schema.json` / `agents/draw/tools.json` → `cloud-args.ts`), `prepare.ts`, and `scripts/experiments/anima38b-eval.ts`.

- [ ] **Step 1: Write failing tests for `nsfw` schema & arg validation in `test/draw-models.test.ts`, `test/prompts.test.ts`, and `test/draw-backends-q35.test.ts`**

Add/update assertions:
- `test/draw-models.test.ts`: update expected sorted and ordered key arrays of `src/tools/draw/schema.json` and `agents/draw/tools.json` to include `"nsfw"` (13 properties, placed right after `"fast"`, `type: "boolean"`, not in `required`, `schema.json` equals `agents/draw/tools.json` `draw.parameters`); assert `agents/local-draw/tool.json` exposes optional boolean `nsfw`.
- `test/prompts.test.ts:529`: update expected sorted key list of `agents/draw/tools.json` `draw` tool to include `"nsfw"` and assert `schema.parameters.properties.nsfw?.type === "boolean"`.
- `test/draw-backends-q35.test.ts`:
  - `resolveDrawRequest({ prompt: "1girl, solo", nsfw: true }, ...)` preserves `resolved.nsfw === true` and `buildDrawGraph(resolved)` activates Q35 NSFW mode;
  - `resolveDrawRequest({ prompt: "1girl, solo", nsfw: "yes" as any }, ...)` throws `draw_nsfw`;
  - `pickCloudDrawArgs({ prompt: "1girl", nsfw: null }, ...)` normalizes `nsfw` to omitted while preserving `nsfw: true` / `nsfw: false` (Review Focus #5).

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/draw-models.test.ts test/prompts.test.ts test/draw-backends-q35.test.ts`
Expected: FAIL

- [ ] **Step 3: Wire `nsfw` across messages, prepare, cloud-args, tool, all 3 JSON schemas, and `anima38b-eval.ts`**

- `src/tools/draw/messages.json`: add `"draw_nsfw": "nsfw 开关必须是 true 或 false（仅裸露 / 露点 / 性行为等 R18 画面传 true，日常与泳装轻度擦边省略）"`.
- `src/tools/draw/prepare.ts`: add `nsfw?: boolean;` to `DrawArgs` & `ResolvedDrawRequest`; validate `if (args.nsfw !== undefined && typeof args.nsfw !== "boolean") throw new Error(messages["draw_nsfw"] ?? "draw_nsfw");`; forward in `resolveDrawRequest` and `buildDrawGraph`.
- `src/tools/draw/cloud-args.ts`: add `"nsfw"` to `CLOUD_DRAW_ARG_KEYS`.
- `src/tools/draw/tool.ts`: add `nsfw?: boolean;` to `DrawToolArgs`.
- `src/tools/draw/schema.json` & `agents/draw/tools.json`: add identical `"nsfw": { "type": "boolean", "description": "可选：R18 裸露 / 露点 / 性行为画面传 true，启用底模专属 NSFW 去油配置；日常 SFW 与泳装等轻度擦边省略（默认 false）" }` right after `"fast"`.
- `agents/local-draw/tool.json`: add `"nsfw": { "type": "boolean", "description": "可选：仅裸露 / 露点 / 性行为等 R18 画面传 true（供支持双模式的底模切换 NSFW 去油配置）；日常 SFW 与泳装轻度擦边省略" }`.
- `scripts/experiments/anima38b-eval.ts`: in `buildGraphWithProfile` (`commonFields`), forward `...(resolved.nsfw !== undefined ? { nsfw: resolved.nsfw } : {})`.

- [ ] **Step 4: Run tests, prompt check, and typecheck to verify Task 3 passes**

Run: `npm run typecheck && npm run prompts && node --test test/draw-models.test.ts test/prompts.test.ts test/draw-backends-q35.test.ts test/draw-tool.test.ts test/local-draw-llm.test.ts test/anima38b-eval.test.ts test/no-embedded-prompts.test.ts`
Expected: PASS

- [ ] **Step 5: Commit Task 3**

```bash
git1 add src/tools/draw/messages.json src/tools/draw/prepare.ts src/tools/draw/cloud-args.ts src/tools/draw/tool.ts src/tools/draw/schema.json agents/draw/tools.json agents/local-draw/tool.json scripts/experiments/anima38b-eval.ts test/draw-models.test.ts test/prompts.test.ts test/draw-backends-q35.test.ts
git1 commit -m "feat(draw): 暴露可选 nsfw 开关并透传至画图后端"
```

---

### Task 4: Update Q35 Model Guide (`agents/draw-model-guides.md`), Verify Full Gates & Live 3-Tier Smoke

**Depends on:** `Task 3`

**Files:**
- Modify: `agents/draw-model-guides.md` (ONLY `## DeltaMix 3.8B Q35 V6` section; do NOT touch `## oneObsessionAnima_v30` or `## DeltaMix 3.8B V8`!)
- Modify: `test/draw-models.test.ts` (add assertion for the 4th NSFW bullet under `DeltaMix 3.8B Q35 V6`)

**Interfaces:**
- Consumes: `nsfw` boolean parameter & Q35 dual-mode behavior from Tasks 1–3
- Produces: Verified Q35 dual-mode prompt guide + green full `npm test` + zero sibling SHA-256 drift + live 5090D 3-tier ComfyUI smoke verification.

- [ ] **Step 1: Write failing guide assertion in `test/draw-models.test.ts`**

Add assertion for `lines[q35Idx + 4]!` matching `/^ {2}- \*\*R18 \/ NSFW 裸露与性行为双模式\*\*.*nsfw: true.*35–60 词/` while keeping the first 3 Q35 bullets and ALL `V8` / `v30` assertions untouched.

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `node --test test/draw-models.test.ts`
Expected: FAIL (missing 4th bullet under `## DeltaMix 3.8B Q35 V6`)

- [ ] **Step 3: Update `## DeltaMix 3.8B Q35 V6` in `agents/draw-model-guides.md`**

Keep the first 3 bullets verbatim (SFW guidance) and append a 4th bullet:
```markdown
- **R18 / NSFW 裸露与性行为双模式**：涉及全裸、露点或性行为互动时必须传 `nsfw: true`（日常 SFW 与泳装等轻度擦边不要传），由宿主自动切换尾压 `flat colors, masterpiece, absurdres` 与去油负向；此时 `prompt` 只写简洁核心 tag（人物外貌/状态、`(sex)` 等核心互动、表情与基础场景），**不要写 `explicit`**；复杂双人构图仍需写 `description`，但**必须严格限定为 35–60 词纯空间/体位/手位/视角白描**（只写谁在哪、动作与手部落点、视线表情、衣着与基础场景），**严禁写任何光影、阴影、肤质、汗光或氛围文学描写**（如 `warm/golden lighting`、`dramatic shadows`、`rim light`、`glistening/glowing skin`、`beads of sweat`、`passionate`、`rich highlights`），防止画风滑向暗沉油腻。
```

- [ ] **Step 4: Run verification gates & check sibling SHA-256 zero drift**

Run:
```bash
npm run typecheck && npm run prompts
node --test test/draw-backends-*.test.ts test/draw-workflow-json.test.ts test/draw-models.test.ts test/draw-tool.test.ts test/prompts.test.ts test/no-embedded-prompts.test.ts test/referee-slots.test.ts
sha256sum agents/local-draw/system.md agents/local-draw/retry.md src/tools/draw/backends/anima3.8b/single.json
awk '/^## DeltaMix 3\.8B V8/{f=1} f{print}' agents/draw-model-guides.md | sha256sum
```
Expected: All tests PASS, all 4 SHA-256 hashes match Global Constraints #1 byte-for-byte.

- [ ] **Step 5: Run live 3-tier ComfyUI smoke test (`single-fast`, `single`, `single-hd`) on 5090D for Q35 NSFW**

Verify `buildDrawGraph` output for Q35 NSFW (`nsfw: true`, dry spatial `description`) against real ComfyUI (`127.0.0.1:8188` on `linux`) on `fast`, `single`, and `hd` modes (1 real image each, exit 0, valid PNG, zero missing nodes/models).

- [ ] **Step 6: Run full repo test suite and commit Task 4**

Run: `npm test`
Expected: Full suite PASS, zero failures.

```bash
git1 add agents/draw-model-guides.md test/draw-models.test.ts
git1 commit -m "docs(draw): 补充 Q35 V6 NSFW 纯空间描述双模式指南"
```
