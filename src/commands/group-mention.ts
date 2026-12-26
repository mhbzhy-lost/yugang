/**
 * 群聊机械 `/command` 统一 `@本鱼` 门禁与宽松语法/空格标准化。
 *
 * - QQ 群聊（非微信）：严格要求 `msg.mentionsBot === true`，未 `@本鱼` 返回 `null`（静默忽略）；
 * - 私聊与微信群聊：不做 `@本鱼` 拦截；
 * - 标准化保留 `[图片 ...]` 占位符与多行正文换行：
 *   1. 剥离前置/后置半角与全角空格；
 *   2. 剥离 `@本鱼`（含 `@name(qq)` / `@name` / `@qq`、无空格 `@鱼/cmd`、图片前缀两侧、尾部 `/cmd args @鱼`）；
 *   3. 剥离精确匹配 `msg.quoted.userId` 的前导 `@被引作者`（兼容手机 QQ 引用回复后 `@本鱼`）；
 *   4. 将 `/<命令名>` 后紧随的全角空格规整为半角空格。
 */
import { isGroupChatKey, platformOfChatKey } from "../channel/address.ts";
import type { ChannelMention, ChannelMessage } from "../channel/types.ts";

const LEADING_IMAGES_RE = /^(?:\[图片\s+[^\]]+\][ \t\u3000]*)+/;
const GENERIC_LEADING_BOT_AT_RE = /^@[^\s\u3000@/()]+[ \t\u3000]*(?=(?:\[图片\s+[^\]]+\][ \t\u3000]*)?\/)/;
const CMD_FULLWIDTH_SPACE_RE = /^((?:\[图片\s+[^\]]+\][ \t\u3000]*)*\/[^\s\u3000]+)\u3000+/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBotMentionPatterns(mentions?: readonly ChannelMention[]): string[] {
  const tokens: string[] = [];
  if (!mentions) return tokens;
  for (const m of mentions) {
    if (m.kind !== "bot") continue;
    if (m.name && m.qq) tokens.push(`${escapeRegExp(m.name)}\\(${escapeRegExp(m.qq)}\\)`);
    if (m.name) tokens.push(escapeRegExp(m.name));
    if (m.qq) tokens.push(escapeRegExp(m.qq));
  }
  return tokens;
}

const MENTION_BOUNDARY = "(?:[ \\t\\u3000]+|(?=(?:\\[图片\\s+[^\\]]+\\][ \\t\\u3000]*)?\\/)|$)";

function buildQuotedAuthorPatterns(msg: ChannelMessage): string[] {
  const qid = msg.quoted?.userId?.trim();
  if (!qid) return [];
  const patterns: string[] = [
    `[^\\r\\n@]*?\\(${escapeRegExp(qid)}\\)`,
    escapeRegExp(qid),
  ];
  const firstNonBot = msg.mentions?.find((m) => m.kind !== "bot");
  if (firstNonBot && firstNonBot.qq === qid && firstNonBot.name) {
    patterns.push(escapeRegExp(firstNonBot.name));
  }
  return patterns;
}

function trimEdgeSpaces(s: string): string {
  return s.replace(/^[ \t\u3000]+/, "").replace(/[ \t\u3000]+$/, "");
}

function stripLeadingMentions(text: string, msg: ChannelMessage): string {
  let out = text;
  const isGroup = isGroupChatKey(msg.chatKey);
  const botTokens = buildBotMentionPatterns(msg.mentions);
  const quotedTokens = buildQuotedAuthorPatterns(msg);

  for (let i = 0; i < 4; i += 1) {
    const prev = out;
    out = trimEdgeSpaces(out);

    // 剥离精确匹配被引作者的前导 @（允许名片含空格/斜杠，且必须带词/命令边界防截断）
    if (quotedTokens.length > 0) {
      const qRe = new RegExp(`^@(?:${quotedTokens.join("|")})${MENTION_BOUNDARY}`);
      if (qRe.test(out)) {
        out = out.replace(qRe, "");
        continue;
      }
    }

    // 仅群聊剥离 @本鱼（私聊固定 mentionsBot=true 且无 mentions，避免误把 @types/node 改成 /node）
    if (isGroup && msg.mentionsBot === true && botTokens.length > 0) {
      const bRe = new RegExp(`^@(?:${botTokens.join("|")})${MENTION_BOUNDARY}`);
      if (bRe.test(out)) {
        out = out.replace(bRe, "");
        continue;
      }
    }

    // 群聊无结构化 mentions 时，若 mentionsBot === true，兼容前导 @昵称 紧接 / 或 [图片 ...] /
    if (isGroup && msg.mentionsBot === true && botTokens.length === 0) {
      const next = out.replace(GENERIC_LEADING_BOT_AT_RE, "");
      if (next !== out) {
        out = next;
        continue;
      }
    }

    if (out === prev) break;
  }

  return out;
}

function stripTrailingBotMention(text: string, msg: ChannelMessage): string {
  if (!isGroupChatKey(msg.chatKey) || msg.mentionsBot !== true) return text;
  const botTokens = buildBotMentionPatterns(msg.mentions);
  if (botTokens.length === 0) return text;
  const trailRe = new RegExp(`[ \\t\\u3000]+@(?:${botTokens.join("|")})[ \\t\\u3000]*$`);
  return text.replace(trailRe, "");
}

/**
 * 预处理入站命令消息：
 * - 非微信群聊未 `@本鱼`（`mentionsBot !== true`）返回 `null`；
 * - 其余返回 `text` 经宽松 `@` 与空格规整后的浅拷贝（保留多行换行与 `[图片 ...]` 前缀）。
 */
export function prepareCommandMessage(msg: ChannelMessage): ChannelMessage | null {
  if (isGroupChatKey(msg.chatKey) && platformOfChatKey(msg.chatKey) !== "wechat" && msg.mentionsBot !== true) {
    return null;
  }

  if (typeof msg.text !== "string" || msg.text.length === 0) {
    return msg;
  }

  const leadingImagesMatch = LEADING_IMAGES_RE.exec(msg.text);
  const imagePrefix = leadingImagesMatch ? leadingImagesMatch[0] : "";
  const afterImages = msg.text.slice(imagePrefix.length);

  let body = stripLeadingMentions(afterImages, msg);
  // 若文本是 `@鱼 [图片 ...] /cmd`，剥掉 `@鱼` 后再剥一次 `[图片 ...]` 之间的 `@`
  let prefix = imagePrefix;
  if (!prefix) {
    const innerImgMatch = LEADING_IMAGES_RE.exec(body);
    if (innerImgMatch) {
      prefix = innerImgMatch[0];
      body = stripLeadingMentions(body.slice(prefix.length), msg);
    }
  }

  body = stripTrailingBotMention(body, msg);
  const normalizedPrefix = prefix ? `${trimEdgeSpaces(prefix)} ` : "";
  let normalized = trimEdgeSpaces(`${normalizedPrefix}${body}`);
  normalized = normalized.replace(CMD_FULLWIDTH_SPACE_RE, "$1 ");

  if (normalized === msg.text) return msg;
  return { ...msg, text: normalized };
}
