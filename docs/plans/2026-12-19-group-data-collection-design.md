# Phase 1 设计方案：群数据采集底座升级（先采后用）

> 日期：2026-12-19（已按 Stage ① 独立只读审查修订）  
> 目标：在不改变主鱼现有对话、旁听、记忆与安全边界的前提下，升级 QQ 协议层数据采集与本地持久化底座——补全原话簿结构化字段、落盘群 `notice` 事件流水、每日低频零风控落盘群成员 18 字段 / 群精华 / 群相册快照，并暴露 `getMessage` / `groupMsgHistory` / `groupMembersFull` 只读查询接口，既为 Phase 2「QQ 消息截图」提供现成数据面，也为后续群员画像、群周报与群圣经奠定干净的数据基座。

---

## 1. 背景与现状缺口

基于 2026-12-19 对 macmini 线上 `NapCat.Onebot v4.18.41` 的只读探测与仓库逐行审计，当前数据采集存在三处明显漏斗：

1. **原话簿（`src/records/chatlog.ts`）字段过薄**：`ChatlogEntry` 仅有 `{ at, chat, from, text, kind }` 五个字段——缺少 `msgId`、`msgSeq`、`eventAt`、`userId`、`card`/`nickname` 分列、`role`、引用关系 `quotedMsgId`、`mentions`、QQ 小表情 `faces`、商城表情 `mfaces` 与结构化附件摘要。群友一旦改群名片即断链，也无法反查头像或关联引用。
2. **OneBot 入站大量现成字段与事件被静默丢弃（`src/qq/onebot.ts`）**：
   - 主消息段循环（`parseEvent`）未处理 `face`（QQ 小表情）与 `mface`（商城大表情）；`sender.role`、`message_seq`、`time` 未透传；
   - `post_type === "notice"` 仅接了白名单群视频 `group_upload` 与 `notify/poke` 回戳，其余 `group_recall`、`group_msg_emoji_like`、`essence`、`group_increase`、`group_decrease`、`group_card`、`group_ban`、`group_admin`、`notify/title`、`notify/group_name` 全部静默 `return`；
   - `get_group_member_list` 仅取前 30 人且只留 `user_id/card/nickname`，其余 15 个已实测存在的字段（`role`/`title`/`level`/`qq_level`/`join_time`/`last_sent_time`/`sex`/`age`/`area`/`shut_up_timestamp`/`is_robot` 等）全部丢弃。
3. **缺少群级低频快照与历史只读方法**：线上实测全通的 `get_group_msg_history`、`get_essence_msg_list`、`get_qun_album_list`（含分页 `attach_info` / `has_more`）、`get_group_member_list`（全量 18 字段）均未封装或落盘。

---

## 2. 设计目标与非目标

### 目标
1. **向后兼容升级原话簿（`var/chatlog/<day>/<chat>.jsonl`）**：保留既有 5 必填键与 JSONL 格式不变，为入站与出站条目补充可选结构化字段，确保 `src/records/stats.ts`、`src/records/weekly.ts` 与运维 `ops digest` 零破坏。
2. **新增群 `notice` 事件流水（`var/events/<day>/<chat>.jsonl`）**：覆盖 12 类高价值群通知事件，仅落盘 `.env GROUPS` 白名单内的群，严格按 `localDay()` 本地时区切日，异常吞错打日志绝不阻塞消息入站。
3. **新增每日低频零风控群快照（`var/snapshots/<day>/<groupId>.json`）**：
   - 每天本地时间 `04:30`（宵禁低峰期、避开 `05:00` 的 `qq-restart.sh`）对 `.env GROUPS` 内每个群串行执行一次只读快照；
   - 采集 3 项零风控群级接口：`groupMembersFull`（全员 18 字段含 `groupId`）、`groupEssenceList`（群精华列表）、`groupAlbumList`（群相册元信息列表，完整支持 `attach_info`/`has_more` 分页）；
   - 群间间隔 ≥ 3 秒、群内请求间隔 ≥ 1 秒、同群当天已有快照文件则幂等跳过（重启不重复拉取）、临时文件 + `renameSync` 原子写盘。
4. **补齐 OneBot 只读查询方法**：复用已存在的 `OneBot.isConnected()`（`src/qq/onebot.ts:219`），新增 `getMessage`、`groupMsgHistory`、`groupMembersFull`、`groupEssenceList`、`groupAlbumList`，保留原有 `groupMembers(groupId, limit = 30)` 行为与签名零回归。

### 非目标（本期明确不做）
- **不消费采集数据进主鱼上下文**：不修改主鱼 system prompt、旁听策略（`engage.policy`）、长期记忆抽取或换页逻辑——「怎么消费从长计议」。
- **不放宽纯表情/纯标点消息的既有门外过滤**：`parseEvent` 在 `src/qq/onebot.ts:1904-1906` 有意过滤“未 @ 鱼且无引用/合集的纯表情/纯标点消息”，避免无意义消息占用旁听抽签。本期仅对通过既有门外过滤的消息采集 `faces`/`mfaces` 结构化数组，绝不改变 `msg.text` 文本格式或既有过滤门禁。
- **不调 `get_stranger_info` 逐人拉资料**：第一版严守零风控红线。
- **不依赖线上已实测空返的 `get_group_honor_info` 与全 0 的 `nc_get_user_status`**。
- **不改动主鱼工具面**（不新增工具、不改 `loader.ts` / `catalog.ts`）。

---

## 3. 路径与存储 Schema 设计

### 3.1 路径派生（唯一来源 `src/paths.ts`）
全部新路径唯一派生自 `DATA_HOME`：
- `EVENTS_DIR = join(DATA_HOME, "events")`
- `SNAPSHOTS_DIR = join(DATA_HOME, "snapshots")`

> 安全说明：`var/events/` 与 `var/snapshots/` 均位于 `DATA_HOME` 下，不进入 `MEDIA_ROOT`，主鱼无文件读取工具，且 `sandbox_import` 已对整个 `DATA_HOME` 与 `REPO_ROOT/var` 执行词法+realpath 硬封禁（已核实）。

### 3.2 `ChatlogEntry` v2（`src/records/chatlog.ts`）
保留原有 5 必填字段，追加全部可选字段：

```ts
export interface ChatlogFaceRef {
  id: string;
  resultId?: string;
  chainCount?: number;
}

export interface ChatlogMfaceRef {
  emojiId: string;
  emojiPackageId?: string;
  summary?: string;
}

export interface ChatlogAttachments {
  images?: string[];
  videos?: string[];
  hasVoice?: boolean;
  voiceTranscript?: string;
  cards?: { title: string; url?: string }[];
}

export interface ChatlogEntry {
  at: number;
  chat: string;
  from: string;
  text: string;
  kind: "in" | "out";
  // v2 可选结构化字段
  msgId?: string;
  msgSeq?: number;
  eventAt?: number;
  userId?: string;
  nickname?: string;
  card?: string;
  role?: "owner" | "admin" | "member";
  quotedMsgId?: string;
  mentions?: string[];
  faces?: ChatlogFaceRef[];
  mfaces?: ChatlogMfaceRef[];
  attachments?: ChatlogAttachments;
}
```

关键映射契约（避免断链与错标）：
- **`hasVoice` 保留**：`OneBot.#hydrateAndEmit` 会在语音转写后清空 `recordSegments`，因此必须在 `parseEvent` 阶段即写入 `hasVoice: true` 布尔标志到 `IncomingMessage` 并经 `toChannelMessage` 透传到 `ChannelMessage`，`normalizeInbound` 落盘时读 `msg.hasVoice`（不能看已清空的 `recordSegments`）。
- **入站附件映射**：`images` 只收集非空 `img.ref`（下载失败的空串过滤掉）；`mentions` 提取 QQ 号字符串数组（兼容 `msg.mentions`）；`eventAt` 对应 `frame.time * 1000`（原 `at` 仍保持写入时钟 `Date.now()` 兼容既有行为）。
- **出站精准映射（`src/app/emit.ts`）**：
  - `adapter.sendText(chatKey, payload.items, options)` 返回与 `payload.items` 对应的 `textSentIds: (string | number)[]`（与后续 `payload.media` 产生的 `imageId` 分开保存，不混在同一个 `sentIds` 数组里按索引错位读取）；
  - QQ 协议仅对第一条文本 `items[0]` 附带 `quote` 与 `mentions`（`src/adapters/qq/index.ts`），因此出站 `chatlog.append` 对第 `i` 条文本只映射 `msgId: textSentIds[i] !== undefined ? String(textSentIds[i]) : undefined`，且**仅 `i === 0`** 写入 `quotedMsgId`（当 `quote !== undefined`）与 `mentions`（当 `mentions` 非空）；纯图无文本时（`items.length === 0 && payload.media`）维持现有行为不额外拼伪文本行。
- 仅当字段有值（非 `undefined`、非空数组、非空对象）时写入 JSON，避免空键膨胀日志体积。

### 3.3 群 `notice` 事件流水（`src/records/events.ts`）
存储路径：`var/events/<localDay>/qq_group_<groupId>.jsonl`。

- **白名单语义**：`createEventLog(root, allowedGroups)` 当 `allowedGroups` 非空集合时仅写入 `allowedGroups.has(groupId)` 的群；当 `.env GROUPS` 为空（单测/无白名单配置）时允许所有纯数字 `/^\d+$/` 的群，但**严禁写入任何非纯数字 `groupId` 或私聊事件**。
- **`GroupNoticeEvent`（定义在 `src/qq/types.ts`）**：覆盖 12 类群通知（`group_recall`、`group_msg_emoji_like`、`essence`、`group_increase`、`group_decrease`、`group_card`、`group_ban`、`group_admin`、`notify/poke`、`notify/title`、`notify/group_name`、`group_upload`）。
- **大载荷保护**：`notify/poke` 的 `rawInfo` 截断 ≤ 2000 字符；`group_msg_emoji_like` 的 `likes` 最多保留前 50 项；字符串字段如 `title`/`cardOld`/`cardNew`/`nameNew`/`fileName` 截断 ≤ 500 字符，防止异常巨型 notice 撑爆 JSONL。
- **零回归分发**：在 `OneBot.#onFrame` 的 `if (frame.post_type === "notice")` 入口先 `try { const ev = parseGroupNotice(frame); if (ev) this.#onGroupNotice?.(ev); } catch (err) { console.error(...); }`，再原样执行既有 `group_upload` 视频转消息与 `#schedulePokeReply` 逻辑。

### 3.4 每日低频快照（`src/records/snapshots.ts` + `src/app/snapshot-module.ts`）
存储路径：`var/snapshots/<localDay>/<groupId>.json`（仅允许纯数字 `groupId`，`day` 严格匹配 `/^\d{4}-\d{2}-\d{2}$/`）。

```ts
export interface RawOneBotMessage {
  message_id: string;
  message_seq?: number;
  time?: number;
  group_id?: string;
  group_name?: string;
  user_id?: string;
  message_type?: string;
  sender?: {
    user_id?: string;
    nickname?: string;
    card?: string;
    role?: "owner" | "admin" | "member";
  };
  message: OneBotSegment[] | string;
  raw_message?: string;
  emoji_likes_list?: { emoji_id: string; emoji_type?: string; count: number }[];
}

export interface GroupMemberRecord {
  groupId: string;
  userId: string;
  nickname: string;
  card: string;
  role: "owner" | "admin" | "member";
  title: string;
  level: string;
  qqLevel: number;
  sex: string;
  age: number;
  area: string;
  joinTime: number;
  lastSentTime: number;
  titleExpireTime: number;
  shutUpTimestamp: number;
  unfriendly: boolean;
  cardChangeable: boolean;
  isRobot: boolean;
}
```
（完整包含线上实测的 18 个成员字段：`groupId` + 其余 17 个成员属性。）

RPC 失败 vs 合法空列表语义（关键不变量）：
- `groupMembersFull`、`groupEssenceList`、`groupAlbumList` 在底层 `this.call(...)` 失败/超时/非对象响应时**必须抛出异常，严禁吞错返回 `[]`**；
- 只有服务端明确返回 `retcode === 0` 且列表为空时才返回 `[]`（记为 `{ ok: true, count: 0, items: [] }`）；
- `captureGroupSnapshot` 对三项独立 `try/catch`，捕获错误记为 `{ ok: false, error }`；若三项全部 `ok === false` 则 `allFailed = true`，**不落盘**，待下次 tick 自动重试；至少一项 `ok === true` 才原子写盘（`.tmp.<pid>.<rand>` → `renameSync`）并当天幂等跳过。

白名单与调度规则：
- 快照仅在 `.env GROUPS` 非空时对白名单内的纯数字群执行（`GROUPS` 为空时不扫描全群，守住零风控红线）；
- `createSnapshotModule` 仅在 `onStart()` 创建 `setInterval`（每 10 分钟检查本地时间 `>= 04:30` 且当日文件不存在），`onStop()` 立即 `clearInterval`、`abortController.abort()` 中止群间/步间 `sleep` 与在途 RPC，并保存 `inFlightPromise` 供优雅收敛（测试可 `await stop()` 或验证立即退出不挂起）；
- 接入 `src/app/runtime.ts` 的 `startEngage()` / `stopEngage()`（与 `weeklyModule` 同构，`src/index.ts` 零改动）。

---

## 4. OneBot 只读查询方法扩展

复用既有 `OneBot.prototype.isConnected()`（`src/qq/onebot.ts:219`，**不重复定义**），新增 5 个严格只读方法（均支持可选 `signal?: AbortSignal` 透传给 `this.call`）：
1. `getMessage(messageId: string | number, signal?: AbortSignal): Promise<RawOneBotMessage | null>` — 调 `get_msg`，完整保留 `message_id`/`message_seq`/`time`/`group_id`/`group_name`/`user_id`/`sender`/`message`/`emoji_likes_list`；仅在消息不存在/空 data 时返回 `null`，断线/超时抛错。
2. `groupMsgHistory(groupId: number, opts?: { messageSeq?: number; count?: number; reverseOrder?: boolean; signal?: AbortSignal }): Promise<RawOneBotMessage[]>` — 调 `get_group_msg_history`，将 `count` 夹紧在 `1..50`（缺省 `20`），兼容 `{ messages: [...] }` 与数组响应，**统一按 `(message_seq ?? time ?? 0)` 升序归一化输出**（从旧到新），屏蔽不同 NapCat 版本 `reverse_order` 顺序差异。
3. `groupMembersFull(groupId: number, signal?: AbortSignal): Promise<GroupMemberRecord[]>` — 调 `get_group_member_list({ group_id: groupId, no_cache: true })`，全量解析 18 字段（含 `groupId`），不截断 30 人；保留旧 `groupMembers(groupId, limit = 30)` 零改动。
4. `groupEssenceList(groupId: number, signal?: AbortSignal): Promise<EssenceMessageRecord[]>` — 调 `get_essence_msg_list`，将 `content` 段机械压平为 ≤ 300 字单行 `preview`。
5. `groupAlbumList(groupId: number, signal?: AbortSignal): Promise<GroupAlbumRecord[]>` — 调 `get_qun_album_list({ group_id: groupId, attach_info })`，**按 `has_more && attach_info` 循环翻页（硬上限 `maxPages = 10` + 去重 `albumId` 防死循环）**，同时兼容纯数组响应。

---

## 5. 验证与回归门禁

- 单测覆盖：
  - `test/onebot-collection.test.ts`：`parseEvent`（`face`/`mface`/`role`/`msgSeq`/`eventAt`/`hasVoice` 及纯表情仍被既有空文本闸过滤）、`parseGroupNotice` 全部 12 类 + 畸形帧/巨型载荷截断/回调抛错隔离、5 个新增只读 RPC（含 `groupAlbumList` 多页分页与去重、`groupMsgHistory` 升序归一化、错误抛而不吞）。
  - `test/chatlog-v2.test.ts`：`ChatlogEntry` v2 写入去空键、v1/v2 混行 `stats.ts`/`weekly.ts` 兼容、入站 `hasVoice`（在 `recordSegments` 清空后仍准确）、出站多条 `textSentIds`/`quote`/`mentions` 精准映射。
  - `test/events-snapshots.test.ts`：`createEventLog` 切日/白名单/路径防穿越、`captureGroupSnapshot` 部分失败降级 vs 全失败不落盘 vs 合法空列表区分、原子写盘。
  - `test/snapshot-module.test.ts`：`04:30` 时间门、跨日切换、幂等跳过、`GROUPS=[]` 不扫描、`isConnected()===false` 跳过、`onStop()` 中止在途任务并清 timer、runtime/state 接线核验。
- 全量门禁：`npm test`、`npm run typecheck`、`npm run prompts` 全部通过。
