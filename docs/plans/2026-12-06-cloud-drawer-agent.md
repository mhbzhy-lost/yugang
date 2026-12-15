# 云端专职画图 Agent（`models.drawer` + `draw` 工具瘦身）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在 `config/models.json` 新增可选角色 `drawer`（缺省回退 `main`），将原有 `draw` 工具彻底瘦身为极简自然语言入口（`instruction` + 可选 `ref` + 可选 `reset`），内部由鱼缸侧云端专职画图 Agent 负责全底模（Anima 族 + `Krea 2 Anime-tuned`）、`ref` 改图、角色/风格 LoRA 与双人 RS 构图决策，并按会话维护增量画图上下文；`/draw` 机械命令继续走本地 27B 模型不变。

**Architecture:**
- **模型配置层**：在 `src/model/config.ts` 新增可选角色 `drawer`（`roles.drawer ?? mainRef`，与 `vision` 同范式），同步至 `src/tools/config/`、`README.md`、`scripts/ping.ts` 与 `runtime.ts`（注册 provider 去重 + 启动 `assertModelExists`）→ `FishOptions.drawerModel` → `tool-surface.ts`（`options.drawerModel ?? options.model`）→ `ToolPackageDeps.drawerModel`。
- **Prompt 与协议资产层**：新增 `prompt/drawer.md`（全底模含 Anima + Krea2 与 `ref` 改图的专职画图 System Prompt）、`prompt/drawer-tool.json`（完整 13 参数 Schema，`required: ["prompt", "model"]`，`model.enum` 覆盖全部 7 个底模含 `Krea 2 Anime-tuned` 与 `ref`）、`prompt/drawer-retry.md`（自纠模板，明确无 `tags` 工具、key 仅以目录为准），全部纳入 `PromptSet` 与 `auditPrompts`；`/draw` 专用的 `prompt/draw-llm.*` 保持独立不变。
- **云端规划器层**：新增 `src/tools/draw/cloud-drawer.ts`，经鱼缸统一的 `models.getModel(...) + models.streamSimple(model, { systemPrompt, messages, tools }, { signal, reasoning: "low", maxTokens: 2048 }).result()` 发起规划；先判 `stopReason === "error" | "aborted"` 不自纠，再兼容 `toolCall`（检查 `argumentsError`）与 `text` 裸 JSON（忽略 `thinking` 块）；历史上下文折叠为 `user` 侧结构化块避免伪造 `AssistantMessage` 字段；自纠时保留原样 `AssistantMessage`（含 Gemini `thoughtSignature`）+ `toolResult(isError: true)`；复用 `assertPureEnglishTags`（从 `local-llm.ts` 导出）与 `resolveDrawRequest`。
- **工具面瘦身层**：`src/tools/draw/schema.json` 收敛为 `instruction`（必填）、`ref?`、`reset?`；精简 `src/tools/draw/TOOL.md` 并同步更新 `src/tools/tags/TOOL.md`（消除旧参数冲突）；`src/tools/draw/tool.ts` 持有独立 `LocalDrawSessionStore`（按 `api.conversationId` 隔离，不与 `/draw` 共享），保留 `drawEnabled` 双复核、每轮单次额度（规划失败不消耗额度但单轮规划失败上限 2 次 + `pending` 防并发重入）、`prepareRef` 围栏、`runExclusive` 单飞锁、`bypassOf`（仅锁内注入，严禁进入 `drawer` 消息）、`onLongWork`/`onDrawStage` 与 outbox 直发。

**Tech Stack:** TypeScript (Node.js native strip-types), `node:test`, `@earendil-works/pi-ai` (`models.streamSimple`), ComfyUI multi-family backends (`anima3.8b` / `anima2.9b` / `anima2b` / `krea2`), `fish.outbox`.

**Spec:** 本会话用户需求与确认偏好：
1. 原有 `draw` 工具使用**云端模型**（`config/models.json` 新增可选角色 `drawer`，缺省回退 `main`）；`/draw` 机械命令继续使用**本地模型**（27B），两者独立隔离。
2. 原有 `draw` 工具的云端专职画图 Agent **纳入 `ref` 改图与 `Krea 2 Anime-tuned`**（以及全部 Anima 族底模）。
3. 主模型看到的 `draw` 工具彻底瘦身：只暴露 `instruction`（自然语言）+ 可选 `ref` + 可选 `reset`，不再暴露 13 个底层复杂参数。
4. 原有 `draw` 工具按会话维护增量画图上下文（`LocalDrawTurn` 新增可选 `genRef?` 记录上轮产出图路径，供连续精调与改图参考）。

**Plan Review Record:**
- Reviewer: `drawer-plan-reviewer`（Swarm `claude-opus-5-5-high`，只读独立审查）
- Findings applied: 全部 3 条 Critical（C1–C3）、9 条 Suggestion（S1–S9）及全部适用 Minor 均已吸收到本计划。无未决阻塞项。

## Global Constraints

- **模型可见文案唯一来源**：`drawer` 的 System Prompt（`prompt/drawer.md`）、Tool Schema（`prompt/drawer-tool.json`）、自纠模板（`prompt/drawer-retry.md`）均放 `prompt/` 并纳入 `auditPrompts`；`draw` 工具面说明与回执留在 `src/tools/draw/{TOOL.md,schema.json,messages.json}`，且所有文案 key 必须被 `src/` 字面量 `messages["key"]` 引用，零死文案（`AGENTS.md` §2）。
- **模型选择唯一入口**：新增 `models.drawer` 只在 `config/models.json` 角色表与 `config` 工具中配置，不新增任何环境变量；`config/models.example.json` 保持严格合法 JSON，不写非标准注释键（`AGENTS.md` §4）。
- **密钥零泄露 & 上游错误隔离**：云端调用只经已注入的 `Models` 实例（`models.streamSimple`）；上游 `errorMessage` 绝不回显给主模型（日志仅记脱敏错误码，对外回固定 `draw_plan_failed`）；`bypass`/`pbypass` 仅在单飞锁内经 `buildDrawGraph` 注入，严禁进入 `drawer` 消息（`AGENTS.md` §3）。
- **唯一出口与单飞锁**：`draw` 工具继续走 `runExclusive` 单飞锁、`enqueueOutbound`（outbox 机械直发）、`drawEnabled` 入口+提交前双复核、以及每轮最多 1 次额度（`AGENTS.md` §3, §5）。
- **改完必验**：每个 Task 改完跑 `npm run prompts` 与 `npm test`，不破坏 `test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/prompts.test.ts` 与 `test/draw-remote-config.test.ts`（`AGENTS.md` 顶部）。

## Review Focus

- **`pi-ai` `stopReason` 与多协议返回形态**：`streamSimple(...).result()` 上游报错或取消时返回 `stopReason: "error" | "aborted"` 而非抛异常（凭据缺失才同步抛错）；必须先判 `stopReason`（均不自纠），再取第一个 `name === "draw"` 的 `toolCall`（检查 `argumentsError`）或从 `text` 块（忽略 `thinking` 块）容错提取 JSON；自纠时把原样 `AssistantMessage`（保留 Gemini `thoughtSignature`）+ `toolResult(isError: true)` 追加。
- **`ref` 归一化与白名单硬绑定**：主模型传 `ref` 时先做归一化（trim、去方括号），并在每次 `resolveDrawRequest`（含自纠轮）之前强制覆写 `args.ref`；主模型未传 `ref` 时，仅允许 `drawer` 引用本会话历史 `turns.map(t => t.genRef)` 白名单内的 `gen/<file>`，拒绝一切编造路径。
- **`reset` 失败不破坏旧历史**：`reset: true` 时规划阶段仅忽略历史不提前清空 `store`，待出图成功后才执行 `store.reset(key)` 并用新 `generation` `append`；任何规划/校验/出图失败都不得清空既有历史。
- **规划失败成本上限与并发防重入**：规划期间即置 `state.pending = true`（`finally` 复位，挡同条消息并行重复调 `draw`），单轮规划失败最多允许 2 次（超限拒绝），合并 `AbortSignal.timeout(90_000)` 与 `context.abortSignal`。
- **文档与测试同步防回归**：同步修改 `src/tools/tags/TOOL.md` 消除旧 `draw` 参数指令冲突；同步修改 `test/draw-models.test.ts`（改指 `prompt/drawer-tool.json`）；保留 `drawPlan` 测试注入钩子使 `test/draw-tool.test.ts` 原有 7 类能力预检/多族路由/promptProfile 测试零覆盖率损失；修改 `src/tools/config/TOOL.md` 时保留 `image`/`drawRemote` 锚点字样。

---

### Task 1: `config/models.json` 新增可选角色 `drawer`（缺省回退 `main`）与透传链路

**Depends on:** `none`

**Files:**
- Modify: `src/model/config.ts:60-75,168-270`
- Modify: `src/tools/config/tool.ts:7,44,210-260`
- Modify: `src/tools/config/schema.json`
- Modify: `src/tools/config/TOOL.md`（保留 `image`/`drawRemote` 字样，避免破坏 `test/draw-remote-config.test.ts:411-419`）
- Modify: `README.md`（角色表说明补充可选 `drawer`）
- Modify: `src/fish/types.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/app/runtime.ts`（注册 `modelSelection.drawer` provider 按 `providerId` 对 `main`/`vision`/`visionFallback` 去重 + 启动 `assertModelExists` + 启动日志展示）
- Test: `test/drawer-role.test.ts`

**Interfaces:**
- Consumes: `loadFishModels`, `addFishProvider`, `Models`
- Produces:
  - `ModelRole` 增加 `"drawer"`
  - `FishModelsSelection.drawer: FishModelConfig`（缺省回退 `main`）
  - `FishOptions.drawerModel?: { provider: string; modelId: string }`
  - `ToolPackageDeps.drawerModel?: { provider: string; modelId: string }`（`tool-surface.ts` 统一 `options.drawerModel ?? options.model`）

- [ ] **Step 1: Write the failing tests in `test/drawer-role.test.ts`**

测试覆盖：
1. `models.json` 未写 `models.drawer` 时，`loadFishModels` 返回 `drawer === main`；
2. `models.json` 显式配置 `models.drawer` 时，`loadFishModels` 返回对应 `provider` 与 `modelId`；
3. `config` 工具的 `models_switch` 接受 `role: "drawer"` 并正确写回 `models.json`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/drawer-role.test.ts`
Expected: FAIL（`models 里不认识的角色：drawer`）。

- [ ] **Step 3: Implement `drawer` role across `config.ts`, `config` tool, `tool-surface.ts`, and `runtime.ts`**

1. `src/model/config.ts`：`ModelRole` 与 `ROLES` 加入 `"drawer"`；`FishModelsSelection` 加入 `drawer: FishModelConfig`；`loadFishModels` 参照 `vision` 实现 `const drawerRef = roles.drawer ?? mainRef;`（若与 `main`/`vision` 同 provider+model 直接复用对象）。
2. `src/tools/config/{tool.ts,schema.json,TOOL.md}`：`ROLES`、schema `role.enum` 与 `TOOL.md` 角色表加入 `drawer`（说明：本地 `draw` 工具的云端专职画图 Agent，省略回退 `main`，改完需重启；保留 `image`/`drawRemote` 字样）；`README.md` 角色表同步补充。
3. `src/fish/types.ts` & `src/tools/types.ts` & `src/fish/tool-surface.ts`：新增 `drawerModel?: { provider: string; modelId: string }`，`tool-surface.ts` 透传 `drawerModel: options.drawerModel ?? options.model`。
4. `src/app/runtime.ts`：注册 `modelSelection.drawer` provider（按 `providerId` 对 `main`/`vision`/`visionFallback` 去重）、启动时对 `drawerModel` 跑 `assertModelExists`、传入 `openFish({ ..., drawerModel })`。

- [ ] **Step 4: Run verification**

Run: `npm run prompts && node --test test/drawer-role.test.ts test/models.test.ts test/draw-remote-config.test.ts test/config*.test.ts`
Expected: ALL PASS。

- [ ] **Step 5: Commit**

```bash
git add README.md src/model/config.ts src/tools/config/ src/fish/types.ts src/tools/types.ts src/fish/tool-surface.ts src/app/runtime.ts test/drawer-role.test.ts
git commit -m "feat(model): 在 models.json 新增可选 drawer 画图专职角色"
```

---

### Task 2: 新增云端专职画图 Prompt 与全底模工具协议资产

**Depends on:** `none`

**Files:**
- Create: `prompt/drawer.md`
- Create: `prompt/drawer-tool.json`
- Create: `prompt/drawer-retry.md`
- Modify: `src/prompt/index.ts:24-75,145-185`
- Test: `test/prompts.test.ts`

**Interfaces:**
- Consumes: `DRAW_MODELS`, `DRAW_MODEL_KEYS`
- Produces:
  - `PromptSet.drawer: string`
  - `PromptSet.drawerRetry: string`
  - `PromptSet.drawerToolSchema: Record<string, unknown>`（顶层含 `description` 与 `parameters`，`parameters.required` 为 `["prompt", "model"]`，`model.enum` 等于 `DRAW_MODEL_KEYS` 全集，含 `ref`）

- [ ] **Step 1: Write the failing tests in `test/prompts.test.ts`**

断言：
1. `auditPrompts(PROMPTS)` 包含 `"drawer.md"`、`"drawer-retry.md"`、`"drawer-tool.json"`；
2. `loadPrompts(PROMPTS)` 返回 `drawer`（含 `{{models}}`、`{{characters}}`、`{{styles}}`）、`drawerRetry`（含 `{{error}}`）与 `drawerToolSchema`；
3. `drawerToolSchema.parameters.properties.model.enum` 严格等于 `DRAW_MODEL_KEYS` 全集（含 `Krea 2 Anime-tuned`），`parameters.required` 包含 `"prompt"` 与 `"model"`，`properties` 包含 `"ref"` 且 `characters` 含 `minItems: 2, maxItems: 2`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/prompts.test.ts`
Expected: FAIL（缺少 `drawer.md` 等文件与字段）。

- [ ] **Step 3: Create `prompt/drawer.md`, `prompt/drawer-retry.md`, `prompt/drawer-tool.json` and wire into `src/prompt/index.ts`**

1. `prompt/drawer.md`：
   - 100% 专注本地 ComfyUI 全底模画图参数规划（无群聊人设噪声）；
   - 明确必须显式填 `model`（默认首选 `DeltaMix 3.8B V8`，除非用户点名其它底模或画风需求）；
   - 分族规则：
     - **Anima 族**：英文 Danbooru tag + 1–3 句简短英文自然语言混合写法；支持单人、单人快速、双人 RS（`characters` + `layout`/`framing`/`spacing`/`placement`）与双人快速（`fast: true`）；`oneObsessionAnima_v40` 不支持双人；
     - **Krea2 族（`Krea 2 Anime-tuned`）**：纯英文 Danbooru tag/短语（逗号分隔，支持 `-tag` 行内排除，禁自然语言长句），支持单人/快速/改图/高清，不支持双人与 `style`；
   - **`ref` 改图规则**：上层传入参考图时按改图处理（忽略 `ratio`）；仅当明确要求修改上一张图且历史提供了 `gen/...` 路径时才填该路径，禁止编造路径；
   - 角色/风格 LoRA 选型（含 `{{models}}`、`{{characters}}`、`{{styles}}` 静态目录）与增量精调规则。
2. `prompt/drawer-tool.json`：完整 13 参数 Schema（顶层含 `description` 与 `parameters`，`required: ["prompt", "model"]`，`model.enum` 覆盖全部 7 个底模）。
3. `prompt/drawer-retry.md`：含 `{{error}}` 占位符，明确「只能调用 `draw` 工具（无 `tags` 工具），角色/画风/底模 key 严格以系统提示目录为准」。
4. `src/prompt/index.ts`：`PromptSet`、`loadPrompts`、`auditPrompts` 登记三者。

- [ ] **Step 4: Run verification**

Run: `npm run prompts && node --test test/prompts.test.ts`
Expected: `npm run prompts` 列出上述 3 个新文件；新增断言全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add prompt/drawer.md prompt/drawer-retry.md prompt/drawer-tool.json src/prompt/index.ts test/prompts.test.ts
git commit -m "feat(prompt): 新增云端专职画图 Agent 提示词与全底模工具协议"
```

---

### Task 3: 实现云端专职画图规划器 `src/tools/draw/cloud-drawer.ts`

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/tools/draw/local-llm.ts`（给 `LocalDrawTurn` 加可选 `genRef?: string`，并导出 `assertPureEnglishTags` 供复用，不改 `/draw` 任何既有行为）
- Create: `src/tools/draw/cloud-drawer.ts`
- Test: `test/cloud-drawer.test.ts`

**Interfaces:**
- Consumes: `Models` (`streamSimple`/`getModel`), `PromptSet` (`drawer`, `drawerRetry`, `drawerToolSchema`, `messages`), `resolveDrawRequest`, `LocalDrawSessionStore`, `assertPureEnglishTags`, `DRAW_MODELS`, `getDrawBackend`, `listCharacters`
- Produces:
  - `export class CloudDrawerError extends Error { readonly code: "model_missing" | "invalid_args" | "upstream" | "aborted" }`
  - `export interface CloudDrawPlanResult { readonly args: DrawArgs; readonly resolved: ResolvedDrawRequest; readonly argsJson: string; readonly generation: number }`
  - `export function normalizeRefInput(raw: string | undefined): string | undefined`（trim、去首尾方括号）
  - `export async function planCloudDraw(input: { sessionKey: string; instruction: string; explicitRef?: string; reset?: boolean; models: Models; modelRef: { provider: string; modelId: string }; prompts: Pick<PromptSet, "drawer" | "drawerRetry" | "drawerToolSchema" | "messages">; drawBackend?: () => string; drawBackends?: ReadonlyMap<string, DrawBackend>; store: LocalDrawSessionStore; timeoutMs?: number; signal?: AbortSignal }): Promise<CloudDrawPlanResult>`

- [ ] **Step 1: Write the failing tests in `test/cloud-drawer.test.ts`**

覆盖所有核心路径与 Review Focus：
1. **标准 `toolCall` 路径**：`streamSimple` 返回 `{ stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "draw", arguments: { prompt: "...", model: "Krea 2 Anime-tuned" } }] }` → 通过 `resolveDrawRequest` 路由到 `krea2`；
2. **纯文本 JSON 容错（忽略 `thinking` 块）**：返回 `content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "```json\n{...}\n```" }]` → 正常提取；
3. **`pi-ai` `stopReason` 分支（Review Focus #1）**：
   - `stopReason: "error"` → 立即抛 `CloudDrawerError("upstream")` 且**不触发自纠**（只调 1 次）；
   - `stopReason: "aborted"` 或 `signal.aborted` → 立即抛 `CloudDrawerError("aborted")` 且**不触发自纠**；
   - `toolCall.argumentsError` 非空 → 视为非法走自纠；
4. **`ref` 归一化与白名单硬绑定（Review Focus #2）**：
   - `explicitRef: "[inbound/a.png]"` → 即使 `drawer` 漏传或篡改 `ref`，每次校验前均强覆写为 `"inbound/a.png"`；
   - 未传 `explicitRef` 且 `drawer` 编造 `"inbound/secret.png"` → 拒绝并触发自纠；
   - 未传 `explicitRef` 且 `drawer` 引用本会话历史 `turn.genRef`（`"gen/prev.png"`）→ 放行；
5. **自纠时保留原样 `AssistantMessage` + `toolResult(isError: true)`**：第 1 次 Krea2 传双人 `characters` → 追发自纠（验证第 2 次请求的 messages 包含上轮完整 `AssistantMessage` + `toolResult`）→ 第 2 次修正通过；两次仍非法抛 `CloudDrawerError("invalid_args")`；
6. **`reset: true` 不提前清 `store`（Review Focus #3）**：`reset: true` 时本次请求不带历史，但若规划失败，原 `store` 历史完好保留；
7. **未知顶层键清理 + 纯英文硬闸**：夹带中文 prompt 触发自纠；未知顶层键被剔除。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/cloud-drawer.test.ts`
Expected: FAIL（`src/tools/draw/cloud-drawer.ts` 不存在）。

- [ ] **Step 3: Update `src/tools/draw/local-llm.ts` and implement `src/tools/draw/cloud-drawer.ts`**

1. `src/tools/draw/local-llm.ts`：`LocalDrawTurn` 增加 `readonly genRef?: string;`；导出 `assertPureEnglishTags`。
2. `src/tools/draw/cloud-drawer.ts`：
   - 实现 `buildFullDrawCatalogVars()`（覆盖全部 `DRAW_MODELS`，标明每个底模的族、双人/快速/高清/画风/改图能力）+ `listCharacters()`；
   - 历史上下文以纯文本结构化块拼入当轮 `user` 消息（含 `timestamp: Date.now()`），不伪造 `AssistantMessage`；
   - 调用 `models.streamSimple(model, { systemPrompt, messages, tools: [drawTool] }, { signal: mergedSignal, reasoning: "low", maxTokens: 2048 }).result()`，合并 `AbortSignal.timeout(timeoutMs ?? 90_000)`；
   - 严格按 `stopReason` 分流 → 提取并剥离未知顶层键 → `ref` 归一化与白名单校验 → `assertPureEnglishTags` → `resolveDrawRequest(..., { animaOnly: false, allowRef: true })` → 失败最多自纠 1 次（带原样 `AssistantMessage` + `toolResult`）。

- [ ] **Step 4: Run verification**

Run: `node --test test/cloud-drawer.test.ts test/local-draw-llm.test.ts`
Expected: ALL PASS。

- [ ] **Step 5: Commit**

```bash
git add src/tools/draw/local-llm.ts src/tools/draw/cloud-drawer.ts test/cloud-drawer.test.ts
git commit -m "feat(draw): 实现基于云端模型的专职画图规划器"
```

---

### Task 4: 瘦身主模型 `draw` 工具面、同步 `tags/TOOL.md` 与全量测试迁移

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/tools/draw/schema.json`（收敛为 `instruction`、`ref?`、`reset?`）
- Modify: `src/tools/draw/TOOL.md`（精简为极简自然语言指南）
- Modify: `src/tools/draw/messages.json`（新增 `draw_instruction` 与 `draw_plan_failed`，确保所有 key 均被 `src/` 引用、零死文案）
- Modify: `src/tools/draw/tool.ts`（瘦身入口参数、接入 `planCloudDraw` + 独立 `LocalDrawSessionStore` + 规划期 `pending` 锁 + 单轮规划失败上限 2 次 + `reset` 成功后再清写 store）
- Modify: `src/tools/tags/TOOL.md`（移除教主模型传旧 `draw` 参数的说明，改为将查到的角色/画风/构图词写进 `draw` 的 `instruction`）
- Modify: `src/tools/types.ts`（新增可选测试注入钩子 `drawPlan`）
- Modify: `test/draw-models.test.ts:95-100`（将 `model.enum` 断言改指 `prompt/drawer-tool.json`）
- Modify: `test/draw-tool.test.ts`（适配新 3 参数接口 + 经 `drawPlan` 钩子保留原有 7 类能力预检/多族路由/promptProfile 覆盖 + 新增云端规划/增量上下文/规划失败上限/reset 竞态测试）

**Interfaces:**
- Consumes: `planCloudDraw`, `CloudDrawerError`, `normalizeRefInput`, `LocalDrawSessionStore`, `buildDrawGraph`, `runExclusive`, `execGraph`, `uploadRefImage`
- Produces:
  - 主模型 `draw` 工具参数：`{ instruction: string; ref?: string; reset?: boolean }`

- [ ] **Step 1: Update `test/draw-models.test.ts` and `test/draw-tool.test.ts` (and verify RED)**

1. `test/draw-models.test.ts`：把 `model.enum === DRAW_MODEL_KEYS` 断言改指向 `prompt/drawer-tool.json` 的 `parameters.properties.model.enum`；
2. `test/draw-tool.test.ts`：
   - 断言 `draw` manifest schema 仅含 `instruction`、`ref`、`reset`；
   - 原有 7 类能力预检、多族路由、promptProfile 透传等用例通过注入 `drawPlan` mock 完整保留；
   - 新增端到端测试：通过 `fauxProvider` + `drawerModel` 真实走通 `instruction` → `planCloudDraw` → ComfyUI 出图 + 落盘 `gen/` + 写入增量历史（含 `genRef`）；
   - 新增测试：规划失败不锁轮但单轮失败超 2 次被拒；规划失败不破坏 `reset: true` 的既有历史；`bypass` 不进入 `drawer` 规划输入。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/draw-tool.test.ts test/draw-models.test.ts`
Expected: FAIL（`schema.json` 与 `tool.ts` 还是旧 13 参数接口）。

- [ ] **Step 3: Slim down `src/tools/draw/*` and sync `src/tools/tags/TOOL.md`**

1. `src/tools/draw/schema.json`：仅保留 `instruction`（必填 string）、`ref`（可选 string）、`reset`（可选 boolean），`additionalProperties: false`。
2. `src/tools/draw/TOOL.md`：精简为面向主对话模型的极简指南（~20 行），说明只传清晰自然语言 `instruction`（保留群友点名的底模/比例/角色/画风/快速/高清/构图要求）、改图传 `ref`、画全新画面传 `reset: true`；出图后自动发群，不要重复调 `say_media`。
3. `src/tools/tags/TOOL.md`：更新与 `draw` 联动的说明，删掉传 `character=`/`style=`/`characters`+`layout` 给 `draw` 的旧指令，改为「将查到的角色名/画风名/动作要求写进 `draw` 的 `instruction`」。
4. `src/tools/draw/messages.json`：新增 `draw_instruction`、`draw_plan_failed`、`draw_plan_limit`，核查并确保所有 key 均在 `src/tools/draw/`（含 `prepare.ts`）中有字面量 `messages["..."]` 引用。
5. `src/tools/draw/tool.ts`：
   - 持有模块级独立 `const drawSessions = new LocalDrawSessionStore()`（按 `api.conversationId` 隔离）；
   - 入口校验：`drawEnabled()` → `instruction` 非空且 ≤2000（否则抛 `draw_instruction`）→ `comfyUrl` → `round` / `assertRoundAvailable()` → 单轮规划失败次数 < 2（否则抛 `draw_plan_limit`）；
   - 规划前即置 `pending = true`（`finally` 复位，防止同条消息并行重入）；
   - 调用 `deps.drawPlan`（测试注入）或 `planCloudDraw`（要求 `deps.models` 与 `deps.drawerModel` 齐全，缺失 fail closed 抛 `draw_plan_failed`）；规划失败递增本轮失败计数并抛固定 `draw_plan_failed`（不透上游原文、不置 `submitted`/`used`）；
   - 若 `resolved.mode === "ref"` 且存在 `plan.args.ref`，走 `prepareRef` 安全围栏；
   - 单飞锁内 `uploadRef` + `buildDrawGraph(resolved, { refInputName, bypass, pbypass })` + `onSubmitted` 二次复核 `drawEnabled()` + `onLongWork` + `onDrawStage` + `exec`；
   - 落盘 `gen/<file>.png` 后：若 `args.reset === true`，先 `drawSessions.reset(api.conversationId)` 再用新 `generation` `append`；否则用 `plan.generation` `append`（含 `genRef: \`gen/${file}\``）；最后走 `enqueueOutbound` 自动发图。

- [ ] **Step 4: Run full verification**

Run: `npm run prompts && npm test`
Expected: `npm run prompts` 0 报错；`npm test` 除 main 预存的 `draw_stage_*` 死文案外 100% PASS，无新引入死文案或回归。

- [ ] **Step 5: Commit**

```bash
git add src/tools/draw/ src/tools/tags/TOOL.md src/tools/types.ts test/draw-tool.test.ts test/draw-models.test.ts
git commit -m "feat(draw): 将 draw 工具瘦身为自然语言入口并接入云端 drawer 专职规划"
```
