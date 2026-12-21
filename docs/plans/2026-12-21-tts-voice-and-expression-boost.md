# TTS 语音修复与表情/特别关注表达意愿提升 Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 修复 `qwen-tts` 阿里云百炼 `http://` 音频下载地址被 100% 拦死的 P0 硬故障，并同步打通「特别关注 → 旁听裁判感知 + 有音色条件语音提醒」与「动态尾注 + 场景/工具说明的 `say_meme` / `react` 正向引导」。

**Architecture:** 分为四层最小改动：(1) `src/tts.ts` 仅对无显式非 80 端口且非 `-internal` 的阿里云公网 OSS 域名将 `http://` 安全升级为 `https://`，继续完整走 DNS 预检 + TLS 证书校验 + `redirect: "error"`；(2) `engage-policy` 新增可选 `isWatched` 回调透传 `[特别关注]` 给旁听裁判；(3) 复用既有 `[群聊旁听状态]` 尾段（`appendGuidanceLine`）在 `src/app/rounds.ts` 按需注入「特别关注有音色语音提醒」与基于 `ledger` 零成本检测的「纯文字冷场表情轻推」（不碰 system prompt、不破前缀缓存、换页自动剥离）；(4) 在完整保留工作区既有拆条连发 / 去套话 / `style_hint_cliche` 改动的前提下，打通 `engage_policy_move_*` 与场景/工具说明的正向引导，保持 `say_voice` 纯 `record` 稳定出站，不冒 QQ `[reply, record]` 未验证协议风险。

**Tech Stack:** TypeScript (Node 26 ESM), `node:test`, `npm run prompts`, `npm test`, `git1` (fallback `git`).

**Spec:** 基于本会话实证诊断结论（线上 7/14 天 DB 报表、`qwen-tts` 实机 HTTPS 升级探针 `HTTP 200 / 69164B / RIFF`、全仓 prompt/工具/运行时只读审计）。

## Global Constraints

- 改代码必跑 `npm test`，改 prompt 或 `TOOL.md` 必跑 `npm run prompts`（`AGENTS.md` 硬契约）。
- **严格保留工作区既有未提交改动**：当前工作区已包含「拆条连发 + 去套话 + `style_hint_cliche`」改动（涉及 `prompt/messages.md`、`prompt/scenes/group.md`、`src/egress/style-hint.ts`、`test/prompts.test.ts`、`test/style-hint.test.ts` 等），所有编辑必须基于磁盘当前最新内容增量修改，绝不覆盖或回滚既有改动；提交时仅 `git1 add` 本计划各任务修改的文件（或如与既有未提交改动同文件，先提醒并在主分支上保持不丢既有修改）。
- 模型可见文案禁止写死在 `src/`：全部新增尾注模板必须放 `prompt/messages.md`，并在 `src/` 中以字面量 `messages["<key>"]` 引用，满足 `test/prompts.test.ts:443-496` 死文案守卫，且不得与 `src/tools/*/messages.json` 重名（`watch_section_header` 已在 `src/tools/watch/messages.json:11`，禁止重复定义）。
- `prompt/scenes/group.md` 严禁出现 `planner|裁判|中间件|policy|不必等点名才说话|没话接就安静看着|实在没话接就保持沉默|同等必答|沉默是默认|都不开口|默认只看不说|把握是否开口|可以不理`，保留既有首段、拆条连发、`去套话` 段与正则守卫句（`test/prompts.test.ts`、`test/prompt-inspect.test.ts`）。
- `prompt/scenes/private.md` 保留首段 `私聊场合：`、`平时面向众人的话头...`、`say_voice 发语音，则只写说出口的台词` 等守卫句。
- `[群聊旁听状态]` 尾段所有追加行必须经 `appendGuidanceLine` 拼入同一段、以 `engage_policy_header` 开头、内部无空行，确保 `stripHostRecallTail` 换页完整剥离（`test/compact.test.ts:569-582`）。
- 工具面 16 个名单零增减，`say_voice` / `meme` / `react` 保持四件套与 `toolFullDescription` 逐字一致（`test/prompts.test.ts:108-114`、`test/tools.test.ts:249-279`）。
- Git 提交使用 `git1`（不可用回退 `git`），严格遵循 `type(scope): 中文祈使句`（无 AI 署名）。

## Review Focus

1. **`qwen-tts` 协议升级边界被绕过**：带非默认端口的 `http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8080/a.wav`、阿里云内网端点 `http://dashscope-result-bj.oss-cn-beijing-internal.aliyuncs.com/a.wav`、伪造后缀域名 `http://evil-aliyuncs.com/a.wav`、带用户凭据 URL（`tts_download_blocked:blocked_credentials`）、或解析到内网 IP 的 OSS URL 必须全部被拒绝，绝不能放宽 SSRF 防线。（Pinned to **Task 1**）
2. **特别关注标记与异常处理安全**：`peerLine` 仅对 `isWatched` 命中的行头标注 `[特别关注] `；群友手打的 `[特别关注]` 正文仍由 `cleanPeerText` 清洗中和；`isWatched` 未传或运行时抛错（经 `safeRead` 降级 `false`）时绝不阻断裁判且行为与改动前一致。（Pinned to **Task 2**）
3. **无音色会话或微信等不支持语音平台绝不触发语音尾注**：当前群人格未在 `fish.config.json` `voices` 中配置、或平台 `capabilities.voice === false`、或本轮发言者只有主人/普通群友时，绝不追加 `engage_policy_watched_voice`，避免诱导模型盲调 `say_voice` 撞 `voice_off`。（Pinned to **Task 3**）
4. **表情冷场提醒尊重冷却与近期表达**：`memeCooldownMs > 0` 且处于冷却期内、或最近 5 条合格短文字之间已有 `say_meme` / `react`、或非群聊/常规短消息不足 5 条时，绝不触发 `style_hint_meme_dry`，防止与冷却打架或高频骚扰。（Pinned to **Task 3**）
5. **Prompt 改动不破坏既有守卫、不冲掉既有拆条/去套话改动且可被 `stripHostRecallTail` 完整剥离**：改动后 `npm run prompts` 与全量 `npm test` 必须全绿。（Pinned to **Task 4**）

---

## File Structure

- `src/tts.ts` + `test/voice.test.ts` — `guardAudioDownloadUrl` 阿里云公网 OSS 安全升级 `https://` 与 SSRF 边界守卫测试。
- `src/engage-policy/index.ts` + `src/engage-policy/planner-agent.ts` + `src/app/runtime.ts` + `agents/engage-planner/system.md` + `test/engage-policy.test.ts` — 旁听裁判透传 `[特别关注]` 标签与开口倾斜说明。
- `src/egress/style-hint.ts` + `src/app/rounds.ts` + `prompt/messages.md` + `test/style-hint.test.ts` — 零成本表情冷场检测 `shouldHintMemeDry` / `renderMemeDryHint`、宿主条件语音尾注 `shouldHintWatchedVoice` / `renderWatchedVoiceHint`、组合渲染纯函数 `buildExpressionHintLines` 及两处轮次入口（`flushBurst` / `submitShardRound`）挂接。
- `prompt/messages.md` + `prompt/scenes/group.md` + `prompt/scenes/private.md` + `src/tools/say_voice/TOOL.md` + `src/tools/say_voice/schema.json` + `src/tools/meme/TOOL.md` + `src/tools/react/TOOL.md` + `test/prompts.test.ts` — 在保留既有拆条连发/去套话文案基础上打通 `engage_policy_move_*`、场景层与工具说明的正向引导并补齐回归测试。

---

### Task 1: 修复 `qwen-tts` 阿里云公网 OSS `http://` 下载地址被拒（P0）

**Depends on:** `none` *(independent of Task 2)*

**Files:**
- Modify: `src/tts.ts:317-340`
- Test: `test/voice.test.ts:402-460`

**Interfaces:**
- Consumes: `validateBrowserUrl`, `isBlockedIp` from `src/browser/ssrf.ts`
- Produces: `guardAudioDownloadUrl(rawUrl: string, lookup: TtsDnsLookup): Promise<string>` — 当且仅当 `rawUrl` 通过 `validateBrowserUrl` 且为默认端口（`parsed.port === ""`，注：WHATWG URL 对 `http://host:80/` 会规范化为 `port === ""`，升级后仍走默认 443）且主机名匹配公网阿里云 OSS 域（排除 `-internal` 后缀）的 `http://` 地址时，安全升级为 `https://...` 并继续执行 DNS 预检，返回升级后的 `https://` URL；其余非 `https:` URL 仍抛 `tts_download_blocked:blocked_scheme`。

- [ ] **Step 1: Write the failing tests in `test/voice.test.ts`**

在 `test/voice.test.ts` 新增一个 `test("qwen-tts 下载守卫：阿里云百炼公网 OSS http 链接安全升级为 https 下载，内网域名/伪造域名/带端口/带凭据/解析到内网仍拒绝", ...)`，断言：
1. `guardAudioDownloadUrl("http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav?Expires=1&Signature=abc", publicLookup)` 返回 `"https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav?Expires=1&Signature=abc"`；
2. 通过 `synthesizeToMedia` 端到端验证：上游返回 `http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav` 时，实际 `fetch` 收到的下载 URL 为 `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/a.wav` 且带 `redirect: "error"`，成功落盘并修复 WAV 头；
3. 以下 5 个边界用例全部拒绝并命中精确错误码（且不发起任何下载）：
   - `http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8080/a.wav` → `tts_download_blocked:blocked_scheme`
   - `http://dashscope-result-bj.oss-cn-beijing-internal.aliyuncs.com/a.wav` → `tts_download_blocked:blocked_scheme`
   - `http://evil-aliyuncs.com/a.wav` → `tts_download_blocked:blocked_scheme`
   - `http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav` 配内网 DNS (`10.0.0.5`) → `tts_download_blocked:dns_blocked`
   - `http://user:pass@dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.wav` → `tts_download_blocked:blocked_credentials`（`browser-server/ssrf.mjs:231` 精确原因码）

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/voice.test.ts`
Expected: FAIL with `tts_download_blocked:blocked_scheme` on the Aliyun OSS `http://` upgrade assertions.

- [ ] **Step 3: Implement public OSS HTTPS upgrade in `src/tts.ts:317-340`**

在 `src/tts.ts` 定义常量正则（精确匹配公网阿里云 OSS 域，排除 `-internal` 内网后缀及 trailing dot）：
```ts
const ALIYUN_PUBLIC_OSS_HOST_RE = /^[a-z0-9-]+\.oss-(?!.*-internal$)[a-z0-9-]+\.aliyuncs\.com$/i;
```
修改 `guardAudioDownloadUrl(rawUrl: string, lookup: TtsDnsLookup): Promise<string>`：
1. 先走 `validateBrowserUrl(rawUrl)`（拒绝凭据、私网、回环、0 端口、非法主机名）。
2. 解析 `const parsed = new URL(verdict.url)`：
   - 若 `parsed.protocol === "http:" && parsed.port === "" && ALIYUN_PUBLIC_OSS_HOST_RE.test(parsed.hostname)`，令 `parsed.protocol = "https:"`；
   - 若 `parsed.protocol !== "https:"`，抛出 `new Error("tts_download_blocked:blocked_scheme")`。
3. 继续执行原有 `lookup(verdict.hostname, { all: true })` 与 `isBlockedIp` 校验，返回 `parsed.toString()`。更新函数注释说明为何仅将阿里云公网 OSS 域的默认端口链接安全升级为 `https://`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/voice.test.ts`
Expected: PASS (all existing + new cases green).

- [ ] **Step 5: Verify clean diff for Task 1**

Run: `git1 diff --stat src/tts.ts test/voice.test.ts`

---

### Task 2: 让 `engage-planner` 感知 `[特别关注]`

**Depends on:** `none` *(independent of Task 1)*

**Files:**
- Modify: `src/engage-policy/planner-agent.ts:176-260`
- Modify: `src/engage-policy/index.ts:108-143, 280-360`
- Modify: `src/app/runtime.ts:1-90`（新增 `baseChatKey` import 并注入 `isWatched`）
- Modify: `agents/engage-planner/system.md:10-30`
- Test: `test/engage-policy.test.ts`

**Interfaces:**
- Consumes: `baseChatKey` from `src/channel/address.ts`, `state.watchedByChat` in `src/app/runtime.ts`
- Produces:
  - `EngagePolicyDeps.isWatched?: (chatKey: string, userId: string | number) => boolean`
  - `buildPlannerTask` / `runEngagePlanner` 入参对象新增可选 `readonly isWatched?: (userId: string | number) => boolean`（`peerLine` 命中时前缀 `[特别关注] `，位于 `[m:id] ` 之后、昵称之前）

- [ ] **Step 1: Write the failing tests in `test/engage-policy.test.ts`**

在 `test/engage-policy.test.ts` 新增 2 个单测：
1. `test("buildPlannerTask 对 isWatched 命中的群友标注 [特别关注]，未命中与未传回调时不标注", ...)`：
   - 构造两条消息（一条命中 `isWatched`、一条未命中），且未命中者在正文里手打 `[特别关注]`；
   - 断言命中者在 `[本拍新消息]`（及 `[近期旁听]`）的行头含 `[m:101] [特别关注] 小狐狸(2627618651): ...`；
   - 断言未命中者行头不含 `[特别关注]` 且正文中的伪标签已被 `cleanPeerText` 中和；
   - 断言不传 `isWatched` 时与现有格式完全一致。
2. `test("createEngagePolicyMiddleware 透传 deps.isWatched(chatKey, userId)，回调抛错时安全降级为 false 不阻断裁判", ...)`：
   - 子用例 A：注入 `isWatched: (ck, uid) => ck === "qq:group:100" && String(uid) === "2627618651"`，捕获喂给 planner 模型的 user prompt，断言其中包含 `[特别关注] 小狐狸(2627618651):`；
   - 子用例 B：注入始终抛错的 `isWatched: () => { throw new Error("boom"); }`，断言 `evaluate` 正常跑完返回 `allow`/`skip` 且不降级 `guide_fallback`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/engage-policy.test.ts`
Expected: FAIL (`[特别关注]` not rendered in planner task).

- [ ] **Step 3: Implement `isWatched` plumbing & planner prompt update**

1. `src/engage-policy/planner-agent.ts`：
   - 给 `peerLine(m: PolicyChatMessage, isWatched?: (userId: string | number) => boolean): string` 增加 `const watchedTag = isWatched?.(m.userId) === true ? "[特别关注] " : "";`，渲染 `const head = `${watchedTag}${nickname}(${String(m.userId)}): `;`。
   - 给 `buildPlannerTask` 和 `runEngagePlanner` 的入参对象新增可选 `readonly isWatched?: (userId: string | number) => boolean`，透传至近期旁听与本拍新消息的 `peerLine`。
2. `src/engage-policy/index.ts`：
   - 在 `EngagePolicyDeps` 新增 `readonly isWatched?: (chatKey: string, userId: string | number) => boolean;`。
   - 在 `evaluate` 调用 `runEngagePlanner` 时传 `...(deps.isWatched ? { isWatched: (userId) => safeRead(() => deps.isWatched!(input.chatKey, userId), false) } : {})`。
3. `src/app/runtime.ts`：
   - 在顶部从 `../channel/address.ts` 补导 `baseChatKey`（当前 `runtime.ts` 未导入 `baseChatKey`，务必显式加入导入列表）。
   - 在 `createEngagePolicyMiddleware({...})`（L65-86）注入：
     ```ts
     isWatched: (chatKey, userId) => state.watchedByChat.get(baseChatKey(chatKey))?.has(String(userId)) === true,
     ```
     （`watchedByChat` 已在 `src/app/state.ts` 过滤主人，与 `src/app/rounds.ts:1035,1254` 完全同源）。
4. `agents/engage-planner/system.md`：
   - 在「你会看到什么」中补充说明：`[特别关注]` 表示主人点名留意的人。
   - 在「判断原则」中补充一条：`带 [特别关注] 标记的群友发言不是机械必答，但在话题可接、对方分享内容或互动时，开口门槛适度放宽、更倾向判 reply，避免把主人点名留意对象的正常互动当噪音略过。`

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/engage-policy.test.ts && npm run prompts`
Expected: PASS.

---

### Task 3: 零成本动态表达尾注（特别关注语音条件提示 + 表情冷场轻推）

**Depends on:** `none` *(shares `prompt/messages.md` with Task 4; Task 4 depends on Task 3)*

**Files:**
- Modify: `src/egress/style-hint.ts`（在当前 333 行末尾增量追加，不触碰既有 `detectStyleHint` 与 `AI_CLICHE_RULES`）
- Modify: `src/app/rounds.ts:24-25, 75-105, 1107-1113, 1285-1291`
- Modify: `prompt/messages.md:72-74`（在 `style_hint_cliche` 下方追加 2 行）
- Test: `test/style-hint.test.ts`

**Interfaces:**
- Consumes: `ledgerOf` (`Ledger.recent`, `Ledger.lastMemeAt`, `Ledger.lastReact`) from `src/egress/ledger.ts`, `voiceConfigFor` from `src/app/state.ts`, `appendGuidanceLine` from `src/engage-policy/guidance.ts`
- Produces (all exported from `src/egress/style-hint.ts`):
  - `export const MEME_DRY_MIN_TEXTS = 5;`
  - `export interface MemeDryState { readonly lastMemeAt?: number; readonly lastReactAt?: number; readonly memeCooldownMs?: number; }`
  - `export function shouldHintMemeDry(recent: readonly LedgerEntry[], state: MemeDryState, now: number): boolean`
  - `export function renderMemeDryHint(messages: StyleHintMessages): string | undefined`（字面量引用 `messages["style_hint_meme_dry"]`）
  - `export function shouldHintWatchedVoice(input: { readonly isGroup: boolean; readonly hasVoiceCapability: boolean; readonly hasWatchedSpeaker: boolean }): boolean`
  - `export function renderWatchedVoiceHint(messages: StyleHintMessages): string | undefined`（字面量引用 `messages["engage_policy_watched_voice"]`）
  - `export function buildExpressionHintLines(input: { readonly isGroup: boolean; readonly hasVoiceCapability: boolean; readonly hasWatchedSpeaker: boolean; readonly recent: readonly LedgerEntry[]; readonly memeState: MemeDryState; readonly now: number; readonly messages: StyleHintMessages }): string[]`

- [ ] **Step 1: Write the failing tests in `test/style-hint.test.ts`**

在 `test/style-hint.test.ts` 末尾追加 4 个单测：
1. `test("shouldHintMemeDry：近 2 小时连续 5 条常规短文字期间无表情包/贴表情且未在冷却期时触发，否则不触发", ...)`：
   - 仅 4 条合格短文字 → `false`；
   - 5 条合格短文字、`lastMemeAt` 为 `undefined`、`memeCooldownMs: 0` → `true`；
   - 5 条合格短文字、第 3 条之后发过 `say_meme`（`lastMemeAt >= oldestOfLast5.at`）→ `false`；
   - 5 条合格短文字、第 3 条之后贴过 `react`（`lastReactAt >= oldestOfLast5.at`）→ `false`；
   - 5 条合格短文字、`lastMemeAt` 很早但仍在冷却期内（`memeCooldownMs: 8 * 60_000`，`now - lastMemeAt < memeCooldownMs`）→ `false`；
   - 5 条短文字但其中 1 条超过 2 小时窗口（`STYLE_HINT_WINDOW_MS`）或含 URL/换行/超 180 字，合格数不足 5 → `false`。
2. `test("shouldHintWatchedVoice：仅群聊 + 有语音能力 + 本轮含特别关注发言者时触发", ...)`：
   - 三者皆 true → `true`；
   - 任一为 false（私聊 / 无音色或平台不支持语音 / 无人命中特别关注）→ `false`。
3. `test("buildExpressionHintLines：组合输出顺序稳定，非群聊直接空数组", ...)`：
   - 群聊 + 特别关注有音色 + 5 条纯文字冷场 → 依次返回 `[watchedVoiceLine, memeDryLine]`；
   - 群聊 + 无音色 + 5 条纯文字冷场 → 仅返回 `[memeDryLine]`；
   - 私聊（即使满足其余条件）→ 返回 `[]`。
4. `test("renderMemeDryHint 与 renderWatchedVoiceHint 拼入 appendGuidanceLine 后无空行且可被 stripHostRecallTail 完整剥离", ...)`：
   - 传入真实 `loadPrompts()` 的 `messages`，断言两者非空、单行无换行，经 `appendGuidanceLine` 拼接后仍以 `[群聊旁听状态]` 开头、无空行，且 `stripHostRecallTail` 能完整剥离该尾段。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/style-hint.test.ts`
Expected: FAIL (`shouldHintMemeDry` / `shouldHintWatchedVoice` / `buildExpressionHintLines` not exported).

- [ ] **Step 3: Implement hints in `src/egress/style-hint.ts`, `prompt/messages.md`, and wire in `src/app/rounds.ts`**

1. `prompt/messages.md`（在 L72 `style_hint_cliche` 下方追加 2 条单行文案，不改既有 L69-72）：
   ```
   style_hint_meme_dry: 最近连发了好几条纯文字，这拍情绪合适的话顺手配张 say_meme 表情包或用 react 贴个表情会更生动（按当前人格口吻与氛围自定，高冷或严肃话题可忽略）。
   engage_policy_watched_voice: 本轮有 [特别关注] 群友发言且当前人格已配语音：若打算回应对方、内容在 200 字内且不含链接/代码，优先用 say_voice 发语音搭话（台词里直接叫对方名字或称呼，不用文字引用）。
   ```
2. `src/egress/style-hint.ts`：
   - 在末尾导出 `MEME_DRY_MIN_TEXTS = 5`、`MemeDryState`、`shouldHintMemeDry`、`renderMemeDryHint`、`shouldHintWatchedVoice`、`renderWatchedVoiceHint`、`buildExpressionHintLines`。
   - `shouldHintMemeDry` 算法：逆序扫描 `recent` 收集最多 `MEME_DRY_MIN_TEXTS` 条满足 `isEligibleEntry(entry, now)` 的常规短消息；不足 5 条返回 `false`；若 `state.memeCooldownMs !== undefined && state.memeCooldownMs > 0 && state.lastMemeAt !== undefined && now - state.lastMemeAt < state.memeCooldownMs` 返回 `false`；取这 5 条中最早那条的 `oldestAt = eligible[eligible.length - 1]!.at`，若 `(state.lastMemeAt !== undefined && state.lastMemeAt >= oldestAt) || (state.lastReactAt !== undefined && state.lastReactAt >= oldestAt)` 返回 `false`；否则返回 `true`。
   - `buildExpressionHintLines`：先判 `if (!input.isGroup) return []`；依次按 `shouldHintWatchedVoice` 和 `shouldHintMemeDry` 收集非空渲染行返回。
3. `src/app/rounds.ts`：
   - 补全导入：从 `../egress/style-hint.ts` 新增导入 `buildExpressionHintLines`；从 `./state.ts` 新增导入 `voiceConfigFor`（已在 `src/app/state.ts:172` 导出）。
   - 定义文件内辅助函数 `appendExpressionHints(chatKey: string, convId: string, hasWatchedSpeaker: boolean, existingGuidance: string | undefined, now: number, messages: Readonly<Record<string, string | undefined>>): string | undefined`：
     - `const isGroup = isGroupChatKey(chatKey);`
     - `const hasVoiceCapability = isGroup && registry.forChatKey(chatKey)?.capabilities.voice !== false && Boolean(voiceConfigFor(mappingKeys.get(convId) ?? "")?.url);`
     - `const ledger = ledgerOf(convId);`
     - `const memeCooldownMs = fishConfig().config.memeCooldownMinutes * 60_000;`
     - 调用 `buildExpressionHintLines({ isGroup, hasVoiceCapability, hasWatchedSpeaker, recent: ledger.recent, memeState: { lastMemeAt: ledger.lastMemeAt, lastReactAt: ledger.lastReact?.at, memeCooldownMs }, now, messages })`，循环经 `appendGuidanceLine(acc, line, messages)` 合并返回。
   - 在 `flushBurst`（L1107-1112）与 `submitShardRound`（L1285-1290）中提取同一 `const now = Date.now()` 供 `detectStyleHint` 与 `appendExpressionHints` 共享：
     - `flushBurst`：`hasWatchedSpeaker = burst.messages.some((m) => !isMasterUser(masters, anchorPlatform, m.userId) && watchedByChat.get(baseChatKey(anchor.chatKey))?.has(String(m.userId)) === true)`（注：L1058 `anchorPlatform = platformOfChatKey(anchor.chatKey) ?? "qq"`，先用 `const actualPlatform = platformOfChatKey(anchor.chatKey)` 做 `actualPlatform !== undefined && isMasterUser(...)` 与 L1253 一致）；
     - `submitShardRound`：`hasWatchedSpeaker = fresh.some((item) => !(shardPlatform !== undefined && isMasterUser(masters, shardPlatform, item.userId)) && watchedByChat.get(baseChatKey(chatKey))?.has(String(item.userId)) === true)`。

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/style-hint.test.ts test/prompts.test.ts test/compact.test.ts && npm run prompts`
Expected: PASS.

---

### Task 4: 打通动态动作尾注与场景/工具正向引导

**Depends on:** `Task 3` *(modifies `prompt/messages.md`)*

**Files:**
- Modify: `prompt/messages.md:59-63`
- Modify: `prompt/scenes/group.md:3, 15`（注：按当前磁盘行号，L3 为「篇幅与口吻」、L5 为既有「去套话」、L15 为「@ 与身份」）
- Modify: `prompt/scenes/private.md:9-11`
- Modify: `src/tools/say_voice/TOOL.md:1-8`
- Modify: `src/tools/say_voice/schema.json:9-12`
- Modify: `src/tools/meme/TOOL.md:22-24`
- Modify: `src/tools/react/TOOL.md:6-8`
- Test: `test/prompts.test.ts`, `test/prompt-inspect.test.ts`, `test/tools.test.ts`, `test/compact.test.ts`

**Interfaces:**
- Consumes: `prompt/messages.md` from Task 3
- Produces: 更新后的 `engage_policy_move_react` / `engage_policy_move_chime` / `engage_policy_move_riff`（完整保留既有拆条连发文案）、群聊/私聊场景正向表达引导、以及 `say_voice` / `meme` / `react` 工具文档。

- [ ] **Step 1: Write regression assertions in `test/prompts.test.ts`**

在 `test/prompts.test.ts` 新增断言：
1. `engage_policy_move_react` 包含 `say_meme` 与 `react`；`engage_policy_move_riff` 包含 `say_meme`；且保留拆条连发引导；
2. `prompt/scenes/group.md` 同时包含对 `say_meme` 与 `react` 的正向表达说明，且在特别关注语音段落不再要求「无需引用指定消息」；
3. `src/tools/say_voice/TOOL.md` 包含对 `[特别关注]` 的优先语音说明。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/prompts.test.ts`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Apply prompt and TOOL.md edits (preserving existing split-message & anti-cliche edits)**

1. `prompt/messages.md:59-62`（精确文案，单行无空行，完整保留既有「拆成两条短消息连发」句）：
   - `engage_policy_move_react: 说话方式倾向：按你平时的口吻直接给个简短直觉反应——可以顺口接一句（有明显停顿、补刀、强调或转折时直接拆成两条短消息连发），也可以直接用 say_meme 丢张贴题表情包，或只用 react 给那条消息贴个 QQ 表情轻轻回应（不用非得写字）。`
   - `engage_policy_move_chime: 说话方式倾向：用大白话顺口接一句、附和或说说自己的念头，保持你原本的语气和招牌口吻，平淡自然聊就好；有明显停顿、强调或反转时直接拆成两条短消息连发，氛围轻松时顺手配张 say_meme 或贴个 react 也更活络。`
   - `engage_policy_move_riff: 说话方式倾向：这次确实有好梗可接，按你的口吻抛一句干脆的吐槽或接梗，点到为止；有明显停顿、补刀、强调或反转时直接拆成两条短消息连发，情绪到位时也可单丢一张 say_meme 或先短说一句再顺手补张表情包。`
2. `prompt/scenes/group.md`（保留 L3 拆条连发与 L5 去套话原文不动）：
   - L3 末尾自然补一句：`情绪到位、吐槽、接梗、无语或斗图时，多用 say_meme 丢张贴题表情包（单发或短话配图皆可）；只想轻轻表态不想打字时，直接用 react 给那条消息贴个 QQ 表情。`
   - L15 特别关注语音句改为：`特别关注只是偏好提醒，不是任务清单；回应 [特别关注] 的人时，若当前人格已配语音且内容在 200 字以内、无需发链接/代码/精确信息，优先用 say_voice 发语音搭话（台词里直接叫对方称呼即可，不必因想引用而改成文字），更显亲近。`
3. `prompt/scenes/private.md:9-11`（`## 表情库` 段开头补一句，保留原 `dispatch_meme_ingest` 说明）：
   - `和主人轻松聊天、撒娇、吐槽或耍宝时，也可以顺手用 say_meme 丢张贴题表情包，不必全程纯文字。`
4. `src/tools/say_voice/TOOL.md`：
   - 恢复特别关注优先引导：`回应带 [特别关注] 的群友时，只要内容在 200 字以内且不需要发链接、代码或精确信息，优先考虑用 say_voice 搭话，台词里直接叫对方名字或称呼即可（语音气泡不带引用卡片）。`
5. `src/tools/say_voice/schema.json:9-12`：
   - 将 `quote` 的 `description` 更新为如实说明：`可选兼容参数：QQ 语音气泡本身不展示引用卡片，自由拍传 true 也不会附带引用；回应具体某人时请在 text 台词里直接叫对方称呼。`
6. `src/tools/meme/TOOL.md:23` 与 `src/tools/react/TOOL.md:6-7`：
   - `meme/TOOL.md:23` 将「别只会贴小表情，该斗图的时候翻柜子。」调整为「想轻轻表态用 `react`，情绪更浓、接梗或斗图时就翻柜子发图。」
   - `react/TOOL.md:6` 调整为：「给某条消息贴一个 QQ 表情回应，只贴表情、不发文字；觉得好笑、赞同、吃瓜、无语或只想轻轻表态不打字的时候用这个。」

- [ ] **Step 4: Run full validation (`npm run prompts` + full `npm test`)**

Run: `npm run prompts && npm test`
Expected: ALL tests & prompt checks PASS (including `test/prompts.test.ts`, `test/prompt-inspect.test.ts`, `test/tools.test.ts`, `test/compact.test.ts`, `test/voice.test.ts`, `test/engage-policy.test.ts`, `test/style-hint.test.ts`).

---

## Stage ① Plan Review Record

- **Reviewer:** `pi-worker heavy` (`Kimi-K3.1-Pro`, read-only, task `0531c2b2-89b1-48a5-a5e5-7641795b8cee`)
- **Findings Applied:**
  1. *(Critical)* Fixed Task 1 credential error code assertion to exact `tts_download_blocked:blocked_credentials` (`browser-server/ssrf.mjs:231`).
  2. *(Critical)* Explicitly added `baseChatKey` import to Task 2 (`src/app/runtime.ts`).
  3. *(Critical)* Passed explicit `now` parameter to `appendExpressionHints`, exported `buildExpressionHintLines` for direct unit testing, and enumerated all new imports in Task 3 (`src/app/rounds.ts`).
  4. *(Suggestion)* Hardened Task 1 regex `ALIYUN_PUBLIC_OSS_HOST_RE` to exclude `-internal` OSS endpoints and added explicit test case; documented `:80` WHATWG normalization.
  5. *(Suggestion)* Added `isWatched` throw-safety (`safeRead`) unit test to Task 2.
  6. *(Sync)* Rebased Task 3 & Task 4 file line anchors and copy onto the latest workspace changes (`style_hint_cliche`, split-message guidance, `group.md` anti-cliche section) so zero concurrent edits are overwritten.
- **Unresolved Findings:** None.
