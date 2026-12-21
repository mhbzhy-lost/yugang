# 人格长短参差度、多条拆发闭环与 `say_*` 静默熔断 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 为人格量化资产新增 3 个可选分布指标（`short_ratio` / `length_iqr_ratio` / `multi_msg_ratio`）并先在 `gemini` 人格试点闭环控制句子长短起伏与单轮多条拆发，同时将 `say_*` 每轮上限抬升为静默防刷屏硬熔断阀（平时对鱼完全隐藏，除非真撞墙）。

**Architecture:** 分为四块正交且零破坏既有 8 人格的改动：(1) 将 `src/tools/say-shared.ts` 的 `chargeSayRound` / `peekSayRound` 默认上限统一为导出常量 `SAY_ROUND_LIMIT = 6`，并彻底清除所有模型可见文件（`runtime.md` / `scenes/group.md` / `messages.md` / `say_words` / `say_meme` / `say_media`）里残留的「3 次 / 开口额度 / 留出额度」措辞，仅撞墙时触发中性熔断文案 `say_once`；(2) `src/prompt/engage-profile.ts` 在保持 9 个必填键 `ENGAGE_PROFILE_KEYS` 不变的前提下新增 3 个可选键（未声明者输出对象不挂多余属性，其余 8 个人格零改动），仅在 `prompt/personas/gemini/engage.md` 写入首批试点目标值（`0.30` / `0.55` / `0.45`）；(3) `src/engage-policy/social-state.ts` 保持既有单条 `StyleSample` 形态兼容（仅多条拆发时附带可选 `messageChars`，过滤 `[图片]` 与 `[表情包:...]` 占位符），同时新增独立的 `recentRoundSpokeCounts`（保最近 10 轮所有 `ambient && !answer && spokeCount > 0` 轮的 `spokeCount`，不漏计纯图/纯表情包轮）；`src/engage-policy/style-drift.ts` 以 R-7 线性插值分位数在 ≥ 5 条样本上计算 `short_ratio`、`length_iqr_ratio = (p75 - p25) / p50` 与 `multi_msg_ratio`，经 `engage_policy_drift_*` 尾注按需轻推/轻收；(4) 同步修正 `scripts/style-replay.ts` 的轮级 `spokeCount` 采集并扩展 `scripts/style-eval.ts` 可选指标渲染。

**Tech Stack:** TypeScript (Node 26 ESM), `node:test`, `npm run prompts`, `npm test`, `git1` (fallback `git`).

**Spec:** 基于本会话确认的设计决议：句子长短参差度用 `short_ratio`（≤ 10 字）+ `length_iqr_ratio = (p75 - p25) / p50`（R-7 线性插值）；单轮连发分离度用 `multi_msg_ratio`（单轮 `spokeCount >= 2` 占比）；`gemini` 试点值 `0.30 / 0.55 / 0.45`；`say_*` 保留高位硬上限但对鱼零感知，除非真撞墙。

## Global Constraints

- 改代码必跑 `npm test`（含受影响全套），改 prompt 或 `TOOL.md` 必跑 `npm run prompts`（`AGENTS.md` 硬契约）。
- 改 `prompt/runtime.md` 后必须核验 `test/compact.test.ts` 的 `COMPACT_THRESHOLD_TOKENS` 断言；若因删减篇幅引起阈值变化需按实测重标（`prompt/README.md:102`）。
- 模型可见文案禁止写死在 `src/`：全部新增 `engage_policy_drift_*` 模板必须放 `prompt/messages.md`（紧跟既有 `engage_policy_drift_signature` 之后，`test/engage-profile.test.ts:976-984` 守卫顺序与字面量引用），在 `src/` 中以字面量 `messages["<key>"]` 引用，满足 `test/prompts.test.ts:443-496` 死文案守卫，且单行长度远低于 `PLANNER_EXTRA_LINE_MAX = 120` 码点。
- 9 个既有必填键 `ENGAGE_PROFILE_KEYS` 长度与名称不变；未写可选键的 8 个人格解析结果中**不得**出现值为 `undefined` 的可选属性键，保证既有 `assert.deepEqual` 断言零破坏。
- `frontmatter` 原始数字绝不进主鱼 system prompt，也不拼进裁判 `{{engage}}`（`test/engage-profile.test.ts` 与 `test/prompt-inspect.test.ts` 守卫）。
- `prompt/scenes/group.md` 严禁出现禁用词（`planner|裁判|中间件|policy|不必等点名才说话|没话接就安静看着|实在没话接就保持沉默|同等必答|沉默是默认|都不开口|默认只看不说|把握是否开口|可以不理`）。
- 同步更新 `AGENTS.md:30` 与 `prompt/README.md:68` 对出口静默熔断上限的契约描述。
- Git 提交使用 `git1`（不可用回退 `git`），严格遵循 `type(scope): 中文祈使句`（无 AI 署名）。

## Review Focus

1. **模型可见面零“开口额度 / 3 次”泄漏**：除撞墙报错 `say_once` 之外，`prompt/runtime.md`、`prompt/scenes/group.md`、`prompt/messages.md`（`too_many_segments` / `quote_msg_invalid` / `platform_unsupported_voice`）、`src/tools/say_words/{TOOL.md,schema.json}`、`src/tools/say_meme/schema.json`、`src/tools/say_media/schema.json` 中不得再出现「开口额度」「最多开口」「3 次开口」「留出额度」；同时第 7 次仍必被 `SAY_ROUND_LIMIT = 6` 拦住。（Pinned to **Task 1**）
2. **互斥与越界校验 + 8 人格零破坏**：`short_ratio + long_ratio > 1` 或任意可选键越界必拒启；未声明可选键的 8 人格 `parseEngageDoc` 返回对象无多余属性键，`gemini` 精准带出 3 个可选字段且不泄入 `{{engage}}`。（Pinned to **Task 2**）
3. **非文字占位符隔离 + 纯非文字轮不漏计 + 既有单条 `StyleSample` 断言零破坏**：`styleSampleOf` 过滤 `[图片]`（`say_media/tool.ts:95`）和 `[表情包:...]`（`say_meme/tool.ts:113`），单条文字不附 `messageChars`（保 `test/engage-profile.test.ts:278,290` 零破坏）；`recentRoundSpokeCounts` 独立记录所有 `ambient && !answer && spokeCount > 0` 轮（含纯图/纯表情包轮）供 `multi_msg_ratio` 使用。（Pinned to **Task 3**）
4. **双指标参差度逻辑无自相矛盾 + 精确 R-7 分位**：仅当 `actualIqrRatio < target - 0.20` **或**（配了 `shortRatio` 且 `actualShortRatio < shortRatio - 0.18` 且实测 `actualIqrRatio` 也未达到目标 `lengthIqrRatio`，或未配 `lengthIqrRatio`）时才判 `lengthUniform`，杜绝「11–45 字明显参差却因无 ≤10 字句被误报太齐整」；同拍同时命中 `lengthOver` 与 `lengthUniform` 优先只出 `lengthOver`；`answer` 动作绝不触发。（Pinned to **Task 3**）
5. **离线回放与评测口径与线上 100% 一致**：`scripts/style-replay.ts` 在 mock `emit` 层按次计数 `roundSpokeCount`（覆盖纯图/纯表情包/语音，不受 `payload.items` 为空误导），按轮维护 `roundSpokeCounts` 与 `styleSamples` 传给 `computeStyleDrift` 与 `evaluateStyleGroup`；`scripts/style-eval.ts` 仅对声明了可选键的人格扩展输出，未声明人格输出格式零变化。（Pinned to **Task 4**）

---

## File Structure

- `src/tools/say-shared.ts` + `prompt/runtime.md` + `prompt/scenes/group.md` + `prompt/messages.md` + `prompt/README.md` + `src/tools/say_words/{TOOL.md,schema.json}` + `src/tools/say_meme/schema.json` + `src/tools/say_media/schema.json` + `AGENTS.md` + `test/tools.test.ts` + `test/voice.test.ts` + `test/prompts.test.ts` + `test/compact.test.ts` — 统一 `SAY_ROUND_LIMIT = 6` 静默防刷屏熔断阀并彻底清除全部 10 处模型可见“开口额度/3 次”措辞。
- `src/prompt/engage-profile.ts` + `prompt/personas/gemini/engage.md` + `test/engage-profile.test.ts` — 新增 3 个可选量化键与校验规则，在 `gemini` 试点配置 `0.30 / 0.55 / 0.45`，更新 9 人格 `expected` 校验支持可选字段。
- `src/engage-policy/types.ts` + `src/engage-policy/social-state.ts` + `src/engage-policy/style-drift.ts` + `src/engage-policy/index.ts` + `prompt/messages.md` + `test/engage-profile.test.ts` — 扩展 `recentRoundSpokeCounts` 与多条 `messageChars` 采样、实现 R-7 `quantileOf` / `iqrRatioOf` 及 `lengthUniform` / `multiMsgLow` / `multiMsgHigh` 闭环判定与 `engage_policy_drift_*` 尾注渲染。
- `scripts/style-replay.ts` + `scripts/style-eval.ts` + `test/engage-profile.test.ts` — 修正回放 `roundSpokeCount` 采集并扩展 `StyleGroupReport` 与 `renderStyleEvalReport` 对可选 3 键的观测输出。

---

### Task 1: 将 `say_*` 硬上限抬升为静默防刷屏熔断阀（清除全部模型可见额度措辞）

**Depends on:** `none` *(shares `prompt/messages.md` with Task 3; run sequentially)*

**Files:**
- Modify: `src/tools/say-shared.ts:228-257`
- Modify: `prompt/runtime.md:5`
- Modify: `prompt/scenes/group.md:3, 11`
- Modify: `prompt/messages.md:78, 81, 93, 99`
- Modify: `prompt/README.md:68`
- Modify: `src/tools/say_words/TOOL.md:8, 14`
- Modify: `src/tools/say_words/schema.json:7, 11`
- Modify: `src/tools/say_meme/schema.json:11`
- Modify: `src/tools/say_media/schema.json:11`
- Modify: `AGENTS.md:30`
- Test: `test/tools.test.ts:595-695`, `test/voice.test.ts:668-677`, `test/prompts.test.ts`, `test/compact.test.ts`

**Interfaces:**
- Produces:
  - `export const SAY_ROUND_LIMIT = 6;` in `src/tools/say-shared.ts`
  - `chargeSayRound(conversationId, round, onceMessage, max = SAY_ROUND_LIMIT): void`
  - `peekSayRound(conversationId, round, onceMessage, max = SAY_ROUND_LIMIT): void`

- [ ] **Step 1: Update & add failing tests in `test/tools.test.ts`, `test/voice.test.ts`, and `test/prompts.test.ts`**

1. `test/tools.test.ts:595-638`：
   - 导入 `SAY_ROUND_LIMIT`，验证同一轮前 `SAY_ROUND_LIMIT`（6）次四出口工具组合均落进 outbox，第 7 次才以 `prompts.messages["say_once"]` 拒绝（不再匹配旧字面 `开口 3 次`），下一轮恢复；
   - `test/tools.test.ts:690`：循环成功满 `SAY_ROUND_LIMIT` 次，验证第 `SAY_ROUND_LIMIT + 1` 次才撞 `say_once`。
2. `test/voice.test.ts:668-677`：
   - 导入 `SAY_ROUND_LIMIT`，循环调 `SAY_ROUND_LIMIT` 次 `chargeSayRound`，验证随后 `say_voice` 在 `ttsSynthesize` 前抛 `say_once` 且零 `.wav` 落盘。
3. `test/prompts.test.ts`：
   - 新增模型可见面零泄漏断言：检查 `runtime.md`、`scenes/group.md`、`messages`（`say_once` / `too_many_segments` / `quote_msg_invalid` / `platform_unsupported_voice`）及 `say_words` / `say_meme` / `say_media` 的 `TOOL.md` 与 `schema.json` 描述，均不得包含 `开口额度`、`最多开口`、`3 次`、`留出额度`；且 `messages.say_once` 非空。

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/tools.test.ts test/voice.test.ts test/prompts.test.ts`
Expected: FAIL (`SAY_ROUND_LIMIT` not exported; multiple files still contain `开口额度` / `3 次`).

- [ ] **Step 3: Implement `SAY_ROUND_LIMIT = 6` and remove all 10 model-visible quota references**

1. `src/tools/say-shared.ts:228-257`：导出 `export const SAY_ROUND_LIMIT = 6;`，将 `chargeSayRound` 与 `peekSayRound` 的默认参数均改为 `max = SAY_ROUND_LIMIT`。
2. `prompt/runtime.md:5`：移除「一轮合计最多开口 3 次（四个出口工具共享额度，被拒不占额度），要发表情或被要求用语音时先为它们留出额度；」，改为无缝衔接「要回话必须调用出口工具：`say_words`（文字）、`say_media`（发图）、`say_meme`（表情包）、`say_voice`（语音）；说话用口语，不用 markdown、不列表；……」。
3. `prompt/scenes/group.md`：
   - L3：「超出会被拒、这次不占开口额度」→「超出会被拒、精简后重发即可」；「一轮最多两条短连发就够，别刷屏」→「按需拆成两三条短消息连发更自然，别刷屏」；
   - L11：「要么善用 3 次开口额度分别调用 `say_words`」→「要么分别调用 `say_words`」。
4. `prompt/messages.md`：
   - L78 `say_once`: `这一轮发得太密了，先停一下`
   - L81 `too_many_segments`: `没被 @ 自由接话时单条最多 {{limit}} 段（按标点、换行、空格切成了 {{count}} 段），精简到 {{limit}} 段以内再发即可`
   - L93 `quote_msg_invalid`: `quoteMsgId 对不上这一轮里的任何消息（要用 [m:…] 里的数字），这次没发出去，修正后重发即可`
   - L99 `platform_unsupported_voice`: `这个平台不支持发语音，这次没发出去；想说的改用文字说，不要再试语音`
5. 工具文档与 Schema（移除「且不占（这轮）开口额度」）：
   - `src/tools/say_words/TOOL.md:8,14`
   - `src/tools/say_words/schema.json:7,11`
   - `src/tools/say_meme/schema.json:11`
   - `src/tools/say_media/schema.json:11`
6. 契约文档同步：`AGENTS.md:30` 与 `prompt/README.md:68`。
7. 核对 `test/compact.test.ts` 的 `COMPACT_THRESHOLD_TOKENS` 与 `test/prompts.test.ts`、`test/tools.test.ts` 中是否有依赖旧文案字面的断言，按实测同步。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run prompts && node --test test/tools.test.ts test/voice.test.ts test/prompts.test.ts test/prompt-inspect.test.ts test/compact.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/tools/say-shared.ts prompt/runtime.md prompt/scenes/group.md prompt/messages.md prompt/README.md src/tools/say_words/TOOL.md src/tools/say_words/schema.json src/tools/say_meme/schema.json src/tools/say_media/schema.json AGENTS.md test/tools.test.ts test/voice.test.ts test/prompts.test.ts test/compact.test.ts
git1 commit -m "feat(egress): 将出口上限抬升为静默防刷屏熔断阀"
```

---

### Task 2: 扩展人格量化资产可选 3 键并在 `gemini` 人格试点

**Depends on:** `none`

**Files:**
- Modify: `src/prompt/engage-profile.ts:1-169`
- Modify: `prompt/personas/gemini/engage.md:1-11`
- Test: `test/engage-profile.test.ts:124-260`

**Interfaces:**
- Produces (exported from `src/prompt/engage-profile.ts`):
  - `export const SHORT_MSG_THRESHOLD_CHARS = 10;`
  - `export const ENGAGE_PROFILE_OPTIONAL_KEYS: readonly string[] = ["short_ratio", "length_iqr_ratio", "multi_msg_ratio"];`
  - `PersonaStyleProfile` 新增可选字段：`readonly shortRatio?: number; readonly lengthIqrRatio?: number; readonly multiMsgRatio?: number;`（仅声明对应键时才出现在返回对象上，绝不挂 `undefined` 属性）

- [ ] **Step 1: Write the failing tests in `test/engage-profile.test.ts`**

1. 新增单测 `test("parseEngageDoc：支持可选 3 键（short_ratio / length_iqr_ratio / multi_msg_ratio）与越界/互斥校验", ...)`：
   - 不写这 3 键时 `Object.hasOwn(profile, "shortRatio") === false`（其余两键同），`ENGAGE_PROFILE_KEYS.length === 9` 不变；
   - 写入 `short_ratio: 0.30` / `length_iqr_ratio: 0.55` / `multi_msg_ratio: 0.45` 时精确解析；仅写其中 1–2 个也合法；
   - 越界与互斥拒启：`short_ratio: 1.1`、`multi_msg_ratio: 1.2`、`length_iqr_ratio: 3.5`、`short_ratio: 0.80` 搭配 `long_ratio: 0.30`（`short + long > 1`）一律抛错。
2. 更新 `test/engage-profile.test.ts:211-231` 的 9 份真实 `engage.md` 期望循环：
   - 保留其余 8 人格的 5 字段精确 `assert.deepEqual`（确认无多余 undefined 键）；
   - 对 `gemini` 传入可选尾项 `{ shortRatio: 0.3, lengthIqrRatio: 0.55, multiMsgRatio: 0.45 }` 参与 `assert.deepEqual`，并断言 `personaEngageOf(prompts, "gemini")` 正文绝不含 `short_ratio` / `length_iqr_ratio` / `multi_msg_ratio`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL (`ENGAGE_PROFILE_OPTIONAL_KEYS` not exported; `gemini` missing optional fields).

- [ ] **Step 3: Implement optional keys in `src/prompt/engage-profile.ts` and update `prompt/personas/gemini/engage.md`**

1. `src/prompt/engage-profile.ts`：
   - 导出 `SHORT_MSG_THRESHOLD_CHARS = 10` 与 `ENGAGE_PROFILE_OPTIONAL_KEYS = ["short_ratio", "length_iqr_ratio", "multi_msg_ratio"] as const`；
   - `ALLOWED_KEYS = new Set<string>([...ENGAGE_PROFILE_KEYS, ...ENGAGE_PROFILE_OPTIONAL_KEYS])`，缺键检查仍只针对 `ENGAGE_PROFILE_KEYS`；
   - 校验：`short_ratio`、`multi_msg_ratio` 走 `parseRatio`（`[0, 1]`）；`length_iqr_ratio` 走 `parseBoundedDecimal(key, raw, 0, 3, sourceLabel)`（`[0, 3]`）；若 `shortRatio !== undefined && shortRatio + longRatio > 1 + 0.001` 直接抛错；
   - 返回对象仅条件展开已声明属性：`...(shortRatio !== undefined ? { shortRatio } : {})` 等。
2. `prompt/personas/gemini/engage.md:1-11`（在 `signature_tokens` 行后、闭合 `---` 前追加）：
   ```yaml
   short_ratio: 0.30
   length_iqr_ratio: 0.55
   multi_msg_ratio: 0.45
   ```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run prompts && node --test test/engage-profile.test.ts test/prompt-inspect.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/prompt/engage-profile.ts prompt/personas/gemini/engage.md test/engage-profile.test.ts
git1 commit -m "feat(prompt): 新增句子参差度与多条拆发可选量化指标并在 gemini 试点"
```

---

### Task 3: 扩展滑窗样本与偏差闭环（`lengthUniform` / `multiMsgLow` / `multiMsgHigh`）

**Depends on:** `Task 1` *(shares `prompt/messages.md`)* and `Task 2` *(consumes optional fields on `PersonaStyleProfile`)*

**Files:**
- Modify: `src/engage-policy/types.ts:53-105`
- Modify: `src/engage-policy/social-state.ts:40-105, 195-245`
- Modify: `src/engage-policy/style-drift.ts:1-170`
- Modify: `src/engage-policy/index.ts:210-225`
- Modify: `prompt/messages.md:64-68`
- Test: `test/engage-profile.test.ts`

**Interfaces:**
- Consumes: `SHORT_MSG_THRESHOLD_CHARS`, `PersonaStyleProfile.{shortRatio, lengthIqrRatio, multiMsgRatio}` from `src/prompt/engage-profile.ts`
- Produces:
  - `StyleSample` 新增可选字段：`readonly messageChars?: readonly number[];`（仅拆成 ≥ 2 条合格短文本时才附带；单条文本时不挂该键，保既有 `deepEqual` 零破坏）
  - `SocialStateTracker.recentRoundSpokeCounts?(chatKey: string): readonly number[];`（保最近 `STYLE_WINDOW_KEEP` 轮 `ambient && !answer && spokeCount > 0` 的 `spokeCount`，天然覆盖纯图/纯表情包轮）
  - `src/engage-policy/style-drift.ts` 导出：
    - `STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES = 5`
    - `STYLE_DRIFT_SHORT_MARGIN = 0.18`
    - `STYLE_DRIFT_IQR_MARGIN = 0.20`
    - `STYLE_DRIFT_MULTI_MARGIN = 0.20`
    - `quantileOf(values: readonly number[], q: number): number`（精确 R-7 线性插值：`pos = (n - 1) * q`，`sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)`）
    - `iqrRatioOf(values: readonly number[]): number`（`(quantileOf(v, 0.75) - quantileOf(v, 0.25)) / quantileOf(v, 0.5)`，分母 ≤ 0 返回 0）
    - `computeStyleDrift(samples, profile, options?: { readonly roundSpokeCounts?: readonly number[] }): StyleDriftReport`
  - `StyleDriftReport` 新增可选字段：`actualShortRatio?: number`、`actualIqrRatio?: number`、`actualMultiMsgRatio?: number`、`actualBurstMean?: number`、`lengthUniform?: boolean`、`multiMsgLow?: boolean`、`multiMsgHigh?: boolean`
  - `prompt/messages.md` 紧跟 `engage_policy_drift_signature` 下方新增：`engage_policy_drift_uniform`、`engage_policy_drift_multi_low`、`engage_policy_drift_multi_high`

- [ ] **Step 1: Write the failing tests in `test/engage-profile.test.ts`**

在 `test/engage-profile.test.ts` 新增 4 个单测（同时保持既有 `L271-304` `assert.deepEqual` 断言原样不改）：
1. `test("SocialStateTracker：过滤 [图片] 与 [表情包:...] 占位符，多条拆发记 messageChars，recentRoundSpokeCounts 不漏纯非文字轮", ...)`：
   - 1 轮拆发 2 条短文本 `["啊？", "真的假的你别骗我"]`（`spokeCount: 2`）→ 样本 `chars === 2`、`messageChars` 为 `[2, 8]`、`recentRoundSpokeCounts` 为 `[2]`；
   - 1 轮「1 条文字 + 1 张图 + 1 张表情包」`["笑死我了", "[图片]", "[表情包:无语]"]`（`spokeCount: 3`）→ 样本无 `messageChars`（仅 1 条有效文字，`chars === 4`）、`recentRoundSpokeCounts` 追加 `3`；
   - 1 轮纯表情包 `["[表情包:无语]"]`（`spokeCount: 1`）与 1 轮纯双图 `["[图片]", "[图片]"]`（`spokeCount: 2`）→ 不进 `recentStyleSamples`（避免污染字数），但 `recentRoundSpokeCounts` 正常记录 `[..., 1, 2]`（且 `answer` 轮与沉默轮不记录）。
2. `test("quantileOf 与 iqrRatioOf：R-7 精确分位且抗单条离群长句", ...)`：
   - `uniform = [18, 19, 20, 20, 21, 21, 22, 22, 23, 80]` → `Math.abs(iqrRatioOf(uniform) - 2 / 21) < 1e-6`；
   - `varied = [3, 5, 8, 14, 18, 22, 26, 31, 40, 48]` → `Math.abs(iqrRatioOf(varied) - 1.0125) < 1e-6`。
3. `test("computeStyleDrift：lengthUniform 双指标无矛盾、multiMsgLow / multiMsgHigh 与冷启动/未配置不触发", ...)`：
   - 未配可选 3 键的 `PROFILE` → 3 项均为 `false`；
   - 配了 `gemini` 可选 3 键但样本仅 4 条（`< 5`）→ 3 项均为 `false`；
   - 5 条均匀句 `[18, 19, 20, 21, 22]` + `roundSpokeCounts: [1, 1, 1, 1, 1]` → `lengthUniform: true`、`multiMsgLow: true`、`multiMsgHigh: false`；
   - 5 条参差句 `[11, 12, 22, 35, 45]`（无 ≤10 字句但 `iqrRatio = 1.045 >= 0.55`）→ `lengthUniform: false`（杜绝 OR 误报！）；
   - 5 条 `roundSpokeCounts: [3, 2, 3, 2, 2]` → `multiMsgHigh: true`、`multiMsgLow: false`；
   - 5 条健康样本（含 2 条 ≤10 字、IQR 比 ≥ 0.55）+ `roundSpokeCounts: [1, 2, 1, 2, 1]`（40%）→ 三项均为 `false`。
4. `test("renderFishDriftLines：新模板按 move 门控（绝不对 answer 触发），lengthOver 优先于 lengthUniform 互斥输出", ...)`：
   - `move = "chime"` 且 `lengthUniform: true, multiMsgLow: true` → 输出 `engage_policy_drift_uniform` 与 `engage_policy_drift_multi_low`；
   - `move = "chime"` 且同时 `lengthOver: true, lengthUniform: true` → 仅出 `engage_policy_drift_length`，不出 `uniform`；
   - `move = "answer"` → 篇幅、均匀度、多条提醒一律不触发；
   - 每条新模板码点数 ≤ 120（`PLANNER_EXTRA_LINE_MAX`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL (`quantileOf` / `iqrRatioOf` / `recentRoundSpokeCounts` not implemented).

- [ ] **Step 3: Implement sampling & drift closure**

1. `src/engage-policy/types.ts`：`StyleSample` 追加可选 `readonly messageChars?: readonly number[];`；`SocialStateTracker` 追加可选 `recentRoundSpokeCounts?(chatKey: string): readonly number[];`。
2. `src/engage-policy/social-state.ts`：
   - `ChatState` 新增 `roundSpokeCounts: number[]`（保最新 `STYLE_WINDOW_KEEP` 条），在 `recordBotRound` 中对 `event.kind === "ambient" && event.spokeCount > 0 && event.move !== "answer"` 推入 `event.spokeCount` 并裁剪，经 `recentRoundSpokeCounts(chatKey)` 返回拷贝；
   - 定义 `const NON_TEXT_PLACEHOLDER_RE = /^\[(?:图片|表情包:.*)\]$/;`；
   - `styleSampleOf` 过滤出 `event.spokenTexts ?? []` 中所有非空、非占位符、单行、无 URL、码点 `1..STYLE_SAMPLE_MAX_CODEPOINTS` 的 `validTexts`；为空返回 `undefined`；否则取 `first = validTexts[0]!`，仅当 `validTexts.length > 1` 时附带 `messageChars: validTexts.map((t) => [...t].length)`（单条时不附该键，保持既有结构 100% 一致）。
3. `prompt/messages.md`（紧跟 `engage_policy_drift_signature` 下方追加 3 条单行模板）：
   ```
   engage_policy_drift_uniform: 最近几句字数都差不多长，显得太齐整了；这拍随口接茬可以直接回 3–10 字极短句，有话想说再自然展开，长短错开些。
   engage_policy_drift_multi_low: 最近好几轮都是一条消息说完；这拍如果刚好有停顿、补刀、反转或想配表情包，自然拆成两三条短消息发更活络。
   engage_policy_drift_multi_high: 最近几轮连发偏密，这拍能一句说完就干脆一条发完。
   ```
4. `src/engage-policy/style-drift.ts`：
   - 导出阈值常量与精确 R-7 `quantileOf` / `iqrRatioOf`；
   - `computeStyleDrift(samples, profile, options = {})`：
     - `allChars = samples.flatMap((s) => (s.messageChars && s.messageChars.length > 0 ? s.messageChars : [s.chars]))`；
     - 计算 `actualShortRatio`、`actualIqrRatio`；
     - 仅当 `allChars.length >= STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES` 时：
       - `iqrLow = profile.lengthIqrRatio !== undefined && actualIqrRatio < profile.lengthIqrRatio - STYLE_DRIFT_IQR_MARGIN`；
       - `shortLow = profile.shortRatio !== undefined && actualShortRatio < profile.shortRatio - STYLE_DRIFT_SHORT_MARGIN`；
       - `lengthUniform = iqrLow || (shortLow && (profile.lengthIqrRatio === undefined || actualIqrRatio < profile.lengthIqrRatio))`；
     - 对 `spokeCounts = (options.roundSpokeCounts ?? []).filter((n) => n > 0)`：
       - 仅当 `profile.multiMsgRatio !== undefined && spokeCounts.length >= STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES` 时计算 `actualMultiMsgRatio` / `actualBurstMean`，并判 `multiMsgLow`（`< target - 0.20`）与 `multiMsgHigh`（`> target + 0.20`）；
   - `renderFishDriftLines`：在 `lengthDriftAppliesTo(move)` 下按互斥优先级（`lengthOver` 优先，否则 `lengthUniform`）以及 `multiMsgLow` / `multiMsgHigh` 追加字面量模板。
5. `src/engage-policy/index.ts:214-221`：`driftOf` 调用 `computeStyleDrift(tracker.recentStyleSamples?.(chatKey) ?? [], profile, { roundSpokeCounts: tracker.recentRoundSpokeCounts?.(chatKey) })`。
6. 检查 `test/engage-profile.test.ts:960-984` 的 drift 模板顺序守卫，确认全部 5 条 `engage_policy_drift_*` 在 `engage_policy_move_answer` 之后且均被 `style-drift.ts` 字面量引用。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run prompts && node --test test/engage-profile.test.ts test/engage-policy.test.ts test/prompts.test.ts test/compact.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git1 add src/engage-policy/types.ts src/engage-policy/social-state.ts src/engage-policy/style-drift.ts src/engage-policy/index.ts prompt/messages.md test/engage-profile.test.ts
git1 commit -m "feat(engage): 增加句子长短参差度与多条拆发滑窗闭环"
```

---

### Task 4: 修正离线回放采集与扩展评测报表并完成全量回归

**Depends on:** `Task 3`

**Files:**
- Modify: `scripts/style-replay.ts:365-376, 520-545, 557-656`
- Modify: `scripts/style-eval.ts:35-75, 260-345, 375-425, 480-515`
- Test: `test/engage-profile.test.ts`

**Interfaces:**
- Consumes: `PersonaStyleProfile` 可选 3 键、`iqrRatioOf`、`SHORT_MSG_THRESHOLD_CHARS`、`StyleDriftReport` 新字段
- Produces:
  - `evaluateStyleGroup(samples, profile, chatKey, persona, options?: { readonly roundSpokeCounts?: readonly number[] }): StyleGroupReport`（可选第 5 参，兼容全部既有调用）
  - `StyleGroupReport` 新增可选 `shortRatio?` / `lengthIqrRatio?` / `multiMsgRatio?` 字段（仅在对应可选目标存在时填充并在 `renderStyleEvalReport` 中渲染，未配置人格输出零变化）

- [ ] **Step 1: Write the failing test in `test/engage-profile.test.ts`**

在 `test/engage-profile.test.ts` 的 `style-eval` / `style-replay` 区块新增 2 个单测：
1. `test("evaluateStyleGroup 与 renderStyleEvalReport：配置可选 3 键时输出极短句/参差度/多条率指标，未配置时保持既有输出", ...)`：
   - 传入带可选 3 键的 `gemini` profile + `roundSpokeCounts: [1, 2, 1, 2, 1]`，断言 `group.shortRatio` / `group.lengthIqrRatio` / `group.multiMsgRatio` 精确算出，且 `renderStyleEvalReport` 输出包含 `极短句`、`参差度`、`多条率`；
   - 传入不含可选 3 键的普通 profile，断言三字段为 `undefined` 且报告不出现这些标签。
2. 断言 `scripts/style-replay.ts` 正确记录单轮 `roundSpokeCount`（包含非文本 `say_meme`/`say_media`/`say_voice` 的 `emit` 调用，不受 `payload.items.length` 误导）。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-profile.test.ts`
Expected: FAIL (`group.shortRatio` / `lengthIqrRatio` / `multiMsgRatio` undefined).

- [ ] **Step 3: Update `scripts/style-eval.ts` and `scripts/style-replay.ts`**

1. `scripts/style-eval.ts`：
   - 扩展 `StyleGroupReport` 增加可选 `shortRatio?: { actual: number; target: number }`、`lengthIqrRatio?: { actual: number; target: number }`、`multiMsgRatio?: { actual: number; target: number; burstMean: number }`；
   - `evaluateStyleGroup` 接受可选第 5 参数 `options?: { readonly roundSpokeCounts?: readonly number[] }`，当 `profile` 配置对应可选键时计算并写入（复用 `SHORT_MSG_THRESHOLD_CHARS` 与 `iqrRatioOf`）；
   - `renderStyleEvalReport` 仅当这些可选字段存在时追加展示「极短句 / 参差度 / 多条率」目标与实测值。
2. `scripts/style-replay.ts`：
   - 在 mock `emit` 回调中独立计数 `roundSpokeCount++`（每次 `emit` 调用算 1 次出口消息，即使 `payload.items` 为空如 `say_meme`/`say_media`/`say_voice`）；
   - 独立维护 `roundSpokeCounts: number[]`（每拍有开口且非 answer 时推入 `roundSpokeCount`，传最近 `STYLE_WINDOW_KEEP` 条给 `computeStyleDrift`，全量传给 `evaluateStyleGroup`）；
   - 每拍将本拍有效文本按轮合并为 1 条 `StyleSample`（过滤 `[图片]`/`[表情包:...]`，多条文本填 `messageChars`）推入 `styleSamples`，与线上 `SocialStateTracker` 100% 同口径；`driftNote` 同步展示 `uniform` / `multi_low` / `multi_high`。

- [ ] **Step 4: Run full verification**

Run: `npm run prompts && node --test test/engage-profile.test.ts test/engage-policy.test.ts test/style-hint.test.ts test/prompts.test.ts test/prompt-inspect.test.ts test/tools.test.ts test/voice.test.ts test/compact.test.ts`
Expected: ALL PASS.

- [ ] **Step 5: Commit**

```bash
git1 add scripts/style-eval.ts scripts/style-replay.ts test/engage-profile.test.ts
git1 commit -m "feat(eval): 同步离线回放与评测报表对参差度与多条拆发的观测"
```

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker heavy` (`Kimi-K3.1-Pro`, read-only, task `a54a7a1d-81e5-4776-bb43-889af368f68a`)
- **Findings Applied (8 Criticals resolved):**
  1. *(Critical — Task 1)* Enumerated and removed all 10 model-visible references to `开口额度` / `3 次` across `runtime.md`, `scenes/group.md`, `messages.md`, `say_words/{TOOL.md,schema.json}`, `say_meme/schema.json`, and `say_media/schema.json`.
  2. *(Critical — Task 2)* Updated `test/engage-profile.test.ts:211-231` 9-persona `deepEqual` loop to expect optional 3 fields exclusively on `gemini` while keeping exact 5-field assertions on the other 8 personas.
  3. *(Critical — Task 3)* Filtered both `[图片]` (`say_media/tool.ts:95`) and `[表情包:...]` (`say_meme/tool.ts:113`) placeholders from text-length sampling, and added separate `recentRoundSpokeCounts` so non-text rounds are never dropped from `multi_msg_ratio`.
  4. *(Critical — Task 3)* Preserved existing single-text `StyleSample` object shape (attaching optional `messageChars` only when ≥ 2 text items exist in a round) so existing `assert.deepEqual` tests in `test/engage-profile.test.ts:278,290` stay 100% intact.
  5. *(Critical — Task 3)* Fixed `lengthUniform` logic to prevent false positives when `actualIqrRatio` already meets `lengthIqrRatio` (no longer a blind `shortLow || iqrLow` OR).
  6. *(Critical — Task 3)* Pinned exact R-7 linear interpolation formula for `quantileOf` / `iqrRatioOf` and verified exact test expectations (`2/21` and `1.0125`).
  7. *(Critical — Task 4)* Fixed `scripts/style-replay.ts` to count `roundSpokeCount` in mock `emit` (instead of `payload.items.length`) and merge per-round `StyleSample` to match online `SocialStateTracker` semantics.
  8. *(Critical — Task 4)* Explicitly extended `scripts/style-eval.ts` `StyleGroupReport` / `evaluateStyleGroup` / `renderStyleEvalReport` with optional 3-metric reporting.
- **Unresolved Findings:** None.
