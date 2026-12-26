/**
 * `/do` 人类直通一次性全能 Worker 命令处理器（取代旧 `/coding`，无多轮历史与 `/coding new`）。
 * - 命中放行后在首个 await 前同步依次 scrubRecentMessage 与原子抢锁；
 * - 透传 lockAcquired: true 避免与宿主 executeWorkerTurn 自锁；
 * - 全部回执经 fish.enqueue / workerHost.enqueueOutbox 出站，绝不传 recordTranscript: true。
 */
import { isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { executeWorkerTurn } from "../worker/host.ts";
import type { WorkerHostDeps } from "../worker/types.ts";

export interface ParsedDoCommand {
  readonly task: string;
}

const SHARED_IN_FLIGHT = new Set<string>();

export function sharedWorkerInFlight(): Set<string> {
  return SHARED_IN_FLIGHT;
}

export function parseDoCommand(
  text: string,
  quotedUserId?: string,
  _mentions?: unknown,
  mentionsBot?: boolean,
): ParsedDoCommand | null {
  const trimmed = text.trim();
  const match = /^\/do(?:\s+([\s\S]*)|([^\x00-\x7f][\s\S]*))$/i.exec(trimmed);
  if (!match) return null;
  const task = (match[1] ?? match[2] ?? "").trim();
  if (!task) return null;
  void quotedUserId;
  void mentionsBot;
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
  const res = await executeWorkerTurn(
    {
      conversationId: `do:${input.msg.chatKey}`,
      chatKey: input.msg.chatKey,
      chatDir: input.msg.chatKey.replaceAll(":", "-"),
      kind: isGroup ? "group" : "private",
      ...(isGroup && input.msg.groupId !== undefined ? { groupId: String(input.msg.groupId) } : {}),
      senderId: String(input.msg.userId),
      isMaster: input.isMaster,
      isFriendPrivate: !isGroup && !input.isMaster,
      deliveryMode: "direct",
      task: input.command.task,
      jobId,
      drawScopeId: `draw-${jobId}`,
      lockAcquired: input.lockAcquired,
      signal: input.signal,
    },
    host,
  );
  return res.status;
}
