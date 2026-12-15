# 鱼缸工具全面异步化、独立 Subagent 与全静态工具面设计规范（Spec）

> 日期：2026-12-15  
> 状态：已与用户对齐拍板，并经独立只读计划评审（Claude Opus 5.5 High）修订定稿；作为 `docs/plans/2026-12-15-async-subagents-plan.md` 的唯一权威规范。

## 1. 背景与目标

当前主鱼（`src/app/rounds.ts`）通过 `pi-durable` 的 `conv.submit` → `submission.wait` 单会话串行运行工具调用循环，共启用 39 个工具包。除 `draw_remote` 实现了异步受理+后台直发外，其余长耗时/多步/高噪声工具（`draw`、`qwen_draw`、`wan_gif`、`browser`、`eh_browse`、`sandbox_*`、`search`/`x_search`/`bili_search`、`read`/`grep`/`tree`/`write`、`meme_import`/`meme_add`）均会阻塞同群对话、污染主鱼上下文，并迫使主鱼依赖 `deferred` + `tool_search` 多走一跳 LLM 往返。同时，`news_prepare` 借用目标群主鱼会话导致必须维护 10 分钟备料窗口（`news.preparationMinutes`）与群聊冻结中间件（`newsFreezeStage`）。

本设计实现四大目标：
1. **主鱼瘦身为轻快总控**：仅保留 14 个同步直通工具（出口、即时媒体/语感理解、主人控制面）+ 6 个极简异步派单入口 + 1 个轻量在途任务控制工具（`job_control`）。
2. **重型/多步工具全面异步 Subagent 化**：将 24 个底层工具收拢为 6 个主鱼派单异步 Subagent + 1 个宿主定时独立新闻 Agent，引入统一的 **Clean Subagent** 与 **Context-Fork Subagent** 运行器及 **Async Job Coordinator**。
3. **解除新闻冻结包袱**：新闻改写拆为独立冷启动 Agent，彻底移除 `news_prepare`、10 分钟窗口（`news.preparationMinutes`）、`newsFreezeStage`、`news-freeze.ts` 与 `silentOf` 静默闸。
4. **全静态 Eager 工具面**：移除 `deferred`、`tool_search`、`tool_catalog` 与 `EAGER_TOOLS` 区分；通过 `pi-durable` 会话级 `agent.tools` 过滤器（`{ remove: [configReg] }`）将仅私聊的 `config`（`TOOL.md` 12.3KB，按 `AGENTS.md §4` 保留完整白名单表不动）静态隔离在主人私聊，消除 `addTools` 导致的半路前缀缓存打穿与多跳延迟。

### 非目标
- 不改写机械 `/` 命令（`/draw`、`/draw-direct`、`/记忆` 等）权限闸与底层 `src/tools/draw/engine.ts` / `local-draw` / `src/tools/tags/*.json` 唯一事实源路径。
- 不引入 `worker:*` 持久化 `pi-durable` Conversation（Subagent 全部为进程内无库写 `deps.models.streamSimple` 循环）。
- 不改变 `say_*` 唯一主动出口、`fish.outbox` 两阶段投递、`MASTER_QQ` 身份闸、记忆双轨审批闸与 `seen-links` 防洗白红线。

---

## 2. 工具最终分层（39 启用工具 → 14 直通 + 6 派单 + 1 定时新闻 + 1 控制）

### 2.1 主鱼同步直通工具（14 个，全部静态 Eager）

| 类别 | 工具 | 数量 | 会话可见范围 |
|---|---|---:|---|
| 出口与轻互动 | `say_words`、`say_media`、`say_meme`、`say_voice`、`react` | 5 | 全部会话 |
| 即时理解与语感 | `look`、`video`、`bili_video`、`meme`、`remind`、`slang_lookup` | 6 | 全部会话 |
| 主人控制面 | `restart`、`watch` | 2 | 配有任一平台主人（`hasAnyMasterConfigured`）的会话 |
| 主人私聊控制面 | `config`（保留完整白名单表以遵循 `AGENTS.md §4`） | 1 | **仅主人私聊会话**（群聊建会话、启动对齐、切人格新建群会话均通过 `agent.tools = { remove: [configReg] }` 静态排除） |

### 2.2 异步派单入口与控制工具（7 个，全部静态 Eager）

| 工具名 | 目标 Subagent | 形态 | 精确参数 Schema（防跨波次漂移） | 权限闸（派单入口同步执行） | 底层打包工具（23 个） | 交付模式 |
|---|---|---|---|---|---|---|
| `dispatch_draw` | 画师（`draw`） | Clean | `{ prompt: string, mode?: "auto"\|"local"\|"remote"\|"qwen"\|"gif", refs?: string[], aspect_ratio?: string }` | 全员（遵循热开关，同步快照 `bypassOf` 与 `triggerOf`） | `draw`、`qwen_draw`、`draw_remote`、`wan_gif`、`tags` | **成功：`outbox` 直发并记 `fish.outbound`（不唤醒主鱼）；失败：脱敏错误回注主鱼开新轮** |
| `dispatch_research` | 调研 & 浏览（`research`） | Clean | `{ task: string, urls?: string[] }` | 全员 | `search`、`x_search`、`bili_search`、`browser` *(+ 内部只读 `sandbox_read`/`sandbox_grep`、可选 `slang_lookup`)* | 异步回注主鱼开新轮（精炼结论 + 显式 `verifiedUrls`） |
| `dispatch_eh` | EH 专职（`eh`） | Clean | `{ task: string, url?: string }` | 全员 | `eh_browse` | 异步回注主鱼开新轮（结果摘要 + 显式 `verifiedUrls` + 落盘图路径） |
| `dispatch_sandbox` | 沙盒工程师（`sandbox`） | Clean | `{ task: string, inputFiles?: string[] }` | 全员（按群沙盒隔离） | `sandbox_exec`、`sandbox_read`、`sandbox_write`、`sandbox_edit`、`sandbox_grep`、`sandbox_import`、`sandbox_export` | 异步回注主鱼开新轮（精炼结论 + `mediaRoot/sandbox/` 成品路径） |
| `dispatch_repo` | 主人代码助理（`repo`） | Clean | `{ task: string }` | **仅主人**（`hasAnyMasterConfigured` 决定注册，入口同步核 `isTriggeredByMaster`） | `read`、`grep`、`tree`、`write` | 异步回注主鱼开新轮（调研结论 + `/tmp/yugang` 路径） |
| `dispatch_meme_ingest` | 表情包入库（`meme_ingest`） | **Context-Fork（预处理+JSON打标+宿主批量入库）** | `{ task: string, refs?: string[], fromInbox?: boolean }` | **双态入口硬闸**：① `fromInbox: true` 或任一 ref 非 `inbound/*.gif` → 必须 `isTriggeredByMaster`；② `gifAutoCollect` 开启且 `refs` 全部是本轮 `inbound/` 下的 `.gif` 文件 → 允许群聊自动收动图豁免 | 底层 `meme_import` 扫描 + `vision`/inline 看图 + Fork 批量精准打标 + 宿主确定性 `addMeme` 入库 | 异步回注主鱼开新轮（入库汇总） |
| `job_control` | —（纯内存同步） | 同步直通 | `{ action: "list"\|"cancel", jobId?: string }` | 全员（按 `chatKey` 严格隔离，仅可查/取消本群任务） | 查看本群在途任务 / 取消指定 `jobId` | 毫秒级返回状态或取消结果 |

### 2.3 宿主定时独立后台 Agent（无主鱼工具入口）

| Agent | 形态 | 替代对象 | 行为规范 |
|---|---|---|---|
| **新闻 Agent（`news`）** | Clean | 替代 `news_prepare` + 移除 `news.preparationMinutes` + `newsFreezeStage` + `news-freeze.ts` + `silentOf` | 宿主定时触发 → 抓候选料 → `agents/news/` 注入目标群当前 `persona.md` 改写 → `validateNewsDigest` + `renderNewsBroadcast` → `fish.enqueue(..., { recordTranscript: true })` 写入 `fish.outbound` 并立即 `drain` 发布；保留 `news-runs` 账本与重试/单次硬超时（如 180s），`recover()` 对升级后库内残留的旧 `preparing`/`prepared` 状态直接平滑收口，无 10 分钟提前冻结窗 |

### 2.4 原 23 个底层工具包的目录安置策略（零破坏既有内核与测试）
- `loadToolManifests` 强制要求 `src/tools/` 下每个子目录具备 `TOOL.md` + `schema.json`；且 `src/tools/draw/`（54 份工作流 JSON + `engine.ts`）与 `src/tools/tags/*.json` 是 `AGENTS.md §6` 与 `/draw` 命令及 20+ 内核单测的唯一事实源。
- 因此仿照现有 `DISABLED_TOOL_PACKAGES`（`src/tools/loader.ts:133`），在 `src/tools/loader.ts` 新增 **`SUBAGENT_INTERNAL_TOOL_PACKAGES`**（登记全部 23 个下沉包名）：
  - 原目录与内核导出完整保留，四件套完整性校验照跑，既有 20+ 内核单测与 `/draw` 机械命令零搬迁、零破坏；
  - loader 在构建主鱼工具面时跳过 `SUBAGENT_INTERNAL_TOOL_PACKAGES`（不调 factory、不进主鱼 `tools` / `surface.manifests`、tool-messages 不并入主鱼中心视图）；
  - 彻底废弃且无内核复用的 `news_prepare` 与 `tool_search` 整包物理删除。

---

## 3. 核心架构与数据流契约

### 3.1 细粒度模型角色与回落链（`config/models.json`）

在 `src/model/config.ts` / `src/model/config-schema.ts` 扩展角色表（同步挂载至 `src/app/state.ts:300-337` provider 表，并支持 `models.fallbacks` 与 `models.byGroup` 覆盖，`embedding` 仍全局独占）：

| 角色 | 用途 | 缺省回落链（未配置或显式为空时，自动去重） |
|---|---|---|
| `worker` | 通用 Subagent 默认角色（可选） | `main` |
| `news` | 独立新闻 Agent | 目标群 `main` |
| `drawer` | 画师 Agent（已有） | 既有 `drawer` → `main` |
| `research` | 调研 & 浏览 Agent | `browser` → `worker` → `main` |
| `eh` | EH 专职 Agent | `worker` → `main` |
| `sandbox` | 沙盒工程师 Agent | `worker` → `main` |
| `repo` | 主人代码助理 Agent | `worker` → `main` |
| `meme_ingest` | Context-Fork 表情包入库 | **不独立配置角色**：运行时固定取主鱼当前 `AgentDoc.model` 以保证 Prompt Cache 命中 |

所有 Clean Subagent 共享进程级 `modelCircuit` 熔断器与 `runWithModelFallback`，并统一经 `deps.models.streamSimple` 调用（带凭据与 provider 级代理）。

### 3.2 Unified Subagent Runner（`src/subagents/runner.ts`）

基于 `deps.models.streamSimple` 抽象统一进程内无写库循环，支持两种运行模式，并统一通过 `loadAgentBundle(agentsRoot, name)` 加载 `agents/<name>/` 下的提示词与 Schema：

1. **Clean 模式（`runCleanSubagent`）**
   - 输入：`agentName`、`systemPrompt`、内部工具定义与执行器表、用户任务 prompt、模型候选链 + `modelCircuit`、`deps.models`、`maxSteps`、`timeoutMs`、`signal`。
   - 返回结构化 `SubagentOutcome`：`{ status: "ok" | "failed" | "aborted", summary: string, verifiedUrls: string[], mediaPaths: string[], usage: SubagentUsageEntry[], error?: string, steps: number, durationMs: number }`。
2. **Context-Fork 模式（`runForkSubagent`，完整前缀蹭缓存 + 结构化输出）**
   - 派单入口在异步启动前**同步只读读取**：
     - `view = await conv.context(ctx)`（取得已投影的 pi-ai `Message[]`，其头部已自带含工具声明 `toolsAdded` 的 `SystemMessage`）；
     - **剥离未完成尾部**：截取 `view.messages` 时必须剥掉末尾正在执行中的未完成 `assistant` tool-use 消息（防止 `pi-durable` 补齐 `missing result` 错误让 Fork 看到自己的派单报错）；
     - `agent = await conv.agent(ctx)`（取得 `activeModel = agent.model` 与 `thinkingLevel = agent.thinkingLevel`）。
   - **严格保护 Prompt Cache 断点**：
     - 直接调用 `deps.models.streamSimple(activeModel, { messages: [...trimmedViewMessages, forkTaskUserMessage] }, { reasoning: reasoningOf(thinkingLevel), signal })`，**严禁**再额外传 `systemPrompt` 或 `tools` 字段（否则 `normalizeContext` 会重复插一条 `SystemMessage` 直接打穿前缀缓存！），且绝不调写库的 `conv.fork()`；
     - 采用**「宿主预处理输入 → Fork 轮纯推理输出严格 JSON → 校验失败同前缀自纠 1 次 → 宿主确定性落盘」**范式：
       - `meme_ingest` 后台先确定性扫 `meme-inbox/`（或采用指定 `refs`）并在 `jobId` 下登记清单；单批 inline 图片硬上限 `MAX_INLINE_IMAGES_PER_FORK_BATCH = 8`（超 8 张自动分批或对超额图先走 `vision` 生成客观图注），连同 `prompt/meme-tags.md` 一级情绪词表拼入 `forkTaskUserMessage`；
       - 宿主校验 JSON（路径在 `jobId` 白名单内、至少含一个一级情绪词；校验不通过则在同 Fork 内存历史里追加报错 user 消息自纠 1 次），通过后循环确定性调用 `addMeme` 入库。
   - **执行层硬拦截**：若模型在 Fork 轮中试图调用主鱼 `SystemMessage` 里的任何工具（超出可选 `allowedTools` 白名单，默认空集），执行层**绝不触达宿主**，直接返回 `{ isError: true, text: "fork_tool_blocked" }` 促使其直接输出 JSON。
   - **换页避让**：读取快照前若 `compactQueue.isCompacting(convKey)` 为真，同步拒绝派单返回 `subagent_busy_compacting`。

### 3.3 Async Job Coordinator（`src/app/async-jobs.ts`）

挂载为 `src/app/runtime.ts` 中的模块，并在 `src/index.ts` 的 `onStop` 链中注册 `stopAsyncJobs`（**严格排在 `drainOnStop` 之前**，确保先中止所有在途任务再冲刷 outbox 与 `closeFish`）：

1. **受理、并发槽与轮级状态快照**：
   - 每个任务分配唯一 `jobId`，按 `(chatKey, kind)` 维护并发上限（默认单群同 kind 最多 1 个在途、单群总在途上限 3 个；`browser` 仍叠加全局单飞锁、`draw`/`qwen_draw` 仍叠加 ComfyUI 单飞锁）。
   - 派单时同步快照必要轮级上下文（如 `draw` 的 `bypassOf(round)` 与 `originMsgId`），并将原按轮计数的机械防重护栏（`draw_uncertain` 禁重 POST、`browserMaxPerRound`、`meme_import` 清单）迁至 **`jobId` 作用域**。
2. **独立生命周期、优雅停机与用量记账**：
   - 后台任务使用独立 `AbortController`（叠加停机信号 + `jobTimeoutMs` 硬超时），绝不绑定当轮 `context.abortSignal`。
   - 无论成功/失败/直发/回注，任务结束 `finally` 统一把 `outcome.usage` 写入 `var/usage/<day>/` 增量账本，确保 `npm run quota` 与用量统计零漏记。
   - 停机或 `job_control(cancel)` 中止时记为 `aborted`，释放槽位与 `jobId` 凭据，**不**回注报错。
3. **空闲排队回注（Idle-Wait Injection）与切人格语义**：
   - `src/app/rounds.ts` 导出统一忙态访问器 `isConversationBusy(convKey)`（综合 `activeSubmitRounds > 0 || compactQueue.isCompacting(convKey) || inFlight.isBusy(convKey)`，覆盖群聊、非 engage 群与私聊）；
   - `notifyIdle(chatKey)` 必须在 `activeSubmitRounds` **递减归零之后**（`rounds.ts` 轮收尾最外层 `finally`）调用，杜绝提前空唤醒；
   - 回注任务推入按 `chatKey` 隔离的 `pendingDeliveries` FIFO 队列（附最长等待 TTL 如 10 分钟，超时丢弃记日志防无限积压）；
   - 若任务在途期间该群切换了人格：画师成功直发直接发至当前群活跃会话；回注类任务解析**当前 `chatKey` 最新映射的 `conversationFor(chatKey)`** 投递（确保不往已切走的冷会话静默投递）；
   - 回注轮按 `injection` 同级忙态登记至 `round-guard`（确保回注轮在途时群友 `@` 进来会走 `waitAmbientClear` 等待，不会被 `pi-durable` 合并进同一个 `run` 导致 `pendingSeenUrls`/`trigger` 串味）；
   - 回注轮提交参数：
     - `entryKind: MEMORY_SUBAGENT_RESULT_KIND`（`"fish.subagent_result"`）；
     - `trigger.kind = "subagent_result"`、**`trigger.userId = undefined`（严禁继承 `originUserId`！）**、`trigger.messageId = originMsgId` 且加入 `quoteIds`（供主鱼自然引用原请求）；
     - `pendingSeenUrls: outcome.verifiedUrls`（在 `runSubmission` 拿到新 `subId` 后立即调用 `recordSeenLinks(subId, urls)`，随轮 `finally` 清理）。
4. **在途任务轻感知（保护前缀缓存）与清洗隔离**：
   - `[在途任务]` 的任务简述必须先经 `sanitizeExternalText(brief, { maxLen: 60 })` 清洗截断，在 `rounds.ts` 的 `applyGroupInjectionGuard` 之后、`submitContentOf` 之前拼入当轮 user 尾段（绝不进 system prompt）；
   - 回注结果摘要使用新增的 `sanitizeSubagentSummary`（位于 `src/external/sanitize.ts`，保留换行、`maxLen: 4000`、脱敏 + `neutralizeSpoofedHostTags` + `<untrusted_subagent_result>` 边界包裹）；
   - `[在途任务]` 与回注帧头标签 `[子代理回执]` 同步登记进 `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 以及 `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 与 `DETECTION_RULES.spoofed_control_frame`。
5. **回注轮权限硬隔离（防 Prompt Injection 提权）**：
   - `isTriggeredByMaster`（`src/tools/fs-shared.ts:225-229`）显式拒绝 `trigger.kind === "subagent_result"` 或 `trigger.userId === undefined`；
   - 任何主人专属工具（`config`/`restart`/`watch`/`dispatch_repo`/`dispatch_meme_ingest` 的主人分支）在回注轮一律 fail-closed 拒绝，彻底杜绝网页/EH/沙盒注入内容在回注轮提权操作宿主。

---

## 4. `agents/` 目录与提示词契约

所有 Subagent 提示词（`.md`）与内部工具 Schema（`.json`）统一放 `AGENTS_ROOT`（`agents/`）下，由 `src/prompt/index.ts` 的通用 `loadAgentBundle(agentsRoot, name)` 与 `auditAgents` 加载校验，并受 `npm run prompts` 与 `test/prompts.test.ts` 守卫：
- `agents/drawer/`、`agents/local-draw/`、`agents/browser/`、`agents/draw-model-guides.md`（保留并复用）
- `agents/news/{system.md,tool.json}`（新增：独立新闻 Agent）
- `agents/draw/{system.md,tools.json}`（新增：画师编排 Agent）
- `agents/research/{system.md,tools.json}`（新增：全网调研 & 浏览编排 Agent）
- `agents/eh/{system.md,tools.json}`（新增：EH 专职 Agent）
- `agents/sandbox/{system.md,tools.json}`（新增：沙盒工程师 Agent）
- `agents/repo/{system.md,tools.json}`（新增：主人代码助理 Agent）
- `agents/meme-ingest/{fork.md}`（新增：Context-Fork 表情包入库尾部任务模板）
