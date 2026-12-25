# Anima 3.8B V8 (`anima3.8b`) Pipeline Tuning & Quality Evaluation Plan

> **Goal**: Build a rigorous, reproducible finished-image & prompt quality evaluation system for `anima3.8b` (`DeltaMix 3.8B V8`), empirically diagnose current bottlenecks end-to-end on the local RTX 5090 D (`http://127.0.0.1:8895` Q8_0 LLM + `http://127.0.0.1:8188` ComfyUI), and deeply tune the local Q8 LLM prompting & `anima3.8b` pipeline so generated prompts and images measurably improve across a 12-case benchmark.
>
> **Architecture & Verified Ground Truth**:
> - `DeltaMix 3.8B V8.safetensors` is a **52-block depth-expanded Anima DiT** driven by **Qwen3 0.6B ONLY** (`qwen_3_06b_base.safetensors`) + `qwen_image_vae.safetensors` (NOT the Qwen3.5-4B dual-encoder used by `anima3.8b-q35`).
> - Inside ComfyUI (`comfy/text_encoders/anima.py` & `comfy/ldm/anima/model.py`), `qwen3_06b` resets `(tag:w)` weights to `1.0` while `t5xxl` passes parsed weights post-adapter (`out = out * t5xxl_weights`), and sequences shorter than 512 tokens are padded to 512 (no hard truncation, though training distribution is ≤512 tokens).
> - `HaDeSAnimaAttentionGuidance` patches cross-attention (`Q_pos` vs `K_neg, V_neg`), so the negative prompt directly guides cross-attention suppression in addition to CFG.
> - `agents/draw-model-guides.md` currently has **no `## DeltaMix 3.8B V8` section**, leaving the default backend (`DEFAULT_DRAW_BACKEND = "anima3.8b"`) with zero V8-specific LLM guidance.
> - Several concrete codebase gaps were identified in discovery:
>   1. Missing `## DeltaMix 3.8B V8` model guide in `agents/draw-model-guides.md`.
>   2. `agents/local-draw/retry.md:3` still states `仅用英文 Danbooru tag` unconditionally, conflicting with dual-slot `prompt` + `description`.
>   3. `src/tools/draw/backends/anima3.8b/index.ts:363-366, 484-487` appends single-character `roleInject` **after** the full natural-language `description` (`[normCommon, roleInject]`), unlike `buildChatGraph` and `multiSubject` which call `insertRoleAfterSubjectCount` right after `1girl, solo`.
>   4. `src/tools/draw/local-llm.ts:410-412` sends `chat_template_kwargs: { enable_thinking: true }` for `/draw` while `chat-fast-path` sends `reasoning_effort: "low"` — latency, token budget, and prompt quality trade-offs on Magnitude Q8 (`127.0.0.1:8895`) have not been benchmarked.
>   5. `src/tools/draw/backends/anima3.8b/index.ts:624` hardcodes `chat` mode `deadline: 10_000` despite `CHAT_DRAW_TIMEOUT_MS = 25_000` (check whether `single-chat` actually exceeds 10s on 5090D and respect `test/draw-backends.test.ts:189-231` if untouched or explicitly updated with tests).
>
> **Tech Stack**: Node.js native TypeScript (`node --test`, `tsc --noEmit`), ComfyUI `v0.44.0` (`127.0.0.1:8188`), Magnitude Q8_0 LLM (`local:export-q8_0:8c815a8e8088` via `127.0.0.1:8895`).
>
> **Stage ① Independent Plan Review**: Reviewed by `carbon-reviewer` (`Gemini Carbon (High)`). All 4 Critical (`C1`–`C4`), 6 Important (`I1`–`I6`), and 2 Minor (`M1`–`M2`) findings have been incorporated below before execution.
>
> **Global Constraints (Non-Negotiable)**:
> 1. All repo tests (`npm test`), prompt audits (`npm run prompts`), and type checks (`npm run typecheck`) MUST pass after every code/prompt change.
> 2. Strictly honor `AGENTS.md` prompt architecture: model-specific prompting rules belong in `agents/draw-model-guides.md` (`## DeltaMix 3.8B V8`), kept strictly **model-level** (`prompt` + `description` rules only, no `/draw`-only fields like `model`/`style`/RS `characters[]`, because cloud `agents/draw` also injects it when `drawMainBackend === "anima3.8b"`). General local-draw mechanics live in `agents/local-draw/`; zero inline prompt strings in `src/`.
> 3. Preserve `anima3.8b` hardware/safety invariants (`UNETLoader.weight_dtype === "default"`, `PatchSageAttention` `901`, `FBCACHE_PROFILES`, zero `ModelSamplingAuraFlow`, `test/draw-workflow-json.test.ts` cross-JSON consistency across all 7 JSONs).
> 4. Every ComfyUI experiment MUST execute serially through `execGraph` (respecting `/queue`) in **real production modes** (`C01–C11` in `single`, `C12` in `chat`; no `single-fast` proxy screening), AND post-patch **all** sampler seeds after `buildDrawGraph` using non-overlapping offsets (`seed`, `seed + 100_000`, `seed + 200_000` on nodes `"11"/"27"/"213"` or `"7"/"72"`).
> 5. **Explicit Promotion Gate**: Promote an ablation lever only if position-swapped blind A/B **Net Win Rate `(W - L) / N >= +15%`** (or non-inferior quality `|W - L|/N <= 5%` with `>= 30%` latency reduction for Exp C), **zero regression** on critical defect count, and positive/non-regressing generalization on the locked Held-Out Set (`H01–H06`).

---

## Part 1: Three-Layer Finished-Image & Prompt Quality Evaluation System

### Layer 1 — Automated Prompt & Pipeline Lint Diagnostics (Deterministic, 0–100 Health Score)
Computed automatically for every benchmark run by `scripts/experiments/anima38b-eval.ts`:
- **Structural Validity**: valid `draw` tool call on first attempt (`retries === 0`), zero Chinese characters, valid `ratio` / `character` / `clothes` / `shoes` choices vs case expectations.
- **Role / Solo / Pronoun Checks**:
  - `solo` present iff single-person case; strictly absent on multi-person cases (`C04`, `C05`).
  - Zero ambiguous pronouns (`\b(she|he|they|her|his|their)\b`) in multi-person `description`.
  - When `character` is expected: exact key selected, `Boolean(args.clothes) === expectedClothes` and `Boolean(args.shoes) === expectedShoes` (so omitted `undefined` passes as `false`), and compiled prompt places the first non-subject segment of `stripRoleSubjectTags(resolved.role.inject)` within the first 25% of tokens (not buried after prose).
- **V8 Prompt Hygiene**:
  - Zero workflow-duplicate quality suffix spam (`masterpiece`, `best quality`, `absurdres`, `highres`, `official art`, `score_7`).
  - Zero negative phrasing in positive slots (`\b(no|without|avoid)\b` with explicit whitelist for `\bno humans\b`, plus `bad hands`, `worst quality`).
  - Zero Danbooru underscore leaks checked on **raw `args.prompt`** (excluding `score_\d+` and `@artist`).
  - Zero heavy CLIP weight syntax `\(\S+:1\.[3-9]\)|\(\S+:[2-9]` (unweighted in Qwen3 0.6B, only distorts post-adapter T5 scaling).
  - Token/word budget compliance: `prompt` 12–55 words, `description` 0–95 words, total compiled prompt ≤ 240 words (~300 tokens, staying cleanly inside Qwen3 0.6B's attention sweet spot).
- **Operational Metrics**: LLM wall-clock latency (`ms`), pre-draw tool calls, `<think>`/`reasoning_content` + completion token counts, JSON truncation/validation retries, ComfyUI render latency (`ms`).

### Layer 2 — Five-Dimension Blind Visual Quality Rubric (1–5 Anchored Scale → 0–100 Composite)
Judges inspect **only** the Chinese user request + anonymized PNG image (blind to arm/prompt/config):

| Dim | Metric | Weight | Anchor 1 (Fail) | Anchor 3 (Passable) | Anchor 5 (Excellent) |
|---|---|---:|---|---|---|
| `D1` | **Prompt & Semantic Adherence** | 25% | Wrong count/identity/outfit or core action/setting missing | Core subject & setting present, 1–2 requested details drifted/missing | All requested elements (count, identity, outfit, pose, props, camera, setting, mood) faithfully realized |
| `D2` | **Anatomy, Hands & Structure** | 25% | Mutated hands/fingers, broken joints, warped face/eyes, duplicated limbs | Minor stiffness or slight finger ambiguity on secondary hand, silhouette clean | Clean anime anatomy, accurate fingers & natural hand poses, expressive symmetrical eyes/face |
| `D3` | **Line Art, Clarity & Artifact Hygiene** | 20% | Muddy/blurry, upscale/grid artifacts, melted textures, gibberish text/watermark | Generally crisp with minor local softness or slight background mush | Sharp intentional anime linework, clean edges, refined hair/fabric/eye detail, zero technical artifacts |
| `D4` | **Composition, Framing & Depth** | 15% | Bad crop (cut head/limbs), flat sticker-pasted feel, chaotic clutter | Reasonable framing & recognizable background, somewhat flat or generic | Deliberate anime key-visual framing, strong focal hierarchy, cohesive foreground-background depth |
| `D5` | **Lighting, Color & Requested Aesthetic Fidelity** | 15% | Fried neon overbake, muddy grey, plastic 3D/AI sheen, contradicts requested style/medium (e.g. glossy 2.5D on a watercolor request) | Pleasant standard anime coloring, slightly generic lighting or mild style drift | Cohesive expressive palette, consistent lighting/rim/ambient light, faithful to requested anime aesthetic/medium without overbaking |

- **Composite Score (0–100)**: `25 * (0.25*D1 + 0.25*D2 + 0.20*D3 + 0.15*D4 + 0.15*D5 - 1)` (so all-3s = 50, all-4s = 75, all-5s = 100).
- **Binary Hard-Defect Flags** (independent of numeric score):
  - `FAIL_COUNT`: wrong number of people
  - `FAIL_HANDS`: **gross visible deformity only** (fused claws, clearly ≥6 or ≤4 fingers on a focal hand, backwards palm/broken wrist; minor secondary-hand crease ambiguity stays `D2 = 3` without triggering `FAIL_HANDS`)
  - `FAIL_FACE`: deformed eyes/mouth/face distortion
  - `FAIL_BLEED`: multi-character hair/outfit/attribute bleed
  - `FAIL_OVERBAKE`: severe color burn / fried contrast
  - `FAIL_IDENTITY`: requested LoRA character unrecognizable or unwanted original outfit leak
  - `FAIL_GARBAGE`: gibberish text, watermark, severed floating objects
- **Pass Threshold**: `Composite >= 75` AND `0` critical defect flags (`FAIL_COUNT | FAIL_HANDS | FAIL_FACE | FAIL_BLEED | FAIL_IDENTITY`).

### Layer 3 — Position-Swapped Blind Pairwise A/B + Dual-Judge Calibration
- **Automated Local VLM Judge** (built into `scripts/experiments/anima38b-eval.ts`): preflight-verifies `127.0.0.1:8895` vision support, downscales PNGs to `maxLongEdge = 1280` before sending (preventing 8k context overflow / VRAM spikes), scores Layer 2 + defect flags (`temperature: 0.1`, `reasoning_effort: "low"`, JSON), and runs **position-swapped pairwise A/B** (`(A,B)` AND `(B,A)` — Win only when both orderings agree, otherwise Tie!).
- **Frontier Blind Visual Audit (Today's Tuning Gate)**: Parallel **Helium** blind visual evaluators inspect anonymized PNGs (`BLIND_xxx.png`, sealed `blind-map.json`) via `read_file`, scoring Layer 2 + randomized blind A/B preference, and **Carbon Reviewer** audits a stratified sample + checks rank correlation between Local Q8 VLM Judge and Frontier Blind Judges!

---

## Part 2: 12-Case Dev Benchmark (`C01–C12`) + 6-Case Locked Held-Out Set (`H01–H06`)

- **Screening sweeps**: 12 dev cases × 1 deterministic seed (`seed = 1001..1012`, Stage 2a `seed + 100_000`, FaceDetailer `seed + 200_000`) in **real production modes** (`C01–C11` in `single` via `planLocalDraw`, `C12` in `chat` via `planLocalChatDraw({ persona: "鲸鱼娘", scene: "group" })`).
- **Full validation (Phase 3)**: 12 dev cases × 2 seeds (`24` pairs) + **6 Locked Held-Out cases (`H01–H06`, never seen/run during Phase 1–2)** × 1 seed (`6` pairs, total `30` paired comparisons!).

### Locked Held-Out Validation Set (`scripts/experiments/anima38b-heldout.json`)
- `H01` (**2-turn edit continuity**): Turn 1 `画羽川莲见穿原皮制服全身站在校园走廊` → Turn 2 `换成白色连衣裙在海边长椅坐下，夕阳海风` (verifies `LocalDrawSessionStore` clears `clothes`/`shoes` and rewrites pose cleanly).
- `H02` (**Explicit RS dual-character `multi.json`**): `双人模式，16:9横图，两个少女在天台栏杆边喝汽水，左银发短发元气笑，右黑长直戴眼镜淡定看远处，人整体靠左，右边留大片晚霞天空`.
- `H03` (**`sensitive` skin-render & anatomy stress**): `竖图，画羽川莲见穿泳装在夏日室内泳池边擦头发微笑，水珠滑落，阳光透过玻璃洒下` (`hasumi_swimsuit`, `clothes: true`).
- `H04` (**Style LoRA / `@artist` preservation**): `竖图，用星铁画风，金发女骑士手持长枪站在哥特教堂彩绘玻璃前，圣光洒落` (`style: "hsr"`).
- `H05` (**Unseen dynamic foreshortening + complex hand prop**): `横图，戴耳机穿卫衣的少年少女在深夜唱片店里一起挑黑胶唱片，暖黄台灯照亮指尖与唱片封面` (`1girl, 1boy`, close hand props).
- `H06` (**Unseen `chat` mode persona**): `竖图，爱莉希雅在花店柜台后捧着一束粉白玫瑰向镜头微笑` (`planLocalChatDraw({ persona: "爱莉希雅", scene: "group" })`, `mode: "chat"`).

| ID | Mode | Ratio | Expected Role / Flags | Chinese User Request | Stress Target |
|---|---|---|---|---|---|
| `C01` | `single` | `3:4` | none, `solo` | `竖图，黑长直美少女在黄昏的教室窗边托腮看窗外，夕阳把她的头发和课桌染成暖金色，微微逆光` | Hand-on-cheek, warm backlighting, depth |
| `C02` | `single` | `16:9` | none, `solo` | `横图，白发红瞳的女剑士在雨夜的古风屋顶上挥刀斩落雨滴，衣袂飞扬，刀锋泛着冷蓝微光` | Dynamic pose, weapon grip, rain/FX, wide framing |
| `C03` | `single` | `3:4` | none, `solo` | `竖图，双马尾元气少女在咖啡馆吧台前双手端着一杯拉花拿铁递向镜头，脸上带着俏皮眨眼微笑，桌上有草莓蛋糕` | Two-hand cup grip (V8 hand stress!), POV props |
| `C04` | `single` | `16:9` | none, `2girls`, no `solo` | `16:9横图，两个高中女生在夏日海边堤坝上并排坐着吃冰棍，左边短发褐发女生大笑，右边长黑发女生戴草帽害羞偏头看海，蔚蓝大海和积雨云` | Dual-girl attribute binding, zero bleed |
| `C05` | `single` | `3:4` | none, `1girl, 1boy`, no `solo` | `竖图，冬夜飘雪的商业街，穿着米色大衣的长发女生微笑着给身旁戴围巾的黑发男生系围巾，两人贴得很近，背景是暖黄色圣诞灯饰` | Mixed-gender close interaction, hands, zero bleed |
| `C06` | `single` | `3:4` | `elysia`, `clothes: false` | `竖图，画爱莉希雅穿黑色露肩晚礼服在星空露台上端着香槟杯微笑` | Role LoRA + outfit swap (roleInject position!) |
| `C07` | `single` | `2:3` | `hasumi`, `clothes: true, shoes: true` | `2:3竖图，画羽川莲见穿原皮制服全身站在晴天的校园樱花大道上，微风吹动长发` | Full-body LoRA + original outfit + FaceDetailer |
| `C08` | `single` | `3:4` | none, `solo` | `竖图，低角度仰拍，穿着赛博机能风外套的银发少女坐在天台栏杆上俯视镜头，背后是霓虹闪烁的雨后都市高楼` | Low-angle foreshortening, neon reflections |
| `C09` | `single` | `16:9` | none, `solo` | `16:9横图，魔女少女独自坐在摆满古老魔导书、发光药水瓶和悬挂干花的阁楼书房里，壁炉火光与窗外月光交织，桌边趴着一只黑猫` | Dense background, dual warm/cool lighting, cat |
| `C10` | `single` | `3:4` | none, `solo` | `画个下雨天在便利店门口躲雨的JK，有点委屈的样子` | Sparse colloquial Chinese → rich natural prompt |
| `C11` | `single` | `1:1` | none, `solo` | `方图，和风少女撑着红油纸伞走在秋日红叶石阶上，水彩透明感与细腻光影，清冷唯美` | `1:1`, kimono, umbrella hand, delicate palette |
| `C12` | `chat` | `3:4` | `deepseek`, `clothes: false` | `竖图，鲸鱼娘在温暖的卧室地毯上抱着抱枕盘腿打游戏，屏幕蓝光照在脸上` | 1-stage `single-chat` speed + LoRA + lighting |

---

## Part 3: Phased Experimental & Tuning Roadmap

### Phase 1 — Build Eval Harness & Run Baseline (`Arm 0`)
- Create `scripts/experiments/anima38b-eval.ts` + `scripts/experiments/anima38b-benchmark.json`:
  - Runs the real `planLocalDraw` (calling local `http://127.0.0.1:8895` Q8 LLM) → real `buildDrawGraph` → real `execGraph` (`http://127.0.0.1:8188` ComfyUI) with deterministic seeds (`seed`, `seed+1`, `seed+2`).
  - Records full Layer 1 diagnostics + prompts + timings + PNGs into `var/experiments/anima38b/<runId>/`.
  - Includes `--score` mode (runs automated local Q8 VLM blind Layer 2 scoring) and `--compare <armA> <armB>` mode (generates randomized blind contact sheets & runs blind pairwise A/B scoring + statistical summary).
- Run **Baseline (`Arm 0`)** across all 12 cases (2 seeds each = 24 images), inspect every generated prompt + score via both Automated Local VLM Judge AND Parallel Helium Blind Visual Judges, and have Carbon calibrate/audit the baseline diagnosis.

### Phase 2 — Controlled Ablation Experiments (Isolating Prompt vs Pipeline Factors)
Run focused, variable-isolated A/B experiments on the 5090D (same seeds as Baseline!):
1. **Exp A — Prompting Format & `## DeltaMix 3.8B V8` Model Guide** (THE CORE LEVER):
   - Craft `## DeltaMix 3.8B V8` in `agents/draw-model-guides.md` (plus fix `agents/local-draw/retry.md` & clean up any contradictions in `agents/local-draw/system.md`) specifically calibrated for **Qwen3 0.6B + 52-block DeltaMix 3.8B V8**:
     - Front-loaded visual tag anchors in `prompt` (`[rating?], [subject count], [camera/shot], [core pose/action], [key hair/eye/outfit/prop tags], [core setting/lighting]`), lowercase spaces, zero duplicate quality/negative/weight words.
     - Concise, strictly visual, Qwen3-0.6B-sized `description` (1–3 crisp sentences, ~35–85 words, concrete spatial layout, explicit clear hand/object placement to prevent V8 hand mutations, explicit lighting direction & background depth; zero literary abstraction; zero pronouns in multi-person scenes).
     - Test 2–3 prompt-guide variants if needed (e.g., **V8-Balanced Hybrid** vs **V8-Tag-Heavy Short NL** vs **V8-Rich-Background + Explicit Hand Hygiene**) to find the empirical global optimum!
2. **Exp B — Single-Character `roleInject` Placement & FaceDetailer (`212`) Fix**:
   - Keep `prompt` (tag slot) and `description` (prose slot) separable into `anima38bBackend.buildGraph` (or advance past `[rating?, subject_count+, solo?]` and respect `. ` prose boundaries), injecting `roleInject` right after `[rating?], [subject_count], [solo?]` and before scene tags & `. <description>`. Also inspect & test FaceDetailer node `212` prompt conditioning (so full-body LoRA cases like `C07` do not feed `block heels`/`thighhighs` into a 512px face inpaint, and non-LoRA expressions/eye colors are not erased). Measure impact on `C06`, `C07`, `C02`, `C03`, `C10`. Update `test/draw-backends.test.ts:339,389-390` if promoted.
3. **Exp C — Local Q8 LLM Inference Parameters (`local-llm.ts`) & `chat` Deadline**:
   - A/B test `reasoning_effort` (`low` vs default `enable_thinking: true`) and `temperature` (`0.25` vs `0.4`) on prompt quality, `<think>` token truncation/retries, and latency across `C01–C12`. Benchmark cold vs warm LoRA remap timing on `C12` (`chat` `deadline: 10_000` vs `CHAT_DRAW_TIMEOUT_MS = 25_000`).
4. **Exp D — ComfyUI `anima3.8b` Workflow Micro-Ablations (Strict Same-Prompt, Same-Seed Control via `promptProfile` / Graph Overrides)**:
   - Using identical prompts & post-patched seeds in real `single` mode, test via `DrawBuildRequest.promptProfile` + graph overrides in the harness (never editing only 1 JSON):
     - Negative prompt hand/anatomy reinforcement (`extra fingers, fused fingers, missing fingers, bad anatomy` vs current negative).
     - Quality tag placement & suffix (current tail suffix vs head/tail split vs `score_7` / `score_8` / `newest`).
     - HaDeS preset (`3.0/0.35/2.5` vs `2.2/0.30/2.0` Anti-Burn) and `cfg 4.0` vs `4.5`.
   - **Strict rule**: Only promote workflow changes to production JSONs if they meet the Promotion Gate (`>= +15%` net A/B win rate, zero defect regressions); if promoted, update all 7 `anima3.8b/*.json` files + `ANIMA38B_DEFAULT_STYLE_SUFFIX` + corresponding tests atomically.

### Phase 3 — Integration, Iteration & Final Full 24-Image Blind Validation
- Combine only the winning, verified improvements into the production codebase.
- Run full 12-case × 2-seed (24-image) **Final Candidate vs Baseline** blind evaluation (Automated Local Q8 VLM Judge + Parallel Helium Blind Visual Judges + Carbon Audit).
- Verify improvements on: Layer 1 prompt hygiene, Layer 2 5-dimension scores, hard-defect rate (especially hands & identity & multi-char bleed), Layer 3 blind A/B win rate, and latency.

### Phase 4 — Final Verification & Carbon Code Review
- Run `npm test`, `npm run prompts`, `npm run typecheck`.
- Execute full `code-review` plugin workflow (`code_review_inventory` → Carbon Detector(s) → Carbon Verifier → `render_report`) on the entire diff.
- Deliver final summary + reusable evaluation system documentation & benchmark results artifact.

---

## Review Focus (Top 5 Risks to Guard Against)
1. **Confounding variables**: Changing LLM prompt, `roleInject`, and ComfyUI workflow simultaneously without isolated ablations → must test each lever separately on fixed seeds.
2. **Evaluator bias / uncalibrated local VLM**: Local Q8 VLM judge might miss subtle finger mutations or favor contrasty/overbaked outputs → mitigate via randomized blind Frontier visual judges (Helium) + Carbon audit & correlation check.
3. **Regression on existing test guards**: `test/prompts.test.ts`, `test/local-draw-llm.test.ts`, `test/local-draw-prepare.test.ts`, `test/draw-workflow-json.test.ts`, `test/draw-backends-anima.test.ts` assert specific strings and workflow invariants → check all guards before editing.
4. **Over-fitting to 12 benchmark prompts**: Prompt guide must express generalizable DeltaMix 3.8B V8 principles, NOT hardcode benchmark phrases (`咖啡馆`, `魔导书`, etc.) — verify with a held-out sanity set!
5. **Cross-backend side effects**: `agents/local-draw/system.md` serves 12 Anima models (including tag-only `oneObsessionAnima_v30` and dual-encoder `DeltaMix 3.8B Q35 V6`), so V8-specific rules MUST live under `## DeltaMix 3.8B V8` in `agents/draw-model-guides.md` rather than breaking other models!
