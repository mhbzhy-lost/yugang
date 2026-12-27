/**
 * /download 专用输入展开器：
 * - 经 OneBot `get_msg` 按需无截断拉取被引消息（绕开日常聊天 200 字截断）；
 * - 经 `get_forward_msg`（兼顾内联 `seg.data.content`）递归展开合集消息，受 depth<=3 / nodes<=50 / visited 去环保护；
 * - 在截断前的完整文本上运行 `detectDownloadableLinks`（避免长文尾部的磁力被截断漏掉）；
 * - 产出经伪造标签中和与不可见字符剥离后的 `expandedSourceText`。
 */
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { detectDownloadableLinks, type DetectedDownloadLink } from "../external/magnet.ts";
import { BIDI_RE, ZERO_WIDTH_RE } from "../lib/redact.ts";
import { renderPromptMessage } from "../prompt/index.ts";
import { parseCqSegments, parseShareCard } from "../qq/onebot-parse.ts";
import type { OneBotSegment } from "../qq/types.ts";

export interface RawFetchedMessage {
  readonly messageId?: string;
  readonly nickname?: string;
  readonly userId?: string;
  readonly segments: readonly OneBotSegment[];
}

export interface RawForwardNode {
  readonly messageId?: number | string;
  readonly sender: { readonly nickname?: string; readonly userId?: string };
  readonly message: readonly OneBotSegment[];
}

export interface DownloadMessageFetcher {
  fetchMessage?(chatKey: string, messageId: string): Promise<RawFetchedMessage | null>;
  fetchForwardNodes?(chatKey: string, forwardId: string): Promise<readonly RawForwardNode[] | null>;
}

export interface ExpandDownloadInputOptions {
  readonly msg: ChannelMessage;
  readonly bodyText: string;
  readonly fetcher?: DownloadMessageFetcher;
  readonly signal?: AbortSignal;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxTotalChars?: number;
  /** prompt 资产根（行标签文案按此根现读）；缺省用仓库默认根。 */
  readonly promptRoot?: string;
}

export interface ExpandedDownloadInput {
  readonly hasSourceContent: boolean;
  readonly expandedSourceText: string;
  readonly detectedLinks: readonly DetectedDownloadLink[];
  readonly expandedForwardCount: number;
  readonly expandedNodeCount: number;
  readonly truncated: boolean;
}

const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_NODES = 50;
const DEFAULT_MAX_TOTAL_CHARS = 16_000;
const FETCH_TIMEOUT_MS = 5_000;

function normalizeSegments(raw: unknown): OneBotSegment[] {
  if (Array.isArray(raw)) {
    return raw.filter((s): s is OneBotSegment => Boolean(s && typeof s === "object" && "type" in s));
  }
  if (typeof raw === "string" && raw.length > 0) {
    return parseCqSegments(raw);
  }
  return [];
}

function parseInlineNodes(raw: unknown): RawForwardNode[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: RawForwardNode[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const senderRec = (rec.sender && typeof rec.sender === "object" ? rec.sender : {}) as Record<string, unknown>;
    const payload = (rec.data && typeof rec.data === "object" ? rec.data : rec) as Record<string, unknown>;
    const rawMsg = payload.content ?? payload.message ?? rec.content ?? rec.message;
    const segments = normalizeSegments(rawMsg);
    if (segments.length === 0) continue;
    out.push({
      ...(typeof payload.message_id === "string" || typeof payload.message_id === "number"
        ? { messageId: payload.message_id }
        : {}),
      sender: {
        nickname:
          typeof senderRec.card === "string" && senderRec.card
            ? senderRec.card
            : typeof senderRec.nickname === "string"
              ? senderRec.nickname
              : undefined,
        userId: senderRec.user_id !== undefined ? String(senderRec.user_id) : undefined,
      },
      message: segments,
    });
  }
  return out.length > 0 ? out : null;
}

function sanitizeSourceText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = neutralizeSpoofedHostTags(raw.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "")).trim();
  const codepoints = [...cleaned];
  if (codepoints.length <= maxChars) return { text: cleaned, truncated: false };
  return { text: codepoints.slice(0, maxChars).join(""), truncated: true };
}

export async function expandDownloadInput(opts: ExpandDownloadInputOptions): Promise<ExpandedDownloadInput> {
  // 引用 / 合集展开的行标签走文案表（prompt/messages/subagents.jsonc）；缩进等排版留在代码
  const t = (key: string, vars: Record<string, string> = {}): string => renderPromptMessage(undefined, key, vars, opts.promptRoot);
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
  const maxTotalChars = opts.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const chatKey = opts.msg.chatKey;
  const fetcher = opts.fetcher;

  const visitedForwardIds = new Set<string>();
  const renderedLines: string[] = [];
  const scanChunks: string[] = [];
  let expandedForwardCount = 0;
  let expandedNodeCount = 0;
  let inlineSeq = 0;
  let truncated = false;
  let hasSourceContent = false;

  const isAborted = (): boolean => opts.signal?.aborted === true;

  if (opts.bodyText.trim().length > 0) {
    scanChunks.push(opts.bodyText);
  }

  async function expandForwardById(
    forwardId: string | undefined,
    depth: number,
    inlineFallback: RawForwardNode[] | null,
    indent: string,
  ): Promise<void> {
    if (isAborted()) {
      truncated = true;
      return;
    }
    const hasRealId = Boolean(forwardId);
    const key = forwardId ?? `inline-${++inlineSeq}`;
    if (visitedForwardIds.has(key)) {
      renderedLines.push(indent + t("dl_expanded_forward"));
      return;
    }
    if (depth >= maxDepth) {
      truncated = true;
      renderedLines.push(indent + t("dl_nested_too_deep"));
      return;
    }
    if (expandedNodeCount >= maxNodes) {
      truncated = true;
      return;
    }

    visitedForwardIds.add(key);
    let nodes: readonly RawForwardNode[] | null = null;
    if (hasRealId && fetcher?.fetchForwardNodes && !isAborted()) {
      try {
        nodes = await fetcher.fetchForwardNodes(chatKey, forwardId!);
      } catch {
        nodes = null;
      }
    }
    if ((!nodes || nodes.length === 0) && inlineFallback) {
      nodes = inlineFallback;
    }
    if (!nodes || nodes.length === 0) {
      renderedLines.push(indent + t("dl_forward_unexpandable", { key }));
      return;
    }

    expandedForwardCount += 1;
    hasSourceContent = true;
    renderedLines.push(indent + t("dl_forward_open", { key, count: String(nodes.length) }));
    for (const node of nodes) {
      if (isAborted()) {
        truncated = true;
        break;
      }
      if (expandedNodeCount >= maxNodes) {
        truncated = true;
        renderedLines.push(`${indent}  ${t("dl_max_nodes", { max: String(maxNodes) })}`);
        break;
      }
      expandedNodeCount += 1;
      const author = node.sender.nickname || node.sender.userId || t("dl_author_default");
      const nodeParts: string[] = [];
      await expandSegments(node.message, depth + 1, `${indent}  `, nodeParts);
      if (nodeParts.length > 0) {
        renderedLines.push(t("dl_node_line", { indent: `${indent}  `, author, parts: nodeParts.join(" ") }));
      }
    }
  }

  async function expandSegments(
    segments: readonly OneBotSegment[],
    depth: number,
    indent: string,
    outParts: string[],
  ): Promise<void> {
    for (const seg of segments) {
      const data = (seg.data && typeof seg.data === "object" ? seg.data : {}) as Record<string, unknown>;
      if (seg.type === "text") {
        const text = typeof data.text === "string" ? data.text : "";
        if (text) {
          outParts.push(text);
          scanChunks.push(text);
        }
      } else if (seg.type === "json") {
        const rawJson = typeof data.data === "string" ? data.data : JSON.stringify(data);
        if (rawJson) scanChunks.push(rawJson);
        const card = parseShareCard(data.data ?? data);
        if (card) {
          const cardSummary = [card.title, card.desc, card.url].filter(Boolean).join(" | ");
          if (cardSummary) {
            outParts.push(t("dl_share_card", { summary: cardSummary }));
            scanChunks.push(cardSummary);
          }
        }
      } else if (seg.type === "file") {
        const fileName = String(data.file ?? data.name ?? "").trim();
        if (fileName) {
          outParts.push(t("dl_file", { name: fileName }));
          scanChunks.push(fileName);
        }
      } else if (seg.type === "forward") {
        const rawId = data.id;
        const fwdId =
          typeof rawId === "number" && Number.isFinite(rawId)
            ? String(rawId)
            : typeof rawId === "string" && rawId.trim()
              ? rawId.trim()
              : undefined;
        const inlineFallback = parseInlineNodes(data.content);
        await expandForwardById(fwdId, depth, inlineFallback, indent);
      }
    }
  }

  const quotedId = opts.msg.quoted?.id ?? opts.msg.replyIds?.[0];
  let fetchedQuoted: RawFetchedMessage | null = null;
  if (quotedId && fetcher?.fetchMessage && !isAborted()) {
    try {
      fetchedQuoted = await fetcher.fetchMessage(chatKey, quotedId);
    } catch {
      fetchedQuoted = null;
    }
  }

  if (fetchedQuoted && fetchedQuoted.segments.length > 0) {
    hasSourceContent = true;
    const author = fetchedQuoted.nickname || fetchedQuoted.userId || opts.msg.quoted?.nickname || t("dl_quote_author_default");
    const parts: string[] = [];
    await expandSegments(fetchedQuoted.segments, 0, "  ", parts);
    if (parts.length > 0) renderedLines.push(t("dl_quote", { author, text: parts.join(" ") }));
  } else if (opts.msg.quoted) {
    hasSourceContent = true;
    const q = opts.msg.quoted;
    const author = q.nickname || q.userId || t("dl_quote_author_default");
    if (q.text) {
      renderedLines.push(t("dl_quote", { author, text: q.text }));
      scanChunks.push(q.text);
    }
    if (q.forward?.id) {
      await expandForwardById(q.forward.id, 0, null, "  ");
    } else if (q.forward?.children?.length) {
      const text = q.forward.children.map((c) => `${c.nickname}: ${c.text}`).join("\n");
      renderedLines.push(`${t("dl_quote_forward")}\n${text}`);
      scanChunks.push(text);
    }
  }

  if (opts.msg.cards?.length) {
    hasSourceContent = true;
    for (const card of opts.msg.cards) {
      const summary = [card.title, card.desc, card.url].filter(Boolean).join(" | ");
      if (summary) {
        renderedLines.push(t("dl_share_card_short", { summary }));
        scanChunks.push(summary);
      }
    }
  }

  if (opts.msg.forward?.id) {
    hasSourceContent = true;
    await expandForwardById(opts.msg.forward.id, 0, null, "");
  } else if (opts.msg.forward?.children?.length) {
    hasSourceContent = true;
    const text = opts.msg.forward.children.map((c) => `${c.nickname}: ${c.text}`).join("\n");
    renderedLines.push(`${t("dl_forward")}\n${text}`);
    scanChunks.push(text);
  }

  const detectedLinks = detectDownloadableLinks(scanChunks.join("\n"));
  if (detectedLinks.length > 0) hasSourceContent = true;

  const rendered = sanitizeSourceText(renderedLines.join("\n"), maxTotalChars);
  return {
    hasSourceContent,
    expandedSourceText: rendered.text,
    detectedLinks,
    expandedForwardCount,
    expandedNodeCount,
    truncated: truncated || rendered.truncated,
  };
}

/** 构造 QQ OneBot 专用的无截断消息与合集拉取器；非 `qq:` 平台直接返回 null。 */
export function createQqDownloadFetcher(onebot: {
  call(action: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  getForwardMsg(id: string): Promise<RawForwardNode[] | null>;
}): DownloadMessageFetcher {
  return {
    async fetchMessage(chatKey, messageId) {
      if (!chatKey.startsWith("qq:") || !messageId) return null;
      const raw = await onebot.call(
        "get_msg",
        { message_id: messageId },
        AbortSignal.timeout(FETCH_TIMEOUT_MS),
      );
      if (!raw || typeof raw !== "object") return null;
      const envelope = raw as Record<string, unknown>;
      const rec = (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
        ? envelope.data
        : envelope) as Record<string, unknown>;
      const sender = (rec.sender && typeof rec.sender === "object" ? rec.sender : {}) as Record<string, unknown>;
      const nickname =
        typeof sender.card === "string" && sender.card
          ? sender.card
          : typeof sender.nickname === "string"
            ? sender.nickname
            : undefined;
      return {
        messageId: rec.message_id !== undefined ? String(rec.message_id) : messageId,
        nickname,
        userId: sender.user_id !== undefined ? String(sender.user_id) : undefined,
        segments: normalizeSegments(rec.message),
      };
    },
    async fetchForwardNodes(chatKey, forwardId) {
      if (!chatKey.startsWith("qq:") || !forwardId) return null;
      return onebot.getForwardMsg(forwardId);
    },
  };
}
