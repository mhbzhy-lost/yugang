# 自适应风格软纠偏层（Adaptive Style Pacing）实施计划

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 将群聊风格纠偏拆分为「弱模型硬拦截（`styleGuardModels`）× 全模型正交可配软纠偏（`stylePacing` + 人格 `frontmatter`）」，实现账本分流与水位快照、单分句/口癖 EMA 滞回检测、零配置动态 N-gram 过热检测、水位自适应增益，以及 Router 语境择机落袋与精准闭环结算。

**Architecture:** 沿用现有「薄 Router + 多模态 Speaker」单链路架构与 `<system-reminder kind="round">` 尾注通道，零新增 LLM 调次、零 system prompt 漂移、零前缀缓存损失。新增独立模块 `src/fish-config-style-pacing.ts` 托管模型级热配、含 `.` 模型 ID 的 `config set` 点路径折叠与 `(model, persona)` 正交合成规则；升级 `src/app/free-speak-pacing.ts` 为多维确定性体征检测内核；将 `styleGuardModels` 严格收束回硬拦截层（40 字 / 6 段、`say_words` 自由拍拒收与机械拆气泡），将新版 `directive` + `applied` 协议常驻并入 `agents/group-router/system.md`（删除独立 `agents/group-router/style-guard.md` 以共享跨群 Router 前缀缓存），由 `stylePacing.enabled` 门控软纠偏择机落袋与轮末按维精准结算。

**Tech Stack:** TypeScript (ESM, `node:test`), `src/egress/ledger.ts`, `src/fish-config-style-pacing.ts`, `src/fish-config.ts`, `src/tools/config/tool.ts`, `src/prompt/index.ts`, `src/app/free-speak-pacing.ts`, `src/app/router-pacing.ts`, `src/app/group-router.ts`, `src/app/group-direct-round.ts`, `src/app/rounds.ts`, `agents/group-router/system.md`, `prompt/messages/subagents.jsonc`, `scripts/itbed/chatlog-replay.ts`.

**Spec:** 基于线上 2026-12-28 ～ 12-31 三群实测诊断与 [docs/decisions/2026-12-26-style-control-and-tail-reminder-design.md](../decisions/2026-12-26-style-control-and-tail-reminder-design.md)；明确**不包含**「漂移提前换页」，仅落地前三项升级（数据底座 + 多维检测与水位增益 + 硬/软解耦与 Router 择机落袋）及「模型 × 人格」纯数值/开关控制面；Router 静态协议采用**方案 A**（并入 `agents/group-router/system.md` 常驻、移除 `agents/group-router/style-guard.md`）。

**Stage ① Plan Review Record:** 已由独立只读评审员 `plan-reviewer`（Gemini Carbon High）完成评审（5 Critical / 6 Important / 3 Minor），全部 14 条发现（C1–C5, I1–I6, M1–M3）已逐一合入本计划，无未决项。

## Global Constraints

1. **硬/软职责正交**：`styleGuardModels`（冷启冻结）仅控制硬拦截（`prompt/style-guard.md`、Speaker `style_guard` section、`say_words` 自由拍 40 字 / 6 段拒收与 `shortOpener` 机械拆气泡）；软纠偏（`styleSignals` → Router `directive` + `applied`）由 `stylePacing.enabled`（热加载）独立控制，非 `styleGuardModels` 强模型绝不触发 `say_words` 硬校验或机械拆气泡。
2. **两层参数正交合并与 `0` 一票否决**：布尔开关（`enabled` / `opportunistic` / `ngramDedup` / `watermarkTighten`）仅归 `fish.config.json` 模型层（`byModel` > `stylePacing` 全局）；目标数值分别求模型侧有效值 `M`（`byModel > stylePacing > 旧顶层字段`）与人格侧有效值 `P`（frontmatter，`shortClauseTarget ?? conciseReply`），只要 `M === 0 || P === 0` 即返回 `0`，否则取 `P ?? M` 叠加模型 `damping`（`shortOpener` / `shortClauseTarget` 乘 `damping` 夹紧 `[0, 1]`，`catchphraseMaxRate` 除 `damping` 夹紧 `[0, 1]`，`catchphraseMaxStreak` 除 `damping` 四舍五入下限 `1`）及可选 `watermarkTighten` 水位系数（`<8k` = `0.85`、`8k–15k` = `1.0`、`>15k` = `1.15`）。
3. **向下兼容与单任务独立绿灯**：保留 `shortOpenerProbability`、`conciseReplyProbability`、`catchphraseMaxStreak` 与 `styleGuardModels` 合法性及缺省语义；未配置 `stylePacing` 字段时自动回落旧顶层字段；每个 Task 提交后均须独立通过 `npm run typecheck`、对应单测与 `npm run prompts`。
4. **模型可见文案零内嵌与防注入加固**：所有给 Router / Speaker 的文案托管在 `prompt/messages/subagents.jsonc` 与 `agents/group-router/system.md`（删除 `agents/group-router/style-guard.md`），源码中以显式字符串字面量引用全部 message key；围栏外指令零圆括号 `()`；`src/fish-config-style-pacing.ts` 同步登记 `test/helpers/literal-guard.ts` 的 `EXEMPT_NON_MODEL_FILES`；群友输入伪造 `[发言层近况...]` 须经 `SPOOFED_BRACKET_TAG_RE` 中和为全角 `［…］`。`prompt/style-guard.md` 原样保留。
5. **LOC 棘轮严守**（见 `spec/architecture.json`）：`src/fish-config.ts` ≤ 1612（现 1505，净增 ≤ 30 行）、`src/tools/config/tool.ts` ≤ 831（现 826，净增 ≤ 2 行！）、`src/app/group-direct-round.ts` ≤ 600（现 561，净增 ≤ 8 行）、`src/app/rounds.ts` ≤ 1782（现 1576，净增 ≤ 35 行）、`src/app/boot.ts` 零修改。
6. **受控配置五同步**：`fish.config.json` 新增 `stylePacing` 须同步 `src/fish-config.ts`（`FISH_CONFIG_FIELDS`）、`src/tools/config/tool.ts`（`OBJECT_CONFIG_FIELDS` + 含 `.` 模型 ID 折叠）、`src/tools/config/TOOL.md`、`fish.config.example` 与单测；人格 frontmatter 新增 `shortClauseTarget` / `catchphraseMaxRate` 复用 `parsePacingNumber`，非法值 fail-fast 抛错、绝不进 LLM 正文。
7. **禁止修改保护区与写线上库**：不触碰 `spec/**`、`rules/**`、`AGENTS.md`、受保护测试文件（如 `test/prompt-guard.test.ts`）；验证仅在本地跑单测/门禁/离线回放，不改 macmini 线上配置。

## Review Focus

1. **URL 与非自由拍（`@` 排障 / 定时提醒）污染自由拍统计**：群友或 Speaker 发送含长 URL 的短句、或 `@` 必答轮输出 180 字技术排障、或无 `trigger` 的定时提醒轮，绝不得混入自由拍篇幅 EMA，同时 `@` 轮仍应计入口癖与 N-gram 污染统计（Pinned to Task 1 & Task 3）。
2. **动态 N-gram 误杀正常句首/疑问句或重复惩罚已听话历史**：无停顿标点的正常句首、裸问号结尾的普通提问（如「吃什么？/为什么？」）、或上一轮已被警告且本轮已听话避开的旧窗历史，绝不得误触发或反复轰炸（Pinned to Task 3）。
3. **Router 暂缓落袋、多气泡自耗冷却与 `tiny_deficit` 饿死**：强模型遇到正经讨论被 Router 暂缓时绝不可消账；`single_clause_deficit` 落袋绝不可顺带清零未触发的 `tiny_deficit` 游标；轮末落账后再结算游标以防当轮多气泡当场耗尽 `cooldown`（Pinned to Task 4）。
4. **`styleGuardModels` 外强模型误触发硬拆气泡 & 弱模型暂缓拍误拆**：非 `styleGuardModels` 强模型开软纠偏时绝不注入 `prompt/style-guard.md`、不触发 `say_words` 40 字拒收或 `shortOpener` 机械拆气泡；弱模型仅在 Router 确实落袋 `brevity` 时才挂 `shortOpener: true`（Pinned to Task 4）。
5. **点路径 `config set` 含 `.` 模型 ID、`0` 一票否决与残留状态清理**：`config set stylePacing.byModel.zai-coding-cn/glm-5.3-flash.damping` 不得按模型名中的 `.` 拆碎；模型侧或人格侧任一写 `0` 必须一票关闭；`flushBurst` 被概率门丢弃、`resetGroupPresence` 切人格与 `compactWithGuard` 换页均须正确清理残留计划与高水位滞回态（Pinned to Task 2 & Task 4）。

---

## File Structure

| File | Action | Responsibility |
| --- | --- | --- |
| `src/egress/ledger.ts` | Modify | `LedgerEntry.casual?: boolean`、`Ledger.casualSentCount`、`lastVoiceAt?`、`lastPromptTokens?` 及单调计数/读写/重置 helper |
| `src/tools/say_words/tool.ts` | Modify | 复用 `isGroup && isFreeSpeakRound(trigger, chatKey)` 计算 `casual` 透传给 `recordSent` |
| `src/tools/say_voice/tool.ts` | Modify | 语音成功入队后调用 `recordVoiceSent(convKey, ts)` |
| `src/fish-config-style-pacing.ts` | Create | `StylePacingConfig` / `StylePacingModelOverride` / `ResolvedStylePacing` 类型、`checkStylePacing`（返回 `FieldCheck<StylePacingConfig>`）、`normalizeStylePacingSetPath`、`resolveStylePacing` 正交合成 |
| `src/fish-config.ts` | Modify | 接入 `stylePacing` 热配置字段并 re-export（净增 ≤ 30 行） |
| `src/tools/config/tool.ts` | Modify | `OBJECT_CONFIG_FIELDS` 同行追加 `"stylePacing"`（+0 行），点路径归一化单行委托 `normalizeStylePacingSetPath`（净增 ≤ 2 行，严守 ≤ 831 LOC） |
| `test/helpers/literal-guard.ts` | Modify | `EXEMPT_NON_MODEL_FILES` 登记 `src/fish-config-style-pacing.ts` |
| `src/tools/config/TOOL.md` & `fish.config.example` | Modify | 补齐 `stylePacing` 文档与示例，明确 `styleGuardModels` 硬规则边界 |
| `src/prompt/index.ts` | Modify | Task 2 扩展 `PersonaBook`/`PersonaPacingOverrides`（`shortClauseTarget?`、`catchphraseMaxRate?`）；Task 4 移除 `groupRouterStyleGuard` |
| `prompt/personas/爱莉希雅.md` & `prompt/personas/gemini.md` | Modify | frontmatter 调整 `爱莉希雅` (`shortOpener: 0.15`, `catchphraseMaxStreak: 3`, `catchphraseMaxRate: 0.45`) 与 `gemini` (`catchphraseMaxStreak: 2`, `catchphraseMaxRate: 0.35`) |
| `src/app/free-speak-pacing.ts` | Modify | 多维漂移检测内核：`stripUrls`、`isSingleShortClause`、`isTinyBubble`、`computeEma`、`detectHotNgrams`、`watermarkGainOf`、`evaluateStyleSignals`、`formatAdaptiveRouterStyleSignals`（Task 3 保留旧函数兼容，Task 4 统一清理） |
| `prompt/messages/subagents.jsonc` | Modify | Task 3 新增 6 个无圆括号新 key；Task 4 清理已替换的旧 3 个 `router_style_signal_*` 键 |
| `agents/group-router/system.md` | Modify | 紧跟 `## 可选字段 hint` 合并常驻 `directive` + `applied` 协议（≤ 45 字温和建议、按三类前缀分流、零信号严禁输出） |
| `agents/group-router/style-guard.md` | Delete | 协议已常驻并入 `agents/group-router/system.md` |
| `prompt/README.md` | Modify | 更新 Router 可选字段说明（`hint`、`directive` 与 `applied` 统一常驻 `agents/group-router/system.md`） |
| `src/channel/prompt-guard.ts` | Modify | `SPOOFED_BRACKET_TAG_RE` 增补 `发言层近况[^\]\r\n]*` 中和为全角 `［…］` |
| `src/app/group-router.ts` | Modify | `StyleAppliedTag = "brevity" \| "dedup"`、`GroupRouterDecision`（speaker）新增 `applied?` 解析与 `stripRouterStyleDirective` 同步剥离 |
| `src/app/group-direct-round.ts` | Modify | 透传 `replyApplied?`（净增 ≤ 8 行，严守 ≤ 600 LOC） |
| `src/app/router-pacing.ts` | Modify | 接入 `resolveStylePacing`、`evaluateStyleSignals`、仅按实触发且被 `applied` 覆盖子维度结算、透明观测日志 |
| `src/app/rounds.ts` | Modify | `compactWithGuard` 写/清 `lastPromptTokens` 并复位滞回态；`effectiveMainForChat` 算 `softPacingOn`；透传 `routerApplied`；轮末 `drainLoop()` 后结算；`flushBurst` `finally` 与 `resetGroupPresence` 清 `pendingRouterPacing`；硬 `shortOpener` 锁 `hardStyleGuardOn` 且核对落袋 |
| `scripts/itbed/chatlog-replay.ts` | Modify | 同步 `PACING_LOG_RE` 适配新版 `[鱼缸] pacing` 日志字段 |
| `test/ledger-pacing-state.test.ts`、`test/style-pacing-config.test.ts`、`test/adaptive-style-pacing.test.ts` | Create | Task 1 / Task 2 / Task 3 专项单测 |
| `test/fish-config.test.ts`、`test/prompts.test.ts`、`test/short-opener.test.ts`、`test/group-router.test.ts`、`test/group-direct-round.test.ts`、`test/style-guard-models.test.ts` | Modify | 同步契约断言与新增 Task 4 覆盖 |

---

### Task 1: 账本分流打标与水位快照底座

**Depends on:** `none`

**Files:**
- Modify: `src/egress/ledger.ts:11-56,102-125`
- Modify: `src/tools/say_words/tool.ts:182-186,405-418`
- Modify: `src/tools/say_voice/tool.ts:100-118`
- Modify: `src/app/rounds.ts:996-1010`
- Test: `test/ledger-pacing-state.test.ts` (Create)

**Interfaces:**
- Produces in `src/egress/ledger.ts`:
  - `LedgerEntry.casual?: boolean`
  - `Ledger.casualSentCount: number`（单调递增的自由拍非空文本计数）
  - `Ledger.lastVoiceAt?: number`
  - `Ledger.lastPromptTokens?: number`
  - `ledgerCasualSentCount(ledger: Ledger): number`（严格单调：`Math.max(ledger.casualSentCount || 0, ledger.recent.reduce((n, e) => (e.casual !== false && e.text.trim().length > 0 ? n + 1 : n), 0))`）
  - `recordSent(conversationId: string, texts: readonly string[], now: number, replyGroup?: string, beatId?: string, casual?: boolean): void`（仅 `casual !== undefined` 时写 `entry.casual`；非空且 `casual !== false` 时递增 `casualSentCount`）
  - `recordVoiceSent(conversationId: string, now: number): void`
  - `recordPromptTokens(conversationId: string, tokens: number): void`
  - `resetPromptTokens(conversationId: string): void`

- [ ] **Step 1: Write failing tests in `test/ledger-pacing-state.test.ts`**
  - Assert `recordSent(convId, ["hi"], 1000, "g1", "b1", true)` stores `entry.casual === true` and increments both `sentCount` and `casualSentCount`; `recordSent(..., false)` stores `entry.casual === false` and increments only `sentCount`.
  - Assert monotonicity of `ledgerCasualSentCount`: directly pushing 2 legacy entries (no `casual` field) into `ledger.recent` yields `2`, and a subsequent `recordSent(..., ["ok"], 2000, undefined, undefined, true)` keeps `ledgerCasualSentCount >= 2` (never regresses to `1`).
  - Assert `recordVoiceSent(convId, 2000)` sets `lastVoiceAt === 2000`; `recordPromptTokens(convId, 16500)` sets `lastPromptTokens === 16500` (ignores `NaN`/`-1`), and `resetPromptTokens(convId)` sets `lastPromptTokens === 0`.
  - Assert via `say_words` tool execution that a casual group round (`isFreeSpeakRound === true`, `trigger !== undefined`) records `casual: true`, whereas a `@` round (`mentionsBot: true`), a `subagent_result` round, and a `trigger === undefined` scheduled reminder round all record `casual: false` (pins Review Focus #1).
- [ ] **Step 2: Run `node --test test/ledger-pacing-state.test.ts` and confirm FAIL**
- [ ] **Step 3: Implement ledger extensions and call-site wiring**
  - In `src/egress/ledger.ts`: add fields and export `ledgerCasualSentCount`, `recordVoiceSent`, `recordPromptTokens`, `resetPromptTokens`; extend `recordSent` signature with optional `casual?: boolean`.
  - In `src/tools/say_words/tool.ts`: reuse existing `isGroup && isFreeSpeakRound(trigger, chatKey)` (returns `false` when `trigger === undefined` or `mentionsBot` or `subagent_result`) as `casual` passed into `recordSent`.
  - In `src/tools/say_voice/tool.ts`: call `recordVoiceSent(convKey, ts)` right after `enqueueOutbound` succeeds (before `noteSayEnqueued`).
  - In `src/app/rounds.ts`: inside `compactWithGuard` after `const result = await fish.compact(conv, force);`, if `result.compacted` call `resetPromptTokens(String(conv.id))`, else if `typeof result.tokens === "number" && Number.isFinite(result.tokens)` call `recordPromptTokens(String(conv.id), result.tokens)`.
- [ ] **Step 4: Run `npm run typecheck && node --test test/ledger-pacing-state.test.ts test/tools.test.ts` and confirm PASS**
- [ ] **Step 5: Commit Task 1**
  - `git1 add src/egress/ledger.ts src/tools/say_words/tool.ts src/tools/say_voice/tool.ts src/app/rounds.ts test/ledger-pacing-state.test.ts`
  - `git1 commit -m "feat(ledger): 增加自由拍分流标记、语音时间戳与上下文水位快照"`

---

### Task 2: 正交配置面（模型 `stylePacing` 热配置、`config set` 路径折叠与人格 `frontmatter` 扩展）

**Depends on:** `none` *(parallelizable with Task 1 on disjoint files)*

**Files:**
- Create: `src/fish-config-style-pacing.ts`
- Modify: `src/fish-config.ts:360-398,1325-1340,1414-1430` *(net ≤ 30 LOC)*
- Modify: `src/tools/config/tool.ts:66-80,795-803` *(net ≤ 2 LOC; keep ≤ 831 LOC)*
- Modify: `test/helpers/literal-guard.ts:114-118`
- Modify: `src/tools/config/TOOL.md:45-72`
- Modify: `fish.config.example:51-96`
- Modify: `src/prompt/index.ts:57-80,310-372`
- Modify: `prompt/personas/爱莉希雅.md:1-7`
- Modify: `prompt/personas/gemini.md:1-6`
- Test: `test/style-pacing-config.test.ts` (Create), `test/fish-config.test.ts`, `test/short-opener.test.ts:435-445`, `test/prompts.test.ts`

**Interfaces:**
- Produces in `src/fish-config-style-pacing.ts`:
  - `export interface StylePacingModelOverride { enabled?: boolean; opportunistic?: boolean; ngramDedup?: boolean; watermarkTighten?: boolean; damping?: number; shortOpener?: number; shortClauseTarget?: number; catchphraseMaxRate?: number; catchphraseMaxStreak?: number; cooldown?: number; }`
  - `export interface StylePacingConfig { enabled: boolean; opportunistic: boolean; ngramDedup: boolean; watermarkTighten: boolean; damping: number; shortOpener?: number; shortClauseTarget?: number; catchphraseMaxRate: number; catchphraseMaxStreak?: number; cooldown: number; byModel: Record<string, StylePacingModelOverride>; }`
  - `export interface ResolvedStylePacing { readonly enabled: boolean; readonly opportunistic: boolean; readonly ngramDedup: boolean; readonly watermarkTighten: boolean; readonly damping: number; readonly shortOpener: number; readonly shortClauseTarget: number; readonly catchphraseMaxRate: number; readonly catchphraseMaxStreak: number; readonly cooldown: number; }`
  - `export const DEFAULT_STYLE_PACING: StylePacingConfig` (`enabled: true`, `opportunistic: true`, `ngramDedup: true`, `watermarkTighten: true`, `damping: 1`, `catchphraseMaxRate: 0.55`, `cooldown: 2`, `byModel: {}`)
  - `export const STYLE_PACING_MODEL_KEYS: ReadonlySet<string>`
  - `export function checkStylePacing(raw: unknown): FieldCheck<StylePacingConfig>`（返回仓内 `FieldCheck`，校验布尔、`damping ∈ [0.2, 3]`、占比 `[0, 1]`、整数 `[0, 10]`、`byModel` 键匹配 `provider/modelId | provider/* | provider`）
  - `export function normalizeStylePacingSetPath(segments: readonly string[]): string[]`（当 `segments[0] === "byModel" && segments.length > 2` 时，末段命中 `STYLE_PACING_MODEL_KEYS` 且 `length >= 3` 则折叠为 `["byModel", segments.slice(1, -1).join("."), segments.at(-1)!]`，否则折叠为 `["byModel", segments.slice(1).join(".")]`）
  - `export function resolveStylePacing(config: { stylePacing?: StylePacingConfig; shortOpenerProbability: number; conciseReplyProbability: number; catchphraseMaxStreak: number }, activeModel: { providerId: string; modelId: string } | undefined, persona?: PersonaPacingOverrides): ResolvedStylePacing`
    - 合并公式：先求模型侧有效值 `M`（`byModel > stylePacing > 旧顶层字段`）与人格侧有效值 `P`（`shortClauseTarget` 兼容 `persona?.shortClauseTarget ?? persona?.conciseReply`）；只要 `M === 0 || P === 0` 即返回 `0`，否则取 `P ?? M` 再叠 `damping`。
- Produces in `src/prompt/index.ts`:
  - `PersonaBook` & `PersonaPacingOverrides` 新增可选 `shortClauseTarget?: number`（`[0, 1]`）与 `catchphraseMaxRate?: number`（`[0, 1]`）。

- [ ] **Step 1: Write failing tests in `test/style-pacing-config.test.ts` and update `test/fish-config.test.ts` & `test/short-opener.test.ts`**
  - Assert `DEFAULT_STYLE_PACING` defaults and legacy `fish.config.json` without `stylePacing` loads cleanly with `problems: []` and maps `conciseReplyProbability` → `shortClauseTarget`.
  - Assert `byModel` pattern precedence (`provider/modelId` > `provider/*` > `provider` > global) and validation rejects invalid pattern / `damping` out of `[0.2, 3]` / unknown subkeys while preserving previous valid config.
  - Assert `normalizeStylePacingSetPath` and `config(action="set")` dot-path handling for `stylePacing.enabled`, `stylePacing.byModel.zai-coding-cn/glm-5.3-flash.damping`, and whole-block `stylePacing.byModel.zai-coding-cn/glm-5.3-flash` (pins Review Focus #5).
  - Assert `resolveStylePacing` `0` veto from ALL three sources (persona frontmatter `0`, `byModel` override `0`, AND global top-level `shortOpenerProbability: 0` / `stylePacing.catchphraseMaxRate: 0`), `damping` scaling, and `persona.conciseReply` fallback compatibility (pins Review Focus #5).
  - Assert `parsePersonaBook` parses `shortClauseTarget` and `catchphraseMaxRate`, rejects out-of-range values, and strips them from `body`; update `test/short-opener.test.ts:440-441` to match new `爱莉希雅.md` (`shortOpener: 0.15, catchphraseMaxStreak: 3, catchphraseMaxRate: 0.45`) and `gemini.md` (`catchphraseMaxStreak: 2, catchphraseMaxRate: 0.35`).
- [ ] **Step 2: Run `node --test test/style-pacing-config.test.ts test/fish-config.test.ts test/short-opener.test.ts` and confirm FAIL**
- [ ] **Step 3: Implement config module, `config` tool dot-path support, literal-guard exemption, prompt frontmatter & docs**
  - Create `src/fish-config-style-pacing.ts` (≤ 240 LOC) implementing all interfaces above.
  - Wire `stylePacing` (`effect: "hot"`) into `src/fish-config.ts` and re-export `resolveStylePacing` / `normalizeStylePacingSetPath`.
  - In `src/tools/config/tool.ts`: append `"stylePacing"` inline to `OBJECT_CONFIG_FIELDS` (+0 lines) and delegate `byModel` dot-path folding via single-line call to `normalizeStylePacingSetPath` (net ≤ 2 lines; verify `wc -l src/tools/config/tool.ts` ≤ 831).
  - Register `{ glob: "src/fish-config-style-pacing.ts", reason: "风格软纠偏段热配置启动期校验，报错只给运维" }` in `test/helpers/literal-guard.ts`.
  - Update `src/tools/config/TOOL.md`, `fish.config.example`, `src/prompt/index.ts`, `prompt/personas/爱莉希雅.md`, and `prompt/personas/gemini.md`.
- [ ] **Step 4: Run `npm run typecheck && npm run prompts && node --test test/style-pacing-config.test.ts test/fish-config.test.ts test/short-opener.test.ts test/prompts.test.ts test/no-embedded-prompts.test.ts` and confirm PASS**
  - Verify `wc -l src/fish-config.ts src/tools/config/tool.ts` are within `1612` and `831`.
- [ ] **Step 5: Commit Task 2**
  - `git1 add src/fish-config-style-pacing.ts src/fish-config.ts src/tools/config/tool.ts test/helpers/literal-guard.ts src/tools/config/TOOL.md fish.config.example src/prompt/index.ts prompt/personas/爱莉希雅.md prompt/personas/gemini.md test/style-pacing-config.test.ts test/fish-config.test.ts test/short-opener.test.ts`
  - `git1 commit -m "feat(config): 增加强弱模型与人格正交软纠偏配置面"`

---

### Task 3: 多维漂移检测内核（单分句 EMA、口癖 EMA、动态 N-gram、水位增益与多模态分流）

**Depends on:** `Task 1`, `Task 2`

**Files:**
- Modify: `src/app/free-speak-pacing.ts`
- Modify: `prompt/messages/subagents.jsonc:4-15`
- Test: `test/adaptive-style-pacing.test.ts` (Create)

**Interfaces:**
- Consumes: `LedgerEntry` (`text`, `at`, `casual`) from `../egress/ledger.ts`, `ResolvedStylePacing` from `../fish-config-style-pacing.ts`
- Produces in `src/app/free-speak-pacing.ts` *(keep legacy `pickFreeSpeakPacingHint` / `pickCatchphraseSuppressHint` / `formatRouterStyleSignals` compiling until Task 4 cleans them up so Task 3 passes `npm run typecheck` standalone)*:
  - Fixed algorithm constants:
    - `SHORT_CLAUSE_ALPHA = 0.25`, `CP_ALPHA = 0.28`, `EMA_WINDOW = 12`, `MIN_CASUAL_SAMPLES = 4`, `LONG_LEN_THRESHOLD = 28`, `MODALITY_TEXT_RUN = 6`, `MODALITY_TEXT_MIN_LEN = 20`
    - Watermark bands (`watermarkTighten: true`): `< 8000 → low / 0.85`; `8000..15000 → mid / 1.0`; `> 15000 → high / 1.15`; disabled → `mid / 1.0`.
    - Effective hysteresis thresholds:
      - `effShortEnter = clamp01(pacing.shortClauseTarget * gain)`, `effShortExit = Math.min(0.95, effShortEnter + 0.12)`, `effLongEnter = clamp01(0.45 / gain)`;
      - Low watermark (`band === "low"`) additionally requires the latest 4 casual bubbles to all be non-single-short-clause before entering `single_clause_deficit`;
      - `effCpEnter = clamp01(pacing.catchphraseMaxRate / gain)`, `effCpExit = Math.max(0.05, effCpEnter - 0.25)`.
    - `computeEma(flags, alpha)`: initialized from `flags[0]` (no zero-dilution), iterating `ema = alpha * flags[i] + (1 - alpha) * ema`; gated by `casualCount >= MIN_CASUAL_SAMPLES` for `single_clause_deficit` and `totalCount >= MIN_CASUAL_SAMPLES` for `cpEma` (while `cpStreak >= maxStreak` still guards early consecutive bursts).
  - `export type WatermarkBand = "low" | "mid" | "high"`
  - `export interface StylePacingState { short?: number; singleClause?: number; catchphrase?: number; ngram?: number; modality?: number; singleClauseArmed?: boolean; cpArmed?: boolean; }`
  - `export interface HotNgramReport { readonly startToken?: string; readonly endToken?: string; readonly windowCount: number; }`
  - `export interface AdaptiveStyleSignals { readonly eligible: boolean; readonly watermarkBand: WatermarkBand; readonly watermarkGain: number; readonly brevityKind: "none" | "tiny_deficit" | "single_clause_deficit"; readonly shortClauseEma: number; readonly longEma: number; readonly tinyDrought: number; readonly nextSingleClauseArmed: boolean; readonly cpSuppressed: boolean; readonly cpEma: number; readonly cpStreak: number; readonly nextCpArmed: boolean; readonly hotNgrams: HotNgramReport; readonly modalityHint: boolean; readonly casualCount: number; readonly totalCount: number; }`
  - `export function stripUrls(text: string): string`
  - `export function isSingleShortClause(text: string): boolean`（去 URL 码点 `≤ 16` 且按 `[，,；;。！？!?…—\n]+` 切分后长度 `≥ 2` 码点的有效分句仅 1 段）
  - `export function isTinyBubble(text: string): boolean`（去 URL 码点 `≤ 5`）
  - `export function computeEma(flags: readonly number[], alpha: number): number`
  - `export function detectHotNgrams(texts: readonly string[], options?: { windowSize?: number; minNewIndex?: number }): HotNgramReport`
    - 先对每条文本执行 `stripUrls` 与 `~ → ～` 归一；
    - `startToken`：仅抓取后接停顿标点 `[，,、！？!?…]` 的 1–3 字起手词；
    - `endToken`：仅当末尾含语气词/符号 `[吗嘛啦呢哦呀吧啊呗呐喵♪～♡]`（可带尾随 `[？?！!～]`，取语气词+尾标或前字+语气词；**裸 `？?` 不再作为充分锚点**）；
    - 过热判定：窗内频次 `≥ 3` 或尾部严格相邻连续 2 条重复，且**至少 1 次命中位于 `minNewIndex` 之后**（防止已听话后的旧窗历史重复处罚！）；最多返回 1 个最热 `startToken` + 1 个最热 `endToken`。
  - `export function watermarkGainOf(promptTokens: number | undefined, enabled: boolean): { band: WatermarkBand; gain: number }`
  - `export function evaluateStyleSignals(input: { isGroup: boolean; isSubagentResult: boolean; roundKind: RoundKind; mentionsBot: boolean; pacing: ResolvedStylePacing; catchphrases: readonly string[]; recentEntries: readonly LedgerEntry[]; totalEmitted: number; casualEmitted: number; promptTokens?: number; lastMemeAt?: number; lastReactAt?: number; lastVoiceAt?: number; memeCooldownMs?: number; now?: number; state?: StylePacingState; }): AdaptiveStyleSignals`
    - 多模态分流 `modalityHint`：仅高水位（`band === "high"`）且最近 `6` 条自由拍纯文字均 `> 20` 字、且 `lastMemeAt` / `lastReactAt` / `lastVoiceAt` 均早于这 6 条中最早一条的时间戳、且距 `lastMemeAt` 已过 `memeCooldownMs`、且满足 `cooldown` 冷却时为 `true`。
  - `export function formatAdaptiveRouterStyleSignals(input: { signals: AdaptiveStyleSignals; opportunistic: boolean; catchphrases: readonly string[]; messages: Readonly<Record<string, string>>; }): string[]`
    - 源码中以**显式字符串字面量**引用全部 6 个新 key；最多输出 2 行（槽位 A 篇幅/多模态 + 槽位 B 去重/口癖）；对 `hotNgrams.startToken` 和 `hotNgrams.endToken` 均与已压制 `catchphrases` 做归一包含去重。

- [ ] **Step 1: Add the 6 new message keys in `prompt/messages/subagents.jsonc` & write failing tests in `test/adaptive-style-pacing.test.ts`**
  - Add 6 parenthesis-free templates in `prompt/messages/subagents.jsonc` (temporarily keeping the 3 legacy keys referenced by legacy `formatRouterStyleSignals` until Task 4 cleans both up together):
    - `router_style_signal_tiny_opt`（`[发言层近况/篇幅·择机] ...`） / `router_style_signal_tiny_force`（`[发言层近况/篇幅·必落] ...`）
    - `router_style_signal_clause_opt`（`[发言层近况/篇幅·择机] ...`） / `router_style_signal_clause_force`（`[发言层近况/篇幅·必落] ...`）
    - `router_style_signal_clause_modality_opt`（`[发言层近况/篇幅·择机] ...`，附带表情包/贴表情建议）
    - `router_style_signal_dedup`（`[发言层近况/去重] ... {{items}} ...`）
  - Write comprehensive unit tests in `test/adaptive-style-pacing.test.ts`:
    - `stripUrls` + `isSingleShortClause` + casual-only segregation: `@` 180-char replies (`casual: false`) do NOT arm `single_clause_deficit`, while they DO feed `cpEma` and `detectHotNgrams` (pins Review Focus #1).
    - `cpEma` catches interspersed high density (9/10 `♪` with clean slot #6), honors hysteresis (`effCpEnter` / `effCpExit`) and `cooldown`.
    - `detectHotNgrams` anti-false-positive & post-cursor freshness: `"今天天气真不错"` / `"今晚吃什么？"` + `"这是为什么？"` (bare `？`) return `{}`; URL `?a=1` stripped; `~`/`～` normalized; old hits all prior to `minNewIndex` (after user obeyed) do NOT re-trigger; 2 adjacent `"哎呀，..."` or 3 in 8 `"不过，..."` triggers `startToken`; 3 `"嘛♪"` triggers `endToken` (pins Review Focus #2).
    - `formatAdaptiveRouterStyleSignals` deduplicates BOTH `startToken` (e.g. `鲸鱼娘` `"哼"`) and `endToken` against suppressed `catchphrases`, outputs `<= 2` lines, switches prefixes by `opportunistic`.
    - `watermarkGainOf` + `modalityHint`: low watermark requires 4 consecutive multi-clause casual turns; high watermark widens N-gram window to 10 and enables `modalityHint`, but suppresses `modalityHint` if `lastVoiceAt` / `lastReactAt` / `lastMemeAt` is newer than the 6th-from-tail text bubble.
- [ ] **Step 2: Run `node --test test/adaptive-style-pacing.test.ts` and confirm FAIL**
- [ ] **Step 3: Implement the new detectors and `formatAdaptiveRouterStyleSignals` in `src/app/free-speak-pacing.ts`**
  - Keep `src/app/free-speak-pacing.ts` ≤ 420 LOC (clean helper structure; legacy functions stay intact until Task 4).
- [ ] **Step 4: Run `npm run typecheck && npm run prompts && node --test test/adaptive-style-pacing.test.ts test/short-opener.test.ts test/prompts.test.ts test/no-embedded-prompts.test.ts` and confirm PASS**
- [ ] **Step 5: Commit Task 3**
  - `git1 add src/app/free-speak-pacing.ts prompt/messages/subagents.jsonc test/adaptive-style-pacing.test.ts`
  - `git1 commit -m "feat(pacing): 实现单分句与口癖EMA、动态N-gram与水位自适应检测"`

---

### Task 4: 硬/软解耦、Router 静态规则统一、防注入加固与轮末精准闭环结算

**Depends on:** `Task 1`, `Task 2`, `Task 3`

**Files:**
- Modify: `agents/group-router/system.md`
- Delete: `agents/group-router/style-guard.md`
- Modify: `src/prompt/index.ts:31,106-110,162-165`
- Modify: `prompt/README.md:18-22`
- Modify: `prompt/messages/subagents.jsonc:4-15` *(remove retired 3 legacy keys)*
- Modify: `src/app/free-speak-pacing.ts` *(remove retired legacy `pickFreeSpeakPacingHint`/`pickCatchphraseSuppressHint`/`formatRouterStyleSignals`)*
- Modify: `src/channel/prompt-guard.ts:10-16`
- Modify: `src/app/group-router.ts:130-185,280-325`
- Modify: `src/app/group-direct-round.ts:60-100,475-520` *(strictly ≤ 8 net lines added; keep ≤ 600 LOC)*
- Modify: `src/app/router-pacing.ts`
- Modify: `src/app/rounds.ts:121-190,525-635,950-1015,1135-1465,1545-1575`
- Modify: `scripts/itbed/chatlog-replay.ts:620-695`
- Test: `test/prompts.test.ts`, `test/group-router.test.ts`, `test/group-direct-round.test.ts`, `test/style-guard-models.test.ts`, `test/short-opener.test.ts`, `test/scene.test.ts`

**Interfaces:**
- Produces in `src/app/group-router.ts`:
  - `export type StyleAppliedTag = "brevity" | "dedup"`
  - `GroupRouterDecision` (`route: "speaker"` branch) gains optional `readonly applied?: readonly StyleAppliedTag[]`
  - `parseRouterJson` parses optional `applied` array (filters valid `"brevity" | "dedup"`, deduplicated; malformed/absent silently omitted)
  - `stripRouterStyleDirective` strips both `directive` and `applied`
- Produces in `src/app/router-pacing.ts`:
  - `export interface RoundPacingPlan { readonly signals: AdaptiveStyleSignals; readonly resolved: ResolvedStylePacing; readonly catchphrases: readonly string[]; readonly styleLines: readonly string[]; }`
  - `planRouterPacingForChat(...)` resolves active model (`effectiveMainForChat(chatKey)`) + persona via `resolveStylePacing`, runs `evaluateStyleSignals` (passing `recentEntries`, `lastPromptTokens`, `lastMemeAt`, `lastReactAt`, `lastVoiceAt`, `memeCooldownMs`, `state`), and returns `undefined` if `!resolved.enabled`.
  - `settleRoundPacing(input: { chatKey: string; convKey: string; plan: RoundPacingPlan; directive?: string; applied?: readonly StyleAppliedTag[]; states: Map<string, StylePacingState>; totalEmitted: number; casualEmitted: number; hardGuard: boolean; }): void`
    - Always persists hysteresis flags (`singleClauseArmed = plan.signals.nextSingleClauseArmed`, `cpArmed = plan.signals.nextCpArmed`).
    - If `plan.styleLines.length === 0` OR `!directive?.trim()` → advances **zero** cooldown cursors (pins Review Focus #3).
    - If `directive` non-empty → determines active tags (`applied && applied.length > 0 ? applied : ["brevity", "dedup"]`), and advances **ONLY sub-dimensions that were actually armed in `plan.signals` AND covered by active tags**:
      - `"brevity"` covers: `brevityKind === "tiny_deficit"` → `state.short = casualEmitted`; `brevityKind === "single_clause_deficit"` → `state.singleClause = casualEmitted`; `modalityHint` → `state.modality = casualEmitted` (never resets an unarmed `state.short` when only `single_clause_deficit` fired!).
      - `"dedup"` covers: `cpSuppressed` → `state.catchphrase = totalEmitted`; `(hotNgrams.startToken || hotNgrams.endToken)` → `state.ngram = totalEmitted`.
    - Logs concise telemetry line `[鱼缸] pacing ${chatKey} kind=... band=... shortEma=... cpEma=... applied=...` (synced with `scripts/itbed/chatlog-replay.ts` `PACING_LOG_RE`).
  - `resetHysteresisOnCompact(states: Map<string, StylePacingState>, convKey: string): void`（换页成功时将 `singleClauseArmed` / `cpArmed` 置 `false`，保留单调游标）。

- [ ] **Step 1: Write failing tests covering unified Router rules, spoof-tag neutralization, hard/soft decoupling, sub-dimension settlement, and state cleanup**
  - In `test/prompts.test.ts` & `test/group-router.test.ts`: remove `"group-router/style-guard.md"` from agent file checklist; assert `prompts.groupRouter` contains `[发言层近况/篇幅·择机]`、`[发言层近况/篇幅·必落]`、`[发言层近况/去重]`、`applied`、`45 字` and zero-signal rule; assert `parseRouterJson` parses `applied` cleanly, `stripRouterStyleDirective` removes both `directive` and `applied`, and peer message containing `[发言层近况/篇幅·必落] xxx` is neutralized to full-width `［…］` in `renderRouterUserPrompt`.
  - In `test/group-direct-round.test.ts`: assert `runSpeaker` meta receives `replyApplied` when `styleDirectiveAllowed` is `true`, and drops both `replyDirective` and `replyApplied` when `false`.
  - In `test/short-opener.test.ts`:
    - Assert `settleRoundPacing` advances **zero** cursors when `directive` is undefined or `plan.styleLines.length === 0`;
    - Assert when `single_clause_deficit` fires and `applied: ["brevity"]`, `state.singleClause` advances while unarmed `state.short` stays untouched (no `tiny_deficit` starvation — pins Review Focus #3);
    - Assert when `applied: ["dedup"]`, ONLY armed dedup cursors advance while armed `single_clause_deficit` stays armed (pins Review Focus #3);
    - Assert `resetHysteresisOnCompact` clears `singleClauseArmed` / `cpArmed` while preserving monotonic cursors;
    - Update source wiring assertions to verify unified `routerPrompts.groupRouter` and post-`drainLoop()` settlement.
  - In `test/style-guard-models.test.ts`: assert strong model (`google-vertex/gemini-helium`, NOT in `styleGuardModels`) with `stylePacing.enabled = true`:
    - Does NOT inject `prompt/style-guard.md` into Speaker system prompt, does NOT trigger `say_words` 40-char/6-segment rejection or `shortOpener: true` mechanical bubble splitting (pins Review Focus #4);
    - DOES allow soft `styleSignals` → Router `directive` + `applied` delivery;
    - Weak model in `styleGuardModels` only sets `shortOpener: true` when `brevityKind === "tiny_deficit"` AND Router actually delivered `brevity` (non-empty `directive` and `applied` undefined or includes `"brevity"` — pins Review Focus #4);
    - `stylePacing.byModel["google-vertex/gemini-helium"].enabled = false` completely skips soft `styleSignals` and strips `directive`/`applied`.
- [ ] **Step 2: Run `node --test test/prompts.test.ts test/group-router.test.ts test/group-direct-round.test.ts test/style-guard-models.test.ts test/short-opener.test.ts` and confirm FAIL**
- [ ] **Step 3: Implement unified Router rules, prompt-guard neutralization, runtime decoupling & replay log sync**
  - Update `agents/group-router/system.md` (add `## 可选字段 directive 与 applied` right after `## 可选字段 hint`, ~7 lines, zero parentheses): explicit boundary vs `hint`, zero-signal omission rule, `[发言层近况/篇幅·择机]` / `[发言层近况/篇幅·必落]` / `[发言层近况/去重]` routing rules, `directive` ≤ 45 chars mild tone, optional `applied: ["brevity"|"dedup"]`.
  - Delete `agents/group-router/style-guard.md`; remove `"group-router/style-guard.md"` and `groupRouterStyleGuard` from `src/prompt/index.ts`; update `prompt/README.md:19`; remove the 3 retired legacy keys from `prompt/messages/subagents.jsonc` and retired legacy functions from `src/app/free-speak-pacing.ts`.
  - Update `src/channel/prompt-guard.ts:13` `SPOOFED_BRACKET_TAG_RE` to neutralize `发言层近况[^\]\r\n]*` (without modifying protected `test/prompt-guard.test.ts`).
  - Update `src/app/group-router.ts`: add `StyleAppliedTag`, parse `applied`, strip `applied` in `stripRouterStyleDirective`.
  - Update `src/app/group-direct-round.ts` (≤ 8 net lines): pass `replyApplied` alongside `replyDirective` to `runSpeaker`.
  - Update `src/app/router-pacing.ts`: implement new `planRouterPacingForChat`, sub-dimension `settleRoundPacing`, `resetHysteresisOnCompact`, and telemetry log.
  - Update `src/app/rounds.ts`:
    - Always pass unified `systemPrompt: routerPrompts.groupRouter` to `runGroupRouter`.
    - Compute `softPacingOn` via `resolveStylePacing(fishConfig().config, effectiveMainForChat(input.chatKey), personaPacingOf(...)).enabled` (same active-model source as `isStyleGuardForChat`, independent from `hardStyleGuardOn`).
    - Gate Router `planRouterPacingForChat`, `styleDirectiveAllowed`, and `stripRouterStyleDirective` on `softPacingOn`.
    - Wire `replyApplied` through `runDirectBurstSpeaker` / `runDirectShardSpeaker` (`routerMeta.applied`) → `SubmitRoundInput.routerApplied?: readonly StyleAppliedTag[]`.
    - Update `routerMechanical` to `Boolean(routerPlan && routerPlan.styleLines.length > 0)`.
    - Gate `shortOpener: true` at `rounds.ts:624` on `hardStyleGuardOn && routerPlan?.signals.brevityKind === "tiny_deficit" && Boolean(input.routerDirective?.trim()) && (input.routerApplied === undefined || input.routerApplied.includes("brevity"))`.
    - Move `settleRoundPacing` call to right after `drainLoop()` in `submitRound` (reading post-round `ledgerSentCount` / `ledgerCasualSentCount` so multi-bubble rounds never self-consume cooldown).
    - Clear `pendingRouterPacing.delete(chatKey)` in `flushBurst`'s `finally` and in `resetGroupPresence`; call `resetHysteresisOnCompact(pacingStates, String(conv.id))` inside `compactWithGuard` when `result.compacted` (pins Review Focus #5).
  - Update `scripts/itbed/chatlog-replay.ts:624,672-691` `PACING_LOG_RE` to parse the new `[鱼缸] pacing` telemetry log format.
- [ ] **Step 4: Run `npm run typecheck && npm run prompts && node --test test/prompts.test.ts test/group-router.test.ts test/group-direct-round.test.ts test/style-guard-models.test.ts test/short-opener.test.ts test/scene.test.ts` and confirm PASS**
  - Verify LOC ceilings: `wc -l src/tools/config/tool.ts src/app/group-direct-round.ts src/app/rounds.ts src/app/free-speak-pacing.ts src/app/router-pacing.ts`.
- [ ] **Step 5: Commit Task 4**
  - `git1 add agents/group-router/system.md src/prompt/index.ts prompt/README.md prompt/messages/subagents.jsonc src/app/free-speak-pacing.ts src/channel/prompt-guard.ts src/app/group-router.ts src/app/group-direct-round.ts src/app/router-pacing.ts src/app/rounds.ts scripts/itbed/chatlog-replay.ts test/prompts.test.ts test/group-router.test.ts test/group-direct-round.test.ts test/style-guard-models.test.ts test/short-opener.test.ts test/scene.test.ts && git1 rm agents/group-router/style-guard.md`
  - `git1 commit -m "feat(group): 统一Router软纠偏静态规则并接入择机落袋闭环"`

---

### Task 5: 全量门禁验收、提示词矩阵审计与回放验证就绪

**Depends on:** `Task 4`

**Files:**
- Verify only (fix any minor integration/audit drift uncovered by full gate)

- [ ] **Step 1: Run prompt inspection & contract gates**
  - Run: `npm run typecheck && npm run prompts && npm run prompt:inspect -- --matrix --all-personas`
  - Expected: 0 errors, P0 = 0, P1 = 0, Speaker system prompt for non-`styleGuardModels` adds 0 tokens.
- [ ] **Step 2: Run full test suite and referee gate**
  - Run: `npm test && npm run verify:gate`
  - Expected: all unit tests pass, LOC ratchet (`src/fish-config.ts` ≤ 1612, `src/tools/config/tool.ts` ≤ 831, `src/app/group-direct-round.ts` ≤ 600, `src/app/rounds.ts` ≤ 1782) passes, strict typecheck ratchet does not regress, AST `no-embedded-prompts` passes.
- [ ] **Step 3: Optional live-parity offline replay check**
  - After Stage ③ code review is green, optionally run `npm run style:replay` on recent 12-30 ～ 12-31 `爱莉希雅` & `gemini` chatlog fixtures under `google-vertex/gemini-helium` to confirm single-clause short bubbles recover from ~1–4% to ≥20% and catchphrase streak drops to ≤3 without suppressing serious turns.
