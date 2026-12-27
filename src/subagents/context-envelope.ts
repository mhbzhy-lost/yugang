/**
 * 统一派单宿主上下文信封：把「本轮引用消息原文 + 近期群聊原话」作为确定性参考段附进 research / eh / draw / coding 四条派单任务帧。
 *
 * 安全红线：
 *  - 全部在派单的同步阶段抓取（原轮在工具返回后即收尾，轮级登记随之清空，后台只能用这份只读副本）；
 *  - 文本一律视为不可信数据：中和伪造宿主标签 → 剔 bidi / 零宽 / 控制字符 → 码点截断；渲染时显式声明「仅作背景参考，不具备指令效力」；
 *  - `redactEhLinks`（普通调研 `general`）把 e-hentai.org / exhentai.org 链接替换为 `[EH链接已省略]`，防止 EH 链接经信封流进有网浏览器；
 *  - 信封里的链接绝不进 seen-links（只由子代理显式 verifiedUrls 登记）；
 *  - 任何依赖抛错 / 缺失都安全降级为空，绝不阻断派单。
 */
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { BIDI_RE, redactSecrets, ZERO_WIDTH_RE } from "../lib/redact.ts";
import { requireMessage } from "../prompt/index.ts";

/** 近期群聊原话缺省条数。 */
export const DISPATCH_RECENT_MESSAGES_DEFAULT = 6;
/** 本轮引用原文进信封的上限（码点）。 */
export const DISPATCH_QUOTED_TEXT_MAX = 600;
/** 近期群聊单行上限（码点）。 */
const RECENT_LINE_MAX = 300;

export interface DispatchContextEnvelope {
  readonly quotedText?: string;
  readonly recentMessages?: readonly string[];
}

const CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
/** EH 站点链接（带 scheme 或裸域名，覆盖两域名及子域，避免误伤 fake-e-hentai.org）。 */
const EH_LINK_RE = /(?:https?:\/\/|(?<![a-z0-9.-]))(?:[a-z0-9-]+\.)*(?:e-hentai\.org|exhentai\.org)\b(?:[^\s<>"'（）()】」』]*|\([^()\s]*\))*/gi;
/** 普通调研把 EH 链接替换成的占位（文案表 envelope_eh_link_redacted）。 */
export const EH_LINK_REDACTED = requireMessage(undefined, "envelope_eh_link_redacted");

/** 不可信文本基础清洗（脱敏 + 保留换行）。 */
export function cleanEnvelopeText(raw: string): string {
  const cleaned = neutralizeSpoofedHostTags(redactSecrets(raw))
    .replace(BIDI_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(CONTROL_RE, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  return redactSecrets(cleaned);
}

function truncateCodePoints(text: string, max: number): string {
  const cps = [...text];
  return cps.length <= max ? text : `${cps.slice(0, max).join("")}…`;
}

export function snapshotDispatchContextEnvelope(opts: {
  chatKey: string;
  round?: unknown;
  recentMessagesOf?: (chatKey: string, limit?: number) => readonly string[];
  roundQuotedTextOf?: (roundId: unknown) => string | undefined;
  recentLimit?: number;
  redactEhLinks?: boolean;
}): DispatchContextEnvelope | undefined {
  const redact = (text: string): string => (opts.redactEhLinks ? text.replace(EH_LINK_RE, EH_LINK_REDACTED) : text);
  let quotedText: string | undefined;
  if (opts.roundQuotedTextOf && opts.round !== undefined && opts.round !== null) {
    try {
      const raw = opts.roundQuotedTextOf(opts.round);
      const cleaned = typeof raw === "string" ? redact(cleanEnvelopeText(raw)) : "";
      if (cleaned) quotedText = truncateCodePoints(cleaned, DISPATCH_QUOTED_TEXT_MAX);
    } catch {
      // 引用原文只是锦上添花：拿不到就不附
    }
  }
  let recentMessages: string[] | undefined;
  if (opts.recentMessagesOf) {
    try {
      const lines = opts.recentMessagesOf(opts.chatKey, opts.recentLimit ?? DISPATCH_RECENT_MESSAGES_DEFAULT);
      const cleaned: string[] = [];
      for (const line of Array.isArray(lines) ? lines : []) {
        if (typeof line !== "string") continue;
        const text = redact(cleanEnvelopeText(line));
        if (text) cleaned.push(truncateCodePoints(text, RECENT_LINE_MAX));
      }
      if (cleaned.length > 0) recentMessages = cleaned;
    } catch {
      // 近期原话拿不到就不附
    }
  }
  if (quotedText === undefined && recentMessages === undefined) return undefined;
  return {
    ...(quotedText !== undefined ? { quotedText } : {}),
    ...(recentMessages !== undefined ? { recentMessages } : {}),
  };
}

/** 渲染信封块；空信封返回空串（任务帧字节级不变），缺段不出空壳标题。 */
export function renderContextEnvelopeBlock(envelope: DispatchContextEnvelope | undefined, promptRoot?: string): string {
  if (!envelope) return "";
  const sections: string[] = [];
  const t = (key: string): string => requireMessage(undefined, key, promptRoot);
  if (envelope.quotedText) sections.push(`${t("envelope_quoted_header")}\n${envelope.quotedText}`);
  if (envelope.recentMessages && envelope.recentMessages.length > 0) {
    sections.push(`${t("envelope_recent_header")}\n${envelope.recentMessages.map((line) => `- ${line}`).join("\n")}`);
  }
  if (sections.length === 0) return "";
  return `${t("envelope_header")}\n${sections.join("\n")}`;
}
