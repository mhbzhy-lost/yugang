/**
 * engage 状态机：自由活动模式是唯一的搭话机制（2026-11-06 合并，开窗两态已退役）。
 *
 * 所有 GROUPS 群恒可搭话：非 @（free_pass）消息不走按发送者的 debounce/burst 管线，
 * 由宿主路由进这里的 shard 收集器（collectShard，相位懒建总是收），每 freeSeconds
 * （缺省 60 秒，1 秒 tick 现读配置比对——热改下一拍生效）一拍，把这一拍收集的
 * **全部发送者**消息合成一轮交给 onShard 提交（ambient 轮，多发送者逐行渲染）。
 *
 * 背压：到期时会话忙（在途轮 / 换页 / 收图）就不提交，消息累积并入下一拍——绝不丢、
 * 绝不并发提交；提交失败（onShard 抛错 / Promise reject）同样把整拍原子回收进收集器
 * 并入下一拍。有正在攒的 @ 组时 yieldTo 返回 true，本拍让行（@ 必答轮优先，消息顺延）。
 *
 * 单拍超限（engage.freeBatchMax，缺省 50）在收集时丢最旧并计数，flush 时留一行日志
 * ——这是唯一的有损点（防爆闸）。
 *
 * 自主开口（2026-12-15：按小时期望次数改造）：消息拍与静默计时是两套正交逻辑，各自推进。
 * 每个群维护一条「纯安静静默计时」：engage.freeBrowsePerHour（缺省 1，0 = 恒关）是纯安静
 * 非禁言状态下每小时期望自主开口次数，基准间隔 M = 3_600_000 / rate，每次采样目标间隔
 * T = M · (1 + (2r − 1) · FREE_BROWSE_JITTER) ∈ [0.7M, 1.3M]（±30% 均匀抖动，长期期望频率
 * 严格等于 rate）。静默累计到 T 即开门并回调 onFreeIdle（宿主提交「主动交流机会」轮），
 * 开门瞬间立即清空计时器（无余数结转、无欠账），下一 tick 重新采样。群聊活跃——自由拍放行
 * （onShard 非 "skipped"）、yieldTo 让行、宿主经 noteActivity 报告的 @ 轮 / ambient 轮等一切
 * 非自主浏览轮——顺手清零静默计时并作废浏览门；非 @ 消息在 shard 缓冲等待拍到期及 onShard
 * 评估期间只暂停静默计时不重置，若策略判 skip（onShard 返回 "skipped"）则保留已累计静默继续
 * 计时，不被零星跳拍消息反复打断。会话忙与宵禁时段（本地 02:00–09:00）同样只暂停不重置
 * （不欠账也不补发）；单次 tick 的 dt 封顶 10 秒，休眠跳跃 /
 * 解忙首 tick 不会一次性累满。windowId 用 free- 前缀（chatKey+时刻 sha256 派生），语义只是
 * 「此刻的浏览授权」，下一次群聊活跃即作废；宿主与工具侧经 videoBrowseGateOf 查询（纯观测，
 * fail closed）。
 *
 * 相位与收集器都只活在内存里：重启丢弃在途拍（宁少说一句，不补陈年旧话），
 * stop 清掉全部并留日志。
 *
 * 拍末尾静默防硬切（2026-12-21 / 2026-12-25 解耦短拍尾窗）：满 freeSeconds 准备出拍时，若收集器里最近 settleMs 内
 * 刚收到消息，本 tick 顺延不切拍（唯一不推进 lastBeatAt 的早退路径）；普通尾窗取 min(FREE_BEAT_SETTLE_MS, floor(拍长 * 0.6))，
 * 末条命中 isLikelyIncompleteMessage 时自适应顺延至 max(baseSettleMs, FREE_BEAT_INCOMPLETE_SETTLE_MS)；
 * 自满拍起顺延触达 FREE_BEAT_MAX_SETTLE_DELAY_MS（缺省受拍长封顶）硬上限即准时出拍，热聊持续来消息也不会饿死。
 * 判据只用状态机 now() 记的 lastCollectAt，绝不读 message.at。
 *
 * 平台无关（src/channel/）：群白名单经 engageGroupsIncludes 按 parseChatAddress 解析，
 * `qq:group:123` 与 `wechat:group:room1@chatroom` 同样识别，userId 接受 string | number。
 */
import { createHash } from "node:crypto";
import { parseChatAddress, type PlatformId } from "./address.ts";
import { isCurfewAt } from "./curfew.ts";
import { isLikelyIncompleteMessage } from "./incomplete-turn.ts";
import { VIDEO_TOPICS } from "../external/video-browse.ts";
import type { BypassPayload, MediaOnlyKind, QuotedMessage } from "./types.ts";

/** 自主开口间隔的均匀抖动幅度（±30%）：T = M · (1 + (2r − 1) · JITTER) ∈ [0.7M, 1.3M]。 */
export const FREE_BROWSE_JITTER = 0.3;
/** engage.freeBrowsePerHour 缺省：纯安静状态下平均每小时 1 次自主开口。 */
export const DEFAULT_FREE_BROWSE_PER_HOUR = 1;
/** 主动轮冷场防插队闸（毫秒）：周期时钟到点后，需距群里最近一条消息安静满此时长才开门，绝不在热聊时插视频。 */
export const FREE_BROWSE_QUIET_MS = 12 * 60_000;
/** 单次 tick 可累计的静默时长上限（毫秒）：封顶休眠跳跃 / 解忙首 tick 的时钟步进。 */
const MAX_TICK_DT_MS = 10_000;
/** 拍末尾静默防硬切的静默阈值（毫秒）：满拍时收集器里最近这段时间内刚收到消息就顺延等静默再切拍（缺省受 floor(拍长 * 0.6) 封顶）。 */
export const FREE_BEAT_SETTLE_MS = 8_000;
/** 末条明显话没说完时的自适应静默阈值（毫秒）：在基础尾窗之上至少等到该时长，仍受右侧 maxDelayMs 硬上限兜底。 */
export const FREE_BEAT_INCOMPLETE_SETTLE_MS = 14_000;
/** 顺延硬上限（毫秒）：自满拍起最多顺延这么久，热聊里持续来消息也必须准时出拍不饿死（缺省受拍长封顶）。 */
export const FREE_BEAT_MAX_SETTLE_DELAY_MS = 20_000;

/** 群白名单：旧形态 readonly string[] 只认 QQ 群；多平台形态按平台各看各的名单。 */
export type EngageGroups = readonly string[] | Partial<Record<PlatformId, readonly string[]>>;

function groupsByPlatformOf(groups: EngageGroups): groups is Partial<Record<PlatformId, readonly string[]>> {
  return !Array.isArray(groups);
}

/** 某平台可搭话的群名单：旧数组形态只认 QQ（其它平台恒为空）；对象形态缺省平台 = 没有。 */
function allowedGroupsOf(groups: EngageGroups, platform: PlatformId): readonly string[] {
  if (groupsByPlatformOf(groups)) return groups[platform] ?? [];
  return platform === "qq" ? groups : [];
}

/** 群白名单判定：chatKey 形如 `platform:group:<id>`（含人格后缀也认），群 id 在该平台名单内才算命中；
 *  非群会话 / 非法键恒 false；空名单（或缺省平台）= 没有可搭话的群。 */
export function engageGroupsIncludes(groups: EngageGroups, chatKey: string): boolean {
  const address = parseChatAddress(chatKey);
  if (address === undefined || address.kind !== "group") return false;
  return allowedGroupsOf(groups, address.platform).includes(address.id);
}

/** shard 收集器里的一条：多带 pos: / neg: 直通段（沿用整组语义，整拍同类逗号合并），
 *  以及批内回复关系（replyIds 渲染 [回复了m:id]，quoted 在列表后渲染 [引用原文]）。 */
export interface EngageShardItem {
  arrivalSeq?: number;
  messageId?: number | string;
  userId: string | number;
  nickname: string;
  text: string;
  at: number;
  /** 纯媒体消息形态（解析层透传）。 */
  mediaOnly?: MediaOnlyKind;
  /** 结构化图片引用（由入站管线从 msg.images 填入，避免 Router 从正文正则猜路径）。 */
  imageRefs?: readonly string[];
  payload?: BypassPayload;
  replyIds?: readonly string[];
  quoted?: QuotedMessage;
  videoRefs?: readonly string[];
  /** 这条 @ 的其他人（不含 @鱼/@全体）：批内渲染「接收对象是…，不是你」。 */
  mentionTargets?: readonly string[];
  /** 发言人在本群的管理身份 / 专属头衔（入站管线补齐后透传；渲染 `[群主]` / `[管理员]` / `[头衔:…]`）。 */
  senderRole?: "owner" | "admin" | "member";
  senderTitle?: string;
}

/** 每 tick 现读的拍参数（宿主从 fishConfig().config 现取）。 */
export interface EngageTickConfig {
  /** 拍长（秒，engage.freeSeconds）：缺省 60，每 tick 现读热生效。 */
  freeSeconds?: number;
  /** 纯安静非禁言状态下每小时期望自主开口次数（engage.freeBrowsePerHour）：缺省 1，允许小数不取整；0 = 恒关。 */
  freeBrowsePerHour?: number;
  /** 单拍收集上限（条，engage.freeBatchMax）：缺省 50，超出丢最旧并计数。 */
  freeBatchMax?: number;
}

/** 自主门（onFreeIdle 回调与 videoBrowseGateOf 观测共用）：到点即 open: true，没有「掷了但没开」的门。 */
export interface FreeBrowseGate {
  windowId: string;
  topic: string;
  open: true;
}

export type EngageTimer = ReturnType<typeof setTimeout>;

export interface EngageNextDeps {
  /** 可搭话群的全量会话键（各平台 `platform:group:<id>`）：状态机只为这些群维护相位；空名单 = 没有可搭话的群。 */
  groups(): readonly string[];
  /** 会话忙（在途轮 / 换页 / 收图）：忙时本拍作废（消息留到下一拍）；静默计时暂停不累计、不到点。 */
  busy(chatKey: string): boolean;
  /** 拍到期回调：把这拍收集的全部 free_pass 消息合成一轮 ambient 提交（宿主实现）。
   *  返回 "skipped" 表示本拍被策略层跳过（未送主鱼），保留静默自主计时不重置；其余返回视为已受理，顺手清零静默计时与浏览门。
   *  提供了 shard 机制才生效；不提供时 collectShard 恒 false（宿主丢弃并留日志）。 */
  onShard?(chatKey: string, messages: readonly EngageShardItem[]): void | "skipped" | Promise<void | "skipped">;
  /** 静默计时到点时的回调：宿主提交「主动交流机会」轮（browseWindow/browseTopic 用传进来的 gate）。
   *  门只在纯安静累计到采样间隔时开；忙 / 让行 / 禁言 / 有未读消息时计时不会走到点，不回调。 */
  onFreeIdle?(chatKey: string, gate: FreeBrowseGate): void | Promise<void>;
  /** 本拍是否让行（有正在攒的 @ 组）：true 时本拍不提交，消息顺延到下一拍；让行 tick 顺手清零静默计时。 */
  yieldTo?(chatKey: string): boolean;
  /** 每 tick 现读（带 chatKey，支持按群覆盖）：拍长与自主开口频率都从这里来（每群每 tick 只读一次）。 */
  config(chatKey: string): EngageTickConfig;
  now?: () => number;
  setTimer?: (flush: () => void, ms: number) => EngageTimer;
  clearTimer?: (timer: EngageTimer) => void;
  /** tick 周期（默认 1000ms）；留参数只为验证时注入。 */
  tickMs?: number;
  /** 手动拍模式（仅离线回放）：tick 跳过自动 freeBeat 冲刷，仅由 flushNow 驱动。 */
  manualBeats?: boolean;
  /** 拍长覆盖（毫秒）；缺省每 tick 现读 config().freeSeconds（缺省 60 秒）。留参数只为验证时注入。 */
  freeMs?: number;
  /** 拍末尾静默防硬切的静默阈值（毫秒）：满拍时收集器里最近这段时间内刚收到消息就顺延等静默再切拍；
   *  缺省普通消息 min(FREE_BEAT_SETTLE_MS, floor(拍长 * 0.6))，未完待续消息 max(baseSettleMs, FREE_BEAT_INCOMPLETE_SETTLE_MS)；
   *  传 0 即禁用顺延。留参数只为验证时注入。 */
  settleMs?: number;
  /** 顺延硬上限（毫秒）：自满拍起最多顺延这么久，触达即准时出拍；缺省 min(FREE_BEAT_MAX_SETTLE_DELAY_MS, 拍长)。留参数只为验证时注入。 */
  maxSettleDelayMs?: number;
  /** 冷场防插队闸（毫秒）：周期到点后，距最近一次群消息（collectShard）须安静满此时长才开门；缺省 0（宿主传 FREE_BROWSE_QUIET_MS）。 */
  quietMs?: number;
  /** 随机数注入（静默间隔采样与话题抽取用；内联验证用）；缺省 Math.random。 */
  random?: () => number;
  /** 启动/停止等状态机自身事件的日志出口；缺省静默。 */
  log?: (message: string) => void;
  /** onShard / onFreeIdle 回调与 tick 的异常出口；缺省静默（状态机自身永不抛错中断循环）。 */
  onError?: (error: unknown) => void;
}

export interface EngageNext {
  /** 开始 tick 循环（幂等）；拍长与自主开口频率的热改由 tick 现读消化。 */
  start(): void;
  /** 停止 tick 并清掉全部群相位与收集器：未提交的消息丢弃并留日志。 */
  stop(): void;
  /**
   * 往收集器里塞一条 free_pass 消息（宿主路由）；相位懒建并总是收（启动首秒也认）。
   * 未接 onShard 时返回 false（宿主丢弃并留日志）。入队期间只暂停静默计时不重置，待拍到期由 onShard 结果决定是否清零。
   */
  collectShard(chatKey: string, message: EngageShardItem): boolean;
  /**
   * 群聊活跃顺手重置（宿主在 @ 轮 / ambient 轮等一切非自主浏览轮起跑时调用）：已建相位的群清零
   * 静默计时并作废浏览门；未建相位的会话（私聊 / 域外群）零副作用、不懒建相位。不改动消息拍与收集器。
   */
  noteActivity(chatKey: string): void;
  /**
   * 最近一次开的自主门（纯观测查询）：windowId + topic + open: true；没开过 / 已被群聊活跃作废 = undefined
   * （宿主与工具侧据此拒绝零新增主动轮与一切浏览授权，fail closed）。
   */
  videoBrowseGateOf(chatKey: string): FreeBrowseGate | undefined;
  /** 立即冲刷某群当前 shard（忽略宵禁与拍长，仅离线回放使用）。 */
  flushNow(chatKey: string): Promise<"busy" | "empty" | "skipped" | "flushed">;
  /** 当前 shard 中待冲刷消息的 stringified messageId 列表。 */
  pendingShardIds(chatKey: string): readonly string[];
  /** 是否仍有缓冲 shard 消息或未完成的异步 onShard 调用。 */
  hasPendingWork(): boolean;
  /** 手动触发一次自主浏览轮（忽略静默计时与宵禁，仅离线回放使用）。 */
  triggerBrowseNow(chatKey: string, topic?: string): Promise<"ok" | "busy" | "disabled">;
}

interface GroupPhase {
  /** 拍收集器：待提交消息。 */
  shard?: { messages: EngageShardItem[] };
  /** 上一次拍时刻（毫秒）：拍长由 1 秒 tick 现读配置比对，热改下一拍生效。 */
  lastBeatAt?: number;
  /** 最近一次 collectShard 的状态机时刻（毫秒，取 now() 而非 message.at）：拍末尾静默防硬切的判据；拍清空 / 丢弃时清零。 */
  lastCollectAt?: number;
  /** 最近一次群消息到达的状态机时刻（毫秒）：跨拍保留，供主动轮冷场防插队闸（quietMs）判据。 */
  lastMessageAt?: number;
  /** 本拍因超限被丢弃的最旧消息条数（flush 时打一行日志后归零）。 */
  droppedSinceBeat?: number;
  /** 最近一次开的自主门（free- 前缀）；下一次群聊活跃即作废。 */
  windowId?: string;
  videoTopic?: string;
  videoBrowseOpen?: true;
  /** 上一次 tick 时刻（毫秒）：静默计时 dt 的基准；ensureState 不初始化——首 tick dt=0 只建相位，不提前采样。 */
  lastTickAt?: number;
  /** 在途异步 onShard 评估计数：评估期间暂停静默计时，避免未决拍与自主门并发。 */
  pendingShards?: number;
  /** 纯安静静默累计（毫秒）/ 本次采样目标（毫秒）/ 目标对应的速率（热改检测：idleRate !== rate 即清零重抽）。 */
  idleElapsedMs?: number;
  idleTargetMs?: number;
  idleRate?: number;
}

export function createEngageNext(deps: EngageNextDeps): EngageNext {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((flush, ms) => setTimeout(flush, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  const tickMs = deps.tickMs ?? 1_000;
  /** 单次 tick 可累计的静默时长上限：取 tick 周期的 5 倍与 10 秒的较大者（默认 10 秒）。 */
  const maxTickDtMs = Math.max(tickMs * 5, MAX_TICK_DT_MS);
  const shardEnabled = deps.onShard !== undefined;
  const random = deps.random ?? Math.random;

  /** 拍长（毫秒）：验证注入优先；否则用本 tick 现读的 engage.freeSeconds（缺省 60，热改下一拍生效）。 */
  const freeMsOf = (cfg: EngageTickConfig): number => deps.freeMs ?? (cfg.freeSeconds ?? 60) * 1000;
  /** 拍收集上限（条）：缺省 50，超出丢最旧并计数。 */
  const freeCapOf = (cfg: EngageTickConfig): number => Math.max(1, Math.floor(cfg.freeBatchMax ?? 50));
  /** 自主开口速率（次/小时）：engage.freeBrowsePerHour，缺省 DEFAULT_FREE_BROWSE_PER_HOUR。 */
  const freeBrowsePerHourOf = (cfg: EngageTickConfig): number => cfg.freeBrowsePerHour ?? DEFAULT_FREE_BROWSE_PER_HOUR;

  const phases = new Map<string, GroupPhase>();
  let running = false;
  let timer: EngageTimer | undefined;

  /** 浏览门作废：群聊活跃时清一次。 */
  const clearBrowseGate = (state: GroupPhase): void => {
    state.windowId = undefined;
    state.videoBrowseOpen = undefined;
    state.videoTopic = undefined;
  };

  /** 清空静默计时：累计与本次采样目标一并作废，下一 tick 按当前速率重新采样（无余数结转、无欠账）。 */
  const resetIdle = (state: GroupPhase): void => {
    state.idleElapsedMs = undefined;
    state.idleTargetMs = undefined;
    state.idleRate = undefined;
  };

  /** 群相位懒建（首条消息 / 首 tick），本刻起算拍；不初始化 lastTickAt（首 tick dt=0 建相位）。 */
  const ensureState = (chatKey: string, at: number): GroupPhase => {
    let state = phases.get(chatKey);
    if (!state) {
      state = { lastBeatAt: at };
      phases.set(chatKey, state);
      deps.log?.(`自由活动模式启动 ${chatKey}`);
    }
    state.lastBeatAt ??= at;
    return state;
  };

  /** 丢弃收集器里未提交的消息（stop）：宁少勿答，但必须留痕。 */
  const dropShard = (state: GroupPhase, chatKey: string, why: string): void => {
    if (state.shard && state.shard.messages.length > 0) {
      deps.log?.(`自由拍丢弃 ${chatKey} ${state.shard.messages.length} 条（${why}）`);
    }
    state.shard = undefined;
    state.lastCollectAt = undefined;
  };

  /** 拍到期：会话忙就不提交（消息累积并入下一拍，背压）。
   *  提交成功才算数：onShard 同步抛错或 Promise reject（onError 路径）时，整拍消息原子放回
   *  收集器队首（保持到达序）并入下一拍，绝不丢；onShard 返回 "skipped" 表示策略跳过，保留静默计时不重置，
   *  其余返回视为本拍已被受理，顺手清零静默计时与浏览门。 */
  const flushShard = (chatKey: string, state: GroupPhase): Promise<"skipped" | "flushed"> | "skipped" | "flushed" | "busy" | "empty" => {
    const shard = state.shard;
    if (!shard || shard.messages.length === 0) return "empty";
    if (deps.busy(chatKey)) return "busy";
    const messages = shard.messages;
    shard.messages = [];
    state.lastCollectAt = undefined;
    const onAccepted = (): void => {
      if (phases.get(chatKey) !== state) return;
      resetIdle(state);
      clearBrowseGate(state);
    };
    /** 提交失败的原子回收：整拍消息放回收集器队首，下一拍先提交它们（新到的照旧排在后面）。
     *  先恢复再上报：上报出口抛错时也不能把这一拍弄丢。 */
    const recycle = (error: unknown): void => {
      const target = state.shard ?? { messages: [] as EngageShardItem[] };
      state.shard = target;
      target.messages = [...messages, ...target.messages];
      deps.onError?.(error);
    };
    try {
      const result = deps.onShard?.(chatKey, messages);
      if (result instanceof Promise) {
        state.pendingShards = (state.pendingShards ?? 0) + 1;
        return result.then(
          (outcome) => {
            state.pendingShards = Math.max(0, (state.pendingShards ?? 1) - 1);
            if (outcome !== "skipped") {
              onAccepted();
              return "flushed" as const;
            }
            return "skipped" as const;
          },
          (error) => {
            state.pendingShards = Math.max(0, (state.pendingShards ?? 1) - 1);
            recycle(error);
            return "skipped" as const;
          },
        );
      } else if (result !== "skipped") {
        onAccepted();
        return "flushed";
      }
      return "skipped";
    } catch (error) {
      recycle(error);
      return "skipped";
    }
  };

  /** 抖动区间采样：基准间隔 M = 1 小时 / rate，目标 T = M · (1 + (2r − 1) · JITTER) ∈ [0.7M, 1.3M]；
   *  每次只消耗一个随机数，长期期望频率严格等于 rate。 */
  const sampleIdleMs = (rate: number): number => {
    const r = Math.min(1, Math.max(0, random()));
    return (3_600_000 / rate) * (1 + (2 * r - 1) * FREE_BROWSE_JITTER);
  };

  /** 开自主门：windowId 用 free- 前缀，语义只是「此刻的浏览授权」；topic 随机抽一个视频话题。 */
  const openBrowseGate = (chatKey: string, state: GroupPhase, at: number): FreeBrowseGate => {
    const topic = VIDEO_TOPICS[Math.floor(random() * VIDEO_TOPICS.length)] ?? VIDEO_TOPICS[0]!;
    const windowId = "free-" + createHash("sha256").update(chatKey + "@" + String(at)).digest("hex").slice(0, 16);
    state.windowId = windowId;
    state.videoTopic = topic;
    state.videoBrowseOpen = true;
    return { windowId, topic, open: true };
  };

  /** 消息拍（由 1 秒 tick 比对 lastBeatAt 驱动，热改下一拍生效）：只负责非空 shard 的提交。
   *  - 在途（轮 / 换页 / 收图）→ 本拍作废，消息留到下一拍；
   *  - 有正在攒的 @ 组 → 让行，不提交；
   *  - 宵禁时段（本地 02:00–09:00）→ 不提交拍
   *    （消息留收集器顺延到解禁第一拍；拍间可能超上限丢最旧）；@ 必答不经这里，照常；
   *  - 空拍 → 什么都不做（不掷骰、不回调、不作废门）；静默自主计时由 tickIdle 独立推进；
   *  - 有消息 → 顺手作废浏览门、清零静默计时后提交一拍 ambient（背压与失败回收沿用 flushShard），
   *    超限丢弃条数留日志。
   *  返回 true 表示本拍刚提交了消息拍（调用方跳过本 tick 的静默累计，避免同 tick 累计或提前消耗随机数）。 */
  /** 拍末尾静默防硬切判定（仅在满拍且能出拍时调用）：收集器非空、最近一次收消息距今不足 settleMs、且自满拍起顺延不足
   *  maxDelayMs——硬上限优先于静默阈值（不反向压短 settleMs，仅由右侧独立兜底）。 */
  const shouldSettleBeat = (state: GroupPhase, at: number, baseFreeMs: number): boolean => {
    const lastCollectAt = state.lastCollectAt;
    const lastBeatAt = state.lastBeatAt;
    if (lastCollectAt === undefined || lastBeatAt === undefined) return false;
    const messages = state.shard?.messages;
    if (!messages || messages.length === 0) return false;
    const maxDelayMs = deps.maxSettleDelayMs ?? Math.min(FREE_BEAT_MAX_SETTLE_DELAY_MS, baseFreeMs);
    let settleMs: number;
    if (deps.settleMs !== undefined) {
      settleMs = deps.settleMs;
    } else {
      const lastText = messages[messages.length - 1]?.text ?? "";
      const baseSettleMs = Math.min(FREE_BEAT_SETTLE_MS, Math.floor(baseFreeMs * 0.6));
      settleMs = isLikelyIncompleteMessage(lastText)
        ? Math.max(baseSettleMs, FREE_BEAT_INCOMPLETE_SETTLE_MS)
        : baseSettleMs;
    }
    return at - lastCollectAt < settleMs && at - (lastBeatAt + baseFreeMs) < maxDelayMs;
  };

  const freeBeat = (chatKey: string, state: GroupPhase, at: number, cfg: EngageTickConfig): boolean => {
    const baseFreeMs = freeMsOf(cfg);
    const busy = deps.busy(chatKey);
    const yielding = deps.yieldTo?.(chatKey) === true;
    // 宵禁时段（本地 02:00–09:00）：不主动起 ambient 轮、不自起话题；@ 必答与 pending 组合并不受影响
    const curfew = isCurfewAt(at);
    // 拍末尾静默防硬切：满拍且能出拍，但收集器里最近 settleMs 内刚收到消息 → 本 tick 顺延不切拍、不推进 lastBeatAt
    // （唯一例外；下一 tick 仍按原拍边界比对），直到静默满 settleMs 或顺延触达 maxDelayMs 硬上限
    if (!busy && !yielding && !curfew && shouldSettleBeat(state, at, baseFreeMs)) return false;
    state.lastBeatAt = at;
    if (busy) return false;
    if (yielding) return false;
    if (curfew) return false;
    if ((state.shard?.messages.length ?? 0) === 0) return false;
    const dropped = state.droppedSinceBeat ?? 0;
    const size = state.shard?.messages.length ?? 0;
    deps.log?.(`自由拍 ${chatKey} 提交 ${size} 条`);
    if (dropped > 0) deps.log?.(`自由拍 ${chatKey} 超限丢弃 ${dropped} 条`);
    state.droppedSinceBeat = 0;
    flushShard(chatKey, state);
    return true;
  };

  /** 静默自主计时（每 tick 在消息拍之后推进；dt 已在 tick 顶层算好并推进 lastTickAt）：
   *  - 速率 ≤ 0 / 非有限数 → 恒关：清空计时与浏览门（videoBrowseGateOf 返回 undefined）；
   *  - 正在攒的 @ 组（yieldTo）→ 群聊活跃，顺手清零计时与浏览门；
   *  - 群里有未读 shard 消息 / 在途 shard 评估 / 会话忙 / 禁言时段 → 暂停（不加 dt、不采样、不到点，也不清零先前的累计：
   *    策略 skip 后无缝续计；放行时由 flushShard / noteActivity 清零）；
   *  - dt ≤ 0（首 tick 建相位）→ 只登记时刻，不提前采样；
   *  - 未采样或速率热改（idleRate !== rate）→ 清零并按当前速率重抽目标；
   *  - 累计到点 → 开门、立即清空计时（无余数结转、无欠账）、异步容错回调 onFreeIdle。 */
  const tickIdle = (chatKey: string, state: GroupPhase, at: number, dt: number, cfg: EngageTickConfig): void => {
    const rate = freeBrowsePerHourOf(cfg);
    if (!(rate > 0) || !Number.isFinite(rate)) {
      resetIdle(state);
      clearBrowseGate(state);
      return;
    }
    if (deps.yieldTo?.(chatKey) === true) {
      resetIdle(state);
      clearBrowseGate(state);
      return;
    }
    if ((state.shard?.messages.length ?? 0) > 0 || (state.pendingShards ?? 0) > 0 || deps.busy(chatKey) || isCurfewAt(at)) return;
    if (dt <= 0) return;
    if (state.idleTargetMs === undefined || state.idleRate !== rate) {
      state.idleRate = rate;
      state.idleElapsedMs = 0;
      state.idleTargetMs = sampleIdleMs(rate);
    }
    const elapsed = (state.idleElapsedMs ?? 0) + dt;
    state.idleElapsedMs = elapsed;
    if (elapsed < state.idleTargetMs) return;
    // 冷场防插队闸：周期已到点（保持就绪态不重置），但距最近一条群消息安静不足 quietMs → 暂缓开门，等真正冷场再发
    const quietMs = deps.quietMs ?? 0;
    if (quietMs > 0 && state.lastMessageAt !== undefined && at - state.lastMessageAt < quietMs) return;
    const gate = openBrowseGate(chatKey, state, at);
    resetIdle(state);
    deps.log?.(`自由拍 ${chatKey} 自主门开`);
    try {
      const result = deps.onFreeIdle?.(chatKey, gate);
      if (result instanceof Promise) result.catch((error: unknown) => deps.onError?.(error));
    } catch (error) {
      deps.onError?.(error);
    }
  };

  const tick = (): void => {
    const at = now();
    for (const chatKey of deps.groups()) {
      const state = ensureState(chatKey, at);
      // 每 tick 只读一次配置：消息拍与静默计时共用（避免双倍触发宿主的配置读取）
      const cfg = deps.config(chatKey);
      // 无条件推进 lastTickAt：dt 封顶防休眠跳跃 / 解忙首 tick 一次性累满；首 tick dt=0 只建相位
      const dt = state.lastTickAt === undefined ? 0 : Math.min(Math.max(0, at - state.lastTickAt), maxTickDtMs);
      state.lastTickAt = at;
      // 手动拍模式（离线回放）：既不自动出自由拍，也绝不推进静默自主计时开门——自主 browse 轮只能由回放脚本显式触发
      if (deps.manualBeats) continue;
      let flushed = false;
      if (!deps.manualBeats && state.lastBeatAt !== undefined && at - state.lastBeatAt >= freeMsOf(cfg)) flushed = freeBeat(chatKey, state, at, cfg);
      if (!flushed) tickIdle(chatKey, state, at, dt, cfg);
    }
  };

  // 自续定时器：每 tick 重新排程，tick 抛错只记不改，循环不中断
  const schedule = (): void => {
    timer = setTimer(() => {
      timer = undefined;
      if (!running) return;
      try {
        tick();
      } catch (error) {
        deps.onError?.(error);
      }
      if (running) schedule();
    }, tickMs);
  };

  return {
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    stop() {
      running = false;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      for (const [chatKey, state] of phases) dropShard(state, chatKey, "stop");
      phases.clear();
    },
    collectShard(chatKey, message) {
      if (!shardEnabled) return false;
      const at = now();
      const state = ensureState(chatKey, at);
      // 拍末尾静默防硬切的判据：只认状态机时刻（message.at 是平台时间戳，可被伪造或有时钟漂移）
      state.lastCollectAt = at;
      state.lastMessageAt = at;
      const shard = (state.shard ??= { messages: [] });
      shard.messages.push(message);
      // 拍有界：超出上限丢最旧并计数（flush 时留一行日志）——唯一的有损点
      const cap = freeCapOf(deps.config(chatKey));
      const over = shard.messages.length - cap;
      if (over > 0) {
        shard.messages.splice(0, over);
        state.droppedSinceBeat = (state.droppedSinceBeat ?? 0) + over;
      }
      return true;
    },
    noteActivity(chatKey) {
      const state = phases.get(chatKey);
      if (!state) return;
      resetIdle(state);
      clearBrowseGate(state);
    },
    videoBrowseGateOf(chatKey) {
      const state = phases.get(chatKey);
      if (!state || state.windowId === undefined || state.videoTopic === undefined || state.videoBrowseOpen !== true) return undefined;
      return { windowId: state.windowId, topic: state.videoTopic, open: true };
    },
    async flushNow(chatKey) {
      const state = phases.get(chatKey);
      if (!state || !state.shard || state.shard.messages.length === 0) return "empty";
      if (deps.busy(chatKey)) return "busy";
      state.lastBeatAt = now();
      state.droppedSinceBeat = 0;
      return await flushShard(chatKey, state);
    },
    pendingShardIds(chatKey) {
      const state = phases.get(chatKey);
      if (!state?.shard) return [];
      return state.shard.messages
        .map((m) => m.messageId)
        .filter((id): id is number | string => id !== undefined)
        .map((id) => String(id));
    },
    hasPendingWork() {
      for (const state of phases.values()) {
        if ((state.shard?.messages.length ?? 0) > 0 || (state.pendingShards ?? 0) > 0) return true;
      }
      return false;
    },
    async triggerBrowseNow(chatKey, topic) {
      if (!deps.onFreeIdle) return "disabled";
      if (deps.busy(chatKey)) return "busy";
      const at = now();
      const state = ensureState(chatKey, at);
      const resolvedTopic = topic && topic.trim().length > 0 ? topic.trim() : (VIDEO_TOPICS[0] ?? "idle");
      const windowId = `replay-browse-${Date.now().toString(36)}`;
      state.windowId = windowId;
      state.videoTopic = resolvedTopic;
      state.videoBrowseOpen = true;
      resetIdle(state);
      await deps.onFreeIdle(chatKey, { windowId, topic: resolvedTopic, open: true });
      return "ok";
    },
  };
}
