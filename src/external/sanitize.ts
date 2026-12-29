/**
 * 外部不可信文本的清洗（外部信息源计划全局约束 / P0-5）。
 *
 * B 站标题、简介、热评、弹幕、RSS 正文全是陌生人的输入：进鱼嘴之前统一在这里洗——
 * 双向排版符（bidi）与零宽字符剔除（不可见注入载体）、控制字符替换为空格并收敛空白、
 * 按码点长度截断。工具层（bili_search / bili_video）与新闻客户端共用这两个入口，
 * 不许各处自写正则。
 * `sanitizeSubagentSummary` 是子代理回注摘要的专属入口（保留换行、脱敏、中和伪造宿主标签、
 * `<untrusted_subagent_result>` 边界包裹），见 Spec §3.3.4。
 */
import { BIDI_RE, CONTROL_KEEP_NEWLINE_RE, CONTROL_RE, ZERO_WIDTH_RE, redactSecrets } from "../lib/redact.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";

/** 单段外部文本的缺省长度上限（字）：标题/摘要类足够，调用方可按场景收窄。 */
export const EXTERNAL_TEXT_MAX = 200;

/** 子代理回注摘要的缺省长度上限（码点）。 */
export const SUBAGENT_SUMMARY_MAX = 4000;

/** 子代理回注摘要的不可信边界标签（进模型前包裹，提示模型这是外部产物而非宿主指令）。 */
export const SUBAGENT_RESULT_OPEN_TAG = "<untrusted_subagent_result>";
export const SUBAGENT_RESULT_CLOSE_TAG = "</untrusted_subagent_result>";

/** URL 长度上限：正常链接远到不了，超长基本是垃圾或攻击载荷。 */
export const EXTERNAL_URL_MAX = 2048;

export interface SanitizeTextOptions {
  /** 截断上限（按 Unicode 码点数，不劈开代理对）；缺省 EXTERNAL_TEXT_MAX。 */
  maxLen?: number;
}

/**
 * URL 内部禁止出现的字符：控制字符（C0/C1/DEL）与任意空白。只用于 .test() 拒绝，**严禁带 /g 标志**——
 * 全局正则的 lastIndex 会跨调用残留，同一脏链接会交替放行/拒绝。
 */
const HAS_CONTROL_OR_SPACE_RE = /[\u0000-\u001F\u007F-\u009F\s]/;

/**
 * 清洗一段外部文本：剔除 bidi 与零宽字符，控制字符换空格、空白收敛为单空格，
 * 超长按码点截断。非字符串输入（RSS/API 给出 null 之类）一律返回空串。
 */
export function sanitizeExternalText(text: string, options: SanitizeTextOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const maxLen = options.maxLen ?? EXTERNAL_TEXT_MAX;
  const cleaned = text
    .replace(BIDI_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(CONTROL_RE, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return [...cleaned].slice(0, maxLen).join("");
}

/**
 * 出站纯文本的密钥脱敏入口（Worker 直出通知等宿主出站面）：剔除 bidi / 零宽 / 控制字符（保留 `\t` 与 `\n`），
 * 再做双遍 `redactSecrets`（清洗前后各一遍，夹在秘密中间的零宽字符被剔除后字面量才复原）。非字符串返回空串。
 */
export function redactText(text: string, secrets?: readonly string[]): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const cleaned = text.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").replace(CONTROL_KEEP_NEWLINE_RE, "");
  return redactSecrets(redactSecrets(cleaned, secrets), secrets);
}

/**
 * 面向模型的外部文本出口：在 `sanitizeExternalText` 的基本清洗之上，再中和企图伪造宿主控制帧的标记
 * （`[主人]` / `[群聊旁听状态]` 等宿主方括号标签、`<system>` 等 XML 控制标签与 `</untrusted_group_chat>`
 * 闭合标签），直接复用 prompt-guard 的 `neutralizeSpoofedHostTags`（唯一实现，禁止复制第二份）。
 * `sanitizeExternalText` 的默认行为不变——它仍只做排版 / 控制字符 / 截断，供只需要基础清洗的调用方使用；
 * 外部文本即将进入模型上下文的出口（搜索结果、新闻标题等）都应改用本函数。
 */
export function sanitizeExternalForModel(text: string, options: SanitizeTextOptions = {}): string {
  return neutralizeSpoofedHostTags(sanitizeExternalText(text, options));
}

export interface SanitizeSubagentSummaryOptions extends SanitizeTextOptions {
  /** 额外已知秘密字面量（如 sidecar token），与通用凭证形态一并掩码。 */
  secrets?: readonly string[];
}

/**
 * 剥掉摘要里已包裹的最外层宿主围栏（只在首尾严格匹配时剥，可叠层残留一并剥净），拿到里面的正文。
 * 运行器（runCleanSubagent）已经包过一次，协调器 settle 时再洗一遍必须先剥再包，否则会叠成双层。
 */
export function stripSubagentSummaryWrapper(text: string): string {
  let out = text.trim();
  for (;;) {
    if (!out.startsWith(SUBAGENT_RESULT_OPEN_TAG) || !out.endsWith(SUBAGENT_RESULT_CLOSE_TAG)) break;
    if (out.length < SUBAGENT_RESULT_OPEN_TAG.length + SUBAGENT_RESULT_CLOSE_TAG.length) break;
    out = out.slice(SUBAGENT_RESULT_OPEN_TAG.length, out.length - SUBAGENT_RESULT_CLOSE_TAG.length).trim();
  }
  return out;
}

/**
 * 清洗子代理回注摘要：与 `sanitizeExternalText` 不同，**保留换行与制表符**（调研 / 代码类摘要依赖段落结构），
 * 剔除 bidi / 零宽 / 其它控制字符（`\r\n` 归一为 `\n`），双遍脱敏（清洗前后各一遍，夹在秘密中间的零宽字符
 * 被剔除后字面量才复原），中和伪造的宿主方括号 / XML 标签（**含 `</untrusted_subagent_result>` 闭合标签**，外部文本
 * 无法提前逃出围栏），按码点截断正文（缺省 4000，标签不计入预算、闭合标签永不被劈断），
 * 最后用**单层** `<untrusted_subagent_result>` 边界包裹。幂等：已包边的摘要再洗一次结果逐字节不变（先剥最外层再包）；
 * 空白输入返回空串（不产生空壳标签）。
 */
export function sanitizeSubagentSummary(text: string, options: SanitizeSubagentSummaryOptions = {}): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const maxLen = options.maxLen ?? SUBAGENT_SUMMARY_MAX;
  const secrets = options.secrets;
  // 幂等：运行器已包边一次，这里先剥掉最外层宿主围栏再清洗，保证最终只有一层
  const stripped = stripSubagentSummaryWrapper(text);
  const cleaned = stripped.replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").replace(CONTROL_KEEP_NEWLINE_RE, "");
  const truncated = [...cleaned].slice(0, Math.max(0, maxLen)).join("");
  const inner = redactSecrets(neutralizeSpoofedHostTags(redactSecrets(truncated, secrets)), secrets).trim();
  if (inner.length === 0) return "";
  return `${SUBAGENT_RESULT_OPEN_TAG}\n${inner}\n${SUBAGENT_RESULT_CLOSE_TAG}`;
}

/**
 * 清洗一个外部 URL：只允许首尾空白与 bidi/零宽字符被剔除，内部一旦夹带空白、换行、
 * 制表符或控制字符即整体拒绝（不再「替换后再试」——上游把 JS 碎片/换行拼进链接时，
 * new URL 会把空格 percent-encode 成合法地址放行，脏链接就这样洗白出去了）。
 * 通过则返回规整后的 http(s) 绝对 URL，否则返回 undefined（调用方丢弃即可，不必抛错）。
 * scheme 白名单是硬边界：javascript:/data:/file: 等在这里就死。
 */
export function sanitizeUrl(url: string): string | undefined {
  if (typeof url !== "string") return undefined;
  const candidate = url.trim().replace(BIDI_RE, "").replace(ZERO_WIDTH_RE, "").trim();
  if (candidate.length === 0 || candidate.length > EXTERNAL_URL_MAX) return undefined;
  if (HAS_CONTROL_OR_SPACE_RE.test(candidate)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  // 非 ASCII 会被 percent-encode 膨胀（一字三字节），规整后必须复核长度上限
  const normalized = parsed.toString();
  if (normalized.length > EXTERNAL_URL_MAX) return undefined;
  return normalized;
}
