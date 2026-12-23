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
  TINY_MSG_THRESHOLD_CHARS,
  normalizeSignatureText,
  type PersonaStyleProfile,
} from "../prompt/engage-profile.ts";
import { pickVoiceExamples, type PersonaVoiceMatrix, type VoiceLengthTier } from "../prompt/examples.ts";
import type { BeatEgressEnvelope } from "../egress/style-envelope.ts";
import { renderTemplate } from "../prompt/index.ts";
import { PLANNER_EXTRA_LINE_MAX, type GuidanceMessages } from "./guidance.ts";
import { RECENT_MOVES_KEEP } from "./social-state.ts";
import { ENGAGE_REPLY_MOVES, type EngageReplyMove, type StyleSample } from "./types.ts";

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
  /** 不超过 TINY_MSG_THRESHOLD_CHARS（≤5 字）的极短词占比。 */
  readonly actualTinyRatio?: number;
  /** 不超过 SHORT_MSG_THRESHOLD_CHARS 的极短句占比。 */
  readonly actualShortRatio?: number;
  /** 字数四分位距比 `(p75 - p25) / p50`（R-7 线性插值）。 */
  readonly actualIqrRatio?: number;
  /** 单轮多条拆发（`spokeCount >= 2`）轮次占比。 */
  readonly actualMultiMsgRatio?: number;
  /** 单轮平均开口条数。 */
  readonly actualBurstMean?: number;
  /** 极短词占比偏低（仅配置了 tinyRatio 且展开样本 ≥ 5 时可能为 true）。 */
  readonly tinyLow?: boolean;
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

/** 单轮样本对应的常规文字气泡条数（与 style-eval 多气泡归因分母严格一致）。 */
function sampleBubbleWeight(sample: StyleSample): number {
  return sample.messageChars && sample.messageChars.length > 0 ? sample.messageChars.length : 1;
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
  let actualTinyRatio: number | undefined;
  let actualShortRatio: number | undefined;
  let actualIqrRatio: number | undefined;
  let tinyLow = false;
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
    actualTinyRatio = ratioOf(
      allChars.filter((n) => n <= TINY_MSG_THRESHOLD_CHARS).length,
      allChars.length,
    );
    actualShortRatio = ratioOf(
      allChars.filter((n) => n <= SHORT_MSG_THRESHOLD_CHARS).length,
      allChars.length,
    );
    actualIqrRatio = iqrRatioOf(allChars);
    tinyLow = profile.tinyRatio !== undefined
      && allChars.length >= STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES
      && actualTinyRatio < profile.tinyRatio;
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
    const allTexts = samples.flatMap((sample) =>
      sample.messageTexts && sample.messageTexts.length > 0 ? sample.messageTexts : [sample.text],
    );
    const lastTexts = samples.at(-1)?.messageTexts && samples.at(-1)!.messageTexts!.length > 0
      ? samples.at(-1)!.messageTexts!
      : [samples.at(-1)!.text];
    signatureOver = tokens.length > 0
      && ratioOf(allTexts.filter((text) => hitSignatureTokens(text, tokens)).length, allTexts.length) > profile.signatureRatio + STYLE_DRIFT_SIGNATURE_MARGIN
      && lastTexts.some((text) => hitSignatureTokens(text, tokens));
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
          actualTinyRatio,
          actualShortRatio,
          actualIqrRatio,
        }
      : {}),
    ...(actualMultiMsgRatio !== undefined ? { actualMultiMsgRatio } : {}),
    ...(actualBurstMean !== undefined ? { actualBurstMean } : {}),
    riffOver,
    lengthOver,
    tinyLow,
    shortLow,
    multiMsgLow,
    multiMsgHigh,
    signatureOver,
    underusedMoves,
  };
}

/**
 * 给裁判 `[客观场感]` 追加的偏差备注：零数字铁律下恒返回 `[]`，
 * 动作配额改由 `computeAllowedPlannerMoves` 动态拔 `move.enum` 机械承接。
 */
export function renderPlannerDriftNotes(_drift: StyleDriftReport, _profile: PersonaStyleProfile | undefined): readonly string[] {
  return [];
}

const REGULAR_MOVES: readonly EngageReplyMove[] = ["react", "ask", "chime", "riff"];
const MOVE_ENUM_PRUNE_MARGIN = 0.05;
const STYLE_PLAN_MAX_LINES = 3;

/**
 * 动态计算本拍允许裁判选择的 `move.enum`（保序）：
 *  - target === 0 的常规动作首拍起即剔除；
 *  - 非 answer 滑窗内按常规动作目标和 `regularSum` 归一化比较（避免 answer_ratio > 0 时分母错位误删全部常规动作）：
 *    带 move 样本 ≥ 2 且 `actual >= normTarget + 0.05`，或上一拍刚用过且 `actual >= normTarget` 时剔除；
 *  - 裁剪后若剩余常规动作少于 `min(2, configured.length)`，按 `normTarget - actual` 缺口从大到小补齐至至少 2 个常规动作，
 *    防止裁判被逼进 `[react, answer]` 单选死角而在闲聊拍被迫逃逸选 `answer`；
 *  - 若 4 个常规动作目标全为 0，严格只留 `["answer"]`。
 */
export function computeAllowedPlannerMoves(
  samples: readonly StyleSample[],
  recentMoves: readonly EngageReplyMove[] | undefined,
  profile: PersonaStyleProfile | undefined,
): readonly EngageReplyMove[] {
  if (profile === undefined) return [...ENGAGE_REPLY_MOVES];
  const configured = REGULAR_MOVES.filter((m) => profile.moves[m] > 0);
  if (configured.length === 0) return ["answer"];

  const regularSum = configured.reduce((sum, m) => sum + profile.moves[m], 0);
  const normTargetOf = (move: EngageReplyMove): number =>
    regularSum > 0 ? profile.moves[move] / regularSum : 0;

  const moved = samples.filter((s) => s.move !== undefined);
  const movedTotalBubbles = moved.reduce((sum, s) => sum + sampleBubbleWeight(s), 0);
  const actualOf = (move: EngageReplyMove): number =>
    movedTotalBubbles === 0
      ? 0
      : ratioOf(
          moved.filter((s) => s.move === move).reduce((sum, s) => sum + sampleBubbleWeight(s), 0),
          movedTotalBubbles,
        );
  const lastMove = recentMoves?.at(-1);

  const allowedRegular = configured.filter((move) => {
    const target = normTargetOf(move);
    const actual = actualOf(move);
    if (moved.length >= 2 && actual >= target + MOVE_ENUM_PRUNE_MARGIN) return false;
    if (lastMove === move && actual >= target) return false;
    return true;
  });

  const minRegular = Math.min(2, configured.length);
  const allowedSet = new Set<EngageReplyMove>(allowedRegular);
  if (allowedSet.size < minRegular) {
    const ranked = [...configured]
      .filter((m) => !allowedSet.has(m))
      .sort((a, b) => {
        const gapDiff = (normTargetOf(b) - actualOf(b)) - (normTargetOf(a) - actualOf(a));
        if (Math.abs(gapDiff) > 1e-9) return gapDiff;
        return profile.moves[b] - profile.moves[a];
      });
    for (const candidate of ranked) {
      if (allowedSet.size >= minRegular) break;
      allowedSet.add(candidate);
    }
  }
  const answerTarget = profile.moves.answer;
  const recentList = recentMoves ?? [];
  const answerCount = recentList.filter((m) => m === "answer").length;
  // 分母取「已观测拍数」与满窗 RECENT_MOVES_KEEP 的较大者：冷启动前几拍分母小不会把 answer 过度锁死，稳态 10 拍步进 0.10
  const effectiveAnswerRatio = recentList.length === 0
    ? 0
    : ratioOf(answerCount, Math.max(recentList.length, RECENT_MOVES_KEEP));
  // 低目标人格（answer < 1/10，即 0.05 的默认 / grok / 鲸鱼娘）：单次 answer 后冷却 4 拍，满 10 拍窗内累计 2 次才锁窗
  const lowTargetCooldown = answerTarget > 0 && answerTarget < 1 / RECENT_MOVES_KEEP
    && recentList.slice(-4).includes("answer");
  const pruneAnswer = allowedSet.size > 0 && (
    answerTarget <= 0
    || (recentList.length >= 2 && effectiveAnswerRatio > answerTarget + MOVE_ENUM_PRUNE_MARGIN + 1e-9)
    || lowTargetCooldown
    || (lastMove === "answer" && effectiveAnswerRatio >= answerTarget - 1e-9)
  );
  if (!pruneAnswer) {
    allowedSet.add("answer");
  }
  return ENGAGE_REPLY_MOVES.filter((m) => allowedSet.has(m));
}

export interface BeatStylePlan {
  readonly tier: VoiceLengthTier;
  readonly envelope?: BeatEgressEnvelope;
  readonly guidanceLines: readonly string[];
  readonly pickedRawExamples: readonly string[];
}

/**
 * 欠账档位脉冲调度器（纯函数、零数字进 LLM）：
 *  - 根据 `shortRatio` / `multiMsgRatio` 欠账选定当拍档位 `micro` / `burst` / `single` / `warm`；
 *  - 根据 `rhetoricRatio` 预算决定 `blockRhetoric`；
 *  - 从 `examples.md` 轮换抽取 ≤2 条对口原声微句，同步写入前馈尾注与 `forbidBubbles` 防照抄包络。
 */
export function scheduleBeatStylePlan(input: {
  readonly samples: readonly StyleSample[];
  readonly roundSpokeCounts?: readonly number[];
  readonly profile: PersonaStyleProfile | undefined;
  readonly move: EngageReplyMove | undefined;
  readonly matrix?: PersonaVoiceMatrix;
  readonly recentUsedExamples?: ReadonlySet<string>;
  readonly peerTexts?: readonly string[];
  readonly messages: GuidanceMessages;
}): BeatStylePlan {
  const { samples, roundSpokeCounts, profile, move, matrix, recentUsedExamples, peerTexts, messages } = input;
  let tier: VoiceLengthTier = "single";
  if (move === "answer") {
    tier = "warm";
  } else if (profile !== undefined) {
    const allChars = samples.flatMap((s) =>
      s.messageChars && s.messageChars.length > 0 ? s.messageChars : [s.chars],
    );
    const tinyDebt = profile.tinyRatio !== undefined
      ? profile.tinyRatio - ratioOf(allChars.filter((n) => n <= TINY_MSG_THRESHOLD_CHARS).length, allChars.length)
      : Number.NEGATIVE_INFINITY;
    const shortDebt = profile.shortRatio !== undefined
      ? profile.shortRatio - ratioOf(allChars.filter((n) => n <= SHORT_MSG_THRESHOLD_CHARS).length, allChars.length)
      : Number.NEGATIVE_INFINITY;
    const spoke = (roundSpokeCounts ?? []).filter((n) => n > 0);
    const burstDebt = profile.multiMsgRatio !== undefined
      ? profile.multiMsgRatio - ratioOf(spoke.filter((n) => n >= 2).length, spoke.length)
      : Number.NEGATIVE_INFINITY;
    // 冷启动最小样本门槛（审查 F-490b9ea34c01，与 STYLE_DRIFT_MIN_SAMPLES 对齐）：0–2 个样本时 ratioOf 恒为 0，
    // 会让 tiny / short / burst 欠账全等于目标值（burst 0.40 最大）而把重启后每群首拍误落 burst 档；样本不足的档位不参与欠账竞争，平滑落 single。
    const tinyReady = allChars.length >= STYLE_DRIFT_MIN_SAMPLES;
    const shortReady = allChars.length >= STYLE_DRIFT_MIN_SAMPLES;
    const burstReady = spoke.length >= STYLE_DRIFT_MIN_SAMPLES;
    const allowTiny = move === "react" || move === "chime" || move === "ask" || move === "riff";
    const allowMicro = move === "react" || move === "chime" || move === "ask";
    const tinyRel = tinyReady && profile.tinyRatio && profile.tinyRatio > 0 && tinyDebt > 0
      ? tinyDebt / profile.tinyRatio
      : Number.NEGATIVE_INFINITY;
    const shortRel = shortReady && profile.shortRatio && profile.shortRatio > 0 && shortDebt > 0
      ? shortDebt / profile.shortRatio
      : Number.NEGATIVE_INFINITY;
    const burstRel = burstReady && profile.multiMsgRatio && profile.multiMsgRatio > 0 && burstDebt > 0
      ? burstDebt / profile.multiMsgRatio
      : Number.NEGATIVE_INFINITY;
    const preferTinyOverBurst = burstDebt <= 0
      || (allChars.length > 0 ? tinyRel >= burstRel : tinyDebt >= burstDebt);
    const preferTinyOverMicro = !allowMicro || shortDebt <= 0 || tinyRel >= shortRel;

    if (allowTiny && tinyReady && tinyDebt > 0 && preferTinyOverMicro && preferTinyOverBurst) {
      tier = "tiny";
    } else if (allowMicro && shortReady && shortDebt > 0 && shortDebt >= burstDebt) {
      tier = "micro";
    } else if (burstReady && burstDebt > 0 && (!allowMicro || burstDebt > shortDebt)) {
      tier = "burst";
    } else {
      tier = "single";
    }
  }

  let blockRhetoric = false;
  if (move !== "answer" && profile?.rhetoricRatio !== undefined) {
    if (profile.rhetoricRatio === 0) {
      blockRhetoric = true;
    } else if (samples.length > 0) {
      const actualRhetoric = ratioOf(samples.filter((s) => s.rhetoric === true).length, samples.length);
      blockRhetoric = actualRhetoric >= profile.rhetoricRatio;
    }
  }

  let blockMetaphor = false;
  if (profile?.metaphorRatio !== undefined) {
    const metaphorHits = samples.filter((s) => s.metaphor === true).length;
    if (profile.metaphorRatio === 0) {
      blockMetaphor = true;
    } else if (samples.length > 0) {
      const actualMetaphor = ratioOf(metaphorHits, samples.length);
      blockMetaphor = actualMetaphor >= profile.metaphorRatio;
    }
  }

  const picked = pickVoiceExamples(matrix, tier, move, {
    exclude: recentUsedExamples,
    max: tier === "warm" ? 1 : 2,
  });

  const drift = computeStyleDrift(samples, profile, { roundSpokeCounts });
  const tightSingle = tier === "single" && lengthDriftAppliesTo(move) && drift.lengthOver === true;

  const guidanceLines: string[] = [];
  const keptExampleIndices: number[] = [];
  let renderFailed = false;
  try {
    if (tier === "tiny") {
      const tpl = messages["engage_policy_slot_tiny"];
      if (tpl) guidanceLines.push(tpl);
    } else if (tier === "micro") {
      const tpl = messages["engage_policy_slot_micro"];
      if (tpl) guidanceLines.push(tpl);
    } else if (tier === "burst") {
      const tpl = messages["engage_policy_slot_burst"];
      if (tpl) guidanceLines.push(tpl);
    } else if (drift.multiMsgHigh) {
      const tpl = messages["engage_policy_drift_multi_high"];
      if (tpl) guidanceLines.push(tpl);
    } else if (tightSingle) {
      const tpl = messages["engage_policy_drift_length"];
      if (tpl) guidanceLines.push(tpl);
    }

    const reserveForSignatureDrift = drift.signatureOver && profile !== undefined && profile.signatureTokens.length > 0 && picked.formatted.length > 0 && guidanceLines.length >= 1;
    if (blockMetaphor && tier !== "tiny" && !reserveForSignatureDrift) {
      const tpl = messages["engage_policy_slot_metaphor_plain"];
      if (tpl) guidanceLines.push(tpl);
    } else if (blockRhetoric && tier !== "tiny" && !reserveForSignatureDrift) {
      const tpl = messages["engage_policy_slot_rhetoric_plain"];
      if (tpl) guidanceLines.push(tpl);
    }

    if (picked.formatted.length > 0 && guidanceLines.length < STYLE_PLAN_MAX_LINES) {
      const tpl = messages["engage_policy_examples_line"];
      if (tpl) {
        const joined = picked.formatted.join(" / ");
        const combined = renderTemplate(tpl, { examples: joined });
        if ([...combined].length <= PLANNER_EXTRA_LINE_MAX || picked.formatted.length === 1) {
          guidanceLines.push(combined);
          for (let i = 0; i < picked.formatted.length; i++) keptExampleIndices.push(i);
        } else {
          for (let i = 0; i < picked.formatted.length && guidanceLines.length < STYLE_PLAN_MAX_LINES; i++) {
            guidanceLines.push(renderTemplate(tpl, { examples: picked.formatted[i]! }));
            keptExampleIndices.push(i);
          }
        }
      }
    }

    if (guidanceLines.length < STYLE_PLAN_MAX_LINES && drift.signatureOver && profile && profile.signatureTokens.length > 0) {
      const tpl = messages["engage_policy_drift_signature"];
      if (tpl) guidanceLines.push(renderTemplate(tpl, { tokens: profile.signatureTokens.join("、") }));
    }
  } catch {
    renderFailed = true;
    guidanceLines.length = 0;
    keptExampleIndices.length = 0;
  }

  const bubblesOfTier = new Map<string, readonly string[]>();
  for (const entry of matrix?.byTier[tier] ?? []) bubblesOfTier.set(entry.raw, entry.bubbles);
  const keptRaws = keptExampleIndices.map((i) => picked.raws[i]!);
  const keptForbidSet = new Set<string>();
  for (const raw of keptRaws) {
    for (const bubble of bubblesOfTier.get(raw) ?? []) keptForbidSet.add(bubble);
  }
  const keptForbidBubbles = [...keptForbidSet];

  let envelope: BeatEgressEnvelope | undefined;
  if (tier === "warm") {
    envelope = keptForbidBubbles.length > 0 || blockMetaphor
      ? {
          tier: "warm",
          ...(blockMetaphor ? { blockMetaphor: true } : {}),
          ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
          ...(keptForbidBubbles.length > 0 ? { forbidBubbles: keptForbidBubbles } : {}),
        }
      : undefined;
  } else if (tier === "tiny") {
    envelope = {
      tier: "tiny",
      maxSegments: 1,
      maxChars: TINY_MSG_THRESHOLD_CHARS,
      ...(blockMetaphor ? { blockMetaphor: true } : {}),
      ...(blockRhetoric ? { blockRhetoric: true } : {}),
      ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
      ...(keptForbidBubbles.length > 0 ? { forbidBubbles: keptForbidBubbles } : {}),
    };
  } else if (tier === "micro") {
    envelope = {
      tier: "micro",
      maxSegments: 1,
      maxChars: SHORT_MSG_THRESHOLD_CHARS,
      ...(blockMetaphor ? { blockMetaphor: true } : {}),
      ...(blockRhetoric ? { blockRhetoric: true } : {}),
      ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
      ...(keptForbidBubbles.length > 0 ? { forbidBubbles: keptForbidBubbles } : {}),
    };
  } else if (tier === "burst") {
    envelope = {
      tier: "burst",
      splitBurstMinChars: Math.max(12, Math.round((profile?.lengthP50 ?? 16) * 0.75)),
      ...(blockMetaphor ? { blockMetaphor: true } : {}),
      ...(blockRhetoric ? { blockRhetoric: true } : {}),
      ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
      ...(keptForbidBubbles.length > 0 ? { forbidBubbles: keptForbidBubbles } : {}),
    };
  } else if (tightSingle || blockMetaphor || blockRhetoric || keptForbidBubbles.length > 0) {
    envelope = {
      tier: "single",
      ...(tightSingle
        ? {
            maxSegments: 2,
            maxChars: Math.max(12, Math.min(LONG_MSG_THRESHOLD_CHARS, Math.round((profile?.lengthP50 ?? 16) * 1.35))),
          }
        : {}),
      ...(blockMetaphor ? { blockMetaphor: true } : {}),
      ...(blockRhetoric ? { blockRhetoric: true } : {}),
      ...(peerTexts !== undefined && peerTexts.length > 0 ? { peerTexts } : {}),
      ...(keptForbidBubbles.length > 0 ? { forbidBubbles: keptForbidBubbles } : {}),
    };
  }

  return {
    tier,
    ...(envelope !== undefined ? { envelope } : {}),
    guidanceLines: renderFailed ? [] : guidanceLines.slice(0, STYLE_PLAN_MAX_LINES),
    pickedRawExamples: keptRaws,
  };
}

/**
 * 给主鱼 `[群聊旁听状态]` 追加的零数字定性提示行（逐字面量引用 messages key）：
 *  - lengthOver 且 move 为 react / ask / chime → `engage_policy_drift_length`；绝不对 answer 触发；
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
        if (tpl) lines.push(tpl);
      } else if (drift.tinyLow) {
        const tpl = messages["engage_policy_drift_tiny"];
        if (tpl) lines.push(tpl);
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
