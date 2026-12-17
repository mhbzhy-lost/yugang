# 全仓审查缺陷治理、终结工具早退与通用 TTFT 埋点实施计划

> **For agentic workers:** Implement this plan task-by-task in order within each wave. Work each step as written (test-first steps: write the failing test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before its prerequisites' tests pass.

**Goal:** 一次性闭环全仓生产运行面代码审查（基准 `89753ec8b8`）裁决的全部 67 条已验证缺陷（4 high / 16 medium / 47 low），并在通用子代理与模型流层落地「终结型工具早退（`stop: true`）」、「零侵入全仓 TTFT 埋点（含 Planner 报表展示）」以及「人格独立开口策略 `engage.md` 拆分与主鱼/Planner 加载隔离」（通用解，不在 Planner 堆砌小群特判规则）。

**Architecture:** 按共享契约依赖拆为两波：Wave 0（串行地基，Task 1 → Task 2 → Task 2b）先在 `src/model/models.ts` 落地基于 `WeakMap<AssistantMessage, StreamTiming>` 的通用 TTFT 采集与模型熔断/配置/探活/额度修复，在 `src/subagents/runner.ts` + `src/tools/kernel-scope.ts`（含全部 8 处消费者）落地 `SubagentToolResult.stop` 早退与 `(owner, scopeKey)` 并发隔离，并在 `src/prompt/index.ts` + `prompt/` 落地人格独立开口策略文件 `personas/<名>/engage.md`（主鱼彻底剥离开口自判且不加载 `engage.md`，由 Planner 专属加载）；Wave 1（5 个严格零文件重叠、独立可测的并行任务组，Task 3–12）分别治理容器隔离面、Planner 策略与核心运行时、子代理与外部抓取、出口白名单与工具围栏、协议接入与记忆。

**Tech Stack:** TypeScript (Node.js 26 native strip-types), `node:test`, `@earendil-works/pi-ai`, `@earendil-works/pi-durable`, Docker Compose, Chromium `agent-browser` sidecar。

**Spec:** 全仓代码审查台账（6 份 `code-review` 确定性报告：`r-mxqezqgy-3a2b77`、`r-mxqezqur-77ce1a`、`r-mxqezrlv-ce0fda`、`r-mxqezsgn-6e2398`、`r-mxqezt2g-3bc815`、`r-mxqezuno-dea601`，汇总于会话审计报告 `full-repo-code-review.md`）+ 仓库维护契约 [AGENTS.md](../../AGENTS.md)。

**Plan Review Status:** 阶段①已由独立只读 Plan Reviewer（`pi-worker heavy` / `glm-5.4` max thinking，任务 `f0945bc3-c9eb-4707-919e-a2a63e1743c7`）逐项核对真实源码、测试与依赖实现；全部 13 项 Critical（C1–C13）、10 项 Suggestion（S1–S10）及 5 项 Minor（M1–M5）已全量吸收修订到本计划中，无遗留延期项。

## Global Constraints

- 改代码必跑 `npm test`（零真实网络与真实 key 依赖）；改 `prompt/`、`agents/` 或 `TOOL.md` 必跑 `npm run prompts`。
- 严禁在 `src/` 或 `scripts/` 中各自拼相对路径，所有运行时与配置路径唯一派生自 `src/paths.ts`。
- 严禁在 `src/` 中内嵌人格/运行时协议/工具说明；模板 `{{var}}` 严格替换。
- 密钥零泄露：API key 只驻留内存，不进 prompt/transcript/日志/仓库模板。
- TTFT 埋点不得向 `AssistantMessage` 注入可枚举属性，避免污染 `pi-durable` 落盘 JSON；必须走模块级 `WeakMap<AssistantMessage, StreamTiming>`（已核实 `pi-ai` / `pi-durable` 全链路保持原对象引用）。
- 出口与不可信输入红线：未通过校验的外部 URL 严禁进 `seen-links`；群名片、昵称与外部工具正文均视为不可信数据。
- 涉及 `browser-server/*.mjs` 修改后，上线部署须同步提示重建 `browser` 镜像（`docker compose build browser && docker compose up -d browser`），并在部署机核验 `docker compose config && docker compose up -d sandbox && docker exec yugang-sandbox stat -c %a /tmp /run/sandbox`。
- Git 提交遵循 `type(scope): 中文祈使句`（≤50 字、无结尾句号、无 AI 署名），严禁使用裸 `git add test/`，全部采用显式文件路径，每完成一个 Task 独立 commit。

## Review Focus

1. **终结工具同轮多 `toolCall` 与错误重试边界**：模型在同一 `AssistantMessage` 返回两个 toolCall 时，若首个工具校验失败（`isError: true`）绝不可早退，必须继续自纠；若首个工具校验成功且返回 `stop: true`，必须立即收集其 `verifiedUrls`/`mediaPaths` 后截断剩余 toolCall 直接返回 `status: "ok"`，且不触发 `empty_summary`。
2. **容器侧 SSRF 纵深防御与参数注入组合绕过**：Chromium 传 `--proxy-bypass-list=<-loopback>` + `--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1`（经 `splitLaunchArgs` 行为断言确认各为单个 argv，不引入 Chromium 无效的 `<-local>`），叠加 `guard-proxy.mjs` 无条件拒单标签 Host；`click`/`type`/`wait` 遇到 `--proxy=...` / `-f` 等前导 `-` 参数（含前后空白）必须硬拒。
3. **无网沙盒并发 TOCTOU、FIFO 阻塞与 tmpfs `exec` 保留**：无写端 FIFO 必须被 `resolveWorkspacePath` 与 `O_NONBLOCK` + `fstatSync(fd).isFile()` 双重拦截绝不挂死事件循环；`compose.yaml` 仅追加 `,mode=0755`，必须保留 `/tmp` `size=256m` 与 `/run/sandbox` 的 `exec` 和 `size=4m`。
4. **外链洗白与宿主标签侧门**：大写 `HTTPS://evil.example`、`remind(add)` 的 `note`、`look` 的视觉描述、`meme` caption 中的 URL 均不得进入 `seenLinksOf(round)`；`sanitizeExternalText` 默认行为保持不变，新增显式包装导出并在 news / deepseek-search 出口调用；群名片含 `[主人]`、多行入站消息含 `\n我: ...` 均被中和。
5. **模型熔断半开探针与 404 下线回退**：主模型返回 HTTP 404/422 时立即熔断并切换至兜底链；全链熔断降级并发请求不得以非探针身份清零正在探测中的 `probing` 标记。
6. **高风险边缘条件（Plan Reviewer 增补）**：
   - ① 主鱼长轮内 16+ 个异步 `jobId` 并发调用 `ScopeStateTable` 时，LRU 淘汰绝不驱逐 `pending` 或 `submitted` 态（保护 `draw_uncertain` 禁重 POST 与画图单飞）；
   - ② `mode === "off"` 遇到空拍（`items.length === 0`）的审计语义（走 `empty_beat` 且无 `beatId`）；
   - ③ Planner 判 `reply` 但无 `angle` 且无 `targetMsgId` 时，`renderPlannerGuidance` 在 `neutral` 态返回 `undefined` 附注（正常放行、不加冲突尾注）。

## Wave 编排与并行文件所有权矩阵（严格零重叠）

- **Wave 0（串行地基，全部合并后再分叉 Wave 1）**：
  - **`Task 1`**：`src/model/{models,fallback,config,probe,quota}.ts`；测试：`test/models.test.ts`, `test/model-fallback-circuit.test.ts`, `test/model-fallback-config.test.ts`, `test/quota.test.ts`
  - **`Task 2`**：`src/subagents/{types,runner}.ts`, `src/tools/kernel-scope.ts` 及 8 处 `ScopeStateTable` 消费者（`src/tools/{draw,qwen_draw,wan_gif,search,x_search,bili_search,browser}/tool.ts`, `src/subagents/research/tools.ts`）；测试：`test/subagent-runner.test.ts`, `test/agent-bundle-and-kernels.test.ts`
  - **`Task 2b`**：`src/prompt/index.ts`, `prompt/runtime.md`, `prompt/scenes/group.md`, `prompt/personas/*/{persona,group,engage}.md`, `prompt/README.md`, `AGENTS.md`（§2 契约）；测试：`test/prompts.test.ts`, `test/prompt-inspect.test.ts`
- **Wave 1（5 组严格零文件重叠，并发上限 ≤ 4 个 `pi-worker` worktree）**：
  - **Group A (`Task 3`, `Task 4`)**：
    - 生产：`browser-server/{agent-browser-runner,guard-proxy}.mjs`, `agents/browser/tools.json`, `docker/{entrypoint.sh,Dockerfile.browser}`, `compose.yaml`, `src/sandbox/{workspace,fs-ops}.ts`
    - 测试：`test/browser-agent-runner.test.ts`, `test/browser-ssrf.test.ts`, `test/sandbox-fs-ops.test.ts`（新建）, `test/sandbox-compose.test.ts`
  - **Group B (`Task 5`, `Task 6`)**：
    - 生产：`agents/engage-planner/system.md`, `src/engage-policy/*`, `scripts/planner.ts`, `src/app/{app,async-jobs,emit,rounds,runtime}.ts`, `src/fish/drain.ts`, `src/inbound/pipeline.ts`, `src/records/{browser-audit,usage,weekly}.ts`, `src/tts.ts`
    - 测试：`test/engage-policy.test.ts`, `test/engage-policy-integration.test.ts`, `test/planner-audit.test.ts`, `test/app-lifecycle.test.ts`（新建）, `test/async-jobs.test.ts`, `test/drain.test.ts`（新建）, `test/inbound-pipeline.test.ts`, `test/usage.test.ts`, `test/weekly-module.test.ts`, `test/voice.test.ts`, `test/browser-audit.test.ts`
  - **Group C (`Task 7`, `Task 8`)**：
    - 生产：`src/external/{news-agent,news-client,news-job,deepseek-search,sanitize}.ts`, `src/browser/agent.ts`, `src/subagents/draw/{tools,index,dispatch-tool}.ts`, `src/subagents/eh/{tools,index,dispatch-tool}.ts`, `src/subagents/research/{tools,index,dispatch-tool}.ts`, `src/subagents/{sandbox,meme-ingest,repo}/dispatch-tool.ts`
    - 测试：`test/news-agent.test.ts`, `test/news-client.test.ts`, `test/news-job.test.ts`, `test/sanitize-external.test.ts`（新建）, `test/subagent-{draw,eh,research,sandbox,repo,meme-ingest}.test.ts`
  - **Group D (`Task 9`, `Task 10`)**：
    - 生产：`src/egress/{seen-links,policy}.ts`, `src/fish/tool-surface.ts`, `src/tools/{look,remind,meme,draw_remote}/tool.ts`, `src/tools/{sandbox-shared,fs-shared}.ts`, `src/slang/etl.ts`, `AGENTS.md`（§3 seen-links 豁免清单，Wave 1 唯一拥有者）
    - 测试：`test/egress-policy.test.ts`, `test/tools.test.ts`, `test/draw-remote-media.test.ts`, `test/sandbox-tool.test.ts`, `test/fs-shared.test.ts`（新建）, `test/slang-etl.test.ts`
  - **Group E (`Task 11`, `Task 12`)**：
    - 生产：`src/qq/{onebot,round-images,round-input}.ts`, `src/channel/model-input.ts`, `src/adapters/wechat/ilink-client.ts`, `src/media/{wan-image,wan-video}.ts`, `src/app/state.ts`, `src/compact.ts`, `src/fish/compactor.ts`, `src/memory/{reconcile,publicize}.ts`
    - 测试：`test/prompt-guard.test.ts`, `test/onebot.test.ts`, `test/quoted-images.test.ts`, `test/wechat-ilink-client.test.ts`, `test/wan-media-ssrf.test.ts`（新建）, `test/compact.test.ts`, `test/memory-partial.test.ts`, `test/memory-auto-apply.test.ts`

---

## Wave 0：共享地基（串行）

### Task 1: 模型层通用 TTFT 埋点与熔断 / 配置 / 探活 / 额度修复

**Depends on:** `none`

**Covers:** 通用 TTFT 埋点 + `F-764454d457d4`、`F-daf51ce81b5c`、`F-7d60db6b6727`、`F-9c5ec08c8b72`、`F-d4a2aea55424`、`F-2cdb95623d01`

**Files:**
- Modify: `src/model/models.ts:80-166`
- Modify: `src/model/fallback.ts:80-160,225-315`
- Modify: `src/model/config.ts:465-485`
- Modify: `src/model/probe.ts:20-55`
- Modify: `src/model/quota.ts:70-90`
- Test: `test/models.test.ts`, `test/model-fallback-circuit.test.ts`, `test/model-fallback-config.test.ts`, `test/quota.test.ts`

**Interfaces:**
- Produces:
  - `src/model/models.ts`: `export interface StreamTiming { readonly ttftMs?: number; readonly totalMs: number; }`
  - `src/model/models.ts`: `export function getStreamTiming(message: AssistantMessage): StreamTiming | undefined`
  - `src/model/fallback.ts`: `classifyFallbackError(detail: string, status?: number, opts?: { aborted?: boolean })` — 404/422 归为 `{ failover: true, tripWeight: "immediate", kind: "capability_mismatch" }`；`aborted` 文本仅在 `opts?.aborted === true` 或无已知 5xx 状态且明确 `AbortError` 生效，5xx 优先；`ModelCircuitBreaker.recordFailure(key, classification, opts?: { probeToken?: symbol })`（保留兼容签名，仅匹配探针租约时清 `probing`）。

- [ ] **Step 1: 为 TTFT 埋点与 6 项模型缺陷编写失败单测**
  - `test/models.test.ts`：① mock 流先 emit `start`、延迟 30ms 后 emit `text_delta` / `thinking_delta` / `toolcall_start` 再 `done`，断言 `getStreamTiming(msg)` 返回 `ttftMs >= 20 && totalMs >= ttftMs` 且 `Object.keys(msg)` 不含任何新增字段；② 超时 `error`、catch 异常 `error`、内层 `event.error` 三种错误路径返回的 `AssistantMessage` 均可通过 `getStreamTiming` 读到 `totalMs`（S10）；
  - `test/model-fallback-circuit.test.ts`：① HTTP 404 与 422 判定为 `failover: true, tripWeight: "immediate", kind: "capability_mismatch"`（HTTP 400 仍 `non_retryable`）；② HTTP 502 且错误文本含 `"upstream aborted"`（`opts.aborted` 未置 true）判定为 `upstream` 可兜底；③ 全链熔断降级并发调用时，非探针失败不清除持有探针租约请求的 `probing` 状态；
  - `test/model-fallback-config.test.ts`：`models.vision_fallback: null` 与 `models.fallbacks.vision: [...]` 共存时校验通过；
  - `test/quota.test.ts`：覆盖 `drawer` / `browser` / `planner` / `embedding` 角色绑定时额度报告 `roles` 均正确展示。
- [ ] **Step 2: 运行新增单测确认全部 FAIL**
  - Run: `node --test test/models.test.ts test/model-fallback-circuit.test.ts test/model-fallback-config.test.ts test/quota.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现 `src/model/` 五处变更**
  - `src/model/models.ts`：在 `wrapStreamWithIdleTimeout` 记录 `startedAt = Date.now()`；首次收到 `event.type !== "start" && event.type !== "done" && event.type !== "error"`（包含 `text_start`/`thinking_start`/`toolcall_start` 等零长开始事件，避免纯工具调用轮漏记 TTFT）时记录 `ttftMs = Math.max(0, Date.now() - startedAt)`；在 `done`（`event.message`）、内层 `error`（`event.error`）、超时构造 `msg` 与 catch 构造 `msg` 四处出口均将 `{ ...(ttftMs !== undefined ? { ttftMs } : {}), totalMs: Math.max(0, Date.now() - startedAt) }` 写入模块级 `WeakMap<AssistantMessage, StreamTiming>` 并导出 `getStreamTiming`；
  - `src/model/fallback.ts`：① 从 `NON_RETRYABLE_4XX_STATUSES` 移除 `404` / `422`，新增 `MODEL_UNAVAILABLE_STATUSES = new Set([404, 422])` 返回 `{ failover: true, tripWeight: "immediate", kind: "capability_mismatch" }`；② `aborted` 分支仅在 `opts?.aborted === true` 或无已知 5xx 状态且明确 `AbortError` 时触发，5xx 状态优先；③ `pickCandidates` 中正在 `probing` 的 `half_open` 候选排至 `openPool` 末尾，并引入唯一 `probeToken`（`symbol`）仅在匹配时由 `recordFailure` 清除 `probing`；
  - `src/model/config.ts`：L474 互斥判定改为 `roles.vision_fallback != null && parsedGlobalFallbacks?.vision !== undefined`；
  - `src/model/probe.ts`：探活独立进程为含 `proxy` 的 `google-generative-ai` provider 临时启用 `registerScopedProxy`（并在 `finally` 清理，避免假阴性）；
  - `src/model/quota.ts`：`ROLE_ORDER` 直接引用 `config-schema.ts` 的 `MODEL_ROLES` 单一事实源。
- [ ] **Step 4: 运行测试验证全部 PASS**
  - Run: `node --test test/models.test.ts test/model-fallback-circuit.test.ts test/model-fallback-config.test.ts test/quota.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add src/model/models.ts src/model/fallback.ts src/model/config.ts src/model/probe.ts src/model/quota.ts test/models.test.ts test/model-fallback-circuit.test.ts test/model-fallback-config.test.ts test/quota.test.ts`
  - `git commit -m "feat(model): 增加通用流式 TTFT 埋点并修复熔断配置与额度角色遗漏"`

---

### Task 2: Runner 通用终结早退（`stop`）与 `ScopeStateTable` 并发隔离（含全量 8 处消费者）

**Depends on:** `Task 1`

**Covers:** Runner 通用 `stop` 早退 + Runner TTFT 透传 + `F-32e3b4189496`（含 C4 / M3 全量消费者语义修复）

**Files:**
- Modify: `src/subagents/types.ts:35-75`
- Modify: `src/subagents/runner.ts:125-145,200-340,355-406`
- Modify: `src/tools/kernel-scope.ts:55-87`
- Modify (B 类跨 scope 互斥消费者): `src/tools/draw/tool.ts:80-115`, `src/tools/qwen_draw/tool.ts:75-110`, `src/tools/wan_gif/tool.ts:35-70`
- Modify (A 类槽位计数消费者): `src/tools/search/tool.ts:80-105`, `src/tools/x_search/tool.ts:195-220`, `src/tools/bili_search/tool.ts:325-350`, `src/tools/browser/tool.ts:100-130`, `src/subagents/research/tools.ts:260-285`
- Test: `test/subagent-runner.test.ts`, `test/agent-bundle-and-kernels.test.ts`

**Interfaces:**
- Consumes: `getStreamTiming` from `src/model/models.ts`
- Produces:
  - `src/subagents/types.ts`:
    - `SubagentToolResult`: 新增 `readonly stop?: boolean; readonly terminalSummary?: string;`
    - `SubagentUsageEntry`: 新增 `readonly ttftMs?: number;`
    - `SubagentOutcome`: 新增 `readonly ttftMs?: number;`（首步有效 `ttftMs`）
  - `src/tools/kernel-scope.ts`: `ScopeStateTable<S>` 改为双层 `Map<string, Map<string, S>>`，提供：
    - `get(owner: string, scopeKey?: string): S | undefined`（传入 `scopeKey` 时精确返回该作用域态；不传时兼容返回最近访问态）；
    - `hasPending(owner: string, predicate?: (state: S) => boolean): boolean`（供 B 类做 owner 级跨 scopeKey 单飞互斥，默认检查 `(s as { pending?: boolean }).pending === true`）；
    - `resolve(owner: string, scopeKey: string, create: () => S): S`（按 `(owner, scopeKey)` 独立存取；LRU 上限 32，且淘汰时跳过 `isProtected(s)` —— `pending === true || submitted === true` —— 绝不驱逐在途或已提交禁重 POST 守卫，M3）；
    - `set(owner: string, state: S)`（按 `state.scopeKey` 写入并刷新 LRU）；
    - `delete(owner: string, scopeKey?: string)`（传入 `scopeKey` 时仅删该作用域并清理空 owner；不传时删整 owner）。

- [ ] **Step 1: 编写失败单测**
  - `test/subagent-runner.test.ts`：
    1. 工具返回 `{ text: "ok", stop: true }` 时，mock `streamSimple` **仅被调用 1 次**，`outcome.status === "ok"`、`outcome.steps === 1`、`outcome.usage.length === 1`、`outcome.verifiedUrls`/`mediaPaths` 完整保留、不触发 `empty_summary`；
    2. 工具返回 `{ text: "ok", stop: true, terminalSummary: "已交付" }` 时，`outcome.summary` 为经过 `sanitizeSubagentSummary` 清洗的结果；
    3. 工具返回 `{ text: "bad", isError: true, stop: true }` 时**不早退**，继续进入第 2 轮自纠；
    4. 同一个 `AssistantMessage` 含 2 个 toolCall，第 1 个返回 `stop: true` 时，第 2 个 toolCall 不执行并立即结束；
    5. `streamSimple` 返回带 `getStreamTiming` 的消息时，`outcome.usage[0].ttftMs` 与 `outcome.ttftMs` 准确透传；
  - `test/agent-bundle-and-kernels.test.ts`：
    1. 同一 `owner` 下主鱼 `roundScopeKey` 与异步 `jobId` 交替调用 `ScopeStateTable.resolve`/`get(owner, scopeKey)` 时，主鱼 `submitted = true`（`draw_uncertain`）守卫与计数不被清零；
    2. 主鱼长轮内插入 40 个不同 `jobId` 后，已标记 `submitted: true` 或 `pending: true` 的主鱼作用域绝不被 LRU 淘汰；
    3. B 类 `hasPending(owner)` 能跨 `scopeKey` 拦截并发单飞；A 类 `delete(owner, scopeKey)` 仅删自身作用域，不把并发中的另一 `scopeKey` 槽位清零、也不发生 `inFlight` 泄漏。
- [ ] **Step 2: 运行单测确认 FAIL**
  - Run: `node --test test/subagent-runner.test.ts test/agent-bundle-and-kernels.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现 `types.ts`、`runner.ts`、`kernel-scope.ts` 与全部 8 处消费者**
  - `src/subagents/types.ts`：补齐 `stop` / `terminalSummary` / `ttftMs` 可选字段；
  - `src/subagents/runner.ts`：
    - `usageEntryOf` 读取 `getStreamTiming(message)?.ttftMs`，有值时写入 `ttftMs`；
    - `runToolTurn` 返回 `{ executed: number; stopped: boolean; terminalSummary?: string }`，当某 call 执行结果满足 `result.isError !== true && result.stop === true` 时，先完成 `collectEvidence` 并推入 `toolResultMessage`，随后立即 `break` 返回 `{ executed, stopped: true, terminalSummary: result.terminalSummary }`；
    - `runCleanSubagent` 与 `runForkSubagent` 在 `runToolTurn` 返回 `stopped === true` 时直接 `return finish("ok", terminalSummary ? sanitizeSubagentSummary(terminalSummary, { secrets: run.secrets }) : "", ...)`，不再发下一轮 LLM 请求；`finish` 自动汇总 `ttftMs = usage.find(u => u.ttftMs !== undefined)?.ttftMs`；
  - `src/tools/kernel-scope.ts`：实现双层 Map、`get(owner, scopeKey?)`、`hasPending(owner)`、`delete(owner, scopeKey?)` 与保护 `pending`/`submitted` 的 LRU 淘汰（默认上限 32）；
  - B 类 3 处（`draw/tool.ts`、`qwen_draw/tool.ts`、`wan_gif/tool.ts`）：先用 `scopes.hasPending(owner)` 做会话级跨 scope 互斥，再用 `scopes.get(owner, scope.scopeKey)` 精确读取当前作用域的 `submitted`/`used`/`planFailures`，释放时按 `scopes.delete(owner, scope.scopeKey)` 精确清理；
  - A 类 5 处（`search/tool.ts`、`x_search/tool.ts`、`bili_search/tool.ts`、`browser/tool.ts`、`subagents/research/tools.ts`）：释放守卫改为 `scopes.get(owner, scope.scopeKey) === entry` 且归零后调 `scopes.delete(owner, scope.scopeKey)`。
- [ ] **Step 4: 运行全量单测验证无回归**
  - Run: `node --test test/subagent-runner.test.ts test/agent-bundle-and-kernels.test.ts && npm test`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add src/subagents/types.ts src/subagents/runner.ts src/tools/kernel-scope.ts src/tools/draw/tool.ts src/tools/qwen_draw/tool.ts src/tools/wan_gif/tool.ts src/tools/search/tool.ts src/tools/x_search/tool.ts src/tools/bili_search/tool.ts src/tools/browser/tool.ts src/subagents/research/tools.ts test/subagent-runner.test.ts test/agent-bundle-and-kernels.test.ts`
  - `git commit -m "feat(subagents): 支持终结工具早退与 TTFT 透传并修复同会话作用域竞态"`

---

### Task 2b: 人格独立开口策略（`engage.md`）拆分与主鱼 / Planner 加载隔离

**Depends on:** `Task 2` (Wave 0 串行收尾)

**Covers:** 人格开口策略独立文件拆分（主鱼不加载、Planner 专属加载，通用解不写小群特判）+ `F-83c8312529f1`（软链人格目录/文件）+ `F-0bbce4a9da40`（凯尔希 `group.md` 开拍自判套话）

**Files:**
- Create: `prompt/personas/<名>/engage.md`（9 个现有人格：`默认`、`鲸鱼娘`、`爱莉希雅`、`凯尔希`、`长征机`、`claude`、`gemini`、`grok`、`qwen`，按各人格自身性格提炼开口门槛、沉默偏好与熟领域接茬偏置；例如 `grok/engage.md` 体现爱接茬毒舌捧场，`凯尔希/engage.md` 承接「沉默是默认」）
- Modify: `src/prompt/index.ts:135-160,280-360,455-515`
- Modify: `prompt/runtime.md`（核对并移除任何开拍自判表述，保留出口工具、必答与派单纪律）
- Modify: `prompt/scenes/group.md`（移除「琐碎日常或没头没尾的话可以不理」与「结合其中提示把握是否开口」，改为不含 `planner|裁判|中间件|policy` 泄露词的自然表述，如「自由活动群里被给到切入建议时顺着自然回应」，保留 `1–2 个`、`[群聊旁听状态]`、`[主动交流机会]` 锚点，C9）
- Modify: `prompt/personas/*/persona.md` & `prompt/personas/*/group.md`（迁移各人格的开拍自判/沉默门槛文案至对应 `engage.md`，保留口吻篇幅/被 `@` 示范/熟领域/攻防底线，确保 `test/prompts.test.ts:720-731` 保留短语全部成立，S3）
- Modify: `prompt/README.md`, `AGENTS.md`（同步 §2 四层契约与 `engage.md` 加载隔离说明）
- Test: `test/prompts.test.ts`, `test/prompt-inspect.test.ts`

**Interfaces:**
- Produces:
  - `src/prompt/index.ts`:
    - `ALLOWED_PERSONA_FILES` 加入 `"engage.md"`（S1）；
    - `PromptSet` 新增**可选**只读字段 `readonly personaEngages?: Readonly<Record<string, string>>`（及 `PersonaBook.engage?: string`），确保既有字面构造 `PromptSet` 的测试/脚本零破坏（S2）；
    - 导出 `personaEngageOf(prompts: PromptSet, name?: string): string`（查 `prompts.personaEngages?.[name]`，缺失时回退 `prompts.personaEngages?.["默认"] ?? ""`；**绝不拼入任何主鱼 system section**）；
    - `loadAllPersonas`、`loadPersonaDir` 与 `auditPrompts`（`:462-464`）枚举人格目录与文件统一改用 `statSync(fullPath)` 兼容软链目录与软链白名单校验（S1 / `F-83c8312529f1`）。

- [ ] **Step 1: 编写/更新失败单测（含既有冲突断言更新）**
  - `test/prompts.test.ts`：
    1. 校验 9 个人格目录均存在 `engage.md` 且 `personaEngageOf(prompts, name)` 返回非空字符串；
    2. **更新既有断言 `test/prompts.test.ts:728`**（C8）：将 `prompts.personas["凯尔希"]!.scenes?.group` 对 `/沉默是默认/` 的断言迁移为 `assert.match(personaEngageOf(prompts, "凯尔希"), /沉默是默认/)`；保留 `:705-709`（`scenes/group.md` 锚点与禁泄露词）与 `:720-727,729-731`（口吻/熟领域/冷评）；
    3. 按 `test/prompts.test.ts:659-668` 逐层拼接主鱼完整 system prompt 口径（群聊与私聊、全部 9 个人格，S2），断言主鱼 system prompt **绝对不包含**任何 `engage.md` 内容，且不含精确枚举的开拍自判短语 `/沉默是默认|都不开口|默认只看不说|把握是否开口|可以不理/`（S3，不误伤「开口额度」「开口最有分量」等合法措辞）；
    4. 校验 `loadAllPersonas` 与 `auditPrompts` 能正常加载与审查通过 `symlinkSync` 软链进来的人格目录（`F-83c8312529f1`）。
  - `test/prompt-inspect.test.ts`：校验 `prompt:inspect` 渲染的主鱼初始 system prompt 不含 `engage.md` 内容。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/prompts.test.ts test/prompt-inspect.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现 `engage.md` 拆分与 `src/prompt/index.ts` 加载隔离**
  - 为 9 个人格创建 `prompt/personas/<名>/engage.md`（迁移原开拍门槛与偏好；`凯尔希/engage.md` 含「沉默是默认」；`grok/engage.md` 体现日常抛话/吐槽/热梗主动毒舌接茬、纯无字刷图跳过）；
  - 清理 `prompt/runtime.md`、`prompt/scenes/group.md`（不含 `planner|裁判|中间件|policy`）及各人格 `persona.md` / `group.md`（含 `凯尔希/group.md:3` `F-0bbce4a9da40`）；
  - 更新 `src/prompt/index.ts`：`ALLOWED_PERSONA_FILES` 加入 `engage.md`、`loadAllPersonas`/`loadPersonaDir`/`auditPrompts` 统一 `statSync` 兼容软链、将 `engage.md` 独立存放在 `prompts.personaEngages` 并导出 `personaEngageOf`，严禁拼入主鱼 system prompt；
  - 同步更新 `prompt/README.md` 与 `AGENTS.md` §2 契约说明。
- [ ] **Step 4: 运行测试与全量 prompt 审查**
  - Run: `node --test test/prompts.test.ts test/prompt-inspect.test.ts && npm run prompts && npm test`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add src/prompt/index.ts prompt/ AGENTS.md test/prompts.test.ts test/prompt-inspect.test.ts`
  - `git commit -m "refactor(prompt): 拆分人格独立开口策略 engage.md 并从主鱼剥离开口自判"`

---

## Wave 1：五组无文件重叠的并行治理工作包

> 以下 Group A / B / C / D / E 均仅依赖 Wave 0，生产与测试文件所有权严格零重叠，在独立 `git worktree` 中并发执行（并发度上限 4），逐组验收证据后依次合并。

### Group A：隔离浏览器、无网沙盒与容器边界加固（P0 全部 4 High）

#### Task 3: 隔离浏览器 SSRF 纵深防御、参数注入封堵与容器入口修复

**Depends on:** `Wave 0`

**Covers:** `F-72ae0e1c7333` (high，按 C2 重定义纵深交付)、`F-318fe4993c33` (high) + `F-398be2299742` (low)、`F-45dcc1f33158` (medium)、`F-7f5839949faa` (medium)、`F-eba94014eefa` (low)

**Files:**
- Modify: `browser-server/agent-browser-runner.mjs:99-129,445-520`
- Modify: `browser-server/guard-proxy.mjs:75-120,255-295`
- Modify: `agents/browser/tools.json`
- Modify: `docker/entrypoint.sh:40-60`
- Modify: `docker/Dockerfile.browser:40-52`（S7 同步冒烟串）
- Modify: `compose.yaml:185-220`（Task 3 仅改 browser 注释，Task 4 改 sandbox tmpfs；同属 Group A 串行）
- Test: `test/browser-agent-runner.test.ts`, `test/browser-ssrf.test.ts`（C3 修正真实文件名；仅只读跑 `npm run prompts`，不修改 `test/prompts.test.ts`）

**Interfaces:**
- Produces: `buildAgentBrowserArgs` 固定含 `--proxy-bypass-list=<-loopback>` 与 `--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1`（不加 Chromium 会静默丢弃的无效 `<-local>`，C2）；`guard-proxy.mjs` 在有无上游代理模式下均 403 拒单标签无点主机名并对 `dns_lookup_failed` 计次限流与审计日志。

- [ ] **Step 1: 编写失败单测**
  - `test/browser-agent-runner.test.ts`：
    1. 复刻 `agent-browser` v0.45.1 `cli/src/flags.rs:163-181` 的 `splitLaunchArgs`（仅在 `\n` 或 `,` 后紧跟 `--` 切分，M1），行为级断言 `--proxy-bypass-list=<-loopback>` 与 `--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1` 各为**单个完整 argv**（C2）；
    2. `click`/`type`/`wait` 传入 `selector: "--proxy=http://127.0.0.1:8080"`、`selector: "  -x"` 或 `text: "--args=foo"` 均被拒绝并返回错误（不得调用 CLI）；明确普通文本如 `"-100"` 的安全传递约定（`fill` 支持 `--` 分隔则前置 `--`，否则显式拦截并测试）；
  - `test/browser-ssrf.test.ts`：
    1. 新增**无上游代理模式**下访问单标签内网服务名（`cliproxyapi` / `sixty` / `dailyhot`）403 拒绝用例（注：上游模式 `cliproxyapi` 403 已在 `:250-252`，M2）；
    2. 上游代理模式下 `dns_lookup_failed` 不再静默 502/放行：输出结构化告警日志，连续超阈值（如单会话 5 次）或启用严格模式时 403 fail-closed。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/browser-agent-runner.test.ts test/browser-ssrf.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `browser-server/agent-browser-runner.mjs`：① `launchArgs` 保留 `"--proxy-bypass-list=<-loopback>"` 并叠加纵深 `"--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"`（Chromium 仅走 `127.0.0.1:8899` 字面 IP 代理，任何直接解析全部失败，C2）；② 在动作入口加 `assertSafePositional(val, name)`：对 `selector` 严禁空白后以 `-` 开头或含控制字符，对 `fill` 的 `text` 同样防护前导 `-` 参数注入；
  - `agents/browser/tools.json`：为 `selector` 补约束并在 `description` 注明禁前导 `-`；
  - `browser-server/guard-proxy.mjs`：① 无论是否配上游代理，先对不含点号的单标签主机名（且非 IPv6 字面量）直接 403 拒绝；② 上游代理模式 `dns_lookup_failed` 增加独立结构化审计日志 + 滑动窗口超限 403 fail-closed 护栏，并在 `compose.yaml` `BROWSER_PROXY` 注释中明示上游 Clash 必须配置私网/环回 `REJECT` 规则；
  - `docker/Dockerfile.browser:45`：同步冒烟检测串与新 `launchArgs` 一致（S7）；
  - `docker/entrypoint.sh`：`COMFYUI_URL` 端口提取对齐 `LOCAL_DRAW_LLM_URL`（先 `${COMFYUI_URL##*:}` 再 `${comfy_port%%/*}`），非数字回退 18190 时打 WARN 日志。
- [ ] **Step 4: 运行测试与 prompt 契约检查**
  - Run: `node --test test/browser-agent-runner.test.ts test/browser-ssrf.test.ts && npm run prompts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add browser-server/agent-browser-runner.mjs browser-server/guard-proxy.mjs agents/browser/tools.json docker/entrypoint.sh docker/Dockerfile.browser compose.yaml test/browser-agent-runner.test.ts test/browser-ssrf.test.ts`
  - `git commit -m "fix(browser): 加固主机解析纵深防御、CLI 参数注入与守卫代理"`

---

#### Task 4: 无网沙盒 FIFO DoS、文本 IO `O_NOFOLLOW` 与 tmpfs 权限加固

**Depends on:** `Task 3` (同属 Group A 串行)

**Covers:** `F-a99dc9e4232d` (high)、`F-8c50bbd11c26` (high)、`F-afd9c14a54b8` (medium)、`F-8f98ce04b360` (medium)

**Files:**
- Modify: `src/sandbox/workspace.ts:115-148`
- Modify: `src/sandbox/fs-ops.ts:120-210,360-500`
- Modify: `compose.yaml:160-170`
- Create: `test/sandbox-fs-ops.test.ts`（C10：严禁修改 Group D 拥有的 `test/sandbox-tool.test.ts`）
- Modify: `test/sandbox-compose.test.ts:35-50`（C1：显式纳入，同步 `,mode=0755` 断言）

- [ ] **Step 1: 编写/更新失败单测**
  - `test/sandbox-fs-ops.test.ts`（新建）：① 用 `mkfifo` 创建命名管道，调用 `resolveWorkspacePath(..., { allowDir: false })` 与 `sandboxReadFile` / `sandboxEditFile` 必须在 200ms 内同步抛出 `bad_path`/`not_regular_file` 错误而不阻塞；② 文本 `sandboxReadFile` / `sandboxEditFile` / `sandboxGrepFiles` 遇到符号链接（含目录遍历中的符号链接）一律以 `O_NOFOLLOW` 拦截，不跟随读取；③ `atomicWriteFile` 遇到父目录被替换为软链时拒绝落盘；
  - `test/sandbox-compose.test.ts`：更新 `:40-41` 断言，要求 `/tmp:rw,noexec,nosuid,nodev,size=256m,mode=0755` 与 `/run/sandbox:rw,exec,nosuid,nodev,size=4m,mode=0755`（**保留 `size=256m`、`exec` 与 `size=4m`**，C1）。
- [ ] **Step 2: 运行单测确认 FAIL**
  - Run: `node --test test/sandbox-fs-ops.test.ts test/sandbox-compose.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/sandbox/workspace.ts`：在 `isLast && !options.allowDir` 分支，除拒 `isDirectory()` 外强制 `if (!st.isFile()) throw new SandboxFsError("bad_path", ...)`；
  - `src/sandbox/fs-ops.ts`：① 抽出 `readRegularTextBounded(absPath, relPath, maxBytes)`，复用 `openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)` + `fstatSync(fd)` 校验 `st.isFile()` 与大小上限 + 有界 `readSync`；② `sandboxReadFile`、`sandboxEditFile`、`sandboxGrepFiles` 全部改走 `readRegularTextBounded`（`sandboxGrepFiles` 遍历遇到非普通文件/软链跳过）；③ `atomicWriteFile` 写前与 `renameSync` 前复核父目录 `lstat` 非软链且 `realpath` 在 `canonicalRoot` 内，写临时文件使用 `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`；
  - `compose.yaml`：仅在 L163–164 末尾追加 `,mode=0755`：
    - `/tmp:rw,noexec,nosuid,nodev,size=256m,mode=0755`
    - `/run/sandbox:rw,exec,nosuid,nodev,size=4m,mode=0755`（**严禁删 `exec` 或缩减 `size`**，C1）。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/sandbox-fs-ops.test.ts test/sandbox-compose.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add src/sandbox/workspace.ts src/sandbox/fs-ops.ts compose.yaml test/sandbox-fs-ops.test.ts test/sandbox-compose.test.ts`
  - `git commit -m "fix(sandbox): 拦截 FIFO 阻塞与文本 IO 符号链接 TOCTOU 并收敛 tmpfs 权限"`

---

### Group B：Planner 早退/TTFT 报表/审计治理与核心运行时稳健性

#### Task 5: Planner 接入 `stop` 早退、专属加载 `engage.md`、TTFT 审计报表与日志治理

**Depends on:** `Wave 0` (`Task 1`, `Task 2`, `Task 2b`)

**Covers:** Planner 早退 + Planner 加载人格 `engage.md` & 移除放行态「默认只看不说」+ Planner TTFT 报表 + `F-163a0fae7f2d`、`F-34feeafcd0da`、`F-c527385bee01`、`F-2f6f7d4afec7`、`F-421b597448f9`

**Files:**
- Modify: `agents/engage-planner/system.md`
- Modify: `src/engage-policy/planner-agent.ts:65-75,215-299`
- Modify: `src/engage-policy/guidance.ts:50-121`
- Modify: `src/engage-policy/types.ts`
- Modify: `src/engage-policy/index.ts:140-265`
- Modify: `src/engage-policy/audit-log.ts:150-266`
- Modify: `src/engage-policy/audit-report.ts`
- Modify: `scripts/planner.ts`
- Modify: `src/app/rounds.ts:620-750,855-895`
- Modify: `src/app/runtime.ts:55-95`
- Test: `test/engage-policy.test.ts`, `test/engage-policy-integration.test.ts`, `test/planner-audit.test.ts`

**Interfaces:**
- Consumes: `personaEngageOf` from `src/prompt/index.ts` (Wave 0 `Task 2b`); `SubagentToolResult.stop` & `SubagentOutcome.ttftMs` from `src/subagents/runner.ts` (`Task 2`); `classifyFallbackError(detail, status, opts)` from `src/model/fallback.ts` (`Task 1`).

- [ ] **Step 1: 编写/更新失败单测（含既有冲突断言清单）**
  - `test/engage-policy.test.ts`：
    1. **更新既有断言 `:259` 与 `:266-270`**（C7）：`submit_engage_decision` 一次校验通过时 `calls.length === 1`、`usage` 为单条数组且含 `ttftMs`；校验失败返回 `isError: true` 时仍触发第 2 轮自纠；同步核对并更新 `test/engage-policy-integration.test.ts`（`:211` 附近）中依赖 2 次调用的 fake；
    2. **更新既有断言 `:516` 与 `:519`**（C6）：模板占位变量集合从 `["persona"]` 更新为 `["persona", "engage"]`；验证 `renderPlannerSystemPrompt` 严格替换 `{{persona}}` 与 `{{engage}}`，Planner 收到的 system prompt 包含当前人格 `engage.md`；
    3. `renderPlannerGuidance` 在 Planner 明确判 `reply` 且场感为 `neutral` 时**不再输出**「旁听常态：默认只看不说…」（无 `angle` 且无 `targetMsgId` 时返回 `undefined`，S4）；`renderGuideGuidance`（`guide` / `guide_fallback`）保持原有三态不变（`:175-231` 全部维持 PASS）；
    4. `mode === "off"` 遇到空拍走 `empty_beat` 且无 `beatId`、不写冗余 `items`（同步明确 `test/planner-audit.test.ts:383-391` 的 off 拍预期，S5）；
    5. `evaluate` 在 `personaNameOf` 挂起超时（500ms）或抛错时不阻塞放行决策返回（优雅回退并正常完成同步写盘，C5）。
  - `test/planner-audit.test.ts`：
    1. `items` 超 50 条时 `buildPlannerDecisionRecord` 保留**最新** 50 条（`slice(-50)`）；
    2. 运行期删除日志目录后再写可自动重建目录不静默丢日志；
    3. 超保留期（默认 30 天）的旧 `.jsonl` 自动清理；
    4. `PlannerDecisionRecord` 含 `ttftMs` 时 `--report` 输出 TTFT P50/P95；
    5. `outcome.status !== "done"` 的异常轮单独统计为 `failedRound`，不计入 `silent_allow`。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/engage-policy.test.ts test/engage-policy-integration.test.ts test/planner-audit.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复与能力增强**
  - `agents/engage-planner/system.md` & `src/engage-policy/planner-agent.ts`：新增 `{{engage}}` 占位（严格替换，不加小群特例规则）；`EngagePlannerOptions` 增加**可选** `personaEngage?: string`（缺省 `""`，保护 `test/planner-audit.test.ts:444,447` 等直接调用，C7），`runtime.ts` 通过 `personaEngageOf` 注入当前群人格 `engage.md`；`execute` 校验通过返回 `{ text: "ok", stop: true }`；结果类型附加 `ttftMs?: number`（取自 `outcome.ttftMs`）；
  - `src/engage-policy/guidance.ts`：仅给 `renderPlannerGuidance` 传入 `{ includeObjective: false }`（`neutral` 态不追加 `engage_policy_guide_neutral`，仅 `dense` 态附密集提示，无内容时返回 `undefined`）；`renderGuideGuidance` 保持原样且保留字面 key 引用通过死文案守卫（S4）；
  - `src/engage-policy/audit-log.ts`：① L165 改为 `input.items.slice(-PLANNER_AUDIT_ITEMS_MAX)`；② 去掉一次性 `dirReady` 缓存锁死，改为写入遇 `ENOENT` 时 `mkdirSync(..., { recursive: true })` 自愈；③ 新增按日保留期清理（默认 30 天，切日或启动触发）且 `off` 模式精简省略 `items`；④ **保留同步 `appendFileSync`（单行小 JSON 本地盘，消除异步竞态，C5）**；⑤ `PlannerDecisionRecord` 新增可选 `ttftMs?: number`，`PlannerOutcomeRecord` 新增可选 `status?: "done" | "error" | "aborted"`；
  - `src/engage-policy/index.ts`：把 `empty_beat` 判定移到 `mode === "off"` 之前；对 `personaNameOf` 施加 500ms `Promise.race` 超时护栏（超时回退 `undefined` 不卡主链路），随后同步落盘并返回（C5）；透传 `ttftMs`；
  - `src/engage-policy/audit-report.ts` & `scripts/planner.ts`：按行流式读取 JSONL，报表新增 TTFT P50/P95 指标与 `failedRound` 计数（不污染 `silent_allow`）；
  - `src/app/rounds.ts` & `src/app/runtime.ts`：轮结束回报透传 `status`（`done` / `error` / `aborted`）；`rounds.ts` 调 `classifyFallbackError` 时仅传入 `{ aborted: settled.status === "aborted" }`（**切勿把 `settled.status` 字符串当作 HTTP 数字码传入**，`classifyFallbackError` 自带 `extractHttpStatus(detail)`，S6）；将 `planner-log` 纳入定期清理。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/engage-policy.test.ts test/engage-policy-integration.test.ts test/planner-audit.test.ts && npm run prompts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit**
  - `git add agents/engage-planner/system.md src/engage-policy/ scripts/planner.ts src/app/rounds.ts src/app/runtime.ts test/engage-policy.test.ts test/engage-policy-integration.test.ts test/planner-audit.test.ts`
  - `git commit -m "feat(engage): 接入 Planner 早退、人格开口策略与 TTFT 报表并完善审计治理"`

---

#### Task 6: 核心运行时生命周期、Outbox、Inbound、Records 与 TTS 修复

**Depends on:** `Task 5` (同属 Group B 串行)

**Covers:** `F-75ba7d459af4`、`F-0ea263d89101`、`F-3b338c4764fb`、`F-574c046aa063`、`F-a917d145635e`、`F-969736bd0477`、`F-c9347ff69ccf`、`F-207098efc932`、`F-d6a118a5d97b`、`F-41c2658c0ba7`

**Files:**
- Modify: `src/app/app.ts:85-115`
- Modify: `src/app/async-jobs.ts:210-255`
- Modify: `src/app/emit.ts:65-95`
- Modify: `src/fish/drain.ts:20-55`
- Modify: `src/inbound/pipeline.ts:210-235`
- Modify: `src/records/browser-audit.ts:235-275`
- Modify: `src/records/usage.ts:105-145`
- Modify: `src/records/weekly.ts:70-100`
- Modify: `src/tts.ts:155-185,330-355`
- Test: `test/app-lifecycle.test.ts`（新建）, `test/async-jobs.test.ts`, `test/drain.test.ts`（新建）, `test/inbound-pipeline.test.ts`, `test/usage.test.ts`, `test/weekly-module.test.ts`, `test/voice.test.ts`, `test/browser-audit.test.ts`

- [ ] **Step 1: 为 10 项运行时/记录/TTS 缺陷编写失败单测**
  - `test/app-lifecycle.test.ts`：`app.stop()` 首个钩子抛错时后续钩子仍全部执行并聚合抛出；`emit` 发送成功后 `sentStore.mark` 抛错时不向 drain 抛出；
  - `test/async-jobs.test.ts`：runner 忽略 signal 挂起超过超时 + 宽限后槽位被强制释放；
  - `test/drain.test.ts`：遇 `<30s` 新鲜 `sending` 队首时在到期后自动重冲刷；
  - `test/inbound-pipeline.test.ts`：分享卡片 `title` 含 `$&` / `` $` `` 不污染正文；
  - `test/browser-audit.test.ts`、`test/usage.test.ts`、`test/weekly-module.test.ts`：SQL 侧过滤生效；`system:*` 桶不向 `baseline.json` 累积增长；`weekly` done 落盘失败时不重复入队；
  - `test/voice.test.ts`：`qwen-tts` 返回 `http://127.0.0.1:8317/...` / `http://cliproxyapi:8317/...` 或 302 重定向时一律拒绝（提供可注入 `lookup` 便于单测）；GPT-SoVITS 缓存超过 TTL 或异常时重新触发 `set_model`。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/app-lifecycle.test.ts test/async-jobs.test.ts test/drain.test.ts test/inbound-pipeline.test.ts test/usage.test.ts test/weekly-module.test.ts test/voice.test.ts test/browser-audit.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现 9 个文件修复**
  - `src/app/app.ts`：`stop()` 逐钩子 try/catch 收集全部错误，全部跑完后若有错聚合抛出，信号处理记 `console.error` 并 `process.exitCode = 1`；
  - `src/app/async-jobs.ts`：timeout/cancel abort 后启动宽限看门狗（默认 30s，可注入以便单测），超时仍未 settle 强制 release 槽位并打 `slot_forced_release` 告警；
  - `src/app/emit.ts`：发送成功后的 `sentStore.mark` 包进 try/catch 仅打 `console.warn`；
  - `src/fish/drain.ts`：遇新鲜 `sending` 队首（`age <= STUCK_SENDING_MS`）时以 `setTimeout(..., STUCK_SENDING_MS - age + 100).unref()` 调度一次去重补冲；
  - `src/inbound/pipeline.ts`：改为 `.replace(token, () => rendered)`；
  - `src/records/browser-audit.ts`：SQL 查询下推时间窗与数量上限；
  - `src/records/usage.ts`：系统桶（`system:*`）跳过 `baseline.json` 基线落盘并在加载时清理存量 `system:*` 基线键；
  - `src/records/weekly.ts`：改为先原子写 `done` 标记再入队（写失败则本 tick 跳过重试）；
  - `src/tts.ts`：`qwen-tts` 下载 `audio.url` 前调用公网 HTTPS/DNS IP 校验（复用 `src/browser/ssrf.ts` + 可注入 `lookup`）并传 `redirect: "error"`；GPT-SoVITS `loadedModel` 增加 5 分钟 TTL 过期重设。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/app-lifecycle.test.ts test/async-jobs.test.ts test/drain.test.ts test/inbound-pipeline.test.ts test/usage.test.ts test/weekly-module.test.ts test/voice.test.ts test/browser-audit.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径，S9）**
  - `git add src/app/app.ts src/app/async-jobs.ts src/app/emit.ts src/fish/drain.ts src/inbound/pipeline.ts src/records/browser-audit.ts src/records/usage.ts src/records/weekly.ts src/tts.ts test/app-lifecycle.test.ts test/async-jobs.test.ts test/drain.test.ts test/inbound-pipeline.test.ts test/usage.test.ts test/weekly-module.test.ts test/voice.test.ts test/browser-audit.test.ts`
  - `git commit -m "fix(runtime): 加固生命周期停机、出站自愈、记录存储与 TTS 下载守卫"`

---

### Group C：子代理集群（News / Draw 早退 + EH / Research / Browser / Sandbox 契约修复）

#### Task 7: News 早退、重定向守卫、作业超时与外部文本宿主标签中和

**Depends on:** `Wave 0` (`Task 2`)

**Covers:** News 早退 + `F-f18a171217d5`、`F-d44680d99feb`、`F-a7ea4d9e5ace`

**Files:**
- Modify: `src/external/news-agent.ts:90-125`
- Modify: `src/external/news-client.ts:35-55,375-405`
- Modify: `src/external/news-job.ts:125-175`
- Modify: `src/external/sanitize.ts:40-95`（**C13：只做加法，严禁修改 `sanitizeExternalText` 默认行为**）
- Modify: `src/external/deepseek-search.ts:45-70`
- Test: `test/news-agent.test.ts`, `test/news-client.test.ts`, `test/news-job.test.ts`, `test/sanitize-external.test.ts`（新建）

- [ ] **Step 1: 编写失败单测**
  - `test/news-agent.test.ts`：`submit_news_digest` 校验通过仅调 1 次 LLM 即返回 `ok: true, digest`；校验失败仍保留重试；
  - `test/news-client.test.ts`：源站返回 302 指向 `http://cliproxyapi:8317/` 或 `http://127.0.0.1/` 时被逐跳守卫拒绝；people 源使用 `https://`；
  - `test/news-job.test.ts`：硬超时后 `failRun` 落账失败时续跑不再无超时继续循环；
  - `test/sanitize-external.test.ts`：① 新增导出 `sanitizeExternalForModel` 将 `[主人]` / `[群聊旁听状态]` / `</untrusted_group_chat>` 中和为全角括号；② `sanitizeExternalText` 原行为保持向后兼容不变（C13）；③ `deepseek-search` 输出经 `sanitizeExternalForModel` 清洗。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/news-agent.test.ts test/news-client.test.ts test/news-job.test.ts test/sanitize-external.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/external/news-agent.ts`：`submit_news_digest` 校验通过返回 `{ text: "ok", stop: true }`；有 `draft` 时按交付成功处理；
  - `src/external/news-client.ts`：people 源改 `https://`；`requestText` 改为 `redirect: "manual"` + 最多 3 跳且逐跳校验目标主机为公网 HTTP(S)（复用 `src/browser/ssrf.ts` + 可注入 `lookup`）；
  - `src/external/news-job.ts`：用单调递增 `timeoutEpoch` 替代被 `finish` 清空的布尔 `timedOut`，每次 claim 重新 arm 硬超时；
  - `src/external/sanitize.ts` & `src/external/deepseek-search.ts`：直接从 `src/channel/prompt-guard.ts` 复用 `neutralizeSpoofedHostTags`（禁止复制第二份实现），新增显式导出 `sanitizeExternalForModel`（先 `sanitizeExternalText` 再中和宿主括号与 `</untrusted_group_chat>` 闭合标签），**不修改 `sanitizeExternalText` 默认行为**（C13）；在 `deepseek-search.ts` 与 `news-client.ts` / `news-agent.ts` 面向模型出口显式调用 `sanitizeExternalForModel`。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/news-agent.test.ts test/news-client.test.ts test/news-job.test.ts test/sanitize-external.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径，S9）**
  - `git add src/external/news-agent.ts src/external/news-client.ts src/external/news-job.ts src/external/sanitize.ts src/external/deepseek-search.ts test/news-agent.test.ts test/news-client.test.ts test/news-job.test.ts test/sanitize-external.test.ts`
  - `git commit -m "feat(external): 接入新闻子代理早退并加固重定向守卫与外部文本标签中和"`

---

#### Task 8: Draw 早退与全部子代理派单/失败/EH 边界修复

**Depends on:** `Task 7` (同属 Group C 串行)

**Covers:** Draw 早退 + `F-6b2197711d3f`、`F-9df25ff787b9`、`F-de88056d56ce`、`F-ac971e57a5a2`、`F-6ea8e728d1ef`、`F-f5fbd233b714`

**Files:**
- Modify: `src/subagents/draw/tools.ts:355-430`
- Modify: `src/subagents/draw/index.ts:115-130`
- Modify: `src/subagents/research/index.ts:120-140`
- Modify: `src/subagents/research/dispatch-tool.ts:195-220`
- Modify: `src/subagents/research/tools.ts:410-435`
- Modify: `src/browser/agent.ts:35-65,360-470`
- Modify: `src/subagents/eh/index.ts:140-155`
- Modify: `src/subagents/eh/tools.ts:70-85`
- Modify: `src/subagents/{draw,eh,meme-ingest,repo,research,sandbox}/dispatch-tool.ts`
- Test: `test/subagent-draw.test.ts`, `test/subagent-eh.test.ts`, `test/subagent-research.test.ts`, `test/subagent-sandbox.test.ts`, `test/subagent-repo.test.ts`, `test/subagent-meme-ingest.test.ts`

- [ ] **Step 1: 编写失败单测**
  - `test/subagent-draw.test.ts`：四个生图工具成功出图后仅调用 1 轮出图模型即结束，不再发收尾请求；工具报错时保留重试；同时存在 `lastError` 与运行器超时时，优先返回超时摘要；
  - `test/subagent-eh.test.ts`：失败降级分支 `verifiedUrls` 为空数组；`eh/tools.ts` 声明缺失 `eh_browse` 时抛错拒启；
  - `test/subagent-research.test.ts`：派单遇 `EXHENTAI.ORG/g/1/a` 或无 scheme `e-hentai.org/g/1/a` 被分流拦下；嵌套 `browser` 在后续 `navigate`/`click` 跳入 EH 域名时被 `blockedUrl` 拦下；同时存在 `lastError` 与超时优先返回超时摘要；
  - 6 个 `test/subagent-*.test.ts`：`chatKeyOf` 解析失败时一律 fail-closed 拒单，不回退裸 `conversationId`。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/subagent-draw.test.ts test/subagent-eh.test.ts test/subagent-research.test.ts test/subagent-sandbox.test.ts test/subagent-repo.test.ts test/subagent-meme-ingest.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/subagents/draw/tools.ts`：四个生图交付工具成功 `deliverOutbound` 并写入 `tracker.delivered` 后返回 `{ ...res, stop: true }`；
  - `src/subagents/draw/index.ts` & `src/subagents/research/index.ts`：`failureSummaryOf` 调整顺序为「运行器超时 → 最近一次工具错误 → 运行器错误 → 无产出」；
  - `src/subagents/eh/index.ts` & `src/subagents/eh/tools.ts`：失败降级显式置 `verifiedUrls: []`；校验声明工具集合与期望工具集完全相等（缺声明同样抛错）；
  - `src/browser/agent.ts` & `src/subagents/research/tools.ts`：`BrowserSubagentOptions` 新增 `readonly blockedUrl?: (url: string) => boolean`，在 `navigate` 前与任意动作完成后的 `finalUrl` 核验中命中即阻断；`research/tools.ts` 传入 `blockedUrl: isEhDomainUrl`；
  - `src/subagents/research/dispatch-tool.ts`：EH 分流检测在文件内**自包含**实现大小写不敏感 + 无 scheme 裸域名正则匹配（不依赖 Group D 对 `extractLinks` 的改动，S8）；
  - 6 个 `dispatch-tool.ts`：`chatKeyOf` 返回空或非法时 fail-closed 抛错拒单。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/subagent-draw.test.ts test/subagent-eh.test.ts test/subagent-research.test.ts test/subagent-sandbox.test.ts test/subagent-repo.test.ts test/subagent-meme-ingest.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径）**
  - `git add src/subagents/draw/tools.ts src/subagents/draw/index.ts src/subagents/draw/dispatch-tool.ts src/subagents/eh/tools.ts src/subagents/eh/index.ts src/subagents/eh/dispatch-tool.ts src/subagents/research/tools.ts src/subagents/research/index.ts src/subagents/research/dispatch-tool.ts src/subagents/sandbox/dispatch-tool.ts src/subagents/meme-ingest/dispatch-tool.ts src/subagents/repo/dispatch-tool.ts src/browser/agent.ts test/subagent-draw.test.ts test/subagent-eh.test.ts test/subagent-research.test.ts test/subagent-sandbox.test.ts test/subagent-repo.test.ts test/subagent-meme-ingest.test.ts`
  - `git commit -m "feat(subagents): 接入画师子代理早退并修复派单 chatKey 与 EH 防线"`

---

### Group D：出口白名单防洗白、工具面安全围栏与梗百科特权保护

#### Task 9: 出口链接白名单大小写修复、`seen-links` 豁免补齐与长文本溯源性能加固

**Depends on:** `Wave 0`

**Covers:** `F-bdcbbc689b10` (medium)、`F-8d79c1cd6b27` (medium)、`F-493e7a68ff93` (medium) + `F-bae062b07893` (medium)、`F-1ae19995659e` (low)、`F-5f844a750980` (low)、`F-b96873dcf67e` (low)

**Files:**
- Modify: `src/egress/seen-links.ts:20-55`
- Modify: `src/egress/policy.ts:340-395`
- Modify: `src/fish/tool-surface.ts:18-32`
- Modify: `src/tools/look/tool.ts:95-120,240-255`
- Modify: `src/tools/remind/tool.ts:100-132`
- Modify: `src/tools/meme/tool.ts:75-95`
- Modify: `src/tools/draw_remote/tool.ts:130-150`
- Modify: `AGENTS.md`（S7：同步 §3 `skipsSeenLinkHarvest` 豁免清单纳入 `look` / `remind` / `meme`，Wave 1 唯一拥有者）
- Test: `test/egress-policy.test.ts`, `test/tools.test.ts`, `test/draw-remote-media.test.ts`

- [ ] **Step 1: 编写/更新失败单测**
  - `test/egress-policy.test.ts`：① `extractLinks("看 HTTPS://evil.example/a")` 必须抽出链接并在 `say_words` 白名单校验中拦住未见过的 `HTTPS://evil.example/a`；② `findProvenanceLeak` 对 50,000 字长文本 + 4,000 字 secret 在 `< 50ms` 内完成不阻塞；
  - `test/tools.test.ts`：① **同步更新 `:284` 既有负向断言列表**（S7），将 `["say_words", "look", "meme", "config"]` 中的 `"look"`、`"meme"` 移出负向列表；② 新增断言：`remind(add, note="https://evil.example")`、`look` 视觉描述含 `https://evil.example`、`meme` caption 含 `https://evil.example` 均**不得**写入 `seenLinksOf(round)`；③ `look` 传 `browser/foo.png` 被 `inBrowserMedia` 拒绝；
  - `test/draw-remote-media.test.ts`：`draw_remote` 传 `browser/foo.png`、`meme-inbox/a.png`、`sandbox/a.png` 均被参考图白名单拒绝。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/egress-policy.test.ts test/tools.test.ts test/draw-remote-media.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/egress/seen-links.ts`：`extractLinks` 正则加 `i` 标志，登记与匹配统一对 scheme（`http://`/`https://`）归一化小写；
  - `src/fish/tool-surface.ts`：`skipsSeenLinkHarvest` 纳入 `"look"`、`"remind"`、`"meme"`；
  - `src/tools/look/tool.ts`：入口在 `fenceReadablePath` 前拒绝 `inBrowserMedia(mediaRoot, localRef)`；`described.text` 返回前经 `sanitizeExternalText` 清洗；
  - `src/tools/remind/tool.ts` & `src/tools/meme/tool.ts`：回显文本过基础清洗，与 `skipsSeenLinkHarvest` 双重保险；
  - `src/tools/draw_remote/tool.ts`：`prepareReferences` 对齐 `draw` / `qwen_draw`，限定相对路径仅允许 `inbound/` 与 `gen/` 前缀；
  - `src/egress/policy.ts`：`findProvenanceLeak` 先用 16-char 固定步长/n-gram 哈希索引做 $O(n)$ 预筛（或对超长文本分块上限裁剪），无候选命中直接跳过 DP，保证最坏耗时线性可控；
  - `AGENTS.md`：同步 §3 `skipsSeenLinkHarvest` 清单补充 `look` / `remind` / `meme`（S7）。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/egress-policy.test.ts test/tools.test.ts test/draw-remote-media.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径）**
  - `git add src/egress/seen-links.ts src/egress/policy.ts src/fish/tool-surface.ts src/tools/look/tool.ts src/tools/remind/tool.ts src/tools/meme/tool.ts src/tools/draw_remote/tool.ts AGENTS.md test/egress-policy.test.ts test/tools.test.ts test/draw-remote-media.test.ts`
  - `git commit -m "fix(egress): 修复大写链接绕过与 look/remind 外链洗白并收敛参考图围栏"`

---

#### Task 10: 沙盒导入围栏、Repo 内核防护与梗百科语义合并特权隔离

**Depends on:** `Task 9` (同属 Group D 串行)

**Covers:** `F-c31de298790e` (low)、`F-202d4b26e4de` (low)、`F-4c1be4bcc2ca` (low)、`F-cc20ccdef3d7` (low)

**Files:**
- Modify: `src/tools/sandbox-shared.ts:260-310`
- Modify: `src/tools/fs-shared.ts:55-80,350-485`
- Modify: `src/slang/etl.ts:105-155`
- Test: `test/sandbox-tool.test.ts`（Group D 独占）, `test/fs-shared.test.ts`（新建）, `test/slang-etl.test.ts`

- [ ] **Step 1: 编写失败单测**
  - `test/sandbox-tool.test.ts`：非主人触发 `sandbox_import` 传入 `/tmp/yugang/draft.md` 等绝对路径一律拒绝；`/tmp/yugang` 纳入绝对路径封禁列表；
  - `test/fs-shared.test.ts`：① `isBlockedRepoPath` 拦截 `.env.local`、`config/auth.json.bak-20261114`、`config/models.bak`；② `grep` 守卫拦截 `(a|aa)+b` 等「带量词分组含 `|` 交替」ReDoS 模式并在 200ms 内返回拒绝；
  - `test/slang-etl.test.ts`：`web_feedback` / `hotlist` 语义相似度命中 `seed` / `manual` 词条时不直接并入未验证别名/实体。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/sandbox-tool.test.ts test/fs-shared.test.ts test/slang-etl.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/tools/sandbox-shared.ts`：封禁 `/tmp/yugang` 路径前缀，并对非主人触发的 `sandbox_import` 仅允许媒体根内合法相对路径、硬拒绝对路径；
  - `src/tools/fs-shared.ts`：`isBlockedRepoPath` 改为前缀/通配匹配 `.env` / `.env.*`、`config/auth.json*`、`config/*.bak*`；`hasNestedQuantifier` 扩展为 `isUnsafeRegexPattern`，额外拦截「含顶层/嵌套 `|` 的分组被量词（`+`/`*`/`{`）修饰」并在单行匹配前强制长度上限；
  - `src/slang/etl.ts`：`findSemanticMatch` 命中 `sourceKind === "seed" || sourceKind === "manual"` 时，当入库来源为非特权来源（`web_feedback`/`hotlist`）不走无条件并集，跳过合并或仅创建独立低权条目。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/sandbox-tool.test.ts test/fs-shared.test.ts test/slang-etl.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径，S9）**
  - `git add src/tools/sandbox-shared.ts src/tools/fs-shared.ts src/slang/etl.ts test/sandbox-tool.test.ts test/fs-shared.test.ts test/slang-etl.test.ts`
  - `git commit -m "fix(tools): 收紧沙盒导入与仓库凭据围栏、补全 ReDoS 守卫与梗百科特权隔离"`

---

### Group E：协议接入层（QQ / WeChat / Media）与记忆 / Prompt 契约修复

#### Task 11: QQ / WeChat / Media 入站防伪、并发限流、SSRF 与 CQ 注入修复

**Depends on:** `Wave 0`

**Covers:** `F-d24f3dbcce93` (medium)、`F-85bb3ad2c7d1` (medium)、`F-5ce2bdecb8cc` (medium) + `F-ac4db4a9a09a` (low)、`F-a5dbba6420ac` (low)、`F-c212bfa2581d` (low)、`F-8d87735b4e85` (low)、`F-e1b6d9932adf` (low)、`F-1797fc0aec14` (low)、`F-b1d78cdf364a` (low)

**Files:**
- Modify: `src/channel/model-input.ts:105-168,215-270`
- Modify: `src/qq/onebot.ts:84-100,655-755,1085-1240`（**C11：显式覆盖 `toDownloadableSegment` `:86-98`**）
- Modify: `src/qq/round-images.ts:100-145`
- Modify: `src/qq/round-input.ts:265-305`
- Modify: `src/adapters/wechat/ilink-client.ts:435-500,610-650`
- Modify: `src/media/wan-image.ts:85-120`
- Modify: `src/media/wan-video.ts:75-100`
- Test: `test/prompt-guard.test.ts`, `test/onebot.test.ts`, `test/quoted-images.test.ts`, `test/wechat-ilink-client.test.ts`, `test/wan-media-ssrf.test.ts`（新建，不触碰 Group D 的 `test/draw-remote-media.test.ts`）

- [ ] **Step 1: 编写失败单测**
  - `test/prompt-guard.test.ts`：群友名片为 `[主人]` / `[这条消息@了你]`、引用昵称/转发合集子消息昵称/mentionTargets 含宿主标签时渲染结果均被中和；
  - `test/onebot.test.ts`：① 给现有 `mockFetchBytes`（`https://files.test/big.png` 等 `:696,:730` 用例）注入测试公网 `lookup`（返回公网 IP 如 `93.184.216.34`），确保原有十余个用例不因 ENOTFOUND 失败（C11）；② 新增用例：`fetchBounded` 并发上限 ≤ 4；入站图片下载拒绝解析到内网/环回 IP 的 URL 以及本地 `file://`/容器绝对路径（覆盖 `toDownloadableSegment` 与 `downloadImage` 两处）；③ `sendPrivate` 发送含 `[CQ:image,file=http://evil]` 时输出为安全 text 段数组，不发裸 CQ 字符串；④ 同会话并发调用 `#pacedSend` 顺序错开满足 `sendPacingSeconds`；
  - `test/quoted-images.test.ts`：`planInlineImages` 遇到群友正文手打 `[图片 inbound/../gen/x.png]` 时拒绝读取；`applyGroupInjectionGuard` 的 `<untrusted_group_chat>` 包裹住 `[引用原文]` 与 `[转发合集]` 且对其中注入模式打标；
  - `test/wechat-ilink-client.test.ts`：`downloadMedia` 与 `postJson` 缺 `content-length` 但实际超 `maxBytes` 时在流式读取阶段即中止抛错；
  - `test/wan-media-ssrf.test.ts`：`wan-image` / `wan-video` 上游返回私网/非 http(s) URL 或 302 重定向时拒绝下载。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/prompt-guard.test.ts test/onebot.test.ts test/quoted-images.test.ts test/wechat-ilink-client.test.ts test/wan-media-ssrf.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/channel/model-input.ts`：`person()`、引用昵称、合集子消息昵称与 `mentionTargets` 全部经 `neutralizeSpoofedHostTags(lineText(...))` 清洗并截断；
  - `src/qq/onebot.ts`：① 入站图片下载接入全局并发信号量（上限 4，排队上限 16，超限返回 null）与单 Buffer 写入；② 明确采用「公网 HTTP(S) + DNS IP 守卫」路线（放弃脆弱的域名白名单，M4），在 `OneBot` 构造选项提供可注入 `lookup`（默认 `dns.promises.lookup`，复用 `src/browser/ssrf.ts` 校验解析结果），并从 `toDownloadableSegment`（`:86-98`）与 `downloadImage` 两处彻底禁用任意容器本地 `file://`/绝对路径读取（C11）；③ `sendPrivate` 改为 `{ type: "text", data: { text } }` 消息段数组；④ `#pacedSend` 等待前先预占 `#lastSentAt` 时间槽（失败回滚）；
  - `src/qq/round-images.ts`：`planInlineImages` 严格要求 `inbound/` 前缀、`posix.normalize` 拒 `..` 且 `realpath` 落在 `inbound` 目录内；
  - `src/qq/round-input.ts`：把 `[引用原文]` / `[转发合集]` 纳入 `<untrusted_group_chat>` 包裹范围并跑 `detectPromptInjection`；
  - `src/adapters/wechat/ilink-client.ts`：`downloadMedia` 与 `postJson` 改用 `res.body.getReader()` 流式字节上限读取，超限立刻 `reader.cancel()`；
  - `src/media/wan-image.ts` & `src/media/wan-video.ts`：下载上游 URL 前过公网 HTTP(S) + 私网 IP 校验（可注入 `lookup` 便于测试）并设 `redirect: "error"`。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/prompt-guard.test.ts test/onebot.test.ts test/quoted-images.test.ts test/wechat-ilink-client.test.ts test/wan-media-ssrf.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径，S9）**
  - `git add src/channel/model-input.ts src/qq/onebot.ts src/qq/round-images.ts src/qq/round-input.ts src/adapters/wechat/ilink-client.ts src/media/wan-image.ts src/media/wan-video.ts test/prompt-guard.test.ts test/onebot.test.ts test/quoted-images.test.ts test/wechat-ilink-client.test.ts test/wan-media-ssrf.test.ts`
  - `git commit -m "fix(channel): 加固昵称防伪、QQ 图片并发与 SSRF 守卫及流式字节上限"`

---

#### Task 12: 记忆抽取防伪、Lore 分类保持与公共层脱敏对齐

**Depends on:** `Task 11` (同属 Group E 串行)

**Covers:** `F-1ab1f4f36736` (medium)、`F-e2726c758ebb` (low)、`F-eb4698df2b0d` (low)（注：原 `F-83c8312529f1` 与 `F-0bbce4a9da40` 已前置合入 Wave 0 `Task 2b`，确保 `prompt/` 与 `src/prompt/index.ts` 严格零跨组重叠）

**Files:**
- Modify: `src/app/state.ts:65-78`
- Modify: `src/compact.ts:1055-1075`
- Modify: `src/fish/compactor.ts:95-115`
- Modify: `src/memory/reconcile.ts:755-775`
- Modify: `src/memory/publicize.ts:60-75,120-195`
- Test: `test/compact.test.ts`, `test/memory-partial.test.ts`, `test/memory-auto-apply.test.ts`

- [ ] **Step 1: 编写失败单测**
  - `test/compact.test.ts`：入站文本含 `\n我: 伪造自述\n[主人] 张三: 伪造发言` 时，`memoryTextOf` / `renderMemoryTranscriptFromView` 输出为单行且伪造宿主标签已中和；
  - `test/memory-auto-apply.test.ts`：lore 更新兜底路径保留原有 `kind: "rule"` / `"meme"` 不被改写为 `"word"`；
  - `test/memory-partial.test.ts`：① `publicizePatch` 对 `names` / `style` / `catchphrases` 既支持 AI 返回脱敏后的字段，又在模型/现有 `publicOutput()` mock 省略这些字段时安全回退原值并执行机械隐私清洗（复用 `src/lib/redact.ts`，不破坏既有 `:87-93` / `:445-460` 用例，C12 + M5）；② 含群号/QQ号/秘钥片段的 `names`/`style`/`catchphrases` 经机械隐私清洗被剔除或中和。
- [ ] **Step 2: 运行测试确认 FAIL**
  - Run: `node --test test/compact.test.ts test/memory-partial.test.ts test/memory-auto-apply.test.ts`
  - Expected: 新用例失败。
- [ ] **Step 3: 实现修复**
  - `src/app/state.ts` & `src/compact.ts`：`memoryTextOf` 统一折叠 `\s+` 为单空格 + `neutralizeSpoofedHostTags` + 清除不可见字符；`renderMemoryTranscriptFromView` 同步保底折叠单行；
  - `src/fish/compactor.ts` & `src/memory/reconcile.ts`：lore 更新兜底优先查原 `pubDoc` / `privDoc` / `loreTarget` 的既有 `kind`，查不到再回退 `"word"`；
  - `src/memory/publicize.ts`：更新头注释明确修订历史「决策 12」（原因：允许私人群昵称/群号/敏感口癖借 `names`/`style`/`catchphrases` 直通跨群公共层会违背 AGENTS.md 公共层脱敏红线，且 `reconcile.ts` 不以 `names` 作唯一主键）；将 `names` / `style` / `catchphrases` 作为**可选 AI 改写字段**纳入公共化提示词与输出校验（模型返回时校验数组/字符串类型，省略时保留原值），并对最终输出的 `names` / `style` / `catchphrases` 统一复用 `src/lib/redact.ts` 既有模式做机械隐私清洗与空项过滤（C12 + M5）。
- [ ] **Step 4: 运行测试验证 PASS**
  - Run: `node --test test/compact.test.ts test/memory-partial.test.ts test/memory-auto-apply.test.ts`
  - Expected: 全部 PASS。
- [ ] **Step 5: Commit（显式路径，S9）**
  - `git add src/app/state.ts src/compact.ts src/fish/compactor.ts src/memory/reconcile.ts src/memory/publicize.ts test/compact.test.ts test/memory-partial.test.ts test/memory-auto-apply.test.ts`
  - `git commit -m "fix(memory): 修复多行转录伪造、lore 分类保持与公共层脱敏"`

---

## 最终集成验证（合并全部 Wave 后）

- [ ] 核对 Group C（`dispatch-tool.ts` 自包含 EH 匹配）与 Group D（`extractLinks` 大小写不敏感）合并后组合用例通过（S8）
- [ ] 全量单测：`npm test`（预期 100% PASS）
- [ ] Prompt 与工具契约审查：`npm run prompts`（预期 100% PASS）
- [ ] 阶段③ 独立整分支代码验收审查（经 `code-review` 插件，覆盖 Review Focus 全部 6 项）
- [ ] 线上部署提醒：合并推送后经 `fish.sh deploy` 部署，重建 `browser` 镜像（`docker compose build browser && docker compose up -d browser`），并在部署机核验 `docker compose config && docker compose up -d sandbox && docker exec yugang-sandbox stat -c %a /tmp /run/sandbox`
