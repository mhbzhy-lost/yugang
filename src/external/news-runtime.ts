/**
 * 新闻播报运行时子系统（实现 RuntimeModule）。
 *
 * 零加载期副作用：不创建定时器、不打开外部连接；所有状态封装在 createNewsModule() 实例内。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, SettledSubmissionRecord } from "@earendil-works/pi-durable";
import type { Fish, FishOptions } from "../harness.ts";
import type { RuntimeModule } from "../app/module.ts";
import type { BurstMessage, PendingBurst } from "../channel/debounce.ts";
import type { EngageShardItem } from "../channel/engage-next.ts";
import { formatChatKey } from "../channel/address.ts";
import type { NewsTopicConfig } from "../fish-config.ts";
import { MEMORY_ENGAGE_KIND } from "../compact.ts";
import { renderTemplate } from "../prompt/index.ts";
import { localDay } from "../records/usage.ts";
import { OutboxDoc } from "../store.ts";
import type { RoundTrigger } from "../tools/types.ts";
import {
  buildNewsCandidateInput,
  renderNewsBroadcast,
  validateNewsDigest,
  type NewsCandidateInput,
  type NewsDigest,
} from "./news-broadcast.ts";
import { createNewsClient, type NewsTopicFeed } from "./news-client.ts";
import { createNewsFreeze, splitNewsBurst } from "./news-freeze.ts";
import { createNewsJob, type NewsJob } from "./news-job.ts";
import { createNewsRunStore, isCompleteNewsRun, newsRunKeyOf, type NewsRunStore } from "./news-runs.ts";
import { createScheduler, nodeTimers, type Scheduler } from "./scheduler.ts";

export class NewsDeadlineError extends Error {
  constructor() {
    super("news_timeout");
    this.name = "NewsDeadlineError";
  }
}

export interface NewsRuntimeConfig {
  topics: readonly NewsTopicConfig[];
  perTopicInput: number;
  perTopicOutput: number;
  at: string;
  targetGroup: string;
  preparationMinutes: number;
}

export interface SubmitNewsRoundInput {
  chatKey: string;
  conv: Conversation;
  content: string;
  trigger: RoundTrigger;
  reply: false;
  entryKind: typeof MEMORY_ENGAGE_KIND;
  modelAttempts: 1;
  deadline: number;
}

export interface NewsModuleDeps {
  ctx: Context;
  getFish: () => Fish;
  getNewsConfig: () => NewsRuntimeConfig;
  qqGroupAllowed: (groupId: number | string) => boolean;
  conversationFor: (chatKey: string) => Promise<Conversation>;
  personaOfChatKey: (chatKey: string) => Promise<{ persona: string; effective: string }>;
  conversations: Map<string, Conversation>;
  chatKeys: Map<string, string>;
  mappingKeys: Map<string, string>;
  conversationBusy: (id: string | number) => boolean;
  conversationDrainable: (conversationId: number) => boolean;
  drainLoop: () => Promise<void>;
  collectShard: (chatKey: string, item: EngageShardItem) => void;
  submitNewsRound: (input: SubmitNewsRoundInput) => Promise<SettledSubmissionRecord["status"]>;
}

export interface NewsModule extends RuntimeModule {
  readonly freezes: ReturnType<typeof createNewsFreeze>;
  assertAdmission(chatKey: string, conv: Conversation, trigger: RoundTrigger): void;
  holdBurstForNews(burst: PendingBurst, conv: Conversation): Promise<void>;
}

export function createNewsModule(deps: NewsModuleDeps): NewsModule {
  const {
    ctx,
    getFish,
    getNewsConfig,
    qqGroupAllowed,
    conversationFor,
    personaOfChatKey,
    conversations,
    chatKeys,
    mappingKeys,
    conversationBusy,
    conversationDrainable,
    drainLoop,
    collectShard,
    submitNewsRound,
  } = deps;

  const freezes = createNewsFreeze();
  const newsPreparationCandidates = new Map<string, {
    feeds: NewsTopicFeed[];
    input: NewsCandidateInput;
    perTopicOutput: number;
  }>();
  let newsClient: ReturnType<typeof createNewsClient> | undefined;
  let newsRunStore: NewsRunStore | undefined;
  let newsJob: NewsJob | undefined;
  let newsScheduler: Scheduler | undefined;

  function client(): ReturnType<typeof createNewsClient> {
    if (!newsClient) {
      newsClient = createNewsClient({ log: (message) => console.log(`[鱼缸] ${message}`) });
    }
    return newsClient;
  }

  function newsStore(): NewsRunStore {
    if (!newsRunStore) throw new Error("news_store_not_ready");
    return newsRunStore;
  }

  async function sendNewsPreparingReplies(conv: Conversation, messages: readonly BurstMessage[]): Promise<void> {
    const fish = getFish();
    let queued = false;
    for (const message of messages) {
      if (!message.mentionsBot || message.messageId === undefined) continue;
      await fish.enqueue(conv.id, {
        items: [fish.prompts.messages["news_preparing_reply"] ?? "news_preparing_reply"],
        quote: true,
        quoteId: message.messageId,
        quoteForce: true,
        at: Date.now(),
        key: `news-preparing:${localDay(Date.now())}:${message.messageId}`,
      });
      queued = true;
    }
    if (queued) await drainLoop();
  }

  function recycleNewsNonMentions(chatKey: string, messages: readonly BurstMessage[]): void {
    for (const message of messages) {
      if (message.mentionsBot) continue;
      collectShard(chatKey, {
        userId: message.userId,
        nickname: message.nickname,
        text: message.text,
        at: message.at,
        ...(message.arrivalSeq !== undefined ? { arrivalSeq: message.arrivalSeq } : {}),
        ...(message.messageId !== undefined ? { messageId: message.messageId } : {}),
        ...(message.mediaOnly !== undefined ? { mediaOnly: message.mediaOnly } : {}),
        ...(message.payload !== undefined ? { payload: message.payload } : {}),
        replyIds: message.replyIds,
        ...(message.quoted !== undefined ? { quoted: message.quoted } : {}),
        ...(message.videoRefs?.length ? { videoRefs: message.videoRefs } : {}),
        ...(message.mentionTargets !== undefined ? { mentionTargets: message.mentionTargets } : {}),
      });
    }
  }

  async function holdBurstForNews(burst: PendingBurst, conv: Conversation): Promise<void> {
    const { mentions, nonMentions } = splitNewsBurst(burst.messages);
    await sendNewsPreparingReplies(conv, mentions);
    recycleNewsNonMentions(burst.chatKey, nonMentions);
    console.log(`[鱼缸] ${burst.chatKey} 新闻冻结回收待定组 ${burst.messages.length}`);
  }

  async function prepareNewsFromTool(input: {
    runId: string;
    attempt: number;
    conversationId: string;
    digest: NewsDigest;
  }): Promise<{ status: "prepared" | "rejected"; reason?: string }> {
    const separator = input.runId.indexOf(" ");
    if (separator <= 0) return { status: "rejected", reason: "run_id" };
    const day = input.runId.slice(0, separator);
    const group = input.runId.slice(separator + 1);
    const run = await newsStore().read(day, group);
    if (!isCompleteNewsRun(run) || run.state !== "preparing") return { status: "rejected", reason: "run_state" };
    if (run.conversationId !== input.conversationId || run.attempts !== input.attempt) {
      return { status: "rejected", reason: "stale_attempt" };
    }
    const now = Date.now();
    if (now >= run.publishAt) return { status: "rejected", reason: "news_timeout" };
    const cached = newsPreparationCandidates.get(input.runId);
    if (!cached) return { status: "rejected", reason: "candidates_missing" };
    const checked = validateNewsDigest(input.digest, cached.feeds, cached.input, cached.perTopicOutput);
    if (!checked.ok) return { status: "rejected", reason: checked.reason };
    const broadcast = renderNewsBroadcast(day, checked.digest, cached.input.index, getFish().prompts.messages);
    if (!broadcast.text || broadcast.links.length === 0) return { status: "rejected", reason: "render_empty" };
    const status = await newsStore().prepare({
      day,
      group,
      attempt: input.attempt,
      conversationId: input.conversationId,
      now,
      broadcast,
    });
    return status === "prepared" ? { status: "prepared" } : { status: "rejected", reason: status };
  }

  function installNewsJob(): void {
    const fish = getFish();
    newsRunStore = createNewsRunStore(fish.harness, ctx);
    const store = newsRunStore;
    newsJob = createNewsJob({
      store,
      now: Date.now,
      collect: () => {
        const news = getNewsConfig();
        return client().collectForTopics([...news.topics], { perTopicInput: news.perTopicInput });
      },
      candidates: buildNewsCandidateInput,
      bind: async (chatKey) => {
        const conv = await conversationFor(chatKey);
        const { effective } = await personaOfChatKey(chatKey);
        return {
          conversationId: String(conv.id),
          effectivePersona: effective,
          mappingKey: mappingKeys.get(String(conv.id)) ?? chatKey,
        };
      },
      bindExisting: async (run) => {
        if (!run.conversationId || !run.effectivePersona || !run.mappingKey) return undefined;
        const conv = await getFish().harness.conversation(Number(run.conversationId), ctx);
        if (!conv) return undefined;
        // 新闻播报本期保持 QQ 群专属：targetGroup 即 QQ 群号
        const chatKey = formatChatKey("qq", "group", run.targetGroup);
        conversations.set(run.mappingKey, conv);
        chatKeys.set(String(conv.id), chatKey);
        mappingKeys.set(String(conv.id), run.mappingKey);
        return {
          conversationId: String(conv.id),
          effectivePersona: run.effectivePersona,
          mappingKey: run.mappingKey,
        };
      },
      freeze: (chatKey, run) => {
        if (!isCompleteNewsRun(run)) return;
        freezes.freeze(chatKey, {
          runId: newsRunKeyOf(run.localDay, run.targetGroup),
          conversationId: run.conversationId,
          attempt: run.attempts,
          publishAt: run.publishAt,
        });
      },
      attempt: freezes.attempt,
      expire: freezes.expire,
      unfreeze: freezes.unfreeze,
      setCandidates: (runId, value) => {
        if (!value) {
          newsPreparationCandidates.delete(runId);
          return;
        }
        newsPreparationCandidates.set(runId, {
          ...value,
          perTopicOutput: getNewsConfig().perTopicOutput,
        });
      },
      submit: async ({ run, chatKey, attempt, candidates }) => {
        const curFish = getFish();
        const content = renderTemplate(curFish.prompts.newsDigest, {
          topics: candidates.prompt,
          max: String(getNewsConfig().perTopicOutput),
        });
        return submitNewsRound({
          chatKey,
          conv: (await curFish.harness.conversation(Number(run.conversationId), ctx))!,
          content,
          trigger: {
            mentionsBot: false,
            kind: "news",
            newsRunId: newsRunKeyOf(run.localDay, run.targetGroup),
            newsAttempt: attempt,
          },
          reply: false,
          entryKind: MEMORY_ENGAGE_KIND,
          modelAttempts: 1,
          deadline: run.publishAt,
        });
      },
      waitIdle: async (run, deadline) => {
        const conv = await getFish().harness.conversation(Number(run.conversationId), ctx);
        if (!conv) return false;
        while (conversationBusy(conv.id) && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            timer.unref?.();
          });
        }
        return Date.now() < deadline;
      },
      abort: async (conversationId) => {
        const conv = await getFish().harness.conversation(Number(conversationId), ctx);
        await conv?.abort(ctx);
      },
      drain: async (conversationId) => (conversationDrainable(Number(conversationId)) ? getFish().drain([Number(conversationId)]) : 0),
      outbox: async (conversationId, key) => {
        const box = await getFish().harness.snapshot(OutboxDoc, Number(conversationId), ctx);
        const item = box?.queue.find((entry) => entry.key === key);
        return item?.status ?? "absent";
      },
      log: (message) => console.log(`[鱼缸] ${message}`),
      setTimer: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return timer;
      },
      clearTimer: (timer) => clearTimeout(timer as NodeJS.Timeout),
    });
  }

  return {
    name: "news",
    freezes,

    assertAdmission(chatKey, conv, trigger) {
      freezes.assert(chatKey, String(conv.id), trigger);
    },

    holdBurstForNews,

    fishOptions(): Partial<FishOptions> {
      return {
        newsPrepare: (input) => prepareNewsFromTool(input),
      };
    },

    afterOpenFish() {
      installNewsJob();
    },

    async onStart() {
      if (!newsJob) throw new Error("news_job_not_ready");
      await newsJob.recover((group) => formatChatKey("qq", "group", group));
      if (!newsScheduler) {
        newsScheduler = createScheduler({
          slots: () => (getNewsConfig().targetGroup.trim().length > 0 ? [getNewsConfig().at] : []),
          onJob: async (slot, date) => {
            const news = getNewsConfig();
            const group = news.targetGroup.trim();
            if (!group || !qqGroupAllowed(group)) {
              console.log(`[鱼缸] 新闻跳过 ${date} ${slot}（GROUPS 域外）`);
              return;
            }
            if (!newsJob) throw new Error("news_job_not_ready");
            await newsJob.start(slot, date, formatChatKey("qq", "group", group), news.preparationMinutes);
          },
          now: () => new Date(),
          ...nodeTimers,
          jobTimeoutMs: () => (getNewsConfig().preparationMinutes + 2) * 60_000,
          log: (message) => console.log(`[鱼缸] news ${message}`),
        });
      }
      newsScheduler.start();
    },

    onStop() {
      newsScheduler?.stop();
      newsJob?.stop();
    },
  };
}
