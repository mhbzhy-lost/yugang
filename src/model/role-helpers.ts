import type { FallbackModelRole } from "./config-schema.ts";
import type { FishModelConfig, ResolvedGroupModels, SubagentModelRole } from "./config.ts";
import type { SubagentModelRef } from "../subagents/types.ts";

type FallbackHopRole = FallbackModelRole;

const fallbackHops = (...hops: FallbackHopRole[]): readonly FallbackHopRole[] => Object.freeze(hops);

export const SUBAGENT_ROLE_FALLBACK_CHAIN: Readonly<Record<SubagentModelRole, readonly FallbackHopRole[]>> = Object.freeze({
  worker: fallbackHops("main"),
  news: fallbackHops("main"),
  drawer: fallbackHops("main"),
  research: fallbackHops("browser", "worker", "main"),
  eh: fallbackHops("worker", "main"),
  sandbox: fallbackHops("worker", "main"),
  repo: fallbackHops("worker", "main"),
  coding: fallbackHops("main"),
});

export function resolveSubagentModelChain(resolved: ResolvedGroupModels, role: SubagentModelRole): readonly FishModelConfig[] {
  const out: FishModelConfig[] = [];
  const seen = new Set<string>();
  const push = (cfg: FishModelConfig): void => {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cfg);
  };
  for (const hop of [role, ...SUBAGENT_ROLE_FALLBACK_CHAIN[role]] as const) {
    const own = resolved[hop];
    if (own === undefined) continue;
    if (hop !== "main" && own === resolved.main) continue;
    push(own);
    for (const cfg of resolved.fallbacks?.[hop] ?? []) push(cfg);
  }
  return out;
}

/** 群聊薄 Router 候选链：router + fallbacks.router → main + fallbacks.main，保序去重。 */
export function resolveRouterModelChain(resolved: ResolvedGroupModels): readonly FishModelConfig[] {
  const chain = [resolved.router, ...(resolved.fallbacks?.router ?? []), resolved.main, ...(resolved.fallbacks?.main ?? [])];
  const seen = new Set<string>();
  return chain.filter((cfg): cfg is FishModelConfig => {
    if (!cfg) return false;
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function routerCandidatesOf(resolved: ResolvedGroupModels): readonly SubagentModelRef[] {
  return resolveRouterModelChain(resolved).map(({ providerId, modelId, thinkingLevel }) => ({
    provider: providerId,
    modelId,
    ...(thinkingLevel !== undefined ? { thinking: thinkingLevel } : {}),
  }));
}
