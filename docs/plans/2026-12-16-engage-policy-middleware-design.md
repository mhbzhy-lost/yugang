# 群聊发言策略中间件（`engage-policy`）、`models.planner` 与主鱼 Prompt 瘦身设计规格

## 1. 背景与目标

当前自由活动群的 `ambient` 消息拍（`src/channel/engage-next.ts` + `src/app/rounds.ts`）每到 `engage.freeSeconds` 即全量打包提交主鱼，依靠主鱼自己在 system prompt 约束下决定“要不要调 `say_*`”。线上实测暴露出两个结构性问题：

1. **上下文自强化锁死**：零出口轮与连续开口轮都留在主会话历史中，导致主鱼要么连着几十拍停不下来（实测 `S18` / `S44`），要么连续 5–9 拍装死（`.5` / `.9`）。
2. **拍长职责耦合与高成本**：为了压住话痨，被迫把部分群的 `freeSeconds` 拉到 `600s`（牺牲 10 分钟即时性）；设为 `60s` 的群则每分钟全量唤醒主模型，烧主模型 token。
3. **主鱼 Prompt 冗余**：`prompt/scenes/group.md` 与全部 9 份 `prompt/personas/*/group.md` 反复堆砌“不必每条都回 / 自己刚说过话且没新话头就先收一收 / 没话接就安静看着”，与自由接话职责混杂。
4. **缺少「引用回复鱼」直通**：群友在 QQ 里直接引用回复鱼但未 `@` 鱼时（`quoted.fromSelf === true`），目前落入 `free_pass` 慢拍且列表未显式标出“回复了你”，容易显得冷漠或漏答。

本设计的目标：
- 引入**独立、无黑盒、可插拔的群聊发言策略中间件（`src/engage-policy/`）**，插在节拍器（`engage-next`）与主鱼轮次引擎（`rounds.ts`）之间，实现清晰的**两层解耦**：
  - **节拍器（`engage.freeSeconds`）** 控制「Planner 轻量调用频率」；
  - **策略中间件（`engage.policy`）** 控制「主鱼接到消息的频率与场感附注」。
- 新增独立的 **`models.planner`** 模型角色（**严禁静默回退 `models.main`**），配轻量便宜模型做无状态语义裁判；未配时自动降级为零调用的 `guide` 模式。
- 群友**引用回复鱼**（非引用合集、非明确 `@` 别人）直接在 `gate.ts` 视同必答直通秒回。
- 整体审查并瘦身主鱼 `prompt/scenes/group.md` 与 9 份 `prompt/personas/*/group.md`，剥离重复的“自我克制说教”，由 Planner 复用现有人格文本作为单一事实源。

## 2. 架构总览与边界不变量

```text
入站群消息
  ↓
[gate.ts]             ── 硬闸：@ 必答 (`mentioned`) / 合集拦截 (`next_pending`) / 引用回复鱼 (`replied_to_bot`) → 直通 debouncer → flushBurst（必答，不进策略中间件）
  │                      其余普通群消息 → `free_pass`
  ↓
[engage-next.ts]      ── 纯节拍器：按 `freeSeconds` 合批拍出增量 shard；冷场按 `freeBrowsePerHour` 独立触发 `[主动交流机会]`（正交不变）
  ↓
★ [src/engage-policy/] ★ ── 独立策略中间件（按群热配置 `planner | guide | off`，零黑盒数值，每拍一行结构化日志）
  │   ├─ SocialStateTracker：纯内存滑窗统计（10 分钟发言密度、距上次发言、连续略过拍数、上次发言后群友新消息数）
  │   ├─ mode = "off"     → 直接 allow（无附注）
  │   ├─ mode = "guide"   → 直接 allow + 客观社交场感附注（提示可跳过）
  │   └─ mode = "planner" → 独立轻量裁判 `agents/engage-planner/`（只走 `models.planner` 链，永不回退 `main`）
  │         ├─ 判 `no_reply` → skip：不唤醒主鱼、不调 submitRound、不推进 seenSeq（消息留 recent）
  │         ├─ 判 `reply`    → allow：附带场感 + 切入焦点（`targetMsgId` / `angle`）交给主鱼
  │         └─ 无模型/失败/超时 → 自动安全降级为 `guide` 放行，不阻塞群聊
  ↓（allow）
[rounds.ts: submitShardRound] ── 从 recent 补齐此前被 skip 拍的未读消息（按 `freeBatchMax` 封顶），拼装 `[群聊旁听状态]` 宿主附注提交主鱼；轮结束回写 `onRoundFinished`
```

### 全局不变量

1. **零黑盒数值**：不引入虚拟精力、心情值、虚拟日程或随机概率门；所有决策依据为客观滑窗统计与 Planner 显式 `reason`，每拍打印单行可观测日志 `[fish] policy <chatKey> -> allow|skip (<mode>: <reason>)`。
2. **绝不偷跑 `models.main`**：`resolvePlannerModelChain(cfg, chatKey)` 仅读取 `planner` 与 `fallbacks.planner`（含 `byGroup` 覆盖），绝不将 `main` 追加为隐式兜底终点；无可用模型时自动降级为 `guide` 模式并在启动时提示一次。
3. **前缀缓存零破坏**：策略附注仅作为当轮 user content 消息边界外（`> 消息结束` 之后）的宿主尾部段 `[群聊旁听状态]` 注入，绝不进 system prompt；并在 `src/compact.ts`（`HOST_TAIL_STRIP_PREFIXES`）剥离、在 `src/channel/prompt-guard.ts`（`SPOOFED_BRACKET_TAG_RE`）防伪中和，避免污染摘要与记忆抽取。
4. **模板锁零破坏**：不改动 `message_group_header`（`群里有新消息啦。`），保持权威模板测试 `test/fixtures/model-input-templates.md` 与 `test/prompt-inspect.test.ts` 兼容。
5. **正交机制不变**：`freeBrowsePerHour`（纯安静冷场自主门）、禁言时段（00:00–08:00 / 12:00–14:00 / 18:00–19:00）、`FREE_SPEAK_MAX_SEGMENTS = 4` 均原样保留，不互相叠加打架。
6. **合集硬闸不变**：引用合集或自带合集且未真 `@` 鱼，仍在 `gate.ts` 优先拦为 `next_pending`（主人 2026-11-04 定案优先于引用回复鱼）。
7. **模型可见文案三来源**：Planner 提示词与工具 Schema 放 `agents/engage-planner/{system.md,tool.json}`，宿主附注与标签放 `prompt/messages.md`，严禁在 `src/` 内嵌模型可见文案。

## 3. 详细规格

### 3.1 `models.planner` 独立模型角色（`config/models.json`）

- **角色注册**：
  - `ModelRole`、`FallbackModelRole`、`FALLBACK_ROLES`、`GroupModelRole`、`GROUP_ROLES` 均新增 `"planner"`；
  - `ModelsFile.models` 使用 `Partial<Record<Exclude<ModelRole, "planner">, RoleRef>> & { planner?: RoleRef | null; ... }`（避免与 `Partial<Record<ModelRole, RoleRef>>` 交集消掉 `null`）；`GroupModelsOverrideFile` 新增 `planner?: RoleRef | null`（同 `vision_fallback` / `wan_image`，支持 `null` 按群显式禁用）；
  - `FishModelsSelection` 新增可选 `planner?: FishModelConfig`（缺失或全局 `null` 时为 `undefined`，**绝不走回退 `main` 的通用循环**）；`GroupModelsOverride` 新增 `planner?: FishModelConfig | null`；
  - `models.fallbacks.planner` 与 `models.byGroup[g].fallbacks.planner` 按既有规则校验（支持 `[]` / `null` 禁用，去重并与主选互斥）；
  - `src/app/state.ts` 同步把 `modelSelection.planner` 与 `fallbacks.planner` 的 provider 挂载进 `models` 池并执行 `assertModelExists`；
  - `src/tools/config/tool.ts` 的 `models_switch`、`models_clear`、`models_disable`（加入 `DISABLEABLE` 列表）与 `src/tools/config/TOOL.md` 同步支持 `planner`；
  - `config/models.example.json` 补充 `planner` 可选示例与注释。
- **候选链解析**：
  - 导出 `resolvePlannerModelChain(selection: FishModelsSelection, chatKey?: string): readonly SubagentModelRef[]`（`SubagentModelRef` 字段为 `{ provider, modelId }`，由 `FishModelConfig` 的 `providerId` / `modelId` 映射）：
    - 读取目标群（或全局）生效的 `planner` 主选；若目标群显式设为 `null` 或全局未配 `planner`，直接返回空数组 `[]`（**绝不追加 `main`，也不在主选禁用时误跑 `fallbacks.planner`**）；
    - 仅当主选存在时，再按序拼接生效的 `fallbacks.planner` 并按 `provider/modelId` 去重返回。
- **用量记账**：Planner 调用用量经 `appendUsage("system:planner", ...)` 独立落盘，与主鱼对话用量分离，便于 `npm run usage` 审计成本。

### 3.2 配置面极简扩展（`fish.config.json`）

遵循 `AGENTS.md` §4 四处必同步契约（`src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example`、消费链路）：

- 新增类型 `export type EngagePolicyMode = "planner" | "guide" | "off"`；
- `EngageConfig` 新增 `policy: EngagePolicyMode`（`ENGAGE_DEFAULTS.policy = "planner"`）；
- `EngageGroupOverride` 新增 `policy?: EngagePolicyMode`（`engageSettingsOf` 按群覆盖回落全局）；
- 校验规则：
  - 全局非法值告警：`engage.policy 必须是 planner / guide / off，已回默认`；
  - 按群非法值告警：`engage.byGroup.<群号>.policy 必须是 planner / guide / off，已剔除该键`；
- 生效时机：随 `engage` 整块保持 `effect: "hot"`（热生效，无需重启）。

### 3.3 引用回复鱼直通必答（`gate.ts` → `debounce.ts` → `model-input.ts`）

- **`GateMessage` 扩展**：新增可选 `repliedToBot?: boolean`（由 `src/inbound/pipeline.ts` 传入：`msg.quoted?.fromSelf === true && mentionTargetsOf(msg.mentions) === undefined`；即仅当确认引用作者是鱼且未明确 `@` 别人时为 `true`；`get_msg` 失败时 `quoted` 为 `undefined`，天然 fail-closed）。
- **`gate.ts` 判定顺序**：
  1. `address` 非法 → `group_not_allowed`
  2. `private` → 认主人
  3. 群白名单 → `group_not_allowed`
  4. `msg.mentionsBot` → `{ enter: true, reason: "mentioned" }`
  5. `msg.repliedForward === true` 或 `(msg.forwardIds?.length ?? 0) > 0` → `{ enter: false, reason: "next_pending" }`（坚守合集硬闸）
  6. `msg.repliedToBot === true` → `{ enter: true, reason: "replied_to_bot" }`
  7. 其余 → `{ enter: true, reason: "free_pass" }`
- **防抖与必答语义**：
  - `pipeline.ts` 中 `decision.reason === "replied_to_bot"` 不进 `free_pass` shard 收集器，而是进 `debouncer.push(...)`；
  - `src/channel/debounce.ts` 中 `mustAnswer` 判定扩展为：整组任意一条 `mentionsBot === true` 或 `quoted?.fromSelf === true && mentionTargetsOf(mentions) === undefined`；
  - `flushBurst` 按 `burst.mustAnswer === true` 走必答语义（换页忙碌回机械语、零出口补跑兜底、不经策略中间件）。
- **消息行渲染与防伪**：
  - `prompt/messages.md` 新增 `message_replied_to_bot: [这条消息回复了你]`；
  - `src/channel/model-input.ts` 的 `renderMessageLine`：当 `!message.mentionsBot && message.mentionTargets === undefined && (message.quoted?.fromSelf === true || message.quotedAuthorIsSelf === true)` 时，若 `messages["message_replied_to_bot"]` 存在则输出该标签（不误标 `[这条消息@了你]`）；
  - `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 新增 `这条消息回复了你`。

### 3.4 独立策略中间件（`src/engage-policy/` + `agents/engage-planner/`）

#### 3.4.1 客观社交场感追踪器（`src/engage-policy/social-state.ts`）

纯内存、按 `chatKey` 隔离（默认滑窗 `WINDOW_MS = 10 * 60_000`），提供：
- `recordInbound(chatKey, { at, repliedToBot })`：记入同期群友消息时间戳（裁剪窗外旧记录）；若在鱼上次发言之后，累计 `peerMsgsSinceLastBotSpeak`；
- `recordBotRound(chatKey, { at, kind, spokeCount })`：
  - 若 `spokeCount > 0`：记录鱼发言时间戳、`lastBotSpeakAt = at`、清零 `consecutiveSilentBeats` 与 `peerMsgsSinceLastBotSpeak`；
  - 若 `spokeCount === 0` 且 `kind === "ambient"`：累加 `consecutiveSilentBeats`；
- `recordPolicySkip(chatKey, at)`：累加 `consecutiveSkippedBeats`（与 `consecutiveSilentBeats` 合并呈现为 `consecutiveQuietBeats`，鱼发言即清零）；
- `snapshot(chatKey, now)` 返回纯数据 `SocialStateSnapshot`：
  - `botSpeaksInWindow: number`（近 10 分钟鱼发言轮数）
  - `peerMsgsInWindow: number`（近 10 分钟群友消息条数）
  - `botSharePercent: number`（鱼发言占同期总消息百分比，0–100 整数）
  - `msSinceLastBotSpeak: number | undefined`（距上次开口毫秒数，`undefined` = 本进程尚无发言记录）
  - `peerMsgsSinceLastBotSpeak: number`（上次鱼发言后群友又发了几条）
  - `consecutiveQuietBeats: number`（连续未开口/被略过的自由拍数）

#### 3.4.2 轻量裁判 Agent（`agents/engage-planner/` + `src/engage-policy/planner-agent.ts`）

- **资产文件**（`AGENT_FILES` 在 `src/prompt/index.ts` 登记，`AGENT_DIRS` 在 `test/prompts.test.ts` 同步登记）：
  - `agents/engage-planner/system.md`：模板变量 `{{persona}}`（当前人格的 `persona.md` 摘录 + `group.md` 群聊偏好，单一事实源，严禁在 `src/` 硬编码人格特性）；说明裁判职责（默认倾向 `no_reply`，仅当话题命中人格兴趣/强吐槽点/能提供增量/顺着热聊时选 `reply`；结合客观场感避免高频抢话，也避免潜水太久错过好话头；必须调用 `submit_engage_decision`）。
  - `agents/engage-planner/tool.json`：单工具 `submit_engage_decision`：
    ```json
    {
      "name": "submit_engage_decision",
      "description": "提交本拍群聊旁听决策：决定让主鱼接话（reply）还是保持静默（no_reply）。",
      "parameters": {
        "type": "object",
        "properties": {
          "action": { "type": "string", "enum": ["reply", "no_reply"] },
          "reason": { "type": "string", "minLength": 1, "maxLength": 120 },
          "targetMsgId": { "type": "string" },
          "angle": { "type": "string", "maxLength": 60 }
        },
        "required": ["action", "reason"],
        "additionalProperties": false
      }
    }
    ```
- **执行参数**：复用 `runCleanSubagent`（与 `src/external/news-agent.ts` 完全同源），`role: "planner"`（原生兼容 `FallbackModelRole`），`maxSteps: 2`，硬超时 `PLANNER_TIMEOUT_MS = 20_000`，复用进程共享 `ModelCircuitBreaker`；**在 `submit_engage_decision` 工具 `execute` 闭包内校验并捕获结构化决策 `draft`，绝不 `JSON.parse(outcome.summary)`**（因 `runCleanSubagent` 会将 `summary` 包装进 `<untrusted_subagent_result>`）。
- **输入构造**：
  - 近期群聊干净上下文：取 `recent` 中最近 10 条群友消息（过滤合集、经 `neutralizeSpoofedHostTags` 脱敏，不含沉默轮），加上最近鱼发出的 3 条出站消息时间序穿插（由 `SocialStateTracker` 记录极简 `{ at, text }` 供背景，最多保留 5 条，单条截断 120 字）；
  - 本拍增量新消息列表（带 `[m:id]`、发送者、正文）；
  - 客观场感摘要行（近 10 分钟发言数/占屏比、距上次发言时长、连续静默拍数、上次发言后群友新消息数）。
- **严格校验与容错**：校验 `targetMsgId` 必须来自本拍或近期已知消息 ID（否则忽略该字段不报错）；任何超时、模型报错、工具参数校验失败且轮次结束仍未拿到 `draft`、或 `modelChain.length === 0` 一律返回降级信号，由中间件安全降级为 `guide` 放行，绝不抛错阻断群聊、绝不静默丢消息、绝不回退 `main`。

#### 3.4.3 宿主附注与防污染（`src/engage-policy/guidance.ts` + `prompt/messages.md`）

- `prompt/messages.md` 新增文案 key（全量通过死文案守卫校验）：
  - `engage_policy_header: [群聊旁听状态]`
  - `engage_policy_planner_line: 建议切入：{{angle}}（可参考结合眼前群聊自然接话，不须强行逐条回）`
  - `engage_policy_planner_target: 重点可接消息 [m:{{id}}]`
  - `engage_policy_guide_dense: 客观场感：近 10 分钟你已插话 {{speaks}} 次（同期群友 {{peers}} 条），刚刚聊得挺密；若无强话头可直接沉默不调 say_*。`
  - `engage_policy_guide_quiet: 客观场感：你已安静看屏约 {{minutes}} 分钟（连续略过 {{beats}} 拍），遇到有意思的话题可自然插一句。`
  - `engage_policy_guide_neutral: 客观场感：当前为群聊旁听，默认只看不说；有真正想接的话头再自然插一句，没话接直接不调 say_*。`
- 防污染双闸：
  - `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 新增 `"[群聊旁听状态]"`；
  - `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 新增 `群聊旁听状态[^\]\r\n]*`。

### 3.5 Workflow 接入与跳过拍上下文补齐（`rounds.ts` + `runtime.ts`）

- **`submitShardRound`（`src/app/rounds.ts`）**：
  1. 过滤 `const incoming = items.filter((m) => m.arrivalSeq === undefined || m.arrivalSeq > seenSeqOf(conv.id))`；
  2. 在 `inFlight` 预登记后、拼装图片和召回前，先冻结快照 `const recentSnapshot = recent.get(chatKey) ?? []`，调用 `decision = await engagePolicy.evaluate({ chatKey, items: incoming, recent: recentSnapshot, now: Date.now(), signal })`（人格文本由中间件内部 `personaTextOf(chatKey)` 读取，保持 `rounds.ts` 解耦）；
  3. 若 `decision.action === "skip"`：打印日志（已在中间件内打）、**直接返回**——不调 `planInlineImages`、不调记忆/人设召回、不调 `submitRound`、**不推进 `seenSeq`**；
  4. 若 `decision.action === "allow"`：
     - **补齐此前被 skip 拍的未读消息**：基于 `recentSnapshot`（冻结在 `await submitRound` 之前），找出 `incoming` 中最小有效 `arrivalSeq`（`minFreshSeq`），筛出 `seenSeq < m.arrivalSeq < minFreshSeq` 且非合集（`m.hasForward !== true`）且不在 `incoming` 中的未读群消息，拼在 `incoming` 之前形成 `const fresh = mergeSkippedRecentItems(...)`（总条数受 `engageSettings.freeBatchMax` 封顶，优先保最新，确保本拍 `incoming` 不被旧消息挤掉）；`pipeline.ts` 写入 `recentEntry` 时补充记录 `hasForward`（`repliedForward || (forwardIds?.length ?? 0) > 0`）与 `quoted`（如有），保证补齐消息的图片引用、视频引用、引用原文与 `@别人` 指向性完整保留；
     - 构造完 `sections` 后，若 `decision.guidance` 非空，追加至 `sections` 尾部；
     - `submitRound` 完成后照旧推进 `advanceSeenSeq(conv.id, maxArrivalSeq(fresh))`（严禁在 `await submitRound` 之后再读 `recent.get`，兼容 `test/engage-free.test.ts` 守卫）；
- **`submitRound` 结束反馈与真实出站摘要采集**：
  - 扩展 `BootRoundView.onSayCall(roundId, summary?: string)`（由 `say_words` / `say_voice` / `say_meme` / `say_media` 在校验通过并成功 `enqueueOutbound` 后传入极简摘要，单条截断 120 字；被拒绝的调用绝不记录）；
  - 在 `submitRound` 释放 `activeSubmitRounds` 与 `inFlight` 之后，以非阻塞容错调用 `engagePolicy.onRoundFinished(chatKey, { at: Date.now(), kind: roundKind, spokeCount: totalSayCount, spokenTexts })`（仅群聊会话调用，覆盖 `answer` / `ambient` / `injection` / `subagent_result`）。
- **启动提示**：`src/app/runtime.ts` 在启动检查配置时，若任一群或全局生效 `policy === "planner"` 但 `resolvePlannerModelChain` 为空，打印一行明确日志 `[鱼缸] engage.policy=planner 但未配置 models.planner，已自动降级为 guide 模式`。

### 3.6 主鱼 Prompt 整体审查与瘦身

- **`prompt/scenes/group.md`**：
  - 保留 `自由活动群` 稳定段首锚与 `[主动交流机会]` 关键词（守卫 `test/scene.test.ts` 与 `src/fish/scene-text.ts`）；
  - 第 1 段与第 15 段精简掉重复的“不必等点名 / 遇到有意思的就自然插话 / 没话接就安静看着”自判引导，收敛为：**群聊里顺着当前话题自然接话，聚焦真正值得回的 1–2 个话头；若本拍附有 `[群聊旁听状态]` 或 `[主动交流机会]`，按其中提示把握是否开口**；
  - 第 13 段 `@ 与身份` 补充 `[这条消息回复了你]` 与 `[这条消息@了你]` 同等必答。
- **全部 9 份 `prompt/personas/*/group.md`**：
  - 删去各文件里高度重复的“不必每条都回，自己刚说过话且没新话头就先收一收 / 没话接就安静看着”套话；
  - 保留并提炼每个角色真正的差异信息：**说话口吻与篇幅习惯、熟领域关键词（供 Planner 与主鱼共用同一事实源）、被 `@` 应答风格、攻防底线**。
- **同源验收**：瘦身前后均跑 `npm run prompts`、`npm run prompt:inspect -- --matrix --all-personas` 与 `node --test test/prompts.test.ts test/scene.test.ts test/prompt-inspect.test.ts`，验证 `P0 === 0`、字数净下降、无跨层指令冲突。

### 3.7 群聊图片按 Planner 窗口延迟剥离（`src/round-image-strip.ts` + `src/app/rounds.ts`）

解决「两张关联图恰好分落相邻两拍、第 1 拍结束立刻剥图导致第 2 拍主鱼跨拍失明」问题，同时将前缀缓存失效严格限制在尾部 10 条消息内：

- **精确原则**：群聊带图轮的 `image block` **在仍然落于 Planner 最近 10 条读取窗口内时保留**；一旦该轮覆盖的最大 `arrivalSeq` 滑出当前群 `recent` 末尾 10 条（`PLANNER_RECENT_WINDOW = 10`）的下界，才在下一轮 `finally` 结算时经 `stripRoundImages` 统一剥离。
- **纯内存追踪器**（`createWindowImageRetention` 位于 `src/round-image-strip.ts`）：
  - 按 `convKey` 记录 `{ entryIds: EntryId[], maxArrivalSeq: number, blockCount: number }` 队列；
  - 每次 `popExpired(convKey, windowFloorSeq, maxRetainedBlocks = 3)` 弹出所有满足 `maxArrivalSeq < windowFloorSeq` 的项，以及令总滞留 `blockCount` 超出 `maxRetainedBlocks`（默认 `3`）的最旧项（单轮本身 `blockCount > 3` 如合集多图或大 GIF 时当轮直接剥离不滞留，将滞留图像总量物理封顶在 ≤3 个 block）；
  - 换页（`compactWithGuard`）时清空该会话队列。
- **安全边界（零回归）**：
  - 私聊或无 `maxArrivalSeq` 的轮次：维持当轮结算立刻剥离，行为不变；
  - 本轮出现不支持图片的纯文本兜底降级（`!modelSupportsImage`）：该轮与所有滞留带图 entry 均立刻剥离，避免下轮切纯文本模型 400 报错；
  - 保持 `submitRound` 内层 `finally` 调用顺序 `stripRoundImages(...)` → `releaseTrackedInFlight()` 不变，兼容 `test/round-image-strip.test.ts:392-399`。

### 3.8 表情包 `say_meme` 池内向量语义兜底与主动发图引导（独立前置交付 `9af23e1`）

解决「线上 `say_meme` 偏向仅回应别人发的图片/动图、纯文字聊天几乎不主动发图」及「二级自由词字面未中时被一级词 `+2` 分截胡成盲抽、向量缓存始终 `0/477`」问题：

- **池内向量兜底（`src/media/meme-search.ts` + `src/tools/say_meme/tool.ts`）**：
  - `pickMemeMatch` 新增可选 `primaryMoods?: readonly string[]`，由 `say_meme/tool.ts` 透传 `deps.prompts.memeTags`（严守 `prompt/meme-tags.md` 唯一事实源，`src/` 零硬编码）；
  - 当关键词同时包含精确命中的一级情绪词与额外自由词时，先钉在该一级情绪池内用自由词词面打分（tag `+2` / caption `+1`）；字面 0 命中且配了 `embedder` 时，**在该一级情绪池内**调 `semanticSearchPool` 按自由词做语义匹配（绝不越池选到池外更高分图）；未达阈值或无 `embedder` 时池内避重随机兜底（不增加 `nomatch`）；
  - 未传 `primaryMoods`、无一级词、无自由词或该一级词库存为 0 时，完全保持既有全库旧逻辑。
- **主动发图引导（`src/tools/say_meme/TOOL.md`）**：删去“有跨轮冷却，刚用过隔一会儿再发”威慑语（真撞冷却由工具回执告知），补上纯文字聊天情绪时刻主动发图（单发或先 `say_words` 再补图）的场景引导，保持 13 个一级词与 `mentions` 规则。
- **入库二级词降噪（`agents/meme-ingest/fork.md`）**：二级自由词收敛为 1–2 个聊天用途/动作短词，禁打 `动图` / `Q版` / `粉毛` / `兽耳` 等纯画面介质词。


