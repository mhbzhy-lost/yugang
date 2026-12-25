export type MemoryLayer = "public" | "private";
export type MemoryDocKind = "people" | "lore" | "cards";
export type DrawRemoteProviderId = "gpt" | "wan" | "qwen" | "gemini";
export type HotlistSourceId = "weibo_hot" | "baidu_hot" | "zhihu_hot" | "bili_hot";

export interface MemoryFactEntry {
  id: string;
  doc: MemoryDocKind;
  subject: string;
  text: string;
  keys?: readonly string[];
  updatedAtMs: number;
  expired?: boolean;
  layer: MemoryLayer;
  sourceSessionKey?: string;
}

export interface MemoryPendingItem {
  id: string;
  parentId?: string;
  persona: string;
  sourceSessionKey: string;
  doc: MemoryDocKind;
  action: "ADD" | "SUPERSEDE" | "EXPIRE";
  targetId?: string;
  subject: string;
  text: string;
  keys?: readonly string[];
  quote?: string;
  fingerprint: string;
  createdAtMs: number;
}

export interface MemoryStorePort {
  listFacts(
    persona: string,
    layer: MemoryLayer,
    sessionKey?: string,
  ): Promise<readonly MemoryFactEntry[]>;
  saveFacts(
    persona: string,
    layer: MemoryLayer,
    facts: readonly MemoryFactEntry[],
    sessionKey?: string,
  ): Promise<void>;
  listPending(persona: string): Promise<readonly MemoryPendingItem[]>;
  savePending(persona: string, items: readonly MemoryPendingItem[]): Promise<void>;
  deleteFactById(persona: string, id: string): Promise<{ deleted: boolean; doc?: MemoryDocKind }>;
  isOnlineProcessActive?(): Promise<boolean>;
}

export interface ReminderRecord {
  id: string;
  groupId: string;
  sessionKey: string;
  note: string;
  triggerAtMs: number;
  repeat: "none" | "daily" | "weekly";
  by?: string;
  target?: string;
  cancelled?: boolean;
  createdAtMs: number;
}

export interface ReminderStorePort {
  listActiveByGroup(groupId: string): Promise<readonly ReminderRecord[]>;
  listAllActive(): Promise<readonly ReminderRecord[]>;
  add(record: ReminderRecord): Promise<void>;
  cancel(id: string): Promise<boolean>;
  markTriggered(id: string, nextTriggerAtMs?: number): Promise<void>;
}

export interface WatchlistEntry {
  userId: string;
  note: string;
  addedAtMs: number;
}

export interface WatchlistStorePort {
  list(groupId: string): Promise<readonly WatchlistEntry[]>;
  save(groupId: string, entries: readonly WatchlistEntry[]): Promise<void>;
}

export interface MemeRecord {
  id: string;
  path: string;
  caption: string;
  tags: readonly string[];
  emotion?: string;
  score?: number;
  hash?: string;
}

export interface MemeStorePort {
  search(
    query: string,
    opts?: { emotion?: string; recentPaths?: readonly string[] },
  ): Promise<readonly MemeRecord[]>;
  getStats(): Promise<{ total: number; inboxCount: number }>;
  getReport?(days: number): Promise<Record<string, unknown>>;
  recordSent?(groupId: string, path: string, atMs: number, hash?: string): Promise<void>;
}

export interface SlangEntry {
  id: string;
  term: string;
  meaning: string;
  tags?: readonly string[];
  updatedAtMs: number;
}

export interface SlangStorePort {
  search(
    query: string,
    opts?: { limit?: number; entities?: readonly string[]; clues?: readonly string[] },
  ): Promise<readonly SlangEntry[]>;
  upsert(entry: SlangEntry): Promise<void>;
  getStats(): Promise<{ total: number; pendingMisses: number }>;
  rollback?(entryId: string): Promise<boolean>;
}

export interface AsrClientPort {
  transcribe(
    audio: Uint8Array,
    format: "wav" | "mp3",
    opts: { maxSeconds: number; timeoutMs: number },
  ): Promise<string>;
}

export interface TtsClientPort {
  synthesize(req: {
    engine: "gpt-sovits" | "qwen-tts";
    text: string;
    speed?: number;
    url?: string;
    hotFix?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
  }): Promise<{ audio: Uint8Array; mime: string }>;
}

export interface RendererClientPort {
  health(): Promise<{ ok: boolean; engine: string; authConfigured: boolean }>;
  renderQqMessages(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ png: Uint8Array; truncated: boolean }>;
  renderMarkdown(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ png: Uint8Array; truncated: boolean }>;
}

export interface BrowserSidecarPort {
  health(): Promise<{ ok: boolean; engine: string }>;
  action(req: {
    runId: string;
    action: string;
    step: number;
    params: Record<string, unknown>;
    resolvedIps?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  abort(runId: string): Promise<void>;
  close(runId: string): Promise<void>;
}

export interface ComfyUiClientPort {
  submitWorkflow(
    workflow: Record<string, unknown>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<{ promptId: string }>;
  pollHistory(
    promptId: string,
    signal?: AbortSignal,
  ): Promise<{ done: boolean; error?: string; imageBytes?: Uint8Array }>;
  watchProgress?(
    promptId: string,
    clientId: string,
    onStage: (stage: string) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  waitForCompletion?(
    promptId: string,
    clientId: string,
    opts: { maxWaitMs: number; onStage?: (stage: string) => void; signal?: AbortSignal },
  ): Promise<{ done: boolean; error?: string; imageBytes?: Uint8Array }>;
}

export interface RemoteDrawClientPort {
  generate(req: {
    provider: DrawRemoteProviderId;
    model: string;
    prompt: string;
    aspectRatio?: string;
    refs?: readonly { mime: string; bytes: Uint8Array }[];
    signal?: AbortSignal;
  }): Promise<{ imageBytes: Uint8Array; mime: string }>;
}

export interface HotlistItem {
  ref: string;
  source: string;
  title: string;
  summary?: string;
  url: string;
  publishedAtMs?: number;
}

export interface HotlistClientPort {
  fetchSource(source: string, limit: number, signal?: AbortSignal): Promise<readonly HotlistItem[]>;
}

export interface SandboxExecPort {
  readFile(relPath: string): Promise<string>;
  writeFile(relPath: string, content: string): Promise<void>;
  editFile(relPath: string, target: string, replacement: string): Promise<boolean>;
  grep(pattern: string, relDir?: string): Promise<readonly string[]>;
  bash(
    command: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  resolveSafePath(relPath: string): string;
}

export interface DnsResolverPort {
  lookup(hostname: string): Promise<readonly string[]>;
}

export interface OpsExtEnvPort {
  env: Record<string, string | undefined>;
  readText(filePath: string): string | null;
  writeText(filePath: string, content: string, mode?: number): void;
  writeFileAtomic?(filePath: string, content: string, mode?: number): void;
  exists(filePath: string): boolean;
  remove(filePath: string): void;
  probeHttp(
    url: string,
    timeoutMs: number,
    headers?: Readonly<Record<string, string>>,
  ): Promise<{ ok: boolean; status: number; body: string }>;
  runLocalServiceCmd?(action: "up" | "down", url: string): Promise<{ ok: boolean; detail: string }>;
  writeStdout(line: string): void;
  writeStderr(line: string): void;
}
