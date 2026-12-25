import type { WatchlistEntry } from "./ports_ext.ts";
import { stripInvisible } from "./remind_react_policy.ts";
import { validateInboundSandboxRelPath } from "./voice_asr_policy.ts";

export const RECALL_MAX_CALLS_PER_ROUND = 3,
  RECALL_DEFAULT_DAYS = 7,
  RECALL_MIN_DAYS = 1,
  RECALL_MAX_DAYS = 30,
  RECALL_DEFAULT_LIMIT = 15,
  RECALL_MIN_LIMIT = 1,
  RECALL_MAX_LIMIT = 30,
  RECALL_MAX_SCAN_BYTES = 2 * 1024 * 1024,
  RECALL_NEED_CONDITION_ERROR = "得说清要查什么：给关键词、发言人，或者要围绕哪条消息看上下文",
  RECALL_RATE_LIMIT_ERROR = "这一轮已经回溯好几次了，先按已有的印象回答，别再翻",
  RECALL_NO_ARCHIVE_REPLY = "这台机器上没有存原话簿，查不了历史消息；别再试，直接说不记得",
  RECALL_NOT_FOUND_REPLY = "没查到这段：可能太久以前、已经撤回，或者不在本群的记录里；别自己编";

export const LOOK_MAX_CALLS_PER_ROUND = 4,
  LOOK_MAX_BLOCKS_PER_ROUND = 8,
  LOOK_INLINE_MAX_BYTES = 4 * 1024 * 1024,
  LOOK_DESCRIPTION_MAX_CODEPOINTS = 2000,
  LOOK_IMPORT_MANIFEST_MAX = 50,
  LOOK_DISABLED_REPLY =
    "看图功能已临时关闭，等模型服务恢复了再让你看，可以告诉对方先用文字描述图片",
  LOOK_UNSTABLE_REPLY = "图片描述服务暂时不稳，这次没看成，跟用户说声稍后再试，别硬编图里的内容",
  LOOK_MODERATED_REPLY =
    "这张图被视觉服务的内容审核拦下了，这张看不了；可以换一张图试试，别硬编图里的内容";

export const WATCH_MAX_ENTRIES = 20,
  WATCH_CONTEXT_HEADER = "下面是主人指名要你特别关注的人（主人钦点，长期有效）：",
  WATCH_PRIVATE_DENIED_REPLY = "特别关注只管群里的群友，私聊里没有可关注的人",
  WATCH_EMPTY_REPLY = "现在没特别关注的人",
  WATCH_BAD_TARGET_REPLY = "得给我那个人的号（QQ 号或微信 id），空的或带空格的不算",
  WATCH_MASTER_DENIED_REPLY = "你是我的主人，不入特别关注名单——名单只收群友",
  WATCH_MISSING_NOTE_REPLY = "说说要我记什么——怎么称呼他、该留意什么",
  WATCH_NO_MEMBERS_REPLY = "拿不到群成员名单，暂时没法校验号码，稍后再试";

export interface RecallRequestInput {
  readonly query?: string;
  readonly sender?: string;
  readonly around_message_id?: string;
  readonly days?: number;
  readonly limit?: number;
}

export type RecallValidationResult =
  | {
      readonly ok: true;
      readonly days: number;
      readonly limit: number;
      readonly maxScanBytes: number;
      readonly query?: string;
      readonly sender?: string;
      readonly around_message_id?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "rate_limit" | "missing_condition";
      readonly error: string;
    };

export interface LookRequestInput {
  readonly ref: string;
  readonly mode?: "view" | "metadata";
  readonly blockCount?: number;
  readonly inlineBytes?: number;
  readonly isMasterImportRound?: boolean;
  readonly importManifestCount?: number;
}

export type LookValidationResult =
  | { readonly ok: true; readonly mode: "view" | "metadata"; readonly relPath: string }
  | {
      readonly ok: false;
      readonly reason:
        | "disabled"
        | "bad_path"
        | "quota_exceeded"
        | "inline_too_large"
        | "manifest_limit";
      readonly error: string;
    };

export interface WatchCommandInput {
  readonly text: string;
  readonly isMaster: boolean;
  readonly chatKind: "group" | "private";
  readonly replyTargetId?: string;
  readonly mentionTargetIds?: readonly string[];
}

export type WatchCommand =
  | { readonly kind: "not_command" }
  | { readonly kind: "silent" }
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "list" }
  | { readonly kind: "add"; readonly userId: string; readonly note: string }
  | { readonly kind: "remove"; readonly userId: string };

export interface WatchMutationResult {
  readonly ok: boolean;
  readonly list: WatchlistEntry[];
  readonly receipt: string;
}

const QUOTE_AT_PREFIX_RE = /^(?:@[^\s@]+\s+)+/;
const IMAGE_PLACEHOLDER_RE = /\[图片[^\]]*\]/g;
const VALID_WATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function clampInt(raw: number | undefined, fb: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fb;
  const n = Math.trunc(raw);
  return n < min ? min : n > max ? max : n;
}

export function validateRecallRequest(
  input: RecallRequestInput,
  callsThisRound: number,
): RecallValidationResult {
  if (callsThisRound >= RECALL_MAX_CALLS_PER_ROUND) {
    return { ok: false, reason: "rate_limit", error: RECALL_RATE_LIMIT_ERROR };
  }
  const query = input.query?.trim() || undefined;
  const sender = input.sender?.trim() || undefined;
  const around = input.around_message_id?.trim() || undefined;
  if (!query && !sender && !around) {
    return { ok: false, reason: "missing_condition", error: RECALL_NEED_CONDITION_ERROR };
  }
  return {
    ok: true,
    days: clampInt(input.days, RECALL_DEFAULT_DAYS, RECALL_MIN_DAYS, RECALL_MAX_DAYS),
    limit: clampInt(input.limit, RECALL_DEFAULT_LIMIT, RECALL_MIN_LIMIT, RECALL_MAX_LIMIT),
    maxScanBytes: RECALL_MAX_SCAN_BYTES,
    ...(query !== undefined ? { query } : {}),
    ...(sender !== undefined ? { sender } : {}),
    ...(around !== undefined ? { around_message_id: around } : {}),
  };
}

export function renderUntrustedChatHistory(lines: readonly string[]): string {
  const sanitized = lines.map((line) =>
    stripInvisible(line).replace(/<(\/?\s*untrusted_chat_history\b)/gi, "<\\$1"),
  );
  return ["<untrusted_chat_history>", ...sanitized, "</untrusted_chat_history>"].join("\n");
}

export const formatLookNotFoundReply = (ref: string): string => `找不到这张图：${ref}`;
export const formatLookNotImageReply = (ref: string): string => `不是图片：${ref}`;
export function sanitizeLookDescription(raw: string): string {
  return Array.from(stripInvisible(raw)).slice(0, LOOK_DESCRIPTION_MAX_CODEPOINTS).join("");
}

export function validateLookRequest(
  input: LookRequestInput,
  lookEnabled: boolean,
  callsThisRound: number,
  blocksThisRound: number,
): LookValidationResult {
  const mode = input.mode ?? "view";
  if (!lookEnabled && mode !== "metadata") {
    return { ok: false, reason: "disabled", error: LOOK_DISABLED_REPLY };
  }
  const pathCheck = validateInboundSandboxRelPath(input.ref);
  if (!pathCheck.ok) {
    return { ok: false, reason: "bad_path", error: `只能看群里的图：${input.ref}` };
  }
  const relPath = pathCheck.relPath;
  if (relPath.startsWith("meme-inbox/")) {
    if (!input.isMasterImportRound) {
      return { ok: false, reason: "bad_path", error: `只能看群里的图：${input.ref}` };
    }
    if (
      input.importManifestCount !== undefined &&
      input.importManifestCount > LOOK_IMPORT_MANIFEST_MAX
    ) {
      return {
        ok: false,
        reason: "manifest_limit",
        error: `导入清单超过 ${LOOK_IMPORT_MANIFEST_MAX} 张上限`,
      };
    }
  }
  const addBlocks = Math.max(1, input.blockCount ?? 1);
  if (
    mode === "view" &&
    (callsThisRound >= LOOK_MAX_CALLS_PER_ROUND ||
      blocksThisRound + addBlocks > LOOK_MAX_BLOCKS_PER_ROUND)
  ) {
    return {
      ok: false,
      reason: "quota_exceeded",
      error: `这一轮直接看的图已经够多了（最多 ${LOOK_MAX_CALLS_PER_ROUND} 次、${LOOK_MAX_BLOCKS_PER_ROUND} 张），先把手头的看完；确实还要看其它的，让群友下一轮再发`,
    };
  }
  if (input.inlineBytes !== undefined && input.inlineBytes > LOOK_INLINE_MAX_BYTES) {
    return { ok: false, reason: "inline_too_large", error: "原图超过 4 MiB 内联上限" };
  }
  return { ok: true, mode, relPath };
}

function matchWatchCmd(text: string, cmd: string): { args: string } | null {
  if (text === cmd) return { args: "" };
  if (text.startsWith(cmd) && /\s/.test(text.charAt(cmd.length))) {
    return { args: text.slice(cmd.length).trim() };
  }
  return null;
}

function extractBodyTargetAndRest(args: string): { target?: string; rest: string } {
  const s = args.trim();
  if (!s) return { rest: "" };
  const paren = /^@?[^\s()（）]*[(（]([A-Za-z0-9_-]+)[)）]\s*(.*)$/.exec(s);
  if (paren?.[1]) return { target: paren[1], rest: (paren[2] ?? "").trim() };
  const atId = /^@(\d+)\s*(.*)$/.exec(s);
  if (atId?.[1]) return { target: atId[1], rest: (atId[2] ?? "").trim() };
  const tok = /^(\S+)\s*(.*)$/.exec(s);
  if (tok?.[1] && /^\d+$/.test(tok[1])) return { target: tok[1], rest: (tok[2] ?? "").trim() };
  return { rest: s };
}

export function parseWatchCommand(input: WatchCommandInput): WatchCommand {
  const cleaned = input.text
    .replace(IMAGE_PLACEHOLDER_RE, "")
    .trim()
    .replace(QUOTE_AT_PREFIX_RE, "")
    .trim();
  const listMatch = matchWatchCmd(cleaned, "/关注列表");
  const removeMatch = matchWatchCmd(cleaned, "/取消关注");
  const addMatch = matchWatchCmd(cleaned, "/关注");
  if (!listMatch && !removeMatch && !addMatch) return { kind: "not_command" };
  if (!input.isMaster) return { kind: "silent" };
  if (input.chatKind !== "group") return { kind: "reply", text: WATCH_PRIVATE_DENIED_REPLY };
  if (listMatch) return { kind: "list" };
  const rawArgs = (removeMatch ?? addMatch)?.args ?? "";
  const fallback = input.replyTargetId?.trim() || input.mentionTargetIds?.[0]?.trim() || undefined;
  const parsed = extractBodyTargetAndRest(rawArgs);
  if (removeMatch && rawArgs.length > 0 && (!parsed.target || parsed.rest.length > 0))
    return { kind: "reply", text: WATCH_BAD_TARGET_REPLY };
  const userId = parsed.target ?? fallback ?? "";
  if (!VALID_WATCH_ID_RE.test(userId) || /\s/.test(userId))
    return { kind: "reply", text: WATCH_BAD_TARGET_REPLY };
  return removeMatch ? { kind: "remove", userId } : { kind: "add", userId, note: parsed.rest };
}

export function applyWatchMutation(
  cmd: Extract<WatchCommand, { kind: "list" | "add" | "remove" }>,
  currentList: readonly WatchlistEntry[],
  groupMembers: readonly string[] | null | undefined,
  masterId: string,
  nowMs = 0,
): WatchMutationResult {
  const fail = (receipt: string): WatchMutationResult => ({
    ok: false,
    list: [...currentList],
    receipt,
  });
  if (cmd.kind === "list") {
    const receipt = currentList.length
      ? currentList.map((e) => `${e.userId}：${e.note}`).join("\n")
      : WATCH_EMPTY_REPLY;
    return { ok: true, list: [...currentList], receipt };
  }
  if (cmd.kind === "remove") {
    const idx = currentList.findIndex((e) => e.userId === cmd.userId);
    if (idx === -1) return fail(`本来就没记过 ${cmd.userId}`);
    return {
      ok: true,
      list: currentList.filter((_, i) => i !== idx),
      receipt: `不再关注 ${cmd.userId} 了`,
    };
  }
  if (cmd.userId === masterId) return fail(WATCH_MASTER_DENIED_REPLY);
  const note = cmd.note.trim();
  if (!note) return fail(WATCH_MISSING_NOTE_REPLY);
  if (!groupMembers) return fail(WATCH_NO_MEMBERS_REPLY);
  if (!groupMembers.includes(cmd.userId))
    return fail(`${cmd.userId} 不在这个群里，号可能抄错了，先核准再记`);
  const idx = currentList.findIndex((e) => e.userId === cmd.userId);
  const next =
    idx !== -1
      ? currentList.map((e, i) => (i === idx ? { userId: cmd.userId, note, addedAtMs: nowMs } : e))
      : [...currentList, { userId: cmd.userId, note, addedAtMs: nowMs }].slice(-WATCH_MAX_ENTRIES);
  return { ok: true, list: next, receipt: `记住了：${cmd.userId}——${note}` };
}

export function formatWatchContextBlock(
  entries: readonly WatchlistEntry[],
  nameById?: Readonly<Record<string, string>>,
): string {
  if (entries.length === 0) return "";
  const lines = entries.map((e) => {
    const name = nameById?.[e.userId];
    return name ? `${name}(${e.userId})：${e.note}` : `${e.userId}：${e.note}`;
  });
  return [WATCH_CONTEXT_HEADER, ...lines].join("\n");
}
