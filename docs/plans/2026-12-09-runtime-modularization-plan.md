# `src/app/runtime.ts` 模块化重构（业务模块归位 + `RuntimeModule` 注册机制）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将 2995 行的 `src/app/runtime.ts` 按业务域散回各功能目录，并引入轻量的 `RuntimeModule` 注册机制管理跨模块生命周期、Fish 装配片段与轮前增强，使 `src/app/` 只保留进程内核、轮次引擎与薄装配门面（`runtime.ts` ≤ 220 行），且对外导出与 `src/index.ts` 行为契约 100% 不变。

**Architecture:** 在 `src/app/module.ts` 建立强类型 `RuntimeModule` 注册器（类似 `src/harness.ts` 的 `.install(...)` 风格），将 `slang`、`news`、`weekly`、`memory/approval`、`channel/inbound` 各自以无加载期副作用的工厂函数迁回所属业务目录；`src/app/state.ts` 收口跨模块共享状态，消除环依赖；`src/app/runtime.ts` 退化为实例化与注册编排的薄门面，继续向 `src/index.ts` 和外部脚本提供兼容导出。

**Tech Stack:** TypeScript (ESM, Node native TS strip / `tsx`), `node:test` + `node:assert/strict`, `@earendil-works/pi-durable`, `@earendil-works/chord`.

**Spec:** 本次重构由架构讨论直接立项，核心设计决策与约束已内联在本计划的 Global Constraints、File Structure 与各 Task Interfaces 中。

## Global Constraints

- **入口注册不变量**：`src/index.ts` 保持 ≤ 120 行、零控制流、`app.use(...)` 6 段中间件顺序严格为 `["normalizeInbound","commandsStage","gateStage","newsFreezeStage","groupWindowStage","privateChatStage"]`（由 `test/index-registration.test.ts` 守卫）。
- **停机顺序不变量**：`停新闻 → 停热梗 → 停开窗 → 冲刷 → 断连接 → 关库` 顺序不可改变；`drainOnStop` 必须先 `drawRemoteAbort.abort()` 再 `fish.drain()`。
- **向后兼容导出面**：`src/index.ts` 导入的 24 个符号，以及 `tryOpenSlangStore`、`isAuthorizedChatSource`、`runtimeFish`、`newsFreezes`、`conversationBusy` 必须继续从 `src/app/runtime.ts` 导出。
- **模块加载期零新增副作用**：所有新迁出的业务模块文件（`src/slang/runtime.ts`、`src/external/news-runtime.ts`、`src/records/weekly.ts`、`src/memory/approval.ts`、`src/channel/inbound.ts`）顶层只导纯函数/工厂/类型，**禁止在 import 期创建定时器、打开 SQLite、新建网络客户端或写文件系统**。
- **机械命令与安全红线**：`src/commands/` 权限闸顺序与懒 getter 注入契约不变；`IMAGE_REF_PATTERN` 统一复用 `src/qq/round-images.ts`，不再维护多份拷贝。
- **测试与校验**：每完成一个 Task 必须跑 `npm test && npx tsc --noEmit` 全绿后提交；最后一个 Task 额外跑 `npm run prompts`；提交信息遵循 `type(scope): 中文祈使句` 且无 AI 署名。

## Review Focus

1. **模块 `fishOptions` 合并冲突**：若两个 `RuntimeModule` 同时贡献同一个 `FishOptions` key，静默覆盖会导致工具或回调莫名失效；注册器在合并时必须检测重名 key 并抛错（Task 1 覆盖）。
2. **`enrichRound` 异常隔离**：某个模块（如 `slang` 库损坏或异常）在 `enrichRound` 阶段抛错时，不能打断主聊天轮次提交；注册器或调用方必须捕获并打告警后继续（Task 1、Task 6 覆盖）。
3. **停机部分失败不短路**：`stopAll()` / 独立模块 `onStop()` 某一步抛错时，其余模块仍须继续收尾（Task 1 覆盖）。
4. **源码切片测试迁后防误过**：10 个源码切片测试改路径后，正向断言与反向防回流断言必须指向真实拥有该代码的新文件，不得因指向空壳 `runtime.ts` 而让反向断言虚绿（Task 5、Task 6、Task 7、Task 8 逐项核对）。
5. **跨平台隔离与懒初始化顺序**：`bootRuntime()` 执行前访问 `fish` 必须显式报错而非静默 `undefined`；`commandsStage` 懒装配不得在模块加载期触发 TDZ（Task 1、Task 5、Task 7 覆盖）。

---

## File Structure

### 新建文件（按归属目录）
| 文件 | 归属 | 职责 |
|---|---|---|
| `src/app/module.ts` | `src/app` | `RuntimeModule` 接口与 `createRuntimeRegistry()`（注册、去重、合并 `fishOptions`、编排 `beforeOpenFish`/`afterOpenFish`/`enrichRound`/`start`/`stop`） |
| `src/app/state.ts` | `src/app` | 进程级共享状态、基础配置与出站补发（env 快照、`fishConfig`、`masters`、`groupsByPlatform`、`qqGroupAllowed`/`engageChatKeys`/`engageNextOf`、`models`、`registry`、`onebot`、`chatKeys`/`mappingKeys`/`conversations`/`inFlight`/`compactQueue`/`usage`/`chatlog`/`sentStore`/`fish` 容器、`recent`/`recentBySender`/`rawMemoryText`/`memoryTextOf`/`nameToQq`/`watchedByChat`/`applyWatched`/`inlineVisionOn`/`workingTextOf`/`drawStageTextOf`/`drawRemoteAbort`、`isAuthorizedChatSource`、`conversationDrainable`/`drainableConversationIds`/`drainLoop`） |
| `src/app/sessions.ts` | `src/app` | 会话解析（`masterIdOf`/`profileFor`/`chatKeyFor`/`personaOfChatKey`/`conversationFor`/`sendBusyReplies`） |
| `src/memory/approval.ts` | `src/memory` | `createMemoryPublicizer(deps)`（`publicizePendingForApproval` AI 脱敏逻辑归位） |
| `src/records/weekly.ts` | `src/records` | `createWeeklyModule(deps)`（周报定时器 + 媒体过期清理定时器，实现 `RuntimeModule`） |
| `src/slang/runtime.ts` | `src/slang` | `tryOpenSlangStore` + `createSlangModule(deps)`（slang 状态、预匹配、ETL 调度、embed 用量记账，实现 `RuntimeModule`） |
| `src/external/news-runtime.ts` | `src/external` | `NewsDeadlineError` + `createNewsModule(deps)`（`newsFreezes`、`prepareNewsFromTool`、`installNewsJob`、冻结辅助、`newsScheduler`，实现 `RuntimeModule`） |
| `src/app/emit.ts` | `src/app` | `createEmit(deps)` + `createReact(deps)`（发送链、幂等、记账、`ChannelSendFailure` 约定） |
| `src/app/boot.ts` | `src/app` | `createBootRuntime(deps)`（双实例护栏、执行模块 `beforeOpenFish`、合并模块 `fishOptions`、调用 `openFish`、执行 `afterOpenFish`、装载特别关注） |
| `src/app/rounds.ts` | `src/app` | 轮次引擎：`createRoundEngine(deps)`（`submitRound`/`flushBurst`/`submitShardRound`/`submitBrowseOpportunity`/`compactWithGuard` + 轮级六件套 + `lastSeenByModel`） |
| `src/channel/inbound.ts` | `src/channel` | 入站消息链工厂：`createInboundPipeline(deps)`（6 段 stage + `recent`/`recentBySender`/`debouncer`/`handleCommand` 懒装配 + `listenMessages`） |
| `src/app/lifecycle.ts` | `src/app` | `createLifecycle(deps)`（`connectAdapters`/`restoreSessions`/`printBanner`/`drainOnStop`/`closeAdapters`/`closeFish`/`installSignals`） |

### 精简/修改的既有文件
- `src/app/runtime.ts`：逐步收缩为 ~150–200 行的组装门面与兼容 re-export。
- `src/qq/round-images.ts` & `src/commands/meta.ts`：统一复用 `IMAGE_REF_PATTERN`。
- 11 个源码切片测试（原 10 个 + `test/draw-tool.test.ts:655`）：随对应 Task 同步把 `readFileSync` 路径迁移到目标模块，并在新模块补充行为单测。

---

### Task 1: 建立 `RuntimeModule` 注册器、共享状态底座与会话解析

**Depends on:** `none`

**Files:**
- Create: `src/app/module.ts`
- Create: `src/app/state.ts`
- Create: `src/app/sessions.ts`
- Modify: `src/qq/round-images.ts`（确保 `IMAGE_REF_PATTERN` 导出）
- Modify: `src/commands/meta.ts:1-15`（改从 `../qq/round-images.ts` 导入 `IMAGE_REF_PATTERN`）
- Modify: `src/app/runtime.ts`（删除死函数 `enabledPlatforms()`，委托会话解析到 `sessions.ts`，接入 `createRuntimeRegistry()`，保留导出面）
- Modify: `test/platform-isolation-fixes.test.ts:45,161-162,276-281`（`drainLoop→drainableConversationIds` 与 `masters` 切片路径迁至 `src/app/state.ts`；第 283 行 `hasAnyMaster` 暂留 `runtime.ts` 至 Task 8）
- Modify: `test/multiplatform-concurrent.test.ts:738-742`（`isAuthorizedChatSource` 切片路径迁至 `src/app/state.ts`）
- Test: `test/runtime-module.test.ts`

**Interfaces:**
- Produces (`src/app/module.ts`):
  ```ts
  export interface RoundEnrichInput {
    kind: "burst" | "shard";
    chatKey: string;
    texts: readonly (string | undefined)[];
  }
  export interface RuntimeModule {
    readonly name: string;
    beforeOpenFish?: () => Promise<void> | void;
    fishOptions?: () => Partial<FishOptions>;
    afterOpenFish?: () => Promise<void> | void;
    enrichRound?: (input: RoundEnrichInput) => Promise<string | undefined> | string | undefined;
    onStart?: () => Promise<void> | void;
    onStop?: () => Promise<void> | void;
  }
  export interface RuntimeRegistry {
    register(mod: RuntimeModule): RuntimeRegistry;
    get<T extends RuntimeModule = RuntimeModule>(name: string): T | undefined;
    collectFishOptions(base: FishOptions): FishOptions;
    runBeforeOpenFish(): Promise<void>;
    runAfterOpenFish(): Promise<void>;
    runEnrichRound(input: RoundEnrichInput): Promise<string[]>;
    startAll(): Promise<void>;
    stopAll(): Promise<void>;
  }
  export function createRuntimeRegistry(warn?: (msg: string) => void): RuntimeRegistry;
  ```
- Produces (`src/app/sessions.ts`):
  `createSessionResolver(deps)` 返回 `{ masterIdOf, profileFor, chatKeyFor, personaOfChatKey, conversationFor, sendBusyReplies }`。

- [ ] **Step 1: Write failing tests for `createRuntimeRegistry`**

在 `test/runtime-module.test.ts` 编写单测覆盖：
1. 重名 `register` 抛错；
2. `collectFishOptions(base)` 合并多模块字段，遇到与 `base` 或其他模块重复的 key 时抛错（Review Focus #1）；
3. `runEnrichRound` 按注册顺序收集非空提示，某个模块抛错时打 `warn` 并跳过，不中断其余模块（Review Focus #2）；
4. `startAll()` 正序执行，`stopAll()` 逆序执行；某个 `onStop` 抛错时其余模块仍继续执行（Review Focus #3）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/runtime-module.test.ts`
Expected: FAIL (`Cannot find module '../src/app/module.ts'`)

- [ ] **Step 3: Implement `src/app/module.ts`**

实现 `createRuntimeRegistry` 与相关类型定义，严格零副作用、无外部业务 import（仅 `import type { FishOptions } from "../harness.ts"`）。

- [ ] **Step 4: Run module registry test to verify it passes**

Run: `node --test test/runtime-module.test.ts`
Expected: PASS

- [ ] **Step 5: Extract `src/app/state.ts` and `src/app/sessions.ts`, clean up `enabledPlatforms` & `IMAGE_REF_PATTERN`**

1. 将 `runtime.ts` 中的基础配置、模型加载、平台层（`onebot`/`registry`/`chatlog`/`usage`/`sentStore`）、`isAuthorizedChatSource`、出站补发（`conversationDrainable`/`drainableConversationIds`/`drainLoop`，避免与 `lifecycle.ts` 形成环依赖）、以及跨模块共享可变状态（`fish` 的 `getFish()`/`setFish()`/`hasFish()`，`getFish()` 未初始化时抛明确错误，覆盖 Review Focus #5；以及 `recent`/`recentBySender`/`rawMemoryText`/`memoryTextOf`/`nameToQq`/`watchedByChat`/`applyWatched`/`inlineVisionOn`/`workingTextOf`/`drawStageTextOf`/`drawRemoteAbort`/`qqGroupAllowed`/`engageChatKeys`/`engageNextOf`，切断后续 `rounds ↔ inbound` 双向耦合）收敛到 `src/app/state.ts`；
2. 将 `masterIdOf`/`profileFor`/`chatKeyFor`/`personaOfChatKey`/`conversationFor`/`sendBusyReplies` 迁至 `src/app/sessions.ts` 的 `createSessionResolver(deps)`；
3. 删除 `enabledPlatforms()` 死代码；`src/commands/meta.ts` 和 `src/app/runtime.ts` 统一从 `src/qq/round-images.ts` 导入 `IMAGE_REF_PATTERN`；
4. 在 `src/app/runtime.ts` 中实例化 `runtimeRegistry = createRuntimeRegistry()` 并保留所有既有导出；
5. 同步更新 `test/platform-isolation-fixes.test.ts:161-162,276-281` 和 `test/multiplatform-concurrent.test.ts:738-742` 的读取路径为 `src/app/state.ts`（保留 `masters` 与 `groupsByPlatform` 及注释的相对顺序，不提前动第 283 行 `hasAnyMaster`）。

- [ ] **Step 6: Run full test suite & typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: 全量 PASS 且 0 类型错误

- [ ] **Step 7: Commit**

```bash
git1 add src/app/module.ts src/app/state.ts src/app/sessions.ts src/app/runtime.ts src/qq/round-images.ts src/commands/meta.ts test/runtime-module.test.ts test/platform-isolation-fixes.test.ts test/multiplatform-concurrent.test.ts
git1 commit -m "refactor(app): 建立 RuntimeModule 注册器与共享状态底座"
```

---

### Task 2: 迁出记忆公共化与周报/媒体清理模块

**Depends on:** `Task 1`

**Files:**
- Create: `src/memory/approval.ts`
- Create: `src/records/weekly.ts`
- Modify: `src/app/runtime.ts`（移除 `publicizePendingForApproval`、`startWeekly` 与媒体清理定时器；注册 `weeklyModule`，`startEngage`/`stopEngage` 委托调用 `weeklyModule.onStart`/`onStop` + `engageNext`）
- Modify: `test/runtime-hardening.test.ts:322-355`（将 `weeklyStatsAsync(` 和 `cleanupExpiredMedia(` 的正向断言指向 `src/records/weekly.ts`）
- Test: `test/weekly-module.test.ts`

**Interfaces:**
- Consumes: `RuntimeModule` (`src/app/module.ts`)
- Produces (`src/memory/approval.ts`):
  ```ts
  export interface MemoryPublicizerDeps {
    getFish: () => Pick<Fish, "pendingMemories" | "prompts">;
    models: Pick<FishModels, "getModel" | "streamSimple">;
    mainModel: ModelRef;
  }
  export function createMemoryPublicizer(deps: MemoryPublicizerDeps): (
    selector: string,
  ) => Promise<{ status: "ok"; preparation: MemoryApprovalPreparation } | { status: "missing" | "failed" }>;
  ```
- Produces (`src/records/weekly.ts`):
  ```ts
  export interface WeeklyModuleDeps {
    homeDir: string;
    mediaRoot: string;
    masters: MasterMap;
    getWeeklyGroupId: () => string | undefined;
    getFish: () => Pick<Fish, "group" | "enqueue">;
    drainLoop: () => Promise<void>;
    now?: () => number;
  }
  export function createWeeklyModule(deps: WeeklyModuleDeps): RuntimeModule;
  ```

- [ ] **Step 1: Write failing tests in `test/weekly-module.test.ts`**

测试 `createWeeklyModule(mockDeps)`：
1. 模块 import 无副作用（不创建定时器）；
2. `onStart()` 启动周报检查与媒体清理定时器，`onStop()` 幂等清空且不泄漏定时器。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/weekly-module.test.ts`
Expected: FAIL (`Cannot find module '../src/records/weekly.ts'`)

- [ ] **Step 3: Implement `src/memory/approval.ts` and `src/records/weekly.ts`**

1. 将 `runtime.ts:1806-1847` 的 `publicizePendingForApproval` 迁入 `src/memory/approval.ts` 的 `createMemoryPublicizer(deps)`；
2. 将 `runtime.ts:2111-2170` 与 `startEngage`/`stopEngage` 中的 `weeklyTimer`/`mediaCleanupTimer` 迁入 `src/records/weekly.ts` 的 `createWeeklyModule(deps)`（`name: "weekly"`）；
3. 在 `src/app/runtime.ts` 注册 `weeklyModule`，`startEngage()` / `stopEngage()` 保持导出并委托 `weeklyModule.onStart?.()` / `weeklyModule.onStop?.()` + `engageNext`；
4. 同步迁移 `test/runtime-hardening.test.ts` 中对 `weeklyStatsAsync(` 和 `cleanupExpiredMedia(` 的源码检查路径至 `src/records/weekly.ts`。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/memory/approval.ts src/records/weekly.ts src/app/runtime.ts test/weekly-module.test.ts test/runtime-hardening.test.ts
git1 commit -m "refactor(records): 迁出周报定时模块与记忆公共化脱敏"
```

---

### Task 3: 迁出热梗百科子系统（`src/slang/runtime.ts`）

**Depends on:** `Task 1`

**Files:**
- Create: `src/slang/runtime.ts`
- Modify: `src/app/runtime.ts`（删除全部 11 个 `slang*` 变量、`tryOpenSlangStore`、`slangPreMatchHint`、`extractSlangJson`、`startSlang`/`stopSlang`；改为注册 `slangModule` 并 re-export `tryOpenSlangStore`、委托导出 `startSlang`/`stopSlang`；将 `appendMemeEmbedUsage`/`appendMemoryEmbedUsage` 收口到 `state.ts` 或 `boot.ts`）
- Test: `test/slang-runtime.test.ts`（新增对 `createSlangModule(mockDeps)` 的无副作用行为单测；保留对 `runtime.ts` 导出 `tryOpenSlangStore` 的兼容性断言）

**Interfaces:**
- Consumes: `RuntimeModule`, `RoundEnrichInput` (`src/app/module.ts`)
- Produces (`src/slang/runtime.ts`):
  ```ts
  export function tryOpenSlangStore(dbPath: string, warn?: (message: string) => void): SlangStore | undefined;
  export interface SlangModule extends RuntimeModule {
    preMatchHint(texts: readonly (string | undefined)[]): string | undefined;
  }
  export function createSlangModule(deps: SlangModuleDeps): SlangModule;
  ```
  - `beforeOpenFish()`: 容错打开 `SlangStore`、初始化 `SlangPreMatcher` / `SlangEmbedder` / `SlangFeedbackTracker`；
  - `fishOptions()`: 返回 `{ slangEnabled, slangLookup, onSlangLookupGap, onSearchSuccess }`；
  - `enrichRound(input)`: 调用 `preMatchHint(input.texts)` 返回格式化提示；
  - `onStart()` / `onStop()`: 原 `startSlang()` / `stopSlang()` 逻辑。

- [ ] **Step 1: Write failing behavior test in `test/slang-runtime.test.ts`**

新增测试用例：直接从 `../src/slang/runtime.ts` 导入 `createSlangModule`（不触发任何 `runtime.ts` 加载期副作用），验证：
1. `slang.enabled === false` 时 `enrichRound` 返回 `undefined`；
2. 传入坏 db 路径时 `beforeOpenFish()` 仅告警不抛错，`onStart()` / `onStop()` 安全空转。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/slang-runtime.test.ts`
Expected: FAIL (`Cannot find module '../src/slang/runtime.ts'`)

- [ ] **Step 3: Implement `src/slang/runtime.ts` and wire into `src/app/runtime.ts`**

1. 将 `runtime.ts` 的 slang 全量逻辑（584–645、boot 664–669、openFish 993–1007、2733–2950 中 slang 部分）迁入 `src/slang/runtime.ts`；
2. 把 `appendMemeEmbedUsage` / `appendMemoryEmbedUsage` 留在 embedder 构造侧（`boot.ts` / `runtime.ts`），避免 slang 模块反向耦合 meme/memory 记账；
3. 在 `src/app/runtime.ts` 中注册 `slangModule`，`export { tryOpenSlangStore } from "../slang/runtime.ts"`，`export const startSlang = () => slangModule.onStart?.()`，`export const stopSlang = () => slangModule.onStop?.()`；
4. `flushBurst` 和 `submitShardRound` 暂调用 `slangModule.preMatchHint(...)`（Task 6 将统一切为 `runtimeRegistry.runEnrichRound(...)`）。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/slang/runtime.ts src/app/runtime.ts test/slang-runtime.test.ts
git1 commit -m "refactor(slang): 迁出热梗运行时子系统并接入模块注册"
```

---

### Task 4: 迁出新闻播报子系统（`src/external/news-runtime.ts`）

**Depends on:** `Task 1`

**Files:**
- Create: `src/external/news-runtime.ts`
- Modify: `src/app/runtime.ts`（迁出 `newsFreezes`、`NewsDeadlineError`、`assertNewsAdmission`、`sendNewsPreparingReplies`、`recycleNewsNonMentions`、`holdBurstForNews`、`prepareNewsFromTool`、`installNewsJob`、`newsScheduler`、`startNews`/`stopNews`；改为注册 `newsModule` 并 re-export `NewsDeadlineError`、`newsFreezes`、`startNews`、`stopNews`）
- Test: `test/news-runtime-module.test.ts`

**Interfaces:**
- Consumes: `RuntimeModule` (`src/app/module.ts`)
- Produces (`src/external/news-runtime.ts`):
  ```ts
  export class NewsDeadlineError extends Error { ... }
  export interface NewsModule extends RuntimeModule {
    readonly freezes: ReturnType<typeof createNewsFreeze>;
    assertAdmission(chatKey: string, conv: Conversation, trigger: RoundTrigger): void;
    holdBurstForNews(burst: PendingBurst, conv: Conversation): Promise<void>;
  }
  export function createNewsModule(deps: NewsModuleDeps): NewsModule;
  ```
  - `fishOptions()`: 返回 `{ newsPrepare: (input) => prepareNewsFromTool(input) }`（`silentOf` 依赖 `triggerOf` 留在 rounds/boot 侧）；
  - `afterOpenFish()`: 执行 `installNewsJob()`；
  - `onStart()` / `onStop()`: 原 `startNews()` / `stopNews()` 逻辑。

- [ ] **Step 1: Write failing tests in `test/news-runtime-module.test.ts`**

直接从 `../src/external/news-runtime.ts` 导入 `createNewsModule` 与 `NewsDeadlineError`，验证：
1. import 无副作用（不建 scheduler / 不读 env）；
2. `freezes.freeze(...)` 后 `assertAdmission` 对非 news trigger 抛出 `NewsFrozenError`；
3. `onStop()` 在未 `onStart()` 时调用安全幂等。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/news-runtime-module.test.ts`
Expected: FAIL (`Cannot find module '../src/external/news-runtime.ts'`)

- [ ] **Step 3: Implement `src/external/news-runtime.ts` and wire into `src/app/runtime.ts`**

1. 将 `runtime.ts` 中 news 全量逻辑（560–576、1435–1485、1932–2107、2721–2731）迁入 `src/external/news-runtime.ts`；
2. 在 `src/app/runtime.ts` 中实例化并注册 `newsModule`，保留 `export const newsFreezes = newsModule.freezes`、`export { NewsDeadlineError } from "../external/news-runtime.ts"`、`export const startNews` / `export const stopNews`（兼容 `src/index.ts` 与 `scripts/news-runtime-smoke.ts`）。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/external/news-runtime.ts src/app/runtime.ts test/news-runtime-module.test.ts
git1 commit -m "refactor(external): 迁出新闻播报运行时子系统并接入模块注册"
```

---

### Task 5: 抽出发送链（`src/app/emit.ts`）与启动装配（`src/app/boot.ts`）

**Depends on:** `Task 3`, `Task 4`

**Files:**
- Create: `src/app/emit.ts`
- Create: `src/app/boot.ts`
- Modify: `src/app/runtime.ts`（将 `bootRuntime` 375 行迁出，保留 `export const bootRuntime`）
- Modify: `test/draw-tool.test.ts:654-656`（`drawBackend: () => fishConfig().config.drawBackend` 断言路径改指 `src/app/boot.ts`）
- Modify: `test/zero-egress-nudge.test.ts:82-105`（`DRAW_VARIANTS`、`drawRemote` 装配断言路径改指 `src/app/boot.ts`）
- Modify: `test/platform-isolation-fixes.test.ts:45,74-75,161`（`engagementOf`/`drainableOf` 装配断言路径改指 `src/app/boot.ts`）
- Modify: `test/round-image-strip.test.ts:404-415`（`memoryEmbedder`/`memoryVectorsPath` 装配断言路径改指 `src/app/boot.ts`）
- Modify: `test/runtime-hardening.test.ts:322-355`（`shouldDownloadMedia:`/`onReconnect:` 等 `boot` 侧断言改指 `src/app/boot.ts` 或 `src/app/state.ts`）

**Interfaces:**
- Consumes: `RuntimeRegistry` (`src/app/module.ts`), `RuntimeState` (`src/app/state.ts`)
- Produces (`src/app/emit.ts`):
  `createEmit(deps)` 与 `createReact(deps)`（完整保留出站幂等、`sentStore` 记账、`chatlog` 记录、`ChannelSendFailure` 透传语义）。
- Produces (`src/app/boot.ts`):
  `createBootRuntime(deps): () => Promise<void>`：
  1. 双实例 docker 护栏；
  2. `await registry.runBeforeOpenFish()`；
  3. 构造 `baseFishOptions`（含 `emit`/`react`、embedders、drawRemote、reminder、hot getters），调用 `registry.collectFishOptions(baseFishOptions)` 合并模块贡献；
  4. `const fish = await openFish(mergedOptions)` 并写入 `state.setFish(fish)`；
  5. `await registry.runAfterOpenFish()`；
  6. 装载特别关注。

- [ ] **Step 1: Create `src/app/emit.ts` and `src/app/boot.ts`**

将 `bootRuntime` 内的 `emit()`/`react()` 迁入 `src/app/emit.ts`，其余装配逻辑迁入 `src/app/boot.ts`，接入 `runtimeRegistry.runBeforeOpenFish()` / `collectFishOptions()` / `runAfterOpenFish()`。

- [ ] **Step 2: Wire `bootRuntime` in `src/app/runtime.ts` and migrate affected source-slice tests**

按 Files 清单更新 `zero-egress-nudge.test.ts`、`platform-isolation-fixes.test.ts`、`round-image-strip.test.ts`、`runtime-hardening.test.ts` 中读取 `bootRuntime`/`openFish` 装配的源码路径，并确认反向防回流断言仍指向对应目标文件（Review Focus #4）。

- [ ] **Step 3: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/app/emit.ts src/app/boot.ts src/app/runtime.ts test/draw-tool.test.ts test/zero-egress-nudge.test.ts test/platform-isolation-fixes.test.ts test/round-image-strip.test.ts test/runtime-hardening.test.ts
git1 commit -m "refactor(app): 抽出发送链与 bootRuntime 模块装配"
```

---

### Task 6: 抽出核心轮次引擎（`src/app/rounds.ts`）并接入 `enrichRound`

**Depends on:** `Task 5`

**Files:**
- Create: `src/app/rounds.ts`
- Modify: `src/app/runtime.ts`（迁出 `submitRound`、`compactWithGuard`、`flushBurst`、`submitBrowseOpportunity`、`submitShardRound`、轮级六件套与 `lastSeenByModel`，保留 `export const submitRound` / `export const flushBurst`）
- Modify: `test/engage-free.test.ts:143-165`（路径改为 `src/app/rounds.ts`）
- Modify: `test/news-preparation.test.ts:394-400`（路径改为 `src/app/rounds.ts`）
- Modify: `test/quoted-images.test.ts:205-215`（路径改为 `src/app/rounds.ts`）
- Modify: `test/round-guard.test.ts:81`（路径改为 `src/app/rounds.ts`）
- Modify: `test/round-image-strip.test.ts:380-420`（`submitRound`/`flushBurst`/`submitShardRound` 切片路径改为 `src/app/rounds.ts`）
- Modify: `test/zero-egress-nudge.test.ts:109-115`（`shouldNudgeZeroEgress` 路径改为 `src/app/rounds.ts`）
- Modify: `test/runtime-hardening.test.ts:322-355`（`compactWithGuard`/`compactQueue.enqueue`/`drawStageSent.delete`/`rewriteRoundForwardImages` 路径改为 `src/app/rounds.ts`）

**Interfaces:**
- Consumes: `RuntimeRegistry.runEnrichRound`, `NewsModule` (`assertAdmission`, `holdBurstForNews`, `freezes`), `SessionResolver`
- Produces (`src/app/rounds.ts`):
  ```ts
  export interface RoundEngine {
    submitRound: typeof submitRound;
    compactWithGuard(conv: Conversation, options?: ...): Promise<CompactResult>;
    flushBurst(burst: PendingBurst): Promise<void>;
    submitBrowseOpportunity(chatKey: string): Promise<void>;
    submitShardRound(chatKey: string, items: readonly EngageShardItem[]): Promise<"submitted" | "busy" | "empty">;
    // 供 boot.ts 注入 openFish 的轮级只读/回调视图
    readonly roundHooks: {
      triggerOf(roundId: string): RoundTrigger | undefined;
      bypassOf(roundId: string): { bypass?: string; pbypass?: string; nbypass?: string } | undefined;
      silentOf(roundId: string): boolean;
      onSayCall(roundId: string): void;
      onLongWork(roundId: string, tool: string): void;
      onDrawStage(roundId: string, stage: string): void;
    };
  }
  export function createRoundEngine(deps: RoundEngineDeps): RoundEngine;
  ```

- [ ] **Step 1: Create `src/app/rounds.ts` and switch slang hint to `runtimeRegistry.runEnrichRound`**

1. 将轮级六件套、`lastSeenByModel`、`submitRound`、`compactWithGuard`、`flushBurst`、`submitBrowseOpportunity`、`submitShardRound` 迁入 `src/app/rounds.ts`；`engageNext` 保留在 `src/app/runtime.ts` 作为顶层接线对象，其 `onShard`/`onFreeIdle` 懒委托 `roundEngine.submitShardRound`/`submitBrowseOpportunity`，并作为 deps 注入 `news`、`rounds`、`inbound`（避免环依赖与 TDZ）；
2. `flushBurst` 和 `submitShardRound` 不再直接引用 `slangModule`，统一调用 `await deps.enrichRound({ kind, chatKey, texts })` 注入所有模块返回的轮前提示；
3. `boot.ts` 消费 `roundEngine.roundHooks`，消除 `boot` 与 `rounds` 对散落全局 `Map` 的直接耦合。

- [ ] **Step 2: Migrate the 7 round-related source-slice tests**

按 Files 清单将 7 个测试文件中针对轮次逻辑的 `readFileSync` 路径更新为 `src/app/rounds.ts`，确保切片锚点与断言精确匹配（保留 `submitRound`/`compactWithGuard`/`flushBurst`/`submitShardRound`/`submitBrowseOpportunity` 的函数名锚点）。

- [ ] **Step 3: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 4: Commit**

```bash
git1 add src/app/rounds.ts src/app/boot.ts src/app/runtime.ts test/engage-free.test.ts test/news-preparation.test.ts test/quoted-images.test.ts test/round-guard.test.ts test/round-image-strip.test.ts test/zero-egress-nudge.test.ts test/runtime-hardening.test.ts
git1 commit -m "refactor(app): 抽出轮次引擎并统一接入 enrichRound 钩子"
```

---

### Task 7: 迁出入站中间件链与流水/debounce（`src/channel/inbound.ts`）

**Depends on:** `Task 6`

**Files:**
- Create: `src/channel/inbound.ts`
- Modify: `src/app/runtime.ts`（迁出 `recent`/`recentBySender`/`senderHistoryKey`/`debouncer`/`setFlushSink`/`MessageCtx`/`createMessageCtx`/6 段中间件/`handleCommand` 懒装配/`listenMessages`，保留 `src/index.ts` 所需的全部导出）
- Modify: `test/local-draw-command.test.ts:454-457,707-711`（`createCommandHandler` 装配路径改指 `src/channel/inbound.ts`，同时保留对 `runtime.ts` 与 `inbound.ts` 的命令防回流断言）
- Modify: `test/look-metadata.test.ts:159-162`（同上）
- Modify: `test/platform-isolation-fixes.test.ts:247-271`（`privateChatStage` 切片与私聊记忆主体断言路径改指 `src/channel/inbound.ts`）
- Modify: `test/multiplatform-concurrent.test.ts:736-737,743`（`normalizeInbound` 切片与 `gate` 日志断言路径改指 `src/channel/inbound.ts`）
- Modify: `test/runtime-hardening.test.ts:350-355`（`handleCommand` 注入断言路径改指 `src/channel/inbound.ts`）
- Test: `test/inbound-pipeline.test.ts`

**Interfaces:**
- Consumes: `RoundEngine`, `SessionResolver`, `NewsModule.freezes`, `createCommandHandler` (`src/commands/index.ts`)
- Produces (`src/channel/inbound.ts`):
  ```ts
  export interface MessageCtx { ... }
  export function createMessageCtx(msg: ChannelMessage): MessageCtx;
  export function senderHistoryKey(chatKey: string, userId: string): string;
  export function createInboundPipeline(deps: InboundPipelineDeps): {
    recent: Map<string, RecentChatMessage[]>;
    recentBySender: Map<string, RecentChatMessage[]>;
    debouncer: ReturnType<typeof createDebouncer>;
    setFlushSink(sink: (burst: PendingBurst) => Promise<void> | void): void;
    normalizeInbound: Middleware<MessageCtx>;
    commandsStage: Middleware<MessageCtx>;
    gateStage: Middleware<MessageCtx>;
    newsFreezeStage: Middleware<MessageCtx>;
    groupWindowStage: Middleware<MessageCtx>;
    privateChatStage: Middleware<MessageCtx>;
    listenMessages(app: App<MessageCtx, PendingBurst>): () => void;
  };
  ```

- [ ] **Step 1: Write failing behavior test in `test/inbound-pipeline.test.ts`**

直接从 `../src/channel/inbound.ts` 导入 `createInboundPipeline`，用 mock `deps` 验证：
1. import 无副作用；
2. 未授权来源在 `normalizeInbound` 被静默拦截，不调用 `next()`；
3. `commandsStage` 仅在首次消息到达时懒初始化 `createCommandHandler`（不触发模块加载期 TDZ，覆盖 Review Focus #5）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/inbound-pipeline.test.ts`
Expected: FAIL (`Cannot find module '../src/channel/inbound.ts'`)

- [ ] **Step 3: Implement `src/channel/inbound.ts`, wire into `src/app/runtime.ts`, and migrate inbound tests**

1. 将 `runtime.ts:2171-2584` 迁入 `src/channel/inbound.ts`；
2. `src/app/runtime.ts` 实例化 `inbound = createInboundPipeline(...)` 并继续导出 `MessageCtx`/`normalizeInbound`/`commandsStage`/`gateStage`/`newsFreezeStage`/`groupWindowStage`/`privateChatStage`/`setFlushSink`/`listenMessages` 给 `src/index.ts`（`src/index.ts` 零改动）；
3. 按 Files 清单迁移 5 个入站/命令装配相关测试的源码路径。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: 全量 PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/inbound.ts src/app/runtime.ts test/inbound-pipeline.test.ts test/local-draw-command.test.ts test/look-metadata.test.ts test/platform-isolation-fixes.test.ts test/multiplatform-concurrent.test.ts test/runtime-hardening.test.ts
git1 commit -m "refactor(channel): 迁出入站中间件链与流水编排"
```

---

### Task 8: 抽出平台与进程生命周期（`src/app/lifecycle.ts`）并收口 `src/app/runtime.ts`

**Depends on:** `Task 7`

**Files:**
- Create: `src/app/lifecycle.ts`
- Modify: `src/app/runtime.ts`（迁出 `connectAdapters`/`restoreSessions`/`printBanner`/`drainOnStop`/`closeAdapters`/`closeFish`/`installSignals`；最终 `runtime.ts` 仅做模块实例化、注册、`engageNext` 接线与导出门面，≤ 220 行）
- Modify: `test/platform-isolation-fixes.test.ts:283`（`hasAnyMaster(masters)` 缺主告警断言路径改指 `src/app/lifecycle.ts`）
- Modify: `test/multiplatform-concurrent.test.ts:744-745`（`connectAdapters` 切片路径改指 `src/app/lifecycle.ts`）
- Modify: `test/zero-egress-nudge.test.ts:95-105`（`drainOnStop` 切片路径改指 `src/app/lifecycle.ts`）
- Modify: `test/index-registration.test.ts`（无需修改，仅作为回归守卫运行验证）

**Interfaces:**
- Consumes: `RuntimeState`, `SessionResolver`
- Produces (`src/app/lifecycle.ts`):
  `createLifecycle(deps)` 返回 `{ connectAdapters, restoreSessions, printBanner, drainOnStop, closeAdapters, closeFish, installSignals }`。

- [ ] **Step 1: Create `src/app/lifecycle.ts` and slim down `src/app/runtime.ts`**

1. 将 `connectAdapters`/`restoreSessions`/`printBanner`/`drainOnStop`/`closeAdapters`/`closeFish`/`installSignals` 迁入 `src/app/lifecycle.ts`；
2. 清理 `src/app/runtime.ts` 所有已失效注释与无用 import，确认 `wc -l src/app/runtime.ts` ≤ 220 行；
3. 更新 `test/platform-isolation-fixes.test.ts:283`、`test/multiplatform-concurrent.test.ts:744-745` 和 `test/zero-egress-nudge.test.ts` 中 `connectAdapters`/`drainOnStop` 切片路径至 `src/app/lifecycle.ts`。

- [ ] **Step 2: Run full verification suite**

Run:
```bash
npm test
npm run prompts
npx tsc --noEmit
wc -l src/app/runtime.ts
```
Expected:
- `npm test`: 全量 PASS（0 失败）
- `npm run prompts`: PASS
- `npx tsc --noEmit`: 0 error
- `src/app/runtime.ts` ≤ 220 行

- [ ] **Step 3: Commit**

```bash
git1 add src/app/lifecycle.ts src/app/runtime.ts test/platform-isolation-fixes.test.ts test/multiplatform-concurrent.test.ts test/zero-egress-nudge.test.ts
git1 commit -m "refactor(app): 抽出进程生命周期并收口 runtime 为薄装配门面"
```

---

## Plan Review Record

- **Reviewer:** `pi-worker heavy`（只读独立评审；注：任务在完成 14 次磁盘核查、输出最终报告前因后台服务重启中断，且重启后 `pi-worker` MCP 暂离线，已从其磁盘核验轨迹与源码交叉核实后回收全部 7 项问题并合入本计划）：
  1. **Critical（已修）**：补齐第 11 个源码切片测试 `test/draw-tool.test.ts:654-656`（Task 5）。
  2. **Critical（已修）**：拆清 `test/multiplatform-concurrent.test.ts:736-745` 跨 3 个 Task 的迁移点（Task 1 `isAuthorizedChatSource` / Task 7 `normalizeInbound`+`gate` / Task 8 `connectAdapters`）。
  3. **Critical（已修）**：拆清 `test/platform-isolation-fixes.test.ts` 的 `276-281`（Task 1）、`247-271`（Task 7）、`283`（Task 8）。
  4. **Critical（已修）**：将 `drainLoop`/`drainableConversationIds`/`conversationDrainable` 前移至 Task 1 `src/app/state.ts`，消除 `state.ts ↔ lifecycle.ts` 环依赖。
  5. **Critical（已修）**：明确 `engageNext` 留在 `src/app/runtime.ts` 并通过懒委托 deps 注入 `news`/`rounds`/`inbound`，避免环依赖与 TDZ。
  6. **Suggestion（已修）**：将 `recent`/`recentBySender`/`rawMemoryText`/`nameToQq`/`watchedByChat` 等共享状态提前收口至 Task 1 `src/app/state.ts`，切断 `rounds ↔ inbound` 双向耦合。
  7. **Suggestion（已修）**：每个 Task 均要求 `npm test && npx tsc --noEmit` 双绿后再提交。
