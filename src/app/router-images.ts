/**
 * Static inbound image preview loader for the stateless group Router.
 * Enforces strict `inbound/` sandbox fencing, blocks intermediate directory symlinks
 * and disguised GIFs, propagates `AbortSignal`, and fails open per image without
 * consuming valid preview slots.
 */
import { realpathSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import { readFileHead, sniffImageMagic } from "../media/image-ops.ts";
import { shrinkForInlineAsync } from "../media/shrink-image.ts";
import type { RoundImageBlock } from "../qq/round-images.ts";

export const ROUTER_IMAGE_MAX = 4;

const GIF_EXT_RE = /\.gif$/i;

export interface LoadRouterImageBlocksOptions {
  readonly chatRoot?: string;
  readonly maxImages?: number;
  readonly signal?: AbortSignal;
}

function isSafeInboundRef(ref: string): boolean {
  if (!ref.startsWith("inbound/") || ref.includes("\\") || ref.includes("\0")) return false;
  if (GIF_EXT_RE.test(ref)) return false;
  if (posix.normalize(ref) !== ref) return false;
  return !ref.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function isInsideInboundReal(root: string, realFile: string): boolean {
  try {
    const inboundReal = realpathSync(join(root, "inbound"));
    return realFile.startsWith(inboundReal + sep);
  } catch {
    return false;
  }
}

export async function loadRouterImageBlocks(
  refs: readonly string[],
  mediaRoot: string,
  options?: LoadRouterImageBlocksOptions,
): Promise<readonly RoundImageBlock[]> {
  const maxImages = options?.maxImages ?? ROUTER_IMAGE_MAX;
  const signal = options?.signal;
  if (maxImages <= 0 || signal?.aborted || refs.length === 0) return [];

  const chatRoot = options?.chatRoot ?? mediaRoot;
  const legacyMediaRoot = options?.chatRoot ? mediaRoot : undefined;
  const seen = new Set<string>();
  const blocks: RoundImageBlock[] = [];

  for (const ref of refs) {
    if (signal?.aborted) return [];
    if (blocks.length >= maxImages) break;
    if (seen.has(ref) || !isSafeInboundRef(ref)) continue;
    seen.add(ref);

    const resolved = resolveChatOrLegacyReadable({
      chatRoot,
      ...(legacyMediaRoot ? { legacyMediaRoot } : {}),
      relPath: ref,
    });
    if (!resolved.ok || !isInsideInboundReal(resolved.root, resolved.real)) continue;

    let isDisguisedOrInvalid = true;
    try {
      const magic = sniffImageMagic(readFileHead(resolved.real, 16));
      isDisguisedOrInvalid = !magic || magic.ext === "gif";
    } catch {
      isDisguisedOrInvalid = true;
    }
    if (isDisguisedOrInvalid) continue;

    try {
      const shrunk = await shrinkForInlineAsync({
        file: resolved.real,
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) return [];
      if (!shrunk.ok) continue;
      blocks.push({
        type: "image",
        data: shrunk.buffer.toString("base64"),
        mimeType: shrunk.mimeType,
      });
    } catch {
      // Single-image failure fails open and never consumes a valid slot.
    }
  }

  return blocks;
}
