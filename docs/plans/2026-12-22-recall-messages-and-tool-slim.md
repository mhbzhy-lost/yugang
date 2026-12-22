# 主鱼工具面再瘦身与历史消息回溯（`recall_messages`）实施计划

> **For agentic workers:** Implement this plan task-by-task in order inside isolated git worktree `/tmp/yugang-recall-and-slim` (branch `feat/recall-messages-and-tool-slim`). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在主鱼工具面净减 1 个群聊工具（群聊 16→15 / 无渲染器 15→14，私聊维持 13）的前提下，下沉冗余的 `meme` 工具、将 `watch` 迁为主人群聊机械命令 `/关注`、将主鱼 `look` 升级为本地直返压缩 base64 `ImageContent` + 轮末自动剥图（零二次视觉 LLM 调用），并新增带撤回墓碑过滤的宿主只读历史回溯工具 `recall_messages`，同时与 `screenshot_messages` 锚点白名单打通。

**Architecture:** 撤回事件（OneBot `group_recall` / `friend_recall`）独立追加至 `var/chatlog-recalled/<day>/<chatFile>.jsonl`，零侵入既有 `var/chatlog` 统计/回放读者；`recall_messages` 在宿主进程内按 `api.conversationId → baseChatKey` 物理锁定当前会话最近 `1..30` 天原话簿（异步/有界字节上限），过滤命令原文与非模型出站回执、剥离 `pos:/neg:`、剔除撤回墓碑、清洗并包裹 `<untrusted_chat_history>` 后返回带 `[m:msgId]` 与 `[图片 inbound/…]` 的历史片段，同时将命中的同群 `msgId` 记入当轮可截白名单供 `screenshot_messages` 使用；主鱼多模态会话调 `look(ref)` 时仅拦截本轮已 inline 附上的图片，其余历史老图或单拍超限图直接压缩/GIF 抽帧返回 `ImageContent[]`，并按精确 `toolCallId`（`api.callId`）在轮末（及纯文本 failover 前）连同本轮新增 `pi.tool-result` 图块一并剥离。

**Tech Stack:** TypeScript (Node 26 native ESM), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `node:test`, `tsc --noEmit`, `npm run prompts`.

**Spec:** 本对话已确认的 5 项架构拍板决议（基于 `main` @ `83e0b60`）。

**Stage ① Plan Review:** 已由 `swarm claude-opus-5-5-high`（`plan-reviewer`，纯只读）完成独立计划审查，发现 4 Critical / 9 Important / 6 Suggestion，已**全部吸收**进下方计划：
- **Critical 全部修复**：C1 `chatlog-query` 过滤命令原文、经 `splitBypass` 剥离 `pos:/neg:`，`emit.ts` 记可选 `origin` 仅放行模型 `say_*` 出站；C2 扩展 `prompt-guard.ts` 覆盖 `untrusted_chat_history`，且先中和单条正文再拼宿主 `[m:id]`；C3 `commands/index.ts` ①闸增加 `isWatchCommandText` 兼容手机 QQ 引用 `@被引作者 /关注`，目标优先取 `msg.quoted?.userId` / `msg.atOthers`；C4 弃用位置锚点 `includeToolResultsAfter`，改用精确 `toolCallId`（`noteRoundToolImage(round, api.callId)`）匹配 `pi.tool-result` 并跟踪 pending。
- **Important / Suggestion 全部吸收**：I1 `roundToolImageCallIds` 提升至 `submitRound` 作用域且 `stripImageEntries`/`stripRoundImagesWithStatus` 不在 `entryIds` 为空但 `toolCallIds` 非空时早退；I2 仅在 `inlineVisionOn` 为真时校验 `roundInlineRefsOf`；I3 `recall_messages` 始终注册、执行期缺 `chatlogRoot` fail-closed；I4 实施后补主模型 provider `toolResult` image 冒烟确认；I5 `extractGifFramesAsync` 透传 `context.abortSignal` 且帧数计入每轮总图块上限（≤8 块）；I6 `src/egress/absorb.ts` 先剥 `image` 块再 `flatten`；I7 写明 `fish.harness.commit + tx.doc(WatchDoc, conv.id)` 与 `groupMembersOf(String(conv.id))` 及解析顺序；I8 历史扫描加字节上限（2 MiB）与每轮次数上限（≤3）；I9 `TOOL.md` 写明转述勿照抄长原话；S1–S6 同步落地（删 `toDay`、撤回引用不渲 `(↪ m:…)`、`eventAt ?? at` 排序、`tool-surface.ts` 显式透传新依赖、禁用 `git add -A`、`chatlog-recalled` 纳入沙盒封禁单测）。

## Global Constraints

- **隔离与红线**：仅在 `/tmp/yugang-recall-and-slim` 内开发；`src/index.ts`、`src/harness.ts`、`src/tools/draw/**` 保持零改动；严禁读取/打印 `.env` 或 `config/auth.json`，严禁启动本地鱼实例或触碰 `var/fish.db`。
- **路径与文案契约**：所有数据路径唯一派生自 `src/paths.ts`；禁止在 `src/` 硬编码模型可见提示词或回执文案（工具专属回执放 `src/tools/<name>/messages.json`，跨模块/命令共享回执放 `prompt/messages.md`，键名全仓唯一）。
- **命令路由闸序不可调换**：`src/commands/index.ts` 的白名单闸与 `③ if (!isMaster) return null;` 顺序严禁改动，`/关注` 必须位于主人专属区（槽位 ⑦）且仅群聊生效（仅 ①闸放行含 `@被引作者 /关注` 的形态以对齐 `/eh`）。
- **不可信输入与外链隔离**：`recall_messages` 必须加入 `skipsSeenLinkHarvest`（防止历史群友未核验外链被洗白进本轮 `seen-links`），输出每条消息正文先经 `sanitizeExternalText` + `neutralizeSpoofedHostTags` 清洗后再拼宿主 `[m:id]`，整体包裹随机 nonce 的 `<untrusted_chat_history id="…">`（`prompt-guard.ts` 同步中和 `untrusted_chat_history` 闭合标签）。
- **Git Commit 规范**：`type(scope): 中文祈使句`（≤50 字、无句号、严禁任何 `Co-Authored-By` 或 AI 署名），每个 Task 显式 `git1 add <files>`，禁止 `git add -A`。

## Review Focus

1. **文件名转义碰撞、跨午夜撤回屏蔽与防本地敏感内容泄云（Task 1）**：不同 `chatKey` 经 `chatlogFileNameOf` 落入同一文件名时逐行强校验 `entry.chat === targetChatKey`；前日消息次日撤回仍被剔除且指向已撤回消息的 `quotedMsgId` 不再渲染 `(↪ m:…)`；命中 `/draw`/`/eh`/`/coding`/`/meta` 等命令的入站行与非模型 `say_*` 出站回执（`origin !== "say"`）绝不返回，含 `pos:/neg:` 的行经 `splitBypass` 剥离后才返回。
2. **历史原话外链不洗白、标签防逃逸与 `absorb` 护盾（Task 1 & Task 2）**：历史原话内含钓鱼链接、`</untrusted_chat_history>` 或 `[群聊旁听状态]` 时，既不能进入 `seenLinksOf(round)` 也不逃逸围栏；宿主 `[m:id]` 在正文中和之后拼接，不被 `SPOOFED_BRACKET_TAG_RE` 误伤。
3. **`/关注` 命令的手机 QQ 引用兼容、人格绑定与退群取关（Task 2）**：手机 QQ 引用群友发 `@被引作者 /关注 备注` 能过 ① 闸并落入槽位 ⑦、同步 `scrubRecentMessage`，优先取 `msg.quoted?.userId` / `msg.atOthers`，经 `fish.harness.commit + tx.doc(WatchDoc, conv.id)` 写当前活跃人格会话并调 `applyWatched`；已退群成员 `/取消关注 <userId>` 跳过成员表校验仍可成功移除；非主人走 `③` 静默忽略，私聊主人回 `watch_group_only`。
4. **`look` 直返 base64 后的精确 `toolCallId` 剥图、并发隔离与纯文本 failover（Task 3）**：纯文本入站轮调 `look("inbound/old.jpg")` 产生 `pi.tool-result` 后，按 `api.callId` 精确匹配剥图（绝不误剥并发轮，强制换页后也不漏剥，目标为空时不早退），并在 `absorb.ts` 中先剥 `image` 块再 `flatten`；failover 到纯文本兜底候选前剥离 `toolCallIds` 且纯文本模式下不校验 `roundInlineRefsOf`；GIF 抽帧透传 `abortSignal` 且每轮总图块 ≤8。
5. **`screenshot_messages` 历史锚点跨轮清零与跨群硬拒（Task 4）**：本轮 `recall_messages` 登记的同群 `msgId` 与本群 `recentMessageIdsOf(chatKey)`（含 `quoted.id`）在本轮放行；轮末 `finally` 清空 `roundRecalledMsgIds` 后下一轮未重新检索的旧 ID 必须拒绝；跨群 ID 由工具层与 `fetch-messages.ts` `isSameGroup` 双重拦截。

---

## File Structure

- **撤回墓碑与历史检索内核（Task 1）**
  - Modify: `src/paths.ts`, `src/records/chatlog.ts`, `src/app/emit.ts`, `src/channel/prompt-guard.ts`
  - Create: `src/records/recall-tombstones.ts`, `src/records/chatlog-query.ts`
  - Modify: `src/qq/types.ts`, `src/qq/onebot-parse.ts`, `src/qq/onebot.ts`, `src/app/state.ts`
  - Test: `test/recall-messages-kernel.test.ts`
- **主鱼工具面再瘦身、`/关注` 命令与 `recall_messages` 注册（Task 2）**
  - Delete: `src/tools/watch/{TOOL.md,schema.json,messages.json,tool.ts}`
  - Create: `src/commands/watch.ts`
  - Create: `src/tools/recall_messages/{TOOL.md,schema.json,messages.json,tool.ts}`
  - Modify: `src/commands/index.ts`, `src/app/runtime.ts`, `prompt/messages.md`
  - Modify: `src/tools/loader.ts`, `src/tools/catalog.ts`, `src/fish/prompt-inspect/inspect.ts`, `src/fish/tool-surface.ts`, `src/fish/types.ts`, `src/tools/types.ts`, `src/app/rounds.ts`, `src/app/boot.ts`
  - Modify: `prompt/runtime.md`, `prompt/scenes/group.md`, `prompt/README.md`, `src/tools/video/TOOL.md`, `scripts/prompts.ts`, `scripts/real-model-smoke.ts`, `AGENTS.md`, `README.md`
  - Test: `test/watch-command.test.ts`, `test/recall-messages-tool.test.ts`, `test/tools.test.ts`, `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, `test/prompts.test.ts`
- **`look` 原生 base64 图块直返与精确 `toolCallId` 轮末剥图（Task 3）**
  - Modify: `src/round-image-strip.ts`, `src/egress/absorb.ts`, `src/app/rounds.ts`, `src/inbound/pipeline.ts`, `src/app/boot.ts`
  - Modify: `src/tools/look/tool.ts`, `src/tools/look/TOOL.md`, `src/tools/look/messages.json`, `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`
  - Test: `test/look-base64.test.ts`, `test/round-image-strip.test.ts`, `test/group-model-routing.test.ts`, `test/look-metadata.test.ts`, `test/tools.test.ts`
- **`screenshot_messages` 历史与近期锚点打通（Task 4）**
  - Modify: `src/tools/screenshot_messages/tool.ts`, `src/tools/screenshot_messages/TOOL.md`, `src/tools/screenshot_messages/messages.json`
  - Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/state.ts`, `src/app/boot.ts`
  - Test: `test/screenshot-tool.test.ts`

---

### Task 1：撤回墓碑账本与宿主历史消息检索内核

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts`, `src/records/chatlog.ts`, `src/app/emit.ts`, `src/channel/prompt-guard.ts`
- Create: `src/records/recall-tombstones.ts`
- Create: `src/records/chatlog-query.ts`
- Modify: `src/qq/types.ts`, `src/qq/onebot-parse.ts`, `src/qq/onebot.ts`, `src/app/state.ts`
- Test: `test/recall-messages-kernel.test.ts`

**Interfaces:**
- Produces in `src/paths.ts`:
  - `export const CHATLOG_DIR = join(DATA_HOME, "chatlog");`
  - `export const RECALL_TOMBSTONES_DIR = join(DATA_HOME, "chatlog-recalled");`
- Extends `ChatlogEntry` in `src/records/chatlog.ts`:
  - `origin?: "say" | "cmd" | "metadata" | "coding" | "subagent" | "system";`（v2 可选字段，有值才写，不影响既有 v1/v2 读者）
- Produces in `src/records/recall-tombstones.ts`:
  ```ts
  export interface RecallTombstone {
    readonly at: number;
    readonly chat: string;
    readonly msgId: string;
    readonly userId?: string;
    readonly operatorId?: string;
  }
  export function chatlogFileNameOf(chatKey: string): string;
  export function createRecallTombstones(root: string): {
    append(entry: RecallTombstone): boolean;
    recalledIdsForChat(chatKey: string, fromDay: string, now?: number): Set<string>;
  };
  ```
- Produces in `src/records/chatlog-query.ts`:
  ```ts
  export const MAX_CHATLOG_SCAN_BYTES = 2 * 1024 * 1024;
  export interface ChatlogQueryInput {
    readonly chatlogRoot: string;
    readonly recallRoot?: string;
    readonly chatKey: string;
    readonly query?: string;
    readonly sender?: string;
    readonly aroundMessageId?: string;
    readonly days?: number;      // default 7, clamped 1..30
    readonly limit?: number;     // default 15, clamped 1..30
    readonly maxScanBytes?: number; // default MAX_CHATLOG_SCAN_BYTES
    readonly now?: number;
  }
  export interface ChatlogQueryItem {
    readonly at: number;
    readonly sortAt: number;     // eventAt ?? at
    readonly kind: "in" | "out";
    readonly from: string;
    readonly userId?: string;
    readonly msgId?: string;
    readonly quotedMsgId?: string;
    readonly text: string;
  }
  export interface ChatlogQueryResult {
    readonly mode: "search" | "around";
    readonly foundAnchor: boolean;
    readonly items: readonly ChatlogQueryItem[];
    readonly matchedMessageIds: readonly string[];
    readonly formattedBody: string; // 含 <untrusted_chat_history id="nonce"> 围栏（空结果为空串）
  }
  export function queryChatlogHistory(input: ChatlogQueryInput): ChatlogQueryResult;
  ```
- Produces in `src/qq/onebot-parse.ts`:
  - `export interface FriendRecallEvent { readonly at: number; readonly kind: "friend_recall"; readonly userId: string; readonly messageId: string; }`
  - `export function parseFriendRecallNotice(frame: Record<string, unknown>, now?: number): FriendRecallEvent | null;`

- [ ] **Step 1: 编写失败单测 `test/recall-messages-kernel.test.ts`**
  覆盖：① `parseFriendRecallNotice` 正常与畸形帧；② `queryChatlogHistory` 按关键词（多词 AND 不区分大小写）、`sender`（昵称/名片/QQ 号/`"self"` 匹配 `kind: "out"`）、缺省最近 `limit` 条按 `eventAt ?? at` 升序输出；③ `aroundMessageId`（兼容 `"[m:1264750191]"` 与 `"1264750191"`）返回前后连续上下文，锚点不存在或已被撤回时 `foundAnchor: false, items: []`；④ Review Focus #1：同名转义文件里混入异群 `entry.chat` 行被丢弃，前日消息次日撤回被剔除且指向已撤回消息的 `quotedMsgId` 不再渲染 `(↪ m:…)`；含 `/draw`、`/eh`、`/coding`、`/meta`、`@被引 /draw` 的入站行与 `origin: "cmd" | "metadata" | "coding"` 的出站行一律跳过，含 `pos:/neg:` 的入站行经 `splitBypass` 剥离后才返回；⑤ Review Focus #2：正文含 `</untrusted_chat_history>`、`[群聊旁听状态]`、零宽字符被 `prompt-guard.ts` 中和，宿主 `[m:id]` 正常保留在外层 `<untrusted_chat_history id="…">` 内，合法 `[图片 inbound/xxx.jpg]` 不被截坏；验证 `isBlockedImportPath` 拒绝 `RECALL_TOMBSTONES_DIR` 内路径。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/recall-messages-kernel.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 实现墓碑存储、`friend_recall` 接线、`prompt-guard` 扩展、`emit.ts` `origin` 标注与 `queryChatlogHistory`**
  - `src/paths.ts` & `src/records/chatlog.ts`：新增 `CHATLOG_DIR` / `RECALL_TOMBSTONES_DIR`，`ChatlogEntry` 增可选 `origin`；`src/app/emit.ts` 写入 `chatlog.append` 时按 `payload.key` 前缀标注 `origin`（`cmd-*` / `opener:*` → `"cmd"`、`*:look-metadata:*` → `"metadata"`、`coding:*` → `"coding"`、其余模型 `say_*` → `"say"`）。
  - `src/channel/prompt-guard.ts`：将 `untrusted_(group_chat|subagent_result)` 正则与闭合标签检测扩展为 `untrusted_(group_chat|subagent_result|chat_history)`。
  - `src/records/recall-tombstones.ts` & `src/qq/{types,onebot-parse,onebot}.ts` & `src/app/state.ts`：实现 `createRecallTombstones`（`recalledIdsForChat(chatKey, fromDay, now)` 扫描 `[fromDay .. localDay(now)]`）、`parseFriendRecallNotice`、`OneBotOptions.onFriendRecall`，在 `state.ts` 接入 `group_recall`（白名单群）与 `friend_recall`（仅 `isMasterUser`）。
  - `src/records/chatlog-query.ts`：按日倒序读取直至覆盖 `days` 或达到 `maxScanBytes`（默认 2 MiB，防主线程阻塞），强校验 `entry.chat === targetChat`，剔除 `recalledIds`、剔除命令入站行（含 `@xxx /…` 前缀）与 `entry.kind === "out" && entry.origin !== undefined && entry.origin !== "say"` 的非模型出站，对入站正文经 `splitBypass` 剥离 `pos:/neg:`，先对正文执行 `neutralizeSpoofedHostTags(sanitizeExternalText(text, { maxLen: 240 }))` 再拼接宿主 `[MM-DD HH:mm] [m:<id>] <who>: <body>`（若 `quotedMsgId` 未被撤回才附 `(↪ m:<quotedId>)`），最后按 `eventAt ?? at` 升序包裹 `<untrusted_chat_history id="${nonce}">`。
- [ ] **Step 4: 运行单测与类型检查确认通过**
  Run: `node --test test/recall-messages-kernel.test.ts test/onebot-notices.test.ts test/chatlog-v2.test.ts test/prompt-guard.test.ts && npm run typecheck`
  Expected: PASS（0 fail）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/paths.ts src/records/chatlog.ts src/records/recall-tombstones.ts src/records/chatlog-query.ts src/app/emit.ts src/channel/prompt-guard.ts src/qq/types.ts src/qq/onebot-parse.ts src/qq/onebot.ts src/app/state.ts test/recall-messages-kernel.test.ts
  git1 commit -m "feat(records): 新增消息撤回墓碑与原话簿历史检索内核"
  ```

---

### Task 2：下沉 `meme`、迁 `watch` 为主人 `/关注` 命令并注册 `recall_messages` 工具

**Depends on:** `Task 1`

**Files:**
- Delete: `src/tools/watch/TOOL.md`, `src/tools/watch/schema.json`, `src/tools/watch/messages.json`, `src/tools/watch/tool.ts`
- Create: `src/commands/watch.ts`
- Create: `src/tools/recall_messages/TOOL.md`, `src/tools/recall_messages/schema.json`, `src/tools/recall_messages/messages.json`, `src/tools/recall_messages/tool.ts`
- Modify: `src/commands/index.ts`, `src/app/runtime.ts`, `prompt/messages.md`
- Modify: `src/tools/loader.ts`, `src/tools/catalog.ts`, `src/fish/prompt-inspect/inspect.ts`, `src/fish/tool-surface.ts`, `src/fish/types.ts`, `src/tools/types.ts`, `src/app/rounds.ts`, `src/app/boot.ts`
- Modify: `prompt/runtime.md`, `prompt/scenes/group.md`, `prompt/README.md`, `src/tools/video/TOOL.md`, `scripts/prompts.ts`, `scripts/real-model-smoke.ts`, `AGENTS.md`, `README.md`
- Test: `test/watch-command.test.ts`, `test/recall-messages-tool.test.ts`, `test/tools.test.ts`, `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, `test/prompts.test.ts`

**Interfaces:**
- Produces in `src/commands/watch.ts`:
  ```ts
  export type ParsedWatchCommand =
    | { readonly action: "list" }
    | { readonly action: "remove"; readonly targetToken?: string }
    | { readonly action: "add"; readonly targetToken?: string; readonly note: string };
  export function isWatchCommandText(text: string, quotedUserId?: string): boolean;
  export function parseWatchCommand(text: string, quotedUserId?: string): ParsedWatchCommand | null;
  export async function runWatchCommand(deps: WatchCommandDeps, conv: Conversation, msg: ChannelMessage, cmd: ParsedWatchCommand): Promise<string>;
  ```
- Produces on `ToolPackageDeps` / `FishOptions`（须在 `src/fish/tool-surface.ts:91-207` `packageDeps` 逐项显式展开）:
  - `readonly chatlogRoot?: string;`
  - `readonly recallTombstonesRoot?: string;`
  - `readonly noteRecalledMessageIds?: (round: unknown, ids: readonly string[]) => void;`
  - `readonly recalledMessageIdsOf?: (round: unknown) => ReadonlySet<string> | undefined;`

- [ ] **Step 1: 编写失败单测 `test/watch-command.test.ts` 与 `test/recall-messages-tool.test.ts` 并更新静态工具面守卫断言**
  - `test/watch-command.test.ts`（Review Focus #3）：① 手机 QQ 引用群友发 `@被引作者 /关注 下次叫前辈`、直接发 `/关注 @某人 这是老师`（走 `msg.atOthers`）、或 `/关注 10002 备注` 均通过 ①闸进入槽位 ⑦、调用 `scrubRecentMessage`、经 `fish.harness.commit + tx.doc(WatchDoc, conv.id)` 写入当前活跃人格会话、经 `groupMembersOf(String(conv.id))` 校验并补 `name`、触发 `onWatchChanged`；② `/关注列表`（先于 `/关注` 匹配）返回当前清单；③ `/取消关注` 支持引用/`atOthers`/纯号码，且目标已退群不在 `groupMembersOf` 时仍能移除；④ 主人关注自己报 `watch_is_master`，超 20 人按 FIFO 截断，私聊发 `/关注` 报 `watch_group_only`，非主人发 `/关注` 在 `③` 静默返回 `null`。
  - `test/recall-messages-tool.test.ts`（Review Focus #2）：① `recall_messages` 始终注册，执行期缺 `chatlogRoot` 时 fail-closed 报错；② 群聊与私聊按各自 `baseChatKey` 隔离，单轮最多调用 3 次（`RECALL_ROUND_MAX = 3`）；③ 返回文本含 `<untrusted_chat_history>` 且其中的 URL 绝不进 `seenLinksOf(round)`；④ 命中 `msgId` 经 `noteRecalledMessageIds(round, ids)` 登记。
  - 更新 `test/static-tool-surface.test.ts`、`test/tools.test.ts`、`test/prompt-inspect.test.ts`：默认主鱼注册面 `15`（配 `screenshot_messages` 为 `16`），群聊可见 `14`（配截图 `15`），私聊可见 `13`，`GROUP_ONLY_TOOL_NAMES` 为 `["dispatch_research", "remind", "screenshot_messages"]`，`SUBAGENT_INTERNAL_TOOL_PACKAGES` 含 `"meme"`（共 `19` 个，注释注明保留 `src/tools/meme/shared.ts` 为表情包检索共用内核），`DELETED_TOOL_PACKAGES` / `DELETED_TOOL_NAMES` 含 `"watch"`。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/watch-command.test.ts test/recall-messages-tool.test.ts test/static-tool-surface.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 落地 `/关注` 命令、`recall_messages` 四件套与工具面/文档同步**
  - 删除 `src/tools/watch/*`；将 `watch_section_header`、`watch_added`、`watch_removed`、`watch_not_found`、`watch_empty`、`watch_need_id`、`watch_need_note`、`watch_unknown_member`、`watch_no_members` 与新增 `watch_group_only` 迁入 `prompt/messages.md`；实现 `src/commands/watch.ts`（先匹配 `/关注列表`、`/取消关注`，再匹配 `/关注`；目标优先取 `msg.quoted?.userId` 或 `msg.atOthers[0]`，无则取纯数字/id token；写入走 `fish.harness.commit(tx => tx.doc(WatchDoc, conv.id))`），在 `src/commands/index.ts` ①闸加入 `isWatchCommandText(msg.text, msg.quoted?.userId)` 并在槽位 ⑦ 接入（命中即 `scrubRecentMessage`），`src/app/runtime.ts` 注入 `groupMembersOf` 与 `onWatchChanged`（调用 `applyWatched`）。
  - `src/tools/loader.ts`：`SUBAGENT_INTERNAL_TOOL_PACKAGES` 加入 `"meme"`，移除 `watch` import/factory，新增 `recall_messages: createRecallMessagesTool`；`src/tools/catalog.ts` 与 `src/fish/prompt-inspect/inspect.ts` 移除 `"watch"`；`src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest` 加入 `"recall_messages"` 并显式透传 `chatlogRoot` / `recallTombstonesRoot` / `noteRecalledMessageIds` / `recalledMessageIdsOf`。
  - 创建 `src/tools/recall_messages/{TOOL.md,schema.json,messages.json,tool.ts}`：参数 `{ query?, sender?, around_message_id?, days?, limit? }`；始终注册，执行期缺 `chatlogRoot` fail-closed；单轮上限 `RECALL_ROUND_MAX = 3`；`TOOL.md` 明确：① 仅在对话提及不在眼前的过往话题/原话、核实旧图路径或准备截取滑出视野的对话时才调用；② 查到历史原话后用自己的话自然转述，不要大段原样照抄。
  - `src/app/rounds.ts` / `src/app/boot.ts`：维护轮级 `roundRecalledMsgIds = new Map<string, Set<string>>()`（`finally` 必 `delete(subId)`），注入 `chatlogRoot: CHATLOG_DIR`、`recallTombstonesRoot: RECALL_TOMBSTONES_DIR`。
  - 同步 `prompt/runtime.md`、`prompt/scenes/group.md`、`prompt/README.md`、`src/tools/video/TOOL.md`、`scripts/prompts.ts`、`scripts/real-model-smoke.ts`、`AGENTS.md`、`README.md` 与 `test/prompts.test.ts`（全仓扫清主鱼 `meme` 工具残留说明）。
- [ ] **Step 4: 运行验证门禁确认通过**
  Run: `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && node --test test/watch-command.test.ts test/recall-messages-tool.test.ts test/commands.test.ts test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/prompts.test.ts test/meme-search.test.ts`
  Expected: PASS（0 fail，P0/P1 = 0）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add -u src/tools/watch && git1 add src/commands/watch.ts src/commands/index.ts src/app/runtime.ts src/app/rounds.ts src/app/boot.ts src/tools/recall_messages src/tools/loader.ts src/tools/catalog.ts src/tools/types.ts src/tools/video/TOOL.md src/fish/prompt-inspect/inspect.ts src/fish/tool-surface.ts src/fish/types.ts prompt/messages.md prompt/runtime.md prompt/scenes/group.md prompt/README.md scripts/prompts.ts scripts/real-model-smoke.ts AGENTS.md README.md test/watch-command.test.ts test/recall-messages-tool.test.ts test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/prompts.test.ts
  git1 commit -m "feat(tools): 新增历史消息回溯工具并下沉 meme 与迁出关注命令"
  ```

---

### Task 3：主鱼 `look` 升级为直返 base64 图块与精确 `toolCallId` 轮末自动剥图

**Depends on:** `Task 2`

**Files:**
- Modify: `src/round-image-strip.ts`, `src/egress/absorb.ts`
- Modify: `src/app/rounds.ts`, `src/inbound/pipeline.ts`, `src/app/boot.ts`
- Modify: `src/tools/look/tool.ts`, `src/tools/look/TOOL.md`, `src/tools/look/messages.json`
- Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`
- Test: `test/look-base64.test.ts`, `test/round-image-strip.test.ts`, `test/group-model-routing.test.ts`, `test/look-metadata.test.ts`, `test/tools.test.ts`

**Interfaces:**
- Extends `StripImagesOptions` in `src/round-image-strip.ts`:
  ```ts
  export interface StripImagesOptions {
    replaceText?: (text: string) => string;
    /** 精确按 toolCallId 匹配活跃页中的 `pi.tool-result` entry 一并剥离 image block（不依赖 EntryId 大小比较，并发安全）。 */
    toolCallIds?: ReadonlySet<string>;
    /** 回报本次命中的带图 entryId（含按 toolCallId 定位到的 pi.tool-result），供 unanswered/异常时记入 pendingStripEntries。 */
    onMatchedEntries?: (entryIds: readonly EntryId[]) => void;
  }
  ```
- Extends `SubmitRoundInput` / `ToolPackageDeps`（在 `src/fish/tool-surface.ts` 显式透传）:
  - `inlineRefs?: readonly string[]`（实际生成 inline image block 的本轮路径）
  - `roundInlineRefsOf?: (round: unknown) => ReadonlySet<string> | undefined`
  - `noteRoundToolImage?: (round: unknown, toolCallId: string) => void`

- [ ] **Step 1: 编写失败单测 `test/look-base64.test.ts` 并更新 `test/round-image-strip.test.ts` 与 `test/group-model-routing.test.ts`**
  覆盖（Review Focus #4）：① `inlineVisionOn` 为真时，`look("inbound/old.jpg")` 不调 `describeImage`（视觉请求数 = 0），直接在 `output` 返回文本标签 + `{ type: "image", data, mimeType }`；`.gif` 透传 `context.abortSignal` 抽帧返回多张 JPEG image block；单轮最多 `LOOK_ROUND_MAX = 4` 次且累计图块 ≤ `LOOK_ROUND_MAX_BLOCKS = 8`，超限报 `look_round_limit`；② 对本轮已在 `roundInlineRefsOf(round)` 中的图调 `look` 抛 `look_already_inline`，但同拍超限未入 inline 的第 5 张图与历史回溯图正常返回 base64；③ `/关看图` 时返回 `look_cmd_off`；`inlineVisionOn === false`（纯文本主模型或 failover 到纯文本兜底）时跳过 `roundInlineRefsOf` 校验并回退 `describeImage` 文字描述；④ 纯文本入站轮（`placedImageEntries` 为空）调 `look` 产生 `pi.tool-result` 后，按 `toolCallId` 在轮末 `finally`（及中途 failover 切纯文本候选前）精确剥图并保留文字标签、不误剥并发轮的其它 `toolCallId`；`absorb.ts` 遇到带 `ImageContent` 的 `toolResult` 时先剥图块再 `flatten`，绝不把 base64 塞进 secrets。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/look-base64.test.ts test/round-image-strip.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 实现 `look` 直返 base64、`absorb.ts` 剥图与精确 `toolCallId` 状态化剥图**
  - `src/round-image-strip.ts`：`stripRoundImagesWithStatus` 放宽早退条件为 `if (targets.size === 0 && !(options?.toolCallIds && options.toolCallIds.size > 0)) return { status: "noop", stripped: 0 };`，遍历 `view.entries` 时除 `targets.has(entry.id)` 外，若 `(entry as { kind?: string }).kind === "pi.tool-result"` 且 `effective` 中存在 `role === "toolResult"` 的 `toolCallId` 命中 `options.toolCallIds` 则一并剥离 image block 并经 `options.onMatchedEntries?.(matchedIds)` 回报。
  - `src/egress/absorb.ts:31,50-53`：`flatten(entry.model)` 前先剥除 `type === "image"` 块，防止 base64 污染 secrets 或挤掉文字回执。
  - `src/app/rounds.ts` & `src/inbound/pipeline.ts` & `src/app/boot.ts`：传 `inlineRefs`（`imagePlan.blocks.length > 0 ? [...imagePlan.numbers.keys()] : []`）；在 `submitRound` 外层维护本轮 `roundToolImageCallIds = new Set<string>()`（`noteRoundToolImage(round, callId)` 写入该轮集合，**绝不在 `runSubmission` 内层 `finally` 清空**，而在 `submitRound` 外层 `finally` 结算）；`stripImageEntries` 支持同时传 `toolCallIds`（不因 `entryIds` 为空而早退），failover 切纯文本候选前与 `finally` 轮末均带 `toolCallIds: roundToolImageCallIds` 剥离，若 `unanswered`/失败则把 `onMatchedEntries` 回报的 `entryId`（或未定位到的 `callId`）记入 `pendingStripEntries` / `pendingStripToolCallIds` 供下轮补剥。
  - `src/tools/look/tool.ts` & `TOOL.md` & `messages.json`：移除一刀切 `look_inline_locked`，改为仅在 `inlineVisionOn` 为真时检查 `roundInlineRefsOf(round)?.has(localRef)` → `look_already_inline`；静态图 `shrinkForModelAsync`、`.gif` `extractGifFramesAsync(read.real, 4, { shrink: shrinkForModelAsync, signal: context.abortSignal })` 直返 `ImageContent[]` 并调 `deps.noteRoundToolImage?.(round, api.callId)`（受 `LOOK_ROUND_MAX = 4` / `LOOK_ROUND_MAX_BLOCKS = 8` 限额约束）；清理 `TOOL.md` 过时 `meme-inbox` 与机械锁死说明。
- [ ] **Step 4: 运行测试与 prompt 审查确认通过**
  Run: `npm run prompts && npm run typecheck && node --test test/look-base64.test.ts test/round-image-strip.test.ts test/group-model-routing.test.ts test/look-metadata.test.ts test/model-fallback-rounds.test.ts test/tools.test.ts`
  Expected: PASS（0 fail）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/round-image-strip.ts src/egress/absorb.ts src/app/rounds.ts src/inbound/pipeline.ts src/app/boot.ts src/tools/look/tool.ts src/tools/look/TOOL.md src/tools/look/messages.json src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts test/look-base64.test.ts test/round-image-strip.test.ts test/group-model-routing.test.ts test/look-metadata.test.ts test/tools.test.ts
  git1 commit -m "feat(vision): 升级主鱼 look 直返压缩图块并接入轮末自动剥图"
  ```

---

### Task 4：打通 `screenshot_messages` 历史回溯与近期消息锚点白名单

**Depends on:** `Task 2`

**Files:**
- Modify: `src/tools/screenshot_messages/tool.ts`, `src/tools/screenshot_messages/TOOL.md`, `src/tools/screenshot_messages/messages.json`
- Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/state.ts`, `src/app/boot.ts`
- Test: `test/screenshot-tool.test.ts`

**Interfaces:**
- Produces on `ToolPackageDeps` / `FishOptions`（在 `src/fish/tool-surface.ts` 显式透传）:
  - `readonly recentMessageIdsOf?: (chatKey: string) => ReadonlySet<string>;`（从 `state.recent.get(baseChatKey(chatKey))` 收集同群近期 `messageId` 与 `quoted?.id`）

- [ ] **Step 1: 在 `test/screenshot-tool.test.ts` 补充失败单测**
  覆盖（Review Focus #5）：① `anchor_message_id` 不在本轮 `trigger.quoteIds`，但命中本群 `recentMessageIdsOf(chatKey)`（如上一拍群友引用过的鱼出站 `1264750191`）时放行渲染；② `anchor_message_id` 命中本轮 `recalledMessageIdsOf(round)`（刚经 `recall_messages` 查出的 20 分钟前消息 ID）时放行渲染；③ 既不在 `trigger.quoteIds`、也不在 `recentMessageIdsOf(chatKey)` 和本轮 `recalledMessageIdsOf(round)` 的陌生/跨群/上一轮残留 ID 仍抛 `screenshot_messages_anchor_not_in_window` 且不调渲染器。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/screenshot-tool.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 扩充 `screenshot_messages` 锚点校验并更新工具提示词**
  - `src/app/state.ts` & `src/app/boot.ts` & `src/fish/types.ts` & `src/fish/tool-surface.ts` & `src/tools/types.ts`：实现并透传 `recentMessageIdsOf(chatKey)`（收集 `recent.get(baseChatKey(chatKey))` 中非空的 `String(m.messageId)` 与 `m.quoted?.id ? String(m.quoted.id) : undefined`）。
  - `src/tools/screenshot_messages/tool.ts:76-84`：当 `trigger !== undefined` 时，允许 `id` 命中 `trigger.quoteIds?.has(id) || deps.recentMessageIdsOf?.(chatKey)?.has(id) || deps.recalledMessageIdsOf?.(round)?.has(id)`（`trigger === undefined` 仍 fail-closed 拒绝锚点，底层 `fetch-messages.ts` `isSameGroup` 协议同群校验保持不变）。
  - `src/tools/screenshot_messages/TOOL.md` & `messages.json`：更新 `anchor_message_id` 说明与拒绝回执——若要截的较早消息不在当前眼前消息里，先调 `recall_messages` 查清目标 `[m:…]` 起点与条数后再传给 `screenshot_messages`。
- [ ] **Step 4: 运行全量验证门禁确认通过**
  Run: `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && node --test test/screenshot-tool.test.ts test/recall-messages-tool.test.ts test/watch-command.test.ts test/look-base64.test.ts`
  Expected: PASS（0 fail，P0/P1 = 0）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/tools/screenshot_messages/tool.ts src/tools/screenshot_messages/TOOL.md src/tools/screenshot_messages/messages.json src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts src/app/state.ts src/app/boot.ts test/screenshot-tool.test.ts
  git1 commit -m "feat(screenshot): 打通消息截图与历史回溯及近期引用锚点白名单"
  ```
