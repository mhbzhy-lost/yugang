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
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";
import sharp from "sharp";
import { IMAGE_SPEC as S, readFileHead } from "./image-ops.ts";
import { spawnCapture } from "./spawn-capture.ts";

// 群聊图片基本只处理一次，关闭 libvips 缓存避免常驻线程内存无谓膨胀。
sharp.cache(false);

export type WorkerOp = "shrink" | "look" | "init" | "jpeg";

export type WorkerRequestMessage =
  | { type: "run"; id: number; op: WorkerOp; file: string; tempDir?: string }
  | { type: "cancel"; id: number };

export type WorkerResponseMessage =
  | { type: "result"; id: number; ok: true; data: Uint8Array; floor?: true }
  | { type: "result"; id: number; ok: false; reason: string };

type OpOut =
  | { ok: true; buf: Buffer; floor?: true }
  | { ok: false; reason: string };

function fail(reason: string): OpOut {
  return { ok: false, reason };
}

function done(buf: Buffer, floor?: true): OpOut {
  if (buf.length === 0) return fail("empty");
  return floor ? { ok: true, buf, floor: true } : { ok: true, buf };
}

/** 魔数嗅探：扩展名不可信。与 shrink-image.ts 的 sniff 同口径。 */
function isJpeg(buf: Buffer): boolean {
  return buf.subarray(0, 3).toString("hex") === "ffd8ff";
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
 * GIF/多页图取首页（与 sips 行为一致）。
 */
async function size(file: string): Promise<{ w: number; h: number; orientation: number } | null> {
  const m = await sharp(file, { pages: 1 }).metadata();
  const rawW = m.width ?? 0;
  const rawH = m.height ?? 0;
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) return null;
  const orientation = m.orientation ?? 1;
  const swapped = orientation >= 5 && orientation <= 8;
  return { w: swapped ? rawH : rawW, h: swapped ? rawW : rawH, orientation };
}

/** 按 EXIF 自动转正后再将长边归到 max（fit:inside 保比例；允许放大，与 sips -Z 一致）。 */
function resizeLong(file: string, max: number) {
  return sharp(file, { pages: 1 }).rotate().resize({ width: max, height: max, fit: "inside" });
}

/** inline 附图压图：≤50KB，超了只降分辨率、质量恒 80，按 50px 阶梯下探到 400px。 */
async function opShrink(file: string, signal?: AbortSignal): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  let fileSize: number;
  let head: Buffer;
  try {
    fileSize = statSync(file).size;
    head = readFileHead(file, 32);
  } catch {
    return fail("read");
  }
  const sz = await size(file);
  if (signal?.aborted) return fail("aborted");
  if (!sz) return fail("probe");
  const long = Math.max(sz.w, sz.h);

  // JPEG 小图直通：仅在无旋转（orientation <= 1）时直返原字节；带 EXIF 旋转的必须走转正编码
  if (isJpeg(head) && sz.orientation <= 1 && long <= S.maxLongSide && fileSize <= S.targetBytes) {
    try {
      return done(readFileSync(file));
    } catch {
      return fail("read");
    }
  }

  // 先将原图按 EXIF 转正并解码缩至一次 ≤1280px 中间 Buffer，避免阶梯下探每档重解原图
  const { data, info } = await (long > S.maxLongSide
    ? resizeLong(file, S.maxLongSide)
    : sharp(file, { pages: 1 }).rotate())
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (signal?.aborted) return fail("aborted");

  const first = await sharp(data, { raw: info }).jpeg({ quality: S.quality }).toBuffer();
  if (first.length <= S.targetBytes) return done(first);

  let last: Buffer = first;
  const start = Math.floor(Math.min(long, S.maxLongSide) / S.ladderStep) * S.ladderStep - S.ladderStep;
  for (let z = start; z >= S.ladderFloor; z -= S.ladderStep) {
    if (signal?.aborted) return fail("aborted");
    let next: Buffer;
    try {
      next = await sharp(data, { raw: info })
        .resize({ width: z, height: z, fit: "inside" })
        .jpeg({ quality: S.quality })
        .toBuffer();
    } catch {
      continue;
    }
    last = next;
    if (next.length <= S.targetBytes) return done(next);
  }
  return done(last, true);
}

/** look 转述前压图：EXIF 转正、长边 ≤1280、JPEG q70。 */
async function opLook(file: string, signal?: AbortSignal): Promise<OpOut> {
  if (signal?.aborted) return fail("aborted");
  const buf = await resizeLong(file, S.maxLongSide).jpeg({ quality: S.lookQuality }).toBuffer();
  return done(buf);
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
        case "shrink": out = await opShrink(prepared.path, controller.signal); break;
        case "look": out = await opLook(prepared.path, controller.signal); break;
        case "init": out = await opInit(prepared.path, controller.signal); break;
        case "jpeg": out = await opJpeg(prepared.path, controller.signal); break;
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
      const reply: WorkerResponseMessage = out.floor
        ? { type: "result", id: msg.id, ok: true, data, floor: true }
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
