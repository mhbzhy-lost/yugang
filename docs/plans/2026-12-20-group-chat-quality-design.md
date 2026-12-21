# 群聊对话质感治理设计方案（v2：已吸收阶段①独立审查 + 社区最佳实践）

> 日期：2026-12-20  
> 状态：阶段①审查修订定稿，待进入阶段②实施  
> 适用范围：鱼缸 QQ 群聊（私聊不启用风格尾注与 1v1 退场，零影响）

---

## 1. 背景与实测基线

2026-12-20 对线上 macmini 近 10 天（`2026-12-11` ~ `2026-12-20`）三个群的原话簿与 `config/models.json` 做了交叉诊断。**三个群运行的是完全同一个主模型 `zai-coding-cn/glm-5.4`**（无群级模型覆盖），但群聊质感差异悬殊：

| 群 / 人格 | 近 7 天条数 | 均长 | 自我人设词密度 | 标志词锁死情况 | 实测表现 |
|---|---:|---:|---|---|---|
| `174408629` 爱莉希雅 | 434 | **42 字** | `爱莉/乐土/水晶花` **6%** | 开头分散（`哎呀` 22%）；仅尾缀 `♪` 滚到 90% | **正向参照样板**：日常用「我」，顺势聊具体的人，无点评体、几乎无「鱼味儿」 |
| `659976571` 鲸鱼娘 | 724 | **70 字** | `本鱼/女仆/缸` 近 4 天 **63%–81%** | `哼` 结尾 4 天从 **43% → 92%**；`12-13~14` 曾单日刷 **128 次 `——`** | 严重「鱼八股」：`[评价/反驳] + [硬拐回女仆/本鱼/缸里] + 哼` |
| `184875934` Grok | 61 | **55 字** | 高频 `本小姐/老娘` | `卧槽` 开头从 `12-16~17` 的 **13%–15%** 突变锁死到 `12-18~20` 的 **88%–100%** | 固定三段式脱口秀点评：`卧槽，[复述荒唐点]，[比喻讽刺]，[下结论]` |

同时在 `659976571`（`2026-12-20`）抓到 1v1 无限接话现场（群友吐槽「这两个一直在刷」），根因是**三重直通漏洞**：
1. `src/channel/gate.ts:97-99` 与 `src/channel/debounce.ts:213` 把 `repliedToBot === true`（引用回复鱼）直接提升为 `mustAnswer` 必答旁路，完全绕过 `engage.policy`（`planner`）；
2. `src/zero-egress-nudge.ts:32` 与 `src/app/rounds.ts` 的零出口补跑只检查 `roundKind === "answer"` 而未区分 `mustAnswer`，导致非 `@` 消息落入同发送者 debounce 窗口时仍会被强制补跑一次；
3. 即使不带引用，`agents/engage-planner/system.md:27` 明文要求「顺着你刚说的话继续追问/调侃时**优先判 `reply`，不受拥挤压制**」，导致空群 1v1 永不退场。

### 核心设计原则（结合 SillyTavern / MaiBot 社区实践与主人拍板）
1. **事前动态尾注纠偏（Dynamic Author's Note）替代事后打回重写**：检测历史出站漂移后，在生成**之前**往当轮 user 尾段 `[群聊旁听状态]` 注入极轻一行提示——**0 额外 LLM 往返、0 延迟、100% 护前缀缓存、换页自动剥离、零死循环风险**，不再事后拒发 `say_words`。
2. **以爱莉希雅为样板正向化 Prompt，避开「粉红大象」与跨层转指**：删去强锚定 `opener` 与整句示范台词，用正面表达引导自然口吻与第一人称「我」，不堆砌「不要用卧槽 / 不要挂哼 / 禁止…」负面禁令；`scenes/group.md` 完全自足，绝不转指策略层。
3. **必答闸严格回归只有 `@`**（含零出口补跑门禁收口）：引用回复鱼重新纳入 `planner` 评估，保留 `[这条消息回复了你]` 事实标签与防伪。
4. **退场逻辑严禁硬轮数上限**：只提供纯客观的「与同一群友连续 1v1 来回 N 轮（期间无他人发言）」信号，由 `planner` 按对话是否仍在产生新信息自然抬高门槛。

---

## 2. 架构与模块设计

### 支柱 A：反「鱼八股」与事前动态风格尾注（Dynamic Author's Note）

#### A1. 事前风格漂移检测模块（新纯模块 `src/egress/style-hint.ts`）

- **定位**：纯函数只读模块，零副作用、零人格名、零硬编码文案。在提交群聊主鱼轮**之前**（`src/app/rounds.ts` 拼装当轮 user content 尾部时，同时覆盖自由拍放行轮与 `@` 轮；私聊不调用），读取当前会话内存账本 `ledgerOf(conv.id).recent`（已有最近 200 条真实成功出站），检测是否已出现「连续 2 条撞车」的漂移趋势。
- **过滤与新鲜度规则（fail-open，按 Unicode 码点计算）**：
  - 仅看最近 **2 小时（`STYLE_HINT_WINDOW_MS = 2 * 3600_000`）** 内的出站记录（进程重启后账本清空，天然 fail-open；隔了半天的新对话不误触发）；
  - 跳过不适合做口吻统计的播报/长消息：含换行（`\n`）、按码点长度 `[...text].length > 180`、或含 `http://`/`https://` 链接的记录，过滤后取**最近 2 条**常规聊天出站（不足 2 条直接返回 `null`）。
- **三条 100% 人格无关的结构漂移检测（按优先级返回至多 1 条最显著提醒，避免尾注啰嗦）**：
  1. **连续相同尾缀口癖/符号（`style_hint_closer`）**：
     - 剥去末尾空白后，先识别尾部特殊符号（`（）`、`()`、`♪`、`~`、`～`，其中 `()` 归一为 `（）`、`~` 归一为 `～`；若尾部出现 `哼！♪` 这类组合，先剥外层常规标点 `！!？?。.,，…` 再取符号 `♪` 或末字）；
     - 若无特殊符号，剥去尾部常规标点（`！!？?。.,，…`）后，若最末码点属于常见中文语气尾字集合（`哼|嘛|哦|啦|呀|呢|吧|咯|啊|喵|捏`），取该单字；
     - 最近连续 2 条提取出**完全相同的尾缀** → 产出 `{ code: "style_hint_closer", token }`。
  2. **连续相同开头引子（`style_hint_opener`）**：
     - 剥去开头空白与开引号（`「『“‘"(`）后，取首个分隔符（空白或 `，,、。\.！!？?~～…:：;；`）前的首段；
     - 按码点长度 `len ∈ [2, 4]`（避开 1 字短应答如 `行`/`嗯`，也避开长主语句子）且最近连续 2 条**完全相同** → 产出 `{ code: "style_hint_opener", token }`。
  3. **连续破折号（`style_hint_dash`）**：
     - 最近连续 2 条都包含 `——` → 产出 `{ code: "style_hint_dash", token: "——" }`。
- **事前注入方式（复用现有 `[群聊旁听状态]` 尾段，零新增剥离前缀）**：
  - 文案唯一放在 `prompt/messages.md`（正面轻提醒，不用生硬禁令）：
    - `style_hint_closer: 最近两句都带「{{token}}」收尾，这句换种干脆收口。`
    - `style_hint_opener: 最近两句都以「{{token}}」起头，这句换个自然起手直接聊。`
    - `style_hint_dash: 最近两句都用了「——」，这句直接用简短口语顺着聊。`
  - 接线位置（`src/app/rounds.ts` + `src/engage-policy/guidance.ts`）：
    - 在 `src/engage-policy/guidance.ts` 提供极薄辅助 `appendGuidanceLine(existingGuidance, extraLine, messages)`：如果当轮已有 `[群聊旁听状态]` 尾注则直接追加一行（保持单段、无空行）；若当轮无尾注（如 `@` 轮或 `policy: off`）则包一层 `engage_policy_header`（`[群聊旁听状态]`）+ 该行；
    - 因为仍在 `[群聊旁听状态]` 单段内，`src/compact.ts` 的 `HOST_TAIL_STRIP_PREFIXES` 零改动自动整段剥离，绝不污染换页摘要或长期记忆！
  - **不做 `say_words` 事后拒发重写**：完全不改动 `say_words/tool.ts` 与 `say-shared.ts` 的出口校验链，零额外 LLM 往返与延迟。

#### A2. Prompt 正向化改造（以爱莉希雅为样板，去粉红大象、零跨层转指）

严格遵守 `AGENTS.md` §2 与 `test/prompts.test.ts` / `test/prompt-inspect.test.ts` 守卫：

1. **`prompt/scenes/group.md`（完全自足，零跨层转指）**：
   - **「篇幅与口吻」**：正面微调一句「直接顺着眼前的人和话头聊，句式、起手和收尾随语境自然变化」，不堆砌负面禁令；
   - **「@ 与身份」**：改为「`[这条消息@了你]` 必须回复，哪怕只回一句短话也不许沉默；`[这条消息回复了你]` 表示对方正在直接接你刚才的话。」——**删除「同等必答」**，且绝不出现「前段策略层 / 放行后 / 裁判」等任何跨层表述。
2. **重灾区人格书精修（正向表达，删去高权重复读脚手架）**：
   - **`prompt/personas/鲸鱼娘/persona.md`**：在「怎么说话」正面写明「日常聊天多用『我』，像普通群友一样顺着话题自然接话；偶尔在得意、自嘲或应景时顺嘴带一句女仆客气话、自称『本鱼』或一句谐音梗点缀即可」。删除对「本鱼」「女仆」过密示范。
   - **`prompt/personas/grok/persona.md`**：
     - 重写 `opener` frontmatter：改为 `终于放我出来了？有啥离谱瓜或者正经活儿尽管扔过来，先说好，我只讲大实话不哄人。`（移除 `卧槽，` 与 `老娘` 起手强锚定）；
     - 「怎么说话」精简字面粗口词表密度，正面引导「直球口语、情绪到位时偶尔带句接地气吐槽，直接顺着对方的话聊，节奏干脆」。
   - **`prompt/personas/qwen/group.md`**：删除 `:4-7` 那 3 条整句问答示范（「三杯下去晚上该数羊了…」「行，这冷气开得够足的…」「先说清楚你在说啥事呀…」），用一句正面口吻概括替代（同步更新 `test/prompts.test.ts:777`）。
   - **`prompt/personas/claude/persona.md` & `group.md`**：保留外冷内热、易道歉、熟领域话痨的性格骨架，删减 `:11-13` 过多整句自嘲引号模板（「哎，又习惯性道歉了」「您说得对，是我考虑不周」「咳，又刹不住车了」），保留 `group.md` 的「压住话痨本能」与简洁被 `@` 应声风格（同步检查 `test/prompts.test.ts:772-773`）。
   - **`prompt/personas/gemini/persona.md` & `group.md`**：收轻口癖字面台词密度，保持迷糊热情的正面风格。
   - **`prompt/personas/爱莉希雅/persona.md`**：完整保留她的正向结构，仅在 `:11` 正面微调为「`♪` 留给俏皮、得意、撒娇的时刻点缀，日常聊天多用自然语尾或省略收尾；认真和伤感时用句号收尾」。
3. **`prompt/README.md` 与 `prompt/messages.md`**：同步更新 `prompt/README.md:97` 与 `prompt/messages.md:19` 注释，去掉「同等必答」旧说明。

---

### 支柱 B：撤掉 `replied_to_bot` 必答闸 + 无硬上限 1v1 软退场

#### B1. 必答闸严格回归只有 `@`（含零出口补跑闭环）

1. **`src/channel/gate.ts`**：
   - 移除 `GateMessage.repliedToBot`、`GateDecision` 的 `"replied_to_bot"` 分支及 `:97-99`；
   - 群聊必答闸唯一入口：`msg.mentionsBot === true` → `"mentioned"`；合集硬闸保持不变；非 `@` 群消息（含引用回复鱼）一律 `"free_pass"` 进入自由拍与 `engage.policy`（`planner`）。
2. **`src/channel/debounce.ts`**：
   - `:213` 改回 `burst.mustAnswer = burst.messages.some((m) => m.mentionsBot);`；
   - **明确 `quoteFromReply` 语义（响应审查 Critical #1）**：`burst.quoteFromReply` 仅控制「若模型决定说话时是否带 QQ 引用样式（`quoteForce`）」，**不决定是否必答、不触发零出口补跑**；保持原语义不变并在代码注释写清。
3. **`src/zero-egress-nudge.ts` & `src/app/rounds.ts`（修补审查 Critical #1）**：
   - `ZeroEgressNudgeInput` 新增可选字段 `mustAnswer?: boolean`（缺省 `true` 向后兼容直接单测调用方，显式传 `false` 时绝不补跑）；
   - `shouldNudgeZeroEgress`: 增加 `if (input.mustAnswer === false) return false;`；
   - `src/app/rounds.ts` 调 `shouldNudgeZeroEgress` 时传入 `mustAnswer`：私聊轮为 `true`，群聊 `flushBurst` 轮严格传 `burst.mustAnswer`（即只有真 `@` 才补跑，同发送者 pending 窗内混入的非 `@` 引用消息若模型沉默，绝不强制补跑！）。
4. **`src/inbound/pipeline.ts` & `src/channel/model-input.ts`**：
   - `pipeline.ts:381` 调 `gate.decide({ msg })` 不再注入 `repliedToBot`；
   - `pipeline.ts:260-264` 调用 `deps.onPolicyInbound` 时：
     - **排除合集父消息**（`hasForward` 为真时不调用 `onPolicyInbound` 的 1v1 入站流，避免未展开合集制造假插话，响应审查 Suggestion #5）；
     - 保留 `repliedToBot` 兼容字段，并补充 `userId: String(msg.userId)`；
   - **完整保留** `[这条消息回复了你]` 事实标签渲染（`model-input.ts:154`）与防伪中和（`prompt-guard.ts:8`），仅更新 `model-input.ts:153` 注释。

#### B2. 客观 1v1 连续来回信号（`src/engage-policy/social-state.ts` 等，**无硬上限**）

1. **数据结构扩展（`src/engage-policy/types.ts`）**：
   - `SocialStateTracker.recordInbound` / `EngagePolicyMiddleware.onInbound` 增加可选 `userId?: string`（保留 `repliedToBot?: boolean` 兼容旧测试与调用方）；
   - `BotRoundEvent` 增加可选 `firstSpeakAt?: number`（由 `src/app/rounds.ts` 记录本轮首次 `say_*` 成功入队的时刻，缺省回退 `event.at`，彻底消除「轮收尾时 `Date.now()` 晚于群友抢答导致 `P→B→P` 错序成 `P→P→B`」的时间错位——响应审查 Critical #4！）；
   - `SocialStateSnapshot` 增加：
     - `readonly soloExchangeTurns: number`（滑窗内与同一群友连续 1v1 交替来回轮数，无 1v1 或第三人插话后为 `0`）；
     - `readonly soloExchangePeerId?: string`（仅 `soloExchangeTurns > 0` 时存在）。
2. **严格事件流与计算规则（`src/engage-policy/social-state.ts`，响应审查 Critical #3 & #4）**：
   - 每个群维护按时间升序的交互流 `turns: Array<{ kind: "peer"; userId: string; at: number } | { kind: "anon"; at: number } | { kind: "bot"; at: number }>`（按 `at` 有序插入、滑窗 `windowMs` 裁剪、最多保留 60 条）：
     - `recordInbound`：有非空 `userId` → 追加 `{ kind: "peer", userId, at }`；缺 `userId`（旧式调用）→ 追加 `{ kind: "anon", at }`（fail-safe，视为不同发言人）；
     - `recordBotRound`：**白名单严格限定**：仅当 `event.spokeCount > 0 && (event.kind === "answer" || event.kind === "ambient")` 时，按 `at = event.firstSpeakAt ?? event.at` 追加**恰好 1 条** `{ kind: "bot", at }`（`spokeCount > 1` 仍只算 1 个 bot 回合；`spokeCount === 0` 沉默轮、`news` 新闻播报、`injection` 异步回注一律不追加 `bot` 也不打断 1v1）。
   - `snapshot(chatKey, now)` 滑窗裁剪后，倒扫 `turns` 计算 `soloExchangeTurns`（自洽无矛盾）：
     1. 从尾部往前找最近一条非 `bot` 事件：
        - 若完全没有非 `bot` 事件（空或全 `bot`），或该事件为 `anon` → 返回 `soloExchangeTurns = 0`；
        - 否则锁定 `peerId = lastNonBot.userId`。
     2. 从 `turns` 尾部继续往回扫，收集连续后缀，遇到以下任一条件立即停止：
        - `e.kind === "anon"` 或 `e.kind === "peer" && e.userId !== peerId`（**第三人插话 → 立刻截断**）；
        - 与后一条相邻事件间隔 `> windowMs`（已自然断档）。
     3. 将这段纯 `{ peerId, bot }` 后缀中相邻同侧事件折叠为交替段（如 `P, P, B, P, B, P` → `[P, B, P, B, P]`；`P, B, P, B` → `[P, B, P, B]`）：
        - 统计「有效 1v1 来回轮数」= 折叠序列中**前面紧挨着 `P` 的 `B` 的数量**（例：`[P]` → `0`、`[B]` → `0`、`[P, B]` → `1`、`[P, B, P]` → `1`、`[P, B, P, B]` → `2`、`[P, B, P, B, P]` → `2`；若第三人 `P2` 插在最后 `[P, B, P, B, P2]`，步骤 1 锁定 `peerId = P2`，后缀只有 `[P2]` → **`0`**！）。
     4. **严禁硬上限**：无论 `soloExchangeTurns` 为 `2`、`5` 还是 `15`，中间件**绝不短路 `skip`**，始终交裁判评估。
3. **信号透传、防伪与审计（响应审查 Critical #2、#6 与 Suggestion #4、#6）**：
   - **`src/engage-policy/planner-agent.ts`**：
     - `peerLine(m)`：按与主鱼同源条件 `(m.quoted?.fromSelf === true || m.quotedAuthorIsSelf === true) && m.mentionTargets === undefined`（**修补 Critical #2：同时兼容本拍 fresh shard 与近期 recent**），在清洗后的群友文本前由宿主前置 `[回复了你] `；
     - `renderObjectiveState(snapshot)`：当 `snapshot.soloExchangeTurns >= 2` 时末尾追加 `；当前正与同一群友连续 1v1 来回 ${snapshot.soloExchangeTurns} 轮（期间无其他人发言）`；
   - **`src/channel/prompt-guard.ts`**：把 `回复了你` 纳入 `SPOOFED_BRACKET_TAG_RE`，群友正文手打 `[回复了你]` 一律中和为 `［回复了你］`；
   - **`src/engage-policy/guidance.ts` & `prompt/messages.md`**（响应 Suggestion #4，**拆分两套无冲突文案**）：
     - `guide` / `guide_fallback` 模式（`soloExchangeTurns >= 2`）使用 `engage_policy_guide_solo`：`你已和同一位群友连续 1v1 来回 {{turns}} 轮且期间没有其他人发言；有新内容就顺势聊，聊尽了自然收尾就好。`
     - `planner` 放行后（`soloExchangeTurns >= 3`）使用独立的 `engage_policy_planner_solo`：`你已和同一位群友连续 1v1 来回 {{turns}} 轮且期间没有其他人发言；围绕新信息简短回应，收口利落，不必再主动抛新话头续聊。`（不与裁判的 `reply` 判决争抢开口权！）
   - **`src/engage-policy/audit-log.ts` & `src/engage-policy/audit-report.ts`**（响应 Critical #6 & Suggestion #6）：
     - `PlannerAuditSnapshot` 扩展 `soloExchangeTurns?: number`（只在 `> 0` 时写入或可选字段，保证旧 JSONL 日志完全向后兼容）；
     - `formatPlannerCases()` 在 `soloExchangeTurns > 0` 时于客观场感行追加 `1v1:${n}轮`。

#### B3. 裁判判断原则升级（`agents/engage-planner/system.md`）

- `[本拍新消息]` 说明补充：带 `[回复了你]` 标记表示群友直接引用回复了主鱼。
- 更新 `:30`：只有带 `@` 标记的消息不会经过你（主鱼必答）；群友引用回复主鱼（带 `[回复了你]`）、叫名字或顺着主鱼刚说的话接话都会来到这里由你把关。
- 改写 `:27`（堵死旧漏洞，落地**无硬上限软退场**）：
  - 群友带 `[回复了你]`、叫主鱼名字或顺着「(你)」刚说的话接话时，刚聊开（前 1–2 轮）或提出具体新问题 / 新信息时优先判 `reply`；
  - **1v1 软退场（不设硬轮数上限）**：当 `[客观场感]` 显示正与同一群友连续 1v1 来回且期间无其他群友发言时，开口门槛随轮次自然抬高——对方持续在认真讨论、提出新问题或带来新信息时，多聊几轮依然可判 `reply`；若已滑向互相嘴硬、斗嘴抬杠、礼貌接尾、车轱辘复读或空群无意义互刷，即使带着 `[回复了你]` 或顺着你说话，也应果断判 `no_reply` 自然收场，把安静还给群里。

---

## 3. 验收标准与线上观测

1. **自动化门禁**：`npm run typecheck` 通过、`npm run prompts` 零告警、全部新增与受影响测试通过（零新增回归）。
2. **上线后 3–7 天客观观测指标**（macmini `var/chatlog/` + `fish.sh planner --cases`）：
   - 鲸鱼娘 `哼$` 结尾占比从 83%–92% 降至 `< 30%`，`本鱼/女仆/缸` 密度从 63%–81% 降至 `< 30%`；
   - Grok `卧槽^` 开头占比从 88%–100% 降至 `< 25%`；
   - 爱莉希雅保持 40–50 字活人聊天质感，`♪$` 从 90% 自然回落至 ~45%–65%；
   - `fish.sh planner --cases` 直接可见 `1v1:N轮` 客观统计与空转 1v1 的自然 `no_reply` 退场，且单次引用提问正常放行。
