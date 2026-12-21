/**
 * 新闻备料运行的 durable 账本与原子迁移；所有写路径都在这里做 CAS。
 *
 * 新状态机只有 `running → done | failed`：抓料 → 独立 Agent 改写 → `complete` → `fish.enqueue` → `drain`，
 * 没有 10 分钟准备窗口。`preparing` / `prepared` 是旧版窗口遗留，只读兼容，由 `recover()` 平滑收口。
 */
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { localDay } from "../records/usage.ts";

export const NEWS_RUNS_TTL_DAYS = 30;
export const NEWS_MAX_ATTEMPTS = 4;
/** 旧版 prepared 成品的补发窗口：超出即 missed_window，不补发陈旧早报。 */
export const NEWS_RECOVERY_WINDOW_MS = 2 * 60 * 60_000;

export interface NewsBroadcast {
  /** 全文：各板块消息以空行相连（账本 / 摘要与旧消费方使用）。 */
  text: string;
  /** 2026-12-21 起每个非空板块一条独立消息；旧账本没有这个字段，发布时回退 `[text]`。 */
  messages?: string[];
  links: string[];
}

export interface NewsRunRecord {
  localDay: string;
  targetGroup: string;
  /** running 是新状态机的唯一在途态；preparing / prepared 仅旧版窗口遗留，只读兼容。 */
  state: "running" | "preparing" | "prepared" | "done" | "failed";
  scheduledStartAt?: number;
  startedAt: number;
  /** 旧版发布截止（preparing / prepared 遗留），新账不再写。 */
  publishAt?: number;
  attempts?: number;
  conversationId?: string;
  effectivePersona?: string;
  mappingKey?: string;
  preparedAt?: number;
  finishedAt?: number;
  broadcast?: NewsBroadcast;
  error?: string;
  /** 旧版审计字段，只读兼容。 */
  digest?: string;
}

export interface NewsRunsState {
  runs: Record<string, NewsRunRecord>;
}

export const NewsRunsDoc = defineDoc<NewsRunsState>({
  kind: "fish.news_runs",
  version: 1,
  scope: "session",
  initial: () => ({ runs: {} }),
  checkpointWhen: () => true,
});

export function newsRunKeyOf(day: string, group: string): string {
  return `${day} ${group}`;
}

export function newsOutboxKeyOf(day: string, group: string): string {
  return `news:${day}:${group}`;
}

type BoundFields = {
  conversationId: string;
  effectivePersona: string;
  mappingKey: string;
};

/** 新状态机可执行的账：running 且会话绑定齐全。 */
export function isLiveNewsRun(run: NewsRunRecord | undefined): run is NewsRunRecord & BoundFields {
  return run !== undefined
    && run.state === "running"
    && typeof run.conversationId === "string"
    && typeof run.effectivePersona === "string"
    && typeof run.mappingKey === "string";
}

/** 旧版 10 分钟窗口遗留的完整账（preparing / prepared），只读兼容。 */
export function isLegacyNewsRun(
  run: NewsRunRecord | undefined,
): run is NewsRunRecord & BoundFields & { scheduledStartAt: number; publishAt: number; attempts: number } {
  return run !== undefined
    && (run.state === "preparing" || run.state === "prepared")
    && typeof run.scheduledStartAt === "number"
    && typeof run.publishAt === "number"
    && typeof run.attempts === "number"
    && typeof run.conversationId === "string"
    && typeof run.effectivePersona === "string"
    && typeof run.mappingKey === "string";
}

export type NewsCompleteStatus = "done" | "stale" | "terminal";
export type NewsFailStatus = "failed" | "done" | "stale";
export type NewsMissStatus = "failed" | "prepared" | "stale";
export type NewsPublishStatus = "done" | "already_done" | "not_prepared" | "missing";

export interface NewsRunStore {
  read(day: string, group: string): Promise<NewsRunRecord | undefined>;
  list(): Promise<NewsRunRecord[]>;
  create(run: NewsRunRecord): Promise<boolean>;
  /** running → attempts+1（有界）；非 running 或次数耗尽返回 undefined。 */
  claim(day: string, group: string, now: number): Promise<NewsRunRecord | undefined>;
  /** running + attempt + conversationId 全部匹配才落 done 并保存成品；发布由调用方随后 enqueue。 */
  complete(input: {
    day: string;
    group: string;
    attempt: number;
    conversationId: string;
    now: number;
    broadcast: NewsBroadcast;
  }): Promise<NewsCompleteStatus>;
  /** running / preparing / 旧 prepared 都可落 failed；done 不覆盖。 */
  fail(day: string, group: string, reason: string, now: number): Promise<NewsFailStatus>;
  /** 旧版 prepared 超出恢复窗口：落 failed(missed_window)；窗口内返回 prepared 等待补发。 */
  miss(day: string, group: string, now: number): Promise<NewsMissStatus>;
  /** 旧版 prepared → done 的 CAS；发布同样由调用方随后 enqueue，这里不推 outbox。 */
  publish(day: string, group: string, now: number): Promise<NewsPublishStatus>;
  /** 旧版 preparing 收口为新 running：attempts 归零、清 publishAt。 */
  revive(day: string, group: string, now: number): Promise<NewsRunRecord | undefined>;
}

export function createNewsRunStore(
  harness: Harness,
  ctx: typeof BACKGROUND_CONTEXT,
  wallNow: () => number = Date.now,
): NewsRunStore {
  const keyOf = newsRunKeyOf;
  const trimOld = (doc: NewsRunsState): void => {
    const horizon = localDay(wallNow() - NEWS_RUNS_TTL_DAYS * 86_400_000);
    for (const [key, run] of Object.entries(doc.runs)) {
      if (run.localDay < horizon) delete doc.runs[key];
    }
  };

  return {
    async read(day, group) {
      const doc = await harness.snapshot(NewsRunsDoc, ctx);
      return doc?.runs?.[keyOf(day, group)];
    },
    async list() {
      const doc = await harness.snapshot(NewsRunsDoc, ctx);
      return Object.values(doc?.runs ?? {});
    },
    async create(run) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        doc.runs ??= {};
        const key = keyOf(run.localDay, run.targetGroup);
        if (doc.runs[key] !== undefined) return false;
        doc.runs[key] = run;
        trimOld(doc);
        return true;
      }, ctx);
    },
    async claim(day, group, _now) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(day, group)];
        if (!isLiveNewsRun(run)) return undefined;
        if ((run.attempts ?? 0) >= NEWS_MAX_ATTEMPTS) return undefined;
        run.attempts = (run.attempts ?? 0) + 1;
        return { ...run };
      }, ctx);
    },
    async complete(input) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(input.day, input.group)];
        if (!isLiveNewsRun(run)) return "terminal";
        if (run.conversationId !== input.conversationId || run.attempts !== input.attempt) return "stale";
        run.state = "done";
        run.finishedAt = input.now;
        run.broadcast = input.broadcast;
        run.error = undefined;
        return "done";
      }, ctx);
    },
    async fail(day, group, reason, now) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(day, group)];
        if (!run || run.state === "done") return run ? "done" : "stale";
        if (run.state !== "running" && run.state !== "preparing" && run.state !== "prepared") return "stale";
        run.state = "failed";
        run.finishedAt = now;
        run.error = reason.slice(0, 120);
        return "failed";
      }, ctx);
    },
    async miss(day, group, now): Promise<NewsMissStatus> {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(day, group)];
        if (!run || run.state !== "prepared" || typeof run.publishAt !== "number") return "stale";
        if (now - run.publishAt <= NEWS_RECOVERY_WINDOW_MS) return "prepared";
        run.state = "failed";
        run.finishedAt = now;
        run.error = "missed_window";
        return "failed";
      }, ctx);
    },
    async publish(day, group, now) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(day, group)];
        if (!run) return "missing";
        if (run.state === "done") return "already_done";
        if (run.state !== "prepared" || !isLegacyNewsRun(run) || !run.broadcast) return "not_prepared";
        run.state = "done";
        run.finishedAt = now;
        run.error = undefined;
        return "done";
      }, ctx);
    },
    async revive(day, group, now) {
      return harness.commit(async (tx) => {
        const doc = await tx.doc(NewsRunsDoc);
        const run = doc.runs[keyOf(day, group)];
        if (!run || run.state !== "preparing" || typeof run.conversationId !== "string") return undefined;
        run.state = "running";
        run.attempts = 0;
        run.startedAt = now;
        delete run.publishAt;
        return { ...run };
      }, ctx);
    },
  };
}
