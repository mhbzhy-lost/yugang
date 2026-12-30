/**
 * Linux 侧图像后端（`worker_threads` 常驻工作线程，由 `src/media/image-ops.ts` 按需拉起、空闲自动退出）。
 *
 * **不直接被业务代码 import**。规格常量从 `image-ops.ts` 取，与 macOS 的 `sips` 后端共用同一套数字。
 *
 * 相比旧版每张图 spawn 一次子进程：
 *   - 复用单工作线程与 sharp/libvips，省去冷启动开销；
 *   - 禁用 libvips 全局文件/操作缓存（`sharp.cache(false)`），配合宿主侧空闲 30s 终止线程，控制常驻内存；
 *   - 全管线统一 `.rotate()` 自动按 EXIF orientation 转正并剥除方向标记，避免手机原图在容器路径倒置；
 *   - HEIC 转码改异步 `spawnCapture` 消费取消信号，支持单请求取消且不阻塞同线程其他并发请求。
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";
import sharp from "sharp";
import {
  directStaticMimeOf,
  IMAGE_SPEC as S,
  isInputTooLarge,
  planStaticImageScale,
  readFileHead,
  sniffImageMagic,
  type StaticImageTier,
  type StaticImageMimeType,
} from "./image-ops.ts";
import { spawnCapture } from "./spawn-capture.ts";

// 群聊图片基本只处理一次，关闭 libvips 缓存避免常驻线程内存无谓膨胀。
sharp.cache(false);

export type WorkerOp = "shrink" | "init" | "jpeg" | "avscan";

export type WorkerRequestMessage =
  | { type: "run"; id: number; op: WorkerOp; file: string; tempDir?: string; tier?: StaticImageTier }
  | { type: "cancel"; id: number };

export type WorkerResponseMessage =
  | { type: "result"; id: number; ok: true; data: Uint8Array; mimeType?: StaticImageMimeType }
  | { type: "result"; id: number; ok: false; reason: string };

type OpOut =
  | { ok: true; buf: Buffer; mimeType?: StaticImageMimeType }
  | { ok: false; reason: string };

function fail(reason: string): OpOut {
  return { ok: false, reason };
}

function done(buf: Buffer, mimeType?: StaticImageMimeType): OpOut {
  if (buf.length === 0) return fail("empty");
  return mimeType ? { ok: true, buf, mimeType } : { ok: true, buf };
}

function isPixelLimitError(err: unknown): boolean {
  return err instanceof Error && /pixel limit/i.test(err.message);
}

/**
 * HEIC/HEIF 嗅探（魔数，不信扩展名）。
 *
 * 为何需要它：sharp 预编译包里的 libheif **只带 AV1 解码器、没有 libde265**，
 * 所以 `sharp.format.heif.input` 虽然报 true，实际只能解 AVIF；喂 HEIC 会报
 * `bad seek to <offset>`（2026-11-14 容器内实测）。ffmpeg 也不行——它只解网格
 * 的第一个瓦片（512×512）而不是拼好的整图。故用系统的 heif-convert
 * （apt: libheif-examples + libheif-plugin-libde265），它能正确拼网格。
 * AVIF 不在列表里：那个 sharp 自己能解。
 */
function isHeif(file: string): boolean {
  try {
    const head = readFileHead(file, 32);
    if (head.length < 12 || head.toString("ascii", 4, 8) !== "ftyp") return false;
    const brand = head.toString("ascii", 8, 12).toLowerCase();
    return ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand);
  } catch {
    return false;
  }
}

/**
 * HEIC/HEIF 异步先转成临时 PNG（无损）再交 sharp；其它格式原样返回。
 * 转 PNG 而不是 JPEG：避免归一化阶段就多一次有损编码；使用异步 spawnCapture 支持取消信号且不阻塞线程。
 */
async function prepareInput(
  file: string,
  tempDir?: string,
  signal?: AbortSignal,
): Promise<{ path: string; temp?: string }> {
  if (signal?.aborted) throw new Error("aborted");
  if (!isHeif(file)) return { path: file };
  const temp = join(tempDir || tmpdir(), `yugang-heif-${randomUUID()}.png`);
  const r = await spawnCapture("heif-convert", [file, temp], { timeoutMs: 60_000, signal });
  if (signal?.aborted) {
    try { unlinkSync(temp); } catch {}
    throw new Error("aborted");
  }
  if (r.status !== 0 || !existsSync(temp)) {
    try { unlinkSync(temp); } catch {}
    throw new Error("heif-convert");
  }
  return { path: temp, temp };
}

/**
 * 读像素尺寸（已按 EXIF orientation 5–8 交换宽高）及方向值。
 * GIF/多页图取首页（与 sips 行为一致）；受 limitInputPixels 防炸弹保护。
 */
async function size(file: string): Promise<{ w: number; h: number; orientation: number } | null> {
  const m = await sharp(file, { pages: 1, limitInputPixels: S.maxInputPixels }).metadata();
  const rawW = m.width ?? 0;
  const rawH = m.height ?? 0;
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) return null;
  const orientation = m.orientation ?? 1;
  const swapped = orientation >= 5 && orientation <= 8;
  return { w: swapped ? rawH : rawW, h: swapped ? rawW : rawH, orientation };
}

/** 统一静态图压缩（按 tier 规划，缺省 detail）：不缩放且无旋转的直收格式原字节直通，否则转正编码为 q88 JPEG。 */
async function opShrink(file: string, signal?: AbortSignal, tier: StaticImageTier = "detail"): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  let head: Buffer;
  try {
    head = readFileHead(file, 32);
  } catch {
    return fail("read");
  }
  let sz: { w: number; h: number; orientation: number } | null;
  try {
    sz = await size(file);
  } catch (err) {
    if (isPixelLimitError(err)) return fail("too_large");
    return fail("probe");
  }
  if (signal?.aborted) return fail("aborted");
  if (!sz) return fail("probe");
  if (isInputTooLarge(sz.w, sz.h)) return fail("too_large");

  const plan = planStaticImageScale(sz.w, sz.h, tier);
  if (!plan.resize) {
    const sniff = sniffImageMagic(head);
    const directMime = sniff && !sniff.convert ? directStaticMimeOf(sniff.ext) : null;
    // 直收静态格式（jpeg/png/webp）且无 EXIF 旋转：原字节直通，零重编码损失
    if (directMime && sz.orientation <= 1) {
      try {
        return done(readFileSync(file), directMime);
      } catch {
        return fail("read");
      }
    }
    // 有 EXIF 旋转或非直收格式（如 HEIC/BMP/TIFF/GIF 首页）：不缩放，转正编码为高质量 JPEG
    try {
      const buf = await sharp(file, { pages: 1, limitInputPixels: S.maxInputPixels })
        .rotate()
        .jpeg({ quality: S.quality })
        .toBuffer();
      return done(buf, "image/jpeg");
    } catch (err) {
      if (isPixelLimitError(err)) return fail("too_large");
      throw err;
    }
  }

  try {
    const buf = await sharp(file, { pages: 1, limitInputPixels: S.maxInputPixels })
      .rotate()
      .resize({ width: plan.width, height: plan.height, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: S.quality })
      .toBuffer();
    return done(buf, "image/jpeg");
  } catch (err) {
    if (isPixelLimitError(err)) return fail("too_large");
    throw err;
  }
}

/** draw 的 ref 初图：EXIF 转正、受限像素预算 + 每边 16 对齐（下限 64）+ PNG。 */
async function opInit(file: string, signal?: AbortSignal): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  const sz = await size(file);
  if (signal?.aborted) return fail("aborted");
  if (!sz) return fail("probe");
  const scale = Math.min(1, S.initMaxSide / Math.max(sz.w, sz.h), Math.sqrt(S.initPixelBudget / (sz.w * sz.h)));
  const side = (n: number) => Math.max(64, Math.floor(n / 16) * 16);
  const w = side(sz.w * scale);
  const h = side(sz.h * scale);
  const buf = await sharp(file, { pages: 1 }).rotate().resize({ width: w, height: h, fit: "fill" }).png().toBuffer();
  // PNG 魔数校验（与 sips 路径同口径）
  if (buf.length < 24 || buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return fail("png");
  return done(buf);
}

/** 入站 HEIC/HEIF/BMP/TIFF → JPEG，EXIF 转正、不缩放、默认质量。 */
async function opJpeg(file: string, signal?: AbortSignal): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  const buf = await sharp(file, { pages: 1 }).rotate().jpeg().toBuffer();
  return done(buf);
}

/**
 * `/avscan` 截图搜番上传图（avscan.cc 前端同款）：最长边 ≤1024（fit inside、不放大）、EXIF 转正、
 * GIF / 多页取首帧、JPEG q85；输入先按 isInputTooLarge（单边 / 总像素上限）与 limitInputPixels 双重防炸弹（超限回 too_large）。
 */
async function opAvscan(file: string, signal?: AbortSignal): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  let sz: { w: number; h: number; orientation: number } | null;
  try {
    sz = await size(file);
  } catch (err) {
    if (isPixelLimitError(err)) return fail("too_large");
    return fail("probe");
  }
  if (signal?.aborted) return fail("aborted");
  if (!sz) return fail("probe");
  if (isInputTooLarge(sz.w, sz.h)) return fail("too_large");
  try {
    const buf = await sharp(file, { pages: 1, limitInputPixels: S.maxInputPixels })
      .rotate()
      .resize({ width: S.avscanMaxSide, height: S.avscanMaxSide, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: S.avscanQuality })
      .toBuffer();
    return done(buf, "image/jpeg");
  } catch (err) {
    if (isPixelLimitError(err)) return fail("too_large");
    throw err;
  }
}

/**
 * 复制到独立 ArrayBuffer 再经 transferList 零拷贝回传：
 * 绝不直接 transfer Node Buffer 的底层池化 buffer（否则会 detach 共享池）。
 */
function toTransferableBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

if (parentPort) {
  const port = parentPort;
  const controllers = new Map<number, AbortController>();

  const runJob = async (msg: Extract<WorkerRequestMessage, { type: "run" }>): Promise<void> => {
    const controller = new AbortController();
    controllers.set(msg.id, controller);
    let out: OpOut;
    let temp: string | undefined;
    try {
      const prepared = await prepareInput(msg.file, msg.tempDir, controller.signal);
      temp = prepared.temp;
      switch (msg.op) {
        case "shrink": out = await opShrink(prepared.path, controller.signal, msg.tier ?? "detail"); break;
        case "init": out = await opInit(prepared.path, controller.signal); break;
        case "jpeg": out = await opJpeg(prepared.path, controller.signal); break;
        case "avscan": out = await opAvscan(prepared.path, controller.signal); break;
        default: out = fail("op");
      }
    } catch (err) {
      out = fail(err instanceof Error ? err.message.slice(0, 120) : "unknown");
    } finally {
      controllers.delete(msg.id);
      if (temp) {
        try { unlinkSync(temp); } catch {}
      }
    }

    if (out.ok) {
      const data = toTransferableBytes(out.buf);
      const reply: WorkerResponseMessage = out.mimeType
        ? { type: "result", id: msg.id, ok: true, data, mimeType: out.mimeType }
        : { type: "result", id: msg.id, ok: true, data };
      port.postMessage(reply, [data.buffer]);
    } else {
      const reply: WorkerResponseMessage = { type: "result", id: msg.id, ok: false, reason: out.reason };
      port.postMessage(reply);
    }
  };

  port.on("message", (msg: WorkerRequestMessage) => {
    if (msg.type === "cancel") {
      controllers.get(msg.id)?.abort();
      return;
    }
    if (msg.type === "run") {
      void runJob(msg);
    }
  });
}
