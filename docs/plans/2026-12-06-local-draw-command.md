# 机械命令 `/draw`（本地轻量 LLM → Anima ComfyUI）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 新增仅主人可用的闸前机械命令 `/draw <自然语言>`，将文本透传给本地无审查轻量 OpenAI 兼容 LLM（`llama-server`），按会话维护纯净的增量画图上下文，复用现有 Anima 画图管线出图并经 outbox 直接发图（且不泄露给云端主模型）。

**Architecture:** 复用 `src/app/runtime.ts` 的 `handleCommand` 闸前拦截链路（并在命中 `/draw` 后立即从 `recent`/`recentBySender` 剔除原文，杜绝泄入云端上下文）；将模型可见的 System Prompt、Tool Schema 与纠错模板统一收口在 `prompt/` 并纳入 `auditPrompts`；从 `src/tools/draw/tool.ts` 抽离两阶段纯函数 `resolveDrawRequest` + `buildDrawGraph`；在 `src/tools/draw/local-llm.ts` 实现 loopback URL 校验、带 `generation` 防竞态与字符预算的 `LocalDrawSessionStore` 及 OpenAI Tool Calling 客户端；最后通过 `src/app/local-draw-command.ts` 接线至 `runtime.ts`、`docker/entrypoint.sh` 与 `scripts/doctor.ts`。

**Tech Stack:** TypeScript (Node.js native strip-types), `node:test`, OpenAI-compatible `/v1/chat/completions` (`llama-server` with `--jinja`), ComfyUI Anima backends, `fish.outbox`, Docker `socat` loopback forwarding.

**Spec:** 本会话用户需求与确认偏好：
1. 新增机械命令 `/draw`，其后全部文字透传给本地轻量 LLM，**不经过在线主模型**（含不残留在云端背景上下文 `recent` 中）。
2. 仅服务 **Anima 族**底模（不含 Krea2 与 `qwen_draw`，且禁止 `ref`），小模型 System Prompt 100% 服务画图。
3. 小模型需带**多轮增量上下文**（按 `chatKey` 隔离，支持连续精调细节，支持 `/draw reset` / `/draw 重置` / `/draw 新图` / `/draw 清空` 手动清空，空闲 30 分钟自动过期；进程重启后历史清空属预期内存语义）。
4. **权限**：仅主人（`MASTER_QQ`）可用，私聊与群聊一致；非主人发 `/draw` 返回 `null` 忽略。
5. **反馈**：成功出图时直接发图（不发多余文字），仅在空参、reset 或报错时发固定分类文字回执。
6. **硬件实测前提**：已在 5090 D（31.8 GiB）实测 `Qwen3.8-9B-Distill-uncensored-heretic Q6_K`（`-c 8192`，占 7.17 GiB）与 ComfyUI Anima（`hd: true` 峰值 14.1 GiB）同卡常驻最高仅 21.6–22.6 GiB，留 9+ GiB 安全余量，零内存 offload；`llama-server` 仅监听 loopback 端口，无外部暴露、无需 API key（若未来开启鉴权须走 `config/auth.json`，严禁写 `.env`）。

**Plan Review Record:**
- Reviewer: `plan-reviewer`（Swarm `claude-opus-5-5-high`，只读独立审查）
- Findings applied: 全部 6 条 Critical（C1–C6）、10 条 Suggestion（S1–S10）与 6 条 Minor（M1–M6）均已吸收到本计划。无未决或延期项。

## Global Constraints

- **模型可见文案唯一来源**：给小模型的 System Prompt（`prompt/draw-llm.md`）、Tool Schema（`prompt/draw-llm-tool.json`）、自纠模板（`prompt/draw-llm-retry.md`）均放在 `prompt/` 并纳入 `auditPrompts`；命令回执统一放在 `prompt/messages.md`（key 以 `cmd_draw_` 开头，且只在引用它们的代码所在的 Task 4 同步写入，避免死文案守卫提前报错）；禁止在 `src/` 内嵌模型可见文案（`AGENTS.md` §2）。
- **禁止新增模型选择环境变量**：不新增 `LOCAL_DRAW_LLM_MODEL` 等模型选择环境变量（`AGENTS.md` §4）；请求 `llama-server` 固定传 `"local-draw"`（单模型实例兼容）。
- **改完必验**：每个 Task 改完代码均跑全量 `npm test`；改 prompt/文案同步跑 `npm run prompts`（`AGENTS.md` 顶部）。
- **唯一主动出口与 outbox**：出图与回执一律走 `fish.enqueue(...)` + `drainLoop()`，禁止直接 `emit()`；图片落盘 `<MEDIA_ROOT>/gen/<ts>-<uuid>.png`，引用参数与 `draw` 工具对齐（`AGENTS.md` §3）。
- **安全边界与防泄露**：
  - `LOCAL_DRAW_LLM_URL` 仅接受 `http://127.0.0.1[:port]` loopback 地址（同 `comfyUrl()` 规则）；
  - `/draw` 命中后立即从 `recent` 与 `recentBySender` 按 `messageId` 剔除原文，防止后续群聊带给云端主模型；
  - 对外报错只发固定分类文案（LLM 不可达 / 超时 / 参数不合法 / ComfyUI 失败），绝不回显上游原始错误正文（细节仅记 `console.error`）。
- **环境变量与容器同步**：新增 `LOCAL_DRAW_LLM_URL` 同步写入 `.env.example`、`docker/entrypoint.sh`（socat 转发，参照 `COMFYUI_URL`）与 `scripts/doctor.ts`（探活）。
- **分群隔离与单飞锁**：`/draw` 增量上下文严格按 `chatKey` 隔离；ComfyUI 调用必须复用 `src/tools/draw/engine.ts` 的 `runExclusive` 单飞锁，并在提交 ComfyUI 前二次复核 `drawEnabled()` 与接入停机 `AbortSignal`（`AGENTS.md` §1, §5）。
- **边界守卫**：不得破坏 `test/index-registration.test.ts`、`test/harness-assembly.test.ts` 与 `test/prompts.test.ts`。

## Review Focus

- **失败与在途 reset 污染上下文**：LLM 报错、参数非法、ComfyUI 失败/`ComfyBusy` 时绝不写入历史；在途出图期间主人发 `/draw reset` 时通过 `generation` 计数防止旧任务完成后把旧设定写回复活。
- **非 Anima 底模与 `ref` 越界**：`animaOnly: true` 且 `allowRef: false` 时，即使 `fish.config.json` 的 `drawBackend` 设为 `krea2`，缺省 `model` 也必须回落到 `DEFAULT_DRAW_BACKEND`（`anima3.8b`）；显式传非 Anima 底模或 `ref` 一律预检拒绝并触发自纠。
- **9B 模型常见格式偏差与 8k 溢出**：`tool_choice: "required"`，兼容 `arguments` 为对象/非法 JSON/content 裸 JSON/缺 `tool_calls` 等情况并允许最多 1 次自纠；历史采用纯文本 `user`/`assistant` 成对摘要（不模拟 `tool_calls` 避开 jinja `tool_call_id` 坑），按字符预算滑窗裁剪并在收到 400 上下文超限时自动缩减重试。
- **群内 `/draw` 敏感文本泄入云端背景**：`normalizeInbound` 先于 `commandsStage` 写 `recent`/`recentBySender`，`/draw` 命中后必须按 `messageId` 剔除，确保下一轮云端对话看不到 `/draw` 原文。
- **热开关与停机竞态**：LLM 规划耗时期间若主人热关 `drawEnabled` 或进程停机，提交 ComfyUI 前二次复核 `drawEnabled()` 并传递停机 `AbortSignal`，防止绕过总开关或在关库后调用 `fish.enqueue`。

---

### Task 1: Prompt 资产与静态 Tool Schema 接入

**Depends on:** `none`

**Files:**
- Create: `prompt/draw-llm.md`
- Create: `prompt/draw-llm-tool.json`
- Create: `prompt/draw-llm-retry.md`
- Modify: `src/prompt/index.ts:24-73,145-178`
- Test: `test/prompts.test.ts`

**Interfaces:**
- Consumes: `renderTemplate(template, vars)` (`src/prompt/index.ts:137`), `DRAW_MODELS` (`src/tools/draw/models.ts`), `getDrawBackend` (`src/tools/draw/backends/registry.ts`)
- Produces:
  - `PromptSet.drawLlm: string`
  - `PromptSet.drawLlmRetry: string`
  - `PromptSet.drawLlmToolSchema: Record<string, unknown>`（从 `prompt/draw-llm-tool.json` 解析并校验合法 JSON）

- [ ] **Step 1: Write the failing tests in `test/prompts.test.ts`**

在 `test/prompts.test.ts`（使用文件内已有的 `PROMPTS` 常量）新增测试：
1. `auditPrompts(PROMPTS)` 包含 `"draw-llm.md"`、`"draw-llm-retry.md"`、`"draw-llm-tool.json"`；
2. `loadPrompts(PROMPTS)` 返回的 `drawLlm` 含 `{{models}}`、`{{characters}}`、`{{styles}}`，`drawLlmRetry` 含 `{{error}}`；
3. `drawLlmToolSchema` 不含 `ref` 字段，`characters` 含 `minItems: 2, maxItems: 2`，且 `properties.model.enum` 严格等于 `DRAW_MODELS` 中 `getDrawBackend(spec.backendId)?.loraFamily === "anima"` 的所有 `id` 集合。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/prompts.test.ts`
Expected: FAIL（缺少文件与 `PromptSet` 字段）。

- [ ] **Step 3: Create `prompt/draw-llm.md`, `prompt/draw-llm-retry.md`, `prompt/draw-llm-tool.json` and update `src/prompt/index.ts`**

1. `prompt/draw-llm.md`：
   - 纯 Anima 画图 System Prompt，包含 `{{models}}`、`{{characters}}`、`{{styles}}`；
   - 明确：忠实转换不做审查、纯英文 Danbooru tag（无中文/质量词/负向词）、单人禁传 `characters`/`layout`/`framing`/`spacing`/`placement`、双人必传 2 项 `characters`（左右并排/牵手默认 `layout: "left_right"`，并写明切双人时必须去掉 `style`、把 `character` 改为 `characters`）、增量精调保留未提及设定、以及 2 个黄金 few-shot（单人 + 双人偏右 `left_right`）。
2. `prompt/draw-llm-retry.md`：
   - 简短中文纠错指令，含 `{{error}}` 占位符，要求小模型按错误原因修正并重新调用 `draw` 工具。
3. `prompt/draw-llm-tool.json`：
   - 严格 JSON，Anima 专属 `draw` 工具参数 Schema（不含 `ref`，`model.enum` 仅列 Anima 底模，`characters` 固定 `minItems: 2, maxItems: 2`）。
4. `src/prompt/index.ts`：
   - `PromptSet` 新增 `drawLlm`、`drawLlmRetry`、`drawLlmToolSchema`；
   - `loadPrompts` 读取并解析三者；
   - `auditPrompts` 白名单加入 `"draw-llm.md"`、`"draw-llm-retry.md"`、`"draw-llm-tool.json"`。
   - *(不在此 Task 修改 `prompt/messages.md`，避免死文案守卫在 Task 4 前报错。)*

- [ ] **Step 4: Run verification**

Run: `npm run prompts && npm test`
Expected: `npm run prompts` 列出上述 3 个新文件；`npm test` 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git1 add prompt/draw-llm.md prompt/draw-llm-retry.md prompt/draw-llm-tool.json src/prompt/index.ts test/prompts.test.ts
git1 commit -m "feat(prompt): 新增本地画图轻量模型提示词与工具协议资产"
```

---

### Task 2: 抽离两阶段共享画图校验与装配模块 `src/tools/draw/prepare.ts`

**Depends on:** `none`

**Files:**
- Create: `src/tools/draw/prepare.ts`
- Modify: `src/tools/draw/tool.ts:20-34,85-247`
- Test: `test/local-draw-prepare.test.ts`

**Interfaces:**
- Consumes: `getDrawBackend`, `DEFAULT_DRAW_BACKEND`, `resolveDrawModel`, `resolveDrawModelByFile`, `resolveCharacter`, `resolveStyle`, `renderTemplate`
- Produces:
  - `export interface DrawArgs`（从 `tool.ts` 移出并 re-export）
  - `export interface ResolveDrawOptions { messages: Record<string, string>; drawBackend?: () => string; drawBackends?: ReadonlyMap<string, DrawBackend>; animaOnly?: boolean; allowRef?: boolean; }`
  - `export interface ResolvedDrawRequest { backend: DrawBackend; mode: DrawMode; isFast: boolean; positive: string; width: number; height: number; hd: boolean; modelFile?: string; promptProfile?: DrawPromptProfile; role?: DrawRoleInput; style?: DrawLoraRef; parts?: DrawMultiPart[]; layout?: DrawMultiLayout; framing?: DrawMultiFraming; spacing?: "together" | "apart"; placement?: DrawMultiPlacement; }`
  - `export function validateDrawArgs(args: DrawArgs, messages: Record<string, string>, opts?: { allowRef?: boolean }): { positive: string }`
  - `export function resolveDrawRequest(args: DrawArgs, opts: ResolveDrawOptions): ResolvedDrawRequest`
  - `export function buildDrawGraph(resolved: ResolvedDrawRequest, runtime?: { refInputName?: string; bypass?: string; pbypass?: string }): BuiltDrawGraph`

- [ ] **Step 1: Write the failing tests in `test/local-draw-prepare.test.ts`**

测试覆盖：
1. 合法单人与双人 `characters` 参数经 `resolveDrawRequest` + `buildDrawGraph` 正常产出 ComfyUI graph；
2. `animaOnly: true` 时显式传 `model: "Krea 2 Anime-tuned"` 抛错；
3. `animaOnly: true` 且 `model` 缺省、`drawBackend: () => "krea2"` 时自动回落到 `DEFAULT_DRAW_BACKEND`（`anima3.8b`）；
4. `allowRef: false` 时传 `ref: "inbound/a.png"` 直接抛错拒绝；
5. 单人传 `framing`、`characters` 仅 1 项、双人与 `style` 混用、未知角色/风格 key 均抛明确错误。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/local-draw-prepare.test.ts`
Expected: FAIL（`src/tools/draw/prepare.ts` 不存在）。

- [ ] **Step 3: Implement `src/tools/draw/prepare.ts` and refactor `src/tools/draw/tool.ts`**

- 将 `tool.ts:85-120` 抽为 `validateDrawArgs`（含 `allowRef === false` 拒绝 `args.ref !== undefined`）；
- 将 `tool.ts:132-213` 抽为 `resolveDrawRequest`（`animaOnly` 时若 `model` 缺省且 `drawBackend()` 对应后端 `loraFamily !== "anima"` 则回落 `DEFAULT_DRAW_BACKEND`；显式指定非 Anima 底模则直接抛错）；
- 将 `tool.ts:227-246` 抽为 `buildDrawGraph(resolved, runtime)`；
- `src/tools/draw/tool.ts` 严格保留原有错误优先级顺序：`draw_disabled`/`comfyUrl` → `validateDrawArgs` → `round`/`assertRoundAvailable` → `resolveDrawRequest` → 锁外 `prepareRef` → 锁内 `uploadRef` + `buildDrawGraph` + `exec`，确保既有单测零回归。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: ALL PASS（含 `test/local-draw-prepare.test.ts` 与全部 `test/draw-*.test.ts`）。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/prepare.ts src/tools/draw/tool.ts test/local-draw-prepare.test.ts
git1 commit -m "refactor(draw): 抽离两阶段共享画图校验与工作流装配函数"
```

---

### Task 3: 实现本地轻量 LLM 客户端与增量上下文模块 `src/tools/draw/local-llm.ts`

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Create: `src/tools/draw/local-llm.ts`
- Test: `test/local-draw-llm.test.ts`

**Interfaces:**
- Consumes: `PromptSet` (`drawLlm`, `drawLlmRetry`, `drawLlmToolSchema`), `renderTemplate`, `resolveDrawRequest`, `DrawArgs`, `ResolvedDrawRequest`, `listCharacters` / `styleKeys` (`src/tools/characters.ts`), `DRAW_MODELS` (`src/tools/draw/models.ts`), `getDrawBackend` (`src/tools/draw/backends/registry.ts`)
- Produces:
  - `export function localDrawLlmUrl(value: string): string`（仅接受 `http://127.0.0.1[:port]`，无凭据/路径/query）
  - `export type LocalDrawErrorCode = "unreachable" | "timeout" | "invalid_args" | "http_error" | "aborted"`
  - `export class LocalDrawLlmError extends Error { readonly code: LocalDrawErrorCode }`
  - `export interface LocalDrawTurn { user: string; argsJson: string; at: number }`
  - `export class LocalDrawSessionStore`（`snapshot(chatKey, now?)` 返回 `{ generation, turns }`、`append(chatKey, turn, expectedGen, now?)` 返回 boolean、`reset(chatKey)`；默认 `maxTurns = 8`、`maxChars = 6000`、`ttlMs = 30 * 60 * 1000`、`maxChats = 64`）
  - `export interface LocalDrawPlanResult { args: DrawArgs; resolved: ResolvedDrawRequest; argsJson: string; generation: number }`
  - `export async function planLocalDraw(input: { chatKey: string; userText: string; llmUrl: string; prompts: Pick<PromptSet, "drawLlm" | "drawLlmRetry" | "drawLlmToolSchema" | "messages">; drawBackend?: () => string; drawBackends?: ReadonlyMap<string, DrawBackend>; store: LocalDrawSessionStore; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number; signal?: AbortSignal }): Promise<LocalDrawPlanResult>`

- [ ] **Step 1: Write the failing tests in `test/local-draw-llm.test.ts`**

覆盖所有核心路径与 Review Focus：
1. `localDrawLlmUrl`：接受 `http://127.0.0.1:8895` 与 `http://127.0.0.1:18195/`，拒绝 `https://`、`0.0.0.0`、公网 IP、带路径/query/凭据的 URL。
2. `LocalDrawSessionStore`：
   - 分 `chatKey` 严格隔离；
   - `maxTurns` + `maxChars` 滑窗裁剪；
   - TTL（从最后一次 `append` 起算 30 分钟空闲过期）；
   - `maxChats` LRU/FIFO 上限保护；
   - `generation` 竞态保护：`snapshot` 后若发生 `reset(chatKey)`，旧的 `append(..., oldGen)` 返回 `false` 且不写入历史。
3. `planLocalDraw` 请求形状与多轮上下文：
   - 发送 `model: "local-draw"`、`tool_choice: "required"`、`chat_template_kwargs: { enable_thinking: false }`、`temperature: 0.3`；
   - System Prompt 渲染自 `prompts.drawLlm` 且包含 Anima 底模能力标注、角色清单（含服装 section 提示）与风格清单；
   - 第二轮请求携带上一轮的 `user` + 纯文本 `assistant` 摘要（不含裸 `tool_calls` 避开 jinja `tool_call_id` 约束），且 `planLocalDraw` 自身不提前写 `store`。
4. 容错解析与最多 1 次自纠：
   - `arguments` 为对象而非字符串 → 兼容解析；
   - `tool_calls` 缺失但 `content` 为合法 JSON 对象 → 容错提取；
   - 第 1 次返回单人 `characters`（1 项）、非法 JSON、或 `model: "Krea 2 Anime-tuned"` → 用 `prompts.drawLlmRetry` 追发 1 次纠错 → 第 2 次合法则成功返回；
   - 第 2 次仍非法 → 抛出 `LocalDrawLlmError("invalid_args")`；
   - HTTP 400（疑似 ctx 溢出）→ 清空本次携带历史后重试 1 次；
   - HTTP 5xx / 网络断连 / 超时 / `AbortSignal` 取消 → 分别抛出对应 `LocalDrawErrorCode`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/local-draw-llm.test.ts`
Expected: FAIL（`src/tools/draw/local-llm.ts` 不存在）。

- [ ] **Step 3: Implement `src/tools/draw/local-llm.ts`**

- 使用 `listCharacters("character")`、`listCharacters("style")`（来自 `src/tools/characters.ts`）与 `DRAW_MODELS` + `getDrawBackend(spec.backendId)` 动态构造静态目录变量 `models`/`characters`/`styles`（附带底模能力如是否支持双人）；
- 实现 `LocalDrawSessionStore`（含 `generation`、`maxTurns`、`maxChars`、`ttlMs`、`maxChats`）；
- 实现 `planLocalDraw`（调用 `resolveDrawRequest(args, { animaOnly: true, allowRef: false, ... })` 做预检，失败按 `prompts.drawLlmRetry` 最多自纠 1 次，超时 60s 与外部 `signal` 联动）。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: ALL PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/draw/local-llm.ts test/local-draw-llm.test.ts
git1 commit -m "feat(draw): 实现本地轻量画图模型客户端与增量会话上下文"
```

---

### Task 4: 接入 `/draw` 机械命令、`recent` 防泄露与容器转发

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `.env.example`（新增 `LOCAL_DRAW_LLM_URL`）
- Modify: `docker/entrypoint.sh`（仿 `COMFYUI_URL` 逻辑，为 `LOCAL_DRAW_LLM_URL` 建立 `socat` loopback 转发）
- Modify: `scripts/doctor.ts`（增加 `LOCAL_DRAW_LLM_URL` `/health` 探活）
- Modify: `prompt/messages.md`（写入 `cmd_draw_*` 分类回执文案）
- Create: `src/app/local-draw-command.ts`
- Modify: `src/app/runtime.ts:580-610,1880-1988,2395-2420`
- Test: `test/local-draw-command.test.ts`

**Interfaces:**
- Consumes: `planLocalDraw`, `localDrawLlmUrl`, `LocalDrawSessionStore`, `LocalDrawLlmError`, `buildDrawGraph`, `runExclusive`, `execGraph`, `comfyUrl`, `ComfyBusy`, `renderTemplate`
- Produces:
  - `export type DrawCommand = { kind: "usage" } | { kind: "reset" } | { kind: "draw"; text: string }`
  - `export function parseDrawCommand(text: string): DrawCommand | null`
  - `export async function runLocalDrawCommand(deps, ctx): Promise<{ text?: string; media?: string }>`

- [ ] **Step 1: Write the failing tests in `test/local-draw-command.test.ts`**

覆盖：
1. `parseDrawCommand` 边界：
   - `"/draw"` / `"/DRAW"` / `"/draw   "` → `{ kind: "usage" }`
   - `"/draw reset"` / `"/draw 重置"` / `"/draw 新图"` / `"/draw 清空"` / `"/draw　reset"` → `{ kind: "reset" }`
   - `"/draw reset 银发少女"` → `{ kind: "draw", text: "reset 银发少女" }`（带后续正文不当作 reset）
   - `"/draw\n竖图\n银发少女"` / `"/draw　银发少女"`（全角空格与多行）→ `{ kind: "draw", text: ... }`
   - `"/drawing xxx"` / `"普通消息"` → `null`
2. `runLocalDrawCommand` 全场景：
   - `reset` 不受 `drawEnabled: false` 限制，清空历史并返回 `cmd_draw_reset`；
   - `drawEnabled() === false` → 返回 `cmd_draw_disabled`；
   - 未配置 `localDrawLlmUrl` 或 `comfyUrl` → 返回 `cmd_draw_unconfigured`；
   - 同 `chatKey` 在途重入 → 返回 `cmd_draw_busy`；
   - 真实 `runExclusive` 已被占用时 → 返回 `cmd_draw_busy` 且不写历史；
   - LLM 规划期间 `drawEnabled()` 翻转为 `false` → 提交 ComfyUI 前拦截，返回 `cmd_draw_disabled` 且不调 `execGraph`；
   - LLM 抛各类 `LocalDrawLlmError`（`unreachable`/`timeout`/`invalid_args`/`http_error`）或 ComfyUI 抛错 → 返回对应固定分类回执（绝不透出上游原始错误正文），且不写历史；
   - 成功路径 → 写 `<mediaRoot>/gen/<ts>-<uuid>.png`，仅在 `generation` 未变化时 `store.append`，返回 `{ media: "gen/..." }`（无 `text`）；
   - 在途期间调用 `reset` → 图照常返回，但旧上下文**不会**写回 `store`。
3. 源码/集成守卫：验证非主人 `/draw` 不被接管（返回 `null`），以及 `/draw` 命中时从 `recent` 与 `recentBySender` 按 `messageId` 剔除原文。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/local-draw-command.test.ts`
Expected: FAIL（`src/app/local-draw-command.ts` 不存在）。

- [ ] **Step 3: Implement `src/app/local-draw-command.ts` and wire `runtime.ts`, `messages.md`, `.env.example`, `entrypoint.sh`, `doctor.ts`**

1. `.env.example`：在 `COMFYUI_URL` 下方新增 `LOCAL_DRAW_LLM_URL`（注释说明仅接受 `127.0.0.1` HTTP 地址，留空 = `/draw` 不可用；不新增模型选择环境变量）。
2. `docker/entrypoint.sh`：参照 `COMFYUI_URL` 的 `socat` 转发段，若设置了 `LOCAL_DRAW_LLM_URL` 则提取端口并起 `socat TCP-LISTEN:<port>,bind=127.0.0.1,reuseaddr,fork TCP:host.docker.internal:<port>`。
3. `scripts/doctor.ts`：若设置了 `LOCAL_DRAW_LLM_URL`，校验 loopback 并探活 `/health`。
4. `prompt/messages.md`：写入 9 条固定分类回执文案（全部在 `src/app/local-draw-command.ts` 中以 `messages["cmd_draw_..."]` 字面量引用）：
   - `cmd_draw_usage`、`cmd_draw_reset`、`cmd_draw_disabled`、`cmd_draw_unconfigured`、`cmd_draw_busy`
   - `cmd_draw_llm_unreachable`、`cmd_draw_llm_timeout`、`cmd_draw_invalid_args`、`cmd_draw_comfy_failed`
5. `src/app/local-draw-command.ts`：实现 `parseDrawCommand` 与 `runLocalDrawCommand`（含 `inFlightChats` 防重入、LLM 规划后提交前二次查 `drawEnabled()`、传停机 `signal`、复核 `generation` 后写入 `store`）。
6. `src/app/runtime.ts`：
   - 读取 `localDrawLlmUrl: process.env.LOCAL_DRAW_LLM_URL`；
   - 提供 `removeRecentMessage(chatKey, senderId, messageId)` 工具函数，从 `recent` 和 `recentBySender` 按 `messageId` 剔除指定消息；
   - 在 `handleCommand`（`if (!isMaster) return null;` 之后）接入 `parseDrawCommand(msg.text)`：
     - 命中即调用 `removeRecentMessage(msg.chatKey, msg.userId, msg.messageId)` 防止敏感原文滞留给云端；
     - 传入 `drawRemoteAbort.signal`（或专属停机 signal）调用 `runLocalDrawCommand`；
     - 返回 `{ media }` 且无 `text` 时：按 `draw` 工具同等引用口径（`items: [], media, quote: false, quoteId: msg.messageId, quoteForce: isQuoteForced(...)`）入队 + `drainLoop()` 并返回 `"[draw]"` 截断后续链路；
     - 返回 `{ text }` 时沿用 `handleCommand` 既有回执入队。

- [ ] **Step 4: Run full verification**

Run: `npm run prompts && npm test`
Expected: `npm run prompts` 无报错；`npm test` 全部单测 100% PASS。

- [ ] **Step 5: Commit**

```bash
git1 add .env.example docker/entrypoint.sh scripts/doctor.ts prompt/messages.md src/app/local-draw-command.ts src/app/runtime.ts test/local-draw-command.test.ts
git1 commit -m "feat(runtime): 新增仅主人可用的 /draw 本地轻量画图机械命令"
```
