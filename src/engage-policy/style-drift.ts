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
  SHORT_MSG_THRESHOLD_CHARS,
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
/** 触发参差度 / 多条拆发分布判定的最少样本数。 */
export const STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES = 5;
/** 极短句占比低于目标的容忍幅度（对齐 style-eval 绿/黄门槛，低于目标 12pp 即唤醒闭环）。 */
export const STYLE_DRIFT_SHORT_MARGIN = 0.12;
/** 单轮多条拆发占比偏离目标的容忍幅度（与 move/signature 0.15 同宽，避免滑到红灯才唤醒）。 */
export const STYLE_DRIFT_MULTI_MARGIN = 0.15;
/** 单拍给主鱼注入的风格偏差提醒上限（按优先级封顶，避免注意力稀释）。 */
export const STYLE_DRIFT_FISH_MAX_LINES = 2;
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
  /** 不超过 SHORT_MSG_THRESHOLD_CHARS 的极短句占比。 */
  readonly actualShortRatio?: number;
  /** 字数四分位距比 `(p75 - p25) / p50`（R-7 线性插值）。 */
  readonly actualIqrRatio?: number;
  /** 单轮多条拆发（`spokeCount >= 2`）轮次占比。 */
  readonly actualMultiMsgRatio?: number;
  /** 单轮平均开口条数。 */
  readonly actualBurstMean?: number;
  /** 极短句占比偏低（仅配置了 shortRatio 且展开样本 ≥ 5 时可能为 true）。 */
  readonly shortLow?: boolean;
  /** 单轮拆发偏少（仅配置了 multiMsgRatio 且轮样本 ≥ 5 时可能为 true）。 */
  readonly multiMsgLow?: boolean;
  /** 单轮拆发偏密（仅配置了 multiMsgRatio 且轮样本 ≥ 5 时可能为 true）。 */
  readonly multiMsgHigh?: boolean;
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

/** 精确 R-7 线性插值分位数（q ∈ [0, 1]）。 */
export function quantileOf(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const clamped = Math.max(0, Math.min(1, q));
  const pos = (sorted.length - 1) * clamped;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** 字数四分位距比 `(p75 - p25) / p50`（分母 ≤ 0 返回 0）。 */
export function iqrRatioOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const p50 = quantileOf(values, 0.5);
  if (p50 <= 0) return 0;
  return (quantileOf(values, 0.75) - quantileOf(values, 0.25)) / p50;
}

function ratioOf(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}

/** 篇幅提示是否适用：只对常规闲聊动作（react / ask / chime）触发，answer 与未给 move 绝不触发。 */
export function lengthDriftAppliesTo(move: EngageReplyMove | undefined): boolean {
  return move === "react" || move === "ask" || move === "chime";
}

export function computeStyleDrift(
  samples: readonly StyleSample[],
  profile: PersonaStyleProfile | undefined,
  options: { readonly roundSpokeCounts?: readonly number[] } = {},
): StyleDriftReport {
  if (profile === undefined) return { active: false };
  const hasTextSamples = samples.length >= STYLE_DRIFT_MIN_SAMPLES;
  const spokeCounts = (options.roundSpokeCounts ?? []).filter((n) => n > 0);
  const hasMultiSamples = profile.multiMsgRatio !== undefined && spokeCounts.length >= STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES;
  if (!hasTextSamples && !hasMultiSamples) return { active: false };

  let actualP50: number | undefined;
  let actualLongRatio: number | undefined;
  let actualShortRatio: number | undefined;
  let actualIqrRatio: number | undefined;
  let shortLow = false;
  let riffOver = false;
  let lengthOver = false;
  let signatureOver = false;
  let underusedMoves: EngageReplyMove[] = [];

  if (hasTextSamples) {
    const chars = samples.map((sample) => sample.chars);
    actualP50 = medianOf(chars);
    actualLongRatio = ratioOf(chars.filter((n) => n > LONG_MSG_THRESHOLD_CHARS).length, chars.length);

    const allChars = samples.flatMap((sample) =>
      sample.messageChars && sample.messageChars.length > 0 ? sample.messageChars : [sample.chars],
    );
    actualShortRatio = ratioOf(
      allChars.filter((n) => n <= SHORT_MSG_THRESHOLD_CHARS).length,
      allChars.length,
    );
    actualIqrRatio = iqrRatioOf(allChars);
    shortLow = profile.shortRatio !== undefined
      && allChars.length >= STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES
      && actualShortRatio < profile.shortRatio - STYLE_DRIFT_SHORT_MARGIN;

    const moved = samples.filter((sample) => sample.move !== undefined);
    riffOver = moved.length >= STYLE_DRIFT_MIN_SAMPLES
      && ratioOf(moved.filter((sample) => sample.move === "riff").length, moved.length) > profile.moves.riff + STYLE_DRIFT_MOVE_MARGIN;
    underusedMoves = riffOver
      ? STYLE_DRIFT_UNDERUSED_CANDIDATES
          .map((move) => ({ move, gap: profile.moves[move] - ratioOf(moved.filter((sample) => sample.move === move).length, moved.length) }))
          .filter((x) => x.gap > 0)
          .sort((a, b) => b.gap - a.gap)
          .slice(0, STYLE_DRIFT_UNDERUSED_MAX)
          .map((x) => x.move)
      : [];

    lengthOver = actualLongRatio > profile.longRatio + STYLE_DRIFT_LONG_MARGIN
      || actualP50 > Math.round(profile.lengthP50 * STYLE_DRIFT_LENGTH_FACTOR);

    const tokens = profile.signatureTokens;
    signatureOver = tokens.length > 0
      && ratioOf(samples.filter((sample) => hitSignatureTokens(sample.text, tokens)).length, samples.length) > profile.signatureRatio + STYLE_DRIFT_SIGNATURE_MARGIN
      && hitSignatureTokens(samples.at(-1)!.text, tokens);
  }

  let actualMultiMsgRatio: number | undefined;
  let actualBurstMean: number | undefined;
  let multiMsgLow = false;
  let multiMsgHigh = false;
  if (hasMultiSamples) {
    actualMultiMsgRatio = ratioOf(spokeCounts.filter((n) => n >= 2).length, spokeCounts.length);
    actualBurstMean = spokeCounts.reduce((sum, n) => sum + n, 0) / spokeCounts.length;
    multiMsgLow = actualMultiMsgRatio < profile.multiMsgRatio! - STYLE_DRIFT_MULTI_MARGIN;
    multiMsgHigh = actualMultiMsgRatio > profile.multiMsgRatio! + STYLE_DRIFT_MULTI_MARGIN;
  }

  return {
    active: true,
    ...(hasTextSamples
      ? {
          sampleCount: samples.length,
          actualP50,
          actualLongRatio,
          actualShortRatio,
          actualIqrRatio,
        }
      : {}),
    ...(actualMultiMsgRatio !== undefined ? { actualMultiMsgRatio } : {}),
    ...(actualBurstMean !== undefined ? { actualBurstMean } : {}),
    riffOver,
    lengthOver,
    shortLow,
    multiMsgLow,
    multiMsgHigh,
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
    if (lengthDriftAppliesTo(move)) {
      if (drift.lengthOver) {
        const tpl = messages["engage_policy_drift_length"];
        if (tpl) lines.push(renderTemplate(tpl, { targetP50: String(profile.lengthP50) }));
      } else if (drift.shortLow) {
        const tpl = messages["engage_policy_drift_short"];
        if (tpl) lines.push(tpl);
      }
      if (drift.multiMsgLow) {
        const tpl = messages["engage_policy_drift_multi_low"];
        if (tpl) lines.push(tpl);
      } else if (drift.multiMsgHigh) {
        const tpl = messages["engage_policy_drift_multi_high"];
        if (tpl) lines.push(tpl);
      }
    }
    if (drift.signatureOver && profile.signatureTokens.length > 0) {
      const tpl = messages["engage_policy_drift_signature"];
      if (tpl) lines.push(renderTemplate(tpl, { tokens: profile.signatureTokens.join("、") }));
    }
  } catch {
    return [];
  }
  return lines.slice(0, STYLE_DRIFT_FISH_MAX_LINES);
}
