/**
 * 滑窗偏差闭环（纯函数、零副作用）：拿人格量化资产（`PersonaStyleProfile`，来自 engage.md frontmatter）对照最近若干条
 * 常规闲聊风格样本（`StyleSample`，由 SocialStateTracker 在 ambient 非 answer 轮记录），判三件事：
 *  - `riffOver`：带 move 的样本 ≥ 3 且 riff 实际占比 > 目标 + 0.15 → 顺手算出 `underusedMoves`（react / ask / chime 里
 *    按目标 − 实际差值降序取前 2 个差值 > 0 的动作），给裁判的 `[客观场感]` 追加 1 条客观事实让下一拍换动作；
 *  - `lengthOver`：超 28 字占比 > 目标 + 0.20 或字数中位数 > 目标 × 1.5 → 给主鱼 `[群聊旁听状态]` 追加一行篇幅提示
 *    （只对 react / ask / chime 触发，绝不对 answer 触发）；
 *  - `signatureOver`：招牌词占比 > 目标 + 0.15 且最新一条也命中 → 给主鱼追加一行换说法提示，同时撤回 style-hint 的招牌词白名单。
 *
 * 冷启动（样本 < 3 或人格没写 frontmatter）一律 `{ active: false }`，不触发任何提示。
 * 给主鱼的文案只经 prompt/messages.md 的 `engage_policy_drift_*` 模板（字面量 key，供死文案守卫识别）；
 * 给裁判的客观事实与 renderObjectiveState 同口径（裁判 user 消息，不是 prompt 模板）。
 * 任何渲染异常只返回空数组，绝不阻断群聊。
 */
import {
  LONG_MSG_THRESHOLD_CHARS,
  normalizeSignatureText,
  type PersonaStyleProfile,
} from "../prompt/engage-profile.ts";
import { renderTemplate } from "../prompt/index.ts";
import type { GuidanceMessages } from "./guidance.ts";
import type { EngageReplyMove, StyleSample } from "./types.ts";

/** 触发偏差判定的最少样本数（冷启动阈值）。 */
export const STYLE_DRIFT_MIN_SAMPLES = 3;
/** riff 实际占比超出目标的幅度（带 move 的样本同样要 ≥ STYLE_DRIFT_MIN_SAMPLES 才判）。 */
export const STYLE_DRIFT_MOVE_MARGIN = 0.15;
/** 超 28 字实际占比超出目标的幅度。 */
export const STYLE_DRIFT_LONG_MARGIN = 0.20;
/** 字数中位数实际值超过目标 × 此倍数即判偏长。 */
export const STYLE_DRIFT_LENGTH_FACTOR = 1.5;
/** 招牌词实际占比超出目标的幅度（且最新一条也命中才判）。 */
export const STYLE_DRIFT_SIGNATURE_MARGIN = 0.15;
/** riff 超标时优先推荐的候选动作（按目标 − 实际差值排序取前 2）。 */
export const STYLE_DRIFT_UNDERUSED_CANDIDATES: readonly EngageReplyMove[] = ["react", "ask", "chime"];
export const STYLE_DRIFT_UNDERUSED_MAX = 2;

export interface StyleDriftReport {
  /** 样本不足或人格没写量化资产时为 false，其余字段省略。 */
  readonly active: boolean;
  readonly sampleCount?: number;
  /** 字数中位数（码点，偶数条取中间两条均值四舍五入）。 */
  readonly actualP50?: number;
  /** 超 28 字占比。 */
  readonly actualLongRatio?: number;
  /** riff 超标：带 move 的样本 ≥ 4 且 riff 占比 > 目标 + 0.15。 */
  readonly riffOver?: boolean;
  /** 篇幅超标：超长占比 > 目标 + 0.20 或中位数 > 目标 × 1.5。 */
  readonly lengthOver?: boolean;
  /** 招牌词超标：占比 > 目标 + 0.15 且最新一条也命中。 */
  readonly signatureOver?: boolean;
  /** riff 超标时欠缺的动作（react / ask / chime 里差值 > 0 的前 2 个，按差值降序）。 */
  readonly underusedMoves?: readonly EngageReplyMove[];
}

/** 文本是否命中任一招牌词（`~` / `～` 归一、英文不区分大小写）；白名单为空恒 false。 */
export function hitSignatureTokens(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = normalizeSignatureText(text);
  return tokens.some((token) => {
    const needle = normalizeSignatureText(token);
    return needle.length > 0 && haystack.includes(needle);
  });
}

/** 码点中位数：偶数条取中间两条均值四舍五入。 */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function ratioOf(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}

/** 篇幅提示是否适用：只对常规闲聊动作（react / ask / chime）触发，answer 与未给 move 绝不触发。 */
export function lengthDriftAppliesTo(move: EngageReplyMove | undefined): boolean {
  return move === "react" || move === "ask" || move === "chime";
}

export function computeStyleDrift(samples: readonly StyleSample[], profile: PersonaStyleProfile | undefined): StyleDriftReport {
  if (profile === undefined || samples.length < STYLE_DRIFT_MIN_SAMPLES) return { active: false };
  const chars = samples.map((sample) => sample.chars);
  const actualP50 = medianOf(chars);
  const actualLongRatio = ratioOf(chars.filter((n) => n > LONG_MSG_THRESHOLD_CHARS).length, chars.length);

  const moved = samples.filter((sample) => sample.move !== undefined);
  const riffOver = moved.length >= STYLE_DRIFT_MIN_SAMPLES
    && ratioOf(moved.filter((sample) => sample.move === "riff").length, moved.length) > profile.moves.riff + STYLE_DRIFT_MOVE_MARGIN;
  const underusedMoves: EngageReplyMove[] = riffOver
    ? STYLE_DRIFT_UNDERUSED_CANDIDATES
        .map((move) => ({ move, gap: profile.moves[move] - ratioOf(moved.filter((sample) => sample.move === move).length, moved.length) }))
        .filter((x) => x.gap > 0)
        .sort((a, b) => b.gap - a.gap)
        .slice(0, STYLE_DRIFT_UNDERUSED_MAX)
        .map((x) => x.move)
    : [];

  const lengthOver = actualLongRatio > profile.longRatio + STYLE_DRIFT_LONG_MARGIN
    || actualP50 > Math.round(profile.lengthP50 * STYLE_DRIFT_LENGTH_FACTOR);

  const tokens = profile.signatureTokens;
  const signatureOver = tokens.length > 0
    && ratioOf(samples.filter((sample) => hitSignatureTokens(sample.text, tokens)).length, samples.length) > profile.signatureRatio + STYLE_DRIFT_SIGNATURE_MARGIN
    && hitSignatureTokens(samples.at(-1)!.text, tokens);

  return {
    active: true,
    sampleCount: samples.length,
    actualP50,
    actualLongRatio,
    riffOver,
    lengthOver,
    signatureOver,
    underusedMoves,
  };
}

const pct = (ratio: number): string => String(Math.round(ratio * 100));

/**
 * 给裁判 `[客观场感]` 末尾追加的客观事实：仅 riffOver / lengthOver 时各 1 条（最多 2 条），不超标返回空数组。
 * 只陈述数字、不替裁判做决定；不带任何人格名。
 */
export function renderPlannerDriftNotes(drift: StyleDriftReport, profile: PersonaStyleProfile | undefined): readonly string[] {
  if (!drift.active || profile === undefined) return [];
  const notes: string[] = [];
  if (drift.riffOver) {
    const moved = profile.moves;
    const under = drift.underusedMoves ?? [];
    notes.push(
      `风格偏差：最近 ${drift.sampleCount} 条常规发言里 riff 偏多（目标约 ${pct(moved.riff)}%）${under.length > 0 ? `，${under.join(" / ")} 偏少` : ""}`,
    );
  }
  if (drift.lengthOver) {
    notes.push(`风格偏差：最近 ${drift.sampleCount} 条常规发言字数中位数 ${drift.actualP50}（目标约 ${profile.lengthP50}），偏长`);
  }
  return notes;
}

/**
 * 给主鱼 `[群聊旁听状态]` 追加的行（逐字面量引用 messages key）：
 *  - lengthOver 且 move 为 react / ask / chime → `engage_policy_drift_length`（参数 targetP50）；绝不对 answer 触发；
 *  - signatureOver → `engage_policy_drift_signature`（参数 tokens）。
 * 模板缺失返回对应行省略；任何渲染异常只返回空数组。
 */
export function renderFishDriftLines(
  drift: StyleDriftReport,
  profile: PersonaStyleProfile | undefined,
  move: EngageReplyMove | undefined,
  messages: GuidanceMessages,
): readonly string[] {
  if (!drift.active || profile === undefined) return [];
  const lines: string[] = [];
  try {
    if (drift.lengthOver && lengthDriftAppliesTo(move)) {
      const tpl = messages["engage_policy_drift_length"];
      if (tpl) lines.push(renderTemplate(tpl, { targetP50: String(profile.lengthP50) }));
    }
    if (drift.signatureOver && profile.signatureTokens.length > 0) {
      const tpl = messages["engage_policy_drift_signature"];
      if (tpl) lines.push(renderTemplate(tpl, { tokens: profile.signatureTokens.join("、") }));
    }
  } catch {
    return [];
  }
  return lines;
}
