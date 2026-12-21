# 群聊对话质感治理实施计划（v2：已吸收阶段①审查 + 社区最佳实践）

> 对应设计方案：`docs/plans/2026-12-20-group-chat-quality-design.md`  
> 日期：2026-12-20  
> 基线提交：`main`（在独立 worktree / 分支实施）  
> 核心红线：严格 RED→GREEN；`src/` 零硬编码文案与人格名；采用**事前动态尾注**不做 `say_words` 事后拒发重写；1v1 退场**严禁硬轮数上限**；改代码必跑 `npm test`，改 prompt/工具文案必跑 `npm run prompts`。

---

## 任务总览与依赖关系

```
Task 1（事前风格漂移检测与动态尾注：style-hint + guidance + rounds 接线） ──┐
Task 2（撤 replied_to_bot 必答 + 零出口补跑收口：gate + debounce + nudge）  ──┼─▶ Task 5（集成核验 + 全套门禁）
Task 3（客观 1v1 信号 + 裁判软退场 + 审计：social-state + planner + audit） ──┤
Task 4（Prompt 正向化精修：scenes/group + 重灾区人格书 + prompts 守卫）     ──┘
```

- **并行说明**：Task 1、Task 2、Task 3 都会触及 `src/app/rounds.ts` 或 `prompt/messages.md`，体量精炼紧凑（共 5 个小任务），**推荐单路串行**（零合并冲突，一气呵成）。

---

## Task 1：事前风格漂移检测与动态尾注（Dynamic Author's Note）

**目标**：建立 100% 人格无关的事前漂移检测 `src/egress/style-hint.ts`，在提交群聊主鱼轮前扫 `ledger.recent` 最近 2 条常规短聊天，若已连撞 2 次同尾缀 / 同开头引子 / `——`，在当轮 `[群聊旁听状态]` 尾段注入一行极轻正向提示（零额外 LLM 往返、零延迟、护前缀缓存、换页自动剥离）。

**涉及文件**：
- 新建：`src/egress/style-hint.ts`
- 修改：`src/engage-policy/guidance.ts`（新增 `appendGuidanceLine`）、`src/app/rounds.ts`（群聊提交前拼入事前风格尾注）、`prompt/messages.md`（新增 `style_hint_closer` / `style_hint_opener` / `style_hint_dash`）
- 新建测试：`test/style-hint.test.ts`

**步骤（RED → GREEN）**：
1. 先写 `test/style-hint.test.ts`（RED）：
   - `extractCloserToken`：覆盖 `…哼`、`…哼！`、`…嘛♪`、`…哼！♪`、`…（）`、`…()`、`…～`、`…~`、Emoji/ZWJ 组合、无口癖普通句返回 `undefined`；
   - `extractOpenerToken`：按码点计算 2–4 字引子，覆盖中英文分隔符（`，,、。\.！!？?~～…:：;；\s`）与开引号剥离（`「卧槽，…` → `"卧槽"`），1 字短应答（`行，…`）和长主语句返回 `undefined`；
   - `detectStyleHint(recent, now)`：
     - 最近 2 条常规短消息（2 小时内）均同尾缀 → `{ code: "style_hint_closer", token }`；均同开头 → `style_hint_opener`；均含 `——` → `style_hint_dash`；仅 1 条或中间夹了不同句式 → `null`；
     - 超过 2 小时（`STYLE_HINT_WINDOW_MS = 2 * 3600_000`）旧记录不计入；
     - 多行文本、按码点 `> 180` 字长消息、含 `http(s)://` 链接的历史出站自动过滤不参与口吻统计；
     - 优先级：closer > opener > dash，单次至多返回 1 条；
   - `appendGuidanceLine`：当轮已有 `[群聊旁听状态]` 时追加单行（无空行，确保 `HOST_TAIL_STRIP_PREFIXES` 整段剥离）；无既有尾注时自动包一层 `engage_policy_header`；私聊不注入。
2. 实现 `src/egress/style-hint.ts`、`appendGuidanceLine`、`src/app/rounds.ts` 群聊接线与 `prompt/messages.md` 三条正面模板。
3. 跑 `node --test test/style-hint.test.ts test/engage-policy.test.ts test/compact*.test.ts` 与 `npm run prompts`，确认全绿后提交：`feat(egress): 新增群聊事前动态风格尾注打断上下文自锚定`。

---

## Task 2：撤掉 `replied_to_bot` 必答旁路与零出口补跑收口

**目标**：必答闸严格回归只有 `@`；消除同发送者 debounce 窗口内非 `@` 引用消息触发零出口补跑的漏洞；保留 `[这条消息回复了你]` 事实标签与 `quoteFromReply` 强制引用样式语义。

**涉及文件**：
- 修改：`src/channel/gate.ts`、`src/channel/debounce.ts`、`src/zero-egress-nudge.ts`、`src/app/rounds.ts`、`src/inbound/pipeline.ts`、`src/channel/model-input.ts`
- 更新测试：`test/gate.test.ts`、`test/debounce.test.ts`、`test/zero-egress-nudge.test.ts`（或相关测试文件）、`test/inbound-pipeline.test.ts`

**步骤（RED → GREEN）**：
1. 先改测试（RED）：
   - `test/gate.test.ts`：非 `@` 引用回复鱼返回 `{ enter: true, reason: "free_pass" }`；引用合集仍拦 `"next_pending"`；真 `@` 仍返回 `"mentioned"`；
   - `test/debounce.test.ts`：引用回复鱼且未 `@` 别人时 **`burst.mustAnswer === false`**，行内仍渲染 `[这条消息回复了你]`（`@鱼` 不重复标，`@别人` 标接收对象不标回复）；
   - `test/zero-egress-nudge.test.ts`：`shouldNudgeZeroEgress({ roundKind: "answer", status: "done", sayCount: 0, alreadyNudged: false, mustAnswer: false })` 返回 `false`；缺省 `mustAnswer` 或 `mustAnswer: true` 返回 `true`；补充「同发送者 pending 窗 + 引用鱼 + 非 `@` + 零出口不补跑」断言。
2. 实现源码修改：
   - `src/channel/gate.ts`：删除 `GateMessage.repliedToBot`、`GateDecision` 的 `"replied_to_bot"` 及 `:97-99`；
   - `src/channel/debounce.ts:213`：`burst.mustAnswer = burst.messages.some((m) => m.mentionsBot);`，在 `quoteFromReply` 旁加注释说明仅控制引用样式不决定必答；
   - `src/zero-egress-nudge.ts`：`ZeroEgressNudgeInput` 增加 `mustAnswer?: boolean`，`if (input.mustAnswer === false) return false;`；
   - `src/app/rounds.ts`：调用 `shouldNudgeZeroEgress` 传 `mustAnswer`（私聊 `true`，群聊 `flushBurst` 传 `burst.mustAnswer`）；
   - `src/inbound/pipeline.ts:381` 调 `gate.decide({ msg })` 不再注入 `repliedToBot`；`src/channel/model-input.ts:153` 更新注释。
3. 跑 `node --test test/gate.test.ts test/debounce.test.ts test/zero-egress-nudge.test.ts test/inbound-pipeline.test.ts test/model-input*.test.ts`，全绿后提交：`refactor(gate): 撤除引用回复必答旁路并收口零出口补跑门禁`。

---

## Task 3：客观 1v1 连续来回信号、裁判软退场与审计观测

**目标**：精确统计滑窗内与同一群友连续 1v1 来回轮数（第三人插话即归零、沉默轮/新闻/异步回注/合集父消息不干扰、bot 事件取首次发言时刻防乱序），将 `[回复了你]` 与客观轮数喂给 `planner` / `guide` / 审计报告，**严禁硬轮数上限**。

**涉及文件**：
- 修改：`src/engage-policy/types.ts`、`src/engage-policy/social-state.ts`、`src/engage-policy/planner-agent.ts`、`src/engage-policy/guidance.ts`、`src/engage-policy/audit-log.ts`、`src/engage-policy/audit-report.ts`、`src/engage-policy/index.ts`、`src/inbound/pipeline.ts`、`src/app/rounds.ts`、`src/channel/prompt-guard.ts`、`agents/engage-planner/system.md`、`prompt/messages.md`
- 更新测试：`test/engage-policy.test.ts`、`test/planner-audit.test.ts`、`test/prompt-guard.test.ts`

**步骤（RED → GREEN）**：
1. 先补失败测试（RED）：
   - `test/engage-policy.test.ts`：
     - `P(A) → B → P(A) → B → P(A)` → `soloExchangeTurns === 2`、`soloExchangePeerId === "A"`；
     - 尾部 `B` 自洽：`P(A) → B → P(A) → B` → `soloExchangeTurns === 2`；全 `B` 或 `anon` 结尾 → `0`；
     - 同侧连发折叠：`P(A), P(A) → B(spokeCount=2) → P(A)` → `1` 轮；
     - 轮型白名单：`spokeCount=0` 沉默轮、`news`、`injection` 均不写入 `B`、不制造假交替也不打断计数；
     - 时间错位防线：bot 传 `firstSpeakAt` 早于群友下一条到达时间时，按 `firstSpeakAt` 有序插入正确计出 `P → B → P`；
     - **第三人插话清零**：再入一条 `P(B)` → `soloExchangeTurns === 0`；超滑窗 `windowMs` 归零；乱序时间戳归位正确；
     - **合集父消息排除**：`hasForward === true` 的入站不触发 `onPolicyInbound`（在 `inbound-pipeline` 测）；
     - **无硬上限守卫**：`soloExchangeTurns === 10` 时 `planner` 仍正常调用裁判不短路；
     - `buildPlannerTask`：同时测试 **fresh shard（仅 `quoted.fromSelf: true`）** 与 **recent（`quotedAuthorIsSelf: true`）** 均正确由宿主前置 `[回复了你] `，且 `@别人` 不标；`soloExchangeTurns >= 2` 时 `[客观场感]` 出现 1v1 统计、`0/1` 时不出现；
     - `guidance` 拆分测试：`renderGuideGuidance`（`soloExchangeTurns >= 2`）用 `engage_policy_guide_solo`；`renderPlannerGuidance`（`soloExchangeTurns >= 3`）用不与 `reply` 冲突的 `engage_policy_planner_solo`；
   - `test/prompt-guard.test.ts`：群友手打 `[回复了你]` 被中和为 `［回复了你］`；
   - `test/planner-audit.test.ts`：同步 `PlannerAuditSnapshot` 断言（含 `soloExchangeTurns` 可选字段及旧日志缺字段兼容），`formatPlannerCases()` 在 `soloExchangeTurns > 0` 时展示 `1v1:N轮`。
2. 实现上述源码、`agents/engage-planner/system.md` 升级（删旧无限豁免、写入无硬上限软退场原则）及 `prompt/messages.md` 两条文案（`engage_policy_guide_solo` / `engage_policy_planner_solo`）。
3. 跑 `node --test test/engage-policy.test.ts test/planner-audit.test.ts test/prompt-guard.test.ts test/inbound-pipeline.test.ts` 与 `npm run prompts`，全绿后提交：`feat(engage-policy): 接入客观 1v1 连续来回信号与裁判无硬上限软退场`。

---

## Task 4：Prompt 正向化精修（以爱莉希雅为样板，去粉红大象与跨层转指）

**目标**：全面改为正面自足写法，降低鲸鱼娘 / Grok / Qwen / Claude / Gemini 的自指词与示范台词锚定，微调爱莉希雅 `♪` 频次，并同步全部 `test/prompts.test.ts` 守卫。

**涉及文件**：
- 修改：`prompt/scenes/group.md`、`prompt/messages.md`（更新 `message_replied_to_bot` 注释）、`prompt/README.md`
- 修改：`prompt/personas/鲸鱼娘/persona.md`、`prompt/personas/grok/persona.md`、`prompt/personas/爱莉希雅/persona.md`、`prompt/personas/qwen/group.md`、`prompt/personas/claude/persona.md`、`prompt/personas/claude/group.md`、`prompt/personas/gemini/persona.md`、`prompt/personas/gemini/group.md`
- 修改：`test/prompts.test.ts`（同步更新 `:754-755` 原「同等必答」断言、`:773` Claude 断言与 `:777` Qwen 原「日常反应示范」断言）

**步骤（RED → GREEN）**：
1. 逐份按设计方案 §2 A2 正向化精修上述 Markdown 文件，严格守卫：
   - `scenes/group.md` 完全自足，零跨层转指、零人格名、零开拍自判套话；
   - 各人格书去掉负面禁令堆砌（粉红大象），保留鲜明性格骨架与攻防底线。
2. 同步更新 `test/prompts.test.ts:754-755, 772-778`（守卫 `@` 必答且 `[这条消息回复了你]` 不再含「同等必答」，保留差异信息守卫）。
3. 跑 `npm run prompts`（必须零告警、P0=0、P1=0）+ `node --test test/prompts.test.ts test/prompt-inspect.test.ts`，全绿后提交：`refactor(prompt): 以爱莉希雅为样板正向精修群聊场景与重灾区人格`。

---

## Task 5：全量集成验证与收口

1. 运行全部相关 + 架构守卫测试套件：
   - `node --test test/style-hint.test.ts test/gate.test.ts test/debounce.test.ts test/zero-egress-nudge.test.ts test/inbound-pipeline.test.ts test/engage-policy.test.ts test/planner-audit.test.ts test/prompt-guard.test.ts test/prompts.test.ts test/prompt-inspect.test.ts test/index-registration.test.ts test/harness-assembly.test.ts test/static-tool-surface.test.ts test/tools.test.ts`
2. 运行 `npm run typecheck`、`npm run prompts`、`npm test`（核对零新增回归）。
3. 核查 `git1 log --oneline` 与 `git1 status --short`，准备进入 **阶段③ 整分支验收审查**。
