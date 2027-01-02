/**
 * 无头 Pi + srt Worker 宿主桥接与 sidecar 的共享协议类型与严格校验。
 */

/** 沙盒内由 pi 原生提供、绝不经宿主 /rpc 转发的五件套。 */
export const SANDBOX_FIVE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "bash",
]);

export interface PiWorkerExecRequest {
  readonly jobId: string;
  readonly chatKey: string;
  readonly chatDir: string;
  readonly task: string;
  readonly bridgeUrl: string;
  readonly bridgeHostPort: string;
  readonly bridgeToken: string;
  readonly skills: readonly string[];
  readonly systemPromptPath?: string;
  readonly extensionPath?: string;
  readonly modelId?: string;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly chatlogRecent?: string;
  readonly envOverrides?: Readonly<Record<string, string>>;
}

export interface PiWorkerExecResult {
  readonly status: "ok" | "failed" | "aborted";
  readonly summary: string;
  readonly rawText: string;
  readonly steps: number;
  readonly durationMs: number;
  readonly error?: string;
}

export type PiWorkerStreamEvent =
  | { readonly type: "heartbeat"; readonly at: number }
  | { readonly type: "result"; readonly data: PiWorkerExecResult }
  | { readonly type: "error"; readonly error: string };

export interface BridgeRpcRequest {
  readonly args?: Record<string, unknown>;
}

export interface BridgeRpcResponse {
  readonly ok: boolean;
  readonly text: string;
  readonly isError?: boolean;
  readonly stop?: boolean;
  readonly terminalSummary?: string;
  readonly verifiedUrls?: readonly string[];
  readonly mediaPaths?: readonly string[];
  readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  readonly error?: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

export function isSafeJobId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && SAFE_ID_RE.test(value) && !value.includes("..");
}

export function isSafeChatDir(value: string): boolean {
  return (
    value.length > 0
    && value.length <= 128
    && SAFE_ID_RE.test(value)
    && value !== "."
    && value !== ".."
    && !value.includes("/")
    && !value.includes("\\")
  );
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function asPositiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function parsePiWorkerExecRequest(raw: unknown): PiWorkerExecRequest | { readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "invalid_body" };
  }
  const obj = raw as Record<string, unknown>;
  const jobId = asNonEmptyString(obj.jobId);
  if (!jobId || !isSafeJobId(jobId)) return { error: "invalid_job_id" };
  const chatKey = asNonEmptyString(obj.chatKey);
  if (!chatKey) return { error: "invalid_chat_key" };
  const chatDir = asNonEmptyString(obj.chatDir);
  if (!chatDir || !isSafeChatDir(chatDir)) return { error: "invalid_chat_dir" };
  const task = typeof obj.task === "string" ? obj.task : undefined;
  if (task === undefined || task.trim().length === 0) return { error: "invalid_task" };
  const bridgeUrl = asNonEmptyString(obj.bridgeUrl);
  if (!bridgeUrl || !/^https?:\/\//i.test(bridgeUrl)) return { error: "invalid_bridge_url" };
  const bridgeHostPort = asNonEmptyString(obj.bridgeHostPort);
  if (!bridgeHostPort) return { error: "invalid_bridge_host_port" };
  const bridgeToken = asNonEmptyString(obj.bridgeToken);
  if (!bridgeToken) return { error: "invalid_bridge_token" };

  const skills = Array.isArray(obj.skills)
    ? obj.skills.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  const systemPromptPath = asNonEmptyString(obj.systemPromptPath);
  const extensionPath = asNonEmptyString(obj.extensionPath);
  const modelId = asNonEmptyString(obj.modelId);
  const maxSteps = asPositiveInt(obj.maxSteps);
  const timeoutMs = asPositiveInt(obj.timeoutMs);
  const idleTimeoutMs = asPositiveInt(obj.idleTimeoutMs);
  const chatlogRecent =
    typeof obj.chatlogRecent === "string"
    && obj.chatlogRecent.length > 0
    && Buffer.byteLength(obj.chatlogRecent, "utf8") <= 256 * 1024
      ? obj.chatlogRecent
      : undefined;

  return {
    jobId,
    chatKey,
    chatDir,
    task,
    bridgeUrl,
    bridgeHostPort,
    bridgeToken,
    skills,
    ...(systemPromptPath ? { systemPromptPath } : {}),
    ...(extensionPath ? { extensionPath } : {}),
    ...(modelId ? { modelId } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(chatlogRecent ? { chatlogRecent } : {}),
  };
}
