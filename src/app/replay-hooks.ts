/**
 * Fail-closed 离线回放运行时钩子：
 * 仅当 YUGANG_REPLAY=1 且 YUGANG_CONTAINER!=="1" 时激活；
 * 容器内设 YUGANG_REPLAY=1 直接拒绝启动。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { FishOptions } from "../fish/types.ts";
import {
  makeMockToolOutput,
  mockToolResult,
  parseReplayToolPolicyJson,
  resolveToolMode,
  type ReplayToolMode,
  type ReplayToolPolicy,
} from "./replay-tool-policy.ts";

export interface ReplayToolCallRecord {
  readonly at: string;
  readonly conversationId: string;
  readonly chatKey?: string;
  readonly tool: string;
  readonly mode: ReplayToolMode;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly argsSummary: string;
  readonly resultSummary: string;
  readonly error?: string;
}

export interface ReplayToolHooks {
  readonly policy: ReplayToolPolicy;
  readonly logPath?: string;
  readonly wrapToolExecute: NonNullable<FishOptions["wrapToolExecute"]>;
  readonly needsDummyScreenshotStub: boolean;
}

let replayNowOverrideMs: number | null = null;
let activeReplayLogPath: string | undefined;
let activeReplayLogDirEnsured = false;

/** 回放逻辑时钟：未覆盖时退回真实 Date.now()；仅用于 roundNow / engage。 */
export function replayNow(): number {
  return replayNowOverrideMs ?? Date.now();
}

/** 覆盖或重置（null）回放逻辑时钟。 */
export function setReplayNowOverride(nowMs: number | null): void {
  if (nowMs === null) {
    replayNowOverrideMs = null;
    return;
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error(`无效的回放时钟值：${String(nowMs)}`);
  }
  replayNowOverrideMs = Math.trunc(nowMs);
}

/** 判断当前环境是否允许激活离线回放钩子或控制面（fail-closed）。 */
export function isReplayModeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YUGANG_REPLAY === "1" && env.YUGANG_CONTAINER !== "1";
}

/** 是否启用手动拍冲刷模式（禁止 tick 按 freeSeconds 自动 flush）。 */
export function isReplayManualBeatsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isReplayModeAllowed(env) && env.YUGANG_REPLAY_MANUAL_BEATS === "1";
}

const BEARER_RE = /\b(Bearer\s+)[^\s"',;}]+/gi;
const SECRET_JSON_RE = /("(?:[^"]*(?:token|authorization|secret|password|apikey|api_key|key)[^"]*)"\s*:\s*")[^"]*(")/gi;
const SECRET_KV_RE = /((?:token|authorization|secret|password|apikey|api_key|key)\s*[=:])\s*[^\s&"',;}]+/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g;

/** 脱敏回放轨迹文本（仅掩码凭据与截断，不做外部内容洗白）。 */
export function redactReplayText(text: string, maxLen = 240): string {
  let out = text
    .replace(BEARER_RE, "$1<redacted>")
    .replace(SECRET_JSON_RE, "$1<redacted>$2")
    .replace(SECRET_KV_RE, "$1<redacted>")
    .replace(SK_KEY_RE, "<redacted>");
  out = out.replace(/\r?\n/g, "\\n");
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

function summarizeValue(value: unknown, maxLen = 240): string {
  if (value === undefined) return "";
  if (typeof value === "string") return redactReplayText(value, maxLen);
  if (value !== null && typeof value === "object") {
    const output = (value as { output?: unknown }).output;
    if (Array.isArray(output)) {
      const texts: string[] = [];
      for (const item of output) {
        if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
          const t = (item as { text?: unknown }).text;
          if (typeof t === "string") texts.push(t);
        }
      }
      if (texts.length > 0) return redactReplayText(texts.join(" "), maxLen);
    }
  }
  try {
    return redactReplayText(JSON.stringify(value), maxLen);
  } catch {
    return redactReplayText(String(value), maxLen);
  }
}

/** 构造回放工具执行包装钩子与可选 JSONL 轨迹日志记录器。 */
export function createReplayToolHooks(opts: {
  policy: ReplayToolPolicy;
  logPath?: string;
  chatKeyFor?: (id: string) => string | undefined;
}): ReplayToolHooks {
  let seq = 0;
  let logDirEnsured = false;
  activeReplayLogPath = opts.logPath;
  activeReplayLogDirEnsured = false;

  const appendRecord = (rec: ReplayToolCallRecord): void => {
    if (!opts.logPath) return;
    if (!logDirEnsured) {
      mkdirSync(dirname(opts.logPath), { recursive: true });
      logDirEnsured = true;
    }
    appendFileSync(opts.logPath, `${JSON.stringify(rec)}\n`, "utf8");
  };

  const wrapToolExecute: NonNullable<FishOptions["wrapToolExecute"]> = (toolName, execute) => {
    const original = execute as (args: unknown, api: unknown, ctx: unknown) => Promise<unknown>;
    const wrapped = async (args: unknown, api: unknown, ctx: unknown): Promise<unknown> => {
      const mode = resolveToolMode(opts.policy, toolName);
      const started = Date.now();
      const rawConvId = (api as { conversationId?: unknown } | null | undefined)?.conversationId;
      const conversationId = rawConvId === undefined || rawConvId === null ? "" : String(rawConvId);
      const chatKey = conversationId ? opts.chatKeyFor?.(conversationId) : undefined;
      const argsSummary = summarizeValue(args);

      if (mode === "mock") {
        seq += 1;
        const text = mockToolResult(toolName, args, seq);
        const result = makeMockToolOutput(text);
        appendRecord({
          at: new Date().toISOString(),
          conversationId,
          ...(chatKey !== undefined ? { chatKey } : {}),
          tool: toolName,
          mode,
          durationMs: Math.max(0, Date.now() - started),
          ok: true,
          argsSummary,
          resultSummary: redactReplayText(text),
        });
        return result;
      }

      try {
        const result = await original(args, api, ctx);
        appendRecord({
          at: new Date().toISOString(),
          conversationId,
          ...(chatKey !== undefined ? { chatKey } : {}),
          tool: toolName,
          mode,
          durationMs: Math.max(0, Date.now() - started),
          ok: true,
          argsSummary,
          resultSummary: summarizeValue(result),
        });
        return result;
      } catch (err) {
        const errMsg = redactReplayText(err instanceof Error ? err.message : String(err));
        appendRecord({
          at: new Date().toISOString(),
          conversationId,
          ...(chatKey !== undefined ? { chatKey } : {}),
          tool: toolName,
          mode,
          durationMs: Math.max(0, Date.now() - started),
          ok: false,
          argsSummary,
          resultSummary: "",
          error: errMsg,
        });
        throw err;
      }
    };
    return wrapped as ToolRegistration["execute"];
  };

  return {
    policy: opts.policy,
    ...(opts.logPath ? { logPath: opts.logPath } : {}),
    wrapToolExecute,
    needsDummyScreenshotStub: resolveToolMode(opts.policy, "screenshot_messages") === "mock",
  };
}

/** 向激活的回放 tool-calls.jsonl 追加一条 Speaker 非文字表达虚拟事件（生产环境零开销 no-op）。 */
export function recordReplaySpeakerEvent(input: {
  readonly conversationId: string;
  readonly chatKey: string;
  readonly tool: "speaker_voice" | "speaker_meme" | "speaker_react";
  readonly ok: boolean;
  readonly argsSummary: string;
  readonly resultSummary: string;
  readonly error?: string;
}): void {
  if (!isReplayModeAllowed() || !activeReplayLogPath) return;
  if (!activeReplayLogDirEnsured) {
    mkdirSync(dirname(activeReplayLogPath), { recursive: true });
    activeReplayLogDirEnsured = true;
  }
  const rec: ReplayToolCallRecord = {
    at: new Date().toISOString(),
    conversationId: input.conversationId,
    chatKey: input.chatKey,
    tool: input.tool,
    mode: "real",
    durationMs: 0,
    ok: input.ok,
    argsSummary: redactReplayText(input.argsSummary),
    resultSummary: redactReplayText(input.resultSummary),
    ...(input.error !== undefined ? { error: redactReplayText(input.error) } : {}),
  };
  appendFileSync(activeReplayLogPath, `${JSON.stringify(rec)}\n`, "utf8");
}

/** 从环境变量创建回放钩子；未设 YUGANG_REPLAY=1 返回 undefined，容器内启用直接抛错。 */
export function createReplayToolHooksFromEnv(opts?: {
  env?: NodeJS.ProcessEnv;
  chatKeyFor?: (id: string) => string | undefined;
}): ReplayToolHooks | undefined {
  const env = opts?.env ?? process.env;
  if (env.YUGANG_REPLAY !== "1") return undefined;
  if (env.YUGANG_CONTAINER === "1") {
    throw new Error("禁止在容器环境（YUGANG_CONTAINER=1）中启用 YUGANG_REPLAY=1");
  }
  const policyRaw = env.YUGANG_REPLAY_TOOL_POLICY?.trim();
  const policy: ReplayToolPolicy = policyRaw
    ? parseReplayToolPolicyJson(policyRaw)
    : { default: "real", mock: [], real: [] };
  const logPath = env.YUGANG_REPLAY_TOOL_LOG?.trim() || undefined;
  return createReplayToolHooks({
    policy,
    ...(logPath ? { logPath } : {}),
    ...(opts?.chatKeyFor ? { chatKeyFor: opts.chatKeyFor } : {}),
  });
}
