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
 */
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { WorkerOp, WorkerRequestMessage, WorkerResponseMessage } from "./image-worker.ts";

/** 与 shrink-image.ts 共用同一套规格常量，两个后端不许各写一份。 */
export const IMAGE_SPEC = {
  maxLongSide: 1280,
  targetBytes: 50 * 1024,
  quality: 80,
  ladderFloor: 400,
  ladderStep: 50,
  lookQuality: 70,
  initMaxSide: 1216,
  initPixelBudget: 832 * 1216,
} as const;

export type WorkerResult =
  | { ok: true; b64: string; floor?: true }
  | { ok: false; reason: string };

type RawWorkerResult =
  | { ok: true; buffer: Buffer; floor?: true }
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
        msg.floor ? { ok: true, buffer, floor: true } : { ok: true, buffer },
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
      const req: WorkerRequestMessage = { type: "run", id, op, file, tempDir };
      inst.worker.postMessage(req);
    } catch (err) {
      console.error(`[鱼缸] 图像任务投递失败 op=${op} ${err instanceof Error ? err.message : "unknown"}`);
      settlePendingJob(inst, id, { ok: false, reason: "worker" });
    }
  });
}

/** inline 附图压图异步版（≤50KB，含阶梯下探）。 */
export async function shrinkViaWorkerAsync(file: string, signal?: AbortSignal): Promise<WorkerResult> {
  const r = await runWorkerRawAsync("shrink", file, signal);
  if (!r.ok) return r;
  return r.floor
    ? { ok: true, b64: r.buffer.toString("base64"), floor: true }
    : { ok: true, b64: r.buffer.toString("base64") };
}

/** look 转述前压图异步版：长边 ≤1280、JPEG q70。 */
export async function lookShrinkViaWorkerAsync(file: string, signal?: AbortSignal): Promise<Buffer | null> {
  const r = await runWorkerRawAsync("look", file, signal);
  return r.ok ? r.buffer : null;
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
