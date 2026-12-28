/**
 * 节奏 / 口癖信号的宿主侧编排：预判（Router 输入改道时用）与结算（Speaker 真正开口时更新冷却 + 打观测日志）。
 *
 * 判据与原直注路径完全同源：Speaker 真实出站账本（句长赤字纠偏 / 尾部口癖连发）+ 当前人格口癖表 + 1 拍防连推冷却。
 * 热配 routerReplyHint=true 的自由拍改由 Router 侧预判一次、Speaker 轮消费（via=router，不再向 Speaker 直注机械提示）；
 * 关闭态（缺省）100% 走原直注路径，行为与日志格式零变化。
 */
import type { RoundKind } from "../tools/types.ts";
import {
  PACING_HISTORY_WINDOW,
  isPacingGuided,
  pickCatchphraseSuppressHint,
  pickFreeSpeakPacingHint,
  type CatchphraseSuppressDecision,
  type FreeSpeakPacingDecision,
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
  /** Speaker 真实出站账本 recent 全文（内部按各自窗口取尾部）。 */
  readonly recentTexts: readonly string[];
  readonly cooledDown: boolean;
  readonly random?: () => number;
  readonly messages: Readonly<Record<string, string>>;
}

/** 同拍单次预判：句长抽签（最近 8 条出站）与口癖压制（最近 max(8, maxStreak) 条出站）正交独立。 */
export function planRoundPacing(input: RoundPacingInput): RoundPacingPlan {
  const recent = input.recentTexts;
  const pacing = pickFreeSpeakPacingHint(
    input.isGroup,
    input.isSubagentResult,
    input.roundKind,
    input.mentionsBot,
    input.shortOpenerProbability,
    input.conciseReplyProbability,
    recent.slice(-PACING_HISTORY_WINDOW),
    input.cooledDown,
    input.random,
    input.messages,
  );
  const catchphrase = pickCatchphraseSuppressHint({
    isGroup: input.isGroup,
    isSubagentResult: input.isSubagentResult,
    roundKind: input.roundKind,
    mentionsBot: input.mentionsBot,
    maxStreak: input.maxStreak,
    catchphrases: input.catchphrases,
    recentTexts: recent.slice(-Math.max(PACING_HISTORY_WINDOW, input.maxStreak)),
    messages: input.messages,
  });
  return { pacing, catchphrase, catchphrases: input.catchphrases };
}

/**
 * Router 侧预判（群聊自由拍）：判据与 Speaker 直注路径完全同源——真实出站账本 + 当前人格口癖表 + 1 拍冷却，
 * 仅热配 routerReplyHint=true 且非必答拍调用；宿主只提供取数回调，判定逻辑不复制。
 */
export async function planRouterPacingForChat(
  chatKey: string,
  messages: Readonly<Record<string, string>>,
  deps: {
    readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
    readonly personaOf: (convKey: string) => string;
    readonly catchphrasesOf: (persona: string) => readonly string[];
    readonly recentTextsOf: (convKey: string) => readonly string[];
    readonly shortOpenerProbability: number;
    readonly conciseReplyProbability: number;
    readonly maxStreak: number;
    readonly cooledDown: (convKey: string) => boolean;
  },
): Promise<RoundPacingPlan> {
  const convKey = String((await deps.conversationFor(chatKey)).id);
  return planRoundPacing({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    shortOpenerProbability: deps.shortOpenerProbability,
    conciseReplyProbability: deps.conciseReplyProbability,
    maxStreak: deps.maxStreak,
    catchphrases: deps.catchphrasesOf(deps.personaOf(convKey)),
    recentTexts: deps.recentTextsOf(convKey),
    cooledDown: deps.cooledDown(convKey),
    messages,
  });
}

/**
 * 结算：只有真正注入 / 转递了节奏引导的自由拍才进入 1 拍冷却，下一自由拍跳过抽签后清零；
 * 范围外轮（@ 轮 / 私聊 / 回注轮）不动冷却也不打日志。via=router 追加在日志行尾（scripts/itbed/chatlog-replay.ts 仍可统计）。
 */
export function settleRoundPacing(input: {
  readonly chatKey: string;
  readonly convKey: string;
  readonly plan: { readonly pacing: FreeSpeakPacingDecision; readonly catchphrase: CatchphraseSuppressDecision };
  readonly cooledDown: Set<string>;
  readonly via: "direct" | "router";
}): void {
  const { pacing, catchphrase } = input.plan;
  if (pacing.eligible && !isPacingGuided(pacing.kind)) input.cooledDown.delete(input.convKey);
  if (pacing.eligible && isPacingGuided(pacing.kind)) input.cooledDown.add(input.convKey);
  if (!pacing.eligible) return;
  const suffix = input.via === "router" ? " via=router" : "";
  console.log(`[鱼缸] pacing ${input.chatKey} kind=${pacing.kind} effShort=${pacing.effShort.toFixed(2)} effConcise=${pacing.effConcise.toFixed(2)} obsShort=${pacing.obsShort.toFixed(2)} obsConcise=${pacing.obsConcise.toFixed(2)} n=${pacing.historyCount} catchphrase=${catchphrase.suppressed ? "suppress" : "none"} streak=${catchphrase.streak} maxStreak=${catchphrase.maxStreak}${suffix}`);
}
