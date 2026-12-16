/**
 * 同源初始会话 Prompt 观测模块：
 *
 * 严格复用真实 `openFish()` + `MemoryStorage` + 捕获型 `Models`，在 `streamSimple` 入口
 * 截获 `pi-durable` 传给模型的原始 `{ messages }` 后立刻返回最小空 `stop` `AssistantMessage`
 * （零网络、零落盘、不碰活鱼进程），完整走通：
 *   installToolSurface → installExtensions → installHarness → installMemorySnapshot →
 *   installGroup → conv.submit → pi-durable → @earendil-works/pi-ai/utils/transcript
 */
import { createHash } from "node:crypto";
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
import { isUncensoredModel, type EngagementMode } from "../fish-config.ts";
import { openFish, DEFAULT_PERSONA, type GroupProfile, type ModelRef } from "../harness.ts";
import { emptyMemory, type MemoryState } from "../memory/index.ts";
import { baseChatKeyOf, memoryKeyOf, privateMemoryKeyOf } from "../memory/scope.ts";
import { PROMPT_ROOT } from "../paths.ts";
import { loadPrompts } from "../prompt/index.ts";
import {
  appendConditionalRoundHints,
  applyGroupInjectionGuard,
  assembleRoundContent,
  prependRoundTimeHint,
  renderBrowseOpportunity,
  renderOpenMessageList,
  renderOpenQuotedText,
  type OpenMessage,
} from "../qq/round-input.ts";
import {
  ChatsDoc,
  GroupProfileDoc,
  MEMORY_SNAPSHOT_SCHEMA,
  MemoryDoc,
  MemoryPrivateDoc,
  MemorySnapshotDoc,
  WatchDoc,
  type ChatsState,
  type WatchedPerson,
} from "../store.ts";
import { DISABLED_TOOL_PACKAGES, SUBAGENT_INTERNAL_TOOL_PACKAGES } from "../tools/loader.ts";
import { GROUP_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES } from "../tools/catalog.ts";
import { loadToolManifests } from "../tools/manifest.ts";
import { makeReminderTask } from "../tools/remind/task.ts";
import { fileURLToPath } from "node:url";

export { GROUP_ONLY_TOOL_NAMES, PRIVATE_ONLY_TOOL_NAMES };

const INSPECT_CLOUD_PROVIDER = "inspect-cloud";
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
  uncensored?: boolean;
  stage?: InspectStage;
  round?: InspectRoundKind;
  master?: string | null;
  includeRemind?: boolean;
  /** 群聊 fresh 阶段默认注入示例 GroupProfile；显式传 null 可关闭。 */
  groupProfile?: GroupProfile | null;
  /** 若提供则直接覆盖写入 GroupProfileDoc.text 原文（优先级高于 groupProfile）；传 null 时不写群档。 */
  groupProfileText?: string | null;
  /** 若提供则在 fish.group() / conv.reset() 后直接设置 MemorySnapshotDoc（传 null 则清空快照）。 */
  memorySnapshot?: { schema: number; text: string } | null;
  watched?: readonly WatchedPerson[];
  memoryPublic?: MemoryState;
  memoryPrivate?: MemoryState;
  withMemoryRecall?: boolean;
  withPersonaLore?: boolean;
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
    uncensored: boolean;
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
      conduct: RatioEntry;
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
    /** 已启用但未进送模工具面的工具：主鱼全静态 eager 下必须为空（有值即有人重新引入了 deferred）；会话级静态剔除（私聊剔群聊专属 / 非私聊剔 config）不计入。 */
    deferred: {
      name: string;
      descriptionChars: number;
      isPrivateOnly: boolean;
    }[];
    eagerTotalChars: number;
    /** 送模工具面里实际出现的私聊专属工具（config）：群聊 / worker / root 路由必须为空。 */
    privateOnlyTools: string[];
    /** 送模工具面里实际出现的群聊专属工具（remind / watch / dispatch_research / dispatch_sandbox / dispatch_meme_ingest）：私聊路由必须为空。 */
    groupOnlyTools: string[];
    disabledPackages: string[];
    /** 已下沉为子代理内核、不进主鱼工具面的旧工具包（loader 的 SUBAGENT_INTERNAL_TOOL_PACKAGES）。 */
    subagentInternalPackages: string[];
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
  memorySnapshot?: {
    schema: number;
    text: string;
    sourceUpdatedAt?: number;
    refreshedAt?: number;
  };
  agentModel?: { provider: string; modelId: string };
  agentExtensions?: string[];
  memoryPublic?: MemoryState;
  memoryPrivate?: MemoryState;
  watched: WatchedPerson[];
  warnings: string[];
}

export interface DbConversationSummary {
  conversationId: number;
  mappingKey?: string;
  chatKey?: string;
  persona?: string;
  kind: InspectChatKind | "worker" | "unknown";
  entryCount: number;
  systemEntryCount: number;
  latestSystemTimestamp?: number;
  hasHeadMarker: boolean;
  agentModel?: { provider: string; modelId: string };
}

export interface DbConversationListResult {
  found: boolean;
  dbPath: string;
  conversations: DbConversationSummary[];
  warnings: string[];
}

export interface DurablePromptSectionInfo {
  key: string;
  chars: number;
  sharePct: number;
  tagged: boolean;
  sha256: string;
  text: string;
}

export interface DurablePromptToolInfo {
  name: string;
  descriptionChars: number;
  schemaChars: number;
  totalChars: number;
}

export interface DurablePromptView {
  systemPrompt: string;
  totalChars: number;
  approxTokens: number;
  leadingContent: {
    text: string;
    chars: number;
    sharePct: number;
  };
  sections: DurablePromptSectionInfo[];
  tools: {
    names: string[];
    items: DurablePromptToolInfo[];
    totalChars: number;
  };
  timestamp?: number;
}

export interface DurablePromptExtractResult {
  found: boolean;
  dbPath: string;
  conversationId?: number;
  chatKey?: string;
  persona?: string;
  mappingKey?: string;
  entryCount: number;
  systemEntryCount: number;
  headMarkerKind: string | null;
  hasLegacyGroupProfileEntry: boolean;
  firstUserPreview?: {
    chars: number;
    hasRoundTimeHint: boolean;
  };
  baseline?: DurablePromptView;
  current?: DurablePromptView;
  warnings: string[];
}

export interface PromptCalibrationOptions {
  dbPath: string;
  chatKey?: string;
  conversationId?: number;
  persona?: string;
  engageMode?: EngagementMode;
  uncensored?: boolean;
  uncensoredModels?: readonly string[];
  master?: string | null;
  promptRoot?: string;
  includeRemind?: boolean;
}

export interface CalibrationSectionDiff {
  key: string;
  status: "match" | "changed" | "added_in_code" | "only_in_db";
  dbChars: number;
  reconstructedChars: number;
  charsDelta: number;
  dbHash: string | null;
  reconstructedHash: string | null;
  dbTagged: boolean | null;
  reconstructedTagged: boolean | null;
  firstDiff?: {
    line: number;
    dbLine: string;
    reconstructedLine: string;
  };
}

export interface PromptCalibrationReport {
  status: "match" | "drift" | "conversation_not_found" | "no_system_entry";
  dbPath: string;
  selector: {
    chatKey?: string;
    conversationId?: number;
    persona?: string;
  };
  db?: DurablePromptExtractResult;
  reconstructed?: PromptInspectReport;
  diff?: {
    systemPromptExactMatch: boolean;
    totalCharsDelta: number;
    leadingContentDelta: number;
    sectionOrderMatch: boolean;
    sections: CalibrationSectionDiff[];
    tools: {
      baselineDbTools: string[];
      currentDbTools: string[];
      reconstructedTools: string[];
      addedInCode: string[];
      removedInCode: string[];
      dynamicallyLoadedInSession: string[];
    };
  };
  notes: string[];
}

export interface PromptMatrixRow {
  label: string;
  kind: InspectChatKind;
  persona: string;
  engageMode: EngagementMode;
  uncensored: boolean;
  stage: InspectStage;
  totalChars: number;
  approxTokens: number;
  leadingChars: number;
  sectionCount: number;
  eagerTools: number;
  eagerTotalChars: number;
  /** 已启用但未进送模工具面的工具数：全静态 eager 下所有路由都必须为 0。 */
  deferredTools: number;
  /** 送模工具面里实际出现的私聊专属工具：群聊路由必须为空。 */
  privateOnlyTools: string[];
  /** 送模工具面里实际出现的群聊专属工具：私聊路由必须为空。 */
  groupOnlyTools: string[];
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
 * 构造捕获型 Models：注册 inspect-cloud 虚拟 provider，
 * 配合 uncensoredModels 热配置走真实 isUncensoredModel() 判定标准 vs 开放 conduct。
 */
function createCapturingModels(): {
  models: Models;
  modelRef: ModelRef;
  captured: () => readonly Message[] | undefined;
} {
  const cloudFaux = fauxProvider({ provider: INSPECT_CLOUD_PROVIDER });
  cloudFaux.setResponses([fauxAssistantMessage("")]);

  const base = createModels();
  base.setProvider(cloudFaux.provider);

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
    modelRef: { provider: cloudFaux.provider.id, modelId: cloudFaux.models[0]!.id },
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

export function buildDiagnostics(params: {
  kind: InspectChatKind;
  rawMessages: readonly RawMessageSummary[];
  leadingContentChars: number;
  sections: readonly CollapsedSectionInfo[];
  privateOnlyTools: readonly string[];
  /** 送模工具面里实际出现的群聊专属工具（可选，保持既有直接调用向后兼容）：私聊路由非空即 P0。 */
  groupOnlyTools?: readonly string[];
  deferredToolCount?: number;
}): PromptInspectDiagnostic[] {
  const diags: PromptInspectDiagnostic[] = [];
  const { kind, rawMessages, leadingContentChars, sections, privateOnlyTools } = params;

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

  // 主鱼工具面全静态 eager（Plan Task 13）：任何路由都不允许出现 deferred / tool_search / tool_catalog
  if ((params.deferredToolCount ?? 0) > 0) {
    diags.push({
      code: "deferred_tools_present",
      severity: "P0",
      message: `已启用工具里有 ${params.deferredToolCount} 个未进送模工具面（deferred 残留），主鱼工具面必须全静态 eager。`,
    });
  }
  if (sectionKeys.includes("tool_catalog")) {
    diags.push({
      code: "tool_catalog_section_present",
      severity: "P0",
      message: "system prompt 里出现 tool_catalog section（已随 deferred / tool_search 一并移除）。",
    });
  }
  // 私聊专属工具（config）由 sessionToolChangeFor 在建会话时静态剔除：群聊 / worker / root 路由一个都不能出现
  if (kind !== "private" && privateOnlyTools.length > 0) {
    diags.push({
      code: "group_chat_exposes_private_tools",
      severity: "P0",
      message: `${kind === "group" ? "群聊" : kind}会话工具面暴露私聊专属工具（${privateOnlyTools.length} 个：${privateOnlyTools.join(", ")}）。`,
    });
  }
  // 群聊专属工具（remind / watch / dispatch_research / dispatch_sandbox / dispatch_meme_ingest）同样由 sessionToolChangeFor
  // 在私聊建会话时静态剔除（2026-12-16 工具面瘦身 §2.5）：私聊路由一个都不能出现，与上一条对称
  const groupOnlyTools = params.groupOnlyTools ?? [];
  if (kind === "private" && groupOnlyTools.length > 0) {
    diags.push({
      code: "private_chat_exposes_group_tools",
      severity: "P0",
      message: `私聊会话工具面暴露群聊专属工具（${groupOnlyTools.length} 个：${groupOnlyTools.join(", ")}）。`,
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
  const uncensored = options.uncensored ?? false;
  const stage: InspectStage = options.stage ?? "fresh";
  const round: InspectRoundKind = options.round ?? (kind === "private" ? "private" : "burst");
  const master = options.master === undefined ? DEFAULT_MASTER_QQ : options.master;
  const includeRemind = options.includeRemind ?? true;
  const promptRoot = options.promptRoot ?? PROMPT_ROOT;
  const nowTs = options.now ?? 1_700_000_000_000;

  const { models, modelRef, captured } = createCapturingModels();
  const modelKey = `${modelRef.provider}/${modelRef.modelId}`;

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
      uncensoredModels: () => (uncensored ? [modelKey] : []),
      ...(includeRemind
        ? {
            reminderTask: makeReminderTask({
              messages: () => fishRef?.prompts.messages ?? {},
              drain: async () => {},
              log: () => {},
            }),
          }
        : {}),
      emit: () => {},
      react: () => {},
      // 异步任务面（生产由 src/app/runtime.ts 恒注入协调器）：job_control 与 4 个 dispatch_* 派单入口都是 eager，
      // 审查视图必须与真实工具面一致；这里只验注册不派单，给拖底抛错的桩即可
      asyncJobs: { listForChat: () => [], cancel: () => false },
      asyncJobCoordinator: { enqueue: () => {
        throw new Error("prompt 审查不派单");
      } },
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
      // root 路由（chatKey 未知）与建会话 / 启动对齐同一口径：fail-closed 剔除私聊专属 config，审查视图才与真实工具面一致
      conv = await fish.harness.root(ctx, { agent: { model: modelRef, tools: fish.sessionToolChangeFor(undefined) } });
    } else {
      const profile =
        options.groupProfileText !== undefined
          ? undefined
          : kind === "group" && options.groupProfile !== null
            ? (options.groupProfile ?? defaultGroupProfileFixture(chatKey, master ?? DEFAULT_MASTER_QQ))
            : undefined;
      conv = await fish.group(chatKey, profile, effectivePersona);
    }

    if (options.groupProfileText !== undefined) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(GroupProfileDoc, conv.id);
        doc.text = options.groupProfileText ?? "";
      }, ctx);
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

    if (options.memorySnapshot !== undefined) {
      await fish.harness.commit(async (tx) => {
        const doc = await tx.doc(MemorySnapshotDoc, conv.id);
        if (options.memorySnapshot === null) {
          doc.text = "";
          doc.refreshedAt = Math.max(1, nowTs);
          doc.schema = MEMORY_SNAPSHOT_SCHEMA;
        } else {
          doc.schema = options.memorySnapshot.schema;
          doc.text = options.memorySnapshot.text;
          doc.refreshedAt = Math.max(1, nowTs);
        }
      }, ctx);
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
            userId: "100001",
            text: "周五晚上有人一起看新番吗？",
            images: [],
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

    let personaLoreHint: string | undefined;
    if (options.withPersonaLore) {
      let loreProbeTexts: string[] = [baseUserText];
      if (!options.customUserText) {
        const entries = effectivePersona === DEFAULT_PERSONA
          ? fish.prompts.personaLore
          : fish.prompts.personas[effectivePersona]?.lore;
        const firstKey = entries?.[0]?.keys[0];
        if (firstKey) loreProbeTexts = [firstKey.replaceAll("+", " ")];
      }
      personaLoreHint = await fish.recallPersonaLoreHint(conv.id, loreProbeTexts);
    }

    const timedUserText = prependRoundTimeHint(
      assembleRoundContent(baseUserText, { memoryHint, personaLoreHint }, messages),
      messages,
      nowTs,
    );
    const hintedUserText = appendConditionalRoundHints(timedUserText, { messages });
    const userText = kind === "group"
      ? applyGroupInjectionGuard(hintedUserText, {
          messages,
          persona: effectivePersona,
          nonce: "insp",
        })
      : hintedUserText;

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

    // 已启用但没进送模工具面、也不是本路由预期静态剔除集（私聊剔群聊专属、其余剔 config）的工具 = deferred 残留：全静态 eager 下必须为空
    const staticallyRemoved = kind === "private" ? GROUP_ONLY_TOOL_NAMES : PRIVATE_ONLY_TOOL_NAMES;
    const deferred = fish.toolNames
      .filter((name) => !eagerSet.has(name) && !staticallyRemoved.has(name))
      .map((name) => {
        const m = manifestByName.get(name);
        return {
          name,
          descriptionChars: m ? m.description.length : 0,
          isPrivateOnly: PRIVATE_ONLY_TOOL_NAMES.has(name),
        };
      });

    // 送模工具面里实际出现的私聊专属工具：群聊 / worker / root 必须为空，私聊允许；群聊专属工具则私聊必须为空
    const eagerNames = eagerToolsRaw.map((tool) => tool.name);
    const privateOnlyTools = eagerNames.filter((name) => PRIVATE_ONLY_TOOL_NAMES.has(name));
    const groupOnlyTools = eagerNames.filter((name) => GROUP_ONLY_TOOL_NAMES.has(name));

    const diagnostics = buildDiagnostics({
      kind,
      rawMessages,
      leadingContentChars: leadingChars,
      sections,
      privateOnlyTools,
      groupOnlyTools,
      deferredToolCount: deferred.length,
    });

    return {
      route: {
        chatKey,
        kind,
        persona,
        effectivePersona,
        engageMode,
        uncensored,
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
          conduct: ratioOf(sectionChars("conduct")),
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
        privateOnlyTools,
        groupOnlyTools,
        disabledPackages: [...DISABLED_TOOL_PACKAGES].sort(),
        subagentInternalPackages: [...SUBAGENT_INTERNAL_TOOL_PACKAGES].sort(),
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

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function dbHasTables(db: DatabaseSync, tableNames: readonly string[]): boolean {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  const existing = new Set(rows.map((r) => r.name));
  return tableNames.every((t) => existing.has(t));
}

function querySessionDocsFromDb(
  db: DatabaseSync,
  kind: string,
  family: number,
): { key: string | null; value: unknown }[] {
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
}

function reverseChatsMapping(
  chats: ChatsState | undefined,
): Map<number, { mappingKey: string; chatKey: string; persona: string }> {
  const map = new Map<number, { mappingKey: string; chatKey: string; persona: string }>();
  if (!chats?.chats) return map;
  for (const [mappingKey, id] of Object.entries(chats.chats)) {
    if (typeof id !== "number") continue;
    if (mappingKey.startsWith("worker:")) {
      map.set(id, { mappingKey, chatKey: mappingKey, persona: DEFAULT_PERSONA });
      continue;
    }
    const chatKey = baseChatKeyOf(mappingKey);
    const persona = memoryKeyOf(mappingKey);
    map.set(id, { mappingKey, chatKey, persona });
  }
  return map;
}

/**
 * 只读读取 var/fish.db（DatabaseSync { readOnly: true }），提取 ChatsDoc / MemoryDoc /
 * MemoryPrivateDoc / WatchDoc / GroupProfileDoc / MemorySnapshotDoc / AgentDoc，
 * 供 inspectInitialSessionPrompt 灌入 MemoryStorage。绝不对 fish.db 执行任何写入。
 */
export function readDbInspectFixtures(
  dbPath: string,
  chatKey: string,
  personaOverride?: string,
  conversationIdOverride?: number,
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
    if (!dbHasTables(db, ["documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 文档表：${dbPath}`);
      return {
        found: true,
        dbPath,
        chatKey,
        persona: personaOverride ?? DEFAULT_PERSONA,
        watched: [],
        warnings,
      };
    }

    const chatsRows = querySessionDocsFromDb(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const persona = personaOverride ?? (chatKey ? chats?.personas?.[chatKey] : undefined) ?? DEFAULT_PERSONA;
    const mappingKey = chatKey
      ? persona === DEFAULT_PERSONA
        ? chatKey
        : `${chatKey}#${persona}`
      : "";
    const conversationId =
      typeof conversationIdOverride === "number"
        ? conversationIdOverride
        : mappingKey
          ? chats?.chats?.[mappingKey]
          : undefined;

    const pubRows = querySessionDocsFromDb(db, "fish.memory", 1);
    const memoryPublic = pubRows.find((r) => r.key === persona)?.value as MemoryState | undefined;

    const privRows = querySessionDocsFromDb(db, "fish.memory.private", 1);
    const privKey = chatKey ? privateMemoryKeyOf(persona, chatKey) : "";
    const memoryPrivate = privKey
      ? (privRows.find((r) => r.key === privKey)?.value as MemoryState | undefined)
      : undefined;

    let watched: WatchedPerson[] = [];
    let groupProfileText: string | undefined;
    let memorySnapshot: DbInspectFixtures["memorySnapshot"];
    let agentModel: DbInspectFixtures["agentModel"];
    let agentExtensions: string[] | undefined;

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
      const snapRow = convDocStmt.get(JSON.stringify("fish.memory.snapshot"), conversationId) as
        | { content: string }
        | undefined;
      if (snapRow) {
        const parsed = JSON.parse(snapRow.content) as {
          schema?: unknown;
          text?: unknown;
          sourceUpdatedAt?: unknown;
          refreshedAt?: unknown;
        };
        memorySnapshot = {
          schema: typeof parsed.schema === "number" ? parsed.schema : 0,
          text: typeof parsed.text === "string" ? parsed.text : "",
          ...(typeof parsed.sourceUpdatedAt === "number" ? { sourceUpdatedAt: parsed.sourceUpdatedAt } : {}),
          ...(typeof parsed.refreshedAt === "number" ? { refreshedAt: parsed.refreshedAt } : {}),
        };
      }
      const agentRow = convDocStmt.get(JSON.stringify("pi.agent"), conversationId) as
        | { content: string }
        | undefined;
      if (agentRow) {
        const parsed = JSON.parse(agentRow.content) as {
          model?: { provider?: unknown; modelId?: unknown };
          extensions?: unknown;
        };
        if (
          parsed.model &&
          typeof parsed.model.provider === "string" &&
          typeof parsed.model.modelId === "string"
        ) {
          agentModel = { provider: parsed.model.provider, modelId: parsed.model.modelId };
        }
        if (Array.isArray(parsed.extensions)) {
          agentExtensions = parsed.extensions.filter((x): x is string => typeof x === "string");
        }
      }
    } else if (mappingKey) {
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
      ...(memorySnapshot ? { memorySnapshot } : {}),
      ...(agentModel ? { agentModel } : {}),
      ...(agentExtensions ? { agentExtensions } : {}),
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
 * 只读列出 fish.db 中所有已登记/已存在的会话摘要。
 */
export function listDbConversations(dbPath: string): DbConversationListResult {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return { found: false, dbPath, conversations: [], warnings };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!dbHasTables(db, ["conversations", "entries", "documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 核心表：${dbPath}`);
      return { found: true, dbPath, conversations: [], warnings };
    }

    const chatsRows = querySessionDocsFromDb(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const chatByConvId = reverseChatsMapping(chats);

    const convRows = db.prepare("SELECT id FROM conversations ORDER BY id ASC").all() as { id: number }[];
    const entryStatsRows = db
      .prepare(
        `SELECT
           conversation_id,
           COUNT(*) AS entry_count,
           SUM(CASE WHEN json_extract(record, '$.kind') = 'pi.system' THEN 1 ELSE 0 END) AS system_entry_count,
           MAX(CASE WHEN json_extract(record, '$.kind') = 'pi.system'
                    THEN COALESCE(json_extract(record, '$.timestamp'), json_extract(record, '$.model[0].timestamp'))
                    ELSE NULL END) AS latest_system_ts,
           MAX(CASE WHEN head IS NOT NULL THEN 1 ELSE 0 END) AS has_head_marker
         FROM entries
         GROUP BY conversation_id`,
      )
      .all() as {
      conversation_id: number;
      entry_count: number;
      system_entry_count: number;
      latest_system_ts: number | null;
      has_head_marker: number;
    }[];

    const entryStats = new Map<
      number,
      {
        entryCount: number;
        systemEntryCount: number;
        latestSystemTimestamp?: number;
        hasHeadMarker: boolean;
      }
    >();
    for (const row of entryStatsRows) {
      entryStats.set(row.conversation_id, {
        entryCount: Number(row.entry_count ?? 0),
        systemEntryCount: Number(row.system_entry_count ?? 0),
        ...(typeof row.latest_system_ts === "number" ? { latestSystemTimestamp: row.latest_system_ts } : {}),
        hasHeadMarker: Number(row.has_head_marker ?? 0) > 0,
      });
    }

    const agentRows = db
      .prepare(
        `SELECT d.owner_id AS owner_id, r.content AS content
         FROM documents d
         JOIN document_revisions r
           ON r.document_id = d.id AND r.kind = 'base'
           AND r.seq = (SELECT MAX(r2.seq) FROM document_revisions r2
                        WHERE r2.document_id = d.id AND r2.kind = 'base')
         WHERE d.kind = ? AND d.scope_kind = 'conversation'
           AND d.family = 0 AND d.retired_at IS NULL
         ORDER BY d.id ASC`,
      )
      .all(JSON.stringify("pi.agent")) as { owner_id: number; content: string }[];

    const agentModelByConvId = new Map<number, { provider: string; modelId: string }>();
    for (const row of agentRows) {
      const parsed = JSON.parse(row.content) as { model?: { provider?: unknown; modelId?: unknown } };
      if (
        parsed.model &&
        typeof parsed.model.provider === "string" &&
        typeof parsed.model.modelId === "string"
      ) {
        agentModelByConvId.set(row.owner_id, {
          provider: parsed.model.provider,
          modelId: parsed.model.modelId,
        });
      }
    }

    const allIds = new Set<number>();
    for (const r of convRows) allIds.add(r.id);
    for (const id of entryStats.keys()) allIds.add(id);
    for (const id of chatByConvId.keys()) allIds.add(id);

    const sortedIds = [...allIds].sort((a, b) => a - b);
    const conversations: DbConversationSummary[] = sortedIds.map((conversationId) => {
      const mapping = chatByConvId.get(conversationId);
      const stats = entryStats.get(conversationId) ?? {
        entryCount: 0,
        systemEntryCount: 0,
        hasHeadMarker: false,
      };
      const agentModel = agentModelByConvId.get(conversationId);

      let kind: DbConversationSummary["kind"] = "unknown";
      if (mapping) {
        if (mapping.mappingKey.startsWith("worker:")) {
          kind = "worker";
        } else {
          kind = isPrivateChatKey(mapping.chatKey) ? "private" : "group";
        }
      }

      return {
        conversationId,
        ...(mapping
          ? {
              mappingKey: mapping.mappingKey,
              chatKey: mapping.chatKey,
              persona: mapping.persona,
            }
          : {}),
        kind,
        entryCount: stats.entryCount,
        systemEntryCount: stats.systemEntryCount,
        ...(stats.latestSystemTimestamp !== undefined
          ? { latestSystemTimestamp: stats.latestSystemTimestamp }
          : {}),
        hasHeadMarker: stats.hasHeadMarker,
        ...(agentModel ? { agentModel } : {}),
      };
    });

    return { found: true, dbPath, conversations, warnings };
  } finally {
    db.close();
  }
}

interface DurableEntryRecord {
  id: number;
  kind?: string;
  head?: number;
  timestamp?: number;
  model?: Message[];
  edits?: {
    target: number;
    action: "omit" | "replace";
    messages?: Message[];
  }[];
}

const DURABLE_EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]);

function durableContribute(
  entry: DurableEntryRecord,
  edit: { target: number; action: "omit" | "replace"; messages?: Message[] } | undefined,
): Message[] {
  if (edit?.action === "omit") return [];
  const contributed = edit?.action === "replace" ? (edit.messages ?? []) : (entry.model ?? []);
  return contributed.filter(
    (msg) =>
      msg.role !== "assistant" ||
      !DURABLE_EXCLUDED_STOP_REASONS.has((msg as { stopReason?: string }).stopReason ?? ""),
  );
}

function durableCarriesSystemMessage(entry: DurableEntryRecord): boolean {
  const isSystem = (m: Message) => m.role === "system";
  return (
    (entry.model?.some(isSystem) ?? false) ||
    (entry.edits?.some((edit) => edit.action === "replace" && (edit.messages?.some(isSystem) ?? false)) ?? false)
  );
}

function durableFindBaseline(
  head: DurableEntryRecord | undefined,
  entries: readonly DurableEntryRecord[],
): Message | null | undefined {
  for (const entry of entries) {
    if (head !== undefined && entry.id <= head.id) continue;
    if (entry.kind === "pi.system") {
      return entry.model?.find((m) => m.role === "system") ?? null;
    }
    if (head === undefined && durableCarriesSystemMessage(entry)) {
      return null;
    }
  }
  return undefined;
}

function durableLeadWithSystem(
  messages: readonly Message[],
  baseline: Message | null | undefined,
): Message[] {
  const index = messages.findIndex((m) => m.role === "system");
  if (index <= 0) return [...messages];
  const system = messages[index]!;
  if (system !== baseline && messages.slice(0, index).some((m) => m.role !== "user")) {
    return [...messages];
  }
  return [system, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

function replayDurableEntries(
  headEntry: DurableEntryRecord | undefined,
  range: readonly DurableEntryRecord[],
): { active: DurableEntryRecord[]; messages: Message[] } {
  const edits = new Map<number, { target: number; action: "omit" | "replace"; messages?: Message[] }>();
  for (const entry of range) {
    for (const edit of entry.edits ?? []) {
      edits.set(edit.target, edit);
    }
  }
  const active =
    headEntry === undefined
      ? [...range]
      : [headEntry, ...range.filter((e) => e.head === undefined)];
  const flatMessages = active.flatMap((entry) => durableContribute(entry, edits.get(entry.id)));
  const baseline = durableFindBaseline(headEntry, active);
  const messages = durableLeadWithSystem(flatMessages, baseline);
  return { active, messages };
}

function buildDurablePromptView(messages: readonly Message[], timestamp?: number): DurablePromptView {
  const systemPrompt = getCurrentSystemPrompt(messages);
  const currentSys = getCurrentSystemMessage(messages);
  const totalChars = systemPrompt.length;
  const approxTokens = estimateApproxTokens(systemPrompt);
  const leadingText = currentSys ? textFromContent(currentSys.content) : "";
  const leadingChars = leadingText.length;

  const sections: DurablePromptSectionInfo[] = [];
  if (currentSys?.sections) {
    for (const [key, val] of Object.entries(currentSys.sections)) {
      if (typeof val !== "string") continue;
      const tagged = systemPrompt.includes(`<${key}>`) && systemPrompt.includes(`</${key}>`);
      sections.push({
        key,
        chars: val.length,
        sharePct: pct(val.length, totalChars),
        tagged,
        sha256: sha256Short(val),
        text: val,
      });
    }
  }

  const toolsRaw: Tool[] = getCurrentTools(messages);
  const items: DurablePromptToolInfo[] = toolsRaw.map((tool) => {
    const descriptionChars = (tool.description ?? "").length;
    const schemaChars = JSON.stringify(tool.parameters ?? {}).length;
    return {
      name: tool.name,
      descriptionChars,
      schemaChars,
      totalChars: tool.name.length + descriptionChars + schemaChars,
    };
  });
  const toolsTotalChars = items.reduce((sum, t) => sum + t.totalChars, 0);

  return {
    systemPrompt,
    totalChars,
    approxTokens,
    leadingContent: {
      text: leadingText,
      chars: leadingChars,
      sharePct: pct(leadingChars, totalChars),
    },
    sections,
    tools: {
      names: items.map((t) => t.name),
      items,
      totalChars: toolsTotalChars,
    },
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

/**
 * 只读从 fish.db 的 entries 表重放当前页上下文，提取 baseline 与 current 两份真实落盘头部 prompt 视图。
 */
export function extractDurablePromptFromDb(
  dbPath: string,
  selector: { chatKey?: string; conversationId?: number; persona?: string },
): DurablePromptExtractResult {
  const warnings: string[] = [];
  if (!existsSync(dbPath)) {
    warnings.push(`找不到数据库文件：${dbPath}`);
    return {
      found: false,
      dbPath,
      entryCount: 0,
      systemEntryCount: 0,
      headMarkerKind: null,
      hasLegacyGroupProfileEntry: false,
      warnings,
    };
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!dbHasTables(db, ["conversations", "entries", "documents", "document_revisions"])) {
      warnings.push(`数据库缺少 pi-durable 核心表：${dbPath}`);
      return {
        found: false,
        dbPath,
        entryCount: 0,
        systemEntryCount: 0,
        headMarkerKind: null,
        hasLegacyGroupProfileEntry: false,
        warnings,
      };
    }

    const chatsRows = querySessionDocsFromDb(db, "fish.chats", 0);
    const chats = chatsRows[0]?.value as ChatsState | undefined;
    const chatByConvId = reverseChatsMapping(chats);

    let conversationId = selector.conversationId;
    let chatKey = selector.chatKey;
    let persona = selector.persona;
    let mappingKey: string | undefined;

    if (typeof conversationId === "number") {
      const mapped = chatByConvId.get(conversationId);
      if (mapped) {
        mappingKey = mapped.mappingKey;
        if (!chatKey) chatKey = mapped.chatKey;
        if (!persona) persona = mapped.persona;
      }
      const convExists = db
        .prepare("SELECT 1 AS ok FROM conversations WHERE id = ? LIMIT 1")
        .get(conversationId) as { ok: number } | undefined;
      const entryExists = db
        .prepare("SELECT 1 AS ok FROM entries WHERE conversation_id = ? LIMIT 1")
        .get(conversationId) as { ok: number } | undefined;
      if (!convExists && !entryExists) {
        warnings.push(`数据库中未找到会话 ID：${conversationId}`);
        return {
          found: false,
          dbPath,
          conversationId,
          ...(chatKey ? { chatKey } : {}),
          ...(persona ? { persona } : {}),
          ...(mappingKey ? { mappingKey } : {}),
          entryCount: 0,
          systemEntryCount: 0,
          headMarkerKind: null,
          hasLegacyGroupProfileEntry: false,
          warnings,
        };
      }
    } else if (chatKey) {
      persona = persona ?? chats?.personas?.[chatKey] ?? DEFAULT_PERSONA;
      mappingKey = persona === DEFAULT_PERSONA ? chatKey : `${chatKey}#${persona}`;
      conversationId = chats?.chats?.[mappingKey];
      if (typeof conversationId !== "number") {
        warnings.push(`fish.chats 中未找到映射键：${mappingKey}`);
        return {
          found: false,
          dbPath,
          chatKey,
          persona,
          mappingKey,
          entryCount: 0,
          systemEntryCount: 0,
          headMarkerKind: null,
          hasLegacyGroupProfileEntry: false,
          warnings,
        };
      }
    } else {
      warnings.push("必须提供 chatKey 或 conversationId 之一");
      return {
        found: false,
        dbPath,
        entryCount: 0,
        systemEntryCount: 0,
        headMarkerKind: null,
        hasLegacyGroupProfileEntry: false,
        warnings,
      };
    }

    const headRow = db
      .prepare(
        `SELECT id, head, record
         FROM entries
         WHERE conversation_id = ? AND head IS NOT NULL
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(conversationId) as { id: number; head: number; record: string } | undefined;

    const headEntry: DurableEntryRecord | undefined = headRow
      ? (JSON.parse(headRow.record) as DurableEntryRecord)
      : undefined;

    const rangeRows = (
      headEntry && typeof headEntry.head === "number"
        ? db
            .prepare(
              `SELECT id, head, record
               FROM entries
               WHERE conversation_id = ? AND id >= ?
               ORDER BY id ASC`,
            )
            .all(conversationId, headEntry.head)
        : db
            .prepare(
              `SELECT id, head, record
               FROM entries
               WHERE conversation_id = ?
               ORDER BY id ASC`,
            )
            .all(conversationId)
    ) as { id: number; head: number | null; record: string }[];

    const range: DurableEntryRecord[] = rangeRows.map((row) => JSON.parse(row.record) as DurableEntryRecord);
    const { active, messages: currentMessages } = replayDurableEntries(headEntry, range);

    const systemEntries = active.filter((e) => e.kind === "pi.system");
    const systemEntryCount = systemEntries.length;
    const headMarkerKind = headEntry?.kind ?? null;
    const hasLegacyGroupProfileEntry = active.some((e) => e.kind === "fish.group-profile");

    let firstUserPreview: DurablePromptExtractResult["firstUserPreview"];
    for (const entry of active) {
      if (entry.kind === "pi.user") {
        const userMsg = entry.model?.find((m) => m.role === "user");
        const text = userMsg ? textFromContent((userMsg as { content?: unknown }).content) : "";
        firstUserPreview = {
          chars: text.length,
          hasRoundTimeHint: text.startsWith("[当前时间"),
        };
        break;
      }
    }

    if (systemEntryCount === 0) {
      return {
        found: true,
        dbPath,
        conversationId,
        ...(chatKey ? { chatKey } : {}),
        ...(persona ? { persona } : {}),
        ...(mappingKey ? { mappingKey } : {}),
        entryCount: active.length,
        systemEntryCount: 0,
        headMarkerKind,
        hasLegacyGroupProfileEntry,
        ...(firstUserPreview ? { firstUserPreview } : {}),
        warnings,
      };
    }

    const firstSystemAfterHead =
      active.find((e) => (headEntry === undefined || e.id > headEntry.id) && e.kind === "pi.system") ??
      systemEntries[0]!;
    const latestSystemEntry = systemEntries[systemEntries.length - 1]!;

    const baselineRange = range.filter((e) => e.id <= firstSystemAfterHead.id);
    const { messages: baselineMessages } = replayDurableEntries(headEntry, baselineRange);

    const tsOf = (entry: DurableEntryRecord): number | undefined => {
      if (typeof entry.timestamp === "number") return entry.timestamp;
      const m = entry.model?.[0] as { timestamp?: unknown } | undefined;
      return typeof m?.timestamp === "number" ? m.timestamp : undefined;
    };

    const baseline = buildDurablePromptView(baselineMessages, tsOf(firstSystemAfterHead));
    const current = buildDurablePromptView(currentMessages, tsOf(latestSystemEntry));

    return {
      found: true,
      dbPath,
      conversationId,
      ...(chatKey ? { chatKey } : {}),
      ...(persona ? { persona } : {}),
      ...(mappingKey ? { mappingKey } : {}),
      entryCount: active.length,
      systemEntryCount,
      headMarkerKind,
      hasLegacyGroupProfileEntry,
      ...(firstUserPreview ? { firstUserPreview } : {}),
      baseline,
      current,
      warnings,
    };
  } finally {
    db.close();
  }
}

function truncateLine(line: string, max = 120): string {
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

function findFirstLineDiff(
  dbText: string,
  reconstructedText: string,
): { line: number; dbLine: string; reconstructedLine: string } | undefined {
  const dbLines = dbText.split("\n");
  const recLines = reconstructedText.split("\n");
  const maxLen = Math.max(dbLines.length, recLines.length);
  for (let i = 0; i < maxLen; i++) {
    const a = dbLines[i] ?? "";
    const b = recLines[i] ?? "";
    if (a !== b) {
      return {
        line: i + 1,
        dbLine: truncateLine(a),
        reconstructedLine: truncateLine(b),
      };
    }
  }
  return undefined;
}

/**
 * 端到端校准：从 fish.db 只读捞回真实落盘 prompt，并用 DB 真实状态走同源重建，逐 section 与工具集做精确 diff。
 */
export async function calibratePromptFromDb(
  options: PromptCalibrationOptions,
): Promise<PromptCalibrationReport> {
  const notes: string[] = [];
  const selector = {
    ...(options.chatKey ? { chatKey: options.chatKey } : {}),
    ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    ...(options.persona ? { persona: options.persona } : {}),
  };

  const extracted = extractDurablePromptFromDb(options.dbPath, selector);
  notes.push(...extracted.warnings);

  if (!extracted.found) {
    return {
      status: "conversation_not_found",
      dbPath: options.dbPath,
      selector,
      db: extracted,
      notes,
    };
  }

  if (!extracted.current || !extracted.baseline || extracted.systemEntryCount === 0) {
    notes.push("目标会话当前页不存在 pi.system entry，无法提取落盘头部 prompt。");
    return {
      status: "no_system_entry",
      dbPath: options.dbPath,
      selector,
      db: extracted,
      notes,
    };
  }

  const fixtures = readDbInspectFixtures(
    options.dbPath,
    extracted.chatKey ?? "",
    extracted.persona,
    extracted.conversationId,
  );
  for (const w of fixtures.warnings) {
    if (!notes.includes(w)) notes.push(w);
  }

  if (extracted.hasLegacyGroupProfileEntry) {
    notes.push("DB 当前页包含旧版遗留 fish.group-profile entry（已迁为 group_profile section）。");
  }

  let kind: InspectChatKind;
  if (extracted.chatKey) {
    kind = isPrivateChatKey(extracted.chatKey) ? "private" : "group";
  } else {
    kind = "root";
    notes.push("fish.chats 中未查到该 conversationId 对应的 chatKey，按 root 会话重建。");
  }

  const stage: InspectStage = extracted.headMarkerKind ? "compacted" : "fresh";

  let uncensored: boolean;
  if (options.uncensored !== undefined) {
    uncensored = options.uncensored;
  } else if (fixtures.agentModel?.provider && options.uncensoredModels && options.uncensoredModels.length > 0) {
    uncensored = isUncensoredModel(
      options.uncensoredModels,
      fixtures.agentModel.provider,
      fixtures.agentModel.modelId,
    );
    notes.push(
      `由 DB AgentDoc(${fixtures.agentModel.provider}/${fixtures.agentModel.modelId}) 与 uncensoredModels 推断 conduct=${uncensored ? "uncensored" : "standard"}。`,
    );
  } else {
    uncensored = false;
  }

  let engageMode: EngagementMode;
  if (options.engageMode) {
    engageMode = options.engageMode;
  } else {
    engageMode = kind === "group" ? "free" : "legacy";
    if (kind === "group") {
      notes.push("未显式指定 --engage，默认假设 engageMode=free。");
    }
  }

  let memorySnapshotOpt: { schema: number; text: string } | null = null;
  if (fixtures.memorySnapshot) {
    if (fixtures.memorySnapshot.schema === MEMORY_SNAPSHOT_SCHEMA) {
      memorySnapshotOpt = {
        schema: fixtures.memorySnapshot.schema,
        text: fixtures.memorySnapshot.text,
      };
    } else {
      notes.push(
        `DB MemorySnapshotDoc schema=${fixtures.memorySnapshot.schema} 与当前代码 MEMORY_SNAPSHOT_SCHEMA=${MEMORY_SNAPSHOT_SCHEMA} 不一致，重建时按空快照处理。`,
      );
    }
  }

  const reconstructed = await inspectInitialSessionPrompt({
    ...(extracted.chatKey ? { chatKey: extracted.chatKey } : {}),
    kind,
    persona: extracted.persona ?? fixtures.persona,
    engageMode,
    uncensored,
    stage,
    ...(options.master !== undefined ? { master: options.master } : {}),
    ...(options.promptRoot ? { promptRoot: options.promptRoot } : {}),
    ...(options.includeRemind !== undefined ? { includeRemind: options.includeRemind } : {}),
    groupProfileText: fixtures.groupProfileText ?? null,
    memorySnapshot: memorySnapshotOpt,
    watched: fixtures.watched,
  });

  const dbCurrent = extracted.current;
  const dbBaseline = extracted.baseline;
  const recCollapsed = reconstructed.collapsed;

  const systemPromptExactMatch = dbCurrent.systemPrompt === recCollapsed.systemPrompt;
  const totalCharsDelta = recCollapsed.totalChars - dbCurrent.totalChars;
  const leadingContentDelta = recCollapsed.leadingContent.chars - dbCurrent.leadingContent.chars;

  const dbSectionKeys = dbCurrent.sections.map((s) => s.key);
  const recSectionKeys = recCollapsed.sections.map((s) => s.key);
  const sectionOrderMatch =
    dbSectionKeys.length === recSectionKeys.length &&
    dbSectionKeys.every((k, i) => k === recSectionKeys[i]);

  const dbSectionMap = new Map(dbCurrent.sections.map((s) => [s.key, s]));
  const recSectionMap = new Map(recCollapsed.sections.map((s) => [s.key, s]));

  const mergedKeys: string[] = [];
  for (const k of dbSectionKeys) {
    if (!mergedKeys.includes(k)) mergedKeys.push(k);
  }
  for (const k of recSectionKeys) {
    if (!mergedKeys.includes(k)) mergedKeys.push(k);
  }

  const sectionsDiff: CalibrationSectionDiff[] = mergedKeys.map((key) => {
    const dbSec = dbSectionMap.get(key);
    const recSec = recSectionMap.get(key);

    if (dbSec && !recSec) {
      return {
        key,
        status: "only_in_db",
        dbChars: dbSec.chars,
        reconstructedChars: 0,
        charsDelta: -dbSec.chars,
        dbHash: dbSec.sha256,
        reconstructedHash: null,
        dbTagged: dbSec.tagged,
        reconstructedTagged: null,
      };
    }
    if (!dbSec && recSec) {
      return {
        key,
        status: "added_in_code",
        dbChars: 0,
        reconstructedChars: recSec.chars,
        charsDelta: recSec.chars,
        dbHash: null,
        reconstructedHash: sha256Short(recSec.text),
        dbTagged: null,
        reconstructedTagged: recSec.tagged,
      };
    }

    const recHash = sha256Short(recSec!.text);
    const isSame = dbSec!.text === recSec!.text && dbSec!.tagged === recSec!.tagged;
    const firstDiff = isSame ? undefined : findFirstLineDiff(dbSec!.text, recSec!.text);

    return {
      key,
      status: isSame ? "match" : "changed",
      dbChars: dbSec!.chars,
      reconstructedChars: recSec!.chars,
      charsDelta: recSec!.chars - dbSec!.chars,
      dbHash: dbSec!.sha256,
      reconstructedHash: recHash,
      dbTagged: dbSec!.tagged,
      reconstructedTagged: recSec!.tagged,
      ...(firstDiff ? { firstDiff } : {}),
    };
  });

  const baselineDbTools = dbBaseline.tools.names;
  const currentDbTools = dbCurrent.tools.names;
  const reconstructedTools = reconstructed.tools.eager.map((t) => t.name);

  const baselineSet = new Set(baselineDbTools);
  const reconstructedSet = new Set(reconstructedTools);

  const addedInCode = reconstructedTools.filter((name) => !baselineSet.has(name));
  const removedInCode = baselineDbTools.filter((name) => !reconstructedSet.has(name));
  const dynamicallyLoadedInSession = currentDbTools.filter((name) => !baselineSet.has(name));

  const status =
    systemPromptExactMatch && addedInCode.length === 0 && removedInCode.length === 0
      ? "match"
      : "drift";

  return {
    status,
    dbPath: options.dbPath,
    selector,
    db: extracted,
    reconstructed,
    diff: {
      systemPromptExactMatch,
      totalCharsDelta,
      leadingContentDelta,
      sectionOrderMatch,
      sections: sectionsDiff,
      tools: {
        baselineDbTools,
        currentDbTools,
        reconstructedTools,
        addedInCode,
        removedInCode,
        dynamicallyLoadedInSession,
      },
    },
    notes,
  };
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
      label: "群(free/standard/fresh)",
      opts: { kind: "group", engageMode: "free", uncensored: false, stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/standard/compacted)",
      opts: { kind: "group", engageMode: "free", uncensored: false, stage: "compacted", promptRoot, master },
    },
    {
      label: "群(legacy/standard/fresh)",
      opts: { kind: "group", engageMode: "legacy", uncensored: false, stage: "fresh", promptRoot, master },
    },
    {
      label: "群(free/uncensored/fresh)",
      opts: { kind: "group", engageMode: "free", uncensored: true, stage: "fresh", promptRoot, master },
    },
    {
      label: "私聊(standard/fresh)",
      opts: { kind: "private", engageMode: "legacy", uncensored: false, stage: "fresh", promptRoot, master },
    },
  ];

  if (options?.allPersonas) {
    const prompts = loadPrompts(promptRoot);
    for (const personaName of Object.keys(prompts.personas)) {
      cases.push({
        label: `群(free/standard/fresh)#${personaName}`,
        opts: {
          kind: "group",
          persona: personaName,
          engageMode: "free",
          uncensored: false,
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
      uncensored: report.route.uncensored,
      stage: report.route.stage,
      totalChars: report.collapsed.totalChars,
      approxTokens: report.collapsed.approxTokens,
      leadingChars: report.collapsed.leadingContent.chars,
      sectionCount: report.collapsed.sections.length,
      eagerTools: report.tools.eager.length,
      eagerTotalChars: report.tools.eagerTotalChars,
      deferredTools: report.tools.deferred.length,
      privateOnlyTools: report.tools.privateOnlyTools,
      groupOnlyTools: report.tools.groupOnlyTools,
      p0Count: report.diagnostics.filter((d) => d.severity === "P0").length,
      p1Count: report.diagnostics.filter((d) => d.severity === "P1").length,
      diagnosticCodes: report.diagnostics.map((d) => d.code),
      report,
    });
  }
  return rows;
}
