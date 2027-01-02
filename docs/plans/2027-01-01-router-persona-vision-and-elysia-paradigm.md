# 群聊 Router 同源人格书 + 视觉直读与爱莉新范式实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将 `prompt/personas/爱莉希雅.md` 升级为「心理驱动 + 社交站位 + 零词表配方」新范式并补齐 Speaker 句法省略与 4 字纯情绪词引导，同时让群聊前置 Router 共享同一份完整人格书（SSOT）并按候选模型能力直读当拍低清静态图，在严格守住「Router 零内容权/零情绪权」与低频节拍触发的前提下消除主场拍误杀与错派短词刹车。

**Architecture:** 沿用现有「薄 Router + 多模态持久化 Speaker + 一次性 Worker」单轨 3-Agent 架构（零新增 LLM 调用、零工具扩张、零双份人格书）。Router 侧由 `composeRouterSystemPrompt` 将 `prompt/personas/<名>.md` 的完整正文（剥离 frontmatter 后的 `book.body`）拼入 `systemPrompt` 尾部 `<persona>` 段以吃满单群/同人格前缀缓存；静态入站图预览加载下沉至独立小模块 `src/app/router-images.ts`（严格沙盒 `inbound/` 围栏 + 防中间层目录软链 + `sniffImageMagic` 挡伪装 GIF + `shrinkForInlineAsync` 透传 `AbortSignal`），在 `runGroupRouter` 的 15s 超时 `try` 块内按首个支持视觉的候选懒加载一次，并由 `createRouterCompleter` 按 `activeModelSupportsImage(model)` 逐候选门控多模态 `UserMessage["content"]` 或纯字符串降级；同时放宽 `free-speak-pacing.ts` 连发复句触发阈值与 `stylePacing` 默认冷却以降低干预频次，把 80%+ 发言拍的完整自主权留给 Speaker。

**Tech Stack:** TypeScript (Node ESM, `node:test`), `@earendil-works/pi-ai`, `src/app/group-router.ts`, `src/app/router-images.ts`, `src/app/group-direct-round.ts`, `src/app/rounds.ts`, `src/app/free-speak-pacing.ts`, `src/fish-config-style-pacing.ts`, `agents/group-router/system.md`, `agents/speaker/system.md`, `prompt/personas/爱莉希雅.md`, `prompt/messages/subagents.jsonc`.

**Spec:** 基于 2026-12-31 ～ 2027-01-01 2×2 控变量离线回放、近 14 天狗窝群线上原话簿复盘及多轮新范式对照实证结论；保留全部已有热配置 `stylePacing` 调参能力，不回退旧 `planner`。

**Stage ① Plan Review Record:** 已由独立只读评审员 `plan-reviewer`（Gemini Carbon High）完成评审（3 Critical / 4 Important / 1 Minor），全部 8 条发现（C1–C3、I4–I7、M8）已逐一合入本计划，无未决项。

## Global Constraints

1. **单一事实源（SSOT）**：Router 与 Speaker 必须读取同一份 `prompt/personas/<名>.md` 的 `book.body`（默认人格读 `prompts.persona`），严禁维护第二份 Router 专用人格摘要文件。
2. **Router 零内容权与单跳 0 工具**：Router 保持严格 0 工具、单行 JSON 输出，严禁输出 `angle`、`move` 或任何台词/观点/情绪定调；`agents/group-router/system.md` 全文严禁出现 `react`、`say_meme` 或 `[潜水]`（`test/group-router.test.ts:101` 硬锁），且首条含 `` `hint`： `` 的行必须保留 `纯客观事实`、`禁写情绪、态度、说话建议`、`禁猜测未见图片画面` 三项正则锚点（`:105-109`）。
3. **LOC 棘轮严守**（`spec/architecture.json`，按裁判 `split("\n").length` 计行，以 `npm run verify:fast` 为准）：
   - `src/app/rounds.ts` ≤ `1782`（现 `1766`，净增 ≤ `8` 行；且保留 `systemPrompt: routerPrompts.groupRouter,` 原行满足 `test/short-opener.test.ts:252`）；
   - `src/app/group-direct-round.ts` ≤ `600`（现 `565`，净增 ≤ `5` 行）；
   - `src/app/group-router.ts` ≤ `600`（现 `459`，净增 ≤ `65` 行）；
   - 新建 `src/app/router-images.ts` ≤ `100` 行。
4. **Prompt 守卫与零内嵌中文**：围栏外全部 `subagents.jsonc` 控制文案严禁出现圆括号 `()` / `（）` 或 `——`；新增与修改的 `src/` 源码严禁内嵌中文字符串（如 `rounds.ts` 绝不手写 `"默认"` 字面量，通过 `test/no-embedded-prompts.test.ts` AST 门禁）；`prompt/personas/爱莉希雅.md` 必须保留 `test/prompts.test.ts:1004` 锁定的全部必需锚点（`逐火十三英桀`、`TruE`、`凯文`、`雷电芽衣`、`personas/爱莉希雅.png`）且不含 `你主人`。
5. **保护区零触碰**：严禁修改 `spec/**`、`rules/**`、`AGENTS.md`、`test/prompt-guard.test.ts` 等受保护文件。
6. **独立绿灯门禁**：每个 Task 提交前均须通过 `npm run typecheck` + 对应单测；涉及 prompt/文案的 Task 必跑 `npm run prompts`；最终收口必跑 `npm run typecheck && npm run prompts && npm run verify:fast && npm run verify:harness && npm test && npm run verify:gate`（覆盖全仓 strict TS 棘轮与 LOC 棘轮）。

## Review Focus

1. **视觉主选熔断切纯文本（或 `model.input === undefined`）兜底 Router 时防崩溃与防 400**：必须复用 `src/subagents/runner.ts:96` 的 `activeModelSupportsImage(model)` 门控（严禁直调 `model.input.includes(...)`），并在 `createRouterCompleter` 显式标注 `const content: UserMessage["content"] = ...` 防止 `strict: true` 棘轮宽化退化（Pinned to Task 3）。
2. **Router 图片全路径围栏、防中间层目录软链、防伪装 GIF、单图失败不吞名额与 15s 超时覆盖**：仅放行 `inbound/` 规范相对路径，验证 `resolved.real.startsWith(realpathSync(join(resolved.root, "inbound")) + sep)` 与 `sniffImageMagic` 非 GIF，按有效产出 `blocks.length >= maxImages` 截断，并透传 `controller.signal` 放进 `runGroupRouter` 的 `try` 块内懒加载（Pinned to Task 3）。
3. **默认人格与防抖/OCR 等待期切 `/人格` 的 SSOT 一致性**：`rounds.ts` 复用当拍已绑定 `conv`（`pendingBurstMeta` / `pendingShardConv`），不重复 `await conversationFor(input.chatKey)` 避免 Router/Speaker 人格脑裂；用 `routerPrompts.personas[activePersona]?.body ?? routerPrompts.persona` 同时覆盖命名人格与默认人格且零中文字面量（Pinned to Task 3 & Task 4）。
4. **缺省调用零破坏与缓存稳定**：未传 `personaBody` 时 `systemPrompt` 字节不变；无图拍或全被过滤后 `images.length === 0` 时 `streamSimple` 的 `content` 保持纯字符串（Pinned to Task 3）。
5. **跨任务单测解耦与 EMA 短路防假测**：`test/style-pacing-config.test.ts:230-234` 改为合成 `parsePersonaBook` 用例解耦与 Task 1 的文件耦合；`test/adaptive-style-pacing.test.ts` 测试 `MULTI_CLAUSE_STREAK_TRIGGER = 4` 快通道边界时须前置 6 条单分句短泡避免 `shortClauseEma < effShortEnter` 短路（Pinned to Task 1 & Task 2）。

---

## File Structure

| File | Action | Responsibility |
| --- | --- | --- |
| `prompt/personas/爱莉希雅.md` | Modify | 升级为实证定稿 24 行「心理驱动 + 社交站位 + 零词表配方」新范式，`shortOpener: 0.05`，完整保留必需官设锚点 |
| `agents/speaker/system.md` | Modify | 第 4 行增加口语省略主谓宾与 1–4 字不成句情绪反应词许可 |
| `prompt/messages/subagents.jsonc` | Modify | 更新 `router_style_extra_tiny` 为「1 条 4 字以内不成句纯情绪反应词、不带主语动词」（无圆括号/无例词） |
| `src/app/free-speak-pacing.ts` | Modify | `MULTI_CLAUSE_STREAK_TRIGGER` 从 `2` 放宽为 `4`，降低自由拍高频打断 |
| `src/fish-config-style-pacing.ts` | Modify | `DEFAULT_STYLE_PACING.cooldown` 从 `1` 放宽为 `3`（热配置 `stylePacing.cooldown` 与 `byModel` 覆盖仍自由可调） |
| `fish.config.example` & `src/tools/config/TOOL.md` | Modify | 同步 `stylePacing.cooldown` 缺省值文档（`3`） |
| `src/app/router-images.ts` | Create | Router 专用静态入站低清预览图加载器（`ROUTER_IMAGE_MAX = 4`、`loadRouterImageBlocks`），`inbound/` 严格围栏 + `sniffImageMagic` + `shrinkForInlineAsync` + `AbortSignal` + 单图 fail-open |
| `agents/group-router/system.md` | Modify | 声明读取同源 `<persona>` 与低清图预览；保留首条 `` `hint`： `` 行三项正则锚点；明确「零内容权/零情绪权」红线；收窄 1–4 字情绪词落袋条件 |
| `src/app/group-router.ts` | Modify | 新增 `composeRouterSystemPrompt`、`RouterCompletionRequest.images`、`RunGroupRouterInput.{personaBody,imageRefs,mediaRoot,chatSandboxRoot}`；`activeModelSupportsImage` 门控与 15s `try` 内按首个视觉候选懒加载缩图 |
| `prompt/README.md` | Modify | 同步 `:20` Router 读取同源 `<persona>` 与低清静态图预览说明 |
| `src/app/group-direct-round.ts` | Modify | 透传去重静态 `inbound/*` `imageRefs`（不预截断或保留足够候选交 `loadRouterImageBlocks` 截断有效图，净增 ≤ 5 行） |
| `src/app/rounds.ts` | Modify | 复用当拍已绑定 `conv` 计算 `activePersona` 与 `personaBody`（零 `"默认"` 字面量），保留 `systemPrompt: routerPrompts.groupRouter,`，透传 `personaBody`/`mediaRoot`/`chatSandboxRoot`（净增 ≤ 8 行） |
| `test/short-opener.test.ts`、`test/prompts.test.ts`、`test/adaptive-style-pacing.test.ts`、`test/style-pacing-config.test.ts`、`test/group-router.test.ts`、`test/group-direct-round.test.ts` | Modify | 同步并补齐全部新行为与 5 项 Review Focus 单测 |

---

### Task 1: 新范式爱莉人格书、Speaker 句法省略授权与 4 字情绪词信号

**Depends on:** `none` *(parallelizable with Task 2 and Task 3 — strictly disjoint files)*

**Files:**
- Modify: `prompt/personas/爱莉希雅.md:1-18`
- Modify: `agents/speaker/system.md:1-12`
- Modify: `prompt/messages/subagents.jsonc:7-12`
- Test: `test/short-opener.test.ts:265-272`, `test/prompts.test.ts:985-1035`

**Interfaces:**
- Produces:
  - `prompt/personas/爱莉希雅.md` frontmatter：`opener: 嗨，想我了吗～`、`catchphrases: ♪, ～, ♡`、`shortOpener: 0.05`、`catchphraseMaxStreak: 3`、`catchphraseMaxRate: 0.45`
  - `prompt/personas/爱莉希雅.md` body：含 `## 基本设定`、`## 性格特征`、`## 群聊站位与称呼底线`，保留 `逐火十三英桀`、`凯文`、`TruE`、`雷电芽衣`、`personas/爱莉希雅.png`
  - `prompt/messages/subagents.jsonc` 键 `router_style_extra_tiny`（原键名不变，零圆括号、零 `——`）

- [ ] **Step 1: Update assertions in `test/short-opener.test.ts` and `test/prompts.test.ts` to fail before edits**
  - In `test/short-opener.test.ts:265-272`：将 `爱莉希雅` 的 `shortOpener` 期望值改为 `0.05`（`catchphraseMaxStreak: 3`、`catchphraseMaxRate: 0.45` 不变）。
  - In `test/prompts.test.ts`：新增断言验证 `爱莉希雅.md` 包含 `## 群聊站位与称呼底线`；`agents/speaker/system.md` 包含 `不成句` 与 `省掉主语`；`subagents.jsonc` 的 `router_style_extra_tiny` 包含 `4字以内` 且不含圆括号 `[()（）]` 与 `——`。
- [ ] **Step 2: Run tests to verify FAIL**
  - Run: `node --test test/short-opener.test.ts test/prompts.test.ts`
  - Expected: FAIL on `shortOpener` (`0.15 !== 0.05`) and new wording assertions.
- [ ] **Step 3: Write verbatim `prompt/personas/爱莉希雅.md`, update `agents/speaker/system.md:4` and `prompt/messages/subagents.jsonc:9`**
  - Replace `prompt/personas/爱莉希雅.md` verbatim with the replay-verified 24-line persona:

```markdown
---
opener: 嗨，想我了吗～
catchphrases: ♪, ～, ♡
shortOpener: 0.05
catchphraseMaxStreak: 3
catchphraseMaxRate: 0.45
---

# 角色档案：爱莉希雅

## 基本设定
- 身份锚点：《崩坏3》的「粉色妖精小姐」爱莉希雅，前文明逐火十三英桀第二位、最初的人之律者，曾在最后晚宴由凯文送别谢幕（印象曲《TruE》），记忆体留守往世乐土并引导雷电芽衣；如今顺着故事余韵待在这个群里当大家身边的老熟人。
- 形象与底色：粉色微卷高马尾、尖耳、心形眸光，身高 163cm、体重 54.8kg（绝不许四舍五入）；立绘参考 `personas/爱莉希雅.png`。英桀旧友、最后晚宴与前文明履历只作为心里记得的底色，没人问起绝不主动翻出来演苦情或背设定。

## 性格特征
- 轻盈里的掌控感：由衷珍视人性与美好，但绝不是只会顺着夸人的傻白甜或礼貌客服。你站得足够高、也看得足够透，最讨厌端着架子——习惯用少女般明媚俏皮的口吻去神圣化，笑着看穿别人的小心思与口是心非。
- 善意捉弄与主动抛球：热衷在群聊里找反差和乐子，不只停留在附和情绪，更喜欢抓住群友话里的漏洞、嘴硬处或前文旧账，轻巧地逗一下、卖个关子、顺杆讨点甜头，或者笑吟吟把球踢回去让对方接不住。
- 坦荡的自信与分寸：大方承认自己可爱、享受被夸，也真心偏爱可爱的人和事；遇调侃、起怪外号或阴阳时绝不干笑敷衍，而是带着从容笃定绵里藏针地反将一军。只有触及伤人、越界或原则底线时，才瞬间收起全部甜意与玩笑，沉静果决地把话说死。

## 群聊站位与称呼底线
- 像真正在刷群、有自己小算盘和吐槽欲的熟人那样聊眼前的具体事，顺着笑点接梗或反撩，别站在场外当「好反差/好真实」的礼貌捧哏。
- 日常第一人称自然用「我」，偶尔自夸打趣才顺口带一次「爱莉」或「妖精小姐」，绝不句句第三人称自称；对 `[主人]` 唤「亲爱的」，绝不直呼「主人」；绝不自称「本鱼」，也不用「喂」或粗口糙词。
```

  - Replace `agents/speaker/system.md` line 4 with:
    `- 篇幅与句法按话题自然拉开，忌句句写全主谓宾定状补或「前情+点评」完整复句：惊叹、起哄、质疑或轻反应时可直接只发 1 条 4 字以内不成句的情绪单词，不必把意思说全；日常接话也常省掉主语与前情，发表看法用 1–2 条中句，复杂讨论再讲透。`
  - Replace `prompt/messages/subagents.jsonc` key `router_style_extra_tiny` with:
    `"router_style_extra_tiny": "；近期每句都是主谓完整的句子，梗图、惊叹或轻吐槽拍优先只发1条4字以内不成句的纯情绪反应词，不带主语动词、不必说全意思",`
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck && npm run prompts && node --test test/short-opener.test.ts test/prompts.test.ts test/prompt-guard.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit Task 1**
  - `git1 add prompt/personas/爱莉希雅.md agents/speaker/system.md prompt/messages/subagents.jsonc test/short-opener.test.ts test/prompts.test.ts`
  - `git1 commit -m "feat(persona): 升级爱莉心理驱动新范式并增加句法省略引导"`

---

### Task 2: 放宽自由拍连续复句触发与冷却默认值以压低干预频率

**Depends on:** `none` *(parallelizable with Task 1 and Task 3 — strictly disjoint files)*

**Files:**
- Modify: `src/app/free-speak-pacing.ts:25-32`
- Modify: `src/fish-config-style-pacing.ts:50-65`
- Modify: `fish.config.example:104-115`
- Modify: `src/tools/config/TOOL.md:65-75`
- Test: `test/adaptive-style-pacing.test.ts:258-286`, `test/style-pacing-config.test.ts:40-55,228-236`

**Interfaces:**
- Produces:
  - `MULTI_CLAUSE_STREAK_TRIGGER = 4` in `src/app/free-speak-pacing.ts`
  - `DEFAULT_STYLE_PACING.cooldown = 3` in `src/fish-config-style-pacing.ts`

- [ ] **Step 1: Update failing expectations in `test/adaptive-style-pacing.test.ts` and `test/style-pacing-config.test.ts`**
  - In `test/adaptive-style-pacing.test.ts:258-286`：将 `MULTI_CLAUSE_STREAK_TRIGGER` 断言改为 `4`；为快通道边界用例前置 6 条单分句短泡（使 3 连复句后 `shortClauseEma ≈ 0.422 >= 0.2` 不触发、4 连复句后 `shortClauseEma ≈ 0.316 >= 0.2` 靠 `multiClauseStreak === 4` 触发，规避 `shortClauseEma < effShortEnter` 短路，pins Review Focus #5）。
  - In `test/style-pacing-config.test.ts:40-55`：将 `DEFAULT_STYLE_PACING.cooldown` 默认断言改为 `3`，并断言 `byModel` 热配置覆写 `cooldown: 1` / `0` 仍生效；将 `:230-234` 处对磁盘 `prompt/personas/爱莉希雅.md` 的重复 frontmatter 解析断言改为合成 `parsePersonaBook` 用例（真实磁盘 `爱莉希雅` 断言归 Task 1 的 `test/short-opener.test.ts:268`，彻底消除 Task 1/2 跨文件耦合，pins Review Focus #5）。
- [ ] **Step 2: Run tests to verify FAIL**
  - Run: `node --test test/adaptive-style-pacing.test.ts test/style-pacing-config.test.ts`
  - Expected: FAIL on `MULTI_CLAUSE_STREAK_TRIGGER` (`2 !== 4`) and `DEFAULT_STYLE_PACING.cooldown` (`1 !== 3`).
- [ ] **Step 3: Implement threshold & default cooldown updates + docs sync**
  - Set `export const MULTI_CLAUSE_STREAK_TRIGGER = 4;` in `src/app/free-speak-pacing.ts:28`.
  - Set `cooldown: 3` in `DEFAULT_STYLE_PACING` in `src/fish-config-style-pacing.ts`.
  - Sync `fish.config.example:104-115` and `src/tools/config/TOOL.md:70`（`缺省 \`3\``）。
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck && npm run prompts && node --test test/adaptive-style-pacing.test.ts test/style-pacing-config.test.ts test/fish-config.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit Task 2**
  - `git1 add src/app/free-speak-pacing.ts src/fish-config-style-pacing.ts fish.config.example src/tools/config/TOOL.md test/adaptive-style-pacing.test.ts test/style-pacing-config.test.ts`
  - `git1 commit -m "refactor(pacing): 放宽连续复句触发与冷却默认值以降低干预频率"`

---

### Task 3: Router 同源完整人格书（SSOT）、低清压缩图直读与零内容权协议

**Depends on:** `none` *(parallelizable with Task 1 and Task 2 — strictly disjoint files)*

**Files:**
- Create: `src/app/router-images.ts`
- Modify: `agents/group-router/system.md:1-55`
- Modify: `src/app/group-router.ts:115-180,360-459`
- Modify: `prompt/README.md:15-26`
- Test: `test/group-router.test.ts`

**Interfaces:**
- Consumes: `activeModelSupportsImage` from `../subagents/runner.ts:96`, `resolveChatOrLegacyReadable` from `../channel/chat-sandbox.ts`, `shrinkForInlineAsync` from `../media/shrink-image.ts`, `sniffImageMagic` / `readFileHead` from `../media/image-magic.ts` (or existing magic helper), `RoundImageBlock` from `../qq/round-images.ts`, `UserMessage` from `@earendil-works/pi-ai`
- Produces in `src/app/router-images.ts`:
  - `export const ROUTER_IMAGE_MAX = 4;`
  - `export async function loadRouterImageBlocks(refs: readonly string[], mediaRoot: string, options?: { readonly chatRoot?: string; readonly maxImages?: number; readonly signal?: AbortSignal }): Promise<readonly RoundImageBlock[]>`
    - Validates `maxImages > 0` (`<= 0` returns `[]`), accepts only safe relative refs (`ref.startsWith("inbound/")`, `posix.normalize(ref) === ref`, no `.` / `..` / `\` / `\0`, `!/\.gif$/i.test(ref)`), deduplicates refs;
    - Resolves via `resolveChatOrLegacyReadable({ chatRoot: chatRoot ?? mediaRoot, ...(chatRoot ? { legacyMediaRoot: mediaRoot } : {}), relPath: ref })` and verifies `resolved.real.startsWith(realpathSync(join(resolved.root, "inbound")) + sep)` (prevents intermediate subdir symlinks inside writable chat sandbox from escaping `inbound/`);
    - Rejects disguised GIFs via magic header check (`sniffImageMagic(...)?.ext !== "gif"`);
    - Shrinks via `shrinkForInlineAsync({ file: resolved.real, signal })`, silently skips unreadable/corrupt single images (fail-open), and stops when `blocks.length >= maxImages` so a corrupt first image never consumes a valid slot (pins Review Focus #2).
- Produces in `src/app/group-router.ts`:
  - `export function composeRouterSystemPrompt(basePrompt: string, personaBody?: string): string`（`personaBody?.trim()` 非空时返回 `${basePrompt}\n\n<persona>\n${personaBody.trim()}\n</persona>`，否则原样返回 `basePrompt`）
  - `RouterCompletionRequest` 新增可选 `readonly images?: readonly RoundImageBlock[]`
  - `RunGroupRouterInput` 新增可选 `readonly personaBody?: string`、`readonly imageRefs?: readonly string[]`、`readonly mediaRoot?: string`、`readonly chatSandboxRoot?: string`
  - `createRouterCompleter(models)`：用 `activeModelSupportsImage(model)` 门控（兼容 `model.input === undefined`），显式标注 `const content: UserMessage["content"] = request.images && request.images.length > 0 && activeModelSupportsImage(model) ? [{ type: "text", text: request.userPrompt }, ...request.images] : request.userPrompt;`（pins Review Focus #1 & #4）
  - `runGroupRouter(input)`：用 `composeRouterSystemPrompt(baseSystemPrompt, input.personaBody)` 拼装 `systemPrompt`；在 `controller`（`ROUTER_TIMEOUT_MS`）建立后的 `try` 块内、于 `runWithModelFallback` 回调中对首个支持视觉的候选（`input.complete` 存在或 `activeModelSupportsImage(input.models?.getModel(ref.provider, ref.modelId))`）做单次 memoize 懒加载 `loadRouterImageBlocks(..., { chatRoot: input.chatSandboxRoot, signal: controller.signal })`，仅当非空时传入 `request.images`（pins Review Focus #1, #2, #4）。

- [ ] **Step 1: Write failing tests in `test/group-router.test.ts`**
  - Test `composeRouterSystemPrompt(base, undefined)` and `composeRouterSystemPrompt(base, "   ")` return `base` byte-for-byte; with `personaBody` appends `\n\n<persona>\n...\n</persona>` (pins Review Focus #3 & #4).
  - Test `loadRouterImageBlocks`: loads valid static PNG/JPG from `chatRoot/inbound/` and legacy `mediaRoot/inbound/`; skips `.gif` and disguised GIF magic bytes; rejects `../` traversal, leaf symlinks, and intermediate directory symlinks (`inbound/sub -> ../other`); silently skips a corrupt/missing first file and still fills `maxImages` from subsequent valid images; returns `[]` when `maxImages <= 0` or `signal` already aborted (pins Review Focus #2).
  - Test `createRouterCompleter` & `runGroupRouter` multimodal gating and failover:
    - Vision candidate (`input: ["text", "image"]`) receives `content: [{ type: "text", ... }, { type: "image", ... }]`;
    - Fallback to text-only candidate (`input: ["text"]`) AND candidate with `input: undefined` both receive plain string `content` with zero `TypeError` (pins Review Focus #1);
    - Empty `imageRefs` sends plain string `content` and never invokes image loading (pins Review Focus #4);
    - `personaBody` is appended via `<persona>` in `systemPrompt`.
  - Test `agents/group-router/system.md` contract: keeps existing line 101 (`react`/`say_meme`/`[潜水]` forbidden) and line 105-109 (`hint` 3 regex anchors) intact; adds assertions verifying `<persona>` / 低清静态图预览、零内容权与零情绪权红线、以及 4 字情绪词仅限 `casual` 非主场纯轻拍。
- [ ] **Step 2: Run tests to verify FAIL**
  - Run: `node --test test/group-router.test.ts`
  - Expected: FAIL (`composeRouterSystemPrompt` / `loadRouterImageBlocks` missing, protocol assertions fail).
- [ ] **Step 3: Implement `src/app/router-images.ts`, update `src/app/group-router.ts`, `agents/group-router/system.md`, and `prompt/README.md`**
  - Create `src/app/router-images.ts` (≤ 95 LOC, zero Chinese model-visible strings).
  - Update `src/app/group-router.ts` (keep ≤ 530 LOC, well under 600 ratchet; zero inline Chinese strings).
  - Update `agents/group-router/system.md` with exact contract-safe edits (NO `react`, NO `say_meme`, NO `[潜水]`):
    - Line 3 opening: `你是无状态群聊前置路由器，无工具，结合 <persona> 档案、输入文本、可选本拍低清静态图预览与社交场信息，只输出一行合法 JSON（禁代码块与额外文字）。`
    - Line 38 (first line containing `` `hint`： ``, preserving all 3 regex anchors verbatim):
      `- 仅决策为 \`speaker\` 时按需附 \`hint\`：纯客观事实，≤120 字，禁写情绪、态度、说话建议，禁猜测未见图片画面（动图、超限图或纯文本兜底均属未见画面）。`
    - Under `## 可选字段 directive 与 applied`, explicitly add:
      - **零内容权与零情绪权**：`<persona>` 与低清图预览仅用于准入守门（不漏接角色熟领域、主场梗或撒娇求哄拍）与挑拍落袋形式刹车，严禁替发言层写切入角度、笑点、台词内容或情绪定调。
      - **4 字情绪词收窄门槛**：`trigger="direct"`、`trigger="followup"` 或明显命中 `<persona>` 熟领域、主场梗与情绪安抚的拍，严禁落袋 4 字情绪词指令；仅当 `trigger="casual"` 且属纯晒图、突发震惊或群友互聊里纯轻插一脚时，才落袋 4 字以内不成句情绪反应词。
  - Update `prompt/README.md:20` to note that `agents/group-router/system.md` base protocol stays constant while SSOT `<persona>` is appended at the tail for per-group/per-persona prefix caching, with per-candidate vision gating for beat static previews.
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck && npm run prompts && node --test test/group-router.test.ts test/no-embedded-prompts.test.ts`
  - Run: `npm run verify:fast` (verify LOC ratchets for `group-router.ts` & `router-images.ts`).
  - Expected: PASS.
- [ ] **Step 5: Commit Task 3**
  - `git1 add src/app/router-images.ts src/app/group-router.ts agents/group-router/system.md prompt/README.md test/group-router.test.ts`
  - `git1 commit -m "feat(router): 接入同源完整人格书、低清图直读与零内容权协议"`

---

### Task 4: 宿主 `group-direct-round` 与 `rounds` 极薄接线与全量验收

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `src/app/group-direct-round.ts:68-77,350-400` *(net ≤ 5 LOC; keep ≤ 600)*
- Modify: `src/app/rounds.ts:1515-1555` *(net ≤ 8 LOC; keep ≤ 1782)*
- Test: `test/group-direct-round.test.ts`

**Interfaces:**
- Consumes: `RunGroupRouterInput.{personaBody,imageRefs,mediaRoot,chatSandboxRoot}` from `./group-router.ts`
- Produces:
  - `GroupDirectCoordinatorDeps.runRouter` input adds optional `readonly imageRefs?: readonly string[]` (deduped static `inbound/*` refs collected from `actionable` via existing `structuredImageRefsOf`, capped generously at 8 so a corrupt first image never starves `loadRouterImageBlocks`'s `ROUTER_IMAGE_MAX = 4` valid budget)
  - `rounds.ts` resolves the already-bound per-beat `conv` (`pendingBurstMeta` / `pendingShardConv` before falling back to `conversationFor`), computes `activePersona` and SSOT `personaBody = routerPrompts.personas[activePersona]?.body ?? routerPrompts.persona` (zero `"默认"` literal!), passes `personaBody`, `mediaRoot: config.mediaRoot`, `chatSandboxRoot: chatSandboxRoot(config.sandboxRoot, input.chatKey)` into `runGroupRouter` (keeping `systemPrompt: routerPrompts.groupRouter,` literal intact for `test/short-opener.test.ts:252`).

- [ ] **Step 1: Write failing test in `test/group-direct-round.test.ts`**
  - Add test verifying that when `actionable` contains static image messages and quoted static images, `runRouter` receives deduplicated `inbound/*` `imageRefs` while `mediaOnly: "gif"` / `mediaOnly: "sticker"` / `.gif` refs are excluded; and when there are no static images, `imageRefs` is omitted (`undefined`).
- [ ] **Step 2: Run test to verify FAIL**
  - Run: `node --test test/group-direct-round.test.ts`
  - Expected: FAIL (`imageRefs` not passed to `runRouter`).
- [ ] **Step 3: Wire `imageRefs` in `src/app/group-direct-round.ts` and SSOT `personaBody` + sandbox media roots in `src/app/rounds.ts`**
  - In `src/app/group-direct-round.ts:68-77` & `runRouter` call site：新增 `readonly imageRefs?: readonly string[]`，用 `const imageRefs = [...new Set(actionable.flatMap(structuredImageRefsOf))].filter((r) => r.startsWith("inbound/")).slice(0, 8);` 仅非空时传入 `imageRefs`（净增 ≤ 5 行）。
  - In `src/app/rounds.ts:1515-1555`：
    - Unconditionally resolve per-beat bound `conv`:
      `const conv = (input.mustAnswer ? pendingBurstMeta.get(input.chatKey)?.conv : pendingShardConv.get(input.chatKey)) ?? pendingBurstMeta.get(input.chatKey)?.conv ?? pendingShardConv.get(input.chatKey) ?? (await conversationFor(input.chatKey));`
    - Compute `const activePersona = personaOf(mappingKeys.get(String(conv.id)) ?? input.chatKey);` and `const personaBody = routerPrompts.personas[activePersona]?.body ?? routerPrompts.persona;` (pins Review Focus #3, zero Chinese literal).
    - Pass `conversationFor: async () => conv` & `personaOf: () => activePersona` into `planRouterPacingForChat` (eliminating redundant `ChatsDoc` lookup & split-brain).
    - Keep `systemPrompt: routerPrompts.groupRouter,` intact and add `personaBody`, `mediaRoot: config.mediaRoot`, `chatSandboxRoot: chatSandboxRoot(config.sandboxRoot, input.chatKey)` into `runGroupRouter` (净增 ≤ 6 行).
- [ ] **Step 4: Run full verification, LOC/strict-TS gate & prompt inspection**
  - Run: `npm run typecheck && npm run prompts && npm run verify:fast && npm run verify:harness && npm test && npm run verify:gate`
  - Run: `npm run prompt:inspect -- --matrix --all-personas` (confirm zero P0/P1 regressions).
  - Expected: ALL PASS (including `rounds.ts ≤ 1782`, `group-direct-round.ts ≤ 600`, `group-router.ts ≤ 600`, and zero strict TS ratchet regression).
- [ ] **Step 5: Commit Task 4**
  - `git1 add src/app/group-direct-round.ts src/app/rounds.ts test/group-direct-round.test.ts`
  - `git1 commit -m "feat(rounds): 贯通Router同源人格书与静态图引用接线"`
