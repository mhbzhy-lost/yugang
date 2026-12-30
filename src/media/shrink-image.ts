/**
 * 统一静态图压缩（inline 附图与 look 工具共用同一套实现与常量）。
 *
 * 规格：
 *   - 取消字节体积上限与降画质阶梯（多模态网关按像素计费，降画质既不省 token 又伤 OCR 清晰度）
 *   - 输入防炸弹：单边超 IMAGE_SPEC.maxInputSide 或总像素超 IMAGE_SPEC.maxInputPixels 返回 too_large
 *   - 长边 ≤ 1280px（!plan.resize，严禁放大）：
 *       - 直收静态格式（jpeg/png/webp）且无 EXIF 旋转（orientation <= 1）：原字节直通，零重编码损失
 *       - 其余（有 EXIF 旋转，或 HEIC/BMP/TIFF/GIF 首页）：不缩放，编码为高质量 JPEG（q88）
 *   - 长边 > 1280px（plan.resize）：
 *       - 由 planStaticImageScale 按常规图 / 长图像素预算与短长边上限等比缩小，编码为高质量 JPEG（q88）
 *
 * 后端：macOS 走自带 sips；其它平台（Linux 容器）走 image-ops 的 sharp worker。
 * 规格常量与缩放规划唯一来自 image-ops.ts。
 */
import {
  directStaticMimeOf,
  IMAGE_SPEC,
  isInputTooLarge,
  planStaticImageScale,
  readFileHead,
  readJpegExifOrientation,
  shrinkViaWorkerAsync,
  sniffImageMagic,
  usesSips,
  type StaticImageTier,
  type StaticImageMimeType,
} from "./image-ops.ts";
import { spawnCapture } from "./spawn-capture.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const QUALITY = String(IMAGE_SPEC.quality);

export type ShrinkResult =
  | { ok: true; buffer: Buffer; mimeType: StaticImageMimeType }
  | { ok: false; reason: string };

/**
 * inline 附图的统一取图（静态图）：shrinkForModelAsync。GIF 不在此处理——
 * 网关对 image/gif 只解码首帧（2026-11-06 实测），动图一律走 gif-frames.ts 的
 * 抽帧多 block 路径。压缩注入点可测试替换。
 */
export type InlineImageResult =
  | { ok: true; buffer: Buffer; mimeType: string }
  | { ok: false; reason: string };

async function dimensionsAsync(file: string, signal?: AbortSignal): Promise<{ w: number; h: number } | null> {
  const res = await spawnCapture("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { timeoutMs: 10_000, signal });
  if (res.status !== 0) return null;
  const out = res.stdout.toString();
  const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
  const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return { w, h };
}

async function runSipsAsync(args: string[], source: string, signal?: AbortSignal): Promise<Buffer | null> {
  if (signal?.aborted) return null;
  const dir = mkdtempSync(join(tmpdir(), "shrink-"));
  const out = join(dir, "o.jpg");
  try {
    const res = await spawnCapture("sips", [...args, source, "--out", out], { timeoutMs: 20_000, signal });
    if (res.status !== 0) return null;
    const buf = await readFile(out);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 统一静态图压缩异步版：事件循环无阻塞且支持取消信号（tier 缺省 `"detail"`，向后兼容）。 */
export async function shrinkForModelAsync(input: {
  file: string;
  signal?: AbortSignal;
  tier?: StaticImageTier;
}): Promise<ShrinkResult> {
  const tier = input.tier ?? "detail";
  if (input.signal?.aborted) return { ok: false, reason: "aborted" };
  if (!usesSips()) {
    const r = await shrinkViaWorkerAsync(input.file, input.signal, tier);
    if (!r.ok) return { ok: false, reason: r.reason };
    const buffer = Buffer.from(r.b64, "base64");
    return { ok: true, buffer, mimeType: r.mimeType };
  }
  let head: Buffer;
  try {
    head = readFileHead(input.file, 65_536);
  } catch {
    return { ok: false, reason: "read" };
  }
  const rawSize = await dimensionsAsync(input.file, input.signal);
  if (input.signal?.aborted) return { ok: false, reason: "aborted" };
  if (!rawSize) return { ok: false, reason: "sips" };

  const sniff = sniffImageMagic(head);
  const orientation = sniff?.ext === "jpg" ? readJpegExifOrientation(head) : 1;
  const swapped = orientation >= 5 && orientation <= 8;
  const w = swapped ? rawSize.h : rawSize.w;
  const h = swapped ? rawSize.w : rawSize.h;

  if (isInputTooLarge(w, h)) return { ok: false, reason: "too_large" };

  const plan = planStaticImageScale(w, h, tier);
  if (!plan.resize) {
    const directMime = sniff && !sniff.convert ? directStaticMimeOf(sniff.ext) : null;
    if (directMime && orientation <= 1) {
      try {
        return { ok: true, buffer: await readFile(input.file), mimeType: directMime };
      } catch {
        return { ok: false, reason: "read" };
      }
    }
    const encoded = await runSipsAsync(["-s", "format", "jpeg", "-s", "formatOptions", QUALITY], input.file, input.signal);
    if (input.signal?.aborted) return { ok: false, reason: "aborted" };
    if (!encoded) return { ok: false, reason: "sips" };
    return { ok: true, buffer: encoded, mimeType: "image/jpeg" };
  }

  const resizeArgs = swapped
    ? ["-Z", String(Math.max(plan.width, plan.height))]
    : ["-z", String(plan.height), String(plan.width)];
  const resized = await runSipsAsync(
    [...resizeArgs, "-s", "format", "jpeg", "-s", "formatOptions", QUALITY],
    input.file,
    input.signal,
  );
  if (input.signal?.aborted) return { ok: false, reason: "aborted" };
  if (!resized) return { ok: false, reason: "sips" };
  return { ok: true, buffer: resized, mimeType: "image/jpeg" };
}

/** inline 预览档（768）便捷入口：主鱼内联压缩图与画图产物回注共用；look 等高清路径仍走 shrinkForModelAsync。 */
export async function shrinkForInlineAsync(input: { file: string; signal?: AbortSignal }): Promise<ShrinkResult> {
  return shrinkForModelAsync({
    file: input.file,
    ...(input.signal ? { signal: input.signal } : {}),
    tier: "inline",
  });
}

/** inline 附图异步取图（可注入同步或异步 shrink 桩）。 */
export async function inlineImageOfAsync(
  file: string,
  shrink: (input: { file: string; signal?: AbortSignal }) => ShrinkResult | Promise<ShrinkResult> = shrinkForModelAsync,
  signal?: AbortSignal,
): Promise<InlineImageResult> {
  if (signal?.aborted) return { ok: false, reason: "aborted" };
  const shrunk = await shrink({ file, signal });
  return shrunk.ok ? { ok: true, buffer: shrunk.buffer, mimeType: shrunk.mimeType } : { ok: false, reason: shrunk.reason };
}
