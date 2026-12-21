/**
 * 群成员角色 / 专属头衔缓存（Task 5，纯内存、按群隔离）。
 *
 * 背景：线上 NapCat 群消息帧自带 `sender.role`（owner / admin / member），但 `sender.title`（群专属头衔）为 undefined；
 * 头衔只在 `get_group_member_list` 的成员档案里出现，变动时由 OneBot 推送 `title` / `group_admin` / `group_decrease` 群通知。
 * 本模块按群缓存「最后一次全量成员表」的 role + title，并以群通知做原地增量更新，让入站管线能以**同步**方式
 * （热命中零 await / 零微任务切换）给每条群消息补齐 `[群主]` / `[管理员]` / `[头衔:…]` 所需的事实。
 *
 * 不变量：
 *  - 只认 QQ 群聊且群号为纯数字的会话键（`parseChatAddress` fail closed：私聊 / 微信 / 非法键同步返回 undefined，零拉取）；
 *  - 热命中与失败冷却期内一律**同步**返回；只有冷启动 / 过期才返回 Promise，且同群并发共享同一次拉取（单飞，保 FIFO）——
 *    同群拉取在途的微任务窗口内后到消息也搭在途 Promise 排队，绝不同步命中超车；
 *  - 任何异常、超时、非法响应一律静默降级（绝不向入站链路抛错）：记 failedAt 进入负缓存冷却，并保留旧快照；
 *    但「请求根本没发出去」（错误带 `notSent === true`，如 OneBot 未连接）不算探测失败，不进负缓存；
 *  - 群通知只对**已缓存**的群做原地更新（不为未缓存的群凭空造数据），`userId` 为空一律忽略。
 *
 * 零 IO、零宿主状态依赖：`src/app/state.ts` 持有唯一实例（fetchMembers 接 `onebot.groupMembersFull`），
 * `onGroupNotice` 收到头衔 / 管理员任免 / 退群时调 `applyNotice`；`connectAdapters`（协议端连上后）与 `onReconnect` 调 `prewarm` 预热白名单群。
 */
import { parseChatAddress } from "../channel/address.ts";
import type { GroupMemberRecord, GroupNoticeEvent } from "./types.ts";
import { truncateCodePoints } from "./onebot-parse.ts";

/** 发言人在本群的身份与专属头衔（渲染层只认这两个字段；`member` 不打身份标签，空头衔不带 title 键）。 */
export interface GroupSenderMeta {
  readonly role?: "owner" | "admin" | "member";
  readonly title?: string;
}

export type GroupMemberRole = NonNullable<GroupSenderMeta["role"]>;

export interface GroupMemberMetaCacheDeps {
  /** 拉取某群全量成员档案（接 `onebot.groupMembersFull(groupId, signal)`）；signal 在 fetchTimeoutMs 到点时被 abort。 */
  fetchMembers: (groupId: number, signal?: AbortSignal) => Promise<readonly Pick<GroupMemberRecord, "userId" | "role" | "title">[]>;
  /** 成功快照的有效期（毫秒），缺省 10 分钟。 */
  ttlMs?: number;
  /** 拉取失败后的负缓存冷却（毫秒），缺省 30 秒：冷却期内同步返回旧值（无旧值即 undefined），绝不重复打协议端。 */
  failureCooldownMs?: number;
  /** 单次拉取超时（毫秒），缺省 2.5 秒；<= 0 关闭超时。 */
  fetchTimeoutMs?: number;
  /** 时钟注入（测试用）。 */
  now?: () => number;
}

export interface GroupMemberMetaCache {
  /**
   * 查某会话里某用户的群内身份 / 头衔：
   *  - 非 QQ 群 / 非法群号：同步返回 undefined；
   *  - 热命中 / 失败冷却期内：同步返回（非 Promise）；
   *  - 冷启动 / 过期：返回 Promise（同群并发共享同一次拉取，按注册顺序完成）。
   */
  resolve(chatKey: string, userId: string | number): GroupSenderMeta | undefined | Promise<GroupSenderMeta | undefined>;
  /** 群通知增量更新：仅对已缓存的群且 `event.userId` 非空时生效。 */
  applyNotice(event: GroupNoticeEvent): void;
  /** 串行预热若干群（string | number 均可；非纯数字跳过），任何异常吞掉。 */
  prewarm(groupIds: readonly (string | number)[]): Promise<void>;
}

/** 一群一份缓存：`at` 为最后一次成功拉取时刻（失败且无旧快照时缺省——绝不会被当成热命中）；`failedAt` 为最近一次失败时刻。 */
interface CacheEntry {
  at?: number;
  byUser: Map<string, GroupSenderMeta>;
  failedAt?: number;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 2_500;
/** 群号必须纯数字（与 parseGroupNotice / events 流水同一口径）。 */
const NUMERIC_GROUP_ID = /^\d+$/;
/** 头衔码点上限（与协议帧 sender.title 的截断同口径）。 */
const TITLE_MAX_CODE_POINTS = 32;

function titleOf(raw: unknown): string {
  return typeof raw === "string" ? truncateCodePoints(raw.trim(), TITLE_MAX_CODE_POINTS) : "";
}

/** 会话键 → 纯数字群号；非 QQ 群聊 / 非法群号返回 undefined（人格后缀已由 parseChatAddress 剥离）。 */
function groupIdOf(chatKey: string): string | undefined {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.platform !== "qq" || address.kind !== "group") return undefined;
  return NUMERIC_GROUP_ID.test(address.id) ? address.id : undefined;
}

function buildByUser(members: readonly Pick<GroupMemberRecord, "userId" | "role" | "title">[]): Map<string, GroupSenderMeta> {
  const byUser = new Map<string, GroupSenderMeta>();
  for (const m of members) {
    if (m === null || typeof m !== "object") continue;
    const uid = String(m.userId ?? "");
    if (uid === "") continue;
    const role: GroupMemberRole = m.role === "owner" || m.role === "admin" ? m.role : "member";
    const title = titleOf(m.title);
    byUser.set(uid, title ? { role, title } : { role });
  }
  return byUser;
}

export function createGroupMemberMetaCache(deps: GroupMemberMetaCacheDeps): GroupMemberMetaCache {
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const failureCooldownMs = deps.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const entries = new Map<string, CacheEntry>();
  /** 群级单飞：同群并发消息共享同一次拉取（按注册顺序完成，保 FIFO）。 */
  const inFlight = new Map<string, Promise<Map<string, GroupSenderMeta> | undefined>>();

  /** 拉取某群（单飞）：成功写快照；异常 / 超时静默记 failedAt 并保留旧快照（请求未发出的 notSent 错误不记 failedAt），返回当时的 byUser（无则 undefined）。绝不抛错。 */
  function loadGroup(groupId: string): Promise<Map<string, GroupSenderMeta> | undefined> {
    const pending = inFlight.get(groupId);
    if (pending !== undefined) return pending;
    const run = (async (): Promise<Map<string, GroupSenderMeta> | undefined> => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        let timeout: Promise<never> | undefined;
        if (fetchTimeoutMs > 0) {
          timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error(`get_group_member_list 超时（${fetchTimeoutMs}ms）`));
            }, fetchTimeoutMs);
          });
        }
        const members = timeout === undefined
          ? await deps.fetchMembers(Number(groupId), controller.signal)
          : await Promise.race([deps.fetchMembers(Number(groupId), controller.signal), timeout]);
        entries.set(groupId, { at: now(), byUser: buildByUser(members ?? []) });
      } catch (error) {
        // 「请求根本没发出去」（OneBot 未连接等 notSent）不算探测失败：不写 failedAt——否则连上后的前 30s 仍被负缓存锁死、
        // 全群丢 [头衔:…]（F-82e41f5f8d60）；旧快照（若有）原样保留，下一次 resolve / 重连预热直接重试
        if ((error as { notSent?: boolean } | null | undefined)?.notSent !== true) {
          // 失败：保留旧快照（若有），只盖 failedAt 进负缓存冷却
          const previous = entries.get(groupId);
          entries.set(groupId, { ...(previous ?? { byUser: new Map() }), failedAt: now() });
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      return entries.get(groupId)?.byUser;
    })().finally(() => {
      if (inFlight.get(groupId) === run) inFlight.delete(groupId);
    });
    inFlight.set(groupId, run);
    return run;
  }

  return {
    resolve(chatKey, userId) {
      const groupId = groupIdOf(chatKey);
      if (groupId === undefined) return undefined;
      const uid = String(userId);
      // 0) 同群拉取在途：一律搭同一条 Promise 排在先到者之后（严格 FIFO）。快照写入与 inFlight 清理之间隔着一个微任务
      //    （iife 内 entries.set 先于 finally 清 inFlight），此时若放行热命中同步返回，后到消息会超车仍在 await 的前一条消息（F-9abe7156e5f5）
      const active = inFlight.get(groupId);
      if (active !== undefined) return active.then((byUser) => byUser?.get(uid));
      const t = now();
      const entry = entries.get(groupId);
      // 1) 热命中：同步直接返回（零 await / 零微任务切换）
      if (entry?.at !== undefined && t - entry.at <= ttlMs) return entry.byUser.get(uid);
      // 2) 失败冷却期：同步直接返回旧值（无旧快照即 undefined）
      if (entry?.failedAt !== undefined && t - entry.failedAt < failureCooldownMs) return entry.byUser.get(uid);
      // 3) 冷启动 / 过期：单飞拉取后取该用户
      return loadGroup(groupId).then((byUser) => byUser?.get(uid));
    },

    applyNotice(event) {
      const uid = event.userId;
      if (uid === undefined || uid === "") return;
      const entry = entries.get(event.groupId);
      if (entry === undefined) return;
      const current = entry.byUser.get(uid);
      if (event.kind === "title") {
        // 不在快照里的成员不凭空造记录（新成员要等下一次全量刷新）
        if (current === undefined) return;
        const title = titleOf(event.title);
        if (title) entry.byUser.set(uid, { ...current, title });
        else {
          const { title: _dropped, ...rest } = current;
          entry.byUser.set(uid, rest);
        }
        return;
      }
      if (event.kind === "group_admin") {
        // 群主不受 group_admin 任免影响
        if (current === undefined || current.role === "owner") return;
        entry.byUser.set(uid, { ...current, role: event.subType === "set" ? "admin" : "member" });
        return;
      }
      if (event.kind === "group_decrease") {
        entry.byUser.delete(uid);
      }
    },

    async prewarm(groupIds) {
      for (const raw of groupIds) {
        const groupId = typeof raw === "number" ? (Number.isFinite(raw) ? String(raw) : "") : raw.trim();
        if (!NUMERIC_GROUP_ID.test(groupId)) continue;
        try {
          await loadGroup(groupId);
        } catch {
          // loadGroup 自身不抛；这里只是兜底，预热失败绝不影响启动
        }
      }
    },
  };
}
