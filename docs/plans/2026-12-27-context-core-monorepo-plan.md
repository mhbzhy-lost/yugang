# 零人格逻辑主鱼 → 零工具纯净 Speaker 反转架构、`@yugang/context` Monorepo 与 `prompt/messages/*.jsonc` 实施计划

> **For agentic workers:** Implement this plan task-by-task in order inside an isolated git worktree (e.g. `/tmp/yugang-context-speaker`, branch `feat/brain-speaker-context-core`, branched from current `main` ≥ `6e8cc717`). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在仓内通过 npm workspaces 独立出私有核心上下文包 `packages/context`（`@yugang/context`，不发布），顺手将 `prompt/messages/*.md` 全部升级为支持 1 层分组与 `//` 注释、编辑器原生高亮折叠的 `prompt/messages/*.jsonc` 结构化 KV 表，并单轨将群聊（自由拍 + `@` 必答拍 + 异步回注）重构为**「零人格客观主鱼（完整上下文 + 多模态 + 工具/记忆 → 仅输出消息关联、隐式指代解析、画面/工具客观事实，且交棒即终止无二次模型往返）→ 零工具纯文本短上下文 Speaker（加载完整人格书与 `engage.md` 开口分寸，原生兼容百炼 `qwen-flash-character` 等角色扮演模型，直面原始群聊与逻辑简报做人格反馈）」**，彻底拆除旧单跳 `[潜水]` 自判与 `style-hint` / `group-presence` / `fishConfig.style` 补丁层（零 v1/v2 双轨、零向前兼容开关），私聊保持原直连不变，并产出双路 V0 真实原话簿离线回放基线。

**Architecture:**
1. **独立核心上下文包 `@yugang/context`（`packages/context/`，零反向依赖 `src/`、零 IO、零内嵌模型文案、Node 26 零构建直跑 `.ts`）**：统一掌管群聊双视图上下文内核——客观场感与 1v1 状态机（含我方最近 3–5 句原话环）、主鱼《情境简报》（`SituationBrief`）的 Schema 校验与防伪清洗、纯净 Speaker 2.5k–4.5k tokens 有界上下文组装（`maxChars = 4200` 保守适配 8,192 窗口如 `qwen-flash-character`，全部中文标题与标签经 `ContextTemplates` 从宿主 `prompt/messages/*.jsonc` 注入）、以及零工具 Speaker 纯文本输出解析器（`parseSpeakerOutput`）。
2. **`prompt/messages/*.jsonc` 结构化 KV 文案表**：用零依赖、带词法重名键检测与行号报错的严格 JSONC 解析器替换伪 Markdown 平铺 `key: text` 解析；允许 1 层领域分组对象（`{ "group": { "key": "text" } }` 自动展平到唯一全局 `messages[key]`），每个分组与 key 均可写 `//` 注释说明含义与消费方；长篇散文提示词（`runtime.md`、`scenes/*.md`、`personas/*/*.md`、`frames/*.md`、`guides/*.md`）保持 `.md`。
3. **群聊主鱼 = 零人格客观大脑（`models.main`）**：群聊会话不加载 `persona.md` / `lore.md` / `group.md` / `engage.md` / `conduct`，仅保留完整历史上下文、群档案、长期记忆（被动抽取）、特别关注、多模态看图能力与 **4 个纯认知/交棒工具（`look` / `video` / `dispatch` / `submit_situation_brief`，群聊主鱼不挂 `say_*` / `react` / `config`）**。`submit_situation_brief` 对 `ignore` 与 `handoff` 一律返回 `pi-durable` 的 **`{ control: { terminate: true } }`**，保证主鱼交棒后本轮立刻收束、绝不再发起第二次多余模型请求。
4. **零工具纯净 Speaker = 一次性短上下文人格发声层（`models.speaker`，未配默认复用 `models.main`）**：当主鱼交棒（或 `@` 必答轮兜底）时，在 `rounds.ts` 的 `try` 块内（`clearSeenLinks(subId)` 与释放 `inFlight` 之前）同步调用 `runGroupSpeaker`——经 `runWithModelFallback` 直调单轮纯文本补全（**零 `tools` 参数、零 Function Calling**，原生适配百炼 `qwen-flash-character` 及任意无工具 RP/通用模型，共享候选链熔断器）；System 拼完整人格书 + `engage.md` + 按当前 Speaker 模型判定的 `conduct`（`isUncensoredModelOf`）+ `agents/group-speaker/system.md`；User 由 `@yugang/context` 在 `maxChars = 4200` 硬预算内拼装。输出经 `parseSpeakerOutput` 解析后 100% 过宿主 `validateOutbound` + 本轮 `seen-links` 白名单 + 密钥防泄 + `say-shared` 引用去重 + `fish.enqueue(..., { recordTranscript: true })` 入队（自动写原话簿 `chatlog` 与 `fish.outbound`）并记入轮级 `spokenTexts`/`onSayCall`/`firstSpeakAt`；若 Speaker 真实发言，向主鱼 `conv` 追加一条 assistant-role 的自定义模型可见 write entry（`fish.speaker_reply`，配合 `compact.ts` 精确防双计），沉默时零出站、零 `[潜水]` 入史。

**Tech Stack:** TypeScript 5.9 (`strict: true`, `nodenext`), Node 26 native strip-types (`node --test`), npm workspaces (`"private": true`), JSONC (零外部依赖严格解析), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `scripts/itbed/replay.ts`。

**Spec:** 本会话确认的六项架构决议：① 仓内 npm workspaces 私有包 `packages/context`（`@yugang/context`，不发布）；② 将 `prompt/messages/*.md` 迁为可分组、可写 `//` 注释的 `prompt/messages/*.jsonc` 结构化 KV 表；③ 反转架构：主鱼零人格仅做完整上下文关联/隐式指代解析/多模态与工具取证，Speaker 加载完整人格书与开口分寸反馈；④ 门控为「主鱼客观粗筛 + Speaker 人格终判」，模型角色保留 `models.main` 作主鱼、新增可选 `models.speaker`（未配复用 `main`）；⑤ Speaker 采用零工具纯文本协议（V0 仅纯文字 + 空行拆气泡 + 可选 `[引用:id]` + 自由拍 `[沉默]`，原生兼容百炼 `qwen-flash-character` 8k 纯文本无工具规格，先仅切群聊、私聊保持直连）；⑥ 单轨直接切换，不要 v1/v2 双轨与向前兼容开关，并严格遵守 `main`（`6e8cc717`）AST 字面量棘轮门禁。

## Global Constraints

- **单向依赖红线**：`packages/context/src/**` 严禁 `import` 仓库 `src/**` 或任何第三方运行库（由 `packages/context/test/boundary.test.ts` 机械守卫）；`src/` 一律通过包名 `@yugang/context` 导入。
- **零构建直跑与容器锁文件同步**：根 `package.json` 声明 `"workspaces": ["packages/*"]` 并刷新 `package-lock.json`（本地验一次 `npm ci` 确保容器 `docker/entrypoint.sh` 无缝建软链）；`packages/context/package.json` 声明 `"private": true`、`"type": "module"`、`"exports": { ".": "./src/index.ts" }`；`scripts/itbed/launch.ts` 同步软链 `"packages"`。
- **JSONC 文案与 AST 棘轮门禁**：
  - `prompt/messages/` 仅允许登记在 `PROMPT_MESSAGE_FILES` 中的 `.jsonc` 文件（严禁 `.json` 或遗留 `.md`）；`prompt/` 其余目录继续严禁 `.json` 与 `.jsonc`；
  - JSONC 解析器严格支持 `//`、`/* */`、尾逗号、字符串内 `https://...` / `/* ... */` / `\"` 零误剥离、1 层分组对象展平，并做**词法级同文件/跨分组/跨文件重名键报错（带行号）**；
  - `src/**/*.ts` 与 `packages/context/src/**/*.ts` 零未登记模型中文/长英文文案字面量；删旧代码时同步清理 `test/helpers/literal-guard.ts` 与 `test/helpers/literal-guard.allow.json`（`unallowedViolations === 0 && staleAllowEntries === 0`）。
- **零 v1/v2 双轨与向前兼容**：彻底删除 `src/egress/style-hint.ts`、`test/style-hint.test.ts`、`src/channel/group-presence.ts`、`test/group-presence.test.ts`、`prompt/messages/style-hints.{md,jsonc}`（语音 3 键迁入 `round-input.jsonc`）、`fishConfig.style`、`style_hint_*`、`group_self_gate_hint`、`presence_*`、`engage_policy_multi_topic`、`hostStyleTailLines`、`streakBraked` 与群聊 `[潜水]` 自判；**但保留 `config-schema.ts`/`config.ts` 中对线上存量 `models.planner` 残留的宽容忽略**（防线上配置拒启，非 v1/v2 开关）。
- **每提交原子全绿（禁止中间断档）**：Task 1–5 全部为纯增量搭建，**不破坏既有群聊工具面与任何存量测试**；Task 6 一次性原子切换群聊工具面、主鱼段序、Speaker 接线、旧层拆除与全部受影响测试对齐，确保每个 Task 提交时 `npm test` 均全绿可 bisect。
- **主鱼零人格与 Speaker 零工具红线**：群聊主鱼零 `persona`/`lore`/`engage`/`conduct`、工具面恰好 4 个 `["look", "video", "dispatch", "submit_situation_brief"]`（`say_*`/`react` 保留根注册供私聊使用，群聊经 `sessionToolChangeFor` 静态剔除）；`submit_situation_brief` 必设 `control: { terminate: true }`；群聊零出口补跑门（`shouldNudgeZeroEgress`）对群聊直接短路（私聊保留）；群聊 Speaker 零 `tools` 参数、`maxChars = 4200` 硬预算、出站必经 `validateOutbound` + 本轮 `seen-links` 白名单 + 密钥防泄 + 引用去重。
- **受保护区与提交纪律**：编辑任何 Tier-B 受保护文件（`tsconfig.json`、`AGENTS.md`、`spec/**`、`rules/**`、`scripts/referee/**`、`test/tools.test.ts`、`test/prompt-guard.test.ts`、`test/model-input-templates.test.ts`）时**在编辑与门禁命令均带 `YUGANG_ALLOW_PROTECTED_EDIT=1`**（遵循 `evolve-referee`）；严守 `loc_ratchet.overrides`（`src/app/state.ts ≤ 787`、`src/app/rounds.ts ≤ 1782`，新逻辑放独立模块与 `packages/context/`）；提交格式 `type(scope): 中文祈使句`（优先 `git1`，无 AI 署名）。

## Review Focus

1. **JSONC 解析器边界与重名键严格拦截（Task 2）**：字符串值内含 `"https://example.com"`、`"/* 不是注释 */"`、转义引号 `\"`、`//`、`/* */` 与尾逗号零误伤；同一 `.jsonc` 同组或跨组重复叶 key、非字符串值、≥2 层嵌套、非法 key 字符或空文本值一律抛错带行号；`prompt/messages/` 残留 `.md` 或根目录残留 `messages.md` 均拒启。
2. **主鱼 `control.terminate` 单次模型请求与零出口补跑防误触（Task 4 & Task 6）**：主鱼调 `submit_situation_brief`（无论 `ignore` 还是 `handoff`）后 `pi-durable` 立刻终止该轮（**严格 1 次 assistant 模型请求，绝不二次拉模型**）；群聊 `@` 必答轮与自由拍均不再误触 `shouldNudgeZeroEgress`（私聊 `@`/普通轮零出口补跑 100% 保持原样）。
3. **零工具纯文本 Speaker 解析、8k 预算、本轮 `seen-links` 生命周期与安全防线（Task 1, Task 5 & Task 6）**：`parseSpeakerOutput` 正确处理 `[沉默]`、空行/换行拆气泡 ≤3 条、行首 `[引用:102]`（复用 `triggerOf(subId).quoteIds` 按轮校验）；超 `maxChars = 4200` 优先裁最旧群聊、保留本拍与《情境简报》；`runGroupSpeaker` 在 `rounds.ts` `clearSeenLinks(subId)` 与释放 `inFlight` **之前**执行，主鱼工具核实的外链放行、未核实外链/密钥硬拒绝；`models.speaker` 与 `models.main` 共享熔断键 `provider/modelId`（上游挂断时联合熔断，显式接受该取舍）。
4. **Speaker 出站记账、主鱼 `[我方发出]` 回写与 `compact.ts` 防双计（Task 5 & Task 6）**：Speaker 发出的每条气泡通过 `fish.enqueue(..., { recordTranscript: true })` 落原话簿 `chatlog`（`outboundOriginOf === "say"`）与 `fish.outbound`，同步更新轮级 `spokenTexts`/`totalSayCount`/`firstSpeakAt`/`onOutcome(spoke)`/`lastOutcomeByChat`；同时往主鱼 `conv` 写入一条 assistant-role 模型可见 write entry（`fish.speaker_reply`，与 `terminate: true` 配合无连续 assistant role 冲突、无挂起 user 触发 `continue`），并在 `src/compact.ts` 四处口径去重防双计；Speaker 沉默时零出站、零 `[潜水]` 写入任何历史。
5. **私聊零破坏、AST 零硬编码与 Monorepo 全门禁覆盖（Task 1, Task 6 & Task 7）**：私聊系统段与工具面 100% 零回归；`packages/context/test/boundary.test.ts` 守卫零反向导入 `src/`；`scripts/referee/slots/06-full-gate.ts` 与 `spec/architecture.json` 纳入 `packages/*/test/*.test.ts`；`test/no-embedded-prompts.test.ts` 零未登记与零过期条目；`npm run prompts`、`npm run prompt:inspect`、`npm run typecheck`、`npm test`、`verify:fast`、`verify:gate` 全绿。

---

## File Structure

- **Create (`@yugang/context` 独立私包):**
  - `packages/context/package.json` — `@yugang/context` 私有包声明（`exports: { ".": "./src/index.ts" }`）。
  - `packages/context/src/{types,social-state,brain-contract,speaker-context,system-reminder,index}.ts` — 纯逻辑双视图上下文内核。
  - `packages/context/test/{social-state,brain-contract,speaker-context,system-reminder,boundary}.test.ts` — 全套纯单测与零反向依赖守卫（`strict: true`）。
- **Create / Migrate (`prompt/messages/*.jsonc` 结构化 KV):**
  - `src/prompt/jsonc.ts` — 零依赖严格 JSONC 词法解析与重名键检测模块。
  - `prompt/messages/{round-input,style-hints,egress-errors,context-memory,subagents,human-commands}.jsonc` — 分组带注释 KV 表（`style-hints.jsonc` 仅过渡保留至 Task 6 删除）。
  - `test/prompt-jsonc.test.ts` — JSONC 边界单测。
- **Create (群聊大脑/发声资产、交棒工具与执行器):**
  - `agents/group-brain/system.md`、`agents/group-speaker/system.md`
  - `src/tools/submit_situation_brief/{TOOL.md,schema.json,tool.ts,messages.json}`
  - `src/app/group-speaker.ts`、`src/egress/voice-hint.ts`、`test/group-speaker.test.ts`、`test/submit-situation-brief.test.ts`
- **Delete (Task 2 删旧 `.md`；Task 6 删旧单跳补丁层):**
  - Task 2：`prompt/messages/{round-input,style-hints,egress-errors,context-memory,subagents,human-commands}.md`
  - Task 6：`src/egress/style-hint.ts`、`test/style-hint.test.ts`、`src/channel/group-presence.ts`、`test/group-presence.test.ts`、`prompt/messages/style-hints.jsonc`
- **Modify:**
  - Monorepo 与门禁：`package.json`、`package-lock.json`、`tsconfig.json`、`spec/architecture.json`、`scripts/referee/slots/06-full-gate.ts`、`scripts/itbed/launch.ts`、`AGENTS.md`、`prompt/README.md`、`test/helpers/literal-guard.ts`、`test/helpers/literal-guard.allow.json`。
  - 文案加载器：`src/prompt/messages.ts`、`src/prompt/index.ts`、`src/prompt/engage-profile.ts`、`scripts/prompts.ts`。
  - 模型与配置：`src/model/config-schema.ts`、`src/model/config.ts`、`src/app/state.ts`、`src/tools/config/{tool.ts,schema.json,TOOL.md,messages.json}`、`config/models.example.json`、`src/fish-config.ts`、`fish.config.example`。
  - 工具面、轮引擎与换页：`src/tools/loader.ts`、`src/tools/types.ts`、`src/tools/catalog.ts`、`src/fish/tool-surface.ts`、`src/fish/extension.ts`、`src/fish/prompt-inspect/inspect.ts`、`prompt/scenes/group.md`、`src/zero-egress-nudge.ts`、`src/app/rounds.ts`、`src/app/runtime.ts`、`src/app/replay-hooks.ts`、`src/inbound/pipeline.ts`、`src/qq/round-input.ts`、`src/compact.ts`、`scripts/style-eval.ts`、`scripts/e2e-prompt-behavior.ts`、`scripts/itbed/chatlog-replay.ts`。
  - 对齐单测：Task 2 对齐 `test/{prompts,group-member-meta,subagent-frames-external,news-agent,watch-command}.test.ts`；Task 6 全面对齐所有受群聊工具面/删除旧层影响的测试（含 `test/{fish-config-schema,config-tool,tools,static-tool-surface,prompts,prompt-inspect,prompt-guard,model-input-templates,round-guard,round-image-strip,compact,durable,say-words-bubbles,channel-core-coupling,zero-egress-nudge,style-replay-mock,no-embedded-prompts}.test.ts` 等全部由 `npm test` 检出的群聊集成测试）。

---

### Task 1: 搭建 Monorepo 脚手架与 `@yugang/context` 独立纯核心包

**Depends on:** `none`

**Files:**
- Modify: `package.json`, `tsconfig.json` *(Tier-B 受保护)*, `spec/architecture.json` *(Tier-B 受保护)*, `scripts/referee/slots/06-full-gate.ts` *(Tier-B 受保护)*, `scripts/itbed/launch.ts:390-405`
- Create: `packages/context/package.json`
- Create: `packages/context/src/{types,social-state,brain-contract,speaker-context,system-reminder,index}.ts`
- Test: `packages/context/test/{social-state,brain-contract,speaker-context,system-reminder,boundary}.test.ts`

**Interfaces:**
- Produces (exported from `@yugang/context`):
  - `ContextMessage`、`ThreadLink`、`ImplicitReference`、`SituationBrief`、`SocialSnapshot`、`SelfUtterance`、`ContextTemplates`、`SpeakerInputPacket`、`ParsedSpeakerOutput`
  - `createSocialStateTracker(opts?: { windowMs?: number; maxSelfUtterances?: number }): SocialStateTracker`
  - `validateSituationBrief(raw: unknown, allowedMsgIds: ReadonlySet<string>): { ok: true; brief: SituationBrief } | { ok: false; error: string }`
  - `buildFallbackBrief(items: readonly ContextMessage[], fallbackTopic: string): SituationBrief`
  - `renderSelfUtteranceFeedback(input: { texts: readonly string[]; actions?: readonly string[] }, prefix: string): string | undefined`
  - `renderSpeakerUserPrompt(packet: SpeakerInputPacket, templates: ContextTemplates, options: { nonce: string; maxChars?: number }): string`（默认 `maxChars = 4200`，超预算优先裁最旧群聊、保留本拍与《情境简报》；中和伪控制标签）
  - `parseSpeakerOutput(rawText: string, allowedMsgIds: ReadonlySet<string>, options: { silentToken: string; replyPrefix: string; maxBubbles?: number }): ParsedSpeakerOutput`
  - `wrapSystemReminder`、`appendHostTailLine`、`SYSTEM_REMINDER_OPEN`、`SYSTEM_REMINDER_CLOSE`

- [ ] **Step 1: 配置 npm workspaces、更新门禁配置并编写五组失败单测**

  1. 根 `package.json` 新增 `"workspaces": ["packages/*"]`，`"test"` 更新为 `node --test "test/*.test.ts" "packages/*/test/*.test.ts"`；
  2. 在 `YUGANG_ALLOW_PROTECTED_EDIT=1` 下更新：`tsconfig.json` `include` 加 `"packages/context/src/**/*.ts"` 与 `"packages/context/test/**/*.ts"`；`spec/architecture.json` 的 `docs.tracked_path_prefixes` 加 `"packages/"`、`anti_cheat.test_globs` 加 `"packages/*/test/*.test.ts"`、`typecheck.ratchet_include` 加 `"packages/*/src/**/*.ts"` 与 `"packages/*/test/**/*.ts"`；`scripts/referee/slots/06-full-gate.ts:21` 测试参数同步纳入 `"packages/*/test/*.test.ts"`（S9）；`scripts/itbed/launch.ts:397` 软链数组加 `"packages"`；
  3. 创建 `packages/context/package.json` 并运行 `npm install` 刷新 `package-lock.json` 与 `node_modules/@yugang/context` 软链；
  4. 编写 `packages/context/test/{social-state,brain-contract,speaker-context,system-reminder,boundary}.test.ts` 失败用例（`boundary.test.ts` 扫描 `packages/context/src/**/*.ts` 断言零 `src/` 相对导入与零外部运行库导入，覆盖 S9）。

- [ ] **Step 2: 运行新包单测确认红灯**

  Run: `node --test "packages/context/test/*.test.ts"`
  Expected: FAIL。

- [ ] **Step 3: 实现 `packages/context/src/{types,social-state,brain-contract,speaker-context,system-reminder,index}.ts`**

  全部纯 TypeScript、零 `src/` 导入、零 IO、零硬编码中文提示词、`strict: true` 零告警。

- [ ] **Step 4: 验证新包单测、严格类型检查与 `npm ci` 锁文件一致性**

  Run: `node --test "packages/context/test/*.test.ts" && npm run typecheck && npm test`
  Expected: PASS（全仓 0 失败）。

- [ ] **Step 5: Commit**

  ```bash
  git1 add package.json package-lock.json tsconfig.json spec/architecture.json scripts/referee/slots/06-full-gate.ts scripts/itbed/launch.ts packages/context/
  git1 commit -m "feat(context): 建立 monorepo 私有上下文核心包 @yugang/context"
  ```

---

### Task 2: 将 `prompt/messages/*.md` 升级为结构化 `prompt/messages/*.jsonc` KV 表

**Depends on:** `none`

**Files:**
- Create: `src/prompt/jsonc.ts`, `test/prompt-jsonc.test.ts`
- Create: `prompt/messages/{round-input,style-hints,egress-errors,context-memory,subagents,human-commands}.jsonc`
- Delete: `prompt/messages/{round-input,style-hints,egress-errors,context-memory,subagents,human-commands}.md`
- Modify: `src/prompt/messages.ts`, `src/prompt/index.ts`, `scripts/prompts.ts`, `prompt/README.md`, `AGENTS.md` *(Tier-B 受保护)*
- Modify (隐藏 `.md` 消费方对齐，S8): `test/prompts.test.ts`, `test/group-member-meta.test.ts:926`, `test/subagent-frames-external.test.ts:29-33,128-129`, `test/news-agent.test.ts:751`, `test/watch-command.test.ts:276-278`

**Interfaces:**
- Produces (`src/prompt/jsonc.ts`):
  - `export function parseJsoncMessageTable(raw: string, path?: string): { readonly entries: readonly { readonly key: string; readonly text: string; readonly line: number; readonly group?: string }[]; readonly table: Record<string, string> }`（支持 `//`、`/* */`、尾逗号、字符串内 `https://...`/`/* */`/`\"` 不误剥、1 层分组展平、**词法级同文件/跨分组重复叶 key 报错带行号**、叶 key 符合 `/^[a-z][a-z0-9_]*$/` 且值非空）。
- Produces (`src/prompt/messages.ts`):
  - `PROMPT_MESSAGE_FILES` 切为 6 个 `.jsonc`；`loadMessageDir` 与 `parseMessageTable` 切至 `parseJsoncMessageTable`；目录内出现 `.md` 或 `.json` 一律拒启。

- [ ] **Step 1: 编写 `test/prompt-jsonc.test.ts` 并对齐 `.md` 路径断言（先红，覆盖 Review Focus #1 与 S8）**

  覆盖注释/尾逗号/URL 字符串/1 层分组展平/文件内重复 key 报错带行号/2 层嵌套拒收/空值拒收，并同步 `test/{prompts,group-member-meta,subagent-frames-external,news-agent,watch-command}.test.ts`。

- [ ] **Step 2: 运行定向单测确认红灯**

  Run: `node --test test/prompt-jsonc.test.ts test/prompts.test.ts test/group-member-meta.test.ts test/subagent-frames-external.test.ts test/news-agent.test.ts test/watch-command.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/prompt/jsonc.ts` 并将全部 6 个 `prompt/messages/*.md` 迁为按模块分组带注释的 `.jsonc`**

  - 实现 `src/prompt/jsonc.ts` 并接入 `src/prompt/messages.ts` / `src/prompt/index.ts`；
  - 将 6 个 `.md` 完整无损迁移为分组带中文 `//` 用途注释的 `.jsonc`（尤其 `subagents.jsonc` 按 `worker` / `draw` / `research` / `browser` / `news` / `download` / `eh` / `meme_ingest` / `coding` 分组），并断言展平后的全部 777 个 key→text 与旧版逐字一致；
  - 删除旧 `prompt/messages/*.md`，同步更新 `scripts/prompts.ts`、`prompt/README.md` 与 `AGENTS.md`（`YUGANG_ALLOW_PROTECTED_EDIT=1`）。

- [ ] **Step 4: 验证 Prompt 审计、AST 门禁与全量单测**

  Run: `npm run prompts && npm run typecheck && npm test`
  Expected: PASS（全仓 0 失败）。

- [ ] **Step 5: Commit**

  ```bash
  git1 add src/prompt/jsonc.ts src/prompt/messages.ts src/prompt/index.ts prompt/messages/ scripts/prompts.ts prompt/README.md AGENTS.md test/prompt-jsonc.test.ts test/prompts.test.ts test/group-member-meta.test.ts test/subagent-frames-external.test.ts test/news-agent.test.ts test/watch-command.test.ts
  git1 commit -m "refactor(prompt): 将中心文案表升级为分组带注释的 JSONC 格式"
  ```

---

### Task 3: 新增可选 `models.speaker` 角色与群聊大脑/零工具发声资产

**Depends on:** `Task 2`

**Files:**
- Create: `agents/group-brain/system.md`, `agents/group-speaker/system.md`
- Modify: `src/model/config-schema.ts:94-114`, `src/model/config.ts` *(全部角色接线点，S4)*, `src/app/state.ts:310-340` *(注意 LOC ≤ 787，M5)*
- Modify: `src/tools/config/{tool.ts,schema.json,TOOL.md,messages.json}`, `config/models.example.json`
- Modify: `src/prompt/index.ts`, `scripts/prompts.ts`, `prompt/messages/round-input.jsonc`
- Test: `test/models.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces:
  - `src/model/config-schema.ts` & `src/model/config.ts`: 新增可选角色 `"speaker"`（覆盖 `GroupModelRole`、`byGroup`、`fallbacks.speaker`、`shared()` 实例复用；**保留线上 `models.planner` 宽容忽略分支不动**，S5）；
  - `src/app/state.ts`: `speakerCandidatesForChat(chatKey: string): readonly SubagentModelRef[]`（优先返回该群 `speaker` + `fallbacks.speaker`，未配自动回落该群 `main` + `fallbacks.main`）；
  - `src/prompt/index.ts`: `AGENT_FILES` 注册 `"group-brain/system.md"` 与 `"group-speaker/system.md"`，暴露 `prompts.groupBrain` 与 `prompts.groupSpeaker`。

- [ ] **Step 1: 为 `models.speaker` 全量角色解析与新提示词资产编写失败单测**

  更新 `test/models.test.ts`（含全局、`byGroup`、`fallbacks.speaker` 与缺省回落 `main` 及存量 `planner` 仍宽容忽略）与 `test/prompts.test.ts`。

- [ ] **Step 2: 运行定向单测确认红灯**

  Run: `node --test test/models.test.ts test/prompts.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `models.speaker` 角色、两份系统提示词与 `round-input.jsonc` 新分组**

  - 补全 `src/model/config.ts` / `config-schema.ts` / `state.ts` / `tools/config/` / `config/models.example.json` 的 `speaker` 角色支持；
  - 编写 `agents/group-brain/system.md`：包含 ① **完整的群聊消息行协议（`[m:id][标签] 昵称(QQ): 正文`、`[引用原文][m:id]`、群主/管理员/头衔/特别关注/主人标签语义，S6）**；② 零人格客观分析与工具取证（`look`/`video`/`dispatch`）；③ 相关图片/视频用 1 句客观视觉事实写入 `backgroundFacts`；④ `threads` 话题关联与 `references` 隐式指代解析；⑤ 纯无关噪音 `action: "ignore"`，其余及 `@`/异步回注统一 `action: "handoff"`；
  - 编写 `agents/group-speaker/system.md`：零工具纯文本协议（自由拍沉默只输出 `[沉默]`、直接按人设说话、空行拆气泡 ≤3、可选行首 `[引用:id]`、`@` 必答不许沉默、严禁翻译腔与自爆机制）；
  - 在 `prompt/messages/round-input.jsonc` 新增 `"brain_speaker_context"` 分组托管全部 `ContextTemplates` 键与必答重试文案（同步更新 `src/prompt/index.ts`）。

- [ ] **Step 4: 验证单测、Prompt 审计、类型检查与全量测试**

  Run: `npm run prompts && npm run typecheck && npm test`
  Expected: PASS（全仓 0 失败）。

- [ ] **Step 5: Commit**

  ```bash
  git1 add agents/group-brain/ agents/group-speaker/ src/model/ src/app/state.ts src/tools/config/ config/models.example.json src/prompt/index.ts scripts/prompts.ts prompt/messages/round-input.jsonc test/models.test.ts test/prompts.test.ts
  git1 commit -m "feat(model,prompt): 新增 speaker 角色与群聊大脑及零工具发声资产"
  ```

---

### Task 4: 新增 `submit_situation_brief` 四件套工具（纯增量，不破既有群聊面）

**Depends on:** `Task 1`, `Task 3`

**Files:**
- Create: `src/tools/submit_situation_brief/{TOOL.md,schema.json,tool.ts,messages.json}`
- Create: `test/submit-situation-brief.test.ts`
- Modify: `src/tools/loader.ts`, `src/tools/types.ts`, `src/fish/tool-surface.ts`, `src/tools/catalog.ts`
- Modify: `test/tools.test.ts` *(Tier-B 受保护)*

**Interfaces:**
- Consumes: `@yugang/context` (`validateSituationBrief`, `SituationBrief`), `RoundTrigger.quoteIds`（经 `deps.triggerOf?.(subId)?.quoteIds` 按轮获取，绝不按 `convId` 混用，S3）。
- Produces:
  - `src/tools/submit_situation_brief/tool.ts`：
    - 校验入参（用当前轮 `quoteIds` 作 `allowedMsgIds` 剔除伪造 id），合法时经 `deps.onSituationBrief?.(subId, brief)` 写入本轮交棒槽；
    - **关键（C1）**：无论 `action === "ignore"` 还是 `"handoff"`，成功校验后**必须返回 `{ output: ..., control: { terminate: true } }`**，让 `pi-durable` 立刻结束本轮、绝不再发第二次主鱼模型请求；校验失败返回 `isError: true` 且不设 `terminate` 供模型原地纠错。
  - **增量隔离（C4）**：本 Task 仅将 `submit_situation_brief` 登记进 `FACTORIES`、`skipsSeenLinkHarvest` 与静态白名单排除（暂不从线上群聊会话剔除 `say_*`/`react`，待 Task 6 与 Speaker 接线同提交原子切换），保证本 Task 提交时全仓 `npm test` 100% 绿灯。

- [ ] **Step 1: 编写 `test/submit-situation-brief.test.ts` 并更新 `test/tools.test.ts`（覆盖 C1、S3）**

  覆盖：① 合法 `handoff`/`ignore` 调用后写入 `onSituationBrief(subId, brief)` 且返回 `control: { terminate: true }`；② 在真实 `pi-durable` 最小测试桩中验证主鱼调完 `submit_situation_brief` 后**严格仅触发 1 次 assistant 模型请求**；③ 伪造不在 `trigger.quoteIds` 内的 `msgId` 被剥离；④ 非法 `action` 返回 `isError: true` 且不设 `terminate`；⑤ `skipsSeenLinkHarvest("submit_situation_brief") === true` 与四件套契约通过；⑥ `test/no-embedded-prompts.test.ts` 零违规。

- [ ] **Step 2: 运行定向单测确认红灯**

  Run: `node --test test/submit-situation-brief.test.ts test/tools.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `submit_situation_brief` 四件套并登记进 `loader.ts` / `tool-surface.ts` / `catalog.ts`**

  全部面向模型回执文案放 `src/tools/submit_situation_brief/messages.json`（零代码内嵌中文）；`catalog.ts` 先对私聊与旧群聊隔离 `submit_situation_brief` 直至 Task 6 原子切入。

- [ ] **Step 4: 验证全量门禁与单测（保证可 bisect）**

  Run: `npm run prompts && npm run typecheck && npm test`
  Expected: PASS（全仓 0 失败）。

- [ ] **Step 5: Commit**

  ```bash
  git1 add src/tools/submit_situation_brief/ src/tools/loader.ts src/tools/types.ts src/tools/catalog.ts src/fish/tool-surface.ts test/submit-situation-brief.test.ts test/tools.test.ts
  git1 commit -m "feat(tools): 新增带轮次终止控制的 submit_situation_brief 交棒工具"
  ```

---

### Task 5: 实现零工具纯净 Speaker 宿主执行器 `src/app/group-speaker.ts`

**Depends on:** `Task 1`, `Task 3`, `Task 4`

**Files:**
- Create: `src/app/group-speaker.ts`
- Create: `src/egress/voice-hint.ts`
- Create: `test/group-speaker.test.ts`

**Interfaces:**
- Consumes: `@yugang/context` (`renderSpeakerUserPrompt`, `parseSpeakerOutput`, `SpeakerInputPacket`, `ContextTemplates`), `src/model/fallback.ts` (`runWithModelFallback`), `src/subagents/runner.ts` (`usageEntryOf`), `src/egress/policy.ts` (`validateOutbound`), `src/egress/seen-links.ts` (`extractLinks`, `seenLinksOf`), `src/tools/say-shared.ts`（引用去重与 `enqueueOutbound` / `fish.enqueue(..., { recordTranscript: true })`）。
- Produces (`src/app/group-speaker.ts`):
  - `export interface RunGroupSpeakerResult`: `{ readonly spokenTexts: readonly string[]; readonly firstSpeakAt?: number; readonly usage: readonly UsageEntry[]; readonly model?: string; readonly silent: boolean; readonly error?: string }`
  - `export async function runGroupSpeaker(input: RunGroupSpeakerInput): Promise<RunGroupSpeakerResult>`
    - 行为契约：
      1. **纯净 System Prompt**：`persona.body` + `persona.lore` + `persona.scenes.group` + `persona_engage_heading` + `persona.engage` + **按当前选中 Speaker 模型经 `isUncensoredModelOf(chatKey, activeModel)` 判定的 `conduct`**（S6）+ `prompts.groupSpeaker`；
      2. **零工具纯文本调用**：经 `runWithModelFallback` 调单轮 `completeSimple`/`streamSimple`（**绝不传 `tools` / `tools: undefined`**，兼容百炼 `qwen-flash-character` 8k 纯文本无工具规格，共享熔断键 `provider/modelId` 见 S4）；`maxChars = 4200` 稳落 8k 窗口；
      3. **确定性解析 + 完整安全闭环 + 轮级记账（C6, S1, S3）**：调 `parseSpeakerOutput`（使用显式传入的当轮 `quoteIds`）拆出气泡；逐条过 `validateOutbound` + 本轮 `seenLinks` 白名单 + 密钥拦截 + 同轮同目标引用去重 → 经 `fish.enqueue(payload, { recordTranscript: true })` 入队（key 前缀避开系统前缀，自动写入原话簿 `outboundOriginOf === "say"` 与 `fish.outbound`）→ 每条入队成功记录 `firstSpeakAt`、push `spokenTexts` 并触发 `onSayCall` 回调；
      4. **必答补跑与零硬编码**：自由拍 `silent` 直接返回；`@` 必答拍（`mustReply: true`）首轮 `silent` 或全被拒时，带 `round-input.jsonc` 托管提示原地补跑最多 1 次；全部文案走 `prompts.messages`，零硬编码中文。

- [ ] **Step 1: 编写 `test/group-speaker.test.ts`（覆盖 Review Focus #3、#4 与 C6）**

  覆盖 7 个场景：请求零 `tools` 字段、按 Speaker 模型判定 `conduct` standard/uncensored、空行拆气泡 + `[引用:id]` 去重入队并触发 `onSayCall`、自由拍 `[沉默]` 零出站不补跑、未核实外链/密钥硬拒绝与合法白名单 URL 放行、`@` 必答拍沉默补跑 1 次、超 4,200 字符裁剪且 `test/no-embedded-prompts.test.ts` 零违规。

- [ ] **Step 2: 运行单测确认红灯**

  Run: `node --test test/group-speaker.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/egress/voice-hint.ts` 与 `src/app/group-speaker.ts`**

  零硬编码中文，遵循全部安全红线与 `usageEntryOf` 记账口径。

- [ ] **Step 4: 验证单测、AST 门禁与全量测试**

  Run: `node --test test/group-speaker.test.ts test/no-embedded-prompts.test.ts && npm run typecheck && npm test`
  Expected: PASS（全仓 0 失败）。

- [ ] **Step 5: Commit**

  ```bash
  git1 add src/egress/voice-hint.ts src/app/group-speaker.ts test/group-speaker.test.ts
  git1 commit -m "feat(speaker): 实现零工具纯文本群聊人格发声执行器"
  ```

---

### Task 6: 原子单轨切换群聊至 Brain → Speaker 并彻底拆除旧补丁层

**Depends on:** `Task 1`, `Task 2`, `Task 3`, `Task 4`, `Task 5`

**Files:**
- Delete: `src/egress/style-hint.ts`, `test/style-hint.test.ts`, `src/channel/group-presence.ts`, `test/group-presence.test.ts`, `prompt/messages/style-hints.jsonc`
- Modify (核心切换): `src/tools/catalog.ts`, `src/fish/extension.ts`, `src/zero-egress-nudge.ts`, `src/app/rounds.ts` *(注意 LOC ≤ 1782)*, `src/app/runtime.ts`, `src/app/replay-hooks.ts`, `src/inbound/pipeline.ts`, `src/qq/round-input.ts`, `src/compact.ts`
- Modify (配置/文案/工具/脚本残留清理，含 C5 全部 6 处): `src/prompt/messages.ts`, `src/prompt/index.ts`, `src/prompt/engage-profile.ts`, `prompt/messages/round-input.jsonc`, `prompt/scenes/group.md`, `src/fish-config.ts`, `fish.config.example`, `src/tools/config/{tool.ts,TOOL.md}`, `src/fish/prompt-inspect/inspect.ts`, `scripts/style-eval.ts`, `scripts/e2e-prompt-behavior.ts`, `scripts/itbed/chatlog-replay.ts`
- Modify (门禁/白名单/文档，需 `YUGANG_ALLOW_PROTECTED_EDIT=1`): `test/helpers/literal-guard.ts`, `test/helpers/literal-guard.allow.json`, `spec/architecture.json`, `AGENTS.md`, `prompt/README.md`
- Modify (全量受影响群聊与契约单测，C4): `test/{fish-config-schema,config-tool,tools,static-tool-surface,prompts,prompt-inspect,prompt-guard,model-input-templates,round-guard,round-image-strip,compact,durable,say-words-bubbles,channel-core-coupling,zero-egress-nudge,style-replay-mock,no-embedded-prompts}.test.ts` 及 `npm test` 检出的任何其余旧群聊直调 `say_*` 单测

**Interfaces:**
- 群聊单轨执行流（`src/app/rounds.ts`，保住 S7 生命周期与 S1/S2 回写闭环）：
  1. `src/tools/catalog.ts` 新增 `GROUP_ALLOWED_TOOL_NAMES = new Set(["look", "video", "dispatch", "submit_situation_brief"])`（`sessionToolChangeFor` 对群聊仅留这 4 个纯认知工具，私聊 100% 不变；根注册保留 4 个 `say_*`）；
  2. `src/fish/extension.ts` 群聊段序切为 `runtime` → `people` → `group_brain` → `group_profile` → `memory` → `watched`（零 `persona`/`lore`/`engage`/`conduct`），私聊 100% 不变；
  3. `src/zero-egress-nudge.ts` 对群聊主鱼直接短路（C2，私聊零出口补跑保留）；
  4. `rounds.ts` 群聊轮（自由拍 `submitShardRound`、`@` 拍 `flushBurst`、异步回注 `submitSubagentResult`）在**同一个 `try` 块内（`clearSeenLinks(subId)` 与释放 `inFlight` 之前，S7）**运行主鱼 → 判定交棒：
     - `brief?.action === "ignore"` 且 `!mustAnswer` → 记 `socialState.recordSilentBeat`，记 `lastOutcomeByChat`（`status: "brain_ignore", spokeCount: 0`），**不唤 Speaker**；
     - `brief?.action === "handoff"` 或 `mustAnswer === true`（未交棒 `buildFallbackBrief` 兜底）→ 调用 `runGroupSpeaker(...)`（传入当前 `subId` 的 `seenLinks` 与 `quoteIds`、近期原始群聊、`recentSelfUtterances`、`brief`、`socialState.snapshot` 与可选语音提醒）；
     - 合并 Speaker `usage` 进 `usage.append(...)`；若 Speaker 真实发言 → 更新 `spokenTexts`/`totalSayCount`/`firstSpeakAt`/`onOutcome(true)`/`socialState.recordBotSpeak`（C6），并往主鱼 `conv` 追加一条 assistant-role 模型可见 passive write entry（`kind: "fish.speaker_reply"`，配合 C1 `terminate: true` 保证 role 交替合法，S1/S2）；若 Speaker 沉默 → `socialState.recordSilentBeat`、`onOutcome(false)`，零 `[潜水]` 入史；
  5. `src/compact.ts` 更新四处口径（`renderTranscript`、`latestRequestTokens`、`renderCountedEntriesFromView`、记忆抽取转录排除），确保 `fish.outbound` 与 `fish.speaker_reply` 不双计且摘要/换页尾准确保留我方发言（S1）；默认 `compact.maxTokens` 恢复为 `35000`。

- [ ] **Step 1: 在 `YUGANG_ALLOW_PROTECTED_EDIT=1` 下完成核心单轨切换、删旧层与清理全部 6 处残留 import（C5）**

  1. 将 `hitSignatureTokens` 迁至 `src/prompt/engage-profile.ts`，更新 `scripts/style-eval.ts`；
  2. 删除 `src/egress/style-hint.ts`、`test/style-hint.test.ts`、`src/channel/group-presence.ts`、`test/group-presence.test.ts`、`prompt/messages/style-hints.jsonc`（3 条语音提示移至 `prompt/messages/round-input.jsonc` `"voice_hints"` 分组，从 `PROMPT_MESSAGE_FILES` 移除 `"style-hints.jsonc"`）；
  3. 完成 `catalog.ts`、`extension.ts`、`zero-egress-nudge.ts`、`rounds.ts`、`runtime.ts`、`replay-hooks.ts`、`inbound/pipeline.ts`、`qq/round-input.ts`、`compact.ts`、`fish-config.ts`、`fish.config.example`、`tools/config/`、`prompt/scenes/group.md`、`src/fish/prompt-inspect/inspect.ts`、`scripts/e2e-prompt-behavior.ts`、`scripts/itbed/chatlog-replay.ts` 全部切换与清理；
  4. 同步清理 `test/helpers/literal-guard.ts`（移除 `src/egress/style-hint.ts`）、`test/helpers/literal-guard.allow.json`（清零过期条目）、`spec/architecture.json`（`loc_ratchet.overrides` 删除 `src/egress/style-hint.ts`，`fast_test_core_contracts` 可纳入 `test/group-speaker.test.ts`）、`AGENTS.md`（≤12KB）与 `prompt/README.md`。

- [ ] **Step 2: 跑全量 `npm test` 检出全部受影响测试并逐项对齐（C4）**

  Run: `npm test`
  对齐全部因群聊工具面变更/删旧层而失败的存量测试（含 `test/model-input-templates.test.ts`、`test/static-tool-surface.test.ts`、`test/tools.test.ts`、`test/compact.test.ts`、`test/durable.test.ts`、`test/say-words-bubbles.test.ts`、`test/channel-core-coupling.test.ts`、`test/style-replay-mock.test.ts` 等），同时补齐 Review Focus #2–#4 集成回归断言。

- [ ] **Step 3: 验证零旧层残留、AST 门禁、Prompt 路由矩阵、类型检查与全量单测全绿**

  Run:
  ```bash
  grep -rnE "style-hint|group-presence|group_self_gate_hint|styleTuningOf|hostStyleTailLines" src/ packages/ scripts/ test/ prompt/ || true
  npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && npm test
  ```
  Expected: grep 零命中；全部命令 PASS（含 `test/no-embedded-prompts.test.ts` 零违规、零过期条目）。

- [ ] **Step 4: Commit**

  ```bash
  git1 add -A
  git1 commit -m "refactor(group): 单轨切入零人格主鱼与零工具发声层并拆除旧补丁"
  ```

---

### Task 7: 全量裁判底盘门禁与双路 V0 真实原话簿离线回放基线

**Depends on:** `Task 6`

**Files:**
- Read/Verify only（回放报告写临时 scratch 目录，不污染仓库）

- [ ] **Step 1: 运行全量裁判底盘门禁与 `npm ci` 校验**

  Run:
  ```bash
  YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:fast
  YUGANG_ALLOW_PROTECTED_EDIT=1 npm run verify:gate
  ```
  Expected: 全部槽位 PASS（含 `packages/*/test/*.test.ts` 运行、`typecheck` 严格债务 ≤ 1523、`loc_ratchet` 全绿、`ast-grep` 全绿、`itbed:self-test` 全绿）。

- [ ] **Step 2: 跑双路 V0 真实原话簿离线回放对比（同主鱼 × 不同 Speaker 模型）**

  使用 `npm run style:replay`（近期 `qq:group:659976571` 真实原话簿，`compact.maxTokens = 35000`）串行跑两路对比：
  - 路线 A：`models.speaker` 未配置（复用 `models.main`）——验证纯架构收益；
  - 路线 B：`models.speaker` 配置百炼 `qwen-flash-character`（若本机已配百炼 provider）——实测角色扮演专用短上下文模型活人感、8k 预算安全性与费用。

- [ ] **Step 3: 输出 V0 基线实测报告与逐项搬迁建议**

  如实呈现双路指标（粗筛率 / 开口率 / 换页次数 / 双角色费用 / 红绿灯表）与逐句盲测对话全文，由人类拍板下一阶段是否按需搬回表情包/贴表情/语音标签或其他能力。

---

## Plan Review Record (Stage ①)

- **Reviewer:** `pi-worker heavy` (`zai-coding-cn/glm-5.4`, `thinking: max`, 只读独立审查 `main@6e8cc717`)
- **Findings:** 6 Critical (`C1`–`C6`) / 9 Suggestion (`S1`–`S9`) / 5 Minor (`M1`–`M5`)
- **Resolution:** 全部 20 项已吸收落盘至本计划：
  - `C1`：`submit_situation_brief` 必返 `{ control: { terminate: true } }` 并加单次模型请求单测；
  - `C2`：`shouldNudgeZeroEgress` 对群聊主鱼短路、私聊保留；
  - `C3`：移除不存在的 `remember`，群聊主鱼工具面收口为 4 工具（`look`/`video`/`dispatch`/`submit_situation_brief`）；
  - `C4`：Task 4/5 纯增量零破坏，Task 6 原子切换并全量对齐全部群聊集成测试，每提交 `npm test` 全绿；
  - `C5`：补齐 `inspect.ts`/`e2e-prompt-behavior.ts`/`chatlog-replay.ts`/`style-replay-mock.test.ts`/`runtime.ts`/`replay-hooks.ts` 6 处残留 import；
  - `C6`：`runGroupSpeaker` 接入 `onSayCall`/`spokenTexts`/`firstSpeakAt`/`onOutcome` 完整轮级记账；
  - `S1`–`S9` & `M1`–`M5`：明确 `fish.outbound` + `fish.speaker_reply` 回写与 `compact.ts` 四处防双计、复用 `triggerOf(subId).quoteIds`、补全 `models.speaker` 接线点并保留存量 `planner` 宽容忽略、`agents/group-brain/system.md` 承接 `[m:id]` 标签协议、Speaker 在 `clearSeenLinks(subId)` 与释放 `inFlight` 前执行、补全 JSONC 隐藏 `.md` 消费方、`06-full-gate.ts` 与 `boundary.test.ts` 覆盖 `packages/`、全程受保护区编辑带 `YUGANG_ALLOW_PROTECTED_EDIT=1`。
- **Unresolved:** 无阻塞项。
