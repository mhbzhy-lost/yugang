/**
 * 会话解析域：chatKey ↔ Conversation / GroupProfile / 人格解析与忙态机械回复。
 */
import type { Context } from "@earendil-works/chord/context";
import { ProviderDoc, type Conversation } from "@earendil-works/pi-durable";
import type { Fish, GroupProfile } from "../harness.ts";
import type { AdapterRegistry } from "../channel/registry.ts";
import {
  isGroupChatKey,
  normalizeMasters,
  parseChatAddress,
  platformOfChatKey,
  type MasterMap,
} from "../channel/address.ts";
import { ChatsDoc } from "../store.ts";

export interface SessionResolverDeps {
  getFish: () => Fish;
  ctx: Context;
  masters: MasterMap;
  registry: AdapterRegistry;
  chatKeys: Map<string, string>;
  mappingKeys: Map<string, string>;
  conversations: Map<string, Conversation>;
  conversationLoading: Map<string, Promise<Conversation>>;
  drainLoop: () => Promise<void>;
}

export interface SessionResolver {
  masterIdOf(chatKey: string): string;
  profileFor(chatKey: string): Promise<GroupProfile | undefined>;
  chatKeyFor(conversationId: string | number): string | undefined;
  personaOfChatKey(chatKey: string): Promise<{ persona: string; effective: string }>;
  conversationFor(chatKey: string): Promise<Conversation>;
  sendBusyReplies(conv: Conversation, messageIds: readonly (number | string | undefined)[]): Promise<void>;
}

export function createSessionResolver(deps: SessionResolverDeps): SessionResolver {
  const {
    getFish,
    ctx,
    masters,
    registry,
    chatKeys,
    mappingKeys,
    conversations,
    conversationLoading,
    drainLoop,
  } = deps;

  /**
   * pi-durable 传给 `streamSimple` 的 `opts.sessionId` 是 `ProviderDoc` 的 uuidv7，不是 `Conversation.id`。
   * 这里把它同步登记到独立映射表（不混入 chatKeys：那边按 conv.id 迭代做补发 / 路由），
   * 使 `chatKeyFor` 同时认 `conv.id` 与 providerSessionId，会话级 temperature 作用域才能精准命中。
   */
  const providerChatKeys = new Map<string, string>();
  const providerSessionLoading = new WeakMap<Conversation, Promise<void>>();
  /** 已登记过的会话：缓存命中路径零额外 await（回注出队等调用方依赖 conversationFor 的同步时序）。 */
  const providerSessionRegistered = new WeakSet<Conversation>();

  async function registerProviderSession(conv: Conversation, chatKey: string): Promise<void> {
    if (providerSessionRegistered.has(conv)) return;
    const inflight = providerSessionLoading.get(conv);
    if (inflight) return inflight;
    const load = (async () => {
      const fish = getFish();
      const existing = await fish.harness.snapshot(ProviderDoc, conv.id, ctx);
      let sessionId = existing?.sessionId;
      if (sessionId === undefined) {
        // 与 pi-durable ensureProviderSessionId 同逻辑：仅缺失（旧会话）时一次 commit 触发 initial()，正常路径零写盘
        await fish.harness.commit(async (tx) => {
          sessionId = (await tx.doc(ProviderDoc, conv.id)).sessionId;
        }, ctx);
      }
      if (sessionId !== undefined) providerChatKeys.set(sessionId, chatKey);
      providerSessionRegistered.add(conv);
    })();
    providerSessionLoading.set(conv, load);
    try {
      await load;
    } finally {
      providerSessionLoading.delete(conv);
    }
  }

  /** 该会话所在平台的主人号（GroupProfile.master 等按会话取主人）；平台不可判定 / 未配为空串。 */
  function masterIdOf(chatKey: string): string {
    const platform = platformOfChatKey(chatKey);
    return platform === undefined ? "" : normalizeMasters(masters)[platform] ?? "";
  }

  /** 群档案：只在第一次见到这个群时抓一次，之后由 transcript 记着。不采信群名/群主等平台外部文本。 */
  async function profileFor(chatKey: string): Promise<GroupProfile | undefined> {
    const adapter = registry.forChatKey(chatKey);
    if (!adapter?.groupInfo || !adapter.groupMembers) return undefined;
    const info = await adapter.groupInfo(chatKey);
    if (!info) return undefined;
    const members = await adapter.groupMembers(chatKey);
    return {
      groupId: parseChatAddress(chatKey)?.id ?? "",
      count: info.count || members.length,
      master: masterIdOf(chatKey),
      members,
    };
  }

  /**
   * conversationId → 原始 chatKey。
   * chatKeys 的键历史上两种写法都有（conversationFor 用数字 id，重启装载用字符串），两种都认，
   * 否则主动 @ 与 watch 的成员校验在未重启的会话上会永远拿不到群号。
   */
  function chatKeyFor(conversationId: string | number): string | undefined {
    const key = String(conversationId);
    return chatKeys.get(key) ?? providerChatKeys.get(key);
  }

  /**
   * 该群当前人格（conversationFor 与 T13 弹药的记忆 doc key 共用同一份解析）：
   * ChatsDoc 现读，返回原始值与悬空回退后的生效值（回退规则与 group() 同）。
   */
  async function personaOfChatKey(chatKey: string): Promise<{ persona: string; effective: string }> {
    const fish = getFish();
    const snapshot = await fish.harness.snapshot(ChatsDoc, ctx);
    const persona = snapshot?.personas?.[chatKey] ?? "默认";
    const effective = persona !== "默认" && !fish.personas.includes(persona) ? "默认" : persona;
    return { persona, effective };
  }

  async function conversationFor(chatKey: string): Promise<Conversation> {
    const fish = getFish();
    // 当前人格：非变更式读取（严禁对 snapshot() 结果赋值）；fish.group 拿原始值（悬空它自己回退）
    const { persona, effective } = await personaOfChatKey(chatKey);
    const mapKey = effective === "默认" ? chatKey : `${chatKey}#${effective}`;
    const existing = conversations.get(mapKey);
    const inflightLoad = conversationLoading.get(mapKey);
    if (existing) {
      if (!providerSessionRegistered.has(existing)) await registerProviderSession(existing, chatKey);
      return existing;
    }
    if (inflightLoad) {
      const conv = await inflightLoad;
      if (!providerSessionRegistered.has(conv)) await registerProviderSession(conv, chatKey);
      return conv;
    }
    const load = (async () => {
      const profile = isGroupChatKey(chatKey) ? await profileFor(chatKey) : undefined;
      const conv = await fish.group(chatKey, profile, persona);
      conversations.set(mapKey, conv);
      await registerProviderSession(conv, chatKey);
      // 路由永远用原始 chatKey（剥离 #人格 后缀），否则 emit 解析不出数字 id
      chatKeys.set(String(conv.id), chatKey);
      mappingKeys.set(String(conv.id), mapKey);
      return conv;
    })();
    conversationLoading.set(mapKey, load);
    try {
      return await load;
    } finally {
      if (conversationLoading.get(mapKey) === load) {
        conversationLoading.delete(mapKey);
      }
    }
  }

  /** 会话忙（换页 / 收图轮）时：被@的给一句机械回复（同样走 outbox 唯一出口），其余直接等下一轮。 */
  async function sendBusyReplies(conv: Conversation, messageIds: readonly (number | string | undefined)[]): Promise<void> {
    const fish = getFish();
    const items = [String(fish.prompts.messages["busy_reply"] ?? "[busy]")];
    let queued = false;
    for (const messageId of messageIds) {
      if (messageId === undefined) continue;
      await fish.enqueue(conv.id, {
        items,
        quote: true,
        quoteId: messageId,
        quoteForce: true,
        at: Date.now(),
        key: `busy:${messageId}`, // 幂等键：崩溃重放不重复发
      });
      queued = true;
    }
    if (queued) await drainLoop();
  }

  return {
    masterIdOf,
    profileFor,
    chatKeyFor,
    personaOfChatKey,
    conversationFor,
    sendBusyReplies,
  };
}
