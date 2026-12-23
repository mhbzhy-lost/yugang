/**
 * 群聊发言策略中间件装配（Spec §3.4）：自由拍前的「要不要开口」闸。
 *
 *  - `modeOf(chatKey)` 热读 engage.policy（off / guide / planner）；`plannerCandidatesOf(chatKey)` 热读
 *    `plannerChainForChat`（models.planner + fallbacks.planner，**绝不隐式回退 main**）；
 *  - off → 直接放行无附注；guide → 按客观场感出附注放行；
 *  - planner → 跑轻量裁判：no_reply 判 skip（不推进已读水位，下一拍补齐未读）；reply 判 allow 并带焦点附注，
 *    裁判可选给出的说话动作倾向 `move`（五选一）经同一 `[群聊旁听状态]` 尾段传给主鱼（零额外 LLM 调用、不碰 system prompt），
 *    并记进 `tracker.recentMoves` 供下一拍裁判观测「近期说话方式」；放行拍按 beatId 登记 move，轮回报时回填进滑窗风格样本；
 *  - 滑窗偏差闭环（`style-drift.ts`，纯统计零 LLM）：planner 模式懒读当前人格量化资产（`personaStyleProfileOf`）对照最近 10 条
 *    常规闲聊样本，riff / 篇幅超标给裁判 `[客观场感]` 追加客观事实，篇幅 / 招牌词超标给主鱼追加一行提示；
 *    `allowedSignatureTokens` 把人格招牌词从事前风格尾注的连句撞车提醒里放行（招牌词超标时收回）；
 *    无可用模型、候选链解析失败、调用失败、超时、未调工具、任何异常 → **安全降级为 guide 放行**
 *    （`mode: "guide_fallback"`），绝不阻塞群聊、绝不静默丢消息、绝不偷跑 main；
 *  - `evaluate` 自身永不抛错；每拍一行日志 `[fish] policy <chatKey> -> <action> (<mode>: <reason>)`；
 *  - 可选 `onAudit`（宿主接 `createPlannerAuditLogger`）：非空拍决策带唯一 `beatId` 落 `decision` 审计记录（含裁判 TTFT），
 *    放行拍轮回報带同一 `beatId` 与轮结束 `status` 落 `outcome` 记录；人格名经 `personaNameOf` 懒读（500ms 超时护栏），
 *    读失败 / 超时 / 审计抛错绝不影响决策与出站。
 */
import type { EngagePolicyMode } from "../fish-config.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { PersonaStyleProfile } from "../prompt/engage-profile.ts";
import type { PersonaVoiceMatrix } from "../prompt/examples.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { buildPlannerDecisionRecord, buildPlannerOutcomeRecord, newPlannerBeatId } from "./audit-log.ts";
import { classifyGuideMood, renderGuideGuidance, renderPlannerGuidance } from "./guidance.ts";
import {
  computeAllowedPlannerMoves,
  computeStyleDrift,
  renderFishDriftLines,
  renderPlannerDriftNotes,
  scheduleBeatStylePlan,
  type StyleDriftReport,
} from "./style-drift.ts";
import { runEngagePlanner } from "./planner-agent.ts";
import { BOT_SPEAK_KEEP, createSocialStateTracker } from "./social-state.ts";
import { ENGAGE_REPLY_MOVES } from "./types.ts";
import type {
  EngagePolicyDecision,
  EngagePolicyEvaluateInput,
  EngagePolicyMiddleware,
  EngageReplyMove,
  SocialStateSnapshot,
} from "./types.ts";
import type { PlannerAuditRecord } from "./audit-log.ts";

export type {
  BotRoundEvent,
  BotSpeakRecord,
  EngagePolicyDecision,
  EngagePolicyEvaluateInput,
  EngagePolicyMiddleware,
  EngageReplyMove,
  EngageRoundKind,
  PolicyChatMessage,
  SocialStateSnapshot,
  SocialStateTracker,
  StyleSample,
} from "./types.ts";
export { ENGAGE_REPLY_MOVES } from "./types.ts";
export { createSocialStateTracker, RECENT_MOVES_KEEP, SOCIAL_WINDOW_MS } from "./social-state.ts";
export {
  ENGAGE_PLANNER_AGENT_NAME,
  ENGAGE_PLANNER_TOOL_NAME,
  PLANNER_GIF_MAX_FRAMES,
  PLANNER_IMAGE_PREP_MAX_MS,
  PLANNER_INLINE_IMAGE_LIMITS,
  PLANNER_INLINE_IMAGE_MAX,
  PLANNER_MAX_STEPS,
  PLANNER_TIMEOUT_MS,
  buildPlannerTask,
  cleanPeerText,
  cleanPlannerPeerBody,
  collectPlannerImageRefs,
  loadEngagePlannerBundle,
  plannerGifFramesOf,
  renderObjectiveState,
  renderPlannerSystemPrompt,
  runEngagePlanner,
  validateEngageDecision,
} from "./planner-agent.ts";
export type { EngageDecisionValidation, EngagePlannerDecision, EngagePlannerBundle, PlannerImagePlanner } from "./planner-agent.ts";
export { classifyGuideMood, renderGuideGuidance, renderPlannerGuidance } from "./guidance.ts";
export {
  STYLE_DRIFT_DISTRIBUTION_MIN_SAMPLES,
  STYLE_DRIFT_FISH_MAX_LINES,
  STYLE_DRIFT_LENGTH_FACTOR,
  STYLE_DRIFT_LONG_MARGIN,
  STYLE_DRIFT_MIN_SAMPLES,
  STYLE_DRIFT_MOVE_MARGIN,
  STYLE_DRIFT_MULTI_MARGIN,
  STYLE_DRIFT_SHORT_MARGIN,
  STYLE_DRIFT_SIGNATURE_MARGIN,
  computeAllowedPlannerMoves,
  computeStyleDrift,
  hitSignatureTokens,
  iqrRatioOf,
  lengthDriftAppliesTo,
  quantileOf,
  renderFishDriftLines,
  renderPlannerDriftNotes,
  scheduleBeatStylePlan,
} from "./style-drift.ts";
export type { BeatStylePlan, StyleDriftReport } from "./style-drift.ts";
export { STYLE_SAMPLE_MAX_CODEPOINTS, STYLE_WINDOW_KEEP } from "./social-state.ts";
export {
  PLANNER_AUDIT_ITEMS_MAX,
  PLANNER_AUDIT_RETENTION_DAYS,
  PLANNER_AUDIT_VERSION,
  buildPlannerDecisionRecord,
  buildPlannerOutcomeRecord,
  cleanPlannerAuditText,
  createPlannerAuditLogger,
  newPlannerBeatId,
  sweepPlannerAuditLogs,
} from "./audit-log.ts";
export type {
  PlannerAuditRecord,
  PlannerDecisionRecord,
  PlannerOutcomeRecord,
  PlannerRoundStatus,
} from "./audit-log.ts";

/**
 * 审计落盘前读取当前群人格名的超时护栏（毫秒）：人格生效名来自会话快照（可能触发懒加载），超时按未知人格回退，
 * 绝不卡住放行决策与同步写盘（C5）。
 */
export const PERSONA_NAME_TIMEOUT_MS = 500;

/** 放行拍 beatId → move 的 FIFO 上限（放行后尚未回报的轮绝不会有这么多，纯防极端泄漏）。 */
export const BEAT_MOVES_KEEP = 64;

export interface EngagePolicyDeps {
  /** 按群热读 engage.policy（含 byGroup 覆盖）。 */
  readonly modeOf: (chatKey: string) => EngagePolicyMode;
  /** 按群热读 models.planner 候选链；未配 / 按群 null / 禁用一律空数组。 */
  readonly plannerCandidatesOf: (chatKey: string) => readonly SubagentModelRef[];
  /** 当前群生效人格文本（persona.md + 群聊补丁），只在 planner 模式读取；允许 async（人格生效名来自会话快照）。 */
  readonly personaTextOf: (chatKey: string) => string | Promise<string>;
  /**
   * 当前群生效人格的开口倾向（`personas/<名>/engage.md` 正文，只给裁判读）；只在 planner 模式读取，允许 async，
   * 读失败按空串处理（裁判照常跑，只是少了开口倾向参考）。缺省空串（直接调用方零破坏）。
   */
  readonly personaEngageOf?: (chatKey: string) => string | Promise<string>;
  /**
   * 当前群生效人格的量化风格资产（`personas/<名>/engage.md` frontmatter）；只在 planner 模式读取，允许 async，
   * 读失败 / 未提供 / 该人格没写 frontmatter 按 undefined 处理（偏差闭环与招牌词白名单按冷启动不触发）。缺省不读。
   */
  readonly personaStyleProfileOf?: (chatKey: string) => PersonaStyleProfile | undefined | Promise<PersonaStyleProfile | undefined>;
  /**
   * 当前群生效人格的二维原声样板库（`personas/<名>/examples.md`）；只在 planner 模式放行后对口抽样进 tail。
   */
  readonly personaExamplesOf?: (chatKey: string) => PersonaVoiceMatrix | undefined | Promise<PersonaVoiceMatrix | undefined>;
  readonly models: SubagentModels;
  /** 合并后的 messages 视图（prompt/messages.md），`engage_policy_*` 模板唯一来源；宿主传 getter（鱼启动后才可读）。 */
  readonly messages: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly circuit?: ModelCircuitBreaker;
  /** 裁判用量回调（宿主按群记 `system:planner`）。 */
  readonly onUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[]) => void;
  /** 当前群生效人格名（审计记录用）；只在装配了 `onAudit` 且该拍要落审计时才读，读失败按未知处理。 */
  readonly personaNameOf?: (chatKey: string) => string | Promise<string>;
  /** 判定某群友是否命中本群特别关注；仅透传 `[特别关注]` 行头标签给裁判，读失败降级为 false。 */
  readonly isWatched?: (chatKey: string, userId: string | number) => boolean;
  /** 决策审计回调（宿主接 `createPlannerAuditLogger(PLANNER_LOG_DIR)`）；纯注入，不传则零副作用。 */
  readonly onAudit?: (record: PlannerAuditRecord) => void;
  readonly log?: (line: string) => void;
  readonly agentsRoot?: string;
  /** 媒体根目录（`state.config.mediaRoot`）：传了裁判才能直读本拍的 inbound 附图（3 张 / GIF 2 帧预算，准备阶段独立超时）。 */
  readonly mediaRoot?: string;
  readonly sandboxRoot?: string;
  /** 测试注入：覆盖 20s 缺省超时。 */
  readonly plannerTimeoutMs?: number;
  /** 测试注入：覆盖审计落盘前读人格名的 500ms 缺省超时护栏。 */
  readonly personaNameTimeoutMs?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

export function createEngagePolicyMiddleware(deps: EngagePolicyDeps): EngagePolicyMiddleware {
  const tracker = createSocialStateTracker(deps.windowMs !== undefined ? { windowMs: deps.windowMs } : {});
  const nowOf = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  /** 放行拍 beatId → move（FIFO 上限 BEAT_MOVES_KEEP）：轮回报时按 beatId 取回补进滑窗风格样本。 */
  const beatMoveByBeatId = new Map<string, EngageReplyMove>();
  /** 每群最近已注入原声例句 FIFO 去重环（上限 8 条）：优先轮换未用过的对口例句。 */
  const recentExamplesByChat = new Map<string, string[]>();
  const rememberExamples = (chatKey: string, raws: readonly string[]): void => {
    if (raws.length === 0) return;
    const prev = recentExamplesByChat.get(chatKey) ?? [];
    const next = [...prev.filter((r) => !raws.includes(r)), ...raws];
    recentExamplesByChat.set(chatKey, next.slice(-8));
  };
  const rememberBeatMove = (beatId: string, move: EngageReplyMove): void => {
    beatMoveByBeatId.delete(beatId);
    beatMoveByBeatId.set(beatId, move);
    while (beatMoveByBeatId.size > BEAT_MOVES_KEEP) {
      const oldest = beatMoveByBeatId.keys().next().value;
      if (oldest === undefined) break;
      beatMoveByBeatId.delete(oldest);
    }
  };
  /** 文案视图每拍现取（宿主传 getter 时鱼启动后才有对象）；读取失败按空表处理，附注为 undefined。 */
  const messagesOf = (): Readonly<Record<string, string | undefined>> =>
    typeof deps.messages === "function" ? deps.messages() : deps.messages;

  /** 安全读一个热配置：抛错时按「未配置」处理（policy 回落 guide、候选链回落空）。 */
  function safeRead<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch {
      return fallback;
    }
  }

  /** 同 safeRead 的异步版：人格文本读失败按空人格处理（裁判照常跑，只是少了人设参考）。 */
  async function safeReadAsync<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
    try {
      return await read();
    } catch {
      return fallback;
    }
  }

  /**
   * 带超时护栏读取人格名：挂起超过 `personaNameTimeoutMs` 或抛错都按 `fallback` 回退，绝不阻塞决策与审计写盘。
   * 正常返回时清掉定时器，不留下多余 handle。
   */
  async function personaNameWithTimeout(chatKey: string, fallback: string | undefined): Promise<string | undefined> {
    if (deps.personaNameOf === undefined) return undefined;
    const timeoutMs = Math.max(1, deps.personaNameTimeoutMs ?? PERSONA_NAME_TIMEOUT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        safeReadAsync(() => deps.personaNameOf!(chatKey), fallback),
        new Promise<string | undefined>((resolve) => {
          timer = setTimeout(() => resolve(fallback), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const guideFallback = (snapshot: SocialStateSnapshot, reason: string): EngagePolicyDecision => {
    let guidance: string | undefined;
    try {
      guidance = renderGuideGuidance(snapshot, messagesOf());
    } catch {
      guidance = undefined;
    }
    return { action: "allow", mode: "guide_fallback", reason, ...(guidance !== undefined ? { guidance } : {}) };
  };

  /** 滑窗偏差（纯统计）：tracker 未实现 recentStyleSamples / 统计抛错一律按冷启动处理，绝不影响决策。 */
  const driftOf = (chatKey: string, profile: PersonaStyleProfile | undefined): StyleDriftReport => {
    try {
      return computeStyleDrift(tracker.recentStyleSamples?.(chatKey) ?? [], profile, {
        roundSpokeCounts: tracker.recentRoundSpokeCounts?.(chatKey),
      });
    } catch {
      return { active: false };
    }
  };

  const evaluate = async (input: EngagePolicyEvaluateInput): Promise<EngagePolicyDecision> => {
    const startedAt = Date.now();
    const now = input.now ?? nowOf();
    let mode: EngagePolicyMode = safeRead(() => deps.modeOf(input.chatKey), "guide");
    if (mode !== "off" && mode !== "guide" && mode !== "planner") mode = "guide";
    const audit = typeof deps.onAudit === "function" ? deps.onAudit : undefined;
    /**
     * 决策收尾：每拍一行日志；带 beatId 的决策经 onAudit 落审计（人格名懒读、失败按未知；审计抛错绝不影响决策）。
     * 耗时按真实墙钟从 evaluate 入口计，不受注入的逻辑时钟影响。
     */
    const finish = async (
      decision: EngagePolicyDecision,
      ctx: {
        readonly snapshot: SocialStateSnapshot;
        readonly model?: string;
        readonly usage?: readonly SubagentUsageEntry[];
        readonly ttftMs?: number;
      },
    ): Promise<EngagePolicyDecision> => {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      try {
        log(`[fish] policy ${input.chatKey} -> ${decision.action} (${decision.mode}: ${decision.reason})`);
      } catch {
        // 日志失败不影响决策
      }
      if (audit === undefined || decision.beatId === undefined) return decision;
      // 人格名懒读且带超时护栏：挂起 / 抛错按未知处理，审计照常同步落盘
      const persona = await personaNameWithTimeout(input.chatKey, undefined);
      try {
        audit(buildPlannerDecisionRecord({
          beatId: decision.beatId,
          ts: now,
          chatKey: input.chatKey,
          ...(persona !== undefined ? { persona } : {}),
          mode: decision.mode,
          action: decision.action,
          reason: decision.reason,
          ...(decision.targetMsgId !== undefined ? { targetMsgId: decision.targetMsgId } : {}),
          ...(decision.angle !== undefined ? { angle: decision.angle } : {}),
          ...(decision.move !== undefined ? { move: decision.move } : {}),
          elapsedMs,
          ...(ctx.model !== undefined ? { model: ctx.model } : {}),
          ...(ctx.usage !== undefined && ctx.usage.length > 0 ? { usage: ctx.usage } : {}),
          ...(ctx.ttftMs !== undefined ? { ttftMs: ctx.ttftMs } : {}),
          snapshot: ctx.snapshot,
          recentCount: input.recent.length,
          items: input.items,
        }));
      } catch {
        // 审计落盘失败绝不影响决策
      }
      return decision;
    };

    // 空拍没有可判断的内容：不跑裁判、不出附注、不写审计、不分配 beatId（任何模式同义；调用方正常不会传空 items，此处兜底）
    if (input.items.length === 0) {
      return finish({ action: "allow", mode, reason: "empty_beat" }, { snapshot: tracker.snapshot(input.chatKey, now) });
    }

    if (mode === "off") {
      return finish(
        { action: "allow", mode: "off", reason: "policy_off", beatId: newPlannerBeatId() },
        { snapshot: tracker.snapshot(input.chatKey, now) },
      );
    }

    const snapshot = tracker.snapshot(input.chatKey, now);
    if (mode === "guide") {
      const mood = classifyGuideMood(snapshot);
      const guidance = renderGuideGuidance(snapshot, messagesOf());
      return finish(
        {
          action: "allow",
          mode: "guide",
          reason: `guide:${mood}`,
          ...(guidance !== undefined ? { guidance } : {}),
          beatId: newPlannerBeatId(),
        },
        { snapshot },
      );
    }

    // planner：候选链为空或解析失败 → 降级 guide（不读人格、不触碰模型面）
    const chain = safeRead(() => deps.plannerCandidatesOf(input.chatKey), [] as readonly SubagentModelRef[]);
    if (!Array.isArray(chain) || chain.length === 0) {
      return finish({ ...guideFallback(snapshot, "planner_model_missing"), beatId: newPlannerBeatId() }, { snapshot });
    }

    try {
      const persona = await safeReadAsync(() => deps.personaTextOf(input.chatKey), "");
      // 人格开口倾向（engage.md）只给裁判读；未提供 / 读失败按空串处理
      const personaEngage = deps.personaEngageOf !== undefined ? await safeReadAsync(() => deps.personaEngageOf!(input.chatKey), "") : "";
      // 滑窗偏差闭环：人格量化资产（engage.md frontmatter）对照最近常规闲聊样本，纯统计、零 LLM；读失败按冷启动不触发
      const profile = deps.personaStyleProfileOf !== undefined
        ? await safeReadAsync<PersonaStyleProfile | undefined>(() => deps.personaStyleProfileOf!(input.chatKey), undefined)
        : undefined;
      const samples = tracker.recentStyleSamples?.(input.chatKey) ?? [];
      const roundSpokeCounts = tracker.recentRoundSpokeCounts?.(input.chatKey);
      const drift = driftOf(input.chatKey, profile);
      const allowedMoves = computeAllowedPlannerMoves(samples, snapshot.recentMoves, profile);
      const result = await runEngagePlanner({
        persona,
        personaEngage,
        driftNotes: renderPlannerDriftNotes(drift, profile),
        allowedMoves,
        modelChain: chain,
        models: deps.models,
        ...(deps.circuit !== undefined ? { circuit: deps.circuit } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        timeoutMs: deps.plannerTimeoutMs,
        ...(deps.agentsRoot !== undefined ? { agentsRoot: deps.agentsRoot } : {}),
        ...(deps.mediaRoot !== undefined ? { mediaRoot: deps.mediaRoot } : {}),
        ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
        chatKey: input.chatKey,
        items: input.items,
        recent: input.recent,
        snapshot,
        botSpeaks: tracker.recentBotSpeaks(input.chatKey, BOT_SPEAK_KEEP),
        ...(deps.isWatched !== undefined
          ? { isWatched: (userId: string | number) => safeRead(() => deps.isWatched!(input.chatKey, userId), false) }
          : {}),
      });
      const plannerCtx = {
        snapshot,
        ...(result.model !== undefined ? { model: result.model } : {}),
        ...(result.usage.length > 0 ? { usage: result.usage } : {}),
        ...(result.ttftMs !== undefined ? { ttftMs: result.ttftMs } : {}),
      };
      if (result.usage.length > 0) {
        try {
          deps.onUsage?.(input.chatKey, result.usage);
        } catch {
          // 用量落账失败不影响决策
        }
      }
      if (!result.ok) {
        return finish({ ...guideFallback(snapshot, result.reason), beatId: newPlannerBeatId() }, plannerCtx);
      }
      const { decision } = result;
      if (decision.action === "no_reply") {
        tracker.recordPolicySkip(input.chatKey, now);
        return finish({ action: "skip", mode: "planner", reason: decision.reason, beatId: newPlannerBeatId() }, plannerCtx);
      }
      // 说话动作倾向记进近期列表（供下一拍裁判看「近期说话方式」）：旧 tracker / 测试桩没实现时跳过，失败也不影响放行
      if (decision.move !== undefined) {
        try {
          tracker.recordPlannerMove?.(input.chatKey, decision.move);
        } catch {
          // 统计失败不影响决策
        }
      }
      const beatId = newPlannerBeatId();
      // 放行拍登记 move：轮回报（onRoundFinished）按 beatId 取回补进滑窗风格样本，供偏差闭环按动作分组统计
      if (decision.move !== undefined) rememberBeatMove(beatId, decision.move);
      const matrix = deps.personaExamplesOf !== undefined
        ? await safeReadAsync<PersonaVoiceMatrix | undefined>(() => deps.personaExamplesOf!(input.chatKey), undefined)
        : undefined;
      const stylePlan = scheduleBeatStylePlan({
        samples,
        roundSpokeCounts,
        profile,
        move: decision.move,
        matrix,
        recentUsedExamples: new Set(recentExamplesByChat.get(input.chatKey) ?? []),
        peerTexts: input.items.map((m) => m.text),
        messages: messagesOf(),
      });
      rememberExamples(input.chatKey, stylePlan.pickedRawExamples);
      const guidance = renderPlannerGuidance(
        snapshot,
        {
          angle: decision.angle,
          targetMsgId: decision.targetMsgId,
          move: decision.move,
          extraLines: stylePlan.guidanceLines,
          omitAngle: stylePlan.tier === "tiny",
        },
        messagesOf(),
      );
      return finish(
        {
          action: "allow",
          mode: "planner",
          reason: decision.reason,
          ...(guidance !== undefined ? { guidance } : {}),
          ...(decision.targetMsgId !== undefined ? { targetMsgId: decision.targetMsgId } : {}),
          ...(decision.angle !== undefined ? { angle: decision.angle } : {}),
          ...(decision.move !== undefined ? { move: decision.move } : {}),
          scheduledSlot: stylePlan.tier,
          ...(allowedMoves.length < ENGAGE_REPLY_MOVES.length ? { allowedMoves } : {}),
          ...(stylePlan.envelope !== undefined ? { styleEnvelope: stylePlan.envelope } : {}),
          beatId,
        },
        plannerCtx,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return finish({ ...guideFallback(snapshot, `planner_failed:${detail}`.slice(0, 200)), beatId: newPlannerBeatId() }, { snapshot });
    }
  };

  return {
    ...(tracker.allocateSpeakSeq ? { allocateSpeakSeq: () => tracker.allocateSpeakSeq!() } : {}),
    evaluate,
    onInbound(chatKey, event) {
      try {
        tracker.recordInbound(chatKey, event);
      } catch {
        // 统计失败不影响入站
      }
    },
    onRoundFinished(chatKey, outcome) {
      try {
        // 放行拍回填 Planner 给的 move（调用方已带 move 时以其为准），滑窗风格样本才能按动作分组统计 riff 占比
        const move = outcome.beatId !== undefined ? beatMoveByBeatId.get(outcome.beatId) : undefined;
        tracker.recordBotRound(chatKey, move !== undefined && outcome.move === undefined ? { ...outcome, move } : outcome);
      } catch {
        // 统计失败不影响出站
      }
      // 放行拍的轮回报：带 beatId 时落 outcome 审计（spokeCount=0 即「放行却沉默」）；审计失败绝不影响出站
      if (deps.onAudit !== undefined && outcome.beatId !== undefined) {
        try {
          deps.onAudit(buildPlannerOutcomeRecord({
            beatId: outcome.beatId,
            at: outcome.at,
            chatKey,
            spokeCount: outcome.spokeCount,
            ...(outcome.spokenTexts !== undefined && outcome.spokenTexts.length > 0 ? { firstSpoken: outcome.spokenTexts[0] } : {}),
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          }));
        } catch {
          // 审计落盘失败绝不影响出站
        }
      }
    },
    snapshot(chatKey, now) {
      return tracker.snapshot(chatKey, now ?? nowOf());
    },

    allowedSignatureTokens(chatKey, profile) {
      if (profile === undefined || profile.signatureTokens.length === 0) return [];
      // 招牌词当前窗口已超标：收回白名单，交还 style-hint 的连句撞车提醒（与主鱼收到的 drift_signature 提示同拍口径）
      if (driftOf(chatKey, profile).signatureOver === true) return [];
      return [...profile.signatureTokens];
    },
  };
}
