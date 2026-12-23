/**
 * 群聊发言策略中间件（engage-policy）的类型面。
 *
 * 位置：自由拍（`submitShardRound`）在把一批新消息交给主鱼之前，先问一句「这拍要不要开口」。
 * 决策只有两种：`allow`（照常交给主鱼，可附带一段宿主附注）或 `skip`（本拍不惊动主鱼，不推进已读水位，
 * 下一拍把跳过的未读补齐）。任何异常、缺模型、裁判失败都只能落到 `allow`，绝不阻塞群聊、绝不丢消息。
 */
import type { RecentChatMessage } from "../channel/debounce.ts";
import type { EngagePolicyMode } from "../fish-config.ts";
import type { PersonaStyleProfile } from "../prompt/engage-profile.ts";
import type { VoiceLengthTier } from "../prompt/examples.ts";

/** 当拍动态出口风格软门禁包络（与 `src/egress/style-envelope.ts` 共享同一定义，保持干净类型闭包）。 */
export interface BeatEgressEnvelope {
  readonly tier: VoiceLengthTier;
  readonly maxSegments?: number;
  readonly maxChars?: number;
  readonly splitBurstMinChars?: number;
  readonly blockRhetoric?: boolean;
  readonly blockMetaphor?: boolean;
  readonly peerTexts?: readonly string[];
  readonly forbidBubbles?: readonly string[];
}

/** 策略层可见的一条群聊消息：`RecentChatMessage` + 合集标记（合集父消息不进裁判的近期旁白）。 */
export type PolicyChatMessage = RecentChatMessage & { readonly hasForward?: boolean };

/**
 * Planner 放行时给主鱼的「说话动作倾向」五选一（`react` 直觉反应 / `ask` 随口追问 / `chime` 大白话附和 /
 * `riff` 接梗吐槽 / `answer` 正经回答或温柔展开）：只经 `[群聊旁听状态]` 尾段传给主鱼，零额外 LLM 调用、不碰 system prompt。
 */
export const ENGAGE_REPLY_MOVES = ["react", "ask", "chime", "riff", "answer"] as const;
export type EngageReplyMove = (typeof ENGAGE_REPLY_MOVES)[number];

/** 客观社交场感快照（纯统计，渲染只读、不写库）。 */
export interface SocialStateSnapshot {
  /** 近 windowMs 鱼发言轮数（spokeCount > 0 的轮）。 */
  readonly botSpeaksInWindow: number;
  /** 近 windowMs 群友消息条数。 */
  readonly peerMsgsInWindow: number;
  /** 鱼发言占同期总发言（轮 + 条）的百分比，0–100 整数；无数据为 0。 */
  readonly botSharePercent: number;
  /** 距上次鱼发言的毫秒数；`undefined` = 本进程尚无发言记录。 */
  readonly msSinceLastBotSpeak: number | undefined;
  /** 鱼上次发言之后群友新消息条数。 */
  readonly peerMsgsSinceLastBotSpeak: number;
  /** 连续静默拍（ambient 轮零发言）+ 连续跳过拍（policy skip）之和；鱼一发言清零。 */
  readonly consecutiveQuietBeats: number;
  /** 滑窗内与同一群友连续 1v1 交替来回轮数（第三人插话 / anon / 无交替时为 0）。 */
  readonly soloExchangeTurns: number;
  /** 仅 `soloExchangeTurns > 0` 时存在：当前 1v1 对话群友 ID。 */
  readonly soloExchangePeerId?: string;
  /** 最近几拍 Planner 放行时用过的 `move`（旧 → 新，最多 `RECENT_MOVES_KEEP` 条）；为空时省略（既有快照兼容）。 */
  readonly recentMoves?: readonly EngageReplyMove[];
}

/** 鱼出站摘要（供裁判近期上下文穿插；单条截断）。 */
export interface BotSpeakRecord {
  readonly at: number;
  readonly text: string;
}

/** 自由拍轮次类型（与 rounds.ts 的 roundKind 对齐）。 */
export type EngageRoundKind = "answer" | "ambient" | "injection" | "news";

/**
 * 滑窗风格样本（供偏差闭环 `computeStyleDrift` 对照人格量化资产）：只收常规闲聊出站的单行首句
 * （ambient 轮、非 answer、单行、无链接、码点 ≤ 180），按群保最新 `STYLE_WINDOW_KEEP` 条，不随时间出窗。
 */
export interface StyleSample {
  readonly at: number;
  /** 首条有效短文本的码点数。 */
  readonly chars: number;
  /** 该轮 Planner 放行时的说话动作倾向（@ 轮 / guide 放行 / 裁判未给时缺省）。 */
  readonly move?: EngageReplyMove;
  readonly text: string;
  /** 仅单轮拆成 ≥ 2 条合格短文本时附带：各条有效文本的码点数（单条时不挂该键，保既有形状）。 */
  readonly messageChars?: readonly number[];
  /** 仅单轮拆成 ≥ 2 条合格短文本时附带：各条有效文本原文，供招牌词按气泡与末句精确统计。 */
  readonly messageTexts?: readonly string[];
  /** 仅该轮任一有效文本命中鱼八股四特征时为 true（未命中时省略键，保既有快照干净）。 */
  readonly rhetoric?: boolean;
  /** 仅该轮任一有效文本命中三家族比喻/设喻时为 true（未命中时省略键）。 */
  readonly metaphor?: boolean;
}

export interface BotRoundEvent {
  readonly at: number;
  /** 本轮首次 `say_*` 真正入队时刻（缺省回退 `at`）：避免轮收尾晚于群友抢答导致 P→B→P 错序为 P→P→B。 */
  readonly firstSpeakAt?: number;
  /** 本轮首次 `say_*` 入队时分配的单调序号（与 `recordInbound` 共享计数）：解决同毫秒抢答排序错位。 */
  readonly firstSpeakSeq?: number;
  readonly kind: EngageRoundKind;
  /** 本轮真正入队出站的 say_* 调用次数（被拒调用不计）。 */
  readonly spokeCount: number;
  /** 本轮真正入队出站的极简摘要（顺序即出站顺序）。 */
  readonly spokenTexts?: readonly string[];
  /** 本拍群友原文（供风格样本精确检测 quoted_echo / prefix_parrot）。 */
  readonly peerTexts?: readonly string[];
  /** 该轮 Planner 放行时的说话动作倾向（中间件按 beatId 回填后透传给 tracker，供滑窗风格样本记录）。 */
  readonly move?: EngageReplyMove;
  /** 自由拍放行时由 `submitRound` 透传的策略决策 `beatId`（@ 轮 / 自主浏览轮等非策略放行轮不带），供审计日志关联「放行 → 是否开口」。 */
  readonly beatId?: string;
  /**
   * 轮结束状态：`done` 正常结束；`error` 模型报错 / 轮前异常 / 候选链全失败；`aborted` 提交被中止（pi-durable 以 `reason: "aborted"` 结算）。
   * 审计据此把「模型选择沉默」与「报错」分开，异常轮不计入 silent_allow；缺省视为正常结束（旧调用方 / 旧日志兼容）。
   */
  readonly status?: "done" | "error" | "aborted";
}

/** 客观社交场感追踪器：按群隔离、滑窗统计，纯内存。 */
export interface SocialStateTracker {
  /** 滑窗长度（毫秒），缺省 10 分钟。 */
  readonly windowMs: number;
  /** 分配单调交互序号（供首次 `say_*` 入队时记录，与 `recordInbound` 同源消除同毫秒乱序）。 */
  allocateSpeakSeq?(): number;
  recordInbound(chatKey: string, event: { at: number; repliedToBot?: boolean; userId?: string }): void;
  recordBotRound(chatKey: string, event: BotRoundEvent): void;
  recordPolicySkip(chatKey: string, at: number): void;
  /** 记录本拍 Planner 放行用的说话动作倾向（可选：旧宿主 / 测试桩不实现时中间件跳过）。 */
  recordPlannerMove?(chatKey: string, move: EngageReplyMove): void;
  /** 最近若干条常规闲聊风格样本（旧 → 新，最多 `STYLE_WINDOW_KEEP` 条；可选：旧 tracker / 测试桩不实现时偏差闭环按冷启动处理）。 */
  recentStyleSamples?(chatKey: string): readonly StyleSample[];
  /** 最近若干轮 ambient 非 answer 开口轮的 spokeCount（含纯图/纯表情包轮，旧 → 新，最多 `STYLE_WINDOW_KEEP` 条）。 */
  recentRoundSpokeCounts?(chatKey: string): readonly number[];
  snapshot(chatKey: string, now?: number): SocialStateSnapshot;
  /** 最近出站摘要（时间升序，最多 `limit` 条、保最新）。 */
  recentBotSpeaks(chatKey: string, limit?: number): readonly BotSpeakRecord[];
}

export interface EngagePolicyEvaluateInput {
  readonly chatKey: string;
  /** 本拍增量新消息（已过滤已读水位）。 */
  readonly items: readonly PolicyChatMessage[];
  /** 本拍冻结的近期群聊快照（含跳过拍留下的未读）。 */
  readonly recent: readonly PolicyChatMessage[];
  readonly now?: number;
  readonly signal?: AbortSignal;
}

export interface EngagePolicyDecision {
  readonly action: "allow" | "skip";
  /** 实际生效的策略：配置模式，或 `guide_fallback`（planner 无模型 / 失败后的安全降级）。 */
  readonly mode: EngagePolicyMode | "guide_fallback";
  /** 机器可读原因（日志用）：`policy_off` / `guide:<dense|quiet|neutral>` / `planner_model_missing` / `planner_failed:<…>` / `planner_no_decision` / 裁判给出的 reason。 */
  readonly reason: string;
  /** 拼进当轮 user content 尾部的 `[群聊旁听状态]` 宿主附注；无则不拼。 */
  readonly guidance?: string;
  readonly targetMsgId?: string;
  readonly angle?: string;
  /** Planner 放行时给出的说话动作倾向（裁判未给 / 非 planner 放行时省略）。 */
  readonly move?: EngageReplyMove;
  /** 宿主欠账调度选定的节奏档位（planner 放行时挂上）。 */
  readonly scheduledSlot?: VoiceLengthTier;
  /** 裁判当拍动态裁剪后的合法 move 集合（仅发生裁剪时挂上）。 */
  readonly allowedMoves?: readonly EngageReplyMove[];
  /** 挂给自由拍 `RoundTrigger` 的当拍动态出口风格包络（1-Strike Fail-Open 软门禁消费）。 */
  readonly styleEnvelope?: BeatEgressEnvelope;
  /** 本拍唯一 ID（空拍 `empty_beat` 不分配）：决策审计 `decision` 记录与放行后轮回报 `outcome` 记录靠它关联。 */
  readonly beatId?: string;
}

/** 群聊发言策略中间件：自由拍前的「要不要开口」闸。 */
export interface EngagePolicyMiddleware {
  /** 分配单调交互序号（供 `rounds.ts` 首次 `say_*` 入队时记录，消除同毫秒抢答错序）。 */
  allocateSpeakSeq?(): number;
  evaluate(input: EngagePolicyEvaluateInput): Promise<EngagePolicyDecision>;
  onInbound(chatKey: string, event: { at: number; repliedToBot?: boolean; userId?: string }): void;
  onRoundFinished(chatKey: string, outcome: BotRoundEvent): void;
  snapshot(chatKey: string, now?: number): SocialStateSnapshot;
  /**
   * 事前风格尾注的招牌词白名单：`profile.signatureTokens` 非空且当前滑窗未判招牌词超标时返回它，否则空数组
   * （超标时交还 style-hint 的连句撞车提醒）。可选：旧宿主 / 测试桩不实现时 rounds.ts 按空数组处理。
   */
  allowedSignatureTokens?(chatKey: string, profile?: PersonaStyleProfile): readonly string[];
}
