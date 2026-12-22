# 主鱼去五件套 + 新增 `dispatch_coding` 异步派单实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> **Plan Review Status:** 已按阶段 ① `pi-worker heavy` 评审意见完成全部 1 Critical + 6 Important + 2 Suggestion 修订。

**Goal:** 把沙盒五件套（`read` / `write` / `edit` / `grep` / `bash`）从主鱼活跃工具面下沉回 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（6 个子代理共享基座保持零改动），同时为主鱼新增薄异步派单入口 `dispatch_coding`（与 `/coding` 共享同一套 per-`chatKey` `CodingSessionStore`、沙盒作用域与单飞锁，成品卡片/文本经 outbox 直发、绝不传 `recordTranscript: true`、`settle("none")` 不二次唤醒主鱼），让主鱼工具面净瘦身 4 个（群聊 20→16 / 无渲染器 19→15，私聊 17→13）。

**Architecture:**
1. **共享 Coding 执行交付层 (`src/coding/host.ts`) + 会话作废接口 (`src/coding/session-store.ts`)**：
   - 把 `src/commands/coding.ts` 中「状态灯 + `store.prepareTurn/commitTurn/releaseTurn` + `runCodingTurn` + 首段早发 + URL 白名单过滤（`codingAllowedUrlSet([prompt, quotedText].join("\n"), result.verifiedUrls)`）+ Markdown 卡片渲染 / 纯文本降级出站」抽成无命令态耦合的 `executeAndDeliverCodingTurn(input, deps)`，由 `/coding` 与 `dispatch_coding` 共同复用。
   - **取消检查覆盖每个投递窗口**：在 `runCodingTurn` 返回后、`renderMarkdownCard` 返回后以及 lead / card / plain / failure 每次调 `deliver(...)` 前均检查 `signal?.aborted`，外部取消后零新增出站。
   - **挂死运行器（hung-runner）30s 看门狗恢复**：在 `CodingSessionStore` 新增 `invalidateEpoch(chatKey, epoch): boolean`——仅当当前会话仍处于 `epoch` 时从 `this.sessions` 删除该会话并异步销毁旧沙盒作用域；旧协程晚到时的 `commitTurn(chatKey, epoch, ...)` / `releaseTurn(chatKey, epoch)` 全部自动变 no-op，新轮次获得 `epoch + 1` 全新沙盒，绝不与旧协程共享沙盒。
   - `/coding` 保留命令解析、权限闸、非主人冷却与 `reset / usage` 分支；`dispatch_coding` 复用同一份进程级 `CodingHostDeps`（同一个 `codingStore` 与 `sharedCodingInFlight()` 单飞锁），并传 `footer`（「可发送 `/coding` 继续追问」）与 `skipRecordUsage: true`（由 `AsyncJobCoordinator.settle` 统一按 `"coding"` 记账，零双记）。
2. **`dispatch_coding` 派单入口 (`src/tools/dispatch_coding/` + `src/subagents/coding/dispatch-tool.ts`) + 私聊本轮媒体凭据补齐 (`src/inbound/pipeline.ts`)**：
   - **本轮附图凭据 fail-closed（杜绝跨群/跨轮读全局媒体）**：在 `src/inbound/pipeline.ts` 私聊 `submitRound` 补传 `...(plan.verifiedRefs.length > 0 ? { mediaRefs: plan.verifiedRefs } : {})`（与群聊同源走 `planPrivateRoundImages` 的 `verifiedRefs`），让群聊与私聊都具备宿主权威 `roundMediaRefsOf(round)`。`dispatch_coding` 的 `refs` **仅接受 `inbound/` 前缀**（移除 `gen/` 来源），先与 `roundMediaRefsOf(round)` 取交集校验（缺凭据或不在本轮集合中立刻拒绝、**不触盘**），再做 `SAFE_INBOUND_REF_RE` + `lstatSync`（非软链常规文件）+ `realpathSync` 落在 `mediaRoot` 内 + 图片后缀核验（最多 5 张）。
   - **同步阶段**：零网络完成 `task`（1–4000 字）/ `refs` / `live` 轮次 / `chatKey`（`parseChatAddress` fail-closed）/ `codingHost` 与 `deliverCodingOutbound` 装配 / 热开关 `enabled` / 模型候选链校验，先抢 `tryAcquireCodingLock(chatKey, codingHost.inFlight)` 再调 `coordinator.enqueue({ chatKey, kind: "coding", brief, originMsgId, timeoutMs: CODING_DISPATCH_JOB_TIMEOUT_MS })`（`enqueue` 抛错立即 `releaseCodingLock`）。
   - **异步阶段（完整 `try/catch/finally` + 看门狗锁恢复 + 投递时现解析活跃会话）**：
     - 预置 `let outcome: SubagentOutcome = { status: "failed", summary: ..., usage: [] };`、`let settledStatus: "delivered" | "failed" | "aborted" = "failed";` 与 `let lockReleased = false;`（释放锁统一经幂等 `releaseLockOnce()`，防止 watchdog 放锁后迟到 `finally` 误释新轮次的锁）。
     - 监听 `handle.signal` 的 `abort` 事件启动 `CODING_DISPATCH_LOCK_GRACE_MS`（缺省 `ASYNC_JOB_FORCE_RELEASE_GRACE_MS = 30_000`，可测试注入）：到期仍未退出时，先 `store.invalidateEpoch(chatKey, activeEpoch)` 作废旧 epoch 与旧沙盒，再调用 `releaseLockOnce()`，彻底消除协调器 30s watchdog 放槽后共享锁永久死锁的风险。
     - `deliver` 回调在**每一次投递**（lead / card / plain / failure）前都检查 `handle.signal.aborted`，并现调 `deps.activeConversationIdOf?.(chatKey)` 解析最新活跃会话（切人格后新包落新会话，解析失败回落 `api.conversationId`），经专用 `deliverCodingOutbound`（调 `fish.enqueue(convId, payload)` **绝不传 `recordTranscript: true`**）入 outbox。
     - `catch` 捕获 runner / render / deliver 任意异常：脱敏清洗（`cleanUpstreamText`），若 `!handle.signal.aborted` 仅尝试一次失败提示投递（独立 `try/catch` 吞掉二次投递异常，绝不产生 unhandled rejection）。
     - `finally`：清理 watchdog 定时器 → `releaseLockOnce()` → 恰好一次 `await handle.settle(outcome, "none")`（外包保护）→ 恰好一次 `onCodingJobSettled?.(...)`（异常隔离）。
3. **主鱼工具面瘦身 (`src/tools/loader.ts`)**：
   - `read` / `write` / `edit` / `grep` / `bash` 加入 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（13→18），`FACTORIES` 登记 `dispatch_coding`（全仓 35 包 = 默认主鱼 16 + 按需 `screenshot_messages` 1 + 子代理内部 18），`SUBAGENT_DISPATCH_TOOL_PACKAGES` 扩为 4 个（增加 `dispatch_coding`）。
   - `dispatch_coding` 不进 `GROUP_ONLY_TOOL_NAMES`（群聊、私聊均可用），于是群聊 15 个（配 `RENDERER_URL` 为 16 个）、私聊 13 个。所有 6 个子代理继续共享 `src/subagents/sandbox-base.ts` 的五件套基座，零回归。
4. **Prompt、工具文档、Smoke 脚本与全仓文档同步**：
   - 统一更新 `prompt/runtime.md`、`prompt/scenes/group.md`、`prompt/README.md`、`src/tools/dispatch_coding/TOOL.md`（交接话术与 `runtime.md:11` 严格一致：有人 `@` / 私聊 / 明确托付时自然交接一句，自主轮不预告）、`src/tools/say_media/TOOL.md`、`src/tools/look/TOOL.md`（删去主鱼主动用 `bash` 产图的过时写法）、`src/tools/config/TOOL.md`（`coding` 节补 `dispatch_coding` 说明）、`scripts/prompts.ts`、`scripts/real-model-smoke.ts`（完整重写 `s5` 为 `dispatch_coding` 并同步工具清单与依赖/自检）、`AGENTS.md`、`README.md` 与全量单测。

**Tech Stack:** TypeScript (ESM, Node 26 native strip-types), `node:test` (`npm test`), `tsc --noEmit` (`npm run typecheck`), `npm run prompts`.

---

## Global Constraints

- **红线不可触碰**：
  - `src/index.ts` 与 `src/harness.ts` 保持零改动（受 `test/index-registration.test.ts` 与 `test/harness-assembly.test.ts` 守卫）。
  - `src/tools/draw/**` 禁止修改（基线存在 3 条预存像素表失败，属于隔离区）。
  - 禁止在 `src/` 硬编码人格、提示词或回执文案；`dispatch_coding` 全部回执与卡片页脚均放 `src/tools/dispatch_coding/messages.json`（键名全仓唯一，不得与 `prompt/messages.md` 或其它工具重名）。
  - `deliverCodingOutbound` 与 `/coding` 均走 `fish.enqueue` 入 outbox，**绝不传 `recordTranscript: true`**（第三参 options 恒为 `undefined`），绝不让 coding 输出污染主鱼上下文或长期记忆。
  - `dispatch_coding` 跳过 `withSeenLinkHarvest`（`skipsSeenLinkHarvest` 已对 `name.startsWith("dispatch_")` 生效，且保留 `BASE_SANDBOX_TOOL_NAMES`）。
  - 路径一律派生自 `src/paths.ts`；Git 使用 `git1`，提交格式严格 `type(scope): 中文祈使句`（≤50 字、无句号、禁止任何 AI 署名）。
- **保持低扰动边界**：
  - `say_media` / `look` 的沙盒回退读取与私聊 `/new` 的 `onConversationReset` 沙盒销毁钩子保持原样（保留 `test/say-media-sandbox.test.ts` 守卫覆盖）。
  - 6 个子代理的五件套基座（`src/tools/{read,write,edit,grep,bash}/`、`src/tools/sandbox-shared.ts`、`src/subagents/sandbox-base.ts`）保持功能零改动。

## Review Focus

1. **本轮附图凭据与跨群安全隔离**：群聊与私聊都经 `roundMediaRefsOf(round)` 登记本轮围栏图片，`dispatch_coding` 仅认 `inbound/` 且必须先命中本轮集合再触盘校验，彻底阻断跨群/跨轮读取与伪造 `gen/` 路径。
2. **锁 / 会话共享与看门狗恢复原子性**：`/coding` 与 `dispatch_coding` 共用同一 `CodingSessionStore` 与 `sharedCodingInFlight()`；`enqueue` 抛错、异步异常、`cancel()` 以及挂死运行器（30s watchdog）触发 `invalidateEpoch` + 幂等 `releaseLockOnce` 后，绝无锁泄漏、绝不误释新轮次锁、绝不让旧协程写回或共用新沙盒。
3. **取消窗口、切人格动态会话与异常兜底**：runner 返回后、render 返回后及每次投递前均检查 `handle.signal.aborted`；每次投递现调 `activeConversationIdOf(chatKey)`；异步 IIFE 全 `try/catch/finally`，零 unhandled rejection，`settle(outcome, "none")` 与 `onCodingJobSettled` 恰好一次。
4. **绝不污染主鱼上下文与绝不双记用量**：动态 spy 断言所有 `fish.enqueue` 第三参均不含 `recordTranscript: true`（加静态源码守卫）；`dispatch_coding` 跳过 `codingHost.recordUsage` 由协调器统一记账 1 次；URL 白名单同时覆写卡片 Markdown 与降级纯文本。
5. **工具面计数与 Prompt/Smoke 一致性**：主鱼默认 16、含 `screenshot_messages` 17、群聊 15/16、私聊 13、内部包 18、全仓 35；`runtime.md` / `group.md` / `TOOL.md`（`dispatch_coding`, `say_media`, `look`, `config`）/ `real-model-smoke.ts` S5 全同步，全量门禁通过。

---

### Task 1: 抽离共享 Coding 执行交付层、补齐本轮媒体凭据并实现 `dispatch_coding` 派单入口与宿主接线

**Files:**
- Modify: `src/coding/session-store.ts`（新增 `invalidateEpoch(chatKey, epoch): boolean`）
- Create: `src/coding/host.ts`
- Modify: `src/commands/coding.ts`
- Modify: `src/inbound/pipeline.ts`（私聊 `submitRound` 透传 `plan.verifiedRefs` 到 `mediaRefs`）
- Create: `src/tools/dispatch_coding/TOOL.md`
- Create: `src/tools/dispatch_coding/schema.json`
- Create: `src/tools/dispatch_coding/messages.json`
- Create: `src/tools/dispatch_coding/tool.ts`
- Create: `src/subagents/coding/dispatch-tool.ts`
- Modify: `src/tools/types.ts`
- Modify: `src/fish/types.ts`
- Modify: `src/fish/tool-surface.ts`
- Modify: `src/app/boot.ts`
- Modify: `src/app/runtime.ts`
- Create: `test/dispatch-coding.test.ts`

**Step 1: 先写失败单测 `test/dispatch-coding.test.ts`**

覆盖以下 9 组必测契约（`node:test` + `node:assert/strict`，使用真实 `CodingSessionStore`、`createAsyncJobCoordinator`、`resetSharedCodingInFlightForTest`、内存 `prompts.messages` 与可控 stub）：
1. **注册前提**：无 `asyncJobCoordinator` 返回 `undefined`；有 `asyncJobCoordinator` 返回 `dispatch_coding`（不要求装配期已有 `codingHost`）。
2. **同步参数 / 前提拒绝（零占槽、零锁残留）**：
   - 空 `task` / >4000 字 `task` 返回 `isError: true`；
   - `codingHost` 缺省、`deliverCodingOutbound` 缺省、`enabled=false`、候选链空、非法 `chatKey`、缺 `LiveDoc` 轮次均返回 `isError: true` 且未占锁。
3. **`refs` 跨群/跨轮安全围栏（Critical #1 回归）**：
   - 仅允许 `inbound/` 且必须命中 `roundMediaRefsOf(round)`：传入他群/他轮真实存在的 `inbound/other.png`、伪造的 `gen/x.png`、路径穿越 `../secret.png`、软链图片、超过 5 张、以及 `roundMediaRefsOf` 缺省/为空时的任意 `refs`，一律在触盘前/围栏层返回 `coding_dispatch_bad_ref`；
   - 命中本轮 `roundMediaRefsOf` 且文件真实合法的 `inbound/a.png` 放行，并验证 `src/inbound/pipeline.ts` 私聊链路会向 `submitRound` 传入 `mediaRefs: plan.verifiedRefs`。
4. **成功直发 + 卡片页脚 + URL 白名单 + 切人格动态目标会话 + `settle("none")` + 共享会话续接 `/coding`**：
   - 早发首段落 `convA` → 中途切人格使 `activeConversationIdOf(chatKey)` 返回 `convB` → 卡片落 `convB`（Important #4）；
   - 卡片 `footer` 含 `可发送 /coding 继续追问`；卡片 Markdown 经 `codingAllowedUrlSet([task, quotedText].join("\n"), verifiedUrls)` 过滤：用户原 URL 保留、已核验 URL 保留、模型捏造的第三方 URL 被剔除（Suggestion #2）；
   - `coordinator.submitRound` 调用 **0 次**；`coordinator.recordUsage` 调用 **1 次**、`codingHost.recordUsage` **0 次**；
   - 同一 `CodingSessionStore` 紧接着跑 `/coding` 追问，断言 `history` 包含 `dispatch_coding` 提交的完整问答轮次且复用同一 `scopeKey`。
5. **共享单飞锁互斥 + `enqueue` 抛错必释锁**：
   - `/coding` 已占锁 → `dispatch_coding` 返回 `coding_dispatch_inflight` 不碰在途任务；
   - `dispatch_coding` 在途 → `tryAcquireCodingLock(chatKey)` 返回 `false`；完成后锁释放；
   - `coordinator.enqueue` 抛 `AsyncJobBusyError("group_busy")` / `AsyncJobsStoppedError` → 返回对应回执且**锁已立即释放**。
6. **异常兜底（Important #1）**：
   - `runCodingTurn` 直接 throw、`renderMarkdownCard` reject、`deliverCodingOutbound` reject 三种场景均不产生 unhandled rejection：render reject 自动降级纯文本，runner throw 脱敏并仅尝试一次失败投递，deliver reject 被吞并收口，`settle` 与 `onCodingJobSettled` 各自恰好 1 次且锁已释放。
7. **取消窗口竞态（Important #2）**：
   - `runCodingTurn` 返回 `ok` 后、首次投递前 `cancel()` → 零新增出站；
   - `renderMarkdownCard` 期间或早发首段与卡片之间 `cancel()` → 取消后零新增出站，收口 `aborted`。
8. **挂死运行器 30s 看门狗恢复（Important #3）**：
   - 注入短 `lockGraceMs: 40`：`cancel()` 后模拟 runner 挂死不返回 → 40ms 后 watchdog 触发 `store.invalidateEpoch(chatKey, oldEpoch)`（销毁旧沙盒）并释放共享锁 → 新一轮 `/coding` 或 `dispatch_coding` 立刻抢锁成功并拿到 `epoch + 1` 新沙盒 → 旧挂死 runner 最终返回时既不 `commitTurn`、不投递、也不误释新轮次的锁。
9. **不写主鱼 transcript 动静双守卫（Suggestion #1）**：
   - 动态 spy `fish.enqueue` 断言 lead / card / plain / failure 每一次调用的第三参 `options?.recordTranscript` 均为 `undefined`；静态核对 `src/app/boot.ts` `deliverCodingOutbound` 不含 `recordTranscript: true`。

运行 `node --test test/dispatch-coding.test.ts` 确认红灯。

**Step 2: 更新 `src/coding/session-store.ts`、新建 `src/coding/host.ts` 并重构 `src/commands/coding.ts` 复用**

- `src/coding/session-store.ts`：新增 `invalidateEpoch(chatKey: string, epoch: number): boolean`：若 `session && session.epoch === epoch`，从 `this.sessions` 删除该会话并调 `this.destroyScope(session.scopeKey)` 返回 `true`；否则返回 `false`（绝不动新 epoch）。
- `src/coding/host.ts`：导出 `reasonKeyOf`、`remainderAfterLead`、`CodingDeliverPayloadFn`、`ExecuteCodingTurnInput`、`ExecuteCodingTurnResult`、`executeAndDeliverCodingTurn(input, deps)`：
  - 新增可选回调 `onEpochPrepared?: (epoch: number) => void`（供 `dispatch_coding` 绑定当前 `epoch` 给 watchdog 恢复使用）。
  - 在 `runCodingTurn` 返回后、`renderMarkdownCard` 返回后以及每次 `deliver(...)`（lead / card / plain / failure）前检查 `signal?.aborted`，已取消即立刻返回 `{ status: "aborted", usage }` 不再出站。
  - `cardMarkdown` 固定用 `filterUnverifiedUrls(result.fullMarkdown, codingAllowedUrlSet([input.prompt, input.quoted?.text ?? ""].join("\n"), result.verifiedUrls))` 过滤；透传可选 `footer` 给 `deps.renderMarkdownCard`。
  - `!input.skipRecordUsage` 时才调 `deps.recordUsage`；`finally` 必调 `deps.store.releaseTurn(input.chatKey, snapshot.epoch)`。
- `src/commands/coding.ts`：保留全部现有导出与语义（`remainderAfterLead` 重导出自 `src/coding/host.ts`），主体委派给 `executeAndDeliverCodingTurn`。
- `src/inbound/pipeline.ts`：在私聊 `submitRound` 调用处补传 `...(plan.verifiedRefs.length > 0 ? { mediaRefs: plan.verifiedRefs } : {})`（并同步更新 `src/app/rounds.ts:209` 注释）。

**Step 3: 创建 `src/tools/dispatch_coding/` 四件套与 `src/subagents/coding/dispatch-tool.ts`**

- `src/tools/dispatch_coding/TOOL.md`：
  - frontmatter：`name: dispatch_coding`，`description`: 派 coding 专家后台处理编程、算法、调试、精确计算、数据处理、画统计图表或代码/技术深度分析，结果以 Markdown 卡片或文字直接发回本会话；调用立刻返回，不阻塞聊天。
  - 正文：
    - 适用场景：写代码、排错、算法/数学精确推导与计算、处理 CSV/JSON/表格数据、跑脚本出统计图、读技术文档或系统化技术分析。
    - 参数：`task`（1–4000 字，写清目标、已知条件与预期产出）；`refs`（可选，最多 5 张，只能填本轮消息里真实出现过的 `inbound/…` 图片路径）。
    - 交接节奏（与 `prompt/runtime.md` 严格一致）：派单成功只是「已受理」——有人 `@` 你、私聊或明确托付你办这件事时，本轮立刻用 `say_words` 按当前人格自然交接一句（比如「接下来交给 coding 专家处理啦」）；没人 `@` 你、自己自主起意派单时不要提前预告。coding 专家跑完会直接把卡片或答案发到本会话，不需要你再二次转述，群友后续也可以直接发 `/coding` 继续追问。
    - 同一会话同一时间只能跑一个 coding 任务（与 `/coding` 共享会话和单飞锁）；`job_control` 可查或取消在途任务。
- `src/tools/dispatch_coding/schema.json`：严格 JSON，`additionalProperties: false`，`required: ["task"]`，属性 `task` (`string`) 与 `refs` (`array` of `string`, `maxItems: 5`)。
- `src/tools/dispatch_coding/messages.json`（全唯一 `coding_dispatch_*` 键）：
  - `coding_dispatch_accepted`、`coding_dispatch_round_missing`、`coding_dispatch_chat_unknown`、`coding_dispatch_task`、`coding_dispatch_task_long`、`coding_dispatch_bad_ref`、`coding_dispatch_unavailable`、`coding_dispatch_disabled`、`coding_dispatch_no_model`、`coding_dispatch_inflight`、`coding_dispatch_group_busy`、`coding_dispatch_stopped`、`coding_dispatch_card_footer`（`"可发送 /coding 继续追问"`）。
- `src/tools/dispatch_coding/tool.ts`：极薄壳转调 `createDispatchCodingTool`。
- `src/subagents/coding/dispatch-tool.ts`：
  - `CODING_DISPATCH_KIND = "coding"`，`CODING_DISPATCH_TASK_MAX = 4000`，`CODING_DISPATCH_MAX_REFS = 5`，`CODING_DISPATCH_JOB_TIMEOUT_MS = CODING_TIMEOUT_MS + 60_000`。
  - 严格实现本轮 `roundMediaRefsOf` 交集 + `SAFE_INBOUND_REF_RE` + `lstatSync`/`realpathSync` 围栏（仅 `inbound/`，不认 `gen/`）、`try/catch/finally`、投递时动态 `activeConversationIdOf`、`handle.signal` 取消检查与 30s（可注入 `codingLockGraceMs`）watchdog `invalidateEpoch` + 幂等 `releaseLockOnce`。

**Step 4: 宿主接线 (`types.ts` / `tool-surface.ts` / `boot.ts` / `runtime.ts`)**

- `src/tools/types.ts` & `src/fish/types.ts`：增加可选字段 `codingHost`、`deliverCodingOutbound`、`onCodingJobSettled`、`codingLockGraceMs`（仅测试覆盖 watchdog 宽限）。
- `src/fish/tool-surface.ts`：透传上述字段到 `packageDeps`。
- `src/app/boot.ts`：`BootRuntimeDeps` 接收 `codingHost?: CodingHostDeps`；构造 `deliverCodingOutbound`（调 `fish.enqueue(conversationId, payload)`，**绝不传 `recordTranscript: true`**，并 `drainLoop()`），注入 `openFish`。
- `src/app/runtime.ts`：将 `codingSandboxClientOf`、`codingStore`、`codingBrowserClientOf` 与共享 `codingHost: CodingHostDeps` 提到 `bootRuntime` 之前，同时注入 `createBootRuntime` 与 `createInboundPipeline`。

**Step 5: 跑测试与类型检查，提交 Task 1**

```bash
node --test test/dispatch-coding.test.ts test/coding-command.test.ts test/coding-runner.test.ts test/coding-session-store.test.ts && npm run typecheck
git1 add src/coding/session-store.ts src/coding/host.ts src/commands/coding.ts src/inbound/pipeline.ts src/app/rounds.ts src/tools/dispatch_coding src/subagents/coding/dispatch-tool.ts src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/boot.ts src/app/runtime.ts test/dispatch-coding.test.ts
git1 commit -m "feat(coding): 新增 dispatch_coding 派单入口并共享执行会话"
```

---

### Task 2: 主鱼工具面下沉沙盒五件套并更新全部工具面 / 检查器单测

**Files:**
- Modify: `src/tools/loader.ts`
- Modify: `src/tools/catalog.ts`（同步注释）
- Modify: `src/fish/tool-surface.ts`（同步注释）
- Modify: `src/fish/prompt-inspect/inspect.ts`（同步注释）
- Modify: `test/tools.test.ts`
- Modify: `test/static-tool-surface.test.ts`
- Modify: `test/prompt-inspect.test.ts`
- Check / Modify (if needed): `test/sandbox-tool.test.ts`

**Step 1: 先更新契约单测，确认红灯**

- `test/tools.test.ts`：主鱼默认 16（含 `dispatch_coding`，不含 `read/write/edit/grep/bash`），含 `screenshot_messages` 17，内部包 18（新增五件套），全仓 35 包；`dispatch_coding` 与 `BASE_SANDBOX_TOOL_NAMES` 均在 `skipsSeenLinkHarvest` 豁免名单。
- `test/static-tool-surface.test.ts`：`GROUP_TOOL_NAMES` 15（含 `screenshot_messages` 16）、`PRIVATE_TOOL_NAMES` 13、`GROUP_ONLY_TOOL_NAMES` 维持 4 个；`dispatch_coding` 群/私聊均可见，五件套均不在主鱼工具面；原 `:449` 用 `read` 测私聊可见处改为用 `dispatch_coding`。
- `test/prompt-inspect.test.ts`：私聊 13、群聊 15（含截图 16），`dispatch_coding` 在列、五件套不在列、`dispatch_sandbox` 禁止。

Run: `node --test test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts`（确认失败）。

**Step 2: 修改 `src/tools/loader.ts` 与同步注释**

- `src/tools/loader.ts`：`FACTORIES` 登记 `dispatch_coding: createDispatchCodingTool`（35）；`SUBAGENT_INTERNAL_TOOL_PACKAGES` 新增 `"read"`, `"write"`, `"edit"`, `"grep"`, `"bash"`（13→18）；`SUBAGENT_DISPATCH_TOOL_PACKAGES` 新增 `"dispatch_coding"`（3→4）。
- 同步 `src/tools/catalog.ts`、`src/fish/tool-surface.ts`、`src/fish/prompt-inspect/inspect.ts` 中工具数与 4 个 `dispatch_*` 注释。

**Step 3: 跑回归测试并提交 Task 2**

```bash
node --test test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/sandbox-tool.test.ts test/fs-shared.test.ts test/say-media-sandbox.test.ts test/channel-core-coupling.test.ts test/subagent-runner.test.ts test/subagent-draw.test.ts test/subagent-research.test.ts test/subagent-eh.test.ts test/news-agent.test.ts && npm run typecheck
git1 add src/tools/loader.ts src/tools/catalog.ts src/fish/tool-surface.ts src/fish/prompt-inspect/inspect.ts test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/sandbox-tool.test.ts
git1 commit -m "refactor(tools): 下沉沙盒五件套至子代理内部并注册 dispatch_coding"
```

---

### Task 3: 同步 Prompt、TOOL.md、Smoke 脚本、文档与全量门禁验证

**Files:**
- Modify: `prompt/runtime.md`
- Modify: `prompt/scenes/group.md`
- Modify: `prompt/README.md`
- Modify: `src/tools/say_media/TOOL.md`
- Modify: `src/tools/look/TOOL.md`
- Modify: `src/tools/config/TOOL.md`
- Modify: `scripts/prompts.ts`
- Modify: `scripts/real-model-smoke.ts`
- Modify: `test/prompts.test.ts`
- Check / Modify (if threshold shifts): `test/compact.test.ts`
- Modify: `AGENTS.md`
- Modify: `README.md`

**Step 1: 同步全部 Prompt、TOOL.md 与脚本**

- `prompt/runtime.md`：删除第 9 行主鱼直调五件套的「隔离工作区」段落；在「后台任务」说明画图、调研、表情入库与编程/排错/精确计算/数据处理/作图等专业活派对应 `dispatch_*`，并保持统一交接规则（有人 `@`/私聊/明确托付时自然告知/交接，自主轮不预告；`dispatch_coding` 完成后直接发卡片或答案，不用主鱼二次转述）。
- `prompt/scenes/group.md`：第 19 行「群里的后台派单」补 `dispatch_coding`（同样按是否有人点名/托付决定要不要顺口交接，跑完直发卡片且群友可用 `/coding` 追问）。
- `src/tools/say_media/TOOL.md` & `src/tools/look/TOOL.md`：删除「你在沙盒里用 `bash` 生成的图」这类引导主鱼调用已下沉工具的措辞，改为中性表述（明确拿到的沙盒相对路径也可直接传）。
- `src/tools/config/TOOL.md:53`：`coding` 热配置行补说明同时控制 `/coding` 与 `dispatch_coding`（`enabled` 为双入口总开关，`cooldownSeconds` 仅限非主人 `/coding`）。
- `prompt/README.md`、`scripts/prompts.ts`、`test/prompts.test.ts`：同步 4 个 `dispatch_*` 与主鱼 16/17、群 15/16、私 13 计数及断言。
- `scripts/real-model-smoke.ts`：完整重写 `s5` 为 `dispatch_coding` 派单验收（补 `codingHost` + `deliverCodingOutbound` 装配，验证模型调 `dispatch_coding` 受理 + `say_words` 交接 + 异步直发落盘），同步 `GROUP_TOOL_NAMES`、`DEPENDS`、`stageSummary` 与 env-block 检查（Important #6）。
- `AGENTS.md` & `README.md`：同步 §2 工具面计数与 `dispatch_coding` 架构契约。

**Step 2: 跑全量门禁并检查 `test/compact.test.ts`**

```bash
npm run prompts && npm run typecheck && npm test
```
- 若 `test/compact.test.ts` 因主鱼少 4 个 eager 工具触发 token 阈值断言，按实测校准并重跑 `npm test`。
- 确认除隔离区预存 3 条 `local-draw` 像素表断言与无凭据 worktree 中的 `test/bypass.test.ts` 外，全部 100% PASS。

**Step 3: 提交 Task 3**

```bash
git1 add prompt/runtime.md prompt/scenes/group.md prompt/README.md src/tools/say_media/TOOL.md src/tools/look/TOOL.md src/tools/config/TOOL.md scripts/prompts.ts scripts/real-model-smoke.ts test/prompts.test.ts test/compact.test.ts AGENTS.md README.md
git1 commit -m "docs(prompts): 同步主鱼瘦身与 dispatch_coding 提示词和验收脚本"
```

---

## Verification Checklist (Post-Implementation)

- `npm run prompts` 通过
- `npm run typecheck` 通过
- `npm test` 通过（除隔离区预存 3 条 `local-draw` 像素表断言与无凭据 worktree `bypass` 外全绿）
- `git1 diff --stat main..HEAD` 核对未触碰 `src/index.ts`、`src/harness.ts`、`src/tools/draw/**`
- 进入阶段 ③ `code-review` 独立审查闭环后再 `--ff-only` 合入 `main`
