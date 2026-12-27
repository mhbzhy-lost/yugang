import type { FishModelConfig, ResolvedGroupModels } from "./config.ts";
import type { SubagentModelRef } from "../subagents/types.ts";

/**
 * 群聊 Speaker 候选链（models.speaker 可选角色）：该会话生效的 speaker + fallbacks.speaker，
 * 再接 main + fallbacks.main，保序去重；未配 speaker（与 main 同一对象）时经去重自然只剩 main 链。
 */
export function resolveSpeakerModelChain(resolved: ResolvedGroupModels): readonly FishModelConfig[] {
  const chain = [resolved.speaker, ...resolved.fallbacks.speaker, resolved.main, ...resolved.fallbacks.main];
  const seen = new Set<string>();
  return chain.filter((cfg) => {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 同上，映射为子代理调用所需的 `{ provider, modelId }` 引用。 */
export function speakerCandidatesOf(resolved: ResolvedGroupModels): readonly SubagentModelRef[] {
  return resolveSpeakerModelChain(resolved).map(({ providerId, modelId }) => ({ provider: providerId, modelId }));
}
