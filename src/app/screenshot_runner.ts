import type { Clock, Logger } from "../domain/ports.ts";
import type { RendererClientPort } from "../domain/ports_ext.ts";
import {
  SCREENSHOT_ARTIFACT_RE,
  SCREENSHOT_COMMAND_MESSAGES,
  SCREENSHOT_RENDERER_ERROR_CODES,
  SCREENSHOT_RETENTION_DAYS,
  SCREENSHOT_TOOL_MESSAGES,
  type ScreenshotPolicyConfig,
  type ScreenshotTheme,
  evaluateScreenshotCommand,
  evaluateScreenshotTool,
  parseScreenshotCommand,
} from "../domain/screenshot_policy.ts";
import { parseSessionKey } from "../domain/session_key.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";

const RETENTION_MS = SCREENSHOT_RETENTION_DAYS * 86_400_000;

export interface ScreenshotMessageItem {
  id: string;
  sender: string;
  text: string;
  timestampMs: number;
}

export interface ScreenshotMessageSourcePort {
  collectMessages(req: {
    groupId: string;
    count: number;
    anchorId?: string;
    excludeMessageId?: string;
  }): Promise<readonly ScreenshotMessageItem[]>;
}

export interface ScreenshotArtifactPort {
  savePng(groupId: string, png: Uint8Array, createdAtMs: number): Promise<string>;
  listArtifacts?(): Promise<readonly { name: string; mtimeMs: number }[]>;
  deleteArtifact?(name: string): Promise<void>;
}

export interface ScreenshotRunnerDeps {
  readonly renderer: RendererClientPort;
  readonly messages: ScreenshotMessageSourcePort;
  readonly artifacts: ScreenshotArtifactPort;
  readonly outbox: OutboxDispatcher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly getConfig: () => ScreenshotPolicyConfig;
  readonly getAllowedGroups?: () => ReadonlySet<string> | undefined;
  readonly isShuttingDown?: () => boolean;
}

export interface ScreenshotCommandRequest {
  sessionKey: string;
  triggerMessageId: string;
  rawText: string;
  isMaster: boolean;
  replyAnchorId?: string;
  signal?: AbortSignal;
}

export interface ScreenshotCommandResult {
  handled: boolean;
  ok: boolean;
  aborted?: boolean;
  truncated?: boolean;
  ref?: string;
  code?: string;
  reply?: string;
}

export interface ScreenshotToolRequest {
  sessionKey: string;
  isMaster: boolean;
  requestedCount?: number;
  theme?: ScreenshotTheme;
  anchorMessageId?: string;
  windowIds: ReadonlySet<string>;
  recentIds: ReadonlySet<string>;
  recalledIds: ReadonlySet<string>;
  signal?: AbortSignal;
}

export interface ScreenshotToolResult {
  ok: boolean;
  aborted?: boolean;
  truncated?: boolean;
  ref?: string;
  code?: string;
  reply: string;
  notice?: string;
}

function isAbortSignal(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code)
      : "";
  return code === "screenshot_renderer_aborted";
}

const ALLOWED_RENDERER_CODES = new Set<string>(SCREENSHOT_RENDERER_ERROR_CODES);

function extractRendererErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") {
      const trimmed = code.trim();
      if (ALLOWED_RENDERER_CODES.has(trimmed)) return trimmed;
    }
  }
  return "screenshot_renderer_failed";
}

function extractBareGroupId(sessionKey: string): string {
  const parsed = parseSessionKey(sessionKey);
  return parsed?.kind === "group" ? parsed.id : "";
}

export class ScreenshotRunner {
  private readonly inFlightGroups = new Set<string>();
  private readonly lastAtByGroup = new Map<string, number>();

  constructor(private readonly deps: ScreenshotRunnerDeps) {}

  isGroupInFlight(groupId: string): boolean {
    return this.inFlightGroups.has(groupId);
  }

  getLastCooldownMs(groupId: string): number | undefined {
    return this.lastAtByGroup.get(groupId);
  }

  async cleanupExpiredArtifacts(nowMs = this.deps.clock.nowMs()): Promise<number> {
    if (!this.deps.artifacts.listArtifacts || !this.deps.artifacts.deleteArtifact) return 0;
    const items = await this.deps.artifacts.listArtifacts();
    let removed = 0;
    for (const item of items) {
      if (!SCREENSHOT_ARTIFACT_RE.test(item.name)) continue;
      if (nowMs - item.mtimeMs <= RETENTION_MS) continue;
      await this.deps.artifacts.deleteArtifact(item.name);
      removed += 1;
    }
    return removed;
  }

  async handleCommand(req: ScreenshotCommandRequest): Promise<ScreenshotCommandResult> {
    const parsed = parseScreenshotCommand(req.rawText, Boolean(req.replyAnchorId));
    if (!parsed) return { handled: false, ok: false };

    const config = this.deps.getConfig();
    const nowMs = this.deps.clock.nowMs();
    const allowedGroups = this.deps.getAllowedGroups?.();
    const preGroupId = extractBareGroupId(req.sessionKey);
    const cmdLastAt = this.lastAtByGroup.get(preGroupId);
    const decision = evaluateScreenshotCommand(
      {
        sessionKey: req.sessionKey,
        isMaster: req.isMaster,
        ...(allowedGroups ? { allowedGroups } : {}),
      },
      config,
      {
        inFlight: this.inFlightGroups.has(preGroupId),
        ...(cmdLastAt !== undefined ? { lastAtMs: cmdLastAt } : {}),
        nowMs,
      },
    );

    // Gate permissions before sending any usage receipt.
    if (
      !decision.allowed &&
      (decision.reason === "not_group" ||
        decision.reason === "group_forbidden" ||
        decision.reason === "disabled")
    ) {
      if (decision.reply) {
        await this.enqueueReceipt(
          req.sessionKey,
          `screenshot_${decision.reason}`,
          req.triggerMessageId,
          decision.reply,
        );
      }
      return {
        handled: true,
        ok: false,
        code: decision.reason,
        ...(decision.reply !== undefined ? { reply: decision.reply } : {}),
      };
    }

    if (!parsed.ok) {
      await this.enqueueReceipt(
        req.sessionKey,
        "screenshot_usage",
        req.triggerMessageId,
        parsed.reply,
      );
      return { handled: true, ok: false, code: "usage", reply: parsed.reply };
    }

    if (!decision.allowed) {
      if (decision.reply) {
        await this.enqueueReceipt(
          req.sessionKey,
          `screenshot_${decision.reason}`,
          req.triggerMessageId,
          decision.reply,
        );
      }
      return {
        handled: true,
        ok: false,
        code: decision.reason,
        ...(decision.reply !== undefined ? { reply: decision.reply } : {}),
      };
    }

    if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
      return { handled: true, ok: false, aborted: true };
    }

    const { groupId, shouldRecordCooldown } = decision;
    const theme = parsed.theme ?? config.defaultTheme ?? "light";
    this.inFlightGroups.add(groupId);
    try {
      const items = await this.deps.messages.collectMessages({
        groupId,
        count: parsed.count,
        excludeMessageId: req.triggerMessageId,
        ...(req.replyAnchorId !== undefined ? { anchorId: req.replyAnchorId } : {}),
      });
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        return { handled: true, ok: false, aborted: true };
      }

      const rendered = await this.deps.renderer.renderQqMessages(
        { groupId, theme, messages: items },
        req.signal,
      );
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        return { handled: true, ok: false, aborted: true };
      }

      const finishedAtMs = this.deps.clock.nowMs();
      const ref = await this.deps.artifacts.savePng(groupId, rendered.png, finishedAtMs);
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        return { handled: true, ok: false, aborted: true };
      }

      await this.deps.outbox.enqueueReceipt(
        req.sessionKey,
        "screenshot_image",
        req.triggerMessageId,
        "",
        { quote: true, imagePath: ref },
      );
      if (rendered.truncated) {
        await this.deps.outbox.enqueueReceipt(
          req.sessionKey,
          "screenshot_truncated",
          req.triggerMessageId,
          SCREENSHOT_COMMAND_MESSAGES.truncated,
          { quote: false },
        );
      }
      await this.deps.outbox.flushSession(req.sessionKey);
      if (shouldRecordCooldown) {
        this.lastAtByGroup.set(groupId, finishedAtMs);
      }
      await this.safeCleanup(finishedAtMs);
      return { handled: true, ok: true, truncated: rendered.truncated, ref };
    } catch (err) {
      if (this.deps.isShuttingDown?.() || isAbortSignal(err, req.signal)) {
        return { handled: true, ok: false, aborted: true };
      }
      const code = extractRendererErrorCode(err);
      const reply = SCREENSHOT_COMMAND_MESSAGES.failed(code);
      await this.enqueueReceipt(req.sessionKey, "screenshot_failed", req.triggerMessageId, reply);
      return { handled: true, ok: false, code, reply };
    } finally {
      this.inFlightGroups.delete(groupId);
    }
  }

  async handleTool(req: ScreenshotToolRequest): Promise<ScreenshotToolResult> {
    const config = this.deps.getConfig();
    const nowMs = this.deps.clock.nowMs();
    const preGroupId = extractBareGroupId(req.sessionKey);
    const toolLastAt = this.lastAtByGroup.get(preGroupId);
    const decision = evaluateScreenshotTool(
      {
        sessionKey: req.sessionKey,
        isMaster: req.isMaster,
        windowIds: req.windowIds,
        recentIds: req.recentIds,
        recalledIds: req.recalledIds,
        ...(req.requestedCount !== undefined ? { requestedCount: req.requestedCount } : {}),
        ...(req.theme !== undefined ? { theme: req.theme } : {}),
        ...(req.anchorMessageId !== undefined ? { anchorMessageId: req.anchorMessageId } : {}),
      },
      config,
      {
        inFlight: this.inFlightGroups.has(preGroupId),
        ...(toolLastAt !== undefined ? { lastAtMs: toolLastAt } : {}),
        nowMs,
      },
    );

    if (!decision.allowed) {
      return { ok: false, code: decision.reason, reply: decision.reply };
    }
    if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
      return { ok: false, aborted: true, reply: "" };
    }

    const { groupId, count, theme, anchorId, shouldRecordCooldown } = decision;
    this.inFlightGroups.add(groupId);
    try {
      const items = await this.deps.messages.collectMessages({
        groupId,
        count,
        ...(anchorId !== undefined ? { anchorId } : {}),
      });
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        return { ok: false, aborted: true, reply: "" };
      }

      const rendered = await this.deps.renderer.renderQqMessages(
        { groupId, theme, messages: items },
        req.signal,
      );
      if (this.deps.isShuttingDown?.() || req.signal?.aborted) {
        return { ok: false, aborted: true, reply: "" };
      }

      const finishedAtMs = this.deps.clock.nowMs();
      const ref = await this.deps.artifacts.savePng(groupId, rendered.png, finishedAtMs);
      if (shouldRecordCooldown) {
        this.lastAtByGroup.set(groupId, finishedAtMs);
      }
      await this.safeCleanup(finishedAtMs);
      const reply = SCREENSHOT_TOOL_MESSAGES.success(items.length, ref);
      return {
        ok: true,
        truncated: rendered.truncated,
        ref,
        reply,
        ...(rendered.truncated ? { notice: SCREENSHOT_TOOL_MESSAGES.truncated } : {}),
      };
    } catch (err) {
      if (this.deps.isShuttingDown?.() || isAbortSignal(err, req.signal)) {
        return { ok: false, aborted: true, reply: "" };
      }
      const code = extractRendererErrorCode(err);
      return { ok: false, code, reply: SCREENSHOT_TOOL_MESSAGES.failed(code) };
    } finally {
      this.inFlightGroups.delete(groupId);
    }
  }

  private async enqueueReceipt(
    sessionKey: string,
    receiptType: string,
    triggerMessageId: string,
    text: string,
  ): Promise<void> {
    if (this.deps.isShuttingDown?.()) return;
    await this.deps.outbox.enqueueReceipt(sessionKey, receiptType, triggerMessageId, text, {
      quote: true,
    });
    await this.deps.outbox.flushSession(sessionKey);
  }

  private async safeCleanup(nowMs: number): Promise<void> {
    try {
      await this.cleanupExpiredArtifacts(nowMs);
    } catch (err) {
      this.deps.logger.warn(
        `screenshot artifact cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
