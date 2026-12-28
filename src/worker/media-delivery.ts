/**
 * Direct host delivery for Worker-produced sandbox media (charts, QQ screenshots, etc.),
 * replacing group `say_media` so Speaker stays purely social.
 */
import { existsSync, lstatSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DEFAULT_LIMITS, validateOutbound, type EgressLimits } from "../egress/policy.ts";
import { inMemeInbox, type OutboundPayload } from "../tools/say-shared.ts";

export interface DeliverWorkerProducedMediaInput {
  readonly chatKey: string;
  readonly sandboxDir: string;
  readonly mediaRoot: string;
  readonly mediaPaths: readonly string[];
  readonly drawDeliveredPaths?: ReadonlySet<string>;
  readonly secrets?: readonly string[];
  readonly limits?: Partial<EgressLimits>;
  readonly enqueue: (payload: OutboundPayload) => Promise<void> | void;
  readonly now?: () => number;
}

export interface DeliverWorkerProducedMediaResult {
  readonly delivered: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

function isSafeRelativeFile(baseDir: string, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/") || normalized.includes("..")) return false;
  const root = resolve(baseDir);
  const full = resolve(root, normalized);
  if (!full.startsWith(root + sep)) return false;
  if (!existsSync(full)) return false;
  try {
    const st = lstatSync(full);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function deliverWorkerProducedMedia(
  input: DeliverWorkerProducedMediaInput,
): Promise<DeliverWorkerProducedMediaResult> {
  const delivered: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const seen = new Set<string>();
  const now = input.now ?? Date.now;
  const limits: EgressLimits = { ...DEFAULT_LIMITS, ...input.limits, mediaRoot: input.sandboxDir };

  for (const raw of input.mediaPaths) {
    const rel = raw.replace(/\\/g, "/").trim();
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);

    if (input.drawDeliveredPaths?.has(rel)) {
      skipped.push({ path: rel, reason: "already_delivered_by_draw" });
      continue;
    }
    if (inMemeInbox(input.mediaRoot, rel) || rel.startsWith("meme-inbox/") || rel.includes("/meme-inbox/")) {
      skipped.push({ path: rel, reason: "meme_inbox_forbidden" });
      continue;
    }
    if (!isSafeRelativeFile(input.sandboxDir, rel)) {
      skipped.push({ path: rel, reason: "invalid_or_missing_path" });
      continue;
    }
    const ts = now();
    const rej = validateOutbound(
      { messages: [], media: rel },
      { limits, now: ts, recent: [], secrets: input.secrets ?? [] },
    );
    if (rej) {
      skipped.push({ path: rel, reason: rej.code });
      continue;
    }
    const key = `worker-media:${input.chatKey}:${ts}:${delivered.length}`;
    await input.enqueue({ items: [], media: rel, quote: false, key, at: ts });
    delivered.push(rel);
  }

  return { delivered, skipped };
}
