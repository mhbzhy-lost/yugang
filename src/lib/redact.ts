/**
 * 脱敏与不可见字符底座（共享底座，零第三方依赖）。
 *
 * 三处脱敏规则（model/quota.ts、draw-remote/redact.ts、slang/embed.ts）与五处不可见字符正则的唯一事实源：
 * - 替换用正则带 `/g`（`replace` 专用）；谓词检查一律走 `hasInvisibleChars()`（内部无 `/g`，
 *   对 `/g` 正则调 `.test()` 会残留 lastIndex，交替命中 / 漏判）；
 * - `CONTROL_KEEP_NEWLINE_RE` 剔除控制字符但**保留 `\t` 与 `\n`**（沙盒缩进输出依赖），`CONTROL_RE` 全剔；
 * - `redactSecrets` 统一掩码占位符 `"***"`（`Bearer ***`），规则为三处实现的超集；
 *   `redactSecretsTwice` 维持「脱敏 → 清洗 → 再脱敏」的双遍能力（夹在秘密中间的零宽字符被清洗掉之后字面量才复原）。
 */

/** 双向排版控制符：LRM/RLM/嵌录与隔离符，能让「看到的顺序」和「逻辑顺序」不一致（/g，replace 专用）。 */
export const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** 零宽字符：零宽空格/连接符/非断字符/软连字符/BOM（/g，replace 专用）。 */
export const ZERO_WIDTH_RE = /[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/g;

/** 全部控制字符：C0（含 \t\n\r）与 C1/DEL（/g，折叠 / 剔除专用）。 */
export const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

/** 剔除控制字符但保留 `\t`(0x09) 与 `\n`(0x0A)（/g，replace 专用）。 */
export const CONTROL_KEEP_NEWLINE_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

// 谓词用：无 /g、无 lastIndex 状态
const BIDI_TEST_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_TEST_RE = /[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/;
/** 隐形运算符 / 变体选择符 / 标签字符：与 slang/guard.ts 旧 EXTRA_HIDDEN_RE 同口径。 */
const EXTRA_HIDDEN_TEST_RE = /[\u2061-\u2064\uFE00-\uFE0F\u{E0000}-\u{E01EF}]/u;

/** 文本是否含 Bidi / 零宽 / 其它隐形字符（无状态，可对同一串反复调用）。 */
export function hasInvisibleChars(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return BIDI_TEST_RE.test(text) || ZERO_WIDTH_TEST_RE.test(text) || EXTRA_HIDDEN_TEST_RE.test(text);
}

const SECRET_KEY_NAMES = String.raw`x-goog-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization`;

/** JSON 引号键值形态（兼容二次编码的 `\"` 转义），值整体换成 `"***"`。 */
const JSON_SECRET_KEY_RE = new RegExp(
  String.raw`(\\"|")((?:${SECRET_KEY_NAMES}))\1\s*:\s*\1(?:\\.|[^"\\])*\1`,
  "gi",
);
/** 裸键值形态（`key: value` / `key=value`，可选 `Bearer ` 前缀或带引号的值一并吞掉）。 */
const BARE_SECRET_KEY_RE = new RegExp(
  String.raw`((?:${SECRET_KEY_NAMES})\s*[:=]\s*)(?:Bearer\s+)?(?:"(?:\\.|[^"\\])*"|[^\s,;&"]+)`,
  "gi",
);
/** URL 查询串 / hash 里的 `key=` / `api_key=`。 */
const QUERY_KEY_RE = /([?&](?:api_)?key=)[^\s&"']+/gi;
/** URL userinfo（`scheme://user:pass@host`），整个 userinfo 换成 `***`。 */
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_RE = /\bsk-[A-Za-z0-9_-]{6,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[A-Za-z0-9_-]{20,}/g;
const GOOGLE_OAUTH_RE = /\bya29\.[A-Za-z0-9._-]{10,}/g;
const GITHUB_TOKEN_RE = /\bghp_[A-Za-z0-9]{20,}/g;

/** 收集已知秘密字面量：去空白、≥3 字符、按长度降序（长的是短的前缀时不会留下尾巴）。 */
function collectLiteralSecrets(secrets: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const secret of secrets) {
    if (typeof secret !== "string") continue;
    const trimmed = secret.trim();
    for (const candidate of [secret, trimmed]) {
      if (candidate.length >= 3 && !out.includes(candidate)) out.push(candidate);
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

/** 抹除已知秘密字面量 + 通用凭证形态，占位符统一为 `***`（`Bearer ***`）。 */
export function redactSecrets(text: string, secrets?: readonly string[]): string {
  if (typeof text !== "string" || text.length === 0) return typeof text === "string" ? text : "";
  let out = text;
  for (const secret of collectLiteralSecrets(secrets)) {
    out = out.split(secret).join("***");
  }
  out = out.replace(URL_USERINFO_RE, "$1***@");
  out = out.replace(BEARER_RE, "Bearer ***");
  out = out.replace(JSON_SECRET_KEY_RE, "$1$2$1: $1***$1");
  out = out.replace(BARE_SECRET_KEY_RE, "$1***");
  out = out.replace(QUERY_KEY_RE, "$1***");
  out = out.replace(GOOGLE_API_KEY_RE, "***");
  out = out.replace(GOOGLE_OAUTH_RE, "***");
  out = out.replace(SK_RE, "***");
  out = out.replace(GITHUB_TOKEN_RE, "***");
  return out;
}

/** 上游文本出境前的双遍通道：脱敏 → sanitizer 清洗（bidi / 零宽 / 控制字符 / 截断）→ 再脱敏一次。 */
export function redactSecretsTwice(
  text: string,
  sanitizer: (input: string) => string,
  secrets?: readonly string[],
): string {
  return redactSecrets(sanitizer(redactSecrets(text, secrets)), secrets);
}
