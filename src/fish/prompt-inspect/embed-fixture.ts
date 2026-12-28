/**
 * prompt 审查专用的确定性 embedder：任何文本一律返回同一单位向量。
 *
 * 纯向量召回（src/memory/recall.ts）在缺 embedder 时 fail-open 返回 undefined，审查视图
 * 需要可观测且可复现的命中，故在 openFish 注入此桩并配合 awaitWarm 等待预热完成。
 */
import type { EmbeddingClient } from "../../slang/embed.ts";

const DIMENSIONS = 8;
const UNIT = 1 / Math.sqrt(DIMENSIONS);

export function createInspectEmbedder(): EmbeddingClient {
  return {
    modelId: "inspect-deterministic",
    dimensions: DIMENSIONS,
    async embedTexts(texts: readonly string[]): Promise<Float32Array[]> {
      return texts.map(() => new Float32Array(DIMENSIONS).fill(UNIT));
    },
    async probe(): Promise<{ ok: true; dimensions: number; latencyMs: number }> {
      return { ok: true, dimensions: DIMENSIONS, latencyMs: 0 };
    },
  };
}
