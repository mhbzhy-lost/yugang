/**
 * 群聊发言策略中间件装配（Spec §3.4）：自由拍前的「要不要开口」闸。
 *
 *  - `modeOf(chatKey)` 热读 engage.policy（off / guide / planner）；`plannerCandidatesOf(chatKey)` 热读
 *    `plannerChainForChat`（models.planner + fallbacks.planner，**绝不隐式回退 main**）；
 *  - off → 直接放行无附注；guide → 按客观场感出附注放行；
 *  - planner → 跑轻量裁判：no_reply 判 skip（不推进已读水位，下一拍补齐未读）；reply 判 allow 并带焦点附注；
 *    无可用模型、候选链解析失败、调用失败、超时、未调工具、任何异常 → **安全降级为 guide 放行**
 *    （`mode: "guide_fallback"`），绝不阻塞群聊、绝不静默丢消息、绝不偷跑 main；
 *  - `evaluate` 自身永不抛错；每拍一行日志 `[fish] policy <chatKey> -> <action> (<mode>: <reason>)`；
 *  - 可选 `onAudit`（宿主接 `createPlannerAuditLogger`）：非空拍决策带唯一 `beatId` 落 `decision` 审计记录（含裁判 TTFT），
 *    放行拍轮回報带同一 `beatId` 与轮结束 `status` 落 `outcome` 记录；人格名经 `personaNameOf` 懒读（500ms 超时护栏），
 *    读失败 / 超时 / 审计抛错绝不影响决策与出站。
 */
import type { EngagePolicyMode } from "../fish-config.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { buildPlannerDecisionRecord, buildPlannerOutcomeRecord, newPlannerBeatId } from "./audit-log.ts";
import { classifyGuideMood, renderGuideGuidance, renderPlannerGuidance } from "./guidance.ts";
import { runEngagePlanner } from "./planner-agent.ts";
import { BOT_SPEAK_KEEP, createSocialStateTracker } from "./social-state.ts";
import type {
  EngagePolicyDecision,
  EngagePolicyEvaluateInput,
  EngagePolicyMiddleware,
  SocialStateSnapshot,
} from "./types.ts";
import type { PlannerAuditRecord } from "./audit-log.ts";

export type {
  BotRoundEvent,
  BotSpeakRecord,
  EngagePolicyDecision,
  EngagePolicyEvaluateInput,
  EngagePolicyMiddleware,
  EngageRoundKind,
  PolicyChatMessage,
  SocialStateSnapshot,
  SocialStateTracker,
} from "./types.ts";
export { createSocialStateTracker, SOCIAL_WINDOW_MS } from "./social-state.ts";
export {
  ENGAGE_PLANNER_AGENT_NAME,
  ENGAGE_PLANNER_TOOL_NAME,
  PLANNER_MAX_STEPS,
  PLANNER_TIMEOUT_MS,
  buildPlannerTask,
  loadEngagePlannerBundle,
  renderObjectiveState,
  renderPlannerSystemPrompt,
  runEngagePlanner,
  validateEngageDecision,
} from "./planner-agent.ts";
export type { EngageDecisionValidation, EngagePlannerDecision, EngagePlannerBundle } from "./planner-agent.ts";
export { classifyGuideMood, renderGuideGuidance, renderPlannerGuidance } from "./guidance.ts";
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
  readonly models: SubagentModels;
  /** 合并后的 messages 视图（prompt/messages.md），`engage_policy_*` 模板唯一来源；宿主传 getter（鱼启动后才可读）。 */
  readonly messages: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly circuit?: ModelCircuitBreaker;
  /** 裁判用量回调（宿主按群记 `system:planner`）。 */
  readonly onUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[]) => void;
  /** 当前群生效人格名（审计记录用）；只在装配了 `onAudit` 且该拍要落审计时才读，读失败按未知处理。 */
  readonly personaNameOf?: (chatKey: string) => string | Promise<string>;
  /** 决策审计回调（宿主接 `createPlannerAuditLogger(PLANNER_LOG_DIR)`）；纯注入，不传则零副作用。 */
  readonly onAudit?: (record: PlannerAuditRecord) => void;
  readonly log?: (line: string) => void;
  readonly agentsRoot?: string;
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
      const result = await runEngagePlanner({
        persona,
        personaEngage,
        modelChain: chain,
        models: deps.models,
        ...(deps.circuit !== undefined ? { circuit: deps.circuit } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        timeoutMs: deps.plannerTimeoutMs,
        ...(deps.agentsRoot !== undefined ? { agentsRoot: deps.agentsRoot } : {}),
        items: input.items,
        recent: input.recent,
        snapshot,
        botSpeaks: tracker.recentBotSpeaks(input.chatKey, BOT_SPEAK_KEEP),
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
      const guidance = renderPlannerGuidance(
        snapshot,
        { angle: decision.angle, targetMsgId: decision.targetMsgId },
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
          beatId: newPlannerBeatId(),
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
        tracker.recordBotRound(chatKey, outcome);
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
  };
}
