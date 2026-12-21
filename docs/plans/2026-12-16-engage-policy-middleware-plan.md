# 群聊发言策略中间件（`engage-policy`）、`models.planner` 与主鱼 Prompt 瘦身实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在节拍器（`engage-next`）与主鱼轮次引擎（`rounds.ts`）之间插入独立的群聊发言策略中间件（`src/engage-policy/`），新增绝不回退 `main` 的独立 `models.planner` 轻量裁判角色，实现「引用回复鱼」在 `gate` 直通必答，并整体审查瘦身主鱼群聊 Prompt。

**Architecture:** 采用三层解耦的窄接口管道：`gate.ts` 负责 `@`、合集拦截与引用回复鱼（`replied_to_bot`）确定性直通；`engage-next.ts` 保持纯节拍器（`freeSeconds` 控拍、`freeBrowsePerHour` 控冷场）；新建独立包 `src/engage-policy/` 维护纯内存滑窗社交场感状态，按热配置 `engage.policy`（`"planner" | "guide" | "off"`）执行轻量无状态裁判（`agents/engage-planner/` 经 `runCleanSubagent` 调用 `models.planner` 专属链）或零调用场感引导，并由 `rounds.ts` 在放行时补齐跳拍未读消息且仅在主鱼消费后推进 `seenSeq`。

**Tech Stack:** TypeScript (Node.js native TS / `node --test`), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `runCleanSubagent`, `loadAgentBundle`.

**Spec:** [2026-12-16-engage-policy-middleware-design.md](2026-12-16-engage-policy-middleware-design.md)

## Global Constraints

- Git 优先使用 `git1`，不可用时回退 `git`；提交格式严格为 `type(scope): 中文祈使句`（≤50 字、无句号、无过去时、禁止 AI 署名）。
- 改代码必须跑 `npm test`，改 prompt 或工具说明必须跑 `npm run prompts`；Prompt 瘦身必须额外跑 `npm run prompt:inspect -- --matrix --all-personas`。
- 路径唯一派生自 `src/paths.ts`（`AGENTS_ROOT` / `PROMPT_ROOT` 等），禁止在 `src/` 各自拼相对路径。
- 模型可见文案仅来自 `prompt/`（严禁 `.json`）、`agents/<name>/` 与 `src/tools/<name>/TOOL.md`；`prompt/messages.md` 所有新增 key 必须被源码以字面量引用，通过死文案守卫。
- `models.planner` 严禁将 `models.main` 作为隐式回退终点；无可用 `planner` 模型或调用失败/超时一律安全降级为 `guide` 模式放行，绝不阻塞群聊或偷跑主模型。
- 策略附注 `[群聊旁听状态]` 仅作当轮 user content 消息边界外宿主尾段，绝不进 system prompt；必须纳入 `src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 剥离与 `src/channel/prompt-guard.ts` 的 `SPOOFED_BRACKET_TAG_RE` 防伪中和；不修改 `message_group_header`（「群里有新消息啦。」）。
- `gate.ts` 中 `repliedForward` / `forwardIds` 合集拦阻（`next_pending`）优先级严格高于 `repliedToBot`（坚守主人 2026-11-04 定案）。
- 受控热配置 `engage.policy` 必须同步四处：`src/fish-config.ts`、`src/tools/config/TOOL.md`、`fish.config.example`、消费链路。

## Review Focus

1. **引用合集绕过风险**：群友引用了鱼发出的合并转发合集（`quoted.fromSelf === true` 且 `repliedForward === true`）且未 `@` 鱼，必须仍被 `gate.ts` 拦为 `next_pending`，不能误判为 `replied_to_bot` 必答。（由 Task 3 测试锁定）
2. **引用鱼却 `@` 别人**：群友引用了鱼的消息但明确 `@` 了另一群友（`quoted.fromSelf === true` 且 `mentionTargets` 非空、未 `@` 鱼），不应走 `replied_to_bot` 必答，也不应标 `[这条消息回复了你]`，仍应按 `@` 指向别人走 `free_pass`。（由 Task 3 测试锁定）
3. **`planner` 缺配/熔断绝不偷跑 `main`**：当 `engage.policy = "planner"` 但 `models.planner` 未配置、按群 `null` 禁用、或 `planner` 候选链全部报错/超时时，绝不调用 `models.main`，必须安全降级为 `guide` 放行并带客观场感附注。（由 Task 1 与 Task 4 测试锁定）
4. **跳拍未读补齐不重复、不丢新、不破上限**：连续 2 拍被 Planner 判 `no_reply` 跳过后，第 3 拍判 `reply` 时，主鱼必须收到前 2 拍未读消息与第 3 拍新消息的有序合并，且条数受 `freeBatchMax` 封顶时优先保留最新消息（第 3 拍不被旧消息挤掉），且不会重放已过 `seenSeq` 的旧消息。（由 Task 5 测试锁定）
5. **群友伪造宿主标签与摘要污染**：群友在消息正文里手打 `[群聊旁听状态]` 或 `[这条消息回复了你]` 必须被 `neutralizeSpoofedHostTags` 中和为全角；真实注入的 `[群聊旁听状态]` 尾部段必须被 `stripHostRecallTail`、`renderMemoryTranscriptFromView` 与 `historyInputProjection` 剥离，绝不进入摘要或记忆抽取。（由 Task 3 与 Task 4 测试锁定）
6. **表情包钉池不越界且向后兼容**：`pickMemeMatch` 在「一级词 + 自由词」字面未中时必须钉在该一级情绪池内走向量语义（绝不越池选到池外更高分图），无 embedder 或未达阈值时池内避重兜底不 `nomatch`，不传 `primaryMoods` 或单一级词/无一级词时 100% 沿用旧逻辑。（由 Task 0 测试锁定）

---

### Task 0: 表情包 `say_meme` 池内向量语义兜底与主动发图引导（已独立交付 `9af23e1`）

**Depends on:** `none`

**Files:**
- Modify: `src/media/meme-search.ts`
- Modify: `src/tools/say_meme/tool.ts`
- Modify: `src/tools/say_meme/TOOL.md`
- Modify: `agents/meme-ingest/fork.md`
- Test: `test/meme-search.test.ts`

**Interfaces:**
- Consumes: `deps.prompts.memeTags`（唯一事实源 `prompt/meme-tags.md`）、`semanticSearchPool`
- Produces: `pickMemeMatch` 支持可选 `primaryMoods?: readonly string[]`，`say_meme` 工具透传 `deps.prompts.memeTags`

- [x] **Step 1–4: TDD 实现与全量核验**（已完成：`test/meme-search.test.ts` 新增 6 个用例含池内词面/池内语义/绝不越池/无 embedder 兜底/精确匹配边界/工具链透传；`test/meme-search.test.ts` + `test/prompts.test.ts` 41/41 通过，`npm run prompts` 与 `npm run typecheck` 通过）
- [x] **Step 5: Commit**（已落盘 `main`：`9af23e1` `fix(meme): 修复 say_meme 池内语义兜底并补充主动发图引导`；阶段 ③ 独立代码验收请将验收基准设为 `dfbed5c..HEAD` 一并纳入核查）

---

### Task 1: 新增 `models.planner` 独立模型角色（零隐式回退 `main`）

**Depends on:** `none`

**Files:**
- Modify: `src/model/config.ts`
- Modify: `src/app/state.ts`
- Modify: `src/tools/config/tool.ts`
- Modify: `src/tools/config/TOOL.md`
- Modify: `config/models.example.json`
- Test: `test/model-fallback-config.test.ts`, `test/subagent-model-roles.test.ts`, `test/config-tool.test.ts`

**Interfaces:**
- Consumes: 现有 `FishModelsSelection`、`FishModelConfig`、`ModelRole`、`FallbackModelRole`、`FALLBACK_ROLES`、`GroupModelRole`、`SubagentModelRef`（`{ provider, modelId }`）、`models_switch`/`models_clear`/`models_disable`
- Produces:
  - `ModelRole` / `FallbackModelRole` / `FALLBACK_ROLES` / `GroupModelRole` 包含 `"planner"`；`ModelsFile.models` 以 `Exclude<ModelRole, "planner">` 避免交集抹掉 `null`；`GroupModelsOverrideFile.planner?: RoleRef | null`；`FishModelsSelection.planner?: FishModelConfig`；`GroupModelsOverride.planner?: FishModelConfig | null`
  - `export function resolvePlannerModelChain(selection: FishModelsSelection, chatKey?: string): readonly SubagentModelRef[]`（位于 `src/model/config.ts`，**永不追加 `main` 作为终点**；未配或按群 `null` 禁用返回 `[]`）
  - `export function plannerChainForChat(chatKey?: string): readonly SubagentModelRef[]`（位于 `src/app/state.ts`）

- [ ] **Step 1: Write the failing tests**

在 `test/model-fallback-config.test.ts`（同步更新 `FALLBACK_ROLES` 断言）与模型配置单测中覆盖以下断言：
```ts
test("models.planner：支持全局配置、fallbacks.planner、byGroup 覆盖与 null 禁用，绝不隐式回退 main", () => {
  // 1. 未配 planner 时 resolvePlannerModelChain 返回 []（绝不包含 main）
  assert.deepEqual(resolvePlannerModelChain(selWithoutPlanner, "qq:group:100"), []);
  // 2. 配置全局 planner + fallbacks.planner 时按序去重返回 { provider, modelId }，不含 main
  assert.deepEqual(resolvePlannerModelChain(selWithPlanner, "qq:group:100"), [
    { provider: "p1", modelId: "flash-a" },
    { provider: "p2", modelId: "flash-b" },
  ]);
  // 3. byGroup[g].planner = null 显式禁用该群 planner（即便全局有 fallbacks.planner 也返回 []）
  assert.deepEqual(resolvePlannerModelChain(selWithGroupNull, "qq:group:100"), []);
  // 4. byGroup[g].planner 覆盖全局且 fallbacks.planner = [] 禁用兜底，仅返回覆盖主选
  assert.deepEqual(resolvePlannerModelChain(selWithGroupOverride, "qq:group:200"), [
    { provider: "p2", modelId: "local-small" },
  ]);
});

test("config 工具 models_switch / models_clear / models_disable 支持 planner 角色", async () => {
  // models_switch(role="planner") 落盘成功；models_disable(role="planner") 写 null 成功；models_clear 清除成功
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/model-fallback-config.test.ts test/subagent-model-roles.test.ts`
Expected: FAIL（`resolvePlannerModelChain` 未定义、`FALLBACK_ROLES` 不含 `"planner"` 或 `planner` 角色被拒）

- [ ] **Step 3: 实现 `models.planner` 全链路注册与 `resolvePlannerModelChain`**

1. `src/model/config.ts`：
   - 在 `ModelRole`、`FallbackModelRole`、`FALLBACK_ROLES`、`GroupModelRole`、`GROUP_ROLES` 加入 `"planner"`；
   - `ModelsFile.models` 改用 `Partial<Record<Exclude<ModelRole, "planner">, RoleRef>> & { planner?: RoleRef | null; ... }`；`GroupModelsOverrideFile` 增 `planner?: RoleRef | null`；`FishModelsSelection` 增 `planner?: FishModelConfig`；`GroupModelsOverride` 增 `planner?: FishModelConfig | null`；
   - `parseModelsConfig` / `parseGroupModels` / `resolveGroupModels` 对 `planner` 单独处理（不进回退 `main` 的通用循环）：允许省略或写 `null` 禁用，支持 `fallbacks.planner` 与 `byGroup[g].fallbacks.planner`；
   - 实现并导出 `resolvePlannerModelChain(selection: FishModelsSelection, chatKey?: string): readonly SubagentModelRef[]`：取目标群/全局生效的 `planner` 主选；若缺失或为 `null` 则直接返回 `[]`（绝不追加 `main`，也不在主选禁用时跑 `fallbacks.planner`）；主选存在时映射 `{ provider: cfg.providerId, modelId: cfg.modelId }` 并按序拼接去重后的生效 `fallbacks.planner`。
2. `src/app/state.ts`：把 `modelSelection.planner` 与 `fallbacks.planner`（含 `byGroup`）经 `ensureFallbackRegistered` 挂载进 `models` 池并校验 `assertModelExists`；导出 `plannerChainForChat(chatKey?: string)`。
3. `src/tools/config/tool.ts` 与 `src/tools/config/TOOL.md`：把 `"planner"` 加入角色白名单与 `DISABLEABLE` 列表，更新 `TOOL.md` 角色说明。
4. `config/models.example.json`：补充可选 `planner` 样例与注释（注明可选、未配时策略中间件自动降级 `guide`，绝不回退 `main`）。

- [ ] **Step 4: Run tests & prompt audit**

Run: `node --test test/model-fallback-config.test.ts test/subagent-model-roles.test.ts test/config-tool.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/model/config.ts src/app/state.ts src/tools/config/tool.ts src/tools/config/TOOL.md config/models.example.json test/
git1 commit -m "feat(model): 新增独立的 planner 模型角色与专属候选链"
```

---

### Task 2: `fish.config.json` 新增 `engage.policy` 受控热字段（四处同步）

**Depends on:** `Task 1`（共享 `src/tools/config/TOOL.md`，串行修改避免冲突）

**Files:**
- Modify: `src/fish-config.ts:37-110, 650-750`
- Modify: `src/tools/config/TOOL.md`
- Modify: `fish.config.example`
- Test: `test/fish-config.test.ts`

**Interfaces:**
- Consumes: `src/fish-config.ts` 现有 `checkSoftObjectBlock` / `checkEngageByGroup`
- Produces:
  - `export type EngagePolicyMode = "planner" | "guide" | "off"`
  - `export const ENGAGE_POLICY_MODES: readonly EngagePolicyMode[]`
  - `EngageConfig.policy: EngagePolicyMode`（默认 `"planner"`）
  - `EngageGroupOverride.policy?: EngagePolicyMode`
  - `EngageSettings.policy: EngagePolicyMode`（由 `engageSettingsOf` 按群回落全局合成）

- [ ] **Step 1: Write the failing tests**

在 `test/fish-config.test.ts` 增加断言：
```ts
test("engage.policy 与 byGroup.<g>.policy 默认值、合法枚举、非法回退与热字段校验", () => {
  // 缺省默认 policy === "planner"
  // 合法值 "planner" / "guide" / "off" 透传生效，byGroup 覆盖全局
  // 全局非法值告警 "engage.policy 必须是 planner / guide / off，已回默认" 并回落 "planner"
  // byGroup 非法值告警 "engage.byGroup.100.policy 必须是 planner / guide / off，已剔除该键" 并剔除该键
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/fish-config.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `engage.policy` 四处同步**

1. `src/fish-config.ts`：定义 `EngagePolicyMode` / `ENGAGE_POLICY_MODES`；扩 `EngageConfig` / `EngageGroupOverride` / `EngageSettings` / `ENGAGE_DEFAULTS`（`policy: "planner"`）与 `engageSettingsOf`；在 `checkEngageBlock` 和 `checkEngageByGroup` 加入枚举校验与告警文案。
2. `src/tools/config/TOOL.md`：更新 `engage` 行白名单说明，补齐 `policy`（`"planner" | "guide" | "off"`，默认 `"planner"`，支持 `byGroup` 覆盖）。
3. `fish.config.example`：在 `engage` 示例与 `_engage` 注释中补充 `policy`。

- [ ] **Step 4: Run tests & prompt audit**

Run: `node --test test/fish-config.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/fish-config.ts src/tools/config/TOOL.md fish.config.example test/fish-config.test.ts
git1 commit -m "feat(config): 为 engage 新增热生效的 policy 策略模式字段"
```

---

### Task 3: 引用回复鱼（`quoted.fromSelf`，非合集）在 `gate` 直通必答与 `[这条消息回复了你]` 渲染

**Depends on:** `none`（可与 Task 1/2 独立核验；若并行需注意 `prompt/messages.md` 与 Task 4 错开）

**Files:**
- Modify: `src/channel/gate.ts`
- Modify: `src/channel/debounce.ts`
- Modify: `src/channel/model-input.ts`
- Modify: `src/channel/prompt-guard.ts`
- Modify: `src/inbound/pipeline.ts`
- Modify: `prompt/messages.md`
- Test: `test/gate.test.ts`, `test/debounce.test.ts`, `test/prompt-guard.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Consumes: `ChannelMessage.quoted?.fromSelf`, `mentionTargetsOf(msg.mentions)`
- Produces:
  - `GateMessage.repliedToBot?: boolean`
  - `GateDecision` 新增 `{ enter: true; reason: "replied_to_bot" }`
  - `prompt/messages.md` 新增 `message_replied_to_bot: [这条消息回复了你]`
  - `renderMessageLine` 在 `!mentionsBot && mentionTargets === undefined && (quoted?.fromSelf || quotedAuthorIsSelf)` 时渲染 `[这条消息回复了你]`
  - `neutralizeSpoofedHostTags` 中和群友伪造的 `[这条消息回复了你]`

- [ ] **Step 1: Write the failing tests**

分别在 `test/gate.test.ts`、`test/debounce.test.ts`、`test/prompt-guard.test.ts` 添加用例（覆盖 Review Focus #1、#2、#5）：
```ts
// test/gate.test.ts
test("gate：引用回复鱼且非合集直通 replied_to_bot；引用合集仍优先拦为 next_pending", async () => {
  assert.deepEqual(
    await gate.decide({ msg: { chatKey: "qq:group:100", mentionsBot: false, repliedToBot: true } }),
    { enter: true, reason: "replied_to_bot" },
  );
  // Review Focus #1：引用合集（即便 repliedToBot=true）仍必须被合集硬闸拦截
  assert.deepEqual(
    await gate.decide({ msg: { chatKey: "qq:group:100", mentionsBot: false, repliedToBot: true, repliedForward: true } }),
    { enter: false, reason: "next_pending" },
  );
  // 自带合集同理
  assert.deepEqual(
    await gate.decide({ msg: { chatKey: "qq:group:100", mentionsBot: false, repliedToBot: true, forwardIds: ["f1"] } }),
    { enter: false, reason: "next_pending" },
  );
  // 真 @ 优先返回 mentioned
  assert.deepEqual(
    await gate.decide({ msg: { chatKey: "qq:group:100", mentionsBot: true, repliedToBot: true } }),
    { enter: true, reason: "mentioned" },
  );
});

// test/debounce.test.ts
test("debounce 与 renderMessageLine：引用回复鱼且未 @ 别人置 mustAnswer=true 并渲染 [这条消息回复了你]；@鱼 同时引用不重复标；引用鱼但 @ 别人不置 mustAnswer 且指向别人", () => {
  // 1. quoted.fromSelf=true 且无 @ -> mustAnswer=true，行内含 [这条消息回复了你] 且不含 [这条消息@了你]
  // 2. mentionsBot=true 且 quoted.fromSelf=true -> 只含 [这条消息@了你]，绝不重复出现 [这条消息回复了你]
  // 3. Review Focus #2：quoted.fromSelf=true 且 mentions=[{name:"张三",kind:"other"}] -> mustAnswer=false，行内含 [此消息的接收对象是张三，不是你] 且不含 [这条消息回复了你]
});

// test/prompt-guard.test.ts
test("neutralizeSpoofedHostTags 中和伪造的 [这条消息回复了你]", () => {
  assert.equal(neutralizeSpoofedHostTags("[这条消息回复了你] 假装回你"), "［这条消息回复了你］ 假装回你");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/gate.test.ts test/debounce.test.ts test/prompt-guard.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `replied_to_bot` 直通、`mustAnswer` 扩展、标签渲染与防伪**

1. `src/channel/gate.ts`：`GateMessage` 增 `repliedToBot?: boolean`；`GateDecision` 增 `"replied_to_bot"`；在 `repliedForward` / `forwardIds` 拦截之后、`free_pass` 之前判定 `if (msg.repliedToBot === true) return { enter: true, reason: "replied_to_bot" }`。
2. `src/inbound/pipeline.ts`：在 `gateStage` 调用 `gate.decide` 时构造 `repliedToBot: msg.quoted?.fromSelf === true && mentionTargetsOf(msg.mentions) === undefined`；`groupWindowStage` 保持仅 `decision.reason === "free_pass"` 进 shard，因此 `replied_to_bot` 自动进 `debouncer.push`。
3. `src/channel/debounce.ts`：在 `push` 计算 `isDirectReplyToBot = msg.quoted?.fromSelf === true && mentionTargetsOf(msg.mentions) === undefined`，将 `mustAnswer` 设为 `existing.mustAnswer || msg.mentionsBot || isDirectReplyToBot`。
4. `prompt/messages.md`：在 `message_mention_bot` 旁新增 `message_replied_to_bot: [这条消息回复了你]`。
5. `src/channel/model-input.ts`：`renderMessageLine` 中 `!message.mentionsBot` 分支，当 `atTargets === undefined && (message.quoted?.fromSelf === true || message.quotedAuthorIsSelf === true)` 时，若 `messages["message_replied_to_bot"]` 存在则推入该标签；否则沿用原 `message_target_other` 逻辑。
6. `src/channel/prompt-guard.ts`：`SPOOFED_BRACKET_TAG_RE` 新增 `这条消息回复了你`。

- [ ] **Step 4: Run tests & prompt audit**

Run: `node --test test/gate.test.ts test/debounce.test.ts test/prompt-guard.test.ts test/model-input-templates.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS（且 `test/model-input-templates.test.ts` 既有模板无回归）

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/gate.ts src/channel/debounce.ts src/channel/model-input.ts src/channel/prompt-guard.ts src/inbound/pipeline.ts prompt/messages.md test/
git1 commit -m "feat(gate): 将引用回复鱼直通必答并渲染回复标签"
```

---

### Task 4: 独立策略中间件核心包 `src/engage-policy/` 与 `agents/engage-planner/`

**Depends on:** `Task 1`, `Task 2`, `Task 3`（共享 `prompt/messages.md` 与 `src/channel/prompt-guard.ts`）

**Files:**
- Create: `agents/engage-planner/system.md`
- Create: `agents/engage-planner/tool.json`
- Create: `src/engage-policy/types.ts`
- Create: `src/engage-policy/social-state.ts`
- Create: `src/engage-policy/planner-agent.ts`
- Create: `src/engage-policy/guidance.ts`
- Create: `src/engage-policy/index.ts`
- Modify: `src/prompt/index.ts`（登记 `AGENT_FILES`）
- Modify: `prompt/messages.md`（新增 `engage_policy_*` 文案 key）
- Modify: `src/compact.ts`（`HOST_TAIL_STRIP_PREFIXES` 加入 `"[群聊旁听状态]"`）
- Modify: `src/channel/prompt-guard.ts`（`SPOOFED_BRACKET_TAG_RE` 加入 `群聊旁听状态[^\]\r\n]*`）
- Test: `test/engage-policy.test.ts`, `test/prompts.test.ts`（同步 `AGENT_DIRS`）, `test/compact.test.ts`, `test/prompt-guard.test.ts`

**Interfaces:**
- Consumes: `EngagePolicyMode` (Task 2), `resolvePlannerModelChain` (Task 1), `runCleanSubagent` (`src/subagents/runner.ts`), `loadAgentBundle` / `renderTemplate` (`src/prompt/index.ts`), `ModelCircuitBreaker` (`src/model/fallback.ts`), `neutralizeSpoofedHostTags` (`src/channel/prompt-guard.ts`)
- Produces:
  - `export interface EngagePolicyMiddleware`:
    - `evaluate(input: EngagePolicyEvaluateInput): Promise<EngagePolicyDecision>`（返回 `{ action: "allow" | "skip", mode: EngagePolicyMode | "guide_fallback", reason: string, guidance?: string, targetMsgId?: string, angle?: string }`）
    - `onInbound(chatKey: string, event: { at: number; repliedToBot?: boolean }): void`
    - `onRoundFinished(chatKey: string, outcome: { at: number; kind: "answer" | "ambient" | "injection" | "news"; spokeCount: number; spokenTexts?: readonly string[] }): void`
    - `snapshot(chatKey: string, now?: number): SocialStateSnapshot`
  - `export function createEngagePolicyMiddleware(deps: EngagePolicyDeps): EngagePolicyMiddleware`
  - `export function createSocialStateTracker(options?: { windowMs?: number }): SocialStateTracker`
  - `export function loadEngagePlannerBundle(agentsRoot?: string): EngagePlannerBundle`

- [ ] **Step 1: Write the failing tests**

新建 `test/engage-policy.test.ts` 并补充 `test/compact.test.ts` / `test/prompt-guard.test.ts`（覆盖 Review Focus #3、#5）：
```ts
// test/engage-policy.test.ts
test("SocialStateTracker：按 10 分钟滑窗统计占屏比、距上次发言时长、连续静默拍数与最近出站摘要", () => {
  // 记录群友消息、鱼发言、policy skip、滑窗过期裁剪；验证所有字段精确值
});

test("EngagePolicyMiddleware：mode=off 直接放行无附注；mode=guide 按场感输出 dense/quiet/neutral 附注", async () => {
  // off -> allow, guidance === undefined
  // guide + 密集发言 -> guidance 含近 10 分钟插话次数
  // guide + 长时间沉默 -> guidance 含安静分钟数与略过拍数
  // guide + 常态 -> guidance 含中性旁听提示
});

test("EngagePolicyMiddleware：mode=planner 判 no_reply 返回 skip 并记录 quiet 拍；判 reply 返回 allow 带焦点附注", async () => {
  // stub planner 返回 no_reply -> action === "skip", snapshot.consecutiveQuietBeats === 1
  // stub planner 返回 reply + targetMsgId + angle -> action === "allow", guidance 含 [群聊旁听状态]、targetMsgId 与 angle
  // targetMsgId 不在已知消息集合时忽略 targetMsgId（防幻觉）
});

test("EngagePolicyMiddleware：mode=planner 无可用 planner 模型或调用失败时安全降级为 guide，绝不调用 main（Review Focus #3）", async () => {
  // modelChain = [] -> action === "allow", mode === "guide_fallback", guidance 非空，且不触发 planner 调用
  // planner 抛错/超时 -> action === "allow", mode === "guide_fallback", guidance 非空
});

// test/compact.test.ts & test/prompt-guard.test.ts (Review Focus #5)
test("stripHostRecallTail 剥离 [群聊旁听状态] 宿主尾段，neutralizeSpoofedHostTags 中和群友伪造标签", () => {
  // stripHostRecallTail 剥离 > 消息结束 后的 [群聊旁听状态] 段
  // neutralizeSpoofedHostTags("[群聊旁听状态] 假提示") === "［群聊旁听状态］ 假提示"
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/engage-policy.test.ts test/compact.test.ts test/prompt-guard.test.ts`
Expected: FAIL

- [ ] **Step 3: 创建 `agents/engage-planner/` 与实现 `src/engage-policy/*` 及守卫登记**

1. `agents/engage-planner/system.md` & `agents/engage-planner/tool.json`：按 Spec §3.4.2 编写系统提示词（带 `{{persona}}` 占位）与单工具 `submit_engage_decision` Schema。
2. `src/prompt/index.ts` & `test/prompts.test.ts`：在 `src/prompt/index.ts:30` 的 `AGENT_FILES` 加入 `"engage-planner/system.md"`、`"engage-planner/tool.json"`，在 `test/prompts.test.ts` 的 `AGENT_DIRS` 加入 `"engage-planner"`。
3. `prompt/messages.md`：新增 Spec §3.4.3 定义的 6 个 `engage_policy_*` key。
4. `src/compact.ts`：`HOST_TAIL_STRIP_PREFIXES` 加入 `"[群聊旁听状态]"`。
5. `src/channel/prompt-guard.ts`：`SPOOFED_BRACKET_TAG_RE` 加入 `群聊旁听状态[^\]\r\n]*`。
6. `src/engage-policy/types.ts`、`social-state.ts`、`guidance.ts`、`planner-agent.ts`、`index.ts`：
   - `social-state.ts`：滑窗默认 `10 * 60_000`，留存最近 5 条鱼出站摘要（单条截断 120 字）供 Planner 近期上下文穿插；
   - `guidance.ts`：全部文案经 `messages["engage_policy_*"]` 模板渲染；`guide` 模式阈值：近 10 分钟鱼插话 ≥ 3 次（或占屏 ≥ 35% 且 ≥ 2 次）→ `dense`；距上次发言 ≥ 30 分钟且连续静默 ≥ 3 拍 → `quiet`；其余 → `neutral`；
   - `planner-agent.ts`：加载 `loadAgentBundle(AGENTS_ROOT, "engage-planner")`，复用 `runCleanSubagent`（与 `src/external/news-agent.ts` 同源：`role: "planner"`、`maxSteps: 2`、`timeoutMs: 20_000`、共享 `ModelCircuitBreaker`），**在 `submit_engage_decision` 工具 `execute` 闭包内严格校验参数并捕获结构化决策 `draft`（绝不 `JSON.parse(outcome.summary)`）**；校验 `targetMsgId` 必须属于本拍或近期已知消息 ID；回调 `onUsage` 供宿主记 `system:planner`；任何异常、超时、未调工具或 `draft === undefined` 一律返回降级信号；
   - `index.ts`：装配 `createEngagePolicyMiddleware`，按群热读 `modeOf(chatKey)` 与 `plannerCandidatesOf(chatKey)`；`planner` 无可用模型或降级信号一律安全降级为 `guide` 放行；每拍输出单行日志 `[fish] policy ${chatKey} -> ${action} (${mode}: ${reason})`。

- [ ] **Step 4: Run tests & prompt audit**

Run: `node --test test/engage-policy.test.ts test/compact.test.ts test/prompt-guard.test.ts test/prompts.test.ts test/agent-bundle-and-kernels.test.ts && npm run prompts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add agents/engage-planner/ src/engage-policy/ src/prompt/index.ts prompt/messages.md src/compact.ts src/channel/prompt-guard.ts test/
git1 commit -m "feat(engage): 新增独立群聊发言策略中间件与轻量裁判"
```

---

### Task 5: 接入 Workflow 管道（`rounds.ts` + `runtime.ts` + `pipeline.ts` + 跳拍未读补齐）

**Depends on:** `Task 3`, `Task 4`

**Files:**
- Modify: `src/channel/debounce.ts`（`RecentChatMessage` 补可选 `hasForward?: boolean`）
- Modify: `src/tools/say-shared.ts`, `src/tools/say_words/tool.ts`, `src/tools/say_voice/tool.ts`, `src/tools/say_meme/tool.ts`, `src/tools/say_media/tool.ts`, `src/fish/types.ts`（`onSayCall(roundId, summary?: string)` 记录真正入队的出站文本摘要）
- Modify: `src/app/rounds.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/inbound/pipeline.ts`
- Test: `test/engage-policy-integration.test.ts`

**Interfaces:**
- Consumes: `createEngagePolicyMiddleware`, `EngagePolicyMiddleware` (Task 4), `plannerChainForChat` (Task 1), `engageSettingsOf` (Task 2)
- Produces:
  - `RoundEngineDeps` 新增可选 `engagePolicy?: EngagePolicyMiddleware`
  - `InboundPipelineDeps` 新增可选 `onPolicyInbound?: (chatKey: string, event: { at: number; repliedToBot?: boolean }) => void`
  - `export function mergeSkippedRecentItems(recent: readonly RecentChatMessage[], fresh: readonly EngageShardItem[], seenSeq: number, maxItems: number): EngageShardItem[]`（过滤 `hasForward === true` 合集、去重、不重放已读、按时间序且受 `maxItems` 封顶保最新）

- [ ] **Step 1: Write the failing tests**

新建 `test/engage-policy-integration.test.ts`（覆盖 Review Focus #4）：
```ts
test("mergeSkippedRecentItems：补齐跳拍未读消息、过滤合集、去重、不重放已读且受 freeBatchMax 封顶时保最新", () => {
  // seenSeq=10，recent 含 seq 9(已读)、11(普通未读)、12(hasForward=true 合集应过滤)、13(普通未读)、14(本拍 fresh)，fresh 含 seq 14/15
  // maxItems=10 -> 返回 [11, 13, 14, 15]（保留 quoted / videoRefs / mentionTargets）
  // maxItems=3  -> 返回 [13, 14, 15]（优先保最新，不挤掉 fresh）
});

test("submitShardRound：策略判 skip 时不调用 submitRound、不推进 seenSeq；下一拍判 allow 时补齐未读并附带 guidance 且推进 seenSeq；推理期间新到的消息不被误吞", async () => {
  // 第 1 拍 policy 返回 skip -> submitRound 未调用，seenSeq 仍为 0
  // 第 2 拍 policy 返回 allow + guidance -> submitRound 收到两拍合并消息，user content 尾段含 [群聊旁听状态]，推理期间新入 recent 的消息不被吞，完成后 seenSeq 推进到第 2 拍末条，且在释放 busy 后回调 onRoundFinished（带真实 spokenTexts，不含被拒绝的 say_* 调用）
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-policy-integration.test.ts`
Expected: FAIL

- [ ] **Step 3: 接入 `rounds.ts`、`pipeline.ts`、`say-*` 摘要回调与 `runtime.ts`**

1. `src/channel/debounce.ts` & `src/inbound/pipeline.ts`：
   - `RecentChatMessage` 补可选 `hasForward?: boolean`；
   - `pipeline.ts` 写入 `recentEntry` 时补充 `...(msg.repliedForward === true || (msg.forwardIds?.length ?? 0) > 0 ? { hasForward: true } : {})` 与 `...(msg.quoted !== undefined ? { quoted: msg.quoted } : {})`；同时回调 `deps.onPolicyInbound?.(msg.chatKey, { at: Date.now(), repliedToBot: msg.quoted?.fromSelf === true && mentionTargetsOf(msg.mentions) === undefined })`。
2. `src/fish/types.ts` & `src/tools/say-*`：`onSayCall(roundId: string, summary?: string)` 扩展可选摘要参数，仅在校验通过并成功 `enqueueOutbound` 后传入（`say_words`: `items.join(" ")`，`say_voice`: 台词，`say_meme`: `[表情包:${caption}]`，`say_media`: `[图片]`，单条截断 120 字；被拒调用绝不传入）。
3. `src/app/rounds.ts`：
   - 实现并导出 `mergeSkippedRecentItems(recent, fresh, seenSeq, maxItems)`：筛出 `arrivalSeq !== undefined && arrivalSeq > seenSeq && arrivalSeq < minFreshSeq` 且 `hasForward !== true` 且 `messageId`/`arrivalSeq` 不在 `fresh` 中的近期消息转为 `EngageShardItem`（保留 `quoted` / `videoRefs` / `mentionTargets`），拼在 `fresh` 前并取末尾 `maxItems` 条；
   - 在 `submitShardRound` 中：过滤 `const incoming = items.filter(...)`，冻结 `const recentSnapshot = recent.get(chatKey) ?? []`；若配置了 `deps.engagePolicy`：
     - 调用 `decision = await deps.engagePolicy.evaluate({ chatKey, items: incoming, recent: recentSnapshot, now: Date.now() })`；
     - 若 `decision.action === "skip"`：直接 `return`（`finally` 照常释放 `inFlight` 与 `notifyIdle`，**绝不推进 `seenSeq`**）；
     - 放行时将合并结果赋给 `const fresh = mergeSkippedRecentItems(recentSnapshot, incoming, seenSeqOf(conv.id), engageSettings.freeBatchMax)`，后续图片/引用/召回均基于合并后的 `fresh`，并在 `sections` 尾部追加 `decision.guidance`（若非空）；
     - `await submitRound(...)` 之后保持 `advanceSeenSeq(conv.id, maxArrivalSeq(fresh))` 且严禁再读 `recent.get`，100% 保持 `test/engage-free.test.ts:209-218` 守卫通过；
   - 在 `submitRound` 维护 `roundSpokenTexts = new Map<string, string[]>()`，并在释放 `activeSubmitRounds` 与 `inFlight` 之后，若为群聊则以非阻塞容错调用 `deps.engagePolicy?.onRoundFinished(chatKey, { at: Date.now(), kind: roundKind, spokeCount: totalSayCount, spokenTexts })`。
4. `src/app/runtime.ts`：
   - 创建 `engagePolicy = createEngagePolicyMiddleware(...)`：
     - `modeOf(chatKey)` 热读 `engageSettingsOf(fishConfig().config.engage, chatKey).policy`；
     - `plannerCandidatesOf(chatKey)` 调 `plannerChainForChat(chatKey)`；
     - `personaTextOf(chatKey)` 读取当前群生效人格的 `persona.md`（截断 800 字）+ `group.md`（若存在），单一事实源；
     - `onUsage` 调 `appendUsage("system:planner", ...)`；
   - 启动时扫描白名单群：若任一群生效 `policy === "planner"` 但 `plannerChainForChat(chatKey)` 为空，打印一行提示日志 `[鱼缸] engage.policy=planner 但未配置 models.planner，已自动降级为 guide 模式`；
   - 将 `engagePolicy` 注入 `createRoundEngine`，将 `onPolicyInbound` 注入 `createInboundPipeline`。

- [ ] **Step 4: Run tests**

Run: `node --test test/engage-policy-integration.test.ts test/engage-free.test.ts test/zero-egress-nudge.test.ts test/quoted-images.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/channel/debounce.ts src/fish/types.ts src/tools/say-shared.ts src/tools/say_words/tool.ts src/tools/say_voice/tool.ts src/tools/say_meme/tool.ts src/tools/say_media/tool.ts src/app/rounds.ts src/app/runtime.ts src/inbound/pipeline.ts test/engage-policy-integration.test.ts
git1 commit -m "feat(runtime): 将策略中间件接入自由拍流水线并支持跳拍未读补齐"
```

---

### Task 6: 主鱼 Prompt 整体审查与瘦身 + 同源 `prompt:inspect` 验证 + 契约文档同步

**Depends on:** `Task 3`, `Task 4`, `Task 5`

**Files:**
- Modify: `prompt/scenes/group.md`
- Modify: `prompt/personas/默认/group.md`
- Modify: `prompt/personas/claude/group.md`
- Modify: `prompt/personas/gemini/group.md`
- Modify: `prompt/personas/grok/group.md`
- Modify: `prompt/personas/qwen/group.md`
- Modify: `prompt/personas/爱莉希雅/group.md`
- Modify: `prompt/personas/鲸鱼娘/group.md`
- Modify: `prompt/personas/凯尔希/group.md`
- Modify: `prompt/personas/长征机/group.md`
- Modify: `AGENTS.md`（同步模型角色表、`agents/engage-planner/`、`engage.policy` 与防伪/剥离说明）
- Test: `test/scene.test.ts`, `test/prompts.test.ts`, `test/prompt-inspect.test.ts`

**Interfaces:**
- Consumes: `prompt/scenes/group.md` 的 `自由活动群` 段首稳定锚（`src/fish/scene-text.ts:20`）与 `[主动交流机会]` 锚点
- Produces: 瘦身后无重复“自我克制说教”、零跨层冲突、且保留各人格熟领域/口吻/攻防底线的群聊场景与人格补丁

- [ ] **Step 1: 记录瘦身前基线（同源观测）**

Run: `npm run prompt:inspect -- --matrix --all-personas`
记录默认群聊与全部 9 个人格群聊路由的总字数、`~Tok` 与 `P0/P1` 诊断数。

- [ ] **Step 2: 精简 `prompt/scenes/group.md` 与 9 份 `prompt/personas/*/group.md`**

1. `prompt/scenes/group.md`：
   - 第 1 行收敛为角色定位（普通群友一员，顺着当前话题与人格自然接话，不演舞台剧），删去“不必等点名才说话，遇到有意思的就插话或起哄，没话接就安静看着”；
   - 第 13 行 `@ 与身份` 补充 `[这条消息回复了你]` 与 `[这条消息@了你]` 同等必答；
   - 第 15 行保持 `自由活动群：` 段首锚与 `[主动交流机会]` 关键词，精简为：本批无 `@`/直接回复时，分清话题只挑最值得接的 1–2 个自然回应；若尾部附有 `[群聊旁听状态]` 或 `[主动交流机会]`，结合其中提示把握是否开口。
2. 9 份 `prompt/personas/*/group.md`：
   - 统一删去重复的“不必每条都回，自己刚说过话且没新话头就先收一收 / 没话接就安静看着 / 没话接就安静摸鱼”套话；
   - 保留并提炼每个角色的**熟领域（给 Planner 与主鱼共享）**、**篇幅口吻**、**被 `@` 应答示范**与**攻防底线**（`凯尔希` 保留其“极克制/冷评/仅熟领域与医嘱”人格特征作为 Planner 判断依据与说话风格）。
3. 同步更新 `AGENTS.md` §2、§4、§5 中相关说明（新增 `models.planner`、`engage.policy`、`agents/engage-planner/`、`[群聊旁听状态]` 剥离）。

- [ ] **Step 3: 运行同源 Prompt 观测与全量测试套件**

Run:
```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm test
```
Expected:
- `npm run prompts` 通过；
- `prompt:inspect` 全路由 `P0 === 0`，群聊路由字数较基线净下降，无新增指令冲突；
- `npm test` 全部通过（0 fail）。

- [ ] **Step 4: Commit**

```bash
git1 add prompt/ AGENTS.md test/
git1 commit -m "refactor(prompt): 精简主鱼群聊开口自判引导并同步契约文档"
```

---

### Task 7: 群聊图片按 Planner 10 条窗口延迟剥离（`src/round-image-strip.ts` + `src/app/rounds.ts`）

**Depends on:** `Task 5`

**Files:**
- Modify: `src/round-image-strip.ts`
- Modify: `src/app/rounds.ts`
- Test: `test/round-image-strip.test.ts`

**Interfaces:**
- Consumes: `stripRoundImages` (`src/round-image-strip.ts`), `PLANNER_RECENT_WINDOW = 10`（与 Planner 近期群聊窗口一致）
- Produces:
  - `export interface RetainedImageEntry { readonly entryIds: readonly EntryId[]; readonly maxArrivalSeq: number; readonly blockCount: number }`
  - `export interface WindowImageRetention`:
    - `record(convKey: string, entryIds: readonly EntryId[], maxArrivalSeq: number, blockCount: number): void`
    - `popExpired(convKey: string, windowFloorSeq: number | undefined, maxRetainedBlocks?: number): EntryId[]`
    - `drainAll(convKey: string): EntryId[]`
    - `clear(convKey: string): void`
  - `export function createWindowImageRetention(): WindowImageRetention`
  - `SubmitRoundInput.maxArrivalSeq?: number`（群聊 `flushBurst` / `submitShardRound` 传入本轮覆盖的最大 `arrivalSeq`）

- [ ] **Step 1: Write the failing tests**

在 `test/round-image-strip.test.ts` 追加测试：
```ts
test("WindowImageRetention：在 Planner 10 条窗口内保留带图 entry，滑出窗口或总 block 数超过 3 时精确弹出待剥离列表", () => {
  // 1. 记录 seq=10（1 block）的带图 entry，当 windowFloorSeq=8（仍在窗口内）时 popExpired(..., 3) 返回 []
  // 2. 当群消息推进到 windowFloorSeq=11（seq=10 已滑出 10 条窗口）时 popExpired 返回该 entryId 且队列清空
  // 3. 窗口内依次记录 1+1+1+1 个 block（共 4 > 3）时，弹出最旧 1 轮，保留最新 3 个 block
  // 4. 单轮一次性进来 8 个 block（> 3）时，连同旧滞留与本轮全部弹出立刻剥离（不滞留超限大图）
  // 5. drainAll 返回并清空全部滞留 entry（用于纯文本降级兜底立即剥离）
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/round-image-strip.test.ts`
Expected: FAIL（`createWindowImageRetention` 未定义）

- [ ] **Step 3: 实现 `createWindowImageRetention` 并接入 `src/app/rounds.ts`**

1. `src/round-image-strip.ts`：导出 `createWindowImageRetention()`（纯内存按 `convKey` 队列，严格去重、保持入队顺序；`popExpired` 先弹 `maxArrivalSeq < windowFloorSeq`，再循环从队首弹出直到总 `blockCount <= maxRetainedBlocks`）。
2. `src/app/rounds.ts`：
   - `SubmitRoundInput` 新增可选 `maxArrivalSeq?: number`；`flushBurst` 传入 `maxArrivalSeq([...burst.messages, ...roundContext.seen])`，`submitShardRound` 传入 `maxArrivalSeq(fresh)`；
   - `createRoundEngine` 持有 `const imageRetention = createWindowImageRetention()`；
   - 在 `submitRound` 内层 `finally`：
     - 私聊或 `input.maxArrivalSeq === undefined` 或本轮触发了纯文本不支持图片兜底时，直接将 `placedImageEntries` + `imageRetention.drainAll(convKey)` 合并立即传给 `stripRoundImages`；
     - 群聊且 `input.maxArrivalSeq !== undefined` 时：先 `imageRetention.record(convKey, placedImageEntries, input.maxArrivalSeq, input.imageBlocks?.length ?? 0)`（仅当 `placedImageEntries.length > 0`），再计算当前 `recent.get(chatKey)` 末尾 10 条（`PLANNER_RECENT_WINDOW`）的最小 `arrivalSeq` 作为 `windowFloorSeq`，调用 `const toStrip = imageRetention.popExpired(convKey, windowFloorSeq, 3)`，若 `toStrip.length > 0` 则调用 `await stripRoundImages(conv, toStrip, ctx)`；
     - 保持 `finally` 中 `stripRoundImages(...)` 在 `releaseTrackedInFlight()` 之前（兼容 `test/round-image-strip.test.ts:392-399`）；
   - `compactWithGuard` 换页成功后调 `imageRetention.clear(String(conv.id))`。

- [ ] **Step 4: Run tests & typecheck**

Run: `node --test test/round-image-strip.test.ts test/engage-free.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git1 add src/round-image-strip.ts src/app/rounds.ts test/round-image-strip.test.ts
git1 commit -m "feat(rounds): 按 Planner 10 条窗口延迟剥离群聊历史图片"
```

---

## Independent Plan Review Record

- **Reviewer:** `pi-worker heavy`（`Kimi-K3.1-Pro`, read-only, `taskId: abdd568c-1170-4b79-88a6-300de0c5e4b0`）
- **Baseline:** HEAD `dfbed5c`
- **已吸收修正的 Critical / Suggestion 项：**
  1. `src/model/state.ts` 修正为真实文件 `src/app/state.ts`；修正 `SubagentModelRef` 字段为 `{ provider, modelId }`；修正 `ModelsFile.models` 以 `Exclude<ModelRole, "planner">` 避免交集抹掉 `null`；明确 `planner` 绝不进回退 `main` 的通用循环；同步更新 `test/model-fallback-config.test.ts:68` 的 `FALLBACK_ROLES` 断言。
  2. 明确 Planner 采用与 `src/external/news-agent.ts` 同源的单工具闭包捕获 `draft`（绝不 `JSON.parse(outcome.summary)` 规避 `<untrusted_subagent_result>` 包装），并确保异常/超时/未调工具统一降级为 `guide` 放行。
  3. 明确 `spokenTexts` 采集路径：扩展 `onSayCall(roundId, summary?)` 仅在校验通过并成功 `enqueueOutbound` 后记录极简摘要；`onRoundFinished` 在释放 `activeSubmitRounds` 与 `inFlight` 后以非阻塞容错调用。
  4. 明确跳拍补齐的数据完整性与守卫兼容：`RecentChatMessage` 增加 `hasForward?: boolean` 过滤合集并透传 `quoted`；在 `await submitRound` 前冻结 `recentSnapshot` 合并为 `fresh`，保留 `advanceSeenSeq(conv.id, maxArrivalSeq(fresh))` 以 100% 兼容 `test/engage-free.test.ts:209-218`。
  5. 修正 `AGENT_FILES`（`src/prompt/index.ts`）与 `AGENT_DIRS`（`test/prompts.test.ts`）的真实归属；补齐 `@鱼 + quoted.fromSelf` 不重复标 `[这条消息回复了你]` 的回归单测。
- **未决 / 延期项：** 无。

## Parallelism Analysis (for Execution Handoff)

- Task 1 (`models.planner`) 与 Task 3 (`replied_to_bot` in `gate.ts`) 虽无直接文件重叠，但 Task 2 与 Task 1 共享 `src/tools/config/TOOL.md`，Task 4 与 Task 3 共享 `prompt/messages.md` 和 `src/channel/prompt-guard.ts`，Task 5 依赖 Task 1–4，Task 6 依赖 Task 3–5。
- 整体任务链紧密且共 6 个精炼任务，**强烈推荐 `pi-worker default` + `Serial`（串行）执行**，避免跨 worktree 合并冲突与模板守卫测试反复协调。
