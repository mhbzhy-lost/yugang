import type { NormalizedMessage } from "./message_normalize.ts";
import { parseSessionKey } from "./session_key.ts";

export interface GateContext {
  masterQq: string;
  privateWhitelist: readonly string[];
  groups?: readonly string[] | undefined;
  hasActiveCoalesceWindow?: boolean | undefined;
  drawGroups?: readonly string[] | undefined;
  bypassGroups?: readonly string[] | undefined;
}

export type GateDecision =
  | {
      allow: true;
      route: "private";
      mandatory: true;
      isMaster: boolean;
      isWhitelistedFriend: boolean;
    }
  | {
      allow: true;
      route: "mandatory";
      mandatory: true;
      isMaster: boolean;
      reason: "mentioned" | "active_coalesce_window";
    }
  | {
      allow: true;
      route: "free_beat";
      mandatory: false;
      isMaster: boolean;
    }
  | {
      allow: false;
      reason:
        | "stranger_private"
        | "groups_unconfigured"
        | "group_not_whitelisted"
        | "forward_unmentioned"
        | "invalid_session";
    };

export function parseGroupsEnv(rawValue: string | undefined): string[] | undefined {
  if (rawValue === undefined) return undefined;
  return rawValue
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function isGroupAllowed(groupId: string, groups: readonly string[] | undefined): boolean {
  if (groups === undefined) return false;
  if (groups.length === 0) return true;
  return groups.includes(groupId);
}

export function evaluateGate(msg: NormalizedMessage, ctx: GateContext): GateDecision {
  const parsed = parseSessionKey(msg.sessionKey);
  if (parsed === null) {
    return { allow: false, reason: "invalid_session" };
  }

  const isMaster = ctx.masterQq.length > 0 && msg.userId === ctx.masterQq;

  if (msg.kind === "private") {
    if (isMaster) {
      return {
        allow: true,
        route: "private",
        mandatory: true,
        isMaster: true,
        isWhitelistedFriend: false,
      };
    }
    if (ctx.privateWhitelist.includes(msg.userId)) {
      return {
        allow: true,
        route: "private",
        mandatory: true,
        isMaster: false,
        isWhitelistedFriend: true,
      };
    }
    return { allow: false, reason: "stranger_private" };
  }

  const groupId = msg.groupId ?? "";
  if (groupId.length === 0 || parsed.kind !== "group" || parsed.id !== groupId) {
    return { allow: false, reason: "invalid_session" };
  }

  if (ctx.groups === undefined) {
    return { allow: false, reason: "groups_unconfigured" };
  }
  if (ctx.groups.length > 0 && !ctx.groups.includes(groupId)) {
    return { allow: false, reason: "group_not_whitelisted" };
  }

  // Group rule order:
  // 1) Forward / reply-to-forward without @ is dropped without expanding.
  if (msg.hasForward && !msg.mentioned) {
    return { allow: false, reason: "forward_unmentioned" };
  }
  // 2) Active coalesce window or @ mention -> mandatory (enters 15s coalesce window).
  if (ctx.hasActiveCoalesceWindow) {
    return {
      allow: true,
      route: "mandatory",
      mandatory: true,
      isMaster,
      reason: "active_coalesce_window",
    };
  }
  if (msg.mentioned) {
    return {
      allow: true,
      route: "mandatory",
      mandatory: true,
      isMaster,
      reason: "mentioned",
    };
  }
  // 3) Everything else (including reply to bot without @) -> free beat.
  return {
    allow: true,
    route: "free_beat",
    mandatory: false,
    isMaster,
  };
}

export function canUseDraw(
  groupId: string | undefined,
  senderId: string,
  ctx: Pick<GateContext, "masterQq" | "drawGroups">,
): boolean {
  if (ctx.masterQq.length > 0 && senderId === ctx.masterQq) return true;
  if (!groupId || !ctx.drawGroups || ctx.drawGroups.length === 0) return false;
  return ctx.drawGroups.includes(groupId);
}

export function canUseBypass(
  groupId: string | undefined,
  senderId: string,
  ctx: Pick<GateContext, "masterQq" | "bypassGroups">,
): boolean {
  if (ctx.masterQq.length > 0 && senderId === ctx.masterQq) return true;
  if (!groupId || !ctx.bypassGroups || ctx.bypassGroups.length === 0) return false;
  return ctx.bypassGroups.includes(groupId);
}
