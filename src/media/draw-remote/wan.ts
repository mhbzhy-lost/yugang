import { requireMessage } from "../../prompt/index.ts";
/**
 * draw_remote 的 wan / qwen 通道：两条都包一层 generateWanImage（百炼 Token Plan 原生多模态生图接口），
 * 共用 models.json 的 qwen-token-plan-cn 一个 provider 与 auth.json 的同一把 API key——区别只在模型名、
 * 参考图张数上限（index.ts 的能力预检）与错误文案里的通道名。
 *
 * 与 gpt 通道同样的三件事：把 baseUrl 里的 `/compatible-mode/v1` 剥掉（那是 OpenAI 兼容层的前缀，
 * 原生接口挂在域名根下）；记准「已提交」的阶段；把底层错误翻译成 DrawRemoteError——
 * 生成 POST 的 4xx 是确定性拒绝（submitted=false）；生成 5xx、空结果、图片下载失败、POST 之后的
 * 异常都结果不明（submitted=true）。上游错误正文先脱敏再清洗。
 */
import { readCredentialFile } from "../../model/config.ts";
import { REMOTE_REF_TOTAL_MAX_BYTES } from "../gpt-image.ts";
import { readJpegExifOrientation } from "../image-ops.ts";
import { generateWanImage } from "../wan-image.ts";
import { cleanUpstreamText, collectSecrets } from "./redact.ts";
import {
  DRAW_REMOTE_TIMEOUT_MS,
  DrawRemoteError,
  errorMessage,
  formatTimeoutLabel,
  httpStatusOf,
  isAbortError,
  isTimeoutError,
  isValidHttpUrl,
} from "./types.ts";
import type { DrawRemoteAspectRatio, DrawRemoteChannelRequest } from "./types.ts";

/** 走百炼原生生图接口的两条通道。 */
export type DashScopeImageProvider = "wan" | "qwen";

/**
 * wan 通道：画面比例 → 像素尺寸（`宽*高`）。按 1K 计费档出图，这六档是该档内各比例的高清尺寸（9:19.5 为手机竖屏壁纸，
 * 960*2080 为精确 9:19.5、像素积 1.997M 落入 1K 档 [1280*1280, 1440*1440]，比例在 [1:4, 4:1] 内；百炼接口只认 `宽*高` 像素串而非比例名，故此处为对外合法映射）；
 * 不传比例就不传 size，由模型按提示词自选。
 */
export const WAN_SIZE_BY_ASPECT_RATIO: Readonly<Record<DrawRemoteAspectRatio, string>> = Object.freeze({
  "1:1": "1280*1280",
  "3:4": "1080*1440",
  "4:3": "1440*1080",
  "9:16": "1080*1920",
  "16:9": "1920*1080",
  "9:19.5": "960*2080",
});

/**
 * qwen 通道：十秒级 1K 档（像素积约 1.0M，实测 4–8 秒出图且严格落 qima_output_1k）。
 * 不传比例时不能省略 size（qwen-image-3.5 会默认按 2K 计费并慢 2–3 倍），见 resolveChannelParameters。
 */
export const QWEN_SIZE_BY_ASPECT_RATIO: Readonly<Record<DrawRemoteAspectRatio, string>> = Object.freeze({
  "1:1": "1024*1024",
  "3:4": "864*1152",
  "4:3": "1152*864",
  "9:16": "720*1280",
  "16:9": "1280*720",
  "9:19.5": "720*1560",
});

/** qwen 通道无比例且无参考图（或参考图头解析不出宽高）时的兜底尺寸。 */
const QWEN_DEFAULT_SIZE = "1024*1024";
/** 自适应尺寸的目标像素面积（约 1K 档）。 */
const QWEN_TARGET_PIXELS = 1024 * 1024;
/** 自适应尺寸的宽高夹紧区间与步长（16 的倍数）。 */
const QWEN_SIDE_MIN = 512;
const QWEN_SIDE_MAX = 2048;
const QWEN_SIDE_STEP = 16;
/** 宽高比夹紧区间（百炼接口只收 [1:4, 4:1] 内的比例）。 */
const QWEN_RATIO_MIN = 0.25;
const QWEN_RATIO_MAX = 4;
/** 比例误差相对面积误差的权重：宁可面积略偏，也要保住参考图比例。 */
const QWEN_RATIO_WEIGHT = 8;

const be16 = (b: Uint8Array, p: number): number => (b[p]! << 8) | b[p + 1]!;
const le16 = (b: Uint8Array, p: number): number => b[p]! | (b[p + 1]! << 8);
const be32 = (b: Uint8Array, p: number): number => ((b[p]! << 24) | (b[p + 1]! << 16) | (b[p + 2]! << 8) | b[p + 3]!) >>> 0;
const asciiAt = (b: Uint8Array, p: number, text: string): boolean =>
  b.length >= p + text.length && text.split("").every((ch, i) => b[p + i] === ch.charCodeAt(0));

/**
 * 零依赖读图片头里的真实宽高（PNG IHDR / JPEG SOF + EXIF 方向 / GIF / WebP VP8·VP8L·VP8X）。
 * 只看文件头，不解码像素；解析不出来就返回 undefined，由调用方安全回落默认尺寸。
 */
export function readImageHeaderSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);

  // PNG：8 字节签名 + IHDR（宽高各 4 字节大端）
  if (bytes.length >= 24 && asciiAt(bytes, 1, "PNG") && asciiAt(bytes, 12, "IHDR")) {
    return ok(be32(bytes, 16), be32(bytes, 20));
  }

  // GIF：GIF87a / GIF89a + 逻辑屏幕宽高（各 2 字节小端）
  if (bytes.length >= 10 && asciiAt(bytes, 0, "GIF8")) {
    return ok(le16(bytes, 6), le16(bytes, 8));
  }

  // WebP：RIFF....WEBP + 首个 chunk
  if (bytes.length >= 30 && asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    if (asciiAt(bytes, 12, "VP8 ")) return ok(le16(bytes, 26) & 0x3fff, le16(bytes, 28) & 0x3fff);
    if (asciiAt(bytes, 12, "VP8L") && bytes[20] === 0x2f) {
      const width = 1 + (bytes[21]! | ((bytes[22]! & 0x3f) << 8));
      const height = 1 + ((bytes[22]! >> 6) | (bytes[23]! << 2) | ((bytes[24]! & 0x0f) << 10));
      return ok(width, height);
    }
    if (asciiAt(bytes, 12, "VP8X")) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return ok(width, height);
    }
    return undefined;
  }

  // JPEG：逐段扫描到 SOF（0xC0–0xCF，排除 DHT/JPG/DAC）；EXIF orientation 5–8 时宽高互换
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= bytes.length) {
      if (bytes[off] !== 0xff) break;
      const marker = bytes[off + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = be16(bytes, off + 2);
      if (segLen < 2 || off + 2 + segLen > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (off + 9 > bytes.length) break;
        const rawHeight = be16(bytes, off + 5);
        const rawWidth = be16(bytes, off + 7);
        const orientation = readJpegExifOrientation(bytes);
        const swapped = orientation >= 5 && orientation <= 8;
        return ok(swapped ? rawHeight : rawWidth, swapped ? rawWidth : rawHeight);
      }
      off += 2 + segLen;
    }
  }
  return undefined;
}

/**
 * 按参考图真实宽高算一个约 1K 档（1024*1024 像素）的 `宽*高`：宽高比先夹紧到 [1:4, 4:1]，
 * 再在 [512, 2048] 的 16 倍数里挑「面积最接近目标 + 比例误差最小」的一对。
 */
export function qwenSizeForReference(width: number, height: number): string {
  const ratio = Math.min(QWEN_RATIO_MAX, Math.max(QWEN_RATIO_MIN, width / height));
  let best: { w: number; h: number; score: number } | undefined;
  for (let w = QWEN_SIDE_MIN; w <= QWEN_SIDE_MAX; w += QWEN_SIDE_STEP) {
    const raw = Math.round(w / ratio / QWEN_SIDE_STEP) * QWEN_SIDE_STEP;
    const h = Math.min(QWEN_SIDE_MAX, Math.max(QWEN_SIDE_MIN, raw));
    const areaError = Math.abs(w * h - QWEN_TARGET_PIXELS) / QWEN_TARGET_PIXELS;
    const ratioError = Math.abs(w / h - ratio) / ratio;
    const score = areaError + ratioError * QWEN_RATIO_WEIGHT;
    if (!best || score < best.score) best = { w, h, score };
  }
  return `${best!.w}*${best!.h}`;
}

/** 只有 qwen-image-3.5 才认 consistent_edit；旧模型名一律不发。 */
const QWEN_CONSISTENT_EDIT_MODEL = /^qwen-image-3\.5\b/i;

/**
 * 通道 → 请求参数。wan 保持改造前行为（有比例才发 size、不发 prompt_extend / consistent_edit）；
 * qwen 始终发 prompt_extend: false、必须带 size，且单图改图 + qwen-image-3.5 时发 consistent_edit。
 */
function resolveChannelParameters(provider: DashScopeImageProvider, request: DrawRemoteChannelRequest): {
  size: string | undefined;
  promptExtend: boolean | undefined;
  consistentEdit: boolean | undefined;
} {
  if (provider === "wan") {
    return {
      size: request.aspectRatio === undefined ? undefined : WAN_SIZE_BY_ASPECT_RATIO[request.aspectRatio],
      promptExtend: undefined,
      consistentEdit: undefined,
    };
  }
  const images = request.images ?? [];
  let size: string;
  if (request.aspectRatio !== undefined) {
    size = QWEN_SIZE_BY_ASPECT_RATIO[request.aspectRatio];
  } else if (images.length > 0) {
    const header = readImageHeaderSize(images[0]!.bytes);
    size = header ? qwenSizeForReference(header.width, header.height) : QWEN_DEFAULT_SIZE;
  } else {
    size = QWEN_DEFAULT_SIZE;
  }
  const consistentEdit = images.length === 1 && QWEN_CONSISTENT_EDIT_MODEL.test(request.model.trim());
  return { size, promptExtend: false, consistentEdit: consistentEdit ? true : undefined };
}

/**
 * 客户端自己的失败码 → 给模型看的说明。码名带 wan 字样，qwen 通道的回执里不能原样出现。
 * 不在表里的（网络异常、JSON 解析失败等）走脱敏后的原文。
 */
const CLIENT_FAILURES: Readonly<Record<string, string>> = {
  wan_image_empty: requireMessage(undefined, "wan_reason_image_empty"),
  wan_image_too_small: requireMessage(undefined, "wan_reason_image_too_small"),
  wan_image_not_image: requireMessage(undefined, "wan_reason_image_not_image"),
};

const DEFAULT_TIMEOUT_MS = DRAW_REMOTE_TIMEOUT_MS;
const COMPAT_PREFIX = /\/compatible-mode\/v1$/i;

export async function runDashScopeImageChannel(provider: DashScopeImageProvider, request: DrawRemoteChannelRequest): Promise<string[]> {
  const totalRefBytes = (request.images ?? []).reduce((sum, image) => sum + image.bytes.length, 0);
  if (totalRefBytes > REMOTE_REF_TOTAL_MAX_BYTES) {
    throw new DrawRemoteError(provider, "bad_ref", `${provider} 参考图总大小超过 20MB 上限，请减少张数或压缩后再试`, false);
  }
  const baseUrl = (request.baseUrl ?? "").trim().replace(/\/+$/, "").replace(COMPAT_PREFIX, "");
  if (!isValidHttpUrl(baseUrl)) {
    throw new DrawRemoteError(
      provider,
      "unconfigured",
      `draw_remote 未配置：models.json 的 provider「${request.providerId}」缺少合法 baseUrl（${provider} 通道要用它拼原生生图接口）`,
      false,
    );
  }

  let stored: ReturnType<typeof readCredentialFile>;
  try {
    stored = readCredentialFile(request.authPath, request.providerId);
  } catch {
    // JSON 解析错误会截一段原文，凭据文件内容不经错误文案出境
    stored = undefined;
  }
  // 错误文案会经工具回执原样到模型：只点名缺的是哪个来源，不带本机绝对路径与运维命令
  const apiKey = stored?.type === "api_key" && typeof stored.key === "string" ? stored.key.trim() : "";
  if (!apiKey) {
    throw new DrawRemoteError(provider, "unconfigured", `draw_remote 未配置：auth.json 缺少「${request.providerId}」的 API key`, false);
  }
  const secrets = collectSecrets({ key: apiKey });

  // 参考图转 data URI（MIME 由上层按真实字节核实过）；size / prompt_extend / consistent_edit 按通道决议
  const images = (request.images ?? []).map((image) => `data:${image.mimeType};base64,${image.bytes.toString("base64")}`);
  const { size, promptExtend, consistentEdit } = resolveChannelParameters(provider, request);

  // 用对象装着：钩子在闭包里改它，裸变量会被控制流分析误判成恒为 prepare
  const progress: { phase: "prepare" | "submitting" | "posted" } = { phase: "prepare" };
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return await generateWanImage({
      apiKey,
      baseUrl,
      model: request.model,
      prompt: request.prompt,
      mediaRoot: request.mediaRoot,
      ...(images.length > 0 ? { images } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(promptExtend !== undefined ? { promptExtend } : {}),
      ...(consistentEdit !== undefined ? { consistentEdit } : {}),
      timeoutMs,
      signal: request.signal,
      onStage: request.onStage,
      // 组图（n / enable_sequential）与思考 / 改写定制不开放，客户端不再发送这些参数
      fetchImpl: request.fetchImpl,
      proxy: request.proxy,
      onSubmitted: () => {
        progress.phase = "submitting";
        request.onSubmitted?.();
        progress.phase = "posted";
      },
    });
  } catch (error) {
    if (error instanceof DrawRemoteError) throw error;
    if (progress.phase === "submitting") throw error;
    if (request.signal?.aborted) throw error; // 宿主取消：AbortError 原样上抛
    const message = errorMessage(error);
    const status = httpStatusOf(error);
    if (status !== undefined) {
      const download = message.startsWith("wan_image_download_");
      const detail = cleanUpstreamText(message.replace(/^wan_image_(?:http|download)_\d+\s*:?\s*/, ""), secrets);
      // 下载失败时生成请求早已被受理：结果不明
      throw new DrawRemoteError(
        provider,
        "failed",
        `${provider} ${download ? "图片下载" : "生图"}请求失败（HTTP ${status}）${detail ? `：${detail}` : ""}`,
        download || status >= 500,
        { cause: error },
      );
    }
    // 走到这里的 AbortError / TimeoutError 只剩 generateWanImage 内部定时器（宿主取消已在上面原样上抛）
    if (isTimeoutError(error) || isAbortError(error)) {
      const stage = typeof (error as { stage?: unknown } | null)?.stage === "string"
        ? (error as { stage: string }).stage
        : undefined;
      throw new DrawRemoteError(
        provider,
        "failed",
        `${provider} 生图超时（${formatTimeoutLabel(timeoutMs)}${stage ? `，阶段：${stage}` : ""}），结果不明`,
        true,
        { cause: error },
      );
    }
    throw new DrawRemoteError(
      provider,
      "failed",
      // 空结果 / 过小的图 / 非图片正文都发生在 POST 之后
      `${provider} 生图失败：${CLIENT_FAILURES[message] ?? cleanUpstreamText(message, secrets)}`,
      progress.phase === "posted",
      { cause: error },
    );
  }
}

export function runWanChannel(request: DrawRemoteChannelRequest): Promise<string[]> {
  return runDashScopeImageChannel("wan", request);
}

export function runQwenChannel(request: DrawRemoteChannelRequest): Promise<string[]> {
  return runDashScopeImageChannel("qwen", request);
}
