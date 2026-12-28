import { renderPromptMessage } from "../prompt/index.ts";
/**
 * 统一全能 Worker 执行宿主（主鱼 dispatch 与人类 /do 共享）：
 * - 单飞锁支持 lockAcquired 令牌（调用方入口同步抢锁后透传 true，绝不自锁；此时锁的唯一所有权归外层调用方，
 *   本函数的 finally 与看门狗都绝不释放它，看门狗只 abort() 驱动外层走自己的 finally）；
 * - 锁归属 token：每次成功抢锁登记一个 symbol，带 token 的释放只在自己仍持有该锁时生效，绝不误删后继轮次的锁；
 * - abort 看门狗超时 abort() 驱动收口（自锁场景同时释锁），防挂死永久锁死；
 * - direct 模式直发首段 / Markdown 卡片 / 纯文本 / EH 加密 zip（绝不传 recordTranscript: true）；
 * - inject 模式返回 <untrusted_subagent_result> + verifiedUrls + mediaPaths + drawDeliveredPaths。
 */
import { localDay } from "../records/usage.ts";
import { sanitizeSubagentSummary } from "../external/sanitize.ts";
import { extractLinks } from "../egress/seen-links.ts";
import { filterUnverifiedUrls } from "./url-filter.ts";
import { resolveWorkerPolicy } from "./policy.ts";
import type { ExecuteWorkerTurnInput, ExecuteWorkerTurnResult, WorkerHostDeps } from "./types.ts";

const DEFAULT_ABORT_TIMEOUT_MS = 10 * 60_000;

/** 每个锁集合内 chatKey → 归属 token（WeakMap 不改变 `Set<string>` 类型签名，锁集合销毁即回收）。 */
const lockOwners = new WeakMap<Set<string>, Map<string, symbol>>();

/** 抢锁成功返回归属 token，撞锁返回 undefined。 */
export function acquireWorkerLock(chatKey: string, inFlight: Set<string>): symbol | undefined {
  if (inFlight.has(chatKey)) return undefined;
  const token = Symbol(chatKey);
  inFlight.add(chatKey);
  let owners = lockOwners.get(inFlight);
  if (!owners) {
    owners = new Map();
    lockOwners.set(inFlight, owners);
  }
  owners.set(chatKey, token);
  return token;
}

export function tryAcquireWorkerLock(chatKey: string, inFlight: Set<string>): boolean {
  return acquireWorkerLock(chatKey, inFlight) !== undefined;
}

/**
 * 释放锁。传 `owner` 时做归属校验：只有当前持有者 token 一致才释放（已被后继轮次重抢时静默 no-op）。
 */
export function releaseWorkerLock(chatKey: string, inFlight: Set<string>, owner?: symbol): void {
  if (owner !== undefined) {
    const owners = lockOwners.get(inFlight);
    if (!owners || owners.get(chatKey) !== owner) return;
  }
  inFlight.delete(chatKey);
  lockOwners.get(inFlight)?.delete(chatKey);
}

function emptyResult(
  status: ExecuteWorkerTurnResult["status"],
  startedAt: number,
  error?: string,
): ExecuteWorkerTurnResult {
  return {
    status,
    summary: "",
    rawText: "",
    verifiedUrls: [],
    mediaPaths: [],
    filePaths: [],
    deliveredFilePaths: [],
    drawDeliveredPaths: [],
    ehFiles: [],
    ehPasswords: [],
    usage: [],
    ...(error ? { error } : {}),
    steps: 0,
    durationMs: Date.now() - startedAt,
  };
}

export async function executeWorkerTurn(
  input: ExecuteWorkerTurnInput,
  deps: WorkerHostDeps,
): Promise<ExecuteWorkerTurnResult> {
  const startedAt = Date.now();
  const policy = resolveWorkerPolicy({
    kind: input.kind,
    groupId: input.groupId,
    isMaster: input.isMaster,
    isFriendPrivate: input.isFriendPrivate,
    ehGroups: deps.ehGroups,
    aria2Configured: deps.aria2Configured,
    roundMediaRefs: input.roundMediaRefs,
    gifAutoCollect: input.gifAutoCollect ?? deps.gifAutoCollectOf?.(input.chatKey),
    drawEnabled: input.drawEnabled ?? deps.drawEnabledOf?.(),
    screenshotAvailable: input.screenshotAvailable ?? deps.screenshotAvailable,
  });
  if (!policy) {
    return emptyResult("denied", startedAt, "worker_denied");
  }

  // lockAcquired: true 时锁归外层调用方，本函数（含 finally 与看门狗）绝不释放
  let ownToken: symbol | undefined;
  if (input.lockAcquired !== true) {
    ownToken = acquireWorkerLock(input.chatKey, deps.inFlightLocks);
    if (!ownToken) {
      return emptyResult("busy", startedAt, "worker_busy");
    }
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(input.signal?.reason ?? "aborted");
  if (input.signal) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeoutMs = input.abortTimeoutMs ?? DEFAULT_ABORT_TIMEOUT_MS;
  const watchdog = setTimeout(() => {
    controller.abort("timeout");
    if (ownToken) releaseWorkerLock(input.chatKey, deps.inFlightLocks, ownToken);
  }, timeoutMs);
  watchdog.unref?.();

  try {
    const currentDate = input.currentDate ?? localDay((deps.now ?? (() => new Date()))().getTime());
    const loadedGuides = new Set<string>();
    const built = deps.buildToolset
      ? await deps.buildToolset({
          input,
          policy,
          currentDate,
          drawScopeId: input.drawScopeId,
          signal: controller.signal,
          loadedGuides,
        })
      : {
          tools: [],
          verifiedUrls: new Set<string>(),
          mediaPaths: new Set<string>(),
          filePaths: new Set<string>(),
          drawDeliveredPaths: new Set<string>(),
          ehFiles: [] as string[],
          ehPasswords: {} as Record<string, string>,
        };

    const runRes = await deps.runTurn({
      conversationId: input.conversationId,
      jobId: input.jobId,
      task: input.task,
      policy,
      deliveryMode: input.deliveryMode,
      currentDate,
      signal: controller.signal,
      tools: built.tools,
      systemPrompt: deps.systemTemplate,
      models: deps.models,
      candidateModels: deps.resolveCandidates(input.chatKey),
      extraSecrets: deps.extraSecrets,
      onFirstParagraph: input.onFirstParagraph,
      onUsage: deps.onUsage ? (entry) => deps.onUsage?.(entry, input.chatKey) : undefined,
      log: deps.log,
    });

    const verifiedUrls = [...new Set([...built.verifiedUrls, ...runRes.verifiedUrls])];
    const mediaPaths = [...new Set([...built.mediaPaths, ...runRes.mediaPaths])];
    const filePaths = [...new Set([...built.filePaths, ...runRes.filePaths])];
    const drawDeliveredPaths = [...new Set([...built.drawDeliveredPaths, ...runRes.drawDeliveredPaths])];
    const ehFiles = built.ehFiles.length > 0 ? [...built.ehFiles] : [...runRes.ehFiles];
    const ehPasswordsObj = Object.keys(built.ehPasswords).length > 0 ? built.ehPasswords : {};
    const deliveredFilePaths: string[] = [];

    if (ehFiles.length > 0 && deps.deliverEhFiles && deps.enqueueOutbox) {
      const sent = await deps.deliverEhFiles({
        chatKey: input.chatKey,
        files: ehFiles,
        passwords: ehPasswordsObj,
        enqueue: async (item) => {
          await deps.enqueueOutbox?.(item);
        },
      });
      deliveredFilePaths.push(...sent);
    }

    if (input.deliveryMode === "direct" && deps.enqueueOutbox) {
      if (runRes.status === "ok" && runRes.rawText.trim()) {
        const allowedUrls = new Set<string>([
          ...verifiedUrls,
          ...extractLinks(input.task),
        ]);
        const safeText = filterUnverifiedUrls(runRes.rawText, allowedUrls);
        const cardRef = deps.renderMarkdownCard
          ? await deps.renderMarkdownCard(safeText, input.chatKey).catch(() => undefined)
          : undefined;
        if (cardRef) {
          await deps.enqueueOutbox({
            chatKey: input.chatKey,
            kind: "image",
            mediaRef: cardRef,
          } as never);
        } else {
          await deps.enqueueOutbox({
            chatKey: input.chatKey,
            kind: "text",
            text: safeText,
          } as never);
        }
      } else if (runRes.status !== "ok" && runRes.error) {
        await deps.enqueueOutbox({
          chatKey: input.chatKey,
          kind: "text",
          text: renderPromptMessage(undefined, "worker_task_failed", { error: runRes.error }),
        } as never);
      }
    }

    const summary =
      input.deliveryMode === "inject" && runRes.summary
        ? sanitizeSubagentSummary(runRes.summary, { secrets: deps.extraSecrets })
        : runRes.summary;

    deps.log?.(
      `${input.jobId} ${runRes.status} steps=${runRes.steps} ms=${runRes.durationMs} tools=${built.tools.length} urls=${verifiedUrls.length}${runRes.error ? ` err=${runRes.error}` : ""}`,
    );
    return {
      status: runRes.status,
      summary,
      rawText: runRes.rawText,
      verifiedUrls,
      mediaPaths,
      filePaths,
      deliveredFilePaths,
      drawDeliveredPaths,
      ehFiles,
      ehPasswords: Object.keys(ehPasswordsObj).length > 0 ? [ehPasswordsObj] : [],
      usage: runRes.usage,
      ...(runRes.error ? { error: runRes.error } : {}),
      steps: runRes.steps,
      durationMs: runRes.durationMs,
      ...(runRes.ttftMs !== undefined ? { ttftMs: runRes.ttftMs } : {}),
    };
  } finally {
    clearTimeout(watchdog);
    if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
    if (ownToken) releaseWorkerLock(input.chatKey, deps.inFlightLocks, ownToken);
  }
}
