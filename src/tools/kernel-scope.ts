/**
 * 底层工具纯内核的调用作用域与轮级 / 任务级机械锁（2026-12-15 异步子代理 Wave 1 Task 4）。
 *
 * 背景：draw / qwen_draw / wan_gif 的 `draw_uncertain` 禁重 POST 与 `draw_used`，以及 search / x_search /
 * bili_search / browser 的「每轮最多 N 次」额度，原先都靠 LiveDoc 快照里的 `round` 对象身份
 * （`Object.is(state.round, round)`）判定「同一轮」。异步子代理没有 LiveDoc 轮，只有 jobId；这里把「同一轮」
 * 泛化为 `scopeKey: string`：
 *  - 主鱼：defineTool 的 execute 从快照取到 round 后用 `roundScopeKey(round)` 派生，`round` 原样透传给
 *    triggerOf / bypassOf / onLongWork / recordSeenLinks 等宿主回调；
 *  - 子代理：async-jobs 以 jobId 作 scopeKey（也作 round 透传）。
 *
 * 状态表仍按 owner（会话 conversationId）分组：`pending` 这类在途互斥跨 scopeKey 生效（与原「会话单状态」
 * 语义一致），`submitted` / `used` / 计数只在同一 scopeKey 内累计，换 scopeKey 即换新状态。
 * 内核函数本身不读 LiveDoc、不碰 api，所以单测与子代理都能直接调用。
 */

/** 内核返回给 defineTool 的最小结果形状（与原 execute 的 return 一致）。 */
export interface KernelTextOutput {
  output: { type: "text"; text: string }[];
}

/** 内核调用作用域：由调用方显式传入「当前轮 / 当前任务」，内核不自己读快照。 */
export interface KernelScope {
  /** 状态归属：主鱼 = conversationId；子代理 = 任务所属会话（同一会话内在途互斥）。 */
  conversationId: string;
  /** 轮 / 任务标识：主鱼 = roundScopeKey(round)，子代理 = jobId。 */
  scopeKey: string;
  /** 透传给宿主回调（triggerOf / bypassOf / onLongWork / recordSeenLinks）的轮标识；子代理传 jobId。 */
  round: unknown;
}

const objectSeq = new WeakMap<object, number>();
let nextObjectSeq = 1;

/**
 * round → 稳定 scopeKey：原始值按 String()（单测与子代理 jobId 都是字符串），对象按身份编号
 * （与原 `Object.is(state.round, round)` / `===` 语义一致；SubmissionRecord 的 String() 恒为
 * "[object Object]"，直接拿它当键会让跨轮的 draw_used 串台）。
 */
export function roundScopeKey(round: unknown): string {
  if (typeof round === "object" && round !== null) {
    let seq = objectSeq.get(round);
    if (seq === undefined) {
      seq = nextObjectSeq;
      nextObjectSeq += 1;
      objectSeq.set(round, seq);
    }
    return `@${seq}`;
  }
  return String(round);
}

/** 主鱼 execute 的标准派生：round 拿不到时为 undefined，由各内核按自己的文案 fail closed。 */
export function scopeOf(conversationId: string, round: unknown): KernelScope {
  return { conversationId, scopeKey: roundScopeKey(round), round };
}

/** 带轮 / 任务标识的锁状态基形。 */
export interface ScopeState {
  scopeKey: string;
}

/** owner → 当前 scopeKey 的状态。 */
export class ScopeStateTable<S extends ScopeState> {
  private readonly byOwner = new Map<string, S>();

  get(owner: string): S | undefined {
    return this.byOwner.get(owner);
  }

  /** 当前 owner 在 scopeKey 下的状态：scopeKey 相同复用（同轮 / 同任务累计），否则新建替换（新轮 / 新任务）。 */
  resolve(owner: string, scopeKey: string, create: (scopeKey: string) => S): S {
    const previous = this.byOwner.get(owner);
    if (previous !== undefined && previous.scopeKey === scopeKey) return previous;
    const state = create(scopeKey);
    this.byOwner.set(owner, state);
    return state;
  }

  set(owner: string, state: S): void {
    this.byOwner.set(owner, state);
  }

  delete(owner: string): void {
    this.byOwner.delete(owner);
  }
}
