/**
 * 机械 `/eh` 直通命令（闸前通道，绕开云端主鱼审查）：
 *
 * 权限闸：
 *  - 主人（MASTER_QQ / 各平台主人映射）任意群或私聊可用；
 *  - 非主人仅 `EH_GROUPS` 白名单群可用（缺省空集 = 仅主人可用）；
 *  - 未授权返回 null（由路由器保持静默、不调 scrubRecentMessage）；
 *  - 命中且放行后，路由器在任何 await 前同步 scrubRecentMessage，避免敏感描述泄入云端主鱼。
 *
 * 出口与安全：
 *  - 全程直调本地 `runEhSubagent`，不经过主鱼会话 / gate；
 *  - 所有回执与封面图经 `fish.enqueue` 入 outbox + `drainLoop()`；
 *  - 直发正文强制经 `filterDirectEhLinks(text, outcome.verifiedUrls)` 剥离任何未核验外链；
 *  - 使用全局唯一 `jobId = cmd-eh-${randomUUID()}` 与含 `chatKey` 的幂等键防跨群同 messageId 碰撞；
 *  - 同群 per-chat 单飞锁，并发第二条拒绝回 `cmd_eh_busy`；
 *  - 用量经 `recordUsage(chatKey, usage, "subagent:eh:cmd")` 记账。
 */
import { randomUUID } from "node:crypto";
import type { Conversation } from "@earendil-works/pi-durable";
import { AGENTS_ROOT } from "../paths.ts";
import { loadAgentBundle, renderTemplate, type AgentBundle } from "../prompt/index.ts";
import { isMasterUserOn, type MasterMap, type PlatformId } from "../channel/address.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { normalizeSeenUrl } from "../egress/seen-links.ts";
import { stripSubagentSummaryWrapper } from "../external/sanitize.ts";
import { BIDI_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import { cleanUpstreamText } from "../media/draw-remote/redact.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { Fish } from "../harness.ts";
import type { EhHttpFetch } from "../tools/eh_browse/eh-http.ts";
import { EH_DISPATCH_TASK_MAX, canonicalEhUrl } from "../subagents/eh/dispatch-tool.ts";
import {
  EH_MEDIA_FOOTER,
  runEhSubagent,
  type EhSubagentInput,
  type EhSubagentResult,
} from "../subagents/eh/index.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";

const COMMAND_RE = /^\/eh(?=$|[\s\u3000])/i;
const DEFAULT_URL_TASK = "查看这个画廊的详情、评分、标签并下载封面";
const DIRECT_TEXT_MAX = 1200;
const DIRECT_MEDIA_MAX = 3;
const URL_TOKEN_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;

export type ParsedEhCommand =
  | { readonly task: string; readonly url?: string }
  | { readonly usage: true }
  | { readonly tooLong: true };

/** 解析 `/eh` 指令；非 `/eh` 或前缀碰撞（如 `/eh2`）返回 null。 */
export function parseEhCommand(text: string): ParsedEhCommand | null {
  const match = COMMAND_RE.exec(text);
  if (!match) return null;
  const body = text.slice(match[0].length).trim();
  if (body.length === 0) return { usage: true };

  const spaceIdx = body.search(/[\s\u3000]/);
  const firstToken = spaceIdx < 0 ? body : body.slice(0, spaceIdx);
  const rest = spaceIdx < 0 ? "" : body.slice(spaceIdx).trim();
  const parsedUrl = canonicalEhUrl(firstToken);
  if (parsedUrl !== undefined) {
    const task = rest || DEFAULT_URL_TASK;
    if (task.length > EH_DISPATCH_TASK_MAX) return { tooLong: true };
    return { task, url: parsedUrl };
  }
  if (body.length > EH_DISPATCH_TASK_MAX) return { tooLong: true };
  return { task: body };
}

/** 权限闸：平台严格主人校验，或非主人在 EH_GROUPS 白名单群内。 */
export function ehCommandAllowed(
  userId: string | number,
  groupId: string | number | undefined,
  master: string | MasterMap,
  ehGroups: ReadonlySet<string>,
  platform: PlatformId | undefined,
): boolean {
  if (isMasterUserOn(master, platform, userId)) return true;
  if (groupId === undefined || String(groupId).trim() === "") return false;
  return ehGroups.has(String(groupId));
}

function splitTrailingUrlDelimiters(raw: string): { core: string; trailing: string } {
  let core = raw;
  let trailing = "";
  const countChar = (s: string, ch: string): number => {
    let n = 0;
    for (let i = 0; i < s.length; i += 1) if (s[i] === ch) n += 1;
    return n;
  };
  while (core.length > 0) {
    const last = core[core.length - 1]!;
    const isPunct = last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?";
    const isAngle = last === ">";
    const isUnbalancedParen = last === ")" && countChar(core, ")") > countChar(core, "(");
    const isUnbalancedBracket = last === "]" && countChar(core, "]") > countChar(core, "[");
    if (!isPunct && !isAngle && !isUnbalancedParen && !isUnbalancedBracket) break;
    trailing = last + trailing;
    core = core.slice(0, -1);
  }
  return { core, trailing };
}

/**
 * 直发正文外链白名单过滤：复用 seen-links 的 scheme 归一化规则，
 * 保留 `verifiedUrls` 中的核验链接（剥离末尾多余标点与未配对闭合括号后再校验，
 * 避免误删 `[画廊](https://...)` 与 `(https://...)`），剥离一切未核验 `http(s)://` 外链（大小写不敏感）。
 */
export function filterDirectEhLinks(text: string, verifiedUrls: readonly string[]): string {
  const allowed = new Set(
    verifiedUrls
      .filter((u): u is string => typeof u === "string" && u.length > 0)
      .map((u) => normalizeSeenUrl(u)),
  );
  const replaced = text.replace(URL_TOKEN_RE, (fullMatch) => {
    const { core, trailing } = splitTrailingUrlDelimiters(fullMatch);
    if (allowed.has(normalizeSeenUrl(core))) return fullMatch;
    return trailing;
  });
  return replaced
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanDirectBody(raw: string, verifiedUrls: readonly string[]): string {
  let body = stripSubagentSummaryWrapper(raw);
  const footerIdx = body.indexOf(EH_MEDIA_FOOTER);
  if (footerIdx >= 0) body = body.slice(0, footerIdx);
  body = filterDirectEhLinks(body, verifiedUrls);
  body = redactSecrets(body.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, ""))
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cps = [...body];
  return cps.length <= DIRECT_TEXT_MAX ? body : `${cps.slice(0, DIRECT_TEXT_MAX).join("")}…`;
}

const defaultInFlight = new Set<string>();
const bundleCache = new Map<string, AgentBundle>();

function cachedEhBundle(agentsRoot: string): AgentBundle {
  const existing = bundleCache.get(agentsRoot);
  if (existing) return existing;
  const loaded = loadAgentBundle(agentsRoot, "eh");
  bundleCache.set(agentsRoot, loaded);
  return loaded;
}

export interface EhCommandInput {
  readonly msg: ChannelMessage;
  readonly conv: Conversation;
  readonly command: ParsedEhCommand;
  readonly signal?: AbortSignal;
}

export interface EhCommandDeps {
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
  readonly mediaRoot: string;
  readonly agentsRoot?: string;
  readonly browserEnabled?: () => boolean;
  readonly ehChainOf?: (chatKey: string) => readonly SubagentModelRef[];
  readonly models?: SubagentModels;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly ehFetch?: EhHttpFetch;
  readonly recordUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  readonly runSubagent?: (input: EhSubagentInput) => Promise<EhSubagentResult>;
  readonly inFlight?: Set<string>;
  readonly now?: () => number;
}

/** 执行 `/eh` 闸前直通命令：单飞 → 直调 runEhSubagent → 过滤未核验外链 → outbox 直发文本与封面图。 */
export async function runEhCommand(input: EhCommandInput, deps: EhCommandDeps): Promise<string> {
  const { msg, conv, command, signal } = input;
  if (signal?.aborted) return "[eh-aborted]";

  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const now = deps.now ?? Date.now;
  const runId = randomUUID();
  const jobId = `cmd-eh-${runId}`;
  const outboxKeyBase = `${msg.chatKey}:${msg.messageId ?? runId}`;

  const replyText = async (text: string, key: string): Promise<string> => {
    await fish.enqueue(conv.id, {
      items: [text],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key,
    });
    await deps.drainLoop();
    return text;
  };

  if ("usage" in command) {
    return replyText(messages["cmd_eh_usage"] ?? "用法：/eh <描述>", `cmd-eh-usage:${outboxKeyBase}`);
  }
  if ("tooLong" in command) {
    return replyText(
      renderTemplate(messages["cmd_eh_task_long"] ?? "任务描述超过 {{max}} 字上限", {
        max: String(EH_DISPATCH_TASK_MAX),
      }),
      `cmd-eh-long:${outboxKeyBase}`,
    );
  }
  if (deps.browserEnabled?.() === false) {
    return replyText(messages["cmd_eh_disabled"] ?? "EH 浏览总开关已关闭", `cmd-eh-disabled:${outboxKeyBase}`);
  }
  const candidates = deps.ehChainOf?.(msg.chatKey) ?? [];
  if (!deps.models || candidates.length === 0) {
    return replyText(messages["cmd_eh_no_model"] ?? "未配置 EH 子代理模型", `cmd-eh-nomodel:${outboxKeyBase}`);
  }

  const inFlight = deps.inFlight ?? defaultInFlight;
  if (inFlight.has(msg.chatKey)) {
    // 忙碌回执使用独立 runId 幂等键，绝不占用首任务的 cmd-eh:${outboxKeyBase}
    return replyText(messages["cmd_eh_busy"] ?? "已有 /eh 任务进行中", `cmd-eh-busy:${msg.chatKey}:${runId}`);
  }
  inFlight.add(msg.chatKey);

  try {
    await fish.enqueue(conv.id, {
      items: [messages["cmd_eh_working"] ?? "正在直通 EH 检索…"],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key: `cmd-eh-work:${outboxKeyBase}`,
    });
    await deps.drainLoop();

    const bundle = cachedEhBundle(deps.agentsRoot ?? AGENTS_ROOT);
    const result = await (deps.runSubagent ?? runEhSubagent)({
      conversationId: String(conv.id),
      jobId,
      task: command.task,
      ...(command.url !== undefined ? { url: command.url } : {}),
      signal: signal ?? new AbortController().signal,
      deps: {
        prompts: fish.prompts,
        mediaRoot: deps.mediaRoot,
        ...(deps.browserEnabled ? { browserEnabled: deps.browserEnabled } : {}),
        ...(deps.ehFetch ? { ehFetch: deps.ehFetch } : {}),
        react: () => {},
      },
      systemPrompt: bundle.systemPrompt,
      specs: bundle.tools,
      models: deps.models,
      ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
      candidates,
    });

    if (result.outcome.usage.length > 0) {
      deps.recordUsage?.(msg.chatKey, result.outcome.usage, "subagent:eh:cmd");
    }

    if (signal?.aborted) return "[eh-aborted]";

    if (result.outcome.status !== "ok") {
      const reasonRaw = result.failure ?? result.outcome.error ?? "";
      const safeReason = filterDirectEhLinks(cleanUpstreamText(reasonRaw, [], 300), []) || "未知错误";
      return replyText(
        renderTemplate(messages["cmd_eh_failed"] ?? "EH 检索失败：{{reason}}", { reason: safeReason }),
        `cmd-eh:${outboxKeyBase}`,
      );
    }

    const cleanedText = cleanDirectBody(result.outcome.summary, result.outcome.verifiedUrls);
    const mediaPaths = result.outcome.mediaPaths.slice(0, DIRECT_MEDIA_MAX);
    if (!cleanedText && mediaPaths.length === 0) {
      return replyText(messages["cmd_eh_empty"] ?? "未拿到可发送的结果或图片", `cmd-eh:${outboxKeyBase}`);
    }

    if (cleanedText) {
      await fish.enqueue(conv.id, {
        items: [cleanedText],
        quote: true,
        ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
        quoteForce: true,
        at: now(),
        key: `cmd-eh:${outboxKeyBase}`,
      });
    }
    for (let i = 0; i < mediaPaths.length; i += 1) {
      await fish.enqueue(conv.id, {
        items: [],
        media: mediaPaths[i]!,
        quote: false,
        at: now(),
        key: `cmd-eh-media:${outboxKeyBase}:${i}`,
      });
    }
    await deps.drainLoop();
    return cleanedText || "[eh-media]";
  } finally {
    inFlight.delete(msg.chatKey);
  }
}
