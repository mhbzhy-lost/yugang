/**
 * 图像预处理的跨平台门面（全异步契约）。
 *
 * 背景：原实现只用 macOS 自带 `sips`（见 shrink-image.ts 头注释「deploy 不装依赖」）。
 * 容器化到 Linux 后该前提消失，而 sips 不存在 → 压图/转码全线静默失败：
 * 图落盘成功但模型一张也看不到。故引入本模块。
 *
 * 分工：**模型负责「看懂」，本模块只负责「把图压成能发出去的字节」**。
 *
 * 后端选择：
 *   - darwin  → 走 sips（spawnCapture 异步子进程）
 *   - 其它    → 按需拉起单 `worker_threads` 常驻线程（`image-worker.ts` + sharp），
 *               有在途请求时 `ref()` 保活，空闲 30s 自动 `terminate()` 回收内存，
 *               空闲期 `unref()` 不阻挡进程退出，异常退出后下次请求懒重建。
 *
 * 输出字节不可能与 sips 逐字节相同（编码器不同），保证的是语义等价：
 * 格式正确、尺寸边界正确、质量档位正确、失败形状正确。
 *
 * `/avscan` 上传图预处理（shrinkForAvscanAsync）同样双后端：Linux 走 worker 的 `avscan` op（sharp），
 * macOS 走 `sips -Z 1024 -s format jpeg -s formatOptions 85`，规格常量同样只在本文件定义。
 */
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { WorkerOp, WorkerRequestMessage, WorkerResponseMessage } from "./image-worker.ts";
import { spawnCapture } from "./spawn-capture.ts";

/** 与 shrink-image.ts、image-worker.ts 共用同一套规格常量，两个后端不许各写一份。 */
export const IMAGE_SPEC = {
  /** 是否触发缩放的长边边界（px）：≤1280 不缩放（且严禁放大）。 */
  triggerLongSide: 1280,
  /** 长宽比阈值：L/S > 2.5 判为长图/宽图。 */
  longAspectThreshold: 2.5,
  /** 常规图（L/S ≤ 2.5）像素预算（~1.64MP）。 */
  normalPixelBudget: 1280 * 1280,
  /** 常规图短边上限（px）。 */
  normalShortSideCap: 1280,
  /** 常规图长边上限（px）。 */
  normalLongSideCap: 2048,
  /** 长图/宽图（L/S > 2.5）像素预算（~2.6MP）。 */
  longPixelBudget: 2_600_000,
  /** 长图/宽图短边上限（px）。 */
  longShortSideCap: 960,
  /** 长图/宽图单边硬上限（px），防恶意超大图爆破。 */
  longSideHardCap: 4096,
  /** 统一高质量 JPEG 编码画质。 */
  quality: 88,
  /** 输入防炸弹：总像素上限（100MP）。 */
  maxInputPixels: 100_000_000,
  /** 输入防炸弹：单边像素上限（32768px）。 */
  maxInputSide: 32768,
  /** draw ref 初图归一化常量（保持不变）。 */
  initMaxSide: 1216,
  initPixelBudget: 832 * 1216,
  /** `/avscan` 截图搜番上传图：最长边上限（px，fit inside、严禁放大），与 avscan.cc 前端同款。 */
  avscanMaxSide: 1024,
  /** `/avscan` 上传图 JPEG 画质（avscan.cc 前端同款 85）。 */
  avscanQuality: 85,
  /** inline 预览档：触发缩放的长边边界（px，≤768 不缩放、严禁放大）。 */
  inlineTriggerLongSide: 768,
  /** inline 常规图（L/S ≤ 2.5）像素预算（768×768）。 */
  inlineNormalPixelBudget: 768 * 768,
  /** inline 常规图短边上限（px）。 */
  inlineNormalShortSideCap: 768,
  /** inline 常规图长边上限（px）。 */
  inlineNormalLongSideCap: 768,
  /** inline 长图/宽图（L/S > 2.5）像素预算（768×1536）。 */
  inlineLongPixelBudget: 768 * 1536,
  /** inline 长图/宽图短边上限（px）。 */
  inlineLongShortSideCap: 512,
  /** inline 长图/宽图单边硬上限（px）。 */
  inlineLongSideHardCap: 2048,
} as const;

/** `/avscan` 上传图输出上限：8MB，超限视为异常（1024px q85 JPEG 正常远到不了），明确失败而不上传。 */
export const AVSCAN_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

export type StaticImageMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface StaticImageScalePlan {
  resize: boolean;
  width: number;
  height: number;
  scale: number;
}

/** 静态图缩放档位：`detail` = look / meme_import 等高清档（缺省，向后兼容）；`inline` = 主鱼内联预览 768 档。 */
export type StaticImageTier = "detail" | "inline";

/**
 * 静态图等比缩放规划（macOS sips、Linux sharp worker 与单测唯一事实源）。
 * `tier` 缺省为 `"detail"`，look / meme_import / worker 既有行为 100% 兼容；
 * `"inline"` 走 768 预览档（主鱼内联压缩图，控制视觉 token）。
 * - 长边 ≤ 触发边界：不缩放（resize: false，严禁放大）；
 * - 长边 > 触发边界：按常规图 / 长图两档像素预算与短长边上限取 min(1, sArea, sShort, sLong) 等比缩小。
 */
export function planStaticImageScale(
  width: number,
  height: number,
  tier: StaticImageTier = "detail",
): StaticImageScalePlan {
  const inline = tier === "inline";
  const triggerLongSide = inline ? IMAGE_SPEC.inlineTriggerLongSide : IMAGE_SPEC.triggerLongSide;
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (long <= triggerLongSide) {
    return { resize: false, width, height, scale: 1 };
  }
  const isLong = short > 0 && long / short > IMAGE_SPEC.longAspectThreshold;
  const pixelBudget = isLong
    ? (inline ? IMAGE_SPEC.inlineLongPixelBudget : IMAGE_SPEC.longPixelBudget)
    : (inline ? IMAGE_SPEC.inlineNormalPixelBudget : IMAGE_SPEC.normalPixelBudget);
  const shortCap = isLong
    ? (inline ? IMAGE_SPEC.inlineLongShortSideCap : IMAGE_SPEC.longShortSideCap)
    : (inline ? IMAGE_SPEC.inlineNormalShortSideCap : IMAGE_SPEC.normalShortSideCap);
  const longCap = isLong
    ? (inline ? IMAGE_SPEC.inlineLongSideHardCap : IMAGE_SPEC.longSideHardCap)
    : (inline ? IMAGE_SPEC.inlineNormalLongSideCap : IMAGE_SPEC.normalLongSideCap);

  const sArea = Math.sqrt(pixelBudget / (width * height));
  const sShort = short > 0 ? shortCap / short : 1;
  const sLong = longCap / long;
  const scale = Math.min(1, sArea, sShort, sLong);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  if (targetWidth >= width && targetHeight >= height) {
    return { resize: false, width, height, scale: 1 };
  }
  return { resize: true, width: targetWidth, height: targetHeight, scale };
}

/** 输入防炸弹校验：超单边上限或总像素上限时拒绝处理。 */
export function isInputTooLarge(width: number, height: number): boolean {
  return (
    width > IMAGE_SPEC.maxInputSide ||
    height > IMAGE_SPEC.maxInputSide ||
    width * height > IMAGE_SPEC.maxInputPixels
  );
}

/** 将直收静态图魔数扩展名映射为 MIME；非直收静态格式返回 null。 */
export function directStaticMimeOf(ext: string): StaticImageMimeType | null {
  if (ext === "jpg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return null;
}

/**
 * 轻量解析 JPEG 文件头中的 EXIF Orientation（tag 0x0112），未找到或非 JPEG 返回 1。
 * 供 macOS sips 后端判定是否需要按 EXIF 交换宽高及禁止带旋转图原字节直通。
 */
export function readJpegExifOrientation(buf: Uint8Array): number {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) break;
    const marker = buf[off + 1]!;
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    const segLen = (buf[off + 2]! << 8) | buf[off + 3]!;
    if (segLen < 2 || off + 2 + segLen > buf.length) break;
    if (marker === 0xe1 && segLen >= 16) {
      // APP1: "Exif\0\0"
      const exifStart = off + 4;
      if (
        buf[exifStart] === 0x45 &&
        buf[exifStart + 1] === 0x78 &&
        buf[exifStart + 2] === 0x69 &&
        buf[exifStart + 3] === 0x66 &&
        buf[exifStart + 4] === 0x00 &&
        buf[exifStart + 5] === 0x00
      ) {
        const tiff = exifStart + 6;
        const little = buf[tiff] === 0x49 && buf[tiff + 1] === 0x49;
        const big = buf[tiff] === 0x4d && buf[tiff + 1] === 0x4d;
        if (!little && !big) return 1;
        const u16 = (p: number) => (little ? buf[p]! | (buf[p + 1]! << 8) : (buf[p]! << 8) | buf[p + 1]!);
        const u32 = (p: number) =>
          little
            ? (buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24)) >>> 0
            : ((buf[p]! << 24) | (buf[p + 1]! << 16) | (buf[p + 2]! << 8) | buf[p + 3]!) >>> 0;
        const ifdOffset = u32(tiff + 4);
        const ifd = tiff + ifdOffset;
        if (ifd + 2 > buf.length) return 1;
        const count = u16(ifd);
        for (let i = 0; i < count; i++) {
          const entry = ifd + 2 + i * 12;
          if (entry + 12 > buf.length) break;
          if (u16(entry) === 0x0112) {
            const val = u16(entry + 8);
            return val >= 1 && val <= 8 ? val : 1;
          }
        }
        return 1;
      }
    }
    off += 2 + segLen;
  }
  return 1;
}

export type WorkerResult =
  | { ok: true; b64: string; mimeType: StaticImageMimeType }
  | { ok: false; reason: string };

type RawWorkerResult =
  | { ok: true; buffer: Buffer; mimeType?: StaticImageMimeType }
  | { ok: false; reason: string };

const WORKER_URL = new URL("./image-worker.ts", import.meta.url);
const JOB_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_MS = 30_000;

interface PendingJob {
  op: WorkerOp;
  tempDir: string;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: RawWorkerResult) => void;
}

interface WorkerInstance {
  worker: Worker;
  pending: Map<number, PendingJob>;
  /** 已提前 settle（超时/取消）但 worker 可能尚未收尾的临时目录，待收到迟到 result 时再兜底清理一次。 */
  deferredCleanup: Map<number, string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

let activeInstance: WorkerInstance | null = null;
let nextJobId = 1;
let idleMs = DEFAULT_IDLE_MS;
let workerStarts = 0;

/** 是否走 sips 后端。容器判定不用平台（见 YUGANG_CONTAINER），但图像后端确实按平台选实现。 */
export function usesSips(): boolean {
  return process.platform === "darwin";
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 临时目录已删或权限异常不阻断主流程
  }
}

function clearIdleTimer(inst: WorkerInstance): void {
  if (inst.idleTimer !== null) {
    clearTimeout(inst.idleTimer);
    inst.idleTimer = null;
  }
}

function scheduleIdleShutdown(inst: WorkerInstance): void {
  clearIdleTimer(inst);
  if (inst !== activeInstance || inst.pending.size > 0) return;
  inst.worker.unref();
  const timer = setTimeout(() => {
    inst.idleTimer = null;
    if (inst !== activeInstance || inst.pending.size > 0) return;
    activeInstance = null;
    void inst.worker.terminate().catch(() => {});
  }, idleMs);
  timer.unref();
  inst.idleTimer = timer;
}

function settlePendingJob(inst: WorkerInstance, id: number, result: RawWorkerResult, keepDeferredCleanup = false): void {
  const job = inst.pending.get(id);
  if (!job) return;
  inst.pending.delete(id);
  clearTimeout(job.timer);
  if (job.signal && job.onAbort) {
    job.signal.removeEventListener("abort", job.onAbort);
  }
  cleanupTempDir(job.tempDir);
  if (keepDeferredCleanup) {
    inst.deferredCleanup.set(id, job.tempDir);
  }
  job.resolve(result);
  if (inst.pending.size === 0) {
    scheduleIdleShutdown(inst);
  }
}

function failAllPending(inst: WorkerInstance, reason: string): void {
  clearIdleTimer(inst);
  if (activeInstance === inst) {
    activeInstance = null;
  }
  for (const id of [...inst.pending.keys()]) {
    settlePendingJob(inst, id, { ok: false, reason });
  }
  for (const dir of inst.deferredCleanup.values()) {
    cleanupTempDir(dir);
  }
  inst.deferredCleanup.clear();
}

function ensureWorker(): WorkerInstance {
  if (activeInstance) return activeInstance;
  // 显式传空 argv，避免 worker 继承父进程 CLI 参数
  const worker = new Worker(WORKER_URL, { argv: [] });
  workerStarts += 1;
  const inst: WorkerInstance = {
    worker,
    pending: new Map(),
    deferredCleanup: new Map(),
    idleTimer: null,
  };
  activeInstance = inst;

  worker.on("message", (msg: WorkerResponseMessage) => {
    if (!msg || msg.type !== "result") return;
    const deferredDir = inst.deferredCleanup.get(msg.id);
    if (deferredDir !== undefined) {
      inst.deferredCleanup.delete(msg.id);
      cleanupTempDir(deferredDir);
      return;
    }
    const job = inst.pending.get(msg.id);
    if (!job) return;
    if (msg.ok) {
      const buffer = Buffer.from(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength);
      settlePendingJob(
        inst,
        msg.id,
        msg.mimeType ? { ok: true, buffer, mimeType: msg.mimeType } : { ok: true, buffer },
      );
    } else {
      console.error(`[鱼缸] 图像处理未产出 op=${job.op} reason=${msg.reason}`);
      settlePendingJob(inst, msg.id, { ok: false, reason: msg.reason });
    }
  });

  worker.on("error", (err) => {
    console.error(`[鱼缸] 图像工作线程异常 ${err instanceof Error ? err.message : "unknown"}`);
    failAllPending(inst, "worker");
    void worker.terminate().catch(() => {});
  });

  worker.on("exit", (code) => {
    if (inst.pending.size > 0) {
      console.error(`[鱼缸] 图像工作线程提前退出 code=${code}`);
    }
    failAllPending(inst, "worker");
  });

  return inst;
}

/** 主动关闭当前常驻图像工作线程（用于停机或测试清理）。 */
export async function shutdownImageWorker(): Promise<void> {
  const inst = activeInstance;
  if (!inst) return;
  activeInstance = null;
  clearIdleTimer(inst);
  for (const id of [...inst.pending.keys()]) {
    settlePendingJob(inst, id, { ok: false, reason: "aborted" });
  }
  await inst.worker.terminate().catch(() => {});
  for (const dir of inst.deferredCleanup.values()) {
    cleanupTempDir(dir);
  }
  inst.deferredCleanup.clear();
}

/** 仅供测试观测常驻线程复用与空闲回收行为。 */
export function getImageWorkerStateForTest(): { active: boolean; starts: number; pending: number } {
  return {
    active: activeInstance !== null,
    starts: workerStarts,
    pending: activeInstance?.pending.size ?? 0,
  };
}

/** 仅供测试缩短空闲回收时长，传 undefined 恢复默认 30s。 */
export function setImageWorkerIdleMsForTest(ms?: number): void {
  idleMs = ms ?? DEFAULT_IDLE_MS;
}

/**
 * 异步通过常驻工作线程完成一次图像操作：
 * 父线程创建调用级临时目录并在收尾兜底清理，避免 heif-convert 期间被取消/超时遗留临时 PNG。
 */
async function runWorkerRawAsync(
  op: WorkerOp,
  file: string,
  signal?: AbortSignal,
  tier?: StaticImageTier,
): Promise<RawWorkerResult> {
  if (signal?.aborted) return { ok: false, reason: "aborted" };
  const tempDir = mkdtempSync(join(tmpdir(), "yugang-img-"));
  let inst: WorkerInstance;
  try {
    inst = ensureWorker();
  } catch (err) {
    cleanupTempDir(tempDir);
    console.error(`[鱼缸] 图像工作线程启动失败 op=${op} ${err instanceof Error ? err.message : "unknown"}`);
    return { ok: false, reason: "worker" };
  }

  clearIdleTimer(inst);
  inst.worker.ref();
  const id = nextJobId++;

  return new Promise<RawWorkerResult>((resolve) => {
    const cancelInWorker = () => {
      try {
        const cancelMsg: WorkerRequestMessage = { type: "cancel", id };
        inst.worker.postMessage(cancelMsg);
      } catch {
        // 线程已退出则无需再发取消消息
      }
    };

    const timer = setTimeout(() => {
      console.error(`[鱼缸] 图像处理超时 op=${op} timeoutMs=${JOB_TIMEOUT_MS}`);
      cancelInWorker();
      settlePendingJob(inst, id, { ok: false, reason: "timeout" }, true);
      // 若此时没有其他在途请求，终止可能卡死的线程让下次请求干净重建
      if (activeInstance === inst && inst.pending.size === 0) {
        activeInstance = null;
        clearIdleTimer(inst);
        void inst.worker.terminate().catch(() => {});
      }
    }, JOB_TIMEOUT_MS);
    timer.unref();

    const onAbort = () => {
      cancelInWorker();
      settlePendingJob(inst, id, { ok: false, reason: "aborted" }, true);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    inst.pending.set(id, { op, tempDir, timer, signal, onAbort, resolve });

    try {
      const req: WorkerRequestMessage = {
        type: "run",
        id,
        op,
        file,
        tempDir,
        ...(tier !== undefined ? { tier } : {}),
      };
      inst.worker.postMessage(req);
    } catch (err) {
      console.error(`[鱼缸] 图像任务投递失败 op=${op} ${err instanceof Error ? err.message : "unknown"}`);
      settlePendingJob(inst, id, { ok: false, reason: "worker" });
    }
  });
}

/** 统一静态图压缩异步版（tier 缺省 `"detail"`：≤1280 直通，>1280 按像素预算等比缩至 q88 JPEG）。 */
export async function shrinkViaWorkerAsync(
  file: string,
  signal?: AbortSignal,
  tier: StaticImageTier = "detail",
): Promise<WorkerResult> {
  const r = await runWorkerRawAsync("shrink", file, signal, tier);
  if (!r.ok) return r;
  return { ok: true, b64: r.buffer.toString("base64"), mimeType: r.mimeType ?? "image/jpeg" };
}

/** draw 的 ref 初图归一化异步版：受限像素预算 + 16 对齐 + PNG。 */
export async function normalizeInitViaWorkerAsync(file: string, signal?: AbortSignal): Promise<Buffer | null> {
  const r = await runWorkerRawAsync("init", file, signal);
  return r.ok ? r.buffer : null;
}

/** 入站 HEIC/HEIF/BMP/TIFF → JPEG 异步版（不缩放，默认质量）。 */
export async function toJpegViaWorkerAsync(file: string, signal?: AbortSignal): Promise<Buffer | null> {
  const r = await runWorkerRawAsync("jpeg", file, signal);
  return r.ok ? r.buffer : null;
}

/** `/avscan` 压图结果：成功只给 JPEG 字节（MIME 恒为 image/jpeg），失败给稳定机器码（aborted / too_large / probe / sips / output_too_large / worker…）。 */
export type AvscanShrinkResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: string };

/** macOS sips 后端：读像素尺寸（sips -g pixelWidth / pixelHeight），用于输入防炸弹校验。 */
async function sipsProbeDimensionsAsync(file: string, signal?: AbortSignal): Promise<{ w: number; h: number } | null> {
  const res = await spawnCapture("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { timeoutMs: 10_000, signal });
  if (res.status !== 0) return null;
  const out = res.stdout.toString();
  const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
  const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
}

/**
 * macOS sips 后端：`sips -Z 1024 -s format jpeg -s formatOptions 85`。
 * 注意 sips 的 `-Z` 会把小图放大到 1024（与 sharp 的 withoutEnlargement 不同），所以最长边已 ≤1024 时不传 `-Z`，只换格式；
 * 输出必须是 JPEG 魔数，否则按 sips 失败处理；EXIF 方向标记由 sips 原样保留在输出里（容器路径的 sharp 则物理转正）。
 */
async function sipsAvscanJpegAsync(file: string, maxSide: number, signal?: AbortSignal): Promise<Buffer | null> {
  if (signal?.aborted) return null;
  const dir = mkdtempSync(join(tmpdir(), "yugang-avscan-"));
  const out = join(dir, "o.jpg");
  const resizeArgs = maxSide > IMAGE_SPEC.avscanMaxSide ? ["-Z", String(IMAGE_SPEC.avscanMaxSide)] : [];
  try {
    const res = await spawnCapture(
      "sips",
      [
        ...resizeArgs,
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(IMAGE_SPEC.avscanQuality),
        file,
        "--out",
        out,
      ],
      { timeoutMs: 30_000, signal },
    );
    if (res.status !== 0) return null;
    const buf = await readFile(out);
    if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
    return buf;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `/avscan` 上传图预处理（avscan.cc 前端同款规格）：最长边 ≤1024（fit inside、不放大）、EXIF 自动转正、
 * GIF / 多页取首帧、JPEG q85；保留 limitInputPixels / isInputTooLarge 防像素炸弹；输出 ≤8MB 否则明确失败。
 * Linux 走 sharp worker（`avscan` op），macOS 走 sips，两路语义等价（格式 / 尺寸边界 / 质量档位 / 失败形状一致）。
 */
export async function shrinkForAvscanAsync(file: string, signal?: AbortSignal): Promise<AvscanShrinkResult> {
  if (signal?.aborted) return { ok: false, reason: "aborted" };
  let buffer: Buffer;
  if (usesSips()) {
    const size = await sipsProbeDimensionsAsync(file, signal);
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (!size) return { ok: false, reason: "probe" };
    if (isInputTooLarge(size.w, size.h)) return { ok: false, reason: "too_large" };
    const encoded = await sipsAvscanJpegAsync(file, Math.max(size.w, size.h), signal);
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (!encoded) return { ok: false, reason: "sips" };
    buffer = encoded;
  } else {
    const r = await runWorkerRawAsync("avscan", file, signal);
    if (!r.ok) return { ok: false, reason: r.reason };
    buffer = r.buffer;
  }
  if (buffer.length === 0) return { ok: false, reason: "empty" };
  if (buffer.length > AVSCAN_OUTPUT_MAX_BYTES) return { ok: false, reason: "output_too_large" };
  return { ok: true, buffer };
}

/** 只读文件前 bytes 字节（魔数嗅探专用，避免为看 16B 头把 32MB 大图整份读入内存）。 */
export function readFileHead(file: string, bytes: number): Buffer {
  if (bytes <= 0) return Buffer.alloc(0);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    let off = 0;
    while (off < bytes) {
      const n = readSync(fd, buf, off, bytes - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * 魔数嗅探（入站落盘与 look 读取共用的唯一实现，语义与历史 onebot.sniffImage 逐字一致）：
 * 返回真实扩展名；convert 标记需要归一化成 JPEG 的格式（模型不认 bmp/tiff/heic）。
 * png/jpg/gif/webp 模型直收（已实测）。只看文件头，不信扩展名——伪装扩展名会被这里挡下。
 */
export function sniffImageMagic(b: Uint8Array): { ext: string; convert?: "jpeg" } | null {
  const at = (off: number, ascii: string) =>
    ascii.length <= b.length - off &&
    [...ascii].every((ch, i) => b[off + i] === ch.charCodeAt(0));
  if (at(0, "\x89PNG")) return { ext: "png" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg" };
  if (at(0, "GIF8")) return { ext: "gif" };
  if (at(0, "RIFF") && at(8, "WEBP")) return { ext: "webp" };
  if (at(0, "BM")) return { ext: "bmp", convert: "jpeg" };
  if (at(0, "II\x2a\x00") || at(0, "MM\x00\x2a")) return { ext: "tiff", convert: "jpeg" };
  if (at(4, "ftyp")) {
    const brand = String.fromCharCode(...b.slice(8, 12)).toLowerCase();
    if (["heic", "heix", "hevc", "heif", "mif1", "msf1"].includes(brand)) return { ext: "heic", convert: "jpeg" };
  }
  return null;
}

/**
 * 有界读取（入站本地文件与 look 共用的机械边界）：只读普通文件，最多 maxBytes 字节。
 * 超限 / 非普通文件 / 读不全（读取途中被截断或换掉）一律返回 null，调用方 fail-closed。
 * 先 fstat 定格大小再按它读满：即使文件在读取途中增长，也读不出超过上限的字节。
 */
export function readBoundedFile(file: string, maxBytes: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) return null;
      off += n;
    }
    return buf;
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* 已关则罢 */
    }
  }
}
