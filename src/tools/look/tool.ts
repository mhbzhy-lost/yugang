/**
 * look —— 看群里的一张图。
 *
 * 没有通用 read：只能看媒体目录里的图片，而且一轮最多两张。
 * 图是被 QQ 适配器落到 <mediaRoot>/inbound/ 的，进站文本里会带 inbound/xxx.png 这个引用。
 *
 * meme-inbox/（主人本地待收目录）不是普通媒体：只有「本轮触发是主人」且「这张在本轮
 * meme_import 清单里」才允许读。普通那两张额度不能拿来授权读 inbox——额度是看群图用的，
 * 不是读本地目录用的。
 *
 * 导入轮：额度 = 本轮清单张数（上限 50），逐张一次，看过的记进清单供 meme_add 核对；
 * 没登记的一律不看。这仍不是任意文件读取：目录固定、身份固定、清单只活一轮。
 *
 * 图不进主会话：look 内部用独立请求让视觉模型把图描述成文字，只把描述返回给主会话，
 * 主会话 transcript 从头到尾都是纯文本（缓存前缀稳定，也不反复撞网关的视觉管线）。
 *
 * 导入轮的清单状态只有 meme_import/shared.ts 一份，这里只读取与回写「已看过」。
 * 说明文字与参数 Schema 唯一来自 TOOL.md manifest（factory 只消费它，不再有第二份运行时定义）。
 */
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep, extname, relative } from "node:path";
import { LiveDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { renderTemplate, requireMessage } from "../../prompt/index.ts";

import { tryLookOcrDirect } from "./ocr-shortcut.ts";
import { sanitizeExternalText } from "../../external/sanitize.ts";
import { describeImage, isDescribeFiltered } from "../../media/describe.ts";
import { readBoundedFile, sniffImageMagic } from "../../media/image-ops.ts";
import { shrinkForModelAsync } from "../../media/shrink-image.ts";
import { extractGifFramesAsync } from "../../media/gif-frames.ts";
import { checkMemeSource } from "../../media/meme-store.ts";
import { DEFAULT_LIMITS } from "../../egress/policy.ts";
import { resolveOutboundTarget } from "../../egress/policy.ts";
import { isQuoteForced, throwIfSayCancelled, type OutboundPayload } from "../say-shared.ts";
import { OutboxDoc } from "../../store.ts";
import { manifestParameters, toolFullDescription } from "../manifest.ts";
import type { ToolManifest, ToolPackageDeps } from "../types.ts";
import { ScopeStateTable, scopeOf, type ScopeState } from "../kernel-scope.ts";
import { fenceReadablePath, isTriggeredByMaster } from "../fs-shared.ts";
import { DATA_HOME } from "../../paths.ts";
import { MEME_IMPORT_MAX, memeImportHas, memeImportLookLimit, memeImportLooked, memeImportLookedCount, memeImportMarkLooked } from "../meme_import/shared.ts";

/** args 静态类型：与 TOOL.md 的参数 Schema 一一对应；运行时 Schema 只有 manifest 这一份。 */
interface LookArgs {
  ref: string;
  mode?: "view" | "metadata";
}

/** 视觉描述进主会话前的清洗上限（码点）：describe 的 maxTokens 为 1500，正常两三句话远到不了，只防失控长文。 */
const DESCRIBED_TEXT_MAX = 2000;

/** 主模型直读模式下 look 直返图块的单轮额度：调用次数与图块数各计一次，超出即拒（不消耗额度）。 */
export const LOOK_ROUND_MAX = 4;
export const LOOK_ROUND_MAX_BLOCKS = 8;
/**
 * inline 直返回退原字节的上限（审查 F-dac79107c472）：`shrinkForModelAsync` 非 `too_large` 失败时只对小图兼容回退，
 * 超过 4 MiB 的未压缩原图一律按 `look_type` 拒绝，绝不把接近 `maxMediaBytes`（32 MiB）的原字节塞进主模型上下文。
 */
export const LOOK_INLINE_RAW_FALLBACK_MAX_BYTES = 4 * 1024 * 1024;

let gifFramesForTest: typeof extractGifFramesAsync | null = null;
/** 仅测试用：替换动图抽帧实现（本机不一定有 ffmpeg，单测需要确定性）。 */
export function setLookGifFramesForTest(fn: typeof extractGifFramesAsync | null): void {
  gifFramesForTest = fn;
}

interface DirectBudget extends ScopeState {
  calls: number;
  blocks: number;
}

/** 看图快捷开关：主人 /关看图 后置位（var/look-off.marker），重启保持；网关视觉管线不稳时止损用。 */
const LOOK_OFF_MARKER = join(DATA_HOME, "look-off.marker");
let lookDisabled = existsSync(LOOK_OFF_MARKER);
export function isLookDisabled(): boolean {
  return lookDisabled;
}
export function setLookDisabled(off: boolean): void {
  lookDisabled = off;
  try {
    if (off) writeFileSync(LOOK_OFF_MARKER, String(Date.now()));
    else rmSync(LOOK_OFF_MARKER, { force: true });
  } catch {
    /* 标记写不进去也不影响内存开关 */
  }
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** 扩展名 → 魔数嗅探应有的真实格式（.jpg/.jpeg 同义）；魔数与扩展名对不上就拒。 */
const SNIFF_EXT: Record<string, string> = {
  ".png": "png",
  ".jpg": "jpg",
  ".jpeg": "jpg",
  ".gif": "gif",
  ".webp": "webp",
};

export function createLookTool(manifest: ToolManifest, deps: ToolPackageDeps): ToolRegistration {
  const root = resolve(deps.mediaRoot);
  const directScopes = new ScopeStateTable<DirectBudget>();
  const inboxDir = resolve(root, "meme-inbox");
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;

  return defineTool({
    name: manifest.name,
    description: toolFullDescription(manifest),
    callers: ["model"],
    parameters: manifestParameters<LookArgs>(manifest),
    execute: async (args, api, context) => {
      const metadata = args.mode === "metadata";
      const convId = String(api.conversationId);
      if (!metadata && lookDisabled) {
        return { output: [{ type: "text", text: requireMessage(deps.prompts.messages, "look_cmd_off") }] };
      }
      const ref = args.ref.trim().replace(/^\[|\]$/g, "").replace(/^sandbox:/, "");
      const chatKey = deps.chatKeyOf?.(convId) ?? deps.sessionScopeOf?.(convId)?.chatKey;
      const inInboxLexical = ref.replaceAll("\\", "/").replace(/^(\.\/)+/, "").split("/")[0]?.toLowerCase() === "meme-inbox";
      let targetRoot = root;
      let full = resolve(root, ref);
      let inInbox = false;
      if (inInboxLexical) {
        inInbox = full === inboxDir || full.startsWith(inboxDir + sep);
        if (!inInbox) throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_outside"), { ref }));
      } else {
        const target = resolveOutboundTarget({
          ...(deps.sandboxRoot !== undefined ? { sandboxRoot: deps.sandboxRoot } : {}),
          mediaRoot: root,
          ...(chatKey !== undefined ? { chatKey } : {}),
          relPath: ref,
        });
        if (!target.ok) {
          const key = target.reason === "missing" ? "look_missing" : "look_outside";
          throw new Error(renderTemplate(deps.prompts.messages[key] ?? "{{ref}}", { ref }));
        }
        targetRoot = target.root;
        full = target.full;
      }

      const localRef = relative(targetRoot, full).split(sep).join("/");
      const mime = MIME[extname(full).toLowerCase()];
      if (!mime) throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_type"), { ref }));
      if (metadata && mime !== "image/png") {
        throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_metadata_invalid"), { ref }));
      }
      {
        // 导入轮：只认本轮 meme_import 清单里、且本轮触发是主人的 inbox 图，额度按清单张数（上限 50）；
        // 其余一律按普通轮 2 张。inbox 不是普通媒体，那两张额度不能拿来授权读它。
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const round = live?.run?.inputs?.[0];
        const roundId = round === undefined ? undefined : String(round);
        const trigger = round === undefined ? undefined : deps.triggerOf?.(round);
        const byMaster = isTriggeredByMaster(deps, String(api.conversationId), trigger);
        // 主模型直读（2026-12-22 回溯瘦身，替代原先的机械锁）：普通看图把压缩图块直接附在工具结果里；
        // 本轮已经 inline 附上的图不必再看。metadata 是纯本地 PNG 头解析，不经过视觉模型，不走这条路。
        // inline 与否按该会话生效的 main / vision 比对（models.byGroup）：跟着会话的 chatKey 走。
        const inlineOn = !metadata && deps.inlineVisionOn?.(deps.chatKeyOf?.(convId)) === true;
        const scope = round === undefined ? undefined : scopeOf(String(api.conversationId), round);
        if (inlineOn && scope !== undefined && deps.roundInlineRefsOf?.(round)?.has(localRef)) {
          throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_already_inline"), { ref }));
        }

        if (inInbox) {
          // 两道闸都是机械判定：主人与否看本轮触发，清单看当前 LiveDoc 的 round
          if (!byMaster) throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_inbox_master"), { ref }));
          if (roundId === undefined || !memeImportHas(roundId, localRef)) {
            throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_inbox_outside"), { ref }));
          }
          // 读之前再把来源验一遍（lstat/realpath/大小/文件头）：登记后被换成链接也读不到
          if (!checkMemeSource(root, localRef, maxBytes).ok) {
            throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_missing"), { ref }));
          }
        }

        if (metadata) {
          // 与普通 look 同一道读取前机械闸：realpath 围栏 + maxMediaBytes + 魔数（这里只认 PNG）。
          const { bytes } = readLookImage(targetRoot, full, ref, maxBytes, deps.prompts.messages, true);
          const text = formatPngMetadata(
            bytes, localRef, requireMessage(deps.prompts.messages, "look_metadata_empty"), requireMessage(deps.prompts.messages, "look_metadata_invalid"),
            { positive: requireMessage(deps.prompts.messages, "look_prompt_positive"), negative: requireMessage(deps.prompts.messages, "look_prompt_negative") });
          const items = splitOutboundText(text, requireMessage(deps.prompts.messages, "look_outbound_truncated"));
          const hash = createHash("sha256").update(bytes).digest("hex");
          const ts = Date.now();
          // 幂等键不依赖 api.callId（每次调用/每代都换，重放会重复发）：
          // 会话 + 本轮轮标识（run.inputs[0]，跨 generation 不变）+ 内容 hash 稳定派生。
          const key = `${api.conversationId}:look-metadata:${roundId === undefined ? "-" : String(roundId)}:${hash.slice(0, 32)}`;
          const payload: OutboundPayload = {
            items,
            quote: true,
            ...(trigger?.messageId !== undefined ? { quoteId: trigger.messageId } : {}),
            ...(trigger ? { quoteForce: isQuoteForced(trigger) } : {}),
            at: ts,
            key,
          };
          // 机械直发（同宿主 fish.enqueue 语义，src/fish/output.ts）：只入 outbox，不写
          // fish.outbound transcript entry——正文不进 active context / compact / memory / 普通历史；
          // 不经 say_*、不占开口额度。发送仍走唯一出口 drain → emit（幂等表按 key 去重）。
          throwIfSayCancelled(context);
          await api.commit(async (tx) => {
            throwIfSayCancelled(context);
            const box = await tx.doc(OutboxDoc, api.conversationId);
            box.queue.push({ ...payload, status: "queued", attempts: 0 });
          }, context);
          throwIfSayCancelled(context);
          // 机械审计摘要：只有 ref/条数/长度/hash/key，正文不落 transcript、也不进日志。
          console.log(`[鱼缸] look metadata ref=${localRef} items=${items.length} chars=${text.length} hash=${hash.slice(0, 32)} key=${key}`);
          return { output: [{ type: "text", text: requireMessage(deps.prompts.messages, "look_metadata_sent") }] };
        }

        const importing = inInbox && roundId !== undefined && memeImportHas(roundId, localRef);
        // 导入轮：只认本轮 meme_import 清单里、且本轮触发是主人的 inbox 图，额度按清单张数（上限 50）；
        // 普通看图没有额度
        if (importing && roundId !== undefined) {
          // 看过的重复看不占额度（也不重复花视觉调用）：直接让它去 meme_add
          if (memeImportLooked(roundId, localRef)) {
            throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_import_seen"), { ref: localRef }));
          }
          const importCap = Math.min(memeImportLookLimit(roundId) ?? MEME_IMPORT_MAX, MEME_IMPORT_MAX);
          if (memeImportLookedCount(roundId) >= importCap) {
            throw new Error(
              renderTemplate(requireMessage(deps.prompts.messages, "look_import_used"), {
                count: String(importCap),
                limit: String(importCap),
                ref: localRef,
              }),
            );
          }
        }

        // 直返额度按轮计（拿不到轮标识就不计）：先占次数再做事，后面因图块数被拒时退回。
        const budget =
          inlineOn && scope !== undefined
            ? directScopes.resolve(String(api.conversationId), scope.scopeKey, () => ({ scopeKey: scope.scopeKey, calls: 0, blocks: 0 }))
            : undefined;
        if (budget !== undefined && budget.calls >= LOOK_ROUND_MAX) {
          throw new Error(
            renderTemplate(requireMessage(deps.prompts.messages, "look_round_limit"), {
              calls: String(LOOK_ROUND_MAX),
              blocks: String(LOOK_ROUND_MAX_BLOCKS),
            }),
          );
        }
        if (budget !== undefined) budget.calls += 1;
        // 与 metadata 同一道读取前机械闸：realpath 围栏 + maxMediaBytes + 魔数核对扩展名。
        const read = readLookImage(targetRoot, full, ref, maxBytes, deps.prompts.messages, false);
        if (inlineOn) {
          const images: { type: "image"; data: string; mimeType: string }[] = [];
          let label = "";
          if (read.mime === "image/gif") {
            const plan = await (gifFramesForTest ?? extractGifFramesAsync)(read.real, 4, { shrink: shrinkForModelAsync, signal: context.abortSignal });
            for (const frame of plan?.frames ?? []) images.push({ type: "image", data: frame, mimeType: "image/jpeg" });
            if (images.length > 0) label = renderTemplate(requireMessage(deps.prompts.messages, "look_direct_gif"), { ref, count: String(images.length) });
          }
          if (images.length === 0) {
            const shrunk = await shrinkForModelAsync({ file: read.real, signal: context.abortSignal });
            if (shrunk.ok) {
              images.push({ type: "image", data: shrunk.buffer.toString("base64"), mimeType: shrunk.mimeType });
            } else if (shrunk.reason === "too_large") {
              throw new Error(requireMessage(deps.prompts.messages, "look_type"));
            } else if (read.bytes.byteLength > LOOK_INLINE_RAW_FALLBACK_MAX_BYTES) {
              throw new Error(requireMessage(deps.prompts.messages, "look_type"));
            } else {
              images.push({ type: "image", data: read.bytes.toString("base64"), mimeType: read.mime });
            }
            label = renderTemplate(requireMessage(deps.prompts.messages, "look_direct"), { ref });
          }
          if (budget !== undefined) {
            if (budget.blocks + images.length > LOOK_ROUND_MAX_BLOCKS) {
              budget.calls -= 1;
              throw new Error(
                renderTemplate(requireMessage(deps.prompts.messages, "look_round_limit"), {
                  calls: String(LOOK_ROUND_MAX),
                  blocks: String(LOOK_ROUND_MAX_BLOCKS),
                }),
              );
            }
            budget.blocks += images.length;
          }
          if (scope !== undefined) deps.noteRoundToolImage?.(round, String(api.callId));
          if (importing && roundId !== undefined) memeImportMarkLooked(roundId, localRef);
          return { output: [{ type: "text", text: label }, ...images] };
        }
        if (!importing && read.mime !== "image/gif") { const direct = await tryLookOcrDirect(deps, read.real, ref); if (direct) return direct; }
        // 复用统一静态图压缩管线（inline & look 共用：≤1280 原字节直通，>1280 按像素预算等比缩至 q88 JPEG）。
        // 压缩件只用于观看，不回写原文件。
        const shrunk = await shrinkForModelAsync({ file: read.real, signal: context.abortSignal });
        let data: string;
        let outMime: string;
        if (shrunk.ok) {
          data = shrunk.buffer.toString("base64");
          outMime = shrunk.mimeType;
        } else if (shrunk.reason === "too_large") {
          throw new Error(renderTemplate(requireMessage(deps.prompts.messages, "look_type"), { ref }));
        } else {
          data = read.bytes.toString("base64");
          outMime = mime;
        }

        // 图不进主会话：独立请求让模型把图描述成文字，只返回描述。
        // 描述失败（网关视觉管线间歇不稳）也不退回原图块——那会让图永久留在 transcript，
        // 拖垮之后每一轮；宁可这次看不了，让模型告诉用户稍后再看。
        throwIfSayCancelled(context);
        // 视觉角色按会话现解析（models.byGroup）：回调给了就盖过静态值。兜底必须用三元而不是 ??——
        // 回调返回 undefined 表示该群显式禁用兜底（vision_fallback: null），?? 会被静态全局值顶回来。
        const visionModel = deps.visionModelOf?.(convId) ?? deps.visionModel;
        const visionFallbackModel = deps.visionFallbackModelOf ? deps.visionFallbackModelOf(convId) : deps.visionFallbackModel;
        const visionFallbacks = deps.visionFallbacksOf ? deps.visionFallbacksOf(convId) : deps.visionFallbacks;
        const described = await describeImage(
          {
            models: deps.models,
            prompts: deps.prompts,
            visionModel,
            visionFallbackModel,
            ...(visionFallbacks !== undefined ? { visionFallbacks } : {}),
            ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          },
          data,
          outMime,
          context.abortSignal,
          // 主鱼聊天看图：先标图片类型（表情包 / 截图 / 照片插画）再描述，帮主鱼判断该不该顺着情绪接话；
          // draw 子代理 look 与 video 抽帧走同一 describeImage 内核但不传 override，仍用 look_describe
          deps.prompts.messages["look_describe_chat"],
        );
        throwIfSayCancelled(context);
        if (isDescribeFiltered(described)) {
          // 内容审核拒（主模型或兜底）：确定性失败，明确说这张看不了、可换一张，别让人等重试
          throw new Error(requireMessage(deps.prompts.messages, "look_filtered"));
        }
        if (!described.ok) {
          return { output: [{ type: "text", text: requireMessage(deps.prompts.messages, "look_unstable") }] };
        }
        // 视觉描述是外部不可信文本（图里 OCR 出的第三方 URL / 零宽 / bidi 都可能夹带）：进主会话前过基础清洗；
        // 链接不做登记（look 在 skipsSeenLinkHarvest 名单内），清洗不掉的 URL 也进不了出站白名单（F-493e7a68ff93）
        const describedText = sanitizeExternalText(described.text, { maxLen: DESCRIBED_TEXT_MAX });
        if (describedText.length === 0) {
          return { output: [{ type: "text", text: requireMessage(deps.prompts.messages, "look_unstable") }] };
        }
        // 真的看成了才打标（导入轮清单额度）：没描述成功不算「看过」（否则清单里的图永远 meme_add 不了）
        if (importing && roundId !== undefined) memeImportMarkLooked(roundId, localRef);
        return { output: [{ type: "text", text: describedText }] };
      }
    },
  });
}

/**
 * metadata 与普通 look 共用的读取前机械闸（fail-closed，两种模式同一份实现）：
 * realpath 围栏（拒符号链接/越界）→ 普通文件 + maxMediaBytes 上限 → 有界读取 →
 * 魔数核对扩展名。任何一环不过都以 tool 错误拒绝，绝不把越界/超限/伪装文件读进来。
 * 返回的 real 是解算后的真实路径，调用方以它继续压图/读取。
 */
export function readLookImage(
  root: string,
  full: string,
  ref: string,
  maxBytes: number,
  messages: Record<string, string>,
  pngOnly: boolean,
): { real: string; bytes: Buffer; mime: string } {
  const fence = fenceReadablePath(root, full);
  if (!fence.ok) {
    const key = fence.reason === "missing" ? "look_missing" : "look_outside";
    throw new Error(renderTemplate(requireMessage(messages, key), { ref }));
  }
  const real = fence.real;
  let size: number;
  try {
    size = statSync(real).size;
  } catch {
    throw new Error(renderTemplate(requireMessage(messages, "look_missing"), { ref }));
  }
  if (size > maxBytes) {
    throw new Error(renderTemplate(requireMessage(messages, "media_big"), { size: (size / 1048576).toFixed(1) }));
  }
  const bytes = readBoundedFile(real, maxBytes);
  if (!bytes) throw new Error(renderTemplate(requireMessage(messages, "look_missing"), { ref }));
  const ext = extname(real).toLowerCase();
  const mime = MIME[ext];
  const sniff = sniffImageMagic(bytes.subarray(0, 16));
  // 魔数必须与扩展名一致且是模型直收格式；metadata 只认 PNG。
  if (!mime || !sniff || sniff.convert || sniff.ext !== SNIFF_EXT[ext] || (pngOnly && sniff.ext !== "png")) {
    const key = pngOnly ? "look_metadata_invalid" : "look_type";
    throw new Error(renderTemplate(requireMessage(messages, key), { ref }));
  }
  return { real, bytes, mime };
}

type PngTextEntry = { keyword: string; text: string };
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** 输出边界：总长约 12000 字、单条 ≤1800、最多 8 条；原始块解码上限 512KB（容下完整 ComfyUI prompt JSON 同时防 zip bomb）。 */
const PNG_METADATA_TOTAL = 12_000;
const PNG_RAW_CHUNK_LIMIT = 512_000;
const PNG_RAW_TOTAL_LIMIT = 1_048_576;
const PNG_MAX_ENTRIES = 8;
const PNG_MAX_CHUNKS = 4096;
const OUTBOUND_ITEM_LIMIT = 1_800;
const OUTBOUND_MAX_ITEMS = 8;

/** 解压展开上限：zTXt/iTXt 的 inflate 带 maxOutputLength，zip bomb 撑不爆内存（超限抛错→跳过该块）。 */
function inflateBounded(data: Buffer): Buffer {
  return inflateSync(data, { maxOutputLength: PNG_RAW_CHUNK_LIMIT });
}

function decodePngText(bytes: Buffer): PngTextEntry[] | null {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  const entries: PngTextEntry[] = [];
  let offset = PNG_SIGNATURE.length;
  let total = 0;
  let chunks = 0;
  while (offset + 12 <= bytes.length && chunks < PNG_MAX_CHUNKS && entries.length < PNG_MAX_ENTRIES) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) return null;
    const data = bytes.subarray(start, end);
    offset = end + 4;
    chunks++;
    if (type === "tEXt") {
      const split = data.indexOf(0);
      if (split > 0) {
        const keyword = sanitizeMetadataText(data.subarray(0, split).toString("latin1")).slice(0, 79);
        const text = sanitizeMetadataText(data.subarray(split + 1).toString("utf8")).slice(0, PNG_RAW_CHUNK_LIMIT);
        entries.push({ keyword, text });
        total += text.length;
      }
    } else if (type === "zTXt") {
      const split = data.indexOf(0);
      if (split > 0 && data[split + 1] === 0) {
        try {
          const keyword = sanitizeMetadataText(data.subarray(0, split).toString("latin1")).slice(0, 79);
          const text = sanitizeMetadataText(inflateBounded(data.subarray(split + 2)).toString("utf8")).slice(0, PNG_RAW_CHUNK_LIMIT);
          entries.push({ keyword, text });
          total += text.length;
        } catch {
          /* 损坏/展开超限的单个压缩文本块不影响其它元数据。 */
        }
      }
    } else if (type === "iTXt") {
      const fields: Buffer[] = [];
      let cursor = 0;
      for (let i = 0; i < 5; i++) {
        const split = data.indexOf(0, cursor);
        if (split < 0) { cursor = -1; break; }
        fields.push(data.subarray(cursor, split));
        cursor = split + 1;
      }
      if (cursor >= 0 && fields.length === 5 && cursor <= data.length) {
        try {
          const compressed = fields[1][0] === 1;
          const raw = compressed ? inflateBounded(data.subarray(cursor)) : data.subarray(cursor);
          const keyword = sanitizeMetadataText(fields[0].toString("latin1")).slice(0, 79);
          const text = sanitizeMetadataText(raw.toString("utf8")).slice(0, PNG_RAW_CHUNK_LIMIT);
          entries.push({ keyword, text });
          total += text.length;
        } catch {
          /* 损坏/展开超限的单个压缩文本块不影响其它元数据。 */
        }
      }
    }
    if (total > PNG_RAW_TOTAL_LIMIT || type === "IEND") break;
  }
  return entries;
}

/** 不可见/控制字符（C0/C1、bidi、零宽、BOM、软连字符、不可见运算符、tag 字符）；
 *  保留 \n（可读换行），\r 与 \t 在 sanitize 里先归一。 */
const INVISIBLE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

function sanitizeMetadataText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(INVISIBLE_RE, "");
}

/** 敏感字段名（token/key/secret/password/cookie/authorization/access/refresh）：
 *  camelCase 先拆成 snake_case 再按词边界判定；PNG 文本块的 keyword/keywords 不是凭据。 */
function isSensitiveKey(key: string): boolean {
  const k = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (k === "keyword" || k === "keywords") return false;
  return /(?:^|[^a-z0-9])(?:token|key|secret|password|passwd|cookie|authorization|access|refresh)s?(?:[^a-z0-9]|$)/.test(k)
    || /(?:api_?key|access_?token|refresh_?token|secret_?key|private_?key|client_?secret)/.test(k);
}

/** 赋值形态（name=value / name: value，含 JSON 渲染形态）：字段名是否敏感交给 isSensitiveKey
 *  同一套判定（keyword 等非凭据字段不误伤），只遮蔽值，保留字段名与可读换行。 */
const ASSIGN_RE = /(["']?)([A-Za-z0-9_.-]+)\1([ \t]*[:=][ \t]*)("[^"]*"|'[^']*'|[^\s,;]+)/g;

/** 本机绝对路径遮蔽：引号内整条（含空格）优先，再裸 POSIX / Windows 盘符 / UNC；
 *  lookbehind 避开 URL（https://…）与相对路径（inbound/…），ref 行保持可读。 */
function maskSensitiveText(text: string): string {
  return text
    .replace(ASSIGN_RE, (match, q: string, name: string, sep: string) =>
      isSensitiveKey(name) ? `${q}${name}${q}${sep}[masked]` : match)
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi, "Bearer [masked]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, "[masked]")
    .replace(/(["'])(\/[^\n"']*|[A-Za-z]:\\[^\n"']*|\\\\[^\n"']*)\1/g, (_m, q: string) => `${q}[path]${q}`)
    .replace(/(?<![\w:/])\/[^\s"'<>|]*/g, "[path]")
    .replace(/\b[A-Za-z]:\\[^\s"'<>|]*/g, "[path]")
    .replace(/\\\\[^\s"'<>|]*/g, "[path]");
}

function isNodeLink(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length >= 2 && (typeof value[0] === "string" || typeof value[0] === "number");
}

function extractA1111Positive(text: string): string | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  let cut = cleaned;
  const negIdx = cut.search(/\r?\nNegative prompt:/i);
  if (negIdx >= 0) cut = cut.slice(0, negIdx);
  const stepsIdx = cut.search(/\r?\nSteps:\s*\d+/i);
  if (stepsIdx >= 0) cut = cut.slice(0, stepsIdx);
  const out = cut.trim();
  return out.length > 0 ? out : null;
}

function extractA1111Negative(text: string): string | null {
  const match = /\r?\nNegative prompt:\s*([\s\S]*?)(?=\r?\nSteps:\s*\d+|$)/i.exec(text);
  if (!match) return null;
  const out = (match[1] ?? "").trim();
  return out.length > 0 ? out : null;
}

function extractNovelAiPositive(commentJson: string): string | null {
  try {
    const obj = JSON.parse(commentJson) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    if (typeof obj.prompt === "string" && obj.prompt.trim()) return obj.prompt.trim();
    const v4 = obj.v4_prompt as { caption?: { base_caption?: unknown } } | undefined;
    if (typeof v4?.caption?.base_caption === "string" && v4.caption.base_caption.trim()) {
      return v4.caption.base_caption.trim();
    }
  } catch { /* 非 JSON 忽略 */ }
  return null;
}

function extractNovelAiNegative(commentJson: string): string | null {
  try {
    const obj = JSON.parse(commentJson) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    if (typeof obj.uc === "string" && obj.uc.trim()) return obj.uc.trim();
    const v4 = obj.v4_negative_prompt as { caption?: { base_caption?: unknown } } | undefined;
    if (typeof v4?.caption?.base_caption === "string" && v4.caption.base_caption.trim()) {
      return v4.caption.base_caption.trim();
    }
  } catch { /* 非 JSON 忽略 */ }
  return null;
}

const COMFY_SAMPLER_CLASSES = new Set([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
  "CFGGuider",
  "DualCFGGuider",
  "BasicGuider",
]);

function extractComfyPositive(promptJson: string): string | null {
  let graph: Record<string, unknown>;
  try {
    const parsed = JSON.parse(promptJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    graph = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  type ComfyNode = { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
  const nodeOf = (id: string | number): ComfyNode | undefined => {
    const raw = graph[String(id)];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ComfyNode) : undefined;
  };

  // 从采样器/引导器的 positive（或 guider）入口反向追踪所有正向文本节点，严禁走 negative 边
  const queue: string[] = [];
  for (const raw of Object.values(graph)) {
    const node = raw as ComfyNode;
    if (!node || typeof node !== "object" || !node.inputs) continue;
    const ct = node.class_type ?? "";
    const isSampler = COMFY_SAMPLER_CLASSES.has(ct) || /sampler|guider/i.test(ct);
    if (!isSampler) continue;
    for (const key of ["positive", "guider", "conditioning"]) {
      const val = node.inputs[key];
      if (isNodeLink(val)) queue.push(String(val[0]));
    }
  }

  const visited = new Set<string>();
  const positives: string[] = [];
  const pushUnique = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return;
    if (!positives.includes(trimmed)) positives.push(trimmed);
  };

  const resolveStringInput = (val: unknown, depth = 0): void => {
    if (depth > 8) return;
    if (typeof val === "string") {
      pushUnique(val);
      return;
    }
    if (isNodeLink(val)) {
      const targetId = String(val[0]);
      if (visited.has(targetId)) return;
      visited.add(targetId);
      const target = nodeOf(targetId);
      if (!target?.inputs) return;
      for (const [k, v] of Object.entries(target.inputs)) {
        if (/negative|neg/i.test(k)) continue;
        if (typeof v === "string" && /^(text|prompt|positive|string|value|clip_l|t5xxl|caption|string_[a-z0-9]+)$/i.test(k)) {
          pushUnique(v);
        } else if (isNodeLink(v) && !/model|clip|vae|latent|image|mask/i.test(k)) {
          resolveStringInput(v, depth + 1);
        }
      }
    }
  };

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeOf(id);
    if (!node?.inputs) continue;
    const ct = node.class_type ?? "";
    const isTextNode = /TextEncode|Prompt|String|Capgen/i.test(ct);
    for (const [k, v] of Object.entries(node.inputs)) {
      if (/negative|neg/i.test(k)) continue;
      if (isTextNode && /^(text|prompt|positive|clip_l|t5xxl|caption|string|value|text_[a-z0-9]+)$/i.test(k)) {
        resolveStringInput(v, 0);
      } else if (isNodeLink(v) && /^(conditioning|conditioning_\d+|positive|guider|text|prompt|string|string_[a-z0-9]+)$/i.test(k)) {
        queue.push(String(v[0]));
      }
    }
  }

  // 兜底：无标准采样器边时，扫描标题或字段明确标示 positive 的文本节点
  if (positives.length === 0) {
    for (const raw of Object.values(graph)) {
      const node = raw as ComfyNode;
      if (!node || typeof node !== "object" || !node.inputs) continue;
      const title = node._meta?.title ?? "";
      if (/negative|负向/i.test(title)) continue;
      if (typeof node.inputs.positive === "string") pushUnique(node.inputs.positive);
      else if (/CLIPTextEncode/i.test(node.class_type ?? "") && /positive|正向/i.test(title) && typeof node.inputs.text === "string") {
        pushUnique(node.inputs.text);
      }
    }
  }

  return positives.length > 0 ? positives.join("\n") : null;
}

function extractComfyNegative(promptJson: string): string | null {
  let graph: Record<string, unknown>;
  try {
    const parsed = JSON.parse(promptJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    graph = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  type ComfyNode = { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
  const nodeOf = (id: string | number): ComfyNode | undefined => {
    const raw = graph[String(id)];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ComfyNode) : undefined;
  };

  const queue: string[] = [];
  const negatives: string[] = [];
  const pushUnique = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return;
    if (!negatives.includes(trimmed)) negatives.push(trimmed);
  };

  for (const raw of Object.values(graph)) {
    const node = raw as ComfyNode;
    if (!node || typeof node !== "object" || !node.inputs) continue;
    const isSampler = COMFY_SAMPLER_CLASSES.has(node.class_type ?? "") || /sampler|guider/i.test(node.class_type ?? "");
    if (!isSampler) continue;
    for (const key of ["negative", "negative_prompt"]) {
      const val = node.inputs[key];
      if (isNodeLink(val)) queue.push(String(val[0]));
      else if (typeof val === "string") pushUnique(val);
    }
  }

  const visited = new Set<string>();
  // 负向专用键优先：节点显式带 negative / negative_prompt（TextEncodeQwenImage21 单节点双输出）时只读它们，空串也不回落 prompt / text 等通用键
  const negativeOnlyEntries = (inputs: Record<string, unknown>): Array<[string, unknown]> => { const all = Object.entries(inputs); const only = all.filter(([k]) => /^(?:negative|negative_prompt)$/i.test(k)); return only.length > 0 ? only : all; };
  const resolveStringInput = (val: unknown, depth = 0): void => {
    if (depth > 8) return;
    if (typeof val === "string") {
      pushUnique(val);
      return;
    }
    if (isNodeLink(val)) {
      const targetId = String(val[0]);
      if (visited.has(targetId)) return;
      visited.add(targetId);
      const target = nodeOf(targetId);
      if (!target?.inputs) return;
      for (const [k, v] of negativeOnlyEntries(target.inputs)) {
        if (/positive|pos/i.test(k)) continue;
        if (typeof v === "string" && /^(text|prompt|negative|negative_prompt|string|value|clip_l|t5xxl|caption|string_[a-z0-9]+)$/i.test(k)) {
          pushUnique(v);
        } else if (isNodeLink(v) && !/model|clip|vae|latent|image|mask/i.test(k)) {
          resolveStringInput(v, depth + 1);
        }
      }
    }
  };

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeOf(id);
    if (!node?.inputs) continue;
    const isTextNode = /TextEncode|Prompt|String|Capgen/i.test(node.class_type ?? "");
    for (const [k, v] of negativeOnlyEntries(node.inputs)) {
      if (/positive|pos/i.test(k)) continue;
      if (isTextNode && /^(text|prompt|negative|negative_prompt|clip_l|t5xxl|caption|string|value|text_[a-z0-9]+)$/i.test(k)) {
        resolveStringInput(v, 0);
      } else if (isNodeLink(v) && /^(conditioning|conditioning_\d+|negative|text|prompt|string|string_[a-z0-9]+)$/i.test(k)) {
        queue.push(String(v[0]));
      }
    }
  }

  if (negatives.length === 0) {
    for (const raw of Object.values(graph)) {
      const node = raw as ComfyNode;
      if (!node || typeof node !== "object" || !node.inputs) continue;
      const title = node._meta?.title ?? "";
      if (/positive|正向/i.test(title)) continue;
      if (typeof node.inputs.negative === "string") pushUnique(node.inputs.negative);
      else if (typeof node.inputs.negative_prompt === "string") pushUnique(node.inputs.negative_prompt);
      else if (/CLIPTextEncode/i.test(node.class_type ?? "") && /negative|负向/i.test(title) && typeof node.inputs.text === "string") {
        pushUnique(node.inputs.text);
      }
    }
  }

  return negatives.length > 0 ? negatives.join("\n") : null;
}

/** 从 PNG 文本块中提取负向 prompt（兼容 ComfyUI / A1111 / NovelAI / 通用 negative 块）。 */
export function extractNegativePrompt(entries: readonly PngTextEntry[]): string | null {
  const byKey = new Map<string, string[]>();
  for (const e of entries) {
    const k = e.keyword.trim().toLowerCase();
    const list = byKey.get(k);
    if (list) list.push(e.text);
    else byKey.set(k, [e.text]);
  }

  // 1. A1111 / WebUI / Forge
  for (const text of byKey.get("parameters") ?? []) {
    const neg = extractA1111Negative(text);
    if (neg) return neg;
  }

  // 2. ComfyUI prompt graph
  for (const text of byKey.get("prompt") ?? []) {
    const neg = extractComfyNegative(text);
    if (neg) return neg;
  }

  // 3. NovelAI（Comment JSON）
  for (const text of byKey.get("comment") ?? []) {
    const neg = extractNovelAiNegative(text);
    if (neg) return neg;
  }

  // 4. 通用负向 prompt 块
  for (const { keyword, text } of entries) {
    const k = keyword.trim().toLowerCase();
    if (/workflow/i.test(k)) continue;
    if (/^(negative|negative_prompt)$/.test(k)) {
      const trimmed = text.trim();
      if (trimmed && !trimmed.startsWith("{")) return trimmed;
    }
  }

  return null;
}

/** 从 PNG 文本块中仅提取正向 prompt（兼容 ComfyUI / A1111 / NovelAI / 通用 prompt 块）。 */
export function extractPositivePrompt(entries: readonly PngTextEntry[]): string | null {
  const byKey = new Map<string, string[]>();
  for (const e of entries) {
    const k = e.keyword.trim().toLowerCase();
    const list = byKey.get(k);
    if (list) list.push(e.text);
    else byKey.set(k, [e.text]);
  }

  // 1. A1111 / WebUI / Forge
  for (const text of byKey.get("parameters") ?? []) {
    const pos = extractA1111Positive(text);
    if (pos) return pos;
  }

  // 2. ComfyUI prompt graph（明确跳过 workflow 块）
  for (const text of byKey.get("prompt") ?? []) {
    const pos = extractComfyPositive(text);
    if (pos) return pos;
  }

  // 3. NovelAI（Comment JSON / Description）
  for (const text of byKey.get("comment") ?? []) {
    const pos = extractNovelAiPositive(text);
    if (pos) return pos;
  }
  for (const text of byKey.get("description") ?? []) {
    if (text.trim()) return text.trim();
  }

  // 4. 通用正向 prompt 块（非 JSON 且非 negative）
  for (const { keyword, text } of entries) {
    const k = keyword.trim().toLowerCase();
    if (/negative|neg|workflow/i.test(k)) continue;
    if (/^(positive|positive_prompt|prompt)$/.test(k)) {
      const trimmed = text.trim();
      if (trimmed && !trimmed.startsWith("{")) return trimmed;
    }
  }

  return null;
}

/** 拆成出站条目：单条 ≤1800、最多 8 条；优先在换行处切，保留可读换行。
 *  总长已在 formatPngMetadata 把住（≤12000），8×1800 足够容纳，不会丢尾。 */
export function splitOutboundText(text: string, truncatedMark: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0 && chunks.length < OUTBOUND_MAX_ITEMS) {
    if (rest.length <= OUTBOUND_ITEM_LIMIT) {
      chunks.push(rest);
      rest = "";
      break;
    }
    let cut = rest.lastIndexOf("\n", OUTBOUND_ITEM_LIMIT);
    if (cut < OUTBOUND_ITEM_LIMIT / 2) cut = OUTBOUND_ITEM_LIMIT;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.length > 0 && chunks.length > 0) {
    const last = chunks[chunks.length - 1]!;
    chunks[chunks.length - 1] = last.length + truncatedMark.length <= OUTBOUND_ITEM_LIMIT ? last + truncatedMark : last.slice(0, OUTBOUND_ITEM_LIMIT - truncatedMark.length) + truncatedMark;
  }
  return chunks.length > 0 ? chunks : [text];
}

export type PngPromptLabels = { positive: string; negative: string };

export function formatPngMetadata(bytes: Buffer, ref: string, emptyText: string, invalidText: string, labels: PngPromptLabels): string {
  const entries = decodePngText(bytes);
  const safeRef = sanitizeMetadataText(ref);
  if (entries === null) return `${invalidText}\nref: ${safeRef}`;
  const positive = extractPositivePrompt(entries);
  const negative = extractNegativePrompt(entries);
  if (!positive && !negative) return `${emptyText}\nref: ${safeRef}`;
  const blocks: string[] = [];
  if (positive) {
    blocks.push(`${labels.positive}\n${maskSensitiveText(sanitizeMetadataText(positive))}`);
  }
  if (negative) {
    blocks.push(`${labels.negative}\n${maskSensitiveText(sanitizeMetadataText(negative))}`);
  }
  const full = blocks.join("\n\n");
  return full.length > PNG_METADATA_TOTAL ? `${full.slice(0, PNG_METADATA_TOTAL)}…[truncated]` : full;
}
