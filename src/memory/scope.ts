/**
 * 记忆的轮内作用域与 key 派生。
 *
 * 长期记忆冷热分层（2026-12-03）：头部稳定块由会话级快照 MemorySnapshotDoc 承载、整页冻结；
 * 轮内动态召回由宿主每轮构造 RoundScope（在场人物 + 本轮正文）经 fish.recallMemoryHint 现算，
 * 不再有跨层传递的内存 scope 队列。
 *
 * 记忆按人格隔离：memoryKeyOf 把人格名（或 chatKey#人格 形式的 mapKey）
 * 规范化成 memory doc key（=人格名，默认人格为「默认」）。一个人格在所有
 * 会话（各群、私聊）共享同一份记忆，不同人格互不可见。
 */
import { formatSubjectId, type PlatformId } from "../channel/address.ts";

/** 默认人格的 memory doc key（没有人格后缀的会话都用它）。 */
export const DEFAULT_PERSONA_KEY = "默认";

/** 一轮的在场人物与正文：speakers 顺序就是注入优先级。 */
export interface RoundScope {
  speakers: { subject: string; name: string }[];
  text: string;
}

/**
 * 人格名（或 chatKey#人格 形式的 mapKey）→ memory doc key。
 * mapKey 无 #人格 后缀 = 默认人格；裸人格名原样返回（人格名本身不含 #）。
 * 这是 key 派生的唯一实现：section、压缩器和脚本都调它，谁也不许自己写一份。
 */
export function memoryKeyOf(input: string): string {
  const hash = input.lastIndexOf("#");
  if (hash >= 0) return input.slice(hash + 1) || DEFAULT_PERSONA_KEY;
  // 无 #：形如 chatKey（scheme:… 前缀）的输入是默认人格的 mapKey；否则视为裸人格名
  if (/^[a-z][a-z0-9]*:/i.test(input)) return DEFAULT_PERSONA_KEY;
  return input;
}

/** 私有层 memory doc key：人格名@chatKey——仅该人格在来源会话可见的私有记忆。 */
export function privateMemoryKeyOf(persona: string, chatKey: string): string {
  return `${persona}@${chatKey}`;
}

/** 召回查询文本保留的尾部码点上限（低于 embed.ts 的 1000 码点上限，确保最新发言不被截掉）。 */
export const MEMORY_RECALL_QUERY_TAIL_CHARS = 800;

/** 剥除群消息中的图片/视频等媒体占位标记，避免噪声污染语义查询文本。 */
export function stripMediaMarkersForRecall(text: string): string {
  return text
    .replace(/\[(?:图片|动图|视频)\s+[^\]]+\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 将多段消息/引用拼装为召回查询文本，并保留尾部最近 MEMORY_RECALL_QUERY_TAIL_CHARS 码点。 */
export function buildRecallQueryText(parts: readonly (string | undefined)[]): string {
  const joined = parts
    .map((part) => (part ? stripMediaMarkersForRecall(part) : ""))
    .filter((part) => part.length > 0)
    .join("\n");
  if (joined.length <= MEMORY_RECALL_QUERY_TAIL_CHARS) return joined;
  const codepoints = [...joined];
  if (codepoints.length <= MEMORY_RECALL_QUERY_TAIL_CHARS) return joined;
  return codepoints.slice(-MEMORY_RECALL_QUERY_TAIL_CHARS).join("");
}

/** 为自由拍（ambient shard）构造 RoundScope：倒序去重取最多 5 名发言者 + 尾部清洗查询文本。
 *  主体 id 按会话平台派生（`qq:<号>` / `wechat:<id>`，formatSubjectId）；缺省 qq 兼容既有调用。 */
export function buildShardRecallScope(
  items: readonly { userId: string | number; nickname: string; text: string; quoted?: { text?: string } }[],
  cleanText: (raw: string) => string,
  platform: PlatformId = "qq",
): RoundScope {
  const speakers: { subject: string; name: string }[] = [];
  const seen = new Set<string>();
  for (let i = items.length - 1; i >= 0 && speakers.length < 5; i--) {
    const item = items[i]!;
    const subject = formatSubjectId(platform, item.userId);
    if (seen.has(subject)) continue;
    seen.add(subject);
    speakers.push({ subject, name: item.nickname });
  }
  const parts: (string | undefined)[] = [];
  for (const item of items) {
    parts.push(cleanText(item.text));
    if (item.quoted?.text) parts.push(cleanText(item.quoted.text));
  }
  return { speakers, text: buildRecallQueryText(parts) };
}
