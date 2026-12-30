import { chatSandboxRoot } from "../channel/chat-sandbox.ts";
import { createOcrCache, type OcrCache, type OcrClassification } from "../media/ocr.ts";
import { resolveInlineImageRef } from "../qq/round-images.ts";

/** 进程级唯一 OCR 缓存单例：同时服务 OneBot 预热、Router 摘要、群聊/私聊 Speaker 内联与 look 工具。 */
export const ocrCache: OcrCache = createOcrCache({
  url: process.env.OCR_URL,
  token: process.env.OCR_TOKEN,
});

export function createFencedOcrLookup(deps: {
  readonly cache: OcrCache;
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly waitMs: number;
  readonly onDemand?: boolean;
}): (chatKey: string, ref: string, waitMsOverride?: number) => Promise<OcrClassification | undefined> {
  return async (chatKey: string, ref: string, waitMsOverride?: number) => {
    const chatRoot = deps.sandboxRoot ? chatSandboxRoot(deps.sandboxRoot, chatKey) : undefined;
    const real = resolveInlineImageRef(ref, deps.mediaRoot, chatRoot);
    if (!real) return undefined;
    return deps.cache.get(real, {
      waitMs: waitMsOverride ?? deps.waitMs,
      ...(deps.onDemand ? { onDemand: true } : {}),
    });
  };
}
