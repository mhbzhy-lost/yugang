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
 * 状态表按 owner（会话 conversationId）→ scopeKey 双层分组：`pending` 这类在途互斥跨 scopeKey 生效
 *（`hasPending(owner)`，会话级单飞），`submitted` / `used` / 计数只在同一 scopeKey 内累计——同一会话里
 * 主鱼长轮与异步子代理 jobId 交错时各占各的作用域，谁也顶不掉谁的 `draw_uncertain` 禁重 POST 守卫与配额账。
 * 每个 owner 按 LRU 只保留最近 32 个作用域，淘汰时跳过 pending / submitted 态（单飞锁与禁重 POST 守卫绝不能丢）。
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

/** 每个 owner 最多保留的作用域状态数（主鱼长轮内十几个异步 jobId 并发也远够用）。 */
export const SCOPE_STATES_PER_OWNER = 32;

/**
 * 受保护状态：在途（`pending`）是画图单飞锁，已提交（`submitted`）是 `draw_uncertain` 禁重 POST 守卫，
 * 两者在任何情况下都不得被 LRU 淘汰——宁可让 owner 超额，也不能让守卫消失后二次 POST / 并发画图。
 */
function isProtectedState(state: ScopeState): boolean {
  const flags = state as { pending?: unknown; submitted?: unknown };
  return flags.pending === true || flags.submitted === true;
}

export interface ScopeStateTableOptions {
  /** 每 owner 的 LRU 上限，缺省 32。 */
  readonly maxPerOwner?: number;
}

/** owner → scopeKey → 状态 的双层表（同一 owner 内 Map 插入序即 LRU 序，触碰即移到最新端）。 */
export class ScopeStateTable<S extends ScopeState> {
  private readonly byOwner = new Map<string, Map<string, S>>();
  private readonly maxPerOwner: number;

  constructor(options: ScopeStateTableOptions = {}) {
    this.maxPerOwner = Math.max(1, Math.floor(options.maxPerOwner ?? SCOPE_STATES_PER_OWNER));
  }

  /** 触碰 LRU：删掉重插即移到该 owner 的最新端。 */
  private touch(scopes: Map<string, S>, scopeKey: string, state: S): S {
    scopes.delete(scopeKey);
    scopes.set(scopeKey, state);
    return state;
  }

  /** 淘汰最旧的未受保护作用域给新作用域腾位；全部受保护时允许超额（保护优先于上限）。 */
  private evict(scopes: Map<string, S>): void {
    if (scopes.size < this.maxPerOwner) return;
    for (const [key, state] of scopes) {
      if (scopes.size < this.maxPerOwner) break;
      if (isProtectedState(state)) continue;
      scopes.delete(key);
    }
  }

  private scopesOf(owner: string): Map<string, S> {
    let scopes = this.byOwner.get(owner);
    if (!scopes) {
      scopes = new Map();
      this.byOwner.set(owner, scopes);
    }
    return scopes;
  }

  /**
   * 传入 `scopeKey` 时精确返回该作用域态（并刷新 LRU）；
   * 不传时兼容返回该 owner 最近访问的作用域态（没有则 undefined）。
   */
  get(owner: string, scopeKey?: string): S | undefined {
    const scopes = this.byOwner.get(owner);
    if (!scopes) return undefined;
    if (scopeKey === undefined) {
      let last: S | undefined;
      for (const state of scopes.values()) last = state;
      return last;
    }
    const state = scopes.get(scopeKey);
    return state === undefined ? undefined : this.touch(scopes, scopeKey, state);
  }

  /** owner 级跨 scopeKey 在途互斥：任一作用域满足 `predicate`（缺省查 `pending === true`）即为真。 */
  hasPending(owner: string, predicate: (state: S) => boolean = (state) => (state as { pending?: unknown }).pending === true): boolean {
    const scopes = this.byOwner.get(owner);
    if (!scopes) return false;
    for (const state of scopes.values()) if (predicate(state)) return true;
    return false;
  }

  /** owner 在 `(owner, scopeKey)` 下的状态：已存在则复用（同轮 / 同任务累计），否则新建（其它作用域原样保留）。 */
  resolve(owner: string, scopeKey: string, create: (scopeKey: string) => S): S {
    const scopes = this.scopesOf(owner);
    const existing = scopes.get(scopeKey);
    if (existing !== undefined) return this.touch(scopes, scopeKey, existing);
    const state = create(scopeKey);
    this.evict(scopes);
    scopes.set(scopeKey, state);
    return state;
  }

  /** 按 `state.scopeKey` 写入并刷新 LRU。 */
  set(owner: string, state: S): void {
    const scopes = this.scopesOf(owner);
    if (!scopes.has(state.scopeKey)) this.evict(scopes);
    scopes.set(state.scopeKey, state);
  }

  /** 传入 `scopeKey` 时仅删该作用域（删空后清理 owner）；不传时删整个 owner。 */
  delete(owner: string, scopeKey?: string): void {
    const scopes = this.byOwner.get(owner);
    if (!scopes) return;
    if (scopeKey === undefined) {
      this.byOwner.delete(owner);
      return;
    }
    scopes.delete(scopeKey);
    if (scopes.size === 0) this.byOwner.delete(owner);
  }
}
