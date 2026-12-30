/**
 * 节奏 / 口癖信号的宿主侧编排：预判（Router 输入用）与结算（Speaker 真正开口时推进干涸游标 + 打观测日志）。
 *
 * 判据同源：Speaker 真实出站账本（全量 recent，不截窗口）+ 出站计数 sentCount + 当前人格口癖表。
 * 单一 Router 链路：群聊自由拍由 Router 侧预判一次、经 styleSignals -> directive 下发，Speaker 轮只消费结算，
 * 宿主绝不向 Speaker 直注机械提示（直注路径与回退兜底已彻底删除）。
 */
import type { RoundKind } from "../tools/types.ts";
import type { PersonaPacingOverrides } from "../prompt/index.ts";
import {
  pickCatchphraseSuppressHint,
  pickFreeSpeakPacingHint,
  type CatchphraseSuppressDecision,
  type FreeSpeakPacingDecision,
  type PacingHintCursors,
} from "./free-speak-pacing.ts";

export interface RoundPacingPlan {
  readonly pacing: FreeSpeakPacingDecision;
  readonly catchphrase: CatchphraseSuppressDecision;
  readonly catchphrases: readonly string[];
}

export interface RoundPacingInput {
  readonly isGroup: boolean;
  readonly isSubagentResult: boolean;
  readonly roundKind: RoundKind;
  readonly mentionsBot: boolean;
  readonly shortOpenerProbability: number;
  readonly conciseReplyProbability: number;
  readonly maxStreak: number;
  readonly catchphrases: readonly string[];
  /** Speaker 真实出站账本 recent 全文（全量，不截窗口）。 */
  readonly recentTexts: readonly string[];
  /** 账本累计非空出站条数（ledgerSentCount），用于触发后重新起算。 */
  readonly totalEmitted: number;
  readonly cursors?: PacingHintCursors;
}

/** 同拍预判：长短句干涸（极短优先互斥）与口癖压制正交独立。 */
export function planRoundPacing(input: RoundPacingInput): RoundPacingPlan {
  const shared = {
    isGroup: input.isGroup,
    isSubagentResult: input.isSubagentResult,
    roundKind: input.roundKind,
    mentionsBot: input.mentionsBot,
    recentTexts: input.recentTexts,
    totalEmitted: input.totalEmitted,
    cursors: input.cursors,
  };
  const pacing = pickFreeSpeakPacingHint({ ...shared, shortOpenerProbability: input.shortOpenerProbability, conciseReplyProbability: input.conciseReplyProbability });
  const catchphrase = pickCatchphraseSuppressHint({ ...shared, maxStreak: input.maxStreak, catchphrases: input.catchphrases });
  return { pacing, catchphrase, catchphrases: input.catchphrases };
}

/**
 * Router 侧预判（群聊自由拍）：判据同源——真实出站账本 + 出站计数 + 当前人格口癖表；
 * 群聊非必答拍始终调用（与热配 routerReplyHint 无关）；宿主只提供取数回调，判定逻辑不复制。
 */
export async function planRouterPacingForChat(
  chatKey: string,
  deps: {
    readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
    readonly personaOf: (convKey: string) => string;
    readonly catchphrasesOf: (persona: string) => readonly string[];
    readonly recentTextsOf: (convKey: string) => readonly string[];
    readonly totalEmittedOf: (convKey: string) => number;
    readonly cursorsOf: (convKey: string) => PacingHintCursors | undefined;
    /** 人格 frontmatter 的宿主侧节奏覆写（未声明项回落全局缺省）。 */
    readonly pacingOf?: (persona: string) => PersonaPacingOverrides;
    readonly shortOpenerProbability: number;
    readonly conciseReplyProbability: number;
    readonly maxStreak: number;
  },
): Promise<RoundPacingPlan> {
  const convKey = String((await deps.conversationFor(chatKey)).id);
  const persona = deps.personaOf(convKey);
  const pacingOverride = deps.pacingOf?.(persona);
  return planRoundPacing({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    shortOpenerProbability: pacingOverride?.shortOpener ?? deps.shortOpenerProbability,
    conciseReplyProbability: pacingOverride?.conciseReply ?? deps.conciseReplyProbability,
    maxStreak: pacingOverride?.catchphraseMaxStreak ?? deps.maxStreak,
    catchphrases: deps.catchphrasesOf(persona),
    recentTexts: deps.recentTextsOf(convKey),
    totalEmitted: deps.totalEmittedOf(convKey),
    cursors: deps.cursorsOf(convKey),
  });
}

/**
 * 结算：只有真正进入 Speaker 的自由拍（pacing.eligible）才按实际触发维度推进游标（极短 / 短句 / 口癖各自独立），
 * 范围外轮（@ 轮 / 私聊 / 回注轮）与 Router 判 ignore / worker 的拍一律不结算、不打日志。
 */
export function settleRoundPacing(input: {
  readonly chatKey: string;
  readonly convKey: string;
  readonly plan: { readonly pacing: FreeSpeakPacingDecision; readonly catchphrase: CatchphraseSuppressDecision };
  readonly cursors: Map<string, PacingHintCursors>;
  readonly totalEmitted: number;
}): void {
  const { pacing, catchphrase } = input.plan;
  if (!pacing.eligible) return;
  if (pacing.kind !== "none" || catchphrase.suppressed) {
    const cursors = input.cursors.get(input.convKey) ?? {};
    if (pacing.kind === "short_opener") cursors.short = input.totalEmitted;
    if (pacing.kind === "concise_reply") cursors.concise = input.totalEmitted;
    if (catchphrase.suppressed) cursors.catchphrase = input.totalEmitted;
    input.cursors.set(input.convKey, cursors);
  }
  console.log(`[鱼缸] pacing ${input.chatKey} kind=${pacing.kind} shortDrought=${pacing.shortDrought} conciseDrought=${pacing.conciseDrought} shortThreshold=${pacing.shortThreshold ?? "off"} conciseThreshold=${pacing.conciseThreshold ?? "off"} n=${pacing.historyCount} catchphrase=${catchphrase.suppressed ? "suppress" : "none"} streak=${catchphrase.streak} maxStreak=${catchphrase.maxStreak}`);
}
