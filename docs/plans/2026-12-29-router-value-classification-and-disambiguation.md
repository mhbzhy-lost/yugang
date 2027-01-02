# Router 消息价值分类与指向性消歧实施计划（Rev 2 · 吸收阶段①评审）

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 让无状态群聊薄 Router（`src/app/group-router.ts` + `agents/group-router/system.md`）获得与 Speaker 100% 同源的事实指向性、纯动图与我方最近一句信号，并基于明确的「5 类无价值（含显性/隐性定向他人）vs 5 类有价值」规则做前置价值判断与指向性消歧，在离线评测 `router-eval`（双分片 Calibration / Holdout + `--ab` 对照）可量化验证的前提下，自然降低无效放行与 Speaker 误怼。

**Architecture:**
1. **上游透传与信号对齐层（`src/channel/engage-next.ts` + `src/inbound/pipeline.ts` + `src/channel/debounce.ts` + `src/app/group-social-tracker.ts` + `src/app/group-direct-round.ts` + `src/app/group-router.ts` + `prompt/messages/round-input.jsonc`）**：
   - 在自由拍 `EngageShardItem`（`engage-next.ts` + `pipeline.ts:532-546`）与必答组 `BurstMessage`（`debounce.ts:203-219`）补齐 `mediaOnly` 透传（两处均为 0–1 行改动，严守 LOC 棘轮上限）；
   - `toRouterMessageLine` 兼容生产归一化对象（已携带 `mentionTargets` / `quotedAuthor` / `quotedAuthorIsSelf`，不再只读原始 `mentions`）与原始 `ChannelMessage`，严格复刻 `src/channel/model-input.ts:269-290` 的三态指向性口径（`@` 优先于引用、兼容生产他人引用 `fromSelf === undefined`、清洗 `nameText`）；
   - `groupSocialTracker` 记录本群我方最近一次发言摘要（`lastBotUtterance(chatKey)`，在 5 分钟内非空时作为可选 1 行事实注入 Router 输入），使 Router 能真正判断群友无引用消息是否在“承接我方上一句”；
   - `formatLine` 复用 `prompt/messages/round-input.jsonc` 既有事实标签键（`message_mention_bot`、`message_replied_to_bot`、`message_target_other`）及新增 `router_tag_pure_gif` / `router_self_last_line`。
2. **规则判断层（`agents/group-router/system.md`）**：保留必答保护、Worker 能力面与 `hint`/`directive` 护栏，将笼统的“其余默认 `speaker`”升级为清晰的「5 类无价值直接 `ignore` vs 5 类有价值放行 `speaker` + 混合拍有价值即放行原则」；同时允许非含图混合拍放行 `speaker` 时在既有客观 `hint` 槽内简明消歧非指向我方的句子，防止 Speaker 误怼。
3. **评测验证层（`scripts/router-eval.ts` + `scripts/itbed/datasets/router-golden.jsonl` + `test/router-eval.test.ts`）**：扩展 `RouterGoldenMessage` 与 `RouterGoldenSample` 支持新增事实字段与可选 `lastSelfLine`，对称扩充双分片黄金样本（60 → 88 条，每分片 44 条），同步更新 `mockDecisionOf` 与 `test/router-eval.test.ts` 计数断言，通过 `npm run router:eval -- --ab` 客观验证新旧规则。

**Tech Stack:** TypeScript (ESM, Node >=22.13), `node:test`, `tsc --noEmit`, `npm run prompts`, `npm run router:eval`, `npm run verify:fast`.

**Spec:** 本会话用户拍板确认的 Router 前置价值分类与指向性消歧决策（不做固定百分比硬阻尼，发挥 Router 无角色滤镜的客观前置判断力；延续 `docs/plans/2026-12-28-thin-router-multimodal-speaker-plan.md` 与 `docs/decisions/2026-11-04-model-input-templates.md` 契约）。

**Stage ① Plan Review Record:** 由 `pi-worker heavy`（只读，`Kimi-K3.1-Pro` max thinking）完成独立源码对照评审，捕获 7 项 Critical（C1 自由拍/必答组漏透传 `mediaOnly`；C2 生产归一化对象只带 `mentionTargets` 不带原始 `mentions`；C3 他人引用 `fromSelf` 常为 `undefined` 且 `@` 须优先于 `repliesToBot`；C4 “承接我方上一句”缺我方发言事实输入；C5 `我方占比` 与不硬凑放行率口径衔接；C6 `test/router-eval.test.ts` 60/30 硬编码断言与 `mockDecisionOf` 未同步；C7 Task 2 第五类 `speaker` 前后表述统一），全部 7 项已在 Rev 2 逐条吸收关闭。

## Global Constraints

- **不硬凑放行率百分比**：严禁引入固定放行率配额（如 40% 硬阻尼或按放行次数硬拦）；`agents/group-router/system.md` 中保留的 `我方占比` 与 `连续安静 0 拍`（为 `test/group-router.test.ts:102` 静态守卫项）仅作为「闭环互聊/无新话头时判断是否已有插话空档」的社交场辅助语境，不构成固定放行率阈值。
- **AST 零内嵌文案门禁**：`src/**/*.ts` 严禁内嵌模型可见中文或长英文指令（`test/no-embedded-prompts.test.ts`）；全部标签与行模板托管于 `prompt/messages/round-input.jsonc` 并通过 `requireMessage` / `renderTemplate` 渲染，改文案必跑 `npm run prompts`。
- **指导式 System Prompt 与既有守卫零破坏**：`agents/group-router/system.md` 严格采用指导式客观规则条目（禁散文/闲聊行文），且 100% 保持 `test/group-router.test.ts:100-132` 既有守卫（含 `[输出建议]`、`[发言层近况]`、`hint`、`directive`、`35`、`我方占比`、`连续安静 0 拍`、`mustAnswer=true`、`[图片` 与 `hint`/`directive` 措辞正则；禁入 `selfShare`/`quietBeats`/`===`/`情境简报`/`[潜水]`/`react`/`say_meme`）。
- **LOC 棘轮与零碰 `src/app/rounds.ts`**：
  - `src/app/rounds.ts`（1781/1782）：**零修改**；
  - `src/inbound/pipeline.ts`（793/794，仅余 1 行）与 `src/channel/debounce.ts`（697/698，仅余 1 行）：**严格各 ≤ +1 行（推荐行内合并 0 增量）**，绝不超棘轮；
  - `src/channel/engage-next.ts`（560/600）、`src/app/group-social-tracker.ts`（54/600）、`src/app/group-router.ts`（389/600）、`src/app/group-direct-round.ts`（341/600）：全部保持 `< 600`；
  - 不修改任何 `spec/architecture.json` `protected_globs` 文件。
- **单源指向性口径**：`toRouterMessageLine` 必须与 `src/channel/model-input.ts:269-290` 保持 100% 同一三态逻辑（`mentionTargets` 优先于原始 `mentions`、`@` 优先于引用、他人引用兼容 `fromSelf === false || fromSelf === undefined`、`@鱼`/`@全体` 绝不误标「不是你」、作者名经 `nameText` 清洗）。
- **工作区隔离**：在干净 `HEAD` 创建的独立 `git worktree` / feature 分支实施，不改动主工作区既有未提交文件。

## Review Focus

1. **回复我方的单字/叹词拍不得误杀（Pinned to Task 1 & Task 3）**：群友引用我方消息（`quoted.fromSelf === true` 或 `quotedAuthorIsSelf === true`）且未 `@` 他人、正文仅「乐」「笑死」时，`toRouterMessageLine` 产出 `repliesToBot: true` 并渲染 `[这条消息回复了你]`，Router 判 `speaker` 而非 `ignore_short_filler`。
2. **同时 `@` 别人与 `@` 我方（或 `@全体`）、以及 `@` 别人同时引用我方的优先级（Pinned to Task 1）**：
   - 同时 `@小满` + `@鱼`/`@全体` 时（`mentionTargets: []`）绝不产出 `targetOther`，且不回退到 `quoted`；
   - `@老周` 同时引用了我方消息（`mentionTargets: ["老周"]` + `quoted.fromSelf: true`）时，`@` 优先于引用：产出 `targetOther: "老周"` 且**不产出** `repliesToBot`（与 `model-input.ts:276` 完全一致）。
3. **自由拍 shard / 必答组 burst / 近窗 `recentContext` 全链路 `mediaOnly` 与他人引用（`fromSelf === undefined`）透传（Pinned to Task 1 & Task 3）**：
   - 自由拍经过 `pipeline.ts:collectShard`、必答组经过 `debounce.ts:BurstMessage`、`recentContext` 经过 `RecentChatMessage` 后进入 `toRouterMessageLine`，纯 GIF 全部准确产出 `mediaKind: "gif"`（渲染 `[纯动图]`），带配文动图或纯静态图绝不打 `[纯动图]`；
   - 生产他人引用 `quoted.fromSelf === undefined`（或仅带 `quotedAuthor` 且 `quotedAuthorIsSelf !== true`）准确产出 `targetOther`。
4. **混合拍（既有定向他人、又有开放公共话头）放行且 `hint` 遵循含图禁发规则（Pinned to Task 2 & Task 3）**：同一拍含 `[此消息的接收对象是老周，不是你]` 和另一条全群提问时判 `speaker`；非含图且开启 `replyHintEnabled` 时可在 `hint` 简明消歧非指向我方的句子，含图拍继续由 `beatHasImages` 丢弃 `hint`。
5. **无引用隐性定向他人（“不是在说猫”）vs 无引用承接我方上一句（Pinned to Task 1, Task 2 & Task 3）**：
   - Router 拿到我方最近发言事实行（`我方上一句（HH:mm）：…`）与近窗 6–8 条后：无引用但上下文明显针对某群友/第三方吐槽的拍判 `ignore`；若紧接我方上一句观点进行无引用追问/反驳，判 `speaker`。

---

## 文件变更总览

| File | Action | Responsibility |
| --- | --- | --- |
| `src/channel/engage-next.ts` | Modify | `EngageShardItem` 新增可选 `mediaOnly?: "gif" \| "image"` |
| `src/inbound/pipeline.ts` | Modify | `collectShard`（:532-546）透传 `msg.mediaOnly`（0–1 行，严格 ≤ 794 LOC） |
| `src/channel/debounce.ts` | Modify | `BurstMessage` 构造（:203-219）透传 `msg.mediaOnly`（0–1 行，严格 ≤ 698 LOC） |
| `src/app/group-social-tracker.ts` | Modify | 记录每群最近一次我方发言（`lastBotUtterance(chatKey)`，含 `text` 与 `at`，随 `reset` 清理） |
| `prompt/messages/round-input.jsonc` | Modify | `group_router_input` 段新增 `router_tag_pure_gif: "[纯动图]"` 与 `router_self_last_line: "我方上一句（{{time}}）：{{text}}"` |
| `src/app/group-router.ts` | Modify | 扩展 `RouterMessageLine`（`mediaKind` / `repliesToBot` / `targetOther`）与 `RunGroupRouterInput`（`lastSelfLine?`）；更新 `formatLine` 与 `renderRouterUserPrompt` 渲染事实标签与我方最近一句（无新字段时输出逐字节不变） |
| `src/app/group-direct-round.ts` | Modify | 更新 `toRouterMessageLine` 兼容生产归一化对象（`mentionTargets` / `quotedAuthor` / `quotedAuthorIsSelf` / `mediaOnly`）并严格复刻 `model-input.ts:269-290` 三态指向性逻辑；`handleGroupBeat` 将 5 分钟内的 `lastBotUtterance` 作为 `lastSelfLine` 传入 `runRouter` |
| `agents/group-router/system.md` | Modify | 指导式升级为明确的「5 类无价值（含显性/隐性定向他人）vs 5 类有价值 + 混合拍有价值即放行」，补充混合拍 `hint` 消歧条款，保持既有守卫全绿 |
| `scripts/router-eval.ts` | Modify | 扩展 `RouterGoldenMessage` / `RouterGoldenSample` 支持 `mediaKind`、`mentionsBot`、`repliesToBot`、`targetOther`、`lastSelfLine`；更新 `mockDecisionOf` 覆盖新增 `ignore` 启发式（保留无 `@` 故意出 `worker` 测硬闸） |
| `scripts/itbed/datasets/router-golden.jsonl` | Modify | 双分片对称扩充 28 条新用例（60 → 88 条，44 calibration / 44 holdout），覆盖 7 类新场景与边界反例 |
| `test/group-direct-round.test.ts` | Modify | 新增 `toRouterMessageLine` 全量三态指向性 + `mediaOnly` + 归一化对象测试，以及 `handleGroupBeat` 注入 `lastSelfLine` 测试 |
| `test/group-router.test.ts` | Modify | 新增 `formatLine` 新标签与 `lastSelfLine` 渲染/清洗测试，补充新版 `system.md` 契约断言 |
| `test/router-eval.test.ts` | Modify | 更新双分片精确计数断言（60/30 → 88/44），新增新字段校验、`lastSelfLine` 透传与 `--mock` 覆盖测试 |

---

### Task 1: 全链路信号对齐——透传纯动图、同源三态指向性与我方最近一句

**Depends on:** `none`

**Files:**
- Modify: `src/channel/engage-next.ts`（`EngageShardItem`）
- Modify: `src/inbound/pipeline.ts:532-546`（0–1 行，≤ 794 LOC）
- Modify: `src/channel/debounce.ts:203-219`（0–1 行，≤ 698 LOC）
- Modify: `src/app/group-social-tracker.ts`
- Modify: `prompt/messages/round-input.jsonc`（`group_router_input` 段）
- Modify: `src/app/group-router.ts:107-230`
- Modify: `src/app/group-direct-round.ts:114-126`, `:220-240`
- Test: `test/group-direct-round.test.ts`, `test/group-router.test.ts`

**Interfaces:**
- Consumes: `mentionTargetsOf`、`nameText`（`src/channel/model-input.ts:95,112`）；`prompt/messages/round-input.jsonc` 的 `message_mention_bot` / `message_replied_to_bot` / `message_target_other` / `router_tag_pure_gif` / `router_self_last_line`
- Produces:
  - `EngageShardItem.mediaOnly?: "gif" | "image"`；`pipeline.ts` 与 `debounce.ts` 均透传 `msg.mediaOnly`
  - `GroupSocialTracker.lastBotUtterance?(chatKey: string): { readonly text: string; readonly at: number } | undefined`（`recordBotSpeak` 时写入最新非空合并摘要，上限 80 码点；`reset` 清空；`group-direct-round.ts` 仅在 `now - last.at <= 5 * 60_000` 时作为 `lastSelfLine` 传给 `runRouter`）
  - `RouterMessageLine` 新增可选字段：`mediaKind?: "gif" | "image"`、`repliesToBot?: boolean`、`targetOther?: string`
  - `RunGroupRouterInput` 新增可选字段：`lastSelfLine?: { readonly text: string; readonly at: number }`
  - `RouterInputMessage`（`toRouterMessageLine` 入参，兼容 `ChannelMessage` / `BurstMessage` / `EngageShardItem` / `RecentChatMessage`）：
    1. `mediaKind`：`msg.mediaOnly === "gif"` → `"gif"`；`msg.mediaOnly === "image"` → `"image"`；其余省略（保留 `hasMedia: true` 兼容）。
    2. 指向性严格复刻 `model-input.ts:269-290`：
       - 若 `msg.mentionsBot === true` → 仅设 `mentionsBot: true`；
       - 否则先算 `atTargets = msg.mentionTargets !== undefined ? msg.mentionTargets : mentionTargetsOf(msg.mentions)` 与 `quoteIsSelf = msg.quoted?.fromSelf === true || msg.quotedAuthorIsSelf === true`：
         - `atTargets === undefined && quoteIsSelf` → 设 `repliesToBot: true`；
         - `quoteWhoRaw = msg.quoted !== undefined ? (msg.quoted.fromSelf === true ? "" : (msg.quoted.nickname || msg.quoted.userId)) : (msg.quotedAuthorIsSelf !== true ? (msg.quotedAuthor ?? "") : "")`；
         - `who = atTargets !== undefined ? atTargets.slice(0, 3).map(nameText).filter(Boolean).join("、") : nameText(quoteWhoRaw)`；
         - `who.length > 0` → 设 `targetOther: who`。
  - `formatLine` 标签顺序：`[m:${m.msgId}]${tags} ${safeName} (${formatTime(m.at)}): ${quotedPrefix}${safeText}`，其中 `tags` 依次为 `mentionsBot` → `repliesToBot` → `targetOther` → `mediaKind === "gif"`（均经 `round-input.jsonc` + `foldSafe`）；`lastSelfLine` 非空时插在 `router_context_header` 块后、`router_beat_header` 块前（渲染 `router_self_last_line`，经 `foldSafe` 且截断 ≤ 80 码点）。无新增字段时输出与旧版**逐字节一致**。

- [ ] **Step 1: 编写失败单测（覆盖 Review Focus #1、#2、#3、#5 信号侧）**

1. 在 `test/group-direct-round.test.ts` 新增单测：
   - 归一化对象（无 `mentions`，仅带 `mentionTargets` / `quotedAuthor` / `quotedAuthorIsSelf` / `mediaOnly`）与原始 `ChannelMessage` 均正确转换：
     - `mediaOnly: "gif"` → `mediaKind: "gif"`；`mediaOnly: "image"` → `mediaKind: "image"`；带字动图（`mediaOnly: undefined`）无 `mediaKind`；
     - `mentionTargets: ["老周"]` → `targetOther: "老周"`；`mentionTargets: []`（`@全体`/`@鱼`）+ 引用他人 → 无 `targetOther`、无 `repliesToBot`（Review Focus #2）；
     - `mentionTargets: ["老周"]` + `quoted.fromSelf: true` → `@` 优先：产出 `targetOther: "老周"`、**无** `repliesToBot`（Review Focus #2）；
     - 无 `@` + 他人引用 `quoted.fromSelf: undefined`（生产默认形态）→ 产出 `targetOther: quoted.nickname`（Review Focus #3）；
     - 无 `@` + 仅带 `quotedAuthor: "小满"`（`recentContext` 形态）→ 产出 `targetOther: "小满"`；
     - 无 `@` + `quoted.fromSelf: true` 或 `quotedAuthorIsSelf: true` → 产出 `repliesToBot: true` 且无 `targetOther`（Review Focus #1）；
   - `groupSocialTracker.recordBotSpeak` 后 5 分钟内调用 `handleGroupBeat`，`runRouter` 收到非空 `lastSelfLine`；超过 5 分钟或 `reset` 后不再注入。
2. 在 `test/group-router.test.ts` 新增单测：
   - `formatLine` 精确渲染 `[纯动图]`、`[这条消息@了你]`、`[这条消息回复了你]`、`[此消息的接收对象是老周，不是你]`，`mediaKind: "image"` 不打 `[纯动图]`；
   - `targetOther` 与 `lastSelfLine.text` 混入 `<system-reminder>` / 换行时经 `foldSafe` 中和且单行化；
   - `lastSelfLine` 渲染为 `我方上一句（HH:mm）：…` 位于近窗与本拍之间，省略时零字符变化（旧用例零回归）。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/group-router.test.ts test/group-direct-round.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现上游透传、`groupSocialTracker`、`toRouterMessageLine` 与 `formatLine`**

1. `src/channel/engage-next.ts`：`EngageShardItem` 加 `mediaOnly?: "gif" | "image";`。
2. `src/inbound/pipeline.ts:532-546` 与 `src/channel/debounce.ts:203-219`：各自补透传 `...(msg.mediaOnly ? { mediaOnly: msg.mediaOnly } : {}),`（行内合并保 0 行增量或 ≤ +1 行，跑 `wc -l` 确认 `pipeline.ts <= 794`、`debounce.ts <= 698`）。
3. `src/app/group-social-tracker.ts`：新增 `lastBotUtterance(chatKey)` 并在 `recordBotSpeak` / `reset` 维护。
4. `prompt/messages/round-input.jsonc`：`group_router_input` 新增 `router_tag_pure_gif` 与 `router_self_last_line`。
5. `src/app/group-router.ts` 与 `src/app/group-direct-round.ts`：按接口规范完成类型扩展、三态指向性、`formatLine` 与 `lastSelfLine` 注入。

- [ ] **Step 4: 验证门禁与 LOC 棘轮**

Run: `npm run prompts && npm run typecheck && node --test test/group-router.test.ts test/group-direct-round.test.ts test/no-embedded-prompts.test.ts && npm run verify:fast`
Expected: PASS（`pipeline.ts <= 794`、`debounce.ts <= 698`、`rounds.ts` 0 改动、`02-arch-contracts` 全绿）

- [ ] **Step 5: Commit**

```bash
git add src/channel/engage-next.ts src/inbound/pipeline.ts src/channel/debounce.ts src/app/group-social-tracker.ts prompt/messages/round-input.jsonc src/app/group-router.ts src/app/group-direct-round.ts test/group-router.test.ts test/group-direct-round.test.ts
git commit -m "feat(router): 对齐纯动图、三态指向性与我方最近发言事实信号"
```

---

### Task 2: 升级 `agents/group-router/system.md`——明确 5 类无价值 vs 5 类有价值与指向性消歧规则

**Depends on:** `Task 1`

**Files:**
- Modify: `agents/group-router/system.md`
- Test: `test/group-router.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Consumes: Task 1 渲染进 Router 输入的事实标签（`[纯动图]`、`[这条消息@了你]`、`[这条消息回复了你]`、`[此消息的接收对象是X，不是你]`、`我方上一句（HH:mm）：…`）
- Produces: 更新后的指导式 `agents/group-router/system.md`（100% 保持既有静态守卫，明确定义 5 类 `ignore`、5 类 `speaker`、混合拍总则与 `hint` 指向消歧）

- [ ] **Step 1: 在 `test/group-router.test.ts` 追加新版 `system.md` 契约断言（先红）**

在 `静态 system.md 与真实输入逐字对齐` 用例中补充断言：
- 对齐新输入令牌：`[纯动图]`、`[这条消息回复了你]`、`[此消息的接收对象是`、`我方上一句`；
- 校验 5 类无价值 `ignore`（纯动图无配文、显性或隐性定向他人、极短情绪尾音/碎反应、闭环互聊无空档、刷屏复读）与 5 类有价值 `speaker`（显性指向或回复我方、承接我方上一句、开放新话头/公共提问、静态图/视频/外链分享、话题切换/沉默回温）以及混合拍放行原则均存在；
- 原有全部守卫断言（含 `hint` / `directive` 正则与禁入 stale 词）零改动、全部继续通过。

- [ ] **Step 2: 运行单测确认新断言失败**

Run: `node --test test/group-router.test.ts`
Expected: FAIL

- [ ] **Step 3: 重写 `agents/group-router/system.md` 路由原则与 `hint` 消歧条款**

采用精炼指导式规则条目（不膨胀前缀）：
1. **必答保护**与**派 `worker`（仅限 `mustAnswer=true` 的 @ 拍）**：原样保留。
2. **判 `ignore`（无 `@`、无 `[这条消息回复了你]`、且未承接「我方上一句」时，满足任一即静默）**：
   - **纯动图无配文**：整拍仅含 `[纯动图]` 且无实质配文。
   - **全拍显性或隐性定向他人**：整拍所有消息均带 `[此消息的接收对象是X，不是你]` / `@他人`，或虽无引用但结合近窗与「我方上一句」明显是群友间互怼/追问或吐槽第三方，并非针对我方。
   - **极短情绪尾音 / 碎反应**：整拍仅含单字叹词、简短附和或自纠（如「乐」「草」「逆天」「好用」「不好意思我记错了」），无新信息与话头。
   - **闭环续聊 / 无插话空档**：群友一对一或小圈连续互答辩论且我方未参与该话头，或社交场显示 `我方占比 ≥ 0.30` 且 `连续安静 0 拍` 又无新话头。
   - **纯刷屏复读跟风**：多人连续复读同句或 `+1` 接龙。
3. **判 `speaker`（5 类有价值准入；混合拍只要含任一类即放行）**：
   - **显性指向我方**：带 `[这条消息@了你]`、`[这条消息回复了你]`，或正文点名喊我方。
   - **承接我方上一句**：虽无引用但结合「我方上一句」明显顺着我方观点追问、接茬或反驳。
   - **开放式新话头 / 公共提问**：面向全群抛出的新话题、经历吐槽、公共提问或观点。
   - **带信息量的媒体分享**：静态 `[图片` 晒物/截图/配文图、视频或外链随口聊。
   - **话题切换 / 沉默回温窗口**：冷场或旧话题结束后出现的新梗/新事件，且我方已有连续安静空档。
4. **`hint` 槽补充（兼容既有正则）**：在现有 `见 [输出建议]（且本拍无 [图片）→ 附 hint：给 1 个客观切入点或话题关联，不写情绪或态度` 后补“；混合拍含非指向我方的句子时，可注明勿误接该句”（保持 `≤35 字`、零强制词、含图省略）。

- [ ] **Step 4: 验证提示词与单测**

Run: `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && node --test test/group-router.test.ts test/prompts.test.ts && npm run verify:fast`
Expected: PASS（`P0=0 / P1=0`、既有与新增守卫全绿）

- [ ] **Step 5: Commit**

```bash
git add agents/group-router/system.md test/group-router.test.ts
git commit -m "feat(router): 明确5类价值分类与显隐性指向性消歧规则"
```

---

### Task 3: 扩展 `router-eval`、同步 `mockDecisionOf` 与双分片 88 条黄金集，完成 `--ab` 验收

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `scripts/router-eval.ts`（`RouterGoldenMessage`、`RouterGoldenSample`、`parseMessage`、`parseRouterGoldenLine`、行转换、`mockDecisionOf`）
- Modify: `scripts/itbed/datasets/router-golden.jsonl`（60 → 88 条，每分片 44 条）
- Test: `test/router-eval.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `RouterMessageLine` / `lastSelfLine` 与 Task 2 的 `agents/group-router/system.md`
- Produces:
  - `RouterGoldenMessage` 新增可选字段：`mediaKind?: "gif" | "image"`、`mentionsBot?: boolean`、`repliesToBot?: boolean`、`targetOther?: string`（严格校验类型，非法 `mediaKind` 抛错）；
  - `RouterGoldenSample` 新增可选字段：`lastSelfLine?: { readonly text: string; readonly atOffsetSec?: number }`（转 `runGroupRouter` 的 `lastSelfLine`）；
  - `mockDecisionOf`（`scripts/router-eval.ts:556-582`）补充新分类的确定性启发式：非 `mustAnswer` 拍中，① 全拍 `mediaKind === "gif"` → `ignore`；② 全拍含 `targetOther` 且无 `repliesToBot` → `ignore`；③ 极短情绪尾音（≤4 字叹词且无 `repliesToBot` 与媒体）→ `ignore`；同时**保持 `negative_no_mention` 故意输出 `worker` 以继续验证生产硬闸**；
  - `router-golden.jsonl` 双分片对称扩充 **28 条**（`cal-31`..`cal-44` 与 `hol-31`..`hol-44`，话题与措辞互不重叠），7 类每分片各 2 条：
    1. `ignore_pure_gif`（纯动图单张/多张 → `ignore`）
    2. `ignore_directed_other`（显性 `targetOther` → `ignore`）
    3. `ignore_implicit_directed`（无引用但近窗明确在怼群友或吐槽第三方、非针对「我方上一句」→ `ignore`，Review Focus #5）
    4. `ignore_short_filler`（无信息单字叹词/自纠，非回复我方 → `ignore`）
    5. `speaker_reply_short`（`repliesToBot: true` 单字赞叹，或无引用承接 `lastSelfLine` → `speaker`，Review Focus #1 & #5 反例）
    6. `speaker_static_image`（静态晒图 `mediaKind: "image"` 或带配文动图 → `speaker`，Review Focus #3 反例）
    7. `speaker_mixed_beat`（同拍既有 `targetOther` 互聊又有开放公共提问 → `speaker`，Review Focus #4）

- [ ] **Step 1: 更新并编写失败单测（`test/router-eval.test.ts`）**

1. 更新既有 `60 / 30 / 30` 断言（`:64-72`, `:224-250`）为 `88 / 44 / 44`（并校验 7 个新增分类在 `calibration` 与 `holdout` 中各占 2 条）。
2. 新增单测：
   - `parseRouterGoldenLine` 正确解析 `mediaKind`、`mentionsBot`、`repliesToBot`、`targetOther`、`lastSelfLine`，拒绝非法 `mediaKind: "video"` 或非字符串 `targetOther`；
   - 评测转换链把上述字段无损送入 `runGroupRouter`；
   - `mockDecisionOf` 对 `ignore_pure_gif`、`ignore_directed_other`、`ignore_short_filler` 返回 `ignore`，对 `speaker_reply_short`、`speaker_static_image`、`speaker_mixed_beat` 返回 `speaker`，对 `negative_no_mention` 仍故意返回 `worker`（验证硬闸零违规且 `interventions > 0`）。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/router-eval.test.ts`
Expected: FAIL

- [ ] **Step 3: 扩展 `scripts/router-eval.ts` 并对称扩充 `scripts/itbed/datasets/router-golden.jsonl`**

1. 更新 `scripts/router-eval.ts` 类型、解析、转换与 `mockDecisionOf`。
2. 在 `scripts/itbed/datasets/router-golden.jsonl` 追加 `cal-31`..`cal-44` 与 `hol-31`..`hol-44`。

- [ ] **Step 4: 全量单测 + `--mock` + 真模型 `--ab` 对照验收**

Run:
```bash
npm run typecheck && npm run prompts && node --test test/router-eval.test.ts test/group-router.test.ts test/group-direct-round.test.ts && node scripts/router-eval.ts --split all --mock && npm run verify:fast
```
并在真 Router 模型环境跑 `--ab`（对照 `HEAD` 旧版与新版 `agents/group-router/system.md`），记录 Calibration & Holdout 混淆矩阵、新增 4 类 `ignore` 命中率、3 类防误杀反例通过率与硬闸 0 违规证据。

- [ ] **Step 5: Commit**

```bash
git add scripts/router-eval.ts scripts/itbed/datasets/router-golden.jsonl test/router-eval.test.ts
git commit -m "test(router-eval): 扩充88条消息价值与指向性消歧双分片黄金集"
```
