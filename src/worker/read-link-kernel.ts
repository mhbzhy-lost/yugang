/**
 * Async `read_link` kernel for group Speaker:
 * accepts strictly one public http(s) URL, acquires the shared per-chat worker lock,
 * delegates read-only webpage summarization to a one-shot Worker, and injects plain text only.
 */
import { randomUUID } from "node:crypto";
import type { ChatKind } from "../channel/address.ts";
import { sanitizeSubagentSummary } from "../external/sanitize.ts";
import { acquireWorkerLock, executeWorkerTurn, releaseWorkerLock } from "./host.ts";
import type { WorkerHostDeps } from "./types.ts";

export type ValidateReadLinkUrlResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly code: "invalid_url" | "unsupported_protocol" | "private_host" };

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "::1" || host === "0.0.0.0" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (/^(?:fc|fd|fe80)/i.test(host)) return true;
  return false;
}

export function validateReadLinkUrl(rawUrl: unknown): ValidateReadLinkUrlResult {
  if (typeof rawUrl !== "string") return { ok: false, code: "invalid_url" };
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return { ok: false, code: "invalid_url" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "unsupported_protocol" };
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { ok: false, code: "private_host" };
  }
  return { ok: true, url: parsed.toString() };
}

export interface ReadLinkCompletionEvent {
  readonly jobId: string;
  readonly chatKey: string;
  readonly conversationId: string;
  readonly url: string;
  readonly status: "ok" | "failed" | "aborted";
  readonly summary: string;
  readonly verifiedUrls: readonly string[];
  readonly error?: string;
}

export interface ExecuteReadLinkDeps {
  readonly hostDeps: WorkerHostDeps;
  readonly onCompleted: (event: ReadLinkCompletionEvent) => Promise<void> | void;
  readonly formatTask?: (url: string) => string;
}

export interface ExecuteReadLinkInput {
  readonly url: string;
  readonly chatKey: string;
  readonly conversationId: string;
  readonly chatDir: string;
  readonly kind: ChatKind;
  readonly groupId?: string;
  readonly senderId?: string;
  readonly isMaster: boolean;
  readonly signal?: AbortSignal;
}

export type ExecuteReadLinkResult =
  | { readonly status: "invalid"; readonly code: "invalid_url" | "unsupported_protocol" | "private_host" }
  | { readonly status: "busy"; readonly code: "worker_busy" }
  | { readonly status: "accepted"; readonly jobId: string; readonly url: string; readonly done: Promise<void> };

export function executeReadLinkAsync(
  deps: ExecuteReadLinkDeps,
  input: ExecuteReadLinkInput,
): ExecuteReadLinkResult {
  const checked = validateReadLinkUrl(input.url);
  if (!checked.ok) return { status: "invalid", code: checked.code };

  const lockToken = acquireWorkerLock(input.chatKey, deps.hostDeps.inFlightLocks);
  if (!lockToken) {
    return { status: "busy", code: "worker_busy" };
  }

  const jobId = `readlink-${randomUUID().slice(0, 8)}`;
  const task = deps.formatTask
    ? deps.formatTask(checked.url)
    : `Read-only URL inspection: ${checked.url}`;

  const done = (async () => {
    try {
      const res = await executeWorkerTurn(
        {
          conversationId: input.conversationId,
          chatKey: input.chatKey,
          chatDir: input.chatDir,
          kind: input.kind,
          ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
          ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
          isMaster: input.isMaster,
          deliveryMode: "inject",
          task,
          jobId,
          drawScopeId: jobId,
          drawEnabled: false,
          screenshotAvailable: false,
          sendFileAvailable: false,
          lockAcquired: true,
          ...(input.signal ? { signal: input.signal } : {}),
        },
        deps.hostDeps,
      );
      const summary = sanitizeSubagentSummary(res.summary || res.rawText || "", {
        secrets: deps.hostDeps.extraSecrets,
      });
      await deps.onCompleted({
        jobId,
        chatKey: input.chatKey,
        conversationId: input.conversationId,
        url: checked.url,
        status: res.status === "ok" ? "ok" : res.status === "aborted" ? "aborted" : "failed",
        summary,
        verifiedUrls: res.verifiedUrls,
        ...(res.error ? { error: res.error } : {}),
      });
    } catch (err) {
      try {
        await deps.onCompleted({
          jobId,
          chatKey: input.chatKey,
          conversationId: input.conversationId,
          url: checked.url,
          status: "failed",
          summary: "",
          verifiedUrls: [],
          error: err instanceof Error ? err.message : String(err),
        });
      } catch {
        // 回调自身抛错不得影响释锁
      }
    } finally {
      // 唯一释放点：无论成功、失败还是 onCompleted 抛错都只释放自己持有的锁
      releaseWorkerLock(input.chatKey, deps.hostDeps.inFlightLocks, lockToken);
    }
  })();

  return { status: "accepted", jobId, url: checked.url, done };
}
