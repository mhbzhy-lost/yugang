/**
 * 同源初始会话 Prompt 观测 · 类型与常量层。
 *
 * 只放子模块共享的数据契约（全部 type / interface）与少量运行常量，零 I/O、零副作用，
 * 供 fixtures / inspect / db / calibrate / matrix 五个兄弟模块引用。对外只经上级 barrel
 * `src/fish/prompt-inspect.ts` 重导既有公开类型；四个常量原为模块私有，继续不外泄。
 */
import type { EngagementMode } from "../../fish-config.ts";
import type { GroupProfile, ModelRef } from "../../harness.ts";
import type { MemoryState } from "../../memory/index.ts";
import type { ChatsState, WatchedPerson } from "../../store.ts";

export const INSPECT_CLOUD_PROVIDER = "inspect-cloud";
export const DEFAULT_MASTER_QQ = "2928390812";
export const DEFAULT_GROUP_CHAT_KEY = "qq:group:10001";
export const DEFAULT_PRIVATE_CHAT_KEY = `qq:private:${DEFAULT_MASTER_QQ}`;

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
  /** 群聊主模型是否命中 styleGuardModels（命中才注入 anti_cliche / style_guard section）；缺省 false。 */
  styleGuard?: boolean;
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
    styleGuard: boolean;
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
      antiCliche: RatioEntry;
      styleGuard: RatioEntry;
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
    /** 送模工具面里实际出现的群聊专属工具（remind / watch / dispatch_research / screenshot_messages）：私聊路由必须为空。 */
    groupOnlyTools: string[];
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
  styleGuard?: boolean;
  styleGuardModels?: readonly string[];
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
  styleGuard: boolean;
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
