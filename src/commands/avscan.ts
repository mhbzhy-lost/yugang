/**
 * 机械 `/avscan` 命令（闸前直通，不进主模型）：引用一张图发 `/avscan`，或发图时附带 `/avscan`，
 * 把图压成 avscan.cc 前端同款规格（`shrinkForAvscanAsync`）后调 `searchAvscan` 截图搜番，
 * 经 outbox 回复「纯文字 + 链接」（绝不发图）。
 *
 * 权限闸（`avscanCommandAllowed`）：
 *  - 主人（`isMasterUserOn`，按会话平台严格比对）任意群或私聊放行，且豁免冷却；
 *  - 非主人仅 QQ 群聊且群号 ∈ `avscanGroups`（宿主注入 `.env GROUPS`；空集 = 任意 QQ 群，与 /截图 同口径）放行；
 *  - 私聊 / 微信 / 非白名单群返回 false → 路由器静默 null，不 scrub、不回执、不泄露命令存在。
 *
 * 冷却与并发：按群冷却（`AVSCAN_DEFAULT_COOLDOWN_SECONDS`，复用 screenshot 的冷却表实现），仅限非主人，
 * **仅在真正发起上游搜索时计入**（缺图 / 忙 / 校验失败不占冷却）；按 `chatKey` 单飞，在途第二条回 busy，finally 必释放。
 *
 * 图片与安全：引用图 `msg.quoted.images` 优先，其次正文 `[图片 inbound/…]` 占位符，再次 `msg.images`；
 * ref 严格校验 `inbound/` 直系安全形状（拒 `../`、`gen/`、`browser/`），读图复用 `readLookImage`
 * （MEDIA_ROOT realpath 围栏 + 魔数嗅探 + 25MB 上限）。所有回执经 `fish.enqueue` 入 outbox + `drainLoop()`，
 * 幂等键带 `chatKey` 与 `cmdKey` 防跨群 messageId 碰撞；停机中止（`signal`）任何阶段都返回 `[avscan-aborted]` 零入队。
 */
import { resolve } from "node:path";
import type { Conversation } from "@earendil-works/pi-durable";
import { isGroupChatKey, isMasterUserOn, platformOfChatKey, type MasterMap } from "../channel/address.ts";
import { chatSandboxRoot, effectiveSandboxRoot, resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import type { ChannelMessage } from "../channel/types.ts";
import { AvscanError, searchAvscan, type AvscanResult } from "../external/avscan.ts";
import type { Fish } from "../harness.ts";
import { shrinkForAvscanAsync, type AvscanShrinkResult } from "../media/image-ops.ts";
import { renderTemplate, requireMessage } from "../prompt/index.ts";
import { createScreenshotCooldown, type ScreenshotCooldown } from "../screenshot/cooldown.ts";
import { readLookImage } from "../tools/look/tool.ts";
import { IMAGE_REF_PATTERN } from "../qq/round-images.ts";

export { IMAGE_REF_PATTERN };

/** 非主人按群冷却（秒）；主人豁免。 */
export const AVSCAN_DEFAULT_COOLDOWN_SECONDS = 20;
/** 单张输入图读取上限（readLookImage 的 maxBytes）。 */
export const AVSCAN_INPUT_MAX_BYTES = 25 * 1024 * 1024;

const COMMAND_RE = /^\/avscan(?=$|[\s\u3000])/i;
/** 入站 `[图片 xxx]` 占位符（含正文中间的）；剥掉后再识别命令（/eh 同样复用这一份）。 */
export const IMAGE_PLACEHOLDER_RE = /\[图片\s+[^\]]+\]/g;
/** 可上传的入站图：inbound/ 直系文件、文件名以字母数字开头、图片后缀（杜绝 `..`、子目录、`gen/`、`browser/` 与非图片）。 */
const AVSCAN_IMAGE_REF_RE = /^inbound\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;

export type ParsedAvscanCommand =
  | { readonly ok: true }
  | { readonly ok: false };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 手机 QQ 引用回复群友消息时默认会自动前置 `@昵称(QQ)`（或 `@QQ`）；
 * 仅当开头的 `@` 精确匹配被引消息的 `quotedUserId` 时才剥离，不误伤普通 `@某人 /avscan`。
 */
// /eh 同样是引用续做的高频命令，复用这唯一一份实现（src/commands/eh.ts 的 parseEhCommand / isEhCommandText）。
export function stripQuotedAuthorAt(text: string, quotedUserId?: string): string {
  const id = quotedUserId?.trim();
  if (!id) return text;
  const escaped = escapeRegExp(id);
  const re = new RegExp(`^(?:@[^\\r\\n]*?\\(${escaped}\\)|@${escaped}(?!\\d))[\\s\\u3000]+`);
  return text.replace(re, "");
}

/**
 * 解析 `/avscan`：先剥掉 `[图片 xxx]` 占位符（发图时附带命令的形态）及引用回复自动带上的被引作者 `@` 前缀，
 * 再按 `^` 锚定判定；大小写不敏感；命令名后须为空白或结束（不误伤 `/avscan2`、`/avscanxxx`）。
 * 纯 `/avscan` 为 ok；带多余无关正文回 `{ ok: false }`（回用法并说明不接受参数）；非本命令返回 null。
 */
export function parseAvscanCommand(raw: string, quotedUserId?: string): ParsedAvscanCommand | null {
  const withoutAt = stripQuotedAuthorAt(raw, quotedUserId);
  const stripped = withoutAt.replace(IMAGE_PLACEHOLDER_RE, "");
  const candidate = stripped === withoutAt ? withoutAt : stripped.replace(/^[\s\u3000]+/, "");
  const match = COMMAND_RE.exec(candidate);
  if (!match) return null;
  const body = candidate.slice(match[0].length).trim();
  return body ? { ok: false } : { ok: true };
}

/** 是否 `/avscan` 命令文本（与 parseAvscanCommand 同口径）。 */
export function isAvscanCommandText(raw: string, quotedUserId?: string): boolean {
  return parseAvscanCommand(raw, quotedUserId) !== null;
}

/** 权限闸：主人任意会话放行；非主人仅 QQ 群聊且群号 ∈ allowedGroups（空集 = 任意 QQ 群，与 /截图 同口径）；私聊 / 微信 / 非白名单群 / 非法 chatKey 一律 false。 */
export function avscanCommandAllowed(
  msg: Pick<ChannelMessage, "chatKey" | "userId" | "groupId">,
  allowedGroups: ReadonlySet<string>,
  master: string | MasterMap,
): boolean {
  const platform = platformOfChatKey(msg.chatKey);
  if (platform === undefined) return false;
  const id = String(msg.userId ?? "");
  if (id && isMasterUserOn(master, platform, id)) return true;
  // 非主人：以 chatKey 为准（不读消息上的 platform 字段），仅 QQ 群聊——.env GROUPS 是 QQ 群号，微信 / 未知平台 fail-closed
  if (platform !== "qq" || !isGroupChatKey(msg.chatKey)) return false;
  const gid = String(msg.groupId ?? "");
  if (!gid) return false;
  return allowedGroups.size === 0 || allowedGroups.has(gid);
}

/**
 * 抽出要搜的图：引用图 `quotedImages` 优先，其次正文里的 `[图片 inbound/…]` 占位符（IMAGE_REF_PATTERN），
 * 再次本轮直发图 `ownImages`；都只收安全形状的 `inbound/*`（`../`、`gen/`、`browser/`、子目录与非图片后缀一律丢弃）。找不到返回 null。
 */
export function extractAvscanImageRef(
  text: string,
  quotedImages?: readonly string[],
  ownImages?: readonly string[],
): string | null {
  const candidates: string[] = [];
  for (const ref of quotedImages ?? []) candidates.push(ref);
  for (const match of text.matchAll(IMAGE_REF_PATTERN)) candidates.push(match[1] ?? "");
  for (const ref of ownImages ?? []) candidates.push(ref);
  for (const ref of candidates) {
    if (typeof ref === "string" && AVSCAN_IMAGE_REF_RE.test(ref)) return ref;
  }
  return null;
}

/** 冷却表实现与 `/截图` 共用（`remainingSeconds` / `mark`），但 `/avscan` 独立一张进程级表，互不影响。 */
export type AvscanCooldown = ScreenshotCooldown;

const defaultInFlight = new Set<string>();
let sharedCooldown: AvscanCooldown = createScreenshotCooldown();

/** `/avscan` 独立的进程级冷却表（与 `/截图` 的表互不影响）。 */
export function sharedAvscanCooldown(): AvscanCooldown {
  return sharedCooldown;
}

/** 单测隔离用：换一张干净的共享表（可注入时钟）。 */
export function resetSharedAvscanCooldownForTest(now?: () => number): void {
  sharedCooldown = createScreenshotCooldown(now);
}

/** 单测隔离用：清空模块级单飞锁（正常业务路径永远不需要调用）。 */
export function resetSharedAvscanInFlightForTest(): void {
  defaultInFlight.clear();
}

export interface AvscanCommandInput {
  readonly msg: ChannelMessage;
  readonly conv: Conversation;
  readonly command: ParsedAvscanCommand;
  /** 停机 / 上层取消信号，透传到压图与上游搜索。 */
  readonly signal?: AbortSignal;
}

export type AvscanSearchFn = (image: Buffer, signal?: AbortSignal) => Promise<AvscanResult[]>;
export type AvscanShrinkFn = (file: string, signal?: AbortSignal) => Promise<AvscanShrinkResult>;

export interface AvscanCommandDeps {
  readonly getFish: () => Fish;
  readonly drainLoop: () => Promise<void>;
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly master: string | MasterMap;
  /** 冷却秒数（缺省 AVSCAN_DEFAULT_COOLDOWN_SECONDS）。 */
  readonly cooldownSeconds?: number;
  /** 冷却表（缺省共享表）。 */
  readonly cooldown?: AvscanCooldown;
  /** 单飞锁（缺省模块级）。 */
  readonly inFlight?: Set<string>;
  /** 测试注入：上游搜索（缺省 searchAvscan）。 */
  readonly search?: AvscanSearchFn;
  /** 测试注入：压图（缺省 shrinkForAvscanAsync）。 */
  readonly shrink?: AvscanShrinkFn;
  readonly now?: () => number;
}

const SHRINK_REASON_TEXT: Readonly<Record<string, string>> = Object.freeze({
  too_large: "图片像素过大",
  output_too_large: "压缩后仍超过 8MB",
  probe: "无法识别图片尺寸",
  sips: "本机图片工具处理失败",
  aborted: "已取消",
});

function shrinkFailureReason(reason: string): string {
  return SHRINK_REASON_TEXT[reason] ?? "无法处理这张图";
}

/** 渲染命中结果：纯文字 + 规范链接（链接单独一行缩进），无图。 */
export function formatAvscanResults(results: readonly AvscanResult[], messages: Record<string, string>): string {
  const header = renderTemplate(messages["cmd_avscan_result_header"], { count: String(results.length) });
  const lines = results.map((r, i) => {
    const similarity = r.similarity === undefined ? "" : renderTemplate(messages["cmd_avscan_result_similarity"], { percent: r.similarity.toFixed(1) });
    const time = r.time ? renderTemplate(messages["cmd_avscan_result_time"], { time: r.time }) : "";
    const line = renderTemplate(messages["cmd_avscan_result_item"], { n: String(i + 1), code: r.videoCode, similarity, time });
    return r.url ? `${line}\n   ${r.url}` : line;
  });
  return [header, ...lines].join("\n");
}

/**
 * 执行 `/avscan`：用法 → 冷却 → 单飞 → 围栏读图 → 压图 → 上游搜索 → outbox 强引用回执纯文字。
 * 返回回执文本（`[avscan-aborted]` 表示停机中止、零入队）。
 */
export async function runAvscanCommand(input: AvscanCommandInput, deps: AvscanCommandDeps): Promise<string> {
  const { msg, conv, command, signal } = input;
  // 停机中止：任何阶段都直接返回标记，绝不向 outbox 入队回执
  if (signal?.aborted) return "[avscan-aborted]";
  const fish = deps.getFish();
  const messages = fish.prompts.messages;
  const now = deps.now ?? Date.now;
  // 幂等键带 chatKey 与命令消息 id：防跨群同 messageId 碰撞；崩在 sending 不重发
  const cmdKey = msg.messageId !== undefined ? String(msg.messageId) : String(now());
  const keyBase = `cmd-avscan:${msg.chatKey}:${cmdKey}`;
  const reply = async (text: string, key: string): Promise<string> => {
    if (signal?.aborted) return "[avscan-aborted]";
    await fish.enqueue(conv.id, {
      items: [text],
      quote: true,
      ...(msg.messageId !== undefined ? { quoteId: msg.messageId } : {}),
      quoteForce: true,
      at: now(),
      key,
    });
    await deps.drainLoop();
    return text;
  };

  if (!command.ok) return reply(messages["cmd_avscan_usage_extra"], `cmd-avscan-usage-extra:${msg.chatKey}:${cmdKey}`);

  const ref = extractAvscanImageRef(msg.text, msg.quoted?.images, msg.images.map((img) => img.ref));
  if (!ref) return reply(messages["cmd_avscan_usage"], `cmd-avscan-usage:${msg.chatKey}:${cmdKey}`);

  // 冷却只限非主人（主人豁免，也不占用群友的冷却窗口）；按群隔离
  const isMaster = isMasterUserOn(deps.master, platformOfChatKey(msg.chatKey), msg.userId);
  const groupId = String(msg.groupId ?? "");
  const cooldown = deps.cooldown ?? sharedCooldown;
  const cooldownSeconds = deps.cooldownSeconds ?? AVSCAN_DEFAULT_COOLDOWN_SECONDS;
  if (!isMaster) {
    const remain = cooldown.remainingSeconds(groupId, cooldownSeconds);
    if (remain > 0) {
      return reply(renderTemplate(messages["cmd_avscan_cooldown"], { seconds: String(remain) }), `cmd-avscan-cooldown:${msg.chatKey}:${cmdKey}`);
    }
  }

  const inFlight = deps.inFlight ?? defaultInFlight;
  if (inFlight.has(msg.chatKey)) {
    // 忙碌回执使用独立幂等键，绝不占用首任务的键
    return reply(messages["cmd_avscan_busy"], `cmd-avscan-busy:${msg.chatKey}:${now()}`);
  }
  inFlight.add(msg.chatKey);

  try {
    const root = resolve(deps.mediaRoot);
    const chatRoot = chatSandboxRoot(effectiveSandboxRoot(deps.sandboxRoot, deps.mediaRoot), msg.chatKey);
    let image: Buffer;
    try {
      const resolved = chatRoot
        ? resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: root, relPath: ref })
        : ({ ok: true, root, full: resolve(root, ref), real: resolve(root, ref), fromLegacy: true } as const);
      if (!resolved.ok) {
        throw new Error(renderTemplate(requireMessage(messages, "look_missing"), { ref }));
      }
      const { real } = readLookImage(resolved.root, resolved.full, ref, AVSCAN_INPUT_MAX_BYTES, messages, false);
      const shrunk = await (deps.shrink ?? shrinkForAvscanAsync)(real, signal);
      if (signal?.aborted) return "[avscan-aborted]";
      if (!shrunk.ok) return reply(renderTemplate(messages["cmd_avscan_image_invalid"], { reason: shrinkFailureReason(shrunk.reason) }), keyBase);
      image = shrunk.buffer;
    } catch (err) {
      if (signal?.aborted) return "[avscan-aborted]";
      const reason = err instanceof Error ? err.message.slice(0, 120) : "";
      return reply(renderTemplate(messages["cmd_avscan_image_invalid"], { reason }), keyBase);
    }

    if (signal?.aborted) return "[avscan-aborted]";
    // 走到这里才是真正发起上游请求：此刻起计入冷却（缺图 / 忙 / 校验失败都没走到这步）
    if (!isMaster) cooldown.mark(groupId);

    let results: AvscanResult[];
    try {
      results = await (deps.search ?? ((bytes, s) => searchAvscan(bytes, { signal: s })))(image, signal);
    } catch (err) {
      if (signal?.aborted) return "[avscan-aborted]";
      if (err instanceof AvscanError) {
        if (err.code === "rate_limited") return reply(messages["cmd_avscan_rate_limited"], keyBase);
        if (err.code === "timeout") return reply(messages["cmd_avscan_timeout"], keyBase);
        if (err.code === "aborted") return "[avscan-aborted]";
        return reply(renderTemplate(messages["cmd_avscan_failed"], { code: err.code }), keyBase);
      }
      return reply(renderTemplate(messages["cmd_avscan_failed"], { code: "internal" }), keyBase);
    }

    if (signal?.aborted) return "[avscan-aborted]";
    if (results.length === 0) return reply(messages["cmd_avscan_empty"], keyBase);
    return reply(formatAvscanResults(results, messages), keyBase);
  } finally {
    inFlight.delete(msg.chatKey);
  }
}
