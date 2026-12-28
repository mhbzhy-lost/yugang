/**
 * 子代理模型候选链的小工具（零 I/O）：宿主 / 主鱼工具面把 models.json 解析出的 FishModelConfig 链
 * 压成运行器候选 `SubagentModelRef`（providerId / modelId 保序去重）。
 */
import type { FishModelConfig } from "../model/config.ts";
import type { SubagentModelRef } from "./types.ts";

/** `resolveSubagentModelChain(…, role)` 的 FishModelConfig 链 → 运行器候选（providerId / modelId 保序去重）。 */
export function subagentRefsOfChain(chain: readonly FishModelConfig[]): SubagentModelRef[] {
  const out: SubagentModelRef[] = [];
  const seen = new Set<string>();
  for (const cfg of chain) {
    const key = `${cfg.providerId}\0${cfg.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      provider: cfg.providerId,
      modelId: cfg.modelId,
      ...(cfg.thinkingLevel !== undefined ? { thinking: cfg.thinkingLevel } : {}),
    });
  }
  return out;
}
