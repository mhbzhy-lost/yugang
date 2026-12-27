/**
 * 新闻播报运行时子系统（实现 RuntimeModule）。
 *
 * 零加载期副作用：不创建定时器、不打开外部连接；所有状态封装在 createNewsModule() 实例内。
 * 新闻改写由独立 Clean Subagent（agents/news/）完成：不借用目标群主鱼会话、不冻结群聊、
 * 成品经 `fish.enqueue(..., { recordTranscript: true })` 入 outbox 并立即 drain。
 */
import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { Fish } from "../harness.ts";
import type { RuntimeModule } from "../app/module.ts";
import { formatChatKey } from "../channel/address.ts";
import type { NewsTopicConfig } from "../fish-config.ts";
import type { FishModelConfig } from "../model/config.ts";
import type { ModelCircuitBreaker } from "../model/fallback.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import { OutboxDoc } from "../store.ts";
import type { SubagentModelRef, SubagentModels, SubagentUsageEntry } from "../subagents/types.ts";
import { NEWS_AGENT_NAME, runNewsSubagent } from "./news-agent.ts";
import type { NewsTopicFeed } from "./news-client.ts";
import { createNewsClient } from "./news-client.ts";
import {
  buildNewsCandidateInput,
  NEWS_SECTION_INTERVAL_MS,
  prioritySourcesByTopicOf,
  renderNewsBroadcast,
  topicLimitsOf,
  type NewsCandidateInput,
} from "./news-broadcast.ts";
import { createNewsJob, NEWS_JOB_TIMEOUT_MS, type NewsJob } from "./news-job.ts";
import { createNewsRunStore, newsOutboxKeyOf, newsRunKeyOf, type NewsBroadcast, type NewsRunRecord, type NewsRunStore } from "./news-runs.ts";
import { NEWS_SANDBOX_PER_TOPIC_INPUT } from "./news-sandbox.ts";
import { createScheduler, nodeTimers, type Scheduler } from "./scheduler.ts";
import type { GeminiSearchConfig } from "./x-search.ts";
import { withSubagentMessagesTable } from "../tools/subagent-messages.ts";

export interface NewsRuntimeConfig {
  topics: readonly NewsTopicConfig[];
  perTopicInput: number;
  perTopicOutput: number;
  at: string;
  targetGroup: string;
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
  conversationDrainable: (conversationId: number) => boolean;
  /** 子代理模型面与 news 角色候选链（`resolveSubagentModelChain(..., "news")`）。 */
  models: SubagentModels;
  circuit?: ModelCircuitBreaker;
  chainOf: (chatKey: string) => readonly FishModelConfig[];
  /** 子代理用量入账（`var/usage/<day>/`）。 */
  recordUsage: (chatKey: string, entries: readonly SubagentUsageEntry[], label: string) => void;
  /**
   * 新闻编辑沙盒（可选）：每次 collect / 改写期才解析，拿到客户端即走沙盒自主翻阅模式（候选池同步放大），
   * 拿不到或写失败降级内联清单；缺省不启用（本模块不读环境变量，由 src/app/runtime.ts 接线）。
   */
  sandboxClient?: () => SandboxClient | undefined;
  /** 新闻编辑联网核实的凭据（可选）：改写期才解析；缺省无 search 腿。 */
  searchDeps?: () => { searchKey?: string; geminiSearch?: GeminiSearchConfig };
}

export interface NewsPublisher {
  /** 成品同事务写 `fish.outbound` 并入 outbox；账本已先 CAS 落 done。 */
  enqueue(input: { conversationId: string; key: string; broadcast: NewsBroadcast }): Promise<void>;
  drain(conversationId: string): Promise<number>;
  outbox(conversationId: string, key: string): Promise<"absent" | "queued" | "sending">;
}

export function createNewsPublisher(deps: {
  ctx: Context;
  getFish: () => Fish;
  conversationDrainable?: (conversationId: number) => boolean;
}): NewsPublisher {
  return {
    async enqueue({ conversationId, key, broadcast }) {
      // 多板块成品按非空板块拆成多条独立消息；旧账本只有 text 时回退单条
      const items = broadcast.messages && broadcast.messages.length > 0 ? [...broadcast.messages] : [broadcast.text];
      await deps.getFish().enqueue(
        Number(conversationId),
        {
          items,
          quote: false,
          at: Date.now(),
          key,
          // 多板块独立消息之间固定 3 秒：整批原子排槽，不被全局配速拉长也不被并发消息插队；单条不附
          ...(items.length > 1 ? { itemIntervalMs: NEWS_SECTION_INTERVAL_MS } : {}),
        },
        { recordTranscript: true },
      );
    },
    async drain(conversationId) {
      const id = Number(conversationId);
      return deps.conversationDrainable && !deps.conversationDrainable(id) ? 0 : deps.getFish().drain([id]);
    },
    async outbox(conversationId, key) {
      const box = await deps.getFish().harness.snapshot(OutboxDoc, Number(conversationId), deps.ctx);
      return box?.queue.find((entry) => entry.key === key)?.status ?? "absent";
    },
  };
}

export interface NewsModule extends RuntimeModule {}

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
    conversationDrainable,
    models,
    circuit,
    chainOf,
    recordUsage,
  } = deps;

  let newsClient: ReturnType<typeof createNewsClient> | undefined;
  let newsRunStore: NewsRunStore | undefined;
  let newsJob: NewsJob | undefined;
  let newsScheduler: Scheduler | undefined;
  /** 后台恢复（onStart 不阻塞）：onStop 时先中止，避免恢复期的改写与停机并发。 */
  let recovery: { controller: AbortController; done: Promise<void> } | undefined;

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

  /** 目标群当前人格正文：默认人格走 prompts.persona，其余走人格书；缺书回落默认。 */
  function personaBody(name: string): string {
    const prompts = getFish().prompts;
    return name === "默认" ? prompts.persona : (prompts.personas[name]?.body ?? prompts.persona);
  }

  function installNewsJob(): void {
    const fish = getFish();
    newsRunStore = createNewsRunStore(fish.harness, ctx);
    const store = newsRunStore;
    const publisher = createNewsPublisher({ ctx, getFish, conversationDrainable });
    newsJob = createNewsJob({
      store,
      now: Date.now,
      collect: () => {
        const news = getNewsConfig();
        // 沙盒模式：编辑自己在沙盒里翻原始料，候选池放大到单源上限量级；内联模式维持配置值（清单直接进 prompt）
        const perTopicInput = deps.sandboxClient?.() ? Math.max(news.perTopicInput, NEWS_SANDBOX_PER_TOPIC_INPUT) : news.perTopicInput;
        return client().collectForTopics([...news.topics], { perTopicInput });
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
        // 白名单先于会话：群已移出 GROUPS（配置改了）就不得再绑定、不得再向群外发早报，哪怕存量账里的会话还在
        if (!qqGroupAllowed(run.targetGroup)) {
          console.log(`[鱼缸] 新闻存量账 ${newsRunKeyOf(run.localDay, run.targetGroup)} 所属群已移出 GROUPS，拒绝绑定`);
          return undefined;
        }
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
      agent: async ({ run, chatKey, feeds, candidates, signal }) => {
        const sandboxClient = deps.sandboxClient?.();
        const search = deps.searchDeps?.() ?? {};
        // 分板块配额：各板块独立上限（maxOutput）与重点来源（prioritySources）透传给编辑，沙盒 / 内联 / 降级三条路径都看得到
        const news = getNewsConfig();
        const result = await runNewsSubagent({
          persona: personaBody(run.effectivePersona),
          feeds,
          perTopicOutput: news.perTopicOutput,
          topicLimits: topicLimitsOf(news.topics),
          prioritySourcesByTopic: prioritySourcesByTopicOf(news.topics),
          candidates,
          // 播报日期随账本透传：内联清单 / 沙盒索引与任务各标一行，编辑据此剔除旧闻
          localDay: run.localDay,
          ...(sandboxClient ? { sandboxClient } : {}),
          ...(search.searchKey !== undefined ? { searchKey: search.searchKey } : {}),
          ...(search.geminiSearch !== undefined ? { geminiSearch: search.geminiSearch } : {}),
          toolMessages: withSubagentMessagesTable(getFish().prompts.messages),
          modelChain: chainOf(chatKey).map((config) => ({ provider: config.providerId, modelId: config.modelId })),
          models,
          ...(circuit ? { circuit } : {}),
          signal,
        });
        recordUsage(chatKey, result.usage, NEWS_AGENT_NAME);
        if (!result.ok) return { ok: false, reason: result.reason };
        // 无总长截断：每个非空板块一条独立消息，发布器按 messages 入队
        const broadcast = renderNewsBroadcast(run.localDay, result.digest, candidates.index, getFish().prompts.messages);
        if (!broadcast.text || broadcast.links.length === 0) return { ok: false, reason: "render_empty" };
        return { ok: true, broadcast };
      },
      enqueue: ({ run, broadcast }) => publisher.enqueue({
        conversationId: run.conversationId,
        key: newsOutboxKeyOf(run.localDay, run.targetGroup),
        broadcast,
      }),
      drain: (conversationId) => publisher.drain(conversationId),
      outbox: (conversationId, key) => publisher.outbox(conversationId, key),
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

    afterOpenFish() {
      installNewsJob();
    },

    async onStart() {
      if (!newsJob) throw new Error("news_job_not_ready");
      // 存量账恢复（旧 prepared 发布 / running 续跑）可能要跑一轮改写、耗时数分钟：放后台，不阻塞启动；
      // 调度器与恢复期靠 newsJob 的 active 单飞互斥（同日同群不会双跑），停机时 onStop 先中止恢复再停调度器与作业
      const controller = new AbortController();
      const done = newsJob
        .recover((group) => formatChatKey("qq", "group", group), controller.signal)
        .catch((error: unknown) => {
          console.error(`[鱼缸] 新闻存量账恢复异常 ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          if (recovery?.controller === controller) recovery = undefined;
        });
      recovery = { controller, done };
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
            await newsJob.start(slot, date, formatChatKey("qq", "group", group));
          },
          now: () => new Date(),
          ...nodeTimers,
          // 作业自带硬超时与退避；调度器只是再宽一分钟的保险丝。
          jobTimeoutMs: () => NEWS_JOB_TIMEOUT_MS + 60_000,
          log: (message) => console.log(`[鱼缸] news ${message}`),
        });
      }
      newsScheduler.start();
    },

    onStop() {
      // 先标记恢复中止（recover 在每条存量账之间检查 signal），再停调度器与作业（作业 stop 中止在途改写）
      recovery?.controller.abort("stop");
      newsScheduler?.stop();
      newsJob?.stop();
    },
  };
}
