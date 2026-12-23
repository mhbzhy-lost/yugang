# 人格正交量化执行器与二维原声矩阵 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为鱼缸与 `persona-crafting` 建立「数字只进宿主代码、绝不进任何 LLM」的正交量化人格控制闭环（上游裁判动态拔 `move.enum` + 按拍欠账档位脉冲与 `examples.md` 二维角色原声对口抽样 + `say_words` 单次软门禁包络与鱼八股预算截流 + 离线回放与红绿灯评测对齐），在贴近真人聊天节律的同时 100% 保护各人格专属语感、防止坍缩为低质群友口癖；本计划只落地通用规范、运行时机制与评测工具，不改动现有 9 份人格线上配置参数（后续单拉 1 个人格实战微调并反哺规范）。

**Architecture:**
1. **资产层（`src/prompt/`）**：`engage.md` frontmatter 在既有 `9 必填 + 2 可选` 基础上新增第 3 个正交可选单向上限键 `rhetoric_ratio`（评委修辞/鱼八股允许预算，`[0, 1]`）；人格目录新增可选纯 Markdown 文件 `personas/<名>/examples.md`（`4 档长度形态 [micro|single|burst|warm] × 5 种动作 [react|ask|chime|riff|answer]` 二维角色原声矩阵，启动强校验，绝不拼入主鱼任何 `system` section）。
2. **执行器层（`src/engage-policy/` + `src/egress/` + `src/tools/say_words/`）**：移除向裁判与主鱼喂阿拉伯数字/百分比的旧软劝文案；裁判侧由宿主按滑窗配额动态裁剪当拍 `submit_engage_decision` 的 `move.enum` 并在 `validateEngageDecision` 双重校验；主鱼侧由宿主按欠账脉冲选定当拍档位（`micro` / `burst` / `single` / `warm`），一方面从 `examples.md` 轮换抽取 ≤2 条对口角色原声微句注入 `[群聊旁听状态]` 前馈尾注，另一方面生成挂在 `RoundTrigger.styleEnvelope` 上的当拍动态出口包络，在 `say_words` 内执行**同轮最多拦 1 次、第 2 次自动 Fail-Open 且被拒不扣 `SAY_ROUND_LIMIT`** 的软门禁（覆盖极短拍字数/单段、拆条拍长逗号句拆分、长句超额收紧、鱼八股四子项截流与防原句照抄例句）。
3. **评测与规范层（`scripts/style-eval.ts` + `scripts/style-replay.ts` + `.agents/skills/persona-crafting/`）**：修复 `style:eval` 未从 `planner-log` 提取 `roundSpokeCounts` 导致线上无法渲染 `multi_msg_ratio` 及 `styleEvalLightSummary` 漏计可选指标灯的问题；新增鱼八股四子项（双引号拎原词、`这+名词`评委词、夸张造比喻、句首复读点评）与逗号率观测/红绿灯；`style:replay` 全链路接入 `examples.md` 与 `styleEnvelope` 并输出每拍档位与门禁自纠轨迹；同步更新 `persona-crafting` 三份文档。

**Tech Stack:** TypeScript (Node 24+ native strip-types, ESM `.ts` explicit imports), `node:test` + `node:assert/strict`, `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, pure Markdown prompt/skill assets.

**Spec:** 本对话实证结论（两群 56 天 103,846 条原话簿统计分析）与本计划文档自身（自包含规格）。

## Global Constraints

- **零数字进 LLM 铁律**：新增与改写的全部模型可见文案（`prompt/messages.md` 里的 `engage_policy_slot_*` / `engage_policy_examples_line` / `engage_policy_drift_*` / `style_gate_*` 以及 `renderPlannerDriftNotes`）不得向裁判或主鱼暴露任何字数阈值、百分比或滑窗统计数字；`renderPlannerDriftNotes` 改为返回空数组 `[]`（裁判动作配额改由 `allowedMoves` 机械裁剪承接）。
- **前缀缓存与动静隔离铁律**：`personas/<名>/examples.md` 只能经 `personaExamplesOf(prompts, name?)` 在自由拍放行时抽 ≤2 条拼入当轮 user 尾段 `[群聊旁听状态]`，**绝不拼入主鱼任何 `system` section、开场白、`handoff` 换页摘要或 `prompt:inspect` 常驻区**；主鱼的 `say_words` 工具 Schema（`src/tools/say_words/schema.json` 与 `TOOL.md`）保持 100% 静态不变。
- **纯 Markdown 与死文案守卫**：`prompt/`（含子目录）严禁出现 `.json`；`prompt/messages.md` 中新增或保留的每一个 key 必须在 `src/**/*.ts` 中以字面量 `messages["<key>"]` 显式引用（禁止 `messages[dynamicKey]` 动态拼接，否则 `test/prompts.test.ts` 的 `referencedMessageKeys` 死文案守卫会直接报错）；任何模型可见文案不得写进 `src/` 代码字面量（裁判 `validateEngageDecision` 的内部 `isError` 校验原因除外，与既有 `PLANNER_MOVE_INVALID_REASON` 同口径）。
- **100% 向后兼容既有 9 份人格**：`rhetoric_ratio` 与 `examples.md` 均为可选资产；未声明 `rhetoric_ratio` 时 `PersonaStyleProfile` 不挂 `rhetoricRatio` 属性键（`Object.hasOwn(profile, "rhetoricRatio") === false`），未放置 `examples.md` 时 `personaExamplesOf` 回退默认人格或返回 `undefined`；**本计划实施期间不修改 `prompt/personas/*/` 下现有 9 份人格文件**，确保既有 `test/prompts.test.ts` 与 `test/engage-profile.test.ts` 的 9 人格规格表平滑兼容。
- **1-Strike Fail-Open 安全底线**：`say_words` 的风格软门禁仅在 `isFreeSpeakRound(trigger, chatKey) && trigger?.styleEnvelope !== undefined` 时生效（仅自由拍 `kind: "ambient"` 经 Planner 调度产出 `styleEnvelope`；自主浏览 `kind: "injection"` 不经过 Planner，不挂 `styleEnvelope`），且位于硬校验 `validateOutbound` 之后、`chargeSayRound` 之前；同一 `(conversationId, round)` 内软门禁最多拒绝 **1 次**（不扣 `SAY_ROUND_LIMIT`），同轮第 2 次调用 `say_words` 时软门禁无条件放行（硬安全校验如 `secret`、`markdown`、`FREE_SPEAK_MAX_SEGMENTS = 4`、URL 白名单照常严格执行，绝不放水）。

## Review Focus

1. **群友 `+1` 单句复读队形不得被误判为「鱼八股句首复读（`prefix_parrot`）」**：当群友发 `疯狂锐评`，主鱼单发无分段的一句 `疯狂锐评`（`countSpeakSegments(text) === 1`）属于正常跟队形，返回 `null`；仅当 `countSpeakSegments(text) >= 2` 且首段连续复读本拍群友原话 ≥4 个汉字（如 `密码记备忘录，这胆子真大` / `密码记备忘录 这胆子比养龟还大`）时才判 `prefix_parrot`（由 Task 2 `test/style-envelope.test.ts` 锁定）。
2. **`burst` 拆条拍首条短气泡自带轻语气逗号不得误触拆条拦截**：在 `tier === "burst"` 拍，主鱼首条 `say_words("诶，真的假的")`（6 字 ≤ `splitBurstMinChars`，虽然含 1 个逗号切出 2 段）必须直接放行；只有首条尚未发过任何消息、不含 URL、`countSpeakSegments(text) >= 2` 且码点长度 `> splitBurstMinChars`（`Math.max(12, Math.round(lengthP50 * 0.75))`）时才触发 `style_gate_split_burst`（由 Task 2 `test/style-envelope.test.ts` 锁定）。
3. **同轮第 2 次 `say_words` 必须软门禁 Fail-Open 且第 1 次被拒不扣 `SAY_ROUND_LIMIT`**：第 1 次撞 `style_gate_micro` 抛错后，同轮第 2 次即使仍发 15 字带逗号句也必须入队成功，且该轮剩余可调 `say_*` 次数仍为 `SAY_ROUND_LIMIT - 1`；但若第 2 次夹带 `**加粗**` 或 `sk-xxx` 密钥，硬门禁 `validateOutbound` 依然拦截（由 Task 2 `test/style-envelope.test.ts` 锁定）。
4. **裁判 `move.enum` 动态裁剪不得拔空选项、亦不得原地污染 `loadEngagePlannerBundle` 缓存对象**：即便所有非 `answer` 动作比例均为 0 或滑窗全超标，`computeAllowedPlannerMoves` 也必须保留 `"answer"` + 至少 1 个欠账最高（`target - actual` 最大）的常规动作（当 4 个常规动作 `target` 全配置为 `0` 时除外：此时严格只留 `["answer"]`）；`runEngagePlanner` 构造 `tool.parameters` 必须深/浅克隆 `properties.move`，不得修改原 bundle 对象（由 Task 3 `test/engage-profile.test.ts` 锁定）。
5. **当拍注入的 `examples.md` 原声微句既防照抄又防跨层泄漏**：模型原样照抄当拍注入的例句（归一化全等，或例句 ≥6 个汉字时出站文本与其存在 ≥6 连续汉字重合）首次调用触发 `style_gate_example_parrot`；且 `examples.md` 在软链人格目录、`auditPrompts`、主鱼 `system prompt` 隔离测试中全部受守卫覆盖（由 Task 1 `test/prompts.test.ts` 与 Task 2 `test/style-envelope.test.ts` 锁定）。

---

## File Structure

- **Create `src/prompt/examples.ts`** — `examples.md` 纯 Markdown 解析器、启动期强校验（标题 `## <tier> · <move>`、档位字数与 `→` 气泡不变量、伪宿主标签拦截）与带近期去重轮换的 `pickVoiceExamples` 抽样纯函数。
- **Modify `src/prompt/engage-profile.ts`** — `ENGAGE_PROFILE_OPTIONAL_KEYS` 加入 `"rhetoric_ratio"`，`PersonaStyleProfile` 新增可选 `readonly rhetoricRatio?: number`。
- **Modify `src/prompt/index.ts`** — `ALLOWED_PERSONA_FILES` 与 `auditPrompts` 加入 `"examples.md"`，`PersonaBook` / `PromptSet` 挂载 `examples` / `personaExamples` 并导出 `personaExamplesOf` 及 `examples.ts` 类型与函数。
- **Create `src/egress/rhetoric.ts`** — 零 LLM 的「鱼八股」四子项纯检测器 `detectFishEightLegged` 与例句照抄检测 `isParrotingExample`（运行时软门禁与离线评测共用唯一事实源）。
- **Create `src/egress/style-envelope.ts`** — `BeatEgressEnvelope` 类型、按拍软门禁判定 `validateStyleEnvelope` 与显式字面量查表渲染器 `renderStyleGateRejection`。
- **Modify `prompt/messages.md`** — 新增 `style_gate_*`（5 键）与零数字 `engage_policy_slot_*` / `engage_policy_examples_line`（4 键），并将既有 `engage_policy_drift_length` / `engage_policy_drift_short` 改为零数字定性文案。
- **Modify `src/tools/types.ts` / `src/tools/say-shared.ts` / `src/tools/say_words/tool.ts`** — `RoundTrigger` 挂载可选 `styleEnvelope`；`say-shared.ts` 维护按 `(conversationId, round)` 自动翻篇的 1-strike 软门禁状态与同轮已发言判定；`say_words/tool.ts` 在自由接话轮接入 1-strike 软门禁。
- **Modify `src/engage-policy/{types,social-state,style-drift,planner-agent,index}.ts` & `src/app/{runtime,rounds}.ts`** — `StyleSample` 记录 `rhetoric` 与 `peerTexts`；`style-drift.ts` 实现 `computeAllowedPlannerMoves`、`scheduleBeatStylePlan` 与零数字 `renderPlannerDriftNotes`（返回 `[]`）；`planner-agent.ts` 按 `allowedMoves` 克隆裁剪 `move.enum` 并校验；中间件维护每群最近 8 条已注入例句去重环，产出 `decision.styleEnvelope` 经 `rounds.ts` 钉入自由拍 `RoundTrigger`。
- **Modify `scripts/style-eval.ts` & `scripts/style-replay.ts`** — `style-eval.ts` 补齐 `planner-log` 的 `roundSpokeCounts` 归因、新增 `commaRatio` 与 `rhetoric`（含四子项明细与单向红绿灯）、补齐 `styleEvalLightSummary` 可选指标计灯；`style-replay.ts` 接入 `personaExamplesOf` 与 `trigger.styleEnvelope`，记录每拍 `scheduledSlot` / `allowedMoves` / 软门禁重试轨迹。
- **Modify `.agents/skills/persona-crafting/{SKILL.md,references/quant-spec-and-replay.md,references/yugang-runtime.md}`** — 沉淀 6 文件资产分层、三层正交防坍缩原则、零数字三执行器闭环与鱼八股评测处方规范。
- **Create `test/style-envelope.test.ts` & Modify `test/prompts.test.ts` / `test/engage-profile.test.ts`** — 完整单测与守卫覆盖。

---

### Task 1: 人格量化规格扩展（`rhetoric_ratio`）与二维原声矩阵（`examples.md`）加载器

**Depends on:** `none`

**Files:**
- Create: `src/prompt/examples.ts`
- Modify: `src/prompt/engage-profile.ts`
- Modify: `src/prompt/index.ts`
- Test: `test/engage-profile.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces from `src/prompt/engage-profile.ts`:
  - `ENGAGE_PROFILE_OPTIONAL_KEYS = ["short_ratio", "multi_msg_ratio", "rhetoric_ratio"] as const`
  - `PersonaStyleProfile.rhetoricRatio?: number`（仅声明 `rhetoric_ratio` 时存在，范围 `[0, 1]`）
- Produces from `src/prompt/examples.ts` (and re-exported by `src/prompt/index.ts`):
  - `VOICE_LENGTH_TIERS = ["micro", "single", "burst", "warm"] as const`
  - `type VoiceLengthTier = (typeof VOICE_LENGTH_TIERS)[number]`
  - `interface PersonaVoiceExample { readonly tier: VoiceLengthTier; readonly move: EngageReplyMove; readonly raw: string; readonly bubbles: readonly string[] }`
  - `interface PersonaVoiceMatrix { readonly entries: readonly PersonaVoiceExample[]; readonly byTierMove: Readonly<Record<string, readonly PersonaVoiceExample[]>>; readonly byTier: Readonly<Record<VoiceLengthTier, readonly PersonaVoiceExample[]>> }`
  - `parsePersonaExamples(raw: string, sourceLabel: string): PersonaVoiceMatrix`
  - `pickVoiceExamples(matrix: PersonaVoiceMatrix | undefined, tier: VoiceLengthTier, move: EngageReplyMove | undefined, options?: { readonly exclude?: ReadonlySet<string>; readonly max?: number }): { readonly formatted: readonly string[]; readonly forbidBubbles: readonly string[] }`
- Produces from `src/prompt/index.ts`:
  - `PersonaBook.examples?: PersonaVoiceMatrix`
  - `PromptSet.personaExamples?: Readonly<Record<string, PersonaVoiceMatrix>>`
  - `personaExamplesOf(prompts: PromptSet, name?: string): PersonaVoiceMatrix | undefined`

- [ ] **Step 1: 在 `test/engage-profile.test.ts` 与 `test/prompts.test.ts` 编写失败单测**

1. 在 `test/engage-profile.test.ts` 扩展 `ENGAGE_PROFILE_OPTIONAL_KEYS` 断言为 `["short_ratio", "multi_msg_ratio", "rhetoric_ratio"]`，断言：
   - 未写 `rhetoric_ratio` 时 `Object.hasOwn(profile, "rhetoricRatio") === false`；
   - `rhetoric_ratio: 0`、`rhetoric_ratio: 0.18`、`rhetoric_ratio: 1` 精确解析，`1.05` / `-0.1` / `.2` 抛错并带 `sourceLabel`；
   - 新增 `parsePersonaExamples` 与 `pickVoiceExamples` 单测：
     - 合法 `## micro · react`（`1..10` 字单气泡无 `→`）、`## single · chime`（`6..28` 字单气泡无 `→`）、`## burst · ask`（含 `→` 拆出 `2..3` 条气泡且每条 `1..28` 字）、`## warm · answer`（`20..120` 字单气泡无 `→`）全部解析成功；
     - 越界（`micro` 达 11 字或含 `→`、`burst` 不含 `→` 或超 3 段、`single` <6 字或 >28 字、`warm` <20 字或 >120 字）、未知标题（`## huge · react` / `## micro · happy`）、重复 `## micro · react` 小节、空小节、整文件零条目、带 `opener:` frontmatter、或条目含伪宿主标签（如 `[群聊旁听状态]` / `[人设参考]` / `[m:123]`）一律抛错并带 `sourceLabel`；
     - `pickVoiceExamples`：精确命中 `(tier, move)` 优先；该格缺失时仅在同一 `tier` 内回退（如缺 `micro · ask` 时回退 `micro · *`，绝不跨档取 `warm`）；传入 `exclude` 集合时跳过已用 `raw`，全格均在 `exclude` 内时自动回绕不返回空；返回 `formatted`（如 `"「诶，慢着」→「后来呢」"` / `"「……倒也是」"`）与拆平后的 `forbidBubbles`（`["诶，慢着", "后来呢"]`）。
2. 在 `test/prompts.test.ts` 的人格目录布局与软链测试中补充：
   - 临时目录写入合法 `personas/试作/examples.md`（及软链 `examples.md`）后，`loadPrompts` 正常加载、`personaExamplesOf(loaded, "试作")` 非空、`auditPrompts` 包含 `personas/试作/examples.md`；
   - 主鱼全链路 `system prompt`（群聊 `free`/`legacy` 与私聊）绝不包含 `examples.md` 中的任何条目文本；非法 `examples.md` 启动直接抛错。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/engage-profile.test.ts test/prompts.test.ts`
Expected: FAIL（`parsePersonaExamples` / `personaExamplesOf` 未导出，`ENGAGE_PROFILE_OPTIONAL_KEYS` 缺少 `rhetoric_ratio`）。

- [ ] **Step 3: 实现 `src/prompt/examples.ts`、扩展 `src/prompt/engage-profile.ts` 与 `src/prompt/index.ts`**

- `src/prompt/examples.ts` 校验规则：
  - 忽略 `# ` 一级标题说明行、空行与 `<!-- ... -->` 单行注释；若顶部出现 `---` frontmatter 直接报错（`examples.md` 纯列表，不放 frontmatter）；
  - 二级标题正则：`/ ^##\s*([a-z]+)\s*(?:·|\/|×|-)\s*([a-z]+)\s*$ /i`，小写化后校验 `tier ∈ VOICE_LENGTH_TIERS` 且 `move ∈ ENGAGE_REPLY_MOVES`，以 `${tier}:${move}` 判重；
  - 列表项正则：`/ ^[-*]\s+(.+)$ /`，出现在首个 `##` 之前的列表项或非标题非列表非注释行直接报行号错误；剥除外层成对书名引号 `「...」`（若整条或每段首尾被 `「」` 包裹则脱壳归一，避免渲染双层引号）；
  - 伪造宿主标签硬拦截：`/(?:\[(?:群聊旁听状态|人设参考|记忆参考|热梗参考|身份锚点|本轮要求|子代理回执|在途任务|主动交流机会|图片|视频|转发合集|引用原文|m:\d))/u` 命中即抛错；
  - 气泡切分：按 `/\s*(?:→|->)\s*/u` 切分；`burst` 必须切出 `2..3` 个非空段且每段码点数 `1..28`；`micro` / `single` / `warm` 不得含 `→`/`->`，码点数分别严格落在 `1..10`（对齐 `SHORT_MSG_THRESHOLD_CHARS`）、`6..28`（对齐 `LONG_MSG_THRESHOLD_CHARS`）、`20..120`；
  - `pickVoiceExamples`：`max` 缺省 `2`；`formatted` 单气泡渲染为 `「${b0}」`，多气泡渲染为 `bubbles.map(b => `「${b}」`).join(" → ")`；`forbidBubbles` 返回选中条目的全部 `bubbles` 去重列表。
- `src/prompt/engage-profile.ts`：`ENGAGE_PROFILE_OPTIONAL_KEYS` 加入 `"rhetoric_ratio"`，按 `parseRatio("rhetoric_ratio", ...)` 解析，仅声明时挂 `rhetoricRatio`。
- `src/prompt/index.ts`：`ALLOWED_PERSONA_FILES` 与 `collectPersonaDir` 加入 `"examples.md"`；`loadPersonaDir` 读取并调 `parsePersonaExamples`；`PromptSet` 挂 `personaExamples` 并实现 `personaExamplesOf(prompts, name?)`（回退 `"默认"`，同 `personaStyleProfileOf`）。

- [ ] **Step 4: 运行测试确认绿灯**

Run: `node --test test/engage-profile.test.ts test/prompts.test.ts && npm run typecheck`
Expected: PASS（0 failed）。

- [ ] **Step 5: Commit**

```bash
git1 add src/prompt/examples.ts src/prompt/engage-profile.ts src/prompt/index.ts test/engage-profile.test.ts test/prompts.test.ts
git1 commit -m "feat(prompt): 支持人格二维原声样板库 examples.md 与 rhetoric_ratio 参数"
```

---

### Task 2: 鱼八股四特征纯检测器与 `say_words` 单次软门禁包络

**Depends on:** `Task 1`

**Files:**
- Create: `src/egress/rhetoric.ts`
- Create: `src/egress/style-envelope.ts`
- Modify: `prompt/messages.md`
- Modify: `src/tools/types.ts`
- Modify: `src/tools/say-shared.ts`
- Modify: `src/tools/say_words/tool.ts`
- Create: `test/style-envelope.test.ts`

**Interfaces:**
- Consumes: `VoiceLengthTier` (`src/prompt/examples.ts`), `countSpeakSegments` / `splitSpeakSegments` (`src/egress/policy.ts`).
- Produces from `src/egress/rhetoric.ts`:
  - `FISH_RHETORIC_KINDS = ["quoted_echo", "demonstrative_judge", "forced_simile", "prefix_parrot"] as const`
  - `type FishRhetoricKind = (typeof FISH_RHETORIC_KINDS)[number]`
  - `detectFishEightLegged(text: string, peerTexts?: readonly string[]): FishRhetoricKind | null`
  - `isParrotingExample(text: string, forbidBubbles: readonly string[]): boolean`
- Produces from `src/egress/style-envelope.ts`:
  - `type StyleGateCode = "style_gate_example_parrot" | "style_gate_micro" | "style_gate_split_burst" | "style_gate_tight_length" | "style_gate_rhetoric"`
  - `interface BeatEgressEnvelope { readonly tier: VoiceLengthTier; readonly maxSegments?: number; readonly maxChars?: number; readonly splitBurstMinChars?: number; readonly blockRhetoric?: boolean; readonly peerTexts?: readonly string[]; readonly forbidBubbles?: readonly string[] }`
  - `validateStyleEnvelope(text: string, envelope: BeatEgressEnvelope, state: { readonly alreadySpokeInRound: boolean }): StyleGateCode | null`
  - `renderStyleGateRejection(code: StyleGateCode, messages: Readonly<Record<string, string | undefined>>): string`
- Produces on `RoundTrigger` (`src/tools/types.ts`):
  - `readonly styleEnvelope?: import("../egress/style-envelope.ts").BeatEgressEnvelope`
- Produces from `src/tools/say-shared.ts`:
  - `hasSpokenInRound(conversationId: string, round: unknown): boolean`
  - `tryConsumeStyleStrike(conversationId: string, round: unknown): boolean`（首次返回 `true` 并记 1 次 strike；同 `(conversationId, round)` 再次调用返回 `false`；`round === undefined` 时返回 `false` 保兼容）

- [ ] **Step 1: 创建 `test/style-envelope.test.ts` 编写失败单测**

覆盖以下精确用例（含 Review Focus #1、#2、#3、#5）：
1. `detectFishEightLegged` 四子项正反例：
   - `quoted_echo`：群友说 `"他们竟然出三季了"`，出站 `"“三季”都出来了，这张嘴该收着点"` → `"quoted_echo"`；出站提书名号 `"《三体》挺好看"` 或引号内词不在本拍 `peerTexts`（且 `peerTexts` 非空）时不误报（当 `peerTexts` 未传/为空时，仅匹配 `“[^”]{1,8}”` 后紧跟评委词/指点词的离线无上下文降级规则，见 Step 3 精确定义）。
   - `demonstrative_judge`：`"这职业焦虑倒挺实在"`、`"看来这张嘴确实该收着点"`、`"这自我安慰属实到位"` → `"demonstrative_judge"`；普通口语 `"这个多少钱"`、`"今天这天气真冷"` → `null`。
   - `forced_simile`：`"密码记备忘录 这胆子比养龟还大"`、`"这兔耳朵都要被揉熟了"`、`"存证存成个寂寞"` → `"forced_simile"`；正常比较 `"今天比昨天还冷"`、`"比昨天暖和一点"`、`"比他高一点"` 不误报（收窄为明确喻体/夸张结构，宁可漏检也不误杀日常比较，见 Step 3）。
   - `prefix_parrot`：群友说 `"被问住的时候我也想当薯片"`，出站 `"被问住的时候当薯片，意思是被压得说不出话"`（≥2 段且首段含群友连续 ≥4 汉字 `被问住的` / `想当薯片`）→ `"prefix_parrot"`；**群友刷 `"疯狂锐评"`，出站单段 `"疯狂锐评"`（`countSpeakSegments === 1`）→ `null`（绝不误杀 `+1` 复读队形）**。
2. `isParrotingExample`：`forbidBubbles = ["诶，真的假的", "换我大概也会先存个档再试"]`，出站 `"诶真的假的！"`（去标点空白归一化全等）→ `true`；出站 `"如果是换我大概也会先存个档"`（连续 ≥6 汉字重合 `换我大概也会先存个档`）→ `true`；出站 `"诶，这事靠谱吗"` → `false`。
3. `validateStyleEnvelope`：
   - `micro` 包络（`maxSegments: 1, maxChars: 10`）：`"行，这句我存证了"`（2 段）或 `"今天天气看起来真的非常不错呀"`（14 字）→ `"style_gate_micro"`；`"……倒也是"`（5 字 1 段）→ `null`；
   - `burst` 包络（`splitBurstMinChars: 12`）：首条未发言时 `"行，这句截图我替鱼姐存证了"`（14 字 >12 且 2 段，无 URL）→ `"style_gate_split_burst"`；**首条 `"诶，真的假的"`（6 字 ≤12）→ `null`**；含 `https://b23.tv/abc` 的消息 → `null`；`alreadySpokeInRound: true` 的第 2 条气泡 → `null`；
   - `single` 紧包络（`maxSegments: 2, maxChars: 22`）：3 段或 26 字 → `"style_gate_tight_length"`；
   - `blockRhetoric: true`：命中任一鱼八股子项 → `"style_gate_rhetoric"`。
4. `createSayWordsTool` 端到端 1-Strike Fail-Open 集成测试（使用 `wrapSurfaceTool` + `MemoryStorage` + 假 `LiveDoc` 或真实 `openFish` 提交轮）：
   - 自由拍挂 `styleEnvelope: { tier: "micro", maxSegments: 1, maxChars: 10 }`：第 1 次 `say_words({ text: "行，这句截图我替鱼姐存证了" })` 抛错（文案来自 `messages.style_gate_micro`、零阿拉伯数字），outbox 为空；同轮第 2 次即便仍传 `"行，这句截图我替鱼姐存证了"` 也 Fail-Open 成功入队，且开口计数仅记 1 次；
   - 补边界测试：**同 round 并发两次调用仅消费 1 次 strike**，且**进入下一 round（新 `run.inputs[0]`）时 strike 自动重置**；
   - 同轮第 2 次若传 `"**加粗违禁**"`，硬校验 `markdown` 照常抛错拒绝；
   - 被 `@` 必答轮（`mentionsBot: true`）即使挂了 `styleEnvelope` 也完全不受软门禁限制。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/style-envelope.test.ts`
Expected: FAIL（`src/egress/rhetoric.ts` 与 `src/egress/style-envelope.ts` 尚不存在）。

- [ ] **Step 3: 实现 `rhetoric.ts`、`style-envelope.ts`、文案与 `say_words` 1-Strike 接线**

1. `src/egress/rhetoric.ts` 精确判定规则（纯函数、零外部依赖）：
   - 辅助提取纯汉字串 `cjkOf(s)`（`[\u4e00-\u9fff]+` 拼接）；
   - `quoted_echo`：匹配成对引号 `/“([^”]{1,16})”|「([^」]{1,16})」/gu`。若提供了非空 `peerTexts`：引号内 `cjkOf(inner)` 长度 `>= 2` 且作为子串出现在任一 `cjkOf(peer)` 中即命中；若未提供 `peerTexts`（如纯出站日志离线扫描）：引号内 `1..10` 字且同一句含评委/指点特征（`这` / `倒挺` / `看来` / `听着` / `念到` / `都出来了` / `算什么`）即命中。
   - `demonstrative_judge`：同一句同时命中指点结构 `/这(?:个|张|波|句|套|点|种|趟|桌|手|嘴|话|事|活|招|味|胆子|操作|节奏|场面|架势|状态|配置|效率|脑回路|心理|职业|格局|排面|标签|证书|技能|自我安慰|反驳|声)/u` 与二段评委词 `/(?:倒挺|倒是|看来|合着|敢情|怪不得|难怪|不愧是|属实|硬是|愣是|怕不是|算是[\u4e00-\u9fff]{1,6}了|反倒)/u`。
   - `forced_simile`：收窄为明确喻体/夸张结构，命中 `/(?:这[\u4e00-\u9fff]{1,6}比[\u4e00-\u9fffA-Za-z0-9]{1,10}还|都要被?[\u4e00-\u9fff]{1,5}了|快赶上[\u4e00-\u9fff]{2,8}了|活像个?[\u4e00-\u9fff]{2,8}|[\u4e00-\u9fff]{1,4}成个寂寞|了个寂寞)/u`（不匹配普通比较如 `今天比昨天还冷`、`比他高一点`）。
   - `prefix_parrot`：仅当 `peerTexts` 非空且 `countSpeakSegments(text) >= 2` 时检查——取 `splitSpeakSegments(text)[0]` 的 `cjk0 = cjkOf(seg0)`（须 `cjk0.length >= 4`），若 `peerTexts` 中存在某条 `cjkPeer = cjkOf(peer)`（`cjkPeer.length >= 4`）与 `cjk0` 存在长度 `>= 4` 的连续公共汉字子串（复用 `longestCommonSubstring(cjk0, cjkPeer, 4)`）则命中。
   - 检测优先级固定：`quoted_echo` → `demonstrative_judge` → `forced_simile` → `prefix_parrot`。
   - `isParrotingExample(text, forbidBubbles)`：对每个 `bubble`：① 去空白与标点小写化后若非空且 `norm(text) === norm(bubble)` 返回 `true`；② 若 `cjkOf(bubble).length >= 6` 且 `longestCommonSubstring(cjkOf(text), cjkOf(bubble), 6) >= 6` 返回 `true`。
2. `prompt/messages.md` 新增 5 条**零阿拉伯数字**软门禁回执文案：
   - `style_gate_example_parrot: 不要照抄参考例句的原词，顺着眼前群友刚才的话用同款语气自己重新说一句`
   - `style_gate_micro: 这一拍只需脱口回半句轻短反应：把逗号和后面的解释删掉，只留最前面那一小句重发`
   - `style_gate_split_burst: 这一拍请像平时发聊天消息那样拆成两条短气泡分开发：把刚才这句话从停顿处拆开，连续调用两次 say_words 发出，单条里别塞长串逗号`
   - `style_gate_tight_length: 近期长句偏密，这一拍把后半句修饰和总结收掉，只留最核心的一小句干脆重发`
   - `style_gate_rhetoric: 这一拍别用引号拎对方原词，也别做比喻或场外总结点评，直接顺着话头说你自己的平实第一反应`
3. `src/egress/style-envelope.ts`：`renderStyleGateRejection` 用显式 `switch (code)` 逐分支字面量读取 `messages["style_gate_..."]`（确保 `referencedMessageKeys` 100% 识别）。
4. `src/tools/types.ts`、`src/tools/say-shared.ts` 与 `src/tools/say_words/tool.ts`：
   - `ToolPackageDeps` 新增可选只读观测回调 `onStyleGateRejected?: (event: { readonly round: unknown; readonly code: StyleGateCode; readonly text: string }) => void`（供离线回放 `style-replay.ts` 采集软门禁拦截→重试轨迹，生产不传即零开销）；
   - 在 `saidIn` 旁维护同生命周期的 `styleStrikesIn = new Map<string, { round: unknown; struck: boolean }>()`，导出 `hasSpokenInRound` 与 `tryConsumeStyleStrike`；`say_words/tool.ts` 在 `validateOutbound` 通过后、链接白名单与 `chargeSayRound` 之前，当 `isFreeSpeakRound(trigger, chatKey) && trigger?.styleEnvelope !== undefined` 时跑 `validateStyleEnvelope`，若命中且 `tryConsumeStyleStrike(String(api.conversationId), round)` 为真，先调用 `deps.onStyleGateRejected?.({ round, code: gateCode, text })`（异常隔离）再 `throw new Error(renderStyleGateRejection(gateCode, deps.prompts.messages))`。

- [ ] **Step 4: 运行测试确认绿灯**

Run: `node --test test/style-envelope.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS（含 `messages.md` 死文案守卫全部通过）。

- [ ] **Step 5: Commit**

```bash
git1 add src/egress/rhetoric.ts src/egress/style-envelope.ts prompt/messages.md src/tools/types.ts src/tools/say-shared.ts src/tools/say_words/tool.ts test/style-envelope.test.ts
git1 commit -m "feat(egress): 增加鱼八股特征检测与 say_words 单次软门禁包络"
```

---

### Task 3: 零数字机械调度闭环（裁判动态拔 `move.enum` + 欠账档位脉冲 + 对口原声抽样）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `prompt/messages.md`
- Modify: `src/engage-policy/types.ts`
- Modify: `src/engage-policy/social-state.ts`
- Modify: `src/engage-policy/style-drift.ts`
- Modify: `src/engage-policy/planner-agent.ts`
- Modify: `src/engage-policy/index.ts`
- Modify: `src/app/runtime.ts`
- Modify: `src/app/rounds.ts`
- Test: `test/engage-profile.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Consumes: `PersonaVoiceMatrix`, `VoiceLengthTier`, `pickVoiceExamples`, `personaExamplesOf` (`Task 1`); `detectFishEightLegged`, `BeatEgressEnvelope` (`Task 2`).
- Produces from `src/engage-policy/style-drift.ts`:
  - `computeAllowedPlannerMoves(samples: readonly StyleSample[], recentMoves: readonly EngageReplyMove[] | undefined, profile: PersonaStyleProfile | undefined): readonly EngageReplyMove[]`
  - `interface BeatStylePlan { readonly tier: VoiceLengthTier; readonly envelope?: BeatEgressEnvelope; readonly guidanceLines: readonly string[]; readonly pickedRawExamples: readonly string[] }`
  - `scheduleBeatStylePlan(input: { readonly samples: readonly StyleSample[]; readonly roundSpokeCounts?: readonly number[]; readonly profile: PersonaStyleProfile | undefined; readonly move: EngageReplyMove | undefined; readonly matrix?: PersonaVoiceMatrix; readonly recentUsedExamples?: ReadonlySet<string>; readonly peerTexts?: readonly string[]; readonly messages: GuidanceMessages }): BeatStylePlan`
  - `renderPlannerDriftNotes(...)` 恒返回 `[]`（不再向裁判注入任何数字/百分比文本）。
- Produces on `EngagePlannerOptions` (`src/engage-policy/planner-agent.ts`):
  - `readonly allowedMoves?: readonly EngageReplyMove[]`
  - `validateEngageDecision(args: unknown, knownMsgIds: ReadonlySet<string>, allowedMoves?: readonly EngageReplyMove[]): EngageDecisionValidation`
- Produces on `EngagePolicyDeps` (`src/engage-policy/index.ts`):
  - `readonly personaExamplesOf?: (chatKey: string) => PersonaVoiceMatrix | undefined | Promise<PersonaVoiceMatrix | undefined>`
- Produces on `EngagePolicyDecision` (`src/engage-policy/types.ts`):
  - `readonly scheduledSlot?: VoiceLengthTier`
  - `readonly allowedMoves?: readonly EngageReplyMove[]`
  - `readonly styleEnvelope?: BeatEgressEnvelope`

- [ ] **Step 1: 在 `test/engage-profile.test.ts` 编写失败单测**

1. **零数字泄漏断言与既有 drift 测试迁移**：
   - 零数字断言精确限定到 `engage_policy_move_*`、`engage_policy_slot_*`、`engage_policy_examples_line`、`engage_policy_drift_*` 与 `style_gate_*`（**显式排除**合法含 `200 字` 的 `engage_policy_watched_voice` / `engage_policy_master_voice` 以及客观场感计数模板），断言不含阿拉伯数字、`%` 或 `{{targetP50}}`；`renderPlannerDriftNotes` 恒返回 `[]`。
   - 同步迁移 `test/engage-profile.test.ts` 中断言旧数字 drift 语义的既有测试（`501–521`、`524–557`、`656–685`、`1269` 等）：改为断言 `renderPlannerDriftNotes` 恒空、`engage_policy_drift_length` / `engage_policy_drift_short` 不再含 `{{targetP50}}` 与阿拉伯数字。
2. **`computeAllowedPlannerMoves` 与 `runEngagePlanner` 动态 `enum` 单测**（含 Review Focus #4 与省略 `move` 防绕过）：
   - `profile.moves.riff === 0` 时首拍起即剔除 `"riff"`；
   - 滑窗内 `riff` 占比已达 `profile.moves.riff + 0.05`（样本 ≥2）或上一拍刚用过 `riff` 且 `actualRiff >= profile.moves.riff` 时，本拍 `allowedMoves` 不含 `"riff"`；
   - 极端情况下 4 个非 `answer` 动作滑窗占比全部超标但配置目标不全为 0 时，`allowedMoves` 仍保留 `"answer"` + 1 个 `target - actual` 最大的常规动作；
   - `runEngagePlanner` 传 `allowedMoves: ["ask", "chime", "answer"]` 时：① 发给模型的 `tool.parameters.properties.move.enum` 精确等于 `["ask", "chime", "answer"]`；② `loadEngagePlannerBundle()` 再次加载的原 `tool.parameters` 仍保持完整 5 枚举未被污染；③ 覆盖三类错误：**省略 `move`（当 `action === "reply"` 且传入受限 `allowedMoves` 时回落确定性首选 `allowedMoves[0]` 或校验拒回要求补填，防止裁判省略 `move` 绕过配额） / 被裁剪 `move: "riff"` / 非法 `move: "foo"`**，第 1 步收到 `isError: true`，第 2 步改交 `move: "ask"` 成功收敛。
3. **`scheduleBeatStylePlan` 欠账单调性与例句轮换单测**：
   - `move === "answer"` 时返回 `tier: "warm"`：不设任何长度/段数/修辞压缩限制，但**若当拍注入了 `warm · answer` 例句，则仍产出仅含 `{ tier: "warm", forbidBubbles }` 的极简 `envelope`**（确保 `answer` 例句同样受防照抄保护，无矛盾！）；无例句时 `envelope: undefined`；
   - 配置 `shortRatio: 0.30` 时：空窗口/欠账为正时在 `react / chime / ask` 拍选出 `tier: "micro"`，产出 `envelope: { tier: "micro", maxSegments: 1, maxChars: 10, ... }`；补入足够短句样本使 `actualShortRatio >= 0.30` 后自动退回 `single`；
   - 配置 `multiMsgRatio: 0.45` 且欠账高于 `short` 时选出 `tier: "burst"`，产出 `splitBurstMinChars: Math.max(12, Math.round(profile.lengthP50 * 0.75))`；
   - 配置 `rhetoricRatio: 0.15` 且滑窗内带 `rhetoric: true` 样本占比 `>= 0.15` 时，`envelope.blockRhetoric === true`；未超预算时 `blockRhetoric` 为 `false`；
   - 连续 4 拍抽样同一 `(tier, move)` 时，中间件每群大小 `8` 的已用例句去重环保证优先轮换未用过的例句，并将当拍选中例句气泡写入 `envelope.forbidBubbles`；**且每条示例经与 `renderPlannerGuidance` 同一截断长度（单条独立成行或总长 ≤ `PLANNER_EXTRA_LINE_MAX`）处理，保证模型所见与 `forbidBubbles` 一致**。
4. **端到端 `gateShardBeat → submitShardRound → triggerOf.set → say_words` 集成测试**：
   - 扩展 `SubmitRoundInput.trigger`（`src/app/rounds.ts:165-175`）与 `triggerOf.set` 白名单拷贝（`src/app/rounds.ts:592-601`）以真实透传 `styleEnvelope`；
   - 并且在 `gateShardBeat` 合并 `skippedBacklog` 得到完整 `fresh` 后，将 `fresh.map(m => m.text)` 合并补齐进 `policyStyleEnvelope.peerTexts`（避免跳拍 backlog 里的旧消息在 `quoted_echo` / `prefix_parrot` 漏检）；
   - 单测验证真实 `submitShardRound` 写入 `triggerOf` 后 `say_words` 能读到完整 `styleEnvelope` 并触发 1-strike 拦截。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL（`computeAllowedPlannerMoves` / `scheduleBeatStylePlan` 未定义，旧 `renderPlannerDriftNotes` 仍吐数字文案）。

- [ ] **Step 3: 实现零数字文案、裁判枚举裁剪、欠账档位调度器与宿主接线**

1. 修改 `prompt/messages.md`：
   - 将既有 `engage_policy_drift_length` 改为零数字定性文案：`近期常规闲聊偏长，这次把修饰和铺垫收掉，顺口只留最核心的一小句（有明显停顿或补刀时拆成两条短消息连发）。`
   - 将既有 `engage_policy_drift_short` 改为零数字定性文案：`最近缺少脱口短反应；这拍只回半句轻短直觉反应就停，不打逗号不展开解释。`
   - 新增档位与原声参考模板（显式在 `style-drift.ts` 以 `messages["..."]` 引用）：
     - `engage_policy_slot_micro: 本拍节奏档位：只脱口回半句轻短反应就停，不打逗号分段、不展开解释。`
     - `engage_policy_slot_burst: 本拍节奏档位：像平时聊天那样从停顿处拆成两条短气泡分开发（连续调用两次 say_words），别用逗号挤在一条长句里。`
     - `engage_policy_slot_rhetoric_plain: 本拍表达收敛：别用引号拎对方原词，也别造比喻或做场外总结点评，直接平实接话。`
     - `engage_policy_examples_line: 语感分量参照你平时的：{{examples}}（只取语气温度与呼吸长短，严禁照抄例句原词）`
2. 修改 `src/engage-policy/types.ts` 与 `src/engage-policy/social-state.ts`：
   - `BotRoundEvent` 可选携带 `peerTexts?: readonly string[]`；`styleSampleOf(event)` 对该轮**全部 `validTexts`** 逐条跑 `detectFishEightLegged(t, event.peerTexts) !== null`（任一气泡命中即记 `rhetoric: true`，与出口门禁口径一致；为 `false` 时省略属性保既有测试快照干净！）。
3. 修改 `src/engage-policy/style-drift.ts`：实现 `computeAllowedPlannerMoves` 与 `scheduleBeatStylePlan`（所有 `engage_policy_slot_*` 与 `engage_policy_examples_line` 均用**显式字面量 `messages["..."]`** 引用，满足死文案守卫；每条 `warm` 长示例单独成行避免撞 `PLANNER_EXTRA_LINE_MAX = 120` 截断；总尾注风格行封顶 `3` 行）。
4. 修改 `src/engage-policy/planner-agent.ts`：`runEngagePlanner` 若收到 `options.allowedMoves`（长度 < 5），克隆 `parameters` 及 `properties.move` 并覆写 `enum: [...options.allowedMoves]`；`validateEngageDecision` 第三参校验 `allowedMoves`（当 `action === "reply"` 且传入受限 `allowedMoves` 时，若裁判省略 `move` 则返回 `isError: true` 要求从 `allowedMoves` 中显式选一个，彻底堵死省略 `move` 绕过配额）。
5. 修改 `src/engage-policy/index.ts`、`src/app/runtime.ts`、`src/app/rounds.ts`：
   - `runtime.ts` 为 `createEngagePolicyMiddleware` 注入 `personaExamplesOf: async (chatKey) => personaExamplesOf(state.getFish().prompts, (await sessions.personaOfChatKey(chatKey)).effective)`；
   - `index.ts` 维护 `recentExamplesByChat = new Map<string, string[]>()`（每群上限 `8` 条 FIFO），`evaluate` 调 `computeAllowedPlannerMoves` 喂给 `runEngagePlanner`，放行后调 `scheduleBeatStylePlan`（传入 `peerTexts = input.items.map(m => m.text)`），把 `guidanceLines` 并入 `renderPlannerGuidance` 的 `extraLines`，并在返回 `EngagePolicyDecision` 上挂载 `styleEnvelope`、`scheduledSlot`、`allowedMoves`；
   - `rounds.ts`：**必须同步扩展 `SubmitRoundInput.trigger`（`src/app/rounds.ts:165-175`）与 `triggerOf.set` 白名单拷贝（`src/app/rounds.ts:592-601`）**透传 `styleEnvelope`；在 `gateShardBeat` 合并 `skippedBacklog` 得到 `fresh` 后，用 `fresh.map(m => m.text)` 覆盖/补齐 `policyStyleEnvelope.peerTexts`，并在轮结束 `engagePolicy.onRoundFinished` 回传同一份 `peerTexts`。

- [ ] **Step 4: 运行测试确认绿灯**

Run: `node --test test/engage-profile.test.ts test/style-envelope.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add prompt/messages.md src/engage-policy/types.ts src/engage-policy/social-state.ts src/engage-policy/style-drift.ts src/engage-policy/planner-agent.ts src/engage-policy/index.ts src/app/runtime.ts src/app/rounds.ts test/engage-profile.test.ts
git1 commit -m "feat(engage-policy): 落地裁判动态枚举配额、欠账档位脉冲与对口原声注入"
```

---

### Task 4: 离线回放与红绿灯评测升级（`style:eval` & `style:replay`）

**Depends on:** `Task 2`, `Task 3`

**Files:**
- Modify: `scripts/style-eval.ts`
- Modify: `scripts/style-replay.ts`
- Test: `test/engage-profile.test.ts`

**Interfaces:**
- Consumes: `detectFishEightLegged`, `FISH_RHETORIC_KINDS`, `FishRhetoricKind` (`src/egress/rhetoric.ts`); `personaExamplesOf` (`src/prompt/index.ts`); `EngagePolicyDecision.styleEnvelope` / `scheduledSlot` / `allowedMoves` (`src/engage-policy/types.ts`).
- Produces on `StyleEvalGroup` (`scripts/style-eval.ts`):
  - `readonly commaRatio: StyleMetric`（含 `，` 或 `,` 的样本占比，纯观测 `light: "none"`）
  - `readonly rhetoric: StyleMetric`（`detectFishEightLegged` 命中占比：当 `profile?.rhetoricRatio !== undefined` 时用单向上限 `ratioMetric(actual, profile.rhetoricRatio, 0.1, 0.2)` 计灯，否则 `light: "none"` 纯观测）
  - `readonly rhetoricBreakdown: Readonly<Record<FishRhetoricKind, number>>`（四子项各自命中条数）

- [ ] **Step 1: 在 `test/engage-profile.test.ts` 编写失败单测**

1. `evaluateStyleLogs` 线上日志归因测试：构造临时 `chatlog` + `planner-log`（含 4 拍 `done` 非 `answer` 的 `decision` + `outcome`，其中 2 拍 `spokeCount: 2`、2 拍 `spokeCount: 1`），对声明了 `multi_msg_ratio: 0.50` 的人格运行 `evaluateStyleLogs`，断言 `report.groups[0].multiMsgRatio` 真实算出 `{ actual: 0.5, target: 0.5, burstMean: 1.5 }`（修复此前漏传 `roundSpokeCounts` 的缺陷）。
2. `evaluateStyleGroup` 鱼八股与计灯汇总测试：
   - 样本含 `"“三季”都出来了，看来这张嘴该收着点"`、`"这胆子比养龟还大"` 与平实短句时，精确统计 `commaRatio.actual`、`rhetoric.actual` 与 `rhetoricBreakdown` 四子项计数；
   - 当 `profile.rhetoricRatio = 0.15` 时：`actual = 0.10` 为 `green`（单向不罚更平实）、`actual = 0.22` 为 `yellow`、`actual = 0.40` 为 `red`；当未声明 `rhetoricRatio` 时 `rhetoric.light === "none"` 且报表仍输出观测值；
   - `styleEvalLightSummary` 把已声明的 `shortRatio`、`multiMsgRatio`、`rhetoric` 的红黄绿灯一并计入总数。
3. `style:replay --dry-run` CLI 冒烟：对带 `rhetoric_ratio` / `examples.md` 的人格输出扩展目标摘要且零报错退出。

- [ ] **Step 2: 运行单测确认红灯**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL（`evaluateStyleLogs` 未返回 `multiMsgRatio`，`StyleEvalGroup` 无 `commaRatio` / `rhetoric`）。

- [ ] **Step 3: 修改 `scripts/style-eval.ts` 与 `scripts/style-replay.ts`**

1. `scripts/style-eval.ts`：
   - `BeatAttribution` 扩展保存 `peerTexts: readonly string[]`（取自 `PlannerDecisionRecord.items` 的清洗文本）与 `spokeCount: number`；
   - `buildStyleSamples` 将归因拍的 `peerTexts` 附在 `StyleEvalSample.peerTexts` 上，使 `evaluateStyleGroup` 调用 `detectFishEightLegged(s.text, s.peerTexts)` 能精确识别上下文 `quoted_echo` 与 `prefix_parrot`（无归因拍时 `peerTexts` 为 `undefined`，自动走离线无上下文规则）；
   - `evaluateStyleLogs` 从该群非 `answer` 的 `BeatAttribution` 按时间序提取 `roundSpokeCounts` 传给 `evaluateStyleGroup`；
   - `renderStyleEvalReport` 新增 `逗号占比` 行与 `评委修辞占比` 行（若有命中，行尾括注非零子项如 `引号2/指点1/比喻1/复读0`）；
   - `styleEvalLightSummary` 纳入 `shortRatio`、`multiMsgRatio`（经 `lightOfRatio`）与 `g.rhetoric` 的有效灯。
2. `scripts/style-replay.ts`：
   - `createEngagePolicyMiddleware` 补传 `personaExamplesOf: () => personaExamplesOf(fish.prompts, args.persona)`；
   - `currentTrigger` 携带 `styleEnvelope`（并用合并 `backlog` 后的完整 `items.map(m => m.text)` 补齐 `peerTexts`），`triggerOf` 原样透传给 `say_words`，让离线回放真实执行 1-strike 软门禁；
   - 在 `openFish` 传入 `onStyleGateRejected: (ev) => roundCollector.onStyleGateRejected(ev)`，由 `roundCollector` 记录本拍软门禁拦截码与原句；
   - `engagePolicy.onRoundFinished` 补传 `peerTexts: items.map(m => m.text)`；
   - 每拍控制台与 `--out` Markdown 报告记录 `slot=${decision.scheduledSlot ?? "—"}`、`allowedMoves`（若发生裁剪）与 `gateRetry=${code}`（若发生 1-strike 自纠），方便后续单人格微调时逐拍复盘执行器点火情况。

- [ ] **Step 4: 运行测试确认绿灯**

Run: `node --test test/engage-profile.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add scripts/style-eval.ts scripts/style-replay.ts test/engage-profile.test.ts
git1 commit -m "feat(eval): 升级风格评测与离线回放的鱼八股诊断及多条率归因"
```

---

### Task 5: `persona-crafting` Skill 规范与参考文档同步升级及全量门禁验收

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`

**Files:**
- Modify: `.agents/skills/persona-crafting/SKILL.md`
- Modify: `.agents/skills/persona-crafting/references/quant-spec-and-replay.md`
- Modify: `.agents/skills/persona-crafting/references/yugang-runtime.md`

**Interfaces:**
- Consumes: Tasks 1–4 落地的完整资产格式、量化键规格、三执行器机制与 CLI 报表字段。
- Produces: 自洽、可直接指导后续单人格实战微调的 `persona-crafting` Skill 文档体系。

- [ ] **Step 1: 更新 `.agents/skills/persona-crafting/SKILL.md`**

1. **核心资产结构**升级为 **6 文件分层**：新增 `examples.md`（推荐，`4 档长度气泡形态 [micro / single / burst / warm] × 5 种互动动作 [react / ask / chime / riff / answer]` 角色原声矩阵，按拍对口抽样 ≤2 句进当轮尾注，绝不进 `persona.md` 静态 system prompt）。
2. 新增 **「去 AI 味三层正交原则（防坍缩为低质群友）」** 小节：明确区分「群友底噪（9 字均值/草/绷/6，绝不模仿）」、「角色教养与个性（专属词汇温度、原声短反应与篇幅基线，靠 `examples.md` 与 `signature_tokens` 保护放大）」、「跨人格通用鱼八股病灶（双引号拎原词、`这+名词`评委指点、强行造比喻收尾、句首复读点评、单条三逗号塞满，靠预算与机械包络切除）」。
3. **阶段三 & 执行器原理**：更新为 `9 必填 + 3 正交可选键`（新增 `rhetoric_ratio` 单向上限预算），明确写入**「数字只进宿主代码与评测器，绝不进任何 LLM」**及三大确定性执行动作（裁判 `move.enum` 动态拔按钮、按拍欠账脉冲 + `examples.md` 轮换对口前馈、出口 `1-Strike Fail-Open` 软门禁包络）。
4. **阶段四「症状 → 正向处方速查表」**：补充「字数达标仍满屏微缩鱼八股」「`short_ratio` 拉不上去或一压短就串味成路人」「群友排队 `+1` 复读时机器人在场外做阅读理解破坏队形」三条实证处方。

- [ ] **Step 2: 更新 `references/quant-spec-and-replay.md` 与 `references/yugang-runtime.md`**

1. `references/quant-spec-and-replay.md`：
   - 给出 `examples.md` 最小合法模板与四档字数/`→` 校验契约（`micro: 1..10` 单气泡、`single: 6..28` 单气泡、`burst: 2..3` 段 `→` 各 `1..28`、`warm: 20..120` 单气泡）；
   - 更新 frontmatter 规格（含 `rhetoric_ratio` 单向上限红绿灯：`actual - target <= 0.10` 🟢、`<= 0.20` 🟡、`> 0.20` 🔴）与三段式运行时闭环算法参考。
2. `references/yugang-runtime.md`：
   - 更新第一节仓内模块映射表（`src/prompt/examples.ts`、`src/egress/rhetoric.ts`、`src/egress/style-envelope.ts`、`ALLOWED_PERSONA_FILES` 含 `examples.md`、`RoundTrigger.styleEnvelope` 1-strike 软门禁）；
   - 在第二节补充本次两群 10.3 万条原话簿的鱼八股实证数据锚点（`IQR` 豆腐块效应、禁逗号变夹空格反噬、四子项倍数断层）；
   - 更新第四节 `style:eval` / `style:replay` 输出字段说明。

- [ ] **Step 3: 运行全仓门禁与全量测试套件**

Run:
```bash
npm run prompts
npm run prompt:inspect -- --matrix --all-personas
npm run typecheck
node --test test/prompts.test.ts test/engage-profile.test.ts test/style-envelope.test.ts test/prompt-inspect.test.ts
npm test
```
Expected: 全部命令退出码 `0`，零失败、零死文案、零 system prompt 泄漏。

- [ ] **Step 4: Commit**

```bash
git1 add .agents/skills/persona-crafting/SKILL.md .agents/skills/persona-crafting/references/quant-spec-and-replay.md .agents/skills/persona-crafting/references/yugang-runtime.md
git1 commit -m "docs(persona-crafting): 升级正交量化执行器、二维原声矩阵与去鱼八股规范"
```

---

## Stage ① 独立计划评审记录

- **Reviewer**：`pi-worker heavy`（`Kimi-K3.1-Pro`, `readOnly: true`, taskId `a1c7ad24-8f2c-4fcc-9201-17e4c307aa18`）
- **已全部吸纳并修正的 6 项 Critical + 5 项 Suggestion + 1 项 Minor**：
  1. `SubmitRoundInput.trigger` 与 `triggerOf.set` 白名单拷贝（`src/app/rounds.ts:165-175, 592-601`）同步透传 `styleEnvelope`，明确 `injection` 不走软门禁，并要求端到端集成测试；
  2. `validateEngageDecision` 在 `action === "reply"` 且启用受限 `allowedMoves` 时拒绝省略 `move`，堵死绕过动态 `enum` 漏洞；
  3. `answer` 拍若注入了 `warm · answer` 例句，产出仅含 `{ tier: "warm", forbidBubbles }` 的极简 envelope 以保防照抄一致；
  4. 全部 `engage_policy_slot_*` / `engage_policy_examples_line` 显式字面量引用以通过死文案守卫，零数字断言显式排除合法含 `200 字` 的 `watched_voice` / `master_voice`；
  5. 明确列出 `test/engage-profile.test.ts` 旧数字 drift 断言的同步迁移清单；
  6. `ToolPackageDeps.onStyleGateRejected` 观测回调接入 `scripts/style-replay.ts` 真实采集软门禁 `rejected → retry → sent` 轨迹；
  7. 同步采纳 5 项 Suggestion（长示例独立成行防 120 字截断、`fresh` 合并 backlog 后刷新 `peerTexts`、收窄 `forced_simile` 防误杀“比昨天还冷”、`styleSampleOf` 扫描整轮全部 `validTexts`、补同 round 并发与跨 round 重置 1-strike 边界测试）及 1 项 Minor（`14 字 > 12`）。
- **未决项**：无。
