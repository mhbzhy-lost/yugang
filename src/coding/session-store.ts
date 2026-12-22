/**
 * `/coding` 直通助手的多轮会话存储（进程内、按 chatKey 一会话，与主鱼 Conversation 彻底物理隔离）。
 *
 *  - 每个 chatKey 持有一份轻量 `Message[]` 历史与一个单调递增的 `epoch`；沙盒作用域 `scopeKey = coding:<chatKey>:<epoch>`。
 *  - `epoch` 由独立于 LRU 表之外的全局计数器分配：会话被 reset / 闲置到期 / LRU 淘汰后，同 chatKey 再开帖一定拿到新 scopeKey，
 *    异步的 destroySandboxScope 永远不会误删新开轮次写入的文件；旧轮次晚到的 commitTurn / releaseTurn 因 epoch 不匹配被直接丢弃。
 *  - 在途轮次（prepareTurn → releaseTurn 之间）标 `active`，LRU 淘汰跳过；闲置到期按整轮开新帖。
 *  - 历史超出字符预算时按完整轮（从 `user` 消息到下一条 `user` 前）整轮淘汰最旧轮次，裁剪后首条恒为 user、绝不留孤儿 toolResult。
 *  - onDestroyScope 只负责异步触发销毁（不等待、不抛错）；沙盒销毁本身的退避与容错在 destroySandboxScope。
 */
import type { Message } from "@earendil-works/pi-ai";

export function codingSandboxScopeOf(chatKey: string, epoch: number): string {
  return `coding:${chatKey}:${epoch}`;
}

export interface CodingSessionSnapshot {
  readonly chatKey: string;
  readonly epoch: number;
  readonly scopeKey: string;
  readonly messages: readonly Message[];
  readonly turnCount: number;
  readonly expiredReset: boolean;
}

export interface CodingSessionStoreOptions {
  /** 历史字符预算（缺省 96_000）：超出按整轮淘汰最旧轮次。 */
  readonly maxChars?: number;
  /** 最多同时保留的会话数（缺省 64）：超出按 LRU 淘汰空闲会话，在途（active）会话跳过。 */
  readonly maxSessions?: number;
  /** 时钟注入（缺省 Date.now），供单测推进闲置时间。 */
  readonly now?: () => number;
  /** 会话被 reset / 闲置到期 / LRU 淘汰时异步销毁其沙盒作用域；可返回 Promise，拒绝被吞掉。 */
  readonly onDestroyScope?: (scopeKey: string) => void;
}

export interface CodingResetResult {
  readonly hadHistory: boolean;
  readonly destroyedScopeKey?: string;
}

interface SessionState {
  readonly chatKey: string;
  readonly epoch: number;
  readonly scopeKey: string;
  messages: Message[];
  turnCount: number;
  lastTouchedAt: number;
  active: boolean;
}

export const CODING_HISTORY_MAX_CHARS_DEFAULT = 96_000;
export const CODING_SESSION_MAX_DEFAULT = 64;
/** 图片内容在字符预算里的折算成本：base64 本身不计入，否则一张图就把整段历史挤掉。 */
const IMAGE_COST_CHARS = 256;

type ContentPart = { type: string; text?: string; thinking?: string; arguments?: unknown };

function contentChars(content: string | ReadonlyArray<ContentPart> | undefined): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part.type === "text") total += part.text?.length ?? 0;
    else if (part.type === "thinking") total += part.thinking?.length ?? 0;
    else if (part.type === "toolCall") total += JSON.stringify(part.arguments ?? {}).length;
    else total += IMAGE_COST_CHARS;
  }
  return total;
}

/** 一条消息在历史预算里的折算字符数（文本 / 思考 / 工具调用参数按原长，图片按固定成本）。 */
export function codingMessageChars(message: Message): number {
  switch (message.role) {
    case "user":
    case "assistant":
    case "toolResult":
      return contentChars(message.content as string | ReadonlyArray<ContentPart>);
    case "system":
      return contentChars(message.content);
    default:
      return 0;
  }
}

/** 一段历史的折算字符数。 */
export function codingHistoryChars(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) total += codingMessageChars(message);
  return total;
}

/** 按完整轮切分：每轮从一条 `user` 消息开始（历史首条若不是 user，并入第 0 轮）。 */
function splitTurns(messages: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const message of messages) {
    if (message.role === "user" || turns.length === 0) turns.push([]);
    turns[turns.length - 1]!.push(message);
  }
  return turns;
}

/**
 * 超出预算时从最旧一轮开始整轮淘汰，直到不超或只剩最新一轮（最新一轮再大也原样保留，绝不裁出半轮）。
 * 输入历史首条恒为 user（commitTurn 已保证），因此输出首条也恒为 user，且不会出现孤儿 toolResult。
 */
export function trimCodingHistory(messages: readonly Message[], maxChars: number): Message[] {
  const turns = splitTurns(messages);
  const sizes = turns.map((turn) => codingHistoryChars(turn));
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  while (start < turns.length - 1 && total > maxChars) {
    total -= sizes[start]!;
    start += 1;
  }
  return start === 0 ? [...messages] : turns.slice(start).flat();
}

export class CodingSessionStore {
  /** Map 的迭代顺序即 LRU 顺序：队首最久未用，队尾最近使用。 */
  private readonly sessions = new Map<string, SessionState>();
  private readonly maxChars: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly onDestroyScope: ((scopeKey: string) => void) | undefined;
  /** 独立于 LRU 表的单调计数器：只增不减，淘汰后永不复用旧 epoch。 */
  private nextEpoch = 1;

  constructor(options: CodingSessionStoreOptions = {}) {
    this.maxChars = Math.max(1, Math.floor(options.maxChars ?? CODING_HISTORY_MAX_CHARS_DEFAULT));
    this.maxSessions = Math.max(1, Math.floor(options.maxSessions ?? CODING_SESSION_MAX_DEFAULT));
    this.now = options.now ?? (() => Date.now());
    this.onDestroyScope = options.onDestroyScope;
  }

  /**
   * 取本轮起点：闲置超过 idleResetMs 则销毁旧 scope、换新 epoch、清空历史（expiredReset=true）；
   * 否则复用现有 epoch 与历史。返回后该会话标 active（免被 LRU 淘汰），直到同 epoch 的 releaseTurn。
   */
  prepareTurn(chatKey: string, idleResetMs: number): CodingSessionSnapshot {
    const now = this.now();
    let session = this.sessions.get(chatKey);
    let expiredReset = false;
    if (session && idleResetMs > 0 && now - session.lastTouchedAt > idleResetMs) {
      this.destroyScope(session.scopeKey);
      this.sessions.delete(chatKey);
      session = undefined;
      expiredReset = true;
    }
    if (!session) {
      this.evictIdleForCapacity();
      const epoch = this.nextEpoch;
      this.nextEpoch += 1;
      session = { chatKey, epoch, scopeKey: codingSandboxScopeOf(chatKey, epoch), messages: [], turnCount: 0, lastTouchedAt: now, active: false };
    }
    session.active = true;
    session.lastTouchedAt = now;
    this.touch(chatKey, session);
    return {
      chatKey,
      epoch: session.epoch,
      scopeKey: session.scopeKey,
      messages: [...session.messages],
      turnCount: session.turnCount,
      expiredReset,
    };
  }

  /**
   * 写回本轮追加的消息（user + 中间 assistant(toolCall) / toolResult + 最终 assistant）。
   * 会话不存在或 epoch 不匹配（已被 reset / 到期 / 淘汰后开的新帖）时直接丢弃，绝不写进新帖。
   */
  commitTurn(chatKey: string, epoch: number, appended: readonly Message[]): void {
    const session = this.sessions.get(chatKey);
    if (!session || session.epoch !== epoch || appended.length === 0) return;
    // 空历史只从第一条 user 起存，保证裁剪边界恒为 user
    let start = 0;
    if (session.messages.length === 0) {
      while (start < appended.length && appended[start]!.role !== "user") start += 1;
    }
    if (start >= appended.length) return;
    session.messages.push(...appended.slice(start));
    session.messages = trimCodingHistory(session.messages, this.maxChars);
    session.turnCount += 1;
    session.lastTouchedAt = this.now();
    this.touch(chatKey, session);
  }

  /** 在途轮次 finally 必调：释放同 epoch 会话的 active 标记。epoch 不匹配时不动新帖的标记。 */
  releaseTurn(chatKey: string, epoch: number): void {
    const session = this.sessions.get(chatKey);
    if (!session || session.epoch !== epoch) return;
    session.active = false;
  }

  /**
   * 看门狗失效（派单协程挂死时由 `dispatch_coding` 在宽限期到期后调用）：仅当该 chatKey 当前会话仍是这个 epoch 时丢弃它
   * （并经 onDestroyScope 销毁其沙盒作用域，与 reset 同口径），返回 true；epoch 已被新轮次替换则什么都不动、返回 false。
   * 失效后旧协程晚到的 commitTurn / releaseTurn 因 epoch 不匹配全部空操作，不会污染新帖。
   */
  invalidateEpoch(chatKey: string, epoch: number): boolean {
    const session = this.sessions.get(chatKey);
    if (!session || session.epoch !== epoch) return false;
    this.sessions.delete(chatKey);
    this.destroyScope(session.scopeKey);
    return true;
  }

  /** `/coding new`：丢弃该 chatKey 的会话并异步销毁其沙盒作用域；下次 prepareTurn 拿到全新 epoch。 */
  reset(chatKey: string): CodingResetResult {
    const session = this.sessions.get(chatKey);
    if (!session) return { hadHistory: false };
    this.sessions.delete(chatKey);
    this.destroyScope(session.scopeKey);
    return { hadHistory: session.messages.length > 0, destroyedScopeKey: session.scopeKey };
  }

  size(): number {
    return this.sessions.size;
  }

  /** 容量满时淘汰最旧的空闲会话（在途会话跳过；全部在途则允许临时超容，绝不淘汰在途轮次）。 */
  private evictIdleForCapacity(): void {
    if (this.sessions.size < this.maxSessions) return;
    for (const session of this.sessions.values()) {
      if (session.active) continue;
      this.sessions.delete(session.chatKey);
      this.destroyScope(session.scopeKey);
      return;
    }
  }

  /** 移到 LRU 队尾（最近使用）。 */
  private touch(chatKey: string, session: SessionState): void {
    this.sessions.delete(chatKey);
    this.sessions.set(chatKey, session);
  }

  /** 异步触发销毁：不等待、不抛错（销毁失败由 destroySandboxScope 自行容错）。 */
  private destroyScope(scopeKey: string): void {
    if (!this.onDestroyScope) return;
    try {
      const result = this.onDestroyScope(scopeKey) as unknown;
      if (result && typeof (result as Promise<void>).then === "function") {
        (result as Promise<void>).catch(() => {});
      }
    } catch {
      // 销毁作用域失败不影响会话生命周期
    }
  }
}
