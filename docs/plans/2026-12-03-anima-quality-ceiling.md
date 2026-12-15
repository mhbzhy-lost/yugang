# Anima 画质上限优化（全量画质链版）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将 `~/yugang` 的 Anima 族（`anima3.8b` / `anima2.9b` / `anima2b`）生图链路升级至社区画质上限最佳实践：Prompt 编译器与按模型 Profile + 原生 `ModelSamplingAuraFlow(shift)` + 两段 `1.4× + 1.4× ≈ 1.96×` 真扩散小步精修（`hd` 保持 ~3× 像素超分）+ `HaDeS-Anima-Suite` NAG + `RES4LYF` (`res_2s`/`beta57`) + `Impact-Pack` 条件式远景 FaceDetailer，并提供 100% 可复现的 A/B 对比验收脚本。

**Architecture:** 复用 `src/tools/draw/backends/anima3.8b/index.ts` 的 `createAnimaFamilyBackend` 工厂与 3 套 API JSON 模板，保持 `draw` 工具对外 schema（默认 ~2×、hd ~3×）、单飞锁与 `outbox` 直发契约不变。模型级 Prompt 差异收敛到 `src/tools/draw/models.ts` 的 `DrawModelSpec.promptProfile` 并按 `resolvedModelFile` 反查，确保默认路径同样生效。采样链经 `ModelSamplingAuraFlow` 双路 shift 与 `HaDeSAnimaAttentionGuidance` (NAG) 进入 `KSampler`；放大链采用默认两段小步精修（`1.4× → 1.4×`，累计边长 `1.96×`），后接仅对远景小脸（面积 `< 4%`）触发的 `FaceDetailer`，最后由 `hd` 可选叠加 `1.5×` 像素超分。**Vision 1MP 底图早停验伤明确保留为 Deferred TODO，本次不实施。**

**Tech Stack:** TypeScript (ESM, `node:test`), ComfyUI HTTP `/prompt` API, ComfyUI 原生节点（`ModelSamplingAuraFlow` / `KSampler` / `ImageUpscaleWithModel` / `ImageScaleBy` / `VAEEncode` / `VAEDecode`）+ 仓库现有节点（`AnimaLoRARemapTagLoader`、`4x-AnimeSharp.safetensors`）+ 3 个社区画质插件（`HaDeS-Anima-Suite`、`RES4LYF`、`ComfyUI-Impact-Pack` + `ComfyUI-Impact-Subpack`）。

**Spec:** 基于本会话社区调研、6 模型底座血统核查、Claude Opus 5.5 独立计划审查及用户拍板确认：
1. **模型血统事实**：当前 `models.ts` 中 6 个 Anima 模型（`DeltaMix 3.8B V8`、`DeltaMix 2.9B V8`、`MiaoMiao_Anima_LH3D2.9B_1.0`、`NovaAnimeAMV70`、`HoocH_Hentai_v20`、`oneObsessionAnima_v40`）全部为**非蒸馏社区微调/扩层融合模型**，均**保留 `score_7..9`**；`stripScoreTags: true` 作为 Profile 能力预留给未来接入的官方裸版 `Anima Aesthetic v1.1`。
2. **分辨率策略（已拍板）**：默认非 `fast` 模式直接升级为**两段小步精修（`1.4× + 1.4× ≈ 1.96×`）**，画质拉满且分辨率不缩水；`hd=true` 在此基础上再做 `1.5×` 纯像素超分（累计边长 `~2.94×` ≈ 3×），仍严禁在 3× latent 上做扩散，完全兼容 `schema.json` 现有“默认 2 倍 / hd 3 倍”文案。
3. **下划线规范（已拍板）**：用户 prompt 里的普通 tag（如 `long_hair`、`cat_ears`）自动转为空格，严格保护 `score_\d+`、`@artist_name`、danbooru 括号 `xxx_(yyy_zzz)`→`xxx \(yyy zzz\)`，且 `role.inject` 走独立转义通道绝不误伤 `claude_girl` 等角色触发词。
4. **插件与 TODO 边界（已拍板）**：纳入 `HaDeS-Anima-Suite` (NAG)、`RES4LYF` (`res_2s`/`beta57`) 与 `Impact-Pack` 条件式远景 FaceDetailer；**Vision 1MP 底图早停验伤保留为 Deferred TODO，本次不做**。
5. **不变量同步（已拍板）**：同步更新 `AGENTS.md` 第 57 行画图不变量（标明带 shift 的两段 denoise 上限、严禁 3× latent 扩散及条件式远景修脸边界）。

## Plan Review Record (2026-12-03)

- **Reviewer:** `plan-reviewer` (`claude-opus-5-5-high`, read-only Swarm review)
- **Resolved Findings:**
  - **C1（默认/hd 分辨率缩水与 `schema.json` 文案冲突）**：已由用户拍板改为默认两段 `1.4× + 1.4× ≈ 1.96×`、`hd` 保留像素超分至 ~3×，既拉满画质又零破坏 `schema.json` 契约。
  - **C2（`ref`+`hd` 240s deadline 超时风险）**：Task 3 明确将 `ref(fast=false)` deadline 上调至 `480_000`（`< 1800s`），并在实机验收步骤中复核耗时与 `working_*` 文案。
  - **C3（`promptProfile` 默认路径不生效且未填值）**：Task 1 改为在 `tool.ts` 按 `resolvedModelFile` 反查 `DrawModelSpec`，并基于 6 模型核查结果明确填值策略及更新 `test/draw-models.test.ts`。
  - **C4（Stage 2b 三模式连线表缺失、multi VAE 实为 `"10"`）**：Task 3 写出按模式精确连线表并在单测中全量断言 `model`/`positive`/`negative`/`vae`。
  - **S1–S8 & M1–M7**：已全部吸收（`RSMultiCharacterSampler` / `KSampler` `/object_info` 预检、带 shift 的 `ref` 强度与 `AGENTS.md` 标定、`multi` 初采样负向 `g["11"].inputs.negative_prompt` 与 `g["60"].inputs.base_prompt`、`multi` `bypassP` 防重复注入、全量现有单测更新清单、Stage 2b 复用已有 `UpscaleModelLoader`、A/B 固定全阶段 seed + 导出纯函数测试 + 跨进程安全闸、优先用 `git1`）。

## Global Constraints

- **分层红线**：`src/tools/draw/backends/ids.ts` 保持零外部 `import`；`engine.ts` / `models.ts` / `backends/*` 严禁 `import` `fish-config.ts`（由 `test/draw-backends.test.ts` 守卫）。
- **宿主机插件与模型前置清单**（Task 4、Task 5 在真机运行前须先安装在 ComfyUI 宿主机，单测离线不依赖真机）：
  1. `https://github.com/Devildonia/HaDeS-Anima-Suite`（提供 `HaDeSAnimaAttentionGuidance`）
  2. `https://github.com/ClownsharkBatwing/RES4LYF`（向原生 `KSampler` 注入 `res_2s` 与 `beta57`）
  3. `https://github.com/ltdrdata/ComfyUI-Impact-Pack` + `https://github.com/ltdrdata/ComfyUI-Impact-Subpack`（提供 `FaceDetailer`、`SEGSRangeFilterDetailerHookProvider`、`UltralyticsDetectorProvider`）
  4. 检测权重：`models/ultralytics/bbox/face_yolov8m.pt`
- **严禁在 ≥3× latent 域做扩散**：Stage 2a 净边长倍率 `1.4×`（`4x × 0.35`），Stage 2b 净边长倍率 `1.4×`（`4x × 0.35`），累计边长倍率 **`1.96×`**（像素面积 `~3.84×`，`VAEEncode` 自动裁至 8 的倍数）；`hd=true` 仅在 Stage 2b 解码后叠加纯像素超分 `×1.5`（累计边长 `~2.94×`），不触碰 3× latent 扩散红线。
- **`fast` 模式保持低延迟基线**：`scale_by = 0.3`（净 `1.2×`）、初采样 `steps = 28`、单段 pass `steps = 8`、`denoise = 0.25`，**跳过 Stage 2b 与 FaceDetailer**，deadline 保持 `240_000`。
- **验证与提交纪律**：改代码必跑 `npm test`，改文档/文案必跑 `npm run prompts`；Git 命令优先用 `git1`（不可用时回退 `git`），commit 格式 `type(scope): 中文祈使句`，无 AI 署名。

## Review Focus

1. **LoRA 链绕过 `ModelSamplingAuraFlow` 或 `HaDeSAnimaAttentionGuidance`**：无 LoRA / 单 LoRA / 双 LoRA / `anima2b` 原生 `LoraLoader` 下，LoRA 出口必须始终流经 `"98"`/`"99"`（及初采样 NAG `"101"`）再进 `KSampler`。→ Task 2 & Task 4 单测覆盖全部组合的 `model` 链路断言。
2. **下划线归一化误伤 `score_*`、`@artist` 或角色触发词**：用户 prompt 里的 `long_hair`/`cat_ears` 转空格，但 `score_9`、`@foo_bar` 必须原样保留，`role.inject` 里的 `claude_girl` 走独立通道不被转空格。→ Task 1 单测显式断言 5 类输入。
3. **三模式模板节点 ID 差异（尤其 `multi` 的 VAE 是 `"10"` 而非 `"3"`）**：Stage 2b 和 FaceDetailer 动态接线时若写死 `vae: ["3", 0]`，在 `multi` 下会误连 `RSMultiCharacterPosition` 导致 ComfyUI 400。→ Task 3 & Task 5 写出精确连线表并逐字段断言 `positive`/`negative`/`vae`/`model`。
4. **shift 升高导致 `ref` 改图偏离原图**：Flow-Matching 下 `shift=6` 会把 `denoise=0.45` 的有效起始 σ 推高至 ~0.83；`ref` 模式初采样必须单独设 `shift=3.5`（保持原图贴合度）而非直接套 `6.0`。→ Task 2 单测断言 `ref` 模式 `graph["98"].inputs.shift === 3.5`。
5. **FaceDetailer `area(=w*h)` 误按原图占比填值导致失效**：`Impact-Pack` 的 `SEGSRangeFilterDetailerHookProvider` 计算的是 `crop_region`（经 `bbox_crop_factor` 外扩后）的**绝对像素面积**，不是相对比例；必须由 TypeScript 按 `Math.round(finalW * finalH * 0.04 * cropFactor * cropFactor)` 动态计算 `max_value`，且局部正向节点绝不混入全身/背景 prompt。→ Task 5 单测断言不同画布比例下的 `max_value` 计算与局部 prompt 隔离。

---

### Task 1: Prompt 编译器增强、按模型 Quality Profile 与 `multi` 负向/bypassP 修正

**Depends on:** `none`

**Files:**
- Modify: `src/tools/draw/backends/types.ts`
- Modify: `src/tools/draw/models.ts`
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Test: `test/draw-backends.test.ts`, `test/draw-models.test.ts`, `test/draw-tool.test.ts`

**Interfaces:**
- Consumes: `DrawModelSpec` (`src/tools/draw/models.ts`), `DrawBuildRequest` (`src/tools/draw/backends/types.ts`)
- Produces:
  - `export interface DrawPromptProfile { readonly qualityPrefix?: string; readonly styleSuffix?: string; readonly negativeBaseline?: string; readonly stripScoreTags?: boolean; }`（定义于 `src/tools/draw/backends/types.ts`；在 `DrawModelSpec` 与 `DrawBuildRequest` 上均为可选字段 `readonly promptProfile?: DrawPromptProfile`）
  - `export function resolveDrawModelByFile(file: string): DrawModelSpec | undefined`（导出自 `src/tools/draw/models.ts`，供 `tool.ts` 在未显式传 `args.model`、走 `drawBackend` 默认底模时按 `resolvedModelFile` 反查 `promptProfile`）
  - `export function normalizeAnimaPrompt(text: string, opts?: { stripScoreTags?: boolean }): string`（导出自 `src/tools/draw/backends/anima3.8b/index.ts`）：
    - 仅作用于用户 prompt / `part.text`（不作用于 `role.inject`，避免误伤 `claude_girl` 等角色触发词）；
    - 先将 `xxx_(yyy_zzz)` 转为 `xxx \(yyy zzz\)`；
    - 按逗号分段 trim；对普通分段（非 `/^score_\d+$/i` 且非 `/^@/`），将普通下划线 `_` 转为空格（保护已转义括号内外的权重语法如 `(long_hair:1.5)` → `(long hair:1.5)`）；
    - 若 `opts?.stripScoreTags === true`，剔除 `/^score_\d+$/i`；过滤空段后以 `", "` 重组。
  - 统一语序（质量前缀前置）：
    - `fast` / `ref`：`[qualityPrefix, bypass, bypassP, promptText, inject]`
    - `single`：`[qualityPrefix, bypass, bypassP, commonPrompt, partText, roleInject, styleSuffix]`
    - `multi` 初采样 `base_prompt`：`[qualityPrefix, bypass, commonPrompt, styleSuffix]`（**`pbypass` 仅保留在各角色的 `partDesc` 中，不重复拼入顶层**）；`multi` pass 正向：`[qualityPrefix, bypass, commonPrompt, passDesc, styleSuffix]`；`multi` 初采样 `g["11"].inputs.negative_prompt` 与 pass `g["74"].inputs.text` 共用统一解析后的 `neg`。

- [ ] **Step 1: Write failing tests for `normalizeAnimaPrompt`, prefix ordering, `resolveDrawModelByFile`, `promptProfile`, and `multi` negative/bypassP**

1. 在 `test/draw-backends.test.ts` 新增 `test("normalizeAnimaPrompt: 普通 tag 下划线转空格，保留 score_* 与 @artist，支持剥离 score_*")`：
   - `normalizeAnimaPrompt("masterpiece, score_9, long_hair, cat_ears, xxx_(yyy_zzz), @foo_bar")` === `"masterpiece, score_9, long hair, cat ears, xxx \\(yyy zzz\\), @foo_bar"`；
   - `normalizeAnimaPrompt("masterpiece, score_8, score_9, long_hair", { stripScoreTags: true })` === `"masterpiece, long hair"`。
2. 更新 `test/draw-backends.test.ts` 中 `single`（`:185`）、`fast`（`:219-220`）、`multi`（`:314-315`）的 `startsWith` 断言，验证质量词位于最前，且 `role.inject` 中的 `claude_girl` 保持下划线不变；断言 `multi` 的 `g["60"].inputs.base_prompt` 不重复包含 `pbypass`，且 `g["11"].inputs.negative_prompt === g["74"].inputs.text`。
3. 在 `test/draw-backends.test.ts` 新增测试验证传入 `promptProfile: { qualityPrefix: "masterpiece, best quality, anime", styleSuffix: "", negativeBaseline: "worst quality, low quality, score_1", stripScoreTags: true }` 时，`single` / `fast` / `multi` 的正负提示词（含 `multi` 的 `g["11"].inputs.negative_prompt` 与 `g["74"].inputs.text`）均无 `score_` 且 `g["74"].inputs.clip` 指向最终 `passClip`。
4. 在 `test/draw-models.test.ts` 新增 `resolveDrawModelByFile("DeltaMix 3.8B V8.safetensors")` 断言，并验证 6 个现有 Anima 模型的 `promptProfile`（均保留 `score_*`，`MiaoMiao`/`NovaAnimeAM`/`oneObsession` 等按调研显式声明 `stripScoreTags: false`），同步更新 `deepEqual` 期望；在 `test/draw-tool.test.ts` 验证不传 `args.model` 时也能按 `resolvedModelFile` 透传 `promptProfile`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-models.test.ts test/draw-tool.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `DrawPromptProfile`, `resolveDrawModelByFile`, `normalizeAnimaPrompt`, prefix-first assembly, and `tool.ts` passthrough**

1. `src/tools/draw/backends/types.ts` 新增 `DrawPromptProfile` 并在 `DrawBuildRequest` 挂载 `promptProfile?: DrawPromptProfile`。
2. `src/tools/draw/models.ts` 在 `DrawModelSpec` 新增 `promptProfile?: DrawPromptProfile` 并导出 `resolveDrawModelByFile(file: string)`；为 6 个现有 Anima 模型显式标注 `promptProfile`（如 `{ stripScoreTags: false }`，留好未来官方裸版 Aesthetic 覆写入口）。
3. `src/tools/draw/tool.ts`：解析 `resolvedModelFile` 后统一通过 `spec ?? resolveDrawModelByFile(resolvedModelFile)` 获取 `promptProfile` 并传入 `backend.buildGraph(...)`。
4. `src/tools/draw/backends/anima3.8b/index.ts`：实现并导出 `normalizeAnimaPrompt`；在 `buildDirectGraph` / `buildSingleGraph` / `buildMultiGraph` 统一质量词前置、按 `promptProfile` 解析 `qualityPrefix`/`styleSuffix`/`negativeBaseline`（`stripScoreTags` 为真时同步清洗负向中的 `score_*`），修复 `multi` 负向口径并避免 `pbypass` 重复注入。

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/draw-backends.test.ts test/draw-models.test.ts test/draw-tool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/types.ts src/tools/draw/models.ts src/tools/draw/tool.ts src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-models.test.ts test/draw-tool.test.ts
git1 commit -m "feat(draw): 增强 Anima Prompt 归一化与按模型 Profile 透传"
```

---

### Task 2: 采样链升级——原生 `ModelSamplingAuraFlow(shift)`、`er_sde/simple` 与 `ref` shift 标定

**Depends on:** `Task 1`

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/workflow.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction-single.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction.json`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `buildDirectGraph` / `buildSingleGraph` / `buildMultiGraph`
- Produces:
  - 3 套模板新增原生节点 `"98"`（`ModelSamplingAuraFlow`，初采样默认 `shift: 6.0`；**`ref` 模式由 `buildDirectGraph` 动态设为 `shift: 3.5` 以防止 `denoise=0.45` 有效 σ 飙升偏离参考图**）与 `"99"`（`ModelSamplingAuraFlow`，精修 pass 固定 `shift: 3.5`）；
  - LoRA 链出口统一写入 `["98", "99"]` 的 `inputs.model`，采样器 `model` 恒连 `["98", 0]` / `["99", 0]`；
  - 采样器与步数：
    - `workflow.json`（`fast`/`ref`）：`"7"` 默认 `er_sde`/`simple`, `steps: 40`, `cfg: 4.5`；`ref(fast=false)` 设 `steps: 38`；`fast` 设 `steps: 28`（`"72"` `steps: 8`）；
    - `workflow-interaction-single.json`（`single`）：`"11"` `er_sde`/`simple`, `steps: 40`, `cfg: 4.5`；
    - `workflow-interaction.json`（`multi`）：先在 Step 0 核对本地 ComfyUI `GET /object_info/RSMultiCharacterSampler`；若其 `sampler_name`/`scheduler` 枚举包含 `er_sde`/`simple` 则同步升级，否则 `"11"` 保留原枚举支持的最优采样器并在代码注释注明，`"72"` 统一 `er_sde`/`simple`；`"11"` `steps: 40`。

- [ ] **Step 0: Pre-flight check ComfyUI node schemas (only when local ComfyUI is reachable)**

Run (if `127.0.0.1` ComfyUI is up; otherwise record as deferred to live A/B):
`curl -s http://127.0.0.1:8188/object_info/RSMultiCharacterSampler | jq '.RSMultiCharacterSampler.input.required | {sampler_name, scheduler}'`
`curl -s http://127.0.0.1:8188/object_info/ModelSamplingAuraFlow`

- [ ] **Step 1: Write failing tests for `ModelSamplingAuraFlow` wiring, LoRA-through-shift, `ref` shift=3.5, and mock `execGraph`**

1. 更新 `test/draw-backends.test.ts`：
   - `validateAnima38bTemplates` 校验 3 套模板 `"98"`/`"99"` 均为 `ModelSamplingAuraFlow`；
   - 更新 `:183` / `:200` / `:263` 断言：`single` 有/无 LoRA 时 `11.model === ["98", 0]`、`27.model === ["99", 0]`、`98.model` 与 `99.model` 分别指向 `["4", 0]` 或 `["1", 0]`；
   - `fast` 与 `ref` 双 LoRA 时 `98.model` 与 `99.model` 均指向 `["93", 0]`；`ref(fast=false)` 时 `98.inputs.shift === 3.5`、`7.inputs.steps === 38`；
   - `multi` 时 `11.model === ["98", 0]`、`72.model === ["99", 0]`、`99.model` 指向最终 `passModel`。
2. 在 `test/draw-backends-anima.test.ts` 验证 `anima2b` 原生 `LoraLoader` 下 LoRA 仍流经 `"98"`/`"99"`，且 `execGraph` 预检不会对 `ModelSamplingAuraFlow` 误报缺失模型文件。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: FAIL

- [ ] **Step 3: Update the 3 templates and `anima3.8b/index.ts` wiring**

按 Interfaces 约定修改 `workflow.json`、`workflow-interaction-single.json`、`workflow-interaction.json`、`TEMPLATE_CONTRACT` / `SINGLE_TEMPLATE_CONTRACT` / `INTERACTION_TEMPLATE_CONTRACT` 以及 `buildDirectGraph` / `buildSingleGraph` / `buildMultiGraph`。

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts test/draw-tool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/workflow.json src/tools/draw/backends/anima3.8b/workflow-interaction-single.json src/tools/draw/backends/anima3.8b/workflow-interaction.json src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts
git1 commit -m "feat(draw): 接入原生 ModelSamplingAuraFlow 双路 shift 与 er_sde 采样链"
```

---

### Task 3: 默认两段小步精修（`1.4× + 1.4× ≈ 1.96×`）、`hd` 保持 ~3× 像素超分、deadline 与 `AGENTS.md` 同步

**Depends on:** `Task 2`

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/workflow.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction-single.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction.json`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Modify: `AGENTS.md:55-60`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `"99"`（`ModelSamplingAuraFlow`, `shift: 3.5`）
- Produces:
  - **Stage 2a（常规一阶精修）**：3 套模板的二段 `ImageScaleBy`（`workflow["92"]`、`single["23"]`、`multi["23"]`）由 `0.5` 改为 **`0.35`（净边长 `1.4×`）**；对应二段 `KSampler`（`72` / `27` / `72`）改为 **`denoise: 0.36`, `steps: 22`, `cfg: 4.5`, `sampler_name: "er_sde"`, `scheduler: "simple"`**。`fast` 模式保持 `scale_by: 0.3`, `steps: 8`, `denoise: 0.25` 并跳过 Stage 2b。
  - **Stage 2b（默认二阶精修，非 `fast` 模式自动接入）**：通过 `applyStage2b(g, opts)` 动态插入节点 `"196".."200"`（**复用模板已有 `UpscaleModelLoader`，不新增 `"195"`**），在 Stage 2a 解码图上再做 `× 0.35`（净 `1.4×`，累计边长 **`1.96×`**）+ `VAEEncode("198")` + `KSampler("199", steps: 14, cfg: 4.5, er_sde/simple, denoise: 0.24, model: ["99", 0])` + `VAEDecode("200")` → 接入原 `outNode`。
  - **按模式精确连线表**（消除 C4 风险）：

    | 模式 | `upscaleLoaderId` | `stage2aImageNode` | `positiveLink` | `negativeLink` | `vaeLink` | `outNode` |
    | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
    | `ref(fast=false)` / 直出 | `"90"` | `"73"` | `["71", 0]` | `["5", 0]` | `["3", 0]` | `"9"` |
    | `single` | `"21"` | `"28"` | `["25", 0]` | `["26", 0]` | `["3", 0]` | `"38"` |
    | `multi` | `"21"` | `"73"` | `["71", 0]` | `["74", 0]` | **`["10", 0]`** | `"38"` |

  - **`hd: true`**：沿用 `applyHd(g, hd, outNode)`（节点 `"95".."97"`，或复用 `upscaleLoaderId`），在最终扩散解码图（Stage 2b 成品，边长 `1.96×`）之后叠加 `4x-AnimeSharp × 0.375`（净 `1.5×` 纯像素超分，累计边长 `~2.94×` ≈ 3×），**与 `schema.json:72`“默认 2 倍 / hd 3 倍”语义完全一致，严禁在 3× latent 域扩散**。
  - **Deadline 调整**：`ref(fast=false)` 的 `deadline` 由 `240_000` 调整为 `480_000`（`< 1800s`）；`fast` 保持 `240_000`；`single` / `multi` 保持 `1_500_000`。

- [ ] **Step 1: Write failing tests for Stage 2a (1.4×/0.36), Stage 2b (1.4×/0.24) per-mode wiring, `fast` skip, `hd` ~3×, and `ref` deadline**

1. 在 `test/draw-backends.test.ts` 新增测试 `test("非 fast 模式接入 Stage 2b 1.4x 二段扩散且三模式 pos/neg/vae 接线精确")`，分别验证 `single`、`ref(fast=false)`、`multi`：
   - Stage 2a `scale_by === 0.35`, `denoise === 0.36`, `steps === 22`；
   - Stage 2b 节点 `"196".."200"` 在场，`197.inputs.scale_by === 0.35`，`199.inputs.denoise === 0.24`, `steps === 14`, `model === ["99", 0]`；
   - **显式断言每模式的 `199.inputs.positive`、`199.inputs.negative`、`198.inputs.vae`、`200.inputs.vae` 与连线表完全一致（特别断言 `multi` 的 `vae` 为 `["10", 0]`）**；
   - 断言 `fast` 模式不含 `"196".."200"`，且 `scale_by === 0.3`, `denoise === 0.25`, `steps === 8`；
   - 断言 `hd=true` 在 `"200"` 之后接入像素超分 `"95".."97"`（`scale_by: 0.375`），且 `ref(fast=false).deadline === 480_000`。
2. 更新 `test/draw-backends-anima.test.ts`（`:64`, `:87`, `:93`）断言：`single` Stage 2a `denoise <= 0.40` 且 Stage 2b `denoise <= 0.28`；`fast` 保持 `denoise <= 0.25`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: FAIL

- [ ] **Step 3: Update templates, implement `applyStage2b`, update `ref` deadline, and sync `AGENTS.md`**

1. 更新 3 套模板二段 `scale_by: 0.35`, `denoise: 0.36`, `steps: 22`。
2. 在 `src/tools/draw/backends/anima3.8b/index.ts` 实现 `applyStage2b` 并在 `buildDirectGraph`（`!args.fast`）、`buildSingleGraph`、`buildMultiGraph` 按连线表接入，随后调用 `applyHd`；更新 `ref(fast=false)` `deadline: 480_000` 及 `applyHd` 注释（明确扩散留在 `1.96×` 域、`hd` 在解码后纯像素超分 `1.5×`）。
3. 同步更新 `AGENTS.md` 第 57 行不变量：标明 `Stage 2a (1.4×@shift3.5) denoise ≤ 0.40`、`Stage 2b (1.96×@shift3.5) denoise ≤ 0.28`，严禁在 3× latent 上做扩散。

- [ ] **Step 4: Run full test suite & prompt checks**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/workflow.json src/tools/draw/backends/anima3.8b/workflow-interaction-single.json src/tools/draw/backends/anima3.8b/workflow-interaction.json src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts AGENTS.md
git1 commit -m "feat(draw): 升级默认两段 1.4x 小步精修并同步画质不变量"
```

---

### Task 4: 接入社区进阶画质节点——`HaDeSAnimaAttentionGuidance` (NAG) 与 `RES4LYF` (`res_2s` / `beta57`)

**Depends on:** `Task 3`

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/workflow.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction-single.json`
- Modify: `src/tools/draw/backends/anima3.8b/workflow-interaction.json`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `"98"`（初采样 `ModelSamplingAuraFlow`）
- Produces:
  - 在 3 套模板的 `"98"` 与初采样器之间插入节点 **`"101"` (`HaDeSAnimaAttentionGuidance`)**：
    - `inputs`: `{ model: ["98", 0], guidance_preset: "Custom", nag_scale: 3.0, nag_alpha: 0.35, nag_tau: 2.5, start_percent: 0.0, end_percent: 0.65, only_anima: true }`；
    - 初采样器（`workflow["7"]`、`single["11"]`、`multi["11"]`）的 `inputs.model` 改为 `["101", 0]`；二段/三段精修 pass 保持直连 `["99", 0]`（不挂 NAG，保留微纹理自然过渡）。
  - 在 `workflow-interaction-single.json`（`single`）与 `workflow.json`（`ref(fast=false)`）的初采样器启用 `RES4LYF` 注入的 **`sampler_name: "res_2s"`, `scheduler: "beta57"`**（`fast` 与二段/三段精修保持 `er_sde` / `simple`，兼顾速度与低降噪稳定性）。
  - 更新 `TEMPLATE_CONTRACT` / `SINGLE_TEMPLATE_CONTRACT` / `INTERACTION_TEMPLATE_CONTRACT` 加入 `["101", "HaDeSAnimaAttentionGuidance"]`。

- [ ] **Step 0: Pre-flight check plugins on ComfyUI host (before live run)**

确保 ComfyUI 宿主机已安装 `HaDeS-Anima-Suite` 与 `RES4LYF` 并验证：
`curl -s http://127.0.0.1:8188/object_info/HaDeSAnimaAttentionGuidance`
`curl -s http://127.0.0.1:8188/object_info/KSampler | jq '.KSampler.input.required | {has_res2s: (.sampler_name[0] | index("res_2s") != null), has_beta57: (.scheduler[0] | index("beta57") != null)}'`

- [ ] **Step 1: Write failing tests for NAG `"101"` chain & `res_2s`/`beta57` parameters**

在 `test/draw-backends.test.ts` 与 `test/draw-backends-anima.test.ts` 中断言：
1. `validateAnima38bTemplates` 强制要求 3 套模板均含 `["101", "HaDeSAnimaAttentionGuidance"]`；
2. `single` / `fast` / `ref` / `multi` 的初采样器 `model` 均指向 `["101", 0]`，且 `graph["101"].inputs.model` 指向 `["98", 0]`、`only_anima === true`、`nag_scale === 3.0`；
3. Stage 2a / 2b 精修采样器 `model` 仍指向 `["99", 0]`（不经 NAG）；
4. `single` 初采样器 `sampler_name === "res_2s"`、`scheduler === "beta57"`；`fast` 仍为 `er_sde`/`simple`。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: FAIL

- [ ] **Step 3: Wire `"101"` (`HaDeSAnimaAttentionGuidance`) and `res_2s`/`beta57` into templates & `index.ts`**

更新 3 套模板 JSON、`index.ts` 契约表与 `fast` 分支显式 `sampler_name: "er_sde"`, `scheduler: "simple"`。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/workflow.json src/tools/draw/backends/anima3.8b/workflow-interaction-single.json src/tools/draw/backends/anima3.8b/workflow-interaction.json src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts
git1 commit -m "feat(draw): 接入 HaDeS NAG 与 RES4LYF res_2s/beta57 采样"
```

---

### Task 5: 条件式远景 FaceDetailer（`Impact-Pack` + `Impact-Subpack`，仅修小脸、独立局部 Prompt）

**Depends on:** `Task 4`

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Modify: `AGENTS.md:55-60`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: Task 3 的 Stage 2b 解码节点 `"200"`、Task 1 的 `qualityPrefix` / `roleInject` / `neg`
- Produces:
  - `export function calcRemoteFaceMaxArea(width: number, height: number, cropFactor?: number, areaRatio?: number): number`（导出自 `anima3.8b/index.ts`，默认 `cropFactor = 2.0`, `areaRatio = 0.04`，返回 `Math.round(width * height * areaRatio * cropFactor * cropFactor)`，精确匹配 `Impact-Pack` `area(=w*h)` 对 `crop_region` 的绝对像素面积定义）；
  - `applyConditionalFaceDetailer(g, opts)`：仅在 `single` 与 `multi` 模式（Stage 2b 解码 `"200"` 之后、`applyHd` 之前）动态插入节点 `"210".."213"`：
    - `"210"`: `UltralyticsDetectorProvider`（`model_name: "bbox/face_yolov8m.pt"`）
    - `"211"`: `SEGSRangeFilterDetailerHookProvider`（`target: "area(=w*h)"`, `mode: true`, `min_value: 0`, `max_value: calcRemoteFaceMaxArea(stage2bW, stage2bH)`）
    - `"212"`: `CLIPTextEncode`（局部极简正向：`[qualityPrefix, "detailed eyes, detailed face", roleInject]`，**严禁拼入全局场景/姿势/背景 prompt**，避免局部重绘塞入全身元素）
    - `"213"`: `FaceDetailer`（`image: ["200", 0]`, `model: ["99", 0]`, `clip: clipLink`, `vae: vaeLink`, `positive: ["212", 0]`, `negative: negativeLink`, `bbox_detector: ["210", 0]`, `detailer_hook: ["211", 0]`, `guide_size: 512`, `guide_size_for: true`, `max_size: 768`, `steps: 18`, `cfg: 4.5`, `sampler_name: "er_sde"`, `scheduler: "simple"`, `denoise: 0.34`, `feather: 32`, `noise_mask: true`, `force_inpaint: true`, `bbox_threshold: 0.5`, `bbox_dilation: 10`, `bbox_crop_factor: 2.0`, `sam_detection_hint: "center-1"`, `sam_dilation: 0`, `sam_threshold: 0.93`, `sam_bbox_expansion: 0`, `sam_mask_hint_threshold: 0.7`, `sam_mask_hint_use_negative: "False"`, `drop_size: 16`, `wildcard: ""`, `cycle: 1`, `noise_mask_feather: 20`）→ 接回 `outNode`（若 `hd=true`，`applyHd` 接在 `"213"` 之后）。
  - 在 `createAnimaFamilyBackend` 返回的 `DrawBackend` 增加 `extraModelFileFields: { UltralyticsDetectorProvider: ["model_name"] }`，使 `execGraph` 在提交前自动校验 `bbox/face_yolov8m.pt` 是否在场。

- [ ] **Step 1: Write failing tests for `calcRemoteFaceMaxArea`, conditional `FaceDetailer` wiring, local prompt isolation, and `extraModelFileFields`**

1. 在 `test/draw-backends.test.ts` 新增测试：
   - `calcRemoteFaceMaxArea(1788, 2384, 2.0, 0.04)` 等于 `Math.round(1788 * 2384 * 0.04 * 4)`；
   - `single` 与 `multi` 模式下节点 `"210".."213"` 存在，`211.inputs.target === "area(=w*h)"`, `211.inputs.mode === true`, `213.inputs.detailer_hook` 指向 `["211", 0]`, `213.inputs.denoise === 0.34`, `213.inputs.feather === 32`；
   - 断言 `212.inputs.text` 不包含用户输入的全身/背景词（如 `"standing outdoors, beach background"`），仅含质量前缀、面部细节词与角色外貌 tag；
   - 断言 `fast` 与 `ref` 模式不含 `"210".."213"`；
   - 断言 `single` + `hd=true` 时 `"96".inputs.image` 指向 `["213", 0]`（先修远景小脸，再做最终像素超分）。
2. 在 `test/draw-backends-anima.test.ts` 验证 `extraModelFileFields` 包含 `UltralyticsDetectorProvider: ["model_name"]`，并在 mock `execGraph` 中验证缺少 `bbox/face_yolov8m.pt` 时提交前即拒绝。

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `calcRemoteFaceMaxArea`, `applyConditionalFaceDetailer`, `extraModelFileFields`, and sync `AGENTS.md`**

1. 在 `src/tools/draw/backends/anima3.8b/index.ts` 实现并接入 `applyConditionalFaceDetailer`，在 `createAnimaFamilyBackend` 配置 `extraModelFileFields`。
2. 同步更新 `AGENTS.md` 第 57 行：将“当前无脸修/手修”更新为“仅 `single`/`multi` 启用远景小脸（面积 `<4%`）条件式 FaceDetailer（特写自动跳过，局部独立 Prompt，`denoise ≤ 0.38`），无手修；Vision 1MP 验伤为后续 TODO”。

- [ ] **Step 4: Run full verification**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts AGENTS.md
git1 commit -m "feat(draw): 为 single/multi 接入条件式远景 FaceDetailer"
```

---

### Task 6: 100% 可复现的 A/B 画质对比脚本

**Depends on:** `Task 5`

**Files:**
- Create: `scripts/experiments/anima-quality-ab.ts`
- Test: `test/draw-backends.test.ts`

**Interfaces:**
- Consumes: `anima38bBackend.buildGraph` (`src/tools/draw/backends/anima3.8b/index.ts`), `execGraph` (`src/tools/draw/engine.ts`), `REPO_ROOT` (`src/paths.ts`)
- Produces:
  - 导出纯函数 `export function buildQualityAbGraphs(opts: { prompt: string; seed: number; width?: number; height?: number; hd?: boolean; modelFile?: string }): { baseline: Graph; candidate: Graph; summary: Record<string, unknown> }`：
    - `baseline`：冻结旧版参数图（无 `ModelSamplingAuraFlow`、无 NAG、无 FaceDetailer、`dpmpp_2m/sgm_uniform` 30 步、单步 `4x × 0.5` 2.0× + `denoise 0.25` 16 步）；
    - `candidate`：调用新版 `anima38bBackend.buildGraph({ mode: "single", ... })`；
    - **全阶段确定性 Seed 覆写**：把 `baseline` 与 `candidate` 中所有采样器节点（初采样 `"11"`、Stage 2a `"27"`、Stage 2b `"199"`、FaceDetailer `"213"`）的 `seed` 分别锁定为 `seed`、`seed + 1`、`seed + 2`、`seed + 3`，确保严格可复现。
  - CLI 入口（支持 `--dry-run`、`--seeds 101,202,303`、`--prompt "..."`、`--hd`、`--out <dir>`）：
    - 真实运行时通过 `execGraph` 提交（走 `/queue` 闸），并在头部注释明确提示：**跑真机 A/B 前请热关闭线上鱼 `drawEnabled` 或避开忙时，提交状态不明严禁重 POST**。

- [ ] **Step 1: Write failing unit test for `buildQualityAbGraphs`**

在 `test/draw-backends.test.ts` 直接导入 `buildQualityAbGraphs`（不 spawn 子进程），断言：
- 相同 `seed` 调用两次返回的 `baseline` 与 `candidate` `deepEqual`（全阶段 seed 100% 确定，无随机漂移）；
- `baseline` 与 `candidate` 在 `sampler_name`（`dpmpp_2m` vs `res_2s`）、`scale_by`（`0.5` vs `0.35`）、是否有 `"98"`/`"101"`/`"199"`/`"213"` 上存在预期差异。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/draw-backends.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `scripts/experiments/anima-quality-ab.ts`**

实现 `buildQualityAbGraphs` 与 CLI 主流程（路径派生自 `src/paths.ts`，真实执行走 `execGraph` 并落盘 `seed-<n>-baseline.png` / `seed-<n>-candidate.png` / `meta.json`）。

- [ ] **Step 4: Run full verification**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add scripts/experiments/anima-quality-ab.ts test/draw-backends.test.ts
git1 commit -m "chore(draw): 增加全阶段固定 Seed 的 Anima 画质 A/B 对比脚本"
```

---

## Deferred TODO（本次明确不做）

- **TODO-1：Vision 1MP 底图早停验伤**
  - 方向：后续在 `anima3.8b/index.ts` 拆出 `buildDraftGraph`（1MP 初采样）与 `buildPolishGraph`（Stage 2a/2b + 条件 FaceDetailer），由 `src/tools/draw/tool.ts` 在单飞锁内先出 1MP 底图 → 调 `models.vision` 做 1–2 秒结构硬伤快检（崩脸/多手/肢体畸形）→ 失败则换 seed 最多重试 1–2 次，过检再进入高耗时精修并经 `outbox` 直发。
