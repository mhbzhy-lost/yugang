/**
 * 自适应风格软纠偏的宿主侧编排：
 *  - Router 侧预判：正交合成 (活跃模型, 人格 frontmatter) 参数，运行多维检测并输出最多 2 行 styleSignals；
 *  - 轮末闭环结算：仅在 Speaker 轮结束后按 Router 实际落袋且本拍确已武装的子维度推进冷却游标；
 *  - 换页滞回复位：换页成功重置上下文水位时同步清除高水位滞回武装态，保留单调游标不动。
 */
import type { Ledger } from "../egress/ledger.ts";
import { ledgerCasualSentCount, ledgerSentCount } from "../egress/ledger.ts";
import { resolveStylePacing, type ResolvedStylePacing, type StylePacingConfig } from "../fish-config-style-pacing.ts";
import type { PersonaPacingOverrides } from "../prompt/index.ts";
import type { StyleAppliedTag } from "./group-router.ts";
import {
  evaluateStyleSignals,
  formatAdaptiveDedupItems,
  formatAdaptiveRouterStyleSignals,
  type AdaptiveStyleSignals,
  type StylePacingState,
} from "./free-speak-pacing.ts";

export interface RoundPacingPlan {
  readonly signals: AdaptiveStyleSignals;
  readonly resolved: ResolvedStylePacing;
  readonly catchphrases: readonly string[];
  readonly styleLines: readonly string[];
  /** 本拍去重信号涉及的具体词项（宿主渲染自然口语去重提示用）。 */
  readonly dedupItems: readonly string[];
}

export interface RouterPacingConfigSource {
  readonly stylePacing?: StylePacingConfig;
  readonly shortOpenerProbability: number;
  readonly conciseReplyProbability: number;
  readonly catchphraseMaxStreak: number;
  readonly memeCooldownMinutes: number;
}

/**
 * Router 侧预判（群聊非必答自由拍）：正交合成模型与人格参数；若软纠偏总闸关闭返回 undefined。
 */
export async function planRouterPacingForChat(
  chatKey: string,
  deps: {
    readonly conversationFor: (chatKey: string) => Promise<{ readonly id: unknown }>;
    readonly personaOf: (convKey: string) => string;
    readonly catchphrasesOf: (persona: string) => readonly string[];
    readonly pacingOf?: (persona: string) => PersonaPacingOverrides;
    readonly activeModelOf?: () => { readonly providerId: string; readonly modelId: string } | undefined;
    readonly ledgerOf: (convKey: string) => Ledger;
    readonly stateOf: (convKey: string) => StylePacingState | undefined;
    readonly config: RouterPacingConfigSource;
    readonly messages: Readonly<Record<string, string>>;
    readonly now?: number;
  },
): Promise<RoundPacingPlan | undefined> {
  const convKey = String((await deps.conversationFor(chatKey)).id);
  const persona = deps.personaOf(convKey);
  const resolved = resolveStylePacing(deps.config, deps.activeModelOf?.(), deps.pacingOf?.(persona));
  if (!resolved.enabled) return undefined;

  const ledger = deps.ledgerOf(convKey);
  const catchphrases = deps.catchphrasesOf(persona);
  const signals = evaluateStyleSignals({
    isGroup: true,
    isSubagentResult: false,
    roundKind: "answer",
    mentionsBot: false,
    pacing: resolved,
    catchphrases,
    recentEntries: ledger.recent,
    totalEmitted: ledgerSentCount(ledger),
    casualEmitted: ledgerCasualSentCount(ledger),
    promptTokens: ledger.lastPromptTokens,
    lastMemeAt: ledger.lastMemeAt,
    lastReactAt: ledger.lastReact?.at,
    lastVoiceAt: ledger.lastVoiceAt,
    memeCooldownMs: deps.config.memeCooldownMinutes * 60_000,
    now: deps.now,
    state: deps.stateOf(convKey),
  });
  const styleLines = formatAdaptiveRouterStyleSignals({
    signals,
    opportunistic: resolved.opportunistic,
    catchphrases,
    messages: deps.messages,
  });
  const dedupItems = formatAdaptiveDedupItems({ signals, catchphrases, messages: deps.messages });
  return { signals, resolved, catchphrases, styleLines, dedupItems };
}

/**
 * 轮末闭环结算（Speaker 真正完成自由拍后调用）：
 *  - 始终持久化本拍计算出的滞回武装态（singleClauseArmed / cpArmed）；
 *  - 仅当本拍确有信号且 Router 真实输出非空 directive 时，按 applied 覆盖且本拍实触发的子维度推进冷却游标；
 *  - Router 暂缓落袋（directive 为空）时零游标推进，状态维持 ARMED 等下一拍轻话头。
 */
export function settleRoundPacing(input: {
  readonly chatKey: string;
  readonly convKey: string;
  readonly plan: RoundPacingPlan;
  readonly directive?: string;
  readonly applied?: readonly StyleAppliedTag[];
  readonly states: Map<string, StylePacingState>;
  readonly totalEmitted: number;
  readonly casualEmitted: number;
  readonly hardGuard?: boolean;
}): void {
  const { signals, styleLines, resolved } = input.plan;
  if (!signals.eligible) return;

  const state = input.states.get(input.convKey) ?? {};
  state.singleClauseArmed = signals.nextSingleClauseArmed;
  state.cpArmed = signals.nextCpArmed;

  const hasDirective = styleLines.length > 0 && Boolean(input.directive?.trim());
  const effectiveApplied: readonly StyleAppliedTag[] = !hasDirective
    ? []
    : input.applied && input.applied.length > 0
      ? input.applied
      : ["brevity", "dedup"];

  if (effectiveApplied.includes("brevity")) {
    if (signals.brevityKind === "single_clause_deficit") state.singleClause = input.casualEmitted;
    if (signals.modalityHint) state.modality = input.casualEmitted;
  }
  if (effectiveApplied.includes("dedup")) {
    if (signals.cpSuppressed) state.catchphrase = input.totalEmitted;
    if (signals.hotNgrams.startToken || signals.hotNgrams.endToken) {
      state.ngram = input.totalEmitted;
      state.ngramFreshFrom = signals.totalEmittedAtPlan;
    }
  }
  input.states.set(input.convKey, state);

  const appliedLabel = effectiveApplied.length > 0 ? effectiveApplied.join(",") : "none";
  const hotParts = [
    signals.hotNgrams.startToken ? `s:${signals.hotNgrams.startToken}` : "",
    signals.hotNgrams.endToken ? `e:${signals.hotNgrams.endToken}` : "",
  ].filter(Boolean);
  const hotLabel = hotParts.length > 0 ? hotParts.join("+") : "none";
  console.log(
    `[鱼缸] pacing ${input.chatKey} kind=${signals.brevityKind} band=${signals.watermarkBand} shortEma=${signals.shortClauseEma.toFixed(2)} clauseStreak=${signals.multiClauseStreak} needsTiny=${signals.needsTiny ? 1 : 0} cpEma=${signals.cpEma.toFixed(2)} catchphrase=${signals.cpSuppressed ? "suppress" : "none"} streak=${signals.cpStreak} ngram=${hotLabel} applied=${appliedLabel} opt=${resolved.opportunistic ? 1 : 0} hardGuard=${input.hardGuard ? 1 : 0}`,
  );
}

/** 换页成功后复位高水位锁存的滞回武装态（保留单调冷却游标不动）。 */
export function resetHysteresisOnCompact(states: Map<string, StylePacingState>, convKey: string): void {
  const state = states.get(convKey);
  if (!state) return;
  state.singleClauseArmed = false;
  state.cpArmed = false;
}
