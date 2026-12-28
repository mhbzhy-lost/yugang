/**
 * 离线回放本地控制面（Loopback HTTP Server，严格仅绑 127.0.0.1）：
 * 仅当 YUGANG_REPLAY=1 且 YUGANG_CONTAINER!=="1" 且配置 YUGANG_REPLAY_CONTROL_PORT 时启用；
 * 若配置了 token（生产回放启动器总是生成随机 token），全部请求需 Bearer 鉴权（常量时间比较）。
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { EngageNext } from "../channel/engage-next.ts";
import type { RecentChatMessage } from "../channel/debounce.ts";
import { orderByArrival } from "../channel/types.ts";
import type { UsageSnapshot } from "../records/usage.ts";
import { isReplayModeAllowed, setReplayNowOverride } from "./replay-hooks.ts";

export interface ReplayRoundOutcome {
  readonly seq: number;
  readonly status: string;
  readonly spokeCount: number;
  readonly assistantCalls: number;
  /** 失败 / 熔断 / 异常轮的截断脱敏原因（成功轮缺省）。 */
  readonly error?: string;
}

/** `/warm-read` 单条预热前情（与旧 group-stream-host 入站帧同字段）。 */
export interface ReplayWarmMessage {
  readonly id?: string | number;
  readonly userId: string | number;
  readonly nickname: string;
  readonly text: string;
  readonly at: number;
  readonly senderRole?: "owner" | "admin" | "member";
  readonly senderTitle?: string;
  readonly reply?: { readonly id: string | number; readonly author?: string; readonly isSelf?: boolean; readonly preview?: string };
}

export interface ReplayWarmRecentDeps {
  readonly recent: Map<string, RecentChatMessage[]>;
  readonly recentCap: () => number;
  readonly rememberBySender: (chatKey: string, userId: number | string, line: RecentChatMessage) => void;
  /** 群聊场感观测（与真实入站 recordPeerMessage 同口径；可省略）。 */
  readonly onLine?: (chatKey: string, line: RecentChatMessage) => void;
}

/**
 * 把预热前情写入 `recent`（以及 sender 历史 / 场感观测），返回写入条数。
 * 与真实入站 pipeline 共用同一份背景上下文桶，Router/Speaker 才能看到这些前情。
 */
export function appendWarmReadToRecent(deps: ReplayWarmRecentDeps, chatKey: string, messages: readonly ReplayWarmMessage[]): number {
  const fresh: RecentChatMessage[] = messages.map((m) => ({
    userId: m.userId,
    nickname: m.nickname,
    text: m.text,
    at: m.at,
    ...(m.id !== undefined ? { messageId: m.id } : {}),
    ...(m.senderRole ? { senderRole: m.senderRole } : {}),
    ...(m.senderTitle ? { senderTitle: m.senderTitle } : {}),
    ...(m.reply ? { quotedAuthor: m.reply.author ?? "", ...(m.reply.isSelf ? { quotedAuthorIsSelf: true } : {}) } : {}),
  }));
  const bucket = orderByArrival([...(deps.recent.get(chatKey) ?? []), ...fresh]);
  const cap = deps.recentCap();
  if (bucket.length > cap) bucket.splice(0, bucket.length - cap);
  deps.recent.set(chatKey, bucket);
  for (const line of fresh) {
    deps.rememberBySender(chatKey, line.userId, line);
    deps.onLine?.(chatKey, line);
  }
  return fresh.length;
}

export interface ReplayControlDeps {
  engageNext: Pick<EngageNext, "flushNow" | "pendingShardIds" | "hasPendingWork"> & Partial<Pick<EngageNext, "triggerBrowseNow">>;
  hasDebouncerPending: () => boolean;
  hasPrivateBacklogPending?: () => boolean;
  isConversationBusy: (convKey: string | number) => boolean;
  conversations: () => Iterable<{ chatKey: string; id: ConversationId }>;
  asyncJobsIdle: () => boolean;
  pendingAsyncJobs: () => number;
  hasPendingOutbox: () => Promise<boolean>;
  usageSnapshotOf: (convId: ConversationId) => Promise<UsageSnapshot>;
  lastRoundOutcomeOf: (chatKey: string) => ReplayRoundOutcome | undefined;
  drainLoop: () => Promise<void>;
  /** `/warm-read` 前情落点：写入当前群聊背景上下文（`recent`）。未注入时只回 count，前情不落盘。 */
  appendWarmRead?: (chatKey: string, messages: readonly ReplayWarmMessage[]) => number;
}

export interface ReplayControlServer {
  readonly port: number;
  close(): Promise<void>;
}

function bearerMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const got = Buffer.from(authHeader.slice("Bearer ".length).trim(), "utf8");
  const exp = Buffer.from(expectedToken, "utf8");
  if (got.length !== exp.length) return false;
  return timingSafeEqual(got, exp);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) throw new Error("request_too_large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("body_must_be_object");
  }
  return parsed as Record<string, unknown>;
}

function emptyUsage(): UsageSnapshot {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

function addUsage(acc: UsageSnapshot, cur: UsageSnapshot): UsageSnapshot {
  return {
    input: acc.input + cur.input,
    output: acc.output + cur.output,
    cacheRead: acc.cacheRead + cur.cacheRead,
    cacheWrite: acc.cacheWrite + cur.cacheWrite,
    total: acc.total + cur.total,
    cost: acc.cost + cur.cost,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startReplayControlServer(opts: {
  port: number;
  token?: string;
  deps: ReplayControlDeps;
}): Promise<ReplayControlServer> {
  const { deps, token } = opts;
  const server = createServer(async (req, res) => {
    try {
      if (token && !bearerMatches(req.headers.authorization, token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/clock") {
        const body = await readJsonBody(req);
        const nowMs = body.nowMs;
        if (nowMs === null) {
          setReplayNowOverride(null);
          sendJson(res, 200, { ok: true, nowMs: null });
          return;
        }
        if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
          sendJson(res, 400, { error: "invalid_nowMs" });
          return;
        }
        setReplayNowOverride(nowMs);
        sendJson(res, 200, { ok: true, nowMs: Math.trunc(nowMs) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/idle") {
        const convList = [...deps.conversations()];
        let busyConv = false;
        const usageByChat: Record<string, UsageSnapshot> = {};
        let totalUsage = emptyUsage();
        for (const c of convList) {
          if (deps.isConversationBusy(c.id)) busyConv = true;
          const snap = await deps.usageSnapshotOf(c.id).catch(() => emptyUsage());
          usageByChat[c.chatKey] = usageByChat[c.chatKey] ? addUsage(usageByChat[c.chatKey]!, snap) : snap;
          totalUsage = addUsage(totalUsage, snap);
        }
        const asyncJobsIdle = deps.asyncJobsIdle();
        const pendingAsyncJobs = deps.pendingAsyncJobs();
        const debouncerPending = deps.hasDebouncerPending();
        const privateBacklogPending = deps.hasPrivateBacklogPending?.() ?? false;
        const engagePending = deps.engageNext.hasPendingWork();
        const outboxPending = await deps.hasPendingOutbox();
        const idle = !busyConv && asyncJobsIdle && !debouncerPending && !privateBacklogPending && !engagePending && !outboxPending;
        sendJson(res, 200, {
          idle,
          busyConv,
          asyncJobsIdle,
          pendingAsyncJobs,
          debouncerPending,
          privateBacklogPending,
          engagePending,
          outboxPending,
          totalUsage,
          usageByChat,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/flush-beat") {
        const body = await readJsonBody(req);
        const chatKey = typeof body.chatKey === "string" ? body.chatKey.trim() : "";
        if (!chatKey) {
          sendJson(res, 400, { error: "missing_chatKey" });
          return;
        }
        const expectIds = Array.isArray(body.expectMessageIds)
          ? body.expectMessageIds.map((id) => String(id)).filter((id) => id.length > 0)
          : [];
        const waitMs = typeof body.waitMs === "number" && Number.isFinite(body.waitMs) && body.waitMs > 0
          ? Math.min(body.waitMs, 120_000)
          : 5_000;

        if (expectIds.length > 0) {
          const deadline = Date.now() + waitMs;
          while (true) {
            const buffered = new Set(deps.engageNext.pendingShardIds(chatKey));
            const missing = expectIds.filter((id) => !buffered.has(id));
            if (missing.length === 0) break;
            if (Date.now() >= deadline) {
              sendJson(res, 408, { error: "expect_message_timeout", missing, buffered: [...buffered] });
              return;
            }
            await sleep(25);
          }
        }

        const beforeSeq = deps.lastRoundOutcomeOf(chatKey)?.seq ?? 0;
        const status = await deps.engageNext.flushNow(chatKey);
        if (status === "busy") {
          sendJson(res, 409, { status, error: "conversation_busy" });
          return;
        }
        if (status === "empty") {
          sendJson(res, 200, { status });
          return;
        }
        await deps.drainLoop();
        const after = deps.lastRoundOutcomeOf(chatKey);
        sendJson(res, 200, {
          status,
          ...(after && after.seq > beforeSeq ? { outcome: after } : {}),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/warm-read") {
        const body = await readJsonBody(req);
        const chatKey = typeof body.chatKey === "string" ? body.chatKey.trim() : "";
        if (!chatKey) {
          sendJson(res, 400, { error: "missing_chatKey" });
          return;
        }
        if (!Array.isArray(body.messages)) {
          sendJson(res, 400, { error: "invalid_messages" });
          return;
        }
        const markRead = body.markRead !== false;
        let count = 0;
        const warm: ReplayWarmMessage[] = [];
        for (const raw of body.messages) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            sendJson(res, 400, { error: "invalid_message_item" });
            return;
          }
          const item = raw as Record<string, unknown>;
          const replyRaw = item.reply && typeof item.reply === "object" && !Array.isArray(item.reply)
            ? (item.reply as Record<string, unknown>)
            : undefined;
          warm.push({
            ...(typeof item.id === "string" || typeof item.id === "number" ? { id: item.id } : {}),
            userId: typeof item.userId === "string" || typeof item.userId === "number" ? item.userId : "",
            nickname: typeof item.nickname === "string" ? item.nickname : "",
            text: typeof item.text === "string" ? item.text : "",
            at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0,
            ...(item.senderRole === "owner" || item.senderRole === "admin" || item.senderRole === "member" ? { senderRole: item.senderRole } : {}),
            ...(typeof item.senderTitle === "string" ? { senderTitle: item.senderTitle } : {}),
            ...(replyRaw && (typeof replyRaw.id === "string" || typeof replyRaw.id === "number")
              ? {
                  reply: {
                    id: replyRaw.id,
                    ...(typeof replyRaw.author === "string" ? { author: replyRaw.author } : {}),
                    ...(typeof replyRaw.isSelf === "boolean" ? { isSelf: replyRaw.isSelf } : {}),
                    ...(typeof replyRaw.preview === "string" ? { preview: replyRaw.preview } : {}),
                  },
                }
              : {}),
          });
          count += 1;
        }
        const lastSeq = deps.appendWarmRead ? deps.appendWarmRead(chatKey, warm) : count;
        sendJson(res, 200, { ok: true, count, lastSeq, markedRead: markRead });
        return;
      }

      if (req.method === "POST" && url.pathname === "/free-browse") {
        const body = await readJsonBody(req);
        const chatKey = typeof body.chatKey === "string" ? body.chatKey.trim() : "";
        if (!chatKey) {
          sendJson(res, 400, { error: "missing_chatKey" });
          return;
        }
        const trigger = deps.engageNext.triggerBrowseNow;
        if (!trigger) {
          sendJson(res, 501, { error: "free_browse_unavailable" });
          return;
        }
        const topic = typeof body.topic === "string" && body.topic.trim().length > 0 ? body.topic.trim() : undefined;
        const beforeSeq = deps.lastRoundOutcomeOf(chatKey)?.seq ?? 0;
        const status = await trigger(chatKey, topic);
        if (status === "busy") {
          sendJson(res, 409, { status, error: "conversation_busy" });
          return;
        }
        if (status === "disabled") {
          sendJson(res, 200, { status });
          return;
        }
        await deps.drainLoop();
        const after = deps.lastRoundOutcomeOf(chatKey);
        sendJson(res, 200, {
          status,
          ...(after && after.seq > beforeSeq ? { outcome: after } : {}),
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 仅当 YUGANG_REPLAY=1 且非容器且配置 YUGANG_REPLAY_CONTROL_PORT 时启动控制面。 */
export async function startReplayControlServerFromEnv(
  deps: ReplayControlDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReplayControlServer | undefined> {
  if (!isReplayModeAllowed(env)) return undefined;
  const rawPort = env.YUGANG_REPLAY_CONTROL_PORT?.trim();
  if (!rawPort) return undefined;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`无效的 YUGANG_REPLAY_CONTROL_PORT：${rawPort}`);
  }
  const token = env.YUGANG_REPLAY_CONTROL_TOKEN?.trim() || undefined;
  return startReplayControlServer({ port, ...(token ? { token } : {}), deps });
}
