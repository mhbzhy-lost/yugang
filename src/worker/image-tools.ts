/**
 * 统一全能 Worker 的图片检索、公网抓图与只读识图工具：
 * - `image_search`：DeepSeek Search API 文搜图（text_to_image）与图搜图（image_to_image，支持本地 ref 转 base64 / 公网 URL / 局部 region）；
 *   仅将非 EH 来源页 URL 记入 verifiedUrls；
 * - `fetch_image`：经 SSRF 守卫（validateBrowserUrl + 禁 EH + DNS/IP 阻断 + 重定向逐跳校验 + 魔数验真）下载公网单图到 `<chatDir>/gen/`；
 *   绝不上报 verifiedUrls，落盘路径记入 mediaPaths；
 * - `look`：复用 `resolveOutboundTarget` + `readLookImage` + `describeImage` 让 Worker 亲眼核验沙盒/入站/表情图，杜绝盲编画面描述。
 */
import { join, resolve, sep } from "node:path";
import { chatSandboxRoot, effectiveSandboxRoot } from "../channel/chat-sandbox.ts";
import { neutralizeSpoofedHostTags } from "../channel/prompt-guard.ts";
import { DEFAULT_LIMITS, resolveOutboundTarget } from "../egress/policy.ts";
import {
  cleanSearchText,
  deepseekImageSearch,
  SearchResponseError,
  type DeepSeekImageRegion,
  type DeepSeekImageSearchItem,
  type DeepSeekImageSearchOptions,
} from "../external/deepseek-search.ts";
import {
  fetchPublicImage,
  ImageFetchError,
  type FetchPublicImageOptions,
  type FetchPublicImageResult,
} from "../external/image-fetch.ts";
import { sanitizeExternalText } from "../external/sanitize.ts";
import { validateBrowserUrl } from "../browser/ssrf.ts";
import { describeImage, isDescribeFiltered } from "../media/describe.ts";
import { extractGifFramesAsync } from "../media/gif-frames.ts";
import { shrinkForModelAsync } from "../media/shrink-image.ts";
import { isEhDomainUrl } from "../subagents/eh/dispatch-tool.ts";
import type { SubagentTool, SubagentToolResult } from "../subagents/types.ts";
import { isLookDisabled, LOOK_INLINE_RAW_FALLBACK_MAX_BYTES, readLookImage } from "../tools/look/tool.ts";
import type { ToolPackageDeps } from "../tools/types.ts";

const IMAGE_SEARCH_DEFAULT_COUNT = 6;
const IMAGE_SEARCH_MAX_COUNT = 10;
const WORKER_LOOK_TEXT_MAX = 1500;

function normalizeLocalRef(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").replace(/^sandbox:/, "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function resolveReadableImageRef(opts: {
  ref: string;
  mediaRoot: string;
  sandboxRoot?: string;
  chatKey?: string;
  allowInbox: boolean;
}): { ok: true; root: string; full: string } | { ok: false; reason: string } {
  const normalized = normalizeLocalRef(opts.ref);
  if (!normalized) return { ok: false, reason: "missing" };
  const firstSeg = normalized.split("/")[0]?.toLowerCase() ?? "";
  const mediaRoot = resolve(opts.mediaRoot);
  if (firstSeg === "meme-inbox") {
    if (!opts.allowInbox) return { ok: false, reason: "meme_inbox" };
    const inboxDir = resolve(mediaRoot, "meme-inbox");
    const full = resolve(mediaRoot, normalized);
    if (full !== inboxDir && !full.startsWith(inboxDir + sep)) {
      return { ok: false, reason: "outside" };
    }
    return { ok: true, root: mediaRoot, full };
  }
  const target = resolveOutboundTarget({
    ...(opts.sandboxRoot !== undefined ? { sandboxRoot: opts.sandboxRoot } : {}),
    mediaRoot,
    ...(opts.chatKey !== undefined ? { chatKey: opts.chatKey } : {}),
    relPath: normalized,
  });
  if (!target.ok) return { ok: false, reason: target.reason };
  return { ok: true, root: target.root, full: target.full };
}

function parseRegionArg(raw: unknown): DeepSeekImageRegion | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("region 必须是包含 x_min/y_min/x_max/y_max 的对象");
  }
  const r = raw as Record<string, unknown>;
  const numOrUndef = (k: string): number | undefined => {
    const v = r[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`region.${k} 必须是 0 到 1 之间的数字`);
    }
    return v;
  };
  const xMin = numOrUndef("x_min");
  const yMin = numOrUndef("y_min");
  const xMax = numOrUndef("x_max");
  const yMax = numOrUndef("y_max");
  const region: DeepSeekImageRegion = {
    ...(xMin !== undefined ? { x_min: xMin } : {}),
    ...(yMin !== undefined ? { y_min: yMin } : {}),
    ...(xMax !== undefined ? { x_max: xMax } : {}),
    ...(yMax !== undefined ? { y_max: yMax } : {}),
  };
  const loX = region.x_min ?? 0;
  const loY = region.y_min ?? 0;
  const hiX = region.x_max ?? 1;
  const hiY = region.y_max ?? 1;
  if (loX < 0 || loX > 1 || loY < 0 || loY > 1 || hiX < 0 || hiX > 1 || hiY < 0 || hiY > 1) {
    throw new Error("region 坐标必须在 [0, 1] 范围内");
  }
  if (!(hiX > loX) || !(hiY > loY)) {
    throw new Error("region 必须满足 x_max > x_min 且 y_max > y_min");
  }
  return region;
}

function formatImageSearchResults(items: readonly DeepSeekImageSearchItem[]): string {
  if (items.length === 0) return "没搜到匹配的图片结果。";
  return items
    .map((item, idx) => {
      const title = cleanSearchText(item.rawTitle, 80) || "（无标题）";
      const site = item.siteName ? ` [${cleanSearchText(item.siteName, 32)}]` : "";
      const score = item.rerankScore !== undefined ? ` (score=${item.rerankScore.toFixed(2)})` : "";
      const lines = [`${idx + 1}. ${title}${site}${score}`, `   来源页：${item.url}`];
      const directUrl = item.image.url ?? item.image.originUrl;
      if (directUrl) lines.push(`   图片直链：${directUrl}`);
      if (item.image.originUrl && item.image.originUrl !== directUrl) {
        lines.push(`   原图地址：${item.image.originUrl}`);
      }
      if (item.image.thumbnailUrl && item.image.thumbnailUrl !== directUrl) {
        lines.push(`   缩略图：${item.image.thumbnailUrl}`);
      }
      const alt = cleanSearchText(item.image.imageAlt, 120);
      if (alt) lines.push(`   图注：${alt}`);
      const brief = cleanSearchText(item.rawSummary, 160) || cleanSearchText(item.rawSnippet, 160);
      if (brief) lines.push(`   摘要：${brief}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

export interface WorkerImageSearchToolOptions {
  readonly apiKey: string;
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly chatKey?: string;
  readonly isMaster?: boolean;
  readonly maxMediaBytes?: number;
  readonly messages?: Readonly<Record<string, string>>;
  /** 测试注入点；缺省调用 deepseekImageSearch。 */
  readonly searchImage?: (opts: DeepSeekImageSearchOptions) => Promise<DeepSeekImageSearchItem[]>;
}

export function createWorkerImageSearchTool(opts: WorkerImageSearchToolOptions): SubagentTool {
  const maxBytes = opts.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const searchFn = opts.searchImage ?? deepseekImageSearch;
  const messages = (opts.messages ?? {}) as Record<string, string>;

  return {
    name: "image_search",
    description:
      "DeepSeek 图片搜索：支持以文搜图（text_to_image）与以图搜图（image_to_image，可传本地 ref 或公网 imageUrl，可选 region 局部框选）。返回来源页与可直接传给 fetch_image 下载的图片直链。",
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["text_to_image", "image_to_image"],
          description: "搜索模式；省略时若传了 ref 或 imageUrl 则走 image_to_image，否则走 text_to_image",
        },
        query: {
          type: "string",
          description: "搜索关键词（text_to_image 必填；image_to_image 可选作辅助描述）",
        },
        ref: {
          type: "string",
          description: "以图搜图用的本地图片相对路径（如 inbound/xxx.jpg、gen/xxx.png、browser/xxx/step-01.png），与 imageUrl 二选一",
        },
        imageUrl: {
          type: "string",
          description: "以图搜图用的公网 http(s) 图片链接，与 ref 二选一",
        },
        region: {
          type: "object",
          description: "可选：局部搜图相对坐标 [0,1]（x_min, y_min, x_max, y_max）",
          properties: {
            x_min: { type: "number", minimum: 0, maximum: 1 },
            y_min: { type: "number", minimum: 0, maximum: 1 },
            x_max: { type: "number", minimum: 0, maximum: 1 },
            y_max: { type: "number", minimum: 0, maximum: 1 },
          },
          additionalProperties: false,
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: IMAGE_SEARCH_MAX_COUNT,
          description: `返回条数（1–${IMAGE_SEARCH_MAX_COUNT}，缺省 ${IMAGE_SEARCH_DEFAULT_COUNT}）`,
        },
      },
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<SubagentToolResult> {
      const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
      const rawRef = typeof args.ref === "string" ? args.ref.trim() : "";
      const rawImageUrl = typeof args.imageUrl === "string" ? args.imageUrl.trim() : "";
      const explicitMode = args.mode === "text_to_image" || args.mode === "image_to_image" ? args.mode : undefined;
      const mode = explicitMode ?? (rawRef || rawImageUrl ? "image_to_image" : "text_to_image");

      const reqCount = typeof args.count === "number" && Number.isFinite(args.count) ? Math.trunc(args.count) : IMAGE_SEARCH_DEFAULT_COUNT;
      const count = Math.max(1, Math.min(IMAGE_SEARCH_MAX_COUNT, reqCount));

      let region: DeepSeekImageRegion | undefined;
      try {
        region = parseRegionArg(args.region);
      } catch (err) {
        return { isError: true, text: err instanceof Error ? err.message : String(err) };
      }

      if (mode === "text_to_image") {
        if (!rawQuery) return { isError: true, text: "text_to_image 必须提供非空 query。" };
        if (rawRef || rawImageUrl) {
          return { isError: true, text: "text_to_image 不能传 ref/imageUrl；以图搜图请将 mode 设为 image_to_image。" };
        }
        try {
          const items = await searchFn({
            apiKey: opts.apiKey,
            type: "text_to_image",
            query: rawQuery,
            count,
            signal: ctx.signal,
          });
          const verifiedUrls = [...new Set(items.map((i) => i.url).filter((u) => !isEhDomainUrl(u)))];
          return {
            text: formatImageSearchResults(items),
            ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
          };
        } catch (err) {
          if (err instanceof SearchResponseError) {
            return { isError: true, text: `图片搜索失败：${err.message}` };
          }
          return { isError: true, text: `图片搜索出错：${err instanceof Error ? err.message : String(err)}` };
        }
      }

      // image_to_image
      if ((rawRef && rawImageUrl) || (!rawRef && !rawImageUrl)) {
        return { isError: true, text: "image_to_image 必须且只能提供 ref（本地图）或 imageUrl（公网图）中的一个。" };
      }

      let imageInput: DeepSeekImageSearchOptions["image"];
      if (rawRef) {
        const target = resolveReadableImageRef({
          ref: rawRef,
          mediaRoot: opts.mediaRoot,
          sandboxRoot: opts.sandboxRoot,
          chatKey: opts.chatKey,
          allowInbox: opts.isMaster === true,
        });
        if (!target.ok) {
          return { isError: true, text: `本地图片不可读（${target.reason}）：${rawRef}` };
        }
        try {
          const { bytes } = readLookImage(target.root, target.full, rawRef, maxBytes, messages, false);
          imageInput = {
            base64: bytes.toString("base64"),
            ...(region ? { region } : {}),
          };
        } catch (err) {
          return { isError: true, text: `读取本地图片失败：${err instanceof Error ? err.message : String(err)}` };
        }
      } else {
        const checked = validateBrowserUrl(rawImageUrl);
        if (!checked.ok) {
          return { isError: true, text: `imageUrl 被安全守卫拦截：${checked.reason}` };
        }
        if (isEhDomainUrl(checked.url)) {
          return { isError: true, text: "EH 域名图片请走 eh_browse / saucenao，禁止传给 image_search。" };
        }
        imageInput = {
          url: checked.url,
          ...(region ? { region } : {}),
        };
      }

      try {
        const items = await searchFn({
          apiKey: opts.apiKey,
          type: "image_to_image",
          ...(rawQuery ? { query: rawQuery } : {}),
          image: imageInput,
          count,
          signal: ctx.signal,
        });
        const verifiedUrls = [...new Set(items.map((i) => i.url).filter((u) => !isEhDomainUrl(u)))];
        return {
          text: formatImageSearchResults(items),
          ...(verifiedUrls.length > 0 ? { verifiedUrls } : {}),
        };
      } catch (err) {
        if (err instanceof SearchResponseError) {
          return { isError: true, text: `以图搜图失败：${err.message}` };
        }
        return { isError: true, text: `以图搜图出错：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}

export interface WorkerFetchImageToolOptions {
  readonly mediaRoot: string;
  readonly sandboxRoot?: string;
  readonly chatKey?: string;
  readonly maxBytes?: number;
  /** 测试注入点；缺省调用 fetchPublicImage。 */
  readonly fetchImage?: (opts: FetchPublicImageOptions) => Promise<FetchPublicImageResult>;
}

export function createWorkerFetchImageTool(opts: WorkerFetchImageToolOptions): SubagentTool {
  const fetchFn = opts.fetchImage ?? fetchPublicImage;

  return {
    name: "fetch_image",
    description:
      "经 SSRF 安全守卫下载单张公网图片（PNG/JPEG/GIF/WebP，≤15 MiB）保存到当前会话沙盒 gen/ 目录，返回可供 look 核验及主鱼 say_media 发送的相对路径。",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "公网 http:// 或 https:// 图片直链（优先传 image_search 返回的「图片直链」）",
        },
        filename: {
          type: "string",
          description: "可选：简短英文/数字标签（仅作文件名后缀，自动落盘到 gen/ 目录）",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<SubagentToolResult> {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) return { isError: true, text: "缺少要下载的图片 url。" };
      const filenameHint = typeof args.filename === "string" ? args.filename.trim() : undefined;

      const mediaRootResolved = resolve(opts.mediaRoot);
      const chatRoot = opts.chatKey
        ? chatSandboxRoot(effectiveSandboxRoot(opts.sandboxRoot, mediaRootResolved), opts.chatKey)
        : undefined;
      if (opts.chatKey && !chatRoot) {
        return { isError: true, text: "当前会话沙盒目录不可用，无法保存图片。" };
      }
      const destDir = join(chatRoot ?? mediaRootResolved, "gen");

      try {
        const res = await fetchFn({
          url,
          destDir,
          ...(filenameHint ? { filenameHint } : {}),
          ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
          signal: ctx.signal,
        });
        const kb = (res.bytes / 1024).toFixed(1);
        return {
          text: `已下载图片并保存到 ${res.relPath}（${kb} KB，${res.ext}）。建议先用 look("${res.relPath}") 确认画面内容后再交付主鱼发群。`,
          mediaPaths: [res.relPath],
        };
      } catch (err) {
        if (err instanceof ImageFetchError) {
          return { isError: true, text: `下载图片失败（${err.code}）：${err.message}` };
        }
        return { isError: true, text: `下载图片出错：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}

export interface WorkerLookToolOptions {
  readonly deps: ToolPackageDeps;
  readonly conversationId: string;
  readonly chatKey?: string;
  readonly isMaster?: boolean;
  readonly messages?: Readonly<Record<string, string>>;
  /** 测试注入点；缺省调用 describeImage。 */
  readonly describe?: typeof describeImage;
  /** 测试注入点；缺省读宿主 isLookDisabled。 */
  readonly lookDisabled?: () => boolean;
}

export function createWorkerLookTool(opts: WorkerLookToolOptions): SubagentTool {
  const { deps, conversationId } = opts;
  const maxBytes = deps.limits?.maxMediaBytes ?? DEFAULT_LIMITS.maxMediaBytes;
  const messages = (opts.messages ?? deps.prompts.messages) as Record<string, string>;
  const describeFn = opts.describe ?? describeImage;
  const disabledFn = opts.lookDisabled ?? isLookDisabled;

  return {
    name: "look",
    description:
      "只读查看当前会话沙盒或媒体目录里的图片（inbound/、gen/、browser/、memes/），返回画面文字描述。下载或裁图后务必先 look 核验画面内容，禁止盲猜。",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "图片相对路径（如 gen/web-xxx.jpg、inbound/xxx.png、browser/<runId>/step-01.png）",
        },
      },
      required: ["ref"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<SubagentToolResult> {
      if (disabledFn()) {
        return { isError: true, text: messages["look_cmd_off"] ?? "看图功能当前已关闭。" };
      }
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      if (!ref) return { isError: true, text: "缺少要查看的图片 ref。" };

      const chatKey = opts.chatKey ?? deps.chatKeyOf?.(conversationId) ?? deps.sessionScopeOf?.(conversationId)?.chatKey;
      const target = resolveReadableImageRef({
        ref,
        mediaRoot: deps.mediaRoot,
        sandboxRoot: deps.sandboxRoot,
        chatKey,
        allowInbox: opts.isMaster === true,
      });
      if (!target.ok) {
        return { isError: true, text: `无法查看图片（${target.reason}）：${ref}` };
      }

      let real: string;
      let bytes: Buffer;
      let mime: string;
      try {
        ({ real, bytes, mime } = readLookImage(target.root, target.full, ref, maxBytes, messages, false));
      } catch (err) {
        return { isError: true, text: err instanceof Error ? err.message : String(err) };
      }

      let b64: string;
      let sendMime: string;
      if (mime === "image/gif") {
        const plan = await extractGifFramesAsync(real, 4, ctx.signal).catch(() => null);
        if (plan && plan.frames.length > 0) {
          b64 = plan.frames[0]!;
          sendMime = "image/jpeg";
        } else if (bytes.byteLength <= LOOK_INLINE_RAW_FALLBACK_MAX_BYTES) {
          b64 = bytes.toString("base64");
          sendMime = mime;
        } else {
          return { isError: true, text: `动图抽帧失败且原图过大，无法识图：${ref}` };
        }
      } else {
        const shrunk = await shrinkForModelAsync(real, ctx.signal);
        if (shrunk.ok) {
          b64 = shrunk.buffer.toString("base64");
          sendMime = shrunk.mimeType;
        } else if (shrunk.reason !== "too_large" && bytes.byteLength <= LOOK_INLINE_RAW_FALLBACK_MAX_BYTES) {
          b64 = bytes.toString("base64");
          sendMime = mime;
        } else {
          return { isError: true, text: `图片预处理失败（${shrunk.reason}）：${ref}` };
        }
      }

      const visionModel = deps.visionModelOf?.(conversationId) ?? deps.visionModel;
      const visionFallbackModel = deps.visionFallbackModelOf?.(conversationId) ?? deps.visionFallbackModel;
      const visionFallbacks = deps.visionFallbacksOf?.(conversationId) ?? deps.visionFallbacks;
      const res = await describeFn(
        {
          models: deps.models,
          visionModel,
          ...(visionFallbackModel ? { visionFallbackModel } : {}),
          ...(visionFallbacks ? { visionFallbacks } : {}),
          ...(deps.modelCircuit ? { circuit: deps.modelCircuit } : {}),
          prompts: deps.prompts,
        },
        b64,
        sendMime,
        ctx.signal,
      );
      if (!res.ok) {
        return {
          isError: true,
          text: isDescribeFiltered(res) ? "这张图被视觉模型内容安全拦截，无法识别。" : "视觉模型识图失败，请稍后再试。",
        };
      }
      const clean = neutralizeSpoofedHostTags(sanitizeExternalText(res.text, { maxLen: WORKER_LOOK_TEXT_MAX }));
      return { text: clean || "（视觉模型未返回描述）" };
    },
  };
}
