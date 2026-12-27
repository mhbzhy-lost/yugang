/**
 * QQ + 微信并发服务端到端离线集成验收（多平台计划 Task 7）。
 *
 * 单进程同时挂载：真实 QQAdapter（OneBot 窄客户端 mock）+ 真实 WeChatAdapter（真实 IlinkTransport，IlinkClient
 * 注入 mock fetch）+ AdapterRegistry（src/app/adapters.ts 与生产共用的装配缝）+ openFish（faux provider 按请求内容
 * 路由应答；零网络、零真实 key）。宿主接线与 src/app/runtime.ts 同口径：入站先过 isAuthorizedChatSource（runtime 导出的
 * 真实安全域判定，对隔离环境里装配的真实注册表求值）→ gate 判决留痕 → 会话提交；outbox → fish.drain → emit →
 * registry.forChatKey 路由到所属平台适配器；react 贴表情工具已于 2026-12-21 恢复（表情输入经 src/screenshot/faces.ts 单一真源解析，
 * 微信等无表情回应能力的平台由 capabilitiesOf 显式拒绝）。runtime.ts 本体是模块装载即建 OneBot 与注册表的单例
 * 装配，无法注入 mock 协议端，其接线以源码断言钉住（同 test/round-guard.test.ts 先例）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { buildFallbackBrief, createSocialStateTracker } from "@yugang/context";
import { isGroupChatKey } from "../src/channel/address.ts";
import type { ChannelMessage } from "../src/channel/types.ts";
import type { QqOneBotClient } from "../src/adapters/qq/index.ts";
import type { IncomingMessage } from "../src/qq/types.ts";
import type { IlinkSleep } from "../src/adapters/wechat/ilink-transport.ts";
import type { Fish } from "../src/harness.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROMPTS = join(ROOT, "prompt");
const WORK = mkdtempSync(join(tmpdir(), "yg-multiplatform-"));

// 在首次 import runtime.ts / paths.ts 前把路径、凭据与平台开关全部隔离到临时目录，绝不触碰真实工作区
const RT_ROOT = join(WORK, "rt-root");
const RT_HOME = join(WORK, "rt-home");
mkdirSync(join(RT_ROOT, "config"), { recursive: true });
mkdirSync(RT_HOME, { recursive: true });
writeFileSync(
  join(RT_ROOT, "config", "models.json"),
  JSON.stringify({
    models: { main: { provider: "mock", model: "mock-1" } },
    providers: { mock: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "mock-1" }] } },
  }),
);
// 微信登录态只住 auth.json 的 wechat 键（0600）；botToken 是假值，仅供隔离环境里的 runtime 装配读取
const WECHAT_TOKEN = "tok-multiplatform-DO-NOT-LOG";
writeFileSync(
  join(RT_ROOT, "config", "auth.json"),
  JSON.stringify({
    mock: { type: "api_key", key: "sk-mock-main" },
    wechat: { botToken: WECHAT_TOKEN, ilinkBotId: "bot_1@im.bot", ilinkUserId: "wx_master", apiBase: "https://ilink.invalid", updatedAt: 1 },
  }),
  { mode: 0o600 },
);

const ENV_KEYS = [
  "YUGANG_ROOT",
  "YUGANG_HOME",
  "YUGANG_FISH_CONFIG",
  "SLANG_DB_PATH",
  "PROMPT_ROOT",
  "AGENTS_ROOT",
  "MEDIA_ROOT",
  "WORKSPACE_ROOT",
  "MASTER_QQ",
  "GROUPS",
  "QQ_ENABLED",
  "WECHAT_ENABLED",
  "MASTER_WECHAT",
  "ONEBOT_WS_URL",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<(typeof ENV_KEYS)[number], string | undefined>;
process.env.YUGANG_ROOT = RT_ROOT;
process.env.YUGANG_HOME = RT_HOME;
process.env.YUGANG_FISH_CONFIG = join(RT_ROOT, "fish.config.json");
process.env.SLANG_DB_PATH = join(RT_HOME, "slang.db");
process.env.PROMPT_ROOT = PROMPTS;
process.env.AGENTS_ROOT = join(ROOT, "agents");
process.env.MEDIA_ROOT = join(RT_HOME, "media");
process.env.WORKSPACE_ROOT = join(RT_HOME, "workspace");
// 双平台同时启用：QQ 主人 1000 / 群 42；微信主人 wx_master
process.env.MASTER_QQ = "1000";
process.env.GROUPS = "42";
process.env.QQ_ENABLED = "true";
process.env.WECHAT_ENABLED = "true";
process.env.MASTER_WECHAT = "wx_master";
process.env.ONEBOT_WS_URL = "ws://127.0.0.1:9";

const { openFish } = await import("../src/harness.ts");
const { runGroupSpeaker } = await import("../src/app/group-speaker.ts");
const { isAuthorizedChatSource } = await import("../src/app/runtime.ts");
const { buildAdapterRegistry } = await import("../src/app/adapters.ts");
const { IlinkClient } = await import("../src/adapters/wechat/ilink-client.ts");
const { IlinkStateStore } = await import("../src/adapters/wechat/ilink-state.ts");
const { createIlinkTransport, ILINK_PAUSE_MS } = await import("../src/adapters/wechat/ilink-transport.ts");
const { createWeChatAdapter } = await import("../src/adapters/wechat/index.ts");
const { createGate } = await import("../src/channel/gate.ts");
const { createSendFailure } = await import("../src/channel/types.ts");
const { renderMemoryTranscriptFromView } = await import("../src/compact.ts");
const { extractMemories } = await import("../src/memory/extract.ts");
const { MEMORY_RECALL_PREFIX } = await import("../src/memory/render.ts");
const { privateMemoryKeyOf } = await import("../src/memory/scope.ts");
const { loadPrompts } = await import("../src/prompt/index.ts");
const { MemoryDoc, MemoryPendingDoc, MemoryPrivateDoc, OutboxDoc } = await import("../src/store.ts");

for (const key of ENV_KEYS) {
  const value = savedEnv[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

test.after(() => rmSync(WORK, { recursive: true, force: true }));

const ctx = BACKGROUND_CONTEXT;
const QQ_MASTER = "1000";
const QQ_GROUP = "qq:group:42";
const WX_MASTER = "wx_master";
const WX_PRIVATE = `wechat:private:${WX_MASTER}`;
const PERSONA = "默认";
const INBOUND_KIND = "fish.inbound";
const API_BASE = "https://ilink.invalid";
const CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";

// ───────────────────────── OneBot 窄客户端 mock ─────────────────────────

function mockOnebot() {
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string, ...args: unknown[]): void => {
    (calls[name] ??= []).push(args);
  };
  const messages = new Set<(msg: IncomingMessage) => void>();
  const sent = new Set<(chatKey: string) => void>();
  const client: QqOneBotClient = {
    selfId: 10001,
    isConnected: () => true,
    onMessage: (handler) => {
      messages.add(handler);
      return () => {
        messages.delete(handler);
      };
    },
    onSent: (handler) => {
      sent.add(handler);
      return () => {
        sent.delete(handler);
      };
    },
    onPoke: () => () => {},
    connect: async () => {
      record("connect");
    },
    close: () => {
      record("close");
    },
    sendGroup: async (groupId: number, texts: readonly string[]) => {
      record("sendGroup", groupId, [...texts]);
      return texts.map((text, index) => {
        for (const handler of sent) handler(`qq:group:${groupId}`);
        return `${100 + index}:${text}`;
      });
    },
    sendPrivate: async (userId: number, texts: readonly string[]) => {
      record("sendPrivate", userId, [...texts]);
    },
    sendImageGroup: async (groupId: number, filePath: string) => {
      record("sendImageGroup", groupId, filePath);
      return 777;
    },
    sendImagePrivate: async () => {},
    sendFileGroup: async () => {},
    sendFilePrivate: async () => {},
    sendVoiceGroup: async () => {},
    sendVoicePrivate: async () => {},
    react: async (messageId: number | string, emoji: string) => {
      record("react", messageId, emoji);
    },
    sendPoke: async () => {},
    groupInfo: async () => null,
    groupMembers: async () => [{ nickname: "张三", userId: "2000" }],
    videoUrl: async () => "https://example.invalid/v.mp4",
  };
  return {
    client,
    calls,
    pushMessage: (msg: IncomingMessage) => {
      for (const handler of messages) handler(msg);
    },
  };
}

/** QQ 群消息（OneBot 形态）。 */
function qqGroupMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    chatKey: QQ_GROUP,
    groupId: 42,
    userId: 2000,
    nickname: "张三",
    text: "@鱼 早上好",
    mentionsBot: true,
    mentions: [{ qq: "10001", name: "鱼", kind: "bot" }],
    arrivalSeq: 7,
    atOthers: [],
    atOtherNames: [],
    messageId: 4242,
    images: [],
    imageSegments: [],
    replyIds: [],
    ...overrides,
  };
}

// ───────────────────────── iLink 服务端 mock（按需投递 / 可编程 sendmessage） ─────────────────────────

interface RecordedCall {
  url: string;
  body: string;
  json(): Record<string, unknown>;
}
type Route = (call: RecordedCall, init?: RequestInit) => Response | Promise<Response>;

const RAW_UINT64 = "__UINT64__";
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value).replaceAll(`"${RAW_UINT64}"`, "90071992547409931"), {
    status,
    headers: { "content-type": "application/json" },
  });

function abortError(): Error {
  const error = new Error("This operation was aborted") as Error & { name: string };
  error.name = "AbortError";
  return error;
}

/** 挂起到 abort（与真实 fetch 被中止一致）；onAbort 先于 reject 收尾。 */
function hangUntilAbort(init: RequestInit | undefined, onAbort?: () => void): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    const fire = (): void => {
      onAbort?.();
      reject(abortError());
    };
    if (!signal) return;
    if (signal.aborted) fire();
    else signal.addEventListener("abort", fire, { once: true });
  });
}

/** 微信入站单聊 wire 形态。 */
function wxInbound(text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: RAW_UINT64,
    from_user_id: WX_MASTER,
    to_user_id: "bot_1@im.bot",
    message_type: 1,
    message_state: 2,
    context_token: "ctx_in",
    item_list: [{ type: 1, text_item: { text } }],
    ...overrides,
  };
}

function wechatServer() {
  const calls: RecordedCall[] = [];
  const pending: Record<string, unknown>[] = [];
  const waiters = new Set<() => void>();
  let polls = 0;
  let sendMode: "ok" | "stale" = "ok";
  const route: Route = (call, init) => {
    if (call.url.endsWith("/ilink/bot/getupdates")) {
      polls += 1;
      // 首轮是 start() 的探针：必须立即成功；之后有货立即给，没货挂起到投递或中止
      if (polls === 1 || pending.length > 0) {
        return json({ ret: 0, msgs: pending.splice(0), get_updates_buf: `buf-${polls}` });
      }
      // 没货：挂起到投递（给货）或中止（客户端停轮询 / 超时）
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        const cleanup = (): void => {
          waiters.delete(wake);
          signal?.removeEventListener("abort", onAbort);
        };
        const wake = (): void => {
          cleanup();
          resolve(json({ ret: 0, msgs: pending.splice(0), get_updates_buf: `buf-${polls}` }));
        };
        const onAbort = (): void => {
          cleanup();
          reject(abortError());
        };
        waiters.add(wake);
        if (!signal) return;
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (call.url.endsWith("/ilink/bot/getconfig")) return json({ ret: 0, typing_ticket: "ticket-1" });
    if (call.url.endsWith("/ilink/bot/sendtyping")) return json({ ret: 0 });
    if (call.url.endsWith("/ilink/bot/sendmessage")) {
      return sendMode === "stale" ? json({ ret: -14, errmsg: "session timeout" }) : json({ message_id: RAW_UINT64, ret: 0, context_token: "ctx_out" });
    }
    return json({ ret: -1, errmsg: "not mocked" }, 404);
  };
  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    const call: RecordedCall = { url, body, json: () => JSON.parse(body) as Record<string, unknown> };
    calls.push(call);
    return route(call, init);
  };
  return {
    fetchMock,
    calls,
    pushInbound: (messages: Record<string, unknown>[]) => {
      pending.push(...messages);
      for (const wake of [...waiters]) wake();
    },
    setSendMode: (mode: "ok" | "stale") => {
      sendMode = mode;
    },
    sentMessages: () =>
      calls
        .filter((call) => call.url.endsWith("/ilink/bot/sendmessage"))
        .map((call) => (JSON.parse(call.body) as { msg: Record<string, unknown> }).msg),
  };
}

/** 传输层 sleep：冷却期（≥1 分钟）挂起到中止；重试 / 退避缩短到 5ms，让离线测试跑得快。 */
const fastSleep: IlinkSleep = (ms, signal) => {
  if (ms >= 60_000) return hangUntilAbort({ signal }).then(() => undefined, () => undefined);
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, Math.min(ms, 5));
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
};

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ───────────────────────── 宿主接线（与 runtime.ts 同口径） ─────────────────────────

interface RoundScript {
  /** 第 n 次模型请求（0 起）的应答；超出脚本 = 收尾文本。 */
  steps: Array<ReturnType<typeof fauxAssistantMessage>>;
}

/** faux 应答路由：按请求转录里的轮次标记找到脚本，按该轮第几次请求取应答；两平台并发时互不串台。 */
function scriptRouter(scripts: Map<string, RoundScript>): FauxResponseFactory {
  const seen = new Map<string, number>();
  return (context) => {
    const haystack = JSON.stringify(context.messages);
    const marker = [...scripts.keys()].find((key) => haystack.includes(key));
    assert.ok(marker, "模型请求里没有轮次标记");
    const index = seen.get(marker) ?? 0;
    seen.set(marker, index + 1);
    const step = scripts.get(marker)!.steps[index];
    return step ?? fauxAssistantMessage("好了");
  };
}

interface Stack {
  fish: Fish;
  /** 群聊 Speaker 实际入队发言（跨场景累计）。 */
  speakerOutcomes: string[];
  qq: ReturnType<typeof mockOnebot>;
  wechat: ReturnType<typeof wechatServer>;
  transport: ReturnType<typeof createIlinkTransport>;
  transportLogs: string[];
  gateLogs: string[];
  dropped: string[];
  recent: Map<string, string[]>;
  registry: ReturnType<typeof buildAdapterRegistry>;
  conversation(chatKey: string): Promise<Awaited<ReturnType<Fish["group"]>>>;
  dispatchInbound(message: ChannelMessage): Promise<void>;
  close(): Promise<void>;
}

async function boot(scripts: Map<string, RoundScript>): Promise<Stack> {
  const prompts = loadPrompts(PROMPTS);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  // 同一个路由器重复排队：轮内第 n 次请求的应答靠它自己的计数，不能每次 new 一个
  const router = scriptRouter(scripts);
  faux.setResponses(Array.from({ length: 64 }, () => router));

  const masters = { qq: QQ_MASTER, wechat: WX_MASTER };
  const groupsByPlatform = { qq: ["42"] };
  const gate = createGate({ masters, groupsByPlatform });
  const gateLogs: string[] = [];
  const dropped: string[] = [];
  const recent = new Map<string, string[]>();
  const chatKeys = new Map<string, string>();
  const triggers = new Map<string, { messageId?: string; mentionsBot: boolean; quoteIds: Set<string> }>();

  const qq = mockOnebot();
  const wechat = wechatServer();
  const stateDir = mkdtempSync(join(WORK, "wx-state-"));
  const mediaRoot = mkdtempSync(join(WORK, "media-"));
  const transportLogs: string[] = [];
  const client = new IlinkClient({ apiBase: API_BASE, cdnBase: CDN_BASE, botToken: WECHAT_TOKEN, fetch: wechat.fetchMock });
  const transport = createIlinkTransport({
    client,
    state: new IlinkStateStore({ authPath: join(stateDir, "auth.json"), statePath: join(stateDir, "state.json") }),
    mediaRoot,
    selfId: "bot_1@im.bot",
    startProbeMs: 500,
    sleep: fastSleep,
    log: (line) => transportLogs.push(line),
    warn: (line) => transportLogs.push(line),
  });
  const registry = buildAdapterRegistry({
    qq: { client: qq.client },
    wechatTransportFactory: () => createWeChatAdapter(transport),
  });

  const fish = await openFish({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.provider.id, modelId: faux.models[0]!.id },
    promptRoot: PROMPTS,
    mediaRoot,
    workspaceRoot: mkdtempSync(join(WORK, "ws-")),
    masters,
    capabilitiesOf: (conversationId) => {
      const chatKey = chatKeys.get(String(conversationId));
      return chatKey === undefined ? undefined : registry.forChatKey(chatKey)?.capabilities;
    },
    chatKeyOf: (conversationId) => chatKeys.get(String(conversationId)),
    triggerOf: (roundId) => triggers.get(String(roundId)),
    emit: async (conversationId, payload) => {
      const chatKey = chatKeys.get(String(conversationId));
      const adapter = chatKey === undefined ? undefined : registry.forChatKey(chatKey);
      if (chatKey === undefined || adapter === undefined) throw createSendFailure(`会话 ${String(conversationId)} 没有对应的平台适配器`, { notSent: true });
      const quoteId = payload.quoteId !== undefined && String(payload.quoteId).length > 0 ? String(payload.quoteId) : undefined;
      const options = { ...(payload.quote && quoteId !== undefined ? { quote: quoteId } : {}), ...(payload.mentions?.length ? { mentions: payload.mentions } : {}) };
      return adapter.sendText(chatKey, payload.items, options);
    },
    react: async (conversationId, emoji, messageId) => {
      if (messageId === undefined) throw new Error(prompts.messages["react_no_target"] ?? "no target message");
      const chatKey = chatKeys.get(String(conversationId));
      const adapter = chatKey === undefined ? undefined : registry.forChatKey(chatKey);
      if (!adapter?.react) throw new Error(prompts.messages["platform_unsupported_react"] ?? "platform_unsupported_react");
      // 参数顺序以 ChannelAdapter.react(chatKey, messageId, emoji) 为准
      await adapter.react(chatKey!, String(messageId), emoji);
    },
  });
  void stateDir;

  const conversations = new Map<string, Awaited<ReturnType<Fish["group"]>>>();
  const conversation = async (chatKey: string): Promise<Awaited<ReturnType<Fish["group"]>>> => {
    const existing = conversations.get(chatKey);
    if (existing) return existing;
    const profile = chatKey === QQ_GROUP ? { groupId: "42", count: 3, master: QQ_MASTER, members: [{ nickname: "张三", userId: "2000" }] } : undefined;
    const conv = await fish.group(chatKey, profile);
    conversations.set(chatKey, conv);
    chatKeys.set(String(conv.id), chatKey);
    return conv;
  };

  const dispatchInbound = async (message: ChannelMessage): Promise<void> => {
    // ① 安全域（runtime.isAuthorizedChatSource 对隔离环境里装配的真实注册表求值）→ recent 流水
    if (!isAuthorizedChatSource(message.chatKey, message.userId, message.groupId)) {
      dropped.push(message.chatKey);
      return;
    }
    recent.set(message.chatKey, [...(recent.get(message.chatKey) ?? []), message.text]);
    // ② 规则闸：判决留痕格式与 runtime.gateStage 一致
    const decision = await gate.decide({ msg: { chatKey: message.chatKey, groupId: message.groupId, mentionsBot: message.mentionsBot } });
    const verdict = (decision.enter ? "enter:" : "skip:") + decision.reason;
    const line = `[fish] gate ${message.chatKey} ${message.nickname.slice(0, 12)} -> ${verdict}`;
    gateLogs.push(line);
    if (!decision.enter) return;
    // ③ 成轮：结构化 fish.inbound entry（记忆抽取数据源）+ 轮级触发绑定，轮毕 drain
    const conv = await conversation(message.chatKey);
    const messageId = message.messageId === undefined ? undefined : String(message.messageId);
    const content = `> 消息起始\n[m:${messageId ?? "1"}] ${message.nickname}(${message.userId}): ${message.text}\n> 消息结束`;
    const submission = await conv.submit(
      {
        type: "input",
        content,
        entry: { kind: INBOUND_KIND, data: { chatKey: message.chatKey, userId: message.userId, nickname: message.nickname, text: message.text } },
      },
      ctx,
    );
    triggers.set(String(submission.id), { messageId, mentionsBot: message.mentionsBot, quoteIds: new Set(messageId === undefined ? [] : [messageId]) });
    const result = await submission.wait(ctx);
    assert.equal(result.status, "done", `轮次未正常结束：${message.chatKey} ${JSON.stringify(result)}`);
    // ④ 群聊：Brain 只交棒，发声层 Speaker 单轨出站（runGroupSpeaker → fish.enqueue → 适配器）
    if (isGroupChatKey(message.chatKey)) await speak(conv, message, content);
    await fish.drain();
  };

  const socialState = createSocialStateTracker();
  const speakerOutcomes: string[] = [];
  const speaker = { provider: faux.provider.id, modelId: faux.models[0]!.id };
  const speak = async (conv: Awaited<ReturnType<typeof conversation>>, message: ChannelMessage, beat: string): Promise<void> => {
    const msgId = message.messageId === undefined ? "1" : String(message.messageId);
    const recentMessages = [{ msgId, speakerId: String(message.userId), speakerName: message.nickname, text: message.text, at: Date.now() }];
    socialState.observe(recentMessages[0]!);
    const outcome = await runGroupSpeaker({
      prompts,
      chatKey: message.chatKey,
      conversationId: conv.id,
      packet: { beat, brief: buildFallbackBrief(recentMessages, message.text), snapshot: socialState.snapshot(), recentMessages },
      candidates: [speaker],
      quoteIds: [msgId],
      anchorMsgId: msgId,
      mustReply: message.mentionsBot,
      seenLinks: new Set<string>(),
      enqueue: (payload, options) => fish.enqueue(conv.id, payload, options),
      onSayCall: (text) => {
        socialState.observe({ msgId: `self-${speakerOutcomes.length}`, speakerId: "bot", speakerName: "鱼", text, at: Date.now(), isSelf: true });
      },
      models,
    });
    assert.equal(outcome.error, undefined, `Speaker 异常：${outcome.error}`);
    speakerOutcomes.push(...outcome.spokenTexts);
  };

  registry.onMessage((message) => {
    void dispatchInbound(message).catch((error: unknown) => {
      throw error;
    });
  });
  await registry.startAll();
  await until(() => transport.isConnected());

  return {
    fish,
    qq,
    wechat,
    transport,
    transportLogs,
    gateLogs,
    speakerOutcomes,
    dropped,
    recent,
    registry,
    conversation,
    dispatchInbound,
    close: async () => {
      await registry.stopAll();
      await fish.close();
    },
  };
}

const sayWords = (text: string) => fauxAssistantMessage([fauxToolCall("say_words", { replies: [{ messages: [text] }] })], { stopReason: "toolUse" });
/** 群聊主鱼（Brain）：唯一产出是交棒 Speaker 的情境简报。 */
const brainHandoff = () =>
  fauxAssistantMessage([fauxToolCall("submit_situation_brief", { action: "handoff", reason: "群友在问机器人" })], { stopReason: "toolUse" });
/** 群聊发声层（Speaker）：单轮纯文本。 */
const speakerSay = (text: string) => fauxAssistantMessage(text);
const react = (emoji: string, quoteMsgId?: string) =>
  fauxAssistantMessage([fauxToolCall("react", quoteMsgId === undefined ? { emoji } : { emoji, quoteMsgId })], { stopReason: "toolUse" });

// ───────────────────────── 场景 ─────────────────────────

test("1. 双平台并发：QQ 群 @ 轮与微信主人私聊同时到达，各自过安全域与闸、独立成轮、经各自适配器出站且互不串线", async () => {
  const QQ_MARKER = "@鱼 早上好";
  const WX_MARKER = "在吗，帮我看看天气";
  const scripts = new Map<string, RoundScript>([
    [QQ_MARKER, { steps: [brainHandoff(), speakerSay("早上好呀")] }],
    [WX_MARKER, { steps: [sayWords("在的，主人")] }],
  ]);
  const stack = await boot(scripts);
  try {
    // 安全域：微信主人私聊放行；陌生人 / 非主人号 / 微信群聊（groupChat:false）一律拒
    assert.equal(isAuthorizedChatSource(WX_PRIVATE, WX_MASTER), true);
    assert.equal(isAuthorizedChatSource(WX_PRIVATE, "wx_stranger"), false, "私聊号与主人不符必须拒");
    assert.equal(isAuthorizedChatSource("wechat:private:wx_stranger", "wx_stranger"), false, "非主人私聊必须拒");
    assert.equal(isAuthorizedChatSource("wechat:group:room1@im.chatroom", WX_MASTER, "room1@im.chatroom"), false, "微信群聊在 groupChat:false 下 fail closed");
    assert.equal(isAuthorizedChatSource("qq:group:43", "2000", "43"), false, "QQ 非白名单群必须拒");

    stack.qq.pushMessage(qqGroupMessage());
    stack.wechat.pushInbound([wxInbound(WX_MARKER)]);
    await until(() => (stack.qq.calls["sendGroup"]?.length ?? 0) >= 1 && stack.wechat.sentMessages().length >= 1);

    // 闸判决留痕：QQ @ 必答轮 enter:mentioned；微信主人私聊 enter:private
    assert.match(stack.gateLogs.find((line) => line.includes(QQ_GROUP)) ?? "", /-> enter:mentioned$/);
    assert.match(stack.gateLogs.find((line) => line.includes(WX_PRIVATE)) ?? "", /-> enter:private$/);
    // 微信入站已进 recent 流水（normalize 段的安全域之后、闸之前）
    assert.deepEqual(stack.recent.get(WX_PRIVATE), [WX_MARKER]);
    assert.deepEqual(stack.recent.get(QQ_GROUP), [QQ_MARKER]);
    assert.deepEqual(stack.dropped, []);

    // 各自出站、互不串线：QQ 只收到 QQ 的回话，微信只收到微信的回话（to_user_id = 主人，context_token 续签）
    assert.deepEqual(stack.qq.calls["sendGroup"], [[42, ["早上好呀"]]]);
    assert.equal(stack.qq.calls["sendPrivate"], undefined, "QQ 私聊不该被波及");
    const sent = stack.wechat.sentMessages();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to_user_id, WX_MASTER);
    assert.deepEqual(sent[0]!.item_list, [{ type: 1, text_item: { text: "在的，主人" } }]);
    assert.equal(sent[0]!.context_token, "ctx_in", "出站沿用入站缓存的 context_token");
    // 每条出站都是真实发送：outbox 两会话都清空
    assert.equal((await stack.fish.harness.snapshot(OutboxDoc, (await stack.conversation(QQ_GROUP)).id, ctx))?.queue.length, 0);
    assert.equal((await stack.fish.harness.snapshot(OutboxDoc, (await stack.conversation(WX_PRIVATE)).id, ctx))?.queue.length, 0);
    // 日志零泄露：任何宿主 / 传输层日志里都不得出现 botToken
    assert.equal([...stack.transportLogs, ...stack.gateLogs].some((line) => line.includes(WECHAT_TOKEN)), false);
  } finally {
    await stack.close();
  }
});

test("2. 会话与私有记忆按平台隔离、公共记忆跨平台共享；微信私聊抽取出的 wechat:wx_master 主体经审批后下一轮召回命中", async () => {
  const R1 = "我最近在学 Rust";
  const scripts = new Map<string, RoundScript>([
    [R1, { steps: [sayWords("记住了")] }],
  ]);
  const stack = await boot(scripts);
  try {
    const qqConv = await stack.conversation(QQ_GROUP);
    const wxConv = await stack.conversation(WX_PRIVATE);
    assert.notEqual(qqConv.id, wxConv.id, "QQ 群与微信私聊必须是两个会话");
    assert.notEqual(privateMemoryKeyOf(PERSONA, QQ_GROUP), privateMemoryKeyOf(PERSONA, WX_PRIVATE), "私有记忆键按会话隔离");

    // 微信主人说了一句值得记的话 → 结构化 fish.inbound → 抽取转录的主体按平台派生为 wechat:<id>
    stack.wechat.pushInbound([wxInbound(R1)]);
    await until(() => stack.wechat.sentMessages().length >= 1);
    const view = await wxConv.context(ctx);
    const transcript = renderMemoryTranscriptFromView(view);
    assert.equal(transcript.subjects.some((entry) => entry.subject === "wechat:wx_master"), true, "微信入站主体应为 wechat:wx_master");
    assert.match(transcript.transcript, /\(wechat:wx_master\): 我最近在学 Rust/);
    assert.deepEqual(transcript.inboundTexts, [R1]);

    // 抽取：模型把事实归给 wechat:wx_master，机械校验必须放行该主体（而不是只认 qq: 号）
    const prompts = loadPrompts(PROMPTS);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          candidates: [
            { action: "ADD", type: "fact", subject: "wechat:wx_master", text: "在学 Rust", source: "stated", signal: ["people"], confidence: "high" },
            { action: "ADD", type: "fact", subject: "wechat:wx_stranger", text: "陌生人不得入库", source: "stated", signal: [], confidence: "high" },
          ],
          skipped: 0,
        }),
      ),
    ]);
    const outcome = await extractMemories(
      { models, model: { provider: faux.provider.id, modelId: faux.models[0]!.id }, prompts },
      { transcript: transcript.transcript, known: "", subjects: transcript.subjects, inboundTexts: transcript.inboundTexts },
    );
    assert.equal(outcome.status, "ok");
    assert.deepEqual((outcome.patch.people ?? []).map((person) => person.subject), ["wechat:wx_master"], "只保留允许主体内的微信主人");

    // 入待审 → 主人批准为私有层（挂在微信私聊会话）
    await stack.fish.harness.commit(async (tx) => {
      const pending = await tx.doc(MemoryPendingDoc, PERSONA, PERSONA);
      pending.entries.push({ id: "p-wx-rust", patch: outcome.patch, originChatKey: WX_PRIVATE, at: 2 });
    }, ctx);
    assert.equal((await stack.fish.approveMemory("p-wx-rust", "私有")).status, "ok");
    const priv = await stack.fish.harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, WX_PRIVATE), ctx);
    assert.equal(priv?.people["wechat:wx_master"]?.facts[0]?.text, "在学 Rust", "批准后应落在微信私聊会话的私有层");
    assert.equal(priv?.people["wechat:wx_master"]?.facts[0]?.fromChat, WX_PRIVATE);
    const qqPriv = await stack.fish.harness.snapshot(MemoryPrivateDoc, privateMemoryKeyOf(PERSONA, QQ_GROUP), ctx);
    assert.equal(Object.keys(qqPriv?.people ?? {}).length, 0, "QQ 群的私有层不得出现微信主人的事实");

    // 公共层按人格共享：人格公共 doc 里的说法（入库前的 AI 脱敏不在本测试范围，与 fish-assembly 先例一样直接写 doc）
    // QQ 群会话与微信私聊会话都看得到
    await stack.fish.harness.commit(async (tx) => {
      const pub = await tx.doc(MemoryDoc, PERSONA, PERSONA);
      pub.lore.push({ id: "l-pub-nanbeng", keys: ["难绷"], text: "群里的口头禅：难绷", kind: "word", at: 3, hits: 1 });
    }, ctx);

    // 私聊会话（含微信私聊）已四层隔离不参与长期记忆：recallMemoryHint 必须严格返回 undefined；
    // QQ 群会话可召回公共层说法，且看不到微信私有事实
    const wxHint = await stack.fish.recallMemoryHint(wxConv.id, { speakers: [{ subject: "wechat:wx_master", name: "主人" }], text: "Rust 难绷" });
    assert.equal(wxHint, undefined, "私聊会话不得注入长期记忆");
    const qqHint = await stack.fish.recallMemoryHint(qqConv.id, { speakers: [{ subject: "qq:2000", name: "张三" }], text: "Rust 难绷" });
    assert.ok(qqHint?.startsWith(MEMORY_RECALL_PREFIX), qqHint);
    assert.doesNotMatch(qqHint ?? "", /在学 Rust/, "微信私聊的私有事实不得泄到 QQ 群会话");
    assert.match(qqHint ?? "", /难绷/, "公共层跨平台共享");
  } finally {
    await stack.close();
  }
});

test("3. 单平台故障隔离：微信 -14 冷却后 notSent 被 drain 丢弃队首不卡死，QQ 群收发完全正常", async () => {
  const QQ_MARKER = "@鱼 讲个笑话";
  const WX_MARKER = "这条会发不出去";
  const scripts = new Map<string, RoundScript>([
    [QQ_MARKER, { steps: [brainHandoff(), speakerSay("笑话来了")] }],
    [WX_MARKER, { steps: [sayWords("微信这条发不出去")] }],
  ]);
  const stack = await boot(scripts);
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    stack.wechat.setSendMode("stale");
    stack.qq.pushMessage(qqGroupMessage({ text: QQ_MARKER, messageId: 5001, arrivalSeq: 9 }));
    stack.wechat.pushInbound([wxInbound(WX_MARKER)]);
    await until(() => (stack.qq.calls["sendGroup"]?.length ?? 0) >= 1 && stack.wechat.sentMessages().length >= 1);
    await until(() => stack.transport.isConnected() === false);
    await until(() => errors.some((line) => line.includes("丢弃队首")));

    // 微信：-14 → 1h 冷却（isConnected=false），发送以 notSent 上抛 → drain 丢弃队首，outbox 不留 sending / queued
    assert.equal(stack.transport.isConnected(), false);
    assert.ok(stack.transportLogs.some((line) => line.includes("-14") && line.includes("暂停收发")), "必须留痕 -14 冷却");
    assert.ok(ILINK_PAUSE_MS === 60 * 60 * 1000);
    const wxConv = await stack.conversation(WX_PRIVATE);
    assert.equal((await stack.fish.harness.snapshot(OutboxDoc, wxConv.id, ctx))?.queue.length, 0, "微信 outbox 应被清空（丢弃未送出的队首）");
    assert.ok(errors.some((line) => line.includes("丢弃队首")), "drain 必须打印丢弃队首");

    // 冷却期内再来一条：仍然 notSent 丢弃，零请求、不卡死
    const callsBefore = stack.wechat.calls.length;
    await stack.fish.enqueue(wxConv.id, { items: ["冷却期第二条"], quote: false, at: Date.now(), key: "wx-cooldown-2" });
    assert.equal(await stack.fish.drain(), 0);
    assert.equal((await stack.fish.harness.snapshot(OutboxDoc, wxConv.id, ctx))?.queue.length, 0);
    assert.equal(stack.wechat.calls.length, callsBefore, "冷却期内传输层零请求");
    assert.equal(stack.wechat.sentMessages().length, 1, "冷却期内没有第二条真实发送");

    // QQ 群同一时刻完全正常：@ 轮出站到 OneBot，outbox 清空
    assert.deepEqual(stack.qq.calls["sendGroup"], [[42, ["笑话来了"]]]);
    assert.equal((await stack.fish.harness.snapshot(OutboxDoc, (await stack.conversation(QQ_GROUP)).id, ctx))?.queue.length, 0);
    assert.equal(stack.registry.get("qq")?.isConnected(), true, "微信故障不得拖垮 QQ 适配器");
  } finally {
    console.error = originalError;
    await stack.close();
  }
});

test("4. 能力降级：微信会话内模型调 react 以 platform_unsupported_react 工具错误返回（无未捕获异常）后改 say_words 正常回复、微信宿主 react 零触达；QQ 群零工具发声层只由 Speaker 发言、群内 react 不再在工具面", async () => {
  const QQ_MARKER = "@鱼 看到没";
  const WX_MARKER = "看到没";
  const scripts = new Map<string, RoundScript>([
    [QQ_MARKER, { steps: [brainHandoff(), speakerSay("看到了")] }],
    [WX_MARKER, { steps: [react("比心"), sayWords("看到了")] }],
  ]);
  const stack = await boot(scripts);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on("uncaughtException", onUncaught);
  try {
    stack.qq.pushMessage(qqGroupMessage({ text: QQ_MARKER, messageId: 6001, arrivalSeq: 11 }));
    stack.wechat.pushInbound([wxInbound(WX_MARKER)]);
    await until(() => stack.wechat.sentMessages().length >= 1 && (stack.qq.calls["sendGroup"]?.length ?? 0) >= 1);

    // 微信：无表情回应能力 → platform_unsupported_react 工具错误，轮次照常结束并改口 say_words
    {
      const conv = await stack.conversation(WX_PRIVATE);
      const view = await conv.context(ctx);
      const results = view.entries.filter((entry) => entry.kind === "pi.tool-result").map((entry) => JSON.stringify(entry.model ?? ""));
      assert.ok(results.some((text) => text.includes("这个平台不支持贴表情回应")), `微信：react 必须以 platform_unsupported_react 工具错误返回（实际 ${JSON.stringify(results)}）`);
      assert.equal((await stack.fish.harness.snapshot(OutboxDoc, conv.id, ctx))?.queue.length, 0, "微信：outbox 冲空");
    }
    // QQ：Brain 交棒 → Speaker 纯文本出站；群聊工具面无 react，宿主 react 零触达
    {
      const conv = await stack.conversation(QQ_GROUP);
      const view = await conv.context(ctx);
      const results = view.entries.filter((entry) => entry.kind === "pi.tool-result").map((entry) => JSON.stringify(entry.model ?? ""));
      assert.ok(results.some((text) => text.includes("submit_situation_brief")), `QQ：Brain 必须经 submit_situation_brief 交棒（实际 ${JSON.stringify(results)}）`);
      assert.ok(stack.speakerOutcomes.includes("看到了"), "QQ：Speaker 纯文本经 fish.enqueue 出站");
      assert.equal((await stack.fish.harness.snapshot(OutboxDoc, conv.id, ctx))?.queue.length, 0, "QQ：outbox 冲空");
    }
    assert.equal(stack.wechat.sentMessages().length, 1);
    assert.deepEqual(stack.wechat.sentMessages()[0]!.item_list, [{ type: 1, text_item: { text: "看到了" } }]);
    assert.deepEqual(stack.qq.calls["sendGroup"], [[42, ["看到了"]]]);
    assert.deepEqual(stack.qq.calls["react"], undefined, "QQ 群工具面已无 react：宿主 react 零触达");
    assert.deepEqual(uncaught, [], "不得出现未捕获异常（如适配器缺 react 时的 TypeError）");
  } finally {
    process.off("uncaughtException", onUncaught);
    await stack.close();
  }
});

test("5. runtime.ts 接线源码断言：安全域与 recent 写入顺序、闸留痕、双平台故障隔离退出条件", () => {
  const inbound = readFileSync(join(ROOT, "src", "inbound", "pipeline.ts"), "utf8");
  const normalize = inbound.slice(inbound.indexOf("const normalizeInbound"), inbound.indexOf("// ③ 主人"));
  assert.match(normalize, /if \(!isAuthorizedChatSource\(msg\.chatKey, msg\.userId, msg\.groupId\)\) return;\s+\/\/[\s\S]*?recent\.set\(msg\.chatKey, bucket\);/, "recent 写入必须在安全域判定之后");
  const state = readFileSync(join(ROOT, "src", "app", "state.ts"), "utf8");
  const authorized = state.slice(state.indexOf("function isAuthorizedChatSource"), state.indexOf("/** QQ 协议客户端"));
  assert.match(authorized, /registry\.forChatKey\(chatKey\)/);
  assert.match(authorized, /address\.kind === "group" \? adapter\.capabilities\.groupChat : adapter\.capabilities\.privateChat/);
  assert.match(authorized, /String\(userId\) !== address\.id/);
  assert.match(authorized, /isMasterPrivateChat\(masters, chatKey\)/);
  assert.match(authorized, /privateWhitelist\.includes\(address\.id\)/);
  assert.match(authorized, /groupsByPlatform\[address\.platform\]/);
  assert.match(inbound, /console\.log\("\[fish\] gate " \+ msg\.chatKey \+ " " \+ msg\.nickname\.slice\(0, 12\) \+ " -> " \+ verdict\)/);
  const lifecycle = readFileSync(join(ROOT, "src", "app", "lifecycle.ts"), "utf8");
  const connect = lifecycle.slice(lifecycle.indexOf("async function connectAdapters"), lifecycle.indexOf("function printPlatformHints"));
  assert.match(connect, /const alive = adapters\.filter\(\(adapter\) => adapter\.isConnected\(\)\);\s+if \(alive\.length === 0\) \{[\s\S]*?process\.exit\(1\);/, "只有全部已启用平台都未连上才退出");
  assert.equal((connect.match(/process\.exit\(1\)/g) ?? []).length, 2, "退出点只有「无平台」与「全部未连上」两处");
  assert.match(connect, /其他平台照常服务/, "部分平台掉线必须报告且不退出");
  // 出站一律经 registry 路由，不按 qq: 前缀分支直调协议端
  const emitSrc = readFileSync(join(ROOT, "src", "app", "emit.ts"), "utf8");
  assert.match(emitSrc, /async \(conversationId, payload\) => \{[\s\S]*?const adapter = registry\.forChatKey\(chatKey\);/);
  // 不得按 qq: 前缀分支直调 onebot.send*（源码里没有这种分支）
  const directCall = emitSrc.indexOf('chatKey.startsWith("qq:');
  assert.equal(directCall === -1 || !emitSrc.slice(directCall, directCall + 120).includes("onebot.send"), true, "不得按 qq: 前缀直调 onebot.send*");
});
