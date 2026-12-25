import {
  LOOK_MODERATED_REPLY,
  LOOK_UNSTABLE_REPLY,
  RECALL_NOT_FOUND_REPLY,
  RECALL_NO_ARCHIVE_REPLY,
  type RecallRequestInput,
  formatLookNotFoundReply,
  formatLookNotImageReply,
  renderUntrustedChatHistory,
  sanitizeLookDescription,
  validateLookRequest,
  validateRecallRequest,
} from "../domain/recall_look_watch_policy.ts";

const LOOK_INLINE_MAX_BYTES = 4 * 1024 * 1024;

export interface ArchiveMessageRecord {
  readonly id: string;
  readonly sessionKey: string;
  readonly sender: string;
  readonly text: string;
  readonly timestampMs: number;
  readonly recalled?: boolean;
  readonly isCommandInbound?: boolean;
  readonly isMechanicalOutbound?: boolean;
}

export interface RecallArchivePort {
  search(query: {
    baseSessionKey: string;
    query?: string;
    sender?: string;
    aroundMessageId?: string;
    days: number;
    limit: number;
    maxScanBytes: number;
  }): Promise<readonly ArchiveMessageRecord[]>;
}

export interface LookSwitchStorePort {
  getEnabled(): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<void>;
}

export interface SandboxImageReadResult {
  readonly bytes: Uint8Array;
  readonly mime?: string;
}

export interface RoundRecallLookState {
  recallCalls: number;
  lookCalls: number;
  lookBlocks: number;
}

export function createRoundRecallLookState(): RoundRecallLookState {
  return { recallCalls: 0, lookCalls: 0, lookBlocks: 0 };
}

export interface RecallLookRunnerDeps {
  readonly archive?: RecallArchivePort;
  readonly lookSwitch: LookSwitchStorePort;
  readonly readSandboxImage?: (relPath: string) => Promise<SandboxImageReadResult | null>;
  readonly describeImage?: (req: {
    relPath: string;
    bytes: Uint8Array;
    mime: string;
  }) => Promise<string>;
}

export interface RecallToolOutcome {
  readonly ok: boolean;
  readonly content: string;
  readonly injectIntoLinkWhitelist: false;
  readonly reason?: string;
}

export interface LookToolOutcome {
  readonly ok: boolean;
  readonly content: string;
  readonly mode?: "view" | "metadata";
  readonly mime?: string;
  readonly sizeBytes?: number;
  readonly reason?: string;
}

function toBaseSessionKey(sessionKey: string): string {
  const idx = sessionKey.indexOf("#");
  return idx === -1 ? sessionKey : sessionKey.slice(0, idx);
}

function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 8) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isModerationError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("moderation") ||
    msg.includes("content_policy") ||
    msg.includes("content filter") ||
    msg.includes("safety") ||
    msg.includes("审核") ||
    msg.includes("违规")
  );
}

export class RecallLookRunner {
  constructor(private readonly deps: RecallLookRunnerDeps) {}

  async runRecallMessages(
    sessionKey: string,
    input: RecallRequestInput,
    state: RoundRecallLookState,
  ): Promise<RecallToolOutcome> {
    const check = validateRecallRequest(input, state.recallCalls);
    if (!check.ok) {
      return {
        ok: false,
        content: check.error,
        injectIntoLinkWhitelist: false,
        reason: check.reason,
      };
    }
    if (!this.deps.archive) {
      return {
        ok: false,
        content: RECALL_NO_ARCHIVE_REPLY,
        injectIntoLinkWhitelist: false,
        reason: "no_archive",
      };
    }

    state.recallCalls += 1;
    const baseSessionKey = toBaseSessionKey(sessionKey);
    const records = await this.deps.archive.search({
      baseSessionKey,
      days: check.days,
      limit: check.limit,
      maxScanBytes: check.maxScanBytes,
      ...(check.query !== undefined ? { query: check.query } : {}),
      ...(check.sender !== undefined ? { sender: check.sender } : {}),
      ...(check.around_message_id !== undefined
        ? { aroundMessageId: check.around_message_id }
        : {}),
    });

    const visible = records.filter(
      (r) =>
        toBaseSessionKey(r.sessionKey) === baseSessionKey &&
        !r.recalled &&
        !r.isCommandInbound &&
        !r.isMechanicalOutbound,
    );
    if (visible.length === 0) {
      return {
        ok: false,
        content: RECALL_NOT_FOUND_REPLY,
        injectIntoLinkWhitelist: false,
        reason: "not_found",
      };
    }

    const lines = visible.slice(0, check.limit).map((r) => `[m:${r.id}] ${r.sender}: ${r.text}`);
    return {
      ok: true,
      content: renderUntrustedChatHistory(lines),
      injectIntoLinkWhitelist: false,
    };
  }

  async handleLookSwitchCommand(input: {
    text: string;
    isMaster: boolean;
  }): Promise<{ handled: boolean; reply?: string; enabled?: boolean }> {
    const trimmed = input.text.trim();
    if (trimmed !== "/开看图" && trimmed !== "/关看图") {
      return { handled: false };
    }
    if (!input.isMaster) return { handled: true };
    const enabled = trimmed === "/开看图";
    await this.deps.lookSwitch.setEnabled(enabled);
    return {
      handled: true,
      enabled,
      reply: enabled ? "看图功能已开启" : "看图功能已关闭",
    };
  }

  async runLook(
    input: {
      readonly ref: string;
      readonly mode?: "view" | "metadata";
      readonly blockCount?: number;
      readonly inlineBytes?: number;
      readonly isMasterImportRound?: boolean;
      readonly importManifestCount?: number;
    },
    state: RoundRecallLookState,
  ): Promise<LookToolOutcome> {
    const lookEnabled = await this.deps.lookSwitch.getEnabled();
    const check = validateLookRequest(input, lookEnabled, state.lookCalls, state.lookBlocks);
    if (!check.ok) {
      return { ok: false, content: check.error, reason: check.reason };
    }

    const image = this.deps.readSandboxImage
      ? await this.deps.readSandboxImage(check.relPath)
      : null;
    if (!image) {
      return {
        ok: false,
        content: formatLookNotFoundReply(input.ref),
        reason: "not_found",
      };
    }

    const mime = sniffImageMime(image.bytes);
    if (!mime) {
      return {
        ok: false,
        content: formatLookNotImageReply(input.ref),
        reason: "not_image",
      };
    }

    if (check.mode === "metadata") {
      return {
        ok: true,
        mode: "metadata",
        mime,
        sizeBytes: image.bytes.byteLength,
        content: `图片元信息：${check.relPath}（${mime}，${image.bytes.byteLength} 字节）`,
      };
    }

    if (image.bytes.byteLength > LOOK_INLINE_MAX_BYTES) {
      return {
        ok: false,
        content: `图片体积超出 4 MiB 内联上限：${check.relPath}`,
        reason: "inline_too_large",
      };
    }

    const addBlocks = Math.max(1, input.blockCount ?? 1);
    state.lookCalls += 1;
    state.lookBlocks += addBlocks;

    if (!this.deps.describeImage) {
      return {
        ok: true,
        mode: "view",
        mime,
        sizeBytes: image.bytes.byteLength,
        content: `已读取图片：${check.relPath}（${mime}，${image.bytes.byteLength} 字节）`,
      };
    }

    try {
      const rawDesc = await this.deps.describeImage({
        relPath: check.relPath,
        bytes: image.bytes,
        mime,
      });
      return {
        ok: true,
        mode: "view",
        mime,
        sizeBytes: image.bytes.byteLength,
        content: sanitizeLookDescription(rawDesc),
      };
    } catch (err) {
      if (isModerationError(err)) {
        return {
          ok: false,
          mode: "view",
          content: LOOK_MODERATED_REPLY,
          reason: "moderated",
        };
      }
      return {
        ok: false,
        mode: "view",
        content: LOOK_UNSTABLE_REPLY,
        reason: "service_unstable",
      };
    }
  }
}
