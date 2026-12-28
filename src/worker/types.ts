/**
 * 统一全能一次性二级 Worker 的核心类型契约。
 * 严格两级架构：主鱼（社交前脑）+ 一次性全能 Worker（后台手脚），无跨轮历史与 epoch。
 */
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ChatKind } from "../channel/address.ts";
import type { BypassPayload } from "../qq/bypass.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import type { SubagentTool, SubagentUsageEntry } from "../subagents/types.ts";
import type { ToolManifest } from "../tools/types.ts";

export type WorkerOutboxItem = Record<string, unknown>;
export type WorkerTriggerSnapshot = Record<string, unknown>;
export type WorkerVideoPoolEntry = Record<string, unknown>;

export type WorkerGuideTopic = "meme" | "eh" | "download" | string;
export type WorkerDeliveryMode = "direct" | "inject";

export interface WorkerCapabilityPolicy {
  readonly sandbox: boolean;
  readonly web: boolean;
  readonly download: boolean;
  readonly draw: boolean;
  readonly chatDrawFastOnly: boolean;
  readonly eh: boolean;
  readonly memeRead: boolean;
  readonly memeAdd: boolean;
  readonly memeMasterManage: boolean;
  readonly allowedMediaRefs: ReadonlySet<string>;
  readonly remind: boolean;
  readonly screenshot: boolean;
  readonly recall: boolean;
  readonly streamRead?: boolean;
  readonly videoWatch?: boolean;
}

export interface WorkerPolicyInput {
  readonly kind: ChatKind;
  readonly groupId?: string;
  readonly isMaster: boolean;
  readonly isFriendPrivate?: boolean;
  readonly chatDrawEnabled?: boolean;
  readonly ehGroups?: ReadonlySet<string>;
  readonly gifAutoCollect?: boolean;
  readonly roundMediaRefs?: readonly string[];
  readonly aria2Configured?: boolean;
  readonly drawEnabled?: boolean;
  readonly remindAvailable?: boolean;
  readonly screenshotAvailable?: boolean;
  readonly recallAvailable?: boolean;
}

export interface WorkerRunUsage extends SubagentUsageEntry {}

export interface WorkerRunInput {
  readonly conversationId: string;
  readonly jobId: string;
  readonly task: string;
  readonly policy: WorkerCapabilityPolicy;
  readonly deliveryMode: WorkerDeliveryMode;
  readonly currentDate: string;
  readonly signal: AbortSignal;
  readonly tools: readonly SubagentTool[];
  readonly systemPrompt: string;
  readonly models: Models;
  readonly candidateModels: readonly { readonly provider: string; readonly id: string; readonly thinkingLevel?: ModelThinkingLevel }[];
  readonly extraSecrets?: readonly string[];
  readonly maxSteps?: number;
  readonly onFirstParagraph?: (text: string) => Promise<void> | void;
  readonly onUsage?: (entry: SubagentUsageEntry) => void;
  readonly streamFn?: (
    model: unknown,
    context: unknown,
    options?: unknown,
  ) => AsyncIterable<unknown>;
  readonly log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}

export interface WorkerRunResult {
  readonly status: "ok" | "failed" | "aborted";
  readonly summary: string;
  readonly rawText: string;
  readonly verifiedUrls: readonly string[];
  readonly mediaPaths: readonly string[];
  readonly filePaths: readonly string[];
  readonly drawDeliveredPaths: readonly string[];
  readonly ehFiles: readonly string[];
  readonly ehPasswords: readonly Record<string, string>[];
  readonly usage: readonly SubagentUsageEntry[];
  readonly error?: string;
  readonly steps: number;
  readonly durationMs: number;
  readonly ttftMs?: number;
  readonly firstParagraphSent: boolean;
}

export interface ExecuteWorkerTurnInput {
  readonly conversationId: string;
  readonly chatKey: string;
  readonly chatDir: string;
  readonly kind: ChatKind;
  readonly groupId?: string;
  readonly senderId?: string;
  readonly isMaster: boolean;
  readonly isFriendPrivate?: boolean;
  readonly deliveryMode: WorkerDeliveryMode;
  readonly task: string;
  readonly jobId: string;
  readonly drawScopeId: string;
  readonly triggerSnapshot?: WorkerTriggerSnapshot;
  readonly roundMediaRefs?: readonly string[];
  readonly videoPoolSnapshot?: readonly WorkerVideoPoolEntry[];
  readonly quotedText?: string;
  readonly quotedImages?: readonly string[];
  readonly gifAutoCollect?: boolean;
  readonly drawEnabled?: boolean;
  readonly screenshotAvailable?: boolean;
  readonly currentDate?: string;
  readonly lockAcquired?: boolean;
  /** 本拍群聊消息里提取的 `pos:` / `neg:` 直通载荷（仅画图内核消费，不进任何模型可见文本）。 */
  readonly bypass?: BypassPayload;
  readonly abortTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onFirstParagraph?: (text: string) => Promise<void> | void;
}

export interface ExecuteWorkerTurnResult {
  readonly status: "ok" | "busy" | "denied" | "failed" | "aborted";
  readonly summary: string;
  readonly rawText: string;
  readonly verifiedUrls: readonly string[];
  readonly mediaPaths: readonly string[];
  readonly filePaths: readonly string[];
  readonly deliveredFilePaths: readonly string[];
  readonly drawDeliveredPaths: readonly string[];
  readonly ehFiles: readonly string[];
  readonly ehPasswords: readonly Record<string, string>[];
  readonly usage: readonly SubagentUsageEntry[];
  readonly error?: string;
  readonly steps: number;
  readonly durationMs: number;
  readonly ttftMs?: number;
}

export interface WorkerHostDeps {
  readonly inFlightLocks: Set<string>;
  readonly ehGroups: ReadonlySet<string>;
  readonly aria2Configured: boolean;
  readonly gifAutoCollectOf?: (chatKey: string) => boolean;
  readonly drawEnabledOf?: () => boolean;
  readonly screenshotAvailable?: boolean;
  readonly extraSecrets?: readonly string[];
  readonly sandboxClient?: SandboxClient;
  readonly resolveChatSandboxRoot?: (chatDir: string) => string | undefined;
  readonly buildToolset?: (ctx: {
    input: ExecuteWorkerTurnInput;
    policy: WorkerCapabilityPolicy;
    currentDate: string;
    drawScopeId: string;
    signal: AbortSignal;
    loadedGuides: Set<string>;
  }) => Promise<{
    tools: SubagentTool[];
    verifiedUrls: Set<string>;
    mediaPaths: Set<string>;
    filePaths: Set<string>;
    drawDeliveredPaths: Set<string>;
    ehFiles: string[];
    ehPasswords: Record<string, string>;
  }> | {
    tools: SubagentTool[];
    verifiedUrls: Set<string>;
    mediaPaths: Set<string>;
    filePaths: Set<string>;
    drawDeliveredPaths: Set<string>;
    ehFiles: string[];
    ehPasswords: Record<string, string>;
  };
  readonly runTurn: (input: WorkerRunInput) => Promise<WorkerRunResult>;
  readonly models: Models;
  readonly resolveCandidates: (chatKey?: string) => readonly { readonly provider: string; readonly id: string; readonly thinkingLevel?: ModelThinkingLevel }[];
  readonly systemTemplate: string;
  readonly manifests?: readonly ToolManifest[];
  readonly enqueueOutbox?: (item: WorkerOutboxItem) => Promise<void> | void;
  readonly renderMarkdownCard?: (markdown: string, chatDir?: string) => Promise<string | undefined>;
  readonly deliverEhFiles?: (opts: {
    chatKey: string;
    files: readonly string[];
    passwords: Readonly<Record<string, string>>;
    enqueue: (item: WorkerOutboxItem) => Promise<void> | void;
  }) => Promise<string[]>;
  readonly onUsage?: (entry: SubagentUsageEntry, chatKey?: string) => void;
  readonly now?: () => Date;
  readonly log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}
