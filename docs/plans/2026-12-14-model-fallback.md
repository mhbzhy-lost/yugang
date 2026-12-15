# Universal Model Fallback & Circuit Breaker Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为鱼缸全部 LLM 角色（`main` 含主对话/换页/记忆/梗百科、`vision`、`drawer`、`browser`）建立统一的多级模型兜底链、共享熔断冷却与自动探活回切机制，使任意本地或云端模型服务宕机/超时时无需人工介入即可平滑降级并在恢复后无缝回切。

**Architecture:** 在 `config/models.json` 中新增角色级有序兜底链 `models.fallbacks` 与 `models.byGroup[group].fallbacks`（兼容并整合既有 `vision_fallback`，允许 `null`/`[]` 按群显式禁用），由独立模块 `src/model/fallback.ts` 提供进程级共享熔断器（按 `provider/modelId` 维护 `closed`/`open`/`half_open`、硬不可用 1 次即熔断、瞬态错误连续 2 次熔断、默认 3 分钟冷却、到期单探针租约防并发雪崩、全开降级重探）与统一执行器 `runWithModelFallback`；所有直调 `streamSimple` 的子链路复用该执行器，主对话 `Conversation` 在 `src/app/rounds.ts` 经 `fish.setConversationModel` 协同熔断器与动态 `inlineVisionOn` 完成轮内/跨轮切换与恢复。

**Tech Stack:** TypeScript (ESM, Node.js `--experimental-strip-types` / `tsx`), `node:test` + `node:assert/strict`, `@earendil-works/pi-ai`, `@earendil-works/pi-durable`.

**Spec:** Inline Design Contract below (locked via user decisions A1–A4 on 2026-12-14).

## Design Contract (Spec)

1. **配置形态（A1）**：
   - 支持兜底的角色枚举固定为 `FALLBACK_ROLES = ["main", "vision", "drawer", "browser"]`（`embedding` / `wan_image` / `image` 不支持 `fallbacks`，写进来在 `loadFishModels` 阶段 fail-fast 拒启）。
   - 全局 `models.fallbacks?: Partial<Record<FallbackModelRole, RoleRef[]>>`；分群 `models.byGroup[group].fallbacks?: Partial<Record<FallbackModelRole, RoleRef[] | null>>`。
   - 语义：`byGroup` 中某角色省略则继承全局；写 `null` 或 `[]` 显式禁用该群该角色兜底（不回落全局）；写非空 `RoleRef[]` 覆盖该群该角色兜底链。全局 `fallbacks[role]: []` 视为显式空链。
   - 兼容 `vision_fallback`：存量 `models.vision_fallback` 与 `models.byGroup[g].vision_fallback` 全部保持有效。同一作用域内（同在全局 `models` 或同在同一个 `byGroup[g]`）同时写 `vision_fallback` 与 `fallbacks.vision` 直接拒启；跨作用域时，子作用域显式声明（含 `vision_fallback: null` 或 `fallbacks.vision: null/[]`）覆盖父作用域。`ResolvedGroupModels` 始终同时暴露 `fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]>`（已按顺序去重且剔除与当前主角色相同的项）与兼容字段 `visionFallback?: FishModelConfig`（等于 `fallbacks.vision[0]`）。
2. **熔断冷却与自动回切（A2）**：
   - 熔断键：`modelKey(ref) = "${ref.provider}/${ref.modelId}"`，进程内单实例共享于所有角色与会话（5090D 切 Windows 时，`main`/`vision`/`drawer`/`compact`/`memory`/`slang` 指向同一本地模型，一次硬失败即全链路共享熔断，避免每条链路各白等 25s）。
   - 错误分类 `classifyFallbackError(detail, status?)`：
     - 调用方主动取消（`signal?.aborted` 或 `aborted` 且非超时）→ `failover: false, tripWeight: "none"`。
     - 本地参数/Schema 校验失败（`CloudDrawerError("invalid_args")`、`BrowserSubagentError("invalid_schema")`）→ `failover: false, tripWeight: "none"`。
     - 硬不可用（`ECONNREFUSED` / `EHOSTUNREACH` / `ENETUNREACH` / `ENOTFOUND` / `ETIMEDOUT` / `ECONNRESET` / `fetch failed` / `socket hang up` / `SSE 首包无响应超时` / HTTP `502`/`503`/`504`/`520`–`524` / HTTP `401`/`402`/`403` / `insufficient_quota` / `insufficient balance` / `余额不足`）→ `failover: true, tripWeight: "immediate"`（1 次即打开熔断）。
     - 瞬态上游异常（HTTP `429`/`1302`/`500`/`501`/`505`、`overloaded`、`SSE 流中断/无响应超时`、一般 `model_error`）→ `failover: true, tripWeight: "normal"`（当轮切换兜底，连续失败达 `failureThreshold = 2` 打开熔断）。
     - 内容审核过滤（HTTP `400` 且匹配 `1301`/`content_filter`/`safety`/`敏感`）或能力不匹配（`takes no image input` / `image input not supported`）→ `failover: true, tripWeight: "none"`（当次走兜底，不熔断健康服务）。注：`src/media/describe.ts` 保留既有的看图裸 `400 → content_filtered` 归类以完全兼容存量 `test/look*.test.ts`，向熔断器记账时映射为 `tripWeight: "none"`。
     - 未匹配上述特征的普通 HTTP `400`（请求参数/格式错）→ `failover: false, tripWeight: "none"`（归类 `non_retryable`）。
     - 上下文超长（`context_length_exceeded` / `maximum context length` / `too many tokens`）→ `failover: false, tripWeight: "none"`（由既有的 `compact` 换页处理，不误熔断）。
   - 冷却与探活：默认 `cooldownMs = 180_000`（3 分钟），`failureThreshold = 2`。冷却期内跳过已熔断候选；到期进入 `half_open` 时通过单探针租约（`probing = true`）仅放行 1 个并发请求试探主模型，其余并发直接走下一个健康兜底；租约必须在 `finally` 释放（防止抛错或 abort 导致永久死锁）；探活成功调用 `recordSuccess` 立即恢复 `closed` 并打恢复日志，探活失败调用 `recordFailure` 重新进入冷却。
   - 全开降级：若候选链中所有模型都处于 `open`，按 `openUntil` 最早者优先尝试全链，永不出现「一个请求都不发直接全拒」。
3. **覆盖范围（A3）**：
   - 全部 4 个 LLM 角色及其子链路：`main`（主对话 `rounds.ts` + 换页摘要 `compact.ts` + 记忆抽取 `memory/extract.ts` + 记忆冲突裁判与自动公共脱敏 `fish/compactor.ts` + `/记忆 同意 公共` 脱敏 `memory/approval.ts` + 热梗百科同步 `slang/runtime.ts`）、`vision`（`media/describe.ts` / `look` / `video`）、`drawer`（`tools/draw/cloud-drawer.ts`）、`browser`（`browser/agent.ts`）。`embedding` 与 `wan_image` 保持现状。
4. **本地降级云端联动（A4）**：
   - **看图与思考档位跟随当轮实际生效模型**：新增 `modelSupportsImage(cfg)` 检查目标模型 `input` 是否含 `"image"` 且 `api` 在 `INLINE_IMAGE_APIS` 内；`inlineVisionOn(chatKey)` 结合当前活跃 `main` 候选判定——仅当配置态允许 inline **且**当前活跃模型支持图片时返回 `true`；若原配多模态主模型在轮内降级到纯文本兜底模型，先剥离 `submitContent` 与已落盘的 `placedImageEntries` 再切兜底重跑，同时 `look` 自动解锁；`thinkingLevel` 在切换 `Conversation` 模型时按目标模型的 `resolveThinking(thinking, targetCfg)` 重新解析。
   - **画图本地/云端管线锁在会话原配置**：`src/fish/tool-surface.ts` 的 `providerKindOf` 始终只读会话配置的主 `main` 模型（`options.modelForChat(chatKey)`），绝不因临时降级到云端 `fallback` 而切去 `anima3.8b-wan`。

## Global Constraints

- 严格遵守 `AGENTS.md`：
  - `src/index.ts` 只做注册（`test/index-registration.test.ts` 守卫）；`src/harness.ts` 只做装配（`test/harness-assembly.test.ts` 守卫，本次无需改 `src/harness.ts`）。
  - 禁止新增模型选择环境变量；配置唯一入口为 `config/models.json`（模板同步 `config/models.example.json`）。
  - API key 只驻留内存，绝不打印或写入日志/错误文案。
  - `say_*` 单轮一旦已开口（`totalSayCount > 0`），绝不重试或 failover 导致重复回复。
  - 改代码必跑 `npm test` 与 `npm run typecheck`；改 `TOOL.md` / `schema.json` / `messages.json` 必跑 `npm run prompts`。
- Git 提交遵循 `type(scope): 中文祈使句`（≤50 字，无结尾句号，无 AI 署名）。

## Review Focus

1. **本地群临时降级云端不偷切 `anima3.8b-wan`**：原配 `magnitude-local` 的会话降级到云端 `glm-5.4` 时，`providerKindOf(convId)` 仍返回 `"local"`，`draw` 保持 `anima3.8b`（Task 3 测试固定）。
2. **多模态主模型轮内降级到纯文本兜底**：带 `imageBlocks` 的入站轮在主模型 `ECONNREFUSED` 后切纯文本兜底，必须先剥离已落盘图片 entry 与 `submitContent` 图片块，且 `inlineVisionOn(chatKey)` 变为 `false` 解锁 `look`（Task 4 测试固定）。
3. **已开口轮（`sayCount > 0`）不触发 failover**：主模型已调 `say_words` 后尾流报 `model_error`，严禁切兜底重复回复（Task 4 测试固定）。
4. **半开并发单探针与租约防泄漏**：冷却到期时 2 个并发调用只放行 1 个试探主模型，另 1 个直接走兜底；若探针被 `AbortSignal` 中断或抛非预期异常，租约必须在 `finally` 释放（Task 2 测试固定）。
5. **全开降级与非熔断错误语义**：全链 `open` 时按最早到期顺序仍发请求自愈；内容审核（`400/1301`）走当次兜底但不熔断健康服务；硬不可用错误（`ECONNREFUSED` / `SSE 首包无响应超时`）在 `rounds.ts` 切兜底前不触发破坏性强制换页（Task 2 & Task 4 测试固定）。

---

### Task 1: 配置 Schema、加载校验与 `config` 工具只读展示

**Depends on:** `none`

**Files:**
- Modify: `src/model/config.ts:55-249,279-382,427-546`
- Modify: `config/models.example.json:1-30`
- Modify: `src/tools/config/tool.ts:92-140,258-295,355-430`
- Modify: `src/tools/config/TOOL.md:16-22`
- Create: `test/model-fallback-config.test.ts`

**Interfaces:**
- Consumes: `src/model/config.ts` existing `RoleRef`, `FishModelConfig`, `FishModelsSelection`, `GroupModelsOverride`, `ResolvedGroupModels`, `loadFishModels`, `resolveGroupModels`
- Produces:
  - `export type FallbackModelRole = "main" | "vision" | "drawer" | "browser";`
  - `export const FALLBACK_ROLES: readonly FallbackModelRole[] = ["main", "vision", "drawer", "browser"];`
  - `export type FallbacksFile = Partial<Record<FallbackModelRole, RoleRef[]>>;`
  - `export type GroupFallbacksOverrideFile = Partial<Record<FallbackModelRole, RoleRef[] | null>>;`
  - `FishModelsSelection.fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]>`
  - `GroupModelsOverride.fallbacks?: Partial<Record<FallbackModelRole, readonly FishModelConfig[] | null>>`
  - `ResolvedGroupModels.fallbacks: Record<FallbackModelRole, readonly FishModelConfig[]>`（`visionFallback` 保持等于 `fallbacks.vision[0]`）
  - `export function modelSupportsImage(config: FishModelConfig): boolean`

- [ ] **Step 1: Write the failing tests in `test/model-fallback-config.test.ts`**

Cover:
1. 全局 `models.fallbacks` 解析多级有序链（`main` / `vision` / `drawer` / `browser`），同 `{provider, model}` 复用同一 `FishModelConfig`，并与主模型及链内重复项去重。
2. `models.vision_fallback` 存量配置自动归一到 `fallbacks.vision = [visionFallback]` 且 `visionFallback` 字段保持兼容；同作用域（同在全局或同在某 `byGroup[g]`）同时写 `vision_fallback` 与 `fallbacks.vision` 直接抛错拒启。
3. `models.byGroup[g].fallbacks`：省略角色继承全局；写 `null` 或 `[]` 显式禁用（不被全局顶回）；`byGroup[g].vision_fallback: null` 同样覆盖全局 `models.fallbacks.vision`。
4. 非法输入 fail-fast：未知角色（如 `embedding`、`wan_image`、`typo`）、非数组值、缺 `provider`/`model`、不存在的 provider、空 `byGroup[g].fallbacks: {}` 全部抛错。
5. `modelSupportsImage(cfg)`：按 `cfg.models.find(m => m.id === cfg.modelId)?.input?.includes("image")` 且支持四大标准协议返回布尔值。
6. `config` 工具的 `models_list` / `read` 正确渲染全局与 `byGroup` 的 `fallbacks`（含 `off`），不输出 `(非法)`；`models_switch` 切换 `vision_fallback` 时若同作用域已有 `fallbacks.vision` 给出明确错误不写坏配置。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-fallback-config.test.ts`
Expected: FAIL (`FALLBACK_ROLES` / `modelSupportsImage` not exported or `models 里不认识的角色：fallbacks`)

- [ ] **Step 3: Implement `fallbacks` schema/validation/resolution in `src/model/config.ts`, update `config/models.example.json`, and update `src/tools/config/{tool.ts,TOOL.md}`**

- In `src/model/config.ts`:
  - Export `FallbackModelRole`, `FALLBACK_ROLES`, `FallbacksFile`, `GroupFallbacksOverrideFile`, `modelSupportsImage(config)`.
  - Allow `"fallbacks"` key in `models` and `models.byGroup[g]`.
  - Parse & validate global `fallbacks` and `byGroup[g].fallbacks` via shared `parseFallbacksBlock(...)` using `shared(where, ref)`.
  - Enforce same-scope conflict check between `vision_fallback` and `fallbacks.vision`.
  - In `resolveGroupModels`, merge `byGroup[g].fallbacks` (plus legacy `visionFallback` override) over global `fallbacks`, deduplicate against resolved primary & duplicates, and set `visionFallback: merged.vision[0]`.
- In `config/models.example.json`: add concise `fallbacks` example (keeping backward-compatible layout, no conflict with `vision_fallback`).
- In `src/tools/config/tool.ts`: render global `models.fallbacks` cleanly in `modelsText()` AND per-group `byGroup[g].fallbacks` cleanly in `byGroupLines()` (showing `off` for `null`/`[]`, never `(非法)`), and guard `writeModelRole` / `models_disable` when writing `vision_fallback` if same-scope `fallbacks.vision` already exists. Update `src/tools/config/TOOL.md` to mention `fallbacks` in `models_list` description.

- [ ] **Step 4: Run tests and prompt checks**

Run: `node --test test/model-fallback-config.test.ts test/config-models.test.ts test/group-model-routing.test.ts test/models.test.ts && npm run prompts`
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/model/config.ts config/models.example.json src/tools/config/tool.ts src/tools/config/TOOL.md test/model-fallback-config.test.ts
git1 commit -m "feat(model): 增加角色级兜底链配置解析与校验"
```

---

### Task 2: 通用熔断器、错误分类与 `runWithModelFallback` 核心模块

**Depends on:** `Task 1`

**Files:**
- Create: `src/model/fallback.ts`
- Create: `test/model-fallback-circuit.test.ts`

**Interfaces:**
- Consumes: `FallbackModelRole` from `src/model/config.ts`, `ModelRef` from `src/fish/types.ts`
- Produces (all exported from `src/model/fallback.ts`):
  - `export const DEFAULT_FALLBACK_COOLDOWN_MS = 180_000;`
  - `export const DEFAULT_FALLBACK_FAILURE_THRESHOLD = 2;`
  - `export type FallbackTripWeight = "immediate" | "normal" | "none";`
  - `export interface FallbackErrorClassification { readonly failover: boolean; readonly tripWeight: FallbackTripWeight; readonly kind: "aborted" | "unavailable" | "rate_limited" | "content_filtered" | "capability_mismatch" | "context_overflow" | "upstream" | "non_retryable"; }`
  - `export function classifyFallbackError(detail: string, status?: number, opts?: { aborted?: boolean }): FallbackErrorClassification`
  - `export function modelKey(ref: { provider: string; modelId: string }): string`
  - `export function buildCandidateChain<T extends { provider: string; modelId: string }>(primary: T, fallbacks?: readonly T[]): T[]`
  - `export interface SelectedCandidate<T> { readonly candidate: T; readonly isFallback: boolean; readonly isHalfOpenProbe: boolean; readonly releaseProbe: () => void; }`
  - `export interface ModelCircuitBreaker { selectCandidates<T extends { provider: string; modelId: string }>(chain: readonly T[]): SelectedCandidate<T>[]; peekActive<T extends { provider: string; modelId: string }>(chain: readonly T[]): T | undefined; recordSuccess(ref: { provider: string; modelId: string }): void; recordFailure(ref: { provider: string; modelId: string }, classification: FallbackErrorClassification, detail?: string): void; snapshot(ref: { provider: string; modelId: string }): { state: "closed" | "open" | "half_open"; failures: number; openUntil?: number; probing: boolean }; reset(): void; }`
  - `export function createModelCircuitBreaker(opts?: { cooldownMs?: number; failureThreshold?: number; now?: () => number; log?: (msg: string) => void }): ModelCircuitBreaker`
  - `export interface RunWithModelFallbackOptions<TRef extends { provider: string; modelId: string }> { role: FallbackModelRole; candidates: readonly TRef[]; circuit?: ModelCircuitBreaker; signal?: AbortSignal; label?: string; classifyError?: (err: unknown) => FallbackErrorClassification; onFallback?: (info: { from: TRef; to: TRef; reason: string; kind: FallbackErrorClassification["kind"] }) => void; }`
  - `export function runWithModelFallback<T, TRef extends { provider: string; modelId: string }>(options: RunWithModelFallbackOptions<TRef>, attempt: (ref: TRef, meta: { index: number; isFallback: boolean; isHalfOpenProbe: boolean }) => Promise<T>): Promise<{ value: T; model: TRef; usedFallback: boolean }>`

- [ ] **Step 1: Write the failing tests in `test/model-fallback-circuit.test.ts`**

Cover:
1. `classifyFallbackError` 全部分支：`ECONNREFUSED` / `SSE 首包无响应超时` / `503` / `401` / `余额不足` → `immediate`；`429` / `1302` / `500` / `SSE 流中断` → `normal`；`400` + `1301` / `content_filter` / `takes no image input` → `failover: true, tripWeight: "none"`；`context_length_exceeded` → `failover: false, tripWeight: "none"`；`aborted: true` → `failover: false, tripWeight: "none"`。
2. 熔断打开与冷却跳过：硬不可用 1 次即 `open`；瞬态 `normal` 第 1 次保持 `closed`、第 2 次打开 `open`；冷却期内 `selectCandidates` 自动跳过主模型、`peekActive` 返回首个健康兜底。
3. **Review Focus #4（半开单探针与防泄漏）**：冷却到期后同时调两次 `selectCandidates`，第 1 次含 `primary (isHalfOpenProbe: true)`，第 2 次跳过 `primary` 直返 `[fb1]`；验证 `runWithModelFallback` 在探针抛异常或被 `AbortSignal` 取消时必释放租约，后续请求仍可重新获取探针；探针成功后切回 `closed` 并清零失败计数。
4. **Review Focus #5（全开降级 + 内容过滤不熔断）**：全链 `open` 时按 `openUntil` 最早者优先尝试全链（不直接报错）；内容审核 `400/1301` 触发本次切换兜底，但 `snapshot(primary).state` 保持 `closed`。
5. `buildCandidateChain` 去重保序，且 `runWithModelFallback` 遇到 `failover: false`（如本地参数错、已 abort）立即重抛不切兜底。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-fallback-circuit.test.ts`
Expected: FAIL (`Cannot find module '../src/model/fallback.ts'`)

- [ ] **Step 3: Implement `src/model/fallback.ts`**

Implement `classifyFallbackError`, `modelKey`, `buildCandidateChain`, `createModelCircuitBreaker`, and `runWithModelFallback`. Keep all log lines free of secrets/payloads (only `provider/modelId`, error `kind`, and short sanitized status).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/model-fallback-circuit.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/model/fallback.ts test/model-fallback-circuit.test.ts
git1 commit -m "feat(model): 实现通用模型熔断器与多级兜底执行器"
```

---

### Task 3: 全直调角色接线（`vision` / `drawer` / `browser` / `compact` / `memory` / `slang`）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/media/describe.ts:22-178`
- Modify: `src/tools/look/tool.ts` (pass `visionFallbacksOf` + `modelCircuit` to `describeImage`)
- Modify: `src/tools/video/tool.ts` (pass `visionFallbacksOf` + `modelCircuit` to `describeImage`)
- Modify: `src/tools/draw/cloud-drawer.ts:47-234`
- Modify: `src/tools/draw/tool.ts` (pass `drawerFallbacksOf` + `modelCircuit`, verify `providerKindOf` stays on configured primary)
- Modify: `src/browser/agent.ts:55-260`
- Modify: `src/tools/browser/tool.ts` (pass `browserFallbacksOf` + `modelCircuit`)
- Modify: `src/compact.ts:58-98,160-240`
- Modify: `src/memory/extract.ts:40-100`
- Modify: `src/memory/approval.ts:16-66`
- Modify: `src/slang/runtime.ts:54-175`
- Modify: `src/fish/compactor.ts:132-255`
- Modify: `src/fish/tool-surface.ts:30-105`
- Modify: `src/fish/types.ts` (extend `FishOptions` with optional `modelCircuit`, `visionFallbacksOf`, `drawerFallbacksOf`, `browserFallbacksOf`, `compact.fallbacksOf`, `compact.publicizeFallbacks`)
- Modify: `src/tools/types.ts` (extend `ToolPackageDeps` with matching optional fallback callbacks + `modelCircuit`)
- Create: `test/model-fallback-consumers.test.ts`

**Interfaces:**
- Consumes: `ModelCircuitBreaker`, `buildCandidateChain`, `classifyFallbackError`, `runWithModelFallback` from `src/model/fallback.ts`
- Produces:
  - `DescribeDeps` adds optional `visionFallbacks?: readonly ModelRef[]` and `circuit?: ModelCircuitBreaker` (when `visionFallbacks` omitted, falls back to `visionFallbackModel ? [visionFallbackModel] : []`).
  - `PlanCloudDrawInput` adds optional `fallbackModelRefs?: readonly ModelRef[]` and `circuit?: ModelCircuitBreaker`.
  - `BrowserSubagentOptions` adds optional `fallbackModelRefs?: readonly ModelRef[]` and `circuit?: ModelCircuitBreaker`.
  - `CompactorOptions` adds optional `fallbacksOf?: (conversationId: ConversationId) => readonly ModelRef[]`, `circuit?: ModelCircuitBreaker`, and `extract.fallbacksOf` / `extract.circuit`.
  - `ExtractOptions` adds optional `fallbacks?: readonly ModelRef[]` and `circuit?: ModelCircuitBreaker`.
  - `MemoryPublicizerDeps` & `SlangModuleDeps` add optional `mainFallbacks?: readonly ModelRef[]` and `circuit?: ModelCircuitBreaker`.

- [ ] **Step 1: Write the failing tests in `test/model-fallback-consumers.test.ts`**

Cover:
1. **`vision` (`describeImage`)**：支持 3 级链 `[primary, fb1, fb2]`；主模型 `ECONNREFUSED` 熔断后第 2 次直接跳过主模型走 `fb1`；主模型 `400/1301` 内容过滤走 `fb1` 但主模型熔断器保持 `closed`；全链失败返回 `fallback_failed` / `fallback_filtered` 兼容旧语义。
2. **`drawer` (`planCloudDraw`) & Review Focus #1**：主 `drawer` 报 `ECONNREFUSED`（`upstream`）自动切到云端 `fallbackModelRefs[0]` 并成功产出规划，同时 `providerKind: "local"` 仍严格路由至 `anima3.8b`（绝不切 `anima3.8b-wan`）；而 `invalid_args` 只走同模型自纠不触发切模型/熔断。
3. **`browser` (`runBrowserSubagent`)**：主 `browser` 模型在某步 `streamSimple` 报 `503`/`ECONNREFUSED` 时自动切到 `fallbackModelRefs[0]` 继续完成任务，且同共享 `circuit` 记录熔断；`invalid_schema` 或 `signal.aborted` 不切兜底。
4. **`compact` + `memory/extract` + `fish/compactor`（冲突裁判）+ `memory/approval` + `slang`**：
   - `compact` 剖面生成主模型报 `ECONNREFUSED` 立即切兜底完成换页（不退化为机械降级、不重试死模型 3 次）；
   - `extractMemories` 主模型断流/报 `ECONNREFUSED`（携带 `message.errorMessage`）触发硬不可用即刻熔断并自动切兜底返回 `ok`；
   - `fish/compactor.ts` 的 `completeWith`（记忆冲突裁判与公共脱敏）主模型返回 `stopReason: "error"` 携带 `errorMessage` 时触发熔断并切兜底完成裁判；
   - `publicizePendingForApproval` 主模型返回 `stopReason: "error"` 时检查 `stopReason` 并抛含 `errorMessage` 错误，自动切 `mainFallbacks[0]` 完成脱敏；
   - `slang` ETL 完成调用主模型不可用时切 `mainFallbacks[0]`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-fallback-consumers.test.ts`
Expected: FAIL (fallback options ignored / primary failure throws instead of falling back)

- [ ] **Step 3: Wire `runWithModelFallback` and shared `circuit` into all direct consumers**

- `src/media/describe.ts`: generalize `describeImage` to iterate `circuit.selectCandidates(buildCandidateChain(visionModel, fallbacks))`, preserving exact `DescribeResult` reasons (`filtered`/`failed`/`fallback_filtered`/`fallback_failed`) and `content_filtered` non-tripping semantics.
- `src/tools/draw/cloud-drawer.ts`: run `planCloudDraw` via `runWithModelFallback`, classifying `CloudDrawerError("upstream" | "model_missing")` as failover-worthy and `"invalid_args" | "aborted"` as `failover: false`; do NOT change `providerKind`.
- `src/browser/agent.ts`: use `circuit.selectCandidates(chain)` for model selection and failover on upstream `streamSimple` errors during steps; `invalid_schema` and `aborted` do not failover.
- `src/compact.ts`, `src/memory/extract.ts`, `src/fish/compactor.ts`, `src/memory/approval.ts`, `src/slang/runtime.ts`: wrap their `streamSimple` calls with `runWithModelFallback` (in `compact.ts`, always resolve primary as `options.modelOf?.(conversation.id) ?? options.model` and failover immediately on upstream error without wasting verbatim-verification retries on a dead primary; verbatim-quote verification retries stay on the active healthy model). **Critical fix from Plan Review #1**：`src/memory/extract.ts:93-95`、`src/fish/compactor.ts:149-151` 与 `src/memory/approval.ts:41-49` 均必须检查 `message.stopReason === "error" || message.stopReason === "aborted"` 并抛出携带 `message.errorMessage` 的错误（对齐 `src/compact.ts`），确保 `classifyFallbackError` 能识别硬不可用错误并触发 1 次熔断与兜底。
- `src/media/describe.ts`: 保留既有看图裸 `400 → content_filtered` 归类以兼容存量 `test/look*.test.ts`，同时向 `circuit` 记账时将 `content_filtered` 映射为 `{ failover: true, tripWeight: "none" }`。
- `src/fish/types.ts`, `src/tools/types.ts`, `src/fish/tool-surface.ts`, `src/tools/{look,video,draw,browser}/tool.ts`: thread optional fallback getters and `modelCircuit` cleanly; keep `providerKindOf` in `src/fish/tool-surface.ts:54-58` locked to `options.modelForChat(chatKey)` (configured primary).

- [ ] **Step 4: Run targeted & existing consumer tests**

Run: `node --test test/model-fallback-consumers.test.ts test/look*.test.ts test/draw-cloud-drawer.test.ts test/browser-*.test.ts test/compact*.test.ts test/memory-*.test.ts test/slang-*.test.ts`
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/media/describe.ts src/tools/ src/browser/agent.ts src/compact.ts src/memory/ src/slang/runtime.ts src/fish/ test/model-fallback-consumers.test.ts
git1 commit -m "feat(model): 为视觉画图浏览器与后台链路接入通用兜底"
```

---

### Task 4: 主对话（`Conversation`）熔断切模、动态 `inlineVisionOn` 与运行时总装配

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/fish/group.ts:19-136`
- Modify: `src/fish/build.ts:26-46`
- Modify: `src/fish/types.ts` (add `setConversationModel` to `Fish`)
- Modify: `src/fish/startup.ts:40-66`
- Modify: `src/app/state.ts:255-355`
- Modify: `src/app/boot.ts:150-260`
- Modify: `src/app/runtime.ts:67-115`
- Modify: `src/app/rounds.ts:193-393`
- Create: `test/model-fallback-rounds.test.ts`

**Interfaces:**
- Consumes: `modelCircuit` & `effectiveMainForChat(chatKey)` from `src/app/state.ts`; `modelSupportsImage` from `src/model/config.ts`; `createModelCircuitBreaker`, `classifyFallbackError`, `buildCandidateChain` from `src/model/fallback.ts`
- Produces:
  - `Fish.setConversationModel(conversationId: ConversationId, change: { model: ModelRef; thinkingLevel?: ResolvedThinking | null }): Promise<void>`（带进程内幂等缓存，同目标跳过无谓 SQLite commit）
  - `state.ts`: `export const modelCircuit: ModelCircuitBreaker`, `export function effectiveMainForChat(chatKey?: string): FishModelConfig`, `export function mainChainForChat(chatKey?: string): readonly FishModelConfig[]`
  - Updated `inlineVisionOn(chatKey?: string): boolean`（尊重当前活跃主模型或轮内已切换模型的图片能力）

- [ ] **Step 1: Write the failing tests in `test/model-fallback-rounds.test.ts`**

Cover:
1. **主对话硬不可用自动切兜底 + 熔断跳过**：主模型第 1 轮报 `ECONNREFUSED` / `SSE 首包无响应超时` → 本轮不跑强制换页，立即通过 `setConversationModel` 切到 `fallback1`（同步更新 `thinkingLevel`）并完成回复；第 2 轮在冷却期内直接用 `fallback1`（0 次打向死掉的主模型）。
2. **冷却到期自动探活回切**：推进时钟超过 `cooldownMs` 后下一轮自动把 `conv` 切回主模型试探；若主模型已恢复则 `recordSuccess` 并恢复主用；若仍失败则重新进入冷却并无缝切回 `fallback1` 完成该轮。
3. **Review Focus #2（多模态主模型 → 纯文本兜底）**：入站带 `imageBlocks`；主模型（`input: ["text", "image"]`）失败后轮内切到纯文本兜底（`input: ["text"]`），验证：已落盘带图 entry 被 `stripRoundImages` 剥离、兜底提交的 `submitContent` 不含 `image` block、且期间 `inlineVisionOn(chatKey)` 返回 `false` 使 `look` 工具解锁。
4. **Review Focus #3（已开口轮不 failover）**：主模型已调 `say_words`（`sayCount > 0`）后尾流报 `model_error`，严禁切换兜底重投（防止双发）。
5. **Review Focus #5（硬不可用不误触发强制换页；无兜底配置保持原 3 次重试）**：配置无兜底的群遇到 `model_error` 仍按原 `MAX_MODEL_ATTEMPTS = 3` + 末次强制换页运行（零回归）；配置有兜底且遇 `ECONNREFUSED` 时不触发破坏性 `compactWithGuard(conv, true)`；并发 `@` 轮在 `conv` 忙态不互相覆盖 `AgentState.model`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-fallback-rounds.test.ts`
Expected: FAIL (`setConversationModel` / `modelCircuit` / `effectiveMainForChat` not implemented)

- [ ] **Step 3: Implement `setConversationModel`, `state.ts` circuit & provider registration, `boot.ts`/`runtime.ts` wiring, and `rounds.ts` failover loop**

- `src/fish/group.ts` / `src/fish/build.ts` / `src/fish/types.ts`: add `setConversationModel(conversationId, change)` using `harness.commit(tx => configure(tx, conversationId, { model, thinkingLevel: change.thinkingLevel ?? null }))` with an in-memory idempotency cache keyed by `${change.model.provider}\0${change.model.modelId}\0${change.thinkingLevel ?? ""}` (Plan Review #4: includes `thinkingLevel`; invalidated on error; seeded on `group()` create/reuse and `startup.ts`).
- `src/app/state.ts`:
  - Register ALL providers/models from global `modelSelection.fallbacks` AND every `byGroup[g].fallbacks` in `registeredProviders` + `assertModelExists`.
  - Instantiate shared `export const modelCircuit = createModelCircuitBreaker()` and per-chat active-round stack `activeModelByChat: Map<string, Array<{ token: symbol; config: FishModelConfig }>>` (Plan Review #2: keyed by `baseChatKey(chatKey)` with per-round `symbol` token so concurrent `@` rounds only pop their own token in `finally` and never wipe another in-flight round's active model).
  - Export `mainChainForChat(chatKey)` (returning `readonly FishModelConfig[]`) and `effectiveMainForChat(chatKey)` (reading top of `activeModelByChat` stack first, otherwise wrapping `FishModelConfig` as `{ provider: cfg.providerId, modelId: cfg.modelId, config: cfg }` before calling `modelCircuit.peekActive`, returning `FishModelConfig`).
  - Update `inlineVisionOn(chatKey)`: return `false` if `isLookDisabled()`; otherwise check that configured primary had inline enabled (`resolved.vision === resolved.main && modelSupportsImage(resolved.main)`) **and** the currently active main model `effectiveMainForChat(chatKey)` satisfies `modelSupportsImage(active)`.
  - Log configured fallback chains at startup (no keys).
- `src/app/boot.ts` & `src/app/runtime.ts`: pass `modelCircuit` and `visionFallbacksOf` / `drawerFallbacksOf` / `browserFallbacksOf` / `compact.fallbacksOf`（未覆盖群由 `modelsForChat(chatKeyFor(conversationId)).fallbacks.main` 自动回落全局，Plan Review #6） / `compact.publicizeFallbacks` / `slang` `mainFallbacks` / `memoryPublicizer` `mainFallbacks`; in `boot.ts` `compact.limits`, resolve threshold against `effectiveMainForChat(chatKey)` so falling back to a smaller-window model respects its compact limit.
- `src/app/rounds.ts`:
  - In `submitRound`: record `wasBusyOnEntry = conversationBusy(conv.id)` BEFORE `inFlight.register(conv.id, roundKind)` (Plan Review #2). When `wasBusyOnEntry` is `true`, do NOT acquire a half-open probe and do NOT call `fish.setConversationModel` on attempt 1 (avoids clobbering the in-flight round's `AgentDoc.model`); only call `setConversationModel` when `!wasBusyOnEntry` (or on subsequent failover attempts once `!conversationBusy(conv.id)` excluding self).
  - Wrap `mainChainForChat(chatKey)` as `{ provider: cfg.providerId, modelId: cfg.modelId, config: cfg }` and build ordered execution candidates via `modelCircuit.selectCandidates(...)`.
  - Step through candidates: apply `fish.setConversationModel(conv.id, { model: modelRefOf(cfg), thinkingLevel: resolveThinking(fishConfig().config.thinking, cfg) })` when allowed, and push/remove this round's `symbol` token in `activeModelByChat` inside `try/finally`.
  - **Critical fix from Plan Review #3**：If failing over to a candidate where `!modelSupportsImage(cfg)` and `imageBlocks.length > 0`:
    1. If `placedImageEntries.length > 0`, `await stripRoundImages(conv, placedImageEntries, ctx)`; if `stripRoundImages` throws, log warning and abort failover to that text-only candidate (never feed an unstripped image entry via `continue` to a text-only model); on success immediately clear `placedImageEntries.length = 0`.
    2. Replace `activeSubmitContent` with `submitContentOf(content, [])` (pure text, no image blocks).
  - On settled result:
    - If `settled.status === "done"` → `modelCircuit.recordSuccess(modelRefOf(cfg))` and break.
    - If `totalSayCount > 0` → do NOT retry or failover; still record failure if `model_error` and break.
    - If `reason === "model_error"` → classify `(settled as { detail?: string }).detail` via `classifyFallbackError`:
      - If `classification.kind === "context_overflow"` and `roundKind !== "news"` and forced compaction not yet run → run `compactWithGuard(conv, true, chatKey)` and retry same candidate once (do NOT trip circuit).
      - Record failure in `modelCircuit`.
      - If `candidates.length > 1` and `classification.failover` and `hasNextCandidate` → log `[鱼缸] ${chatKey} 模型降级 ${from} -> ${to}（${classification.kind}）`, advance immediately to next candidate (no forced compaction).
      - Else if `candidates.length > 1` on the LAST candidate with `classification.tripWeight === "normal"` and `roundKind !== "news"` → allow 1 final retry on that candidate before giving up.
      - Else if `candidates.length === 1` (no fallbacks configured) → preserve exact existing `MAX_MODEL_ATTEMPTS` retry + forced compaction (skip forced compaction when `classification.tripWeight === "immediate"` to avoid nuking healthy pages on network outages).
      - Always release every half-open probe lease in `finally`.

- [ ] **Step 4: Run tests**

Run: `node --test test/model-fallback-rounds.test.ts test/round-guard.test.ts test/group-model-routing.test.ts test/index-registration.test.ts test/harness-assembly.test.ts`
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/fish/ src/app/ test/model-fallback-rounds.test.ts
git1 commit -m "feat(runtime): 接入主对话熔断降级与自动探活回切"
```

---

### Task 5: 文档同步与全量回归验证

**Depends on:** `Task 4`

**Files:**
- Modify: `AGENTS.md` (§4 模型选择唯一入口补充 `models.fallbacks` 与 `byGroup.fallbacks` 契约说明)

**Interfaces:**
- Consumes: Tasks 1–4 deliverables
- Produces: Synced contract docs + verified full test/typecheck/prompts suite

- [ ] **Step 1: Update `AGENTS.md` §4**

Document `models.fallbacks` / `models.byGroup[g].fallbacks`（支持 `main`/`vision`/`drawer`/`browser` 有序兜底链，兼容 `vision_fallback`，`null`/`[]` 按群禁用；共享熔断冷却 + 到期自动探活回切；`providerKind` 仍锁定原配置主模型）。

- [ ] **Step 2: Run full verification suite**

Run: `npm run typecheck && npm run prompts && npm test`
Expected: 0 type errors, `prompts` clean, 100% unit tests PASS.

- [ ] **Step 3: Commit**

```bash
git1 add AGENTS.md
git1 commit -m "docs(model): 补充通用模型兜底链与熔断机制说明"
```

---

## Plan Review Record (Stage ①)

- **Reviewer:** `pi-worker heavy` (`zai-coding-cn/glm-5.4`, read-only, task `b78b559a-fb69-43a8-aa56-4c01876f1648`)
- **Findings converged (3 Critical + 3 Suggestion + 2 Minor — 0 deferred):**
  1. *(Critical)* `src/memory/extract.ts:93-95`, `src/fish/compactor.ts:149-151`, `src/memory/approval.ts:41-49` must inspect `message.stopReason` and throw with `message.errorMessage` so `classifyFallbackError` and `runWithModelFallback` trigger properly — converged into Task 3.
  2. *(Critical)* Concurrent `@` rounds must skip `setConversationModel` when `wasBusyOnEntry` is true and manage `activeModelByChat` with per-round `symbol` tokens — converged into Task 4.
  3. *(Critical)* Mid-round multimodal→text-only failover must `await stripRoundImages`, clear `placedImageEntries`, strip `activeSubmitContent`, and abort text-only fallback if stripping throws — converged into Task 4.
  4. *(Suggestion)* `setConversationModel` idempotency cache key includes `thinkingLevel` — converged into Task 4.
  5. *(Suggestion)* General bare HTTP `400` maps to `non_retryable`; `src/media/describe.ts` preserves legacy bare-`400 → content_filtered` (`tripWeight: "none"`) for `test/look*.test.ts` compat — converged into Design Contract §2 & Task 3.
  6. *(Suggestion)* `compact.ts` primary fallback + `boot.ts` `compact.fallbacksOf` global inheritance pinned explicitly — converged into Task 3 & Task 4.
  7. *(Minor)* Added `fish/compactor.ts` memory reconcile (`completeWith`) fallback test to Task 3 Step 1.
  8. *(Minor)* Ensured global `models.fallbacks` rendering in `modelsText()` alongside `byGroupLines()` in Task 1.
