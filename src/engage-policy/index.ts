/**
 * 群聊发言策略中间件装配（Spec §3.4）：自由拍前的「要不要开口」闸。
 *
 *  - `modeOf(chatKey)` 热读 engage.policy（off / guide / planner）；`plannerCandidatesOf(chatKey)` 热读
 *    `plannerChainForChat`（models.planner + fallbacks.planner，**绝不隐式回退 main**）；
 *  - off → 直接放行无附注；guide → 按客观场感出附注放行；
 *  - planner → 跑轻量裁判：no_reply 判 skip（不推进已读水位，下一拍补齐未读）；reply 判 allow 并带焦点附注；
 *    无可用模型、候选链解析失败、调用失败、超时、未调工具、任何异常 → **安全降级为 guide 放行**
 *    （`mode: "guide_fallback"`），绝不阻塞群聊、绝不静默丢消息、绝不偷跑 main；
 *  - `evaluate` 自身永不抛错；每拍一行日志 `[fish] policy <chatKey> -> <action> (<mode>: <reason>)`。
 */
import type { EngagePolicyMode } from "../fish-config.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { classifyGuideMood, renderGuideGuidance, renderPlannerGuidance } from "./guidance.ts";
import { runEngagePlanner } from "./planner-agent.ts";
import { BOT_SPEAK_KEEP, createSocialStateTracker } from "./social-state.ts";
import type {
  EngagePolicyDecision,
  EngagePolicyEvaluateInput,
  EngagePolicyMiddleware,
  SocialStateSnapshot,
} from "./types.ts";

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

export interface EngagePolicyDeps {
  /** 按群热读 engage.policy（含 byGroup 覆盖）。 */
  readonly modeOf: (chatKey: string) => EngagePolicyMode;
  /** 按群热读 models.planner 候选链；未配 / 按群 null / 禁用一律空数组。 */
  readonly plannerCandidatesOf: (chatKey: string) => readonly SubagentModelRef[];
  /** 当前群生效人格文本（persona.md + 群聊补丁），只在 planner 模式读取；允许 async（人格生效名来自会话快照）。 */
  readonly personaTextOf: (chatKey: string) => string | Promise<string>;
  readonly models: SubagentModels;
  /** 合并后的 messages 视图（prompt/messages.md），`engage_policy_*` 模板唯一来源；宿主传 getter（鱼启动后才可读）。 */
  readonly messages: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly circuit?: ModelCircuitBreaker;
  /** 裁判用量回调（宿主按群记 `system:planner`）。 */
  readonly onUsage?: (chatKey: string, entries: readonly SubagentUsageEntry[]) => void;
  readonly log?: (line: string) => void;
  readonly agentsRoot?: string;
  /** 测试注入：覆盖 20s 缺省超时。 */
  readonly plannerTimeoutMs?: number;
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
    const now = input.now ?? nowOf();
    let mode: EngagePolicyMode = safeRead(() => deps.modeOf(input.chatKey), "guide");
    if (mode !== "off" && mode !== "guide" && mode !== "planner") mode = "guide";
    const finish = (decision: EngagePolicyDecision): EngagePolicyDecision => {
      try {
        log(`[fish] policy ${input.chatKey} -> ${decision.action} (${decision.mode}: ${decision.reason})`);
      } catch {
        // 日志失败不影响决策
      }
      return decision;
    };

    if (mode === "off") return finish({ action: "allow", mode: "off", reason: "policy_off" });
    // 空拍没有可判断的内容：不跑裁判、不出附注（调用方正常不会传空 items，此处兑底）
    if (input.items.length === 0) return finish({ action: "allow", mode, reason: "empty_beat" });

    const snapshot = tracker.snapshot(input.chatKey, now);
    if (mode === "guide") {
      const mood = classifyGuideMood(snapshot);
      const guidance = renderGuideGuidance(snapshot, messagesOf());
      return finish({
        action: "allow",
        mode: "guide",
        reason: `guide:${mood}`,
        ...(guidance !== undefined ? { guidance } : {}),
      });
    }

    // planner：候选链为空或解析失败 → 降级 guide（不读人格、不触碰模型面）
    const chain = safeRead(() => deps.plannerCandidatesOf(input.chatKey), [] as readonly SubagentModelRef[]);
    if (!Array.isArray(chain) || chain.length === 0) return finish(guideFallback(snapshot, "planner_model_missing"));

    try {
      const persona = await safeReadAsync(() => deps.personaTextOf(input.chatKey), "");
      const result = await runEngagePlanner({
        persona,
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
      if (result.usage.length > 0) {
        try {
          deps.onUsage?.(input.chatKey, result.usage);
        } catch {
          // 用量落账失败不影响决策
        }
      }
      if (!result.ok) return finish(guideFallback(snapshot, result.reason));
      const { decision } = result;
      if (decision.action === "no_reply") {
        tracker.recordPolicySkip(input.chatKey, now);
        return finish({ action: "skip", mode: "planner", reason: decision.reason });
      }
      const guidance = renderPlannerGuidance(
        snapshot,
        { angle: decision.angle, targetMsgId: decision.targetMsgId },
        messagesOf(),
      );
      return finish({
        action: "allow",
        mode: "planner",
        reason: decision.reason,
        ...(guidance !== undefined ? { guidance } : {}),
        ...(decision.targetMsgId !== undefined ? { targetMsgId: decision.targetMsgId } : {}),
        ...(decision.angle !== undefined ? { angle: decision.angle } : {}),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return finish(guideFallback(snapshot, `planner_failed:${detail}`.slice(0, 200)));
    }
  };

  return {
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
    },
    snapshot(chatKey, now) {
      return tracker.snapshot(chatKey, now ?? nowOf());
    },
  };
}
