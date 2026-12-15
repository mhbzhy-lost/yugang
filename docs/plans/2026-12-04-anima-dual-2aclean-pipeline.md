# Anima 双人 2A-Clean 管线落地实施计划（经 Swarm Carbon 评审修订）

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 用实测通关的 **2A-Clean（`Impact-Pack RegionalSampler` 零重叠互斥分区 + `base_only_steps=10` 纯底模锁构图）** 替换 Anima `multi` 模式的旧 RS 重节点栈，实现同 LoRA / 0-LoRA 自动直通 `single` 预编译双人模式、异 LoRA / 单角色 LoRA 走 2A-Clean 分区隔离，并恢复 `draw` 工具的 `characters` 双人入口。

**Architecture:** 在 `src/tools/draw/backends/anima3.8b/` 下新增专注模块 `regional-multi.ts`（单向依赖，不反向 import `index.ts`），直接复用 `workflow-interaction-single.json`（与单人基线共享 UNET/CLIP/VAE、Shift、NAG、Stage 2a/2b、条件 FaceDetailer、hd 与 `stageMap`），仅将 Stage 1 节点 `"11"` 替换为 `RegionalSampler` 及 3 种严格互斥零重叠 mask 布局（`left_right` / `top_bottom` / `foreground_background`）。`createAnimaFamilyBackend` 的 `mode === "multi"` 自动按两角色 LoRA 组合路由：均无 LoRA 或同 `.safetensors` 时直通 `buildSingleGraph` 预编译双人路径（+0 区域节点、不破坏下划线触发词、不重复注入单侧 `roleInject`），存在单角色 LoRA 或双独立 LoRA 时走 `buildRegionalMultiGraph`。历史导出 `makeInteractionGraph` 与 `workflow-interaction.json` 保留不动以维持旧门面测试零回归。

**Tech Stack:** TypeScript (Node 22 native type-stripping, ESM `.ts` imports), `node:test` + `node:assert/strict`, ComfyUI (`Impact-Pack` `RegionalSampler`/`RegionalPrompt`/`CombineRegionalPrompts`/`ToBasicPipe`/`KSamplerAdvancedProvider`, 原生 `SolidMask`/`MaskComposite`, `HaDeSAnimaAttentionGuidance`, `ModelSamplingAuraFlow`).

**Spec:** 本会话 30 张同 seed 实机 A/B 验证定型结论（Baseline / 2A / 2B-Person / 2B-Face / 2A-Clean，覆盖背人、床上侧卧、微侧背后拥抱三类大面积遮挡场景）。

**Plan Reviewer Record:** `Swarm Carbon (gemini-4-carbon-high)` 只读评审完成，全部 3 Critical（C1–C3）、4 Important（I1–I4）、2 Suggestion（S1–S2）已全量吸纳进本修订版计划。

## Global Constraints

- 严格遵守仓内分层：`src/tools/draw/backends/*`（含新增 `regional-multi.ts`）与 `engine.ts` 严禁导入 `fish-config.ts`。
- `2A-Clean` 实测锁定参数（严禁随意改动）：
  - **禁止使用 `FeatherMask`**（贴画布边羽化必出彩框）；
  - **两区域 mask 必须严格互斥、零像素重叠**，且所有 mask 均为全画布尺寸 `(width, height)`：先建 `SolidMask(value: 0, width, height)` + `SolidMask(value: 1, width: rect.w, height: rect.h)` 经 `MaskComposite(operation: "or", x: rect.x, y: rect.y)` 合成；`subtractFrom === 2` 时再经 `MaskComposite(destination: rawMask1, source: rawMask0, x: 0, y: 0, operation: "subtract")` 消除交叠区；
  - 复用 `SINGLE_TEMPLATE` 时**必须 `delete g["4"]`**，将 `"7"`/`"8"`/`"25"`/`"26"` 的 `clip` 重接 `["2", 0]`，`"98"`/`"99"` 的 `model` 接 `["1", 0]`，并**全部覆写 `"7"`/`"8"`/`"25"`/`"26"` 的 `text`**（杜绝模板残留 `aigrilsV1.0` LoRA 与单人鲸鱼娘精修词）；
  - `RegionalSampler`（节点 `"11"`）精确必填输入：`{ seed, seed_2nd: 0, seed_2nd_mode: "ignore", steps: 34, base_only_steps: 10, denoise: 1.0, samples: ["10", 0], base_sampler: ["401", 0], regional_prompts: ["450", 0], overlap_factor: 16, restore_latent: true, additional_mode: "DISABLE", additional_sampler: "AUTO", additional_sigma_ratio: 0.3 }`；
  - `KSamplerAdvancedProvider`（`"401"`/`"416"`/`"436"`）精确必填输入：`{ cfg: 4.8, sampler_name: "euler", scheduler: "sgm_uniform", sigma_factor: 1.0, basic_pipe }`；
  - `ToBasicPipe`（`"400"`/`"415"`/`"435"`）：`{ model, clip, vae: ["3", 0], positive, negative }`；
  - `RegionalPrompt`（`"417"`/`"437"`）：`{ mask, advanced_sampler }`；
  - `CombineRegionalPrompts`（`"450"`）：`{ regional_prompts1: ["417", 0], regional_prompts2: ["437", 0] }`；
  - 区域 LoRA 须先校验合法（`validateParts` 拒绝 `< 0.4` / `> 1.1` / 非法文件名），再将有效权重钳制至 `Math.min(lora.weight, 0.9)`；
  - Base 与 Stage 2a / Stage 2b / 条件 FaceDetailer **严禁串联两个角色 LoRA**（一律走纯底模 `["1", 0]` / `["2", 0]`，Stage 2a `"27"` `denoise: 0.28`，Stage 2b `"199"` `denoise: 0.18`，FaceDetailer `"212"` 不注入角色 `roleInject`）。
- 画布校验：`Number.isInteger(width) && Number.isInteger(height) && width >= 64 && height >= 64 && width % 8 === 0 && height % 8 === 0`；`r8 = (n: number) => Math.round(n / 8) * 8`。
- `framing` / `spacing` 生效不静默丢弃：`framing === "wide"` 向场景段补入 `wide shot, full body`（若未包含），`spacing === "apart"` 向场景段补入 `standing apart`（若未包含）。
- 保留 `makeInteractionGraph` 历史门面导出与 `workflow-interaction.json`；保留双人禁用 `style`/`ref`/`fast` 的既有契约；不新增任何未被引用的 `messages.json` key。

## Review Focus

1. **全比例画布与小画布防御**：全 7 种比例 × 3 布局下所有 mask `w >= 8 && h >= 8 && x + w <= width && y + h <= height`，且 `width < 64` 或 `<= 0` 或非 8 倍数抛 `invalid interaction canvas`（Task 1 单测覆盖）。
2. **`SINGLE_TEMPLATE` 残留清理**：`buildRegionalMultiGraph` 产出图绝不含残留 `"4"`、`"7"/"8"/"25"/"26"` 全部重接 `["2", 0]` 且覆写正文，杜绝 Stage 2a/2b 把双人洗回单人鲸鱼娘（Task 1 单测覆盖）。
3. **同 LoRA / 0-LoRA 分流防串色、保触发词下划线与突破 800 字单人限制**：`deepseek`+`glm` 同 `.safetensors` 或 0-LoRA 跨族降级时，`claude_girl` 等触发词下划线完好、不重复前置 `parts[0]` 特征、`parts[0].text + parts[1].text > 800` 不抛错（Task 2 单测覆盖）。
4. **`layout` 参数边界与报错文案自洽**：非法 `layout` 抛 `draw_composition`（文案含 `layout` 合法枚举），脱离 `characters` 传 `layout` 抛 `draw_composition_multi`（文案含 `layout`），均在 `onLongWork`/`onSubmitted` 前拒绝（Task 3 单测覆盖）。
5. **非 `multi` 后端与 `framing`/`spacing` 能力闸**：`anima2b`/`krea2` 传 `characters` 抛 `draw_mode_unsupported`，`fake_limited`（`modes.multi: true, framing: false, spacing: false`）传 `framing`/`spacing` 抛 `draw_composition_unsupported`（Task 3 单测覆盖）。

---

### Task 1: 实现 `2A-Clean` 区域互斥构图器 `regional-multi.ts`

**Depends on:** `none`

**Files:**
- Create: `src/tools/draw/backends/anima3.8b/regional-multi.ts`
- Modify: `src/tools/draw/backends/types.ts`（新增 `DrawMultiLayout` 与 `DrawBuildRequest.layout`）
- Test: `test/draw-backends-regional.test.ts`

**Interfaces:**
- Consumes: `Graph`, `Link`, `Node` from `../../engine.ts`; `DrawLoraRef`, `DrawMultiLayout`, `DrawMultiPart`, `DrawPromptProfile` from `../types.ts`; 通过 `RegionalMultiDeps` 参数注入纯 helper 与 `SINGLE_TEMPLATE`（零循环依赖）。
- Produces:
  - `export type DrawMultiLayout = "left_right" | "top_bottom" | "foreground_background"` in `src/tools/draw/backends/types.ts`
  - `export interface MaskRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number }`
  - `export function computeDisjointRects(width: number, height: number, layout: DrawMultiLayout): { rect0: MaskRect; rect1: MaskRect; subtractFrom: 0 | 1 | 2 }`
  - `export function buildDualBasePrompt(args: { prompt: string; parts: readonly DrawMultiPart[]; layout: DrawMultiLayout; framing?: "normal" | "wide"; spacing?: "together" | "apart"; stripScoreTags?: boolean }, deps: DualPromptDeps): string`（同时供 Task 2 的同 LoRA / 0-LoRA 预编译双人路径复用！）
  - `export function buildRegionalMultiGraph(input: RegionalMultiInput, deps: RegionalMultiDeps): Graph`

- [ ] **Step 1: 在 `src/tools/draw/backends/types.ts` 新增 `DrawMultiLayout` 与 `DrawBuildRequest.layout?: DrawMultiLayout`**

- [ ] **Step 2: 编写 `test/draw-backends-regional.test.ts` 失败测试**

覆盖：
1. `computeDisjointRects` 全 7 种 Anima 比例 × 3 布局：`x >= 0, y >= 0, w >= 8, h >= 8, x + w <= width, y + h <= height`；`left_right` `rect0.x + rect0.w === rect1.x, subtractFrom === 0`；`top_bottom`/`foreground_background` `subtractFrom === 2`；
2. 非法画布（`width: 0` / `-8` / `32` / `910`）与非法 LoRA 权重（`0.2` / `1.5`）抛错（先校验再钳制 `0.9`，不吞异常）；
3. `buildRegionalMultiGraph`（2-LoRA `left_right`）：
   - `g["4"] === undefined`（模板残留 LoRA 必须删除）；
   - `g["7"]`/`"8"`/`"25"`/`"26"` 的 `clip` 均为 `["2", 0]`，`"98"`/`"99"` 的 `model` 均为 `["1", 0]`，`"25".inputs.text` 不含模板残留 `aigirls`/`deepseek` 且包含 `qualityPrefix` + 双人正文 + `styleSuffix`；
   - `g["11"]` 为 `RegionalSampler`，验证全部精确必填字段（`samples: ["10", 0]`, `steps: 34`, `base_only_steps: 10`, `denoise: 1`, `overlap_factor: 16`, `restore_latent: true`, `seed_2nd_mode: "ignore"`, `additional_mode: "DISABLE"`, `base_sampler: ["401", 0]`, `regional_prompts: ["450", 0]`）；
   - 全图无任何 `FeatherMask`、无 `RSMultiCharacter*`；
   - `g["400"]`/`"415"`/`"435"` 为 `ToBasicPipe`，`g["401"]`/`"416"`/`"436"` 为 `KSamplerAdvancedProvider`（`euler`/`sgm_uniform`/`cfg: 4.8`）；
   - `g["410"]` / `g["430"]` 各自挂独立 LoRA 且权重钳制 `<= 0.9`（传入 `1.0` 时实际为 `0.9`），各自经 `ModelSamplingAuraFlow(6)` → `HaDeSAnimaAttentionGuidance`；
   - `g["420"]..` / `g["440"]..` 使用全画布 `SolidMask(0, W, H)` + `SolidMask(1, w, h)` + `MaskComposite(or, x, y)`；`top_bottom` / `foreground_background` 额外存在 `g["445"]` `MaskComposite(subtract)`；
   - Stage 2a `"27"` `denoise: 0.28`、Stage 2b `"199"` `denoise: 0.18`、FaceDetailer `"212"` 不含角色 `inject` 词；
4. 1-LoRA + 普通人场景：普通人侧不生成 `AnimaLoRARemapTagLoader`，直接复用 `["101", 0]` / `["2", 0]`；
5. `buildDualBasePrompt` 验证：
   - 保留 `1girl, 1boy` / `2boys` 不强拼 `2girls`；无人数词时自动补 `2girls`；
   - `framing: "wide"` 补 `wide shot, full body`；`spacing: "apart"` 补 `standing apart`；
   - 中性方位词（`On the left,` / `On the right,`、`In the lower front,` / `Above,`、`In the foreground,` / `In the background,`），若 `part.text` 已有对应方位起手词不重复叠字；
   - 触发词下划线（如 `claude_girl`）不被 `normalizeAnimaPrompt` 抹成空格；
   - `prompt === ""` + `bypass` / `pbypass` 时不产生 `"2girls, ."` 且透传 `bypass` / `pbypass` 到 Base `"7"` 与 Stage 2 `"25"`；
6. `hd: true`、`modelFile` 覆盖、`promptProfile.stripScoreTags: true`。

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test test/draw-backends-regional.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 4: 实现 `src/tools/draw/backends/anima3.8b/regional-multi.ts`**

节点 ID 分配表（在 `SINGLE_TEMPLATE` 之上增改，绝不与 `1..38`, `95..101`, `196..200`, `210..213` 冲突）：
- 删除 `"4"`（残留单人 LoRA）；重接 `"98"/"99".model = ["1", 0]`，`"7"/"8"/"25"/"26".clip = ["2", 0]`；
- `"7"`（Base 正向）、`"8"`（Base 负向）、`"25"`（Stage 2 正向，与 `"7"` 相同）、`"26"`（Stage 2 负向，与 `"8"` 相同）；
- `"400"` `ToBasicPipe`（Base：`["101", 0]`, `["2", 0]`, `["3", 0]`, `["7", 0]`, `["8", 0]`） → `"401"` `KSamplerAdvancedProvider`；
- Region 0：可选 `"410"` `loraLoader` → `"411"` `ModelSamplingAuraFlow(6)` → `"412"` `HaDeSAnimaAttentionGuidance`（无 LoRA 时直接复用 `["101", 0]` / `["2", 0]`）；`"413"` pos / `"414"` neg → `"415"` `ToBasicPipe` → `"416"` `KSamplerAdvancedProvider` → `"417"` `RegionalPrompt`；mask `"420"`/`"421"`/`"422"`；
- Region 1：可选 `"430"` `loraLoader` → `"431"` `ModelSamplingAuraFlow(6)` → `"432"` `HaDeSAnimaAttentionGuidance`；`"433"` pos / `"434"` neg → `"435"` `ToBasicPipe` → `"436"` `KSamplerAdvancedProvider` → `"437"` `RegionalPrompt`；mask `"440"`/`"441"`/`"442"`（`subtractFrom === 2` 时 `"445"` `MaskComposite(subtract)`）；
- `"450"` `CombineRegionalPrompts({ regional_prompts1: ["417", 0], regional_prompts2: ["437", 0] })`；
- `"11"` 替换为 `RegionalSampler`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/draw-backends-regional.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git1 add src/tools/draw/backends/types.ts src/tools/draw/backends/anima3.8b/regional-multi.ts test/draw-backends-regional.test.ts
git1 commit -m "feat(draw): 实现 2A-Clean 互斥分区双人构图器"
```

---

### Task 2: 将 Anima `mode === "multi"` 接入 2A-Clean 与同 LoRA / 0-LoRA 预编译分流

**Depends on:** `Task 1`

**Files:**
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: `buildDualBasePrompt`, `buildRegionalMultiGraph` from `./regional-multi.ts`; `DrawMultiLayout` from `../types.ts`.
- Produces:
  - `SingleBuildInput` 扩展 `precompiledBody?: string`、`sharedLora?: DrawLoraRef`、`forceMultiSubject?: boolean`：用于同 LoRA / 0-LoRA 双人直通路径，跳过 `normalizeAnimaPrompt`（已由 `buildDualBasePrompt` 分别规整，保住下划线触发词）、跳过 `insertRoleAfterSubjectCount`（避免单侧全局前置串色）、不触发 `part.text <= 800` 单人上限，且强制屏蔽 FaceDetailer `roleInject`；
  - `createAnimaFamilyBackend` 的 `mode === "multi"`：
    - 校验 `validateParts(parts)`；
    - 判断 `lora0 = parts[0].role?.lora`、`lora1 = parts[1].role?.lora`；
    - 均无 LoRA，或 `lora0 && lora1 && lora0.file === lora1.file`（同 `.safetensors`）→ 调用 `buildDualBasePrompt` + `buildSingleGraph({ precompiledBody, sharedLora: lora0 && lora1 ? { file: lora0.file, weight: Math.max(lora0.weight, lora1.weight) } : undefined, forceMultiSubject: true, ... })`；
    - 否则（1-LoRA + 普通人，或 2-LoRA 不同文件）→ 调用 `buildRegionalMultiGraph`；
    - 保留 `makeInteractionGraph` 历史门面导出不变。

- [ ] **Step 1: 更新并扩充 `test/draw-backends.test.ts` 与 `test/draw-backends-anima.test.ts` 失败测试**

覆盖：
1. `test/draw-backends.test.ts`：
   - 分层红线检查列表（`:91-103`）新增 `src/tools/draw/backends/anima3.8b/regional-multi.ts`；
   - 2-LoRA 不同文件 → `"11"` 为 `RegionalSampler`、`"410"`/`"430"` 各自挂独立 LoRA、无 `FeatherMask`；
   - 1-LoRA + 普通人 → `"11"` 为 `RegionalSampler`、普通人侧复用 `["101", 0]`；
   - 同 `.safetensors`（如 `deepseek` + `glm` 同用 `aigrilsV1.0.safetensors`）→ 分流 `buildSingleGraph`（`"11"` 为 `KSampler`、仅 `"4"` 加载一次共享 LoRA 取 `Math.max(w0, w1)`、不重复前置 `parts[0]` 特征、触发词下划线完好、`"212"` 不含角色词）；
   - 0-LoRA 双人（含跨族降级与 `parts[0].text.length + parts[1].text.length > 800` 长描述）→ 分流 `buildSingleGraph`、`"claude_girl, orange hair"` 与 `"aigirls, blue hair"` 下划线完好、不抛 `invalid single part text`；
   - 同步更新 `:374-377`、`:415-433`、`:575-588` 存量 `mode: "multi"` 断言对齐新 2A-Clean / 分流节点拓扑（保留 `makeInteractionGraph` 独立函数旧 RS smoke 断言不变）；
2. `test/draw-backends-anima.test.ts:38`：`overrideMulti` 的 `UNETLoader` 断言改为节点 `"1"`（并增加 2-LoRA 与同 LoRA 覆盖 `modelFile` 断言）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: FAIL.

- [ ] **Step 3: 更新 `src/tools/draw/backends/anima3.8b/index.ts`**

- 扩展 `SingleBuildInput` 支持 `precompiledBody` / `sharedLora` / `forceMultiSubject`；
- 切换 `createAnimaFamilyBackend.buildGraph` 的 `mode === "multi"` 分支至上述智能分流 + `buildRegionalMultiGraph`；
- 透传 `layout` / `framing` / `spacing` / `bypass` / `pbypass` / `promptProfile` / `modelFile` / `hd`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/draw-backends-regional.test.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/index.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts
git1 commit -m "feat(draw): 将 Anima 双人模式切换至 2A-Clean 与同 LoRA 智能分流"
```

---

### Task 3: 恢复 `draw` 双人入口、新增 `layout` 参数并同步文档与 `tags` 指南

**Depends on:** `Task 2`

**Files:**
- Modify: `src/tools/draw/tool.ts`
- Modify: `src/tools/draw/schema.json`
- Modify: `src/tools/draw/messages.json`（仅更新既有 `draw_composition` 与 `draw_composition_multi` 字符串值，零新增 key）
- Modify: `src/tools/draw/TOOL.md`
- Modify: `src/tools/tags/guides.ts`, `src/tools/tags/TOOL.md`
- Modify: `test/draw-tool.test.ts`, `test/tags.test.ts`

**Interfaces:**
- Consumes: `DrawMultiLayout`, `DrawBuildRequest.layout` from `./backends/types.ts`.
- Produces: `draw` 工具对外参数 `layout?: "left_right" | "top_bottom" | "foreground_background"`，开放 `characters` 双人入口。

- [ ] **Step 1: 更新 `test/draw-tool.test.ts`（并检查 `test/tags.test.ts`）编写失败测试**

覆盖：
1. 支持 `multi` 的后端传 `characters`（2 项）+ `layout` 正常放行并将 `parts` 与 `layout` 透传给 `backend.buildGraph`；
2. 非法 `layout` 抛 `draw_composition`（错误文案含 `layout`），脱离 `characters` 传 `layout` 抛 `draw_composition_multi`（错误文案含 `layout`），均不触发 `onLongWork`；
3. 不支持 `multi` 的后端（`fake_anima2b` / `anima2b` / `krea2`）传 `characters` 仍抛 `draw_mode_unsupported`；
4. `fake_limited`（`modes.multi: true, framing: false, spacing: false`）传 `framing`/`spacing` 正确抛 `draw_composition_unsupported`（修复 C3.3 存量测试）；
5. `characters` 与 `style`/`ref`/`fast`/顶层 `character` 互斥仍严格拒绝。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/draw-tool.test.ts`
Expected: FAIL.

- [ ] **Step 3: 实现 `tool.ts`、`schema.json`、`messages.json`、`draw/TOOL.md`、`tags/guides.ts`、`tags/TOOL.md`**

- `tool.ts`：移除 `MULTI_PIPELINE_ENABLED` 屏蔽；新增 `args.layout` 校验（复用 `draw_composition` / `draw_composition_multi`）并透传 `layout` 给 `backend.buildGraph`；
- `messages.json`：更新 `draw_composition`（补充 `layout 只认 left_right、top_bottom 或 foreground_background`）与 `draw_composition_multi`（补充 `layout`），**零新增 key**；
- `schema.json`：
  - 新增 `layout` 属性定义；
  - 更新 `prompt` 描述（明确传 `characters` 时顶层 `prompt` 只写人数（非 `2girls` 时注明）+ 互动动作/视角 + 公共场景光影，单人外貌服饰只写进 `characters[].description` 防双写重复；3+ 人或挂 `style` 画双人不传 `characters` 时在 `prompt` 写 4 段式分句）；
  - 更新 `characters` 描述（说明 `characters[0]` 为左/下/前景、`characters[1]` 为右/上/后景，后端自动对 1-LoRA/2-LoRA 走 2A-Clean、对同 LoRA/0-LoRA 走单管线分流）；
- `draw/TOOL.md`、`tags/guides.ts`、`tags/TOOL.md`：解除 `characters` 屏蔽指引，保留 `test/tags.test.ts` 守卫的 4 类拓扑空间锚定例句（供 3+ 人/风格双人/参考）并同步说明 `characters` + `layout` 双人用法。

- [ ] **Step 4: 运行全套测试与检查确认通过**

Run:
- `node --test test/draw-backends-regional.test.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts test/draw-tool.test.ts test/draw-models.test.ts test/tags.test.ts`
- `npm run prompts`
- `npx tsc --noEmit --strict --target esnext --module nodenext --moduleResolution nodenext --skipLibCheck --allowImportingTsExtensions src/tools/draw/backends/types.ts src/tools/draw/backends/anima3.8b/regional-multi.ts src/tools/draw/backends/anima3.8b/index.ts src/tools/draw/tool.ts src/tools/tags/guides.ts`

Expected: 全部测试 0 失败、`npm run prompts` 退出码 0、改动文件无 TS 报错。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/tool.ts src/tools/draw/schema.json src/tools/draw/messages.json src/tools/draw/TOOL.md src/tools/tags/guides.ts src/tools/tags/TOOL.md test/draw-tool.test.ts test/tags.test.ts
git1 commit -m "feat(draw): 恢复双人入口并接入 2A-Clean 布局参数"
```

---

### Task 4: 线上代码真机冒烟验证（1-LoRA + 2-LoRA + 同 LoRA 分流）与验收合入

**Depends on:** `Task 3`

**Files:**
- 无仓内代码修改（临时脚本放 scratch，不提交入库）

- [ ] **Step 1: 用真实 `anima38bBackend.buildGraph({ mode: "multi", ... })` + `execGraph` 跑 3 张真机冒烟**

经 Mac Mini `http://127.0.0.1:18190` 遵守 `/queue` 单飞闸与模型预检，跑 3 张：
1. `1-LoRA + 普通人`（`castorice` + 普通黑发眼镜女，`layout: "left_right"`）→ 验证无 LoRA 侧复用 `["101", 0]`/`["2", 0]` 真机跑通、零彩框零串色；
2. `2-LoRA` 微侧背后抱（`claude` + `castorice`，`layout: "left_right"`）→ 验证 `RegionalSampler` 线上无报错、本尊还原度与零彩框；
3. `同 LoRA 多角色`（`deepseek` + `glm`）→ 验证自动分流至 `buildSingleGraph` 预编译双人路径真机出图正常。

- [ ] **Step 2: 整分支 `code-review` 插件建账 + Swarm Carbon 只读验收审查 → 合并 `main`、清理 worktree、部署上线**
