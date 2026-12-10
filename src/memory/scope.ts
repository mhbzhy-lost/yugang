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

/** 一轮的在场人物与正文：speakers 顺序就是注入优先级；semanticText 可选，供语义向量补位聚焦锚点、防群聊水话稀释。 */
export interface RoundScope {
  speakers: { subject: string; name: string }[];
  text: string;
  semanticText?: string;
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

/** ChatsDoc 映射键（chatKey 或 chatKey#人格）→ 原始 chatKey（剥 #人格 后缀）。 */
export function baseChatKeyOf(mappingKey: string): string {
  const mark = mappingKey.lastIndexOf("#");
  return mark > 0 ? mappingKey.slice(0, mark) : mappingKey;
}

/** 召回查询文本保留的尾部码点上限（低于 embed.ts 的 1000 码点上限，确保最新发言不被截掉）。 */
export const MEMORY_RECALL_QUERY_TAIL_CHARS = 800;
/** 语义向量查询聚焦上限：比全量规则文本更短更聚焦，防止群聊闲聊与长引用拉平语义相似度。 */
export const MEMORY_SEMANTIC_QUERY_MAX_CHARS = 300;
const MEMORY_SEMANTIC_PRIMARY_MIN_CHARS = 12;
const MEMORY_SEMANTIC_PART_MAX_CHARS = 220;

const LOW_SIGNAL_FILLERS = new Set([
  "哈哈", "呵呵", "嘻嘻", "嘿嘿", "确实", "好耶", "收到", "明白", "好的", "可以",
  "没事", "牛逼", "牛批", "厉害", "离谱", "绷不住", "难绷", "笑死", "卧槽", "我靠",
  "草", "典", "麻了", "行吧", "好吧", "嗯嗯", "哦哦", "啊啊", "呜呜", "来了",
  "ok", "okay", "nb", "lol", "lmao", "gg", "nice", "yes", "no", "thx", "thanks",
]);

function sliceCodepoints(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** 剥除群消息中的图片/视频等媒体占位标记，避免噪声污染语义查询文本。 */
export function stripMediaMarkersForRecall(text: string): string {
  return text
    .replace(/\[(?:图片|动图|视频)\s+[^\]]+\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 判定单段文本是否属于低信号群聊水话（纯标点/emoji、单字、同字重复如「哈哈哈」「6666」、
 * 短纯数字如「666」「233」、或常见纯感叹词）。仅用于语义向量查询过滤，不影响规则匹配。
 */
export function isLowSignalRecallLine(text: string): boolean {
  const cleaned = stripMediaMarkersForRecall(text).normalize("NFKC").toLowerCase();
  const core = cleaned.replace(/[^\p{Script=Han}a-z0-9]/gu, "");
  const chars = [...core];
  if (chars.length < 2) return true;
  if (new Set(chars).size === 1) return true;
  if (/^\d{1,4}$/.test(core)) return true;
  if (LOW_SIGNAL_FILLERS.has(core)) return true;
  return false;
}

/**
 * 构造聚焦的语义向量查询文本：
 * - 过滤低信号水话，优先保留 primary（如锚点消息 + 直接引用），单段上限防长引用淹没锚点；
 * - 仅当 primary 有效码点不足 MEMORY_SEMANTIC_PRIMARY_MIN_CHARS 时，按从新到旧补充 context 非水话片段；
 * - 全部过滤为空时返回 ""（使 recall.ts 跳过无意义的 embedding 请求）。
 */
export function buildSemanticRecallQuery(
  primary: readonly (string | undefined)[],
  context: readonly (string | undefined)[] = [],
): string {
  const out: string[] = [];
  const seen = new Set<string>();
  let usedChars = 0;

  const tryPush = (raw: string | undefined): boolean => {
    if (!raw) return false;
    const cleaned = stripMediaMarkersForRecall(raw);
    if (!cleaned || isLowSignalRecallLine(cleaned)) return false;
    const clipped = sliceCodepoints(cleaned, MEMORY_SEMANTIC_PART_MAX_CHARS);
    const dedupeKey = clipped.normalize("NFKC").toLowerCase();
    if (seen.has(dedupeKey)) return false;
    const sep = out.length > 0 ? 1 : 0;
    const remaining = MEMORY_SEMANTIC_QUERY_MAX_CHARS - usedChars - sep;
    if (remaining < 2) return false;
    const finalPart = sliceCodepoints(clipped, remaining);
    out.push(finalPart);
    seen.add(dedupeKey);
    usedChars += sep + [...finalPart].length;
    return true;
  };

  for (const part of primary) {
    tryPush(part);
    if (usedChars >= MEMORY_SEMANTIC_QUERY_MAX_CHARS) break;
  }

  if (usedChars < MEMORY_SEMANTIC_PRIMARY_MIN_CHARS && context.length > 0) {
    for (let i = context.length - 1; i >= 0; i--) {
      tryPush(context[i]);
      if (usedChars >= MEMORY_SEMANTIC_QUERY_MAX_CHARS) break;
    }
  }

  return out.join("\n");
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

/** 为自由拍（ambient shard）构造 RoundScope：倒序去重取最多 5 名发言者 + 尾部清洗查询文本 + 聚焦语义查询。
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
  return {
    speakers,
    text: buildRecallQueryText(parts),
    semanticText: buildSemanticRecallQuery(parts.slice(-6).reverse()),
  };
}
