/**
 * 三份持久状态，都在 pi-durable 的 session 里，跟着同一个 SQLite：
 *
 *   fish.chats           群 → conversationId 映射（重启后会话不变，记忆接得上）
 *   fish.outbox          待发出的消息（崩在"committed 但还没发"这一刻也不丢）
 *   fish.watch           该会话的特别关注名单（主人点名要留意的群友 + 自由备注）
 *   fish.group.profile   会话级群档案（建群会话时写入，经 group_profile section 注入）
 *   fish.memory          长期记忆公共层（keyed family：key 是人格名，一个人格一份）
 *   fish.memory.private  长期记忆私有层（keyed family：key 是 人格名@chatKey）
 *   fish.memory.pending  记忆待审库（keyed family：key 是人格名；纯新 ADD 进审、批准才出）
 *   fish.memory.snapshot 会话级头部记忆快照（稳定块整页冻结，仅在建会话与 compact 换页后刷新）
 *
 * 文档都是小 JSON，checkpointWhen 一律返回 true：每次存整份，不做增量。
 */
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { OutboundPayload } from "./tools/say-shared.ts";
import {
  emptyMemory,
  emptyPendingMemory,
  type MemoryState,
  type PendingMemoryState,
} from "./memory/index.ts";

export interface ChatsState {
  /** chatKey（qq:group:123）→ conversationId；人格会话的键是 `chatKey#人格名` */
  chats: Record<string, number>;
  /** chatKey → 当前人格名；旧档没有这个字段，读取侧一律 `doc?.personas?.[chatKey] ?? "默认"`，写侧先 `??= {}`。 */
  personas?: Record<string, string>;
}

export interface OutboxRecord extends OutboundPayload {
  status: "queued" | "sending";
  attempts: number;
}

export interface OutboxState {
  queue: OutboxRecord[];
}

export const ChatsDoc = defineDoc<ChatsState>({
  kind: "fish.chats",
  version: 1,
  scope: "session",
  initial: () => ({ chats: {}, personas: {} }),
  checkpointWhen: () => true,
});

export const OutboxDoc = defineDoc<OutboxState>({
  kind: "fish.outbox",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ queue: [] }),
  checkpointWhen: () => true,
});

export interface WatchedPerson {
  /** 被关注者的 QQ 号（字符串，和入站消息的 userId 同源）。 */
  userId: string;
  /** 主人提到的称呼，可空；只作提示，识别仍以 QQ 号为准。 */
  name?: string;
  /** 自由备注：怎么称呼他、他是什么人、见面要做什么，都写这里。 */
  note: string;
  at: number;
}

export interface WatchState {
  people: WatchedPerson[];
}

/**
 * 特别关注名单：会话级文档（人格之间天然隔离），换页（compact）不会动它，
 * 每次请求由 section 重新渲染进 system prompt，等价于人格书那种常驻预填充信息。
 */
export const WatchDoc = defineDoc<WatchState>({
  kind: "fish.watch",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ people: [] }),
  checkpointWhen: () => true,
});

export interface GroupProfileState {
  text: string;
}

/**
 * 会话级群档案：建群会话时写入一次（群号 / 人数 / 主人 / 成员 QQ 号），
 * 由 extension 的 group_profile section 注入，不再作为独立 system entry 抢占首条基线。
 */
export const GroupProfileDoc = defineDoc<GroupProfileState>({
  kind: "fish.group.profile",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ text: "" }),
  checkpointWhen: () => true,
});

/**
 * 长期记忆公共层：session 级 keyed family，key = 人格名（默认人格为「默认」）。
 * 与对话 transcript 物理分离：换页（compact）只重置 entries，不动它；
 * 一个人格在所有会话（各群、私聊）的批准结果（公共轨道）并入同一个 doc，
 * 模拟「一个个体的公共记忆」；不同人格互不可见。新增记忆走审批通道
 * （/记忆 同意 与 scripts/memory.ts --approve），已批准记忆的更新/淘汰可由压缩裁判
 * 经事务外 AI 脱敏（fail closed）与事务内重验自动生效；读取入口只有记忆快照刷新
 * （fish/memory-snapshot.ts，公共 + 私有合并渲染进 fish.memory.snapshot）与 scripts/memory.ts。
 */
export const MemoryDoc = defineDocFamily<MemoryState, string>({
  kind: "fish.memory",
  version: 1,
  family: true,
  scope: "session",
  initial: (_chatKey) => emptyMemory(),
  checkpointWhen: () => true,
});

/**
 * 长期记忆私有层：session 级 keyed family，key = 人格名@chatKey
 * （privateMemoryKeyOf 是 key 派生的唯一实现）。只承载「同意为私有」的批准结果，
 * 只在该人格的来源会话可见（fish/memory-snapshot.ts 按会话现算 key，合并进 fish.memory.snapshot）；公共层照旧跨会话共享。
 */
export const MemoryPrivateDoc = defineDocFamily<MemoryState, string>({
  kind: "fish.memory.private",
  version: 1,
  family: true,
  scope: "session",
  initial: (_key) => emptyMemory(),
  checkpointWhen: () => true,
});

/** 头部记忆快照渲染格式版本（不升 MemorySnapshotDoc.version，靠字段驱动存量群会话一次性迁移）。 */
export const MEMORY_SNAPSHOT_SCHEMA = 2;

/** 会话级头部记忆快照：当前已批准群友人物画像的渲染文本、刷新时刻与格式版本。 */
export interface MemorySnapshotState {
  /** renderStableMemorySection 的输出；无有效人物画像时为空串（section 不占位）。 */
  text: string;
  /** 最近一次刷新的本地时刻；0 = 尚未初始化（存量会话升级后首次复用时幂等补一次）。 */
  refreshedAt: number;
  /** 渲染格式版本：缺省或小于 MEMORY_SNAPSHOT_SCHEMA 时由 ensureMemorySnapshot 一次性迁移并写为当前值。 */
  schema?: number;
}

/**
 * 长期记忆头部快照：conversation 级文档（人格之间、会话之间天然隔离），换页（compact）
 * 只在 reset 成功后由宿主刷新，自身不随 entries 重置。它的存在是为了保护 openai-completions
 * 头部前缀缓存：批准新记忆、跨轮人员/话题切换都不再改动 system section，只有建会话与
 * compact 换页两个时机刷新。禁用 compact 时头部人物画像将冻结在建会话时刻。
 */
export const MemorySnapshotDoc = defineDoc<MemorySnapshotState>({
  kind: "fish.memory.snapshot",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ text: "", refreshedAt: 0 }),
  checkpointWhen: () => true,
});

/**
 * 记忆待审库：session 级 keyed family，key = 人格名。压缩链路抽出的 patch 只进这里
 * （条目 {id, patch, items, originChatKey, at}；patch 聚合剩余 items），主人不批准就永不进公共/私有 doc、永不注入
 * section。上限 MEMORY_PENDING_CAP（观察期暂不设限，改小即恢复淘汰并打日志）。
 */
export const MemoryPendingDoc = defineDocFamily<PendingMemoryState, string>({
  kind: "fish.memory.pending",
  version: 1,
  family: true,
  scope: "session",
  initial: (_personaKey) => emptyPendingMemory(),
  checkpointWhen: () => true,
});
