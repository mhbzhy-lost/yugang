/**
 * `/do` 人类直通一次性全能 Worker 命令处理器（取代旧 `/coding`，无多轮历史与 `/coding new`）。
 * - 命中放行后在首个 await 前同步依次 scrubRecentMessage 与原子抢锁；
 * - 透传 lockAcquired: true 避免与宿主 executeWorkerTurn 自锁；
 * - 支持前导 `[图片 ...]` 占位符与 `@被引作者` 前缀剥离，并透传 `msg.images`（`roundMediaRefs`）与 `msg.quoted` 上下文；
 * - 全部回执经 fish.enqueue / workerHost.enqueueOutbox 出站，绝不传 recordTranscript: true。
 */
import { isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import { chatSandboxDirOf } from "../channel/chat-sandbox.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { executeWorkerTurn } from "../worker/host.ts";
import type { WorkerHostDeps } from "../worker/types.ts";

export interface ParsedDoCommand {
  readonly task: string;
}

const SHARED_IN_FLIGHT = new Set<string>();
const LEADING_IMAGE_PLACEHOLDER_RE = /^\s*(?:\[图片[^\]]*\]\s*)+/;
const LEADING_AT_RE = /^\s*@[^\s]+\s+/;

export function sharedWorkerInFlight(): Set<string> {
  return SHARED_IN_FLIGHT;
}

export function parseDoCommand(
  text: string,
  quotedUserId?: string,
  _mentions?: unknown,
  mentionsBot?: boolean,
): ParsedDoCommand | null {
  let cleaned = text.trim();
  cleaned = cleaned.replace(LEADING_IMAGE_PLACEHOLDER_RE, "");
  if (quotedUserId !== undefined || mentionsBot === true) {
    cleaned = cleaned.replace(LEADING_AT_RE, "");
  }
  cleaned = cleaned.trim();
  const match = /^\/do(?:\s+([\s\S]*)|([^\x00-\x7f][\s\S]*))$/i.exec(cleaned);
  if (!match) return null;
  const task = (match[1] ?? match[2] ?? "").trim();
  if (!task) return null;
  return { task };
}

export function doCommandAllowed(
  msg: ChannelMessage,
  master: string | MasterMap,
  allowedGroups: ReadonlySet<string>,
): boolean {
  const platform = platformOfChatKey(msg.chatKey);
  if (isMasterUserOn(master, platform, msg.userId)) return true;
  if (isGroupChatKey(msg.chatKey) && platform === "qq" && msg.groupId !== undefined) {
    return allowedGroups.has(String(msg.groupId));
  }
  return false;
}

export interface DoCommandInput {
  readonly msg: ChannelMessage;
  readonly command: ParsedDoCommand;
  readonly signal: AbortSignal;
  readonly lockAcquired?: boolean;
  readonly inFlight?: Set<string>;
  readonly isMaster: boolean;
}

export interface WorkerCommandDeps {
  readonly workerHost?: WorkerHostDeps;
}

export async function runDoCommand(
  input: DoCommandInput,
  deps: WorkerCommandDeps,
): Promise<string> {
  const host = deps.workerHost;
  if (!host) return "denied";
  const isGroup = isGroupChatKey(input.msg.chatKey);
  const jobId = `do-${Date.now().toString(36)}`;
  const chatDir = chatSandboxDirOf(input.msg.chatKey) ?? input.msg.chatKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const roundMediaRefs = (input.msg.images ?? []).filter((r): r is string => typeof r === "string" && r.trim().length > 0);
  const quotedText = input.msg.quoted?.text;
  const quotedImages = input.msg.quoted?.images;
  const res = await executeWorkerTurn(
    {
      conversationId: `do:${input.msg.chatKey}`,
      chatKey: input.msg.chatKey,
      chatDir,
      kind: isGroup ? "group" : "private",
      ...(isGroup && input.msg.groupId !== undefined ? { groupId: String(input.msg.groupId) } : {}),
      senderId: String(input.msg.userId),
      isMaster: input.isMaster,
      isFriendPrivate: !isGroup && !input.isMaster,
      deliveryMode: "direct",
      task: input.command.task,
      jobId,
      drawScopeId: `draw-${jobId}`,
      ...(roundMediaRefs.length > 0 ? { roundMediaRefs } : {}),
      ...(quotedText ? { quotedText } : {}),
      ...(quotedImages && quotedImages.length > 0 ? { quotedImages } : {}),
      lockAcquired: input.lockAcquired,
      signal: input.signal,
    },
    host,
  );
  return res.status;
}
