/**
 * 宿主侧 `pi-srt` Worker 运行器客户端（挂接 `WorkerHostDeps.runTurn`）：
 * - 注册一次性任务 token 到 `PiWorkerHostBridge`，并将 token 纳入 `extraSecrets` 脱敏；
 * - 调用 `POST ${sidecarUrl}/exec` 读取 NDJSON 流（heartbeat + result/error）；
 * - `input.signal` abort 时立即发 `POST ${sidecarUrl}/cancel/:jobId` 回收沙盒进程组；
 * - 未配置 `sidecarUrl` / `sidecarToken` / `bridge` 时 fail-closed 返回 `worker_backend_unavailable`。
 */
import { redactSecrets } from "../lib/redact.ts";
import type { WorkerRunInput, WorkerRunResult } from "../worker/types.ts";
import { readOwnChatlogSlice } from "./chatlog-slice.ts";
import type { PiWorkerHostBridge } from "./host-bridge.ts";
import type { PiWorkerExecRequest, PiWorkerStreamEvent } from "./protocol.ts";

export interface PiSrtWorkerClientOptions {
  readonly bridgeOf: () => PiWorkerHostBridge | undefined;
  readonly sidecarUrlOf: () => string | undefined;
  readonly sidecarTokenOf: () => string | undefined;
  readonly chatlogRootOf?: () => string | undefined;
  readonly skills?: readonly string[];
  readonly systemPromptPath?: string;
  readonly extensionPath?: string;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_SKILLS = [
  "skills/web-research",
  "skills/qq-group-ops",
  "skills/sandbox-files",
  "skills/eh-and-download",
] as const;

function emptyFailed(startedAt: number, error: string): WorkerRunResult {
  return {
    status: "failed",
    summary: "",
    rawText: "",
    verifiedUrls: [],
    mediaPaths: [],
    filePaths: [],
    drawDeliveredPaths: [],
    ehFiles: [],
    ehPasswords: [],
    usage: [],
    error,
    steps: 0,
    durationMs: Date.now() - startedAt,
    firstParagraphSent: false,
  };
}

export function createPiSrtWorkerTurnRunner(opts: PiSrtWorkerClientOptions) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const skills = opts.skills ?? DEFAULT_SKILLS;
  const systemPromptPath = opts.systemPromptPath ?? "system.md";
  const extensionPath = opts.extensionPath ?? "extensions/yugang-bridge.ts";

  return async function runPiSrtWorkerTurn(input: WorkerRunInput): Promise<WorkerRunResult> {
    const startedAt = Date.now();
    const bridge = opts.bridgeOf();
    const sidecarUrl = opts.sidecarUrlOf()?.trim().replace(/\/+$/, "");
    const sidecarToken = opts.sidecarTokenOf()?.trim();
    if (!bridge || !sidecarUrl || !sidecarToken) {
      return emptyFailed(startedAt, "worker_backend_unavailable");
    }

    const chatKey = input.chatKey ?? input.conversationId;
    const chatDir = input.chatDir ?? chatKey.replace(/[^a-zA-Z0-9._-]/g, "_");

    const secrets = [...(input.extraSecrets ?? []), ...(sidecarToken ? [sidecarToken] : [])];
    const reg = bridge.registerJob({
      jobId: input.jobId,
      chatKey,
      tools: input.tools,
      candidates: input.candidateModels,
      signal: input.signal,
      extraSecrets: secrets,
    });

    const redactList = [...secrets, reg.token];
    const cancelUrl = `${sidecarUrl}/cancel/${encodeURIComponent(input.jobId)}`;
    const onAbort = () => {
      void fetchImpl(cancelUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${sidecarToken}` },
      }).catch(() => {});
    };
    if (input.signal.aborted) {
      reg.revoke();
      return {
        ...emptyFailed(startedAt, "aborted"),
        status: "aborted",
      };
    }
    input.signal.addEventListener("abort", onAbort, { once: true });

    const chatlogRecent = readOwnChatlogSlice(opts.chatlogRootOf?.(), chatKey);
    const reqBody: PiWorkerExecRequest = {
      jobId: input.jobId,
      chatKey,
      chatDir,
      task: input.task,
      bridgeUrl: bridge.baseUrl,
      bridgeHostPort: bridge.hostPort,
      bridgeToken: reg.token,
      skills: [...skills],
      systemPromptPath,
      extensionPath,
      modelId: "worker",
      ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
      ...(chatlogRecent ? { chatlogRecent } : {}),
    };

    try {
      const res = await fetchImpl(`${sidecarUrl}/exec`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${sidecarToken}`,
        },
        body: JSON.stringify(reqBody),
        signal: input.signal,
      });
      if (!res.ok || !res.body) {
        return emptyFailed(startedAt, `sidecar_http_${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let finalResult: PiWorkerStreamEvent | undefined;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as PiWorkerStreamEvent;
            if (ev.type === "result" || ev.type === "error") {
              finalResult = ev;
            }
          } catch {
            // ignore malformed heartbeat line
          }
        }
      }
      buf += decoder.decode();
      if (buf.trim()) {
        try {
          const ev = JSON.parse(buf.trim()) as PiWorkerStreamEvent;
          if (ev.type === "result" || ev.type === "error") {
            finalResult = ev;
          }
        } catch {
          // ignore malformed trailing line
        }
      }

      const usage = reg.getUsage();
      if (input.onUsage) {
        for (const entry of usage) input.onUsage(entry);
      }

      if (!finalResult) {
        return { ...emptyFailed(startedAt, "sidecar_empty_stream"), usage };
      }
      if (finalResult.type === "error") {
        return {
          ...emptyFailed(startedAt, redactSecrets(finalResult.error, redactList)),
          usage,
        };
      }

      const data = finalResult.data;
      return {
        status: data.status,
        summary: redactSecrets(data.summary, redactList),
        rawText: redactSecrets(data.rawText, redactList),
        verifiedUrls: [],
        mediaPaths: [],
        filePaths: [],
        drawDeliveredPaths: [],
        ehFiles: [],
        ehPasswords: [],
        usage,
        ...(data.error ? { error: redactSecrets(data.error, redactList) } : {}),
        steps: data.steps,
        durationMs: Date.now() - startedAt,
        firstParagraphSent: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ...emptyFailed(startedAt, redactSecrets(msg, redactList)),
        status: input.signal.aborted ? "aborted" : "failed",
        usage: reg.getUsage(),
      };
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      reg.revoke();
    }
  };
}
