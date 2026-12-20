/**
 * 群聊事前动态风格漂移检测（Dynamic Author's Note）：纯函数、零副作用、零人格名、零硬编码文案。
 * 扫描当前会话最近 2 小时内的出站账本（ledger.recent），过滤掉多行/超长/含链接的播报型消息，
 * 若最近连续 2 条常规短聊天撞上相同尾缀、相同开头引子或破折号「——」，给出一条最显著提醒 code + token，
 * 由宿主拼入当轮 `[群聊旁听状态]` 尾段（0 额外 LLM 往返、护前缀缓存、换页自动剥离）。
 * 人格招牌词白名单（`allowSignatureTokens`，来自 engage.md frontmatter 的 signature_tokens）：撞车的 token 命中白名单时
 * 不报警（那是人格本色，占比是否超标由滑窗偏差闭环按人格目标接管），继续检查下一个优先级。
 */
import { renderTemplate } from "../prompt/index.ts";
import { hitSignatureTokens } from "../engage-policy/style-drift.ts";
import type { LedgerEntry } from "./ledger.ts";

export type StyleHintCode = "style_hint_closer" | "style_hint_opener" | "style_hint_dash";

export interface StyleHint {
  readonly code: StyleHintCode;
  readonly token: string;
}

export type StyleHintMessages = Readonly<Record<string, string | undefined>>;

export interface StyleHintOptions {
  /**
   * 人格招牌词白名单：closer / opener 命中任一 token（`~` / `～` 归一、英文不区分大小写）时不报警、继续下一优先级。
   * 缺省空数组 = 行为与接入前完全一致。
   */
  readonly allowSignatureTokens?: readonly string[];
}

/** 仅统计最近 2 小时内的常规出站，隔半天新开话题不误触发。 */
export const STYLE_HINT_WINDOW_MS = 2 * 3600_000;
/** 单条消息超过此 Unicode 码点长度视为播报/长文，不参与口吻统计。 */
export const STYLE_HINT_MAX_CODEPOINTS = 180;

const URL_RE = /https?:\/\//i;
const TRAILING_PUNCT_RE = /[！!？?。.,，…]+$/u;
const LEADING_QUOTE_RE = /^[\s「『“‘"(]+/u;
const OPENER_DELIMITER_RE = /[\s，,、。\.！!？?~～…:：;；」』”’")]/u;
const CLOSER_PARTICLES = new Set(["哼", "嘛", "哦", "啦", "呀", "呢", "吧", "咯", "啊", "喵", "捏"]);

/** 按 Unicode 码点截切，避免把 Emoji / 代理对拆坏或误判长度。 */
function codePointsOf(text: string): string[] {
  return [...text];
}

/**
 * 提取句尾口癖/特殊符号（剥去末尾空白与外层常规标点）：
 * 优先识别特殊符号 `（）` / `()`（归一为 `（）`）、`♪`、`~` / `～`（归一为 `～`），
 * 其次识别常见中文语气尾字集合。
 */
export function extractCloserToken(text: string): string | undefined {
  const trimmed = text.trimEnd().replace(TRAILING_PUNCT_RE, "").trimEnd();
  if (!trimmed) return undefined;
  if (trimmed.endsWith("（）") || trimmed.endsWith("()")) return "（）";
  if (trimmed.endsWith("♪")) return "♪";
  if (trimmed.endsWith("~") || trimmed.endsWith("～")) return "～";
  const points = codePointsOf(trimmed);
  const last = points[points.length - 1];
  if (last !== undefined && CLOSER_PARTICLES.has(last)) return last;
  return undefined;
}

/**
 * 提取句首短引子（剥去前导空白与开引号，取首个分隔符前 2–4 个码点）：
 * 过滤 1 字短应答与 5 字及以上长主语句。
 */
export function extractOpenerToken(text: string): string | undefined {
  const stripped = text.replace(LEADING_QUOTE_RE, "");
  if (!stripped) return undefined;
  const delimIdx = stripped.search(OPENER_DELIMITER_RE);
  const head = (delimIdx >= 0 ? stripped.slice(0, delimIdx) : stripped).replace(/[」』”’")]+$/u, "");
  const len = codePointsOf(head).length;
  if (len >= 2 && len <= 4) return head;
  return undefined;
}

/** 过滤出适合做口吻统计的常规短聊天消息（窗口内、单行、码点 ≤ 180、不含 URL）。 */
function isEligibleEntry(entry: LedgerEntry, now: number): boolean {
  if (now - entry.at > STYLE_HINT_WINDOW_MS) return false;
  if (entry.text.includes("\n") || entry.text.includes("\r")) return false;
  if (URL_RE.test(entry.text)) return false;
  const trimmed = entry.text.trim();
  if (!trimmed) return false;
  return codePointsOf(trimmed).length <= STYLE_HINT_MAX_CODEPOINTS;
}

/**
 * 检测最近连续 2 条常规短出站是否已撞车：按优先级 closer > opener > dash 返回至多 1 条提醒。
 * 不足 2 条或未连续撞车返回 null（fail-open）。closer / opener 命中人格招牌词白名单时跳过该项继续下一优先级。
 */
export function detectStyleHint(recent: readonly LedgerEntry[], now: number, options: StyleHintOptions = {}): StyleHint | null {
  const eligible: LedgerEntry[] = [];
  for (let i = recent.length - 1; i >= 0 && eligible.length < 2; i--) {
    const entry = recent[i]!;
    if (isEligibleEntry(entry, now)) eligible.push(entry);
  }
  if (eligible.length < 2) return null;
  const [newest, prev] = eligible as [LedgerEntry, LedgerEntry];

  const closerNew = extractCloserToken(newest.text);
  const closerPrev = extractCloserToken(prev.text);
  if (closerNew !== undefined && closerNew === closerPrev && !hitSignatureTokens(closerNew, options.allowSignatureTokens ?? [])) {
    return { code: "style_hint_closer", token: closerNew };
  }

  const openerNew = extractOpenerToken(newest.text);
  const openerPrev = extractOpenerToken(prev.text);
  if (openerNew !== undefined && openerNew === openerPrev && !hitSignatureTokens(openerNew, options.allowSignatureTokens ?? [])) {
    return { code: "style_hint_opener", token: openerNew };
  }

  if (newest.text.includes("——") && prev.text.includes("——")) {
    return { code: "style_hint_dash", token: "——" };
  }

  return null;
}

/** 按字面量 key 查表渲染（供死文案守卫识别），缺模板返回 undefined。 */
export function renderStyleHint(hint: StyleHint, messages: StyleHintMessages): string | undefined {
  switch (hint.code) {
    case "style_hint_closer": {
      const tpl = messages["style_hint_closer"];
      return tpl ? renderTemplate(tpl, { token: hint.token }) : undefined;
    }
    case "style_hint_opener": {
      const tpl = messages["style_hint_opener"];
      return tpl ? renderTemplate(tpl, { token: hint.token }) : undefined;
    }
    case "style_hint_dash":
      return messages["style_hint_dash"];
  }
}
