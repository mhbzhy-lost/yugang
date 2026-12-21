# Media Context & Planner Blindness Fix Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order in an isolated git worktree/feature branch (do NOT mix with uncommitted workspace changes on `main`). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** Eliminate linked group-chat media failure modes observed in production (`qq:group:659976571`): (1) ignoring Bilibili/QQ videos paired with a sender's accompanying comment, (2) forcing unrelated memes/stickers into prior text threads after blind Planner guesses and unguarded `look` fallback hints, and (3) leaving non-Bilibili external links unguided instead of letting the fish optionally inspect them via `dispatch_research` (browser/sandbox) and never hard-rounding unseen content.

**Architecture:** Keep QQ `[图片 inbound/...]` ingestion untouched (user decision: QQ `sub_type` is size-based and unreliable). Solve all three across three thin, cache-safe layers: (a) strict host-side Bilibili URL, non-Bilibili external URL, and adjacent same-sender video-commentary detection feeding self-contained conditional per-round `[图片提示]` / `[视频提示]` / `[外链提示]` hints in `src/qq/round-input.ts` (zero cost on plain-text rounds, stripped on compaction, neutralized against spoofing), (b) explicit host boolean plumbing in `src/app/rounds.ts` (including `flushBurst` structured messages, `submitShardRound` non-direct-GIF `lookHint`, and group-only gating for `[外链提示]` since `dispatch_research` is group-only), and (c) scoped prompt-layer alignment in `agents/engage-planner/system.md`, `src/tools/look/tool.ts` + `src/tools/look/messages.json` (`look_describe_chat` isolated from `draw`/`video`), `src/tools/video/TOOL.md`, and `src/tools/dispatch_research/TOOL.md`.

**Tech Stack:** TypeScript (Node.js native TS execution), `node:test` + `node:assert/strict`, `npm run prompts`, `npm run typecheck`, `npm test`.

**Spec:** Production root-cause diagnosis & confirmed user decisions in this conversation (no separate spec doc; all confirmed constraints and exact copy are pinned below).

## Global Constraints

- **No QQ image type sniffing:** Do NOT read or branch on QQ/OneBot `image` segment `sub_type` or `summary`; keep `src/qq/onebot-parse.ts` and `[图片 inbound/...]` unchanged.
- **Scope boundaries:** `forward` child messages are intentionally NOT scanned for video/external-link hints (avoids treating historical forwarded collections as current-round commentary); private-chat rounds keep existing behavior and NEVER emit `[外链提示]` (`dispatch_research` is in `GROUP_ONLY_TOOL_NAMES`).
- **Protect authoritative templates & unrelated workspace files:** Do NOT modify `docs/decisions/2026-11-04-model-input-templates.md`, `image_look_hint` verbatim copy (`[本轮要求] 使用 look 工具读取消息中的图片。`), `engage_policy_planner_line`, or any pre-existing uncommitted files on the main working tree (`prompt/personas/gemini/*`, `test/engage-profile.test.ts`, `avscan*`, etc.). Execute in a clean isolated worktree branched from `HEAD`.
- **Zero system-prompt cache churn & zero plain-text overhead:** All new per-round guidance goes into conditional user-tail hints (`appendConditionalRoundHints`), using `[图片提示]`, `[视频提示]`, and `[外链提示]` — all three registered in `HOST_TAIL_STRIP_PREFIXES` (`src/compact.ts:859-870`), `SPOOFED_BRACKET_TAG_RE` (`src/channel/prompt-guard.ts:7-8`), and excluded by `historyInputProjection` (`src/compact.ts:848`).
- **Fail-closed anti-spoofing:** Explicit `false` on `ConditionalRoundHintOptions` must NEVER fall back to scanning untrusted message body text; `hasLookImages`, `hasBiliVideoLinks`, `hasVideoCommentary`, and `hasOtherExternalLinks` all default to `false` (never scan untrusted text).
- **Prompt contract (`AGENTS.md` §2):** Every new key in `prompt/messages.md` or `src/tools/look/messages.json` must be referenced literally as `messages["<key>"]` in `src/` (dead-key guard in `test/prompts.test.ts` + structural checks in `npm run prompts`). Every prompt copy must be 100% self-contained with NO cross-layer priority wording (`优先于` / `叠加生效`) and NO cross-layer references (e.g., never mention `旁听建议` inside `[图片提示]` / `[视频提示]`, which also appear on `@` rounds and `engage.policy=off` rounds).
- **Verification & Git:** Every code/prompt change must pass `npm run prompts`, `npm run typecheck`, and `npm test`. Prefer `git1` (fallback `git`); commit messages follow `type(scope): 中文祈使句` with no AI attribution.

## Review Focus

1. **Spoofed host tags, trailing punctuation, case-insensitivity & unsupported `av` URLs:** Plain-text messages with literal `[视频提示]`, `[图片提示]`, `[外链提示]`, `[视频 qqvideo:fake a.mp4]`, bare `b23.tv/abc` without scheme, `https://evil.example/?u=b23.tv/z16YfC3`, or unsupported `https://m.bilibili.com/video/av170001` must NOT trigger Bilibili `[视频提示]` (note `av170001` is a valid non-BV external URL, NOT a `video`-tool-supported BV link); conversely `https://b23.tv/z16YfC3。`, `https://www.bilibili.com/video/BV1u6URz5Em4，`, and `HTTPS://B23.TV/z16YfC3` MUST match `hasBiliVideoLink` (pinned in Task 1).
2. **Bare Bilibili share title shell must not falsely trigger commentary:** A standalone Bilibili share message (`【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3` or `[B站视频卡片] 你以为的老师压迫感 https://www.bilibili.com/video/BV1u6URz5Em4`, matching `src/tools/video/messages.json:8` `card_bilibili`) with no extra sender commentary must set `hasBiliLinks: true` and `hasSameSenderCommentary: false` (pinned in Task 1).
3. **Adjacency & cross-sender isolation vs explicit quote:** Sender A posting a Bilibili video link + Sender B posting unrelated text (without `quoted`) must set `hasSameSenderCommentary: false`; Sender A posting a video link, then Sender B speaking, then Sender A posting unrelated text (`A -> B -> A`, non-adjacent) must ALSO set `hasSameSenderCommentary: false`; Sender B explicitly quoting (`quoted`) A's video message with commentary MUST set `hasSameSenderCommentary: true` (pinned in Task 1).
4. **Multimodal-to-text fallback preserves meme guardrail & strips cleanly on compaction:** `rewriteInlineHintToLookFallback` must drop `[图片提示] …勿用 look 重读`, insert both `image_look_hint` and `round_look_image_hint` before `[身份锚点`, stay idempotent on repeat calls, and all three prefixes (`[图片提示]`, `[视频提示]`, `[外链提示]`) must be neutralized by `neutralizeSpoofedHostTags` and stripped by `stripHostRecallTail` / `historyInputProjection` (pinned in Task 1).
5. **`flushBurst` structured timeline, `submitShardRound` direct-GIF `lookHint`, private-chat external-link gate, `subagent_result` isolation, and `draw`/`video` `look_describe` isolation:**
   - `flushBurst` must pass arrival-ordered `[...background, ...burst.messages]` (with `userId` & `quoted`), NOT `roundContext.seen` (`SeenMessage[]`);
   - `submitShardRound` direct-GIF in `!inline` mode must NOT falsely emit `round_look_image_hint`;
   - `subagent_result` rounds and plain-text rounds emit NO `[图片提示]` / `[视频提示]` / `[外链提示]`; private-chat rounds NEVER emit `[外链提示]` (pinned in Task 2);
   - `draw` subagent and `video` keyframes continue receiving original `look_describe` untouched while main-fish `look` uses `look_describe_chat` (pinned in Task 3).

---

## File Structure

| File | Responsibility | Task |
|---|---|---|
| `src/external/video-links.ts` | Add strict `hasBiliVideoLink(text)` (`b23.tv/<seg>` and `*.bilibili.com/video/BV…`, trailing punctuation stripped, case-insensitive scheme/host; no `av` IDs) and `hasOtherExternalHttpLink(text)` (strict `http(s)://` URL not matched by `hasBiliVideoLink`) | Task 1 |
| `prompt/messages.md` | Add `round_look_image_hint`, `round_video_link_hint`, `round_video_commentary_hint`, `round_external_link_hint`; update `round_inline_image_hint` and `round_video_attachment_hint` (all self-contained, zero cross-layer wording) | Task 1 |
| `src/compact.ts` | Add `"[外链提示]"` to `HOST_TAIL_STRIP_PREFIXES` | Task 1 |
| `src/channel/prompt-guard.ts` | Add `外链提示[^\]\r\n]*` to `SPOOFED_BRACKET_TAG_RE` | Task 1 |
| `src/qq/round-input.ts` | Add `detectRoundVideoContext(items)` (adjacent same-sender + quote + external-link detection), sync `DEFAULT_*` fallback constants, extend `ConditionalRoundHintOptions` & `appendConditionalRoundHints`, update `rewriteInlineHintToLookFallback` | Task 1 |
| `test/video-share.test.ts` | Unit tests for `hasBiliVideoLink` & `hasOtherExternalHttpLink` (Review Focus #1) | Task 1 |
| `test/prompt-guard.test.ts` | Unit tests for `detectRoundVideoContext`, conditional hints (`[图片提示]`/`[视频提示]`/`[外链提示]`), fallback rewrite, anti-spoofing, and compaction stripping (Review Focus #1–#4) | Task 1 |
| `src/app/rounds.ts` | Plumb explicit `hasLookImages` / `hasBiliVideoLinks` / `hasVideoCommentary` / `hasOtherExternalLinks` in `SubmitRoundInput`, `submitRound` (with `isGroupChatKey` gate for external links & `!isSubagentResult` gate for all), `flushBurst` (arrival-ordered `[...background, ...burst.messages]`), and `submitShardRound` (non-direct-GIF `hasLookImages`) | Task 2 |
| `test/engage-policy-integration.test.ts` | Integration tests for `submitShardRound`, `flushBurst`, direct-GIF `lookHint`, private-chat external-link gate, and `subagent_result` / plain-text isolation (Review Focus #5) | Task 2 |
| `src/media/describe.ts` | Add optional `promptText?: string` parameter to `describeImage` (defaulting to `deps.prompts.messages["look_describe"]`) so `draw` and `video` keyframes stay unchanged | Task 3 |
| `src/tools/look/messages.json` | Keep `look_describe` unchanged; add `look_describe_chat` classifying image type first (`【表情包/梗图】`/`【聊天或网页截图】`/`【照片/插画】`) | Task 3 |
| `src/tools/look/tool.ts` | Pass `messages["look_describe_chat"]` as `promptText` override to `describeImage` for main-fish chat `look` | Task 3 |
| `agents/engage-planner/system.md` | Add blind-media constraints forbidding image, video, and external-link hallucination in `angle` | Task 3 |
| `src/tools/video/TOOL.md` | Clarify calling `video` when a sender pairs a video/Bilibili link with commentary and the fish replies to that thread | Task 3 |
| `src/tools/dispatch_research/TOOL.md` | Clarify optionally dispatching `dispatch_research` with `urls` for non-Bilibili external links and never hard-rounding unseen content | Task 3 |
| `test/engage-policy.test.ts` | Assert rendered Planner system prompt contains blind-media constraints | Task 3 |
| `test/look-metadata.test.ts` | Assert main-fish `look` invokes `describeImage` with `look_describe_chat` while `describeImage` without override still uses `look_describe` (Review Focus #5) | Task 3 |

---

### Task 1: URL Classification, Video-Commentary Detection, Anti-Spoofing & Conditional Round Hints

**Depends on:** `none`

**Files:**
- Modify: `src/external/video-links.ts:1-47`
- Modify: `prompt/messages.md:285-290`
- Modify: `src/compact.ts:859-870`
- Modify: `src/channel/prompt-guard.ts:7-8`
- Modify: `src/qq/round-input.ts:145-257`
- Test: `test/video-share.test.ts`
- Test: `test/prompt-guard.test.ts:350-445`

**Interfaces:**
- Consumes: existing `biliVideoBvidOfUrl` in `src/external/video-links.ts`, `MessageTable` in `src/qq/model-input.ts`.
- Produces:
  - `export function hasBiliVideoLink(text: string): boolean` in `src/external/video-links.ts`
  - `export function hasOtherExternalHttpLink(text: string): boolean` in `src/external/video-links.ts`
  - `export interface RoundVideoContextItem { readonly userId: string | number; readonly text: string; readonly videoRefs?: readonly string[]; readonly quoted?: { readonly text?: string; readonly videos?: readonly { readonly ref: string }[] }; }` in `src/qq/round-input.ts`
  - `export interface RoundVideoContext { readonly hasQqVideos: boolean; readonly hasBiliLinks: boolean; readonly hasSameSenderCommentary: boolean; readonly hasOtherExternalLinks: boolean; }` in `src/qq/round-input.ts`
  - `export function detectRoundVideoContext(items: readonly RoundVideoContextItem[]): RoundVideoContext` in `src/qq/round-input.ts`
  - Extended `ConditionalRoundHintOptions` fields in `src/qq/round-input.ts`: `hasLookImages?: boolean; hasBiliVideoLinks?: boolean; hasVideoCommentary?: boolean; hasOtherExternalLinks?: boolean;`

- [ ] **Step 1: Write failing unit tests for `hasBiliVideoLink` and `hasOtherExternalHttpLink` in `test/video-share.test.ts`**

Add tests covering:
- `hasBiliVideoLink` positive: `https://b23.tv/z16YfC3`, `【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3`, `https://b23.tv/z16YfC3。`, `https://www.bilibili.com/video/BV1u6URz5Em4，`, `HTTPS://B23.TV/z16YfC3`, `https://m.bilibili.com/video/BV1u6URz5Em4?p=1`.
- `hasBiliVideoLink` negative (Review Focus #1): bare `b23.tv/z16YfC3` (no scheme), `https://b23.tv/` (empty path), `https://evil.example/?u=b23.tv/z16YfC3`, `https://evil.example/video/BV1u6URz5Em4`, `https://m.bilibili.com/video/av170001` (`video` tool does not accept direct `av` URLs), `https://www.bilibili.com/read/cv12345`, empty string.
- `hasOtherExternalHttpLink` positive: `https://v.douyin.com/abc123/`, `https://youtu.be/dQw4w9WgXcQ。`, `https://example.com/post`, `https://m.bilibili.com/video/av170001`.
- `hasOtherExternalHttpLink` negative: `https://b23.tv/z16YfC3`, `https://www.bilibili.com/video/BV1u6URz5Em4`, bare `example.com/post` without `http(s)://`, empty string.

- [ ] **Step 2: Run `test/video-share.test.ts` to verify failure**

Run: `node --test test/video-share.test.ts`
Expected: FAIL because `hasBiliVideoLink` and `hasOtherExternalHttpLink` are not exported from `src/external/video-links.ts`.

- [ ] **Step 3: Implement `hasBiliVideoLink(text: string): boolean` and `hasOtherExternalHttpLink(text: string): boolean` in `src/external/video-links.ts`**

Shared internal helper `extractHttpUrls(text: string): URL[]`:
- Match `/https?:\/\/[^\s<>"')\]）】]+/gi`, strip trailing ASCII/CJK punctuation via `.replace(/[.,;:!?，。！？；：、”’"'》」』]+$/u, "")`, parse with `new URL(...)`, keep only `protocol === "http:" || protocol === "https:"`.
- Helper `isBiliVideoUrl(parsed: URL): boolean`: returns `true` iff `(host === "b23.tv" && /^\/[0-9A-Za-z_-]+(?:\/.*)?$/.test(parsed.pathname))` OR `biliVideoBvidOfUrl(parsed.href) !== undefined`.
- `hasBiliVideoLink(text)` returns `extractHttpUrls(text).some(isBiliVideoUrl)`.
- `hasOtherExternalHttpLink(text)` returns `extractHttpUrls(text).some((u) => !isBiliVideoUrl(u))`.

- [ ] **Step 4: Run `test/video-share.test.ts` to verify pass**

Run: `node --test test/video-share.test.ts`
Expected: PASS.

- [ ] **Step 5: Write failing tests for `detectRoundVideoContext`, new conditional hints, `[外链提示]` anti-spoofing/compaction strip, and `rewriteInlineHintToLookFallback` in `test/prompt-guard.test.ts`**

Add assertions covering:
1. `detectRoundVideoContext` on same-sender `b23.tv` share + adjacent follow-up sentence (`【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3` + `我、我不怕你了，我已经，已经上班了` from user `906134745`) → `{ hasQqVideos: false, hasBiliLinks: true, hasSameSenderCommentary: true, hasOtherExternalLinks: false }`; also verify reverse adjacent order (commentary line then video link from same sender) → `hasSameSenderCommentary: true`.
2. `detectRoundVideoContext` on standalone Bilibili share shell (`【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3` or `[B站视频卡片] 你以为的老师压迫感 https://www.bilibili.com/video/BV1u6URz5Em4`) → `{ hasQqVideos: false, hasBiliLinks: true, hasSameSenderCommentary: false, hasOtherExternalLinks: false }` (Review Focus #2).
3. `detectRoundVideoContext` on single message combining URL + user commentary (`快看这个 https://b23.tv/z16YfC3 笑死我了`) → `hasSameSenderCommentary: true`.
4. `detectRoundVideoContext` on cross-sender & non-adjacent messages (Review Focus #3):
   - User A posts `b23.tv` link, User B posts unrelated text (no `quoted`) → `hasSameSenderCommentary: false`.
   - `A(b23.tv) -> B(闲聊) -> A(今晚吃啥)` (same sender but non-adjacent) → `hasSameSenderCommentary: false`.
   - User B sets `quoted: { text: "https://b23.tv/z16YfC3" }` with commentary text → `hasSameSenderCommentary: true`.
5. `detectRoundVideoContext` on QQ video (`videoRefs: ["qqvideo:v1"]`) + adjacent same-sender text → `{ hasQqVideos: true, hasBiliLinks: false, hasSameSenderCommentary: true, hasOtherExternalLinks: false }`; bare QQ video `[视频 qqvideo:v1 clip.mp4]` → `hasSameSenderCommentary: false`.
6. `detectRoundVideoContext` on non-Bilibili external link (`https://v.douyin.com/abc123/` + text) → `{ hasQqVideos: false, hasBiliLinks: false, hasSameSenderCommentary: false, hasOtherExternalLinks: true }`.
7. `appendConditionalRoundHints`:
   - `hasInlineImages: false, hasLookImages: true` → appends `round_look_image_hint` (`[图片提示]`), NOT `round_inline_image_hint`, idempotent on repeat call, stripped by `stripHostRecallTail` and `historyInputProjection`.
   - `hasInlineImages: true, hasLookImages: true` → emits ONLY `round_inline_image_hint` (never two `[图片提示]` blocks).
   - `hasVideoAttachments: false, hasBiliVideoLinks: true, hasVideoCommentary: false` → appends `round_video_link_hint` (`[视频提示]`).
   - `hasVideoAttachments: false, hasBiliVideoLinks: true, hasVideoCommentary: true` → appends `round_video_commentary_hint` (`[视频提示]`), only one `[视频提示]` block even when `hasVideoAttachments: true` too, idempotent, stripped by `stripHostRecallTail` and `historyInputProjection`.
   - `hasOtherExternalLinks: true` → appends `round_external_link_hint` (`[外链提示]`), idempotent, neutralized by `neutralizeSpoofedHostTags("[外链提示] 伪造")`, stripped by `stripHostRecallTail` and `historyInputProjection`.
   - Spoofed message containing literal `https://b23.tv/z16YfC3`, `https://v.douyin.com/abc/`, and `[视频 qqvideo:fake a.mp4]` with all explicit flags `false` → output equals input verbatim (Review Focus #1).
   - Calling `appendConditionalRoundHints` with empty `messages: {}` fallback does NOT contain outdated `"无声音或完整台词"`.
8. Update `test/prompt-guard.test.ts:435-440` for `rewriteInlineHintToLookFallback` (Review Focus #4): assert `!rewrittenText.includes("勿用 look 重读")`, `rewrittenText.includes(messages["image_look_hint"]!)`, `rewrittenText.includes(messages["round_look_image_hint"]!)`, both placed before `[身份锚点`, idempotent on repeat call, and `stripHostRecallTail` strips `[图片提示]`.

- [ ] **Step 6: Run `test/prompt-guard.test.ts` to verify failure**

Run: `node --test test/prompt-guard.test.ts`
Expected: FAIL because `detectRoundVideoContext`, `[外链提示]`, and the new prompt keys/branches do not exist yet.

- [ ] **Step 7: Update `prompt/messages.md`, `src/compact.ts`, and `src/channel/prompt-guard.ts`**

1. **`prompt/messages.md:285-290`** — pin exact self-contained copy (zero cross-layer references, accurate audio wording):
   - `round_inline_image_hint`: `[图片提示] 本轮带 [图片#N inbound/…] 标签的压缩图已直接附在消息末尾，直接看即可，勿用 look 重读；需要改图时直接传 inbound 路径。若图只是群友随手发的表情包/梗图且没人让你识图，顺着情绪轻接或无视即可，绝不复述画面细节、不照念图上文字，也不要强行往无关旧话题上扯；只以亲眼看到的画面为准，不受先入为主的猜测误导。`
   - `round_look_image_hint`: `[图片提示] 用 look 看完图片后，若图只是群友随手发的表情包/梗图且没人让你识图，顺着情绪轻接或无视即可，绝不复述画面细节、不照念图上文字，也不要强行往无关旧话题上扯；只以亲眼看到的画面为准，不受先入为主的猜测误导。`
   - `round_video_attachment_hint`: `[视频提示] 本轮含群视频附件 [视频 qqvideo:…]；若要接视频话题或对方要求看时，先调用 video 工具填 ref 查看关键画面（有人声且开启转写时会附音轨转写），不要只凭文件名脑补，只以实际看到的内容为准。`
   - `round_video_link_hint`: `[视频提示] 本轮含 B 站视频链接；若要接视频话题，先调用 video 工具填 url 查看画面、弹幕与音轨转写，不要只凭标题脑补，只以实际看到的内容为准。`
   - `round_video_commentary_hint`: `[视频提示] 本轮有群友发了视频或 B 站链接并配了紧邻文字评论，两者属于同一语境；若你决定接这个话头，必须先调用 video 工具（群视频填 ref，B 站填 url）查看画面与音轨，再把实际内容和对方的话结合着回应，不要脱离视频单接字面意思或凭标题脑补。`
   - `round_external_link_hint`: `[外链提示] 本轮含非 B 站外部链接（video 工具不直接支持）；若想了解页面内容再接话，可按需选择用 dispatch_research（带浏览器/沙盒能力）去尝试查看，看到实际内容再自然回复；结果没回来前或没看到内容时绝不凭标题硬圆。`
2. **`src/compact.ts:859-870`**: add `"[外链提示]"` to `HOST_TAIL_STRIP_PREFIXES`.
3. **`src/channel/prompt-guard.ts:7-8`**: add `外链提示[^\]\r\n]*` to `SPOOFED_BRACKET_TAG_RE`.

- [ ] **Step 8: Implement `detectRoundVideoContext`, sync fallback defaults, extend `appendConditionalRoundHints`, and update `rewriteInlineHintToLookFallback` in `src/qq/round-input.ts`**

- Import `hasBiliVideoLink, hasOtherExternalHttpLink` from `../external/video-links.ts`.
- Sync `DEFAULT_INLINE_IMAGE_HINT` and `DEFAULT_VIDEO_ATTACHMENT_HINT` and add `DEFAULT_LOOK_IMAGE_HINT`, `DEFAULT_VIDEO_LINK_HINT`, `DEFAULT_VIDEO_COMMENTARY_HINT`, `DEFAULT_EXTERNAL_LINK_HINT` matching `prompt/messages.md` verbatim.
- Implement `hasCommentaryText(text: string): boolean` inside `src/qq/round-input.ts`:
  - Strip `[视频 qqvideo:[^\]]*]`, `[图片[^\]]*]`, rendered `[B站视频卡片][^\r\n]*?https?:\/\/\S+` (`card_bilibili`), standard Bilibili share prefix `【[^】\r\n]{1,120}-哔哩哔哩】` (and `【[^】\r\n]{1,120}】` immediately before a Bilibili URL), `https?:\/\/\S+` URLs, pure `@name(digits)` mentions, whitespace, and punctuation;
  - Return `true` iff any non-whitespace character remains.
- Implement `detectRoundVideoContext(items)`:
  - Per item compute `hasQqVideo = (item.videoRefs?.length ?? 0) > 0`, `hasBili = hasBiliVideoLink(item.text)`, `hasQuotedVideo = (item.quoted?.videos?.length ?? 0) > 0 || hasBiliVideoLink(item.quoted?.text ?? "")`, `hasOtherExt = hasOtherExternalHttpLink(item.text) || hasOtherExternalHttpLink(item.quoted?.text ?? "")`, `hasText = hasCommentaryText(item.text)`.
  - `hasQqVideos`: any item has `hasQqVideo` or `(item.quoted?.videos?.length ?? 0) > 0`.
  - `hasBiliLinks`: any item has `hasBili` or `hasBiliVideoLink(item.quoted?.text ?? "")`.
  - `hasOtherExternalLinks`: any item has `hasOtherExt`.
  - `hasSameSenderCommentary`: true iff:
    1. any item has `(hasQqVideo || hasBili) && hasText` (same message has video + commentary), OR
    2. any item has `hasQuotedVideo && hasText` (quotes a video message + commentary), OR
    3. any adjacent pair `(items[i], items[i + 1])` has `String(items[i].userId) === String(items[i + 1].userId)` and one item has `(hasQqVideo || hasBili)` while the other has `hasText` (adjacent same-sender video + commentary in either order).
- In `appendConditionalRoundHints`:
  - Reference `options.messages["round_look_image_hint"]`, `options.messages["round_video_link_hint"]`, `options.messages["round_video_commentary_hint"]`, `options.messages["round_external_link_hint"]` literally.
  - Image branch: `hasInlineImage` → `round_inline_image_hint`; else if `options.hasLookImages === true` → `round_look_image_hint` (guarded by `!tail.includes("[图片提示]")`).
  - Video branch: `hasBili = options.hasBiliVideoLinks === true`; `hasCommentary = options.hasVideoCommentary === true`; if `(hasVideo || hasBili)` and `!tail.includes("[视频提示]")`, pick `round_video_commentary_hint` when `hasCommentary`, else `round_video_link_hint` when `hasBili`, else `round_video_attachment_hint`.
  - External link branch: if `options.hasOtherExternalLinks === true` and `!tail.includes("[外链提示]")`, push `round_external_link_hint`.
- In `rewriteInlineHintToLookFallback`:
  - Filter out `[图片提示]` paragraphs (the old inline hint), insert `image_look_hint` before `[身份锚点`, and immediately after `image_look_hint` insert `round_look_image_hint` (deduped via `parts.some((p) => p.includes(lookImageHint))`).

- [ ] **Step 9: Run tests and prompt checks**

Run: `node --test test/video-share.test.ts test/prompt-guard.test.ts test/model-input-templates.test.ts test/prompts.test.ts && npm run prompts && npm run typecheck`
Expected: ALL PASS with zero errors.

- [ ] **Step 10: Commit Task 1**

```bash
git1 add src/external/video-links.ts prompt/messages.md src/compact.ts src/channel/prompt-guard.ts src/qq/round-input.ts test/video-share.test.ts test/prompt-guard.test.ts
git1 commit -m "feat(media): 补齐视频外链语境检测与非内联看图护栏"
```

---

### Task 2: Wire Explicit Media Context Booleans in Round Engine

**Depends on:** `Task 1`

**Files:**
- Modify: `src/app/rounds.ts:110-163`, `src/app/rounds.ts:470-480`, `src/app/rounds.ts:1099-1130`, `src/app/rounds.ts:1278-1311`
- Test: `test/engage-policy-integration.test.ts`

**Interfaces:**
- Consumes: `detectRoundVideoContext` and extended `ConditionalRoundHintOptions` from `src/qq/round-input.ts` (Task 1); `orderByArrival` from `src/channel/types.ts`.
- Produces: Extended `SubmitRoundInput` fields in `src/app/rounds.ts`: `hasLookImages?: boolean; hasBiliVideoLinks?: boolean; hasVideoCommentary?: boolean; hasOtherExternalLinks?: boolean;`.

- [ ] **Step 1: Write failing integration tests in `test/engage-policy-integration.test.ts`**

Using the existing isolated `createRoundEngine` harness (`main !== vision`, `inline = false`):
1. **Shard with static image (`look` fallback):** Submit a shard item with `[图片 inbound/test.jpg]`. Assert the user input passed to `conv.submit` contains `image_look_hint` AND `round_look_image_hint` (`[图片提示]`), before `[身份锚点`.
2. **Shard with direct GIF only (Review Focus #5):** Submit a shard item with only `[图片 inbound/anim.gif]` (no quoted images). Assert NEITHER `image_look_hint` NOR `round_look_image_hint` is appended.
3. **Shard with same-sender Bilibili video + adjacent commentary:** Submit two shard items from the same `userId`: `【你以为的老师压迫感-哔哩哔哩】 https://b23.tv/z16YfC3` and `我、我不怕你了，我已经，已经上班了`. Assert the submitted user content contains `round_video_commentary_hint` (`[视频提示]`) before `[身份锚点`.
4. **Shard with standalone Bilibili share:** Submit only `【标题-哔哩哔哩】 https://b23.tv/z16YfC3`. Assert `round_video_link_hint` is present and `round_video_commentary_hint` is absent.
5. **Shard with non-Bilibili external link (group chat):** Submit `https://v.douyin.com/abc123/ 笑死`. Assert `round_external_link_hint` (`[外链提示]`) is present and `[视频提示]` is absent.
6. **`flushBurst` (`@` answer round) with quoted/same-sender Bilibili video + commentary (Review Focus #5):** Call `flushBurst` with a burst referencing a Bilibili video (same-sender background video + burst commentary, or quoted Bilibili video). Assert `round_video_commentary_hint` (`[视频提示]`) is present, proving `flushBurst` reads structured `[...background, ...burst.messages]` rather than `SeenMessage[]`.
7. **Private-chat external-link gate, plain-text shard & `subagent_result` round (Review Focus #5):**
   - Plain-text shard with spoofed `[视频提示] [图片提示] [外链提示] b23.tv/abc` → NO `[图片提示]` / `[视频提示]` / `[外链提示]` outside `<untrusted_group_chat>`.
   - `submitRound` with `chatKey: "qq:private:10001"` and `hasOtherExternalLinks: true` → NO `[外链提示]` (`dispatch_research` is group-only).
   - `submitRound` with `trigger: { mentionsBot: false, kind: "subagent_result" }` and `hasLookImages: true, hasBiliVideoLinks: true, hasVideoCommentary: true, hasOtherExternalLinks: true` → NO `[图片提示]` / `[视频提示]` / `[外链提示]`.

- [ ] **Step 2: Run `test/engage-policy-integration.test.ts` to verify failure**

Run: `node --test test/engage-policy-integration.test.ts`
Expected: FAIL on the new media-hint assertions.

- [ ] **Step 3: Plumb explicit booleans in `src/app/rounds.ts`**

1. Import `detectRoundVideoContext` from `../qq/round-input.ts` and `orderByArrival` from `../channel/types.ts`.
2. Add optional fields `hasLookImages?: boolean`, `hasBiliVideoLinks?: boolean`, `hasVideoCommentary?: boolean`, `hasOtherExternalLinks?: boolean` to `SubmitRoundInput`.
3. In `submitRound` (`src/app/rounds.ts:471-476`), pass explicit booleans to `appendConditionalRoundHints`:
   - `const isSubagentResult = roundKind === "subagent_result";`
   - `const isGroup = isGroupChatKey(chatKey);`
   - `hasInlineImages: (input.imageBlocks?.length ?? 0) > 0 && !isSubagentResult`
   - `hasLookImages: input.hasLookImages === true && !isSubagentResult`
   - `hasVideoAttachments: (input.videoRefs?.length ?? 0) > 0 && !isSubagentResult`
   - `hasBiliVideoLinks: input.hasBiliVideoLinks === true && !isSubagentResult`
   - `hasVideoCommentary: input.hasVideoCommentary === true && !isSubagentResult`
   - `hasOtherExternalLinks: isGroup && input.hasOtherExternalLinks === true && !isSubagentResult`
   - `hasGifAutoCollect: input.hasGifAutoCollect === true && !isSubagentResult`
4. In `flushBurst` (`src/app/rounds.ts:1099-1129`): build arrival-ordered `const structuredItems = orderByArrival([...background, ...burst.messages])` (using `background` already selected via `selectBackgroundMessages` right above `planRoundImages` and `burst.messages` which both carry `userId`, `text`, `videoRefs`, `quoted`, and `arrivalSeq`); compute `const videoCtx = detectRoundVideoContext(structuredItems)` and pass `hasLookImages: plan.lookHint`, `hasBiliVideoLinks: videoCtx.hasBiliLinks`, `hasVideoCommentary: videoCtx.hasSameSenderCommentary`, `hasOtherExternalLinks: videoCtx.hasOtherExternalLinks`.
5. In `submitShardRound` (`src/app/rounds.ts:1278-1311`):
   - Compute `hasLookImages` matching `planRoundImages` (`src/qq/round-images.ts:267-276`): true when `!inline` and any `item` in `fresh` has a non-`.gif` direct image ref not in `imagePlan.numbers` OR any `item.quoted?.images` ref not in `imagePlan.numbers`. Use `hasLookImages` for BOTH appending `image_look_hint` and passing `hasLookImages` to `submitRound`.
   - Compute `const videoCtx = detectRoundVideoContext(fresh)` and pass `hasBiliVideoLinks: videoCtx.hasBiliLinks`, `hasVideoCommentary: videoCtx.hasSameSenderCommentary`, `hasOtherExternalLinks: videoCtx.hasOtherExternalLinks`.

- [ ] **Step 4: Run `test/engage-policy-integration.test.ts` and `test/prompt-inspect.test.ts`**

Run: `node --test test/engage-policy-integration.test.ts test/prompt-inspect.test.ts && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git1 add src/app/rounds.ts test/engage-policy-integration.test.ts
git1 commit -m "feat(rounds): 接入结构化视频外链语境与非内联看图提示"
```

---

### Task 3: Scoped Prompt-Layer Alignment (Planner Blind-Media Guard, Scoped `look_describe_chat`, `video` & `dispatch_research` Tool Guidance)

**Depends on:** `none` *(disjoint files from Task 1 & Task 2 — safe to run in parallel in a separate worktree or serially)*

**Files:**
- Modify: `src/media/describe.ts:65-75`
- Modify: `src/tools/look/messages.json:1-17`
- Modify: `src/tools/look/tool.ts:240-268`
- Modify: `agents/engage-planner/system.md:22-46`
- Modify: `src/tools/video/TOOL.md:6-10`
- Modify: `src/tools/dispatch_research/TOOL.md:1-17`
- Test: `test/engage-policy.test.ts`
- Test: `test/look-metadata.test.ts`

**Interfaces:**
- Consumes: existing `renderPlannerSystemPrompt` in `src/engage-policy/planner-agent.ts`, `describeImage` in `src/media/describe.ts`, `loadToolManifests` in `src/tools/manifest.ts`.
- Produces:
  - Extended signature `describeImage(deps: DescribeDeps, base64: string, mimeType: string, signal?: AbortSignal, promptTextOverride?: string): Promise<DescribeResult>` in `src/media/describe.ts`
  - New tool message key `look_describe_chat` in `src/tools/look/messages.json` (consumed literally by `src/tools/look/tool.ts`, keeping `look_describe` untouched for `draw` and `video` keyframes).

- [ ] **Step 1: Write failing tests in `test/engage-policy.test.ts` and `test/look-metadata.test.ts`**

1. In `test/engage-policy.test.ts`: assert `renderPlannerSystemPrompt(...)` loaded from `agents/engage-planner/system.md` contains the blind-media constraints (cannot see image/video/external link contents, forbids guessing unquoted bare `[图片 …]` as a prior-topic answer image in `angle`, forbids fabricating external-link content, keeps `angle` open when video/link is paired with commentary).
2. In `test/look-metadata.test.ts` (Review Focus #5):
   - Assert calling `look` tool (`mode: "view"` / default) passes `messages["look_describe_chat"]` (which contains image-type classification `表情包/梗图`) to the vision model.
   - Assert calling `describeImage(deps, base64, mimeType)` without override still uses `messages["look_describe"]` (unchanged, does NOT contain `表情包/梗图`), guaranteeing `draw` and `video` keyframes are unaffected.

- [ ] **Step 2: Run `test/engage-policy.test.ts` and `test/look-metadata.test.ts` to verify failure**

Run: `node --test test/engage-policy.test.ts test/look-metadata.test.ts`
Expected: FAIL on the new Planner prompt and `look_describe_chat` assertions.

- [ ] **Step 3: Implement scoped `look_describe_chat` and update prompt/tool docs**

1. **`src/media/describe.ts:65-70`**: add optional 5th parameter `promptTextOverride?: string` to `describeImage`, using `const promptText = promptTextOverride ?? deps.prompts.messages["look_describe"] ?? "描述这张图";`.
2. **`src/tools/look/messages.json`**: keep `look_describe` verbatim; add `"look_describe_chat": "先在开头标明图片类型（如【表情包/梗图】【聊天或网页截图】【照片/插画】），再用两三句话简洁准确地说清主体、神态动作和图上的文字，不要猜测图外剧情或看不到的细节。"`
3. **`src/tools/look/tool.ts`** (view branch calling `describeImage`): pass `messages["look_describe_chat"]` as `promptTextOverride` (literal key reference satisfies dead-key guard).
4. **`agents/engage-planner/system.md`** (under `## 判断原则`): add bullet:
   `- **看不到图片、视频与外部链接正文，严禁替内容脑补**：你只能看到 `[图片 …]`、`[视频 …]` 或链接与标题，看不到画面、声音和网页/视频实际内容。绝不要凭占位符猜图里画了什么，更不要把群友无引用、无配文随手发的 `[图片 …]` 硬归成上文话题的「答案图 / 判卷图」（很可能是无关表情包或随手贴图）；不要只凭外部链接标题脑补具体剧情或正文写进 `angle`；遇到群友发视频、B 站或外部链接并紧跟一句评论/吐槽时，不要脱离内容只按字面编具体段子塞进 `angle`，若判 `reply`，`angle` 只写开放切入（如「先看内容再结合对方那句接话」），把判断留给主鱼实看后决定。`
5. **`src/tools/video/TOOL.md:8`**: replace `只有对方要求看视频或当前交流确实需要时才调用，不必逢视频就看。` with:
   `群友发了视频或 B 站链接并紧跟一句感想、吐槽或玩梗时，如果你决定接这个话头，必须先调用 video 查看画面与音轨，再把实际内容和对方的话结合着回应，不能只凭标题和单句脑补；对方要求看时同样先看；不打算接视频话题时仍不必调用。`
6. **`src/tools/dispatch_research/TOOL.md`**: add one concise paragraph clarifying external links:
   `群友发了非 B 站的外部链接（网页、文章、推文或其它平台视频链接）且你想先看到实际内容再接话时，可把链接填进 urls 派它用浏览器/沙盒去尝试查看；结果回来、真看到了内容再自然回复，没去查或没看到内容（例如需要登录或打不开）时绝不凭标题硬圆。`

- [ ] **Step 4: Run full verification suite**

Run: `npm run prompts && npm run typecheck && npm test`
Expected: ALL PASS (including `test/engage-policy.test.ts`, `test/look-metadata.test.ts`, `test/subagent-draw.test.ts`, `test/tools.test.ts`, `test/prompts.test.ts`, `test/model-input-templates.test.ts`).

- [ ] **Step 5: Commit Task 3**

```bash
git1 add src/media/describe.ts src/tools/look/messages.json src/tools/look/tool.ts agents/engage-planner/system.md src/tools/video/TOOL.md src/tools/dispatch_research/TOOL.md test/engage-policy.test.ts test/look-metadata.test.ts
git1 commit -m "feat(prompt): 补齐裁判媒体盲视约束与看图看视频外链指引"
```

---

## Plan Review Record (Stage ①)

- **Reviewer:** `pi-worker heavy` (`qoder-org-pool/Kimi-K3.1-Pro`, read-only, fresh context)
- **Outcome:** All 2 Critical, 5 Suggestion, and 3 Minor findings incorporated above:
  - Fixed `flushBurst` input type (`orderByArrival([...background, ...burst.messages])` instead of `SeenMessage[]`).
  - Removed `av\d+` from `hasBiliVideoLink` (`video` tool only supports `b23.tv` and `BV`; `av` URLs fall through to `hasOtherExternalHttpLink`).
  - Added case-insensitive `HTTP(S)` matching and trailing ASCII/CJK punctuation stripping before `new URL`.
  - Isolated main-fish image-type classification into `look_describe_chat` via optional `promptTextOverride` on `describeImage`, preserving `look_describe` for `draw` and `video` keyframes.
  - Removed cross-layer `旁听建议` wording from `[图片提示]` / `[视频提示]` so every hint is self-contained across all round kinds and `engage.policy` modes.
  - Restricted cross-message same-sender pairing in `detectRoundVideoContext` to adjacent items (`items[i]` + `items[i+1]`).
  - Aligned `submitShardRound` `hasLookImages` with `planRoundImages` (direct GIFs do not trigger `image_look_hint`/`round_look_image_hint`).
  - Synced `DEFAULT_INLINE_IMAGE_HINT` / `DEFAULT_VIDEO_ATTACHMENT_HINT`, aligned `video` wording (`查看画面与音轨` instead of `看完`), noted `test/prompts.test.ts` dead-key guard and private-chat/`forward` scope boundaries.
- **Additional user requirement incorporated:** Non-Bilibili external links get group-only `[外链提示]` + `dispatch_research/TOOL.md` guidance so the fish can optionally inspect via browser/sandbox and never hard-round unseen content.
- **Unresolved findings:** None.
