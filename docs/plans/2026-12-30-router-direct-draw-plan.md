# 群聊 Router 直派画师（画师拆出 Worker）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 把画师子代理（`runDrawSubagent`）从全能 Worker 的 `generate_image` 黑盒工具中彻底剥离，改为由群聊前置薄 Router 新增 `route: "draw"` 直接路由派发，消除 Worker 先行调研/扒图/裁图再二次扩写 prompt 的套娃路径。

**Architecture:** 群聊前置 Router（`src/app/group-router.ts` + `agents/group-router/system.md`）由 3 分支扩为 4 分支（`ignore` / `speaker` / `worker` / `draw`），无 `@` 时对 `draw` 施加与 `worker` 同级硬闸回落 `speaker`。群聊协调器（`src/app/group-direct-round.ts`）为 `draw` 维护独立单飞锁集与热开关门禁（不阻塞 Worker，撞锁或关画图一律 fail-open 回落 `speaker`），经新建模块 `src/app/router-draw-dispatch.ts` 登记 `AsyncJobCoordinator`（`kind: "draw"`，Speaker 与 Router 自动可见在途任务）并静默直派 `runDrawSubagent`（成功由画师直发、零 Speaker 回注且用量自动入账；非停机失败由宿主 `@` 发起人发简短回执、不写 transcript）。全能 Worker 侧彻底删除 `generate_image` 与 `src/worker/blackbox-draw.ts`，好友私聊 `/chat-draw` 快通道（`policy.chatDrawFastOnly`）与机械 `/draw` 命令完全保留不动。

**Tech Stack:** TypeScript (ESM, Node 22+ `node --test`), `@earendil-works/pi-ai`, `@yugang/context`, `prompt/messages/*.jsonc` + AST literal-guard, `scripts/router-eval.ts`.

**Confirmed Decisions (User Spec):**
1. **A1**：Worker 彻底移除 `generate_image`，仅群聊 Router 新增 `route: "draw"` 直派画师；主人私聊画图仅使用 `/draw`（不扩展私聊 `dispatch` 工具）；好友私聊 `/chat-draw` 极速通道保留不动。
2. **A2**：画师使用独立单飞槽（`kind: "draw"`，与 `kind: "worker"` 互不阻塞），派单后**静默开工**（不发开工提示），出图由画师直发、零 Speaker 回注，失败经 outbox `@` 发起人发简短回执（绝不传 `recordTranscript: true`）；群里催画时 Speaker 与 Router 通过 `AsyncJobCoordinator.formatInFlightHint` 自动可见在途画图任务。
3. **A3**：本次不修改 `agents/draw-model-guides.md` 等底模写作指南。

## Global Constraints

- 所有运行时路径派生自 `src/paths.ts`（`AGENTS_ROOT` / `PROMPT_ROOT` / `REPO_ROOT`），严禁拼相对路径。
- 模型与人类可见中文文案一律放 `prompt/messages/*.jsonc` 或 `agents/*.md`，严禁在 `src/**/*.ts` 内嵌中文提示语（`test/no-embedded-prompts.test.ts` AST 棘轮门禁）。
- `src/app/rounds.ts` 行数须严格 ≤ `spec/architecture.json` 棘轮上限（1782 行，当前 1523 行）；新增派活代码一律放在独立文件 `src/app/router-draw-dispatch.ts`。
- 停机/取消中止的画图任务绝不向群发送失败回执；直出失败回执绝不传 `recordTranscript: true`。
- 改任何 `agents/` 或 `prompt/` 文件必跑 `npm run prompts`；合并前必跑 `npm run typecheck`、`npm run prompts`、`npm run verify:fast` 及全量 `npm test`。
- 好友私聊 `/chat-draw` 通道（`src/tools/dispatch/tool.ts` 中 `policy.chatDrawFastOnly` → `runChatDrawFastPath`）与机械 `/draw` 命令（`src/commands/draw.ts`）行为零回归。

## Review Focus

1. **无 `@` 群聊画图硬闸防绕过**：非必答拍（`mustAnswer: false`）即便 Router 误输出 `route: "draw"`，必须在 `runGroupRouter` 与 `createGroupDirectCoordinator` 双层硬拦回落 `speaker`（`reason: "draw_requires_mention"`），绝不静默启动生图烧卡。（Pinned in Task 1 & Task 2）
2. **画图与 Worker 锁完全解耦 + 撞锁/满槽闭环**：同群 Worker 正在跑调研时，群友 `@` 画图必须能并发进入画师不被 Worker 锁挡住；同群已有画图在途时，第二次 `@` 画图撞画图独立单飞锁必须 fail-open 回落 `speaker`（不发 busy 刷屏、不双图并发）；进入 `dispatchDraw` 后若 `AsyncJobCoordinator.enqueue` 仍因 `slot_busy`/`group_busy`/`stopped` 抛错，**严禁绕过登记偷偷执行**，必须按 `busy` / `aborted` 闭合返回。（Pinned in Task 2 & Task 3）
3. **热开关 `drawEnabled=false`、`drawerChainOf` 为空、用量记账与防重提交**：热配置关画图时协调器必须立即 fail-open 回落 `speaker`（不占画图锁、不向 `AsyncJobCoordinator` 入队）；配置开着但 `drawer` 候选链为空或画师失败时，必须经 outbox `@` 发起人发 `draw_task_failed` 回执；`dispatchDraw` 作为 `handle.settle(realOutcome, "none")` 唯一所有者在 `finally` 结算，确保真实 `outcome.usage` 必入账且永不因 outbox 异常造成槽泄漏或双回执；新路径同 `jobId` 提交超时后仍守住单次 POST 防重。（Pinned in Task 2 & Task 3）
4. **改图参考图（含前序 `recentContext` 图）+ `pos:`/`neg:` 直通载荷 + 安全 `contextEnvelope`**：带本拍入站图（`msg.images` 兼容 `string | { ref: string }`）、引用图（`msg.quoted.images`）、正文 `[图片 inbound/…]`，以及前序可信 `recentContext` 里的最近图片（解决“先发图、下一条再 `@` 改刚才那张”场景，限数去重，**绝不从 Router 生成的 `task` 文本反向洗白白名单**），与 `pos:`/`neg:` `bypass` 载荷一并完整透传给 `runDrawSubagent`；引用文本截断且中和伪造控制标签。（Pinned in Task 2 & Task 3）
5. **停机中止零噪音 & 闲聊统计口径隔离**：`handle.signal` 被 `stopAsyncJobs` 取消时静默收口不发失败回执；`RoundOutcome.status === "router_draw"` 必须像 `"router_worker"` 一样被 `isChatStyleBeatRun` 排除在闲聊开口率统计之外。（Pinned in Task 3）

---

## File Structure

| 文件 | 操作 | 职责 |
| --- | --- | --- |
| `src/app/group-router.ts` | Modify | `GroupRouterDecision` 增加 `route: "draw"`；`parseRouterJson` 解析 `draw` + 校验非空 `task`；`runGroupRouter` 施加 `!mustAnswer` 硬闸 |
| `agents/group-router/system.md` | Modify | 输出格式新增 `route: "draw"`；画图/改图/动图从 `worker` 能力面独立拆分到 `draw` |
| `src/app/group-direct-round.ts` | Modify | 协调器新增 `drawInFlightLocks`、`drawEnabled`、`dispatchDraw`、`onDrawResult` 与 `route: "draw"` 独立分支（含 `bypass` 合并与 fail-open） |
| `src/app/router-draw-dispatch.ts` | Create | 群聊 Router → `runDrawSubagent` 派活与收口：提取 `refs`/引用上下文、登记 `AsyncJobCoordinator(kind: "draw")`、静默开工、成功零回注记账、失败 `@` 发起人回执、停机静默 |
| `prompt/messages/subagents.jsonc` | Modify | 新增 `draw_task_failed` 人类失败回执文案；移除已废弃的 `worker_draw_delivered` |
| `src/app/rounds.ts` | Modify | 接线 `createRouterDrawHandlers`，透传给 `createGroupDirectCoordinator`，记录 `status: "router_draw"` |
| `src/app/runtime.ts` | Modify | 向 `createRoundEngine` 透传 `drawToolDepsOf` / `drawEnabledOf`（或复用现有 `getFish().toolDeps` + `fishConfig`）与 `AGENTS_ROOT` |
| `scripts/itbed/chatlog-replay.ts` | Modify | `isChatStyleBeatRun` 同步排除 `"router_draw"` |
| `agents/worker/tools.json` | Modify | 删除 `generate_image` 工具声明 |
| `agents/worker/system.md` | Modify | 移除 `generate_image` 提及与画图防重规则 |
| `src/worker/blackbox-draw.ts` | Delete | 彻底删除 Worker 黑盒画图工具 |
| `src/worker/guides.ts` | Modify | 清理 `isToolGuideAllowed` 中残留的 `draw` / `draw_remote` / `generate_image` 分支 |
| `src/worker/tools.ts` | Modify | 移除 `BuildWorkerToolsetInput.drawTool` 与挂载分支 |
| `src/worker/policy.ts` | Modify | 普通 Worker 一律 `draw: false`（仅保留好友私聊 `/chat-draw` 的 `chatDrawFastOnly: true, draw: true`） |
| `src/app/worker-wiring-tools.ts` | Modify | 删除 `runDraw` 依赖与 `createBlackboxDrawTool` 装配 |
| `src/app/worker-wiring-runtime.ts` | Modify | 删除 `createWorkerDrawRunner` 与 `runDraw` 挂载 |
| `src/fish/tool-surface.ts` | Modify | 更新 `drawerChainOf` 注释为 Router 直派画师消费 |
| `scripts/router-eval.ts` | Modify | `ROUTES` 扩展为 4 路由，混淆矩阵、指标与硬闸校验支持 `draw` |
| `scripts/itbed/datasets/router-golden.jsonl` | Modify | 4 条 `worker_draw` 黄金样本的 `expectedRoute` 改为 `"draw"` |
| `AGENTS.md` | Modify | 更新三 Agent 描述为「薄 Router → Speaker / Draw / Worker」与最新路由契约 |

---

### Task 1: 群聊薄 Router 新增 `route: "draw"` 决策契约与无 `@` 硬闸

**Depends on:** `none`

**Files:**
- Modify: `src/app/group-router.ts:122-127,262-295,395-408`
- Modify: `agents/group-router/system.md:1-30`
- Test: `test/group-router.test.ts`, `test/prompts.test.ts:1150-1162`

**Interfaces:**
- Produces:
  ```ts
  export type GroupRouterDecision =
    | { readonly route: "ignore"; readonly reason: string; readonly usage?: SubagentUsageEntry }
    | { readonly route: "speaker"; readonly reason: string; readonly hint?: string; readonly directive?: string; readonly usage?: SubagentUsageEntry }
    | { readonly route: "worker"; readonly task: string; readonly reason: string; readonly usage?: SubagentUsageEntry }
    | { readonly route: "draw"; readonly task: string; readonly reason: string; readonly usage?: SubagentUsageEntry };
  ```
- Behavior pinned:
  - `parseRouterJson('{"route":"draw","task":"画一只橘猫","reason":"画图"}')` → `{ route: "draw", task: "画一只橘猫", reason: "画图" }`；`task` 缺失或空串返回 `undefined`。
  - `runGroupRouter`: 当 `!input.mustAnswer && decision.route === "draw"` 时，强制转为 `{ route: "speaker", reason: "draw_requires_mention", ...(usage ? { usage } : {}) }`。

- [ ] **Step 1: Write failing tests in `test/group-router.test.ts`**

Add tests asserting:
1. `parseRouterJson` parses valid `route: "draw"` with non-empty `task` and rejects `route: "draw"` with empty/missing `task`.
2. `runGroupRouter` returns `{ route: "draw", task, reason }` when `mustAnswer: true`.
3. `runGroupRouter` overrides `route: "draw"` to `{ route: "speaker", reason: "draw_requires_mention" }` when `mustAnswer: false` (Review Focus #1).
4. `loadGroupRouterPrompt()` includes `"route":"draw"` and separates drawing from `worker`.
5. Update `test/prompts.test.ts:1155` test title to 四分支 and assert `"draw"` token is present in `prompts.groupRouter`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/group-router.test.ts`
Expected: FAIL on the new `draw` parsing and hard-gate assertions.

- [ ] **Step 3: Implement `route: "draw"` in `src/app/group-router.ts` and update `agents/group-router/system.md`**

1. In `src/app/group-router.ts`:
   - Extend `GroupRouterDecision` union with `{ readonly route: "draw"; readonly task: string; readonly reason: string; readonly usage?: SubagentUsageEntry }`.
   - In `parseRouterJson`, accept `route === "draw"` with the same non-empty trimmed `task` validation as `"worker"`.
   - In `runGroupRouter`, add:
     ```ts
     if (!input.mustAnswer && decision.route === "draw") {
       return { route: "speaker", reason: "draw_requires_mention", ...(usage ? { usage } : {}) };
     }
     ```
2. In `agents/group-router/system.md`:
   - Under `## 输出格式`, add: `- 派画师直出：{"route":"draw","task":"<完整画图要求>","reason":"<10字内原因>"}`
   - Under `## 路由原则`, add a dedicated `派 draw（仅限 mustAnswer=true 的 @ 拍）` rule covering 画图 / 改图 / 动图生成（原样保留用户画面意图、通道点名如本地/在线/Qwen/动图、比例、高清/快速及 `inbound/...` 参考图路径，不编造输入外事实），and remove `画图 / 改图与动图生成` from the `派 worker` capability list（clarifying that 沙盒跑脚本制图/数据图表 stays in `worker`）.
   - Keep `mustAnswer=true` protection updated: 只在 `speaker`、`worker` 与 `draw` 间选择，绝不 `ignore`.

- [ ] **Step 4: Run tests and prompt validation**

Run: `node --test test/group-router.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git1 add src/app/group-router.ts agents/group-router/system.md test/group-router.test.ts test/prompts.test.ts
git1 commit -m "feat(router): 新增 draw 直派路由分支与无 @ 硬闸"
```

---

### Task 2: 群聊协调器（`group-direct-round.ts`）接入画师独立单飞锁、热开关门禁与直派分支

**Depends on:** `Task 1`

**Files:**
- Modify: `src/app/group-direct-round.ts:1-386`
- Test: `test/group-direct-round.test.ts`

**Interfaces:**
- Consumes: `GroupRouterDecision` (with `route: "draw"`) from `src/app/group-router.ts`.
- Produces (exported from `src/app/group-direct-round.ts`):
  ```ts
  export interface GroupDirectDrawRequest {
    readonly chatKey: string;
    readonly task: string;
    readonly messages: readonly ChannelMessage[];
    /** 同拍可信前序消息切片（仅用于提取群友先发图、后 @ 改图的合法参考图，绝不用于洗白 task 文本）。 */
    readonly referenceMessages?: readonly ChannelMessage[];
    readonly lockAcquired: true;
    readonly bypass?: BypassPayload;
  }

  export interface GroupDirectDrawResult {
    readonly status: "ok" | "failed" | "aborted" | "busy";
    readonly delivered: readonly string[];
    readonly outcome?: SubagentOutcome;
    readonly error?: string;
  }
  ```
  - New optional fields on `GroupDirectCoordinatorDeps`:
    - `readonly dispatchDraw?: (req: GroupDirectDrawRequest) => Promise<GroupDirectDrawResult>;`
    - `readonly onDrawResult?: (chatKey: string, result: GroupDirectDrawResult, originMessages: readonly ChannelMessage[]) => Promise<void> | void;`
    - `readonly drawInFlightLocks?: Set<string> | (() => Set<string>);`
    - `readonly drawEnabled?: () => boolean;`
  - Extended `GroupBeatOutcome`:
    - `| { readonly route: "draw"; readonly reason: string; readonly task: string; readonly drawDone: Promise<void> }`

- [ ] **Step 1: Write failing tests in `test/group-direct-round.test.ts`**

Add tests pinning:
1. `route: "draw"` with `mustAnswer: false` falls back to `speaker` with `reason: "draw_requires_mention"` without invoking `dispatchDraw` (Review Focus #1).
2. `route: "draw"` with `mustAnswer: true` invokes `dispatchDraw` (merging `bypass` payloads from `actionable`), awaits `onDrawResult`, releases `drawInFlightLocks` in `finally`, and returns `{ route: "draw", task, reason, drawDone }`.
3. **Lock isolation & busy fail-open (Review Focus #2)**:
   - While `inFlightLocks` (Worker lock) is held for `chatKey`, a `route: "draw"` beat STILL succeeds and runs `dispatchDraw` concurrently;
   - While `drawInFlightLocks` is held for `chatKey`, a second `route: "draw"` beat fail-opens to `speaker` with `reason: "draw_lock_busy_fallback"`.
4. **Hot switch & unconfigured fail-open (Review Focus #3)**:
   - When `drawEnabled?.() === false` or `dispatchDraw` is undefined, `route: "draw"` fail-opens to `speaker` with `reason: "draw_disabled_fallback"` without acquiring `drawInFlightLocks`.
5. When `dispatchDraw` rejects, `onDrawResult` receives `{ status: "failed", delivered: [], error }` and `drawInFlightLocks` is released.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/group-direct-round.test.ts`
Expected: FAIL because `dispatchDraw` / `route: "draw"` branch does not exist yet.

- [ ] **Step 3: Implement `route: "draw"` handling in `src/app/group-direct-round.ts`**

1. Export `GroupDirectDrawRequest` and `GroupDirectDrawResult`; add optional `dispatchDraw`, `onDrawResult`, `drawInFlightLocks`, `drawEnabled` to `GroupDirectCoordinatorDeps`; extend `GroupBeatOutcome`.
2. Inside `createGroupDirectCoordinator`, maintain an internal `defaultDrawLocks = new Set<string>()` and helper `drawLocksOf()`.
3. In `handleGroupBeat`:
   - If `decision.route === "draw" && !mustAnswer`: fall back via `runSpeakerWithDrain(..., "draw_requires_mention", ...)`.
   - If `decision.route === "draw"`:
     - If `!deps.dispatchDraw || deps.drawEnabled?.() === false`: fall back via `runSpeakerWithDrain(..., "draw_disabled_fallback", ...)`.
     - Acquire lock on `drawLocksOf()` via `acquireWorkerLock(chatKey, drawLocks)`; if `!lockToken`, log and fall back via `runSpeakerWithDrain(..., "draw_lock_busy_fallback", ...)`.
     - Clear `pendingIgnored.delete(chatKey)`, compute `bypass = mergeBypassPayloads(...)`, launch `drawDone` async IIFE calling `dispatchDraw({ chatKey, task: decision.task, messages: actionable, referenceMessages: reference, lockAcquired: true, ...(bypass ? { bypass } : {}) })` → `onDrawResult` (with try/catch calling `onDrawResult` with `status: "failed"`, and `finally` calling `releaseWorkerLock(chatKey, drawLocks, lockToken)`).
     - Return `{ route: "draw", reason: decision.reason, task: decision.task, drawDone }`.

- [ ] **Step 4: Run tests**

Run: `node --test test/group-direct-round.test.ts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git1 add src/app/group-direct-round.ts test/group-direct-round.test.ts
git1 commit -m "feat(router): 群聊协调器接入画师独立单飞锁与热开关门禁"
```

---

### Task 3: 新增 `src/app/router-draw-dispatch.ts` 并在 `rounds.ts` / `runtime.ts` / `chatlog-replay.ts` 接线

**Depends on:** `Task 2`

**Files:**
- Create: `src/app/router-draw-dispatch.ts`
- Modify: `prompt/messages/subagents.jsonc`
- Modify: `src/app/rounds.ts:200-230,1280-1495`
- Modify: `src/app/runtime.ts:200-235`
- Modify: `scripts/itbed/chatlog-replay.ts:772-780`
- Create: `test/router-draw-dispatch.test.ts`
- Modify: `test/replay-chatlog-window.test.ts`

**Interfaces:**
- Consumes:
  - `runDrawSubagent`, `DRAW_SUBAGENT_KIND` from `src/subagents/draw/index.ts`
  - `loadAgentBundle`, `renderPromptMessage` from `src/prompt/index.ts`
  - `withSubagentMessages` from `src/tools/subagent-messages.ts`
  - `requesterLabelOf`, `AsyncJobCoordinator` from `src/app/async-jobs.ts`
  - `GroupDirectDrawRequest`, `GroupDirectDrawResult` from `src/app/group-direct-round.ts`
- Produces (exported from `src/app/router-draw-dispatch.ts`):
  ```ts
  export interface RouterDrawDispatchDeps {
    readonly toolDepsOf: () => ToolPackageDeps | undefined;
    readonly asyncJobsOf?: () => AsyncJobCoordinator | undefined;
    readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
    readonly messagesOf: () => Readonly<Record<string, string>>;
    readonly masters: Parameters<typeof isMasterUserOn>[0];
    readonly agentsRoot: string;
    readonly enqueueOutbox?: (item: Record<string, unknown>) => Promise<void> | void;
    readonly runDrawSubagent?: typeof runDrawSubagent;
    readonly log?: (message: string) => void;
  }

  export interface RouterDrawHandlers {
    readonly dispatchDraw: (req: GroupDirectDrawRequest) => Promise<GroupDirectDrawResult>;
    readonly onDrawResult: (
      chatKey: string,
      result: GroupDirectDrawResult,
      originMessages: readonly ChannelMessage[],
    ) => Promise<void>;
  }

  export function createRouterDrawHandlers(deps: RouterDrawDispatchDeps): RouterDrawHandlers;
  ```
- Exact message key in `prompt/messages/subagents.jsonc`:
  - Under `"worker_kernels"` (right next to `"worker_task_failed"`): `"draw_task_failed": "画图失败：{{error}}"`

- [ ] **Step 1: Write failing tests in `test/router-draw-dispatch.test.ts` and `test/replay-chatlog-window.test.ts`**

1. In `test/router-draw-dispatch.test.ts`, cover:
   - **静默开工 + 成功直发零回注 + 唯一 settle 用量入账**：`dispatchDraw` enqueues `AsyncJobCoordinator` with `kind: "draw"`, sends ZERO opening text to `enqueueOutbox`, invokes `runDrawSubagent` with `mode: "auto"`, `candidates` from `drawerChainOf`, `drawModelGuides`, `resolveDeliverConversationId`, and in `dispatchDraw`'s `finally` settles `handle` ONCE with the real `result.outcome` (including `usage`) and `"none"`, so Speaker gets zero injection while usage is recorded via `asyncJobs`.
   - **AsyncJob 撞槽 / 停机严禁绕过登记执行 (Critical #1)**：when `coordinator.enqueue` throws `AsyncJobBusyError`, `dispatchDraw` does NOT call `runDrawSubagent` and returns `{ status: "busy", delivered: [], error }`, and `onDrawResult` sends a single `draw_task_failed` receipt; when `coordinator.enqueue` throws `AsyncJobsStoppedError`, `dispatchDraw` returns `{ status: "aborted", delivered: [], error: "stopped" }` and `onDrawResult` sends ZERO outbox messages.
   - **参考图（含 `ChannelImage.ref` 与 `referenceMessages`）+ `bypass` + 截断清洗 `contextEnvelope` (Critical #3 & Suggestion #2)**：extracts and deduplicates refs (capped at 6) from `actionable` (`msg.images` handling both `string` and `{ ref: string }`, `msg.quoted.images`, `IMAGE_REF_PATTERN` in `msg.text`) AND `req.referenceMessages` (so “先发图、下一条单独 `@` 改刚才那张” passes `allowedRefs` whitelist), never harvests untrusted refs from `req.task`, preserves `req.bypass` (`pos:`/`neg:`) into `snapshot.bypass`, and builds a length-capped (≤400 chars) + control-tag-neutralized `contextEnvelope` when quoted text exists.
   - **失败 `@` 发起人回执 & outbox 异常不重入/不漏槽 (Critical #2 & Suggestion #4)**：when `drawerChainOf` returns `[]` or `runDrawSubagent` returns `failure` (non-abort), `onDrawResult` enqueues a single text message via `enqueueOutbox` using `draw_task_failed` with `mentions: [senderId]` and WITHOUT `recordTranscript`; if `enqueueOutbox` itself throws, `onDrawResult` catches and logs without throwing (preventing `group-direct-round` catch re-entry / double receipt) while `handle` was already settled in `dispatchDraw`'s `finally`.
   - **停机/取消中止静默 & 同 `jobId` 提交超时防重 (Review Focus #3/#5 & Suggestion #1)**：when `result.status === "aborted"`, `onDrawResult` sends ZERO outbox messages; integration test verifying that after a single local draw submission times out (`onSubmitted` fired), a second draw attempt under the same `jobId` is blocked without issuing a second POST.
2. In `test/replay-chatlog-window.test.ts`, add assertions that `isChatStyleBeatRun({ status: "router_draw" }) === false` and `isChatStyleSpokenBeatRun({ status: "router_draw" }) === false` (Review Focus #5).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/router-draw-dispatch.test.ts test/replay-chatlog-window.test.ts`
Expected: FAIL (`router-draw-dispatch.ts` missing; `isChatStyleBeatRun` returns `true` for `"router_draw"`).

- [ ] **Step 3: Implement `src/app/router-draw-dispatch.ts`, add `draw_task_failed`, and wire `rounds.ts` / `runtime.ts` / `chatlog-replay.ts`**

1. Add `"draw_task_failed": "画图失败：{{error}}"` to `prompt/messages/subagents.jsonc`.
2. Create `src/app/router-draw-dispatch.ts`:
   - `extractDrawRefs(actionable, reference, maxRefs = 6)` collects unique refs (actionable first, then newest-first from trusted `reference`, capped at `maxRefs`): handles `msg.images` elements as `typeof img === "string" ? img : img.ref`, `msg.quoted?.images`, and `IMAGE_REF_PATTERN` matches in `msg.text` (never parses `req.task`).
   - `buildDrawContextEnvelope(origin)`: if `origin?.quoted?.text` is non-empty, truncates to ≤400 code points and neutralizes control tags before passing as `contextEnvelope`.
   - `dispatchDraw(req)` (**sole owner of `handle.settle`**):
     - Reads `toolDeps = deps.toolDepsOf()`; if missing or `!toolDeps.deliverOutbound || !toolDeps.models`, returns `{ status: "failed", delivered: [], error: "draw_host_unavailable" }`.
     - Resolves `conv = await deps.conversationFor(req.chatKey)`, `candidates = toolDeps.drawerChainOf?.(String(conv.id)) ?? []`; if `candidates.length === 0`, returns `{ status: "failed", delivered: [], error: "draw_dispatch_no_model" }`.
     - If `coordinator = deps.asyncJobsOf?.()` is present, calls `coordinator.enqueue({ chatKey: req.chatKey, kind: DRAW_SUBAGENT_KIND, brief: req.task.slice(0, 60), originMsgId, requester, requesterUserId })`. **Never bypass on error**: catch `AsyncJobBusyError` → return `{ status: "busy", delivered: [], error: err.reason }`; catch `AsyncJobsStoppedError` → return `{ status: "aborted", delivered: [], error: "stopped" }`.
     - Inside `try { ... } finally { await handle?.settle(settledOutcome, "none"); }`:
       - Calls `runDrawSubagent` with `conversationId: String(conv.id)`, `resolveDeliverConversationId`, `jobId: handle?.jobId ?? ...`, `prompt: req.task`, `mode: "auto"`, `refs: extractDrawRefs(req.messages, req.referenceMessages)`, `snapshot: { bypass: req.bypass, trigger: undefined }`, `signal: handle?.signal ?? new AbortController().signal`, `deps: withSubagentMessages(toolDeps)`, `deliverOutbound: toolDeps.deliverOutbound`, `systemPrompt` & `specs` from `loadAgentBundle(deps.agentsRoot, "draw")`, `models: toolDeps.models`, `circuit: toolDeps.modelCircuit`, `candidates`, `drawModelGuides: toolDeps.prompts.drawModelGuides`, and optional `contextEnvelope`.
       - Captures real `result.outcome` (with full `usage`) for `finally` settle; if `runDrawSubagent` throws unexpectedly, synthesizes a failed `SubagentOutcome` so `finally` always releases the slot cleanly.
       - Logs concise completion summary (`draw <jobId> <status> delivered=<n> ms=<ms>`).
       - Returns `{ status, delivered: result.delivered, outcome: result.outcome, ...(error ? { error } : {}) }`.
   - `onDrawResult(chatKey, result, originMessages)`:
     - Only when `result.status === "failed" || result.status === "busy"` (never on `"ok"` or `"aborted"`), wraps `deps.enqueueOutbox` in `try/catch` (logging on outbox error without re-throwing) to send `renderPromptMessage(deps.messagesOf(), "draw_task_failed", { error: result.error ?? "draw_failed" })` with `mentions: [senderId]` (if numeric) and without `recordTranscript`.
3. In `src/app/rounds.ts`:
   - Extend `RoundEngineDeps` with optional `drawEnabledOf?: () => boolean` and `agentsRoot?: string` (reuse existing `getFish().toolDeps`, `workerHostOf()?.enqueueOutbox`, `asyncJobsOf`, `conversationFor`, `masters`).
   - Create `drawInFlightLocks = new Set<string>()` and `routerDrawHandlers = createRouterDrawHandlers(...)`.
   - Pass `drawInFlightLocks`, `drawEnabled: () => drawEnabledOf?.() !== false`, `...routerDrawHandlers` into `createGroupDirectCoordinator`.
   - In `flushBurst` and `submitShardRound`, handle `outcome.route === "draw"` by recording `status: "router_draw"` in `lastOutcomeByChat` (mirroring `router_worker`).
4. In `src/app/runtime.ts`:
   - Pass `drawEnabledOf: () => state.fishConfig().config.drawEnabled !== false` into `createRoundEngine`.
5. In `scripts/itbed/chatlog-replay.ts`:
   - Update `isChatStyleBeatRun`: `return run.status !== "router_worker" && run.status !== "router_draw";`

- [ ] **Step 4: Run tests, typecheck, and prompt validation**

Run: `node --test test/router-draw-dispatch.test.ts test/replay-chatlog-window.test.ts test/round-guard.test.ts && npm run prompts && npm run typecheck`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git1 add src/app/router-draw-dispatch.ts prompt/messages/subagents.jsonc src/app/rounds.ts src/app/runtime.ts scripts/itbed/chatlog-replay.ts test/router-draw-dispatch.test.ts test/replay-chatlog-window.test.ts
git1 commit -m "feat(router): 实现群聊 Router 直派画师模块并接入轮引擎"
```

---

### Task 4: 从全能 Worker 彻底摘除 `generate_image` 与 `blackbox-draw`

**Depends on:** `Task 3`

**Files:**
- Modify: `agents/worker/tools.json`
- Modify: `agents/worker/system.md`
- Delete: `src/worker/blackbox-draw.ts`
- Modify: `src/worker/guides.ts:38-48`
- Modify: `src/worker/tools.ts`
- Modify: `src/worker/policy.ts`
- Modify: `src/app/worker-wiring-tools.ts`
- Modify: `src/app/worker-wiring-runtime.ts`
- Modify: `src/fish/tool-surface.ts:185-195`
- Modify: `prompt/messages/subagents.jsonc` (remove unused `worker_draw_delivered`)
- Test: `test/worker-wiring-tools.test.ts`, `test/worker-tool-specs.test.ts`, `test/worker-tools.test.ts`, `test/worker-combo-e2e.test.ts`, `test/async-subagents-e2e.test.ts`, `test/subagent-draw.test.ts`, `test/chat-draw-fast-path.test.ts`, `test/chat-draw-integration.test.ts`

**Interfaces:**
- `resolveWorkerPolicy`:
  - Friend private with `chatDrawEnabled: true` → unchanged (`chatDrawFastOnly: true, draw: true`).
  - All normal Worker turns (group / master private) → `draw: false`.
- `agents/worker/tools.json`: `generate_image` removed (no longer in Worker tool surface).
- `ProductionWorkerToolsetDeps`: `runDraw` removed.
- `BuildWorkerToolsetInput`: `drawTool` removed.
- Keep `ExecuteWorkerTurnInput.drawScopeId` optional or intact for zero churn in unrelated host/direct-isolation tests; keep `drawDeliveredPaths` in `media-delivery.ts` / `send-file.ts` / `dispatch/tool.ts` for existing media dedup.

- [ ] **Step 1: Update tests to assert Worker no longer exposes `generate_image`**

1. In `test/worker-wiring-tools.test.ts`: assert production Worker toolset NEVER contains `generate_image` (even when `drawEnabled` is true).
2. In `test/worker-tool-specs.test.ts` & `test/worker-tools.test.ts`: remove `createBlackboxDrawTool` / `generate_image` assertions; assert `loadWorkerToolSpecs()` does NOT contain `"generate_image"`.
3. In `test/worker-combo-e2e.test.ts`, `test/async-subagents-e2e.test.ts`, `test/subagent-draw.test.ts`: remove or migrate any assertions that mounted `createBlackboxDrawTool` on Worker (keeping all `runDrawSubagent` and `execLocalDrawKernel` `isDrawScopeUncertain` tests intact!).

- [ ] **Step 2: Run affected tests to verify the new assertions fail before removal**

Run: `node --test test/worker-wiring-tools.test.ts test/worker-tool-specs.test.ts test/worker-tools.test.ts`
Expected: FAIL because `generate_image` is still present in `agents/worker/tools.json` and `worker-wiring-tools.ts`.

- [ ] **Step 3: Remove `generate_image` & `blackbox-draw.ts` cleanly**

1. Remove `generate_image` entry from `agents/worker/tools.json`.
2. Update `agents/worker/system.md`: remove `generate_image` from rule 6 and remove the draw-retry sentence from rule 10 (keep the general tool error retry rule intact).
3. Delete `src/worker/blackbox-draw.ts`; in `src/worker/guides.ts:43`, remove the `topic === "draw" || topic === "draw_remote" || topic === "generate_image"` branch; in `src/fish/tool-surface.ts:188`, update the comment on `drawerChainOf` to reference Router direct draw dispatch.
4. In `src/worker/policy.ts`: set `draw: false` for the normal Worker return branch (leave `isFriendPrivate && chatDrawEnabled` branch untouched with `draw: true, chatDrawFastOnly: true`).
5. In `src/worker/tools.ts`: remove `drawTool?: SubagentTool` from `BuildWorkerToolsetInput` and remove `if (input.policy.draw && input.drawTool) add(input.drawTool);`.
6. In `src/app/worker-wiring-tools.ts`: remove `createBlackboxDrawTool` import, `runDraw` from `ProductionWorkerToolsetDeps`, and block `4. 黑盒 generate_image` (pass empty `drawDeliveredPaths` set so `send-file` / `host` types stay compatible).
7. In `src/app/worker-wiring-runtime.ts`: remove `createWorkerDrawRunner` and its `runDraw` wiring in `createRuntimeToolsetDeps` (clean unused imports like `runDrawSubagent` / `loadAgentBundle` / `ModelCircuitBreaker` / `SubagentOutcome`).
8. Remove unused `"worker_draw_delivered"` from `prompt/messages/subagents.jsonc`.

- [ ] **Step 4: Run all affected Worker, Draw, Chat-Draw, and Prompt tests**

Run: `node --test test/worker-wiring-tools.test.ts test/worker-tool-specs.test.ts test/worker-tools.test.ts test/worker-combo-e2e.test.ts test/async-subagents-e2e.test.ts test/subagent-draw.test.ts test/chat-draw-fast-path.test.ts test/chat-draw-integration.test.ts test/tools.test.ts test/no-embedded-prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git1 add -A agents/worker/ src/worker/ src/app/worker-wiring-tools.ts src/app/worker-wiring-runtime.ts src/fish/tool-surface.ts prompt/messages/subagents.jsonc test/
git1 commit -m "refactor(worker): 从全能 Worker 彻底摘除 generate_image 与黑盒画图"
```

---

### Task 5: 同步 Router 离线评测集、文档与全量门禁验收

**Depends on:** `Task 4`

**Files:**
- Modify: `scripts/router-eval.ts`
- Modify: `scripts/itbed/datasets/router-golden.jsonl`
- Modify: `test/router-eval.test.ts`
- Modify: `AGENTS.md`

**Interfaces:**
- `ROUTES = ["ignore", "speaker", "worker", "draw"] as const` in `scripts/router-eval.ts`
- `router-golden.jsonl`: 4 `worker_draw` samples (`cal-10`, `cal-11`, `hol-10`, `hol-11`) set `"expectedRoute": "draw"`.
- `router-eval.ts`: confusion matrix covers 4×4 (`ignore`/`speaker`/`worker`/`draw`), handoff fidelity checks `taskMustMatch` for both `worker` AND `draw` routes, hard-gate violation checks reject both `worker` and `draw` on `mustAnswer === false` beats.

- [ ] **Step 1: Update `test/router-eval.test.ts` for 4-route Router (`draw`)**

Update `ROUTES` in `test/router-eval.test.ts` to include `"draw"`, assert `expectedRoute === "draw"` requires `mustAnswer === true`, assert `negative_no_mention` expects neither `"worker"` nor `"draw"`, and add a test verifying `draw` handoff fidelity + hard-gate check.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/router-eval.test.ts`
Expected: FAIL before `scripts/router-eval.ts` and `router-golden.jsonl` are updated.

- [ ] **Step 3: Update `scripts/router-eval.ts`, `scripts/itbed/datasets/router-golden.jsonl`, and `AGENTS.md`**

1. In `scripts/router-eval.ts`:
   - Extend `ROUTES` to `["ignore", "speaker", "worker", "draw"] as const`.
   - Update `confusionMatrixOf`, `mockDecisionOf`, `checkTaskFidelity` invocation (run fidelity check when `actual === "worker" || actual === "draw"`), and hard-gate violation checks (`!sample.mustAnswer && (actual === "worker" || actual === "draw")`).
2. In `scripts/itbed/datasets/router-golden.jsonl`:
   - Change `"expectedRoute":"worker"` → `"expectedRoute":"draw"` on the 4 `worker_draw` rows (`cal-10`, `cal-11`, `hol-10`, `hol-11`).
3. In `AGENTS.md`:
   - Update the group chat routing summary to reflect `薄 Router → Speaker / Draw / Worker`（群聊画图由 Router 直派画师子代理，不再挂在 Worker 下），keeping `AGENTS.md` strictly ≤ 12 KB.

- [ ] **Step 4: Run full verification gate**

Run: `npm run typecheck && npm run prompts && npm run verify:fast && npm test`
Expected: ALL PASS (0 failures, `verify:harness` / LOC ratchet / AST literal-guard / `router-eval --mock` all green).

- [ ] **Step 5: Commit**

```bash
git1 add scripts/router-eval.ts scripts/itbed/datasets/router-golden.jsonl test/router-eval.test.ts AGENTS.md
git1 commit -m "test(router): 同步 draw 路由评测集并更新架构文档"
```

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker heavy` (`Kimi-K3.1-Pro`, read-only, task `e4c074f0-b5fd-4dbf-9258-1efac577e7a0`)
- **Resolved Findings:**
  - **Critical #1 (`AsyncJob` 撞槽/停机绕过登记):** 已禁止无 `handle` 执行；`enqueue` 抛 `AsyncJobBusyError` 返回 `busy` 并回执、抛 `AsyncJobsStoppedError` 返回 `aborted` 静默，绝不新建孤立 `AbortController` 绕过单飞与停机控制。
  - **Critical #2 (结算接口丢真实 `outcome`/`usage` & 双重/漏结算):** `dispatchDraw` 独占 `handle.settle(realOutcome, "none")`（放 `finally`），`GroupDirectDrawResult` 附带 `outcome?: SubagentOutcome`，`onDrawResult` 纯负责出站回执并内部吞掉 outbox 异常防重入。
  - **Critical #3 (`refs` 漏前序 `recentContext` 且 `msg.images` 是对象):** `GroupDirectDrawRequest` 增 `referenceMessages`，`extractDrawRefs` 显式兼容 `ChannelImage.ref` 并按优先级从可信 `actionable` + `reference` 去重提取（限 6 张，绝不从 Router 生成的 `task` 文本反洗白名单）。
  - **Suggestions #1–#4 & Minors:** 已补同 `jobId` 超时防重集成测试、`contextEnvelope` 截断清洗测试、`router_draw` 闲聊统计测试，以及 `src/worker/guides.ts:43`、`src/fish/tool-surface.ts:188`、`test/prompts.test.ts:1155` 残留清理。
- **Unresolved Findings:** 无。
