# 4 维人格风格坐标、模型阻尼配置与通用机制缺陷修复实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 建立模型无关的 4 维人格量化靶表（补齐情绪张力、软语气词温度、开口率与连说耐受度）、新增可按 `provider/model` 覆盖的 3 参数模型阻尼配置（`style.byModel`），并同步修复 4 项在 `glm-5.3-flash` / `glm-5.4` 离线回放与线上 `fish.db` 中共同暴露的通用风格机制缺陷，实现「一套机制 + 极少数正交参数」同时适配多模型与多个人格。

**Architecture:** 采用控制论三层解耦：`Target(persona)` 落在 `prompt/personas/<名>/engage.md` frontmatter（模型无关的行为指纹，同时作为 `style:eval` / `style:replay` 的验收真值与运行时闭环的 Setpoint）；`Closed-Loop` 落在 `src/egress/style-hint.ts`（按实测与人格靶心偏差自动生成冷却受控的轻提醒）；`Bias(model)` 落在 `fish.config.json` 的 `style` / `style.byModel`（3 个正交阻尼参数 `streakOffset` / `burstBrake` / `rhythmCooldownTicks`，参照 `compact.byModel` 精确 `provider/model` → `provider` → 默认三层回落）。

**Tech Stack:** TypeScript (ESM, Node >=22.13, `node:test`), `pi-durable`, 统一离线回放 `scripts/itbed/replay.ts`。

**Spec:** 本会话确认的设计结论（4 维人格参数 + `style.byModel` 三参数阻尼 + 4 项通用底盘缺陷修复；无独立前置 spec 文件，所有精确字段名、阈值、校验边界与文案均固定于本文档）。

## Global Constraints

- **路径与守卫契约**：遵守 `AGENTS.md`；禁止在 `src/` 内硬编码面向模型的提示文案，全部可渲染尾注模板必须放在 `prompt/messages.md` 并由 `src/egress/style-hint.ts` 按字面量 key 消费（满足 `test/prompts.test.ts:532` 死文案守卫）。
- **零数字进 LLM 原则**：`engage.md` frontmatter 仅用于宿主代码与离线评测，剥离后正文不得含 frontmatter 或层间优先级表述；运行时注入的 `style_hint_*` 除既有短句/连说拍数外不泄露百分比目标。
- **向后兼容**：`engage.md` 新增 4 键均为可选；`fish.config.json` 缺省无 `style` 字段时走默认值（`streakOffset: 0`、`burstBrake: "normal"`、`rhythmCooldownTicks: 2`、`byModel: {}`），不破坏存量配置与单测。
- **配置示例严格 JSON**：`fish.config.example` 由 `test/fish-config-schema.test.ts:914` 执行严格 `JSON.parse`，注释必须写成 `"_style": "注释：..."` 键，严禁写 `//`。
- **Git 提交规范**：优先 `git1`（回退 `git`），commit 格式 `type(scope): 中文祈使句`（≤50 字、无句号、无 AI 署名）。
- **门禁要求**：Task 1 与 Task 3 即跑 `npm run typecheck`（`strict: true` 覆盖 `group-presence.ts` / `fish-config.ts` / `fish-config-schema.test.ts`）；涉及 `prompt/` 或工具说明变更必跑 `npm run prompts`；最终收口必跑 `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && npm test` 与双模型（`glm-5.3-flash` + `glm-5.4`）18 拍真实离线回放对照。

## Review Focus

1. **中英混排空格与 URL/数字边界**（归属 Task 1）：`主人给的 token 管饱` 必须计为 1 段，但 `一 二 三 四 五`（中文之间空格）、`12:30 见，GPT-5 别迟到`（数字边界）及 `这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD 快去看`（URL 原子掩码为单码点占位符，边界不暴露 `[A-Za-z]`）绝不能退化。
2. **`react` 贴表情 vs 真正发言的双重语义**（归属 Task 1）：群聊单轮仅 `react` 未 `say_words/say_meme/say_voice` 时，必须重置 `skippedBeats` 为 0 且把 `onOutcome` 视为已互动，但**不得**递增 `consecutiveSpeaks` 触发连说刹车；且仅有发言或贴表情时 `silentTag` 不得被尾随 `[潜水]` 置 `true`。
3. **跨轮换页尾巴中合法纯潜水 vs 发言后冗余 `[潜水]` 区分**（归属 Task 1）：同一轮内已有 `fish.outbound` 或成功执行 `react` 工具后，末尾再跟无 toolCall 的 `[潜水]` 必须跳过不入 `tailMessages`；若 `say_*` 因冷却/段数被拒（无 `fish.outbound`）后模型改判 `[潜水]`，以及真正的纯潜水轮（轮边界含 `fish.inbound`/`fish.engage_tick`/`pi.user`/`fish.subagent_result`/`pi.reset`/`fish.worker_round`），仍须保留 `silentOnly` 标记。
4. **`style.byModel` 含点号模型键、凭据误报防护与部分字段覆盖**（归属 Task 3）：`config set style.byModel.zai-coding-cn/glm-5.4.burstBrake strict` 须在 `src/tools/config/tool.ts` 正确折叠含 `.` 的模型键；`byModel` 键名含 `token`（如 `qwen-token-plan-cn`）不得误触发 `CREDENTIAL_KEY_RE` 拒收，同时允许双斜杠模型键并拦截原型污染键；部分字段覆盖须逐字段回落到 provider 级覆盖或顶层默认。
5. **尾注冷却、抑制刹车超集与拉回互斥**（归属 Task 4）：主动池（`tiny`/`short`/`burst`/`signature_dry`/`energy_dry`）按每拍递增的 `tickSeq`（含潜水拍）计冷却（`tickSeq - lastTick <= cooldownTicks`）且**在 `rng()` 抽签前过滤冷却池**防饿死；抑制刹车（`strict` 下 `single` 与 `signature`）仅在「自上次提示后无新出站拍（如连续潜水）」时冷却，一旦出现新违规出站拍立即复刹；`"strict"` 必须是 `"normal"` 的超集（保留 `consecutiveBurst || burstExcess` 并新增首拍拆条即刹，且兼容 `multiMsgRatio >= 0`）；`signature_dry` 与 `energy_dry` 同拍互斥且均被 `tiny` 屏蔽；自由拍触发 `streak_brake` 时跳过主动节奏/拉回提示与冷却记账。

---

## File Structure

| 文件 | 职责 | 所属 Task |
|---|---|---|
| `src/egress/policy.ts` + `test/policy.test.ts` | URL 整段单码点原子掩码 + 保护中英字母间单空格 | Task 1 |
| `src/channel/group-presence.ts` + `src/app/rounds.ts` + `test/group-presence.test.ts` | 区分 `spoke` / `reacted` / `skipped`，`react` 不累加 `consecutiveSpeaks`；`silentTag` 仅在 `!spoke` 时置 `true` | Task 1 |
| `src/compact.ts` + `prompt/messages.md` + `test/compact.test.ts` + `AGENTS.md` | 导出 `renderCountedEntriesFromView`，跳过 `fish.outbound`/成功 `react` 后尾随冗余 `[潜水]`；更新 `group_self_gate_hint` 与对应测试/契约文档 | Task 1 |
| `src/prompt/engage-profile.ts` + `src/prompt/index.ts` + `prompt/personas/*/engage.md` (9 份) + `prompt/README.md` + `AGENTS.md` + `test/engage-profile.test.ts` | 4 维人格参数（`energy_ratio` / `particle_ratio` / `speak_rate` / `streak_limit`）解析校验 + 共享纯函数 `hasEmotionalEnergy` / `hasSoftParticle` | Task 2 |
| `src/fish-config.ts` + `src/tools/config/tool.ts` + `fish.config.example` + `src/tools/config/TOOL.md` + `test/fish-config-schema.test.ts` + `test/config-tool.test.ts` | 新增热加载配置块 `style` / `style.byModel`、解析函数 `styleTuningOf` 与 `config` 工具点路径读写支持 | Task 3 |
| `src/egress/style-hint.ts` + `prompt/messages.md` + `src/app/rounds.ts` + `test/style-hint.test.ts` | 尾注冷却、`burstBrake` 三档、`short` 不屏蔽招牌词抑制、`signature_dry` 4 拍带词拉回、新增 `energy_dry` 闭环、`streakBrake` 接入合成阈值 | Task 4 |
| `scripts/style-eval.ts` + `scripts/itbed/chatlog-replay.ts` + `test/style-eval.test.ts` (Create) + `test/style-replay-mock.test.ts` | 红绿灯表补齐 `energyRatio` / `particleRatio` / `speakRate` 与纯观测 `mediaRate` | Task 5 |
| 全量门禁 + 双模型 18 拍真实离线回放 | 验证全绿并校准 `glm-5.3-flash` / `glm-5.4` 阻尼建议值 | Task 6 |

---

### Task 1: 修复 3 项无参数通用底盘缺陷（中英空格切段、react 误计连说、发完话尾随 `[潜水]` 污染）

**Depends on:** `none`

**Files:**
- Modify: `src/egress/policy.ts:121-168`
- Modify: `src/channel/group-presence.ts:1-52`
- Modify: `src/app/rounds.ts:1140-1188`
- Modify: `src/compact.ts:1070-1240`
- Modify: `prompt/messages.md:13`
- Modify: `AGENTS.md`（同步 `group-presence` / `spoke` 契约描述）
- Test: `test/policy.test.ts`, `test/group-presence.test.ts`, `test/compact.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `export type GroupPresenceOutcome = "spoke" | "reacted" | "skipped";` in `src/channel/group-presence.ts`
  - `GroupPresenceTracker.recordOutcome(chatKey: string, outcome: boolean | GroupPresenceOutcome): void`（`true -> "spoke"`, `false -> "skipped"`）
  - `export function renderCountedEntriesFromView(...)` in `src/compact.ts`

- [ ] **Step 1: 为三项通用缺陷编写失败单测（并同步 `test/group-presence.test.ts:116` 陈旧文案断言）**

1. 在 `test/policy.test.ts` 新增测试 `splitSpeakSegments：中英字母间单个排版空格不切段，URL 与中文间空格、中文间空格及数字边界照常切`：
   - `splitSpeakSegments("那是那是，主人给的 token 管饱，所以我也给你卖力干活呀～")` → `["那是那是", "主人给的 token 管饱", "所以我也给你卖力干活呀"]`（3 段 ≤ 4）
   - `splitSpeakSegments("放心，你是给我喂 token 的，留着你还有用喵")` → 3 段
   - `splitSpeakSegments("开源自己部署才是它的主场，API 这边就是来陪跑的～")` → `["开源自己部署才是它的主场", "API 这边就是来陪跑的"]`（2 段）
   - 回归断言：`splitSpeakSegments("一 二 三 四 五")` 仍为 5 段；`splitSpeakSegments("12:30 见，GPT-5 别迟到")` 仍为 `["12:30", "见", "GPT-5", "别迟到"]`；`splitSpeakSegments("这视频绝了 https://www.bilibili.com/video/BV1xx411c7mD 快去看")` 仍为 3 段（Review Focus #1）。
2. 在 `test/group-presence.test.ts`：
   - 新增测试 `recordOutcome("reacted")：清零 skippedBeats 但不递增 consecutiveSpeaks`：连续 `"spoke"` 2 次 → `consecutiveSpeaks === 2`；接着 `"reacted"` → `skippedBeats === 0` 且 `consecutiveSpeaks === 2`；连续 `"skipped"` 3 次后 `"reacted"` → `skippedBeats === 0` 且 `consecutiveSpeaks === 0`（Review Focus #2）；
   - 更新 `:116` 存量陈旧断言，对齐当前 `group_self_gate_hint` 自然群友姿态 +「已调用发言或贴表情工具后直接结束，不要再输出 `[潜水]`」。
3. 在 `test/compact.test.ts` 新增测试 `renderCountedEntriesFromView：同轮已有 fish.outbound 或成功 react 后尾随 [潜水] 不入 tailMessages；say_* 拒发后改判 [潜水] 与纯潜水轮照常保留 silentOnly`（覆盖 3 条链：① `fish.inbound` → `pi.assistant(say_words)` → `fish.outbound` → `pi.assistant("[潜水]")` 跳过；② `fish.engage_tick` → `pi.assistant(react)` → `pi.tool-result(ok, isError!=true)` → `pi.assistant("[潜水]")` 跳过；③ `fish.engage_tick` → `pi.assistant(say_words)` → `pi.tool-result(isError:true)`（无 `fish.outbound`）→ `pi.assistant("[潜水]")` 保留 `silentOnly: true`；④ 独立 `fish.worker_round` 后接 `fish.engage_tick` → `pi.assistant("[潜水]")` 保留 `silentOnly: true`）（Review Focus #3）。

- [ ] **Step 2: 运行定向单测确认红灯**

Run: `node --test test/policy.test.ts test/group-presence.test.ts test/compact.test.ts`
Expected: 新增用例 FAIL。

- [ ] **Step 3: 实现三项最小修复**

1. `src/egress/policy.ts`：
   - 步骤 1 URL 原子化改为单码点掩码整段 URL 体：`return protector.mask(body) + tail;`（`SegmentProtector.restore` 原生按单 PUA 字符还原整段 `body`，使 URL 两侧不再暴露 `[A-Za-z]`）；
   - 在 `INLINE_KEEP` 新增两条保护规则：
     - `/(?<=[\p{Script=Han}]) (?=[A-Za-z])/gu`
     - `/(?<=[A-Za-z]) (?=[\p{Script=Han}])/gu`
2. `src/channel/group-presence.ts`：更新顶部注释，导出 `GroupPresenceOutcome = "spoke" | "reacted" | "skipped"`，`recordOutcome(chatKey, outcome)` 兼容 `boolean | GroupPresenceOutcome`（`"reacted"` 清零 `skippedBeats` 且保持 `consecutiveSpeaks` 不变）。
3. `src/app/rounds.ts:1143-1186`：
   - `const spoken = spokenTexts.length > 0;`、`const spoke = spoken || reactedInRound;`；
   - `input.onOutcome?.(spoke);` 保持不变；
   - `presenceTracker.recordOutcome(chatKey, spoken ? "spoke" : reactedInRound ? "reacted" : "skipped");`；
   - `:1177` 仅在 `!spoke` 时允许 `if (text === "[潜水]") silentTag = true;`（消除回放中「显式 `[潜水]` 拍数 > 总潜水拍数」污染）。
4. `src/compact.ts:1070-1240`：
   - 导出 `renderCountedEntriesFromView`；
   - 遍历 entries 时维护 `let spokeInCurrentTurn = false;` 与 `const pendingReactCallIds = new Set<string>();`：
     - 遇到入站/轮边界（`fish.inbound` / `fish.engage_tick` / `pi.user` / `fish.subagent_result` / `pi.reset` / `fish.worker_round`）重置 `spokeInCurrentTurn = false` 并清空 `pendingReactCallIds`；
     - 遇到 `fish.outbound` 置 `spokeInCurrentTurn = true`；
     - 遇到 `pi.assistant` 中的 `toolCall` 且 `name === "react"` 记录其 `id` 到 `pendingReactCallIds`；遇到 `pi.tool-result` 命中 `pendingReactCallIds` 且 `isError !== true` 时置 `spokeInCurrentTurn = true`；
     - 遇到 `isPureSilentAssistant(entry)` 时仅在 `!spokeInCurrentTurn` 下 push `silentOnly` 条目。
5. `prompt/messages.md:13`：在 `group_self_gate_hint` 末尾追加 `已调用发言或贴表情工具后直接结束，不要再输出 [潜水]。`；同步 `AGENTS.md` 对应描述。

- [ ] **Step 4: 跑单测、类型检查与提示词审计确认全绿**

Run: `node --test test/policy.test.ts test/group-presence.test.ts test/compact.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS（全绿、零告警）。

- [ ] **Step 5: 提交 Task 1**

```bash
git1 add src/egress/policy.ts src/channel/group-presence.ts src/app/rounds.ts src/compact.ts prompt/messages.md AGENTS.md test/policy.test.ts test/group-presence.test.ts test/compact.test.ts
git1 commit -m "fix(egress,compact): 修复中英空格误切段、贴表情连说计数与冗余潜水入史"
```

---

### Task 2: 扩展 4 维人格参数契约与共享检测原语

**Depends on:** `none`

**Files:**
- Modify: `src/prompt/engage-profile.ts:1-187`
- Modify: `src/prompt/index.ts`
- Modify: 全部 9 份 `prompt/personas/*/engage.md`
- Modify: `prompt/README.md`, `AGENTS.md`（同步 frontmatter 字段清单）
- Test: `test/engage-profile.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces（导出自 `src/prompt/engage-profile.ts` 并经 `src/prompt/index.ts` re-export）:
  - `PersonaStyleProfile` 新增 4 个可选只读字段：
    - `readonly energyRatio?: number;`（`energy_ratio`，`[0, 1]`）
    - `readonly particleRatio?: number;`（`particle_ratio`，`[0, 1]`）
    - `readonly speakRate?: number;`（`speak_rate`，`[0, 1]`）
    - `readonly streakLimit?: number;`（`streak_limit`，`1..10` 整数）
  - `export const DEFAULT_STREAK_LIMIT = 3;`
  - `export function hasEmotionalEnergy(text: string): boolean`：
    - 仅命中以下显性情绪信号（**不含普通单问号 `？/?`**，防止把 `claude`/`qwen` 冷静追问误算高张力，或让 `gemini` 平淡反问掩盖 `energy_dry`）：
      1. 感叹号 `[！!]`；
      2. 连问或惊叹问 `[?？]{2,}|[?？][!！]|[!！][?？]`；
      3. 笑词 `哈哈|噗|嘻嘻|嘿嘿|哼哼|笑死|乐死`；
      4. 精确白名单颜文字（如 `QAQ|TvT|T_T|QwQ|OwO|UwU|orz|OTZ|:\)|:D|xd|xD|\^_\^|\^\^|>_<|≧▽≦|ヽ\(.*\)ﾉ`，不宽泛匹配普通括号或代码下划线）；
      5. Emoji `\p{Extended_Pictographic}`。
  - `export function hasSoftParticle(text: string): boolean`：
    - 命中软语气词/尾音 `呀|啦|咯|捏|嗷|呐|嘛|哦|哟|诶|欸|♪` 或非数字区间的波浪号 `(?<!\d)[～~]|[～~](?!\d)`；
    - 排除常见非语气实词干扰（先剔除 `拿捏|捏造|捏脸|捏碎|咯血|咯吱|呐喊|唢呐|啰嗦|吆喝|哎哟` 中仅作实词的部分——注：`哎哟` 属于口语叹词可保留，重点排除 `拿捏/捏造/咯血/呐喊/唢呐`）。

- [ ] **Step 1: 为新字段解析校验与检测原语编写失败单测**

在 `test/engage-profile.test.ts` 新增：
1. `parseEngageDoc` 正确解析 `energy_ratio`、`particle_ratio`、`speak_rate`、`streak_limit`；越界（`energy_ratio: 1.2`、`streak_limit: 0`、`streak_limit: 11`、`streak_limit: 2.5`）及重复键均抛错并带 `sourceLabel`。
2. `hasEmotionalEnergy`：
   - `true`：`"喂！怎么回事"`、`"真的假的？？"`、`"什么鬼？！"`、`"哈哈笑死"`、`"太惨了😭"`、`"呜呜QAQ"`；
   - `false`：`"哪个接口报错？"`（普通单问号不计高张力）、`"这棵跌停圣诞树真别致"`、`"foo_bar(1)"`（代码下划线与括号不误判颜文字）、`"知道了"`。
3. `hasSoftParticle`：
   - `true`：`"快交代呀"`、`"看看嘛～"`、`"诶，慢着"`、`"好巧哦♪"`；
   - `false`：`"大约 3~5 分钟"`（数字区间波浪号不计）、`"这事你拿捏得挺准"`（`拿捏` 实词不误判）、`"声嘶力竭地呐喊"`（`呐喊` 实词不误判）、`"知道了"`。
4. 断言全仓 9 份 `prompt/personas/*/engage.md` 均声明了 `energyRatio`、`particleRatio`、`speakRate`、`streakLimit` 且区分度合理（`gemini.energyRatio > claude.energyRatio > 凯尔希.energyRatio`、`gemini.streakLimit > 凯尔希.streakLimit`）。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `engage-profile.ts` 扩展并更新 9 份 `engage.md` 与契约文档**

1. `src/prompt/engage-profile.ts`：`OBSERVATION_KEYS` 加入 `"energy_ratio"` / `"particle_ratio"` / `"speak_rate"` / `"streak_limit"`，新增 `parseStreakLimit`（整数 `1..10`），接入 `hasMetrics` 与 `PersonaStyleProfile`，实现并导出 `DEFAULT_STREAK_LIMIT`、`hasEmotionalEnergy`、`hasSoftParticle`；在 `src/prompt/index.ts` re-export。
2. 为全部 9 份 `prompt/personas/*/engage.md` 补齐 4 键（不改正文；数值按不含单问号的纯情绪张力口径设定）：
   - `gemini`: `energy_ratio: 0.25` / `particle_ratio: 0.30` / `speak_rate: 0.55` / `streak_limit: 3`
   - `爱莉希雅`: `energy_ratio: 0.30` / `particle_ratio: 0.40` / `speak_rate: 0.60` / `streak_limit: 3`
   - `grok`: `energy_ratio: 0.25` / `particle_ratio: 0.15` / `speak_rate: 0.60` / `streak_limit: 3`
   - `鲸鱼娘`: `energy_ratio: 0.22` / `particle_ratio: 0.25` / `speak_rate: 0.55` / `streak_limit: 3`
   - `qwen`: `energy_ratio: 0.12` / `particle_ratio: 0.25` / `speak_rate: 0.50` / `streak_limit: 2`
   - `长征机`: `energy_ratio: 0.15` / `particle_ratio: 0.20` / `speak_rate: 0.50` / `streak_limit: 2`
   - `默认`: `energy_ratio: 0.18` / `particle_ratio: 0.20` / `speak_rate: 0.55` / `streak_limit: 3`
   - `claude`: `energy_ratio: 0.08` / `particle_ratio: 0.12` / `speak_rate: 0.40` / `streak_limit: 2`
   - `凯尔希`: `energy_ratio: 0.03` / `particle_ratio: 0.05` / `speak_rate: 0.25` / `streak_limit: 1`
3. 同步更新 `AGENTS.md` 与 `prompt/README.md` 中的 `engage.md` frontmatter 键清单。

- [ ] **Step 4: 跑单测与提示词审计确认全绿**

Run: `node --test test/engage-profile.test.ts test/prompts.test.ts && npm run prompts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 2**

```bash
git1 add src/prompt/engage-profile.ts src/prompt/index.ts prompt/personas/*/engage.md prompt/README.md AGENTS.md test/engage-profile.test.ts
git1 commit -m "feat(prompt): 补齐人格情绪张力、语气词、开口率与连说耐受度参数"
```

---

### Task 3: 新增 `style` / `style.byModel` 模型阻尼配置与 `config` 工具支持

**Depends on:** `none`

**Files:**
- Modify: `src/fish-config.ts`（参照 `CompactConfig` / `compactTokenLimitOf` / `checkCompact` 与 `FISH_CONFIG_FIELDS`）
- Modify: `src/tools/config/tool.ts:67-81, 313-319, 770-795`（`OBJECT_CONFIG_FIELDS` + `style.byModel.<modelKey>[.<prop>]` 含点号路径切分）
- Modify: `fish.config.example`（严格 JSON，使用 `"_style": "注释：..."`）
- Modify: `src/tools/config/TOOL.md`
- Test: `test/fish-config-schema.test.ts`, `test/config-tool.test.ts`（或既有 config tool 单测）

**Interfaces:**
- Produces（导出自 `src/fish-config.ts`）:
  - `export type BurstBrakeMode = "off" | "normal" | "strict";`
  - `export interface StyleModelTuning { readonly streakOffset?: number; readonly burstBrake?: BurstBrakeMode; readonly rhythmCooldownTicks?: number; }`
  - `export interface StyleConfig { readonly streakOffset: number; readonly burstBrake: BurstBrakeMode; readonly rhythmCooldownTicks: number; readonly byModel: Record<string, StyleModelTuning>; }`
  - `export interface ResolvedStyleTuning { readonly streakOffset: number; readonly burstBrake: BurstBrakeMode; readonly rhythmCooldownTicks: number; }`
  - `export const STYLE_DEFAULTS: StyleConfig = { streakOffset: 0, burstBrake: "normal", rhythmCooldownTicks: 2, byModel: {} };`
  - `export function styleTuningOf(config: StyleConfig, provider: string, modelId: string): ResolvedStyleTuning`
  - 合法范围：`streakOffset` 整数 `-3..5`；`burstBrake` 枚举 `"off" | "normal" | "strict"`；`rhythmCooldownTicks` 整数 `0..10`。

- [ ] **Step 1: 为 `style` 配置校验、三层回落与 `config` 工具点路径读写编写失败单测**

1. 在 `test/fish-config-schema.test.ts` 新增：
   - 未配置 `style` 时 `config.style` 等于 `STYLE_DEFAULTS`，零 `problems`；
   - `styleTuningOf` 三层字段级合并：顶层 `{ streakOffset: 0, burstBrake: "normal", rhythmCooldownTicks: 2 }` + `byModel["zai-coding-cn"] = { rhythmCooldownTicks: 3 }` + `byModel["zai-coding-cn/glm-5.4"] = { streakOffset: 1, burstBrake: "strict" }` → 查询 `("zai-coding-cn", "glm-5.4")` 返回 `{ streakOffset: 1, burstBrake: "strict", rhythmCooldownTicks: 3 }`（Review Focus #4）；
   - `byModel` 键名含 `token`（如 `qwen-token-plan-cn/qwen4-max`）与双斜杠（如 `openrouter/anthropic/claude-4`）合法放行不误报凭据红线；原型污染键（`__proto__`/`constructor`/`prototype`）拒绝；
   - 越界校验：`streakOffset: 9` / `1.5`、`rhythmCooldownTicks: -1` / `11`、`burstBrake: "ultra"`、未知键均产出带完整点路径的 `problems` 并保留有效默认；
   - `FISH_CONFIG_FIELDS` 包含 `"style"`。
2. 在 `test/config-tool.test.ts`（或既有 config 工具单测文件）新增：`config set style.burstBrake strict`、`config set style.byModel.zai-coding-cn/glm-5.4.burstBrake strict` 与 `config set style.byModel.zai-coding-cn/glm-5.4 {"streakOffset":1,"burstBrake":"strict"}` 正确落盘且不会把 `glm-5.4` 按 `.` 拆碎；非法值（如 `burstBrake: "ultra"`）命中 `targetProblem` 拒盘。

- [ ] **Step 2: 运行配置单测确认红灯**

Run: `node --test test/fish-config*.test.ts test/*config*.test.ts`
Expected: 新增用例 FAIL。

- [ ] **Step 3: 实现 `StyleConfig` 解析、`config` 工具支持与文档同步**

1. `src/fish-config.ts`：
   - 定义 `BurstBrakeMode`、`StyleModelTuning`、`StyleConfig`、`ResolvedStyleTuning`、`STYLE_DEFAULTS`、`styleTuningOf`；
   - 实现 `checkStyle`（参照 `checkCompact` / `checkHotFix`，不对 `byModel` 模型键名运行 `CREDENTIAL_KEY_RE`，但拦截原型污染键，校验 3 个调优字段及未知键并生成完整点路径 `style.byModel.<key>.<prop>` 的 `problems`）；
   - 注册 `"style"` 至 `FISH_CONFIG_FIELDS`（热加载、无需重启）。
2. `src/tools/config/tool.ts`：
   - 将 `"style"` 加入 `OBJECT_CONFIG_FIELDS`；
   - 在点路径解析处（`:780-788`）处理 `top === "style" && segments[0] === "byModel"`: 若末段属于 `{"streakOffset", "burstBrake", "rhythmCooldownTicks"}` 且总段数 ≥ 3，则折叠中间段为模型键 `["byModel", segments.slice(1, -1).join("."), last]`；否则若段数 ≥ 2 则折叠为 `["byModel", segments.slice(1).join(".")]`（与 `compact.byModel` 同口径）。
3. `fish.config.example`：按严格 JSON 写法添加 `"_style"` 注释键与 `"style"` 示例对象；更新 `src/tools/config/TOOL.md` 白名单说明表。

- [ ] **Step 4: 跑单测、类型检查与提示词审计确认全绿**

Run: `node --test test/fish-config*.test.ts test/*config*.test.ts test/tools.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交 Task 3**

```bash
git1 add src/fish-config.ts src/tools/config/tool.ts fish.config.example src/tools/config/TOOL.md test/fish-config*.test.ts test/*config*.test.ts
git1 commit -m "feat(config): 新增按模型覆盖的风格阻尼配置 style.byModel"
```

---

### Task 4: 升级 `style-hint` 闭环纠偏、冷却与 `rounds.ts` 接入

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/egress/style-hint.ts`
- Modify: `prompt/messages.md:58-74`
- Modify: `src/app/rounds.ts:540-565, 1385-1435, 1630-1675, 1720-1732`
- Test: `test/style-hint.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Consumes:
  - `hasEmotionalEnergy` / `DEFAULT_STREAK_LIMIT`（Task 2）
  - `BurstBrakeMode` / `styleTuningOf`（Task 3）
- Produces（导出自 `src/egress/style-hint.ts`）:
  - `StyleRhythmHintCode` 新增 `"style_hint_energy_dry"`
  - `StyleRhythmTargets` 新增 `readonly energyRatio?: number;`
  - `export interface StyleRhythmCooldownRecord { readonly tickSeq: number; readonly lastBeatKey?: string; }`
  - `export interface StyleRhythmCooldown { readonly tickSeq: number; readonly cooldownTicks: number; readonly lastHints: ReadonlyMap<StyleRhythmHintCode, StyleRhythmCooldownRecord>; }`
  - `StyleHintOptions` 新增 `readonly burstBrake?: BurstBrakeMode;` 与 `readonly cooldown?: StyleRhythmCooldown;`
  - `export function computeEffectiveStreakLimit(personaLimit: number | undefined, streakOffset: number | undefined): number`（`= Math.max(1, (personaLimit ?? DEFAULT_STREAK_LIMIT) + (streakOffset ?? 0))`）
  - `renderStreakBrakeHint(consecutiveSpeaks: number, messages: StyleHintMessages, limit?: number): string | undefined`（`limit` 缺省 `DEFAULT_STREAK_LIMIT`）
  - `export function latestBeatKeyOf(recent: readonly LedgerEntry[], now: number): string | undefined`（供 `rounds.ts` 记账冷却记录对应的最新已发言拍标识 `beatId ?? String(at)`）

- [ ] **Step 1: 为闭环升级、冷却与既有断言迁移编写失败单测**

在 `test/style-hint.test.ts`：
1. **同步迁移 5 处旧断言**：`:1065`（`signature_dry` 带 `tokens`）、`:1074`（4 拍即触发、3 拍不触发）、`:1082`（`signatureRatio: 0.10` 不触发、`0.15` 触发）、`:1100`（`renderRhythmHints` 渲染带 `{{tokens}}` 新文案）、`:1122`（`short` 拍不再屏蔽 `style_hint_signature`，仅 `tiny` 拍屏蔽）。
2. 新增测试：
   - **主动池跨拍冷却 + 抽签前过滤**（Review Focus #5）：`cooldownTicks = 2`，`tickSeq = 10` 命中 `style_hint_short` 后，`tickSeq = 11` / `12`（`11 - 10 <= 2`、`12 - 10 <= 2`）即使 `ledger.recent` 无新条且 `rng = () => 0` 也不产出 `style_hint_short`，且不饿死后续未冷却池；`tickSeq = 13` 恢复允许。
   - **抑制刹车（`strict` 下 `single`、`signature`）区分「无新出站拍（连续潜水）」vs「新违规出站拍」**（Review Focus #5）：上次在 `lastBeatKey = "b1"` 注入 `style_hint_single` 后，若下一拍潜水（最新已发言拍仍是 `"b1"`）则冷却期内跳过；若最新已发言拍变为 `"b2"` 且 `"b2"` 仍违规拆条，则**无视冷却立即复刹**（防 `glm-5.4` 88% 拆条被冷却削弱到 33%）。
   - **`burstBrake` 三档与 `"strict"` 超集性质**（Review Focus #5）：
     - `"off"`：连拆 3 拍不出 `style_hint_single`；
     - `"normal"`：仅拆 1 拍不出，连拆 2 拍或近 ≥3 拍占比超标才出；
     - `"strict"`：最近 1 拍拆条且占比 > `multiMsgRatio` 首拍即刹，且 `[单条, 拆, 拆, 拆, 拆]`（80% > 25%）同样保持 `shouldBrakeBurst = true` 并阻断 `burst` 入池；`multiMsgRatio: 0` 时拆条也正常刹。
   - **`signature_dry` 与 `energy_dry` 互斥及 `tiny` 屏蔽**：`energyRatio: 0.30` 且最近 4 拍全 `!hasEmotionalEnergy` 时触发 `style_hint_energy_dry`；`energyRatio: 0.12` / `0.05` / `undefined` 恒不触发；当 4 拍同时满足 `signature_dry` 与 `energy_dry` 时同拍仅出 1 条（优先 `signature_dry`），且当拍命中 `tiny` 时两者均不输出。
   - **`computeEffectiveStreakLimit` 与 `renderStreakBrakeHint`**：`personaLimit = 3, offset = 0` 时 `consecutiveSpeaks = 2` 返回 `undefined`，`3` 返回提醒；`personaLimit = 1, offset = -3` clamp 到 `1`。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/style-hint.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `style-hint.ts`、`prompt/messages.md` 与 `src/app/rounds.ts` 接线**

1. `prompt/messages.md`：
   - 更新 `style_hint_signature_dry: 最近几拍口吻偏平，本拍可自然带回一点你自己的标志口吻（如 {{tokens}}）。`（仅在 `tokens.length > 0` 时产出 `style_hint_signature_dry`，无需保留死文案 fallback 键）；
   - 新增 `style_hint_energy_dry: 最近几拍语气偏平淡，本拍若合适可以自然带点感叹、笑意或更鲜活的口吻。`；
   - 柔和化 `style_hint_short: 本拍尽量短句：若发言控制在 10 字左右，直接说重点、少铺垫。`。
2. `src/egress/style-hint.ts`：
   - `burstBrake` 三档（`"strict"` 为 `"normal"` 超集且支持 `multiMsgRatio >= 0`）；
   - 实现 `isProactiveCoolingDown(code)`（`tickSeq - rec.tickSeq <= cooldownTicks`）与 `isBrakeCoolingDown(code, currentBeatKey)`（仅当 `rec.lastBeatKey === currentBeatKey && tickSeq - rec.tickSeq <= cooldownTicks` 时冷却）；
   - 在 `rng()` 抽签**前**先过滤 `!isProactiveCoolingDown(code)`；
   - 仅 `rhythmHint?.code === "style_hint_tiny"` 设 `blocksSignature = true`；
   - `signature_dry` 改 `beats.length >= 4 && kSig >= 4 && signatureRatio >= 0.15 && allow.length > 0`（带 `tokens: allow.slice(0, 5)`，受主动冷却）；
   - `energy_dry` 在 `!blocksSignature && !emittedSignatureSuppress && !emittedSignatureDry && energyRatio >= 0.20 && beats.length >= 4 && kEnergy >= 4`（`hasEmotionalEnergy`）且未冷却时产出；
   - 导出 `computeEffectiveStreakLimit`、`latestBeatKeyOf` 并更新 `renderStreakBrakeHint(..., limit = DEFAULT_STREAK_LIMIT)`。
3. `src/app/rounds.ts`：
   - 新增按 `baseChatKey(chatKey)` 建键的 `rhythmTickSeqByChat: Map<string, number>` 与 `lastRhythmHintByChat: Map<string, Map<StyleRhythmHintCode, StyleRhythmCooldownRecord>>`，在 `resetGroupPresence`（`:1728`）同步清理；
   - 通过 `fishConfig().config.style` 与 `const activeMain = effectiveMainForChat(chatKey)` 的 `activeMain.providerId` / `activeMain.modelId` 调用 `styleTuningOf`（保证热生效与正确模型匹配）；
   - 每次群聊 `answer` / `ambient` 拍先推进 `tickSeq`；若自由拍（`!burst.mustAnswer` / `ambient`）触发了 `streakLine`（`consecutiveSpeaks >= streakLimit`），跳过主动节奏/拉回提示注入与冷却记账，只保留 `streakLine`（避免一边催潜水一边催发言/空耗冷却）；
   - **守卫注意**：保持 `renderStreakBrakeHint(` 在 `src/app/rounds.ts` 中恰好出现 2 次，且 `streakLimit` 变量在 `if (isGroupChatKey(anchor.chatKey) && !burst.mustAnswer)` **之前**算好，确保 `test/style-hint.test.ts:1111-1112` 的 120 字符正则守卫稳定通过。

- [ ] **Step 4: 跑单测、类型检查与提示词审计确认全绿**

Run: `node --test test/style-hint.test.ts test/prompts.test.ts test/group-presence.test.ts && npm run prompts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交 Task 4**

```bash
git1 add src/egress/style-hint.ts prompt/messages.md src/app/rounds.ts test/style-hint.test.ts
git1 commit -m "feat(style): 接入尾注跨拍冷却、模型阻尼三档与情绪张力闭环拉回"
```

---

### Task 5: 离线评测与回放报告补齐 4 维红绿灯

**Depends on:** `Task 2`

**Files:**
- Modify: `scripts/style-eval.ts`
- Modify: `scripts/itbed/chatlog-replay.ts`
- Create: `test/style-eval.test.ts`
- Modify: `test/style-replay-mock.test.ts`（如需适配新增输出行）

**Interfaces:**
- Consumes: `hasEmotionalEnergy`、`hasSoftParticle`、`PersonaStyleProfile.{energyRatio, particleRatio, speakRate}`（Task 2）
- Produces:
  - `StyleEvalGroup` 新增 `energyRatio: StyleMetric`、`particleRatio: StyleMetric`、可选 `speakRate?: StyleMetric`、可选 `mediaRate?: number`
  - `evaluateStyleGroup(..., options?: { roundSpokeCounts?: readonly number[]; totalBeats?: number; spokeBeats?: number; expressiveMediaCount?: number; })`
  - `styleEvalLightSummary` 计入 `energyRatio`、`particleRatio` 及存在时的 `speakRate`。

- [ ] **Step 1: 为新增 4 维红绿灯指标编写失败单测**

创建 `test/style-eval.test.ts`：
1. `evaluateStyleGroup` 正确计算 `energyRatio`、`particleRatio`（双向 ±0.10 🟢 / ±0.20 🟡 / 否则 🔴），空样本不产生 `NaN`；
2. 传入 `totalBeats: 20, spokeBeats: 11, expressiveMediaCount: 3` 时，`speakRate` 实测 `0.55` 对照 `profile.speakRate` 打灯，`mediaRate` 为 `3 / 11`；当 `spokeBeats === 0` 时 `mediaRate` 为 `0`（防 `0/0 = NaN`）；未传 `expressiveMediaCount` 时 `mediaRate` 为 `undefined` 且不渲染「非文字表达率」行；
3. `renderStyleEvalReport` 输出包含 `情绪张力占比`、`语气词占比`、`自由拍开口率`（提供 `totalBeats` 时）与 `非文字表达率`（提供 `expressiveMediaCount` 时）；
4. `styleEvalLightSummary` 正确汇总新增灯数。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/style-eval.test.ts test/style-replay-mock.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `scripts/style-eval.ts` 与 `scripts/itbed/chatlog-replay.ts` 扩展**

1. `scripts/style-eval.ts`：复用 `hasEmotionalEnergy` / `hasSoftParticle` 计算 `energyRatio` 与 `particleRatio`（`lightOfRatio`）；当 `options.totalBeats !== undefined && options.totalBeats > 0` 计算 `speakRate = lightOfRatio((options.spokeBeats ?? 0) / options.totalBeats, profile?.speakRate)`；当 `options.expressiveMediaCount !== undefined` 计算 `mediaRate = (options.spokeBeats ?? 0) > 0 ? options.expressiveMediaCount / options.spokeBeats! : 0`；同步更新 `renderStyleEvalReport` 与 `styleEvalLightSummary`。
2. `scripts/itbed/chatlog-replay.ts`：将 `:1079` `readToolCallLog(ready.toolCalls)` 移至 `evaluateStyleGroup` 之前，按 `c.ok && (c.tool === "say_meme" || c.tool === "say_voice" || c.tool === "react")` 计算 `expressiveMediaCount`；`totalBeats = runs.length`，`spokeBeats = runs.filter((r) => r.spokeCount > 0 || r.reactedCount > 0).length`（与报告头 `:684` `spokeRuns` 同口径），一并传给 `evaluateStyleGroup`。

- [ ] **Step 4: 运行单测确认全绿**

Run: `node --test test/style-eval.test.ts test/style-replay-mock.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 5**

```bash
git1 add scripts/style-eval.ts scripts/itbed/chatlog-replay.ts test/style-eval.test.ts test/style-replay-mock.test.ts
git1 commit -m "feat(eval): 离线风格评测与回放报告补齐情绪张力、语气词与开口率红绿灯"
```

---

### Task 6: 全量门禁验收与双模型 18 拍真实离线回放对照

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`, `Task 5`

**Files:**
- Read/Verify only（回放报告写入临时 scratch 目录，不污染仓库；若回放暴露参数偏差则单轮定点微调并重跑）

- [ ] **Step 1: 执行全量仓内静态与单测门禁**

Run:
```bash
npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && npm test
```
Expected: 全部 PASS，零错误、零 P0 诊断。

- [ ] **Step 2: 串行跑 `glm-5.3-flash` 18 拍真进程离线回放**

使用与基线完全相同的 18 拍 `659976571` 真实语料与 `{"thinking":true,"compact":{"maxTokens":35000},"style":{"byModel":{"zai-coding-cn/glm-5.3-flash":{"streakOffset":0,"burstBrake":"normal","rhythmCooldownTicks":2}}}}`，产出改后报告并核对：
- 4 维红绿灯（招牌词是否从 69% 🔴 回到合理区间、拍 5 不再因 `token` 空格连拒、拍 11 不再被 2 连刹车按死、无发完话尾随 `[潜水]`、`energyRatio`/`particleRatio`/`speakRate` 灯况）。

- [ ] **Step 3: 串行跑 `glm-5.4` 18 拍真进程离线回放**

使用完全相同的 18 拍语料与 `{"thinking":true,"compact":{"maxTokens":35000},"style":{"byModel":{"zai-coding-cn/glm-5.4":{"streakOffset":1,"burstBrake":"strict","rhythmCooldownTicks":2}}}}`，产出改后报告并核对：
- 4 维红绿灯（多条率是否从 88% 🔴 明显压回、开口率是否提升、拍 16 不再因 `token` 空格连拒、`energyRatio`/`particleRatio` 是否由闭环拉回）。

- [ ] **Step 4: 输出改前 vs 改后双模型完整红黄绿灯对照表与逐句盲测样本**

如实披露全部绿/黄/红灯，不挑灯报喜。

---

## Plan Review Record (Stage ①)

- **Reviewer:** `swarm carbon` (`gemini-4-carbon-high`, 只读独立评审)
- **Findings:** 7 Critical (`C1`–`C7`) / 3 Suggestion (`S1`–`S3`) / 2 Minor (`M1`–`M2`)
- **Resolution:** 全部 12 项均已直接修订落盘至本计划各对应 Task 与 Review Focus；无未决阻塞项。
