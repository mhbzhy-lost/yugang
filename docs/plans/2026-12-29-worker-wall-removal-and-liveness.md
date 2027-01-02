# Worker 拆总时长墙、单步活性探针与保守硬顶治理实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a dependent task before its prerequisite task's tests pass.

**Goal:** 拆除 Worker 与嵌套子代理链路上的所有「任务总时长墙」，以「步数墙 + 既有底层 SSE 流式空闲超时 + 单步工具心跳活性探针（局部 abort 不杀整任务）」取代一刀切硬超时，同时放宽保守发信/发文件/沙盒超时硬顶并修复 `search(scope="global")` 假暴露导致的浏览器滥用。

**Architecture:** 复用 `src/model/models.ts` 已有的底层 `wrapStreamWithIdleTimeout`（首包 25s / 流中空闲 15s，完整保留 pi-ai `.result()` 协议与 TTFT 埋点）作为全仓唯一权威 LLM 流式空闲看门狗，绝不叠第二套破坏 `.result()` 的流包装；新增零外部依赖模块 `src/subagents/liveness.ts` 提供 `runWithActivityWatchdog`（带 `heartbeat()` 续命与 `Promise.race` 强脱离的局部单步工具活性探针）以及供 `worker/runner.ts` 自定义 `AsyncIterable` 兜底的 `withStreamIdleWatchdog`。通过 `SubagentToolContext.heartbeat` 把 `browser`、`subagents/runner` 等嵌套推进信号透传回外层，同时拆除 `host.ts`、`async-jobs.ts`、`subagents/runner.ts`、`browser/agent.ts`、`eh`/`download`/`draw` 的默认总时长硬超时，并对自带底层 HTTP/轮询超时且不可误杀的工具（`generate_image`、`draw` 内层工具、`eh_browse`）显式声明 `stallIdleMs: Infinity`。

**Tech Stack:** TypeScript (ESM, Node built-in `node:test` + `node:assert/strict`), `@earendil-works/pi-ai`, `npm run typecheck`, `npm run prompts`, `npm run verify:fast`, `npm run verify:harness`, `npm test`.

**Spec:** 本会话确认需求（2026-12-29：全拆 Worker 与子代理总时长墙、只留步数墙 + 单步卡死活性探测与局部回收、放宽 `send_message`/`send_file`/sandbox 保守硬顶、修复 `search(global)` 假暴露与 `browser_browse` 工具描述）。

## Global Constraints

- **零总时长硬墙（默认）**：`src/worker/host.ts`、`src/app/async-jobs.ts`、`src/subagents/runner.ts`、`src/browser/agent.ts`、`src/subagents/eh/index.ts`、`src/subagents/download/index.ts`、`src/subagents/draw/index.ts` 未显式传入有限正数超时参数时，一律**不设**任务总时长 wall-clock timer（显式传入有限正数时仍按入参生效，兼容定向测试与 `news-runtime` / `slang/runtime` 定时调度器）。
- **单步活性探针分层（零重叠、零破坏 `.result()`）**：
  - **LLM 流层**：生产链路直接复用 `src/model/models.ts:33-34` 既有的 `wrapStreamWithIdleTimeout`（`MODEL_FIRST_EVENT_TIMEOUT_MS = 25_000`、`MODEL_CHUNK_IDLE_TIMEOUT_MS = 15_000`，支持 `config/models.json` 按 provider 覆盖 `sseTimeout`）；`subagents/runner.ts` 与 `browser/agent.ts` **保持 `.result()` 调用不变**。`worker/runner.ts` 针对 SSE 流式无响应错误（或自定义 `streamFn` 的 `StreamIdleError` 兜底 `DEFAULT_STREAM_TTFT_IDLE_MS = 120_000` / `DEFAULT_STREAM_CHUNK_IDLE_MS = 60_000`）增加单步瞬态重试 1 次，重试仍失败且已执行过工具时进零工具收尾总结轮，未执行过工具时按既有逻辑切 fallback 候选。
  - **工具层**：`DEFAULT_TOOL_STALL_IDLE_MS = 180_000`（零心跳连续 180s 判单步工具卡死，仅 abort 该次工具局部 `AbortController`，向模型返回 `isError: true` 的 `worker_tool_stalled` 观测而不杀整任务；晚到达的副作用忽略并不触发 UnhandledRejection）。
- **外部取消（cancel/shutdown）最高优先级**：`src/worker/runner.ts` 外层 `catch` 首行必须先判 `if (input.signal.aborted) return mkResult("aborted", "", "aborted")`，绝不可在已执行过工具后把外部取消误判为 `failed` 或触发流重试/收尾总结。
- **步数墙与保守硬顶新默认值**：Worker `DEFAULT_MAX_STEPS = 40`（撞墙走零工具收尾总结轮）；`WORKER_SEND_MESSAGE_MAX = 10`、`WORKER_SEND_MESSAGE_MAX_CHARS = 1000`；`WORKER_SEND_FILE_MAX = 20`；Sandbox 全链路同步放宽：`src/sandbox/policy.ts` `maxTimeoutMs` 上界 `300_000`、`config/sandbox/config.example.json` `defaultTimeoutMs = 30_000` / `maxTimeoutMs = 180_000`、`src/tools/sandbox-shared.ts` `BASH_DEFAULT_TIMEOUT_MS = 30_000` / `BASH_MAX_TIMEOUT_SECONDS = 180`、`src/tools/bash/schema.json` 与 `messages.json` 同步为 `1..180`（默认 `30`）。
- **安全与物理红线不可弱化**：
  - 画图防重提交（`isDrawScopeUncertain` / `state.submitted` → `draw_uncertain`）与全局单飞锁原样保留；`createBlackboxDrawTool` 声明 `stallIdleMs: Infinity`，且 `src/subagents/draw/index.ts` 向 `runCleanSubagent` 传 `toolStallIdleMs: Infinity`（豁免 `draw`/`qwen_draw`/`draw_remote`/`wan_gif`，且不触碰 716/717 满行的 `src/subagents/draw/tools.ts`）。
  - `eh_browse` 在 `src/subagents/eh/tools.ts` 声明 `stallIdleMs: Infinity`（其内核已有逐请求 20s HTML / 25s IMG HTTP 超时，避免长本子打包误判卡死）。
  - 出站外链白名单（`VERIFIED_URL_SOURCES` + `filterUnverifiedUrls`）、密钥脱敏（`redactSecrets`）、沙盒 Landlock 路径隔离、`FORBIDDEN_DIRS`、`/do` 权限闸与 32MB/30MB 物理上限全部保持不变。
- **AST 文案棘轮 & Prompt 校验**：所有新增模型可见文本必须落入 `prompt/messages/subagents.jsonc`、`src/tools/search/messages.json` 或 `src/tools/bash/messages.json`，严禁在 `src/**/*.ts` 硬编码中文/英文指令句；改文案或 `agents/worker/*.json` 后必跑 `npm run prompts`。
- **LOC 棘轮守卫（`spec/architecture.json`）**：默认单文件 `≤ 600` 行；`src/browser/agent.ts` 上限 `782`（现 `779`，移除旧超时逻辑后净减/持平，严格 `≤ 782`）；`src/subagents/draw/tools.ts` 上限 `717`（现 `716`，**不修改该文件**）。
- **Git 提交规范**：`type(scope): 中文祈使句`（≤50 字，无句号，无 AI 署名），优先用 `git1`（不可用回退 `git`）。

## Review Focus

1. **忽略 `AbortSignal` 的彻底挂死工具与流**：工具 Promise 或自定义 `AsyncIterable` 永不 resolve 且无视 `signal` 时，`runWithActivityWatchdog` / `withStreamIdleWatchdog` 必须通过 `Promise.race` 在超时点立即脱离等待并抛 `ToolStallError` / `StreamIdleError`，同时压制晚到达 Promise 的 UnhandledRejection（→ 钉在 Task 1 `test/subagent-liveness.test.ts`）。
2. **持续心跳/持续吐字的健康长任务绝不误杀**：每次调用 `heartbeat()` 或每次流事件产出都必须重置静音计时器，累计耗时远超单次静音阈值时绝不误触发（→ 钉在 Task 1 `test/subagent-liveness.test.ts`）。
3. **单步工具卡死只杀单步、保住前序成果**：Worker 第 1 步拿到有效 `verifiedUrls`、第 2 步某工具无心跳卡死时，只 abort 该工具局部 signal 并回灌 `isError: true` 的 `worker_tool_stalled`，第 3 步模型能基于第 1 步成果完成交付且不丢 `verifiedUrls`（→ 钉在 Task 2 `test/worker-runner-host.test.ts`）。
4. **嵌套子代理 `.result()` 兼容、心跳透传与 `draw`/`eh` 豁免**：`subagents/runner.ts` 与 `browser/agent.ts` 保持 `.result()` 正常解析；`browser_browse` 每步触发 `onActivity()` 续命外层看门狗；`generate_image`、`draw` 子代理内层工具、`eh_browse` 均豁免 180s 工具卡死墙，且 `draw_uncertain` 防重提交完好无损（→ 钉在 Task 3 `test/subagent-runner.test.ts`、`test/browser-agent.test.ts`、`test/subagent-draw.test.ts`、`test/subagent-eh.test.ts`）。
5. **外部取消（cancel/shutdown）在已执行过工具后依然严格返回 `aborted`**：Worker 第 1 步成功执行工具后，在第 2 步流或工具阶段外部 `input.signal` 触发 abort，必须立即返回 `status: "aborted"`（绝不误报 `failed`、绝不重试流、绝不进收尾总结轮）（→ 钉在 Task 1 `test/subagent-liveness.test.ts` 与 Task 2 `test/worker-runner-host.test.ts`）。

## File Structure

| 文件 | 变更 | 职责与 LOC 预算 |
|---|---|---|
| `src/subagents/liveness.ts` | Create | 共享单步活性探针：`StreamIdleError`、`ToolStallError`、`isSseIdleTimeoutMessage`、`withStreamIdleWatchdog`、`runWithActivityWatchdog`（~120 行） |
| `src/subagents/types.ts` | Modify | `SubagentToolContext` 增加可选 `heartbeat?: () => void`；`SubagentTool` 增加可选 `stallIdleMs?: number`（~120 行） |
| `prompt/messages/subagents.jsonc` | Modify | 新增 `worker_tool_stalled`、`worker_stream_stalled` 文案键 |
| `src/worker/types.ts` | Modify | `WorkerRunInput` 增加可选 `streamTtftIdleMs` / `streamChunkIdleMs` / `toolStallIdleMs` |
| `src/worker/host.ts` | Modify | 移除默认 10 分钟 `DEFAULT_ABORT_TIMEOUT_MS` 墙；仅显式有限正数 `abortTimeoutMs` 挂 timer（~345 行） |
| `src/app/async-jobs.ts` | Modify | `ASYNC_JOB_DEFAULT_TIMEOUT_MS = 0`（默认无总时长墙）；仅有限正数 `effectiveTimeoutMs` 挂 timer，保留 30s 强释槽宽限（~556 行） |
| `src/worker/runner.ts` | Modify | `DEFAULT_MAX_STEPS = 40`；修复外层 `catch` 漏判 `input.signal.aborted`；流式静音错误（底层 SSE 超时或 `StreamIdleError`）单步重试 1 次后按 `anyToolExecuted` 决定收尾或降级；工具调用走 `runWithActivityWatchdog` 局部返错 `worker_tool_stalled`（~460 行） |
| `src/subagents/runner.ts` | Modify | 移除默认 600s 总时长墙；保留 `.result()` 不变；新增 `onActivity` 与 `toolStallIdleMs` 选项；每轮 `.result()` 完成后触发 `onActivity()`；内层工具走 `runWithActivityWatchdog` + 透传 `heartbeat`（~445 行） |
| `src/browser/agent.ts` | Modify | 移除默认 360s `DEFAULT_TIMEOUT_MS` 墙；保留 `.result()` 不变；新增 `onActivity?: () => void`，每轮 LLM 返回与每步 `steps.push` 触发 `onActivity?.()`（严守 `≤ 782` 行） |
| `src/subagents/eh/index.ts` | Modify | 移除默认 `EH_SUBAGENT_TIMEOUT_MS` 透传（仅显式入参生效），透传 `onActivity` |
| `src/subagents/eh/tools.ts` | Modify | `eh_browse` 声明 `stallIdleMs: Infinity`（自带单请求 20s/25s 超时，防大本子打包误判卡死） |
| `src/subagents/download/index.ts` | Modify | 移除默认 `DOWNLOAD_SUBAGENT_TIMEOUT_MS` 透传（仅显式入参生效），透传 `onActivity` |
| `src/subagents/draw/index.ts` | Modify | 移除默认 `DRAW_SUBAGENT_TIMEOUT_MS` 透传（仅显式入参生效），透传 `onActivity` 与 `toolStallIdleMs: Infinity`（豁免所有内层画图工具，不改 `draw/tools.ts`） |
| `src/worker/blackbox-browser.ts` | Modify | `BlackboxBrowserArgs` 增加 `onActivity?: () => void`，从 `ctx.heartbeat` 透传 |
| `src/worker/blackbox-draw.ts` | Modify | `BlackboxDrawRunArgs` 增加 `onActivity?: () => void`，从 `ctx.heartbeat` 透传；声明 `stallIdleMs: Infinity` |
| `src/app/worker-wiring-runtime.ts` | Modify | 将 `onActivity` 接通到 `runBrowserSubagent` 与 `runDrawSubagent` |
| `src/worker/send-message.ts` | Modify | `WORKER_SEND_MESSAGE_MAX = 10`，`WORKER_SEND_MESSAGE_MAX_CHARS = 1000` |
| `src/worker/send-file.ts` | Modify | `WORKER_SEND_FILE_MAX = 20` |
| `src/sandbox/policy.ts` | Modify | `maxTimeoutMs` 解析上界 `60_000` → `300_000` |
| `config/sandbox/config.example.json` | Modify | `defaultTimeoutMs` `10000` → `30000`，`maxTimeoutMs` `20000` → `180000` |
| `src/tools/sandbox-shared.ts` | Modify | `BASH_DEFAULT_TIMEOUT_MS = 30_000`，`BASH_MAX_TIMEOUT_SECONDS = 180` |
| `src/tools/bash/schema.json` & `messages.json` | Modify | 同步 `timeoutSeconds` 范围为 `1..180`（默认 `30`） |
| `src/app/worker-wiring-tools.ts` | Modify | `realResearchTools` 移除硬编码 `visibleTools: [...names] as never`，改按 `probeResearchChannels` 自动裁剪未就绪通道 |
| `src/tools/search/tool.ts` & `messages.json` | Modify | `scope="global"` 缺 `geminiSearch` 但有 `searchKey` 时透明降级 DeepSeek 搜索并附 `search_global_fallback_cn` 提示，双通道均缺时仍抛 `search_global_noconfig` |
| `agents/worker/tools.json` & `research-tools.json` | Modify | 同步 `send_message` 上限 `≤ 1000 字`、校准 `browser_browse` 描述禁替代 `search` 泛搜、说明 `search(global)` 回落语义 |

---

### Task 1: 创建共享单步活性探针模块 `src/subagents/liveness.ts`、心跳类型契约与文案键

**Depends on:** `none`

**Files:**
- Create: `src/subagents/liveness.ts`
- Modify: `src/subagents/types.ts:32-65`
- Modify: `prompt/messages/subagents.jsonc:395-410`
- Test: `test/subagent-liveness.test.ts`

**Interfaces:**
- Consumes: 标准 `AbortController` / `AbortSignal`
- Produces:
  - `src/subagents/types.ts`:
    - `SubagentToolContext`: `{ readonly signal: AbortSignal; readonly step: number; readonly heartbeat?: () => void }`
    - `SubagentTool`: 增加 `readonly stallIdleMs?: number`
  - `prompt/messages/subagents.jsonc`:
    - `worker_tool_stalled`: `"工具 {{tool}} 连续 {{seconds}} 秒无响应已中止本次调用，请切换方案或基于已有结果收尾。"`
    - `worker_stream_stalled`: `"模型输出流持续无响应已中止本轮。"`
  - `src/subagents/liveness.ts`:
    - `export const DEFAULT_STREAM_TTFT_IDLE_MS = 120_000`
    - `export const DEFAULT_STREAM_CHUNK_IDLE_MS = 60_000`
    - `export const DEFAULT_TOOL_STALL_IDLE_MS = 180_000`
    - `export class StreamIdleError extends Error { readonly phase: "ttft" | "chunk"; readonly idleMs: number }`
    - `export class ToolStallError extends Error { readonly idleMs: number }`
    - `export function isSseIdleTimeoutMessage(msg: string | undefined): boolean`（匹配 `src/model/models.ts:75-77` 产出的 `SSE 首包无响应超时` / `SSE 流中断/无响应超时`）
    - `export function withStreamIdleWatchdog<T>(createStream: (signal: AbortSignal) => AsyncIterable<T>, opts: { outerSignal?: AbortSignal; ttftIdleMs?: number; chunkIdleMs?: number; onActivity?: () => void }): AsyncIterable<T>`
    - `export function runWithActivityWatchdog<T>(fn: (ctx: { signal: AbortSignal; heartbeat: () => void }) => Promise<T>, opts: { outerSignal?: AbortSignal; idleMs?: number; onActivity?: () => void }): Promise<T>`

- [ ] **Step 1: 编写失败单测 `test/subagent-liveness.test.ts`**

覆盖以下 7 个用例（短毫秒值 30ms/50ms 保证快速确定性）：
1. `withStreamIdleWatchdog`：首包永不到达且忽略 `AbortSignal` → 在 `ttftIdleMs` 内抛 `StreamIdleError`（`phase === "ttft"`）且触发 child `signal.aborted === true`（Review Focus #1）。
2. `withStreamIdleWatchdog`：首包到达后相邻事件静音超 `chunkIdleMs` → 抛 `StreamIdleError`（`phase === "chunk"`）。
3. `withStreamIdleWatchdog`：每 15ms 产出事件、共 6 次（总 90ms > `chunkIdleMs=40ms`）→ 全部正常消费并触发 6 次 `onActivity`，不抛错（Review Focus #2）。
4. `withStreamIdleWatchdog`：外部 `outerSignal` abort → 抛外部 abort 错误（**不是** `StreamIdleError`）（Review Focus #5）。
5. `runWithActivityWatchdog`：工具每 20ms 调 `heartbeat()`，总耗时 100ms > `idleMs=50ms` → 正常返回且同步触发外层 `onActivity`；停止 `heartbeat()` 超 `idleMs`（即便工具 Promise 忽略 `signal` 永不 resolve）→ 抛 `ToolStallError`、仅 abort 内部 child signal（`outerSignal.aborted === false`），且晚到达 reject 不产生 UnhandledRejection（Review Focus #1 & #2）。
6. `runWithActivityWatchdog`：`idleMs: Infinity` 或 `idleMs: 0` 时不挂静音计时器；外部 `outerSignal` abort 时透出外部取消而非 `ToolStallError`（Review Focus #5）。
7. `isSseIdleTimeoutMessage`：匹配 `SSE 首包无响应超时（25s）` 与 `SSE 流中断/无响应超时（15s）`，不匹配普通 500/429 错误。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/subagent-liveness.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `../src/subagents/liveness.ts`）

- [ ] **Step 3: 修改 `src/subagents/types.ts`、`prompt/messages/subagents.jsonc` 并实现 `src/subagents/liveness.ts`**

1. `src/subagents/types.ts`：`SubagentToolContext` 增加 `readonly heartbeat?: () => void;`；`SubagentTool` 增加 `readonly stallIdleMs?: number;`。
2. `prompt/messages/subagents.jsonc`：新增 `worker_tool_stalled` 与 `worker_stream_stalled`。
3. `src/subagents/liveness.ts`：
   - `linkOuterSignal(outerSignal, child)` 转发外层 abort 并返回清理函数，杜绝 listener 泄漏。
   - `withStreamIdleWatchdog` 用 `Promise.race` 竞态 `iterator.next()` 与「idle timer / outerSignal abort」，每次收到元素重置为 `chunkIdleMs` 并调 `onActivity?.()`，`finally` 必清 timer、unlink 并调用 `iterator.return?.().catch(() => {})`；`outerSignal?.aborted` 为真时绝不包装成 `StreamIdleError`。
   - `runWithActivityWatchdog` 当 `idleMs` 有限且 `> 0` 时挂可重置 timer，`heartbeat()` 重置 timer 并调 `onActivity?.()`；超时时 `child.abort(err)` 并立刻 reject `ToolStallError`（同时给原 `fn` Promise 挂 `.catch(() => {})` 防 UnhandledRejection）。

- [ ] **Step 4: 运行单测、Prompt 校验与类型检查确认通过**

Run: `node --test test/subagent-liveness.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/subagents/liveness.ts src/subagents/types.ts prompt/messages/subagents.jsonc test/subagent-liveness.test.ts
git1 commit -m "feat(subagents): 新增单步活性探针模块与心跳契约"
```

---

### Task 2: 拆除 Worker 宿主与 `async-jobs` 总时长墙，接入 Worker 流式静音重试与单步工具活性探针

**Depends on:** `Task 1`

**Files:**
- Modify: `src/worker/types.ts:65-140`
- Modify: `src/worker/host.ts:15-35,120-140`
- Modify: `src/app/async-jobs.ts:38-50,335-360`
- Modify: `src/worker/runner.ts:15-25,85-105,150-385`
- Test: `test/worker-runner-host.test.ts`, `test/async-jobs.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `StreamIdleError`、`ToolStallError`、`isSseIdleTimeoutMessage`、`withStreamIdleWatchdog`、`runWithActivityWatchdog`、`DEFAULT_STREAM_TTFT_IDLE_MS`、`DEFAULT_STREAM_CHUNK_IDLE_MS`、`DEFAULT_TOOL_STALL_IDLE_MS`、`SubagentToolContext.heartbeat`、`SubagentTool.stallIdleMs`、`worker_tool_stalled`、`worker_stream_stalled`
- Produces:
  - `src/worker/types.ts`: `WorkerRunInput` 新增可选 `streamTtftIdleMs?: number`、`streamChunkIdleMs?: number`、`toolStallIdleMs?: number`
  - `src/worker/runner.ts`: `DEFAULT_MAX_STEPS = 40`；外层 `catch` 首行判 `input.signal.aborted` 返回 `aborted`；流式静音错误单步重试 1 次、仍失败时按 `anyToolExecuted` 进入零工具收尾总结轮或候选降级；单步工具卡死转为 `isError: true` 的 `worker_tool_stalled` 工具观测
  - `src/worker/host.ts`: 默认无总时长墙（显式有限正数 `abortTimeoutMs` 仍生效）
  - `src/app/async-jobs.ts`: `ASYNC_JOB_DEFAULT_TIMEOUT_MS = 0`（默认无总时长墙，显式有限正数 `timeoutMs`/`defaultTimeoutMs` 仍生效）

- [ ] **Step 1: 在 `test/worker-runner-host.test.ts` 与 `test/async-jobs.test.ts` 编写失败单测**

1. `test/worker-runner-host.test.ts` 新增 6 个用例：
   - **默认无总时长墙**：`executeWorkerTurn` 不传 `abortTimeoutMs` 时不自动挂总超时；显式传 `abortTimeoutMs: 40` 时仍按入参超时 `aborted` 并释锁。
   - **单步工具卡死只杀单步、保住前序成果（Review Focus #3）**：第 1 步 `search` 返回 `verifiedUrls`；第 2 步挂死工具（忽略 signal，零心跳）在 `toolStallIdleMs: 40` 后被局部中止，模型收到 `isError: true` 且含 `worker_tool_stalled`；第 3 步模型整理总结返回 `status: "ok"` 且保留第 1 步 `verifiedUrls`。
   - **工具持续 `heartbeat()` 不误杀**：工具分 4 次间隔 20ms 调 `ctx.heartbeat?.()` 后返回（总 80ms > `toolStallIdleMs: 45`）→ 正常成功。
   - **LLM 流式静音单步重试与收尾回收**：
     - 流遇 `StreamIdleError` 或 `stopReason="error"` 且 `errorMessage="SSE 首包无响应超时（25s）"` → 单步重试 1 次成功则继续；
     - 未执行过工具且重试仍流静音 → 切 fallback 候选成功；
     - 已执行过工具且重试仍流静音 → 进入零工具收尾总结轮，总结非空返回 `status: "ok"`，收尾也静音返回 `status: "failed"`（含 `worker_stream_stalled`）。
   - **外部 `input.signal` abort 在已执行过工具后依然严格返回 `aborted`（Review Focus #5）**：第 1 步执行工具成功后，第 2 步流抛出异常且 `input.signal.aborted === true` → 立即返回 `status: "aborted"`（不误报 `failed`、不重试、不走收尾轮）。
   - **默认步数墙放宽至 40**：超过 20 步（如 25 步）正常跑完不提前触发 `worker-max-turns.md`。
2. `test/async-jobs.test.ts`：
   - 断言 `ASYNC_JOB_DEFAULT_TIMEOUT_MS === 0` 且不传 `defaultTimeoutMs`/`timeoutMs` 时不自动超时；
   - 保留/确认显式传入 `defaultTimeoutMs` 或 `input.timeoutMs` > 0 时，超时后依然 `abort("timeout")` 并触发 `forceReleaseGraceMs` 强释槽。

- [ ] **Step 2: 运行单测确认新用例失败**

Run: `node --test test/worker-runner-host.test.ts test/async-jobs.test.ts`
Expected: FAIL

- [ ] **Step 3: 最小化实现改造**

1. `src/worker/types.ts`：`WorkerRunInput` 增加 `streamTtftIdleMs` / `streamChunkIdleMs` / `toolStallIdleMs`。
2. `src/worker/host.ts`：移除默认 10 分钟 `DEFAULT_ABORT_TIMEOUT_MS` 强制超时；仅当 `input.abortTimeoutMs !== undefined && Number.isFinite(input.abortTimeoutMs) && input.abortTimeoutMs > 0` 时设 `watchdog`，`finally` 中 `if (watchdog !== undefined) clearTimeout(watchdog)`。
3. `src/app/async-jobs.ts`：`ASYNC_JOB_DEFAULT_TIMEOUT_MS = 0`；`enqueue()` 仅在有限正数 `effectiveTimeoutMs` 时创建 `timer`，清理处加 `if (timer !== undefined) clearTimeout(timer)`。
4. `src/worker/runner.ts`：
   - `DEFAULT_MAX_STEPS = 40`。
   - 外层 `catch (err)` 首行立即加 `if (input.signal.aborted) return mkResult("aborted", "", "aborted");`（修复 Review Focus #5 与 Critical #2）。
   - 流式消费封装为 `consumeStepStream(...)`：使用 `withStreamIdleWatchdog` 兜底自定义/直接流（生产经 `models.ts` 已有 25s/15s 保护，默认兜底 `120s/60s` 不会抢先触发；测试可注入短值）；捕获 `StreamIdleError` 或 `stopReason === "error"` 且 `isSseIdleTimeoutMessage(errorMessage)` 时，在 `!input.signal.aborted` 下单步瞬态重试 1 次；重试仍失败时，若 `anyToolExecuted` 则标记 `stalledAfterTools = true` 跳出步循环走既有零工具收尾总结轮（收尾也失败时返回 `worker_stream_stalled`），若 `!anyToolExecuted` 则抛给外层走候选降级。
   - 工具执行使用 `runWithActivityWatchdog(({ signal, heartbeat }) => tool.execute(tc.args, { signal, step, heartbeat }), { outerSignal: input.signal, idleMs: tool.stallIdleMs ?? input.toolStallIdleMs ?? DEFAULT_TOOL_STALL_IDLE_MS })`：捕获 `ToolStallError` 转为 `{ isError: true, text: renderPromptMessage(undefined, "worker_tool_stalled", { tool: tc.name, seconds: String(Math.max(1, Math.round(err.idleMs / 1000))) }) }`；若 `input.signal.aborted` 立即返回 `mkResult("aborted", "", "aborted")`。

- [ ] **Step 4: 运行单测与类型检查**

Run: `node --test test/worker-runner-host.test.ts test/async-jobs.test.ts test/worker-combo-e2e.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/worker/types.ts src/worker/host.ts src/worker/runner.ts src/app/async-jobs.ts test/worker-runner-host.test.ts test/async-jobs.test.ts
git1 commit -m "feat(worker): 拆除总时长墙并接入单步活性探针与取消修复"
```

---

### Task 3: 拆除嵌套子代理总时长墙并打通心跳透传（保持 `.result()` 与 `draw`/`eh` 豁免）

**Depends on:** `Task 1`（与 Task 2 文件无重叠，可在 Task 1 后与 Task 2 并行或串行）

**Files:**
- Modify: `src/subagents/runner.ts:35-85,155-360`
- Modify: `src/browser/agent.ts:28-55,395-530,680-705`（**严格守卫 LOC ≤ 782**）
- Modify: `src/subagents/eh/index.ts:45-65,245-265`
- Modify: `src/subagents/eh/tools.ts:210-220`
- Modify: `src/subagents/download/index.ts:15-35,115-135`
- Modify: `src/subagents/draw/index.ts:65-85,235-252`（**不触碰 716/717 满行的 `draw/tools.ts`**）
- Modify: `src/worker/blackbox-browser.ts:10-61`
- Modify: `src/worker/blackbox-draw.ts:12-81`
- Modify: `src/app/worker-wiring-runtime.ts:125-210`
- Test: `test/subagent-runner.test.ts`, `test/browser-agent.test.ts`, `test/subagent-draw.test.ts`, `test/subagent-eh.test.ts`, `test/download-subagent.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `runWithActivityWatchdog`、`ToolStallError`、`DEFAULT_TOOL_STALL_IDLE_MS`、`SubagentToolContext.heartbeat`、`SubagentTool.stallIdleMs`、`worker_tool_stalled`
- Produces:
  - `CleanSubagentOptions` 新增可选 `onActivity?: () => void`、`toolStallIdleMs?: number`
  - `BrowserSubagentOptions` 新增可选 `onActivity?: () => void`
  - `BlackboxBrowserArgs` / `BlackboxDrawRunArgs` 新增可选 `onActivity?: () => void`
  - `createBlackboxDrawTool` 与 `eh_browse` 工具对象显式声明 `stallIdleMs: Infinity`；`runDrawSubagent` 向 `runCleanSubagent` 传 `toolStallIdleMs: Infinity`

- [ ] **Step 1: 编写失败单测**

1. `test/subagent-runner.test.ts` 新增用例：
   - 未传 `timeoutMs` 时不挂总时长墙；每次 `.result()` 返回与内层工具调用 `ctx.heartbeat?.()` 均触发 `opts.onActivity()`；内层挂死工具在 `toolStallIdleMs` 到期后仅单步报错 `worker_tool_stalled` 而不杀整子代理（`stallIdleMs: Infinity` 时豁免）。
2. `test/browser-agent.test.ts` 新增用例（Review Focus #4）：
   - 未传 `timeoutMs` 时不挂 360s 总时长墙；每次 LLM `.result()` 返回与每个完成步均调用 `opts.onActivity()`；显式传 `timeoutMs` 时仍按入参超时中止。
3. `test/subagent-draw.test.ts` 新增用例（Review Focus #4）：
   - `createBlackboxDrawTool` 产出的工具 `stallIdleMs === Infinity`，透传 `ctx.heartbeat` 到 `runDraw({ onActivity })`；`runDrawSubagent` 不默认注 `660s` 总时长墙、透传 `toolStallIdleMs: Infinity`；`isDrawScopeUncertain` 拦截二次提交行为完好无损。
4. `test/subagent-eh.test.ts` 与 `test/download-subagent.test.ts`：
   - `eh_browse` 工具 `stallIdleMs === Infinity`；`runEhSubagent` 与 `runDownloadSubagent` 不默认注入总时长墙，显式传 `timeoutMs` 时仍生效。

- [ ] **Step 2: 运行单测确认新用例失败**

Run: `node --test test/subagent-runner.test.ts test/browser-agent.test.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/download-subagent.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现改造（严守 `browser/agent.ts ≤ 782`、不动 `draw/tools.ts`）**

1. `src/subagents/runner.ts`：
   - 仅当 `opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0` 时合成 `AbortSignal.timeout(opts.timeoutMs)`；未传时不挂总时长墙。
   - **保持 `options.models.streamSimple(...).result()` 不变**（已受 `src/model/models.ts` `wrapStreamWithIdleTimeout` 保护），`.result()` 返回后调用 `options.onActivity?.()`。
   - 内层工具执行走 `runWithActivityWatchdog(({ signal, heartbeat }) => tool.execute(tc.args, { signal, step, heartbeat }), { outerSignal: runSignal, idleMs: tool.stallIdleMs ?? options.toolStallIdleMs ?? DEFAULT_TOOL_STALL_IDLE_MS, onActivity: options.onActivity })`，捕获 `ToolStallError` 转为 `{ isError: true, text: renderPromptMessage(undefined, "worker_tool_stalled", { tool: tc.name, seconds: String(Math.max(1, Math.round(err.idleMs / 1000))) }) }`。
2. `src/browser/agent.ts`：
   - 移除 `DEFAULT_TIMEOUT_MS = 360_000` 默认超时；仅在显式有限正数 `opts.timeoutMs` 时使用 `AbortSignal.timeout(opts.timeoutMs)`，否则直接用 `opts.signal ?? new AbortController().signal`（净减行数）。
   - `BrowserSubagentOptions` 新增 `readonly onActivity?: () => void;`。
   - **保持 `opts.models.streamSimple(...).result()` 不变**，返回后及每步 `steps.push(auditStep)` 处调用 `opts.onActivity?.()`。
   - 立即 `wc -l src/browser/agent.ts` 核验 ≤ 782。
3. `src/subagents/eh/index.ts` & `src/subagents/eh/tools.ts`：
   - `eh/index.ts` 仅显式传 `opts.timeoutMs` 时透传，并透传 `onActivity`。
   - `eh/tools.ts` 对 `name === "eh_browse"` 设置 `stallIdleMs: Infinity`。
4. `src/subagents/download/index.ts` & `src/subagents/draw/index.ts`：
   - 仅显式传 `opts.timeoutMs` 时透传，并透传 `onActivity`；`draw/index.ts` 额外传 `toolStallIdleMs: Infinity` 给 `runCleanSubagent`，绝不碰 `src/tools/draw/tool.ts` 的 `state.submitted` / `draw_uncertain`。
5. `src/worker/blackbox-browser.ts`、`src/worker/blackbox-draw.ts`、`src/app/worker-wiring-runtime.ts`：
   - `blackbox-browser.ts` 透传 `ctx.heartbeat` 为 `onActivity`；`worker-wiring-runtime.ts` 转发给 `runBrowserSubagent`。
   - `blackbox-draw.ts` 声明 `stallIdleMs: Infinity` 并透传 `ctx.heartbeat` 为 `onActivity`；`worker-wiring-runtime.ts` 转发给 `runDrawSubagent`。

- [ ] **Step 4: 运行单测、LOC 裁判与类型检查**

Run: `node --test test/subagent-runner.test.ts test/browser-agent.test.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/download-subagent.test.ts test/async-subagents-e2e.test.ts && npm run verify:harness && npm run typecheck`
Expected: PASS（`browser/agent.ts ≤ 782`、`draw/tools.ts ≤ 717`）

- [ ] **Step 5: 提交**

```bash
git1 add src/subagents/runner.ts src/browser/agent.ts src/subagents/eh/index.ts src/subagents/eh/tools.ts src/subagents/download/index.ts src/subagents/draw/index.ts src/worker/blackbox-browser.ts src/worker/blackbox-draw.ts src/app/worker-wiring-runtime.ts test/subagent-runner.test.ts test/browser-agent.test.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/download-subagent.test.ts
git1 commit -m "feat(subagents): 拆除嵌套子代理总时长墙并打通心跳透传"
```

---

### Task 4: 放宽 Worker 保守硬顶（`send_message`、`send_file`、沙盒全链路命令超时）

**Depends on:** `none`（与 Task 1–3 文件无重叠；与 Task 5 共享 `agents/worker/tools.json`，故 Task 5 依赖 Task 4 顺序执行）

**Files:**
- Modify: `src/worker/send-message.ts:15-22`
- Modify: `src/worker/send-file.ts:20-26`
- Modify: `src/sandbox/policy.ts:80-88`
- Modify: `config/sandbox/config.example.json:18-22`
- Modify: `src/tools/sandbox-shared.ts:75-85`
- Modify: `src/tools/bash/schema.json`
- Modify: `src/tools/bash/messages.json`
- Modify: `agents/worker/tools.json:300-318`（同步 `send_message` 描述 `≤ 1000 字`）
- Test: `test/worker-send-message.test.ts`, `test/worker-send-file.test.ts`, `test/sandbox-policy.test.ts`, `test/sandbox-tool.test.ts`

**Interfaces:**
- Consumes: `none`
- Produces:
  - `WORKER_SEND_MESSAGE_MAX = 10`、`WORKER_SEND_MESSAGE_MAX_CHARS = 1000`
  - `WORKER_SEND_FILE_MAX = 20`
  - `src/sandbox/policy.ts`: `maxTimeoutMs` 合法范围 `1000..300_000`
  - `config/sandbox/config.example.json`: `defaultTimeoutMs = 30000`、`maxTimeoutMs = 180000`
  - `src/tools/sandbox-shared.ts`: `BASH_DEFAULT_TIMEOUT_MS = 30_000`、`BASH_MAX_TIMEOUT_SECONDS = 180`

- [ ] **Step 1: 更新旧硬顶断言并补充新上限单测（先写失败断言）**

1. `test/worker-send-message.test.ts`：更新依赖旧 `3`/`200` 默认值的断言，验证默认允许 500 字与连续 10 条均成功，第 11 条与 1001 字被拦。
2. `test/worker-send-file.test.ts`：更新依赖旧 `6` 默认值的断言，验证默认可发送超过 6 个（上限 20 个）合法文件，第 21 个被拦；`FORBIDDEN_DIRS` 与越界软链测试保持不变。
3. `test/sandbox-policy.test.ts`：更新 example 10s/20s 旧断言，验证 `maxTimeoutMs = 180_000` 与 `300_000` 合法、`300_001` 被拒，且 `config/sandbox/config.example.json` 解析通过。
4. `test/sandbox-tool.test.ts`：更新 bash `timeoutSeconds` 上限断言，验证默认 `30_000ms`、传入 `180` 合法、`181` 报 `bash_timeout`。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/worker-send-message.test.ts test/worker-send-file.test.ts test/sandbox-policy.test.ts test/sandbox-tool.test.ts`
Expected: FAIL

- [ ] **Step 3: 同步修改实现常量、Schema 与文案**

1. `src/worker/send-message.ts`：`WORKER_SEND_MESSAGE_MAX = 10`，`WORKER_SEND_MESSAGE_MAX_CHARS = 1000`。
2. `src/worker/send-file.ts`：`WORKER_SEND_FILE_MAX = 20`。
3. `agents/worker/tools.json`：`send_message` 描述与 `text` 参数说明中的 `≤ 200 字` 同步更新为 `≤ 1000 字`。
4. `src/sandbox/policy.ts:83`：`readIntInRange(lim, "maxTimeoutMs", 1000, 300_000)`。
5. `config/sandbox/config.example.json`：`defaultTimeoutMs: 30000`，`maxTimeoutMs: 180000`。
6. `src/tools/sandbox-shared.ts:78-79`：`BASH_DEFAULT_TIMEOUT_MS = 30_000`，`BASH_MAX_TIMEOUT_SECONDS = 180`。
7. `src/tools/bash/schema.json`（`1 到 180，默认 30`）与 `src/tools/bash/messages.json`（`bash_timeout` 同步为 `1 到 180`），同步检查 `src/tools/bash/TOOL.md` 若有旧数字一并更新。

- [ ] **Step 4: 运行单测、Prompt 校验与类型检查**

Run: `node --test test/worker-send-message.test.ts test/worker-send-file.test.ts test/sandbox-policy.test.ts test/sandbox-tool.test.ts test/sandbox-compose.test.ts test/worker-tool-specs.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/worker/send-message.ts src/worker/send-file.ts src/sandbox/policy.ts config/sandbox/config.example.json src/tools/sandbox-shared.ts src/tools/bash/schema.json src/tools/bash/messages.json src/tools/bash/TOOL.md agents/worker/tools.json test/worker-send-message.test.ts test/worker-send-file.test.ts test/sandbox-policy.test.ts test/sandbox-tool.test.ts
git1 commit -m "chore(worker): 放宽通知发文件与沙盒全链路命令超时上限"
```

---

### Task 5: 修复 `search(scope="global")` 假暴露与 `realResearchTools` 通道裁剪，校准 `browser_browse` 描述

**Depends on:** `Task 4`（共用 `agents/worker/tools.json`）

**Files:**
- Modify: `src/app/worker-wiring-tools.ts:120-135`
- Modify: `src/tools/search/tool.ts:70-120`
- Modify: `src/tools/search/messages.json`
- Modify: `agents/worker/tools.json:20-36`
- Modify: `agents/worker/research-tools.json:1-22`
- Test: `test/worker-wiring-tools.test.ts`, `test/deepseek-search.test.ts`, `test/subagent-research.test.ts`, `test/worker-tool-specs.test.ts`

**Interfaces:**
- Consumes: `probeResearchChannels` / `researchToolNamesOf`（`src/subagents/research/tools.ts:76-97`）
- Produces:
  - `src/app/worker-wiring-tools.ts`: `realResearchTools` 按 `probeResearchChannels` 裁剪（不再暴露未配 `geminiSearch` 的 `x_search`）
  - `src/tools/search/tool.ts`: `scope="global"` 缺 `geminiSearch` 但具备 `searchKey` 时透明回落 DeepSeek 搜索，并在输出头部附 `search_global_fallback_cn` 明确声明已回落（不伪装 Google）；仅双通道均缺时抛 `search_global_noconfig`
  - `agents/worker/tools.json` & `agents/worker/research-tools.json`: 明确 `browser_browse` 仅用于打开已知链接或必须交互的页面、禁止替代 `search` 做通用关键词搜索

- [ ] **Step 1: 编写失败单测**

1. `test/worker-wiring-tools.test.ts` 新增用例：当 `deps.searchKey` 存在而 `deps.geminiSearch` 缺失时，Worker 工具表包含 `search`、`bili_search`（及就绪的 `slang_lookup`），**不包含** `x_search`；两者都配置时包含全部 4 个。
2. `test/deepseek-search.test.ts` 新增用例：`execSearchKernel` 传入 `{ query: "Google Lens API", scope: "global" }` 且 `deps.geminiSearch === undefined`、`deps.searchKey` 存在时，不抛 `search_global_noconfig`，走 DeepSeek Search 返回结果并包含 `search_global_fallback_cn` 透明提示且 `verifiedUrls` 正常收集；当 `deps.geminiSearch` 与 `deps.searchKey` 均缺失时仍抛 `search_global_noconfig`。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/worker-wiring-tools.test.ts test/deepseek-search.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现修复并更新工具描述**

1. `src/app/worker-wiring-tools.ts:122-133`：移除 `visibleTools: [...names] as never`，让 `createResearchSubagentTools` 默认走 `researchToolNamesOf(probeResearchChannels(deps, input.conversationId))`。
2. `src/tools/search/messages.json` 新增：
   `"search_global_fallback_cn": "（未配置外网 Google 通道，已自动回落 DeepSeek 网页搜索）"`
3. `src/tools/search/tool.ts:75-120`：当 `searchScope === "global" && !deps.geminiSearch` 时：若 `!deps.searchKey` 仍抛 `search_global_noconfig`；若 `deps.searchKey` 存在则回落执行 DeepSeek 搜索路径，并在返回文本首行前拼入 `requireMessage(deps.prompts.messages, "search_global_fallback_cn")`（不改变 `verifiedUrls` 收集语义）。
4. `agents/worker/tools.json` 更新 `browser_browse` 描述：明确仅用于打开已知公网非 EH 网页正文或必须页面交互的场景，**不要用它替代 `search` 做通用关键词搜索**。
5. `agents/worker/research-tools.json` 更新 `search.parameters.properties.scope.description`：说明 `global` 在未配置 Google 通道时会自动回落 DeepSeek，可直接用 `search` 查中英文资料。

- [ ] **Step 4: 运行单测、Prompt 校验与类型检查**

Run: `node --test test/worker-wiring-tools.test.ts test/deepseek-search.test.ts test/subagent-research.test.ts test/worker-tool-specs.test.ts && npm run prompts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git1 add src/app/worker-wiring-tools.ts src/tools/search/tool.ts src/tools/search/messages.json agents/worker/tools.json agents/worker/research-tools.json test/worker-wiring-tools.test.ts test/deepseek-search.test.ts
git1 commit -m "fix(worker): 裁剪未就绪检索通道并支持 search global 透明回落"
```

---

### Final Verification（全量合并验收）

全部 Task 完成后执行全量验证（不跳过）：
1. `npm run prompts`
2. `npm run typecheck`
3. `npm run verify:gate`
4. `npm test`
5. 检查 `git1 status` 与 `wc -l src/browser/agent.ts src/subagents/draw/tools.ts`（确保 `browser/agent.ts ≤ 782`、`draw/tools.ts ≤ 717`）
6. **上线提醒**：本仓改动合并部署后，如需线上沙盒 `maxTimeoutMs=180000` 生效，同步更新 macmini 宿主实际挂载的 sandbox `config.json` 并重启 `sandbox` 容器。

---

### Stage ① Plan Review Record

- **Reviewer**: `pi-worker heavy`（`qoder-org-pool/Kimi-K3.1-Pro`, `thinking: max`, `readOnly: true`, taskId `1046b718-f4dc-45c2-ac12-7f3c48c486ca`）
- **已吸收修订的全部 Findings**：
  1. **Critical — 底层 SSE 流式空闲墙重叠 & `.result()` 兼容**：核实 `src/model/models.ts:33-34,86-130` 已有 25s/15s `wrapStreamWithIdleTimeout`；改为直接复用之，在 `subagents/runner.ts` 与 `browser/agent.ts` 保留 `.result()` 不破坏，仅在 `worker/runner.ts` 增加 SSE 静音错误瞬态重试 + 兜底 `withStreamIdleWatchdog`。
  2. **Critical — 外部 abort 误报 `failed`**：已在 Task 2 明确修复 `src/worker/runner.ts:374-377` 外层 `catch` 首行先判 `input.signal.aborted`。
  3. **Critical — `draw` 内层工具未豁免**：已在 Task 3 由 `draw/index.ts` 透传 `toolStallIdleMs: Infinity` 豁免全部内层画图工具（不动 716/717 满行的 `draw/tools.ts`）。
  4. **Important — `eh_browse` 长打包豁免**：已在 Task 3 对 `eh/tools.ts` 的 `eh_browse` 声明 `stallIdleMs: Infinity`（依赖其逐请求 20s/25s HTTP 超时）。
  5. **Important — Worker 侧 `bash` 仍 20s 夹取**：已在 Task 4 补齐 `src/tools/sandbox-shared.ts`（`30_000ms` / `180s`）、`src/tools/bash/schema.json` 与 `messages.json`。
  6. **Important — `agents/worker/tools.json` 冲突与文案同步**：已将 `send_message` 的 `≤ 1000 字` 同步入 Task 4，并令 Task 5 显式 `Depends on: Task 4` 消除并行文件冲突；各 Task 均已写明更新旧硬顶测试断言。
  7. **Suggestion — `search(global)` 透明回落与 `host.ts` 出站活性**：回落附 `search_global_fallback_cn` 透明声明而非伪装 Google；`host.ts` 的 `renderMarkdownCard` 已有 `25s` HTTP 超时，`enqueueOutbox` 为本地队列，暂不引入额外出站复杂度（deferred）。
