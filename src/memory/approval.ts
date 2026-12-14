/**
 * 公共批准的前置步（AI 脱敏）：私聊 `/记忆 同意 <id> 公共` 在 applyPatch 之前，把待审
 * patch 的文本字段（facts/lore/cards 的 text；subject/keys/结构不动）交给便宜模型按
 * prompt/memory-publicize.md 改写——去掉指向来源群的身份信息，让表述在该人格任何会话
 * 都成立。失败 fail closed；日志只带 selector 与结果状态，不打印内容。
 */
import type { Fish, ModelRef } from "../harness.ts";
import type { FishModels } from "../model/models.ts";
import { buildCandidateChain, runWithModelFallback, type ModelCircuitBreaker } from "../model/fallback.ts";
import {
  findPendingSelection,
  fingerprintPatch,
  publicizePatch,
  type MemoryApprovalPreparation,
} from "./index.ts";

export interface MemoryPublicizerDeps {
  getFish: () => Pick<Fish, "pendingMemories" | "prompts">;
  models: Pick<FishModels, "getModel" | "streamSimple">;
  mainModel: ModelRef;
  mainFallbacks?: readonly ModelRef[];
  circuit?: ModelCircuitBreaker;
}

export function createMemoryPublicizer(deps: MemoryPublicizerDeps) {
  const { getFish, models, mainModel } = deps;

  return async function publicizePendingForApproval(
    selector: string,
  ): Promise<{ status: "ok"; preparation: MemoryApprovalPreparation } | { status: "missing" | "failed" }> {
    const fish = getFish();
    const views = await fish.pendingMemories();
    const found = views
      .flatMap((view) => view.entries.map((entry) => ({ persona: view.persona, entry })))
      .map((item) => ({ ...item, selection: findPendingSelection([item.entry], selector) }))
      .find((item) => item.selection !== undefined);
    if (!found?.selection) return { status: "missing" };
    const original = found.selection.patch;
    const candidates = buildCandidateChain(mainModel, deps.mainFallbacks ?? []);
    const result = await publicizePatch(original, {
      template: fish.prompts.memoryPublicize,
      complete: async (prompt, signal) => {
        const { value } = await runWithModelFallback(
          { role: "main", candidates, circuit: deps.circuit, signal, label: "memory-publicize" },
          async (ref) => {
            const model = models.getModel(ref.provider, ref.modelId);
            if (!model) throw new Error(`model_not_found:${ref.provider}/${ref.modelId}`);
            const message = await models.streamSimple(
              model,
              { messages: [{ role: "user", content: prompt }] },
              signal ? { signal } : undefined,
            ).result();
            if (message.stopReason === "error" || message.stopReason === "aborted") {
              const detail = message.errorMessage ? `: ${message.errorMessage}` : "";
              const err = new Error(`memory_publicize_${message.stopReason}${detail}`);
              if (message.stopReason === "aborted") err.name = "AbortError";
              throw err;
            }
            return message.content
              .filter((block): block is { type: "text"; text: string } => block.type === "text")
              .map((block) => block.text)
              .join("\n");
          },
        );
        return value;
      },
    });
    if (result.status === "failed") {
      console.log(`[鱼缸] 记忆公共化脱敏 ${selector} failed ${result.reason}`);
      return { status: "failed" };
    }
    console.log(`[鱼缸] 记忆公共化脱敏 ${selector} ok`);
    return {
      status: "ok",
      preparation: {
        selector,
        expectedFingerprint: fingerprintPatch(original),
        approvedPatch: result.patch,
      },
    };
  };
}
