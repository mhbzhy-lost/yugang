/**
 * 可注入的新闻备料状态机：定时触发 → 抓料 → 独立 Agent 改写 → 校验落账 → 入队 → drain。
 * 没有 10 分钟准备窗口、不冻结群聊；保留单次作业硬超时与有界重试。
 * 旧版窗口遗留的 preparing / prepared 账由 recover() / start() 平滑收口。
 */
import { parseChatAddress } from "../channel/address.ts";
import { localDay } from "../records/usage.ts";
import type { NewsCandidateInput } from "./news-broadcast.ts";
import type { NewsTopicFeed } from "./news-client.ts";
import {
  NEWS_MAX_ATTEMPTS,
  NEWS_RECOVERY_WINDOW_MS,
  isLegacyNewsRun,
  isLiveNewsRun,
  newsOutboxKeyOf,
  newsRunKeyOf,
  type NewsBroadcast,
  type NewsRunRecord,
  type NewsRunStore,
} from "./news-runs.ts";

/** 单次作业（含退避重试）的硬超时：到点落 failed(news_timeout) 并中止在途 Agent。 */
export const NEWS_JOB_TIMEOUT_MS = 15 * 60_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);

export interface NewsJobBinding {
  conversationId: string;
  effectivePersona: string;
  mappingKey: string;
}

export type NewsAgentResult =
  | { ok: true; broadcast: NewsBroadcast }
  | { ok: false; reason: string };

export interface NewsJobDeps {
  store: NewsRunStore;
  now(): number;
  collect(): Promise<NewsTopicFeed[]>;
  candidates(feeds: readonly NewsTopicFeed[]): NewsCandidateInput;
  bind(chatKey: string): Promise<NewsJobBinding>;
  bindExisting(run: NewsRunRecord): Promise<NewsJobBinding | undefined>;
  /** 独立新闻 Agent：候选料 + 目标群人格 → 已渲染成品；signal 随 stop() / 硬超时中止。 */
  agent(input: {
    run: NewsRunRecord & NewsJobBinding;
    chatKey: string;
    feeds: readonly NewsTopicFeed[];
    candidates: NewsCandidateInput;
    signal: AbortSignal;
  }): Promise<NewsAgentResult>;
  /** 成品入队（`fish.enqueue(..., { recordTranscript: true })`）。 */
  enqueue(input: { run: NewsRunRecord & NewsJobBinding; chatKey: string; broadcast: NewsBroadcast }): Promise<void>;
  drain(conversationId: string): Promise<number>;
  outbox(conversationId: string, key: string): Promise<"absent" | "queued" | "sending">;
  log(message: string): void;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

export function newsScheduledStartAt(date: string, slot: string, now: number): number {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = slot.split(":").map(Number);
  if (hour === 24) return new Date(year!, month! - 1, day! + 1, 0, minute ?? 0, 0, 0).getTime();
  const at = new Date(year!, month! - 1, day!, hour, minute, 0, 0).getTime();
  return Number.isFinite(at) ? at : now;
}

export function createNewsJob(deps: NewsJobDeps) {
  const active = new Set<string>();
  /**
   * 每个作业的硬超时纪元（只增不清）：onTimeout 到点 +1，execute 在起点记下当时的纪元，之后任何检查点
   * 发现纪元变化即收手。替代布尔 `timedOut`——它会被 finish 清空，硬超时落账失败时（账本仍 running），
   * 尚未返回的取料一回来续跑就脱离了 15 分钟硬超时继续循环。
   */
  const timeoutEpochs = new Map<string, number>();
  const timeoutEpochOf = (key: string): number => timeoutEpochs.get(key) ?? 0;
  const timers = new Map<string, unknown>();
  const backoffs = new Map<string, () => void>();
  const inflight = new Map<string, AbortController>();
  let stopEpoch = 0;

  const backoffDelayMs = (attempts: number): number => (attempts <= 1 ? 15_000 : 30_000);

  const sleepBackoff = async (key: string, delayMs: number, epoch: number, expired: () => boolean): Promise<void> => {
    if (epoch !== stopEpoch || expired()) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: unknown;
      const done = (): void => {
        if (settled) return;
        settled = true;
        deps.clearTimer(timer);
        if (backoffs.get(key) === done) backoffs.delete(key);
        resolve();
      };
      backoffs.set(key, done);
      timer = deps.setTimer(done, delayMs);
    });
  };

  const clearTimer = (key: string): void => {
    const timer = timers.get(key);
    if (timer === undefined) return;
    deps.clearTimer(timer);
    timers.delete(key);
  };

  const finish = (key: string): void => {
    clearTimer(key);
    backoffs.get(key)?.();
    inflight.get(key)?.abort();
    inflight.delete(key);
    active.delete(key);
  };

  /** 成品入队 → 立即 drain；账本已先 CAS 落 done，这里失败只记日志不回滚（at-most-once）。 */
  const deliver = async (
    run: NewsRunRecord & NewsJobBinding,
    chatKey: string,
    broadcast: NewsBroadcast,
  ): Promise<void> => {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    try {
      await deps.enqueue({ run, chatKey, broadcast });
      deps.log(`新闻已入队 ${key}`);
      finish(key);
      const sent = await deps.drain(run.conversationId);
      const box = await deps.outbox(run.conversationId, newsOutboxKeyOf(run.localDay, run.targetGroup));
      deps.log(`新闻发布 ${key} sent=${sent} outbox=${box}`);
    } catch (error) {
      deps.log(`新闻发布失败 ${key} ${errorText(error)}`);
      finish(key);
    }
  };

  const failRun = async (run: NewsRunRecord, reason: string): Promise<void> => {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    try {
      const result = await deps.store.fail(run.localDay, run.targetGroup, reason, deps.now());
      if (result === "failed") deps.log(`新闻失败 ${key} ${reason}`);
    } catch (error) {
      deps.log(`新闻落账失败 ${key} ${reason} ${errorText(error)}`);
    }
  };

  const onTimeout = async (run: NewsRunRecord): Promise<void> => {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    timeoutEpochs.set(key, timeoutEpochOf(key) + 1);
    backoffs.get(key)?.();
    inflight.get(key)?.abort();
    await failRun(run, "news_timeout");
    finish(key);
  };

  /** 挂看门狗：到点走 onTimeout；`deadline` 是本次 execute 的绝对截止时间，同一作业多次 arm 共用。 */
  const arm = (run: NewsRunRecord, deadline: number): void => {
    const key = newsRunKeyOf(run.localDay, run.targetGroup);
    clearTimer(key);
    timers.set(key, deps.setTimer(() => { void onTimeout(run); }, Math.max(0, deadline - deps.now())));
  };

  const execute = async (initial: NewsRunRecord, chatKey: string, recover: boolean): Promise<void> => {
    const key = newsRunKeyOf(initial.localDay, initial.targetGroup);
    if (active.has(key)) return;
    if (!isLiveNewsRun(initial)) {
      await failRun(initial, "invalid_run");
      return;
    }
    active.add(key);
    // 恢复续跑拿全新的硬超时预算；崩溃前的 startedAt 不能让续跑一上来就超时。
    const run = recover ? { ...initial, startedAt: deps.now() } : initial;
    const deadline = run.startedAt + NEWS_JOB_TIMEOUT_MS;
    arm(run, deadline);
    // 本次 execute 的硬超时纪元：超时只增不清，落账失败（finish 仍会跑）也抹不掉它
    const timeoutEpoch = timeoutEpochOf(key);
    const expired = (): boolean => timeoutEpochOf(key) !== timeoutEpoch;

    const epoch = stopEpoch;
    let cached: { feeds: NewsTopicFeed[]; input: NewsCandidateInput } | undefined;
    try {
      for (;;) {
        if (epoch !== stopEpoch || expired()) return;
        const current = await deps.store.read(initial.localDay, initial.targetGroup);
        if (epoch !== stopEpoch) return;
        if (!current || current.state !== "running") {
          finish(key);
          return;
        }
        const claimed = await deps.store.claim(initial.localDay, initial.targetGroup, deps.now());
        if (epoch !== stopEpoch || expired()) return;
        if (!isLiveNewsRun(claimed)) {
          const latest = await deps.store.read(initial.localDay, initial.targetGroup);
          await failRun(initial, (latest?.attempts ?? 0) >= NEWS_MAX_ATTEMPTS ? "attempts_exhausted" : "news_timeout");
          finish(key);
          return;
        }
        // 每次 claim 重新 arm 看门狗（同一绝对截止时间）：无论哪条路径清掉了定时器，后续循环都不会脱离硬超时
        arm(run, deadline);
        if (!cached) {
          let feeds: NewsTopicFeed[];
          try {
            feeds = await deps.collect();
          } catch (error) {
            deps.log(`新闻取料失败 ${key} ${errorText(error)}`);
            if (epoch !== stopEpoch || expired()) return;
            if (claimed.attempts! >= NEWS_MAX_ATTEMPTS) {
              await failRun(initial, "attempts_exhausted");
              finish(key);
              return;
            }
            await sleepBackoff(key, backoffDelayMs(claimed.attempts!), epoch, expired);
            continue;
          }
          if (epoch !== stopEpoch || expired()) return;
          const present = feeds.filter((feed) => feed.items.length > 0);
          if (present.length === 0) {
            deps.log(`新闻取料为空 ${key} attempt=${claimed.attempts}`);
            if (claimed.attempts! >= NEWS_MAX_ATTEMPTS) {
              await failRun(initial, "attempts_exhausted");
              finish(key);
              return;
            }
            await sleepBackoff(key, backoffDelayMs(claimed.attempts!), epoch, expired);
            continue;
          }
          cached = { feeds: present, input: deps.candidates(present) };
        }
        deps.log(`新闻改写尝试 ${key} ${claimed.attempts}/${NEWS_MAX_ATTEMPTS}${recover ? " recover" : ""}`);
        const controller = new AbortController();
        inflight.set(key, controller);
        let result: NewsAgentResult;
        try {
          result = await deps.agent({ run: claimed, chatKey, feeds: cached.feeds, candidates: cached.input, signal: controller.signal });
        } catch (error) {
          result = { ok: false, reason: errorText(error) };
        } finally {
          if (inflight.get(key) === controller) inflight.delete(key);
        }
        if (epoch !== stopEpoch || expired()) return;
        if (result.ok) {
          const status = await deps.store.complete({
            day: initial.localDay,
            group: initial.targetGroup,
            attempt: claimed.attempts!,
            conversationId: claimed.conversationId,
            now: deps.now(),
            broadcast: result.broadcast,
          });
          if (status === "done") {
            await deliver(claimed, chatKey, result.broadcast);
            return;
          }
          deps.log(`新闻成品落账 ${key} ${status}`);
          finish(key);
          return;
        }
        deps.log(`新闻改写失败 ${key} ${result.reason.slice(0, 120)}`);
        if (claimed.attempts! >= NEWS_MAX_ATTEMPTS) {
          await failRun(initial, "attempts_exhausted");
          finish(key);
          return;
        }
        await sleepBackoff(key, backoffDelayMs(claimed.attempts!), epoch, expired);
      }
    } catch (error) {
      if (epoch !== stopEpoch || expired()) return;
      const reason = errorText(error);
      const current = await deps.store.read(initial.localDay, initial.targetGroup).catch(() => undefined);
      if (current?.state === "running") await failRun(initial, reason);
      finish(key);
    }
  };

  /** 旧版 10 分钟窗口遗留账的收口：窗口内成品直接发、备料复活重跑；超窗一律 failed。 */
  const settleLegacy = async (run: NewsRunRecord, chatKey: string): Promise<void> => {
    const now = deps.now();
    const pastWindow = typeof run.publishAt !== "number" || now - run.publishAt > NEWS_RECOVERY_WINDOW_MS;
    if (run.state === "prepared") {
      if (pastWindow) {
        try {
          const missed = await deps.store.miss(run.localDay, run.targetGroup, now);
          if (missed === "failed") deps.log(`新闻失败 ${newsRunKeyOf(run.localDay, run.targetGroup)} missed_window`);
        } catch (error) {
          deps.log(`新闻旧账收口失败 ${newsRunKeyOf(run.localDay, run.targetGroup)} ${errorText(error)}`);
        }
        return;
      }
      if (!run.broadcast || !isLegacyNewsRun(run)) {
        await failRun(run, "prepared_incomplete");
        return;
      }
      const binding = await deps.bindExisting(run);
      if (!binding) {
        await failRun(run, "conversation_missing");
        return;
      }
      const status = await deps.store.publish(run.localDay, run.targetGroup, now);
      if (status !== "done") {
        deps.log(`新闻旧成品收口 ${newsRunKeyOf(run.localDay, run.targetGroup)} ${status}`);
        return;
      }
      await deliver({ ...run, ...binding }, chatKey, run.broadcast);
      return;
    }
    if (pastWindow) {
      await failRun(run, "news_timeout");
      return;
    }
    const binding = await deps.bindExisting(run);
    if (!binding) {
      await failRun(run, "conversation_missing");
      return;
    }
    const revived = await deps.store.revive(run.localDay, run.targetGroup, now);
    if (!revived || !isLiveNewsRun(revived)) return;
    deps.log(`新闻旧备料复活 ${newsRunKeyOf(run.localDay, run.targetGroup)}`);
    await execute({ ...revived, ...binding }, chatKey, true);
  };

  return {
    async start(slot: string, date: string, chatKey: string): Promise<void> {
      // 新闻播报本期保持 QQ 群专属：targetGroup = 会话键里的 QQ 群号（parseChatAddress 取 id，不再硬切前缀）
      const targetGroup = parseChatAddress(chatKey)?.id;
      if (targetGroup === undefined) throw new Error(`新闻会话键非法：${chatKey}`);
      const key = newsRunKeyOf(date, targetGroup);
      if (active.has(key)) return;
      const prior = await deps.store.read(date, targetGroup);
      if (prior) {
        if (prior.state === "done" || prior.state === "failed") {
          deps.log(`新闻跳过 ${key}（已 ${prior.state}）`);
          return;
        }
        if (prior.state === "preparing" || prior.state === "prepared") {
          await settleLegacy(prior, chatKey);
          return;
        }
        // 存量 running（崩溃 / 停机前遗留）：先核验会话仍有效（含 GROUPS 白名单）再续跑，不信存量账里的旧绑定
        const priorBinding = await deps.bindExisting(prior);
        if (!priorBinding) {
          await failRun(prior, "conversation_missing");
          return;
        }
        await execute({ ...prior, ...priorBinding }, chatKey, true);
        return;
      }
      const binding = await deps.bind(chatKey);
      const scheduledStartAt = newsScheduledStartAt(date, slot, deps.now());
      const run: NewsRunRecord = {
        localDay: date,
        targetGroup,
        state: "running",
        scheduledStartAt,
        startedAt: deps.now(),
        attempts: 0,
        ...binding,
      };
      if (!(await deps.store.create(run))) return;
      await execute(run, chatKey, false);
    },

    /** 恢复存量账；`signal` 中止后不再处理后续账（已在中途的由 stop() 收口），每条账之间检查。 */
    async recover(chatKeyFor: (group: string) => string, signal?: AbortSignal): Promise<void> {
      const runs = await deps.store.list();
      const today = localDay(deps.now());
      for (const run of runs) {
        if (signal?.aborted) {
          deps.log("新闻存量账恢复已中止（停机），剩余账留待下次");
          return;
        }
        if (run.state === "done" || run.state === "failed") continue;
        const key = newsRunKeyOf(run.localDay, run.targetGroup);
        if (active.has(key)) continue;
        const chatKey = chatKeyFor(run.targetGroup);
        if (run.state === "preparing" || run.state === "prepared") {
          await settleLegacy(run, chatKey);
          continue;
        }
        if (!isLiveNewsRun(run)) {
          await failRun(run, "legacy_running");
          continue;
        }
        // 崩溃前遗留的在途账只在当日续跑；隔日标题配今日候选是错位的早报。
        if (run.localDay !== today) {
          await failRun(run, "stale_day");
          continue;
        }
        const binding = await deps.bindExisting(run);
        if (!binding) {
          await failRun(run, "conversation_missing");
          continue;
        }
        // bindExisting 期间收到停机：不再起改写（stop() 已让 execute 空转，这里显式跳过避免白发）
        if (signal?.aborted) {
          deps.log("新闻存量账恢复已中止（停机），剩余账留待下次");
          return;
        }
        await execute({ ...run, ...binding }, chatKey, true);
      }
    },

    stop(): void {
      stopEpoch += 1;
      for (const key of [...timers.keys()]) clearTimer(key);
      for (const cancel of [...backoffs.values()]) cancel();
      backoffs.clear();
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      active.clear();
    },
  };
}

export type NewsJob = ReturnType<typeof createNewsJob>;
