/** 一轮消息的图片输入规划：真实生产拼装入口，供宿主与权威模板机械测试共用。 */
import { requireMessage } from "../prompt/index.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import type { IncomingMessage } from "./onebot.ts";
import type { BurstMessage } from "../channel/debounce.ts";
import { extractGifFramesAsync, GIF_FRAME_LONG_SIDE, type GifFramePlan } from "../media/gif-frames.ts";
import { inlineImageOfAsync, shrinkForModelAsync, type ShrinkResult } from "../media/shrink-image.ts";
import {
  gifCompressedTagOf,
  gifTagOf,
  imageCompressedTagOf,
  imageTagOf,
  plainImageTagOf,
  type ForwardAttachment,
  type MessageTable,
  type SameAsSentMeta,
} from "./model-input.ts";

export type MatchSameSentFn = (realPath: string) => Promise<SameAsSentMeta | undefined>;
import { hasInvisibleChars } from "../lib/redact.ts";

// inline 直读（该会话主模型原生识图）时静态图应全部直读（主人裁定 2026-11-06：不再为省额度强制 look 转述），
// 上限只为防一轮几十张图把上下文撑爆；GIF 同样参与编号（算 1 张），帧数另算
export const INLINE_IMAGE_MAX = 8;
/** GIF 抽帧上限（@ 必答轮默认）。 */
export const GIF_MAX_FRAMES = 4;
/** 自由拍单拍 inline 上限：控图量避免每 120s 拍次把页内 token 顶爆。 */
export const SHARD_INLINE_IMAGE_MAX = 4;
/** 自由拍单张 GIF 抽帧上限（首末两帧，看清梗同时减半 block 数）。 */
export const SHARD_GIF_MAX_FRAMES = 2;
export const IMAGE_REF_PATTERN = /\[图片 (inbound\/[^\]\s]+)\]/g;
const FORWARD_IMAGE_PATTERN = /\[图片#\d+\]/g;

export interface InlineImageLimits {
  maxImages?: number;
  maxGifFrames?: number;
}

export interface RoundImageBlock { type: "image"; data: string; mimeType: string }

export interface RoundImagePlan {
  numbers: Map<string, number>;
  blocks: RoundImageBlock[];
  tags: string[];
  /** GIF 路径 → 帧数（静态图不进表）：标签渲染「·动图N帧」用。 */
  gifFrames: Map<string, number>;
  /**
   * 本轮真实附过且已过 `resolveInlineImageRef` 围栏的 `inbound/*` 引用（按首次出现去重；2026-12-17 表情包管理改造 Wave 0）：
   * 与 inline 开关、编号限额、解码成败无关——look 模式的群同样有凭据；`meme-inbox` / 穿越 / 符号链接 / 不存在的引用不进。
   * 宿主随轮登记为 `roundMediaRefsOf`，是 dispatch_meme_ingest 群友路径「本轮」的机械凭据。
   */
  verifiedRefs: readonly string[];
  /** 围栏后且命中近期出站指纹的 `inbound/*` 引用 → 同图元数据（内联与非内联模式共用）。 */
  sameSentByRef: ReadonlyMap<string, SameAsSentMeta>;
  lookHint: boolean;
  messages: BurstMessage[];
}

function rewriteForwardImages(
  forward: ForwardAttachment,
  numbers: ReadonlyMap<string, number>,
  gifFrames: ReadonlyMap<string, number>,
  messages: MessageTable,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
): ForwardAttachment {
  let changed = false;
  const children = forward.children.map((child) => {
    let index = 0;
    const text = child.text.replace(FORWARD_IMAGE_PATTERN, () => {
      const ref = child.images[index] ?? "";
      index += 1;
      const same = ref.length > 0 ? sameSentByRef?.get(ref) : undefined;
      const n = ref.length > 0 ? numbers.get(ref) : undefined;
      if (n !== undefined) {
        const frames = gifFrames.get(ref);
        return frames !== undefined
          ? gifTagOf(n, ref, frames, messages, same)
          : imageTagOf(n, ref, messages, same);
      }
      return ref.length > 0 ? plainImageTagOf(ref, messages, same) : requireMessage(messages, "inbound_image_unexpanded");
    });
    if (text === child.text) return child;
    changed = true;
    return { ...child, text };
  });
  return changed ? { ...forward, children } : forward;
}

/** 合集补展开的子图也走同一换编实现，避免宿主与测试出现两套编号。 */
export function rewriteRoundForwardImages(
  forward: ForwardAttachment,
  numbers: ReadonlyMap<string, number>,
  gifFrames: ReadonlyMap<string, number>,
  messages: MessageTable,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
): ForwardAttachment {
  return rewriteForwardImages(forward, numbers, gifFrames, messages, sameSentByRef);
}

/**
 * inline 编号 + 压缩 block + 末尾压缩图标签：answer 轮（planRoundImages）与
 * 开窗批（shard 引用原文）共用的核心。inline 关闭时返回空（fallback 模式）。
 * GIF 走抽帧多 block（网关对 image/gif 只解码首帧，2026-11-06 实测；帧数记进
 * gifFrames 供调用方渲染「·动图N帧」后缀）；抽帧失败降级首帧单张。缺失文件
 * 不编号；压缩失败的跳过、不占编号。GIF 占 1 个编号、N 个 block，后续图按逻辑序号
 * 连续编号（不随帧 block 数跳号）。
 */
export interface InlineImagePlan extends Pick<RoundImagePlan, "numbers" | "blocks" | "tags"> {
  /** GIF 路径 → 实际抽到的帧数（静态图不进这张表）。 */
  gifFrames: Map<string, number>;
  /** 围栏后的本轮 `inbound/*` 引用凭据（语义同 RoundImagePlan.verifiedRefs；inline 关闭时同样计算）。 */
  verifiedRefs: readonly string[];
  /** 命中近期出站指纹的 `inbound/*` 引用 → 同图元数据（inline 开启与关闭均计算）。 */
  sameSentByRef: ReadonlyMap<string, SameAsSentMeta>;
}

/**
 * 本轮入站引用的围栏凭据（2026-12-17 表情包管理改造 Wave 0）：只收 `inbound/*` 根（`meme-inbox` 是待收目录，
 * 不是「本轮入站」），每个引用都过 resolveInlineImageRef（realpath 围栏 + 普通文件），按首次出现去重；
 * 不读文件内容、不看 inline 开关与编号限额——look 模式的群同样要有「本轮真实附图」的机械凭据。
 */
function fencedInboundRefs(refs: readonly string[], mediaRoot: string, chatRoot?: string): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref) || !ref.startsWith("inbound/")) continue;
    if (resolveInlineImageRef(ref, mediaRoot, chatRoot) === null) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}

/** 允许 inline 读图的顶层目录（相对 mediaRoot）：`inbound` = 入站落盘图；`meme-inbox` = 主人待收表情目录
 *  （dispatch_meme_ingest 的 fromInbox 路径复用本管线，AGENTS.md 规定它只扫 `<MEDIA_ROOT>/meme-inbox/` 的直系图片）。 */
const INLINE_REF_ROOTS: ReadonlySet<string> = new Set(["inbound", "meme-inbox"]);

const INBOUND_REF_PREFIX = "inbound/";

/** 入站引用内禁止出现的字符：反斜杠、C0/C1 控制字符、任意空白、半角 / 全角冒号（无 /g，可对同一串反复 test）。 */
const INBOUND_REF_FORBIDDEN_CHARS_RE = /[\\\u0000-\u001F\u007F-\u009F\s:：]/;

/**
 * 是否为规范化的 `inbound/<path>` 相对引用（QQ 适配器落盘到 `<mediaRoot>/inbound/` 的群图）——群聊旁听裁判收集 / 渲染附图占位的
 * 唯一词法闸：`meme-inbox/*`（主人待收目录）/ `browser/*` / `gen/*` 等非入站目录，以及 `..` / `.` / 空段 / 反斜杠 / NUL /
 * 控制字符 / 空白 / 零宽 bidi / 半角与全角冒号一律拒（冒号是为杜绝 `inbound/x.jpg：假摘要` 这类把尾缀塞进 ref 的伪造形态）。
 * 只做词法判定（零 I/O）：realpath / 符号链接 / 普通文件围栏由调用方在读盘前另行经 `resolveInlineImageRef` 核验。
 */
export function isInboundImageRef(ref: string): boolean {
  if (typeof ref !== "string" || !ref.startsWith(INBOUND_REF_PREFIX)) return false;
  if (INBOUND_REF_FORBIDDEN_CHARS_RE.test(ref) || hasInvisibleChars(ref)) return false;
  const path = ref.slice(INBOUND_REF_PREFIX.length);
  if (path.length === 0) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** 图片引用围栏（F-8d87735b4e85）：群友正文手打的 `[图片 inbound/../gen/x.png]` 也会经 planRoundImages 进到这里，
 *  所以引用一律当不可信——① 必须是 `<root>/<path>` 且 root ∈ INLINE_REF_ROOTS；② 必须是 posix 规范形
 *  （不含 `.` / `..` / 空段 / 反斜杠 / NUL）；③ realpath 后必须落在 `mediaRoot/<root>` 的 realpath 之内且是普通文件
 *  （挡符号链接逃逸与目录）。返回可直接打开的真实路径；任何一步不满足返回 null（不读、不编号）。 */
export function resolveInlineImageRef(ref: string, mediaRoot: string, chatRoot?: string): string | null {
  if (!ref || ref.includes("\\") || ref.includes("\0")) return null;
  const slash = ref.indexOf("/");
  const root = slash > 0 ? ref.slice(0, slash) : "";
  if (!INLINE_REF_ROOTS.has(root)) return null;
  if (ref.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (posix.normalize(ref) !== ref) return null;

  if (root === "inbound" && chatRoot) {
    const resolved = resolveChatOrLegacyReadable({ chatRoot, legacyMediaRoot: mediaRoot, relPath: ref });
    if (!resolved.ok) return null;
    try {
      if (!statSync(resolved.real).isFile()) return null;
    } catch {
      return null;
    }
    return resolved.real;
  }

  let rootReal: string;
  let fileReal: string;
  try {
    rootReal = realpathSync(join(mediaRoot, root));
    fileReal = realpathSync(join(mediaRoot, ref));
  } catch {
    return null;
  }
  const rel = relative(rootReal, fileReal);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  try {
    if (!statSync(fileReal).isFile()) return null;
  } catch {
    return null;
  }
  return fileReal;
}

export async function planInlineImages(
  refs: readonly string[],
  mediaRoot: string,
  inline: boolean,
  messages: MessageTable,
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForModelAsync,
  gifFramesOf?: (file: string, maxFrames: number) => GifFramePlan | null | Promise<GifFramePlan | null>,
  limits?: InlineImageLimits & { chatRoot?: string; matchSameSent?: MatchSameSentFn },
): Promise<InlineImagePlan> {
  const numbers = new Map<string, number>();
  const blocks: RoundImageBlock[] = [];
  const tags: string[] = [];
  const gifFrames = new Map<string, number>();
  const sameSentByRef = new Map<string, SameAsSentMeta>();
  const chatRoot = limits?.chatRoot;
  const matchSameSent = limits?.matchSameSent;
  // 围栏凭据先于 inline 早退计算：look 模式（inline 关闭）的群也要有「本轮真实附图」的机械凭据
  const verifiedRefs = fencedInboundRefs(refs, mediaRoot, chatRoot);
  if (matchSameSent && verifiedRefs.length > 0) {
    await mapConcurrent(verifiedRefs, 4, async (ref) => {
      const real = resolveInlineImageRef(ref, mediaRoot, chatRoot);
      if (real === null) return;
      try {
        const hit = await matchSameSent(real);
        if (hit) sameSentByRef.set(ref, hit);
      } catch {
        // 同图识别 fail-open，绝不阻断入站
      }
    });
  }
  if (!inline) return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef };
  const maxImages = limits?.maxImages ?? INLINE_IMAGE_MAX;
  const maxGifFrames = limits?.maxGifFrames ?? GIF_MAX_FRAMES;
  const extractGif = gifFramesOf ?? ((file: string, maxFrames: number) => extractGifFramesAsync(file, maxFrames, { shrink }));
  // 围栏 + 限额：越界 / 非规范 / 符号链接 / 非文件的引用不读也不占编号名额
  const eligible: Array<{ ref: string; file: string }> = [];
  for (const ref of refs) {
    if (eligible.length >= maxImages) break;
    const file = ref ? resolveInlineImageRef(ref, mediaRoot, chatRoot) : null;
    if (file !== null) eligible.push({ ref, file });
  }

  type PlannedItem =
    | { kind: "gif"; ref: string; frames: string[] }
    | { kind: "image"; ref: string; buffer: Buffer; mimeType: string }
    | null;

  const processed = await mapConcurrent(eligible, 2, async ({ ref, file: full }): Promise<PlannedItem> => {
    if (ref.toLowerCase().endsWith(".gif")) {
      const plan = await extractGif(full, maxGifFrames);
      if (!plan || plan.frames.length === 0) return null;
      return { kind: "gif", ref, frames: plan.frames };
    }
    const image = await inlineImageOfAsync(full, shrink);
    if (!image.ok) return null;
    return { kind: "image", ref, buffer: image.buffer, mimeType: image.mimeType };
  });

  // 逻辑编号计数器：每张图（含 GIF）只占 1 个号；不能用 blocks.length 推编号，
  // 否则 GIF 抽帧后后续静态图的编号会按帧数跳号
  let numbered = 0;
  for (const item of processed) {
    if (!item) continue;
    const n = ++numbered;
    numbers.set(item.ref, n);
    if (item.kind === "gif") {
      for (const frame of item.frames) blocks.push({ type: "image", data: frame, mimeType: "image/jpeg" });
      gifFrames.set(item.ref, item.frames.length);
      tags.push(gifCompressedTagOf(n, item.frames.length, messages));
    } else {
      blocks.push({ type: "image", data: item.buffer.toString("base64"), mimeType: item.mimeType });
      tags.push(imageCompressedTagOf(n, messages));
    }
  }
  return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef };
}

/** 统一规划直发图与合集子图的编号、压缩 block、末尾标签和 look fallback。
 *  编号标签始终带 inbound 路径（[图片#N inbound/…]）：模型可直接把路径填给
 *  draw / draw_remote 等吃图片引用的工具，读图本身不需要 look。 */
export async function planRoundImages(
  anchor: Pick<IncomingMessage, "images">,
  burst: readonly BurstMessage[],
  mediaRoot: string,
  inline: boolean,
  messages: MessageTable,
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForModelAsync,
  gifFramesOf?: (file: string, maxFrames: number) => GifFramePlan | null | Promise<GifFramePlan | null>,
  backgroundLines?: readonly { text: string }[],
  chatRoot?: string,
  matchSameSent?: MatchSameSentFn,
): Promise<RoundImagePlan> {
  const distinct: string[] = [];
  const seen = new Set<string>();
  const push = (ref: string): void => {
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      distinct.push(ref);
    }
  };
  for (const image of anchor.images) push(image.ref);
  for (const line of burst) for (const match of line.text.matchAll(IMAGE_REF_PATTERN)) push(match[1] ?? "");
  // 被引消息的图（2026-11-05）：回复一张图说「收图」时，图只存在于 quoted.images 里；
  // 不纳入本轮编号就既不会 inline、也不会触发 look 提示。
  for (const line of burst) for (const ref of line.quoted?.images ?? []) push(ref);
  for (const line of burst) {
    for (const attachment of [line.forward, line.quoted?.forward]) {
      if (!attachment) continue;
      for (const child of attachment.children) for (const ref of child.images) push(ref);
    }
  }
  // 本轮一并注入的未读背景消息里的图（先发图、下一条再 @鱼）：排在直发图之后，保证直发图优先占额
  for (const line of backgroundLines ?? []) {
    for (const match of line.text.matchAll(IMAGE_REF_PATTERN)) push(match[1] ?? "");
  }

  const { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef } = await planInlineImages(
    distinct,
    mediaRoot,
    inline,
    messages,
    shrink,
    gifFramesOf,
    chatRoot || matchSameSent ? { ...(chatRoot ? { chatRoot } : {}), ...(matchSameSent ? { matchSameSent } : {}) } : undefined,
  );

  // look 提示只在 fallback 模式出现（inline 模式下 look 已被机械锁死，提示反而误导）：
  // inline 时未编号的图（超 8 张、缺文件）就是「看不了」，模型没必要去调一个必被拒的工具
  let lookHint = false;
  if (!inline) {
    for (const line of burst) {
      for (const match of line.text.matchAll(IMAGE_REF_PATTERN)) {
        const ref = match[1] ?? "";
        if (ref && !ref.toLowerCase().endsWith(".gif") && !numbers.has(ref)) lookHint = true;
      }
      // 被引图没有别的读取路径（直发 GIF 有静默收图轮，引用图没有），GIF 也给 look 提示
      for (const ref of line.quoted?.images ?? []) {
        if (ref && !numbers.has(ref)) lookHint = true;
      }
      for (const attachment of [line.forward, line.quoted?.forward]) {
        if (!attachment) continue;
        for (const child of attachment.children) {
          for (const ref of child.images) {
            if (ref && !ref.toLowerCase().endsWith(".gif") && !numbers.has(ref)) lookHint = true;
          }
        }
      }
    }
    for (const line of backgroundLines ?? []) {
      for (const match of line.text.matchAll(IMAGE_REF_PATTERN)) {
        const ref = match[1] ?? "";
        if (ref && !ref.toLowerCase().endsWith(".gif") && !numbers.has(ref)) lookHint = true;
      }
    }
  }

  const rewritten = burst.map((line) => {
    let text = line.text;
    const tagRefs = new Set<string>([...numbers.keys(), ...sameSentByRef.keys()]);
    for (const ref of tagRefs) {
      const needle = `[图片 ${ref}]`;
      if (!text.includes(needle)) continue;
      const n = numbers.get(ref);
      const same = sameSentByRef.get(ref);
      const tag = n !== undefined
        ? (gifFrames.get(ref) !== undefined
          ? gifTagOf(n, ref, gifFrames.get(ref)!, messages, same)
          : imageTagOf(n, ref, messages, same))
        : plainImageTagOf(ref, messages, same);
      text = text.split(needle).join(tag);
    }
    const forward = line.forward ? rewriteForwardImages(line.forward, numbers, gifFrames, messages, sameSentByRef) : undefined;
    const quotedForward = line.quoted?.forward ? rewriteForwardImages(line.quoted.forward, numbers, gifFrames, messages, sameSentByRef) : undefined;
    if (text === line.text && forward === undefined && quotedForward === undefined) return line;
    return {
      ...line,
      text,
      ...(forward !== undefined && forward !== line.forward ? { forward } : {}),
      ...(quotedForward !== undefined && quotedForward !== line.quoted?.forward && line.quoted
        ? { quoted: { ...line.quoted, forward: quotedForward } }
        : {}),
    };
  });

  return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef, lookHint, messages: rewritten };
}

/** 私聊轮可做图片规划锚点的最小形状（QQ IncomingMessage 与平台无关 ChannelMessage 都满足）。 */
export type PrivateRoundAnchor = Pick<
  BurstMessage,
  "text" | "userId" | "nickname" | "mentionsBot" | "replyIds" | "quoted" | "forward" | "messageId" | "arrivalSeq"
> & { images: readonly IncomingMessage["images"][number][] };

/**
 * 私聊轮（单条消息即整轮）的图片规划：与群聊 flushBurst 走同一条 planRoundImages 管线——inline 模式把
 * 直发图 / 引用图 / 被引合集子图统一换成 [图片#N] 编号 + 末尾压缩图标签与 image block，主模型直读；
 * fallback 模式保留 [图片 inbound/…] 并给 look 提示。返回重写后的 anchor（正文与引用里的图已换编号），
 * 供 withContext 的私聊分支渲染（引用原文按 imageNumbers 对齐）。平台无关：QQ / 微信私聊一视同仁。
 */
export async function planPrivateRoundImages<M extends PrivateRoundAnchor>(
  anchor: M,
  mediaRoot: string,
  inline: boolean,
  messages: MessageTable,
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForModelAsync,
  chatRoot?: string,
  matchSameSent?: MatchSameSentFn,
): Promise<RoundImagePlan & { anchor: M }> {
  // 单条消息即整轮：planRoundImages 只读 text / quoted / forward，at 只是 BurstMessage 的必填形态位
  const line: BurstMessage = { ...anchor, at: 0 };
  const plan = await planRoundImages(
    anchor,
    [line],
    mediaRoot,
    inline,
    messages,
    shrink,
    undefined,
    undefined,
    chatRoot,
    matchSameSent,
  );
  // planRoundImages 没改动时返回的是我们传入的 line：此时 anchor 原样透传（引用相等）
  const rewrittenLine = plan.messages[0];
  if (rewrittenLine === undefined || rewrittenLine === line) return { ...plan, anchor };
  const rewritten: M = {
    ...anchor,
    text: rewrittenLine.text,
    ...(rewrittenLine.forward !== undefined ? { forward: rewrittenLine.forward } : {}),
    ...(rewrittenLine.quoted !== undefined ? { quoted: rewrittenLine.quoted } : {}),
  };
  return { ...plan, anchor: rewritten };
}
