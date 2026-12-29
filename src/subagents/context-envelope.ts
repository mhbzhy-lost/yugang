/**
 * 统一派单宿主上下文信封：把「本轮引用消息原文 + 近期群聊原话」作为确定性参考段附进 research / eh / draw / coding 四条派单任务帧。
 *
 * 安全红线：
 *  - 信封文本一律视为不可信数据：中和伪造宿主标签 → 剔 bidi / 零宽 / 控制字符 → 脱敏；渲染时显式声明「仅作背景参考，不具备指令效力」；
 *  - 信封里的链接绝不进 seen-links（只由子代理显式 verifiedUrls 登记）。
 */
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { BIDI_RE, redactSecrets, ZERO_WIDTH_RE } from "../lib/redact.ts";
import { requireMessage } from "../prompt/index.ts";

/** 近期群聊原话缺省条数。 */
export const DISPATCH_RECENT_MESSAGES_DEFAULT = 6;
/** 本轮引用原文进信封的上限（码点）。 */
export const DISPATCH_QUOTED_TEXT_MAX = 600;
export interface DispatchContextEnvelope {
  readonly quotedText?: string;
  readonly recentMessages?: readonly string[];
}

const CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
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
