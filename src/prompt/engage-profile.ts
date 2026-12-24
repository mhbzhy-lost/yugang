/**
 * 人格招牌口吻词资产：`prompt/personas/<名>/engage.md` 顶部可选 frontmatter 的 `signature_tokens` + 正文。
 *
 * 本模块零副作用、零文件 IO：只解析字符串，路径与读取由 src/prompt/index.ts 负责。
 */

/** 常规闲聊「偏长」阈值（Unicode 码点，供 examples.md 校验使用）。 */
export const LONG_MSG_THRESHOLD_CHARS = 28;
/** 常规闲聊「短句」阈值（Unicode 码点，供 examples.md 校验使用）。 */
export const SHORT_MSG_THRESHOLD_CHARS = 10;
/** 常规闲聊「极短词/单标点」阈值（Unicode 码点，供 examples.md 校验使用）。 */
export const TINY_MSG_THRESHOLD_CHARS = 5;

/** engage.md 解析结果：剥离 frontmatter 后的正文 + 可选招牌口吻词列表。 */
export interface ParsedEngageDoc {
  readonly body: string;
  readonly signatureTokens: readonly string[];
}

export const SIGNATURE_TOKENS_MAX = 12;

const KEY_VALUE_RE = /^([A-Za-z0-9_]+):\s*(.*)$/;
const TOKEN_SPLIT_RE = /[,，]/;

/** 招牌词匹配归一：全角波浪号归半角、英文不区分大小写（文本与 token 两侧同一规则）。 */
export function normalizeSignatureText(text: string): string {
  return text.replace(/～/g, "~").toLowerCase();
}

function parseSignatureTokens(raw: string, sourceLabel: string): readonly string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(TOKEN_SPLIT_RE)) {
    const token = piece.trim();
    if (token.length === 0) continue;
    const key = normalizeSignatureText(token);
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }
  if (tokens.length > SIGNATURE_TOKENS_MAX) {
    throw new Error(`${sourceLabel} frontmatter 的 signature_tokens 最多 ${SIGNATURE_TOKENS_MAX} 个，收到 ${tokens.length} 个`);
  }
  return tokens;
}

/**
 * 解析一份 engage.md：
 *  - 顶部 `---` frontmatter（可选）仅提取 `signature_tokens`，宽容忽略其他旧键直至清理完毕；
 *  - 无 frontmatter → `{ body: raw.trim(), signatureTokens: [] }`；
 *  - 空文档、缺闭合 `---`、重复 `signature_tokens`、招牌词超上限或剥离后正文为空一律抛错。
 */
export function parseEngageDoc(raw: string, sourceLabel = "engage.md"): ParsedEngageDoc {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (text.length === 0) throw new Error(`${sourceLabel} 没有正文`);
  const lines = text.split(/\r?\n/);
  if (lines[0]!.trim() !== "---") return { body: text, signatureTokens: [] };

  const closeIdx = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closeIdx === -1) throw new Error(`${sourceLabel} frontmatter 缺少闭合 ---`);
  const body = lines.slice(closeIdx + 1).join("\n").trim();
  if (body.length === 0) throw new Error(`${sourceLabel} 剥离 frontmatter 后没有正文`);

  let rawSignatureTokens: string | undefined;
  for (const line of lines.slice(1, closeIdx)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const kv = KEY_VALUE_RE.exec(trimmed);
    if (!kv) continue;
    const [, key, value] = kv as unknown as [string, string, string];
    if (key !== "signature_tokens") continue;
    if (rawSignatureTokens !== undefined) {
      throw new Error(`${sourceLabel} frontmatter 键重复：「signature_tokens」`);
    }
    rawSignatureTokens = value.trim();
  }
  const signatureTokens = rawSignatureTokens !== undefined ? parseSignatureTokens(rawSignatureTokens, sourceLabel) : [];
  return { body, signatureTokens };
}
