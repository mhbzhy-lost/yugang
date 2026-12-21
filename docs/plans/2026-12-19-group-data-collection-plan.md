# 群数据采集底座升级（Phase 1）Implementation Plan

> **For agentic workers:** Implement this plan task-by-task in order. Work each step as written (test-first steps: write the test, watch it fail, implement minimally, watch it pass), check off each `- [ ]` step as it completes, and commit where the plan says commit. Do not start a task before the previous task's tests pass.

**Goal:** 升级鱼缸的 QQ 群数据采集与落盘底座——向后兼容扩展原话簿结构化字段、落盘 12 类群 `notice` 事件流水、每日低频零风控落盘群成员 18 字段 / 群精华 / 群相册快照，并补齐 OneBot 只读查询方法，供 Phase 2 消息截图与后续群员画像/周报复用。

**Architecture:** 坚持「先采后用、零消费侵入」原则：协议层在 `src/qq/onebot.ts` 复用已有 `isConnected()` 并扩展纯函数解析与 5 个只读 RPC（不放宽既有纯表情过滤、不改既有 `msg.text` 与 `group_upload`/`poke` 行为）；存储层经 `src/paths.ts` 派生目录落到 `DATA_HOME`（`var/chatlog/`、`var/events/`、`var/snapshots/`）；定时快照走 `RuntimeModule` 生命周期接入 `src/app/runtime.ts`，`src/index.ts` 与主鱼工具面零改动。

**Tech Stack:** TypeScript (ESM, Node 26 native `--test`), OneBot v11 / NapCat 4.18.41, JSONL / atomic JSON file persistence.

**Spec:** `docs/plans/2026-12-19-group-data-collection-design.md`

## Global Constraints

- 路径唯一派生自 `src/paths.ts`（`DATA_HOME`），禁止在 `src/` 内拼相对路径。
- 事件流与快照仅采集合法纯数字群号；快照仅在 `.env GROUPS` 非空时扫描白名单群；零风控，严禁调 `get_stranger_info` 逐人拉取。
- 复用既有 `OneBot.prototype.isConnected()`（`src/qq/onebot.ts:219`），禁止重复定义；保持 `parseEvent` 产出的 `msg.text`、纯表情空文本门禁与 `groupMembers(groupId, limit = 30)` 行为 100% 向后兼容；`ChatlogEntry` 既有 5 必填键不变。
- 新增 OneBot 只读查询方法在底层 `call()` 报错时**必须抛出**（禁止吞错返回 `[]`），以确保快照区分「接口失败」与「合法空列表」。
- `src/index.ts` 严禁增加控制流或超过 120 行（`test/index-registration.test.ts` 守卫）；主鱼工具面零改动。
- 切日统一走 `localDay()`（`src/records/usage.ts`）；提交遵循 `type(scope): 中文祈使句` 且无 AI 署名。

## Review Focus

1. **巨型或畸形 `notice` 载荷与回调异常隔离**：`parseGroupNotice` 不得抛错、`rawInfo` 截断 ≤ 2000 字符、`likes` ≤ 50 项、名称类字段 ≤ 500 字符，且 `onGroupNotice` 抛错绝不阻断同帧的 `group_upload` 视频处理或 `poke` 回戳 → Task 2 单测锁定。
2. **纯表情过滤不回归 + `hasVoice` 不因 `recordSegments` 清空而丢失 + 出站多条精准映射**：非 @ 纯 `face`/`mface` 维持 `parseEvent → null`；语音消息在 `#hydrateAndEmit` 清空 `recordSegments` 后 `chatlog` 仍精确落盘 `hasVoice: true`；出站多条 `items` 仅第 0 条带 `quotedMsgId`/`mentions`，`msgId` 与 `textSentIds[i]` 1:1 对齐不与 `imageId` 错位 → Task 1 & Task 3 单测锁定。
3. **相册多页分页与快照 RPC 失败 vs 合法空列表**：`groupAlbumList` 支持 `attach_info` / `has_more` 翻页（硬上限 10 页 + 去重防死循环）；三接口单失败降级、合法空列表记 `ok: true, count: 0`、三项全失败不写当天快照文件 → Task 1 & Task 4 单测锁定。
4. **群号路径穿越与非白名单群隔离**：`events.ts` 与 `snapshots.ts` 遇非纯数字 `groupId` 拒写；`events.ts` 尊重白名单集合；`GROUPS=[]` 时快照跳过不扫描全群 → Task 4 & Task 5 单测锁定。
5. **跨日切日、OneBot 断线与停机收敛**：跨本地零点后新一天 `04:30` 自动补拍；`isConnected() === false` 跳过；`onStop()` 清理 `setInterval` 并通过 `AbortController` 立即中止在途 `sleep`/RPC、收敛运行态不挂起进程 → Task 5 单测锁定。

---

## File Structure & Parallelism

```
Task 1 (paths.ts + qq/types.ts + onebot.ts 解析与 5 个只读 RPC)
  ├──► Task 2 (onebot.ts 群 notice 解析与回调分发) ───────┐
  ├──► Task 3 (chatlog v2 + inbound/emit + chatlog-v2.test)┼──► Task 5 (snapshot-module + runtime/state 接线与全量验证)
  └──► Task 4 (events.ts + snapshots.ts + events-snapshots)┘
```

- **串行起点**：Task 1（定义共享类型 `src/qq/types.ts`、`src/paths.ts` 及 5 个 OneBot 只读方法）。
- **可并行组（Wave B，文件严格零重叠）**：
  - Task 2：`src/qq/onebot.ts`、`test/onebot-notice.test.ts`
  - Task 3：`src/records/chatlog.ts`、`src/channel/types.ts`、`src/adapters/qq/index.ts`、`src/inbound/pipeline.ts`、`src/app/emit.ts`、`test/chatlog-v2.test.ts`
  - Task 4：`src/records/events.ts`、`src/records/snapshots.ts`、`test/events-snapshots.test.ts`
- **收口**：Task 5（`src/app/snapshot-module.ts`、`src/app/state.ts`、`src/app/runtime.ts`、`test/snapshot-module.test.ts` + 全量门禁）。

---

### Task 1: 路径常量、数据结构与 OneBot 解析及 5 个只读查询扩展

**Depends on:** `none`

**Files:**
- Modify: `src/paths.ts:20-35`
- Modify: `src/qq/types.ts:25-95`
- Modify: `src/qq/onebot.ts:850-880,1165-1205,1840-1925`
- Test: `test/onebot-collection.test.ts` (Create)

**Interfaces:**
- Consumes: 既有 `OneBot.prototype.isConnected()` (`src/qq/onebot.ts:219`)、`OneBot.prototype.call(action, params, signal)` (`src/qq/onebot.ts:856`)
- Produces:
  - `src/paths.ts`: `export const EVENTS_DIR: string`, `export const SNAPSHOTS_DIR: string`
  - `src/qq/types.ts`: `FaceSegmentRef`, `MfaceSegmentRef`, `GroupNoticeEvent`, `RawOneBotMessage`, `GroupMemberRecord`（完整 18 字段含 `groupId`）, `EssenceMessageRecord`, `GroupAlbumRecord`; `IncomingMessage` 新增可选字段 `senderRole?: "owner" | "admin" | "member"`, `senderCard?: string`, `senderNickname?: string`, `messageSeq?: number`, `eventTime?: number`, `hasVoice?: boolean`, `faces?: FaceSegmentRef[]`, `mfaces?: MfaceSegmentRef[]`
  - `src/qq/onebot.ts`:
    - `getMessage(messageId: string | number, signal?: AbortSignal): Promise<RawOneBotMessage | null>`
    - `groupMsgHistory(groupId: number, opts?: { messageSeq?: number; count?: number; reverseOrder?: boolean; signal?: AbortSignal }): Promise<RawOneBotMessage[]>`
    - `groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]>`
    - `groupEssenceList(groupId: number, signal?: AbortSignal): Promise<EssenceMessageRecord[]>`
    - `groupAlbumList(groupId: number, signal?: AbortSignal): Promise<GroupAlbumRecord[]>`

- [ ] **Step 1: Write failing tests in `test/onebot-collection.test.ts`**

测试覆盖：
1. `parseEvent`：带文本 + `face`/`mface` 消息提取 `faces`/`mfaces`/`senderRole`/`senderCard`/`senderNickname`/`messageSeq`/`eventTime`，且 `msg.text` 不被 `face` 污染；含 `record` 段时写入 `hasVoice: true`；**Review Focus #2**：非 @、无引用/合集的纯 `face` / 纯 `mface` 消息仍返回 `null`（既有空文本过滤零回归）。
2. `getMessage`：返回含 `emoji_likes_list`/`sender`/`group_id`/`message` 的 `RawOneBotMessage`；空 data 返回 `null`；底层 `call()` 报错时向上抛出不吞错。
3. `groupMsgHistory`：`count` 夹紧在 `1..50`（`0 → 1`、`999 → 50`、缺省 `20`）；乱序或倒序响应统一按 `(message_seq ?? time ?? 0)` 升序返回；底层报错向上抛出。
4. `groupMembersFull`：解析完整 18 字段（含 `groupId`）且 35 人全数返回不截断；底层报错向上抛出；既有 `groupMembers(groupId)` 仍默认 30 条兼容。
5. **Review Focus #3**：`groupEssenceList` 将 `content` 段压平为 ≤ 300 字单行 `preview`；`groupAlbumList` 沿 `has_more` + `attach_info` 多页拉取并按 `albumId` 去重，最多翻 10 页防死循环，且兼容纯数组响应，底层报错向上抛出。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/onebot-collection.test.ts`
Expected: FAIL（新增导出/方法未定义）。

- [ ] **Step 3: Implement path constants, types, `parseEvent` additions, and 5 OneBot read-only RPCs**

- `src/paths.ts`：导出 `EVENTS_DIR = join(DATA_HOME, "events")`、`SNAPSHOTS_DIR = join(DATA_HOME, "snapshots")`。
- `src/qq/types.ts`：按 Spec §3.4 定义全部类型，并在 `IncomingMessage` 追加 `senderRole`/`senderCard`/`senderNickname`/`messageSeq`/`eventTime`/`hasVoice`/`faces`/`mfaces`。
- `src/qq/onebot.ts`：
  - 不新增 `isConnected`（复用 `:219` 既有实现）；
  - `parseEvent` 提取 `face`/`mface`、元数据与 `hasVoice: recordSegments.length > 0`（不改变既有空文本过滤条件与 `text` 拼接）；
  - 实现 5 个只读 RPC，底层 `call()` 错误直接抛出；`groupMsgHistory` 按 `(message_seq ?? time ?? 0)` 升序归一化；`groupAlbumList` 按 `attach_info`/`has_more` 分页（上限 10 页）并去重。

- [ ] **Step 4: Run tests to verify pass and zero regression**

Run: `node --test test/onebot-collection.test.ts test/onebot.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/paths.ts src/qq/types.ts src/qq/onebot.ts test/onebot-collection.test.ts
git1 commit -m "feat(qq): 扩展 OneBot 群消息字段解析与只读查询接口"
```

---

### Task 2: 群 `notice` 事件解析（12 类）与 OneBot 回调分发

**Depends on:** `Task 1`

**Files:**
- Modify: `src/qq/onebot.ts:46-85,418-440`
- Test: `test/onebot-notice.test.ts` (Create)

**Interfaces:**
- Consumes: `GroupNoticeEvent` (`src/qq/types.ts`)
- Produces:
  - `src/qq/onebot.ts`:
    - `export function parseGroupNotice(frame: Record<string, unknown>, now?: number): GroupNoticeEvent | null`
    - `OneBotOptions.onGroupNotice?: (event: GroupNoticeEvent) => void`

- [ ] **Step 1: Write failing tests in `test/onebot-notice.test.ts`**

测试覆盖：
1. `parseGroupNotice` 精确解析全部 12 类群 notice，非群通知（缺 `group_id`）与未知 `notice_type` 返回 `null`。
2. **Review Focus #1**：`notify/poke` 的 5000 字 `raw_info` 被截断到 ≤ 2000 字符；`group_msg_emoji_like` 超过 50 项 `likes` 被截断到 50；名称类字段超 500 字截断；畸形帧返回 `null` 不抛错；`onGroupNotice` 回调抛错时同帧的 `group_upload` 视频转入站消息与 `poke` 回戳仍正常执行。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/onebot-notice.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `parseGroupNotice` and hook `onGroupNotice` in `OneBot.#onFrame`**

- `OneBotOptions` 新增 `onGroupNotice?: (event: GroupNoticeEvent) => void`；
- 导出 `parseGroupNotice(frame, now = Date.now())` 并落实长度/条数截断；
- 在 `#onFrame` 的 `if (frame.post_type === "notice")` 入口先 `try/catch` 分发 `onGroupNotice`，再继续执行既有 `group_upload` 与 `#schedulePokeReply`。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/onebot-notice.test.ts test/onebot.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/qq/onebot.ts test/onebot-notice.test.ts
git1 commit -m "feat(qq): 接入 12 类群通知事件解析与隔离回调"
```

---

### Task 3: 原话簿 `ChatlogEntry` v2 扩展与入站/出站结构化落盘

**Depends on:** `Task 1`

**Files:**
- Modify: `src/records/chatlog.ts:1-35`
- Modify: `src/channel/types.ts:1-90`
- Modify: `src/adapters/qq/index.ts:80-125`
- Modify: `src/inbound/pipeline.ts:95-115,260-285`
- Modify: `src/app/emit.ts:45-95`
- Test: `test/chatlog-v2.test.ts` (Create)

**Interfaces:**
- Consumes: `IncomingMessage` 新可选字段（`src/qq/types.ts`）
- Produces:
  - `src/records/chatlog.ts`: `ChatlogEntry` v2、`ChatlogFaceRef`、`ChatlogMfaceRef`、`ChatlogAttachments`、`createChatlog(root)`
  - `src/channel/types.ts`: `ChannelMessage` 新增可选字段 `senderRole`/`senderCard`/`senderNickname`/`messageSeq`/`eventTime`/`hasVoice`/`faces`/`mfaces`，由 `toChannelMessage` 透传

- [ ] **Step 1: Write failing tests in `test/chatlog-v2.test.ts`**

测试覆盖：
1. `createChatlog` 写入 v2 字段时保留非空值并省略空数组/`undefined`/空对象；同文件混写 v1 旧行与 v2 新行时 `weeklyStats` 与 `weeklyStatsAsync`（`src/records/stats.ts`）结果零误差。
2. **Review Focus #2（入站 `hasVoice` 与结构化附件）**：构造经语音水合后 `recordSegments` 已清空但 `hasVoice: true` 的入站消息，验证 `normalizeInbound` 落盘的 `ChatlogEntry` 含 `attachments.hasVoice === true`、`attachments.voiceTranscript`、过滤空串 `ref` 后的 `attachments.images`、`msgId`/`msgSeq`/`eventAt`/`userId`/`role`/`quotedMsgId`/`mentions`/`faces`/`mfaces`。
3. **Review Focus #2（出站多条精准映射）**：`createEmit` 发送 2 条文本 `payload.items = ["第一句", "第二句"]` + `payload.media = "screenshots/a.png"` + `quote: true, quoteId: "900", mentions: ["10001"]`，adapter 返回 `textSentIds = ["m1", "m2"]`、`imageId = "m3"`，验证 `chatlog.append` 收到 2 条：`items[0]` 带 `msgId: "m1", quotedMsgId: "900", mentions: ["10001"]`，`items[1]` 带 `msgId: "m2"` 且**不带** `quotedMsgId` 与 `mentions`，且绝不混入 `m3`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/chatlog-v2.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `ChatlogEntry` v2 and wire through `toChannelMessage`, `normalizeInbound`, `emit`**

- 更新 `src/records/chatlog.ts`：定义 v2 类型并在 `append` 中剥离 `undefined`/空数组/空对象。
- 更新 `src/channel/types.ts` 与 `src/adapters/qq/index.ts` 透传全部新增元数据字段。
- 更新 `src/inbound/pipeline.ts`：`InboundPipelineDeps.chatlog.append` 改用 `ChatlogEntry`，`normalizeInbound` 写入 v2 字段（从 `msg.hasVoice` 读语音标记、过滤非空 `img.ref`）。
- 更新 `src/app/emit.ts`：将 `sendText` 返回的 `textSentIds` 单独留存，逐条落盘 `msgId: textSentIds[i]`，仅 `i === 0` 写入 `quotedMsgId`（当 `quote !== undefined`）与 `mentions`。

- [ ] **Step 4: Run tests to verify pass and zero regression**

Run: `node --test test/chatlog-v2.test.ts test/qq-adapter.test.ts test/inbound-pipeline.test.ts test/app-lifecycle.test.ts test/weekly-module.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/records/chatlog.ts src/channel/types.ts src/adapters/qq/index.ts src/inbound/pipeline.ts src/app/emit.ts test/chatlog-v2.test.ts
git1 commit -m "feat(records): 扩展原话簿结构化字段并精准映射入出站元数据"
```

---

### Task 4: 群事件流水 `events.ts` 与每日低频快照 `snapshots.ts`

**Depends on:** `Task 1`

**Files:**
- Create: `src/records/events.ts`
- Create: `src/records/snapshots.ts`
- Test: `test/events-snapshots.test.ts` (Create)

**Interfaces:**
- Consumes: `GroupNoticeEvent`, `GroupMemberRecord`, `EssenceMessageRecord`, `GroupAlbumRecord` (`src/qq/types.ts`), `localDay` (`src/records/usage.ts`)
- Produces:
  - `src/records/events.ts`: `export function createEventLog(root: string, allowedGroups?: ReadonlySet<string>)` 返回 `{ append(event: GroupNoticeEvent): boolean }`
  - `src/records/snapshots.ts`:
    - `export interface GroupDailySnapshot`
    - `export interface SnapshotSource { isConnected(): boolean; groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]>; groupEssenceList(groupId: number, signal?: AbortSignal): Promise<EssenceMessageRecord[]>; groupAlbumList(groupId: number, signal?: AbortSignal): Promise<GroupAlbumRecord[]>; }`
    - `export function snapshotFilePath(root: string, day: string, groupId: string): string`
    - `export function captureGroupSnapshot(source: SnapshotSource, groupId: string, opts?: { now?: () => number; stepDelayMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; signal?: AbortSignal }): Promise<{ snapshot: GroupDailySnapshot; allFailed: boolean }>`
    - `export function writeGroupSnapshotAtomic(root: string, snapshot: GroupDailySnapshot): string`

- [ ] **Step 1: Write failing tests in `test/events-snapshots.test.ts`**

测试覆盖：
1. **Review Focus #4**：`createEventLog` 按 `localDay(event.at)` 写入 `<root>/<day>/qq_group_<groupId>.jsonl`；`allowedGroups` 非空时拒绝白名单外群（返回 `false` 且不建目录）；非法非纯数字 `groupId`（如 `../escape`、`""`）直接拒绝；`snapshotFilePath` 对非法 `groupId` 或非法 `day` 抛错。
2. **Review Focus #3**：`captureGroupSnapshot` + `writeGroupSnapshotAtomic`：
   - 全部成功（含合法 0 条空列表）时 `ok: true, count: 0` 且原子写盘无 `.tmp` 残留；
   - 单接口抛错时降级 `{ ok: false, error }`、`allFailed === false` 且其余两项保留；
   - 三接口全部抛错时 `allFailed === true`；
   - `signal` 中止时立即停止后续步间 `sleep` 与 RPC。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/events-snapshots.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `src/records/events.ts` and `src/records/snapshots.ts`**

- `src/records/events.ts`：校验 `/^\d+$/` 纯数字 `groupId` 与可选 `allowedGroups`，按 `localDay(event.at)` 追加 JSONL，内部 `try/catch` 不向上抛错。
- `src/records/snapshots.ts`：串行调用三接口并透传 `signal`，步间支持可中止 `sleep`，分别捕获错误；`writeGroupSnapshotAtomic` 校验 `groupId`/`day` 后写 `.tmp.<pid>.<rand>` 再 `renameSync`。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/events-snapshots.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git1 add src/records/events.ts src/records/snapshots.ts test/events-snapshots.test.ts
git1 commit -m "feat(records): 新增群事件流水与每日群快照持久化模块"
```

---

### Task 5: 每日快照 `RuntimeModule` 调度与 `runtime.ts` / `state.ts` 接线

**Depends on:** `Task 2`, `Task 3`, `Task 4`

**Files:**
- Create: `src/app/snapshot-module.ts`
- Modify: `src/app/state.ts:470-570`
- Modify: `src/app/runtime.ts:170-185,335-355`
- Test: `test/snapshot-module.test.ts` (Create)

**Interfaces:**
- Consumes: `EVENTS_DIR`, `SNAPSHOTS_DIR` (`src/paths.ts`), `createEventLog` (`src/records/events.ts`), `captureGroupSnapshot`, `writeGroupSnapshotAtomic`, `snapshotFilePath` (`src/records/snapshots.ts`), `RuntimeModule` (`src/app/module.ts`)
- Produces:
  - `src/app/snapshot-module.ts`: `export function createSnapshotModule(deps: SnapshotModuleDeps): RuntimeModule & { runDueOnce(): Promise<void> }`

- [ ] **Step 1: Write failing tests in `test/snapshot-module.test.ts`**

测试覆盖：
1. `04:29` 不触发、`04:30` 触发并串行写盘所有白名单群；同日二次 `runDueOnce()` 幂等跳过；**Review Focus #5**：拨动时钟跨本地零点进入次日 `04:30` 时自动拍新一天的快照。
2. 某群三项全失败时不写当天快照文件，下次 `runDueOnce()` 自动重试该群且不重拉已成功群；**Review Focus #4**：`groups()` 返回空数组时零 RPC、不扫全群。
3. **Review Focus #5**：`isConnected() === false` 时跳过；构造时不建 timer，仅 `onStart()` 建 timer、`onStop()` 清 timer 并通过 `AbortController` 立即中止正在等待的 `sleep`/在途 `runDueOnce()`。
4. 源码接线守卫断言：`src/app/state.ts` 创建 `eventLog` 并挂入 `OneBot` 的 `onGroupNotice`；`src/app/runtime.ts` 在 `startEngage`/`stopEngage` 联动 `snapshotModule`。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/snapshot-module.test.ts`
Expected: FAIL。

- [ ] **Step 3: Implement `src/app/snapshot-module.ts` and wire in `state.ts` & `runtime.ts`**

- `src/app/snapshot-module.ts`：参照 `src/records/weekly.ts` 实现 `createSnapshotModule`（默认 `at: "04:30"`、`checkIntervalMs: 10 * 60_000`、`groupDelayMs: 3000`、`stepDelayMs: 1000`、`inFlight` 防重入锁、`AbortController` 优雅停机）。
- `src/app/state.ts`：基于 `EVENTS_DIR` 与 `config.groups`（`string[]`）创建 `eventLog = createEventLog(EVENTS_DIR, config.groups.length > 0 ? new Set(config.groups) : undefined)`，挂载到 `new OneBot(..., { onGroupNotice: (ev) => eventLog.append(ev) })`。
- `src/app/runtime.ts`：注册 `snapshotModule = createSnapshotModule({ snapshotRoot: SNAPSHOTS_DIR, groups: () => [...state.config.groups], source: state.onebot, log })`，在 `startEngage()` / `stopEngage()` 中联动 `onStart?.()` / `onStop?.()`（`src/index.ts` 保持零改动）。

- [ ] **Step 4: Run full test suite, typecheck, and prompt guard**

Run: `npm test && npm run typecheck && npm run prompts`
Expected: 全部 PASS，含 `test/index-registration.test.ts`、`test/harness-assembly.test.ts`、`test/app-lifecycle.test.ts`。

- [ ] **Step 5: Commit**

```bash
git1 add src/app/snapshot-module.ts src/app/state.ts src/app/runtime.ts test/snapshot-module.test.ts
git1 commit -m "feat(app): 接入群事件采集与每日低频快照定时调度"
```

---

## Stage ① 计划评审记录

- **评审员**：`pi-worker heavy`（`Kimi-K3.1-Pro`，只读审查，2026-12-19）
- **已全部合入的关键修订**：
  1. 移除重复定义 `OneBot.isConnected()`，改复用 `src/qq/onebot.ts:219` 既有实现；
  2. 明确纯 `face`/`mface` 保持既有空文本门外过滤不回归（避免垃圾表情进旁听抽签）；
  3. 在 `parseEvent` 写入 `hasVoice` 布尔标志并透传，解决 `#hydrateAndEmit` 清空 `recordSegments` 后丢失语音标记问题；
  4. `GroupMemberRecord` 补齐 `groupId` 成为完整 18 字段；明确定义 `RawOneBotMessage` 接口；
  5. `groupAlbumList` 补齐 `attach_info` + `has_more` 分页（上限 10 页 + 去重）；`groupMsgHistory` 统一按升序归一化；
  6. 明确 5 个只读 RPC 报错抛而不吞，确保快照区分「失败」与「合法 0 条空列表」；
  7. 修复 `src/app/emit.ts` 多条出站映射：`textSentIds` 与 `imageId` 分离，仅第 0 条带 `quotedMsgId`/`mentions`；
  8. 拆分 Wave B 测试文件为 `test/onebot-notice.test.ts`、`test/chatlog-v2.test.ts`、`test/events-snapshots.test.ts`，彻底消除文件重叠；补齐跨日切日、停机中止 `AbortController`、`GROUPS=[]` 与接线守卫测试。
- **未决遗留项**：无。
