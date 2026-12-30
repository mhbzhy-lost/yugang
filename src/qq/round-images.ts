/** 一轮消息的图片输入规划：真实生产拼装入口，供宿主与权威模板机械测试共用。 */
import { requireMessage } from "../prompt/index.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { resolveChatOrLegacyReadable } from "../channel/chat-sandbox.ts";
import type { IncomingMessage } from "./onebot.ts";
import type { BurstMessage } from "../channel/debounce.ts";
import { extractGifFramesAsync, type GifFramePlan } from "../media/gif-frames.ts";
import { inlineImageOfAsync, shrinkForInlineAsync, type ShrinkResult } from "../media/shrink-image.ts";
import type { OcrClassification } from "../media/ocr.ts";
import {
  gifCompressedTagOf,
  gifTagOf,
  imageCompressedTagOf,
  imageTagOf,
  ocrImageBlockOf,
  ocrImageTagOf,
  ocrSupplementBlockOf,
  plainImageTagOf,
  type ForwardAttachment,
  type MessageTable,
  type OcrInlineEntry,
  type SameAsSentMeta,
} from "./model-input.ts";

export type { OcrInlineEntry } from "./model-input.ts";
export type MatchSameSentFn = (realPath: string) => Promise<SameAsSentMeta | undefined>;
export type OcrLookupFn = (realPath: string) => Promise<OcrClassification | undefined>;

export const INLINE_OCR_MAX_BLOCKS = 4;
export const INLINE_OCR_TOTAL_MAX_CHARS = 6000;
/** 混合图辅助 OCR 块的硬上限（纯文本块另算 INLINE_OCR_MAX_BLOCKS）。 */
export const INLINE_OCR_SUPPLEMENT_MAX_BLOCKS = 4;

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
  /** 高置信纯文本图免 base64 内联后的 OCR 文本表与围栏内附件块。 */
  ocrTexts: ReadonlyMap<string, OcrInlineEntry>;
  ocrAttachments: readonly string[];
  lookHint: boolean;
  messages: BurstMessage[];
}

function rewriteForwardImages(
  forward: ForwardAttachment,
  numbers: ReadonlyMap<string, number>,
  gifFrames: ReadonlyMap<string, number>,
  messages: MessageTable,
  sameSentByRef?: ReadonlyMap<string, SameAsSentMeta>,
  ocrTexts?: ReadonlyMap<string, OcrInlineEntry>,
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
      if (ref.length > 0 && ocrTexts?.has(ref)) return ocrImageTagOf(ref, messages, same);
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
  ocrTexts?: ReadonlyMap<string, OcrInlineEntry>,
): ForwardAttachment {
  return rewriteForwardImages(forward, numbers, gifFrames, messages, sameSentByRef, ocrTexts);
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
  /** 高置信纯文本图免 base64 内联后的 OCR 文本表与围栏内附件块。 */
  ocrTexts: ReadonlyMap<string, OcrInlineEntry>;
  ocrAttachments: readonly string[];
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
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForInlineAsync,
  gifFramesOf?: (file: string, maxFrames: number) => GifFramePlan | null | Promise<GifFramePlan | null>,
  limits?: InlineImageLimits & { chatRoot?: string; matchSameSent?: MatchSameSentFn; lookupOcr?: OcrLookupFn },
): Promise<InlineImagePlan> {
  const numbers = new Map<string, number>();
  const blocks: RoundImageBlock[] = [];
  const tags: string[] = [];
  const gifFrames = new Map<string, number>();
  const sameSentByRef = new Map<string, SameAsSentMeta>();
  const ocrTexts = new Map<string, OcrInlineEntry>();
  const ocrAttachments: string[] = [];
  const supplementByRef = new Map<string, { text: string; truncated: boolean }>();
  const chatRoot = limits?.chatRoot;
  const matchSameSent = limits?.matchSameSent;
  const lookupOcr = limits?.lookupOcr;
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
  if (!inline) return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef, ocrTexts, ocrAttachments };
  const maxImages = limits?.maxImages ?? INLINE_IMAGE_MAX;
  const maxGifFrames = limits?.maxGifFrames ?? GIF_MAX_FRAMES;
  const extractGif = gifFramesOf ?? ((file: string, maxFrames: number) => extractGifFramesAsync(file, maxFrames, { shrink }));
  // 围栏 + 视觉/OCR 独立名额：普通图优先占 maxImages base64 名额；超 OCR 块数或码点预算的纯文本图
  // 暂存至 overflowPureText，若普通图未占满 maxImages 则用剩余视觉名额回退 base64，绝不静默丢失。
  const eligible: Array<{ ref: string; file: string }> = [];
  const overflowPureText: Array<{ ref: string; file: string }> = [];
  let remainingOcrChars = INLINE_OCR_TOTAL_MAX_CHARS;
  const seenRefs = new Set<string>();
  for (const ref of refs) {
    if (!ref || seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    const file = resolveInlineImageRef(ref, mediaRoot, chatRoot);
    if (file === null) continue;
    if (lookupOcr && !ref.toLowerCase().endsWith(".gif")) {
      let ocr: OcrClassification | undefined;
      try {
        ocr = await lookupOcr(file);
      } catch {
        ocr = undefined;
      }
      if (ocr?.pureText && ocr.inlineText.length > 0) {
        if (ocrTexts.size < INLINE_OCR_MAX_BLOCKS && remainingOcrChars > 0) {
          const chars = [...ocr.inlineText];
          const overBudget = chars.length > remainingOcrChars;
          const text = overBudget ? chars.slice(0, remainingOcrChars).join("") : ocr.inlineText;
          const truncated = ocr.truncated || overBudget;
          remainingOcrChars -= Math.min(chars.length, remainingOcrChars);
          ocrTexts.set(ref, { text, truncated });
          ocrAttachments.push(ocrImageBlockOf(ref, text, truncated, messages));
        } else {
          overflowPureText.push({ ref, file });
        }
        continue;
      }
      if (ocr && !ocr.pureText && typeof ocr.supplementText === "string" && ocr.supplementText.length > 0) {
        supplementByRef.set(ref, { text: ocr.supplementText, truncated: ocr.supplementTruncated === true });
      }
    }
    if (eligible.length < maxImages) eligible.push({ ref, file });
  }
  for (const item of overflowPureText) {
    if (eligible.length >= maxImages) break;
    eligible.push(item);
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
  let supplementBlocks = 0;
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
      // 只对已成功编号的静态图补辅助块：shrink 失败 / maxImages 溢出的图绝不留下悬空 #n
      const supplement = supplementByRef.get(item.ref);
      if (supplement && supplementBlocks < INLINE_OCR_SUPPLEMENT_MAX_BLOCKS && remainingOcrChars > 0) {
        const chars = [...supplement.text];
        const overBudget = chars.length > remainingOcrChars;
        const text = overBudget ? chars.slice(0, remainingOcrChars).join("") : supplement.text;
        const truncated = supplement.truncated || overBudget;
        remainingOcrChars -= Math.min(chars.length, remainingOcrChars);
        supplementBlocks += 1;
        ocrAttachments.push(ocrSupplementBlockOf(n, text, truncated, messages));
      }
    }
  }
  return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef, ocrTexts, ocrAttachments };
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
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForInlineAsync,
  gifFramesOf?: (file: string, maxFrames: number) => GifFramePlan | null | Promise<GifFramePlan | null>,
  backgroundLines?: readonly { text: string }[],
  chatRoot?: string,
  matchSameSent?: MatchSameSentFn,
  lookupOcr?: OcrLookupFn,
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

  const { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef, ocrTexts, ocrAttachments } = await planInlineImages(
    distinct,
    mediaRoot,
    inline,
    messages,
    shrink,
    gifFramesOf,
    chatRoot || matchSameSent || lookupOcr
      ? {
          ...(chatRoot ? { chatRoot } : {}),
          ...(matchSameSent ? { matchSameSent } : {}),
          ...(lookupOcr ? { lookupOcr } : {}),
        }
      : undefined,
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
    const tagRefs = new Set<string>([...numbers.keys(), ...sameSentByRef.keys(), ...ocrTexts.keys()]);
    for (const ref of tagRefs) {
      const needle = `[图片 ${ref}]`;
      if (!text.includes(needle)) continue;
      const n = numbers.get(ref);
      const same = sameSentByRef.get(ref);
      const tag = n !== undefined
        ? (gifFrames.get(ref) !== undefined
          ? gifTagOf(n, ref, gifFrames.get(ref)!, messages, same)
          : imageTagOf(n, ref, messages, same))
        : (ocrTexts.has(ref) ? ocrImageTagOf(ref, messages, same) : plainImageTagOf(ref, messages, same));
      text = text.split(needle).join(tag);
    }
    const forward = line.forward ? rewriteForwardImages(line.forward, numbers, gifFrames, messages, sameSentByRef, ocrTexts) : undefined;
    const quotedForward = line.quoted?.forward ? rewriteForwardImages(line.quoted.forward, numbers, gifFrames, messages, sameSentByRef, ocrTexts) : undefined;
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

  return { numbers, blocks, tags, gifFrames, verifiedRefs, sameSentByRef, ocrTexts, ocrAttachments, lookHint, messages: rewritten };
}

