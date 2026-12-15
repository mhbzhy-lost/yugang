# 鱼缸工具全面异步化、独立 Subagent 与全静态工具面实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将鱼缸主鱼的重型/多步/高噪声工具收拢为 6 个异步派单 Subagent（含 1 个 Context-Fork 表情包入库 Agent）与 1 个独立定时新闻 Agent，彻底移除新闻 10 分钟冻结窗口及 `deferred`/`tool_search`/`tool_catalog`，把主鱼瘦身为全静态 Eager 的轻快群聊总控。

**Architecture:** 在 `src/subagents/` 抽象进程内无写库的统一 `deps.models.streamSimple` 运行器（支持 Clean 与 Context-Fork 完整前缀蹭缓存两种模式），在 `src/app/async-jobs.ts` 实现异步任务调度器（负责并发槽、经 `src/index.ts` 注册的优雅停机、会话空闲回注、`verifiedUrls` 显式白名单穿透、用量入账与 `[在途任务]` 尾部提示）。前置解耦底层纯内核并新增 `loadAgentBundle` 后，各领域 Subagent 在独立波次并行实现；主鱼切换时采用 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 零搬迁保留底层内核与既有单测，最后统一去 `deferred`/`tool_search` 并以 `{ remove: [configReg] }` 实现 `config` 的私聊静态隔离。

**Tech Stack:** TypeScript (ESM, Node.js `--experimental-strip-types`), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `node:test`, `npm test`, `npm run prompts`.

**Spec:** [2026-12-15-async-subagents-design.md](file:///Users/mhbzhy/yugang/docs/plans/2026-12-15-async-subagents-design.md)

## Global Constraints

- **入口与装配边界**：`src/index.ts` 只做注册（无函数/控制流，≤120 行，受 `test/index-registration.test.ts` 守卫；停机函数 `stopAsyncJobs` 经 `app.onStop(...)` 显式注册在 `drainOnStop` 之前）；`src/harness.ts` 只保留 `.install(...)` 链（≤100 行，受 `test/harness-assembly.test.ts` 守卫）。
- **路径与文案唯一源**：运行时路径唯一派生自 `src/paths.ts`；主鱼文案仅来自 `prompt/`（零 `.json`）与 `src/tools/<name>/`，独立 Subagent 提示词与 Schema 统一放 `agents/<name>/` 经 `AGENTS_ROOT` 加载；`src/` 禁止内嵌提示词。
- **出口与安全红线**：唯一主动出口仍是 `say_*`；宿主直发统一走 `fish.outbox`（按需 `{ recordTranscript: true }` 记 `fish.outbound`）；子代理回注摘要必须经 `src/external/sanitize.ts` 的 `sanitizeSubagentSummary`（保留换行 + 脱敏 + `neutralizeSpoofedHostTags` + `<untrusted_subagent_result>` 边界包裹）清洗且绝不拼入 system prompt；禁止对子代理总结做通用 `withSeenLinkHarvest`，仅允许底层工具显式核验的 `verifiedUrls` 注入回注轮 `seen-links`。
- **回注轮权限硬隔离**：`subagent_result` 回注轮的 `trigger.userId` 必须置空（`undefined`），`isTriggeredByMaster` 显式拒绝 `subagent_result` 轮，彻底杜绝外部注入内容在回注轮提权调用主人工具。
- **机械命令与底层内核零破坏**：`/draw`、`/draw-direct`（`src/commands/draw.ts` + `agents/local-draw/` + `src/tools/draw/engine.ts`）与 `src/tools/tags/*.json` 唯一事实源零搬迁；下沉的 23 个旧工具包登记入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（不进主鱼面但保留目录与既有单测）；`gifAutoCollect` 动图自动收录非主人路径完整保留。
- **防记忆自我污染与缓存保护**：`fish.subagent_result` 绝不进记忆抽取转录；`[在途任务]` 只拼在当轮 user 尾段（简述经 `sanitizeExternalText(..., { maxLen: 60 })` 清洗，不进 system prompt），与 `[子代理回执]` 同步登记进 `HOST_TAIL_STRIP_PREFIXES` 和 `prompt-guard.ts`。
- **配置四处同步与验收**：凡改动 `fish.config.json` 受控字段，必须同步 `src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example` 与消费链路（保留 `config/TOOL.md` 完整白名单表不动）；每个 Task 完成后必跑 `npm test`，碰了 `TOOL.md` / `agents/` / `prompt/` 必跑 `npm run prompts`；Git 优先 `git1`（不可用时回退 `git`），commit 遵循 `type(scope): 中文祈使句` 且零 AI 署名。

## Review Focus

1. **群聊 `config` 静态隔离与 `AgentChange.tools` 类型安全**：`pi-durable` 的 `AgentChange.tools` 只接受 `ToolRegistration[] | { remove: ToolRegistration[] }`（绝不传 `string[]`）。群聊建会话、启动对齐（`startup.ts`）及切人格新建群会话时必须使用 `{ remove: [configReg] }` 剔除 `config` 且保留 `say_*` 等全部群聊工具，私聊与私聊 `/new` 保留 `config`（归属 **Task 13** 单测断言 `AgentDoc` 落盘工具名）。
2. **异步回注忙判、唤醒时机、防合并与回注轮防提权**：`isConversationBusy` 必须覆盖群聊、非 engage 群与私聊（`activeSubmitRounds > 0 || isCompacting || inFlight`），`notifyIdle` 必须在 `activeSubmitRounds` 归零后触发；回注轮以 `injection` 级登记到 `round-guard` 防止群友 `@` 合并进同 `run` 弄丢 `pendingSeenUrls`；且回注轮 `trigger.userId` 必为空、主人工具机械拒之（归属 **Task 3** 单测）。
3. **Context-Fork 完整前缀零打穿 + 尾部剥离 + 图片分批 + 越权拦截**：`captureForkSnapshot` 必须剥掉末尾未完成的 assistant tool-use 消息；`runForkSubagent` 直接调用 `deps.models.streamSimple(activeModel, { messages: [...trimmedView, task] }, { reasoning })`（不额外传 `systemPrompt`/`tools` 避免 `normalizeContext` 重复插 system）；执行层机械拦截任何非白名单工具返回 `fork_tool_blocked`；单批 inline 图上限 8 张；零 `var/fish.db` 写入（归属 **Task 2** 与 **Task 11** 单测）。
4. **`seen-links` 跨子代理防洗白、标签防伪造与 `gifAutoCollect` 非主人路径**：回注摘要中未核验 URL 必被 `say_words` 拒发，仅放行显式 `verifiedUrls` 并随轮清理；`[在途任务]` 与 `[子代理回执]` 均在 `prompt-guard.ts` 中和且不入剖面摘要；`gifAutoCollect` 开启时非主人群聊仍可通过 `dispatch_meme_ingest` 仅收录本轮 `inbound/*.gif`（inbox/非 GIF 仍硬拒）（归属 **Task 3**、**Task 7** 与 **Task 11** 单测）。
5. **停机接线、用量入账、轮级机械状态与画师双态交付**：`stopAsyncJobs` 在 `src/index.ts` 注册于 `drainOnStop` 之前，停机中止所有在途任务且零报错回注；子代理用量统一写入 `var/usage/<day>/`；画师同步快照 `bypassOf` 且按 `jobId` 强制 `draw_uncertain` 禁重 POST，成功仅 `outbox` 直发（记 `fish.outbound` 不唤醒主鱼），失败脱敏回注主鱼，`/draw` 机械命令零受影响（归属 **Task 3** 与 **Task 6** 单测）。

---

## Wave 分层与并行编排说明

本计划共 4 个 Wave、14 个原子任务；前置解耦后，Wave 2 与 Wave 3 的任务均严格文件正交、每步结束 `npm test`（及按需 `npm run prompts`）100% 全绿：

| Wave | 包含任务 | 并发策略 | 说明 |
|---|---|---|---|
| **Wave 1 · 共享底座与内核解耦** | Task 1 → Task 2 → Task 3 → Task 4 | **串行** | 模型角色扩展 → 统一 Subagent 运行器 → 异步调度/回注/停机/用量/`job_control` → `loadAgentBundle` 与底层纯内核抽离 |
| **Wave 2 · 新闻与画师** | Task 5（独立新闻 Agent）、Task 6（画师 Agent） | **可 2 路并行**（文件零重叠；Task 6 仅操作 `agents/draw/`、`src/subagents/draw/` 及 `test/subagent-draw.test.ts`） | 拔掉新闻 10 分钟冻结窗口；实现画师成功直发 + 失败回注 |
| **Wave 3 · 重工具 Subagent 拆包** | Task 7（调研）、Task 8（EH）、Task 9（沙盒）、Task 10（主人代码助理） | **可 4 路并行**（均只新建各自 `agents/<name>/`、`src/subagents/<name>/` 与单测，只读消费 Task 4 抽出的内核导出与 `loadAgentBundle`，绝不碰共享文件） | 严格文件正交，零合并冲突 |
| **Wave 4 · Fork 入库 & 全静态收口** | Task 11 → Task 12 → Task 13 → Task 14 | **串行** | Context-Fork 表情包入库 + `gifAutoCollect` → 主鱼工具面统一切换与 `SUBAGENT_INTERNAL_TOOL_PACKAGES` → 去 `deferred`/`tool_search`/`tool_catalog` & `{ remove: [configReg] }` 静态隔离 → 端到端集成验收 |

---

## Wave 1 · 共享底座与内核解耦（串行）

### Task 1: 扩展细粒度模型角色与缺省回落链

**Depends on:** `none`

**Files:**
- Modify: `src/model/config-schema.ts:80-110,245-275`
- Modify: `src/model/config.ts:40-85,440-465,525-650`
- Modify: `src/model/quota.ts:70-85`
- Modify: `src/app/state.ts:300-415`（含 `:300-337` 新角色 provider 挂载）
- Modify: `src/app/boot.ts:190-245`
- Modify: `src/app/lifecycle.ts:145-175`
- Modify: `src/fish/types.ts:45-70,170-255`
- Modify: `src/tools/config/tool.ts:25-60,285-305,340-495`
- Modify: `config/models.example.json`
- Test: `test/subagent-model-roles.test.ts`（Create）, `test/config-models.test.ts`（Modify）, `test/model-fallback-config.test.ts`（Modify）

**Interfaces:**
- Consumes: `src/model/fallback.ts` 的 `buildCandidateChain`、`createModelCircuitBreaker`
- Produces:
  - `ModelRole` / `GroupModelRole` / `FallbackModelRole`: 新增 `"worker" | "news" | "research" | "eh" | "sandbox" | "repo"`
  - `SubagentModelRole = "worker" | "news" | "drawer" | "research" | "eh" | "sandbox" | "repo"`
  - `resolveSubagentModelChain(resolved: ResolvedGroupModels, role: SubagentModelRole): readonly FishModelConfig[]`（按 Spec §3.1 回落链：`news → main`、`research → browser → worker → main`、`eh/sandbox/repo → worker → main`、`worker → main`、`drawer → main`，保序去重）
  - `FishOptions.subagentChainOf?: (conversationId: string, role: SubagentModelRole) => readonly FishModelConfig[]`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-model-roles.test.ts` 编写用例：
1. `parseModelsFile` 接受 `models.{worker,news,research,eh,sandbox,repo}` 及对应 `fallbacks.*` 与 `byGroup[g].*`（支持 `byGroup[g].fallbacks.* = null | []` 显式清空）。
2. `resolveSubagentModelChain` 验证各角色缺省回落：仅配 `main` 时全部回落 `main`；配 `worker` 时 `eh`/`sandbox`/`repo`/`research` 回落 `worker` 而 `news` 仍回落目标群 `main`；同时配 `browser` 与 `worker` 时 `research` 优先 `browser` 再 `worker`；显式配置角色与 `fallbacks` 时保序去重。
3. `byGroup["10001"]` 覆盖与 `state.ts` provider 挂载正确生效。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-model-roles.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现细粒度角色解析、provider 挂载、回落链与配置透传**

同步修改 `config-schema.ts`、`config.ts`、`state.ts`（`:300-337` 挂载新角色 provider + `modelsForChat`）、`boot.ts`、`lifecycle.ts`、`quota.ts`、`fish/types.ts`、`config/tool.ts` 与 `config/models.example.json`。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS（全量零失败）

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/model/ src/app/state.ts src/app/boot.ts src/app/lifecycle.ts src/fish/types.ts src/tools/config/tool.ts config/models.example.json test/subagent-model-roles.test.ts test/config-models.test.ts test/model-fallback-config.test.ts
"$GIT" commit -m "feat(model): 扩展子代理细粒度模型角色与缺省回落链"
```

---

### Task 2: 实现 Unified Subagent Runner（Clean + Context-Fork 完整前缀模式）

**Depends on:** `Task 1`

**Files:**
- Create: `src/subagents/types.ts`
- Create: `src/subagents/runner.ts`
- Create: `src/subagents/fork-context.ts`
- Modify: `src/external/sanitize.ts:1-60`（新增保留换行、支持 `maxLen: 4000` + `neutralizeSpoofedHostTags` + `<untrusted_subagent_result>` 包裹的 `sanitizeSubagentSummary`）
- Test: `test/subagent-runner.test.ts`（Create）

**Interfaces:**
- Consumes:
  - `deps.models.streamSimple`（`src/fish/types.ts` / `browser/agent.ts:339-347` 同款，带凭据与代理）
  - `src/model/fallback.ts` 的 `runWithModelFallback`
  - `src/external/sanitize.ts`（`sanitizeSubagentSummary`）与 `src/channel/prompt-guard.ts`（`neutralizeSpoofedHostTags`）
- Produces:
  - `SubagentUsageEntry`: `{ provider: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number }`
  - `SubagentToolSpec` / `SubagentToolContext` / `SubagentToolResult` / `SubagentOutcome`（含 `usage: SubagentUsageEntry[]`、`verifiedUrls: string[]`、`mediaPaths: string[]`）
  - `runCleanSubagent(opts: CleanSubagentOptions): Promise<SubagentOutcome>`
  - `captureForkSnapshot(conv: ConversationSnapshotSource, ctx: unknown): Promise<ForkContextSnapshot>`（剥离末尾未完成的 assistant tool-use 消息，保留 `activeModel`、`thinkingLevel` 与 `trimmedMessages`）
  - `runForkSubagent(opts: ForkSubagentOptions): Promise<SubagentOutcome>`（直接调用 `deps.models.streamSimple(activeModel, { messages: [...snapshot.trimmedMessages, taskUserMessage] }, { reasoning, signal })`，不传 `systemPrompt`/`tools`）

- [ ] **Step 1: Write the failing test**

在 `test/subagent-runner.test.ts` 编写用例（注入 mock `models.streamSimple`，覆盖 Review Focus #3 与 #4）：
1. **Clean 多步循环与证据/用量聚合**：2 轮 tool call → 1 轮总结；断言 `status: "ok"`、`steps: 2`、`usage` 累积每步 token、`verifiedUrls` 仅收工具显式返回（不收总结正文中未核验 URL）、`summary` 经 `sanitizeSubagentSummary` 保留换行并中和宿主伪造标签。
2. **Clean 边界**：超 `maxSteps` → `failed`；外部 `signal.abort()` → `aborted`；5xx 经 `runWithModelFallback` 与共享 `modelCircuit` 切候选 2 成功。
3. **Context-Fork 完整前缀零打穿 + 尾部剥离 + 越权拦截（Review Focus #3）**：
   - `captureForkSnapshot` 只读调用 `conv.context(ctx)` 与 `conv.agent(ctx)`（零 `submit`/`commit`/`fork`），且当 `view.messages` 末尾存在未完成 `assistant` tool-use 消息时自动剥除该条；
   - `runForkSubagent` 传给 `deps.models.streamSimple` 的参数对象**不含** `systemPrompt` 与 `tools` 属性（由 `trimmedMessages` 头部自带的 `SystemMessage` 承载），且透传 `thinkingLevel` 对应的 `reasoning`，验证规范化后的前缀与主鱼上一轮请求逐字节一致；
   - 模拟模型在 Fork 轮试图调用 `say_words` 或 `config` 时，执行层机械拦截返回 `{ isError: true, text: "fork_tool_blocked" }` 且零副作用，下一轮输出结构化 JSON 收敛结束。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-runner.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/external/sanitize.ts` 扩展与 `src/subagents/{types,runner,fork-context}.ts`**

按 Interfaces 与 Step 1 断言实现：全链路通过 `deps.models.streamSimple` 发起调用、收集每步 `usage`、显式聚合 `verifiedUrls`/`mediaPaths`、在 `fork-context.ts` 剥离末尾未完成 assistant tool-use 并做工具白名单拦截（默认空白名单）。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/external/sanitize.ts src/subagents/types.ts src/subagents/runner.ts src/subagents/fork-context.ts test/subagent-runner.test.ts
"$GIT" commit -m "feat(subagents): 实现统一Clean与Context-Fork子代理运行器"
```

---

### Task 3: 实现 Async Job Coordinator、空闲排队回注、停机接线、用量记账与 `job_control` 工具

**Depends on:** `Task 2`

**Files:**
- Create: `src/app/async-jobs.ts`
- Create: `src/tools/job_control/{TOOL.md,schema.json,messages.json,tool.ts}`
- Modify: `src/tools/loader.ts`（登记 `job_control` 工厂，保证无孤儿目录）
- Modify: `src/app/rounds.ts:110-165,190-325,620-650`（导出 `isConversationBusy(convKey)`；支持 `SubmitRoundInput.pendingSeenUrls`、回注轮 `injection` 级登记到 `round-guard`、`[在途任务]` 尾段注入、`trigger.kind = "subagent_result"` 且 `trigger.userId = undefined`、`trigger.messageId = originMsgId` 与 `quoteIds`；在 `activeSubmitRounds` 递减归零后的最外层 `finally` 调用 `notifyIdle(chatKey)`）
- Modify: `src/app/runtime.ts:55-125,180-240`（挂载 `asyncJobsModule` 并导出 `stopAsyncJobs`）
- Modify: `src/index.ts:60-76`（注册 `app.onStop(stopAsyncJobs)`，严格排在 `drainOnStop` 之前）
- Modify: `src/app/boot.ts:220-295`（透传 `asyncJobs`、`conversationOf` 与用量写账回调 `recordSubagentUsage`）
- Modify: `src/compact.ts:45-60,815-845,925-965`（导出 `MEMORY_SUBAGENT_RESULT_KIND = "fish.subagent_result"`；`HOST_TAIL_STRIP_PREFIXES` 增 `"[在途任务]"` 与 `"[子代理回执]"`）
- Modify: `src/channel/prompt-guard.ts:5-20,90-110`（`SPOOFED_BRACKET_TAG_RE` 与 `DETECTION_RULES.spoofed_control_frame` 登记 `[在途任务]` 与 `[子代理回执]`）
- Modify: `src/tools/fs-shared.ts:220-235`（`isTriggeredByMaster` 显式拒绝 `trigger.kind === "subagent_result"` 或 `trigger.userId === undefined`）
- Modify: `src/tools/types.ts:35-115,200-280`、`src/tools/say-shared.ts:70-85`、`src/fish/types.ts`、`src/fish/tool-surface.ts`（透传 `asyncJobs`/`conversationOf`，`job_control` 加入 `withSeenLinkHarvest` 豁免）
- Test: `test/async-jobs.test.ts`（Create）, `test/tools.test.ts`（同步新增 `job_control`）, `test/index-registration.test.ts`（核对仍 ≤120 行且 `app.use` 顺序不变）

**Interfaces:**
- Consumes: `SubagentOutcome`、`submitRound`、`recordSeenLinks`、`isConversationBusy`、`conversationFor`、用量记账器
- Produces:
  - `AsyncJobCoordinator`（`createAsyncJobCoordinator(deps)`）：`enqueue`、`listForChat`、`cancel`、`formatInFlightHint`（对简述做 `sanitizeExternalText(brief, { maxLen: 60 })`）、`notifyIdle`、`stop`
  - `stopAsyncJobs`（导出自 `src/app/runtime.ts`，注册于 `src/index.ts` 的 `app.onStop` 且早于 `drainOnStop`）
  - `MEMORY_SUBAGENT_RESULT_KIND = "fish.subagent_result"`

- [ ] **Step 1: Write the failing test**

在 `test/async-jobs.test.ts` 编写用例（覆盖 Review Focus #2、#4、#5）：
1. **并发槽与跨群隔离**：同群同 `kind` 报 `slot_busy`，同群超 3 个报 `group_limit`，他群独立；`job_control` 跨群 `cancel` 返回 `not_found`。
2. **空闲排队回注 + 忙判全覆盖 + 切人格路由（Review Focus #2）**：分别模拟群聊在途、私聊在途、`compactQueue.isCompacting` 换页中时完成 2 个任务；验证先排队不丢失；确认只有当 `activeSubmitRounds` 真正归零后的 `notifyIdle` 才顺序出队提交；验证回注轮以 `injection` 级登记到 `round-guard`（在途时群友 `@` 触发等待而非合并）；任务等待超 TTL 自动丢弃；任务在途切换人格后，回注投递至当前 `chatKey` 最新映射的会话。
3. **回注轮防提权 + 引用 + `seen-links` 白名单 + 防伪造（Review Focus #2 & #4）**：
   - 即使原派单者是 `MASTER_QQ`，回注轮的 `trigger.userId` 必为 `undefined` 且 `isTriggeredByMaster(trigger, ...)` 返回 `false`；
   - `trigger.messageId === originMsgId` 且 `quoteIds` 含 `originMsgId`；
   - `seenLinksOf(subId)` 仅含 `outcome.verifiedUrls`，不含摘要中注入的未核验 URL，轮 `finally` 后清空；
   - `prompt-guard` 中和群友伪造的 `[在途任务]` 与 `[子代理回执]`；`stripHostRecallTail` 剥离这两类标签；`renderMemoryTranscriptFromView` 排除 `fish.subagent_result`。
4. **停机接线 & 取消 & 用量入账（Review Focus #5）**：`stop()` 与 `cancel()` 中止在途任务、释放槽位且零回注；正常/失败结束均把 `outcome.usage` 写入用量回调；`src/index.ts` 中 `app.onStop(stopAsyncJobs)` 排在 `drainOnStop` 之前。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/async-jobs.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 Coordinator、轮引擎接点、停机接线与 `job_control`**

按 Files 与 Interfaces 清单完成实现；`src/tools/job_control/` 按 `TOOL.md` + `schema.json` + `messages.json` + `tool.ts` 四件套落盘并同步登记入 `src/tools/loader.ts` 与 `test/tools.test.ts`。

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS（零失败、零孤儿 manifest）

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/app/async-jobs.ts src/app/rounds.ts src/app/runtime.ts src/app/boot.ts src/index.ts src/compact.ts src/channel/prompt-guard.ts src/tools/fs-shared.ts src/tools/types.ts src/tools/say-shared.ts src/tools/loader.ts src/tools/job_control/ src/fish/types.ts src/fish/tool-surface.ts test/async-jobs.test.ts test/tools.test.ts
"$GIT" commit -m "feat(runtime): 实现异步任务调度器空闲回注停机接线与job_control"
```

---

### Task 4: 新增通用 `loadAgentBundle` 并解耦底层工具内核导出（为 Wave 3 真并行铺路）

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Modify: `src/prompt/index.ts:100-170,270-290`（新增通用 `loadAgentBundle(agentsRoot, name)` 与 `loadAgentForkTemplate(agentsRoot, name)`，保留现有 `drawer`/`local-draw`/`browser` 加载向后兼容）
- Modify: `src/tools/search/tool.ts`、`src/tools/x_search/tool.ts`、`src/tools/bili_search/tool.ts`、`src/tools/eh_browse/tool.ts`、`src/tools/sandbox-shared.ts`（含 `sandbox_read`/`sandbox_grep` 等 7 个沙盒执行纯函数导出）、`src/tools/fs-shared.ts`（含 `read`/`grep`/`tree`/`write` 纯函数导出）、`src/tools/draw/tool.ts`、`src/tools/qwen_draw/tool.ts`、`src/tools/wan_gif/tool.ts`（仅将紧耦合在 `defineTool` 闭包内的核心执行函数抽为导出函数，原 `create*Tool` 退为薄调用，对外行为与既有单测 100% 不变）
- Test: `test/agent-bundle-and-kernels.test.ts`（Create）

**Interfaces:**
- Consumes: `AGENTS_ROOT`（`src/paths.ts`）、`src/tools/browser-shared.ts`、`src/tools/sandbox-shared.ts`、`src/tools/fs-shared.ts`
- Produces:
  - `loadAgentBundle(agentsRoot: string, name: string): { systemPrompt: string; tools: Tool[] }`（严格校验 `system.md` 非空 + `tools.json` 或 `tool.json` 为合法 JSON Schema 数组/对象）
  - `loadAgentForkTemplate(agentsRoot: string, name: string): string`（读取 `agents/<name>/fork.md`）
  - 各领域无 `LiveDoc` 依赖的纯内核导出函数：`execSearchKernel`、`execXSearchKernel`、`execBiliSearchKernel`、`execEhBrowseKernel`、`execSandboxOpKernel`（7 操作）、`execRepoFsKernel`（4 操作）、`execLocalDrawKernel`、`execQwenDrawKernel`、`execWanGifKernel`（将原轮级 `draw_uncertain` / `browserMaxPerRound` 机械约束抽象为接收 `scopeKey: string` 参数，主鱼传 `roundId`、子代理传 `jobId`）

- [ ] **Step 1: Write the failing test**

在 `test/agent-bundle-and-kernels.test.ts` 编写用例：
1. `loadAgentBundle` 能从临时 `agents/<name>/` 目录读取 `system.md` + `tools.json`，缺文件/空文件/非法 JSON 直接抛错。
2. 验证抽出的核心纯函数在传入显式 `scopeKey`（不依赖 `LiveDoc`）时行为与原工具一致，且 `draw_uncertain` 禁重 POST 机械锁按 `scopeKey` 独立隔离生效。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/agent-bundle-and-kernels.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `loadAgentBundle` 并完成内核纯函数抽取**

将闭包内逻辑最小化提取为导出函数（原 `tool.ts` 直接调用它，不改变任何工具面注册和既有语义）。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS（全量现有单测零破坏）

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add src/prompt/index.ts src/tools/ test/agent-bundle-and-kernels.test.ts
"$GIT" commit -m "refactor(tools): 抽离通用loadAgentBundle与底层工具纯内核导出"
```

---

## Wave 2 · 新闻独立化与画师 Agent（Task 5 & Task 6 文件零重叠，支持 2 路并行）

### Task 5: 独立新闻 Agent + 移除 10 分钟准备窗口、`newsFreezeStage`、`news_prepare` 与 `silentOf`

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/news/system.md`、`agents/news/tool.json`
- Create: `src/external/news-agent.ts`
- Modify: `src/prompt/index.ts:100-165`（移除 `prompt/news-digest.md` 读取，登记 `agents/news/` 校验）
- Delete: `prompt/news-digest.md`、`src/external/news-freeze.ts`、`src/tools/news_prepare/`
- Modify: `src/external/news-runs.ts:15-75,130-195` & `src/external/news-job.ts:60-135,280-350`（简化状态机去除 `preparationMinutes`/`publishAt` 10 分钟等待，改为抓料→改写→校验→立即 `fish.enqueue(..., { recordTranscript: true })` 记入 `fish.outbound` 并 `drain`；`recover()` 对升级后库内残留的旧 `preparing`/`prepared` 状态平滑收口，保留单次运行硬超时与重试）
- Modify: `src/external/news-runtime.ts`（改调 `runNewsSubagent`，删 `freezes`/`assertAdmission`/`holdBurstForNews`/`sendNewsPreparingReplies`/`prepareNewsFromTool`）
- Modify: `src/index.ts:32,53`、`src/inbound/pipeline.ts:131,334-365,496`、`src/app/runtime.ts:65,94-96,124,173,185`
- Modify: `src/app/rounds.ts:35,115-116,135-137,155-157,199,213-214,240-241,293-294,365-366,459-460,660-688,807-808`（彻底删掉冻结导入、准入断言、`holdBurstForNews`、`silentOf`）
- Modify: `src/app/boot.ts:90,289`、`src/tools/say-shared.ts:95-97`、`src/tools/types.ts:78-79,229-237`、`src/fish/types.ts:160-161,193`、`src/fish/tool-surface.ts:74-75`、`src/fish/prompt-inspect.ts:706`、`src/tools/loader.ts:50,94`
- Modify: `src/news-config.ts:52,66`、`src/fish-config.ts:795-809,896,967,1010`、`fish.config.example:20,84`、`src/tools/config/TOOL.md:34`（四处同步移除 `preparationMinutes`）
- Modify: `prompt/messages.md:75-85`（删 `news_preparing_reply`）、`scripts/prompts.ts`、`scripts/news-real-model-smoke.ts`
- Test: `test/news-agent.test.ts`（Create），同步更新 `test/index-registration.test.ts:30`、`test/news-preparation.test.ts`、`test/news-runtime-module.test.ts`、`test/tools.test.ts`、`test/prompts.test.ts`、`test/fish-config-schema.test.ts`、`test/channel-pipeline.test.ts`、`test/engage-free.test.ts`、`test/deps.test.ts`、`test/model-input-templates.test.ts`

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "news")`、`resolveSubagentModelChain(..., "news")`、`validateNewsDigest`、`renderNewsBroadcast`、`fish.enqueue(..., { recordTranscript: true })`
- Produces: `runNewsSubagent(opts: NewsSubagentOptions): Promise<{ ok: true; draft: NewsDigestDraft; usage: SubagentUsageEntry[] } | { ok: false; reason: string; usage: SubagentUsageEntry[] }>`

- [ ] **Step 1: Write the failing test**

在 `test/news-agent.test.ts` 编写用例：
1. `runNewsSubagent` 注入目标群当前人格文本与候选清单（零 `Conversation` 依赖），调 `submit_news_digest` 通过 `validateNewsDigest` 返回 `ok: true`；首次结构校验失败同轮自纠 1 次。
2. 新闻定时任务触发后立即抓料→独立改写→经 `fish.enqueue(..., { recordTranscript: true })` 写 `fish.outbound` 并 `drain` 发布，无需等 10 分钟，期间群聊消息零冻结；旧库残留 `preparing`/`prepared` 记录经 `recover()` 平滑收口。
3. 验证 `fish-config` 无 `preparationMinutes`、`src/index.ts` 无 `newsFreezeStage`、`loadToolSurface` 无 `news_prepare`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/news-agent.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现独立新闻 Agent 并彻底拆除冻结闸与 10 分钟窗口**

按 Files 清单完成代码、配置四处同步、prompt 与脚本更新。

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add -A
"$GIT" commit -m "refactor(news): 拆出独立新闻Agent并移除10分钟冻结窗口"
```

---

### Task 6: 实现画师 Agent（收拢 5 生图/词表工具，成功直发、失败回注）

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/draw/system.md`、`agents/draw/tools.json`
- Create: `src/subagents/draw/index.ts`
- Create: `src/subagents/draw/tools.ts`（消费 Task 4 导出的 `execLocalDrawKernel`/`execQwenDrawKernel`/`execWanGifKernel`、`runDrawRemote`、`findCharacters`/`searchTags`）
- Create: `src/subagents/draw/dispatch-tool.ts`（实现 Spec §2.2 精确 Schema `{ prompt, mode?, refs?, aspect_ratio? }`；同步校验热开关/参考图围栏/并发槽，同步快照 `bypassOf(round)` 与 `triggerOf(round)`，按 `jobId` 强制 `draw_uncertain` 禁重 POST；主鱼本轮自行 `say_words` 告知群友，不发机械 `working_draw` 回执）
- Test: `test/subagent-draw.test.ts`（Create）

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "draw")`、`AsyncJobCoordinator`、`resolveSubagentModelChain(..., "drawer")`、`deliverDrawRemote`
- Produces:
  - `runDrawSubagent(input: DrawSubagentInput): Promise<DrawSubagentResult>`
  - `createDispatchDrawTool(manifest, deps)`（由 Task 12 的 `src/tools/dispatch_draw/` 薄壳接入 `FACTORIES`）

- [ ] **Step 1: Write the failing test**

在 `test/subagent-draw.test.ts` 编写用例（覆盖 Review Focus #5）：
1. **成功直发不唤醒主鱼**：画师内部调 `tags` 查角色词 → 出图成功后经 `deliverOutbound` 写入 `fish.outbound` + `outbox` 直发，且零主鱼回注轮、用量正常入账。
2. **失败脱敏回注主鱼**：任一通道非停机失败时，不向群里直发报错，而是经 `AsyncJobCoordinator` 脱敏回注主鱼开新轮。
3. **轮级机械状态保留 & `/draw` 隔离**：派单同步快照 `bypassOf`（`pos:`/`neg:`）传入本地生图；同 `jobId` 提交状态不明（`draw_uncertain`）机械禁止二次 POST；本地 `draw`/`qwen_draw` 共享 `engine.ts` 单飞锁；`/draw`、`/draw-direct` 既有单测零受影响。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-draw.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/draw/` 与 `src/subagents/draw/`**

严格按 Spec §2.2 精确参数 Schema 与 §3.3 约束实现，不触碰 `src/tools/`、`src/commands/draw.ts` 与 `src/prompt/index.ts`。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/draw/ src/subagents/draw/ test/subagent-draw.test.ts
"$GIT" commit -m "feat(draw): 封装异步画师Agent实现成功直发与失败回注"
```

---

## Wave 3 · 重工具 Subagent 拆包（Tasks 7 / 8 / 9 / 10 严格文件正交，支持 4 路并行）

> **并行契约**：本波次 4 个任务均**只新建**各自 `agents/<name>/`、`src/subagents/<name>/` 及对应测试，**只读消费 Task 4 抽出的内核导出与 `loadAgentBundle`**，严禁修改任何共享文件，确保 4 路真并行且每路独立跑 `npm test` 全绿。

### Task 7: 实现全网调研 & 浏览 Agent（`research`）

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/research/system.md`、`agents/research/tools.json`
- Create: `src/subagents/research/index.ts`
- Create: `src/subagents/research/tools.ts`（消费 `execSearchKernel`/`execXSearchKernel`/`execBiliSearchKernel`/`runBrowserSubagent`/`execSandboxOpKernel`[仅 read/grep]/可选只读 `slang_lookup`；`browserMaxPerRound` 按 `jobId` 机械限制）
- Create: `src/subagents/research/dispatch-tool.ts`（精确 Schema：`{ task: string, urls?: string[] }`）
- Test: `test/subagent-research.test.ts`（Create）

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "research")`、`AsyncJobCoordinator`、`resolveSubagentModelChain(..., "research")`
- Produces: `runResearchSubagent`、`createDispatchResearchTool`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-research.test.ts` 编写用例（覆盖 Review Focus #4）：
1. 编排闭环：`search` → `browser` 抓包落沙盒 → 只读 `sandbox_read` 翻片 → 精炼总结。
2. **`seen-links` 严格白名单**：只有 `search`/`x_search`/`bili_search` 结构化来源 URL 与 `browser` 核验的 `verifiedFinalUrls` 进入 `outcome.verifiedUrls`；`sandbox_read` 内容与总结正文里的未核验 URL 绝不进入 `outcome.verifiedUrls`。
3. 浏览器全局单飞锁、`finally` 清场与按 `jobId` 步数/次数限额均机械生效。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-research.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/research/` 与 `src/subagents/research/`**

按 Spec §2.2 与 Interfaces 实现。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/research/ src/subagents/research/ test/subagent-research.test.ts
"$GIT" commit -m "feat(subagents): 实现异步全网调研与浏览Agent"
```

---

### Task 8: 实现 EH 专职 Agent（`eh`）

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/eh/system.md`、`agents/eh/tools.json`
- Create: `src/subagents/eh/index.ts`
- Create: `src/subagents/eh/tools.ts`（消费 `execEhBrowseKernel`）
- Create: `src/subagents/eh/dispatch-tool.ts`（精确 Schema：`{ task: string, url?: string }`）
- Test: `test/subagent-eh.test.ts`（Create）

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "eh")`、`AsyncJobCoordinator`、`resolveSubagentModelChain(..., "eh")`
- Produces: `runEhSubagent`、`createDispatchEhTool`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-eh.test.ts` 编写用例：
1. EH Agent 后台完成检索/翻页/抓原图落 `mediaRoot/eh`，返回 `summary`、`mediaPaths` 与显式核验的 `verifiedUrls`。
2. Cookie 绝不泄露给子代理上下文或回注摘要；未核验链接绝不进 `verifiedUrls`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-eh.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/eh/` 与 `src/subagents/eh/`**

按 Spec §2.2 与 Interfaces 实现。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/eh/ src/subagents/eh/ test/subagent-eh.test.ts
"$GIT" commit -m "feat(subagents): 实现异步EH专职Agent"
```

---

### Task 9: 实现沙盒工程师 Agent（`sandbox`）

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/sandbox/system.md`、`agents/sandbox/tools.json`
- Create: `src/subagents/sandbox/index.ts`
- Create: `src/subagents/sandbox/tools.ts`（消费 `execSandboxOpKernel` 全部 7 个操作）
- Create: `src/subagents/sandbox/dispatch-tool.ts`（精确 Schema：`{ task: string, inputFiles?: string[] }`）
- Test: `test/subagent-sandbox.test.ts`（Create）

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "sandbox")`、`AsyncJobCoordinator`、`resolveSubagentModelChain(..., "sandbox")`
- Produces: `runSandboxSubagent`、`createDispatchSandboxTool`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-sandbox.test.ts` 编写用例：
1. 完整闭环：按 `(chatKey × persona)` 匿名 `sessionId` 执行 `sandbox_import` → `sandbox_write` → `sandbox_exec`（报错后 `sandbox_edit` 自修重跑）→ `sandbox_export`，返回精炼结论与导出路径。
2. 安全红线：`sandbox_import` 双侧路径硬封禁不变；`outcome.verifiedUrls` 恒为空数组；输出经 `sanitizeSandboxOutput` + 双遍 `redactSecrets`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-sandbox.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/sandbox/` 与 `src/subagents/sandbox/`**

按 Spec §2.2 与 Interfaces 实现。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/sandbox/ src/subagents/sandbox/ test/subagent-sandbox.test.ts
"$GIT" commit -m "feat(subagents): 实现异步沙盒工程师Agent"
```

---

### Task 10: 实现主人代码助理 Agent（`repo`，仅主人可用）

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/repo/system.md`、`agents/repo/tools.json`
- Create: `src/subagents/repo/index.ts`
- Create: `src/subagents/repo/tools.ts`（消费 `execRepoFsKernel` 4 个操作）
- Create: `src/subagents/repo/dispatch-tool.ts`（精确 Schema：`{ task: string }`；按 `hasAnyMasterConfigured` 决定是否注册；执行入口同步核 `isTriggeredByMaster`）
- Test: `test/subagent-repo.test.ts`（Create）

**Interfaces:**
- Consumes: `runCleanSubagent`、`loadAgentBundle(AGENTS_ROOT, "repo")`、`AsyncJobCoordinator`、`resolveSubagentModelChain(..., "repo")`、`hasAnyMasterConfigured`、`isTriggeredByMaster`
- Produces: `runRepoSubagent`、`createDispatchRepoTool`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-repo.test.ts` 编写用例：
1. 未配置任何平台主人（`hasAnyMasterConfigured === false`）时 factory 返回 `undefined`；非主人调用在同步受理期即拒（不入队）。
2. `read`/`grep`/`tree` 硬封禁 `.env`、`config/auth.json`、`.git`、`node_modules`、`var/cliproxyapi`、`var/browser-profiles`；`write` 仅允许 `/tmp/yugang`；`verifiedUrls` 恒为空。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-repo.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/repo/` 与 `src/subagents/repo/`**

按 Spec §2.2 与 Interfaces 实现。

- [ ] **Step 4: Run full test suite**

Run: `npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/repo/ src/subagents/repo/ test/subagent-repo.test.ts
"$GIT" commit -m "feat(subagents): 实现主人专属异步代码助理Agent"
```

---

## Wave 4 · Context-Fork 入库、工具面统一切换与全静态 Eager 收口（串行）

### Task 11: 迁移 `meme` 凭据链至 `jobId` 并实现 Context-Fork 表情包入库 Agent（含 `gifAutoCollect` 非主人路径）

**Depends on:** `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `agents/meme-ingest/fork.md`
- Create: `src/subagents/meme-ingest/index.ts`（宿主预处理扫 `meme-inbox/` 或校验 `refs` → 单批 ≤8 张 inline 图或 `vision` 图注 → `runForkSubagent` 零改 `tools` 完整前缀输出严格打标 JSON + 校验失败同前缀自纠 1 次 → 宿主确定性循环 `addMeme` 入库）
- Create: `src/subagents/meme-ingest/dispatch-tool.ts`（精确 Schema：`{ task: string, refs?: string[], fromInbox?: boolean }`；实现 Spec §2.2 双态入口硬闸：inbox/非 GIF 必核 `isTriggeredByMaster`，`gifAutoCollect` 开启且全为本轮 `inbound/*.gif` 允许非主人自动收录）
- Modify: `src/tools/meme_import/shared.ts:1-85`（保留兼容别名或同步改为 `jobId` 作用域，供 `AsyncJobCoordinator` 在 `finally` 清理 `clearMemeImportJob(jobId)`）
- Modify: `src/app/rounds.ts:21,311,869-882`、`src/qq/round-input.ts:151`、`prompt/messages.md:140,233`（将 `gifAutoCollect` 三处提示从 `tool_search`/`meme_add` 更新为 `dispatch_meme_ingest`；原 `clearMemeImportRound` 清理迁至 Coordinator `finally`）
- Modify: `scripts/real-model-smoke.ts:69,470`（同步 `meme_import/shared.ts` 函数名）
- Test: `test/subagent-meme-ingest.test.ts`（Create）, `test/meme-import.test.ts`（Modify）

*(注：主鱼直通的 `src/tools/look/tool.ts` 零无关改动，完全保持原样。)*

**Interfaces:**
- Consumes: `captureForkSnapshot`、`runForkSubagent`、`loadAgentForkTemplate(AGENTS_ROOT, "meme-ingest")`、`AsyncJobCoordinator`、`isTriggeredByMaster`、`addMeme`
- Produces: `registerMemeImportJob` / `clearMemeImportJob`、`runMemeIngestSubagent`、`createDispatchMemeIngestTool`

- [ ] **Step 1: Write the failing test**

在 `test/subagent-meme-ingest.test.ts` 编写用例（覆盖 Review Focus #3 与 #4）：
1. **双态权限与换页闸**：非主人调 `fromInbox: true` 或普通非 GIF 图被同步拒；`gifAutoCollect: true` 且 `refs` 全为本轮 `inbound/*.gif` 时允许非主人入队（关闭 `gifAutoCollect` 时拒）；`isCompacting` 时返回 `subagent_busy_compacting`。
2. **完整前缀蹭缓存 + 图片分批 + 越权拦截 + 批量打标入库**：派单同步截取已剥离未完成尾部的 `ForkContextSnapshot`；`runForkSubagent` 调用 `deps.models.streamSimple` 不额外传 `systemPrompt`/`tools`；模拟 12 张图时按 ≤8 张分批处理；模型尝试调 `say_words` 被机械拦截返回 `fork_tool_blocked`；首次输出缺一级情绪词时同前缀自纠 1 次通过，宿主循环 `addMeme` 入库；`finally` 自动清理 `clearMemeImportJob(jobId)`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/subagent-meme-ingest.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `agents/meme-ingest/`、`src/subagents/meme-ingest/` 与 `gifAutoCollect` 提示更新**

按 Files 与 Interfaces 清单完成实现。

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add agents/meme-ingest/ src/subagents/meme-ingest/ src/tools/meme_import/shared.ts src/app/rounds.ts src/qq/round-input.ts prompt/messages.md scripts/real-model-smoke.ts test/subagent-meme-ingest.test.ts test/meme-import.test.ts
"$GIT" commit -m "feat(meme): 实现Context-Fork表情包入库Agent并保留gifAutoCollect路径"
```

---

### Task 12: 统一切换主鱼工具注册面、接入 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 并更新 `zero-egress-nudge`

**Depends on:** `Task 5`, `Task 6`, `Task 7`, `Task 8`, `Task 9`, `Task 10`, `Task 11`

**Files:**
- Create: `src/tools/{dispatch_draw,dispatch_research,dispatch_eh,dispatch_sandbox,dispatch_repo,dispatch_meme_ingest}/{TOOL.md,schema.json,messages.json,tool.ts}`（极薄四件套壳，Schema 严格对齐 Spec §2.2，转调各自 `src/subagents/<name>/dispatch-tool.ts`）
- Modify: `src/prompt/index.ts`（在 `auditAgents` / `AGENT_FILES` 登记全部 10 个 `agents/` 子目录：`drawer`/`local-draw`/`browser`/`news`/`draw`/`research`/`eh`/`sandbox`/`repo`/`meme-ingest`）
- Modify: `src/tools/loader.ts`（`FACTORIES` 登记 6 个 `dispatch_*`；新增 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 包含 23 个已下沉包——完整保留目录、内核与单测，但不进主鱼 `tools`/`manifests`/中心 messages）
- Modify: `src/tools/catalog.ts:13-23`（`MASTER_ONLY_TOOL_NAMES` 更新为 `config`、`restart`、`watch`、`dispatch_repo`；`dispatch_meme_ingest` 说明由入口双态硬闸管控）
- Modify: `src/fish/tool-surface.ts:162-171`（`withSeenLinkHarvest` 豁免所有 `dispatch_*` 与 `job_control`）
- Modify: `src/egress/zero-egress-nudge.ts:16-21`（核对并更新画图豁免逻辑：因 `dispatch_draw` 同步返回 `accepted` 后要求主鱼本轮 `say_words` 告知群友，不再豁免 `dispatch_draw` 零出口；同步清理主鱼无用 `onDrawStage` 或明确仅保留给 `/draw` 命令）
- Modify: `prompt/runtime.md`、`prompt/messages.md`、`AGENTS.md`
- Test: `test/tools.test.ts`、`test/prompts.test.ts`（同步启用清单、10 个 `agents/` 子目录与 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 校验）

**Interfaces:**
- Consumes: Wave 2–4 的 6 个 `createDispatch*Tool`（`job_control` 已在 Task 3 登记）
- Produces: 收口后的主鱼工具集合（14 直通 + 6 `dispatch_*` + `job_control` + 暂留 `tool_search`[Task 13 移除]；23 个原包在 `SUBAGENT_INTERNAL_TOOL_PACKAGES`，3 个旧停用包仍在 `DISABLED_TOOL_PACKAGES`）

- [ ] **Step 1: Write the failing test**

更新 `test/tools.test.ts` 与 `test/prompts.test.ts`：
1. 断言 `loadToolSurface` 启用集合精确为 14 直通 + 6 `dispatch_*` + `job_control`（+ 暂留 `tool_search`），不含任何 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 中的 23 个工具；且 23 个原包仍受完整四件套校验。
2. 断言 `auditAgents` 覆盖全部 10 个 `agents/` 子目录。
3. 断言所有 `dispatch_*` 跳过通用 `withSeenLinkHarvest`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/tools.test.ts test/prompts.test.ts`
Expected: FAIL

- [ ] **Step 3: 建 6 个 `src/tools/dispatch_*/` 薄壳并完成注册切换**

按 Files 清单落盘，确保既有 20+ 底层内核测试（`draw-*`、`tags`、`eh-browse`、`sandbox-tool`、`browser-tool`、`x-search`、`bili-search` 等）零搬迁、零破坏。

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add -A
"$GIT" commit -m "refactor(tools): 切换主鱼工具面至异步派单入口并归入子代理内部包"
```

---

### Task 13: 全面移除 `deferred` / `tool_search` / `tool_catalog`，实现全静态 Eager 与 `{ remove: [configReg] }` 会话隔离

**Depends on:** `Task 12`

**Files:**
- Delete: `src/tools/tool_search/`（整包删除）
- Modify: `src/tools/loader.ts:78-185`（删除 `EAGER_TOOLS`、移除 `tool_search`、所有主鱼启用工具均不打 `deferred: true`）
- Modify: `src/tools/catalog.ts`（删除 `renderToolCatalog`，保留 `MASTER_ONLY_TOOL_NAMES`，新增 `PRIVATE_ONLY_TOOL_NAMES = new Set(["config"])` 与 `sessionToolChangeFor(registered: ReadonlyMap<string, ToolRegistration>, chatKey: string | undefined): AgentChange["tools"]`——私聊返回 `null`[恢复全量]，群聊或未知非私聊返回 `{ remove: privateOnlyRegs }`）
- Modify: `src/fish/tool-surface.ts:110-155`（移除 `tool_search`/`tool_catalog_*`/`tool_search_*` 必要文案校验，断言所有启用工具均为 eager）
- Modify: `src/fish/extension.ts:55-96`（删除 `tool_catalog` section）
- Modify: `src/fish/group.ts:63-125`（新建群聊/切人格新建群会话时经 `ConversationCreateOptions.agent.tools = sessionToolChangeFor(registered, chatKey)` 静态剔除 `config`）
- Modify: `src/fish/startup.ts:53-75`（启动对齐存量会话时同步 `configure({ tools: sessionToolChangeFor(registered, chatKey), modelTools: null })`）
- Modify: `src/commands/admin.ts:65-82`（私聊 `/new` 重置时改为重写 `tools: sessionToolChangeFor(registered, chatKey), modelTools: null` 保持一致口径）
- Modify: `prompt/runtime.md:7`、`prompt/messages.md:118-120`（删除 `tool_search` / `tool_catalog` 相关规则与文案）
- Modify: `src/fish/prompt-inspect.ts:566-570,974-1002,1043`、`scripts/prompts.ts`、`scripts/inspect-prompt.ts`、`scripts/real-model-smoke.ts`、`scripts/e2e.ts`、`scripts/itbed/faux/model.ts:94-97`
- Test: `test/static-tool-surface.test.ts`（Create）, `test/tools.test.ts`, `test/prompts.test.ts`, `test/prompt-inspect.test.ts`, `test/watch-state.test.ts`, `test/commands.test.ts`, `test/qq.test.ts`

*(注：保留 `src/tools/config/TOOL.md` 12.3KB 完整白名单表以严守 `AGENTS.md §4` 与 `test/draw-config`/`slang-config`/`draw-remote-config` 守卫；群聊经 `{ remove: [configReg] }` 彻底零加载 `config`。)*

**Interfaces:**
- Consumes: `pi-durable` 的 `ConversationCreateOptions.agent.tools`（类型 `ToolRegistration[] | { remove: ToolRegistration[] } | null`）与 `configure`
- Produces: `PRIVATE_ONLY_TOOL_NAMES`、`sessionToolChangeFor(registered, chatKey)`

- [ ] **Step 1: Write the failing test**

在 `test/static-tool-surface.test.ts` 编写用例（覆盖 Review Focus #1）：
1. **全量静态 Eager**：`loadToolSurface` 返回的全部启用工具满足 `tool.deferred !== true`，不存在 `tool_search`；`extension` 无 `tool_catalog` section。
2. **会话级 `config` 静态隔离（直接断言 `AgentDoc` 落盘的工具名数组）**：
   - 新建群聊会话（`qq:group:10001`）的 `AgentDoc` 工具列表**包含** `say_words`、`look`、`dispatch_draw` 等全部群聊工具，且**不含** `config`；
   - 群聊切换人格新建会话（`qq:group:10001#某人格`）同样**不含** `config`、包含全部群聊工具；
   - `chatKey` 未知时按 fail-closed 同样不含 `config`；
   - 主人私聊会话（`qq:private:999`）及私聊执行 `/new` 后均**包含** `config`；
   - 模拟旧库重启对齐（`installStartupMigrations`）后，存量群聊会话的 `AgentDoc` 自动剔除 `config` 且 `deferred` 归零。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/static-tool-surface.test.ts`
Expected: FAIL

- [ ] **Step 3: 移除 `deferred`/`tool_search`/`tool_catalog` 并落位 `{ remove: [configReg] }` 隔离**

按 Files 清单修改全部源码、提示词、检查脚本与测试守卫。

- [ ] **Step 4: Run full test suite and prompt audit**

Run: `npm test && npm run prompts`
Expected: PASS（诊断矩阵中所有路由 `deferred = 0`，群聊路由不含 `config`）

- [ ] **Step 5: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add -A
"$GIT" commit -m "refactor(tools): 移除deferred与tool_search并改为全静态按会话隔离工具面"
```

---

### Task 14: 端到端集成验证与契约总收口

**Depends on:** `Task 13`

**Files:**
- Create: `test/async-subagents-e2e.test.ts`
- Modify: `AGENTS.md`（最终校对工具分层、无 `deferred`、无新闻 10 分钟窗口等表述）

**Interfaces:**
- Consumes: 全链路 `openFish` + `AsyncJobCoordinator` + 6 派单工具 + `job_control` + 独立新闻 Agent

- [ ] **Step 1: Write end-to-end integration tests**

在 `test/async-subagents-e2e.test.ts` 编写跨组件集成测试（全 mock `models.streamSimple`/IO，零外网依赖）：
1. **调研零阻塞 + 空闲回注 + 防洗白 + 防提权**：群聊触发 `dispatch_research` → 主鱼当轮秒回 → 期间群友发消息主鱼照常聊天（user 尾段带已清洗 `[在途任务]`）→ 调研完成遇忙排队、空闲后自动回注新轮（`trigger.userId === undefined`、带 `originMsgId` 引用、调用主人工具被拒、`say_words` 仅放行 `verifiedUrls`、拒发摘要内未核验 URL）、用量已写入账本。
2. **画师双态交付**：成功路径直发 `outbox` 并落 `fish.outbound`（不唤醒主鱼）；失败路径脱敏回注主鱼开新轮；`/draw` 机械命令照常工作。
3. **Context-Fork 表情包入库 + `gifAutoCollect`**：主人私聊触发 `dispatch_meme_ingest`（零写主库、完整前缀零重复 system、越权工具被拦、批量打标入库并清 `jobId` 凭据）；群聊非主人开启 `gifAutoCollect` 仅可收录 `inbound/*.gif`。
4. **独立新闻 Agent**：定时触发无 10 分钟冻结窗口、群聊不降级、改写完立即进 `outbox` 并记 `fish.outbound`。
5. **停机优雅中止**：`stopAsyncJobs` 先于 `drainOnStop` 终止全部在途任务且零报错回注。

- [ ] **Step 2: Run full verification suite**

Run: `npm test && npm run prompts`
Expected: 100% PASS，无孤儿文件、无文案 key 冲突、无 prompt 诊断 P0 告警。

- [ ] **Step 3: Commit**

```bash
GIT=$(command -v git1 || command -v git)
"$GIT" add test/async-subagents-e2e.test.ts AGENTS.md
"$GIT" commit -m "test(subagents): 补齐异步子代理与全静态工具面端到端集成测试"
```

---

## Independent Plan Review 记录

- **Reviewer:** `plan-reviewer`（Claude Opus 5.5 High，Swarm 只读独立评审）
- **Findings 处置摘要（7 Critical / 12 Suggestion / 9 Minor 全部已核验并落入 Spec 与 Plan）**：
  - **全部 7 项 Critical（C1–C7）均已直接修复**：`AgentChange.tools` 改为 `{ remove: [configReg] }`（C1）；Fork 直调 `deps.models.streamSimple` 不重传 `systemPrompt`/`tools`（C2）；回注轮 `trigger.userId = undefined` 且 `isTriggeredByMaster` 显式拒绝 `subagent_result`（C3）；`dispatch_meme_ingest` 保留 `gifAutoCollect` 非主人 `inbound/*.gif` 豁免并更新三处提示（C4）；保留原 23 工具目录新增 `SUBAGENT_INTERNAL_TOOL_PACKAGES` 零搬迁保内核与单测（C5）；`stopAsyncJobs` 在 `src/index.ts` 注册于 `drainOnStop` 之前（C6）；Task 3 补齐 `loader.ts`/`tools.test.ts` 与全量 `npm test && npm run prompts`（C7）。
  - **全部 12 项 Suggestion（S1–S12）与 9 项 Minor（M1–M9）均已吸收修正**：含 `isConversationBusy` + 外层 `finally` 唤醒 + `injection` 级防合并 + TTL（S1）、Fork 剥离末尾未完成 assistant 消息 + inline 8 图上限（S2）、`bypassOf`/禁重 POST 迁 `jobId`（S3）、`src/external/sanitize.ts` 保留换行与防伪标签（S4）、新增 Task 4 抽纯内核 + `loadAgentBundle` 实现真 Wave 3 并行（S5）、`zero-egress-nudge` 口径对齐（S6）、`prompt-inspect`/`watch-state`/`itbed` 遗漏点补全（S7）、新闻旧状态 `recover()` 与 `recordTranscript: true`（S8）、子代理 `usage` 落账（S9）、每步全量 `npm test`（S10）、Spec 预先钉死 6 个 `dispatch_*` Schema（S11）、切人格回注路由当前活跃会话（S12）。
  - **明确裁定（Intentional Ruling）**：按 S7 反馈，**取消对 `src/tools/config/TOOL.md` 的文档拆瘦身**，保留其 12.3KB 完整受控字段白名单表以严格遵守 `AGENTS.md §4` 与既有配置守卫测试，通过群聊静态 `{ remove: [configReg] }` 已彻底消除 95%+ 群聊场景的 `config` 上下文开销。
