import {
  COMPACT_EMPTY_REPLY,
  type CommandAction,
  formatCompactSuccess,
} from "../domain/commands.ts";
import type { NormalizedMessage } from "../domain/message_normalize.ts";
import { DEFAULT_PERSONA_NAME } from "../domain/personas.ts";
import type { MediaGuard, SessionStore } from "../domain/ports.ts";
import type { OutboxDispatcher } from "./outbox_dispatcher.ts";
import type { RoundOrchestrator } from "./round_orchestrator.ts";
import type { ExtCommandHandlers } from "./runtime_ext.ts";

export interface CommandExecDeps {
  readonly sessionStore: SessionStore;
  readonly outbox: OutboxDispatcher;
  readonly orchestrator: RoundOrchestrator;
  readonly mediaGuard?: MediaGuard;
  readonly setVisionEnabled: (enabled: boolean) => void;
  readonly recordHelpAt: (groupId: string, nowMs: number) => void;
  readonly extHandlers?: ExtCommandHandlers;
}

export async function executeInboundCommand(
  deps: CommandExecDeps,
  cmd: CommandAction,
  msg: NormalizedMessage,
  nowMs: number,
): Promise<void> {
  const tid = msg.messageId ?? String(nowMs);
  const send = async (
    kind: string,
    text: string,
    extra?: { quote?: boolean; imagePath?: string },
  ): Promise<void> => {
    await deps.outbox.enqueueReceipt(msg.sessionKey, kind, tid, text, extra);
    await deps.outbox.flushSession(msg.sessionKey);
  };
  if (cmd.kind === "help") {
    if (cmd.updateCooldown && msg.groupId) deps.recordHelpAt(msg.groupId, nowMs);
    await send("help", cmd.text, { quote: true });
  } else if (cmd.kind === "reply") {
    await send("reply", cmd.text, cmd.quote !== undefined ? { quote: cmd.quote } : undefined);
  } else if (cmd.kind === "switch_persona") {
    const ex = await deps.sessionStore.load(msg.sessionKey);
    await deps.sessionStore.save({
      sessionKey: msg.sessionKey,
      persona: cmd.persona,
      entries: ex?.entries ?? [],
      ...(ex?.groupName ? { groupName: ex.groupName } : {}),
      ...(ex?.members ? { members: ex.members } : {}),
    });
    await deps.outbox.enqueueReceipt(
      msg.sessionKey,
      "switch_persona",
      tid,
      cmd.reply,
      cmd.imagePath ? { imagePath: cmd.imagePath } : undefined,
    );
    if (cmd.opener) {
      await deps.outbox.enqueueReceipt(msg.sessionKey, "opener", tid, cmd.opener, { quote: false });
    }
    await deps.outbox.flushSession(msg.sessionKey);
  } else if (cmd.kind === "new_session") {
    await deps.sessionStore.reset(msg.sessionKey, DEFAULT_PERSONA_NAME);
    await send("new", cmd.reply);
  } else if (cmd.kind === "compact") {
    const ex = await deps.sessionStore.load(msg.sessionKey);
    const cmp = await deps.orchestrator.compactSession(
      msg.sessionKey,
      msg.groupId,
      ex?.persona ?? DEFAULT_PERSONA_NAME,
    );
    await send(
      "compact",
      cmp.compacted
        ? formatCompactSuccess(cmp.tokens, cmp.entries, cmp.chars)
        : COMPACT_EMPTY_REPLY,
    );
  } else if (cmd.kind === "vision_toggle") {
    deps.setVisionEnabled(cmd.enabled);
    await deps.extHandlers?.onVisionToggle?.(cmd.enabled);
    await send("vision", cmd.reply);
  } else if (cmd.kind === "draw" || cmd.kind === "draw_direct") {
    const reply = await deps.extHandlers?.onDrawCommand?.(cmd, msg);
    if (reply) await send(cmd.kind, reply, { quote: true });
  } else if (cmd.kind === "reserved") {
    const reply = await deps.extHandlers?.onReservedCommand?.(cmd, msg);
    if (reply) await send(`reserved_${cmd.slot}`, reply, { quote: true });
  } else if (cmd.kind === "meta") {
    const target = msg.imageIds[0];
    if (deps.mediaGuard && target) {
      const res = await deps.mediaGuard.extractPngMeta(target);
      await send("meta", res.ok ? res.prompt : res.reason, { quote: true });
    } else {
      await send("meta", "没找到可读的 PNG 元数据", { quote: true });
    }
  }
}
