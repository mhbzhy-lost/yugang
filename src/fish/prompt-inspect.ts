/**
 * 同源初始会话 Prompt 观测模块：
 *
 * 严格复用真实 `openFish()` + `MemoryStorage` + 捕获型 `Models`，在 `streamSimple` 入口
 * 截获 `pi-durable` 传给模型的原始 `{ messages }` 后立刻返回最小空 `stop` `AssistantMessage`
 * （零网络、零落盘、不碰活鱼进程），完整走通：
 *   installToolSurface → installExtensions → installHarness → installMemorySnapshot →
 *   installGroup → conv.submit → pi-durable → @earendil-works/pi-ai/utils/transcript
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Message, SystemMessage, Tool } from "@earendil-works/pi-ai/types";
import {
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage, type Conversation } from "@earendil-works/pi-durable";
import { isPrivateChatKey, parseChatAddress } from "../channel/address.ts";
import { withContext } from "../channel/debounce.ts";
import type { EngagementMode } from "../fish-config.ts";
import { openFish, DEFAULT_PERSONA, type GroupProfile, type ModelRef } from "../harness.ts";
import { emptyMemory, type MemoryState } from "../memory/index.ts";
import { privateMemoryKeyOf } from "../memory/scope.ts";
import { PROMPT_ROOT } from "../paths.ts";
import { loadPrompts } from "../prompt/index.ts";
import {
  assembleRoundContent,
  prependRoundTimeHint,
  renderBrowseOpportunity,
  renderOpenMessageList,
  renderOpenQuotedText,
  type OpenMessage,
} from "../qq/round-input.ts";
import {
  ChatsDoc,
  MemoryDoc,
  MemoryPrivateDoc,
  WatchDoc,
  type ChatsState,
  type WatchedPerson,
} from "../store.ts";
import { DISABLED_TOOL_PACKAGES } from "../tools/loader.ts";
import { MASTER_ONLY_TOOL_NAMES } from "../tools/catalog.ts";
import { loadToolManifests } from "../tools/manifest.ts";
import { makeReminderTask } from "../tools/remind/task.ts";
import type { ProviderKind } from "./scene-text.ts";
import { fileURLToPath } from "node:url";

export { MASTER_ONLY_TOOL_NAMES };

const INSPECT_CLOUD_PROVIDER = "inspect-cloud";
const INSPECT_LOCAL_PROVIDER = "inspect-local";
const DEFAULT_MASTER_QQ = "2928390812";
const DEFAULT_GROUP_CHAT_KEY = "qq:group:10001";
const DEFAULT_PRIVATE_CHAT_KEY = `qq:private:${DEFAULT_MASTER_QQ}`;

export type InspectChatKind = "group" | "private" | "root";
export type InspectStage = "fresh" | "compacted";
export type InspectRoundKind = "burst" | "shard" | "browse" | "private" | "custom";
export type DiagnosticSeverity = "P0" | "P1" | "P2" | "info";

export interface PromptInspectOptions {
  chatKey?: string;
  kind?: InspectChatKind;
  persona?: string;
  engageMode?: EngagementMode;
  providerKind?: ProviderKind;
  stage?: InspectStage;
  round?: InspectRoundKind;
  master?: string | null;
  includeRemind?: boolean;
  includeNewsPrepare?: boolean;
  /** 群聊 fresh 阶段默认注入示例 GroupProfile；显式传 null 可关闭。 */
  groupProfile?: GroupProfile | null;
  watched?: readonly WatchedPerson[];
  memoryPublic?: MemoryState;
  memoryPrivate?: MemoryState;
  withMemoryRecall?: boolean;
  customUserText?: string;
  handoffText?: string;
  promptRoot?: string;
  now?: number;
}

export interface RawMessageSummary {
  index: number;
  role: string;
  entryKind?: string;
  contentChars: number;
  sectionKeys: string[];
  toolsAddedNames: string[];
  preview: string;
}

export interface CollapsedSectionInfo {
  key: string;
  chars: number;
  sharePct: number;
  tagged: boolean;
  text: string;
}

export interface RatioEntry {
  chars: number;
  sharePct: number;
}

export interface PromptInspectDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
}

export interface PromptInspectReport {
  route: {
    chatKey: string | null;
    kind: InspectChatKind;
    persona: string;
    effectivePersona: string;
    engageMode: EngagementMode;
    providerKind: ProviderKind;
    stage: InspectStage;
    round: InspectRoundKind;
    hasMaster: boolean;
    modelRef: ModelRef;
  };
  rawMessages: RawMessageSummary[];
  collapsed: {
    systemPrompt: string;
    totalChars: number;
    approxTokens: number;
    leadingContent: {
      text: string;
      chars: number;
      sharePct: number;
    };
    sections: CollapsedSectionInfo[];
    ratios: {
      groupProfile: RatioEntry;
      runtime: RatioEntry;
      persona: RatioEntry;
      scene: RatioEntry;
      tool_catalog: RatioEntry;
      ops: RatioEntry;
      people: RatioEntry;
      watched: RatioEntry;
      memory: RatioEntry;
    };
  };
  tools: {
    eager: {
      name: string;
      descriptionChars: number;
      schemaChars: number;
      totalChars: number;
    }[];
    deferred: {
      name: string;
      descriptionChars: number;
      isMasterOnly: boolean;
    }[];
    eagerTotalChars: number;
    masterOnlyTools: string[];
    disabledPackages: string[];
  };
  userMessage: {
    text: string;
    chars: number;
    round: InspectRoundKind;
  };
  diagnostics: PromptInspectDiagnostic[];
}

export interface DbInspectFixtures {
  found: boolean;
  dbPath: string;
  chatKey: string;
  persona: string;
  conversationId?: number;
  chats?: ChatsState;
  groupProfileText?: string;
  memoryPublic?: MemoryState;
  memoryPrivate?: MemoryState;
  watched: WatchedPerson[];
  warnings: string[];
}

export interface PromptMatrixRow {
  label: string;
  kind: InspectChatKind;
  persona: string;
  engageMode: EngagementMode;
  providerKind: ProviderKind;
  stage: InspectStage;
  totalChars: number;
  approxTokens: number;
  leadingChars: number;
  sectionCount: number;
  eagerTools: number;
  eagerTotalChars: number;
  p0Count: number;
  p1Count: number;
  diagnosticCodes: string[];
  report: PromptInspectReport;
}

/** 估算 token 数：CJK 字符按 ~1.5 字/tok，ASCII/其它按 ~4 字/tok。 */
export function estimateApproxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((part / total) * 100).toFixed(1));
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block && typeof (block as { text?: unknown }).text === "string") {
          return (block as { text: string }).text;
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

function previewText(text: string, max = 120): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max)}…`;
}

/** 构造默认群档案夹具（用于冷启动 group 会话）。 */
export function defaultGroupProfileFixture(chatKey: string, master: string): GroupProfile {
  const parsed = parseChatAddress(chatKey);
  const groupId = parsed?.id ?? "10001";
  return {
    groupId,
    count: 42,
    master,
    members: [
      { nickname: "主人", userId: master },
      { nickname: "张三", userId: "100001" },
      { nickname: "李四", userId: "100002" },
    ],
  };
}

/** 构造默认特别关注夹具（--with-watched 时使用）。 */
export function defaultWatchedFixture(now = 1_700_000_000_000): WatchedPerson[] {
  return [
    { userId: "100001", name: "张三", note: "群里老熟人，爱发猫图", at: now },
  ];
}

/** 构造默认记忆夹具（--with-memory 时使用）。 */
export function defaultMemoryFixture(now = 1_700_000_000_000): MemoryState {
  const state = emptyMemory();
  state.people["100001"] = {
    subject: "100001",
    names: ["张三"],
    facts: [
      {
        id: "f-inspect-1",
        subject: "100001",
        text: "养了两只橘猫，经常半夜发猫片",
        at: now - 86_400_000,
        source: "stated",
        hits: 1,
      },
    ],
    catchphrases: [],
    updatedAt: now - 86_400_000,
  };
  state.lore = [
    {
      id: "l-inspect-1",
      keys: ["晚上", "吃什么", "新番"],
      text: "群里每周五晚上常约着聊新番和独立游戏",
      kind: "rule",
      at: now - 86_400_000,
      hits: 1,
    },
  ];
  state.cards = [
    {
      id: "c-inspect-1",
      at: now - 86_400_000,
      text: "上次群里一起讨论晚饭去哪家拉面馆，张三强烈推荐豚骨拉面",
      importance: 4,
      keys: ["晚饭", "吃什么", "拉面"],
      subjects: ["100001"],
    },
  ];
  return state;
}

/**
 * 构造捕获型 Models：同时注册 inspect-cloud 与 inspect-local 两个虚拟 provider，
 * 让 src/fish/extensions.ts 里的真实 providerKindOfModel() 自然判定 cloud vs local。
 */
function createCapturingModels(): {
  models: Models;
  cloudModelRef: ModelRef;
  localModelRef: ModelRef;
  captured: () => readonly Message[] | undefined;
} {
  const cloudFaux = fauxProvider({ provider: INSPECT_CLOUD_PROVIDER });
  const localFaux = fauxProvider({ provider: INSPECT_LOCAL_PROVIDER });
  cloudFaux.setResponses([fauxAssistantMessage("")]);
  localFaux.setResponses([fauxAssistantMessage("")]);

  const base = createModels();
  base.setProvider(cloudFaux.provider);
  base.setProvider(localFaux.provider);

  let capturedMessages: readonly Message[] | undefined;

  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Parameters<Models["streamSimple"]>[0], context: Parameters<Models["streamSimple"]>[1], options?: Parameters<Models["streamSimple"]>[2]) => {
          if (capturedMessages === undefined && Array.isArray(context?.messages)) {
            capturedMessages = context.messages.slice();
          }
          return target.streamSimple(model, context, options);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    models: proxy,
    cloudModelRef: { provider: cloudFaux.provider.id, modelId: cloudFaux.models[0]!.id },
    localModelRef: { provider: localFaux.provider.id, modelId: localFaux.models[0]!.id },
    captured: () => capturedMessages,
  };
}

interface EntryMessageCandidate {
  kind: string;
  role: string;
  hasSections: boolean;
  content: string;
  used: boolean;
}

/**
 * 将 pi-durable 经 leadWithSystem 重排后的 rawMessages 准确关联回源 entry.kind：
 * 不能按扁平数组下标直接对应，因为 private / compacted 会话中 pi.system 会被 leadWithSystem 提到索引 0。
 */
function resolveEntryKinds(
  raw: readonly Message[],
  entries: readonly { kind?: string; model?: readonly unknown[] }[],
): (string | undefined)[] {
  const pool: EntryMessageCandidate[] = [];
  for (const entry of entries) {
    if (!entry.kind || !Array.isArray(entry.model)) continue;
    for (const m of entry.model) {
      if (!m || typeof m !== "object") continue;
      const msg = m as { role?: unknown; content?: unknown; sections?: unknown };
      pool.push({
        kind: entry.kind,
        role: typeof msg.role === "string" ? msg.role : "",
        hasSections: msg.role === "system" && msg.sections !== undefined,
        content: textFromContent(msg.content),
        used: false,
      });
    }
  }
  return raw.map((msg) => {
    const hasSections = msg.role === "system" && (msg as SystemMessage).sections !== undefined;
    const content = textFromContent((msg as { content?: unknown }).content);
    const exact = pool.find(
      (c) => !c.used && c.role === msg.role && c.hasSections === hasSections && c.content === content,
    );
    if (exact) {
      exact.used = true;
      return exact.kind;
    }
    const fallback = pool.find((c) => !c.used && c.role === msg.role && c.hasSections === hasSections);
    if (fallback) {
      fallback.used = true;
      return fallback.kind;
    }
    return undefined;
  });
}

/** 从 tool_catalog section 文本中提取实际暴露给模型的主人专属工具名。 */
export function extractExposedMasterTools(toolCatalogText: string): string[] {
  if (!toolCatalogText) return [];
  const exposed: string[] = [];
  for (const name of MASTER_ONLY_TOOL_NAMES) {
    if (toolCatalogText.includes(`- ${name}：`) || toolCatalogText.includes(`- ${name}:`)) {
      exposed.push(name);
    }
  }
  return exposed;
}

export function buildDiagnostics(params: {
  kind: InspectChatKind;
  rawMessages: readonly RawMessageSummary[];
  leadingContentChars: number;
  sections: readonly CollapsedSectionInfo[];
  masterOnlyTools: readonly string[];
}): PromptInspectDiagnostic[] {
  const diags: PromptInspectDiagnostic[] = [];
  const { kind, rawMessages, leadingContentChars, sections, masterOnlyTools } = params;

  const firstUserIdx = rawMessages.findIndex((m) => m.role === "user");
  const priorNonPiSystem = rawMessages.some(
    (m, idx) => (firstUserIdx < 0 || idx < firstUserIdx) && m.role === "system" && m.entryKind !== "pi.system",
  );
  const piSystemAfterUser =
    firstUserIdx >= 0 &&
    rawMessages.some((m, idx) => idx > firstUserIdx && m.role === "system" && m.entryKind === "pi.system");
  if (priorNonPiSystem && piSystemAfterUser) {
    diags.push({
      code: "baseline_displaced_by_prior_system",
      severity: "P0",
      message: "rawMessages 中在 user 之前出现非 pi.system 的 system 消息，导致 pi.system 被推迟到 user 之后。",
    });
  }

  if (leadingContentChars > 0) {
    diags.push({
      code: "system_content_precedes_sections",
      severity: "P0",
      message: `collapsed system 中存在非 section 的前导 content（${leadingContentChars} 字），排在 runtime 之前。`,
    });
  }

  const sectionKeys = sections.map((s) => s.key);
  if (kind === "group" && sectionKeys.includes("ops")) {
    diags.push({
      code: "group_chat_has_ops_section",
      severity: "P1",
      message: "群聊会话包含 ops section（运维指令仅主人私聊使用）。",
    });
  }

  if (kind === "group" && masterOnlyTools.length > 0) {
    diags.push({
      code: "group_chat_exposes_master_tools",
      severity: "P1",
      message: `群聊会话工具面/目录暴露主人专属工具（${masterOnlyTools.length} 个：${masterOnlyTools.join(", ")}）。`,
    });
  }

  const watchedIdx = sectionKeys.indexOf("watched");
  const memoryIdx = sectionKeys.indexOf("memory");
  if (watchedIdx >= 0 && memoryIdx >= 0 && watchedIdx < memoryIdx) {
    diags.push({
      code: "dynamic_section_before_frozen_memory",
      severity: "P1",
      message: "动态 section（watched）排在整页冻结的 memory section 之前，变更关注名单会打穿后续前缀缓存。",
    });
  }

  if (kind === "private" && sectionKeys.includes("memory")) {
    diags.push({
      code: "private_chat_has_memory_section",
      severity: "P0",
      message: "私聊会话意外出现 memory section（违反私聊不参与长期记忆红线）。",
    });
  }

  return diags;
}

/**
 * 核心同源观测函数：直接走真实 openFish() + MemoryStorage + 捕获型 Models。
 */
export async function inspectInitialSessionPrompt(
  options: PromptInspectOptions = {},
): Promise<PromptInspectReport> {
  const kind: InspectChatKind =
    options.kind ??
    (options.chatKey ? (isPrivateChatKey(options.chatKey) ? "private" : "group") : "group");
  const chatKey: string | null =
    kind === "root"
      ? null
      : (options.chatKey ?? (kind === "private" ? DEFAULT_PRIVATE_CHAT_KEY : DEFAULT_GROUP_CHAT_KEY));
  const persona = options.persona ?? DEFAULT_PERSONA;
  const engageMode: EngagementMode = options.engageMode ?? (kind === "group" ? "free" : "legacy");
  const providerKind: ProviderKind = options.providerKind ?? "cloud";
  const stage: InspectStage = options.stage ?? "fresh";
  const round: InspectRoundKind = options.round ?? (kind === "private" ? "private" : "burst");
  const master = options.master === undefined ? DEFAULT_MASTER_QQ : options.master;
  const includeRemind = options.includeRemind ?? true;
  const includeNewsPrepare = options.includeNewsPrepare ?? true;
  const promptRoot = options.promptRoot ?? PROMPT_ROOT;
  const nowTs = options.now ?? 1_700_000_000_000;

  const { models, cloudModelRef, localModelRef, captured } = createCapturingModels();
  const modelRef = providerKind === "local" ? localModelRef : cloudModelRef;

  const tempRoot = mkdtempSync(join(tmpdir(), "yg-prompt-inspect-"));
  const mediaRoot = join(tempRoot, "media");
  const workspaceRoot = join(tempRoot, "ws");

  const ctx = BACKGROUND_CONTEXT;
  let fishRef: Awaited<ReturnType<typeof openFish>> | undefined;

  try {
    const fish = await openFish({
      storage: new MemoryStorage(),
      models,
      model: modelRef,
      modelForChat: () => ({ model: modelRef }),
      promptRoot,
      mediaRoot,
      workspaceRoot,
      ...(master ? { master } : {}),
      engagementOf: () => engageMode,
      ...(includeRemind
        ? {
            reminderTask: makeReminderTask({
              messages: () => fishRef?.prompts.messages ?? {},
              drain: async () => {},
              log: () => {},
            }),
          }
        : {}),
      ...(includeNewsPrepare
        ? {
            newsPrepare: async () => ({ status: "rejected", reason: "inspect_stub" }),
          }
        : {}),
      emit: () => {},
      react: () => {},
      now: () => nowTs,
    });
    fishRef = fish;

    const effectivePersona =
      persona !== DEFAULT_PERSONA && fish.personas.includes(persona) ? persona : DEFAULT_PERSONA;

    // 若提供了公共/私有记忆，在 fish.group() 前写入真实 MemoryDoc / MemoryPrivateDoc，
    // 让 installGroup 走真实 refreshMemorySnapshot 渲染 MemorySnapshotDoc
    if (chatKey && (options.memoryPublic || options.memoryPrivate)) {
      await fish.harness.commit(async (tx) => {
        if (options.memoryPublic) {
          const doc = await tx.doc(MemoryDoc, effectivePersona, effectivePersona);
          doc.people = JSON.parse(JSON.stringify(options.memoryPublic.people));
          doc.lore = JSON.parse(JSON.stringify(options.memoryPublic.lore));
          doc.cards = JSON.parse(JSON.stringify(options.memoryPublic.cards));
          if (options.memoryPublic.updatedAt !== undefined) {
            doc.updatedAt = options.memoryPublic.updatedAt;
          }
        }
        if (options.memoryPrivate) {
          const privKey = privateMemoryKeyOf(effectivePersona, chatKey);
          const doc = await tx.doc(MemoryPrivateDoc, privKey, privKey);
          doc.people = JSON.parse(JSON.stringify(options.memoryPrivate.people));
          doc.lore = JSON.parse(JSON.stringify(options.memoryPrivate.lore));
          doc.cards = JSON.parse(JSON.stringify(options.memoryPrivate.cards));
          if (options.memoryPrivate.updatedAt !== undefined) {
            doc.updatedAt = options.memoryPrivate.updatedAt;
          }
        }
      }, ctx);
    }

    let conv: Conversation;
    if (kind === "root" || chatKey === null) {
      conv = await fish.harness.root(ctx, { agent: { model: modelRef } });
    } else {
      const profile =
        kind === "group" && options.groupProfile !== null
          ? (options.groupProfile ?? defaultGroupProfileFixture(chatKey, master ?? DEFAULT_MASTER_QQ))
          : undefined;
      conv = await fish.group(chatKey, profile, effectivePersona);
    }

    if (options.watched && options.watched.length > 0) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(WatchDoc, conv.id);
        doc.people = [...options.watched!];
      }, ctx);
    }

    if (stage === "compacted") {
      const handoff =
        options.handoffText ??
        "【交接摘要】上一页群里聊了周末聚餐和最近的新番，大家情绪轻松，无未决事项。";
      await conv.reset(handoff, ctx);
    }

    // 构造首轮 User Payload（严格复用真实 withContext / round-input 函数）
    const messages = fish.prompts.messages;
    const masterId = master ?? DEFAULT_MASTER_QQ;
    const watchedIds = new Set((options.watched ?? []).map((w) => w.userId));
    const masterOf = (uid: string | number) => master !== null && String(uid) === String(master);
    const watchedOf = (uid: string | number) => !masterOf(uid) && watchedIds.has(String(uid));

    let baseUserText: string;
    const effectiveChatKey = chatKey ?? DEFAULT_GROUP_CHAT_KEY;

    if (round === "custom") {
      baseUserText = options.customUserText ?? "你好";
    } else if (round === "private") {
      const anchor = {
        chatKey: effectiveChatKey,
        messageId: "9001",
        userId: masterId,
        nickname: "主人",
        text: "在吗，帮我看下今天有什么安排？",
        mentionsBot: true,
      };
      baseUserText = withContext(anchor, [], [], {
        messages,
        master: master ?? undefined,
      }).content;
    } else if (round === "shard") {
      const items: OpenMessage[] = [
        {
          messageId: "8001",
          userId: "100001",
          nickname: "张三",
          text: "周五晚上有人一起看新番吗？",
        },
        {
          messageId: "8002",
          userId: "100002",
          nickname: "李四",
          text: "可以啊，几点开始？",
          replyIds: ["8001"],
          quoted: {
            id: "8001",
            nickname: "张三",
            text: "周五晚上有人一起看新番吗？",
          },
        },
      ];
      const listText = renderOpenMessageList(items, messages, masterOf, watchedOf);
      const quotedText = renderOpenQuotedText(items, messages);
      baseUserText = [listText, quotedText].filter((s) => s.length > 0).join("\n\n");
    } else if (round === "browse") {
      baseUserText = renderBrowseOpportunity(messages);
    } else {
      // burst（默认群聊 @ 轮：含两条无关话题，便于直观观测多话题窗口格式）
      const anchor = {
        chatKey: effectiveChatKey,
        messageId: "7002",
        userId: "100001",
        nickname: "张三",
        text: "今天晚上吃什么好？",
        mentionsBot: true,
        replyIds: [] as string[],
        at: nowTs,
      };
      const burstMessages = [
        {
          messageId: "7001",
          userId: "100002",
          nickname: "李四",
          text: "刚通关黑神话，杨戬太帅了",
          mentionsBot: false,
          replyIds: [] as string[],
          at: nowTs - 3_000,
        },
        anchor,
      ];
      baseUserText = withContext(anchor, [], burstMessages, {
        messages,
        master: master ?? undefined,
        watched: watchedOf,
      }).content;
    }

    let memoryHint: string | undefined;
    if (options.withMemoryRecall) {
      memoryHint = await fish.recallMemoryHint(
        conv.id,
        {
          speakers: [
            { subject: "100001", name: "张三" },
            { subject: "100002", name: "李四" },
          ],
          text: baseUserText,
        },
        { bypassCooldown: true },
      );
    }

    const userText = prependRoundTimeHint(
      assembleRoundContent(baseUserText, { memoryHint }, messages),
      messages,
      nowTs,
    );

    const submission = await conv.submit({ type: "input", content: userText }, ctx);
    await submission.wait(ctx);

    const raw = captured();
    if (!raw) {
      throw new Error("prompt-inspect 未捕获到任何 streamSimple 调用");
    }

    const convContext = await conv.context(ctx);
    const entryKinds = resolveEntryKinds(
      raw,
      (convContext?.entries ?? []) as readonly { kind?: string; model?: readonly unknown[] }[],
    );

    const rawMessages: RawMessageSummary[] = raw.map((msg, index) => {
      const contentStr = textFromContent((msg as { content?: unknown }).content);
      const sys = msg.role === "system" ? (msg as SystemMessage) : undefined;
      const sectionKeys = sys?.sections ? Object.keys(sys.sections) : [];
      const toolsAddedNames = sys?.toolsAdded ? sys.toolsAdded.map((t) => t.name) : [];
      const entryKind = entryKinds[index];
      return {
        index,
        role: msg.role,
        ...(entryKind ? { entryKind } : {}),
        contentChars: contentStr.length,
        sectionKeys,
        toolsAddedNames,
        preview: previewText(contentStr || sectionKeys.join(",")),
      };
    });

    const systemPrompt = getCurrentSystemPrompt(raw);
    const currentSys = getCurrentSystemMessage(raw);
    const totalChars = systemPrompt.length;
    const approxTokens = estimateApproxTokens(systemPrompt);

    const leadingText = currentSys ? textFromContent(currentSys.content) : "";
    const leadingChars = leadingText.length;

    const sections: CollapsedSectionInfo[] = [];
    if (currentSys?.sections) {
      for (const [key, val] of Object.entries(currentSys.sections)) {
        if (typeof val !== "string") continue;
        const tagged = systemPrompt.includes(`<${key}>`) && systemPrompt.includes(`</${key}>`);
        sections.push({
          key,
          chars: val.length,
          sharePct: pct(val.length, totalChars),
          tagged,
          text: val,
        });
      }
    }

    const sectionChars = (key: string): number => sections.find((s) => s.key === key)?.chars ?? 0;
    const ratioOf = (chars: number): RatioEntry => ({ chars, sharePct: pct(chars, totalChars) });

    const eagerToolsRaw: Tool[] = getCurrentTools(raw);
    const eager = eagerToolsRaw.map((tool) => {
      const descriptionChars = (tool.description ?? "").length;
      const schemaChars = JSON.stringify(tool.parameters ?? {}).length;
      return {
        name: tool.name,
        descriptionChars,
        schemaChars,
        totalChars: tool.name.length + descriptionChars + schemaChars,
      };
    });
    const eagerSet = new Set(eager.map((t) => t.name));
    const eagerTotalChars = eager.reduce((sum, t) => sum + t.totalChars, 0);

    const toolsRoot = fileURLToPath(new URL("../tools/", import.meta.url));
    const manifestByName = loadToolManifests(toolsRoot, { memeTags: fish.prompts.memeTags });

    const deferred = fish.toolNames
      .filter((name) => !eagerSet.has(name))
      .map((name) => {
        const m = manifestByName.get(name);
        return {
          name,
          descriptionChars: m ? m.description.length : 0,
          isMasterOnly: MASTER_ONLY_TOOL_NAMES.has(name),
        };
      });

    const toolCatalogText = sections.find((s) => s.key === "tool_catalog")?.text ?? "";
    const masterOnlyTools = extractExposedMasterTools(toolCatalogText);

    const diagnostics = buildDiagnostics({
      kind,
      rawMessages,
      leadingContentChars: leadingChars,
      sections,
      masterOnlyTools,
    });

    return {
      route: {
        chatKey,
        kind,
        persona,
        effectivePersona,
        engageMode,
        providerKind,
        stage,
        round,
        hasMaster: master !== null,
        modelRef,
      },
      rawMessages,
      collapsed: {
        systemPrompt,
        totalChars,
        approxTokens,
        leadingContent: {
          text: leadingText,
          chars: leadingChars,
          sharePct: pct(leadingChars, totalChars),
        },
        sections,
        ratios: {
          groupProfile: ratioOf(leadingChars + sectionChars("group_profile")),
          runtime: ratioOf(sectionChars("runtime")),
          persona: ratioOf(sectionChars("persona")),
          scene: ratioOf(sectionChars("scene")),
          tool_catalog: ratioOf(sectionChars("tool_catalog")),
          ops: ratioOf(sectionChars("ops")),
          people: ratioOf(sectionChars("people")),
          watched: ratioOf(sectionChars("watched")),
          memory: ratioOf(sectionChars("memory")),
        },
      },
      tools: {
        eager,
        deferred,
        eagerTotalChars,
        masterOnlyTools,
        disabledPackages: [...DISABLED_TOOL_PACKAGES].sort(),
      },
      userMessage: {
        text: userText,
        chars: userText.length,
        round,
      },
      diagnostics,
    };
  } finally {
    if (fishRef) {
      await fishRef.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/**
 * 只读读取 var/fish.db（DatabaseSync { readOnly: true }），提取 ChatsDoc / MemoryDoc /
 * MemoryPrivateDoc / WatchDoc，供 inspectInitialSessionPrompt 灌入 MemoryStorage。
 * 绝不对 fish.db 执行任何写入。
 */
export function readDbInspectFixtures(
  dbPath: string,
  chatKey: string,
  personaOverride?: string,
): DbInspectFixtures {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return {
      found: false,
      dbPath,
      chatKey,
      persona: personaOverride ?? DEFAULT_PERSONA,
      watched: [],
      warnings,
    };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const querySessionDocs = (kind: string, family: number): { key: string | null; value: unknown }[] => {
      const rows = db
        .prepare(
          `SELECT d.key_value AS key_value, r.content AS content
           FROM documents d
           JOIN document_revisions r
             ON r.document_id = d.id AND r.kind = 'base'
             AND r.seq = (SELECT MAX(r2.seq) FROM document_revisions r2
                          WHERE r2.document_id = d.id AND r2.kind = 'base')
           WHERE d.kind = ? AND d.scope_kind = 'session' AND d.owner_id = 0
             AND d.family = ? AND d.retired_at IS NULL
           ORDER BY d.id`,
        )
        .all(JSON.stringify(kind), family) as { key_value: string | null; content: string }[];
      return rows.map((row) => ({
        key: row.key_value === null ? null : (JSON.parse(row.key_value) as string),
        value: JSON.parse(row.content),
      }));
    };

    const chatsRows = querySessionDocs("fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const persona = personaOverride ?? chats?.personas?.[chatKey] ?? DEFAULT_PERSONA;
    const mappingKey = persona === DEFAULT_PERSONA ? chatKey : `${chatKey}#${persona}`;
    const conversationId = chats?.chats?.[mappingKey];

    const pubRows = querySessionDocs("fish.memory", 1);
    const memoryPublic = pubRows.find((r) => r.key === persona)?.value as MemoryState | undefined;

    const privRows = querySessionDocs("fish.memory.private", 1);
    const privKey = privateMemoryKeyOf(persona, chatKey);
    const memoryPrivate = privRows.find((r) => r.key === privKey)?.value as MemoryState | undefined;

    let watched: WatchedPerson[] = [];
    let groupProfileText: string | undefined;
    if (typeof conversationId === "number") {
      const convDocStmt = db.prepare(
        `SELECT r.content AS content
         FROM documents d
         JOIN document_revisions r
           ON r.document_id = d.id AND r.kind = 'base'
           AND r.seq = (SELECT MAX(r2.seq) FROM document_revisions r2
                        WHERE r2.document_id = d.id AND r2.kind = 'base')
         WHERE d.kind = ? AND d.scope_kind = 'conversation' AND d.owner_id = ?
           AND d.family = 0 AND d.retired_at IS NULL
         ORDER BY d.id DESC
         LIMIT 1`,
      );
      const watchRow = convDocStmt.get(JSON.stringify("fish.watch"), conversationId) as
        | { content: string }
        | undefined;
      if (watchRow) {
        const parsed = JSON.parse(watchRow.content) as { people?: WatchedPerson[] };
        watched = parsed.people ?? [];
      }
      const profileRow = convDocStmt.get(JSON.stringify("fish.group.profile"), conversationId) as
        | { content: string }
        | undefined;
      if (profileRow) {
        const parsed = JSON.parse(profileRow.content) as { text?: string };
        if (parsed.text) groupProfileText = parsed.text;
      }
    } else {
      warnings.push(`fish.chats 中未找到映射键 ${mappingKey}（将以空 watch 列表继续）`);
    }

    return {
      found: true,
      dbPath,
      chatKey,
      persona,
      ...(typeof conversationId === "number" ? { conversationId } : {}),
      ...(chats ? { chats } : {}),
      ...(groupProfileText ? { groupProfileText } : {}),
      ...(memoryPublic ? { memoryPublic } : {}),
      ...(memoryPrivate ? { memoryPrivate } : {}),
      watched,
      warnings,
    };
  } finally {
    db.close();
  }
}

/**
 * 一键扫描典型路由矩阵，返回紧凑对比数组。
 */
export async function inspectPromptMatrix(options?: {
  allPersonas?: boolean;
  promptRoot?: string;
  master?: string | null;
}): Promise<PromptMatrixRow[]> {
  const promptRoot = options?.promptRoot ?? PROMPT_ROOT;
  const master = options?.master;

  const cases: { label: string; opts: PromptInspectOptions }[] = [
    {
      label: "群(free/cloud/fresh)",
      opts: { kind: "group", engageMode: "free", providerKind: "cloud", stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/cloud/compacted)",
      opts: { kind: "group", engageMode: "free", providerKind: "cloud", stage: "compacted", promptRoot, master },
    },
    {
      label: "群(legacy/cloud/fresh)",
      opts: { kind: "group", engageMode: "legacy", providerKind: "cloud", stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/local/fresh)",
      opts: { kind: "group", engageMode: "free", providerKind: "local", stage: "fresh", promptRoot, master },
    },
    {
      label: "私聊(cloud/fresh)",
      opts: { kind: "private", engageMode: "legacy", providerKind: "cloud", stage: "fresh", promptRoot, master },
    },
  ];

  if (options?.allPersonas) {
    const prompts = loadPrompts(promptRoot);
    for (const personaName of Object.keys(prompts.personas)) {
      cases.push({
        label: `群(free/cloud/fresh)#${personaName}`,
        opts: {
          kind: "group",
          persona: personaName,
          engageMode: "free",
          providerKind: "cloud",
          stage: "fresh",
          promptRoot,
          master,
        },
      });
    }
  }

  const rows: PromptMatrixRow[] = [];
  for (const item of cases) {
    const report = await inspectInitialSessionPrompt(item.opts);
    rows.push({
      label: item.label,
      kind: report.route.kind,
      persona: report.route.effectivePersona,
      engageMode: report.route.engageMode,
      providerKind: report.route.providerKind,
      stage: report.route.stage,
      totalChars: report.collapsed.totalChars,
      approxTokens: report.collapsed.approxTokens,
      leadingChars: report.collapsed.leadingContent.chars,
      sectionCount: report.collapsed.sections.length,
      eagerTools: report.tools.eager.length,
      eagerTotalChars: report.tools.eagerTotalChars,
      p0Count: report.diagnostics.filter((d) => d.severity === "P0").length,
      p1Count: report.diagnostics.filter((d) => d.severity === "P1").length,
      diagnosticCodes: report.diagnostics.map((d) => d.code),
      report,
    });
  }
  return rows;
}
