/**
 * `/download` 闸前机械命令：仅主人可用（私聊与群聊均可，非主人静默 null）。
 *
 * 复用 Clean 下载专职子代理（无 sandbox，工具箱仅含 `magnet_download` + `http_download`），
 * 自动无截断展开引用消息与嵌套合集并检测可下载链接（v1 磁力与公网 http(s) 直链）；
 * 全部回执经 `fish.enqueue` 出站（绝不传 `recordTranscript: true`），幂等键前缀 `cmd-download`。
 */
import type { Conversation } from "@earendil-works/pi-durable";
import type { ChannelMention, ChannelMessage } from "../channel/types.ts";
import { createAria2Client, formatBytes, type Aria2Client, type Aria2Config, type Aria2TaskStatus } from "../external/aria2.ts";
import { createCompositeDownloadClient, createQBittorrentClient, type QBittorrentConfig } from "../external/qbittorrent.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import type { verifyDirectDownloadUrl } from "../external/direct-link.ts";
import type { Fish } from "../harness.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate } from "../prompt/index.ts";
import { runDownloadSubagent } from "../subagents/download/index.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { IMAGE_PLACEHOLDER_RE, stripQuotedAuthorAt } from "./avscan.ts";
import { expandDownloadInput, type DownloadMessageFetcher } from "./download-input.ts";

export type ParsedDownloadCommand = { readonly instruction: string };

export interface DownloadHostDeps {
  readonly aria2Config?: () => Aria2Config | undefined;
  readonly qbittorrentConfig?: () => QBittorrentConfig | undefined;
  readonly downloadDir?: () => string | undefined;
  readonly aria2Client?: Aria2Client;
  readonly agentsRoot?: string;
  readonly chainOf: (chatKey: string) => readonly SubagentModelRef[];
  readonly models: SubagentModels;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly recordUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  readonly fetcher?: DownloadMessageFetcher;
  /** 单测注入以隔离外网；生产缺省用 `verifyDirectDownloadUrl`。 */
  readonly verifyDirectUrl?: typeof verifyDirectDownloadUrl;
}

export interface DownloadCommandInput {
  readonly msg: ChannelMessage;
  readonly conv: Conversation;
  readonly command: ParsedDownloadCommand;
  readonly signal?: AbortSignal;
}

export interface DownloadCommandDeps extends DownloadHostDeps {
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
}

const DOWNLOAD_CMD_RE = /^\/download(?:\s+([\s\S]*))?$/i;
const DEFAULT_AUTO_DOWNLOAD_INSTRUCTION = "自动检测消息中的可下载链接（v1 磁力与公网 http(s) 直链）并按支持情况提交下载（已重复的告知 GID，暂不支持或被安全校验拒绝的如实说明）。";

const LIST_QUERY_RE =
  /^(?:list|ls|队列|进度|状态|(?:查|看|查询|查看|看看|查一下|看一下|查下|看下)?(?:下载)?(?:进度|状态|队列|情况|列表)|(?:下|下载)(?:了)?(?:多少|完|好了|到哪)(?:了|啦|没|吗|呢)?)[？?！!。.]*$/i;
const STATUS_BY_ID_RE = /^(?:status|查|查询|查进度|进度|状态)\s+([0-9a-f]{8,40})$/i;
const REMOVE_BY_ID_RE = /^(?:remove|rm|cancel|del|delete|取消|删除|移除)\s+([0-9a-f]{8,40})$/i;

type MechanicalDownloadOp =
  | { readonly kind: "list" }
  | { readonly kind: "status"; readonly id: string }
  | { readonly kind: "remove"; readonly id: string };

export function parseMechanicalDownloadOp(instruction: string, hasQuotedOrForward: boolean): MechanicalDownloadOp | null {
  if (hasQuotedOrForward) return null;
  const trimmed = instruction.trim();
  if (!trimmed) return null;
  if (LIST_QUERY_RE.test(trimmed)) return { kind: "list" };
  const statusMatch = STATUS_BY_ID_RE.exec(trimmed);
  if (statusMatch?.[1]) return { kind: "status", id: statusMatch[1].toLowerCase() };
  const removeMatch = REMOVE_BY_ID_RE.exec(trimmed);
  if (removeMatch?.[1]) return { kind: "remove", id: removeMatch[1].toLowerCase() };
  return null;
}

function formatMechanicalTaskLine(task: Aria2TaskStatus): string {
  const parts = [
    `[${task.status}] ${task.name}`,
    `进度 ${task.progressPercent}% (${formatBytes(task.completedLength)} / ${formatBytes(task.totalLength)})`,
  ];
  if (task.downloadSpeed > 0) parts.push(`↓${formatBytes(task.downloadSpeed)}/s`);
  if (task.connections > 0) parts.push(`连接 ${task.connections}`);
  if (task.numSeeders !== undefined && task.numSeeders > 0) parts.push(`做种 ${task.numSeeders}`);
  parts.push(`ID: ${task.gid.slice(0, 12)}`);
  if (task.errorMessage) parts.push(`错误: ${task.errorMessage}`);
  return parts.join(" | ");
}

async function runMechanicalDownloadOp(
  op: MechanicalDownloadOp,
  client: Aria2Client,
  secrets: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  try {
    if (op.kind === "list") {
      const list = await client.listTasks({ limit: 30, signal });
      const stopped = list.stopped.filter((t) => t.status !== "removed");
      const sections: string[] = [];
      if (list.active.length > 0) {
        sections.push(`下载中 (${list.active.length})：\n${list.active.map((t, i) => `${i + 1}. ${formatMechanicalTaskLine(t)}`).join("\n")}`);
      }
      if (list.waiting.length > 0) {
        sections.push(`排队中 (${list.waiting.length})：\n${list.waiting.map((t, i) => `${i + 1}. ${formatMechanicalTaskLine(t)}`).join("\n")}`);
      }
      if (stopped.length > 0) {
        sections.push(`已完成/停止 (${stopped.length})：\n${stopped.map((t, i) => `${i + 1}. ${formatMechanicalTaskLine(t)}`).join("\n")}`);
      }
      return sections.length > 0 ? sections.join("\n\n") : "当前下载队列为空。";
    }
    if (op.kind === "status") {
      const task = await client.tellStatus(op.id, signal);
      return formatMechanicalTaskLine(task);
    }
    const res = await client.removeTask(op.id, { signal });
    return `已移除下载任务：${res.gid}`;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const clean = cleanUpstreamText(raw, secrets, 240) || "未知错误";
    return `下载查询/操作失败：${clean}`;
  }
}

const SHARED_DOWNLOAD_IN_FLIGHT = new Set<string>();

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingCommandNoise(
  text: string,
  quotedUserId?: string,
  mentions?: readonly ChannelMention[],
  mentionsBot?: boolean,
): string {
  let out = stripQuotedAuthorAt(text.trim(), quotedUserId);
  if (quotedUserId && mentions?.[0]?.qq === quotedUserId && mentions[0].name) {
    const nameRe = new RegExp(`^@${escapeRegExp(mentions[0].name)}[\\s\\u3000]+`);
    out = out.replace(nameRe, "");
  }
  out = out.replace(IMAGE_PLACEHOLDER_RE, "").trimStart();
  if (mentionsBot && mentions?.length) {
    const botTokens: string[] = [];
    for (const m of mentions) {
      if (m.kind !== "bot") continue;
      if (m.name && m.qq) botTokens.push(`${escapeRegExp(m.name)}\\(${escapeRegExp(m.qq)}\\)`);
      if (m.name) botTokens.push(escapeRegExp(m.name));
      if (m.qq) botTokens.push(escapeRegExp(m.qq));
    }
    if (botTokens.length > 0) {
      const botRe = new RegExp(`^@(?:${botTokens.join("|")})(?:[ \\t\\u3000]+|(?=/)|$)`);
      out = out.replace(botRe, "");
    }
  }
  return out.trim();
}

export function parseDownloadCommand(
  text: string,
  quotedUserId?: string,
  mentions?: readonly ChannelMention[],
  mentionsBot?: boolean,
): ParsedDownloadCommand | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const cleaned = stripLeadingCommandNoise(text, quotedUserId, mentions, mentionsBot);
  const match = DOWNLOAD_CMD_RE.exec(cleaned);
  if (!match) return null;
  return { instruction: (match[1] ?? "").trim() };
}

export function isDownloadCommandText(
  text: string,
  quotedUserId?: string,
  mentions?: readonly ChannelMention[],
  mentionsBot?: boolean,
): boolean {
  return parseDownloadCommand(text, quotedUserId, mentions, mentionsBot) !== null;
}

export function sharedDownloadInFlight(): Set<string> {
  return SHARED_DOWNLOAD_IN_FLIGHT;
}

export function tryAcquireDownloadLock(chatKey: string, inFlight: Set<string> = SHARED_DOWNLOAD_IN_FLIGHT): boolean {
  if (inFlight.has(chatKey)) return false;
  inFlight.add(chatKey);
  return true;
}

export function releaseDownloadLock(chatKey: string, inFlight: Set<string> = SHARED_DOWNLOAD_IN_FLIGHT): void {
  inFlight.delete(chatKey);
}

async function enqueueReceipt(
  input: DownloadCommandInput,
  deps: Pick<DownloadCommandDeps, "getFish" | "drainLoop">,
  text: string,
  keySuffix?: string,
): Promise<string> {
  if (input.signal?.aborted) return "[download-aborted]";
  const key = `cmd-download${keySuffix ? `-${keySuffix}` : ""}:${input.msg.messageId ?? Date.now()}`;
  await deps.getFish().enqueue(input.conv.id, {
    items: [text],
    quote: true,
    quoteId: input.msg.messageId,
    quoteForce: true,
    at: Date.now(),
    key,
  });
  await deps.drainLoop();
  return text;
}

export async function replyDownloadBusy(
  input: DownloadCommandInput,
  deps: Pick<DownloadCommandDeps, "getFish" | "drainLoop">,
): Promise<string> {
  const messages = deps.getFish().prompts.messages;
  return enqueueReceipt(input, deps, messages["cmd_download_busy"] ?? "当前会话已有正在处理的 /download 任务，请稍后再试。", "busy");
}

export async function runDownloadCommand(
  input: DownloadCommandInput,
  deps: DownloadCommandDeps,
): Promise<string> {
  if (input.signal?.aborted) return "[download-aborted]";
  const messages = deps.getFish().prompts.messages;

  const aria2Cfg = deps.aria2Config?.();
  const qbCfg = deps.qbittorrentConfig?.();
  if (!aria2Cfg && !qbCfg && !deps.aria2Client) {
    return enqueueReceipt(
      input,
      deps,
      messages["cmd_download_not_configured"] ?? "未配置下载后端（需配置 QBITTORRENT_URL/PASSWORD 或 ARIA2_RPC_URL/SECRET）。",
    );
  }

  const aria2 =
    deps.aria2Client ??
    createCompositeDownloadClient({
      ...(qbCfg ? { qbittorrent: createQBittorrentClient(qbCfg) } : {}),
      ...(aria2Cfg ? { aria2: createAria2Client(aria2Cfg) } : {}),
    });
  const secrets = [qbCfg?.password, aria2Cfg?.secret].filter((s): s is string => Boolean(s));

  // 纯查询/取消指令走零 LLM 机械快通道：毫秒直出完整文件名与进度，不经云端内容审核。
  const hasQuotedOrForward = Boolean(
    input.msg.quoted || input.msg.forward || (input.msg.replyIds && input.msg.replyIds.length > 0),
  );
  const mechanicalOp = parseMechanicalDownloadOp(input.command.instruction, hasQuotedOrForward);
  if (mechanicalOp) {
    const receipt = await runMechanicalDownloadOp(mechanicalOp, aria2, secrets, input.signal);
    if (input.signal?.aborted) return "[download-aborted]";
    return enqueueReceipt(input, deps, receipt);
  }

  const expanded = await expandDownloadInput({
    msg: input.msg,
    bodyText: input.command.instruction,
    fetcher: deps.fetcher,
    signal: input.signal,
  });
  if (input.signal?.aborted) return "[download-aborted]";

  if (!input.command.instruction && !expanded.hasSourceContent) {
    return enqueueReceipt(
      input,
      deps,
      messages["cmd_download_usage"] ?? "用法：/download <磁力链接 | http(s) 直链 | 指令>，或引用含磁力/直链/合集的消息回复 /download。",
    );
  }

  const candidates = deps.chainOf(input.msg.chatKey);
  if (candidates.length === 0) {
    return enqueueReceipt(
      input,
      deps,
      messages["cmd_download_no_model"] ?? "没有可用的下载子代理模型（请检查 config/models.json）。",
    );
  }

  const bundle = loadAgentBundle(deps.agentsRoot ?? AGENTS_ROOT, "download");
  const instruction = input.command.instruction || DEFAULT_AUTO_DOWNLOAD_INSTRUCTION;

  const result = await runDownloadSubagent({
    instruction,
    expandedSourceText: expanded.expandedSourceText,
    detectedLinks: expanded.detectedLinks,
    sourceTruncated: expanded.truncated,
    aria2,
    downloadDir: deps.downloadDir?.(),
    aria2Secret: qbCfg?.password ?? aria2Cfg?.secret,
    systemPrompt: bundle.systemPrompt,
    specs: bundle.tools,
    models: deps.models,
    circuit: deps.modelCircuit,
    candidates,
    signal: input.signal ?? new AbortController().signal,
    verifyDirectUrl: deps.verifyDirectUrl,
  });

  if (result.outcome.usage.length > 0) {
    deps.recordUsage?.(input.msg.chatKey, result.outcome.usage, "subagent:download:cmd");
  }
  if (input.signal?.aborted) return "[download-aborted]";

  if (result.failure) {
    const template = messages["cmd_download_failed"] ?? "下载指令执行失败：{{reason}}";
    return enqueueReceipt(input, deps, renderTemplate(template, { reason: result.failure }));
  }

  if (!result.replyText) {
    return enqueueReceipt(input, deps, messages["cmd_download_empty"] ?? "下载子代理没有返回有效内容。");
  }

  return enqueueReceipt(input, deps, result.replyText);
}

export async function dispatchDownloadCommand(opts: {
  readonly msg: ChannelMessage;
  readonly command: ParsedDownloadCommand;
  readonly inFlight: Set<string>;
  readonly host?: DownloadHostDeps;
  readonly run?: typeof runDownloadCommand;
  readonly conversationFor: (chatKey: string) => Promise<Conversation>;
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<string | null> {
  if (!opts.host) return null;
  if (opts.signal?.aborted) return "[download-aborted]";
  const acquired = tryAcquireDownloadLock(opts.msg.chatKey, opts.inFlight);
  try {
    const conv = await opts.conversationFor(opts.msg.chatKey);
    const input: DownloadCommandInput = { msg: opts.msg, conv, command: opts.command, signal: opts.signal };
    if (!acquired) return await replyDownloadBusy(input, { getFish: opts.getFish, drainLoop: opts.drainLoop });
    return await (opts.run ?? runDownloadCommand)(input, {
      ...opts.host,
      getFish: opts.getFish,
      drainLoop: opts.drainLoop,
    });
  } finally {
    if (acquired) releaseDownloadLock(opts.msg.chatKey, opts.inFlight);
  }
}
