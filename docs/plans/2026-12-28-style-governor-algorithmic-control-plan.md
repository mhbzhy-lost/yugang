# 群聊 Speaker 算法级输出形态纠偏（Style Governor）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为三 Agent 正交架构下的持久化多模态群聊 Speaker 补齐一套零 LLM 开销、零 system prompt 污染的确定性算法纠偏闭环，对「极短/短/中/长四档字数分布」「单条 vs 拆多条气泡」「口癖词冷却与频控」进行滑动窗口实时纠偏。

**Architecture:** 利用单文件人格书 `prompt/personas/<名>.md` 的 YAML frontmatter 承载机器可读目标参数（`length_weights` / `multi_msg_rate` / `signature_tokens` / `signature_max_rate`，加载时剥离绝不进模型），正文保持零数字与极短/短/中/长四档示例锚定腔调。宿主新增纯函数模块 `src/app/style-governor.ts`，按群维护最近 N=12 拍实际 `say_words` 出站滑动窗口，基于欠账加权抽签（Deficit-Weighted Sampling）、连续偏长熔断与口癖冷却算法，每拍仅在 `<system-reminder kind="round">` 中追加 1 行极短可执行形态指令（换页时 `stripHostRecallTail` 自动剥离），且对 `@` 复杂问答与 `subagent_result` 工具回注轮自动豁免长度压制。

**Tech Stack:** TypeScript (ESM, `node:test`), `src/prompt/index.ts` frontmatter parser, `prompt/messages/round-input.jsonc`, `src/qq/round-input.ts` (`finalizeRoundText`), `src/app/rounds.ts`, `src/compact.ts` (`stripHostRecallTail`).

**Spec:** 本计划承接 [2026-12-28-thin-router-multimodal-speaker-plan.md](file:///Users/leshi.zhy/yugang/docs/plans/2026-12-28-thin-router-multimodal-speaker-plan.md) 落地后的三 Agent 架构（`agents/group-router/system.md` + `agents/speaker/system.md` + `agents/worker/system.md` + 10 份单文件 `prompt/personas/*.md`），并吸取历史「静态正文写百分比 LLM 不敏感」与「每拍重型语气阻尼抹平人格味」的双重教训。

## Global Constraints

1. **正文零统计数字**：10 份 `prompt/personas/*.md` 正文严禁出现百分比、P50、字数配比等统计指标，仅保留人设描述与「极短 / 短句 / 中句 / 较长句」四档示例。
2. **零 system prompt 污染与前缀缓存零漂移**：量化目标参数全部放在 `prompt/personas/<名>.md` 的 YAML frontmatter 中，`parsePersonaBook` 剥离后绝不进入 `body` 与 system prompt。
3. **仅控形态不压人格**：纠偏指令仅包含单拍形态（目标字数档、单条/拆条、具体过热口癖避用词），严禁输出压制情绪、压制人设或说教型元文案；全部模型可见文案托管于 `prompt/messages/round-input.jsonc`（通过 `test/no-embedded-prompts.test.ts` AST 门禁）。
4. **复杂问答与工具回注长度豁免**：当拍为 `subagent_result` 回注轮，或被 `@` 且群友输入为复杂/技术提问（去 URL 后 ≥35 字或命中解释/排障/对比/代码类关键词）时，必须豁免长度与条数压制，仅保留口癖冷却。
5. **换页零残留**：纠偏行通过 `finalizeRoundText` 封装在 `<system-reminder kind="round">` 内，换页时由 `stripHostRecallTail` 整块剥离，不污染 `handoff` 摘要与长期记忆抽取。
6. **分群隔离与单写进程安全**：滑动窗口按 `chatKey` 独立隔离（纯内存状态，不写 `fish.db`），切人格后支持按新目标立即重新评估或重置窗口。
7. **LOC 棘轮守卫**：核心算法全部收敛在新建的 `src/app/style-governor.ts`（≤220 行），`src/app/rounds.ts` 仅新增 ≤25 行接线代码（严守 `spec/architecture.json` 行数棘轮）。

## Review Focus

1. **URL 撑长误判**：群友分享链接或 Speaker 回复带长 URL（如 `https://www.bilibili.com/video/BV...`）时，`effectiveCharLength` 必须先剥除 URL 再按码点计长，避免被误判为 `long` 档导致下一拍错误压短（Pinned to Task 2）。
2. **连续长篇大论漂移**：模型若连续 2 拍都输出 `long`（>30 字），即使窗口内仍有少量 `long` 权重余量，下一非豁免拍也必须硬性拉回 `tiny` 或 `short` 档，打断越说越长的正反馈（Pinned to Task 2）。
3. **口癖词连续复读与跨群串窗**：同一口癖词在上一拍刚使用过即触发下一拍冷却；群 A 触发的口癖冷却或长句统计绝不得泄漏到群 B（Pinned to Task 2）。
4. **`@` 复杂技术提问与 `subagent_result` 误压短**：`@鱼 为什么这个并发锁会死锁？` 或 `read_link` / Worker 回注轮绝不得下发「极短应答 5字以内」或「单条气泡」，仅保留过热口癖避用（Pinned to Task 2 & Task 3）。
5. **切换人格与旧 frontmatter 兼容性**：切换人格时（如 凯尔希 → 鲸鱼娘），新目标立即生效且历史窗口按新 `signatureTokens` 匹配不崩溃；未写风格 frontmatter 的自定义/测试人格平滑回退 `undefined`（零纠偏、零报错）（Pinned to Task 1 & Task 2）。

---

## File Structure

| File | Action | Responsibility |
| --- | --- | --- |
| `prompt/personas/*.md` (10 files) | Modify | 在 YAML frontmatter 补充 `length_weights` / `multi_msg_rate` / `signature_tokens` / `signature_max_rate`（沿用历史 10 份校准基线），正文零改动 |
| `src/prompt/index.ts` | Modify | 新增 `PersonaStyleTarget` 类型、`parseStyleTarget` 校验解析器与 `styleTargetOfPersona(prompts, name)`，挂在 `PersonaBook.styleTarget` 与 `PromptSet.defaultStyleTarget` |
| `prompt/messages/round-input.jsonc` | Modify | 新增 `style_governor` 组 8 条极短纠偏文案模板（无括号、无方括号，满足 `prompt-guard` 守卫） |
| `src/app/style-governor.ts` | Create | 纯确定性算法纠偏内核：码点去 URL 计长、四档分类、欠账加权抽签、2 连长熔断、气泡条数纠偏、口癖冷却、复杂问答豁免 |
| `src/qq/round-input.ts` | Modify | `FinalizeRoundTextOptions` 新增可选 `styleHint?: string`，拼入 `<system-reminder kind="round">` |
| `src/app/rounds.ts` | Modify | 实例化 `createGroupStyleGovernor()`，群聊非 worker 轮注入 `styleHint`，轮末 `spokenTexts.length > 0` 时回调 `observe`；切人格时调用 `reset(chatKey)` |
| `test/style-governor.test.ts` | Create | 覆盖全部 5 项 Review Focus、10 人格 frontmatter 解析、欠账收敛统计验证、豁免判定与换页剥离闭环 |

---

### Task 1: 人格单文件 Frontmatter 目标参数与解析校验

**Depends on:** `none`

**Files:**
- Modify: `prompt/personas/{默认,爱莉希雅,凯尔希,昔涟,鲸鱼娘,长征机,claude,gemini,grok,qwen}.md`
- Modify: `src/prompt/index.ts`
- Test: `test/style-governor.test.ts`

**Interfaces:**
- Produces in `src/prompt/index.ts`:
  - `export interface PersonaStyleTarget { readonly lengthWeights: readonly [number, number, number, number]; readonly multiMsgRate: number; readonly signatureTokens: readonly string[]; readonly signatureMaxRate: number; }`
  - `PersonaBook.styleTarget?: PersonaStyleTarget`
  - `PromptSet.defaultStyleTarget?: PersonaStyleTarget`
  - `export function styleTargetOfPersona(prompts: PromptSet, personaName: string): PersonaStyleTarget | undefined`

**Target Parameter Baseline (copied verbatim from historical calibrated profiles):**

| 人格 | `length_weights` (`tiny,short,medium,long`) | `multi_msg_rate` | `signature_tokens` | `signature_max_rate` |
| --- | --- | --- | --- | --- |
| 默认 | `0.08, 0.32, 0.45, 0.15` | `0.25` | `本鱼` | `0.15` |
| 爱莉希雅 | `0.06, 0.22, 0.50, 0.22` | `0.22` | `♪, ～, 哎呀, 哦, 对不对, 不是吗, 嗯哼, 好啦` | `0.28` |
| 凯尔希 | `0.08, 0.25, 0.37, 0.30` | `0.10` | *(空)* | `0.00` |
| 昔涟 | `0.07, 0.28, 0.43, 0.22` | `0.22` | `♪, 人家, 伙伴, 嘻, 锵锵, 呀` | `0.22` |
| 鲸鱼娘 | `0.08, 0.32, 0.45, 0.15` | `0.25` | `哼, 本鱼, 才不是` | `0.30` |
| 长征机 | `0.07, 0.28, 0.45, 0.20` | `0.22` | `征酱, 涉密` | `0.15` |
| claude | `0.06, 0.25, 0.47, 0.22` | `0.20` | *(空)* | `0.00` |
| gemini | `0.07, 0.25, 0.48, 0.20` | `0.20` | `～, 喵, 诶, 嘿嘿, 哼哼` | `0.25` |
| grok | `0.08, 0.32, 0.42, 0.18` | `0.25` | `卧槽, 妈的, 草, 老娘, 本小姐` | `0.28` |
| qwen | `0.07, 0.25, 0.43, 0.25` | `0.22` | `本小姐, 小千千, 呀, 哟` | `0.25` |

- [ ] **Step 1: Write failing tests in `test/style-governor.test.ts`**
  - Verify all 10 personas expose normalized `styleTarget` (`sum === 1`, `0 <= multiMsgRate <= 1`, `0 <= signatureMaxRate <= 1`).
  - Verify `body` contains zero frontmatter keys (`length_weights|multi_msg_rate|signature_max_rate`).
  - Verify custom persona without style frontmatter parses cleanly with `styleTarget === undefined` and malformed `length_weights` / out-of-range rates throw fail-fast errors.
- [ ] **Step 2: Run `node --test test/style-governor.test.ts` and confirm FAIL**
- [ ] **Step 3: Implement `PersonaStyleTarget`, `parseStyleTarget`, `styleTargetOfPersona` in `src/prompt/index.ts` and add frontmatter blocks to all 10 `prompt/personas/*.md`**
- [ ] **Step 4: Run `npm run typecheck && npm run prompts && node --test test/style-governor.test.ts test/prompts.test.ts` and confirm PASS (verify system prompt token counts in `npm run prompt:inspect -- --matrix --all-personas` change by exactly 0 tokens)**
- [ ] **Step 5: Commit Task 1** (`feat(prompt): 为单文件人格补充frontmatter算法纠偏目标参数`)

---

### Task 2: 确定性滑动窗口算法纠偏内核 (`src/app/style-governor.ts`)

**Depends on:** `Task 1`

**Files:**
- Modify: `prompt/messages/round-input.jsonc`
- Create: `src/app/style-governor.ts`
- Test: `test/style-governor.test.ts`

**Interfaces:**
- Consumes: `PersonaStyleTarget`, `renderPromptMessage`, `requireMessage` from `../prompt/index.ts`
- Produces in `src/app/style-governor.ts`:
  - `export type LengthBucket = "tiny" | "short" | "medium" | "long"`
  - `export function effectiveCharLength(text: string): number`
  - `export function classifyLengthBucket(text: string): LengthBucket` (`<=5` tiny, `<=15` short, `<=30` medium, `>30` long)
  - `export function shouldExemptStyleLength(input: { isSubagentResult?: boolean; mentionsBot?: boolean; peerTexts?: readonly string[] }): boolean`
  - `export function createGroupStyleGovernor(options?: { windowSize?: number; random?: () => number }): GroupStyleGovernor` (`observe`, `buildDirective`, `reset`)

- [ ] **Step 1: Add `style_governor` message keys to `prompt/messages/round-input.jsonc`**
  - `style_gov_prefix`: `"输出形态纠偏：{{items}}"`
  - `style_len_tiny`: `"极短应答 5字以内"`
  - `style_len_short`: `"短句 6到15字"`
  - `style_len_medium`: `"中句 16到30字"`
  - `style_len_long`: `"可自然展开"`
  - `style_bubbles_single`: `"单条气泡"`
  - `style_bubbles_multi`: `"可拆2条短气泡"`
  - `style_avoid_tokens`: `"避用「{{tokens}}」"`
- [ ] **Step 2: Write failing tests in `test/style-governor.test.ts` covering all 5 Review Focus cases**
  - URL stripping before char count (`effectiveCharLength("看这个 https://example.com/very/long/path") === 3`).
  - 2 consecutive `long` beats force `tiny` or `short` on next non-exempt beat.
  - 200-beat Monte Carlo simulation with seeded PRNG confirms deficit-weighted sampling converges within ±5% of `target.lengthWeights` even when initial window is skewed 100% `long`.
  - Multi-bubble convergence (`lastWasMulti && actualMultiRate > target.multiMsgRate` → `单条气泡`; under-rate & non-tiny → `可拆2条短气泡`).
  - Catchphrase consecutive cooldown (used in immediately preceding beat → avoided next beat) + rolling-rate cooldown (`>= signatureMaxRate`, capped at 4 tokens) + cross-group isolation (`qq:group:1` vs `qq:group:2`).
  - `shouldExemptStyleLength` returns `true` for `subagent_result` and `@` complex questions (`>=35` chars or technical/explanation keywords) while `buildDirective(..., { exemptLength: true })` suppresses length/bubble cues and preserves catchphrase cooldown.
  - `reset(chatKey)` clears window cleanly on persona switch.
- [ ] **Step 3: Run `node --test test/style-governor.test.ts` and confirm FAIL**
- [ ] **Step 4: Implement `src/app/style-governor.ts` minimally (using direct literal `requireMessage(messages, "style_len_*")` calls so `test/prompts.test.ts` static dead-key scan finds all 8 keys, and zero hardcoded Chinese strings outside RegExp so `test/no-embedded-prompts.test.ts` passes)**
- [ ] **Step 5: Run `npm run typecheck && node --test test/style-governor.test.ts test/prompts.test.ts test/no-embedded-prompts.test.ts` and confirm PASS**
- [ ] **Step 6: Commit Task 2** (`feat(group): 实现滑动窗口四档字数与口癖冷却算法纠偏器`)

---

### Task 3: 接入 `finalizeRoundText` 与 `rounds.ts` 闭环及离线回放验证

**Depends on:** `Task 2`

**Files:**
- Modify: `src/qq/round-input.ts`
- Modify: `src/app/rounds.ts`
- Modify: `prompt/README.md`
- Test: `test/style-governor.test.ts`, `test/compact.test.ts`

**Interfaces:**
- Consumes: `createGroupStyleGovernor`, `shouldExemptStyleLength` from `./style-governor.ts`; `styleTargetOfPersona` from `../prompt/index.ts`
- Produces: `FinalizeRoundTextOptions.styleHint?: string`

- [ ] **Step 1: Write failing round-trip test in `test/style-governor.test.ts`**
  - Verify `finalizeRoundText` embeds `styleHint` inside `<system-reminder kind="round" id="...">`.
  - Verify `stripHostRecallTail` strips the entire `<system-reminder>` block cleanly so zero `输出形态纠偏` leaks into compaction handoff or memory extraction.
- [ ] **Step 2: Run `node --test test/style-governor.test.ts` and confirm FAIL**
- [ ] **Step 3: Add `styleHint?: string` to `FinalizeRoundTextOptions` in `src/qq/round-input.ts`; wire `styleGovernor.buildDirective` (before `finalizeRoundText`), `styleGovernor.observe` (after `spokenTexts.length > 0` on group non-worker rounds), and `styleGovernor.reset(chatKey)` on persona change in `src/app/rounds.ts`; document in `prompt/README.md`**
- [ ] **Step 4: Run full verification gates**
  - `npm run typecheck`
  - `npm run prompts`
  - `npm run prompt:inspect -- --matrix --all-personas` (confirm P0=0, P1=0, 0 token increase in system prompt)
  - `npm test` (0 failures)
  - `node --test test/referee-slots.test.ts` (confirm `slotArchContracts` LOC ratchets and `slotTypecheckRatchet` pass)
- [ ] **Step 5: Commit Task 3** (`feat(group): 接入群聊算法形态纠偏闭环并确保换页零残留`)
- [ ] **Step 6 (Post-implementation live calibration, optional):** 使用 `npm run style:replay`（真实 `qwen3.8-flash` 低思考高温度）对比开启纠偏前后的四档字数分布、拆条率与口癖命中率红绿灯报告，微调 `windowSize` 或 `0.15` 欠账平滑系数。
