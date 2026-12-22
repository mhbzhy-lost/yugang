# 主鱼工具面再瘦身与历史消息回溯（`recall_messages`）实施计划

> **For agentic workers:** Implement this plan task-by-task in order inside isolated git worktree `/tmp/yugang-recall-and-slim` (branch `feat/recall-messages-and-tool-slim`). Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 在主鱼工具面净减 1 个群聊工具（群聊 16→15 / 无渲染器 15→14，私聊维持 13）的前提下，下沉冗余的 `meme` 工具、将 `watch` 迁为主人群聊机械命令 `/关注`、将主鱼 `look` 升级为本地直返压缩 base64 `ImageContent` + 轮末自动剥图（零二次视觉 LLM 调用），并新增带撤回墓碑过滤的宿主只读历史回溯工具 `recall_messages`，同时与 `screenshot_messages` 锚点白名单打通。

**Architecture:** 撤回事件（OneBot `group_recall` / `friend_recall`）独立追加至 `var/chatlog-recalled/<day>/<chatFile>.jsonl`，零侵入既有 `var/chatlog` 统计/回放读者；`recall_messages` 在宿主进程内按 `api.conversationId → baseChatKey` 物理锁定当前会话最近 `1..30` 天原话簿，剔除撤回墓碑、清洗并包裹 `<untrusted_chat_history>` 后返回带 `[m:msgId]` 与 `[图片 inbound/…]` 的历史片段，同时将命中的同群 `msgId` 记入当轮可截白名单供 `screenshot_messages` 使用；主鱼多模态会话调 `look(ref)` 时仅拦截本轮已 inline 附上的 `imagePlan.numbers` 图片，其余历史老图或单拍超限图直接压缩/GIF 抽帧返回 `ImageContent[]`，并由 `stripRoundImagesWithStatus` 在轮末（及纯文本 failover 前）连同本轮新增 `pi.tool-result` 图块一并剥离。

**Tech Stack:** TypeScript (Node 26 native ESM), `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `node:test`, `tsc --noEmit`, `npm run prompts`.

**Spec:** 本对话已确认的 5 项架构拍板决议（基于 `main` @ `83e0b60`）。

## Global Constraints

- **隔离与红线**：仅在 `/tmp/yugang-recall-and-slim` 内开发；`src/index.ts`、`src/harness.ts`、`src/tools/draw/**` 保持零改动；严禁读取/打印 `.env` 或 `config/auth.json`，严禁启动本地鱼实例或触碰 `var/fish.db`。
- **路径与文案契约**：所有数据路径唯一派生自 `src/paths.ts`；禁止在 `src/` 硬编码模型可见提示词或回执文案（工具专属回执放 `src/tools/<name>/messages.json`，跨模块/命令共享回执放 `prompt/messages.md`，键名全仓唯一）。
- **命令路由闸序不可调换**：`src/commands/index.ts` 的白名单闸与 `③ if (!isMaster) return null;` 顺序严禁改动，`/关注` 必须位于主人专属区（槽位 ⑦）且仅群聊生效。
- **不可信输入与外链隔离**：`recall_messages` 必须加入 `skipsSeenLinkHarvest`（防止历史群友未核验外链被洗白进本轮 `seen-links`），输出每条消息均经 `sanitizeExternalText` + `neutralizeSpoofedHostTags` 清洗并包裹随机 nonce 的 `<untrusted_chat_history id="…">`。
- **Git Commit 规范**：`type(scope): 中文祈使句`（≤50 字、无句号、严禁任何 `Co-Authored-By` 或 AI 署名）。

## Review Focus

1. **文件名转义碰撞与跨午夜撤回屏蔽（Task 1）**：不同 `chatKey` 经 `replace(/[^A-Za-z0-9._-]+/g, "_")` 落入同一文件名时，`queryChatlogHistory` 必须逐行强校验 `entry.chat === targetChatKey` 绝不串群；前一日发出的消息在次日凌晨被撤回时（墓碑落在次日目录），检索窗口须向后多扫至今日墓碑确保依然被剔除。
2. **历史原话外链不洗白与伪造标签中和（Task 1 & Task 2）**：三天前群友发过的钓鱼链接或 `[群聊旁听状态]` 伪造宿主标签经 `recall_messages` 捞出后，既不能进入 `seenLinksOf(round)` 允许主鱼外发，也不能逃逸 `<untrusted_chat_history>` 围栏。
3. **`/关注` 命令的人格绑定、退群取关与静默擦除（Task 2）**：主人引用群友消息发 `/关注 备注` 或 `/关注 @某人 备注` 命中后必须同步 `scrubRecentMessage`（命令不入 `recent` / 云端），写入当前活跃人格 `conv.id` 的 `WatchDoc` 并刷新宿主 `applyWatched`；目标已退群（不在 `groupMembersOf` 返回列表）时 `/取消关注 <userId>` 仍必须能成功移除；非主人发 `/关注` 走 `③` 静默忽略，私聊主人发 `/关注` 回群聊限定提示。
4. **`look` 直返 base64 后的 `pi.tool-result` 轮末剥图与纯文本 failover 兜底（Task 3）**：纯文本入站轮（`activeImageBlocks` 为空）中模型调用 `look("inbound/old.jpg")` 产生带 `ImageContent` 的 `pi.tool-result` entry 后，轮末 `finally`（以及多模态主模型中途报错切换到纯文本 fallback 候选前）必须把该 `pi.tool-result` 的图片块剥离并保留文字标签；同轮已进入 `imagePlan.numbers` 的图调 `look` 报 `look_already_inline`，但同拍第 5 张未 inline 的超限图与历史回溯图必须正常直返 base64。
5. **`screenshot_messages` 历史锚点跨轮清零与跨群硬拒（Task 4）**：本轮 `recall_messages` 搜出的同群 `msgId`（及本群 `state.recent` 里的近期 `messageId` / `quoted.id`）在本轮可作为 `anchor_message_id` 截图；轮末 `finally` 清理 `roundRecalledMsgIds` 后下一轮未重新检索的旧 ID 必须拒绝；跨群 `msgId` 即使被模型手填也必须在工具层与 `fetch-messages.ts` `isSameGroup` 双重拦截。

---

## File Structure

- **撤回墓碑与历史检索内核（Task 1）**
  - Modify: `src/paths.ts`（导出 `CHATLOG_DIR` 与 `RECALL_TOMBSTONES_DIR`）
  - Create: `src/records/recall-tombstones.ts`（按天按会话落盘/读取撤回墓碑）
  - Create: `src/records/chatlog-query.ts`（流式倒序检索原话簿、撤回过滤、锚点展开与防注入渲染）
  - Modify: `src/qq/types.ts`, `src/qq/onebot-parse.ts`, `src/qq/onebot.ts`, `src/app/state.ts`（补齐 `friend_recall` 解析回调，连同 `group_recall` 写入撤回墓碑；`state.chatlog` 改用 `CHATLOG_DIR`）
  - Test: `test/recall-messages-kernel.test.ts`
- **主鱼工具面再瘦身、`/关注` 命令与 `recall_messages` 注册（Task 2）**
  - Delete: `src/tools/watch/{TOOL.md,schema.json,messages.json,tool.ts}`
  - Create: `src/commands/watch.ts`（`/关注`、`/取消关注`、`/关注列表` 解析与执行）
  - Modify: `src/commands/index.ts`, `src/app/runtime.ts`, `prompt/messages.md`（迁入 `watch_*` 文案并装配命令）
  - Create: `src/tools/recall_messages/{TOOL.md,schema.json,messages.json,tool.ts}`
  - Modify: `src/tools/loader.ts`, `src/tools/catalog.ts`, `src/fish/prompt-inspect/inspect.ts`, `src/fish/tool-surface.ts`, `src/fish/types.ts`, `src/tools/types.ts`, `src/app/rounds.ts`, `src/app/boot.ts`（`meme` 下沉 `SUBAGENT_INTERNAL_TOOL_PACKAGES`，移除 `watch` 工具，注册 `recall_messages` 并透传 `chatlogDir` / `recallTombstonesDir` / `noteRecalledMessageIds`）
  - Modify: `prompt/runtime.md`, `prompt/scenes/group.md`, `prompt/README.md`, `src/tools/video/TOOL.md`, `scripts/prompts.ts`, `scripts/real-model-smoke.ts`, `AGENTS.md`, `README.md`
  - Test: `test/watch-command.test.ts`, `test/recall-messages-tool.test.ts`, `test/tools.test.ts`, `test/static-tool-surface.test.ts`, `test/prompt-inspect.test.ts`, `test/prompts.test.ts`
- **`look` 原生 base64 图块直返与 `pi.tool-result` 轮末剥图（Task 3）**
  - Modify: `src/round-image-strip.ts`, `src/app/rounds.ts`, `src/inbound/pipeline.ts`（登记 `inlineRefs` / `noteRoundToolImage`，轮末与纯文本 failover 前支持按 `includeToolResultsAfter` 剥离 `pi.tool-result` 图块）
  - Modify: `src/tools/look/tool.ts`, `src/tools/look/TOOL.md`, `src/tools/look/messages.json`, `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/boot.ts`
  - Test: `test/look-base64.test.ts`, `test/round-image-strip.test.ts`, `test/group-model-routing.test.ts`, `test/look-metadata.test.ts`, `test/tools.test.ts`
- **`screenshot_messages` 历史与近期锚点打通（Task 4）**
  - Modify: `src/tools/screenshot_messages/tool.ts`, `src/tools/screenshot_messages/TOOL.md`, `src/tools/screenshot_messages/messages.json`
  - Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`, `src/app/rounds.ts`, `src/app/boot.ts`, `src/app/state.ts`（透传 `recalledMessageIdsOf(round)` 与 `recentMessageIdsOf(chatKey)`）
  - Test: `test/screenshot-tool.test.ts`

---

### Task 1：撤回墓碑账本与宿主历史消息检索内核

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts`
- Create: `src/records/recall-tombstones.ts`
- Create: `src/records/chatlog-query.ts`
- Modify: `src/qq/types.ts`, `src/qq/onebot-parse.ts`, `src/qq/onebot.ts`, `src/app/state.ts`
- Test: `test/recall-messages-kernel.test.ts`

**Interfaces:**
- Produces in `src/paths.ts`:
  - `export const CHATLOG_DIR = join(DATA_HOME, "chatlog");`
  - `export const RECALL_TOMBSTONES_DIR = join(DATA_HOME, "chatlog-recalled");`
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
    recalledIdsForChat(chatKey: string, fromDay: string, toDay: string): Set<string>;
  };
  ```
- Produces in `src/records/chatlog-query.ts`:
  ```ts
  export interface ChatlogQueryInput {
    readonly chatlogRoot: string;
    readonly recallRoot?: string;
    readonly chatKey: string;
    readonly query?: string;
    readonly sender?: string;
    readonly aroundMessageId?: string;
    readonly days?: number;      // default 7, clamped 1..30
    readonly limit?: number;     // default 15, clamped 1..30
    readonly now?: number;
  }
  export interface ChatlogQueryItem {
    readonly at: number;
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
  覆盖：① `parseFriendRecallNotice` 正常帧（`post_type: "notice", notice_type: "friend_recall", user_id, message_id`）与畸形帧（缺 `user_id`/`message_id`、群帧、非 `notice` 返回 `null`）；② `queryChatlogHistory` 按关键词（多词 AND 不区分大小写）、`sender`（昵称/名片/QQ 号/`"self"` 匹配 `kind: "out"`）、缺省最近 `limit` 条时间升序输出；③ `aroundMessageId`（兼容 `"[m:1264750191]"` 与 `"1264750191"`）返回前后连续上下文，锚点不存在或已被撤回时 `foundAnchor: false, items: []`；④ Review Focus #1：同名转义文件里混入异群 `entry.chat` 行被严格丢弃，且前日消息在次日被撤回（墓碑落在次日目录）后检索结果剔除该 `msgId`；⑤ Review Focus #2：消息内含伪造 `[群聊旁听状态]` / `</untrusted_chat_history>` / 零宽字符被清洗中和，外层带随机 nonce `<untrusted_chat_history id="…">`，同时保留合法的 `[图片 inbound/xxx.jpg]` 相对路径不被截坏。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/recall-messages-kernel.test.ts`
  Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现墓碑存储、`friend_recall` 解析接线与 `queryChatlogHistory` 内核**
  - `src/paths.ts`：新增 `CHATLOG_DIR` 与 `RECALL_TOMBSTONES_DIR`；`src/records/chatlog.ts` 复用同一 `chatlogFileNameOf(chat)`（`${chat.replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`）。
  - `src/records/recall-tombstones.ts`：实现 `createRecallTombstones(root)`，`append` 按 `localDay(entry.at)` 追加 JSONL（失败记日志返回 `false`）；`recalledIdsForChat` 扫描 `[fromDay .. today]`（`toDay` 始终覆盖到当前本地日以防跨午夜晚撤回）对应文件且核对 `row.chat === baseChatKey(chatKey)`。
  - `src/qq/types.ts`、`src/qq/onebot-parse.ts`、`src/qq/onebot.ts`、`src/app/state.ts`：新增 `FriendRecallEvent`、`parseFriendRecallNotice` 与 `OneBotOptions.onFriendRecall`（在 `onebot.ts:496` `notice` 分支旁路触发，异常只记日志）；`state.ts` 导出 `recallTombstones = createRecallTombstones(RECALL_TOMBSTONES_DIR)`，在 `onGroupNotice`（`event.kind === "group_recall" && event.messageId` 且群在白名单）写入 `qq:group:${event.groupId}` 墓碑，在 `onFriendRecall`（仅 `isMasterUser(masters, "qq", event.userId)`）写入 `qq:private:${event.userId}` 墓碑。
  - `src/records/chatlog-query.ts`：按 `[now - (days - 1)d .. now]` 本地日期读取对应 JSONL，严格过滤 `entry.chat === targetChat` 且 `!recalledIds.has(entry.msgId)`；格式化每行为 `[MM-DD HH:mm] [m:<id>] <who>: <sanitizedText(≤240码点)>[ (↪ m:<quotedId>)]`（`kind === "out"` 标 `[我] fish`，无 `msgId` 省略 `[m:…]`），整体包裹 `<untrusted_chat_history id="${randomHex}">\n...\n</untrusted_chat_history>`。
- [ ] **Step 4: 运行单测与类型检查确认通过**
  Run: `node --test test/recall-messages-kernel.test.ts test/onebot-notices.test.ts test/chatlog-v2.test.ts && npm run typecheck`
  Expected: PASS（0 fail，既有 `chatlog` 测试零回归）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/paths.ts src/records/chatlog.ts src/records/recall-tombstones.ts src/records/chatlog-query.ts src/qq/types.ts src/qq/onebot-parse.ts src/qq/onebot.ts src/app/state.ts test/recall-messages-kernel.test.ts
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
  export function parseWatchCommand(text: string): ParsedWatchCommand | null;
  export async function runWatchCommand(deps: WatchCommandDeps, conv: Conversation, msg: ChannelMessage, cmd: ParsedWatchCommand): Promise<string>;
  ```
- Produces on `ToolPackageDeps` / `FishOptions`:
  - `readonly chatlogRoot?: string;`
  - `readonly recallTombstonesRoot?: string;`
  - `readonly noteRecalledMessageIds?: (round: unknown, ids: readonly string[]) => void;`
  - `readonly recalledMessageIdsOf?: (round: unknown) => ReadonlySet<string> | undefined;`

- [ ] **Step 1: 编写失败单测 `test/watch-command.test.ts` 与 `test/recall-messages-tool.test.ts` 并更新静态工具面守卫断言**
  - `test/watch-command.test.ts`（Review Focus #3）：① 主人在群里发 `/关注 @某人 这是老师`、引用群友消息发 `/关注 下次叫前辈`、或 `/关注 10002 备注` 均成功写入当前人格 `conv.id` 的 `WatchDoc`、自动从 `groupMembersOf` 补 `name`、触发 `onWatchChanged` 与 `scrubRecentMessage`；② `/关注列表` 输出当前关注清单；③ `/取消关注` 支持 `@`/引用/纯号码，且目标已退群不在 `groupMembersOf` 时仍能移除；④ 主人关注自己报 `watch_is_master`，私聊发 `/关注` 报 `watch_group_only`，非主人发 `/关注` 在路由器 `③` 静默返回 `null`。
  - `test/recall-messages-tool.test.ts`（Review Focus #2）：① 群聊与私聊均可调用 `recall_messages` 且严格锁定各自 `baseChatKey`（未知 `chatKey` fail-closed 报错）；② 返回文本包含 `<untrusted_chat_history>` 且其中的 URL 绝不进入 `seenLinksOf(round)`；③ 命中的 `msgId` 经 `noteRecalledMessageIds(round, ids)` 登记并在轮末清理。
  - 更新 `test/static-tool-surface.test.ts`、`test/tools.test.ts`、`test/prompt-inspect.test.ts`：默认主鱼注册面 `15`（配 `screenshot_messages` 为 `16`），群聊可见 `14`（配截图 `15`），私聊可见 `13`，`GROUP_ONLY_TOOL_NAMES` 为 `["dispatch_research", "remind", "screenshot_messages"]`，`SUBAGENT_INTERNAL_TOOL_PACKAGES` 含 `"meme"`（共 `19` 个），`DELETED_TOOL_PACKAGES` / `DELETED_TOOL_NAMES` 含 `"watch"`。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/watch-command.test.ts test/recall-messages-tool.test.ts test/static-tool-surface.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 落地 `/关注` 命令、`recall_messages` 四件套与工具面/文档同步**
  - 删除 `src/tools/watch/*`；将 `watch_section_header`、`watch_added`、`watch_removed`、`watch_not_found`、`watch_empty`、`watch_need_id`、`watch_need_note`、`watch_unknown_member`、`watch_no_members` 与新增 `watch_group_only` 迁入 `prompt/messages.md`；实现 `src/commands/watch.ts` 并在 `src/commands/index.ts` 槽位 `⑦`（`parseMemoryCommand` 旁）接入，命中时调 `deps.scrubRecentMessage`，`src/app/runtime.ts` 注入 `groupMembersOf` 与 `onWatchChanged`（刷新 `applyWatched`）。
  - `src/tools/loader.ts`：`SUBAGENT_INTERNAL_TOOL_PACKAGES` 加入 `"meme"`，移除 `watch` import/factory，新增 `recall_messages: createRecallMessagesTool`；`src/tools/catalog.ts` 与 `src/fish/prompt-inspect/inspect.ts` 从 `MASTER_ONLY_TOOL_NAMES` / `GROUP_ONLY_TOOL_NAMES` 移除 `"watch"`；`src/fish/tool-surface.ts` 的 `skipsSeenLinkHarvest` 加入 `"recall_messages"`。
  - 创建 `src/tools/recall_messages/{TOOL.md,schema.json,messages.json,tool.ts}`：参数 `{ query?, sender?, around_message_id?, days?, limit? }`；`TOOL.md` 明确仅在对话提及不在眼前的过往话题/原话、核实旧图路径或准备截取滑出视野的对话时才调用，普通闲聊严禁例行调用。
  - `src/app/rounds.ts` / `src/app/boot.ts`：维护轮级 `roundRecalledMsgIds = new Map<string, Set<string>>()`（`finally` 必 `delete(subId)`），并注入 `chatlogRoot: CHATLOG_DIR`、`recallTombstonesRoot: RECALL_TOMBSTONES_DIR`。
  - 同步 `prompt/runtime.md`、`prompt/scenes/group.md`、`prompt/README.md`、`src/tools/video/TOOL.md`（清理已下沉 `bili_search` 的过时描述）、`scripts/prompts.ts`、`scripts/real-model-smoke.ts`、`AGENTS.md`、`README.md` 与 `test/prompts.test.ts`。
- [ ] **Step 4: 运行验证门禁确认通过**
  Run: `npm run prompts && npm run prompt:inspect -- --matrix --all-personas && npm run typecheck && node --test test/watch-command.test.ts test/recall-messages-tool.test.ts test/commands.test.ts test/tools.test.ts test/static-tool-surface.test.ts test/prompt-inspect.test.ts test/prompts.test.ts test/meme-search.test.ts`
  Expected: PASS（0 fail，P0/P1 = 0）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add -A
  git1 commit -m "feat(tools): 新增历史消息回溯工具并下沉 meme 与迁出关注命令"
  ```

---

### Task 3：主鱼 `look` 升级为直返 base64 图块与 `pi.tool-result` 轮末自动剥图

**Depends on:** `Task 2`

**Files:**
- Modify: `src/round-image-strip.ts`
- Modify: `src/app/rounds.ts`, `src/inbound/pipeline.ts`, `src/app/boot.ts`
- Modify: `src/tools/look/tool.ts`, `src/tools/look/TOOL.md`, `src/tools/look/messages.json`
- Modify: `src/tools/types.ts`, `src/fish/types.ts`, `src/fish/tool-surface.ts`
- Test: `test/look-base64.test.ts`, `test/round-image-strip.test.ts`, `test/group-model-routing.test.ts`, `test/look-metadata.test.ts`

**Interfaces:**
- Extends `StripImagesOptions` in `src/round-image-strip.ts`:
  ```ts
  export interface StripImagesOptions {
    replaceText?: (text: string) => string;
    /** 扫描 view.entries 中 kind === "pi.tool-result"（且 id >= 该起点）的带图工具回执一并剥离 image block。 */
    includeToolResultsAfter?: EntryId;
    /** 当 status === "unanswered" 或扫描命中额外 pi.tool-result entry 时，回填所有命中的带图 entryId 供 pendingStripEntries 跟踪。 */
    onMatchedEntries?: (entryIds: readonly EntryId[]) => void;
  }
  ```
- Extends `SubmitRoundInput` / `ToolPackageDeps`:
  - `inlineRefs?: readonly string[]`（实际进入 `imagePlan.numbers` 的本轮已 inline 路径）
  - `roundInlineRefsOf?: (round: unknown) => ReadonlySet<string> | undefined`
  - `noteRoundToolImage?: (round: unknown) => void`

- [ ] **Step 1: 编写失败单测 `test/look-base64.test.ts` 并更新 `test/round-image-strip.test.ts` 与 `test/group-model-routing.test.ts`**
  覆盖（Review Focus #4）：① `inlineVisionOn` 为真时，`look("inbound/old.jpg")` 不调用 `describeImage`（视觉模型请求数 = 0），直接在 `output` 返回文本标签 + `{ type: "image", data, mimeType }`，`.gif` 自动抽帧返回多张 JPEG image block，单轮超过 `LOOK_ROUND_MAX = 4` 次报 `look_round_limit`；② 对本轮已在 `roundInlineRefsOf(round)` 中的图调 `look` 抛 `look_already_inline`，但同拍超出 inline 限额未入 `numbers` 的第 5 张图与历史回溯老图正常返回 base64；③ `/关看图` 时仍返回 `look_cmd_off`；会话 `inlineVisionOn === false`（纯文本主模型）时自动回退 `describeImage` 文字描述；④ 纯文本入站轮调 `look` 产生带图 `pi.tool-result` entry 后，轮末 `finally`（及中途 failover 到纯文本候选前）经 `stripRoundImagesWithStatus` 把 `pi.tool-result` 中的 `image` 块剥净且保留文字块。
- [ ] **Step 2: 运行测试确认失败**
  Run: `node --test test/look-base64.test.ts test/round-image-strip.test.ts`
  Expected: FAIL。
- [ ] **Step 3: 实现 `look` 直返 base64 与 `pi.tool-result` 状态化剥图**
  - `src/round-image-strip.ts`：`stripRoundImagesWithStatus` 在 `targets.has(entry.id)` 之外，当 `options?.includeToolResultsAfter !== undefined`（或传入通配标记）且 `(entry as { kind?: string }).kind === "pi.tool-result"` 且 `entry.id >= options.includeToolResultsAfter` 时同样执行 `stripImagesFromMessages`，通过 `options.onMatchedEntries?.(matchedIds)` 回报命中的 `entry.id` 以便 `unanswered`/异常时纳入 `pendingStripEntries`。
  - `src/app/rounds.ts` & `src/inbound/pipeline.ts` & `src/app/boot.ts`：群聊 burst/shard 与私聊 `submitRound` 补传 `inlineRefs: [...imagePlan.numbers.keys()]`；登记 `roundInlineRefs` 与 `roundToolImages = new Set<string>()`（`noteRoundToolImage` 置位，`finally` 清理）；记录本轮首个 `firstPlacedEntryId ??= settled.entry`，在 failover 切纯文本候选前（若 `roundHasToolImages()`）与 `finally` 轮末（若 `placedImageEntries.length > 0 || pending.length > 0 || roundHasToolImages()`）传 `includeToolResultsAfter: firstPlacedEntryId` 彻底剥净本轮 `look` 图块。
  - `src/tools/look/tool.ts` & `TOOL.md` & `messages.json`：移除一刀切 `look_inline_locked` 分支，改为校验 `roundInlineRefsOf(round)?.has(localRef)` → `look_already_inline`；`inlineVisionOn` 为真时静态图走 `shrinkForModelAsync`、`.gif` 走 `extractGifFramesAsync(read.real, 4, { shrink: shrinkForModelAsync })` 直返 `ImageContent[]` 并调 `deps.noteRoundToolImage?.(round)`（每轮上限 `LOOK_ROUND_MAX = 4`）；清理 `TOOL.md` 中过时的 `meme-inbox` 与“普通看图被机械锁死”文案，明确用于查看历史消息附图或未直接内联的图片，以及 `mode="metadata"` 提取 PNG 正向词。
- [ ] **Step 4: 运行测试与 prompt 审查确认通过**
  Run: `npm run prompts && npm run typecheck && node --test test/look-base64.test.ts test/round-image-strip.test.ts test/group-model-routing.test.ts test/look-metadata.test.ts test/model-fallback-rounds.test.ts test/tools.test.ts`
  Expected: PASS（0 fail）。
- [ ] **Step 5: 提交**
  ```bash
  git1 add src/round-image-strip.ts src/app/rounds.ts src/inbound/pipeline.ts src/app/boot.ts src/tools/look/tool.ts src/tools/look/TOOL.md src/tools/look/messages.json src/tools/types.ts src/fish/types.ts src/fish/tool-surface.ts test/look-base64.test.ts test/round-image-strip.test.ts test/group-model-routing.test.ts test/look-metadata.test.ts test/tools.test.ts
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
- Produces on `ToolPackageDeps` / `FishOptions`:
  - `readonly recentMessageIdsOf?: (chatKey: string) => ReadonlySet<string>;`（从 `state.recent.get(baseChatKey(chatKey))` 收集同群近期 `messageId` 与 `quoted?.id`）

- [ ] **Step 1: 在 `test/screenshot-tool.test.ts` 补充失败单测**
  覆盖（Review Focus #5）：① `anchor_message_id` 不在本轮 `trigger.quoteIds`，但命中本群 `recentMessageIdsOf(chatKey)`（如上一拍群友引用过的鱼出站 `1264750191`）时放行渲染；② `anchor_message_id` 命中本轮 `recalledMessageIdsOf(round)`（刚刚通过 `recall_messages` 查出的 20 分钟前消息 ID）时放行渲染；③ 既不在 `trigger.quoteIds`、也不在 `recentMessageIdsOf(chatKey)` 和本轮 `recalledMessageIdsOf(round)` 的陌生/跨群/上一轮残留 ID 仍抛 `screenshot_messages_anchor_not_in_window` 且不调渲染器。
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
