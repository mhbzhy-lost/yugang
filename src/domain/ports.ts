export interface Clock {
  nowMs(): number;
  localHour(ms: number): number;
  formatLocal(ms: number): string;
}

export interface Random {
  next(): number;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface OneBotTransport {
  callAction<T>(action: string, params: Record<string, unknown>): Promise<T>;
  getGroupMemberList(groupId: string): Promise<readonly string[]>;
  getGroupInfo(groupId: string): Promise<{ groupName: string } | null>;
  isConnected(): boolean;
}

export type OutboxStatus = "pending" | "inflight";

export interface OutboxRecord {
  id: string;
  sessionKey: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  createdAtMs: number;
  inflightAtMs?: number;
  sectionSpanSec?: number;
  overrideSpacingMs?: number;
}

export type OutboxSendOutcome =
  | { kind: "sent" }
  | { kind: "not_sent"; reason: string }
  | { kind: "uncertain"; reason: string };

export interface OutboxStore {
  enqueue(records: readonly OutboxRecord[]): Promise<void>;
  listBySession(sessionKey: string): Promise<readonly OutboxRecord[]>;
  listAllSessions(): Promise<readonly string[]>;
  markInflight(id: string, atMs: number): Promise<void>;
  remove(id: string): Promise<void>;
  hasSentKey(idempotencyKey: string): Promise<boolean>;
  recordSentKey(idempotencyKey: string, sentAtMs: number): Promise<void>;
}

export interface TokenUsage {
  input: number;
  cacheRead: number;
  output?: number;
}

export interface SessionEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  sender?: string;
  timestampMs: number;
  mediaTag?: string;
}

export interface SessionRecord {
  sessionKey: string;
  persona: string;
  groupName?: string;
  members?: readonly string[];
  entries: readonly SessionEntry[];
  lastUsage?: TokenUsage;
  profileCardJson?: string;
}

export interface SessionStore {
  load(sessionKey: string): Promise<SessionRecord | null>;
  save(record: SessionRecord): Promise<void>;
  listKeys(): Promise<readonly string[]>;
  reset(sessionKey: string, persona: string): Promise<SessionRecord>;
}

export interface ModelMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: readonly ModelToolCall[];
}

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ModelRequest {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  api: string;
  proxy?: string;
  system?: string;
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ModelResponse {
  text: string;
  thinking?: string;
  toolCalls: readonly ModelToolCall[];
  usage?: TokenUsage;
}

export interface ModelClient {
  complete(req: ModelRequest): Promise<ModelResponse>;
}

export type MediaKind = "image" | "voice" | "file";

export type MediaCheckResult =
  | { ok: true; realPath: string; sizeBytes: number; mime: string }
  | { ok: false; reason: string };

export interface MediaGuard {
  verifyMedia(filePath: string, kind: MediaKind): Promise<MediaCheckResult>;
  extractPngMeta(
    filePath: string,
  ): Promise<{ ok: true; prompt: string } | { ok: false; reason: string }>;
}

export interface OpsProcessInfo {
  kind: "host" | "container";
  pid?: number;
  label: string;
}

export interface OpsProbeResult {
  ok: boolean;
  detail: string;
}

export interface OpsEnvironmentPort {
  nodeVersion: string;
  env: Record<string, string | undefined>;
  readText(filePath: string): string | null;
  exists(filePath: string): boolean;
  probeWs(url: string, timeoutMs: number): Promise<OpsProbeResult>;
  probeCommand(cmd: string, args: readonly string[], timeoutMs: number): Promise<OpsProbeResult>;
  detectRunningProcesses(): Promise<readonly OpsProcessInfo[]>;
  writeStdout(line: string): void;
  writeStderr(line: string): void;
}
