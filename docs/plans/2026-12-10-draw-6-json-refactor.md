# 画图管线全显式 6-JSON 静态化重构实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将仓内全部 8 条画图后端管线重构为「每模型全显式多份 WYSIWYG `workflow*.json`（支持双人的 5 个后端各 6 份：`single-fast` / `single` / `single-hd` / `multi-fast` / `multi` / `multi-hd`；仅单人的 3 个后端各 3 份：`single-fast` / `single` / `single-hd`）+ 极薄动态注入器 TS」，彻底消除 TS 覆写静态节点/参数与正负向默认词三处散落问题，并配套跨 JSON 防漂移单测守卫。

**Architecture:** 每个后端目录内直接存放真实可拖入 ComfyUI 运行的 0-LoRA 静态 JSON（共 5×6 + 3×3 = **39 份**，删除全部旧 `workflow.json` / `workflow-interaction.json` / `workflow-interaction-single.json` / `interaction-presets.json`，正式退役零生产调用方的 `makeInteractionGraph` / `runInteraction*` 兼容路径）。静态拓扑（模型名、`PatchSageAttention`、`AnimaFirstBlockCache`、`ModelSamplingAuraFlow`、`HaDeS`、Stage 1/2a/2b 采样器/步数/CFG/denoise/倍率、`FaceDetailer`、HD 像素超分、双人 RS 骨架节点）与默认正负向词模板（正向含 `{{PROMPT}}` 槽位，负向直接写基线文本）均以 JSON 为唯一事实源。TS 退化为纯动态注入器，仅在 `structuredClone` 后的图上填入运行时变量（`prompt`、`seed`/`passSeed`、`width`/`height`、可选 `cfg`、`bypass`/`pbypass`/`nbypass`、可选 `style`/`role` LoRA、`ref` 参考图支路、`FaceDetailer` 动态 `max_value`、双人 RS 动态角色/坐标/留白），不再删除占位 `98/99/101` 或覆写静态采样拓扑。

**Tech Stack:** TypeScript (ESM, Node.js `node:test`), ComfyUI workflow JSON, `scripts/comfyui/manifest.json` 资产守卫。

**Spec:** 用户确认架构决策（每模型 6 份显式 JSON，不支持 `multi` 的模型仅 3 份单人 JSON；保留 `oneObsessionAnima_v40`，并已上线设为默认底模的 `oneObsessionAnima_v30`）+ `AGENTS.md` §6 画图红线。

## Global Constraints

- **一模型一独立管线（8:8 严格 1:1）**：`models.ts` 8 个模型与 `backends/` 8 个目录一一对应；后端目录之间严禁互相 import，严禁造家族工厂，唯一允许跨后端复用的公共层为 `anima-primitives.ts` / `types.ts` / `ids.ts` / `engine.ts`（`test/draw-models.test.ts` 守卫）。
- **`anima-primitives.ts` 洁净红线（全文子串匹配，含注释！）**：严禁在代码或注释中出现以下 10 个禁用子串：`readFileSync`、`KSampler`、`steps:`、`cfg:`、`shift`、`denoise`、`sampler_name`、`createAnimaFamilyBackend`、`qualityPrefix`、`negativeBaseline`（`test/draw-models.test.ts:159` 守卫）。
- **0-LoRA 静态基线**：全部 39 份 JSON 不得包含任何 LoRA 节点（无占位节点 `4`；`multi*.json` 中 `302` 所有 `character*_lora` 为 `"None"`，模型与 CLIP 默认直连基线链），彻底杜绝 0-LoRA / 双 LoRA 请求误带陌生占位 LoRA。
- **采样与降噪红线（`AGENTS.md` §6）**：Stage 2a `denoise ≤ 0.40`，Stage 2b `denoise ≤ 0.28`，严禁 3 倍 latent 扩散；仅 `single` / `single-hd` 启用条件式远景小脸 `FaceDetailer`（`denoise ≤ 0.38`）；`multi*` 与 `ref` 严禁 `FaceDetailer`；`multi*` 严禁 `HaDeS`。
- **加速不变量**：
  - `anima3.8b`：6 份 JSON 均含 `901` (`PatchSageAttention`, `sage`)、无 `98/99`；`single-fast` / `multi-fast` 含 `902` fast 均衡档（`0.10 / 0.15~0.90 / 2`）；`single` 含 `902` 高画质档（`0.06 / 0.20~0.80 / 1`）；`single-hd` / `multi` / `multi-hd` 无 `902`；仅 `single*` 含 `101` HaDeS，`multi*` 无 `101`。
  - `anima2b` & `anima2b-v30`：3 份 JSON 均含 `901` (`PatchSageAttention`, `sage`)、无 `98/99/101`；仅 `single-fast` 含 `902` fast 均衡档（`0.10 / 0.15~0.90 / 2`）；`single` / `single-hd` 无 `902`。
  - 2.9B 族（`anima2.9b` / `miaomiao-2.9b` / `nova-2.9b` / `hooch-2.9b`）：6 份 JSON 均无 `901/902`、均保留 `98`（shift 6）/ `99`（shift 3.5）；`single*` 含 `101` HaDeS、`multi*` 无 `101`；`single`/`single-hd`/`multi`/`multi-hd` 静态内嵌 Stage 2b（`196-200`，single 0.24 / multi 0.08），`*-fast` 无 Stage 2b。
  - `krea2`：3 份 JSON：`single-fast` 纯 Turbo（无 `1/11/7` Raw 节点），`single` Raw+Turbo Hybrid，`single-hd` Raw+Turbo+HD（`95/96/97` × `0.5`）。
- **`ref` 改图零行为漂移约束**：
  - 所有后端 `ref` 均**不做 `1girl, solo` 自动补全**、**不混入 `film grain` 等单人尾缀**、**不启用 `FaceDetailer`**、**不经 `12` SaveImage 落盘 `output/`**（`outputType` 统一保持 `"temp"`）；
  - `anima3.8b`、`anima2b`、`anima2b-v30` 的 `ref`（无论 `fast` 或非 `fast`）均从 `single-fast.json` 克隆：保留原 `ref` 节点体系（`7/72/9`、`outputNode: "9"`、`outputType: "temp"`、LoRA `88/93`、`stageNodes: ["43","91"]`、`stageMap`）；非 `fast` 时删 `902` 并把下游重接 `["901",0]`（`anima3.8b` 同时设 `7.steps = 38`），若 `hd=true` 且非 `fast` 则在 `9` 前接 `95/96/97`；`anima3.8b` 的 `fitFastBaseSize` 仅在非 `ref`（latent 节点 `6` 存在）时调用；
  - 2.9B 族的 `ref+fast` 克隆 `single-fast.json`；`ref`（非 `fast`）克隆 `single.json`（或 `single-hd.json`），执行确定性 5 步适配：(1) 删 `210-213` FaceDetailer 并把 `200` 直连至 `38`（或 `96`）；(2) 删 `12` Initial SaveImage 并将 `38` 改为 `PreviewImage`（`outputNode: "38"`, `outputType: "temp"`）；(3) 跳过 `1girl, solo` 补全并传 `suffixOverride: ""`（去 `film grain`）；(4) 插 `19/20` 删 `10`，设 `98.shift = 3.5`、`11.steps = 38`、`11.denoise = refStrength`；(5) `stageMap = { sketch: ["14","22"], refine: ["196","199"], ...(hd ? { detail: ["96"] } : {}) }`、`deadline = 480_000`、`workingVariant = "draw"`；
  - `krea2` 的 `ref`：算 `startStep = clamp(round(8 * (1 - strength)), 0, 7)`；`startStep < 2` 按 `hd` 克隆 `single.json` / `single-hd.json`；`startStep >= 2` 且 `!hd` 克隆 `single-fast.json`；`startStep >= 2` 且 `hd` 克隆 `single-hd.json` 并删 `1/11/7`、把 `13` 切为纯 Turbo（`add_noise: "enable"`, `start_at_step: startStep`, `end_at_step: 8`, `latent_image: ["20",0]`），保留 `95/96/97` HD。
- **旧姿态互动路径正式退役**：删除 `makeInteractionGraph` / `makeInteractionSingleGraph` / `runInteraction` / `runInteractionSingle` 与全部 `workflow-interaction.json` / `interaction-presets.json`；`comfy.ts` 收敛为 `{ ComfyBusy, ComfyExecutionFailed, comfyUrl, execGraph, runExclusive, uploadRefImage, makeGraph, runComfy }` 及对应类型（零生产调用方受影响，`qwen_draw` 仅用引擎导出）。
- **验证基准**：`tsconfig.json` 不含 `src/tools/draw/**` 与 `test/draw-*`，所有任务验收必须以 `node --test` 与 `npm run prompts` 为硬门禁（最终加跑 `npm run typecheck && npm run prompts && npm test`）。
- **提交规范**：`type(scope): 中文祈使句`，≤50 字，无句号，无 AI 署名。

## Review Focus

1. **`ref` 改图零漂移（人数补全 / 尾缀 / 3.8b `902` / `output/` 落盘 / `krea2` `ref+hd+startStep>=2`）**：由 Task 2/3/4/5/6 各自 `ref` 矩阵单测与启动自检钉死。
2. **`renderPromptTemplate` 绝不破坏角色触发词下划线（如 `claude_girl`）且绝不残留 `{{PROMPT}}`**：各段由后端按原规则预规范化，原语只拆槽位 + 剥 `score_*` + `joinPromptSegments`（由 Task 1 与 Task 5 单测钉死）。
3. **0-LoRA 静态基线与双人 RS 整节点替换**：全部 39 份 JSON 不含任何 LoRA 节点，`multi*.json` 的 `301/302/303` 在运行时整节点替换，0-LoRA / 共享 LoRA / 双 LoRA 均不串味（由 Task 5/6/10 单测钉死）。
4. **`comfyui-setup.test.ts` 扫描正则同步与 39 份 JSON 全覆盖防漂移**：将 `test/comfyui-setup.test.ts:108` 正则改为 `/^(single|multi)(-fast|-hd)?\.json$/` 并断言扫描计数 === **39**；`test/draw-workflow-json.test.ts` 锁定同模型跨 JSON 一致性（排除 `212` / `301` 局部节点，krea2 锁定节点 `10`，旧 `workflow.json` 禁令仅限 `src/tools/draw/backends/*/` 不误伤 `qwen_draw/workflow.json`）。
5. **移除 `models.ts` 静态 `promptProfile` 后无空转测试与死链路**：同步清理 `prepare.ts:219` 死赋值，把 `test/draw-tool.test.ts:941-977` 改写为验证默认后端路径真实产出 JSON 内置默认词（不再 `deepEqual(undefined, undefined)`）。

---

## Execution Strategy & File Structure

- **推荐执行方式**：**串行（Serial）**——因 `test/draw-backends*.test.ts` 为多后端共享测试文件，且 Task 7–9（`miaomiao`/`nova`/`hooch`）须直接以 Task 6（`anima2.9b`）产物同构派生（仅换 `unet_name`/`id`/注释），串行可保证**每个 Task 提交后 `npm test` 100% 绿灯**，无共享测试合并冲突。
- **若需并行**：仅 Wave 2 内 `Group A (Task 2/3/4)`、`Group B (Task 5)`、`Group C (Task 6)` 的后端目录严格互斥（共享测试统一推迟到 Wave 3 合并后修，且 Task 7–9 必须在 Task 6 合并后执行）。

### 统一 39 份 JSON 清单与节点号约定

| 后端（8 个） | JSON 文件集合 | 节点体系 |
|---|---|---|
| `anima2b-v30` / `anima2b` | `single-fast.json`, `single.json`, `single-hd.json` (各 3) | `single-fast`: direct 系（`1/901/902/2/3/4/5/6/7/43/90/91/92/70/71/72/73/9`）；`single`/`single-hd`: single 系（`1/901/2/3/7/8/10/11/12/14/21/22/23/24/25/26/27/28/210-213/[95-97]/38`，无占位 `4`） |
| `krea2` | `single-fast.json`, `single.json`, `single-hd.json` (3) | `single-fast`: 纯 Turbo（`10/2/3/4/5/6/12/13/8/9/14`）；`single`/`single-hd`: Raw+Turbo Hybrid（`1/10/2/3/4/5/6/11/12/7/13/8/[95-97]/9/14`） |
| `anima3.8b` | `single-fast.json`, `single.json`, `single-hd.json`, `multi-fast.json`, `multi.json`, `multi-hd.json` (6) | `single*`: 同上 + `101` HaDeS、`901` 全有、`902` 仅 `single-fast`(均衡) 与 `single`(高画质)、无 `98/99`/无 Stage 2b；`multi*`: `1/901/[902 仅 multi-fast]/2/3/301-305/11/12/21-28/[95-97 仅 multi-hd]/38` |
| `anima2.9b` / `miaomiao-2.9b` / `nova-2.9b` / `hooch-2.9b` | 各 6 份（同 `anima3.8b` 命名，共 24） | 无 `901/902`，全含 `98`(shift 6)/`99`(shift 3.5)；`single*` 含 `101` HaDeS；`single`/`single-hd` 含 Stage 2b `196-200`(0.24) + `210-213` FaceDetailer；`multi`/`multi-hd` 含 Stage 2b `196-200`(0.08) 无 `101`/无 `210-213`；`*-hd` 含 `95-97`(0.375) |

---

### Task 1: 公共原语层补充纯函数 Prompt 槽位渲染与负向拼接

**Depends on:** `none`

**Files:**
- Modify: `src/tools/draw/backends/anima-primitives.ts`
- Create: `test/draw-workflow-json.test.ts`

**Interfaces:**
- Consumes: `anima-primitives.ts` 既有 `joinPromptSegments`、`stripTrailingComma`
- Produces（导出于 `src/tools/draw/backends/anima-primitives.ts`，**全文含注释严禁出现 10 个禁用子串**）:
  - `export const PROMPT_SLOT = "{{PROMPT}}";`
  - `export function extractPromptSlotParts(templateText: string): { readonly prefix: string; readonly suffix: string };`
  - `export function renderPromptTemplate(templateText: string, bodySegments: ReadonlyArray<string | undefined>, opts?: { readonly stripScoreTags?: boolean; readonly prefixOverride?: string; readonly suffixOverride?: string; readonly beforeSuffix?: ReadonlyArray<string | undefined>; readonly afterSuffix?: ReadonlyArray<string | undefined> }): string;`
  - `export function renderNegativeTemplate(templateText: string, opts?: { readonly overrideBase?: string; readonly nbypass?: string; readonly stripScoreTags?: boolean }): string;`

> **规范化契约（S5）**：`bodySegments` / `beforeSuffix` / `afterSuffix` 由各后端按原规则预规范化（用户 prompt 走 `normalizeAnimaPrompt`，角色触发词走 `escapeInjected(normalizeTagForm(stripRoleSubjectTags()))` 保留下划线）；`renderPromptTemplate` **绝不对 `bodySegments` 再做下划线转空格**，仅做：(1) 按 `{{PROMPT}}` 拆出 `prefix`/`suffix`（支持 `prefixOverride`/`suffixOverride` 覆盖）；(2) 若 `stripScoreTags === true`，对 `prefix` 与 `suffix` 剥除 `score_*` 词；(3) 按 `[prefix, ...bodySegments, ...beforeSuffix, suffix, ...afterSuffix]` 经 `joinPromptSegments` 合并。

- [ ] **Step 1: Write failing unit tests in `test/draw-workflow-json.test.ts`**

断言覆盖：
1. `extractPromptSlotParts` 四形态（前缀+后缀、仅前缀、仅后缀、无占位符）；
2. `renderPromptTemplate`：前缀型 / 后缀型替换无残留 `{{PROMPT}}` 无双逗号；`bodySegments` 含 `claude_girl` 保持下划线不变；`bodySegments` 全空时不产生首尾逗号；`prefixOverride: ""` / `suffixOverride: ""` 精确清空对应侧；`beforeSuffix`（3.8b `bypass` 在尾缀前）与 `afterSuffix`（2B/2.9B `bypass` 在尾缀后）顺序精确；`stripScoreTags: true` 剥除 `score_9/8/7`；
3. `renderNegativeTemplate`：追加 `nbypass`、`overrideBase` 覆盖、`stripScoreTags: true` 剥除 `score_1/2/3`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/draw-workflow-json.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement helpers in `src/tools/draw/backends/anima-primitives.ts`**

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/draw-workflow-json.test.ts test/draw-models.test.ts`
Expected: PASS（含 `test/draw-models.test.ts:159` 洁净红线测试通过）

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/backends/anima-primitives.ts test/draw-workflow-json.test.ts
git1 commit -m "refactor(draw): 为公共原语层增加模板槽位渲染纯函数"
```

---

### Task 2: 重构 `anima2b-v30` 为 3 份显式 WYSIWYG JSON + 极薄注入器

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/backends/anima2b-v30/single-fast.json`
- Create: `src/tools/draw/backends/anima2b-v30/single.json`
- Create: `src/tools/draw/backends/anima2b-v30/single-hd.json`
- Delete: `src/tools/draw/backends/anima2b-v30/workflow.json`
- Delete: `src/tools/draw/backends/anima2b-v30/workflow-interaction.json`
- Delete: `src/tools/draw/backends/anima2b-v30/workflow-interaction-single.json`
- Modify: `src/tools/draw/backends/anima2b-v30/index.ts`
- Modify: `test/draw-backends-anima.test.ts`（补充 `anima2b-v30` `single`/`fast`/`hd`/`ref`/`ref+hd` 全矩阵断言）

**Interfaces:**
- Produces: `export interface Templates { readonly singleFast: Graph; readonly single: Graph; readonly singleHd: Graph; }`, `validateTemplates`, `validateAnima2bV30AccelInvariants`, `anima2bV30Backend`

- [ ] **Step 1: Author 3 explicit 0-LoRA JSONs for `anima2b-v30`**

- `unet_name`: `"oneObsessionAnima_v30.safetensors"`，`weight_dtype: "default"`，无 `98/99/101`，无占位 LoRA 节点 `4`；
- 正向槽位：`"masterpiece, best quality, amazing quality, very aesthetic, absurdres, highres, new, newest, score_9, score_8, score_7, {{PROMPT}}"`（`single`/`single-hd` 无 `film grain` 尾缀）；
- 负向基线：`"worst quality, low quality, score_1, score_2, score_3, lowres, blurry, jpeg artifacts, artist name, censor, old, oldest, early, shiny skin"`；
- `single-fast.json`：`901` + `902`(fast 均衡档 `0.10/0.15/0.90/2`)，Stage 1 `7` (`er_sde/simple/25/4.0`)，Stage 2a `72` (`1.5× scale_by 0.375 / er_sde/simple/25/4.0/0.38`)，输出 `9` PreviewImage；
- `single.json`：`901`（无 `902`），Stage 1 `11` (`er_sde/simple/32/4.0`)，Stage 2a `27` (`1.5× / er_sde/simple/25/4.0/0.38`)，静态 `210-213` FaceDetailer（`er_sde/simple/18/4.5/0.34`，`212.text = "masterpiece, best quality, amazing quality, very aesthetic, absurdres, highres, new, newest, score_9, score_8, score_7, detailed eyes, detailed face, {{PROMPT}}"`），输出 `38` SaveImage；
- `single-hd.json`：同 `single.json` + 静态 `95/96/97`（`4x-AnimeSharp` × `0.375`）接至 `38`。

- [ ] **Step 2: Rewrite `src/tools/draw/backends/anima2b-v30/index.ts` & delete legacy JSONs**

- `fast` / `ref`（含 `ref+fast` 与 `ref+hd`）均克隆 `singleFast`：`ref` 插 `19/20` 删 `6` 设 `7.denoise = refStrength`，非 `fast` 时删 `902` 并把 `7`/`72`（或 style/role LoRA 链头）改接 `["901",0]`，若 `hd && !fast` 在 `9` 前接 `95/96/97`；**保持 `outputNode: "9"`, `outputType: "temp"`, `stageMap`, LoRA `88/93`，不做 `1girl, solo` 补全**；
- `single` 克隆 `single` / `singleHd`：仅填动态 prompt/negative/seed/passSeed/size/optional style(`88`)/role(`4`, native)/`211.max_value`/`212.text`/`filename_prefix`。

- [ ] **Step 3: Add `anima2b-v30` `ref` / `hd` tests in `test/draw-backends-anima.test.ts` & verify**

Run: `node --test test/draw-backends-anima.test.ts test/draw-models.test.ts`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/tools/draw/backends/anima2b-v30/ test/draw-backends-anima.test.ts
git1 commit -m "refactor(draw): 将 anima2b-v30 重构为 3 份显式工作流 JSON"
```

---

### Task 3: 重构 `anima2b`（`oneObsessionAnima_v40`）为 3 份显式 WYSIWYG JSON + 极薄注入器

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/backends/anima2b/{single-fast,single,single-hd}.json`
- Delete: `src/tools/draw/backends/anima2b/{workflow,workflow-interaction,workflow-interaction-single}.json`
- Modify: `src/tools/draw/backends/anima2b/index.ts`

**Interfaces:**
- Produces: `Templates`, `validateTemplates`, `validateAnima2bAccelInvariants`, `anima2bBackend`（与既有 v4.0 行为 100% 等价）

- [ ] **Step 1: Author 3 explicit 0-LoRA JSONs for `anima2b`**

- `unet_name`: `"oneObsessionAnima_v40.safetensors"`，拓扑与 Task 2 同结构；
- 正向：`single-fast.json` 为 `"masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, {{PROMPT}}"`；`single.json` / `single-hd.json` 保留原单人尾缀 `"masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, {{PROMPT}}, detailed, intricate, film grain, depth of field"`（`212.text` 为 `"masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, detailed eyes, detailed face, {{PROMPT}}"`）；
- 负向：`"low quality, worst quality, score_1, score_2, score_3, early, old, monochrome, lips, shiny skin, abs, sketch, pubic hair"`。

- [ ] **Step 2: Rewrite `src/tools/draw/backends/anima2b/index.ts` & delete legacy JSONs**

`ref` 同样走 `singleFast` 克隆适配（与 Task 2 相同规则），保 `test/draw-backends-anima.test.ts:276-291, 347` 零改动全绿。

- [ ] **Step 3: Run targeted tests**

Run: `node --test test/draw-backends-anima.test.ts test/draw-tool.test.ts`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/tools/draw/backends/anima2b/
git1 commit -m "refactor(draw): 将 anima2b 重构为 3 份显式工作流 JSON"
```

---

### Task 4: 重构 `krea2` 为 3 份显式 WYSIWYG JSON + 极薄注入器

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/backends/krea2/{single-fast,single,single-hd}.json`
- Delete: `src/tools/draw/backends/krea2/workflow.json`
- Modify: `src/tools/draw/backends/krea2/index.ts`
- Modify: `test/draw-backend-krea2.test.ts`（补 `ref` × `startStep >= 2` × `hd` 2×2 矩阵断言）

**Interfaces:**
- Produces: `KREA2_RAW_MODEL_FILE`, `Krea2Templates`, `validateKrea2Template(templates?: Krea2Templates | Graph): void`, `krea2Backend`

- [ ] **Step 1: Author 3 explicit JSONs for `krea2`**

- `single-fast.json`：纯 Turbo 完整图（节点 `10/2/3/4/5/6/12/13/8/9/14`，无 `1/11/7`；`13` `add_noise: "enable"`, `start_at_step: 0`, `end_at_step: 8`, `latent_image: ["4",0]`, `return_with_leftover_noise: "disable"`）；
- `single.json`：Raw (`1/11/7` 0→2) + Turbo (`10/12/13` 2→8) Hybrid；
- `single-hd.json`：同 `single.json` + 静态 `95/96/97`（`4x-AnimeSharp` × `0.5`）接至 `9`。

- [ ] **Step 2: Rewrite `src/tools/draw/backends/krea2/index.ts` & delete `workflow.json`**

- `fast` → `singleFast`；`single` (`!hd`) → `single`；`single` (`hd`) → `singleHd`；
- `ref`：按 `startStep = clamp(round(8 * (1 - strength)), 0, 7)` 与 `hd` 精确选图：`startStep < 2` 选 `hd ? singleHd : single`；`startStep >= 2 && !hd` 选 `singleFast`；`startStep >= 2 && hd` 选 `singleHd` 并删 `1/11/7` 将 `13` 切为纯 Turbo（`add_noise: "enable"`, `start_at_step: startStep`, `end_at_step: 8`, `latent_image: ["20",0]`），保留 `95/96/97` HD；统一插 `19/20` 删 `4`。

- [ ] **Step 3: Add 2×2 `ref × hd` tests in `test/draw-backend-krea2.test.ts` & verify**

Run: `node --test test/draw-backend-krea2.test.ts`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/tools/draw/backends/krea2/ test/draw-backend-krea2.test.ts
git1 commit -m "refactor(draw): 将 krea2 重构为 3 份显式工作流 JSON"
```

---

### Task 5: 重构 `anima3.8b` 为 6 份显式 WYSIWYG JSON、退役旧 `makeInteraction*` 并更新对应测试

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/backends/anima3.8b/{single-fast,single,single-hd,multi-fast,multi,multi-hd}.json`
- Delete: `src/tools/draw/backends/anima3.8b/{workflow,workflow-interaction,workflow-interaction-single,interaction-presets}.json`
- Modify: `src/tools/draw/backends/anima3.8b/{index,regional-multi}.ts`
- Modify: `src/tools/draw/comfy.ts`（收敛移除 `makeInteractionGraph`/`makeInteractionSingleGraph`/`runInteraction`/`runInteractionSingle` 及仅用于旧姿态互动的 `InteractionDraw`/`InteractionPreset`）
- Modify: `test/draw-backends.test.ts`（更新 `:136-138` 6 模板篡改校验与 `:1054-1125` `comfy.ts` 门面收敛断言）
- Modify: `test/draw-backends-anima.test.ts`（移除 `:773-788` 已退役的 `makeInteractionGraph` 断言）
- Modify: `test/draw-backends-regional.test.ts`（`:25-30` 与 `makeDeps()` `:66-137` 迁移至新 3 份 `multi*.json` deps，显式保留现有提示词断言语义）

**Interfaces:**
- Produces:
  - `export interface Anima38bTemplates { readonly singleFast: Graph; readonly single: Graph; readonly singleHd: Graph; readonly multiFast: Graph; readonly multi: Graph; readonly multiHd: Graph; }`
  - `export function validateAnima38bTemplates(templates?: Anima38bTemplates, expectedUnet?: string): void`
  - `export function validateAnima38bAccelInvariants(graph: Graph): void`
  - `export const FBCACHE_PROFILES`, `export const ANIMA38B_RATIO_SIZES`, `export const anima38bBackend`, `export function makeGraph(...)`
  - `RegionalMultiDeps` 更新为接收 `multiTemplates: { readonly fast: Graph; readonly standard: Graph; readonly hd: Graph }`（不再接收 `singleTemplate`/`defaultQualityPrefix`/`defaultNegative`/`applyHd`/`accelerateModel`）

- [ ] **Step 1: Author 6 explicit 0-LoRA JSONs for `anima3.8b`**

全部 6 份统一写死：
- `unet_name`: `"DeltaMix 3.8B V8.safetensors"`, `weight_dtype: "default"`, 含 `901` (`PatchSageAttention`, `sage`), 无 `98/99`, 无 Stage 2b, 无占位 LoRA 节点 `4`；
- 正向槽位：`"{{PROMPT}}, anime, official art, illustration, masterpiece, best quality, absurdres, highres, score_7"`（`single`/`single-hd` 的 `212.text = "detailed eyes, detailed face, {{PROMPT}}"`）；
- 负向基线：`"worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia, signature, artist name, bad hands, fused hands, pubic hair, lips, shiny skin, old, early"`；
- `single-fast.json`：`902` fast 均衡档（`0.10/0.15/0.90/2`）+ `101` HaDeS，Stage 1 `7` (`dpmpp_2m/sgm_uniform/30/4.5`)，Stage 2a `72` (`1.4× 0.35 / dpmpp_2m/sgm_uniform/20/3.0/0.32`)，输出 `9`；
- `single.json`：`902` 高画质档（`0.06/0.20/0.80/1`）+ `101` HaDeS，Stage 1 `11` (`40` 步)，Stage 2a `27` (`1.4× / 20/3.0/0.32`)，静态 `210-213` FaceDetailer (`18/3.0/0.34`)，输出 `38`；
- `single-hd.json`：**无 `902`**，`101` HaDeS，同 `single.json` + 静态 `95/96/97` (`0.375`)；
- `multi-fast.json`：`902` fast 均衡档，无 `101`，静态 `301-305`（`302` 0-LoRA 基线）+ `11` (`RSMultiCharacterSampler`, fast 步数) + Stage 2a (`21-28`, fast 步数/倍率)，输出 `38`；
- `multi.json`：无 `902`，无 `101`，标准双人步数/倍率，输出 `38`；
- `multi-hd.json`：同 `multi.json` + 静态 `95/96/97` (`0.375`)。

- [ ] **Step 2: Thin `anima3.8b/{index,regional-multi}.ts`, converge `comfy.ts`, and delete legacy JSONs**

- `fast` 与 `ref` 均克隆 `singleFast`：`ref` 插 `19/20` 删 `6` 设 `denoise = refStrength`，非 `fast` 时删 `902` 重接 `101`/`72`（或 LoRA 链头）回 `["901",0]`、设 `7.steps = 38`，若 `hd && !fast` 接 `95/96/97` 到 `9`；仅非 `ref` 且 `fast` 时调用 `fitFastBaseSize`（M2）；`bypass` 经 `beforeSuffix` 保持位于尾部锚点之前（S5）；
- `single` 克隆 `single` / `singleHd`；`multi` 经 `regional-multi.ts` 按 `(fast, hd)` 克隆 `multiFast`/`multi`/`multiHd`，`301/302/303` 整节点替换（S1），`11`/`25`/`26` 填动态 prompt/negative/seed/size，共享 LoRA 动态插 `4` 并重连 `11/27.model` 与 `11/25/26.clip`。

- [ ] **Step 3: Update `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`, `test/draw-backends-regional.test.ts` & verify**

Run: `node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts test/draw-backends-regional.test.ts`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/tools/draw/backends/anima3.8b/ src/tools/draw/comfy.ts test/draw-backends.test.ts test/draw-backends-anima.test.ts test/draw-backends-regional.test.ts
git1 commit -m "refactor(draw): 将 anima3.8b 重构为 6 份显式工作流 JSON 并退役旧互动兼容路径"
```

---

### Task 6: 重构 `anima2.9b` 为 6 份显式 WYSIWYG JSON + 极薄注入器

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/backends/anima2.9b/{single-fast,single,single-hd,multi-fast,multi,multi-hd}.json`
- Delete: `src/tools/draw/backends/anima2.9b/{workflow,workflow-interaction,workflow-interaction-single,interaction-presets}.json`
- Modify: `src/tools/draw/backends/anima2.9b/{index,regional-multi}.ts`
- Modify: `test/draw-backends-anima.test.ts`（更新 2.9B `ref` 新信封/节点断言；注意保留同构对比测试并在 Task 7–9 补齐其余三支 2.9B 后继续全绿）

**Interfaces:**
- Produces: `Anima29bTemplates`, `validateTemplates`, `anima29bBackend`, `makeGraph`（移除已退役的 `makeInteractionGraph`/`makeInteractionSingleGraph`）

- [ ] **Step 1: Author 6 explicit 0-LoRA JSONs for `anima2.9b`**

- `unet_name`: `"2.9V8.safetensors"`，无 `901/902`，无占位 `4`，全 6 份保留 `98`(shift 6)/`99`(shift 3.5)；
- 正向：`single-fast.json` 为 `"masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, {{PROMPT}}"`；`single.json`/`single-hd.json`/`multi*.json` 为 `"masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, {{PROMPT}}, detailed, intricate, film grain, depth of field"`（`212.text = "masterpiece, best quality, absurdres, score_7, score_8, score_9, anime, detailed eyes, detailed face, {{PROMPT}}"`）；
- 负向：`"low quality, worst quality, score_1, score_2, score_3, early, old, monochrome, lips, shiny skin, abs, sketch, pubic hair"`；
- 6 份采样/拓扑参数精确锁定：
  - `single-fast.json`：`101` HaDeS，Stage 1 `7` (`er_sde/beta57/28/4.5`)，Stage 2a `72` (`0.3 / er_sde/simple/6/4.5/0.28`)，无 Stage 2b/FaceDetailer/HD；
  - `single.json`：`101` HaDeS，Stage 1 `11` (`res_2s/beta57/40/4.5`)，Stage 2a `27` (`0.35 / er_sde/simple/22/4.5/0.36`)，静态 Stage 2b `196-200` (`0.35 / er_sde/simple/14/4.5/0.24`, model `["99",0]`)，静态 FaceDetailer `210-213` (`18/4.5/0.34`, 1.96×)，无 HD；
  - `single-hd.json`：同 `single.json` + 静态 HD `95-97` (`0.375`, ~2.94×)；
  - `multi-fast.json`：无 `101`，静态 `301-305` (0-LoRA) + `11` (`euler_ancestral/sgm_uniform/22/4.5`, model `["98",0]`) + Stage 2a `27` (`0.3 / er_sde/simple/8/4.2/0.12`, model `["99",0]`)，无 Stage 2b/HD；
  - `multi.json`：无 `101`，`11` `30` 步，Stage 2a `0.35 / 14 步 / 0.12`，静态 Stage 2b `196-200` (`10 / 4.2 / 0.08`)，无 HD；
  - `multi-hd.json`：同 `multi.json` + 静态 HD `95-97` (`0.375`)。

- [ ] **Step 2: Thin `anima2.9b/{index,regional-multi}.ts` & delete legacy JSONs**

实现 Global Constraints 中锁定的 2.9B `ref` 5 步适配（非 fast 克隆 `single`/`singleHd`、剥离 `210-213` 与 `12`、`38` 切 `PreviewImage`/`temp`、去 `1girl, solo` 与 `film grain`、`98.shift=3.5`、`11.steps=38`、`stageMap` 对齐）。

- [ ] **Step 3: Run targeted tests**

Run: `node --test test/draw-backends-anima.test.ts`
Expected: PASS（注：若 `draw-backends-anima.test.ts:625` 同构循环对比 `anima2.9b` 与尚未改造的 `miaomiao/nova/hooch`，在 Task 7–9 连续完成后恢复全绿，或将 Task 6–9 合并验收）

- [ ] **Step 4: Commit**

```bash
git1 add src/tools/draw/backends/anima2.9b/ test/draw-backends-anima.test.ts
git1 commit -m "refactor(draw): 将 anima2.9b 重构为 6 份显式工作流 JSON"
```

---

### Task 7–9: 派生 `miaomiao-2.9b`、`nova-2.9b`、`hooch-2.9b` 各自 6 份显式 JSON + 极薄注入器（S6）

**Depends on:** `Task 6` *(须在 Task 6 之后执行，以 Task 6 产物逐目录独立复制并仅替换 `unet_name`/`id`/注释，零跨目录 import，保证 2.9B 四后端逐字节同构)*

- **Task 7 (`miaomiao-2.9b`)**：
  - Files: Create `src/tools/draw/backends/miaomiao-2.9b/{single-fast,single,single-hd,multi-fast,multi,multi-hd}.json`, Delete legacy 4 JSONs, Modify `{index,regional-multi}.ts`
  - Values: `id: "miaomiao-2.9b"`, `unet_name: "MiaoMiao_Anima_LH3D2.9B_1.0.safetensors"`, 导出 `miaomiao29bBackend`
  - Commit: `refactor(draw): 将 miaomiao-2.9b 重构为 6 份显式工作流 JSON`
- **Task 8 (`nova-2.9b`)**：
  - Files: Create `src/tools/draw/backends/nova-2.9b/{single-fast,single,single-hd,multi-fast,multi,multi-hd}.json`, Delete legacy 4 JSONs, Modify `{index,regional-multi}.ts`
  - Values: `id: "nova-2.9b"`, `unet_name: "NovaAnimeAMV70.safetensors"`, 导出 `nova29bBackend`
  - Commit: `refactor(draw): 将 nova-2.9b 重构为 6 份显式工作流 JSON`
- **Task 9 (`hooch-2.9b`)**：
  - Files: Create `src/tools/draw/backends/hooch-2.9b/{single-fast,single,single-hd,multi-fast,multi,multi-hd}.json`, Delete legacy 4 JSONs, Modify `{index,regional-multi}.ts`
  - Values: `id: "hooch-2.9b"`, `unet_name: "HoocH_Hentai_v20.safetensors"`, 导出 `hooch29bBackend`
  - Commit: `refactor(draw): 将 hooch-2.9b 重构为 6 份显式工作流 JSON`

- [ ] **Step 1: Generate each backend's 6 JSONs & thin TS independently from Task 6 output (replacing only id/unet/comments)**
- [ ] **Step 2: Verify 2.9B 4-backend isomorphism & zero cross-imports**

Run: `node --test test/draw-backends-anima.test.ts test/draw-models.test.ts`
Expected: PASS（含 `test/draw-backends-anima.test.ts:625-687` 四后端同构测试全绿）

- [ ] **Step 3: Commit each backend cleanly (or 3 atomic commits)**

---

### Task 10: 清理 `models.ts` 静态 `promptProfile`、修复 `comfyui-setup` 扫描并落地 39 份 JSON 防漂移守卫

**Depends on:** `Task 2, Task 3, Task 4, Task 5, Task 6, Task 7, Task 8, Task 9`

**Files:**
- Modify: `src/tools/draw/models.ts`（移除 `SPECS` 中所有静态 `promptProfile` 字段，默认词唯一事实源归属各后端 JSON）
- Modify: `src/tools/draw/prepare.ts`（清理 `:219` 恒为 `undefined` 的 `promptProfile` 死赋值；保留 `DrawBuildRequest.promptProfile` 运行时覆盖接口供实验脚本/单测直调 `backend.buildGraph`）
- Modify: `test/draw-workflow-json.test.ts`（补齐 39 份 JSON 全量防漂移、0-LoRA、零断链、降噪红线、无占位符泄漏、2.9B 四后端同构守卫）
- Modify: `test/comfyui-setup.test.ts`（`:108` 正则改为 `/^(single|multi)(-fast|-hd)?\.json$/`，断言精确扫描 **39** 份 JSON，标题更新为 8 个后端）
- Modify: `test/draw-models.test.ts`（更新 `:30-80` 移除静态 `promptProfile` 断言）
- Modify: `test/draw-tool.test.ts`（改写 `:941-977`：断言默认后端路径真实产出 JSON 内置默认正负向词，消除 `deepEqual(undefined, undefined)` 空转）
- Modify: `AGENTS.md`（§6 记录全显式 6/3 份工作流 JSON 与 0-LoRA 静态基线约定）

- [ ] **Step 1: Clean `models.ts` and `prepare.ts`**
- [ ] **Step 2: Implement full 39-JSON drift-guard suite in `test/draw-workflow-json.test.ts`**

精确守卫项（吸收 S1 / S3 / S4 / S6）：
1. **文件集合精确匹配（仅扫 `src/tools/draw/backends/*/`，不碰 `qwen_draw/workflow.json`）**：5 个双人后端恰好 6 份，3 个单人后端恰好 3 份，总数 === 39，严禁残留旧 `workflow.json` / `workflow-interaction*.json` / `interaction-presets.json`。
2. **0-LoRA 静态基线 & 零断链**：全部 39 份 JSON 不含 `LoraLoader` / `AnimaLoRARemapTagLoader`；所有 `[nodeId, slot]` 引用无断链；`302` 的 `character*_lora` 全为 `"None"`。
3. **拓扑与红线守卫**：`anima3.8b`/`anima2b`/`anima2b-v30` 零 `ModelSamplingAuraFlow`；`anima2b`/`anima2b-v30`/全部 `multi*` 零 `HaDeSAnimaAttentionGuidance`；全部 `*-fast` 与 `multi*` 零 `FaceDetailer`；全部 `*-hd` 含 `95/96/97`，非 HD 零 `95/96/97`；Stage 2a `denoise ≤ 0.40`、Stage 2b `denoise ≤ 0.28`、FaceDetailer `denoise ≤ 0.38`。
4. **同模型跨 JSON 防漂移**：
   - 主 UNET 等于 `backend.defaultModelFile`（`krea2` `single`/`single-hd` 显式校验节点 `10` 为 Turbo、节点 `1` 为 `KREA2_RAW_MODEL_FILE`）；
   - Anima 族同模型下所有 JSON 的主负向节点文本完全一致；正文槽位节点（排除 `212` FaceDetailer 与 `301` RS 逐角色字段）的前缀/尾缀按各模型显式声明表一致。
5. **全模式运行时无 `{{PROMPT}}` 泄漏 + 0-LoRA/共享 LoRA/双 LoRA 回归**：对全部 8 后端遍历所有支持模式（含空 `prompt`、`ref`、`hd`、`fast`、`multi`），断言零断链、零 `{{PROMPT}}` 残留、0-LoRA 请求零 LoRA 节点。
6. **2.9B 四后端静态 JSON 同构守卫**：屏蔽 `unet_name` 后，4 个 2.9B 目录对应 6 份 JSON 逐字节同构。

- [ ] **Step 3: Update `test/comfyui-setup.test.ts`, `test/draw-models.test.ts`, `test/draw-tool.test.ts`, `AGENTS.md`**
- [ ] **Step 4: Run full verification suite**

Run: `npm run typecheck && npm run prompts && npm test`
Expected: ALL PASS (`0 fail`)

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/models.ts src/tools/draw/prepare.ts test/ AGENTS.md
git1 commit -m "refactor(draw): 移除静态 promptProfile 并补齐 39 份 JSON 防漂移守卫"
```

---

## Plan Review Record (Stage ①)

- **Reviewer**: `pi-worker heavy` (`glm-5.4`, `thinking: max`, `readOnly: true`, task `e2ef36eb-2740-4131-9c59-81163baac2aa`)
- **Applied Criticals**:
  - **C1**（逐 Task 验收门与共享测试冲突）：将受影响的测试改造显式划归到对应 Task（Task 2/4/5/6/10），明确推荐串行以保证每 commit `npm test` 全绿，并补全 `test/draw-backends-regional.test.ts` `makeDeps` 重写。
  - **C2**（`makeInteractionGraph` 互斥）：采纳方案 A，正式退役零生产调用方的 `makeInteractionGraph`/`makeInteractionSingleGraph`/`runInteraction*` 与全部 `workflow-interaction.json`/`interaction-presets.json`，收敛 `comfy.ts` 导出。
  - **C3**（`ref` 4 处行为漂移）：`anima3.8b`/`anima2b`/`anima2b-v30` 的 `ref` 改为克隆 `single-fast.json`（保留原节点号/`temp`/LoRA `88/93`/零 `1girl, solo`/零 `film grain`/非 fast 删 `902`）；2.9B 非 fast `ref` 写死 5 步适配（去 `210-213`/`12`、`38` 切 `PreviewImage`/`temp`、去 `1girl, solo` 与 `film grain`、`98.shift=3.5`、`11.steps=38`）。
- **Applied Suggestions & Minors**:
  - **S1–S7 & M1–M4** 全部内化至 Global Constraints 与 Task 1/4/5/6/7–9/10（0-LoRA 静态基线、`krea2` `ref+hd+startStep>=2`、`comfyui-setup.test.ts:108` 扫描正则 + 39 份计数、守卫精准范围、不破坏触发词下划线的 `renderPromptTemplate` 契约、2.9B 四后端从 Task 6 派生、`prepare.ts:219` & `draw-tool.test.ts:941` 清理、`anima-primitives.ts` 10 个禁用子串含注释、非 ref 才调 `fitFastBaseSize`）。
- **Deferred**: `scripts/experiments/interaction-tune.ts` 属历史一次性实验脚本，不进入生产路径；如后续需要可另行适配 `buildRegionalMultiGraph`。
