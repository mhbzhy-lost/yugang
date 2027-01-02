/**
 * 统一全能 Worker 装配模块（从 src/app/runtime.ts 抽离，守住 runtime.ts LOC 棘轮）。
 * 模型候选链独立走 worker -> main，绝不修改 SUBAGENT_ROLE_FALLBACK_CHAIN.worker。
 */
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { buildOutboundFilePayloads } from "../subagents/eh/outbound-files.ts";
import { runWorkerTurn } from "../worker/runner.ts";
import type { ExecuteWorkerTurnInput, WorkerHostDeps } from "../worker/types.ts";
import { createProductionWorkerToolset, type ProductionWorkerToolsetDeps } from "./worker-wiring-tools.ts";

export interface WorkerCandidateModel {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ModelThinkingLevel;
}

export interface UnifiedWorkerModelSlots {
  readonly worker?: WorkerCandidateModel;
  readonly fallbacks?: readonly (WorkerCandidateModel | undefined)[];
  readonly main?: WorkerCandidateModel;
}

/** 从 FishModelConfig（providerId/modelId）或 ModelRef（provider/modelId|id）提取 Worker 候选模型。 */
export function pickWorkerCandidateModel(ref: unknown): WorkerCandidateModel | undefined {
  const r = ref as {
    providerId?: string; provider?: string; modelId?: string; id?: string;
    thinkingLevel?: ModelThinkingLevel; thinking?: string;
    ref?: { providerId?: string; provider?: string; modelId?: string; thinkingLevel?: ModelThinkingLevel; thinking?: string };
  } | undefined;
  const provider = r?.providerId ?? r?.provider ?? r?.ref?.providerId ?? r?.ref?.provider;
  const id = r?.modelId ?? r?.id ?? r?.ref?.modelId;
  const thinkingLevel = (r?.thinkingLevel ?? r?.thinking ?? r?.ref?.thinkingLevel ?? r?.ref?.thinking) as ModelThinkingLevel | undefined;
  return provider && id ? { provider, id, ...(thinkingLevel ? { thinkingLevel } : {}) } : undefined;
}

/**
 * 全能 Worker 候选链（去重保序）：
 * - 显式配置了 `fallbacks`（`models.fallbacks.worker`）时，严格走 `worker → fallbacks`（绝不混入 `main`）；
 * - 否则走 `worker → main`。
 */
export function resolveUnifiedWorkerCandidates(slots: UnifiedWorkerModelSlots): WorkerCandidateModel[] {
  const explicitFallbacks = (slots.fallbacks ?? []).filter((item): item is WorkerCandidateModel => item !== undefined);
  const ordered =
    explicitFallbacks.length > 0
      ? [slots.worker, ...explicitFallbacks]
      : [slots.worker, slots.main];
  const out: WorkerCandidateModel[] = [];
  const seen = new Set<string>();
  for (const item of ordered) {
    if (!item) continue;
    const key = `${item.provider}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export interface WorkerWiringInput {
  readonly models: Models;
  readonly systemTemplate: string;
  readonly ehGroups: ReadonlySet<string>;
  readonly aria2Configured: boolean;
  readonly mediaRoot?: string;
  readonly sandboxRoot?: string;
  readonly gifAutoCollectOf?: (chatKey: string) => boolean;
  readonly drawEnabledOf?: () => boolean;
  readonly screenshotAvailable?: boolean;
  readonly extraSecrets?: readonly string[];
  /** 按回合现解析的生产内核依赖（runtime 传 createRuntimeToolsetDeps(...)）；静态片段仅供单测覆盖。 */
  readonly toolsetDeps?: Partial<ProductionWorkerToolsetDeps> | ((input: ExecuteWorkerTurnInput) => Partial<ProductionWorkerToolsetDeps>);
  readonly resolveCandidates: (chatKey?: string) => readonly WorkerCandidateModel[];
  readonly buildToolset?: WorkerHostDeps["buildToolset"];
  readonly enqueueOutbox?: WorkerHostDeps["enqueueOutbox"];
  readonly renderMarkdownCard?: WorkerHostDeps["renderMarkdownCard"];
  readonly deliverEhFiles?: WorkerHostDeps["deliverEhFiles"];
  readonly onUsage?: WorkerHostDeps["onUsage"];
  readonly now?: WorkerHostDeps["now"];
  readonly log?: WorkerHostDeps["log"];
  /** 热读后端选择（legacy | pi-srt），每次 runTurn 调用现求值。 */
  readonly workerBackendOf?: () => "legacy" | "pi-srt";
  /** pi-srt 后端运行器（缺省 fail-closed 返回 worker_backend_unavailable）。 */
  readonly piSrtRunTurn?: WorkerHostDeps["runTurn"];
}

export function createWorkerHostDeps(wiring: WorkerWiringInput): WorkerHostDeps {
  const defaultBuildToolset: NonNullable<WorkerHostDeps["buildToolset"]> = ({
    input,
    policy,
    currentDate,
    drawScopeId,
    signal,
    deliverArtifact,
    sendMessage,
    deliveredMediaPaths,
    deliveredFilePaths,
  }) => {
    const built = createProductionWorkerToolset({
      input,
      policy,
      currentDate,
      drawScopeId,
      signal,
      deps: {
        mediaRoot: wiring.mediaRoot ?? "",
        sandboxUrl: process.env.SANDBOX_URL,
        ...(wiring.sandboxRoot ? { sandboxRoot: wiring.sandboxRoot } : {}),
        ...(wiring.extraSecrets ? { extraSecrets: wiring.extraSecrets } : {}),
        deliverArtifact,
        sendMessage,
        deliveredMediaPaths,
        deliveredFilePaths,
        ...(typeof wiring.toolsetDeps === "function" ? wiring.toolsetDeps(input) : (wiring.toolsetDeps ?? {})),
      },
    });
    return {
      tools: built.tools,
      verifiedUrls: built.verifiedUrls,
      mediaPaths: built.mediaPaths,
      filePaths: built.filePaths,
      drawDeliveredPaths: built.drawDeliveredPaths,
      ehFiles: built.ehFiles,
      ehPasswords: built.ehPasswords,
    };
  };

  const defaultDeliverEhFiles: NonNullable<WorkerHostDeps["deliverEhFiles"]> = async ({
    chatKey,
    files,
    enqueue,
  }) => {
    const payloads = buildOutboundFilePayloads(files, {
      keyPrefix: `worker-eh:${chatKey}`,
      at: Date.now(),
    });
    for (const payload of payloads) {
      await enqueue({ chatKey, kind: "file", ...payload } as never);
    }
    return [...files];
  };

  return {
    inFlightLocks: new Set<string>(),
    ehGroups: wiring.ehGroups,
    aria2Configured: wiring.aria2Configured,
    ...(wiring.mediaRoot ? { mediaRoot: wiring.mediaRoot } : {}),
    ...(wiring.sandboxRoot ? { sandboxRoot: wiring.sandboxRoot } : {}),
    ...(wiring.gifAutoCollectOf ? { gifAutoCollectOf: wiring.gifAutoCollectOf } : {}),
    ...(wiring.drawEnabledOf ? { drawEnabledOf: wiring.drawEnabledOf } : {}),
    ...(wiring.screenshotAvailable !== undefined ? { screenshotAvailable: wiring.screenshotAvailable } : {}),
    ...(wiring.extraSecrets ? { extraSecrets: wiring.extraSecrets } : {}),
    buildToolset: wiring.buildToolset ?? defaultBuildToolset,
    runTurn: (input) => {
      const backend = wiring.workerBackendOf?.() ?? "legacy";
      if (backend === "pi-srt") {
        if (wiring.piSrtRunTurn) return wiring.piSrtRunTurn(input);
        return Promise.resolve({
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
          error: "worker_backend_unavailable",
          steps: 0,
          durationMs: 0,
          firstParagraphSent: false,
        });
      }
      return runWorkerTurn(input);
    },
    models: wiring.models,
    resolveCandidates: wiring.resolveCandidates,
    systemTemplate: wiring.systemTemplate,
    ...(wiring.enqueueOutbox ? { enqueueOutbox: wiring.enqueueOutbox } : {}),
    ...(wiring.renderMarkdownCard ? { renderMarkdownCard: wiring.renderMarkdownCard } : {}),
    deliverEhFiles: wiring.deliverEhFiles ?? defaultDeliverEhFiles,
    ...(wiring.onUsage ? { onUsage: wiring.onUsage } : {}),
    ...(wiring.now ? { now: wiring.now } : {}),
    ...(wiring.log ? { log: wiring.log } : {}),
  };
}
