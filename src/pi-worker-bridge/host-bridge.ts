/**
 * 宿主侧零凭据 SSE 模型中继与受控工具桥接（`PiWorkerHostBridge`）：
 * - 每任务一次性随机 Bearer token（`timingSafeEqual`），`revoke()` 后立即 401；
 * - `POST /v1/chat/completions`：把 OpenAI 格式请求转给 `models.streamSimple(...)`，
 *   支持 SSE 流式输出、`tool_calls`、多模态 `image_url`（data URI）；
 *   严守 `AGENTS.md §4`：执行过任意 `/rpc/:tool` 后禁止 failover；
 *   usage 只记在 per-job 数组，经 `getUsage()` 返回给 `WorkerRunResult.usage`（单一记账源）；
 * - `POST /rpc/:tool`：直接分发到已过策略过滤的 `WorkerRunInput.tools`（剔除沙盒五件套），
 *   不在桥接层重写第二套权限判断。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AssistantMessage, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { classifyFallbackError, type ModelCircuitBreaker } from "../model/fallback.ts";
import { redactSecrets } from "../lib/redact.ts";
import type { SubagentTool, SubagentUsageEntry } from "../subagents/types.ts";
import {
  SANDBOX_FIVE_TOOLS,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
} from "./protocol.ts";
import {
  convertOpenAiMessagesToPi,
  convertOpenAiToolsToPi,
  emitOpenAiCompletionFromMessage,
  sendJson,
  streamOpenAiCompletion,
  usageEntryFromMessage,
} from "./model-relay.ts";

export interface WorkerBridgeCandidateModel {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ModelThinkingLevel;
}

export interface BridgeJobRegistration {
  readonly jobId: string;
  readonly chatKey: string;
  readonly tools: readonly SubagentTool[];
  readonly candidates: readonly WorkerBridgeCandidateModel[];
  readonly signal: AbortSignal;
  readonly extraSecrets?: readonly string[];
}

export interface BridgeJobHandle {
  readonly token: string;
  readonly getUsage: () => SubagentUsageEntry[];
  readonly hasExecutedTool: () => boolean;
  readonly revoke: () => void;
}

export interface PiWorkerHostBridge {
  readonly baseUrl: string;
  readonly hostPort: string;
  readonly port: number;
  registerJob(reg: BridgeJobRegistration): BridgeJobHandle;
  close(): Promise<void>;
}

export interface StartPiWorkerHostBridgeOptions {
  readonly host?: string;
  readonly advertiseHost?: string;
  readonly port?: number;
  readonly models: Models;
  readonly modelCircuit?: ModelCircuitBreaker;
  readonly maxBodyBytes?: number;
}

interface ActiveJob {
  readonly reg: BridgeJobRegistration;
  readonly tokenBuf: Buffer;
  readonly toolMap: Map<string, SubagentTool>;
  readonly usage: SubagentUsageEntry[];
  readonly activeAborts: Set<AbortController>;
  lockedCandidate?: WorkerBridgeCandidateModel;
  stepCounter: number;
  executedTool: boolean;
  revoked: boolean;
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : undefined;
}

function safeErrorMessage(err: unknown, secrets?: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, secrets).slice(0, 400);
}

export async function startPiWorkerHostBridge(
  opts: StartPiWorkerHostBridgeOptions,
): Promise<PiWorkerHostBridge> {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const jobs = new Map<string, ActiveJob>();

  function authenticate(req: IncomingMessage): ActiveJob | undefined {
    const token = extractBearerToken(req);
    if (!token) return undefined;
    const provided = Buffer.from(token, "utf8");
    for (const job of jobs.values()) {
      if (job.revoked) continue;
      if (provided.length === job.tokenBuf.length && timingSafeEqual(provided, job.tokenBuf)) {
        return job;
      }
    }
    return undefined;
  }

  async function handleChatCompletions(
    job: ActiveJob,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const parsed = await readJsonBody(req, maxBodyBytes);
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch (err) {
      sendJson(res, 400, { error: { message: safeErrorMessage(err, job.reg.extraSecrets) } });
      return;
    }

    const stream = body.stream !== false;
    const modelName = typeof body.model === "string" && body.model.trim() ? body.model : "worker";
    const rawMessages = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
    const { systemPrompt, messages } = convertOpenAiMessagesToPi(rawMessages);
    const tools = convertOpenAiToolsToPi(body.tools);

    const allRefs = job.reg.candidates.map((c) => ({ provider: c.provider, modelId: c.id, candidate: c }));
    if (allRefs.length === 0) {
      sendJson(res, 502, { error: { message: "no_candidate_models" } });
      return;
    }

    // 工具执行后锁定首次已生效模型；禁止中途跨模型跳变
    const refs =
      job.executedTool && job.lockedCandidate
        ? allRefs.filter(
            (r) =>
              r.provider === job.lockedCandidate!.provider
              && r.modelId === job.lockedCandidate!.id,
          )
        : allRefs;
    const effectiveRefs = refs.length > 0 ? refs : allRefs.slice(0, 1);

    const selected = opts.modelCircuit
      ? opts.modelCircuit.selectCandidates(effectiveRefs)
      : effectiveRefs.map((ref) => ({
          candidate: ref,
          isFallback: false,
          isHalfOpenProbe: false,
          probeToken: undefined,
          releaseProbe: () => {},
        }));

    // 严守 AGENTS.md §4：执行过任意工具后禁止 failover（只尝试首选/已锁定候选）
    const attempts = job.executedTool ? selected.slice(0, 1) : selected;
    let lastError = "upstream_error";

    const reqAbort = new AbortController();
    job.activeAborts.add(reqAbort);
    const onClientClose = () => {
      if (!res.writableEnded) reqAbort.abort("client_disconnected");
    };
    res.once("close", onClientClose);
    const combinedSignal =
      typeof AbortSignal.any === "function"
        ? AbortSignal.any([job.reg.signal, reqAbort.signal])
        : job.reg.signal;

    try {
      for (const sel of attempts) {
        const cand = sel.candidate.candidate;
        const model = opts.models.getModel(cand.provider, cand.id);
        if (!model) {
          sel.releaseProbe();
          lastError = `model_missing:${cand.provider}/${cand.id}`;
          if (job.executedTool) break;
          continue;
        }

        const reasoning = cand.thinkingLevel === "off" ? undefined : cand.thinkingLevel;
        let headersSent = false;
        try {
          const eventStream = opts.models.streamSimple(
            model as never,
            { systemPrompt, messages, ...(tools ? { tools } : {}) } as never,
            {
              signal: combinedSignal,
              ...(reasoning !== undefined ? { reasoning } : {}),
              ...(typeof body.max_tokens === "number" && body.max_tokens > 0 ? { maxTokens: body.max_tokens } : {}),
            } as never,
          );
          const streamed = await streamOpenAiCompletion(res, stream, modelName, eventStream, () => {
            headersSent = true;
            if (!job.lockedCandidate) job.lockedCandidate = cand;
          });
          const resultMsg = streamed.msg;
          job.usage.push(usageEntryFromMessage(cand, resultMsg.usage));

          if (resultMsg.stopReason === "error") {
            const detail = safeErrorMessage(resultMsg.errorMessage ?? "upstream error", job.reg.extraSecrets);
            lastError = detail;
            const classification = classifyFallbackError(detail, undefined, { aborted: combinedSignal.aborted });
            opts.modelCircuit?.recordFailure(
              { provider: cand.provider, modelId: cand.id },
              classification,
              sel.probeToken ? { probeToken: sel.probeToken } : undefined,
            );
            sel.releaseProbe();
            if (headersSent) {
              if (!res.writableEnded) res.end();
              return;
            }
            if (job.executedTool || !classification.failover) break;
            continue;
          }

          opts.modelCircuit?.recordSuccess({ provider: cand.provider, modelId: cand.id });
          sel.releaseProbe();
          if (!job.lockedCandidate) job.lockedCandidate = cand;
          if (!streamed.headersSent) {
            emitOpenAiCompletionFromMessage(res, stream, modelName, resultMsg);
          }
          return;
        } catch (err) {
          const detail = safeErrorMessage(err, job.reg.extraSecrets);
          lastError = detail;
          const classification = classifyFallbackError(detail, undefined, { aborted: combinedSignal.aborted });
          opts.modelCircuit?.recordFailure(
            { provider: cand.provider, modelId: cand.id },
            classification,
            sel.probeToken ? { probeToken: sel.probeToken } : undefined,
          );
          sel.releaseProbe();
          if (headersSent) {
            if (!res.writableEnded) res.end();
            return;
          }
          if (job.executedTool || !classification.failover) break;
        }
      }
    } finally {
      res.removeListener("close", onClientClose);
      job.activeAborts.delete(reqAbort);
      for (const s of selected) s.releaseProbe();
    }

    if (!res.headersSent) {
      sendJson(res, 502, { error: { message: lastError } });
    } else if (!res.writableEnded) {
      res.end();
    }
  }

  async function handleRpc(
    job: ActiveJob,
    toolName: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (SANDBOX_FIVE_TOOLS.has(toolName)) {
      sendJson(res, 403, { ok: false, text: "tool_forbidden", isError: true, error: "tool_forbidden" } satisfies BridgeRpcResponse);
      return;
    }
    const tool = job.toolMap.get(toolName);
    if (!tool) {
      sendJson(res, 403, { ok: false, text: `tool_forbidden:${toolName}`, isError: true, error: "tool_forbidden" } satisfies BridgeRpcResponse);
      return;
    }
    let body: BridgeRpcRequest;
    try {
      const parsed = await readJsonBody(req, maxBodyBytes);
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as BridgeRpcRequest) : {};
    } catch (err) {
      sendJson(res, 400, { ok: false, text: safeErrorMessage(err, job.reg.extraSecrets), isError: true, error: "invalid_json" } satisfies BridgeRpcResponse);
      return;
    }

    job.executedTool = true;
    job.stepCounter += 1;
    try {
      const result = await tool.execute(
        body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {},
        { signal: job.reg.signal, step: job.stepCounter, supportsImage: true },
      );
      const response: BridgeRpcResponse = {
        ok: !result.isError,
        text: redactSecrets(result.text, job.reg.extraSecrets),
        ...(result.isError ? { isError: true } : {}),
        ...(result.stop ? { stop: true } : {}),
        ...(result.terminalSummary !== undefined
          ? { terminalSummary: redactSecrets(result.terminalSummary, job.reg.extraSecrets) }
          : {}),
        ...(result.verifiedUrls ? { verifiedUrls: [...result.verifiedUrls] } : {}),
        ...(result.mediaPaths ? { mediaPaths: [...result.mediaPaths] } : {}),
        ...(result.images ? { images: result.images.map((i) => ({ data: i.data, mimeType: i.mimeType })) } : {}),
      };
      sendJson(res, 200, response);
    } catch (err) {
      const msg = safeErrorMessage(err, job.reg.extraSecrets);
      sendJson(res, 200, { ok: false, text: msg, isError: true, error: msg } satisfies BridgeRpcResponse);
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const job = authenticate(req);
    if (!job) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const specs = [...job.toolMap.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      sendJson(res, 200, { tools: specs });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      void handleChatCompletions(job, req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: { message: safeErrorMessage(err, job.reg.extraSecrets) } });
      });
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/rpc/")) {
      let toolName: string;
      try {
        toolName = decodeURIComponent(url.pathname.slice("/rpc/".length));
      } catch {
        sendJson(res, 400, {
          ok: false,
          text: "invalid_tool_path",
          isError: true,
          error: "invalid_tool_path",
        } satisfies BridgeRpcResponse);
        return;
      }
      void handleRpc(job, toolName, req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, text: safeErrorMessage(err, job.reg.extraSecrets), isError: true, error: "internal_error" });
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  const bindHost = opts.host ?? "127.0.0.1";
  const bindPort = opts.port ?? 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : bindPort;
  const advertiseHost = opts.advertiseHost ?? (bindHost === "0.0.0.0" ? "fish.internal" : bindHost);
  const hostPort = `${advertiseHost}:${actualPort}`;
  const baseUrl = `http://${hostPort}`;

  return {
    baseUrl,
    hostPort,
    port: actualPort,
    registerJob(reg: BridgeJobRegistration): BridgeJobHandle {
      const token = randomBytes(32).toString("hex");
      const toolMap = new Map<string, SubagentTool>();
      for (const tool of reg.tools) {
        if (SANDBOX_FIVE_TOOLS.has(tool.name)) continue;
        toolMap.set(tool.name, tool);
      }
      const active: ActiveJob = {
        reg,
        tokenBuf: Buffer.from(token, "utf8"),
        toolMap,
        usage: [],
        activeAborts: new Set<AbortController>(),
        stepCounter: 0,
        executedTool: false,
        revoked: false,
      };
      jobs.set(reg.jobId, active);
      return {
        token,
        getUsage: () => [...active.usage],
        hasExecutedTool: () => active.executedTool,
        revoke: () => {
          active.revoked = true;
          for (const ctrl of active.activeAborts) ctrl.abort("job_revoked");
          active.activeAborts.clear();
          jobs.delete(reg.jobId);
        },
      };
    },
    close(): Promise<void> {
      for (const job of jobs.values()) job.revoked = true;
      jobs.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
