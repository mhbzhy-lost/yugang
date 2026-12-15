# Anima 复杂构图（避坑重构版）与 Vision 1MP 早停验伤 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 基于仓库历史实验一手结论（`PIPELINE-V1.md`、E5/E5b、E7/E9、E20、HANDOFF 等），彻底避开已证伪路线，以零新插件优先的务实架构落地两项能力：① **Vision 1MP 底图早停验伤（Gatekeeper）**；② **异构强构图模型定结构 → Anima 3.8B 转画风与两段精修**（替代不兼容 52 层的 LLLite 与触顶的 RS 调参），并附带一次低成本的 `RSMultiCharacterInteraction` 去留快验。

**Architecture:** 严格保持 `src/tools/draw/{tool.ts, engine.ts, backends/*}` 三层分层与 `outbox` 直发契约。先将 Anima 构图器在内部拆成 `buildDraftGraph`（1MP 初采样）与 `buildPolishGraph`（Stage 2a `1.4×` → Stage 2b `1.4×` → 条件式远景 FaceDetailer → 可选 `hd`），由 `tool.ts` 在单飞锁内编排「1MP 初采样 → `models.vision` 致命硬伤快检（最多重抽 2 次，异常 fail-open）→ 精修」。面对复杂空间构图/多人互动，不强挂与 3.8B V8（52 层）不兼容的 2B LLLite，也不在 RS 分域参数上继续内耗，而是采用仓库既有的 **“结构-画风解耦”路线**：用强空间理解底座（现有 `qwen_image_2.1` 或 `oneObsessionAnima_v40` 2B+LLLite）出 1MP 结构底图，再经 Anima 3.8B V8（带角色 LoRA + 新画质链）以中高降噪（`shift=3.5, denoise 0.55–0.65`）转画风与注入角色，最后接入同一套 `buildPolishGraph`。

**Tech Stack:** TypeScript (ESM, `node:test`), ComfyUI HTTP `/prompt` API, 仓库既有 `models.vision` / `models.vision_fallback`, 仓库既有 `qwen_draw` (`qwen_image_2.1`) / `anima3.8b` (`DeltaMix 3.8B V8`) / `anima2b` (`oneObsessionAnima_v40`)。**Task 1–3 均零新增 ComfyUI 第三方插件。**

## 历史实验红线（绝不重走的已证伪死路）

本计划严格尊重仓库 `experiments/` 与 git 历史（`75fd9f6^`、`b2a2e3c`、`93e3d71`、`e710725`）已证死的结论：
1. **禁止往 3.8B V8（52 层）直接挂社区 2B LLLite 或 token pose adapter**：2B LLLite 权重与 52 层形状不兼容（`HANDOFF:58`）；`anima_v8_3dpose` 经 E5/E5b 三态对照（0/0.8/1.2）证死对成图位置无引导力，已于 `b2a2e3c` 摘除。
2. **禁止在 RS 分域/提示词/全局 LoRA 上继续调参解双人隔离**：位置拉力已到头（E7/E9）、朝向 2D 投影结构性缺失、紧贴拥抱“真拥抱+不复制”白盒互斥、单人因 E20 分域削弱槽位词早已退出 RS（`93e3d71`）；全局 LoRA/权重/uc/提示搬家全部证伪。
3. **禁止重做已证伪的局部修复/背景先行分层/非矩形 owner**：C 组接触修复、D-scene v1/v2 与 RUN2 背景先行分层、B2 非矩形 owner 均已在 `PIPELINE-V1.md:29-34` 明确否决。
4. **实验方法论红线**：任何新构图路线必须**同 seed 严格单变量开关对照**（吸取 E5b 静默无效与 E20 假阳性教训），先出 4–8 张校准图经主人视觉终判，不轻信单一机械指标。

## Global Constraints

- **分层红线**：`ids.ts` 零外部 import；`engine.ts` / `models.ts` / `backends/*` 严禁 import `fish-config.ts`；Vision 调用经 `ToolPackageDeps` 注入，复用 `config/models.json` 的 `vision` / `vision_fallback`，禁止新增模型环境变量。
- **受控热配置四处必同步**（`AGENTS.md §4`）：新增 `drawVisionGate` / `drawVisionMaxRetries` 须同步 `src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example` 与消费链路透传。
- **单飞锁与取消围栏**（`AGENTS.md §5`）：两段执行（含 Vision 重抽或跨模型结构底图）全程包在同一次 `runExclusive` 内，透传 `context.abortSignal`；`fast` 模式永远跳过 Vision 验伤与跨模型结构底图。
- **验证与提交**：改代码必跑 `npm test`，改文档/文案必跑 `npm run prompts`，Git 命令优先用 `git1`。

## Review Focus

1. **两段拆图导致 LoRA / `shift=3.5` / `promptProfile` 丢失**：`buildPolishGraph` 必须完整保留 `role.lora`、`style.lora`、`promptProfile` 与 `ModelSamplingAuraFlow(shift=3.5)`，与原一体化图完全对齐。→ Task 1 单测断言全链路一致。
2. **Vision 验伤误杀、坏 JSON 或超时阻塞主链路**：Vision 快检必须设 15s 独立超时、容错解析 JSON，并在超时/解析失败/重试耗尽时 **fail-open** 放行当前 1MP 图进入 `polish`，绝不拖死画图。→ Task 2 单测全覆盖。
3. **跨模型结构底图（Qwen-Image-2.1 → Anima 3.8B）降噪区间失调**：`denoise` 过低（<0.45）会保留 Qwen 的非二次元质感且角色 LoRA 吃不进；过高（>0.75）会破坏原构图结构。必须通过同 seed 开关对照脚本（`denoise 0.50 / 0.58 / 0.65 @ shift=3.5`）做 4–8 张主人视觉标定，再冻结默认值。→ Task 3 强制先出对照脚本再接线。
4. **1MP 中间图临时文件越权或泄漏入 `gen/`**：中间底图只经 `uploadRefImage` 传给 ComfyUI，受控命名 `/^yugang-(?:draft|ref)-[a-f0-9-]{36}\.png$/`，不落盘 `gen/`、不进 `outbox`。→ Task 1 & Task 2 单测守卫。
5. **RS 去留决策避免陷入无限调参**：Task 4 严格限定仅做 1–2 次扩散测试已安装的 `RSMultiCharacterInteraction`（时间分层），达标则留、不达标直接彻底归档 RS 双人管线代码。

---

### Task 1: 拆解 Anima `buildDraftGraph` 与 `buildPolishGraph` 两段原子构图器

**Depends on:** `none`

**Files:**
- Modify: `src/tools/draw/backends/types.ts`
- Modify: `src/tools/draw/backends/anima3.8b/index.ts`
- Test: `test/draw-backends.test.ts`, `test/draw-backends-anima.test.ts`

**Interfaces:**
- Consumes: 现有 `buildSingleGraph`、`applyStage2b`、`applyConditionalFaceDetailer`、`applyHd`
- Produces:
  - `DrawBackend` 新增可选两段接口：
    - `buildDraftGraph?(request: DrawBuildRequest): DrawBuiltGraph`（1MP 初采样 + `ModelSamplingAuraFlow(6)` + `HaDeSAnimaAttentionGuidance` + `res_2s/beta57` 40 步 → `VAEDecode` → `PreviewImage`）
    - `buildPolishGraph?(request: DrawBuildRequest & { readonly draftInputName: string }): DrawBuiltGraph`（`LoadImage(draftInputName)` → Stage 2a `1.4×@0.36` → Stage 2b `1.4×@0.24` → 条件式远景 FaceDetailer → 可选 `hd` `1.5×`）
  - 严格校验 `draftInputName` 匹配 `/^yugang-(?:draft|ref)-[a-f0-9-]{36}\.png$/`。

- [ ] **Step 1: Write failing tests for `buildDraftGraph` and `buildPolishGraph` parity & path validation**
- [ ] **Step 2: Run tests to verify they fail** (`node --test test/draw-backends.test.ts test/draw-backends-anima.test.ts`)
- [ ] **Step 3: Implement `buildDraftGraph` and `buildPolishGraph` in `anima3.8b/index.ts` (DRY, sharing prompt/LoRA helpers)**
- [ ] **Step 4: Run tests to verify they pass**
- [ ] **Step 5: Commit** (`git1 commit -m "feat(draw): 拆出 Anima 两段式 draft 与 polish 原子构图器"`)

---

### Task 2: 接入 Vision 1MP 底图早停验伤门禁（零新插件，`drawVisionGate` 热开关）

**Depends on:** `Task 1`

**Files:**
- Create: `src/tools/draw/vision-gate.ts`
- Modify: `src/fish-config.ts`, `src/tools/config/TOOL.md`, `fish.config.example`
- Modify: `src/tools/types.ts`, `src/tools/draw/tool.ts`, `src/app/runtime.ts`, `src/fish/tool-surface.ts`
- Test: `test/draw-vision-gate.test.ts`, `test/draw-tool.test.ts`, `test/draw-config.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `buildDraftGraph` / `buildPolishGraph`，以及经 `ToolPackageDeps` 注入的 `visionInspectDraft`
- Produces:
  - `export interface VisionGateVerdict { readonly pass: boolean; readonly fatal: "none" | "extra_limbs" | "broken_face" | "subject_mismatch" | "wrong_count"; readonly reason: string; }`
  - `export function parseVisionGateResponse(raw: string): VisionGateVerdict`（容错剥离围栏，解析失败 fail-open）
  - `fish.config.json` 新增热开关 `drawVisionGate`（默认 `false` 灰度，验证后切 `true`）与 `drawVisionMaxRetries`（默认 `2`，`0..3`），四处同步。
  - `tool.ts` 在单飞锁内执行 `draft` → 15s 超时 `visionInspectDraft` → 致命硬伤则换 seed 重抽（最多 2 次）→ 过检或 fail-open 上传 1MP 进入 `polish` → 仅成品落盘 `gen/` 并入 `outbox`；`fast` 模式永远跳过。

- [ ] **Step 1: Write failing tests covering pass / retry-then-pass / retry-exhausted fail-open / vision-error fail-open / config sync**
- [ ] **Step 2: Run tests to verify they fail**
- [ ] **Step 3: Implement `vision-gate.ts`, sync 4 config sites, and wire two-stage gate in `tool.ts` & `runtime.ts`**
- [ ] **Step 4: Run `npm test && npm run prompts` to verify PASS**
- [ ] **Step 5: Commit** (`git1 commit -m "feat(draw): 接入基于 models.vision 的 1MP 底图早停验伤门禁"`)

---

### Task 3: 复杂构图主力方案——「结构-画风解耦」（Qwen-Image-2.1 定结构 → Anima 3.8B 转画风精修，零新插件）

**Depends on:** `Task 1`

**背景依据**：仓库 `HANDOFF:60` 已指明 3.8B V8 无可用 LLLite，推荐“强结构底座定构图 → 3.8B V8 转画风”；且仓库现役 `qwen_draw`（`qwen_image_2.1`）具备极强的自然语言空间构图与多人互动理解，唯一短板是无角色 LoRA（`qwen_draw/TOOL.md`），与 Anima 3.8B（强角色 LoRA + 顶级二次元画风，弱复杂空间）天然互补，且**无需安装任何新插件**。

**Files:**
- Create: `scripts/experiments/anima-structure-transfer-ab.ts`（先做 4–8 张标定对照：`denoise 0.50 / 0.58 / 0.65 @ shift=3.5` vs 纯 Anima 直出，同 seed 单变量，经主人视觉裁定后再接入生产！）
- Modify（仅在标定通过后）: `src/tools/draw/backends/anima3.8b/index.ts`, `src/tools/draw/tool.ts`, `src/tools/draw/schema.json`, `src/tools/draw/TOOL.md`
- Test: `test/draw-backends.test.ts`, `test/draw-tool.test.ts`

**Interfaces:**
- Consumes: `makeQwenGraph` (`src/tools/qwen_draw/comfy.ts`)、Task 1 的 `buildDraftGraph`（支持 `ref` 高/中降噪转画风）与 `buildPolishGraph`
- Produces:
  - 标定实验脚本 `scripts/experiments/anima-structure-transfer-ab.ts`：固定同组复杂构图指令（如多人前后景互动、特定视角动作），并排输出「纯 Anima 直出」vs「Qwen-Image-2.1 1MP 结构底图 → Anima 3.8B (`shift=3.5, denoise=0.58`, 带角色 LoRA) → `buildPolishGraph`」；
  - 标定通过后在 `tool.ts` 增加极窄入口（如可选 `layoutPrompt?: string` 或 `composition?: "direct" | "qwen_guided"`），由模型在遇到复杂空间/多人互动诉求时触发，全程走 `runExclusive` 单飞锁。

- [ ] **Step 1: Implement `scripts/experiments/anima-structure-transfer-ab.ts` (with pure-function unit test + `--dry-run`)**
- [ ] **Step 2: Run 4–8 live calibration pairs on WSL & obtain human visual sign-off on optimal `denoise` (0.50–0.65)**
- [ ] **Step 3: If sign-off PASS, wire `qwen_guided` path into `tool.ts` / `schema.json` / `TOOL.md` with TDD tests; if FAIL, record negative result and stop**
- [ ] **Step 4: Run `npm test && npm run prompts`**
- [ ] **Step 5: Commit**

---

### Task 4: 低成本终审 `RSMultiCharacterInteraction` 去留（1–2 次扩散定生死，不陷入调参）

**Depends on:** `none`

**背景依据**：`PIPELINE-V1.md:38` 明确记录 `RSMultiCharacterInteraction`（采样时间分层，针对双人身份隔离不足）已安装在宿主机但尚未实测，只需 1–2 次扩散即可定去留。

**Files:**
- Create（临时验证）或复用: `scripts/experiments/anima-quality-ab.ts`
- Modify（按实验二选一）:
  - **若有效**：`src/tools/draw/backends/anima3.8b/workflow-interaction.json`、`src/tools/draw/tool.ts`（`MULTI_PIPELINE_ENABLED = true`）、`src/tools/draw/TOOL.md`、`test/draw-tool.test.ts`
  - **若无效**：彻底清理/归档已屏蔽的 `multi` 入口与死代码，避免长期背负维护债。

- [ ] **Step 1: Run 2-seed live test on WSL comparing `RSMultiCharacterInteraction` (delay6) vs `single` direct `2girls` prompt**
- [ ] **Step 2: Obtain human visual verdict (PASS → re-enable `multi`; FAIL → archive `multi` and keep single-pipeline unified)**
- [ ] **Step 3: Apply verdict, run `npm test && npm run prompts`, and commit**
