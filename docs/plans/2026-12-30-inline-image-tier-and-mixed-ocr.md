# Inline Image Tier, Mixed-Image OCR Supplement & Router Fallback Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Cut main-speaker visual input tokens by splitting static image shrinking into a `768px` inline preview tier (keeping `look` at detail tier), attach bounded OCR supplement text for mixed text+image pictures so small text remains accurate at low resolution, and add `fallbacks.router` so router outages never fall back to expensive `gemini-helium`.

**Architecture:** `IMAGE_SPEC` and `planStaticImageScale` gain an optional `tier: StaticImageTier = "detail"` (`"detail" | "inline"`), threaded through both Linux `image-worker.ts` and macOS `shrink-image.ts` via a convenience `shrinkForInlineAsync` used by `round-images.ts` and `async-jobs.ts` while `look` stays on `"detail"`. `classifyOcrResult` adds a bounded `supplementText` (`!pureText`, `cleanedCharCount >= 20`, `meanConfidence >= 0.35`, max `600` code points, no `faceCount` gate) that `planInlineImages` emits into fenced `ocrAttachments` keyed to the assigned `#n` image number without entering `ocrTexts`. `config/models.example.json` documents `fallbacks.router`, and production `~/yugang/config/models.json` is updated on macmini during deployment/ops handoff.

**Tech Stack:** TypeScript (Node native `node:test`), `sharp` (`image-worker.ts`), macOS `sips` (`shrink-image.ts`), `prompt/messages/round-input.jsonc` (`npm run prompts`), AST literal-guard (`test/no-embedded-prompts.test.ts`).

**Spec:** Conversation diagnosis & user approval (2026-12-30).

## Global Constraints

- All model-visible strings MUST live in `prompt/messages/round-input.jsonc` (zero inline Chinese/instruction literals in `src/`, guarded by `test/no-embedded-prompts.test.ts`); run `npm run prompts` after any prompt edit.
- Keep `planStaticImageScale(w, h)` and `shrinkForModelAsync({ file, signal })` default tier = `"detail"` so `look`, `meme_import`, `worker/image-tools`, and existing detail-tier tests remain 100% backward-compatible.
- Never put mixed-image refs into `ocrTexts` (reserved strictly for base64-skipped `pureText` images); mixed images keep `[图片#N ref]` + `[图片#N 压缩图]` and only emit `[图片#N 辅助OCR文字...]` inside fenced `ocrAttachments` when actually assigned a number `n`.
- All OCR text MUST come from `cleanOcrLine` (sanitized + neutralized against spoofed `<system*>` and control tags) and remain inside `<untrusted_group_chat>` via `ocrAttachments` so system-prompt prefix caching is untouched.
- GIFs remain excluded from OCR (`!ref.toLowerCase().endsWith(".gif")`) and keep `GIF_FRAME_LONG_SIDE = 640`.
- `config/models.json` on macmini contains local runtime state and is never committed; only `config/models.example.json` changes in git. Git commits follow `type(scope): 中文祈使句` with no AI attribution.

## Review Focus

1. **Failed/skipped/GIF mixed images must never emit dangling `#N` OCR supplement blocks** — if `shrink` fails or the image overflows `maxImages`, its `supplementText` must not appear in `ocrAttachments` (pinned in Task 2).
2. **Mixed-image OCR supplement must respect total round char budget (`INLINE_OCR_TOTAL_MAX_CHARS = 6000`) and per-image cap (`600` code points) and block cap (`INLINE_OCR_SUPPLEMENT_MAX_BLOCKS = 4`)** — `pureText` blocks consume budget first; supplements truncate or stop cleanly when remaining budget hits 0 (pinned in Task 2).
3. **Mixed images with faces (`faceCount > 0`) MUST still receive OCR supplements** — unlike `pureText` (which requires `faceCount === 0`), anime/photo memes with faces still send the `768px` image and need small-text OCR help (pinned in Task 2).
4. **Cross-platform parity between Linux `sharp` worker (`image-worker.ts`) and macOS `sips` (`shrink-image.ts`)** — both backends must consume `planStaticImageScale(w, h, tier)` with identical `IMAGE_SPEC` inline constants, never upscale small images (`≤768px`), convert resized PNGs to `q88` JPEG, and produce identical visual dimensions for EXIF `orientation=6` resized images (Linux `sharp` physically normalizes via `.rotate()` stripping orientation; macOS `sips` preserves existing visual-parity `-Z` contract) (pinned in Task 1).
5. **Default `shrinkForModelAsync` callers (`look` tool, existing tests) must stay on `"detail"` tier (`1280px / 1.64MP / 2.6MP`)** — only `planInlineImages`/`planRoundImages` and `loadDeliveredDrawImageBlocks` switch default to `shrinkForInlineAsync` (pinned in Task 1).

## File Structure

- `src/media/image-ops.ts`: Add `StaticImageTier`, inline tier constants on `IMAGE_SPEC`, optional `tier` parameter on `planStaticImageScale` and `shrinkViaWorkerAsync` / `runWorkerRawAsync`.
- `src/media/image-worker.ts`: Accept optional `tier?: StaticImageTier` on `WorkerRequestMessage` (`op: "shrink"`) and pass to `planStaticImageScale(sz.w, sz.h, tier)`.
- `src/media/shrink-image.ts`: Accept optional `tier?: StaticImageTier` on `shrinkForModelAsync` and export `shrinkForInlineAsync`.
- `src/qq/round-images.ts`: Default `planInlineImages`/`planRoundImages` to `shrinkForInlineAsync`; collect mixed-image OCR supplements for numbered static images and emit bounded blocks into `ocrAttachments`.
- `src/app/async-jobs.ts`: Default `loadDeliveredDrawImageBlocks` `shrink` parameter to `shrinkForInlineAsync`.
- `src/media/ocr.ts`: Add `supplementText?: string` and `supplementTruncated?: boolean` to `OcrClassification` in `classifyOcrResult`.
- `src/channel/model-input.ts` & `prompt/messages/round-input.jsonc`: Add `image_ocr_supplement_block` template and `ocrSupplementBlockOf(n, text, truncated, messages)`.
- `config/models.example.json`: Add `models.fallbacks.router` example entry.
- Tests: `test/image-compression.test.ts`, `test/ocr.test.ts`, `test/round-images.test.ts`, `test/inbound-ocr.test.ts`, `test/model-input.test.ts`, `test/no-embedded-prompts.test.ts`.

---

### Task 1: Split Static Image Shrink into `"detail"` and `"inline"` Tiers

**Depends on:** `none`

**Files:**
- Modify: `src/media/image-ops.ts:31-108,350-430`
- Modify: `src/media/image-worker.ts:36-45,118-175,240-275`
- Modify: `src/media/shrink-image.ts:75-140`
- Modify: `src/qq/round-images.ts:8-10,215-230,330-345`
- Modify: `src/app/async-jobs.ts:200-215`
- Test: `test/image-compression.test.ts`

**Interfaces:**
- Produces in `src/media/image-ops.ts`:
  - `export type StaticImageTier = "detail" | "inline";`
  - `IMAGE_SPEC` new keys:
    - `inlineTriggerLongSide: 768`
    - `inlineNormalPixelBudget: 768 * 768` (`589_824`)
    - `inlineNormalShortSideCap: 768`
    - `inlineNormalLongSideCap: 768`
    - `inlineLongPixelBudget: 768 * 1536` (`1_179_648`)
    - `inlineLongShortSideCap: 512`
    - `inlineLongSideHardCap: 2048`
  - `planStaticImageScale(width: number, height: number, tier: StaticImageTier = "detail"): StaticImageScalePlan`
  - `shrinkViaWorkerAsync(file: string, signal?: AbortSignal, tier: StaticImageTier = "detail"): Promise<WorkerResult>`
- Produces in `src/media/shrink-image.ts`:
  - `shrinkForModelAsync(input: { file: string; signal?: AbortSignal; tier?: StaticImageTier }): Promise<ShrinkResult>`
  - `shrinkForInlineAsync(input: { file: string; signal?: AbortSignal }): Promise<ShrinkResult>`

- [ ] **Step 1: Write failing tests in `test/image-compression.test.ts`**
  Add tests verifying:
  1. `planStaticImageScale(w, h, "inline")`:
     - `500x500` / `768x512` → `resize: false` (no upscaling);
     - `1280x720` (16:9) → `resize: true, width: 768, height: 432`;
     - `1080x1440` (3:4) → `resize: true, width: 576, height: 768`;
     - `1466x817` → `resize: true, width: 768, height: 428`;
     - `816x3185` (long image `L/S > 2.5`) → `resize: true, width: 512, height: 1998`;
     - Default `planStaticImageScale(1280, 720)` (omitted tier) remains `resize: false` (`"detail"`).
  2. Real image shrink via `shrinkViaWorkerAsync(png1080x1440, undefined, "inline")` and `shrinkForInlineAsync({ file: png1080x1440 })` both output `image/jpeg` with dimensions `576x768`, while `shrinkForModelAsync({ file: png1080x1440 })` stays `image/png` `1080x1440`.
  3. EXIF `orientation=6` (`1440x1080` raw JPEG → visual `1080x1440`) triggering `"inline"` resize: `shrinkViaWorkerAsync(..., "inline")` outputs physically rotated `576x768` with no orientation tag (or `1`); on macOS `shrinkForInlineAsync` produces visual dimensions `576x768` (swapping raw width/height when orientation is 5–8), documenting visual-dimension parity between backends.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/image-compression.test.ts`
  Expected: FAIL (`shrinkForInlineAsync` not exported / `planStaticImageScale` ignores `"inline"`).

- [ ] **Step 3: Implement `"inline"` tier across `image-ops.ts`, `image-worker.ts`, `shrink-image.ts`, and wire defaults in `round-images.ts` + `async-jobs.ts`**
  - Update `IMAGE_SPEC` and `planStaticImageScale(width, height, tier = "detail")` in `src/media/image-ops.ts`.
  - Add optional `tier?: StaticImageTier` to `WorkerRequestMessage` (`op === "shrink"`) and pass through `runWorkerRawAsync` / `shrinkViaWorkerAsync` / `opShrink`.
  - Update `shrinkForModelAsync` to accept `tier?: StaticImageTier` (passing to both `shrinkViaWorkerAsync` and macOS `planStaticImageScale`) and export `shrinkForInlineAsync`.
  - Switch default `shrink` parameter in `planInlineImages`, `planRoundImages` (`src/qq/round-images.ts`), and `loadDeliveredDrawImageBlocks` (`src/app/async-jobs.ts`) to `shrinkForInlineAsync`. Keep `src/tools/look/tool.ts` on `shrinkForModelAsync` (`"detail"`).

- [ ] **Step 4: Run tests and typecheck**
  Run: `npm run typecheck && node --test test/image-compression.test.ts test/media-hardening.test.ts test/worker-image-tools.test.ts`
  Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/media/image-ops.ts src/media/image-worker.ts src/media/shrink-image.ts src/qq/round-images.ts src/app/async-jobs.ts test/image-compression.test.ts
  git1 commit -m "feat(media): 拆分静态图内联预览768档与look高清档"
  ```

---

### Task 2: Attach Bounded OCR Supplement Text for Mixed Images

**Depends on:** `Task 1` (shares `src/qq/round-images.ts`)

**Files:**
- Modify: `src/media/ocr.ts:23-60,120-175`
- Modify: `prompt/messages/round-input.jsonc:68-82`
- Modify: `src/channel/model-input.ts:185-205`
- Modify: `src/qq/round-images.ts:10-35,245-330`
- Test: `test/ocr.test.ts`, `test/round-images.test.ts`, `test/model-input.test.ts`

**Interfaces:**
- Consumes: `planInlineImages` in `src/qq/round-images.ts`, `cleanOcrLine` / `truncateCodePoints` in `src/media/ocr.ts`, `image_ocr_truncated` in `prompt/messages/round-input.jsonc`.
- Produces:
  - In `src/media/ocr.ts`:
    - Constants: `SUPPLEMENT_MIN_CLEANED_CHARS = 20`, `SUPPLEMENT_MIN_MEAN_CONFIDENCE = 0.35`, `SUPPLEMENT_TEXT_MAX_CODE_POINTS = 600`.
    - `cleanOcrLine` preserves line-level truncation signal (e.g., returns `{ text: string; truncated: boolean }` or checks code-point length > `LINE_CLEAN_MAX` before clamping) so a single 601-code-point line still sets `supplementTruncated: true`.
    - `OcrClassification` optional fields: `readonly supplementText?: string; readonly supplementTruncated?: boolean;` (populated iff `!pureText && cleanedCharCount >= 20 && meanConfidence >= 0.35`; no `faceCount` restriction; `supplementTruncated` is `true` whenever either a source line was line-clamped or `joined` exceeded `600` code points, without splitting UTF-16 surrogate pairs).
  - In `prompt/messages/round-input.jsonc` (`image_input` group):
    - `"image_ocr_supplement_block": "[图片#{{n}} 辅助OCR文字（供核对小字，画面以压缩图为准）]\n{{text}}"`
  - In `src/channel/model-input.ts`:
    - `export function ocrSupplementBlockOf(n: number, text: string, truncated: boolean, messages: MessageTable): string`
  - In `src/qq/round-images.ts`:
    - `export const INLINE_OCR_SUPPLEMENT_MAX_BLOCKS = 4;`
    - When a non-GIF static image has `!ocr.pureText && ocr.supplementText` and is successfully numbered `#n` in `processed` (`item.kind === "image"`), append `ocrSupplementBlockOf(n, clippedText, truncated, messages)` to `ocrAttachments` while respecting `INLINE_OCR_SUPPLEMENT_MAX_BLOCKS` and remaining `remainingOcrChars` budget (never adding it to `ocrTexts`).

- [ ] **Step 1: Write failing tests in `test/ocr.test.ts` and `test/round-images.test.ts`**
  Cover all Review Focus cases:
  1. Mixed image (`nonTextVisualRatio: 0.38`, `cleanedCharCount: 178`, `meanConfidence: 0.57`, even with `faceCount: 1`) → `pureText: false`, `supplementText` populated.
  2. Truncation edge cases in `classifyOcrResult`: single line with `601` code points → `supplementTruncated: true`; multiple short lines totaling `> 600` code points → truncated to `600` code points with `supplementTruncated: true`; surrogate-pair emoji at boundary `600` does not split into broken half-surrogates.
  3. Pure image with tiny watermark (`cleanedCharCount: 12`) or low confidence (`meanConfidence: 0.20`) or `pureText: true` → `supplementText: undefined`.
  4. `planInlineImages` with mixed image → image IS included in `blocks` + `numbers` (`#1`), NOT in `ocrTexts`, line tag stays `[图片#1 ref]`, and `ocrAttachments` includes `[图片#1 辅助OCR文字（供核对小字，画面以压缩图为准）]\n...`.
  5. Failed `shrink` or `maxImages` overflow mixed image → NOT numbered and NO dangling supplement block in `ocrAttachments`.
  6. Budget enforcement: `pureText` consumes `INLINE_OCR_TOTAL_MAX_CHARS` first; supplements truncate against remaining chars (emitting `image_ocr_truncated`) and stop at `INLINE_OCR_SUPPLEMENT_MAX_BLOCKS = 4`; GIFs still skip OCR.
  7. End-to-end assembly test (`planRoundImages` + `withContext` / `renderMessageList`): combines mixed image, `sameSent`, and `quoted`/`forward` — asserts supplement `#n` matches inline image number, appears strictly inside `<untrusted_group_chat>` fence in order, deduplicates same `ref`, never puts mixed ref into `ocrTexts`, and drops supplement on shrink failure / `maxImages` overflow.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `node --test test/ocr.test.ts test/round-images.test.ts test/inbound-ocr.test.ts test/model-input.test.ts`
  Expected: FAIL (`supplementText` undefined / `ocrSupplementBlockOf` not defined).

- [ ] **Step 3: Implement `ocr.ts`, `round-input.jsonc`, `model-input.ts`, and `round-images.ts`**
  - Update `cleanOcrLine` and `classifyOcrResult` (`src/media/ocr.ts`) to compute `supplementText` and `supplementTruncated` preserving single-line truncation.
  - Add `image_ocr_supplement_block` to `prompt/messages/round-input.jsonc` and `ocrSupplementBlockOf` to `src/channel/model-input.ts`.
  - Record candidate supplements by `ref` during the OCR pass in `planInlineImages`, then emit into `ocrAttachments` inside the final `processed` numbering loop only for `item.kind === "image"` with remaining block & char budget.

- [ ] **Step 4: Run prompts check, AST guard, typecheck, and OCR/round-images tests**
  Run: `npm run prompts && npm run typecheck && node --test test/no-embedded-prompts.test.ts test/ocr.test.ts test/round-images.test.ts test/inbound-ocr.test.ts test/model-input.test.ts`
  Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git1 add src/media/ocr.ts prompt/messages/round-input.jsonc src/channel/model-input.ts src/qq/round-images.ts test/ocr.test.ts test/round-images.test.ts
  git1 commit -m "feat(ocr): 为内联混合图补充有界OCR辅助文字"
  ```

---

### Task 3: Document `fallbacks.router` Example & Prepare Production Config Update

**Depends on:** `none` *(parallelizable with Task 1–2)*

**Files:**
- Modify: `config/models.example.json:30-45`
- Test: `test/models-config.test.ts` (or existing models config schema test — verify exact path)

- [ ] **Step 1: Add `router` fallback chain to `config/models.example.json`**
  Under `models.fallbacks`, add:
  ```json
  "router": [
    {
      "provider": "qwen-token-plan-cn",
      "model": "qwen3.8-flash",
      "thinking": "off"
    },
    {
      "provider": "zai-coding-cn",
      "model": "glm-5.3-flash"
    }
  ]
  ```
  Verify `config/models.example.json` parses cleanly against existing model config tests.

- [ ] **Step 2: Run full verification suite**
  Run: `npm run typecheck && npm run prompts && npm test`
  Expected: All tests PASS with 0 failures.

- [ ] **Step 3: Commit**
  ```bash
  git1 add config/models.example.json
  git1 commit -m "docs(config): 在模型配置模板补充router兜底链示例"
  ```

- [ ] **Step 4: Production config & deploy (only after final review & user confirmation)**
  On macmini `~/yugang/config/models.json`, add `models.fallbacks.router` (`qwen-token-plan-cn/qwen3.8-flash` → `zai-coding-cn/glm-5.3-flash` → `deepseek/deepseek-flash`), then run standard `.agents/skills/ops/scripts/fish.sh deploy` when user confirms go-live.

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker` (`tier: "heavy"`, `readOnly: true`, `Kimi-K3.1-Pro` max thinking, task `9e05d49e-5d08-4a56-85dd-73aafdb075e6`).
- **Findings Applied (all 3 Important + 1 Suggestion resolved):**
  1. *(Important)* Clarified EXIF `orientation=6` visual-parity contract between Linux `sharp` and macOS `sips` and added dual-backend resize test in Task 1.
  2. *(Important)* Preserved per-line `LINE_CLEAN_MAX` truncation flag in `cleanOcrLine` so single 601-code-point lines accurately set `supplementTruncated: true`, plus surrogate-pair & shared-budget tests in Task 2.
  3. *(Important)* Pinned exact test paths (`test/ocr.test.ts`, `test/round-images.test.ts`, `test/inbound-ocr.test.ts`, `test/model-input.test.ts`) in Task 2 Step 2/4 commands.
  4. *(Suggestion)* Added end-to-end `planRoundImages` + `withContext` assembly test in Task 2 covering `mixed + sameSent + quoted/forward`.
- **Unresolved findings:** None.
